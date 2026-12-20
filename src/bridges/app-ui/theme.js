// theme.js — mode (system | light | dark) + two accent colours. theme() picks the source: egptNative.theme() (JSON; "{}" is a real
// all-default choice), else localStorage 'egpt-theme', else the defaults.
// applyTheme() runs at startup and on window.egptThemeChanged() (called by the app's Settings); setTheme() is the browser-only Status row.

const KEY = 'egpt-theme';
export const MODES = ['system', 'light', 'dark'];
export const DEFAULT_ACCENT = '#2b67e8';
export const DEFAULT_ACCENT2 = '#e8742b';
const HEX = /^#[0-9a-f]{6}$/i;
const BG = { light: '#ffffff', dark: '#0f1115' };   // own-bubble tint target
const LIGHT_UP = 0.35;                              // dark mode: lift a chosen colour toward white

const DEFAULTS = Object.freeze({ mode: 'system', accent: DEFAULT_ACCENT, accent2: DEFAULT_ACCENT2 });

// JSON → the valid fields only ({} = all default), or null when not an object (no choice).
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
  try { got = parse(window.egptNative?.theme?.()); } catch { /* no app or old app: next source */ }
  if (!got) { try { got = parse(localStorage.getItem(KEY)); } catch { /* blocked: default */ } }
  return { ...DEFAULTS, ...got };
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c) => `#${c.map((x) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, '0')).join('')}`;
// a toward b by p (0..1)
export const mix = (a, b, p) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v * (1 - p) + y[i] * p)); };
const lum = (h) => { const [r, g, b] = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
// black or white, whichever has more contrast (WCAG)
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

// Browser only: save the valid fields and apply (in the app, egptNative.theme() wins).
export function setTheme(obj) {
  const got = parse(obj);
  if (!got || !Object.keys(got).length) return;
  current = { ...theme(), ...got };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* blocked: not saved */ }
  render(current);
}
