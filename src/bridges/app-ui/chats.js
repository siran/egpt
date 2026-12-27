// chats.js — the chats list and the New-chat picker. The list: the app's own chats and DMs (GET /app/chats) and, for an
// operator, every conversation with a being on it (GET /app/conversations), each once, named by its own name with its
// network's icon, its last message under it. In an app linked to several nodes it is every node's, one list (nodes.js), on
// one node's page. Searched, sorted (recent, A–Z, network) and pinned (localStorage and the node; the pinned stay on top in
// the order the operator gave them, moved up and down in a reorder mode; a being too, from New chat, with no chat yet). The search and its chips are still there on return
// (sessionStorage). On top: the search and ⋮ (Today, Notes, Links, Work, Pending, Saved, sort, reorder, Nodes); a + starts a chat. The
// beings' own chats, every linked node's, are rows like any other (avatar the being's emoji; none until something was said
// there); the node follows the name only when another node has a being of it, and a row of a node not answering is dimmed.
// A chat with lines from others since it was last opened on this phone is marked: its title bold, a dot or the number
// (unread.js; a node's `in`). A conversation opens its door, made by POST /app/chats {conversation} when it has none. New
// chat: a being (GET /app/status, then every linked node's), then its own chat or a door into one of its conversations (GET
// /app/conversations?being=), made by POST /app/chats — another node's opens its own chat there (egptNative.openBeing); or a
// person or a group (GET /app/people); or a DM contact (GET /app/contacts, v1.0). A guest's being is its own chat at once: a
// guest has no doors. An operator's picker also has the recent chats, and under the person search the ones that led to
// opening someone (localStorage).
import { api, BASE } from './api.js';
import { h, header, whenShort, dayKey, showError, face, inAndroid } from './dom.js';
import { linkedNodes, toListNode, canMerge, nodeReader, mergeRows } from './nodes.js';
import { netIcon, netLabel } from './net.js';
import { icon } from './icons.js';
import { loadSeen, firstUse, firstUseOf, freshOf, unreadMark, markRow } from './unread.js';
import { searcher, hitRow, filterChips, openAt, hitJson, MIN_CHARS } from './find.js';
import { saved } from './saved.js';
import { archiveStore, rowMenu } from './archive.js';
import { press } from './press.js';
import { isOffline, lastAnswer, unanswered, savedCopy, offlineBadge, WAIT_MS } from './offline.js';
import { t } from './i18n.js';

export const chatHref = (id) => `#/chat/${encodeURIComponent(id)}`;
const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const SORTS = [['recent', () => t('Recent')], ['name', () => t('A–Z')], ['network', () => t('Network')]];
const RESTART_MS = 90_000;
const SORT_KEY = 'egpt-chats-sort', CACHE_KEY = 'egpt-chats-cache', PINS_KEY = 'egpt-chats-pins', FOLDED_KEY = 'egpt-chats-folded', SEARCH_KEY = 'egpt-chats-search', FOUND_KEY = 'egpt-chats-found', NODE_KEY = 'egpt-chats-node:';
const REREAD_MS = 15_000, NODES_MS = 30_000;   // other nodes send no event: read again, at most this often, and this often while shown

function stored(key, parse, fallback) {
  try { const v = localStorage.getItem(key); return v == null ? fallback : parse(v); } catch (e) { showError(e); return fallback; }
}
function keep(key, v) { try { localStorage.setItem(key, v); } catch (e) { showError(e); } }
const listOf = (what) => (v) => { const a = JSON.parse(v); if (!Array.isArray(a)) throw new Error(`${what}: not a list`); return new Set(a); };
const pinsOf = listOf('pinned chats'), foldedOf = listOf('folded networks');

// The pins: the node holds them; localStorage is the cache for when it cannot be reached. changed(): others came. Two views'
// books (the list, New chat beside it) follow each other (egpt-pins).
function pinBook(changed) {
  const keys = stored(PINS_KEY, pinsOf, new Set());
  let edited = false, gone = false;
  const put = () => api('pins', { method: 'PUT', body: { pins: [...keys] } }).catch(() => {});
  const set = (list) => { keys.clear(); list.forEach((k) => keys.add(k)); };
  const onPins = (e) => { if (e.detail !== keys) { edited = true; set(e.detail); changed(); } };
  window.addEventListener('egpt-pins', onPins);
  return {
    keys, set,
    save() {
      edited = true;
      keep(PINS_KEY, JSON.stringify([...keys]));
      put();
      window.dispatchEvent(Object.assign(new Event('egpt-pins'), { detail: keys }));
    },
    async load() {
      const remote = (await api('pins').catch(() => null))?.pins;
      if (gone || !Array.isArray(remote) || edited) return;
      if (!remote.length) { if (keys.size) put(); return; }   // first time: the phone's go up
      set(remote);
      keep(PINS_KEY, JSON.stringify(remote));
      changed();
    },
    dispose() { gone = true; window.removeEventListener('egpt-pins', onPins); },
  };
}
// The pin of a being whose own chat may not exist yet; node: another one's, null here.
const beingKey = (node, handle) => `${node ? `${node} ` : ''}being:${handle}`;
const nodeOfBeing = (b) => (b.at && !b.at.here ? b.at.node : null);

// A conversation's face (dom.js), from how the node lists it.
const faceOf = (c, of) => ({ of, pic: c.pic, group: c.group });

// The rows: own chats (own: its being) and DMs, each conversation once (the newest door of a conversation the node no longer lists too).
export function itemsOf(chats, convs) {
  const doors = new Map();
  for (const c of chats) if (c.conversation && !((doors.get(c.conversation)?.last_ts ?? -1) >= (c.last_ts ?? 0))) doors.set(c.conversation, c);
  const listed = new Set((convs ?? []).map((c) => c.conversation));
  return [
    ...chats.filter((c) => !c.conversation).map((c) => ({ key: c.id, title: c.title, surface: 'app', emoji: c.emoji || (c.kind === 'dm' ? null : '•'), chat: c.id, last_ts: c.last_ts ?? 0, in: c.in, last: c.last, own: c.kind === 'dm' ? null : c.being,
      sub: c.kind === 'dm' ? t('direct message') : t('{being} · own chat', { being: c.being }) })),
    ...(convs ?? []).map((c) => ({ key: c.conversation, title: c.title, surface: c.surface, face: faceOf(c, c.conversation), chat: c.chat, conversation: c.conversation, in: c.in, last: c.last ?? doors.get(c.conversation)?.last,
      last_ts: Math.max(c.last_ts ?? 0, doors.get(c.conversation)?.last_ts ?? 0) })),
    ...[...doors].filter(([k]) => !listed.has(k)).map(([k, c]) => ({ key: k, title: c.title, surface: c.surface, face: faceOf(c, k), chat: c.id, last_ts: c.last_ts ?? 0, in: c.in, last: c.last })),
  ];
}

