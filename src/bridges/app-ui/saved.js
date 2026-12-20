// saved.js — Saved messages: a message starred from the long-press menu is a NOTE of the node's notes store (app-notes.mjs, an
// operator's: PUT/DELETE /app/notes/<id>, GET /app/notes). No store or endpoint of its own. The id is saved-<hash> of the
// conversation key plus the message id (never the app's chat id: it differs per node, and notes are shared between nodes); an
// own chat of the app has no conversation, so its node's name and chat id are hashed (and kept) too.
// The body reads as markdown (the message quoted, who · chat · when) and ends with ONE line, `egpt-saved: {json}`, the reference.
// Unsave is a DELETE (a tombstone); Save again is a PUT over it with its current rev, which revives it.
// The row "Saved" of the chats list (savedRow) and the view #/saved (savedView) open a message through find.js (openAt).
import { api } from './api.js';
import { h, header, showError } from './dom.js';
import { hitRow, openAt } from './find.js';

export const MARK = 'egpt-saved: ';
const PREFIX = 'saved-', QUOTE_MAX = 2000, SAVED_RE = /^saved-[0-9a-z]{22}$/;

// Two 53-bit hashes (cyrb53, seeds 0 and 1): sync, needs no secure context; 22 base36 characters.
function hash(str) {
  const one = (seed) => {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36).padStart(11, '0');
  };
  return one(0) + one(1);
}

// The wid of a door line: its id is w<wid> (a repeat gets .2…); an own chat's line is told by its id alone.
const widOf = (chat, m) => (chat.conversation ? (m.wid != null ? String(m.wid) : /^w./.test(m.id ?? '') ? m.id.slice(1).replace(/\.\d+$/, '') : null) : String(m.id));

// The reference of a message of `chat`: { conversation, wid, ts, who, mine, title, surface } and, of an own chat, { chat, node }.
export function refOf(chat, m, { node = null, mine = false } = {}) {
  const own = !chat.conversation;
  return { conversation: chat.conversation ?? null, wid: widOf(chat, m), ts: m.ts, who: String(m.name ?? m.from ?? ''), mine: !!mine, title: chat.title ?? chat.id, surface: chat.surface ?? 'app',
    ...(own ? { chat: chat.id, node } : {}) };
}
export function savedId(ref, text = '') {
  const key = ref.conversation ?? `app/${ref.node}/${ref.chat}`;
  return PREFIX + hash(`${key}\n${ref.wid ?? `${ref.ts}\n${String(text).trim()}`}`);
}

const flat = (s) => String(s ?? '').replace(/\r\n?/g, '\n');
const when = (ts) => `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
export function bodyOf(ref, text) {
  let t = flat(text);
  const cut = t.length > QUOTE_MAX;
  if (cut) t = t.slice(0, QUOTE_MAX);
  const r = cut ? { ...ref, trunc: true } : ref;
  // First line ★ who · chat: the note's title on the phone's Notes screen (its first line), not the quote.
  return `★ ${ref.mine ? 'You' : ref.who} · ${ref.title}\n\n${t.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')}\n\n— ${when(ref.ts)}\n\n${MARK}${JSON.stringify(r)}\n`;
}
// { ref, text } of a saved note's body, or null when it is not one.
export function parseBody(body) {
  const lines = flat(body).split('\n');
  const at = lines.findLastIndex((l) => l.startsWith(MARK));
  if (at < 0) return null;
  let ref;
  try { ref = JSON.parse(lines[at].slice(MARK.length)); } catch { return null; }
  if (!ref || typeof ref !== 'object' || !Number.isFinite(ref.ts) || typeof ref.title !== 'string') return null;
  const quote = [];
  for (const l of lines.slice(Math.max(0, lines.findIndex((x) => x.startsWith('>'))))) { if (!l.startsWith('>')) break; quote.push(l.replace(/^> ?/, '')); }
  return { ref, text: quote.join('\n') };
}
// Hit-shaped (find.js): the one function that opens a search result opens it. No wid: the chat's lines are matched by time and text.
export const asHit = (ref, text) => ({ conversation: ref.conversation, ...(ref.chat ? { chat: ref.chat } : {}), title: ref.title, surface: ref.surface, who: ref.who,
  mine: !!ref.mine, ts: ref.ts, text, marks: [], ...(ref.trunc ? { trunc: true } : {}) });

