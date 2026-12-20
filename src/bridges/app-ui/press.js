// press.js — a hold on an element, shared by the chat's bubbles and the chats list's rows. The WebView turns a hold into a
// selection, a drag or its own menu (contextmenu, then pointercancel instead of pointerup), so: a hold of PRESS_MS, ended with
// nothing selected, calls open(e) on release; a contextmenu that native(e) accepts calls it at once; the click that may still
// follow is swallowed. A drift past PRESS_SLOP, a cancel or stop() (the owner's scroll) ends the hold. One press() per view.
export const PRESS_MS = 500;    // a hold this long, ended with nothing selected, opens the menu
export const PRESS_SLOP = 10;   // px a finger may drift meanwhile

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
