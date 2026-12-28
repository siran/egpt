// app-ui-notes.test.mjs — Notes and Links in the web UI (app-ui/notes.js, links.js, notes-store.js) on a small fake DOM, over
// the node's real notes store (app-notes.mjs) in a temp folder: saving with base_rev and its conflict copy, the draft kept,
// pins, a pasted link and a link's note written in the phone's format, pictures, the ⋮ entries (not in the Android app, none for a guest).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppNotes } from '../src/bridges/app-notes.mjs';
import { openMenu } from './app-ui-menu.helper.mjs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, parentNode: null });
    this.classList = { contains: (c) => this.className.split(' ').includes(c), add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  removeAttribute(k) { delete this[k]; }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  focus() {}
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource { static CLOSED = 2; constructor(url) { this.url = url; this.readyState = 0; streams.push(this); } close() { this.readyState = 2; } }
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const until = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); expect(ok()).toBeTruthy(); };

let days, asked = [], dir, node, store, streams, role, native, desktopMark, loc, offline, puts;
beforeEach(async () => {
  vi.resetModules();
  dir = await mkdtemp(join(tmpdir(), 'egpt-ui-notes-'));
  node = createAppNotes({ dir });
  await node.load();
  store = {}; streams = []; role = 'operator'; native = undefined; desktopMark = undefined; offline = false; puts = [];
  const win = new EventTarget();
  Object.defineProperty(win, 'egptNative', { get: () => native });
  Object.defineProperty(win, '__egptDesktop', { get: () => desktopMark });
  win.confirm = () => true;
  const ids = { error: new El('div'), disconnected: new El('button') };
  loc = { hash: '', assign: vi.fn(), replace: vi.fn(), reload: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
  // localStorage whose keys Object.keys lists, as a browser's.
  vi.stubGlobal('localStorage', Object.defineProperties(store, {
    getItem: { value: (k) => (Object.hasOwn(store, k) ? store[k] : null) }, setItem: { value: (k, v) => { store[k] = String(v); } }, removeItem: { value: (k) => { delete store[k]; } },
  }));
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('EventSource', FakeEventSource);
  asked = []; days = {};
  const answered = (f) => vi.fn((...a) => { const p = f(...a); asked.push(p.catch(() => {})); return p; });
  vi.stubGlobal('fetch', answered(async (url, init = {}) => {
    const method = init.method ?? 'GET';
    if (url === '/app/status') return json({ node: 'wren', you: { name: 'x', role }, beings: [] });
    if (url.startsWith('/app/notes')) {
      if (role === 'guest') return json({ error: 'forbidden' }, 403);
      if (offline) throw new Error('network');
      const u = new URL(url, 'http://x'), id = u.pathname.split('/')[3];
      if (!id) return json(await node.list(Number(u.searchParams.get('since'))));
      const b = JSON.parse(init.body);
      if (method === 'PUT') { puts.push({ id, ...b }); return json(await node.put(id, { body: b.body, base: b.base_rev }, 'web')); }
      return json(await node.remove(id, b.base_rev, 'web'));
    }
    const day = /^\/app\/diary\/([\d-]+)/.exec(url)?.[1];
    if (day) return json(days[day] ?? []);
    if (url === '/app/chats' || url === '/app/conversations' || url === '/app/pending') return json([]);
    return json({ error: 'not found' }, 404);
  }));
});
// A view disposed may still be saving: every write ends before its folder goes.
const settled = async () => { await flush(); while (asked.length) { await Promise.all(asked.splice(0)); await flush(); } };
afterEach(async () => { await settled(); vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });

const UI = '../src/bridges/app-ui/';
const ID = '00000000-aaaa-4bbb-8ccc-000000000001';
const put = async (id, body, base = 0) => (await node.put(id, { body, base }, 'phone')).note;
const all = async () => (await node.list(0)).notes;
const byClass = (v, c) => v.el.find((e) => e.className.split(' ').includes(c));
const area = (v) => v.el.find((e) => e.tagName === 'textarea');
const type = (el, text) => { el.value = text; el.dispatchEvent(new Event('input')); };
const press = (el, key, mods = {}) => el.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, ...mods }));
const tap = (el) => el.dispatchEvent(new Event('click', { cancelable: true }));
const button = (v, label) => v.el.find((e) => e.tagName === 'button' && (e.text() === label || e['aria-label'] === label));
const titles = (v) => v.el.all((e) => e.className === 'title').map((e) => e.text());
const chips = (v) => v.el.all((e) => e.className.split(' ')[0] === 'chip').map((e) => e.text());
const chip = (v, label) => v.el.find((e) => e.className.split(' ')[0] === 'chip' && e.text() === label);
const searchBox = (v) => v.el.find((e) => e.type === 'search');

