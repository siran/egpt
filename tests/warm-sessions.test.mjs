import { describe, it, expect, vi } from 'vitest';
import { createWarmPool, memoryNow } from '../src/warm-sessions.mjs';
import { createSpine } from '../src/spine/spine.mjs';

// Fake warm session: records turns, can hang, tracks close().
function fakeFactory() {
  const made = [];
  const makeSession = (opts) => {
    const s = {
      opts, closed: false, turns: [], hang: false, fail: false,
      close() { this.closed = true; },
      turn(msg) {
        this.turns.push(msg);
        if (this.fail) return Promise.reject(new Error('session boom'));
        if (this.hang) return new Promise(() => {});   // never resolves
        return Promise.resolve({ text: `echo:${msg}`, sessionId: 'sid' });
      },
    };
    made.push(s);
    return s;
  };
  return { makeSession, made };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOMY = () => ({ available: Infinity, psi: null });   // memory that never asks for an eviction

describe('warm-session pool', () => {
  it('reuses a warm session across turns (no respawn) and keeps context handle', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession });
    const r1 = await pool.run('k', 'a');
    const r2 = await pool.run('k', 'b');
    expect(r1.text).toBe('echo:a');
    expect(r2.text).toBe('echo:b');
    expect(made.length).toBe(1);              // one session, reused
    expect(made[0].turns).toEqual(['a', 'b']);
  });

  it('opens distinct sessions per key', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, memory: ROOMY });
    await pool.run('k1', 'x');
    await pool.run('k2', 'y');
    expect(made.length).toBe(2);
    expect(pool.stats().size).toBe(2);
  });

  it('serializes turns on the same key (one at a time)', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession });
    const [a, b] = await Promise.all([pool.run('k', '1'), pool.run('k', '2')]);
    expect(a.text).toBe('echo:1');
    expect(b.text).toBe('echo:2');
    expect(made.length).toBe(1);
    expect(made[0].turns).toEqual(['1', '2']);   // ordered, not interleaved
  });

  it('LRU-evicts beyond maxWarm', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, max: 2, memory: ROOMY });
    await pool.run('k1', 'a');
    await sleep(2);
    await pool.run('k2', 'b');
    await sleep(2);
    await pool.run('k3', 'c');                 // forces eviction of LRU (k1)
    expect(pool.stats().size).toBe(2);
    expect(pool.has('k1')).toBe(false);
    expect(made[0].closed).toBe(true);          // k1's session was closed
    expect(pool.has('k2')).toBe(true);
    expect(pool.has('k3')).toBe(true);
  });

  // contract 10.2
  it('idle-evicts after the per-class TTL and closes the session', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 } });
    await pool.run('k', 'a', () => {}, { klass: 'conversation' });
    expect(pool.has('k')).toBe(true);
    await sleep(60);
    expect(pool.has('k')).toBe(false);
    expect(made[0].closed).toBe(true);
  });

  // WHY IDLING OUT IS CHEAP (operator 2026-09-20: "let them idle out, 12h", the ruling
  // migrations/0013 and the boot defaults carry). The pool holds no thread state of its own: the
  // session id lives in the conversation record and comes back down as brainOptions, so the turn
  // after an eviction opens a NEW process on the SAME session and resumes it.
  // contract 10.2
  it('a turn after the class TTL evicted the session reopens on the same session id', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 } });
    const opts = { brainOptions: { sessionId: 'thread-1' }, klass: 'conversation' };
    await pool.run('k', 'a', () => {}, opts);
    await sleep(60);
    expect(pool.has('k')).toBe(false);
    expect(made[0].closed).toBe(true);
    await pool.run('k', 'b', () => {}, opts);
    expect(made.length).toBe(2);                     // a new process, not the evicted one
    expect(made[1].opts.sessionId).toBe('thread-1'); // resuming the same thread
    expect(made[1].turns).toEqual(['b']);
  });

  it('never idle-evicts a class with ttl -1 (system persistent)', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { system: -1 } });
    await pool.run('self', 'a', () => {}, { klass: 'system' });
    await sleep(40);
    expect(pool.has('self')).toBe(true);
  });

  // PER-RUN IDLE OVERRIDE (operator 2026-07-02): a per-conversation config.yaml can
  // set its own warm idle TTL; brainpool passes it as run()'s `idleTtlMs`. It beats
  // the class TTL for that entry; -1 = never evict; omitted = class TTL; a later run
  // with a different value re-stamps the entry (takes effect next turn).
  it('per-run idleTtlMs overrides the class TTL (arms with the override, not the class)', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: -1 } });   // class = never
    await pool.run('k', 'a', () => {}, { klass: 'conversation', idleTtlMs: 20 });          // override = 20ms
    expect(pool.has('k')).toBe(true);
    await sleep(60);
    expect(pool.has('k')).toBe(false);          // evicted by the override despite class -1
    expect(made[0].closed).toBe(true);
  });

  it('idleTtlMs: -1 never arms the idle timer (keep-always-warm override)', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 } });   // class would evict
    await pool.run('k', 'a', () => {}, { klass: 'conversation', idleTtlMs: -1 });          // override = never
    await sleep(60);
    expect(pool.has('k')).toBe(true);
  });

  it('omitted idleTtlMs falls back to the class TTL', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 } });
    await pool.run('k', 'a', () => {}, { klass: 'conversation' });   // no override
    await sleep(60);
    expect(pool.has('k')).toBe(false);          // class TTL applied
  });

  it('a later run with a different override updates the entry (next turn re-stamps)', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: -1 } });
    await pool.run('k', 'a', () => {}, { klass: 'conversation', idleTtlMs: -1 });   // keep warm
    await sleep(30);
    expect(pool.has('k')).toBe(true);
    await pool.run('k', 'b', () => {}, { klass: 'conversation', idleTtlMs: 20 });   // now short TTL
    await sleep(60);
    expect(pool.has('k')).toBe(false);          // the changed override evicted it
  });

  it('a later run that OMITS idleTtlMs keeps the stamped override (compactor path)', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 } });
    await pool.run('k', 'a', () => {}, { klass: 'conversation', idleTtlMs: -1 });   // stamp keep-warm
    await pool.run('k', 'b', () => {}, { klass: 'conversation' });                  // omit → keep the stamp
    await sleep(60);
    expect(pool.has('k')).toBe(true);           // still warm; the omit did NOT revert to class TTL
  });

  // CONTRACT (operator 2026-06-12): a warm claude session can stay open
  // INDEFINITELY (like the CLI). There is NO turn timeout — a long/thinking turn
  // is never guillotined, and warmth is never evicted for being slow.
  it('does NOT time out a long/hung turn — no fake guillotine, warmth survives', async () => {
    const factory = fakeFactory();
    const pool = createWarmPool({
      dispatchTimeoutMs: 20,   // the OLD pool would have killed + evicted at 20ms
      makeSession: (o) => { const s = factory.makeSession(o); s.hang = true; return s; },
    });
    const turn = pool.run('k', 'a');
    const state = await Promise.race([
      turn.then(() => 'settled', () => 'rejected'),
      sleep(60).then(() => 'pending'),
    ]);
    expect(state).toBe('pending');        // no timeout rejection ever fires
    expect(pool.has('k')).toBe(true);     // session stays WARM — not evicted
  });

  // CONTRACT (operator 2026-06-13 for the mechanism, 2026-08-30 for this shape): a message
  // that arrives while a turn is already streaming on a key can be WOVEN INTO that running
  // turn instead of queueing as a fresh turn behind it. The in-flight turn's single result
  // carries the combined reply, so there is nothing to return beyond "was anything handed
  // over" — and, since 2026-09-09, the session's promise of what the MODEL then did with it
  // (`{ ack }`; see tests/steer-ack.test.mjs for the Julia fault that made `true`-on-a-write
  // unacceptable). The caller emits nothing of its own either way.
  //
  // IT IS ASKED FOR BY NAME (pool.steer), never inferred from `busy`. The weave used to live
  // inside run(), firing on whoever happened to reach a busy key second — harmless only while
  // it was dead (no session exported `inject` until 2026-08-30). Live, that would have let
  // compaction's /compact, a due heartbeat and a mesh responder each land an unrelated prompt
  // inside a human's turn and take {text:null} as their own answer.
  //
  // INJECTED-OR-NOTHING: steer() NEVER opens a session, queues, or runs a turn. false means
  // the message was not touched, so the caller falls back to what it would have done anyway
  // (the spine's placeholder + FIFO). Were it to fall through to a real turn, a caller that
  // opened no placeholder — because it expected a weave — would have a turn nobody delivers.
  function injectableFactory() {
    const made = [];
    const makeSession = (opts) => {
      const s = {
        opts, closed: false, turns: [], injected: [], _resolve: null, _acks: [],
        close() { this.closed = true; },
        turn(msg) {
          this.turns.push(msg);
          return new Promise((resolve) => { this._resolve = resolve; });   // stays in flight
        },
        // Mirrors createWarmCliSession since 2026-09-09: false = nothing handed over,
        // otherwise `{ ack }`, settled here by ackInjection() the way the real session is
        // settled by the CLI's own replay of the line.
        inject(msg) {
          if (!this._resolve) return false;
          this.injected.push(msg);
          let settle; const ack = new Promise((r) => { settle = r; });
          this._acks.push(settle);
          return { ack };
        },
        ackInjection(r = { ok: true }) { for (const settle of this._acks.splice(0)) settle(r); },
        finish(v) { const r = this._resolve; this._resolve = null; r(v); },
      };
      made.push(s);
      return s;
    };
    return { makeSession, made };
  }

  it('steers a mid-turn message into the running turn (no second turn)', async () => {
    const { makeSession, made } = injectableFactory();
    const pool = createWarmPool({ makeSession });
    const p1 = pool.run('k', 'first');
    await sleep(2);                                  // let _doTurn start → e.busy
    expect(await pool.steer('k', 'second')).toBeTruthy();   // handed over, not queued
    expect(made[0].injected).toEqual(['second']);
    expect(made[0].turns).toEqual(['first']);        // NOT a second turn
    made[0].finish({ text: 'first+second', sessionId: 'sid' });
    expect((await p1).text).toBe('first+second');    // one combined reply
    expect(made.length).toBe(1);
  });

  it('run() NEVER weaves on its own — a second run behind a busy key still queues', async () => {
    const { makeSession, made } = injectableFactory();
    const pool = createWarmPool({ makeSession });
    const p1 = pool.run('k', 'first');
    await sleep(2);                                  // busy — the old run() would have injected here
    const p2 = pool.run('k', 'second');
    expect(made[0].injected).toEqual([]);            // nothing woven: nobody asked
    made[0].finish({ text: 'a', sessionId: 'sid' });
    await sleep(2);
    made[0].finish({ text: 'b', sessionId: 'sid' }); // the queued turn now runs
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.text, r2.text]).toEqual(['a', 'b']);
    expect(made[0].turns).toEqual(['first', 'second']);
  });

  it('steer on an IDLE key is false and runs NOTHING (injected-or-nothing — no fallthrough turn)', async () => {
    const { makeSession, made } = injectableFactory();
    const pool = createWarmPool({ makeSession });
    const p1 = pool.run('k', 'first');
    await sleep(2);
    made[0].finish({ text: 'a', sessionId: 'sid' });
    await p1;                                         // turn ended → key idle
    expect(await pool.steer('k', 'second')).toBe(false);
    expect(made[0].turns).toEqual(['first']);         // NOT a fallthrough turn
    expect(made[0].injected).toEqual([]);
  });

  it('steer on an UNKNOWN key is false and opens nothing', async () => {
    const { makeSession, made } = injectableFactory();
    const pool = createWarmPool({ makeSession });
    expect(await pool.steer('never-opened', 'x')).toBe(false);
    expect(made).toHaveLength(0);
    expect(pool.has('never-opened')).toBe(false);
  });

  // STRUCTURAL SAFETY (operator 2026-08-30): llama is plain HTTP request/response and pi is a
  // different, UNTESTED harness — neither exports `inject`, and neither may gain one. A
  // session without it must queue EXACTLY as it does today, with no per-brain branching above.
  it('a session with NO inject() cannot be steered — it queues exactly as today', async () => {
    const { makeSession, made } = fakeFactory();      // fakeFactory sessions have no inject
    const pool = createWarmPool({ makeSession });
    const r1 = await pool.run('k', 'first');
    expect(await pool.steer('k', 'second')).toBe(false);   // no capability → never steered
    const r2 = await pool.run('k', 'second');         // ...and the ordinary path is untouched
    expect([r1.text, r2.text]).toEqual(['echo:first', 'echo:second']);
    expect(made[0].turns).toEqual(['first', 'second']);
  });

  it('injectWhileBusy:false is the pool-level master switch — steer refuses even a busy key', async () => {
    const { makeSession, made } = injectableFactory();
    const pool = createWarmPool({ makeSession, injectWhileBusy: false });
    const p1 = pool.run('k', 'first');
    await sleep(2);
    expect(await pool.steer('k', 'second')).toBe(false);
    expect(made[0].injected).toEqual([]);
    const p2 = pool.run('k', 'second');              // queues behind, not injected
    made[0].finish({ text: 'a', sessionId: 'sid' });
    await sleep(2);
    made[0].finish({ text: 'b', sessionId: 'sid' }); // second turn now runs
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.text).toBe('a');
    expect(r2.text).toBe('b');
    expect(made[0].turns).toEqual(['first', 'second']);
  });

  // CONTRACT (operator 2026-06-21): the conversation/E warm key omits the
  // session id, so a re-pin on the same key (e.g. `/agents reset <handle>` nulling the
  // thread, or the compactor reseeding to a new session) must EVICT the stale open
  // session instead of silently resuming it (the SPOILER bug). A session that
  // reports a `sessionId` is compared against what the caller now requests.
  function sessionIdFactory() {
    const made = [];
    const makeSession = (opts) => {
      const s = {
        opts, closed: false, turns: [],
        get sessionId() { return opts.sessionId ?? null; },
        close() { this.closed = true; },
        turn(msg) { this.turns.push(msg); return Promise.resolve({ text: `echo:${msg}`, sessionId: this.sessionId }); },
      };
      made.push(s);
      return s;
    };
    return { makeSession, made };
  }

  it('evicts + reopens when the same key is re-pinned to a DIFFERENT session', async () => {
    const { makeSession, made } = sessionIdFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('e:ccode:wa:slug', 'a', () => {}, { brainOptions: { sessionId: 'OLD12345' } });
    await pool.run('e:ccode:wa:slug', 'b', () => {}, { brainOptions: { sessionId: 'NEW67890' } });
    expect(made.length).toBe(2);                 // stale session not reused
    expect(made[0].closed).toBe(true);           // old one evicted/closed
    expect(made[0].opts.sessionId).toBe('OLD12345');
    expect(made[1].opts.sessionId).toBe('NEW67890');
  });

  it('evicts + reopens FRESH when the thread is reset to null (/agents reset <handle>)', async () => {
    const { makeSession, made } = sessionIdFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('e:ccode:wa:slug', 'a', () => {}, { brainOptions: { sessionId: 'OLD12345' } });
    await pool.run('e:ccode:wa:slug', 'b', () => {}, { brainOptions: { sessionId: null } });
    expect(made.length).toBe(2);
    expect(made[0].closed).toBe(true);
    expect(made[1].opts.sessionId).toBe(null);   // brand-new session
  });

  it('reuses the warm session when the SAME session id is requested', async () => {
    const { makeSession, made } = sessionIdFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a', () => {}, { brainOptions: { sessionId: 'SAME0001' } });
    await pool.run('k', 'b', () => {}, { brainOptions: { sessionId: 'SAME0001' } });
    expect(made.length).toBe(1);                  // no churn on steady state
    expect(made[0].turns).toEqual(['a', 'b']);
  });

  it('does NOT guard callers that omit sessionId (no churn)', async () => {
    const { makeSession, made } = sessionIdFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a');                     // no brainOptions.sessionId at all
    await pool.run('k', 'b');
    expect(made.length).toBe(1);
  });

  // THE CONFIGURATION GUARD (operator 2026-09-17), beside the session-identity one and shaped
  // like it. A warm process takes its model/effort at spawn, so a conversation repointed to
  // another configuration (conversations.yaml agents.<being>.configuration) would keep running
  // on the old one for as long as it stays warm. Idle-only; never mid-turn.
  function heldFactory() {
    const made = [];
    const makeSession = (opts) => {
      const s = {
        opts, closed: false, turns: [], pending: null,
        get sessionId() { return opts.sessionId ?? null; },
        close() { this.closed = true; },
        turn(msg) { this.turns.push(msg); if (!this.hold) return Promise.resolve({ text: `echo:${msg}`, sessionId: this.sessionId }); return new Promise((r) => { this.pending = r; }); },
        finish(v) { const r = this.pending; this.pending = null; r?.(v); },
      };
      made.push(s);
      return s;
    };
    return { makeSession, made };
  }

  it('evicts + reopens an IDLE session when the next turn asks for a different model, and says so', async () => {
    const { makeSession, made } = heldFactory();
    const logs = [];
    const pool = createWarmPool({ makeSession, onLog: (m) => logs.push(m) });
    await pool.run('egpt:ccode:whatsapp:crc', 'a', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'sonnet', effort: 'high' } });
    await pool.run('egpt:ccode:whatsapp:crc', 'b', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'high' } });
    expect(made.length).toBe(2);
    expect(made[0].closed).toBe(true);
    expect(made[1].opts).toMatchObject({ sessionId: 'SID00001', model: 'opus', effort: 'high' });   // same thread, new model
    expect(logs.some((l) => /evicted egpt:ccode:whatsapp:crc \(configuration changed: model sonnet→opus\)/.test(l))).toBe(true);
  });

  it('evicts + reopens an IDLE session when only the effort changes', async () => {
    const { makeSession, made } = heldFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'high' } });
    await pool.run('k', 'b', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'xhigh' } });
    expect(made.length).toBe(2);
    expect(made[1].opts.effort).toBe('xhigh');
  });

  it('evicts + reopens an IDLE session when only verbose_thinking changes (operator 2026-10-11, HFM: turned off, still verbose)', async () => {
    const { makeSession, made } = heldFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'high', verboseThinking: true } });
    await pool.run('k', 'b', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'high', verboseThinking: false } });
    expect(made.length).toBe(2);
    expect(made[1].opts).toMatchObject({ sessionId: 'SID00001', verboseThinking: false });
  });

  it('LOCK: a caller that states no verboseThinking (compaction\'s /compact) reuses the warm session', async () => {
    const { makeSession, made } = heldFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'high', verboseThinking: true } });
    await pool.run('k', '/compact', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus' } });
    expect(made.length).toBe(1);
  });

  it('does NOT evict a BUSY session — the new configuration waits for the turn in flight', async () => {
    const { makeSession, made } = heldFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'sonnet', effort: 'high' } });
    made[0].hold = true;
    const busy = pool.run('k', 'b', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'sonnet', effort: 'high' } });
    await sleep(2);                                          // turn 'b' is now in flight
    const queued = pool.run('k', 'c', () => {}, { brainOptions: { sessionId: 'SID00001', model: 'opus', effort: 'high' } });
    expect(made.length).toBe(1);
    expect(made[0].closed).toBe(false);                      // never guillotined mid-turn
    made[0].hold = false;
    made[0].finish({ text: 'b', sessionId: 'SID00001' });
    await Promise.all([busy, queued]);
    expect(made[0].turns).toEqual(['a', 'b', 'c']);
  });

  it('no churn when the model/effort are unchanged, or when a caller states none (compaction\'s /compact omits effort)', async () => {
    const { makeSession, made } = heldFactory();
    const pool = createWarmPool({ makeSession });
    // a turn states cwd + allowedTools too (brainpool baseOpts); compaction repeats the turn's own
    await pool.run('k', 'a', () => {}, { brainOptions: { sessionId: 'SID00001', cwd: '/c', allowedTools: [], model: 'opus', effort: 'high' } });
    await pool.run('k', 'b', () => {}, { brainOptions: { sessionId: 'SID00001', cwd: '/c', allowedTools: [], model: 'opus', effort: 'high' } });
    await pool.run('k', '/compact', () => {}, { brainOptions: { sessionId: 'SID00001', cwd: '/c', model: 'opus', allowedTools: [] } });
    await pool.run('k', '/compact', () => {}, { brainOptions: { sessionId: 'SID00001', cwd: '/c', model: null, allowedTools: [] } });
    await pool.run('k', 'c');
    expect(made.length).toBe(1);
    expect(made[0].turns).toEqual(['a', 'b', '/compact', '/compact', 'c']);
  });

  // TTL CONVENTION (operator 2026-07-26: "'never evict' should be -1, 0 always,
  // right?"). Warm now speaks the house dialect used by posts_back_delay_ms and
  // loop_guard.inbound.turns: -1 = never idle-evict, 0 = always evict (immediately, never kept
  // warm), N = evict after N ms idle.
  it('ttl -1 arms no timer and never evicts (keep warm forever)', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { system: -1 } });
    await pool.run('self', 'a', () => {}, { klass: 'system' });
    await sleep(40);
    expect(pool.has('self')).toBe(true);
    expect(made[0].closed).toBe(false);
  });

  it('ttl 0 evicts immediately — the session is never kept warm past its turn', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 0 } });
    await pool.run('k', 'a', () => {}, { klass: 'conversation' });
    expect(pool.has('k')).toBe(false);          // gone the instant the turn ended
    expect(made[0].closed).toBe(true);
    await pool.run('k', 'b', () => {}, { klass: 'conversation' });
    expect(made.length).toBe(2);                // every turn is a cold reopen
  });

  it('ttl N evicts after N ms idle', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 30 } });
    await pool.run('k', 'a', () => {}, { klass: 'conversation' });
    expect(pool.has('k')).toBe(true);            // still warm inside the window
    await sleep(80);
    expect(pool.has('k')).toBe(false);
    expect(made[0].closed).toBe(true);
  });

  it('per-run override speaks the same dialect (-1 never, 0 always)', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 }, memory: ROOMY });
    await pool.run('never', 'a', () => {}, { klass: 'conversation', idleTtlMs: -1 });
    await pool.run('always', 'a', () => {}, { klass: 'conversation', idleTtlMs: 0 });
    expect(pool.has('always')).toBe(false);      // evicted at turn end
    await sleep(60);
    expect(pool.has('never')).toBe(true);        // survives the class TTL
  });

  it('reopens a fresh session after a genuine session error (not a timeout)', async () => {
    const factory = fakeFactory();
    let first = true;
    const pool = createWarmPool({
      makeSession: (o) => { const s = factory.makeSession(o); if (first) { s.fail = true; first = false; } return s; },
    });
    await expect(pool.run('k', 'a')).rejects.toThrow(/boom/);   // real error → evict
    const r = await pool.run('k', 'b');                         // reopens a fresh one
    expect(r.text).toBe('echo:b');
    expect(factory.made.length).toBe(2);
  });
});

