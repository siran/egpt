// The conversation registry (config/conversations.yaml): one entry per chat, keyed by surface and chat id.
// Also the stats files, the identity feed and layers, and finding a conversation's folder on disk.

import { replaceFile } from './tools/replace-file.mjs';
import { readFile, writeFile, mkdir, stat, rename, readdir, unlink, lstat, rmdir, open } from 'node:fs/promises';
import { existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join, dirname, basename, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import * as YAML from 'yaml';
import { sanitizeSlug, sanitizeName, SLUG_MAX } from './sanitize.mjs';
import { parseFrontMatter, renderFrontMatter, stripFrontMatter } from './transcript-meta.mjs';
import { Room, sideTranscriptKey, isSyncArtifact, transcriptFile } from './room-core.mjs';
import { mergeRoomBeings, persistRoomBeings, mergeAgentBeings, persistAgentBeings, roomsPathBeside, agentsPathBeside } from './rooms-file.mjs';
import { EGPT_HOME } from './egpt-home.mjs';
import { makeSerialByKey } from './serial-by-key.mjs';
import { preferNewer } from './prefer-newer.mjs';
import { statCache } from './stat-cache.mjs';
import { shortChatId } from './bridges/chat-id.mjs';
import { MEDIA_LINE } from './media-kind.mjs';
import { jsonlStoreDirOf } from './sandbox-cli-session.mjs';

// Shipped assets (config/skeletons) sit at the package root, one level above src/.
const _here = dirname(fileURLToPath(import.meta.url));
// The kickoff feed is one identity file, config/agents/identities/<name>.md (absent name: 'egpt'), plus the other
// NN-*.md layers of config/skeletons/room/ (profile copy or shipped, whichever is newer).
// A name with no identity file gets the template's 00-identity.md.
const IDENTITIES_PROFILE_DIR    = join(EGPT_HOME, 'config', 'agents', 'identities');
const ROOM_TEMPLATE_PROFILE_DIR = join(EGPT_HOME, 'config', 'skeletons', 'room');
const ROOM_TEMPLATE_SHIPPED_DIR = join(_here, '..', 'config', 'skeletons', 'room');
// auto-mode.md is appended to the kickoff of `mode: auto` chats only.
const SKELETONS_PROFILE_DIR     = join(EGPT_HOME, 'config', 'skeletons');
const SKELETONS_SHIPPED_DIR     = join(_here, '..', 'config', 'skeletons');
// Outside the per-conversation folders, so a being confined to its folder cannot read it.
export const CONV_YAML_PATH = join(EGPT_HOME, 'config', 'conversations.yaml');

// Surfaces are open (any network Beeper bridges), but a surface becomes a raw path segment:
// throw on one that sanitizing would change, rather than rewrite it.
function assertPathSafeSurface(surface, fnName) {
  if (!surface || sanitizeSlug(surface) !== surface) {
    throw new Error(`${fnName}: unsafe surface "${surface}"`);
  }
}

// A conversation's folder, conversations/<surface>/<slug>/. Throws on a path-unsafe surface.
export function slugDir(surface, slug) {
  assertPathSafeSurface(surface, 'slugDir');
  return Room.forChat(surface, slug).baseDir();
}
// Archives the transcript of a finished thread, so the new thread starts an empty one.
// Call it on a fresh thread BEFORE that thread writes anything. Returns the archive path, or null when nothing rolled.
// Rolls only if the file's front matter names a thread_id: after a failed turn the file already belongs to the new
// (un-stamped) thread. Never overwrites an archive. Never throws.
// The new file keeps the old front matter minus thread_id: the next append may be a reply, which writes none.
// Side-room logs (transcript-<key>.md) roll with the main one, except those stamped with another thread.
// `key`: roll only that log (a /split fork's). `keep`: thread ids not to roll away from (other beings' live threads).
// With sync on, only this node's own files are touched.
export async function rollTranscript(surface, slug, { io = {}, keep = null, key = null, now = Date.now } = {}) {
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const renameFn = io.rename ?? rename;
  const readdirFn = io.readdir ?? readdir;
  const room = Room.forChat(surface, slug);
  const src = room.transcriptPathFor(key);
  try {
    let text = null;
    try { text = await readFileFn(src, 'utf8'); } catch { return null; }
    const head = parseFrontMatter(text ?? '');
    const id = sanitizeSlug(head.thread_id ?? '');
    if (!id) return null;
    if (keep?.has(String(head.thread_id))) return null;
    const taken = async (p) => { try { return (await readFileFn(p, 'utf8')) != null; } catch { return false; } };
    // A taken name gets the next -N suffix; null after 99.
    const at = now();
    const archiveDest = async (k) => {
      const base = room.transcriptArchiveBase(k, at, id);
      let dest = `${base}.md`;
      for (let n = 2; n <= 99 && await taken(dest); n++) dest = `${base}-${n}.md`;
      return (await taken(dest)) ? null : dest;
    };
    const dest = await archiveDest(key);
    if (!dest) return null;
    await room.ensureTree({ io: { mkdir: io.mkdir ?? mkdir } });
    await renameFn(src, dest);
    await writeFileFn(src, renderFrontMatter({ ...head, thread_id: null }), 'utf8');
    if (key) return dest;
    // The side-room logs, in their own try so they cannot change the result.
    try {
      let names = [];
      try { names = await readdirFn(room.baseDir()); } catch { names = []; }
      for (const name of names) {
        const key = sideTranscriptKey(name);
        if (key == null) continue;
        const aliasSrc = room.transcriptPathFor(key);
        let aliasText = '';
        try { aliasText = (await readFileFn(aliasSrc, 'utf8')) ?? ''; } catch { continue; }
        const own = parseFrontMatter(aliasText).thread_id;
        if (own && String(own) !== String(head.thread_id)) continue;      // a fork's log: its own thread
        const aliasDest = await archiveDest(key);
        if (!aliasDest) continue;
        await renameFn(aliasSrc, aliasDest);
        await writeFileFn(aliasSrc, renderFrontMatter({ ...parseFrontMatter(aliasText), thread_id: null }), 'utf8');
      }
    } catch (e) { console.error(`!! rollTranscript aliases(${surface}/${slug}): ${e?.message ?? e}`); }
    return dest;
  } catch (e) { console.error(`!! rollTranscript(${surface}/${slug}): ${e?.message ?? e}`); return null; }
}

// Writes thread_id into the transcript's front matter, the key rollTranscript reads (a transcript is created
// before any thread exists). Creates the block if the file is missing. Rewrites nothing when already stamped:
// appenders write to this file too. Never throws; true when it wrote.
export async function stampThreadId(surface, slug, threadId, { io = {}, key = null } = {}) {
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const id = String(threadId ?? '').trim();
  if (!id) return false;
  const src = Room.forChat(surface, slug).transcriptPathFor(key);
  try {
    let text = '';
    try { text = (await readFileFn(src, 'utf8')) ?? ''; } catch { text = ''; }
    const head = parseFrontMatter(text);
    if (head.thread_id === id) return false;
    await writeFileFn(src, renderFrontMatter({ ...head, thread_id: id }) + stripFrontMatter(text), 'utf8');
    return true;
  } catch (e) { console.error(`!! stampThreadId(${surface}/${slug}): ${e?.message ?? e}`); return false; }
}

// C:\Users\user → /c/Users/user. Posix and UNC paths stay as they are.
export function toMsysPath(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  const m = s.match(/^([A-Za-z]):\/(.*)$/);
  return m ? `/${m[1].toLowerCase()}/${m[2]}` : s;
}

export function homeDirMsys() {
  return toMsysPath(homedir());
}

// The stored pointer: <profile>/conversations/<surface>/<slug> relative to home_dir (absolute msys path when
// EGPT_HOME is outside the home). Readers resolve through slugDir, not through this.
export function conversationPathOf(surface, slug) {
  const abs = slugDir(surface, slug);
  const rel = relative(homedir(), abs);
  if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) {
    return rel.split(/[\\/]/).join('/');
  }
  return toMsysPath(abs);
}

// What a type def that omits model or effort runs with.
export const DETERMINISTIC_MODEL = 'sonnet';
export const DETERMINISTIC_EFFORT = 'high';

// A literal `allowed_tools: all` is refused at spawn and replaced by the default list.
export { DEFAULT_ALLOWED_TOOLS, READONLY_ALLOWED_TOOLS } from './claude-args.mjs';

// Stats live under state/, outside every being's writable folder.
export function statsDir(surface) {
  return join(EGPT_HOME, 'state', 'stats', surface);
}

// A chat's stats file, named after the chat for humans; the chat_id in its body is what identifies it.
// Pass `name` to compute that name; without it the file is only located. Renames only with rename: true.
export async function statsPath(surface, chatId, { name, io = {}, rename = false } = {}) {
  const { path } = await resolveStatFilename({ dir: statsDir(surface), idField: 'chat_id', id: chatId, name, io, rename });
  return path;
}

// [[sender id, name]] of those a chat's stats count.
export async function chatMembers(surface, chatId, { io = {} } = {}) {
  try {
    const path = await chatStatsPath(surface, chatId, { io, rename: false });
    const members = YAML.parse(await (io.readFile ?? readFile)(path, 'utf8'))?.members ?? {};
    return Object.entries(members).map(([id, m]) => [id, m?.name ?? null]);
  } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
}

// A chat's stats `first_seen` (ms), or null when it has none. `name` finds the file without a scan.
export async function chatFirstSeen(surface, chatId, { name, io = {} } = {}) {
  try {
    const fp = await statsPath(surface, chatId, { name, io });
    return Date.parse(YAML.parse(await (io.readFile ?? readFile)(fp, 'utf8'))?.first_seen) || null;
  } catch { return null; }
}

