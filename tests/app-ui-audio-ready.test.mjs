// app-ui-audio-ready.test.mjs — voice notes fetched before the tap (app-ui/audio-ready.js), with a fake observer,
// cache storage and network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { audioReady, SMALL_BYTES, KEEP, AT_ONCE } from '../src/bridges/app-ui/audio-ready.js';

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
let observers, asked, held, cache, doc, urls;

const audio = () => Object.assign(new EventTarget(), { paused: true, currentTime: 0, preload: 'none', src: '' });
const answer = (n = 4) => new Response(new Blob([new Uint8Array(n)]), { headers: { 'Content-Type': 'audio/ogg' } });

beforeEach(() => {
  observers = []; asked = []; held = []; urls = [];
  const m = new Map();
  cache = { m, put: async (k, r) => { m.delete(k); m.set(k, r); }, match: async (k) => m.get(k.url ?? k)?.clone(), keys: async () => [...m.keys()].map((url) => ({ url })), delete: async (k) => m.delete(k.url ?? k) };
  doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('navigator', { connection: { saveData: false } });
  vi.stubGlobal('caches', { open: async () => cache });
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => `blob:${urls.push('made')}`, revokeObjectURL: (u) => urls.push(`revoked ${u}`) }));
  vi.stubGlobal('IntersectionObserver', class { constructor(f) { this.f = f; this.seen = new Set(); observers.push(this); } observe(e) { this.seen.add(e); } unobserve(e) { this.seen.delete(e); } disconnect() { this.seen.clear(); } });
  vi.stubGlobal('fetch', vi.fn((url) => { asked.push(url); return new Promise((resolve) => held.push(() => resolve(answer()))); }));
});
afterEach(() => vi.unstubAllGlobals());

const near = (els, on = true) => observers[0].f(els.map((target) => ({ target, isIntersecting: on })));
const release = async () => { while (held.length) held.shift()(); await flush(); };
function notes(n, size = 30_000) {
  const ready = audioReady({ root: {} });
  const els = Array.from({ length: n }, (_, i) => { const a = audio(); ready.watch(a, { url: `/app/files/f${i}`, size, order: i }); return a; });
  return { ready, els };
}

describe('audio-ready', () => {
  it('those near the screen are fetched, newest first, a few at a time; then the player holds its bytes', async () => {
    const { els } = notes(5);
    await flush();
    expect(asked).toEqual([]);
    near(els.slice(1, 5));
    await flush();
    expect(asked).toEqual(['/app/files/f4', '/app/files/f3'].slice(0, AT_ONCE));
    await release();
    await release();
    expect(asked).toEqual(['/app/files/f4', '/app/files/f3', '/app/files/f2', '/app/files/f1']);
    expect(els.map((a) => [a.preload, a.src.startsWith('blob:')])).toEqual([['none', false], ...Array(4).fill(['auto', true])]);
    expect(cache.m.size).toBe(4);
  });

  it('a big one streams on tap; nothing while the page is hidden or the connection saves data', async () => {
    const big = notes(1, SMALL_BYTES + 1);
    expect(observers[0].seen.size).toBe(0);
    big.ready.dispose();
    observers = [];
    const { els } = notes(2);
    doc.hidden = true;
    near(els);
    await flush();
    expect(asked).toEqual([]);
    navigator.connection.saveData = true;
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(asked).toEqual([]);
    navigator.connection.saveData = false;
    near(els);
    await flush();
    expect(asked).toHaveLength(2);
  });

  it('a tap with nothing held yet stops the fetching ahead until it sounds, a big one\'s too', async () => {
    const signals = [];
    fetch.mockImplementation((url, { signal }) => { asked.push(url); signals.push(signal); return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); held.push(() => resolve(answer())); }); });
    const { ready, els } = notes(3);
    const long = audio();
    ready.watch(long, { url: '/app/files/long', size: SMALL_BYTES + 1 });
    near(els);
    await flush();
    long.dispatchEvent(new Event('play'));
    await flush();
    expect([signals.map((s) => s.aborted), asked.length]).toEqual([[true, true], 2]);
    held = [];
    long.dispatchEvent(new Event('playing'));
    await flush();
    expect(asked).toHaveLength(4);
    await release();
    await release();
    expect(els.every((a) => a.src.startsWith('blob:'))).toBe(true);
  });

  it('a kept one needs no network, saving data or not', async () => {
    await cache.put('/app/files/f0', answer());
    navigator.connection.saveData = true;
    const { els } = notes(1);
    near(els);
    await flush();
    expect([asked, els[0].src]).toEqual([[], 'blob:1']);
  });

  it('a note already playing keeps its stream; a failed fetch is tried again when seen again', async () => {
    fetch.mockImplementationOnce(async (url) => { asked.push(url); throw new TypeError('down'); });
    const { els } = notes(1);
    near(els);
    await flush();
    expect(els[0].src).toBe('');
    near(els, false);
    els[0].paused = false;
    near(els);
    await flush();
    await release();
    expect([asked.length, els[0].src, cache.m.size]).toEqual([2, '', 1]);
  });

  it('the cache is bounded: the oldest go; leaving frees the object URLs', async () => {
    for (let i = 0; i < KEEP; i++) await cache.put(`/old/${i}`, new Response('', { headers: { 'Content-Length': '1' } }));
    const { ready, els } = notes(1);
    near(els);
    await flush();
    await release();
    expect([cache.m.size, cache.m.has('/old/0'), cache.m.has('/app/files/f0')]).toEqual([KEEP, false, true]);
    ready.dispose();
    expect(urls).toContain('revoked blob:1');
  });
});
