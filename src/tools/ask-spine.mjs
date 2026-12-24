// src/tools/ask-spine.mjs — what a BOXED BEING runs to ask its spine for the browser:
//
//     node "$EGPT_ASK_SPINE" browser start
//     node "$EGPT_ASK_SPINE" browser login [site]
//     node "$EGPT_ASK_SPINE" phone <cap> [json-args]   (prints the JSON answer; <cap> is one of PHONE_CAPS: act|alarm|apps|battery|camera|checkup|location|notifications|open|ping|ring|screen|set|settings)
//
// The vocabulary is `browser start` (carries NOTHING: the spine decides what is launched, on which
// port, with which profile) and `browser login` (operator 2026-10-12: a being triggers the SAME
// auto-login /login runs, for its OWN group — it may name only the `site` it is stuck on, and the
// spine reads and types the credential, never the being; src/shell/being.mjs header). This script
// only carries the request:
// it reads the port and its own session secret from the environment the spine handed the boxed
// session (src/spine/being-link.mjs mints both), dials /being on 127.0.0.1, answers the challenge
// with that secret — which never leaves this process (src/shell/auth.mjs) — sends the request,
// prints ONE line, and exits 0 when the spine says ok and 1 otherwise.
//
// It runs AS THE BEING (a pool account), so where it lives decides nothing about what it may do;
// the spine's end is the enforcement point. It lives in the eGPT checkout every pool profile
// mounts, because that is the tree a pool account's Node can actually load a script from
// (askSpineClientPath's header, src/spine/being-link.mjs).
//
// It dials with Node's built-in WebSocket and imports only node: builtins and relative files, so an
// `npm install` emptying node_modules mid-turn cannot cut the link (2026-10-26). `ws` is loaded only
// when config shell.being_native_websocket is false.
import { chmodSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAuthFrame, responseFrame } from '../shell/auth.mjs';
import { BEING_PATH, SPINE_PORT_ENV, BEING_TOKEN_ENV, NATIVE_WS_ENV, PHONE_CAPS, PHONE_REQUEST_MS, askFrame, parseAskFrame } from '../shell/being.mjs';

const USAGE = `usage: node "$EGPT_ASK_SPINE" browser start | node "$EGPT_ASK_SPINE" browser login [site] | node "$EGPT_ASK_SPINE" phone <${PHONE_CAPS.join('|')}> [json-args] | node "$EGPT_ASK_SPINE" send <chat> [--file <path>] [-- <text>]`;
// The spine waits up to 20 s for a cold Chrome to bind its CDP port (commands.mjs), so the client
// waits a good deal longer than that before it calls the spine silent.
const ANSWER_TIMEOUT_MS = 60_000;
// A phone request expires at the spine after PHONE_REQUEST_MS; its timeout answer comes before this.
const PHONE_ANSWER_MS = PHONE_REQUEST_MS + 15_000;

/**
 * Ask the spine, once. Never throws; resolves { code, line } — the exit code and the one line.
 * @param {object} o
 * @param {string[]} o.argv   the words after the script: exactly `browser start`
 * @param {object}   o.env    the environment (process.env) — the spine's three variables live here
 * @param {typeof globalThis.WebSocket} [o.WebSocket]  INJECTION SEAM — default: the built-in, or `ws` when EGPT_NATIVE_WEBSOCKET=0
 * @param {number} [o.timeoutMs]
 * @param {string} [o.tmpDir]  INJECTION SEAM — where a phone picture is kept (default: the OS temp dir of whoever runs this)
 */
