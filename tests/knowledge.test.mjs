// tests/knowledge.test.mjs — sync.knowledge (src/spine/knowledge.mjs): each being's handoffs and Claude memory mirrored one way
// into knowledge/<node>/ as node-named copies, and the key modes after sync. Hermetic: temp dirs, no real profile.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createKnowledge, sourcesOf, isKnowledgeFile, fixKeyModes, KNOWLEDGE_IGNORE, knowledgeStignore, REFRESH_SCRIPT } from '../src/spine/knowledge.mjs';
import { emptyState } from '../src/conversations-state.mjs';

const homes = [];
afterEach(() => { while (homes.length) rmSync(homes.pop(), { recursive: true, force: true }); });
const put = (p, text = 'x') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const ls = (p) => (existsSync(p) ? readdirSync(p).sort() : []);

// wren (unboxed, ~/.claude) and E in a chat (boxed, its own store)
function world() {
  const home = mkdtempSync(join(tmpdir(), 'egpt-knowledge-'));
  homes.push(home);
  const rooms = join(home, 'rooms'), claude = join(home, 'claude-projects'), store = join(home, 'jsonl'), root = join(home, 'knowledge');
  const state = emptyState();
  state.contacts.agent = { wren: { slug: 'wren', agents: { wren: { threadId: 'T-WREN' } } } };
  state.contacts.whatsapp = { 'jid-1': { slug: 'Group One', agents: { egpt: { threadId: 'T-E' } } } };
  const roomDir = (surface, slug) => join(rooms, surface, slug);
  put(join(roomDir('agent', 'wren'), 'handoffs', 'wren.261216-2058.handoff.md'), 'handoff A');
  put(join(roomDir('agent', 'wren'), 'handoffs', 'note.txt'), 'not md');
  put(join(roomDir('agent', 'wren'), 'transcripts', 'big.jsonl'), 'session');
  put(join(claude, 'C--Users-user', 'T-WREN.jsonl'), 'session');
  put(join(claude, 'C--Users-user', 'memory', 'MEMORY.md'), '- [a](a.md)');
  put(join(claude, 'C--Users-user', 'memory', 'a.md'), 'fact a');
  put(join(claude, 'C--Users-user', 'memory', 'leak.jsonl'), 'session');
  put(join(store, 'T-E', 'projects', 'C--Users-user--egpt-conversations-whatsapp-Group-One', 'memory', 'MEMORY.md'), '- [b](b.md)');
  put(join(store, 'T-E', 'projects', 'C--Users-user--egpt-conversations-whatsapp-Group-One', 'T-E.jsonl'), 'session');
  put(join(roomDir('agent', 'wren'), '.ssh', 'id_ed25519'), 'PRIVATE');
  put(join(roomDir('agent', 'wren'), '.ssh', 'id_ed25519.pub'), 'public');
  put(join(roomDir('agent', 'wren'), '.credentials', 'site.json'), 'LOGIN');
  put(join(roomDir('agent', 'wren'), 'local', 'cards', 'a.json'), '{}');
  put(join(roomDir('agent', 'wren'), 'local', 'profile', 'huge.bin'), Buffer.alloc(1024 * 1024 + 1));
  put(join(roomDir('agent', 'wren'), 'outbox', 'pending.md'), 'to send');
  const eh = join(home, 'egpt-home');
  put(join(eh, 'config', 'config.yaml'), 'tokens: here');
  put(join(eh, 'config', 'secrets', 'a.password'), 'pw');
  put(join(eh, 'secrets', 'b.token'), 'tok');
  put(join(eh, 'state', 'alive.json'), '{}');
  put(join(eh, 'state', 'syncthing', 'config.xml'), 'device key');
  put(join(eh, 'knowledge', 'nu', 'x.md'), 'peer');
  const k = createKnowledge({ root, node: 'kg', egptHome: eh, loadState: async () => state, storeRoot: store, claudeRoot: claude, roomDir, log: () => {} });
  return { home, rooms, claude, store, root, state, roomDir, k, eh };
}

