// The editor's input history on disk (one JSON string per line, oldest first), so ↑ reaches past
// sessions. It never stops the editor: bad lines are skipped and write failures swallowed.
// Separate from app.mjs and egpt.mjs so tests can import it.
import { readFileSync, appendFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EGPT_HOME } from '../egpt-home.mjs';

export const HISTORY_CAP = 1000;

export function historyFileOf(egptHome = EGPT_HOME) {
  return join(egptHome, 'state', 'shell-history.jsonl');
}

function readEntries(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const v = JSON.parse(line); if (typeof v === 'string') out.push(v); } catch { /* a torn or foreign line */ }
  }
  return out;
}

export function loadHistory(file, cap = HISTORY_CAP) {
  return readEntries(file).slice(-cap);
}

// At twice the cap the file is rewritten to the last `cap` (temp + rename).
export function recordHistory(file, entry, cap = HISTORY_CAP) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(String(entry))}\n`, 'utf8');
    const entries = readEntries(file);
    if (entries.length >= cap * 2) {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, entries.slice(-cap).map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      renameSync(tmp, file);
    }
  } catch { /* the send already happened; losing one history line is not worth an error */ }
}
