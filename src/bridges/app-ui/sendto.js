// sendto.js — "Send to…": pick a chat, and the text goes into its composer's draft (egpt-draft:<chat id>), to read and send there.
import { api } from './api.js';
import { h, showError } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { itemsOf, chatRow, doorOf, chatHref } from './chats.js';
import { loadSeen } from './unread.js';
import { hasWords } from './linklog.js';

const SHOWN = 40;

export function addToDraft(chatId, text) {
  const key = `egpt-draft:${chatId}`;
  const v = (localStorage.getItem(key) ?? '').replace(/\s+$/, '');
  localStorage.setItem(key, v ? `${v}\n\n${text}` : text);
}

export function sendTo() {
  let items = null, text = '', gone = false, busy = false;
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search chats'), 'aria-label': t('Search chats'), oninput: () => draw() });
  const list = h('div', { class: 'scroll list' });
  const close = () => { el.hidden = true; };
  const el = h('div', { class: 'sendto', role: 'dialog', 'aria-label': t('Send to…'), hidden: true, onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } } },
    h('header', { class: 'bar' }, h('h1', {}, t('Send to…')), h('button', { type: 'button', class: 'icon', 'aria-label': t('Close'), title: t('Close'), onclick: close }, icon('x'))),
    h('div', { class: 'findbar' }, search), list);
  async function pick(i) {
    if (busy) return;
    busy = true;
    try {
      const href = i.chat ? chatHref(i.chat) : await doorOf(i);
      if (gone) return;
      addToDraft(decodeURIComponent(href.slice('#/chat/'.length)), text);
      location.assign(href);
    } catch (e) { showError(e); } finally { busy = false; }
  }
  function draw() {
    if (!items) return list.replaceChildren(h('p', { class: 'muted pad' }, t('Loading…')));
    const marks = loadSeen();
    const found = items.filter((i) => hasWords(i.title, search.value)).slice(0, SHOWN);
    list.replaceChildren(...(found.length ? found.map((i) => chatRow({ ...i, chat: null }, marks, { open: () => pick(i) })) : [h('p', { class: 'muted pad' }, t('No chat matches.'))]));
  }
  async function open(what) {
    text = what;
    el.hidden = false;
    search.value = '';
    draw();
    search.focus();
    try {
      const [chats, convs] = await Promise.all([api('chats'), api('conversations')]);
      if (gone) return;
      items = itemsOf(chats, convs).sort((a, b) => b.last_ts - a.last_ts);
      draw();
    } catch (e) { if (!gone) showError(e); }
  }
  // back(): true when it was open (Android's Back, a desktop's Escape).
  return { el, open, back: () => (el.hidden ? false : (close(), true)), dispose() { gone = true; } };
}
