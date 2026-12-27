// app-ui-chat-tabs.test.mjs — the chat view's header dropdown (chat.js) and its Media and Links panes (chat-tabs.js) on a small
// fake DOM: the name opens the rows that apply; a pane is a history entry, Back returns to the messages; Media is read from
// /media when its pane is shown (images as a grid that opens the viewer, other files as rows), Links from /links (host, url,
// opened outside); a full page offers Load more with before=; the chat's own panes hide under it.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { chatName, choose, dropdown, menuRows } from './app-ui-menu.helper.mjs';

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
  { name: '20261203-100000-ana-image-m3.jpg', type: 'image', mime: 'image/jpeg', ts: 3000, msg_id: 'm3', url: '/app/files/Fimg', thumb_url: '/app/files/Fimg', from: 'Ana', caption: 'the bridge' },
  { name: '20261202-100000-ana-audio-m2.ogg', type: 'audio', mime: 'audio/ogg', ts: 2000, msg_id: 'm2', url: '/app/files/Faud', from: 'Ana' },
  { name: '20261201-100000-ana-document-m1.pdf', type: 'document', mime: 'application/pdf', ts: 1500, msg_id: 'm1', url: '/app/files/Fpdf', size: 2048, caption: 'the contract' },
  { name: 'budget.xlsx', type: 'document', mime: 'application/octet-stream', ts: 1000, url: '/app/files/Fxls' },
];
const LINKS = [{ url: 'https://example.com/a?b=1', ts: 5000, msg_id: 'm5', from: 'e' }];
let win, loc, calls, downloads, hist, pushes, replaces;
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
  pushes = 0; replaces = 0;
  hist = { state: null, pushState(s) { pushes++; this.state = s; }, replaceState(s) { replaces++; this.state = s; }, back() { this.state = null; win.dispatchEvent(new Event('popstate')); } };
  vi.stubGlobal('history', hist);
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
  const tab = (name) => choose(v, { Media: 'image', Links: 'external-link', Messages: 'message-square' }[name]);
  return { v, tab };
}
const shownPane = (v) => v.el['data-tab'] ?? 'chat';
const sub = (v) => v.el.find((e) => e.className === 'chatlines').kids[1];
const icons = (v) => menuRows(v).map((b) => b.find((e) => e.tagName === 'svg')['data-icon']);

describe('Android\'s Back on a chat', () => {
  it('closes the dropdown, then returns from a pane to the messages (no popstate needed), then is the app\'s', async () => {
    const { v, tab } = await open();
    tab('Media');
    click(chatName(v));
    expect([v.back(), dropdown(v).hidden, shownPane(v)]).toEqual([true, true, 'media']);
    const popped = vi.spyOn(history, 'back').mockImplementation(() => {});
    expect([v.back(), shownPane(v), popped.mock.calls.length]).toEqual([true, 'chat', 1]);
    expect(v.back()).toBe(false);
    v.dispose();
  });
});

