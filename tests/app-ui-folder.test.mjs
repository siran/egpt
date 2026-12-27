// app-ui-folder.test.mjs — a conversation's folder in the web UI (src/bridges/app-ui/folder.js), on a small fake DOM: 📁 in
// a chat's header opens #/folder/<chat>; its name (<node>.<chat>.<being>) heads the breadcrumb; directories open in place,
// a file the reader reads opens in it (#/file/<chat>/<path>), an image in the viewer, any other through the app. A path of
// the chat's folder in a being's message is a link once the folder says it is there.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuRow, choose } from './app-ui-menu.helper.mjs';
import { renderMarkdown } from '../src/bridges/app-ui/markdown.js';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, clientWidth: 0 });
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
  focus() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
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
  constructor(url) { this.url = url; streams.push(this); }
  close() {}
}

const T = Date.UTC(2026, 11, 4, 10, 0, 0);
const enc = (s) => new TextEncoder().encode(s);
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const C = 'app%3Aegpt';
const dir = (name) => ({ name, type: 'dir', size: null, mtime: T });
const file = (name, mime, size = 3) => ({ name, type: 'file', size, mtime: T, id: `F-${name.replace(/\W/g, '')}`, mime });
const LISTINGS = {
  '': [dir('desktop'), dir('media'), file('notas.md', 'text/markdown')],
  desktop: [dir('dojo-1202')],
  'desktop/dojo-1202': [file('homework.jpg', 'image/jpeg'), file('otra.png', 'image/png'), file('notas.md', 'text/markdown', 6), file('informe.html', 'text/html'), file('x.pdf', 'application/pdf')],
};
const found = (path, mime = 'text/markdown') => ({ conversation: 'app:egpt', path, type: 'file', id: `F-${path.replace(/\W/g, '')}`, name: path.split('/').pop(), mime, size: 3 });
const HITS = {
  'desktop/dojo-1202/homework.jpg': found('desktop/dojo-1202/homework.jpg', 'image/jpeg'),
  'desktop/dojo-1202/notas.md': found('desktop/dojo-1202/notas.md'),
  'desktop/dojo-1202/': { conversation: 'app:egpt', path: 'desktop/dojo-1202', type: 'dir', name: 'dojo-1202' },
  'desktop/mi informe.pdf': found('desktop/mi informe.pdf', 'application/pdf'),
  'informe.md': found('desktop/informe.md'),
  'C:\\Users\\x\\.egpt\\conversations\\app\\e\\notas.md:12': found('notas.md'),
  'files/otra.md': found('files/otra.md'),
};
const BYTES = { 'desktop/dojo-1202/notas.md': enc('# Hola <script>x</script>') };
let said, role, chats, listed, asked, streams, doc, win, loc, downloads, store, posts, pushed;
const node = vi.fn(async (url, init = {}) => {
  if (url === '/app/folder/resolve') {
    const body = JSON.parse(init.body);
    asked.push(body);
    return json({ found: Object.fromEntries(body.candidates.filter((c) => c in HITS).map((c) => [c, HITS[c]])) });
  }
  if (init.method === 'POST') { posts.push({ url, body: JSON.parse(init.body) }); return json({ message: { seq: 9, id: 'n1', from: 'operator', text: '', ts: T, edited: false, done: true } }); }
  const u = new URL(url, 'https://node.test');
  if (u.pathname === '/app/folder') {
    const path = u.searchParams.get('path');
    listed.push(`${path}${u.searchParams.get('sort') ? ` (${u.searchParams.get('sort')})` : ''}`);
    return path in LISTINGS ? json({ conversation: u.searchParams.get('conversation'), title: 'kg.app.e', path, entries: LISTINGS[path] }) : json({ error: 'no such file or folder in this conversation' }, 404);
  }
  if (u.pathname === '/app/folder/file') {
    const b = BYTES[u.searchParams.get('path')];
    return b ? new Response(b, { headers: { 'Content-Length': String(b.length) } }) : json({ error: 'no' }, 404);
  }
  if (url === '/app/chats') return json(chats);
  if (url === '/app/status') return role ? json({ you: { name: 'x', role } }) : json({ error: 'down' }, 500);
  if (/^\/app\/chats\/[^/]+\/messages/.test(url)) return json({ seq: said.length, messages: said });
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  downloads = [];
  store = new Map();
  posts = [];
  pushed = [];
  listed = [];
  asked = [];
  streams = [];
  said = [];
  role = 'operator';
  chats = [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null }, { id: 'app:dm.maria', title: 'Maria', being: null, emoji: '', kind: 'dm', person: { id: 'guest:maria', name: 'Maria' } }];
  const ids = { error: new El('div'), disconnected: new El('button'), view: new El('main') };
  doc = Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id], getSelection: () => null });
  win = Object.assign(new EventTarget(), { egptNative: { download: (...a) => downloads.push(a), renewSession: () => {} } });
  loc = { hash: '', href: 'https://node.test/app/ui/', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', loc);
  vi.stubGlobal('history', { pushState: (s) => pushed.push(s), back: vi.fn() });
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  expect(loc.reload).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const click = (el) => { const e = new Event('click', { cancelable: true }); el.dispatchEvent(e); return e; };
const rows = (v) => v.el.all((e) => e.classList.contains('row')).map((r) => [r.find((k) => k.className === 'avatar').text(), r.find((k) => k.className === 'title').text(), r.href ?? 'button']);
const crumbs = (v) => v.el.find((e) => e.className === 'crumbs').kids.map((k) => (k instanceof El ? (k.href ? `[${k.text()}](${k.href})` : k.text()) : k)).join('');
async function folder(path = '') {
  const { folderView } = await import('../src/bridges/app-ui/folder.js');
  const v = folderView('app:egpt', path);
  await flush();
  return v;
}

describe('Folder in a chat\'s dropdown', () => {
  async function chat(id) {
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const v = chatView(id);
    await flush();
    return v;
  }

  it('a being\'s own chat and a door: there once loaded, opening #/folder/<chat>; not in a DM, not on a guest\'s device', async () => {
    chats.push({ id: 'app:egpt.0123456789ab', title: 'e.An', being: 'e', emoji: '🐶', conversation: 'whatsapp/an@s.whatsapp.net' });
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    const early = chatView('app:egpt');
    expect(menuRow(early, 'folder')).toBeUndefined();
    await flush();
    expect(menuRow(early, 'folder').text()).toBe('[folder]Folder');
    choose(early, 'folder');
    expect(loc.hash).toBe('#/folder/app%3Aegpt');
    early.dispose();
    choose(await chat('app:egpt.0123456789ab'), 'folder');
    expect(loc.hash).toBe('#/folder/app%3Aegpt.0123456789ab');
    expect(menuRow(await chat('app:dm.maria'), 'folder')).toBeUndefined();
    role = 'guest';
    expect(menuRow(await chat('app:egpt'), 'folder')).toBeUndefined();
    expect(listed).toEqual([]);
  });
});

describe('the folder view', () => {
  it('the conversation\'s name heads it; dirs first; a dir opens in place, a readable file in the reader, any other through the app', async () => {
    const v = await folder();
    expect(listed).toEqual(['']);
    expect(v.el.find((e) => e.tagName === 'h1').text()).toBe('[folder] kg.app.e');
    expect(crumbs(v)).toBe('kg.app.e');
    expect(rows(v)).toEqual([['[folder]', 'desktop', `#/folder/${C}/desktop`], ['[folder]', 'media', `#/folder/${C}/media`], ['[file]', 'notas.md', `#/file/${C}/notas.md`]]);
    expect(v.el.find((e) => e.className === 'icon back').href).toBe(`#/chat/${C}`);
    const deep = await folder('desktop/dojo-1202');
    expect(rows(deep)).toEqual([
      ['[image]', 'homework.jpg', 'button'], ['[image]', 'otra.png', 'button'],
      ['[file]', 'notas.md', `#/file/${C}/desktop%2Fdojo-1202%2Fnotas.md`], ['[file]', 'informe.html', `#/file/${C}/desktop%2Fdojo-1202%2Finforme.html`],
      ['[paperclip]', 'x.pdf', `/app/folder/file?conversation=${C}&path=desktop%2Fdojo-1202%2Fx.pdf`],
    ]);
    const pdf = deep.el.find((e) => e.classList.contains('row') && e.text().includes('x.pdf'));
    expect(pdf.download).toBe('x.pdf');
    expect(click(pdf).defaultPrevented).toBe(true);
    expect(downloads).toEqual([['F-xpdf', 'x.pdf', 'application/pdf']]);
    expect(loc.reload).not.toHaveBeenCalled();
  });

  it('down a directory: the breadcrumb links up to each one above, back goes to the parent; nothing there says so', async () => {
    const v = await folder('desktop/dojo-1202');
    expect(listed).toEqual(['desktop/dojo-1202']);
    expect(v.el.find((e) => e.tagName === 'h1').text()).toBe('[folder] dojo-1202');
    expect(crumbs(v)).toBe(`[kg.app.e](#/folder/${C}) / [desktop](#/folder/${C}/desktop) / dojo-1202`);
    expect(v.el.find((e) => e.className === 'icon back').href).toBe(`#/folder/${C}/desktop`);
    LISTINGS.empty = [];
    expect((await folder('empty')).el.text()).toContain('Nothing here.');
    delete LISTINGS.empty;
    const gone = await folder('nope');
    expect(gone.el.text()).toContain('HTTP 404 — no such file or folder in this conversation');
    expect(doc.getElementById('error').hidden).toBe(false);
  });

  it('an image opens in the viewer over the folder, with this directory\'s images, Download through the app', async () => {
    const v = await folder('desktop/dojo-1202');
    click(v.el.find((e) => e.classList.contains('row') && e.text().includes('otra.png')));
    const viewer = v.el.find((e) => e.className === 'viewer');
    expect(viewer).toBeTruthy();
    expect(pushed).toEqual([{ viewer: true }]);
    expect(viewer.find((e) => e.tagName === 'img').src).toBe(`/app/folder/file?conversation=${C}&path=desktop%2Fdojo-1202%2Fotra.png`);
    expect(viewer.find((e) => e.tagName === 'h1').text()).toBe('otra.png');
    click(viewer.find((e) => e.tagName === 'a' && e.text() === 'Download'));
    expect(downloads).toEqual([['F-otrapng', 'otra.png', 'image/png']]);
    v.dispose();
    expect(v.el.find((e) => e.className === 'viewer')).toBeNull();
  });

  it('A–Z or Newest: Newest asks the node for newest first, and is kept for the next folder', async () => {
    const v = await folder();
    const sort = v.el.find((e) => e['aria-label'] === 'Sort');
    expect(sort.text()).toBe('A–Z');
    click(sort);
    await flush();
    expect(sort.text()).toBe('Newest');
    expect(listed).toEqual(['', ' (newest)']);
    expect(store.get('egpt-folder-sort')).toBe('newest');
    await folder('desktop');
    expect(listed.at(-1)).toBe('desktop (newest)');
  });
});

describe('a folder\'s file in the reader', () => {
  it('named by its directory\'s listing, its bytes from /app/folder/file; back to its folder; a note goes to the chat naming its path', async () => {
    const { folderFileView } = await import('../src/bridges/app-ui/folder.js');
    const v = folderFileView('app:egpt', 'desktop/dojo-1202/notas.md');
    await flush();
    expect(node.mock.calls.map(([u]) => u)).toEqual([`/app/folder?conversation=${C}&path=desktop%2Fdojo-1202`, `/app/folder/file?conversation=${C}&path=desktop%2Fdojo-1202%2Fnotas.md`]);
    expect(v.el.find((e) => e.tagName === 'h1').text()).toBe('notas.md');
    const article = v.el.find((e) => e.tagName === 'article');
    expect(article.innerHTML).toBe(renderMarkdown('# Hola <script>x</script>', { doc: true }));
    expect(article.innerHTML).not.toContain('<script');
    expect(v.el.find((e) => e.className === 'icon back').href).toBe(`#/folder/${C}/desktop%2Fdojo-1202`);
    expect(click(v.el.find((e) => e.tagName === 'a' && e.text() === 'Download')).defaultPrevented).toBe(true);
    expect(downloads).toEqual([['F-notasmd', 'notas.md', 'text/markdown']]);
    expect(v.el.find((e) => e.className === 'ref').text().replace(/\[x\]$/, '')).toBe('📄 desktop/dojo-1202/notas.md');
    const input = v.el.find((e) => e.tagName === 'textarea');
    input.value = 'revisa esto';
    input.dispatchEvent(new Event('input'));
    click(v.el.find((e) => e.className === 'send'));
    await flush();
    expect(posts).toEqual([{ url: `/app/chats/${C}/messages`, body: { text: '📄 desktop/dojo-1202/notas.md\nrevisa esto', id: expect.any(String) } }]);
    v.dispose();
  });

  it('HTML framed from ?view=1, sandboxed; an image shown as it is; one not there says so, no Download', async () => {
    const { folderFileView } = await import('../src/bridges/app-ui/folder.js');
    const html = folderFileView('app:egpt', 'desktop/dojo-1202/informe.html');
    await flush();
    expect(html.el.find((e) => e.tagName === 'iframe')).toMatchObject({ sandbox: '', src: `/app/folder/file?conversation=${C}&path=desktop%2Fdojo-1202%2Finforme.html&view=1` });
    const img = folderFileView('app:egpt', 'desktop/dojo-1202/homework.jpg');
    await flush();
    expect(img.el.find((e) => e.tagName === 'img')).toMatchObject({ className: 'readimg', src: `/app/folder/file?conversation=${C}&path=desktop%2Fdojo-1202%2Fhomework.jpg`, alt: 'homework.jpg' });
    const none = folderFileView('app:egpt', 'desktop/dojo-1202/nada.md');
    await flush();
    expect(none.el.find((e) => e.className === 'empty').text()).toBe('This file is not in this folder.');
    expect(none.el.find((e) => e.tagName === 'a' && e.text() === 'Download' && !e.hidden)).toBeNull();
  });

  it('the routes #/folder/<chat>/<path> and #/file/<chat>/<path> open them', async () => {
    loc.hash = `#/folder/${C}/desktop%2Fdojo-1202`;
    await import('../src/bridges/app-ui/app.js');
    await flush();
    const view = () => doc.getElementById('view').kids[0];
    expect(crumbs({ el: view() })).toBe(`[kg.app.e](#/folder/${C}) / [desktop](#/folder/${C}/desktop) / dojo-1202`);
    loc.hash = `#/file/${C}/desktop%2Fdojo-1202%2Fnotas.md`;
    win.dispatchEvent(new Event('hashchange'));
    await flush();
    expect(view().find((e) => e.tagName === 'article')).toBeTruthy();
    loc.hash = `#/folder/${C}`;
    win.dispatchEvent(new Event('hashchange'));
    await flush();
    expect(crumbs({ el: view() })).toBe('kg.app.e');
  });
});

describe('paths in a being\'s message', () => {
  const line = (seq, from, text, done = true) => ({ seq, id: `m${seq}`, from, text, ts: T, edited: false, done });
  const mdOf = (v, id) => v.el.all((e) => e.className === 'md')[id].innerHTML;
  const open = async () => { const { chatView } = await import('../src/bridges/app-ui/chat.js'); const v = chatView('app:egpt'); await flush(); return v; };
  const a = (href, text, path = text) => `<a class="path" href="${href}" data-path="${path}" draggable="false">${text}</a>`;

  it('a path there is a link (a file to the reader, a directory to the folder); one not there stays text; the node is asked once per message', async () => {
    said = [
      line(1, 'e', 'Lo dejé en `desktop/dojo-1202/homework.jpg` y desktop/dojo-1202/notas.md; ver desktop/dojo-1202/ y files/x/nada.pdf o https://x.com/desktop/a.md'),
      line(2, 'operator', 'mira desktop/dojo-1202/notas.md'),
      line(3, 'e', 'otra vez desktop/dojo-1202/homework.jpg', false),
    ];
    const v = await open();
    const md = mdOf(v, 0);
    expect(md).toContain(`<code>${a(`#/file/${C}/desktop%2Fdojo-1202%2Fhomework.jpg`, 'desktop/dojo-1202/homework.jpg')}</code>`);
    expect(md).toContain(a(`#/file/${C}/desktop%2Fdojo-1202%2Fnotas.md`, 'desktop/dojo-1202/notas.md'));
    expect(md).toContain(a(`#/folder/${C}/desktop%2Fdojo-1202`, 'desktop/dojo-1202/'));
    expect(md).toContain(' files/x/nada.pdf ');
    expect(md).toContain('<a href="https://x.com/desktop/a.md" target="_blank" rel="noopener noreferrer">https://x.com/desktop/a.md</a>');
    expect(mdOf(v, 1)).toBe(renderMarkdown('mira desktop/dojo-1202/notas.md'));
    expect(mdOf(v, 2)).toBe(renderMarkdown('otra vez desktop/dojo-1202/homework.jpg'));   // streaming: not yet
    expect(asked).toEqual([{ chat: 'app:egpt', candidates: ['desktop/dojo-1202/homework.jpg', 'desktop/dojo-1202/notas.md', 'desktop/dojo-1202/', 'files/x/nada.pdf'] }]);
    expect(listed).toEqual([]);
    v.dispose();
  });

  it('spellings: a whole code span with spaces, a bare name, an absolute path with a line suffix; trailing punctuation stays out', async () => {
    const abs = 'C:\\Users\\x\\.egpt\\conversations\\app\\e\\notas.md:12';
    said = [line(1, 'e', `Ver \`desktop/mi informe.pdf\`, \`informe.md\`, \`ls -la\` y ${abs}. Listo: files/otra.md.`)];
    const v = await open();
    const md = mdOf(v, 0);
    expect(asked[0].candidates).toEqual(['desktop/mi informe.pdf', 'informe.md', abs, 'files/otra.md']);
    expect(md).toContain(`<code>${'desktop/mi informe.pdf'}</code>`.replace(/^<code>(.*)<\/code>$/, (_, t) => `<code>${a(`#/file/${C}/desktop%2Fmi%20informe.pdf`, t)}</code>`));
    expect(md).toContain(`<code>${a(`#/file/${C}/desktop%2Finforme.md`, 'informe.md')}</code>`);
    expect(md).toContain('<code>ls -la</code>');
    expect(md).toContain(`${a(`#/file/${C}/notas.md`, abs.replace(/&/g, '&amp;'), abs)}. Listo`);
    expect(md).toContain(`${a(`#/file/${C}/files%2Fotra.md`, 'files/otra.md')}.`);
    v.dispose();
  });

  it('a file written since: a miss is asked again after a while, a hit never; one path asked once while it is known', async () => {
    said = [line(1, 'e', 'en desktop/dojo-1202/notas.md y files/nuevo.md')];
    const v = await open();
    expect(asked.map((x) => x.candidates)).toEqual([['desktop/dojo-1202/notas.md', 'files/nuevo.md']]);
    HITS['files/nuevo.md'] = found('files/nuevo.md');
    streams.at(-1).onmessage({ data: JSON.stringify(line(2, 'e', 'otra vez desktop/dojo-1202/notas.md')) });
    await flush();
    expect(asked).toHaveLength(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
    try {
      streams.at(-1).onmessage({ data: JSON.stringify(line(3, 'e', 'listo: files/nuevo.md y desktop/dojo-1202/notas.md')) });
      await flush();
    } finally { clock.mockRestore(); delete HITS['files/nuevo.md']; }
    expect(asked.map((x) => x.candidates)).toEqual([['desktop/dojo-1202/notas.md', 'files/nuevo.md'], ['files/nuevo.md']]);
    expect(mdOf(v, 2)).toContain(a(`#/file/${C}/files%2Fnuevo.md`, 'files/nuevo.md'));
    v.dispose();
  });

  it('not asked in a DM, nor on a guest\'s device', async () => {
    said = [line(1, 'e', 'en desktop/dojo-1202/notas.md')];
    const { chatView } = await import('../src/bridges/app-ui/chat.js');
    chatView('app:dm.maria');
    role = 'guest';
    chatView('app:egpt');
    await flush();
    expect(asked).toEqual([]);
  });

  it('candidatesIn and linkPaths: relative and absolute paths alone, never in a URL or an existing link; the text escaped as it was', async () => {
    const { candidatesIn, linkPaths } = await import('../src/bridges/app-ui/folder.js');
    expect(candidatesIn(renderMarkdown('a/b.md, ./media/c.ogg, /c/x/y.md, ~/h/i.md, https://e.com/p/q.png, and/or 24/7, d/e/, a/b.md/c, ñandú/año.txt, a/b.tar.gz. y a/b.md:3:4 /home/u/z.md, en q/r/. y s/.git'))).toEqual(
      ['a/b.md', 'media/c.ogg', '/c/x/y.md', '~/h/i.md', 'd/e/', 'ñandú/año.txt', 'a/b.tar.gz', 'a/b.md:3:4', '/home/u/z.md', 'q/r/']);
    expect(candidatesIn(renderMarkdown('`C:/x/y z.md` `x.md` `no` `a b` `https://e.com/a.md`'))).toEqual(['C:/x/y z.md', 'C:/x/y', 'x.md']);
    const html = renderMarkdown('[a/b.md](https://e.com/a/b.md) <b>a/b.md</b> "a/b.md"');
    expect(linkPaths(html, (p) => (p === 'a/b.md' ? '#/file/c/a%2Fb.md"x' : null)))
      .toBe(`<p><a href="https://e.com/a/b.md" target="_blank" rel="noopener noreferrer">a/b.md</a> &lt;b&gt;${a('#/file/c/a%2Fb.md&quot;x', 'a/b.md')}&lt;/b&gt; &quot;${a('#/file/c/a%2Fb.md&quot;x', 'a/b.md')}&quot;</p>`);
    expect(linkPaths(html, () => null)).toBe(html);
  });
});
