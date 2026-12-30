// dom.js — element building and times, sizes. Text is always textContent; only `html` takes markup (the markdown renderer's).
import { t, locale, num } from './i18n.js';
import { icon } from './icons.js';
import { BASE } from './api.js';
import { offlineBadge, isOffline } from './offline.js';

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style') el.style.cssText = v;   // the page's CSP refuses the attribute
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return el;
}

const loaded = new Set();   // a redraw shows these with no placeholder icon first
// of: the conversation, pic: its version key.
export function face({ of, pic, group, person, letter } = {}, el = h('span', { class: 'avatar face' })) {
  const mark = letter ? h('span', {}, letter) : icon(group ? 'users' : 'user');
  el.replaceChildren(mark);
  if (!pic) return el;
  const src = `${BASE}avatar?conversation=${encodeURIComponent(of)}${person ? `&person=${encodeURIComponent(person)}` : ''}&v=${encodeURIComponent(pic)}`;
  const img = h('img', { src, alt: '', loading: loaded.has(src) ? null : 'lazy', decoding: 'async', onload: () => { loaded.add(src); mark.remove(); }, onerror: () => el.replaceChildren(mark) });
  if (loaded.has(src)) el.replaceChildren(img);
  else el.append(img);
  return el;
}

// The desktop shell's bridge marks itself __egptDesktop.
export const inAndroid = () => !!window.egptNative && !window.__egptDesktop;

// None in the Android app, which has its own.
export function tabStrip() {
  const tab = (href, label, inside = label, cls = null) => ({ href, a: h('a', { class: cls, href, 'aria-label': label, title: label }, inside) });
  const tabs = [tab('#/', t('Chats'), t('Chats'), 'tchats'), tab('#/notes', t('Notes')), tab('#/links', t('Links')), tab('#/status', t('Settings'), icon('settings'), 'tset')];
  const el = h('nav', { class: 'tabstrip', 'aria-label': t('Pages') }, tabs.map((x) => x.a));
  const mark = () => {
    const at = globalThis.location?.hash || '#/', on = tabs.find((x) => x.href === at) ?? tabs[/^#\/notes?\//.test(at) ? 1 : 0];
    for (const { a } of tabs) if (a === on.a) a.setAttribute('aria-current', 'page'); else a.removeAttribute?.('aria-current');
  };
  mark();
  window.addEventListener('hashchange', mark);
  return { el, dispose: () => window.removeEventListener('hashchange', mark) };
}
export function tabbed(v) {
  if (inAndroid()) return v;
  const strip = tabStrip();
  v.el.classList.add('tabbed');
  v.el.append(strip.el);
  return { ...v, strip: strip.el, dispose() { strip.dispose(); v.dispose(); } };
}

export const desktop = () => !!document.getElementById('view')?.classList?.contains('wide') && window.matchMedia('(pointer: fine)').matches;

// Opened by the app's Settings: Back is the app's (closePage), not a hash.
export const inSettings = () => { try { return window.egptNative?.inSettings?.() === true; } catch { return false; } };
const toSettings = (e) => { if (inSettings()) { e.preventDefault(); window.egptNative.closePage(); } };

// onBack(e) may preventDefault to stay.
export const header = (title, { back = null, onBack = null, actions = [] } = {}) => h('header', { class: 'bar' },
  back ? h('a', { class: 'icon back', href: back, 'aria-label': t('Back'), onclick: (e) => { onBack?.(e); if (!e.defaultPrevented) toSettings(e); } }, icon('chevron-left')) : null,
  h('h1', {}, title),
  h('div', { class: 'actions' }, actions, offlineBadge()));

const TOAST_MS = 6000;
// The page's short toast: { el, say(text, { action: [label, run], stay }), hide() }. A tap on the words dismisses it.
export function toaster() {
  const el = h('div', { class: 'toast', role: 'status', hidden: true });
  let timer = null;
  const hide = () => { clearTimeout(timer); el.hidden = true; };
  function say(text, { action = null, stay = false } = {}) {
    hide();
    el.replaceChildren(h('button', { type: 'button', class: 'said grow', onclick: hide }, text),
      ...(action ? [h('button', { type: 'button', class: 'link', onclick: () => { hide(); action[1](); } }, action[0])] : []));
    el.hidden = false;
    if (!stay) timer = setTimeout(hide, TOAST_MS);
  }
  return { el, say, hide };
}

const pad = (n) => String(n).padStart(2, '0');
// Filter chips, the chosen ones first. One choice at a time among `all` ({ key, label, icon?, tail? }), tapped again to
// clear: `chosen` is one of them or null, and a chosen one that is gone keeps its chip. `lead`: chips with their own `on`
// and `pick`. A chip chosen brings the row back to its start; the keyboard stays on the chip tapped.
export function chipRow(box, all, chosen, pick, lead = []) {
  const list = chosen && !all.some((c) => c.key === chosen.key) ? [chosen, ...all] : all;
  const chips = [...lead, ...list.map((c) => { const on = c.key === chosen?.key; return { ...c, on, pick: () => pick(on ? null : c) }; })].sort((a, b) => !!b.on - !!a.on);
  box.hidden = !lead.length && list.length < 2 && !chosen;
  box.byKey = new Map();
  box.replaceChildren(...chips.map((c) => {
    const key = c.key ?? c.label;
    const el = h('button', { type: 'button', class: c.on ? 'chip on' : 'chip', 'aria-pressed': String(!!c.on), onclick: () => {
      const held = globalThis.document?.activeElement === el;
      if (!c.on) box.scrollLeft = 0;
      c.pick();
      if (held) box.byKey.get(key)?.focus();
    } }, c.icon, h('span', { class: 'label' }, c.label), c.tail);
    box.byKey.set(key, el);
    return el;
  }));
}
export const hhmm = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
export const dayKey = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

export function dayLabel(ts) {
  const d = new Date(ts), today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(ts) === dayKey(today)) return t('Today');
  if (dayKey(ts) === dayKey(yesterday)) return t('Yesterday');
  return d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}

