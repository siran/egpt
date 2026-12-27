// archive.js — chats put away from the Chats list, and the small menu of a row (a message's and a chat's header dropdown too). Nothing changes in the chat, on the node or in
// WhatsApp/Telegram: the phone keeps a list of the list's keys (a conversation, else the chat's id) in localStorage,
// egpt-chats-archived, read and written here alone. A key of a chat no longer listed does no harm and is not counted.
import { h, showError } from './dom.js';
import { t } from './i18n.js';
import { placeMenu, rectOf } from './menu.js';

const KEY = 'egpt-chats-archived';

function load() {
  try {
    const v = localStorage.getItem(KEY);
    if (v == null) return new Set();
    const a = JSON.parse(v);
    if (!Array.isArray(a)) throw new Error('archived chats: not a list');
    return new Set(a);
  } catch (e) { showError(e); return new Set(); }
}

export function archiveStore() {
  const keys = load();
  return {
    has: (key) => keys.has(key),
    // Archive it, or take it back; true when it is archived now.
    toggle(key) {
      const on = !keys.delete(key);
      if (on) keys.add(key);
      try { localStorage.setItem(KEY, JSON.stringify([...keys])); } catch (e) { showError(e); }
      return on;
    },
  };
}

// One menu for the view (over its bottom; cls 'dropdown': under a chat's header; pane: vertical, beside what opened it,
// inside that element): a title, if any, and buttons; closed by a choice, Escape or a tap outside. toggle: the button whose
// own tap opens and closes it.
export function rowMenu({ cls = 'chatmenu', toggle = null, onClose, label = t('Chat options'), pane = null } = {}) {
  let back = null, anchor = null, stops = [];
  const el = h('div', { class: ['pressmenu', cls].filter(Boolean).join(' '), 'data-beside': !!pane, role: 'group', 'aria-label': label, hidden: true,
    onkeydown: (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(true); } else if (pane && move(e.key, e.target)) e.preventDefault();
    } });
  const outside = (e) => { if (!el.contains(e.target) && !toggle?.contains(e.target)) close(); };
  const escape = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); close(true); } };   // the focus elsewhere
  function close(refocus = false) {
    el.hidden = true;
    document.removeEventListener('pointerdown', outside);
    document.removeEventListener('keydown', escape);
    onClose?.();
    if (refocus) back?.focus();
  }
  // Up and Down from line to line, Left and Right within one (the reactions).
  function move(key, from) {
    const line = stops.findIndex((s) => s.includes(from));
    const down = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0, right = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
    const wrap = (list, i) => list[(i + list.length) % list.length];
    if (down) wrap(stops, line < 0 ? (down > 0 ? 0 : -1) : line + down)?.[0].focus();
    else if (right && line >= 0 && stops[line].length > 1) wrap(stops[line], stops[line].indexOf(from) + right).focus();
    else return false;
    return true;
  }
  function place() {
    if (!pane || el.hidden) return;
    Object.assign(el.style, { left: '0px', top: '0px', maxHeight: 'none' });
    const in_ = rectOf(pane()), at = anchor.el?.isConnected ? rectOf(anchor.el) : anchor.rect;
    const to = placeMenu({ left: at.left - in_.left, right: at.right - in_.left, top: at.top - in_.top, bottom: at.bottom - in_.top },
      { width: el.offsetWidth ?? 0, height: el.offsetHeight ?? 0 }, in_);
    Object.assign(el.style, { left: `${to.left}px`, top: `${to.top}px`, maxHeight: `${to.maxHeight}px` });
  }
  // entries: [[label, run, attributes?]], an element of the caller's, or { el, stops: its focusable ones }; from: what gets the
  // focus again on Escape; at: where it opens beside (an element, or a pointer's event), else from.
  function open(title, entries, from, at = from) {
    back = from;
    const point = at?.clientX || at?.clientY ? at : null;
    anchor = { el: point ? null : at, rect: point ? { left: point.clientX, right: point.clientX, top: point.clientY, bottom: point.clientY } : rectOf(at) };
    const made = entries.map((x) => {
      if (!Array.isArray(x)) return x.stops ? x : { el: x, stops: /^(button|a)$/i.test(x.tagName) ? [x] : [] };
      const [text, run, attrs] = x, button = h('button', { type: 'button', ...attrs, onclick: () => { close(); run(); } }, text);
      return { el: button, stops: [button] };
    });
    stops = made.map((x) => x.stops).filter((s) => s.length);
    el.replaceChildren(...(title == null ? [] : [h('div', { class: 'menutitle' }, title)]), ...made.map((x) => x.el));
    el.hidden = false;
    el.scrollTop = 0;
    place();
    document.addEventListener('pointerdown', outside);
    if (pane) document.addEventListener('keydown', escape);
    // Beside a message, a phone's keyboard that is up stays up.
    const typing = pane && /^(input|textarea)$/i.test(document.activeElement?.tagName ?? '') && !globalThis.matchMedia?.('(pointer: fine)').matches;
    if (!typing) stops[0]?.[0].focus({ preventScroll: true });
  }
  return { el, open, close, place };
}