// A sender id as a filename: Windows-illegal characters (and '~') become '~' + 2 hex digits.
// Reversible and collision-free; sanitizeSlug is not.
const _WIN_ILLEGAL = /[<>:"/\\|?*\x00-\x1f]/g;
export function sanitizeStatKey(id) {
  return String(id ?? '')
    .replace(/~/g, '~7e')
    .replace(_WIN_ILLEGAL, (c) => '~' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

export function unsanitizeStatKey(s) {
  return String(s ?? '').replace(/~([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// A display name as a filename base, at most 120 chars, cut at a word boundary. '' when nothing is left.
const STAT_NAME_CAP = 120;
export function sanitizeStatName(name) {
  const s = sanitizeSlug(name, Infinity);
  if (s.length <= STAT_NAME_CAP) return s;
  const cut = s.lastIndexOf(' ', STAT_NAME_CAP);
  return sanitizeSlug(cut > 0 ? s.slice(0, cut) : s.slice(0, STAT_NAME_CAP), Infinity);
}

// The { name, former_names } to spread onto a stats body for an observed name. A changed name moves the old one
// to former_names (newest `cap` kept), `until` being when the change was noticed. A raw id is not a name:
// it never replaces one, nor enters the history.
export function mergeNameHistory(existing = {}, name, isoTs, { cap = 20, id } = {}) {
  const prevName = existing?.name;
  const prevHist = Array.isArray(existing?.former_names) ? existing.former_names : [];
  if (!name || name === prevName || (prevName && isRawIdName(name, id))) {
    const out = {};
    if (prevName != null) out.name = prevName;
    if (prevHist.length) out.former_names = prevHist;
    return out;
  }
  let hist = prevHist;
  if (prevName != null && prevName !== '' && !isRawIdName(prevName, id)) {
    hist = [...prevHist, { name: prevName, until: isoTs }];
    if (hist.length > cap) hist = hist.slice(hist.length - cap);
  }
  const out = { name };
  if (hist.length) out.former_names = hist;
  return out;
}

// A display name that is really the entity's own id or a bare Matrix id.
const RAW_MATRIX_ID = /^[@!][^\s:]+:\S+$/;
export function isRawIdName(name, id) {
  return !!name && (name === id || RAW_MATRIX_ID.test(String(name)));
}

// The stats file of one chat or contact. Only the id in the file's body identifies it; filenames drift and collide.
// Returns { path, isNew, renamedFrom }. With a known name and `rename`, the file is renamed to it (to
// <name>-<id> when another entity holds the name). Without a name it is only located: never demote a named
// file to the id-only one.
export async function resolveStatFilename({ dir, idField, id, name, io = {}, rename: allowRename = true }) {
  const readFileFn = io.readFile ?? readFile;
  const readdirFn = io.readdir ?? readdir;
  const renameFn = io.rename ?? rename;
  const existsSyncFn = io.existsSync ?? existsSync;

  const idFallbackBase = idField === 'chat_id' ? String(id) : sanitizeStatKey(id);
  const sanitizedName = name ? sanitizeStatName(name) : '';
  const nameKnown = !!sanitizedName;
  const canonicalBase = nameKnown ? sanitizedName : idFallbackBase;
  const canonicalPath = join(dir, `${canonicalBase}.yaml`);

  const bodyIdOf = async (fp) => {
    try { return YAML.parse(await readFileFn(fp, 'utf8'))?.[idField] ?? null; } catch { return null; }
  };

  const canonicalExists = existsSyncFn(canonicalPath);
  if (canonicalExists && (await bodyIdOf(canonicalPath)) === id) {
    return { path: canonicalPath, isNew: false, renamedFrom: null };
  }
  const canonicalForeign = canonicalExists;

  let names = [];
  try { names = await readdirFn(dir); } catch { names = []; }
  let foundPath = null;
  for (const n of names) {
    if (!n.endsWith('.yaml')) continue;
    const fp = join(dir, n);
    if (fp === canonicalPath) continue;
    if ((await bodyIdOf(fp)) === id) { foundPath = fp; break; }
  }

  if (!foundPath) {
    const targetBase = (nameKnown && canonicalForeign) ? `${sanitizedName}-${idFallbackBase}` : canonicalBase;
    return { path: join(dir, `${targetBase}.yaml`), isNew: true, renamedFrom: null };
  }

  if (!nameKnown || !allowRename) {
    return { path: foundPath, isNew: false, renamedFrom: null };
  }
  const targetBase = canonicalForeign ? `${sanitizedName}-${idFallbackBase}` : canonicalBase;
  const targetPath = join(dir, `${targetBase}.yaml`);
  if (foundPath === targetPath) return { path: foundPath, isNew: false, renamedFrom: null };
  try {
    await renameFn(foundPath, targetPath);
    return { path: targetPath, isNew: false, renamedFrom: foundPath };
  } catch (e) {
    console.error(`!! resolveStatFilename rename(${foundPath} -> ${targetPath}): ${e?.message ?? e}`);
    return { path: foundPath, isNew: false, renamedFrom: null };
  }
}

// Folder names are titles and drift; the chat_id in a transcript's front matter does not.
const LIVE_TRANSCRIPT = /^transcript(\.[a-z0-9-]+)?\.md$/;   // transcript.md, transcript.<node>.md
const ARCHIVED = /-archived-\d{10}$/;                            // a reset's archived copy, beside the live folder
function readHeadSync(path, bytes = 16384) {
  let fd;
  try { fd = openSync(path, 'r'); const buf = Buffer.alloc(bytes); return buf.toString('utf8', 0, readSync(fd, buf, 0, bytes, 0)); }
  catch { return ''; }
  finally { if (fd !== undefined) closeSync(fd); }
}
// The chat ids a folder's live transcripts name: `own` (this node's file), `others` (other nodes').
export function folderChatIds(dir) {
  const ownName = transcriptFile();
  const idOf = (name) => parseFrontMatter(readHeadSync(join(dir, name))).chat_id ?? null;
  let names = [];
  try { names = readdirSync(dir); } catch { return { own: null, others: [] }; }
  const others = names.filter((n) => n !== ownName && LIVE_TRANSCRIPT.test(n) && !isSyncArtifact(n)).map(idOf).filter(Boolean);
  return { own: names.includes(ownName) ? idOf(ownName) : null, others: [...new Set(others)] };
}
// The ids a transcript of this chat may name: its own, former, aliases' and forks'.
export const chatIdsOf = (state, surface, jid) => new Set([jid, ...(state.contacts?.[surface]?.[jid]?.moved_from ?? []), ...Object.entries(state.contacts?.[surface] ?? {}).filter(([, e]) => e?.aliasOf === jid || e?.parent_chat === jid).map(([id]) => id)]);
// An id named by a transcript in `dir` that is not in `ids` (another chat's, e.g. arrived by sync), else null.
export function otherChatIn(dir, ids) {
  const { own, others } = folderChatIds(dir);
  return [own, ...others].find((x) => x && !ids.has(x)) ?? null;
}
// The folder under `dir` whose live transcript names one of `ids`, else null; this node's own transcript wins.
// Skips archived copies, names that are not slugs, and those `skip` rejects.
export async function findChatFolder({ dir, ids, skip = () => false }) {
  let names;
  try { names = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return null; }
  const seen = names.filter((n) => !ARCHIVED.test(n) && sanitizeSlug(n, SLUG_MAX) === n && !skip(n)).map((n) => [n, folderChatIds(join(dir, n))]);
  return (seen.find(([, c]) => ids.has(c.own)) ?? seen.find(([, c]) => c.others.some((id) => ids.has(id))))?.[0] ?? null;
}

// Returns (dir, chatId, node) → the live transcript paths that node writes for the chat, in any sibling of `dir`
// (folder names differ between nodes). A file with no chat_id is matched through that node's conversations.yaml
// (stateOf(node)). The walk is cached per root and node for everyMs.
export function createTranscriptsOf({ now = Date.now, everyMs = 60_000, stateOf = async () => null } = {}) {
  const walks = new Map();
  const headOf = async (path) => {
    let fh;
    try { fh = await open(path, 'r'); const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0); return buffer.toString('utf8', 0, bytesRead); }
    catch { return ''; }
    finally { await fh?.close(); }
  };
  async function walk(root, node) {
    const files = new Map(), bare = new Map();   // bare: folder -> its transcript.<node>.md with no chat_id
    const add = (id, path) => files.set(shortChatId(id), [...(files.get(shortChatId(id)) ?? []), path]);
    for (const d of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory() || ARCHIVED.test(d.name)) continue;
      for (const name of await readdir(join(root, d.name)).catch(() => [])) {
        if (name !== transcriptFile(null, node) && sideTranscriptKey(name, node) == null) continue;
        const path = join(root, d.name, name), id = parseFrontMatter(await headOf(path)).chat_id;
        if (id) add(id, path); else if (name === transcriptFile(null, node)) bare.set(d.name, path);
      }
    }
    if (bare.size) {
      for (const [id, e] of Object.entries((await stateOf(node))?.contacts?.[basename(root)] ?? {})) {
        const path = !e?.transcript && e?.conversation_path && bare.get(basename(e.conversation_path));
        if (path) add(id, path);
      }
    }
    return files;
  }
  return async (dir, chatId, node) => {
    const root = dirname(dir), key = `${root}\0${node}`;
    let w = walks.get(key);
    if (!w || now() - w.at >= everyMs) walks.set(key, (w = { at: now(), files: walk(root, node) }));
    return (await w.files).get(shortChatId(chatId)) ?? [];
  };
}

const STATS_HEADER = '# per-chat stats (spine-written — do not edit)\n';
const CONTACT_STATS_HEADER = '# per-contact cross-chat stats (spine-written — do not edit)\n';

// Create-or-merge: scalars fill only when absent, `threads` is unioned by id.
export function mergeStats(existing = {}, incoming = {}) {
  const out = { ...(existing && typeof existing === 'object' ? existing : {}) };
  if (out.name == null && incoming.name != null) out.name = incoming.name;
  if (out.first_seen == null && incoming.first_seen != null) out.first_seen = incoming.first_seen;
  const ex = Array.isArray(out.threads) ? out.threads : [];
  const inc = Array.isArray(incoming.threads) ? incoming.threads : [];
  const seen = new Set(ex.map((t) => t?.id));
  const merged = ex.slice();
  for (const t of inc) if (t?.id && !seen.has(t.id)) { merged.push(t); seen.add(t.id); }
  if (merged.length) out.threads = merged;
  return out;
}

// Appends a thread unless it is already the latest.
export function mergeThreadIntoStats(stats, thread) {
  const out = { ...(stats && typeof stats === 'object' ? stats : {}) };
  const threads = Array.isArray(out.threads) ? out.threads.slice() : [];
  const last = threads[threads.length - 1];
  if (last && last.id === thread.id) return { stats: out, changed: false };
  threads.push(thread);
  out.threads = threads;
  return { stats: out, changed: true };
}

// Serializes read-merge-write per entity. Key by surface:kind:id, never by path: a write can rename the file.
const _statsWriteChains = new Map();
function serializeStatsWrite(key, task) {
  const prev = _statsWriteChains.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  _statsWriteChains.set(key, next.catch(() => {}));  // a rejection must not poison the chain
  return next;
}
// Settles once every queued stats write has landed (awaited at shutdown).
export async function statsSettled() {
  for (;;) {
    const pending = [..._statsWriteChains.values()];
    await Promise.all(pending);
    const now = [..._statsWriteChains.values()];
    if (now.length === pending.length && now.every((p, i) => p === pending[i])) return;
  }
}

// Serializes conversations.yaml read-modify-write. `task` must hold the whole load→mutate→write, or two callers
// read the same stale state. Keyed by the writeState function, which the process shares.
const _serializeConvState = makeSerialByKey();
export function mutateState(writeState, task) {
  return _serializeConvState(writeState, task);
}

// Mirrors a new thread into the chat's stats file. Never throws; returns whether it wrote.
export async function appendThreadStat(surface, chatId, thread, { io = {}, statsDirOf = statsDir } = {}) {
  const key = `${surface}:chat:${chatId}`;
  return serializeStatsWrite(key, async () => {
    const readFileFn = io.readFile ?? readFile;
    const writeFileFn = io.writeFile ?? writeFile;
    const mkdirFn = io.mkdir ?? mkdir;
    const dir = statsDirOf(surface, chatId);
    // No chat name here: the file is found by chat_id and not demoted to the id-only name.
    const { path: fp } = await resolveStatFilename({ dir, idField: 'chat_id', id: chatId, name: undefined, io, rename: true });
    let existing = {};
    try { existing = YAML.parse(await readFileFn(fp, 'utf8')) ?? {}; } catch { /* none / unreadable → fresh */ }
    const { stats, changed } = mergeThreadIntoStats(existing, thread);
    if (!changed) return false;
    const withId = { chat_id: chatId, ...stats };
    try {
      await mkdirFn(dir, { recursive: true });
      await writeFileFn(fp, STATS_HEADER + YAML.stringify(withId), 'utf8');
      return true;
    } catch (e) { console.error(`!! appendThreadStat(${surface}/${chatId}): ${e?.message ?? e}`); return false; }
  });
}

// Counts one message in members[senderId]. `name` is display only: refreshed when the event carries one,
// never invented. No-op without senderId.
export function mergeMemberIntoStats(stats, senderId, isoTs, senderName) {
  if (!senderId) return stats;
  const out = { ...(stats && typeof stats === 'object' ? stats : {}) };
  const members = { ...(out.members && typeof out.members === 'object' ? out.members : {}) };
  const prev = members[senderId] && typeof members[senderId] === 'object' ? members[senderId] : {};
  const { name: _n, count: _c, last_seen: _l, ...metrics } = prev;
  const name = (senderName && !(prev.name && isRawIdName(senderName, senderId))) ? senderName : prev.name;
  members[senderId] = {
    ...(name ? { name } : {}),
    count: (Number(prev.count) || 0) + 1,
    last_seen: isoTs,
    ...metrics,
  };
  out.members = members;
  return out;
}

// Per-member message metrics, kept as sums and counts; derived fields are recomputed on write.
//   burst: consecutive messages by one sender, each within BURST_GAP_MS of the previous.
//   response: a message after another sender's within RESPONSE_WINDOW_MS, short enough to leave overnight out.
// Timed by ev.msgTs (ev.ts is the arrival clock on Beeper).
export const BURST_GAP_MS = 2 * 60_000;
export const RESPONSE_WINDOW_MS = 6 * 3600_000;
// style: bursty = ≥2 messages per burst and avg_len <60; long = ≤1.3 and ≥150; else mixed.
export const STYLE_MIN_MESSAGES = 10;
const LINK = /https?:\/\/|\bwww\./i;
const MEDIA_LINES = new RegExp(MEDIA_LINE.source, 'gm');

// What an event says about its message. null when it is not one: a reaction, an edit, or a voice note's arrival
// line (the note is counted once, by its transcription).
export function messageFacts(ev) {
  if (!ev || ev.kind === 'reaction' || ev.kind === 'edit' || ev.voiceLine === 'arrival') return null;
  const body = typeof ev.body === 'string' ? ev.body : '';
  const media = {};
  let typedEnd = body.length;
  for (const m of body.matchAll(MEDIA_LINES)) {
    media[m[1]] = (media[m[1]] ?? 0) + 1;
    typedEnd = Math.min(typedEnd, m.index);
  }
  if (ev.isVoice) media.voice = 1;
  const typed = ev.isVoice ? '' : body.slice(0, typedEnd).trim();   // a transcript is not typed text
  const msgTs = Number.isFinite(ev.msgTs) ? ev.msgTs : null;
  return {
    id: ev.msgId ?? null,
    at: msgTs ?? (Number.isFinite(ev.ts) ? ev.ts : null),
    len: [...typed].length,
    link: LINK.test(typed),
    media,
    bot: !!(ev.mention?.atEAnywhere || ev.mention?.replyToBot || ev.replyToBeing),
    // Own-account human sends: a millisecond timestamp is a Beeper client, whole seconds the WhatsApp app.
    via: (ev.isSender && ev.fromNode == null && msgTs != null) ? (msgTs % 1000 ? 'beeper' : 'app') : null,
  };
}

// The metrics one message adds, against the chat as it stood before. null = this message id already counted.
export function messageDelta(stats, senderId, facts) {
  const prev = stats?.members?.[senderId];
  if (facts.id != null && prev?.last_id === facts.id) return null;
  const last = stats?.last_msg;
  const gap = facts.at != null && last?.at ? facts.at - Date.parse(last.at) : NaN;
  const d = { messages: 1, bursts: (last?.sender_id === senderId && Math.abs(gap) <= BURST_GAP_MS) ? 0 : 1 };
  if (facts.len) { d.texts = 1; d.chars = facts.len; }
  if (last && last.sender_id !== senderId && gap >= 0 && gap <= RESPONSE_WINDOW_MS) { d.responses = 1; d.response_ms = gap; }
  if (facts.link) d.links = 1;
  if (Object.keys(facts.media).length) d.media = facts.media;
  if (facts.bot) d.bot = 1;
  if (facts.via) d.via = { [facts.via]: 1 };
  return d;
}

// Adds a delta to a member or contact entry and recomputes the derived fields.
const METRIC_SUMS = ['messages', 'texts', 'chars', 'bursts', 'responses', 'response_ms', 'links', 'bot'];
export function addMetrics(entry, d) {
  const out = { ...(entry && typeof entry === 'object' ? entry : {}) };
  for (const k of METRIC_SUMS) if (d[k]) out[k] = (Number(out[k]) || 0) + d[k];
  for (const k of ['media', 'via']) {
    if (!d[k]) continue;
    const m = { ...(out[k] && typeof out[k] === 'object' ? out[k] : {}) };
    for (const [kind, n] of Object.entries(d[k])) m[kind] = (Number(m[kind]) || 0) + n;
    out[k] = m;
  }
  for (const k of ['avg_len', 'msgs_per_burst', 'avg_response_s', 'style']) delete out[k];   // derived fields trail the sums
  if (out.texts) out.avg_len = Math.round(out.chars / out.texts);
  if (out.bursts) out.msgs_per_burst = Math.round((out.messages / out.bursts) * 100) / 100;
  if (out.responses) out.avg_response_s = Math.round(out.response_ms / out.responses / 1000);
  const style = memberStyle(out);
  if (style) out.style = style;
  return out;
}

export function memberStyle({ messages, bursts, avg_len } = {}) {
  if (!(messages >= STYLE_MIN_MESSAGES) || !bursts) return undefined;
  const perBurst = messages / bursts;
  if (perBurst >= 2 && avg_len < 60) return 'bursty';
  if (perBurst <= 1.3 && avg_len >= 150) return 'long';
  return 'mixed';
}

// The per-contact file is flat (one sender): count, last_seen, name and former_names.
export function mergeContactIntoStats(existing = {}, isoTs, name, { id } = {}) {
  const out = { ...(existing && typeof existing === 'object' ? existing : {}) };
  out.count = (Number(out.count) || 0) + 1;
  out.last_seen = isoTs;
  Object.assign(out, mergeNameHistory(existing, name, isoTs, { id }));
  return out;
}

// Counts a received message in the chat's stats file and in the sender's cross-chat file. Never throws.
// Returns whether the CHAT file was written. `ev` adds the metrics; a message already counted for this sender
// (same id, delivered twice) touches neither file.
export async function recordMemberStat(surface, chatId, senderId, isoTs, { io = {}, statsDirOf = statsDir, senderName, chatName, ev = null } = {}) {
  if (!senderId) return false;
  const dir = statsDirOf(surface, chatId);
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const mkdirFn = io.mkdir ?? mkdir;
  const facts = messageFacts(ev);
  let delta = null;
  let duplicate = false;

  const chatKey = `${surface}:chat:${chatId}`;
  const wrote = await serializeStatsWrite(chatKey, async () => {
    // Resolving renames the file first, so the read below still sees the old name for the history.
    const { path: fp } = await resolveStatFilename({ dir, idField: 'chat_id', id: chatId, name: chatName, io, rename: !isRawIdName(chatName, chatId) });
    let existing = {};
    try { existing = YAML.parse(await readFileFn(fp, 'utf8')) ?? {}; } catch { /* none / unreadable → fresh */ }
    if (facts) {
      delta = messageDelta(existing, senderId, facts);
      if (!delta) { duplicate = true; return false; }
    }
    const stats = mergeMemberIntoStats(existing, senderId, isoTs, senderName);
    if (delta) {
      stats.members[senderId] = { ...addMetrics(stats.members[senderId], delta), ...(facts.id != null ? { last_id: facts.id } : {}) };
      if (facts.at != null && !(Date.parse(existing.last_msg?.at) > facts.at)) stats.last_msg = { sender_id: senderId, at: new Date(facts.at).toISOString() };
    }
    // Set by the chat's first recorded message and never moved; a file that already counts members gets none.
    if (existing.first_seen == null && existing.members == null) stats.first_seen = isoTs;
    Object.assign(stats, mergeNameHistory(existing, chatName, isoTs, { id: chatId }));
    const withId = { chat_id: chatId, ...stats };
    try {
      await mkdirFn(dir, { recursive: true });
      await writeFileFn(fp, STATS_HEADER + YAML.stringify(withId), 'utf8');
      return true;
    } catch (e) { console.error(`!! recordMemberStat(${surface}/${chatId}): ${e?.message ?? e}`); return false; }
  }).catch((e) => { console.error(`!! recordMemberStat(${surface}/${chatId}): ${e?.message ?? e}`); return false; });
  if (duplicate) return false;

  const contactKey = `${surface}:contact:${senderId}`;
  await serializeStatsWrite(contactKey, async () => {
    const { path: fp } = await resolveStatFilename({ dir, idField: 'sender_id', id: senderId, name: senderName, io, rename: !isRawIdName(senderName, senderId) });
    let existing = {};
    try { existing = YAML.parse(await readFileFn(fp, 'utf8')) ?? {}; } catch { /* none / unreadable → fresh */ }
    let stats = mergeContactIntoStats(existing, isoTs, senderName, { id: senderId });
    if (delta) stats = addMetrics(stats, delta);
    const withId = { sender_id: senderId, ...stats };
    try {
      await mkdirFn(dir, { recursive: true });
      await writeFileFn(fp, CONTACT_STATS_HEADER + YAML.stringify(withId), 'utf8');
    } catch (e) { console.error(`!! recordMemberStat contact(${surface}/${senderId}): ${e?.message ?? e}`); }
  }).catch(() => {});
  return wrote;
}

// Agent usage, one record per finished or failed turn, never cost: per chat and per user in the chat file,
// and per being in state/stats/beings/<being>.yaml ('beings' is not a surface, so no collision).
export function beingStatsDir() {
  return join(EGPT_HOME, 'state', 'stats', 'beings');
}
const BEING_STATS_HEADER = '# per-being cross-chat agent usage (spine-written — do not edit)\n';
const TURN_TOKENS = ['tokens_in', 'tokens_out', 'cache_read', 'cache_write'];

// t = { at, ms, error, usage?: {tokens_in, tokens_out, cache_read, cache_write}, model?, bgStarted? }
export function mergeAgentTurn(entry, t = {}) {
  const out = { ...(entry && typeof entry === 'object' ? entry : {}) };
  out.turns = (Number(out.turns) || 0) + 1;
  out.errors = (Number(out.errors) || 0) + (t.error ? 1 : 0);
  out.time_ms = (Number(out.time_ms) || 0) + (Number(t.ms) || 0);
  out.avg_s = Math.round(out.time_ms / out.turns / 100) / 10;
  for (const k of TURN_TOKENS) if (Number.isFinite(t.usage?.[k])) out[k] = (Number(out[k]) || 0) + t.usage[k];
  if (t.model) out.models = { ...(out.models ?? {}), [t.model]: (Number(out.models?.[t.model]) || 0) + 1 };
  if (t.bgStarted > 0) out.bg_tasks = (Number(out.bg_tasks) || 0) + t.bgStarted;
  out.last_turn = t.at;
  return out;
}

// A turn belongs to the sender of the message that opened it, else system[:<cause>].
export function turnUser(ev) {
  if (ev?.senderId) return { id: ev.senderId, ...(ev.senderName ? { name: ev.senderName } : {}) };
  return { id: ev?.cause ? `system:${ev.cause}` : 'system' };
}

const nameFirst = (name, entry) => {
  const { name: _old, ...rest } = entry;
  return name ? { name, ...rest } : entry;
};

// Never throws; true when both files were written.
export async function recordAgentTurn(surface, chatId, being, t, { io = {}, statsDirOf = statsDir, beingsDir = beingStatsDir() } = {}) {
  if (!surface || !chatId || !being) return false;
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const mkdirFn = io.mkdir ?? mkdir;
  const user = t?.user?.id ? t.user : { id: 'system' };
  const readYaml = async (fp) => { try { const d = YAML.parse(await readFileFn(fp, 'utf8')); return d && typeof d === 'object' ? d : {}; } catch { return {}; } };
  const fail = (what) => (e) => { console.error(`!! recordAgentTurn ${what}: ${e?.message ?? e}`); return false; };

  const chatOk = await serializeStatsWrite(`${surface}:chat:${chatId}`, async () => {
    const dir = statsDirOf(surface, chatId);
    const { path: fp } = await resolveStatFilename({ dir, idField: 'chat_id', id: chatId, name: undefined, io, rename: true });
    const existing = await readYaml(fp);
    const agents = { ...(existing.agents ?? {}) };
    agents[being] = nameFirst(t.name, mergeAgentTurn(agents[being], t));
    const users = { ...(existing.agent_users ?? {}) };
    const u = users[user.id] ?? {};
    users[user.id] = nameFirst(user.name ?? u.name, { agents: { ...(u.agents ?? {}), [being]: mergeAgentTurn(u.agents?.[being], t) } });
    await mkdirFn(dir, { recursive: true });
    await writeFileFn(fp, STATS_HEADER + YAML.stringify({ chat_id: chatId, ...existing, agents, agent_users: users }), 'utf8');
    return true;
  }).catch(fail(`${surface}/${chatId}`));

  const rollOk = await serializeStatsWrite(`being:${being}`, async () => {
    const fp = join(beingsDir, `${sanitizeStatKey(being)}.yaml`);
    const { being: _b, name, users: prevUsers, ...entry } = await readYaml(fp);
    const users = { ...(prevUsers ?? {}) };
    const { name: userName, ...prevUser } = users[user.id] ?? {};
    users[user.id] = nameFirst(user.name ?? userName, mergeAgentTurn(prevUser, t));
    const out = { being, ...nameFirst(t.name ?? name, mergeAgentTurn(entry, t)), users };
    await mkdirFn(beingsDir, { recursive: true });
    await writeFileFn(fp, BEING_STATS_HEADER + YAML.stringify(out), 'utf8');
    return true;
  }).catch(fail(`being ${being}`));
  return chatOk && rollOk;
}

// One journal entry <id>.json per folder move (contacts.resolve), a merge's files beside it. Node-local,
// outside the synced tree; src/tools/folder-moves-undo.mjs reads it.
export const FOLDER_MOVES_DIR = join(EGPT_HOME, 'state', 'folder-moves');
export const folderMoveId = (ms, surface, chatId) => `${new Date(ms).toISOString().replace(/[-:.]/g, '')}-${surface}-${sanitizeStatKey(chatId)}`;

const moverFs = (io) => ({ rename: io.rename ?? rename, lstat: io.lstat ?? lstat, readdir: io.readdir ?? readdir, mkdir: io.mkdir ?? mkdir, rmdir: io.rmdir ?? rmdir, readFile: io.readFile ?? readFile });
const lstatOr = (f, p) => f.lstat(p).catch((e) => { if (e?.code === 'ENOENT') return null; throw e; });
const sha256Of = async (f, p) => createHash('sha256').update(await f.readFile(p)).digest('hex');
const isDir = (s) => s.isDirectory() && !s.isSymbolicLink();

// Moves a conversation folder. A free target: rename. An existing one: merge; of two files at one path the newer
// keeps the name (tie: the target's) and the other stays under the journal dir. The source moves whole into
// `stage` first, so a folder held open fails (EBUSY) before anything changes. A merge that fails midway is put back.
// `refuse(folderChatIds(target))` returns a reason to refuse. Throws.
// → { kind: none|rename|merge, from, to, stage, moved, dropped, clashes }
export async function renameSlugDir(surface, oldSlug, newSlug, { io = {}, stage = null, refuse = () => null, platform = process.platform } = {}) {
  const f = moverFs(io);
  const fold = platform === 'linux' ? (s) => s : (s) => s.toLowerCase();
  const r = { kind: 'rename', from: slugDir(surface, oldSlug), to: slugDir(surface, newSlug), stage: null, moved: [], dropped: [], clashes: [] };
  const missing = (e) => { if (e?.code === 'ENOENT') return { ...r, kind: 'none' }; throw e; };
  if (fold(r.from) === fold(r.to) || !(await lstatOr(f, r.to))) return f.rename(r.from, r.to).then(() => r, missing);
  const why = refuse(folderChatIds(r.to));
  if (why) throw Object.assign(new Error(why), { code: 'ECHAT' });
  await f.mkdir(dirname(stage), { recursive: true });
  try { await f.rename(r.from, stage); } catch (e) { await f.rmdir(dirname(stage)).catch(() => {}); return missing(e); }
  Object.assign(r, { kind: 'merge', stage });
  try { await mergeInto(f, stage, r.to, r.from, r); }
  catch (e) {
    await restoreSlugDir(r, { io }).then(() => f.rmdir(dirname(stage)).catch(() => {}), (u) => { e.partial = r; e.message += ` — not put back (${u?.message ?? u}), see ${stage}`; });
    throw e;
  }
  return r;
}
async function mergeInto(f, src, dst, orig, r) {
  for (const name of await f.readdir(src)) {
    const [s, d, o] = [join(src, name), join(dst, name), join(orig, name)];
    const a = await f.lstat(s), b = await lstatOr(f, d);
    if (b && isDir(a) && isDir(b)) { await mergeInto(f, s, d, o, r); continue; }
    const sha = a.isFile() ? await sha256Of(f, s) : null;
    if (!b) { await f.rename(s, d); r.moved.push({ src: o, dst: d, ...(sha ? { sha256: sha } : {}) }); continue; }
    if (!(a.mtimeMs > b.mtimeMs)) { r.dropped.push({ src: o, copy: s, ...(sha ? { sha256: sha } : {}) }); continue; }
    const to = join(dirname(r.stage), 'displaced', `${r.clashes.length + 1}-${name}`), bSha = b.isFile() ? await sha256Of(f, d) : null;
    await f.mkdir(dirname(to), { recursive: true });
    await f.rename(d, to);
    try { await f.rename(s, d); } catch (e) { await f.rename(to, d); throw e; }
    r.clashes.push({ src: o, dst: d, ...(sha ? { sha256: sha } : {}), displaced: { from: d, to, ...(bSha ? { sha256: bSha } : {}) } });
  }
}

// Undoes renameSlugDir from its report. Checks everything first and refuses without touching if the source exists
// again or a file is gone or changed. `dryRun`: checks only.
export async function restoreSlugDir(r, { io = {}, dryRun = false } = {}) {
  if (r.kind === 'none') return;
  const f = moverFs(io);
  if (await lstatOr(f, r.from)) throw new Error(`${r.from} exists again`);
  if (r.kind === 'merge' && !(await lstatOr(f, r.stage))) throw new Error(`${r.stage} is gone`);
  const back = r.kind === 'merge' ? [...r.moved, ...r.clashes] : [{ src: r.from, dst: r.to }];
  for (const m of [...back, ...back.map((x) => x.displaced && { dst: x.displaced.to, sha256: x.displaced.sha256 }).filter(Boolean), ...r.dropped.map((x) => ({ dst: x.copy, sha256: x.sha256 }))]) {
    if (!(await lstatOr(f, m.dst))) throw new Error(`${m.dst} is gone`);
    if (m.sha256 && await sha256Of(f, m.dst) !== m.sha256) throw new Error(`${m.dst} changed since the move`);
  }
  if (dryRun) return;
  if (r.kind === 'merge') await f.rename(r.stage, r.from);
  for (const m of back.reverse()) {
    await f.mkdir(dirname(m.src), { recursive: true });
    await f.rename(m.dst, m.src);
    if (m.displaced) await f.rename(m.displaced.to, m.displaced.from);
  }
  if (r.stage) await f.rmdir(join(dirname(r.stage), 'displaced')).catch(() => {});
}

// One line of a conversation folder's rename history.
export function renameLogLine(from, to, reason = '') {
  return `${new Date().toISOString()}  ${from}  →  ${to}${reason ? `  (${reason})` : ''}\n`;
}
// claude-code's project-dir name back to a cwd. The mapping is many-to-one, so only a match against
// `candidateCwds` is reliable; otherwise the result is a guess to verify.
export function reverseSanitizeCwd(projectDir, candidateCwds = []) {
  if (!projectDir || typeof projectDir !== 'string') return null;

  for (const cwd of candidateCwds) {
    if (_legacyProjectName(cwd) === projectDir) return cwd;
  }

  // Guess: only right for a cwd with no '.', '_' or '-'.
  const winMatch = projectDir.match(/^([A-Za-z])--(.+)$/);
  if (winMatch) {
    return `${winMatch[1]}:/${winMatch[2].replace(/-/g, '/')}`;
  }
  if (projectDir.startsWith('-')) {
    return '/' + projectDir.slice(1).replace(/-/g, '/');
  }
  return null;
}

// Where claude-code files a cwd's sessions and auto-memory: <root>/<sanitized cwd>, the root being a boxed
// thread's own store or ~/.claude/projects. Current CLIs map every non-alphanumeric to '-' (over 200 chars:
// cut, plus a hash); older ones only \ / : . _ and their dirs remain, so isOf takes both.
// Case-blind except on linux.
const CLI_NAME_MAX = 200;
const _legacyProjectName = (cwd) => String(cwd).replace(/[\\\/:._]/g, '-');
function _cliProjectName(cwd) {
  const s = String(cwd);
  const name = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= CLI_NAME_MAX) return name;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${name.slice(0, CLI_NAME_MAX)}-${Math.abs(h).toString(36)}`;
}
export function claudeProjects({ threadId = null, jsonlStoreRoot = null, claudeProjectsRoot = null, platform = process.platform } = {}) {
  const store = threadId ? jsonlStoreDirOf(threadId, { jsonlStoreRoot }) : null;
  const fold = platform === 'linux' ? (s) => String(s) : (s) => String(s).toLowerCase();
  const forms = (cwd) => [_cliProjectName(cwd), _legacyProjectName(cwd)].map(fold);
  return {
    root: store ? join(store, 'projects') : (claudeProjectsRoot ?? join(homedir(), '.claude', 'projects')),
    nameOf: _cliProjectName,
    fold,
    // a dir any CLI made for this cwd
    isOf: (dir, cwd) => {
      const d = fold(dir), [name, legacy] = forms(cwd);
      return d === name || d === legacy || (name.length > CLI_NAME_MAX && d.startsWith(name.slice(0, CLI_NAME_MAX + 1)));
    },
    // a dir any CLI made for a cwd inside `parent`
    isUnder: (dir, parent) => forms(parent).some((p) => fold(dir).startsWith(`${p}-`)),
  };
}

// Finds <projects>/*/<threadId>.jsonl → { projectDir, cwd, jsonlPath } or null. By id, because the folder name
// follows the group's title, which changes. `projectsRoot`: another CLI root (a boxed thread's store, or a test's).
import { readdirSync as _readdirSync, existsSync as _existsSync } from 'node:fs';
export function findThreadJsonl(threadId, candidateCwds = [], { projectsRoot = null } = {}) {
  if (!threadId) return null;
  const projects = projectsRoot ?? join(homedir(), '.claude', 'projects');
  if (!_existsSync(projects)) return null;
  let entries;
  try { entries = _readdirSync(projects); } catch (e) { console.error(`!! findThreadJsonl readdir(${projects}): ${e?.message ?? e}`); return null; }
  for (const d of entries) {
    const candidate = join(projects, d, `${threadId}.jsonl`);
    if (_existsSync(candidate)) {
      return {
        projectDir: d,
        cwd:        reverseSanitizeCwd(d, candidateCwds),
        jsonlPath:  candidate,
      };
    }
  }
  return null;
}

export function emptyState() {
  return { contacts: {} };
}

// UTC '-yymmddhhmm' stamp (archive folder names).
export function slugSuffix(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  // UTC, not the local clock.
  const yy = String(d.getUTCFullYear() % 100).padStart(2, '0');
  const MM = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const HH = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return yy + MM + dd + HH + mm;
}
// A slug is the sanitized title: chats are found by id, and every node names a chat alike.
const LEGACY_SUFFIX = /-\d{10}$/;

// The other chat on the surface holding `slug`, as [jid, entry]. Case-blind, as NTFS and APFS are.
// A `<title>-<yymmddhhmm>` slug also holds its bare title.
function _slugHolder(state, surface, slug, jid) {
  const want = slug.toLowerCase();
  return Object.entries(state.contacts?.[surface] ?? {}).find(([id, e]) => id !== jid && e?.slug && !e.aliasOf && !isForkEntry(e)
    && [e.slug, e.slug.replace(LEGACY_SUFFIX, '')].some((s) => s.toLowerCase() === want));
}
const _slugHeld = (state, surface, slug, jid) => !!_slugHolder(state, surface, slug, jid);

// A chat's second id shows up seconds after the first: within this window of the holder's first sighting,
// a new id with its exact title is an alias of it.
const MERGE_WINDOW_MS = 60_000;
// When a chat was first seen (ms): what the caller knows, else a legacy slug's stamp, else null.
function _firstSeenMs(jid, entry, firstSeenOf) {
  const m = /-(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(entry.slug);
  return firstSeenOf?.(jid) ?? (m ? Date.UTC(2000 + +m[1], m[2] - 1, +m[3], +m[4], +m[5]) : null);
}

// `base`, or `base-<tail of the chat id>` when another chat holds it (the tail, because ids share their head:
// every Telegram supergroup starts tg:-100). The server part of an id is left out.
// The cap is 80, except http, named by the chatbox's chat_title.
const _capOf = (surface) => (surface === 'http' ? SLUG_MAX : 80);
// `taken(slug)`: held beyond the registry (a folder on disk holding another chat).
function _slugFor(state, surface, jid, base, taken = () => false) {
  const held = (s) => _slugHeld(state, surface, s, jid) || taken(s);
  if (!held(base)) return base;
  const own = String(jid).startsWith('!') ? String(jid).slice(1).split(':')[0] : String(jid).split('@')[0];
  const id = own.replace(/[^A-Za-z0-9]/g, '');
  let slug = base;
  for (let n = Math.min(6, id.length); n <= Math.min(id.length, 20); n++) {
    const tag = id.slice(-n);
    slug = `${sanitizeSlug(base, _capOf(surface) - 1 - tag.length)}-${tag}`;
    if (!held(slug)) break;
  }
  return slug;
}

// Points chat `jid` at `slug`, with every /split fork in its folder.
export function reslug(state, surface, jid, from, slug) {
  const at = (e) => ({ ...e, slug, conversation_path: conversationPathOf(surface, slug) });
  const bucket = Object.entries(state.contacts?.[surface] ?? {})
    .map(([id, e]) => [id, id === jid || (isForkEntry(e) && e.slug === from) ? at(e) : e]);
  return { ...state, contacts: { ...state.contacts, [surface]: Object.fromEntries(bucket) } };
}

export { sanitizeSlug };

// Shape: contacts.<surface>.<chat id> = an entry, or { aliasOf: <primary chat id> }.

// Follows one level of aliasOf. { primaryJid, entry }, or null when unknown or dangling.
function _resolveByJid(state, surface, jid) {
  const bucket = state.contacts?.[surface];
  if (!bucket) return null;
  const direct = bucket[jid];
  if (!direct) return null;
  if (direct.aliasOf) {
    const primary = bucket[direct.aliasOf];
    if (!primary) return null;
    return { primaryJid: direct.aliasOf, entry: primary };
  }
  return { primaryJid: jid, entry: direct };
}

// The slug a JID belongs to, or null.
export function findContactByJid(state, surface, jid) {
  const r = _resolveByJid(state, surface, jid);
  return r?.entry?.slug ?? null;
}

// { jid (the primary's), slug, entry, surface } or null.
export function getContact(state, surface, jid) {
  const r = _resolveByJid(state, surface, jid);
  return r ? { jid: r.primaryJid, slug: r.entry.slug, entry: r.entry, surface } : null;
}

// Everything a being has in a conversation lives under `entry.agents.<being>`. A leftover `entry[<being>]` block
// is never read, and is purged on the entry's next write.
// These are the registry's own keys, never configuration or a resident: the config resolver's registry rung
// skips them. `agents` must not be layered as config, the node's `agents:` being a different thing.
export const CONTACT_BOOKKEEPING_KEYS = new Set([
  'slug', 'pushedName', 'firstSeenAt', 'aliasOf', 'jids', 'agents',
  'conversation_path', 'home_dir',
  'closed',   // closed_chats' marker (src/spine/closed-chats.mjs)
  'leftovers_from',
  'moved_from',   // earlier ids of this chat (moveChatId)
]);

const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;

const _beingBlock = (entry, being) => _obj(_obj(entry.agents)?.[being]);

export function getBeing(state, surface, jid, being) {
  const c = getContact(state, surface, jid);
  if (!c) return null;
  const e = c.entry ?? {};
  const b = _beingBlock(e, being);
  // Mode is the room's: an alias room's own wins, else the origin's.
  const own = _obj(state.contacts?.[surface]?.[jid]);
  const alias = own?.aliasOf ? own : null;
  return {
    jid: c.jid, slug: c.slug, surface, being,
    chatId:             jid,                    // the id asked about; `jid` follows an alias
    present:            !!b,
    mode:               _beingBlock(alias ?? {}, being)?.mode ?? b?.mode ?? null,
    threadId:           b?.threadId           ?? null,
    // { path: grant } like config.yaml's allowed_paths, merged over the def's (a grant without write tools is
    // read-only). This is how a fork reads the original chat's folder.
    allowedPaths:       b?.allowed_paths      ?? null,
    // This being's own pool account here, plus standing paths (src/spine/sandbox-pins.mjs).
    sandboxPin:         b?.sandbox_pin        ?? null,
    // The conversation folder whose identity this being's box takes on (src/spine/box-as.mjs).
    boxAs:              b?.box_as             ?? null,
    // `/agents refresh` arms a re-feed by writing identityInjectedAt: null. Present and null, not merely absent:
    // a block without the key (a hand-set threadId, an older profile) is resumed as it is.
    identityRefreshArmed: !!b && Object.hasOwn(b, 'identityInjectedAt') && b.identityInjectedAt == null,
    // Hash of the identity feed the running thread last received; a resumed thread is re-fed when it differs.
    identityFeedHash: b?.identityFeedHash ?? null,
    // /<handle> metasplit: a pinned being on its own forked thread here.
    metasplit:          b?.metasplit === true,
    // Welcome text stored with a compaction re-feed, appended after the identity on the next turn. A plain refresh
    // writes none.
    compactionWelcome: b?.compactionWelcome ?? null,
    // Names a config/permissions/<level>.md, read fresh every turn. null = the node's default.
    accessLevel:        b?.access_level        ?? null,
    // Adds people to the node's owners and the agent's allowed_users; never replaces them.
    allowedUsers:       b?.allowed_users        ?? null,
    // `false` makes allowedUsers final: the node's and agent's lists are not joined (router.mayWake).
    allowedUsersInheritance: b?.allowed_users_inheritance ?? null,
    // The fields below are per-conversation overrides, raw as written; null = none, the next tier applies.
    // OS-level process isolation (setup/sandbox-logon-launcher.ps1).
    sandboxed:          b?.sandboxed            ?? null,
    // Chain-of-thought rendering.
    verboseThinking:    b?.verbose_thinking     ?? null,
    // May a mid-turn message steer the running turn: none|same_sender|any, validated in brainpool.
    allowNewInput:      b?.allow_new_input      ?? null,
    // Auto-compaction: config.yaml's `compaction:` keys (enabled, ratio, cooling_ms, context_window).
    compaction:         _obj(b?.compaction)     ?? null,
    // Which brain def runs here: a type name or an inline map, as in config.yaml's agents.<being>.configuration.
    configuration:      b?.configuration        ?? null,
    // The NAME of an entry in config.yaml's `outbox_targets:`, never a path: a conversation record can only select
    // among folders the operator approved. Unset = off; unknown = off and reported (room-outbox.resolveOutboxTarget).
    outboxTo:           b?.outbox_to            ?? null,
    // Replaces the node-wide handles in this chat; [] = nothing names it here (router.agentsInChat).
    handles:            b?.handles              ?? null,
  };
}

// The being marked `default: true` (a stranger there reaches only it), or null. There is no node default agent.
export function defaultBeingOf(entry) {
  const agents = _obj(_obj(entry)?.agents) ?? {};
  return Object.keys(agents).find((b) => _obj(agents[b])?.default === true) ?? null;
}

// The allowed_users test shared by router.mjs and mesh.mjs. Both sides are shortened, so short or full ids match.
//   absent  permits
//   []      names nobody
//   ["*"]   permits everyone
// The per-surface allowed_users (boot.isAllowedUser) is another list.
export function allowedUsersPermits(allowedUsers, senderId) {
  if (!Array.isArray(allowedUsers)) return true;
  if (allowedUsers.includes('*')) return true;
  return allowedUsers.map(shortChatId).includes(shortChatId(senderId));
}

// Keys of the old `entry[<being>]` block, only to recognize one still on disk.
const _LEGACY_BEING_FIELDS = ['mode', 'send_to_egpt', 'threadId', 'threadCreatedAt', 'identityInjectedAt', 'readonly'];
const _isLegacyBeingBlock = (v) => { const o = _obj(v); return !!o && _LEGACY_BEING_FIELDS.some((f) => f in o); };

// The beings on an entry: the `agents.<name>` blocks plus any leftover `entry[<being>]` block.
// No default is synthesized.
export function residentsOf(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const out = new Set(Object.keys(_obj(entry.agents) ?? {}));
  for (const [k, v] of Object.entries(entry)) {
    if (k !== 'agents' && _isLegacyBeingBlock(v)) out.add(k);
  }
  return [...out];
}

// Every recorded thread and the folder its CLI runs in → [{ threadId, surface, slug, being }].
export function threadFolders(state) {
  const out = [];
  for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
    for (const entry of Object.values(bucket ?? {})) {
      if (!entry?.slug || entry.aliasOf) continue;
      for (const being of residentsOf(entry)) {
        const threadId = _beingBlock(entry, being)?.threadId;
        if (typeof threadId === 'string' && threadId) out.push({ threadId, surface, slug: entry.slug, being });
      }
    }
  }
  return out;
}

// Finding the chat a command names. A chat id is used as is; otherwise a case- and accent-blind fragment of
// its name or slug, the caller's surface first. The result's `surface` may differ from the one passed.
// "Group/topic" reaches a topic, only for a term with a "/".
const plain = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
// `skip`: surfaces never searched. `accept(jid, entry)`: the only chats considered. `byName`: `exact` means the
// full name only, since a /split shares its parent's slug.
function fuzzyHits(state, surface, term, { skip = [], accept = null, byName = false } = {}) {
  if (skip.includes(surface)) return [];
  const bucket = state?.contacts?.[surface] ?? {};
  const needle = plain(term);
  const hits = [];
  for (const [jid, entry] of Object.entries(bucket)) {
    if (!entry || entry.aliasOf || !entry.slug || (accept && !accept(jid, entry))) continue;
    const name = String(entry.pushedName ?? entry.slug);
    const parent = needle.includes('/') ? bucket[jid.replace(/\/[^/]+$/, '')] : null;
    const full = parent && parent !== entry && parent.slug ? `${parent.pushedName ?? parent.slug}/${name}` : '';
    const fields = [name, entry.slug, full];
    if (fields.some((s) => plain(s).includes(needle))) hits.push({ jid, name, exact: (byName ? [name, full] : fields).some((s) => s && plain(s) === needle) });
  }
  return hits;
}
// One exact hit beats partial ones; otherwise all hits stand.
const narrowExact = (hits) => {
  const exact = hits.filter((h) => h.exact);
  return (exact.length === 1 ? exact : hits).map(({ exact: _e, ...h }) => h);
};

// A hit as an ambiguity lists it, with the slug when it differs, to tell same-named chats apart.
const listed = (state, surface, h, tail = '') => { const slug = state?.contacts?.[surface]?.[h.jid]?.slug; return `${h.name}${slug && slug !== h.name ? ` [${slug}]` : ''}${tail}`; };

// `<surface>:<name or chat id>` (tg:"Team Room", wa:Ops, telegram:tg:-100…). The prefix counts only if it is a
// known alias or a surface in the state, so a name containing a colon still resolves as a name.
const SURFACE_ALIAS = { wa: 'whatsapp', tg: 'telegram', telegram: 'telegram', whatsapp: 'whatsapp', app: 'app', http: 'http', signal: 'signal', beeper: 'beeper' };
export function surfaceQualifier(state, term) {
  const m = /^([A-Za-z][\w-]*):([\s\S]+)$/.exec(String(term ?? '').trim());
  if (!m) return null;
  const key = m[1].toLowerCase();
  const held = Object.keys(state?.contacts ?? {}).find((k) => k.toLowerCase() === key);
  const surface = held ?? SURFACE_ALIAS[key];
  return surface ? { surface, prefix: m[1], rest: m[2].trim().replace(/^"([\s\S]*)"$/, '$1').replace(/^“([\s\S]*)”$/, '$1') } : null;
}
// The chat's name, plus its surface when that is not obvious.
export const targetLabel = (hit, fromSurface = null) => (hit?.alsoOn?.length || (fromSurface && hit?.surface && hit.surface !== fromSurface) ? `${hit.name} (${hit.surface})` : hit.name);

// `exact` (config names): only an exact name counts, and two exact hits are ambiguous.
function resolveOnSurface(state, q, term, skip, { exact = false, accept = null } = {}) {
  const { surface, rest } = q;
  if (skip.includes(surface)) return { error: `${surface} chats are not /msg targets` };
  // The whole term (`tg:-100…` is itself the id) or what follows the qualifier.
  const c = getContact(state, surface, term) ?? getContact(state, surface, rest);
  if (c) return { jid: c.jid, name: c.slug, surface };
  if (/^-?\d+(\/\d+)?$/.test(rest) || /[@!]|:beeper/.test(rest)) return { error: `no chat matches "${term}" — ${surface} has no chat with that id (E hasn't seen it)` };
  const all = fuzzyHits(state, surface, rest, { skip, accept, byName: exact });
  const hits = exact ? all.filter((h) => h.exact).map(({ exact: _e, ...h }) => h) : narrowExact(all);
  if (hits.length === 1) return { ...hits[0], surface };
  if (hits.length > 1) return { error: `"${rest}" matches ${hits.length} on ${surface}: ${hits.slice(0, 6).map((h) => listed(state, surface, h)).join(', ')} — be more specific`, ambiguous: true };
  return { error: `no chat matches "${rest}" on ${surface} — try the exact name or its id` };
}

export function resolveTarget(state, term, surface, { skip = [], exact = false, accept = null } = {}) {
  const q = surfaceQualifier(state, term);
  if (q) return resolveOnSurface(state, q, String(term).trim(), skip, { exact, accept });
  if (/[@!]|:beeper/.test(term)) {
    // An id must be a chat already seen, else patchContact would silently do nothing.
    const c = skip.includes(surface) ? null : getContact(state, surface, term);
    if (c) return { jid: c.jid, name: c.slug, surface };
    for (const s of Object.keys(state?.contacts ?? {})) {
      if (s === surface || skip.includes(s)) continue;
      const oc = getContact(state, s, term);
      if (oc) return { jid: oc.jid, name: oc.slug, surface: s };
    }
    return { error: `no chat matches "${term}" — E hasn't seen that chat id` };
  }
  const ownHits = narrowExact(fuzzyHits(state, surface, term, { skip }));
  if (ownHits.length === 1) {
    // Own surface wins; `alsoOn` lists surfaces with an exact same-named chat.
    const alsoOn = Object.keys(state?.contacts ?? {}).filter((s) => s !== surface && fuzzyHits(state, s, term, { skip }).some((h) => h.exact));
    return alsoOn.length ? { ...ownHits[0], surface, alsoOn } : { ...ownHits[0], surface };
  }
  if (ownHits.length > 1) return { error: `"${term}" matches ${ownHits.length}: ${ownHits.slice(0, 6).map((h) => listed(state, surface, h)).join(', ')} — be more specific` };
  const rawCross = [];
  for (const s of Object.keys(state?.contacts ?? {})) {
    if (s === surface) continue;
    for (const h of fuzzyHits(state, s, term, { skip })) rawCross.push({ ...h, surface: s });
  }
  const crossHits = narrowExact(rawCross);
  if (!crossHits.length) return { error: `no chat matches "${term}" — try the exact name or its @jid` };
  if (crossHits.length > 1) return { error: `"${term}" matches ${crossHits.length}: ${crossHits.slice(0, 6).map((h) => listed(state, h.surface, h, ` (${h.surface})`)).join(', ')} — be more specific` };
  return crossHits[0];
}
// The target of /msg and `send`: exact only (name, slug, "Group/topic" or id), never a fuzzy single hit.
// Several exact matches, or only similar names, give `choices` (at most MAX_CHOICES, `more` = the rest) and
// pick nothing. `accept` limits what is offered, so unreachable chats are not listed; a single exact hit is
// returned regardless and the caller refuses it. `not` = the chat the line came from, never offered.
export const MAX_CHOICES = 9;
export function resolveChoose(state, term, { skip = [], accept = null, not = null } = {}) {
  const q = surfaceQualifier(state, term);
  const rest = q ? q.rest : String(term ?? '').trim();
  if (q && skip.includes(q.surface)) return { error: `${q.surface} chats are not /msg targets` };
  const surfaces = (q ? [q.surface] : Object.keys(state?.contacts ?? {})).filter((s) => !s.includes('@') && !skip.includes(s));
  for (const surface of surfaces) {
    const c = getContact(state, surface, String(term).trim()) ?? getContact(state, surface, rest);
    if (c) return { jid: c.jid, name: c.slug, surface };
  }
  if (q && (/^-?\d+(\/\d+)?$/.test(rest) || /[@!]|:beeper/.test(rest))) return { error: `no chat matches "${term}" — ${q.surface} has no chat with that id (E hasn't seen it)` };
  const all = surfaces.flatMap((surface) => fuzzyHits(state, surface, rest, { skip }).map((h) => ({ ...h, surface })));
  const exact = all.filter((h) => h.exact);
  if (exact.length === 1) return { jid: exact[0].jid, name: exact[0].name, surface: exact[0].surface };
  const pool = (exact.length ? exact : all).filter((h) => h.jid !== not && (!accept || accept(h.jid, state.contacts[h.surface][h.jid])));
  if (!pool.length) return { error: `no chat matches "${term}" — name the chat exactly, or give its id` };
  return { choices: pool.slice(0, MAX_CHOICES).map(({ exact: _e, ...h }) => h), more: Math.max(0, pool.length - MAX_CHOICES), error: `"${term}" names no single chat` };
}
// Numbered choices. `paste` adds the target to repeat the command with.
export function choiceLines(state, choices, { more = 0, paste = false } = {}) {
  const target = (c) => {
    const slug = state?.contacts?.[c.surface]?.[c.jid]?.slug;
    const named = slug ? `${c.surface}:${/\s/.test(slug) ? `"${slug}"` : slug}` : null;
    return named && resolveChoose(state, named).jid === c.jid ? named : c.jid;
  };
  const lines = choices.map((c, i) => `${i + 1}. ${listed(state, c.surface, c)} (${c.surface})${paste ? ` → ${target(c)}` : ''}`);
  return more > 0 ? [...lines, `…and ${more} more: name the chat exactly`] : lines;
}
// For a caller that cannot be asked back (a being's `send`, a signed-in connector).
export const choiceRefusal = (state, r) => `¿which chat? ${r.error}. Ask the operator which, then repeat with one of these targets:\n${choiceLines(state, r.choices, { more: r.more, paste: true }).join('\n')}`;

// Never a /msg or heartbeat `to:` target: chatbox visitors, a being's own conversation, voice connectors.
export const MSG_SKIP_SURFACES = ['http', 'agent', 'mcp'];
// Is `being` a resident of the entry (the gate for /msg and a heartbeat's `to:`)?
export function answersIn(entry, being) {
  return !!being && residentsOf(entry).some((b) => b.toLowerCase() === String(being).toLowerCase());
}

// Primary contacts across surfaces, newest first by `recencyOf(surface, slug, entry) → ms`.
export function recentContacts(state, { limit = 10, offset = 0, recencyOf } = {}) {
  const rows = [];
  for (const surface of Object.keys(state?.contacts ?? {})) {
    // Keys with '@' are legacy JIDs of an unmigrated state, not surfaces.
    if (surface.includes('@')) continue;
    for (const [jid, entry] of Object.entries(state.contacts[surface] ?? {})) {
      if (!entry || entry.aliasOf || !entry.slug) continue;
      const recency = recencyOf ? Number(recencyOf(surface, entry.slug, entry)) || 0 : 0;
      rows.push({ surface, jid, slug: entry.slug, pushedName: entry.pushedName || entry.slug, entry, recency });
    }
  }
  rows.sort((a, b) => b.recency - a.recency);
  const start = Math.max(0, offset);
  return rows.slice(start, start + Math.max(0, limit));
}

function _findByslug(state, surface, slug) {
  const bucket = state.contacts?.[surface] ?? {};
  for (const [jid, entry] of Object.entries(bucket)) {
    if (entry?.aliasOf || isForkEntry(entry)) continue;   // a fork shares its parent's slug
    if (entry?.slug === slug) return { primaryJid: jid, entry };
  }
  return null;
}

// The console's home is a room: surface `room`, chat id `lobby`. The shell is only the transport into it.
export const LOBBY_SLUG = 'lobby';
// Surfaces whose slug is a pure function of the chat id, never re-slugged from a title: rooms (the typed name,
// so /rooms finds it), agents (the folder is the being's address) and mcp connectors.
// ('shell','main') maps to the lobby for a profile not yet migrated (setup/move-rooms-out-of-conversations.mjs).
export function fixedSlugFor(surface, jid) {
  if (surface === 'room' || surface === 'agent') return sanitizeName(jid) || null;
  if (surface === 'mcp' && String(jid).startsWith('mcp:')) return sanitizeSlug(String(jid).slice(4)) || null;
  return (surface === 'shell' && jid === 'main') ? LOBBY_SLUG : null;
}

// Idempotent. Returns { state, jid, slug, entry, surface, isNew, changed }, jid being the primary's.
export function ensureContact(state, surface, jid, ctx = {}) {
  assertPathSafeSurface(surface, 'ensureContact');
  if (!jid) return { state, surface, jid: null, slug: null, entry: null, isNew: false, changed: false };

  const fixed = fixedSlugFor(surface, jid);

  const prevBucket = state.contacts?.[surface] ?? {};
  const nextBucket = { ...prevBucket };
  const next = { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };

  // 1. Known JID, directly or as an alias.
  const resolved = _resolveByJid(state, surface, jid);
  if (resolved) {
    const cur = resolved.entry;
    // Through an alias, ctx.pushedName is the aliased chat's name: never rename the primary with it.
    const viaAlias = resolved.primaryJid !== jid;
    let changed = false;
    let patch = cur;
    // A fixed slug replaces a stored one. The old folder is left alone.
    if (fixed && cur.slug !== fixed) {
      patch = { ...patch, slug: fixed };
      changed = true;
    }
    // A /split fork follows its parent's slug.
    const parentSlug = isForkEntry(cur) ? _resolveByJid(state, surface, cur.parent_chat)?.entry?.slug : null;
    if (parentSlug && cur.slug !== parentSlug) {
      patch = { ...patch, slug: parentSlug };
      changed = true;
    }
    if (!viaAlias && ctx.pushedName && cur.pushedName !== ctx.pushedName) {
      patch = { ...patch, pushedName: ctx.pushedName };
      changed = true;
    }
    const _wantPath = conversationPathOf(surface, patch.slug);
    if (patch.conversation_path !== _wantPath) { patch = { ...patch, conversation_path: _wantPath }; changed = true; }
    // The slug follows the chat's current title. A rename keeps the thread. The caller moves the folder.
    let renamedFrom = null, renamedTo = null;
    const cap = _capOf(surface);
    const title = sanitizeSlug(ctx.pushedName, cap) || sanitizeSlug(cur.pushedName, cap) || String(cur.slug ?? '').replace(LEGACY_SUFFIX, '');
    let refused = null;
    if (!viaAlias && !fixed && !isForkEntry(cur) && title) {
      // ctx.uniqueTitle (http): a rename onto another chat's folder keeps the current one.
      let wanted = _slugFor(state, surface, resolved.primaryJid, title);
      // ctx.folderHeld(slug, ids): a folder on disk holds another chat.
      if (ctx.folderHeld && wanted !== cur.slug) {
        const ids = chatIdsOf(state, surface, resolved.primaryJid), own = String(cur.slug).toLowerCase();
        wanted = _slugFor(state, surface, resolved.primaryJid, title, (s) => s.toLowerCase() !== own && ctx.folderHeld(s, ids));
      }
      const held = ctx.uniqueTitle === true && surface === 'http' && wanted !== cur.slug && title.toLowerCase() !== String(cur.slug).toLowerCase() && _slugHolder(state, surface, title, resolved.primaryJid);
      const candidate = held ? cur.slug : wanted;
      if (held) refused = { title, holder: held[0] };
      if (candidate !== cur.slug) {
        renamedFrom = cur.slug;
        renamedTo = candidate;
        changed = true;
      }
    }
    if (changed) nextBucket[resolved.primaryJid] = patch;
    const out = renamedTo ? reslug(next, surface, resolved.primaryJid, renamedFrom, renamedTo) : next;
    const entry = changed ? out.contacts[surface][resolved.primaryJid] : cur;
    return {
      state: changed ? out : state,
      surface,
      jid: resolved.primaryJid,
      slug: entry.slug,
      entry,
      isNew: false,
      changed,
      renamedFrom,
      renamedTo,
      ...(refused ? { refused } : {}),
    };
  }

  // 2. New JID: an alias of the chat with the same title if that one was first seen within the window,
  //    else a conversation of its own.
  const baseSlug = sanitizeSlug(ctx.pushedName, _capOf(surface))
    || sanitizeSlug(ctx.slugHint, _capOf(surface))
    || 'contact';
  // Never merge two nameless chats, two http chats (a title can repeat) or a ctx.ownChat (a contact's 1:1).
  const holder = !fixed && ctx.ownChat !== true && surface !== 'http' && baseSlug !== 'contact' && _slugHolder(state, surface, baseSlug, jid);
  const same = holder && holder[1].slug.replace(LEGACY_SUFFIX, '') === baseSlug ? holder[0] : null;
  const seen = same ? _firstSeenMs(same, holder[1], ctx.firstSeenOf) : null;
  if (seen != null && (ctx.now ?? Date.now()) - seen <= MERGE_WINDOW_MS) {
    nextBucket[jid] = { aliasOf: holder[0] };
    return { state: next, surface, jid: holder[0], slug: holder[1].slug, entry: holder[1], isNew: false, changed: true };
  }
  // ctx.uniqueTitle (http): a title another chat holds refuses this chat; nothing is created.
  const taken = ctx.uniqueTitle === true && !fixed && surface === 'http' && _slugHolder(state, surface, baseSlug, jid);
  if (taken) return { state, surface, jid, slug: null, entry: null, isNew: false, changed: false, refused: { title: baseSlug, holder: taken[0] } };
  const candidateSlug = fixed || _slugFor(state, surface, jid, baseSlug, ctx.folderHeld ? (s) => ctx.folderHeld(s, chatIdsOf(state, surface, jid)) : undefined);

  // 3. A new contact.
  const entry = {
    slug: candidateSlug,
    conversation_path: conversationPathOf(surface, candidateSlug),
    home_dir: homeDirMsys(),
    pushedName: ctx.pushedName ?? '',
    // seed: first fields of a new conversation only
    ...(_obj(ctx.seed) ? ctx.seed : {}),
  };
  nextBucket[jid] = entry;
  // needsFirstSeen: a same-title holder whose first-seen time the caller may know.
  return { state: next, surface, jid, slug: candidateSlug, entry, isNew: true, changed: true, ...(same && seen == null ? { needsFirstSeen: same } : {}) };
}

// Takes a JID or a slug; patches the primary entry. Unknown: the state unchanged.
export function patchContact(state, surface, jidOrSlug, patch) {
  assertPathSafeSurface(surface, 'patchContact');
  const prevBucket = state.contacts?.[surface] ?? {};
  const byJid = _resolveByJid(state, surface, jidOrSlug);
  if (byJid) {
    const nextBucket = { ...prevBucket, [byJid.primaryJid]: { ...byJid.entry, ...patch } };
    return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
  }
  const bySlug = _findByslug(state, surface, jidOrSlug);
  if (bySlug) {
    const nextBucket = { ...prevBucket, [bySlug.primaryJid]: { ...bySlug.entry, ...patch } };
    return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
  }
  return state;
}

// patchContact follows aliasOf, so it cannot create or clear an alias; these work on the raw key.

// Makes `jid` an alias of `primaryJid`, replacing its entry. `extra` sits beside aliasOf (e.g. `transcript`,
// the side room's title, which names its log).
export function aliasContact(state, surface, jid, primaryJid, extra = {}) {
  assertPathSafeSurface(surface, 'aliasContact');
  if (!jid || !primaryJid) return state;
  const prevBucket = state.contacts?.[surface] ?? {};
  const nextBucket = { ...prevBucket, [jid]: { aliasOf: primaryJid, ...extra } };
  return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
}

// A /split fork: its own entry and thread in its parent's folder (same slug), with parent_chat and its own log
// transcript-<transcript>.md. A /split entry without `transcript` has a folder of its own and is not one.
export function isForkEntry(entry) {
  return !!entry && !entry.aliasOf && !!entry.parent_chat && typeof entry.transcript === 'string' && !!entry.transcript;
}
// The key also keeps the fork's warm session apart from the parent's.
export function forkKeyOf(state, surface, jid) {
  const entry = state?.contacts?.[surface]?.[jid];
  return isForkEntry(entry) ? entry.transcript : null;
}
// No-op when the parent is unknown.
export function forkContact(state, surface, jid, parentJid, { pushedName = '', transcript } = {}) {
  assertPathSafeSurface(surface, 'forkContact');
  const parent = _resolveByJid(state, surface, parentJid);
  if (!jid || !parent || !transcript) return state;
  const { slug } = parent.entry;
  const entry = { slug, conversation_path: conversationPathOf(surface, slug), home_dir: homeDirMsys(), pushedName, parent_chat: parentJid, transcript };
  return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: { ...(state.contacts?.[surface] ?? {}), [jid]: entry } } };
}

// Removes a jid's own entry.
export function dropContact(state, surface, jid) {
  const prevBucket = state.contacts?.[surface];
  if (!prevBucket || !(jid in prevBucket)) return state;
  const nextBucket = { ...prevBucket };
  delete nextBucket[jid];
  return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
}

// A chat continuing under a new id (Telegram group → supergroup): the entry moves to `to` whole, side rooms
// follow, and moved_from keeps the old id. Unchanged if `from` is unknown or `to` exists.
export function moveChatId(state, surface, from, to) {
  const bucket = state?.contacts?.[surface];
  if (!bucket?.[from] || !to || bucket[to]) return state;
  const next = {};
  for (const [id, e] of Object.entries(bucket)) {
    if (id === from) next[to] = { ...e, moved_from: [...(e.moved_from ?? []), from] };
    else next[id] = e?.aliasOf === from ? { ...e, aliasOf: to } : e?.parent_chat === from ? { ...e, parent_chat: to } : e;
  }
  return { ...state, contacts: { ...state.contacts, [surface]: next } };
}

// The primary a jid is an alias of, or null.
export function aliasTargetOf(state, surface, jid) {
  return state.contacts?.[surface]?.[jid]?.aliasOf ?? null;
}

// The `transcript` key of an alias entry, or null (the caller then uses the short chat id).
export function aliasTranscriptKeyOf(state, surface, jid) {
  const entry = state.contacts?.[surface]?.[jid];
  return (entry && entry.aliasOf) ? (entry.transcript ?? null) : null;
}

// The chats whose transcripts one accum reads for `chatId`, itself first: a chat and its side groups
// (aliases marked `automatic: true`: same thread, own log). /join rooms and /split forks are other threads.
export function accumChatsOf(state, surface, chatId) {
  const bucket = state?.contacts?.[surface] ?? {};
  const own = bucket[chatId];
  const origin = !own ? null : own.aliasOf ? (own.automatic === true ? own.aliasOf : null) : chatId;
  if (!origin || !bucket[origin] || bucket[origin].aliasOf) return [chatId];
  const sides = Object.keys(bucket).filter((id) => bucket[id]?.aliasOf === origin && bucket[id].automatic === true);
  return [chatId, ...[origin, ...sides].filter((id) => id !== chatId)];
}

// A side room exists on both accounts under different ids. `mouth_chat` stores the second account's id on the
// alias (or /split) entry so it survives a restart. The mouth route has no surface, so these search all surfaces.

// { isAlias, mouthChat } for `chatId`.
export function aliasMouthInfo(state, chatId) {
  for (const bucket of Object.values(state?.contacts ?? {})) {
    const entry = bucket?.[chatId];
    if (entry?.aliasOf || entry?.parent_chat) return { isAlias: true, mouthChat: entry.mouth_chat ?? null };
  }
  return { isAlias: false, mouthChat: null };
}

// Returns the same state object when nothing changed, so the caller skips the write.
export function setAliasMouthChat(state, chatId, mouthChatId) {
  if (!chatId || !mouthChatId) return state;
  for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
    const entry = bucket?.[chatId];
    if (!entry?.aliasOf && !entry?.parent_chat) continue;
    if (entry.mouth_chat === mouthChatId) return state;
    const nextBucket = { ...bucket, [chatId]: { ...entry, mouth_chat: mouthChatId } };
    return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
  }
  return state;
}

// Merges fields into entry.agents.<being>, keeping the others.
export function patchBeing(state, surface, jidOrSlug, being, fields) {
  const entry = _entryByJidOrSlug(state, surface, jidOrSlug) ?? {};
  const ovr = _obj(_obj(entry.agents)?.[being]);
  const patch = { agents: { ...entry.agents, [being]: { ...ovr, ...fields } } };
  return patchContact(state, surface, jidOrSlug, patch);
}

// Removes entry.agents.<being> outright (a merge cannot), so getBeing reads present: false. Drops an empty `agents`.
export function deleteBeing(state, surface, jidOrSlug, being) {
  const entry = _entryByJidOrSlug(state, surface, jidOrSlug);
  if (!entry) return state;
  const nextAgents = { ...entry.agents };
  delete nextAgents[being];
  const patch = { agents: Object.keys(nextAgents).length ? nextAgents : undefined };
  return patchContact(state, surface, jidOrSlug, patch);
}

// Records a new thread for a being. `extra`: more fields stamped with it (identityFeedHash).
export function recordThread(state, surface, jidOrSlug, threadId, nowIso = nowIsoString(), being, extra = {}) {
  return patchBeing(state, surface, jidOrSlug, being, { threadId, threadCreatedAt: nowIso, identityInjectedAt: nowIso, ...extra });
}

function _entryByJidOrSlug(state, surface, jidOrSlug) {
  const byJid = _resolveByJid(state, surface, jidOrSlug);
  if (byJid) return byJid.entry;
  return _findByslug(state, surface, jidOrSlug)?.entry ?? null;
}

// Per file, not per dir: a seeded profile copy must not shadow a newer shipped layer.
const resolveRoomLayerFile = (name) =>
  preferNewer(join(ROOM_TEMPLATE_PROFILE_DIR, name), join(ROOM_TEMPLATE_SHIPPED_DIR, name));

async function _readFileOr(fp, fallback = '') {
  try { return await readFile(fp, 'utf8'); } catch { return fallback; }
}

// The profile's identity file for `name` ('egpt' when blank), or null.
export function resolveIdentityFile(name) {
  const safe = sanitizeSlug(name || 'egpt') || 'egpt';
  const p = join(IDENTITIES_PROFILE_DIR, `${safe}.md`);
  return existsSync(p) ? p : null;
}

// The one layer a persona's own file replaces.
const IDENTITY_SLOT = '00-identity.md';

// Every NN-*.md in either template dir, ordered by number.
function _listRoomLayerFiles() {
  const seen = new Set();
  for (const dir of [ROOM_TEMPLATE_PROFILE_DIR, ROOM_TEMPLATE_SHIPPED_DIR]) {
    let names = [];
    try { names = readdirSync(dir); } catch { names = []; }
    for (const n of names) if (/^\d+-.+\.md$/i.test(n) && !isSyncArtifact(n)) seen.add(n);
  }
  return [...seen].sort((a, b) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b));
}

// The layers in feed order, [{ file, text }]; feeding and seeding both read this. The persona's file replaces
// only 00-identity: the other layers, 10-actions above all, apply to every being.
async function _identityLayers(name) {
  const idFile = resolveIdentityFile(name);
  const files = _listRoomLayerFiles();
  const layers = [];
  for (const file of files) {
    layers.push({ file, text: await _readFileOr(file === IDENTITY_SLOT && idFile ? idFile : resolveRoomLayerFile(file)) });
  }
  // With no 00-identity slot in the template, the persona's file still leads.
  if (idFile && !files.includes(IDENTITY_SLOT)) layers.unshift({ file: IDENTITY_SLOT, text: await _readFileOr(idFile) });
  return layers;
}

// What goes into directives/: all but the identity, which is only fed in context.
const _sharedLayers = (layers) => layers.filter(({ file }) => file !== IDENTITY_SLOT);

// All an access_level `reader` being gets: layers that name nothing internal. An allowlist, so a new layer
// stays out until someone judges it.
export const PUBLIC_LAYERS = Object.freeze(['10-actions.md', '40-rules.md']);
const _publicLayers = (layers) => layers.filter(({ file }) => file === IDENTITY_SLOT || PUBLIC_LAYERS.includes(file));

// Writes the shared layers into <room>/directives/, so a being confined to its folder can reread them.
// Writes a layer when missing or different (`overwrite`: even when identical), so hand edits are replaced;
// the old copy goes to directives/.bak/. A `<file>.local` beside a card keeps it from being touched.
// `publicOnly` also removes the non-public cards. Never throws; returns the filenames written.
export async function seedIdentityLayers(room, name, { io = {}, overwrite = false, publicOnly = false } = {}) {
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const mkdirFn = io.mkdir ?? mkdir;
  const unlinkFn = io.unlink ?? unlink;
  const wrote = [];
  const statFn = io.stat ?? stat;
  const existsFn = async (p) => { try { await statFn(p); return true; } catch { return false; } };
  const readOrNull = async (p) => { try { return await readFileFn(p, 'utf8'); } catch { return null; } };
  try {
    const shared = _sharedLayers(await _identityLayers(name));
    const layers = publicOnly ? _publicLayers(shared) : shared;
    const dir = room.directivesDir;
    // Creates the room's whole tree here, where the card naming those folders is written.
    await room.ensureTree({ io: { mkdir: mkdirFn } });
    for (const { file, text } of layers) {
      if (!text.trim()) continue;
      const fp = join(dir, file);
      if (await existsFn(`${fp}.local`)) continue;
      const existing = await readOrNull(fp);
      if (existing === text) { if (!overwrite) continue; }
      else if (typeof existing === 'string') {                        // replacing a different copy: keep it
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        await mkdirFn(room.directivesBakDir, { recursive: true });
        await writeFileFn(join(room.directivesBakDir, `${file}.${stamp}`), existing, 'utf8');
      }
      await writeFileFn(fp, text, 'utf8');
      wrote.push(file);
    }
    // A public desk holds no card its being is not fed.
    if (publicOnly) {
      for (const { file } of shared.filter((l) => !layers.includes(l))) {
        try { await unlinkFn(join(dir, file)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
      }
    }
  } catch (e) { console.error(`!! seedIdentityLayers(${room?.baseDir?.() ?? '?'}): ${e?.message ?? e}`); }
  return wrote;
}

// The filenames a fresh seed writes (/rooms delete tells an untouched room by them).
export async function skeletonIdentityFiles(name = 'egpt') {
  const layers = _sharedLayers(await _identityLayers(name));
  return new Set(layers.filter(({ text }) => text.trim()).map(({ file }) => file));
}

// {{dotted.key}} in a card is filled from config; a line with a placeholder that resolves to nothing is dropped,
// so a card never names what this node has not configured.
const PLACEHOLDER = /\{\{([\w.]+)\}\}/g;
export function fillCardPlaceholders(text, config = {}) {
  const lookup = (k) => k.split('.').reduce((o, part) => (o == null ? o : o[part]), config);
  const resolves = (line) => [...line.matchAll(PLACEHOLDER)]
    .every((m) => { const v = lookup(m[1]); return v != null && String(v).trim() !== ''; });
  return String(text ?? '')
    .split('\n')
    .filter((line) => !PLACEHOLDER.test(line) ? true : (PLACEHOLDER.lastIndex = 0, resolves(line)))
    .map((line) => line.replace(PLACEHOLDER, (_, k) => String(lookup(k))))
    .join('\n');
}

export async function readIdentityFeed(name, config = {}, { publicOnly = false } = {}) {
  const layers = await _identityLayers(name);
  const raw = (publicOnly ? _publicLayers(layers) : layers).map(({ text }) => text.trim()).filter(Boolean).join('\n\n');
  return fillCardPlaceholders(raw, config);
}

// The auto-mode layer, profile or shipped, whichever is newer. '' when absent.
export async function readAutoModeLayer() {
  const profile = join(SKELETONS_PROFILE_DIR, 'auto-mode.md');
  const shipped = join(SKELETONS_SHIPPED_DIR, 'auto-mode.md');
  return (await _readFileOr(preferNewer(profile, shipped))).trim();
}

// The file is slimmer than memory: pushedName becomes the comment on the chat id's line, slug is recovered from
// conversation_path, and timestamps live in stats. parse() restores pushedName and slug.
// readonly, threadId and mode are dead flat keys, dropped for good (top level only, so beings' blocks survive),
// as are leftover entry[<being>] blocks, recognized by their keys since the name is not known.
const _SLIM_DROP = new Set(['slug', 'pushedName', 'firstSeenAt', 'threadCreatedAt', 'identityInjectedAt', 'threadCwd', 'readonly', 'threadId', 'mode']);
const _pathBasename = (p) => String(p ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '';

// What serialize writes, plus the jid→name map for the key comments.
function _slim(state) {
  const src = state && typeof state === 'object' ? state : emptyState();
  const names = {};
  const outContacts = {};
  for (const [surface, bucket] of Object.entries(src.contacts ?? {})) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) { outContacts[surface] = bucket; continue; }
    const outBucket = {};
    for (const [jid, entry] of Object.entries(bucket)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.aliasOf) { outBucket[jid] = entry; continue; }
      const slim = {};
      for (const [k, v] of Object.entries(entry)) {
        if (_SLIM_DROP.has(k)) continue;
        if (k !== 'agents' && _isLegacyBeingBlock(v)) continue;
        slim[k] = v;
      }
      if (slim.conversation_path == null) slim.conversation_path = conversationPathOf(surface, entry.slug);
      if (slim.home_dir == null) slim.home_dir = homeDirMsys();
      outBucket[jid] = slim;
      if (entry.pushedName) names[`${surface}\0${jid}`] = String(entry.pushedName).replace(/[\r\n]+/g, ' ');
    }
    outContacts[surface] = outBucket;
  }
  return { slimState: { ...src, contacts: outContacts }, names };
}

export function serialize(state) { return _yaml(_slim(state)); }

function _yaml({ slimState, names }) {
  const doc = new YAML.Document(slimState);
  const contactsNode = doc.get('contacts');
  if (contactsNode && contactsNode.items) {
    for (const surfPair of contactsNode.items) {
      const surface = String(surfPair.key.value ?? surfPair.key);
      const bucketNode = surfPair.value;
      if (!bucketNode || !bucketNode.items) continue;
      for (const pair of bucketNode.items) {
        const jid = String(pair.key.value ?? pair.key);
        const nm = names[`${surface}\0${jid}`];
        if (nm) pair.key.comment = ' ' + nm;
      }
    }
  }
  return doc.toString({ lineWidth: 100 });
}

export function parse(text) {
  if (!text || !text.trim()) return emptyState();
  const doc = YAML.parseDocument(text);
  const obj = doc.toJS() ?? {};
  if (!obj || typeof obj !== 'object') return emptyState();
  if (!obj.contacts || typeof obj.contacts !== 'object') { obj.contacts = {}; return obj; }
  // A name or slug still stored as a key wins over the derived one, except that a comment overrides pushedName.
  const contactsNode = doc.get('contacts');
  const commentByJid = {};
  if (contactsNode && contactsNode.items) {
    for (const surfPair of contactsNode.items) {
      const surface = String(surfPair.key.value ?? surfPair.key);
      const bucketNode = surfPair.value;
      if (!bucketNode || !bucketNode.items) continue;
      for (const pair of bucketNode.items) {
        const jid = String(pair.key.value ?? pair.key);
        const c = pair.value?.commentBefore ?? pair.key.comment ?? null;
        if (c != null) commentByJid[`${surface}\0${jid}`] = String(c).trim();
      }
    }
  }
  _hydrate(obj.contacts, (surface, jid) => commentByJid[`${surface}\0${jid}`]);
  return obj;
}

function _hydrate(contacts, nameOf) {
  for (const [surface, bucket] of Object.entries(contacts)) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    for (const [jid, entry] of Object.entries(bucket)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.aliasOf) continue;
      const nm = nameOf(surface, jid);
      if (typeof entry.pushedName !== 'string' || (nm != null)) entry.pushedName = nm ?? entry.pushedName ?? '';
      if (typeof entry.slug !== 'string' || !entry.slug) entry.slug = _pathBasename(entry.conversation_path);
    }
  }
}

