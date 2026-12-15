// A failed beat run is reported once to the operator's log channel (onFailed); an ok run is not.
import { describe, it, expect } from 'vitest';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';

const T2200 = Date.UTC(2026, 11, 15, 3, 0);   // 22:00 EST on 12-14
const flush = () => new Promise((r) => setTimeout(r, 0));

async function run(fail) {
  const failed = [], logs = [];
  const files = new Map();
  const io = {
    writeFile: async (p, c) => { files.set(p, c); }, mkdir: async () => {},
    readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); },
  };
  const resolver = createConfigResolver({
    getConfig: () => ({ agents: { e: {} } }), egptHome: '/home', io: { readFile: io.readFile, readdir: async () => [], stat: async () => null },
    listEntityDirs: async () => [{ dir: '/home/conversations/whatsapp/an', ns: 'whatsapp/an' }],
    readEntityConfig: async () => ({ heartbeats: { dojo: { daily: '22:00', time_zone: 'America/New_York', agent: 'e', prompt: 'check' } } }),
  });
  const registry = createHeartbeats();
  const loader = createHeartbeatLoader({
    resolver, egptHome: '/home', platform: 'linux', aliveMs: 0, io, now: () => T2200, onLog: (m) => logs.push(m),
    onFailed: (f) => failed.push(f),
    dispatchTurn: async () => { if (fail) throw new Error("You've hit your limit\nresets 12:20am"); return { text: 'ok' }; },
  });
  loader.wrapRegistry(registry);
  await loader.collect();
  await loader.activate({ stats: () => ({}) });
  registry.runDue(T2200);
  await flush(); await flush();
  return { failed, logs };
}

describe('failed beat runs are reported', () => {
  it('a failed agent beat reports exactly once, with the first line of the reason', async () => {
    const { failed, logs } = await run(true);
    expect(failed).toEqual([{ name: 'whatsapp/an:dojo', reason: "You've hit your limit\nresets 12:20am" }]);
    expect(logs.filter((l) => /FAILED/.test(l))).toHaveLength(1);
  });
  it('an ok run reports nothing', async () => {
    const { failed, logs } = await run(false);
    expect(failed).toEqual([]);
    expect(logs.some((l) => /ok in/.test(l))).toBe(true);
  });
});