describe('Notes', () => {
  it('the list: pinned first, then newest; links and diary notes shown, the pins note and deleted ones not; searched', async () => {
    await put(ID, '# Old pinned\nalpha');
    await put('links-2026-12-20', '# Links 2026-12-20\n- 09:05 https://a.example/\n');
    await put('diary-2026-12-20', '# 2026-12-20\n');
    await put('note-gone-1', 'gone');
    await node.remove('note-gone-1', 1, 'phone');
    await put('app-pins', `# Pinned notes\n\n- ${ID}\n`);
    const { notesView } = await import(`${UI}notes.js`);
    const v = notesView();
    await until(() => titles(v).includes('Old pinned'));
    expect(titles(v)).toEqual(['Diary', 'Old pinned', '2026-12-20', 'Links 2026-12-20']);
    type(v.el.find((e) => e.tagName === 'input'), 'ALPHA');
    expect(titles(v)).toEqual(['Old pinned']);
    v.dispose();
  });

  it('chips by kind, one at a time, with the search; a conflict copy is its original\'s kind; pins stay on top', async () => {
    await put(ID, '# Mine\nalpha');
    await put('note-other-1', '# Other\nbeta');
    await put('diary-2026-12-20', '# 2026-12-20\n');
    await put('diary-2026-12-21-conflict-web-1', '# Day copy\nalpha');
    await put('links-2026-12-20-conflict-web-1', '# Links copy\n');
    await put('app-pins', '# Pinned notes\n\n- note-other-1\n- diary-2026-12-20\n');
    const { notesView } = await import(`${UI}notes.js`);
    const v = notesView();
    await until(() => chips(v).length);
    expect(chips(v)).toEqual(['Notes', 'Diary', 'Links']);
    tap(chip(v, 'Diary'));
    expect(titles(v)).toEqual(['Diary', '2026-12-20', 'Day copy']);
    expect(chip(v, 'Diary')['aria-pressed']).toBe('true');
    tap(chip(v, 'Links'));
    expect(titles(v)).toEqual(['Diary', 'Links copy']);
    tap(chip(v, 'Notes'));
    expect(titles(v)).toEqual(['Diary', 'Other', 'Mine']);
    type(searchBox(v), 'alpha');
    expect(titles(v)).toEqual(['Mine']);
    type(searchBox(v), 'zzz');
    expect(v.el.text()).toContain('No note matches.');
    type(searchBox(v), 'alpha');
    v.dispose();
    const again = notesView();
    await until(() => titles(again).length);
    expect(searchBox(again).value).toBe('alpha');
    expect(titles(again)).toEqual(['Mine']);
    tap(chip(again, 'Notes'));
    expect(titles(again)).toEqual(['Day copy', 'Mine']);
    again.dispose();
  });

  it('no chips with one kind only; a chosen kind that is gone keeps its chip to be cleared', async () => {
    await put(ID, 'mine');
    const { notesView } = await import(`${UI}notes.js`);
    const v = notesView();
    await until(() => titles(v).includes('mine'));
    expect(byClass(v, 'chips').hidden).toBe(true);
    await put('links-2026-12-20', '# Links 2026-12-20\n');
    const say = () => streams.at(-1).onmessage({ data: JSON.stringify({ notes_changed: 1 }) });
    say();
    await until(() => chips(v).length === 2);
    tap(chip(v, 'Links'));
    await node.remove('links-2026-12-20', 1, 'phone');
    say();
    await until(() => !titles(v).includes('Links 2026-12-20'));
    expect(byClass(v, 'chips').hidden).toBe(false);
    expect(v.el.text()).toContain('No note matches.');
    tap(chip(v, 'Links'));
    expect(titles(v)).toEqual(['Diary', 'mine']);
    expect(byClass(v, 'chips').hidden).toBe(true);
    v.dispose();
  });

  it('saved as typed with base_rev; changed elsewhere meanwhile: both kept, the editor goes on in the copy and says so', async () => {
    await put(ID, 'first');
    const { noteView } = await import(`${UI}notes.js`);
    const v = noteView(ID);
    await until(() => button(v, 'Edit'));
    tap(button(v, 'Edit'));
    await put(ID, 'from the phone', 1);
    type(area(v), 'typed here');
    press(area(v), 's', { ctrlKey: true });
    await until(() => byClass(v, 'notebanner').hidden === false);
    expect(puts.at(-1)).toMatchObject({ id: ID, base_rev: 1, body: 'typed here' });
    expect(byClass(v, 'notebanner').text()).toContain('What you typed is kept in this copy');
    const bodies = Object.fromEntries((await all()).map((n) => [n.id, n.body]));
    expect(bodies[ID]).toBe('from the phone');
    expect(Object.entries(bodies).find(([k]) => k.startsWith(`${ID.slice(0, 10)}`) && k.includes('-conflict-'))[1]).toBe('typed here');
    expect(area(v).value).toBe('typed here');
    type(area(v), 'typed here, more');
    press(area(v), 's', { ctrlKey: true });
    await until(() => puts.at(-1).body === 'typed here, more');
    expect(puts.at(-1).id).toContain('-conflict-');
    await flush();
    expect((await all()).filter((n) => n.id.includes('-conflict-'))).toHaveLength(1);
    v.dispose();
  });

  it('a change from elsewhere is shown while nothing typed is unsaved, and never over what is being typed', async () => {
    await put(ID, 'one');
    const { noteView } = await import(`${UI}notes.js`);
    const v = noteView(ID);
    await until(() => button(v, 'Edit'));
    tap(button(v, 'Edit'));
    const say = () => streams.at(-1).onmessage({ data: JSON.stringify({ notes_changed: 1 }) });
    await put(ID, 'two', 1);
    say();
    await until(() => area(v).value === 'two');
    type(area(v), 'two and mine');
    await put(ID, 'three', 2);
    say();
    await flush();
    expect(area(v).value).toBe('two and mine');
    v.dispose();
  });

  it('what the node has not taken is a draft that survives a reload, listed, and sent when it answers', async () => {
    const { noteView, notesView } = await import(`${UI}notes.js`);
    const v = noteView(ID);
    await until(() => area(v));
    offline = true;
    type(area(v), 'written offline');
    v.dispose();   // flushed: the node does not answer
    await flush();
    expect(JSON.parse(store[`egpt-mynote:${ID}`]).text).toBe('written offline');
    offline = false;
    const list = notesView();
    await until(() => titles(list).includes('written offline'));
    expect(list.el.text()).toContain('Not saved yet');
    list.dispose();
    const again = noteView(ID);
    await until(() => area(again) && store[`egpt-mynote:${ID}`] === undefined);
    expect(area(again).value).toBe('written offline');
    expect((await all()).map((n) => [n.id, n.body])).toEqual([[ID, 'written offline']]);
    again.dispose();
  });

  it('a new note can be written with the node not answering', async () => {
    offline = true;
    const { noteView, notesView } = await import(`${UI}notes.js`);
    const list = notesView();
    tap(byClass(list, 'fab'));
    list.dispose();
    const id = decodeURIComponent(loc.assign.mock.calls[0][0].slice('#/note/'.length));
    const v = noteView(id);
    await until(() => area(v));
    type(area(v), 'made offline');
    v.dispose();
    await flush();
    expect(JSON.parse(store[`egpt-mynote:${id}`]).text).toBe('made offline');
  });

  it('delete asks first, sends base_rev and leaves; a diary day not yet written opens with its heading', async () => {
    await put(ID, 'bye');
    const { noteView } = await import(`${UI}notes.js`);
    const v = noteView(ID);
    await until(() => button(v, 'Delete') && byClass(v, 'doc'));
    window.confirm = () => false;
    tap(button(v, 'Delete'));
    await flush();
    expect((await all())[0].deleted).toBe(false);
    window.confirm = () => true;
    tap(button(v, 'Delete'));
    await until(() => loc.replace.mock.calls.length);
    expect((await all())[0]).toMatchObject({ deleted: true, rev: 2 });
    v.dispose();
    const day = noteView('diary-2026-12-20');
    await until(() => area(day));
    expect(area(day).value).toBe('# 2026-12-20\n');
    day.dispose();
    expect(puts).toHaveLength(0);
  });
});

