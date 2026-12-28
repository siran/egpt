// theme.js — mode and accent colours, from egptNative.theme() (JSON; "{}" is all default), else localStorage. The app
// sends a coffee look with mode light|dark, so a page not knowing the look still gets one of those.

const KEY = 'egpt-theme';
const APP_KEY = 'egpt-theme-app';   // what the app last said: it answers "" while it does not know the page yet
// theirs: the other's bubble, which a picked accent must read on. Full colours are in app.css.
export const LOOKS = {
  light: { panel: '#ffffff', accent: '#2b67e8' },
  'french-toast': { coffee: true, panel: '#f7ecd9', theirs: '#ecdcc0', accent: '#a95b18' },
  arabic: { coffee: true, panel: '#d9bf9c', theirs: '#cbae87', accent: '#7a3f12' },
  vienna: { coffee: true, dark: true, panel: '#6b4a32', theirs: '#7d5a3f', accent: '#f0b262' },
  italian: { coffee: true, dark: true, panel: '#2b1b12', theirs: '#3b281c', accent: '#d98a3d' },
  dark: { dark: true, panel: '#181b21', accent: '#6d9dff' },
};
export const MODES = ['system', ...Object.keys(LOOKS)];
export const DEFAULT_ACCENT = '#2b67e8';
export const DEFAULT_ACCENT2 = '#e8742b';
const HEX = /^#[0-9a-f]{6}$/i;
const BG = { light: '#ffffff', dark: '#0f1115' };
const LIGHT_UP = 0.35;                              // dark mode: lift a chosen colour toward white

const DEFAULTS = Object.freeze({ mode: 'system', accent: '', accent2: '' });

// The valid fields only, or null when not an object (no choice).
function parse(v) {
  let o = v;
  if (typeof v === 'string') { try { o = JSON.parse(v); } catch { return null; } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  if (MODES.includes(o.look)) out.mode = o.look;
  else if (MODES.includes(o.mode)) out.mode = o.mode;
  for (const k of ['accent', 'accent2']) if (typeof o[k] === 'string' && (o[k] === '' || HEX.test(o[k]))) out[k] = o[k].toLowerCase();
  return out;
}

// Without `own`, an older page stored the default colours though nobody picked them.
function stored() {
  const raw = localStorage.getItem(KEY);
  const got = parse(raw);
  if (got && !JSON.parse(raw).own) {
    if (got.accent === DEFAULT_ACCENT) delete got.accent;
    if (got.accent2 === DEFAULT_ACCENT2) delete got.accent2;
  }
  return got;
}

export function theme() {
  let got = null;
  try {
    const said = window.egptNative?.theme?.();
    got = parse(said);
    if (got) localStorage.setItem(APP_KEY, said);
    else if (said === '') got = parse(localStorage.getItem(APP_KEY));
  } catch { }
  if (!got) { try { got = stored(); } catch { } }
  return { ...DEFAULTS, ...got };
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c) => `#${c.map((x) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, '0')).join('')}`;
export const mix = (a, b, p) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v * (1 - p) + y[i] * p)); };
const lum = (h) => { const [r, g, b] = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
// By WCAG contrast.
export const textOn = (c) => (contrast(c, '#ffffff') >= contrast(c, '#000000') ? '#ffffff' : '#000000');

let current = null, watching = false;

// c, moved toward white (dark surface) or black just far enough to reach min:1 on `on`.
export function readable(c, on, min) {
  const to = lum(on) < 0.18 ? '#ffffff' : '#000000';
  for (let p = 0; p < 1; p += 0.05) { const x = mix(c, to, p); if (contrast(x, on) >= min) return x; }
  return to;
}

const VARS = ['--accent', '--accent-text', '--link', '--mine', '--mine-text', '--mine-muted', '--mine-code', '--accent-2', '--accent-2-text'];

// Unset colours stay the stylesheet's.
function picked(th, name) {
  const look = LOOKS[name], out = {};
  const tune = (c, min) => (look.coffee ? readable(c, look.panel, min) : look.dark ? mix(c, '#ffffff', LIGHT_UP) : c);
  // The default blue is Milk's and Night's own.
  if (th.accent && (look.coffee || th.accent !== DEFAULT_ACCENT)) {
    const a = tune(th.accent, 3), on = textOn(a);
    out['--accent'] = a; out['--accent-text'] = on;
    if (look.coffee) {   // a solid own bubble, accent text nudged until it reads
      out['--link'] = readable(th.accent, look.theirs, 4.5);
      out['--mine'] = a; out['--mine-text'] = on;
      out['--mine-muted'] = mix(on, a, 0.12);
      out['--mine-code'] = mix(a, on === '#ffffff' ? '#000000' : '#ffffff', 0.18);
    } else out['--mine'] = mix(a, BG[name], look.dark ? 0.72 : 0.8);
  }
  if (th.accent2 && (look.coffee || th.accent2 !== DEFAULT_ACCENT2)) {
    const a = tune(th.accent2, 3);
    out['--accent-2'] = a; out['--accent-2-text'] = textOn(a);
  }
  return out;
}

function render(th) {
  const root = document.documentElement;
  if (!root) return;
  const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
  const name = th.mode === 'system' ? (mql?.matches ? 'dark' : 'light') : th.mode;
  root.dataset.theme = name;
  const vars = picked(th, name);
  for (const k of VARS) (k in vars ? root.style.setProperty(k, vars[k]) : root.style.removeProperty(k));
}

export function applyTheme() {
  current = theme();
  render(current);
  if (!watching) {
    watching = true;
    try { window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => current && render(current)); } catch { /* no matchMedia */ }
    window.egptThemeChanged = () => applyTheme();
    for (const e of ['load', 'egpt-shown']) window.addEventListener?.(e, applyTheme);   // asked again, in case the first answer was ""
  }
}

export function setTheme(obj) {
  const got = parse(obj);
  if (!got || !Object.keys(got).length) return;
  current = { ...theme(), ...got };
  try { localStorage.setItem(KEY, JSON.stringify({ mode: current.mode, ...(current.accent && { accent: current.accent }), ...(current.accent2 && { accent2: current.accent2 }), own: 1 })); } catch { /* blocked: not saved */ }
  render(current);
}
