// audio-ready.js — voice notes are on the device before the tap: the small ones on screen or near it, newest first,
// a few at a time, kept in a bounded cache so they also play offline. Bigger ones stream by range when tapped.
// A tapped note still streaming has the link to itself.
const CACHE = 'egpt-audio';
export const SMALL_BYTES = 1.5 * 1024 * 1024;
export const KEEP_BYTES = 40 * 1024 * 1024, KEEP = 400;
export const AT_ONCE = 2;   // the node's live streams hold connections too
const NEAR = '800px 0px';

const openCache = () => Promise.resolve(globalThis.caches?.open(CACHE)).catch(() => null);

// Oldest kept goes first.
async function prune(cache) {
  const keys = await cache.keys();
  let bytes = 0, count = 0;
  for (const k of keys.slice().reverse()) {
    bytes += Number((await cache.match(k))?.headers.get('content-length')) || 0;
    if (++count > KEEP || bytes > KEEP_BYTES) await cache.delete(k);
  }
}

// root: what the players scroll in. → { watch(audio, { url, size, order }), dispose() }
export function audioReady({ root }) {
  if (typeof IntersectionObserver !== 'function' || typeof URL.createObjectURL !== 'function') return { watch() {}, dispose() {} };
  const items = new Map();   // audio element → item
  const tapped = new Set();   // waiting for their sound
  let busy = 0, gone = false;

  const release = (a, url) => {
    if (a.paused) return URL.revokeObjectURL(url);
    const later = () => URL.revokeObjectURL(url);   // it plays on after the chat closed
    a.addEventListener('pause', later, { once: true });
  };

  // A note already started keeps the stream it has.
  function use(item, blob) {
    const a = item.el;
    item.done = true;
    observer.unobserve(a);
    if (gone || !a.paused || a.currentTime > 0) return;
    item.local = URL.createObjectURL(blob);
    a.preload = 'auto';
    a.src = item.local;
  }

  async function load(item) {
    const cache = await openCache();
    const had = await cache?.match(item.url);
    if (had) return use(item, await had.blob());
    if (globalThis.navigator?.connection?.saveData) { item.failed = true; return; }
    if (tapped.size) return;
    item.ctl = new AbortController();
    const r = await fetch(item.url, { credentials: 'same-origin', priority: 'low', signal: item.ctl.signal });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const blob = await r.blob();
    if (cache) {
      try {
        await cache.put(item.url, new Response(blob, { headers: { 'Content-Type': r.headers.get('content-type') ?? 'audio/ogg', 'Content-Length': String(blob.size) } }));
        await prune(cache);
      } catch { /* full or blocked: ready for this page only */ }
    }
    use(item, blob);
  }

  function pump() {
    if (gone || document.hidden || tapped.size) return;
    const due = [...items.values()].filter((x) => x.near && !x.done && !x.busy && !x.failed).sort((a, b) => b.order - a.order);
    for (const item of due.slice(0, Math.max(0, AT_ONCE - busy))) {
      item.busy = true;
      busy++;
      load(item).catch(() => { item.failed = !item.ctl?.signal.aborted; }).finally(() => { item.busy = false; busy--; pump(); });
    }
  }

  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const item = items.get(e.target);
      if (!item) continue;
      item.near = e.isIntersecting;
      if (item.near) item.failed = false;   // seen again: tried again
    }
    pump();
  }, { root, rootMargin: NEAR });
  const again = () => { for (const item of items.values()) item.failed = false; pump(); };
  document.addEventListener('visibilitychange', again);
  window.addEventListener('egpt-back', again);

  return {
    watch(el, { url, size, order = 0 }) {
      el.addEventListener('play', () => {
        if (items.get(el)?.local) return;
        tapped.add(el);
        for (const item of items.values()) if (item.busy) item.ctl?.abort();
      });
      for (const type of ['playing', 'pause', 'error']) el.addEventListener(type, () => { if (tapped.delete(el)) pump(); });
      if (!(size > 0 && size <= SMALL_BYTES)) return;
      items.set(el, { el, url, order });
      observer.observe(el);
    },
    dispose() {
      gone = true;
      for (const item of items.values()) item.ctl?.abort();
      observer.disconnect();
      document.removeEventListener('visibilitychange', again);
      window.removeEventListener('egpt-back', again);
      for (const { el, local } of items.values()) if (local) release(el, local);
      items.clear();
    },
  };
}