// AN EVICTION LINE MUST NOT OVERSTATE WHAT WENT WRONG (operator 2026-09-11). The
// commonest eviction on the live node is a cold spawn whose `--resume` target the CLI no
// longer has: the process dies BEFORE the model is reached, no turn ran, nothing the human
// said was lost, and brainpool.mjs resets the thread and retries fresh on the spot. Logging
// that as `turn failed` said the being had failed when it had not — and it is the ONE line
// the operator sees for it. The primitive MARKS that error (warm-cli-session.mjs sets
// `resumeTargetMissing`) instead of this pool sniffing a vendor string, so a brain that
// resumes nothing is untouched.
describe('warm pool — an eviction says what actually went wrong', () => {
  const rejectingPool = (err) => {
    const logs = [];
    const pool = createWarmPool({
      onLog: (l) => logs.push(l),
      makeSession: () => ({ close() {}, turn() { return Promise.reject(err); } }),
    });
    return { pool, logs, evictions: () => logs.filter((l) => l.includes('warm: evicted')) };
  };

  it('a --resume target that is gone is NOT reported as a failed turn', async () => {
    const err = Object.assign(
      new Error('claude: error_during_execution — No conversation found with session ID: dead-1'),
      { resumeTargetMissing: true },
    );
    const { pool, evictions } = rejectingPool(err);
    await expect(pool.run('k', 'a')).rejects.toThrow(/No conversation found/);
    expect(evictions().length).toBe(1);
    expect(evictions()[0]).not.toMatch(/turn failed/);   // the turn never ran
    expect(evictions()[0]).toContain('--resume');
    expect(evictions()[0]).toContain('dead-1');
  });

  it('a genuine turn failure still says the turn failed, and now names the error', async () => {
    const { pool, evictions } = rejectingPool(new Error('session boom'));
    await expect(pool.run('k', 'a')).rejects.toThrow(/boom/);
    expect(evictions().length).toBe(1);
    expect(evictions()[0]).toMatch(/turn failed/);
    expect(evictions()[0]).toContain('session boom');
  });
});

