// Sink for best-effort catch sites, so a dropped error still leaves a trail in
// ~/.egpt/config/logs/swallowed.log:
//
//   try { unlinkSync(p); } catch (e) { swallow('boot.migrate', e); }
//   catch (e) { swallow('history.load', e, { expect: ['ENOENT'] }); }   // expected codes: not logged
//
// Never throws. At most one line per tag per 5s; the next line reports how many were suppressed.

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// EGPT_HOME overrides the home dir.
const _logPath = () => join(process.env.EGPT_HOME || join(homedir(), '.egpt'), 'config', 'logs', 'swallowed.log');

const WINDOW_MS = 5_000;
const _seen = new Map();   // tag -> { at, suppressed }
let _dirReady = false;

export function swallow(tag, e, { expect = [] } = {}) {
  try {
    if (e?.code && expect.includes(e.code)) return;
    const now = Date.now();
    const rec = _seen.get(tag);
    if (rec && now - rec.at < WINDOW_MS) { rec.suppressed += 1; return; }
    const carried = rec?.suppressed ? ` (+${rec.suppressed} suppressed)` : '';
    _seen.set(tag, { at: now, suppressed: 0 });
    const path = _logPath();
    if (!_dirReady) {
      try { mkdirSync(join(path, '..'), { recursive: true }); } catch { /* appendFileSync below reports */ }
      _dirReady = true;
    }
    const msg = e?.message ?? String(e);
    const code = e?.code ? ` [${e.code}]` : '';
    appendFileSync(path, `${new Date().toISOString()} [${process.pid}] ${tag}: ${msg}${code}${carried}\n`, { mode: 0o600 });
  } catch { /* never recurse, never throw */ }
}

export function _resetSwallowForTest() {
  _seen.clear();
  _dirReady = false;
}
