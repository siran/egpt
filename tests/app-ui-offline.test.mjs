// app-ui-offline.test.mjs — the web UI offline: the service worker (sw.js) keeps the page's files and the last answer of
// each read and serves them when the node does not answer; the page shows a struck-out cloud (offline.js) and reloads
// when the node is back; in the app, a line that cannot be sent is queued in the phone (egptNative.queueSend).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const SW = await readFile(new URL('../src/bridges/app-ui/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://node.example';
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

// sw.js in a sandbox with a map for its cache and a fake network.
function worker(network) {
  const store = new Map(), listeners = {};
  const cache = {
    put: async (url, r) => { store.set(String(url), r); },
    match: async (url) => store.get(String(url))?.clone(),
    keys: async () => [...store.keys()].map((url) => ({ url })),
    delete: async (url) => store.delete(url),
  };
  const self = { location: new URL(`${ORIGIN}/app/ui/sw.js`), registration: { scope: `${ORIGIN}/app/ui/` }, clients: { claim: async () => {} }, skipWaiting: async () => {},
    addEventListener: (type, f) => { listeners[type] = f; } };
  const ctx = vm.createContext({ self, caches: { open: async () => cache, keys: async () => ['egpt-ui-v0', 'other'], delete: async (k) => { store.set(`deleted ${k}`, 1); } },
    fetch: network, URL, Response, Headers, Promise, setTimeout, clearTimeout, Error, Number, Set, Math, String, Array, Object });
  vm.runInContext(SW, ctx);
  const ask = async (path, { method = 'GET', headers = {} } = {}) => {
    const req = new Request(`${ORIGIN}${path}`, { method, headers });
    let reply, waits = [];
    listeners.fetch({ request: req, respondWith: (p) => { reply = p; }, waitUntil: (p) => waits.push(p) });
    const r = reply ? await reply : null;
    await Promise.all(waits);
    return r;
  };
  return { listeners, store, ask };
}
const down = async () => { throw new TypeError('network down'); };
const page = (extra = {}) => async (req) => {
  const p = new URL(req.url ?? req).pathname;
  if (p === '/app/ui/') return new Response('<script type="module" src="app.js"></script>', { headers: { 'Content-Type': 'text/html' } });
  if (p === '/app/ui/app.js') return new Response("import { a } from './a.js';\nconst b = import('./b.js');");
  if (p === '/app/ui/app.css') return new Response('body{}');
  if (p === '/app/ui/a.js') return new Response("export { x } from './c.js';");
  if (p === '/app/ui/b.js' || p === '/app/ui/c.js') return new Response('export const x = 1;');
  return extra[p]?.() ?? new Response(JSON.stringify({ at: p }), { headers: { 'Content-Type': 'application/json' } });
};

