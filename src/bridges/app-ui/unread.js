// unread.js — what is new in a chat since it was last opened on this phone. The node says, for each chat, `in`: the times of
// its newest lines from others (people, beings); a transcript's time is its minute. This phone keeps, per chat (the list's key:
// a conversation, else the chat's id), the last it saw: [time, how many lines had that time]. Kept in localStorage as
// egpt-chats-seen {init, seen}; init: the list has had its first use, when everything counts as seen. egpt-chats-count: off
// shows a dot, else the number; read here alone, after the app's own switch (egptNative.chatsCount: 'on' | 'off', the phone's
// Settings; '' or none: not set there).
import { h, showError } from './dom.js';
import { t } from './i18n.js';

const SEEN_KEY = 'egpt-chats-seen', COUNT_KEY = 'egpt-chats-count';

function read(key) { try { return localStorage.getItem(key); } catch (e) { showError(e); return null; } }
function write(state) { try { localStorage.setItem(SEEN_KEY, JSON.stringify(state)); } catch (e) { showError(e); } }

function fromApp() {
  try { const v = window.egptNative?.chatsCount?.(); return v === 'on' || v === 'off' ? v : null; } catch { return null; }
}
export const countOn = () => (fromApp() ?? read(COUNT_KEY)) !== 'off';

export function loadSeen() {
  const raw = read(SEEN_KEY);
  if (raw == null) return { init: false, seen: {} };
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s.seen !== 'object') throw new Error('seen chats: not a record');
    return { init: s.init === true, seen: s.seen, ...(s.nodes ? { nodes: s.nodes } : {}) };
  } catch (e) { showError(e); return { init: false, seen: {} }; }
}

// The discreet mark of n new lines: a dot, or the number (9+) while the counter is on; none for 0.
export function unreadMark(n) {
  if (!n) return null;
  const count = countOn(), said = n > 9 ? '9+' : String(n);
  return h('span', { class: count ? 'unread n' : 'unread', role: 'img', 'aria-label': count ? t('{n} new', { n: said }) : t('New') }, count ? said : null);
}

const last = (ins) => { const t = ins.at(-1); return [t, ins.filter((x) => x === t).length]; };

// How many of `ins` came after what was seen: later times, and the lines of the last time beyond the count seen then.
export function freshCount(state, key, ins) {
  const [t, k] = state.seen[key] ?? [0, 0], list = ins ?? [];
  return list.filter((x) => x > t).length + Math.max(0, list.filter((x) => x === t).length - k);
}

// The list's first use: each chat with lines is seen as it stands. rows: [{key, in}].
export function firstUse(state, rows) {
  if (state.init) return;
  for (const r of rows) if (r.in?.length && !state.seen[r.key]) state.seen[r.key] = last(r.in);
  state.init = true;
  write(state);
}

// Another node's first answer: each of its chats (seen mark "<node> <key>") starts as this node's mark of it, else as it
// stands. rows: its [{ key, in }].
export function firstUseOf(state, node, rows) {
  Object.assign(state, loadSeen());
  if (state.nodes?.[node]) return;
  for (const r of rows) {
    const key = `${node} ${r.key}`, mark = state.seen[r.key] ?? (r.in?.length ? last(r.in) : null);
    if (mark) state.seen[key] = mark;
  }
  state.nodes = { ...state.nodes, [node]: true };
  write(state);
}

// How many lines of a row are new. A row of several nodes (at: nodes.js): the lowest count among those up that heard any.
export function freshOf(state, i) {
  if (!i.at) return freshCount(state, i.key, i.in);
  const up = i.at.filter((a) => !a.down), heard = (up.length ? up : i.at).filter((a) => a.in?.length);
  return heard.length ? Math.min(...heard.map((a) => freshCount(state, a.seen, a.in))) : 0;
}
// A row seen: on every node that has it.
export function markRow(i) {
  if (!i.at) return markSeen(i.key, i.in);
  for (const a of i.at) markSeen(a.seen, a.in);
}

// A chat opened (or shown, with a line come): seen up to its newest line from others. Never taken back.
export function markSeen(key, ins) {
  if (!ins?.length) return;
  const state = loadSeen(), [t, k] = last(ins), [was, count] = state.seen[key] ?? [0, 0];
  if (t < was || (t === was && k <= count)) return;
  state.seen[key] = [t, k];
  write(state);
}
