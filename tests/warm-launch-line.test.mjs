// tests/warm-launch-line.test.mjs — the warm pool's CONFIGURATION GUARD compares the LAUNCH LINE too
// (operator 2026-11-30). A process keeps the argv it was spawned with, so when a code change makes the same
// options build another one (a new --settings key, a new flag) the entry reopens on its next idle turn, same
// session id — and waits for its background work. The line is a hash (never stored in clear).
import { describe, it, expect } from 'vitest';
import { createWarmPool } from '../src/warm-sessions.mjs';
import { launchFingerprint } from '../src/claude-args.mjs';

function setup() {
  const made = [];
  const logs = [];
  const state = { line: 'A' };
  const makeSession = (opts) => {
    const s = {
      opts, closed: false, turns: [], background: 0, reconfigured: [], sessionId: opts.sessionId ?? null, hang: null,
      reconfigurable: new Set(['model', 'effort']),
      close() { this.closed = true; },
      async reconfigure(c) { this.reconfigured.push(c); },
      turn(msg) { this.turns.push(msg); return this.hang ? this.hang : Promise.resolve({ text: `echo:${msg}`, sessionId: 'sid' }); },
    };
    made.push(s);
    return s;
  };
  const pool = createWarmPool({ makeSession, launchOf: () => state.line, onLog: (m) => logs.push(m) });
  const go = (opts = {}) => pool.run('k', 'hi', () => {}, { brainOptions: { cwd: '/w', sessionId: 'sess-1', ...opts }, klass: 'conversation' });
  return { made, logs, state, pool, go };
}

describe('launch line in the configuration guard', () => {
  it('a changed launch line reopens on the next idle turn, same sessionId', async () => {
    const t = setup();
    await t.go();
    t.state.line = 'B';                           // the code now builds another argv for the same options
    await t.go();
    expect(t.made).toHaveLength(2);
    expect(t.made[0].closed).toBe(true);
    expect(t.made[1].opts.sessionId).toBe('sess-1');
    expect(t.logs.some((l) => l.includes('configuration changed: launch line'))).toBe(true);
    await t.go();
    expect(t.made).toHaveLength(2);               // stable after
  });

  it('the same line does not reopen', async () => {
    const t = setup();
    await t.go(); await t.go();
    expect(t.made).toHaveLength(1);
  });

  it('busy: no reopen now', async () => {
    const t = setup();
    await t.go();
    let release;
    t.made[0].hang = new Promise((r) => { release = r; });
    const first = t.go();
    await new Promise((r) => setImmediate(r));
    t.state.line = 'B';
    const second = t.go();
    await new Promise((r) => setImmediate(r));
    expect(t.made).toHaveLength(1);
    expect(t.made[0].closed).toBe(false);
    release({ text: 'x', sessionId: 'sid' });
    await Promise.all([first, second]);
  });

  it('background work defers it, with the existing log line, then it reopens when finished', async () => {
    const t = setup();
    await t.go();
    t.made[0].background = 2;
    t.state.line = 'B';
    await t.go();
    expect(t.made).toHaveLength(1);
    expect(t.logs.some((l) => /configuration changed on k \(launch line\) — reopen deferred: 2 background task\(s\) still running/.test(l))).toBe(true);
    t.made[0].background = 0;
    await t.go();
    expect(t.made).toHaveLength(2);
  });

  it('a live-reconfigurable change is applied in place, no reopen', async () => {
    const t = setup();
    await t.go({ model: 'sonnet' });
    await t.go({ model: 'opus' });
    expect(t.made).toHaveLength(1);
    expect(t.made[0].reconfigured).toEqual([{ model: 'opus' }]);
  });

  it('an adopted entry with an unknown launch line reopens once at its next idle turn, then is stable', async () => {
    const t = setup();
    expect(t.pool.adopt('k', { klass: 'conversation', opened: { cwd: '/w' }, brainOptions: { cwd: '/w', sessionId: 'sess-1' } })).toBe(true);
    await t.go();
    expect(t.made).toHaveLength(2);
    expect(t.made[0].closed).toBe(true);
    expect(t.made[1].opts.sessionId).toBe('sess-1');
    await t.go();
    expect(t.made).toHaveLength(2);
  });

  it('an adopted entry whose recorded launch matches is kept', async () => {
    const t = setup();
    t.pool.adopt('k', { klass: 'conversation', opened: { cwd: '/w' }, launch: 'A', brainOptions: { cwd: '/w', sessionId: 'sess-1' } });
    await t.go();
    expect(t.made).toHaveLength(1);
  });

  it('the pool record handed to the session carries the launch hash (what the daemon keeps for adoption)', async () => {
    const t = setup();
    await t.go();
    expect(t.made[0].opts.pool.launch).toBe('A');
  });
});

describe('launchFingerprint', () => {
  const base = { cwd: '/w', model: 'm', effort: 'high' };
  it('ignores the session id, which flag carries it, model and effort', () => {
    const f = launchFingerprint(base);
    expect(launchFingerprint({ ...base, sessionId: 'abc' })).toBe(f);
    expect(launchFingerprint({ ...base, newSessionId: 'abc' })).toBe(f);
    expect(launchFingerprint({ ...base, model: 'other', effort: 'low' })).toBe(f);
  });
  it('changes with what the argv carries', () => {
    expect(launchFingerprint({ ...base, appendSystemPrompt: 'x' })).not.toBe(launchFingerprint(base));
    expect(launchFingerprint(base)).toMatch(/^[0-9a-f]{16}$/);
  });
});
