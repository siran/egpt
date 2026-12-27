// The website chatbox limb (limbs.http): node:http under a path prefix, one conversation per visitor
// session (conversation_by: identity: per signed identity). Behind the port adapter like telegram.mjs.
// Chat id `http:<client>-<sid>`; sid hashes the session token, so the credential never reaches a log,
// folder name or transcript.
//   POST <path>/<client>/messages    {session?, text, id?, identity?} → {session, message, cold}
//        a repeated id gets the first answer; cold: not spoken to in COLD_MS.
//        {kind: init, session?, identity, prime_text?} → {session}: the widget's page load. init: true
//        records one line; init: prime sends prime_text as the visitor's first line (not if it has lines)
//   GET  <path>/<client>/messages?session=&since=&identity=   → {session, seq, messages}
//   GET  <path>/<client>/events?session=&since=&identity=     SSE: each message posted, edited, settled
//   POST <path>/<client>/end         {session, identity?} → {ok}: a fresh thread, history cleared
//   GET  <path>/<client>/info        {client, title, max_chars, init, places}
//   GET  <path>/<client>/<file>      a UI file from the client's `ui:` folders (the UI is a plugin,
//        github.com/siran/chatboxes-egpt, with a skin folder over it)
//   GET  <ayde.path>/                the team's read-only browser of EGPT_HOME (http-ayde.mjs), HTTP
//        Basic; public (proxied) requests only up to ayde.public_max_level
//   POST <ayde.path>/say             {client, key, text}: a support line into a live conversation
//   <ayde.path>/secret/<token>/…     the secrets page (http-secrets.mjs); the token is its auth
//   GET  <ayde.path>/logout          401 plus a page that overwrites the cached logins
// before_line (per client): awaited before each visitor line; exit 0 lets it through, else
// {blocked, say}: the line is recorded only and the being says its fail_text.
// A signed visitor gets chat_title and chat_subtitle (templates over the identity's claims) for
// /ayde's lists; the title also names the conversation's folder. Unsigned: <client>-<key>.
// The last messages of a session are kept in <stateDir>/http-messages/<sid>.json across restarts.
// identity (per client, off by default): the host page's signed user, base64url(JSON).base64url(HMAC-SHA256);
// a session belongs to the identity it started with.
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, unlink, stat, realpath } from 'node:fs/promises';
import { join, resolve, isAbsolute, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { mentionStatus } from '../auto-mode.mjs';
import { stripInvisible } from '../invisible.mjs';
import { createBrowser, checkUser, LEVELS, RESERVED_USER, SUPPORT } from './http-ayde.mjs';
import { createSecretsPage } from './http-secrets.mjs';
import { json, readBody, sinceOf, startServer, createRetries, createPanels, windowWait, ID_RE, PING_MS } from './limb-panel.mjs';

export const HTTP_PREFIX = 'http:';
export const SUPPORT_MODE = 'accum';  // the mode that gates a support line; visitor lines keep the conversation's
export const isHttpChatId = (id) => String(id ?? '').startsWith(HTTP_PREFIX);
const CHAT_RE = /^http:([a-z0-9][a-z0-9_-]*)-([0-9a-f]{16})$/;
export const httpClientOf = (chatId) => CHAT_RE.exec(String(chatId ?? ''))?.[1] ?? null;
export const CLIENT_RE = /^[a-z0-9][a-z0-9_-]*$/;

export const HTTP_DEFAULTS = Object.freeze({ path: '/chat', maxChars: 4000, rateMessages: 30, rateMinutes: 10, newSessions: 30, newSessionsMinutes: 60, sessionDays: 365 });
// A team topic (team_group) is a view of the visitor's conversation, never its own (room-relay.mjs).
// The limb's own texts; the panel's are the skin's (UI_KEYS: only to log that they moved).
export const HTTP_STRINGS = Object.freeze({
  identity: 'No pudimos verificar tu sesión. Recarga la página o vuelve a iniciar sesión.',  // the 401's message
  ended: '🔚 El visitante terminó la conversación. Lo siguiente es una conversación nueva.',  // to the team topic
  earlier: '(conversación iniciada antes: {n} mensajes)',  // heads the recap a team topic gets when seated
});
const UI_KEYS = Object.freeze(['open', 'close', 'placeholder', 'send', 'error', 'too_long', 'too_many', 'unavailable', 'end', 'end_confirm',
  'end_yes', 'cancel', 'support', 'intro', 'waiting', 'waiting_cold', 'prime_text']);
const RECAP_LINES = 5, RECAP_CHARS = 300;
const SESSIONS_FILE = 'http-sessions.json';
const MESSAGES_DIR = 'http-messages';
// A UI file: a flat name with one of these extensions, up to UI_FILE_MAX bytes.
const UI_TYPES = Object.freeze({
  js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', woff2: 'font/woff2',
});
const UI_FILE_RE = new RegExp(`^[A-Za-z0-9][A-Za-z0-9_.-]*\\.(${Object.keys(UI_TYPES).join('|')})$`);
const UI_FILE_MAX = 2 * 1024 * 1024;

const sidOf = (token) => createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
const posInt = (v, d) => (Number.isInteger(v) && v > 0 ? v : d);

export const IDENTITY_MODES = Object.freeze(['off', 'optional', 'required']);
export const IDENTITY_CLAIMS = Object.freeze(['abrin', 'username']);  // the default required claims and key
const IDENTITY_MAX = 2048;
const IDENTITY_RE = /^([A-Za-z0-9_-]+={0,2})\.([A-Za-z0-9_-]+={0,2})$/;
const FIELD_MAX = 80;
const field = (v) => ((typeof v === 'string' || typeof v === 'number')
  ? [...stripInvisible(String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, FIELD_MAX).join('')
  : '');
// The payload of a signed, unexpired token, or { why: 'invalid' | 'expired' }.
function signedPayload(token, key, nowMs) {
  const m = typeof token === 'string' && token.length <= IDENTITY_MAX ? IDENTITY_RE.exec(token) : null;
  if (!m) return { why: 'invalid' };
  const want = createHmac('sha256', key).update(m[1]).digest();
  const got = Buffer.from(m[2], 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { why: 'invalid' };
  let p;
  try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return { why: 'invalid' }; }
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.exp !== 'number' || !Number.isFinite(p.exp)) return { why: 'invalid' };
  if (p.exp * 1000 <= nowMs) return { why: 'expired' };
  return { p };
}
// { identity: {abrin, user_type, short_name, username, user_id?, claims, data?} } or { why }.
// claims: every scalar claim, exp too; each `required` one must be non-empty.
export function verifyIdentity(token, key, nowMs = Date.now(), required = IDENTITY_CLAIMS) {
  const { p, why } = signedPayload(token, key, nowMs);
  if (why) return { why };
  const claims = Object.fromEntries(Object.entries(p)
    .filter(([, v]) => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v))
    .map(([k, v]) => [k, typeof v === 'string' ? field(v) : v]));
  if (required.some((k) => !field(claims[k]))) return { why: 'invalid' };
  const identity = { abrin: field(p.abrin), user_type: field(p.user_type), short_name: field(p.short_name), username: field(p.username) };
  if (field(p.user_id)) identity.user_id = field(p.user_id);
  identity.claims = claims;
  // Structured claims (arrays, objects) apart from the scalar `claims` that titles and keys read.
  const data = Object.fromEntries(Object.entries(p).filter(([, v]) => v && typeof v === 'object').map(([k, v]) => [k, structured(v)]));
  if (Object.keys(data).length) identity.data = data;
  return { identity };
}
const structured = (v, d = 0) => (d > 3 ? undefined
  : typeof v === 'string' ? field(v)
  : typeof v === 'boolean' || Number.isFinite(v) ? v
  : Array.isArray(v) ? v.slice(0, 50).map((x) => structured(x, d + 1)).filter((x) => x !== undefined)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k, structured(x, d + 1)]).filter(([, x]) => x !== undefined))
  : undefined);
