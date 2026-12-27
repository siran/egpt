// app-ui-chats.test.mjs — the chats list of the web UI (src/bridges/app-ui/chats.js), on a small fake DOM: every conversation
// with a being on it, once, by its own name with its network's icon; the three sorts (recent, A–Z, network), the search
// (accents folded), the pins (on top, in the operator's own order, kept in localStorage); a tap on a conversation with no door makes it;
// a chat with something new since it was last opened on this phone is marked; the strip of Saved and the beings (of every linked node, in the app); a guest sees its own chats alone, with none of those controls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { listMenu, menuItem, openMenu, said, sortBy as sortList, sortSaid } from './app-ui-menu.helper.mjs';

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
let work = [], nodeBeings, statusDown, nodePins, nodeDown, pinPuts, pendingQs = [], store, chats, convs, role, fetched, posts, loc, err, doc, focused;
const node = vi.fn(async (url, init = {}) => {
  fetched.push(url);
  if (url === '/app/pins') {
    if (nodeDown) throw new TypeError('offline');
    if (init.method === 'PUT') { nodePins = JSON.parse(init.body).pins; pinPuts.push(nodePins); }
    return json({ pins: nodePins });
  }
  if (init.method === 'POST') { posts.push(JSON.parse(init.body)); return json({ id: 'app:e.dddddddddddd' }); }
  if (url === '/app/status') return statusDown ? json({ error: 'boom' }, 500) : json({ you: { name: 'x', role }, beings: nodeBeings });
  if (url === '/app/pending') return json(pendingQs);
  if (url === '/app/node/work') return json(work);
  if (url === '/app/chats') return json(chats);
  if (url === '/app/conversations') return json(convs);
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  store = new Map();
  nodeBeings = undefined; statusDown = false; focused = null; nodePins = []; nodeDown = false; pinPuts = []; pendingQs = []; work = []; chats = CHATS(); convs = CONVS(); role = 'operator'; fetched = []; posts = [];
  err = new El('div');
  const ids = { error: err, disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] });
  loc = { hash: '', reload: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  const session = new Map();
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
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
  const type = async (q) => { search.value = q; search.dispatchEvent(new Event('input')); };
  const sortBy = (k) => sortList(v, k);
  const pin = (label) => v.el.find((e) => e['aria-label'] === label);
  const tap = (e) => e.dispatchEvent(new Event('click'));
  // Pin and Unpin are in a row's options; reordering is in ⋮.
  const click = (label) => {
    const [, verb, title] = /^(Pin|Unpin) (.*)$/.exec(label) ?? [];
    if (label === 'Reorder pinned') return tap(menuItem(v, 'Reorder pinned') ?? menuItem(v, 'Done reordering'));
    if (!verb) return tap(pin(label));
    tap(pin(`Options for ${title}`));
    tap(v.el.find((e) => e.className === 'pressmenu chatmenu').find((e) => e.tagName === 'button' && e.text() === verb));
  };
  const pinMarks = () => rows().filter((r) => r.find((k) => k.className === 'pinmark')).map((r) => r.find((k) => k.className === 'title').text());
  const reorderRow = () => { const item = menuItem(v, 'Reorder pinned') ? 'off' : menuItem(v, 'Done reordering') ? 'on' : null; listMenu(v).hidden = true; return item; };
  const marked = () => rows().filter((r) => r.classList.contains('new')).map((r) => r.find((k) => k.className === 'title').text());
  const badge = (title) => rows().find((r) => r.find((k) => k.className === 'title').text() === title).find((k) => k.className.startsWith('unread'));
  return { v, rows, names, groups, search, type, sortBy, pin, net, click, marked, badge, pinMarks, reorderRow };
}

