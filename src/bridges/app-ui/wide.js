// wide.js — the wide (two-pane) layout and a desktop's keys, drop and paste.
import { h, inSettings } from './dom.js';
import { t } from './i18n.js';
import { onOtherNode } from './nodes.js';

export const WIDE = '(min-width: 900px)';
const TABLET = 600;   // px of the screen's shorter side: under it, a phone
const WIDTH_KEY = 'egpt-wide-list', MIN = 320, MAX = 380, DEFAULT = 340;

const matches = (q) => !!window.matchMedia?.(q)?.matches;
// Never in the app's Settings, a document window or another node's page (no list).
export function isWide() {
  const app = window.egptNative;
  if (!matches(WIDE) || (!matches('(pointer: fine)') && !(Math.min(window.screen?.width, window.screen?.height) >= TABLET))) return false;
  return !app || (typeof app.nodeCount === 'function' && !inSettings() && !onOtherNode());
}

// The width is the view's --list-w.
export function splitter(view) {
  let width = DEFAULT, dragging = false;
  const set = (w) => { width = Math.min(MAX, Math.max(MIN, Math.round(w))); view.style.setProperty('--list-w', `${width}px`); };
  const end = () => {
    if (!dragging) return;
    dragging = false;
    try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* not kept */ }
  };
  const el = h('div', { class: 'splitter', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': t('Resize the list'),
    onpointerdown: (e) => { e.preventDefault(); dragging = true; el.setPointerCapture?.(e.pointerId); },
    onpointermove: (e) => { if (dragging) set(e.clientX - view.getBoundingClientRect().left); },
    onpointerup: end, onpointercancel: end });
  let kept = null;
  try { kept = Number(localStorage.getItem(WIDTH_KEY)); } catch { /* the default */ }
  return { el, restore: () => set(kept || width) };
}

const CHAT_ROWS = '.list .row:not(.back):not(.archived):not(.more):not(.hit)';
const hasFiles = (data) => [...(data?.types ?? [])].includes('Files');

// The chats last opened on this device, newest first (localStorage is per node: each serves its own origin).
const RECENT_KEY = 'egpt-chats-recent', RECENT = 10;
function recentChats() {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY)); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function opened(id) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recentChats().filter((x) => x !== id)].slice(0, RECENT))); } catch { /* not kept */ }
}

// Ctrl+Tab's window switcher: nothing opens until Ctrl is released.
function switcher(panes) {
  let held = null;   // { picks, at, el } while Ctrl is down
  const close = () => { held?.el.remove(); held = null; };
  const mark = () => held.picks.forEach(({ row }, i) => {
    row.classList.toggle('on', i === held.at);
    row.setAttribute('aria-selected', String(i === held.at));
    if (i === held.at) row.scrollIntoView?.({ block: 'nearest' });
  });
  function step(dir) {
    if (!held) {
      const at = panes(), on = at.current.chatId;
      const found = recentChats().map((id) => ({ id, entry: at.list.recentEntry(id) })).filter((x) => x.entry);
      if (found.length < 2) return;
      const picks = found.map(({ entry }) => ({ href: entry.href, row: h('div', { class: 'pick', role: 'option' }, entry.kids) }));
      const el = h('div', { class: 'switcher', role: 'listbox', 'aria-label': t('Recent chats') }, picks.map((p) => p.row));
      // Off a chat, the first step is onto the last one opened.
      held = { picks, el, at: found[0].id === on ? 0 : dir > 0 ? -1 : 0 };
      document.body.append(el);
    }
    held.at = (held.at + dir + held.picks.length) % held.picks.length;
    mark();
  }
  window.addEventListener('keyup', (e) => {
    if (e.key !== 'Control' || !held) return;
    const { href } = held.picks[held.at];
    close();
    if (!panes() || href === location.hash) return;
    if (location.hash.startsWith('#/chat/')) location.replace(href);
    else location.assign(href);
  });
  window.addEventListener('blur', close);
  // Before the views' own Escape.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !held) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  }, true);
  return step;
}

// panes(): { list, current } while wide, else null.
export function deskInput(panes) {
  const cycle = switcher(panes);
  const searchOf = (list) => { const s = list.el.querySelector('input.search'); return s && !s.hidden ? s : null; };
  window.addEventListener('keydown', (e) => {
    const at = panes();
    // An open viewer has its own keys.
    if (!at || e.defaultPrevented || e.isComposing || document.querySelector('.viewer')) return;
    const { list, current } = at, search = searchOf(list);
    const arrow = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      if (!search) return;
      search.focus();
      search.select();
    } else if (e.key === 'Escape') {
      if (current.back?.() || list.back()) { }
      else if (search && (search.value || document.activeElement === search)) {
        search.value = '';
        search.dispatchEvent(new Event('input'));
        search.blur();
      } else if (!list.unfilter?.()) return;
    } else if (e.key === 'Tab' && e.ctrlKey && !e.altKey && !e.metaKey) {
      cycle(e.shiftKey ? -1 : 1);
    } else if (arrow && e.altKey && !e.ctrlKey && !e.metaKey) {
      const rows = [...list.el.querySelectorAll(CHAT_ROWS)], open = rows.findIndex((r) => r.classList.contains('open'));
      const next = open < 0 ? rows.at(arrow > 0 ? 0 : -1) : rows[open + arrow];
      next?.scrollIntoView({ block: 'nearest' });
      next?.click();
    } else if (arrow && plain && list.el.contains(e.target)) {
      const rows = [...list.el.querySelectorAll('.list .row')], on = rows.indexOf(document.activeElement);
      if (on < 0) (arrow > 0 ? rows[0] : null)?.focus();
      else if (rows[on + arrow]) rows[on + arrow].focus();
      else if (arrow < 0) search?.focus();
    } else return;
    e.preventDefault();
  });
  // Files dropped on the chat or pasted into it are staged as picked; dropped elsewhere, the browser must not open them.
  window.addEventListener('dragover', (e) => {
    const at = panes();
    if (!at || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = at.current.stage && at.current.el.contains(e.target) ? 'copy' : 'none';
  });
  window.addEventListener('drop', (e) => {
    const at = panes();
    if (!at || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (at.current.el.contains(e.target)) at.current.stage?.([...e.dataTransfer.files]);
  });
  window.addEventListener('paste', (e) => {
    const at = panes(), data = e.clipboardData;
    // With text too (a copy from a document), the text is pasted.
    if (!at?.current.stage || !data?.files.length || [...data.types].includes('text/plain') || at.list.el.contains(e.target)) return;
    e.preventDefault();
    at.current.stage([...data.files]);
  });
}
