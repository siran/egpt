// tests/sync-addressed.test.mjs — sync.addressed: outbox/<node>/ drained only by that node, ingest dirs for a node or a @handle, the
// stignore that lets only those syncing. Hermetic: temp dirs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Room } from '../src/room-core.mjs';
import { drainOutbox } from '../src/room-outbox.mjs';
import { createIngest } from '../src/spine/ingest.mjs';
import { createAddressed, handlesOf, INGEST_DIR } from '../src/spine/addressed.mjs';
import { stignoreOf } from '../src/tools/syncthing.mjs';

class TmpRoom extends Room { constructor(b) { super(); this._b = b; } baseDir() { return this._b; } }
let TMP, room, DEST;
beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), 'egpt-addressed-'));
  room = new TmpRoom(join(TMP, 'room'));
  DEST = join(TMP, 'drive');
  mkdirSync(DEST, { recursive: true });
  for (const n of ['kg', 'nu']) mkdirSync(join(room.outboxDir, n), { recursive: true });
});
afterEach(() => rmSync(TMP, { recursive: true, force: true }));
const put = (p, t = 'x') => writeFileSync(p, t);
const tgt = { key: 'acim-drive', to: null, unknown: null };
const target = () => ({ ...tgt, to: DEST });
const ls = (p) => (existsSync(p) ? readdirSync(p).sort() : []);

describe('outbox/<node>/', () => {
  it('this node drains its own outbox/<node>/ with the root files, and never another node\'s', async () => {
    put(join(room.outboxDir, 'root.md'));
    put(join(room.outboxDir, 'kg', 'for-kg.md'));
    put(join(room.outboxDir, 'nu', 'for-nu.md'));
    const r = await drainOutbox({ room, target: target(), node: 'kg' });
    expect(r.moved.sort()).toEqual(['for-kg.md', 'root.md']);
    expect(ls(DEST)).toEqual(['for-kg.md', 'root.md']);
    expect(ls(join(room.outboxDir, 'nu'))).toEqual(['for-nu.md']);
    expect(ls(join(room.outboxDir, 'kg'))).toEqual([]);
  });

  it('without a node (sync.addressed off, or an older node) a folder in the outbox is skipped by name and nothing inside it moves', async () => {
    put(join(room.outboxDir, 'kg', 'for-kg.md'));
    put(join(room.outboxDir, 'root.md'));
    const r = await drainOutbox({ room, target: target(), node: null });
    expect(r.moved).toEqual(['root.md']);
    expect(r.skipped.map((s) => s.name).sort()).toEqual(['kg', 'nu']);
    expect(ls(join(room.outboxDir, 'kg'))).toEqual(['for-kg.md']);
  });

  it('still never overwrites: a name already at the destination stays in outbox/<node>/', async () => {
    put(join(DEST, 'a.md'), 'old');
    put(join(room.outboxDir, 'kg', 'a.md'), 'new');
    const r = await drainOutbox({ room, target: target(), node: 'kg' });
    expect(r.moved).toEqual([]);
    expect(ls(join(room.outboxDir, 'kg'))).toEqual(['a.md']);
  });
});

describe('the synced stignore', () => {
  it('lets outbox/<node> sync for each sync.nodes name and keeps the root outbox files out; off, the whole outbox is out', () => {
    const on = stignoreOf(['whatsapp/x'], ['kg', 'nu']).split('\n');
    expect(on.slice(on.indexOf('/*/*/directives') - 3, on.indexOf('/*/*/directives') + 1)).toEqual(['!/*/*/outbox/kg', '!/*/*/outbox/nu', '/*/*/outbox/*', '/*/*/directives']);
    expect(on).not.toContain('/*/*/outbox');
    const off = stignoreOf(['whatsapp/x']).split('\n');
    expect(off).toContain('/*/*/outbox');
    expect(off.some((l) => l.includes('outbox/'))).toBe(false);
  });
});

describe('ingest for a node or a handle', () => {
  const cfgOf = (agents) => ({ agents });
  it('handlesOf: an agent\'s handles, else its key', () => {
    expect([...handlesOf(cfgOf({ wren: { handles: ['Wren', 'w'] }, egpt: {} }))].sort()).toEqual(['egpt', 'w', 'wren']);
  });

  it('the dirs are under knowledge/_ingest: <node> and @<handle>', () => {
    const a = createAddressed({ root: '/k', node: 'kg', getConfig: () => cfgOf({}) });
    expect(a.nodeDir).toBe(join('/k', INGEST_DIR, 'kg'));
    expect(a.handleDir('wren')).toBe(join('/k', INGEST_DIR, '@wren'));
  });

  it('a handle belongs to this node only if it hosts it, and not when a lower-named peer publishes a config hosting it too', async () => {
    const peers = { nu: 'agents:\n  wren: {}\n', do: 'agents:\n  other: {}\n' };
    const read = async (p) => { const peer = p.split(/[\\/]/).slice(-4)[0]; if (peers[peer]) return peers[peer]; throw new Error('no copy'); };
    const kg = createAddressed({ root: '/k', node: 'kg', peers: ['do', 'nu'], getConfig: () => cfgOf({ wren: {}, egpt: {} }), read });
    expect(await kg.owns('wren')).toBe(true);        // nu is higher than kg
    expect(await kg.owns('egpt')).toBe(true);
    expect(await kg.owns('nobody')).toBe(false);     // not hosted here
    const nu = createAddressed({ root: '/k', node: 'nu', peers: ['kg', 'do'], getConfig: () => cfgOf({ wren: {} }), read: async (p) => { if (p.includes('kg')) return 'agents:\n  wren: {}\n'; throw new Error('no'); } });
    expect(await nu.owns('wren')).toBe(false);       // kg hosts it too and is lower
  });

  it('peerHandles: every synced peer\'s handles (their keys when they declare none) in one list; an unreadable peer, or no peers, adds nothing', async () => {
    const peers = { nu: 'agents:\n  wren:\n    handles: [w, wren]\n    name: Wren\n    voice_handles: [ren]\n  mono: {}\n', do: 'agents:\n  carol: {}\n' };
    const read = async (p) => { const peer = p.split(/[\\/]/).slice(-4)[0]; if (peers[peer]) return peers[peer]; throw new Error('no copy'); };
    const kg = createAddressed({ root: '/k', node: 'kg', peers: ['do', 'nu', 'gone'], getConfig: () => cfgOf({}), read });
    expect((await kg.peerHandles()).sort()).toEqual(['carol', 'mono', 'w', 'wren']);   // handles only: the names and voice handles are not read
    expect(await createAddressed({ root: '/k', node: 'kg', getConfig: () => cfgOf({}), read }).peerHandles()).toEqual([]);
  });

  it('the existing reader sweeps the addressed dir: consumed once, removed; and not at all while `when` says no', async () => {
    const dir = join(TMP, 'ingest', 'kg');
    mkdirSync(dir, { recursive: true });
    put(join(dir, 'a.txt'), '/to chat1\nhi');
    mkdirSync(join(dir, 'sub'));
    const seen = []; let yes = false;
    const ing = createIngest({ dir, when: async () => yes, handle: async (l) => seen.push(l) });
    await ing.sweep();
    expect(seen).toEqual([]);
    yes = true;
    await ing.sweep();
    expect(seen).toEqual(['/to chat1\nhi']);
    expect(ls(dir)).toEqual(['sub']);
  });
});