describe('the chats list', () => {
  it('a conversation\'s row shows its picture, a person or a group icon until it loads and with none; a being\'s own chat keeps the emoji', async () => {
    convs[0] = { ...convs[0], pic: 'v1', group: true };
    const { v, rows } = await show();
    const avatar = (title, net) => rows().find((r) => r.find((k) => k.className === 'title').text() === title && r.find((k) => k.className === `net ${net}`)).find((k) => k.className.startsWith('avatar'));
    const icons = (el) => el.all((e) => e['data-icon']).map((e) => e['data-icon']);
    const fam = avatar('Familia', 'whatsapp'), img = fam.find((k) => k.tagName === 'img');
    expect([img.src, img.loading, icons(fam)]).toEqual([`/app/avatar?conversation=${encodeURIComponent(WA)}&v=v1`, 'lazy', ['users']]);
    img.dispatchEvent(new Event('load'));
    expect(icons(fam)).toEqual([]);
    img.dispatchEvent(new Event('error'));
    expect([icons(fam), fam.find((k) => k.tagName === 'img')]).toEqual([['users'], null]);
    expect([avatar('Alfa', 'whatsapp').text(), icons(avatar('Alfa', 'whatsapp'))]).toEqual(['', ['user']]);
    expect(v.el.all((e) => e.className === 'avatar').map((e) => e.text())).toContain('🐶');
    v.dispose();
  });

  it('a line an account carried for a being of any linked node is that being\'s', async () => {
    const { lineOf } = await import('../src/bridges/app-ui/chats.js');
    const folk = [{ handle: 'tern', name: 'Tern', emoji: '🐤' }];
    expect(lineOf({ title: 'Plans', last: { who: 'Test Bot', text: '🐤 Tern: three options' } }, folk)).toBe('Tern: three options');
    expect(lineOf({ title: 'Plans', last: { who: 'Sam', text: '🐤 Robin: three options' } }, folk)).toBe('Sam: 🐤 Robin: three options');
  });

  it('the second line is the last message, after who said it (not in a chat with that one alone), a file by its kind; none: blank', async () => {
    convs[0] = { ...convs[0], last: { who: 'Sam', text: 'see you at six' } };
    convs[1] = { ...convs[1], last: { who: 'An', mine: true, text: 'thanks!' } };
    convs[2] = { ...convs[2], last: { who: 'Peña Club', text: '0:21', kind: 'audio' } };
    convs[3] = { ...convs[3], last: { who: 'Pat', text: 'the roof', kind: 'image' } };
    convs[4] = { ...convs[4], last: { who: 'Pat', text: 'notes.pdf', kind: 'file' } };
    const { v, rows } = await show();
    const line = (title, net) => rows().find((r) => r.find((k) => k.className === 'title').text() === title && r.find((k) => k.className === `net ${net}`)).find((k) => k.className === 'sub').text();
    expect([line('Familia', 'whatsapp'), line('Familia', 'telegram'), line('Peña Club', 'matrix'), line('Zeta', 'other'), line('Alfa', 'whatsapp')])
      .toEqual(['Sam: see you at six', 'You: thanks!', 'Voice note, 0:21', 'Pat: Photo: the roof', 'Pat: notes.pdf']);
    expect([line('Maria', 'app'), line('Vieja', 'whatsapp')]).toEqual(['direct message', '\u00a0']);
    v.dispose();
  });

  it('one row per conversation, named by its own name, its network told by the icon; two old doors, one row; no <being>. prefix', async () => {
    const { v, names, rows } = await show();
    expect(names()).toEqual(['telegram:Familia', 'whatsapp:Alfa', 'whatsapp:Familia', 'app:Maria', 'other:Zeta', 'matrix:Peña Club', 'whatsapp:Vieja']);   // e's own chat is in the strip
    expect(rows()[2].href).toBe('#/chat/app%3Awren.bbbbbbbbbbbb');   // the door the node says is the open one
    expect(rows()[0].tagName).toBe('button');   // no door yet: a tap makes it
    expect(fetched.filter((u) => u === '/app/conversations')).toHaveLength(1);
    v.dispose();
  });

  it('⋮ carries the number of open questions, none when zero; its menu says it and the running work; a guest has neither', async () => {
    const badge = (v) => v.el.find((e) => e.className === 'icon menubtn').find((k) => k.className === 'unread n');
    let r = await show();
    expect([badge(r.v).hidden, badge(r.v).text(), said(menuItem(r.v, 'Pending')), said(menuItem(r.v, 'Work'))]).toEqual([true, '', '', '']);
    r.v.dispose();
    pendingQs = [{ id: '1' }, { id: '2' }];
    work = [{ id: 'a', state: 'running' }, { id: 'b', state: 'done' }];
    r = await show();
    expect([badge(r.v).hidden, badge(r.v).text(), said(menuItem(r.v, 'Pending')), said(menuItem(r.v, 'Work'))]).toEqual([false, '2', '2', '1 running']);
    r.v.dispose();
    role = 'guest'; fetched = [];
    r = await show();
    expect(fetched.filter((u) => u === '/app/pending' || u === '/app/node/work')).toEqual([]);
    expect(openMenu(r.v).map((b) => b.kids[0].text())).toEqual(['Nodes']);
    r.v.dispose();
  });

  it('⋮: Today, Work, Pending, Sort, Nodes (its sub line names the node); Reorder pinned only with two pins; each goes to its page', async () => {
    const { v, click } = await show();
    expect(openMenu(v).map((b) => b.kids[0].text())).toEqual(['Today', 'Work', 'Pending', 'Sort', 'Nodes']);
    click('Pin Zeta'); click('Pin Alfa');
    expect(openMenu(v).map((b) => b.kids[0].text())).toEqual(['Today', 'Work', 'Pending', 'Sort', 'Reorder pinned', 'Nodes']);
    for (const [label, hash] of [['Today', '#/today'], ['Work', '#/work'], ['Pending', '#/pending'], ['Nodes', '#/status']]) {
      menuItem(v, label).dispatchEvent(new Event('click'));
      expect(loc.hash).toBe(hash);
    }
    expect(v.el.find((e) => e.className === 'fab').href).toBe('#/new');
    v.dispose();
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
    expect(names()).toEqual(['whatsapp:Alfa', 'telegram:Familia', 'whatsapp:Familia', 'app:Maria', 'matrix:Peña Club', 'whatsapp:Vieja', 'other:Zeta']);
    expect(store.get('egpt-chats-sort')).toBe('name');
    sortBy('network');
    expect(groups()).toEqual(['App', 'Matrix', 'Signal', 'Telegram', 'WhatsApp']);
    expect(names()).toEqual(['app:Maria', 'matrix:Peña Club', 'other:Zeta', 'telegram:Familia', 'whatsapp:Alfa', 'whatsapp:Familia', 'whatsapp:Vieja']);
    v.dispose();
    const again = await show();
    expect(sortSaid(again.v)).toBe('network');
    again.v.dispose();
  });

  it('the search finds a /split by the end of its name', async () => {
    convs.push({ conversation: 'whatsapp/viaje', title: 'Some-group-si', surface: 'whatsapp', beings: beings('e'), last_ts: 8000, chat: null });
    const { v, names, type } = await show();
    await type('-si');
    expect(names()).toEqual(['whatsapp:Some-group-si']);
    v.dispose();
  });

  it('a network heading folds its rows and unfolds them; the folded ones are kept for the next visit; a search shows them anyway', async () => {
    const { v, names, groups, sortBy, v: { el }, type } = await show();
    sortBy('network');
    const head = (label) => el.all((e) => e.className === 'group').find((g) => g.text().includes(label)).find((e) => e.className === 'fold');
    expect(head('WhatsApp')['aria-expanded']).toBe('true');
    head('WhatsApp').dispatchEvent(new Event('click'));
    expect(names().filter((n) => n.startsWith('whatsapp:'))).toEqual([]);
    expect(groups()).toContain('WhatsApp');
    expect(head('WhatsApp')['aria-expanded']).toBe('false');
    expect(names()).toContain('telegram:Familia');
    expect(JSON.parse(store.get('egpt-chats-folded'))).toEqual(['WhatsApp']);
    await type('alfa');
    expect(names()).toEqual(['whatsapp:Alfa']);
    await type('');
    v.dispose();
    const again = await show();
    again.sortBy('network');
    expect(again.names().some((n) => n.startsWith('whatsapp:'))).toBe(false);
    again.v.el.all((e) => e.className === 'fold').find((e) => e.text().includes('WhatsApp')).dispatchEvent(new Event('click'));
    expect(again.names().filter((n) => n.startsWith('whatsapp:'))).toHaveLength(3);
    expect(JSON.parse(store.get('egpt-chats-folded'))).toEqual([]);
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

  it('a pin: on top, in the chosen order, marked, no limit; pinned and unpinned in the row\'s options; kept for the next visit', async () => {
    const { v, names, pin, sortBy, groups, rows, click, pinMarks } = await show();
    expect(pin('Options for Zeta')).toBeTruthy();
    expect(pinMarks()).toEqual([]);
    click('Pin Zeta');
    click('Pin Vieja');
    expect(names().slice(0, 3)).toEqual(['other:Zeta', 'whatsapp:Vieja', 'telegram:Familia']);
    expect(pinMarks()).toEqual(['Zeta', 'Vieja']);
    expect(v.el.all((e) => e.className === 'item pinned')).toHaveLength(2);
    expect(rows()[0].find((e) => e['aria-label'])?.['aria-label']).toBe('Signal');
    expect(JSON.parse(store.get('egpt-chats-pins'))).toEqual(['signal/z', 'whatsapp/gone']);
    sortBy('network');
    expect(groups()[0]).toBe('Pinned');
    expect(names().slice(0, 2)).toEqual(['other:Zeta', 'whatsapp:Vieja']);
    v.dispose();
    const again = await show();
    expect(again.names().slice(0, 2)).toEqual(['other:Zeta', 'whatsapp:Vieja']);
    again.click('Unpin Zeta');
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
    const { v, names, click } = await show();
    expect(names()).toHaveLength(7);
    expect(err.textContent).toBe('blocked');
    click('Pin Alfa');
    expect(names()[0]).toBe('whatsapp:Alfa');
    v.dispose();
    vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-chats-pins' ? 'not json' : 'sideways'), setItem() {} });
    const bad = await show();
    expect(bad.names()).toHaveLength(7);
    expect(sortSaid(bad.v)).toBe('recent');
    bad.v.dispose();
  });

  it('a guest: its own chats as before, no conversations asked for, no search, sort or pin', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    const { v, names, search } = await show();
    expect(names()).toEqual(['null:E']);
    expect(fetched).not.toContain('/app/conversations');
    expect(search.hidden).toBe(true);
    expect(v.el.all((e) => e.className === 'pin')).toEqual([]);
    expect(v.el.all((e) => e.className.startsWith('net '))).toEqual([]);
    v.dispose();
  });
});

describe('the pins, in the operator\'s own order', () => {
  const PINS = 'egpt-chats-pins';

  it('the node is the source of truth: its pins show, win over this phone\'s, and are cached; pin, unpin and reorder go to it', async () => {
    nodePins = ['signal/z', 'whatsapp/alfa'];
    store.set(PINS, JSON.stringify(['whatsapp/gone']));
    const { v, names, click, pin } = await show();
    expect(topOf(names, 3)).toEqual(['Zeta', 'Alfa', 'Familia']);
    expect(JSON.parse(store.get(PINS))).toEqual(nodePins);
    expect(pinPuts).toEqual([]);   // nothing to migrate
    click('Pin Vieja');
    await flush();
    expect(nodePins).toEqual(['signal/z', 'whatsapp/alfa', 'whatsapp/gone']);
    click('Reorder pinned');
    pin('Move Vieja up').dispatchEvent(new Event('click'));
    await flush();
    expect(nodePins).toEqual(['signal/z', 'whatsapp/gone', 'whatsapp/alfa']);
    click('Reorder pinned');
    click('Unpin Zeta');
    await flush();
    expect(nodePins).toEqual(['whatsapp/gone', 'whatsapp/alfa']);
    v.dispose();
  });

  it('first load with none on the node: this phone\'s pins go up once, the list unchanged', async () => {
    store.set(PINS, JSON.stringify(['whatsapp/gone', 'signal/z']));
    const { v, names } = await show();
    expect(pinPuts).toEqual([['whatsapp/gone', 'signal/z']]);
    expect(topOf(names, 2)).toEqual(['Vieja', 'Zeta']);
    v.dispose();
  });

  it('the node unreachable: the cached pins serve, a pin is kept on the phone, no error shown', async () => {
    nodeDown = true;
    store.set(PINS, JSON.stringify(['signal/z']));
    const { v, names, click } = await show();
    expect(topOf(names, 1)).toEqual(['Zeta']);
    click('Pin Alfa');
    await flush();
    expect(JSON.parse(store.get(PINS))).toEqual(['signal/z', 'whatsapp/alfa']);
    expect(err.textContent ?? '').toBe('');
    v.dispose();
  });

  it('a guest asks the node for no pins', async () => {
    role = 'guest';
    const { v } = await show();
    expect(fetched).not.toContain('/app/pins');
    v.dispose();
  });
  const topOf = (names, n) => names().slice(0, n).map((x) => x.split(':')[1]);

  it('pinned chats stay on top in the stored order whatever the sort; an older stored list is that order', async () => {
    store.set(PINS, JSON.stringify(['whatsapp/gone', 'signal/z', 'whatsapp/alfa']));
    const { v, names, sortBy } = await show();
    expect(topOf(names, 4)).toEqual(['Vieja', 'Zeta', 'Alfa', 'Familia']);
    sortBy('name');
    expect(topOf(names, 4)).toEqual(['Vieja', 'Zeta', 'Alfa', 'Familia']);
    sortBy('network');
    expect(topOf(names, 4)).toEqual(['Vieja', 'Zeta', 'Alfa', 'Maria']);
    v.dispose();
  });

  it('⋮ offers reordering with two pins or more, and ends it; moves ▲ ▼ are on the pinned rows then, each named by its chat; the first has no up, the last no down', async () => {
    const { v, pin, click, rows, reorderRow } = await show();
    expect(reorderRow()).toBeNull();
    click('Pin Zeta');
    expect(reorderRow()).toBeNull();
    click('Pin Vieja'); click('Pin Alfa');
    expect(reorderRow()).toBe('off');
    expect(pin('Move Zeta up')).toBeNull();
    click('Reorder pinned');
    expect(reorderRow()).toBe('on');
    expect(pin('Move Zeta up').disabled).toBeDefined();
    expect(pin('Move Zeta down').disabled).toBeUndefined();
    expect(pin('Move Alfa down').disabled).toBeDefined();
    expect(pin('Move Vieja up').disabled).toBeUndefined();
    expect(pin('Move Familia up')).toBeNull();   // not a pinned one
    expect(v.el.all((e) => e.className === 'move')).toHaveLength(6);
    expect(rows()[0].find((e) => e['aria-label'])?.['aria-label']).toBe('Signal');   // still no part of the row's link
    click('Reorder pinned');
    expect(pin('Move Zeta down')).toBeNull();
    v.dispose();
  });

  it('a move: the chat goes one place, kept in the stored list, the sort not changing it; the focus stays on that chat\'s move that is still there', async () => {
    const { v, names, click, sortBy, pin, reorderRow } = await show();
    click('Pin Zeta'); click('Pin Vieja'); click('Pin Alfa');
    click('Reorder pinned');
    click('Move Alfa up');
    expect(topOf(names, 3)).toEqual(['Zeta', 'Alfa', 'Vieja']);
    expect(JSON.parse(store.get(PINS))).toEqual(['signal/z', 'whatsapp/alfa', 'whatsapp/gone']);
    expect(focused['aria-label']).toBe('Move Alfa up');
    click('Move Alfa up');
    expect(topOf(names, 3)).toEqual(['Alfa', 'Zeta', 'Vieja']);
    expect(focused['aria-label']).toBe('Move Alfa down');   // it is first: no up to stay on
    sortBy('name');
    expect(topOf(names, 3)).toEqual(['Alfa', 'Zeta', 'Vieja']);
    expect(reorderRow()).toBe('on');
    v.dispose();
    const again = await show();
    expect(topOf(again.names, 3)).toEqual(['Alfa', 'Zeta', 'Vieja']);
    again.v.dispose();
  });

  it('with a search, a move goes past the pinned chat shown next to it, the hidden ones keep their places', async () => {
    store.set(PINS, JSON.stringify(['signal/z', 'whatsapp/alfa', 'whatsapp/gone']));
    const { v, names, click, type } = await show();
    await type('e');   // Zeta and Vieja; Alfa has no e
    click('Reorder pinned');
    click('Move Vieja up');
    expect(topOf(names, 2)).toEqual(['Vieja', 'Zeta']);
    expect(JSON.parse(store.get(PINS))).toEqual(['whatsapp/gone', 'signal/z', 'whatsapp/alfa']);
    v.dispose();
  });

  it('a pinned chat the node stops listing leaves one: the reorder mode ends and its button goes', async () => {
    const { v, click, pin, reorderRow } = await show();
    click('Pin Zeta'); click('Pin Alfa');
    click('Reorder pinned');
    convs = convs.filter((c) => c.title !== 'Alfa');
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(reorderRow()).toBeNull();
    expect(pin('Move Zeta down')).toBeNull();
    convs = CONVS();
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(reorderRow()).toBe('off');
    v.dispose();
  });

  it('a guest has no reorder', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    const { v, reorderRow } = await show();
    expect(reorderRow()).toBeNull();
    v.dispose();
  });
});

