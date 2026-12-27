// uploads.js — what is being sent, kept for the page's life and not a view's: one queue per chat, in the order sent. A file
// (and a line sent behind one) is also kept in IndexedDB until the node has it or it is discarded, and goes on at the next
// opening under the same id. It waits while the node does not answer. A sent photo or video is shown from the phone's own copy.
// A share from another app comes in here too: the app hands it over (window.egptShared).
import { upload, sendText, ApiError, MAX_FILE_BYTES } from './api.js';
import { queueSend, unqueue } from './offline.js';
import { PRESETS, shrink, photoQuality, howToSend } from './photo.js';
import { size } from './dom.js';
import { t } from './i18n.js';

const DB = 'egpt-uploads', STORE = 'sends';
const KEEP_BYTES = 200 * 1024 * 1024, KEEP_MS = 7 * 864e5, LOCAL = 50;
export const isMedia = (mime) => /^(image|video)\//.test(mime ?? '');

// items: { chatId, id, n, file, text, …, state: 'taking' (a share not yet claimed) | 'ready' | 'going' | 'waiting' | 'held' (in the app's outbox) | 'failed' }
const chats = new Map();     // chatId → { items, busy, watchers }
const locals = new Map();    // `chatId message id` → { url, mime, file }: the phone's copy of what was sent
const sentFiles = new Map(); // file id → { file, text, document }: what a failed save sends again
let last = 0, restored = null;

const chatOf = (chatId) => chats.get(chatId) ?? chats.set(chatId, { items: [], busy: false, watchers: new Set() }).get(chatId);
const emit = (item, kind = 'change', message = null) => { for (const w of chatOf(item.chatId).watchers) w(kind, item, message); };
export const outbox = (chatId) => chatOf(chatId).items;
export const local = (chatId, msgId) => locals.get(`${chatId} ${msgId}`);
export const sentFile = (fileId) => sentFiles.get(fileId);
export const forgetSent = (fileId) => sentFiles.delete(fileId);

function keepLocal(chatId, msgId, item) {
  if (!item.url || locals.has(`${chatId} ${msgId}`)) return;
  locals.set(`${chatId} ${msgId}`, { url: item.url, mime: item.file.type, file: item.file });
  for (const [k, v] of [...locals].slice(0, -LOCAL)) { URL.revokeObjectURL(v.url); locals.delete(k); }
}

