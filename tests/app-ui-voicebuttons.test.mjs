// app-ui-voicebuttons.test.mjs — one-tap voice notes (src/bridges/app-ui/voicebuttons.js): the round buttons beside the chat
// list's +, the microphone on a being's row in New chat, the recording bar (Send, Cancel, Escape, Back, leaving), what is said
// of a note that went, waits or was refused, and the settings card.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', textContent: '', scrollTop: 0 });
    const cls = () => new Set(this.className.split(' ').filter(Boolean));
    this.classList = { contains: (c) => cls().has(c), add() {}, remove() {}, toggle: (c, on) => { const s = cls(); if (on) s.add(c); else s.delete(c); this.className = [...s].join(' '); } };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  removeAttribute(k) { delete this[k]; }
  focus() { focused = this; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() {}
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join('') || this.textContent; }
}
class FakeRecorder {
  constructor() { this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['fake-audio']) }); this.onstop(); }
}
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const click = (el) => { el.dispatchEvent(new Event('click')); };

let store, chats, beings, posts, uploads, uploadAnswer, chatAnswer, mic, err, loc, focused, native, role;
beforeEach(() => {
  vi.resetModules();
  store = new Map(); posts = []; uploads = []; uploadAnswer = null; chatAnswer = null; focused = null; native = undefined; role = 'operator';
  mic = { asked: 0, stopped: 0, refuse: false };
  chats = [{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', conversation: null, last_ts: 2000 }];
  beings = [{ handle: 'e', emoji: '🐶', name: 'E' }, { handle: 'wren', emoji: '🐦', name: 'Wren' }];
  err = new El('div'); err.hidden = true;
  const ids = { error: err, disconnected: new El('button') };
  const win = new EventTarget();
  Object.defineProperty(win, 'egptNative', { get: () => native });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  loc = { hash: '', reload: vi.fn(), assign: vi.fn(), replace: vi.fn() };
  vi.stubGlobal('location', loc);
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('navigator', { language: 'en-US', mediaDevices: { getUserMedia: async () => {
    mic.asked++;
    if (mic.refuse) throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    return { getTracks: () => [{ stop: () => mic.stopped++ }] };
  } } });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const file = /^\/app\/chats\/([^/]+)\/files$/.exec(url);
    if (file) {
      const got = { chat: decodeURIComponent(file[1]), headers: init.headers, body: await init.body.text() };
      uploads.push(got);
      return uploadAnswer ? uploadAnswer() : json({ message: { id: `m${uploads.length}`, file: { id: 'f1' } } });
    }
    if (url === '/app/chats' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push(body);
      return chatAnswer ? chatAnswer() : json({ id: `app:${body.being}-own` });
    }
    if (url === '/app/status') return json({ you: { name: 'x', role }, beings });
    if (url === '/app/chats') return json(chats);
    if (url === '/app/contacts') return json([{ kind: 'person', id: 'guest:zz', name: 'Zed Person' }]);
    return json([]);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const choose = (...list) => store.set('egpt-voice-buttons', JSON.stringify(list));
const by = (v, label) => v.el.find((e) => e['aria-label'] === label);
const buttons = (v) => v.el.all((e) => e.className === 'voicefab');
const barOf = (v) => v.el.find((e) => e.className === 'voicebar');
const fabOf = (v) => v.el.find((e) => e.className === 'fab');
const toastOf = (v) => v.el.find((e) => e.className === 'toast');
const said = (v) => (toastOf(v).hidden ? '' : toastOf(v).find((e) => e.className === 'said grow').text());
async function view(name = 'chatsView', arg = null) {
  const mod = await import('../src/bridges/app-ui/chats.js');
  const v = mod[name](arg);
  await flush();
  return v;
}
const tap = async (v, name) => { const b = by(v, `Record a voice note to ${name}`); b.dispatchEvent(new Event('click')); await flush(); return b; };
const send = async (v) => { click(by(v, 'Send the voice note')); await flush(); };

describe('the chat list\'s voice buttons', () => {
  it('none chosen: no button, the + alone as before', async () => {
    const v = await view();
    expect(buttons(v)).toHaveLength(0);
    expect(v.el.find((e) => e.className === 'voicefabs').hidden).toBe(true);
    expect([fabOf(v).hidden, barOf(v).hidden]).toEqual([false, true]);
  });

  it('one per chosen being, in the node\'s order; a tap records at once; Send goes to its own chat as a voice note, without leaving', async () => {
    choose({ being: 'wren', chat: 'app:wren-own' }, { being: 'e', chat: 'app:egpt' }, { being: 'gone', chat: 'app:gone' });
    const v = await view();
    expect(buttons(v).map((b) => b['aria-label'])).toEqual(['Record a voice note to E', 'Record a voice note to Wren']);
    const from = await tap(v, 'Wren');
    expect(mic.asked).toBe(1);
    expect([barOf(v).hidden, barOf(v)['aria-label'], fabOf(v).hidden, v.el.find((e) => e.className === 'voicefabs').hidden]).toEqual([false, 'Recording for Wren', true, true]);
    expect(barOf(v).find((e) => e.className === 'reclabel').textContent).toMatch(/^0:0\d$/);
    expect(by(v, 'Stop recording').hidden).toBe(true);
    expect(focused).toBe(by(v, 'Send the voice note'));
    await tap(v, 'E');   // one at a time
    expect(mic.asked).toBe(1);
    await send(v);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ chat: 'app:wren-own', body: 'fake-audio' });
    expect(uploads[0].headers).toMatchObject({ 'X-Voice': '1', 'Content-Type': 'audio/webm' });
    expect(uploads[0].headers['X-Id']).toBeTruthy();
    expect(posts).toEqual([]);   // the chat was known
    expect([barOf(v).hidden, fabOf(v).hidden, mic.stopped, focused === from]).toEqual([true, false, 1, true]);
    expect(said(v)).toBe('Sent to Wren');
    expect(loc.assign).not.toHaveBeenCalled();
    click(toastOf(v).find((e) => e.className === 'link'));
    expect(loc.assign).toHaveBeenCalledWith('#/chat/app%3Awren-own');
  });

  it('Cancel, Escape, Back and leaving the view: nothing sent, the microphone released', async () => {
    choose({ being: 'e', chat: 'app:egpt' });
    const v = await view();
    await tap(v, 'E');
    click(by(v, 'Discard recording'));
    await tap(v, 'E');
    window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    expect(barOf(v).hidden).toBe(true);
    await tap(v, 'E');
    expect(v.back()).toBe(true);
    expect(barOf(v).hidden).toBe(true);
    await tap(v, 'E');
    v.dispose();
    await flush();
    expect([mic.asked, mic.stopped, uploads.length]).toEqual([4, 4, 0]);
  });

  it('cancelled before the microphone answered: its stream is let go', async () => {
    let grant;
    navigator.mediaDevices.getUserMedia = () => new Promise((r) => { grant = () => r({ getTracks: () => [{ stop: () => mic.stopped++ }] }); });
    choose({ being: 'e', chat: 'app:egpt' });
    const v = await view();
    await tap(v, 'E');
    click(by(v, 'Discard recording'));
    expect(barOf(v).hidden).toBe(true);
    grant();
    await flush();
    expect([mic.stopped, uploads.length]).toEqual([1, 0]);
  });

  it('a chat not known here is asked for; with no answer the recording ends and says why', async () => {
    choose({ being: 'wren' });
    const v = await view();
    await tap(v, 'Wren');
    await send(v);
    expect(posts).toEqual([{ being: 'wren' }]);
    expect(uploads.map((u) => u.chat)).toEqual(['app:wren-own']);
    chatAnswer = () => { throw new TypeError('offline'); };
    await tap(v, 'Wren');
    expect([barOf(v).hidden, err.hidden, mic.stopped, uploads.length]).toEqual([true, false, 2, 1]);
    expect(err.textContent).toContain('no answer from the server');
  });

  it('with the node away the note waits and goes once it answers; refused, it says so with a way to the chat', async () => {
    choose({ being: 'e', chat: 'app:egpt' });
    const v = await view();
    uploadAnswer = () => { throw new TypeError('offline'); };
    await tap(v, 'E');
    await send(v);
    expect(said(v)).toBe('The voice note to E is sent when the node answers.');
    uploadAnswer = null;
    window.dispatchEvent(new Event('egpt-back'));
    await flush();
    expect(uploads.map((u) => u.headers['X-Id'])).toEqual([uploads[0].headers['X-Id'], uploads[0].headers['X-Id']]);
    expect(said(v)).toBe('Sent to E');
    uploadAnswer = () => json({ error: 'no such chat' }, 404);
    await tap(v, 'E');
    await send(v);
    expect(said(v)).toBe('Not sent to E: No such chat.');
    // still said when the list is opened again
    v.dispose();
    const again = await view();
    expect(said(again)).toBe('Not sent to E: No such chat.');
  });

  it('a refused microphone is said plainly; a browser that cannot record has no button', async () => {
    choose({ being: 'e', chat: 'app:egpt' });
    mic.refuse = true;
    const v = await view();
    await tap(v, 'E');
    expect(err.textContent).toBe('Microphone permission was refused. Allow it for this page to record.');
    expect([barOf(v).hidden, fabOf(v).hidden]).toEqual([true, false]);
    v.dispose();
    vi.stubGlobal('MediaRecorder', undefined);
    expect(buttons(await view())).toHaveLength(0);
  });
});

describe('New chat', () => {
  const rows = (v) => v.el.all((e) => e.className === 'item');

  it('a microphone on each being\'s row, none on a person\'s; the same bar and note; the row still opens the chat', async () => {
    const v = await view('newChatView');
    expect(rows(v).map((r) => r.find((e) => e.className === 'rowmic')?.['aria-label'])).toEqual(['Record a voice note to E', 'Record a voice note to Wren']);
    expect(v.el.all((e) => e.className === 'rowmic')).toHaveLength(2);
    expect(rows(v)[0].find((e) => e.tagName === 'a').href).toBe('#/new/e');
    await tap(v, 'E');
    expect(barOf(v).hidden).toBe(false);
    expect(v.back()).toBe(true);
    await tap(v, 'E');
    await send(v);
    expect(uploads.map((u) => u.chat)).toEqual(['app:e-own']);
    expect(said(v)).toBe('Sent to E');
    expect(loc.replace).not.toHaveBeenCalled();
  });

  it('another node\'s being has none; a guest\'s rows have one and no pin', async () => {
    native = { nodeBeings: () => JSON.stringify([{ node: 'kg', here: true, beings: [] }, { node: 'zz', here: false, beings: [{ handle: 'far' }] }]), openBeing() {} };
    const v = await view('newChatView');
    expect(v.el.all((e) => e.className === 'rowmic')).toHaveLength(2);
    v.dispose();
    native = undefined; role = 'guest';
    const g = await view('newChatView');
    expect(g.el.all((e) => e.className === 'rowmic')).toHaveLength(2);
    expect(g.el.all((e) => e.className === 'pin')).toHaveLength(0);
  });
});

describe('the settings card', () => {
  it('each being on or off, kept on the device; on makes its own chat first, and stays off if that fails', async () => {
    const { voiceButtonsCard, voiceButtons } = await import('../src/bridges/app-ui/voicebuttons.js');
    const card = voiceButtonsCard(beings);
    const toggle = (h) => card.find((e) => e['data-voice'] === h);
    expect([toggle('e')['aria-pressed'], toggle('e')['aria-label']]).toEqual(['false', 'Voice button for E']);
    click(toggle('e'));
    await flush();
    expect(voiceButtons()).toEqual([{ being: 'e', chat: 'app:e-own' }]);
    expect(toggle('e')['aria-pressed']).toBe('true');
    click(toggle('e'));
    await flush();
    expect(voiceButtons()).toEqual([]);
    chatAnswer = () => json({ error: 'no such being on this node' }, 404);
    click(toggle('wren'));
    await flush();
    expect([voiceButtons().length, toggle('wren')['aria-pressed'], err.hidden]).toEqual([0, 'false', false]);
  });
});
