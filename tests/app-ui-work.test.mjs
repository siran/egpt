// app-ui-work.test.mjs — background work in the web UI (src/bridges/app-ui/, v0.6), on a small fake DOM: a chat hides its
// work messages and says the newest in its header's badge (⚙️ n running, ✓ for a while once finished), which opens that
// chat's queue, and a footer under the being's last message (moving to a newer one) says it too, its items on a tap; the
// Work view lists every chat's work grouped by chat, live over /app/events; their text is never markup.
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
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', vi.fn(async (url) => { fetched.push({ url, streams: streams.length }); return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404); }));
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
const noMarkup = (el) => expect(el.all((e) => e.innerHTML !== '').map((e) => e.innerHTML).join('')).not.toMatch(/<img|<b>/);

describe('a chat (v0.6)', () => {
  async function open(messages) {
    routes['/app/chats'] = [A];
    routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => /\bmsg\b/.test(k.className));
    return { v, rows, badge: v.el.find((e) => e.className === 'btn badge') };
  }

  it('work messages are not in the stream; the badge says ⚙️ n running and opens the chat\'s work queue', async () => {
    const { v, rows, badge } = await open([line(1, 'operator', 'hola'), work(2, 'running', RUN2), line(3, 'e', 'respuesta')]);
    expect(rows().map((r) => r.find((e) => e.className === 'md').innerHTML)).toEqual([expect.stringContaining('hola'), expect.stringContaining('respuesta')]);
    expect(v.el.text()).not.toContain('status 2');
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('⚙️ 2 running');
    expect(badge.href).toBe('#/work/app%3Aegpt');
    v.dispose();
  });

  it('no work: no badge. Finished over SSE: ✓ for 10 minutes, then none; an older work message changes nothing', async () => {
    const { v, rows, badge } = await open([line(1, 'e', 'hola')]);
    expect(badge.hidden).toBe(true);
    const es = streams.at(-1);
    push(es, work(5, 'running', RUN2.slice(0, 1)));
    expect([badge.hidden, badge.textContent]).toEqual([false, '⚙️ 1 running']);
    push(es, work(6, 'done', [{ title: 'Run the audit', state: 'done', minutes: 9 }]));
    expect([badge.hidden, badge.textContent]).toEqual([false, '✓ done']);
    push(es, { ...work(4, 'running', RUN2), seq: 4 });
    expect(badge.textContent).toBe('✓ done');
    expect(rows()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * min - 1);
    expect(badge.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(badge.hidden).toBe(true);
    push(es, line(7, 'e', 'sigo'));
    expect(rows()).toHaveLength(2);
    v.dispose();
  });

  it('a footer under the being\'s last message says the work as the badge does; it moves to a newer one; a tap lists the items', async () => {
    const { v, rows, badge } = await open([line(1, 'e', 'primero'), line(2, 'operator', 'hola'), work(3, 'running', RUN2), line(4, 'e', 'respuesta'), line(5, 'operator', 'gracias')]);
    const feet = () => v.el.all((e) => e.className === 'workfoot');
    const footOf = (row) => row.find((e) => e.className === 'workfoot');
    const tap = () => feet()[0].find((e) => e.className === 'worksum').dispatchEvent(new Event('click'));
    expect(feet()).toHaveLength(1);
    expect(footOf(rows()[2])).toBe(feet()[0]);
    expect(feet()[0].hidden).toBe(false);
    expect(feet()[0].text()).toBe('⚙️ 2 running · 4 min');
    expect(badge.textContent).toBe('⚙️ 2 running');
    tap();
    expect(feet()[0].find((e) => e.className === 'worksum')['aria-expanded']).toBe('true');
    expect(feet()[0].all((e) => e.tagName === 'li').map((e) => e.text())).toEqual(['⚙️ Run the audit · running · 4 min', '⚙️ Lint · running · 1 min']);

    const es = streams.at(-1);
    push(es, line(6, 'e', 'otra'));
    expect(feet()).toHaveLength(1);
    expect(footOf(rows()[2])).toBeNull();
    expect(footOf(rows()[4])).toBe(feet()[0]);
    expect(feet()[0].all((e) => e.tagName === 'li')).toHaveLength(2);
    push(es, { ...line(6, 'e', 'otra, editada'), seq: 7, edited: true });
    expect(footOf(rows()[4])).toBe(feet()[0]);
    push(es, line(8, 'operator', 'ok'));
    expect(footOf(rows()[4])).toBe(feet()[0]);

    push(es, work(9, 'done', [{ title: 'Run the audit', state: 'done', minutes: 9 }, { title: '<img src=x onerror=alert(1)>', state: 'done', minutes: 2 }]));
    expect(feet()[0].find((e) => e.className === 'worksum').text()).toBe('✓ done: Run the audit, <img src=x onerror=alert(1)>');
    noMarkup(v.el);
    tap();
    expect(feet()[0].all((e) => e.tagName === 'li')).toEqual([]);
    expect(feet()[0].text()).toBe('✓ done: Run the audit, <img src=x onerror=alert(1)>');
    await vi.advanceTimersByTimeAsync(10 * min);
    expect([badge.hidden, feet()[0].hidden]).toEqual([true, true]);
    push(es, { ...work(10, 'ended', []), ts: Date.now() });
    expect([badge.textContent, feet()[0].hidden, feet()[0].text()]).toEqual(['✓ ended', false, '◦ ended']);
    v.dispose();
  });

  it('no being message yet: no footer, the badge alone', async () => {
    const { v, badge } = await open([line(1, 'operator', 'hola'), work(2, 'running', RUN2)]);
    expect(badge.hidden).toBe(false);
    expect(v.el.find((e) => e.className === 'workfoot')).toBeNull();
    v.dispose();
  });
});

