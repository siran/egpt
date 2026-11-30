// compaction.on_idle (operator 2026-11-30: "there is no reason to compact a conversation just
// because it's idle"). Default false: SIZE alone - the turn that ends past `ratio` is compacted at
// once, with no cooling wait and no alert_before. true: the idle rule (pinned by the other
// compaction-* tests, which run with on_idle: true).
import { describe, it, expect } from 'vitest';
import { createCompaction } from '../src/spine/compaction.mjs';
import { createIdleCompaction } from './idle-compaction.mjs';
import { compactionPolicy, onIdleOf } from '../src/tools/compact-being.mjs';

function makeScheduler() {
  const s = { setCount: 0, ms: [], fns: [], set(fn, ms) { s.setCount++; s.ms.push(ms); s.fns.push(fn); return { id: s.setCount }; }, clear() {}, async fireAll() { const f = s.fns.splice(0); for (const fn of f) await fn(); } };
  return s;
}
function fakePool() { const runs = []; return { runs, run(key, msg) { runs.push({ key, msg }); return Promise.resolve({ text: 'ok' }); } }; }
const flush = () => new Promise((r) => setImmediate(r));
// unlisted model => 200k window; ratio 0.20 => compact at 40000; warn_gap 0.03 => warn at 34000.
const TARGET = { key: 'e:ccode:whatsapp:hfm-1', sessionId: 'sid-1', model: 'unlisted-model', cwd: '/c', allowedTools: 'all' };
const at = (tokens) => () => ({ due: tokens >= 40000, tokens, threshold: 40000 });
// The bounded tail probe, as criticallyOver answers it: is the session past `ratio` of its window?
const probeAt = (tokens) => (t, { ratio }) => tokens >= Math.round(t.window * ratio);

function make({ tokens, config = {}, sched = makeScheduler(), pool = fakePool(), idle = false, onLog } = {}) {
  const make = idle ? createIdleCompaction : createCompaction;
  const c = make({ pool, getConfig: () => config, scheduler: sched, dueFor: at(tokens), criticalOver: probeAt(tokens), onLog });
  return { c, pool, sched };
}

describe('on_idle false (the default): compaction is decided by size alone', () => {
  it('REPRODUCER: a turn that ends past ratio sends /compact with no cooling wait', async () => {
    const { c, pool, sched } = make({ tokens: 50000 });
    c.afterTurn(TARGET);
    await flush();                                  // nothing is fired, nothing elapses
    expect(pool.runs.map((r) => r.msg)).toEqual(['/compact']);
    expect(pool.runs[0].key).toBe(TARGET.key);
    expect(sched.setCount).toBe(0);                 // no cooling timer at all
  });

  it('under ratio and under warn: nothing, and no timer', async () => {
    const { c, pool, sched } = make({ tokens: 1000 });
    c.afterTurn(TARGET);
    await flush();
    expect(pool.runs).toHaveLength(0);
    expect(sched.setCount).toBe(0);
  });

  it('disabled: never compacts', async () => {
    const { c, pool } = make({ tokens: 50000, config: { compaction: { enabled: false } } });
    c.afterTurn(TARGET);
    await flush();
    expect(pool.runs).toHaveLength(0);
  });

  it('WARN, then handoff, then /compact, then the identity re-feed and the admin line, in that order', async () => {
    const order = [];
    const pool = { runs: [], run(key, msg) { order.push(msg === '/compact' ? 'compact' : 'handoff'); pool.runs.push({ msg }); return Promise.resolve({ text: 'written' }); } };
    const { c } = make({ tokens: 50000, pool, config: { compaction: { handoff_prompt: 'write handoffs/{agent}.handoff.md' } } });
    c.afterTurn({ ...TARGET,
      noticeWarn: async () => { order.push('warn'); },
      armIdentityRefresh: async () => { order.push('refeed'); },
      noticeCompacted: async () => { order.push('compacted-line'); } });
    await flush();
    expect(order).toEqual(['handoff', 'warn', 'compact', 'refeed', 'compacted-line']);
  });

  it('inside the warn gap (past warn, under ratio): the handoff and notice run, the compact waits for ratio', async () => {
    const { c, pool } = make({ tokens: 36000, config: { compaction: { handoff_prompt: 'write handoffs/{agent}.handoff.md' } } });
    let warned = 0;
    c.afterTurn({ ...TARGET, noticeWarn: async () => { warned++; } });
    await flush();
    expect(pool.runs.map((r) => r.msg)).toEqual(['write handoffs/e.handoff.md']);   // handoff only
    expect(warned).toBe(1);
    c.afterTurn({ ...TARGET, noticeWarn: async () => { warned++; } });                // next turn, still in the gap
    await flush();
    expect(pool.runs).toHaveLength(1);              // no repeat warn, no early compact
    expect(warned).toBe(1);
  });

  it('then the next turn past ratio compacts without re-running the handoff', async () => {
    let tokens = 36000;
    const pool = fakePool(), sched = makeScheduler();
    const c = createCompaction({ pool, getConfig: () => ({ compaction: { handoff_prompt: 'h {agent}' } }), scheduler: sched, dueFor: () => at(tokens)(), criticalOver: (t, o) => probeAt(tokens)(t, o) });
    c.afterTurn(TARGET); await flush();
    tokens = 45000;
    c.afterTurn(TARGET); await flush();
    expect(pool.runs.map((r) => r.msg)).toEqual(['h e', '/compact']);
  });

  it('the identity re-feed is armed after the compact, and not when the compact throws', async () => {
    const armed = [];
    const pool = fakePool();
    const { c } = make({ tokens: 50000, pool });
    c.afterTurn({ ...TARGET, armIdentityRefresh: async (w) => { armed.push(w); } });
    await flush();
    expect(armed).toHaveLength(1);

    const bad = { runs: [], run() { return Promise.reject(new Error('boom')); } };
    const armed2 = [];
    const m2 = make({ tokens: 50000, pool: bad });
    m2.c.afterTurn({ ...TARGET, armIdentityRefresh: async () => { armed2.push(1); } });
    await flush();
    expect(armed2).toHaveLength(0);
  });

  it('alert_before is not said and no timer is armed (there is no wait to count down)', async () => {
    const posted = [];
    const { c, sched } = make({ tokens: 36000, config: { compaction: { cooling: '30m', alert_before: '10m' } } });
    c.afterTurn({ ...TARGET, noticeWarn: async (x) => { posted.push(x.text); } });
    await flush(); await sched.fireAll();
    expect(sched.setCount).toBe(0);
    expect(posted.some((t) => /compaction in/.test(t))).toBe(false);
  });

  it('critical_ratio is still immediate (and a past-ratio session needs no timer for it)', async () => {
    const { c, pool, sched } = make({ tokens: 150000, config: { compaction: { critical_ratio: 0.7 } } });
    c.afterTurn(TARGET);
    await flush();
    expect(pool.runs.map((r) => r.msg)).toEqual(['/compact']);
    expect(sched.setCount).toBe(0);
  });

  it('a throwing size probe goes straight to the full read (fire), never dropping the check', async () => {
    const pool = fakePool(), logs = [];
    const c = createCompaction({ pool, getConfig: () => ({}), scheduler: makeScheduler(), dueFor: at(50000), criticalOver: () => { throw new Error('nope'); }, onLog: (m) => logs.push(m) });
    c.afterTurn(TARGET);
    await flush();
    expect(pool.runs.map((r) => r.msg)).toEqual(['/compact']);
    expect(logs.some((m) => /size probe failed/.test(m))).toBe(true);
  });

  it('per-conversation on_idle: true wins over a node default, and the reverse', async () => {
    const a = make({ tokens: 50000 });
    a.c.afterTurn({ ...TARGET, compaction: { on_idle: true } });
    await flush();
    expect(a.pool.runs).toHaveLength(0);            // waits for cooling
    expect(a.sched.setCount).toBe(1);

    const b = make({ tokens: 50000, config: { compaction: { on_idle: true } } });
    b.c.afterTurn({ ...TARGET, compaction: { on_idle: false } });
    await flush();
    expect(b.pool.runs.map((r) => r.msg)).toEqual(['/compact']);
  });
});

