// http-secrets.mjs — the secrets page (/<handle> secret): the node's or a group's secrets (secrets.mjs),
// edited from a browser. Served under <base>secret/<token>/ by one of, in order: the app limb
// (limbs.app.public_url); the http limb (limbs.http.public_url, at <ayde.path>/secret/…); else a tunnel
// to a loopback door serving only /secret/… (it terminates TLS, so it sees what is typed).
// Auth is the 32-byte token alone, not ayde's login; the first browser to press Open owns the session.
//   <token>[/]              unclaimed: an Open button only (link-preview bots GET it); owner: the page
//   <token>/claim           POST, once: sets the owner cookie; any other browser gets 404
//   <token>/page.js, crypto.js
//   <token>/api/list        {who, expires, secrets}
//   <token>/api/secret?name=<name>   {secret, history}
//   <token>/api/save        POST {name, value[, from]}: stored as sent (a password-locked value is
//                           encrypted in the browser); from ≠ name renames first
//   <token>/api/purge       POST {name}: forgets its history;  <token>/api/end  POST: ends the session
// Scope: one per session, fixed at /secret from the chat and the asker, never from the browser: that
// group's <conversation folder>/secrets/, or (operator only, `secret node`) secrets/managed/.
// Sessions are in memory, 15 minutes. Unknown or expired: 404, rate-limited. Changes are audited, never
// with the value.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { chatSecretsDir, getSecret, listSecrets, saveSecret, secretHistory, purgeHistory, MAX_SECRET_BYTES } from '../secrets.mjs';

