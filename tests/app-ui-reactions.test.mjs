// app-ui-reactions.test.mjs — a message's reactions in the web UI's chat (src/bridges/app-ui/chat.js), on a small fake DOM:
// chips at the bubble's corner, each its emoji titled by who placed it, redrawn as each edit over SSE changes them, gone when
// taken off. Never markup.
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

async function open(messages) {
  routes['/app/chats'] = [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' }];
  routes['/app/chats/app%3Aegpt/messages?since=0'] = { seq: Math.max(0, ...messages.map((m) => m.seq)), messages };
  routes['/app/node/work'] = [];
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:egpt');
  await flush();
  const rows = () => v.el.find((e) => e.className === 'messages').kids.filter((k) => k.classList?.contains('msg'));
  const chips = (row) => row.all((e) => e.className === 'reaction').map((e) => [e.text(), e.title]);
  return { v, rows, chips, push: (m) => streams.at(-1).onmessage({ data: JSON.stringify(m) }) };
}

describe('a message\'s reactions in the chat', () => {
  it('chips at the bubble\'s corner, titled by who placed them; none without reactions', async () => {
    const { v, rows, chips } = await open([line(1, 'operator', 'hola', { reactions: [{ emoji: '🤔', by: 'e' }] }), line(2, 'e', 'respuesta')]);
    const [mine, theirs] = rows();
    expect(chips(mine)).toEqual([['🤔', 'e']]);
    expect(mine.classList.contains('reacted')).toBe(true);
    expect(mine.find((e) => e.className === 'bubble').find((e) => e.className === 'reactions')).toBeTruthy();
    expect(chips(theirs)).toEqual([]);
    expect(theirs.classList.contains('reacted')).toBe(false);
    expect(v.el.all((e) => e.innerHTML !== '' && e.className !== 'md' && !e.className.startsWith('net '))).toEqual([]);
    v.dispose();
  });

  it('the train over SSE: each edit redraws the chip in place; taken off, none is left', async () => {
    const { v, rows, chips, push } = await open([line(1, 'operator', 'hola')]);
    expect(chips(rows()[0])).toEqual([]);
    push(line(2, 'operator', 'hola', { id: '1', reactions: [{ emoji: '👾', by: 'e' }] }));
    expect(chips(rows()[0])).toEqual([['👾', 'e']]);
    push(line(3, 'operator', 'hola', { id: '1', reactions: [{ emoji: '🤔', by: 'e' }] }));
    expect(chips(rows()[0])).toEqual([['🤔', 'e']]);
    push(line(4, 'operator', 'hola', { id: '1', reactions: [] }));
    expect(rows()).toHaveLength(1);
    expect(chips(rows()[0])).toEqual([]);
    expect(rows()[0].classList.contains('reacted')).toBe(false);
    expect(rows()[0].find((e) => e.className === 'md').innerHTML).toContain('hola');
    v.dispose();
  });
});
