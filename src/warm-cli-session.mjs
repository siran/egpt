// warm-cli-session.mjs — one resident `claude` CLI process (stream-json in and out) that answers each
// user message as a turn, so the process and its context stay warm between turns.
//
// The session contract warm-sessions.mjs (createWarmPool) expects: turn, inject, interrupt, close,
// reconfigure, background, backgroundTasks, backgroundOutcome, orphan (an `adopt`ed process: src/cli-host.mjs).
// The pool owns lazy-warm, eviction and per-key serialization; this manages ONE process, ONE turn at a time.
//
// `inject` steers the running turn. The CLI absorbs a mid-turn line at a tool boundary; during pure-text
// generation it does not, and answers it in a turn of its own afterwards. A successful stdin write says
// nothing about ingestion, so `--replay-user-messages` is required: the CLI echoes each line (isReplay)
// when it takes it, and that echo is the only acknowledgement.
// `inject` returns `false` (nothing handed over) or `{ ack }`, which settles from CLI events only, never a
// clock: `{ok:true}` on the echo, `{ok:false, reason}` if the turn ends, fails, or the process goes first.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildClaudeArgs } from './claude-args.mjs';
import { lowerChild } from './process-priority.mjs';
import { isDeadSessionError } from './brain-errors.mjs';

// The stream-json line for ONE user message; a steered line is byte-identical to a turn's.
function userLine(text) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: String(text ?? '') }] } }) + '\n';
}
// The CLI's own stop (/agents stop): the turn's `result` is error_during_execution; process and session id
// survive, its background agents do not.
let interruptSeq = 0;
function interruptLine() {
  return JSON.stringify({ type: 'control_request', request_id: `egpt-interrupt-${++interruptSeq}`, request: { subtype: 'interrupt' } }) + '\n';
}
// What a live process takes without a reopen. verboseThinking is ours alone.
const LIVE_REQUEST = {
  model: (v) => ({ subtype: 'set_model', model: v }),
  effort: (v) => ({ subtype: 'apply_flag_settings', settings: { effortLevel: v } }),
};
export const RECONFIGURABLE = new Set([...Object.keys(LIVE_REQUEST), 'verboseThinking']);
let controlSeq = 0;

// MSYS2/Cygwin "/c/Users/.." → "C:/Users/.." for Node spawn cwd on Windows.
function normalizeCwd(p) {
  if (!p) return p;
  const m = p.match(/^\/([a-zA-Z])\/(.*)$/);
  return m ? `${m[1].toUpperCase()}:/${m[2]}` : p;
}

// The one argument of each tool's input that a tool_use stub shows. Never the result.
const TOOL_HEADLINE_FIELDS = {
  Bash: ['command'],
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['file_path', 'notebook_path'],
  Glob: ['pattern'],
  Grep: ['pattern'],
  WebFetch: ['url'],
  WebSearch: ['query'],
  Task: ['description'],
  Agent: ['description'],
};

// An unknown tool shows its first string field no longer than this, which skips payload blobs.
const UNKNOWN_FIELD_MAX = 200;

// How many unreadable stdout lines one session logs before it stops.
const UNREADABLE_LOG_CAP = 5;

// A background completion's own turn starts 50-110ms after its notification; past this a waiting turn goes ahead.
const SELF_TURN_START_MS = 5_000;
// Summary for a CLI-run turn that began under the previous spine.
const ACROSS_RESTART = 'a background task (reported across a restart)';

// A written turn gets output within seconds (a cold boxed --resume ~13s); nothing at all past this means
// nobody reads the pipe, and the pool retries once, fresh.
const FIRST_EVENT_MS = 120_000;

// Finished background tasks kept in `outcomes`, and the max chars of each message.
const OUTCOMES_KEPT = 50;
const OUTCOME_MAX = 200;
// The CLI's end states: task_notification says `stopped` where task_updated says `killed`.
const ENDED = { completed: 'completed', failed: 'failed', stopped: 'stopped', killed: 'stopped' };

// Max length of a stub's summary, ellipsis included: it goes into a chat once per tool call.
const SUMMARY_MAX = 60;

