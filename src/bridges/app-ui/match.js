// match.js — how a message search reads a query and finds it in a text, the same on the node (app-search.mjs) and in the
// page (find.js, over the messages the phone has). Words: all of them in one message; "quotes": the exact phrase; case
// and accents do not count.
export const MIN_CHARS = 3;
const MAX_TERMS = 6, MAX_Q = 200, MARKS_MAX = 20;

const ASCII = /^[\x00-\x7f]*$/;
export const fold = (s) => { const t = String(s ?? ''); return ASCII.test(t) ? t.toLowerCase() : t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); };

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
