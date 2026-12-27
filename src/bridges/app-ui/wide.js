// wide.js — the wide layout (app.js mounts it): the chats list on the left, what the hash names on the right. When it
// applies, the list's edge (dragged, its width kept), and a desktop's keys, dropped and pasted files.
import { h, inSettings } from './dom.js';
import { t } from './i18n.js';
import { onOtherNode } from './nodes.js';

export const WIDE = '(min-width: 900px)';
const TABLET = 600;   // px of the screen's shorter side: under it a phone, however it is turned
const WIDTH_KEY = 'egpt-wide-list', MIN = 320, MAX = 380, DEFAULT = 340;

const matches = (q) => !!window.matchMedia?.(q)?.matches;
// Never in the app's Settings, a document window (no nodeCount) or another node's page (it has no list).
export function isWide() {
  const app = window.egptNative;
  if (!matches(WIDE) || (!matches('(pointer: fine)') && !(Math.min(window.screen?.width, window.screen?.height) >= TABLET))) return false;
  return !app || (typeof app.nodeCount === 'function' && !inSettings() && !onOtherNode());
}

// The list's edge; the width is the view's --list-w.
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

// panes(): { list, current } while wide, else null.
export function deskInput(panes) {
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
      if (current.back?.() || list.back()) { /* one thing closed */ }
      else if (search && (search.value || document.activeElement === search)) {
        search.value = '';
        search.dispatchEvent(new Event('input'));
        search.blur();
      } else return;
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
  // Files dropped on the chat or pasted into it are staged as if picked; dropped elsewhere, the browser does not open them.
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
    // With text too (a copy from a document), the text is what is pasted.
    if (!at?.current.stage || !data?.files.length || [...data.types].includes('text/plain') || at.list.el.contains(e.target)) return;
    e.preventDefault();
    at.current.stage([...data.files]);
  });
}
