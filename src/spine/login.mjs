// login.mjs — the auto-login limb: on a login wall in the brain Chrome profile, read Chrome's own saved credential, type it and
// submit with one trusted click (no CDP command triggers Chrome's autofill). A state machine over injected seams (cdp, the
// credential reader, the admin poster).
//
// Secret boundary: username, password and OTP are locals that reach cdp.fill and nothing else, never a return, log line, notice
// or a being's context. The injected scripts report selectors and boxes, never a field's value. The only output is an outcome
// token: 'logged-in' | 'needs-2fa' | 'captcha-posted' | 'failed' | 'no-credential'.

import { logLine } from '../tools/template.mjs';

const DEFAULTS = {
  otp_sources: ['gmail', 'google_voice'],
  captcha_channel: 'admin_channel',  // a config key noticeToChannel resolves
  submit_overrides: {},  // per domain: { url?, submit? }, login URL / submit selector
  settle_ms: 6000,  // how long to wait after submit for the post-login navigation
};
const SETTLE_POLL_MS = 500;

const OTP_SOURCE_URLS = {
  gmail: 'https://mail.google.com/',
  google_voice: 'https://voice.google.com/',
  gv: 'https://voice.google.com/',
};

// Injected page scripts (Runtime.evaluate). None reads an input's .value.

const HELPERS = `
  const vis = (el) => { if (!el) return false; try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch (e) { return false; } };
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return null;
    if (el.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
    const parts = []; let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      const name = node.getAttribute && node.getAttribute('name');
      if (name) { parts.unshift(node.tagName.toLowerCase() + '[name="' + name + '"]'); break; }
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) { const idx = [...parent.children].filter((c) => c.tagName === node.tagName).indexOf(node) + 1; part += ':nth-of-type(' + idx + ')'; }
      parts.unshift(part); node = node.parentElement;
    }
    return parts.join(' > ');
  };
  const boxOf = (el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; };
  const submitIn = (scope) => [...scope.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])')].find(vis)
      || [...scope.querySelectorAll('button, [role="button"]')].find(vis) || null;
`;

// { ok, username:{selector}|null, password:{selector}, form:{selector}|null, submit:{selector, box} } or { ok:false, reason }.
// username is null on a password-only or username-first step.
const DETECT_SCRIPT = `(() => {${HELPERS}
  const pw = [...document.querySelectorAll('input[type="password"]')].find(vis);
  if (!pw) return { ok: false, reason: 'no-password-input' };
  const form = pw.form || null;
  const scope = form || document;
  const uname = [...scope.querySelectorAll('input[autocomplete="username"], input[autocomplete="email"], input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[id*="user" i], input[id*="email" i], input[type="text"], input[type="tel"]')].find((el) => el !== pw && vis(el)) || null;
  const submit = submitIn(scope);
  if (!submit) return { ok: false, reason: 'no-submit-control' };
  return { ok: true, username: uname ? { selector: cssPath(uname) } : null, password: { selector: cssPath(pw) }, form: form ? { selector: cssPath(form) } : null, submit: { selector: cssPath(submit), box: boxOf(submit) } };
})()`;

// 'captcha' | '2fa' | 'login' (still there or rejected) | 'logged-in' (none of those).
const CLASSIFY_SCRIPT = `(() => {${HELPERS}
  const q = (sel) => { try { return [...document.querySelectorAll(sel)].some(vis); } catch (e) { return false; } };
  if (q('iframe[src*="recaptcha"]') || q('iframe[src*="hcaptcha"]') || q('iframe[title*="captcha" i]') || q('.g-recaptcha') || q('[data-sitekey]') || q('#captcha')) return 'captcha';
  const hasPw = q('input[type="password"]');
  const otp = q('input[autocomplete="one-time-code"]') || q('input[name*="otp" i]') || q('input[id*="otp" i]') || q('input[name*="code" i]') || q('input[name*="totp" i]');
  if (otp && !hasPw) return '2fa';
  if (hasPw) return 'login';
  return 'logged-in';
})()`;

// The OTP input and its nearest submit.
const OTP_FIELD_SCRIPT = `(() => {${HELPERS}
  const el = [...document.querySelectorAll('input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[name*="totp" i]')].find(vis);
  if (!el) return { ok: false };
  const submit = submitIn(el.form || document);
  return { ok: true, selector: cssPath(el), submit: submit ? { selector: cssPath(submit), box: boxOf(submit) } : null };
})()`;

// The latest code on an OTP source's page: 4-8 digits after a verification cue, else a lone 6-digit group, else null.
const OTP_READ_SCRIPT = `(() => {
  const text = (document.body && document.body.innerText) || '';
  const near = text.match(/(?:code|verification|verify|otp|g-)[^0-9]{0,24}(\\d{4,8})/i);
  if (near) return near[1];
  const any = text.match(/(?:^|[^\\d])(\\d{6})(?:[^\\d]|$)/);
  return any ? any[1] : null;
})()`;

const centerOf = (box) => ({ x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 });
const isCode = (c) => typeof c === 'string' && /^\d{4,8}$/.test(c);

