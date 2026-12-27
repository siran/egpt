// archive.js — chats put away from the Chats list, and the small menu of a row (a chat's header dropdown too). Nothing changes in the chat, on the node or in
// WhatsApp/Telegram: the phone keeps a list of the list's keys (a conversation, else the chat's id) in localStorage,
// egpt-chats-archived, read and written here alone. A key of a chat no longer listed does no harm and is not counted.
import { h, showError } from './dom.js';
import { t } from './i18n.js';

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

// One menu for the view (over its bottom; cls 'dropdown': under a chat's header): a title, if any, and buttons; closed by a
// choice, Escape or a tap outside. toggle: the button whose own tap opens and closes it.
export function rowMenu({ cls = 'chatmenu', toggle = null, onClose, label = t('Chat options') } = {}) {
  let back = null;
  const el = h('div', { class: `pressmenu ${cls}`, role: 'group', 'aria-label': label, hidden: true,
    onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); close(true); } } });
  const outside = (e) => { if (!el.contains(e.target) && !toggle?.contains(e.target)) close(); };
  function close(refocus = false) {
    el.hidden = true;
    document.removeEventListener('pointerdown', outside);
    onClose?.();
    if (refocus) back?.focus();
  }
  // entries: [[label, run, attributes?]]; from: what gets the focus again on Escape.
  function open(title, entries, from) {
    back = from;
    const buttons = entries.map(([label, run, attrs]) => h('button', { type: 'button', ...attrs, onclick: () => { close(); run(); } }, label));
    el.replaceChildren(...(title == null ? [] : [h('div', { class: 'menutitle' }, title)]), ...buttons);
    el.hidden = false;
    document.addEventListener('pointerdown', outside);
    buttons[0]?.focus();
  }
  return { el, open, close };
}
