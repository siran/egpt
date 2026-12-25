// app-search.mjs — message search for the app (GET /app/search): the text of the lines a conversation's chat view shows
// (the door mirror's `visible`), in the live transcript and the archives of every conversation given, newest first.
// Words: all of them in one message; "quotes": the exact phrase; case and accents do not count (the list's own fold).
// Bounded, never one long step: a transcript is read in CHUNK bytes cut at an entry's start, each chunk is searched
// whole only when it holds every term, and the loop is given back between chunks. It stops at BUDGET_MS (partial) or
// when it is cancelled; conversations are taken newest first and it stops, exactly, once none older can reach the page.
// Filters (one conversation, one speaker) apply inside the scan, so they reach past the first page; facets: the chats and
// speakers of every match the scan saw, most recent first.
import { isDayBoundary } from '../dispatch-line.mjs';
import { isEntryHead } from '../transcript-log.mjs';

export const MIN_CHARS = 3;
const MAX_TERMS = 6, MAX_Q = 200, FACETS_MAX = 12;
const CHUNK = 256 * 1024, BUDGET_MS = 6000, SLACK_MS = 36 * 3600_000;   // slack: an entry's day is worked out, so its time may sit a little past its file's
const CARRY_MAX = 8 * CHUNK, KEEP_CHARS = 2000, BEFORE_CHARS = 300, MARKS_MAX = 20;

const ASCII = /^[\x00-\x7f]*$/;
export const fold = (s) => { const t = String(s ?? ''); return ASCII.test(t) ? t.toLowerCase() : t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); };

// Each plain letter → the letters that fold to it (á à ä … → a), from the Latin, Greek and Cyrillic blocks.
const LIKE = new Map();
for (const [from, to] of [[0xc0, 0x590], [0x1e00, 0x2000]]) {
  for (let cp = from; cp < to; cp++) {
    const ch = String.fromCharCode(cp), g = fold(ch);
    if (g.length === 1 && g !== ch && /\p{L}/u.test(g)) LIKE.set(g, `${LIKE.get(g) ?? ''}${ch}`);
  }
}
const esc = (c) => c.replace(/[.*+?^${}()|[\]\\\-]/g, '\\$&');
// A test of raw text for the terms, with no folding of the text (fold is ~20 MB/s, a regex ~500): each letter any of its accented
// forms, case ignored, a combining mark allowed after it. Never says no to text that folds to hold them all; the exact check follows it.
export function matcher(terms) {
  const rx = [...terms].sort((a, b) => b.length - a.length).map((t) => new RegExp([...t].map((c) => (c === ' ' ? '\\s+' : LIKE.has(c) ? `[${c}${LIKE.get(c)}][\\u0300-\\u036f]*` : esc(c))).join(''), 'i'));
  return (text) => rx.every((r) => r.test(text));
}

// The folded terms of a query, or null when it has under MIN_CHARS characters.
export function parseQuery(q) {
  const terms = [...String(q ?? '').slice(0, MAX_Q).matchAll(/"([^"]*)"|(\S+)/g)].map((m) => fold(m[1] ?? m[2]).trim()).filter(Boolean);
  return terms.join('').length < MIN_CHARS ? null : [...new Set(terms)].slice(0, MAX_TERMS);
}

// The folded text with, for each of its characters, where it was in the original.
function foldMap(text) {
  let f = '';
  const at = [];
  for (let i = 0; i < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(i)), g = fold(ch);
    for (let k = 0; k < g.length; k++) at.push(i);
    f += g;
    i += ch.length;
  }
  at.push(text.length);
  return { f, at };
}

// Where the terms are in the text as written: [[start, end)] sorted, touching ones joined, MARKS_MAX at most.
export function marksOf(text, terms) {
  const { f, at } = foldMap(text), found = [];
  for (const t of terms) {
    let n = 0;
    for (let i = f.indexOf(t); i >= 0 && n < MARKS_MAX; i = f.indexOf(t, i + t.length), n++) found.push([at[i], at[i + t.length]]);
  }
  const out = [];
  for (const m of found.sort((a, b) => a[0] - b[0])) {
    if (out.length && m[0] <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], m[1]); else out.push([...m]);
  }
  return out.slice(0, MARKS_MAX);
}

// A hit as the API gives it: the text cut to KEEP_CHARS around the first match (trunc), the marks in it.
function shape(c, hit, terms) {
  let { text } = hit, marks = marksOf(text, terms), trunc;
  if (text.length > KEEP_CHARS) {
    const from = Math.max(0, (marks[0]?.[0] ?? 0) - BEFORE_CHARS);
    text = text.slice(from, from + KEEP_CHARS);
    marks = marks.filter(([s, e]) => s >= from && e <= from + KEEP_CHARS).map(([s, e]) => [s - from, e - from]);
    trunc = true;
  }
  return { conversation: c.conversation, title: c.title, surface: c.surface, who: hit.who, ...(hit.mine ? { mine: true } : {}), ts: hit.ts, ...(hit.wid ? { wid: hit.wid } : {}), text, marks, ...(trunc ? { trunc } : {}) };
}