// A being's line an account carried, "<emoji> <name>: …": the being's. The node knows its own; this one, every linked node's.
export const stampOf = (text, beings) => beings.find((x) => x.emoji && x.name && text?.startsWith(`${x.emoji} ${x.name}: `));
function spokenBy(l, beings) {
  const b = l.mine ? null : stampOf(l.text, beings);
  return b ? { ...l, who: b.name, text: l.text.slice(`${b.emoji} ${b.name}: `.length) } : l;
}

// A row's second line: its last message, after who said it (not in a chat with that one alone); none yet: what it is.
export function lineOf(i, beings = []) {
  if (!i.last) return i.sub ?? '\u00a0';
  const l = spokenBy(i.last, beings);
  const kind = l.kind === 'image' ? t('Photo') : l.kind === 'video' ? t('Video') : l.kind === 'audio' ? t('Voice note') : null;
  const said = l.kind === 'audio' ? [kind, l.text].filter(Boolean).join(', ') : kind ? [kind, l.text].filter(Boolean).join(': ') : l.text || t('File');
  const who = l.mine ? t('You') : l.who === i.title ? null : l.who;
  return who ? `${who}: ${said}` : said;
}

// A conversation with no door: made by POST /app/chats {conversation}; its chat's href.
export async function doorOf(i) { const c = await api('chats', { method: 'POST', body: { conversation: i.conversation } }); return chatHref(c.id); }

// A chat's row, a link to it (a button when it has none here: open(i)): avatar, name, last message, time and unread mark.
// tag: the "archived" label, shown in a search. node: a being's own chat's (ofNode).
export function chatRow(i, marks, { guest = false, tag = false, pinned = false, beings = [], node = {}, open } = {}) {
  const n = freshOf(marks, i);
  const body = [i.face ? face(i.face) : h('span', { class: 'avatar' }, i.emoji ?? icon('user')),
    h('span', { class: 'grow' }, h('span', { class: 'name' }, guest ? null : netIcon(i.surface), h('span', { class: 'title' }, i.title),
      node.where ? h('span', { class: 'where' }, node.where) : null,
      tag ? h('span', { class: 'archtag' }, t('archived')) : null), h('span', { class: 'sub' }, lineOf(i, beings))),
    h('span', { class: 'side' },
      h('span', { class: 'when' }, pinned ? h('span', { class: 'pinmark', role: 'img', 'aria-label': t('Pinned') }, icon('pin')) : null, h('span', { class: 'time' }, whenShort(i.last_ts))),
      unreadMark(n))];
  const attrs = { class: `row${n ? ' new' : ''}${node.down ? ' down' : ''}`, title: node.title };
  return i.chat ? h('a', { ...attrs, href: chatHref(i.chat) }, ...body) : h('button', { type: 'button', ...attrs, onclick: () => open(i) }, ...body);
}

// The app's node selector (egptNative), drawn in place of the title: the name, a button for the node list when there are
// several. None in a browser, an older app or a document window (no nodeCount).
export function nodeTitle() {
  const n = window.egptNative;
  const name = n?.pickNode ? n.nodeName?.() : null, count = Number(n?.nodeCount?.());
  if (!name || !(count > 0)) return null;
  return count > 1
    ? h('button', { type: 'button', class: 'node', 'aria-label': t('Node {name}: switch', { name }), onclick: () => n.pickNode() }, h('span', { class: 'grow' }, name), h('span', { 'aria-hidden': 'true' }, icon('chevron-down')))
    : h('span', { class: 'grow' }, name);
}
// The selector, where there is another node to pick.
export const nodeSwitch = () => (Number(window.egptNative?.nodeCount?.()) > 1 ? nodeTitle() : null);
// The app hides its own node row, whatever view the page opens on. Said again once loaded: the app forgets it when a page
// starts, and one opened from the phone's copy can say it before that.
const sayNode = () => { if (nodeTitle()) window.egptNative.headerHasNode?.(true); };
sayNode();
window.addEventListener?.('load', sayNode);

const nameOfBeing = (b) => b.name || b.handle;
// This node's beings, then every other linked node's, each with its node (at; none while one node is linked).
function beingsOfNodes(mine) {
  const linked = linkedNodes();
  if (linked.length < 2) return mine.map((b) => ({ ...b, at: null }));
  const here = linked.find((n) => n.here);
  return [...mine.map((b) => ({ ...b, at: here })),
    ...linked.filter((n) => !n.here).flatMap((n) => n.beings.filter((b) => typeof b?.handle === 'string').map((b) => ({ ...b, at: n })))];
}
// What a being's row adds for its node (at; none: nothing): the node's name when another node has a being of that name
// (all: beingsOfNodes); not answering (down): dimmed, its node and since when as the title.
function ofNode(name, at, all, down = at?.up === false) {
  if (!at) return {};
  const node = at.name || at.node;
  return { where: all.some((b) => nameOfBeing(b) === name && b.at?.node !== at.node) ? node : null, down,
    title: down ? [`${name} · ${node}`, at.seen ? t('last seen {time}', { time: whenShort(at.seen) }) : null].filter(Boolean).join(', ') : null };
}

// A page of another node than the list's: the app was asked for that one (nodes.js), nothing is drawn here.
const elsewhere = () => ({ el: h('section', { class: 'view' }, h('button', { type: 'button', class: 'row back', onclick: () => window.egptNative.toList() }, t('Chats'))), dispose() {} });

