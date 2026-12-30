// app-ui-saved-chat.test.mjs — saved messages inside a chat (chat.js, savedpanel.js): the mark on a saved bubble, and
// "Saved messages" in the dropdown under the chat's name.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuRow, choose, chatName } from './app-ui-menu.helper.mjs';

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
  focus() {}
  getBoundingClientRect() { return { top: 0 }; }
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
const WA = 'whatsapp/fam@g.us';
const CHAT = 'app:wren.bbbbbbbbbbbb';
const door = { id: CHAT, title: 'Familia', surface: 'whatsapp', conversation: WA, being: 'e' };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const line = (n, text, more = {}) => ({ seq: n, id: `wm${n}`, wid: `m${n}`, from: 'Maria', name: 'Maria', text, ts: T + n * 1000, done: true, ...more });
let notes, streams, calls, messages, card, hist, winKeys, copied;

beforeEach(() => {
  vi.resetModules();
  notes = new Map(); streams = []; calls = []; card = door; copied = [];
  messages = [line(1, 'la casa nueva'), line(2, 'el perro'), line(3, 'mañana a las ocho')];
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  const stack = [null];
  hist = { get state() { return stack.at(-1); }, pushState: (s) => stack.push(s), replaceState: (s) => { stack[stack.length - 1] = s; },
    go: vi.fn((n) => { stack.splice(stack.length + n); window.dispatchEvent(new Event('popstate')); }), back: vi.fn(() => hist.go(-1)) };
  vi.stubGlobal('history', hist);
  vi.stubGlobal('navigator', { clipboard: { writeText: async (s) => { copied.push(s); } } });
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url === '/app/status') return json({ node: 'wren', you: { name: 'x', role: 'operator' } });
    if (url.startsWith('/app/notes?')) return json({ notes: [...notes.values()], now: 1 });
    const id = /^\/app\/notes\/([^/]+)$/.exec(url)?.[1];
    if (id && (method === 'PUT' || method === 'DELETE')) {
      const cur = notes.get(id);
      const n = { ...cur, id, rev: (cur?.rev ?? 0) + 1, deleted: method === 'DELETE', updated: T, ...(body.body ? { body: body.body } : {}) };
      notes.set(id, n);
      return json({ note: n });
    }
    if (url === '/app/chats') return json([card]);
    if (url === `/app/chats/${encodeURIComponent(CHAT)}/messages?since=0`) return json({ seq: messages.length, messages });
    if (url === '/app/node/work') return json([]);
    return json({ error: 'not found' }, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function keep(m, chat = door, node = 'wren', text = m.text) {
  const { refOf, savedId, bodyOf } = await import('../src/bridges/app-ui/saved.js');
  const ref = refOf(chat, m, { node });
  const id = savedId(ref, text);
  notes.set(id, { id, rev: 1, deleted: false, updated: T, body: bodyOf(ref, text) });
  return id;
}
async function open() {
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView(CHAT);
  await flush();
  return v;
}
const click = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
const rows = (v) => v.el.find((e) => e.className === 'messages').kids.filter((k) => k.classList?.contains('msg'));
const marked = (v) => rows(v).map((r) => r.classList.contains('saved'));
const panel = (v) => v.el.find((e) => e.className === 'savedscrim');
const items = (v) => panel(v).all((e) => e.className === 'savedrow');
const itemText = (v) => items(v).map((r) => r.find((e) => e.className === 'savedtext').text());
const button = (row, label) => row.find((e) => e.tagName === 'button' && e['aria-label'] === label);
const change = () => { for (const s of streams) if (s.url.includes('notes=1')) s.onmessage({ data: JSON.stringify({ notes_changed: 2 }) }); };
async function openPanel(v) { choose(v, 'star'); await flush(); }

describe('the mark on a saved message', () => {
  it('is on the saved ones in the chat, matched by conversation whatever node or door saved it', async () => {
    await keep(messages[1], { ...door, id: 'app:mer.cccccccccccc' }, 'mer');
    const v = await open();
    expect(marked(v)).toEqual([false, true, false]);
    const star = rows(v)[1].find((e) => e.className === 'savedmark');
    expect([star.role, star['aria-label']]).toEqual(['img', 'Saved']);
  });
  it('comes and goes with Save and Unsave in the ⋯ menu, the bubble not redrawn', async () => {
    const v = await open();
    const bubble = rows(v)[0].find((e) => e.className === 'bubble');
    const tapMenu = async (label) => {
      click(bubble.find((e) => e.className === 'more'));
      click(v.el.find((e) => e.className === 'pressmenu').find((e) => e.tagName === 'button' && e.text() === label));
      await flush();
    };
    await tapMenu('Save');
    expect(marked(v)).toEqual([true, false, false]);
    await tapMenu('Unsave');
    expect(marked(v)).toEqual([false, false, false]);
    expect(rows(v)[0].find((e) => e.className === 'bubble')).toBe(bubble);
  });
  it('comes when another device saves, which the node\'s event stream tells', async () => {
    const v = await open();
    await keep(messages[2]);
    change();
    await flush();
    expect(marked(v)).toEqual([false, false, true]);
  });
  it('an own chat marks only what was saved on this node', async () => {
    card = { id: CHAT, title: 'Wren', surface: 'app', being: 'wren' };
    await keep(messages[0], card, 'mer');
    await keep(messages[1], card, 'wren');
    const v = await open();
    expect(marked(v)).toEqual([false, true, false]);
    await openPanel(v);
    expect(itemText(v)).toEqual(['el perro']);
  });
});

describe('Saved messages in the dropdown under the name', () => {
  it('is there only when this chat has any, with the count', async () => {
    await keep(line(9, 'de otro chat'), { ...door, conversation: 'whatsapp/otro@g.us' });
    const v = await open();
    expect(menuRow(v, 'star')).toBeUndefined();
    await keep(messages[0]);
    await keep(messages[2]);
    change();
    await flush();
    expect(menuRow(v, 'star').text()).toBe('Saved messages2');
  });
  it('opens a panel over the chat, newest first: who, when, the text', async () => {
    await keep(messages[0]);
    await keep(messages[2]);
    const v = await open();
    expect(panel(v).hidden).toBe(true);
    await openPanel(v);
    expect(panel(v).hidden).toBe(false);
    expect(itemText(v)).toEqual(['mañana a las ocho', 'la casa nueva']);
    expect(items(v)[0].find((e) => e.className === 'savedwho').text()).toMatch(/^Maria · .*\d\d:\d\d$/);
    expect(chatName(v)['aria-expanded']).toBe('false');
  });
  it('the copy button copies the text and says so', async () => {
    await keep(messages[0]);
    const v = await open();
    await openPanel(v);
    click(button(items(v)[0], 'Copy'));
    await flush();
    expect(copied).toEqual(['la casa nueva']);
    expect(v.el.find((e) => e.className === 'toast savedtoast').text()).toContain('Copied.');
  });
  it('the star unsaves, the bubble\'s mark goes, and Undo brings both back', async () => {
    await keep(messages[0]);
    const v = await open();
    await openPanel(v);
    click(button(items(v)[0], 'Unsave'));
    await flush();
    expect(items(v)).toHaveLength(0);
    expect(marked(v)).toEqual([false, false, false]);
    const toast = v.el.find((e) => e.className === 'toast savedtoast');
    click(toast.find((e) => e.className === 'link'));
    await flush();
    expect(itemText(v)).toEqual(['la casa nueva']);
    expect(marked(v)).toEqual([true, false, false]);
  });
  it('a list keeps its bullets and a voice note is named', async () => {
    messages = [line(1, '- agua\n- **pan**'), line(2, '', { file: { id: 'f1', name: 'v.ogg', mime: 'audio/ogg', size: 9 } })];
    await keep(messages[0]);
    await keep(messages[1], door, 'wren', '🎤 Voice note');
    const v = await open();
    await openPanel(v);
    expect(itemText(v)).toEqual(['🎤 Voice note', '• agua\n• pan']);
  });
  it('a tap on a row closes the panel and marks the message found', async () => {
    await keep(messages[1]);
    const v = await open();
    await openPanel(v);
    click(items(v)[0].find((e) => e.className === 'savedgo'));
    expect(panel(v).hidden).toBe(true);
    expect(rows(v)[1].classList.contains('found')).toBe(true);
    expect(hist.state).toBeNull();
  });
  it('a message with no text of its own is found by its id', async () => {
    card = { id: CHAT, title: 'Wren', surface: 'app', being: 'wren' };
    messages = [line(1, '', { wid: undefined, file: { id: 'f1', name: 'v.ogg', mime: 'audio/ogg', size: 9 } }), line(2, 'otra')];
    await keep(messages[0], card, 'wren', '🎤 Voice note');
    const v = await open();
    await openPanel(v);
    click(items(v)[0].find((e) => e.className === 'savedgo'));
    expect(rows(v)[0].classList.contains('found')).toBe(true);
  });
  it('a message older than the chat shows is shown on the card above, as from the Saved page', async () => {
    await keep(line(0, 'muy vieja'));
    const v = await open();
    await openPanel(v);
    click(items(v)[0].find((e) => e.className === 'savedgo'));
    await flush();
    const card_ = v.el.find((e) => e.className === 'foundbox');
    expect(card_.hidden).toBe(false);
    expect(card_.text()).toContain('muy vieja');
  });
  it('Escape, Android\'s Back, the browser\'s Back, the X and a tap outside close it', async () => {
    await keep(messages[0]);
    const v = await open();
    const closes = [
      () => document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })),
      () => expect(v.back()).toBe(true),
      () => hist.back(),
      () => click(button(panel(v), 'Close')),
      () => click(panel(v)),
    ];
    for (const close of closes) {
      await openPanel(v);
      expect(panel(v).hidden).toBe(false);
      close();
      expect(panel(v).hidden).toBe(true);
      expect(hist.state).toBeNull();
    }
    expect(v.back()).toBe(false);
  });
});
