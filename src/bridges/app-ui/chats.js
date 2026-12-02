// chats.js — the chats list (GET /app/chats) and the New-chat picker: a being (GET /app/status), then its own
// chat or a door into one of its conversations (GET /app/conversations), made by POST /app/chats.
import { api } from './api.js';
import { h, header, whenShort, showError, refreshing } from './dom.js';

const chatHref = (id) => `#/chat/${encodeURIComponent(id)}`;
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function chatsView() {
  const list = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' },
    header('Chats', { actions: [h('a', { class: 'btn', href: '#/work' }, 'Work'), h('a', { class: 'btn', href: '#/status' }, 'Status'), h('a', { class: 'btn primary', href: '#/new' }, 'New chat')] }),
    h('div', { class: 'scroll' }, list));
  const row = (c) => h('a', { class: 'row', href: chatHref(c.id) },
    h('span', { class: 'avatar' }, c.emoji || '•'),
    h('span', { class: 'grow' }, h('span', { class: 'title' }, c.title), h('span', { class: 'sub' }, c.conversation ? `${c.being} · door` : `${c.being} · own chat`)),
    h('span', { class: 'time' }, whenShort(c.last_ts)));
  let gone = false;
  const stop = refreshing(15_000, async () => {
    try {
      const chats = await api('chats');
      if (gone) return;
      chats.sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
      list.replaceChildren(...(chats.length ? chats.map(row) : [h('div', { class: 'empty' }, h('p', {}, 'No chats yet.'), h('a', { class: 'btn primary', href: '#/new' }, 'Start one'))]));
    } catch (e) { if (!gone) showError(e); }
  });
  return { el, dispose() { gone = true; stop(); } };
}

export function newChatView(handle) {
  const body = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const title = h('span', {}, 'New chat');
  const el = h('section', { class: 'view' }, header(title, { back: handle ? '#/new' : '#/' }), h('div', { class: 'scroll' }, body));
  let gone = false, busy = false;

  async function open(req) {
    if (busy) return;
    busy = true;
    el.classList.add('busy');
    try {
      const c = await api('chats', { method: 'POST', body: req });
      if (!gone) location.replace(chatHref(c.id));
    } catch (e) { showError(e); }
    finally { busy = false; el.classList.remove('busy'); }
  }

  (async () => {
    try {
      const { beings = [] } = await api('status');
      if (gone) return;
      if (!handle) {
        body.replaceChildren(h('p', { class: 'muted pad' }, 'Who do you want to talk to?'), ...beings.map((b) => h('a', { class: 'row', href: `#/new/${encodeURIComponent(b.handle)}` },
          h('span', { class: 'avatar' }, b.emoji || '•'),
          h('span', { class: 'grow' }, h('span', { class: 'title' }, b.name || b.handle), h('span', { class: 'sub' }, b.handle)))));
        if (!beings.length) body.append(h('p', { class: 'muted pad' }, 'No beings on this node.'));
        return;
      }
      const b = beings.find((x) => x.handle === handle) ?? { handle, name: handle, emoji: '' };
      title.textContent = `New chat · ${b.name || b.handle}`;
      const doors = await api(`conversations?being=${encodeURIComponent(handle)}`);
      if (gone) return;
      const search = h('input', { type: 'search', class: 'search', placeholder: 'Search conversations', 'aria-label': 'Search conversations' });
      const list = h('div', {});
      const draw = () => {
        const q = fold(search.value.trim());
        const hits = doors.filter((d) => !q || fold(d.title).includes(q) || fold(d.surface).includes(q));
        list.replaceChildren(...hits.map((d) => h('button', { type: 'button', class: 'row', onclick: () => open({ being: handle, conversation: d.conversation }) },
          h('span', { class: 'avatar' }, b.emoji || '•'),
          h('span', { class: 'grow' }, h('span', { class: 'title' }, `${b.handle}.${d.title}`), h('span', { class: 'sub' }, d.surface)))));
        if (!hits.length) list.append(h('p', { class: 'muted pad' }, doors.length ? 'No conversation matches.' : `${b.name || b.handle} is in no other conversation here.`));
      };
      search.addEventListener('input', draw);
      body.replaceChildren(
        h('button', { type: 'button', class: 'row own', onclick: () => open({ being: handle }) },
          h('span', { class: 'avatar' }, b.emoji || '•'),
          h('span', { class: 'grow' }, h('span', { class: 'title' }, 'Own chat'), h('span', { class: 'sub' }, `just you and ${b.name || b.handle}`))),
        h('div', { class: 'section' }, h('span', {}, 'Or a door into a conversation'), search),
        list);
      draw();
    } catch (e) { if (!gone) { showError(e); body.replaceChildren(h('p', { class: 'muted pad' }, e.message)); } }
  })();
  return { el, dispose() { gone = true; } };
}
