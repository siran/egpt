// ingest.mjs — the command ingest box: drop a file in EGPT_HOME/state/ingest and the node consumes it (deletes, then acts).
// Its content is the command line:
//   /restart        exit 43 (daemon respawns this checkout)
//   /upgrade        exit 42 (git pull, npm, build, respawn)
//   /upgrade full   exit 46 (the same, then the daemon exits too, for its supervisor)
//   /rewind <ref>   exit 44 (checkout <ref>, respawn)
//   /standdown      exit 45 (hand the profile to the waiting Session 1 daemon)
// 42, 43, 45 and 46 wait for turns in progress (spine.drainForRestart); 44 leaves at once. Writers should temp→rename: the
// sweep skips dotfiles and *.tmp.
//
// `/to <chatId>` types the lines below it into that chat as the node's owner:
//   /to tg:-1000000000101/55
//   ed, resume the thread above
// The chat must already be in conversations.yaml. `/file <path>` lines attach files. ingest.show posts the line in the chat;
// ingest.auto false holds it until an owner answers the posted question, which expires after ingest.ttl_ms.
import { readdir as fsReaddir, readFile as fsReadFile, unlink as fsUnlink, mkdir as fsMkdir, writeFile as fsWriteFile, rename as fsRename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { hhmm } from '../dispatch-line.mjs';
import { BEING_STAMP } from '../bridges/persona-wrap.mjs';

export function createIngest({ dir, handle, when = null, intervalMs = 1000, io = {}, onLog = () => {} } = {}) {
  if (!dir) throw new Error('createIngest: dir is required');
  if (typeof handle !== 'function') throw new Error('createIngest: handle is required');
  const readdir = io.readdir ?? fsReaddir;
  const readFile = io.readFile ?? fsReadFile;
  const unlink = io.unlink ?? fsUnlink;
  const mkdir = io.mkdir ?? fsMkdir;

  let timer = null, sweeping = false;

  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      if (when && !(await when())) return;  // addressed dirs: only the node the item is for
      let names = [];
      try { names = await readdir(dir); } catch { return; }
      for (const name of [...names].sort()) {
        if (name.startsWith('.') || name.endsWith('.tmp')) continue;  // in-flight write
        const p = join(dir, name);
        let content = '';
        try { content = await readFile(p, 'utf8'); } catch { continue; }
        try { await unlink(p); } catch { /* consume once */ }
        try { await handle(String(content ?? '').trim(), name); }
        catch (e) { onLog(`ingest ${name}: ${e?.message ?? e}`); }
      }
    } finally { sweeping = false; }
  }

  return {
    async start() {
      try { await mkdir(dir, { recursive: true }); } catch { /* best effort */ }
      timer = setInterval(() => { sweep(); }, intervalMs);
      timer.unref?.();
      await sweep();  // pick up anything already waiting
    },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
    sweep,  // exposed for tests
  };
}

// The shell editor's announce marker (shell/spine-link.mjs drops it into ingest while dialing). Not a lifecycle command: boot
// routes it to the shell-port limb's poke(), which retries a failed port bind.
export const SHELL_CONNECT_MARKER = '/shell-connect';
export function isShellConnectMarker(line) { return String(line ?? '').trim() === SHELL_CONNECT_MARKER; }

// `/to <chatId>` + lines → { chatId, text, files }; null = not a /to file.
export function toLine(content) {
  const [head, ...rest] = String(content ?? '').split(/\r?\n/);
  const m = /^\/to\s+(\S+)$/.exec(head.trim());
  if (!m) return null;
  const files = [];
  const text = rest.filter((l) => { const f = /^\/file\s+(.+)$/.exec(l.trim()); if (f) files.push(f[1].trim()); return !f; });
  return { chatId: m[1], text: text.join('\n').trim(), files };
}

