// app-ui-audio.test.mjs — audio in the web UI's chat (src/bridges/app-ui/chat.js), on a small fake DOM: an inline player kept
// across redraws, the voice note's transcript toggle, chained playback.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    this.paused = true;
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
  play() { this.plays = (this.plays ?? 0) + 1; this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
  pause() { this.paused = true; }
  getBoundingClientRect() { return { top: 0 }; }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { if (this.tagName === 'svg') return `[${this['data-icon']}]`; return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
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
const voice = (seq, more = {}) => line(seq, 'e', '', { file: { id: `f${seq}`, name: `v${seq}.ogg`, size: 10, mime: 'audio/ogg', ready: true }, ...more });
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
  const audio = (row) => row.find((e) => e.tagName === 'audio');
  return { v, rows, audio, md: (row) => row.find((e) => e.className === 'md')?.innerHTML ?? null, toggle: (row) => row.find((e) => e.className === 'transcript') };
}


describe('audio in the chat', () => {
  it('an audio file shows an inline player; another file keeps its card', async () => {
    const { v, rows, audio } = await open([voice(1), line(2, 'e', '', { file: { id: 'f2', name: 'a.zip', size: 5, mime: 'application/zip', ready: true } })]);
    const a = audio(rows()[0]);
    expect([a.controls, a.preload, a.src]).toEqual(['', 'none', '/app/files/f1']);
    expect(audio(rows()[1])).toBeNull();
    expect(rows()[1].find((e) => e.className === 'filecard')).toBeTruthy();
    v.dispose();
  });

  it('a small note on screen is fetched before the tap, and a tap with nothing to play yet shows it is loading', async () => {
    const seen = [];
    vi.stubGlobal('IntersectionObserver', class { constructor(f) { this.f = f; seen.push(this); } observe(e) { this.el = e; } unobserve() {} disconnect() {} });
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:1', revokeObjectURL() {} }));
    routes['/app/files/f1'] = 'OggS';
    const { v, rows, audio } = await open([voice(1)]);
    const a = audio(rows()[0]);
    a.paused = true; a.currentTime = 0; a.readyState = 0;
    a.dispatchEvent(new Event('play'));
    expect(a.classList.contains('loading')).toBe(true);
    a.dispatchEvent(new Event('playing'));
    expect(a.classList.contains('loading')).toBe(false);
    seen[0].f([{ target: a, isIntersecting: true }]);
    await flush();
    expect([a.preload, a.src]).toEqual(['auto', 'blob:1']);
    v.dispose();
  });

  it('a voice note transcript is open by default, folds on a tap, and both it and the player survive a redraw', async () => {
    const { v, rows, audio, md, toggle } = await open([voice(1, { text: 'hola mundo', transcript: true })]);
    const a = audio(rows()[0]);
    expect(md(rows()[0])).toContain('hola mundo');
    expect(toggle(rows()[0]).text()).toBe('transcript [chevron-down]');
    toggle(rows()[0]).dispatchEvent(new Event('click'));
    expect(md(rows()[0])).toBeNull();
    expect(toggle(rows()[0]).text()).toBe('transcript [chevron-right]');
    streams[0].onmessage({ data: JSON.stringify(voice(1, { seq: 2, text: 'hola mundo', transcript: true, reactions: [{ emoji: '👀', by: 'e' }] })) });
    expect(audio(rows()[0])).toBe(a);
    expect(md(rows()[0])).toBeNull();
    toggle(rows()[0]).dispatchEvent(new Event('click'));
    expect(md(rows()[0])).toContain('hola mundo');
    expect(toggle(rows()[0]).text()).toBe('transcript [chevron-down]');
    v.dispose();
  });

  it('a caption on an audio file without transcript is plain text', async () => {
    const { v, rows, md, toggle } = await open([voice(1, { text: 'listen to this' })]);
    expect(md(rows()[0])).toContain('listen to this');
    expect(toggle(rows()[0])).toBeNull();
    v.dispose();
  });

  it('an ended audio starts the next audio below; a text nothing can read (no voice) is passed over', async () => {
    const { v, rows, audio } = await open([voice(1), voice(2), voice(3), line(4, 'e', 'text'), voice(5)]);
    const [a1, a2, a3, , a5] = rows().map(audio);
    a1.dispatchEvent(new Event('ended'));
    expect([a2.plays, a3.plays]).toEqual([1, undefined]);
    a2.dispatchEvent(new Event('ended'));
    expect(a3.plays).toBe(1);
    a3.dispatchEvent(new Event('ended'));
    expect(a5.plays).toBe(1);
    v.dispose();
  });

  it('a next audio the engine will not start without a tap stops the chain quietly; another failure is shown', async () => {
    const { v, rows, audio } = await open([voice(1), voice(2)]);
    const [a1, a2] = rows().map(audio), bar = document.getElementById('error');
    bar.hidden = true;
    for (const [name, hidden] of [['NotAllowedError', true], ['AbortError', true], ['NotSupportedError', false]]) {
      a2.play = vi.fn(() => Promise.reject(Object.assign(new Error(name), { name })));
      a1.dispatchEvent(new Event('ended'));
      await flush();
      expect(a2.play).toHaveBeenCalledTimes(1);
      expect([name, bar.hidden]).toEqual([name, hidden]);
    }
    v.dispose();
  });

  it('playing one pauses another that was playing', async () => {
    const { v, rows, audio } = await open([voice(1), voice(2)]);
    const [a1, a2] = rows().map(audio);
    a1.play();
    a2.play();
    expect([a1.paused, a2.paused]).toEqual([true, false]);
    v.dispose();
  });

  describe('read aloud', () => {
    const readAloud = (v, row) => {
      row.find((e) => e.className === 'more').dispatchEvent(new Event('click'));
      return v.el.find((e) => e.className === 'pressmenu').all((e) => e.tagName === 'button').find((b) => b.kids.at(-1).text?.() === 'Read aloud');
    };
    const native = () => { const speak = vi.fn(), stopSpeaking = vi.fn(); window.egptNative = { speak, stopSpeaking }; return { speak, stopSpeaking }; };

    it('speaks the plain text through egptNative; its end plays the next audio; audio ending speaks the next text', async () => {
      const { speak, stopSpeaking } = native();
      const { v, rows, audio } = await open([line(1, 'e', '**Hello** [site](http://x.y) there'), voice(2), line(3, 'e', 'after')]);
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      expect(speak).toHaveBeenCalledTimes(1);
      const [words, token] = speak.mock.calls[0];
      expect(words).toBe('Hello site there');
      window.egptSpoken('stale');
      expect(audio(rows()[1]).plays).toBeUndefined();
      window.egptSpoken(token);
      expect(audio(rows()[1]).plays).toBe(1);
      expect(stopSpeaking).not.toHaveBeenCalled();
      audio(rows()[1]).dispatchEvent(new Event('ended'));
      expect(speak).toHaveBeenCalledTimes(2);
      expect(speak.mock.calls[1][0]).toBe('after');
      window.egptSpoken(speak.mock.calls[1][1]);
      expect(speak).toHaveBeenCalledTimes(2);   // the last: it stops
      v.dispose();
    });

    it('playing audio stops the speech, and a voice note transcript is not offered', async () => {
      const { speak, stopSpeaking } = native();
      const { v, rows, audio } = await open([line(1, 'e', 'hi'), voice(2, { text: 'spoken words', transcript: true })]);
      expect(readAloud(v, rows()[1])).toBeUndefined();
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      audio(rows()[1]).play();
      expect(stopSpeaking).toHaveBeenCalledTimes(1);
      window.egptSpoken(speak.mock.calls[0][1]);
      expect(audio(rows()[1]).plays).toBe(1);   // the stale end did not chain
      v.dispose();
    });

    it('falls back to speechSynthesis, and leaving the chat stops it', async () => {
      const spoken = [];
      window.speechSynthesis = { speak: vi.fn((u) => spoken.push(u)), cancel: vi.fn() };
      vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(t) { this.text = t; } });
      const { v, rows, audio } = await open([line(1, 'e', 'one'), voice(2)]);
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      expect(spoken[0].text).toBe('one');
      spoken[0].onend();
      expect(audio(rows()[1]).plays).toBe(1);
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      v.dispose();
      expect(window.speechSynthesis.cancel).toHaveBeenCalled();
    });

    it('marks the row being read and shows ⏹, which stops it; the end clears both', async () => {
      const { speak, stopSpeaking } = native();
      const { v, rows } = await open([line(1, 'e', 'one'), line(2, 'e', 'two')]);
      const stop = () => v.el.find((e) => e.className === 'stopspeech');
      expect(stop().hidden).not.toBe(false);   // (the fake DOM keeps the attribute as '')
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      expect(rows()[0].classList.contains('reading')).toBe(true);
      expect(stop().hidden).toBeFalsy();
      stop().dispatchEvent(new Event('click'));
      expect(stopSpeaking).toHaveBeenCalledTimes(1);
      expect(rows()[0].classList.contains('reading')).toBe(false);
      expect(stop().hidden).toBeTruthy();
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      window.egptSpoken(speak.mock.calls[1][1]);   // chains to the second
      expect(rows()[0].classList.contains('reading')).toBe(false);
      expect(rows()[1].classList.contains('reading')).toBe(true);
      window.egptSpoken(speak.mock.calls[2][1]);
      expect(rows()[1].classList.contains('reading')).toBe(false);
      expect(stop().hidden).toBeTruthy();
      v.dispose();
    });

    it('passes over what is neither played nor read: image-only, code-only, work notices', async () => {
      const { speak } = native();
      const { v, rows } = await open([line(1, 'e', 'first'),
        line(2, 'e', '', { file: { id: 'p', name: 'p.png', mime: 'image/png', ready: true } }),
        line(3, 'e', '```\ncode only\n```'), line(4, 'e', 'working', { kind: 'work' }), line(5, 'e', 'last')]);
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      window.egptSpoken(speak.mock.calls[0][1]);
      expect(speak).toHaveBeenCalledTimes(2);
      expect(speak.mock.calls[1][0]).toBe('last');
      v.dispose();
    });

    it('a message no longer in the list (its audio replaced) stops the chain instead of starting from the top', async () => {
      const { speak } = native();
      const { v, rows, audio } = await open([line(1, 'e', 'top'), voice(2), line(3, 'e', 'below')]);
      const a2 = audio(rows()[1]);
      streams[0].onmessage({ data: JSON.stringify(voice(2, { seq: 4, file: { id: 'other', name: 'o.ogg', size: 1, mime: 'audio/ogg', ready: true } })) });
      a2.dispatchEvent(new Event('ended'));
      expect(speak).not.toHaveBeenCalled();
      v.dispose();
    });

    it('egptSpoken(token, false) stops the chain, clears the mark and says so', async () => {
      const { speak } = native();
      const { v, rows } = await open([line(1, 'e', 'one'), line(2, 'e', 'two')]);
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      window.egptSpoken(speak.mock.calls[0][1], false);
      expect(speak).toHaveBeenCalledTimes(1);
      expect(rows()[0].classList.contains('reading')).toBe(false);
      expect(v.el.find((e) => e.className === 'stopspeech').hidden).toBeTruthy();
      v.dispose();
    });

    it('the browser voice: onerror is a failure, onend continues', async () => {
      const spoken = [];
      window.speechSynthesis = { speak: vi.fn((u) => spoken.push(u)), cancel: vi.fn() };
      vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(t) { this.text = t; } });
      const { v, rows } = await open([line(1, 'e', 'one'), line(2, 'e', 'two')]);
      readAloud(v, rows()[0]).dispatchEvent(new Event('click'));
      spoken[0].onerror();
      expect(spoken).toHaveLength(1);
      expect(rows()[0].classList.contains('reading')).toBe(false);
      v.dispose();
    });

    it('no menu item with neither engine', async () => {
      const { v, rows } = await open([line(1, 'e', 'one')]);
      expect(readAloud(v, rows()[0])).toBeUndefined();
      v.dispose();
    });
  });
});
