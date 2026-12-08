// src/shell/being.mjs — THE BEING WIRE: the ONE definition of what a BOXED BEING may say to its
// spine, and of the three environment variables it is handed to say it with. Both ends read this
// file — the spine's console limb (src/bridges/shell-port.mjs) and the being's client
// (src/tools/ask-spine.mjs) — and neither may grow a second copy of the shape. Its one import is
// the dial-path match every role on the port shares (src/shell/mouth.mjs).
//
// WHY IT EXISTS (operator 2026-09-26). The brain Chrome — CDP :9221, config `chrome.profile_dir`,
// the ChatGPT login sealed by DPAPI to the operator's account `an` — died at a reboot, and being E
// could not bring it back. E is BOXED: it runs as a leased pool account (egpt-sbx-NN), so a
// chrome.exe it started itself would run as the wrong user against that profile and come up logged
// out, and /chrome, which launches the right one, is the operator's. The ruling, verbatim: "granting
// a sandbox being to execute any arbitrary command through the spine (operator's account) defeats
// the purpose of the sandbox. so it seems for now only the browser."
//
// SO THE VOCABULARY IS CLOSED AND THE REQUEST CARRIES NOTHING. A being names a thing (`ask`) and
// what to do to it (`action`), and that is the whole frame. There is no executable, no flag, no
// port and no profile anywhere in it — the spine alone decides what is launched, from its own
// config — and a frame that carries ANY other field is refused, never ignored, so a being that
// tries to hand one over learns on the spot that it cannot (src/spine/being-link.mjs). The ONE
// exception is `browser login`, which may carry the `site` it is stuck on — the same parameter the
// operator's /login takes; every other request still refuses a site (src/spine/being-link.mjs).
//
// `browser` + `start` is step 1 of the operator's 2026-09-22 browser design (a Chrome per
// conversation-group profile, launched by the spine as `an`, reached by beings only THROUGH the
// spine — HANDOFF.2009.disposable.md). The later actions (open/read/close) join THIS channel as
// more (ask, action) pairs; they are not built here.
//
// ROLE IS THE DIAL PATH, exactly as it is for the mouth (src/shell/mouth.mjs): `/being`, read off
// the upgrade request before a byte is exchanged, so a being neither takes nor is refused by the
// operator's single console seat. AUTHENTICATION IS NOT RELAXED: the being answers the SAME nonce
// challenge (src/shell/auth.mjs), keyed not by the node's shell token — handing that to a being
// would hand every boxed being the operator's console — but by a secret the spine minted for that
// one session and revokes when the session closes.
import { dialsPath } from './mouth.mjs';

// The dial path that means "I am a boxed being asking my spine for something".
export const BEING_PATH = '/being';
export function isBeingDial(req) { return dialsPath(req, BEING_PATH); }

// THE VARIABLES the spine hands a being's session — boxed, through the launcher's one -SetEnv element
// (src/sandbox-cli-session.mjs); unboxed, in its spawn env (src/warm-cli-session.mjs). Named here,
// beside the frames, because the being's client reads exactly these names and a spelling that drifted
// on one side would fail as "not a boxed session".
//   EGPT_SPINE_PORT   the console port to dial on 127.0.0.1 (config shell.port)
//   EGPT_BEING_TOKEN  THIS session's own secret — never the node's shell token
//   EGPT_ASK_SPINE    the client script, so the command a being is told is the same on every node
//   EGPT_CDP          file URL of src/tools/being-cdp.mjs — a script's `fetch`/`WebSocket` for :9221, over this link
//   EGPT_NATIVE_WEBSOCKET  "0" only when config shell.being_native_websocket is false: the client dials with `ws`
export const SPINE_PORT_ENV = 'EGPT_SPINE_PORT';
export const BEING_TOKEN_ENV = 'EGPT_BEING_TOKEN';
export const ASK_SPINE_ENV = 'EGPT_ASK_SPINE';
export const CDP_MODULE_ENV = 'EGPT_CDP';
export const NATIVE_WS_ENV = 'EGPT_NATIVE_WEBSOCKET';

