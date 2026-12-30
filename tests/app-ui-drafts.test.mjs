// app-ui-drafts.test.mjs — the web UI (src/bridges/app-ui/) across a node restart, on a small fake DOM: the composer's
// draft is in localStorage until the node takes the text; a 401 asks the app to renew the session (one renewal at a
// time) and retries; the page never reloads by itself; no renewal: the Disconnected banner.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = k; }
  remove() {}
  focus() {}
  find(p) {
    for (const k of this.kids) {
      if (!(k instanceof El)) continue;
      if (p(k)) return k;
      const f = k.find(p);
      if (f) return f;
    }
    return null;
  }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; if (url.startsWith('/app/chats/')) streams.push(this); }   // the chat's own; its work's: app-ui-work
  close() { this.readyState = 2; }
}

const KEY = 'egpt-draft:app:egpt';
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let store, banner, renewals, fresh, postReply, streams, doc, win, loc;
const node = vi.fn(async (url, init = {}) => {
  if (!fresh) return json({ error: 'unauthorized' }, 401);
  if (init.method === 'POST') return postReply(JSON.parse(init.body));
  if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
  if (url === '/app/node/work') return json([]);
  return json({ seq: 5, messages: [] });
});

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  store = new Map();
  banner = Object.assign(new El('button'), { hidden: true });
  renewals = 0;
  fresh = true;
  streams = [];
  node.mockClear();
  postReply = (b) => json({ message: { seq: 6, id: 'm1', from: 'operator', text: b.text, ts: Date.now(), edited: false, done: true } });
  const ids = { error: new El('div'), disconnected: banner };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] });
  win = Object.assign(new EventTarget(), { egptNative: { renewSession: () => { renewals++; } } });
  loc = { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  expect(loc.reload).not.toHaveBeenCalled();
  expect(loc.replace).not.toHaveBeenCalled();
  expect(loc.assign).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function open() {
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:egpt');
  await flush();
  const button = (text) => v.el.find((e) => e.tagName === 'button' && e.kids.includes(text));
  const input = v.el.find((e) => e.tagName === 'textarea');
  const type = (text) => { input.value = text; input.dispatchEvent(new Event('input')); };
  const send = () => v.el.find((e) => e.className === 'send').dispatchEvent(new Event('click'));
  return { v, input, type, send, button };
}

describe('Enter in the box', () => {
  it('with a mouse it sends, Shift+Enter does not; set to Ctrl+Enter, only that sends; on a phone neither', async () => {
    const { composer, setSendKey } = await import('../src/bridges/app-ui/composer.js');
    const onSend = vi.fn(), box = composer({ key: 'k', label: 'x', onSend });
    const sends = (mods = {}) => { onSend.mockClear(); const e = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', ...mods }); box.input.dispatchEvent(e); expect(e.defaultPrevented).toBe(onSend.mock.calls.length > 0); return onSend.mock.calls.length; };
    expect([sends(), sends({ ctrlKey: true })]).toEqual([0, 0]);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect([sends(), sends({ shiftKey: true }), sends({ ctrlKey: true })]).toEqual([1, 0, 1]);
    setSendKey('ctrl');
    expect([sends(), sends({ shiftKey: true }), sends({ ctrlKey: true }), sends({ metaKey: true })]).toEqual([0, 0, 1, 1]);
    box.dispose();
  });
});

describe('drafts', () => {
  it('a chat opens with its draft; typing is saved after 300 ms, at once on hide, pagehide and leaving the chat', async () => {
    store.set(KEY, 'a long message');
    const { v, input, type } = await open();
    expect(input.value).toBe('a long message');
    type('a long message, longer');
    await vi.advanceTimersByTimeAsync(299);
    expect(store.get(KEY)).toBe('a long message');
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(KEY)).toBe('a long message, longer');
    type('hidden');
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(store.get(KEY)).toBe('hidden');
    doc.hidden = false;
    type('pagehide');
    win.dispatchEvent(new Event('pagehide'));
    expect(store.get(KEY)).toBe('pagehide');
    type('left');
    v.dispose();
    expect(store.get(KEY)).toBe('left');
  });

  it('a sent text stays the draft until the node takes it: kept on failure, cleared by a good retry, a new draft kept', async () => {
    const { input, type, send, button } = await open();
    postReply = () => json({ error: 'down' }, 502);
    type('hola');
    send();
    expect(input.value).toBe('');
    expect(store.get(KEY)).toBe('hola');
    await flush();
    expect(button('Retry')).toBeTruthy();
    expect(store.get(KEY)).toBe('hola');
    type('y');
    await vi.advanceTimersByTimeAsync(300);
    expect(store.get(KEY)).toBe('hola\n\ny');
    postReply = (b) => json({ message: { seq: 6, id: 'm1', from: 'operator', text: b.text, ts: Date.now(), edited: false, done: true } });
    button('Retry').dispatchEvent(new Event('click'));
    await flush();
    expect(store.get(KEY)).toBe('y');
    type('');
    await vi.advanceTimersByTimeAsync(300);
    expect(store.has(KEY)).toBe(false);
  });

  it('Discard drops a failed text from the draft', async () => {
    const { type, send, button } = await open();
    postReply = () => json({ error: 'down' }, 502);
    type('tirar');
    send();
    await flush();
    button('Discard').dispatchEvent(new Event('click'));
    expect(store.has(KEY)).toBe(false);
  });
});

describe('a lost session', () => {
  it('a 401 asks the app once for a new session; on egpt-session each call is retried', async () => {
    const { api } = await import('../src/bridges/app-ui/api.js');
    fresh = false;
    const a = api('chats'), b = api('status');
    await flush();
    expect(renewals).toBe(1);
    fresh = true;
    win.dispatchEvent(new Event('egpt-session'));
    expect(await a).toEqual([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
    expect(await b).toEqual({ seq: 5, messages: [] });
    expect(node).toHaveBeenCalledTimes(4);
    expect(banner.hidden).toBe(true);
  });

  it('a 401 that arrives after the session was already renewed is retried at once, with no other renewal', async () => {
    const { api } = await import('../src/bridges/app-ui/api.js');
    let answer;
    node.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const a = api('chats');
    win.dispatchEvent(new Event('egpt-session'));   // the app's own exchange, beside the page's first read
    answer(new Response('{"error":"unauthorized"}', { status: 401 }));
    expect(await a).toEqual([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
    expect([renewals, banner.hidden]).toEqual([0, true]);
  });

  it('no answer within 10 s: the 401 stands and the banner shows; a later 401 asks again, renewed hides it', async () => {
    const { api } = await import('../src/bridges/app-ui/api.js');
    fresh = false;
    const a = api('chats').catch((e) => e);
    await flush();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(banner.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect((await a).status).toBe(401);
    expect(banner.hidden).toBe(false);
    const b = api('chats');
    await flush();
    expect(renewals).toBe(2);
    fresh = true;
    win.dispatchEvent(new Event('egpt-session'));
    await b;
    expect(banner.hidden).toBe(true);
  });

  it('no app (a browser), or still 401 once renewed: the banner, no loop', async () => {
    const { api } = await import('../src/bridges/app-ui/api.js');
    fresh = false;
    const a = api('chats').catch((e) => e);
    await flush();
    win.dispatchEvent(new Event('egpt-session'));
    expect((await a).status).toBe(401);
    expect(renewals).toBe(1);
    expect(node).toHaveBeenCalledTimes(2);
    expect(banner.hidden).toBe(false);
    banner.hidden = true;
    win.egptNative = undefined;
    expect((await api('chats').catch((e) => e)).status).toBe(401);
    expect(node).toHaveBeenCalledTimes(3);
    expect(banner.hidden).toBe(false);
  });

  it('a chat\'s stream refused after a restart: renewed, what was missed is read, the stream resumes from the last seq; the composer is untouched', async () => {
    const { input, type } = await open();
    expect(streams.at(-1).url).toBe('/app/chats/app%3Aegpt/events?since=5');
    type('a half-typed message');
    fresh = false;
    const es = streams.at(-1);
    es.readyState = FakeEventSource.CLOSED;
    es.onerror();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(renewals).toBe(1);
    fresh = true;
    win.dispatchEvent(new Event('egpt-session'));
    await flush();
    expect(streams).toHaveLength(2);
    expect(streams[1].url).toBe('/app/chats/app%3Aegpt/events?since=5');
    expect(input.value).toBe('a half-typed message');
    expect(banner.hidden).toBe(true);
  });
});

describe('the message box is as tall as its text', () => {
  it('shows a scrollbar only past its tallest', async () => {
    const { composer } = await import('../src/bridges/app-ui/composer.js');
    const { input } = composer({ key: 'k', label: 'Message', onSend() {} });
    const typed = (scrollHeight) => {
      Object.assign(input, { scrollHeight, clientHeight: 38, offsetHeight: 40 });
      input.dispatchEvent(new Event('input'));
      return [input.style.height, input.style.overflowY];
    };
    expect(typed(38)).toEqual(['40px', 'hidden']);
    expect(typed(120)).toEqual(['122px', 'hidden']);
    expect(typed(400)).toEqual(['160px', 'auto']);
    expect(typed(38)).toEqual(['40px', 'hidden']);
  });
});
