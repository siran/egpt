// app-ui-chats.test.mjs — the chats list of the web UI (src/bridges/app-ui/chats.js), on a small fake DOM: every conversation
// with a being on it, once, by its own name with its network's icon; the three sorts (recent, A–Z, network), the search
// (accents folded), the pins (on top, in the operator's own order, kept in localStorage); a tap on a conversation with no door makes it;
// a chat with something new since it was last opened on this phone is marked; the beings' own chats among the rows (every linked node's, in the app); a guest sees its own chats alone, with none of those controls.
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
  if (url === '/app/contacts') return json([]);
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
    expect(names()).toEqual(['telegram:Familia', 'whatsapp:Alfa', 'whatsapp:Familia', 'app:Maria', 'other:Zeta', 'app:E', 'matrix:Peña Club', 'whatsapp:Vieja']);   // app:E: e's own chat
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
    expect(openMenu(r.v).map((b) => b.kids[0].text())).toEqual(['Nodes', 'Voice buttons…']);
    r.v.dispose();
  });

  it('⋮: Today, Work, Pending, Sort, Nodes (its sub line names the node); Reorder pinned only with two pins; each goes to its page', async () => {
    const { v, click } = await show();
    expect(openMenu(v).map((b) => b.kids[0].text())).toEqual(['Today', 'Work', 'Pending', 'Sort', 'Nodes', 'Voice buttons…']);
    click('Pin Zeta'); click('Pin Alfa');
    expect(openMenu(v).map((b) => b.kids[0].text())).toEqual(['Today', 'Work', 'Pending', 'Sort', 'Reorder pinned', 'Nodes', 'Voice buttons…']);
    for (const [label, hash] of [['Today', '#/today'], ['Work', '#/work'], ['Pending', '#/pending'], ['Nodes', '#/status'], ['Voice buttons…', '#/voice-buttons']]) {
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
    expect(names()).toEqual(['whatsapp:Alfa', 'app:E', 'telegram:Familia', 'whatsapp:Familia', 'app:Maria', 'matrix:Peña Club', 'whatsapp:Vieja', 'other:Zeta']);
    expect(store.get('egpt-chats-sort')).toBe('name');
    sortBy('network');
    expect(groups()).toEqual(['App', 'Matrix', 'Signal', 'Telegram', 'WhatsApp']);
    expect(names()).toEqual(['app:Maria', 'app:E', 'matrix:Peña Club', 'other:Zeta', 'telegram:Familia', 'whatsapp:Alfa', 'whatsapp:Familia', 'whatsapp:Vieja']);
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
    expect(names()).toHaveLength(8);
    expect(err.textContent).toBe('blocked');
    click('Pin Alfa');
    expect(names()[0]).toBe('whatsapp:Alfa');
    v.dispose();
    vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-chats-pins' ? 'not json' : 'sideways'), setItem() {} });
    const bad = await show();
    expect(bad.names()).toHaveLength(8);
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
    expect(topOf(names, 4)).toEqual(['Vieja', 'Zeta', 'Alfa', 'E']);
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
    expect(marked().sort()).toEqual(['Alfa', 'E', 'Familia']);
    expect([badge('Alfa').text(), badge('Alfa')['aria-label']]).toEqual(['9+', '9+ new']);
    const own = badge('E');   // e's own chat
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
    expect(names()).toHaveLength(8);
    expect(marked()).toEqual([]);
    expect(err.textContent).toMatch(/JSON|Unexpected/);
    v.dispose();
  });
});

