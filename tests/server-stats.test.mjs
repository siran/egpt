// server-stats.mjs — the node's half of the app's server panel: disk, memory, load, the last upgrade, a waiting update.
// Every OS fact is injected; no real disk, clock or wait.
import { describe, it, expect } from 'vitest';
import { createServerStats } from '../src/server-stats.mjs';

const GB = 1024 ** 3;
const files = (map) => async (path) => { const k = Object.keys(map).find((p) => path.endsWith(p)); if (k == null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return map[k]; };
function stats(over = {}) {
  const t = { clock: 1_000_000, statfsCalls: [], reads: 0 };
  const read = files(over.files ?? {});
  const make = () => createServerStats({
    home: '/fake/home', platform: 'linux', now: () => t.clock, ttlMs: 30_000,
    os: { freemem: () => 2 * GB, totalmem: () => 8 * GB, loadavg: () => [0.5, 0.25, 0.125] },
    proc: { memoryUsage: () => ({ rss: 100, heapUsed: 40 }) },
    statfs: async (p) => { t.statfsCalls.push(p); return { bsize: 4096, blocks: 1000, bavail: 250 }; },
    readFile: async (p) => { t.reads++; return read(p); },
    updatePending: () => null,
    ...over,
  });
  t.stats = make();
  return t;
}
const UPGRADE = JSON.stringify({ at: '2026-12-01T10:00:00.000Z', from: 'aaaa1111', to: 'bbbb2222', kind: '/upgrade' });

describe('server stats', () => {
  it('the volume of EGPT_HOME, memory, the process, the load', async () => {
    const t = stats();
    expect(await t.stats()).toEqual({
      disk: { free_bytes: 250 * 4096, total_bytes: 1000 * 4096 },
      memory: { free_bytes: 2 * GB, total_bytes: 8 * GB },
      process: { rss_bytes: 100, heap_used_bytes: 40 },
      load: [0.5, 0.25, 0.125],
    });
    expect(t.statfsCalls).toEqual(['/fake/home']);
  });

  it('disk and the upgrade record are read once per ttl; memory is live', async () => {
    const t = stats({ files: { 'last-upgrade.json': UPGRADE } });
    await t.stats(); await t.stats();
    expect([t.statfsCalls.length, t.reads]).toEqual([1, 1]);
    t.clock += 30_001;
    await t.stats();
    expect([t.statfsCalls.length, t.reads]).toEqual([2, 2]);
  });

  it('where statfs is missing or fails, disk is left out, never an error', async () => {
    expect((await stats({ statfs: null }).stats()).disk).toBeUndefined();
    expect('disk' in await stats({ statfs: async () => { throw new Error('EPERM'); } }).stats()).toBe(false);
    expect((await stats({ statfs: async () => ({ bsize: 4096, blocks: 0, bavail: 0 }) }).stats()).disk).toBeUndefined();
  });

  it('Windows has no load average: left out', async () => {
    const r = await stats({ platform: 'win32' }).stats();
    expect('load' in r).toBe(false);
    expect(r.memory).toBeDefined();
  });

  it('a throwing os call leaves that field out and the rest in', async () => {
    const r = await stats({ os: { freemem: () => { throw new Error('x'); }, totalmem: () => 1, loadavg: () => [1, 1, 1] } }).stats();
    expect('memory' in r).toBe(false);
    expect(r.load).toEqual([1, 1, 1]);
  });

  it('last_upgrade: when and from which commit to which; no record, or a broken one, leaves it out', async () => {
    expect((await stats({ files: { 'last-upgrade.json': UPGRADE } }).stats()).last_upgrade).toEqual({ at: '2026-12-01T10:00:00.000Z', from: 'aaaa1111', to: 'bbbb2222', kind: '/upgrade' });
    expect('last_upgrade' in await stats().stats()).toBe(false);
    expect('last_upgrade' in await stats({ files: { 'last-upgrade.json': '{not json' } }).stats()).toBe(false);
  });

  it('update: waiting when the look found upstream ahead; not waiting when level; unknown before a look', async () => {
    expect((await stats({ updatePending: () => ({ behind: 3, to: `1a2b3c4d${'e'.repeat(32)}` }) }).stats()).update).toEqual({ waiting: true, behind: 3, to: '1a2b3c4d' });
    expect((await stats({ updatePending: () => ({ behind: 0, to: 'x' }) }).stats()).update).toEqual({ waiting: false });
    expect('update' in await stats().stats()).toBe(false);
  });
});
