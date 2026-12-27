// quote.js — quoting text into a composer.
import { h } from './dom.js';
import { t } from './i18n.js';

const QUOTE_LINGER_MS = 400;
export const CLIP = 600;

export const asQuote = (s) => s.replace(/\r\n?/g, '\n').trim().replace(/\n\s*\n/g, '\n\n').split('\n').map((l) => (l.trim() ? `> ${l.trimEnd()}` : '>')).join('\n');

export const clip = (s, max = CLIP) => { const t = String(s).trim(); return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t; };

// A selection that within(range) accepts shows Quote, and it stays a moment after the selection goes, since a tap on
// it may clear the selection first. selectionchange, not mouseup: Android selects by touch.
export function selectionQuoter({ within, onQuote }) {
  let picked = null, hiding = null;
  const hide = () => { picked = null; button.hidden = true; };
  const button = h('button', { type: 'button', class: 'quote', hidden: true,
    onpointerdown: (e) => { e.preventDefault(); clearTimeout(hiding); },
    onclick: () => {
      if (!picked) return;
      const p = picked;
      clearTimeout(hiding);
      hide();
      document.getSelection()?.removeAllRanges();
      onQuote(p.text, p.at);
    } }, t('Quote'));
  function onSelect() {
    const sel = document.getSelection();
    const r = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    const at = r ? within(r) : null;
    const text = at ? sel.toString() : '';
    clearTimeout(hiding);
    if (text.trim()) {
      picked = { text, at };
      button.hidden = false;
    } else if (picked) hiding = setTimeout(hide, QUOTE_LINGER_MS);
  }
  document.addEventListener('selectionchange', onSelect);
  return { button, dispose() { clearTimeout(hiding); document.removeEventListener('selectionchange', onSelect); } };
}
