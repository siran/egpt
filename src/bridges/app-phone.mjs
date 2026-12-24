// app-phone.mjs — the phone as a limb, phase 1 (app API v1.1), held for app.mjs and the being link.
// The mirror: what an operator device POSTs to /app/phone/notifications, checked and cut to one line each (mirrorItemsOf);
// each one not seen before (its key and ts) kept here, the last MIRROR_MAX, and handed back for app.mjs to enter in
// app:phone. Requests: a being's ask goes to the operator device whose /app/events?phone=1 opened last (connect), as
// {phone_request: {id, cap, args}}; held for that device and sent again on each new stream of it, until its POST
// /app/phone/results answers (result) or PHONE_REQUEST_MS passes. A screen picture (data.image.data, base64) passes through here
// in memory only: no audit line, log line or transcript has it, and the being's client turns it into a temp file (ask-spine.mjs). `notifications` is answered from the mirror.
// Each ask, refused or answered, is one audit line (who, cap, when, ok; never its data) in auditPath. A control cap (PHONE_CONTROL_CAPS:
// set, ring, open, alarm, screen, act) needs the being in limbs.app.phone.control as well, and its audit line adds the action's name
// (set wifi, act tap), never an argument's value or typed text. The node knows no more of the caps than their names: the app validates.
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { stripInvisible } from '../invisible.mjs';
import { PHONE_REQUEST_MS, PHONE_CONTROL_CAPS } from '../shell/being.mjs';

export const PHONE_KEY = 'phone';
export const PHONE_CHAT_ID = `app:${PHONE_KEY}`;
export const MIRROR_MAX = 200;
export const MIRROR_BATCH_MAX = 100;
export const NOTIFICATIONS_N = 20;
export const ARGS_MAX = 4096;
// A phone result's body limit: room for one JPEG of the screen (screen {image: true}). The phone is told it (max_result) and keeps under it.
export const PHONE_RESULT_BYTES = 700 * 1024;
const SEEN_MAX = 2000;
const FUTURE_MS = 5 * 60_000;
const ERROR_MAX = 500;
const MAX = { key: 256, app: 128, app_label: 80, title: 200, text: 2000, category: 40 };

const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// One line (no control, separator or invisible character), at most n characters, … when cut.
const clip = (v, n) => {
  const s = [...stripInvisible(String(v ?? '')).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()];
  return s.length > n ? `${s.slice(0, n - 1).join('')}…` : s.join('');
};

// A POST body: { items: [{key, app, app_label, title, text, ts, category}] }, those with no title or text dropped;
// or { status, error }. ts: epoch ms, now when absent or ahead of now.
export function mirrorItemsOf(body, now) {
  if (!Array.isArray(body)) return { status: 400, error: 'a JSON array of notifications' };
  if (body.length > MIRROR_BATCH_MAX) return { status: 413, error: `at most ${MIRROR_BATCH_MAX} notifications a request` };
  const items = [];
  for (const [i, n] of body.entries()) {
    const text = (k) => n[k] == null || typeof n[k] === 'string';
    if (!isMap(n) || typeof n.key !== 'string' || !n.key || typeof n.app !== 'string' || !n.app
      || !['app_label', 'title', 'text', 'category'].every(text) || (n.ts != null && !Number.isFinite(n.ts))) {
      return { status: 400, error: `notification ${i}: key and app (text) required; app_label, title, text, category: text; ts: epoch ms` };
    }
    if (n.key.length > MAX.key || n.app.length > MAX.app) return { status: 400, error: `notification ${i}: key at most ${MAX.key}, app at most ${MAX.app} characters` };
    const item = {
      key: n.key, app: clip(n.app, MAX.app), app_label: clip(n.app_label, MAX.app_label) || clip(n.app, MAX.app),
      title: clip(n.title, MAX.title), text: clip(n.text, MAX.text),
      ts: n.ts > 0 && n.ts <= now + FUTURE_MS ? Math.round(n.ts) : now, category: clip(n.category, MAX.category) || null,
    };
    if (item.title || item.text) items.push(item);
  }
  return { items };
}

// The action's name for the audit: a word or two out of args, only lowercase letters and _, else '?'; never a value or text.
const word = (v) => (typeof v === 'string' && /^[a-z_]{1,32}$/.test(v) ? v : '?');
export function actionOf(cap, args) {
  const a = isMap(args) ? args : {};
  if (cap === 'set') return `set ${word(a.setting)}`;
  if (cap === 'act') return `act ${word(a.do)}`;
  if (cap === 'open') return a.page !== undefined ? `open ${word(a.page)}` : 'open app';
  return cap;
}

