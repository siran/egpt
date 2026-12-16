// timelines.mjs — the operator's timelines (operator 2026-12-16: "everything I write, in any group, gets logged into my
// timeline, and a model orchestrates my ideas and work").
//
//   config.yaml  timelines:
//     an:
//       who: [operator]        # operator | sender names / ids
//       chats: all             # all | [chat names/ids] | { exclude: [...] }
//       orchestrator: { agent: e, configuration: opus-xhigh, every: 3h, to: "An timeline" }
//
// CAPTURE (structural, no model). The spine's one ingestion point (spine.mjs handleFast, beside transcript.log) hands every
// recorded line here, whatever its surface (Beeper's networks, the Telegram bot, the app, a chatbox, the console). A line whose
// sender a timeline's `who` names, in a chat its `chats` admits, is appended to
// <home>/timelines/<name>/<YYYY-MM-DD>.<node>.md:  `HH:MM · <network>/<chat> · #<msg id> · <text>`.
// The operator is the existing operator logic (router.isOwner, injected): each bridge sets authorized / isSender for its own
// surface, so one test serves them all. A message reaches the ingestion point once (the mouth account's copy is dropped by
// the ear gate before it); the key below also dedupes by the cross-account hash where a bridge gives one. A failing write is
// logged once and never reaches ingestion.
//
// ORCHESTRATOR. Per timeline, every `every`, a turn of `agent` (with `configuration`) reads the lines added since the cursor
// (state.<node>.json: a byte offset per day file) and the current map.md, replies with the rewritten map and a short digest;
// the service writes map.md and posts the digest to `to`. The turn and the post are boot's (injected), so the turn runs
// through the one brain path and the post through the spine's normal send. The prompt lives in
// config/skeletons/timeline-orchestrator.md.
import { appendFile as fsAppend, mkdir as fsMkdir, readFile as fsRead, readdir as fsReaddir, writeFile as fsWrite, rename as fsRename, stat as fsStat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrequency } from './heartbeat-loader.mjs';
import { hhmm } from '../dispatch-line.mjs';

export const PROMPT_FILE = fileURLToPath(new URL('../../config/skeletons/timeline-orchestrator.md', import.meta.url));
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MIN_EVERY_MS = 60_000;
const LINE_RE = /^[0-9]{2}:[0-9]{2} · /;
const MAX_TEXT = 2000;
const MAX_PROMPT_LINES_BYTES = 400_000;

const strList = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);

/** Read config.timelines → { timelines: [...], problems: [string] }. A bad entry is skipped and named, never fatal. */
export function parseTimelines(cfg) {
  const out = [], problems = [];
  const block = cfg?.timelines;
  if (block == null) return { timelines: out, problems };
  if (typeof block !== 'object' || Array.isArray(block)) return { timelines: out, problems: ['timelines: must be a map of <name> → { who, chats, orchestrator }'] };
  for (const [name, t] of Object.entries(block)) {
    const bad = (why) => problems.push(`timelines.${name}: ${why} — skipped`);
    if (!NAME_RE.test(name)) { bad('the name must be letters, digits, . _ - (it names a folder)'); continue; }
    if (!t || typeof t !== 'object' || Array.isArray(t)) { bad('must be a map'); continue; }
    const who = t.who == null ? ['operator'] : strList(t.who);
    if (!who.length || (t.who != null && typeof t.who !== 'string' && !Array.isArray(t.who))) { bad('who: must be operator, or a list of sender names / ids'); continue; }
    let chats = 'all';
    if (t.chats != null && t.chats !== 'all') {
      if (Array.isArray(t.chats)) chats = { include: strList(t.chats) };
      else if (t.chats && typeof t.chats === 'object' && Array.isArray(t.chats.exclude)) chats = { exclude: strList(t.chats.exclude) };
      else { bad('chats: must be all, a list of chats, or { exclude: [...] }'); continue; }
    }
    let orchestrator = null;
    if (t.orchestrator != null) {
      const o = t.orchestrator;
      if (!o || typeof o !== 'object' || Array.isArray(o)) { bad('orchestrator: must be a map { agent, configuration, every, to }'); continue; }
      const agent = typeof o.agent === 'string' ? o.agent.trim() : '';
      const everyMs = parseFrequency(o.every);
      const to = typeof o.to === 'string' ? o.to.trim() : '';
      if (!agent) { bad('orchestrator.agent: the handle of the being that runs it'); continue; }
      if (everyMs == null) { bad(`orchestrator.every: "${o.every}" is not a cadence (e.g. 3h, 30m)`); continue; }
      if (everyMs < MIN_EVERY_MS) { bad('orchestrator.every: at least 1m'); continue; }
      if (!to) { bad('orchestrator.to: the chat the digest goes to (it is also where the turn runs)'); continue; }
      if (o.configuration != null && typeof o.configuration !== 'string') { bad('orchestrator.configuration: a configuration name'); continue; }
      orchestrator = { agent, configuration: o.configuration?.trim() || null, every: String(o.every), everyMs, to };
    }
    out.push({ name, who, chats, orchestrator });
  }
  return { timelines: out, problems };
}