// What this page knows of the saved notes: loaded from GET /app/notes, kept in step with what it writes.
export const saved = (() => {
  const known = new Map();   // id → { rev, deleted, updated, ref, text }
  const busy = new Map();    // id → the write in flight: a second tap is the same one
  const s = { can: false, node: null };
  const take = (n) => {
    const p = SAVED_RE.test(n.id) ? parseBody(n.body) : null;   // not a conflict copy (<id>-conflict-…): no second row
    if (p) known.set(n.id, { rev: n.rev, deleted: !!n.deleted, updated: n.updated, ...p });
  };
  const idOf = (chat, m) => savedId(refOf(chat, m, { node: s.node }), m.text);
  Object.assign(s, {
    // Once per view: who this page is (a guest has no notes) and the notes. Anything but an operator's answer: none.
    async load() {
      try {
        const st = await api('status');
        s.node = st?.node ?? null;
        s.can = st?.you?.role === 'operator';
        known.clear();
        if (s.can) for (const n of (await api('notes?since=0')).notes) take(n);
      } catch { s.can = false; known.clear(); }
    },
    has: (chat, m) => known.get(idOf(chat, m))?.deleted === false,
    list: () => [...known].filter(([, x]) => !x.deleted).sort((a, b) => b[1].updated - a[1].updated).map(([id, x]) => ({ id, ...x })),
    count: () => s.list().length,
    // Save, or Unsave when saved: one write per note at a time.
    toggle(chat, m, mine) {
      const ref = refOf(chat, m, { node: s.node, mine }), id = savedId(ref, m.text);
      return s.write(id, ref, m.text);
    },
    unsave: (id) => s.write(id),
    write(id, ref, text) {
      if (busy.has(id)) return busy.get(id);
      const cur = known.get(id);
      const p = (async () => {
        const off = ref ? cur?.deleted === false : true;   // a tap on a saved one unsaves; Unsave always does
        const r = off ? await api(`notes/${id}`, { method: 'DELETE', body: { base_rev: cur?.rev ?? 0 } })
          : await api(`notes/${id}`, { method: 'PUT', body: { body: bodyOf(ref, text), base_rev: cur?.rev ?? 0 } });
        if (r.conflict) await s.load(); else take(r.note);
      })().catch(showError).finally(() => busy.delete(id));
      busy.set(id, p);
      return p;
    },
  });
  return s;
})();

// The row at the top of the chats list.
export const savedRow = (n) => h('a', { class: 'row saved', href: '#/saved' }, h('span', { class: 'avatar' }, '★'),
  h('span', { class: 'grow' }, h('span', { class: 'name' }, h('span', { class: 'title' }, 'Saved')), h('span', { class: 'sub' }, n === 1 ? '1 message' : `${n} messages`)));

export function savedView() {
  const list = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' }, header('Saved', { back: '#/' }), h('div', { class: 'scroll' }, list));
  let gone = false, opening = false;
  async function open(hit) {
    if (opening) return;
    opening = true;
    try { const id = await openAt(hit); if (!gone) location.assign(`#/chat/${encodeURIComponent(id)}`); } catch (e) { showError(e); } finally { opening = false; }
  }
  async function unsave(id) { await saved.unsave(id); if (!gone) draw(); }
  function draw() {
    const rows = saved.list();
    list.replaceChildren(...(rows.length
      ? rows.map((x) => h('div', { class: 'item' }, hitRow(asHit(x.ref, x.text), open),
        h('button', { type: 'button', class: 'pin unsave', 'aria-label': 'Unsave', title: 'Unsave', onclick: () => unsave(x.id) }, '★')))
      : [h('p', { class: 'muted pad' }, saved.can ? 'Nothing saved yet. Hold a message and choose Save.' : 'Saved messages are not available here.')]));
  }
  saved.load().then(() => { if (!gone) draw(); });
  return { el, dispose() { gone = true; } };
}
