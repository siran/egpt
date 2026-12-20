import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTranscriptionPipeline } from '../src/transcription-pipeline.mjs';
import { RECENT_MAX, RECENT_TTL_MS } from '../src/tools/decode-once.mjs';

const FULL = {
  fallback_order: ['remote', 'local', 'cli'],
  remote: { type: 'whisper-server-remote', endpoint: 'http://x', token: 'k', timeout_ms: 100, cooldown_ms: 1000 },
  local: { type: 'whisper-server-local', command: 'ws', model: 'm', host: '127.0.0.1', port: 8089 },
  cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' },
};
const REMOTE_CLI = {
  fallback_order: ['remote', 'cli'],
  remote: { type: 'whisper-server-remote', endpoint: 'http://x', token: 'k', cooldown_ms: 1000 },
  cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' },
};

function mk({ profile = FULL, ...overrides } = {}) {
  let clock = 0;
  const calls = { remote: 0, cli: 0, spawn: 0, local: 0 };
  const transitions = [];
  const deps = {
    profile,
    now: () => clock,
    onTransition: (t) => transitions.push(t),
    transcribeViaEndpoint: async () => { calls.remote++; return 'REMOTE'; },
    reachable: async () => true,
    cli: async () => { calls.cli++; return 'CLI'; },
    startWhisperServer: async () => { calls.spawn++; return { url: 'http://local', stop() {} }; },
    makeWhisperServerTranscriber: () => async () => { calls.local++; return 'LOCAL'; },
    residentServing: () => null,   // no resident whisper-server in this process unless a test says so
    ...overrides,
  };
  return { pipe: buildTranscriptionPipeline(deps), calls, transitions, advance: (d) => { clock += d; } };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('transcription pipeline (declarative fallback chain)', () => {
  it('returns the first engine in fallback_order that yields a transcript', async () => {
    const { pipe, calls } = mk();
    expect(await pipe.transcribe('a')).toBe('REMOTE');
    expect(calls.remote).toBe(1);
    expect(calls.cli).toBe(0);
    expect(calls.spawn).toBe(0);   // local never reached when remote wins
  });

  it('a down remote falls through; lazy local is still warming, so the first note lands on cli', async () => {
    const { pipe, calls } = mk({ transcribeViaEndpoint: async () => { throw new Error('down'); } });
    expect(await pipe.transcribe('a')).toBe('CLI');
    expect(calls.spawn).toBe(1);   // local spawn kicked off, not awaited
  });

  it('once the local server is resident it wins over cli (remote still down), spawned once', async () => {
    const { pipe, calls } = mk({ transcribeViaEndpoint: async () => { throw new Error('down'); } });
    expect(await pipe.transcribe('a')).toBe('CLI');   // warming
    await tick();                                      // spawn resolves
    expect(await pipe.transcribe('b')).toBe('LOCAL');  // remote in cooldown, local ready
    await tick();
    expect(await pipe.transcribe('c')).toBe('LOCAL');
    expect(calls.spawn).toBe(1);                       // spawned once, reused
  });

  it('circuit-breaker: a failed remote is SKIPPED (not re-called) until cooldown elapses', async () => {
    let remoteCalls = 0;
    const { pipe, advance } = mk({ profile: REMOTE_CLI, transcribeViaEndpoint: async () => { remoteCalls++; throw new Error('down'); } });
    await pipe.transcribe('a'); expect(remoteCalls).toBe(1);   // fails → cooldown
    await pipe.transcribe('b'); expect(remoteCalls).toBe(1);   // within cooldown → skipped
    advance(1001);
    await pipe.transcribe('c'); expect(remoteCalls).toBe(2);   // cooldown elapsed → retried
  });

  it('onTransition fires only when the winning engine changes (degrade then recover)', async () => {
    let down = false;
    const { pipe, transitions, advance } = mk({
      profile: REMOTE_CLI,
      transcribeViaEndpoint: async () => { if (down) throw new Error('down'); return 'REMOTE'; },
    });
    await pipe.transcribe('a'); await pipe.transcribe('b');    // remote, remote — no transition
    expect(transitions).toEqual([]);
    down = true;
    await pipe.transcribe('c'); await pipe.transcribe('d');    // cli, cli — one transition
    advance(2000); down = false;
    await pipe.transcribe('e');                                // remote — recover transition
    expect(transitions).toEqual([
      { from: 'remote', to: 'cli', recovered: false, reason: 'down' },   // surfaces WHY remote fell back
      { from: 'cli', to: 'remote', recovered: true, reason: null },      // a recovery carries no failure reason
    ]);
  });

  it('a probe-unreachable remote is skipped fast (no POST) and put in cooldown', async () => {
    let posts = 0;
    const { pipe } = mk({ profile: REMOTE_CLI, reachable: async () => false, transcribeViaEndpoint: async () => { posts++; return 'REMOTE'; } });
    expect(await pipe.transcribe('a')).toBe('CLI');   // probe fails → straight to cli, no decode attempt
    expect(posts).toBe(0);                            // never POSTed the audio
    await pipe.transcribe('b'); expect(posts).toBe(0);// still in cooldown
  });

  const LOCAL_CLI = {
    fallback_order: ['local', 'cli'],
    local: { type: 'whisper-server-local', command: 'ws', model: 'm', host: '127.0.0.1', port: 8089, timeout_ms: 300000 },
    cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' },
  };

  it('threads the local engine timeout_ms into the server transcriber (was dropped → stuck at 120s)', async () => {
    let seenTimeout;
    const { pipe } = mk({
      profile: LOCAL_CLI,
      makeWhisperServerTranscriber: ({ timeoutMs }) => { seenTimeout = timeoutMs; return async () => 'LOCAL'; },
    });
    await pipe.transcribe('warm');   // kicks the lazy spawn, lands on cli
    await tick();                    // spawn resolves → transcriber built with the timeout
    expect(seenTimeout).toBe(300000);
  });

  it('threads the local engine audio_ctx into the server transcriber', async () => {
    let seen;
    const { pipe } = mk({
      profile: { ...LOCAL_CLI, local: { ...LOCAL_CLI.local, audio_ctx: 'auto' } },
      makeWhisperServerTranscriber: ({ audio_ctx }) => { seen = audio_ctx; return async () => 'LOCAL'; },
    });
    await pipe.transcribe('warm'); await tick();
    expect(seen).toBe('auto');
  });

  it('serializes concurrent notes to the single-threaded local server (no overlapping decodes)', async () => {
    let active = 0, maxActive = 0;
    const { pipe } = mk({
      profile: LOCAL_CLI,
      makeWhisperServerTranscriber: () => async () => {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--; return 'LOCAL';
      },
    });
    await pipe.transcribe('warm'); await tick();                 // local resident
    const out = await Promise.all([pipe.transcribe('a'), pipe.transcribe('b'), pipe.transcribe('c')]);
    expect(out).toEqual(['LOCAL', 'LOCAL', 'LOCAL']);
    expect(maxActive).toBe(1);                                   // never two decodes at once
  });

  it('surfaces the local failure reason (e.g. a timeout) on the fall-back to cli', async () => {
    let failNow = false;
    const { pipe, transitions } = mk({
      profile: LOCAL_CLI,
      makeWhisperServerTranscriber: () => async (audioPath, cfg, log) => {
        if (failNow) { log('whisper-server: transcribe failed — The operation was aborted due to timeout'); return null; }
        return 'LOCAL';
      },
    });
    await pipe.transcribe('warm'); await tick();          // local warming → lands on cli
    expect(await pipe.transcribe('a')).toBe('LOCAL');     // local now resident + winning
    failNow = true;
    expect(await pipe.transcribe('b')).toBe('CLI');       // local times out → cli
    expect(transitions.pop()).toEqual({ from: 'local', to: 'cli', recovered: false, reason: 'The operation was aborted due to timeout' });
  });

  // ── THE CLI RUNG MUST NOT LOAD A SECOND MODEL BESIDE A RESIDENT ONE (dolly, 2026-09-15) ──
  // do's worker rung failed, every note fell through to whisper-cli, and whisper-cli loaded its
  // OWN large-v3 beside the 2.68 GB the resident whisper-server already held: a 15.9 GB box ran
  // out of memory, and do's cli model was hand-switched to base to survive it.
  const DO_PROFILE = {
    fallback_order: ['worker', 'cli'],
    worker: { type: 'whisper-server-remote', endpoint: 'http://127.0.0.1:23390', token: 'k', cooldown_ms: 1000 },
    cli: { type: 'whisper-cli', command: 'wc', model_path: 'ggml-large-v3.bin' },
  };

  it('worker rung down + a resident whisper-server SERVING on this node → cli DECLINES loudly, no second model', async () => {
    const logs = [];
    const { pipe, calls } = mk({
      profile: DO_PROFILE,
      transcribeViaEndpoint: async () => { throw new Error('down'); },
      residentServing: () => ({ url: 'http://127.0.0.1:8089', adopted: true }),
      onLog: (m) => logs.push(m),
    });
    expect(await pipe.transcribe('a')).toBe(null);
    expect(calls.cli).toBe(0);                                  // whisper-cli never spawned
    const said = logs.join('\n');
    expect(said).toMatch(/cli "cli" DECLINED/);
    expect(said).toContain('http://127.0.0.1:8089');
  });

  it('worker rung down + NO resident server serving → cli still runs (the floor is intact)', async () => {
    const { pipe, calls } = mk({
      profile: DO_PROFILE,
      transcribeViaEndpoint: async () => { throw new Error('down'); },
      residentServing: () => null,
    });
    expect(await pipe.transcribe('a')).toBe('CLI');
    expect(calls.cli).toBe(1);
  });

  it('this pipeline\'s own local engine, resident and serving, also blocks a second model on the cli rung', async () => {
    let failNow = false;
    const { pipe, calls } = mk({
      profile: LOCAL_CLI,
      residentServing: () => null,
      startWhisperServer: async () => { await tick(); return { url: 'http://127.0.0.1:8089', isAlive: () => true, stop() {} }; },   // resolves after the warm note, like a real model load
      makeWhisperServerTranscriber: () => async () => (failNow ? null : 'LOCAL'),
    });
    await pipe.transcribe('warm'); await tick();                // warming: not serving yet → cli covers the gap
    expect(calls.cli).toBe(1);
    expect(await pipe.transcribe('a')).toBe('LOCAL');
    failNow = true;
    expect(await pipe.transcribe('b')).toBe(null);              // local failed this note, but its model is loaded
    expect(calls.cli).toBe(1);
  });

  // REGRESSION LOCK: the guard sits on the cli rung only — the order and earlier rungs are untouched.
  it('fallback order is unchanged: the worker rung still wins first even while a resident server serves', async () => {
    let residentAsked = 0;
    const { pipe, calls } = mk({ profile: DO_PROFILE, residentServing: () => { residentAsked++; return { url: 'http://127.0.0.1:8089' }; } });
    expect(await pipe.transcribe('a')).toBe('REMOTE');
    expect(calls.remote).toBe(1);
    expect(calls.cli).toBe(0);
    expect(residentAsked).toBe(0);                              // the guard is not consulted unless cli is reached
  });

  // REGRESSION LOCK: a node with no transcription at all.
  it('a node with no transcription profile at all: nothing runs, nothing is asked, null', async () => {
    let residentAsked = 0;
    const { pipe, calls } = mk({ profile: {}, residentServing: () => { residentAsked++; return null; } });
    expect(await pipe.transcribe('a')).toBe(null);
    expect(calls).toEqual({ remote: 0, cli: 0, spawn: 0, local: 0 });
    expect(residentAsked).toBe(0);
  });

  it('returns null when every engine declines', async () => {
    const { pipe } = mk({
      profile: { fallback_order: ['remote'], remote: { type: 'whisper-server-remote', endpoint: 'x', token: 'k' } },
      transcribeViaEndpoint: async () => { throw new Error('down'); },
    });
    expect(await pipe.transcribe('a')).toBe(null);
  });
});

// ── A NOTE IS NEVER LOST TO A WARM-UP (EDW, 2026-10-27) ──
// EDW's only rung is a whisper-server-local (oficina: it adopts the SSH tunnel to a remote resident
// server; no cli below it). The local server is lazy: the first note to reach it kicks the start and
// falls through, onto the cli rung that covers the gap. EDW has none, so the first voice note after
// every spine restart was lost as "no transcript" (4 restarts, 4 lost notes), and every later note
// transcribed. Now, when nothing below answers, the walk waits for the start and tries the rung once more.
describe('transcription pipeline — a note is never lost to a warm-up', () => {
  const OFICINA = { type: 'whisper-server-local', command: '/bin/false', host: '127.0.0.1', port: 18089 };
  const EDW = { fallback_order: ['oficina'], oficina: OFICINA };
  const server = { url: 'http://127.0.0.1:18089', isAlive: () => true, stop() {} };

  it('REPRODUCE→FIX: the only rung is a local server: the FIRST note waits for the start and is transcribed, one mark', async () => {
    let spawns = 0; const events = [];
    const { pipe } = mk({
      profile: EDW,
      startWhisperServer: async () => { spawns++; await tick(); return server; },   // resolves after a tick, like adopting the tunnel
      makeWhisperServerTranscriber: () => async () => { events.push('local'); return 'LOCAL'; },
    });
    const hook = async () => { events.push('up'); return async () => { events.push('down'); }; };
    expect(await pipe.transcribe('first', {}, () => {}, {}, hook)).toBe('LOCAL');
    expect(events).toEqual(['up', 'local', 'down']);
    expect(await pipe.transcribe('second')).toBe('LOCAL');
    expect(spawns).toBe(1);
  });

  it('the start FAILS: the first note fails as before (null, the spawn failure logged), and nothing hangs', async () => {
    let spawns = 0; const logs = [];
    const { pipe } = mk({
      profile: EDW,
      startWhisperServer: async () => { spawns++; await tick(); throw new Error('nothing answers on :18089'); },
      onLog: (m) => logs.push(m),
    });
    expect(await pipe.transcribe('first')).toBe(null);
    expect(logs.join('\n')).toMatch(/pipeline: local "oficina" spawn failed: nothing answers on :18089/);
    expect(await pipe.transcribe('second')).toBe(null);           // a failed start stays failed, as today: no respawn
    expect(spawns).toBe(1);
  });

  it('a rung below that does NOT answer (the cli declines beside a resident server): the local is waited for and wins', async () => {
    const { pipe, calls } = mk({
      profile: { fallback_order: ['oficina', 'cli'], oficina: OFICINA, cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' } },
      startWhisperServer: async () => { await tick(); return server; },
      residentServing: () => ({ url: 'http://127.0.0.1:8089' }),
    });
    expect(await pipe.transcribe('first')).toBe('LOCAL');
    expect(calls.cli).toBe(0);
  });

  // REGRESSION LOCK: where a rung below ANSWERS, the warm-up is never waited for: the cli covers the gap.
  it('with a cli rung below, the first note lands on cli while the server is still starting', async () => {
    let ready; const started = new Promise((r) => { ready = r; });
    const { pipe, calls } = mk({
      profile: { fallback_order: ['oficina', 'cli'], oficina: OFICINA, cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' } },
      startWhisperServer: () => started,                         // still pending when the first note is answered
    });
    expect(await pipe.transcribe('first')).toBe('CLI');
    ready(server); await tick();
    expect(await pipe.transcribe('second')).toBe('LOCAL');
    expect(calls.cli).toBe(1);
  });
});

// ── A 413 REFUSES ONE FILE; IT DOES NOT MEAN THE WORKER IS DOWN (operator 2026-09-16) ──
// A video over the worker's 32 MB body cap is refused with 413. The breaker used to treat that like
// any failure and put the worker rung in its 30 s cooldown, so every voice note behind the video
// skipped dolly's worker and landed on the cli.
describe('transcription pipeline — a 413 from the worker', () => {
  const tooLarge = () => Object.assign(new Error('worker 413: body too large'), { status: 413 });

  it('that file falls through to the next rung with NO cooldown: the next note still goes to the worker', async () => {
    let posts = 0; const logs = [];
    const { pipe, calls } = mk({
      profile: REMOTE_CLI,
      transcribeViaEndpoint: async (path) => { posts++; if (path === 'big-video') throw tooLarge(); return 'REMOTE'; },
      onLog: (m) => logs.push(m),
    });
    expect(await pipe.transcribe('big-video')).toBe('CLI');
    expect(await pipe.transcribe('voice-note')).toBe('REMOTE');
    expect(posts).toBe(2);                                        // the worker was asked again at once
    expect(calls.cli).toBe(1);
    expect(logs.join('\n')).not.toMatch(/cooldown \d+ms/);
  });

  it('a note with nothing in it (422) causes no cooldown either: the note right behind it is transcribed', async () => {
    const { pipe } = mk({
      profile: { ...REMOTE_CLI, fallback_order: REMOTE_CLI.fallback_order.slice(0, 1) },   // the worker is the only rung
      transcribeViaEndpoint: async (path) => {
        if (path === 'silent-tap') throw Object.assign(new Error('worker 422: transcription produced nothing'), { status: 422 });
        return 'REMOTE';
      },
    });
    expect(await pipe.transcribe('silent-tap')).toBe(null);
    expect(await pipe.transcribe('voice-note')).toBe('REMOTE');
  });

  // REGRESSION LOCK: every other failure still trips the breaker.
  it('any other worker status still trips the cooldown', async () => {
    let posts = 0;
    const { pipe } = mk({
      profile: REMOTE_CLI,
      transcribeViaEndpoint: async () => { posts++; throw Object.assign(new Error('worker 500: boom'), { status: 500 }); },
    });
    await pipe.transcribe('a');
    await pipe.transcribe('b');
    expect(posts).toBe(1);
  });
});

// ── THE SAME BYTES ARE DECODED ONCE (operator 2026-09-16) ──
// do, 2026-09-15 11:33:59-11:34:10: one 22,740-byte note from "An y Dario" arrived on two chat IDs -
// the ear's and the mouth's view of the same chat - and was decoded twice (24.4 s, then 10.3 s,
// identical 160-char transcripts). The downloaded bytes are identical on every arrival; only the
// file names differ.
describe('transcription pipeline — the same bytes are decoded once', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'egpt-pipeline-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = (name, bytes) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
  const NOTE = Buffer.from('opus-voice-note-bytes-'.repeat(50));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The worker rung as the real client behaves: writes durationSec into the meta it is handed.
  const remote = (counter, { gate = null, text = 'hola' } = {}) => async (_path, _cfg, _log, meta) => {
    counter.posts++;
    if (gate) await gate;
    if (meta) meta.durationSec = 7.2;
    return text;
  };

  it('two concurrent arrivals on two paths with identical bytes: ONE engine call, both get the transcript, both metas get durationSec', async () => {
    const c = { posts: 0 }; const logs = [];
    let release; const gate = new Promise((r) => { release = r; });
    const { pipe } = mk({ profile: REMOTE_CLI, transcribeViaEndpoint: remote(c, { gate }) });
    const ear = file('ear-20260915-113359.ogg', NOTE);
    const mouth = file('mouth-20260915-113400.ogg', NOTE);
    const m1 = {}, m2 = {};
    const both = Promise.all([
      pipe.transcribe(ear, {}, (m) => logs.push(m), m1),
      pipe.transcribe(mouth, {}, (m) => logs.push(m), m2),
    ]);
    await sleep(50);                                             // both arrivals are in before the decode ends
    release();
    expect(await both).toEqual(['hola', 'hola']);
    expect(c.posts).toBe(1);
    expect(m1.durationSec).toBe(7.2);
    expect(m2.durationSec).toBe(7.2);
    expect(logs.join('\n')).toMatch(/served from an existing decode/);
  });

  it('a second arrival just after the first finished is answered from the recent result, with its durationSec', async () => {
    const c = { posts: 0 };
    const { pipe } = mk({ profile: REMOTE_CLI, transcribeViaEndpoint: remote(c) });
    expect(await pipe.transcribe(file('ear.ogg', NOTE), {}, () => {}, {})).toBe('hola');
    const m2 = {};
    expect(await pipe.transcribe(file('mouth.ogg', NOTE), {}, () => {}, m2)).toBe('hola');
    expect(c.posts).toBe(1);
    expect(m2.durationSec).toBe(7.2);
  });

  it('a null result is not remembered: the next arrival of the same bytes walks the chain again', async () => {
    let n = 0;
    const { pipe } = mk({ profile: { fallback_order: ['cli'], cli: { type: 'whisper-cli' } }, cli: async () => (++n === 1 ? null : 'CLI') });
    expect(await pipe.transcribe(file('ear.ogg', NOTE))).toBe(null);
    expect(await pipe.transcribe(file('mouth.ogg', NOTE))).toBe('CLI');
    expect(n).toBe(2);
  });

  // REGRESSION LOCK: dedupe is by bytes, never by timing - two different notes at once both decode.
  it('different bytes still decode separately, even concurrently', async () => {
    const c = { posts: 0 };
    let release; const gate = new Promise((r) => { release = r; });
    const { pipe } = mk({ profile: REMOTE_CLI, transcribeViaEndpoint: remote(c, { gate }) });
    const both = Promise.all([pipe.transcribe(file('a.ogg', 'note A')), pipe.transcribe(file('b.ogg', 'note B'))]);
    await sleep(50);
    release();
    await both;
    expect(c.posts).toBe(2);
  });

  it('the memory of recent results is small: past its TTL, or pushed out by newer results, the same bytes decode again', async () => {
    const c = { posts: 0 };
    const { pipe, advance } = mk({ profile: REMOTE_CLI, transcribeViaEndpoint: remote(c) });
    await pipe.transcribe(file('a.ogg', NOTE));
    advance(RECENT_TTL_MS + 1);
    await pipe.transcribe(file('b.ogg', NOTE));
    expect(c.posts).toBe(2);                                     // expired: decoded again

    for (let i = 0; i < RECENT_MAX; i++) await pipe.transcribe(file(`other-${i}.ogg`, `other note ${i}`));
    expect(c.posts).toBe(2 + RECENT_MAX);
    await pipe.transcribe(file('c.ogg', NOTE));
    expect(c.posts).toBe(3 + RECENT_MAX);                        // the oldest result was pushed out
    await pipe.transcribe(file(`again-${RECENT_MAX - 1}.ogg`, `other note ${RECENT_MAX - 1}`));
    expect(c.posts).toBe(3 + RECENT_MAX);                        // a newer one is still remembered
  });

  // REGRESSION LOCK: a caller that passes no meta (the video path) still gets the transcript.
  it('a caller with no meta shares the decode too', async () => {
    const c = { posts: 0 };
    const { pipe } = mk({ profile: REMOTE_CLI, transcribeViaEndpoint: remote(c) });
    const m1 = {};
    expect(await pipe.transcribe(file('a.mp4', NOTE), {}, () => {}, m1)).toBe('hola');
    expect(await pipe.transcribe(file('b.mp4', NOTE))).toBe('hola');
    expect(c.posts).toBe(1);
    expect(m1.durationSec).toBe(7.2);
  });
});

// ── THE 🎧 GOES UP WHERE THE DECODE RUNS (operator 2026-09-16) ──
// kg, 2026-09-16: `reaction 🎧 by An → #7780`. Every connection that received the voice note placed a
// listening mark — on a node whose chain sends every note to dolly's worker and decodes nothing
// itself. The mark belongs to the DECODE: transcribe()'s caller hands a hook, the chain calls it when
// a decode starts ON THIS NODE — a whisper-cli rung, a whisper-server-local rung, or a
// whisper-server-remote rung whose endpoint is this node's own transcriptor (routesToOwnTranscriptor,
// handed in as `ownTranscriptor`) — and calls what the hook returned when that decode ends. Once per
// walk, and the walk is once per bytes: a joining arrival's hook is never called.
describe('transcription pipeline — the decode says when it runs on this node', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'egpt-pipeline-mark-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = (name, bytes = `bytes of ${name}`) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const CLI = { type: 'whisper-cli', command: 'wc', model_path: 'm' };
  // kg's chain: dolly's worker, then its own cli.
  const KG = { fallback_order: ['worker', 'cli'], worker: { type: 'whisper-server-remote', endpoint: 'http://192.0.2.102:23390', token: 'k', cooldown_ms: 1000 }, cli: CLI };
  // do's chain: its OWN worker, then its own cli.
  const DO = { fallback_order: ['worker', 'cli'], worker: { type: 'whisper-server-remote', endpoint: 'http://127.0.0.1:23390', token: 'k', cooldown_ms: 1000 }, cli: CLI };
  const DO_OWN = { at: 'transcription_service.do.worker', endpoint: 'http://127.0.0.1:23390' };
  // The caller's hook: records up/down in order with the engine calls it brackets.
  const marks = () => {
    const events = [];
    return { events, hook: async () => { events.push('up'); return async () => { events.push('down'); }; } };
  };

  it('a note decoded by ANOTHER node\'s worker: nothing goes up', async () => {
    for (const own of [null, DO_OWN]) {
      const m = marks();
      const { pipe } = mk({ profile: KG, ownTranscriptor: own, transcribeViaEndpoint: async () => { m.events.push('remote'); return 'REMOTE'; } });
      expect(await pipe.transcribe(file(`kg-${!!own}.ogg`), {}, () => {}, {}, m.hook)).toBe('REMOTE');
      expect(m.events).toEqual(['remote']);
    }
  });

  it('this node\'s OWN worker rung: up before the decode, down after it', async () => {
    const m = marks();
    const { pipe } = mk({ profile: DO, ownTranscriptor: DO_OWN, transcribeViaEndpoint: async () => { m.events.push('remote'); return 'REMOTE'; } });
    expect(await pipe.transcribe(file('do.ogg'), {}, () => {}, {}, m.hook)).toBe('REMOTE');
    expect(m.events).toEqual(['up', 'remote', 'down']);
  });

  it('the other node\'s worker fails and the chain falls to this node\'s cli: up when the cli starts, down after', async () => {
    const m = marks();
    const { pipe } = mk({
      profile: KG,
      transcribeViaEndpoint: async () => { m.events.push('remote'); throw new Error('down'); },
      cli: async () => { m.events.push('cli'); return 'CLI'; },
    });
    expect(await pipe.transcribe(file('fall.ogg'), {}, () => {}, {}, m.hook)).toBe('CLI');
    expect(m.events).toEqual(['remote', 'up', 'cli', 'down']);
  });

  it('a whisper-server-local rung that fails this note, then the cli: ONE up, ONE down across both', async () => {
    const m = marks();
    let warm = true;
    const { pipe } = mk({
      profile: { fallback_order: ['local', 'cli'], local: { type: 'whisper-server-local', command: 'ws', model: 'm' }, cli: CLI },
      makeWhisperServerTranscriber: () => async () => { if (warm) return 'LOCAL'; m.events.push('local'); return null; },
      cli: async () => { if (!warm) m.events.push('cli'); return 'CLI'; },
    });
    await pipe.transcribe(file('warm.ogg')); await tick();       // lazy spawn: the server is resident after this
    warm = false;
    expect(await pipe.transcribe(file('local.ogg'), {}, () => {}, {}, m.hook)).toBe('CLI');
    expect(m.events).toEqual(['up', 'local', 'cli', 'down']);
  });

  it('a rung that decodes nothing places nothing: an unreachable own worker, a local whose start fails, a declining cli', async () => {
    const m = marks();
    const { pipe } = mk({
      profile: { fallback_order: ['worker', 'local', 'cli'], worker: DO.worker, local: { type: 'whisper-server-local', command: 'ws', model: 'm' }, cli: CLI },
      ownTranscriptor: DO_OWN,
      reachable: async () => false,                                          // own worker unreachable → cooldown, no POST
      startWhisperServer: async () => { throw new Error('no model'); },      // a warming local is waited for; this one never serves
      residentServing: () => ({ url: 'http://127.0.0.1:8089' }),             // the cli declines beside a resident model
    });
    expect(await pipe.transcribe(file('none.ogg'), {}, () => {}, {}, m.hook)).toBe(null);
    expect(m.events).toEqual([]);
  });

  it('a cli that THROWS still takes the mark down', async () => {
    const m = marks();
    const { pipe } = mk({ profile: { fallback_order: ['cli'], cli: CLI }, cli: async () => { m.events.push('cli'); throw new Error('whisper exploded'); } });
    expect(await pipe.transcribe(file('throw.ogg'), {}, () => {}, {}, m.hook)).toBe(null);
    expect(m.events).toEqual(['up', 'cli', 'down']);
  });

  it('a throw that escapes the chain still takes the mark down, and the caller sees the throw', async () => {
    const m = marks();
    let remoteUp = true;
    const { pipe } = mk({
      profile: KG,
      transcribeViaEndpoint: async () => { if (remoteUp) return 'REMOTE'; throw new Error('down'); },
      onTransition: () => { throw new Error('the Self alert exploded'); },
    });
    await pipe.transcribe(file('first.ogg'));                              // the worker wins once
    remoteUp = false;
    await expect(pipe.transcribe(file('second.ogg'), {}, () => {}, {}, m.hook)).rejects.toThrow('the Self alert exploded');
    expect(m.events).toEqual(['up', 'down']);
  });

  it('the same bytes on two connections at once: ONE up and ONE down — the joining arrival places nothing', async () => {
    const ear = marks(), mouth = marks();
    let release; const gate = new Promise((r) => { release = r; });
    let posts = 0;
    const { pipe } = mk({ profile: DO, ownTranscriptor: DO_OWN, transcribeViaEndpoint: async () => { posts += 1; await gate; return 'REMOTE'; } });
    const both = Promise.all([
      pipe.transcribe(file('ear.ogg', 'one note'), {}, () => {}, {}, ear.hook),
      pipe.transcribe(file('mouth.ogg', 'one note'), {}, () => {}, {}, mouth.hook),
    ]);
    await sleep(50);
    release();
    expect(await both).toEqual(['REMOTE', 'REMOTE']);
    expect(posts).toBe(1);
    expect([...ear.events, ...mouth.events]).toEqual(['up', 'down']);
  });

  it('an arrival answered from a recent result places nothing', async () => {
    const first = marks(), again = marks();
    const { pipe } = mk({ profile: DO, ownTranscriptor: DO_OWN });
    await pipe.transcribe(file('a.ogg', 'one note'), {}, () => {}, {}, first.hook);
    await pipe.transcribe(file('b.ogg', 'one note'), {}, () => {}, {}, again.hook);
    expect(first.events).toEqual(['up', 'down']);
    expect(again.events).toEqual([]);
  });

  it('a hook that throws or places nothing costs neither the transcript nor a stray removal', async () => {
    const logs = [];
    const { pipe } = mk({ profile: DO, ownTranscriptor: DO_OWN, onLog: (m) => logs.push(m) });
    expect(await pipe.transcribe(file('t.ogg'), {}, () => {}, {}, async () => { throw new Error('no mouth'); })).toBe('REMOTE');
    expect(logs.join('\n')).toMatch(/no mouth/);
    expect(await pipe.transcribe(file('n.ogg'), {}, () => {}, {}, async () => null)).toBe('REMOTE');
  });
});

// ── A LOCAL FALLBACK DECODE IS RECONCILED TO THE WORKER (operator 2026-09-29) ──
// kg's worker rung (dolly) is unreachable, so kg decodes on its own whisper-cli. That transcript used to
// stay on kg; when dolly came back and the same bytes reached it, dolly decoded them again. kg now
// publishes {sha -> transcript} to dolly's endpoint (src/tools/transcriptor.mjs publishTranscript) —
// immediately if dolly is reachable (a 413'd file), else held and flushed when the worker rung is next
// reachable — so dolly identifies the bytes by hash and never re-decodes. publishTranscript is INJECTED;
// with none injected (the tests above) reconciliation is off and nothing changes.
describe('transcription pipeline — a local fallback decode is reconciled to the worker', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'egpt-pipeline-reconcile-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = (name, bytes) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const NOTE = Buffer.from('opus-voice-note-bytes-'.repeat(20));
  const WORKER_CLI = { fallback_order: ['worker', 'cli'], worker: { type: 'whisper-server-remote', endpoint: 'http://dolly:23390', token: 'k', cooldown_ms: 1000 }, cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' } };
  // records every publish; returns ok (controllable) so a "down" worker's publish fails and is held.
  const publisher = () => { const p = { calls: [], ok: true, publishTranscript: async (endpoint, item) => { p.calls.push({ endpoint, ...item }); return p.ok; } }; return p; };

  it('REPRODUCE→FIX: worker down → cli decodes → published to the worker when it is reachable again', async () => {
    const pub = publisher(); pub.ok = false;                     // dolly down: publishes fail, are held
    let up = false;
    const { pipe, advance } = mk({
      profile: WORKER_CLI, publishTranscript: pub.publishTranscript,
      reachable: async () => up,
      transcribeViaEndpoint: async () => { if (!up) throw new Error('down'); return 'REMOTE'; },
      cli: async (_p, _cfg, _log, meta) => { if (meta) meta.durationSec = 9; return 'CLI TEXT'; },
    });
    // 1. dolly down → kg falls back to cli; the reconcile is HELD (worker rung is in cooldown, no publish yet)
    expect(await pipe.transcribe(file('a.ogg', NOTE), {}, () => {}, {})).toBe('CLI TEXT');
    await tick();
    expect(pub.calls).toEqual([]);
    // 2. dolly back up, cooldown elapsed; the next note's tryRemote finds it reachable and flushes the hold
    advance(1001); up = true; pub.ok = true;
    expect(await pipe.transcribe(file('b.ogg', Buffer.from('another note')), {}, () => {}, {})).toBe('REMOTE');
    await tick();
    expect(pub.calls).toEqual([{ endpoint: 'http://dolly:23390', keyB64: 'k', sha: sha256(NOTE), transcript: 'CLI TEXT', durationSec: 9 }]);
  });

  it('a worker that refuses one file (413) is reachable, so the reconcile publishes immediately', async () => {
    const pub = publisher();
    const tooLarge = () => Object.assign(new Error('worker 413: body too large'), { status: 413 });
    const { pipe } = mk({
      profile: WORKER_CLI, publishTranscript: pub.publishTranscript,
      transcribeViaEndpoint: async () => { throw tooLarge(); },
      cli: async (_p, _cfg, _log, meta) => { if (meta) meta.durationSec = 12; return 'CLI VIDEO TEXT'; },
    });
    const bytes = Buffer.from('big video bytes');
    expect(await pipe.transcribe(file('v.mp4', bytes), {}, () => {}, {})).toBe('CLI VIDEO TEXT');
    await tick();
    expect(pub.calls).toEqual([{ endpoint: 'http://dolly:23390', keyB64: 'k', sha: sha256(bytes), transcript: 'CLI VIDEO TEXT', durationSec: 12 }]);
  });

  it('two notes decoded locally during the outage both reconcile once, and are not re-published after', async () => {
    const pub = publisher(); pub.ok = false; let up = false;
    const { pipe, advance } = mk({
      profile: WORKER_CLI, publishTranscript: pub.publishTranscript, reachable: async () => up,
      transcribeViaEndpoint: async () => { if (!up) throw new Error('down'); return 'REMOTE'; },
      cli: async () => 'CLI',
    });
    const A = Buffer.from('note A'), B = Buffer.from('note B');
    await pipe.transcribe(file('a.ogg', A), {}, () => {}, {});
    await pipe.transcribe(file('b.ogg', B), {}, () => {}, {});
    await tick();
    expect(pub.calls).toEqual([]);
    advance(1001); up = true; pub.ok = true;
    await pipe.transcribe(file('c.ogg', Buffer.from('note C')), {}, () => {}, {});   // reachable → flush both
    await tick();
    expect(pub.calls.map((c) => c.sha).sort()).toEqual([sha256(A), sha256(B)].sort());
    await pipe.transcribe(file('d.ogg', Buffer.from('note D')), {}, () => {}, {});   // accepted → not re-sent
    await tick();
    expect(pub.calls).toHaveLength(2);
  });

  it('nothing is published when the worker decodes the note itself', async () => {
    const pub = publisher();
    const { pipe } = mk({ profile: WORKER_CLI, publishTranscript: pub.publishTranscript });   // remote wins → REMOTE
    expect(await pipe.transcribe(file('a.ogg', NOTE), {}, () => {}, {})).toBe('REMOTE');
    await tick();
    expect(pub.calls).toEqual([]);
  });

  it('a profile with no worker rung (cli only) never publishes', async () => {
    const pub = publisher();
    const { pipe } = mk({ profile: { fallback_order: ['cli'], cli: { type: 'whisper-cli', command: 'wc', model_path: 'm' } }, publishTranscript: pub.publishTranscript, cli: async () => 'CLI' });
    expect(await pipe.transcribe(file('a.ogg', NOTE), {}, () => {}, {})).toBe('CLI');
    await tick();
    expect(pub.calls).toEqual([]);
  });
});
