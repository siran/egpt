// The compaction decision for ccode beings and conversation threads; the spine does the
// compacting. A `ccode` session grows until a big message overflows the window, so it is kept
// thin with Claude's native /compact. It only works as a stream-json user message
// (`claude -p "/compact"` is taken as plain text), so the spine sends it through the warm pool
// under the session's own key, which queues it behind any turn in flight.
// This module: which sessions exist, their window, their size from Claude Code's usage records,
// and their warm-pool keys. The CLI (`node src/tools/compact-being.mjs`) is read-only.

import { readFileSync, statSync,
         openSync as _openSync, fstatSync as _fstatSync,
         readSync as _readSync, closeSync as _closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
// residentsOf knows which object-valued keys are residents; getBeing layers `agents.<name>`
// over the block.
import { residentsOf, getBeing, findThreadJsonl, forkKeyOf } from '../conversations-state.mjs';
import { jsonlStoreDirOf } from '../sandbox-cli-session.mjs';

// Context window per model, matched by substring; a being may override with `context_window`.
export const MODEL_WINDOWS = { haiku: 1_000_000, sonnet: 1_000_000, opus: 1_000_000 };
export const DEFAULT_WINDOW = 200_000;
export const COMPACT_RATIO  = 0.25;  // only dueForCompaction's default
// A jsonl changed within this window counts as a turn in flight.
export const BUSY_WINDOW_MS = 10 * 60 * 1000;

export function windowForModel(model) {
  const m = String(model || '').toLowerCase();
  for (const [k, v] of Object.entries(MODEL_WINDOWS)) if (m.includes(k)) return v;
  return DEFAULT_WINDOW;
}

// The compaction policy the spine applies, shared with /status (src/spine/compaction.mjs
// re-exports compactionRatio and DEFAULT_RATIO).

// The node ratio: `compaction.ratio`, else DEFAULT_RATIO. COMPACT_RATIO is only the default
// parameter of dueForCompaction.
export const DEFAULT_RATIO = 0.20;  // share of the model window
export function compactionRatio(config, window = DEFAULT_WINDOW) {
  return parseSize(config?.compaction?.ratio, window) ?? DEFAULT_RATIO;
}

// A positive number, or null. Booleans are rejected (`ratio: true` would be 100%, i.e. never,
// and an overshooting thread is reset); numeric strings coerce.
export function positiveOrNull(v) {
  const n = typeof v === 'boolean' ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Parser for `ratio`, `critical_ratio` and `warn_gap` -> a share of `window`, or null. Accepts
// 0.2 or "20%" (share); "100k", "1.5m" or an integer > 1 (tokens). Rejects booleans, negatives,
// fractions above 1, tokens under 1000 (a bare 40 is a percent typo) or at/above the window.
// Zero only with `zero`.
const NUM = '(\\d+(?:\\.\\d+)?|\\.\\d+)';
export function parseSize(v, window, { zero = false } = {}) {
  if (typeof v === 'boolean' || v == null) return null;
  let n = null, share = null, tokens = null, m;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if ((m = new RegExp(`^${NUM}\\s*%$`).exec(s))) share = Number(m[1]) / 100;
    else if ((m = new RegExp(`^${NUM}\\s*([km])$`).exec(s))) tokens = Number(m[1]) * (m[2] === 'k' ? 1e3 : 1e6);
    else if (new RegExp(`^${NUM}$`).test(s)) n = Number(s);
    else return null;
  } else if (typeof v === 'number') n = v;
  else return null;
  if (n !== null) {
    if (!Number.isFinite(n) || n < 0) return null;
    if (n <= 1) share = n;
    else if (Number.isInteger(n)) tokens = n;
    else return null;
  }
  if (tokens !== null) {
    if (tokens < 1000 || !(Number(window) > 0) || tokens >= window) return null;   // `ratio: 40` meant 40%, not 40 tokens: under 1k is a typo
    share = tokens / window;
  }
  if (!Number.isFinite(share) || share > 1 || share < 0) return null;
  return share === 0 && !zero ? null : share;
}

// Parser for durations ("3h", "1h30m", "500ms", or a number of ms) -> positive ms or null.
export function parseDuration(v) {
  if (typeof v === 'boolean' || v == null) return null;
  let ms = null;
  if (typeof v === 'number') ms = v;
  else if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (/^(\d+(?:\.\d+)?|\.\d+)$/.test(s)) ms = Number(s);
    else if (/^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:ms|h|m|s))+$/.test(s)) {
      const U = { ms: 1, s: 1e3, m: 6e4, h: 36e5 };
      ms = 0;
      for (const [, num, u] of s.matchAll(/((?:\d+(?:\.\d+)?|\.\d+))(ms|h|m|s)/g)) ms += Number(num) * U[u];
    } else return null;
  } else return null;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

