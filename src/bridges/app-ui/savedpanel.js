// savedpanel.js — a chat's saved messages in a panel over it (chat.js opens and closes it, and jumps).
import { h, toaster } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { whoOf, whenOf } from './find.js';
import { saved, savedRow, shownText, unsaveWithUndo } from './saved.js';

// textOf(x): the loaded message's whole text, the note's quote being cut; copy(text) → true once copied.
export function savedPanel({ chat, onClose, onGo, textOf, copy }) {
  const unfolded = new Set();
  const toast = toaster();
  toast.el.classList.add('savedtoast');
  const list = h('div', { class: 'scroll savedlist' });
  const closeBtn = h('button', { type: 'button', class: 'icon', 'aria-label': t('Close'), title: t('Close'), onclick: () => onClose() }, icon('x'));
  const box = h('div', { class: 'savedpanel', role: 'dialog', 'aria-label': t('Saved messages') },
    h('header', { class: 'bar' }, h('h2', {}, t('Saved messages')), closeBtn), list);
  const el = h('div', { class: 'savedscrim', hidden: true, onclick: (e) => { if (e.target === el) onClose(); } }, box);

  async function copyOf(x) {
    if (await copy(textOf(x) || x.text)) toast.say(t('Copied.'));
  }
  function row(x) {
    const text = h('span', { class: 'savedtext' }, shownText(x.text));
    const more = h('button', { type: 'button', class: 'link savedmore', hidden: true, onclick: () => { if (!unfolded.delete(x.id)) unfolded.add(x.id); fold(); } });
    const fold = () => {
      const open = unfolded.has(x.id);
      text.classList.toggle('open', open);
      more.textContent = open ? t('less') : t('more');
      more.setAttribute('aria-expanded', String(open));
    };
    fold();
    const line = savedRow({ main: [h('span', { class: 'savedwho' }, h('b', {}, whoOf(x.ref)), ` · ${whenOf(x.ref)}`), text], onGo: () => onGo(x), more,
      onCopy: () => copyOf(x), onUnsave: () => unsaveWithUndo(x, toast) });
    return { el: line, measure: () => { more.hidden = !unfolded.has(x.id) && !(text.scrollHeight > text.clientHeight + 1); } };
  }
  function draw() {
    if (el.hidden) return;
    const at = list.scrollTop, rows = saved.of(chat()).map(row);
    list.replaceChildren(...(rows.length ? rows.map((r) => r.el) : [h('p', { class: 'muted pad' }, t('Nothing saved in this chat.'))]));
    for (const r of rows) r.measure();
    list.scrollTop = at;
  }
  return {
    el,
    toast: toast.el,
    draw,
    isOpen: () => !el.hidden,
    open() {
      unfolded.clear();
      el.hidden = false;
      list.scrollTop = 0;
      draw();
      closeBtn.focus();
    },
    close() { el.hidden = true; },
    dispose: () => toast.hide(),
  };
}
