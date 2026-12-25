// sw.js — the web UI's offline copy: the page's files and the last answer of every GET under /app/, served when the node
// does not answer. Network first: a cached answer only stands in for a failed (or slow) one, and carries the time it was
// fetched in X-Egpt-Cached-At (offline.js shows it). Not kept: event streams, files, searches, anything but GET.
// A page opened from the copy (the node did not answer in NAV_MS) takes its other files from the copy at once.
const VERSION = 'v1';
const CACHE = `egpt-ui-${VERSION}`;
const SLOW_MS = 6000, NAV_MS = 2000;
const KEEP = 300;   // of each: chats' messages, and every other read
const AT = 'x-egpt-cached-at';

const kept = (url) => {
  const u = new URL(url);
  if (!u.pathname.startsWith('/app/') || u.pathname === '/app/ui/session') return null;
  if (u.pathname.startsWith('/app/ui/')) return 'shell';
  if (/\/events$/.test(u.pathname) || u.pathname.startsWith('/app/files/') || u.pathname === '/app/folder/file') return null;
  if (u.pathname === '/app/search') return null;   // offline, the page searches the messages it has
  if (Number(u.searchParams.get('since') ?? 0) > 0) return null;   // catch-ups: nothing to show offline
  return 'data';
};

// The files the page loads: index.html, then every module it imports, found in the source.
async function precache() {
  const cache = await caches.open(CACHE);
  const todo = ['./', './app.css', './app.js'], seen = new Set();
  while (todo.length) {
    const path = todo.pop(), url = new URL(path, self.registration.scope).href;
    if (seen.has(url)) continue;
    seen.add(url);
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    await cache.put(url, r.clone());
    if (url.endsWith('.js')) for (const m of (await r.text()).matchAll(/(?:from|import)\s*\(?\s*['"]\.\/([\w.-]+\.js)['"]/g)) todo.push(`./${m[1]}`);
  }
}

self.addEventListener('install', (e) => { e.waitUntil(precache().then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('egpt-ui-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const isMessages = (url) => new URL(url).pathname.endsWith('/messages');

// r: a clone taken before the page got the answer (a body the page has read cannot be cloned).
async function store(req, r, kind) {
  const cache = await caches.open(CACHE);
  if (kind === 'data') {
    const headers = new Headers(r.headers);
    headers.set(AT, String(Date.now()));
    await cache.put(req.url, new Response(await r.blob(), { status: r.status, headers }));
    const old = (await cache.keys()).filter((k) => !new URL(k.url).pathname.startsWith('/app/ui/') && isMessages(k.url) === isMessages(req.url));
    for (const k of old.slice(0, Math.max(0, old.length - KEEP))) await cache.delete(k);
  } else await cache.put(req.url, r);
}

let fromCopy = false;   // the page on screen was opened from the copy

async function answer(e, kind) {
  const req = e.request;
  const cache = await caches.open(CACHE);
  const had = await cache.match(req.url);
  const live = req.headers.has('x-egpt-live');
  const page = req.mode === 'navigate';
  if (page) fromCopy = false;
  let storing;
  const net = fetch(req).then((r) => { if (r.ok) storing = store(req, r.clone(), kind); return r; });
  e.waitUntil(net.then(() => storing, () => {}));
  if (!had || live) return net;
  if (fromCopy && kind === 'shell') return had;
  const slow = new Promise((resolve) => setTimeout(() => resolve(null), page ? NAV_MS : SLOW_MS));
  try {
    const r = await Promise.race([net, slow]);
    if (r && r.status < 500) return r;
  } catch { /* no answer: the copy */ }
  if (page) fromCopy = true;
  return had;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range') || new URL(req.url).origin !== self.location.origin) return;
  const kind = kept(req.url);
  if (kind) e.respondWith(answer(e, kind));
});