describe('the beings\' own chats: rows of the one list', () => {
  const NODE = () => [{ handle: 'n', name: 'Nube', emoji: '☁️' }, { handle: 'e', name: 'E', emoji: '🐶' }, { handle: 'meca', name: 'meca', emoji: '🔧' }];
  beforeEach(() => {
    nodeBeings = NODE();
    chats.push({ id: 'app:meca', title: 'meca', being: 'meca', emoji: '🔧', conversation: null, last_ts: 9999, last: { who: 'meca', text: 'done' } });
  });
  const titleOf = (r) => r.find((k) => k.className === 'title').text();
  const rowOf = (rows, name) => rows().find((r) => titleOf(r) === name);
  const tap = (e) => e.dispatchEvent(new Event('click'));

  it('sorted and pinned like any chat: a link with the being\'s emoji, its last line and unread mark; a being never talked to has no row', async () => {
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: {} }));
    store.set('egpt-chats-pins', JSON.stringify(['app:egpt']));
    chats.find((c) => c.id === 'app:egpt').in = [1000, 1500];
    chats.push({ id: 'app:n', title: 'Nube', being: 'n', emoji: '☁️', conversation: null, last_ts: 0 });   // made, nothing said
    const { v, rows, names } = await show();
    expect(names().slice(0, 3)).toEqual(['app:E', 'app:meca', 'telegram:Familia']);
    expect(names()).toHaveLength(9);
    const e = rowOf(rows, 'E');
    expect([e.tagName, e.href, e.find((k) => k.className === 'avatar').text(), e.find((k) => k.className === 'unread n')['aria-label']])
      .toEqual(['a', '#/chat/app%3Aegpt', '🐶', '2 new']);
    const meca = rowOf(rows, 'meca');
    expect([meca.find((k) => k.className === 'sub').text(), meca.find((k) => k.className === 'where')]).toEqual(['done', null]);
    expect(v.el.find((x) => x.className === 'strip')).toBeNull();
    v.dispose();
  });

  it('a hold: Pin and Archive, as any row; archived, it is in Archived', async () => {
    const { v, rows, names } = await show();
    const menu = () => v.el.find((e) => e.className === 'pressmenu chatmenu');
    rowOf(rows, 'E').dispatchEvent(new Event('contextmenu', { cancelable: true }));
    expect(menu().all((e) => e.tagName === 'button').map((b) => b.text())).toEqual(['Pin', 'Archive']);
    tap(menu().find((e) => e.tagName === 'button' && e.text() === 'Archive'));
    expect(names()).not.toContain('app:E');
    tap(v.el.find((e) => e.className === 'row archived'));
    expect(names().slice(1)).toEqual(['app:E']);   // after the way back
    v.dispose();
  });

  it('drawn at once from the phone\'s copy; a status that then fails keeps them', async () => {
    (await show()).v.dispose();
    statusDown = true;
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    const own = () => v.el.all((e) => e.classList.contains('row')).map(titleOf).filter((x) => x === 'E' || x === 'meca');
    expect(own()).toEqual(['meca', 'E']);
    await flush();
    expect(own()).toEqual(['meca', 'E']);
    v.dispose();
  });

  it('a guest\'s own chat is a row, said or not', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 0 }];
    const { v, names } = await show();
    expect(names()).toEqual(['null:E']);
    v.dispose();
  });
});

