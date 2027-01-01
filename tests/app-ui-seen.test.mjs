// app-ui-seen.test.mjs — the read marks shared by the operator's devices: the page's side (src/bridges/app-ui/unread.js) on a
// real app limb (/app/seen). A device is its own localStorage and module; one acts at a time. The node's side: app-limb.test.mjs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = fetch;
let bridge, dir, devices, base, asked, errors, answer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  dir = await mkdtemp(join(tmpdir(), 'egpt-app-seen-'));
  const port = await freeSafeHttpPort();
  devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  bridge = await startAppBridge({ port, stateDir: dir, devices, node: () => ({ name: 'kg', version: '0' }), status: async () => ({}), beingOf: () => null, beingsFor: async () => [], onChat: async () => {}, onIncoming: () => {}, onLog: () => {} });
  base = `http://127.0.0.1:${port}`;
  asked = []; errors = []; answer = null;
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { getElementById: () => ({ set textContent(v) { errors.push(v); } }), createElement: () => ({}) });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await bridge.stop();
  await devices.flush();
  await rm(dir, { recursive: true, force: true });
});

// answer: null the node; 'away' no answer; a number: that status.
async function device(name, { marks = null, guest = false } = {}) {
  const r = await live(`${base}/app/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: devices.issue(guest ? null : name, guest ? { guest: name } : undefined).code, device: name }) });
  const { token } = await r.json();
  const store = new Map(marks ? [['egpt-chats-seen', JSON.stringify({ init: true, seen: marks })]] : []);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const net = async (url, init = {}) => {
    asked.push(`${name} ${init.method ?? 'GET'} ${url}`);
    if (answer === 'away') throw new TypeError('offline');
    if (answer) return new Response('{"error":"no"}', { status: answer, headers: { 'Content-Type': 'application/json' } });
    return live(base + url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  };
  const use = () => { vi.stubGlobal('localStorage', storage); vi.stubGlobal('fetch', net); };
  use();
  vi.resetModules();
  const m = await import('../src/bridges/app-ui/unread.js');
  return {
    m, use, store,
    sync: () => { use(); return m.syncMarks(); },
    read: (key, ins) => { use(); m.markSeen(key, ins); },
    seen: () => JSON.parse(store.get('egpt-chats-seen') ?? 'null')?.seen,
    unread: (key, ins) => { use(); return m.freshCount(m.loadSeen(), key, ins); },
  };
}
const row = (key, ins) => ({ key, in: ins });

describe('the read marks are the operator\'s, on every device', () => {
  it('a chat read on one is read on the other; older marks sent late move nothing back', async () => {
    const a = await device('a', { marks: {} }), b = await device('b', { marks: {} });
    await a.sync(); await b.sync();
    a.read('signal/z', [100, 200]);
    expect(b.unread('signal/z', [100, 200])).toBe(2);
    await a.sync(); await b.sync();
    expect(b.unread('signal/z', [100, 200])).toBe(0);
    const late = await device('late', { marks: { 'signal/z': [100, 1] } });
    await late.sync(); await a.sync();
    expect([late.seen()['signal/z'], a.seen()['signal/z']]).toEqual([[200, 1], [200, 1]]);
  });

  it('one request a second at most, however many lines a busy chat brings', async () => {
    const a = await device('a', { marks: {} });
    await a.sync();
    asked.length = 0;
    for (let i = 1; i <= 50; i++) a.read('signal/z', [i]);
    await vi.advanceTimersByTimeAsync(999);
    expect(asked).toEqual([]);
    vi.advanceTimersByTime(1);
    await a.m.syncMarks();   // joins the one under way
    expect(asked).toEqual(['a POST /app/seen']);
  });

  it('read with the node away: marked at once, sent when it answers, merged', async () => {
    const a = await device('a', { marks: {} }), b = await device('b', { marks: {} });
    await a.sync(); await b.sync();
    answer = 'away';
    a.read('x', [100]);
    a.read('y', [100]);
    expect(a.unread('x', [100])).toBe(0);
    expect(await a.sync()).toBe('away');
    answer = null;
    b.read('y', [200]);
    await b.sync();
    expect(await a.sync()).toBe('ok');
    await b.sync();
    expect(a.seen()).toEqual({ x: [100, 1], y: [200, 1] });
    expect(b.seen()).toEqual({ x: [100, 1], y: [200, 1] });
    expect(errors).toEqual([]);
  });

  it('first use: the first brings its marks up, the next merges forward, a new device takes the node\'s instead of "all seen"', async () => {
    const first = await device('first', { marks: { x: [300, 1], y: [100, 1] } });
    await first.sync();
    const next = await device('next', { marks: { x: [100, 1], y: [200, 1], only: [5, 1] } });
    await next.sync(); await first.sync();
    const all = { x: [300, 1], y: [200, 1], only: [5, 1] };
    expect([first.seen(), next.seen()]).toEqual([all, all]);
    const fresh = await device('fresh');
    expect(await fresh.sync()).toBe('ok');
    const st = fresh.m.loadSeen();
    fresh.m.firstUse(st, [row('x', [300]), row('unread everywhere', [900])]);
    expect(fresh.seen()).toEqual(all);
    expect(fresh.m.freshCount(st, 'unread everywhere', [900])).toBe(1);
  });

  it('new devices with nothing on the node: "all seen" stays their own, and an older mark from another wins', async () => {
    const fresh = await device('fresh');
    await fresh.sync();
    fresh.m.firstUse(fresh.m.loadSeen(), [row('x', [300])]);
    await fresh.sync();
    expect(asked.filter((x) => x.includes('POST'))).toEqual([]);
    const old = await device('old', { marks: { x: [100, 1] } });
    await old.sync(); await fresh.sync();
    expect([old.seen().x, fresh.seen().x]).toEqual([[100, 1], [100, 1]]);
  });

  it('Undo of "Mark all as read" undoes on the others too, but not a chat read since', async () => {
    const a = await device('a', { marks: { x: [100, 1], y: [100, 1] } }), b = await device('b', { marks: {} });
    await a.sync(); await b.sync();
    a.use();
    const marked = a.m.markAll([row('x', [100, 200]), row('y', [100, 200]), row('never', [50])]);
    await a.sync(); await b.sync();
    expect(b.unread('x', [100, 200])).toBe(0);
    b.read('y', [100, 200, 300]);
    await b.sync();
    a.use();
    marked.undo();
    await a.sync(); await b.sync();
    for (const d of [a, b]) expect([d.unread('x', [100, 200]), d.unread('never', [50]), d.unread('y', [100, 200, 300])]).toEqual([1, 1, 0]);
  });

  it('Undo before anything was sent leaves the others as they were', async () => {
    const a = await device('a', { marks: {} }), b = await device('b', { marks: {} });
    await a.sync(); await b.sync();
    b.read('x', [100]);
    await b.sync();
    a.use();
    a.m.markAll([row('x', [100]), row('y', [50])]).undo();
    await a.sync(); await b.sync();
    expect([a.seen(), b.seen()]).toEqual([{ x: [100, 1] }, { x: [100, 1] }]);
  });

  it('an event with marks it lacks makes it ask; with marks it has, not', async () => {
    const a = await device('a', { marks: { x: [1, 1] } });
    await a.sync();
    asked.length = 0;
    expect(a.m.hearMarks({ chats_changed: 1 })).toBe(false);
    expect(a.m.hearMarks({ seen_changed: { marks: { x: [1, 1] } } })).toBe(true);
    expect(asked).toEqual([]);
    a.m.hearMarks({ seen_changed: { marks: { x: [2, 1] } } });
    await a.m.syncMarks();
    expect(asked[0]).toBe('a GET /app/seen');
  });

  it('a guest: asked once, its marks stay on its device', async () => {
    const g = await device('Maria', { marks: { x: [1, 1] }, guest: true });
    expect(await g.sync()).toBe('none');
    g.read('x', [2]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await g.sync()).toBe('none');
    expect(asked).toEqual(['Maria GET /app/seen']);
    expect([g.seen(), g.store.has('egpt-chats-unsent'), errors]).toEqual([{ x: [2, 1] }, false, []]);
  });

  it('a node without the endpoint (404): as before, no error, not asked again until it comes back', async () => {
    const a = await device('a', { marks: {} });
    answer = 404;
    expect(await a.sync()).toBe('none');
    a.read('x', [2]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([asked, errors, a.seen()]).toEqual([['a GET /app/seen'], [], { x: [2, 1] }]);
    answer = null;   // upgraded: everything goes up
    window.dispatchEvent(new Event('egpt-back'));
    await a.m.syncMarks();
    await vi.advanceTimersByTimeAsync(1000);
    await a.m.syncMarks();
    const b = await device('b', { marks: {} });
    await b.sync();
    expect(b.seen()).toEqual({ x: [2, 1] });
  });

  it('another node\'s chats: "<node> <key>" marks are shared too, and its first answer here takes none of them back', async () => {
    const a = await device('a', { marks: { shared: [500, 1] } });
    await a.sync();
    a.use();
    a.m.firstUseOf(a.m.loadSeen(), 'do', [row('far', [100]), row('shared', [600])]);
    a.read('do far', [100, 200]);
    await a.sync();
    const b = await device('b');
    await b.sync();
    b.m.firstUseOf(b.m.loadSeen(), 'do', [row('far', [100, 200]), row('other', [9])]);
    expect(b.seen()).toEqual({ shared: [500, 1], 'do far': [200, 1], 'do other': [9, 1] });
  });
});
