// src/tools/ask-spine.mjs — what a BOXED BEING runs to ask its spine for the browser:
//
//     node "$EGPT_ASK_SPINE" browser start
//     node "$EGPT_ASK_SPINE" browser login [site]
//     node "$EGPT_ASK_SPINE" box run <folder> -- <command line>   (box sudo: run it in ANOTHER conversation's box; needs box_sudo)
//     node "$EGPT_ASK_SPINE" phone <battery|location|notifications|ping> [json-args]   (prints the JSON answer)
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
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseAuthFrame, responseFrame } from '../shell/auth.mjs';
import { BEING_PATH, SPINE_PORT_ENV, BEING_TOKEN_ENV, NATIVE_WS_ENV, PHONE_CAPS, PHONE_REQUEST_MS, BOX_RUN_ANSWER_MS, askFrame, parseAskFrame } from '../shell/being.mjs';

const USAGE = `usage: node "$EGPT_ASK_SPINE" browser start | node "$EGPT_ASK_SPINE" browser login [site] | node "$EGPT_ASK_SPINE" phone <${PHONE_CAPS.join('|')}> [json-args] | node "$EGPT_ASK_SPINE" box run <folder> -- <command line>`;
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
 */
export function askSpine({ argv = [], env = {}, WebSocket, timeoutMs } = {}) {
  const fail = (line) => Promise.resolve({ code: 1, line: `ask-spine: ${line}` });
  const [ask = '', action = '', ...rest] = argv;
  if (ask === 'box') return askBox({ action, rest, env, WebSocket, timeoutMs: timeoutMs ?? BOX_RUN_ANSWER_MS });
  if (ask === 'phone') return askPhone({ action, rest, env, WebSocket, timeoutMs: timeoutMs ?? PHONE_ANSWER_MS });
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

// `box run <folder> -- <command line>`: the command's own output, then exit with ITS exit code (1 on a refusal or
// timeout). <folder> is a basename or full path naming one entry of this being's box_sudo list — the spine matches
// it; everything after `--` is ONE command line, the words joined with single spaces (quote it as one argument to
// keep its exact spelling). The output goes to stdout; a refusal's one line to stderr.
export function parseBoxRun(rest) {
  const [folder = '', sep, ...words] = rest;
  if (!folder || folder === '--' || sep !== '--' || !words.length || !words.join(' ').trim()) return null;
  return { folder, command: words.join(' ') };
}
function askBox({ action, rest, env, WebSocket, timeoutMs }) {
  const fail = (line) => Promise.resolve({ code: 1, line: `ask-spine: ${line}` });
  const parsed = action === 'run' ? parseBoxRun(rest) : null;
  if (!parsed) return fail(`usage: node "$EGPT_ASK_SPINE" box run <folder> -- <command line>`);
  return dialSpine({ env, ask: 'box', action: 'run', args: parsed, WebSocket, timeoutMs }).then(({ ws, result: r, line }) => {
    ws?.close();
    if (!r) return { code: 1, line: `ask-spine: ${line}` };
    const d = r.data && typeof r.data === 'object' ? r.data : null;
    const note = d?.truncated ? '\n[ask-spine: output truncated at 64 KB]' : '';
    if (r.ok && d) return { code: Number.isInteger(d.code) ? d.code : 1, line: `${String(d.output ?? '').replace(/\n$/, '')}${note}`, out: true };
    if (d) return { code: 1, line: `${String(d.output ?? '').replace(/\n$/, '')}${note}\nask-spine: box run — ${r.reason}: ${r.detail}`, out: true };
    return { code: 1, line: `ask-spine: box run REFUSED (${r.reason || 'no reason given'}) — ${r.detail}` };
  });
}

// `phone <cap> [json-args]`: the answer's JSON on one line, exit 0; else exit 1 with why.
function askPhone({ action, rest, env, WebSocket, timeoutMs }) {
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
    if (r.ok) return { code: 0, line: JSON.stringify(r.data ?? null) };
    return { code: 1, line: `ask-spine: phone ${action} — ${r.reason || 'failed'}: ${r.detail || ''}` };
  });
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
    // null: wait as long as it takes (box run, whose command has no time limit by default).
    if (timeoutMs != null) timer = setTimeout(() => done(`the spine on ${where} gave no answer within ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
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
  const { code, line, out } = await askSpine({ argv: process.argv.slice(2), env: process.env });
  if (out) { if (line) console.log(line); }   // box run: the command's output on stdout whatever its exit code
  else (code === 0 ? console.log : console.error)(line);
  process.exitCode = code;
}
