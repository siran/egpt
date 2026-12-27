// press.js — a hold on an element. The WebView turns a hold into a selection, drag or contextmenu (pointercancel, not
// pointerup), so open(e) is called on release if nothing got selected, or at once on a contextmenu native(e) accepts.
export const PRESS_MS = 500;
export const PRESS_SLOP = 10;

export function press() {
  let pressing = null, held = false, swallow = false;
  const stop = () => { clearTimeout(pressing); pressing = null; held = false; };
  function hold(el, { open, native = () => true }) {
    let at = null;
    el.addEventListener('pointerdown', (e) => {
      swallow = false;
      stop();
      if (e.button > 0) return;
      at = { x: e.clientX ?? 0, y: e.clientY ?? 0 };
      pressing = setTimeout(() => { pressing = null; held = true; }, PRESS_MS);
    });
    el.addEventListener('pointermove', (e) => { if ((pressing || held) && Math.hypot((e.clientX ?? 0) - at.x, (e.clientY ?? 0) - at.y) > PRESS_SLOP) stop(); });
    el.addEventListener('pointercancel', stop);
    el.addEventListener('pointerup', (e) => {
      const long = held;
      stop();
      if (long && !document.getSelection()?.toString().trim()) { swallow = true; open(e); }
    });
    el.addEventListener('contextmenu', (e) => {
      if (!native(e)) return;
      e.preventDefault();
      stop();
      swallow = true;
      open(e);
    });
    el.addEventListener('click', (e) => { if (swallow) { swallow = false; e.preventDefault(); e.stopPropagation(); } }, true);
  }
  return { hold, stop };
}
