// offline.js — the page's link to the node: the offline cloud, the "New version" pill and the phone's send outbox.
// The page never reloads by itself.
import { icon } from './icons.js';
import { t } from './i18n.js';

const PROBE_MS = 10_000, SOON_MS = 3000, SOON_TIMES = 20;   // probes: soon at first (a restart), then less often
export const WAIT_MS = 8000;
const QUEUE_DAYS = 7;
const CHECK_MS = 2000, ASK_EVERY = 18, ANYWAY_MS = 180_000;   // a new version: looked for, asked again (past sw.js's RETRY_MS), offered regardless
let offline = false, synced = 0, probing = null;

export const isOffline = () => offline;
export const lastAnswer = () => synced;   // 0: not yet
// Nothing came, or a gateway said the node is not there (502 and up).
export const unanswered = (e) => e.status === 0 || e.status >= 502;

const clock = (ts) => { const d = new Date(ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const label = () => (synced ? t('Offline — last synced {time}', { time: clock(synced) }) : t('Offline'));

const badges = new Set();
function paint() {
  for (const ref of badges) { const el = ref.deref(); if (el) draw(el); else badges.delete(ref); }
}
function draw(el) {
  el.hidden = !offline;
  el.title = label();
  el.setAttribute('aria-label', label());
}

export function offlineBadge() {
  const el = document.createElement('span');
  el.className = 'offline';
  el.setAttribute('role', 'img');
  el.append(icon('cloud-off'));
  draw(el);
  badges.add(new WeakRef(el));
  return el;
}

// With a worker the pill waits for the new set to be whole on the phone, but at most ANYWAY_MS.
let wanted = null, waiting = null;
function noteUi(r) {
  const running = document.querySelector?.('meta[name="egpt-ui"]')?.content, served = r.headers?.get?.('x-egpt-ui');
  if (!running || !served || served === wanted) return;
  wanted = served;
  clearInterval(waiting);
  const pill = document.getElementById('update');
  pill.hidden = true;
  if (served === running) return;
  if (!globalThis.navigator?.serviceWorker?.controller || typeof caches === 'undefined') { pill.hidden = false; return; }
  let ticks = 0;
  const check = async () => {
    const ready = ticks * CHECK_MS >= ANYWAY_MS || await downloaded(served);
    if (wanted !== served) return;
    if (ready) { clearInterval(waiting); pill.hidden = false; }
  };
  waiting = setInterval(() => {
    if (++ticks % ASK_EVERY === 0) askNode().then(noteUi, () => {});
    check();
  }, CHECK_MS);
  check();
}
// True also with no complete set at all, when the node's page opens.
async function downloaded(version) {
  const complete = (name) => caches.match('/app/ui/__complete', { cacheName: name });
  try {
    if (await complete(`egpt-shell-${version}`)) return true;
    for (const name of await caches.keys()) if (name.startsWith('egpt-shell-') && await complete(name)) return false;
  } catch { /* no cache storage */ }
  return true;
}
// Only the node answers this read (X-Egpt-Live); timed out, so unanswered asks do not pile up.
const askNode = () => fetch('/app/status', { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Egpt-Live': '1' }, signal: AbortSignal.timeout(PROBE_MS) });

// Only the probe says the node is back: views read again then, and their answers must not set them reading again.
export function noteResponse(r) {
  const at = Number(r.headers?.get?.('x-egpt-cached-at'));
  if (!at) { noteUi(r); synced = Date.now(); return; }
  goOffline(at);
}
// With no worker a failure is just an error.
export const noteLost = () => { if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) goOffline(0); };

function goOffline(at) {
  synced = Math.max(synced, at);
  if (offline) return paint();
  offline = true;
  paint();
  let times = 0;
  const again = () => { probing = setTimeout(async () => { await probe(); if (offline) again(); }, ++times <= SOON_TIMES ? SOON_MS : PROBE_MS); };
  again();
  window.addEventListener('online', probe);
}

async function probe() {
  try {
    const r = await askNode();
    if (r.ok) { noteUi(r); return back(); }
    if (r.status === 401) window.egptNative?.renewSession?.();
  } catch { /* still no answer */ }
}

function back() {
  if (!offline) return;
  clearTimeout(probing);
  window.removeEventListener('online', probe);
  offline = false;
  paint();
  window.dispatchEvent(new Event('egpt-back'));
}

export function register() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => { try { window.egptNative?.offlineReady?.(); } catch { /* an older app */ } })
    .catch(() => {});
}

export async function savedCopy(path) {
  try { return (await (await caches.match(`/app/${path}`))?.json()) ?? null; } catch { return null; }
}
export async function savedMessages() {
  const out = [];
  try {
    for (const name of await caches.keys()) {
      if (!name.startsWith('egpt-ui-')) continue;
      const cache = await caches.open(name);
      for (const key of await cache.keys()) {
        const m = /^\/app\/chats\/([^/]+)\/messages$/.exec(new URL(key.url).pathname);
        const r = m && await (await cache.match(key))?.json().catch(() => null);
        if (r?.messages) out.push({ chatId: decodeURIComponent(m[1]), messages: r.messages });
      }
    }
  } catch { /* no cache storage */ }
  return out;
}

const qkey = (chatId) => `egpt-queued:${chatId}`;
export function queuedFor(chatId) {
  try {
    const keep = Date.now() - QUEUE_DAYS * 864e5;
    return JSON.parse(localStorage.getItem(qkey(chatId)) ?? '[]').filter((q) => q.ts > keep);
  } catch { return []; }
}
function saveQueue(chatId, list) {
  try { if (list.length) localStorage.setItem(qkey(chatId), JSON.stringify(list)); else localStorage.removeItem(qkey(chatId)); } catch { /* full or blocked */ }
}
// null with no app: the caller keeps its error.
export function queueSend(chatId, text) {
  const n = window.egptNative;
  if (typeof n?.queueSend !== 'function') return null;
  let id = '';
  try { id = String(n.queueSend(chatId, text) ?? ''); } catch { return null; }
  if (!id) return null;
  const q = { id, text, ts: Date.now() };
  saveQueue(chatId, [...queuedFor(chatId), q]);
  return q;
}
export const unqueue = (chatId, id) => saveQueue(chatId, queuedFor(chatId).filter((q) => q.id !== id));