// parse(serialize(state)) without YAML: JSON drops undefined as YAML does, and names come back trimmed.
function _stored({ slimState, names }) {
  const obj = JSON.parse(JSON.stringify(slimState));
  _hydrate(obj.contacts, (surface, jid) => names[`${surface}\0${jid}`]?.trim());
  return obj;
}

// A room's per-being state is stored in config/rooms.yaml and an agent's in config/agents.yaml; reading merges
// them in, so callers see one state object. Cached while the file is unchanged; each read gets its own copy.
const _parseFile = (text) => (text == null ? emptyState() : parse(text));
export async function readState(yamlPath, { cache = statCache } = {}) {
  let state;
  try {
    state = structuredClone(await cache.read(yamlPath, _parseFile));
  } catch (e) {
    // Only a missing file is silent: a silent fallback on a parse error would hide the loss of the registry.
    if (e?.code !== 'ENOENT') {
      console.error(`!! readState(${yamlPath}): ${e?.stack ?? e?.message ?? e}`);
    }
    state = emptyState();
  }
  const withRooms = await mergeRoomBeings(state, { path: roomsPathBeside(yamlPath) });
  return mergeAgentBeings(withRooms, { path: agentsPathBeside(yamlPath) });
}

// Atomic (temp file, then rename). Room and agent blocks go to their own files and are stripped from this one.
// The cache is filled with what a re-read would parse; the rename keeps the temp file's stat.
let _tmpSeq = 0;
export async function writeState(yamlPath, state, { cache = statCache } = {}) {
  const roomed = await persistRoomBeings(state, { path: roomsPathBeside(yamlPath) });
  const routed = await persistAgentBeings(roomed, { path: agentsPathBeside(yamlPath) });
  await mkdir(dirname(yamlPath), { recursive: true });
  const slim = _slim(routed);
  const tmp = `${yamlPath}.tmp-${process.pid}-${Date.now()}-${++_tmpSeq}`;
  await writeFile(tmp, _yaml(slim), 'utf8');
  const written = await stat(tmp);
  await replaceFile(tmp, yamlPath);
  cache.put(yamlPath, written, _stored(slim), _parseFile);
}

