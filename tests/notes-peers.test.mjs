// notes-peers.test.mjs — the operator's notes kept alike on two and three in-process nodes (src/spine/notes-peers.mjs over
// each node's app limb, src/bridges/app.mjs): a peer linked through /app/peers, edits and deletes each way, relayed through
// a middle node, one conflict copy across the mesh, a peer offline and back, no ping-pong, the token in secrets only.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createNotesPeers, PEERS_SECRET } from '../src/spine/notes-peers.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

const settle = (fn, timeout = 8000) => vi.waitFor(fn, { timeout, interval: 50 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A node: its app limb keeping notes, its syncer, a paired phone the test writes through. net.down cuts what the syncer
// dials; net.calls: each request it made, "METHOD :port /path".
async function node(name, { home = null, port = null, fullMs = 60_000 } = {}) {
  home ??= await mkdtemp(join(tmpdir(), `egpt-np-${name}-`));
  port ??= await freeSafeHttpPort();
  const url = `http://127.0.0.1:${port}`;
  const net = { down: false, gate: null, calls: [] };
  const lines = [];
  const devices = createAppDevices({ path: join(home, 'state', 'app-devices.json') });
  await devices.load();
  const dial = async (href, init = {}) => {
    const u = new URL(href);
    net.calls.push(`${init.method ?? 'GET'} :${u.port} ${u.pathname}`);
    if (net.gate) await net.gate;   // a promise the test holds: every request waits on it
    return net.down ? Promise.reject(new TypeError('fetch failed')) : fetch(href, init);
  };
  const peers = createNotesPeers({ home, statePath: join(home, 'state', 'notes-peers.json'), devices, nodeName: () => name, publicUrl: () => url, fetch: dial, log: (m) => lines.push(m), soonMs: 30, fullMs });
  const b = await startAppBridge({ port, stateDir: join(home, 'state'), devices, node: () => ({ name, version: 't' }), notesDir: join(home, 'notes'), peers, onNotes: (s) => peers.attach(s), onLog: (m) => lines.push(m) });
  const { token } = devices.pair({ code: devices.issue('phone').code });
  const call = async (method, path, body, as = token) => {
    const r = await fetch(`${url}/app/${path}`, { method, headers: { Authorization: `Bearer ${as}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  };
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await peers.stop(); await b.stop(); await devices.flush(); };
  live.push(async () => { await stop(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  const n = {
    name, home, port, url, net, lines, devices, peers, call, stop,
    notes: async () => (await call('GET', 'notes?since=0')).body.notes,
    // { id: body } of every note, a tombstone as null.
    view: async () => Object.fromEntries((await n.notes()).map((x) => [x.id, x.deleted ? null : x.body]).sort(([a], [b2]) => a.localeCompare(b2))),
    put: async (id, text) => { const cur = (await n.notes()).find((x) => x.id === id); return (await call('PUT', `notes/${id}`, { body: text, base_rev: cur?.rev ?? 0 })).body; },
    del: async (id) => { const cur = (await n.notes()).find((x) => x.id === id); return (await call('DELETE', `notes/${id}`, { base_rev: cur.rev })).body; },
    restart: async () => { await stop(); return node(name, { home, port, fullMs }); },
  };
  return n;
}

// `from` dials `to`: to's invite, traded by from's phone, as the app does it.
async function link(from, to) {
  const inv = await to.call('POST', 'peers/invite', { name: from.name });
  expect(inv).toMatchObject({ status: 200, body: { code: expect.stringMatching(/^\d{8}$/), url: to.url, node: to.name } });
  const r = await from.call('POST', 'peers', { url: inv.body.url, code: inv.body.code });
  expect(r.status).toBe(200);
  return r.body.peer;
}
const copies = (view) => Object.keys(view).filter((id) => id.includes('-conflict-'));

describe('linking a peer through the app (/app/peers)', () => {
  it('invite on B, add on A: A dials B with B\'s token, kept in A\'s secrets/app-peers.json alone', async () => {
    const A = await node('kg'), B = await node('nu');
    const inv = await B.call('POST', 'peers/invite', { name: 'kg' });
    const added = await A.call('POST', 'peers', { url: `${inv.body.url}/app/`, code: inv.body.code });
    expect(added).toEqual({ status: 200, body: { peer: { name: 'nu', url: B.url, status: 'pending' } } });
    expect(B.devices.list().map((d) => [d.device, d.role])).toContainEqual(['kg', 'operator']);
    await settle(async () => expect((await A.call('GET', 'peers')).body).toEqual([{ name: 'nu', url: B.url, status: 'ok', last_sync: expect.any(Number), last_error: null }]));
    const secret = JSON.parse(await readFile(join(A.home, 'secrets', PEERS_SECRET), 'utf8'));
    expect(secret).toEqual({ nu: { url: B.url, token: expect.stringMatching(/^[A-Za-z0-9_-]{40,}$/) } });
    const { token } = secret.nu;
    expect(await readFile(join(A.home, 'state', 'notes-peers.json'), 'utf8')).not.toContain(token);
    expect([...A.lines, ...B.lines].join('\n')).not.toContain(token);
    expect(await readdir(A.home)).not.toContain('config');
    // the code is spent
    expect(await A.call('POST', 'peers', { url: B.url, code: inv.body.code })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/refused/) } });
    // B, a peer that dials kg already, may not be dialed back
    const back = await A.call('POST', 'peers/invite', { name: 'nu' });
    expect(await B.call('POST', 'peers', { url: A.url, code: back.body.code })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/kg already syncs with nu .* one direction is enough/) } });
    expect(await A.call('DELETE', 'peers/nu')).toEqual({ status: 204, body: null });
    expect((await A.call('GET', 'peers')).body).toEqual([]);
    expect(JSON.parse(await readFile(join(A.home, 'secrets', PEERS_SECRET), 'utf8'))).toEqual({});
    expect((await A.call('DELETE', 'peers/nu')).status).toBe(404);
  });

  it('refusals: a bad url, an unreachable node, a guest\'s code; a guest device gets 403', async () => {
    const A = await node('kg'), B = await node('nu');
    expect((await A.call('POST', 'peers', { url: 'ftp://x', code: '12345678' })).status).toBe(400);
    expect((await A.call('POST', 'peers', { url: B.url, code: 'abc' })).status).toBe(400);
    const nobody = await freeSafeHttpPort();
    expect(await A.call('POST', 'peers', { url: `http://127.0.0.1:${nobody}`, code: '12345678' })).toMatchObject({ status: 502, body: { error: expect.stringMatching(/not reachable from kg/) } });
    const guest = B.devices.issue(null, { guest: 'Maria' }).code;
    expect(await A.call('POST', 'peers', { url: B.url, code: guest })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/guest's/) } });
    const g = A.devices.pair({ code: A.devices.issue(null, { guest: 'Maria' }).code });
    expect((await A.call('GET', 'peers', undefined, g.token)).status).toBe(403);
    expect((await A.call('POST', 'peers/invite', {}, g.token)).status).toBe(403);
    expect(A.peers.list()).toEqual([]);
  });
});

describe('two nodes: A dials B', () => {
  it('create, edit, delete on either side reach the other, times kept; a single edit costs a bounded few requests', async () => {
    const A = await node('kg'), B = await node('nu');
    await link(A, B);
    await settle(() => expect(A.peers.list()[0].status).toBe('ok'));
    await A.put('note-0001', 'hola');
    await settle(async () => expect(await B.view()).toEqual({ 'note-0001': 'hola' }));
    const [a] = await A.notes(), [b] = await B.notes();
    expect([b.created, b.updated]).toEqual([a.created, a.updated]);
    await B.put('note-0001', 'hola, desde nu');
    await B.put('note-0002', 'otra, desde nu');
    await settle(async () => expect(await A.view()).toEqual({ 'note-0001': 'hola, desde nu', 'note-0002': 'otra, desde nu' }));
    await A.del('note-0001');
    await B.del('note-0002');
    await settle(async () => expect(await A.view()).toEqual({ 'note-0001': null, 'note-0002': null }));
    await settle(async () => expect(await B.view()).toEqual({ 'note-0001': null, 'note-0002': null }));
    expect((await B.notes()).find((x) => x.id === 'note-0001').body).toBe('hola, desde nu');   // a tombstone keeps its body
    // one more edit, then quiet: no ping-pong
    await sleep(300);
    const before = A.net.calls.length;
    await A.put('note-0003', 'una más');
    await settle(async () => expect((await B.view())['note-0003']).toBe('una más'));
    await sleep(800);
    const made = A.net.calls.slice(before).filter((c) => !c.endsWith('/app/events'));
    expect(made.length).toBeLessThanOrEqual(4);
    expect(made.filter((c) => c.startsWith('PUT'))).toEqual([`PUT :${B.port} /app/notes/note-0003`]);
    const quiet = A.net.calls.length;
    await sleep(500);
    expect(A.net.calls.length).toBe(quiet);
    expect(copies(await A.view())).toEqual([]);
  });

  it('concurrent edits: the later stays the note, the other is one copy, the same on both', async () => {
    const A = await node('kg'), B = await node('nu');
    await link(A, B);
    await A.put('shared-01', 'v1');
    await settle(async () => expect(await B.view()).toEqual({ 'shared-01': 'v1' }));
    A.net.down = true;
    await A.put('shared-01', 'v2, desde kg');
    await sleep(5);
    await B.put('shared-01', 'v2, desde nu');
    await settle(() => expect(A.peers.list()[0]).toMatchObject({ status: 'offline', last_error: expect.stringMatching(/not reachable/) }));
    A.net.down = false;
    A.peers.kick('nu');
    await settle(async () => {
      const a = await A.view(), b = await B.view();
      expect(a).toEqual(b);
      expect(a['shared-01']).toBe('v2, desde nu');
      expect(copies(a)).toHaveLength(1);
      expect(a[copies(a)[0]]).toBe('v2, desde kg');
    });
    expect(copies(await B.view())[0]).toMatch(/^shared-01-conflict-[0-9a-f]{8}-\d+$/);
  });

  it('a version a conflict copy already holds (the phone\'s, made by B) loses: no second copy', async () => {
    const A = await node('kg'), B = await node('nu');
    await link(A, B);
    await A.put('shared-02', 'v1');
    await settle(async () => expect(await B.view()).toEqual({ 'shared-02': 'v1' }));
    const base = (await B.notes())[0].rev;
    A.net.down = true;
    await B.put('shared-02', 'v2, en nu');
    await A.put('shared-02', 'v2, en el teléfono');
    // the phone, replicating as the app does, pushes its version to B on a stale rev: B keeps it as its copy
    const r = await B.call('PUT', 'notes/shared-02', { body: 'v2, en el teléfono', base_rev: base });
    expect(r.body.conflict).toBe(true);
    // …and again: the same copy, no other
    expect((await B.call('PUT', 'notes/shared-02', { body: 'v2, en el teléfono', base_rev: base })).body.note.id).toBe(r.body.note.id);
    A.net.down = false;
    A.peers.kick('nu');
    await settle(async () => {
      const a = await A.view();
      expect(a).toEqual(await B.view());
      expect(a).toEqual({ 'shared-02': 'v2, en nu', [r.body.note.id]: 'v2, en el teléfono' });
    });
  });

  it('a push B refuses (it holds the note, unknown here) is decided on B\'s answer in the same pass: no endless retry', async () => {
    const A = await node('kg'), B = await node('nu');
    await link(A, B);
    await A.put('note-0001', 'la vieja');
    await settle(async () => expect(await B.view()).toEqual({ 'note-0001': 'la vieja' }));
    await rm(join(A.home, 'notes', 'note-0001.md'));   // gone by hand here: forgotten, not deleted
    A.peers.kick('nu');
    await settle(async () => expect(await A.view()).toEqual({}));
    await sleep(200);
    const before = A.net.calls.length;
    await A.put('note-0001', 'otra vez');
    await settle(async () => {
      const b = await B.view();
      expect(b['note-0001']).toBe('otra vez');
      expect(copies(b).map((id) => b[id])).toEqual(['la vieja']);
      expect(await A.view()).toEqual(b);
    });
    await sleep(600);
    const quiet = A.net.calls.length;
    expect(quiet - before).toBeLessThanOrEqual(8);
    await sleep(500);
    expect(A.net.calls.length).toBe(quiet);
  });

  it('a stale replica PUT writes nothing and answers with the note as it is; a replica needs its times', async () => {
    const B = await node('nu');
    await B.put('note-0001', 'v1');
    await B.put('note-0001', 'v2');
    const stale = await B.call('PUT', 'notes/note-0001', { body: 'otra', base_rev: 1, replica: true, created: 1, updated: 2 });
    expect(stale.body).toMatchObject({ conflict: true, note: { id: 'note-0001', rev: 2, body: 'v2' } });
    expect(Object.keys(await B.view())).toEqual(['note-0001']);
    expect((await B.call('PUT', 'notes/note-0001', { body: 'otra', base_rev: 2, replica: true })).status).toBe(400);
    const ok = await B.call('PUT', 'notes/note-0002', { body: 'de un par', base_rev: 0, replica: true, created: 1000, updated: 2000 });
    expect(ok.body.note).toMatchObject({ rev: 1, created: 1000, updated: 2000 });
    expect((await B.call('GET', `notes?since=${stale.body.note.updated}`)).body.notes.map((n) => n.id)).toEqual(['note-0002']);
  });

  it('B offline, then back: what A did meanwhile reaches it; A says offline in between', async () => {
    const A = await node('kg', { fullMs: 400 });
    let B = await node('nu');
    await link(A, B);
    await A.put('note-0001', 'antes');
    await A.put('note-0002', 'para borrar');
    await settle(async () => expect(await B.view()).toEqual({ 'note-0001': 'antes', 'note-0002': 'para borrar' }));
    await B.stop();
    await A.put('note-0001', 'mientras nu no estaba');
    await A.del('note-0002');
    await A.put('note-0003', 'nueva');
    await settle(() => expect(A.peers.list()[0].status).toBe('offline'));
    B = await B.restart();
    await settle(async () => expect(await B.view()).toEqual({ 'note-0001': 'mientras nu no estaba', 'note-0002': null, 'note-0003': 'nueva' }));
    await settle(() => expect(A.peers.list()[0]).toMatchObject({ status: 'ok', last_error: null }));
  });
});

describe('three nodes', () => {
  it('a peer that is merely behind (it holds a version this node held, a pass of this node still in flight) is not a conflict: no copy of the old version', async () => {
    const KG = await node('kg'), NU = await node('nu'), EDW = await node('edw');
    await link(KG, NU);
    await link(KG, EDW);
    await link(EDW, NU);
    await settle(() => { for (const n of [KG, NU, EDW]) for (const p of n.peers.list()) expect(p.status).toBe('ok'); });
    // edw's next pass with nu is held open: v1 reaches edw (pushed by kg) and nu, but edw has not agreed v1 with nu
    let open; EDW.net.gate = new Promise((r) => { open = r; });
    await KG.put('shared-01', 'v1');
    await settle(async () => { for (const n of [NU, EDW]) expect(await n.view()).toEqual({ 'shared-01': 'v1' }); });
    await settle(() => expect(EDW.net.calls.some((c) => c === `GET :${NU.port} /app/notes`)).toBe(true));
    await EDW.put('shared-01', 'v2, desde edw');   // edited while that pass is in flight
    EDW.net.gate = null; open();
    await settle(async () => { for (const n of [KG, NU, EDW]) expect(await n.view()).toEqual({ 'shared-01': 'v2, desde edw' }); });
    await sleep(400);
    for (const n of [KG, NU, EDW]) expect(copies(await n.view())).toEqual([]);
  });
  it('kg and edw both dial nu (only nu reachable): a note relays kg → nu → edw, a delete edw → nu → kg', async () => {
    const KG = await node('kg'), NU = await node('nu'), EDW = await node('edw');
    await link(KG, NU);
    await link(EDW, NU);
    await KG.put('note-0001', 'desde kg');
    await settle(async () => expect(await EDW.view()).toEqual({ 'note-0001': 'desde kg' }));
    await EDW.del('note-0001');
    await settle(async () => expect(await KG.view()).toEqual({ 'note-0001': null }));
    expect(NU.peers.list()).toEqual([]);
    expect(NU.net.calls).toEqual([]);   // nu dials no one
  });

  it('a triangle (kg → nu, kg → edw, edw → nu), edits on kg and edw at once: one copy on all three, no ping-pong', async () => {
    const KG = await node('kg'), NU = await node('nu'), EDW = await node('edw');
    await link(KG, NU);
    await link(KG, EDW);
    await link(EDW, NU);
    await KG.put('shared-01', 'v1');
    await settle(async () => { for (const n of [NU, EDW]) expect(await n.view()).toEqual({ 'shared-01': 'v1' }); });
    KG.net.down = true;
    EDW.net.down = true;
    await KG.put('shared-01', 'v2, desde kg');
    await sleep(5);
    await EDW.put('shared-01', 'v2, desde edw');
    await sleep(100);
    KG.net.down = false;
    EDW.net.down = false;
    KG.peers.kick('nu'); KG.peers.kick('edw'); EDW.peers.kick('nu');
    await settle(async () => {
      const [k, n, e] = [await KG.view(), await NU.view(), await EDW.view()];
      expect(n).toEqual(k);
      expect(e).toEqual(k);
      expect(k['shared-01']).toBe('v2, desde edw');
      expect(copies(k).map((id) => k[id])).toEqual(['v2, desde kg']);
    });
    await sleep(400);
    const calls = KG.net.calls.length + EDW.net.calls.length;
    await sleep(600);
    expect(KG.net.calls.length + EDW.net.calls.length).toBe(calls);
  });
});
