// app-ui-chats.test.mjs — the chats list of the web UI (src/bridges/app-ui/chats.js), on a small fake DOM: every conversation
// with a being on it, once, by its own name with its network's icon; the three sorts (recent, A–Z, network), the search
// (accents folded), the pins (on top, kept in localStorage); a tap on a conversation with no door makes it; a guest sees
// its own chats alone, with none of those controls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0 });
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    this.classList = { contains: (c) => cls().has(c), add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
}

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const WA = 'whatsapp/fam@g.us', TG = 'telegram/tg:-1';
const beings = (...hs) => hs.map((handle) => ({ handle, emoji: handle === 'e' ? '🐶' : '🐦' }));
const CHATS = () => [
  { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 },
  { id: 'app:dm.maria', title: 'Maria', being: null, emoji: '', kind: 'dm', conversation: null, last_ts: 4000 },
  { id: 'app:egpt.aaaaaaaaaaaa', title: 'Familia', being: 'e', emoji: '🐶', conversation: WA, surface: 'whatsapp', last_ts: 100 },
  { id: 'app:wren.bbbbbbbbbbbb', title: 'Familia', being: 'wren', emoji: '🐦', conversation: WA, surface: 'whatsapp', last_ts: 6000 },
  { id: 'app:egpt.cccccccccccc', title: 'Vieja', being: 'e', emoji: '🐶', conversation: 'whatsapp/gone', surface: 'whatsapp', last_ts: 50 },
];
const CONVS = () => [
  { conversation: WA, title: 'Familia', surface: 'whatsapp', beings: beings('e', 'wren'), last_ts: 5000, chat: 'app:wren.bbbbbbbbbbbb' },
  { conversation: TG, title: 'Familia', surface: 'telegram', beings: beings('e'), last_ts: 9000, chat: null },
  { conversation: 'matrix/!p', title: 'Peña Club', surface: 'matrix', beings: beings('wren'), last_ts: 1000, chat: null },
  { conversation: 'signal/z', title: 'Zeta', surface: 'signal', beings: beings('e'), last_ts: 3000, chat: null },
  { conversation: 'whatsapp/alfa', title: 'Alfa', surface: 'whatsapp', beings: beings('e'), last_ts: 7000, chat: null },
];
let pendingQs = [], store, chats, convs, role, fetched, posts, loc, err, doc;
const node = vi.fn(async (url, init = {}) => {
  fetched.push(url);
  if (init.method === 'POST') { posts.push(JSON.parse(init.body)); return json({ id: 'app:e.dddddddddddd' }); }
  if (url === '/app/status') return json({ you: { name: 'x', role } });
  if (url === '/app/pending') return json(pendingQs);
  if (url === '/app/chats') return json(chats);
  if (url === '/app/conversations') return json(convs);
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  store = new Map();
  pendingQs = []; chats = CHATS(); convs = CONVS(); role = 'operator'; fetched = []; posts = [];
  err = new El('div');
  const ids = { error: err, disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), getElementById: (id) => ids[id] });
  loc = { hash: '', reload: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function show() {
  const { chatsView } = await import('../src/bridges/app-ui/chats.js');
  const v = chatsView();
  await flush();
  const rows = () => v.el.all((e) => e.classList.contains('row'));
  const net = (r) => r.find((k) => k.className.startsWith('net '))?.className.slice(4) ?? null;
  const names = () => rows().map((r) => `${net(r)}:${r.find((k) => k.className === 'title').text()}`);
  const groups = () => v.el.all((e) => e.className === 'group').map((g) => g.text() || g.find((k) => k['aria-label'])?.['aria-label']);
  const search = v.el.find((e) => e.tagName === 'input');
  const sorter = v.el.find((e) => e.tagName === 'select');
  const type = async (q) => { search.value = q; search.dispatchEvent(new Event('input')); };
  const sortBy = (k) => { sorter.value = k; sorter.dispatchEvent(new Event('change')); };
  const pin = (label) => v.el.find((e) => e['aria-label'] === label);
  return { v, rows, names, groups, search, sorter, type, sortBy, pin, net };
}

describe('the chats list', () => {
  it('one row per conversation, named by its own name, its network told by the icon; the beings on it for a sub-line; two old doors, one row; no <being>. prefix', async () => {
    const { v, names, rows } = await show();
    expect(names()).toEqual(['telegram:Familia', 'whatsapp:Alfa', 'whatsapp:Familia', 'app:Maria', 'other:Zeta', 'app:E', 'matrix:Peña Club', 'whatsapp:Vieja']);
    const sub = (i) => rows()[i].find((k) => k.className === 'sub').text();
    expect([sub(0), sub(2), sub(3), sub(5), sub(7)]).toEqual(['🐶 e', '🐶 e · 🐦 wren', 'direct message', 'e · own chat', 'e']);
    expect(rows()[2].href).toBe('#/chat/app%3Awren.bbbbbbbbbbbb');   // the door the node says is the open one
    expect(rows()[0].tagName).toBe('button');   // no door yet: a tap makes it
    expect(fetched.filter((u) => u === '/app/conversations')).toHaveLength(1);
    v.dispose();
  });

  it('the Work button carries the number of open questions; none when zero; a guest has no Work', async () => {
    const work = (v) => v.el.find((e) => e.tagName === 'a' && e.href === '#/work');
    let v = await show();
    expect(work(v.v).text()).toBe('Work');
    v.v.dispose();
    pendingQs = [{ id: '1' }, { id: '2' }];
    v = await show();
    expect(work(v.v).text()).toBe('Work 2');
    v.v.dispose();
    role = 'guest'; fetched = [];
    v = await show();
    expect(fetched).not.toContain('/app/pending');
    v.v.dispose();
  });

  it('the icon says the network: title and aria-label with its name', async () => {
    const { v } = await show();
    const icons = v.el.all((e) => e.className.startsWith('net '));
    expect(icons.map((i) => [i.className, i.title, i['aria-label']]).slice(0, 3)).toEqual([['net telegram', 'Telegram', 'Telegram'], ['net whatsapp', 'WhatsApp', 'WhatsApp'], ['net whatsapp', 'WhatsApp', 'WhatsApp']]);
    expect(icons.find((i) => i.className === 'net other').title).toBe('Signal');
    expect(icons[0].innerHTML).toMatch(/^<svg /);
    v.dispose();
  });

  it('the sorts: recent (the default), A–Z, and by network under headings, recent first inside; the choice is kept', async () => {
    const { v, names, groups, sortBy } = await show();
    sortBy('name');
    expect(names()).toEqual(['whatsapp:Alfa', 'app:E', 'telegram:Familia', 'whatsapp:Familia', 'app:Maria', 'matrix:Peña Club', 'whatsapp:Vieja', 'other:Zeta']);
    expect(store.get('egpt-chats-sort')).toBe('name');
    sortBy('network');
    expect(groups()).toEqual(['App', 'Matrix', 'Signal', 'Telegram', 'WhatsApp']);
    expect(names()).toEqual(['app:Maria', 'app:E', 'matrix:Peña Club', 'other:Zeta', 'telegram:Familia', 'whatsapp:Alfa', 'whatsapp:Familia', 'whatsapp:Vieja']);
    v.dispose();
    const again = await show();
    expect(again.sorter.value).toBe('network');
    again.v.dispose();
  });

  it('the search folds accents and case, on the name', async () => {
    const { v, names, type } = await show();
    await type('PENA');
    expect(names()).toEqual(['matrix:Peña Club']);
    await type('fam');
    expect(names()).toEqual(['telegram:Familia', 'whatsapp:Familia']);
    await type('nada');
    expect(v.el.find((e) => e.className === 'list').text()).toBe('No chat matches.');
    v.dispose();
  });

  it('a pin: on top, in the chosen order, marked, no limit; its button opens nothing and says what it does; kept for the next visit', async () => {
    const { v, names, pin, sortBy, groups, rows } = await show();
    expect(pin('Pin Zeta')['aria-pressed']).toBe('false');
    pin('Pin Zeta').dispatchEvent(new Event('click'));
    pin('Pin Vieja').dispatchEvent(new Event('click'));
    expect(names().slice(0, 3)).toEqual(['other:Zeta', 'whatsapp:Vieja', 'telegram:Familia']);
    expect(pin('Unpin Zeta')['aria-pressed']).toBe('true');
    expect(v.el.all((e) => e.className === 'item pinned')).toHaveLength(2);
    expect(rows()[0].find((e) => e['aria-label'])?.['aria-label']).toBe('Signal');   // the pin button is no part of the row's link
    expect(JSON.parse(store.get('egpt-chats-pins'))).toEqual(['signal/z', 'whatsapp/gone']);
    sortBy('network');
    expect(groups()[0]).toBe('Pinned');
    expect(names().slice(0, 2)).toEqual(['other:Zeta', 'whatsapp:Vieja']);
    v.dispose();
    const again = await show();
    expect(again.names().slice(0, 2)).toEqual(['other:Zeta', 'whatsapp:Vieja']);
    again.pin('Unpin Zeta').dispatchEvent(new Event('click'));
    expect(JSON.parse(store.get('egpt-chats-pins'))).toEqual(['whatsapp/gone']);
    again.v.dispose();
  });

  it('a tap on a conversation with no door makes it by {conversation} and opens it', async () => {
    const { v, rows } = await show();
    rows()[0].dispatchEvent(new Event('click'));
    await flush();
    expect(posts).toEqual([{ conversation: TG }]);
    expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Ae.dddddddddddd');
    v.dispose();
  });

  it('a refresh keeps the search text and its box, and redraws nothing when nothing changed', async () => {
    const { v, names, type, search } = await show();
    await type('fam');
    const list = v.el.find((e) => e.className === 'list');
    const first = list.kids[0];
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(list.kids[0]).toBe(first);
    expect(v.el.find((e) => e.tagName === 'input')).toBe(search);
    convs.push({ conversation: 'whatsapp/fam2', title: 'Famosos', surface: 'whatsapp', beings: beings('e'), last_ts: 8000, chat: null });
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(search.value).toBe('fam');
    expect(names()).toEqual(['telegram:Familia', 'whatsapp:Famosos', 'whatsapp:Familia']);
    v.dispose();
  });

  it('a blocked or broken localStorage: the list still works, the error is shown', async () => {
    store.set('egpt-chats-pins', '{"no":1}');
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    const { v, names, pin } = await show();
    expect(names()).toHaveLength(8);
    expect(err.textContent).toBe('blocked');
    pin('Pin Alfa').dispatchEvent(new Event('click'));
    expect(names()[0]).toBe('whatsapp:Alfa');
    v.dispose();
    vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-chats-pins' ? 'not json' : 'sideways'), setItem() {} });
    const bad = await show();
    expect(bad.names()).toHaveLength(8);
    expect(bad.sorter.value).toBe('recent');
    bad.v.dispose();
  });

  it('a guest: its own chats as before, no conversations asked for, no search, sort or pin', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    const { v, names, search } = await show();
    expect(names()).toEqual(['null:E']);
    expect(fetched).not.toContain('/app/conversations');
    expect(search.parentNode.hidden).toBe(true);
    expect(v.el.all((e) => e.className === 'pin')).toEqual([]);
    expect(v.el.all((e) => e.className.startsWith('net '))).toEqual([]);
    v.dispose();
  });
});

describe('the New chat picker', () => {
  it('doors by being: the conversation\'s own name, its network; the door asked for by being and conversation', async () => {
    const original = node.getMockImplementation();
    node.mockImplementation(async (url, init) => {
      if (url === '/app/status') return json({ you: { role: 'operator' }, beings: [{ handle: 'e', name: 'E', emoji: '🐶' }] });
      if (url === '/app/conversations?being=e') return json([{ conversation: WA, title: 'Familia', surface: 'whatsapp' }]);
      return original(url, init);
    });
    const { newChatView } = await import('../src/bridges/app-ui/chats.js');
    const v = newChatView('e');
    await flush();
    const door = v.el.all((e) => e.classList.contains('row'))[1];
    expect(door.find((k) => k.className === 'title').text()).toBe('Familia');
    expect(door.find((k) => k.className.startsWith('net ')).className).toBe('net whatsapp');
    door.dispatchEvent(new Event('click'));
    await flush();
    expect(posts).toEqual([{ being: 'e', conversation: WA }]);
    v.dispose();
  });
});
