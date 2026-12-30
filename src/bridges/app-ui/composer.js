// composer.js — a view's composer; its draft in localStorage keeps sent text the node has not taken.
import { h, showError } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

// What sends with a mouse: 'enter' (Shift+Enter: newline) or 'ctrl' (Ctrl/⌘+Enter).
const SEND_KEY = 'egpt-send-key';
const MAX_TALL = 160;   // the css max-height
export const withKeys = () => !!globalThis.matchMedia?.('(pointer: fine)').matches;
export function sendKey() { try { return localStorage.getItem(SEND_KEY) === 'ctrl' ? 'ctrl' : 'enter'; } catch { return 'enter'; } }
export function setSendKey(v) { try { localStorage.setItem(SEND_KEY, v); } catch (e) { showError(e); } }

export function composer({ key, label, onSend, above = null, lead = null }) {
  const input = h('textarea', { rows: 1, placeholder: label, 'aria-label': label });
  const parts = [above, h('div', { class: 'compose-row' }, lead, input,
    h('button', { type: 'button', class: 'send', 'aria-label': t('Send'), onpointerdown: (e) => e.preventDefault(), onclick: () => onSend() }, icon('send-horizontal')))].flat(Infinity).filter(Boolean);
  const el = h('div', { class: 'composer' }, parts);
  const unsent = [];
  let saving = null;
  // As tall as its text; a scrollbar only once that is past MAX_TALL.
  const grow = () => {
    input.style.height = 'auto';
    const tall = input.scrollHeight + input.offsetHeight - input.clientHeight;   // with its borders
    input.style.height = `${Math.min(tall, MAX_TALL)}px`;
    input.style.overflowY = tall > MAX_TALL ? 'auto' : 'hidden';
  };
  let wide = 0;
  const sized = globalThis.ResizeObserver && new ResizeObserver(() => { if (input.clientWidth !== wide) { wide = input.clientWidth; grow(); } });
  sized?.observe(input);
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
    // `why` (an element) stands in the composer's place; null brings it back.
    shut(why) { el.replaceChildren(...(why ? [why] : parts)); },
    // Empties the box; the text stays in the draft until settled(text).
    take() {
      const text = input.value;
      if (text.trim()) unsent.push(text);
      input.value = '';
      save();
      grow();
      return text;
    },
    settled(text) { const i = unsent.indexOf(text); if (i >= 0) { unsent.splice(i, 1); save(); } },
    add(block) {
      const v = input.value.replace(/\s+$/, '');
      input.value = `${v ? `${v}\n\n` : ''}${block}`;
      save();
      grow();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    },
    dispose() { save(); sized?.disconnect(); document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', save); },
  };
}
