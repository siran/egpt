// app-plugins.mjs — the app's plugins (API v1.4): a web of its own on this machine, shown in a tab of the phone app.
// The limb is only the door: it checks the device, passes the web through under a ticket path and keeps the plugin's
// token here. The plugin's pages run sandboxed (opaque origin): the ticket in their path is their only credential, so
// text that came from outside cannot drive /app/*. Nothing is stored or interpreted but each plugin's pending number.
import { randomBytes } from 'node:crypto';

export const PLUGIN_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const PLUGIN_PREFIX = '/app/p/';
export const PLUGIN_MAX_BYTES = 10 * 1024 * 1024;
export const PLUGIN_TIMEOUT_MS = 10_000;
export const TICKET_MS = 8 * 3600_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const PLUGIN_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-modals';
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'];
const PASS_REQUEST = ['accept', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since'];
const PASS_RESPONSE = ['content-type', 'content-disposition', 'etag', 'last-modified', 'content-language'];
const TEXTUAL = /^(text\/|application\/(json|javascript|xml)|[^;]*\+(json|xml))/i;

const isUnsafe = (d) => d === '.' || d === '..' || /[\\/\0]/.test(d);

// A path under the base ('' or 'a/b' or 'a/b/'): null if it could climb out (.., encoded or not, //, a backslash).
export function relOf(rel) {
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '') { if (i === parts.length - 1) continue; return null; }
    let d;
    try { d = decodeURIComponent(parts[i]); } catch { return null; }
    for (let k = 0; k < 3; k++) {
      if (isUnsafe(d)) return null;
      try { const n = decodeURIComponent(d); if (n === d) break; d = n; } catch { break; }
    }
  }
  return rel;
}

