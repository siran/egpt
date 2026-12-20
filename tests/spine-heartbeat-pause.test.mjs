// spine-heartbeat-pause.test.mjs — the heartbeat loader for the operator's app (API v0.7, src/spine/heartbeat-loader.mjs):
// beats() lists every beat (kind, schedule, next fire, last result); pause() is kept in state/heartbeats-paused.json, so it
// survives a re-created loader, and the scheduler skips a paused beat, its yaml untouched; runNow() fires one once.
import { describe, it, expect } from 'vitest';
import { join, dirname, basename } from 'node:path';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver, readHeartbeatFiles } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';

const T = Date.UTC(2026, 11, 2, 10, 0);
const PAUSED = join('/home', 'state', 'heartbeats-paused.json');
const READONLY = join('/home', 'heartbeats.readonly.yaml');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function memIo() {
  const files = new Map();
  return {
    files,
    writeFile: async (p, c) => { files.set(p, String(c)); },
    mkdir: async () => {},
    readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }); return files.get(p); },
  };
}
function fakeChild() {
  const on = {};
  return { stdout: { setEncoding() {}, on() {} }, on(ev, cb) { on[ev] = cb; return this; }, exit: (code) => on.exit?.(code, null) };
}

const NODE = { cleanup: { frequency: '5m', command: 'node cleanup.js' } };
const ROOM = {
  saludo: { daily: '11:00', time_zone: 'UTC', command: 'echo hola' },
  dj: { frequency: '30m', agent: 'pi', prompt: 'Pon tres temas.', silent: true },
  web: { when: '2026-12-02T12:00', agent: 'pi', prompt: 'Mira la web.', browser: true },
};

// A loader over a real resolver and the real cadence registry, on `io` (shared across "restarts").
async function start({ io = memIo(), clock = { t: T } } = {}) {
  const logs = [], spawned = [], turns = [];
  const resolver = createConfigResolver({
    getConfig: () => ({ default_time_zone: 'UTC', agents: { pi: {} }, heartbeats: NODE }),
    listEntityDirs: async () => [{ dir: '/home/rooms/dj', ns: 'room/dj' }],
    readEntityConfig: async () => ({ heartbeats: ROOM }),
    egptHome: '/home', io: { writeFile: async () => {}, mkdir: async () => {} },
  });
  const loader = createHeartbeatLoader({
    resolver, aliveMs: 60_000, aliveCommand: 'echo beat > state/alive.txt', egptHome: '/home', procCwd: '/co', platform: 'linux',
    spawn: (cmd) => { const child = fakeChild(); spawned.push({ cmd, child }); return child; },
    dispatchTurn: async (t) => { turns.push(t); return { text: 'listo' }; },
    dispatchPost: async () => {},
    now: () => clock.t, io, onLog: (m) => logs.push(m),
  });
  const registry = loader.wrapRegistry(createHeartbeats());
  await loader.collect();
  await loader.activate({ stats: () => ({}) });
  const beat = (name) => loader.beats().find((b) => b.name === name);
  const tick = async () => { registry.runDue(clock.t); await flush(); };
  return { loader, registry, io, clock, logs, spawned, turns, beat, tick };
}

describe('beats(): every heartbeat the node runs', () => {
  it('node and room beats: kind, schedule, next fire, silent; no last run yet', async () => {
    const h = await start();
    expect(h.loader.beats().map((b) => [b.name, b.ns, b.being, b.kind, b.schedule, b.silent, b.paused])).toEqual([
      ['cleanup', null, null, 'structural', 'every 5m', false, false],
      ['alive', null, null, 'structural', 'every 60s', false, false],
      ['saludo', 'room/dj', null, 'structural', 'daily at 11:00 UTC', false, false],
      ['dj', 'room/dj', 'pi', 'ai', 'every 30m', true, false],
      ['web', 'room/dj', 'pi', 'browser', 'once at 2026-12-02T12:00', false, false],
    ]);
    expect(h.beat('cleanup')).toMatchObject({ id: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/), next_ts: T, last: null, running: false });
    expect(h.beat('saludo').next_ts).toBe(Date.UTC(2026, 11, 2, 11, 0));
    expect(h.beat('web').next_ts).toBe(Date.UTC(2026, 11, 2, 12, 0));
    expect(new Set(h.loader.beats().map((b) => b.id)).size).toBe(5);
  });

  it('after a run: its last result (when, ok, how long, what it said) and the next fire one cadence on', async () => {
    const h = await start();
    await h.tick();
    expect(h.beat('cleanup')).toMatchObject({ running: true, last: null, next_ts: T + 5 * 60_000 });
    h.clock.t += 2500;
    h.spawned.find((s) => s.cmd === 'node cleanup.js').child.exit(3);
    expect(h.beat('cleanup')).toMatchObject({ running: false, last: { ts: T, ok: false, ms: 2500, summary: 'exited 3' } });
    expect(h.beat('dj').last).toEqual({ ts: T, ok: true, ms: 0, summary: 'listo' });
  });
});

