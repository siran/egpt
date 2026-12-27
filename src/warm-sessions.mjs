// warm-sessions.mjs — lazy-warm pool of persistent brain sessions, keyed per conversation thread, system
// or sibling. The session factory is injected (createWarmCliSession).
//   - A key warms on its first turn; turns on one key are serialized.
//   - Idle eviction is opt-in (idle TTL per class or per run): -1 never, 0 at turn end, else N ms.
//   - A session with background tasks running (closing would kill them) or with keepWarm(key) true is
//     never idle- or LRU-evicted.
//   - Memory: a spawn short of the reserve first evicts one idle session, and tick() evicts one per call
//     while short or over the PSI limit (one at a time: close() frees memory after it returns).
//     Victims: lowest EVICT_TIER first, then least recently used.

import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { launchFingerprint } from './claude-args.mjs';

const BACKGROUND_RECHECK_MS = 60_000;   // re-check for an always-evict (ttl 0) session held for background work
const MB = 2 ** 20;
const RESERVE_SHARE = 0.15, RESERVE_MIN = 500 * MB;   // memory reserve: max(15% of total, 500 MB)
const PSI_LIMIT = 10;                                 // Linux PSI memory `some avg10` over this = pressure
const EVICT_TIER = { chatbox: 0, resident: 2, system: 2 };   // victim order, lowest first; conversation, sibling, unknown: 1

// The memory this process may use: its cgroup limit when one is set below the host's, else the host's.
function memoryTotal() {
  const host = totalmem(), limit = process.constrainedMemory();
  return limit > 0 && limit < host ? limit : host;
}

// Available bytes (cgroup-aware) and, on Linux, PSI memory `some avg10` — null where there is none.
export function memoryNow({ platform = process.platform, read = readFileSync } = {}) {
  let psi = null;
  if (platform === 'linux') {
    try { psi = Number(/^some avg10=([\d.]+)/m.exec(read('/proc/pressure/memory', 'utf8'))?.[1] ?? NaN); } catch { /* no PSI on this kernel */ }
  }
  return { available: process.availableMemory(), psi: Number.isFinite(psi) ? psi : null };
}

// Spawn options a session keeps: not the session id or the being link. Only SHOWN keys are logged with
// their values; the rest may hold a secret.
const NOT_SPAWN = new Set(['sessionId', 'beingLink']);
const SHOWN = new Set(['model', 'effort', 'verboseThinking']);
const spawnOptions = (o) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !NOT_SPAWN.has(k) && typeof v !== 'function'));
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const _describe = (changes, opened) => Object.keys(changes).map((k) => (SHOWN.has(k) ? `${k} ${opened[k] ?? 'unset'}→${changes[k]}` : k)).join(', ');

