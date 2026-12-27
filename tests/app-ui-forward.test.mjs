// app-ui-forward.test.mjs — the chat's message menu placed beside what opened it (menu.js, archive.js), selection mode
// (select.js) and forwarding (forward.js, sendto.js), on a small fake DOM and a fake node.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, attrs: {} });
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    const set = (s) => { this.className = [...s].join(' '); };
    this.classList = {
      add: (c) => { const s = cls(); s.add(c); set(s); },
      remove: (c) => { const s = cls(); s.delete(c); set(s); },
      toggle: (c, on) => { const s = cls(); const v = on ?? !s.has(c); if (v) s.add(c); else s.delete(c); set(s); return v; },
      contains: (c) => cls().has(c),
    };
  }
  setAttribute(k, v) { this.attrs[k] = v; this[k] = k === 'hidden' ? true : v; }
  removeAttribute(k) { delete this.attrs[k]; delete this[k]; }
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  focus() { focused = this; }
  getBoundingClientRect() { return { top: 0 }; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; if (url.startsWith('/app/chats/')) streams.push(this); }
  close() {}
}
// The uploads' XMLHttpRequest: each file answered at once, or the network gone.
class XHR {
  upload = {};
  headers = {};
  open(method, url) { this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  getAllResponseHeaders() { return 'content-type: application/json\r\n'; }
  send(body) {
    if (!up) return void setImmediate(() => this.onerror());
    posts.push({ url: this.url, headers: this.headers, body });
    setImmediate(() => { this.status = refuse.has(this.url) ? 403 : 200; this.responseText = JSON.stringify(this.status === 200 ? { message: { id: `s${posts.length}`, file: { id: `S${posts.length}`, name: body.name, size: body.size } } } : { error: 'no' }); this.onload(); });
  }
}

const T = Date.UTC(2026, 11, 9, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const line = (seq, text, more = {}) => ({ seq, id: String(seq), from: 'e', text, ts: T, edited: false, done: true, ...more });
const file = (id, name, mime, more = {}) => ({ id, name, mime, size: 3, ready: true, ...more });
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
let posts, reads, streams, focused, doc, win, store, copied, up, refuse, broken, convs, chats;

beforeEach(() => {
  vi.resetModules();
  posts = []; reads = []; streams = []; focused = null; copied = []; up = true; refuse = new Set(); broken = new Set(); store = new Map();
  chats = [{ id: 'app:egpt', title: 'E', being: 'e' }, { id: 'app:two', title: 'Two', being: 'two' }, { id: 'app:ro', title: 'Closed', conversation: 'wa/closed', read_only: 'no' }];
  convs = [{ conversation: 'wa/garden', title: 'Garden', surface: 'whatsapp', chat: null, last_ts: 1 }, { conversation: 'wa/closed', title: 'Closed', surface: 'whatsapp', chat: 'app:ro', last_ts: 1 }];
  const ids = { error: new El('div'), disconnected: new El('button') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id], getSelection: () => null });
  win = new EventTarget();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('navigator', { clipboard: { writeText: async (s) => { copied.push(s); } } });
  vi.stubGlobal('XMLHttpRequest', XHR);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
let view = null;
afterEach(async () => { await flush(); view?.dispose(); view = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(messages) {
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ url, body });
      return url === '/app/chats' ? json({ id: 'app:door' }) : json({ message: line(900 + posts.length, body.text, { from: 'operator' }) });
    }
    if (url.startsWith('/app/files/')) {
      reads.push(url.slice(11));
      return broken.has(url.slice(11)) ? json({ error: 'gone' }, 404) : new Response('abc');
    }
    if (url === '/app/chats') return json(chats);
    if (url === '/app/conversations') return json(convs);
    if (url === '/app/status') return json({ you: { name: 'x', role: 'operator' } });
    if (url.startsWith('/app/notes')) return json({ notes: [], now: 1 });
    if (url === '/app/node/work') return json([]);
    if (url.startsWith('/app/chats/app%3Aegpt/messages')) return json({ seq: messages.length, messages });
    return json({ error: 'not found' }, 404);
  }));
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = view = chatView('app:egpt');
  await flush();
  const byClass = (c) => v.el.find((e) => e.className === c);
  const rows = () => byClass('messages') ?? v.el.find((e) => e.classList.contains('messages'));
  const row = (i) => rows().kids.filter((k) => k.classList?.contains('msg'))[i];
  const menu = v.el.find((e) => e.className === 'pressmenu');
  const click = (el, more = {}) => { const e = Object.assign(new Event('click', { cancelable: true }), more); el.dispatchEvent(e); return e; };
  const more = (i) => click(row(i).find((e) => e.className === 'more'));
  const choose = (label) => click(menu.find((e) => e.tagName === 'button' && e.text() === label));
  const bar = () => byClass('bar selbar');
  const barButton = (label) => bar().find((e) => e['aria-label'] === label);
  const count = () => bar().find((e) => e.tagName === 'h1').textContent;
  const select = (i) => { more(i); choose('Select'); };
  const picker = () => byClass('sendto');
  const pickRow = (title) => picker().find((e) => e.classList.contains('row') && e.find((k) => k.className === 'title').text() === title);
  const titles = () => picker().all((e) => e.className === 'title').map((e) => e.text());
  const sendBtn = () => picker().find((e) => e.className === 'btn primary');
  const toast = () => byClass('toast');
  const push = (m) => streams.at(-1).onmessage({ data: JSON.stringify(m) });
  // Forward message i from its menu to these chats, and Send.
  const forwardTo = async (i, ...names) => { more(i); choose('Forward'); await flush(); for (const n of names) click(pickRow(n)); click(sendBtn()); await flush(); };
  return { v, row, menu, click, more, choose, bar, barButton, count, select, picker, pickRow, titles, sendBtn, toast, push, forwardTo, head: () => byClass('bar') };
}
const escape = (target) => { const e = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }); target.dispatchEvent(e); return e; };
const texts = () => posts.filter((p) => p.url.endsWith('/messages')).map((p) => [p.url.split('/')[3], p.body.text]);
const files = () => posts.filter((p) => p.url.endsWith('/files'));

