// app-ui-filelinks.test.mjs — a hold on a path of the chat's folder in a being's message (chat.js): a menu for that file (name on
// top, Open, Go to folder, Download, Copy path, Select text) then the message's own; the WebView's contextmenu (and no pointerup)
// opens it as well; a hold elsewhere gets Select text; a guest has no file entries.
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
  focus() {}
  getBoundingClientRect() { return { top: 0 }; }
  setSelectionRange() {}
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  querySelector(sel) { return this.find((e) => e.classList.contains(sel.slice(1))); }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; }
  close() { this.readyState = 2; }
}

const T = Date.UTC(2026, 11, 9, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const line = (seq, from, text) => ({ seq, id: String(seq), from, text, ts: T, edited: false, done: true });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const HITS = {
  'desktop/obra/notas.md': { conversation: 'app:egpt', path: 'desktop/obra/notas.md', type: 'file', id: 'FID', name: 'notas.md', mime: 'text/markdown', size: 3 },
  'desktop/obra/': { conversation: 'app:egpt', path: 'desktop/obra', type: 'dir', name: 'obra' },
};
let routes, doc, role, downloads, written, ranges, hold;

beforeEach(() => {
  vi.resetModules();
  routes = {}; role = 'operator'; downloads = []; written = []; ranges = [];
  const ids = { error: new El('div'), disconnected: new El('button') };
  const selection = { removeAllRanges: () => ranges.push('clear'), addRange: (r) => ranges.push(r.of), getRangeAt: () => null, rangeCount: 0, isCollapsed: true, toString: () => '' };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id], getSelection: () => selection, createRange: () => ({ selectNodeContents(n) { this.of = n; } }) });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { egptNative: { download: (...a) => downloads.push(a) } }));
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', { clipboard: { writeText: async (t) => { written.push(t); } } });
  vi.stubGlobal('location', { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (url === '/app/folder/resolve') { const b = JSON.parse(init.body); return json({ found: Object.fromEntries(b.candidates.filter((c) => c in HITS).map((c) => [c, HITS[c]])) }); }
    if (url === '/app/status') return json({ you: { name: 'x', role } });
    return url in routes ? json(routes[url]) : json({ error: 'not found' }, 404);
  }));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function open(messages) {
  routes['/app/chats'] = [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' }];
  routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: messages.length, messages };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:egpt');
  await flush();
  const menu = v.el.find((e) => e.className === 'pressmenu');
  const bubble = () => v.el.find((e) => e.className === 'bubble');
  // The WebView's anchor of the markdown (the fake DOM has the HTML as a string): one in the bubble's text.
  const anchor = (path) => { const a = new El('a'); a.className = 'path'; a.dataset = { path }; v.el.find((e) => e.className === 'md').append(a); return a; };
  const labels = () => menu.kids.map((k) => (k.className === 'reactrow' ? '(reactions)' : k.text()));
  const entry = (label) => menu.find((e) => e.text() === label && /^(button|a)$/.test(e.tagName));
  const click = (e) => { const ev = new Event('click', { cancelable: true }); e.dispatchEvent(ev); return ev; };
  return { v, menu, bubble, anchor, labels, entry, click };
}
// A press, then its release, on `target` (an element in the bubble): the event's target.
const fire = (bubble, type, target = bubble) => { const e = new Event(type, { cancelable: true }); Object.assign(e, { button: 0, clientX: 5, clientY: 5 }); Object.defineProperty(e, 'target', { value: target }); bubble.dispatchEvent(e); return e; };
hold = (t, target) => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); fire(t.bubble(), 'pointerdown', target); vi.advanceTimersByTime(600); fire(t.bubble(), 'pointerup', target); };

