// select.js — a chat's selection mode: a tap on a message (anywhere in its row) takes or drops it, Shift+click the range from
// the last one; its bar takes the header's place. What is in the rows does nothing meanwhile (app.css, and the click held).
import { h } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { saved, textOf } from './saved.js';

// list: the messages' box; rows(): [{ m, el }] in chat order; head: the header it replaces.
export function selection({ list, head, rows, onCopy, onForward, onSave }) {
  let picked = null, last = null;   // message ids; null: not selecting
  const count = h('h1', {});
  const button = (name, text, run) => h('button', { type: 'button', class: 'icon', 'aria-label': text, title: text, onclick: run }, icon(name));
  const copyBtn = button('copy', t('Copy'), () => onCopy(messages()));
  const forwardBtn = button('forward', t('Forward'), () => onForward(messages()));
  const saveBtn = button('star', t('Save'), () => onSave(messages()));
  const bar = h('header', { class: 'bar selbar', hidden: true }, button('x', t('Close'), () => end()), count, h('div', { class: 'actions' }, copyBtn, forwardBtn, saveBtn));
  const messages = () => rows().filter(({ m }) => picked?.has(m.id)).map(({ m }) => m);

  function dressRow(el, id) {
    const on = picked?.has(id);
    el.classList.toggle('picked', !!on);
    const attrs = { role: 'checkbox', 'aria-checked': String(!!on), tabindex: '0' };
    for (const [k, v] of Object.entries(attrs)) if (picked) el.setAttribute(k, v); else el.removeAttribute?.(k);
  }
  function draw() {
    list.classList.toggle('selecting', !!picked);
    head.hidden = !!picked;
    bar.hidden = !picked;
    for (const { m, el } of rows()) dressRow(el, m.id);
    if (!picked) return;
    const chosen = messages();
    count.textContent = t('{n} selected', { n: chosen.length });
    copyBtn.disabled = !chosen.some((m) => m.text);
    forwardBtn.disabled = !chosen.length;
    saveBtn.hidden = !saved.can;
    saveBtn.disabled = !chosen.some(textOf);
  }
  function tap(id, range) {
    const ids = rows().map(({ m }) => m.id), a = ids.indexOf(last), b = ids.indexOf(id);
    if (range && a >= 0) for (const x of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) picked.add(x);
    else if (!picked.delete(id)) picked.add(id);
    last = id;
    draw();
  }
  function end() {
    if (!picked) return false;
    picked = last = null;
    draw();
    return true;
  }
  return {
    bar,
    active: () => !!picked,
    redraw: draw,
    start(id) {
      document.getSelection?.()?.removeAllRanges?.();
      picked = new Set([id]);
      last = id;
      draw();
    },
    end,
    // A message's row, once: it takes the taps while selecting.
    row(el, id) {
      el.addEventListener('click', (e) => { if (!picked) return; e.preventDefault(); e.stopPropagation(); tap(id, e.shiftKey); }, true);
      el.addEventListener('keydown', (e) => { if (picked && e.target === el && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); tap(id, e.shiftKey); } });
      if (picked) dressRow(el, id);
    },
  };
}
