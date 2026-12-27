// app-ui-quote.test.mjs — the web UI's chat: a tap on a bubble's quote goes to its message and marks it, or says it is not
// there; beside a door's line, the person's picture, a being's emoji, else their letter. On a small fake DOM.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, top: 0, scrolls: [] });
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
  scrollTo(o) { this.scrolls.push(o); this.scrollTop = o.top; }
  getBoundingClientRect() { return { top: this.top }; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource { static CLOSED = 2; constructor(url) { if (url.startsWith('/app/chats/')) streams.push(this); } close() {} }

const T = Date.UTC(2026, 11, 9, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const line = (seq, from, text, more = {}) => ({ seq, id: `w${seq}`, wid: String(seq), from, text, ts: T + seq * 1000, edited: false, done: true, ...more });
const person = (seq, name, text, more = {}) => line(seq, name, text, { name, ...more });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let routes, streams, errorBar;

beforeEach(() => {
  vi.resetModules();
  streams = []; routes = {}; errorBar = new El('div');
  const doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: () => errorBar, getSelection: () => null });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { egptNative: { nodeBeings: () => JSON.stringify([{ node: 'x', beings: [{ handle: 'k', name: 'King Fake', emoji: '👑' }] }]) } }));
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url) => (url in routes ? json(routes[url]) : json({ error: 'not found' }, 404))));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function open(messages) {
  routes['/app/chats'] = [{ id: 'app:d', title: 'Club', being: 'e', emoji: '🐶', conversation: 'whatsapp/g', surface: 'whatsapp', group: true }];
  routes['/app/chats/app%3Ad/messages?since=0'] = { seq: Math.max(...messages.map((m) => m.seq)), messages };
  routes['/app/status'] = { you: { name: 'Op', role: 'operator' }, beings: [{ handle: 'wren', name: 'Wren', emoji: '🐦' }] };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:d');
  await flush();
  const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => k.classList?.contains('msg'));
  const quote = (i) => rows()[i].find((e) => e.classList.contains('quoted'));
  const click = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
  const avatar = (i) => rows()[i].kids.find((e) => e.classList.contains('avatar'));
  return { v, rows, quote, click, avatar, scroller: v.el.find((e) => e.classList.contains('chat-scroll')), found: v.el.find((e) => e.className === 'foundbox'),
    push: (m) => streams.at(-1).onmessage({ data: JSON.stringify(m) }) };
}

describe('the quote in a bubble', () => {
  it('is a button; a tap scrolls to the message it answers, by its id or the chat\'s, and marks it for a moment', async () => {
    const t = await open([person(1, 'Ada', 'first'), person(2, 'Bo', 'two', { reply_to: { id: 'w1', from: 'Ada', text: 'first' } }),
      person(3, 'Cy', 'three', { reply_to: { wid: '2', from: 'Bo', text: 'two' } })]);
    expect([t.quote(1).tagName, t.quote(1).type, t.quote(1).title]).toEqual(['button', 'button', 'Go to the quoted message']);
    Object.assign(t.scroller, { scrollHeight: 2000, clientHeight: 300 });
    t.rows()[0].top = 500;
    t.rows()[1].top = 900;
    vi.useFakeTimers();
    t.click(t.quote(1));
    expect(t.scroller.scrolls).toEqual([{ top: 400, behavior: 'smooth' }]);
    expect(t.rows()[0].classList.contains('found')).toBe(true);
    t.scroller.scrollTop = 0;
    t.click(t.quote(2));
    expect(t.scroller.scrolls.at(-1).top).toBe(800);
    expect(t.rows().map((r) => r.classList.contains('found'))).toEqual([false, true, false]);
    vi.advanceTimersByTime(3000);
    expect(t.rows()[1].classList.contains('found')).toBe(false);
  });

  it('one the page has not got: what the node said of it, as an older search result; nothing said, a line', async () => {
    const t = await open([person(1, 'Ada', 'a', { reply_to: { wid: 'old', from: 'Bo', text: 'long ago', ts: T - 86_400_000 } }),
      person(2, 'Ada', 'b', { reply_to: { wid: 'gone' } })]);
    t.click(t.quote(0));
    expect(t.found.hidden).toBe(false);
    expect(t.found.text()).toContain('Older than this chat shows · Bo');
    expect(t.found.text()).toContain('long ago');
    expect(errorBar.textContent).toBe('');
    t.click(t.quote(1));
    expect(errorBar.textContent).toBe('The quoted message is not in this chat.');
    expect(t.scroller.scrolls).toEqual([]);
  });
});

describe('beside a line in a group', () => {
  it('the person\'s picture, their letter until it loads; none: the letter; a being of any linked node: its emoji', async () => {
    const t = await open([person(1, 'Ada', 'hi', { pic: 'v1' }), person(2, 'Bo', 'yo'), person(3, 'Account', '👑 King Fake: hail', { pic: 'v2' }),
      person(4, 'Account', '🐦 Wren: chirp', { pic: 'v2' }), line(5, 'e', 'ok', { emoji: '🐶' })]);
    const img = t.avatar(0).find((e) => e.tagName === 'img');
    expect(img.src).toBe('/app/avatar?conversation=whatsapp%2Fg&person=Ada&v=v1');
    expect(t.avatar(0).text()).toBe('A');
    img.dispatchEvent(new Event('load'));
    expect(t.avatar(0).text()).toBe('');
    expect([1, 2, 3, 4].map((i) => [t.avatar(i).text(), !!t.avatar(i).find((e) => e.tagName === 'img')])).toEqual([['B', false], ['👑', false], ['🐦', false], ['🐶', false]]);
    expect(t.rows()[3].classList.contains('cont')).toBe(false);   // two beings through one account: each its own
  });

  it('a redraw keeps the picture\'s element', async () => {
    const t = await open([person(1, 'Ada', 'hi', { pic: 'v1' })]);
    const was = t.avatar(0);
    t.push(person(1, 'Ada', 'hi', { pic: 'v1', seq: 2, reactions: [{ emoji: '👍', by: 'Op' }] }));
    expect(t.avatar(0)).toBe(was);
  });
});