// Stubs are posted into a chat, so credentials are masked, before truncation. Biased to over-redact.
// Order matters; each pattern replaces only the secret.
const SECRET_PATTERNS = [
  // user:pass in a URL. The ':' is required, so a bare username (ssh://user@host) still renders.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]*@/gi, '$1***@'],
  // curl basic auth: -u / --user
  [/(^|\s)(-u|--user)(?:\s+|=)(?:'[^']*'|"[^"]*"|\S+)/g, '$1$2 ***'],
  // curl's glued -uuser:pass; the colon leaves flags like -utf8 alone
  [/(^|\s)(-u)[^\s:'"]+:[^\s'"]*/g, '$1$2 ***'],
  // Authorization header; stops at a quote so `-H "..."` keeps its closing one
  [/(authorization\s*:\s*)((?:bearer|basic|token|digest)\s+)?[^\s'"]+/gi, '$1$2***'],
  // a bare Bearer token; length-gated so prose is left alone
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
  // --password x, --token x, --api-key=x
  [/(^|\s)(--?(?:password|passwd|pwd|pass|token|api[-_]?key|apikey|secret|credential)s?)(?:\s+|=)(?:'[^']*'|"[^"]*"|\S+)/gi, '$1$2 ***'],
  // key=value in a query or env assignment (EGPT_RELAY_PASSWORD=x); a quoted value is taken whole
  [/([\w.-]*(?:password|passwd|pwd|token|api[-_]?key|apikey|secret))\s*=\s*(?:'[^']*'|"[^"]*"|[^\s&'"]+)/gi, '$1=***'],
  // bare keys: sk-…, GitHub tokens, JWTs
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9._-]{8,})/g, '***'],
];

export function redactSecrets(s) {
  let out = String(s ?? '');
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

// `Name(<short summary>)` of a tool_use block, or `Name()` when its input has nothing usable.
export function renderToolUse(block) {
  const name = typeof block?.name === 'string' ? block.name : '';
  if (!name) return '';
  const input = block?.input;
  let raw = null;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const f of TOOL_HEADLINE_FIELDS[name] ?? []) {
      if (typeof input[f] === 'string' && input[f].trim()) { raw = input[f]; break; }
    }
    // unknown tool, or headline field missing: first compact string
    if (raw === null) {
      for (const v of Object.values(input)) {
        if (typeof v === 'string' && v.trim() && v.length <= UNKNOWN_FIELD_MAX) { raw = v; break; }
      }
    }
  }
  if (raw === null) return `${name}()`;
  // one line first (every pattern above is single-line), then redact, then truncate
  let s = raw.replace(/\s+/g, ' ').trim();
  s = redactSecrets(s);
  if (s.length > SUMMARY_MAX) s = s.slice(0, SUMMARY_MAX - 1) + '…';
  return s ? `${name}(${s})` : `${name}()`;
}

// A background task's description as shown everywhere: its first non-empty line (the CLI describes a
// background Bash by its whole command), redacted and capped, "…" if anything was left out; none → task id.
const DESCRIPTION_MAX = 80;
function describeTask(t) {
  const lines = String(t.description ?? '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!lines.length) return t.task_id;
  const s = redactSecrets(lines[0]);
  return s.length > DESCRIPTION_MAX || lines.length > 1 ? s.slice(0, DESCRIPTION_MAX - 1) + '…' : s;
}

// verboseThinking: an assistant event's blocks, in order, onto pending.verboseBlocks: text and thinking
// verbatim, tool_use as a stub unless the mode is 'text'. Tool results never appear.
function pushVerboseBlocks(pending, content, tools) {
  for (const c of content) {
    if (c?.type === 'text' && typeof c.text === 'string' && c.text) pending.verboseBlocks.push(c.text);
    else if (c?.type === 'thinking' && typeof c.thinking === 'string' && c.thinking) pending.verboseBlocks.push(c.thinking);
    else if (tools && c?.type === 'tool_use' && typeof c.name === 'string' && c.name) pending.verboseBlocks.push(renderToolUse(c));
  }
}
// true | 'text' | false; anything else is false.
export const verboseOf = (v) => (v === 'text' ? 'text' : v === true);

// The claude binary as a full path: a Windows service has a minimal PATH, and changing process.env.PATH
// at runtime does not reliably reach spawn's search. Override, else ~/.local/bin, else PATH.
function resolveClaudeBin(explicit) {
  const override = explicit || process.env.EGPT_CLAUDE_BIN;
  if (override) return override;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const local = join(homedir(), '.local', 'bin', exe);
  try { if (existsSync(local)) return local; } catch { /* fall through to PATH */ }
  return 'claude';
}

export function createWarmCliSession(options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  const _spawn = options.spawn || nodeSpawn;   // injectable for tests
  // verboseThinking on: the turn's `text` is the full transcript instead of the CLI's `result`.
  let verboseThinking = verboseOf(options.verboseThinking);
  const opts = { ...options };      // what a (re)spawn builds its argv from; reconfigure() updates it
  const controls = new Map();       // control request id → { resolve, reject }
  let orphan = null;                // an adopted turn the previous spine started, until it ends
  let proc = null;
  let stdoutBuf = '';
  let unreadable = 0;   // stdout lines that could not be parsed
  let stderrBuf = '';
  let sessionId = options.sessionId ?? null;
  let pending = null;   // { resolve, reject, onUpdate, acc, settled }
  let closed = false;
  // BACKGROUND WORK. background_tasks_changed lists the CLI's background tasks; each ends with a
  // task_notification. A turn in flight absorbs it; with none, the CLI starts a turn of its own, whose
  // answer is reported up (onBackgroundDone) so the spine wakes the being to send it.
  // Never interrupt that turn: an interrupt also kills every other running background agent.
  let background = new Map();       // task_id -> { description, since, taskType?, parentTaskId?, ambient? }, still running
  let finished = [];                // completions no turn has taken yet
  let finishedIds = [];             // their task ids, alongside `finished`
  const adoptedAt = Date.now();
  const outcomes = new Map();       // task_id -> { status, message, at }: how each ended, the last OUTCOMES_KEPT
  let selfTurn = null;              // the CLI's own turn on `finished` / `stray`: { done, end, timer, started, summaries, steered, interrupted }
  // Steered lines the turn ended without ingesting: the CLI answers them next, in a turn of its own.
  // Held as [{ text, seen }] until then, so the answer is reported up and no later turn() takes its
  // `result`. Same self-turn machinery as a finished background task.
  let stray = [];
  let adoptedSelf = false;          // adopted, no `result` yet: one from the CLI's own turn began under the previous spine
  let model = null;                 // the model the CLI reports in its `init` event (agent stats)
  // A listed task as kept. parentTaskId: the background agent that launched it. `ambient` (not activity,
  // says the CLI) tasks are still kept: they hold off eviction and report like any other; only the
  // liveness status leaves them out.
  const taskOf = (t, since) => ({ description: describeTask(t), since, ...(t.task_type ? { taskType: t.task_type } : {}), ...(t.parent_task_id ? { parentTaskId: t.parent_task_id } : {}), ...(t.ambient === true ? { ambient: true } : {}) });
  // The being link (src/spine/being-link.mjs) of an UNBOXED session: its credential rides the spawn env,
  // revoked at close. A boxed session gets it from the launcher instead.
  const link = typeof options.beingLink?.mint === 'function' ? options.beingLink.mint() : null;
  // and the sub-agent model/effort (config `background_agents`)
  const extraEnv = [...(link ? link.env : []), ...(Array.isArray(options.backgroundAgentEnv) ? options.backgroundAgentEnv : [])];
  const env = extraEnv.length ? { ...process.env, ...Object.fromEntries(extraEnv.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])) } : null;

  function spawnProc() {
    // --replay-user-messages is what makes inject() acknowledgeable (see header).
    // The LIVE sessionId, not the one in options: a respawn after the process died must --resume the
    // thread. null = fresh thread (claude-args emits --session-id); --session-id on an existing id fails.
    const args = ['--input-format', 'stream-json', '--replay-user-messages', ...buildClaudeArgs({ ...opts, sessionId })];
    const cwd = normalizeCwd(options.cwd);
    // A missing cwd makes spawn fail with a misleading `spawn <bin> ENOENT`, so check it first.
    if (cwd && !existsSync(cwd)) {
      throw new Error(`warm-cli: cwd does not exist: ${cwd} — check the being's config 'cwd' (a double-quoted backslash YAML path gets mangled; use forward slashes)`);
    }
    const bin = resolveClaudeBin(options.bin);
    onLog(`warm-cli: spawn ${bin} ${args.join(' ')}`);
    attach(_spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) }));
    lowerChild(proc.pid, { onLog, setPriority: options.setPriority });
  }
  function attach(p) {
    proc = p;
    proc.stdout?.setEncoding?.('utf8');
    proc.stdout?.on('data', onStdout);
    proc.stderr?.setEncoding?.('utf8');
    proc.stderr?.on('data', (d) => { stderrBuf = (stderrBuf + d).slice(-2000); });
    proc.on('close', onClose);
    proc.on('error', (err) => failPending(err));
  }

  // The CLI's own turn, expected or running. turn() waits behind it: the CLI runs it first.
  function expectSelfTurn() {
    if (selfTurn) return selfTurn;
    let end;
    const done = new Promise((r) => { end = r; });
    const timer = setTimeout(() => {
      onLog(`warm-cli: ${finished.length} background completion(s) and ${stray.length} steered line(s) and no turn followed in ${SELF_TURN_START_MS}ms`);
      finished = [];
      finishedIds = [];
      // the CLI never ran these, so the being is asked to answer them
      const lost = stray.splice(0).map((r) => r.text);
      endSelfTurn();
      if (lost.length && typeof options.onBackgroundDone === 'function') {
        try { options.onBackgroundDone({ steered: lost }); } catch (e) { onLog(`warm-cli: onBackgroundDone threw: ${e?.message ?? e}`); }
      }
    }, SELF_TURN_START_MS);
    timer.unref?.();
    selfTurn = { done, end, timer, started: false };
    return selfTurn;
  }
  function endSelfTurn() {
    const t = selfTurn;
    selfTurn = null;
    if (t) { clearTimeout(t.timer); t.end(); }
  }
  // Records how a task ended, as the CLI said it; anything but `completed` keeps its message, redacted.
  function taskEnded(taskId, status, said) {
    let message = status === 'completed' ? '' : redactSecrets(String(said ?? '').replace(/\s+/g, ' ').trim());
    if (message.length > OUTCOME_MAX) message = message.slice(0, OUTCOME_MAX - 1) + '…';
    outcomes.delete(taskId);
    outcomes.set(taskId, { status, message: message || null, at: Date.now() });
    if (outcomes.size > OUTCOMES_KEPT) outcomes.delete(outcomes.keys().next().value);
  }

  // Not interrupted (see BACKGROUND WORK).
  function startSelfTurn() {
    const t = expectSelfTurn();
    clearTimeout(t.timer);
    t.started = true;
    t.summaries = finished.splice(0);
    t.taskIds = finishedIds.splice(0);
    t.steered = stray.splice(0);
    if (typeof options.onBackgroundDone !== 'function') { onLog(`warm-cli: the CLI answers ${t.summaries.length} finished background task(s) and ${t.steered.length} steered line(s) on its own — nobody is listening`); return; }
    onLog(`warm-cli: ${t.steered.length ? `${t.steered.length} steered line(s) the turn ended without ingesting${t.summaries.length ? ' and ' : ''}` : ''}${t.summaries.length ? `background task(s) finished (${t.summaries.join('; ')})` : ''} with no turn in flight — the CLI answers on its own, reported up when it ends`);
  }
  // The CLI's own turn ended: hand its answer up (`reply`) for the being to send. An error or empty
  // result sends the completion alone, and the being is asked to report.
  function reportSelfTurn(ev, summaries = selfTurn.summaries) {
    const stopped = selfTurn?.interrupted === true;   // /agents stop: dropped, as an interrupted turn's partial is
    const steered = selfTurn?.steered ?? [];
    // Tasks this report is for, so the spine sends it to the chats they were spawned in. Adopted mid-way,
    // the notification may already have been replayed, or only ended the task.
    const taskIds = selfTurn ? selfTurn.taskIds ?? [] : finishedIds.length ? finishedIds.splice(0) : [...outcomes].filter(([, o]) => o.at >= adoptedAt).map(([id]) => id);
    // Steered lines not echoed are still queued in the CLI: expect their turn, so a turn() waits for it.
    const later = steered.filter((r) => !r.seen);
    const took = later.length === steered.length ? steered : steered.filter((r) => r.seen);
    endSelfTurn();
    if (took.length !== steered.length) { stray = later; expectSelfTurn(); }
    if (stopped) { onLog(`warm-cli: the CLI's own turn on ${summaries.join('; ')} was stopped (/agents stop) — nothing reported up`); return; }
    if (typeof options.onBackgroundDone !== 'function') return;
    const reply = ev.subtype === 'success' && ev.is_error !== true && typeof ev.result === 'string' && ev.result.trim() ? ev.result : null;
    const said = steered.length ? { steered: took.map((r) => r.text) } : {};
    onLog(`warm-cli: the CLI's own turn on ${[...summaries, ...took.map(() => 'a steered line')].join('; ')} ended (${reply == null ? `no answer: ${ev.subtype}` : `${reply.length} chars`}) — reporting up`);
    try { options.onBackgroundDone({ summaries, ...said, ...(reply == null ? {} : { reply }), ...(taskIds.length ? { taskIds } : {}) }); } catch (e) { onLog(`warm-cli: onBackgroundDone threw: ${e?.message ?? e}`); }
  }

  function onStdout(chunk) {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let ev;
      // An unreadable line may have been the turn's `result` (the turn would then never settle), so log
      // it, redacted before truncation, up to a cap.
      try { ev = JSON.parse(t); } catch {
        if (unreadable < UNREADABLE_LOG_CAP) {
          unreadable++;
          onLog(`warm-cli: DISCARDED an unreadable stdout line (${t.length} chars, starts ${JSON.stringify(redactSecrets(t).slice(0, 120))})${unreadable === UNREADABLE_LOG_CAP ? ' — further ones on this session are not logged' : ''}`);
        }
        continue;
      }
      if (pending) pending.heard = true;
      // session id, first wins
      if (typeof ev.session_id === 'string' && !sessionId) sessionId = ev.session_id;
      if (ev.type === 'control_response') {
        const c = controls.get(ev.response?.request_id);
        if (c) { controls.delete(ev.response.request_id); if (ev.response.subtype === 'success') c.resolve(ev.response.response); else c.reject(new Error(ev.response.error || 'refused')); }
        continue;
      }
      if (ev.type === 'system') {
        if (ev.subtype === 'init' && typeof ev.model === 'string' && ev.model) model = ev.model;
        if (ev.subtype === 'background_tasks_changed') {
          const tasks = Array.isArray(ev.tasks) ? ev.tasks : [];
          if (pending) pending.bgStarted = (pending.bgStarted ?? 0) + tasks.filter((t) => !background.has(t.task_id)).length;
          const fresh = tasks.filter((t) => !background.has(t.task_id));
          background = new Map(tasks.map((t) => [t.task_id, background.get(t.task_id) ?? taskOf(t, Date.now())]));
          // the spine records the chat each was spawned in (src/spine/task-chats.mjs)
          if (fresh.length && typeof options.onTaskStart === 'function') {
            try { options.onTaskStart(fresh.map((t) => ({ taskId: t.task_id, parentTaskId: t.parent_task_id ?? null }))); } catch (e) { onLog(`warm-cli: onTaskStart threw: ${e?.message ?? e}`); }
          }
        } else if (ev.subtype === 'task_notification' && background.has(ev.task_id)) { finished.push(`${background.get(ev.task_id).description} — ${ev.status ?? 'done'}`); finishedIds.push(ev.task_id); }
        else if (ev.subtype === 'init' && !pending && (finished.length || stray.length)) startSelfTurn();
        if (ev.subtype === 'task_notification' && background.has(ev.task_id) && ENDED[ev.status]) taskEnded(ev.task_id, ENDED[ev.status], ev.reason || ev.summary);
        else if (ev.subtype === 'task_updated' && background.has(ev.task_id) && ENDED[ev.patch?.status]) taskEnded(ev.task_id, ENDED[ev.patch.status], ev.patch.error);
      }
      // a notification absorbed by a turn, the CLI's own included, which reports it with its own
      if (ev.type === 'user' && ev.isReplay === true && ev.origin?.kind === 'task-notification') {
        const s = finished.shift();
        finishedIds.shift();
        if (s && selfTurn?.started && !pending) selfTurn.summaries.push(s);
      }
      // a subagent's own events are not the being's words
      if (ev.parent_tool_use_id) continue;
      // adopted during the CLI's own turn: the previous spine saw it start, the answer is still the chat's.
      // Unless it took the waiting turn's line: then it is that turn's answer (below).
      if (ev.type === 'result' && adoptedSelf) {
        adoptedSelf = false;
        if (ev.origin?.kind === 'task-notification' && !selfTurn?.started && !pending?.openerEchoed) {
          if (pending) Object.assign(pending, { acc: '', msgBreak: false, verboseBlocks: [] });
          reportSelfTurn(ev, [ACROSS_RESTART]);
          continue;
        }
      }
      if (selfTurn?.started && !pending) {
        if (ev.type === 'user' && ev.isReplay === true && selfTurn.steered?.length) {
          const echoed = (Array.isArray(ev.message?.content) ? ev.message.content : []).filter((c) => c?.type === 'text').map((c) => c.text).join('').trim();
          const r = selfTurn.steered.find((x) => !x.seen && x.text.trim() === echoed);
          if (r) r.seen = true;
        }
        if (ev.type === 'result') reportSelfTurn(ev);
        continue;
      }
      // Injection ack: an isReplay `user` event is a line the CLI has just TAKEN. The turn's own opener is
      // consumed first, so a steer with the same text cannot be acked by it. Compared trimmed: the CLI
      // may rewrite the line.
      if (ev.type === 'user' && ev.isReplay === true && pending) {
        const echoed = (Array.isArray(ev.message?.content) ? ev.message.content : [])
          .filter((c) => c?.type === 'text').map((c) => c.text).join('').trim();
        if (!pending.openerReplayed && echoed === pending.openerText.trim()) pending.openerReplayed = pending.openerEchoed = true;
        else {
          const rec = pending.injections.find((r) => !r.done && r.text.trim() === echoed);
          if (rec) { rec.done = true; rec.settle({ ok: true }); }
        }
      }
      if (verboseThinking && ev.type === 'assistant' && ev.message?.content && pending) {
        pushVerboseBlocks(pending, ev.message.content, verboseThinking === true);
        // live preview while verbose; the `result` is authoritative
        try { pending.onUpdate?.(pending.verboseBlocks.join('\n\n')); } catch { /* caller's onUpdate */ }
      }
      // An agentic turn is many assistant messages: put ONE '\n' between their texts, or a line-anchored
      // action (reply-actions.mjs) gets welded to the previous sentence. acc only appends; the break is
      // applied by the next delta with text, never while acc is empty. It works whether the `assistant`
      // event comes before or after its deltas. verboseThinking builds its text separately.
      if (ev.type === 'assistant' && ev.message?.content && pending) pending.msgBreak = true;
      // onUpdate's { tool: true }: the being used a tool (the spine opens an ambient train on it)
      if (ev.type === 'assistant' && pending && ev.message?.content?.some?.((c) => c?.type === 'tool_use')) {
        try { pending.onUpdate?.(verboseThinking ? pending.verboseBlocks.join('\n\n') : pending.acc, { tool: true }); } catch { /* caller's onUpdate */ }
      }
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta') {
        const d = ev.event.delta;
        if (d?.type === 'text_delta' && typeof d.text === 'string' && pending) {
          if (d.text && pending.msgBreak) { if (pending.acc) pending.acc += '\n'; pending.msgBreak = false; }
          pending.acc += d.text;
          if (!verboseThinking) { try { pending.onUpdate?.(pending.acc); } catch { /* caller's onUpdate */ } }
        }
      } else if (ev.type === 'assistant' && ev.message?.content && pending && !pending.acc) {
        const text = ev.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
        if (text) { pending.acc = text; if (!verboseThinking) { try { pending.onUpdate?.(pending.acc); } catch { /* */ } } }
      } else if (ev.type === 'result') {
        // The CLI's own turn, run ahead of this turn's line: not this turn's answer, unless it echoed
        // the line (absorbed it), in which case no other `result` is coming.
        if (ev.origin?.kind === 'task-notification' && pending && !pending.openerEchoed) {
          onLog('warm-cli: the CLI ran its own turn on a finished background task ahead of this one — discarded, waiting for this turn’s own result');
          finished = [];
          Object.assign(pending, { acc: '', msgBreak: false, verboseBlocks: [] });
          continue;
        }
        if (ev.subtype === 'success') {
          // verboseThinking wins over ev.result, else the streamed acc
          const text = verboseThinking
            ? (pending?.verboseBlocks ?? []).join('\n\n')
            : (typeof ev.result === 'string' ? ev.result : (pending?.acc ?? ''));
          resolvePending(text, ev);
        } else {
          // The CLI's own `errors` first: stderr is another pipe and may not have arrived, and
          // brainpool.mjs detects a dead session from this message to retry fresh.
          const errs = (Array.isArray(ev.errors) ? ev.errors : [])
            .filter((e) => typeof e === 'string' && e.trim()).join('; ');
          const tail = stderrBuf.trim().slice(-300);
          // the CLI writes the same sentence to both pipes: say it once
          const echoed = errs && tail && (errs.includes(tail) || tail.includes(errs));
          const detail = [errs, echoed ? '' : tail].filter(Boolean).join(' — ');
          const err = pending?.interrupted
            ? Object.assign(new Error('claude: interrupted (/agents stop)'), { interrupted: true })
            : new Error(`claude: ${ev.subtype}${detail ? ` — ${detail}` : ''}`);
          // a flag, so the pool can report why it evicts without reading vendor text
          if (isDeadSessionError(err.message)) err.resumeTargetMissing = true;
          failPending(err);
        }
      }
    }
  }

  // Refuses every injection still waiting; called from every way a turn can end.
  function settleInjections(p, reason) {
    for (const rec of p?.injections ?? []) {
      if (rec.done) continue;
      rec.done = true;
      rec.settle({ ok: false, reason });
    }
  }

  function resolvePending(text, result = null) {
    if (!pending || pending.settled) return;
    pending.settled = true;
    const p = pending; pending = null;
    // The turn ended with its `result`, the process alive: the CLI runs each line it was handed and did not echo as a turn
    // Lines handed over but not echoed: the CLI runs them next as its own turn (see `stray`).
    const left = p.injections.filter((r) => !r.done).map((r) => ({ text: r.text, seen: false }));
    settleInjections(p, 'the turn ended before the CLI ingested it');
    if (left.length && proc && !closed) { stray.push(...left); expectSelfTurn(); }
    // an API error or refusal can end a "success" with is_error
    const failed = result?.is_error === true ? { failed: true, failReason: ['is_error', result.terminal_reason, result.api_error_status].filter((x) => x != null).join(' ') } : {};
    p.resolve({ text, sessionId, ...turnStats(result, p), ...failed });
    p.onEnd?.();
  }
  // Tokens used (never USD), the model, and how many background tasks the turn started.
  function turnStats(result, p) {
    const out = {};
    const u = result?.usage;
    if (u && typeof u === 'object') {
      const usage = {};
      for (const [k, from] of [['tokens_in', 'input_tokens'], ['tokens_out', 'output_tokens'], ['cache_read', 'cache_read_input_tokens'], ['cache_write', 'cache_creation_input_tokens']]) {
        if (Number.isFinite(u[from])) usage[k] = u[from];
      }
      if (Object.keys(usage).length) out.usage = usage;
    }
    if (model) out.model = model;
    if (p.bgStarted) out.bgStarted = p.bgStarted;
    return out;
  }
  function failPending(err) {
    if (pending && !pending.settled) {
      pending.settled = true;
      const p = pending; pending = null;
      settleInjections(p, `the turn failed before the CLI ingested it: ${err?.message ?? err}`);
      p.reject(err);
      p.onEnd?.();
    }
  }
  function onClose(code) {
    proc = null;
    background = new Map();
    finished = [];
    stray = [];
    endSelfTurn();
    for (const c of controls.values()) c.reject(new Error(`claude exited ${code}`));
    controls.clear();
    if (pending && !pending.settled) {
      const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(-300)}` : '';
      failPending(new Error(`claude exited ${code} mid-turn${detail}`));
    }
  }

  function control(request) {
    const request_id = `egpt-ctl-${++controlSeq}`;
    return new Promise((resolve, reject) => {
      controls.set(request_id, { resolve, reject });
      try { proc.stdin.write(JSON.stringify({ type: 'control_request', request_id, request }) + '\n'); }
      catch (e) { controls.delete(request_id); reject(e); }
    });
  }

  // ADOPTED (src/cli-host.mjs): the daemon held this process across a spine restart. Its replay arrives on
  // stdout like any output; the earlier state comes from the host.
  if (options.adopt) {
    const a = options.adopt;
    sessionId = a.sessionId ?? sessionId;
    model = a.model ?? null;
    background = new Map((a.background ?? []).map((t) => [t.task_id, taskOf(t, t.since)]));
    adoptedSelf = true;
    // a turn the previous spine was waiting on: its result is still this conversation's reply
    if (a.orphan) {
      const opener = String(a.orphan.opener ?? '');
      orphan = new Promise((resolve, reject) => {
        // echoed: the CLI took the line before the restart; else its echo is in the replay
        const echoed = a.orphan.echoed === true;
        pending = { resolve, reject, onUpdate: null, acc: '', msgBreak: false, verboseBlocks: [], settled: false, openerText: opener, openerReplayed: echoed, openerEchoed: echoed, injections: [] };
      }).then((r) => {
        if (/^\s*\//.test(opener)) return onLog(`warm-cli: the adopted turn (${opener.trim().split(/\s/)[0]}) finished — a command, nothing to deliver`);
        if (typeof options.onBackgroundDone !== 'function') return onLog('warm-cli: the adopted turn finished — nobody is listening');
        onLog('warm-cli: the adopted turn finished — reporting its reply up');
        options.onBackgroundDone({ reply: r.text });
      }, (e) => {
        onLog(`warm-cli: the adopted turn ended without a reply — ${e?.message ?? e}`);
        // process died: the being answers again; a stop or eviction ended it on purpose
        if (closed || e?.interrupted || /^\s*\//.test(opener) || typeof options.onBackgroundDone !== 'function') return;
        options.onBackgroundDone({ lost: opener, why: String(e?.message ?? e) });
      }).finally(() => { orphan = null; });
    }
    attach(a.proc);
  }

  return {
    async turn(message, onUpdate = () => {}) {
      if (closed) throw new Error('warm-cli: session closed');
      while (orphan) await orphan;
      if (pending) throw new Error('warm-cli: a turn is already in flight (the pool must serialize per key)');
      while (selfTurn || (finished.length && proc)) await expectSelfTurn().done;
      if (closed) throw new Error('warm-cli: session closed');
      if (!proc) spawnProc();
      return new Promise((resolve, reject) => {
        const p = pending = { resolve, reject, onUpdate, acc: '', msgBreak: false, verboseBlocks: [], settled: false, openerText: String(message ?? ''), openerReplayed: false, injections: [] };
        try { proc.stdin.write(userLine(message)); } catch (e) { failPending(e); }
        setTimeout(() => {
          if (pending === p && !p.heard) failPending(Object.assign(new Error(`claude: no output ${FIRST_EVENT_MS / 1000}s after the turn was written — the process is not answering`), { unresponsive: true }));
        }, FIRST_EVENT_MS).unref?.();
      });
    },
    // Steer the turn already streaming: one more line on the same stdin and NO new `pending` (the one
    // `result` covers both). Never throws; `false` = nothing handed over, and the caller queues an ordinary
    // turn. `{ ack }` only says the bytes are on their way; there is deliberately no timer.
    // absence of a 👀 in the chat is the report of that, not a made-up verdict.
    inject(message) {
      if (closed || !proc || !pending) return false;
      const text = String(message ?? '');
      let settle;
      const ack = new Promise((r) => { settle = r; });
      const rec = { text, settle, done: false };
      pending.injections.push(rec);
      try { proc.stdin.write(userLine(text)); }
      catch { rec.done = true; return false; }   // nobody holds `ack`
      return { ack };
    },
    // /agents stop. `false` = nothing to stop; else a promise that settles when the turn has ended, which
    // rejects with `interrupted: true`. Also stops the CLI's own turn, dropping what it would report.
    interrupt() {
      if (closed || !proc) return false;
      if (!pending) {
        if (!selfTurn?.started) return false;
        const t = selfTurn;
        t.interrupted = true;
        try { proc.stdin.write(interruptLine()); } catch { t.interrupted = false; return false; }
        return t.done;
      }
      const p = pending;
      p.interrupted = true;
      const ended = new Promise((r) => { p.onEnd = r; });
      try { proc.stdin.write(interruptLine()); } catch { p.interrupted = false; return false; }
      return ended;
    },
    // Apply changes (RECONFIGURABLE only) to the live process, between turns. A refusal keeps the old value.
    async reconfigure(changes) {
      if (closed) throw new Error('warm-cli: session closed');
      for (const [k, v] of Object.entries(changes)) {
        if (!RECONFIGURABLE.has(k)) throw new Error(`warm-cli: ${k} cannot change in a live process`);
        if (k === 'verboseThinking') verboseThinking = verboseOf(v);
        else if (proc) {
          const request = LIVE_REQUEST[k](v);
          try { await control(request); }
          catch (e) { throw Object.assign(new Error(`claude: ${request.subtype} refused — ${e?.message ?? e}`), { reconfigure: true }); }
        }
        opts[k] = v;
      }
    },
    get reconfigurable() { return RECONFIGURABLE; },
    // the adopted turn still running, or null
    get orphan() { return orphan; },
    // resolves once the process has exited (3s at most, never rejects), so its cwd is free
    close() {
      const p = proc;
      link?.revoke();
      closed = true;
      settleInjections(pending, 'the session was closed before the CLI ingested it');
      failPending(new Error('warm-cli: the session was closed mid-turn'));   // a dead process never says so itself
      endSelfTurn();
      try { proc?.stdin?.end(); } catch { /* already closing */ }
      try { proc?.kill?.(); } catch { /* */ }
      proc = null;
      if (!p || typeof p.once !== 'function' || p.exitCode != null || p.signalCode != null) return Promise.resolve();
      return new Promise((resolve) => { const t = setTimeout(resolve, 3_000); t.unref?.(); p.once('exit', () => { clearTimeout(t); resolve(); }); });
    },
    get sessionId() { return sessionId; },
    // Count of running background tasks, plus the CLI's own turn: the pool does not idle-evict while > 0.
    get background() { return background.size + (selfTurn?.started ? 1 : 0); },
    // [{ taskId, description, since, taskType?, parentTaskId?, ambient? }]
    get backgroundTasks() { return [...background].map(([taskId, t]) => ({ taskId, ...t })); },
    // { status: completed|failed|stopped, message, at }, or null
    backgroundOutcome(taskId) { return outcomes.get(taskId) ?? null; },
  };
}