// The question under a held `/to` line (config ingest.ask overrides).
export const INGEST_ASK = 'received message, dispatch? reply yes / no';
// The question for a being's mention that allowed_users turned away. It quotes the line so the chat can decide; the glyph keeps
// the first name from reading as an address.
export const mentionAsk = (sender, being, quote = '') => `❓ ${sender} → ${being}: ${quote ? `"${quote}" ` : ''}pass it on? reply yes / no`;
// What that question is edited to when it expires, for the same reasons.
export const mentionExpired = (sender, being, quote = '') => `⌛ ${sender} → ${being}: ${quote ? `"${quote}" ` : ''}expired, not passed on`;

// The sentence of `text` naming one of `names` (`@name` first, then bare), whitespace collapsed, emphasis and the being's stamp
// dropped, cut to `max` with … on the cut side; no hit → the start of the line.
export function mentionQuote(text, names, max = 140) {
  const flat = (t) => t.replace(/[*~`]+|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '').replace(/\s+/g, ' ').trim();  // snake_case keeps its _
  const body = flat(String(text ?? '').replace(BEING_STAMP, ''));
  const alt = [...new Set((names ?? []).map((n) => String(n).toLowerCase()).filter(Boolean))].sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const glued = '(?![\\p{L}\\p{N}_])';
  const find = (t) => alt ? (new RegExp(`(?:^|\\s)@(?:${alt})${glued}`, 'iu').exec(t) ?? new RegExp(`(?:^|[\\s(¿¡"'])(?:${alt})${glued}`, 'iu').exec(t)) : null;
  const hit = find(body);
  let s = body, at = 0;
  if (hit) {
    at = hit.index + hit[0].search(/\S/);
    const from = body.slice(0, at).search(/[^.!?…]*$/u);
    const end = body.slice(at).search(/[.!?…](?=\s|$)/u);
    s = body.slice(from, end < 0 ? body.length : at + end + 1).trim();
    at -= from + (body.slice(from, at).length - body.slice(from, at).trimStart().length);
  }
  if (s.length <= max) return s;
  if (!hit) return `${s.slice(0, max).trimEnd()}…`;
  const start = Math.max(0, Math.min(at - Math.floor(max / 2), s.length - max));
  return `${start > 0 ? '…' : ''}${s.slice(start, start + max).trim()}${start + max < s.length ? '…' : ''}`;
}
export const INGEST_EXPIRED = '⌛ expired, not dispatched';

// ingest.ttl_ms, default 10 minutes; 0 or less = never expires.
export const ASK_TTL_MS = 10 * 60_000;
export function askTtlMs(cfg) {
  const v = cfg?.ingest?.ttl_ms;
  return v == null || v === '' || !Number.isFinite(Number(v)) ? ASK_TTL_MS : Math.round(Number(v));
}
// Rounded up to whole minutes, so the question is edited once a minute.
export const minutesLeft = (ms) => Math.max(1, Math.ceil(ms / 60_000));
// The posted question: a countdown, or the closing time where the connection cannot edit.
export const withCountdown = (text, leftMs) => `${text} · ⏳ ${minutesLeft(leftMs)} min`;
export const withDeadline = (text, at, timeZone) => `${text} · ⏳ until ${hhmm(at, timeZone)}`;

const YES = new Set(['yes', 'si', 'sí', 'y', 's', 'ok', '👍']);
const NO = new Set(['no', 'n', 'non', '👎']);
// true = dispatch, false = drop, null = not an answer.
export function answerOf(text) {
  const t = String(text ?? '').trim().toLowerCase().replace(/[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, '').replace(/[.!]+$/, '');
  return YES.has(t) ? true : NO.has(t) ? false : null;
}

// A number answering a list of `n` (reply "2", "2." or reaction 2️⃣): 1..n, else null.
export function numberOf(text, n) {
  const m = /^(\d)\s*[.)]?$/.exec(String(text ?? '').trim().replace(/[\uFE0F\u20E3]/g, ''));
  return m && Number(m[1]) >= 1 && Number(m[1]) <= n ? Number(m[1]) : null;
}

// The open questions, kept in `path` across restarts: { chatId, ids (the posts asking), body } for a `/to` line, or
// { chatId, ids, being, ev, target } for a refused mention (whoever may wake that being answers). Each has `expiresAt` (ms),
// `shown` (minutes last posted) and `post` { id, text, expired }. An entry without expiresAt gets one at load. An expired entry
// is not found, even before boot's tick removes it. The file is rewritten whole, temp + rename.
export function createIngestAsks({ path, io = {}, onLog = () => {}, now = Date.now, ttlMs = () => ASK_TTL_MS, onAdd = () => {} }) {
  const readFile = io.readFile ?? fsReadFile;
  const writeFile = io.writeFile ?? fsWriteFile;
  const rename = io.rename ?? fsRename;
  const mkdir = io.mkdir ?? fsMkdir;
  let asks = [];
  let chain = Promise.resolve();
  const persist = () => (chain = chain.then(async () => {
    const tmp = `${path}.tmp-${process.pid}`;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(asks, null, 2)}\n`, 'utf8');
    await rename(tmp, path);
  }).catch((e) => onLog(`could not write ${path}: ${e?.message ?? e}`)));
  const live = (a) => a.expiresAt == null || a.expiresAt > now();
  return {
    async load() {
      try { const d = JSON.parse(await readFile(path, 'utf8')); asks = Array.isArray(d) ? d.filter((a) => a?.chatId && Array.isArray(a.ids)) : []; }
      catch (e) { if (e?.code !== 'ENOENT') onLog(`${path} unreadable (${e?.message ?? e}) — no open questions`); }
      const ttl = ttlMs();
      const old = ttl > 0 ? asks.filter((a) => !Number.isFinite(a.expiresAt)) : [];
      if (old.length) {
        for (const a of old) a.expiresAt = now() + ttl;
        onLog(`${old.length} open question(s) from before expiry now close in ${minutesLeft(ttl)} min`);
        await persist();
      }
    },
    // When a question asked now closes; null = never.
    deadline() { const ttl = ttlMs(); return ttl > 0 ? now() + ttl : null; },
    add(ask) { asks = [...asks, ask]; onAdd(ask); return persist(); },
    // A Telegram reaction names no topic: `tg:<chat>` also matches `tg:<chat>/<topic>`.
    find(chatId, id) { return id == null ? null : asks.find((a) => live(a) && (a.chatId === chatId || a.chatId.startsWith(`${chatId}/`)) && a.ids.includes(String(id))) ?? null; },
    take(ask) { asks = asks.filter((a) => a !== ask); return persist(); },
    has(ask) { return asks.includes(ask); },
    list() { return [...asks]; },
    mark(ask, patch) { if (!asks.includes(ask)) return chain; Object.assign(ask, patch); return persist(); },
  };
}

// `full` and `force` in either order.
const UPGRADE_FULL = /^(full(\s+force)?|force\s+full)$/;

// A command line → the daemon exit code (plus side effect), or null for an unknown command.
export function lifecycleExit(line, { writeRewindTarget } = {}) {
  const cmd = String(line ?? '').trim();
  const tok = cmd.split(/\s+/)[0];
  if (tok === '/restart') return 43;
  if (tok === '/upgrade') return UPGRADE_FULL.test(cmd.slice(tok.length).trim()) ? 46 : 42;
  if (tok === '/rewind') {
    const ref = cmd.slice(tok.length).trim();
    if (ref) writeRewindTarget?.(ref);
    return 44;
  }
  if (tok === '/standdown' && /^(force)?$/.test(cmd.slice(tok.length).trim())) return 45;
  return null;
}

// `force`: /restart and /upgrade skip the wait for background work (turns are still waited for); /standdown does not wait for
// turns either.
export function lifecycleForce(line) {
  return /^\/(restart|upgrade(\s+full)?|standdown)\s+force$|^\/upgrade\s+force\s+full$/.test(String(line ?? '').trim());
}
