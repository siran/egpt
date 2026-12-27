// app-ui-nodes.test.mjs — one Chats list for every linked node (src/bridges/app-ui/nodes.js, chats.js, find.js), on a small
// fake DOM with a fake egptNative: the lists merged by conversation, the seen mark per node, where a chat opens, the first
// frame from each node's kept list, the sums in ⋮, the search of every node, the list's own page, and Android's Back
// (window.egptBack, app.js).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuItem, said, openMenu, listMenu, menuButton } from './app-ui-menu.helper.mjs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0, dataset: {} });
    this.classList = { contains: (c) => this.className.split(' ').includes(c), add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  removeAttribute() {}
  focus() {}
  contains() { return false; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() {}
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
}

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const conv = (id, title, more = {}) => ({ conversation: `whatsapp/${id}@g.us`, title, surface: 'whatsapp', beings: [{ handle: 'e', emoji: '🐶' }], last_ts: 1000, chat: null, ...more });
const FAM = 'whatsapp/fam@g.us';

let here, there, work, pending, store, win, doc, native, loc, hist, nodes, asked, silent, found;
// What another node answers: there[node][path].
const answer = (node, path) => (path.startsWith('search?') ? found[node] : there[node]?.[path]);

beforeEach(() => {
  vi.resetModules();
  store = new Map(); asked = []; silent = new Set();
  here = { chats: [], convs: [conv('fam', 'Family', { last: { who: 'Sam', text: 'old line' }, in: [10] }), conv('solo', 'Only here', { last_ts: 500 })] };
  work = [{ id: 'w', state: 'running' }]; pending = [{ id: '1' }];
  there = {
    n2: {
      chats: [{ id: 'app:e', title: 'E', being: 'e', conversation: null, last_ts: 9 }],
      conversations: [conv('fam', 'Family', { last_ts: 2000, last: { who: 'An', mine: true, text: 'newer line' }, chat: 'app:e.aaaaaaaaaaaa', in: [10, 20] }),
        conv('far', 'Only there', { last_ts: 1500, in: [5] })],
      pending: [{ id: '2' }, { id: '3' }],
      'node/work': [{ id: 'x', state: 'running' }, { id: 'y', state: 'done' }],
    },
  };
  found = { n2: { results: [], more: false, partial: false, scanned: 1, total: 1 } };
  nodes = [{ node: 'n1', name: 'kg', here: true, up: true, beings: [] }, { node: 'n2', name: 'nu', here: false, up: true, beings: [{ handle: 'e', name: 'E' }] }];
  win = new EventTarget();
  native = {
    nodeBeings: () => JSON.stringify(nodes),
    nodeRead: vi.fn((node, path, id) => {
      asked.push([node, path, id]);
      if (silent.has(node)) return;
      setImmediate(() => {
        const body = answer(node, path);
        win.dispatchEvent(Object.assign(new Event('egpt-node-read'), { detail: { id, status: body ? 200 : 0, body: JSON.stringify(body) } }));
      });
    }),
    openChat: vi.fn(), openBeing: vi.fn(), listNode: () => 'n1', toList: vi.fn(),
  };
  win.egptNative = native;
  const ids = { error: new El('div'), disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] ?? null, getSelection: () => null });
  loc = { hash: '', reload: vi.fn(), assign: vi.fn() };
  hist = { length: 3, back: vi.fn(), state: null };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('history', hist);
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const path = url.slice('/app/'.length);
    if (path === 'status') return json({ node: 'kg', you: { role: 'operator' }, beings: [{ handle: 'e', name: 'E' }] });
    if (path === 'chats') return json(init?.method === 'POST' ? here.made : here.chats);
    if (path === 'conversations') return json(here.convs);
    if (path === 'contacts') return json([]);
    if (path === 'pending') return json(pending);
    if (path === 'node/work') return json(work);
    if (path.startsWith('search?')) return json(found.n1);
    return json({ error: 'not found' }, 404);
  }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  const session = new Map();
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function show({ wait = true } = {}) {
  const { chatsView } = await import('../src/bridges/app-ui/chats.js');
  const v = chatsView();
  if (wait) await flush();
  const rows = () => v.el.all((e) => e.classList.contains('row') && !e.classList.contains('hit'));
  const part = (r, c) => r.find((k) => k.className === c)?.text() ?? null;
  const titles = () => rows().map((r) => part(r, 'title'));
  const row = (title) => rows().find((r) => part(r, 'title') === title);
  const unread = (title) => row(title).find((k) => k.className.startsWith('unread'))?.text() ?? null;
  const tap = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
  return { v, rows, titles, row, part, unread, tap };
}
const seen = (o, more = {}) => store.set('egpt-chats-seen', JSON.stringify({ init: true, seen: o, ...more }));