describe('knowledge: what is found', () => {
  it('each thread resolves to its room, its being, and its Claude project dir by thread id (boxed store first, else ~/.claude)', async () => {
    const w = world();
    const found = await sourcesOf(w.state, { storeRoot: w.store, claudeRoot: w.claude, roomDir: w.roomDir });
    expect(found.map((s) => [s.room, s.being, s.project])).toEqual([
      ['agent/wren', 'wren', join(w.claude, 'C--Users-user')],
      ['whatsapp/Group One', 'egpt', join(w.store, 'T-E', 'projects', 'C--Users-user--egpt-conversations-whatsapp-Group-One')],
    ]);
  });
});

describe('knowledge: the mirror', () => {
  it('publishes handoffs and memory (*.md), and the node-only dirs, node-named, under knowledge/<node>/', async () => {
    const w = world();
    const r = await w.k.pass();
    const mine = join(w.root, 'kg'), wren = join(mine, 'agent', 'wren');
    expect(ls(join(wren, 'handoffs'))).toEqual(['wren.261216-2058.handoff.md']);
    expect(ls(join(wren, 'memory.wren'))).toEqual(['MEMORY.md', 'a.md']);
    expect(ls(wren).filter((n) => n.startsWith('session'))).toEqual([]);
    expect(ls(join(wren, 'ssh'))).toEqual(['id_ed25519', 'id_ed25519.pub']);
    expect(ls(join(wren, 'credentials'))).toEqual(['site.json']);
    expect(ls(join(wren, 'local'))).toEqual(['cards']);
    expect(ls(join(wren, 'outbox'))).toEqual(['pending.md']);
    expect(existsSync(join(wren, 'local', 'profile', 'huge.bin'))).toBe(false);
    expect(ls(join(mine, 'whatsapp', 'Group One', 'memory.egpt'))).toEqual(['MEMORY.md']);
    expect(r.changed).toBeGreaterThan(8);
  });

  it('publishes config/ and state/*.json under <node>/node/ (secrets/ is its own Syncthing folder, never copied here); state/ subfolders stay out (its identity has its own dir), and knowledge/ itself', async () => {
    const w = world();
    await w.k.pass();
    const at = join(w.root, 'kg', 'node');
    expect(ls(at)).toEqual(['config', 'state', 'syncthing']);
    expect(ls(join(at, 'state'))).toEqual(['alive.json']);
    expect(readFileSync(join(at, 'config', 'config.yaml'), 'utf8')).toBe('tokens: here');
    expect(ls(join(at, 'config'))).toEqual(['config.yaml', 'secrets']);
    expect(existsSync(join(at, 'secrets'))).toBe(false);
    expect(ls(join(at, 'state'))).toEqual(['alive.json']);
  });

  it('copies only what changed: a second pass writes nothing, an edit writes one file, a deleted source is removed', async () => {
    const w = world();
    await w.k.pass();
    expect((await w.k.pass()).changed).toBe(0);
    const a = join(w.claude, 'C--Users-user', 'memory', 'a.md');
    writeFileSync(a, 'fact a, changed');
    utimesSync(a, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    expect((await w.k.pass()).changed).toBe(1);
    expect(readFileSync(join(w.root, 'kg', 'agent', 'wren', 'memory.wren', 'a.md'), 'utf8')).toBe('fact a, changed');
    rmSync(a);
    expect((await w.k.pass()).changed).toBe(1);
    expect(ls(join(w.root, 'kg', 'agent', 'wren', 'memory.wren'))).toEqual(['MEMORY.md']);
  });

  it("writes only this node's folder, and leaves another node's files as they are", async () => {
    const w = world();
    put(join(w.root, 'nu', 'agent', 'granan', 'handoffs', 'granan.1.handoff.md'), 'from nu');
    await w.k.pass();
    expect(readFileSync(join(w.root, 'nu', 'agent', 'granan', 'handoffs', 'granan.1.handoff.md'), 'utf8')).toBe('from nu');
    expect(ls(w.root)).toEqual(['kg', 'nu']);
  });

  it('seeds scripts/refresh.x.md into a room with handoffs, never over an existing one', async () => {
    const w = world();
    await w.k.pass();
    const at = join(w.roomDir('agent', 'wren'), 'scripts', REFRESH_SCRIPT);
    expect(readFileSync(at, 'utf8')).toContain('refresh.cursor.json');
    expect(existsSync(join(w.roomDir('whatsapp', 'Group One'), 'scripts', REFRESH_SCRIPT))).toBe(false);
    writeFileSync(at, 'mine');
    await w.k.pass();
    expect(readFileSync(at, 'utf8')).toBe('mine');
  });

  it('runs a pass on start and again after the interval, once; stop() ends it', async () => {
    const w = world();
    const timers = [];
    const k = createKnowledge({ root: w.root, node: 'kg', loadState: async () => w.state, storeRoot: w.store, claudeRoot: w.claude, roomDir: w.roomDir, intervalMs: 123,
      setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimeout: (t) => { timers.splice(timers.indexOf(t), 1); } });
    await k.start();
    expect(existsSync(join(w.root, 'kg', 'agent', 'wren', 'handoffs'))).toBe(true);
    expect(timers.map((t) => t.ms)).toEqual([123]);
    k.stop();
    expect(timers).toEqual([]);
  });
});

describe('knowledge: limits passed in (sync.knowledge_max_file_mb)', () => {
  it('maxFile changes what is copied', async () => {
    const w = world();
    const mk = (o) => createKnowledge({ root: w.root, node: 'kg', loadState: async () => w.state, storeRoot: w.store, claudeRoot: w.claude, roomDir: w.roomDir, ...o });
    const wren = join(w.root, 'kg', 'agent', 'wren');
    await mk({ maxFile: 1 }).pass();
    expect(ls(join(wren, 'handoffs'))).toEqual([]);
    await mk({ maxFile: 2 * 1024 * 1024 }).pass();
    expect(existsSync(join(wren, 'local', 'profile', 'huge.bin'))).toBe(true);
  });
});

describe('knowledge: private keys that arrive from another node', () => {
  it("off Windows, every file in another node's ssh/ dir becomes 0600 and its dirs 0700; this node's own and other dirs are left alone", async () => {
    const w = world();
    put(join(w.root, 'nu', 'agent', 'granan', 'ssh', 'id_ed25519'), 'k');
    put(join(w.root, 'nu', 'agent', 'granan', 'ssh', 'sub', 'k2'), 'k');
    put(join(w.root, 'nu', 'agent', 'granan', 'handoffs', 'h.md'), 'h');
    put(join(w.root, 'kg', 'agent', 'wren', 'ssh', 'id_ed25519'), 'own');
    const calls = [];
    const n = await fixKeyModes(w.root, 'kg', { platform: 'linux', chmod: async (p, m) => { calls.push([p.slice(w.root.length + 1).replace(/\\/g, '/'), m]); } });
    expect(n).toBe(2);
    expect(calls.sort()).toEqual([
      ['nu/agent/granan/ssh/id_ed25519', 0o600], ['nu/agent/granan/ssh/sub', 0o700], ['nu/agent/granan/ssh/sub/k2', 0o600],
    ]);
    expect(await fixKeyModes(w.root, 'kg', { platform: 'win32', chmod: async () => { throw new Error('no'); } })).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('really chmods a synced private key to 0600', async () => {
    const w = world();
    const key = join(w.root, 'nu', 'agent', 'granan', 'ssh', 'id_ed25519');
    put(key, 'k');
    await fixKeyModes(w.root, 'kg');
    expect(statSync(key).mode & 0o777).toBe(0o600);
  });
});

describe('knowledge: the shared .stignore', () => {
  it('ignores only the mirror\'s temp files (everything else syncs, node-named); no negated pattern', () => {
    expect(KNOWLEDGE_IGNORE).toEqual(['.egpt-tmp-*']);
    expect(knowledgeStignore()).toBe('// egpt writes this file; edits are overwritten\n.egpt-tmp-*\n');
  });
  it('isKnowledgeFile admits plain *.md only (handoffs and memory)', () => {
    for (const n of ['a.jsonl', 'a.md.jsonl', 'a.txt', '.egpt-tmp-a.md']) expect(isKnowledgeFile(n), n).toBe(false);
    for (const n of ['MEMORY.md', 'wren.261216-2058.handoff.md']) expect(isKnowledgeFile(n), n).toBe(true);
  });
});

describe('knowledge: no session logs, and the Syncthing identity', () => {
  const syncthing = (w) => join(w.eh, 'state', 'syncthing');
  const xml = '<configuration><gui><user>egpt</user><apikey>SECRETKEY</apikey><password>$2a$HASH</password></gui><options/></configuration>';
  function seedSyncthing(w) {
    const st = syncthing(w);
    for (const f of ['cert.pem', 'key.pem', 'https-key.pem', 'https-cert.pem', 'apikey', 'syncthing.pid']) put(join(st, f), f);
    put(join(st, 'config.xml'), xml);
    put(join(st, 'index-v2', 'db'), 'db');
  }
  const mk = (w, o = {}) => createKnowledge({ root: w.root, node: 'kg', egptHome: w.eh, loadState: async () => w.state, storeRoot: w.store, claudeRoot: w.claude, roomDir: w.roomDir, ...o });

  it('removes a session.*.jsonl an earlier pass published under its own node tree, and leaves other nodes alone', async () => {
    const w = world();
    put(join(w.root, 'kg', 'agent', 'wren', 'session.wren.jsonl'), 's');
    put(join(w.root, 'kg', 'agent', 'gone', 'session.old.jsonl'), 's');
    put(join(w.root, 'nu', 'agent', 'wren', 'session.wren.jsonl'), 'theirs');
    await mk(w).pass();
    expect(ls(join(w.root, 'kg', 'agent', 'wren')).filter((n) => n.startsWith('session'))).toEqual([]);
    expect(ls(join(w.root, 'kg', 'agent', 'gone'))).toEqual([]);
    expect(existsSync(join(w.root, 'nu', 'agent', 'wren', 'session.wren.jsonl'))).toBe(true);
  });

  it('publishes cert.pem, key.pem and config.xml into <node>/node/syncthing/, and nothing else of its home', async () => {
    const w = world();
    seedSyncthing(w);
    await mk(w).pass();
    const at = join(w.root, 'kg', 'node', 'syncthing');
    expect(ls(at)).toEqual(['cert.pem', 'config.xml', 'key.pem']);
    expect(readFileSync(join(at, 'key.pem'), 'utf8')).toBe('key.pem');
    const out = readFileSync(join(at, 'config.xml'), 'utf8');
    expect(out).toContain('<user>egpt</user>');
    expect(out).not.toMatch(/SECRETKEY|HASH/);
    expect(out).toContain('<apikey></apikey>');
  });

  it('a second pass changes nothing, and a changed config.xml is republished', async () => {
    const w = world();
    seedSyncthing(w);
    const k = mk(w);
    await k.pass();
    expect((await k.pass()).changed).toBe(0);
    put(join(syncthing(w), 'config.xml'), xml.replace('egpt', 'other'));
    expect((await k.pass()).changed).toBe(1);
  });

  it("another node's credentials/ dir becomes 0600 off Windows", async () => {
    const w = world();
    put(join(w.root, 'nu', 'agent', 'granan', 'credentials', 'site.json'), 'k');
    const modes = [];
    await fixKeyModes(w.root, 'kg', { platform: 'linux', chmod: async (p, m) => { modes.push([p.split(/[\\/]/).pop(), m]); } });
    expect(modes).toContainEqual(['site.json', 0o600]);
  });

  it("another node's syncthing dir becomes 0600 off Windows", async () => {
    const w = world();
    put(join(w.root, 'nu', 'node', 'syncthing', 'key.pem'), 'k');
    const modes = [];
    await fixKeyModes(w.root, 'kg', { platform: 'linux', chmod: async (p, m) => { modes.push([p.split(/[\\/]/).pop(), m]); } });
    expect(modes).toContainEqual(['key.pem', 0o600]);
  });
});

describe('knowledge: the old copy of secrets/', () => {
  const OLD = (w) => join(w.root, 'kg', 'node', 'secrets');
  const own = (w) => join(w.eh, 'secrets', 'kg');
  const withNode = (w) => put(join(w.eh, 'config', 'config.yaml'), 'node_name: kg\n');

  it('a pass never copies secrets/ again', async () => {
    const w = world();
    withNode(w);
    await w.k.pass();
    expect(existsSync(join(w.root, 'kg', 'node', 'secrets'))).toBe(false);
  });

  it('a file goes only once the same bytes are in secrets/<node>/; one that is not there, or differs, stays', async () => {
    const w = world();
    withNode(w);
    put(join(OLD(w), 'same.token'), 'A'); put(join(OLD(w), 'sub', 'deep.token'), 'B');
    put(join(OLD(w), 'changed.token'), 'old'); put(join(OLD(w), 'unmoved.token'), 'C');
    put(join(own(w), 'same.token'), 'A'); put(join(own(w), 'sub', 'deep.token'), 'B'); put(join(own(w), 'changed.token'), 'new');
    await w.k.pass();
    expect(ls(OLD(w))).toEqual(['changed.token', 'unmoved.token']);
    expect(readFileSync(join(OLD(w), 'changed.token'), 'utf8')).toBe('old');
    expect(readFileSync(join(own(w), 'same.token'), 'utf8')).toBe('A');   // the secrets themselves are never touched
  });

  it('before the node has its folder (no node_name, so no secrets/<node>/) nothing of the old copy goes', async () => {
    const w = world();
    put(join(OLD(w), 'a.token'), 'A'); put(join(w.eh, 'secrets', 'a.token'), 'A');
    await w.k.pass();
    expect(ls(OLD(w))).toEqual(['a.token']);
  });

  it('only this node\'s own copy is cleaned: another node\'s published tree is left to it', async () => {
    const w = world();
    withNode(w);
    put(join(w.root, 'nu', 'node', 'secrets', 'a.token'), 'A'); put(join(own(w), 'a.token'), 'A');
    await w.k.pass();
    expect(ls(join(w.root, 'nu', 'node', 'secrets'))).toEqual(['a.token']);
  });

  it('modes on POSIX, by injection: the secrets root 0700, every folder 0700 and every file 0600, this node\'s and the others\'', async () => {
    const w = world();
    const calls = [];
    put(join(w.eh, 'secrets', 'kg', 'x.token')); put(join(w.eh, 'secrets', 'nu', 'ssh', 'k')); put(join(w.eh, 'secrets', 'flat.token'));
    const sroot = join(w.eh, 'secrets');
    const rel = (p) => p.slice(sroot.length).replace(/\\/g, '/') || '/';
    await fixKeyModes(sroot, null, { platform: 'linux', all: true, chmod: async (p, m) => { calls.push([rel(p), m.toString(8)]); } });
    expect(calls.sort()).toEqual([['/', '700'], ['/kg', '700'], ['/kg/x.token', '600'], ['/nu', '700'], ['/nu/ssh', '700'], ['/nu/ssh/k', '600']]);
    calls.length = 0;
    expect(await fixKeyModes(sroot, null, { platform: 'win32', all: true, chmod: async () => { throw new Error('no'); } })).toBe(0);
  });
});
