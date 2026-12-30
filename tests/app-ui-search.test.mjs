// app-ui-search.test.mjs — message search in the web UI (app-ui/find.js, chats.js, chat.js), on a small fake DOM: the box still
// filters titles at once; from 3 characters and after a pause it asks GET /app/search (one at a time, the last cancelled) and
// shows a "Messages" group under the chats; More, the partial notice; an older node or a guest: titles alone; a tap opens the
// chat at the message, or, when the chat's list does not hold it, shows it in full over the list. With no answer from the
// node it searches the messages the phone has (the worker's copies), by the node's own rules (app-ui/match.js).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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
const hit = (o = {}) => ({ conversation: WA, chat: 'app:wren.bbbbbbbbbbbb', title: 'Familia', surface: 'whatsapp', who: 'Maria', ts: T, wid: 'm1', text: 'la página nueva de la casa', marks: [[3, 9]], ...o });
let calls, searches, store, session, loc, role, found, layout = new WeakMap();

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T);
  calls = []; searches = []; store = new Map(); session = new Map(); role = 'operator';
  found = { status: 200, body: { results: [hit()], more: false, partial: false, scanned: 1, total: 1 } };
  const ids = { error: new El('div'), disconnected: new El('button') };
  loc = { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    calls.push({ url, init });
    if (url.startsWith('/app/search')) { searches.push({ url, signal: init.signal }); return typeof found === 'function' ? found(url, init) : json(found.body, found.status); }
    if (init.method === 'POST') return json({ id: 'app:e.dddddddddddd' });
    if (url === '/app/status') return json({ you: { name: 'x', role } });
    if (url === '/app/pending') return json([]);
    if (url === '/app/chats') return json([{ id: 'app:wren.bbbbbbbbbbbb', title: 'Familia', being: 'wren', emoji: '🐦', conversation: WA, surface: 'whatsapp', last_ts: 6000 }]);
    if (url === '/app/conversations') return json([
      { conversation: WA, title: 'Familia', surface: 'whatsapp', beings: [{ handle: 'wren', emoji: '🐦' }], last_ts: 5000, chat: 'app:wren.bbbbbbbbbbbb' },
      { conversation: 'signal/z', title: 'Zeta', surface: 'signal', beings: [{ handle: 'e', emoji: '🐶' }], last_ts: 3000, chat: null }]);
    return json({ error: 'not found' }, 404);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function show() {
  const { chatsView } = await import('../src/bridges/app-ui/chats.js');
  const v = chatsView();
  await flush();
  const search = v.el.find((e) => e.tagName === 'input');
  const type = (q) => { search.value = q; search.dispatchEvent(new Event('input')); };
  const rows = () => v.el.all((e) => e.classList.contains('row') && !e.classList.contains('hit') && !e.classList.contains('more')).map((r) => r.find((k) => k.className === 'title').text());
  const bar = () => v.el.find((e) => e.classList.contains('searchchips'));
  const chips = () => (bar().hidden ? [] : bar().kids);
  const names = () => chips().map((c) => c.text());
  const on = () => chips().filter((c) => c['aria-pressed'] === 'true' && c.classList.contains('on')).map((c) => c.text());
  const tap = async (name) => { chips().find((c) => c.text() === name).dispatchEvent(new Event('click')); await flush(); };
  const hits = () => v.el.all((e) => e.classList.contains('hit'));
  const heads = () => v.el.all((e) => e.className === 'group').map((g) => g.text());
  const pause = async (ms = 400) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };
  return { v, type, rows, hits, heads, pause, bar, chips, names, on, tap, text: () => v.el.text() };
}