// /agents stop (operator 2026-10-15): stop the turn in flight on ONE key, keep the session.
describe('warm-session pool — interrupt', () => {
  // A session whose turn hangs until interrupt() ends it the way the CLI does (rejects INTERRUPTED).
  function stoppableFactory({ honours = true, hasInterrupt = true } = {}) {
    const made = [];
    const makeSession = () => {
      const s = {
        closed: false, turns: [], interrupts: 0, end: null,
        close() { this.closed = true; },
        turn(msg) {
          this.turns.push(msg);
          if (msg !== 'LONG') return Promise.resolve({ text: `echo:${msg}`, sessionId: 'sid' });
          return new Promise((_, reject) => { this.end = () => reject(Object.assign(new Error('claude: interrupted'), { interrupted: true })); });
        },
      };
      if (hasInterrupt) {
        s.interrupt = () => {
          s.interrupts++;
          if (!s.end) return false;
          const done = new Promise((r) => { const end = s.end; s.end = () => { end(); r(); }; });
          if (honours) setImmediate(() => s.end());
          return done;
        };
      }
      made.push(s);
      return s;
    };
    return { makeSession, made };
  }

  it('no entry, or an idle one → nothing stopped', async () => {
    const { makeSession } = stoppableFactory();
    const pool = createWarmPool({ makeSession });
    expect(await pool.interrupt('k')).toEqual({ stopped: false });
    await pool.run('k', 'a');
    expect(await pool.interrupt('k')).toEqual({ stopped: false });
    expect(pool.busy('k')).toBe(false);
  });

  it('a busy key is interrupted IN PLACE: the turn rejects, the session stays warm and runs what is queued next', async () => {
    const { makeSession, made } = stoppableFactory();
    const pool = createWarmPool({ makeSession });
    const live = pool.run('k', 'LONG').then(() => null, (e) => e);
    const queued = pool.run('k', 'next');
    await new Promise((r) => setImmediate(r));
    expect(pool.busy('k')).toBe(true);
    expect(await pool.interrupt('k')).toEqual({ stopped: 'interrupt' });
    expect((await live).interrupted).toBe(true);
    expect((await queued).text).toBe('echo:next');
    expect(made).toHaveLength(1);
    expect(made[0].closed).toBe(false);
    expect(made[0].turns).toEqual(['LONG', 'next']);
  });

  it('a session with no interrupt is ended instead (the next turn reopens on the same id)', async () => {
    const { makeSession, made } = stoppableFactory({ hasInterrupt: false });
    const pool = createWarmPool({ makeSession });
    pool.run('k', 'LONG').catch(() => {});
    await new Promise((r) => setImmediate(r));
    expect(await pool.interrupt('k')).toEqual({ stopped: 'evict' });
    expect(made[0].closed).toBe(true);
    expect(pool.has('k')).toBe(false);
  });

  it('an interrupt the session does not honour within the grace is ended instead', async () => {
    const { makeSession, made } = stoppableFactory({ honours: false });
    const pool = createWarmPool({ makeSession });
    pool.run('k', 'LONG').catch(() => {});
    await new Promise((r) => setImmediate(r));
    expect(await pool.interrupt('k', { graceMs: 5 })).toEqual({ stopped: 'evict' });
    expect(made[0].interrupts).toBe(1);
    expect(made[0].closed).toBe(true);
  });
  // The CLI's own turn on a finished background task: no run holds `busy`, yet the session can be stopped.
  function selfTurnFactory() {
    const made = [];
    const makeSession = () => {
      let release; const gate = new Promise((r) => { release = r; });
      const s = {
        closed: false, turns: [], interrupts: 0,
        close() { this.closed = true; },
        async turn(msg) { if (msg === 'next') await gate; this.turns.push(msg); return { text: `echo:${msg}`, sessionId: 'sid' }; },
        interrupt() { s.interrupts++; setImmediate(release); return gate; },
      };
      made.push(s);
      return s;
    };
    return { makeSession, made };
  }

  it('a session running its own turn (no run, key not busy) is interrupted, and stays warm', async () => {
    const { makeSession, made } = selfTurnFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a');
    expect(pool.busy('k')).toBe(false);
    expect(await pool.interrupt('k')).toEqual({ stopped: 'interrupt' });
    expect(made[0].interrupts).toBe(1);
    expect(made[0].closed).toBe(false);
    expect(pool.has('k')).toBe(true);
  });

  it('a run queued behind the session\'s own turn: stop ends that turn, the run then answers', async () => {
    const { makeSession, made } = selfTurnFactory();
    const pool = createWarmPool({ makeSession });
    const queued = pool.run('k', 'next');
    await new Promise((r) => setImmediate(r));
    expect(pool.busy('k')).toBe(true);
    expect(await pool.interrupt('k')).toEqual({ stopped: 'interrupt' });
    expect((await queued).text).toBe('echo:next');
    expect(made[0].closed).toBe(false);
  });

  it('an idle session with no interrupt is not evicted by a stop; another key is untouched', async () => {
    const { makeSession, made } = stoppableFactory({ hasInterrupt: false });
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a');
    await pool.run('other', 'b');
    expect(await pool.interrupt('k')).toEqual({ stopped: false });
    expect(pool.has('k')).toBe(true);
    expect(made.every((s) => !s.closed)).toBe(true);
  });
});

