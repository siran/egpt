// browser-screen.mjs — THE BROWSER SCREEN OF A DESKTOP NODE (operator 2026-12-15: "a link that opens kg's browser on my phone,
// like a tunnel"): /<handle> browser, on a node with no virtual screens (Windows), answers with
// <limbs.app.public_url>/screen/<token>; the page shows the group's Chrome live and takes taps, drags and keys. The app limb's own
// server (behind its HTTPS front door) serves it, ahead of and apart from the device auth, like the secrets page
// (http-secrets.mjs): no VNC, no tunnel. Linux container nodes keep their noVNC screens and tunnel (browser-screens.mjs).
//
//   /screen/<token>[/]      not claimed: an Open button only (a link-preview bot's GET changes nothing); claimed, by this browser: the page
//   /screen/<token>/claim   POST, once: the first browser to press Open gets the owner cookie (screen_session, HttpOnly, Secure, SameSite=Strict,
//                           Path=/screen/<token>; a hash of it is kept here) and the page opens at once; no confirmation in chat
//   /screen/<token>/page.js its script;  /screen/<token>/ws  the WebSocket (upgrade), owner cookie only, one live at a time (a newer one replaces)
//   anything else, any other browser, an unknown or ended token → 404 (wrong tokens are logged and rate-limited)
// On the WebSocket: JSON text both ways, and the picture as a binary jpeg right after its {t:'frame', …metadata}. The page sends
// {t:'tap'|'wheel'|'text'|'key'|'nav'|'back'|'forward'|'reload'|'tab'|'newtab'|'tabs'} (screen-view.mjs maps them to CDP).
// LIFETIME: a link nobody opens ends after 15 minutes; an opened one lasts while it is used: it ends after chrome.idle_minutes (default 30)
// with no input from the page (a tap, a key, an address, a tab — the picture and the ping are not input) unless it was opened with `keep`; at
// /browser stop or close; when the group's Chrome goes away. A restart of the spine ends every link. One link per group: asking again ends
// the old one. Opening and closing are audited (the group and the reason, never the screen).
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createChannelTransport } from '../tools/cdp.mjs';
import { createScreenView } from '../tools/screen-view.mjs';

