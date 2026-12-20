// spine-heartbeat-daily-list.test.mjs — `daily:` as a list of times: one beat, several slots a day, each once, in the beat's zone.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';

const at = (h, m = 0, s = 0, day = 2) => Date.UTC(2026, 11, day, h, m, s);
const LEDGER = join('/home', 'state', 'heartbeats-daily.json');
const KEY = 'room/dj:saludo';
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function memIo(seed = {}) {
  const files = new Map(Object.entries(seed));
  return {
    files,
    writeFile: async (p, c) => { files.set(p, String(c)); },
    mkdir: async () => {},
    readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }); return files.get(p); },
  };
}
const fakeChild = () => ({ stdout: { setEncoding() {}, on() {} }, on() { return this; } });

async function start({ daily, zone = 'UTC', io = memIo(), t = at(6) } = {}) {
  const clock = { t }, logs = [], spawned = [];
  const resolver = createConfigResolver({
    getConfig: () => ({ default_time_zone: 'UTC' }),
    listEntityDirs: async () => [{ dir: '/home/rooms/dj', ns: 'room/dj' }],
    readEntityConfig: async () => ({ heartbeats: { saludo: { daily, time_zone: zone, command: 'echo hola' } } }),
    egptHome: '/home', io: { writeFile: async () => {}, mkdir: async () => {} },
  });
  const loader = createHeartbeatLoader({
    resolver, aliveMs: 60_000, aliveCommand: 'echo beat', egptHome: '/home', procCwd: '/co', platform: 'linux',
    spawn: (cmd) => { spawned.push(cmd); return fakeChild(); },
    dispatchTurn: async () => ({ text: '' }), dispatchPost: async () => {},
    now: () => clock.t, io, onLog: (m) => logs.push(m),
  });
  const registry = loader.wrapRegistry(createHeartbeats());
  await loader.collect();
  await loader.activate({ stats: () => ({}) });
  const beat = () => loader.beats().find((b) => b.name === 'saludo');
  const tick = async (ms) => { if (ms != null) clock.t = ms; registry.runDue(clock.t); await flush(); };
  const runs = () => spawned.filter((c) => c === 'echo hola').length;
  const ledger = () => JSON.parse(io.files.get(LEDGER));
  return { loader, io, clock, logs, beat, tick, runs, ledger };
}

const THREE = ['07:00', '10:00', '13:00'];

