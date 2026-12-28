// app-ui-reader.test.mjs — the web UI's reader (src/bridges/app-ui/reader.js) on a small fake DOM: a chat's markdown,
// text and HTML files open in the app (#/view/<chat>/<file>) instead of going to Android; markdown as a document, text
// as text, HTML in a frame with nothing allowed; over 2 MB not previewed; after a reload the file is looked up. Notes on
// a file go to its chat under a 📄 line; a selected passage is quoted; the reader opens in a window of its own.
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
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); }
  focus() { focused = this; }
  getBoundingClientRect() { return { top: 0 }; }
  setSelectionRange(a, b) { this.caret = [a, b]; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get previousElementSibling() { const sibs = this.parentNode?.kids.filter((k) => k instanceof El) ?? []; return sibs[sibs.indexOf(this) - 1] ?? null; }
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
let said, doc, win, loc, downloads, sizeOf, store, session, selection, focused, posts, postReply;
const node = vi.fn(async (url, init = {}) => {
  if (init.method === 'POST') { posts.push({ url, body: JSON.parse(init.body) }); return postReply(); }
  const file = /^\/app\/files\/([^?]+)$/.exec(url);
  if (file) {
    const f = Object.values(FILES).find((x) => x.id === decodeURIComponent(file[1]));
    return f ? new Response(f.bytes, { headers: { 'Content-Type': f.mime, 'Content-Length': String(sizeOf?.(f) ?? f.bytes.length) } }) : json({ error: 'no such file' }, 404);
  }
  if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
  if (url.startsWith('/app/chats/app%3Aegpt/messages')) {
    const files = Object.values(FILES).map((f, i) => ({ seq: i + 1, id: `m${i}`, from: 'e', text: '', ts: 1, edited: false, done: true, file: meta(f) }));
    return json({ seq: 6, messages: said ? [...files, { seq: 6, id: 'say', from: 'e', text: said, ts: 1, edited: false, done: true }] : files });
  }
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  downloads = [];
  sizeOf = null;
  store = new Map();
  session = new Map();
  selection = null;
  said = null;
  focused = null;
  posts = [];
  postReply = () => json({ message: { seq: 9, id: 'n1', from: 'operator', text: posts.at(-1).body.text, ts: 2, edited: false, done: true } });
  const ids = { error: new El('div'), disconnected: new El('button'), view: new El('main') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id], getSelection: () => selection });
  win = Object.assign(new EventTarget(), { egptNative: { download: (...a) => downloads.push(a), renewSession: () => {} } });
  loc = { hash: '', href: 'https://node.test/app/ui/#/view/app%3Aegpt/Fmd', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) });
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
    expect(gone.el.find((e) => e.className === 'composer').hidden).toBe(true);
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

  it('the app is told the chat on screen (egptNative.viewing): its id on a chat, null on the reader, the list, a hidden page; no bridge, no call', async () => {
    const seen = [];
    win.egptNative.viewing = (id) => seen.push(id);
    const go = (hash) => { loc.hash = hash; win.dispatchEvent(new Event('hashchange')); };
    const { remember } = await import('../src/bridges/app-ui/reader.js');
    remember(meta(FILES.txt));
    loc.hash = '#/chat/app%3Aegpt';
    await import('../src/bridges/app-ui/app.js');
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    go(`#/view/app%3Aegpt/${FILES.txt.id}`);
    go('#/');
    go('#/chat/app%3Aegpt');
    expect(seen).toEqual(['app:egpt', null, 'app:egpt', null, null, 'app:egpt']);
    win.dispatchEvent(new Event('egpt-shown'));
    expect(seen.splice(6)).toEqual(['app:egpt']);
    delete win.egptNative.viewing;
    go(`#/view/app%3Aegpt/${FILES.txt.id}`);
    win.egptNative = undefined;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(seen).toHaveLength(6);
    await flush();
  });
});

const NOTE = 'egpt-note:app%3Aegpt/Fmd';
const click = (el) => el.dispatchEvent(new Event('click', { cancelable: true }));
function notesOf(v) {
  const input = v.el.find((e) => e.tagName === 'textarea');
  return {
    input,
    type: (text) => { input.value = text; input.dispatchEvent(new Event('input')); },
    send: () => click(v.el.find((e) => e.className === 'send')),
    ref: () => v.el.find((e) => e.className === 'ref').text().replace(/×$/, ''),
    status: () => v.el.find((e) => e.className === 'notes').text(),
    quote: v.el.find((e) => e.className === 'quote'),
  };
}
// A selection as the page has it: its text, and the node it starts in.
const selecting = (node, text) => ({
  rangeCount: 1, isCollapsed: false, toString: () => text,
  getRangeAt: () => ({ commonAncestorContainer: node, startContainer: node }),
  removeAllRanges() { selection = null; },
});
const el = (tag, ...kids) => { const e = new El(tag); e.append(...kids); return e; };

