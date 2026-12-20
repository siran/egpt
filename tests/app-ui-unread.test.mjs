// app-ui-unread.test.mjs — what is new in a chat since it was last opened on this phone (src/bridges/app-ui/unread.js, and the
// open chat, chat.js, which marks it seen): the node says per chat `in`, the times of the newest lines from others; this phone
// keeps the last it saw. A chat opened is seen, and each line from another that comes while it is open and shown; a hidden page
// marks nothing, and does as it is shown again. The list's marks are app-ui-chats.test.mjs's.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    const set = (s) => { this.className = [...s].join(' '); };
    this.classList = {
      add: (c) => { const s = cls(); s.add(c); set(s); },
      remove: (c) => { const s = cls(); s.delete(c); set(s); },
      toggle: (c, on) => { const s = cls(); const v = on ?? !s.has(c); if (v) s.add(c); else s.delete(c); set(s); return v; },
      contains: (c) => cls().has(c),
    };
  }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  focus() {}
  getBoundingClientRect() { return { top: 0 }; }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; if (url.startsWith('/app/chats/')) streams.push(this); }
  close() { this.readyState = 2; }
}

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const line = (seq, from, text, ts) => ({ seq, id: String(seq), from, text, ts, edited: false, done: true });
const DOOR = 'app:egpt.0123456789ab', CONV = 'whatsapp/grp@g.us', SEEN = 'egpt-chats-seen';
let routes, streams, store, doc;