// A background task a being started (live 2026-10-15). The session reports its completion up
// through ONE seam, and eviction never kills a session whose background work is still running —
// closing the process kills the background agent with it.
describe('warm-session pool — background work', () => {
  it('forwards the session\'s completion report up, keyed', async () => {
    const { makeSession, made } = fakeFactory();
    const seen = [];
    const pool = createWarmPool({ makeSession, onBackgroundDone: (key, info) => seen.push({ key, info }) });
    await pool.run('egpt:ccode:whatsapp:fam', 'a');
    made[0].opts.onBackgroundDone?.({ summaries: ['job — completed'] });
    expect(seen).toEqual([{ key: 'egpt:ccode:whatsapp:fam', info: { summaries: ['job — completed'] } }]);
  });

  it('idle eviction skips a session with background work in flight, and evicts once it is done', async () => {
    const { makeSession, made } = fakeFactory();
    const logs = [];
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 }, onLog: (m) => logs.push(m) });
    await pool.run('k', 'a', () => {}, { klass: 'conversation' });
    made[0].background = 1;
    await sleep(60);
    expect(pool.has('k')).toBe(true);
    expect(made[0].closed).toBe(false);
    expect(logs.some((m) => /background/.test(m))).toBe(true);
    made[0].background = 0;
    await sleep(60);
    expect(pool.has('k')).toBe(false);
  });

  // Operator 2026-10-15: "bridge must not evict background agents on its own. they are not for the
  // bridge to decide." The 2 h cap is gone: the being is asked instead (spine liveness).
  it('…NEVER evicted while its background work runs, however long — no cap', async () => {
    vi.useFakeTimers();
    try {
      const { makeSession, made } = fakeFactory();
      const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 900_000 } });
      await pool.run('k', 'a', () => {}, { klass: 'conversation' });
      made[0].background = 2;
      await vi.advanceTimersByTimeAsync(10 * 3_600_000);
      expect(pool.has('k')).toBe(true);
      expect(made[0].closed).toBe(false);
      made[0].background = 0;
      await vi.advanceTimersByTimeAsync(900_000);
      expect(pool.has('k')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('reports the running background tasks of a key (empty for an unknown key or a session without any)', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession });
    await pool.run('k', 'a');
    expect(pool.background('k')).toEqual([]);
    made[0].backgroundTasks = [{ description: 'Run the audit', since: 5 }];
    expect(pool.background('k')).toEqual([{ description: 'Run the audit', since: 5 }]);
    expect(pool.background('nope')).toEqual([]);
  });

  it('pending counts runs in flight + queued; a run is uncounted by the time its caller resumes', async () => {
    const done = [];
    const makeSession = () => ({ close() {}, turn: () => new Promise((r) => done.push(r)) });
    const pool = createWarmPool({ makeSession });
    expect(pool.pending('k')).toBe(0);
    const first = pool.run('k', 'a');
    const second = pool.run('k', 'b');
    expect(pool.pending('k')).toBe(2);
    await sleep(2);
    done.shift()({ text: 'a' });
    await first;
    expect(pool.pending('k')).toBe(1);                // only the queued run, already as `first` resumes
    await sleep(2);
    done.shift()({ text: 'b' });
    await second;
    expect(pool.pending('k')).toBe(0);
  });

  it('LRU passes over a session with background work in flight', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, max: 2 });
    await pool.run('k1', 'a');
    made[0].background = 1;
    await sleep(2);
    await pool.run('k2', 'b');
    await sleep(2);
    await pool.run('k3', 'c');
    expect(pool.has('k1')).toBe(true);
    expect(pool.has('k2')).toBe(false);
  });
});