describe('sw.js', () => {
  it('installs by fetching the page and every module it imports, and fails when one is missing', async () => {
    const w = worker(page());
    let done;
    w.listeners.install({ waitUntil: (p) => { done = p; } });
    await done;
    expect([...w.store.keys()].map((u) => new URL(u).pathname).sort()).toEqual(['/app/ui/', '/app/ui/a.js', '/app/ui/app.css', '/app/ui/app.js', '/app/ui/b.js', '/app/ui/c.js']);
    const bad = worker(async (u) => (String(u).endsWith('c.js') ? new Response('no', { status: 404 }) : page()(u)));
    bad.listeners.install({ waitUntil: (p) => { done = p; } });
    await expect(done).rejects.toThrow(/404/);
  });

  it('a read is network first and kept with its time; when the node does not answer the copy comes, with that time', async () => {
    const w = worker(page());
    const live = await w.ask('/app/chats');
    expect(live.headers.has('x-egpt-cached-at')).toBe(false);
    expect(await live.json()).toEqual({ at: '/app/chats' });
    const offline = worker(down);
    for (const [k, v] of w.store) offline.store.set(k, v);
    const copy = await offline.ask('/app/chats');
    expect(await copy.json()).toEqual({ at: '/app/chats' });
    expect(Number(copy.headers.get('x-egpt-cached-at'))).toBeGreaterThan(0);
    await expect(offline.ask('/app/status')).rejects.toThrow('network down');   // never seen: no answer, as without the worker
  });

  it('a 5xx stands in for no answer when there is a copy; X-Egpt-Live always asks the node', async () => {
    let status = 200;
    const w = worker(async () => new Response('{"ok":true}', { status, headers: { 'Content-Type': 'application/json' } }));
    await w.ask('/app/status');
    status = 502;
    expect((await w.ask('/app/status')).status).toBe(200);
    expect((await w.ask('/app/status', { headers: { 'X-Egpt-Live': '1' } })).status).toBe(502);
  });

  it('the page is served from its copy when the node is gone', async () => {
    const off = worker(down);
    off.store.set(`${ORIGIN}/app/ui/`, new Response('<p>shell</p>'));
    expect(await (await off.ask('/app/ui/')).text()).toBe('<p>shell</p>');
  });

  it('leaves alone: writes, event streams, files, catch-up reads, the session, other origins and other paths', async () => {
    const w = worker(page());
    for (const p of ['/app/chats/x/events?since=3', '/app/files/f1', '/app/folder/file?conversation=a&path=b', '/app/chats/x/messages?since=7', '/app/ui/session', '/other']) expect(await w.ask(p), p).toBeNull();
    expect(await w.ask('/app/chats', { method: 'POST' })).toBeNull();
    expect(await w.ask('/app/chats/x/messages?since=0')).not.toBeNull();
    expect([...w.store.keys()].map((u) => new URL(u).pathname + new URL(u).search)).toEqual(['/app/chats/x/messages?since=0']);
  });

  it('activation drops the caches of an older version', async () => {
    const w = worker(page());
    let done;
    w.listeners.activate({ waitUntil: (p) => { done = p; } });
    await done;
    expect(w.store.has('deleted egpt-ui-v0')).toBe(true);
    expect(w.store.has('deleted other')).toBe(false);
  });
});

// The page side, on a small fake DOM.
class El extends EventTarget {
  constructor(tag) { super(); Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '' }); this.classList = { add: (c) => { this.className += ` ${c}`; }, remove() {}, toggle() {}, contains: (c) => this.className.split(' ').includes(c) }; }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = k; }
  remove() {}
  focus() {}
  find(p) { for (const k of this.kids) { if (!(k instanceof El)) continue; if (p(k)) return k; const f = k.find(p); if (f) return f; } return null; }
}
class FakeEventSource { static CLOSED = 2; constructor() { this.readyState = 0; } close() {} }
const json = (v, status = 200, headers = {}) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json', ...headers } });
let store, win, loc, net, queued;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  store = new Map();
  queued = [];
  net = { up: false, cached: true };
  loc = { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  win = Object.assign(new EventTarget(), { egptNative: { queueSend: (chat, text) => { queued.push([chat, text]); return `ob-${queued.length}`; } } });
  const ids = { error: Object.assign(new El('div'), { hidden: true }), disconnected: new El('button') };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (!net.up && !net.cached) throw new TypeError('down');
    if (init.method === 'POST' && !net.up) throw new TypeError('down');
    if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }], 200, net.up ? {} : { 'x-egpt-cached-at': String(Date.UTC(2026, 0, 1, 10, 5)) });
    if (url === '/app/status') {
      if (init.headers?.['X-Egpt-Live'] && !net.up) throw new TypeError('down');
      return json({ you: { name: 'An' } }, 200, net.up ? {} : { 'x-egpt-cached-at': '1' });
    }
    if (init.method === 'POST') return json({ message: { seq: 6, id: 'm1', from: 'operator', text: JSON.parse(init.body).text, ts: 1, edited: false, done: true } });
    return json({ seq: 5, messages: [] });
  }));
  vi.stubGlobal('navigator', { serviceWorker: { controller: {} } });
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the page offline', () => {
  it('a copy from the worker shows the struck-out cloud with the last sync time in its tooltip; it asks the node and reloads when it answers', async () => {
    const { api } = await import('../src/bridges/app-ui/api.js');
    const { header } = await import('../src/bridges/app-ui/dom.js');
    const bar = header('Chats');
    const cloud = bar.find((e) => e.className === 'offline');
    expect(cloud.hidden).toBe(true);
    await api('chats');
    expect(cloud.hidden).toBe(false);
    expect(cloud['aria-label']).toMatch(/^Offline — last synced \d\d:\d\d$/);
    expect(cloud.title).toBe(cloud['aria-label']);
    expect(cloud.find((e) => e['data-icon'] === 'cloud-off')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loc.reload).not.toHaveBeenCalled();
    net.up = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cloud.hidden).toBe(true);
    expect(loc.reload).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/app/status', expect.objectContaining({ headers: { 'X-Egpt-Live': '1' } }));
    loc.reload.mockClear();
  });

  it('without a worker a failure is only an error: no cloud, no polling', async () => {
    vi.stubGlobal('navigator', {});
    net.cached = false;
    const { api } = await import('../src/bridges/app-ui/api.js');
    const { header } = await import('../src/bridges/app-ui/dom.js');
    const cloud = header('x').find((e) => e.className === 'offline');
    expect((await api('chats').catch((x) => x)).status).toBe(0);
    expect(cloud.hidden).toBe(true);
    const calls = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch.mock.calls.length).toBe(calls);
  });

  it('no answer at all (no copy) also shows the cloud, and its error is not shown on the error line', async () => {
    net.cached = false;
    const { api } = await import('../src/bridges/app-ui/api.js');
    const { header, showError } = await import('../src/bridges/app-ui/dom.js');
    const cloud = header('x').find((e) => e.className === 'offline');
    const e = await api('chats').catch((x) => x);
    expect(e.status).toBe(0);
    expect(cloud.hidden).toBe(false);
    showError(e);
    expect(document.getElementById('error').hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    loc.reload.mockClear();
  });
});

