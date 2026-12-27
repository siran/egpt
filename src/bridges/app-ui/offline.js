// offline.js — what the page knows of its link to the node. The service worker (sw.js) answers from its copy when the node
// does not; such an answer carries X-Egpt-Cached-At. The page then looks as usual, with a struck-out cloud in each header
// (its tooltip says when the data was last synced). Once the node answers again the window gets egpt-back, and what is on
// screen reads again in place: the page never reloads by itself. In the app, a line that cannot be sent is queued in the
// phone (egptNative.queueSend) and kept here until the node has it.
import { icon } from './icons.js';
import { t } from './i18n.js';

const PROBE_MS = 10_000, SOON_MS = 3000, SOON_TIMES = 20;   // asked if it is back: soon at first (a restart), then less
export const WAIT_MS = 8000;   // with nothing to show, how long before a view says so
const QUEUE_DAYS = 7;
const CHECK_MS = 2000, ASK_EVERY = 18, ANYWAY_MS = 180_000;   // a newer version: looked for, asked again (past sw.js's RETRY_MS), offered regardless
let offline = false, synced = 0, probing = null;

export const isOffline = () => offline;
export const lastAnswer = () => synced;   // when the node last answered (0: not yet)
// A failed read that the node did not answer: nothing came, or a gateway said it is not there (502 and up).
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

// The cloud for a header.
export function offlineBadge() {
  const el = document.createElement('span');
  el.className = 'offline';
  el.setAttribute('role', 'img');
  el.append(icon('cloud-off'));
  draw(el);
  badges.add(new WeakRef(el));
  return el;
}

// The node's UI (X-Egpt-Ui) against the one this page runs (index.html's meta): another one shows the "New version"
// pill (app.js), with a worker only once its set is whole on the phone, so that one tap brings it. Meanwhile the node is
// asked again, which has the worker (sw.js) retry a set it could not finish; after ANYWAY_MS the pill shows anyway.
// No meta or no header: no check.
let wanted = null, waiting = null;   // the node's version as last said; the wait for its set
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
    if (wanted !== served) return;   // another deploy since
    if (ready) { clearInterval(waiting); pill.hidden = false; }
  };
  waiting = setInterval(() => {
    if (++ticks % ASK_EVERY === 0) askNode().then(noteUi, () => {});
    check();
  }, CHECK_MS);
  check();
}
// Whether a tap would open `version`: its set is complete, or the phone has no complete set at all (the node's page then).
async function downloaded(version) {
  const complete = (name) => caches.match('/app/ui/__complete', { cacheName: name });
  try {
    if (await complete(`egpt-shell-${version}`)) return true;
    for (const name of await caches.keys()) if (name.startsWith('egpt-shell-') && await complete(name)) return false;
  } catch { /* no cache storage */ }
  return true;
}
// A read the worker cannot stand in for (X-Egpt-Live): only the node itself answers it. Timed out: the asks of a node
// that never answers must not pile up on the connections.
const askNode = () => fetch('/app/status', { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Egpt-Live': '1' }, signal: AbortSignal.timeout(PROBE_MS) });

// The node answered (a response), or did not (noteLost). Only the probe says it is back: the views read again then, and
// an answer of those reads must not set them reading once more, on and on.
export function noteResponse(r) {
  const at = Number(r.headers?.get?.('x-egpt-cached-at'));
  if (!at) { noteUi(r); synced = Date.now(); return; }
  goOffline(at);
}
// With no worker (a plain browser without one) a failure is just an error, as before.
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

// Ok only if the node itself answered.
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

// The worker's copy of a read, straight from its cache (no wait for the node): its JSON, or null.
export async function savedCopy(path) {
  try { return (await (await caches.match(`/app/${path}`))?.json()) ?? null; } catch { return null; }
}
// The chats' messages the phone has: [{ chatId, messages }].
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
// The lines of a chat the phone holds for sending: [{ id, text, ts }].
export function queuedFor(chatId) {
  try {
    const keep = Date.now() - QUEUE_DAYS * 864e5;
    return JSON.parse(localStorage.getItem(qkey(chatId)) ?? '[]').filter((q) => q.ts > keep);
  } catch { return []; }
}
function saveQueue(chatId, list) {
  try { if (list.length) localStorage.setItem(qkey(chatId), JSON.stringify(list)); else localStorage.removeItem(qkey(chatId)); } catch { /* full or blocked */ }
}
// The line to the phone's outbox: its entry (the id it sends under), or null with no app (the caller keeps its error).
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