describe('the chats list: messages under the chats', () => {
  it('the titles filter at once; under 3 characters nothing is asked; from 3, only after a pause in typing', async () => {
    const s = await show();
    s.type('ze');
    expect(s.rows()).toEqual(['Zeta']);
    await s.pause(2000);
    expect(searches).toHaveLength(0);
    s.type('zet');
    expect(s.rows()).toEqual(['Zeta']);
    await s.pause(399);
    expect(searches).toHaveLength(0);
    s.type('zeta');
    await s.pause(399);
    expect(searches).toHaveLength(0);
    await s.pause(1);
    expect(searches.map((x) => x.url)).toEqual(['/app/search?q=zeta&limit=20']);
  });

  it('a "Messages" group after the matching chats: chat name with its network icon, who, when, the excerpt with the match marked', async () => {
    const s = await show();
    s.type('pagina');
    await s.pause();
    expect(s.heads()).toEqual(['Messages']);
    const [row] = s.hits();
    expect(row.find((k) => k.className === 'title').text()).toBe('Familia');
    expect(row.find((k) => k.className.startsWith('net '))?.className).toBe('net whatsapp');
    expect(row.find((k) => k.className === 'sub').text()).toMatch(/^Maria · Today /);
    expect(row.find((k) => k.className === 'excerpt').text()).toBe('la página nueva de la casa');
    expect(row.all((e) => e.tagName === 'mark').map((m) => m.text())).toEqual(['página']);
    expect(s.text()).not.toContain('Searching');
    expect(s.text()).not.toContain('No chat matches');
  });

  it('a new keystroke cancels the search in flight; only the last query\'s results are shown, and leaving cancels too', async () => {
    let release;
    found = () => new Promise((r) => { release = () => r(json({ results: [hit()], more: false, partial: false, scanned: 1, total: 1 })); });
    const s = await show();
    s.type('pagina');
    await s.pause();
    expect(s.text()).toContain('Searching…');
    s.type('paginas');
    expect(searches[0].signal.aborted).toBe(true);
    expect(s.hits()).toHaveLength(0);
    await s.pause();
    expect(searches).toHaveLength(2);
    expect(searches[1].signal.aborted).toBe(false);
    s.v.dispose();
    expect(searches[1].signal.aborted).toBe(true);
    release?.();
  });

  it('More asks for the next page; it shows only when the node says there are more', async () => {
    found = { status: 200, body: { results: [hit()], more: true, partial: false, scanned: 1, total: 1 } };
    const s = await show();
    s.type('pagina');
    await s.pause();
    const more = s.v.el.find((e) => e.classList.contains('more'));
    more.dispatchEvent(new Event('click'));
    await flush();
    expect(searches.map((x) => x.url)).toEqual(['/app/search?q=pagina&limit=20', '/app/search?q=pagina&limit=40']);
  });

  it('partial says how far it got; no result says so; a failure says why', async () => {
    found = { status: 200, body: { results: [], more: false, partial: true, scanned: 12, total: 300 } };
    const s = await show();
    s.type('qqqxx');
    await s.pause();
    expect(s.text()).toContain('No message matches.');
    expect(s.text()).toContain('Partial: stopped at its time limit, 12 of 300 chats searched.');
    found = { status: 500, body: { error: 'boom' } };
    s.type('qqqxxy');
    await s.pause();
    expect(s.text()).toMatch(/Search failed: HTTP 500/);
  });

  it('a node with no such route (404), or a guest\'s 403: titles alone, and no more tries', async () => {
    found = { status: 404, body: { error: 'not found' } };
    const s = await show();
    s.type('zeta');
    await s.pause();
    expect(s.heads()).toEqual([]);
    expect(s.rows()).toEqual(['Zeta']);
    s.type('zetas');
    await s.pause();
    s.type('zeta');
    await s.pause();
    expect(searches).toHaveLength(1);
    expect(s.text()).not.toContain('Search failed');
  });

  it('a guest asks nothing', async () => {
    role = 'guest';
    const s = await show();
    s.type('pagina');
    await s.pause(2000);
    expect(searches).toHaveLength(0);
  });

  it('a tap on a result opens its chat, remembering the message for it; with no door yet, the door is made first', async () => {
    found = { status: 200, body: { results: [hit(), hit({ chat: null, conversation: 'signal/z', title: 'Zeta', wid: undefined })], more: false, partial: false, scanned: 2, total: 2 } };
    const s = await show();
    s.type('pagina');
    await s.pause();
    s.hits()[0].dispatchEvent(new Event('click'));
    await flush();
    expect(loc.assign).toHaveBeenLastCalledWith('#/chat/app%3Awren.bbbbbbbbbbbb');
    expect(JSON.parse(session.get('egpt-goto:app:wren.bbbbbbbbbbbb'))).toMatchObject({ wid: 'm1', ts: T, text: 'la página nueva de la casa', marks: [[3, 9]] });
    s.hits()[1].dispatchEvent(new Event('click'));
    await flush();
    expect(calls.find((c) => c.init.method === 'POST')?.init.body).toBe(JSON.stringify({ conversation: 'signal/z' }));
    expect(loc.assign).toHaveBeenLastCalledWith('#/chat/app%3Ae.dddddddddddd');
    expect(session.has('egpt-goto:app:e.dddddddddddd')).toBe(true);
  });
});

