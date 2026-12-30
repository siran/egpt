// app-ui-door.test.mjs — a door in the web UI's chat (src/bridges/app-ui/chat.js, v1.3: the app as a client of the chat), on
// a small fake DOM: a person's line says who said it; the operator's is his own; a door that takes no line says why in
// place of the composer.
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
  setAttribute(k, v) { this[k] = v; }
  append(...k) { for (const x of k) if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(...k); }
  replaceChildren(...k) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((x) => x !== this); this.parentNode = null; }
  focus() {}
  getBoundingClientRect() { return { top: 0 }; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; this.readyState = 0; if (url.startsWith('/app/chats/')) streams.push(this); }   // the chat's own; its work's: app-ui-work
  close() { this.readyState = 2; }
}

const T = Date.UTC(2026, 11, 2, 14, 0, 0);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const line = (seq, from, text, more = {}) => ({ seq, id: String(seq), from, text, ts: T, edited: false, done: true, ...more });
let routes, streams;

beforeEach(() => {
  vi.resetModules();
  streams = [];
  routes = {};
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { reload: vi.fn(), replace: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url) => (url in routes ? json(routes[url]) : json({ error: 'not found' }, 404))));
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

const DOOR = 'app:egpt.0123456789ab';
async function open(messages, card = {}) {
  routes['/app/chats'] = [{ id: DOOR, title: 'e.Familia', being: 'e', emoji: '🐶', conversation: 'whatsapp/grp@g.us', ...card }];
  routes[`/app/chats/${encodeURIComponent(DOOR)}/messages?since=0`] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView(DOOR);
  await flush();
  const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => k.classList?.contains('msg'));
  const who = (row) => row.find((e) => e.className === 'who')?.text() ?? null;
  const avatar = (row) => row.find((e) => e.className === 'avatar')?.text() ?? null;
  return { v, rows, who, avatar, composer: () => v.el.find((e) => e.className === 'composer') };
}

describe('a door in the chat', () => {
  it('a person\'s line says who said it, an initial for its avatar; a being\'s, its emoji; the operator\'s is his own', async () => {
    const { v, rows, who, avatar } = await open([line(1, 'Maria', 'buenos días', { name: 'Maria' }), line(2, 'e', 'hola Maria', { emoji: '🐶' }), line(3, 'operator', 'qué tal')]);
    const [maria, e, mine] = rows();
    expect([who(maria), avatar(maria)]).toEqual(['Maria', 'M']);
    expect([who(e), avatar(e)]).toEqual([null, '🐶']);
    expect(mine.classList.contains('mine')).toBe(true);
    expect([who(mine), avatar(mine)]).toEqual([null, null]);
    v.dispose();
  });

  it('a door that takes no line says why in place of the composer; one that does keeps it', async () => {
    const ro = await open([], { read_only: 'a Telegram bot chat' });
    expect(ro.composer().text()).toBe('Read-only: a Telegram bot chat');
    expect(ro.composer().find((e) => e.tagName === 'textarea')).toBeNull();
    ro.v.dispose();
    const rw = await open([]);
    expect(rw.composer().find((e) => e.tagName === 'textarea')).toBeTruthy();
    rw.v.dispose();
  });
});

describe('a being at work in a door', () => {
  const working = (seq, text, more = {}) => line(seq, 'e', text, { id: 'w1', done: false, working: true, ...more });
  const push = (frame) => streams.at(-1).onmessage({ data: JSON.stringify(frame) });
  const more = (row) => row.find((e) => e.className === 'more');

  it('a row with the dots and no menu; its text, then the reply, take its place; gone takes it away', async () => {
    const { v, rows } = await open([line(1, 'operator', 'e, hola'), working(2, '⏳ Thinking…')]);
    const row = rows().at(-1);
    expect(row.classList.contains('streaming')).toBe(true);
    expect(row.find((e) => e.className === 'dots')).toBeTruthy();
    expect(more(row)).toBeNull();
    push(working(3, 'va'));
    expect(rows()).toHaveLength(2);
    push(line(4, 'e', 'lista', { id: 'w1' }));
    expect(rows().at(-1)).toBe(row);
    expect(row.classList.contains('streaming')).toBe(false);
    expect(more(row)).toBeTruthy();
    push(working(5, '⏳ Thinking…', { id: 'w2' }));
    expect(rows()).toHaveLength(3);
    push({ seq: 6, id: 'w2', gone: true });
    expect(rows()).toHaveLength(2);
    v.dispose();
  });

  it('a stream opened again drops the row: the node says again what is still at work', async () => {
    const { v, rows } = await open([line(1, 'operator', 'e, hola'), working(2, '⏳ Thinking…')]);
    streams.at(-1).onopen();
    expect(rows()).toHaveLength(1);
    push(working(2, '⏳ Thinking…'));
    expect(rows()).toHaveLength(2);
    v.dispose();
  });
});

describe('a being\'s partial in a door (app-door.mjs)', () => {
  it('a polite silence, or the start of one, shows nothing; its words do', async () => {
    const { createDoorMirror } = await import('../src/bridges/app-door.mjs');
    const said = [];
    const panels = { append: (chat, from, text) => { const m = { text }; said.push(m); return m; }, changed: () => {} };
    const mirror = createDoorMirror({ panels, beingOf: () => ({ key: 'wren', name: 'wren' }), operator: 'An', node: () => ({ name: 'kg' }), signsOf: () => [] });
    const chat = { chatId: 'c' };
    for (const t of ['.', '..', '…', '...']) mirror.stream(chat, 'wren', t);
    expect(said).toEqual([]);
    mirror.stream(chat, 'wren', '... bueno, sí');
    expect(said.map((m) => m.text)).toEqual(['... bueno, sí']);
  });
});

