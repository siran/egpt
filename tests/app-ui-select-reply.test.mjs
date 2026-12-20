// app-ui-select-reply.test.mjs — the web UI's chat (src/bridges/app-ui/chat.js) on a small fake DOM: a hold on a bubble is the
// WebView's selection (no menu while it is held or once it selected); the menu opens on a hold that ends with nothing
// selected, or from ⋯; Quote of a selection lands in the composer as `> ` lines and keeps focus; a bubble holding a
// selection is not redrawn under it; Reply shows a strip, sends reply_to, and the bubble quotes its message.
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
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  focus() { focused = this; }
  getBoundingClientRect() { return { top: 0 }; }
  setSelectionRange(a, b) { this.caret = [a, b]; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; if (url.startsWith('/app/chats/')) streams.push(this); }
  close() { this.readyState = 2; }
}

const T = Date.UTC(2026, 11, 9, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const line = (seq, from, text, more = {}) => ({ seq, id: String(seq), from, text, ts: T, edited: false, done: true, ...more });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let routes, streams, posts, focused, selection, doc;

beforeEach(() => {
  vi.resetModules();
  streams = []; routes = {}; posts = []; focused = null; selection = null;
  const ids = { error: new El('div'), disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id], getSelection: () => selection });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (init.method === 'POST') { const body = JSON.parse(init.body); posts.push({ url, body }); return json({ message: line(90 + posts.length, 'operator', body.text, { id: `p${posts.length}`, ...(body.reply_to ? { reply_to: { id: body.reply_to, from: 'e', text: 'q' } } : {}) }) }); }
    return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404);
  }));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function open(messages, card = {}) {
  routes['/app/chats'] = [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', ...card }];
  routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:egpt');
  await flush();
  const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => k.classList?.contains('msg'));
  const menu = () => v.el.find((e) => e.className === 'pressmenu');
  const input = v.el.find((e) => e.tagName === 'textarea');
  const button = (label) => menu().find((e) => e.tagName === 'button' && e.text() === label);
  const click = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
  return { v, rows, menu, input, button, click, bubble: (i = 0) => rows()[i].find((e) => e.className === 'bubble'), push: (m) => streams.at(-1).onmessage({ data: JSON.stringify(m) }) };
}
const ptr = (el, type, x = 5, y = 5) => { const e = new Event(type, { cancelable: true }); Object.assign(e, { button: 0, clientX: x, clientY: y }); el.dispatchEvent(e); };
const selecting = (node, text) => ({ rangeCount: 1, isCollapsed: false, toString: () => text, getRangeAt: () => ({ commonAncestorContainer: node }), removeAllRanges() { selection = null; } });

