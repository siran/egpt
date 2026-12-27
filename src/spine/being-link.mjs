// being-link.mjs — what a being may ask the spine for, and the per-session credentials it asks with. The wire is
// src/shell/being.mjs, the limb src/bridges/shell-port.mjs; every decision is here.
//
// A credential per session, never the node's: the shell token would give a boxed being the operator's console. The secret is
// registered to being/surface/slug, lives as long as the process it was handed to, and never crosses the wire: the being
// answers auth.mjs's nonce challenge with it. Loopback is not an authenticator.
//
// ASKS is both routing table and allowlist, and a being chooses nothing about what runs as the operator: a request with any
// extra field is refused. There is no access_level gate.
//
// `browser cdp` tunnels to the chat's group Chrome and no other; a boxed being's tunnel is filtered (boxedCdpRefusal) unless its
// conversation sets `privileged_browser: true`. `phone` goes to the app limb, which decides who may and audits each ask.
import { randomBytes as nodeRandomBytes, createHash } from 'node:crypto';
import { realpathSync, openSync, fstatSync, statSync, readFileSync, writeFileSync, mkdirSync, existsSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, relative, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { authMac, macMatches } from '../shell/auth.mjs';
import { SPINE_PORT_ENV, BEING_TOKEN_ENV, ASK_SPINE_ENV, CDP_MODULE_ENV, NATIVE_WS_ENV, PHONE_CAPS } from '../shell/being.mjs';
import { chromeConversationOf } from './chrome-pool.mjs';
import { readBrowserGroups, browserUploadsOn } from '../rooms-file.mjs';
import { slugDir } from '../conversations-state.mjs';
import { createCdpMux } from '../tools/cdp.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';
import { homeFile } from '../secrets.mjs';

// The client in the checkout (~\src\egpt), not the running tree (~\bin\egpt): Node realpaths a script through every ancestor, and
// pool accounts are granted traverse on ~\src but not ~\bin (setup/SANDBOX.md). The launcher's $repoRoot and the provisioner's
// $repoDir name the same path: change all three together.
export function askSpineClientPath(home = homedir()) {
  return join(home, 'src', 'egpt', 'src', 'tools', 'ask-spine.mjs');
}

// What a boxed being may not ask its Chrome, which runs as the operator: each reads or writes the operator's files or reaches
// past the group. URLs are checked as Chrome parses them (tabs/newlines dropped). Null, or why not.
const PRIVILEGED = /^(file|filesystem|chrome|chrome-[a-z-]+|devtools|view-source):/i;
const NOT_SERVED = /^(Extensions|PWA)\.|^(Target\.(exposeDevToolsProtocol|openDevTools|sendMessageToTarget)|Browser\.(close|crash|crashGpuProcess))$/;
const UPLOADS = /^(DOM\.setFileInputFiles|Page\.handleFileChooser)$/;
const privileged = (v) => (typeof v === 'string'
  ? PRIVILEGED.test(v.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, ''))
  : !!v && typeof v === 'object' && Object.values(v).some(privileged));
const realOf = (p) => { try { return realpathSync.native(p); } catch { const up = dirname(p); return up === p ? p : join(realOf(up), basename(p)); } };
const inside = (p, dir) => { if (!p || !dir) return false; const rel = relative(realOf(dir), realOf(resolve(p))); return !rel.startsWith('..') && !isAbsolute(rel); };

