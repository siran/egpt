// Flags whisper's repetition loop (one phrase over and over, on silence, noise or long segments) on every
// transcript: it is replaced by one instance and a marker saying it is unreliable.
// Pure, no Node imports: it is bundled into the browser extension.

function eqWindow(words, a, b, len) {
  for (let i = 0; i < len; i++) if (words[a + i] !== words[b + i]) return false;
  return true;
}

/**
 * The longest run of a back-to-back repeated phrase of 1..maxLen words. isLoop needs at least minRepeats repeats
 * covering minCoverage of the text, so human emphasis passes.
 *
 * @param {string} text
 * @param {{minRepeats?: number, minCoverage?: number, maxLen?: number}} [o]
 * @returns {{isLoop: boolean, start?: number, len?: number, count?: number, covered?: number, phrase?: string}}
 */
export function detectRepeatLoop(text, { minRepeats = 6, minCoverage = 0.6, maxLen = 5 } = {}) {
  const s = String(text ?? '').trim();
  if (!s) return { isLoop: false };
  const words = s.split(/\s+/);
  const n = words.length;
  if (n < minRepeats) return { isLoop: false };
  let best = null;
  for (let len = 1; len <= Math.min(maxLen, Math.floor(n / 2)); len++) {
    for (let start = 0; start + 2 * len <= n; start++) {
      let count = 1;
      while (start + (count + 1) * len <= n && eqWindow(words, start, start + count * len, len)) count++;
      if (count >= minRepeats) {
        const covered = count * len;
        if (!best || covered > best.covered) {
          best = { start, len, count, covered, phrase: words.slice(start, start + len).join(' ') };
        }
      }
      // Skip past the run, so a long loop stays roughly linear.
      if (count > 1) start += (count - 1) * len;
    }
  }
  if (best && best.covered / n >= minCoverage) return { isLoop: true, ...best };
  return { isLoop: false };
}

/**
 * A looped transcript cut to what preceded the loop, one instance of the phrase and a marker; else `text` unchanged.
 */
export function flagDegenerateTranscript(text, opts = {}) {
  const r = detectRepeatLoop(text, opts);
  if (!r.isLoop) return text;
  const words = String(text).trim().split(/\s+/);
  const prefix = words.slice(0, r.start).join(' ');
  const kept = [prefix, r.phrase].filter(Boolean).join(' ');
  return `${kept} [transcription unreliable — “${r.phrase}” repeated ${r.count}×]`.trim();
}