// allowed(being): may that being ask (limbs.app.phone.beings). allowedControl(being): may it use a control cap (limbs.app.phone.control).
// requestMs: a request's life.
export function createAppPhone({ auditPath = null, allowed = () => false, allowedControl = () => false, now = () => Date.now(), log = () => {}, requestMs = PHONE_REQUEST_MS, timers = { set: setTimeout, clear: clearTimeout } } = {}) {   // timers: seam for the request's life
  const recent = [];          // the mirror, oldest first
  const seen = new Set();     // `<key> <ts>` of what was mirrored, oldest first
  const conns = [];           // { device, push }: the open ?phone=1 streams, newest last
  const pending = new Map();  // id → { request, device, done }
  let writing = Promise.resolve();
  const audit = (line) => {
    if (!auditPath) return;
    const text = `${JSON.stringify({ ts: new Date(now()).toISOString(), ...line })}\n`;
    writing = writing.then(async () => { await mkdir(dirname(auditPath), { recursive: true }); await appendFile(auditPath, text, 'utf8'); })
      .catch((e) => log(`audit not written — ${e?.message ?? e}`));
  };

  // The items not mirrored before, now kept.
  function mirror(items) {
    const fresh = items.filter((n) => {
      const k = `${n.key} ${n.ts}`;
      if (seen.has(k)) return false;
      seen.add(k);
      if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
      return true;
    });
    recent.push(...fresh);
    recent.splice(0, Math.max(0, recent.length - MIRROR_MAX));
    return fresh;
  }

  // A device's ?phone=1 stream: push(request) writes to it. Its waiting requests go to it at once. → close().
  function connect(device, push) {
    const c = { device, push };
    conns.push(c);
    for (const p of pending.values()) if (p.device === device) push(p.request);
    return () => { const i = conns.indexOf(c); if (i >= 0) conns.splice(i, 1); };
  }

  // { ok: true, data } or { ok: false, reason, detail }.
  async function ask({ being, cap, args = {} }) {
    const started = now();
    const action = PHONE_CONTROL_CAPS.includes(cap) ? actionOf(cap, args) : null;
    const end = (r, more = {}) => {
      audit({ being, cap, ...(action ? { action } : {}), ...more, ok: r.ok, ...(r.ok ? {} : { error: r.reason }), ms: now() - started });
      return r;
    };
    const no = (reason, detail) => end({ ok: false, reason, detail });
    if (!allowed(being)) return no('not-allowed', `${being} is not in limbs.app.phone.beings`);
    if (action && !allowedControl(being)) return no('not-allowed', `${being} may read the phone (limbs.app.phone.beings) but is not in limbs.app.phone.control, which ${cap} needs`);
    if (!isMap(args) || JSON.stringify(args).length > ARGS_MAX) return no('bad-request', `args: a JSON object, at most ${ARGS_MAX} characters`);
    if (cap === 'notifications') {
      const n = args.n ?? NOTIFICATIONS_N;
      if (!Number.isInteger(n) || n < 1 || n > MIRROR_MAX) return no('bad-request', `n: 1 to ${MIRROR_MAX}`);
      return end({ ok: true, data: recent.slice(-n).map(({ key, ...x }) => x) });
    }
    const to = conns.at(-1);
    if (!to) return no('no-phone', 'no phone is connected (no operator device has /app/events?phone=1 open)');
    const id = randomBytes(16).toString('base64url');
    const request = { id, cap, args, max_result: PHONE_RESULT_BYTES };
    const r = await new Promise((resolve) => {
      const timer = timers.set(() => done({ ok: false, reason: 'timeout', detail: `the phone gave no answer within ${Math.round(requestMs / 1000)}s` }), requestMs);
      timer.unref?.();
      const done = (x) => { timers.clear(timer); pending.delete(id); resolve(x); };
      pending.set(id, { request, device: to.device, done });
      to.push(request);
    });
    return end(r, { device: to.device, id });
  }

  // A POST /app/phone/results of `device`: true when it answers a request of that device still waiting.
  function result(device, { id, ok, data, error }) {
    const p = pending.get(id);
    if (!p || p.device !== device) return false;
    p.done(ok ? { ok: true, data: data ?? null } : { ok: false, reason: 'phone-error', detail: clip(error, ERROR_MAX) });
    return true;
  }

  return { mirror, connect, ask, result, flush: () => writing };
}