// A conversation's own `compaction:` block for the being, else the being's
// `agents.<being>.conversation_defaults.compaction`, else null (node-global block).
export function compactionOverrideOf(beingView, config, being) {
  const o = beingView?.compaction ?? config?.agents?.[being]?.conversation_defaults?.compaction ?? null;
  return (o && typeof o === 'object' && !Array.isArray(o)) ? o : null;
}

// What the spine compacts a thread at: the override's ratio if usable (0 < r <= 1) else the node
// ratio; the override's context_window, else the node's, else the model's (null model:
// DEFAULT_WINDOW).
export function compactionPolicy(config, model, over = null) {
  const o = (over && typeof over === 'object' && !Array.isArray(over)) ? over : null;
  const window = positiveOrNull(o?.context_window) ?? (Number(config?.compaction?.context_window) || windowForModel(model));
  const ratio = parseSize(o?.ratio, window) ?? compactionRatio(config, window);
  return { ratio, window, threshold: Math.round(window * ratio) };
}

// Context size of the latest turn from the usage records (input + cache_read + cache_creation).
// A compact boundary newer than the last usage returns 0, so a session is not re-compacted.
export function latestContextTokens(jsonlText) {
  const lines = String(jsonlText ?? '').split('\n');
  let lastUsage = -1, lastUsageTokens = 0, lastBoundary = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o.isCompactSummary === true) lastBoundary = i;
    const u = o?.message?.usage;
    if (u) {
      const t = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (t > 0) { lastUsage = i; lastUsageTokens = t; }
    }
  }
  if (lastBoundary > lastUsage) return 0;   // compacted since the last measured turn → effectively small
  return lastUsageTokens;                    // 0 if no usage yet (fresh/empty session)
}

// The critical probe runs after every turn and sessions are megabytes, so it reads only the
// tail. That is enough: a boundary newer than a usage record in the tail is in the tail too. A
// last usage further back is UNKNOWN (null), never zero, and the caller then waits for the
// ordinary cooling check.
export const TAIL_PROBE_BYTES = 2 * 1024 * 1024;

export function tailContextTokens(file, { bytes = TAIL_PROBE_BYTES, io = {} } = {}) {
  const open = io.openSync ?? _openSync, fstat = io.fstatSync ?? _fstatSync;
  const read = io.readSync ?? _readSync, close = io.closeSync ?? _closeSync;
  let fd;
  try { fd = open(file, 'r'); } catch { return null; }
  let text, from;
  try {
    const size = fstat(fd).size;
    from = Math.max(0, size - bytes);
    const len = size - from;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = read(fd, buf, got, len - got, from + got);
      if (!n) break;
      got += n;
    }
    text = buf.subarray(0, got).toString('utf8');
  } catch { return null; }
  finally { try { close(fd); } catch { /* already gone */ } }

  // A tail not starting at byte 0 opens mid-line; drop the fragment.
  if (from > 0) {
    const nl = text.indexOf('\n');
    if (nl === -1) return null;       // the tail is one unterminated line -- nothing readable
    text = text.slice(nl + 1);
  }

  const lines = text.split('\n');
  let lastUsage = -1, lastUsageTokens = 0, lastBoundary = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o.isCompactSummary === true) lastBoundary = i;
    const u = o?.message?.usage;
    if (u) {
      const t = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (t > 0) { lastUsage = i; lastUsageTokens = t; }
    }
  }
  if (lastUsage === -1) return null;          // UNKNOWN, not zero -- see the note above
  if (lastBoundary > lastUsage) return 0;     // compacted since the last measured turn
  return lastUsageTokens;
}