describe('daily: a list of times', () => {
  it('two slots a day both fire, once each, and again the next day', async () => {
    const h = await start({ daily: ['07:00', '10:00'] });
    await h.tick(at(7)); await h.tick(at(7, 0, 30)); expect(h.runs()).toBe(1);
    await h.tick(at(9, 59)); expect(h.runs()).toBe(1);
    await h.tick(at(10)); await h.tick(at(10, 1)); expect(h.runs()).toBe(2);
    await h.tick(at(7, 0, 0, 3)); expect(h.runs()).toBe(3);
  });

  it('a restart between slots: the slot that ran stays done, the next one still fires', async () => {
    const io = memIo();
    const a = await start({ daily: THREE, io });
    await a.tick(at(7)); expect(a.runs()).toBe(1);
    const b = await start({ daily: THREE, io, t: at(8) });
    await b.tick(at(8)); expect(b.runs()).toBe(0);
    await b.tick(at(10)); expect(b.runs()).toBe(1);
    await b.tick(at(13)); expect(b.runs()).toBe(2);
  });

  it('a restart after several missed slots fires the latest due slot once, never one per slot', async () => {
    const h = await start({ daily: THREE, t: at(13, 1) });   // 07 and 10 were missed; 13 is 1 min ago
    await h.tick(at(13, 1)); await h.tick(at(13, 1, 30));
    expect(h.runs()).toBe(1);
    const stale = await start({ daily: THREE, t: at(15) });   // nothing due inside the grace
    await stale.tick(at(15)); expect(stale.runs()).toBe(0);
  });

  it('a restart just after a run does not repeat it', async () => {
    const io = memIo();
    const a = await start({ daily: THREE, io, t: at(10) });
    await a.tick(at(10)); expect(a.runs()).toBe(1);
    const b = await start({ daily: THREE, io, t: at(10, 0, 40) });
    await b.tick(at(10, 0, 40)); expect(b.runs()).toBe(0);
  });

  it('the ledger names the slot that ran, written before the fire', async () => {
    const h = await start({ daily: THREE });
    await h.tick(at(10));
    expect(h.ledger()).toEqual({ [KEY]: '2026-12-02 10:00' });
  });

  it('an old ledger row (a bare date) counts the whole day as done; a row from yesterday does not', async () => {
    const done = await start({ daily: THREE, io: memIo({ [LEDGER]: JSON.stringify({ [KEY]: '2026-12-02' }) }), t: at(10) });
    await done.tick(at(10)); expect(done.runs()).toBe(0);
    const yesterday = await start({ daily: THREE, io: memIo({ [LEDGER]: JSON.stringify({ [KEY]: '2026-12-01' }) }), t: at(10) });
    await yesterday.tick(at(10)); expect(yesterday.runs()).toBe(1);
  });

  it('a single daily keeps the bare-date ledger row and its text', async () => {
    const h = await start({ daily: '07:00' });
    await h.tick(at(7));
    expect(h.runs()).toBe(1);
    expect(h.ledger()).toEqual({ [KEY]: '2026-12-02' });
    expect(h.beat().schedule).toBe('daily at 07:00 UTC');
    const one = await start({ daily: ['07:00'] });
    await one.tick(at(7)); expect(one.ledger()).toEqual({ [KEY]: '2026-12-02' });
  });

  it('duplicates count once and order does not matter', async () => {
    const h = await start({ daily: ['13:00', '07:00', '7:00', '10:00'] });
    expect(h.beat().schedule).toBe('daily at 07:00, 10:00, 13:00 UTC');
    await h.tick(at(7)); expect(h.runs()).toBe(1);
  });

  it('an empty list or a bad entry is skipped and logged, naming the bad value', async () => {
    for (const [daily, named] of [[[], '[]'], [['07:00', '25:00'], '"25:00"'], [['07:00', 'noon'], '"noon"'], [['07:00', 700], '700'], [['07:00', null], 'null']]) {
      const h = await start({ daily });
      expect(h.beat(), JSON.stringify(daily)).toBeUndefined();
      expect(h.logs.some((l) => l.includes('invalid daily') && l.includes(named)), JSON.stringify(daily)).toBe(true);
    }
  });

  it('next run is the earliest coming slot; the schedule text lists the times and the zone', async () => {
    const h = await start({ daily: THREE, t: at(8) });
    expect(h.beat().schedule).toBe('daily at 07:00, 10:00, 13:00 UTC');
    expect(h.beat().next_ts).toBe(at(10));
    await h.tick(at(13, 30));
    expect(h.beat().next_ts).toBe(at(7, 0, 0, 3));
    const due = await start({ daily: THREE, t: at(10, 0, 30) });   // inside the grace, unfired
    expect(due.beat().next_ts).toBe(at(10));
  });

  it('time zone and DST are per slot: 10:00 and 13:00 in New York on the day the clocks change', async () => {
    const h = await start({ daily: ['10:00', '13:00'], zone: 'America/New_York', t: Date.UTC(2026, 2, 8, 5) });   // 2026-03-08, EST→EDT at 02:00
    await h.tick(Date.UTC(2026, 2, 8, 14)); expect(h.runs()).toBe(1);   // 10:00 EDT = 14:00Z
    await h.tick(Date.UTC(2026, 2, 8, 17)); expect(h.runs()).toBe(2);   // 13:00 EDT = 17:00Z
  });

  it('pause holds every slot of the beat; resumed inside a window it fires, and nothing is recorded meanwhile', async () => {
    const h = await start({ daily: THREE });
    await h.loader.pause(h.beat().id, true);
    await h.tick(at(7)); await h.tick(at(10));
    expect(h.runs()).toBe(0);
    expect(h.io.files.has(LEDGER)).toBe(false);
    expect(h.beat().next_ts).toBe(null);
    await h.loader.pause(h.beat().id, false);
    await h.tick(at(10, 1)); expect(h.runs()).toBe(1);
  });

  it('the readonly view shows the list as written', async () => {
    const h = await start({ daily: THREE });
    expect(h.io.files.get(join('/home', 'heartbeats.readonly.yaml'))).toMatch(/daily:\s*\n?\s*- "?07:00"?/);
  });
});