export function chatsView() {
  if (toListNode()) return elsewhere();
  const list = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search chats'), 'aria-label': t('Search chats'), hidden: true });
  const badge = h('span', { class: 'unread n', hidden: true });
  const more = h('button', { type: 'button', class: 'icon menubtn', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-label': t('Menu'), onclick: () => (top.el.hidden ? openTop() : top.close()) }, icon('ellipsis-vertical'), badge);
  const top = rowMenu({ cls: 'dropdown topmenu', toggle: more, onClose: () => more.setAttribute('aria-expanded', 'false') });
  const filters = h('div', { class: 'chips searchchips', role: 'group', 'aria-label': t('Filter results'), hidden: true });   // outside the list: stays put, keeps its scroll
  const menu = rowMenu({ pane: () => el }), holding = press();   // the row menu (a hold) and its hold; archived chats: archive.js
  const el = h('section', { class: 'view chats' },
    h('header', { class: 'bar top' }, search, offlineBadge(), more, top.el),
    filters, h('div', { class: 'scroll', onscroll: holding.stop, onwheel: () => menu.close() }, list),
    h('a', { class: 'fab', href: '#/new', 'aria-label': t('New chat'), title: t('New chat') }, icon('plus')), menu.el);
  let sort = stored(SORT_KEY, (v) => (SORTS.some(([k]) => k === v) ? v : 'recent'), 'recent');
  const book = pinBook(() => { if (!gone && last) draw(); }), pins = book.keys;
  // The keys a row may be pinned by: its own; a being's own chat's, the being's too.
  const pinKeys = (i) => (i.own && !i.start ? [i.key, beingKey(i.at?.[0].node ?? null, i.own)] : [i.key]);
  const pinOf = (i) => pinKeys(i).find((k) => pins.has(k)) ?? null;
  const unpin = (i) => pinKeys(i).filter((k) => pins.delete(k)).length > 0;
  const folded = stored(FOLDED_KEY, foldedOf, new Set());
  const archive = archiveStore();
  let viewing = false;   // the archived chats are the list
  const marks = loadSeen();
  const reader = canMerge() ? nodeReader() : null;
  const awayNodes = () => (reader && !guest ? linkedNodes().filter((n) => !n.here) : []);
  const messagesOfNodes = reader && { nodes: () => awayNodes().map((n) => ({ node: n.node, name: n.name || n.node })), read: reader.read };
  const finder = searcher({ onChange: () => draw(), enabled: () => !guest, away: messagesOfNodes });   // the messages the box also looks in (find.js)
  // items: this node's rows; rows: every node's, as last drawn; shown: the pinned keys on screen, in order.
  let guest = false, items = [], rows = [], last = null, gone = false, busy = false, ordering = false, shown = [], nodeName = null;
  // Wide (app.js, select): the chat open beside the list, whether its messages are what is shown, and the drawn rows.
  let selected = null, openShown = false;
  const drawnRows = [];   // [element, row]
  const heard = new Map(), silentNodes = new Set();   // node → its { chats, convs, pending, running, items } as last answered
  const dataOf = (node) => {
    if (!heard.has(node)) {
      const d = stored(NODE_KEY + node, (v) => { const c = JSON.parse(v); if (!Array.isArray(c?.chats)) throw new Error('node chats cache: not a list'); return c; }, null);
      heard.set(node, d && { ...d, items: itemsOf(d.chats, d.convs) });
    }
    return heard.get(node);
  };
  const down = (n) => n.up === false || silentNodes.has(n.node);
  // Not while it restarts (RESTART_MS): its chats open here, from the copy, and what is written waits. Opened on another
  // node, a chat would miss what this one's beings do until the transcripts sync.
  const hereDown = () => {
    const here = linkedNodes().find((n) => n.here), long = (at) => Date.now() - at > RESTART_MS;
    return (isOffline() && long(lastAnswer())) || (here?.up === false && long(here.seen ?? 0));
  };
  const movers = new Map();   // `<key> up|down` → { button, off }, of this draw
  let silent = false;   // nothing to show and the node does not answer
  const counts = { saved: 0, pending: 0, running: 0 };   // this node's, as last known, for ⋮ before the node says
  const savedCount = () => (saved.loaded ? saved.count() : counts.saved);
  let known = false;   // whose page this is (guest or not): from the copy, else once status answers
  let beings = [];
  const readStatus = () => api('status').then((s) => {
    guest = s?.you?.role === 'guest';
    known = true;
    beings = Array.isArray(s?.beings) ? s.beings : [];
    nodeName = s?.node ?? null;
    search.hidden = guest;   // no search for a guest
    sayCounts();
  }).catch(() => { search.hidden = false; });
  // The other nodes' lists, read side by side; each is drawn as it comes and kept for the next first frame.
  let readAt = 0, reading = null;
  function readNodes(force = false) {
    if (reading) return reading;
    const nodes = known ? awayNodes() : [];
    if (gone || !nodes.length || (!force && Date.now() - readAt < REREAD_MS)) return Promise.resolve();
    reading = Promise.all(nodes.map(async ({ node }) => {
      const [chats, convs, pending, work] = await Promise.all(['chats', 'conversations', 'pending', 'node/work'].map((p) => reader.read(node, p)));
      if (gone) return;
      if (!Array.isArray(chats.body) || !Array.isArray(convs.body)) silentNodes.add(node);
      else {
        silentNodes.delete(node);
        const was = dataOf(node);
        const d = { chats: chats.body, convs: convs.body, pending: pending.body?.length ?? was?.pending ?? 0, running: work.body ? running(work.body) : was?.running ?? 0 };
        keep(NODE_KEY + node, JSON.stringify(d));
        heard.set(node, { ...d, items: itemsOf(d.chats, d.convs) });
      }
      if (last) { sayCounts(); draw(); }
    })).finally(() => { reading = null; readAt = Date.now(); });
    return reading;
  }
  const running = (work) => work.filter((x) => x.state === 'running').length;
  // The open questions and the running work of every node that answers.
  const total = (what) => counts[what] + awayNodes().filter((n) => !down(n)).reduce((sum, n) => sum + (dataOf(n.node)?.[what] ?? 0), 0);
  function sayCounts() {
    const n = guest ? 0 : total('pending');
    badge.hidden = !n;
    badge.replaceChildren(...(n ? [n > 9 ? '9+' : String(n)] : []));
    more.setAttribute('aria-label', n ? t('Menu, {n} pending', { n }) : t('Menu'));
  }
  const entry = (label, run, said = null, attrs = {}) => [[h('span', { class: 'grow' }, label), said ? h('span', { class: 'sub' }, said) : null], run, attrs];
  const go = (hash) => () => { location.hash = hash; };
  function openSort() {
    top.open(t('Sort'), SORTS.map(([k, label]) => entry(label(), () => { sort = k; keep(SORT_KEY, k); draw(); }, k === sort ? icon('check') : null, { 'aria-pressed': String(k === sort) })), more);
    more.setAttribute('aria-expanded', 'true');
  }
  // ⋮: a guest has the Nodes page alone. An app that cannot merge the nodes' lists keeps its way to another node.
  function openTop() {
    const n = window.egptNative, linked = linkedNodes();
    const names = linked.length ? linked.map((x) => x.name || x.node) : [n?.nodeName?.() || nodeName];
    const switching = !reader && n?.pickNode && Number(n.nodeCount?.()) > 1;
    const pinned = rows.filter(pinOf).length;
    const work = total('running'), open = total('pending'), kept = savedCount();
    top.open(null, [
      ...(guest ? [] : [
        entry(t('Today'), go('#/today')),
        ...(inAndroid() ? [] : [entry(t('Notes'), go('#/notes')), entry(t('Links'), go('#/links'))]),
        entry(t('Work'), go('#/work'), work ? t('{n} running', { n: work }) : null),
        entry(t('Pending'), go('#/pending'), open ? String(open) : null),
        ...(kept ? [entry(t('Saved'), go('#/saved'), String(kept))] : []),
        entry(t('Sort'), openSort, [SORTS.find(([k]) => k === sort)[1](), ' ', icon('chevron-right')], { class: 'sep' }),
        ...(pinned < 2 ? [] : [entry(ordering ? t('Done reordering') : t('Reorder pinned'), () => { ordering = !ordering; draw(); })])]),
      entry(t('Nodes'), go('#/status'), names.filter(Boolean).join(' · ') || null, { class: 'sep' }),
      ...(switching ? [entry(t('Switch node'), () => n.pickNode())] : []),
    ], more);
    more.setAttribute('aria-expanded', 'true');
  }
  let seen = readStatus();

  const readSaved = () => saved.load().then(() => { if (!gone && last) { store(); draw(); } });
  readSaved();
  // Another node's chat: the app opens it there (nothing, when it refuses).
  const openThere = ({ node, chat, conversation }) => window.egptNative.openChat(node, chat ?? '', chat ? '' : conversation ?? '');
  let left = null;   // the row last opened on another node: seen up to what came meanwhile, when this page is shown again
  async function open(i) {
    if (i.start && nodeOfBeing(i.start)) return window.egptNative.openBeing(i.start.at.node, i.start.handle);
    if (i.away) { markRow(i); left = i.key; openThere(i.away); return draw(); }
    if (busy) return;
    if (isOffline()) return showError(new Error(t('This chat has not been saved on this phone.')));   // no chat of it yet: nothing of it here
    busy = true;
    try {
      const href = i.start ? chatHref((await api('chats', { method: 'POST', body: { being: i.start.handle } })).id) : await doorOf(i);
      if (!gone) location.assign(href);
    } catch (e) { showError(e); } finally { busy = false; }
  }
  // As mergeRows keys it: an app chat of another node is that node's.
  const rowKeyOf = (r) => (r.node && r.conversation?.startsWith('app:') ? `${r.node} ${r.conversation}` : r.conversation ?? r.chat);
  async function openHit(hit) {   // its chat (its door made when it has none) at that message
    if (busy) return;
    const row = rows.find((i) => i.key === rowKeyOf(hit));
    const there = row?.away ?? (hit.node && !row?.at?.some((a) => !a.node) ? hit : null);
    if (there) {   // an app with openHit opens it at that message
      const { node, chat, conversation } = there, n = window.egptNative;
      return typeof n.openHit === 'function' ? n.openHit(node, chat ?? '', chat ? '' : conversation ?? '', hitJson(hit)) : openThere(there);
    }
    busy = true;
    try {
      const id = await openAt(hit.node ? { ...hit, chat: row.chat } : hit);
      if (!gone) location.assign(chatHref(id));
    } catch (e) { showError(e); } finally { busy = false; }
  }
  // The "Messages" group under the chats: the results for what is typed, as many as the node gave, more on a tap.
  function messageNodes(q) {
    const s = finder.state;
    if (s.off || guest || s.q !== q || q.length < MIN_CHARS || s.status === 'wait') return [];   // none while the typing goes on
    const mine = s.status === 'busy', said = (t) => h('p', { class: 'muted pad' }, t);
    return [h('div', { class: 'group' }, t('Messages')),
      ...(s.local ? [said(t('Searched only what is saved on this phone.'))] : []),
      ...s.results.map((r) => hitRow(r, openHit, !guest && archive.has(rowKeyOf(r)))),
      ...(s.quiet.length ? [said(t('No answer from {nodes}.', { nodes: s.quiet.join(', ') }))] : []),
      ...(s.more ? [h('button', { type: 'button', class: 'row more', disabled: mine, onclick: () => finder.more() }, t('More'))] : []),
      ...(mine || (s.waiting && !s.results.length) ? [said(t('Searching…'))] : s.error ? [said(t('Search failed: {error}', { error: s.error }))] : !s.results.length ? [said(t('No message matches.'))] : []),
      ...(s.partial && !mine ? [said(t('Partial: stopped at its time limit, {scanned} of {total} chats searched.', { scanned: s.scanned, total: s.total }))] : [])];
  }
  // The chips under the search box, while the typed search has results or a filter: whether one is on.
  function drawFilters(q) {
    const s = finder.state, live = !guest && s.q === q && q.length >= MIN_CHARS && s.status !== 'wait';
    const chips = live ? filterChips(finder) : [], at = filters.scrollLeft;
    filters.replaceChildren(...chips);
    filters.hidden = !chips.length;
    filters.scrollLeft = at;
    return live && !!(s.filter.in != null || s.filter.who != null || s.filter.mine);
  }
  const loadPins = () => seen.then(() => (guest || gone ? null : book.load()));
  loadPins();
  const toggle = (i) => { if (!unpin(i)) pins.add(i.key); book.save(); draw(); };
  const archived = (i) => !guest && archive.has(i.key);
  const putAway = (i) => {   // archiving unpins; unarchiving leaves it where the sort puts it
    if (archive.toggle(i.key) && unpin(i)) book.save();
    draw();
  };
  const read = (i) => { markRow(i); Object.assign(marks, loadSeen()); draw(); };
  const options = (i, from, at) => menu.open(i.title, [...(freshOf(marks, i) ? [[t('Mark as read'), () => read(i)]] : []),
    ...(archived(i) ? [[t('Unarchive'), () => putAway(i)]]
      : [[pinOf(i) ? t('Unpin') : t('Pin'), () => toggle(i)], ...(i.start ? [] : [[t('Archive'), () => putAway(i)]])])], from, at);
  const view = (archivedOnly) => { viewing = archivedOnly; draw(); list.parentNode.scrollTop = 0; };
  // Place a pinned chat one step, past the pinned chat shown next to it; the others keep their places.
  function move(key, dir) {
    const nb = shown[shown.indexOf(key) + (dir === 'up' ? -1 : 1)];
    if (nb == null) return;
    const order = [...pins].filter((k) => k !== key);
    order.splice(order.indexOf(nb) + (dir === 'up' ? 0 : 1), 0, key);
    book.set(order);
    book.save();
    draw();
    const [here, other] = dir === 'up' ? ['up', 'down'] : ['down', 'up'];
    [movers.get(`${key} ${here}`), movers.get(`${key} ${other}`)].find((m) => m && !m.off)?.button.focus();
  }
  // The open chat's row: its own, or its conversation's when the chat is another door of it.
  const isOpen = (i) => selected != null && (i.chat === selected || i.key === (kept?.chats.find((c) => c.id === selected)?.conversation ?? selected));
  function markOpen() {
    for (const [el, i] of drawnRows) {
      const on = isOpen(i);
      el.classList.toggle('open', on);
      if (on) el.setAttribute('aria-current', 'true'); else el.removeAttribute?.('aria-current');
    }
  }
  const row = (i, { up = false, down = false } = {}) => {
    const key = pinOf(i), on = key != null;
    const main = chatRow(i, marks, { guest, tag: archived(i) && !!search.value.trim(), pinned: on && !archived(i), beings: speaking, node: nodeOf(i), open });
    drawnRows.push([main, i]);
    if (guest) return main;
    holding.hold(main, { open: (e) => options(i, main, e.clientX || e.clientY ? e : main) });
    if (i.at) main.addEventListener('click', (e) => { if (!e.defaultPrevented) markRow(i); });   // seen on every node that has it
    const moves = () => ['up', 'down'].map((dir) => {
      const off = !(dir === 'up' ? up : down);
      const button = h('button', { type: 'button', class: 'move', 'aria-label': dir === 'up' ? t('Move {title} up', { title: i.title }) : t('Move {title} down', { title: i.title }), title: dir === 'up' ? t('Move up') : t('Move down'), disabled: off, onclick: () => move(key, dir) }, icon(dir === 'up' ? 'arrow-up' : 'arrow-down'));
      movers.set(`${key} ${dir}`, { button, off });
      return button;
    });
    // The row's options are a hold; the button is for a keyboard or a screen reader, on screen only while focused.
    return h('div', { class: `item${on ? ' pinned' : ''}` }, main, ordering && on && !archived(i) ? moves() : null,
      ordering ? null : h('button', { type: 'button', class: 'opts', 'aria-label': t('Options for {title}', { title: i.title }), title: t('Options'), onclick: (e) => options(i, e.currentTarget) }, icon('ellipsis')));
  };
  // An own chat's node (ofNode); its name is told apart from the other nodes' beings.
  function nodeOf(i) {
    if (!i.own) return {};
    if (i.start) return ofNode(i.title, several ? i.start.at : null, ofNodes, !!nodeOfBeing(i.start) && down(i.start.at));
    const at = linkedNodes().find((n) => (i.at?.[0].node ? n.node === i.at[0].node : n.here));
    return ofNode(i.title, several ? at : null, ofNodes, i.at ? i.at[0].down : at?.up === false);
  }
  let several = false, ofNodes = [];   // more than one node linked; their beings
  // The pinned beings with no own chat yet, as rows (start: the being).
  function unmet() {
    const met = new Set(rows.flatMap(pinKeys));
    return ofNodes.map((b) => [beingKey(nodeOfBeing(b), b.handle), b])
      .filter(([k, b]) => pins.has(k) && !met.has(k) && (!nodeOfBeing(b) || window.egptNative?.openBeing))
      .map(([key, b]) => ({ key, title: nameOfBeing(b), surface: 'app', emoji: b.emoji || '•', chat: null, last_ts: 0, own: b.handle, sub: t('{being} · own chat', { being: b.handle }), start: b }));
  }
  const fold1 = (label) => { if (!folded.delete(label)) folded.add(label); keep(FOLDED_KEY, JSON.stringify([...folded])); draw(); };
  const byRecent = (a, b) => b.last_ts - a.last_ts;
  const ORDER = {
    recent: byRecent,
    name: (a, b) => fold(a.title).localeCompare(fold(b.title)) || byRecent(a, b),
    network: (a, b) => netLabel(a.surface).localeCompare(netLabel(b.surface)) || byRecent(a, b),
  };
  let drawn = '';   // what is on screen
  let speaking = [];   // the beings of every linked node, for the rows' last lines
  function draw() {
    const q = fold(search.value.trim());
    const linked = guest ? [] : linkedNodes();
    speaking = guest ? [] : [...beings, ...linked.flatMap((n) => n.beings)];
    several = linked.length > 1;
    ofNodes = beingsOfNodes(beings);
    if (last !== null) for (const n of awayNodes()) if (dataOf(n.node)) firstUseOf(marks, n.node, dataOf(n.node).items);
    rows = mergeRows(items, awayNodes().map((n) => ({ node: n.node, down: down(n), items: dataOf(n.node)?.items ?? [] })), hereDown())
      .filter((i) => guest || !i.own || i.last_ts || pinOf(i));   // an operator's: a being never talked to is in New chat, or pinned
    if (last !== null && !guest) rows.push(...unmet());
    const away = rows.filter((i) => archived(i));   // a search looks in them too, labelled
    if (viewing && !away.length) viewing = false;
    const hits = rows.filter((i) => (q ? fold(i.title).includes(q) : archived(i) === viewing)).sort(ORDER[sort]);
    const byPin = new Map(hits.map((i) => [pinOf(i), i]));
    const top = [...pins].flatMap((k) => byPin.get(k) ?? []), rest = hits.filter((i) => !pinOf(i));
    const head = (...kids) => h('div', { class: 'group' }, ...kids);
    let label = null;
    ordering &&= rows.filter(pinOf).length > 1;
    remember();
    const open = openShown && !document.hidden ? rows.find(isOpen) : null;   // the chat being read is seen
    if (open && freshOf(marks, open)) { markRow(open); Object.assign(marks, loadSeen()); }
    // A redraw that shows nothing else is none: the rows stay (a tap on one is not lost).
    const showing = JSON.stringify([search.value, sort, guest, viewing, ordering, silent, last === null, [...pins], [...folded], beings, savedCount(), linked, dayKey(Date.now()),
      rows.map((i) => [i, archived(i), freshOf(marks, i)]), finder.state]);
    if (showing === drawn) return;
    drawn = showing;
    movers.clear();
    drawnRows.length = 0;
    shown = top.map(pinOf);
    const nodes = [
      ...(viewing && !q ? [h('button', { type: 'button', class: 'row back', onclick: () => view(false) }, h('span', { class: 'grow' }, h('span', { class: 'title' }, icon('chevron-left'), ' ', t('Chats'))))] : []),
      ...(sort === 'network' && top.length ? [head(t('Pinned'))] : []), ...top.map((i, n) => row(i, { up: n > 0, down: n < top.length - 1 })),
      ...rest.flatMap((i) => {
        if (sort !== 'network') return [row(i)];
        const now = netLabel(i.surface), closed = folded.has(now) && !q;
        const heading = now !== label ? [head(h('button', { type: 'button', class: 'fold', 'aria-expanded': String(!closed), onclick: () => fold1(now) }, icon(closed ? 'chevron-right' : 'chevron-down'), netIcon(i.surface), now))] : [];
        label = now;
        return closed ? heading : [...heading, row(i)];
      })];
    if (!viewing && !q && away.length) {   // the end of the list
      nodes.push(h('button', { type: 'button', class: 'row archived', onclick: () => view(true) }, h('span', { class: 'grow' }, h('span', { class: 'title' }, t('Archived ({n})', { n: away.length }))),
        unreadMark(away.reduce((n, i) => n + freshOf(marks, i), 0))));
    }
    if (last === null) nodes.length = 0;   // no list yet: not "no chats"
    const messages = messageNodes(search.value.trim()), filtered = drawFilters(search.value.trim());
    if (!nodes.length && !messages.length) nodes.push(last === null ? h('p', { class: 'muted pad' }, silent ? t('Nothing saved on this phone yet. The node is not answering.') : t('Loading…')) : rows.length ? h('p', { class: 'muted pad' }, t('No chat matches.')) : h('div', { class: 'empty' }, h('p', {}, t('No chats yet.')), h('a', { class: 'btn primary', href: '#/new' }, t('Start one'))));
    list.replaceChildren(...(filtered ? [] : nodes), ...messages);   // filtered: only the messages
    markOpen();
  }
  function remember() {
    const { filter, facets } = finder.state;
    try {
      if (search.value) sessionStorage.setItem(SEARCH_KEY, JSON.stringify({ q: search.value, filter, facets }));
      else sessionStorage.removeItem(SEARCH_KEY);
    } catch { /* blocked: not kept */ }
  }
  try {
    const was = JSON.parse(sessionStorage.getItem(SEARCH_KEY));
    if (was?.q) { search.value = was.q; finder.ask(was.q, was); }
  } catch { /* blocked: none kept */ }
  search.addEventListener('input', () => { finder.ask(search.value); draw(); });
  const recount = () => { drawn = ''; draw(); };   // the phone's counter switch changed (the app says so): the marks look different
  window.addEventListener('egpt-count', recount);
  const nodesChanged = () => { if (last) { sayCounts(); draw(); } readNodes(); };   // the linked nodes or their beings changed (the app says so)
  window.addEventListener('egpt-beings', nodesChanged);

  let kept = null;   // the list as stored: { chats, convs, guest, beings, counts }
  function store() {
    if (!kept) return;
    Object.assign(counts, { saved: savedCount() });
    keep(CACHE_KEY, JSON.stringify({ ...kept, counts }));
  }
  async function load() {
    try {
      if (!known) await seen;   // else the list is asked with status, not after it
      for (const [path, what, of] of [['pending', 'pending', (q) => q.length], ['node/work', 'running', running]]) {   // the counts in ⋮
        seen.then(() => (guest ? null : api(path))).then((v) => { if (gone || !v) return; counts[what] = of(v); sayCounts(); store(); }).catch(() => {});
      }
      seen.then(() => readNodes());
      const [chats, all] = await Promise.all([api('chats'), guest ? null : api('conversations').catch((e) => seen.then(() => { if (guest) return null; throw e; }))]);
      await seen;   // the beings
      if (gone) return;
      const convs = guest ? null : all;
      const now = JSON.stringify([chats, convs, beings]);
      if (now === last) return;
      last = now;
      kept = { chats, convs, guest, beings };
      store();
      items = itemsOf(chats, convs);
      firstUse(marks, items);
      draw();
    } catch (e) {
      if (gone) return;
      showError(e);
      if (unanswered(e)) nothing();
    }
  }
  function nothing() { if (!gone && last === null) { silent = true; draw(); } }
  const waited = setTimeout(nothing, WAIT_MS);
  // The last list on this phone is drawn at once (else the one in the worker's copies); the node's replaces it when it answers.
  function show(c) {
    guest = !!c.guest;
    known = true;
    kept = { chats: c.chats, convs: c.convs, guest, beings: c.beings ?? [] };
    Object.assign(counts, c.counts);
    search.hidden = guest;
    sayCounts();
    beings = c.beings ?? [];
    last = JSON.stringify([c.chats, c.convs, beings]);
    items = itemsOf(c.chats, c.convs);
    draw();
    seen.then(() => readNodes());
  }
  const cached = stored(CACHE_KEY, (v) => { const c = JSON.parse(v); if (!Array.isArray(c?.chats)) throw new Error('chats cache: not a list'); return c; }, null);
  if (cached) show(cached);
  else Promise.all(['status', 'chats', 'conversations'].map(savedCopy)).then(([s, chats, convs]) => {
    if (!gone && last === null && Array.isArray(chats)) show({ chats, convs, guest: s?.you?.role === 'guest', beings: s?.beings });
  });

  // The node is back (offline.js): what came from the phone's copies is read again.
  const onBack = () => { seen = readStatus(); loadPins(); readSaved(); finder.again(); onShow(); };
  // Live: an event from the node (a message, a conversation's last line moving) reads the list again, debounced; so does
  // the page shown again and the network back. A stream the browser gave up on is opened again later.
  let es = null, soon = null, retry = null;
  const later = () => { clearTimeout(soon); soon = setTimeout(load, 300); };
  const onShow = () => { if (!document.hidden) { clearTimeout(soon); if (last) draw(); load(); readNodes(true); if (!es) connect(); } };
  // The app showing this page again (egpt-shown: its WebView was only hidden, so no visibilitychange): read again, and the
  // chat read on another node meanwhile is seen.
  const onShown = async () => {
    Object.assign(marks, loadSeen());
    onShow();
    await readNodes(true);
    const row = left && rows.find((i) => i.key === left);
    left = null;
    if (row && !gone) read(row);
  };
  const tick = reader && setInterval(() => { if (!document.hidden) readNodes(true); }, NODES_MS);
  function connect() {
    clearTimeout(retry);
    if (typeof EventSource === 'undefined') return;
    es?.close();
    es = new EventSource(`${BASE}events${guest ? '' : '?chats=1'}`);
    es.onmessage = later;
    es.onopen = later;   // after a drop, what was missed
    es.onerror = () => {
      if (es?.readyState !== EventSource.CLOSED) return;
      es = null;
      if (!gone) retry = setTimeout(connect, 5000);
    };
  }
  seen.then(() => { if (!gone) connect(); });
  document.addEventListener('visibilitychange', onShow);
  window.addEventListener('online', onShow);
  window.addEventListener('egpt-back', onBack);
  window.addEventListener('egpt-shown', onShown);
  load();
  const stop = () => { clearTimeout(soon); clearTimeout(retry); es?.close(); es = null; document.removeEventListener('visibilitychange', onShow); window.removeEventListener('online', onShow); window.removeEventListener('egpt-back', onBack); window.removeEventListener('egpt-shown', onShown); clearInterval(tick); reader?.dispose(); };
  // Android's Back (app.js): a menu closes, the archived chats and the reorder mode are left; else the app's.
  const back = () => {
    const open = [menu, top].find((m) => !m.el.hidden);
    if (open) open.close();
    else if (viewing) view(false);
    else if (ordering) { ordering = false; draw(); }
    else return false;
    return true;
  };
  // The chat the right pane is about (null: none); read: its messages are shown. A chat not listed yet: the list is read.
  function select(id, read) {
    selected = id;
    openShown = read;
    Object.assign(marks, loadSeen());
    if (last) draw();
    markOpen();
    if (id && kept && !kept.chats.some((c) => c.id === id)) later();
  }
  return { el, back, select, dispose() { gone = true; clearTimeout(waited); stop(); book.dispose(); finder.stop(); holding.stop(); menu.close(); top.close(); window.removeEventListener('egpt-count', recount); window.removeEventListener('egpt-beings', nodesChanged); } };
}

const PEOPLE_PAUSE_MS = 400, FOUND_MAX = 8, RECENT_MAX = 10;
// The person searches that led to opening someone, newest first; with no storage, none.
const searches = () => { try { const a = JSON.parse(localStorage.getItem(FOUND_KEY)); return Array.isArray(a) ? a : []; } catch { return []; } };
const keepSearches = (a) => { try { localStorage.setItem(FOUND_KEY, JSON.stringify(a.slice(0, FOUND_MAX))); } catch { /* not kept */ } };
export function newChatView(handle) {
  const body = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const title = h('span', {}, t('New chat'));
  const seek = h('div', { class: 'people', hidden: true });
  const el = h('section', { class: 'view' }, header(title, { back: handle ? '#/new' : '#/' }), h('div', { class: 'scroll' }, seek, body));
  let gone = false, busy = false;

  async function open(req) {
    if (busy) return;
    busy = true;
    el.classList.add('busy');
    try {
      const c = await api('chats', { method: 'POST', body: req });
      if (!gone) location.replace(chatHref(c.id));
      return true;
    } catch (e) { showError(e); }
    finally { busy = false; el.classList.remove('busy'); }
  }

  // A person to talk to (GET /app/people; only a node whose status says people), searched after a pause in typing. Kept
  // outside `body`, so a reload of the list takes neither the focus nor a row under a finger. With the box empty: the
  // previous searches, and `body` with its recent chats; with a search in it: the chats of that title, then the people.
  const who = handle ? null : h('input', { type: 'search', class: 'search', placeholder: t('Name, number or @username'), 'aria-label': t('Search a person: name, number or @username') });
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': t('Previous searches'), hidden: true });
  const mine = h('div', {}), found = h('div', {}), recent = h('div', {});
  if (who) seek.append(who, chips, mine, found);
  const marks = who && loadSeen(), archive = who && archiveStore();
  let typed = null, asked = 0, items = [], guest = false;   // items: the chats with people and groups, newest first
  let matched = new Set();   // the conversations among "your chats that match": not listed again among the node's
  const said = (s) => h('p', { class: 'muted pad' }, s), head = (s) => h('div', { class: 'group' }, s);
  const remember = () => { const q = who.value.trim(); keepSearches([q, ...searches().filter((s) => fold(s) !== fold(q))]); };
  const person = (p) => h('button', { type: 'button', class: 'row', onclick: async () => { if (await open({ contact: p.contact })) remember(); } },
    face({ of: p.of, pic: p.pic, group: p.kind === 'group' }),
    h('span', { class: 'grow' }, h('span', { class: 'name' }, netIcon(p.network), h('span', { class: 'title' }, p.name)), h('span', { class: 'sub' }, p.kind === 'group' ? t('group') : p.phone ?? p.username ?? netLabel(p.network))));
  const chat = (i, then) => chatRow(i, marks, { tag: archive.has(i.key), open: async () => { if (await open({ conversation: i.conversation })) then?.(); } });
  function under() {
    const q = who.value.trim(), searching = [...q].length >= 2, past = searches();
    body.hidden = searching;
    chips.hidden = searching || !past.length;
    chips.replaceChildren(...(chips.hidden ? [] : [...past.map((s) => h('button', { type: 'button', class: 'chip', onclick: () => { who.value = s; look(0); } }, s)),
      h('button', { type: 'button', class: 'chip clear', onclick: () => { keepSearches([]); under(); } }, t('Clear'))]));
    const hits = searching ? items.filter((i) => fold(i.title).includes(fold(q))) : [];
    matched = new Set(hits.map((i) => i.key));
    mine.replaceChildren(...(hits.length ? [head(t('Chats'))] : []), ...hits.map((i) => {
      const row = chat(i, remember);
      if (i.chat) row.addEventListener('click', remember);
      return row;
    }));
  }
  async function ask(q, n) {
    try {
      const r = await api(`people?q=${encodeURIComponent(q)}`);
      if (gone || n !== asked) return;
      const silent = r.unanswered.map(netLabel).join(', ');
      const more = r.people.filter((p) => !matched.has(p.conversation));
      found.replaceChildren(...(more.length ? [head(t('People and groups')), ...more.map(person)] : r.people.length ? [] : [said(t('No one matches.'))]), ...(silent ? [said(t('No answer from {networks}.', { networks: silent }))] : []));
    } catch (e) { if (!gone && n === asked) found.replaceChildren(said(t('Search failed: {error}', { error: e.message }))); }
  }
  // What is in the box, searched after `pause` ms.
  function look(pause) {
    clearTimeout(typed);
    const q = who.value.trim(), n = ++asked;
    under();
    if ([...q].length < 2) return found.replaceChildren();
    if (pause) typed = setTimeout(() => ask(q, n), pause); else ask(q, n);
  }
  who?.addEventListener('input', () => look(PEOPLE_PAUSE_MS));

  // The picker: the beings, the recent chats, the app's DM contacts. The same again is not redrawn.
  let picked = '', live = false, persons = [];
  const book = handle ? null : pinBook(() => { if (picked) pick(persons); });
  // The key a being's own chat is pinned by in the list, from the lists as last kept there.
  function ownKey(node, being) {
    const c = stored(node ? NODE_KEY + node : CACHE_KEY, (v) => JSON.parse(v), null)?.chats?.find((x) => !x.conversation && x.kind !== 'dm' && x.being === being);
    return c && (node ? `${node} ${c.id}` : c.id);
  }
  function pinButton(b) {
    const keys = [beingKey(nodeOfBeing(b), b.handle), ownKey(nodeOfBeing(b), b.handle)].filter(Boolean), on = keys.some((k) => book.keys.has(k)), label = on ? t('Unpin') : t('Pin');
    const toggle = () => { if (on) keys.forEach((k) => book.keys.delete(k)); else book.keys.add(keys[0]); book.save(); pick(persons); };
    return h('button', { type: 'button', class: on ? 'pin on' : 'pin', 'aria-label': `${label}: ${nameOfBeing(b)}`, title: label, 'aria-pressed': String(on), onclick: toggle }, icon('pin'));
  }
  function pick(people) {
    persons = people;
    const linked = guest ? [] : linkedNodes();
    const now = JSON.stringify([beings, people, guest, linked, [...book.keys]]);
    if (now === picked) return;
    picked = now;
    const all = guest ? beings.map((b) => ({ ...b, at: null })) : beingsOfNodes(beings).filter((b) => !b.at || b.at.here || window.egptNative?.openBeing);
    const being = (b) => {
      const { where, down, title } = ofNode(nameOfBeing(b), b.at, all);
      const inside = [h('span', { class: 'avatar' }, b.emoji || '•'), h('span', { class: 'grow' },
        h('span', { class: 'name' }, h('span', { class: 'title' }, nameOfBeing(b)), where ? h('span', { class: 'where' }, where) : null), h('span', { class: 'sub' }, b.handle))];
      const attrs = { class: `row${down ? ' down' : ''}`, title };
      if (b.at && !b.at.here) return h('button', { type: 'button', ...attrs, onclick: () => window.egptNative.openBeing(b.at.node, b.handle) }, ...inside);
      return guest
        ? h('button', { type: 'button', ...attrs, onclick: () => open({ being: b.handle }) }, ...inside)
        : h('a', { ...attrs, href: `#/new/${encodeURIComponent(b.handle)}` }, ...inside);
    };
    body.replaceChildren(said(t('Who do you want to talk to?')),
      ...all.map((b) => (guest ? being(b) : h('div', { class: 'item' }, being(b), pinButton(b)))),
      recent,
      ...people.map((p) => h('button', { type: 'button', class: 'row', onclick: () => open({ person: p.id }) },
        h('span', { class: 'avatar' }, icon('user')),
        h('span', { class: 'grow' }, h('span', { class: 'title' }, p.name), h('span', { class: 'sub' }, t('{id} · direct message', { id: p.id }))))));
    if (!all.length && !people.length) body.append(said(t('No one to talk to on this node.')));
  }
  // Before the node answers: the chats and beings this phone already has (the Chats list's copy, else the worker's).
  function fromCopy(c) {
    if (!live) guest = !!c.guest;
    if (guest) return;
    items = itemsOf(c.chats, c.convs).filter((i) => !i.own).sort((a, b) => b.last_ts - a.last_ts);
    const last = items.filter((i) => !archive.has(i.key)).slice(0, RECENT_MAX);
    recent.replaceChildren(...(last.length ? [head(t('Recent chats')), ...last.map((i) => chat(i))] : []));
    if (!live && c.beings?.length) { beings = c.beings; pick([]); }
    under();
  }

  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search conversations'), 'aria-label': t('Search conversations') });
  const list = h('div', {});
  let beings = [], doors = null, b = null;
  function draw() {
    const q = fold(search.value.trim());
    const hits = doors.filter((d) => !q || fold(d.title).includes(q) || fold(d.surface).includes(q));
    list.replaceChildren(...hits.map((d) => h('button', { type: 'button', class: 'row', onclick: () => open({ being: handle, conversation: d.conversation }) },
      face(faceOf(d, d.conversation)),
      h('span', { class: 'grow' }, h('span', { class: 'name' }, netIcon(d.surface), h('span', { class: 'title' }, d.title)), h('span', { class: 'sub' }, d.surface)))));
    if (!hits.length) list.append(h('p', { class: 'muted pad' }, doors.length ? t('No conversation matches.') : t('{name} is in no other conversation here.', { name: b.name || b.handle })));
  }
  search.addEventListener('input', draw);

  async function load() {
    try {
      const [status, contacts] = await Promise.all([api('status'), handle ? [] : api('contacts')]);
      if (gone) return;
      beings = status.beings ?? [];
      const you = status.you;
      if (!handle) {
        live = true;
        guest = you?.role === 'guest';
        seek.hidden = !status.people || guest;
        if (guest) { items = []; recent.replaceChildren(); under(); }
        pick(contacts.filter((c) => c.kind === 'person'));
        if (!guest) book.load();
        return;
      }
      b = beings.find((x) => x.handle === handle) ?? { handle, name: handle, emoji: '' };
      title.textContent = t('New chat · {name}', { name: b.name || b.handle });
      const read = await api(`conversations?being=${encodeURIComponent(handle)}`);
      if (gone) return;
      const first = !doors;
      doors = read;
      if (first) body.replaceChildren(
        h('button', { type: 'button', class: 'row own', onclick: () => open({ being: handle }) },
          h('span', { class: 'avatar' }, b.emoji || '•'),
          h('span', { class: 'grow' }, h('span', { class: 'title' }, t('Own chat')), h('span', { class: 'sub' }, t('just you and {name}', { name: b.name || b.handle })))),
        h('div', { class: 'section' }, h('span', {}, t('Or a door into a conversation')), search),
        list);
      draw();
    } catch (e) { if (!gone) { showError(e); if (!doors && !picked) body.replaceChildren(h('p', { class: 'muted pad' }, e.message), recent); } }
  }
  if (who) {
    body.append(recent);
    const cached = stored(CACHE_KEY, (v) => { const c = JSON.parse(v); if (!Array.isArray(c?.chats)) throw new Error('chats cache: not a list'); return c; }, null);
    if (cached) fromCopy(cached); else under();
    // The worker's copy of status says whether there is a search box, so it does not push the rows down later.
    Promise.all(['status', ...(cached ? [] : ['chats', 'conversations'])].map(savedCopy)).then(([s, chats, convs]) => {
      if (gone) return;
      if (!live && s?.people && s.you?.role !== 'guest') seek.hidden = false;
      if (Array.isArray(chats)) fromCopy({ chats, convs, guest: s?.you?.role === 'guest', beings: s?.beings });
    });
  }
  load();
  window.addEventListener('egpt-back', load);
  if (who) window.addEventListener('egpt-beings', load);   // the linked nodes or their beings changed (the app says so)
  return { el, dispose() { gone = true; clearTimeout(typed); book?.dispose(); window.removeEventListener('egpt-back', load); window.removeEventListener('egpt-beings', load); } };
}
