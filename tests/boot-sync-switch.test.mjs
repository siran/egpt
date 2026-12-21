// boot-sync-switch.test.mjs — boot sets the room-file mode once (operator 2026-12-13, 2026-12-16): the names are ALWAYS on,
// independent of `sync` (which only starts Syncthing); a node_name that is not URL-like is cleaned, never fatal; sync.nodes
// entries that clean to one name keep the legacy names for the boot; sync asked for with a name that could collide stays off,
// logs why and tells the admin chat. The room files are reconciled to the mode before any room I/O.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const _PRIVATE_HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-boot-sync-switch-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join, basename } from 'node:path';

// importing the whole spine graph is 5-20s of transform on this box, alone; the suite's 20s hook cap is not a bound on it
vi.setConfig({ hookTimeout: 120000 });

let boot, emptyState, ensureContact, getContact, Room;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 13, 12) });   // pinned: messages 30 min back must not cross midnight
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, ensureContact, getContact } = await import('../src/conversations-state.mjs'));
  ({ Room } = await import('../src/room-core.mjs'));
});
afterAll(async () => {
  vi.useRealTimers();
  const { setRoomNode } = await import('../src/room-core.mjs');
  setRoomNode(null);   // boot() sets the module-global room node
  delete process.env.EGPT_HOME;
  try { await fs.rm(_PRIVATE_HOME, { recursive: true, force: true }); } catch {}
});

const CHAT = '!grupo:beeper.com';
const MIN = 60_000;
const CONFIG = (extra = {}) => () => ({
  node_name: 'kg',
  user_name: 'John',
  admin_channel: '!admin:beeper.com',
  beeper: { use: 'main', main: { account: 'you@example.com', token: 'TOK' } },
  agents: { egpt: { name: 'egpt', configuration: 'egpt', handles: ['e', 'egpt'], default: true } },
  ...extra,
});

function memIo() {
  const files = new Map();
  const dirs = new Set();
  const calls = [];
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  const seen = (fn) => (...a) => { calls.push(a[0]); return fn(...a); };
  return {
    files, calls,
    appendFile: seen(async (path, data) => files.set(path, `${files.get(path) ?? ''}${data}`)),
    writeFile: seen(async (path, data) => files.set(path, String(data))),
    readFile: seen(async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); }),
    mkdir: seen(async (path) => { dirs.add(path); }),
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: seen(async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1))),
    rename: seen(async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); }),
  };
}

function fakeTransport() {
  const built = [], sent = [];
  const start = async (opts) => {
    const spy = { opts, onIncoming: opts.onIncoming, streams: [] };
    built.push(spy);
    return {
      async send(text, o) { sent.push({ chatId: o?.chatId, text: String(text) }); return { ok: true }; },
      async resolveChatId(id) { return id; },
      startStreamMessage(init, o) {
        const h = { init, finals: [], chatId: o?.chatId, update() {}, async finish(t) { this.finals.push(t); } };
        spy.streams.push(h); return h;
      },
      isAlive: () => true, stop() {},
    };
  };
  return { start, built, sent };
}

const contextOf = (prompt) => (prompt.includes('ACCUMULATED CONTEXT') ? prompt.split('do not answer it.\n')[1].split('\n\n') : []);

