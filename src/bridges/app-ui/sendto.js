// sendto.js — "Send to…": pick a chat, and the text goes into its composer's draft (egpt-draft:<chat id>), to read and send there.
// "Forward to…" (forward()): tick one or several, then Send; a read-only chat is not offered.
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

// "3 messages to 2 chats"; chats: a number, or the one chat's name.
export const forwardLine = (messages, chats) => t('{messages} to {chats}', {
  messages: messages === 1 ? t('1 message') : t('{n} messages', { n: messages }),
  chats: typeof chats === 'string' ? chats : chats === 1 ? t('1 chat') : t('{n} chats', { n: chats }),
});

export function sendTo() {
  let items = null, text = '', gone = false, busy = false, fwd = null;
  const ticked = new Map();   // a row's key → the row
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search chats'), 'aria-label': t('Search chats'), oninput: () => draw() });
  const list = h('div', { class: 'scroll list' });
  const title = h('h1', {}, t('Send to…'));
  const line = h('span', { class: 'grow', role: 'status' });
  const leftOut = h('div', { class: 'leftout' });
  const sendBtn = h('button', { type: 'button', class: 'btn primary', onclick: send }, t('Send'));
  const foot = h('div', { class: 'sendfoot', hidden: true }, leftOut, h('div', { class: 'sendline' }, line, sendBtn));
  const close = () => { el.hidden = true; };
  const el = h('div', { class: 'sendto', role: 'dialog', 'aria-label': t('Send to…'), hidden: true, onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } } },
    h('header', { class: 'bar' }, title, h('button', { type: 'button', class: 'icon', 'aria-label': t('Close'), title: t('Close'), onclick: close }, icon('x'))),
    h('div', { class: 'findbar' }, search), list, foot);
  async function pick(i) {
    if (fwd) {
      if (!ticked.delete(i.key)) ticked.set(i.key, i);
      return draw();
    }
    if (busy) return;
    busy = true;
    try {
      const href = i.chat ? chatHref(i.chat) : await doorOf(i);
      if (gone) return;
      addToDraft(decodeURIComponent(href.slice('#/chat/'.length)), text);
      location.assign(href);
    } catch (e) { showError(e); } finally { busy = false; }
  }
  function send() {
    if (el.hidden || !fwd?.count || !ticked.size) return;
    close();
    fwd.onSend([...ticked.values()]);
  }
  function row(i, marks) {
    const r = chatRow({ ...i, chat: null }, marks, { open: () => pick(i) });
    if (fwd) {
      r.classList.toggle('picked', ticked.has(i.key));
      r.setAttribute('aria-pressed', String(ticked.has(i.key)));
    }
    return r;
  }
  function draw() {
    if (fwd) {
      line.textContent = !fwd.count ? t('Nothing to forward') : ticked.size ? forwardLine(fwd.count, ticked.size) : t('Choose chats');
      sendBtn.disabled = !fwd.count || !ticked.size;
    }
    if (!items) return list.replaceChildren(h('p', { class: 'muted pad' }, t('Loading…')));
    const marks = loadSeen(), at = list.scrollTop;
    const found = items.filter((i) => hasWords(i.title, search.value)).slice(0, SHOWN);
    list.replaceChildren(...(found.length ? found.map((i) => row(i, marks)) : [h('p', { class: 'muted pad' }, t('No chat matches.'))]));
    list.scrollTop = at;
  }
  async function show(mode) {
    fwd = mode;
    ticked.clear();
    title.textContent = fwd ? t('Forward to…') : t('Send to…');
    el.setAttribute('aria-label', title.textContent);
    foot.hidden = !fwd;
    leftOut.replaceChildren(...(fwd?.left ?? []).map((why) => h('div', { class: 'small' }, t('Left out: {why}', { why }))));
    el.hidden = false;
    search.value = '';
    draw();
    search.focus();
    try {
      // A guest has no list of conversations: its own chats are what it can forward to.
      const [chats, convs] = await Promise.all([api('chats'), api('conversations').catch((e) => { if (mode && e.status === 403) return []; throw e; })]);
      if (gone) return;
      const closed = new Set(chats.filter((c) => c.read_only).flatMap((c) => [c.id, c.conversation]));
      items = itemsOf(chats, convs).sort((a, b) => b.last_ts - a.last_ts).filter((i) => !mode || !closed.has(i.chat ?? i.conversation));
      draw();
    } catch (e) { if (!gone) showError(e); }
  }
  const open = (what) => { text = what; return show(null); };
  // count: the messages that go; left: why each other does not; onSend(rows).
  const forward = (mode) => show(mode);
  // back(): true when it was open (Android's Back, a desktop's Escape).
  return { el, open, forward, back: () => (el.hidden ? false : (close(), true)), dispose() { gone = true; } };
}