export const SCREEN_CLAIM_MS = 15 * 60_000;   // a link nobody opened
export const SCREEN_SWEEP_MS = 15_000;
const MISS_LIMIT = 20, MISS_WINDOW_MS = 60_000;
const WS_PING_MS = 20_000;
const MAX_MESSAGE = 16 * 1024;
const COOKIE = 'screen_session';
const file = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
const sha = (v) => createHash('sha256').update(String(v)).digest();
const CLAIM_PAGE = (action) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title>Browser</title>
<form method="post" action="${action}"><p>The first browser to open this link owns it.</p><button type="submit" style="font-size:1.2em;padding:.5em 1.5em">Open</button></form></html>
`;
const PAGE = file('browser-screen.html'), SCRIPT = file('browser-screen.js');

/**
 * @param {object} o
 * @param {() => number} [o.idleMinutes]  chrome.idle_minutes, read live: minutes of no input before a link ends; 0 = never
 * @param {() => boolean} [o.appLimb]     the app limb is running on this node
 * @param {(a: object) => void} [o.audit] { action: 'opened'|'closed', group, who, reason? }
 * @param {(session: object, reason: string) => void} [o.onEnded]  a link ended (commands tells the chat when it was idleness)
 * Seams: now, json (limb-panel.mjs), timer/untimer, WebSocketServer.
 */
export function createScreenHub({ now = () => Date.now(), idleMinutes = () => 30, appLimb = () => true, audit = () => {}, onEnded = () => {}, json, log = () => {}, timer = setInterval, untimer = clearInterval, makeTransport = createChannelTransport, makeView = createScreenView }) {
  const live = new Map();   // token → session
  let clientOf = null;       // (group) → { client } | null, set by commands (attach): the group's Chrome in the spine's pool
  let ended = onEnded;
  let misses = [];
  let sweeper = null;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  const transports = new WeakMap();   // a group Chrome's channel → the one transport on it
  const auditSafe = (a) => { try { audit(a); } catch (e) { log(`screen audit failed — ${e?.message ?? e}`); } };
  const headers = (type, csp = "default-src 'none'") => ({
    'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp,
  });
  const text = (res, type, body, csp) => { res.writeHead(200, headers(type, csp)); res.end(body); };
  const fail = (res, status, error, extra = {}) => json(res, status, { error }, { ...headers('application/json; charset=utf-8'), ...extra });

  function check(token) {
    const given = Buffer.from(String(token ?? ''));
    let hit = null;
    for (const [t, s] of live) {
      const have = Buffer.from(t);
      if (have.length === given.length && timingSafeEqual(have, given)) hit = s;   // every token compared, constant time
    }
    return hit;
  }
  function miss(req) {
    const n = now();
    misses = misses.filter((t) => t > n - MISS_WINDOW_MS); misses.push(n);
    if (misses.length <= MISS_LIMIT) log(`screen page: unknown or ended token from ${req.headers?.['cf-connecting-ip'] ?? req.socket?.remoteAddress ?? '?'} (${misses.length} in the last minute)`);
    else if (misses.length === MISS_LIMIT + 1) log(`screen page: over ${MISS_LIMIT} wrong tokens in a minute, refusing more`);
    return misses.length > MISS_LIMIT;
  }
  const ownerOf = (s, req) => {
    const given = /(?:^|;\s*)screen_session=([^;]*)/.exec(req.headers?.cookie ?? '')?.[1];
    return !!(s.claim && given && timingSafeEqual(sha(given), s.claim));
  };

  function end(token, reason) {
    const s = live.get(token);
    if (!s) return false;
    live.delete(token);
    if (s.conn) { dropConn(s, { t: 'ended', reason }, 4000); }
    auditSafe({ action: 'closed', group: s.group, who: s.who, reason });
    log(`screen of "${s.group}" closed — ${reason}`);
    try { ended(s, reason); } catch (e) { log(`screen onEnded failed — ${e?.message ?? e}`); }
    if (!live.size && sweeper) { untimer(sweeper); sweeper = null; }
    return true;
  }
  function dropConn(s, last, code) {
    const c = s.conn;
    s.conn = null;
    if (!c) return;
    try { if (last) c.ws.send(JSON.stringify(last)); } catch { /* gone */ }
    try { c.ws.close(code, last?.reason ? String(last.reason).slice(0, 100) : ''); } catch { /* gone */ }
    c.view?.close().catch(() => {});
    clearInterval(c.ping);
  }
  const byGroup = (group) => [...live.entries()].find(([, s]) => s.group === group)?.[0] ?? null;

  function sweep() {
    const n = now();
    const idle = Number(idleMinutes()) || 0;
    for (const [token, s] of [...live]) {
      if (!s.claim) { if (n - s.created >= SCREEN_CLAIM_MS) end(token, 'link not opened'); continue; }
      if (!s.keep && idle > 0 && n - s.lastInput >= idle * 60_000) end(token, `idle ${idle} min`);
    }
  }

  // The group's Chrome, up (or not): { client } — the spine's own connection, never launched here.
  async function chromeOf(group) {
    const r = clientOf ? await clientOf(group) : null;
    if (!r?.client || typeof r.client.channel !== 'function') return null;
    return r.client;
  }
  async function transportOf(client) {
    const channel = await client.channel();
    if (channel.closed) return null;
    if (!transports.has(channel)) transports.set(channel, makeTransport(channel));
    return { channel, transport: transports.get(channel) };
  }

  async function connect(s, ws) {
    if (s.conn) dropConn(s, { t: 'ended', reason: 'opened in another window' }, 4001);
    const conn = { ws, view: null, ping: null };
    s.conn = conn;
    conn.ping = setInterval(() => { try { ws.ping(); } catch { /* closing */ } }, WS_PING_MS);
    conn.ping.unref?.();
    const emit = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
    ws.on('close', () => { if (s.conn === conn) { s.conn = null; clearInterval(conn.ping); } conn.view?.close().catch(() => {}); });
    ws.on('error', (e) => log(`screen ws "${s.group}": ${e?.message ?? e}`));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m = null;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'ping') return emit({ t: 'pong' });
      if (m.t === 'close') return void end(s.token, 'closed from the page');
      if (['tap', 'wheel', 'text', 'key', 'nav', 'back', 'forward', 'reload', 'tab', 'newtab'].includes(m.t)) s.lastInput = now();
      conn.view?.input(m);
    });
    try {
      const client = await chromeOf(s.group);
      const t = client ? await transportOf(client) : null;
      if (!t) { emit({ t: 'status', text: `the "${s.group}" browser is not running` }); return end(s.token, 'the browser is not running'); }
      t.channel.onClose(() => { if (s.conn === conn) end(s.token, 'the browser closed'); });
      conn.view = makeView({
        transport: t.transport,
        emit,
        emitFrame: (buf, done) => { if (ws.readyState !== 1) return done(); ws.send(buf, { binary: true }, () => done()); },
        onGone: () => { end(s.token, 'the browser closed'); },
        log,
      });
      if (ws.readyState !== 1) { conn.view.close().catch(() => {}); return; }
      emit({ t: 'hello', group: s.group });
      await conn.view.start();
    } catch (e) {
      log(`screen of "${s.group}" could not start — ${e?.message ?? e}`);
      emit({ t: 'status', text: `could not show the browser — ${e?.message ?? e}` });
    }
  }

  const prefixOf = (token) => `/screen/${token}`;
  const gate = (req, res, token) => {
    const s = check(token);
    if (s) return s;
    if (miss(req)) fail(res, 429, 'too many requests', { 'Retry-After': String(MISS_WINDOW_MS / 1000) });
    else fail(res, 404, 'not found');
    return null;
  };

  // Safari before 15 does not count wss: on the same host as 'self'.
  const wsHost = (req) => { const h = String(req.headers?.host ?? ''); return /^[\w.-]+(:\d+)?$/.test(h) ? ` wss://${h}` : ''; };
  // serve(req, res, url, [token, …rest]): the routes after /screen/.
  async function serve(req, res, url, [token, ...rest]) {
    const s = gate(req, res, token);
    if (!s) return;
    const route = rest.join('/');
    const prefix = prefixOf(token);
    if (!s.claim) {   // the Open button (a GET changes nothing) or the claim itself, nothing else
      if (route === '' && req.method === 'GET') return text(res, 'text/html; charset=utf-8', CLAIM_PAGE(`${prefix}/claim`), "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
      if (route !== 'claim' || req.method !== 'POST') return fail(res, 404, 'not found');
      const cookie = randomBytes(32).toString('base64url');
      s.claim = sha(cookie);
      s.lastInput = now();   // the idle clock starts when it is opened
      auditSafe({ action: 'claimed', group: s.group, who: s.who });
      log(`screen of "${s.group}" opened in a browser (${s.who}'s link)`);
      res.writeHead(303, { ...headers('text/plain'), Location: `${prefix}/`, 'Set-Cookie': `${COOKIE}=${cookie}; HttpOnly; Secure; SameSite=Strict; Path=${prefix}` });
      return res.end();
    }
    if (!ownerOf(s, req)) return fail(res, 404, 'not found');   // claimed by another browser
    if (req.method !== 'GET') return fail(res, 405, 'method not allowed', { Allow: 'GET' });
    if (route === 'page.js') return text(res, 'text/javascript; charset=utf-8', SCRIPT.replaceAll('__PREFIX__', prefix), "default-src 'none'");
    if (route === '') {
      const nonce = randomBytes(16).toString('base64');
      return text(res, 'text/html; charset=utf-8', PAGE.replaceAll('__PREFIX__', prefix).replaceAll('__NONCE__', nonce),
        `default-src 'none'; script-src 'self'; style-src 'nonce-${nonce}'; img-src 'self' blob: data:; connect-src 'self'${wsHost(req)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    }
    return fail(res, 404, 'not found');
  }

  // The upgrade of /screen/<token>/ws: refused with a bare status line, like any other wrong request.
  function upgrade(req, socket, head, [token, ...rest]) {
    const refuse = (status, line) => { try { socket.end(`HTTP/1.1 ${status} ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ } };
    const s = check(token);
    if (!s) { const limited = miss(req); return refuse(limited ? 429 : 404, limited ? 'Too Many Requests' : 'Not Found'); }
    const origin = req.headers?.origin;
    let sameOrigin = true;
    if (origin) { try { sameOrigin = new URL(origin).host === req.headers.host; } catch { sameOrigin = false; } }
    if (rest.join('/') !== 'ws' || !s.claim || !ownerOf(s, req) || !sameOrigin) return refuse(404, 'Not Found');
    wss.handleUpgrade(req, socket, head, (ws) => { connect(s, ws); });
  }

  return {
    // commands: clientOf(group) → { client } | null (the group's Chrome in the spine's pool, never launched here); onEnded(session, reason) → a line to its chat.
    attach({ clientOf: c = null, onEnded: e = null } = {}) { if (c) clientOf = c; if (e) ended = e; },
    // A link for `group` → { token, path: '/screen/<token>' }. A link already open for the group ends first.
    open({ group, chatId = null, who = 'operator', keep = false, appUrl = '' }) {
      const app = String(appUrl ?? '').trim().replace(/\/+$/, '');
      if (!app) throw new Error('limbs.app.public_url is not set');
      if (!appLimb()) throw new Error('limbs.app.public_url is set but the app limb is not running here (limbs.app.port): unset it to use another link');
      const old = byGroup(group);
      if (old) end(old, 'replaced by a new link');
      const token = randomBytes(32).toString('base64url');
      live.set(token, { token, group, chatId, who: String(who), keep: !!keep, created: now(), lastInput: now(), claim: null, conn: null });
      auditSafe({ action: 'opened', group, who: String(who), keep: !!keep });
      log(`screen of "${group}" opened for ${who}${keep ? ' (kept)' : ''}`);
      if (!sweeper) { sweeper = timer(sweep, SCREEN_SWEEP_MS); sweeper.unref?.(); }
      return { token, url: `${app}${prefixOf(token)}` };
    },
    // Ends the group's link; false when none is open.
    close: (group, reason = 'closed') => { const t = byGroup(group); return t ? end(t, reason) : false; },
    isOpen: (group) => byGroup(group) != null,
    groups: () => [...live.values()].map((s) => s.group),
    sweep,
    serve,
    upgrade,
    stop() { for (const t of [...live.keys()]) end(t, 'the spine stopped'); if (sweeper) { untimer(sweeper); sweeper = null; } wss.close(); },
    // For app.mjs: serve /screen/… only while limbs.app.public_url is set (commands' condition for giving that link). Set by boot.
    enabled: () => true,
  };
}