beforeEach(() => {
  vi.resetModules();
  streams = []; routes = {}; store = new Map();
  const ids = { error: new El('div'), disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { reload: vi.fn(), replace: vi.fn(), assign: vi.fn(), hash: '' });
  vi.stubGlobal('fetch', vi.fn(async (url) => (url in routes ? json(routes[url]) : json({ error: 'not found' }, 404))));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

const seenOf = () => JSON.parse(store.get(SEEN) ?? 'null')?.seen;
const asked = () => fetch.mock.calls.filter(([u]) => u === '/app/chats').length;

async function open(id, card, messages = []) {
  routes['/app/chats'] = [{ id, title: 'Familia', being: 'e', emoji: '🐶', conversation: null, ...card }];
  routes[`/app/chats/${encodeURIComponent(id)}/messages?since=0`] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView(id);
  await flush();
  const said = async (from, text, ts) => { streams[0].onmessage({ data: JSON.stringify(line(99, from, text, ts)) }); await flush(); };
  return { v, said };
}

describe('a chat opened is seen', () => {
  it('a door: the last line from others its card names, kept under its conversation; an own chat, under its id', async () => {
    const door = await open(DOOR, { conversation: CONV, in: [100, 200, 200] });
    expect(seenOf()).toEqual({ [CONV]: [200, 2] });
    door.v.dispose();
    store.clear();
    const own = await open('app:egpt', { in: [50] });
    expect(seenOf()).toEqual({ 'app:egpt': [50, 1] });
    own.v.dispose();
  });

  it('what was seen is not taken back: an older card (or none) leaves the mark as it was; an older node says nothing and stores nothing', async () => {
    store.set(SEEN, JSON.stringify({ init: true, seen: { [CONV]: [500, 1] } }));
    const a = await open(DOOR, { conversation: CONV, in: [100] });
    expect(seenOf()).toEqual({ [CONV]: [500, 1] });
    a.v.dispose();
    store.clear();
    const b = await open(DOOR, { conversation: CONV });
    expect(store.has(SEEN)).toBe(false);
    b.v.dispose();
  });

  it('a line from another while it is open and shown: the card read again and the mark follows; one of the operator\'s own: nothing read', async () => {
    const { v, said } = await open(DOOR, { conversation: CONV, in: [100] }, [line(1, 'Maria', 'hola', 100)]);
    expect(asked()).toBe(1);
    routes['/app/chats'] = [{ ...routes['/app/chats'][0], in: [100, 300] }];
    await said('Maria', 'otra', 300);
    expect(asked()).toBe(2);
    expect(seenOf()).toEqual({ [CONV]: [300, 1] });
    await said('operator', 'yo', 400);
    expect(asked()).toBe(2);
    v.dispose();
  });

  it('a being\'s line that streams is seen when it settles: a door has it in its transcript only then', async () => {
    const { v } = await open(DOOR, { conversation: CONV, in: [100] }, [line(1, 'Maria', 'hola', 100)]);
    streams[0].onmessage({ data: JSON.stringify({ ...line(5, 'e', 'pensando', 300), done: false }) });
    await flush();
    routes['/app/chats'] = [{ ...routes['/app/chats'][0], in: [100, 300] }];
    streams[0].onmessage({ data: JSON.stringify({ ...line(6, 'e', 'pensando…', 300), id: '5', done: false }) });
    await flush();
    expect(seenOf()).toEqual({ [CONV]: [100, 1] });   // streaming: not its line yet
    streams[0].onmessage({ data: JSON.stringify({ ...line(7, 'e', 'listo', 300), id: '5' }) });
    await flush();
    expect(seenOf()).toEqual({ [CONV]: [300, 1] });
    v.dispose();
  });

  it('a hidden page marks nothing; shown again, it marks what came meanwhile', async () => {
    doc.hidden = true;
    const { v, said } = await open(DOOR, { conversation: CONV, in: [100] }, [line(1, 'Maria', 'hola', 100)]);
    expect(store.has(SEEN)).toBe(false);
    routes['/app/chats'] = [{ ...routes['/app/chats'][0], in: [100, 300] }];
    await said('Maria', 'otra', 300);
    expect(store.has(SEEN)).toBe(false);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(seenOf()).toEqual({ [CONV]: [300, 1] });
    v.dispose();
  });
});

describe('the marks kept on this phone (unread.js)', () => {
  const load = async () => import('../src/bridges/app-ui/unread.js');

  it('what is new: lines after the last seen, and those in its minute beyond the count seen then; none seen: all; none said: none', async () => {
    const { loadSeen, freshCount } = await load();
    const st = { init: true, seen: { a: [200, 2], b: [0, 0] } };
    expect(freshCount(st, 'a', [100, 200, 200, 300])).toBe(1);
    expect(freshCount(st, 'a', [100, 200, 200, 200, 300, 400])).toBe(3);
    expect(freshCount(st, 'a', [100, 200])).toBe(0);
    expect(freshCount(st, 'b', [5, 6])).toBe(2);
    expect(freshCount(st, 'never', [5])).toBe(1);
    expect(freshCount(st, 'a', undefined)).toBe(0);
    expect(loadSeen()).toEqual({ init: false, seen: {} });
  });

  it('first use seeds each chat that has lines from the newest of them, once; a state already begun is kept', async () => {
    const { loadSeen, firstUse } = await load();
    const st = loadSeen();
    firstUse(st, [{ key: 'a', in: [1, 2, 2] }, { key: 'b' }, { key: 'c', in: [] }]);
    expect(st).toEqual({ init: true, seen: { a: [2, 2] } });
    expect(JSON.parse(store.get(SEEN))).toEqual(st);
    firstUse(st, [{ key: 'a', in: [9] }]);
    expect(st.seen).toEqual({ a: [2, 2] });
  });

  it('seen before the list was ever shown (a chat opened by its address) does not count as first use', async () => {
    const { loadSeen, markSeen, firstUse } = await load();
    markSeen('x', [7]);
    const st = loadSeen();
    expect(st).toEqual({ init: false, seen: { x: [7, 1] } });
    firstUse(st, [{ key: 'x', in: [7] }, { key: 'y', in: [3] }]);
    expect(st).toEqual({ init: true, seen: { x: [7, 1], y: [3, 1] } });
  });

  it('the counter is one stored setting, read in one place: on unless it says off', async () => {
    const { countOn } = await load();
    expect(countOn()).toBe(true);
    store.set('egpt-chats-count', 'off');
    expect(countOn()).toBe(false);
    store.set('egpt-chats-count', 'on');
    expect(countOn()).toBe(true);
  });
});