// Uploads: only plain files really inside the conversation folder. Chrome reads the path later, as the operator, and the being
// could swap a folder for a junction meanwhile, so Chrome gets a checked copy under uploadStage, never the being's path.
const WIN = process.platform === 'win32';
const samePath = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
function stageUpload(p, convDir, stageDir) {
  if (typeof p !== 'string' || !(WIN ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/'))) return { why: 'not an absolute local path' };
  if (WIN && p.slice(2).includes(':')) return { why: 'a stream or device name' };
  if (p.split(/[\\/]/).includes('..')) return { why: 'a path with ..' };
  const rel = relative(convDir, resolve(p));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { why: "outside this conversation's folder" };
  let fd = null;
  try {
    const real = realpathSync.native(p);
    if (!samePath(real, join(realpathSync.native(convDir), rel))) return { why: 'reached through a link or junction' };
    fd = openSync(real, 'r');
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) return { why: 'not a plain file' };
    const now = statSync(real, { bigint: true });
    if (!samePath(realpathSync.native(p), real) || now.ino !== st.ino || now.dev !== st.dev) return { why: 'changed while it was checked' };
    const body = readFileSync(fd);
    const dir = join(stageDir, createHash('sha256').update(body).digest('hex'));
    const out = join(dir, basename(real));
    mkdirSync(dir, { recursive: true });
    if (!existsSync(out) || statSync(out).size !== body.length) writeFileSync(out, body);
    return { path: out };
  } catch (e) {
    return { why: e?.code === 'ENOENT' ? 'no such file' : `unreadable (${e?.code ?? 'error'})` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// `uploads`: true, or a function asked only when there is an upload.
export function boxedCdpRefusal({ method, params = {} }, url, convDir, { uploads = false, stageDir = null } = {}) {
  if (NOT_SERVED.test(method)) return `${method} is not served to a boxed being`;
  if (privileged(url)) return `that session is on a ${url.split(':')[0]}: page`;
  if (privileged(params)) return 'file:, chrome:, devtools:, extension and view-source: URLs are not served to a boxed being';
  const dragged = method === 'Input.dispatchDragEvent' && !!params.data?.files?.length;
  if (UPLOADS.test(method) || dragged) {
    if (!(typeof uploads === 'function' ? uploads() : uploads === true) || !convDir || !stageDir) return dragged ? 'dragging local files is not served to a boxed being' : `${method} is not served to a boxed being`;
    const files = dragged ? params.data.files : (params.files ?? []);
    if (!Array.isArray(files)) return 'files must be a list';
    const staged = files.map((f) => stageUpload(f, convDir, stageDir));
    const bad = staged.findIndex((s) => s.why);
    if (bad !== -1) return `uploads may come only from this conversation's folder — file ${bad + 1}: ${staged[bad].why}`;
    files.splice(0, files.length, ...staged.map((s) => s.path));  // in place: the mux forwards these params
  }
  if (/^(Browser|Page)\.setDownloadBehavior$/.test(method) && /^allow/.test(params.behavior ?? '') && !inside(params.downloadPath, convDir)) return "downloads may go only into this conversation's folder";
  return null;
}

// The being wrote it: bounded and JSON-escaped, so it cannot forge or flood log lines.
const quoted = (v) => JSON.stringify(String(v ?? '').slice(0, 40));

// config.yaml remote_beings: a being on another node, reaching this spine over an ssh forward of the console port with a
// standing secret in token_file (relative to EGPT_HOME):
//   remote_beings:
//     ekg: { being: egpt, surface: telegram, slug: An, token_file: secrets/remote-beings/ekg.token }
// It is filtered as a boxed being. An entry missing a field, or with an unreadable or short secret, is skipped.
export const REMOTE_SECRET_MIN = 32;
export function readRemoteBeings(cfg, { home = EGPT_HOME, read = (f) => readFileSync(f, 'utf8') } = {}) {
  const out = [];
  const map = cfg?.remote_beings;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const [name, e] of Object.entries(map)) {
    if (!e || typeof e !== 'object') continue;
    const being = String(e.being ?? '').trim(), surface = String(e.surface ?? '').trim(), slug = String(e.slug ?? '').trim();
    const file = String(e.token_file ?? '').trim();
    if (!being || !surface || !slug || !file) continue;
    let secret = '';
    try { secret = String(read(isAbsolute(file) ? file : homeFile(home, file))).trim(); } catch { continue; }
    if (secret.length < REMOTE_SECRET_MIN) continue;
    out.push({ name, being, surface, slug, secret });
  }
  return out;
}

/**
 * @param {object} opts
 * @param {number} opts.port                       the console port the being dials
 * @param {(c: object) => Promise<object>} opts.startBrowser  the /chrome launch path → { ok, launched|alreadyRunning, reason?, detail }
 * @param {(c: object) => Promise<object>} [opts.chromeClientFor]  the conversation's group CDP client ({ client: { channel() } })
 * @param {(site: string, o: { conversation: object, client: object }) => Promise<string>} [opts.requestLogin]  the /login limb; returns an outcome token
 * @param {() => Promise<object>} [opts.readGroups] browsers.yaml's groups, read per ask
 * @param {(who: object) => Promise<object>} [opts.conversationOf] the being's chat → its browser group
 * @param {(convDir: string) => object} [opts.resolveConfig] the conversation's resolved config (privileged_browser)
 * @param {() => object[]} [opts.remotes] readRemoteBeings(live config)
 * @param {(who: object, cap: string, args: object) => Promise<object>} [opts.phone] { ok, data } or { ok: false, reason, detail }; null: not wired
 * @param {(group: string) => boolean} [opts.uploadsOn] browsers.yaml uploads: for that group, read per upload
 * @param {string} [opts.uploadStage]              where checked upload copies go; the being cannot write here
 * @param {string} [opts.clientPath]               the client script handed in ASK_SPINE_ENV; being-cdp.mjs sits beside it
 * @param {boolean} [opts.nativeWebSocket]        false mints NATIVE_WS_ENV=0 (the client dials with ws)
 * @param {(m: string) => void} [opts.onLog]       the audit line, one per request
 * @param {typeof nodeRandomBytes} [opts.randomBytes]
 */
export function createBeingLink({ port, startBrowser, chromeClientFor = null, requestLogin = null, readGroups = readBrowserGroups, conversationOf = async (who) => chromeConversationOf({ slug: who.slug }, await readGroups()), resolveConfig = () => ({}), uploadsOn = browserUploadsOn, uploadStage = join(EGPT_HOME, 'state', 'uploads'), clientPath = askSpineClientPath(), nativeWebSocket = true, onLog = () => {}, randomBytes = nodeRandomBytes, remotes = () => [], phone = null, send = null } = {}) {
  const live = new Map();  // secret → { being, surface, slug, boxed }
  const tunnels = new Map();  // who → its open CDP tunnels, closed when its secret is revoked
  const muxes = new WeakMap();  // a group's CDP channel → its mux
  const cdpModule = pathToFileURL(join(dirname(clientPath), 'being-cdp.mjs')).href;

  const noBrowser = (c) => ({ ok: false, reason: 'no-browser', detail: c.why || 'this chat has no browser group' });

  async function openCdp(who, sink, tag) {
    const c = await conversationOf(who);
    if (!c.group) return noBrowser(c);
    const r = await chromeClientFor(c);
    if (typeof r?.client?.channel !== 'function') return { ok: false, reason: 'launch-failed', detail: r?.why || `group ${c.group} has no browser` };
    const channel = await r.client.channel();
    if (!muxes.has(channel)) muxes.set(channel, createCdpMux(channel));
    let convDir = null;
    try { convDir = slugDir(who.surface, who.slug); } catch { /* no folder → no download dir */ }
    // Read per message so a config edit applies to open tunnels.
    const flags = () => (convDir ? resolveConfig(convDir) ?? {} : {});
    if (who.boxed && flags().privileged_browser === true) onLog(`${tag} privileged browser — no CDP filter`);
    const guard = who.boxed ? (m, url) => {
      if (flags().privileged_browser === true) return null;
      const why = boxedCdpRefusal(m, url, convDir, { uploads: () => uploadsOn(c.group), stageDir: uploadStage });
      if (why) onLog(`${tag} cdp ${quoted(m.method)} → REFUSED: ${why}`);
      return why;
    } : null;
    const inner = await muxes.get(channel).attach(sink, guard);
    const open = tunnels.get(who) ?? new Set();
    tunnels.set(who, open);
    const tunnel = { send: inner.send, close: () => { open.delete(tunnel); inner.close(); } };
    open.add(tunnel);
    return { ok: true, detail: `group ${c.group}`, tunnel };
  }

  // Routing table and allowlist.
  const ASKS = {
    browser: {
      start: async (who) => { const c = await conversationOf(who); return c.group ? startBrowser(c) : noBrowser(c); },
      // A tunnel: answered once, then every frame is one raw CDP message to the chat's group Chrome (shell-port handleBeing).
      cdp: openCdp,
      // The /login auto-login limb on the being's own group. The being names only the `site`, so it cannot point login at another
      // profile; only an outcome token comes back, never the credential.
      login: async (who, _sink, _tag, frame) => {
        if (typeof requestLogin !== 'function') return { ok: false, reason: 'unknown', detail: 'the auto-login limb is not wired on this node' };
        const c = await conversationOf(who);
        if (!c.group) return noBrowser(c);
        const r = await chromeClientFor(c);
        if (typeof r?.client?.channel !== 'function') return { ok: false, reason: 'launch-failed', detail: r?.why || `group ${c.group} has no browser` };
        const token = await requestLogin(frame?.site || '', { conversation: c, client: r.client });
        return { ok: token === 'logged-in', login: String(token), detail: String(token) };
      },
    },
    phone: Object.fromEntries(PHONE_CAPS.map((cap) => [cap, async (who, _sink, _tag, frame) => (typeof phone === 'function'
      ? { ...(await phone(who, cap, frame?.args ?? {})), phone: cap }
      : { ok: false, reason: 'unknown', detail: 'the phone is not wired on this node (limbs.app)' })])),
    // Who may send, and where, is decided at the spine's end (boot beingSend).
    send: { chat: async (who, _sink, _tag, frame) => (typeof send === 'function' ? { ...(await send(who, frame?.args ?? {})), send: true } : { ok: false, reason: 'unknown', detail: 'send is not wired on this node' }) },
  };

  // Passing `secret` re-registers one a live process already holds (a session kept across a spine restart, cli-host.mjs).
  function mint(who, secret = randomBytes(32).toString('hex')) {
    const bound = { being: String(who?.being ?? ''), surface: String(who?.surface ?? ''), slug: String(who?.slug ?? ''), boxed: who?.boxed === true };
    live.set(secret, bound);
    return {
      // NAME=VALUE entries for the spawn env. The values are never logged.
      env: [`${SPINE_PORT_ENV}=${port}`, `${BEING_TOKEN_ENV}=${secret}`, `${ASK_SPINE_ENV}=${clientPath}`, `${CDP_MODULE_ENV}=${cdpModule}`, ...(nativeWebSocket ? [] : [`${NATIVE_WS_ENV}=0`])],
      secret,
      revoke() {
        live.delete(secret);
        for (const t of tunnels.get(bound) ?? []) t.close();
        tunnels.delete(bound);
      },
    };
  }

  // As the audit line says it and the being's client prints it.
  function outcomeOf(r) {
    if (r?.tunnel) return `tunnel — ${r.detail}`;
    if (typeof r?.login === 'string') return r.login;  // logged-in | needs-2fa | …
    if (r?.phone && r.ok) return 'answered';             // never its data
    if (r?.send) return `${r.ok ? 'sent' : `${r.reason ?? 'failed'}`} — ${String(r.detail ?? '').replace(/\s+/g, ' ').slice(0, 120)}`;  // the chat's name or why; never the text
    if (r?.ok) return r.launched ? `launched — ${r.detail ?? ''}` : `already running — ${r.detail ?? ''}`;
    return `${r?.reason ?? 'failed'} — ${r?.detail ?? ''}`;
  }

  return {
    // Can mint for this being in this room and nothing else.
    forBeing(who) { return { mint: (secret) => mint(who, secret) }; },

    // The live credential that answered this nonce, or null.
    identify(mac, nonce) {
      for (const [secret, who] of live) if (macMatches(mac, authMac(secret, nonce))) return who;
      // Remote beings: always boxed. Read per handshake, so removing an entry or token takes effect without a restart.
      let rs = [];
      try { rs = remotes() ?? []; } catch (e) { onLog(`remote_beings unreadable — ${e?.message ?? e}`); }
      for (const r of rs) {
        if (r?.secret && macMatches(mac, authMac(r.secret, nonce))) {
          return { being: r.being, surface: r.surface, slug: r.slug, boxed: true, remote: r.name };
        }
      }
      return null;
    },

    // One request from an authenticated connection. Never throws; every path is audited. `sink` ({ send, end }) is what a tunnel
    // writes to.
    async ask(who, frame, sink) {
      const tag = `${who?.being || '?'} (${who?.surface || '?'}/${who?.slug || '?'})${who?.remote ? ` via remote ${who.remote}` : ''}`;
      const refuse = (reason, detail, what) => {
        onLog(`${tag} asked ${what} → REFUSED (${reason}): ${detail}`);
        return { ok: false, reason, detail };
      };
      if (!frame || frame.ask === 'result') return refuse('bad-request', 'that is not a request frame', 'something unreadable');
      const what = `${quoted(frame.ask)} ${quoted(frame.action)}`;
      // Refused, not ignored; the log names the extra fields, never their values.
      if (frame.extra?.length) {
        return refuse('bad-request', `the spine takes no arguments — it alone decides what runs; this request also carried: ${frame.extra.map((k) => quoted(k)).join(', ')}`, what);
      }
      const run = Object.hasOwn(ASKS, frame.ask) && Object.hasOwn(ASKS[frame.ask], frame.action) ? ASKS[frame.ask][frame.action] : null;
      if (!run) return refuse('unknown', `the spine serves browser start, browser cdp, browser login, send chat and phone ${PHONE_CAPS.join('|')}, nothing else`, what);
      // `site` belongs to browser login alone.
      if (frame.site && !(frame.ask === 'browser' && frame.action === 'login')) {
        return refuse('bad-request', 'the spine takes no arguments for this request; it also carried: "site"', what);
      }
      if (frame.args && frame.ask !== 'phone' && frame.ask !== 'send') return refuse('bad-request', 'the spine takes no arguments for this request; it also carried: "args"', what);
      let r;
      try { r = await run(who, sink, tag, frame); }
      catch (e) { r = { ok: false, reason: 'launch-failed', detail: String(e?.message ?? e) }; }
      onLog(`${tag} asked ${frame.ask} ${frame.action} → ${outcomeOf(r)}`);
      return r;
    },

    get size() { return live.size; },
  };
}