describe('one list for every node', () => {
  it('a picture is this node\'s own: another node\'s row has the icon', async () => {
    const { mergeRows } = await import('../src/bridges/app-ui/nodes.js');
    const row = (key, pic) => ({ key, title: key, last_ts: 1, face: { conversation: key, of: key, pic, group: true } });
    const rows = mergeRows([row('whatsapp/a', 'here')], [{ node: 'n2', down: false, items: [row('whatsapp/a', 'there'), row('whatsapp/b', 'there')] }], false);
    expect(rows.map((r) => r.face)).toEqual([expect.objectContaining({ pic: 'here' }), { group: true }]);
  });

  it('a conversation once, by its id; the newest last line and time of all nodes; another node\'s own chats are rows of their own', async () => {
    const t = await show();
    expect(t.titles()).toEqual(['Family', 'Only there', 'Only here', 'E']);
    expect(t.part(t.row('Family'), 'sub')).toBe('You: newer line');
    expect(new Set(asked.map(([n, p]) => `${n} ${p}`))).toEqual(new Set(['n2 chats', 'n2 conversations', 'n2 pending', 'n2 node/work']));
    expect(new Set(asked.map((a) => a[2])).size).toBe(asked.length);   // an id per request
    t.v.dispose();
  });

  it('the next first frame has the merged list whole, a sleeping node too', async () => {
    (await show()).v.dispose();
    nodes[1].up = false;
    silent.add('n2');
    const t = await show({ wait: false });
    expect(t.titles()).toEqual(['Family', 'Only there', 'Only here', 'E']);
    t.v.dispose();
  });

  it('opens here when this node is up and has it; else on a node that is up; with none up, the copy here', async () => {
    const t = await show();
    expect(t.row('Family').tagName).toBe('button');   // no door here yet, though the other node has one: made here
    t.tap(t.row('Only there'));
    expect(native.openChat).toHaveBeenLastCalledWith('n2', '', 'whatsapp/far@g.us');
    nodes[0].up = false;
    window.dispatchEvent(new Event('egpt-beings'));
    t.tap(t.row('Family'));
    expect(native.openChat).toHaveBeenLastCalledWith('n2', 'app:e.aaaaaaaaaaaa', '');
    nodes[1].up = false;
    here.convs[0].chat = 'app:e.bbbbbbbbbbbb';
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(t.row('Family').href).toBe('#/chat/app%3Ae.bbbbbbbbbbbb');
    t.v.dispose();
  });

  it('the seen mark is per node: unread is the lowest count among the nodes up; a tap on another node\'s chat marks it here', async () => {
    seen({ [FAM]: [10, 1], [`n2 ${FAM}`]: [0, 0], 'n2 whatsapp/far@g.us': [0, 0] }, { nodes: { n2: true } });
    here.convs[0].in = [10, 20, 30];
    there.n2.conversations[0].in = [10, 20, 30, 40, 50];
    const t = await show();
    expect([t.unread('Family'), t.unread('Only there')]).toEqual(['2', '1']);
    t.tap(t.row('Only there'));
    expect(t.unread('Only there')).toBeNull();
    nodes[0].up = false;
    window.dispatchEvent(new Event('egpt-beings'));
    expect(t.unread('Family')).toBe('5');
    t.v.dispose();
  });

  it('a node seen for the first time takes this node\'s marks, else counts as seen', async () => {
    seen({ [FAM]: [10, 1] });
    here.convs[0].in = [10, 20];
    const t = await show();
    expect([t.unread('Family'), t.unread('Only there')]).toEqual(['1', null]);
    t.v.dispose();
  });

  it('⋮: the sums of the nodes that answer, and every node\'s name', async () => {
    const t = await show();
    expect([menuButton(t.v).find((e) => e.className === 'unread n').text(), said(menuItem(t.v, 'Pending')), said(menuItem(t.v, 'Work')), said(menuItem(t.v, 'Nodes'))])
      .toEqual(['3', '3', '2 running', 'kg · nu']);
    nodes[1].up = false;
    window.dispatchEvent(new Event('egpt-beings'));
    expect(said(menuItem(t.v, 'Pending'))).toBe('1');
    t.v.dispose();
  });

  it('shown again (egpt-shown; no visibilitychange there): read again, and what came to the chat read elsewhere is seen', async () => {
    const t = await show();
    t.tap(t.row('Only there'));
    there.n2.conversations[1] = { ...there.n2.conversations[1], in: [5, 6], last: { who: 'Pat', text: 'hi' } };
    window.dispatchEvent(new Event('egpt-shown'));
    await flush();
    expect([t.part(t.row('Only there'), 'sub'), t.unread('Only there')]).toEqual(['Pat: hi', null]);
    t.v.dispose();
  });

  it('an older app (no nodeRead): this node\'s chats alone, nothing asked', async () => {
    delete native.nodeRead;
    const t = await show();
    expect(t.titles()).toEqual(['Family', 'Only here']);
    expect(asked).toEqual([]);
    t.v.dispose();
  });

  it('another node\'s page is not the list\'s: the app is asked for that one, nothing drawn or read', async () => {
    native.listNode = () => 'n2';
    const t = await show();
    expect(native.toList).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    t.v.dispose();
    native.listNode = () => '';   // not an operator's page: its own list
    const own = await show();
    expect(native.toList).toHaveBeenCalledTimes(1);
    expect(own.titles()).toContain('Only here');
    own.v.dispose();
  });
});