// warm.keep (operator 2026-10-22: "that group should be kept always on"), read live through keepWarm(key).
describe('warm-session pool — warm.keep', () => {
  it('a kept session outlives its idle TTL; once no longer kept it idles out, with no turn in between', async () => {
    const { makeSession, made } = fakeFactory();
    let keep = true;
    const pool = createWarmPool({ makeSession, idleTtlByClass: { conversation: 20 }, keepWarm: (k) => k === 'kept' && keep });
    await pool.run('kept', 'a', () => {}, { klass: 'conversation' });
    await pool.run('other', 'b', () => {}, { klass: 'conversation' });
    await sleep(60);
    expect(pool.has('kept')).toBe(true);
    expect(made[0].closed).toBe(false);
    expect(pool.has('other')).toBe(false);
    keep = false;
    await sleep(60);
    expect(pool.has('kept')).toBe(false);
    expect(made[0].closed).toBe(true);
  });

  it('LRU passes over a kept session; a pool full of kept sessions grows past max', async () => {
    const { makeSession } = fakeFactory();
    const kept = new Set(['k1']);
    const pool = createWarmPool({ makeSession, max: 2, keepWarm: (k) => kept.has(k) });
    await pool.run('k1', 'a');
    await sleep(2);
    await pool.run('k2', 'b');
    await sleep(2);
    await pool.run('k3', 'c');
    expect(pool.has('k1')).toBe(true);
    expect(pool.has('k2')).toBe(false);
    kept.add('k3');
    await pool.run('k4', 'd');
    expect(pool.stats().keys).toEqual(['k1', 'k3', 'k4']);
  });
});

