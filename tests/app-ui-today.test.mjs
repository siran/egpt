// app-ui-today.test.mjs — the Today page (src/bridges/app-ui/today.js, #/today) on a small fake DOM: Waiting for you (the open
// questions of #/pending, answered through the same POST), New (chats with unread lines, newest first), What the beings did
// (the node's work running or finished today). Each section has a count, shows at most 5, a link to its full view and an empty text;
// the operator-only reads fail as the Work and Pending views do. Never markup.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuItem } from './app-ui-menu.helper.mjs';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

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

const T = Date.UTC(2026, 11, 20, 14, 0, 0);
const min = 60_000;
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
let routes, streams, posts, store, loc;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T);
  streams = []; posts = []; routes = {};
  store = new Map([['egpt-chats-seen', JSON.stringify({ init: true, seen: {} })]]);
  const ids = { error: new El('div'), disconnected: new El('button') };
  loc = { reload: vi.fn(), replace: vi.fn(), assign: vi.fn(), hash: '#/today' };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (init.method === 'POST') { posts.push({ url, body: JSON.parse(init.body) }); return json({ id: 'app:door.1' }); }
    return !(url in routes) ? json({ error: 'not found' }, 404) : json(routes[url]);
  }));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('navigator', { language: 'en-US' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const Q = (id, over = {}) => ({ chatId: 'app:egpt', id, what: '/msg', title: `Chat ${id}`, text: `question ${id}`, expiresAt: T + 5 * min, ...over });
const chat = (n, over = {}) => ({ id: `app:c${n}`, title: `Chat ${n}`, being: 'e', emoji: '🐶', conversation: null, last_ts: 1000 * n, in: [1000 * n], ...over });
const task = (id, state, over = {}) => ({ id, being: 'wren', chat: { surface: 'app', id: 'app:egpt', title: 'E' }, title: `task ${id}`, state, started_ts: T - 10 * min, minutes: 10, kind: 'agent', ...over });
const refused = () => json({ error: 'operator devices only' }, 403);

async function open({ pending = [], chats = [], convs = [], work = [] } = {}) {
  routes['/app/pending'] = pending; routes['/app/chats'] = chats; routes['/app/conversations'] = convs; routes['/app/node/work'] = work;
  const { todayView } = await import('../src/bridges/app-ui/today.js');
  const v = todayView();
  await flush();
  const secs = v.el.all((e) => e.className === 'tsec');
  const sec = (i) => ({ el: secs[i], title: secs[i].find((e) => e.tagName === 'h2').text(), links: secs[i].all((e) => e.tagName === 'a' && e.className === 'more').map((a) => [a.text(), a.href]) });
  return { v, sec, waiting: sec(0), fresh: sec(1), did: sec(2) };
}

describe('Today (#/today)', () => {
  it('a header with Today and the date, three sections in order, each with a count', async () => {
    const { v, waiting, fresh, did } = await open({ pending: [Q('1')], chats: [chat(1), chat(2)], work: [task('a', 'running')] });
    expect(v.el.find((e) => e.tagName === 'h1').text()).toMatch(/^Today /);
    expect(v.el.find((e) => e.tagName === 'h1').text()).toContain('Sunday');
    expect([waiting.title, fresh.title, did.title]).toEqual(['Waiting for you1', 'New2', 'What the beings did1']);
    expect(v.el.text()).not.toMatch(/null|undefined|<b>/);
    v.dispose();
  });

  it('Spanish: Hoy, Te esperan, Ha llegado, Lo que han hecho', async () => {
    store.set('egpt-lang', 'es');
    const { v, waiting, fresh, did } = await open();
    expect(v.el.find((e) => e.tagName === 'h1').text()).toMatch(/^Hoy /);
    expect([waiting.title, fresh.title, did.title]).toEqual(['Te esperan0', 'Ha llegado0', 'Lo que han hecho0']);
    v.dispose();
  });

  describe('Waiting for you', () => {
    it('the open questions as #/pending shows them, at most 5, the count of all, See all to #/pending', async () => {
      const { v, waiting } = await open({ pending: [1, 2, 3, 4, 5, 6, 7].map((n) => Q(String(n))) });
      expect(waiting.title).toBe('Waiting for you7');
      expect(waiting.el.all((e) => e.className === 'work beat')).toHaveLength(5);
      expect(waiting.el.all((e) => e.className === 'work beat')[0].text()).toContain('question 1');
      expect(waiting.links).toEqual([['See all', '#/pending']]);
      v.dispose();
    });

    it('Yes posts to the same endpoint #/pending uses; the item goes and the count with it', async () => {
      const { v, waiting } = await open({ pending: [Q('7', { chatId: 'tg:-100/42' }), Q('8')] });
      waiting.el.all((e) => e.className === 'work beat')[0].find((e) => e.tagName === 'button' && e.text() === 'Yes').dispatchEvent(new Event('click'));
      await flush();
      expect(posts).toEqual([{ url: '/app/pending/tg%3A-100%2F42/7', body: { answer: 'yes' } }]);
      expect(waiting.el.all((e) => e.className === 'work beat')).toHaveLength(1);
      expect(waiting.el.find((e) => e.tagName === 'h2').text()).toBe('Waiting for you1');
      v.dispose();
    });

    it('empty: Nothing pending, count 0, the link still there', async () => {
      const { v, waiting } = await open();
      expect(waiting.el.text()).toContain('Nothing pending.');
      expect(waiting.title).toBe('Waiting for you0');
      expect(waiting.links).toEqual([['See all', '#/pending']]);
      v.dispose();
    });
  });

  describe('New', () => {
    it('chats with unread lines, newest first, at most 5; See N more goes to the chats list; read ones and archived ones are left out', async () => {
      store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: { 'app:c9': [9000, 1] } }));
      store.set('egpt-chats-archived', JSON.stringify(['app:c8']));
      const chats = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => chat(n));
      const { v, fresh } = await open({ chats });
      const rows = fresh.el.all((e) => /\brow\b/.test(e.className));
      expect(fresh.title).toBe('New7');   // 9 chats: one seen, one archived
      expect(rows.map((r) => r.href)).toEqual(['#/chat/app%3Ac7', '#/chat/app%3Ac6', '#/chat/app%3Ac5', '#/chat/app%3Ac4', '#/chat/app%3Ac3']);
      expect(rows.every((r) => /\bnew\b/.test(r.className))).toBe(true);
      expect(fresh.links).toEqual([['See 2 more', '#/']]);
      v.dispose();
    });

    it('a conversation with no door makes it on a tap, then opens it', async () => {
      const convs = [{ conversation: 'whatsapp/fam', title: 'Familia', surface: 'whatsapp', beings: [{ emoji: '🐦', handle: 'wren' }], last_ts: 5000, chat: null, in: [5000] }];
      const { v, fresh } = await open({ convs });
      fresh.el.find((e) => e.tagName === 'button' && e.className !== 'markall').dispatchEvent(new Event('click'));
      await flush();
      expect(posts).toEqual([{ url: '/app/chats', body: { conversation: 'whatsapp/fam' } }]);
      expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Adoor.1');
      loc.assign.mockClear();
      v.dispose();
    });

    it('Mark all as read: beside the title, marks every counted chat (more than the 5 shown), then the count is 0 and the button is gone', async () => {
      const { v, fresh } = await open({ chats: [1, 2, 3, 4, 5, 6, 7].map((n) => chat(n)) });
      const btn = () => fresh.el.find((e) => e.className === 'markall');
      expect(btn().text()).toBe('Mark all as read');
      expect(btn().hidden).toBe(false);
      window.egptNative = { allRead: vi.fn() };
      btn().dispatchEvent(new Event('click'));
      const seen = JSON.parse(store.get('egpt-chats-seen')).seen;
      expect(Object.keys(seen)).toHaveLength(7);
      expect(seen['app:c7']).toEqual([7000, 1]);
      expect(fresh.el.find((e) => e.tagName === 'h2').text()).toContain('0');
      expect(fresh.el.text()).toContain('Nothing new.');
      expect(btn().hidden).toBe(true);
      expect(window.egptNative.allRead.mock.calls).toEqual([[]]);
      v.dispose();
    });

    it('Mark all as read is hidden at 0 and in Spanish reads Marcar todo como leído', async () => {
      store.set('egpt-lang', 'es');
      const { v, fresh } = await open();
      expect(fresh.el.find((e) => e.className === 'markall').hidden).toBe(true);
      expect(fresh.el.find((e) => e.className === 'markall').text()).toBe('Marcar todo como leído');
      v.dispose();
    });

    it('empty: Nothing new, count 0, no See more', async () => {
      store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: { 'app:c1': [1000, 1] } }));
      const { v, fresh } = await open({ chats: [chat(1)] });   // its one line was seen
      expect(fresh.el.text()).toContain('Nothing new.');
      expect(fresh.title).toBe('New0');
      expect(fresh.links).toEqual([]);
      v.dispose();
    });
  });

  it('a chat read on another device leaves New: the marks come by the stream Today holds', async () => {
    routes['/app/seen'] = { seen: {} };
    const { v, fresh } = await open({ chats: [chat(1)] });
    expect(fresh.title).toBe('New1');
    routes['/app/seen'] = { seen: { 'app:c1': [1000, 1] } };
    streams.find((s) => s.url.includes('seen=1')).onmessage({ data: JSON.stringify({ seen_changed: { marks: routes['/app/seen'].seen, chats: ['app:c1'] } }) });
    await flush();
    expect(fresh.el.find((e) => e.tagName === 'h2').text()).toBe('New0');
    v.dispose();
  });

  describe('What the beings did', () => {
    it('running first, then finished today (not yesterday), at most 5; the count of all; See all to #/work', async () => {
      const work = [task('r', 'running'), task('d1', 'done', { ended_ts: T - 60 * min }), task('d2', 'done', { ended_ts: T - 30 * min }), task('f', 'failed', { ended_ts: T - 90 * min }),
        task('d3', 'done', { ended_ts: T - 20 * min }), task('d4', 'done', { ended_ts: T - 10 * min }), task('old', 'done', { ended_ts: T - 30 * 60 * min })];
      const { v, did } = await open({ work });
      const rows = did.el.all((e) => /^work\b/.test(e.className));
      expect(did.title).toBe('What the beings did6');
      expect(rows).toHaveLength(5);
      expect(rows[0].text()).toContain('task r');
      expect(rows.map((r) => r.text()).join()).not.toContain('task old');
      expect(did.links).toEqual([['See all', '#/work']]);
      v.dispose();
    });

    it('a task told over {node_work} shows at once; empty: No background work, count 0', async () => {
      const { v, did } = await open();
      expect(did.el.text()).toContain('No background work.');
      expect(did.title).toBe('What the beings did0');
      streams.find((s) => s.url === '/app/events?node_work=1&seen=1').onmessage({ data: JSON.stringify({ node_work: task('n', 'running', { started_ts: T }) }) });
      expect(did.el.text()).toContain('task n');
      expect(did.el.find((e) => e.tagName === 'h2').text()).toBe('What the beings did1');
      v.dispose();
    });
  });

  it('a device the node refuses: the same error line as Pending and Work, no crash', async () => {
    routes['/app/chats'] = []; routes['/app/conversations'] = refused;
    vi.stubGlobal('fetch', vi.fn(async (url) => (url === '/app/pending' || url === '/app/node/work' || url === '/app/conversations' ? refused() : json([]))));
    const { todayView } = await import('../src/bridges/app-ui/today.js');
    const v = todayView();
    await flush();
    expect(document.getElementById('error').hidden).toBe(false);
    expect(document.getElementById('error').textContent).toBe('HTTP 403 — operator devices only');
    v.dispose();
  });

  it('the page serves today.js, routes #/today and the chats list\'s ⋮ goes to it', async () => {
    const dir = (f) => fileURLToPath(new URL(`../src/bridges/app-ui/${f}`, import.meta.url));
    expect(await readFile(dir('app.js'), 'utf8')).toMatch(/#\\\/today\$\/, \(\) => todayView\(\)/);
    routes['/app/status'] = { you: { role: 'operator' } }; routes['/app/chats'] = []; routes['/app/conversations'] = []; routes['/app/pending'] = [];
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    menuItem(v, 'Today').dispatchEvent(new Event('click'));
    expect(location.hash).toBe('#/today');
    v.dispose();
  });
});