// Is the session already past the critical ratio? Bounded tail read; false on any uncertainty.
export function criticallyOver(target, { ratio, resolveFile = findSessionFile, bytes = TAIL_PROBE_BYTES, io = {} } = {}) {
  if (!(Number.isFinite(ratio) && ratio > 0)) return false;
  const file = resolveFile(target?.sessionId);
  if (!file) return false;
  const tokens = tailContextTokens(file, { bytes, io });
  if (tokens == null) return false;
  return needsCompaction(tokens, { window: target.window || windowForModel(target.model), ratio });
}

export function needsCompaction(tokens, { window = DEFAULT_WINDOW, ratio = COMPACT_RATIO } = {}) {
  return tokens >= Math.round(window * ratio);
}

// Claude writes the jsonl at turn start and while streaming, so a recent mtime means in flight.
export function isActiveMtime(mtimeMs, now = Date.now(), windowMs = BUSY_WINDOW_MS) {
  return Number.isFinite(mtimeMs) && (now - mtimeMs) < windowMs;
}

// Local ccode siblings with a resumable session (the only kind /compact applies to).
export function compactableBeings(config) {
  const sib = config?.siblings ?? {};
  return Object.entries(sib)
    .filter(([name, s]) => name !== '_note' && s && typeof s === 'object'
      && (s.type === 'ccode' || s.type === 'claude-code')
      && typeof s.session_id === 'string' && s.session_id
      && s.enabled !== false)
    .map(([name, s]) => {
      const model = s.model || 'haiku';
      return { name, sessionId: s.session_id, cwd: s.cwd || process.cwd(), model, window: s.context_window || windowForModel(model) };
    });
}

// Conversation threads compact too: one target per resident being, from its `agents.<being>`
// block. `engine` is null, so the caller uses its default brain type; the cwd is the caller's.
// `model` is the fallback: a caller that can resolve the being's def passes modelOf({ being,
// surface, slug, beingView }), whose answer is taken as is, null included. `config` gives each
// target compactionPolicy's ratio and window.
export function compactableConversations(state, model = 'haiku', { config = null, modelOf = null } = {}) {
  const out = [];
  const contacts = state?.contacts ?? {};
  for (const surface of Object.keys(contacts)) {
    const bucket = contacts[surface] ?? {};
    for (const [jid, e] of Object.entries(bucket)) {
      if (!e || e.aliasOf) continue;
      const slug = e.slug || jid;
      for (const being of residentsOf(e)) {
        const b = getBeing(state, surface, jid, being);
        if (typeof b?.threadId !== 'string' || !b.threadId) continue;   // no live thread → nothing to compact
        let own = model;
        if (typeof modelOf === 'function') {
          try { own = modelOf({ being, surface, slug, beingView: b }) ?? null; } catch { own = model; }
        }
        const { window, ratio } = compactionPolicy(config, own, compactionOverrideOf(b, config, being));
        out.push({ name: `${surface}/${slug}#${being}`, surface, slug, fork: forkKeyOf(state, surface, jid), being, sessionId: b.threadId, engine: null, model: own, window, ratio });
      }
    }
  }
  return out;
}

