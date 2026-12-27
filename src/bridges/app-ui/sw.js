// sw.js — the web UI's offline copy. Pages come from the phone's copy, one version's set at a time, used only when
// complete; a newer version is taken at the next opening. GETs under /app/ are network first, the copy standing in.
const VERSION = 'v1';
const CACHE = `egpt-ui-${VERSION}`;
const SHELL = 'egpt-shell';   // { use: the set pages are served from, latest: the version the node last said }
const SLOW_MS = 6000, NAV_MS = 2000, TAP_MS = 10_000, RETRY_MS = 30_000;
const FILE_MS = 60_000;   // one file of a set: generous, or a slow link would never complete one
const KEEP = 300;
const PICS = 'egpt-pics', PICS_KEEP = 500;
const AT = 'x-egpt-cached-at';

const kept = (url) => {
  const u = new URL(url);
  if (!u.pathname.startsWith('/app/') || u.pathname === '/app/ui/session') return null;
  if (u.pathname.startsWith('/app/ui/')) return 'shell';
  if (u.pathname === '/app/avatar') return 'pic';
  if (/^\/app\/notes\/[^/]+\/files\//.test(u.pathname)) return null;
  if (/\/events$/.test(u.pathname) || u.pathname.startsWith('/app/files/') || u.pathname === '/app/folder/file') return null;
  if (u.pathname === '/app/search') return null;   // offline, the page searches the messages it has
  if (u.pathname === '/app/people') return null;
  if (u.pathname === '/app/config') return null;   // settings are never shown stale
  if (Number(u.searchParams.get('since') ?? 0) > 0) return null;   // catch-ups: nothing to show offline
  return 'data';
};

const at = (path) => new URL(path, self.registration.scope).href;
const setOf = (version) => `${SHELL}-${version}`;
const complete = async (name) => !!name && (await caches.keys()).includes(name) && !!(await (await caches.open(name)).match(at('__complete')));

let state = null;
async function read() {
  if (!state) {
    const r = await (await caches.open(SHELL)).match(at('__state'));
    const s = r ? await r.json() : { use: null, latest: null };
    state ??= s;
  }
  return state;
}
const write = async () => (await caches.open(SHELL)).put(at('__state'), new Response(JSON.stringify(state)));
async function note(version) {
  const s = await read();
  if (!version || s.latest === version) return;
  s.latest = version;
  await write();
}
async function use(name) {
  (await read()).use = name;
  await write();
  if (!building) await Promise.all((await caches.keys()).filter((k) => k.startsWith(`${SHELL}-`) && k !== name).map((k) => caches.delete(k)));
}

async function file(path) {
  const r = await fetch(at(path), { cache: 'no-store', signal: AbortSignal.timeout(FILE_MS) });
  if (!r.ok) throw new Error(`${at(path)}: HTTP ${r.status}`);
  return r;
}
// index.html and every module it imports, found in the source, marked complete last.
let building = null, failed = 0;
function build() {
  if (building) return building;
  const root = file('./');
  const done = (async () => { try {
    const page = await root;
    const version = page.headers.get('x-egpt-ui'), name = setOf(version ?? `at-${Date.now()}`);
    await note(name.slice(SHELL.length + 1));
    if (await complete(name)) return name;
    await caches.delete(name);
    const cache = await caches.open(name);
    await cache.put(at('./'), page);
    const seen = new Set();
    for (let todo = ['./app.css', './app.js']; todo.length;) {
      todo.forEach((p) => seen.add(p));
      const found = await Promise.all(todo.map(async (path) => {
        const r = await file(path);
        if (r.headers.get('x-egpt-ui') !== version) throw new Error(`${at(path)}: another version`);
        await cache.put(at(path), r.clone());
        return path.endsWith('.js') ? [...(await r.text()).matchAll(/(?:from|import)\s*\(?\s*['"]\.\/([\w.-]+\.js)['"]/g)].map((m) => `./${m[1]}`) : [];
      }));
      todo = [...new Set(found.flat())].filter((p) => !seen.has(p));
    }
    await cache.put(at('__complete'), new Response(name));
    return name;
  } catch (e) { failed = Date.now(); throw e; } finally { building = null; } })();
  building = { answered: root.then(() => true, () => false), done };
  return building;
}
const quietly = () => build().done.catch(() => {});

self.addEventListener('install', (e) => { e.waitUntil(build().done.then(use).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await Promise.all((await caches.keys()).filter((k) => k.startsWith('egpt-ui-') && k !== CACHE).map((k) => caches.delete(k)));
    const cache = await caches.open(CACHE);   // older workers kept the page's files among the answers
    for (const k of await cache.keys()) if (new URL(k.url).pathname.startsWith('/app/ui/')) await cache.delete(k);
    await self.clients.claim();
  })());
});

// Downloads the latest set if the node answers within NAV_MS and files arrive within TAP_MS, else serves the set in use.
async function openPage(e) {
  const s = await read();
  let name = s.latest ? setOf(s.latest) : s.use;
  if (!await complete(name)) {
    name = await complete(s.use) ? s.use : null;
    if (name) {
      const b = build();
      const within = (p, ms, late) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(late), ms))]);
      const done = b.done.catch(() => name);
      e.waitUntil(done);
      if (await within(b.answered, NAV_MS, false)) name = await within(done, TAP_MS, name);
    }
  }
  if (!name) {
    if (s.use) { s.use = null; await write(); }
    e.waitUntil(quietly());
    return fetch(e.request);
  }
  if (name !== s.use) await use(name);
  e.waitUntil(quietly());   // is this still the node's version?
  return (await caches.open(name)).match(at('./'));
}

