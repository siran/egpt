// api.js — calls to this node's /app/ API with the session cookie. Writes carry X-Egpt-App: 1 (the node's CSRF check).
// An error is an ApiError: its HTTP status (0: no answer) and the body the node sent.
export const BASE = '/app/';
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// A 401 means the cookie is gone: reload, so the app shell sees the page's 401 and opens a new session.
// ?r= keeps a shell-less browser from reloading in a loop.
export function sessionLost() {
  const last = Number(new URLSearchParams(location.search).get('r')) || 0;
  if (Date.now() - last < 30_000) return false;
  location.replace(`${location.pathname}?r=${Date.now()}${location.hash}`);
  return true;
}

export async function failure(r) {
  const text = await r.text().catch(() => '');
  let said = text;
  try {
    const { error, ...more } = JSON.parse(text);
    if (error) said = Object.keys(more).length ? `${error} ${JSON.stringify(more)}` : error;
  } catch { /* not JSON: the body as it came */ }
  if (r.status === 401) sessionLost();
  return new ApiError(r.status, `HTTP ${r.status}${said ? ` — ${said.slice(0, 500)}` : ''}`);
}

export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const raw = body instanceof Blob;
  let r;
  try {
    r = await fetch(BASE + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { ...(method !== 'GET' ? { 'X-Egpt-App': '1' } : {}), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {}),
    });
  } catch (e) { throw new ApiError(0, `no answer from the node — ${e?.message ?? e}`); }
  if (!r.ok) throw await failure(r);
  return r.status === 204 ? null : r.json();
}

// A client id for a retry-safe POST: 16 random bytes, base64url.
export function newId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const chatPath = (chatId) => `chats/${encodeURIComponent(chatId)}`;
export const fileUrl = (fileId) => `${BASE}files/${encodeURIComponent(fileId)}`;

// A file as the body; its name and caption percent-encoded (encodeURIComponent writes '+' as %2B, which the node needs).
export const upload = (chatId, file, caption, id) => api(`${chatPath(chatId)}/files`, {
  method: 'POST',
  body: file,
  headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name), 'X-Caption': encodeURIComponent(caption ?? ''), 'X-Id': id },
});