describe('a being pinned from New chat', () => {
  const pick = async () => {
    const { newChatView } = await import('../src/bridges/app-ui/chats.js');
    const v = newChatView();
    await flush();
    const pin = (name) => v.el.find((e) => e.tagName === 'button' && [`Pin: ${name}`, `Unpin: ${name}`].includes(e['aria-label']));
    return { v, pin, tap: (e) => e.dispatchEvent(new Event('click', { cancelable: true })) };
  };
  beforeEach(() => { nodes[1].beings.push({ handle: 'far', name: 'Far', emoji: '🌿' }); there.n2.chats[0].last_ts = 0; });

  it('never talked to, it is a row on top of the list: a tap opens its chat, grayed while its node is off; unpinned, it is gone', async () => {
    const p = await pick();
    p.tap(p.pin('Far'));
    expect(p.pin('Far')['aria-pressed']).toBe('true');
    p.v.dispose();
    const t = await show();
    expect(t.titles()).toEqual(['Far', 'Family', 'Only there', 'Only here']);
    t.tap(t.row('Far'));
    await flush();
    expect(native.openBeing).toHaveBeenCalledWith('n2', 'far');
    expect(t.row('Far').className).toBe('row');
    nodes[1].up = false;
    win.dispatchEvent(new Event('egpt-beings'));
    expect(t.titles()[0]).toBe('Far');
    expect(t.row('Far').className).toBe('row down');
    const q = await pick();   // beside the list, as on a wide screen
    q.tap(q.pin('Far'));
    expect(t.titles()).toEqual(['Family', 'Only there', 'Only here']);
    q.v.dispose();
    t.v.dispose();
  });

  it('once it has a chat, that chat is the pinned row, once; New chat shows it pinned however it was pinned', async () => {
    const p = await pick();
    p.tap(p.v.el.all((e) => e['aria-label'] === 'Pin: E')[1]);   // the other node's E
    p.v.dispose();
    let t = await show();
    expect(t.titles()).toEqual(['E', 'Family', 'Only there', 'Only here']);
    t.v.dispose();
    there.n2.chats[0].last_ts = 9;
    t = await show();
    expect(t.titles()).toEqual(['E', 'Family', 'Only there', 'Only here']);
    t.v.dispose();
    store.set('egpt-chats-pins', JSON.stringify(['n2 app:e']));
    const q = await pick();
    const [on] = q.v.el.all((e) => e['aria-label'] === 'Unpin: E');
    q.tap(on);
    expect(store.get('egpt-chats-pins')).toBe('[]');
    q.v.dispose();
  });

  it('this node\'s being with no chat: a tap makes its own chat and opens it', async () => {
    store.set('egpt-chats-pins', JSON.stringify(['being:e']));
    const t = await show();
    here.made = { id: 'app:egpt' };
    t.tap(t.row('E'));
    await flush();
    expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Aegpt');
    t.v.dispose();
  });
});