describe('a line sent offline', () => {
  async function open() {
    net.cached = false;
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    net.cached = true;
    const v = chatView('app:egpt');
    await flush();
    const input = v.el.find((e) => e.tagName === 'textarea');
    const send = (text) => { input.value = text; v.el.find((e) => e.className === 'send').dispatchEvent(new Event('click')); };
    return { v, send, text: () => JSON.stringify(v.el.kids) };
  }
  const status = (v) => { const out = []; const walk = (e) => { for (const k of e.kids ?? []) { if (typeof k === 'string') out.push(k); else { if (k.textContent) out.push(k.textContent); walk(k); } } }; walk(v.el); return out.join('|'); };

  it('in the app it is queued in the phone, kept as sent (no draft left, no Retry), and kept for the chat until the node has it', async () => {
    const { v, send } = await open();
    send('hola');
    await flush();
    expect(queued).toEqual([['app:egpt', 'hola']]);
    expect(status(v)).toContain('queued, sends when back online');
    expect(status(v)).not.toContain('Retry');
    expect(store.has('egpt-draft:app:egpt')).toBe(false);
    expect(JSON.parse(store.get('egpt-queued:app:egpt'))).toMatchObject([{ id: 'ob-1', text: 'hola' }]);
    v.dispose();
  });

  it('on the next open the line is sent again under the same id, and leaves the queue once the node takes it', async () => {
    store.set('egpt-queued:app:egpt', JSON.stringify([{ id: 'ob-9', text: 'pendiente', ts: Date.now() }]));
    net.up = true;
    const { v } = await open();
    const post = fetch.mock.calls.find(([, i]) => i?.method === 'POST');
    expect(JSON.parse(post[1].body)).toMatchObject({ text: 'pendiente', id: 'ob-9' });
    expect(store.has('egpt-queued:app:egpt')).toBe(false);
    expect(queued).toEqual([]);
    v.dispose();
  });

  it('without the app (a browser) nothing changes: the error, Retry, and the draft kept', async () => {
    win.egptNative = undefined;
    const { v, send } = await open();
    send('hola');
    await flush();
    expect(status(v)).toContain('Retry');
    expect(store.get('egpt-draft:app:egpt')).toBe('hola');
    expect(store.has('egpt-queued:app:egpt')).toBe(false);
    v.dispose();
  });

  it('a line already queued stays queued while the node is down (no second copy in the phone)', async () => {
    store.set('egpt-queued:app:egpt', JSON.stringify([{ id: 'ob-9', text: 'pendiente', ts: Date.now() }]));
    const { v } = await open();
    expect(queued).toEqual([]);
    expect(status(v)).toContain('queued, sends when back online');
    v.dispose();
  });
});

