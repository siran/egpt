// app-ui-reader.test.mjs — the web UI's reader (src/bridges/app-ui/reader.js) on a small fake DOM: a chat's markdown,
// text and HTML files open in the app (#/view/<chat>/<file>) instead of going to Android; markdown as a document, text
// as text, HTML in a frame with nothing allowed; over 2 MB not previewed; after a reload the file is looked up.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderMarkdown } from '../src/bridges/app-ui/markdown.js';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    const set = (s) => { this.className = [...s].join(' '); };
    this.classList = {
      add: (c) => { const s = cls(); s.add(c); set(s); },
      remove: (c) => { const s = cls(); s.delete(c); set(s); },
      toggle: (c, on) => { const s = cls(); const v = on ?? !s.has(c); if (v) s.add(c); else s.delete(c); set(s); return v; },
      contains: (c) => cls().has(c),
    };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = k; }
  remove() {}
  focus() {}
  find(p) {
    for (const k of this.kids) {
      if (!(k instanceof El)) continue;
      if (p(k)) return k;
      const f = k.find(p);
      if (f) return f;
    }
    return null;
  }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
  get textContent() { return this.text(); }
  set textContent(v) { this.kids = [String(v)]; }
}
class FakeEventSource {
  static CLOSED = 2;
  constructor(url) { this.url = url; }
  close() {}
}