describe('where a menu stands (menu.js)', () => {
  const pane = { width: 400, height: 600 };
  const at = (x, y) => ({ left: x, right: x + 20, top: y, bottom: y + 20 });
  it('below and to the right of its anchor; up or left when there is no room; always whole inside the pane', async () => {
    const { placeMenu } = await import('../src/bridges/app-ui/menu.js');
    const menu = { width: 200, height: 250 };
    const put = (a, m = menu, p = pane) => placeMenu(a, m, p);
    expect(put(at(50, 100))).toMatchObject({ left: 50, top: 124 });
    expect(put(at(50, 500)).top).toBe(500 - 4 - 250);          // no room below: above
    expect(put(at(360, 100)).left).toBe(380 - 200);            // no room to the right: to its left
    expect(put(at(100, 100), { width: 320, height: 100 }).left).toBe(8);   // neither: clamped
    expect(put(at(50, 200), { width: 200, height: 450 })).toMatchObject({ top: 600 - 450 - 8 });   // neither above nor below: as low as fits
    expect(put(at(50, -300)).top).toBe(8);                     // the anchor scrolled out above
    expect(put(at(50, 900)).top).toBeLessThanOrEqual(600 - 250 - 8 + 0);
    // taller than the pane (a keyboard up): from the top margin, scrolling inside itself
    expect(put(at(50, 150), { width: 200, height: 500 }, { width: 400, height: 300 })).toMatchObject({ top: 8, maxHeight: 284 });
  });
});

