// app-ui-saved.test.mjs — "Saved messages" in the web UI (app-ui/saved.js): a message starred from the long-press menu is a note
// of the node's notes store (PUT /app/notes/saved-<hash>), its reference a small YAML block at the end of the body (the one-line JSON of older notes is still read). Ids, body
// round-trip, Saved in the chats list's ⋮ (only with a saved note), the Saved view (jump, copy, undo, search), save/unsave/save again, a guest.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuItem, said } from './app-ui-menu.helper.mjs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    this.classList = { contains: (c) => this.className.split(' ').includes(c), add: (c) => { if (!this.classList.contains(c)) this.className = `${this.className} ${c}`.trim(); }, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  focus() {}
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  getBoundingClientRect() { return { top: layout.get(this)?.() ?? 0 }; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource { static CLOSED = 2; constructor(url) { this.url = url; this.readyState = 0; } close() { this.readyState = 2; } }


const T = Date.UTC(2026, 11, 2, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const WA = 'whatsapp/fam@g.us';
let nowVal, calls, notes, role, nodeName, loc, session, layout = new WeakMap();

beforeEach(() => {
  vi.resetModules();
  nowVal = 1; calls = []; notes = new Map(); role = 'operator'; nodeName = 'wren'; session = new Map();
  const ids = { error: new El('div'), disconnected: new El('button') };
  loc = { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url === '/app/status') return json({ node: nodeName, you: { name: 'x', role } });
    if (role === 'guest' && url.startsWith('/app/notes')) return json({ error: 'forbidden' }, 403);
    if (url.startsWith('/app/notes?')) {
      const since = Number(new URL(url, 'http://x').searchParams.get('since'));
      return json({ notes: [...notes.values()].filter((n) => (n.seen ?? Infinity) > since), now: nowVal });   // a note with no `seen` always travels
    }
    const id = /^\/app\/notes\/([^/]+)$/.exec(url)?.[1];
    if (id && method === 'PUT') {
      const cur = notes.get(id);
      if (cur && cur.rev !== body.base_rev) return json({ note: cur, conflict: true });
      const n = { id, rev: (cur?.rev ?? 0) + 1, deleted: false, updated: T + notes.size, body: body.body };
      notes.set(id, n);
      return json({ note: n });
    }
    if (id && method === 'DELETE') {
      const cur = notes.get(id);
      if (!cur) return json({ error: 'not found' }, 404);
      const n = { ...cur, rev: cur.rev + 1, deleted: true };
      notes.set(id, n);
      return json({ note: n });
    }
    if (method === 'POST' && url === '/app/chats') return json({ id: 'app:e.dddddddddddd' });
    if (url === '/app/chats') return json([]);
    if (url === '/app/conversations') return json([]);
    if (url === '/app/pending') return json([]);
    return json({ error: 'not found' }, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const chatWa = { id: 'app:wren.bbbbbbbbbbbb', title: 'Familia', surface: 'whatsapp', conversation: WA };
const msg = (o = {}) => ({ id: 'wm1', wid: 'm1', from: 'Maria', name: 'Maria', text: 'la casa nueva', ts: T, ...o });
const lib = () => import('../src/bridges/app-ui/saved.js');

describe('the id and the reference', () => {
  it('is stable: the same message, the same id; another message or another conversation, another id; it fits NOTE_ID_RE', async () => {
    const { refOf, savedId } = await lib();
    const a = refOf(chatWa, msg(), { node: 'wren', mine: false });
    const id = savedId(a, 'la casa nueva');
    expect(savedId(refOf(chatWa, msg(), { node: 'wren', mine: false }), 'la casa nueva')).toBe(id);
    expect(id).toMatch(/^saved-[A-Za-z0-9_-]+$/);
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(savedId(refOf(chatWa, msg({ wid: 'm2', id: 'wm2' }), { node: 'wren' }), 'x')).not.toBe(id);
    expect(savedId(refOf({ ...chatWa, conversation: 'whatsapp/otro@g.us' }, msg(), { node: 'wren' }), 'x')).not.toBe(id);
  });

  it('does not depend on the app chat id nor on the node: another node\'s door to the same conversation is the same note', async () => {
    const { refOf, savedId } = await lib();
    const here = savedId(refOf(chatWa, msg(), { node: 'wren' }), 't');
    const there = savedId(refOf({ ...chatWa, id: 'app:mer.cccccccccccc' }, msg(), { node: 'mer' }), 't');
    expect(there).toBe(here);
    expect(refOf({ ...chatWa, id: 'app:mer.cccccccccccc' }, msg(), { node: 'mer' }).chat).toBeUndefined();
  });

  it('an own chat (no conversation) carries the node: the same chat id and message on another node is another note', async () => {
    const { refOf, savedId } = await lib();
    const own = { id: 'app:e.aaaaaaaaaaaa', title: 'Wren', being: 'wren' };
    const m = { id: 'u7', from: 'wren', text: 'hola', ts: T };
    const a = refOf(own, m, { node: 'wren' }), b = refOf(own, m, { node: 'mer' });
    expect(a).toMatchObject({ conversation: null, chat: own.id, node: 'wren', wid: 'u7', surface: 'app' });
    expect(savedId(a, 'hola')).not.toBe(savedId(b, 'hola'));
    expect(savedId(a, 'hola')).toBe(savedId(refOf(own, m, { node: 'wren' }), 'hola'));
  });

  it('with no wid (a door line without an id) the time and the text make the id', async () => {
    const { refOf, savedId } = await lib();
    const m = msg({ id: 'dabc', wid: undefined });
    const r = refOf(chatWa, m, { node: 'wren' });
    expect(r.wid).toBeNull();
    expect(savedId(r, 'uno')).not.toBe(savedId(r, 'dos'));
    expect(savedId(r, 'uno')).toBe(savedId(refOf(chatWa, m, { node: 'wren' }), 'uno'));
    expect(savedId({ ...r, ts: T + 1 }, 'uno')).not.toBe(savedId(r, 'uno'));
  });
});

describe('the body', () => {
  it('reads as markdown and ends with ONE machine line; build then parse gives back the reference and the text', async () => {
    const { refOf, bodyOf, parseBody } = await lib();
    const text = 'a "quoted" line\n\nsecond: {braces} é 🙂\n> already quoted';
    const ref = refOf(chatWa, msg({ text }), { node: 'wren', mine: false });
    const body = bodyOf(ref, text);
    const lines = body.trimEnd().split('\n');
    expect(lines[0]).toBe('★ Maria · Familia');   // the title the phone's Notes screen shows
    expect(lines[2]).toBe('> a "quoted" line');
    expect(body).toContain('— 2026-12-02 14:00 UTC');
    expect(lines.filter((l) => l.startsWith('egpt-saved:'))).toEqual(['egpt-saved:']);   // a YAML block, flat `  key: value` lines to the end
    expect(lines.slice(lines.indexOf('egpt-saved:') + 1).every((l) => /^  \w+: .+$/.test(l))).toBe(true);
    const back = parseBody(body);
    expect(back.text).toBe(text);
    expect(back.ref).toEqual(ref);
  });

  it('the reference ends the body as a flat YAML block, strings quoted only when they need it; and the old one-line JSON still reads', async () => {
    const { bodyOf, parseBody } = await lib();
    const ref = { conversation: 'whatsapp/34600000000@s.whatsapp.net', wid: '3EB0ABC', ts: 1796219200000, who: 'Maria', mine: false, title: 'Familia', surface: 'whatsapp' };
    expect(bodyOf(ref, 'Hola').split('\n\n').at(-1)).toBe('egpt-saved:\n  conversation: whatsapp/34600000000@s.whatsapp.net\n  wid: 3EB0ABC\n  ts: 1796219200000\n  who: Maria\n  mine: false\n  title: Familia\n  surface: whatsapp\n');
    const odd = { ...ref, wid: '1234567', who: 'José: "Pepe" #1', title: 'true', conversation: null };
    const block = bodyOf(odd, 'Hola');
    expect(block).toContain('  wid: "1234567"\n');
    expect(block).toContain('  title: "true"\n');
    expect(parseBody(block).ref).toEqual(odd);
    const old = `★ Maria · Familia\n\n> Hola\n\n— 2026-12-02 14:00 UTC\n\negpt-saved: ${JSON.stringify(ref)}\n`;
    expect(parseBody(old)).toEqual({ ref, text: 'Hola' });
    expect(parseBody('> q\n\negpt-saved:\n  who: Maria\n')).toBeNull();   // no time or title: not a saved note
  });

  it('a very long message is cut in the quote and marked trunc; anything else is no saved note', async () => {
    const { refOf, bodyOf, parseBody } = await lib();
    const text = 'x'.repeat(5000);
    const b = parseBody(bodyOf(refOf(chatWa, msg({ text }), { node: 'wren' }), text));
    expect(b.text.length).toBeLessThan(2100);
    expect(b.ref.trunc).toBe(true);
    expect(parseBody('# a shopping list\n\nmilk')).toBeNull();
    expect(parseBody('> q\n\negpt-saved: {not json')).toBeNull();
  });

  it('as a hit for the search plumbing: title, who, time, text; no marks; a door line carries its wid, an own chat\'s none', async () => {
    const { refOf, asHit } = await lib();
    const h = asHit(refOf(chatWa, msg(), { node: 'wren', mine: true }), 'la casa nueva');
    expect(h).toMatchObject({ conversation: WA, title: 'Familia', surface: 'whatsapp', mine: true, ts: T, text: 'la casa nueva', marks: [] });
    expect(h.chat).toBeUndefined();
    expect(h.wid).toBe('m1');
    const own = { id: 'app:wren.cccccccccccc', title: 'Wren' };
    const o = asHit(refOf(own, { id: 'u7', from: 'operator', text: 'hola', ts: T }, { node: 'wren' }), 'hola');
    expect(o.wid).toBeUndefined();
    expect(o.chat).toBe(own.id);
  });
  it('findHit finds an edited door message by its wid, whatever its text now says', async () => {
    const { refOf, asHit } = await lib();
    const { findHit } = await import('../src/bridges/app-ui/find.js');
    const h = asHit(refOf(chatWa, msg(), { node: 'wren' }), 'la casa nueva');
    const edited = msg({ text: 'la casa nueva (editado)' });
    expect(findHit([msg({ wid: 'm0', id: 'wm0', text: 'otra' }), edited], h)).toBe(edited);
  });
  it('a message with a file and no text is saved under a short line of its own', async () => {
    const { textOf } = await lib();
    expect(textOf({ text: 'hi', file: { name: 'a.pdf' } })).toBe('hi');
    expect(textOf({ text: '', file: { name: 'a.pdf', mime: 'application/pdf' } })).toBe('📎 a.pdf');
    expect(textOf({ text: '', file: { name: 'v.ogg', mime: 'audio/ogg' } })).toBe('🎤 Voice note');
    expect(textOf({ text: '' })).toBe('');
  });
});

async function savedNote(chat = chatWa, m = msg(), o = {}) {
  const { refOf, savedId, bodyOf } = await lib();
  const ref = refOf(chat, m, { node: 'wren', ...o });
  const id = savedId(ref, m.text);
  notes.set(id, { id, rev: 1, deleted: false, updated: T, body: bodyOf(ref, m.text) });
  return id;
}

describe('Saved in the chats list\'s ⋮', () => {
  const show = async () => {
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const v = chatsView();
    await flush();
    return { v, item: () => menuItem(v, 'Saved') };
  };
  it('is not there with no saved note, nor with only an unsaved one', async () => {
    expect((await show()).item()).toBeUndefined();
    const id = await savedNote();
    notes.set(id, { ...notes.get(id), deleted: true, rev: 2 });
    vi.resetModules();
    expect((await show()).item()).toBeUndefined();
  });
  it('is there with one, its count beside it, and goes to the Saved view; nothing above the list', async () => {
    await savedNote();
    const { v, item } = await show();
    expect(said(item())).toBe('1');
    item().dispatchEvent(new Event('click'));
    expect(location.hash).toBe('#/notes/saved');
    expect(v.el.find((e) => e.className === 'strip')).toBeNull();
  });
  it('a conflict copy of a saved note (<id>-conflict-…) is no second saved message', async () => {
    const id = await savedNote();
    const copy = `${id.slice(0, 40)}-conflict-phone-20261220191500`;
    notes.set(copy, { ...notes.get(id), id: copy });
    expect(said((await show()).item())).toBe('1');
  });
  it('a guest has none (and its notes are not even asked)', async () => {
    await savedNote();
    role = 'guest';
    expect((await show()).item()).toBeUndefined();
    expect(calls.some((c) => c.url.startsWith('/app/notes'))).toBe(false);
  });
});

describe('the Saved view', () => {
  async function view() {
    const { savedSection } = await lib();
    const v = savedSection();
    await flush();
    const rows = () => v.el.all((e) => e.classList.contains('savedrow'));
    const go = (r) => r.find((e) => e.classList.contains('savedgo'));
    const texts = () => rows().map((r) => r.find((e) => e.classList.contains('savedtext')).text());
    const button = (r, label) => r.find((e) => e.tagName === 'button' && e['aria-label'] === label);
    return { v, rows, go, texts, button };
  }
  it('lists the saved ones newest first, who and the quoted text; tombstones and other notes are left out', async () => {
    await savedNote(chatWa, msg({ wid: 'a', id: 'wa', text: 'primero' }));
    await savedNote(chatWa, msg({ wid: 'b', id: 'wb', text: 'segundo' }));
    notes.set('a-shopping-list', { id: 'a-shopping-list', rev: 1, deleted: false, updated: T + 99, body: '# milk' });
    const dead = await savedNote(chatWa, msg({ wid: 'c', id: 'wc', text: 'borrado' }));
    notes.set(dead, { ...notes.get(dead), deleted: true });
    const ids = [...notes.keys()];
    notes.set(ids[1], { ...notes.get(ids[1]), updated: T + 50 });
    const { texts } = await view();
    expect(texts()).toEqual(['Maria · “segundo”', 'Maria · “primero”']);
  });
  it('chips by conversation, the latest saved first, same names told apart by network; with the search', async () => {
    const chip = (v) => v.el.find((e) => e.classList.contains('searchchips'));
    const names = (v) => chip(v).kids.map((c) => c.text());
    const at = async (chatOf, m, updated) => { const id = await savedNote(chatOf, m); notes.set(id, { ...notes.get(id), updated }); };
    await at(chatWa, msg({ wid: 'a', id: 'wa', text: 'primero' }), T);
    await at(chatWa, msg({ wid: 'b', id: 'wb', text: 'segundo' }), T + 1);
    expect(chip((await view()).v).hidden).toBe(true);   // one conversation: nothing to choose
    vi.resetModules();
    await at({ ...chatWa, conversation: 'telegram/9', surface: 'telegram' }, msg({ wid: 'c', id: 'wc', text: 'tercero' }), T + 2);
    const { v, texts } = await view();
    expect(names(v)).toEqual(['Familia · Telegram', 'Familia · WhatsApp']);
    chip(v).kids[1].dispatchEvent(new Event('click'));
    expect(texts()).toEqual(['Maria · “segundo”', 'Maria · “primero”']);
    expect(names(v)).toEqual(['Familia · WhatsApp', 'Familia · Telegram']);
    const search = v.el.find((e) => e.className === 'search');
    search.value = 'primero';
    search.oninput ? search.oninput() : search.dispatchEvent(new Event('input'));
    expect(texts()).toEqual(['Maria · “primero”']);
  });
  it('a tap opens the chat at the message: the same plumbing as a search result (the door made, the goto kept)', async () => {
    await savedNote();
    const { rows, go } = await view();
    go(rows()[0]).dispatchEvent(new Event('click'));
    await flush();
    expect(calls.find((c) => c.method === 'POST' && c.url === '/app/chats').body).toEqual({ conversation: WA });
    expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Ae.dddddddddddd');
    expect(JSON.parse(session.get('egpt-goto:app:e.dddddddddddd'))).toMatchObject({ ts: T, text: 'la casa nueva' });
  });
  it('Unsave deletes the note with its rev and takes the row off; empty, it says how to save', async () => {
    const id = await savedNote();
    const { v, rows } = await view();
    v.el.find((e) => e.classList.contains('unsave')).dispatchEvent(new Event('click'));
    await flush();
    expect(calls.find((c) => c.method === 'DELETE')).toMatchObject({ url: `/app/notes/${id}`, body: { base_rev: 1 } });
    expect(rows()).toHaveLength(0);
    expect(v.el.text()).toContain('Nothing saved');
  });
  it('Undo puts it back', async () => {
    await savedNote();
    const { v, rows, texts } = await view();
    v.el.find((e) => e.classList.contains('unsave')).dispatchEvent(new Event('click'));
    await flush();
    v.el.find((e) => e.tagName === 'button' && e.text() === 'Undo').dispatchEvent(new Event('click'));
    await flush();
    expect(rows()).toHaveLength(1);
    expect(texts()).toEqual(['Maria · “la casa nueva”']);
  });
  it('the copy button copies the message\'s text and says so', async () => {
    const copied = vi.fn(async () => {});
    vi.stubGlobal('navigator', { language: 'en-US', clipboard: { writeText: copied } });
    await savedNote();
    const { v, rows, button } = await view();
    button(rows()[0], 'Copy').dispatchEvent(new Event('click'));
    await flush();
    expect(copied).toHaveBeenCalledWith('la casa nueva');
    expect(v.el.text()).toContain('Copied.');
    expect(loc.assign).not.toHaveBeenCalled();
  });
  it('under the day it was saved, whatever the message\'s day; the search takes chat, who and text', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 20, 20, 0), toFake: ['Date'] });
    try {
      const at = (d) => +new Date(2026, 11, d, 18, 1);
      const a = await savedNote(chatWa, msg({ wid: 'a', id: 'wa', text: 'una bici', ts: at(2) }));
      notes.set(a, { ...notes.get(a), updated: at(20) });
      const b = await savedNote(chatWa, msg({ wid: 'b', id: 'wb', text: 'un tren', ts: at(2), name: 'Robin' }));
      notes.set(b, { ...notes.get(b), updated: at(19) });
      const { v, texts } = await view();
      const heads = () => v.el.all((e) => e.className === 'gtitle').map((e) => e.text());
      expect(heads()).toEqual(['Today', 'Yesterday']);
      expect(v.el.all((e) => e.className === 'time').map((e) => e.text())).toEqual(['Dec 2', 'Dec 2']);
      const search = v.el.find((e) => e.tagName === 'input');
      const find = (q) => { search.value = q; search.dispatchEvent(new Event('input')); return texts(); };
      expect(find('ROBIN')).toEqual(['Robin · “un tren”']);
      expect(find('familia bici')).toEqual(['Maria · “una bici”']);
      expect(find('zzz')).toEqual([]);
      expect(v.el.text()).toContain('No saved message matches.');
      find('');
    } finally { vi.useRealTimers(); }
  });
});

describe('the Saved view, own chat of another node', () => {
  it('is not opened: no door made, no navigation; it says where it is and Unsave still works', async () => {
    const { saved, savedSection } = await lib();
    const own = { id: 'app:wren', title: 'Wren chat', surface: 'app' };
    const ref = { conversation: null, chat: own.id, node: 'NU', wid: 'u1', ts: T, who: 'You', mine: true, title: own.title, surface: 'app' };
    const { bodyOf, savedId } = await lib();
    const id = savedId(ref, 'hola');
    notes.set(id, { id, rev: 1, deleted: false, updated: T, body: bodyOf(ref, 'hola') });
    nodeName = 'kg';
    const v = savedSection();
    await flush();
    const row = v.el.find((e) => e.classList.contains('savedgo'));
    expect(row.tagName).toBe('div');
    expect(row.text()).toContain('On NU');
    row.dispatchEvent(new Event('click'));
    await flush();
    expect(calls.some((c) => c.method === 'POST' && c.url === '/app/chats')).toBe(false);
    expect(loc.assign).not.toHaveBeenCalled();
    v.el.find((e) => e.classList.contains('unsave')).dispatchEvent(new Event('click'));
    await flush();
    expect(calls.find((c) => c.method === 'DELETE').url).toBe(`/app/notes/${id}`);
    expect(saved.count()).toBe(0);
  });
});

describe('incremental load', () => {
  it('asks since=<now of the last load>; a note deleted in between goes, a new one comes', async () => {
    const { saved } = await lib();
    const a = await savedNote(chatWa, msg({ wid: 'a', id: 'wa', text: 'primero' }));
    notes.set(a, { ...notes.get(a), seen: 5 });
    nowVal = 10;
    await saved.load();
    expect(calls.filter((c) => c.url.startsWith('/app/notes?')).map((c) => c.url)).toEqual(['/app/notes?since=0']);
    expect(saved.count()).toBe(1);
    notes.set(a, { ...notes.get(a), rev: 2, deleted: true, seen: 11 });
    const b = await savedNote(chatWa, msg({ wid: 'b', id: 'wb', text: 'segundo' }));
    notes.set(b, { ...notes.get(b), seen: 12 });
    nowVal = 20;
    await saved.load();
    expect(calls.filter((c) => c.url.startsWith('/app/notes?')).at(-1).url).toBe('/app/notes?since=10');
    expect(saved.list().map((x) => x.text)).toEqual(['segundo']);
  });
  it('a guest on a later load: can is false and nothing is kept', async () => {
    const { saved } = await lib();
    await savedNote();
    await saved.load();
    expect(saved.count()).toBe(1);
    role = 'guest';
    await saved.load();
    expect(saved.can).toBe(false);
    expect(saved.count()).toBe(0);
  });
});

describe('save, unsave, save again (the long-press menu\'s item)', () => {
  it('Save writes the note: id, body with the reference, base_rev 0; saved then offers Unsave', async () => {
    const { saved } = await lib();
    await saved.load();
    expect(saved.can).toBe(true);
    expect(saved.has(chatWa, msg())).toBe(false);
    await saved.toggle(chatWa, msg(), false);
    const put = calls.find((c) => c.method === 'PUT');
    expect(put.url).toMatch(/^\/app\/notes\/saved-/);
    expect(put.body.base_rev).toBe(0);
    expect(put.body.body).toMatch(/\negpt-saved:\n(?:  \w+: .*\n)*  conversation: whatsapp\/fam@g\.us\n(?:  \w+: .*\n?)*$/);
    expect(saved.has(chatWa, msg())).toBe(true);
    expect(saved.count()).toBe(1);
  });
  it('Unsave is a DELETE with its rev; Save again is a PUT over the tombstone with the CURRENT rev as base_rev', async () => {
    const { saved } = await lib();
    await saved.load();
    await saved.toggle(chatWa, msg(), false);
    await saved.toggle(chatWa, msg(), false);
    expect(saved.has(chatWa, msg())).toBe(false);
    expect(saved.count()).toBe(0);
    await saved.toggle(chatWa, msg(), false);
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => c.body.base_rev)).toEqual([0, 2]);
    expect(saved.has(chatWa, msg())).toBe(true);
    expect([...notes.values()]).toHaveLength(1);
  });
  it('two quick taps on Save make one note and no error', async () => {
    const { saved } = await lib();
    await saved.load();
    await Promise.all([saved.toggle(chatWa, msg(), false), saved.toggle(chatWa, msg(), false)]);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    expect(notes.size).toBe(1);
    expect(saved.has(chatWa, msg())).toBe(true);
  });
  it('a guest cannot save: no item, nothing asked of the notes', async () => {
    role = 'guest';
    const { saved } = await lib();
    await saved.load();
    expect(saved.can).toBe(false);
    expect(calls.some((c) => c.url.startsWith('/app/notes'))).toBe(false);
  });
});