describe('on_idle true: today\'s behaviour (cooling, alert_before, critical_ratio)', () => {
  it('no compact until `cooling` of quiet has passed', async () => {
    const { c, pool, sched } = make({ tokens: 50000, idle: true, config: { compaction: { cooling: '5m' } } });
    c.afterTurn(TARGET);
    await flush();
    expect(pool.runs).toHaveLength(0);
    expect(sched.ms).toEqual([300_000]);
    await sched.fireAll();
    expect(pool.runs.map((r) => r.msg)).toEqual(['/compact']);
  });

  it('under ratio: nothing, even after the wait', async () => {
    const { c, pool, sched } = make({ tokens: 1000, idle: true });
    c.afterTurn(TARGET);
    await sched.fireAll();
    expect(pool.runs).toHaveLength(0);
  });

  it('critical_ratio compacts with a 0 ms timer', async () => {
    const { c, sched } = make({ tokens: 150000, idle: true, config: { compaction: { critical_ratio: 0.7 } } });
    c.afterTurn(TARGET);
    expect(sched.ms).toEqual([0]);
  });

  it('alert_before still arms beside the cooling timer', () => {
    const { c, sched } = make({ tokens: 36000, idle: true, config: { compaction: { cooling: '30m', alert_before: '10m' } } });
    c.afterTurn(TARGET);
    expect(sched.ms).toEqual([1_800_000, 1_200_000]);
  });
});

describe('the shared policy carries on_idle (so /status reads the same rule)', () => {
  it('defaults to false and resolves override, then node', () => {
    expect(compactionPolicy({}, 'sonnet').onIdle).toBe(false);
    expect(compactionPolicy({ compaction: { on_idle: true } }, 'sonnet').onIdle).toBe(true);
    expect(compactionPolicy({ compaction: { on_idle: true } }, 'sonnet', { on_idle: false }).onIdle).toBe(false);
    expect(compactionPolicy({}, 'sonnet', { on_idle: true }).onIdle).toBe(true);
  });
  it('only booleans count; anything else falls to the next rung, then false', () => {
    expect(onIdleOf({ on_idle: 'yes' }, { compaction: { on_idle: true } })).toBe(true);
    expect(onIdleOf({ on_idle: 1 }, {})).toBe(false);
    expect(onIdleOf(null, null)).toBe(false);
  });
});
