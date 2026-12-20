// theme.js — the page's theme: a mode (system | light | dark) and two accent colours. theme() is the ONE place that says which
// (the same pattern as lang() in i18n.js): the app's (egptNative.theme(), a JSON string
// {"mode":"system"|"light"|"dark","accent":"#rrggbb","accent2":"#rrggbb"}; "" or absent when not set), else the page's own choice
// (localStorage 'egpt-theme', the same JSON), else the default (system, the stylesheet's own accents). The app leaves out every
// key that is the default, so "{}" is a real choice (all default) and does NOT fall through to localStorage; "", absent or a
// non-object is no choice, and does. A key that is absent or not valid is the default (mode system; the default colours).
// applyTheme() runs once at startup (app.js): it puts data-theme="light"|"dark" on <html> (system follows the phone live), and the
// inline variables --accent, --accent-text, --mine (accent) and --accent-2, --accent-2-text (second accent). A colour equal to the
// default sets nothing: app.css has the tuned light and dark values. It also defines window.egptThemeChanged(), which the app
// calls when its Settings change the theme: it reads egptNative.theme() again and applies it, with no reload.
// setTheme(obj) is for browsers without the app (the Status row): save, and apply at once.

const KEY = 'egpt-theme';
export const MODES = ['system', 'light', 'dark'];
export const DEFAULT_ACCENT = '#2b67e8';
export const DEFAULT_ACCENT2 = '#e8742b';
const HEX = /^#[0-9a-f]{6}$/i;
const BG = { light: '#ffffff', dark: '#0f1115' };   // what the own-bubble tint is mixed toward
const LIGHT_UP = 0.35;                              // a chosen colour in dark mode: this much toward white

const DEFAULTS = Object.freeze({ mode: 'system', accent: DEFAULT_ACCENT, accent2: DEFAULT_ACCENT2 });

// A source's JSON → { mode?, accent?, accent2? } with only the valid fields ({} is a valid all-default choice), or null when it is
// not a JSON object at all ("", garbage: no choice from that source).
function parse(v) {
  let o = v;
  if (typeof v === 'string') { try { o = JSON.parse(v); } catch { return null; } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  if (MODES.includes(o.mode)) out.mode = o.mode;
  if (typeof o.accent === 'string' && HEX.test(o.accent)) out.accent = o.accent.toLowerCase();
  if (typeof o.accent2 === 'string' && HEX.test(o.accent2)) out.accent2 = o.accent2.toLowerCase();
  return out;
}

export function theme() {
  let got = null;
  try { got = parse(window.egptNative?.theme?.()); } catch { /* no app, or an old one: the next */ }
  if (!got) { try { got = parse(localStorage.getItem(KEY)); } catch { /* blocked storage: the default */ } }
  return { ...DEFAULTS, ...got };
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c) => `#${c.map((x) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, '0')).join('')}`;
// a toward b by p (0..1)
export const mix = (a, b, p) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v * (1 - p) + y[i] * p)); };
const lum = (h) => { const [r, g, b] = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
// black or white, whichever reads better on the colour (WCAG)
export const textOn = (c) => (contrast(c, '#ffffff') >= contrast(c, '#000000') ? '#ffffff' : '#000000');

let current = null, watching = false;

function render(th) {
  const root = document.documentElement;
  if (!root) return;
  const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
  const dark = th.mode === 'dark' || (th.mode === 'system' && !!mql?.matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  const set = (k, v) => (v == null ? root.style.removeProperty(k) : root.style.setProperty(k, v));
  const tune = (c) => (dark ? mix(c, '#ffffff', LIGHT_UP) : c);
  if (th.accent.toLowerCase() === DEFAULT_ACCENT) { set('--accent', null); set('--accent-text', null); set('--mine', null); }
  else {
    const a = tune(th.accent);
    set('--accent', a); set('--accent-text', textOn(a));
    set('--mine', mix(a, BG[dark ? 'dark' : 'light'], dark ? 0.72 : 0.8));
  }
  if (th.accent2.toLowerCase() === DEFAULT_ACCENT2) { set('--accent-2', null); set('--accent-2-text', null); }
  else { const a = tune(th.accent2); set('--accent-2', a); set('--accent-2-text', textOn(a)); }
}

export function applyTheme() {
  current = theme();
  render(current);
  if (!watching) {
    watching = true;
    try { window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => current && render(current)); } catch { /* no matchMedia */ }
    window.egptThemeChanged = () => applyTheme();
  }
}

// Browsers without the app: keep what is valid, save, apply now. (In the app, Settings decide: egptNative.theme() wins on the next start.)
export function setTheme(obj) {
  const got = parse(obj);
  if (!got || !Object.keys(got).length) return;
  current = { ...theme(), ...got };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* blocked: applied for now only */ }
  render(current);
}
