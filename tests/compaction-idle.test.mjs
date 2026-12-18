// idle_after: compact a thread idle for that long whatever its size or the ratio. Manual scheduler, fake pool, injected dueFor: no timers, no files.
import { describe, it, expect } from 'vitest';
import { createCompaction } from '../src/spine/compaction.mjs';

function makeScheduler() {
  const timers = new Map(); let n = 0;
  return {
    timers,
    set(fn, ms) { const id = ++n; timers.set(id, { fn, ms }); return id; },
    clear(id) { timers.delete(id); },
    byMs(ms) { return [...timers.values()].find((t) => t.ms === ms); },
    async fire(ms) { const t = this.byMs(ms); timers.delete([...timers].find(([, v]) => v === t)?.[0]); await t.fn(); },
  };
}
const pool = () => ({ runs: [], run(key, msg) { this.runs.push(msg); return Promise.resolve({ text: 'ok' }); } });
const TURN = { key: 'mod:ccode:agent:a', sessionId: 's1', model: 'opus', cwd: '/c', allowedTools: 'all' };
const MIN = 60_000;
const setup = ({ node = {}, tokens = { v: 120_000 } } = {}) => {
  const p = pool(), sched = makeScheduler();
  const cfg = { compaction: { ratio: 0.5, cooling: '10m', handoff_prompt: 'write handoffs/{agent}.md', ...node } };
  const svc = createCompaction({
    pool: p, getConfig: () => cfg, scheduler: sched,
    dueFor: (_t, { ratio }) => ({ due: tokens.v >= 1_000_000 * ratio, tokens: tokens.v, threshold: 1_000_000 * ratio }),
  });
  return { p, sched, svc, tokens };
};

describe('idle compaction', () => {
  it('fires at idle_after even below ratio', async () => {
    const { p, sched, svc } = setup({ node: { idle_after: '50m' } });
    svc.afterTurn(TURN);
    await sched.fire(50 * MIN);
    expect(p.runs).toEqual(['write handoffs/mod.md', '/compact']);
  });

  it('a new turn resets the idle timer', () => {
    const { sched, svc } = setup({ node: { idle_after: '50m' } });
    svc.afterTurn(TURN);
    const first = sched.byMs(50 * MIN);
    svc.afterTurn(TURN);
    const idleTimers = [...sched.timers.values()].filter((t) => t.ms === 50 * MIN);
    expect(idleTimers).toHaveLength(1);
    expect(idleTimers[0]).not.toBe(first);
  });

  it('does not double-compact: a compacted thread reads 0 tokens', async () => {
    const { p, sched, svc, tokens } = setup({ node: { idle_after: '50m' } });
    svc.afterTurn(TURN);
    await sched.fire(50 * MIN);
    expect(p.runs.filter((m) => m === '/compact')).toHaveLength(1);
    tokens.v = 0;
    svc.afterTurn(TURN);   // re-armed by the post-compact turn, no new content
    await sched.fire(50 * MIN);
    expect(p.runs.filter((m) => m === '/compact')).toHaveLength(1);
  });

  it('is off when idle_after is unset', () => {
    const { sched, svc } = setup();
    svc.afterTurn(TURN);
    expect([...sched.timers.values()].map((t) => t.ms)).toEqual([10 * MIN]);
  });

  it('per-conversation override beats node config', async () => {
    const { p, sched, svc } = setup({ node: { idle_after: '50m' }, tokens: { v: 30_000 } });
    svc.afterTurn({ ...TURN, compaction: { idle_after: '20m' } });
    expect(sched.byMs(50 * MIN)).toBeUndefined();
    await sched.fire(20 * MIN);
    expect(p.runs).toContain('/compact');
  });

  it('does not disturb the cooling timer when it fires', async () => {
    const { sched, svc } = setup({ node: { idle_after: '5m' } });
    svc.afterTurn(TURN);
    await sched.fire(5 * MIN);
    expect(sched.byMs(10 * MIN)).toBeDefined();
  });
});
