// app-ui-chat-tabs.test.mjs — the chat view's Chat · Media · Links tabs (chat-tabs.js) on a small fake DOM: Media is read from
// /media when its tab is shown (images as a grid that opens the viewer, other files as rows), Links from /links (host, url,
// opened outside); a full page offers Load more with before=; the chat's own panes hide under another tab.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, clientWidth: 0 });
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); this.parentNode = null; }
  focus() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { if (this.tagName === 'svg') return `[${this['data-icon']}]`; return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
  get textContent() { return this.text(); }
  set textContent(v) { this.kids = [String(v)]; }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; if (url.startsWith('/app/chats/')) streams.push(this); }   // the chat's own; its work's: app-ui-work
  close() {}
}


const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const MEDIA = [
  { name: '20261203-100000-ana-image-m3.jpg', type: 'image', mime: 'image/jpeg', ts: 3000, msg_id: 'm3', url: '/app/files/Fimg' },
  { name: '20261202-100000-ana-audio-m2.ogg', type: 'audio', mime: 'audio/ogg', ts: 2000, msg_id: 'm2', url: '/app/files/Faud' },
];
const LINKS = [{ url: 'https://example.com/a?b=1', ts: 5000, msg_id: 'm5', from: 'e' }];
let win, loc, calls, downloads;
const node = vi.fn(async (url) => {
  calls.push(url);
  if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
  if (url.startsWith('/app/chats/app%3Aegpt/messages')) return json({ seq: 0, messages: [] });
  if (url.startsWith('/app/chats/app%3Aegpt/media')) return json(url.includes('before=') ? [] : MEDIA);
  if (url.startsWith('/app/chats/app%3Aegpt/links')) return json(LINKS);
  if (url === '/app/node/work') return json([]);
  return json({ error: 'not found' }, 404);
});
beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  calls = []; downloads = [];
  const ids = { error: new El('div'), disconnected: new El('button'), view: new El('main') };
  win = Object.assign(new EventTarget(), { egptNative: { download: (...a) => downloads.push(a), renewSession: () => {} } });
  loc = { hash: '#/chat/app%3Aegpt', href: 'https://node.test/app/ui/#/chat/app%3Aegpt', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('history', { pushState() {}, back() {} });
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', class { close() {} });
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const click = (el) => { const e = new Event('click', { cancelable: true }); el.dispatchEvent(e); return e; };
async function open() {
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:egpt');
  await flush();
  const tab = (text) => v.el.find((e) => e.tagName === 'button' && e.kids.includes(text) && e.parentNode?.className === 'chat-tabs');
  return { v, tab };
}

describe('chat tabs', () => {
  it('Chat · Media · Links under the header; nothing is asked of the node until a tab is shown', async () => {
    const { v, tab } = await open();
    expect(v.el.find((e) => e.className === 'chat-tabs').kids.map((b) => b.text())).toEqual(['Chat', 'Media', 'Links']);
    expect(calls.some((c) => /\/(media|links)/.test(c))).toBe(false);
    click(tab('Media'));
    expect(v.el.data_tab ?? v.el['data-tab']).toBe('media');
    click(tab('Chat'));
    expect(v.el['data-tab']).toBe('chat');
  });

  it('Media: an image is a cell of the grid that opens the viewer; another file is a row the app downloads', async () => {
    const { v, tab } = await open();
    click(tab('Media'));
    await flush();
    expect(calls).toContain('/app/chats/app%3Aegpt/media?limit=60');
    const cell = v.el.find((e) => e.className === 'mediacell');
    expect(cell.find((e) => e.tagName === 'img')).toMatchObject({ src: '/app/files/Fimg' });
    const row = v.el.find((e) => e.className === 'filecard mediarow');
    expect(row.text()).toContain('20261202-100000-ana-audio-m2.ogg');
    click(row);
    expect(downloads).toEqual([['Faud', '20261202-100000-ana-audio-m2.ogg', 'audio/ogg']]);
    click(cell);
    expect(v.el.find((e) => e.className === 'viewer')).toBeTruthy();
  });

  it('Links: host, url and date; a tap opens it outside; a page short of the limit offers no Load more', async () => {
    const { v, tab } = await open();
    click(tab('Links'));
    await flush();
    const row = v.el.find((e) => e.className === 'filecard linkrow');
    expect(row).toMatchObject({ href: 'https://example.com/a?b=1', target: '_blank', rel: 'noopener noreferrer' });
    expect(row.find((e) => e.className === 'fname').text()).toBe('example.com');
    expect(row.find((e) => e.className === 'sub linkurl').text()).toBe('https://example.com/a?b=1');
    expect(v.el.find((e) => e.tagName === 'button' && e.text() === 'Load more').hidden).toBe(true);
  });
});
