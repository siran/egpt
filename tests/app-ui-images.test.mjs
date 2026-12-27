// app-ui-images.test.mjs — images in the web UI (src/bridges/app-ui/chat.js, viewer.js) on a small fake DOM: a staged
// image's chip shows its thumbnail (an object URL, revoked once removed or sent) and previews it full screen with Remove
// and Close; a message's image opens the viewer over the chat (pinch, pan, double tap, swipe; Download), Back closes it
// and the chat is as it was. A file not saved yet says processing… until its edit; a failing thumbnail loads again.
// Several files in one Send go as one batch (X-Batch, X-Batch-Count, X-Batch-Index).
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

const XSS = 'b<img src=x onerror=alert(1)>.jpg';
const msg = (seq, file, extra = {}) => ({ seq, id: `m${seq}`, from: 'e', text: '', ts: 1, edited: false, done: true, ...(file ? { file: { size: 3, ready: true, ...file } } : {}), ...extra });
const MESSAGES = [
  msg(1, null, { text: 'hola' }),
  msg(2, { id: 'Fa', name: 'a.png', mime: 'image/png' }),
  msg(3, { id: 'Fpdf', name: 'x.pdf', mime: 'application/pdf' }),
  msg(4, { id: 'Fb', name: XSS, mime: 'image/jpeg' }),
  msg(5, { id: 'Fc', name: 'c.png', mime: 'image/png', ready: false }),
];
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let extra = [];   // messages after MESSAGES, per test
let win, loc, downloads, streams, uploads, uploadReply, pushes, backs, urls, revoked;
const node = vi.fn(async (url, init = {}) => {
  if (init.method === 'POST') { uploads.push({ url, headers: init.headers, body: init.body }); return uploadReply(init); }
  if (url === '/app/chats') return json([{ id: 'app:egpt', title: 'E', emoji: '🐶' }]);
  if (url.startsWith('/app/chats/app%3Aegpt/messages')) return json({ seq: 5, messages: [...MESSAGES, ...extra] });
  if (url === '/app/node/work') return json([]);
  return json({ error: 'not found' }, 404);
});