describe('the message menu', () => {
  it('opens with the focus on it; arrows move between lines; Escape returns to its …; the wheel on the list closes it', async () => {
    const t = await open([line(1, 'hola')]);
    t.more(0);
    expect([t.menu.hidden, t.menu['data-beside']]).toEqual([false, '']);
    const [quick, reply] = [t.menu.kids[0], t.menu.kids[1]];
    expect(quick.className).toBe('reactrow');
    expect(focused).toBe(quick.kids[0]);
    const press = (key, target) => { const e = Object.assign(new Event('keydown', { cancelable: true }), { key }); Object.defineProperty(e, 'target', { value: target }); t.menu.dispatchEvent(e); };
    press('ArrowRight', focused);
    expect(focused).toBe(quick.kids[1]);
    press('ArrowDown', focused);
    expect(focused).toBe(reply);
    press('ArrowUp', focused);
    expect(focused).toBe(quick.kids[0]);
    press('ArrowUp', focused);
    expect(focused).toBe(t.menu.kids.at(-1));
    escape(doc);
    expect(t.menu.hidden).toBe(true);
    expect(focused).toBe(t.row(0).find((e) => e.className === 'more'));
    t.more(0);
    t.row(0).parentNode.parentNode.dispatchEvent(new Event('wheel'));
    expect(t.menu.hidden).toBe(true);
  });
});

describe('selection mode', () => {
  const MSG = [line(1, 'uno'), line(2, 'dos'), line(3, 'tres'), line(4, 'cuatro')];

  it('Select in the menu starts it with that message; a tap anywhere in a row toggles it; Shift+click takes the range', async () => {
    const t = await open(MSG);
    t.select(1);
    expect([t.head().hidden, t.bar().hidden, t.count()]).toEqual([true, false, '1 selected']);
    expect([t.row(1).classList.contains('picked'), t.row(1)['aria-checked'], t.row(0)['aria-checked']]).toEqual([true, 'true', 'false']);
    expect(t.click(t.row(0)).defaultPrevented).toBe(true);
    expect(t.count()).toBe('2 selected');
    t.click(t.row(0));
    expect(t.count()).toBe('1 selected');
    t.click(t.row(1));
    t.click(t.row(3), { shiftKey: true });   // from the last one tapped
    expect(t.count()).toBe('3 selected');
    t.click(t.barButton('Close'));
    expect([t.head().hidden, t.bar().hidden, t.row(3)['aria-checked']]).toEqual([false, true, undefined]);
    expect(t.click(t.row(0)).defaultPrevented).toBe(false);
  });

  it('a new message, an edit and a reaction keep the selection', async () => {
    const t = await open(MSG);
    t.select(0);
    t.click(t.row(2));
    t.push(line(5, 'cinco'));
    t.push(line(6, 'uno editado', { id: '1', edited: true, reactions: [{ emoji: '👍', by: 'e' }] }));
    expect(t.count()).toBe('2 selected');
    expect([0, 1, 2, 4].map((i) => [t.row(i).classList.contains('picked'), t.row(i).role])).toEqual([[true, 'checkbox'], [false, 'checkbox'], [true, 'checkbox'], [false, 'checkbox']]);
  });

  it('Copy joins the texts in chat order, a blank line between, and ends it', async () => {
    const t = await open([...MSG, line(5, '', { file: file('F', 'a.pdf', 'application/pdf') })]);
    t.select(3);
    t.click(t.row(4));
    t.click(t.row(0));
    t.click(t.barButton('Copy'));
    await flush();
    expect(copied).toEqual(['uno\n\ncuatro']);
    expect(t.bar().hidden).toBe(true);
  });

  it('Back and Escape close the menu, then the picker, then the selection, then nothing is left to the page', async () => {
    const t = await open(MSG);
    t.select(0);
    t.more(1);   // (in a browser the … takes no tap while selecting)
    t.choose('Forward');
    t.more(1);
    await flush();
    expect([t.menu.hidden, t.picker().hidden, t.bar().hidden]).toEqual([false, false, false]);
    expect(t.v.back()).toBe(true);
    expect([t.menu.hidden, t.picker().hidden]).toEqual([true, false]);
    expect(t.v.back()).toBe(true);
    expect([t.picker().hidden, t.bar().hidden]).toEqual([true, false]);
    expect(t.v.back()).toBe(true);
    expect(t.bar().hidden).toBe(true);
    expect(t.v.back()).toBe(false);
    t.select(0);
    expect(escape(doc).defaultPrevented).toBe(true);
    expect(t.bar().hidden).toBe(true);
    expect(escape(doc).defaultPrevented).toBe(false);
  });
});

