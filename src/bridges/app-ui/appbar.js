// appbar.js — the Android app's tab bar, drawn by the page under everything but an open chat, so it comes with the list.
// egptNative.tabs() says what and how (lengths in CSS px); "" or no tabs() and the app keeps drawing its own.
import { h } from './dom.js';
import { t } from './i18n.js';

const BAR = 52;
const CHAT = /^#\/(chat|goto)\//;

export function appBar() {
  const app = window.egptNative;
  if (typeof app?.tabs !== 'function') return { mark() {} };
  let el = null, height = 0;

  const read = () => {
    try { const v = JSON.parse(app.tabs()); return v.height > 0 && v.tabs.length ? v : null; }
    catch { return null; }   // "": not offered, or not measured yet
  };
  // Said on every mark: the app forgets when the page loads, and may have missed it.
  function say() {
    app.barInPage(true);
    requestAnimationFrame(() => requestAnimationFrame(() => { if (window.innerHeight >= height - 2) app.drewBar(); }));
  }
  function mark() {
    if (!el) return;
    el.hidden = CHAT.test(location.hash);
    document.body.classList.toggle('appbar-none', el.hidden);
    say();
  }
  function draw() {
    const v = read();
    if (!v) return;
    if (!el) document.body.append(el = h('nav', { class: 'appbar', role: 'tablist', 'aria-label': t('Pages') }));
    height = v.height;
    const { style } = document.body;
    const vars = { full: `${v.height}px`, nav: `${v.inset}px`, size: `${v.size}px`, line: `${v.line}px`, spacing: `${v.spacing}px`, ...v.colors };
    for (const [k, x] of Object.entries(vars)) style.setProperty(`--tab-${k}`, x);
    document.body.classList.add('appbar-on');
    el.replaceChildren(...v.tabs.map(({ key, label, badge }) =>
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(key === v.on), onclick: () => app.openTab(key) },
        h('span', { class: 'pill' }, h('span', { class: 'label' }, label), badge > 0 ? h('span', { class: 'badge' }, String(badge)) : null))));
    mark();
  }
  window.addEventListener('egpt-tabs', draw);
  window.addEventListener('egpt-shown', mark);
  window.addEventListener('resize', mark);
  draw();
  return { mark };
}
