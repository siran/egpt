// Ack-based rotation of play.md, the shared multi-sibling room. An entry moves to play.history.md
// once every expected reader has left a `[NAME: read]` token (the author counts as acked). Entries
// still unacked when play.md is STALE_HOURS old are returned as nudges. Over HARD_CAP_BYTES the
// oldest are dropped regardless.
//
// Shape: line 1 `RULE: ...`, `[STATUS:NAME HH:MM] ...` header lines, an optional `---`, then
// `NAME [HH:MM]: body` entries (may span lines) separated by blank lines.

import { readFile, writeFile, appendFile, stat } from 'node:fs/promises';

// The active sibling roster (AN is the operator, E the persona).
export const EXPECTED_READERS = ['AN', 'JAY', 'WREN', 'E'];

// Emergency backstop only.
const HARD_CAP_BYTES = 5000;
const TARGET_BYTES   = 3000;

// Hours without a touch before missing acks are nudged.
const STALE_HOURS = 4;

/**
 * Split play.md text into:
 *   header — RULE line + STATUS lines + `---` separator (always preserved)
 *   entries — array of dialog-entry strings (multi-line possible)
 */
export function parsePlay(text) {
  const lines = text.split('\n');
  let headerEnd = 0;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    if (/^\s*$/.test(L)) continue;
    if (i === 0 || /^RULE/i.test(L) || /^\[STATUS:/.test(L) || /^---+\s*$/.test(L)) {
      headerEnd = i;
    } else {
      break;
    }
  }
  while (headerEnd + 1 < lines.length && /^\s*$/.test(lines[headerEnd + 1])) headerEnd++;
  const header = lines.slice(0, headerEnd + 1).join('\n');
  const tail = lines.slice(headerEnd + 1).join('\n');

  const entries = [];
  let buf = [];
  for (const L of tail.split('\n')) {
    if (/^\s*$/.test(L)) {
      if (buf.length) { entries.push(buf.join('\n')); buf = []; }
    } else {
      buf.push(L);
    }
  }
  if (buf.length) entries.push(buf.join('\n'));
  return { header, entries };
}

/** One entry -> { author, time, acks, raw } (acks uppercased, author included), or null. */
export function parseEntry(entry) {
  // `NAME [HH:MM]:` or `NAME [YYYY-MM-DD HH:MM]:`.
  const head = entry.match(/^([A-Z][A-Z0-9_-]*)\s*\[([^\]]+)\]\s*:/);
  if (!head) return null;
  const author = head[1].toUpperCase();
  const time = head[2].trim();
  const acks = new Set([author]); // author implicit-acks own entry
  const ackRe = /\[([A-Za-z][A-Za-z0-9_-]*)\s*:\s*read\b/g;
  let m;
  while ((m = ackRe.exec(entry))) acks.add(m[1].toUpperCase());
  return { author, time, acks, raw: entry };
}

/** complete (all expected readers acked), partial, or unparseable. */
export function classifyEntry(parsed, expected = EXPECTED_READERS) {
  if (!parsed) return { status: 'unparseable', missing: [] };
  const missing = expected
    .map(r => r.toUpperCase())
    .filter(r => !parsed.acks.has(r));
  return { status: missing.length === 0 ? 'complete' : 'partial', missing };
}

/**
 * Rotate play.md. Returns:
 *   null                       — no work needed
 *   { rotated, beforeBytes,    — entries moved + sizes
 *     afterBytes, nudges,      — array of {author, time, missing} for stale entries
 *     reason }                 — 'acked' | 'emergency-cap'
 */
export async function rotatePlay({
  playPath,
  historyPath,
  expected = EXPECTED_READERS,
  hardCapBytes = HARD_CAP_BYTES,
  targetBytes = TARGET_BYTES,
  staleHours = STALE_HOURS,
} = {}) {
  let text, mtimeMs;
  try {
    text = await readFile(playPath, 'utf8');
    mtimeMs = (await stat(playPath)).mtimeMs;
  } catch { return null; }

  const beforeBytes = Buffer.byteLength(text, 'utf8');
  const { header, entries } = parsePlay(text);

  // Drop fully acked entries.
  const keep = [];
  const rotated = [];
  const nudges = [];
  const ageHours = (Date.now() - mtimeMs) / 3_600_000;

  for (const raw of entries) {
    const parsed = parseEntry(raw);
    const { status, missing } = classifyEntry(parsed, expected);
    if (status === 'complete') {
      rotated.push(raw);
    } else {
      keep.push(raw);
      if (status === 'partial' && ageHours >= staleHours && parsed) {
        nudges.push({ author: parsed.author, time: parsed.time, missing });
      }
    }
  }

  let reason = rotated.length ? 'acked' : null;

  // Still over the hard cap (a silent sibling): drop from the front until under target.
  let working = keep.slice();
  const sizeOf = (arr) => Buffer.byteLength(
    arr.length ? header + '\n\n' + arr.join('\n\n') + '\n' : header + '\n',
    'utf8',
  );
  if (sizeOf(working) > hardCapBytes) {
    while (sizeOf(working) > targetBytes && working.length > 0) {
      rotated.push(working.shift());
    }
    reason = 'emergency-cap';
  }

  if (rotated.length === 0) return null;

  const newPlay = working.length
    ? header + '\n\n' + working.join('\n\n') + '\n'
    : header + '\n';
  await writeFile(playPath, newPlay, 'utf8');

  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const block = `\n## rotated ${stamp} — ${rotated.length} entries (${reason})\n\n${rotated.join('\n\n')}\n`;
  await appendFile(historyPath, block, 'utf8');

  return {
    rotated: rotated.length,
    beforeBytes,
    afterBytes: Buffer.byteLength(newPlay, 'utf8'),
    nudges,
    reason,
  };
}
