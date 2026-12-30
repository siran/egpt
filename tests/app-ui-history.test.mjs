// app-ui-history.test.mjs — a chat page and what is older than its panel: a page on scrolling up, a jump with its
// break, and what a lost connection says (chat.js; the node's side is app-history.test.mjs).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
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
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  before(...k) { const p = this.parentNode, i = p.kids.indexOf(this); p.kids.splice(i, 0, ...k); for (const x of k) x.parentNode = p; }
  prepend(...k) { this.kids.unshift(...k); for (const x of k) x.parentNode = this; }
  get offset() { const p = this.parentNode; return p ? p.kids.indexOf(this) * 100 : 0; }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  focus() {}
  getBoundingClientRect() { return { top: this.offset }; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  scrollTo() {}
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; streams.push(this); }
  close() { this.readyState = 2; }
}

const T = Date.UTC(2026, 11, 2, 14, 0, 0);
const CHAT = 'app:wren.bbbbbbbbbbbb';
const door = { id: CHAT, title: 'Demo', surface: 'whatsapp', conversation: 'whatsapp/demo@g.us', being: 'e' };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const line = (n) => ({ seq: n, id: `wm${n}`, wid: `m${n}`, from: 'Ana', name: 'Ana', text: `message ${n}`, ts: T + n * 60_000, done: true });
const lines = (a, b) => Array.from({ length: b - a }, (_, i) => line(a + i));
let answer, asked, store, streams, held;

beforeEach(() => {
  vi.resetModules();
  asked = []; store = new Map(); streams = []; held = lines(800, 810);
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('history', { state: null, pushState() {}, replaceState() {}, go() {}, back() {} });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url === '/app/status') return json({ node: 'kg', you: { name: 'x', role: 'operator' } });
    if (url.startsWith('/app/notes?')) return json({ notes: [], now: 1 });
    if (url === '/app/chats') return json([door]);
    if (url === `/app/chats/${encodeURIComponent(CHAT)}/messages?since=0`) return json({ seq: 900, messages: held });
    if (url.includes('/history?')) { const q = new URLSearchParams(url.split('?')[1]); asked.push(q); return answer(q); }
    if (url === '/app/node/work') return json([]);
    return json({ error: 'not found' }, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });
async function open(goto) {
  if (goto) store.set(`egpt-goto:${CHAT}`, JSON.stringify(goto));
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView(CHAT);
  await flush();
  const list = v.el.find((e) => e.className === 'messages');
  const scroller = v.el.find((e) => e.className === 'scroll chat-scroll');
  const rows = () => list.kids.filter((k) => k.classList.contains('msg'));
  // The texts in order, the break as '—'.
  const said = () => list.kids.filter((k) => k.classList.contains('msg') || k.classList.contains('gapmore'))
    .map((k) => (k.classList.contains('gapmore') ? '—' : k.find((e) => e.className === 'md').innerHTML.replace(/<[^>]+>/g, '').trim()));
  const scroll = async (top) => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); await flush(); };
  return { v, list, scroller, rows, said, scroll, days: () => list.kids.filter((k) => k.className === 'day').length };
}
const texts = (a, b) => lines(a, b).map((m) => m.text);

describe('older than the panel', () => {
  it('scrolling up near the top loads the page before, then the one before that, and stops at the first', async () => {
    answer = (q) => json(q.get('before') === '7.0' ? { messages: lines(780, 790), before: null } : { messages: lines(790, 800), before: '7.0' });
    const c = await open();
    await c.scroll(0);
    expect(JSON.parse(asked[0].get('upto'))).toMatchObject({ id: 'wm800', wid: 'm800', text: 'message 800' });
    expect(c.said()).toEqual(texts(790, 810));
    await c.scroll(0);
    await c.scroll(0);
    expect(asked.map((q) => q.get('before'))).toEqual([null, '7.0']);
    expect(c.said()).toEqual(texts(780, 810));
    expect(c.days()).toBe(1);
  });

  it('a jump far back shows a window over a break, which loads on until the two are one', async () => {
    answer = (q) => json(q.get('at') ? { target: 'wm100', messages: lines(95, 105), before: '1.0', after: '2.0' } : { messages: lines(105, 800), after: null });
    const c = await open({ wid: 'm100', ts: line(100).ts, who: 'Ana', mine: false, text: 'message 100', marks: [] });
    expect(c.said()).toEqual([...texts(95, 105), '—', ...texts(800, 810)]);
    expect(c.rows()[5].classList.contains('found')).toBe(true);
    expect(c.days()).toBe(2);
    c.list.find((e) => e.classList.contains('gapmore')).dispatchEvent(new Event('click'));
    await flush();
    expect(asked[1].get('after')).toBe('2.0');
    expect(c.said()).toEqual(texts(95, 810));
    expect(c.days()).toBe(1);
  });

  it('a near jump brings everything up to what is held, with no break', async () => {
    answer = () => json({ target: 'wm790', messages: lines(785, 800), before: '1.0', after: null });
    const c = await open({ wid: 'm790', ts: line(790).ts, who: 'Ana', mine: false, text: 'message 790', marks: [] });
    expect(c.said()).toEqual(texts(785, 810));
    expect(c.v.el.find((e) => e.className === 'foundbox').hidden).toBe(true);
  });

  it('a page that does not come is said once, quietly, and asked again only after leaving the top', async () => {
    answer = () => { throw new TypeError('offline'); };
    const c = await open();
    await c.scroll(0);
    await c.scroll(0);
    expect(asked).toHaveLength(1);
    expect(c.v.el.find((e) => e.className === 'toast').text()).toBe('Older messages could not be loaded.');
    await c.scroll(5000);
    await c.scroll(0);
    expect(asked).toHaveLength(2);
    expect(c.said()).toEqual(texts(800, 810));
  });

  it('a page still on its way when a jump is made is dropped, not put above the window', async () => {
    let late;
    const slow = new Promise((r) => { late = r; });
    held = [{ ...line(800), reply_to: { wid: 'm100', from: 'Ana', text: 'message 100', ts: line(100).ts } }, ...lines(801, 810)];
    answer = (q) => (q.get('at') ? json({ target: 'wm100', messages: lines(95, 105), before: '1.0', after: '2.0' }) : slow);
    const c = await open();
    await c.scroll(0);
    c.list.find((e) => e.className === 'quoted').dispatchEvent(new Event('click'));
    await flush();
    late(json({ messages: lines(790, 800), before: '7.0' }));
    await flush();
    expect(c.said()).toEqual([...texts(95, 105), '—', ...texts(800, 810)]);
  });
});