// A full URL as is, a bare domain as https://<domain>/; submit_overrides[<domain>].url wins.
function resolveUrl(site, overrides) {
  const s = String(site || '').trim();
  const ov = overrides?.[s] || overrides?.[s.toLowerCase()];
  if (ov?.url) return ov.url;
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s.replace(/^\/+/, '')}/`;
}

/**
 * The limb. All I/O is through the seams, so the whole machine runs in a test with fakes.
 * @param {object} o
 * @param {object} o.cdp     { openOrFocus(url)->{targetId}, evaluate(id,expr)->value,
 *                             click(id,x,y), fill(id,selector,value), screenshot(id)->base64 }
 * @param {object} o.bridge  { noticeToChannel({configKey, text}) }
 * @param {function} [o.readCredential] (domain) -> Promise<{username,password}|null>; default finds none
 * @param {function} o.getConfig  () -> the live config (.login)
 * @param {function} [o.log]       only ever handed outcome + domain + note
 */
export function createLoginLimb({ cdp, bridge, readCredential = async () => null, getConfig = () => ({}), log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const loginCfg = () => ({ ...DEFAULTS, ...(getConfig()?.login || {}) });

  const done = (token, site, note) => {
    log(`[login] ${site || '?'} -> ${token}${note ? ` (${note})` : ''}`);
    return token;
  };

  // An SPA navigates after the click, so classifying at once would report a false 'failed': poll until the verdict leaves
  // 'login' or settle_ms runs out.
  async function classifyAfterSubmit(targetId) {
    const budget = loginCfg().settle_ms ?? DEFAULTS.settle_ms;
    const tries = Math.max(1, Math.ceil(budget / SETTLE_POLL_MS));
    let state = 'login';
    for (let i = 0; i < tries; i++) {
      state = await cdp.evaluate(targetId, CLASSIFY_SCRIPT);
      if (state !== 'login') return state;
      await sleep(SETTLE_POLL_MS);
    }
    return state;
  }

  async function readOtp(source) {
    const url = OTP_SOURCE_URLS[String(source || '').toLowerCase()];
    if (!url) return null;
    try {
      const { targetId } = await cdp.openOrFocus(url);
      const code = await cdp.evaluate(targetId, OTP_READ_SCRIPT);  // ephemeral
      return isCode(code) ? code : null;
    } catch { return null; }
  }

  async function captchaBranch(targetId, site, cfg) {
    let bytes = 0;
    try { const png = await cdp.screenshot(targetId); if (typeof png === 'string') bytes = png.length; } catch { /* a missing screenshot never blocks the notice */ }
    // Text only (noticeToChannel has no attachment path): the domain and the screenshot's size, nothing read off the page.
    try {
      const text = logLine(getConfig(), 'login_captcha', { site, bytes });  // blank = not posted
      if (text) await bridge.noticeToChannel({ configKey: cfg.captcha_channel || 'admin_channel', text });
    } catch { /* fail-closed: a notice that didn't land never changes the outcome */ }
    return done('captcha-posted', site);
  }

  async function twofaBranch(targetId, site, cfg, loginForm) {
    const field = await cdp.evaluate(targetId, OTP_FIELD_SCRIPT);
    if (!field || !field.ok) return done('needs-2fa', site, 'no OTP field found');
    for (const source of cfg.otp_sources || []) {
      const code = await readOtp(source);
      if (!code) continue;
      await cdp.fill(targetId, field.selector, code);
      const box = field.submit?.box || loginForm?.submit?.box;
      if (box) await cdp.click(targetId, centerOf(box).x, centerOf(box).y);
      const state = await classifyAfterSubmit(targetId);
      if (state === 'logged-in') return done('logged-in', site, `2fa via ${source}`);
      if (state === 'captcha') return captchaBranch(targetId, site, cfg);
    }
    return done('needs-2fa', site, 'no source yielded a usable code');
  }

  /** The one entry point (/login <site>). Returns an outcome token; never throws. */
  async function requestLogin(domain) {
    const cfg = loginCfg();
    const site = String(domain || '').trim();
    if (!site) return done('failed', site, 'no site given');
    try {
      const url = resolveUrl(site, cfg.submit_overrides);
      const { targetId } = await cdp.openOrFocus(url);

      const form = await cdp.evaluate(targetId, DETECT_SCRIPT);
      if (!form || !form.ok || !form.submit) return done('failed', site, form?.reason || 'no login form');

      // Secrets: locals, nulled right after the fill.
      const cred = await readCredential(site);
      if (!cred || !cred.password) return done('no-credential', site);
      let username = cred.username || null;
      let password = cred.password;
      cred.username = null; cred.password = null;
      try {
        if (form.username?.selector && username) await cdp.fill(targetId, form.username.selector, username);
        await cdp.fill(targetId, form.password.selector, password);
      } finally {
        username = null; password = null;
      }

      const ov = cfg.submit_overrides?.[site]?.submit;
      const box = ov ? (await cdp.evaluate(targetId, `(() => { const el = document.querySelector(${JSON.stringify(ov)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x:b.x, y:b.y, width:b.width, height:b.height }; })()`)) : form.submit.box;
      if (!box) return done('failed', site, 'submit control not locatable');
      const c = centerOf(box);
      await cdp.click(targetId, c.x, c.y);  // the one trusted gesture: Chrome commits its own password

      const state = await classifyAfterSubmit(targetId);
      if (state === 'logged-in') return done('logged-in', site);
      if (state === 'captcha') return captchaBranch(targetId, site, cfg);
      if (state === '2fa') return twofaBranch(targetId, site, cfg, form);
      return done('failed', site, `still at ${state}`);
    } catch (e) {
      // A CDP / navigation error from a seam, never a field value: the fill seam sanitizes its own errors.
      return done('failed', site, e?.message ? String(e.message).slice(0, 120) : 'error');
    }
  }

  return { requestLogin };
}
