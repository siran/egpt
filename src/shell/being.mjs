// The being wire: what a boxed being may ask of its spine, and the variables it is handed to ask
// with. Both ends read this file (shell-port.mjs, tools/ask-spine.mjs).
//
// The vocabulary is closed: a frame is `ask` + `action`, with `site` for `browser login` and `args`
// for `phone` only, and any other field is refused, so a sandboxed being can never hand the spine
// (the operator's account) anything to run. The spine decides what is launched from its own config.
//
// A being dials BEING_PATH, so it takes no console seat, and answers the same nonce challenge keyed
// by a per-session secret, never the shell token (that would give it the console).
import { dialsPath } from './mouth.mjs';

export const BEING_PATH = '/being';
export function isBeingDial(req) { return dialsPath(req, BEING_PATH); }

// The variables a being's session gets (boxed: sandbox-cli-session.mjs; unboxed:
// warm-cli-session.mjs):
//   EGPT_SPINE_PORT   console port on 127.0.0.1
//   EGPT_BEING_TOKEN  this session's own secret
//   EGPT_ASK_SPINE    the client script
//   EGPT_CDP          file URL of being-cdp.mjs: fetch/WebSocket for :9221 over this link
//   EGPT_NATIVE_WEBSOCKET  "0" only when shell.being_native_websocket is false: dial with `ws`
export const SPINE_PORT_ENV = 'EGPT_SPINE_PORT';
export const BEING_TOKEN_ENV = 'EGPT_BEING_TOKEN';
export const ASK_SPINE_ENV = 'EGPT_ASK_SPINE';
export const CDP_MODULE_ENV = 'EGPT_CDP';
export const NATIVE_WS_ENV = 'EGPT_NATIVE_WEBSOCKET';

// `phone <cap>` asks the operator's phone through the app limb (app-phone.mjs); args is a JSON
// object and the answer carries data.
export const PHONE_CAPS = ['act', 'alarm', 'apps', 'battery', 'camera', 'checkup', 'location', 'notifications', 'open', 'ping', 'ring', 'screen', 'set', 'settings'];
  // caps that change or operate the phone; limbs.app.phone.control lists who may use them
export const PHONE_CONTROL_CAPS = ['act', 'alarm', 'open', 'ring', 'screen', 'set'];
export const PHONE_REQUEST_MS = 60_000;
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The request; `site` and `args` are omitted when empty. */
export function askFrame({ ask, action, site, args } = {}) {
  const s = String(site ?? '');
  return JSON.stringify({ ask: String(ask ?? ''), action: String(action ?? ''), ...(s ? { site: s } : {}), ...(args !== undefined ? { args } : {}) });
}

/**
 * The answer.
 * @param {object} r
 * @param {boolean} r.ok
 * @param {boolean} [r.launched]        started by this request
 * @param {boolean} [r.alreadyRunning]
 * @param {string}  [r.reason]          bad-request | unknown | launch-failed
 * @param {string}  [r.detail]          never parsed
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

// The normalized frame, or null. `extra` lists the NAMES of unexpected fields, never their values.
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
    // `site` and an object `args` are recognized here; being-link refuses them where not allowed.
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