// Boots, asks the being twice in an accum chat whose folder also holds another node's transcript, and returns what it saw.
async function bootAndTalk(config, extra = {}) {
  const { start, built, sent } = fakeTransport();
  const io = memIo();
  const prompts = [], lines = [], reconciled = [];
  const ens = ensureContact(emptyState(), 'whatsapp', CHAT, { pushedName: 'Grupo', slugHint: 'grupo' });
  ens.state.contacts.whatsapp[CHAT].agents = { egpt: { mode: 'accum' } };
  let convState = ens.state;
  const dir = () => Room.forChat('whatsapp', getContact(convState, 'whatsapp', CHAT).slug).baseDir();
  io.files.set(join(dir(), 'transcript.nu.md'), '---\nname: Grupo\n---\n\nLola@[Grupo].wa (09:00) #n1: del otro nodo\n\n');
  const app = await boot({
    readConfig: config, startBridge: start,
    makeSession: (opts) => ({ opts, sessionId: 'sess-1', async turn(m, onUpdate) { prompts.push(m); onUpdate?.('listo'); return { text: 'listo', sessionId: this.sessionId }; }, close() {} }),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState, writeState: async (s) => { convState = s; },
    reconcileRooms: (args) => reconciled.push({ ...args, ioCallsBefore: io.calls.length, transcript: Room.forChat('whatsapp', 'x').transcriptPath }),
    io, ingest: false, tickMs: 0, log: { line: (l) => lines.push(l) }, ...extra,
  });
  const spy = built[0];
  let n = 0;
  const said = (who, text, ts) => spy.onIncoming(text, { chatId: CHAT, chatName: 'Grupo', network: 'whatsapp', userId: who, senderName: who, authorized: true, msgKey: `k${++n}`, ts });
  const t0 = Date.now();
  await said('Lola', 'uno', t0 - 30 * MIN);
  await said('Lola', '@e resume', t0 - 20 * MIN);
  await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 5000 });
  const live = Room.forChat('whatsapp', getContact(convState, 'whatsapp', CHAT).slug).transcriptPath;
  await vi.waitFor(() => expect(io.files.get(live) ?? '').toContain('listo'), { timeout: 5000 });
  await said('Lola', 'dos', Date.now());
  await said('Lola', '@e otra', Date.now());
  await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 5000 });
  app.stop();
  return { prompts, lines, reconciled, sent, live: basename(live), files: [...io.files.keys()].map((p) => basename(p)) };
}

