// app-ui-voice.test.mjs — the composer's voice recorder (src/bridges/app-ui/voice.js): stopping leaves a preview; only ➤ sends.
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) { super(); Object.assign(this, { tagName: tag, kids: [], hidden: false, className: '', textContent: '' }); }
  classList = { toggle: (c, on) => { const s = new Set(this.className.split(' ').filter(Boolean)); if (on) s.add(c); else s.delete(c); this.className = [...s].join(' '); } };
  setAttribute(k, v) { this[k] = v; }
  removeAttribute(k) { delete this[k]; }
  append(...k) { this.kids.push(...k); }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  find(p) { return this.all(p)[0] ?? null; }
}
class FakeRecorder {
  constructor() { this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['abc']) }); this.onstop(); }
}
const flush = () => new Promise((r) => setImmediate(r));

let onVoice, v;
const btn = (label) => v.el.find((e) => e.tagName === 'button' && e['aria-label'] === label);
beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('document', Object.assign(new EventTarget(), { createElement: (t) => new El(t), getElementById: () => new El('div') }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  onVoice = vi.fn();
  const { recorder } = await import('../src/bridges/app-ui/voice.js');
  v = recorder({ onVoice });
  btn('Record a voice note').dispatchEvent(new Event('pointerdown'));
  await flush();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const stopTap = () => { vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);   // a tap, not the start press
  const b = btn('Stop recording'); b.dispatchEvent(new Event('pointerdown')); b.dispatchEvent(new Event('pointerup')); b.dispatchEvent(new Event('click')); };

describe('voice recorder', () => {
  it('stopping shows a preview and sends nothing', () => {
    stopTap();
    expect(onVoice).not.toHaveBeenCalled();
    expect(btn('Send the voice note').hidden).toBe(false);
    expect(btn('Discard recording').hidden).toBe(false);
  });

  it('➤ sends once, then the recorder is back to idle', () => {
    stopTap();
    btn('Send the voice note').dispatchEvent(new Event('click'));
    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(onVoice.mock.calls[0][0]).toBeInstanceOf(File);
    expect(btn('Send the voice note').hidden).toBe(true);
    expect(btn('Record a voice note').hidden).toBe(false);
  });

  it('✕ on the preview drops it', () => {
    stopTap();
    btn('Discard recording').dispatchEvent(new Event('click'));
    expect(onVoice).not.toHaveBeenCalled();
    expect(btn('Send the voice note').hidden).toBe(true);
  });

  it('✕ while recording drops it', () => {
    btn('Discard recording').dispatchEvent(new Event('click'));
    expect(onVoice).not.toHaveBeenCalled();
    expect(btn('Send the voice note').hidden).toBe(true);
  });

  it('while previewing the recorder is marked, and app.css hides the rest of the composer row for that mark', async () => {
    const again = async () => { btn('Record a voice note').dispatchEvent(new Event('pointerdown')); await flush(); stopTap(); };
    const previewing = () => v.el.className.split(' ').includes('previewing');
    expect(previewing()).toBe(false);
    stopTap();
    expect(previewing()).toBe(true);
    btn('Discard recording').dispatchEvent(new Event('click'));
    expect(previewing()).toBe(false);
    await again();
    btn('Send the voice note').dispatchEvent(new Event('click'));
    expect(previewing()).toBe(false);
    await again();
    v.dispose();
    expect(previewing()).toBe(false);
    expect(readFileSync(new URL('../src/bridges/app-ui/app.css', import.meta.url), 'utf8'))
      .toContain('.compose-row:has(.recorder.previewing) > :not(.recorder) { display: none; }');
  });
});