export const whenShort = (ts) => (!ts ? '' : dayKey(ts) === dayKey(Date.now()) ? hhmm(ts) : new Date(ts).toLocaleDateString(locale(), { day: 'numeric', month: 'short' }));

// A list row's time, as the phone's ListTimes.short. dated: its card's title already says the day.
export function whenList(ts, dated) {
  if (!ts) return '';
  const d = new Date(ts), today = new Date();
  if (dayKey(ts) === dayKey(today)) return hhmm(ts);
  if (dayKey(ts) === dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))) return dated ? hhmm(ts) : t('Yesterday');
  return d.toLocaleDateString(locale(), { day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}
function groupOf(ts) {
  const d = new Date(ts), now = new Date();
  const ago = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86_400_000);
  if (ago <= 0) return t('Today');
  if (ago === 1) return t('Yesterday');
  if (ago < 7) return t('This week');
  const month = d.toLocaleDateString(locale(), { month: 'long', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
  return month.charAt(0).toUpperCase() + month.slice(1);
}
// Cards grouped by time, each under its title: `items` in their order, the pinned ones under their own title.
export function timeCards(items, tsOf, row, pinned = () => false) {
  const groups = new Map();
  for (const item of items) {
    const title = pinned(item) ? t('Pinned') : groupOf(tsOf(item));
    groups.set(title, [...(groups.get(title) ?? []), item]);
  }
  return [...groups].flatMap(([title, list]) => [h('h2', { class: 'gtitle' }, title), h('div', { class: 'card list2' }, list.map(row))]);
}
export const tile = (inside, cls) => h('span', { class: cls ? `tile ${cls}` : 'tile' }, inside);
export const searchBox = (input) => h('label', { class: 'searchbox' }, icon('search'), input);

export const isAudio = (f) => /^audio\//.test(f.mime ?? '') || /\.(ogg|opus|oga|m4a|mp3|aac|wav)$/i.test(f.name ?? '');

export function size(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024, u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${num(v, { minimumFractionDigits: v < 10 ? 1 : 0, maximumFractionDigits: v < 10 ? 1 : 0 })} ${units[u]}`;
}

export function uptime(s) {
  const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${hr}h` : hr ? `${hr}h ${m}m` : `${m}m ${s % 60}s`;
}

// Also on page shown and egpt-back; returns a stop function.
export function refreshing(ms, load) {
  load();
  const onShow = () => { if (!document.hidden) load(); };
  const timer = setInterval(onShow, ms);
  document.addEventListener('visibilitychange', onShow);
  window.addEventListener('egpt-back', onShow);
  return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onShow); window.removeEventListener('egpt-back', onShow); };
}

let lost = false;
export function showError(e) {
  if (e?.lost && isOffline()) return;   // the header's cloud says it
  lost = !!e?.lost;
  const bar = document.getElementById('error');
  bar.textContent = e?.message ?? String(e);
  bar.hidden = false;
}
export const clearLost = () => { if (lost) clearError(); };
export const clearError = () => { document.getElementById('error').hidden = true; };