describe('boot — the sync switch', () => {
  it('no sync key: names ON by default (independent of Syncthing): transcript.<node>.md reconciled before any room I/O; the accum window reads only its own', async () => {
    const r = await bootAndTalk(CONFIG());
    expect(r.live).toBe('transcript.kg.md');
    expect(r.reconciled).toEqual([expect.objectContaining({ node: 'kg', sync: true, ioCallsBefore: 0 })]);
    expect(r.reconciled[0].transcript).toMatch(/[\\/]transcript\.kg\.md$/);
    expect(r.prompts.join('\n')).not.toContain('del otro nodo');
    expect(contextOf(r.prompts[0]).map((b) => b.replace(/^.*?: /, ''))).toEqual(['uno']);
    expect(contextOf(r.prompts[1]).map((b) => b.replace(/^.*?: /, ''))).toEqual(['dos']);   // since its last reply in transcript.kg.md
    expect(r.lines.some((l) => l.includes('[sync]'))).toBe(false);
    expect(r.sent.some((s) => s.text.includes('sync stays off'))).toBe(false);
  });

  it('sync on: transcript.<node>.md, reconciled on; another node\'s file in the folder is not read', async () => {
    const r = await bootAndTalk(CONFIG({ sync: { enabled: true, nodes: { kg: null, nu: null } } }));
    expect(r.live).toBe('transcript.kg.md');
    expect(r.reconciled).toEqual([expect.objectContaining({ node: 'kg', sync: true, ioCallsBefore: 0 })]);
    expect([...r.reconciled[0].known].sort()).toEqual(['kg', 'nu']);
    expect(r.reconciled[0].transcript).toMatch(/[\\/]transcript\.kg\.md$/);
    expect(r.prompts.join('\n')).not.toContain('del otro nodo');
    expect(contextOf(r.prompts[0]).map((b) => b.replace(/^.*?: /, ''))).toEqual(['uno']);
    expect(contextOf(r.prompts[1]).map((b) => b.replace(/^.*?: /, ''))).toEqual(['dos']);   // since its last reply in transcript.kg.md
  });

  it('sync on under node_name "leo-mac": transcript.leo-mac.md; the accum window reads it', async () => {
    const r = await bootAndTalk(CONFIG({ node_name: 'leo-mac', sync: { enabled: true, nodes: { 'leo-mac': null, nu: null } } }));
    expect(r.live).toBe('transcript.leo-mac.md');
    expect(r.reconciled).toEqual([expect.objectContaining({ node: 'leo-mac', sync: true, ioCallsBefore: 0 })]);
    expect([...r.reconciled[0].known].sort()).toEqual(['leo-mac', 'nu']);
    expect(r.prompts.join('\n')).not.toContain('del otro nodo');
    expect(contextOf(r.prompts[0]).map((b) => b.replace(/^.*?: /, ''))).toEqual(['uno']);
    expect(contextOf(r.prompts[1]).map((b) => b.replace(/^.*?: /, ''))).toEqual(['dos']);
  });

  it('sync asked for, node_name not in sync.nodes: Syncthing stays off (logs why, says it in the admin chat) but the names stay on', async () => {
    const r = await bootAndTalk(CONFIG({ sync: { enabled: true, nodes: { nu: null } } }));
    expect(r.live).toBe('transcript.kg.md');
    expect(r.reconciled).toEqual([expect.objectContaining({ sync: true })]);
    expect(r.lines).toContain('[sync] stays off: node_name "kg" is not in sync.nodes');
    await vi.waitFor(() => expect(r.sent).toContainEqual({ chatId: '!admin:beeper.com', text: expect.stringContaining('kg · sync stays off: node_name "kg" is not in sync.nodes') }));
  });

  // PR #166 had "a node_name that is not URL-like refuses the config (boot throws)" for 7 bad names; replaced (operator 2026-12-16):
  // an invalid node_name is cleaned, never fatal.
  it('a node_name that is not URL-like is CLEANED, never refused: boot logs one line and names the files with the cleaned name', async () => {
    const cases = [['kg.1', 'kg-1'], ['Leo Mac', 'leo-mac'], ['KG', 'kg'], ['kg_1', 'kg-1'], ['-kg', 'kg'], ['kg--1', 'kg-1'], ['a'.repeat(33), 'a'.repeat(32)], ['--', 'node']];
    for (const [node_name, clean] of cases) {
      const r = await bootAndTalk(CONFIG({ node_name }));
      expect(r.live).toBe(`transcript.${clean}.md`);
      expect(r.reconciled).toEqual([expect.objectContaining({ node: clean, sync: true })]);
      expect(r.lines.filter((l) => l.includes('is not URL-like'))).toEqual([`[room-files] node_name "${node_name}" is not URL-like; using "${clean}"`]);
    }
  });

  it('an already URL-like node_name logs no cleaning line', async () => {
    const r = await bootAndTalk(CONFIG());
    expect(r.lines.some((l) => l.includes('is not URL-like'))).toBe(false);
  });

  it('sync on under node_name "Leo Mac" and sync.nodes "Leo Mac": cleaned in files and Syncthing (node, nodes, addresses), sync on', async () => {
    const made = [];
    const r = await bootAndTalk(CONFIG({ node_name: 'Leo Mac', sync: { enabled: true, chats: ['all'], nodes: { 'Leo Mac': null, Nu: null }, addresses: { Nu: 'tcp://nu:22000' } } }), {
      createSyncthing: (o) => { made.push(o); return { start: async () => {}, stop() {} }; },
    });
    expect(r.live).toBe('transcript.leo-mac.md');
    expect(r.lines.some((l) => l.startsWith('[sync] stays off'))).toBe(false);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ node: 'leo-mac', nodes: { 'leo-mac': null, nu: null }, addresses: { nu: 'tcp://nu:22000' } });
  });

  it('two sync.nodes entries that clean to one name ("EDW" and "edw"; "Leo Mac" and "Leo-Mac"): no crash, LEGACY names for this boot, logged; Syncthing off', async () => {
    for (const [node_name, nodes] of [['kg', { kg: null, EDW: null, edw: null }], ['Leo Mac', { 'Leo Mac': null, 'Leo-Mac': null }]]) {
      const r = await bootAndTalk(CONFIG({ node_name, sync: { enabled: true, nodes } }));
      expect(r.live).toBe('transcript.md');
      expect(r.reconciled).toEqual([expect.objectContaining({ sync: false })]);
      expect(r.lines.some((l) => /^\[room-files\] names stay legacy: sync\.nodes ".+" and ".+" are the same node name once cleaned/.test(l))).toBe(true);
      expect(r.lines.some((l) => l.startsWith('[sync] stays off: sync.nodes'))).toBe(true);
    }
  });

  it('a LEGACY node upgrading through boot: transcript.md, the plain config card and media index are renamed once; a second boot changes nothing', async () => {
    const { reconcileRoomFiles } = await import('../src/room-files-reconcile.mjs');
    const dir = join(_PRIVATE_HOME, 'conversations', 'whatsapp', 'legacy-room');
    await fs.mkdir(join(dir, 'directives'), { recursive: true });
    await fs.writeFile(join(dir, 'transcript.md'), '---\nname: Legacy\n---\n\nLola@[Legacy].wa (09:00) #a1: hola\n\n');
    await fs.writeFile(join(dir, 'directives', 'config.readonly.yaml'), 'x: 1\n');
    const ls = async () => (await fs.readdir(dir)).sort();
    const bootOnce = async () => {
      const lines = [];
      const { start } = fakeTransport();
      const app = await boot({ readConfig: CONFIG(), startBridge: start, makeSession: () => ({ close() {} }), probeEndpoint: async () => ({ ok: false, status: 0 }), loadState: async () => emptyState(), writeState: async () => {}, reconcileRooms: reconcileRoomFiles, io: memIo(), ingest: false, tickMs: 0, log: { line: (l) => lines.push(l) } });
      app.stop();
      return lines;
    };
    const first = await bootOnce();
    expect(await ls()).toContain('transcript.kg.md');
    expect(await ls()).not.toContain('transcript.md');
    expect(await fs.readFile(join(dir, 'transcript.kg.md'), 'utf8')).toContain('#a1: hola');
    expect(await fs.readdir(join(dir, 'directives'))).toEqual(['config.readonly.kg.yaml']);
    expect(first.some((l) => l.includes('not reconciled'))).toBe(false);
    expect(JSON.parse(await fs.readFile(join(_PRIVATE_HOME, 'state', 'room-files-mode.json'), 'utf8')).mode).toBe('sync');
    const before = await ls();
    const second = await bootOnce();
    expect(await ls()).toEqual(before);
    expect(await fs.readdir(join(dir, 'directives'))).toEqual(['config.readonly.kg.yaml']);
    expect(second.some((l) => l.includes('not reconciled') || l.includes('left as they are'))).toBe(false);   // idempotent: nothing to move, nothing left over
  });

  it('a hot reload with an invalid node_name is not refused: assertConfig (what applyConfig runs) accepts it', async () => {
    const { assertConfig } = await import('../src/spine/boot.mjs');
    const ok = CONFIG()();
    for (const node_name of ['Leo Mac', 'kg.1', '--', 'a'.repeat(40)]) expect(() => assertConfig({ ...ok, node_name, echo: false })).not.toThrow();
    expect(() => assertConfig({ ...ok, node_name: '   ', echo: false })).toThrow(/no node_name/);   // empty stays fatal: nothing to clean
  });
});