// THE PHONE (app API v1.1): `phone <cap>` asks the operator's phone through the app limb (src/bridges/app-phone.mjs).
// It alone may carry `args`, a JSON object; its answer carries `data`. Unanswered, it expires after PHONE_REQUEST_MS.
export const PHONE_CAPS = ['battery', 'location', 'notifications', 'ping'];
export const PHONE_REQUEST_MS = 60_000;
// BOX SUDO: `box run <folder> -- <command>` (src/spine/box-sudo.mjs). Its `args` are { folder, command }; its answer's
// `data` is { code, output, truncated }. No limit by default (operator 2026-12-08): the spine lets the command run as
// long as it runs (box-sudo.mjs BOX_RUN_TIMEOUT_MS), so the client waits for the answer as long as it takes (null).
export const BOX_RUN_ANSWER_MS = null;
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** THE REQUEST. `ask` + `action`, plus the one optional `site` (browser login only, module
 * header) or `args` (phone and box run only); omitted when empty, so every other request is byte-identical to before. */
export function askFrame({ ask, action, site, args } = {}) {
  const s = String(site ?? '');
  return JSON.stringify({ ask: String(ask ?? ''), action: String(action ?? ''), ...(s ? { site: s } : {}), ...(args !== undefined ? { args } : {}) });
}

/**
 * THE ANSWER — always sent, on the socket the request arrived on.
 * @param {object} r
 * @param {boolean} r.ok
 * @param {boolean} [r.launched]        the spine started it on this request
 * @param {boolean} [r.alreadyRunning]  it was already answering; nothing was launched
 * @param {string}  [r.reason]          on refusal/failure: bad-request | unknown | launch-failed
 * @param {string}  [r.detail]          a human line; never parsed
 * @param {*}       [r.data]            a phone answer's JSON
 */
export function askResultFrame({ ok, launched = false, alreadyRunning = false, reason = '', detail = '', data }) {
  const f = { ask: 'result', ok: !!ok };
  if (launched) f.launched = true;
  if (alreadyRunning) f.alreadyRunning = true;
  if (reason) f.reason = String(reason);
  if (detail) f.detail = String(detail);
  if (data !== undefined) f.data = data;
  return JSON.stringify(f);
}

// Is this raw frame a BEING frame? Returns the normalized frame, or null for anything that is not a
// JSON object carrying a string `ask`. `extra` lists the NAMES of any other fields a request
// carried — names only, never their values, because a value a being put there is exactly what must
// not travel any further (src/spine/being-link.mjs refuses the frame and logs these names).
export function parseAskFrame(raw) {
  const s = (typeof raw === 'string') ? raw : (raw?.toString?.() ?? '');
  try {
    const j = JSON.parse(s);
    if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.ask !== 'string') return null;
    if (j.ask === 'result') {
      return {
        ask: 'result',
        ok: !!j.ok,
        launched: j.launched === true,
        alreadyRunning: j.alreadyRunning === true,
        reason: j.reason ? String(j.reason) : '',
        detail: j.detail ? String(j.detail) : '',
        ...(j.data !== undefined ? { data: j.data } : {}),
      };
    }
    // `site` is a recognized field (browser login's target), so it is NOT reported as `extra`; the
    // link honors it only for login and refuses it on every other request (src/spine/being-link.mjs).
    // So is `args` when it is a JSON object (phone's), and likewise honored for phone alone.
    return {
      ask: j.ask,
      action: typeof j.action === 'string' ? j.action : '',
      ...(typeof j.site === 'string' && j.site ? { site: j.site } : {}),
      ...(isMap(j.args) ? { args: j.args } : {}),
      extra: Object.keys(j).filter((k) => k !== 'ask' && k !== 'action' && k !== 'site' && !(k === 'args' && isMap(j.args))),
    };
  } catch { /* not JSON → not a being frame */ }
  return null;
}