describe('the own chats in an app linked to several nodes', () => {
  // Times are relative to a fixed local noon, so "today" and the hour read the same in every time zone.
  const NOW = new Date(2001, 4, 10, 23, 0).getTime(), TODAY = new Date(2001, 4, 10, 21, 5).getTime(), BEFORE = new Date(2001, 4, 7, 12, 0).getTime();
  const LINKED = () => [
    { node: 'n1', name: 'kg', here: true, up: true, seen: TODAY, beings: [{ handle: 'e', name: 'E', emoji: '🐶' }] },
    { node: 'n2', name: 'do', here: false, up: true, seen: 0, beings: [{ handle: 'wren', name: 'wren', emoji: '🐦' }, { handle: 'e', name: 'E', emoji: '🐶' }] },
    { node: 'n3', name: 'nu', here: false, up: false, seen: TODAY, beings: [{ handle: 'n', name: 'Nube', emoji: '☁️' }] },
  ];
  const own = (handle, name, last_ts) => ({ id: `app:${handle}`, title: name, being: handle, emoji: '🐦', conversation: null, last_ts });
  let answer, openBeing, openChat, lists, shared;
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    nodeBeings = [{ handle: 'e', name: 'E', emoji: '🐶' }, { handle: 'meca', name: 'meca', emoji: '🔧' }];
    answer = JSON.stringify(LINKED());
    lists = { n2: [own('wren', 'wren', 8000), own('e', 'E', 7000)], n3: [own('n', 'Nube', 6000)] };
    shared = {};
    openBeing = vi.fn(); openChat = vi.fn();
    window.egptNative = { nodeBeings: () => answer, openBeing, openChat, nodeRead: (node, path, id) => setImmediate(() => {
      const body = path === 'chats' ? lists[node] : path === 'conversations' ? shared[node] ?? [] : [];
      window.dispatchEvent(Object.assign(new Event('egpt-node-read'), { detail: { id, status: body ? 200 : 0, body: JSON.stringify(body) } }));
    }) };
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const part = (x, c) => x.find((k) => k.className === c)?.text() ?? null;
  const beingRows = (rows) => rows().filter((r) => ['E', 'wren', 'Nube'].includes(part(r, 'title')));
  const said = (rows) => beingRows(rows).map((r) => [part(r, 'title'), part(r, 'where')]);
  const at = (rows, name, where = null) => beingRows(rows).find((r) => part(r, 'title') === name && part(r, 'where') === where);
  const tap = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));

  it('every node\'s, by date; the node only where two have the name; another node\'s opens there', async () => {
    const { v, rows } = await show();
    expect(said(rows)).toEqual([['wren', null], ['E', 'do'], ['Nube', null], ['E', 'kg']]);
    expect(at(rows, 'E', 'kg').href).toBe('#/chat/app%3Aegpt');
    tap(at(rows, 'E', 'do'));
    await flush();
    expect(openChat.mock.calls).toEqual([['n2', 'app:e', '']]);
    expect(posts).toEqual([]);
    v.dispose();
  });

  it('a node not answering: its row dimmed, its name and since when as the title; in Spanish too', async () => {
    let r = await show();
    const down = at(r.rows, 'Nube');
    expect([down.classList.contains('down'), down.title]).toEqual([true, 'Nube · nu, last seen 21:05']);
    expect([at(r.rows, 'wren').classList.contains('down'), at(r.rows, 'wren').title]).toEqual([false, undefined]);
    r.v.dispose();
    store.set('egpt-lang', 'es');
    const list = LINKED();
    list[2].seen = BEFORE;
    answer = JSON.stringify(list);
    vi.resetModules();
    r = await show();
    expect(at(r.rows, 'Nube').title).toBe(`Nube · nu, visto ${new Date(BEFORE).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}`);
    r.v.dispose();
  });

  it('a chat both nodes have opens here while this one only restarts, there once it is down for longer', async () => {
    shared.n2 = [{ ...convs[0], chat: 'app:e.000000000001', last_ts: 1 }];
    const row = (rows) => rows().find((r) => part(r, 'title') === convs[0].title && r.find((k) => k.className === `net ${convs[0].surface}`));
    for (const [gone, away] of [[20_000, 0], [120_000, 1]]) {
      const list = LINKED();
      Object.assign(list[0], { up: false, seen: NOW - gone });
      answer = JSON.stringify(list);
      vi.resetModules();
      openChat.mockClear();
      const { v, rows } = await show();
      await flush();
      tap(row(rows));
      await flush();
      expect(openChat).toHaveBeenCalledTimes(away);
      v.dispose();
    }
  });

  it('this node said to be down: its own rows dimmed too', async () => {
    const list = LINKED();
    list[0].up = false;
    answer = JSON.stringify(list);
    const { v, rows } = await show();
    expect([at(rows, 'E', 'kg').classList.contains('down'), at(rows, 'E', 'kg').title]).toEqual([true, 'E · kg, last seen 21:05']);
    v.dispose();
  });

  it('New chat: every linked node\'s beings; another node\'s asks the app for its chat there, this node\'s goes to its doors', async () => {
    const { newChatView } = await import('../src/bridges/app-ui/chats.js');
    const v = newChatView(null);
    await flush();
    const rows = () => v.el.all((e) => e.classList.contains('row'));
    expect(said(rows)).toEqual([['E', 'kg'], ['wren', null], ['E', 'do'], ['Nube', null]]);
    expect(at(rows, 'E', 'kg').href).toBe('#/new/e');
    expect(at(rows, 'Nube').classList.contains('down')).toBe(true);
    tap(at(rows, 'wren'));
    expect(openBeing.mock.calls).toEqual([['n2', 'wren']]);
    expect(posts).toEqual([]);
    answer = '';
    window.dispatchEvent(new Event('egpt-beings'));
    await flush();
    expect(said(rows)).toEqual([['E', null]]);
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
    expect(asked.sort()).toEqual(['/app/contacts', '/app/pins', '/app/status']);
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
    expect(sources.map((s) => s.url)).toEqual(['/app/events?chats=1&seen=1']);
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

describe('the list\'s filters: unread and network', () => {
  const OPEN = 'egpt-chats-filter';
  const byClass = (v, c) => v.el.find((e) => e.className.split(' ').includes(c));
  const button = (v) => byClass(v, 'filterbtn');
  const bar = (v) => byClass(v, 'listchips');
  const chips = (v) => bar(v).all((e) => e.tagName === 'button');
  const label = (c) => c.find((k) => k.className === 'label').text();
  const chip = (v, name) => chips(v).find((c) => label(c) === name);
  const tap = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
  const listText = (v) => byClass(v, 'list').text();
  const showAll = (v) => v.el.find((e) => e.tagName === 'button' && e.text() === 'Show all');
  const refresh = async () => { doc.dispatchEvent(new Event('visibilitychange')); await flush(); };
  const unreadIn = (key, ins) => { convs.find((c) => c.conversation === key).in = ins; };
  async function opened() {
    const r = await show();
    tap(button(r.v));
    return { ...r, pick: (name) => tap(chip(r.v, name)) };
  }
  beforeEach(() => {
    convs.find((c) => c.conversation === TG).title = 'Trabajo';
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: { [WA]: [100, 1], [TG]: [100, 1], 'whatsapp/alfa': [100, 1] } }));
    unreadIn(WA, [200]); unreadIn(TG, [200, 300]);
  });

  it('the button opens and closes a row of chips; Unread first, then the list\'s networks, most chats first; whether it is open is kept', async () => {
    let { v } = await show();
    expect([button(v).hidden, bar(v).hidden, button(v)['aria-expanded']]).toEqual([false, true, 'false']);
    expect(button(v).find((e) => e['data-icon'] === 'list-filter')).toBeTruthy();
    tap(button(v));
    expect([bar(v).hidden, button(v)['aria-expanded'], store.get(OPEN)]).toEqual([false, 'true', '1']);
    expect(chips(v).map(label)).toEqual(['Unread', 'WhatsApp', 'App', 'Matrix', 'Signal', 'Telegram']);
    expect(chip(v, 'Telegram').find((e) => e.className === 'net telegram')).toBeTruthy();
    expect(chip(v, 'Unread').find((e) => e.className === 'unread n').text()).toBe('2');
    expect(chip(v, 'WhatsApp').find((e) => e.className === 'unread n')).toBeNull();
    v.dispose();
    ({ v } = await show());
    expect(bar(v).hidden).toBe(false);
    tap(button(v));
    expect([bar(v).hidden, store.get(OPEN)]).toEqual([true, '0']);
    v.dispose();
  });

  it('Unread combines with one network; tapping again clears; the button is marked only while the row is closed over a chosen filter', async () => {
    const { v, names, pick } = await opened();
    pick('Unread');
    expect(names()).toEqual(['telegram:Trabajo', 'whatsapp:Familia']);
    pick('WhatsApp');
    expect(names()).toEqual(['whatsapp:Familia']);
    expect([chip(v, 'Unread')['aria-pressed'], chip(v, 'WhatsApp')['aria-pressed']]).toEqual(['true', 'true']);
    pick('Telegram');
    expect(names()).toEqual(['telegram:Trabajo']);
    expect(chip(v, 'WhatsApp')['aria-pressed']).toBe('false');
    expect(button(v).className).toBe('icon filterbtn');
    tap(button(v));
    expect([button(v).className, button(v)['aria-label']]).toEqual(['icon filterbtn on', 'Filter chats, on']);
    tap(button(v));
    pick('Telegram'); pick('Unread');
    expect(names()).toHaveLength(8);
    tap(button(v));
    expect(button(v).className).toBe('icon filterbtn');
    v.dispose();
  });

  it('a chat opened while Unread is on stays until another is opened or the filter changes; new messages bring chats in', async () => {
    let { v, names, pick, rows } = await opened();
    pick('Unread');
    const read = async () => (await import('../src/bridges/app-ui/unread.js')).markSeen(WA, [200]);
    tap(rows().find((r) => r.href === '#/chat/app%3Awren.bbbbbbbbbbbb'));
    await read();   // as the chat does
    await refresh();
    expect(names()).toEqual(['telegram:Trabajo', 'whatsapp:Familia']);
    v.dispose();
    const { openedChat } = await import('../src/bridges/app-ui/chats.js');
    openedChat('app:wren.bbbbbbbbbbbb');   // the route says the same chat again
    ({ v, names, rows } = await show());
    expect(names()).toEqual(['telegram:Trabajo', 'whatsapp:Familia']);
    unreadIn('whatsapp/alfa', [400]);
    await refresh();
    expect(names()).toEqual(['telegram:Trabajo', 'whatsapp:Alfa', 'whatsapp:Familia']);
    openedChat('app:egpt');
    await refresh();
    expect(names()).toEqual(['telegram:Trabajo', 'whatsapp:Alfa']);
    v.dispose();
  });

  it('a conversation with no door, opened under Unread, stays too', async () => {
    const { v, names, pick, rows } = await opened();
    pick('Unread');
    tap(rows()[0]);
    await flush();
    const { openedChat } = await import('../src/bridges/app-ui/chats.js');
    openedChat('app:e.dddddddddddd');
    (await import('../src/bridges/app-ui/unread.js')).markSeen(TG, [200, 300]);
    convs.find((c) => c.conversation === TG).chat = 'app:e.dddddddddddd';
    await refresh();
    expect(names()).toContain('telegram:Trabajo');
    v.dispose();
  });

  it('kept while the page lives, cleared when the app starts new', async () => {
    let { v, names, pick } = await opened();
    pick('Telegram');
    v.dispose();
    ({ v, names } = await show());
    expect(names()).toEqual(['telegram:Trabajo']);
    v.dispose();
    vi.resetModules();
    ({ v, names } = await show());
    expect(names()).toHaveLength(8);
    expect(bar(v).hidden).toBe(false);
    v.dispose();
  });

  it('pinned chats obey it; Archived counts what passes; the search combines with it for titles', async () => {
    store.set('egpt-chats-pins', JSON.stringify(['signal/z', 'whatsapp/alfa']));
    store.set('egpt-chats-archived', JSON.stringify(['whatsapp/gone', 'matrix/!p']));
    const { v, names, pick, type, rows } = await opened();
    const archivedRow = () => rows().find((r) => r.classList.contains('archived'));
    expect(archivedRow().text()).toBe('Archived (2)');
    pick('WhatsApp');
    expect(names().filter((n) => n.startsWith('whatsapp:'))).toEqual(['whatsapp:Alfa', 'whatsapp:Familia']);
    expect(names()).not.toContain('other:Zeta');
    expect(archivedRow().find((k) => k.className === 'title').text()).toBe('Archived (1)');
    await type('fam');
    expect(names()).toEqual(['whatsapp:Familia']);
    await type('');
    v.dispose();
  });

  it('nothing passes: it says so, with Show all', async () => {
    convs.forEach((c) => { delete c.in; });
    const { v, names, pick, type, rows } = await opened();
    pick('Unread');
    expect([rows(), listText(v)]).toEqual([[], 'No unread chats.Show all']);
    pick('Signal');
    expect(listText(v)).toBe('No unread chats on Signal.Show all');
    pick('Unread');
    expect(names()).toEqual(['other:Zeta']);
    await type('fam');
    expect(listText(v)).toBe('No chats on Signal.Show all');
    await type('nada');
    expect(listText(v)).toBe('No chat matches.');
    await type('fam');
    tap(showAll(v));
    expect(names()).toEqual(['whatsapp:Familia']);
    v.dispose();
  });

  it('headings and folding work inside a filter', async () => {
    const { v, names, groups, pick, sortBy } = await opened();
    sortBy('network');
    pick('WhatsApp');
    expect(groups()).toEqual(['WhatsApp']);
    tap(v.el.find((e) => e.className === 'fold'));
    expect([names(), groups()]).toEqual([[], ['WhatsApp']]);
    expect(showAll(v)).toBeNull();
    v.dispose();
  });

  it('a chat unread on another node passes', async () => {
    window.egptNative = { nodeBeings: () => JSON.stringify([{ node: 'n1', name: 'kg', here: true, up: true, beings: [] }, { node: 'n2', name: 'do', here: false, up: true, beings: [] }]),
      openChat: vi.fn(), nodeRead: (node, path, id) => setImmediate(() => {
        const body = path === 'conversations' ? [{ conversation: 'matrix/!far', title: 'Lejos', surface: 'matrix', beings: beings('e'), last_ts: 1, chat: null, in: [500] }] : [];
        window.dispatchEvent(Object.assign(new Event('egpt-node-read'), { detail: { id, status: 200, body: JSON.stringify(body) } }));
      }) };
    store.set('egpt-chats-seen', JSON.stringify({ init: true, nodes: { n2: true }, seen: {} }));
    convs.forEach((c) => { delete c.in; });
    const { v, names, pick } = await opened();
    pick('Unread');
    expect(names()).toEqual(['matrix:Lejos']);
    v.dispose();
  });

  it('a guest has the button only when its chats are on more than one network', async () => {
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
    let { v } = await show();
    expect([button(v).hidden, bar(v).hidden]).toEqual([true, true]);
    v.dispose();
    chats.push({ id: 'app:g.maria.fam', title: 'Fam', being: 'e', conversation: WA, surface: 'whatsapp', last_ts: 1 });
    ({ v } = await show());
    expect(button(v).hidden).toBe(false);
    v.dispose();
  });

  it('in Spanish', async () => {
    store.set('egpt-lang', 'es');
    convs.forEach((c) => { delete c.in; });
    const { v, pick } = await opened();
    expect(label(chips(v)[0])).toBe('No leídos');
    pick('No leídos');
    expect(listText(v)).toBe('No hay chats sin leer.Ver todos');
    v.dispose();
  });
});

