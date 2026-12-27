// viewer.js — a gallery full screen over a view: two fingers pinch, one pans (zoomed) or swipes to the next or previous
// (at 1×), a double tap 1× / 2×; ‹ › and the arrow keys do the same; "3 / 12" says where. A video plays inline.
// Open, it is a history entry: Back (the app's too) closes it, the view under it as it was.
import { h } from './dom.js';
import { t, num } from './i18n.js';
import { icon } from './icons.js';

const MAX_SCALE = 5;
const SWIPE_PX = 60;
const TAP_PX = 10;
const DOUBLE_MS = 300;
const CONTROLS_PX = 64;   // a video's own controls, at the stage's foot: no swipe from there

// items: [{ src, name, video?, actions: () => the bar's buttons for it }], from items[at]; onClosed once it is gone.
// more?: { has(), load() → the items after the last }, asked when the end is near.
export function imageViewer(items, at, onClosed, more) {
  items = [...items];
  let i = at, s = 1, tx = 0, ty = 0, g = null, lastTap = null, open = true, loading = false;
  const pts = new Map();   // pointer id → { x, y }
  const img = h('img', { alt: '', draggable: 'false' });
  const video = h('video', { controls: true, playsinline: true, hidden: true });
  const count = h('span', { class: 'count' });
  const prev = h('button', { type: 'button', class: 'nav prev', 'aria-label': t('Previous'), onclick: () => step(-1) }, icon('chevron-left'));
  const next = h('button', { type: 'button', class: 'nav next', 'aria-label': t('Next'), onclick: () => step(1) }, icon('chevron-right'));
  const name = h('span', { class: 'grow' });
  const acts = h('div', { class: 'actions' });
  const closeBtn = h('button', { type: 'button', class: 'btn', onclick: () => close() }, t('Close'));
  const stage = h('div', { class: 'stage' }, img, video, prev, next);
  const el = h('div', { class: 'viewer', role: 'dialog', 'aria-modal': 'true' }, h('header', { class: 'bar' }, h('h1', {}, name), count, acts), stage);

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
    const it = items[i];
    video.pause?.();
    img.hidden = !!it.video;
    video.hidden = !it.video;
    if (it.video) { img.src = ''; video.src = it.src; } else { video.src = ''; img.src = it.src; }
    img.alt = it.name;
    name.textContent = it.name;
    acts.replaceChildren(...it.actions(), closeBtn);
    chrome();
    if (more?.has() && i >= items.length - 2) fetchMore();
  }
  function chrome() {
    count.textContent = items.length > 1 ? `${num(i + 1)} / ${num(items.length)}` : '';
    prev.hidden = i <= 0;
    next.hidden = i >= items.length - 1;
  }
  async function fetchMore() {
    if (loading) return;
    loading = true;
    try { items.push(...await more.load()); } catch { /* the grid's own error shows */ } finally { loading = false; }
    if (open) chrome();
  }
  // To the next (1) or previous (-1); at the end, what the list can still load first. False: it stays.
  function step(d) {
    const n = i + d;
    if (n < 0) return false;
    if (n < items.length) { show(n); return true; }
    if (more?.has()) fetchMore().then(() => { if (open && i + d < items.length && i === n - d) show(i + d); });
    return false;
  }
  function onKey(e) {
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'Escape') close();
  }

  // A gesture from where the fingers are now; moved and multi (two fingers at some point) last until all are up.
  function begin() {
    const [a, b] = pts.values();
    g = { s, tx, ty, a, moved: g?.moved ?? false, multi: !!g?.multi || !!b };
    if (b) Object.assign(g, { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  }
  stage.addEventListener('pointerdown', (e) => {
    if (pts.size === 2 || e.target === prev || e.target === next) return;
    if (items[i].video && e.clientY > stage.getBoundingClientRect().bottom - CONTROLS_PX) return;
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
    const dx = e.clientX - a.x;
    if (e.type === 'pointerup' && !multi && s === 1 && Math.abs(dx) > SWIPE_PX && step(dx < 0 ? 1 : -1)) return;
    if (e.type === 'pointerup' && !moved && !multi) tap(e);
    if (s === 1) { tx = 0; ty = 0; } else clamp();
    draw();
  }
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  function tap(e) {
    const double = lastTap && e.timeStamp - lastTap.t < DOUBLE_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < TAP_PX * 3;
    lastTap = double ? null : { t: e.timeStamp, x: e.clientX, y: e.clientY };
    if (double && !items[i].video) zoom(s > 1 ? 1 : 2, e.clientX, e.clientY);
  }

  const onPop = () => dispose();
  function dispose() {
    if (!open) return;
    open = false;
    window.removeEventListener('popstate', onPop);
    window.removeEventListener('keydown', onKey);
    video.pause?.();
    el.remove();
    onClosed();
  }
  // Its history entry popped: popstate, then gone.
  const close = () => history.back();
  history.pushState({ viewer: true }, '');
  window.addEventListener('popstate', onPop);
  window.addEventListener('keydown', onKey);
  show(at);
  // back: Android's Back (app.js), closed at once, its history entry popped after.
  return { el, close, dispose, back() { dispose(); history.back(); } };
}
