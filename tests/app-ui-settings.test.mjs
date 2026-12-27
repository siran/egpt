// app-ui-settings.test.mjs — the web side of the app's Settings (src/bridges/app-ui/): a node page the app's Settings opened
// (egptNative.inSettings) goes Back to Settings (egptNative.closePage) and has no Work tabs; the Devices page lists the
// phones paired with the node (GET /app/devices); the phone's counter switch (egptNative.chatsCount) wins over the stored
// one, and the chats list is drawn again when the app says it changed ('egpt-count').
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '' });
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
let routes, deletes, native, win, store, ids;

beforeEach(() => {
  vi.resetModules();
  routes = {}; deletes = {}; store = new Map(); native = undefined;
  ids = { error: new El('div'), disconnected: new El('button') };
  win = new EventTarget();
  Object.defineProperty(win, 'egptNative', { get: () => native });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => (init?.method === 'DELETE' ? (url in deletes ? new Response(null, { status: 204 }) : json({ error: 'not found' }, 404)) : url in routes ? json(routes[url]) : json({ error: 'not found' }, 404))));
  vi.stubGlobal('EventSource', class { constructor() { this.readyState = 0; } close() {} });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a node page opened from the app\'s Settings', () => {
  const back = (v) => v.el.find((e) => e.tagName === 'a' && e.className === 'icon back');
  const tabs = (v) => v.el.find((e) => e.tagName === 'nav');
  async function heartbeats() {
    routes['/app/node/heartbeats'] = [];
    const { heartbeatsView } = await import('../src/bridges/app-ui/work.js');
    const v = heartbeatsView();
    await flush();
    return v;
  }

  it('Back asks the app to close the page (the link is not followed); the Work tabs are not drawn', async () => {
    native = { inSettings: () => true, closePage: vi.fn() };
    const v = await heartbeats();
    const click = new Event('click', { cancelable: true });
    back(v).dispatchEvent(click);
    expect(native.closePage).toHaveBeenCalledTimes(1);
    expect(click.defaultPrevented).toBe(true);
    expect(tabs(v)).toBeNull();
    v.dispose();
  });

  it('in a browser, an older app or the Chats tab: the link to #/ and the tabs, as before', async () => {
    for (const n of [undefined, {}, { inSettings: () => false, closePage: vi.fn() }]) {
      native = n;
      vi.resetModules();
      const v = await heartbeats();
      const click = new Event('click', { cancelable: true });
      back(v).dispatchEvent(click);
      expect([click.defaultPrevented, back(v).href, tabs(v) !== null]).toEqual([false, '#/', true]);
      v.dispose();
    }
  });
});

describe('the Devices page', () => {
  async function open() {
    const { devicesView } = await import('../src/bridges/app-ui/devices.js');
    const v = devicesView();
    await flush();
    return v;
  }
  const rows = (v) => v.el.all((e) => e.className === 'row flat').map((r) => r.text());

  it('lists each phone with its name and when it was last used; this phone says so', async () => {
    const now = Date.now();
    routes['/app/devices'] = [
      { device: 'Pixel 8', role: 'operator', created: new Date(now - 9e8).toISOString(), last_seen: new Date(now - 60_000).toISOString(), this: true },
      { device: 'guest:maria', role: 'guest', person: 'Maria', created: '2026-01-01T00:00:00.000Z', last_seen: '2026-01-02T10:00:00.000Z' },
    ];
    const v = await open();
    const [first, second] = rows(v);
    expect(first).toContain('Pixel 8');
    expect(first).toContain('this phone');
    expect(second).toContain('Maria');
    expect(second).toContain('guest');
    expect(v.el.find((e) => e.tagName === 'h1').text()).toBe('Devices');
    v.dispose();
  });

  it('Revoke asks first (naming the phone, and that this one must pair again), then deletes it and draws the list again', async () => {
    const now = new Date().toISOString();
    routes['/app/devices'] = [{ device: 'Pixel 8', role: 'operator', created: now, last_seen: now, this: true }, { device: 'wren test', role: 'operator', created: now, last_seen: now }];
    deletes['/app/devices/wren%20test'] = true; deletes['/app/devices/Pixel%208'] = true;
    const ask = vi.fn(() => false);
    vi.stubGlobal('window', Object.assign(win, { confirm: ask }));
    const v = await open();
    const revoke = (i) => v.el.all((e) => e.tagName === 'button' && e.text() === 'Revoke')[i];
    revoke(1).dispatchEvent(new Event('click'));
    await flush();
    expect(ask).toHaveBeenLastCalledWith(expect.stringContaining('wren test'));
    expect(fetch.mock.calls.filter(([, i]) => i?.method === 'DELETE')).toEqual([]);
    ask.mockReturnValue(true);
    routes['/app/devices'] = [routes['/app/devices'][0]];
    revoke(1).dispatchEvent(new Event('click'));
    await flush();
    expect(fetch.mock.calls.filter(([, i]) => i?.method === 'DELETE').map(([u]) => u)).toEqual(['/app/devices/wren%20test']);
    expect(rows(v)).toHaveLength(1);
    revoke(0).dispatchEvent(new Event('click'));
    expect(ask).toHaveBeenLastCalledWith(expect.stringMatching(/Pixel 8.*pair again/));
    v.dispose();
  });

  it('none, or an error: said, never blank', async () => {
    routes['/app/devices'] = [];
    let v = await open();
    expect(v.el.text()).toContain('No paired devices.');
    v.dispose();
    delete routes['/app/devices'];
    vi.resetModules();
    v = await open();
    expect([ids.error.hidden, ids.error.textContent]).toEqual([false, expect.stringContaining('404')]);
    v.dispose();
  });
});

describe('the counter', () => {
  it('the phone\'s switch (egptNative.chatsCount) wins; empty, absent or odd: the stored setting', async () => {
    const { countOn } = await import('../src/bridges/app-ui/unread.js');
    store.set('egpt-chats-count', 'off');
    native = { chatsCount: () => 'on' };
    expect(countOn()).toBe(true);
    store.set('egpt-chats-count', 'on');
    native = { chatsCount: () => 'off' };
    expect(countOn()).toBe(false);
    for (const n of [undefined, {}, { chatsCount: () => '' }, { chatsCount: () => 'maybe' }, { chatsCount: () => { throw new Error('x'); } }]) {
      native = n;
      store.set('egpt-chats-count', 'off');
      expect(countOn()).toBe(false);
      store.set('egpt-chats-count', 'on');
      expect(countOn()).toBe(true);
    }
  });

  it('the chats list is drawn again on egpt-count, and stops listening once disposed', async () => {
    routes['/app/status'] = { you: { name: 'x', role: 'operator' } };
    routes['/app/pending'] = [];
    routes['/app/chats'] = [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', last_ts: 5, in: [5] }];
    routes['/app/conversations'] = [];
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: { 'app:egpt': [0, 0] } }));
    native = { chatsCount: () => 'on' };
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    const badge = () => v.el.find((e) => e.className === 'strip').find((e) => /\bunread\b/.test(e.className));
    expect(badge().text()).toBe('1');
    native = { chatsCount: () => 'off' };
    win.dispatchEvent(new Event('egpt-count'));
    expect(badge().text()).toBe('');
    v.dispose();
    native = { chatsCount: () => 'on' };
    win.dispatchEvent(new Event('egpt-count'));
    expect(badge().text()).toBe('');
  });
});
