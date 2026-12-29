// app-ui-wide.test.mjs — the web UI's wide layout (src/bridges/app-ui/app.js, wide.js), on a small fake DOM: the list on the
// left and what the hash names on the right, when it applies, crossing the limit without rebuilding what is shown, the open
// chat's row, Android's Back, a desktop's keys, dropped files and the paperclip.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openMenu, listMenu } from './app-ui-menu.helper.mjs';

// `tag`, `.a.b`, `tag.a`, `:not(.a)`, and descendants by a space.
const one = (el, sel) => {
  const not = [...sel.matchAll(/:not\(\.([\w-]+)\)/g)].map((m) => m[1]);
  const [tag, ...cls] = sel.replace(/:not\([^)]*\)/g, '').split('.');
  return (!tag || el.tagName === tag) && cls.every((c) => el.classList.contains(c)) && !not.some((c) => el.classList.contains(c));
};
const matchesSel = (el, sel) => {
  const parts = sel.split(' ');
  if (!one(el, parts.pop())) return false;
  for (let x = el.parentNode; x && parts.length; x = x.parentNode) if (one(x, parts.at(-1))) parts.pop();
  return !parts.length;
};

let focused, doc;
class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, dataset: {}, parentNode: null });
    this.vars = new Map();
    this.style = { setProperty: (k, v) => this.vars.set(k, v) };
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    const set = (s) => { this.className = [...s].join(' '); };
    this.classList = {
      add: (c) => set(cls().add(c)),
      remove: (c) => { const s = cls(); s.delete(c); set(s); },
      toggle: (c, on) => { const s = cls(), v = on ?? !s.has(c); if (v) s.add(c); else s.delete(c); set(s); return v; },
      contains: (c) => cls().has(c),
    };
  }
  get textContent() { return this.text(); }
  set textContent(v) { this.kids = [String(v)]; }
  setAttribute(k, v) { if (k === 'class') this.className = v; else this[k] = k === 'hidden' ? true : v; }
  getAttribute(k) { return this[k] ?? null; }
  removeAttribute(k) { delete this[k]; }
  adopt(k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } return k; }
  append(...k) { this.kids.push(...this.adopt(k)); }
  prepend(...k) { this.kids.unshift(...this.adopt(k)); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  replaceWith(n) { const p = this.parentNode; p.adopt([n]); p.kids.splice(p.kids.indexOf(this), 1, n); this.parentNode = null; }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); this.parentNode = null; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  querySelectorAll(sel) { return this.all((e) => matchesSel(e, sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  closest(sel) { for (let x = this; x; x = x.parentNode) if (matchesSel(x, sel)) return x; return null; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
  focus() { focused = this; doc.activeElement = this; }
  blur() { doc.activeElement = null; }
  select() {}
  scrollIntoView() {}
  click() { this.dispatchEvent(new Event('click', { cancelable: true })); }
  getBoundingClientRect() { return { left: 0, top: 0 }; }
  setSelectionRange() {}
}

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

const CHATS = [
  { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 3000, in: [3000] },
  { id: 'app:dm.sam', title: 'Sam', kind: 'dm', conversation: null, last_ts: 2000, in: [2000] },
];
let win, loc, store, media, view, picked, chats;
const node = vi.fn(async (url) => {
  if (url === '/app/chats') return json(chats);
  if (url === '/app/status') return json({ you: { name: 'x', role: 'operator' }, beings: [] });
  if (url === '/app/conversations' || url === '/app/pending' || url === '/app/node/work' || url === '/app/saved') return json([]);
  if (url.includes('/messages')) return json({ seq: 0, messages: [] });
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  focused = null; picked = []; chats = CHATS;
  // A desktop: wide, with a mouse.
  media = { wide: true, fine: true };
  store = new Map([['egpt-chats-seen', JSON.stringify({ init: true, seen: {} })]]);
  view = new El('main');
  const ids = { view, error: new El('div'), disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), {
    hidden: false, activeElement: null, body: new El('body'), getElementById: (id) => ids[id] ?? null, getSelection: () => null,
    createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t),
    querySelector: (sel) => view.querySelector(sel),
  });
  const matchMedia = (q) => ({ get matches() { return q.includes('pointer') ? media.fine : media.wide; }, addEventListener() {} });
  win = Object.assign(new EventTarget(), { matchMedia, screen: { width: 1280, height: 800 } });
  loc = { hash: '', reload: vi.fn(), assign: vi.fn((h) => go(h)), replace: vi.fn((h) => go(h)) };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('history', { length: 2, state: null, back: vi.fn(), pushState() {}, replaceState() {} });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('matchMedia', matchMedia);
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('EventSource', class { close() {} });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  const session = new Map();
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
});
afterEach(() => { vi.unstubAllGlobals(); });

const go = (hash) => { loc.hash = hash; win.dispatchEvent(new Event('hashchange')); };
async function app(hash = '') {
  loc.hash = hash;
  await import('../src/bridges/app-ui/app.js');
  await flush();
}
const shown = () => view.kids.map((k) => k.className);
const listEl = () => view.kids.find((k) => k.classList.contains('chats'));
const right = () => view.kids.at(-1);
const row = (title) => listEl().querySelectorAll('.list .row').find((r) => r.querySelector('.title').text() === title);
const openRows = () => listEl().querySelectorAll('.list .row.open').map((r) => r.querySelector('.title').text());
const resize = async () => { win.dispatchEvent(new Event('resize')); await flush(); };
const key = (k, { target = view, ...mods } = {}) => {
  const e = Object.assign(new Event('keydown', { cancelable: true }), { key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
  Object.defineProperty(e, 'target', { value: target });
  win.dispatchEvent(e);
  return e;
};

describe('when the wide layout applies', () => {
  it.each([
    ['a desktop', () => {}, true],
    ['a narrow window', () => { media.wide = false; }, false],
    ['a phone turned (touch, 412 px on its short side)', () => { media.fine = false; win.screen = { width: 915, height: 412 }; }, false],
    ['a tablet', () => { media.fine = false; win.screen = { width: 1280, height: 800 }; }, true],
    ['the app\'s main page on a tablet', () => { media.fine = false; win.egptNative = { nodeCount: () => 1 }; }, true],
    ['an app document window (no nodeCount)', () => { win.egptNative = {}; }, false],
    ['the app\'s Settings', () => { win.egptNative = { nodeCount: () => 1, inSettings: () => true }; }, false],
    ['another node\'s page (the list is not its own)', () => {
      win.egptNative = { nodeCount: () => 2, listNode: () => 'a', toList: vi.fn(), nodeBeings: () => JSON.stringify([{ node: 'a', beings: [] }, { node: 'b', here: true, beings: [] }]) };
    }, false],
  ])('%s', async (_, set, wide) => {
    set();
    await app('#/chat/app%3Aegpt');
    expect(view.classList.contains('wide')).toBe(wide);
    expect(view.kids.length).toBe(wide ? 3 : 1);
    expect(win.egptNative?.toList?.mock?.calls ?? []).toEqual([]);
  });
});

describe('two panes', () => {
  it('#/ is the list and "Choose a chat"; a chat opens on the right, its row marked and seen, the list the same one', async () => {
    await app();
    expect(shown()).toEqual(['view chats tabbed', 'splitter', 'view choose']);
    expect(right().text()).toBe('Choose a chat');
    const list = listEl();
    expect(row('E').classList.contains('new')).toBe(true);
    go('#/chat/app%3Aegpt');
    await flush();
    expect(listEl()).toBe(list);
    expect(shown()).toEqual(['view chats tabbed', 'splitter', 'view chat']);
    expect(openRows()).toEqual(['E']);
    expect(row('E').classList.contains('new')).toBe(false);
    expect(row('Sam').classList.contains('new')).toBe(true);
    expect(focused?.tagName).toBe('textarea');
    go('#/today');
    await flush();
    expect([listEl() === list, openRows()]).toEqual([true, []]);
  });

  it('crossing the limit with a chat open: the chat is the same element, the list comes and goes', async () => {
    media.wide = false;
    await app('#/chat/app%3Aegpt');
    const chat = view.kids[0], box = chat.querySelector('textarea');
    box.value = 'half a line';
    media.wide = true;
    await resize();
    expect(view.kids.length).toBe(3);
    expect(right()).toBe(chat);
    expect(openRows()).toEqual(['E']);
    media.wide = false;
    await resize();
    expect(view.kids).toEqual([chat]);
    expect(chat.querySelector('textarea').value).toBe('half a line');
  });

  it('crossing it on the list: the list is the same element both ways', async () => {
    media.wide = false;
    await app();
    const list = view.kids[0];
    media.wide = true;
    await resize();
    expect([view.kids[0] === list, shown()]).toEqual([true, ['view chats tabbed', 'splitter', 'view choose']]);
    media.wide = false;
    await resize();
    expect(view.kids).toEqual([list]);
  });

  it('from chat to chat the history entry is replaced', async () => {
    await app('#/chat/app%3Aegpt');
    const click = new Event('click', { cancelable: true });
    Object.defineProperty(click, 'target', { value: row('Sam') });
    listEl().dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(loc.replace).toHaveBeenCalledWith('#/chat/app%3Adm.sam');
    expect(openRows()).toEqual(['Sam']);
  });

  it('the list\'s edge: dragged between 320 and 380 px, the width kept', async () => {
    store.set('egpt-wide-list', '360');
    await app();
    const edge = view.kids[1];
    expect(view.vars.get('--list-w')).toBe('360px');
    const at = (type, x) => edge.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { clientX: x }));
    at('pointerdown', 360);
    at('pointermove', 900);
    expect(view.vars.get('--list-w')).toBe('380px');
    at('pointermove', 100);
    at('pointerup', 100);
    expect([view.vars.get('--list-w'), store.get('egpt-wide-list')]).toEqual(['320px', '320']);
  });

  it('Android\'s Back closes the list\'s menu; on a chat it is then the app\'s', async () => {
    await app('#/chat/app%3Aegpt');
    openMenu({ el: listEl() });
    expect(win.egptBack()).toBe(true);
    expect(listMenu({ el: listEl() }).hidden).toBe(true);
    expect(win.egptBack()).toBe(false);
  });
});

describe('a desktop', () => {
  it('Alt+Down and Alt+Up: the next and previous chat', async () => {
    await app('#/chat/app%3Aegpt');
    const clicked = [];
    for (const r of listEl().querySelectorAll('.list .row')) r.addEventListener('click', () => clicked.push(r.querySelector('.title').text()));
    expect(key('ArrowDown', { altKey: true }).defaultPrevented).toBe(true);
    key('ArrowUp', { altKey: true });
    expect(clicked).toEqual(['Sam']);   // nothing above the first
  });

  it('arrows in the list move from row to row; Ctrl+K goes to the search; Esc leaves it', async () => {
    await app();
    const search = listEl().querySelector('input.search');
    key('k', { ctrlKey: true });
    expect(focused).toBe(search);
    key('ArrowDown', { target: search });
    expect(focused).toBe(row('E'));
    key('ArrowDown', { target: focused });
    expect(focused).toBe(row('Sam'));
    key('ArrowUp', { target: focused });
    key('ArrowUp', { target: focused });
    expect(focused).toBe(search);
    search.value = 'sa';
    key('Escape', { target: search });
    expect([search.value, doc.activeElement]).toEqual(['', null]);
  });

  it('Esc clears the search, then the list\'s filters', async () => {
    await app();
    const search = listEl().querySelector('input.search');
    const filter = () => listEl().querySelector('.listchips').querySelectorAll('.chip.on').length;
    listEl().querySelector('.filterbtn').click();
    listEl().querySelector('.listchips').querySelectorAll('.chip')[0].click();
    search.value = 'sa';
    key('Escape', { target: search });
    expect([search.value, filter()]).toEqual(['', 1]);
    expect(key('Escape').defaultPrevented).toBe(true);
    expect(filter()).toBe(0);
    expect(key('Escape').defaultPrevented).toBe(false);
  });

  it('narrow, none of the keys', async () => {
    media.wide = false;
    await app();
    expect(key('k', { ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it('the paperclip picks files; narrow or on touch, the gallery', async () => {
    await app('#/chat/app%3Aegpt');
    const chat = right();
    for (const input of chat.all((e) => e.tagName === 'input' && e.type === 'file')) input.click = () => picked.push(input.accept ?? 'any');
    const clip = chat.find((e) => e['aria-label'] === 'Attach a file' && e.tagName === 'button');
    clip.click();
    media.fine = false;
    clip.click();
    expect(picked).toEqual(['any', 'image/*,video/*']);
  });

  it('files dropped on the chat, or pasted, are staged; a paste with text is left to the box', async () => {
    await app('#/chat/app%3Aegpt');
    const chips = () => right().find((e) => e.classList.contains('staged')).querySelectorAll('.chip').map((c) => c.text().trim());
    const send = (type, prop, data, target = right()) => {
      const e = Object.assign(new Event(type, { cancelable: true }), { [prop]: data });
      Object.defineProperty(e, 'target', { value: target });
      win.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const file = (name) => ({ name, size: 3, type: 'text/plain' });
    expect(send('drop', 'dataTransfer', { types: ['Files'], files: [file('a.txt')] })).toBe(true);
    expect(send('drop', 'dataTransfer', { types: ['Files'], files: [file('no.txt')] }, listEl())).toBe(true);   // not the chat: not opened either
    expect(send('paste', 'clipboardData', { types: ['Files'], files: [file('b.txt')] })).toBe(true);
    expect(send('paste', 'clipboardData', { types: ['Files', 'text/plain'], files: [file('c.txt')] })).toBe(false);
    expect(chips()).toEqual(['a.txt · 3 B', 'b.txt · 3 B']);
  });
});

describe('Ctrl+Tab: the recently opened chats', () => {
  const THREE = [...CHATS, { id: 'app:wren', title: 'Wren', being: 'wren', emoji: '🐦', conversation: null, last_ts: 1000, in: [1000] }];
  const EGPT = '#/chat/app%3Aegpt', SAM = '#/chat/app%3Adm.sam', WREN = '#/chat/app%3Awren';
  // Opened Wren, then Sam, then E: E is on screen.
  async function three() {
    chats = THREE;
    await app(WREN);
    for (const h of [SAM, EGPT]) { go(h); await flush(); }
  }
  const tab = (mods) => key('Tab', { ctrlKey: true, ...mods });
  const release = async () => { win.dispatchEvent(Object.assign(new Event('keyup'), { key: 'Control' })); await flush(); };
  const overlay = () => doc.body.querySelector('.switcher');
  const titles = () => overlay().querySelectorAll('.pick').map((p) => p.querySelector('.title').text());
  const marked = () => overlay()?.querySelector('.pick.on')?.querySelector('.title').text();
  const recent = () => JSON.parse(store.get('egpt-chats-recent'));

  it('keeps the order chats were opened in, about ten', async () => {
    store.set('egpt-chats-recent', JSON.stringify(Array.from({ length: 10 }, (_, i) => `app:old${i}`)));
    await three();
    expect(recent().slice(0, 4)).toEqual(['app:egpt', 'app:dm.sam', 'app:wren', 'app:old0']);
    expect(recent()).toHaveLength(10);
  });

  it('held: the overlay marks the previous one and nothing opens until Ctrl is released', async () => {
    await three();
    expect(tab().defaultPrevented).toBe(true);
    expect(titles()).toEqual(['E', 'Sam', 'Wren']);
    expect(marked()).toBe('Sam');
    expect(overlay().querySelectorAll('.avatar')).toHaveLength(3);
    expect([loc.hash, recent()[0], row('Sam').classList.contains('new')]).toEqual([EGPT, 'app:egpt', false]);
    tab();
    expect(marked()).toBe('Wren');
    tab();
    expect(marked()).toBe('E');
    tab({ shiftKey: true });
    expect(marked()).toBe('Wren');
    focused = null;
    await release();
    expect([loc.hash, overlay(), focused?.tagName]).toEqual([WREN, null, 'textarea']);
    expect(recent()).toEqual(['app:wren', 'app:egpt', 'app:dm.sam']);
  });

  it('once: back and forth between two chats, each draft kept', async () => {
    await three();
    right().querySelector('textarea').value = 'half a line';
    tab(); await release();
    expect(loc.hash).toBe(SAM);
    tab(); await release();
    expect([loc.hash, right().querySelector('textarea').value]).toEqual([EGPT, 'half a line']);
  });

  it('Shift+Tab goes the other way from the start', async () => {
    await three();
    tab({ shiftKey: true });
    expect(marked()).toBe('Wren');
  });

  it('Esc and a window that loses focus cancel', async () => {
    await three();
    tab();
    expect(key('Escape', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(overlay()).toBe(null);
    await release();
    expect(loc.hash).toBe(EGPT);
    tab();
    win.dispatchEvent(new Event('blur'));
    expect(overlay()).toBe(null);
    await release();
    expect(loc.hash).toBe(EGPT);
  });

  it('a chat that is gone is skipped; off a chat, the first is the last one opened', async () => {
    store.set('egpt-chats-recent', JSON.stringify(['app:gone', 'app:dm.sam', 'app:wren']));
    chats = THREE;
    await app();
    tab();
    expect([titles(), marked()]).toEqual([['Sam', 'Wren'], 'Sam']);
    await release();
    expect(loc.hash).toBe(SAM);
  });

  it('one chat or none: nothing', async () => {
    await app(EGPT);
    tab();
    expect(overlay()).toBe(null);
    await release();
    expect(loc.hash).toBe(EGPT);
  });

  it('narrow: nothing', async () => {
    media.wide = false;
    await three();
    expect(tab().defaultPrevented).toBe(false);
    expect(overlay()).toBe(null);
  });
});

// The Android app's tab bar, drawn by the page (appbar.js) so it comes in the list's own frame.
describe('the app\'s tabs on the page', () => {
  const given = (more = {}) => JSON.stringify({
    tabs: [{ key: 'Notes', label: 'Notas', badge: 0 }, { key: 'Chats', label: 'Chats', badge: 0 }, { key: 'plugin:demo', label: 'Demo', badge: 3 }],
    on: 'Chats', colors: { bar: '#f3e5cc' }, height: 780, inset: 24, size: 14, line: 20, spacing: 0.1, ...more,
  });
  let native;
  beforeEach(() => {
    media.wide = false;
    native = { nodeCount: () => 1, tabs: vi.fn(() => given()), openTab: vi.fn(), barInPage: vi.fn(), drewBar: vi.fn() };
    win.egptNative = native;
    win.innerHeight = 780;
  });
  afterEach(flush);   // the list's reads end while the page still exists
  const bar = () => doc.body.kids.find((k) => k.className === 'appbar') ?? null;
  const tabs = () => bar().querySelectorAll('button');

  it('under the list, gone over an open chat and back within the address change itself', async () => {
    await app();
    expect([bar().hidden, tabs().map((b) => b.text()), tabs().map((b) => b['aria-selected'])]).toEqual([false, ['Notas', 'Chats', 'Demo3'], ['false', 'true', 'false']]);
    expect(native.barInPage).toHaveBeenCalledWith(true);
    expect(native.drewBar).toHaveBeenCalled();
    go('#/chat/app%3Aegpt');
    expect([bar().hidden, doc.body.classList.contains('appbar-none')]).toEqual([true, true]);
    go('#/');
    expect([bar().hidden, doc.body.classList.contains('appbar-none')]).toEqual([false, false]);
    expect(doc.body.vars.get('--tab-full')).toBe('780px');
  });

  it('a tap asks the app for that tab', async () => {
    await app();
    tabs()[0].click();
    tabs()[2].click();
    expect(native.openTab.mock.calls).toEqual([['Notes'], ['plugin:demo']]);
  });

  it('not yet offered: nothing until egpt-tabs, and nothing said; the app\'s own bar is not yet covered while the WebView is short', async () => {
    native.tabs = vi.fn(() => '');
    win.innerHeight = 704;
    await app();
    expect([bar(), native.barInPage.mock.calls]).toEqual([null, []]);
    native.tabs = () => given();
    win.dispatchEvent(new Event('egpt-tabs'));
    expect(bar().hidden).toBe(false);
    expect([native.barInPage.mock.calls.length > 0, native.drewBar.mock.calls]).toEqual([true, []]);
    win.innerHeight = 780;
    win.dispatchEvent(new Event('resize'));
    expect(native.drewBar).toHaveBeenCalled();
  });

  it('an older app (no tabs()): no bar', async () => {
    win.egptNative = { nodeCount: () => 1 };
    await app();
    expect(bar()).toBe(null);
  });
});