describe('mark all as read', () => {
  const SEEN = 'egpt-chats-seen';
  const tap = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
  const seenOf = () => JSON.parse(store.get(SEEN)).seen;
  const byClass = (v, c) => v.el.find((e) => e.className.split(' ').includes(c));
  const chip = (v, name) => byClass(v, 'listchips').all((e) => e.tagName === 'button').find((c) => c.find((k) => k.className === 'label')?.text() === name);
  const all = (v) => byClass(v, 'readall');
  const toast = (v) => byClass(v, 'toast');
  const said = (v) => toast(v).find((e) => e.className.startsWith('said')).text();
  const undo = (v) => tap(toast(v).find((e) => e.tagName === 'button' && e.text() === 'Undo'));
  const unreadIn = (key, ins) => { convs.find((c) => c.conversation === key).in = ins; };
  const entry = (v) => { const item = menuItem(v, 'Mark all as read'); listMenu(v).hidden = true; return item ?? null; };
  const run = (v) => tap(menuItem(v, 'Mark all as read'));
  async function shown() {
    const r = await show();
    const filters = () => tap(byClass(r.v, 'filterbtn'));
    return { ...r, filters, pick: (name) => tap(chip(r.v, name)) };
  }
  const BEFORE = () => ({ [WA]: [100, 1], [TG]: [100, 1], 'whatsapp/alfa': [100, 1], 'matrix/!p': [100, 1] });
  beforeEach(() => {
    convs.find((c) => c.conversation === TG).title = 'Trabajo';
    store.set(SEEN, JSON.stringify({ init: true, seen: BEFORE() }));
    unreadIn(WA, [200]); unreadIn(TG, [200, 300]); unreadIn('whatsapp/alfa', [200]); unreadIn('matrix/!p', [200]);
    store.set('egpt-chats-archived', JSON.stringify(['matrix/!p']));
  });

  it('⋮ offers it while something listed is unread; with no filter all are marked, the archived not, in one write; the toast counts', async () => {
    const { v, marked, rows } = await shown();
    const set = vi.spyOn(localStorage, 'setItem');
    run(v);
    expect(set.mock.calls.filter(([k]) => k === SEEN)).toHaveLength(1);
    expect(seenOf()).toEqual({ [WA]: [200, 1], [TG]: [300, 1], 'whatsapp/alfa': [200, 1], 'matrix/!p': [100, 1] });
    expect(marked()).toEqual([]);
    expect(said(v)).toBe('3 chats marked as read');
    expect(rows().find((r) => r.classList.contains('archived')).find((k) => k.className.startsWith('unread'))).toBeTruthy();
    expect(entry(v)).toBeNull();
    expect(posts).toEqual([]);
    v.dispose();
  });

  it('a network chosen: only its chats; the archive view: only the archived', async () => {
    let { v, filters, pick, rows } = await shown();
    filters(); pick('Telegram');
    run(v);
    expect(seenOf()).toEqual({ ...BEFORE(), [TG]: [300, 1] });
    expect(said(v)).toBe('1 chat marked as read');
    pick('Telegram');
    tap(rows().find((r) => r.classList.contains('archived')));
    run(v);
    expect(seenOf()).toEqual({ ...BEFORE(), [TG]: [300, 1], 'matrix/!p': [200, 1] });
    v.dispose();
  });

  it('a button in the header while something listed is unread, with no filter or any; gone with nothing left, back on Undo', async () => {
    const { v, filters, pick, names } = await shown();
    const head = () => v.el.find((e) => e.tagName === 'header');
    const button = () => head().find((e) => e.className === 'icon readall');
    expect(v.el.all((e) => e.className === 'icon readall')).toEqual([button()]);
    expect([button().hidden, button()['aria-label'], button().title, !!button().find((e) => e['data-icon'] === 'check-check')]).toEqual([false, 'Mark all as read', 'Mark all as read', true]);
    const kids = head().kids;
    expect(kids.indexOf(button())).toBe(kids.indexOf(byClass(v, 'filterbtn')) - 1);
    filters(); pick('Unread');
    expect(v.el.all((e) => e.className === 'icon readall')).toEqual([button()]);
    tap(button());
    expect(said(v)).toBe('3 chats marked as read');
    expect(button().hidden).toBe(true);
    expect(names()).toEqual(['null:Archived (1)']);
    undo(v);
    expect(button().hidden).toBe(false);
    expect(names()).toHaveLength(4);
    v.dispose();
  });

  it('the desktop app is told; an app without allRead, or whose allRead fails, is no trouble', async () => {
    const allRead = vi.fn();
    for (const app of [{ allRead }, {}, { allRead: () => { throw new Error('old'); } }]) {
      store.set(SEEN, JSON.stringify({ init: true, seen: BEFORE() }));
      window.egptNative = app;
      const { v, marked } = await shown();
      run(v);
      expect([marked(), said(v)]).toEqual([[], '3 chats marked as read']);
      v.dispose();
    }
    expect(allRead.mock.calls).toEqual([[]]);
  });

  it('the desktop app is not told while a filter leaves chats unread', async () => {
    const allRead = vi.fn();
    window.egptNative = { allRead };
    const { v, filters, pick } = await shown();
    filters(); pick('Telegram');
    run(v);
    expect(said(v)).toBe('1 chat marked as read');
    expect(allRead).not.toHaveBeenCalled();
    v.dispose();
  });

  it('a line that arrives meanwhile stays unread; Undo puts the marks back, but not over a chat read or changed since', async () => {
    const { v, marked } = await shown();
    run(v);
    unreadIn(WA, [200, 400]); unreadIn(TG, [200, 300, 500]);
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(marked().sort()).toEqual(['Familia', 'Trabajo']);
    (await import('../src/bridges/app-ui/unread.js')).markSeen(TG, [500]);
    undo(v);
    expect(seenOf()).toEqual({ [WA]: [100, 1], [TG]: [500, 1], 'whatsapp/alfa': [100, 1], 'matrix/!p': [100, 1] });
    expect(marked().sort()).toEqual(['Alfa', 'Familia']);
    expect(toast(v).hidden).toBe(true);
    v.dispose();
  });

  it('a chat with no mark before has none again after Undo', async () => {
    const { v } = await shown();
    const state = JSON.parse(store.get(SEEN));
    delete state.seen[TG];
    store.set(SEEN, JSON.stringify(state));
    doc.dispatchEvent(new Event('visibilitychange'));
    const unread = await import('../src/bridges/app-ui/unread.js');
    const all = unread.markAll([{ key: TG, in: [200, 300] }]);
    expect([all.count, seenOf()[TG]]).toEqual([1, [300, 1]]);
    all.undo();
    expect(seenOf()).not.toHaveProperty(TG);
    v.dispose();
  });

  it('another node\'s listed chats too, each with its own mark', async () => {
    window.egptNative = { nodeBeings: () => JSON.stringify([{ node: 'n1', name: 'kg', here: true, up: true, beings: [] }, { node: 'n2', name: 'do', here: false, up: true, beings: [] }]),
      openChat: vi.fn(), nodeRead: (node, path, id) => setImmediate(() => {
        const body = path === 'conversations' ? [{ ...CONVS()[0], in: [200] }, { conversation: 'signal/far', title: 'Far', surface: 'signal', beings: beings('e'), last_ts: 1, chat: null, in: [700] }] : [];
        window.dispatchEvent(Object.assign(new Event('egpt-node-read'), { detail: { id, status: 200, body: JSON.stringify(body) } }));
      }) };
    store.set(SEEN, JSON.stringify({ init: true, seen: { ...BEFORE(), [`n2 ${WA}`]: [100, 1], 'n2 signal/far': [100, 1] }, nodes: { n2: true } }));
    const { v, marked } = await shown();
    run(v);
    expect(seenOf()).toMatchObject({ [WA]: [200, 1], [`n2 ${WA}`]: [200, 1], 'n2 signal/far': [700, 1] });
    expect(marked()).toEqual([]);
    expect(said(v)).toBe('4 chats marked as read');
    undo(v);
    expect(seenOf()).toMatchObject({ [WA]: [100, 1], [`n2 ${WA}`]: [100, 1], 'n2 signal/far': [100, 1] });
    v.dispose();
  });

  it('a guest has it too; in Spanish', async () => {
    store.set('egpt-lang', 'es');
    role = 'guest';
    chats = [{ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000, in: [1500] }];
    store.set(SEEN, JSON.stringify({ init: true, seen: { 'app:g.maria.egpt': [1000, 1] } }));
    const { v, marked } = await show();
    tap(menuItem(v, 'Marcar todo como leído'));
    expect(marked()).toEqual([]);
    expect(toast(v).find((e) => e.className.startsWith('said')).text()).toBe('1 chat marcado como leído');
    expect(toast(v).find((e) => e.tagName === 'button' && e.text() === 'Deshacer')).toBeTruthy();
    v.dispose();
  });
});