describe('Links', () => {
  it('a pasted link goes into today\'s note in the phone\'s format; its note under its line; unfolded and searched', async () => {
    const { linksView } = await import(`${UI}links.js`);
    const { isoDay } = await import(`${UI}linklog.js`);
    const v = linksView();
    await until(() => v.el.text().includes('No links yet'));
    const paste = v.el.find((e) => e.className === 'search paste');
    type(paste, 'look www.example.com/a?utm_source=x');
    press(paste, 'Enter');
    await until(() => titles(v).includes('www.example.com/a'));
    const day = isoDay(new Date()), note = (await all())[0];
    expect(note.id).toBe(`links-${day}`);
    expect(note.body).toMatch(new RegExp(`^# Links ${day}\\n- \\d{2}:\\d{2} https://www\\.example\\.com/a\\n$`));
    expect(paste.value).toBe('');
    tap(v.el.find((e) => e.className === 'row'));
    tap(button(v, 'Add note'));
    type(area(v), 'for later');
    expect(store['egpt-linknote:https://www.example.com/a']).toBe('for later');
    tap(v.el.all((e) => e.tagName === 'button' && e.text() === 'Save').at(-1));
    await until(() => !area(v));
    expect((await all())[0].body).toContain('\n  - note: for later\n');
    expect(v.el.text()).toContain('Note: for later');
    expect(v.el.find((e) => e.tagName === 'a' && e.href === 'https://www.example.com/a')).toBeTruthy();
    v.dispose();
  });

  it('chips by the chat a link came from, with the search; kept when the view is left and opened again', async () => {
    await put('links-2026-12-20', '# Links 2026-12-20\n- 09:05 https://a.example/\n  - got: 2026-12-20 09:00 · Ada · Garden · whatsapp.1\n  - sent: 2026-12-20 09:10 · Bo · telegram\n- 09:06 https://b.example/\n  - got: 2026-12-20 09:20 · Cora · whatsapp.1\n- 09:07 https://c.example/\n');
    const { linksView } = await import(`${UI}links.js`);
    const v = linksView();
    await until(() => titles(v).length === 3);
    expect(chips(v)).toEqual(['Cora', 'Bo', 'Garden']);
    tap(chip(v, 'Garden'));
    expect(titles(v)).toEqual(['a.example/']);
    tap(chip(v, 'Bo'));
    expect(titles(v)).toEqual(['a.example/']);
    type(searchBox(v), 'b.example');
    expect(titles(v)).toEqual([]);
    expect(v.el.text()).toContain('No link matches.');
    v.dispose();
    const again = linksView();
    await until(() => again.el.text().includes('No link matches.'));
    expect(searchBox(again).value).toBe('b.example');
    expect(chip(again, 'Bo')['aria-pressed']).toBe('true');
    tap(chip(again, 'Bo'));
    expect(titles(again)).toEqual(['b.example/']);
    again.dispose();
  });

  it('only http and https links can be opened', async () => {
    await put('links-2026-12-20', '# Links 2026-12-20\n- 09:05 javascript:alert(1)\n');
    const { linksView } = await import(`${UI}links.js`);
    const v = linksView();
    await until(() => titles(v).length);
    tap(v.el.find((e) => e.className === 'row'));
    expect(v.el.all((e) => e.tagName === 'a' && !e.href.startsWith('#/'))).toEqual([]);
    v.dispose();
  });

  it('a lost race is applied again on the node\'s newest and leaves no copy', async () => {
    await put('links-2026-12-20', '# Links 2026-12-20\n- 09:05 https://a.example/\n');
    const { notes } = await import(`${UI}notes-store.js`);
    let raced = false;
    await notes.apply('links-2026-12-20', (body) => {
      if (!raced) { raced = true; node.edit('links-2026-12-20', (b) => `${b}  - title: A\n`, 'node'); }
      return `${body}- 10:00 https://b.example/\n`;
    });
    const live = (await all()).filter((n) => !n.deleted);
    expect(live).toHaveLength(1);
    expect(live[0].body).toBe('# Links 2026-12-20\n- 09:05 https://a.example/\n  - title: A\n- 10:00 https://b.example/\n');
  });

  it('Send to… puts the link at the end of that chat\'s draft', async () => {
    const { addToDraft } = await import(`${UI}sendto.js`);
    addToDraft('app:e.1', 'https://a.example/');
    store['egpt-draft:app:e.2'] = 'hi ';
    addToDraft('app:e.2', 'https://a.example/');
    expect(store['egpt-draft:app:e.1']).toBe('https://a.example/');
    expect(store['egpt-draft:app:e.2']).toBe('hi\n\nhttps://a.example/');
  });
});

