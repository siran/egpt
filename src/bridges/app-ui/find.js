// find.js — searching the messages of the conversations (GET /app/search, app-search.mjs) from the Chats list, and the way from
// a result to its chat. searcher(): one search at a time, started after a pause in typing and from MIN_CHARS characters; a new
// one, stop() or leaving ends the last. An older node (no route: 404) or a guest (403) turns it off: the box filters titles alone.
// The chips over the results (filterChips) narrow the search itself to one chat and/or one speaker, at once.
// With no answer from the node (or none yet) it searches the messages the phone has (s.local), until the node's arrive.
// A tap on a result keeps it for the chat (keepGoto); the chat shows the message in its list when it holds it (takeGoto), else
// the result in full in a card over the list (foundCard).
import { api } from './api.js';
import { h, dayLabel, hhmm } from './dom.js';
import { netIcon } from './net.js';
import { t } from './i18n.js';
import { isOffline, unanswered, savedCopy, savedMessages, WAIT_MS } from './offline.js';
import { MIN_CHARS, fold, parseQuery, marksOf } from './match.js';

export { MIN_CHARS };
export const PAUSE_MS = 400, PAGE = 20;
const FACETS_MAX = 12;
const EXCERPT = 140, LEAD = 40;
const GOTO = 'egpt-goto:';
const ALL = { in: null, who: null, mine: false };

// The node's search (app-search.mjs), over the worker's copies of the chats' messages.
async function searchSaved(q, limit, filter) {
  const terms = parseQuery(q) ?? [];
  const [copies, chats, convs] = await Promise.all([savedMessages(), savedCopy('chats'), savedCopy('conversations')]);
  const hits = new Map();   // a line kept by two doors of a conversation: once
  for (const { chatId, messages } of terms.length ? copies : []) {
    const chat = chats?.find((c) => c.id === chatId);
    const conversation = chat?.conversation ?? chatId;
    if (filter.in != null && filter.in !== conversation) continue;
    const title = convs?.find((c) => c.conversation === conversation)?.title ?? chat?.title ?? chatId;
    for (const m of messages.filter((x) => !x.working)) {
      const text = String(m.text ?? ''), mine = m.from === 'operator', who = String(m.name ?? m.from);
      if (m.kind === 'work' || (filter.mine && !mine) || (filter.who != null && (mine || who !== filter.who))) continue;
      const folded = fold(text);
      if (!terms.every((x) => folded.includes(x))) continue;
      hits.set(`${conversation}\n${m.wid ?? `${m.ts}\n${text}`}`, { conversation, chat: chatId, title, surface: chat?.surface ?? 'app', who, ...(mine ? { mine } : {}), ts: m.ts, ...(m.wid ? { wid: m.wid } : {}), text, marks: marksOf(text, terms) });
    }
  }
  const all = [...hits.values()].sort((a, b) => b.ts - a.ts);
  const newest = (key, facet) => [...new Map(all.map((x) => [key(x), facet(x)])).values()].slice(0, FACETS_MAX);
  return { results: all.slice(0, limit), more: all.length > limit, partial: false, scanned: copies.length, total: copies.length,
    facets: { chats: newest((x) => x.conversation, (x) => ({ conversation: x.conversation, title: x.title, surface: x.surface })), people: newest((x) => (x.mine ? null : x.who), (x) => ({ who: x.who, ...(x.mine ? { mine: true } : {}) })) } };
}

