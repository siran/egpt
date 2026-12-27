// api.js — calls to this node's /app/ API with the session cookie; writes carry the CSRF header. ApiError status 0: no answer.
import { t } from './i18n.js';
import { noteResponse, noteLost, unanswered } from './offline.js';

export const BASE = '/app/';
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const RENEW_MS = 10_000;

export class ApiError extends Error {
  constructor(status, message, lost = false) { super(message); this.status = status; this.lost = lost; }
}

// A 401: the app renews the cookie (egptNative.renewSession, then egpt-session), one renewal at a time: true once
// renewed; false with no app or no answer in RENEW_MS. The page never reloads by itself.
let renewing = null;
function renewSession() {
  const n = window.egptNative;
  if (typeof n?.renewSession !== 'function') return Promise.resolve(false);
  renewing ??= new Promise((resolve) => {
    const done = (ok) => { clearTimeout(timer); window.removeEventListener('egpt-session', on); resolve(ok); };
    const on = () => done(true);
    const timer = setTimeout(() => done(false), RENEW_MS);
    window.addEventListener('egpt-session', on);
    try { n.renewSession(); } catch { done(false); }
  }).finally(() => { renewing = null; });
  return renewing;
}
const disconnected = (lost) => { document.getElementById('disconnected').hidden = !lost; };

export async function failure(r) {
  const text = await r.text().catch(() => '');
  let said = text;
  try {
    const { error, ...more } = JSON.parse(text);
    if (error) said = Object.keys(more).length ? `${error} ${JSON.stringify(more)}` : error;
  } catch { /* not JSON: the body as it came */ }
  return new ApiError(r.status, `HTTP ${r.status}${said ? ` — ${said.slice(0, 500)}` : ''}`);
}

// fetch cannot report upload progress.
const viaXhr = (url, { method, headers, body, onProgress }) => new Promise((resolve, reject) => {
  const x = new XMLHttpRequest();
  x.open(method, url);
  for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
  x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
  x.onload = () => {
    const got = x.getAllResponseHeaders().trim().split(/[\r\n]+/).filter(Boolean).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]);
    resolve(new Response(x.status === 204 ? null : x.responseText, { status: x.status, headers: got }));
  };
  x.onerror = x.onabort = () => reject(new Error('network'));
  x.send(body);
});

export async function request(path, opts = {}, renewed = false) {
  const { method = 'GET', body, headers = {}, signal, onProgress } = opts;
  const raw = body instanceof Blob;
  let r;
  try {
    r = await (onProgress && typeof XMLHttpRequest === 'function' ? viaXhr : fetch)(BASE + path, {
      onProgress,
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
      headers: { ...(method !== 'GET' ? { 'X-Egpt-App': '1' } : {}), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {}),
    });
  } catch (e) { noteLost(); throw new ApiError(0, `${t('no answer from the server')} — ${e?.message ?? e}`, true); }
  // A gateway error (the node's own say why, in JSON) is no answer from the node.
  if (unanswered(r) && !/json/i.test(r.headers.get('content-type') ?? '')) { noteLost(); throw new ApiError(r.status, t('The node is not answering.'), true); }
  noteResponse(r);
  if (r.status === 401 && !renewed && await renewSession()) { disconnected(false); return request(path, opts, true); }
  if (r.status === 401) disconnected(true);
  if (!r.ok) throw await failure(r);
  return r;
}

export async function api(path, opts) {
  const r = await request(path, opts);
  return r.status === 204 ? null : r.json();
}

// For a retry-safe POST.
export function newId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const chatPath = (chatId) => `chats/${encodeURIComponent(chatId)}`;
export const fileUrl = (fileId) => `${BASE}files/${encodeURIComponent(fileId)}`;
const inConversation = (conv, path) => `conversation=${encodeURIComponent(conv)}&path=${encodeURIComponent(path)}`;
export const folderPath = (conv, path = '') => `folder?${inConversation(conv, path)}`;
export const folderFilePath = (conv, path) => `folder/file?${inConversation(conv, path)}`;
export const sendText = (chatId, text, id, replyTo) => api(`${chatPath(chatId)}/messages`, { method: 'POST', body: { text, id, ...(replyTo ? { reply_to: replyTo } : {}) } });

export function openInApp(e, f) {
  const n = window.egptNative;
  if (typeof n?.download !== 'function') return;
  e.preventDefault();
  n.download(f.id, f.name, f.mime);
}

// batch { id, count, index }: a Send's files, one line to the being. document: a door posts it uncompressed.
export const upload = (chatId, file, caption, id, batch = null, voice = false, document = false, onProgress = null) => api(`${chatPath(chatId)}/files`, {
  method: 'POST',
  body: file,
  onProgress,
  headers: {
    'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name), 'X-Caption': encodeURIComponent(caption ?? ''), 'X-Id': id,
    ...(voice ? { 'X-Voice': '1' } : {}),
    ...(document ? { 'X-Document': '1' } : {}),
    ...(batch ? { 'X-Batch': batch.id, 'X-Batch-Count': String(batch.count), 'X-Batch-Index': String(batch.index) } : {}),
  },
});