/// Memory-based eviction (operator 2026-11-08): always on, a built-in reserve of max(15% of total,
// 500 MB) and PSI > 10. No count cap and no idle timer by default. Victims: chatbox first,
// resident/system last, LRU within.
const MB = 2 ** 20;
const TOTAL = 8000 * MB;   // reserve 1200 MB
const fakeMemory = (availableMb, psi = null) => {
  const m = { available: availableMb * MB, psi };
  return { m, memory: () => ({ available: m.available, psi: m.psi }) };
};

describe('warm-session pool — no warm config', () => {
  it('an idle session of any class is never idle-evicted', async () => {
    vi.useFakeTimers();
    try {
      const { makeSession, made } = fakeFactory();
      const pool = createWarmPool({ makeSession, memory: fakeMemory(4000).memory, total: TOTAL });
      for (const klass of ['conversation', 'chatbox', 'sibling', 'resident', 'system']) await pool.run(klass, 'a', () => {}, { klass });
      await vi.advanceTimersByTimeAsync(7 * 24 * 3600_000);
      expect(pool.stats().size).toBe(5);
      expect(made.some((s) => s.closed)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('20 sessions are not capped at 6', async () => {
    const { makeSession, made } = fakeFactory();
    const pool = createWarmPool({ makeSession, memory: fakeMemory(4000).memory, total: TOTAL });
    for (let i = 0; i < 20; i++) await pool.run(`k${i}`, 'a');
    expect(pool.stats().size).toBe(20);
    expect(made.some((s) => s.closed)).toBe(false);
  });

  it('the log says size=N with no cap, and size=N/M only under a max', async () => {
    for (const [max, shape] of [[undefined, /size=\d+$/], [2, /size=\d+\/2$/]]) {
      const { makeSession } = fakeFactory();
      const logs = [];
      const pool = createWarmPool({ makeSession, max, memory: ROOMY, onLog: (l) => logs.push(l) });
      await pool.run('k1', 'a');
      pool.adopt('k2', { klass: 'conversation' });
      pool.evict('k1');
      const sized = logs.filter((l) => l.includes('size='));
      expect(sized.map((l) => l.split(' ')[1])).toEqual(['opened', 'adopted', 'evicted']);
      for (const l of sized) expect(l).toMatch(shape);
    }
  });
});

describe('warm-session pool — memory', () => {

  it('a spawn under the reserve evicts an idle session first, and says so', async () => {
    const { makeSession, made } = fakeFactory();
    const { m, memory } = fakeMemory(2000);
    const logs = [];
    const pool = createWarmPool({ makeSession, memory, total: TOTAL, onLog: (l) => logs.push(l) });
    await pool.run('k1', 'a');
    await sleep(2);
    await pool.run('k2', 'b');
    await sleep(2);
    m.available = 300 * MB;
    await pool.run('k2', 'b2');                     // a warm turn opens nothing: no eviction
    expect(pool.stats().keys).toEqual(['k1', 'k2']);
    await pool.run('k3', 'c');
    expect(pool.has('k1')).toBe(false);
    expect(made[0].closed).toBe(true);
    expect(pool.stats().keys).toEqual(['k2', 'k3']);
    expect(logs.some((l) => /evicted k1 \(memory 300MB available < reserve 1200MB/.test(l))).toBe(true);
  });

  it('the reserve is max(15% of total, 500 MB)', async () => {
    for (const [totalMb, reserveMb] of [[8000, 1200], [2000, 500]]) {
      const { makeSession } = fakeFactory();
      const { m, memory } = fakeMemory(reserveMb + 1);
      const pool = createWarmPool({ makeSession, memory, total: totalMb * MB });
      await pool.run('k1', 'a');
      await pool.run('k2', 'a');
      pool.tick();
      expect(pool.stats().size).toBe(2);
      m.available = (reserveMb - 1) * MB;
      pool.tick();
      expect(pool.stats().size).toBe(1);
    }
  });

  it('under the reserve with nothing evictable, the spawn still happens (never refuses a turn)', async () => {
    const { makeSession, made } = fakeFactory();
    const logs = [];
    const pool = createWarmPool({ makeSession, memory: fakeMemory(100).memory, total: TOTAL, onLog: (l) => logs.push(l) });
    const r = await pool.run('k1', 'a');
    expect(r.text).toBe('echo:a');
    expect(made.length).toBe(1);
    expect(logs.some((l) => /nothing idle to evict, opening k1 anyway/.test(l))).toBe(true);
  });

  it('short on the tick evicts oldest-first, one per tick, and stops when memory recovers', async () => {
    const { makeSession } = fakeFactory();
    const { m, memory } = fakeMemory(2000);
    const pool = createWarmPool({ makeSession, memory, total: TOTAL });
    for (const k of ['k1', 'k2', 'k3']) { await pool.run(k, 'a'); await sleep(2); }
    pool.tick();
    expect(pool.stats().keys).toEqual(['k1', 'k2', 'k3']);   // above the reserve: nothing
    m.available = 400 * MB;
    pool.tick();
    expect(pool.stats().keys).toEqual(['k2', 'k3']);
    pool.tick();
    expect(pool.stats().keys).toEqual(['k3']);
    m.available = 1500 * MB;
    pool.tick();
    expect(pool.stats().keys).toEqual(['k3']);
  });

  it('PSI some avg10 over 10 evicts on the tick, never at a spawn; under it, nothing', async () => {
    const { makeSession } = fakeFactory();
    const { m, memory } = fakeMemory(4000, 25);
    const logs = [];
    const pool = createWarmPool({ makeSession, memory, total: TOTAL, onLog: (l) => logs.push(l) });
    for (const k of ['k1', 'k2']) { await pool.run(k, 'a'); await sleep(2); }
    expect(pool.stats().keys).toEqual(['k1', 'k2']);         // PSI alone never gates a spawn
    pool.tick();
    expect(pool.stats().keys).toEqual(['k2']);
    expect(logs.some((l) => /evicted k1 \(memory pressure: PSI some avg10 25 > 10\)/.test(l))).toBe(true);
    m.psi = 5;
    pool.tick();
    expect(pool.stats().keys).toEqual(['k2']);
  });

  it('the victim order: chatbox first, then conversation / sibling, resident and system only when none else is left', async () => {
    const { makeSession } = fakeFactory();
    const { m, memory } = fakeMemory(4000);
    const pool = createWarmPool({ makeSession, memory, total: TOTAL });
    for (const [key, klass] of [['system', 'system'], ['resident', 'resident'], ['conv-old', 'conversation'], ['sib', 'sibling'], ['box-1', 'chatbox'], ['conv-new', 'conversation'], ['box-2', 'chatbox']]) {
      await pool.run(key, 'a', () => {}, { klass });
      await sleep(2);
    }
    m.available = 100 * MB;
    const order = [];
    for (let i = 0; i < 7; i++) {
      const before = pool.stats().keys;
      pool.tick();
      order.push(before.find((k) => !pool.has(k)));
    }
    expect(order).toEqual(['box-1', 'box-2', 'conv-old', 'sib', 'conv-new', 'system', 'resident']);
  });

  it('a configured max picks its victim in the same order', async () => {
    const { makeSession } = fakeFactory();
    const pool = createWarmPool({ makeSession, max: 3, memory: fakeMemory(4000).memory, total: TOTAL });
    for (const [key, klass] of [['res', 'resident'], ['conv', 'conversation'], ['box', 'chatbox']]) {
      await pool.run(key, 'a', () => {}, { klass });
      await sleep(2);
    }
    await pool.run('conv2', 'a', () => {}, { klass: 'conversation' });
    expect(pool.stats().keys).toEqual(['res', 'conv', 'conv2']);
    await sleep(2);
    await pool.run('conv3', 'a', () => {}, { klass: 'conversation' });
    expect(pool.stats().keys).toEqual(['res', 'conv2', 'conv3']);
  });

  it('busy, background and warm.keep sessions survive the reserve and the pressure tick, whatever their class', async () => {
    const { makeSession, made } = fakeFactory();
    const { memory } = fakeMemory(100, 50);                // under the reserve AND over the PSI limit
    const kept = new Set(['kept']);
    const pool = createWarmPool({ makeSession, memory, total: TOTAL, keepWarm: (k) => kept.has(k) });
    const opts = { klass: 'chatbox' };                     // the first tier
    await pool.run('bg', 'a', () => {}, opts);
    made[0].background = 1;
    await pool.run('kept', 'a', () => {}, opts);
    await pool.run('busy', 'a', () => {}, opts);
    made[2].hang = true;
    pool.run('busy', 'b', () => {}, opts).catch(() => {});
    await sleep(2);
    expect(pool.busy('busy')).toBe(true);
    expect(pool.stats().keys).toEqual(['bg', 'kept', 'busy']);
    await pool.run('idle', 'a', () => {}, { klass: 'system' });   // the last tier, and the only one that may go
    for (let i = 0; i < 5; i++) pool.tick();
    expect(pool.stats().keys).toEqual(['bg', 'kept', 'busy']);
    expect(made.slice(0, 3).map((s) => s.closed)).toEqual([false, false, false]);
    await pool.run('new', 'a', () => {}, opts);                   // the reserve at admission, too
    expect(pool.stats().keys).toEqual(['bg', 'kept', 'busy', 'new']);
    expect(made.slice(0, 3).map((s) => s.closed)).toEqual([false, false, false]);
  });

  it("the spine's tick drives the pool's pressure check", () => {
    let ticks = 0;
    const spine = createSpine({
      bridge: { onMessage() {}, send() {}, stop() {}, wasSentByUs: () => false }, brain: { async turn() { return { text: 'x' }; } },
      identity: { build: (msg) => ({ ...msg }) }, router: { resolve: () => 'e' }, gating: { async decide() { return {}; }, surfaces: () => false },
      sender: { open() { return {}; } }, transcript: { async log() {} }, heartbeats: { runDue() {} },
      warmPool: { tick: () => { ticks++; } },
    });
    spine.tick();
    spine.tick();
    expect(ticks).toBe(2);
  });
});

describe('memoryNow — the memory signal', () => {
  const PSI = 'some avg10=12.34 avg60=3.00 avg300=1.00 total=123\nfull avg10=4.00 avg60=1.00 avg300=0.50 total=45\n';
  it('linux: cgroup-aware available bytes and PSI some avg10', () => {
    const r = memoryNow({ platform: 'linux', read: () => PSI });
    expect(r.available).toBeGreaterThan(0);
    expect(r.psi).toBe(12.34);
  });
  it('linux without /proc/pressure/memory: psi null', () => {
    const r = memoryNow({ platform: 'linux', read: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
    expect(r.psi).toBeNull();
  });
  it('windows: available memory only, PSI never read', () => {
    let reads = 0;
    const r = memoryNow({ platform: 'win32', read: () => { reads++; return PSI; } });
    expect(r.available).toBeGreaterThan(0);
    expect(r.psi).toBeNull();
    expect(reads).toBe(0);
  });
});

describe('warm pool — evict() hands back the session close()', () => {
  it('returns what close() returned (warm-cli: its process exit), undefined for a key not open', async () => {
    const exited = Promise.resolve('exited');
    const pool = createWarmPool({ makeSession: () => ({ close: () => exited, turn: async () => ({ text: 'ok' }) }) });
    await pool.run('k', 'a');
    expect(pool.evict('k')).toBe(exited);
    expect(pool.evict('k')).toBeUndefined();
  });
});