describe('what is new since a chat was last opened on this phone', () => {
  const SEEN = 'egpt-chats-seen', COUNT = 'egpt-chats-count';
  const seen = (o) => store.set(SEEN, JSON.stringify({ init: true, seen: o }));
  const withIn = (key, ins) => { const c = convs.find((x) => x.conversation === key); c.in = ins; };
  beforeEach(() => { convs.find((c) => c.conversation === TG).title = 'Trabajo'; });   // two Familias would be told apart by position

  it('first use: nothing is marked, whatever the node says; everything counts as seen from then on', async () => {
    withIn(WA, [4000, 5000]); withIn(TG, [8000, 9000]);
    chats.find((c) => c.id === 'app:egpt').in = [1500];
    const { v, marked } = await show();
    expect(marked()).toEqual([]);
    expect(JSON.parse(store.get(SEEN))).toEqual({ init: true, seen: { [WA]: [5000, 1], [TG]: [9000, 1], 'app:egpt': [1500, 1] } });
    withIn(TG, [8000, 9000, 9500]);
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(marked()).toEqual(['Trabajo']);
    v.dispose();
  });

  it('a chat is marked when lines from others came after the last one seen: its title bold (class new) and a badge with the number, "9+" above nine; nothing for the ones seen', async () => {
    seen({ [WA]: [5000, 1], [TG]: [9000, 1], 'whatsapp/alfa': [0, 0], 'app:egpt': [1000, 1] });
    withIn(WA, [4000, 5000, 6000, 7000]);
    withIn(TG, [9000]);
    withIn('whatsapp/alfa', Array.from({ length: 10 }, (_, i) => 100 + i));
    chats.find((c) => c.id === 'app:egpt').in = [1000, 1500];
    const { v, marked, badge } = await show();
    expect(marked().sort()).toEqual(['Alfa', 'Familia']);
    expect([badge('Alfa').text(), badge('Alfa')['aria-label']]).toEqual(['9+', '9+ new']);
    const own = v.el.find((e) => e.className === 'tile new').find((k) => k.className === 'unread n');   // e's own chat
    expect([own.text(), own['aria-label']]).toEqual(['1', '1 new']);
    expect(badge('Familia').text()).toBe('2');
    expect(badge('Maria')).toBeNull();
    v.dispose();
  });

  it('the time says its minute, so a second line in the minute last seen counts: seen [t, 1] and two at t is one new', async () => {
    seen({ [TG]: [9000, 1] });
    withIn(TG, [8000, 9000, 9000]);
    const { v, badge } = await show();
    expect(badge('Trabajo').text()).toBe('1');
    v.dispose();
  });

  it('the counter off (egpt-chats-count: off): the dot alone, still told to a screen reader; any other value, or none: the number', async () => {
    seen({ [TG]: [9000, 1] });
    withIn(TG, [9500, 9600, 9700]);
    store.set(COUNT, 'off');
    let r = await show();
    expect([r.badge('Trabajo').text(), r.badge('Trabajo')['aria-label']]).toEqual(['', 'New']);
    r.v.dispose();
    store.set(COUNT, 'on');
    r = await show();
    expect(r.badge('Trabajo').text()).toBe('3');
    r.v.dispose();
  });

  it('a refresh with new lines marks the row without redrawing the rest; the badge goes when the chat is seen', async () => {
    seen({ [TG]: [9000, 1] });
    withIn(TG, [9000]);
    const { v, marked, badge } = await show();
    expect(marked()).toEqual([]);
    withIn(TG, [9000, 9100]);
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(badge('Trabajo').text()).toBe('1');
    v.dispose();
    seen({ [TG]: [9100, 1] });
    const again = await show();
    expect(again.marked()).toEqual([]);
    again.v.dispose();
  });

  it('a door the node no longer lists is marked by its own `in`, under the conversation', async () => {
    seen({ 'whatsapp/gone': [0, 0] });
    chats.find((c) => c.conversation === 'whatsapp/gone').in = [60, 70];
    const { v, marked, badge } = await show();
    expect(marked()).toEqual(['Vieja']);
    expect(badge('Vieja').text()).toBe('2');
    v.dispose();
  });

  it('a guest has the mark on its own chats (the node says it for them alone) and nothing else changes', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000, in: [1500] }];
    seen({ 'app:g.maria.egpt': [1000, 1] });
    const { v, marked, names } = await show();
    expect(marked()).toEqual(['E']);
    expect(names()).toEqual(['null:E']);
    v.dispose();
  });

  it('an older node (no `in`): no mark, no error', async () => {
    const { v, marked } = await show();
    expect(marked()).toEqual([]);
    expect(err.textContent).toBeUndefined();
    v.dispose();
  });

  it('a broken or blocked store: the list still works, nothing is marked, the error is shown', async () => {
    store.set(SEEN, 'not json');
    withIn(TG, [9000]);
    const { v, names, marked } = await show();
    expect(names()).toHaveLength(7);
    expect(marked()).toEqual([]);
    expect(err.textContent).toMatch(/JSON|Unexpected/);
    v.dispose();
  });
});