describe('the Work view (v0.6)', () => {
  const list = () => [{ chat: A, message: work(30, 'running', RUN2) }, { chat: B, message: work(20, 'done', [{ title: 'Crawl', state: 'done', minutes: 3 }]) }, { chat: A, message: work(10, 'ended', []) }];
  const groups = (v) => v.el.all((e) => e.className === 'card').map((c) => [c.find((e) => e.tagName === 'h2').text(), c.all((e) => e.className === 'worktext').map((e) => e.text())]);

  it('every chat\'s work, grouped by chat, newest first; the stream opened before the list is read; live: a new work event, not other events', async () => {
    routes['/app/work?since=0'] = list();
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView(null);
    await flush();
    expect(fetched).toEqual([{ url: '/app/work?since=0', streams: 1 }]);
    expect(streams[0].url).toBe('/app/events');
    expect(groups(v)).toEqual([['🐶 E', ['status 30', 'status 10']], ['🐦 Wren', ['status 20']]]);
    expect(v.el.find((e) => e.tagName === 'h2').find((e) => e.tagName === 'a').href).toBe('#/chat/app%3Aegpt');
    push(streams[0], { cursor: 40, chat: B, message: work(40, 'running', RUN2), work_done: false });
    push(streams[0], { cursor: 41, chat: A, message: line(41, 'e', 'no es trabajo') });
    expect(groups(v)).toEqual([['🐦 Wren', ['status 40', 'status 20']], ['🐶 E', ['status 30', 'status 10']]]);
    v.dispose();
    expect(streams[0].readyState).toBe(FakeEventSource.CLOSED);
  });

  it('a chat\'s queue: that chat alone, back to the chat; a stream the browser gave up on is read again after the newest seq', async () => {
    routes['/app/work?since=0'] = list();
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView('app:wren');
    await flush();
    expect(groups(v)).toEqual([['🐦 Wren', ['status 20']]]);
    expect(v.el.find((e) => e.className === 'icon back').href).toBe('#/chat/app%3Awren');
    push(streams[0], { cursor: 50, chat: A, message: work(50, 'running', RUN2) });
    expect(groups(v)).toEqual([['🐦 Wren', ['status 20']]]);
    routes['/app/work?since=20'] = [{ chat: B, message: work(60, 'done', []) }];
    streams[0].readyState = FakeEventSource.CLOSED;
    streams[0].onerror();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(fetched.at(-1)).toEqual({ url: '/app/work?since=20', streams: 2 });
    expect(groups(v)).toEqual([['🐦 Wren', ['status 60', 'status 20']]]);
    v.dispose();
  });

  it('nothing yet: says so. A title or text with markup stays text', async () => {
    routes['/app/work?since=0'] = [];
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView(null);
    await flush();
    expect(v.el.text()).toContain('No background work.');
    const evil = { ...A, title: '<b>E</b>' };
    push(streams[0], { cursor: 1, chat: evil, message: work(1, 'running', [{ title: '<img src=x onerror=alert(1)>', state: 'running', minutes: 1 }], '<img src=x onerror=alert(1)>') });
    expect(groups(v)).toEqual([['🐶 <b>E</b>', ['<img src=x onerror=alert(1)>']]]);
    noMarkup(v.el);
    v.dispose();
  });

  it('the Chats header links to it', async () => {
    routes['/app/chats'] = [];
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    expect(v.el.find((e) => e.tagName === 'a' && e.kids.includes('Work')).href).toBe('#/work');
    v.dispose();
  });
});