const MD = '# Título\n\nUna línea\nque sigue — ñ.\n\n| a | b |\n|---|--:|\n| <script>alert(1)</script> | 2 |';
const enc = (s) => new TextEncoder().encode(s);
const FILES = {
  md: { id: 'Fmd', name: 'notas.md', mime: 'application/octet-stream', bytes: enc(`﻿${MD}`) },
  txt: { id: 'Ftxt', name: 'run.log', mime: 'text/plain', bytes: enc('a <b>\tc\n') },
  html: { id: 'Fhtml', name: 'informe.html', mime: 'text/html', bytes: enc('<script>alert(1)</script>') },
  pdf: { id: 'Fpdf', name: 'x.pdf', mime: 'application/pdf', bytes: enc('%PDF') },
  big: { id: 'Fbig', name: 'big.txt', mime: 'text/plain', bytes: new Uint8Array(2 * 1024 * 1024 + 1).fill(97) },
};
const meta = (f) => ({ id: f.id, name: f.name, size: f.bytes.length, mime: f.mime });
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let doc, win, loc, downloads, sizeOf;
const node = vi.fn(async (url) => {
  const file = /^\/app\/files\/([^?]+)$/.exec(url);
  if (file) {
    const f = Object.values(FILES).find((x) => x.id === decodeURIComponent(file[1]));
    return f ? new Response(f.bytes, { headers: { 'Content-Type': f.mime, 'Content-Length': String(sizeOf?.(f) ?? f.bytes.length) } }) : json({ error: 'no such file' }, 404);
  }
  if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
  if (url.startsWith('/app/chats/app%3Aegpt/messages')) {
    return json({ seq: 5, messages: Object.values(FILES).map((f, i) => ({ seq: i + 1, id: `m${i}`, from: 'e', text: '', ts: 1, edited: false, done: true, file: meta(f) })) });
  }
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  downloads = [];
  sizeOf = null;
  const ids = { error: new El('div'), disconnected: new El('button'), view: new El('main') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), getElementById: (id) => ids[id] });
  win = Object.assign(new EventTarget(), { egptNative: { download: (...a) => downloads.push(a), renewSession: () => {} } });
  loc = { hash: '', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  expect(loc.reload).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const fetched = () => node.mock.calls.map(([u]) => u);
const titleOf = (v) => v.el.find((e) => e.tagName === 'h1').text();
const button = (v, text) => v.el.find((e) => (e.tagName === 'a' || e.tagName === 'button') && e.kids.includes(text) && !e.hidden);
async function openReader(f, { tapped = true } = {}) {
  const reader = await import('../src/bridges/app-ui/reader.js');
  if (tapped) reader.remember(meta(f));
  const v = reader.readerView('app:egpt', f.id);
  await flush();
  return v;
}

describe('which files the reader takes', () => {
  it('markdown, text and HTML by extension, else by type; anything else is not read', async () => {
    const { readable } = await import('../src/bridges/app-ui/reader.js');
    const kinds = Object.fromEntries([
      ['a.md', ''], ['a.MARKDOWN', ''], ['a', 'text/markdown'], ['a.html', 'application/octet-stream'], ['a.htm', ''], ['a', 'text/html; charset=utf-8'],
      ['a.txt', ''], ['a.log', ''], ['a.csv', 'text/csv'], ['a.json', 'application/json'], ['a.yaml', ''], ['a.yml', ''], ['a.py', 'text/x-python'], ['a', 'application/x-yaml'],
      ['a.pdf', 'application/pdf'], ['a.zip', ''], ['a.constructor', ''], ['a', ''],
    ].map(([name, mime]) => [`${name} ${mime}`, readable({ name, mime })]));
    expect(kinds).toEqual({
      'a.md ': 'md', 'a.MARKDOWN ': 'md', 'a text/markdown': 'md', 'a.html application/octet-stream': 'html', 'a.htm ': 'html', 'a text/html; charset=utf-8': 'html',
      'a.txt ': 'text', 'a.log ': 'text', 'a.csv text/csv': 'text', 'a.json application/json': 'text', 'a.yaml ': 'text', 'a.yml ': 'text', 'a.py text/x-python': 'text', 'a application/x-yaml': 'text',
      'a.pdf application/pdf': null, 'a.zip ': null, 'a.constructor ': null, 'a ': null,
    });
  });

  it('in a chat: a markdown, text or HTML card links to the reader and remembers its file; any other still goes to the app', async () => {
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    const card = (name) => v.el.find((e) => e.className === 'filecard' && e.find((k) => k.className === 'fname' && k.kids.includes(name)));
    for (const f of [FILES.md, FILES.txt, FILES.html]) {
      expect(card(f.name).href).toBe(`#/view/app%3Aegpt/${f.id}`);
      expect(card(f.name).download).toBeUndefined();
    }
    card(FILES.md.name).dispatchEvent(new Event('click', { cancelable: true }));
    const pdf = card(FILES.pdf.name);
    expect(pdf).toMatchObject({ href: '/app/files/Fpdf', download: 'x.pdf' });
    const tap = new Event('click', { cancelable: true });
    pdf.dispatchEvent(tap);
    expect(tap.defaultPrevented).toBe(true);
    expect(downloads).toEqual([['Fpdf', 'x.pdf', 'application/pdf']]);
    v.dispose();
    node.mockClear();
    const { readerView } = await import('../src/bridges/app-ui/reader.js');
    const r = readerView('app:egpt', FILES.md.id);
    expect(titleOf(r)).toBe('notas.md');
    await flush();
    expect(fetched()).toEqual(['/app/files/Fmd']);
  });
});

describe('the reader', () => {
  it('markdown: a document from the file\'s UTF-8 (its BOM dropped), escaped; the name as title, back to the chat, Download through the app', async () => {
    const v = await openReader(FILES.md);
    expect(fetched()).toEqual(['/app/files/Fmd']);
    const article = v.el.find((e) => e.tagName === 'article');
    expect(article.className).toBe('md doc');
    expect(article.innerHTML).toBe(renderMarkdown(MD, { doc: true }));
    expect(article.innerHTML).toContain('<h1>Título</h1><p>Una línea que sigue — ñ.</p><table>');
    expect(article.innerHTML).toContain('&lt;script&gt;');
    expect(article.innerHTML).not.toContain('<script');
    expect(titleOf(v)).toBe('notas.md');
    expect(v.el.find((e) => e.className === 'icon back').href).toBe('#/chat/app%3Aegpt');
    const tap = new Event('click', { cancelable: true });
    button(v, 'Download').dispatchEvent(tap);
    expect(tap.defaultPrevented).toBe(true);
    expect(downloads).toEqual([['Fmd', 'notas.md', 'application/octet-stream']]);
    expect(button(v, 'No wrap')).toBeNull();
  });

  it('text: a <pre> of the text itself (never markup), wrapped until No wrap', async () => {
    const v = await openReader(FILES.txt);
    const pre = v.el.find((e) => e.tagName === 'pre');
    expect(pre.kids).toEqual(['a <b>\tc\n']);
    expect(pre.innerHTML).toBe('');
    expect(pre.className).toBe('plain');
    button(v, 'No wrap').dispatchEvent(new Event('click'));
    expect(pre.classList.contains('nowrap')).toBe(true);
    button(v, 'Wrap').dispatchEvent(new Event('click'));
    expect(pre.classList.contains('nowrap')).toBe(false);
  });

  it('HTML: a frame on ?view=1 sandboxed with nothing allowed; the page does not read the bytes itself', async () => {
    const v = await openReader(FILES.html);
    expect(fetched()).toEqual([]);
    const frame = v.el.find((e) => e.tagName === 'iframe');
    expect(frame).toMatchObject({ sandbox: '', src: '/app/files/Fhtml?view=1', referrerpolicy: 'no-referrer' });
    expect(frame.srcdoc).toBeUndefined();
    expect(v.el.find((e) => e.classList.contains('reader')).classList.contains('framed')).toBe(true);
  });

  it('over 2 MB: not fetched, too large to preview, Download; a node that sends more than the chat said is cut off too', async () => {
    const v = await openReader(FILES.big);
    expect(fetched()).toEqual([]);
    expect(v.el.find((e) => e.className === 'empty').text()).toMatch(/^Too large to preview \(2\.0 MB; up to 2\.0 MB\)/);
    expect(button(v, 'Download')).toBeTruthy();
    sizeOf = () => 3 * 1024 * 1024;
    const w = await openReader(FILES.txt);
    expect(fetched()).toEqual(['/app/files/Ftxt']);
    expect(w.el.find((e) => e.tagName === 'pre')).toBeNull();
    expect(w.el.find((e) => e.className === 'empty').text()).toMatch(/^Too large to preview \(3\.0 MB;/);
  });

  it('after a reload: the file looked up in the chat\'s messages; one not in the chat says so; one it does not read offers Download', async () => {
    const v = await openReader(FILES.md, { tapped: false });
    expect(fetched()).toEqual(['/app/chats/app%3Aegpt/messages?since=0', '/app/files/Fmd']);
    expect(titleOf(v)).toBe('notas.md');
    expect(v.el.find((e) => e.tagName === 'article')).toBeTruthy();
    const gone = await openReader({ id: 'nope', name: '', bytes: [] }, { tapped: false });
    expect(gone.el.find((e) => e.className === 'empty').text()).toBe('This file is not in this chat.');
    expect(button(gone, 'Download')).toBeNull();
    const pdf = await openReader(FILES.pdf);
    expect(pdf.el.find((e) => e.className === 'empty').text()).toBe('No preview for x.pdf.Download');
  });

  it('the route #/view/<chat>/<file> opens it', async () => {
    loc.hash = `#/view/app%3Aegpt/${FILES.txt.id}`;
    const { remember } = await import('../src/bridges/app-ui/reader.js');
    remember(meta(FILES.txt));
    await import('../src/bridges/app-ui/app.js');
    await flush();
    const view = doc.getElementById('view').kids[0];
    expect(view.find((e) => e.tagName === 'h1').text()).toBe('run.log');
    expect(view.find((e) => e.tagName === 'pre').kids).toEqual(['a <b>\tc\n']);
  });
});

describe('decodeText', () => {
  it('UTF-8 with or without its BOM, UTF-16 by its BOM, else Windows-1252', async () => {
    const { decodeText } = await import('../src/bridges/app-ui/reader.js');
    expect(decodeText(enc('﻿año'))).toBe('año');
    expect(decodeText(enc('año'))).toBe('año');
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0xf1, 0x00]))).toBe('ñ');
    expect(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0xf1]))).toBe('ñ');
    expect(decodeText(new Uint8Array([0x61, 0xf1, 0x6f, 0x80]))).toBe('año€');
  });
});