describe('notes on a file', () => {
  it('a note goes to the same chat under a 📄 line naming the file; sent ✓, the reader stays, the draft gone once the node took it', async () => {
    const v = await openReader(FILES.md);
    const n = notesOf(v);
    expect(n.ref()).toBe('📄 notas.md');
    n.type('Esto contradice la sección 2.');
    n.send();
    expect(n.input.value).toBe('');
    expect(store.get(NOTE)).toBe('Esto contradice la sección 2.');
    expect(n.status()).toBe('sending…');
    await flush();
    expect(posts).toEqual([{ url: '/app/chats/app%3Aegpt/messages', body: { text: '📄 notas.md\nEsto contradice la sección 2.', id: expect.stringMatching(/^[\w-]{22}$/) } }]);
    expect(n.status()).toBe('sent ✓');
    expect(store.has(NOTE)).toBe(false);
    expect(v.el.find((e) => e.tagName === 'article')).toBeTruthy();
    expect(loc.hash).toBe('');
    n.send();
    await flush();
    expect(posts).toHaveLength(1);
  });

  it('a draft per file, its own and not the chat\'s; refused, it stays the draft: Retry sends the same id, Edit puts it back', async () => {
    store.set(NOTE, 'half a note');
    const a = await openReader(FILES.md);
    expect(notesOf(a).input.value).toBe('half a note');
    const b = await openReader(FILES.txt);
    const nb = notesOf(b);
    expect(nb.input.value).toBe('');
    nb.type('sobre el log');
    b.dispose();
    expect(store.get('egpt-note:app%3Aegpt/Ftxt')).toBe('sobre el log');
    expect(store.get(NOTE)).toBe('half a note');
    expect(store.has('egpt-draft:app:egpt')).toBe(false);

    const n = notesOf(a);
    postReply = () => json({ error: 'down' }, 502);
    n.send();
    await flush();
    expect(n.status()).toBe('Not sent: HTTP 502 — downRetryEdit');
    expect(store.get(NOTE)).toBe('half a note');
    postReply = () => json({ message: { seq: 9, id: 'n1', from: 'operator', text: '', ts: 2, edited: false, done: true } });
    click(button(a, 'Retry'));
    await flush();
    expect(posts.map((p) => p.body)).toEqual([posts[0].body, posts[0].body]);
    expect(n.status()).toBe('sent ✓');
    expect(store.has(NOTE)).toBe(false);

    postReply = () => json({ error: 'down' }, 502);
    n.type('otra');
    n.send();
    await flush();
    n.type('mientras');
    click(button(a, 'Edit'));
    expect(n.input.value).toBe('mientras\n\notra');
    expect(store.get(NOTE)).toBe('mientras\n\notra');
  });

  it('a passage selected in the document: Quote puts it in the box as a quote and names its section; the note carries both', async () => {
    const v = await openReader(FILES.md);
    const article = v.el.find((e) => e.tagName === 'article');
    const para = el('p', 'Una línea que sigue');
    article.append(el('h1', 'Título'), el('h2', 'Rooms  across\nnodes'), el('p', 'antes'), el('ul', el('li', para)));
    const n = notesOf(v);
    expect(n.quote.hidden).toBe(true);
    selection = selecting(para, 'Una línea\n\n\nque sigue  \n');
    doc.dispatchEvent(new Event('selectionchange'));
    expect(n.quote.hidden).toBe(false);
    const down = new Event('pointerdown', { cancelable: true });
    n.quote.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    selection = null;
    doc.dispatchEvent(new Event('selectionchange'));
    click(n.quote);
    expect(n.input.value).toBe('> Una línea\n>\n> que sigue\n\n');
    expect(focused).toBe(n.input);
    expect(n.input.caret).toEqual([n.input.value.length, n.input.value.length]);
    expect(n.quote.hidden).toBe(true);
    expect(n.ref()).toBe('📄 notas.md › Rooms across nodes');
    expect(store.get(NOTE)).toBe(n.input.value);

    v.dispose();
    const w = await openReader(FILES.md);
    const m = notesOf(w);
    expect(m.input.value).toBe('> Una línea\n>\n> que sigue\n\n');
    expect(m.ref()).toBe('📄 notas.md › Rooms across nodes');
    m.type(`${m.input.value}Esto no cuadra.`);
    m.send();
    await flush();
    expect(posts[0].body.text).toBe('📄 notas.md › Rooms across nodes\n> Una línea\n>\n> que sigue\n\nEsto no cuadra.');
    expect(m.ref()).toBe('📄 notas.md');
    expect(store.has('egpt-note-at:app%3Aegpt/Fmd')).toBe(false);
  });

  it('Quote: a second passage goes after what is written; × drops the section; text files quote too; not the box, not the HTML frame', async () => {
    const v = await openReader(FILES.md);
    const article = v.el.find((e) => e.tagName === 'article');
    const intro = el('p', 'intro');
    article.append(intro, el('h3', 'Later'));
    const n = notesOf(v);
    n.type('mi nota');
    selection = selecting(intro, 'intro');
    doc.dispatchEvent(new Event('selectionchange'));
    click(n.quote);
    expect(n.input.value).toBe('mi nota\n\n> intro\n\n');
    expect(n.ref()).toBe('📄 notas.md');
    selection = selecting(n.input, 'mi nota');
    doc.dispatchEvent(new Event('selectionchange'));
    expect(n.quote.hidden).toBe(true);

    store.set('egpt-note-at:app%3Aegpt/Ftxt', 'Old');
    const t = await openReader(FILES.txt);
    const nt = notesOf(t);
    expect(nt.ref()).toBe('📄 run.log › Old');
    click(t.el.find((e) => e['aria-label'] === 'Without the section'));
    expect(nt.ref()).toBe('📄 run.log');
    expect(store.has('egpt-note-at:app%3Aegpt/Ftxt')).toBe(false);
    selection = selecting(t.el.find((e) => e.tagName === 'pre'), 'a <b>');
    doc.dispatchEvent(new Event('selectionchange'));
    click(nt.quote);
    expect(nt.input.value).toBe('> a <b>\n\n');
    expect(nt.ref()).toBe('📄 run.log');

    const hv = await openReader(FILES.html);
    const nh = notesOf(hv);
    expect(nh.ref()).toBe('📄 informe.html');
    selection = selecting(hv.el.find((e) => e.tagName === 'iframe'), 'x');
    doc.dispatchEvent(new Event('selectionchange'));
    expect(nh.quote.hidden).toBe(true);
  });

  it('Open in new window: the app\'s openWindow with this page\'s address; a browser, a new tab; an app without it, none', async () => {
    const opener = (v) => v.el.find((e) => e['aria-label'] === 'Open in new window');
    win.egptNative.openWindow = vi.fn();
    click(opener(await openReader(FILES.md)));
    expect(win.egptNative.openWindow).toHaveBeenCalledWith('https://node.test/app/ui/#/view/app%3Aegpt/Fmd');
    delete win.egptNative.openWindow;
    expect(opener(await openReader(FILES.md))).toBeNull();
    win.egptNative = undefined;
    win.open = vi.fn();
    click(opener(await openReader(FILES.md)));
    expect(win.open).toHaveBeenCalledWith('https://node.test/app/ui/#/view/app%3Aegpt/Fmd', '_blank', 'noopener');
  });

  it('back from the reader, the chat is where it was; at the bottom, or gone elsewhere, it opens at the bottom', async () => {
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const scrollerOf = (v) => Object.assign(v.el.find((e) => e.className === 'scroll chat-scroll'), { scrollHeight: 5000, clientHeight: 800 });
    const a = chatView('app:egpt');
    const sa = scrollerOf(a);
    await flush();
    sa.scrollTop = 1200;
    sa.dispatchEvent(new Event('scroll'));
    loc.hash = '#/view/app%3Aegpt/Fmd';
    a.dispose();
    expect(session.get('egpt-scroll:app:egpt')).toBe('1200');
    const b = chatView('app:egpt');
    const sb = scrollerOf(b);
    await flush();
    expect(sb.scrollTop).toBe(1200);
    expect(session.has('egpt-scroll:app:egpt')).toBe(false);
    loc.hash = '#/';
    b.dispose();
    const c = chatView('app:egpt');
    const sc = scrollerOf(c);
    await flush();
    expect(sc.scrollTop).toBe(5000);
    loc.hash = '#/view/app%3Aegpt/Fmd';
    c.dispose();
    expect(session.has('egpt-scroll:app:egpt')).toBe(false);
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

describe('quoting in the chat', () => {
  const SAID = 'Primera línea <b>x</b>\n\nSegunda línea';
  async function open() {
    said = SAID;
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView('app:egpt');
    await flush();
    const bubble = v.el.find((e) => e.className === 'bubble' && e.find((k) => k.className === 'md'));
    return {
      v, bubble,
      input: v.el.find((e) => e.tagName === 'textarea'),
      quote: v.el.find((e) => e.className === 'quote'),
      menu: v.el.find((e) => e.className === 'pressmenu'),
    };
  }
  const inBubble = (b) => { const t = el('p', 'x'); b.append(t); return t; };

  it('text selected in a bubble shows Quote; Quote puts it in the composer as quote lines and focuses it, the draft saved', async () => {
    const c = await open();
    expect(c.quote.hidden).toBe(true);
    selection = selecting(inBubble(c.bubble), 'Primera línea\n\nSegunda');
    doc.dispatchEvent(new Event('selectionchange'));
    expect(c.quote.hidden).toBe(false);
    click(c.quote);
    expect(c.input.value).toBe('> Primera línea\n>\n> Segunda\n\n');
    expect(focused).toBe(c.input);
    expect(c.quote.hidden).toBe(true);
    expect(store.get('egpt-draft:app:egpt')).toBe(c.input.value);
    c.v.dispose();
  });

  it('a selection outside the bubbles (the composer) shows nothing', async () => {
    const c = await open();
    selection = selecting(c.input, 'algo');
    doc.dispatchEvent(new Event('selectionchange'));
    expect(c.quote.hidden).toBe(true);
    c.v.dispose();
  });

  describe('held 500 ms', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const hold = (b, ms = 500, up = true) => {
      b.dispatchEvent(new Event('pointerdown'));
      vi.advanceTimersByTime(ms);
      if (up) b.dispatchEvent(new Event('pointerup'));
    };

    it('with no selection it offers Quote message (the whole text, clipped to 600 with …) and Copy', async () => {
      said = `${'a'.repeat(700)}`;
      const { chatView } = await import('../src/bridges/app-ui/chat.js');
      const v = chatView('app:egpt');
      await vi.advanceTimersByTimeAsync(50);
      const bubble = v.el.find((e) => e.className === 'bubble' && e.find((k) => k.className === 'md'));
      const menu = v.el.find((e) => e.className === 'pressmenu');
      const input = v.el.find((e) => e.tagName === 'textarea');
      expect(menu.hidden).toBe(true);
      hold(bubble, 499);
      expect(menu.hidden).toBe(true);
      hold(bubble);
      expect(menu.hidden).toBe(false);
      expect(menu.kids[0].className).toBe('reactrow');
      expect(menu.kids.slice(1).map((k) => k.text())).toEqual(['Reply', 'Forward', 'Select', 'Quote message', 'Copy', 'Select text']);
      menu.kids[4].dispatchEvent(new Event('click'));
      expect(input.value).toBe(`> ${'a'.repeat(600)}…\n\n`);
      expect(menu.hidden).toBe(true);
      expect(store.get('egpt-draft:app:egpt')).toBe(input.value);
      v.dispose();
    });

    it('Copy writes the whole message to the clipboard; a click after the hold is swallowed', async () => {
      const writeText = vi.fn(async () => {});
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      said = SAID;
      const { chatView } = await import('../src/bridges/app-ui/chat.js');
      const v = chatView('app:egpt');
      await vi.advanceTimersByTimeAsync(50);
      const bubble = v.el.find((e) => e.className === 'bubble' && e.find((k) => k.className === 'md'));
      const menu = v.el.find((e) => e.className === 'pressmenu');
      hold(bubble);
      const tap = new Event('click', { cancelable: true });
      bubble.dispatchEvent(tap);
      expect(tap.defaultPrevented).toBe(true);
      menu.kids.find((k) => k.kids.at(-1).textContent === 'Copy').dispatchEvent(new Event('click'));
      expect(writeText).toHaveBeenCalledWith(SAID);
      expect(menu.hidden).toBe(true);
      v.dispose();
    });

    it('not with a selection, a lifted finger, or a drift', async () => {
      said = SAID;
      const { chatView } = await import('../src/bridges/app-ui/chat.js');
      const v = chatView('app:egpt');
      await vi.advanceTimersByTimeAsync(50);
      const bubble = v.el.find((e) => e.className === 'bubble' && e.find((k) => k.className === 'md'));
      const menu = v.el.find((e) => e.className === 'pressmenu');
      selection = selecting(inBubble(bubble), 'Primera');
      hold(bubble);
      expect(menu.hidden).toBe(true);
      selection = null;
      bubble.dispatchEvent(new Event('pointerdown'));
      vi.advanceTimersByTime(200);
      bubble.dispatchEvent(new Event('pointerup'));
      vi.advanceTimersByTime(400);
      expect(menu.hidden).toBe(true);
      bubble.dispatchEvent(Object.assign(new Event('pointerdown'), { clientX: 0, clientY: 0 }));
      bubble.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 0, clientY: 40 }));
      vi.advanceTimersByTime(600);
      expect(menu.hidden).toBe(true);
      v.dispose();
    });
  });
});