// What a being reads of a signed visitor: every claim but exp.
const signedAs = (identity) => JSON.stringify({ ...identity.claims, ...identity.data, exp: undefined });
const AYDE_REFUSED = (level) => (level === 'team' ? 'Sign in with your ayde user.' : `This needs the ${level} level: sign in with a ${level} user.`);
const AYDE_LOCKED = 'Too many failed logins. Wait 15 minutes.';
const AYDE_INTERNAL = (level) => `The ${level} level opens only from the internal network.`;
const LOGIN_FAILS = 10, LOGIN_MS = 15 * 60_000;  // failed ayde logins per address per LOGIN_MS → 429 for LOGIN_MS
// A signed identity's key: a hash of the client's key claims; null when unsigned.
const whoOf = (c, identity) => (identity ? createHash('sha256').update(JSON.stringify(c.key.map((k) => field(identity.claims[k])))).digest('hex').slice(0, 16) : null);

// A team topic's name: template over {abrin} {user_type} {short_name} {username} {title} {sid} and any
// given value; empty brackets and extra spaces go; nothing left: the default.
export const DEFAULT_TOPIC_TITLE = '{title} · {sid}';
export const TOPIC_TITLE_MAX = 128;
const TITLE_KEYS = ['abrin', 'user_type', 'short_name', 'username', 'title', 'sid'];
const fillTitle = (t, values, blank) => t.replace(/\{(\w+)\}/g, (all, k) => (blank || TITLE_KEYS.includes(k) || Object.hasOwn(values, k) ? field(values[k]) : all))
  .replace(/\(\s*\)|\[\s*\]/g, '').replace(/\s+/g, ' ').trim();
const cutTitle = (out, max) => {
  if (out.length <= max) return out;
  let cut = '';
  for (const ch of out) { if (cut.length + ch.length > max - 1) break; cut += ch; }
  return `${cut}…`;
};
export function renderTopicTitle(template, values = {}) {
  const out = (typeof template === 'string' && fillTitle(template, values)) || fillTitle(DEFAULT_TOPIC_TITLE, values);
  return cutTitle(out, TOPIC_TITLE_MAX);
}
// A signed chat's title or subtitle: any claim of the token; dangling separators go. '' when empty.
export const DEFAULT_CHAT_TITLE = '{abrin} · {short_name} · {username}', DEFAULT_CHAT_SUBTITLE = '{user_type}';
export const CHAT_TITLE_MAX = 255;  // chat_title also names a signed visitor's folder
export function renderChatLabel(template, claims = {}) {
  return cutTitle(fillTitle(String(template), claims, true).replace(/^[\s·|,-]+|[\s·|,-]+$/g, '').replace(/(?:\s*[·|])+(?=\s*[·|])/g, ''), CHAT_TITLE_MAX);
}

// `identity: <mode>` or `identity: { mode, required, key }` (default required); null if not a mode.
export const identityModeOf = (v) => {
  const mode = isMap(v) ? v.mode ?? 'required' : v;
  return mode == null || mode === false ? 'off' : IDENTITY_MODES.includes(mode) ? mode : null;
};
const HOUR_MS = 3600_000;
const COLD_MS = 4 * 60_000;  // quieter than this and the being starts cold (under the 5-minute prompt-cache lifetime)