describe('forward', () => {
  it('the picker offers no read-only chat; ticking sends nothing; Send sends each text as it is, in chat order, to each chat', async () => {
    const t = await open([line(1, '**uno**'), line(2, 'dos', { reply_to: { id: '1', from: 'e', text: 'uno' } })]);
    t.select(1);
    t.click(t.row(0));
    t.click(t.barButton('Forward'));
    await flush();
    expect(t.titles().sort()).toEqual(['E', 'Garden', 'Two']);
    expect(t.sendBtn().disabled).toBe(true);
    t.click(t.pickRow('Two'));
    t.click(t.pickRow('Garden'));
    expect(t.picker().text()).toContain('2 messages to 2 chats');
    expect(t.pickRow('Two')['aria-pressed']).toBe('true');
    expect(posts).toEqual([]);   // nothing, not even the door
    t.click(t.sendBtn());
    expect(t.bar().hidden).toBe(true);
    await flush();
    const sent = texts();
    expect(posts[0]).toMatchObject({ url: '/app/chats', body: { conversation: 'wa/garden' } });
    for (const chat of ['app%3Atwo', 'app%3Adoor']) expect(sent.filter(([c]) => c === chat).map(([, x]) => x)).toEqual(['**uno**', 'dos']);
    expect(posts.filter((p) => p.url.endsWith('/messages')).map((p) => Object.keys(p.body))).toEqual(Array(4).fill(['text', 'id']));
    expect(t.toast().text()).toBe('Forwarded 2 messages to 2 chats');   // two chats: no Open
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('a file goes with its caption, unshrunk; a voice note as voice with no transcript for a caption; Open leads to the one chat', async () => {
    const t = await open([
      line(1, 'mira', { file: file('Fp', 'foto.jpg', 'image/jpeg') }),
      line(2, 'lo que dije', { transcript: true, file: file('Fv', 'voice-1.ogg', 'audio/ogg') }),
    ]);
    t.select(0);
    t.click(t.row(1));
    t.click(t.barButton('Forward'));
    await flush();
    t.click(t.pickRow('Two'));
    t.click(t.sendBtn());
    await flush();
    const [pic, note] = files();
    expect(pic.headers).toMatchObject({ 'X-Filename': 'foto.jpg', 'X-Caption': 'mira', 'Content-Type': 'image/jpeg' });
    expect(pic.headers['X-Voice']).toBeUndefined();
    expect(pic.headers['X-Document']).toBeUndefined();
    expect(pic.headers['X-Batch']).toBeUndefined();
    expect(await pic.body.text()).toBe('abc');
    expect(note.headers).toMatchObject({ 'X-Filename': 'voice-1.ogg', 'X-Caption': '', 'X-Voice': '1', 'Content-Type': 'audio/ogg' });
    t.click(t.toast().find((e) => e.text() === 'Open'));
    expect(location.assign).toHaveBeenCalledWith('#/chat/app%3Atwo');
  });

  it('a file that cannot be read is said and not reported as sent; the rest goes', async () => {
    broken.add('Fx');
    const t = await open([line(1, '', { file: file('Fx', 'roto.pdf', 'application/pdf') }), line(2, 'texto')]);
    t.select(0);
    t.click(t.row(1));
    t.click(t.barButton('Forward'));
    await flush();
    t.click(t.pickRow('Two'));
    t.click(t.sendBtn());
    await flush();
    expect(files()).toEqual([]);
    expect(texts()).toEqual([['app%3Atwo', 'texto']]);
    expect(t.toast().text()).toContain('Forwarded 1 message to Two · Could not be read, not forwarded: roto.pdf');
  });

  it('a file the node refuses is "not sent", never "forwarded"', async () => {
    refuse.add('/app/chats/app%3Atwo/files');
    const t = await open([line(1, '', { file: file('F', 'a.pdf', 'application/pdf') })]);
    await t.forwardTo(0, 'Two');
    expect(t.toast().text()).toContain('1 not sent');
    expect(t.toast().text()).not.toContain('Forwarded');
  });

  it('with the node gone for uploads, files wait in the outbox as any send does and are said queued', async () => {
    const two = line(2, '', { file: file('G', 'b.pdf', 'application/pdf') });
    const t = await open([line(1, '', { file: file('F', 'a.pdf', 'application/pdf') }), two]);
    up = false;
    t.select(0);
    t.click(t.row(1));
    t.click(t.barButton('Forward'));
    await flush();
    t.click(t.pickRow('Two'));
    t.click(t.sendBtn());
    await flush();
    const { outbox } = await import('../src/bridges/app-ui/uploads.js');
    expect(outbox('app:two').map((x) => [x.file.name, x.state])).toEqual([['a.pdf', 'waiting'], ['b.pdf', 'ready']]);
    expect(t.toast().text()).toContain('2 queued, sends when back online');
    expect(t.toast().text()).not.toContain('Forwarded');
  });

  it('a message still being written, a file not saved and one over the limit are named and left out', async () => {
    const t = await open([
      line(1, 'escribiendo', { done: false }), line(2, '', { file: file('F2', 'aun.png', 'image/png', { ready: false }) }),
      line(3, '', { file: file('F3', 'grande.mp4', 'video/mp4', { size: 51 * 1024 * 1024 }) }), line(4, 'listo'),
    ]);
    t.select(0);
    for (const i of [1, 2, 3]) t.click(t.row(i));
    t.click(t.barButton('Forward'));
    await flush();
    const said = t.picker().text();
    expect(said).toContain('escribiendo: still being written');
    expect(said).toContain('aun.png: not saved yet');
    expect(said).toContain('grande.mp4 is 51 MB; the server takes up to 50 MB');
    t.click(t.pickRow('Two'));
    expect(t.picker().text()).toContain('1 message to 1 chat');
    t.click(t.sendBtn());
    await flush();
    expect(texts()).toEqual([['app%3Atwo', 'listo']]);
    expect(reads).toEqual([]);
  });

  it('closing the picker sends nothing and keeps the selection', async () => {
    const t = await open([line(1, 'uno')]);
    t.select(0);
    t.click(t.barButton('Forward'));
    await flush();
    t.click(t.pickRow('Two'));
    escape(t.picker());
    expect([t.picker().hidden, t.count()]).toEqual([true, '1 selected']);
    expect(posts).toEqual([]);
  });

  it('"Send to…" (links, notes) still puts the text in the chat\'s draft and sends nothing', async () => {
    await open([]);
    const { sendTo } = await import('../src/bridges/app-ui/sendto.js');
    const p = sendTo();
    p.open('https://example.com/');
    await flush();
    p.el.find((e) => e.classList.contains('row') && e.text().includes('Two')).dispatchEvent(new Event('click'));
    await flush();
    expect(store.get('egpt-draft:app:two')).toBe('https://example.com/');
    expect(location.assign).toHaveBeenCalledWith('#/chat/app%3Atwo');
    expect(posts).toEqual([]);
    expect(p.el.find((e) => e.className === 'sendfoot').hidden).toBe(true);
    p.dispose();
  });
});