beforeEach(() => {
  vi.resetModules();
  node.mockClear();
  downloads = [];
  extra = [];
  streams = [];
  uploads = [];
  pushes = 0;
  backs = 0;
  urls = 0;
  revoked = [];
  uploadReply = (init) => json({ message: msg(10 + uploads.length, { id: `U${uploads.length}`, name: init.body.name, mime: init.body.type, ready: false }, { from: 'operator' }) });
  const ids = { error: new El('div'), disconnected: new El('button'), view: new El('main') };
  win = Object.assign(new EventTarget(), { egptNative: { download: (...a) => downloads.push(a), renewSession: () => {} } });
  loc = { hash: '#/chat/app%3Aegpt', href: 'https://node.test/app/ui/#/chat/app%3Aegpt', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', loc);
  vi.stubGlobal('history', { pushState: (state, title) => { expect([state, title]).toEqual([{ viewer: true }, '']); pushes++; }, back: () => { backs++; win.dispatchEvent(new Event('popstate')); } });
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', (f) => f());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++urls}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => { revoked.push(u); });
});
afterEach(() => {
  expect(loc.reload).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = (el) => { const e = new Event('click', { cancelable: true }); el.dispatchEvent(e); return e; };
const button = (root, text) => root.find((e) => (e.tagName === 'a' || e.tagName === 'button') && e.kids.includes(text));
function ptr(el, type, id, x, y) {
  const e = new Event(type, { cancelable: true });
  Object.assign(e, { pointerId: id, clientX: x, clientY: y });
  el.dispatchEvent(e);
}
async function open() {
  const { chatView } = await import('../src/bridges/app-ui/chat.js');
  const v = chatView('app:egpt');
  await flush();
  const viewer = () => v.el.find((e) => e.className === 'viewer');
  const shown = () => {
    const w = viewer();
    const stage = w.find((e) => e.className === 'stage');
    return { w, stage, img: stage.kids[0], name: w.find((e) => e.tagName === 'h1').text() };
  };
  return { v, viewer, shown };
}
function pick(v, ...files) {
  const picker = v.el.all((e) => e.tagName === 'input' && e.type === 'file').at(-1);
  picker.files = files;
  picker.dispatchEvent(new Event('change'));
}
const chips = (v) => v.el.find((e) => e.className === 'chips staged');
const png = (name) => new File(['png'], name, { type: 'image/png' });

describe('Android\'s Back on a chat', () => {
  it('closes the viewer at once, its history entry popped after, without waiting for popstate; with nothing open, not the page\'s', async () => {
    const { v, viewer } = await open();
    expect(v.back()).toBe(false);
    pick(v, png('foto.png'));
    click(chips(v).kids[0].find((e) => e.className === 'peek'));
    history.back = () => { backs++; };   // no popstate
    expect(v.back()).toBe(true);
    expect([viewer(), backs]).toEqual([null, 1]);
    expect(v.back()).toBe(false);
    v.dispose();
  });
});

describe('staged images', () => {
  it('an image\'s chip has its thumbnail; a tap previews it full screen; Close keeps it, Remove drops it and its URL', async () => {
    const { v, viewer, shown } = await open();
    pick(v, png('foto.png'), new File(['pdf'], 'doc.pdf', { type: 'application/pdf' }));
    const [pic, doc] = chips(v).kids;
    expect(pic.className).toBe('chip pic');
    const peek = pic.find((e) => e.className === 'peek');
    expect(peek.kids[0]).toMatchObject({ tagName: 'img', src: 'blob:1', alt: '' });
    expect(peek.kids[1]).toBe('foto.png · 3 B');
    expect(doc.className).toBe('chip');
    expect(doc.kids[0]).toMatchObject({ tagName: 'svg', 'data-icon': 'paperclip' });
    expect(doc.kids[1]).toBe(' doc.pdf · 3 B');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    click(peek);
    const s = shown();
    expect(s.img.src).toBe('blob:1');
    expect(s.name).toBe('foto.png');
    expect(s.w.find((e) => e.className === 'actions').kids.map((k) => k.text())).toEqual(['Remove', 'Close']);
    expect(pushes).toBe(1);
    click(button(s.w, 'Close'));
    expect(backs).toBe(1);
    expect(viewer()).toBeNull();
    expect(chips(v).kids).toHaveLength(2);
    expect(revoked).toEqual([]);

    click(chips(v).kids[0].find((e) => e.className === 'peek'));
    click(button(viewer(), 'Remove'));
    expect(viewer()).toBeNull();
    expect([pushes, backs]).toEqual([2, 2]);
    expect(chips(v).kids.map((k) => k.text())).toEqual(['[paperclip] doc.pdf · 3 B[x]']);
    expect(revoked).toEqual(['blob:1']);

    pick(v, png('otra.png'));
    click(chips(v).kids[1].find((e) => e.className === 'x'));
    expect(revoked).toEqual(['blob:1', 'blob:2']);
    expect(chips(v).kids).toHaveLength(1);
  });

  it('sent: the picture kept for its row; several files are one batch, the text the first one\'s caption; one file, no batch', async () => {
    const { v } = await open();
    pick(v, png('a.png'), new File(['pdf'], 'b.pdf', { type: 'application/pdf' }));
    v.el.find((e) => e.tagName === 'textarea').value = '¿cuál?';
    click(v.el.find((e) => e.className === 'send'));
    expect(revoked).toEqual([]);   // the staged picture is the row's now
    expect(chips(v).hidden).toBe(true);
    await flush();
    expect(uploads.map((u) => u.headers)).toEqual([
      expect.objectContaining({ 'X-Filename': 'a.png', 'X-Caption': '%C2%BFcu%C3%A1l%3F', 'X-Batch': expect.stringMatching(/^[\w-]{22}$/), 'X-Batch-Count': '2', 'X-Batch-Index': '0' }),
      expect.objectContaining({ 'X-Filename': 'b.pdf', 'X-Caption': '', 'X-Batch': uploads[0].headers['X-Batch'], 'X-Batch-Count': '2', 'X-Batch-Index': '1' }),
    ]);
    expect(uploads[0].headers['X-Id']).not.toBe(uploads[0].headers['X-Batch']);
    pick(v, png('c.png'));
    click(v.el.find((e) => e.className === 'send'));
    await flush();
    expect(uploads[2].headers).not.toHaveProperty('X-Batch');
    expect(uploads[2].headers).not.toHaveProperty('X-Batch-Count');
  });
});

describe('📎 and how a photo is sent', () => {
  const inputs = (v) => v.el.all((e) => e.tagName === 'input' && e.type === 'file');   // gallery, camera, file
  const take = (input, ...files) => { input.files = files; input.dispatchEvent(new Event('change')); };
  const jpg = (name) => new File(['jpg'], name, { type: 'image/jpeg' });
  const hd = (v) => v.el.find((e) => e.className?.startsWith('chip hd'));
  const sendNow = async (v) => { click(v.el.find((e) => e.className === 'send')); await flush(); };

  it('a tap on 📎 opens the gallery; a hold, a sheet with Gallery, Camera and File, each its own picker', async () => {
    const { v } = await open();
    const [gallery, camera, file] = inputs(v);
    expect([gallery.accept, gallery.multiple, camera.accept, camera.capture, file.accept, file.multiple])
      .toEqual(['image/*,video/*', '', 'image/*', 'environment', undefined, '']);
    const opened = [];
    for (const i of [gallery, camera, file]) i.click = () => opened.push(i);
    const clip = v.el.find((e) => e.tagName === 'button' && e['aria-label'] === 'Attach a file');
    const sheet = v.el.find((e) => e.className === 'pressmenu attachmenu');
    click(clip);
    expect(opened).toEqual([gallery]);
    expect(sheet.hidden).toBe(true);
    opened.length = 0;
    for (const name of ['Gallery', 'Camera', 'File']) {
      clip.dispatchEvent(new Event('contextmenu'));   // what the WebView makes of a hold
      expect(sheet.hidden).toBe(false);
      const b = sheet.all((e) => e.tagName === 'button').find((e) => e.text().endsWith(name));
      click(b);
      expect(sheet.hidden).toBe(true);
    }
    expect(opened).toEqual([gallery, camera, file]);
    v.dispose();
  });

  it('the HD mark is on by default and toggles for that Send only; a File pick has none', async () => {
    const { v } = await open();
    const [gallery, , file] = inputs(v);
    take(file, jpg('doc.jpg'));
    expect(hd(v)).toBeNull();
    take(gallery, jpg('a.jpg'));
    expect(hd(v)['aria-pressed']).toBe('true');
    click(hd(v));
    expect(hd(v)['aria-pressed']).toBe('false');
    await sendNow(v);
    take(gallery, jpg('b.jpg'));
    expect(hd(v)['aria-pressed']).toBe('true');
    v.dispose();
  });

  it('original: a gallery photo says X-Document, a video or a File pick does not', async () => {
    win.egptNative.photoQuality = () => 'original';
    const { v } = await open();
    const [gallery, , file] = inputs(v);
    take(gallery, jpg('a.jpg'), new File(['mp4'], 'v.mp4', { type: 'video/mp4' }));
    take(file, jpg('doc.jpg'));
    expect(hd(v)).toBeNull();
    await sendNow(v);
    expect(uploads.map((u) => [u.body.name, u.headers['X-Document']])).toEqual([['a.jpg', '1'], ['v.mp4', undefined], ['doc.jpg', undefined]]);
    v.dispose();
  });
});

describe('the image viewer', () => {
  it('a message\'s image: a tap opens it over the chat (no download); the name as text; Download through the app, else the link', async () => {
    const { v, shown } = await open();
    const thumb = v.el.find((e) => e.className === 'thumb' && e.href === '/app/files/Fa');
    expect(click(thumb).defaultPrevented).toBe(true);
    expect(downloads).toEqual([]);
    const s = shown();
    expect(s.img.src).toBe('/app/files/Fa');
    expect(s.name).toBe('a.png');
    const tap = click(button(s.w, 'Download'));
    expect(tap.defaultPrevented).toBe(true);
    expect(downloads).toEqual([['Fa', 'a.png', 'image/png']]);
    win.egptNative = undefined;
    const dl = button(s.w, 'Download');
    expect(dl).toMatchObject({ href: '/app/files/Fa', download: 'a.png' });
    expect(click(dl).defaultPrevented).toBe(false);
    // a second tap while it is open: still one
    click(thumb);
    expect(v.el.all((e) => e.className === 'viewer')).toHaveLength(1);
    expect(pushes).toBe(1);
  });

  it('a swipe at 1× goes to the chat\'s next or previous image (not past the ends, not a file not saved yet); its name never markup', async () => {
    const { v, shown } = await open();
    click(v.el.find((e) => e.className === 'thumb'));
    const swipe = (dx) => { const { stage } = shown(); ptr(stage, 'pointerdown', 1, 300, 400); ptr(stage, 'pointermove', 1, 300 + dx, 410); ptr(stage, 'pointerup', 1, 300 + dx, 410); };
    swipe(-150);
    expect(shown().img.src).toBe('/app/files/Fb');
    expect(shown().name).toBe(XSS);
    expect(shown().w.find((e) => e.tagName === 'h1').innerHTML).toBe('');
    expect(shown().img.alt).toBe(XSS);
    swipe(-150);
    expect(shown().img.src).toBe('/app/files/Fb');
    expect(shown().img.style.transform).toBe('translate(0px, 0px) scale(1)');
    swipe(40);
    expect(shown().img.src).toBe('/app/files/Fb');
    swipe(150);
    expect(shown().img.src).toBe('/app/files/Fa');
    expect(downloads).toEqual([]);
  });

  it('a counter, ‹ › and the arrow keys walk the chat\'s images and videos in message order, never past the ends; a video plays inline', async () => {
    extra = [msg(6, { id: 'Fv', name: 'clip.mp4', mime: 'video/mp4' })];
    const { v, shown } = await open();
    click(v.el.find((e) => e.className === 'thumb'));
    const count = () => shown().w.find((e) => e.className === 'count').text();
    const nav = (c) => shown().w.find((e) => e.className === c);
    const key = (k) => { const e = new Event('keydown'); e.key = k; win.dispatchEvent(e); };
    expect(count()).toBe('1 / 3');
    expect(nav('nav prev').hidden).toBe(true);
    key('ArrowLeft');
    expect(count()).toBe('1 / 3');
    click(nav('nav next'));
    expect(count()).toBe('2 / 3');
    expect(shown().img.src).toBe('/app/files/Fb');
    key('ArrowRight');
    const video = shown().w.find((e) => e.tagName === 'video');
    expect(count()).toBe('3 / 3');
    expect(shown().name).toBe('clip.mp4');
    expect(video).toMatchObject({ src: '/app/files/Fv', hidden: false, controls: '' });
    expect(shown().img.hidden).toBe(true);
    expect(nav('nav next').hidden).toBe(true);
    key('ArrowRight');
    expect(count()).toBe('3 / 3');
    click(nav('nav prev'));
    expect(shown().img).toMatchObject({ src: '/app/files/Fb', hidden: false });
    expect(video.hidden).toBe(true);
    key('ArrowLeft');
    expect(shown().img.src).toBe('/app/files/Fa');
    key('Escape');
    expect(backs).toBe(1);
    expect(v.el.find((e) => e.className === 'viewer')).toBeNull();
    key('ArrowRight');
    expect(v.el.find((e) => e.className === 'viewer')).toBeNull();
  });

  it('pinch zooms about the fingers, one finger pans within the picture, a double tap 2× and back to 1×', async () => {
    const { v, shown } = await open();
    click(v.el.find((e) => e.className === 'thumb'));
    const { stage, img } = shown();
    Object.assign(stage, { clientWidth: 400, clientHeight: 800 });
    const t = () => img.style.transform;
    ptr(stage, 'pointerdown', 1, 100, 400);
    ptr(stage, 'pointerdown', 2, 300, 400);
    ptr(stage, 'pointermove', 2, 500, 400);
    expect(t()).toBe('translate(100px, 0px) scale(2)');
    ptr(stage, 'pointerup', 1, 100, 400);
    ptr(stage, 'pointerup', 2, 500, 400);
    expect(t()).toBe('translate(100px, 0px) scale(2)');
    expect(shown().img.src).toBe('/app/files/Fa');
    ptr(stage, 'pointerdown', 1, 200, 400);
    ptr(stage, 'pointermove', 1, 500, 600);
    expect(t()).toBe('translate(200px, 200px) scale(2)');
    ptr(stage, 'pointerup', 1, 500, 600);
    expect(shown().img.src).toBe('/app/files/Fa');
    const tapAt = (x, y) => { ptr(stage, 'pointerdown', 3, x, y); ptr(stage, 'pointerup', 3, x, y); };
    tapAt(200, 400);
    tapAt(200, 400);
    expect(t()).toBe('translate(0px, 0px) scale(1)');
    tapAt(300, 200);
    tapAt(300, 200);
    expect(t()).toBe('translate(-100px, 200px) scale(2)');
    ptr(stage, 'pointerdown', 1, 100, 100);
    ptr(stage, 'pointerdown', 2, 300, 100);
    ptr(stage, 'pointermove', 2, 110, 100);
    expect(t()).toBe('translate(0px, 0px) scale(1)');
  });

  it('Back closes it: the chat as it was, not reloaded nor scrolled; leaving the chat with it open lets go of Back', async () => {
    const { v, viewer } = await open();
    const scroller = v.el.find((e) => e.className === 'scroll chat-scroll');
    scroller.scrollTop = 1234;
    const list = scroller.kids[0];
    const rows = [...list.kids];
    const reads = node.mock.calls.length;
    click(v.el.find((e) => e.className === 'thumb'));
    expect(viewer()).toBeTruthy();
    win.dispatchEvent(new Event('popstate'));
    expect(viewer()).toBeNull();
    expect(scroller.scrollTop).toBe(1234);
    expect(list.kids).toEqual(rows);
    expect(node.mock.calls.length).toBe(reads);
    expect(streams).toHaveLength(1);
    expect(backs).toBe(0);

    click(v.el.find((e) => e.className === 'thumb'));
    v.dispose();
    expect(viewer()).toBeNull();
    win.dispatchEvent(new Event('popstate'));
    expect(backs).toBe(0);
  });
});

describe('a file not saved yet, a thumbnail that fails', () => {
  it('ready: false says processing… until its edit comes over SSE; an older copy after it does not undo it', async () => {
    const { v } = await open();
    const card = () => v.el.find((e) => e.className === 'filecard' && e.text().includes('c.png'));
    expect(card().tagName).toBe('div');
    expect(card().text()).toBe('[image]c.pngprocessing…');
    expect(v.el.find((e) => e.className === 'thumb' && e.href === '/app/files/Fc')).toBeNull();
    const es = streams[0];
    es.onmessage({ data: JSON.stringify(msg(6, { id: 'Fc', name: 'c.png', mime: 'image/png' }, { id: 'm5' })) });
    expect(card()).toBeNull();
    expect(v.el.find((e) => e.className === 'thumb' && e.href === '/app/files/Fc')).toBeTruthy();

    // own upload: the edit (ready) arrives before the POST's answer (not ready)
    uploadReply = () => {
      es.onmessage({ data: JSON.stringify(msg(21, { id: 'U1', name: 'd.png', mime: 'image/png' }, { id: 'm20', from: 'operator' })) });
      return json({ message: msg(20, { id: 'U1', name: 'd.png', mime: 'image/png', ready: false }, { from: 'operator' }) });
    };
    pick(v, png('d.png'));
    click(v.el.find((e) => e.className === 'send'));
    await flush();
    expect(v.el.find((e) => e.className === 'thumb' && e.href === 'blob:1')).toBeTruthy();   // the phone's copy, not downloaded
    expect(v.el.find((e) => e.text?.() === '[image]d.pngprocessing…')).toBeNull();
  });

  it('a reaction or an edit keeps the picture\'s element: it does not load again', async () => {
    const { v } = await open();
    const es = streams[0], thumb = () => v.el.find((e) => e.className === 'thumb' && e.href === '/app/files/Fc');
    const say = (seq, more) => es.onmessage({ data: JSON.stringify(msg(seq, { id: 'Fc', name: 'c.png', mime: 'image/png' }, { id: 'm5', ...more })) });
    say(6);
    const was = thumb();
    say(7, { reactions: [{ emoji: '👂', by: 'e' }] });
    say(8, { reactions: [{ emoji: '👂', by: 'e' }, { emoji: '🔎', by: 'e' }] });
    expect(thumb()).toBe(was);
    expect(v.el.all((e) => e.className === 'thumb' && e.href === '/app/files/Fc')).toHaveLength(1);
    v.dispose();
  });

  it('a thumbnail that fails to load is asked for again after 1, 2 and 4 s, then left', async () => {
    const { v } = await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const img = v.el.find((e) => e.className === 'thumb' && e.href === '/app/files/Fa').kids[0];
    const fail = () => img.dispatchEvent(new Event('error'));
    fail();
    await vi.advanceTimersByTimeAsync(999);
    expect(img.src).toBe('/app/files/Fa');
    await vi.advanceTimersByTimeAsync(1);
    expect(img.src).toBe('/app/files/Fa?try=1');
    fail();
    await vi.advanceTimersByTimeAsync(2000);
    expect(img.src).toBe('/app/files/Fa?try=2');
    fail();
    await vi.advanceTimersByTimeAsync(4000);
    expect(img.src).toBe('/app/files/Fa?try=3');
    fail();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(img.src).toBe('/app/files/Fa?try=3');
  });
});

describe('an upload whose save failed (v0.7)', () => {
  it('file.failed: "failed — tap to retry"; a tap uploads the same File again with its caption, once; a file this view did not send: "send again" opens the picker', async () => {
    const { v } = await open();
    const failedCard = (name) => v.el.find((e) => e.className === 'filecard failed' && e.text().includes(name));
    const es = streams[0];
    const file = png('d.png');
    pick(v, file);
    v.el.find((e) => e.tagName === 'textarea').value = 'mira';
    click(v.el.find((e) => e.className === 'send'));
    await flush();
    expect(uploads).toHaveLength(1);
    es.onmessage({ data: JSON.stringify(msg(30, { id: 'U1', name: 'd.png', mime: 'image/png', ready: false, failed: true }, { id: 'm11', from: 'operator', text: 'mira' })) });
    expect(failedCard('d.png').tagName).toBe('button');
    expect(failedCard('d.png').text()).toBe('[alert-triangle]d.pngfailed — tap to retry');
    click(failedCard('d.png'));
    await flush();
    expect(uploads).toHaveLength(2);
    expect(uploads[1].body).toBe(file);
    expect(uploads[1].headers).toMatchObject({ 'X-Filename': 'd.png', 'X-Caption': 'mira' });
    expect(uploads[1].headers['X-Id']).not.toBe(uploads[0].headers['X-Id']);
    expect(failedCard('d.png').text()).toBe('[alert-triangle]d.pngfailed — sent again');

    const picker = v.el.all((e) => e.tagName === 'input' && e.type === 'file').at(-1);
    picker.click = vi.fn();
    click(failedCard('d.png'));
    es.onmessage({ data: JSON.stringify(msg(31, { id: 'Fz', name: 'z.png', mime: 'image/png', ready: false, failed: true }, { from: 'operator' })) });
    expect(failedCard('z.png').text()).toBe('[alert-triangle]z.pngfailed — send again');
    click(failedCard('z.png'));
    expect(picker.click).toHaveBeenCalledTimes(2);
    expect(uploads).toHaveLength(2);
  });
});

describe('an upload whose save failed before its POST was answered', () => {
  it('the failure over SSE first, then the answer: still "tap to retry", and the tap sends the File again', async () => {
    const { v } = await open();
    const es = streams[0];
    const file = png('e.png');
    uploadReply = () => {
      es.onmessage({ data: JSON.stringify(msg(41, { id: 'U1', name: 'e.png', mime: 'image/png', ready: false, failed: true }, { id: 'm40', from: 'operator' })) });
      return json({ message: msg(40, { id: 'U1', name: 'e.png', mime: 'image/png', ready: false }, { from: 'operator' }) });
    };
    pick(v, file);
    click(v.el.find((e) => e.className === 'send'));
    await flush();
    const card = v.el.find((e) => e.className === 'filecard failed');
    expect(card.text()).toBe('[alert-triangle]e.pngfailed — tap to retry');
    uploadReply = (init) => json({ message: msg(50, { id: 'U2', name: init.body.name, mime: init.body.type, ready: false }, { from: 'operator' }) });
    click(card);
    await flush();
    expect(uploads.map((u) => u.body)).toEqual([file, file]);
  });
});