// home: what a relative ui: folder is relative to.
function clientConfig(name, c = {}, home = null) {
  const given = isMap(c.strings) ? c.strings : {};
  const strings = { ...HTTP_STRINGS, ...Object.fromEntries(Object.entries(given).filter(([k]) => Object.hasOwn(HTTP_STRINGS, k))) };
  const maxChars = posInt(c.max_chars, HTTP_DEFAULTS.maxChars);
  const idc = isMap(c.identity) ? c.identity : {};
  const key = Array.isArray(idc.key) && idc.key.length ? idc.key.map(String) : IDENTITY_CLAIMS;
  const init = c.init === true || c.init === 'prime' ? c.init : false;  // prime: the init sends the page's opening phrase; true: record only
  // where the host page is: the names a line may say it comes from
  const places = new Set((Array.isArray(c.places) ? c.places : isMap(c.places) ? Object.keys(c.places) : []).map(String).filter((k) => CLIENT_RE.test(k)));
  const ui = (Array.isArray(c.ui) ? c.ui : c.ui == null ? [] : [c.ui]).map(String).filter(Boolean)
    .map((d) => (isAbsolute(d) || !home ? resolve(d) : resolve(home, d)));
  const title = String(c.title ?? '').trim() || name;
  // skin settings given here: ignored, named in the log
  const moved = [...new Set([...UI_KEYS.filter((k) => Object.hasOwn(c, k) || Object.hasOwn(given, k)),
    ...(isMap(c.places) && Object.values(c.places).some((v) => isMap(v) && (v.css != null || v.user_strip != null)) ? ['places css / user_strip'] : [])])];
  return {
    name,
    places,
    ui,
    moved,
    info: { client: name, title, max_chars: maxChars, init, places: [...places] },
    label: String(c.label ?? '').trim() || String(c.title ?? '').trim() || name,  // its section in /ayde
    being: c.being ? String(c.being) : null,
    origins: Array.isArray(c.allowed_origins) ? c.allowed_origins.map(String) : [],
    maxChars,
    rateMessages: posInt(c.rate?.messages, HTTP_DEFAULTS.rateMessages),
    rateMs: posInt(c.rate?.minutes, HTTP_DEFAULTS.rateMinutes) * 60_000,
    newCount: posInt(c.new_sessions?.count, HTTP_DEFAULTS.newSessions),
    newMs: posInt(c.new_sessions?.minutes, HTTP_DEFAULTS.newSessionsMinutes) * 60_000,
    idleMs: posInt(c.session_days, HTTP_DEFAULTS.sessionDays) * 24 * 3600_000,  // an idle session past this expires
    identity: identityModeOf(c.identity),
    required: [...new Set([...(Array.isArray(idc.required) ? idc.required.map(String) : IDENTITY_CLAIMS), ...key])],  // a key claim is required too
    key,
    chatTitle: typeof c.chat_title === 'string' && c.chat_title.trim() ? c.chat_title : DEFAULT_CHAT_TITLE,
    chatSubtitle: typeof c.chat_subtitle === 'string' && c.chat_subtitle.trim() ? c.chat_subtitle : DEFAULT_CHAT_SUBTITLE,
    byIdentity: c.conversation_by === 'identity',   // one conversation per signed identity, not per session
    identityTurns: posInt(c.rate?.turns_per_identity_per_hour, 0),  // 0: no per-identity budget
    init,
    identityText: strings.identity,
    ended: strings.ended,
    earlier: strings.earlier,
  };
}

// The chatboxes of a config, { <client>: config }: the one reader of limbs.http.clients and
// limbs.http.chatboxes. The latter names top-level blocks: a clients entry's keys, with the limb's
// strings flat beside them (beating a `strings:` map). The client is `client_name` (old name `url`),
// default the block name. A block beats a clients entry of the same client; a chatbox with no `ui:`
// takes limbs.http.ui.
const FLAT_STRINGS = Object.keys(HTTP_STRINGS).filter((k) => k !== 'identity');
const isMap = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
export const chatboxNames = (cfg) => (Array.isArray(cfg?.limbs?.http?.chatboxes) ? cfg.limbs.http.chatboxes.map(String) : []);
export function chatboxesOf(cfg, log = () => {}) {
  const http = cfg?.limbs?.http;
  if (http?.chatboxes != null && !Array.isArray(http.chatboxes)) log('limbs.http.chatboxes is not a list of block names — ignored');
  const out = {}, blockOf = {};
  for (const name of chatboxNames(cfg)) {
    if (!isMap(cfg[name])) { log(`limbs.http.chatboxes names ${name}, but there is no ${name}: block — skipped`); continue; }
    const { client_name, url, strings, ...keys } = cfg[name];
    if (client_name == null && url != null) log(`the ${name}: block's url is now client_name — rename it`);
    const client = String(client_name ?? url ?? name);
    if (blockOf[client]) { log(`the ${name}: block's client_name '${client}' is the ${blockOf[client]}: block's too — skipped`); continue; }
    blockOf[client] = name;
    const own = {}, flat = {};
    for (const [k, v] of Object.entries(keys)) (FLAT_STRINGS.includes(k) ? flat : own)[k] = v;
    out[client] = { ...own, strings: { ...(isMap(strings) ? strings : {}), ...flat } };
  }
  for (const [client, c] of Object.entries(isMap(http?.clients) ? http.clients : {})) {
    if (blockOf[client]) log(`limbs.http.clients.${client} and the ${blockOf[client]}: block are both chatbox '${client}' — the block wins`);
    else out[client] = c;
  }
  if (http?.ui != null) for (const [client, c] of Object.entries(out)) if (isMap(c) && c.ui == null) out[client] = { ...c, ui: http.ui };
  return out;
}

// Shared with the secrets door (http-secrets.mjs).
export { json, readBody };

