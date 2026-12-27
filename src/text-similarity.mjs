// Text closeness over one normalized space: similarity() (word overlap, for the 👂 echo
// coverage query) and closestNames() (character distance, for "did you mean?").
//
// Normalizing drops emoji and punctuation, so markers like 👂 can never sway a post/no-post
// decision.

// Lowercase, strip diacritics, keep runs of [a-z0-9].
export function normalizeTokens(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')   // strip combining diacritical marks
    .match(/[a-z0-9]+/g) ?? [];
}

// |A∩B| / min(|A|,|B|) over token sets, 0 if either is empty. Not Jaccard: a transcript that
// adds or drops words still scores near 1.
export function similarity(aTokens, bTokens) {
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  if (a.size === 0 || b.size === 0) return 0;
  let hit = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (large.has(t)) hit++;
  return hit / small.size;
}

// Character distance, because a one-letter typo makes two words disjoint tokens.

// Levenshtein, two rows.
function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Up to `limit` candidates nearest to `input` scoring >= `min`, returned verbatim. Score is
 * 1 - editDistance/maxLength on normalized keys; containment floors at 0.8, so naming a chat by
 * one remembered word ("radio" for "Radio EFM") still matches.
 */
export function closestNames(input, candidates, { limit = 3, min = 0.5 } = {}) {
  const fold = (s) => normalizeTokens(s).join(' ');
  const want = fold(input);
  if (!want) return [];
  const scored = [];
  const seen = new Set();
  for (const c of candidates ?? []) {
    const name = String(c ?? '');
    const key = fold(name);
    // Deduplicated on the normalized key, first spelling wins.
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const ratio = 1 - editDistance(want, key) / Math.max(want.length, key.length);
    const score = (key.includes(want) || want.includes(key)) ? Math.max(ratio, 0.8) : ratio;
    if (score >= min) scored.push({ name, score });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.name);
}
