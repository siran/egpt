// composer.js — a view's composer: a textarea that grows, Send (pressing it keeps the keyboard up; with a mouse Enter, or Ctrl+Enter, as Settings says),
// and its draft in localStorage under `key`: any sent text the node has not taken yet, then the box's.
import { h, showError } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

// What sends where there is a mouse: 'enter' (Shift+Enter: a new line) or 'ctrl' (Ctrl or ⌘ with Enter; Enter alone: a new line).
const SEND_KEY = 'egpt-send-key';
export const withKeys = () => !!globalThis.matchMedia?.('(pointer: fine)').matches;
export function sendKey() { try { return localStorage.getItem(SEND_KEY) === 'ctrl' ? 'ctrl' : 'enter'; } catch { return 'enter'; } }
export function setSendKey(v) { try { localStorage.setItem(SEND_KEY, v); } catch (e) { showError(e); } }

export function composer({ key, label, onSend, above = null, lead = null }) {
  const input = h('textarea', { rows: 1, placeholder: label, 'aria-label': label });
  const el = h('div', { class: 'composer' }, above, h('div', { class: 'compose-row' }, lead, input,
    h('button', { type: 'button', class: 'send', 'aria-label': t('Send'), onpointerdown: (e) => e.preventDefault(), onclick: () => onSend() }, icon('send-horizontal'))));
  const unsent = [];
  let saving = null;
  const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; };
  function save() {
    clearTimeout(saving);
    const v = [...unsent, input.value].filter((s) => s.trim()).join('\n\n');
    try { if (v) localStorage.setItem(key, v); else localStorage.removeItem(key); } catch (e) { showError(e); }
  }
  try { input.value = localStorage.getItem(key) ?? ''; } catch (e) { showError(e); }
  requestAnimationFrame(grow);
  const onHide = () => { if (document.hidden) save(); };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', save);
  input.addEventListener('input', () => { grow(); clearTimeout(saving); saving = setTimeout(save, 300); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && withKeys() && (e.ctrlKey || e.metaKey || sendKey() === 'enter')) { e.preventDefault(); onSend(); }
  });

  return {
    el,
    input,
    // The box's text, emptied; it stays in the draft until settled(text).
    take() {
      const text = input.value;
      if (text.trim()) unsent.push(text);
      input.value = '';
      save();
      grow();
      return text;
    },
    settled(text) { const i = unsent.indexOf(text); if (i >= 0) { unsent.splice(i, 1); save(); } },
    // A block at the end, a blank line before it; saved at once, the caret after it.
    add(block) {
      const v = input.value.replace(/\s+$/, '');
      input.value = `${v ? `${v}\n\n` : ''}${block}`;
      save();
      grow();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    },
    dispose() { save(); document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', save); },
  };
}
