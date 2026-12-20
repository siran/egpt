// app-ui-voice.test.mjs — the composer's voice recorder (src/bridges/app-ui/voice.js): hold to record, release sends, slide left cancels,
// slide up locks (🗑 / ⏹ preview / ➤), a tap only hints.
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) { super(); Object.assign(this, { tagName: tag, kids: [], hidden: false, className: '', textContent: '' }); }
  classList = { toggle: (c, on) => { const s = new Set(this.className.split(' ').filter(Boolean)); if (on) s.add(c); else s.delete(c); this.className = [...s].join(' '); } };
  setAttribute(k, v) { this[k] = v; }
  removeAttribute(k) { delete this[k]; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = k; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
}
class FakeRecorder {
  constructor() { this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['abc']) }); this.onstop(); }
}
const flush = () => new Promise((r) => setImmediate(r));
const ptr = (type, x = 0, y = 0) => Object.assign(new Event(type), { clientX: x, clientY: y, pointerId: 1, button: 0 });

let onVoice, v, now, mic;
const btn = (label) => v.el.find((e) => e.tagName === 'button' && e['aria-label'] === label);
const mic_ = () => btn('Record a voice note');
const press = async () => { mic_().dispatchEvent(ptr('pointerdown', 200, 200)); await flush(); };
const move = (dx, dy) => mic_().dispatchEvent(ptr('pointermove', 200 + dx, 200 + dy));
const release = () => mic_().dispatchEvent(ptr('pointerup', 200, 200));
const hint = () => v.el.find((e) => e.className === 'rechint').textContent;
const holdLong = async () => { await press(); now += 1000; };

beforeEach(async () => {
  vi.resetModules();
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  mic = { stopped: 0 };
  vi.stubGlobal('document', Object.assign(new EventTarget(), { createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: () => new El('div') }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => mic.stopped++ }] }) } });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  onVoice = vi.fn();
  const { recorder } = await import('../src/bridges/app-ui/voice.js');
  v = recorder({ onVoice });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('voice recorder', () => {
  it('hold then release sends once, no preview', async () => {
    await holdLong();
    expect(hint()).toBe('‹ slide to cancel');
    release();
    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(onVoice.mock.calls[0][0]).toBeInstanceOf(File);
    expect(btn('Send the voice note').hidden).toBe(true);
    expect(mic_().hidden).toBe(false);
    expect(v.el.className).not.toContain('previewing');
  });

  it('sliding left past the threshold cancels: nothing sent, even on release', async () => {
    await holdLong();
    move(-79, 0);
    expect(onVoice).not.toHaveBeenCalled();
    expect(v.el.className).toContain('recording');
    move(-80, 0);
    release();
    expect(onVoice).not.toHaveBeenCalled();
    expect(v.el.className).not.toContain('recording');
    expect(mic.stopped).toBe(1);
  });

  it('sliding up locks: release keeps recording, ➤ sends', async () => {
    await holdLong();
    move(0, -60);
    release();
    expect(mic_().hidden).toBe(true);
    expect(btn('Discard recording').hidden).toBe(false);
    expect(btn('Discard recording').kids[0]['data-icon']).toBe('trash-2');
    expect(onVoice).not.toHaveBeenCalled();
    btn('Send the voice note').dispatchEvent(new Event('click'));
    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(mic_().hidden).toBe(false);
  });

  it('locked 🗑 discards', async () => {
    await holdLong();
    move(0, -70);
    release();
    btn('Discard recording').dispatchEvent(new Event('click'));
    expect(onVoice).not.toHaveBeenCalled();
    expect(v.el.className).not.toContain('recording');
    expect(mic_().hidden).toBe(false);
  });

  it('locked ⏹ stops into the preview; only ➤ then sends, ✕ drops', async () => {
    await holdLong();
    move(0, -70);
    release();
    btn('Stop recording').dispatchEvent(new Event('click'));
    expect(onVoice).not.toHaveBeenCalled();
    expect(v.el.className).toContain('previewing');
    expect(btn('Discard recording').kids[0]['data-icon']).toBe('x');
    btn('Send the voice note').dispatchEvent(new Event('click'));
    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(v.el.className).not.toContain('previewing');
    await holdLong(); move(0, -70); release();
    btn('Stop recording').dispatchEvent(new Event('click'));
    btn('Discard recording').dispatchEvent(new Event('click'));
    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(v.el.className).not.toContain('previewing');
  });

  it('a quick tap sends nothing and shows "Hold to record"', async () => {
    await press();
    now += 100;
    release();
    expect(onVoice).not.toHaveBeenCalled();
    expect(hint()).toBe('Hold to record');
    expect(v.el.className).not.toContain('recording');
  });

  it('pointercancel cancels', async () => {
    await holdLong();
    mic_().dispatchEvent(ptr('pointercancel'));
    expect(onVoice).not.toHaveBeenCalled();
    expect(v.el.className).not.toContain('recording');
  });

  it('permission answering after the finger is up: no send, no recording, microphone released', async () => {
    let grant;
    navigator.mediaDevices.getUserMedia = () => new Promise((r) => { grant = () => r({ getTracks: () => [{ stop: () => mic.stopped++ }] }); });
    mic_().dispatchEvent(ptr('pointerdown', 200, 200));
    now += 2000;
    release();
    grant();
    await flush();
    expect(onVoice).not.toHaveBeenCalled();
    expect(v.el.className).not.toContain('recording');
    expect(mic.stopped).toBe(1);
  });

  it('the recorder sits at the row end and the preview row fits (player shrinks, ✕ and ➤ stay)', () => {
    const css = readFileSync(new URL('../src/bridges/app-ui/app.css', import.meta.url), 'utf8');
    expect(css).toContain('.compose-row:has(.recorder.previewing, .recorder.recording) > :not(.recorder) { display: none; }');
    expect(css).toMatch(/\.recorder audio \{ flex: 1; min-width: 0;/);
    expect(css).toMatch(/\.recorder \.icon \{ flex: none; \}/);
    expect(css).toMatch(/\.recorder \.recbtn \{ touch-action: none;/);
  });
});