describe('a list\'s line of a transcript (app-door.mjs)', () => {
  const read = async (text) => {
    const { createDoorMirror } = await import('../src/bridges/app-door.mjs');
    const beingOf = (w) => (w === 'wren' ? { key: 'wren', name: 'wren', emoji: '🐦' } : null);
    return createDoorMirror({ panels: {}, beingOf, operator: 'An', node: () => ({ name: 'kg' }), signsOf: (being) => (being === 'wren' ? ['🏰', '🐤'] : ['🏰']) }).read(text, Date.now()).last;
  };
  it('a being\'s line without the signs that close its posts; a person\'s as typed', async () => {
    expect(await read('wren@[Plans].wa (09:00) #m1: eGPT 0.35.0 🐤 🏰\u{E0001}\u{E007F}\n\n')).toEqual({ who: 'wren', text: 'eGPT 0.35.0' });
    expect(await read('Sam@[Plans].wa (09:00) #m2: 🐦 wren: eGPT 0.35.0 🏰 <do>\n\n')).toEqual({ who: 'wren', text: 'eGPT 0.35.0' });
    expect(await read('wren@[Plans].wa (09:00) #m3: (document plan.pdf) 🏰\n\n')).toEqual({ who: 'wren', text: '(document plan.pdf)' });
    expect(await read('Sam@[Plans].wa (09:00) #m4: our 🏰\n\n')).toEqual({ who: 'Sam', text: 'our 🏰' });
  });
});

const NOT_YOURS = 'Your own account is not in this chat; only the agents\' is. You can read it here.';
const tap = (e) => e.dispatchEvent(new Event('click', { cancelable: true }));
const REACTED = [line(1, 'Maria', 'buenos días', { name: 'Maria', reactions: [{ emoji: '👍', by: 'operator' }] })];
// Every write answers `body` with `status`; reads as routed.
const refuse = (status, body) => fetch.mockImplementation(async (url, init = {}) => (init.method === 'POST' ? json(body, status) : url in routes ? json(routes[url]) : json({ error: 'not found' }, 404)));
const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([u]) => u);
function menuOf(v) {
  tap(v.el.find((e) => e.className === 'more'));
  const menu = v.el.find((e) => e.className.split(' ').includes('pressmenu') && !e.hidden && e.find((k) => k.tagName === 'button' && k.text() === 'Forward'));
  return { react: menu.find((e) => e.className === 'reactrow'), items: menu.all((e) => e.tagName === 'button').map((e) => e.text()) };
}
const toastOf = (v) => v.el.find((e) => e.className === 'toast');
const bar = () => document.getElementById('error');

describe('a chat the operator\'s own account is not in', () => {
  it('says so in place of the composer; no reaction, reply or quote in its menus; a chip takes nothing off', async () => {
    const { v, composer } = await open(REACTED, { read_only: NOT_YOURS });
    expect(composer().text()).toBe(NOT_YOURS);
    expect(composer().find((e) => e.tagName === 'textarea')).toBeNull();
    const { react, items } = menuOf(v);
    expect(react).toBeNull();
    expect(items).not.toContain('Reply');
    expect(items).not.toContain('Quote message');
    expect(items).toContain('Copy');
    tap(v.el.find((e) => e.className.startsWith('reaction ')));
    await flush();
    expect(posts()).toEqual([]);
    v.dispose();
  });

  it('in Spanish too', async () => {
    vi.stubGlobal('localStorage', { getItem: (k) => (k === 'egpt-lang' ? 'es' : null), setItem() {}, removeItem() {} });
    const { v, composer } = await open([], { read_only: NOT_YOURS });
    expect(composer().text()).toBe('Tu cuenta no está en este chat; solo la de los agentes. Aquí puedes leerlo.');
    v.dispose();
  });

  it('a reaction that fails is a sentence in the toast, not the red bar', async () => {
    bar().hidden = true;
    const { v, composer } = await open(REACTED);
    refuse(502, { error: 'not reacted: the reaction was not made' });
    tap(menuOf(v).react.kids[0]);
    await flush();
    expect([toastOf(v).hidden, toastOf(v).text(), bar().hidden]).toEqual([false, 'The reaction was not made.', true]);
    expect(composer().find((e) => e.tagName === 'textarea')).toBeTruthy();
    v.dispose();
  });

  it('a reaction refused because the chat is not yours turns it read-only; found again, the composer is back', async () => {
    const { v, composer } = await open(REACTED);
    refuse(403, { error: NOT_YOURS, read_only: true });
    tap(menuOf(v).react.kids[0]);
    await flush();
    expect([toastOf(v).text(), composer().text()]).toEqual([NOT_YOURS, NOT_YOURS]);
    expect(menuOf(v).react).toBeNull();
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(composer().find((e) => e.tagName === 'textarea')).toBeTruthy();
    expect(menuOf(v).react).toBeTruthy();
    v.dispose();
  });

  it.each([
    [502, { error: 'not posted: POST /v1/chats/x/messages → 500 boom' }, 'The message was not sent.', ['Retry', 'Discard']],
    [403, { error: NOT_YOURS, read_only: true }, NOT_YOURS, ['Discard']],
  ])('a line refused (%i) says it in words', async (status, body, said, buttons) => {
    const { v, composer } = await open([]);
    refuse(status, body);
    composer().find((e) => e.tagName === 'textarea').value = 'hola';
    tap(composer().find((e) => e.className === 'send'));
    await flush();
    const failed = v.el.find((e) => e.className.includes('failed'));
    expect(failed.find((e) => e.className === 'meta').kids[0].text()).toBe(said);
    expect(failed.all((e) => e.className === 'link').map((e) => e.text())).toEqual(buttons);
    expect(!!composer().find((e) => e.tagName === 'textarea')).toBe(status === 502);
    v.dispose();
  });
});