describe('the header\'s name and its dropdown', () => {
  it('one row: back, the name (avatar, network, title, chevron) as one button, the live dot; no tabs, nothing asked of the node', async () => {
    const { v } = await open();
    const [bar] = v.el.kids;
    expect(bar.find((e) => e.tagName === 'h1').kids.map((k) => k.className)).toEqual(['chatname', 'live']);
    expect(chatName(v)).toMatchObject({ 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-label': 'E: chat options' });
    expect(chatName(v).text()).toContain('E[chevron-down]');
    expect(v.el.find((e) => e.className === 'chat-tabs' || e.className === 'btn badge')).toBeNull();
    expect(calls.some((c) => /\/(media|links)/.test(c))).toBe(false);
  });

  it('a tap opens it (only what applies: no Call in a browser, no work), another closes it; Escape too', async () => {
    const { v } = await open();
    click(chatName(v));
    expect([dropdown(v).hidden, chatName(v)['aria-expanded']]).toEqual([false, 'true']);
    expect(dropdown(v).kids.map((b) => b.text())).toEqual(['[image]Media', '[external-link]Links', '[folder]Folder']);
    click(chatName(v));
    expect([dropdown(v).hidden, chatName(v)['aria-expanded']]).toEqual([true, 'false']);
    click(chatName(v));
    const esc = new Event('keydown'); esc.key = 'Escape'; dropdown(v).dispatchEvent(esc);
    expect([dropdown(v).hidden, chatName(v)['aria-expanded']]).toEqual([true, 'false']);
  });

  it('a redraw of the header leaves the open dropdown and its rows as they were', async () => {
    const { v } = await open();
    click(chatName(v));
    const rows = [...dropdown(v).kids];
    win.dispatchEvent(new Event('egpt-back'));
    await flush();
    expect(dropdown(v).hidden).toBe(false);
    expect(dropdown(v).kids.every((b, i) => b === rows[i])).toBe(true);
  });

  it('Media opens in place as a history entry; the header says which; the other pane replaces it; Back returns to the messages at their place', async () => {
    const { v, tab } = await open();
    const scroller = v.el.find((e) => e.className === 'scroll chat-scroll');
    Object.assign(scroller, { scrollHeight: 1000, clientHeight: 300, scrollTop: 120 });
    scroller.dispatchEvent(new Event('scroll'));
    tab('Media');
    expect([shownPane(v), sub(v).text(), sub(v).hidden]).toEqual(['media', 'Media', false]);
    expect(chatName(v)['aria-label']).toBe('E: chat options, Media');
    expect(icons(v)).toEqual(['message-square', 'external-link', 'folder']);
    scroller.scrollTop = 0;   // a hidden box reads 0
    tab('Links');
    expect([shownPane(v), icons(v)]).toEqual(['links', ['image', 'message-square', 'folder']]);
    expect([pushes, replaces]).toEqual([1, 1]);
    const arrow = v.el.find((e) => e.className === 'icon back');
    expect(click(arrow).defaultPrevented).toBe(true);
    expect([shownPane(v), sub(v).hidden, scroller.scrollTop]).toEqual(['chat', true, 120]);
    expect(click(arrow).defaultPrevented).toBe(false);   // from the messages: to the Chats list
  });

  it('Messages in the dropdown is Back; the app\'s own Back (popstate) too', async () => {
    const { v, tab } = await open();
    tab('Media');
    tab('Messages');
    expect(shownPane(v)).toBe('chat');
    tab('Links');
    hist.back();
    expect(shownPane(v)).toBe('chat');
  });

  it('a chat built again on a pane\'s entry (back from the folder) shows that pane', async () => {
    hist.state = { pane: 'links', chat: 'app:egpt' };
    const { v } = await open();
    expect(shownPane(v)).toBe('links');
    v.dispose();
  });

  it('Media: an image is a cell of the grid (thumbnail only, caption on hold) that opens the viewer', async () => {
    const { v, tab } = await open();
    tab('Media');
    await flush();
    expect(calls).toContain('/app/chats/app%3Aegpt/media?limit=60');
    const cell = v.el.find((e) => e.className === 'mediacell');
    expect(cell.find((e) => e.tagName === 'img')).toMatchObject({ src: '/app/files/Fimg' });
    expect(cell.text()).toBe('');
    expect(cell.title).toBe('Ana — the bridge');
    click(cell);
    const viewer = v.el.find((e) => e.className === 'viewer');
    expect(viewer).toBeTruthy();
    expect(viewer.find((e) => e.tagName === 'h1').text()).toBe('Ana — the bridge');
  });

  it('Media gallery: the grid\'s images and videos in order (audio and documents skipped), pages loaded when the end is reached', async () => {
    const page = (n, k) => Array.from({ length: n }, (_, j) => ({ name: `real-${k}-${j}.jpg`, type: 'image', mime: 'image/jpeg', ts: 900 - k * 100 - j, url: `/app/files/P${k}${j}`, thumb_url: `/app/files/P${k}${j}` }));
    const first = [MEDIA[0], MEDIA[1], { name: 'real-v.mp4', type: 'video', mime: 'video/mp4', ts: 2500, url: '/app/files/Fvid' }, ...page(57, 0)];
    const orig = node.getMockImplementation();
    onTestFinished(() => node.mockImplementation(orig));
    node.mockImplementation(async (url) => {
      calls.push(url);
      if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
      if (url.startsWith('/app/chats/app%3Aegpt/messages')) return json({ seq: 0, messages: [] });
      if (url.startsWith('/app/chats/app%3Aegpt/media')) return json(url.includes('before=') ? [MEDIA[2], ...page(1, 1)] : first);
      return json([]);
    });
    const { v, tab } = await open();
    tab('Media');
    await flush();
    click(v.el.all((e) => e.className === 'mediacell')[0]);
    const w = () => v.el.find((e) => e.className === 'viewer');
    const count = () => w().find((e) => e.className === 'count').text();
    const key = (k) => { const e = new Event('keydown'); e.key = k; win.dispatchEvent(e); };
    expect(count()).toBe('1 / 59');
    key('ArrowRight');
    expect(w().find((e) => e.tagName === 'h1').text()).toBe('real-v.mp4');
    expect(w().find((e) => e.tagName === 'video').src).toBe('/app/files/Fvid');
    key('ArrowRight');
    expect(w().find((e) => e.tagName === 'img').src).toBe('/app/files/P00');
    for (let i = 0; i < 55; i++) key('ArrowRight');
    await flush();
    expect(calls.filter((c) => c.includes('before='))).toHaveLength(1);
    expect(count()).toBe('58 / 60');
    key('ArrowRight');
    key('ArrowRight');
    expect(count()).toBe('60 / 60');
    expect(w().find((e) => e.tagName === 'img').src).toBe('/app/files/P10');
    key('ArrowRight');
    expect(count()).toBe('60 / 60');
  });

  it('Media: a voice note plays inline; a document is a row of icon, type, size; auto names give way to caption, sender, type; real names stay', async () => {
    const { v, tab } = await open();
    tab('Media');
    await flush();
    const rows = v.el.all((e) => /\bmediarow\b/.test(e.className));
    const [voice, pdf, xls] = rows;
    expect(voice.find((e) => e.tagName === 'audio')).toMatchObject({ src: '/app/files/Faud', controls: '' });
    expect(voice.find((e) => e.className === 'fname').text()).toBe('Ana');
    expect(pdf.find((e) => e.className === 'fname').text()).toBe('the contract');
    expect(pdf.find((e) => e.className === 'sub').text()).toContain('PDF · 2.0 KB');
    expect(pdf).toMatchObject({ href: '/app/files/Fpdf', download: '20261201-100000-ana-document-m1.pdf' });
    click(pdf);
    expect(downloads).toEqual([['Fpdf', '20261201-100000-ana-document-m1.pdf', 'application/pdf']]);
    expect(xls.find((e) => e.className === 'fname').text()).toBe('budget.xlsx');
    expect(xls.find((e) => e.className === 'sub').text()).toContain('Document');
  });

  it('Media: with no app, a PDF opens inline in a new tab', async () => {
    delete win.egptNative;
    const { v, tab } = await open();
    tab('Media');
    await flush();
    const pdf = v.el.find((e) => e.href === '/app/files/Fpdf?view=1');
    expect(pdf).toMatchObject({ target: '_blank' });
  });

  it('the viewer is not hidden by the Media pane (css)', async () => {
    const css = await (await import('node:fs/promises')).readFile(new URL('../src/bridges/app-ui/app.css', import.meta.url), 'utf8');
    expect(css).toMatch(/data-tab="media"\] > :not\(\.bar\):not\(\.tabpane\):not\(\.viewer\)/);
  });

  it('Links: host, url and date; a tap opens it outside; a page short of the limit offers no Load more', async () => {
    const { v, tab } = await open();
    tab('Links');
    await flush();
    const row = v.el.find((e) => e.className === 'filecard linkrow');
    expect(row).toMatchObject({ href: 'https://example.com/a?b=1', target: '_blank', rel: 'noopener noreferrer' });
    expect(row.find((e) => e.className === 'fname').text()).toBe('example.com');
    expect(row.find((e) => e.className === 'sub linkurl').text()).toBe('https://example.com/a?b=1');
    expect(v.el.find((e) => e.tagName === 'button' && e.text() === 'Load more').hidden).toBe(true);
  });
});