// config sync's Syncthing (src/tools/syncthing.mjs, tested there): made and started only with sync on, stopped with the node.
describe('boot — Syncthing follows the sync switch', () => {
  const bootWith = async (config) => {
    const made = [], lines = [];
    const createSyncthing = (o) => { const s = { o, started: 0, stopped: 0, start: async () => { s.started++; }, stop: () => { s.stopped++; } }; made.push(s); return s; };
    const app = await boot({
      readConfig: config, startBridge: fakeTransport().start, createSyncthing, reconcileRooms: () => {},
      makeSession: () => ({ sessionId: 's', async turn() { return { text: '', sessionId: 's' }; }, close() {} }),
      probeEndpoint: async () => ({ ok: false, status: 0 }), loadState: async () => emptyState(), writeState: async () => {},
      io: memIo(), ingest: false, tickMs: 0, log: { line: (l) => lines.push(l) },
    });
    return { app, made, lines };
  };

  it('sync on: one Syncthing for the conversations root with sync.nodes, addresses and chats; node.stop() stops it', async () => {
    const sync = { enabled: true, nodes: { kg: null, nu: null }, addresses: { nu: 'tcp://nu.example.org:22000' }, chats: ['whatsapp/eGPT Admin'] };
    const { app, made } = await bootWith(CONFIG({ sync }));
    expect(made).toHaveLength(1);
    expect(made[0].o).toMatchObject({ egptHome: _PRIVATE_HOME, root: join(_PRIVATE_HOME, 'conversations'), node: 'kg', nodes: sync.nodes, addresses: sync.addresses, chats: sync.chats });
    expect(made[0].started).toBe(1);
    app.stop();
    expect(made[0].stopped).toBe(1);
  });

  it('sync on but sync.chats names no chat (none, empty, or only what is not <surface>, <surface>/<folder> or all) and sync.knowledge false: none made, said once; `all` or a surface makes one', async () => {
    for (const chats of [undefined, [], ['a/b/c']]) {
      const { app, made, lines } = await bootWith(CONFIG({ sync: { enabled: true, knowledge: false, notes: false, nodes: { kg: null }, ...(chats ? { chats } : {}) } }));
      expect(made).toEqual([]);
      expect(lines.filter((l) => l.startsWith('[sync] Syncthing'))).toEqual(['[sync] Syncthing not started: sync.chats lists no chat']);
      app.stop();
    }
    for (const chats of ['all', ['whatsapp']]) {
      const { app, made, lines } = await bootWith(CONFIG({ sync: { enabled: true, nodes: { kg: null }, chats } }));
      expect(made).toHaveLength(1);
      expect(made[0].started).toBe(1);
      expect(lines.some((l) => l.includes('sync.chats lists no chat'))).toBe(false);
      app.stop();
    }
  });

  it('sync.knowledge: on by default with sync on (the knowledge root is handed to Syncthing, even with no chat), off with false', async () => {
    const on = await bootWith(CONFIG({ sync: { enabled: true, nodes: { kg: null } } }));
    expect(on.made).toHaveLength(1);
    expect(on.made[0].o.knowledge).toBe(join(_PRIVATE_HOME, 'knowledge'));
    expect(on.lines.some((l) => l.includes('sync.chats lists no chat'))).toBe(false);
    on.app.stop();
    const off = await bootWith(CONFIG({ sync: { enabled: true, knowledge: false, nodes: { kg: null }, chats: 'all' } }));
    expect(off.made[0].o.knowledge).toBeNull();
    off.app.stop();
  });

  it('secrets/ is handed to Syncthing exactly when sync.knowledge is (today\'s switch for sharing secrets); sync off, or knowledge false, never', async () => {
    const on = await bootWith(CONFIG({ sync: { enabled: true, nodes: { kg: null } } }));
    expect(on.made[0].o.secrets).toBe(join(_PRIVATE_HOME, 'secrets'));
    on.app.stop();
    const off = await bootWith(CONFIG({ sync: { enabled: true, knowledge: false, nodes: { kg: null }, chats: 'all' } }));
    expect(off.made[0].o.secrets).toBeNull();
    off.app.stop();
    for (const extra of [{}, { sync: { enabled: false, nodes: { kg: null }, chats: 'all' } }]) {
      const none = await bootWith(CONFIG(extra));
      expect(none.made).toEqual([]);
      none.app.stop();
    }
  });

  it('sync.notes: on by default with sync on (the notes root is handed to Syncthing, even with no chat and no knowledge), off with false', async () => {
    const on = await bootWith(CONFIG({ sync: { enabled: true, knowledge: false, nodes: { kg: null } } }));
    expect(on.made).toHaveLength(1);
    expect(on.made[0].o.notes).toBe(join(_PRIVATE_HOME, 'notes'));
    on.app.stop();
    const off = await bootWith(CONFIG({ sync: { enabled: true, notes: false, nodes: { kg: null }, chats: 'all' } }));
    expect(off.made[0].o.notes).toBeNull();
    off.app.stop();
  });

  it('sync off, or asked for but refused: none made', async () => {
    for (const extra of [{}, { sync: { enabled: false, nodes: { kg: null }, chats: 'all' } }, { sync: { enabled: true, nodes: { nu: null }, chats: 'all' } }]) {
      const { app, made, lines } = await bootWith(CONFIG(extra));
      expect(made).toEqual([]);
      expect(lines.some((l) => l.includes('sync.chats lists no chat'))).toBe(false);
      app.stop();
    }
  });
});