// A session's jsonl, by id. Unboxed beings file under ~/.claude/projects, boxed ones under
// ~/.egpt-jsonl/<threadId> (CLAUDE_CONFIG_DIR), so both roots are asked; if both hold it, the
// newest wins. The roots are parameters for tests.
export function findSessionFile(sessionId, { claudeProjects = join(homedir(), '.claude', 'projects'), storeRoot = null } = {}) {
  if (!sessionId) return null;
  const storeDir = jsonlStoreDirOf(sessionId, storeRoot ? { jsonlStoreRoot: storeRoot } : {});
  const found = [
    storeDir ? findThreadJsonl(sessionId, [], { projectsRoot: join(storeDir, 'projects') }) : null,
    findThreadJsonl(sessionId, [], { projectsRoot: claudeProjects }),
  ].filter(Boolean).map((f) => f.jsonlPath);
  let newest = null, newestAt = -Infinity;
  for (const f of found) {
    let at; try { at = statSync(f).mtimeMs; } catch { continue; }
    if (at > newestAt) { newest = f; newestAt = at; }
  }
  return newest;
}

// All compaction targets (beings and conversation threads), each with the warm-pool key to send
// "/compact" through. No file reads. The keys must match dispatch's, or a second warm session
// would resume the same jsonl and corrupt it:
//   conversation: `<being>:<engine>:<surface>:<slug>` (brainpool.mjs)
//   being:        `sib:<name>:<session_id>` (egpt-spine.mjs)
export function compactionTargets({ config, convState, slugDir, convBrainType = 'ccode', modelOf = null } = {}) {
  const targets = [];
  for (const b of compactableBeings(config)) {
    targets.push({ name: b.name, key: `sib:${b.name}:${b.sessionId}`, sessionId: b.sessionId, cwd: b.cwd, model: b.model, window: b.window, klass: 'resident' });
  }
  const model = config?.default_brain?.model || 'haiku';
  for (const c of compactableConversations(convState, model, { config, modelOf })) {
    const cwd = typeof slugDir === 'function' ? slugDir(c.surface, c.slug) : null;
    targets.push({ name: c.name, key: `${c.being}:${c.engine ?? convBrainType}:${c.surface}:${c.slug}${c.fork ? `:${c.fork}` : ''}`, sessionId: c.sessionId, cwd, model: c.model, window: c.window, ratio: c.ratio, klass: 'conversation' });
  }
  return targets;
}

// Is one target over its threshold? Reads the jsonl -> { due, tokens, threshold }.
export function dueForCompaction(target, { ratio = COMPACT_RATIO, resolveFile = findSessionFile } = {}) {
  const file = resolveFile(target.sessionId);
  if (!file) return { due: false };
  let tokens; try { tokens = latestContextTokens(readFileSync(file, 'utf8')); } catch { return { due: false }; }
  const window = target.window || windowForModel(target.model);
  return { due: needsCompaction(tokens, { window, ratio }), tokens, threshold: Math.round(window * ratio) };
}

// Read-only diagnostics CLI.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { readConfigSync } = await import('./config-io.mjs');
  const config = readConfigSync();
  let convState = {};
  let slugDir = null;
  try {
    const cs = await import('../conversations-state.mjs');
    convState = await cs.readState(cs.CONV_YAML_PATH);
    slugDir = cs.slugDir;
  } catch (e) { console.error(`compact: conversation scan skipped — ${e?.message ?? e}`); }
  const targets = compactionTargets({ config, convState, slugDir });
  let over = 0;
  console.error('compact (read-only — compaction runs in the spine):');
  for (const t of targets) {
    const { due, tokens, threshold } = dueForCompaction(t);
    if (due) over++;
    console.error(`  ${t.name}: ${tokens ?? '?'} tok (25%=${threshold ?? Math.round((t.window || DEFAULT_WINDOW) * COMPACT_RATIO)}) — ${tokens == null ? 'no-session-file' : due ? 'OVER' : 'ok'}`);
  }
  console.log(`compact: ${over}/${targets.length} session(s) over threshold`);
}
