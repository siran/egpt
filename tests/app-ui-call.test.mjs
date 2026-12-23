// app-ui-call.test.mjs — the chat header's call button (src/bridges/app-ui/chat.js): shown only in an app that has egptNative.startCall, only for a being's own chat (not a DM,
// a guest's or a door), and a tap hands the app the chat, its name, the being and its emoji.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    this.paused = true;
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
  play() { this.plays = (this.plays ?? 0) + 1; this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
  pause() { this.paused = true; }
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
  constructor(url) { this.url = url; this.readyState = 0; if (url.startsWith('/app/chats/')) streams.push(this); }   // the chat's own; its work's: app-ui-work
  close() { this.readyState = 2; }
}

const T = Date.UTC(2026, 11, 2, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const line = (seq, from, text, more = {}) => ({ seq, id: String(seq), from, text, ts: T, edited: false, done: true, ...more });
let routes, streams;

beforeEach(() => {
  vi.resetModules();
  streams = [];
  routes = {};
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url) => (url in routes ? json(routes[url]) : json({ error: 'not found' }, 404))));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

const CHAT = 'app:egpt';
async function open({ native, card = {}, role = 'operator' }) {
  window.egptNative = native;
  routes['/app/chats'] = [{ id: CHAT, title: 'egpt', being: 'egpt', emoji: '🐙', ...card }];
  routes[`/app/chats/${encodeURIComponent(CHAT)}/messages?since=0`] = { seq: 0, messages: [] };
  routes['/app/status'] = { you: { name: 'x', role } };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView(CHAT);
  await flush();
  return { v, call: v.el.find((e) => e.tagName === 'button' && e.title === 'Call') };
}
const shown = (b) => !!b && !b.hidden;

describe('the call button', () => {
  it('shows in an app that can call, and a tap passes the chat, its name, the being and its emoji', async () => {
    const startCall = vi.fn();
    const { v, call } = await open({ native: { startCall } });
    expect(shown(call)).toBe(true);
    call.dispatchEvent(new Event('click'));
    expect(startCall).toHaveBeenCalledWith(CHAT, 'egpt', 'egpt', '🐙', false);
    v.dispose();
  });

  it('is not there in a browser, or in an app without startCall', async () => {
    for (const native of [undefined, { speak() {} }]) {
      const { v, call } = await open({ native });
      expect(shown(call)).toBe(false);
      v.dispose();
    }
  });

  it('is not there in a DM, for a guest, or in a door', async () => {
    const native = { startCall: vi.fn() };
    for (const o of [{ card: { kind: 'dm', being: null } }, { role: 'guest' }, { card: { conversation: 'whatsapp/grp@g.us' } }]) {
      const { v, call } = await open({ native, ...o });
      expect(shown(call)).toBe(false);
      v.dispose();
    }
  });
});
