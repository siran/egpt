// saved.js — Saved messages, each a note of the node's notes store. Its id hashes conversation and message, never the
// app's chat id, which differs per node while notes are shared. An older one-line `egpt-saved: {json}` form is read too.
import { api } from './api.js';
import { h, showError, toaster, tile, timeCards, searchBox, whenList, dayKey, chipRow } from './dom.js';
import { openAt, unmarked, whoOf } from './find.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { netIcon, chatKey, chatsOf } from './net.js';
import { hasWords } from './linklog.js';

export const MARK = 'egpt-saved: ';
const PREFIX = 'saved-', QUOTE_MAX = 2000, SAVED_RE = /^saved-[0-9a-z]{22}$/;

// cyrb53: sync, needs no secure context.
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

// A door line's wid may only be in its id, w<wid> (.2… for repeats).
const widOf = (chat, m) => (chat.conversation ? (m.wid != null ? String(m.wid) : /^w./.test(m.id ?? '') ? m.id.slice(1).replace(/\.\d+$/, '') : null) : String(m.id));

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
  // The first line is the note's title on the phone's Notes screen.
  return `★ ${ref.mine ? 'You' : ref.who} · ${ref.title}\n\n${t.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')}\n\n— ${when(ref.ts)}\n\n${yamlOf(r)}`;
}

// A string is plain when YAML reads it back as that string, else double-quoted.
const PLAIN = /^[\p{L}\p{N}_][\p{L}\p{N}_./@+-]*(?: [\p{L}\p{N}_./@+-]+)*$/u, RESERVED = /^(?:true|false|null|yes|no|on|off|y|n)$/i, NUMBERISH = /^(?:[-+]?[\d.]+(?:e[-+]?\d+)?|0[xob]\w*)$/i;
const scalar = (v) => (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ? String(v)
  : typeof v === 'string' && PLAIN.test(v) && !RESERVED.test(v) && !NUMBERISH.test(v) ? v : JSON.stringify(String(v)));