describe('a note\'s own files and markup', () => {
  it('its pictures and files are served from the node; anything else is text or a link, never markup', async () => {
    const { noteHtml } = await import(`${UI}notes.js`);
    expect(noteHtml(`![p.png](${ID}.files/p%20(1).png)`)).toContain(`<img src="/app/notes/${ID}/files/p%20(1).png" alt="p.png"`);
    expect(noteHtml(`[a.pdf](${ID}.files/a.pdf)`)).toContain(`href="/app/notes/${ID}/files/a.pdf"`);
    expect(noteHtml('![x](https://pics.example/x.png)')).toContain('<a href="https://pics.example/x.png"');
    for (const bad of ['![x](javascript:alert(1))', `![x](${ID}.files/..)`, `![x](${ID}.files/%2e%2e)`, '![x](/app/devices)', '<img src=x onerror=alert(1)>', `![a" onerror="x](${ID}.files/p.png)`]) {
      expect(noteHtml(bad), bad).not.toMatch(/<img(?![^>]*src="\/app\/notes\/)|<img[^>]*" onerror=|href="javascript/);
    }
  });
});

describe('a tap on a file of a note', () => {
  const tap = (taps, a) => { const e = { target: { closest: () => a }, preventDefault: vi.fn() }; taps.onclick(e); return e.preventDefault.mock.calls.length > 0; };
  it('a picture opens in the viewer over the view, Back closes it; another file downloads; a web link is left alone', async () => {
    vi.stubGlobal('history', { pushState() {}, back() {} });
    const { fileTaps } = await import(`${UI}notes.js`);
    const host = new El('section'), taps = fileTaps(() => host);
    const img = { alt: 'p.png' }, picture = { getAttribute: () => `/app/notes/${ID}/files/p.png`, querySelector: () => img };
    expect(tap(taps, picture)).toBe(true);
    expect(host.kids).toHaveLength(1);
    expect(host.find((e) => e.tagName === 'img').src).toBe(`/app/notes/${ID}/files/p.png`);
    expect(taps.back()).toBe(true);
    expect(host.kids).toHaveLength(0);
    expect(taps.back()).toBe(false);
    const pdf = { querySelector: () => null };
    expect(tap(taps, pdf)).toBe(false);
    expect(pdf.download).toBe('');
    expect(tap(taps, null)).toBe(false);
  });
});

describe('a list\'s times', () => {
  it('a row says the time, Yesterday or the day; cards are grouped pinned first, then by day, week and month', async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 27, 20, 0), toFake: ['Date'] });
    try {
      const { whenList, timeCards } = await import(`${UI}dom.js`);
      const at = (y, m, d) => +new Date(y, m - 1, d, 19, 3);
      expect([at(2026, 12, 27), at(2026, 12, 26), at(2026, 12, 4), at(2025, 12, 4)].map((ts) => whenList(ts))).toEqual(['19:03', 'Yesterday', 'Dec 4', 'Dec 4, 2025']);
      expect(whenList(at(2026, 12, 26), true), 'under Yesterday').toBe('19:03');
      const days = [at(2026, 12, 4), at(2026, 12, 27), at(2026, 12, 26), at(2026, 12, 21), at(2026, 12, 20), at(2025, 11, 2)];
      const titles = timeCards(days, (ts) => ts, () => null, (ts) => ts === days[0]).filter((e) => e.className === 'gtitle').map((e) => e.text());
      expect(titles).toEqual(['Pinned', 'Today', 'Yesterday', 'This week', 'December', 'November 2025']);
    } finally { vi.useRealTimers(); }
  });
});