async function readCapped(source, max) {
  const parts = [];
  let size = 0;
  for await (const chunk of source ?? []) {
    size += chunk.length;
    if (size > max) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// plugins: { <name>: { title, url, pending?, token: () → the token or null } }. isOperator(device): still an operator device.
export function createAppPlugins({ plugins = {}, isOperator, fetch: doFetch = fetch, timeoutMs = PLUGIN_TIMEOUT_MS, now = Date.now, log = () => {} }) {
  const table = new Map();
  for (const [name, p] of Object.entries(plugins)) {
    try {
      const pending = p?.pending == null ? null : String(p.pending).replace(/^\/+/, '');
      const u = new URL(String(p?.url));
      if (!PLUGIN_NAME_RE.test(name) || !['http:', 'https:'].includes(u.protocol) || u.username || u.password || !LOOPBACK.has(u.hostname)
        || u.pathname !== '/' || u.search || u.hash || (pending !== null && relOf(pending) === null)) throw new Error('refused');
      table.set(name, { title: String(p.title ?? name), origin: u.origin, pending, token: p.token ?? (() => null) });
    } catch { log(`plugin "${name}" is not a name, a loopback http(s) origin and a safe pending path — it is off`); }
  }
  const tickets = new Map();   // ticket → { name, device, exp }, in memory only

  const baseOf = (p) => { const t = p.token(); return `${p.origin}/${t ? `${t}/` : ''}`; };
  const send = (res, status, headers, body = '') => { res.writeHead(status, { 'Content-Length': Buffer.byteLength(body), ...headers }); res.end(body); };

  // One look at a plugin: { up, pending }. up: it answered (below 500); pending: its number, or null.
  async function look(name) {
    const p = table.get(name);
    try {
      const r = await doFetch(baseOf(p) + (p.pending ?? ''), { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const body = p.pending && r.ok ? await readCapped(r.body, 65536) : (await r.body?.cancel().catch(() => {}), null);
      let n = null;
      if (body) { try { const j = JSON.parse(body.toString('utf8')); n = typeof j === 'number' ? j : j?.pending; } catch { /* no number */ } }
      return { up: r.status < 500, pending: Number.isInteger(n) && n >= 0 ? n : null };
    } catch { return { up: false, pending: null }; }
  }

  const list = () => Promise.all([...table].map(async ([name, p]) => ({ name, title: p.title, ...(await look(name)) })));
  const pendings = async () => new Map((await Promise.all([...table.keys()].map(async (name) => [name, (await look(name)).pending]))));

  function open(name, device) {
    if (!table.has(name)) return null;
    for (const [t, v] of tickets) if (v.exp <= now()) tickets.delete(t);
    const ticket = randomBytes(24).toString('base64url');
    tickets.set(ticket, { name, device, exp: now() + TICKET_MS });
    return `${PLUGIN_PREFIX}${name}/${ticket}/`;
  }

  const revoke = (device) => { for (const [t, v] of tickets) if (v.device === device) tickets.delete(t); };

  // Everything under /app/p/<name>/<ticket>/ — before the device auth, on purpose: the ticket is the whole credential.
  async function serve(req, res) {
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q), search = q < 0 ? '' : req.url.slice(q);
    const m = /^\/app\/p\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    const mine = { 'Content-Security-Policy': PLUGIN_CSP, 'Referrer-Policy': 'no-referrer' };
    const fail = (status, error, extra = {}) => send(res, status, { ...mine, 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...extra }, JSON.stringify({ error }));
    const t = m ? tickets.get(m[2]) : null;
    const p = m && table.get(m[1]);
    if (!t || t.name !== m[1] || !p) return fail(404, 'not found');
    if (t.exp <= now()) { tickets.delete(m[2]); return fail(401, 'the ticket expired'); }
    if (!isOperator(t.device)) { tickets.delete(m[2]); return fail(404, 'not found'); }
    // The page runs with origin "null": its relative fetches are cross-origin, and answered for this ticket path alone.
    const cors = req.headers.origin === 'null' ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') {
      return send(res, 204, { ...mine, ...cors, 'Access-Control-Allow-Methods': METHODS.join(', '), 'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? 'Content-Type', 'Access-Control-Max-Age': '600' });
    }
    if (!METHODS.includes(req.method)) return fail(405, 'method not allowed', cors);
    const rel = m[3] === undefined ? null : relOf(m[3].slice(1));
    if (rel === null) return fail(404, 'not found', cors);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readCapped(req, PLUGIN_MAX_BYTES);
    if (body === null) return fail(413, 'too large', { ...cors, Connection: 'close' });
    const secret = p.token();
    const base = baseOf(p);
    const headers = {};
    for (const k of PASS_REQUEST) if (req.headers[k]) headers[k] = req.headers[k];
    let r, out;
    try {
      r = await doFetch(base + rel + search, { method: req.method, headers, ...(body?.length ? { body } : {}), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      out = await readCapped(r.body, PLUGIN_MAX_BYTES);
    } catch { return fail(502, 'the plugin does not answer', cors); }
    if (out === null) return fail(502, 'the plugin answered too much', cors);
    const reply = { ...mine, ...cors };
    for (const k of PASS_RESPONSE) if (r.headers.get(k)) reply[k] = r.headers.get(k);
    const type = r.headers.get('content-type') ?? '';
    if (/^text\/html/i.test(type)) Object.assign(reply, { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    else if (r.headers.get('cache-control')) reply['Cache-Control'] = r.headers.get('cache-control');
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {   // only a redirect within the base goes on, as a ticket path
      let to;
      try { to = new URL(r.headers.get('location'), base + rel + search); } catch { to = null; }
      const inside = to && to.origin === p.origin && to.pathname.startsWith(new URL(base).pathname);
      if (!inside) return fail(502, 'the plugin redirected out of its base', cors);
      reply.Location = `${PLUGIN_PREFIX}${m[1]}/${m[2]}/${to.pathname.slice(new URL(base).pathname.length)}${to.search}`;
    }
    let data = out;
    if (secret && TEXTUAL.test(type)) data = Buffer.from(out.toString('utf8').replaceAll(secret, ''));
    reply['Content-Length'] = data.length;
    res.writeHead(r.status, reply);
    res.end(req.method === 'HEAD' || r.status === 204 || r.status === 304 ? undefined : data);
  }

  return { names: () => [...table.keys()], has: (n) => table.has(n), list, pendings, open, revoke, serve };
}
