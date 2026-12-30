// app-ui-offline.test.mjs — the web UI from the phone's copies: the service worker (sw.js) serves the page's files from one
// version's complete set at once, and the last answer of each read when the node does not answer; the page shows a struck-out cloud (offline.js); when the node
// is back the views read again in place (egpt-back), with no reload; in the app, a line that cannot be sent is queued in the phone (egptNative.queueSend). With the
// node refusing or never answering, the list and the chats opened before are drawn from the worker's copies.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const SW = await readFile(new URL('../src/bridges/app-ui/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://node.example';
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

// sw.js in a sandbox with maps for its caches and a fake network. store: the answers' cache.
function worker(network, boxes = new Map()) {
  const listeners = {};
  const box = (name) => {
    if (!boxes.has(name)) boxes.set(name, new Map());
    const m = boxes.get(name), key = (k) => String(k.url ?? k);
    return { put: async (k, r) => { m.set(key(k), r); }, match: async (k) => m.get(key(k))?.clone(), keys: async () => [...m.keys()].map((url) => ({ url })), delete: async (k) => m.delete(key(k)) };
  };
  box('egpt-ui-v1');
  const store = boxes.get('egpt-ui-v1');
  const self = { location: new URL(`${ORIGIN}/app/ui/sw.js`), registration: { scope: `${ORIGIN}/app/ui/` }, clients: { claim: async () => {} }, skipWaiting: async () => {},
    addEventListener: (type, f) => { listeners[type] = f; } };
  // As in a browser: the cache opens after the page has had the chance to read the answer it was given.
  const open_ = async (name) => { await new Promise((r) => setImmediate(r)); return box(name); };
  const ctx = vm.createContext({ self, caches: { open: open_, keys: async () => [...boxes.keys()], delete: async (k) => boxes.delete(k) },
    fetch: network, URL, Response, Headers, Promise, AbortSignal, setTimeout, clearTimeout, Error, Number, Date, JSON, Set, Map, Math, String, Array, Object });
  vm.runInContext(SW, ctx);
  const wait = async (name) => { let done; listeners[name]({ waitUntil: (p) => { done = p; } }); await done; };
  const send = (req) => {
    let reply, waits = [];
    listeners.fetch({ request: req, respondWith: (p) => { reply = p; }, waitUntil: (p) => waits.push(p) });
    return { reply, waits };
  };
  const ask = async (path, { method = 'GET', headers = {} } = {}) => {
    const { reply, waits } = send(new Request(`${ORIGIN}${path}`, { method, headers }));
    const r = reply ? await reply : null;
    await Promise.all(waits);
    return r;
  };
  // A page being opened (a Request cannot be made with that mode outside a browser).
  const open = (path) => send({ url: `${ORIGIN}${path}`, method: 'GET', mode: 'navigate', headers: new Headers() });
  // The page opened, all it left running done: its text.
  const visit = async (path = '/app/ui/') => { const { reply, waits } = open(path); const text = await (await reply).text(); await Promise.all(waits); return text; };
  const get = async (path) => (await ask(path)).text();
  return { listeners, store, boxes, ask, send, open, visit, get, wait };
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

// A node serving one version's page: `n.v` it, `n.cut` a file it does not answer for, `n.down` none.
function node() {
  const n = { v: 'A', down: false, cut: null, asked: [] };
  n.fetch = async (req) => {
    const p = new URL(req.url ?? req).pathname;
    n.asked.push(p);
    if (n.down || p === n.cut) throw new TypeError('network down');
    const body = p === '/app/ui/' ? `page ${n.v}` : p === '/app/ui/app.js' ? `import './a.js'; // ${n.v}` : `${p.split('/').pop()} ${n.v}`;
    return new Response(body, { headers: { 'x-egpt-ui': n.v } });
  };
  return n;
}
const FILES = ['app.js', 'a.js', 'app.css'];
// A phone with version A installed; the node `n`.
async function installed() {
  const n = node(), w = worker(n.fetch);
  await w.wait('install');
  return { n, w };
}
const whole = async (w, v) => {
  for (const f of FILES) expect(await w.get(`/app/ui/${f}`), f).toContain(v);
};

describe('sw.js, the page\'s files', () => {
  it('come from the copy at once, without waiting for the node', async () => {
    const { n, w } = await installed();
    n.fetch = null;
    const hang = worker(() => new Promise(() => {}), w.boxes);
    expect(await (await hang.open('/app/ui/').reply).text()).toBe('page A');
    await whole(hang, 'A');
  });

  it('another version is downloaded whole behind the page, which stays on its own; the next opening has all of the new one', async () => {
    const { n, w } = await installed();
    n.v = 'B';
    await w.ask('/app/status');
    await flush();
    await whole(w, 'A');
    expect(await w.visit()).toBe('page B');
    await whole(w, 'B');
    expect([...w.boxes.keys()].filter((k) => k.startsWith('egpt-shell-'))).toEqual(['egpt-shell-B']);
  });

  it('a start is not held back by a newer version still coming: the set in hand at once, the new one at the next opening', async () => {
    const { n, w } = await installed();
    n.v = 'B';
    let release;
    const held = new Promise((r) => { release = r; });
    const slow = worker(async (req) => { if (String(req.url ?? req).endsWith('a.js')) await held; return n.fetch(req); }, w.boxes);
    await slow.send(new Request(`${ORIGIN}/app/status`)).reply;
    await flush();
    const { reply } = slow.open('/app/ui/');
    let got = null;
    reply.then(async (r) => { got = await r.text(); });
    await flush();
    expect(got).toBe('page A');
    release();
    await flush();
    expect(await slow.visit()).toBe('page B');
    await whole(slow, 'B');
  });

  it('a node lost halfway through the new version leaves the old one whole; it comes complete once the node is back', async () => {
    const { n, w } = await installed();
    n.v = 'B';
    n.cut = '/app/ui/a.js';
    await w.ask('/app/status');
    await flush();
    expect(await w.visit()).toBe('page A');
    await whole(w, 'A');
    n.cut = null;
    expect(await w.visit()).toBe('page A');
    expect(await w.visit()).toBe('page B');
    await whole(w, 'B');
  });

  it('a file of another version makes no set', async () => {
    const { n, w } = await installed();
    n.v = 'B';
    const mixed = worker(async (req) => (String(req.url ?? req).endsWith('a.js') ? new Response('c', { headers: { 'x-egpt-ui': 'C' } }) : n.fetch(req)), w.boxes);
    await mixed.ask('/app/status');
    expect(await mixed.visit()).toBe('page A');
    await whole(mixed, 'A');
  });

  it('what the worker knows outlives it: a restarted one opens the newest', async () => {
    const { n, w } = await installed();
    n.v = 'B';
    n.cut = '/app/ui/a.js';
    await w.ask('/app/status');
    n.cut = null;
    const restarted = worker(n.fetch, w.boxes);
    expect(await restarted.visit()).toBe('page A');
    expect(await restarted.visit()).toBe('page B');
  });

  it('a phone with no copy gets the node\'s page, and keeps a set for the next time', async () => {
    const n = node(), w = worker(n.fetch);
    expect(await w.visit()).toBe('page A');
    n.down = true;
    expect(await w.visit()).toBe('page A');
    await whole(w, 'A');
  });

  it('an older worker\'s copy of the page goes from the answers, the answers stay', async () => {
    const { w } = await installed();
    w.store.set(`${ORIGIN}/app/ui/app.js`, new Response('old'));
    w.store.set(`${ORIGIN}/app/chats`, new Response('kept'));
    await w.wait('activate');
    expect([...w.store.keys()]).toEqual([`${ORIGIN}/app/chats`]);
  });
});

describe('sw.js', () => {
  it('installs by fetching the page and every module it imports, and fails when one is missing', async () => {
    const w = worker(page());
    await w.wait('install');
    const set = [...w.boxes].find(([k]) => k.startsWith('egpt-shell-'))[1];
    expect([...set.keys()].map((u) => new URL(u).pathname).sort()).toEqual(['/app/ui/', '/app/ui/__complete', '/app/ui/a.js', '/app/ui/app.css', '/app/ui/app.js', '/app/ui/b.js', '/app/ui/c.js']);
    const bad = worker(async (u) => (String(u.url ?? u).endsWith('c.js') ? new Response('no', { status: 404 }) : page()(u)));
    await expect(bad.wait('install')).rejects.toThrow(/404/);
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

  it('leaves alone: writes, event streams, files, catch-up reads, the session, other origins and other paths', async () => {
    const w = worker(page());
    for (const p of ['/app/chats/x/events?since=3', '/app/files/f1', '/app/folder/file?conversation=a&path=b', '/app/chats/x/messages?since=7', '/app/ui/session', '/other']) expect(await w.ask(p), p).toBeNull();
    expect(await w.ask('/app/chats', { method: 'POST' })).toBeNull();
    expect(await w.ask('/app/chats/x/messages?since=0')).not.toBeNull();
    expect([...w.store.keys()].map((u) => new URL(u).pathname + new URL(u).search)).toEqual(['/app/chats/x/messages?since=0']);
  });

  it('an answer the page reads at once is still kept', async () => {
    let n = 0;
    const w = worker(async () => new Response(`v${++n}`));
    const { reply, waits } = w.send(new Request(`${ORIGIN}/app/chats`));
    await (await reply).text();
    await Promise.all(waits);
    expect(await w.store.get(`${ORIGIN}/app/chats`).text()).toBe('v1');
  });

  it('a node that never answers: the page and its files come from the copy at once, data after 6 s; a newer version known and not downloaded does not hold it', async () => {
    const { w } = await installed();
    w.store.set(`${ORIGIN}/app/status`, new Response('old'));
    const hang = worker(() => new Promise(() => {}), w.boxes);
    const got = [];
    const note = (name, reply) => reply.then(async (r) => got.push(`${name} ${await r.text()}`));
    note('page', hang.open('/app/ui/').reply);
    note('data', hang.send(new Request(`${ORIGIN}/app/status`)).reply);
    await flush();
    expect(got).toEqual(['page page A']);
    await vi.advanceTimersByTimeAsync(6000);
    await flush();
    expect(got).toEqual(['page page A', 'data old']);
    await (await hang.boxes.get('egpt-shell')).set(`${ORIGIN}/app/ui/__state`, new Response(JSON.stringify({ use: 'egpt-shell-A', latest: 'B' })));
    const again = worker(() => new Promise(() => {}), w.boxes);
    note('newer', again.open('/app/ui/').reply);
    await flush();
    expect(got[2]).toBe('newer page A');
  });

  it('searches and catch-ups are not kept; chats\' messages are counted apart from every other read', async () => {
    const w = worker(page());
    for (const p of ['/app/search?q=abc', '/app/notes?since=9']) expect(await w.ask(p), p).toBeNull();
    await w.ask('/app/chats/x/messages?since=0');
    for (let i = 0; i < 301; i++) await w.ask(`/app/folder?path=${i}`);
    expect(w.store.has(`${ORIGIN}/app/chats/x/messages?since=0`)).toBe(true);
    expect(w.store.has(`${ORIGIN}/app/folder?path=0`)).toBe(false);
    expect(w.store.size).toBe(301);
  });

  it('activation drops the caches of an older version', async () => {
    const w = worker(page(), new Map([['egpt-ui-v0', new Map()], ['other', new Map()]]));
    await w.wait('activate');
    expect([...w.boxes.keys()].sort()).toEqual(['egpt-ui-v1', 'other']);
  });
});

// The page side, on a small fake DOM.
class El extends EventTarget {
  constructor(tag) { super(); Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '' }); this.classList = { add: (c) => { this.className += ` ${c}`; }, remove() {}, toggle() {}, contains: (c) => this.className.split(' ').includes(c) }; }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); }
  getBoundingClientRect() { return { top: 0 }; }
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
  it('a copy from the worker shows the struck-out cloud with the last sync time in its tooltip; it asks the node, and says egpt-back when it answers, never reloading', async () => {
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
    const backs = vi.fn();
    win.addEventListener('egpt-back', backs);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backs).not.toHaveBeenCalled();
    net.up = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cloud.hidden).toBe(true);
    expect(backs).toHaveBeenCalledTimes(1);
    expect(loc.reload).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith('/app/status', expect.objectContaining({ headers: { 'X-Egpt-Live': '1' } }));
  });

  it('a gateway\'s 502 (the node restarting) is no answer: the cloud, no banner, back by itself in seconds; the node\'s own 502 says why', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Bad Gateway', { status: 502, headers: { 'Content-Type': 'text/plain' } })));
    const { api } = await import('../src/bridges/app-ui/api.js');
    const { header, showError, clearLost } = await import('../src/bridges/app-ui/dom.js');
    const cloud = header('Chats').find((e) => e.className === 'offline'), bar = document.getElementById('error');
    bar.hidden = true;
    await api('chats').catch(showError);
    expect([cloud.hidden, bar.hidden]).toEqual([false, true]);
    const backs = vi.fn();
    win.addEventListener('egpt-back', backs);
    fetch.mockImplementation(async () => json({}));
    await vi.advanceTimersByTimeAsync(3000);
    expect([cloud.hidden, backs.mock.calls.length]).toEqual([true, 1]);
    fetch.mockImplementation(async () => json({ error: 'not reacted: no' }, 502));
    await api('x').catch(showError);
    expect([bar.hidden, bar.textContent]).toEqual([false, 'HTTP 502 — not reacted: no']);
    clearLost();
    expect(bar.hidden).toBe(false);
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

describe('the node refusing or never answering: what the phone has', () => {
  const WA = 'whatsapp/x';
  const COPIES = {
    '/app/status': { you: { name: 'An', role: 'operator' } },
    '/app/chats': [{ id: 'app:e.1', title: 'Huerta', being: 'e', conversation: WA, surface: 'whatsapp', last_ts: 2 }],
    '/app/conversations': [{ conversation: WA, title: 'Huerta', surface: 'whatsapp', beings: [{ handle: 'e' }], last_ts: 2, chat: 'app:e.1' }, { conversation: 'signal/z', title: 'Zeta', surface: 'signal', beings: [{ handle: 'e' }], last_ts: 1, chat: null }],
    '/app/chats/app%3Ae.1/messages?since=0': { seq: 1, messages: [{ seq: 1, id: 'm1', from: 'Maria', text: 'regar temprano', ts: 1, done: true }] },
  };
  const never = () => new Promise(() => {});
  const refused = async () => { throw new TypeError('refused'); };
  const answers = async (url) => (url in COPIES ? json(COPIES[url]) : json({}, 404));
  const saved = (copies) => vi.stubGlobal('caches', { match: async (url) => { const k = Object.keys(copies).find((p) => p === url); return k ? json(copies[k]) : undefined; } });
  // The worker's part for a path with no copy: the request is the node's.
  const node = (how) => vi.stubGlobal('fetch', vi.fn(how));
  const shown = (e) => (typeof e === 'string' ? e : [e.textContent, ...e.kids.map(shown)].join(' '));
  const all = (e, p) => (e instanceof El ? [...(p(e) ? [e] : []), ...e.kids.flatMap((k) => all(k, p))] : []);
  async function list() {
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    return v;
  }
  async function chat(id = 'app:e.1') {
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView(id);
    await flush();
    return v;
  }
  const UNSAVED = 'This chat has not been saved on this phone.', NOTHING = 'Nothing saved on this phone yet. The node is not answering.';

  it('the list is drawn at once from the worker\'s copies when localStorage has none, with no wait for the node', async () => {
    for (const how of [never, refused]) {
      saved(COPIES);
      node(how);
      store.clear();
      const v = await list();
      expect(shown(v.el)).toContain('Huerta');
      expect(shown(v.el)).not.toContain('Loading…');
      v.dispose();
    }
  });

  it('nothing saved: said in plain words, at once when refused, after 8 s when nothing answers; a list that comes later replaces it', async () => {
    saved({});
    node(refused);
    let v = await list();
    expect(shown(v.el)).toContain(NOTHING);
    v.dispose();
    let release;
    const held = new Promise((r) => { release = r; });
    node(async (url) => { await held; return answers(url); });
    v = await list();
    expect(shown(v.el)).toContain('Loading…');
    window.dispatchEvent(new Event('egpt-count'));   // drawn again with nothing yet
    expect(shown(v.el)).not.toContain('No chats yet.');
    await vi.advanceTimersByTimeAsync(8000);
    expect(shown(v.el)).toContain(NOTHING);
    release();
    await flush();
    expect(shown(v.el)).toContain('Huerta');
    expect(shown(v.el)).not.toContain(NOTHING);
    v.dispose();
  });

  it('a chat opened before shows its messages at once; the node\'s answer adds what is new without doubling anything', async () => {
    saved(COPIES);
    let release;
    const held = new Promise((r) => { release = r; });
    const more = { seq: 2, messages: [...COPIES['/app/chats/app%3Ae.1/messages?since=0'].messages, { seq: 2, id: 'm2', from: 'Maria', text: 'y podar', ts: 2, done: true }] };
    node(async (url) => { await held; return url.endsWith('since=0') ? json(more) : answers(url); });
    const v = await chat();
    const rows = () => all(v.el, (e) => /^msg/.test(e.className)).length;
    expect(rows()).toBe(1);
    expect(shown(v.el)).toContain('Huerta');
    release();
    await flush();
    expect(rows()).toBe(2);
    expect(all(v.el, (e) => e.className.startsWith('net '))).toHaveLength(1);
    v.dispose();
  });

  it('a chat never opened says it is not saved here: at once when refused, after 8 s when nothing answers; the node\'s messages replace the line', async () => {
    saved({ '/app/chats': COPIES['/app/chats'] });
    let release;
    const held = new Promise((r) => { release = r; });
    node(async (url) => { await held; return answers(url); });
    let v = await chat();
    expect(shown(v.el)).not.toContain(UNSAVED);
    await vi.advanceTimersByTimeAsync(8000);
    expect(shown(v.el)).toContain(UNSAVED);
    release();
    await flush();
    expect(shown(v.el)).not.toContain(UNSAVED);
    expect(all(v.el, (e) => /^msg/.test(e.className))).toHaveLength(1);
    v.dispose();
    node(refused);
    v = await chat();
    expect(shown(v.el)).toContain(UNSAVED);
    v.dispose();
  });

  it('offline, a tap on a conversation with no chat says it is not saved here and sends nothing', async () => {
    saved(COPIES);
    node(refused);
    const v = await list();
    const row = all(v.el, (e) => e.tagName === 'button' && e.className === 'row').find((e) => shown(e).includes('Zeta'));
    fetch.mockClear();
    row.dispatchEvent(new Event('click'));
    await flush();
    expect(document.getElementById('error').textContent).toBe(UNSAVED);
    expect(fetch).not.toHaveBeenCalled();
    v.dispose();
  });

  // What the phone kept of the list: COPIES, and the two counts.
  const keepList = () => store.set('egpt-chats-cache', JSON.stringify({ chats: COPIES['/app/chats'], convs: COPIES['/app/conversations'], guest: false, beings: [], counts: { saved: 1, pending: 2 } }));

  it('the list kept on the phone paints whole in one go: the number on ⋮ and Saved in it', async () => {
    keepList();
    saved({});
    node(never);
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();   // no flush: the first frame
    expect(shown(all(v.el, (e) => e.className === 'icon menubtn')[0]).trim()).toContain('2');
    for (let k = 0; k < 2; k++) all(v.el, (e) => e.className === 'icon menubtn')[0].dispatchEvent(new Event('click'));   // this fake DOM starts a hidden menu as ''
    expect(all(v.el, (e) => e.className === 'sub').map((e) => shown(e).trim())).toContain('1');
    expect(shown(v.el)).toContain('Huerta');
    v.dispose();
  });

  it('the chats and conversations are asked without waiting for status; an answer that shows nothing else keeps the rows', async () => {
    keepList();
    saved({});
    let release;
    const held = new Promise((r) => { release = r; });
    node(async (url) => {
      if (url === '/app/status') { await held; return json(COPIES['/app/status']); }
      if (url === '/app/pending') return json([1, 2]);
      if (url.startsWith('/app/notes')) return json({ notes: [], now: 1 }, 500);
      return answers(url);
    });
    const v = await list();
    const asked = fetch.mock.calls.map(([u]) => u);
    expect(asked).toEqual(expect.arrayContaining(['/app/chats', '/app/conversations']));
    const rows = () => all(v.el, (e) => e.className.startsWith('row'));
    const before = rows();
    expect(before.length).toBeGreaterThan(0);
    release();
    await flush();
    expect(rows()).toHaveLength(before.length);
    rows().forEach((r, i) => expect(r).toBe(before[i]));
    v.dispose();
  });

  it('a chat names itself in the first frame, from the list the phone kept', async () => {
    keepList();
    saved(COPIES);
    node(never);
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:e.1');   // no flush
    expect(shown(v.el)).toContain('Huerta');
    v.dispose();
  });

  it('a chat\'s copy paints with its queued lines, the work running and the room of an image seen before', async () => {
    store.set('egpt-queued:app:e.1', JSON.stringify([{ id: 'ob-1', text: 'pendiente', ts: Date.now() }]));
    store.set('egpt-img-sizes', JSON.stringify({ F1: [272, 177] }));
    const path = '/app/chats/app%3Ae.1/messages?since=0';
    saved({ ...COPIES, [path]: { seq: 1, messages: [{ seq: 1, id: 'm1', from: 'Maria', text: '', ts: 1, done: true, file: { id: 'F1', name: 'a.png', mime: 'image/png', size: 3, ready: true } }] },
      '/app/node/work': [{ id: 't1', chat: { id: 'app:e.1' }, being: 'e', title: 'regar', state: 'running', started_ts: Date.now() }] });
    node(never);
    const v = await chat();
    console.log('DEBUG', all(v.el, (e) => /sending/.test(e.className)).length, JSON.stringify(all(v.el, (e) => e.className === 'md').map((e) => e.innerHTML)));
    expect(all(v.el, (e) => e.className === 'md').map((e) => e.innerHTML)).toEqual(['<p>pendiente</p>']);
    expect(shown(v.el)).toContain('1 running');
    expect(all(v.el, (e) => e.tagName === 'img')[0]).toMatchObject({ width: '272', height: '177' });
    v.dispose();
  });

  it('a probe that gets no answer is given up, not left to pile up', async () => {
    node(refused);
    const { api } = await import('../src/bridges/app-ui/api.js');
    await api('chats').catch(() => {});
    fetch.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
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

  describe('with a worker', () => {
    let sets;   // the caches: name → whether its set is complete
    beforeEach(() => {
      sets = { 'egpt-shell-v-old': true };
      vi.stubGlobal('caches', { keys: async () => Object.keys(sets), match: async (url, { cacheName }) => (url === '/app/ui/__complete' && sets[cacheName] ? {} : undefined) });
    });
    const pass = async (ms) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };

    it('the pill waits for the new version\'s set to be complete on the phone', async () => {
      sets['egpt-shell-v-new'] = false;
      await answered(served('v-new'));
      await pass(20_000);
      expect(pill.hidden).toBe(true);
      sets['egpt-shell-v-new'] = true;
      await pass(2000);
      expect(pill.hidden).toBe(false);
      expect(loc.reload).not.toHaveBeenCalled();
    });

    it('a set already complete, or none at all on the phone, shows it at once', async () => {
      sets['egpt-shell-v-new'] = true;
      await answered(served('v-new'));
      await flush();
      expect(pill.hidden).toBe(false);
      sets = {};
      await answered(served('v-newer'));
      await flush();
      expect(pill.hidden).toBe(false);
    });

    it('two deploys in a row: it stands for the latest', async () => {
      await answered(served('v-new'), served('v-newer'));
      sets['egpt-shell-v-new'] = true;
      await pass(4000);
      expect(pill.hidden).toBe(true);
      sets['egpt-shell-v-newer'] = true;
      await pass(2000);
      expect(pill.hidden).toBe(false);
    });

    it('while it waits the node is asked again (the worker retries then), and after 3 minutes the pill shows anyway', async () => {
      await answered(served('v-new'));
      fetch.mockClear();
      fetch.mockImplementation(async () => served('v-new'));
      await pass(36_000);
      expect(fetch.mock.calls.map(([u, i]) => [u, i.headers['X-Egpt-Live']])).toEqual([['/app/status', '1']]);
      await pass(142_000);
      expect(pill.hidden).toBe(true);
      await pass(2000);
      expect(pill.hidden).toBe(false);
      fetch.mockClear();
      await pass(60_000);
      expect(fetch).not.toHaveBeenCalled();
    });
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


describe('the node back: the view on screen reads again, nothing on it is lost', () => {
  const all = (e, p) => (e instanceof El ? [...(p(e) ? [e] : []), ...e.kids.flatMap((k) => all(k, p))] : []);
  const shown = (e) => (typeof e === 'string' ? e : [e.textContent, e.innerHTML, ...e.kids.map(shown)].join(' '));
  const input = (v, tag = 'input') => all(v.el, (e) => e.tagName === tag)[0];
  const type = (el, value) => { el.value = value; el.dispatchEvent(new Event('input')); };
  const backNow = async () => { win.dispatchEvent(new Event('egpt-back')); await flush(); };
  const node = (how) => vi.stubGlobal('fetch', vi.fn(how));
  const reads = (path) => fetch.mock.calls.filter(([u, i]) => u === path && i?.method !== 'POST').length;
  const ST = { you: { name: 'An', role: 'operator' }, beings: [{ handle: 'e' }] };

  it('the chats list with a search typed: one slow read, the node back, the same box, text and results, and no reload', async () => {
    let slow = true, title = 'Huerta';
    node(async (url) => {
      if (url === '/app/status') return json(ST);
      if (url === '/app/chats') return json([]);
      if (url === '/app/conversations') return json([{ conversation: 'signal/z', title, surface: 'signal', beings: [{ handle: 'e' }], last_ts: 1, chat: null }], 200, slow ? { 'x-egpt-cached-at': '1' } : {});
      if (url.startsWith('/app/search')) return json({ results: [], more: false, partial: false, scanned: 0, total: 0 });
      return json([]);
    });
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    const box = input(v);
    type(box, 'huer');
    slow = false;
    title = 'Huerta nueva';
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(loc.reload).not.toHaveBeenCalled();
    expect(input(v)).toBe(box);
    expect(box.value).toBe('huer');
    expect(shown(v.el)).toContain('Huerta nueva');
    v.dispose();
  });

  it('a chat opened while the node was silent gets its messages; what is typed stays; a queued line goes out once, under its id, in its own row', async () => {
    store.set('egpt-queued:app:egpt', JSON.stringify([{ id: 'ob-9', text: 'pendiente', ts: Date.now() }]));
    let up = false, taken = false;
    node(async (url, init = {}) => {
      if (!up) throw new TypeError('refused');
      if (init.method === 'POST') { taken = true; return json({ message: { seq: 2, id: 'm2', from: 'operator', text: 'pendiente', ts: 2, done: true } }); }
      if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E' }]);
      if (url === '/app/status') return json(ST);
      if (url.includes('/messages')) return json({ seq: taken ? 2 : 1, messages: [{ seq: 1, id: 'm1', from: 'Maria', text: 'regar', ts: 1, done: true }] });
      return json([]);
    });
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    const box = input(v, 'textarea');
    type(box, 'borrador');
    up = true;
    await backNow();
    await backNow();
    expect(input(v, 'textarea')).toBe(box);
    expect(box.value).toBe('borrador');
    expect(shown(v.el)).toContain('regar');
    const posts = fetch.mock.calls.filter(([, i]) => i?.method === 'POST');
    expect(posts.map(([, i]) => JSON.parse(i.body).id)).toEqual(['ob-9']);
    expect(store.has('egpt-queued:app:egpt')).toBe(false);
    v.dispose();
  });

  it('a line queued from this chat is sent again from the same row', async () => {
    let up = false;
    node(async (url, init = {}) => {
      if (init.method === 'POST') {
        if (!up) throw new TypeError('down');
        return json({ message: { seq: 2, id: 'm2', from: 'operator', text: 'hola', ts: 2, done: true } });
      }
      return json(url.includes('/messages') ? { seq: 0, messages: [] } : url === '/app/chats' ? [] : ST);
    });
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    type(input(v, 'textarea'), 'hola');
    all(v.el, (e) => e.className === 'send')[0].dispatchEvent(new Event('click'));
    await flush();
    const sending = () => all(v.el, (e) => e.className.startsWith('msg mine sending')).length;
    expect(sending()).toBe(1);
    up = true;
    await backNow();
    expect(sending()).toBe(0);
    expect(queued).toHaveLength(1);
    expect(fetch.mock.calls.filter(([, i]) => i?.method === 'POST').map(([, i]) => JSON.parse(i.body).id)).toEqual([expect.any(String), 'ob-1']);
    v.dispose();
  });

  it('New chat: the conversations are read again, the box and its filter stay', async () => {
    let doors = [{ conversation: 'signal/z', title: 'Zeta', surface: 'signal' }];
    node(async (url) => json(url === '/app/status' ? ST : doors));
    const { newChatView } = await import('../src/bridges/app-ui/chats.js');
    const v = newChatView('e');
    await flush();
    const box = input(v);
    type(box, 'ze');
    doors = [...doors, { conversation: 'signal/y', title: 'Zebra', surface: 'signal' }, { conversation: 'signal/x', title: 'Alfa', surface: 'signal' }];
    await backNow();
    expect(input(v)).toBe(box);
    expect(box.value).toBe('ze');
    expect(shown(v.el)).toContain('Zebra');
    expect(shown(v.el)).not.toContain('Alfa');
    v.dispose();
  });

  it('the views that keep themselves fresh, a folder and Saved read again at once; a view left no longer does', async () => {
    node(async (url) => json(url === '/app/status' ? ST : url.startsWith('/app/folder') ? { title: 'x', entries: [] } : url.startsWith('/app/notes') ? { notes: [], now: 1 } : []));
    const { devicesView } = await import('../src/bridges/app-ui/devices.js');
    const { nodeWorkView } = await import('../src/bridges/app-ui/work.js');
    const { folderView } = await import('../src/bridges/app-ui/folder.js');
    const { savedSection } = await import('../src/bridges/app-ui/saved.js');
    for (const [open, path] of [[devicesView, '/app/devices'], [nodeWorkView, '/app/node/work'], [() => folderView('signal/z'), '/app/folder?conversation=signal%2Fz&path='], [savedSection, '/app/status']]) {
      const v = open();
      await flush();
      const before = reads(path);
      await backNow();
      expect(reads(path), path).toBe(before + 1);
      v.dispose();
      await backNow();
      expect(reads(path), path).toBe(before + 1);
    }
  });

  it('a file that could not be read is read again; one on screen is left as it is', async () => {
    let up = false;
    node(async () => { if (!up) throw new TypeError('down'); return new Response('texto'); });
    const { reader } = await import('../src/bridges/app-ui/reader.js');
    const v = reader({ chatId: 'app:egpt', where: 'w', back: '#/', file: { id: 'f1', name: 'a.txt', size: 5, mime: 'text/plain' }, path: 'files/f1' });
    await flush();
    up = true;
    await backNow();
    expect(all(v.el, (e) => e.tagName === 'pre')[0].kids).toEqual(['texto']);
    const n = fetch.mock.calls.length;
    await backNow();
    expect(fetch.mock.calls.length).toBe(n);
    v.dispose();
  });
});

describe('only the probe says the node is back', () => {
  it('a live answer beside copies sets nothing reading again; the next probe does, once', async () => {
    const { api } = await import('../src/bridges/app-ui/api.js');
    const backs = vi.fn();
    win.addEventListener('egpt-back', backs);
    await api('chats');
    net.up = true;
    await api('chats');
    await api('chats');
    expect(backs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backs).toHaveBeenCalledTimes(1);
  });
});

describe('sw.js, the pictures', () => {
  const pic = (conversation, v) => `/app/avatar?conversation=${conversation}&v=${v}`;
  const image = (body, status = 200) => new Response(body, { status });

  it('served from the copy under its version, the node not asked again; a new version replaces the old; not among the answers', async () => {
    const asked = [];
    const w = worker(async (req) => { asked.push(new URL(req.url).search); return image(`pic ${new URL(req.url).searchParams.get('v')}`); });
    expect(await w.get(pic('a', '1'))).toBe('pic 1');
    expect(await w.get(pic('a', '1'))).toBe('pic 1');
    expect(asked).toHaveLength(1);
    expect(await w.get(pic('a', '2'))).toBe('pic 2');
    await w.get(pic('b', '1'));
    expect([...w.boxes.get('egpt-pics').keys()]).toEqual([`${ORIGIN}${pic('a', '2')}`, `${ORIGIN}${pic('b', '1')}`]);
    expect(w.store.size).toBe(0);
    await w.wait('activate');
    expect(w.boxes.has('egpt-pics')).toBe(true);
  });

  it('a refused one is not kept; bounded', async () => {
    const w = worker(async (req) => image('x', new URL(req.url).searchParams.get('conversation') === 'no' ? 404 : 200));
    await w.ask(pic('no', '1'));
    for (let i = 0; i <= 500; i++) await w.ask(pic(`c${i}`, '1'));
    const kept = [...w.boxes.get('egpt-pics').keys()];
    expect([kept.length, kept[0]]).toEqual([500, `${ORIGIN}${pic('c1', '1')}`]);
  });
});