const norm = (s) => String(s ?? '').trim().toLowerCase();

function chatAdmitted(chats, ev) {
  if (chats === 'all') return true;
  const keys = [ev.chatName, ev.chatId, `${ev.surface}/${ev.chatName}`].filter((x) => x != null).map(norm);
  const hit = (list) => list.some((c) => keys.includes(norm(c)));
  return chats.include ? hit(chats.include) : !hit(chats.exclude);
}

function dayKey(ts, timeZone) {
  const d = new Date(ts);
  if (timeZone) {
    try {
      const p = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      const at = (t) => p.find((x) => x.type === t)?.value;
      if (at('year') && at('month') && at('day')) return `${at('year')}-${at('month')}-${at('day')}`;
    } catch { /* invalid zone → UTC */ }
  }
  return d.toISOString().slice(0, 10);
}

// The network a line came from, so the orchestrator can tell surfaces apart: the bridge's own network name
// (whatsapp, telegram, instagram, app, http …), else the surface.
const networkOf = (ev) => norm(ev.raw?.network ?? ev.surface) || 'unknown';

export function timelineLine(ev, timeZone) {
  let text = String(ev.body ?? '').replace(/\s*\r?\n\s*/g, ' ⏎ ').trim();
  if (!text) text = ev.raw?.caption || ev.raw?.fileName || '';
  if (!text) return null;
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}…`;
  const chat = String(ev.chatName ?? ev.chatId ?? '?').replace(/\s*\r?\n\s*/g, ' ').trim();
  const id = ev.displayId ?? ev.msgId;
  return `${hhmm(ev.ts ?? Date.now(), timeZone)} · ${networkOf(ev)}/${chat} · ${id != null ? `#${id}` : '#?'} · ${text}`;
}

/**
 * @param {object} o
 * @param {() => object} o.getConfig
 * @param {string} o.dir            <profile>/timelines
 * @param {string} o.node           the node's file name (cleaned node_name)
 * @param {(ev) => boolean} o.isOperator   router.isOwner bound to the config
 * @param {string|null} [o.timeZone]
 * @param {() => number} [o.now]
 * @param {(ctx:{name:string, agent:string, configuration:string|null, to:string, prompt:string}) => Promise<{text?:string}>} [o.turn]  boot: the orchestrator's turn
 * @param {(ctx:{name:string, to:string, text:string}) => Promise<boolean|void>} [o.post]   boot: the digest into `to` (false = no such chat)
 */
export function createTimelines({ getConfig, dir, node, isOperator, timeZone = null, now = Date.now, io = {}, turn = null, post = null, promptFile = PROMPT_FILE, onLog = () => {} } = {}) {
  const appendFile = io.appendFile ?? fsAppend, mkdir = io.mkdir ?? fsMkdir, readFile = io.readFile ?? fsRead;
  const readdir = io.readdir ?? fsReaddir, writeFile = io.writeFile ?? fsWrite, rename = io.rename ?? fsRename, stat = io.stat ?? fsStat;
  const seen = new Set();
  let chain = Promise.resolve();
  let warned = false;
  const states = new Map();   // name → state, loaded once
  const running = new Set();

  const list = () => parseTimelines(getConfig?.() ?? {}).timelines;
  const tdir = (name) => join(dir, name);
  const stateFile = (name) => join(tdir(name), `state.${node}.json`);

  // ── capture ──
  function matches(t, ev, human) {
    if (!human) return false;
    const operator = isOperator(ev);
    return t.who.some((w) => norm(w) === 'operator' ? operator : (norm(ev.senderName) === norm(w) || (ev.senderId != null && String(ev.senderId) === w)));
  }
  function capture(ev, { human = true } = {}) {
    try {
      const ts = ev.ts ?? now();
      const hit = list().filter((t) => matches(t, ev, human) && chatAdmitted(t.chats, ev));
      if (!hit.length) return Promise.resolve(0);
      const line = timelineLine(ev, timeZone);
      if (!line) return Promise.resolve(0);
      const key = `${ev.kind}\0${ev.msgHash ?? `${ev.surface}\0${ev.chatId}\0${ev.msgId ?? ev.displayId ?? line}`}`;
      if (seen.has(key)) return Promise.resolve(0);
      seen.add(key);
      if (seen.size > 5000) seen.delete(seen.values().next().value);
      const file = `${dayKey(ts, timeZone)}.${node}.md`;
      const job = chain.then(async () => {
        for (const t of hit) {
          try { await mkdir(tdir(t.name), { recursive: true }); await appendFile(join(tdir(t.name), file), `${line}\n`, 'utf8'); }
          catch (e) { if (!warned) { warned = true; onLog(`timelines: write to ${t.name} failed (logged once, ingestion unaffected): ${e?.message ?? e}`); } }
        }
        return hit.length;
      });
      chain = job.catch(() => {});
      return job;
    } catch (e) {
      if (!warned) { warned = true; onLog(`timelines: capture failed (logged once, ingestion unaffected): ${e?.message ?? e}`); }
      return Promise.resolve(0);
    }
  }
  const flush = () => chain;

  // ── state ──
  async function stateOf(name) {
    if (states.has(name)) return states.get(name);
    let s = { cursors: {}, lastAttemptAt: null, lastRunAt: null, lastLines: 0, lastError: null };
    try { s = { ...s, ...JSON.parse(await readFile(stateFile(name), 'utf8')) }; } catch { /* none yet */ }
    states.set(name, s);
    return s;
  }
  async function saveState(name, s) {
    await mkdir(tdir(name), { recursive: true });
    const tmp = `${stateFile(name)}.tmp`;
    await writeFile(tmp, JSON.stringify(s, null, 2), 'utf8');
    await rename(tmp, stateFile(name));
  }

  async function dayFiles(name) {
    try { return (await readdir(tdir(name))).filter((f) => /^\d{4}-\d\d-\d\d\..+\.md$/.test(f)).sort(); } catch { return []; }
  }
  // The lines added since the cursor, across every node's day files (each node writes its own).
  async function newLines(name, cursors) {
    const lines = [], next = { ...cursors };
    for (const f of await dayFiles(name)) {
      let size = 0;
      try { size = (await stat(join(tdir(name), f))).size; } catch { continue; }
      const from = Math.min(cursors[f] ?? 0, size);
      if (size <= from) continue;
      const buf = Buffer.from(await readFile(join(tdir(name), f)));
      const text = buf.subarray(from, size).toString('utf8');
      const cut = text.lastIndexOf('\n');
      if (cut < 0) continue;                       // a half-written line waits for the next run
      for (const l of text.slice(0, cut).split('\n')) if (LINE_RE.test(l)) lines.push(`${f.slice(0, 10)} ${l}`);
      next[f] = from + Buffer.byteLength(text.slice(0, cut + 1));
    }
    return { lines, next };
  }
  async function linesToday(name) {
    const f = join(tdir(name), `${dayKey(now(), timeZone)}.${node}.md`);
    try { return String(await readFile(f, 'utf8')).split('\n').filter((l) => LINE_RE.test(l)).length; } catch { return 0; }
  }

  // ── orchestrator ──
  const buildPrompt = (t, map, lines) => String(readFileSync(promptFile, 'utf8'))
    .replaceAll('{name}', t.name).replaceAll('{now}', new Date(now()).toISOString()).replaceAll('{to}', t.orchestrator.to)
    .replaceAll('{map}', map.trim() || '(no map yet — this is the first run)').replaceAll('{lines}', lines.join('\n'));

  const tag = (text, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(text); return m ? m[1].trim() : null; };

  // Decide whether a run has anything to do; returns { skip } or { run } (the work, not yet started).
  async function prepare(t, { force = false } = {}) {
    if (!t.orchestrator) return { skip: 'no orchestrator configured' };
    if (running.has(t.name)) return { skip: 'already running' };
    const s = await stateOf(t.name);
    const { lines, next } = await newLines(t.name, s.cursors);
    if (!lines.length) {
      if (!force) { s.lastAttemptAt = now(); await saveState(t.name, s).catch(() => {}); }
      return { skip: 'no new lines since the last run' };
    }
    running.add(t.name);
    const run = async () => {
      try {
        s.lastAttemptAt = now();
        if (typeof turn !== 'function') throw new Error('no turn runner wired');
        let map = ''; try { map = await readFile(join(tdir(t.name), 'map.md'), 'utf8'); } catch { /* first run */ }
        let used = lines, over = 0;
        while (used.join('\n').length > MAX_PROMPT_LINES_BYTES && used.length > 1) { used = used.slice(Math.ceil(used.length / 4)); over = lines.length - used.length; }
        const res = await turn({ name: t.name, agent: t.orchestrator.agent, configuration: t.orchestrator.configuration, to: t.orchestrator.to, prompt: buildPrompt(t, map, over ? [`(… ${over} older lines omitted — too many for one run)`, ...used] : used) });
        const reply = String(res?.text ?? '');
        const newMap = tag(reply, 'map');
        if (!newMap) throw new Error('the reply had no <map>…</map> — nothing written, cursor not moved');
        await mkdir(tdir(t.name), { recursive: true });
        const tmp = join(tdir(t.name), 'map.md.tmp');
        await writeFile(tmp, `${newMap}\n`, 'utf8');
        await rename(tmp, join(tdir(t.name), 'map.md'));
        s.cursors = next; s.lastRunAt = now(); s.lastLines = lines.length; s.lastError = null;
        await saveState(t.name, s);
        const digest = tag(reply, 'digest');
        if (digest && digest !== '…') {
          try { if ((await post?.({ name: t.name, to: t.orchestrator.to, text: digest })) === false) onLog(`timelines ${t.name}: chat "${t.orchestrator.to}" not found — digest not posted`); }
          catch (e) { onLog(`timelines ${t.name}: digest not posted — ${e?.message ?? e}`); }
        }
        return { ok: true, lines: lines.length };
      } catch (e) {
        s.lastError = String(e?.message ?? e).slice(0, 200);
        onLog(`timelines ${t.name}: run failed — ${s.lastError}`);
        await saveState(t.name, s).catch(() => {});
        return { ok: false, error: s.lastError };
      } finally { running.delete(t.name); }
    };
    return { run, lines: lines.length };
  }

  // The spine's tick: start every orchestrator that is due. Never awaited by the tick.
  function tick(at = now()) {
    for (const t of list()) {
      if (!t.orchestrator || running.has(t.name)) continue;
      stateOf(t.name).then(async (s) => {
        if (s.lastAttemptAt != null && at - s.lastAttemptAt < t.orchestrator.everyMs) return;
        if (running.has(t.name)) return;
        s.lastAttemptAt = at;   // claim the slot before the async work, so a slow read cannot double-fire
        const p = await prepare(t);
        if (p.run) await p.run();
      }).catch((e) => onLog(`timelines ${t.name}: ${e?.message ?? e}`));
    }
  }

  const hm = (ms) => hhmm(ms, timeZone);
  const what = (t) => `${t.who.join(', ')} · ${t.chats === 'all' ? 'all chats' : t.chats.include ? t.chats.include.join(', ') : `all but ${t.chats.exclude.join(', ')}`}`;

  const filtered = (name) => (name ? list().filter((t) => norm(t.name) === norm(name)) : list());

  /** This node's answer to /timelines [name]: one line per timeline. null = nothing to say (a name this node lacks). */
  async function describe({ name = null, always = false } = {}) {
    const ts = filtered(name);
    const problems = parseTimelines(getConfig?.() ?? {}).problems;
    if (!ts.length && name && !always) return null;
    if (!ts.length) return `timelines · ${node}: none configured${problems.length ? `\n${problems.join('\n')}` : ''}`;
    const rows = [];
    for (const t of ts) {
      const s = await stateOf(t.name);
      const o = t.orchestrator;
      const last = s.lastRunAt ? `${s.lastRunAt ? new Date(s.lastRunAt).toISOString().slice(0, 10) : ''} ${hm(s.lastRunAt)} (${s.lastLines} lines)` : 'never';
      const next = !o ? 'no orchestrator' : s.lastAttemptAt == null ? 'due now' : `${dayKey(s.lastAttemptAt + o.everyMs, timeZone)} ${hm(s.lastAttemptAt + o.everyMs)}`;
      rows.push(`• ${t.name} — ${what(t)} · today ${await linesToday(t.name)} lines · last orchestration ${last}${s.lastError ? ` (last run failed: ${s.lastError})` : ''} · next ${next}${o ? ` · every ${o.every} by ${o.agent} → ${o.to}` : ''}`);
    }
    return `timelines · ${node}:\n${rows.join('\n')}${problems.length ? `\n${problems.join('\n')}` : ''}`;
  }

  /** /timelines [name] update: start the orchestrators now. Returns the reply (null: this node has no such timeline). */
  async function update({ name = null, always = false } = {}) {
    const ts = filtered(name);
    if (!ts.length) return name && !always ? null : `timelines · ${node}: ${name ? `no timeline "${name}"` : 'none configured'}`;
    const rows = [];
    for (const t of ts) {
      const p = await prepare(t, { force: true });
      if (p.skip) { rows.push(`• ${t.name}: ${p.skip}`); continue; }
      p.run();   // the turn takes minutes; the digest lands in the chat when it is done
      rows.push(`• ${t.name}: updating from ${p.lines} new lines — the digest goes to ${t.orchestrator.to}`);
    }
    return `timelines · ${node}:\n${rows.join('\n')}`;
  }

  return { capture, flush, tick, describe, update, prepare, list, stateOf };
}