describe('the chips over the results', () => {
  const facets = {
    chats: [{ conversation: 'signal/z', title: 'Zeta', surface: 'signal' }, { conversation: WA, title: 'Familia', surface: 'whatsapp' }, { conversation: 'whatsapp/f', title: 'Fulana', surface: 'whatsapp' }],
    people: [{ who: 'Mengano' }, { who: 'Fulana' }, { who: 'Zutana', mine: true }],
  };
  const answer = (o = {}) => ({ results: [hit()], more: true, partial: false, scanned: 3, total: 3, facets, ...o });
  // A filtered search has facets of its own: they must not replace the chips.
  beforeEach(() => { found = (url) => json(answer(/&(in|who|mine)=/.test(url) ? { facets: { chats: [], people: [] } } : {})); });
  const last = () => searches.at(-1).url;
  async function searched(q = 'zet') {
    const s = await show();
    s.type(q);
    await s.pause();
    return s;
  }

  it('chats (network and title) then speakers, the operator as You; a 1:1 has its chat chip only', async () => {
    const s = await show();
    expect(s.bar().hidden).toBe(true);
    s.type('zet');
    expect(s.names()).toEqual([]);
    await s.pause();
    expect(s.names()).toEqual(['Zeta', 'Familia', 'Fulana', 'Mengano', 'You']);
    expect(s.chips()[1].find((k) => k.className.startsWith('net ')).className).toBe('net whatsapp');
    expect(s.on()).toEqual([]);
    expect(s.rows()).toEqual(['Zeta']);
  });

  it('a tap searches at once, the chips stay, the title rows go; another tap ends the filter', async () => {
    const s = await searched();
    s.bar().scrollLeft = 120;
    await s.tap('Familia');
    expect(last()).toBe(`/app/search?q=zet&limit=20&in=${encodeURIComponent(WA)}`);
    expect(s.on()).toEqual(['Familia']);
    expect(s.names()).toEqual(['Familia', 'Zeta', 'Fulana', 'Mengano', 'You']);   // the chosen one first, the row at its start
    expect(s.bar().scrollLeft).toBe(0);
    expect(s.rows()).toEqual([]);
    expect(s.hits()).toHaveLength(1);
    await s.tap('Familia');
    expect(last()).toBe('/app/search?q=zet&limit=20');
    expect(s.on()).toEqual([]);
    expect(s.rows()).toEqual(['Zeta']);
  });

  it('a chat and a speaker together; one of each at most; More keeps them', async () => {
    const s = await searched();
    await s.tap('Familia');
    await s.tap('Mengano');
    expect(last()).toBe(`/app/search?q=zet&limit=20&in=${encodeURIComponent(WA)}&who=Mengano`);
    expect(s.on()).toEqual(['Familia', 'Mengano']);
    s.v.el.find((e) => e.classList.contains('more')).dispatchEvent(new Event('click'));
    await flush();
    expect(last()).toBe(`/app/search?q=zet&limit=40&in=${encodeURIComponent(WA)}&who=Mengano`);
    await s.tap('You');
    expect(last()).toBe(`/app/search?q=zet&limit=20&in=${encodeURIComponent(WA)}&mine=1`);
    expect(s.on()).toEqual(['Familia', 'You']);
    await s.tap('Zeta');
    await s.tap('You');
    expect(last()).toBe('/app/search?q=zet&limit=20&in=signal%2Fz');
    expect(s.on()).toEqual(['Zeta']);
  });

  it('changing the text drops the filters; a space typed does not; clearing it leaves no chips', async () => {
    const s = await searched();
    await s.tap('Mengano');
    const n = searches.length;
    s.type('zet ');
    await s.pause();
    expect(searches).toHaveLength(n);
    expect(s.on()).toEqual(['Mengano']);
    s.type('zeta');
    expect(s.names()).toEqual([]);
    await s.pause();
    expect(last()).toBe('/app/search?q=zeta&limit=20');
    expect(s.on()).toEqual([]);
    s.type('');
    expect(s.bar().hidden).toBe(true);
    expect(s.rows()).toEqual(['Familia', 'Zeta']);
  });

  it('no message result, no chips; a node whose answer has no facets shows none', async () => {
    found = { status: 200, body: answer({ results: [], more: false, facets: { chats: [], people: [] } }) };
    const s = await searched();
    expect(s.bar().hidden).toBe(true);
    found = { status: 200, body: answer({ facets: undefined }) };
    s.type('zeta');
    await s.pause();
    expect(s.hits()).toHaveLength(1);
    expect(s.bar().hidden).toBe(true);
  });
});