describe('a newer UI on the node', () => {
  const served = (version, extra = {}) => new Response('[]', { headers: { 'Content-Type': 'application/json', ...(version ? { 'x-egpt-ui': version } : {}), ...extra } });
  let pill, meta;
  beforeEach(() => {
    pill = Object.assign(new El('button'), { hidden: true });
    meta = 'v-old';
    const byId = document.getElementById, view = new El('main');
    document.getElementById = (id) => ({ update: pill, view })[id] ?? byId(id);
    document.querySelector = (q) => (q === 'meta[name="egpt-ui"]' && meta != null ? { content: meta } : null);
  });
  async function answered(...answers) {
    const { api } = await import('../src/bridges/app-ui/api.js');
    for (const a of answers) { fetch.mockResolvedValueOnce(a); await api('chats'); }
  }

  it('another version shows the pill; the same one, or an answer without one, does not', async () => {
    await answered(served('v-old'), served(null));
    expect(pill.hidden).toBe(true);
    await answered(served('v-new'));
    expect(pill.hidden).toBe(false);
    await answered(served(null));
    expect(pill.hidden).toBe(false);
    await answered(served('v-old'));
    expect(pill.hidden).toBe(true);
    expect(loc.reload).not.toHaveBeenCalled();
  });

  it('an answer from the worker\'s copy is not the node\'s word', async () => {
    await answered(served('v-new', { 'x-egpt-cached-at': '1' }));
    expect(pill.hidden).toBe(true);
  });

  it('a page without the version (the meta empty or absent) checks nothing', async () => {
    meta = '';
    await answered(served('v-new'));
    meta = null;
    await answered(served('v-new'));
    expect(pill.hidden).toBe(true);
  });

  it('a tap disposes the view, then reloads', async () => {
    net.up = true;
    loc.hash = '#/chat/app%3Aegpt';
    vi.stubGlobal('navigator', {});
    await import('../src/bridges/app-ui/app.js');
    await flush();
    expect(pill.textContent).toBe('New version, tap to update');
    const removed = vi.spyOn(document, 'removeEventListener');
    let disposed = false;
    loc.reload.mockImplementation(() => { disposed = removed.mock.calls.some(([type]) => type === 'visibilitychange'); });
    pill.dispatchEvent(new Event('click'));
    expect(loc.reload).toHaveBeenCalledTimes(1);
    expect(disposed).toBe(true);
  });

  it('the disconnected pill wins: the stylesheet hides this one while that one shows, which comes first in the page', async () => {
    const file = (name) => readFile(new URL(`../src/bridges/app-ui/${name}`, import.meta.url), 'utf8');
    expect(await file('app.css')).toContain('#disconnected:not([hidden]) ~ #update { display: none; }');
    expect(await file('index.html')).toMatch(/id="disconnected"[^\n]*\n<button id="update" class="disconnected"/);
  });

  it('a chat whose stream dropped reads again when it reopens, so a restarted node is noticed', async () => {
    net.up = true;
    let es;
    vi.stubGlobal('EventSource', class extends FakeEventSource { constructor() { super(); es = this; } });
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    es.onopen();
    fetch.mockClear();
    es.onerror();
    fetch.mockResolvedValueOnce(served('v-new'));
    es.onopen();
    await flush();
    expect(fetch.mock.calls.map(([u]) => u)).toEqual(['/app/chats']);
    expect(pill.hidden).toBe(false);
    v.dispose();
  });
});