export async function startHttpBridge({
  bind = '127.0.0.1',
  port,
  path = HTTP_DEFAULTS.path,
  clients: clientsCfg = {},  // chatboxesOf(config)
  home = null,  // what a relative ui: folder is relative to
  wakeWords,
  addressWithoutAt = true,
  trustProxy = false,  // the visitor's address: last X-Forwarded-For entry, else the socket's
  stateDir = null,
  beforeLine = null,  // awaited before each line enters; recap() → the panel's lines so far as text, or null
  onEnd = null,  // awaited by POST end before the history is cleared
  identityKey = () => null,  // (client) → its HMAC key, or null
  ayde = null,  // the team's browser of aydeRoot
  aydeRoot = null,  // EGPT_HOME
  aydeUsers = () => null,  // () → secrets/ayde.users text, or null; read on each request
  aydeRegistry = async () => null,  // () → conversations.yaml, for ayde.scope; read on each request
  secretChatFolder = async () => null,  // ({ surface, chatId }) → the group folder where a chat's secrets are kept
  secretSessions = null,  // the sessions /<handle> secret opens (http-secrets.mjs); null: no secrets page
  onSecret = () => {},  // audit line after each save or rename, never the value
  onIncoming,
  onLog: log = () => {},
  now = () => Date.now(),
  timeZone = null,  // /ayde's clock zone; null: UTC
} = {}) {
  const base = `/${String(path ?? '').replace(/^\/+|\/+$/g, '')}/`.replace(/^\/\/$/, '/');
  const clients = new Map();
  for (const [name, c] of Object.entries(clientsCfg && typeof clientsCfg === 'object' ? clientsCfg : {})) {
    if (!CLIENT_RE.test(name)) { log(`client '${name}' skipped — a client name is lowercase letters, digits, - and _`); continue; }
    const cc = clientConfig(name, c, home);
    if (cc.moved.length) log(`${name}: ${cc.moved.join(', ')} — the chatbox UI's now (its skin, in a ui: folder); ignored here`);
    if (!cc.ui.length) log(`${name}: no ui: folder — its page gets no widget (the API answers)`);
    if (!cc.identity) { log(`${name}: identity '${isMap(c.identity) ? c.identity.mode : c.identity}' is not ${IDENTITY_MODES.join(' | ')} — treated as required`); cc.identity = 'required'; }
    if (c.conversation_by != null && !['session', 'identity'].includes(c.conversation_by)) log(`${name}: conversation_by '${c.conversation_by}' is not session | identity — session`);
    if ((cc.byIdentity || cc.init) && cc.identity === 'off') log(`${name}: ${cc.init ? 'init' : 'conversation_by: identity'} needs identity optional | required — it is off`);
    clients.set(name, cc);
  }
  let aydeBase = ayde && (ayde.on === true || ayde.on === 'on') && aydeRoot ? `/${String(ayde.path ?? '/ayde').replace(/^\/+|\/+$/g, '')}/` : null;
  if (aydeBase && (aydeBase === '//' || aydeBase.startsWith(base) || base.startsWith(aydeBase))) { log(`ayde off — its path ${aydeBase} overlaps the chatbox's ${base}`); aydeBase = null; }
  let aydeCap = ayde?.public_max_level ?? 'team';   // the highest level a public request opens
  if (aydeBase && !LEVELS.includes(aydeCap)) { log(`ayde: public_max_level '${aydeCap}' is not ${LEVELS.join(' | ')} — treated as team`); aydeCap = 'team'; }

  // The secrets page shares /ayde's prefix, which a public proxy already routes.
  let secretBase = secretSessions && home ? `/${String(ayde?.path ?? '/ayde').replace(/^\/+|\/+$/g, '')}/` : null;
  if (secretBase && (secretBase === '//' || secretBase.startsWith(base) || base.startsWith(secretBase))) { log(`secrets page off — its path ${secretBase} overlaps the chatbox's ${base}`); secretBase = null; }

  // sid → { sid, client, lastAt, who, posts, chat }; client, lastAt and who (whoOf at start) persist.
  // chat: the conversation's panel; its key is the sid, or the identity's under conversation_by: identity.
  const sessions = new Map(), chats = new Map();
  const sessionsPath = stateDir ? join(stateDir, SESSIONS_FILE) : null;
  const messagesDir = stateDir ? join(stateDir, MESSAGES_DIR) : null;
  const view = (m) => ({ id: m.id, from: m.from, text: m.text, done: m.done, seq: m.seq, ...(m.by ? { by: m.by } : {}), ...(m.answers?.length ? { answers: m.answers } : {}) });
  const panels = createPanels({ dir: messagesDir, now, log, view });
  const { readLog, saveLog, append, nextTick } = panels;
  const live = (s, n = now()) => !!s && n - s.lastAt < (clients.get(s.client)?.idleMs ?? 0);
  const chatKeyOf = (client, sid, who) => (who && clients.get(client)?.byIdentity ? createHash('sha256').update(JSON.stringify([client, who])).digest('hex').slice(0, 16) : sid);
  const fresh = (client, lastAt, sid, log = [], who = null) => {
    const key = chatKeyOf(client, sid, who);
    if (!chats.has(key)) chats.set(key, panels.open(key, log, { client }));
    return { sid, client, lastAt, who, posts: [], chat: chats.get(key) };
  };
  if (sessionsPath) {
    try {
      const saved = JSON.parse(await readFile(sessionsPath, 'utf8'));
      for (const [sid, s] of Object.entries(saved ?? {})) {
        if (!clients.has(s?.client) || !live(s)) continue;
        const key = chatKeyOf(s.client, sid, s.who ?? null);
        const said = chats.has(key) ? [] : await readLog(key);
        sessions.set(sid, fresh(s.client, s.lastAt, sid, said ?? [], s.who ?? null));
        if (said === null && key !== sid) chats.get(key).isNew = true;  // conversation_by: identity was just switched on: the next line starts it
      }
    } catch (e) { if (e?.code !== 'ENOENT') log(`${sessionsPath} unreadable (${e?.message ?? e}) — starting with no sessions`); }
    for (const f of await readdir(messagesDir).catch(() => [])) {
      if (!chats.has(f.replace(/\.json$/, ''))) await unlink(join(messagesDir, f)).catch((e) => log(`could not remove ${f} — ${e?.message ?? e}`));
    }
  }
  // The panel goes with its last session.
  const forget = (sid) => {
    const { chat } = sessions.get(sid);
    sessions.delete(sid);
    if ([...sessions.values()].some((s) => s.chat === chat)) return;
    chats.delete(chat.key);
    panels.removeLog(chat.key);
  };
  const persist = () => {
    if (!sessionsPath) return;
    const n = now();
    const out = {};
    for (const [sid, s] of sessions) {
      if (live(s, n)) out[sid] = { client: s.client, lastAt: s.lastAt, ...(s.who ? { who: s.who } : {}) };
      else if (!s.chat.subs.size) forget(sid);
    }
    panels.chain(() => mkdir(stateDir, { recursive: true }).then(() => writeFile(sessionsPath, JSON.stringify(out), 'utf8')),
      (e) => log(`could not save ${sessionsPath} — ${e?.message ?? e}`));
  };

  const chatIdOf = (chat) => `${HTTP_PREFIX}${chat.client}-${chat.key}`;
  const chatOf = (chatId) => {
    const hit = CHAT_RE.exec(String(chatId ?? ''));
    const chat = hit && chats.get(hit[2]);
    return chat && chat.client === hit[1] ? chat : null;
  };
  // A known, unexpired token of this client, else null.
  const sessionOfToken = (c, token) => {
    if (typeof token !== 'string' || !token || token.length > 200) return null;
    const sid = sidOf(token);
    const s = sessions.get(sid);
    if (s?.client !== c.name) return null;
    if (live(s)) return { sid, s };
    forget(sid);
    return null;
  };
  // { identity } (null when unsigned is allowed), or { status, error } to refuse.
  const identityOf = (c, token) => {
    if (c.identity === 'off') return { identity: null };
    if (token == null || token === '') return c.identity === 'required' ? { status: 401, error: 'identity required' } : { identity: null };
    const key = identityKey(c.name);
    if (!key) { log(`${c.name}: a signed visitor refused — no key for this client`); return { status: 503, error: 'identity unavailable' }; }
    const r = verifyIdentity(token, key, now(), c.required);
    if (r.why) { log(`${c.name}: an ${r.why} identity refused`); return { status: 401, error: `identity ${r.why}` }; }
    // Non-enumerable, for before_line only: no log, title or JSON carries the token.
    Object.defineProperty(r.identity, 'token', { value: String(token), enumerable: false });
    return r;
  };
  const refuse = (c, res, idn, cors) => json(res, idn.status, { error: idn.error, ...(idn.status === 401 ? { message: c.identityText } : {}) }, cors);
  // A read or end needs the identity the session started with.
  const ownSession = (c, token, idn) => {
    const hit = sessionOfToken(c, token);
    return hit && (c.identity === 'off' || hit.s.who === whoOf(c, idn.identity)) ? hit : null;
  };

  const browser = aydeBase ? createBrowser({
    root: aydeRoot, json, log, now, scope: ayde.scope, registry: aydeRegistry, messagesDir, timeZone, say: (o) => supportLine(o),
    clients: [...clients.values()].map(({ name, label, idleMs }) => ({ name, label, idleMs })),
  }) : null;
  // A support line (POST /ayde say): shown as `support` and recorded. Gated by SUPPORT_MODE, so it
  // wakes the being only when it addresses it. Not session activity. null: no live session;
  // {error, status}: refused. Its text is never logged.
  const supportLine = async ({ client, key, user, text }) => {
    const c = clients.get(client), chat = chats.get(key);
    if (!c || chat?.client !== client) return null;
    if ([...text].length > c.maxChars) return { error: 'too long', status: 413, max: c.maxChars };
    const by = field(user), chatId = chatIdOf(chat), name = `${client}-${key}`;  // chat.name is the folder's; unset until the visitor's first line
    const m = append(chat, 'support', text, true, by ? { by } : {});
    const st = mentionStatus(text, wakeWords, { addressWithoutAt });
    log(`incoming [${name}] support ${by}`);
    deliver(text, {
      chatId, chatName: chat.name, chatType: 'private', network: 'http',
      userId: chatId, senderName: `${SUPPORT}${by}`, firstName: by,
      isSender: false, authorized: false, lineMode: SUPPORT_MODE,
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      replyToBot: false, isReaction: false, isTranscriptFromVoice: false,
      msgKey: m.id, msgTs: now(),
    });
    return view(m);
  };
  const secretsPage = secretBase ? createSecretsPage({ home, sessions: secretSessions, chatFolder: secretChatFolder, base: secretBase, json, readBody, audit: onSecret, now, log }) : null;
  const deliver = (body, from) => {
    try { return Promise.resolve(onIncoming?.(body, from)).catch((e) => log(`onIncoming threw — ${e?.message ?? e}`)); }
    catch (e) { log(`onIncoming threw — ${e?.message ?? e}`); }
  };

  const opened = new Map();  // `<client> <address>` → times it opened new sessions
  const turns = new Map();  // `<client> <who>` → its line times in the last hour
  const posted = createRetries();  // `<client> <id>`: a retried POST gets the first answer
  // Seconds until this session may post again, or 0.
  const rateWait = (c, s, n) => {
    const w = windowWait(s.posts, c.rateMessages, c.rateMs, n);
    s.posts = w.kept;
    return w.wait;
  };
  // For a team topic seated late: the line count and the last few settled lines.
  const recapOf = (c, chat, { header = true } = {}) => {
    const said = chat.log.filter((m) => m.done && m.text);
    if (!said.length) return null;
    const clip = (t) => ([...t].length > RECAP_CHARS ? `${[...t].slice(0, RECAP_CHARS).join('')}…` : t);
    return [...(header ? [c.earlier.replaceAll('{n}', String(said.length))] : []), ...said.slice(-RECAP_LINES).map((m) => `${m.from === 'visitor' ? 'visitor' : m.from === 'support' ? `support ${m.by}` : c.being}: ${clip(m.text)}`)].join('\n');
  };
  const addressOf = (req) => (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').map((a) => a.trim()).filter(Boolean).at(-1)) || req.socket.remoteAddress;

  // A visitor's line, typed or opening phrase: on the panel and delivered to the being.
  const visitorLine = (c, s, text, place, n, backlog = false) => {
    const chatId = chatIdOf(s.chat), name = `${c.name}-${s.chat.key}`;
    const m = append(s.chat, 'visitor', text, true);
    const st = mentionStatus(text, wakeWords, { addressWithoutAt });
    log(`incoming [${name}] visitor: ${JSON.stringify(text.slice(0, 60))}`);
    const recorded = deliver(place ? `(in ${place}) ${text}` : text, {
      chatId, chatName: s.chat.name ?? name, chatType: 'private', network: 'http',
      userId: chatId, senderName: 'visitor', firstName: 'visitor',
      isSender: false, authorized: false,  // visitors are strangers; allowed_users admits them
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      // every visitor line addresses the client's being
      backlog, replyToBot: !!c.being, replyToBeing: c.being, isReaction: false, isTranscriptFromVoice: false,
      msgKey: m.id, msgTs: n,
    });
    return { m, recorded };
  };

  async function post(c, req, res, cors) {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return json(res, 415, { error: 'send application/json' }, cors);
    const raw = await readBody(req, c.maxChars * 4 + 1024 + IDENTITY_MAX);
    if (raw == null) return json(res, 413, { error: 'too long', max_chars: c.maxChars }, cors);
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'not JSON' }, cors); }
    // init: prime with a phrase: the phrase IS the first line. A bare init records at most one
    // line, never dispatched (backlog).
    const opens = c.init && body?.kind === 'init';
    const opening = opens && c.init === 'prime' && typeof body?.prime_text === 'string' ? stripInvisible(body.prime_text).trim() : '';
    const init = opens && !opening;
    const text = opening || (opens ? '' : stripInvisible(String(body?.text ?? '')));
    if (!opens && !text.trim()) return json(res, 400, { error: 'empty message' }, cors);
    if ([...text].length > c.maxChars) return json(res, 413, { error: 'too long', max_chars: c.maxChars }, cors);
    const lined = !init;  // a line, or an init carrying the opening phrase
    // only a configured place counts; a stale page keeps chatting
    const place = typeof body?.place === 'string' && c.places.has(body.place) ? body.place : null;
    if (body?.place != null && !place) log(`${c.name}: place '${String(body.place).slice(0, 40)}' is not configured — no place`);
    const idn = identityOf(c, body?.identity);
    if (idn.status) return refuse(c, res, idn, cors);
    if (opens && !idn.identity) return refuse(c, res, { status: 401, error: 'identity required' }, cors);
    const who = whoOf(c, idn.identity);
    const key = typeof body?.id === 'string' && ID_RE.test(body.id) ? `${c.name} ${body.id}` : null;
    const again = key && posted.get(key);
    if (again) return answer(res, again, cors);
    const n = now();
    const budget = lined && c.identityTurns && who ? `${c.name} ${who}` : null;
    // rate.turns_per_identity_per_hour
    const { kept: spent, wait } = budget ? windowWait(turns.get(budget) ?? [], c.identityTurns, HOUR_MS, n) : { kept: [], wait: 0 };
    if (wait) {
      log(`${c.name}: a line refused — ${c.identityTurns} already from one identity in 60 min`);
      return json(res, 429, { error: 'too many messages from this identity', retry_after_s: wait }, { ...cors, 'Retry-After': String(wait) });
    }
    let token = body?.session, hit = sessionOfToken(c, token);
    if (hit && c.identity !== 'off' && hit.s.who !== who) { log(`${c.name}-${hit.sid}: another identity — a new session`); hit = null; }
    if (hit) {
      const wait = lined ? rateWait(c, hit.s, n) : 0;
      if (wait) return json(res, 429, { error: 'too many messages', retry_after_s: wait }, { ...cors, 'Retry-After': String(wait) });
    } else {
      const key = `${c.name} ${addressOf(req)}`;
      const times = (opened.get(key) ?? []).filter((t) => n - t < c.newMs);
      if (times.length >= c.newCount) {
        const wait = Math.ceil((times[0] + c.newMs - n) / 1000);
        log(`${c.name}: a new session refused — ${c.newCount} already opened from one address in ${c.newMs / 60_000} min`);
        return json(res, 429, { error: 'too many new sessions', retry_after_s: wait }, { ...cors, 'Retry-After': String(wait) });
      }
      opened.set(key, [...times, n]);
      do token = randomBytes(24).toString('base64url'); while (sessions.has(sidOf(token)));
      const sid = sidOf(token);
      hit = { sid, isNew: !chats.has(chatKeyOf(c.name, sid, who)), started: true };  // isNew: a new conversation
      hit.s = fresh(c.name, n, sid, [], who);
      sessions.set(sid, hit.s);
      log(`new session ${c.name}-${sid}`);
    }
    const { sid, s } = hit;
    const chatId = chatIdOf(s.chat), name = `${c.name}-${s.chat.key}`;
    const chat = idn.identity ? { title: renderChatLabel(c.chatTitle, idn.identity.claims), subtitle: renderChatLabel(c.chatSubtitle, idn.identity.claims) } : {};
    s.chat.name = chat.title || name;  // the conversation's name for the spine
    const cold = !(n - (s.chat.warmAt ?? -Infinity) < COLD_MS);  // read before this line warms it
    // Nothing to send: a bare init under prime, an opening into a thread that has lines, or a bare
    // init on a resumed session.
    const quiet = init ? c.init === 'prime' || !hit.started : opens && s.chat.log.length > 0;
    if (!quiet && !init) { s.posts.push(n); s.chat.warmAt = n; }
    if (budget && !quiet) turns.set(budget, [...spent, n]);
    s.lastAt = n;
    persist();
    if (quiet) return json(res, 200, { session: token }, cors);
    const isNew = !!(hit.isNew || s.chat.isNew);
    s.chat.isNew = false;
    const reply = (async () => {
      try {
        await beforeLine?.({ client: c.name, chatId, chatName: s.chat.name, isNew, init, recap: (o) => recapOf(c, s.chat, o), identity: idn.identity, ...chat });
      }
      catch (e) {
        log(`${c.name}-${sid}: before the line — ${e?.message ?? e}`);
        if (e?.refused) {  // the spine cannot place the chat (title taken): 409 and leave nothing
          if (hit.started) forget(sid);
          if (budget && !quiet) turns.set(budget, spent);
          persist();
          throw e;
        }
        if (e?.blocked) {  // blocked: record the line only, then the being says fail_text
          const { m, recorded } = visitorLine(c, s, text, place, n, true);
          Promise.resolve(recorded).then(() => e.say?.(text)).catch((x) => log(`${c.name}-${sid}: before_line fail_text not said — ${x?.message ?? x}`));
          return { session: token, message: view(m), cold };
        }
      }
      if (!init) return { session: token, message: view(visitorLine(c, s, text, place, n).m), cold };
      log(`incoming [${name}] the visitor opened the chatbox`);
      deliver(`(opened the chatbox${place ? ` in ${place}` : ''}, signed in as ${signedAs(idn.identity)})`, {  // on the record only
        chatId, chatName: s.chat.name, chatType: 'private', network: 'http',
        userId: chatId, senderName: 'visitor', firstName: 'visitor',
        isSender: false, authorized: false,
        backlog: true, replyToBot: !!c.being, replyToBeing: c.being, isReaction: false, isTranscriptFromVoice: false,
        msgKey: String(nextTick()), msgTs: n,
      });
      return { session: token };
    })();
    if (key) posted.keep(key, reply, n);
    return answer(res, reply, cors);
  }

  // A refused line is a 409; the holder of the title is only in the log.
  async function answer(res, reply, cors) {
    try { return json(res, 200, await reply, cors); }
    catch (e) { if (e?.refused) return json(res, 409, { error: 'title_taken', message: 'this name is already in use here' }, cors); throw e; }
  }

  // "End conversation": same session and token; onEnd starts a fresh thread, then history clears.
  async function end(c, req, res, cors) {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return json(res, 415, { error: 'send application/json' }, cors);
    const raw = await readBody(req, 1024 + IDENTITY_MAX);
    if (raw == null) return json(res, 413, { error: 'too long' }, cors);
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'not JSON' }, cors); }
    const idn = identityOf(c, body?.identity);
    if (idn.status) return refuse(c, res, idn, cors);
    const hit = ownSession(c, body?.session, idn);
    if (!hit) return json(res, 404, { error: 'unknown session' }, cors);
    const { sid, s } = hit;
    const n = now(), wait = rateWait(c, s, n);
    if (wait) return json(res, 429, { error: 'too many messages', retry_after_s: wait }, { ...cors, 'Retry-After': String(wait) });
    s.lastAt = n;
    persist();
    if (!s.chat.log.length) return json(res, 200, { ok: true }, cors);
    s.posts.push(n);
    try { await onEnd?.({ client: c.name, chatId: chatIdOf(s.chat), ended: c.ended }); }
    catch (e) { log(`end ${c.name}-${sid}: ${e?.message ?? e}`); return json(res, 500, { error: 'could not end the conversation' }, cors); }
    for (const m of s.chat.log) m.ended = true;
    s.chat.log = [];
    s.chat.warmAt = undefined;  // a fresh thread is cold
    saveLog(s.chat);
    log(`${c.name}-${sid}: the visitor ended the conversation`);
    return json(res, 200, { ok: true }, cors);
  }

  function list(c, req, res, url, cors) {
    const idn = identityOf(c, url.searchParams.get('identity'));
    if (idn.status) return refuse(c, res, idn, cors);
    const hit = ownSession(c, url.searchParams.get('session'), idn);
    if (!hit) return json(res, 404, { error: 'unknown session' }, cors);
    return json(res, 200, { session: url.searchParams.get('session'), ...panels.since(hit.s.chat, sinceOf(req, url)) }, cors);
  }
  function events(c, req, res, url, cors) {
    const idn = identityOf(c, url.searchParams.get('identity'));
    if (idn.status) return refuse(c, res, idn, cors);
    const hit = ownSession(c, url.searchParams.get('session'), idn);
    if (!hit) return json(res, 404, { error: 'unknown session' }, cors);
    panels.stream(res, hit.s.chat, sinceOf(req, url), cors);
  }

  // /ayde: off or no users file → 404. GET only (say: POST), no CORS, HTTP Basic; a level failing
  // answers 401 in its realm. logout comes first and is never counted or locked out. A request with
  // X-Forwarded-For or Forwarded is public: a right login above aydeCap gets 403, not 401 (which
  // would re-prompt), so only a right password reveals a level.
  const logins = new Map();  // address → { times, until }: failed logins
  async function aydeServe(req, res, url, sub) {
    const users = aydeUsers();
    if (!users || sub.length > 1) return json(res, 404, { error: 'not found' });
    const allow = sub[0] === 'say' ? 'POST' : 'GET';  // say is the one write
    if (req.method !== allow) return json(res, 405, { error: 'method not allowed' }, { Allow: allow });
    if (!sub.length) { res.writeHead(308, { Location: `${aydeBase.split('/').at(-2)}/${url.search}` }); return res.end(); }
    const call = sub[0] || null;
    const basic = /^Basic\s+(\S*)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const [user, ...rest] = basic == null ? [] : Buffer.from(basic, 'base64').toString('utf8').split(':');
    // The sign-out page's probe (reserved user) is not a person: before the lockout and password check.
    if (field(user) === RESERVED_USER) {
      if (call === 'logout' && url.searchParams.has('realm')) return browser.overwrite(res, url.searchParams.get('realm'));
      return browser.signOut(res, RESERVED_USER);
    }
    if (call === 'logout') return browser.signOut(res, field(user));
    const deny = (status, message, headers, more = {}) => {
      if (call) return json(res, status, { error: status === 429 ? 'too many failed logins' : status === 403 ? 'forbidden' : 'unauthorized', message, ...more }, headers);
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers });
      return res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>ayde</title><p>${message}</p></html>\n`);
    };
    const addr = addressOf(req), n = now();
    const rec = logins.get(addr) ?? { times: [], until: 0 };
    if (rec.until > n) {
      const wait = Math.ceil((rec.until - n) / 1000);
      return deny(429, AYDE_LOCKED, { 'Retry-After': String(wait) }, { retry_after_s: wait });
    }
    let who = null;
    if (basic != null) {
      // Counted before the slow check so parallel tries count too.
      rec.times = [...rec.times.filter((t) => n - t < LOGIN_MS), n];
      const tries = rec.times.length;
      if (tries >= LOGIN_FAILS) rec.until = n + LOGIN_MS;
      logins.set(addr, rec);
      const level = await checkUser(users, user, rest.join(':'));
      if (level) { logins.delete(addr); who = { user, level }; }
      else {
        log(`ayde: login refused for ${JSON.stringify(field(user))} from ${addr} (${tries}/${LOGIN_FAILS})`);
        if (tries >= LOGIN_FAILS) log(`ayde: ${addr} locked out for ${LOGIN_MS / 60_000} min`);
      }
    }
    if (who && (req.headers['x-forwarded-for'] != null || req.headers.forwarded != null) && LEVELS.indexOf(who.level) > LEVELS.indexOf(aydeCap)) {
      log(`ayde: ${field(who.user)} (${who.level}) refused from ${addr} — the ${who.level} level opens only from the internal network (public_max_level: ${aydeCap})`);
      return deny(403, AYDE_INTERNAL(who.level), {});
    }
    let body = null;
    if (who && call === 'say') {
      const raw = await readBody(req, 16 * 1024);
      try { body = raw == null ? null : JSON.parse(raw); } catch { body = null; }
    }
    return browser.serve(call, req, res, url, who, (level) => deny(401, AYDE_REFUSED(level), { 'WWW-Authenticate': `Basic realm="ayde ${level}", charset="UTF-8"` }, { level }), body);
  }

  // CORS: an Origin must be on the client's list; an empty list means same-origin only.
  async function serve(req, res) {
    const url = new URL(req.url, 'http://chatbox');
    if (secretsPage && url.pathname.startsWith(`${secretBase}secret/`)) return secretsPage(req, res, url, url.pathname.slice(secretBase.length + 7).split('/'));
    if (aydeBase && `${url.pathname}/` === aydeBase) return aydeServe(req, res, url, []);
    if (aydeBase && url.pathname.startsWith(aydeBase)) return aydeServe(req, res, url, url.pathname.slice(aydeBase.length).split('/'));
    if (!url.pathname.startsWith(base)) return json(res, 404, { error: 'not found' });
    const [name, action, ...more] = url.pathname.slice(base.length).split('/');
    const c = clients.get(name);
    if (!c || more.length) return json(res, 404, { error: 'not found' });
    const origin = req.headers.origin;
    const listed = !!origin && c.origins.includes(origin);
    if (origin && c.origins.length && !listed) return json(res, 403, { error: 'origin not allowed' });
    const cors = listed ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') {
      if (!listed) return json(res, 403, { error: 'origin not allowed' });
      res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    const route = `${req.method} ${action}`;
    if (route === 'POST messages') return post(c, req, res, cors);
    if (route === 'GET messages') return list(c, req, res, url, cors);
    if (route === 'GET events') return events(c, req, res, url, cors);
    if (route === 'POST end') return end(c, req, res, cors);
    if (route === 'GET info') return json(res, 200, c.info, cors);
    if (req.method === 'GET' && UI_FILE_RE.test(action)) return uiFile(c, res, action, cors);
    const known = ['messages', 'events', 'end', 'info'].includes(action) || UI_FILE_RE.test(action);
    return json(res, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' }, cors);
  }
  // The last ui: folder that has the file wins; a link out of the folder is not served. In a folder
  // skin.yaml beats skin.json and is served as skin.json; one that does not parse is a 500.
  async function uiFile(c, res, name, cors) {
    const files = name === 'skin.json' ? ['skin.yaml', 'skin.json'] : [name];
    for (const dir of [...c.ui].reverse()) for (const file of files) {
      const real = await realpath(join(dir, file)).catch(() => null);
      const root = real && await realpath(dir).catch(() => null);
      if (!real || !root || !real.startsWith(root + sep)) continue;
      const st = await stat(real).catch(() => null);
      if (!st?.isFile()) continue;
      if (st.size > UI_FILE_MAX) { log(`${c.name}: ${file} is over ${UI_FILE_MAX} bytes — not served`); return json(res, 404, { error: 'not found' }, cors); }
      let body = await readFile(real);
      if (file !== name) {
        try {
          const skin = parseYaml(body.toString('utf8'));
          if (skin === null || typeof skin !== 'object' || Array.isArray(skin)) throw new Error('not a mapping');
          body = JSON.stringify(skin);
        } catch (e) {
          const line = e?.linePos?.[0]?.line;
          log(`${c.name}: ${real}${line ? `:${line}` : ''} — skin.yaml does not parse (${String(e?.message ?? e).split('\n')[0]}); not served`);
          return json(res, 500, { error: `skin.yaml does not parse${line ? ` (line ${line})` : ''}` }, cors);
        }
      }
      const type = UI_TYPES[name.slice(name.lastIndexOf('.') + 1)];
      res.writeHead(200, {
        'Content-Type': type, 'Cache-Control': 'max-age=300', 'X-Content-Type-Options': 'nosniff', ...cors,
        ...(type === 'image/svg+xml' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
      });
      return res.end(body);
    }
    return json(res, 404, { error: 'not found' }, cors);
  }

  let stopped = false;
  const { server, ready: startupReady, alive } = startServer({ bind, port, serve, log,
    listening: () => `listening on http://${bind}:${port}${base}<client>/ — clients: ${[...clients.keys()].join(', ') || 'none'}${aydeBase ? `; ayde at ${aydeBase}` : ''}` });
  await startupReady;
  const windowMs = Math.max(0, ...[...clients.values()].map((c) => c.newMs));
  const ping = setInterval(() => {
    panels.ping(chats.values());
    const n = now();
    for (const [key, times] of opened) if (n - times.at(-1) >= windowMs) opened.delete(key);
    for (const [key, times] of turns) if (n - times.at(-1) >= HOUR_MS) turns.delete(key);
    posted.prune(n);
    for (const [key, r] of logins) if (r.until <= n && r.times.every((t) => n - t >= LOGIN_MS)) logins.delete(key);
  }, PING_MS);
  ping.unref?.();


  const outbound = panels.outbound(chatOf, 'no live chatbox session');

  return {
    startupReady,
    visibleOnly: true,  // a web page gets no invisible frame
    ...outbound,
    getChatName: (chatId) => { const hit = CHAT_RE.exec(String(chatId ?? '')); return hit ? `${hit[1]}-${hit[2]}` : null; },
    isAlive: () => alive() && !stopped,
    // Settles once the state files are written.
    stop: () => {
      if (stopped) return panels.saved();
      stopped = true;
      clearInterval(ping);
      for (const chat of chats.values()) { for (const res of chat.subs) res.end(); chat.subs.clear(); }
      server.close();
      server.closeAllConnections?.();
      return panels.saved();
    },
  };
}