describe('read marks shared with the operator\'s other devices (/app/seen)', () => {
  let marks, away;
  const withMarks = () => vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (url !== '/app/seen') return node(url, init);
    fetched.push(url);
    return away ? json({ error: 'boom' }, 500) : json({ seen: marks });
  }));
  const seenStore = () => JSON.parse(store.get('egpt-chats-seen') ?? 'null');
  beforeEach(() => {
    marks = {}; away = false;
    chats = []; convs = [{ conversation: 'signal/z', title: 'Zeta', surface: 'signal', beings: beings('e'), last_ts: 3000, chat: null, in: [3000] }];
    vi.stubGlobal('EventSource', class { constructor(url) { this.url = url; sources.push(this); } close() {} });
    sources = [];
    withMarks();
  });
  let sources;

  it('read elsewhere: the event takes the badge off here, without reading the list again', async () => {
    store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: { 'signal/z': [1000, 1] } }));
    marks = { 'signal/z': [1000, 1] };
    const { v, marked } = await show();
    expect(marked()).toEqual(['Zeta']);
    const lists = () => fetched.filter((u) => u === '/app/chats').length, before = lists();
    marks = { 'signal/z': [3000, 1] };
    sources[0].onmessage({ data: JSON.stringify({ seen_changed: { marks, chats: [] } }) });
    await flush();
    expect(marked()).toEqual([]);
    expect(lists()).toBe(before);
    v.dispose();
  });

  it('a new device takes the node\'s marks instead of "all seen"', async () => {
    marks = { other: [1, 1] };
    const { v, marked } = await show();
    expect(marked()).toEqual(['Zeta']);
    expect(seenStore().seen).toEqual({ other: [1, 1] });
    v.dispose();
  });

  it('a new device whose marks do not come counts nothing as seen yet', async () => {
    away = true;
    const { v } = await show();
    expect(seenStore()).toBeNull();
    v.dispose();
  });

  it('a guest does not ask', async () => {
    role = 'guest';
    const { v } = await show();
    expect(fetched).not.toContain('/app/seen');
    v.dispose();
  });
});