describe('pause', () => {
  it('kept in state/heartbeats-paused.json and the readonly view; the scheduler skips the beat; its yaml is not touched; resume fires it again', async () => {
    const h = await start();
    const id = h.beat('cleanup').id;
    const paused = await h.loader.pause(id, true, 'pixel');
    expect(paused).toMatchObject({ name: 'cleanup', paused: true, next_ts: null });
    expect(JSON.parse(h.io.files.get(PAUSED))).toEqual({ cleanup: { at: new Date(T).toISOString(), by: 'pixel' } });
    expect(h.io.files.get(READONLY)).toMatch(/name: cleanup[\s\S]*?paused: since 2026-12-02T10:00:00\.000Z by pixel \(state\/heartbeats-paused\.json\)/);
    expect(h.logs).toContain('cleanup: paused by pixel');
    await h.tick();
    expect(h.spawned.map((s) => s.cmd)).not.toContain('node cleanup.js');
    expect(h.spawned.map((s) => s.cmd)).toContain('echo beat > state/alive.txt');
    expect(await h.loader.pause(id, false, 'pixel')).toMatchObject({ paused: false });
    expect(JSON.parse(h.io.files.get(PAUSED))).toEqual({});
    h.clock.t += 5 * 60_000;
    await h.tick();
    expect(h.spawned.map((s) => s.cmd)).toContain('node cleanup.js');
  });

  it('survives a re-created loader (a restart): still paused, still skipped', async () => {
    const first = await start();
    await first.loader.pause(first.beat('cleanup').id, true);
    await first.loader.pause(first.beat('dj').id, true);
    const again = await start({ io: first.io });
    expect(again.loader.beats().filter((b) => b.paused).map((b) => b.name)).toEqual(['cleanup', 'dj']);
    await again.tick();
    expect(again.spawned.map((s) => s.cmd)).toEqual(['echo beat > state/alive.txt']);
    expect(again.turns).toEqual([]);
  });

  it('a paused daily or one-shot is skipped in its window and not recorded as fired: resumed in time, it fires', async () => {
    const clock = { t: Date.UTC(2026, 11, 2, 11, 0, 30) };
    const h = await start({ clock });
    await h.loader.pause(h.beat('saludo').id, true);
    await h.tick();
    expect(h.spawned.map((s) => s.cmd)).not.toContain('echo hola');
    expect(h.io.files.has(join('/home', 'state', 'heartbeats-daily.json'))).toBe(false);
    await h.loader.pause(h.beat('saludo').id, false);
    await h.tick();
    expect(h.spawned.map((s) => s.cmd)).toContain('echo hola');
  });

  it('alive is the deadman: never paused', async () => {
    const h = await start();
    await expect(h.loader.pause(h.beat('alive').id, true)).rejects.toMatchObject({ refused: true, message: expect.stringMatching(/deadman/) });
    expect(h.beat('alive').paused).toBe(false);
    expect(h.io.files.has(PAUSED)).toBe(false);
  });

  it('an unknown id: null', async () => {
    const h = await start();
    expect(await h.loader.pause('nope', true)).toBeNull();
    expect(h.loader.runNow('nope')).toBeNull();
  });
});