// away: the other nodes, asked too: { nodes: () => [{ node, name }], read(node, path) (nodes.js) }.
export function searcher({ onChange, enabled = () => true, away = null }) {
  // facets: of the search with no filter, kept while one is on. quiet: the other nodes that did not answer; waiting: still asked.
  const s = { q: '', status: 'idle', results: [], more: false, partial: false, scanned: 0, total: 0, error: null, off: false, filter: ALL, facets: null, local: false, quiet: [], waiting: 0 };
  let timer = null, fallback = null, ctl = null, limit = PAGE, asking = false;   // asking: the node's answer is awaited
  let own = null, order = [], turn = 0;   // own: this node's answer to the search under way; order: the results' keys as shown
  const far = new Map();   // node → its answer
  const end = () => { turn++; clearTimeout(timer); clearTimeout(fallback); timer = null; ctl?.abort(); ctl = null; };
  const forget = () => { far.clear(); order = []; own = null; Object.assign(s, { quiet: [], waiting: 0 }); };
  // This node's results first, then the others' as they come, each message once; what is shown keeps its place.
  function compose(f) {
    if (!own) return;
    const answers = [own, ...far.values()], all = new Map();
    for (const x of answers.flatMap((r) => r.results)) { const key = `${x.conversation}\n${x.ts}\n${x.text}`; if (!all.has(key)) all.set(key, x); }
    order = [...order.filter((k) => all.has(k)), ...[...all.keys()].filter((k) => !order.includes(k))];
    s.results = order.map((k) => all.get(k));
    s.more = answers.some((r) => r.more);
    if (f.in != null || f.who != null || f.mine) return;
    const union = (facet, key) => [...new Map(answers.flatMap((r) => r.facets?.[facet] ?? []).reverse().map((x) => [key(x), x])).values()].reverse();
    s.facets = answers.some((r) => r.facets) ? { chats: union('chats', (c) => c.conversation), people: union('people', (p) => (p.mine ? '' : p.who)) } : null;
  }
  function take(r, f, local) {
    own = r;
    Object.assign(s, { status: 'done', error: null, local, partial: r.partial, scanned: r.scanned, total: r.total });
    compose(f);
  }
  async function run() {
    timer = null;
    ctl = new AbortController();
    const mine = ctl;
    s.status = 'busy';
    own = null;
    const nodes = away?.nodes() ?? [];
    Object.assign(s, { quiet: [], waiting: nodes.length });
    onChange();
    const f = s.filter, q = s.q, now = ++turn;
    let answered = false;
    const here = async () => {
      const r = await searchSaved(q, limit, f);
      if (mine.signal.aborted || answered) return;
      take(r, f, true);
      onChange();
    };
    fallback = setTimeout(here, isOffline() ? 0 : WAIT_MS);
    asking = true;
    const only = `${f.in == null ? '' : `&in=${encodeURIComponent(f.in)}`}${f.who == null ? '' : `&who=${encodeURIComponent(f.who)}`}${f.mine ? '&mine=1' : ''}`;
    const path = `search?q=${encodeURIComponent(q)}&limit=${limit}${only}`;
    for (const { node, name } of nodes) {
      away.read(node, path).then(({ status, body }) => {
        if (now !== turn) return;
        s.waiting--;
        if (body?.results) far.set(node, { ...body, results: body.results.map((x) => ({ ...x, node })) });
        else if (status === 0) s.quiet = [...s.quiet, name];
        compose(f);
        onChange();
      });
    }
    try {
      const r = await api(path, { signal: mine.signal });
      if (mine.signal.aborted) return;
      asking = false;
      answered = true;
      clearTimeout(fallback);
      if (r?.cancelled) return;
      take(r, f, false);
    } catch (e) {
      if (mine.signal.aborted) return;
      asking = false;
      clearTimeout(fallback);
      if (unanswered(e)) return here();
      answered = true;
      if (e.status === 404 || e.status === 403) Object.assign(s, { off: true, status: 'idle', results: [], filter: ALL, facets: null });
      else if (e.status === 400) Object.assign(s, { status: 'idle', results: [] });
      else { Object.assign(s, { status: 'error', error: e.message }); own = { results: [] }; compose(f); }
    }
    if (ctl === mine) ctl = null;
    onChange();
  }
  const narrow = (change) => {
    end();
    limit = PAGE;
    forget();
    Object.assign(s, { filter: { ...s.filter, ...change }, results: [], more: false, partial: false, error: null, local: false });
    run();
  };
  return {
    state: s,
    pickChat(conversation) { narrow({ in: s.filter.in === conversation ? null : conversation }); },
    pickPerson(p) {
      const on = personOn(s.filter, p);
      narrow({ who: on || p.mine ? null : p.who, mine: !on && !!p.mine });
    },
    // The box changed: the query now. Results of an older one stay until the new answer, but are not shown for it (s.q).
    // was: { filter, facets } of this query before the view was left.
    ask(q, was) {
      const t = q.trim();
      if (s.q && t === s.q && s.status !== 'error') return;   // a space typed: the same search
      end();
      limit = PAGE;
      forget();
      if (t !== s.q) Object.assign(s, { filter: was?.filter ?? ALL, facets: was?.facets ?? null });
      if (s.off || !enabled() || t.length < MIN_CHARS) { Object.assign(s, { q: '', status: 'idle', results: [], more: false, partial: false, error: null, local: false }); return; }
      s.q = t;
      s.local = false;
      s.status = 'wait';
      timer = setTimeout(run, PAUSE_MS);
    },
    more() { if (s.q && s.more && s.status !== 'busy') { limit += PAGE; end(); run(); } },
    // The node is back: a search it has not answered is asked again.
    again() { if (s.q && !asking && (s.local || s.status === 'error')) { end(); run(); } },
    stop: end,
  };
}

