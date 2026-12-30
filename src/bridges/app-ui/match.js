// match.js — message search matching, shared by the node (app-search.mjs) and the page (find.js).
export const MIN_CHARS = 3;
const MAX_TERMS = 6, MAX_Q = 200, MARKS_MAX = 20;

const ASCII = /^[\x00-\x7f]*$/;
export const fold = (s) => { const t = String(s ?? ''); return ASCII.test(t) ? t.toLowerCase() : t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); };

export function parseQuery(q) {
  const terms = [...String(q ?? '').slice(0, MAX_Q).matchAll(/"([^"]*)"|(\S+)/g)].map((m) => fold(m[1] ?? m[2]).trim()).filter(Boolean);
  return terms.join('').length < MIN_CHARS ? null : [...new Set(terms)].slice(0, MAX_TERMS);
}

// The folded text and, per character, its position in the original.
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

// [[start, end)] in the original text, sorted and joined.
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

// The message a hit means: by its saved file, else the chat's id, else (no id) the same text on the same side within a
// day, nearest first: the chat dates a being's line at its start, the transcript at its end. saved(m): its file's name.
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
export function findHit(messages, g, saved = (m) => m.file?.name) {
  const off = (m) => Math.abs(m.ts - g.ts), nearest = (list) => list.sort((a, b) => off(a) - off(b))[0] ?? null;
  if (g.file) { const m = nearest(messages.filter((m) => m.file && saved(m) === g.file)); if (m) return m; }
  if (g.wid) return messages.find((m) => m.wid === g.wid) ?? null;
  const want = flat(g.text);
  if (g.file && !want) return null;
  const says = (m) => (g.trunc ? flat(m.text).includes(want.slice(0, 50)) : flat(m.text) === want);
  return nearest(messages.filter((m) => (m.from === 'operator') === !!g.mine && says(m) && off(m) <= 86_400_000));
}
