// work.js — background work out of the chats (v0.6): every chat's work messages (GET /app/work), newest first, grouped by
// chat, live over /app/events (its work messages); with a chat id, that chat's queue alone.
import { api, BASE } from './api.js';
import { h, header, hhmm, dayKey, dayLabel, showError } from './dom.js';

export const MARK = { running: '⚙️', done: '✓', ended: '◦' };
const when = (ts) => (dayKey(ts) === dayKey(Date.now()) ? hhmm(ts) : `${dayLabel(ts)} ${hhmm(ts)}`);
const chatHref = (id) => `#/chat/${encodeURIComponent(id)}`;

export function workView(only = null) {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' }, header(only ? 'Background work' : 'Work', { back: only ? chatHref(only) : '#/' }), h('div', { class: 'scroll' }, body));
  const known = new Map();   // chat id + message id → { chat, message }
  let seq = 0, es = null, retry = null, fails = 0, gone = false;

  const add = ({ chat, message }) => {
    if (message?.kind !== 'work' || (only && chat.id !== only)) return;
    known.set(`${chat.id}\n${message.id}`, { chat, message });
    seq = Math.max(seq, message.seq);
  };
  const entry = (m) => h('div', { class: 'work' },
    h('div', { class: 'meta' }, `${MARK[m.work?.state] ?? '◦'} ${m.work?.state ?? 'work'} · ${when(m.ts)}`),
    h('div', { class: 'worktext' }, m.text));
  function draw() {
    const groups = new Map();
    for (const { chat, message } of [...known.values()].sort((a, b) => b.message.seq - a.message.seq)) {
      if (!groups.has(chat.id)) groups.set(chat.id, { chat, list: [] });
      groups.get(chat.id).list.push(message);
    }
    body.replaceChildren(...(groups.size
      ? [...groups.values()].map(({ chat, list }) => h('div', { class: 'card' },
        h('h2', {}, h('a', { href: chatHref(chat.id) }, `${chat.emoji || '•'} ${chat.title}`)), list.map(entry)))
      : [h('p', { class: 'muted pad' }, 'No background work.')]));
  }

  // The stream first, so what is posted while the list is read comes over it; a stream the browser gave up on: again later.
  function connect() {
    es?.close();
    es = new EventSource(`${BASE}events`);
    es.onopen = () => { fails = 0; };
    es.onmessage = (e) => { const ev = JSON.parse(e.data); if (ev.message?.kind !== 'work') return; add(ev); draw(); };
    es.onerror = () => {
      if (es?.readyState !== EventSource.CLOSED) return;
      es = null;
      later();
    };
  }
  const later = () => { if (!gone) retry = setTimeout(load, Math.min(30_000, 1000 * 2 ** fails++)); };
  async function load() {
    if (gone) return;
    connect();
    try {
      const list = await api(`work?since=${seq}`);
      if (gone) return;
      for (const x of list) add(x);
      draw();
    } catch (e) {
      showError(e);
      es?.close();
      es = null;
      if (e.status !== 401) later();
    }
  }
  const onShow = () => { if (!document.hidden && !es && !gone) { clearTimeout(retry); load(); } };
  document.addEventListener('visibilitychange', onShow);
  load();

  return { el, dispose() { gone = true; clearTimeout(retry); es?.close(); es = null; document.removeEventListener('visibilitychange', onShow); } };
}