describe('boot — sync limits come from config', () => {
  const run = async (sync) => {
    const syncthing = [], knowledge = [];
    const app = await boot({
      readConfig: CONFIG({ sync }), startBridge: fakeTransport().start, reconcileRooms: () => {},
      createSyncthing: (o) => { syncthing.push(o); return { start: async () => {}, stop() {} }; },
      createKnowledge: (o) => { knowledge.push(o); return { start: async () => {}, stop() {} }; },
      makeSession: () => ({ sessionId: 's', async turn() { return { text: '', sessionId: 's' }; }, close() {} }),
      probeEndpoint: async () => ({ ok: false, status: 0 }), loadState: async () => emptyState(), writeState: async () => {},
      io: memIo(), ingest: false, tickMs: 0, log: { line: () => {} },
    });
    app.stop();
    return { syncthing: syncthing[0], knowledge: knowledge[0] };
  };

  it('absent: nothing is passed, so each module keeps its own default', async () => {
    const { syncthing, knowledge } = await run({ enabled: true, nodes: { kg: null } });
    expect(syncthing).not.toHaveProperty('minDiskFree');
    expect(knowledge).toMatchObject({ intervalMs: undefined, maxFile: undefined });
  });

  it('set: min_disk_free_gb and the knowledge_* limits reach Syncthing and the knowledge mirror, in bytes and ms', async () => {
    const { syncthing, knowledge } = await run({ enabled: true, nodes: { kg: null }, min_disk_free_gb: 20, knowledge_interval_min: 2, knowledge_max_file_mb: 3 });
    expect(syncthing.minDiskFree).toEqual({ value: 20, unit: 'GB' });
    expect(knowledge).toMatchObject({ intervalMs: 120_000, maxFile: 3 * 1024 * 1024 });
  });

  it('content: all unless sync.content says text or transcripts', async () => {
    expect((await run({ enabled: true, nodes: { kg: null } })).syncthing.content).toBe('all');
    expect((await run({ enabled: true, nodes: { kg: null }, content: 'text' })).syncthing.content).toBe('text');
    expect((await run({ enabled: true, nodes: { kg: null }, content: 'transcripts' })).syncthing.content).toBe('transcripts');
  });

  it('a value that is not a positive number is ignored', async () => {
    const { syncthing, knowledge } = await run({ enabled: true, nodes: { kg: null }, min_disk_free_gb: 0, knowledge_interval_min: 'soon', knowledge_max_file_mb: -1 });
    expect(syncthing).not.toHaveProperty('minDiskFree');
    expect(knowledge.intervalMs).toBeUndefined();
    expect(knowledge.maxFile).toBeUndefined();
  });
});

describe('boot — sync.addressed', () => {
  it('off by default; on only with sync and knowledge on', async () => {
    const run = async (sync) => {
      const made = [];
      const app = await boot({
        readConfig: CONFIG({ sync }), startBridge: fakeTransport().start, createSyncthing: (o) => { made.push(o); return { start: async () => {}, stop() {} }; }, reconcileRooms: () => {},
        makeSession: () => ({ sessionId: 's', async turn() { return { text: '', sessionId: 's' }; }, close() {} }),
        probeEndpoint: async () => ({ ok: false, status: 0 }), loadState: async () => emptyState(), writeState: async () => {},
        io: memIo(), ingest: false, tickMs: 0, log: { line: () => {} },
      });
      app.stop();
      return made[0].addressed;
    };
    expect(await run({ enabled: true, nodes: { kg: null } })).toBe(false);
    expect(await run({ enabled: true, addressed: true, nodes: { kg: null } })).toBe(true);
    expect(await run({ enabled: true, addressed: true, knowledge: false, nodes: { kg: null }, chats: 'all' })).toBe(false);
  });
});
