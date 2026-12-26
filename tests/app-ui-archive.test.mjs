// app-ui-archive.test.mjs — archiving chats in the web UI's list (archive.js, press.js, chats.js), on a small fake DOM: a hold on a
// row (or its ⋯ button, or the context-menu key) opens Pin/Archive; archived chats leave the list and wait behind one "Archived (n)" row,
// kept on this phone alone; the search still finds them, labelled. The press timer is faked, never waited for.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0 });
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    this.classList = { contains: (c) => cls().has(c), add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  focus() { focused = this; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { if (this.tagName === 'svg') return `[${this['data-icon']}]`; return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
}

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const WA = 'whatsapp/fam@g.us', TG = 'telegram/tg:-1', ARCH = 'egpt-chats-archived', PINS = 'egpt-chats-pins';
const beings = (...hs) => hs.map((handle) => ({ handle, emoji: '🐦' }));
const CHATS = () => [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
const CONVS = () => [
  { conversation: WA, title: 'Familia', surface: 'whatsapp', beings: beings('e'), last_ts: 5000, chat: null },
  { conversation: TG, title: 'Trabajo', surface: 'telegram', beings: beings('e'), last_ts: 9000, chat: null },
  { conversation: 'signal/z', title: 'Zeta', surface: 'signal', beings: beings('e'), last_ts: 3000, chat: null },
  { conversation: 'whatsapp/alfa', title: 'Alfa', surface: 'whatsapp', beings: beings('e'), last_ts: 7000, chat: null },
];
let store, chats, convs, role, searchBody, doc, focused;
const node = vi.fn(async (url) => {
  if (url === '/app/status') return json({ you: { name: 'x', role } });
  if (url === '/app/pending') return json([]);
  if (url === '/app/chats') return json(chats);
  if (url === '/app/conversations') return json(convs);
  if (url.startsWith('/app/search')) return json(searchBody);
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  node.mockClear();
  store = new Map(); focused = null; chats = CHATS(); convs = CONVS(); role = 'operator';
  searchBody = { results: [], more: false, partial: false, scanned: 1, total: 1 };
  const ids = { error: new El('div'), disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id], getSelection: () => null });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { hash: '', reload: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  const session = new Map();
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function show() {
  const { chatsView } = await import('../src/bridges/app-ui/chats.js');
  const v = chatsView();
  for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0);
  const rows = () => v.el.all((e) => e.classList.contains('row') && !e.classList.contains('hit') && !e.classList.contains('more'));
  const title = (r) => r.find((k) => k.className === 'title').text();
  const titles = () => rows().map(title);
  const label = (l) => v.el.find((e) => e['aria-label'] === l);
  const menu = () => v.el.find((e) => e.className === 'pressmenu chatmenu');
  const entries = () => menu().all((e) => e.tagName === 'button').map((b) => b.text());
  const entry = (t) => menu().find((e) => e.tagName === 'button' && e.text() === t);
  const click = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
  const rowOf = (t) => rows().find((r) => title(r) === t);
  const search = v.el.find((e) => e.tagName === 'input');
  const type = async (q) => { search.value = q; search.dispatchEvent(new Event('input')); await vi.advanceTimersByTimeAsync(600); await flush(); };
  const archive = (t) => { click(label(`Options for ${t}`)); click(entry('Archive')); };
  return { v, rows, titles, label, menu, entries, entry, click, rowOf, title, type, archive, search };
}
const ptr = (el, type, x = 5, y = 5) => { const e = new Event(type, { cancelable: true }); Object.assign(e, { button: 0, clientX: x, clientY: y }); el.dispatchEvent(e); return e; };
const hold = (el, ms = 600) => { ptr(el, 'pointerdown'); vi.advanceTimersByTime(ms); ptr(el, 'pointerup'); };

describe('the menu of a row', () => {
  it('a hold on a row, ended with nothing selected, opens Pin and Archive on release; the tap that ends it opens no chat', async () => {
    const t = await show();
    const row = t.rowOf('Zeta');
    ptr(row, 'pointerdown');
    vi.advanceTimersByTime(600);
    expect(t.menu().hidden).toBe(true);
    ptr(row, 'pointerup');
    expect(t.menu().hidden).toBe(false);
    expect(t.entries()).toEqual(['Pin', 'Archive']);
    expect(t.menu().text()).toContain('Zeta');
    const c = new Event('click', { cancelable: true });
    row.dispatchEvent(c);
    expect(c.defaultPrevented).toBe(true);   // the click after a hold is swallowed, so the row's own link does not open
    t.v.dispose();
  });

  it('a short press, a drift, a scroll, a second button: no menu; a plain tap still reaches the row', async () => {
    const t = await show();
    const row = t.rowOf('Zeta');
    hold(row, 200);
    ptr(row, 'pointerdown');
    vi.advanceTimersByTime(300);
    ptr(row, 'pointermove', 5, 60);
    vi.advanceTimersByTime(400);
    ptr(row, 'pointerup');
    ptr(row, 'pointerdown');
    vi.advanceTimersByTime(300);
    t.v.el.find((e) => e.className === 'scroll').dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(400);
    ptr(row, 'pointerup');
    expect(t.menu().hidden).toBe(true);
    const c = new Event('click', { cancelable: true });
    row.dispatchEvent(c);
    expect(c.defaultPrevented).toBe(false);
    t.v.dispose();
  });

  it('the WebView\'s context menu on a row (a hold on a link, or the keyboard\'s menu key) opens it at once, and is not the WebView\'s own', async () => {
    const t = await show();
    const e = ptr(t.rowOf('Zeta'), 'contextmenu');
    expect(e.defaultPrevented).toBe(true);
    expect(t.menu().hidden).toBe(false);
    t.v.dispose();
  });

  it('without a long press: each row has a ⋯ button named by its chat, 44 px wide, that opens the same menu; Escape closes it, a tap outside too', async () => {
    const t = await show();
    t.click(t.label('Options for Alfa'));
    expect(t.entries()).toEqual(['Pin', 'Archive']);
    expect(focused.text()).toBe('Pin');
    t.menu().dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    expect(t.menu().hidden).toBe(true);
    expect(focused).toBe(t.label('Options for Alfa'));
    t.click(t.label('Options for Alfa'));
    doc.dispatchEvent(new Event('pointerdown'));
    expect(t.menu().hidden).toBe(true);
    t.v.dispose();
  });

  it('Pin and Unpin in the menu do what the pin button does', async () => {
    const t = await show();
    t.click(t.label('Options for Zeta'));
    t.click(t.entry('Pin'));
    expect(t.titles()[0]).toBe('Zeta');
    expect(t.menu().hidden).toBe(true);
    expect(JSON.parse(store.get(PINS))).toEqual(['signal/z']);
    hold(t.rowOf('Zeta'));
    expect(t.entries()).toEqual(['Unpin', 'Archive']);
    t.click(t.entry('Unpin'));
    expect(JSON.parse(store.get(PINS))).toEqual([]);
    t.v.dispose();
  });
});

describe('archived chats', () => {
  it('Archive takes a chat out of the list, whatever the sort; one row "Archived (n)" ends the list, and only when there is one', async () => {
    const t = await show();
    expect(t.titles()).toEqual(['Trabajo', 'Alfa', 'Familia', 'Zeta']);
    t.archive('Alfa');
    expect(t.titles()).toEqual(['Trabajo', 'Familia', 'Zeta', 'Archived (1)']);
    expect(JSON.parse(store.get(ARCH))).toEqual(['whatsapp/alfa']);
    const sorter = t.v.el.find((e) => e.tagName === 'select');
    for (const k of ['name', 'network']) { sorter.value = k; sorter.dispatchEvent(new Event('change')); expect(t.titles()).not.toContain('Alfa'); expect(t.titles().at(-1)).toBe('Archived (1)'); }
    t.archive('Zeta');
    expect(t.titles().at(-1)).toBe('Archived (2)');
    t.v.dispose();
  });

  it('the Archived row opens them in the same view with a way back; Unarchive returns a chat to its place; the last one leaves the view', async () => {
    const t = await show();
    t.archive('Alfa'); t.archive('Zeta');
    t.click(t.rowOf('Archived (2)'));
    expect(t.titles()).toEqual(['[chevron-left] Chats', 'Alfa', 'Zeta']);
    expect(t.v.el.all((e) => e.className === 'pin')).toEqual([]);   // an archived chat is not pinned
    hold(t.rowOf('Zeta'));
    expect(t.entries()).toEqual(['Unarchive']);
    t.click(t.entry('Unarchive'));
    expect(t.titles()).toEqual(['[chevron-left] Chats', 'Alfa']);
    t.click(t.rowOf('[chevron-left] Chats'));
    expect(t.titles()).toEqual(['Trabajo', 'Familia', 'Zeta', 'Archived (1)']);   // Zeta back where recent puts it
    t.click(t.rowOf('Archived (1)'));
    t.click(t.label('Options for Alfa'));
    t.click(t.entry('Unarchive'));
    expect(t.titles()).toEqual(['Trabajo', 'Alfa', 'Familia', 'Zeta']);   // none left: the main list, no Archived row
    expect(JSON.parse(store.get(ARCH))).toEqual([]);
    t.v.dispose();
  });

  it('Mark as read: in the menu only for a chat with unread lines; it clears the mark, keeps the rest', async () => {
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: {} }));
    convs[1].in = [8000, 9000];   // Trabajo: two new lines; the others say none
    const t = await show();
    const unread = () => t.rowOf('Trabajo').all((e) => e.className === 'unread n' || e.className === 'unread').length;
    expect(unread()).toBe(1);
    t.click(t.label('Options for Familia'));
    expect(t.entries()).toEqual(['Pin', 'Archive']);
    t.click(t.label('Options for Trabajo'));
    expect(t.entries()).toEqual(['Mark as read', 'Pin', 'Archive']);
    t.click(t.entry('Mark as read'));
    expect(unread()).toBe(0);
    expect(JSON.parse(store.get('egpt-chats-seen')).seen[TG]).toEqual([9000, 1]);
    t.click(t.label('Options for Trabajo'));
    expect(t.entries()).toEqual(['Pin', 'Archive']);
    t.v.dispose();
  });

  it('archiving a pinned chat unpins it; unarchiving does not pin it again', async () => {
    store.set(PINS, JSON.stringify(['signal/z', 'whatsapp/alfa']));
    const t = await show();
    expect(t.titles().slice(0, 2)).toEqual(['Zeta', 'Alfa']);
    hold(t.rowOf('Zeta'));
    t.click(t.entry('Archive'));
    expect(JSON.parse(store.get(PINS))).toEqual(['whatsapp/alfa']);
    t.click(t.rowOf('Archived (1)'));
    t.click(t.label('Options for Zeta'));
    t.click(t.entry('Unarchive'));
    expect(t.titles()).toEqual(['Alfa', 'Trabajo', 'Familia', 'Zeta']);
    t.v.dispose();
  });

  it('kept on this phone: a new visit finds them; a key of a chat that is gone is not counted and does no harm; a broken value is shown and ignored', async () => {
    store.set(ARCH, JSON.stringify(['whatsapp/alfa', 'whatsapp/gone']));
    let t = await show();
    expect(t.titles()).toEqual(['Trabajo', 'Familia', 'Zeta', 'Archived (1)']);
    t.v.dispose();
    for (const bad of ['not json', '{"no":1}']) {
      store.set(ARCH, bad);
      t = await show();
      expect(t.titles()).toEqual(['Trabajo', 'Alfa', 'Familia', 'Zeta']);
      expect(document.getElementById('error').textContent).toBeTruthy();
      t.v.dispose();
    }
    store.delete(ARCH);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    t = await show();
    t.archive('Alfa');
    expect(t.titles()).toEqual(['Trabajo', 'Familia', 'Zeta', 'Archived (1)']);   // works for the visit
    t.v.dispose();
  });

  it('no chat but archived ones: the Archived row alone', async () => {
    store.set(ARCH, JSON.stringify(['app:egpt', TG, WA, 'signal/z', 'whatsapp/alfa']));
    const t = await show();
    expect(t.titles()).toEqual(['Archived (5)']);
    t.v.dispose();
  });
});