// transcripts: the service (stat, bytes(path, from, length), archives(path)); visible(text, at, want(raw body) → bool) → [{ ts, wid?, who, mine?, text }].
export function createSearch({ transcripts, visible, now = Date.now, chunk = CHUNK, budgetMs = BUDGET_MS, slackMs = SLACK_MS, yieldFn = () => new Promise((r) => setImmediate(r)) }) {
  // conversations: [{ conversation, title, surface, transcript, last_ts }]; within: only that conversation; who: only that
  // speaker's lines; mine: only the operator's.
  // → { results, more, partial, scanned, total, facets: { chats: [{ conversation, title, surface }], people: [{ who, mine? }] } } | { cancelled: true }
  async function run({ q, conversations, limit = 20, signal = null, within = null, who = null, mine = false }) {
    const terms = parseQuery(q);
    if (!terms) throw new Error(`the search is too short (${MIN_CHARS} characters at least)`);
    const deadline = now() + budgetMs;
    const hits = [];   // { c, hit }, newest first, limit + 1 at most
    let partial = false, scanned = 0, over = false;
    const full = () => hits.length > limit;
    const stop = () => {
      if (signal?.aborted) return (over = 'cancelled');
      if (now() > deadline) { partial = true; return (over = 'time'); }
      return false;
    };
    const room = (bound) => !full() || hits[limit].hit.ts < bound + slackMs;   // an entry no newer than `bound` could still enter the page
    const has = (f) => terms.every((t) => f.includes(t)), like = matcher(terms);
    const chats = new Map(), people = new Map();   // key → { ts: its newest match, facet }; the operator's key is null
    const note = (map, key, ts, facet) => { if (!(map.get(key)?.ts >= ts)) map.set(key, { ts, facet }); };
    const newest = (map) => [...map.values()].sort((a, b) => b.ts - a.ts).slice(0, FACETS_MAX).map((x) => x.facet);
    const said = (l) => (who == null || (!l.mine && l.who === who)) && (!mine || !!l.mine);
    const take = (c, lines) => {
      for (const l of lines) {
        if (!said(l) || !has(fold(l.text))) continue;
        note(chats, c.conversation, l.ts, { conversation: c.conversation, title: c.title, surface: c.surface });
        note(people, l.mine ? null : l.who, l.ts, { who: l.who, ...(l.mine ? { mine: true } : {}) });
        hits.push({ c, hit: l });
        hits.sort((a, b) => b.hit.ts - a.hit.ts);
        hits.length = Math.min(hits.length, limit + 1);
      }
    };

    // One transcript, chunk by chunk, each cut where an entry starts (the rest is carried); false when it was not read to its end.
    async function scan(c, path, st) {
      let pos = 0, rest = Buffer.alloc(0), carry = '', marker = null;
      for (;;) {
        if (stop()) return false;
        let b = rest;
        if (pos < st.size) {
          const buf = await transcripts.bytes(path, pos, chunk);
          if (!buf) return false;
          pos += chunk;
          b = Buffer.concat([rest, buf.subarray(0, chunk)]);
          if (stop()) return false;
        }
        const last = pos >= st.size, end = b.lastIndexOf('\n\n') + 2;   // a character is never cut: bytes are taken to a blank line
        if (!last && end < 2 && b.length < CARRY_MAX) { rest = b; continue; }
        const upto = last || end < 2 ? b.length : end;
        const blocks = (carry + b.subarray(0, upto).toString('utf8')).split(/\n{2,}/).filter(Boolean);
        rest = b.subarray(upto);
        const at = last ? blocks.length : blocks.findLastIndex((x) => isEntryHead(x) || isDayBoundary(x));
        const whole = last || at < 1 && blocks.join('').length >= CARRY_MAX;
        const work = whole ? blocks : at > 0 ? blocks.slice(0, at) : [];
        carry = whole ? '' : `${blocks.slice(work.length).join('\n\n')}\n\n`;
        if (work.length) {
          const text = work.join('\n\n');
          if (like(text)) take(c, visible(`${marker ? `${marker}\n\n` : ''}${text}`, st.mtimeMs, like));
          marker = work.findLast((x) => isDayBoundary(x)) ?? marker;
        }
        if (last) return true;
        await yieldFn();
      }
    }

    // One file of a conversation: stat, then scan. Returns false when the conversation's older files can wait (nothing there can enter).
    async function file(c, path) {
      const st = await transcripts.stat(path);
      if (!st) return null;
      if (!room(st.mtimeMs)) return false;
      try { if (!await scan(c, path, st) && !over) partial = true; } catch { partial = true; }
      return true;
    }

    const scope = within == null ? conversations : conversations.filter((c) => c.conversation === within);
    const list = [...scope].sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
    for (const c of list) {
      if (stop() || !room(c.last_ts ?? 0)) break;
      if (c.transcript) {
        await file(c, c.transcript);
        if (!over) {
          const names = (await transcripts.archives?.(c.transcript)) ?? [];
          const stats = (await Promise.all(names.map(async (p) => [p, await transcripts.stat(p)]))).filter(([, s]) => s).sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
          for (const [p] of stats) { if (stop() || (await file(c, p)) === false) break; }
        }
      }
      if (over) break;
      scanned++;
    }
    if (over === 'cancelled') return { cancelled: true };
    return { results: hits.slice(0, limit).map(({ c, hit }) => shape(c, hit, terms)), more: full(), partial, scanned, total: scope.length, facets: { chats: newest(chats), people: newest(people) } };
  }
  return { run };
}