describe('the strip: Saved and the beings, the list\'s first item', () => {
  const NODE = () => [{ handle: 'n', name: 'Nube', emoji: '☁️' }, { handle: 'e', name: 'E', emoji: '🐶' }, { handle: 'meca', name: 'meca', emoji: '🔧' }];
  beforeEach(() => {
    nodeBeings = NODE();
    chats.push({ id: 'app:meca', title: 'meca', being: 'meca', emoji: '🔧', conversation: null, last_ts: 9999 });
  });
  const list = (v) => v.el.find((e) => e.className === 'list');
  const strip = (v) => v.el.find((e) => e.className === 'strip');
  const tiles = (v) => strip(v)?.kids ?? [];
  const labels = (v) => tiles(v).map((x) => x.find((k) => k.className === 'label').text());
  const tileOf = (v, name) => tiles(v).find((x) => x.find((k) => k.className === 'label').text() === name);
  const tap = (e) => e.dispatchEvent(new Event('click'));
  const refresh = async () => { doc.dispatchEvent(new Event('visibilitychange')); await flush(); };

  it('first in the list, above the pins, in the node\'s order whatever the sort or the activity; no own chat is a row below', async () => {
    store.set('egpt-chats-pins', JSON.stringify(['signal/z', 'app:meca']));
    const { v, names, sortBy, pin } = await show();
    for (const sort of ['recent', 'name', 'network']) {
      sortBy(sort);
      expect(list(v).kids[0]).toBe(strip(v));
      expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
      expect(names()).toHaveLength(7);
      expect(names().filter((n) => /:(E|meca)$/.test(n))).toEqual([]);
      expect(names()).toContain('app:Maria');   // a DM with a person stays a row
    }
    expect(menuItem(v, 'Reorder pinned')).toBeUndefined();   // the pinned own chat is no pinned row
    v.dispose();
  });

  it('a being\'s own chat: a link with its emoji and unread mark, no network icon; a being without one: a button that makes it, once', async () => {
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: {} }));
    chats.find((c) => c.id === 'app:egpt').in = [1000, 1500];
    const { v } = await show();
    const e = tileOf(v, 'E');
    expect([e.tagName, e.href, e.find((k) => k.className === 'avatar').text()]).toEqual(['a', '#/chat/app%3Aegpt', '🐶']);
    expect(e.find((k) => k.className === 'unread n')['aria-label']).toBe('2 new');
    expect(strip(v).all((k) => k.className.startsWith('net '))).toEqual([]);
    const made = tileOf(v, 'Nube');
    expect(made.tagName).toBe('button');
    tap(made); tap(made);
    await flush();
    expect(posts).toEqual([{ being: 'n' }]);
    expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Ae.dddddddddddd');
    v.dispose();
  });

  it('a being that cannot be made: the error is shown', async () => {
    const { v } = await show();
    node.mockImplementationOnce(async () => json({ error: 'no such being on this node' }, 404));
    tap(tileOf(v, 'Nube'));
    await flush();
    expect(err.textContent).toContain('no such being');
    expect(loc.assign).not.toHaveBeenCalled();
    v.dispose();
  });

  it('a search has rows and no strip, own chats found among them', async () => {
    const { v, names, type } = await show();
    await type('meca');
    expect(strip(v)).toBeNull();
    expect(names()).toEqual(['app:meca']);
    await type('');
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    v.dispose();
  });

  it('a hold on a tile: Archive, no Pin; archived, it has no tile and is in Archived; unarchived it is back', async () => {
    const { v, names } = await show();
    const menu = () => v.el.find((e) => e.className === 'pressmenu chatmenu');
    const entry = (label) => menu().find((e) => e.tagName === 'button' && e.text() === label);
    tileOf(v, 'E').dispatchEvent(new Event('contextmenu', { cancelable: true }));
    expect(menu().all((e) => e.tagName === 'button').map((b) => b.text())).toEqual(['Archive']);
    tap(entry('Archive'));
    expect(labels(v)).toEqual(['Nube', 'meca']);
    tap(v.el.find((e) => e.className === 'row archived'));
    expect(strip(v)).toBeNull();
    expect(names().slice(1)).toEqual(['app:E']);   // after the way back
    tap(v.el.find((e) => e['aria-label'] === 'Options for E'));
    tap(entry('Unarchive'));
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    v.dispose();
  });

  it('the sideways scroll is kept through a redraw', async () => {
    const { v, sortBy } = await show();
    const el = strip(v), replace = list(v).replaceChildren.bind(list(v));
    list(v).replaceChildren = (...k) => { el.scrollLeft = 0; replace(...k); };   // a browser forgets it when the element is taken out
    el.scrollLeft = 120;
    sortBy('name');
    expect(strip(v)).toBe(el);
    expect(el.scrollLeft).toBe(120);
    v.dispose();
  });

  it('drawn at once from the phone\'s copy, beings too; a status that then fails keeps them and the list', async () => {
    (await show()).v.dispose();
    statusDown = true;
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    await flush();
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    expect(list(v).all((e) => e.className === 'title').length).toBeGreaterThan(0);
    v.dispose();
  });

  it('a copy from before the beings were kept: its own chats, then the node\'s beings', async () => {
    store.set('egpt-chats-cache', JSON.stringify({ chats, convs, guest: false }));
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    expect(labels(v)).toEqual(['E', 'meca']);
    await flush();
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    expect(JSON.parse(store.get('egpt-chats-cache')).beings).toEqual(NODE());
    await refresh();
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    v.dispose();
  });

  it.each([['fails', () => { statusDown = true; }], ['names no beings', () => { nodeBeings = undefined; }]])('a status that %s: the own chats there are stay in the strip', async (_, set) => {
    set();
    const { v, names } = await show();
    expect(labels(v)).toEqual(['E', 'meca']);
    expect(names()).toHaveLength(7);
    v.dispose();
  });

  it('an own chat of a being the node does not list goes last', async () => {
    nodeBeings = NODE().slice(0, 2);
    const { v } = await show();
    expect(labels(v)).toEqual(['Nube', 'E', 'meca']);
    nodeBeings = NODE().slice(2);
    v.dispose();
    const again = await show();
    expect(labels(again.v)).toEqual(['meca', 'E']);
    again.v.dispose();
  });

  it('it leaves with the list scrolled down and comes back on the way up, from anywhere', async () => {
    nodeBeings = [{ handle: 'e', name: 'E', emoji: '🐶' }];
    const { v } = await show();
    const scroller = list(v).parentNode, el = strip(v);
    el.offsetHeight = 60;
    const at = (top) => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); return el.style.top; };
    expect([at(25), at(400), at(900)]).toEqual(['-25px', '-60px', '-60px']);
    expect([at(880), at(890), at(800), at(810)]).toEqual(['-40px', '-50px', '0px', '-10px']);
    expect(at(0)).toBe('0px');
    v.dispose();
  });

  it('a guest has no strip: its own chats are rows', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    const { v, names } = await show();
    expect(strip(v)).toBeNull();
    expect(names()).toEqual(['null:E']);
    v.dispose();
  });
});

