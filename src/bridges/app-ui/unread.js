// unread.js — what is new in a chat since it was opened on this phone. The node gives each chat `in`, times to the
// minute, so the phone keeps [last time seen, how many lines had it]. The app's counter switch wins over egpt-chats-count.
// The operator's devices share the marks through /app/seen.
import { h, showError } from './dom.js';
import { t } from './i18n.js';
import { api } from './api.js';
import { unanswered } from './offline.js';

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
    const key = `${node} ${r.key}`, mark = state.seen[key] ?? state.seen[r.key] ?? (r.in?.length ? last(r.in) : null);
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

// Only forward; markAll's undo alone takes a mark back.
function forward(seen, key, [t, k]) {
  const [was, count] = seen[key] ?? [0, 0];
  if (t < was || (t === was && k <= count)) return false;
  seen[key] = [t, k];
  return true;
}
// Seen up to the newest line from others.
const advance = (seen, key, ins) => !!ins?.length && forward(seen, key, last(ins));
export function markSeen(key, ins) {
  const state = loadSeen();
  if (!advance(state.seen, key, ins)) return;
  write(state);
  queue({ [key]: state.seen[key] });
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
  queue(Object.fromEntries(made.map(([key, , set]) => [key, set])));
  return {
    count: unread.length,
    undo() {
      const now = loadSeen(), taken = [];
      for (const [key, was, set] of made) {
        if (String(now.seen[key]) !== String(set)) continue;
        if (was) now.seen[key] = was; else delete now.seen[key];
        taken.push([key, was, set]);
      }
      write(now);
      queue({}, taken);
    },
  };
}

// Shared marks. unsent: { seen, undo } still to send; none until the first exchange, which brings up every mark here.
const UNSENT_KEY = 'egpt-chats-unsent', SEND_MS = 1000, RETRY_MS = 30_000;
let off = false, known = false, timer = null, running = null, again = false;   // off: a guest's, or an older node
const heard = new Set();
export const onMarks = (fn) => { heard.add(fn); return () => heard.delete(fn); };

function unsent() { try { return JSON.parse(read(UNSENT_KEY)); } catch (e) { showError(e); return null; } }
function keepUnsent(u) {
  try { if (u) localStorage.setItem(UNSENT_KEY, JSON.stringify(u)); else localStorage.removeItem(UNSENT_KEY); } catch (e) { showError(e); }
}
const some = (u) => Object.keys(u.seen).length > 0 || Object.keys(u.undo).length > 0;

function queue(marks, taken = []) {
  if (off || (!taken.length && !Object.keys(marks).length)) return;
  const u = unsent();
  if (u) {
    Object.assign(u.seen, marks);
    for (const [key, was, set] of taken) {
      u.undo[key] = set;
      if (was) u.seen[key] = was; else delete u.seen[key];
    }
    keepUnsent(u);
  }
  soon();
}
// One request a second at most, however many marks moved.
function soon(ms = SEND_MS) {
  if (!off) timer ??= setTimeout(() => { timer = null; syncMarks().catch(showError); }, ms);
}
// 'ok', 'away' (no answer) or 'none' (not shared here).
export function syncMarks() {
  if (off) return Promise.resolve('none');
  if (running) { again = true; return running; }
  clearTimeout(timer);
  timer = null;
  running = exchange().finally(() => {
    running = null;
    if (again) { again = false; soon(); }
  });
  return running;
}
const notShared = () => { off = true; keepUnsent(null); return 'none'; };
async function exchange() {
  if (!unsent()) keepUnsent({ seen: loadSeen().seen, undo: {} });
  let node, sent = { seen: {}, undo: {} };
  try {
    if (!known) { node = await api('seen'); known = true; }
    const u = unsent();
    if (u && some(u)) node = await api('seen', { method: 'POST', body: (sent = u) });
    node ??= await api('seen');
  } catch (e) {
    if (e.status === 403 || e.status === 404) return notShared();
    if (unanswered(e) || e.status === 401) soon(RETRY_MS);
    else showError(e);
    return 'away';
  }
  if (!node?.seen) return notShared();
  adopt(node.seen, sent);
  return 'ok';
}
// The node's mark stands, but for one still to be sent.
function adopt(node, sent) {
  const state = loadSeen(), u = unsent() ?? { seen: {}, undo: {} };
  for (const what of ['seen', 'undo']) {
    for (const [key, mark] of Object.entries(sent[what])) if (String(u[what][key]) === String(mark)) delete u[what][key];
  }
  keepUnsent(u);
  let changed = false;
  for (const [key, mark] of Object.entries(node)) {
    if (u.undo[key]) continue;
    if (u.seen[key]) changed = forward(state.seen, key, mark) || changed;
    else if (String(state.seen[key]) !== String(mark)) { state.seen[key] = mark; changed = true; }
  }
  // A new device: the node's marks, not "everything seen".
  if (!state.init && Object.keys(node).some((key) => !(key in sent.seen))) state.init = changed = true;
  if (some(u)) soon();
  if (!changed) return;
  write(state);
  for (const fn of heard) fn();
}
// An /app/events item: true if it was about the marks.
export function hearMarks(ev) {
  const marks = ev?.seen_changed?.marks;
  if (!marks) return false;
  const { seen } = loadSeen();
  if (Object.entries(marks).some(([key, mark]) => String(seen[key]) !== String(mark))) syncMarks().catch(showError);
  return true;
}
// A node that is back may be a newer one.
globalThis.window?.addEventListener?.('egpt-back', () => { off = false; syncMarks().catch(showError); });