describe('the search of every node', () => {
  const hit = (id, ts, text) => ({ conversation: `whatsapp/${id}@g.us`, chat: null, title: id, surface: 'whatsapp', who: 'Pat', ts, text, marks: [] });

  async function search(q) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = await show();
    const input = t.v.el.find((e) => e.tagName === 'input');
    input.value = q;
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    t.hits = () => t.v.el.all((e) => e.classList.contains('hit'));
    t.excerpts = () => t.hits().map((r) => r.find((k) => k.className === 'excerpt').text());
    return t;
  }

  it('this node\'s results first, then the others\', the same message once; another node\'s result opens there', async () => {
    found.n1 = { results: [hit('fam', 1, 'mine first')], more: false };
    found.n2 = { results: [hit('fam', 1, 'mine first'), hit('far', 9, 'from afar')], more: false };
    const t = await search('fir');
    expect(t.excerpts()).toEqual(['mine first', 'from afar']);
    t.tap(t.hits()[1]);
    await flush();
    expect(native.openChat).toHaveBeenLastCalledWith('n2', '', 'whatsapp/far@g.us');
    t.v.dispose();
  });

  it('another node\'s app chat opens there', async () => {
    found.n1 = { results: [], more: false };
    found.n2 = { results: [{ conversation: 'app:e', chat: 'app:e', title: 'E', surface: 'app', who: 'E', ts: 5, text: 'said there', marks: [[0, 4]] }], more: false };
    const t = await search('said');
    t.tap(t.hits()[0]);
    await flush();
    expect(native.openChat).toHaveBeenLastCalledWith('n2', 'app:e', '');
    t.v.dispose();
  });

  it('an app with openHit gets the hit with it, only what keeps a value, its text cut under 8000 characters', async () => {
    native.openHit = vi.fn();
    found.n1 = { results: [], more: false };
    found.n2 = { results: [{ ...hit('far', 9, 'x"'.repeat(9000)), wid: 'm9', marks: [[0, 1], [17000, 17001]] }], more: false };
    const t = await search('xxx');
    t.tap(t.hits()[0]);
    const [node, chat, conversation, json] = native.openHit.mock.calls[0];
    expect([node, chat, conversation]).toEqual(['n2', '', 'whatsapp/far@g.us']);
    expect(json.length).toBeLessThan(8000);
    const got = JSON.parse(json);
    expect(Object.keys(got)).toEqual(['wid', 'ts', 'who', 'text', 'marks', 'trunc']);
    expect([got.marks, got.text.startsWith('x"x"')]).toEqual([[[0, 1]], true]);
    expect(native.openChat).not.toHaveBeenCalled();
    t.v.dispose();
  });

  it('a node that does not answer in WAIT_MS is named once', async () => {
    found.n1 = { results: [hit('fam', 1, 'mine first')], more: false };
    silent.add('n2');
    const t = await search('mine');
    expect(t.v.el.text()).not.toContain('No answer from');
    await vi.advanceTimersByTimeAsync(8000);
    await flush();
    expect(t.v.el.text().match(/No answer from nu\./g)).toHaveLength(1);
    t.v.dispose();
  });
});