describe('the diary\'s timeline', () => {
  it('chips of the day\'s chats narrow it to one, kept on another day; a second tap clears it', async () => {
    const { diarySection, shift } = await import(`${UI}diary.js`);
    const { isoDay } = await import(`${UI}linklog.js`);
    const today = isoDay(new Date()), of = (ts, caption, id, title) => ({ ts, kind: 'media', name: 'a.pdf', caption, ...(id ? { chat: { id, title } } : {}) });
    days[today] = [of(1, 'one', 'telegram/1', 'Club'), of(2, 'two', 'whatsapp/2', 'Ada'), of(3, 'three', 'telegram/1', 'Club'), of(4, 'loose'), of(5, 'five', 'telegram/3', 'Ada')];
    days[shift(today, -1)] = [of(1, 'before', 'whatsapp/2', 'Ada')];
    const v = diarySection();
    const chips = () => v.el.all((e) => e.className.startsWith('chip') && e.tagName === 'button');
    const lines = () => v.el.find((e) => e.className === 'card list2').all((e) => e.className === 'title').map((e) => e.text());
    await until(() => chips().length);
    expect(chips().map((c) => c.text())).toEqual(['Ada · Telegram', 'Club', 'Ada · WhatsApp']);
    tap(chips()[1]);
    expect(lines()).toEqual(['three', 'one']);
    tap(v.el.find((e) => e['aria-label'] === 'Previous day'));
    await until(() => v.el.text().includes('Nothing from this chat on this day.'));
    expect(chips().map((c) => [c.text(), c['aria-pressed']])).toEqual([['Club', 'true'], ['Ada', 'false']]);
    tap(chips()[0]);
    expect(lines()).toEqual(['before']);
    v.dispose();
  });

  async function dayOf(build) {
    const { diarySection, shift } = await import(`${UI}diary.js`);
    const { isoDay } = await import(`${UI}linklog.js`);
    const today = isoDay(new Date());
    build(today, shift(today, -1));
    const v = diarySection();
    const list = () => v.el.find((e) => e.className === 'card list2');
    return {
      v, list,
      chips: () => v.el.all((e) => e.className.startsWith('chip') && e.tagName === 'button'),
      lines: () => list().all((e) => e.className === 'title').map((e) => e.text()),
      box: () => v.el.find((e) => e.tagName === 'input' && e.type === 'search'),
      bar: () => v.el.find((e) => e.className === 'diaryhead diaryfind'),
      prev: () => tap(v.el.find((e) => e['aria-label'] === 'Previous day')),
    };
  }
  const club = { id: 'telegram/1', title: 'Club' };

  it('a Notes chip, first, shows the day\'s notes alone; one chat and a note are something to choose between', async () => {
    const d = await dayOf((today, before) => {
      days[today] = [{ ts: 2, kind: 'note', title: 'Compras', note: ID }, { ts: 1, kind: 'media', name: 'a.pdf', caption: 'one', chat: club }];
      days[before] = [{ ts: 1, kind: 'media', name: 'a.pdf', caption: 'before', chat: club }];
    });
    await until(() => d.chips().length);
    expect(d.chips().map((c) => c.text())).toEqual(['Notes', 'Club']);
    tap(d.chips()[0]);
    expect(d.lines()).toEqual(['Compras']);
    expect(d.chips()[0]['aria-pressed']).toBe('true');
    tap(d.chips()[1]);
    expect(d.lines()).toEqual(['one']);
    tap(d.chips()[0]);
    tap(d.chips()[0]);
    expect(d.lines()).toEqual(['Compras', 'one']);
    tap(d.chips()[0]);
    d.prev();
    await until(() => d.v.el.text().includes('No notes on this day.'));
    tap(d.chips()[0]);
    expect(d.lines()).toEqual(['before']);
    expect(d.v.el.find((e) => e.className === 'chips').hidden).toBe(true);
    d.v.dispose();
  });

  it('the search takes every word, ignoring case and accents, over words, chat, link address and a note\'s whole text; it joins the chip, lasts over days, and closing clears it', async () => {
    await put(ID, '# Compras\n\nmás azúcar');
    const d = await dayOf((today, before) => {
      days[today] = [
        { ts: 3, kind: 'note', title: 'Compras', note: ID },
        { ts: 2, kind: 'link', title: 'https://example.com/trenes', url: 'https://example.com/trenes', chat: { id: 'whatsapp/2', title: 'Ada' } },
        { ts: 1, kind: 'media', name: '20261221-090000-ana-image-m1.jpg', url: '/app/files/abc', caption: 'La estación', chat: club },
      ];
      days[before] = [{ ts: 1, kind: 'media', name: 'a.pdf', caption: 'before', chat: club }];
    });
    await until(() => d.lines().length === 3);
    expect(d.bar().hidden).toBe(true);
    tap(button(d.v, 'Search the timeline'));
    expect(d.bar().hidden).toBe(false);
    const found = (q) => { type(d.box(), q); return d.lines(); };
    expect(found('ESTACION club')).toEqual(['La estación']);
    expect(found('estacion ada')).toEqual([]);
    expect(d.list().text()).toContain('Nothing matches.');
    expect(found('20261221')).toEqual([]);
    expect(found('abc')).toEqual([]);
    expect(found('example trenes')).toEqual(['https://example.com/trenes']);
    await until(() => found('azucar compras').length);
    expect(d.lines()).toEqual(['Compras']);
    tap(d.chips().find((c) => c.text() === 'Club'));
    expect(d.lines()).toEqual([]);
    expect(found('estacion')).toEqual(['La estación']);
    d.prev();
    await until(() => d.v.el.text().includes('Nothing matches.'));
    expect(d.box().value).toBe('estacion');
    expect(d.v.back()).toBe(true);
    expect(d.bar().hidden).toBe(true);
    expect(d.lines()).toEqual(['before']);
    expect(d.v.back()).toBe(false);
    tap(button(d.v, 'Search the timeline'));
    type(d.box(), 'zzz');
    press(d.box(), 'Escape');
    expect(d.lines()).toEqual(['before']);
    tap(button(d.v, 'Search the timeline'));
    type(d.box(), 'zzz');
    tap(button(d.v, 'Close'));
    expect(d.box().value).toBe('');
    expect(d.lines()).toEqual(['before']);
    d.v.dispose();
  });
});