describe('the strip in an app linked to several nodes', () => {
  // Times are relative to a fixed local noon, so "today" and the hour read the same in every time zone.
  const NOW = new Date(2001, 4, 10, 23, 0).getTime(), TODAY = new Date(2001, 4, 10, 21, 5).getTime(), BEFORE = new Date(2001, 4, 7, 12, 0).getTime();
  const LINKED = () => [
    { node: 'n1', name: 'kg', here: true, up: true, seen: TODAY, beings: [{ handle: 'e', name: 'E', emoji: '🐶' }] },
    { node: 'n2', name: 'do', here: false, up: null, seen: 0, beings: [{ handle: 'wren', name: 'wren', emoji: '🐦' }, { handle: 'e', name: 'E', emoji: '🐶' }] },
    { node: 'n3', name: 'nu', here: false, up: false, seen: TODAY, beings: [{ handle: 'n', name: 'Nube', emoji: '☁️' }] },
  ];
  let answer, openBeing;
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    nodeBeings = [{ handle: 'e', name: 'E', emoji: '🐶' }, { handle: 'meca', name: 'meca', emoji: '🔧' }];
    answer = JSON.stringify(LINKED());
    openBeing = vi.fn();
    window.egptNative = { nodeBeings: () => answer, openBeing };
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const strip = (v) => v.el.find((e) => e.classList.contains('strip'));
  const part = (x, c) => x.find((k) => k.className === c)?.text() ?? null;
  const tiles = (v) => strip(v).kids.map((x) => [part(x, 'label'), part(x, 'where')]);
  const tileAt = (v, label, where = null) => strip(v).kids.find((x) => part(x, 'label') === label && part(x, 'where') === where);
  const changed = (list) => { answer = typeof list === 'string' ? list : JSON.stringify(list); window.dispatchEvent(new Event('egpt-beings')); };
  const PLAIN = [['E', null], ['meca', null]];

  it('this node\'s beings as ever, then the other nodes\' in the app\'s order, each with its node; "here" is not drawn twice', async () => {
    const { v } = await show();
    expect(tiles(v)).toEqual([['E', 'kg'], ['meca', null], ['wren', null], ['E', 'do'], ['Nube', null]]);   // a node only where two have the name
    expect(tileAt(v, 'E', 'kg').href).toBe('#/chat/app%3Aegpt');
    expect(fetched.filter((u) => !['/app/status', '/app/chats', '/app/conversations', '/app/pending', '/app/node/work', '/app/pins', '/app/notes?since=0'].includes(u))).toEqual([]);
    v.dispose();
  });

  it('a tap on another node\'s being asks the app for it, and makes nothing here', async () => {
    const { v } = await show();
    tileAt(v, 'E', 'do').dispatchEvent(new Event('click'));
    tileAt(v, 'Nube').dispatchEvent(new Event('click'));
    await flush();
    expect(openBeing.mock.calls).toEqual([['n2', 'e'], ['n3', 'n']]);
    expect(posts).toEqual([]);
    v.dispose();
  });

  it('a node not answering: dimmed, its name and since when as the title; one not known yet is not', async () => {
    const { v } = await show();
    const down = tileAt(v, 'Nube');
    expect([down.tagName, down.className, down.title, down['aria-label']]).toEqual(['button', 'tile down', 'Nube · nu, last seen 21:05', 'Nube · nu, last seen 21:05']);
    expect([tileAt(v, 'wren').className, tileAt(v, 'wren').title]).toEqual(['tile', undefined]);
    v.dispose();
  });

  it('last seen another day: the date; never: no time; in Spanish', async () => {
    store.set('egpt-lang', 'es');
    const list = LINKED();
    list[1] = { ...list[1], up: false, seen: BEFORE };
    list[2] = { ...list[2], seen: 0 };
    answer = JSON.stringify(list);
    const { v } = await show();
    expect(tileAt(v, 'wren').title).toBe(`wren · do, visto ${new Date(BEFORE).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}`);
    expect(tileAt(v, 'Nube').title).toBe('Nube · nu');
    v.dispose();
  });

  it('this node said to be down: its own tiles dimmed too, an unread one still told', async () => {
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: {} }));
    chats.find((c) => c.id === 'app:egpt').in = [1500];
    const list = LINKED();
    list[0].up = false;
    answer = JSON.stringify(list);
    const { v } = await show();
    const e = tileAt(v, 'E', 'kg');
    expect([e.className, e['aria-label']]).toEqual(['tile new down', 'E · kg, last seen 21:05, New']);
    v.dispose();
  });

  it.each([
    ['one node', () => { answer = JSON.stringify(LINKED().slice(0, 1).map((n) => ({ ...n, up: false }))); }],
    ['an older app (no function)', () => { window.egptNative = {}; }],
    ['a browser', () => { delete window.egptNative; }],
    ['a page that may not know ("")', () => { answer = ''; }],
    ['not JSON', () => { answer = '[{'; }],
    ['not a list', () => { answer = '{"node":"n2"}'; }],
    ['entries that are no nodes', () => { answer = '[null, 3, {"node":"n2"}]'; }],
    ['a function that throws', () => { window.egptNative.nodeBeings = () => { throw new Error('gone'); }; }],
  ])('%s: the strip as with one node, and the list whole', async (_, set) => {
    set();
    const { v, names } = await show();
    expect(tiles(v)).toEqual(PLAIN);
    expect(strip(v).className).toBe('strip');
    expect(strip(v).all((k) => k.title || k['aria-label']?.includes('·'))).toEqual([]);
    expect(names()).toHaveLength(7);
    expect(err.textContent).toBeUndefined();
    v.dispose();
  });

  it('egpt-beings draws it again, the sideways scroll kept; not after dispose', async () => {
    const { v } = await show();
    const el = strip(v), replace = el.replaceChildren.bind(el);
    el.replaceChildren = (...k) => { el.scrollLeft = 0; replace(...k); };
    el.scrollLeft = 90;
    const list = LINKED();
    list[2].up = true;
    changed(list);
    expect([strip(v), el.scrollLeft, tileAt(v, 'Nube').className]).toEqual([el, 90, 'tile']);
    changed('');
    expect(tiles(v)).toEqual(PLAIN);
    v.dispose();
    changed(LINKED());
    expect(tiles(v)).toEqual(PLAIN);
  });

  it('no strip in a search', async () => {
    const { v, type } = await show();
    await type('alfa');
    expect(strip(v)).toBeNull();
    v.dispose();
  });

  it('a guest page is as it was', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    const { v, names } = await show();
    expect(strip(v)).toBeNull();
    expect(names()).toEqual(['null:E']);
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
    node.mockImplementation(original);
  });
});

