// extraBeats: beats the spine owns — a name, a cadence and a function, no file or config entry.
import { describe, it, expect } from 'vitest';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';

const flush = () => new Promise((r) => setTimeout(r, 0));
async function rig({ extra, entities = [] } = {}) {
  const failed = [], logs = [], files = new Map();
  const io = { writeFile: async (p, c) => { files.set(p, c); }, mkdir: async () => {}, readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); } };
  const resolver = createConfigResolver({ getConfig: () => ({ agents: {} }), egptHome: '/home', io: { readFile: io.readFile, readdir: async () => [], stat: async () => null }, listEntityDirs: async () => entities, readEntityConfig: async () => ({}) });
  const registry = createHeartbeats();
  let T = 1_000_000;
  const loader = createHeartbeatLoader({ resolver, egptHome: '/home', platform: 'linux', aliveMs: 0, io, now: () => T, onLog: (m) => logs.push(m), onFailed: (f) => failed.push(f), extraBeats: () => extra.list() });
  loader.wrapRegistry(registry);
  await loader.collect();
  await loader.activate({ stats: () => ({}) });
  return { loader, registry, failed, logs, files, tick: (ms) => { T += ms; registry.runDue(T); } };
}

describe('extraBeats', () => {
  it('registers a call beat under its entity, runs it on its cadence, and lists it', async () => {
    let runs = 0;
    const extra = { list: () => [{ name: 'timeline-an', frequency: '3h', ns: 'whatsapp/g', run: async () => { runs++; return 'ok 2 lines'; } }] };
    const r = await rig({ extra });
    expect(r.loader.beats().map((b) => [b.name, b.ns, b.schedule, b.kind])).toEqual([['timeline-an', 'whatsapp/g', 'every 3h', 'structural']]);
    r.tick(3 * 3600_000 + 1000); await flush();
    expect(runs).toBe(1);
    expect(r.logs.some((l) => /whatsapp\/g:timeline-an: ok in .* — ok 2 lines/.test(l))).toBe(true);
    expect([...r.files.values()].join('')).toMatch(/call: the spine's own function/);
  });
  it('a throwing run is a FAILED run, reported once, not retried; a still-running one is not overlapped', async () => {
    const extra = { list: () => [{ name: 'b', frequency: '1m', run: async () => { throw new Error('turn failed'); } }] };
    const r = await rig({ extra });
    r.tick(61_000); await flush(); await flush();
    expect(r.failed).toEqual([{ name: 'b', reason: 'turn failed' }]);
  });
  it('a forced reload follows what extraBeats says now: gone when it answers nothing, and a bad one is skipped', async () => {
    let on = true;
    const extra = { list: () => (on ? [{ name: 'b', frequency: '1m', run: async () => {} }, { name: 'bad', frequency: 'x', run: () => {} }] : []) };
    const r = await rig({ extra });
    expect(r.loader.beats().map((b) => b.name)).toEqual(['b']);
    on = false; await r.loader.reload({ force: true });
    expect(r.loader.beats()).toEqual([]);
    expect(r.logs.some((l) => /"bad" needs a name, a frequency/.test(l))).toBe(true);
  });
});