describe('where they are', () => {
  const strip = (v) => { const el = v.el.find((e) => e.className === 'tabstrip'); return el && !el.hidden ? el.all((e) => e.tagName === 'a') : null; };
  const names = async () => {
    const { chatsView } = await import(`${UI}chats.js`);
    const v = chatsView();
    await flush();
    const out = strip(v)?.map((a) => a['aria-label']) ?? null;
    v.dispose();
    return out;
  };
  it('a browser and the desktop app have a strip under the list: Chats, Notes, Links and the settings\' gear', async () => {
    expect(await names()).toEqual(['Chats', 'Notes', 'Links', 'Settings']);
    native = { version: () => '1', download() {} };
    desktopMark = () => {};
    expect(await names()).toEqual(['Chats', 'Notes', 'Links', 'Settings']);
  });
  it('the strip marks the page it is on, one note too', async () => {
    const { linksView } = await import(`${UI}links.js`);
    loc.hash = '#/links';
    const v = linksView(), on = () => strip(v).filter((a) => a['aria-current']).map((a) => a['aria-label']);
    expect(on()).toEqual(['Links']);
    for (const [hash, name] of [['#/note/x', 'Notes'], ['#/status', 'Settings'], ['#/chat/x', 'Chats']]) {
      loc.hash = hash;
      window.dispatchEvent(new Event('hashchange'));
      expect(on()).toEqual([name]);
    }
    v.dispose();
  });
  it('the Android app, any version of it, has its own tabs: neither is there', async () => {
    for (const bridge of [{ download() {}, version: () => '0.1' }, { startCall() {}, theme: () => '' }]) {
      native = bridge;
      expect(await names()).toBe(null);
    }
  });
  it('Status links the paired devices and offers the photo quality, except in the Android app', async () => {
    const { statusView } = await import(`${UI}status.js`);
    const shown = async () => {
      const v = statusView();
      await flush();
      const out = { devices: !!v.el.find((e) => e.href === '#/devices'), quality: !!v.el.find((e) => e['data-quality'] === 'original') };
      v.dispose();
      return out;
    };
    expect(await shown()).toEqual({ devices: true, quality: true });
    native = { download() {}, photoQuality: () => 'hd' };
    expect(await shown()).toEqual({ devices: false, quality: false });
  });

  it('a guest has neither, and the views say so', async () => {
    role = 'guest';
    expect(await names()).toBe(null);
    const { notesView } = await import(`${UI}notes.js`);
    const v = notesView();
    await until(() => v.el.text().includes('Notes are not available here.'));
    v.dispose();
  });
});