// ── kept on the phone ──
let db = null;
function store(mode, run) {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('no IndexedDB'));
  db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return db.then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, mode), r = run(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(r?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
}
const record = ({ chatId, id, n, file, text, batch, voice, document, photo, reply, error, state }) => ({
  chatId, id, n, text, batch, voice, document, photo, reply, ts: Math.floor(n / 1000), failed: state === 'failed' ? error : null,
  ...(file ? { file, name: file.name, type: file.type } : {}),
});
// Kept when there is room; once it is, the composer's draft lets go of the line.
async function keep(item) {
  const held = [...chats.values()].flatMap((c) => c.items).reduce((s, x) => s + (x !== item && x.stored ? x.file?.size ?? 0 : 0), 0);
  if (held + (item.file?.size ?? 0) > KEEP_BYTES) return;
  item.stored = true;
  try { await store('readwrite', (s) => s.put(record(item))); } catch { item.stored = false; return; }
  item.settle?.();
}
const forget = (item) => (item.stored ? store('readwrite', (s) => s.delete(item.id)).catch(() => {}) : null);

async function restore() {
  let all;
  try { all = await store('readonly', (s) => s.getAll()); } catch { return; }
  for (const r of (all ?? []).sort((a, b) => a.n - b.n)) {
    const c = chatOf(r.chatId);
    if (c.items.some((x) => x.id === r.id)) continue;
    if (Date.now() - r.ts > KEEP_MS) { store('readwrite', (s) => s.delete(r.id)).catch(() => {}); continue; }
    const file = r.file ? new File([r.file], r.name, { type: r.type }) : null;
    const item = { ...r, file, stored: true, state: r.failed ? 'failed' : 'ready', error: r.failed, url: file && isMedia(r.type) ? URL.createObjectURL(file) : null };
    c.items.push(item);
    c.items.sort((a, b) => a.n - b.n);
    emit(item);
  }
  for (const chatId of chats.keys()) run(chatId);
}

// Once per page: what was left goes on, and what waits goes when the node is back.
export function start() {
  if (restored) return;
  window.addEventListener('egpt-back', () => {
    for (const [chatId, c] of chats) {
      for (const item of c.items) if (item.state === 'waiting' || item.state === 'held') item.state = 'ready';
      run(chatId);
    }
  });
  restored = restore();
  window.egptShared = take;
}

// ── sending ──
export function watch(chatId, fn) {
  start();
  const { watchers } = chatOf(chatId);
  watchers.add(fn);
  return () => watchers.delete(fn);
}
function enter(chatId, p, state) {
  last = Math.max(last + 1, Date.now() * 1000);
  const item = { ...p, chatId, n: last, state, url: p.url ?? (p.file && isMedia(p.file.type) ? URL.createObjectURL(p.file) : null) };
  chatOf(chatId).items.push(item);
  return item;
}
export function add(chatId, p) {
  start();
  const c = chatOf(chatId);
  const item = enter(chatId, p, 'ready');
  if (!item.queued && (item.file || c.items.some((x) => x.file))) keep(item);
  emit(item);
  run(chatId);
  return item;
}
export function retry(item) {
  item.state = 'ready';
  emit(item);
  run(item.chatId);
}
function drop(item) {
  const c = chatOf(item.chatId), i = c.items.indexOf(item);
  if (i >= 0) c.items.splice(i, 1);
  forget(item);
}
export function discard(item) {
  drop(item);
  if (item.url) URL.revokeObjectURL(item.url);
  item.settle?.();
  emit(item, 'gone');
  run(item.chatId);
}
// ── a share from another app ──
// The app's copy of a file, a chunk at a time (each chunk is read once).
async function read({ key, name, type, size: length }) {
  const parts = [];
  for (let b; (b = window.egptNative.sharedChunk(key)); ) {
    parts.push(Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
    await new Promise((r) => setTimeout(r));   // the page paints between chunks
  }
  const file = new File(parts, name, { type });
  if (file.size !== length) throw new Error(`${name}: ${file.size} of ${length} bytes`);
  return file;
}
// The app keeps the share until the claim: everything is read and stored first, so a page that dies after it loses nothing.
// Not claimed (unreadable, no room to store it, or the app took it back): dropped here, the app sends it under the same ids.
async function take(chatId, { id, items }) {
  const made = [];
  try {
    await restored;
    const quality = photoQuality();
    for (const { key, name, type, size: length, ...p } of items) {
      const file = key ? await read({ key, name, type, size: length }) : null;
      made.push(enter(chatId, { ...p, ...(file ? { file, ...howToSend(file.type, quality) } : {}) }, 'taking'));
    }
    for (const item of made) {
      await keep(item);
      if (!item.stored) throw new Error('not kept');
    }
    if (!window.egptNative.sharedClaim(id)) throw new Error('the app has it');
  } catch (e) {
    console.warn(`share left to the app: ${e?.message ?? e}`);
    made.forEach(discard);
    window.egptNative.sharedRefused(id);
    return;
  }
  for (const item of made) { item.state = 'ready'; emit(item); }
  run(chatId);
}

// The node's message for an upload still going (its stream can be ahead of the POST's answer): the item, once.
export function claim(chatId, m) {
  const item = chatOf(chatId).items.find((x) => x.state === 'going' && x.file && !x.msgId && x.going?.name === m.file.name && x.going.size === m.file.size);
  if (item) { item.msgId = m.id; keepLocal(chatId, m.id, item); }
  return item ?? null;
}

// One at a time, in order; one that waits for the node holds back those after it.
async function run(chatId) {
  const c = chatOf(chatId);
  if (c.busy) return;
  c.busy = true;
  await restored;
  for (;;) {
    const item = c.items.find((x) => x.state === 'ready' || x.state === 'waiting');
    if (!item || item.state === 'waiting') break;
    await attempt(item);
  }
  c.busy = false;
}

async function attempt(item) {
  item.state = 'going';
  item.progress = 0;
  emit(item);
  try {
    let { file } = item;
    if (file && item.photo) file = await shrink(file, PRESETS[item.photo]);
    if (file && file.size > MAX_FILE_BYTES) throw new ApiError(413, t('{name} is {size}; the server takes up to {max}', { name: file.name, size: size(file.size), max: size(MAX_FILE_BYTES) }));
    item.going = file;
    const { message } = file
      ? await upload(item.chatId, file, item.text, item.id, item.batch, item.voice, item.document,
        (done) => { item.progress = done; emit(item, 'progress'); })
      : await sendText(item.chatId, item.text, item.id, item.reply);
    drop(item);
    item.settle?.();
    if (item.queued) unqueue(item.chatId, item.queued.id);
    if (file && message.file) sentFiles.set(message.file.id, { file, text: item.text, document: item.document });
    if (file) keepLocal(item.chatId, message.id, item);
    emit(item, 'sent', message);
  } catch (e) {
    const q = !item.file && e.status === 0 ? item.queued ?? queueSend(item.chatId, item.text) : null;   // in the app: the phone sends it once the node answers
    if (q) {
      item.queued = q;
      item.id = q.id;
      item.state = 'held';
      forget(item);
      item.stored = false;
      item.settle?.();
    } else {
      item.state = item.file && e.status === 0 ? 'waiting' : 'failed';
      item.status = e.status;
      item.error = e.message;
      if (item.stored) keep(item);
    }
    emit(item);
  }
}
