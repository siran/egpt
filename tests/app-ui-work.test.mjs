// app-ui-work.test.mjs — background work in the web UI (src/bridges/app-ui/), on a small fake DOM. A chat hides its work
// messages; its header's Work row, in the name's dropdown (⚙️ n running, its mark for a while once finished) says what runs for it now — the node's
// registry (GET /app/node/work, live {node_work}), the chat's being's tasks, a pinned being's from any chat — and opens the
// chat's queue (what runs now, then its posts as posted); a footer under the being's last message says it too, its items
// on a tap. A device the registry refuses: the work posts of every chat, a running one believed until stale or until a
// newer post ends its item. v0.7: the Work view is the node's, grouped by chat across surfaces, running first, live over
// /app/events?node_work=1 ({node_work}); its Heartbeats tab lists every beat with Pause/Resume and Run now (confirmed). Never markup.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuItem, workBadge, choose, chatName, dropdown, menuRow } from './app-ui-menu.helper.mjs';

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
  getBoundingClientRect() { return { top: 0 }; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { if (this.tagName === 'svg') return `[${this['data-icon']}]`; return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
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
const noMarkup = (el) => expect(el.all((e) => e.innerHTML !== '').map((e) => e.innerHTML).join('')).not.toMatch(/<img|<b>/);

const WA = { surface: 'whatsapp', id: '!fam', title: 'Familia' };
const APP = { surface: 'app', id: 'app:egpt', title: 'E' };
const TG = { surface: 'telegram', id: 'tg:1', title: '<b>Tg</b>' };
const item = (id, chat, state, extra = {}) => ({ id, being: 'wren', chat, title: `task ${id}`, state, started_ts: T - 10 * min, minutes: 10, kind: 'agent', ...extra });
const refused = () => json({ error: 'operator devices only' }, 403);
const byUrl = (url) => streams.filter((s) => s.url === url).at(-1);

describe('a chat', () => {
  async function open(messages, tasks = []) {
    routes['/app/chats'] = [A];
    routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
    routes['/app/node/work'] = tasks;
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => /\bmsg\b/.test(k.className));
    return { v, rows, badge: workBadge(v), own: () => byUrl('/app/chats/app%3Aegpt/events?since=' + Math.max(0, ...messages.map((m) => m.seq))), node: () => byUrl('/app/events?node_work=1&notes=1') };
  }
  const E = (id, state, extra = {}) => item(id, APP, state, { being: 'e', ...extra });

  it('work messages are not in the stream; the badge says a gear and n running and opens the chat\'s work queue', async () => {
    const { v, rows, badge } = await open([line(1, 'operator', 'hola'), work(2, 'running', RUN2), line(3, 'e', 'respuesta')], [E('a', 'running'), E('b', 'running')]);
    expect(rows().map((r) => r.find((e) => e.className === 'md').innerHTML)).toEqual([expect.stringContaining('hola'), expect.stringContaining('respuesta')]);
    expect(v.el.text()).not.toContain('status 2');
    expect(badge.hidden).toBe(false);
    expect(badge.text()).toBe('[settings] 2 running');
    choose(v, 'settings');
    expect(location.hash).toBe('#/work/app%3Aegpt');
    v.dispose();
    expect(streams.every((s) => s.readyState === FakeEventSource.CLOSED)).toBe(true);
  });

  it('no work: no badge. A task ends over {node_work}: its mark for 10 minutes, then none; a work post changes nothing', async () => {
    const { v, rows, badge, own, node } = await open([line(1, 'e', 'hola')]);
    expect(badge.hidden).toBe(true);
    push(node(), { node_work: E('a', 'running', { started_ts: T }) });
    expect([badge.hidden, badge.text()]).toEqual([false, '[settings] 1 running']);
    push(node(), { node_work: E('a', 'done', { ended_ts: T, minutes: 9 }) });
    expect([badge.hidden, badge.text()]).toEqual([false, '[check] done']);
    push(own(), work(4, 'running', RUN2));
    push(node(), { node_work: E('a', 'running', { started_ts: T }) });
    expect(badge.text()).toBe('[check] done');
    expect(rows()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * min - 30_000);
    expect(badge.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(badge.hidden).toBe(true);
    push(own(), line(7, 'e', 'sigo'));
    expect(rows()).toHaveLength(2);
    v.dispose();
  });

  it('a footer under the being\'s last message says the work as the badge does; it moves to a newer one; a tap lists the items', async () => {
    const tasks = [E('a', 'running', { title: 'Run the audit', started_ts: T - 4 * min }), E('b', 'running', { title: 'Lint', kind: 'shell', started_ts: T - min })];
    const { v, rows, badge, own, node } = await open([line(1, 'e', 'primero'), line(2, 'operator', 'hola'), work(3, 'running', RUN2), line(4, 'e', 'respuesta'), line(5, 'operator', 'gracias')], tasks);
    const feet = () => v.el.all((e) => e.className === 'workfoot');
    const footOf = (row) => row.find((e) => e.className === 'workfoot');
    const tap = () => feet()[0].find((e) => e.className === 'worksum').dispatchEvent(new Event('click'));
    expect(feet()).toHaveLength(1);
    expect(footOf(rows()[2])).toBe(feet()[0]);
    expect(feet()[0].hidden).toBe(false);
    expect(feet()[0].text()).toBe('[settings] 2 running · 4:00');
    expect(badge.text()).toBe('[settings] 2 running');
    tap();
    expect(feet()[0].find((e) => e.className === 'worksum')['aria-expanded']).toBe('true');
    expect(feet()[0].all((e) => e.tagName === 'li').map((e) => e.text())).toEqual(['[settings] Lint · running · 1:00', '[settings] Run the audit · running · 4:00']);

    push(own(), line(6, 'e', 'otra'));
    expect(feet()).toHaveLength(1);
    expect(footOf(rows()[2])).toBeNull();
    expect(footOf(rows()[4])).toBe(feet()[0]);
    expect(feet()[0].all((e) => e.tagName === 'li')).toHaveLength(2);
    push(own(), { ...line(6, 'e', 'otra, editada'), seq: 7, edited: true });
    expect(footOf(rows()[4])).toBe(feet()[0]);
    push(own(), line(8, 'operator', 'ok'));
    expect(footOf(rows()[4])).toBe(feet()[0]);

    await vi.advanceTimersByTimeAsync(2 * min);
    expect(feet()[0].find((e) => e.className === 'worksum').text()).toBe('[settings] 2 running · 6:00');
    push(node(), { node_work: E('a', 'done', { title: 'Run the audit', ended_ts: Date.now(), minutes: 9 }) });
    push(node(), { node_work: E('b', 'done', { title: '<img src=x onerror=alert(1)>', ended_ts: Date.now(), minutes: 2 }) });
    expect(feet()[0].find((e) => e.className === 'worksum').text()).toBe('[check] done: Run the audit, <img src=x onerror=alert(1)>');
    noMarkup(v.el);
    tap();
    expect(feet()[0].all((e) => e.tagName === 'li')).toEqual([]);
    tap();
    expect(feet()[0].all((e) => e.tagName === 'li').map((e) => e.text())).toEqual(['[check] Run the audit · done · 9 min', '[check] <img src=x onerror=alert(1)> · done · 2 min']);
    await vi.advanceTimersByTimeAsync(10 * min);
    expect([badge.hidden, feet()[0].hidden]).toEqual([true, true]);
    push(node(), { node_work: E('c', 'failed', { title: 'Crawl', ended_ts: Date.now() - 1000 }) });
    push(node(), { node_work: E('d', 'stopped', { title: 'Wait', ended_ts: Date.now() }) });
    expect([badge.text(), feet()[0].hidden, feet()[0].find((e) => e.className === 'worksum').text()]).toEqual(['[x] failed', false, '[x] failed: Wait, Crawl']);
    v.dispose();
  });

  it('a dot on the avatar only while something runs; the open dropdown\'s Work row follows the work in place', async () => {
    const { v, node } = await open([line(1, 'e', 'hola')]);
    const dot = v.el.find((e) => e.className === 'workdot');
    expect(dot.hidden).toBe(true);
    push(node(), { node_work: E('a', 'running', { started_ts: T - 4 * min }) });
    expect(dot.hidden).toBe(false);
    expect(chatName(v)['aria-label']).toContain('1 running');
    const row = menuRow(v, 'settings');
    expect(row.text()).toBe('[settings]Work1 running · 4:00');
    push(node(), { node_work: E('a', 'done', { ended_ts: T, minutes: 9 }) });
    expect(dot.hidden).toBe(true);
    expect([dropdown(v).hidden, dropdown(v).kids.includes(row), row.text()]).toEqual([false, true, '[check]Workdone']);
    v.dispose();
  });

  it('a start the node knows is counted by the second, only the number rewritten', async () => {
    const { v } = await open([line(1, 'e', 'hola')], [E('a', 'running', { started_ts: T - 45_000 })]);
    const foot = () => v.el.find((e) => e.className === 'workfoot').find((e) => e.className === 'worksum');
    const sum = foot(), spent = sum.find((e) => e.className === 'spent');
    expect(sum.text()).toBe('[settings] 1 running · 45 s');
    await vi.advanceTimersByTimeAsync(1000);
    expect([sum.text(), foot() === sum, sum.find((e) => e.className === 'spent') === spent]).toEqual(['[settings] 1 running · 46 s', true, true]);
    await vi.advanceTimersByTimeAsync(38_000);
    expect(foot().text()).toBe('[settings] 1 running · 1:24');
    v.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the seconds stop while the page is hidden, and when nothing runs', async () => {
    const { v, node } = await open([line(1, 'e', 'hola')]);
    const idle = vi.getTimerCount();
    const said = () => v.el.find((e) => e.className === 'workfoot').find((e) => e.className === 'worksum').text();
    const show = (hidden) => { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); };
    push(node(), { node_work: E('a', 'running', { started_ts: T }) });
    expect(vi.getTimerCount()).toBe(idle + 2);   // the redraw and the seconds
    show(true);
    expect(vi.getTimerCount()).toBe(idle + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(said()).toBe('[settings] 1 running · 0 s');
    show(false);
    expect([said(), vi.getTimerCount()]).toEqual(['[settings] 1 running · 5 s', idle + 2]);
    push(node(), { node_work: E('a', 'done', { ended_ts: Date.now(), minutes: 0 }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(idle + 1);
    v.dispose();
  });

  it('seconds, then m:ss, from an hour h and min; an estimated start and a finished task stay in minutes', async () => {
    const { spent } = await import('../src/bridges/app-ui/work.js');
    const run = (ms, extra) => spent({ state: 'running', started_ts: T - ms, ...extra }, T);
    expect([run(0), run(59_999), run(min), run(59 * min + 59_000), run(65 * min + 30_000), run(-2000)]).toEqual(['0 s', '59 s', '1:00', '59:59', '1 h 05 min', '0 s']);
    expect([run(90_000, { estimated: true }), spent({ state: 'done', minutes: 9 }, T)]).toEqual(['1 min', '9 min']);
  });

  it('no being message yet: no footer, the Work row alone', async () => {
    const { v, badge } = await open([line(1, 'operator', 'hola'), work(2, 'running', RUN2)], [E('a', 'running')]);
    expect(badge.hidden).toBe(false);
    expect(v.el.find((e) => e.className === 'workfoot')).toBeNull();
    v.dispose();
  });
});

describe('a chat on a device the registry refuses (403): the work posts of every chat', () => {
  async function open(posts) {
    routes['/app/chats'] = [A, B];
    routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: 0, messages: [line(1, 'e', 'hola')] };
    routes['/app/node/work'] = refused;
    routes['/app/work?since=0'] = posts;
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    return { v, badge: workBadge(v), foot: () => v.el.find((e) => e.className === 'workfoot'), all: () => byUrl('/app/events') };
  }

  it('the chat\'s newest post says it, no error shown; a running one is believed 15 minutes, then nothing', async () => {
    const { v, badge, foot } = await open([{ chat: A, message: work(3, 'running', RUN2) }, { chat: A, message: work(2, 'done', []) }]);
    expect(fetched.map((f) => f.url)).toEqual(expect.arrayContaining(['/app/node/work', '/app/work?since=0']));
    expect(document.getElementById('error').textContent).toBe('');
    expect(byUrl('/app/events?node_work=1&notes=1').readyState).toBe(FakeEventSource.CLOSED);
    expect(badge.text()).toBe('[settings] 2 running');
    expect(foot().text()).toBe('[settings] 2 running · 4 min');
    await vi.advanceTimersByTimeAsync(15 * min - 30_000);
    expect([badge.hidden, foot().text()]).toEqual([false, '[settings] 2 running · 18 min']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(badge.hidden).toBe(true);
    v.dispose();
  });

  it('a newer post of the same being in any chat that has an item finished ends it here; a finished post: its mark for 10 minutes', async () => {
    const { v, badge, all } = await open([{ chat: A, message: work(3, 'running', RUN2) }]);
    expect(badge.text()).toBe('[settings] 2 running');
    push(all(), { cursor: 4, chat: B, message: { ...work(4, 'running', [{ title: 'Lint', state: 'done', minutes: 2 }]), from: 'wren' } });
    expect(badge.text()).toBe('[settings] 2 running');
    push(all(), { cursor: 5, chat: B, message: work(5, 'done', [{ title: 'Lint', state: 'done', minutes: 2 }]) });
    expect(badge.text()).toBe('[settings] 1 running');
    push(all(), { cursor: 6, chat: A, message: { ...work(6, 'ended', [{ title: 'Run the audit', state: 'stopped', minutes: 5 }]), ts: Date.now() } });
    expect(badge.text()).toBe('[circle] ended');
    await vi.advanceTimersByTimeAsync(10 * min);
    expect(badge.hidden).toBe(true);
    v.dispose();
  });
});

describe('a chat\'s work queue', () => {
  const list = () => [{ chat: A, message: work(30, 'running', RUN2) }, { chat: B, message: work(20, 'done', [{ title: 'Crawl', state: 'done', minutes: 3 }]) }, { chat: A, message: work(10, 'ended', []) }];

  it('what runs for the chat now (the registry), then its posts as posted; back to the chat; a stream the browser gave up on is read again after the newest seq', async () => {
    routes['/app/chats'] = [A, B];
    routes['/app/work?since=0'] = list();
    routes['/app/node/work'] = [item('a', WA, 'running', { pinned: true }), item('b', APP, 'running', { being: 'e' }), item('c', TG, 'done', { pinned: true, ended_ts: T - min, minutes: 2 })];
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView('app:wren');
    await flush();
    expect(cards(v)).toEqual([['🐦 Wren', ['[settings] task a', '[check] task c']], ['Posted', ['status 20']]]);
    expect(v.el.all((e) => e.className === 'meta').map((e) => e.text())).toEqual(['wren · agent · 10:00', expect.stringMatching(/^wren · agent · done \d\d:\d\d · 2 min$/), expect.stringMatching(/^posted \d\d:\d\d$/)]);
    expect(v.el.find((e) => e.className === 'icon back').href).toBe('#/chat/app%3Awren');
    push(byUrl('/app/events'), { cursor: 50, chat: A, message: work(50, 'running', RUN2) });
    push(byUrl('/app/events?node_work=1'), { node_work: item('a', WA, 'done', { pinned: true, ended_ts: T, minutes: 10 }) });
    expect(cards(v)).toEqual([['🐦 Wren', ['[check] task a', '[check] task c']], ['Posted', ['status 20']]]);
    routes['/app/work?since=50'] = [{ chat: B, message: work(60, 'done', []) }];
    const posts = byUrl('/app/events');
    posts.readyState = FakeEventSource.CLOSED;
    posts.onerror();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(fetched.at(-1).url).toBe('/app/work?since=50');
    expect(cards(v)[1]).toEqual(['Posted', ['status 60', 'status 20']]);
    v.dispose();
    expect(streams.every((s) => s.readyState === FakeEventSource.CLOSED)).toBe(true);
  });

  it('a device the registry refuses: what the posts still say runs, then the posts', async () => {
    routes['/app/chats'] = [A, B];
    routes['/app/work?since=0'] = list();
    routes['/app/node/work'] = refused;
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView('app:egpt');
    await flush();
    expect(cards(v)).toEqual([['🐶 E', ['[settings] Run the audit', '[settings] Lint']], ['Posted', ['status 30', 'status 10']]]);
    await vi.advanceTimersByTimeAsync(15 * min);
    v.dispose();
  });

  it('the chats list\'s ⋮ goes to it', async () => {
    routes['/app/chats'] = [];
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    menuItem(v, 'Work').dispatchEvent(new Event('click'));
    expect(location.hash).toBe('#/work');
    v.dispose();
  });
});

const cards = (v) => v.el.all((e) => e.className === 'card').map((c) => [c.find((e) => e.tagName === 'h2').text(), c.all((e) => e.className === 'worktext').map((e) => e.text())]);

describe('the node\'s Work view (v0.7)', () => {
  const LIST = () => [
    item('a', WA, 'running', { started_ts: T - 4 * min }),
    item('b', APP, 'running', { being: 'e', kind: 'shell', started_ts: T - 20 * min }),
    item('c', WA, 'done', { ended_ts: T - 5 * min, minutes: 3 }),
    item('d', TG, 'failed', { ended_ts: T - min, minutes: 2, title: '<img src=x onerror=alert(1)>' }),
  ];

  it('every task of the node grouped by chat with its surface, running first; the stream opened before the list is read; an app chat links to it', async () => {
    vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-work-filter' ? 'all' : null), setItem() {} });   // the All chip: running and finished
    routes['/app/node/work'] = LIST();
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const v = nodeWorkView();
    await flush();
    expect(fetched).toEqual([{ url: '/app/node/work', streams: 1 }]);
    expect(streams[0].url).toBe('/app/events?node_work=1');
    expect(cards(v)).toEqual([
      ['Familia whatsapp', ['[settings] task a', '[check] task c']],
      ['E app', ['[settings] task b']],
      ['<b>Tg</b> telegram', ['[x] <img src=x onerror=alert(1)>']],
    ]);
    const metas = v.el.all((e) => e.className === 'meta').map((e) => e.text());
    expect(metas[0]).toBe('wren · agent · 4:00');
    expect(metas[1]).toMatch(/^wren · agent · done \d\d:\d\d · 3 min$/);
    expect(metas[2]).toBe('e · shell · 20:00');
    const titles = v.el.all((e) => e.tagName === 'h2');
    expect(titles[1].find((e) => e.tagName === 'a').href).toBe('#/chat/app%3Aegpt');
    expect(titles[0].find((e) => e.tagName === 'a')).toBeNull();
    expect(v.el.all((e) => e.tagName === 'a' && /\btab\b/.test(e.className)).map((e) => [e.text(), e.href, e.className])).toEqual([['Work', '#/work', 'tab on'], ['Heartbeats', '#/heartbeats', 'tab'], ['Scripts', '#/scripts', 'tab'], ['Pending', '#/pending', 'tab']]);
    noMarkup(v.el);
    v.dispose();
    expect(streams[0].readyState).toBe(FakeEventSource.CLOSED);
  });

  it('live: a {node_work} event updates its task in place or adds one; other events change nothing; a list read before a task ended does not undo it', async () => {
    vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-work-filter' ? 'all' : null), setItem() {} });   // the All chip: running and finished
    routes['/app/node/work'] = LIST();
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const v = nodeWorkView();
    await flush();
    push(streams[0], { node_work: item('a', WA, 'done', { ended_ts: T, minutes: 4 }) });
    push(streams[0], { cursor: 9, chat: { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' }, message: work(9, 'running', RUN2) });
    expect(cards(v)).toEqual([
      ['E app', ['[settings] task b']],
      ['Familia whatsapp', ['[check] task a', '[check] task c']],
      ['<b>Tg</b> telegram', ['[x] <img src=x onerror=alert(1)>']],
    ]);
    push(streams[0], { node_work: item('e', { surface: 'app', id: 'app:wren', title: 'Wren' }, 'running', { started_ts: T - min }) });
    expect(cards(v)[0]).toEqual(['Wren app', ['[settings] task e']]);
    streams[0].readyState = FakeEventSource.CLOSED;
    streams[0].onerror();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(fetched.at(-1)).toEqual({ url: '/app/node/work', streams: 2 });
    expect(streams[1].url).toBe('/app/events?node_work=1');
    expect(cards(v).find(([t]) => t === 'Familia whatsapp')[1]).toEqual(['[check] task a', '[check] task c']);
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

describe('the node\'s Work view: scanning', () => {
  const all = () => vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-work-filter' ? 'all' : null), setItem() {} });
  const open = async () => { const { nodeWorkView } = await import('../src/bridges/app-ui/work.js'); const v = nodeWorkView(); await flush(); return v; };
  const rows = (v) => v.el.all((e) => /^work\b/.test(e.className)).map((r) => [r.className, r.find((e) => e.className === 'worktext').text()]);
  const btn = (v, text) => v.el.all((e) => e.tagName === 'button' && e.text().trim() === text)[0];
  const click = (b) => b.dispatchEvent(new Event('click'));
  const done = (id, extra = {}) => item(id, WA, 'done', { ended_ts: T - 60 * min, minutes: 1, ...extra });

  it('the default chip is Running: only running tasks, a count in the header, finished folded under Done (n) until opened', async () => {
    routes['/app/node/work'] = [item('a', WA, 'running', { started_ts: T - 4 * min }), item('b', APP, 'running', { started_ts: T - 4 * min }), done('c'), item('d', TG, 'failed', { ended_ts: T - 90 * min })];
    const v = await open();
    expect(rows(v).map((r) => r[1])).toEqual(['[settings] task a', '[settings] task b']);
    expect(v.el.find((e) => e.tagName === 'h1').text()).toContain('2 running');
    expect(v.el.all((e) => e.tagName === 'button' && /^chip/.test(e.className)).map((e) => [e.text(), e.className])).toEqual([['Running', 'chip on'], ['Done', 'chip'], ['Failed', 'chip'], ['All', 'chip']]);
    expect(cards(v).map((c) => c[0])).toEqual(['Familia whatsapp', 'E app', '<b>Tg</b> telegram']);
    expect(btn(v, '[chevron-right] Done (1)')).toBeTruthy();
    click(btn(v, '[chevron-right] Done (1)'));
    expect(rows(v).map((r) => r[1])).toEqual(['[settings] task a', '[check] task c', '[settings] task b']);
    v.dispose();
  });

  it('the chips filter Done / Failed / All, and the choice is kept in localStorage', async () => {
    const set = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: set });
    routes['/app/node/work'] = [item('a', WA, 'running'), done('c'), item('d', TG, 'failed', { ended_ts: T - 90 * min }), done('e', { state: 'stopped' })];
    const v = await open();
    click(btn(v, 'Done'));
    expect(rows(v).map((r) => r[1])).toEqual(['[check] task c', '[square] task e']);
    click(btn(v, 'Failed'));
    expect(rows(v).map((r) => r[1])).toEqual(['[x] task d']);
    click(btn(v, 'All'));
    expect(rows(v).length).toBe(4);
    expect(set).toHaveBeenLastCalledWith('egpt-work-filter', 'all');
    v.dispose();
  });

  it('a stored chip is the start state', async () => {
    all();
    routes['/app/node/work'] = [item('a', WA, 'running'), done('c')];
    const v = await open();
    expect(rows(v).length).toBe(2);
    expect(btn(v, 'All').className).toBe('chip on');
    v.dispose();
  });

  it('finished work shows the latest 5, Show all for the rest', async () => {
    all();
    routes['/app/node/work'] = Array.from({ length: 7 }, (_, i) => done(`t${i}`, { ended_ts: T - (60 + i) * min }));
    const v = await open();
    expect(rows(v).map((r) => r[1])).toEqual([0, 1, 2, 3, 4].map((i) => `[check] task t${i}`));
    click(btn(v, 'Show all'));
    expect(rows(v).length).toBe(7);
    expect(btn(v, 'Show all')).toBeUndefined();
    v.dispose();
  });

  it('failed tasks sort first in the finished group with a red accent; long-running is amber; just finished is marked; an old one is plain', async () => {
    all();
    routes['/app/node/work'] = [item('r', WA, 'running', { started_ts: T - 20 * min }), item('s', WA, 'running', { started_ts: T - 5 * min }), done('new', { ended_ts: T - 2 * min }), done('old'), item('bad', WA, 'failed', { ended_ts: T - 120 * min })];
    const v = await open();
    expect(rows(v)).toEqual([['work', '[settings] task s'], ['work slow', '[settings] task r'], ['work bad', '[x] task bad'], ['work fresh', '[check] task new'], ['work', '[check] task old']]);
    v.dispose();
  });

  it('who first: the being is a bold chip, the meta text is unchanged', async () => {
    routes['/app/node/work'] = [item('a', WA, 'running', { started_ts: T - 4 * min })];
    const v = await open();
    const meta = v.el.find((e) => e.className === 'meta');
    expect(meta.find((e) => e.tagName === 'b').text()).toBe('wren');
    expect(meta.text()).toBe('wren · agent · 4:00');
    v.dispose();
  });

  it('consecutive voice transcriptions of a chat are one row; a failed one or another kind stays', async () => {
    all();
    const vn = (i, extra = {}) => done(`v${i}`, { kind: 'transcription', title: `voice note #${i} from An`, minutes: 0, ended_ts: T - (60 + i) * min, ...extra });
    routes['/app/node/work'] = [vn(1), vn(2), vn(3), vn(4, { state: 'failed' }), done('x', { ended_ts: T - 200 * min })];
    const v = await open();
    expect(rows(v).map((r) => r[1])).toEqual(['[x] voice note #4 from An', '[check] 3 voice notes', '[check] task x']);
    expect(v.el.all((e) => e.className === 'meta').map((e) => e.text())[1]).toBe('0 min');
    v.dispose();
  });

  it('a running task\'s minutes tick up on one timer that the page clears; no node name without egptNative', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(T);
    routes['/app/node/work'] = [item('a', WA, 'running', { started_ts: T - 4 * min })];
    const v = await open();
    const meta = () => v.el.find((e) => e.className === 'meta').text();
    expect(meta()).toBe('wren · agent · 4:00');
    expect(vi.getTimerCount()).toBe(2);   // the redraw and the seconds
    await vi.advanceTimersByTimeAsync(5 * min);
    expect(meta()).toBe('wren · agent · 9:00');
    v.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(v.el.find((e) => /workbar/.test(e.className)).all((e) => e.className === 'tag')).toEqual([]);
  });

  it('the node\'s selector from the app (egptNative) is the header title, not a chip', async () => {
    const pickNode = vi.fn();
    vi.stubGlobal('window', Object.assign(new EventTarget(), { egptNative: { pickNode, nodeName: () => 'mer', nodeCount: () => 2 } }));
    routes['/app/node/work'] = [];
    const v = await open();
    expect(v.el.find((e) => /workbar/.test(e.className)).text()).not.toContain('mer');
    const sw = v.el.find((e) => e.className === 'node');
    expect(sw.text()).toContain('mer');
    sw.dispatchEvent(new Event('click'));
    expect(pickNode).toHaveBeenCalledTimes(1);
    v.dispose();
    vi.stubGlobal('window', Object.assign(new EventTarget(), { egptNative: { pickNode, nodeName: () => 'mer', nodeCount: () => 1 } }));
    const one = await open();
    expect(one.el.find((e) => e.className === 'node')).toBeNull();
    expect(one.el.find((e) => e.tagName === 'h1').text()).toContain('mer');
    one.dispose();
  });

  it('in a browser the header says Work', async () => {
    routes['/app/node/work'] = [];
    const v = await open();
    expect(v.el.find((e) => e.tagName === 'h1').text()).toContain('Work');
    expect(v.el.find((e) => e.className === 'node')).toBeNull();
    v.dispose();
  });

  it('the chat\'s own queue is unchanged: plain rows, no chips, no chip on the being', async () => {
    routes['/app/chats'] = [B];
    routes['/app/work?since=0'] = [];
    routes['/app/node/work'] = [item('a', WA, 'running', { pinned: true, started_ts: T - 30 * min }), item('c', TG, 'failed', { pinned: true, ended_ts: T - min })];
    const { workView } = await import('../src/bridges/app-ui/work.js');
    const v = workView('app:wren');
    await flush();
    expect(rows(v).map((r) => r[0])).toEqual(['work', 'work']);
    expect(v.el.all((e) => e.tagName === 'b' || /chip/.test(e.className))).toEqual([]);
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
    expect(v.el.all((e) => /\btab\b/.test(e.className)).map((e) => e.className)).toEqual(['tab', 'tab on', 'tab', 'tab']);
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

describe('the Heartbeats tab: edit, delete, new from a suggestion', () => {
  const beat = (id, name, extra = {}) => ({ id, name, chat: null, being: null, kind: 'ai', schedule: 'every 30m', next_ts: null, last: null, paused: false, silent: false, running: false, editable: true, ...extra });
  let calls;
  async function open(beats) {
    calls = [];
    window.confirm = vi.fn(() => false);
    routes['/app/node/heartbeats'] = beats;
    routes['/app/node/heartbeats/b1/yaml'] = { yaml: 'frequency: 30m\n' };
    routes['/app/node/heartbeats/suggestions'] = { templates: [{ key: 'daily-summary', title: 'Daily summary', yaml: 'daily: "09:00"\nagent: HANDLE\nprompt: Resume.\n' }], chats: [{ ns: 'room/dj', surface: 'room', id: null, title: 'dj', being: 'pi', beings: ['wren', 'pi'] }] };
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method && init.method !== 'GET') { calls.push({ method: init.method, url, body: init.body && JSON.parse(init.body) }); return url.endsWith('/new') ? json(beat('n1', 'daily-summary', { paused: true })) : url.endsWith('/yaml') ? json(beat('b1', 'dj', { schedule: 'every 10m' })) : json({ id: 'b1', deleted: true }); }
      return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404);
    }));
    const { heartbeatsView } = await import('../src/bridges/app-ui/work.js');
    const v = heartbeatsView();
    await flush();
    const button = (label) => v.el.find((e) => e.tagName === 'button' && e.kids.includes(label));
    return { v, button };
  }

  it('an editable beat has Edit and Delete; one declared elsewhere says where and has neither', async () => {
    const { v } = await open([beat('b1', 'dj'), beat('b2', 'alive', { editable: false, read_only: 'declared in config/config.yaml, not in a heartbeats/ file: edit it there' })]);
    expect(v.el.text()).not.toContain('null');   // a null child is written as the text "null" by the real DOM
    const rows = v.el.all((e) => e.className === 'work beat').reverse();   // sorted by name: alive, dj
    expect(rows[0].all((e) => e.tagName === 'button').map((e) => e.text())).toEqual(['Pause', 'Run now', 'Edit', 'Delete']);
    expect(rows[1].all((e) => e.tagName === 'button').map((e) => e.text())).toEqual(['Pause', 'Run now']);
    expect(rows[1].text()).toContain('declared in config/config.yaml');
    v.dispose();
  });

  const named = (v, label) => v.el.find((e) => e['aria-label'] === label);
  const type = (el, value) => { el.value = value; el.dispatchEvent(new Event('input')); };

  it('Edit opens the beat as fields (schedule, being, prompt) over its yaml behind Advanced; fields and yaml stay one text; Save PUTs it', async () => {
    const { v, button } = await open([beat('b1', 'dj')]);
    routes['/app/node/heartbeats/b1/yaml'] = { yaml: 'frequency: 30m\nagent: pi\nprompt: "Pon temas."\n' };
    button('Edit').dispatchEvent(new Event('click'));
    await flush();
    expect(v.el.text()).not.toContain('null');
    expect([named(v, 'Schedule').value, named(v, 'Being').value, named(v, 'Prompt').text()]).toEqual(['30m', 'pi', 'Pon temas.']);
    expect(named(v, 'Heartbeat yaml').className).toBe('hidden');
    button('Advanced').dispatchEvent(new Event('click'));
    expect(named(v, 'Heartbeat yaml').className).toBe('');
    type(named(v, 'Schedule'), '10m');
    type(named(v, 'Prompt'), 'Otra.');
    expect(named(v, 'Heartbeat yaml').value).toBe('frequency: 10m\nagent: pi\nprompt: "Otra."\n');
    type(named(v, 'Heartbeat yaml'), 'frequency: 5m\nagent: pi\nprompt: "Otra."\n');
    expect(named(v, 'Schedule').value).toBe('5m');
    button('Save').dispatchEvent(new Event('click'));
    await flush();
    expect(calls).toEqual([{ method: 'PUT', url: '/app/node/heartbeats/b1/yaml', body: { yaml: 'frequency: 5m\nagent: pi\nprompt: "Otra."\n' } }]);
    expect(named(v, 'Heartbeat yaml')).toBeNull();
    expect(v.el.text()).toContain('every 10m');
    v.dispose();
  });

  it('a prompt with quotes and a newline survives being saved and opened again, twice', async () => {
    const { v, button } = await open([beat('b1', 'dj')]);
    const prompt = 'Di "hola"\nlinea 2 \\ fin';
    routes['/app/node/heartbeats/b1/yaml'] = { yaml: 'frequency: 30m\nagent: pi\nprompt: "x"\n' };
    button('Edit').dispatchEvent(new Event('click'));
    await flush();
    type(named(v, 'Prompt'), prompt);
    button('Save').dispatchEvent(new Event('click'));
    await flush();
    const saved = calls.at(-1).body.yaml;
    expect(saved).toBe(`frequency: 30m\nagent: pi\nprompt: ${JSON.stringify(prompt)}\n`);
    for (let i = 0; i < 2; i++) {
      routes['/app/node/heartbeats/b1/yaml'] = { yaml: saved };
      button('Edit').dispatchEvent(new Event('click'));
      await flush();
      expect(named(v, 'Prompt').text()).toBe(prompt);
      button('Save').dispatchEvent(new Event('click'));
      await flush();
      expect(calls.at(-1).body.yaml).toBe(saved);
    }
    v.dispose();
  });

  it('a command: beat has no being and no prompt fields; its schedule stays', async () => {
    const { v, button } = await open([beat('b1', 'dj')]);
    routes['/app/node/heartbeats/b1/yaml'] = { yaml: 'frequency: 1h\ncommand: echo hola\n' };
    button('Edit').dispatchEvent(new Event('click'));
    await flush();
    const field = (label) => v.el.find((e) => e.tagName === 'label' && e.find((x) => x.className === 'lab')?.text() === label);
    expect(field('Being').className).toBe('field hidden');
    expect(field('Prompt').className).toBe('field hidden');
    expect(field('Schedule').className).toBe('field');
    v.dispose();
  });

  describe('the Schedule field with several daily times', () => {
    const edit = async (yaml) => {
      const o = await open([beat('b1', 'dj')]);
      routes['/app/node/heartbeats/b1/yaml'] = { yaml };
      o.button('Edit').dispatchEvent(new Event('click'));
      await flush();
      return o;
    };
    const yamlOf = (v) => named(v, 'Heartbeat yaml').value;

    it('shows a list as comma-separated times and a single time as it was', async () => {
      const a = await edit('daily: ["07:00", "10:00", "13:00"]\ncommand: echo hola\n');
      expect(named(a.v, 'Schedule').value).toBe('07:00, 10:00, 13:00');
      a.v.dispose();
      const b = await edit('daily: "07:00"\ncommand: echo hola\n');
      expect(named(b.v, 'Schedule').value).toBe('07:00');
      b.v.dispose();
    });

    it('writes a list for several times and the quoted string for one; editing twice and saving is stable', async () => {
      const { v, button } = await edit('daily: "07:00"\ncommand: echo hola\n');
      type(named(v, 'Schedule'), '07:00, 10:00,13:00');
      expect(yamlOf(v)).toBe('daily: ["07:00", "10:00", "13:00"]\ncommand: echo hola\n');
      type(named(v, 'Schedule'), '07:00, 10:00');
      expect(yamlOf(v)).toBe('daily: ["07:00", "10:00"]\ncommand: echo hola\n');
      type(named(v, 'Heartbeat yaml'), yamlOf(v));   // the yaml box re-reads the fields from the text
      expect(named(v, 'Schedule').value).toBe('07:00, 10:00');
      type(named(v, 'Schedule'), '09:30');
      expect(yamlOf(v)).toBe('daily: "09:30"\ncommand: echo hola\n');
      type(named(v, 'Schedule'), '09:30, 18:00');
      button('Save').dispatchEvent(new Event('click'));
      await flush();
      expect(calls).toEqual([{ method: 'PUT', url: '/app/node/heartbeats/b1/yaml', body: { yaml: 'daily: ["09:30", "18:00"]\ncommand: echo hola\n' } }]);
    });

    it('a block list is left alone: the field is disabled, pointing to Advanced, and nothing is damaged', async () => {
      const text = 'daily:\n  - "07:00"\n  - "10:00"\ncommand: echo hola\n';
      const { v, button } = await edit(text);
      expect(named(v, 'Schedule').disabled).not.toBe(false);   // set as the disabled attribute, like the prompt's
      expect(named(v, 'Schedule').title).toBe('a list over several lines: edit it in Advanced');
      expect(named(v, 'Schedule').value).toBe('');
      button('Save').dispatchEvent(new Event('click'));
      await flush();
      expect(calls).toEqual([{ method: 'PUT', url: '/app/node/heartbeats/b1/yaml', body: { yaml: text } }]);
    });
  });

  it('Delete asks first, then DELETEs and the row goes', async () => {
    const { v, button } = await open([beat('b1', 'dj')]);
    button('Delete').dispatchEvent(new Event('click'));
    await flush();
    expect(window.confirm).toHaveBeenCalledWith('Delete dj? Its file is kept in heartbeats/.deleted/.');
    expect(calls).toEqual([]);
    window.confirm = vi.fn(() => true);
    button('Delete').dispatchEvent(new Event('click'));
    await flush();
    expect(calls).toEqual([{ method: 'DELETE', url: '/app/node/heartbeats/b1', body: undefined }]);
    expect(v.el.all((e) => e.className === 'work beat')).toHaveLength(0);
    v.dispose();
  });

  it('New prefills the picked chat\'s being for HANDLE, shows plain fields; Create POSTs chat, name and the text the fields made', async () => {
    const { v, button } = await open([beat('b1', 'dj')]);
    button('New').dispatchEvent(new Event('click'));
    await flush();
    expect([named(v, 'Schedule').value, named(v, 'Being').value, named(v, 'Prompt').text()]).toEqual(['09:00', 'pi', 'Resume.']);
    expect(named(v, 'Being').tagName).toBe('select');
    expect(named(v, 'Being').all((e) => e.tagName === 'option').map((e) => e.text())).toEqual(['wren', 'pi']);
    type(named(v, 'Schedule'), '08:30');
    button('Create').dispatchEvent(new Event('click'));
    await flush();
    expect(calls).toEqual([{ method: 'POST', url: '/app/node/heartbeats/new', body: { ns: 'room/dj', name: 'daily-summary', yaml: 'daily: "08:30"\nagent: pi\nprompt: Resume.\n' } }]);
    expect(v.el.all((e) => e.className === 'work beat')).toHaveLength(2);
    expect(v.el.text()).toContain('paused');
    v.dispose();
  });
});

describe('the Scripts tab: list, edit, delete, new from a suggestion', () => {
  const script = (id, name, chat = { surface: 'room', id: null, title: 'dj' }) => ({ id, name, chat });
  let calls;
  async function open(list) {
    calls = [];
    window.confirm = vi.fn(() => false);
    routes['/app/node/scripts'] = list;
    routes['/app/node/scripts/s1/text'] = { text: '1. say hi\n' };
    routes['/app/node/scripts/suggestions'] = { templates: [{ key: 'tidy-report', title: 'Tidy', text: '1. list ../files/\n' }], chats: [{ ns: 'room/dj', surface: 'room', id: null, title: 'dj' }] };
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method && init.method !== 'GET') { calls.push({ method: init.method, url, body: init.body && JSON.parse(init.body) }); return url.endsWith('/new') ? json(script('n1', 'tidy-report')) : url.endsWith('/text') ? json(script('s1', 'hello')) : json({ id: 's1', deleted: true }); }
      return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404);
    }));
    const { scriptsView } = await import('../src/bridges/app-ui/work.js');
    const v = scriptsView();
    await flush();
    const button = (label) => v.el.find((e) => e.tagName === 'button' && e.kids.includes(label));
    return { v, button };
  }

  it('lists scripts grouped by chat, each with Edit and Delete', async () => {
    const { v } = await open([script('s1', 'hello'), script('s2', 'other', { surface: 'room', id: null, title: 'web' })]);
    expect(v.el.all((e) => e.tagName === 'h2').map((e) => e.text())).toEqual(['dj room', 'web room']);
    expect(v.el.all((e) => e.className === 'work beat')[0].all((e) => e.tagName === 'button').map((e) => e.text())).toEqual(['Edit', 'Delete']);
    v.dispose();
  });

  it('Edit opens the text, Save PUTs it; Delete asks first and the row goes', async () => {
    const { v, button } = await open([script('s1', 'hello')]);
    button('Edit').dispatchEvent(new Event('click'));
    await flush();
    const box = () => v.el.find((e) => e.tagName === 'textarea');
    expect(box().text()).toBe('1. say hi\n');
    box().value = '1. say bye\n';
    box().dispatchEvent(new Event('input'));
    button('Save').dispatchEvent(new Event('click'));
    await flush();
    expect(calls).toEqual([{ method: 'PUT', url: '/app/node/scripts/s1/text', body: { text: '1. say bye\n' } }]);
    expect(box()).toBeNull();
    button('Delete').dispatchEvent(new Event('click'));
    await flush();
    expect(window.confirm).toHaveBeenCalledWith('Delete hello? Its file is kept in scripts/.deleted/.');
    window.confirm = vi.fn(() => true);
    button('Delete').dispatchEvent(new Event('click'));
    await flush();
    expect(calls[1]).toEqual({ method: 'DELETE', url: '/app/node/scripts/s1', body: undefined });
    expect(v.el.all((e) => e.className === 'work beat')).toHaveLength(0);
    v.dispose();
  });

  it('New offers the suggestion in a box and POSTs its chat, name and text; the script appears', async () => {
    const { v, button } = await open([script('s1', 'hello')]);
    button('New').dispatchEvent(new Event('click'));
    await flush();
    expect(v.el.find((e) => e.tagName === 'textarea').text()).toBe('1. list ../files/\n');
    button('Create').dispatchEvent(new Event('click'));
    await flush();
    expect(calls).toEqual([{ method: 'POST', url: '/app/node/scripts/new', body: { ns: 'room/dj', name: 'tidy-report', text: '1. list ../files/\n' } }]);
    expect(v.el.all((e) => e.className === 'work beat')).toHaveLength(2);
    v.dispose();
  });
});

// kg 2026-12-02 23:54, "3 running or 1? ui is confusing": the registry had no running task, yet app:wren's badge said 3 —
// wren is one thread across chats, so a task's start is posted in one chat and its end in another. The badge, the footer
// and the queue say the node's registry (an operator's device), the chat's being's tasks (a pinned being's anywhere).
describe('a chat says what runs now, from the node\'s registry', () => {
  const WREN = (seq, state, items, ts = T) => ({ ...work(seq, state, items), from: 'wren', emoji: '🐦', ts });
  const DOOR = { id: 'app:egpt.0123456789ab', title: 'e.Familia', being: 'e', emoji: '🐶', conversation: 'whatsapp/!fam' };
  async function openChat(chat, messages, tasks) {
    routes['/app/chats'] = [A, B, DOOR];
    routes[`/app/chats/${encodeURIComponent(chat.id)}/messages?since=0`] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
    routes['/app/node/work'] = tasks;
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView(chat.id);
    await flush();
    const foot = () => v.el.find((e) => e.className === 'workfoot');
    return { v, badge: workBadge(v), foot, node: () => streams.find((s) => s.url === '/app/events?node_work=1&notes=1') };
  }
  const running = (v) => v.el.all((e) => e.className === 'work').filter((r) => r.find((e) => e.className === 'worktext').text().startsWith('[settings]'));

  it('its last work post says running while the registry runs nothing: nothing running is shown', async () => {
    const { v, badge, foot } = await openChat(B, [line(1, 'operator', 'hola'), WREN(2, 'running', RUN2), line(3, 'wren', 'ok')], [
      item('a', { surface: 'app', id: 'app:wren', title: 'Wren' }, 'ended', { ended_ts: T - 60 * min }),
      item('b', WA, 'done', { ended_ts: T - 120 * min }),
    ]);
    expect(badge.hidden).toBe(true);
    expect(foot().hidden).toBe(true);
    v.dispose();
  });

  it('a turn that ended is its reply: no "done" line under it', async () => {
    const turn = (state, more) => item('t', APP, state, { kind: 'turn', being: 'e', title: 'hola', ...more });
    const { v, badge, foot, node } = await openChat(A, [{ ...line(1, 'e', 'ok'), emoji: '🐶' }], [turn('running', { started_ts: T - min })]);
    expect(foot().hidden).toBe(false);
    push(node(), { node_work: turn('done', { ended_ts: T }) });
    expect([foot().hidden, badge.hidden]).toEqual([true, true]);
    v.dispose();
  });

  it('the registry\'s running tasks of the chat\'s being count: a pinned being\'s from any chat, another\'s from that chat alone', async () => {
    const tasks = [
      item('a', WA, 'running', { pinned: true, started_ts: T - 7 * min }),
      item('c', TG, 'running', { pinned: true, started_ts: T - 2 * min }),
      item('b', APP, 'running', { being: 'e' }),
      item('f', WA, 'running', { being: 'e' }),
    ];
    const { v, badge, foot, node } = await openChat(B, [line(1, 'wren', 'hola')], tasks);
    expect(badge.text()).toBe('[settings] 2 running');
    expect(foot().text()).toBe('[settings] 2 running · 7:00');
    push(node(), { node_work: item('a', WA, 'done', { pinned: true, ended_ts: T, minutes: 7 }) });
    expect(badge.text()).toBe('[settings] 1 running');
    v.dispose();

    const e = await openChat(A, [], tasks);
    expect(e.badge.text()).toBe('[settings] 1 running');
    e.v.dispose();
    const door = await openChat(DOOR, [], tasks);
    expect(door.badge.text()).toBe('[settings] 1 running');
    door.v.dispose();
  });

  it('the badge counts what the Work view lists as running for that being', async () => {
    const tasks = [
      item('a', WA, 'running', { pinned: true, started_ts: T - 7 * min }),
      item('c', TG, 'running', { pinned: true, started_ts: T - 2 * min, kind: 'watcher' }),
      item('d', { surface: 'app', id: 'app:wren', title: 'Wren' }, 'ended', { pinned: true, ended_ts: T - 60 * min }),
      item('b', APP, 'running', { being: 'e' }),
    ];
    const { v, badge } = await openChat(B, [WREN(2, 'running', [...RUN2, { title: 'x', state: 'running', minutes: 1 }])], tasks);
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const w = nodeWorkView();
    await flush();
    const wrens = running(w).filter((r) => r.find((e) => e.className === 'meta').text().startsWith('wren'));
    expect(badge.text()).toBe(`[settings] ${wrens.length} running`);
    w.dispose();
    v.dispose();
  });
});

describe('the Pending tab (#/pending): the open yes / no questions, answered by buttons', () => {
  let posts, calls, answerStatus;
  const Q = (id, over = {}) => ({ chatId: 'tg:-100/42', id, what: '/msg', title: 'Familia', text: 'egpt wants to send "hola"\nto Ana', expiresAt: T + 5 * min, ...over });
  beforeEach(() => {
    posts = []; calls = []; answerStatus = 200;
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method === 'POST') { posts.push({ url, body: JSON.parse(init.body), headers: init.headers }); return json({ ok: true }, answerStatus); }
      calls.push(url);
      return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404);
    }));
  });
  async function open(list) {
    routes['/app/pending'] = list;
    const { pendingView } = await import('../src/bridges/app-ui/work.js');
    const v = pendingView();
    await flush();
    const btns = (q) => v.el.all((e) => e.className === 'work beat')[q].all((e) => e.tagName === 'button').map((e) => e.text());
    const tap = (q, label) => v.el.all((e) => e.className === 'work beat')[q].find((e) => e.tagName === 'button' && e.text() === label).dispatchEvent(new Event('click'));
    return { v, btns, tap, rows: () => v.el.all((e) => e.className === 'work beat') };
  }

  it('shows chat title, what, the text as it is (quotes, newline) and a countdown, with Yes / No', async () => {
    const { v, btns, rows } = await open([Q('7')]);
    const [r] = rows();
    expect(r.all((e) => e.className === 'worktext').map((e) => e.text())).toEqual(['Familia/msg', 'egpt wants to send "hola"\nto Ana']);
    expect(r.find((e) => e.className === 'meta').text()).toBe('5:00 left');
    expect(btns(0)).toEqual(['Yes', 'No']);
    expect(v.el.all((e) => e.tagName === 'a' && /\btab\b/.test(e.className)).map((e) => e.className)).toEqual(['tab', 'tab', 'tab', 'tab on']);
    expect(v.el.text()).not.toMatch(/null|undefined/);
    v.dispose();
  });

  it('the countdown runs on a local timer: no request per tick; at zero the item goes', async () => {
    const { v, rows } = await open([Q('7', { expiresAt: T + 3000 })]);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(rows()[0].find((e) => e.className === 'meta').text()).toBe('0:02 left');
    await vi.advanceTimersByTimeAsync(2000);
    expect(rows()).toHaveLength(0);
    expect(calls).toHaveLength(before);
    expect(v.el.text()).toContain('Nothing pending.');
    v.dispose();
  });

  it('Yes and No post the answer to the encoded chat id; the item goes', async () => {
    const { v, tap, rows } = await open([Q('7'), Q('8', { chatId: 'app:egpt', what: '@finch', title: null })]);
    tap(0, 'Yes');
    await flush();
    expect(posts).toEqual([{ url: '/app/pending/tg%3A-100%2F42/7', body: { answer: 'yes' }, headers: expect.objectContaining({ 'X-Egpt-App': '1' }) }]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].text()).toContain('app:egpt');   // no title: the chat id
    tap(0, 'No');
    await flush();
    expect(posts.at(-1)).toMatchObject({ url: '/app/pending/app%3Aegpt/8', body: { answer: 'no' } });
    expect(rows()).toHaveLength(0);
    v.dispose();
  });

  it('a question with choices has one button per choice, then No; a number is posted as a number', async () => {
    const { v, btns, tap } = await open([Q('7', { choices: ['Ana', 'Beto'] })]);
    expect(btns(0)).toEqual(['1. Ana', '2. Beto', 'No']);
    tap(0, '2. Beto');
    await flush();
    expect(posts[0].body).toEqual({ answer: 2 });
    v.dispose();
  });

  it('a double tap answers once', async () => {
    const { v, tap, rows } = await open([Q('7')]);
    tap(0, 'Yes'); tap(0, 'Yes');
    await flush();
    expect(posts).toHaveLength(1);
    expect(rows()).toHaveLength(0);
    expect(v.el.text()).not.toContain('Already answered');
    v.dispose();
  });

  it('410: says it was answered or expired, and removes the item', async () => {
    const { v, tap, rows } = await open([Q('7')]);
    answerStatus = 410;
    tap(0, 'Yes');
    await flush();
    expect(rows()).toHaveLength(0);
    expect(v.el.text()).toContain('Already answered or expired.');
    v.dispose();
  });

  it('survives two refreshes unchanged (quotes and newline still one text)', async () => {
    const { v, rows } = await open([Q('7')]);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls.filter((u) => u === '/app/pending').length).toBeGreaterThanOrEqual(1);
    expect(rows()[0].all((e) => e.className === 'worktext')[1].text()).toBe('egpt wants to send "hola"\nto Ana');
    v.dispose();
  });
});