describe('run now', () => {
  it('fires the beat once, paused or not, with its fire line; refused while that run is still going', async () => {
    const h = await start();
    const id = h.beat('cleanup').id;
    await h.loader.pause(id, true);
    expect(h.loader.runNow(id, 'pixel')).toMatchObject({ name: 'cleanup', running: true, paused: true });
    expect(h.spawned.map((s) => s.cmd)).toEqual(['node cleanup.js']);
    expect(h.logs).toEqual(expect.arrayContaining(['cleanup: run now by pixel', 'cleanup: fire command — node cleanup.js']));
    expect(() => h.loader.runNow(id)).toThrow(expect.objectContaining({ refused: true }));
    h.spawned[0].child.exit(0);
    expect(h.beat('cleanup')).toMatchObject({ running: false, last: { ok: true, summary: '' } });
    h.loader.runNow(id);
    expect(h.spawned).toHaveLength(2);
  });

  it('a turn beat runs its turn once', async () => {
    const h = await start();
    h.loader.runNow(h.beat('dj').id);
    await flush();
    expect(h.turns).toEqual([expect.objectContaining({ being: 'pi', ns: 'room/dj', prompt: 'Pon tres temas.', silent: true })]);
  });
});

// Beats that are files of their own: <room>/heartbeats/<name>.yaml, on an in-memory disk the resolver's walk reads too.
describe('edit, delete, create: a beat\'s own heartbeats/<name>.yaml', () => {
  const DIR = '/home/rooms/dj', FOLDER = join(DIR, 'heartbeats');
  const GOOD = 'frequency: 30m\nagent: pi\nprompt: Pon tres temas.\n';
  async function startFiles(files = { 'dj.yaml': GOOD }) {
    const io = memIo();
    for (const [n, c] of Object.entries(files)) io.files.set(join(FOLDER, n), c);
    const under = (d) => [...io.files.keys()].filter((k) => dirname(k) === d).map((k) => basename(k));   // separator-agnostic: join() gives '\\' on Windows
    io.readdir = async (d) => { const l = under(d); if (!l.length) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return l; };
    io.rename = async (a, b) => { io.files.set(b, io.files.get(a)); io.files.delete(a); };
    io.unlink = async (a) => { io.files.delete(a); };
    const logs = [], spawned = [];
    const resolver = createConfigResolver({
      getConfig: () => ({ default_time_zone: 'UTC', agents: { pi: {} }, heartbeats: NODE }),
      listEntityDirs: async () => [{ dir: DIR, ns: 'room/dj' }],
      readEntityBeats: (dir, o) => readHeartbeatFiles(dir, { ...o, io }),
      egptHome: '/home', io: { writeFile: async () => {}, mkdir: async () => {} },
    });
    const loader = createHeartbeatLoader({
      resolver, aliveMs: 60_000, aliveCommand: 'echo beat', egptHome: '/home', procCwd: '/co', platform: 'linux',
      spawn: (cmd) => { const child = fakeChild(); spawned.push(cmd); return child; },
      dispatchTurn: async () => ({ text: 'ok' }), dispatchPost: async () => {},
      now: () => T, io, onLog: (m) => logs.push(m),
    });
    loader.wrapRegistry(createHeartbeats());
    await loader.collect();
    await loader.activate({ stats: () => ({}) });
    return { loader, io, logs, beat: (n) => loader.beats().find((b) => b.name === n) };
  }

  it('beats() says which beats are files: only those are editable; a config-declared one says where it is declared', async () => {
    const h = await startFiles();
    expect(h.beat('dj')).toMatchObject({ editable: true });
    expect(h.beat('dj').read_only).toBeUndefined();
    expect(h.beat('cleanup')).toMatchObject({ editable: false, read_only: expect.stringMatching(/config\/config\.yaml/) });
    const err = await h.loader.save(h.beat('cleanup').id, GOOD).catch((e) => e);
    expect(err).toMatchObject({ refused: true });
    await expect(h.loader.remove(h.beat('alive').id)).rejects.toMatchObject({ refused: true });
  });

  it('source() gives the text; save() writes it, the loader takes it without a restart, pause is untouched', async () => {
    const h = await startFiles();
    const id = h.beat('dj').id;
    expect(await h.loader.source(id)).toEqual({ yaml: GOOD });
    await h.loader.pause(id, true);
    const next = await h.loader.save(id, 'frequency: 10m\nagent: pi\nprompt: Otra.\n', 'pixel');
    expect(next).toMatchObject({ name: 'dj', schedule: 'every 10m', paused: true });
    expect(h.io.files.get(join(FOLDER, 'dj.yaml'))).toMatch(/Otra/);
    expect(h.logs).toContain('room/dj:dj: edited by pixel');
  });

  it('save() of a text the loader does not accept: refused with the loader\'s own reason, the file and the beat as they were', async () => {
    const h = await startFiles();
    const id = h.beat('dj').id;
    const err = await h.loader.save(id, 'frequency: 10m\ndaily: "09:00"\nagent: pi\nprompt: x\n').catch((e) => e);
    expect(err).toMatchObject({ refused: true, message: expect.stringMatching(/^not accepted: room\/dj:dj/) });
    expect(h.io.files.get(join(FOLDER, 'dj.yaml'))).toBe(GOOD);
    expect(h.beat('dj')).toMatchObject({ schedule: 'every 30m' });
    expect(await h.loader.save('nope', GOOD)).toBeNull();
  });

  it('remove() moves the file to heartbeats/.deleted/ (never destroyed), the beat is gone and its pause row too', async () => {
    const h = await startFiles();
    const id = h.beat('dj').id;
    await h.loader.pause(id, true);
    expect(await h.loader.remove(id, 'pixel')).toEqual({ id, deleted: true });
    expect(h.beat('dj')).toBeUndefined();
    expect(h.io.files.has(join(FOLDER, 'dj.yaml'))).toBe(false);
    const kept = [...h.io.files.keys()].filter((k) => k.startsWith(join(FOLDER, '.deleted', 'dj.')));
    expect(kept).toEqual([join(FOLDER, '.deleted', 'dj.2026-12-02T10-00-00-000Z.yaml')]);
    expect(h.io.files.get(kept[0])).toBe(GOOD);
    expect(JSON.parse(h.io.files.get(PAUSED))).toEqual({});
  });

  it('create() writes the file in that conversation, PAUSED before it can fire, and returns the beat', async () => {
    const h = await startFiles();
    const made = await h.loader.create({ ns: 'room/dj', name: 'resumen', yaml: 'daily: "09:00"\nagent: pi\nprompt: Resume.\n' }, 'pixel');
    expect(made).toMatchObject({ name: 'resumen', ns: 'room/dj', paused: true, editable: true, schedule: 'daily at 09:00 UTC' });
    expect(h.io.files.get(join(FOLDER, 'resumen.yaml'))).toMatch(/Resume/);
    expect(Object.keys(JSON.parse(h.io.files.get(PAUSED)))).toEqual(['room/dj:resumen']);
    expect(await h.loader.create({ ns: 'room/none', name: 'x', yaml: GOOD })).toBeNull();
    for (const [name, yaml] of [['dj', GOOD], ['bad name', GOOD], ['nuevo', 'frequency: nonsense\nagent: pi\nprompt: x\n']]) {
      await expect(h.loader.create({ ns: 'room/dj', name, yaml })).rejects.toMatchObject({ refused: true });
    }
    expect(h.io.files.has(join(FOLDER, 'nuevo.yaml'))).toBe(false);
    expect(Object.keys(JSON.parse(h.io.files.get(PAUSED)))).toEqual(['room/dj:resumen']);
  });

  it('suggestions(): the shipped templates, each one a beat the loader accepts once HANDLE is replaced; and the conversations', async () => {
    const h = await startFiles();
    const { templates, namespaces } = await h.loader.suggestions();
    expect(namespaces).toEqual(['room/dj']);
    expect(templates.map((t) => t.key)).toEqual(['daily-summary', 'check-inbox']);
    await expect(h.loader.create({ ns: 'room/dj', name: 'x', yaml: templates[0].yaml })).rejects.toMatchObject({ refused: true });
    for (const t of templates) expect(await h.loader.create({ ns: 'room/dj', name: t.key, yaml: t.yaml.replace('HANDLE', 'pi') })).toMatchObject({ paused: true });
  });
});