describe('New chat: searching a person', () => {
  let answers, asked, statusSays;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    asked = []; statusSays = { you: { role: 'operator' }, people: true, beings: [{ handle: 'e', name: 'E' }] };
    answers = { people: [{ contact: 'ref1', name: 'Test Person', network: 'whatsapp', phone: '+15550100' }], unanswered: ['telegram'] };
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method === 'POST') { posts.push(JSON.parse(init.body)); return json({ id: 'app:~.aaaaaaaaaaaa' }); }
      if (url === '/app/status') return json(statusSays);
      if (url.startsWith('/app/people')) { asked.push(url); return json(answers); }
      return json([]);
    }));
    loc.replace = vi.fn();
  });
  afterEach(() => { vi.useRealTimers(); });
  async function page() {
    const { newChatView } = await import('../src/bridges/app-ui/chats.js');
    const v = newChatView(null);
    await flush();
    const box = v.el.find((e) => e.className === 'people');
    const input = box.find((e) => e.tagName === 'input');
    const type = async (q) => { input.value = q; input.dispatchEvent(new Event('input')); await vi.advanceTimersByTimeAsync(400); await flush(); };
    return { v, box, input, type };
  }

  it('asks after a pause, once; a result opens the chat by its ref; a silent network is said; nothing matching too', async () => {
    const { v, box, input, type } = await page();
    expect(box.hidden).toBe(false);
    for (const q of ['t', 'te']) { input.value = q; input.dispatchEvent(new Event('input')); }
    await type('test p');
    expect(asked).toEqual(['/app/people?q=test%20p']);
    const row = box.find((e) => e.classList.contains('row'));
    expect([row.find((k) => k.className === 'title').text(), row.find((k) => k.className === 'sub').text(), row.find((k) => k.className.startsWith('net ')).className]).toEqual(['Test Person', '+15550100', 'net whatsapp']);
    expect(box.text()).toContain('No answer from Telegram.');
    expect(focused).toBeNull();
    window.dispatchEvent(new Event('egpt-back'));
    await flush();
    expect(box.find((e) => e.classList.contains('row'))).toBe(row);
    row.dispatchEvent(new Event('click'));
    await flush();
    expect(posts).toEqual([{ contact: 'ref1' }]);
    answers = { people: [], unanswered: [] };
    await type('nobody');
    expect(box.text()).toBe('No one matches.');
    v.dispose();
  });

  it.each([['an older node', { you: { role: 'operator' }, beings: [] }], ['a guest', { you: { role: 'guest' }, people: true, beings: [] }]])('%s: no box', async (_, status) => {
    statusSays = status;
    const { v, box } = await page();
    expect(box.hidden).toBe(true);
    v.dispose();
  });
});