// Old JID-keyed conversations.json to a slug-keyed state (not the surface-nested shape), merging rows that
// share a customName. Returns { state, migrated, jids } or null. Only tests call it.
export function migrateJsonToYaml(jsonMap) {
  if (!jsonMap || typeof jsonMap !== 'object') return null;
  const state = emptyState();
  let totalJids = 0;
  for (const [jid, row] of Object.entries(jsonMap)) {
    if (!row || typeof row !== 'object') continue;
    totalJids++;
    const slug = (
      sanitizeSlug(row.customName)
      || sanitizeSlug(row.pushedName)
      || `contact_${sanitizeSlug(jid).slice(0, 12)}`
    );
    if (!state.contacts[slug]) {
      state.contacts[slug] = {
        personality: 'default',
        threadId: null,
        threadCreatedAt: null,
        identityInjectedAt: null,
        pushedName: row.pushedName ?? '',
        jids: [],
      };
    }
    state.contacts[slug].jids.push(jid);
    if (row.pushedName && !state.contacts[slug].pushedName) {
      state.contacts[slug].pushedName = row.pushedName;
    }
    if (row.customNameSource) state.contacts[slug].customNameSource = row.customNameSource;
  }
  return { state, migrated: Object.keys(state.contacts).length, jids: totalJids };
}

import { readdirSync } from 'node:fs';

export function nowIsoString(d = new Date()) {
  return d.toISOString();
}

// Legacy numeric `at` (ms) → ISO, or null.
export function isoFromMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  try { return new Date(ms).toISOString(); } catch { return null; }
}
