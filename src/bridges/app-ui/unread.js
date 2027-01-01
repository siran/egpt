// unread.js — what is new in a chat since it was opened on this phone. The node gives each chat `in`, times to the
// minute, so the phone keeps [last time seen, how many lines had it]. The app's counter switch wins over egpt-chats-count.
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

export function unreadMark(n) {
  if (!n) return null;
  const count = countOn(), said = n > 9 ? '9+' : String(n);
  return h('span', { class: count ? 'unread n' : 'unread', role: 'img', 'aria-label': count ? t('{n} new', { n: said }) : t('New') }, count ? said : null);
}

const last = (ins) => { const t = ins.at(-1); return [t, ins.filter((x) => x === t).length]; };

// Includes extra lines at the last seen time.
export function freshCount(state, key, ins) {
  const [t, k] = state.seen[key] ?? [0, 0], list = ins ?? [];
  return list.filter((x) => x > t).length + Math.max(0, list.filter((x) => x === t).length - k);
}

// Everything counts as seen on the list's first use.
export function firstUse(state, rows) {
  if (state.init) return;
  for (const r of rows) if (r.in?.length && !state.seen[r.key]) state.seen[r.key] = last(r.in);
  state.init = true;
  write(state);
}

// Another node's first answer: each chat (mark "<node> <key>") starts as this node's mark of it, else as it stands.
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

// A row of several nodes: the lowest count among those up that heard any.
export function freshOf(state, i) {
  if (!i.at) return freshCount(state, i.key, i.in);
  const up = i.at.filter((a) => !a.down), heard = (up.length ? up : i.at).filter((a) => a.in?.length);
  return heard.length ? Math.min(...heard.map((a) => freshCount(state, a.seen, a.in))) : 0;
}
export function markRow(i) {
  if (!i.at) return markSeen(i.key, i.in);
  for (const a of i.at) markSeen(a.seen, a.in);
}

// The desktop app is told; an app without it says nothing.
export function tellAllRead() {
  try { window.egptNative?.allRead?.(); } catch { /* an older app */ }
}

// Seen up to the newest line from others; only markAll's undo takes it back.
function advance(seen, key, ins) {
  if (!ins?.length) return false;
  const [t, k] = last(ins), [was, count] = seen[key] ?? [0, 0];
  if (t < was || (t === was && k <= count)) return false;
  seen[key] = [t, k];
  return true;
}
export function markSeen(key, ins) {
  const state = loadSeen();
  if (advance(state.seen, key, ins)) write(state);
}

// The unread rows of these as read, written once: { count, undo() }. Undo leaves a chat marked again since.
export function markAll(rows) {
  const state = loadSeen(), unread = rows.filter((i) => freshOf(state, i)), made = [];
  for (const i of unread) {
    for (const a of i.at ?? [{ seen: i.key, in: i.in }]) {
      const was = state.seen[a.seen];
      if (advance(state.seen, a.seen, a.in)) made.push([a.seen, was, state.seen[a.seen]]);
    }
  }
  write(state);
  return {
    count: unread.length,
    undo() {
      const now = loadSeen();
      for (const [key, was, set] of made) {
        if (String(now.seen[key]) !== String(set)) continue;
        if (was) now.seen[key] = was; else delete now.seen[key];
      }
      write(now);
    },
  };
}