export function askSpine({ argv = [], env = {}, WebSocket, timeoutMs, tmpDir } = {}) {
  const fail = (line) => Promise.resolve({ code: 1, line: `ask-spine: ${line}` });
  const [ask = '', action = '', ...rest] = argv;
  if (ask === 'send') return askSend({ target: action, rest, env, WebSocket, timeoutMs: timeoutMs ?? ANSWER_TIMEOUT_MS });
  if (ask === 'phone') return askPhone({ action, rest, env, WebSocket, tmpDir, timeoutMs: timeoutMs ?? PHONE_ANSWER_MS });
  timeoutMs ??= ANSWER_TIMEOUT_MS;
  // The requests, spelled exactly. Anything else is refused HERE rather than sent: the spine would
  // refuse it too, and a being should learn the vocabulary without a round trip. `browser login`
  // may carry the one site the being is stuck on (the same parameter /login takes); start carries
  // nothing.
  if (ask !== 'browser') return fail(`the spine serves browser and phone requests — ${USAGE}`);
  let site = '';
  if (action === 'start') { if (rest.length) return fail(`browser start takes no arguments — ${USAGE}`); }
  else if (action === 'login') { if (rest.length > 1) return fail(`browser login takes at most a site — ${USAGE}`); site = rest[0] || ''; }
  else return fail(`the spine serves browser start and browser login — ${USAGE}`);
  return dialSpine({ env, ask, action, site, WebSocket, timeoutMs }).then(({ ws, result: r, line }) => {
    ws?.close();
    if (!r) return { code: 1, line: `ask-spine: ${line}` };
    if (action === 'login') {
      // r.detail is the limb's OUTCOME TOKEN (logged-in | needs-2fa | captcha-posted | no-credential
      // | failed), or the link's own detail on a refusal — never the credential (src/spine/login.mjs).
      if (r.ok) return { code: 0, line: `ask-spine: browser login — ${r.detail}` };
      return { code: 1, line: `ask-spine: browser login — ${r.reason && r.reason !== r.detail ? `${r.reason}: ` : ''}${r.detail || 'failed'}` };
    }
    if (r.ok) return { code: 0, line: `ask-spine: browser start — ${r.launched ? 'started' : 'already running'}: ${r.detail}` };
    if (r.reason === 'launch-failed') return { code: 1, line: `ask-spine: browser start FAILED — ${r.detail}` };
    return { code: 1, line: `ask-spine: browser start REFUSED (${r.reason || 'no reason given'}) — ${r.detail}` };
  });
}

// `send <target> [--file <path>] [-- <text>]`: a recorded message into another chat this being answers in (no operator yes).
// <target> is /msg's: a name, `tg:"Name"`, a chat id. --file is relative to the being's own folder. Text is everything after `--`.
function askSend({ target, rest, env, WebSocket, timeoutMs }) {
  const fail = (line) => Promise.resolve({ code: 1, line: `ask-spine: ${line}` });
  const SEND_USAGE = 'usage: node "$EGPT_ASK_SPINE" send <chat> [--file <path relative to your folder>] [-- <text>]';
  if (!target) return fail(`send needs a chat — ${SEND_USAGE}`);
  let file = '', text;
  const cut = rest.indexOf('--');
  const flags = cut === -1 ? rest : rest.slice(0, cut);
  if (cut !== -1) text = rest.slice(cut + 1).join(' ');
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--file' && flags[i + 1]) { file = flags[++i]; } else return fail(`unexpected "${flags[i]}" — ${SEND_USAGE}`);
  }
  if (!file && !String(text ?? '').trim()) return fail(`send needs a text after -- or a --file — ${SEND_USAGE}`);
  return dialSpine({ env, ask: 'send', action: 'chat', args: { target, ...(text ? { text } : {}), ...(file ? { file } : {}) }, WebSocket, timeoutMs }).then(({ ws, result: r, line }) => {
    ws?.close();
    if (!r) return { code: 1, line: `ask-spine: ${line}` };
    if (r.ok) return { code: 0, line: `ask-spine: send — sent to ${r.detail}` };
    return { code: 1, line: `ask-spine: send — ${r.reason || 'failed'}: ${r.detail || ''}` };
  });
}

