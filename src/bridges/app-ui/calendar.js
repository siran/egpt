// calendar.js — the diary's month: each day with a dot when something was written and another when something happened.
import { h } from './dom.js';
import { t, locale } from './i18n.js';
import { icon } from './icons.js';
import { isoDay } from './linklog.js';

export const dateOf = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d); };
export const shift = (day, step) => { const d = dateOf(day); d.setDate(d.getDate() + step); return isoDay(d); };
const monthShift = (month, step) => { const d = dateOf(`${month}-01`); d.setMonth(d.getMonth() + step); return isoDay(d).slice(0, 7); };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export const fullDay = (day) => cap(dateOf(day).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }));

// 1 Monday … 7 Sunday, as the region does; Monday where the browser does not say.
export function weekStart(tag) {
  try { const l = new Intl.Locale(tag); return (l.getWeekInfo?.() ?? l.weekInfo)?.firstDay ?? 1; } catch { return 1; }
}

const STEPS = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

// wrote(day), happened(day): the dots. onMonth(month): another month is shown.
export function calendar({ pick, wrote, happened, onMonth }) {
  const first = weekStart(navigator.language);
  let chosen = null, month = null, at = null, days = new Map();
  const nav = (name, label, step) => h('button', { type: 'button', class: 'icon', 'aria-label': label, title: label, onclick: () => turn(monthShift(month, step)) }, icon(name));
  const title = h('span', { class: 'calmonth', 'aria-live': 'polite' });
  const grid = h('div', { class: 'calgrid', role: 'group', onkeydown: (e) => {
    const step = STEPS[e.key];
    if (!step) return;
    e.preventDefault();
    move(shift(at, step));
  } });
  const back = h('button', { type: 'button', class: 'link calback', hidden: true, onclick: () => pick(isoDay(new Date())) }, t('Back to today'));
  const el = h('div', { class: 'card cal' }, h('div', { class: 'calhead' }, nav('chevron-left', t('Previous month'), -1), title, nav('chevron-right', t('Next month'), 1)), grid, back);

  function turn(to) {
    month = to;
    at = null;
    draw();
    onMonth(month);
  }
  function move(to) {
    if (to.slice(0, 7) !== month) turn(to.slice(0, 7));
    at = to;
    draw();
    days.get(at)?.focus();
  }
  function cell(day, today) {
    const w = wrote(day), x = happened(day), on = day === chosen;
    const label = [fullDay(day), w ? t('you wrote') : null, x ? t('something happened') : null].filter(Boolean).join(', ');
    const cls = ['calday', on ? 'on' : null, day === today ? 'today' : null, day > today ? 'ahead' : null].filter(Boolean).join(' ');
    return h('button', { type: 'button', class: cls, 'data-day': day, 'aria-label': label, 'aria-pressed': String(on), 'aria-current': day === today ? 'date' : null, tabindex: day === at ? '0' : '-1', onclick: () => pick(day) },
      h('span', {}, String(Number(day.slice(8)))),
      h('span', { class: 'dots', 'aria-hidden': 'true' }, w ? h('i', { class: 'dot wrote' }) : null, x ? h('i', { class: 'dot happened' }) : null));
  }
  function draw() {
    const today = isoDay(new Date()), start = dateOf(`${month}-01`);
    const focused = [...days.values()].includes(document.activeElement);
    at ??= chosen.startsWith(month) ? chosen : today.startsWith(month) ? today : `${month}-01`;
    title.textContent = cap(start.toLocaleDateString(locale(), { month: 'long', year: 'numeric' }));
    grid.setAttribute('aria-label', title.textContent);
    // 2024-01-01 was a Monday.
    const heads = Array.from({ length: 7 }, (_, i) => h('span', { class: 'calwd', 'aria-hidden': 'true' }, new Date(2024, 0, first + i).toLocaleDateString(locale(), { weekday: 'narrow' })));
    const blanks = Array.from({ length: (start.getDay() - (first % 7) + 7) % 7 }, () => h('span', {}));
    const length = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    days = new Map(Array.from({ length }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`).map((d) => [d, cell(d, today)]));
    grid.replaceChildren(...heads, ...blanks, ...days.values());
    back.hidden = chosen === today && month === today.slice(0, 7);
    if (focused) days.get(at)?.focus();
  }

  return {
    el,
    draw,
    month: () => month,
    // The chosen day, its month shown.
    show(day) {
      chosen = at = day;
      if (day.slice(0, 7) !== month) { month = day.slice(0, 7); onMonth(month); }
      draw();
    },
  };
}