describe('Android\'s Back (window.egptBack)', () => {
  async function app(hash) {
    const view = new El('div');
    const ids = { view, error: new El('div'), disconnected: new El('button') };
    doc.getElementById = (id) => ids[id] ?? null;
    loc.hash = hash;
    vi.stubGlobal('navigator', {});
    await import('../src/bridges/app-ui/app.js');
    await flush();
    return view.kids[0];
  }

  it('on the list: false with nothing open; true having closed ⋮, a row\'s options, or the archived chats', async () => {
    store.set('egpt-chats-archived', JSON.stringify(['whatsapp/solo@g.us']));
    const el = await app('');
    const v = { el };
    expect(window.egptBack()).toBe(false);
    openMenu(v);
    expect(window.egptBack()).toBe(true);
    expect(listMenu(v).hidden).toBe(true);
    el.find((e) => e.className === 'opts').dispatchEvent(new Event('click'));
    expect(window.egptBack()).toBe(true);
    el.find((e) => e.className === 'row archived').dispatchEvent(new Event('click'));
    expect(window.egptBack()).toBe(true);
    expect(el.find((e) => e.className === 'row archived')).toBeTruthy();
    expect(window.egptBack()).toBe(false);
    expect(hist.back).not.toHaveBeenCalled();
  });

  it.each(['#/work', '#/today', '#/pending', '#/status'])('another node\'s page opened on %s with nothing under it: the app\'s; its ← goes to the list', async (hash) => {
    native.listNode = () => 'n2';
    vi.stubGlobal('EventSource', class { close() {} });
    const el = await app(hash);
    hist.length = 1;
    expect(window.egptBack()).toBe(false);
    hist.length = 2;
    window.navigation = { canGoBack: false };   // a forward entry only
    expect(window.egptBack()).toBe(false);
    expect(el.find((e) => e.className === 'icon back').href).toBe('#/');
    expect(hist.back).not.toHaveBeenCalled();
  });

  it.each([
    ['a hit', encodeURIComponent(JSON.stringify({ ts: 9, who: 'Pat', text: 'there', marks: [] })), true],
    ['not JSON', '%7Bnope', false],
    ['not a hit', encodeURIComponent('[1]'), false],
    ['a broken escape', '%E0%A4%A', false],
  ])('#/goto/, %s: the chat takes its place in the history', async (_, raw, kept) => {
    loc.replace = vi.fn();
    await app(`#/goto/app%3Ae.aaaaaaaaaaaa/${raw}`);
    expect(loc.replace).toHaveBeenCalledWith('#/chat/app%3Ae.aaaaaaaaaaaa');
    expect(sessionStorage.getItem('egpt-goto:app:e.aaaaaaaaaaaa') != null).toBe(kept);
  });

  it('a page under the list goes where it came from; with nowhere to go, or in the app\'s Settings, it is the app\'s', async () => {
    await app('#/status');
    expect(window.egptBack()).toBe(true);
    expect(hist.back).toHaveBeenCalledTimes(1);
    hist.length = 1;
    expect(window.egptBack()).toBe(false);
    hist.length = 3;
    native.inSettings = () => true;
    expect(window.egptBack()).toBe(false);
    expect(hist.back).toHaveBeenCalledTimes(1);
  });
});