export const SECRET_SESSION_MS = 15 * 60_000;
export const SECRET_KEY = 'secrets';  // the tunnel's key (state/secret-link)
const MISS_LIMIT = 20, MISS_WINDOW_MS = 60_000;
const file = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
const COOKIE = 'secret_session';
const sha = (v) => createHash('sha256').update(String(v)).digest();
const CLAIM_PAGE = (action) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title>Secrets</title>
<form method="post" action="${action}"><p>The first browser to open this link owns it.</p><button type="submit">Open</button></form></html>
`;
const PAGE = file('http-secrets.html'), SCRIPT = file('http-secrets.js'), CRYPTO = file('http-secrets-crypto.mjs');

/**
 * The sessions of the secrets page: { who, operator, chatId, scope, expires, claim?, confirmed }.
 * scope: { surface, chatId, title } (that chat's group) or null (the node's). onOpened(session): a
 * browser claimed it. onEnd(session, remaining): ended or expired.
 */
export function createSecretSessions({ now = () => Date.now(), ttlMs = SECRET_SESSION_MS, timer = setTimeout, untimer = clearTimeout, onOpened = () => {}, onEnd = () => {} } = {}) {
  const live = new Map();  // token → session
  const end = (token) => {
    const s = live.get(token);
    if (!s) return false;
    live.delete(token); untimer(s.timer);
    onEnd(s, live.size);
    return true;
  };
  const sweep = () => { const n = now(); for (const [t, s] of [...live]) if (s.expires <= n) end(t); };
  return {
    // → { token, expires (ms) }. node: the node scope, refused unless isOperator.
    open({ who, operator, chatId, surface = 'whatsapp', title = null, isOperator = false, node = false }) {
      if (node && !isOperator) throw new Error("the node's secrets are for the operator only");
      const token = randomBytes(32).toString('base64url'), expires = now() + ttlMs;
      const s = { who: String(who), operator: String(operator), chatId: String(chatId), scope: node ? null : { surface: String(surface), chatId: String(chatId), title: title ? String(title) : null }, expires, confirmed: false };
      s.timer = timer(() => end(token), ttlMs); s.timer?.unref?.();
      live.set(token, s);
      return { token, expires };
    },
    // The session or null; compared in constant time against every live token.
    check(token) {
      sweep();
      const given = Buffer.from(String(token ?? ''));
      let hit = null;
      for (const [t, s] of live) {
        const have = Buffer.from(t);
        if (have.length === given.length && timingSafeEqual(have, given)) hit = s;
      }
      return hit;
    },
    // A browser claimed the session. Once.
    activate(token) {
      const s = live.get(token);
      if (!s || s.confirmed) return false;
      s.confirmed = true;
      try { onOpened(s); } catch { /* an audit line must not undo the claim */ }
      return true;
    },
    end,
    count: () => { sweep(); return live.size; },
  };
}

// sub: the path parts after <base>secret/ ([token, …rest]). chatFolder: the group's conversation folder or null.
export function createSecretsPage({ home, sessions, chatFolder = async () => null, base, json, readBody, audit = () => {}, now = () => Date.now(), log = () => {} }) {
  const headers = (type, csp = "default-src 'none'") => ({
    'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp,
  });
  const text = (res, type, body, csp) => { res.writeHead(200, headers(type, csp)); res.end(body); };
  const fail = (res, status, error, extra = {}) => json(res, status, { error }, { ...headers('application/json; charset=utf-8'), ...extra });
  const send = (res, body) => json(res, 200, body, headers('application/json; charset=utf-8'));
  const auditSafe = (a) => { try { audit(a); } catch (e) { log(`secret audit failed — ${e?.message ?? e}`); } };
  let misses = [];  // recent wrong-token hits

  return async function serve(req, res, url, [token, ...rest]) {
    const session = sessions.check(token);
    if (!session) {
      const n = now();
      misses = misses.filter((t) => t > n - MISS_WINDOW_MS); misses.push(n);
      if (misses.length <= MISS_LIMIT) log(`secrets page: unknown or expired token from ${req.headers?.['cf-connecting-ip'] ?? req.socket?.remoteAddress ?? '?'} (${misses.length} in the last minute)`);
      else if (misses.length === MISS_LIMIT + 1) log(`secrets page: over ${MISS_LIMIT} wrong tokens in a minute, refusing more`);
      if (misses.length > MISS_LIMIT) return fail(res, 429, 'too many requests', { 'Retry-After': String(MISS_WINDOW_MS / 1000) });
      return fail(res, 404, 'not found');
    }
    const route = rest.join('/');
    const prefix = `${base}secret/${token}`;
    if (!session.claim) {  // unclaimed: only the Open button or the claim
      if (route === '' && req.method === 'GET') return text(res, 'text/html; charset=utf-8', CLAIM_PAGE(`${prefix}/claim${url.search.replace(/[^?&=\w.%-]/g, '')}`), "default-src 'none'; form-action 'self'");
      if (route !== 'claim' || req.method !== 'POST') return fail(res, 404, 'not found');
      const cookie = randomBytes(32).toString('base64url');
      session.claim = sha(cookie);
      sessions.activate(token);
      const maxAge = Math.max(1, Math.ceil((session.expires - now()) / 1000));
      log(`secrets page opened in a browser for ${session.who}'s link`);
      res.writeHead(303, { ...headers('text/plain'), Location: `${prefix}${url.search}`, 'Set-Cookie': `${COOKIE}=${cookie}; HttpOnly; Secure; SameSite=Strict; Path=${prefix}; Max-Age=${maxAge}` });
      return res.end();
    }
    const given = /(?:^|;\s*)secret_session=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
    if (!given || !timingSafeEqual(sha(given), session.claim)) return fail(res, 404, 'not found');  // claimed by another browser
    const method = (m) => (req.method === m ? true : (json(res, 405, { error: 'method not allowed' }, { ...headers('application/json; charset=utf-8'), Allow: m }), false));
    if (route === '' || route === 'page.js' || route === 'crypto.js') {
      if (!method('GET')) return;
      if (route === 'page.js') return text(res, 'text/javascript; charset=utf-8', SCRIPT.replaceAll('__PREFIX__', prefix), "default-src 'none'");
      if (route === 'crypto.js') return text(res, 'text/javascript; charset=utf-8', CRYPTO, "default-src 'none'");
      const nonce = randomBytes(16).toString('base64');
      return text(res, 'text/html; charset=utf-8', PAGE.replaceAll('__PREFIX__', prefix).replaceAll('__NONCE__', nonce),
        `default-src 'none'; script-src 'self'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    }
    // Scope comes from the session only; a group with no known folder gets nothing, never another scope.
    let scope = null;
    if (session.scope && route.startsWith('api/') && route !== 'api/end') {
      let dir = null;
      try { dir = await chatFolder({ surface: session.scope.surface, chatId: session.scope.chatId }); } catch (e) { log(`secrets page: folder of ${session.scope.chatId}: ${e?.message ?? e}`); }
      if (!dir) return fail(res, 409, 'this chat has no conversation folder to keep secrets in');
      scope = { dir: chatSecretsDir(dir) };
    }
    if (route === 'api/list') {
      if (!method('GET')) return;
      return send(res, { who: session.who, expires: session.expires, scope: { kind: session.scope ? 'chat' : 'node', title: session.scope?.title ?? null }, secrets: listSecrets(home, scope) });
    }
    if (route === 'api/secret') {
      if (!method('GET')) return;
      const name = url.searchParams.get('name') ?? '';
      const secret = getSecret(home, name, scope);
      return secret ? send(res, { secret, history: secretHistory(home, name, scope) }) : fail(res, 404, 'no such secret');
    }
    if (route === 'api/end') {
      if (!method('POST')) return;
      send(res, { ok: true });
      sessions.end(token);
      return;
    }
    if (route === 'api/purge') {
      if (!method('POST')) return;
      const raw = await readBody(req, 4096);
      let name = null;
      try { name = JSON.parse(raw ?? 'null')?.name; } catch { /* answered below */ }
      try {
        const n = purgeHistory(home, typeof name === 'string' ? name : undefined, scope);
        log(`secret ${name} history forgotten by ${session.who} (${n})`);
        auditSafe({ name, action: 'forgot history', who: session.who, kind: 'history' });
        return send(res, { ok: true, forgotten: n, history: secretHistory(home, name, scope) });
      } catch (e) { return fail(res, 400, e?.message ?? String(e)); }
    }
    if (route === 'api/save') {
      if (!method('POST')) return;
      const raw = await readBody(req, MAX_SECRET_BYTES + 4096);
      let body = null;
      try { body = raw == null ? null : JSON.parse(raw); } catch { /* answered below */ }
      if (raw == null) return fail(res, 413, 'value over 64 KB');
      if (!body || typeof body !== 'object') return fail(res, 400, 'bad request');
      const { name, value, from } = body;
      try {
        const r = saveSecret(home, name, value, session.who, { from: typeof from === 'string' && from ? from : null, now, scope });
        const kind = r.locked ? 'encrypted' : 'plain';
        log(`secret ${name} ${r.action} by ${session.who} (${kind})`);
        auditSafe({ name: r.action === 'renamed' ? `${from} → ${name}` : name, action: r.action, who: session.who, kind });
        return send(res, { ok: true, action: r.action, secret: getSecret(home, name, scope), history: secretHistory(home, name, scope) });
      } catch (e) { return fail(res, 400, e?.message ?? String(e)); }
    }
    return fail(res, 404, 'not found');
  };
}

/**
 * The door the tunnel points at: a loopback listener on an ephemeral port serving only /secret/…, so
 * the public URL reaches nothing else on this node.
 */
export function createSecretsDoor({ page, json, host = '127.0.0.1' }) {
  let server = null, port = null;
  const plain = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  return {
    get port() { return port; },
    async start() {
      if (server) return port;
      const s = createServer((req, res) => {
        const url = new URL(req.url, 'http://door');
        if (!url.pathname.startsWith('/secret/')) return json(res, 404, { error: 'not found' }, plain);
        Promise.resolve(page(req, res, url, url.pathname.slice('/secret/'.length).split('/'))).catch(() => { if (!res.headersSent) json(res, 500, { error: 'error' }, plain); else res.end(); });
      });
      await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, host, resolve); });
      server = s; port = s.address().port;
      return port;
    },
    stop() { const s = server; server = null; port = null; s?.closeAllConnections?.(); return new Promise((r) => (s ? s.close(() => r()) : r())); },
    isOpen: () => !!server,
  };
}

/**
 * open(…) → { url, expires, via }: <appUrl>/secret/<token>, else <publicUrl>/<path>/secret/<token>,
 * else a tunnel to the door. Wire onEnd to `ended`: the last session closes the tunnel and door.
 */
export function createSecretLink({ sessions, door, tunnel, httpLimb = () => false, appLimb = () => false }) {
  return {
    async open({ who, operator, chatId, surface, title = null, isOperator = false, node = false, name, publicUrl = '', path = 'ayde', appUrl = '' }) {
      const { token, expires } = sessions.open({ who, operator, chatId, surface, title, isOperator, node });
      const q = name ? `?name=${encodeURIComponent(name)}` : '';
      try {
        const app = String(appUrl ?? '').trim().replace(/\/+$/, '');
        if (app) {
          if (!appLimb()) throw new Error('limbs.app.public_url is set but the app limb is not running here (limbs.app.port): unset it to use another link');
          return { url: `${app}/secret/${token}${q}`, expires, via: 'app_public_url' };
        }
        const site = String(publicUrl ?? '').trim().replace(/\/+$/, '');
        if (site) {
          if (!httpLimb()) throw new Error('limbs.http.public_url is set but this node has no http limb (limbs.http.port): unset it to use a tunnel');
          return { url: `${site}/${path}/secret/${token}${q}`, expires, via: 'public_url' };
        }
        await door.start();
        const t = await tunnel.open(SECRET_KEY);
        return { url: `${t.url}/secret/${token}${q}`, expires, via: 'tunnel' };
      } catch (e) { sessions.end(token); throw e; }
    },
    ended(_session, remaining) { if (remaining === 0) { tunnel?.close(SECRET_KEY); Promise.resolve(door?.stop()).catch(() => {}); } },
  };
}

// The tunnel's `screens` for SECRET_KEY: viewers are the live sessions, so a tunnel left by a restart
// closes itself.
export const secretScreens = ({ door, sessions }) => ({ portsOf: () => (door.port ? { webPort: door.port } : null), viewers: () => sessions.count() });