describe('the node not answering: the messages the phone has', () => {
  const ONLY = 'Searched only what is saved on this phone.';
  const msg = (seq, id, text, o = {}) => ({ seq, id: `w${id}`, wid: id, from: 'Maria', name: 'Maria', text, ts: T - 1000 + seq, done: true, ...o });
  const door = (id) => `/app/chats/${encodeURIComponent(id)}/messages?since=0`;
  const two = [msg(1, 'a', 'la Canción del árbol'), msg(2, 'b', 'canción sin más', { from: 'operator', name: undefined }), msg(3, 'c', 'árbol en el trabajo', { kind: 'work' })];
  const COPIES = {
    '/app/chats': [{ id: 'app:wren.b', title: 'Familia', conversation: WA, surface: 'whatsapp' }, { id: 'app:egpt.a', title: 'Familia', conversation: WA, surface: 'whatsapp' }, { id: 'app:e.z', title: 'Zeta', conversation: 'signal/z', surface: 'signal' }],
    [door('app:wren.b')]: { seq: 3, messages: two },
    [door('app:egpt.a')]: { seq: 3, messages: two },   // a second door of the same conversation
    [door('app:e.z')]: { seq: 1, messages: [msg(1, 'z', 'un arbol viejo', { from: 'Juan', name: 'Juan', ts: T - 5000 })] },
  };
  beforeEach(() => {
    const at = (url) => (url.startsWith('http') ? url.slice('https://node.example'.length) : url);
    const match = async (k) => { const p = at(k.url ?? k); return p in COPIES ? json(COPIES[p]) : undefined; };
    vi.stubGlobal('caches', { match, keys: async () => ['egpt-ui-v1'], open: async () => ({ match, keys: async () => Object.keys(COPIES).map((p) => ({ url: `https://node.example${p}` })) }) });
  });
  const excerpts = (s) => s.hits().map((r) => r.find((k) => k.className === 'excerpt').text());
  const marked = (s) => s.hits().map((r) => r.all((e) => e.tagName === 'mark').map((m) => m.text()));
  async function searched(q) {
    const s = await show();
    s.type(q);
    await s.pause();
    return s;
  }

  it('refused: all the words, accents and case folded, newest first, marked, each line once, work lines left out, said so', async () => {
    found = () => { throw new TypeError('refused'); };
    const s = await searched('ARBOL');
    expect(excerpts(s)).toEqual(['la Canción del árbol', 'un arbol viejo']);
    expect(marked(s)).toEqual([['árbol'], ['arbol']]);
    expect(s.text()).toContain(ONLY);
    expect(s.text()).not.toContain('Search failed');
    s.type('"cancion del" arbol');
    await s.pause();
    expect(excerpts(s)).toEqual(['la Canción del árbol']);
    s.type('cancion arbolito');
    await s.pause();
    expect(s.hits()).toHaveLength(0);
    expect(s.text()).toContain('No message matches.');
  });

  it('the chips narrow those results by chat and by person', async () => {
    found = () => { throw new TypeError('refused'); };
    const s = await searched('arbol');
    expect(s.names()).toEqual(['Familia', 'Zeta', 'Maria', 'Juan']);
    await s.tap('Zeta');
    await s.pause(0);
    expect(excerpts(s)).toEqual(['un arbol viejo']);
    await s.tap('Zeta');
    await s.tap('Maria');
    await s.pause(0);
    expect(excerpts(s)).toEqual(['la Canción del árbol']);
  });

  it('a tap opens the chat that has it, at that message, with nothing sent', async () => {
    found = () => { throw new TypeError('refused'); };
    const s = await searched('viejo');
    fetch.mockClear();
    s.hits()[0].dispatchEvent(new Event('click'));
    await flush();
    expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Ae.z');
    expect(JSON.parse(session.get('egpt-goto:app:e.z'))).toMatchObject({ wid: 'z', who: 'Juan', text: 'un arbol viejo' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('no answer yet: the saved ones after 8 s, then the node\'s take over', async () => {
    let answer;
    found = () => new Promise((r) => { answer = r; });
    const s = await searched('arbol');
    await s.pause(7999);
    expect(s.hits()).toHaveLength(0);
    await s.pause(1);
    expect(s.hits()).toHaveLength(2);
    expect(s.text()).toContain(ONLY);
    answer(json({ results: [hit({ text: 'árbol del nodo', marks: [[0, 5]] })], more: false, partial: false, scanned: 1, total: 1 }));
    await flush();
    expect(excerpts(s)).toEqual(['árbol del nodo']);
    expect(s.text()).not.toContain(ONLY);
  });

  it('a gateway saying the node is not there (502) is no answer too', async () => {
    found = { status: 502, body: {} };
    const s = await searched('viejo');
    expect(excerpts(s)).toEqual(['un arbol viejo']);
    expect(s.text()).toContain(ONLY);
  });

  it('the node reads a query and marks a text with the same functions', async () => {
    const node = await import('../src/bridges/app-search.mjs'), page = await import('../src/bridges/app-ui/match.js');
    for (const name of ['fold', 'parseQuery', 'marksOf', 'MIN_CHARS']) expect(node[name], name).toBe(page[name]);
  });
});

describe('the excerpt', () => {
  it('a mark at its end is shown whole', async () => {
    const { excerpt } = await import('../src/bridges/app-ui/find.js');
    const text = `mira ${'x '.repeat(65)}mira y sigue`;
    const marks = [[0, 4], [135, 139]];
    const out = excerpt(text, marks, 136);
    expect(out.filter((x) => x instanceof El).map((m) => m.text())).toEqual(['mira', 'mira']);
    expect(out.at(-1)).toBe('…');
  });
});

describe('a chat opened from a result', () => {
  const VIEW = 500;
  const line = (seq, wid, text, ts = T + seq * 60_000) => ({ seq, id: `w${wid}`, wid, from: 'Maria', name: 'Maria', text, ts, edited: false, done: true });
  async function open(messages, goto) {
    if (goto) session.set('egpt-goto:app:egpt', JSON.stringify(goto));
    found = { status: 404, body: {} };
    const route = { '/app/chats': [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' }], '/app/chats/app%3Aegpt/messages?since=0': { seq: messages.length, messages }, '/app/node/work': [] };
    vi.stubGlobal('fetch', vi.fn(async (url) => (url in route ? json(route[url]) : json({ error: 'not found' }, 404))));
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    const scroller = v.el.find((e) => e.className === 'scroll chat-scroll');
    const list = v.el.find((e) => e.className === 'messages');
    const rows = () => list.kids.filter((k) => /^msg/.test(k.className));
    let top = 0;
    const total = () => rows().length * 100;
    Object.defineProperty(scroller, 'scrollHeight', { get: total });
    Object.defineProperty(scroller, 'clientHeight', { get: () => VIEW });
    Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (x) => { top = Math.max(0, Math.min(x, total() - VIEW)); } });
    const append = list.append.bind(list);
    list.append = (...k) => { append(...k); k.forEach((x) => { if (/^msg/.test(x.className ?? '')) layout.set(x, () => rows().indexOf(x) * 100 - top); }); };
    await flush();
    return { v, scroller, rows, card: () => v.el.find((e) => e.className === 'foundbox') };
  }
  const many = () => Array.from({ length: 20 }, (_, i) => line(i + 1, `id${i}`, `mensaje ${i}`));
  const goto = (o) => ({ wid: 'id3', ts: T, who: 'Maria', mine: false, text: 'mensaje 3', marks: [[0, 7]], trunc: false, ...o });

  it('a message the list holds: the list is brought to it (about a third down the view) and it is marked; the key is used once', async () => {
    const { scroller, rows, card } = await open(many(), goto());
    expect(scroller.scrollTop).toBe(300 - VIEW / 3);
    expect(rows()[3].classList.contains('found')).toBe(true);
    expect(card().hidden).toBe(true);
    expect(session.has('egpt-goto:app:egpt')).toBe(false);
  });

  it('with no id, by its time and text', async () => {
    const msgs = many().map(({ wid, ...m }) => m);
    const { scroller, rows } = await open(msgs, goto({ wid: null, ts: msgs[5].ts, text: 'mensaje 5' }));
    expect(scroller.scrollTop).toBe(500 - VIEW / 3);
    expect(rows()[5].classList.contains('found')).toBe(true);
  });

  it('with no id (a being\'s line), the same text on the same side nearest in time: the chat dates it when it began, the transcript when it ended', async () => {
    const day = 86_400_000, msgs = many().map(({ wid, ...m }) => m);
    Object.assign(msgs[1], { from: 'e', text: 'listo', ts: T - 3 * day });
    Object.assign(msgs[4], { from: 'operator', text: 'listo', ts: T });
    Object.assign(msgs[6], { from: 'e', text: 'listo', ts: T - 40 * 60_000 });
    const { rows, card } = await open(msgs, goto({ wid: null, who: 'E', ts: T, text: 'listo' }));
    expect(rows().map((r) => r.classList.contains('found')).indexOf(true)).toBe(6);
    expect(card().hidden).toBe(true);
  });

  it('a long message is found by the piece the result carries, wherever it was cut', async () => {
    const msgs = many().map(({ wid, ...m }) => m);
    msgs[2].text = `${'antes '.repeat(80)}la palabra buscada y lo que sigue hasta el final del mensaje`;
    const { rows } = await open(msgs, goto({ wid: null, ts: msgs[2].ts, text: 'la palabra buscada y lo que sigue hasta el final del mensaje', trunc: true }));
    expect(rows()[2].classList.contains('found')).toBe(true);
  });

  it('a message older than the list: the chat opens at its end and the result is shown in full, marked, over the list; Close hides it', async () => {
    const { scroller, card } = await open(many(), goto({ wid: 'old1', text: 'un mensaje viejo con la palabra', marks: [[24, 31]] }));
    expect(scroller.scrollTop).toBe(20 * 100 - VIEW);
    expect(card().hidden).toBe(false);
    expect(card().text()).toContain('Not found in this chat’s history');
    expect(card().text()).toContain('un mensaje viejo con la palabra');
    expect(card().all((e) => e.tagName === 'mark').map((m) => m.text())).toEqual(['palabra']);
    card().find((e) => e.tagName === 'button').dispatchEvent(new Event('click'));
    expect(card().hidden).toBe(true);
  });

  it('opened as ever, with no result: at its end, no card', async () => {
    const { scroller, card } = await open(many());
    expect(scroller.scrollTop).toBe(20 * 100 - VIEW);
    expect(card().hidden).toBe(true);
  });
});

describe('the search stays', () => {
  const box = (s) => s.v.el.find((e) => e.tagName === 'input');

  it('leaving the list and coming back shows the same text, results and chip, taking no focus; clearing the box forgets it', async () => {
    found = (url) => json({ results: [hit()], more: false, partial: false, scanned: 1, total: 1, ...(url.includes('&in=') ? {} : { facets: { chats: [{ conversation: WA, title: 'Familia', surface: 'whatsapp' }], people: [] } }) });
    let s = await show();
    s.type('pagina');
    await s.pause();
    await s.tap('Familia');
    s.v.dispose();
    const focus = vi.spyOn(El.prototype, 'focus');
    s = await show();
    expect(box(s).value).toBe('pagina');
    await s.pause();
    expect(searches.at(-1).url).toBe(`/app/search?q=pagina&limit=20&in=${encodeURIComponent(WA)}`);
    expect(s.hits()).toHaveLength(1);
    expect(s.on()).toEqual(['Familia']);
    expect(focus).not.toHaveBeenCalled();
    s.type('');
    s.v.dispose();
    s = await show();
    expect(box(s).value).toBe('');
    expect(s.hits()).toHaveLength(0);
  });

  it('while searching, a redraw that shows nothing new leaves the rows alone; one that does redraws them', async () => {
    const s = await show();
    s.type('familia');
    await s.pause();
    const before = s.v.el.all((e) => e.classList.contains('row'));
    window.dispatchEvent(new Event('egpt-beings'));
    window.dispatchEvent(new Event('online'));
    await flush();
    const after = s.v.el.all((e) => e.classList.contains('row'));
    expect(after).toHaveLength(before.length);
    after.forEach((r, i) => expect(r).toBe(before[i]));
    window.dispatchEvent(new Event('egpt-count'));
    expect(s.v.el.all((e) => e.classList.contains('row'))[0]).not.toBe(before[0]);
  });

  it('results found on the phone alone are asked of the node again when it is back', async () => {
    let up = false;
    found = () => { if (!up) throw new TypeError('down'); return json({ results: [hit()], more: false, partial: false, scanned: 1, total: 1 }); };
    const s = await show();
    s.type('pagina');
    await s.pause();
    expect(s.text()).toContain('Searched only what is saved on this phone.');
    up = true;
    window.dispatchEvent(new Event('egpt-back'));
    await flush();
    expect(searches).toHaveLength(2);
    expect(s.hits()).toHaveLength(1);
    expect(s.text()).not.toContain('Searched only');
    window.dispatchEvent(new Event('egpt-back'));
    await flush();
    expect(searches).toHaveLength(2);
    s.v.dispose();
  });
});

describe('the excerpt of a message with markdown', () => {
  const show = async (text, ...words) => {
    const { excerpt } = await import('../src/bridges/app-ui/find.js');
    const { marksOf } = await import('../src/bridges/app-ui/match.js');
    const out = excerpt(text, marksOf(text, words));
    return [out.map((x) => (typeof x === 'string' ? x : x.text())).join(''), out.filter((x) => typeof x !== 'string').map((x) => x.text())];
  };

  it('is shown without the markup, the highlights on the same words', async () => {
    expect(await show('**In New chat:** pick a _being_', 'new', 'being')).toEqual(['In New chat: pick a being', ['New', 'being']]);
    expect(await show('## Plan\n- ~~old~~ *new* `a*b*c` > x', 'plan', 'new', 'a*b')).toEqual(['Plan new'.replace('new', 'old new a*b*c > x'), ['Plan', 'new', 'a*b']]);
    expect(await show('see [the map](https://example.com/a_b_c) today', 'map', 'today')).toEqual(['see the map today', ['map', 'today']]);
  });

  it('leaves what is not markup: snake_case, a bare address, and a link whose address holds the match', async () => {
    expect(await show('run my_file_name 2 * 3 * 4', 'file')).toEqual(['run my_file_name 2 * 3 * 4', ['file']]);
    expect(await show('at https://example.com/_x_/**y**', 'example')).toEqual(['at https://example.com/_x_/**y**', ['example']]);
    expect(await show('[here](https://example.com/q)', 'example')).toEqual(['[here](https://example.com/q)', ['example']]);
  });
});