// `phone <cap> [json-args]`: the answer's JSON on one line, exit 0; else exit 1 with why.
function askPhone({ action, rest, env, WebSocket, timeoutMs, tmpDir }) {
  const fail = (line) => Promise.resolve({ code: 1, line: `ask-spine: ${line}` });
  if (!PHONE_CAPS.includes(action) || rest.length > 1) return fail(`the spine serves phone ${PHONE_CAPS.join('|')} [json-args] — ${USAGE}`);
  let args;
  if (rest.length) {
    try { args = JSON.parse(rest[0]); } catch { args = null; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return fail(`phone ${action}: json-args must be a JSON object, e.g. '{"n": 10}'`);
  }
  return dialSpine({ env, ask: 'phone', action, args, WebSocket, timeoutMs }).then(({ ws, result: r, line }) => {
    ws?.close();
    if (!r) return { code: 1, line: `ask-spine: ${line}` };
    if (r.ok) {
      try { return { code: 0, line: JSON.stringify(withPictureFile(r.data, tmpDir)) }; }
      catch (e) { return { code: 1, line: `ask-spine: phone ${action} — the picture could not be kept: ${e?.code ?? e?.message ?? e}` }; }
    }
    return { code: 1, line: `ask-spine: phone ${action} — ${r.reason || 'failed'}: ${r.detail || ''}` };
  });
}

// A phone picture (data.image.data, base64 JPEG) is never printed: it is written to a private file in <temp>/egpt-phone and
// image.path says where. The temp dir is this process's own, so a boxed being (a pool account) reads what it gets.
// Files of this folder older than PICTURE_TTL_MS are deleted at each call. Nothing else prints, logs or keeps the picture.
export const PICTURE_DIR = 'egpt-phone';
export const PICTURE_TTL_MS = 60 * 60_000;
const PICTURE_FILE_RE = /^screen-[0-9a-f]{32}\.jpg$/;
export function withPictureFile(data, tmpDir = tmpdir(), now = Date.now()) {
  const img = data?.image;
  if (!img || typeof img !== 'object' || typeof img.data !== 'string') return data;
  const { data: b64, ...meta } = img;
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('the phone sent a picture that is not a JPEG');
  const dir = join(tmpDir, PICTURE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* no modes on this OS */ }
  for (const name of readdirSync(dir)) {
    if (!PICTURE_FILE_RE.test(name)) continue;
    try { if (now - statSync(join(dir, name)).mtimeMs > PICTURE_TTL_MS) unlinkSync(join(dir, name)); } catch { /* gone already */ }
  }
  const path = join(dir, `screen-${randomBytes(16).toString('hex')}.jpg`);
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  return { ...data, image: { ...meta, path, bytes: bytes.length } };
}

// THE DIAL, shared with cdp.mjs's createLinkTransport: one request, resolved { ws, result } at an ok
// answer — the socket left open, so a `browser cdp` answer is a tunnel from then on — else
// { line, result? }. Never throws.
export async function dialSpine({ env, ask, action, site = '', args, WebSocket, timeoutMs = ANSWER_TIMEOUT_MS }) {
  const fail = (line) => Promise.resolve({ line });
  const secret = String(env[BEING_TOKEN_ENV] ?? '').trim();
  const port = Number(env[SPINE_PORT_ENV]);
  if (!secret || !Number.isInteger(port) || port <= 0 || port >= 65536) {
    return fail(`not a boxed session — this environment carries no ${BEING_TOKEN_ENV}/${SPINE_PORT_ENV}, which the spine hands only to a boxed being's session. Nothing was asked.`);
  }
  if (!WebSocket) {
    try { WebSocket = env[NATIVE_WS_ENV] === '0' ? (await import('ws')).WebSocket : globalThis.WebSocket; }
    catch (e) { return fail(`${NATIVE_WS_ENV}=0 and the ws package will not load — ${e?.message ?? e}`); }
  }

  const where = `127.0.0.1:${port}`;
  return new Promise((resolve) => {
    let settled = false, opened = false, timer = null, ws = null;
    const done = (line, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (result?.ok) { ws.removeEventListener('message', onMessage); resolve({ ws, result }); return; }
      try { ws?.close?.(); } catch { /* closing */ }
      resolve({ line, result });
    };
    try { ws = new WebSocket(`ws://${where}${BEING_PATH}`); }
    catch (e) { done(`spine unreachable on ${where} — ${e?.message ?? e}`); return; }
    timer = setTimeout(() => done(`the spine on ${where} gave no answer within ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
    // The built-in's error event carries no detail; ws's does.
    const why = (e) => (e?.message ? ` — ${e.message}` : '');
    ws.addEventListener('open', () => { opened = true; });
    ws.addEventListener('error', (e) => done(opened
      ? `the connection to the spine on ${where} failed${why(e)}`
      : `spine unreachable on ${where}${why(e)}`));
    // Text frames arrive as strings, from both clients.
    const onMessage = ({ data }) => {
      const auth = parseAuthFrame(data);
      if (auth?.auth === 'challenge') {
        // The answer and the request go out together: the limb reads them in order, and a request
        // it receives before trusting this connection is dropped, never replayed.
        ws.send(responseFrame(secret, auth.nonce));
        ws.send(askFrame({ ask, action, site, args }));
        return;
      }
      const r = parseAskFrame(data);
      if (r?.ask === 'result') done('', r);
    };
    ws.addEventListener('message', onMessage);
    // A close with no answer, after the connection was up: the limb drops a being whose secret it
    // does not recognise without a word — a stranger is told nothing — so this is the refusal.
    ws.addEventListener('close', () => done(opened
      ? `REFUSED — the spine on ${where} closed the connection without an answer: this session's credential is unknown to it or was revoked (a spine restart forgets every credential; the next turn's session gets a new one)`
      : `spine unreachable on ${where}`));
  });
}

// Run as a script. Compared through realpathSync.native, which a pool account CAN do (it resolves
// by handle — setup/SANDBOX.md's traverse table), and case-folded on Windows, so a path handed in
// through a junction or in another case still counts as "this file".
const invokedDirectly = (() => {
  try {
    const norm = (p) => { const r = realpathSync.native(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
    return !!process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (invokedDirectly) {
  const { code, line } = await askSpine({ argv: process.argv.slice(2), env: process.env });
  (code === 0 ? console.log : console.error)(line);
  process.exitCode = code;
}