describe('a hold on a bubble', () => {
  it('that the WebView turns into a selection opens no menu, while held or after; the Quote button is not covered', async () => {
    const t = await open([line(1, 'e', 'una frase larga')]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const md = t.bubble().find((e) => e.className === 'md');
    ptr(t.bubble(), 'pointerdown');
    vi.advanceTimersByTime(500);
    selection = selecting(md, 'frase');   // the native long-press selects at the same moment as PRESS_MS
    doc.dispatchEvent(new Event('selectionchange'));
    expect(t.menu().hidden).toBe(true);
    vi.advanceTimersByTime(300);
    ptr(t.bubble(), 'pointerup');
    expect(t.menu().hidden).toBe(true);
    expect(t.v.el.find((e) => e.className === 'quote').hidden).toBe(false);
  });

  it('that ends with nothing selected opens the menu (Reply, Quote message, Copy, reactions) on release, not before', async () => {
    const t = await open([line(1, 'e', 'una frase larga')]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ptr(t.bubble(), 'pointerdown');
    vi.advanceTimersByTime(600);
    expect(t.menu().hidden).toBe(true);
    ptr(t.bubble(), 'pointerup');
    expect(t.menu().hidden).toBe(false);
    expect(['Reply', 'Quote message', 'Copy'].map((l) => !!t.button(l))).toEqual([true, true, true]);
    expect(t.menu().find((e) => e.className === 'reactrow')).toBeTruthy();
  });

  it('a short press, or one that drifts, opens nothing; ⋯ in the meta line opens it', async () => {
    const t = await open([line(1, 'e', 'hola')]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ptr(t.bubble(), 'pointerdown');
    vi.advanceTimersByTime(200);
    ptr(t.bubble(), 'pointerup');
    ptr(t.bubble(), 'pointerdown');
    vi.advanceTimersByTime(300);
    ptr(t.bubble(), 'pointermove', 5, 60);
    vi.advanceTimersByTime(400);
    ptr(t.bubble(), 'pointerup');
    expect(t.menu().hidden).toBe(true);
    t.click(t.bubble().find((e) => e.className === 'more'));
    expect(t.menu().hidden).toBe(false);
  });
});

describe('Quote of a selection', () => {
  it('puts the passage in the composer as > lines, focused, caret after; the button goes; nothing is lost if the bubble is edited meanwhile', async () => {
    const t = await open([line(1, 'e', 'una frase\nlarga de dos líneas')]);
    const md = t.bubble().find((e) => e.className === 'md');
    selection = selecting(md, 'frase\nlarga');
    doc.dispatchEvent(new Event('selectionchange'));
    const quote = t.v.el.find((e) => e.className === 'quote');
    expect(quote.hidden).toBe(false);
    // an edit of the message (a reaction, a stream's update) comes while it is selected: the bubble is kept as is
    t.push(line(2, 'e', 'una frase\nlarga de dos líneas', { id: '1', reactions: [{ emoji: '👍', by: 'operator' }] }));
    expect(t.bubble().find((e) => e.className === 'md')).toBe(md);
    ptr(quote, 'pointerdown');
    selection = null;
    doc.dispatchEvent(new Event('selectionchange'));
    t.click(quote);
    expect(t.input.value).toBe('> frase\n> larga\n\n');
    expect(focused).toBe(t.input);
    expect(t.input.caret).toEqual([t.input.value.length, t.input.value.length]);
    expect(quote.hidden).toBe(true);
    // the selection gone, the edit it held back is drawn
    expect(t.rows()[0].find((e) => e.className.startsWith('reaction'))).toBeTruthy();
  });
});

describe('Reply', () => {
  it('Reply in the menu shows a strip with the sender and first line; sending posts reply_to once; the bubble quotes it', async () => {
    const t = await open([line(1, 'e', 'listo, ¿sigo?\nsegunda')]);
    t.click(t.bubble().find((e) => e.className === 'more'));
    t.click(t.button('Reply'));
    const strip = t.v.el.find((e) => e.className.includes('replystrip'));
    expect(strip.hidden).toBe(false);
    expect(strip.text()).toContain('e: listo, ¿sigo?');
    expect(strip.text()).not.toContain('segunda');
    expect(focused).toBe(t.input);
    t.input.value = 'sí';
    t.click(t.v.el.find((e) => e.className === 'send'));
    await flush();
    expect(posts.map((p) => p.body.reply_to)).toEqual(['1']);
    expect(posts[0].body.text).toBe('sí');
    expect(strip.hidden).toBe(true);
    expect(t.rows().at(-1).find((e) => e.className === 'quoted').text()).toContain('q');
    t.input.value = 'otra';
    t.click(t.v.el.find((e) => e.className === 'send'));
    await flush();
    expect(posts[1].body.reply_to).toBeUndefined();
  });

  it('✕ cancels it: the next line goes without reply_to', async () => {
    const t = await open([line(1, 'e', 'hola')]);
    t.click(t.bubble().find((e) => e.className === 'more'));
    t.click(t.button('Reply'));
    t.click(t.v.el.find((e) => e.className.includes('replystrip')).find((e) => e.className === 'x'));
    t.input.value = 'x';
    t.click(t.v.el.find((e) => e.className === 'send'));
    await flush();
    expect(posts[0].body.reply_to).toBeUndefined();
  });

  it('a door: Reply and the reactions are in the menu too', async () => {
    const t = await open([line(1, 'e', 'hola')], { conversation: 'wa:chat' });
    t.click(t.bubble().find((e) => e.className === 'more'));
    expect(t.button('Reply')).toBeTruthy();
    expect(t.button('👍')).toBeTruthy();
    expect(t.button('Quote message')).toBeTruthy();
  });
});