const yamlOf = (r) => `${MARK.trim()}\n${Object.entries(r).filter(([, v]) => v !== undefined).map(([k, v]) => `  ${k}: ${scalar(v)}`).join('\n')}\n`;
function unscalar(v) {
  if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return v; } }
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  if (v === 'null' || v === '~') return null;
  if (v === 'true' || v === 'false') return v === 'true';
  return /^-?\d+(?:\.\d+)?$/.test(v) ? Number(v) : v;
}
export function parseBody(body) {
  const lines = flat(body).split('\n');
  const at = lines.findLastIndex((l) => l.startsWith(MARK) || l.trimEnd() === MARK.trim());
  if (at < 0) return null;
  let ref;
  if (lines[at].startsWith(MARK)) {   // the one-line form
    try { ref = JSON.parse(lines[at].slice(MARK.length)); } catch { return null; }
  } else {
    ref = {};
    for (const l of lines.slice(at + 1)) { const m = /^[ \t]+([A-Za-z_]\w*):[ \t]*(.*?)[ \t]*$/.exec(l); if (!m) break; ref[m[1]] = unscalar(m[2]); }
  }
  if (!ref || typeof ref !== 'object' || !Number.isFinite(ref.ts) || typeof ref.title !== 'string') return null;
  const quote = [];
  for (const l of lines.slice(Math.max(0, lines.findIndex((x) => x.startsWith('>'))))) { if (!l.startsWith('>')) break; quote.push(l.replace(/^> ?/, '')); }
  return { ref, text: quote.join('\n') };
}
// A file with no text still gets a line.
export const textOf = (m) => m.text || (m.file ? (/^audio\//.test(m.file.mime ?? '') || /\.(ogg|opus|oga|m4a|mp3|aac|wav)$/i.test(m.file.name ?? '') ? '🎤 Voice note' : `📎 ${m.file.name ?? 'File'}`) : '');

export const isSaved = (n) => SAVED_RE.test(n.id) && !!parseBody(n.body);
// The note's own words for a voice note are English; markdown marks go, a list keeps its bullets.
const VOICE = textOf({ file: { mime: 'audio/' } });
export const shownText = (s) => (s === VOICE ? s.replace('Voice note', t('Voice note')) : unmarked(s.replace(/^([ \t]*)[-*+] /gm, '$1• '), []).text);
// A door's line is found by wid even when edited; an own chat's by time and text.
export const asHit = (ref, text) => ({ conversation: ref.conversation, ...(ref.conversation && ref.wid ? { wid: ref.wid } : {}), ...(ref.chat ? { chat: ref.chat } : {}), title: ref.title, surface: ref.surface, who: ref.who,
  mine: !!ref.mine, ts: ref.ts, text, marks: [], ...(ref.trunc ? { trunc: true } : {}) });
// Another node's own chat has the same id here (app:wren): opening it would open the wrong chat.
export const elsewhere = (ref) => !ref.conversation && !!ref.node && ref.node !== saved.node;

export const saved = (() => {
  const known = new Map();
  const busy = new Map();
  const heard = new Set();
  const tell = () => { for (const f of heard) f(); };
  const s = { can: false, node: null, loaded: false };   // loaded: count() is the node's word
  let since = 0;
  const take = (n) => {
    const p = SAVED_RE.test(n.id) ? parseBody(n.body) : null;   // not a conflict copy, which would be a second row
    if (p && !(known.get(n.id)?.rev > n.rev)) known.set(n.id, { rev: n.rev, deleted: !!n.deleted, updated: n.updated, ...p });
  };
  const read = async () => {
    const r = await api(`notes?since=${since}`);
    for (const n of r.notes) take(n);
    if (Number.isFinite(r.now)) since = r.now;
  };
  const idOf = (chat, m) => savedId(refOf(chat, m, { node: s.node }), textOf(m));
  Object.assign(s, {
    // Anything but an operator's answer: no notes.
    async load() {
      try {
        const st = await api('status');
        s.node = st?.node ?? null;
        s.can = st?.you?.role === 'operator';
        if (!s.can) { known.clear(); since = 0; } else await read();
        s.loaded = true;
      } catch (e) {
        s.can = s.loaded = false;
        if (e?.status === 401 || e?.status === 403) { known.clear(); since = 0; }   // not on a lost connection
      }
      tell();
    },
    // The notes alone, on the node's word that they changed.
    async refresh() {
      if (!s.can) return;
      try { await read(); tell(); } catch { /* the next load */ }
    },
    on(fn) { heard.add(fn); return () => heard.delete(fn); },
    has: (chat, m) => known.size > 0 && known.get(idOf(chat, m))?.deleted === false,
    is: (chat, m, id) => idOf(chat, m) === id,
    // A chat's, newest message first: a door's by its conversation, an own chat's by this node's chat.
    of: (chat) => s.list().filter(({ ref }) => (chat.conversation ? ref.conversation === chat.conversation : !ref.conversation && ref.chat === chat.id && ref.node === s.node))
      .sort((a, b) => b.ref.ts - a.ref.ts),
    list: () => [...known].filter(([, x]) => !x.deleted).sort((a, b) => b[1].updated - a[1].updated).map(([id, x]) => ({ id, ...x })),
    count: () => s.list().length,
    toggle(chat, m, mine) {
      const ref = refOf(chat, m, { node: s.node, mine }), text = textOf(m), id = savedId(ref, text);
      return s.write(id, ref, text);
    },
    unsave: (id) => s.write(id),
    write(id, ref, text) {
      if (busy.has(id)) return busy.get(id);
      const cur = known.get(id);
      const p = (async () => {
        const off = ref ? cur?.deleted === false : true;   // a tap on a saved one unsaves
        const r = off ? await api(`notes/${id}`, { method: 'DELETE', body: { base_rev: cur?.rev ?? 0 } })
          : await api(`notes/${id}`, { method: 'PUT', body: { body: bodyOf(ref, text), base_rev: cur?.rev ?? 0 } });
        if (r.conflict) await s.load(); else { take(r.note); tell(); }
      })().catch(showError).finally(() => busy.delete(id));
      busy.set(id, p);
      return p;
    },
  });
  return s;
})();

// A saved message as a row, here and in a chat's panel: inside `main` (tapped when onGo), `more` under it, copy and unsave.
export function savedRow({ main, onGo = null, more = null, onCopy, onUnsave }) {
  const button = (name, label, run, cls) => h('button', { type: 'button', class: cls, 'aria-label': label, title: label, onclick: run }, icon(name));
  return h('div', { class: 'savedrow' },
    h('div', { class: 'savedbody' }, h(onGo ? 'button' : 'div', { type: onGo ? 'button' : null, class: 'savedgo', onclick: onGo }, main), more),
    h('div', { class: 'savedacts' }, button('copy', t('Copy'), onCopy, 'icon'), button('star', t('Unsave'), onUnsave, 'pin unsave')));
}

export const copyText = (text) => (navigator.clipboard ? navigator.clipboard.writeText(text).then(() => true, showError) : showError(new Error(t('Copy is not available here'))));

// Unsaves, and offers to put it back.
export async function unsaveWithUndo(x, toast) {
  await saved.unsave(x.id);
  const there = () => saved.list().some((y) => y.id === x.id);
  if (!there()) toast.say(t('Unsaved.'), { action: [t('Undo'), () => { if (!there()) saved.write(x.id, x.ref, x.text); }] });
}

let query = '', only = null;   // the search and the chat narrowed to, as they were left
// A saved message as chatsOf reads it, by the time it was saved.
const inChat = (x) => ({ ts: x.updated, chat: { id: x.ref.conversation ?? `app/${x.ref.node}/${x.ref.chat}`, title: x.ref.title } });

// The Saved view of Notes: every saved message, under the day it was saved.
export function savedSection() {
  const list = h('div', { class: 'list cardlist' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search saved'), 'aria-label': t('Search saved'), oninput: () => { query = search.value; draw(); } });
  search.value = query;
  const chips = h('div', { class: 'chips searchchips', role: 'group', 'aria-label': t('Filter by chat'), hidden: true });
  const toast = toaster();
  const el = h('div', { class: 'tabbody' }, h('div', { class: 'findbar' }, searchBox(search)), chips, h('div', { class: 'scroll' }, list), toast.el);
  let gone = false, opening = false;
  async function open(hit) {
    if (opening) return;
    opening = true;
    try { const id = await openAt(hit); if (!gone) location.assign(`#/chat/${encodeURIComponent(id)}`); } catch (e) { showError(e); } finally { opening = false; }
  }
  const row = (x) => {
    const off = elsewhere(x.ref);
    const time = whenList(x.ref.ts, dayKey(x.ref.ts) === dayKey(x.updated));   // the hour alone only under its own day
    return savedRow({
      main: [tile(netIcon(x.ref.surface)), h('span', { class: 'grow' },
        h('span', { class: 'name' }, h('span', { class: 'title' }, x.ref.title), h('span', { class: 'time' }, time)),
        off ? h('span', { class: 'sub' }, t('On {node}', { node: x.ref.node })) : null,
        h('span', { class: 'savedtext' }, `${whoOf(x.ref)} · “${shownText(x.text)}”`))],
      onGo: off ? null : () => open(asHit(x.ref, x.text)),
      onCopy: async () => { if (await copyText(x.text)) toast.say(t('Copied.')); },
      onUnsave: () => unsaveWithUndo(x, toast),
    });
  };
  function draw() {
    if (gone) return;
    const all = saved.list(), at = chips.scrollLeft;
    chipRow(chips, chatsOf(all.map(inChat)), only, (c) => { only = c; draw(); });
    chips.scrollLeft = at;
    const shown = all.filter((x) => (!only || chatKey(inChat(x)) === only.key) && hasWords([x.ref.title, whoOf(x.ref), shownText(x.text)].join('\n'), search.value));
    const none = !saved.can ? t('Saved messages are not available here.') : all.length ? t('No saved message matches.') : t('Nothing saved yet. Hold a message and choose Save.');
    list.replaceChildren(...(shown.length ? timeCards(shown, (x) => x.updated, row) : [h('p', { class: 'muted pad' }, none)]));
  }
  const stop = saved.on(draw);
  const load = () => saved.load();
  load();
  window.addEventListener('egpt-back', load);
  return { el, dispose() { gone = true; stop(); toast.hide(); window.removeEventListener('egpt-back', load); } };
}