export function createWarmPool({
  max = Infinity,                    // warm.max, a backstop; unset = no cap
  memory = memoryNow,                // () => { available: bytes, psi: avg10 | null }
  total = memoryTotal(),             // bytes the reserve is a share of
  idleTtlMs = -1,   // "never": an absent value must not mean 0
  idleTtlByClass = {},
  dispatchTimeoutMs = 600_000,
  injectWhileBusy = true,            // master switch for steer() — weave a mid-turn message into the live turn
  onBackgroundDone = null,   // (key, { summaries, reply? }): a background task finished with no turn in flight
  onTaskStart = null,                // (key, [{ taskId, parentTaskId }]) — background tasks a session has just started
  keepWarm = () => false,            // (key) → true: never idle- or LRU-evicted (warm.keep)
  onLog = () => {},
  makeSession,                       // REQUIRED: the warm-session factory (injected)
  launchOf = launchFingerprint,      // (spawn options) → a hash of the launch line they build (claude-args.mjs); null = unknown
} = {}) {
  const _launch = (o) => { try { return launchOf(o) ?? null; } catch { return null; } };
  if (typeof makeSession !== 'function') {
    throw new Error('createWarmPool: makeSession factory is required (e.g. createWarmCliSession)');
  }
  const _s = new Map();   // key -> { session, klass, lastUsed, idleTimer, busy, errored, chain }
  const reserve = Math.max(RESERVE_SHARE * total, RESERVE_MIN);
  const _size = () => (Number.isFinite(max) ? `${_s.size}/${max}` : `${_s.size}`);   // size=N, or N/M under a max

  const _ttlFor = (klass) => {
    const v = idleTtlByClass?.[klass];
    return v === undefined ? idleTtlMs : v;   // absent class → the pool default, never 0
  };

  function _evict(key, why) {
    const e = _s.get(key);
    if (!e) return;
    _s.delete(key);
    if (e.idleTimer) clearTimeout(e.idleTimer);
    let closed;
    try { closed = e.session.close(); } catch { /* already closing */ }
    onLog(`warm: evicted ${key} (${why}); size=${_size()}`);
    return closed;   // warm-cli's close() resolves on its process's exit
  }

  // The eviction's reason. `resumeTargetMissing` (set by warm-cli-session) means no turn ran: the process
  // died on --resume and the caller retries fresh.
  function _whyEvicted(err) {
    const msg = String(err?.message ?? err ?? '').trim();
    if (err?.resumeTargetMissing) return `the --resume target is gone, so no turn ran${msg ? `: ${msg}` : ''}`;
    return msg ? `turn failed: ${msg}` : 'turn failed';
  }

  // Idle, but held (background work or keepWarm): re-check later.
  function _idleOut(key, ttl) {
    const e = _s.get(key);
    if (!e) return;
    const n = e.session.background ?? 0;
    if (n > 0 || keepWarm(key)) {
      onLog(`warm: kept ${key} past idle — ${n > 0 ? `${n} background task(s) still running` : 'warm.keep'}`);
      e.idleTimer = setTimeout(() => _idleOut(key, ttl), ttl || BACKGROUND_RECHECK_MS); e.idleTimer.unref?.();
      return;
    }
    _evict(key, ttl === 0 ? 'idle ttl 0' : `idle ${ttl}ms`);
  }

  function _backgroundDone(key, info) {
    if (!_s.has(key)) return;
    onLog(`warm: ${!info?.summaries && (info?.reply ?? info?.lost) != null ? 'an adopted turn' : 'background work'} finished on ${key} with no turn in flight`);
    try { Promise.resolve(onBackgroundDone(key, info)).catch((err) => onLog(`warm: background wake ${key} failed: ${err?.message ?? err}`)); }
    catch (err) { onLog(`warm: background wake ${key} failed: ${err?.message ?? err}`); }
  }

  function _armIdle(key) {
    const e = _s.get(key);
    if (!e) return;
    if (e.idleTimer) clearTimeout(e.idleTimer);
    const ttl = e.idleTtlMs ?? _ttlFor(e.klass);   // per-run override wins (null/undefined = none)
    if (ttl < 0) return;                            // -1 = never idle-evict, stay warm forever
    if (ttl === 0) { _idleOut(key, 0); return; }            // 0 = always evict, never kept warm
    e.idleTimer = setTimeout(() => _idleOut(key, ttl), ttl); e.idleTimer.unref?.();
  }

  // Victim: lowest EVICT_TIER, least recently used; never busy, kept, or with background work.
  function _lruIdle(exceptKey) {
    let victim = null, tier = Infinity, oldest = Infinity;
    for (const [k, e] of _s) {
      if (k === exceptKey || e.busy || e.session.background > 0 || keepWarm(k)) continue;
      const t = EVICT_TIER[e.klass] ?? 1;
      if (t < tier || (t === tier && e.lastUsed < oldest)) { victim = k; tier = t; oldest = e.lastUsed; }
    }
    return victim;
  }

  function _lruEvictIfFull(exceptKey) {
    while (_s.size >= max) {
      const victim = _lruIdle(exceptKey);
      if (!victim) break;   // everything is busy or kept: grow over `max`
      _evict(victim, 'maxWarm LRU');
    }
  }

  // Why memory asks for an eviction, or null. psi false = the reserve alone (a spawn's admission).
  function _memoryShort({ psi = true } = {}) {
    const m = memory();
    if (m.available < reserve) return `${Math.round(m.available / MB)}MB available < reserve ${Math.round(reserve / MB)}MB`;
    if (psi && m.psi != null && m.psi > PSI_LIMIT) return `PSI some avg10 ${m.psi} > ${PSI_LIMIT}`;
    return null;
  }

  // Before a spawn: the optional max, then the memory reserve. Never refuses.
  function _admit(key) {
    _lruEvictIfFull(key);
    const why = _memoryShort({ psi: false });
    if (!why) return;
    const victim = _lruIdle(key);
    if (victim) _evict(victim, `memory ${why}, opening ${key}`);
    else onLog(`warm: memory ${why} — nothing idle to evict, opening ${key} anyway`);
  }

  // On the spine's tick: one LRU idle session per call while memory is short.
  function tick() {
    const why = _memoryShort();
    const victim = why && _lruIdle();
    if (victim) _evict(victim, `memory pressure: ${why}`);
  }

  async function _doTurn(key, message, onUpdate, _limit) {
    const e = _s.get(key);
    if (!e || e.errored) throw new Error('warm: session unavailable');
    e.busy = true;
    e.injectSeq = 0;   // reset the per-turn injection counter (see steer)
    // an idle timer from the previous turn must not fire mid-turn
    if (e.idleTimer) { clearTimeout(e.idleTimer); e.idleTimer = null; }
    try {
      if (e.reconfig) {
        const changes = e.reconfig;
        e.reconfig = null;
        await e.session.reconfigure(changes);
        onLog(`warm: configuration applied to the live process on ${key} (${_describe(changes, e.opened)})`);
        Object.assign(e.opened, changes);
      }
      // No turn timeout: a turn runs as long as it needs; only a thrown error evicts.
      const res = await e.session.turn(message, onUpdate);
      e.lastUsed = Date.now();
      return res;
    } catch (err) {
      // a /agents stop or a refused reconfigure does not evict
      if (!err?.interrupted && !err?.reconfigure) {
        e.errored = true;
        e.failure = err;   // for the eviction's log line
      }
      throw err;
    } finally {
      e.busy = false;
      e.inFlight = null;
      const failed = _s.get(key);
      if (failed?.errored) _evict(key, _whyEvicted(failed.failure)); else _armIdle(key);
    }
  }

  // Run a turn on `key`'s session, opening it lazily. brainOptions go to the session factory; klass
  // picks the TTL, idleTtlMs overrides it.
  function run(key, message, onUpdate = () => {}, { brainOptions = {}, klass = 'sibling', timeoutMs, idleTtlMs, retried = false } = {}) {
    let e = _s.get(key);
    if (e && e.errored) { _evict(key, 'reopen after error'); e = null; }
    // A warm entry stays bound to the session it opened, so a re-pin of the key (reset, compaction
    // reseed) evicts it when idle. Only for callers that pass `sessionId`.
    if (e && !e.errored && !e.busy && Object.prototype.hasOwnProperty.call(brainOptions, 'sessionId')) {
      const want = brainOptions.sessionId ?? null;
      const have = e.session?.sessionId ?? null;
      if (have && want !== have) {
        _evict(key, `session re-pinned (${String(have).slice(0, 8)}…→${want ? String(want).slice(0, 8) + '…' : 'fresh'})`);
        e = null;
      }
    }
    // A process keeps the options and argv it was spawned with. If the caller states a different option,
    // or the current code builds a different launch line (e.launch; undefined = an adopted process with no
    // record, treated as different once), reopen on the same session id; idle only, deferred while
    // background work runs. Options the live process takes (session.reconfigurable) are applied before
    // the next turn instead. A caller that names no value accepts whatever is warm.
    if (e && !e.errored && !e.busy) {
      const changed = Object.keys(spawnOptions(brainOptions)).filter((k) => brainOptions[k] != null && !isDeepStrictEqual(brainOptions[k], e.opened[k] ?? null));
      const live = changed.filter((k) => e.session.reconfigurable?.has(k));
      const rest = changed.filter((k) => !live.includes(k));
      const now = e.launch === null ? null : _launch({ ...e.opened, ...pick(spawnOptions(brainOptions), Object.keys(spawnOptions(brainOptions)).filter((k) => brainOptions[k] != null)) });
      const launchChanged = !rest.length && e.launch !== null && (e.launch === undefined || (now !== null && now !== e.launch));
      const n = e.session.background ?? 0;
      const why = () => _describe({ ...pick(brainOptions, rest), ...(launchChanged ? { 'launch line': 1 } : {}) }, e.opened);
      if ((rest.length || launchChanged) && !n) { _evict(key, `configuration changed: ${_describe({ ...pick(brainOptions, changed), ...(launchChanged ? { 'launch line': 1 } : {}) }, e.opened)}`); e = null; }
      else {
        if (rest.length || launchChanged) onLog(`warm: configuration changed on ${key} (${why()}) — reopen deferred: ${n} background task(s) still running`);
        if (live.length) e.reconfig = { ...e.reconfig, ...pick(brainOptions, live) };
      }
    }
    // Weaving into a busy turn is never implicit here: that is steer(), asked for by name.
    if (!e) {
      _admit(key);
      // `opened`: the spawn options, for the comparison above
      const seam = { ...(onBackgroundDone ? { onBackgroundDone: (info) => _backgroundDone(key, info) } : {}), ...(onTaskStart ? { onTaskStart: (tasks) => onTaskStart(key, tasks) } : {}) };
      const opened = spawnOptions(brainOptions);
      const launch = _launch(opened);   // a hash, never the argv
      // `pool`: what adopt() needs to rebuild this entry for a daemon-held process
      e = { session: makeSession({ ...brainOptions, onLog, ...seam, pool: { key, klass, idleTtlMs, opened, launch } }), klass, lastUsed: Date.now(), idleTimer: null, busy: false, errored: false, chain: Promise.resolve(), idleTtlMs: undefined, opened, launch };
      _s.set(key, e);
      onLog(`warm: opened ${key} (klass=${klass}); size=${_size()}`);
    }
    // undefined keeps the stamped TTL (compaction's run omits it); null = class TTL
    if (idleTtlMs !== undefined) e.idleTtlMs = idleTtlMs;
    e.runs = (e.runs ?? 0) + 1;   // in flight + queued, read by pending()
    // a session that never answered was evicted by _doTurn: run the same turn once on a fresh process
    const p = e.chain.then(() => _doTurn(key, message, onUpdate, timeoutMs ?? dispatchTimeoutMs)).catch((err) => {
      if (!err?.unresponsive || retried) throw err;
      onLog(`warm: ${key} never answered — the turn runs once more on a fresh process, same thread`);
      return run(key, message, onUpdate, { brainOptions, klass, timeoutMs, idleTtlMs, retried: true });
    });
    const settled = () => { e.runs--; };
    e.chain = p.then(settled, settled);   // a failure does not break the chain
    return p;
  }

  // Weave `message` into the turn already streaming on `key` (see warm-cli-session's inject). Never opens,
  // queues or runs a turn: `false` = not touched, and the caller queues it as usual (also the answer for a
  // brain with no inject). Otherwise `{ ack }`, what the model did with it, settled by CLI events only (no
  // timer). `busy` is this pool's flag and a successful write is not a read, hence the ack. Every refusal
  // is logged with its reason.
  async function steer(key, message) {
    if (!injectWhileBusy) return false;   // pool-level switch
    const e = _s.get(key);
    if (!e) { onLog(`warm: steer FAILED ${key} — no warm entry for that key; the caller believed a turn was live here`); return false; }
    if (e.errored) { onLog(`warm: steer FAILED ${key} — the session is errored and about to be evicted`); return false; }
    if (!e.busy) { onLog(`warm: steer FAILED ${key} — no turn is in flight (it ended between the caller's check and this call)`); return false; }
    if (typeof e.session.inject !== 'function') { onLog(`warm: steer FAILED ${key} — this brain cannot be steered (the session exports no inject)`); return false; }
    const handed = e.session.inject(message);
    if (!handed) { onLog(`warm: steer FAILED ${key} — the session refused the line (closed, no process, or the stdin write threw)`); return false; }
    e.lastUsed = Date.now();
    onLog(`warm: handed to the live turn ${key} — awaiting the model's acknowledgement`);
    const ack = Promise.resolve(handed.ack ?? { ok: false, reason: 'this session gives no acknowledgement' }).then((r) => {
      if (r?.ok) onLog(`warm: the model ACKNOWLEDGED the steered message ${key}`);
      else onLog(`warm: steer NOT INGESTED ${key} — the write landed and the model never took it (${r?.reason ?? 'no reason given'})`);
      return r ?? { ok: false, reason: 'no answer' };
    });
    return { ack };
  }

  // /agents stop: the turn in flight on `key`, or the CLI's own on a background task. The session's
  // interrupt keeps process, session and queued runs; with none, or none honoured within graceMs, the
  // session is evicted and the next run resumes the same id.
  async function interrupt(key, { graceMs = 5_000 } = {}) {
    const e = _s.get(key);
    if (!e) return { stopped: false };
    if (typeof e.session.interrupt !== 'function') {
      if (!e.busy) return { stopped: false };
      _evict(key, 'operator stop'); return { stopped: 'evict' };
    }
    const ended = e.session.interrupt();
    if (!ended) return { stopped: false };   // nothing running
    let timer;
    const inTime = await Promise.race([
      Promise.resolve(ended).then(() => true),
      new Promise((r) => { timer = setTimeout(() => r(false), graceMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    if (inTime) { onLog(`warm: interrupted ${key} (operator stop)`); return { stopped: 'interrupt' }; }
    if (_s.get(key) === e) _evict(key, `operator stop: interrupt not honoured in ${graceMs}ms`);
    return { stopped: 'evict' };
  }

  // Puts a process the daemon held across a spine restart (src/cli-host.mjs) back as `key`'s entry, no
  // spawn. A turn still running keeps the entry busy until it ends, then onTurnEnd.
  function adopt(key, { brainOptions = {}, klass = 'sibling', idleTtlMs, opened = {}, launch, onTurnEnd = null } = {}) {
    if (_s.has(key)) { onLog(`warm: adopt ${key} refused — the key is already open`); return false; }
    const seam = { ...(onBackgroundDone ? { onBackgroundDone: (info) => _backgroundDone(key, info) } : {}), ...(onTaskStart ? { onTaskStart: (tasks) => onTaskStart(key, tasks) } : {}) };
    const o = { ...opened };
    const e = { session: makeSession({ ...brainOptions, onLog, ...seam, pool: { key, klass, idleTtlMs, opened: o, launch } }), klass, lastUsed: Date.now(), idleTimer: null, busy: false, errored: false, chain: Promise.resolve(), idleTtlMs, opened: o, launch };
    _s.set(key, e);
    const orphan = e.session.orphan;
    onLog(`warm: adopted ${key} (klass=${klass}${orphan ? ', a turn still running' : ''}); size=${_size()}`);
    if (!orphan) { _armIdle(key); return true; }
    e.busy = true;
    e.chain = Promise.resolve(orphan).then(() => {}, () => {}).then(() => { e.busy = false; if (_s.get(key) === e) _armIdle(key); onTurnEnd?.(); });
    return true;
  }

  function has(key) { return _s.has(key); }
  function background(key) { return _s.get(key)?.session.backgroundTasks ?? []; }
  // how a finished background task ended, as its CLI said it, or null
  function outcome(key, taskId) { return _s.get(key)?.session.backgroundOutcome?.(taskId) ?? null; }
  function busy(key) { return _s.get(key)?.busy === true; }
  // runs not yet settled (in flight + queued)
  function pending(key) { return _s.get(key)?.runs ?? 0; }
  function evict(key) { return _evict(key, 'manual'); }
  function close() { for (const k of [..._s.keys()]) _evict(k, 'pool close'); }
  function stats() { return { size: _s.size, max, keys: [..._s.keys()] }; }

  return { run, adopt, steer, interrupt, has, busy, pending, background, outcome, evict, close, stats, tick };
}