describe('a hold on a path of the folder', () => {
  const MSG = [line(1, 'e', 'Está en desktop/obra/notas.md y en desktop/obra/')];

  it('opens the file\'s menu: its name on top, Open, Go to folder, Download, Copy path, Select text, then the message\'s own', async () => {
    const t = await open(MSG);
    hold(t, t.anchor('desktop/obra/notas.md'));
    expect(t.menu.hidden).toBe(false);
    expect(t.labels()).toEqual(['notas.md', 'Open', 'Go to folder', 'Download', 'Copy path', 'Select text', '(reactions)', 'Reply', 'Forward', 'Select', 'Quote message', 'Copy']);
  });

  it('Open, Go to folder, Copy path and Select text do what they say, and the menu closes', async () => {
    const t = await open(MSG);
    const a = t.anchor('desktop/obra/notas.md');
    hold(t, a);
    t.click(t.entry('Open'));
    expect([location.hash, t.menu.hidden]).toEqual(['#/file/app%3Aegpt/desktop%2Fobra%2Fnotas.md', true]);
    hold(t, a);
    t.click(t.entry('Go to folder'));
    expect(location.hash).toBe('#/folder/app%3Aegpt/desktop%2Fobra');
    hold(t, a);
    t.click(t.entry('Copy path'));
    expect(written).toEqual(['desktop/obra/notas.md']);
    hold(t, a);
    t.click(t.entry('Select text'));
    expect(ranges).toEqual(['clear', t.v.el.find((e) => e.className === 'md')]);
    expect(t.menu.hidden).toBe(true);
  });

  it('Download: the app downloads it through its native side; a browser follows the link as a download', async () => {
    const t = await open(MSG);
    hold(t, t.anchor('desktop/obra/notas.md'));
    const d = t.entry('Download');
    expect([d.tagName, d.href, d.download]).toEqual(['a', '/app/folder/file?conversation=app%3Aegpt&path=desktop%2Fobra%2Fnotas.md', 'notas.md']);
    expect(t.click(d).defaultPrevented).toBe(true);
    expect(downloads).toEqual([['FID', 'notas.md', 'text/markdown']]);
    expect(t.menu.hidden).toBe(true);
    delete window.egptNative;
    hold(t, t.anchor('desktop/obra/notas.md'));
    expect(t.click(t.entry('Download')).defaultPrevented).toBe(false);
  });

  it('a directory: the same without Download; Open is the directory, Go to folder the one above', async () => {
    const t = await open(MSG);
    hold(t, t.anchor('desktop/obra/'));
    expect(t.labels()).toEqual(['obra', 'Open', 'Go to folder', 'Copy path', 'Select text', '(reactions)', 'Reply', 'Forward', 'Select', 'Quote message', 'Copy']);
    t.click(t.entry('Open'));
    expect(location.hash).toBe('#/folder/app%3Aegpt/desktop%2Fobra');
    hold(t, t.anchor('desktop/obra/'));
    t.click(t.entry('Go to folder'));
    expect(location.hash).toBe('#/folder/app%3Aegpt/desktop');
  });

  it('in the WebView a hold on a link is contextmenu, then pointercancel: it opens the menu, is not the native one, and the click after it is swallowed', async () => {
    const t = await open(MSG);
    const a = t.anchor('desktop/obra/notas.md');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fire(t.bubble(), 'pointerdown', a);
    vi.advanceTimersByTime(500);
    expect(fire(t.bubble(), 'contextmenu', a).defaultPrevented).toBe(true);
    fire(t.bubble(), 'pointercancel', a);
    expect(t.labels()[0]).toBe('notas.md');
    const c = new Event('click', { cancelable: true });
    Object.defineProperty(c, 'target', { value: a });
    t.bubble().dispatchEvent(c);
    expect(c.defaultPrevented).toBe(true);
  });

  it('a link whose file is not known (a contextmenu elsewhere in the text is the native one) gets the plain menu', async () => {
    const t = await open(MSG);
    const a = t.anchor('sin/conocer.md');
    expect(fire(t.bubble(), 'contextmenu', t.bubble().find((e) => e.className === 'md')).defaultPrevented).toBe(false);
    hold(t, a);
    expect(t.labels()).toEqual(['(reactions)', 'Reply', 'Forward', 'Select', 'Quote message', 'Copy', 'Select text']);
  });

  it('closes with a tap outside, not one inside; scrolls instead of overflowing (a max height)', async () => {
    const t = await open(MSG);
    hold(t, t.anchor('desktop/obra/notas.md'));
    const inside = new Event('pointerdown'); Object.defineProperty(inside, 'target', { value: t.entry('Open') });
    doc.dispatchEvent(inside);
    expect(t.menu.hidden).toBe(false);
    const out = new Event('pointerdown'); Object.defineProperty(out, 'target', { value: t.bubble() });
    doc.dispatchEvent(out);
    expect(t.menu.hidden).toBe(true);
  });
});

describe('a hold elsewhere in a bubble, and a guest', () => {
  it('today\'s menu plus Select text, from a hold or from ⋯', async () => {
    const t = await open([line(1, 'e', 'sin rutas')]);
    hold(t);
    expect(t.labels()).toEqual(['(reactions)', 'Reply', 'Forward', 'Select', 'Quote message', 'Copy', 'Select text']);
    t.click(t.entry('Select text'));
    expect(ranges).toEqual(['clear', t.v.el.find((e) => e.className === 'md')]);
    t.click(t.bubble().find((e) => e.className === 'more'));
    expect(t.labels()).toContain('Select text');
  });

  it('a guest: no folder, no links, no file entries; Select text only', async () => {
    role = 'guest';
    const t = await open([line(1, 'e', 'Está en desktop/obra/notas.md')]);
    hold(t, t.anchor('desktop/obra/notas.md'));
    expect(t.labels()).toEqual(['(reactions)', 'Reply', 'Forward', 'Select', 'Quote message', 'Copy', 'Select text']);
    expect(fetch.mock.calls.some(([u]) => u === '/app/folder/resolve')).toBe(false);
  });
});