async function pageFile(req) {
  const { use: name } = await read();
  return (name && await (await caches.open(name)).match(req.url)) || fetch(req);
}

const isMessages = (url) => new URL(url).pathname.endsWith('/messages');

// r: cloned before the page got the answer (a body already read cannot be cloned).
async function store(req, r) {
  const cache = await caches.open(CACHE);
  const headers = new Headers(r.headers);
  headers.set(AT, String(Date.now()));
  await cache.put(req.url, new Response(await r.blob(), { status: r.status, headers }));
  const old = (await cache.keys()).filter((k) => isMessages(k.url) === isMessages(req.url));
  for (const k of old.slice(0, Math.max(0, old.length - KEEP))) await cache.delete(k);
}

async function answer(e) {
  const req = e.request;
  const had = await (await caches.open(CACHE)).match(req.url);
  const live = req.headers.has('x-egpt-live');
  let storing;
  const net = fetch(req).then(async (r) => {
    if (r.ok) storing = store(req, r.clone());
    const version = r.headers.get('x-egpt-ui');
    await note(version);
    const s = await read();
    if (version && s.use !== setOf(version) && !await complete(setOf(version)) && Date.now() - failed > RETRY_MS) e.waitUntil(quietly());
    return r;
  });
  e.waitUntil(net.then(() => storing, () => {}));
  if (!had || live) return net;
  const slow = new Promise((resolve) => setTimeout(() => resolve(null), SLOW_MS));
  try {
    const r = await Promise.race([net, slow]);
    if (r && r.status < 500) return r;
  } catch { /* no answer: the copy */ }
  return had;
}

// A failure is the image's alone.
async function picture(req) {
  const cache = await caches.open(PICS);
  const had = await cache.match(req.url);
  if (had) return had;
  const r = await fetch(req);
  if (r.ok) {
    const of = (url) => { const q = new URL(url).searchParams; return JSON.stringify([q.get('conversation'), q.get('person')]); };
    for (const k of await cache.keys()) if (of(k.url) === of(req.url)) await cache.delete(k);
    await cache.put(req.url, r.clone());
    const all = await cache.keys();
    for (const k of all.slice(0, Math.max(0, all.length - PICS_KEEP))) await cache.delete(k);
  }
  return r;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range') || new URL(req.url).origin !== self.location.origin) return;
  const kind = kept(req.url);
  if (kind === 'data') e.respondWith(answer(e));
  else if (kind === 'pic') e.respondWith(picture(req));
  else if (kind === 'shell' && !/\/sw\.js$/.test(new URL(req.url).pathname)) {
    const page = req.mode === 'navigate' && /\/app\/ui\/(?:index\.html)?$/.test(new URL(req.url).pathname);
    if (page) e.respondWith(openPage(e));
    else if (req.mode !== 'navigate') e.respondWith(pageFile(req));
  }
});
