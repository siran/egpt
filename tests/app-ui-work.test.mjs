// app-ui-work.test.mjs — background work in the web UI (src/bridges/app-ui/, v0.6), on a small fake DOM: a chat hides its
// work messages and says the newest in its header's badge (⚙️ n running, ✓ for a while once finished), which opens that
// chat's queue, and a footer under the being's last message (moving to a newer one) says it too, its items on a tap.
// v0.7: the Work view is the node's (GET /app/node/work), grouped by chat across surfaces, running first, live over
// /app/events?node_work=1 ({node_work}); its Heartbeats tab lists every beat with Pause/Resume and Run now (confirmed). Never markup.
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

describe('a chat\'s work queue (v0.6)', () => {
  const list = () => [{ chat: A, message: work(30, 'running', RUN2) }, { chat: B, message: work(20, 'done', [{ title: 'Crawl', state: 'done', minutes: 3 }]) }, { chat: A, message: work(10, 'ended', []) }];
  const groups = (v) => v.el.all((e) => e.className === 'card').map((c) => [c.find((e) => e.tagName === 'h2').text(), c.all((e) => e.className === 'worktext').map((e) => e.text())]);

  it('a chat\'s queue: that chat alone, back to the chat; a stream the browser gave up on is read again after the newest seq', async () => {
    routes['/app/work?since=0'] = list();
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView('app:wren');
    await flush();
    expect(groups(v)).toEqual([['🐦 Wren', ['status 20']]]);
    expect(streams[0].url).toBe('/app/events');   // a chat's queue does not ask for {node_work}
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

  it('the Chats header links to it', async () => {
    routes['/app/chats'] = [];
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    expect(v.el.find((e) => e.tagName === 'a' && e.kids.includes('Work')).href).toBe('#/work');
    v.dispose();
  });
});

const WA = { surface: 'whatsapp', id: '!fam', title: 'Familia' };
const APP = { surface: 'app', id: 'app:egpt', title: 'E' };
const TG = { surface: 'telegram', id: 'tg:1', title: '<b>Tg</b>' };
const item = (id, chat, state, extra = {}) => ({ id, being: 'wren', chat, title: `task ${id}`, state, started_ts: T - 10 * min, minutes: 10, kind: 'agent', ...extra });
const cards = (v) => v.el.all((e) => e.className === 'card').map((c) => [c.find((e) => e.tagName === 'h2').text(), c.all((e) => e.className === 'worktext').map((e) => e.text())]);

describe('the node\'s Work view (v0.7)', () => {
  const LIST = () => [
    item('a', WA, 'running', { started_ts: T - 4 * min }),
    item('b', APP, 'running', { being: 'e', kind: 'shell', started_ts: T - 20 * min }),
    item('c', WA, 'done', { ended_ts: T - 5 * min, minutes: 3 }),
    item('d', TG, 'failed', { ended_ts: T - min, minutes: 2, title: '<img src=x onerror=alert(1)>' }),
  ];

  it('every task of the node grouped by chat with its surface, running first; the stream opened before the list is read; an app chat links to it', async () => {
    routes['/app/node/work'] = LIST();
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const v = nodeWorkView();
    await flush();
    expect(fetched).toEqual([{ url: '/app/node/work', streams: 1 }]);
    expect(streams[0].url).toBe('/app/events?node_work=1');
    expect(cards(v)).toEqual([
      ['Familia whatsapp', ['⚙️ task a', '✓ task c']],
      ['E app', ['⚙️ task b']],
      ['<b>Tg</b> telegram', ['✗ <img src=x onerror=alert(1)>']],
    ]);
    const metas = v.el.all((e) => e.className === 'meta').map((e) => e.text());
    expect(metas[0]).toBe('wren · agent · 4 min');
    expect(metas[1]).toMatch(/^wren · agent · done \d\d:\d\d · 3 min$/);
    expect(metas[2]).toBe('e · shell · 20 min');
    const titles = v.el.all((e) => e.tagName === 'h2');
    expect(titles[1].find((e) => e.tagName === 'a').href).toBe('#/chat/app%3Aegpt');
    expect(titles[0].find((e) => e.tagName === 'a')).toBeNull();
    expect(v.el.all((e) => e.tagName === 'a' && /\btab\b/.test(e.className)).map((e) => [e.text(), e.href, e.className])).toEqual([['Work', '#/work', 'tab on'], ['Heartbeats', '#/heartbeats', 'tab']]);
    noMarkup(v.el);
    v.dispose();
    expect(streams[0].readyState).toBe(FakeEventSource.CLOSED);
  });

  it('live: a {node_work} event updates its task in place or adds one; other events change nothing; a list read before a task ended does not undo it', async () => {
    routes['/app/node/work'] = LIST();
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const v = nodeWorkView();
    await flush();
    push(streams[0], { node_work: item('a', WA, 'done', { ended_ts: T, minutes: 4 }) });
    push(streams[0], { cursor: 9, chat: { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' }, message: work(9, 'running', RUN2) });
    expect(cards(v)).toEqual([
      ['E app', ['⚙️ task b']],
      ['Familia whatsapp', ['✓ task a', '✓ task c']],
      ['<b>Tg</b> telegram', ['✗ <img src=x onerror=alert(1)>']],
    ]);
    push(streams[0], { node_work: item('e', { surface: 'app', id: 'app:wren', title: 'Wren' }, 'running', { started_ts: T - min }) });
    expect(cards(v)[0]).toEqual(['Wren app', ['⚙️ task e']]);
    streams[0].readyState = FakeEventSource.CLOSED;
    streams[0].onerror();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(fetched.at(-1)).toEqual({ url: '/app/node/work', streams: 2 });
    expect(streams[1].url).toBe('/app/events?node_work=1');
    expect(cards(v).find(([t]) => t === 'Familia whatsapp')[1]).toEqual(['✓ task a', '✓ task c']);
    v.dispose();
  });

  it('nothing: says so', async () => {
    routes['/app/node/work'] = [];
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const v = nodeWorkView();
    await flush();
    expect(v.el.text()).toContain('No background work.');
    v.dispose();
  });
});

describe('the Heartbeats tab (v0.7)', () => {
  const beat = (id, name, chat, extra = {}) => ({ id, name, chat, being: null, kind: 'structural', schedule: 'every 24h', next_ts: T + 60 * min, last: null, paused: false, silent: false, running: false, ...extra });
  const BEATS = () => [
    beat('h1', 'saludo', APP, { last: { ts: T - 60 * min, ok: true, ms: 2500, summary: 'posted: hola' } }),
    beat('h2', 'dj', WA, { being: 'pi', kind: 'ai', schedule: 'daily at 11:00 UTC', next_ts: null, paused: true, silent: true, last: { ts: T - 2 * min, ok: false, ms: 300, summary: 'exited 3' } }),
    beat('h0', 'alive', null, { schedule: 'every 60s', next_ts: T + 1000 }),
  ];
  let posts, reply;
  beforeEach(() => {
    posts = [];
    reply = (url) => json({ ...BEATS().find((b) => url.includes(`/${b.id}/`)), paused: url.endsWith('/pause'), running: url.endsWith('/run') });
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method === 'POST') { posts.push({ url, headers: init.headers }); return reply(url); }
      fetched.push({ url });
      return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404);
    }));
    window.confirm = vi.fn(() => false);
  });
  async function open() {
    routes['/app/node/heartbeats'] = BEATS();
    const { heartbeatsView } = await import('../src/bridges/app-ui/work.js');
    const v = heartbeatsView();
    await flush();
    const row = (name) => v.el.find((e) => e.className === 'work beat' && e.find((x) => x.className === 'worktext').kids[0] === name);
    const tap = (name, label) => row(name).find((e) => e.tagName === 'button' && e.kids.includes(label)).dispatchEvent(new Event('click'));
    return { v, row, tap };
  }

  it('every beat grouped by chat, the node\'s first: being, kind, schedule, next run, last result, its tags', async () => {
    const { v, row } = await open();
    expect(fetched).toEqual([{ url: '/app/node/heartbeats' }]);
    expect(v.el.all((e) => e.className === 'card').map((c) => [c.find((e) => e.tagName === 'h2').text(), c.all((e) => e.className === 'worktext').map((e) => e.text())]))
      .toEqual([['Node', ['alive']], ['Familia whatsapp', ['djpausedsilent']], ['E app', ['saludo']]]);
    const metas = (name) => row(name).all((e) => e.className === 'meta').map((e) => e.text());
    expect(metas('dj')).toEqual(['pi · ai · daily at 11:00 UTC', 'next: paused', expect.stringMatching(/^last: ✗ \d\d:\d\d · 300 ms · exited 3$/)]);
    expect(metas('saludo')).toEqual(['structural · every 24h', expect.stringMatching(/^next: \d\d:\d\d$/), expect.stringMatching(/^last: ✓ \d\d:\d\d · 2\.5 s · posted: hola$/)]);
    expect(metas('alive')[2]).toBe('last: not run yet');
    expect(row('dj').all((e) => e.tagName === 'button').map((e) => e.text())).toEqual(['Resume', 'Run now']);
    expect(row('saludo').all((e) => e.tagName === 'button').map((e) => e.text())).toEqual(['Pause', 'Run now']);
    expect(v.el.all((e) => /\btab\b/.test(e.className)).map((e) => e.className)).toEqual(['tab', 'tab on']);
    v.dispose();
  });

  it('Pause and Resume post at once and show the beat the node returns; Run now asks first', async () => {
    const { row, tap, v } = await open();
    tap('saludo', 'Pause');
    await flush();
    expect(posts).toEqual([{ url: '/app/node/heartbeats/h1/pause', headers: expect.objectContaining({ 'X-Egpt-App': '1' }) }]);
    expect(row('saludo').all((e) => e.tagName === 'button').map((e) => e.text())).toEqual(['Resume', 'Run now']);
    tap('dj', 'Resume');
    await flush();
    expect(posts.at(-1).url).toBe('/app/node/heartbeats/h2/resume');
    tap('saludo', 'Run now');
    await flush();
    expect(window.confirm).toHaveBeenCalledWith('Run saludo now?');
    expect(posts).toHaveLength(2);
    window.confirm = vi.fn(() => true);
    tap('saludo', 'Run now');
    await flush();
    expect(posts.at(-1).url).toBe('/app/node/heartbeats/h1/run');
    expect(row('saludo').find((e) => e.className === 'worktext').text()).toBe('saludorunning');
    v.dispose();
  });

  it('a refusal is shown on the page\'s error line', async () => {
    const { tap, v } = await open();
    reply = () => json({ error: 'alive is the node\'s deadman' }, 409);
    tap('alive', 'Pause');
    await flush();
    expect(document.getElementById('error')).toMatchObject({ hidden: false, textContent: "HTTP 409 — alive is the node's deadman" });
    v.dispose();
  });
});
