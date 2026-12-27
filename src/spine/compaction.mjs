// compaction.mjs — auto-compaction: once a conversation has been quiet for the cooling period after a reply, and its session is
// over `ratio` of the model window, send the native /compact through the warm pool on the session's own key. The full record
// stays in transcript.md. brainpool calls afterTurn() once per turn.
//
// After a successful /compact the identity is re-fed, because the rewrite can summarise it away: armIdentityRefresh makes it
// ride the being's next real turn. Sandboxed beings are compacted the same way. Claude Code's native autocompact stays on
// underneath as a backstop (it re-feeds nothing).
import { join, isAbsolute } from 'node:path';
import { dueForCompaction, criticallyOver, compactionPolicy, compactionRatio, parseSize, parseDuration } from '../tools/compact-being.mjs';
import { fill, logLine } from '../tools/template.mjs';
import { transcriptFile } from '../room-core.mjs';

const DEFAULT_COOLING_MS = 120_000;  // quiet after the last reply
// The warn threshold sits this fraction of the window below the compact `ratio`, so the handoff is written and the operator told
// before the context compacts.
const DEFAULT_WARN_GAP = 0.03;
// compaction_warn_notice: {agent}, {percent}, {path} (the handoff file). Unset → this; blank → no notice.
const DEFAULT_WARN_NOTICE = 'the conversation is at {percent}%, handoff being written, compaction next. you can read the handoff here: {path}';
// compaction_alert_notice: {agent}, {chat}, {in}, {percent}. Unset → this; blank → no alert.
const DEFAULT_ALERT_NOTICE = 'compaction in {in}';
// ms → "1h30m" / "10m" / "30s".
export function formatDuration(ms) {
  let s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  return `${h ? `${h}h` : ''}${m ? `${m}m` : ''}${s || (!h && !m) ? `${s}s` : ''}`;
}
// {path} is the first *.md token of handoff_prompt.
const MD_PATH = /[^\s"'`<>()]+\.md\b/;
const two = (n) => String(n).padStart(2, '0');
// {YYMMDD-HHMM}, node-local.
const stampOf = (d) => `${two(d.getFullYear() % 100)}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;

export { compactionRatio, DEFAULT_RATIO } from '../tools/compact-being.mjs';

// `compaction.notice`: `log` (the log channel, default) or `chat`. First override that states it, then the node's block; an
// unknown value reads as `log`.
export function noticeWhere(overs, config, warn = () => {}) {
  const raw = [...overs, config?.compaction].map((o) => o?.notice).find((v) => v != null);
  if (raw === undefined || raw === 'log') return 'log';
  if (raw === 'chat') return 'chat';
  warn(`compaction.notice ${JSON.stringify(raw)} is not 'log' or 'chat' - read as 'log'`);
  return 'log';
}

// The admin-channel line after a compaction. Every node posts into that one channel, so it names node and chat too; an unknown
// part is left out. null when system_messages.compacted is blank.
export function compactedNotice({ node = null, label, chat = null, tokens, config = null, transcript = transcriptFile() } = {}) {
  const was = Number.isFinite(tokens) && tokens > 0 ? ` (was ${Math.round(tokens / 1000)}k tokens)` : '';
  const who = node ? `${node} · ${label}` : label;
  const where = chat ? ` in ${chat}` : '';
  return logLine(config, 'compacted', { node: node ?? '', label, chat: chat ?? '', tokens: Number.isFinite(tokens) && tokens > 0 ? tokens : '', who, where, was, transcript });
}

// The admin-channel line before a compaction; `text` is the resolved compaction_warn_notice. null when
// system_messages.compaction_frame is blank.
export function warnNotice({ node = null, label, chat = null, text, config = null } = {}) {
  const who = node ? `${node} · ${label}` : label;
  const where = chat ? ` in ${chat}` : '';
  return logLine(config, 'compaction_frame', { node: node ?? '', label, chat: chat ?? '', who, where, text });
}

export function createCompaction({
  pool,
  getConfig = () => ({}),
  scheduler = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h) },
  dueFor = dueForCompaction,
  criticalOver = criticallyOver,
  onLog = () => {},
  now = () => new Date(),
} = {}) {
  const cfg = () => getConfig()?.compaction ?? {};
  // Fills {agent} and {YYMMDD-HHMM}; '' for an unset or blank template, so the caller skips the step.
  const resolveTpl = (tpl, agent, stamp) => (typeof tpl === 'string' && tpl.trim()) ? fill(tpl, { agent, 'YYMMDD-HHMM': stamp }) : '';
  // No turn in flight or queued on the warm key, and no live background task.
  const idle = (key) => !pool.busy?.(key) && !(pool.pending?.(key) > 0) && !(pool.background?.(key)?.length > 0);
  const pending = new Map();          // warm key -> timer handle
  const targets = new Map();          // warm key -> the target its last turn froze (/agents compact)
  const running = new Set();          // warm keys with a fire() in progress
  // Keys warned and waiting to compact → { stamp, ready }; `ready` = handoff written but work was pending, so the next quiet
  // tick compacts. Cleared on compaction, or when the session reads below the warn threshold again.
  const warned = new Map();
  const ratio = () => compactionRatio(getConfig());
  // `cooling` (a duration) wins over `cooling_ms`.
  const _cool = (o) => parseDuration(o?.cooling) ?? parseDuration(o?.cooling_ms);
  const coolingMs = () => _cool(cfg()) ?? DEFAULT_COOLING_MS;
  const pendingAlert = new Map();     // warm key -> the alert timer armed beside its cooling timer
  const pendingIdle = new Map();      // warm key -> the idle_after timer armed beside its cooling timer

  // Per-conversation overrides arrive on afterTurn under config.yaml's own `compaction:` key names, so one being can differ from
  // the node. Absent or unusable ⇒ the node's answer. Booleans are rejected (Number(true) is 1, so `ratio: true` would mean never
  // compact, and an overflowed session is reset and lost); numeric strings are accepted.
  const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;
  const coolingFor = (o) => _cool(o) ?? coolingMs();
  // A duration; unset = off.
  const alertBeforeFor = (o) => parseDuration(o?.alert_before) ?? parseDuration(cfg().alert_before);
  // A size like ratio (0.03, "3%", "30k"); 0 = warn at the compact threshold.
  const warnGapFor = (o, window) => parseSize(o?.warn_gap, window, { zero: true }) ?? parseSize(cfg().warn_gap, window, { zero: true }) ?? DEFAULT_WARN_GAP;
  // '' when compaction_warn_notice is blank.
  const warnNoticeBody = (agent, tokens, window, path) => {
    const raw = getConfig()?.compaction_warn_notice;
    const tpl = (raw === undefined || raw === null) ? DEFAULT_WARN_NOTICE
      : (typeof raw === 'string' && raw.trim()) ? raw : '';
    if (!tpl) return '';
    const percent = window > 0 ? Math.round((tokens / window) * 100) : 0;
    return fill(tpl, { agent, percent, path });
  };
  // Past this second, higher ratio the compaction runs with no cooling wait: a conversation that stays busy re-arms the timer for
  // ever, and a session that overshoots the window is reset. Unset = off; above 1 is rejected.
  const criticalFor = (o, window) => parseSize(o?.critical_ratio, window) ?? parseSize(cfg().critical_ratio, window);
  // `??`, not AND: one conversation can turn compaction back on while the node has it off. idle_after: unset = off.
  const idleAfterFor = (o) => parseDuration(o?.idle_after) ?? parseDuration(cfg().idle_after);
  const enabledFor = (o) => (o?.enabled ?? cfg().enabled) !== false;

  // Posts compaction_alert_notice, only if a compaction is due at that moment.
  async function alertNow(key, target, inMs) {
    pendingAlert.delete(key);
    try {
      const raw = getConfig()?.compaction_alert_notice;
      const tpl = (raw === undefined || raw === null) ? DEFAULT_ALERT_NOTICE : (typeof raw === 'string' && raw.trim()) ? raw : '';
      if (!tpl || !target.noticeWarn) return;
      const { tokens } = dueFor(target, { ratio: target.ratio });
      const window = Number(target.window) || 0;
      if (!Number.isFinite(tokens) || !(window > 0)) return;
      if (tokens < Math.round(window * Math.max(0, target.ratio - target.warnGap))) return;
      const text = fill(tpl, { agent: String(key).split(':')[0], chat: target.chat ?? '', in: formatDuration(inMs), percent: Math.round((tokens / window) * 100) });
      await target.noticeWarn({ text });
    } catch (e) { onLog(`compact ${key}: alert failed: ${e?.message ?? e}`); }
  }
  const clearIdle = (key) => { const h = pendingIdle.get(key); if (h !== undefined) { scheduler.clear(h); pendingIdle.delete(key); } };
  const clearAlert = (key) => { const a = pendingAlert.get(key); if (a !== undefined) { scheduler.clear(a); pendingAlert.delete(key); } };

  // `force` (/agents compact): compact whatever the size, with a fresh handoff first. `idleTrigger` (idle_after): the same
  // whatever the size; a thread with no turn since its last compaction reads 0 tokens, so it is not compacted twice.
  async function fire(key, target, { force = false, idleTrigger = false } = {}) {
    if (idleTrigger) pendingIdle.delete(key); else pending.delete(key);
    if (running.has(key)) return { compacted: false, reason: 'a compaction is already running' };
    running.add(key);
    try {
      const compactRatio = target.ratio ?? ratio();
      const { due: over, tokens, threshold } = dueFor(target, { ratio: compactRatio });
      const idleDue = idleTrigger && tokens > 0;
      if (idleTrigger && !idleDue) return { compacted: false, tokens };
      const due = force || over || idleDue;
      // No session file: nothing to measure.
      if (!Number.isFinite(tokens)) return { compacted: false, reason: 'no session file to measure' };
      // {agent} is the first segment of the warm key (`<being>:<engine>:<surface>:<slug>`).
      const agent = String(key).split(':')[0];
      // Two thresholds: warn first (handoff + notice), then compact. A compact-due session is also warn-due.
      const window = Number(target.window) || 0;
      const warnGap = Number.isFinite(target.warnGap) ? target.warnGap : DEFAULT_WARN_GAP;
      const warnRatio = Math.max(0, compactRatio - warnGap);
      const warnDue = due || tokens >= Math.round(window * warnRatio);
      // Below warn: re-arm the once-guard. A fresh or just-compacted thread lands here.
      if (!warnDue) { warned.delete(key); return { compacted: false, tokens }; }
      // Warn, once per thread.
      let handoff = null;  // null = none configured; true/false = the handoff turn ran / failed
      let written = false;  // the handoff turn ran and replied
      if (force || !warned.has(key)) {
        // Frozen here so the prompt, the notice and the welcome name the same file.
        const stamp = stampOf(now());
        warned.set(key, { stamp, ready: false });
        // The handoff: one turn on the same session, still holding the full context, writes its handoff file. A failure does not
        // stop the compaction, and the output is not posted.
        const handoffPrompt = resolveTpl(cfg().handoff_prompt, agent, stamp);
        if (handoffPrompt) {
          try {
            const r = await pool.run(key, handoffPrompt, () => {}, { brainOptions: target.brainOptions, klass: target.klass });
            handoff = true;
            written = typeof r?.text === 'string' && r.text.trim() !== '';
          } catch (e) { handoff = false; onLog(`compact ${key}: handoff turn failed (compacting anyway): ${e?.message ?? e}`); }
        }
        const rel = MD_PATH.exec(handoffPrompt)?.[0] ?? `handoffs/${agent}.handoff.md`;
        const cwd = target.folder ?? target.brainOptions?.cwd;  // the being's own room folder, which is not always its cwd
        const body = warnNoticeBody(agent, tokens, window, cwd && !isAbsolute(rel) ? join(cwd, rel) : rel);
        if (body) {
          try { await target.noticeWarn?.({ text: body }); }
          catch (e) { onLog(`compact ${key}: warn notice failed: ${e?.message ?? e}`); }
        }
      }
      const warn = warned.get(key);
      // Short of the compact ratio, a handoff just written compacts now if the conversation is idle, else at the next quiet tick.
      // A failed or empty handoff, or compact_after_handoff: false, waits for `ratio`.
      if (!due) {
        if (cfg().compact_after_handoff === false) return { compacted: false, tokens };
        if (written) { if (!idle(key)) { warn.ready = true; return { compacted: false, tokens }; } }
        else if (!warn.ready) return { compacted: false, tokens };
      }
      onLog(`compacting ${key} (${tokens} tok ${force ? '— on demand' : idleDue && !over ? '— idle' : due ? `>= ${threshold}` : '— handoff written'})`);
      // Same brainOptions as the turn, so the live entry is reused: never a second session on the same jsonl.
      await pool.run(key, '/compact', () => {}, { brainOptions: target.brainOptions, klass: target.klass });
      warned.delete(key);  // the next growth warns again
      // Re-feed the identity, with the welcome to append after it (only compaction passes one). Only after a compact that
      // succeeded, and in its own catch so the log tells the two failures apart.
      try { await target.armIdentityRefresh?.(resolveTpl(cfg().welcome, agent, warn.stamp)); }
      catch (e) { onLog(`compact ${key}: compacted, but arming the identity re-feed failed: ${e?.message ?? e}`); }
      // The confirmation line; the warn above is the primary notice.
      try { await target.noticeCompacted?.({ tokens }); }
      catch (e) { onLog(`compact ${key}: compacted, but the admin-channel notice failed: ${e?.message ?? e}`); }
      return { compacted: true, tokens, window, handoff };
    } catch (e) {
      onLog(`compact ${key}: ${e?.message ?? e}`);
      return { compacted: false, reason: String(e?.message ?? e) };
    } finally { running.delete(key); }
  }

  return {
    // Called after every bot turn; (re)arms the conversation's cooling timer.
    afterTurn({ key, klass = 'conversation', sessionId, model, cwd, folder = null, allowedTools, compaction, armIdentityRefresh, noticeCompacted, noticeWarn, chat = null } = {}) {
      const over = _obj(compaction);
      if (!pool || !key || !sessionId) return;
      // Everything the fire needs is frozen onto the target: the turn that armed it decides the policy, the being and the
      // conversation the notices name.
      const { window, ratio: frozenRatio } = compactionPolicy(getConfig(), model, over);
      const target = { klass, sessionId, model, window, ratio: frozenRatio, warnGap: warnGapFor(over, window), chat, armIdentityRefresh, noticeCompacted, noticeWarn, folder, brainOptions: { sessionId, cwd, model, allowedTools } };
      targets.set(key, target);  // kept with compaction off, for /agents compact
      if (!enabledFor(over)) return;
      const prev = pending.get(key);
      if (prev !== undefined) scheduler.clear(prev);
      clearAlert(key);
      clearIdle(key);
      // Already critical: don't wait. criticalOver reads only a bounded tail of the session file, since this runs after every
      // turn. A probe that throws falls back to the normal wait.
      const critical = criticalFor(over, window);
      let urgent = false;
      if (critical != null) {
        try { urgent = criticalOver(target, { ratio: critical }) === true; }
        catch (e) { onLog(`compact ${key}: critical probe failed, falling back to the cooling wait: ${e?.message ?? e}`); }
      }
      if (urgent) onLog(`${key} is past the critical ratio ${critical} - compacting now, not waiting for quiet`);
      const cooling = coolingFor(over);
      const h = scheduler.set(() => fire(key, target), urgent ? 0 : cooling);
      h?.unref?.();
      pending.set(key, h);
      // No alert on the no-wait path, or unless alert_before < cooling.
      const before = urgent ? null : alertBeforeFor(over);
      if (before != null && before < cooling) {
        const a = scheduler.set(() => alertNow(key, target, before), cooling - before);
        a?.unref?.();
        pendingAlert.set(key, a);
      }
      const idleAfter = idleAfterFor(over);
      if (idleAfter != null) {
        const i = scheduler.set(() => fire(key, target, { idleTrigger: true }), idleAfter);
        i?.unref?.();
        pendingIdle.set(key, i);
      }
    },
    // /agents compact: fire now, forced, over the target of this key's last turn. A target frozen under a thread other than
    // `sessionId` is refused. { ok:false, reason } | { ok:true, inFlight, done: Promise<fire's result> }.
    compactNow(key, { sessionId = null } = {}) {
      const target = targets.get(key);
      if (!pool || !target) return { ok: false, reason: 'no turn has completed here since this node started' };
      if (sessionId && target.sessionId !== sessionId) return { ok: false, reason: 'its thread changed since its last turn' };
      if (running.has(key)) return { ok: false, reason: 'a compaction is already running' };
      const h = pending.get(key);
      if (h !== undefined) { scheduler.clear(h); pending.delete(key); }
      clearAlert(key);
      clearIdle(key);
      const inFlight = pool.busy?.(key) === true;
      return { ok: true, inFlight, done: fire(key, target, { force: true }) };
    },
    stop() { for (const h of pending.values()) scheduler.clear(h); pending.clear(); for (const h of pendingAlert.values()) scheduler.clear(h); pendingAlert.clear(); for (const h of pendingIdle.values()) scheduler.clear(h); pendingIdle.clear(); warned.clear(); targets.clear(); },
  };
}
