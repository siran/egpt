// viewer.js — images full screen over a view: two fingers pinch, one pans (zoomed) or swipes to the next or previous
// (at 1×), a double tap 1× / 2×. Open, it is a history entry: Back (the app's too) closes it, the view under it as it was.
import { h } from './dom.js';
import { t } from './i18n.js';

const MAX_SCALE = 5;
const SWIPE_PX = 60;
const TAP_PX = 10;
const DOUBLE_MS = 300;

// items: [{ src, name, actions: () => the bar's buttons for it }], from items[at]; onClosed once it is gone.
export function imageViewer(items, at, onClosed) {
  let i = at, s = 1, tx = 0, ty = 0, g = null, lastTap = null, open = true;
  const pts = new Map();   // pointer id → { x, y }
  const img = h('img', { alt: '', draggable: 'false' });
  const name = h('span', { class: 'grow' });
  const acts = h('div', { class: 'actions' });
  const closeBtn = h('button', { type: 'button', class: 'btn', onclick: () => close() }, t('Close'));
  const stage = h('div', { class: 'stage' }, img);
  const el = h('div', { class: 'viewer', role: 'dialog', 'aria-modal': 'true' }, h('header', { class: 'bar' }, h('h1', {}, name), acts), stage);

  const draw = () => { img.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`; };
  // The pan kept within the picture as shown (contained in the stage) at this scale.
  function clamp() {
    const W = stage.clientWidth, H = stage.clientHeight, nw = img.naturalWidth || W, nh = img.naturalHeight || H;
    const fit = Math.min(W / nw, H / nh);
    const mx = Math.max(0, (nw * fit * s - W) / 2), my = Math.max(0, (nh * fit * s - H) / 2);
    tx = Math.min(mx, Math.max(-mx, tx));
    ty = Math.min(my, Math.max(-my, ty));
  }
  // To scale `to`, the picture's point that was at (from.x, from.y) under from's scale and pan now at (x, y).
  function zoom(to, x, y, from = { s, tx, ty, x, y }) {
    const r = stage.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, k = to / from.s;
    s = to;
    tx = x - cx - k * (from.x - cx - from.tx);
    ty = y - cy - k * (from.y - cy - from.ty);
    clamp();
    draw();
  }
  function show(n) {
    i = n; s = 1; tx = 0; ty = 0; lastTap = null;
    draw();
    img.src = items[i].src;
    img.alt = items[i].name;
    name.textContent = items[i].name;
    acts.replaceChildren(...items[i].actions(), closeBtn);
  }

  // A gesture from where the fingers are now; moved and multi (two fingers at some point) last until all are up.
  function begin() {
    const [a, b] = pts.values();
    g = { s, tx, ty, a, moved: g?.moved ?? false, multi: !!g?.multi || !!b };
    if (b) Object.assign(g, { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  }
  stage.addEventListener('pointerdown', (e) => {
    if (pts.size === 2) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    begin();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const [a, b] = pts.values();
    if (b) return zoom(Math.min(MAX_SCALE, Math.max(1, (g.s * Math.hypot(a.x - b.x, a.y - b.y)) / g.d)), (a.x + b.x) / 2, (a.y + b.y) / 2, g);
    const dx = a.x - g.a.x, dy = a.y - g.a.y;
    if (Math.hypot(dx, dy) > TAP_PX) g.moved = true;
    tx = g.tx + dx;
    ty = g.ty + dy;
    if (s > 1) clamp(); else ty = 0;   // at 1× it follows the finger sideways, a swipe
    draw();
  });
  function end(e) {
    if (!pts.delete(e.pointerId)) return;
    if (pts.size) return begin();
    const { a, moved, multi } = g;
    g = null;
    const dx = e.clientX - a.x, n = i + (dx < 0 ? 1 : -1);
    if (e.type === 'pointerup' && !multi && s === 1 && Math.abs(dx) > SWIPE_PX && n >= 0 && n < items.length) return show(n);
    if (e.type === 'pointerup' && !moved && !multi) tap(e);
    if (s === 1) { tx = 0; ty = 0; } else clamp();
    draw();
  }
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  function tap(e) {
    const double = lastTap && e.timeStamp - lastTap.t < DOUBLE_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < TAP_PX * 3;
    lastTap = double ? null : { t: e.timeStamp, x: e.clientX, y: e.clientY };
    if (double) zoom(s > 1 ? 1 : 2, e.clientX, e.clientY);
  }

  const onPop = () => dispose();
  function dispose() {
    if (!open) return;
    open = false;
    window.removeEventListener('popstate', onPop);
    el.remove();
    onClosed();
  }
  // Its history entry popped: popstate, then gone.
  const close = () => history.back();
  history.pushState({ viewer: true }, '');
  window.addEventListener('popstate', onPop);
  show(at);
  return { el, close, dispose };
}