// A text without its markdown's marks, the highlights moved with it: { text, marks }. Code keeps what is inside; a link keeps its
// label, unless the match is in its address.
function unmarked(text, marks) {
  const drop = new Set(), w = text.split('');   // w: what the next pattern sees
  const fill = (a, b, c) => { for (let i = a; i < b; i++) w[i] = c; };
  const cut = (a, b) => { fill(a, b, '\u0001'); for (let i = a; i < b; i++) drop.add(i); };
  const each = (re, f) => { for (const m of w.join('').matchAll(re)) f(m, m.index, m.index + m[0].length); };
  const around = (re) => each(re, (m, a, b) => { const lead = m[1].length, n = m[2].length; cut(a + lead, a + lead + n); cut(b - n, b); });
  each(/^[ \t]*(```|~~~).*$/gm, (m, a, b) => cut(a, b));
  each(/(`+)(.+?)\1/g, (m, a, b) => { const n = m[1].length; fill(a + n, b - n, 'x'); cut(a, a + n); cut(b - n, b); });
  each(/!?\[([^\]\n]+)\]\([^)\s]+\)/g, (m, a, b) => {
    const from = a + m[0].indexOf('[') + 1, to = from + m[1].length;
    if (marks.some(([s, e]) => s < b && e > to)) return fill(a, b, 'x');
    cut(a, from); cut(to, b);
  });
  each(/https?:\/\/[^\s\u0001]+/g, (m, a, b) => fill(a, b, 'x'));
  each(/^[ \t]*(?:(?:#{1,6}|>|[-*+])[ \t]+)+/gm, (m, a, b) => cut(a, b));
  around(/()(\*\*)(?=\S).*?\S\*\*/g);
  around(/(^|\W)(__)(?=\S).*?\S__(?!\w)/g);
  around(/(^|[^\w*])(\*)(?=[^\s*])(?:[^*\n]*?[^\s*])?\*(?![\w*])/g);
  around(/(^|\W)(_)(?=[^\s_])(?:[^_\n]*?[^\s_])?_(?!\w)/g);
  around(/()(~~)(?=\S).*?\S~~/g);
  const to = [];
  let out = '';
  for (let i = 0; i < text.length; i++) { to.push(out.length); if (!drop.has(i)) out += text[i]; }
  to.push(out.length);
  return { text: out, marks: marks.map(([s, e]) => [to[s], to[e]]).filter(([s, e]) => s < e) };
}

// The text from where its first mark is, MARKED: nodes (strings and <mark>); a gap is shown by …
export function excerpt(raw, rawMarks, max = EXCERPT) {
  const { text, marks } = unmarked(raw, rawMarks);
  const flat = text.replace(/\s/g, ' ');   // one for one: the marks stay where they are
  const from = Math.max(0, (marks[0]?.[0] ?? 0) - LEAD), end = Math.min(flat.length, from + max);
  const to = marks.find(([s, e]) => s < end && e > end)?.[1] ?? end;   // a mark is never cut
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

const personOn = (filter, p) => (p.mine ? filter.mine : filter.who === p.who);

// The chips of a search: its chats, then its speakers (one named as a chat is, a 1:1, is that chat's chip).
export function filterChips(finder) {
  const { facets, filter } = finder.state;
  if (!facets) return [];
  const chip = (on, pick, ...kids) => h('button', { type: 'button', class: on ? 'chip on' : 'chip', 'aria-pressed': String(on), onclick: pick }, ...kids);
  const titles = new Set(facets.chats.map((c) => c.title));
  return [
    ...facets.chats.map((c) => chip(filter.in === c.conversation, () => finder.pickChat(c.conversation), netIcon(c.surface), h('span', { class: 'label' }, c.title))),
    ...facets.people.filter((p) => p.mine || !titles.has(p.who)).map((p) => chip(personOn(filter, p), () => finder.pickPerson(p), h('span', { class: 'label' }, whoOf(p)))),
  ];
}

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
// A hit as the text another node's page is opened with (egptNative.openHit, then its #/goto/): what keepGoto keeps and
// holds a value, the text cut so the whole stays under HIT_MAX characters.
const HIT_MAX = 8000, MARKS_MAX = 50;
export function hitJson({ wid, ts, who, mine, text, marks, trunc }) {
  const say = (t, cut) => JSON.stringify({ ...(wid != null ? { wid } : {}), ts, who, ...(mine ? { mine: true } : {}), text: t,
    marks: (marks ?? []).filter(([, to]) => to <= t.length).slice(0, MARKS_MAX), ...(cut ? { trunc: true } : {}) });
  let t = String(text ?? ''), out = say(t, trunc);
  while (out.length >= HIT_MAX && t) {
    t = t.slice(0, Math.floor((t.length * HIT_MAX * 0.95) / out.length)).replace(/[\uD800-\uDBFF]$/, '');
    out = say(t, true);
  }
  return out;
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
