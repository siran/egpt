// find.js — searching the messages of the conversations (GET /app/search, app-search.mjs) from the Chats list, and the way from
// a result to its chat. searcher(): one search at a time, started after a pause in typing and from MIN_CHARS characters; a new
// one, stop() or leaving ends the last. An older node (no route: 404) or a guest (403) turns it off: the box filters titles alone.
// A tap on a result keeps it for the chat (keepGoto); the chat shows the message in its list when it holds it (takeGoto), else
// the result in full in a card over the list (foundCard).
import { api } from './api.js';
import { h, dayLabel, hhmm } from './dom.js';
import { netIcon } from './net.js';
import { t } from './i18n.js';

export const MIN_CHARS = 3, PAUSE_MS = 400, PAGE = 20;
const EXCERPT = 140, LEAD = 40;
const GOTO = 'egpt-goto:';

export function searcher({ onChange, enabled = () => true }) {
  const s = { q: '', status: 'idle', results: [], more: false, partial: false, scanned: 0, total: 0, error: null, off: false };
  let timer = null, ctl = null, limit = PAGE;
  const end = () => { clearTimeout(timer); timer = null; ctl?.abort(); ctl = null; };
  async function run() {
    timer = null;
    ctl = new AbortController();
    const mine = ctl;
    s.status = 'busy';
    onChange();
    try {
      const r = await api(`search?q=${encodeURIComponent(s.q)}&limit=${limit}`, { signal: mine.signal });
      if (mine.signal.aborted || r?.cancelled) return;
      Object.assign(s, { status: 'done', error: null, results: r.results, more: r.more, partial: r.partial, scanned: r.scanned, total: r.total });
    } catch (e) {
      if (mine.signal.aborted) return;
      if (e.status === 404 || e.status === 403) Object.assign(s, { off: true, status: 'idle', results: [] });
      else if (e.status === 400) Object.assign(s, { status: 'idle', results: [] });
      else Object.assign(s, { status: 'error', error: e.message });
    }
    if (ctl === mine) ctl = null;
    onChange();
  }
  return {
    state: s,
    // The box changed: the query now. Results of an older one stay until the new answer, but are not shown for it (s.q).
    ask(q) {
      end();
      const t = q.trim();
      limit = PAGE;
      if (s.off || !enabled() || t.length < MIN_CHARS) { Object.assign(s, { q: '', status: 'idle', results: [], more: false, partial: false, error: null }); return; }
      s.q = t;
      s.status = 'wait';
      timer = setTimeout(run, PAUSE_MS);
    },
    more() { if (s.q && s.more && s.status !== 'busy') { limit += PAGE; end(); run(); } },
    stop: end,
  };
}

// The text from where its first mark is, MARKED: nodes (strings and <mark>); a gap is shown by …
export function excerpt(text, marks, max = EXCERPT) {
  const flat = text.replace(/\s/g, ' ');   // one for one: the marks stay where they are
  const from = Math.max(0, (marks[0]?.[0] ?? 0) - LEAD), to = Math.min(flat.length, from + max);
  const out = from > 0 ? ['…'] : [];
  let pos = from;
  for (const [s, e] of marks) {
    if (e <= from || s >= to) continue;
    const a = Math.max(s, from), b = Math.min(e, to);
    out.push(flat.slice(pos, a), h('mark', {}, flat.slice(a, b)));
    pos = b;
  }
  out.push(flat.slice(pos, to));
  if (to < flat.length) out.push('…');
  return out;
}

const whenOf = (hit) => `${dayLabel(hit.ts)} ${hhmm(hit.ts)}`;
const whoOf = (hit) => (hit.mine ? t('You') : hit.who);

// A result as a row: its chat's name and network (and "archived", when it is), who and when, the excerpt.
export const hitRow = (hit, open, archived = false) => h('button', { type: 'button', class: 'row hit', onclick: () => open(hit) },
  h('span', { class: 'grow' },
    h('span', { class: 'name' }, netIcon(hit.surface), h('span', { class: 'title' }, hit.title), archived ? h('span', { class: 'archtag' }, t('archived')) : null),
    h('span', { class: 'sub' }, `${whoOf(hit)} · ${whenOf(hit)}`),
    h('span', { class: 'excerpt' }, excerpt(hit.text, hit.marks))));

// A result's chat (its door made, POST /app/chats {conversation}, when it has none) with the result kept for it: the chat's id.
export async function openAt(hit) {
  const id = hit.chat ?? (await api('chats', { method: 'POST', body: { conversation: hit.conversation } })).id;
  keepGoto(id, hit);
  return id;
}
export function keepGoto(chatId, hit) {
  try { sessionStorage.setItem(GOTO + chatId, JSON.stringify({ wid: hit.wid ?? null, ts: hit.ts, who: hit.who, mine: !!hit.mine, text: hit.text, marks: hit.marks, trunc: !!hit.trunc })); } catch { /* nothing kept: the chat opens at its end */ }
}
export function takeGoto(chatId) {
  try {
    const v = sessionStorage.getItem(GOTO + chatId);
    sessionStorage.removeItem(GOTO + chatId);
    return v == null ? null : JSON.parse(v);
  } catch { return null; }
}

// The message of the chat's list that is that result, or null: by its id in the chat; with none (a being's line), the same text
// on the same side, the nearest in time, a day at most (the chat dates it when it began, the transcript when it ended).
export function findHit(messages, g) {
  if (g.wid) return messages.find((m) => m.wid === g.wid) ?? null;
  const same = (m) => (m.from === 'operator') === !!g.mine && (g.trunc ? String(m.text).includes(g.text.trim().slice(0, 50)) : String(m.text).trim() === g.text.trim());
  const off = (m) => Math.abs(m.ts - g.ts);
  return messages.filter((m) => same(m) && off(m) <= 86_400_000).sort((a, b) => off(a) - off(b))[0] ?? null;
}

// The result in full, for a message older than the chat's list.
export function foundCard(g, onClose) {
  const flat = g.text, out = [];
  let pos = 0;
  for (const [s, e] of g.marks) out.push(flat.slice(pos, s), h('mark', {}, flat.slice(s, e))), pos = e;
  out.push(flat.slice(pos));
  return h('div', { class: 'found' },
    h('div', { class: 'sub' }, t('Older than this chat shows · {who} · {when}', { who: whoOf(g), when: whenOf(g) })),
    h('p', {}, g.trunc ? '… ' : '', out, g.trunc ? ' …' : ''),
    h('button', { type: 'button', class: 'link', onclick: onClose }, t('Close')));
}