describe('New chat with an empty box: previous searches and recent chats', () => {
  let asked, people, status;
  const chat = (n) => ({ conversation: `whatsapp/g${n}`, title: `Group ${n}`, surface: 'whatsapp', beings: beings('e'), last_ts: n, chat: null });
  const copy = (more = {}) => store.set('egpt-chats-cache', JSON.stringify({ chats: CHATS(), convs: [...CONVS(), ...Array.from({ length: 9 }, (_, n) => chat(n + 1))], guest: false, beings: NODE_E, ...more }));
  const NODE_E = [{ handle: 'e', name: 'E' }];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    asked = []; status = { you: { role: 'operator' }, people: true, beings: NODE_E };
    people = [{ contact: 'ref1', name: 'Test Person', network: 'whatsapp', phone: '+15550100' }];
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method === 'POST') { posts.push(JSON.parse(init.body)); return json({ id: 'app:~.aaaaaaaaaaaa' }); }
      asked.push(url);
      if (url === '/app/status') return json(status);
      if (url.startsWith('/app/people')) return json({ people, unanswered: [] });
      return json([]);
    }));
    loc.replace = vi.fn();
    copy();
  });
  afterEach(() => { vi.useRealTimers(); });
  async function page() {
    const { newChatView } = await import('../src/bridges/app-ui/chats.js');
    const v = newChatView(null);
    const first = v.el.text();
    await flush();
    const box = v.el.find((e) => e.className === 'people'), input = box.find((e) => e.tagName === 'input');
    const body = v.el.find((e) => e.className === 'list');
    const chips = () => box.find((e) => e.className === 'chips');
    const past = () => (chips().hidden ? [] : chips().all((e) => e.tagName === 'button').map((e) => e.text()));
    const chip = (label) => chips().all((e) => e.tagName === 'button').find((e) => e.text() === label);
    const titles = (root) => root.all((e) => e.classList.contains('row')).map((r) => r.find((k) => k.className === 'title').text());
    const type = async (q) => { input.value = q; input.dispatchEvent(new Event('input')); await vi.advanceTimersByTimeAsync(400); await flush(); };
    const tap = async (e) => { e.dispatchEvent(new Event('click')); await flush(); };
    const row = (title) => v.el.all((e) => e.classList.contains('row')).find((r) => r.find((k) => k.className === 'title')?.text() === title);
    return { v, first, box, input, body, past, chip, titles, type, tap, row };
  }
  const RECENT = ['Familia', 'Alfa', 'Familia', 'Maria', 'Zeta', 'Peña Club', ...[9, 8, 7, 6].map((n) => `Group ${n}`)];

  it('the 10 newest chats with people and groups, from the phone\'s copy in the first frame, no own chat, none archived, with no request of their own', async () => {
    store.set('egpt-chats-archived', JSON.stringify(['whatsapp/gone']));
    const p = await page();
    expect(p.first).toContain('Recent chats');
    expect(p.first).toContain('Group 9');
    expect(p.titles(p.body)).toEqual(['E', ...RECENT]);
    expect(asked.sort()).toEqual(['/app/contacts', '/app/status']);
    expect(p.row('Maria').href).toBe('#/chat/app%3Adm.maria');
    await p.tap(p.row('Group 9'));
    expect(posts).toEqual([{ conversation: 'whatsapp/g9' }]);
    p.v.dispose();
  });

  it('a guest has none', async () => {
    copy({ guest: true });
    status = { you: { role: 'guest' }, beings: NODE_E };
    const p = await page();
    expect(p.v.el.text()).not.toContain('Recent chats');
    p.v.dispose();
  });

  it('a search that led to opening someone is kept, newest first, once, 8 at most; a tap on it searches at once; Clear forgets them', async () => {
    store.set('egpt-chats-found', JSON.stringify(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']));
    let p = await page();
    await p.type('nobody opened');
    await p.type('');
    await p.type('Three');
    await p.tap(p.row('Test Person'));
    expect(JSON.parse(store.get('egpt-chats-found'))).toEqual(['Three', 'one', 'two', 'four', 'five', 'six', 'seven', 'eight']);
    await p.type('new one');
    await p.tap(p.row('Test Person'));
    p.v.dispose();
    p = await page();
    expect(p.past()).toEqual(['new one', 'Three', 'one', 'two', 'four', 'five', 'six', 'seven', 'Clear']);
    asked = [];
    await p.tap(p.chip('one'));
    expect(p.input.value).toBe('one');
    expect(asked).toEqual(['/app/people?q=one']);
    expect(focused).toBeNull();
    await p.type('');
    await p.tap(p.chip('Clear'));
    expect(p.past()).toEqual([]);
    expect(JSON.parse(store.get('egpt-chats-found'))).toEqual([]);
    p.v.dispose();
  });

  it('with no storage there are none, and no error', async () => {
    vi.stubGlobal('localStorage', { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
    const p = await page();
    await p.type('test');
    await p.tap(p.row('Test Person'));
    await p.type('');
    expect(p.past()).toEqual([]);
    p.v.dispose();
  });

  it('a search hides both: the chats of that title first, accents folded, then the node\'s people and groups, none of them twice; emptied, all is back', async () => {
    store.set('egpt-chats-found', JSON.stringify(['old']));
    people = [{ contact: 'g1', name: 'Peña Club', network: 'matrix', kind: 'group', conversation: 'matrix/!p' }, { contact: 'g2', name: 'Pena Norte', network: 'whatsapp', kind: 'group' }];
    const p = await page();
    await p.type('pena');
    expect([p.body.hidden, p.past()]).toEqual([true, []]);
    expect(p.box.all((e) => e.className === 'group').map((e) => e.text())).toEqual(['Chats', 'People and groups']);
    expect(p.titles(p.box)).toEqual(['Peña Club', 'Pena Norte']);
    const group = p.row('Pena Norte');
    expect([group.find((k) => k.className === 'sub').text(), group.find((k) => k['data-icon'])['data-icon']]).toEqual(['group', 'users']);
    await p.tap(p.row('Peña Club'));
    expect(posts).toEqual([{ conversation: 'matrix/!p' }]);
    expect(JSON.parse(store.get('egpt-chats-found'))).toEqual(['pena', 'old']);
    await p.type('');
    expect([p.body.hidden, p.past(), p.titles(p.box)]).toEqual([false, ['pena', 'old', 'Clear'], []]);
    p.v.dispose();
  });
});

describe('the list is live: no reload button, no blank on open', () => {
  const sources = [];
  class FakeES {
    constructor(url) { this.url = url; this.readyState = 1; sources.push(this); }
    close() { this.readyState = 2; }
  }
  beforeEach(() => { sources.length = 0; vi.stubGlobal('EventSource', FakeES); });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  it('the header has no reload button', async () => {
    const { v } = await show();
    expect(v.el.all((e) => e.tagName === 'button' && /reload/.test(e.className))).toEqual([]);
    v.dispose();
  });

  it('an event from the node re-reads the list, once for a burst; the stream asks for conversation ticks (an operator\'s alone)', async () => {
    const { v, names } = await show();
    await flush();
    expect(sources.map((s) => s.url)).toEqual(['/app/events?chats=1']);
    const before = fetched.filter((u) => u === '/app/chats').length;
    convs.push({ conversation: 'whatsapp/nueva', title: 'Nueva', surface: 'whatsapp', beings: beings('e'), last_ts: 9500, chat: null });
    for (let i = 0; i < 3; i++) sources[0].onmessage({ data: '{"chats_changed":1}' });
    await wait(450);
    await flush();
    expect(fetched.filter((u) => u === '/app/chats')).toHaveLength(before + 1);
    expect(names()[0]).toBe('whatsapp:Nueva');
    v.dispose();
    expect(sources[0].readyState).toBe(2);
  });

  it('a guest\'s stream is the plain one', async () => {
    role = 'guest';
    const { v } = await show();
    await flush();
    expect(sources.at(-1).url).toBe('/app/events');
    v.dispose();
  });

  it('the page shown again and the network back read it again', async () => {
    const { v } = await show();
    const n = () => fetched.filter((u) => u === '/app/chats').length, before = n();
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(n()).toBe(before + 2);
    v.dispose();
  });

  it('the last list is drawn at once from the phone\'s copy, before the node answers; then the node\'s answer', async () => {
    const first = await show();
    first.v.dispose();
    expect(store.get('egpt-chats-cache')).toContain('Peña Club');
    let release;
    const gate = new Promise((r) => { release = r; });
    node.mockImplementationOnce(async (url, init) => { await gate; return node(url, init); });   // the first read waits
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    const titles = () => v.el.all((e) => e.className === 'title').map((e) => e.text());
    expect(titles()).toContain('Peña Club');
    const drawn = titles();
    release();
    await flush();
    expect(titles()).toEqual(drawn);
    v.dispose();
  });
});