describe('what is new in the archived', () => {
  const SEEN = 'egpt-chats-seen';
  const mark = (t) => t.rowOf('Archived (1)').find((k) => k.className.startsWith('unread'));
  beforeEach(() => { store.set(SEEN, JSON.stringify({ init: true, seen: {} })); store.set(ARCH, JSON.stringify(['whatsapp/alfa'])); });

  it('the row carries the discreet mark, a number or a dot as the list does; the chats stay archived; none when nothing is new', async () => {
    let t = await show();
    expect(mark(t)).toBeNull();
    t.v.dispose();
    convs.find((c) => c.conversation === 'whatsapp/alfa').in = [100, 200];
    t = await show();
    expect([mark(t).className, mark(t).text(), mark(t)['aria-label']]).toEqual(['unread n', '2', '2 new']);
    expect(t.titles()).toEqual(['Trabajo', 'Familia', 'Zeta', 'Archived (1)']);
    t.v.dispose();
    store.set('egpt-chats-count', 'off');
    t = await show();
    expect([mark(t).className, mark(t)['aria-label']]).toEqual(['unread', 'New']);
    t.v.dispose();
  });
});

describe('searching', () => {
  it('finds archived chats by title, with a small "archived" label on the row; the Archived row and a way back are not in a search', async () => {
    store.set(ARCH, JSON.stringify(['whatsapp/alfa']));
    const t = await show();
    await t.type('alf');
    expect(t.titles()).toEqual(['Alfa']);
    expect(t.rowOf('Alfa').find((k) => k.className === 'archtag').text()).toBe('archived');
    await t.type('z');
    expect(t.titles()).toEqual(['Zeta']);
    expect(t.v.el.all((e) => e.className === 'archtag')).toEqual([]);
    await t.type('');
    expect(t.titles()).toEqual(['Trabajo', 'Familia', 'Zeta', 'Archived (1)']);
    t.v.dispose();
  });

  it('finds them in messages too, a result of an archived chat labelled', async () => {
    store.set(ARCH, JSON.stringify(['whatsapp/alfa']));
    const hit = (conversation, title) => ({ conversation, chat: null, title, surface: 'whatsapp', who: 'Maria', ts: 1, text: 'la página', marks: [[3, 9]] });
    searchBody = { results: [hit('whatsapp/alfa', 'Alfa'), hit(WA, 'Familia')], more: false, partial: false, scanned: 2, total: 2 };
    const t = await show();
    await t.type('página');
    const hits = t.v.el.all((e) => e.classList.contains('hit'));
    expect(hits.map((r) => r.find((k) => k.className === 'archtag')?.text() ?? null)).toEqual(['archived', null]);
    t.v.dispose();
  });
});

describe('a guest', () => {
  it('has its list as it was: no menu, no ⋯, no hold, no Archived row, even with a stored key', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    store.set(ARCH, JSON.stringify(['app:g.maria.egpt']));
    const t = await show();
    expect(t.titles()).toEqual(['E']);
    expect(t.v.el.all((e) => e.className === 'opts')).toEqual([]);
    const c = new Event('click', { cancelable: true });
    hold(t.rowOf('E'));
    t.rowOf('E').dispatchEvent(c);
    expect(c.defaultPrevented).toBe(false);
    expect(t.menu().hidden).toBe(true);
    t.v.dispose();
  });
});

describe('the look', () => {
  const css = readFileSync(new URL('../src/bridges/app-ui/app.css', import.meta.url), 'utf8');
  it('the menu\'s buttons and the ⋯ button are at least 44 px high/wide', () => {
    expect(css).toMatch(/\.chatmenu button[^{]*\{[^}]*min-height: 44px/);
    expect(css).toMatch(/\.item \.opts[^{]*\{[^}]*width: 44px/);
    expect(css).toMatch(/\.row\.archived[^{]*\{[^}]*min-height: 44px/);
  });
});
