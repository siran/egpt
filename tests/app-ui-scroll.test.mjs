// app-ui-scroll.test.mjs — a chat's scroll while a reply streams (src/bridges/app-ui/chat.js), on a small fake DOM with a
// stubbed layout: a new being's message is followed to the viewport's top, then left; scrolled up, it is never moved; an arrow goes back down and counts what came.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  focus() {}
  getBoundingClientRect() { return { top: layout.get(this)?.() ?? 0 }; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; streams.push(this); }
  close() { this.readyState = 2; }
}

const T = Date.UTC(2026, 11, 2, 14, 0, 0);
const min = 60_000;
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const A = { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' };
const B = { id: 'app:wren', title: 'Wren', being: 'wren', emoji: '🐦' };
const work = (seq, state, items, text = `status ${seq}`) => ({ seq, id: String(seq), from: 'e', emoji: '🐶', text, ts: T, edited: false, done: true, kind: 'work', work: { state, items } });
const line = (seq, from, text) => ({ seq, id: String(seq), from, text, ts: T, edited: false, done: true });
const RUN2 = [{ title: 'Run the audit', state: 'running', minutes: 4 }, { title: 'Lint', state: 'running', minutes: 1 }];
let routes, streams, fetched, loc;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T);
  streams = [];
  fetched = [];
  routes = {};
  const ids = { error: new El('div'), disconnected: new El('button') };
  loc = { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', vi.fn(async (url) => { fetched.push({ url, streams: streams.length }); return !(url in routes) ? json({ error: 'not found' }, 404) : typeof routes[url] === 'function' ? routes[url]() : json(routes[url]); }));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  expect(loc.reload).not.toHaveBeenCalled();
  expect(loc.replace).not.toHaveBeenCalled();
  expect(loc.assign).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const push = (es, data) => es.onmessage({ data: JSON.stringify(data) });
const VIEW = 500;
const layout = new WeakMap();   // a row → its top on screen

describe('a chat scroll', () => {
  async function open(messages) {
    routes['/app/chats'] = [A];
    routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
    routes['/app/node/work'] = [];
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    const scroller = v.el.find((e) => e.className === 'scroll chat-scroll');
    const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => /^msg/.test(k.className));
    const heights = new Map();
    const layoutTop = (r) => { let t = 0; for (const x of rows()) { if (x === r) return t; t += heights.get(x) ?? 100; } return t; };
    let top = 0;
    const total = () => rows().reduce((a, x) => a + (heights.get(x) ?? 100), 0);
    Object.defineProperty(scroller, 'scrollHeight', { get: total });
    Object.defineProperty(scroller, 'clientHeight', { get: () => VIEW });
    Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (v) => { top = Math.max(0, Math.min(v, total() - VIEW)); } });
    const place = (r) => layout.set(r, () => layoutTop(r) - top);
    const list = v.el.find((e) => e.className === 'messages');
    const append = list.append.bind(list);
    list.append = (...k) => { append(...k); k.forEach((x) => x.className?.startsWith('msg') && place(x)); };
    const grow = (i, h) => { heights.set(rows()[i], h); };
    await flush();
    rows().forEach(place);
    const down = v.el.find((e) => e.className === 'godown'), count = () => { const n = down.find((e) => e.className === 'unread n'); return n.hidden ? null : n.textContent; };
    const stream = () => byUrl('/app/chats/app%3Aegpt/events?since=' + Math.max(0, ...messages.map((m) => m.seq)));
    return { v, scroller, rows, down, count, grow, place, stream, setTop: (t) => { top = t; scroller.dispatchEvent(new Event('scroll')); } };
  }
  const byUrl = (url) => streams.filter((s) => s.url === url).at(-1);
  const hist = () => Array.from({ length: 8 }, (_, i) => line(i + 1, i % 2 ? 'e' : 'operator', `m${i}`));
  const stream = (t, k) => ({ ...line(20, 'e', t), seq: k, id: '20', done: false });

  it('at the bottom, a new being message is followed until its top meets the top of the viewport, then left alone', async () => {
    const { v, scroller, rows, grow, place, stream: es } = await open(hist());
    expect(scroller.scrollTop).toBe(800 - VIEW);
    push(es(), stream('a', 21));
    place(rows()[8]);
    expect(rows()).toHaveLength(9);
    expect(scroller.scrollTop).toBe(900 - VIEW);
    const rowTop = 800;
    grow(8, 300); push(es(), stream('ab', 22));
    expect(scroller.scrollTop).toBe(1100 - VIEW);
    grow(8, 900); push(es(), stream('abc', 23));
    expect(scroller.scrollTop).toBe(rowTop);   // its top is the viewport's top: stop
    const at = scroller.scrollTop;
    grow(8, 2000); push(es(), stream('abcd', 24));
    grow(8, 3000); push(es(), { ...stream('abcde', 25), done: true });
    expect(scroller.scrollTop).toBe(at);
    v.dispose();
  });

  it('scrolled up, edits never move the scroll; the arrow shows, counts new messages, and a tap goes to the bottom', async () => {
    const { v, scroller, rows, down, count, grow, place, setTop, stream: es } = await open(hist());
    expect(down.hidden).toBe(true);
    push(es(), stream('a', 21)); place(rows()[8]);
    setTop(120);   // the reader goes up
    expect([down.hidden, count()]).toEqual([false, null]);
    grow(8, 800); push(es(), stream('ab', 22));
    grow(2, 400); push(es(), { ...line(3, 'operator', 'edit'), seq: 23 });
    expect([scroller.scrollTop, count()]).toEqual([120, null]);
    push(es(), line(30, 'e', 'otra'));
    expect([scroller.scrollTop, count()]).toEqual([120, '1']);
    down.dispatchEvent(new Event('click'));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEW);
    expect([down.hidden, count()]).toEqual([true, null]);
    v.dispose();
  });

  it('the arrow goes, its count with it, when the reader scrolls back to the bottom', async () => {
    const { v, scroller, down, count, setTop, stream: es } = await open(hist());
    setTop(0);
    push(es(), line(30, 'e', 'otra'));
    expect([down.hidden, count()]).toEqual([false, '1']);
    setTop(scroller.scrollHeight);
    expect(down.hidden).toBe(true);
    setTop(0);
    expect(count()).toBe(null);
    v.dispose();
  });

  it('your own message scrolls to the bottom, even from above', async () => {
    const { v, scroller, rows, place, setTop, stream: es } = await open(hist());
    setTop(0);
    push(es(), line(30, 'operator', 'yo'));
    place(rows().at(-1));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEW);
    v.dispose();
  });
});
