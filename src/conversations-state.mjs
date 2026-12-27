// conversations-state.mjs — pure-logic module for @e's per-contact
// conversation registry.
//
// Per-contact (NOT per-JID) model: each human or group gets ONE
// contact entry, keyed by a slug (e.g., "diego", "premise-driven-bitcoin").
// Multiple WA JIDs can map to one contact (lid + phone-number form for
// the same person) — they all live in the entry's `jids` array, share
// one `threadId`.
//
// Operator (2026-05-19): registry is YAML for human readability, all
// timestamps ISO 8601.
//
// This file: pure functions only — no fs/io side effects EXCEPT in
// explicit read/write helpers at the bottom that take paths. Easy to
// test, easy to call from any host.

import { readFile, writeFile, mkdir, stat, rename, appendFile, readdir, unlink, lstat, rmdir, open } from 'node:fs/promises';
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

// This module lives in src/, but the SHIPPED asset dir (config/skeletons) sits at
// the PACKAGE ROOT — hence the '..' below. Holds for both the dev repo and the
// installed ~/bin/egpt (config/ is a package-root sibling in each). The profile dirs
// beside them use absolute EGPT_HOME, so they don't care.
const _here = dirname(fileURLToPath(import.meta.url));
// Identities are FLAT markdown files now (operator 2026-07-03: "identities are .md
// files not directories with a 00-file inside… an identity file 'egpt.md'"). A
// conversation's kickoff feed = its identity file + the SHARED actions + pointers + rules
// (the "room template", identity first, then the shared layers).
//   - identity: EGPT_HOME/config/agents/identities/<name>.md (profile) — an identity is a
//     property of the AGENT, so it lives under config/agents/ (operator 2026-09-10).
//   - shared layers: EVERY other NN-*.md in config/skeletons/room/ (the shipped set is
//     {10-actions,30-pointers,40-rules}.md, but the dir is ENUMERATED, not hardcoded —
//     operator 2026-07-25 — so an added 50-*.md feeds and seeds with no code change)
//     — the profile's seeded copy wins, the repo's shipped template is the fallback. The
//     ACTIONS layer (the emit-limbs grammar) is a spine contract, so it feeds for EVERY
//     being regardless of identity (operator 2026-07-06).
//   - `personality:` absent ⇒ 'egpt' (operator 2026-09-10). A name with no profile
//     identity file falls back to the room template's 00-identity.md (the shipped eGPT
//     default) — the safety net for a profile that has no agents/identities/<name>.md.
//     No back-read of the retired config/identities/ location, none of the repo root.
const IDENTITIES_PROFILE_DIR    = join(EGPT_HOME, 'config', 'agents', 'identities');
const ROOM_TEMPLATE_PROFILE_DIR = join(EGPT_HOME, 'config', 'skeletons', 'room');
const ROOM_TEMPLATE_SHIPPED_DIR = join(_here, '..', 'config', 'skeletons', 'room');
// The `mode: auto` operator-role instruction layer (a top-level skeleton, seeded
// copy-if-missing like the room template). Appended to an auto conversation's kickoff
// feed — NOT part of readIdentityFeed (which every conversation gets), so it reaches
// ONLY auto chats. Profile-seeded copy wins; the repo's shipped file is the fallback.
const SKELETONS_PROFILE_DIR     = join(EGPT_HOME, 'config', 'skeletons');
const SKELETONS_SHIPPED_DIR     = join(_here, '..', 'config', 'skeletons');
// Canonical location of the per-contact YAML registry (operator 2026-07-03: MOVED under
// config/). Exported so daemon + slashes + tools all agree. The registry sits OUTSIDE the
// per-conversation dirs so conversation-e (cwd-locked to its own slug dir) can't read it.
export const CONV_YAML_PATH = join(EGPT_HOME, 'config', 'conversations.yaml');

// Surfaces are OPEN (operator ruling): any network Beeper bridges is its own
// surface — no whitelist, no fixed list here. What DOES need guarding is that a
// surface string becomes a raw PATH SEGMENT (room-core.mjs ConversationRoom.baseDir
// joins EGPT_HOME/conversations/<surface>/<slug> — it sanitizes the slug but not
// the surface), so a hostile surface ('../../etc', 'a/b') must never reach a join()
// unchecked. sanitizeSlug already rejects/rewrites exactly those characters, so a
// surface that ISN'T already in its own sanitized form is unsafe — throw rather
// than silently rewrite it (a legit surface name never needs rewriting).
function assertPathSafeSurface(surface, fnName) {
  if (!surface || sanitizeSlug(surface) !== surface) {
    throw new Error(`${fnName}: unsafe surface "${surface}"`);
  }
}

// Per-conversation directory. Each contact gets its own folder; that
// folder is the only filesystem location conversation-e is given
// access to via --cwd / --add-dir. Layout:
//
//   ~/.egpt/conversations/<surface>/<slug>/
//     transcript.md                ← per-thread play-script log (Room.transcriptPath; transcript.<node>.md with sync on)
//     daily-YYYY-MM-DD.md (opt)    ← optional daily summaries written by @e
//     media/                       ← per-chat media downloads
//     directives/NN-*.md           ← copies of the SHARED room template layers E was fed
//                                    (actions/pointers/rules — never the identity, which is
//                                    fed in context only), so a cwd-confined E can re-consult
//                                    them (seedIdentityLayers)
//
// Surface separation lets WA / TG / Signal / shell each be backed up,
// wiped, or moved without touching the others. Pre-2026-05-21 the
// layout was a flat conversations/<slug>/ (everything WA) — see
// migrateToSurfaceLayout() for the one-shot migration.
export function slugDir(surface, slug) {
  assertPathSafeSurface(surface, 'slugDir');
  // A conversation IS a Room (GENOME §2.5): delegate the path to the
  // ConversationRoom implementation so this root and the rooms root share ONE
  // tree definition. Byte-identical to the legacy formula (Phase 0c). The
  // surface check stays here (the Room API is permissive; slugDir's contract is
  // to reject path-unsafe surfaces).
  return Room.forChat(surface, slug).baseDir();
}
export function slugTranscriptPath(surface, slug) {
  assertPathSafeSurface(surface, 'slugTranscriptPath');
  return Room.forChat(surface, slug).transcriptPath;
}

// Archive the FINISHED thread's transcript so the new one starts empty (operator 2026-07-25:
// "there must be a new transcript if thread-id changes"). Its home is the fresh moment — the
// brainpool's no-thread branch, BEFORE the new thread writes anything — because that is when
// the thread changes, whatever changed it (a deleted threadId, /agents reset <handle>, a
// dead session).
//
// WHICH id: the one the file itself names in its front matter (transcript-meta.parseFrontMatter),
// not the registry's — the registry's is exactly what was just removed. Destination is the
// Room's own transcriptsDir; the tree is created through Room.ensureTree, the ONE owner of it.
//
// GUARD — roll ONLY when transcript.md exists AND names a thread_id. If a turn throws before
// recordThread stores the new session the NEXT turn is fresh again, and by then transcript.md is
// the NEW thread's: un-stamped, so this is a no-op instead of shredding it.
// NEVER CLOBBERS: a taken archive name takes the next `-N` suffix (an archive is a record; the
// fresh-transcript guarantee must not cost an older one).
// NEVER THROWS (like seedIdentityLayers): a failed archive logs and the turn continues — losing
// a reply because a file move failed is worse than a missing archive. Returns the archive path,
// or null when it did not roll.
//
// THE REPLACEMENT: the retiring header is carried forward MINUS its thread — same conversation,
// new thread — so the fresh transcript still says who it is with. It cannot be left to the next
// append: after a roll the next append is the fresh turn's REPLY line, which writes no front
// matter, so a rename-only roll would leave transcript.md un-stamped forever and unable to roll
// again. thread_id is dropped, not carried, so the guard above holds until stampThreadId lands
// the new one.
//
// SIDE-ROOM LOGS RIDE ALONG (operator 2026-10-03, /join side-rooms): a /join side-room keeps its
// OWN per-surface log transcript-<key>.md beside transcript.md in this one shared folder (see
// Room.transcriptPathFor). Those alias logs share the conversation's ONE thread, so a changed
// thread retires them too — each is archived beside the main file as <thread_id>--<key>.md (same
// never-clobber -N suffix) and reset the same way, keyed off the MAIN file's thread_id (the alias
// logs may carry no front matter of their own). The alias roll is WALLED OFF in its own try/catch:
// the main roll and this function's return (the main dest, or null) are byte-identical to before
// for every caller — a side-room that can't be filed is left behind, never failing the main roll.
// `keep` (2026-10-23): thread ids the file must NOT roll away from — another being's live thread.
// `key` (2026-10-26): a /split fork's own transcript-<key>.md rolls alone. A side-room log stamped
// with another thread (a fork's) is not rolled with the main file.
// SYNC ON (2026-12-12): this node's own files only, archived as transcripts/transcript[-<key>].<node>.<yymmddhhmm>.md
// (rotation time, the node's zone — Room.transcriptArchiveBase); another node's transcript.<node>.md is never touched.
export async function rollTranscript(surface, slug, { io = {}, keep = null, key = null, now = Date.now } = {}) {
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const renameFn = io.rename ?? rename;
  const readdirFn = io.readdir ?? readdir;
  const room = Room.forChat(surface, slug);
  const src = room.transcriptPathFor(key);   // the Room's own getter — transcript.md without a key
  try {
    let text = null;
    try { text = await readFileFn(src, 'utf8'); } catch { return null; }   // no transcript yet → nothing to roll
    const head = parseFrontMatter(text ?? '');
    const id = sanitizeSlug(head.thread_id ?? '');
    if (!id) return null;                                                  // un-stamped → the guard
    if (keep?.has(String(head.thread_id))) return null;                    // names another being's live thread
    const taken = async (p) => { try { return (await readFileFn(p, 'utf8')) != null; } catch { return false; } };
    // Pick a never-clobbering archive path for `<base>.md`: a taken name takes the next `-N`
    // suffix; 99 archives of one base → null (leave it alone). ONE picker, so the main file and
    // every side-room alias file below disambiguate identically.
    const at = now();
    const archiveDest = async (k) => {
      const base = room.transcriptArchiveBase(k, at, id);
      let dest = `${base}.md`;
      for (let n = 2; n <= 99 && await taken(dest); n++) dest = `${base}-${n}.md`;
      return (await taken(dest)) ? null : dest;
    };
    const dest = await archiveDest(key);
    if (!dest) return null;                                                // 99 archives of one name: leave it alone
    await room.ensureTree({ io: { mkdir: io.mkdir ?? mkdir } });
    await renameFn(src, dest);
    await writeFileFn(src, renderFrontMatter({ ...head, thread_id: null }), 'utf8');
    if (key) return dest;
    // ALSO roll every side-room alias log (transcript-<key>.md) in this folder, keyed off the SAME
    // thread_id. Walled off so it can never change `dest` (already final) or the return value.
    try {
      let names = [];
      try { names = await readdirFn(room.baseDir()); } catch { names = []; }
      for (const name of names) {
        const key = sideTranscriptKey(name);
        if (key == null) continue;                                         // the main file, transcripts/, another node's files
        const aliasSrc = room.transcriptPathFor(key);                      // the Room's own getter — the file readdir named
        let aliasText = '';
        try { aliasText = (await readFileFn(aliasSrc, 'utf8')) ?? ''; } catch { continue; }   // vanished mid-roll → skip
        const own = parseFrontMatter(aliasText).thread_id;
        if (own && String(own) !== String(head.thread_id)) continue;      // a fork's log: its own thread
        const aliasDest = await archiveDest(key);
        if (!aliasDest) continue;                                          // 99 archives of this alias → leave it
        await renameFn(aliasSrc, aliasDest);
        await writeFileFn(aliasSrc, renderFrontMatter({ ...parseFrontMatter(aliasText), thread_id: null }), 'utf8');
      }
    } catch (e) { console.error(`!! rollTranscript aliases(${surface}/${slug}): ${e?.message ?? e}`); }
    return dest;
  } catch (e) { console.error(`!! rollTranscript(${surface}/${slug}): ${e?.message ?? e}`); return null; }
}

// Stamp the transcript with the thread it belongs to — the WRITE side of the key rollTranscript
// reads (operator 2026-07-26: the chat id and the thread id are two different static keys).
// Called from the ONE place a new session is recorded (brainpool → recordThread): a transcript
// is born at INGESTION, before any thread exists, so `thread_id` can only be filled once the
// turn mints one. Everything else in the block is left exactly as written — the block is
// re-rendered through renderFrontMatter from what parseFrontMatter read, never hand-edited.
//
// A MISSING file gets a block of its own: the same expression covers it (no header → no fields
// to keep), so a transcript that somehow starts without one can still name its thread and roll.
// Idempotent: the same id already stamped rewrites nothing — this rewrites a file the appenders
// are appending to, so it runs exactly once per thread.
// NEVER THROWS (like rollTranscript / seedIdentityLayers): a failed stamp logs and the turn
// continues. Returns true when it wrote.
export async function stampThreadId(surface, slug, threadId, { io = {}, key = null } = {}) {
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const id = String(threadId ?? '').trim();
  if (!id) return false;
  const src = Room.forChat(surface, slug).transcriptPathFor(key);
  try {
    let text = '';
    try { text = (await readFileFn(src, 'utf8')) ?? ''; } catch { text = ''; }   // no transcript yet → the block is born here
    const head = parseFrontMatter(text);
    if (head.thread_id === id) return false;
    await writeFileFn(src, renderFrontMatter({ ...head, thread_id: id }) + stripFrontMatter(text), 'utf8');
    return true;
  } catch (e) { console.error(`!! stampThreadId(${surface}/${slug}): ${e?.message ?? e}`); return false; }
}

// Render a path msys-style: C:\Users\user → /c/Users/user (drive-letter lowercased,
// backslashes → forward slashes). Pure; an already-posix or UNC path is left alone.
// Used for the self-describing `home_dir` + the absolute-fallback conversation_path.
export function toMsysPath(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  const m = s.match(/^([A-Za-z]):\/(.*)$/);
  return m ? `/${m[1].toLowerCase()}/${m[2]}` : s;
}

// The user home rendered msys-style — the default `home_dir` stamped on every entry.
export function homeDirMsys() {
  return toMsysPath(homedir());
}

// Per-entry STORED conversation path (operator 2026-07-02): home-relative and INCLUDING
// the profile dir name — `<profile>/conversations/<surface>/<slug>` — paired with
// `home_dir` so each conversation is INDIVIDUALLY RELOCATABLE (move a folder + rewrite the
// two keys). RESOLUTION still runs through EGPT_HOME/slugDir (readers unchanged); this is a
// self-describing POINTER, not the resolver (a later feature may honor per-entry overrides
// — intent only, not built here). When EGPT_HOME is not under the user home (a non-standard
// install), it can't be expressed home-relative, so we fall back to the absolute msys path.
export function conversationPathOf(surface, slug) {
  const abs = slugDir(surface, slug);
  const rel = relative(homedir(), abs);
  if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) {
    return rel.split(/[\\/]/).join('/');
  }
  return toMsysPath(abs);
}

// Deterministic engine defaults (operator 2026-07-02: "don't do 'null means inherit the
// login default' — make it deterministic"). A type def that omits model/effort resolves to
// these CONCRETE values instead (brainpool.mjs), every turn — ONE source so a mis-specified
// type still runs something deterministic rather than "whatever the login default is today".
export const DETERMINISTIC_MODEL = 'sonnet';
export const DETERMINISTIC_EFFORT = 'high';

// The canonical explicit allowed_tools list (operator 2026-07-03: "list tools
// explicitly" + "better to reject 'all'"). egpt never ships, defaults to, or writes
// `allowed_tools: all` — this is the fallback when a type omits allowed_tools. Defined
// in the tool-args leaf (src/claude-args.mjs), re-exported here so existing importers
// (brainpool, commands) keep their path. A literal 'all' is REJECTED at the spawn
// boundary — coerced to this list, never a bypass/full grant.
export { DEFAULT_ALLOWED_TOOLS, READONLY_ALLOWED_TOOLS } from './claude-args.mjs';

// The per-surface stats ROOT (operator 2026-07-04). stats used to live INSIDE
// conversations/<surface>/<slug>/ — the warm claude process's CONFINED cwd, which is the
// being's OWN writable sandbox: its file tools can read, tamper with, or race the spine's
// bookkeeping there. Stats are SPINE-owned records, so they must sit OUTSIDE the being's
// writable space — under state/ (the same root as spine.pid / alive.txt / ingest/, built
// the same way: join(EGPT_HOME, 'state', <name>)), a location no conversation's
// --cwd/--add-dir grant ever reaches.
export function statsDir(surface) {
  return join(EGPT_HOME, 'state', 'stats', surface);
}

// The per-CHAT stats file under state/stats/<surface>/ (operator 2026-07-04: filenames must
// be HUMAN-READABLE — <chat display name>.yaml, not the opaque chat id). RESOLVES the current
// on-disk basename via resolveStatFilename, so it's async now (resolution reads the surface
// dir). Pass `name` (the chat display name) to compute the human basename; omit it for a read
// that only needs to LOCATE the file. Reader default is rename:false (locate-but-don't-move —
// only the live WRITERS self-heal a filename). Body chat_id is the identity anchor, so this
// finds the file even when it sits under a stale/renamed basename.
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

// Filename-safe key for a SENDER id (the per-contact stats file's basename). A sender id
// is a Matrix user id like "@anaprueba:beeper.com" or "10000000000011@lid" and is NEVER
// shortened (a user can live on another homeserver) — so it can carry ':' etc., invalid in
// a Windows filename component (< > : " / \ | ? * + control chars). NOT sanitizeSlug: that
// collapses illegal chars + whitespace runs to a single space, so "a:b" and "a b" would
// fuse into ONE file — lossy/colliding for a MACHINE key. Instead, a percent-style escape
// with '~' as the sentinel: escape a literal '~' FIRST (so real input can't forge an
// escape), then each illegal char -> '~' + its 2-hex code. Collision-free, deterministic,
// reversible, and human-readable enough ("@anaprueba:beeper.com" -> "@anaprueba~3abeeper.com").
const _WIN_ILLEGAL = /[<>:"/\\|?*\x00-\x1f]/g;
export function sanitizeStatKey(id) {
  return String(id ?? '')
    .replace(/~/g, '~7e')
    .replace(_WIN_ILLEGAL, (c) => '~' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

// Inverse of sanitizeStatKey — recovers the real (unsanitized) id from a stats filename's
// base. Safe because the escape is unambiguous: every escape is the literal '~' + exactly 2
// lowercase hex digits, and a real '~' in the input was itself escaped to '~7e' by
// sanitizeStatKey, so a single global pass fully reverses it. Used by the stats backfill to
// recover a contact file's real sender id from its sanitized filename.
export function unsanitizeStatKey(s) {
  return String(s ?? '').replace(/~([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// The stats FILENAME base for a KNOWN display name (operator 2026-07-04: filenames must be
// human-readable). Reuses sanitizeSlug (Windows-illegal→space, collapse whitespace, trim
// leading/trailing dot+space, reserved-device guard CON/PRN/…) with a ~120 cap — the first
// 40-cap cut real group names mid-word ('…esclavos del p.yaml', operator: "is this really the
// best we can do?"), and the Windows path budget is fine at 120. When a name still exceeds the
// cap, cut at a WORD BOUNDARY (the last space at/before the cap; a single spaceless token
// longer than the cap falls back to a hard cut), then re-run sanitizeSlug so a cut landing on
// a dot/space/reserved-name is re-trimmed (the same trick sanitizeSlug uses internally). Empty
// (name sanitizes to nothing) → '' so the caller falls back to the id-based base.
const STAT_NAME_CAP = 120;
export function sanitizeStatName(name) {
  const s = sanitizeSlug(name, Infinity);   // char rules only — the cap is applied below
  if (s.length <= STAT_NAME_CAP) return s;
  const cut = s.lastIndexOf(' ', STAT_NAME_CAP);
  return sanitizeSlug(cut > 0 ? s.slice(0, cut) : s.slice(0, STAT_NAME_CAP), Infinity);
}

// Shared name + name-change-history helper (operator 2026-07-04: NAME-FOLLOWS-RENAME). Given a
// stats body, an OBSERVED name, and the observation timestamp, returns the `{ name, former_names }`
// fields to SPREAD onto the merged body — ONE code path for both chat and contact files:
//   - observed name absent, or equal to the stored name → no change (returns the current fields
//     as-is so the spread is a no-op; the common per-message re-observation must NOT grow history).
//   - observed name differs from a PRIOR stored name → set name to the new value AND append the
//     OUTGOING (previous) name to former_names with `until` = the observation time (NOT a claim
//     about when the rename happened, just when it was NOTICED). A→B→A yields two entries.
//   - first-ever name (no prior stored) → just set name; not a transition, no history entry.
//   - former_names capped at `cap` (~20; renames are rare — a guard, not a feature), oldest
//     dropped on overflow.
//   - a RAW ID observed as the name (the entity's own `id`, or any bare Matrix id — what an
//     unresolved sender displays as) is not a rename: it never replaces a real name, and an
//     outgoing raw-id name is never recorded (2026-10-16: Rodz.yaml flapped Rodz ↔ raw id).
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
    if (hist.length > cap) hist = hist.slice(hist.length - cap);   // drop oldest on overflow
  }
  const out = { name };
  if (hist.length) out.former_names = hist;
  return out;
}

// A display name that is really an id: equal to the entity's own id, or a bare Matrix id
// (`@user:server`, `!room:server`).
const RAW_MATRIX_ID = /^[@!][^\s:]+:\S+$/;
export function isRawIdName(name, id) {
  return !!name && (name === id || RAW_MATRIX_ID.test(String(name)));
}

// Resolve the on-disk stats file for one logical entity (a chat or a contact) on a surface.
// FILENAMES are cosmetic/human-readable and may drift or collide; the file's BODY id (chat_id /
// sender_id) is the ONLY identity anchor, so resolution NEVER trusts a filename alone. Steps:
//   1. canonical = the sanitized name-based basename when a name is known, else the id-based
//      fallback (<chatId> for a chat — already filename-safe; sanitizeStatKey(senderId) for a
//      contact).
//   2. FAST PATH: canonical exists AND its body id == id → that's the file (no dir scan).
//   3. else SCAN the (small, flat, ~30-file) surface dir, reading each *.yaml's body id, to find
//      whichever file currently holds this id. This scan only runs on the miss/foreign path.
//   4. target = canonical, UNLESS canonical is occupied by a genuinely DIFFERENT entity (foreign
//      body id) → disambiguate with <name>-<idPart>.yaml (idPart = the raw chatId / the
//      sanitizeStatKey(senderId)).
//   5. when allowRename && the entity's file was found under a non-target basename → RENAME it to
//      the target (swallow-never-throw; a rename failure logs one line and keeps the found path).
// CRITICAL TRAP: a NAMELESS caller (name undefined/empty) must NEVER demote an already
// nicely-named file back to the id-only fallback — it LOCATES but never renames. Renaming only
// ever moves a file TOWARD a newly-*known*, better name. A read-only resolve (allowRename=false)
// likewise locates without moving. Returns { path, isNew, renamedFrom }.
export async function resolveStatFilename({ dir, idField, id, name, io = {}, rename: allowRename = true }) {
  const readFileFn = io.readFile ?? readFile;
  const readdirFn = io.readdir ?? readdir;
  const renameFn = io.rename ?? rename;                    // the module fs/promises rename
  const existsSyncFn = io.existsSync ?? existsSync;

  const idFallbackBase = idField === 'chat_id' ? String(id) : sanitizeStatKey(id);
  const sanitizedName = name ? sanitizeStatName(name) : '';
  const nameKnown = !!sanitizedName;
  const canonicalBase = nameKnown ? sanitizedName : idFallbackBase;
  const canonicalPath = join(dir, `${canonicalBase}.yaml`);

  const bodyIdOf = async (fp) => {
    try { return YAML.parse(await readFileFn(fp, 'utf8'))?.[idField] ?? null; } catch { return null; }
  };

  // FAST PATH: canonical is on disk and self-identifies as this entity.
  const canonicalExists = existsSyncFn(canonicalPath);
  if (canonicalExists && (await bodyIdOf(canonicalPath)) === id) {
    return { path: canonicalPath, isNew: false, renamedFrom: null };
  }
  // canonicalExists reaching here ⇒ occupied by a DIFFERENT/unstamped entity (foreign name).
  const canonicalForeign = canonicalExists;

  // SCAN the surface dir for whichever file currently carries this body id.
  let names = [];
  try { names = await readdirFn(dir); } catch { names = []; }
  let foundPath = null;
  for (const n of names) {
    if (!n.endsWith('.yaml')) continue;
    const fp = join(dir, n);
    if (fp === canonicalPath) continue;                    // already checked on the fast path
    if ((await bodyIdOf(fp)) === id) { foundPath = fp; break; }
  }

  // Brand-new entity: nothing on disk holds this id yet.
  if (!foundPath) {
    const targetBase = (nameKnown && canonicalForeign) ? `${sanitizedName}-${idFallbackBase}` : canonicalBase;
    return { path: join(dir, `${targetBase}.yaml`), isNew: true, renamedFrom: null };
  }

  // Found the entity under `foundPath`. A nameless caller (or a read-only resolve) returns the
  // CURRENT location untouched — never demote toward the id-only fallback, never move on read.
  if (!nameKnown || !allowRename) {
    return { path: foundPath, isNew: false, renamedFrom: null };
  }
  // Name known + rename enabled: move toward the canonical (or collision-disambiguated) name.
  const targetBase = canonicalForeign ? `${sanitizedName}-${idFallbackBase}` : canonicalBase;
  const targetPath = join(dir, `${targetBase}.yaml`);
  if (foundPath === targetPath) return { path: foundPath, isNew: false, renamedFrom: null };
  try {
    await renameFn(foundPath, targetPath);
    return { path: targetPath, isNew: false, renamedFrom: foundPath };
  } catch (e) {
    console.error(`!! resolveStatFilename rename(${foundPath} -> ${targetPath}): ${e?.message ?? e}`);
    return { path: foundPath, isNew: false, renamedFrom: null };   // rename failed → keep the found path
  }
}

// A CONVERSATION FOLDER BY CHAT ID, the way resolveStatFilename finds a stats file by its body id: the folder name is
// a title and drifts (a rename, another node's rename applied by sync), the transcript's front-matter chat_id does not.
const LIVE_TRANSCRIPT = /^transcript(\.[a-z0-9-]+)?\.md$/;   // transcript.md, transcript.<node>.md (room-core NODE_NAME_RE)
const ARCHIVED = /-archived-\d{10}$/;                            // a reset's archived copy, beside the live folder before 2026-08-15
function readHeadSync(path, bytes = 16384) {
  let fd;
  try { fd = openSync(path, 'r'); const buf = Buffer.alloc(bytes); return buf.toString('utf8', 0, readSync(fd, buf, 0, bytes, 0)); }
  catch { return ''; }
  finally { if (fd !== undefined) closeSync(fd); }
}
// The chat ids a folder's live transcripts name: `own` (this node's file), `others` (any other node's).
export function folderChatIds(dir) {
  const ownName = transcriptFile();
  const idOf = (name) => parseFrontMatter(readHeadSync(join(dir, name))).chat_id ?? null;
  let names = [];
  try { names = readdirSync(dir); } catch { return { own: null, others: [] }; }
  const others = names.filter((n) => n !== ownName && LIVE_TRANSCRIPT.test(n) && !isSyncArtifact(n)).map(idOf).filter(Boolean);
  return { own: names.includes(ownName) ? idOf(ownName) : null, others: [...new Set(others)] };
}
// The ids a transcript of this chat may name: its own, its former ones (moved_from), its aliases', its forks'.
export const chatIdsOf = (state, surface, jid) => new Set([jid, ...(state.contacts?.[surface]?.[jid]?.moved_from ?? []), ...Object.entries(state.contacts?.[surface] ?? {}).filter(([, e]) => e?.aliasOf === jid || e?.parent_chat === jid).map(([id]) => id)]);
// A chat id a live transcript in `dir` names that is not in `ids` (another chat's, e.g. arrived by sync), else null.
export function otherChatIn(dir, ids) {
  const { own, others } = folderChatIds(dir);
  return [own, ...others].find((x) => x && !ids.has(x)) ?? null;
}
// The folder under `dir` whose live transcript names one of `ids`, else null; this node's own transcript wins over another
// node's. Never a reset's archived copy, nor a name no slug could be; `skip(name)` → not taken.
export async function findChatFolder({ dir, ids, skip = () => false }) {
  let names;
  try { names = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return null; }
  const seen = names.filter((n) => !ARCHIVED.test(n) && sanitizeSlug(n, SLUG_MAX) === n && !skip(n)).map((n) => [n, folderChatIds(join(dir, n))]);
  return (seen.find(([, c]) => ids.has(c.own)) ?? seen.find(([, c]) => c.others.some((id) => ids.has(id))))?.[0] ?? null;
}

// (dir, chatId, node) → the live transcripts node `node` writes for the chat, in `dir` or any sibling folder (a folder's
// name may differ between nodes): transcript.<node>.md, a side group's transcript-<name>.<node>.md, by the chat_id in
// each one's head, or, an older file with none, by that node's own conversations.yaml (stateOf(node), as sync.knowledge
// shares it). One walk per surface and node, kept everyMs: a caller that polls costs no more.
export function createTranscriptsOf({ now = Date.now, everyMs = 60_000, stateOf = async () => null } = {}) {
  const walks = new Map();   // `${root}\0${node}` → { at, files: Promise<Map<chatId, path[]>> }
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

// The per-CONTACT stats file under state/stats/<surface>/ — one file per sender holding that
// sender's rollup ACROSS ALL chats on the surface. Named by the sender's push name / number
// when known (operator 2026-07-04), else the sanitized sender id. Async resolver — see statsPath.
export async function contactStatsPath(surface, senderId, { name, io = {}, rename = false } = {}) {
  const { path } = await resolveStatFilename({ dir: statsDir(surface), idField: 'sender_id', id: senderId, name, io, rename });
  return path;
}

const STATS_HEADER = '# per-chat stats (spine-written — do not edit)\n';
const CONTACT_STATS_HEADER = '# per-contact cross-chat stats (spine-written — do not edit)\n';

// Merge migrated lifecycle facts into an existing stats object WITHOUT clobbering content
// already there (create-or-merge): scalars fill only when absent; `threads:` is unioned by
// id (existing order kept, new ids appended). Pure — the caller owns the fs.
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

// Append a thread to stats.threads: when its id isn't already the LATEST (the branch
// mirror: a changed threadId appends, the old id stays; the same id is a no-op). Pure.
export function mergeThreadIntoStats(stats, thread) {
  const out = { ...(stats && typeof stats === 'object' ? stats : {}) };
  const threads = Array.isArray(out.threads) ? out.threads.slice() : [];
  const last = threads[threads.length - 1];
  if (last && last.id === thread.id) return { stats: out, changed: false };
  threads.push(thread);
  out.threads = threads;
  return { stats: out, changed: true };
}

// Write-serialization for a stats entity (operator 2026-07-03): appendThreadStat (awaited in a
// brainpool turn) and recordMemberStat (fired fire-and-forget on EVERY received message) both
// read-merge-write the SAME chat file, so two overlapping writes could race and lose one's
// read-before-write delta. Chain each write behind the previous one, turning last-writer-wins
// into read-after-write. Keyed by a STABLE LOGICAL key `${surface}:${kind}:${id}` (operator
// 2026-07-04), NOT the file path: once a filename can change mid-write (a rename this very write
// triggers), two racers keyed by path — one resolving pre-rename, one post — would land on
// DIFFERENT chains and reintroduce the lost-update race. The whole resolve+read+merge+rename+write
// critical section runs inside ONE serializeStatsWrite(logicalKey) per entity.
const _statsWriteChains = new Map();
function serializeStatsWrite(key, task) {
  const prev = _statsWriteChains.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);                // run regardless of the prior write's outcome
  _statsWriteChains.set(key, next.catch(() => {}));  // a rejection must not poison the chain
  return next;
}
// Settles once every stats write queued so far has landed (a shutdown awaits it before the profile goes).
export async function statsSettled() {
  for (;;) {
    const pending = [..._statsWriteChains.values()];
    await Promise.all(pending);
    const now = [..._statsWriteChains.values()];
    if (now.length === pending.length && now.every((p, i) => p === pending[i])) return;
  }
}

// mutateState(writeState, task): serializes conversations.yaml's read-modify-write
// critical sections so two concurrent first-turn-style mutations (contacts.resolve's
// ensureContact, brainpool's recordThread) can't interleave and lose
// one write. `task` is the caller's WHOLE load→mutate→write closure — wrapping only the
// write would still lose updates, since both racers would already have read the same
// stale state before either writes. Keyed by the `writeState` FUNCTION REFERENCE (not the
// file path): boot.mjs builds exactly one loadState/writeState pair per process and hands
// the same references to every consumer, so they land in one chain automatically; an
// in-memory test's own fake pair gets its own chain, so existing tests need no changes.
// Reuses the same keyed-serializer spine.mjs's turn queue is built on (src/serial-by-key.mjs)
// rather than a second hand-rolled chain like serializeStatsWrite's.
const _serializeConvState = makeSerialByKey();
export function mutateState(writeState, task) {
  return _serializeConvState(writeState, task);
}

// Effectful mirror of a freshly-minted thread into the per-chat stats file
// (state/stats/<surface>/<chatId>.yaml — the branchable history). Injectable io + statsDirOf
// so it's testable in-memory; NEVER fatal (the state write is the durable record — a stats
// hiccup must not break a reply). Returns whether it wrote. Called by the brainpool right
// where it records a new session. Serialized per file (serializeStatsWrite) so it never
// races recordMemberStat on the same file.
export async function appendThreadStat(surface, chatId, thread, { io = {}, statsDirOf = statsDir } = {}) {
  const key = `${surface}:chat:${chatId}`;
  return serializeStatsWrite(key, async () => {
    const readFileFn = io.readFile ?? readFile;
    const writeFileFn = io.writeFile ?? writeFile;
    const mkdirFn = io.mkdir ?? mkdir;
    const dir = statsDirOf(surface, chatId);
    // Nameless caller (this path carries no chat display name): resolve WITHOUT demoting an
    // already-nicely-named file back to the id-only base (the correctness trap) — locate the
    // chat's file by body chat_id, or the id-only base for a brand-new chat, never renaming.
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

// Merge one received message's sender into stats.members[senderId] = { name?, count,
// last_seen } (count++, last_seen = isoTs) — the per-member counter contracts §3.1 mandates.
// `name` (operator 2026-07-04: member entries were raw ids, unreadable) is a DISPLAY field
// only — the id stays the key: set/refreshed when the event carries senderName, the existing
// name kept when it doesn't, and never invented (a member who never spoke with a name has no
// name key at all). No per-member former_names — kept simple per the operator. Pure; a no-op
// (returns stats unchanged) when senderId is falsy.
export function mergeMemberIntoStats(stats, senderId, isoTs, senderName) {
  if (!senderId) return stats;
  const out = { ...(stats && typeof stats === 'object' ? stats : {}) };
  const members = { ...(out.members && typeof out.members === 'object' ? out.members : {}) };
  const prev = members[senderId] && typeof members[senderId] === 'object' ? members[senderId] : {};
  const { name: _n, count: _c, last_seen: _l, ...metrics } = prev;   // the per-message metrics ride along
  const name = (senderName && !(prev.name && isRawIdName(senderName, senderId))) ? senderName : prev.name;
  members[senderId] = {
    ...(name ? { name } : {}),   // name first — the human label leads the entry
    count: (Number(prev.count) || 0) + 1,
    last_seen: isoTs,
    ...metrics,
  };
  out.members = members;
  return out;
}

// ── PER-MEMBER MESSAGE METRICS (operator 2026-10-16) — structural, on every message, no AI. ──
// Running sums + counts so every average is exact; the derived fields are recomputed on write.
//   burst:    consecutive messages by one sender, nobody else in between, each ≤ BURST_GAP_MS
//             after the previous one. msgs_per_burst high + avg_len low = "many short".
//   response: a message following a DIFFERENT sender's in the same chat within
//             RESPONSE_WINDOW_MS. 6 h spans a working half-day (meetings, lunch) and stops
//             overnight silences — a new conversation, not a reply — from swamping the mean.
// Timed by the message's own timestamp (ev.msgTs; ev.ts is the arrival clock on Beeper).
export const BURST_GAP_MS = 2 * 60_000;
export const RESPONSE_WINDOW_MS = 6 * 3600_000;
// style: bursty = ≥ 2 messages per burst and avg_len < 60; long = ≤ 1.3 per burst and
// avg_len ≥ 150; else mixed. Only from STYLE_MIN_MESSAGES on.
export const STYLE_MIN_MESSAGES = 10;
const LINK = /https?:\/\/|\bwww\./i;
const MEDIA_LINES = new RegExp(MEDIA_LINE.source, 'gm');

// What one event says about the message, off the event alone (pure). null = not a message
// (a reaction or an edit: those still bump `count`, as before; a voice note's arrival line:
// the note is counted once, by its transcription line).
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
    // The sender-account copy of a human send: ms precision = a Beeper client, whole seconds =
    // the WhatsApp app (measured 2026-10-16). Our own output (fromNode) is not a client.
    via: (ev.isSender && ev.fromNode == null && msgTs != null) ? (msgTs % 1000 ? 'beeper' : 'app') : null,
  };
}

// The metric delta one message adds for `senderId`, read against the chat as it stood before
// it (pure). null = this chat already counted this message id for this sender.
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

// Add a delta to a member (or contact) entry and recompute the derived fields. Pure.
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

// Merge one received message into a per-CONTACT stats object — a FLAT { count, last_seen,
// name?, former_names? } (NOT nested under a members: map like the per-chat file, since the
// file is already scoped to ONE sender): count++, last_seen bumped every time; `name` set/
// refreshed ONLY when the event actually carries one (never invented/backfilled from nothing),
// with a name CHANGE appending the outgoing name to former_names via the shared name-history
// helper. Pure.
export function mergeContactIntoStats(existing = {}, isoTs, name, { id } = {}) {
  const out = { ...(existing && typeof existing === 'object' ? existing : {}) };
  out.count = (Number(out.count) || 0) + 1;
  out.last_seen = isoTs;
  Object.assign(out, mergeNameHistory(existing, name, isoTs, { id }));
  return out;
}

// Effectful per-message member counter into state/stats/<surface>/<chatId>.yaml (contracts
// §3.1: every received message passes to the stats collector). Same read-merge-write shape
// as appendThreadStat and serialized with it per file; NEVER fatal (a stats hiccup must not
// touch the message path). Returns whether the CHAT file wrote — false (chat file untouched)
// on a falsy senderId, matching mergeMemberIntoStats' no-op.
//
// ALSO rolls this sender up into its own per-CONTACT file (state/stats/<surface>/<sanitized
// senderId>.yaml — cross-chat totals). Different path → its OWN serializeStatsWrite chain
// (the two never block each other, each is race-safe internally); its own try/catch, added
// as an internal step that does NOT change the return contract (existing tests assert the
// chat-file write's `true`). `senderName`, when present on the event, sets/refreshes name.
//
// `ev` (the InboundEvent) adds the per-member message metrics above to both files. A message
// this chat already counted for this sender (same id — a second install/account delivering the
// same event) returns false and touches neither file. A raw-id name never renames a file.
export async function recordMemberStat(surface, chatId, senderId, isoTs, { io = {}, statsDirOf = statsDir, senderName, chatName, ev = null } = {}) {
  if (!senderId) return false;
  const dir = statsDirOf(surface, chatId);
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const mkdirFn = io.mkdir ?? mkdir;
  const facts = messageFacts(ev);
  let delta = null;
  let duplicate = false;

  // ── per-CHAT file: member counter + NAME-FOLLOWS-RENAME on the chat display name. ──
  // Serialized by the stable LOGICAL key (surface:chat:chatId), NOT the file path — the
  // filename can change mid-write (a rename this write triggers), and two racers keyed by path
  // would land on different chains and lose an update. Resolve + read + merge + rename + write
  // all run inside this ONE critical section per chat.
  const chatKey = `${surface}:chat:${chatId}`;
  const wrote = await serializeStatsWrite(chatKey, async () => {
    // Resolve WITH the chat name so the file lands at / renames toward its human basename. A
    // name change renames the file HERE, before the read below reads the moved file's still-old
    // bytes — so mergeNameHistory can diff the outgoing (old) name against the observed one.
    const { path: fp } = await resolveStatFilename({ dir, idField: 'chat_id', id: chatId, name: chatName, io, rename: !isRawIdName(chatName, chatId) });
    let existing = {};
    try { existing = YAML.parse(await readFileFn(fp, 'utf8')) ?? {}; } catch { /* none / unreadable → fresh */ }
    if (facts) {
      delta = messageDelta(existing, senderId, facts);
      if (!delta) { duplicate = true; return false; }
    }
    const stats = mergeMemberIntoStats(existing, senderId, isoTs, senderName);   // member entry carries the sender's display name
    if (delta) {
      stats.members[senderId] = { ...addMetrics(stats.members[senderId], delta), ...(facts.id != null ? { last_id: facts.id } : {}) };
      if (facts.at != null && !(Date.parse(existing.last_msg?.at) > facts.at)) stats.last_msg = { sender_id: senderId, at: new Date(facts.at).toISOString() };
    }
    // first_seen (operator 2026-11-19: "the date of first transcribes"): set by the chat's first
    // recorded message, never moved. A file that already counts members predates it and gets none.
    if (existing.first_seen == null && existing.members == null) stats.first_seen = isoTs;
    Object.assign(stats, mergeNameHistory(existing, chatName, isoTs, { id: chatId }));   // chat name + former_names
    const withId = { chat_id: chatId, ...stats };
    try {
      await mkdirFn(dir, { recursive: true });
      await writeFileFn(fp, STATS_HEADER + YAML.stringify(withId), 'utf8');
      return true;
    } catch (e) { console.error(`!! recordMemberStat(${surface}/${chatId}): ${e?.message ?? e}`); return false; }
  }).catch((e) => { console.error(`!! recordMemberStat(${surface}/${chatId}): ${e?.message ?? e}`); return false; });
  if (duplicate) return false;

  // ── per-CONTACT file: flat cross-chat rollup + NAME-FOLLOWS-RENAME on the sender push name. ──
  // Own logical key (surface:contact:senderId) → its own chain (never blocks the chat file);
  // non-fatal (a rollup hiccup must not touch the message path). `senderName`, when present,
  // sets/refreshes name and drives the human filename.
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
  }).catch(() => {});   // per-contact roll-up is non-fatal — never break the message path
  return wrote;
}

// ── AGENT USAGE (operator 2026-10-16) — one entry per finished or failed turn, never cost. ──
// Per chat: `agents.<being>` and `agent_users.<user>.agents.<being>`. Per being across chats:
// state/stats/beings/<being>.yaml (+ `users.<user>`). `beings/` is not a surface, so it never
// collides with a chat file — state/stats/agent/<scope>.yaml is the `agent` surface's chats.
export function beingStatsDir() {
  return join(EGPT_HOME, 'state', 'stats', 'beings');
}
const BEING_STATS_HEADER = '# per-being cross-chat agent usage (spine-written — do not edit)\n';
const TURN_TOKENS = ['tokens_in', 'tokens_out', 'cache_read', 'cache_write'];

// t = { at, ms, error, usage?: {tokens_in, tokens_out, cache_read, cache_write}, model?, bgStarted? }. Pure.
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

// Who a turn is attributed to: the sender of the message that opened it, else `system:<cause>`
// (heartbeat, background, relay) or bare `system`.
export function turnUser(ev) {
  if (ev?.senderId) return { id: ev.senderId, ...(ev.senderName ? { name: ev.senderName } : {}) };
  return { id: ev?.cause ? `system:${ev.cause}` : 'system' };
}

const nameFirst = (name, entry) => {
  const { name: _old, ...rest } = entry;
  return name ? { name, ...rest } : entry;
};

// Effectful: the turn into the chat file (same chain as the member collector and the thread
// mirror) and into the being's rollup. NEVER fatal; true when both wrote.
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

// state/folder-moves/: a journal entry <id>.json per folder move (contacts.resolve), a merge's <id>/dropped/ beside it.
// Node-local, outside the synced tree; src/tools/folder-moves-undo.mjs reads it.
export const FOLDER_MOVES_DIR = join(EGPT_HOME, 'state', 'folder-moves');
export const folderMoveId = (ms, surface, chatId) => `${new Date(ms).toISOString().replace(/[-:.]/g, '')}-${surface}-${sanitizeStatKey(chatId)}`;

const moverFs = (io) => ({ rename: io.rename ?? rename, lstat: io.lstat ?? lstat, readdir: io.readdir ?? readdir, mkdir: io.mkdir ?? mkdir, rmdir: io.rmdir ?? rmdir, readFile: io.readFile ?? readFile });
const lstatOr = (f, p) => f.lstat(p).catch((e) => { if (e?.code === 'ENOENT') return null; throw e; });
const sha256Of = async (f, p) => createHash('sha256').update(await f.readFile(p)).digest('hex');
const isDir = (s) => s.isDirectory() && !s.isSymbolicLink();

// THE folder mover (contacts.resolve). Onto a free name: a rename. Onto an existing folder: a merge, files never mixed — the
// same path in both is the same file, the newer copy keeps the name (a tie: the target's) and the other stays in the journal
// dir. The source goes whole into `stage` first, so a folder a process holds fails (EBUSY) before anything moves, and what
// stays there is its skeleton and its losing copies (`dropped`), which restoreSlugDir renames back; a losing target copy goes
// to displaced/ beside it. `refuse(folderChatIds(target))` → a reason: refused. Throws; a merge failing midway is put back
// first. → { kind: none|rename|merge, from, to, stage, moved, dropped, clashes }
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

// Undo renameSlugDir's report: a rename moves back whole; a merge renames its stage back to the source, then moves each
// moved entry back, and a target copy it displaced back to its name. Checks first, touching nothing on a refusal: the source
// exists again, an entry is gone, a moved or kept copy changed since. `dryRun`: the checks alone.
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

// Append a rename record into the conversation folder (operator 2026-06-14:
// "renames can be logged in conversation folder"). One line per rename, so the
// folder carries its own naming history. Best-effort — never throws into a
// dispatch/migration path.
export function renameLogLine(from, to, reason = '') {
  return `${new Date().toISOString()}  ${from}  →  ${to}${reason ? `  (${reason})` : ''}\n`;
}
export async function appendRenameLog(room, from, to, reason = '') {
  try { await appendFile(room.renamesLogPath, renameLogLine(from, to, reason), 'utf8'); }
  catch (e) { console.error(`!! appendRenameLog(${room?.baseDir?.() ?? '?'}): ${e?.message ?? e}`); }
}

// Pre-surface-layout slug dir — used only inside the legacy migration
// chain that operates on the flat ~/.egpt/conversations/<slug>/ shape.
// Once migrateToSurfaceLayout has run, callers use slugDir(surface, slug)
// for the new ~/.egpt/conversations/<surface>/<slug>/ shape.
function _legacySlugDir(slug) {
  return join(EGPT_HOME, 'conversations', sanitizeSlug(slug));
}

// system-e shared dir. All operator-DM contacts with personality='system'
// (WA Self DM, TG operator-bot-DM, future surfaces) share ONE conversation
// thread and ONE transcript file living here. Operator (2026-05-21):
// "system-e is a same conversation thread" across surfaces — distinct from
// per-chat conversation-e which stays surface-scoped under whatsapp/, etc.
export const SYSTEM_SLUG_DIR = join(EGPT_HOME, 'conversations', '_system', 'system-e');

// Shared system-e thread state — sits at the YAML root, sibling to
// `contacts:`. All system-personality dispatches read from / write to here
// instead of the per-contact threadId field.
//
//   system_thread:
//     threadId: <claude session id>
//     threadCreatedAt: <iso>
//     identityInjectedAt: <iso>
//     threadCwd: <override path; usually null = homedir>
export function getSystemThread(state) {
  return state?.system_thread ?? null;
}
export function setSystemThread(state, patch) {
  return { ...(state ?? {}), system_thread: { ...(state?.system_thread ?? {}), ...patch } };
}

// Per-JID media directory the bridge writes to (unchanged; for
// permissioning purposes we add it to conversation-e's --add-dir set).
export function jidMediaDir(jid) {
  const sanitized = String(jid ?? '').replace(/@/g, '_').replace(/[^A-Za-z0-9_.-]/g, '_');
  return join(EGPT_HOME, 'media', sanitized);
}

// Best-effort reverse of claude-code's project-dir sanitization.
//
// Claude-code derives the project-dir name from cwd by mapping `\`,
// `/`, `:`, `.`, AND `_` ALL to `-`. That's many-to-one — an output
// dash could have come from any of them — so the reverse is
// fundamentally ambiguous. This function tries the obvious case
// (drive letter prefix, slash-only) but is NOT reliable when cwd
// contained `.`, `_`, or other chars that sanitize to `-`.
//
// Returns: the resolved cwd matched against `candidateCwds` when
// possible (preferred), or a heuristic guess otherwise.
//
// Callers should treat the return as a hint, not ground truth.
// The previous implementation hard-mapped every `-` to `/` and
// produced paths like `C:/Users/user//egpt/conversations/premise/driven/bitcoin/e/2605211611`
// for the cwd `C:/Users/user/.egpt/conversations/premise_driven_bitcoin_e-2605211611`
// — totally broken. Surface-layout migration now invalidates
// threadIds instead of relying on this recovery path.
export function reverseSanitizeCwd(projectDir, candidateCwds = []) {
  if (!projectDir || typeof projectDir !== 'string') return null;

  // If the host provided a list of known cwds (e.g., from the
  // conversations registry), find one whose claude-sanitized form
  // matches the project-dir. This is the only reliable reverse.
  for (const cwd of candidateCwds) {
    if (_legacyProjectName(cwd) === projectDir) return cwd;
  }

  // Fallback heuristic: drive-letter unambiguously maps to 'X--'.
  // The rest is unreliable, but we attempt it for the simplest case
  // (cwd with no `.` or `_`). Callers should verify the resulting
  // path exists on disk before trusting it.
  const winMatch = projectDir.match(/^([A-Za-z])--(.+)$/);
  if (winMatch) {
    return `${winMatch[1]}:/${winMatch[2].replace(/-/g, '/')}`;
  }
  if (projectDir.startsWith('-')) {
    return '/' + projectDir.slice(1).replace(/-/g, '/');
  }
  return null;
}

// WHERE CLAUDE CODE FILES A CWD — its sessions and its auto-memory/ — at <root>/<cwd sanitized>, the root being a
// boxed thread's own store (sandbox-cli-session.jsonlStoreDirOf) or, with no thread, ~/.claude/projects. Today's CLI
// maps every non-alphanumeric char to '-' (over 200 chars: cut, + '-' + a hash); older ones only `\ / : . _`, and
// their dirs are still on disk, so isOf takes both. Case-blind except on linux. The one place for this math
// (contacts.resolve's memory-follows-rename, src/claude-memory.mjs, tools/claude-memory-repair.mjs).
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

// Scan ~/.claude/projects/*/<threadId>.jsonl. Returns { projectDir, cwd }
// or null when not found anywhere. BY ID, never by the folder name (operator
// 2026-09-24): the folder is named after the cwd, the cwd is the Room, and the
// Room carries the group's name, which changes; the id does not. `projectsRoot`
// points the same scan at another CLI root - a boxed thread's own store,
// ~/.egpt-jsonl/<threadId>/projects (migration 0026) - or at a test fixture.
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

// Detect whether the on-disk state uses the new JID-keyed shape.
// JID-keyed entries always have '@' in the key; slug-keyed never do.
function _isJidKeyed(state) {
  const keys = Object.keys(state?.contacts ?? {});
  return keys.length > 0 && keys[0].includes('@');
}

// New shape detection: top-level keys under contacts: are surface names, not
// JIDs. The migration migrateToSurfaceLayout() converts JID-keyed →
// surface-nested. Empty state counts as surface-layout (avoids re-running the
// migration when nothing's there yet). Surfaces are open (no fixed list), so
// this can't check membership in one — but a surface-bucket key never
// contains '@' and a legacy JID key always does (same test _isJidKeyed uses,
// inverted), which is all "is this the new shape" ever needed.
function _isSurfaceLayout(state) {
  const keys = Object.keys(state?.contacts ?? {});
  if (keys.length === 0) return true;
  return keys.every(k => !k.includes('@'));
}

// ── State shape ─────────────────────────────────────────────────────────────

// emptyState() returns the empty registry.
export function emptyState() {
  return { contacts: {} };
}

// ── Slug uniqueness ────────────────────────────────────────────────────────

// A '-yymmddhhmm' UTC stamp. Slugs carried it (firstSeen) until 2026-11-19; archives still do.
export function slugSuffix(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  // UTC — stable across operator's TZ changes; not the local clock.
  const yy = String(d.getUTCFullYear() % 100).padStart(2, '0');
  const MM = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const HH = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return yy + MM + dd + HH + mm;
}
export function hasSlugSuffix(slug) {
  return /-\d{10}$/.test(String(slug ?? ''));
}

// A slug is the sanitized title (operator 2026-11-19). Chats are found by id, so a time suffix bought
// no safety and named one chat differently on each node.
const LEGACY_SUFFIX = /-\d{10}$/;

// The other chat on the surface holding `slug`, as [jid, entry]: case-insensitive (NTFS/APFS folders
// are). A legacy `<title>-<yymmddhhmm>` holds its bare title, so an established chat keeps it over a newcomer.
function _slugHolder(state, surface, slug, jid) {
  const want = slug.toLowerCase();
  return Object.entries(state.contacts?.[surface] ?? {}).find(([id, e]) => id !== jid && e?.slug && !e.aliasOf && !isForkEntry(e)
    && [e.slug, e.slug.replace(LEGACY_SUFFIX, '')].some((s) => s.toLowerCase() === want));
}
const _slugHeld = (state, surface, slug, jid) => !!_slugHolder(state, surface, slug, jid);

// A second id of the same chat arrives seconds after the first (dual-identity inbound): within this
// window of the holder's first sighting, a new id with its exact title is an alias of it.
const MERGE_WINDOW_MS = 60_000;
// When a chat was first seen (ms): what the caller knows (contacts.resolve: its own record, else
// the chat's stats first_seen), else the stamp a legacy slug encodes. null when unknown.
function _firstSeenMs(jid, entry, firstSeenOf) {
  const m = /-(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(entry.slug);
  return firstSeenOf?.(jid) ?? (m ? Date.UTC(2000 + +m[1], m[2] - 1, +m[3], +m[4], +m[5]) : null);
}

// `base`, or when another chat holds it, `base-<tail of the chat id>`: 6 letters/digits, more while
// taken. The tail, not the head: every Telegram supergroup id starts `tg:-100`. A server part
// (`!room:beeper.com`, `n@s.whatsapp.net`) is the same for every chat, so it is left out.
// A slug's cap: the historic 80, except an http conversation's, named by the chatbox's chat_title (up to SLUG_MAX).
const _capOf = (surface) => (surface === 'http' ? SLUG_MAX : 80);
// `taken(slug)`: held besides the registry (ensureContact: a folder on disk holding another chat).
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

// Point chat `jid` at `slug`, with every /split fork living in its folder (`from`).
export function reslug(state, surface, jid, from, slug) {
  const at = (e) => ({ ...e, slug, conversation_path: conversationPathOf(surface, slug) });
  const bucket = Object.entries(state.contacts?.[surface] ?? {})
    .map(([id, e]) => [id, id === jid || (isForkEntry(e) && e.slug === from) ? at(e) : e]);
  return { ...state, contacts: { ...state.contacts, [surface]: Object.fromEntries(bucket) } };
}

// A PLACEHOLDER slug is one whose BASE (slug minus the -yymmddhhmm suffix) is
// empty or the generic 'contact' fallback — i.e. ensureContact had no name to
// work with at first contact (Beeper title not resolved yet, etc.). These are
// meant to self-heal: once the chat's real title is known, the slug — and its
// on-disk folder — recompute to follow the name. 'contact-2606101622' →
// placeholder; 'morgan-2606101622' → not. Without this, a chat first seen
// before its title resolved stays nameless forever (operator 2026-06-14).
export function isPlaceholderSlug(slug) {
  const base = String(slug ?? '').replace(/-\d{10}$/, '');
  return base === '' || base === 'contact';
}

// ── Slug sanitization (Windows-path-safe) ──────────────────────────────────
// Extracted VERBATIM to the leaf src/sanitize.mjs (Phase 0a of the
// conversations↔rooms merge, GENOME §2.5) so the Room abstraction can share it
// without an import cycle. Re-exported here so every existing importer of
// `sanitizeSlug` from conversations-state.mjs is unaffected. See sanitize.mjs
// for the operator rationale (keep the slug close to the real name; only strip
// Windows-illegal chars). Imported at the top so slugDir() below keeps a local
// binding; re-exported here so importers of conversations-state.sanitizeSlug work.
export { sanitizeSlug };

// ── Schema notes ───────────────────────────────────────────────────────────
//
// Operator (2026-05-21): conversations are nested by surface, then keyed by
// JID/chat-id within each surface. Surface separation lets each bridge
// own its own contact namespace. Multi-JID humans (within ONE surface)
// are modeled with a primary entry + alias entries pointing back via
// `aliasOf: <primary-jid>`. The on-disk slug-dir lives under
// conversations/<surface>/<slug>/.
//
//   contacts:
//     whatsapp:
//       "10000000000011@lid":
//         slug: diego_p_rez_kilo-2605200133
//         personality: default
//         threadId: …
//         firstSeenAt: …
//         pushedName: "Diego Pruéba (Kilo)"
//         ...
//       "15550100006@s.whatsapp.net":
//         aliasOf: "10000000000011@lid"
//     telegram:
//       "tg:user:100000001":
//         slug: an-self-tg-2605211200
//         personality: system
//         ...

// ── Lookups ─────────────────────────────────────────────────────────────────

// Resolve a JID within one surface, following one level of aliasing.
// Returns {primaryJid, entry} or null when not registered (or alias
// dangles).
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

// Find which contact's primary entry owns a given JID inside surface.
// Returns the slug (string) or null. Slug-callers will still get the
// dir under conversations/<surface>/<slug>/.
export function findContactByJid(state, surface, jid) {
  const r = _resolveByJid(state, surface, jid);
  return r?.entry?.slug ?? null;
}

// Get the resolved contact entry + slug + primary-JID for a JID within
// a surface. Returns { jid, slug, entry, surface } or null.
export function getContact(state, surface, jid) {
  const r = _resolveByJid(state, surface, jid);
  return r ? { jid: r.primaryJid, slug: r.entry.slug, entry: r.entry, surface } : null;
}

// ── per-being view (phase 1, operator 2026-08-14: ONE block per being) ──────
// A conversation can host several resident beings (the persona + custom agents). EVERY
// field a being has — mode, send_to_egpt, threadId, threadCreatedAt, identityInjectedAt,
// access_level — lives FLAT under `entry.agents.<being>`, spine writes and operator pins
// alike. There is exactly ONE place per being now:
//
//   agents:
//     egpt:
//       access_level: all
//       threadId: 3755ae10-…
//       threadCreatedAt: 2026-07-28T10:21:20.313Z
//       identityInjectedAt: 2026-07-28T10:21:20.313Z
//
// RETIRED (phase 1): the OLD spine-only `entry[being]` block (mode/threadId/readonly, written
// directly on the entry) AND `entry.agents.<being>` as a SEPARATE operator-override layer over
// it are BOTH gone. So is `readonly` itself — agent/type/model/effort/allowed_tools are never
// frozen per-conversation any more; brainpool.mjs resolves them FRESH from config every turn
// (see its resolveDefaultBrain). getBeing therefore no longer returns brain/brainType/model/
// effort/allowedTools at all — those five only ever came from the freeze.
//
// OLD-SHAPE DEGRADE (operator decision, phase 1): an entry still carrying the pre-phase-1
// `entry[<being>]` block (real, on both live nodes at the time of this change) is NOT
// migrated and NOT actively rewritten — getBeing simply never reads it, so such a being
// reads back exactly like a never-instanced one (`present: false`, every field null) until
// its NEXT turn writes the new `agents.<being>` block. Chosen over an active migration
// because there is no `readonly` left to go stale, and every consumer (ensureContact,
// resolveDefaultBrain, brainpool's `!sessionId` fresh-thread path) already handles
// "never instanced" cleanly — a silent degrade costs nothing a real migration would save.
// residentsOf (below) still RECOGNIZES the leftover legacy block, so config-resolver's
// registry rung doesn't mistake it for arbitrary config, and serialize() purges it from disk
// on the entry's next write (the same "drop the corpse" precedent `_SLIM_DROP` already set
// for the pre-nested flat slots).
//
// The registry's OWN record of the conversation — identity + relocatable pointers. Never
// configuration, never a resident being, so the config resolver's REGISTRY rung
// (src/spine/config-resolver.mjs) skips these outright. `agents` is object-valued but a
// CONTAINER of per-being blocks (see getBeing), and it must NOT be contributed as config —
// the node rung's `agents:` is the unrelated agent REGISTRY and layering one over the other
// would corrupt it (a genuine collision between two namespaces, older than the resolver).
export const CONTACT_BOOKKEEPING_KEYS = new Set([
  'slug', 'pushedName', 'firstSeenAt', 'aliasOf', 'jids', 'agents',
  'conversation_path', 'home_dir',
  'closed',   // closed_chats' marker (src/spine/closed-chats.mjs)
  'leftovers_from',   // an old folder still to merge into this one (contacts.resolve)
  'moved_from',   // the ids this chat had before it moved (moveChatId)
]);

const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;

// Resolve a resident being's view of a conversation, reading its ONLY block —
// `entry.agents.<being>` — flat, no merge (see the module note above). A pre-phase-1
// `entry[<being>]` block, if still on disk, is never consulted here (the chosen degrade).
const _beingBlock = (entry, being) => _obj(_obj(entry.agents)?.[being]);

export function getBeing(state, surface, jid, being) {
  const c = getContact(state, surface, jid);
  if (!c) return null;
  const e = c.entry ?? {};
  const b = _beingBlock(e, being);
  // MODE IS THE ROOM'S (operator 2026-10-11): an alias room's own block wins, else it inherits the origin's.
  const own = _obj(state.contacts?.[surface]?.[jid]);
  const alias = own?.aliasOf ? own : null;
  return {
    jid: c.jid, slug: c.slug, surface, being,
    chatId:             jid,                    // the id asked about; `jid` follows an alias to its origin
    present:            !!b,
    mode:               _beingBlock(alias ?? {}, being)?.mode ?? b?.mode ?? null,
    threadId:           b?.threadId           ?? null,
    // PER-CONVERSATION allowed_paths OVERRIDE (operator 2026-10-01, /fork's read-only grant). Same
    // shape as config.yaml's agents.<being>.allowed_paths — a { path: grant } map where a grant
    // whose allowed_tools OMIT the write-class tools is READ-ONLY (brainpool.mjs allowedPathsFor).
    // Read by resolveConv and MERGED OVER the being's def paths in resolveBeingDef
    // (withConvAllowedPaths), so a single conversation can grant its being an extra read root
    // without editing the type file. This is what lets /fork give the fork conversation's E a
    // read-only grant on the ORIGINAL chat's folder. null/absent = no per-conversation paths,
    // byte-identical to before.
    allowedPaths:       b?.allowed_paths      ?? null,
    // sandbox_pin (operator 2026-10-27): this being's own pool account here, plus standing paths in
    // the allowed_paths shape. src/spine/sandbox-pins.mjs.
    sandboxPin:         b?.sandbox_pin        ?? null,
    // box_as (operator 2026-12-08): the conversation folder whose identity this being's box takes on.
    // null = off. src/spine/box-as.mjs.
    boxAs:              b?.box_as             ?? null,
    // IS AN IDENTITY RE-FEED ARMED for this being's RUNNING thread (operator 2026-09-10,
    // `/agents refresh <handle>`). Read by brainpool.mjs's turn(): an armed RESUMED thread
    // re-wraps with the identity feed on its next turn and stamps identityInjectedAt back,
    // with no new session, nothing moved and its context kept. NO NEW STORED FIELD — the
    // arming gesture is writing the EXISTING `identityInjectedAt` (recordThread's own
    // breadcrumb, written since the per-being block existed and never read until now)
    // explicitly to null.
    //
    // PRESENT-AND-NULL, NOT MERELY ABSENT, and the difference is load-bearing rather than
    // pedantic. A block that never carried the key at all is a thread whose identity history
    // is simply unrecorded — a hand-set threadId, a fixture, a profile written before the
    // field existed — and those must keep behaving exactly as they do today: resumed, raw
    // line, no kickoff wrap. boot-profile-contract's GUARD 1(a) is the lock on that, and it
    // is the test that caught the first cut of this, which read absence as "needs a feed" and
    // re-fed a fixture thread nobody had asked to refresh. Only an EXPLICIT null is a
    // deliberate arming, and only the refresh command writes one.
    identityRefreshArmed: !!b && Object.hasOwn(b, 'identityInjectedAt') && b.identityInjectedAt == null,
    // The hash of the identity feed this being's RUNNING thread last received (brainpool.mjs: stamped
    // beside identityInjectedAt after the turn that carried the feed succeeded; a resumed thread is
    // re-fed when it differs from the hash of the feed now). null = unrecorded -> never re-fed on it.
    identityFeedHash: b?.identityFeedHash ?? null,
    // /<handle> metasplit: this chat runs a pinned being on its OWN forked thread (threadId above), not the pin's.
    metasplit:          b?.metasplit === true,
    // THE WELCOME armed ALONGSIDE a COMPACTION re-feed (operator 2026-10-04): the resolved welcome
    // text the compaction service handed to brainpool's armIdentityRefresh, stored on this block
    // beside the null identityInjectedAt. A string → brainpool's wrapFresh appends it after the
    // re-fed identity on the first post-compact turn; null/absent → nothing appended. `/agents
    // refresh` writes the null gesture WITHOUT this field, so a plain refresh reads null here and
    // is unaffected — the whole gate between a compaction re-feed and a plain one.
    compactionWelcome: b?.compactionWelcome ?? null,
    // /agents access_level all|regular <handle>|all (operator 2026-08-14, was /e access
    // all|regular): points this being at a
    // config/permissions/<level>.md file, read fresh every turn by
    // spine/brainpool.mjs — NOT a freeze. null = never touched (this node's
    // ordinary default behavior). agent/type/model/effort/allowed_tools are NOT
    // returned here any more (phase 1: no more per-conversation freeze to read —
    // brainpool.mjs resolves them fresh from config on every turn instead).
    accessLevel:        b?.access_level        ?? null,
    // Per-conversation allowed_users OVERRIDE (operator 2026-08-15) — router.mjs's being-
    // reachability gate. Same home/shape as access_level above, but the list JOINS (operator
    // 2026-11-07): it ADDS people to the node's owners and the agent's own
    // agents.<being>.conversation_defaults.allowed_users in config.yaml, never replaces them;
    // null = this conversation adds nobody.
    allowedUsers:       b?.allowed_users        ?? null,
    // `false` makes allowedUsers FINAL (operator 2026-11-09): the agent's and the node's lists are not
    // joined in. Raw here; router.mayWake owns what it means. null = joins (the default).
    allowedUsersInheritance: b?.allowed_users_inheritance ?? null,
    // OS-level process isolation on top of access_level:'all' (operator 2026-08-20) — per-
    // conversation override, same shape/tier as accessLevel/allowedUsers above. null = no
    // override at this tier, fall to the global conversation_defaults tier (brainpool.mjs's
    // resolveConv). See setup/sandbox-logon-launcher.ps1 for the mechanism.
    sandboxed:          b?.sandboxed            ?? null,
    // Chain-of-thought rendering (operator 2026-08-30: "verbose thinking should be controlled
    // from config.yaml rather than the agent.yaml") — per-conversation override, same shape/
    // tier as accessLevel/allowedUsers/sandboxed above. It shipped 2026-08-29 as a TYPE-FILE-
    // only field, so the only way to turn it on was to edit an agent-type file, which turned
    // it on for EVERY being sharing that type; this is the per-conversation end of the two
    // config.yaml tiers that fixes it. null = no override at this tier, fall to the global
    // conversation_defaults tier and then to the type file's own verbose_thinking (both in
    // brainpool.mjs's resolveConv/baseOpts — the type-file tier is KEPT, wren's live
    // egpt-xhigh.yaml declares it there).
    verboseThinking:    b?.verbose_thinking     ?? null,
    // MAY A MESSAGE ARRIVING MID-TURN STEER THE TURN ALREADY RUNNING (operator 2026-08-30)
    // — an ORDERED enum none|same_sender|any, per-conversation override, same shape/tier as
    // accessLevel/allowedUsers/sandboxed/verboseThinking above. null = no override at this
    // tier, fall to the global conversation_defaults tier (brainpool.mjs's resolveConv,
    // which also owns the default and the enum validation — a typo must not reach the spine
    // as a routing decision). Raw here on purpose: getBeing reports what the file SAYS; one
    // place resolves what it MEANS.
    allowNewInput:      b?.allow_new_input      ?? null,
    // AUTO-COMPACTION for THIS conversation (operator 2026-09-03: config/agents.yaml is where a
    // global agent's "threads, compaction rules — en fin, honor existing configuration keys"
    // live). Same shape/tier as the overrides above, and it is an OBJECT rather than a scalar
    // because the node-global block it overrides is one: the keys inside are `enabled`, `ratio`,
    // `cooling_ms` and `context_window` — config.yaml's OWN `compaction:` key names, reused
    // verbatim so there is one vocabulary and not a per-conversation dialect of it.
    //
    // It matters most exactly where it now lives. A node-wide ratio is a compromise between
    // beings that do not compare: a pinned agent is ONE THREAD carrying every chat it is
    // addressed in, so it fills a window far faster than any single conversation, and 0.80
    // node-wide is either too eager for a chat or too late for wren. RAW here, resolved in
    // brainpool's resolveConv — getBeing reports what the file SAYS, one place decides what it
    // MEANS. null = no override at this tier, fall to conversation_defaults and then the node.
    compaction:         _obj(b?.compaction)     ?? null,
    // WHICH BRAIN DEF this being runs on in THIS conversation (operator 2026-09-17: "we need to
    // honor the key in conversations.yaml") — the same two forms config.yaml's
    // agents.<being>.configuration takes: a bare type name (config/agents/<name>.yaml) or an
    // inline map. RAW, like allowNewInput: brainpool's resolveBeingDef resolves and validates it.
    // null = no override, the config.yaml configuration applies.
    configuration:      b?.configuration        ?? null,
    // WHICH APPROVED TARGET THIS ROOM'S outbox/ IS DRAINED TO (operator 2026-09-22) — the NAME
    // of an entry in config.yaml's root `outbox_targets:` map, NEVER a path. Same shape/tier as
    // the overrides above, and for a ROOM the block this reads is its row in config/rooms.yaml
    // (rooms-file.mergeRoomBeings hydrates it here).
    //
    // THE INDIRECTION IS THE SAFETY PROPERTY, not decoration: a raw path here would let anything
    // that can write a conversation record name any directory on the operator's disk, while a
    // key can only SELECT among folders the operator already approved in a file no conversation
    // owns. So a value like `../../x` or `G:\anywhere` is not a traversal to sanitise — it is a
    // name the map does not have, and it resolves to nothing.
    //
    // RAW here, like allowNewInput and configuration: getBeing reports what the file SAYS;
    // room-outbox.resolveOutboxTarget is the one place that decides what it MEANS (unset ⇒ the
    // feature is OFF; unknown ⇒ off AND reported by name, never silently).
    outboxTo:           b?.outbox_to            ?? null,
    // THIS being's handles IN THIS CHAT (operator 2026-10-24): set, it REPLACES the node-wide
    // list here; [] = nothing names it here. RAW; router.mjs agentsInChat applies it.
    handles:            b?.handles              ?? null,
  };
}

// A conversation entry's OWNER: the first `agents.<being>` block carrying `default: true` (a
// stranger there reaches only it — router.mjs). null = no owner. There is no node default agent.
export function defaultBeingOf(entry) {
  const agents = _obj(_obj(entry)?.agents) ?? {};
  return Object.keys(agents).find((b) => _obj(agents[b])?.default === true) ?? null;
}

// SENDER MATCH (operator 2026-08-16): the shared allowed_users sender-match predicate
// router.mjs's resolve() and mesh.mjs's allowedUsersDenial() both need — collapsed into ONE
// implementation here since this module already owns and documents the two-tier allowedUsers
// shape (getBeing above). shortChatId normalizes both sides (src/bridges/chat-id.mjs) so a
// short OR legacy full-form config entry matches either way.
//
// THREE STATES, NOT TWO (operator 2026-09-05):
//
//   absent   permits HERE. A being's reachability never hands it absent any more: router.mjs's
//            mayWake hands this the JOIN of every list it has, always an array.
//   []       names nobody. Somebody wrote a list and put nobody on it; that is an answer, not a
//            silence. mayWake asks the Operator first (isOwner), so a [] shuts out only the others.
//   ["*"]    permit everyone. The explicit wildcard — without it, "*" would just be an entry
//            no real sender id ever equals, denying everyone.
//
// This used to be two states: `|| !allowedUsers.length` folded [] in with absent and permitted
// both, so `allowed_users: []` — the exact syntax README.md:63 and MANUAL.md:155 teach as deny —
// did the opposite of what it says, on the two rungs that gate a being. The callers never had
// this confusion and did not need changing: router.mjs:468-470 and mesh.mjs:178-180 both resolve
// an absent list to null and a present one to the array itself, so `convAllowed ?? globalAllowed`
// was already handing this predicate null for absent and [] for empty. Only the fold was wrong.
//
// The rungs JOIN (operator 2026-11-07): the node's lists, the agent's and the conversation's reach
// this predicate as one array, so a [] on any of them adds nobody and removes nobody.
//
// NOT the same list as the per-SURFACE allowed_users (boot.mjs's isAllowedUser), which has always
// been correctly fail-closed on empty because it tests with .includes() and nothing else.
export function allowedUsersPermits(allowedUsers, senderId) {
  if (!Array.isArray(allowedUsers)) return true;
  if (allowedUsers.includes('*')) return true;
  return allowedUsers.map(shortChatId).includes(shortChatId(senderId));
}

// Legacy per-being FIELDS (pre-phase-1, retired 2026-08-14): the OLD `entry[<being>]` block's
// own keys. Kept ONLY to recognize an un-migrated block still on disk — never read for being
// STATE any more (getBeing only reads `entry.agents.<being>`, see its degrade-to-fresh note
// above) — so residentsOf/serialize below can still (a) keep config-resolver from mistaking a
// leftover legacy block for arbitrary config and (b) purge it permanently on the entry's next
// write, the same "drop the corpse" precedent `_SLIM_DROP` set for the pre-nested flat slots.
const _LEGACY_BEING_FIELDS = ['mode', 'send_to_egpt', 'threadId', 'threadCreatedAt', 'identityInjectedAt', 'readonly'];
const _isLegacyBeingBlock = (v) => { const o = _obj(v); return !!o && _LEGACY_BEING_FIELDS.some((f) => f in o); };

// The resident being names configured on an entry: every `agents.<name>` block (the ONLY
// per-being home now) PLUS any un-migrated legacy `entry[<being>]` block still on disk
// (recognized, never read — see the legacy note above). PURE — no implicit persona synthesized
// (operator 2026-07-10: a hardcoded 'e' return is exactly the specialness we removed). A caller
// that needs "the default resident when none are named" threads the config-resolved default
// key at its own call site.
export function residentsOf(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const out = new Set(Object.keys(_obj(entry.agents) ?? {}));
  for (const [k, v] of Object.entries(entry)) {
    if (k !== 'agents' && _isLegacyBeingBlock(v)) out.add(k);
  }
  return [...out];
}

// Every being thread on record and the folder its CLI runs in: each entry's agents.<being>.threadId, a /split
// fork's too (its own entry, in its parent's folder); an alias carries none. → [{ threadId, surface, slug, being }]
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

// Resolve a target chat for `/agents=<slug> …`/`/status <fragment>` (so the operator can name
// a remote chat from the Self DM — was /e auto <mode> <target>'s resolver before /e's whole
// family retired 2026-08-15; /agents' `=<slug>` binding reuses this SAME function verbatim).
// A verbatim @jid / room-id is used as-is;
// otherwise a fuzzy slug/name fragment is matched against contacts. The command's
// OWN surface is searched first (unchanged behavior on a hit there — same-surface
// always wins, even when other surfaces also match); only when the own surface has
// ZERO hits does this fall through to every OTHER known surface (operator 2026-07-05:
// naming a telegram chat from the whatsapp Self DM used to report "no chat matches" —
// resolveTarget never looked past its own surface). The returned object always
// carries the MATCHED `surface`, which may differ from the `surface` param, so
// callers act on the right conversation instead of assuming their own ev.surface.
// Conv-state only: the chat you'd set a mode for is one E has already seen, so it
// is a contact.
// Case- and accent-blind ("jose" finds "José"). A topic (`<chat>/<thread>`) is also reachable as "Group/topic",
// only when the term has a "/", so a bare group name never also matches every topic in it.
const plain = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
// `skip`: surfaces never searched (/msg and a heartbeat's `to:` skip the chatbox visitors' and the beings' own).
// `accept(jid)`: only chats it approves (a config lookup picking Beeper's or the bot's chats of one surface).
// `byName`: `exact` means the chat's full name only; the slug is shared with a /split's parent, so it is no name.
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
// Exactly one exact hit wins over partial ones; several exact stay ambiguous; none exact keeps all hits. Drops the `exact` flag.
const narrowExact = (hits) => {
  const exact = hits.filter((h) => h.exact);
  return (exact.length === 1 ? exact : hits).map(({ exact: _e, ...h }) => h);
};

// A match as the ambiguity answer lists it: its folder slug too when that differs from the name, so two chats of one name can be told apart.
const listed = (state, surface, h, tail = '') => { const slug = state?.contacts?.[surface]?.[h.jid]?.slug; return `${h.name}${slug && slug !== h.name ? ` [${slug}]` : ''}${tail}`; };

// A surface qualifier on a /msg target: `<surface>:<name>` or `<surface>:<chat id>` (`tg:"Team Room"`, `wa:Ops`,
// `telegram:tg:-1000000000101`, `tg:-1000000000101/3`, `app:…`). The prefix is a surface only when it is a known one: a
// short alias (wa, tg), or a surface the state holds contacts for (surfaces are open). Anything else is not a qualifier,
// so a name that merely contains a colon resolves as it always did.
const SURFACE_ALIAS = { wa: 'whatsapp', tg: 'telegram', telegram: 'telegram', whatsapp: 'whatsapp', app: 'app', http: 'http', signal: 'signal', beeper: 'beeper' };
export function surfaceQualifier(state, term) {
  const m = /^([A-Za-z][\w-]*):([\s\S]+)$/.exec(String(term ?? '').trim());
  if (!m) return null;
  const key = m[1].toLowerCase();
  const held = Object.keys(state?.contacts ?? {}).find((k) => k.toLowerCase() === key);
  const surface = held ?? SURFACE_ALIAS[key];
  return surface ? { surface, prefix: m[1], rest: m[2].trim().replace(/^"([\s\S]*)"$/, '$1').replace(/^“([\s\S]*)”$/, '$1') } : null;
}
// What the operator sees for a /msg target: the chat's name, plus its surface when that is not obvious — the same
// name also lives on another surface, or the chat is on a surface other than the one the line came from.
export const targetLabel = (hit, fromSurface = null) => (hit?.alsoOn?.length || (fromSurface && hit?.surface && hit.surface !== fromSurface) ? `${hit.name} (${hit.surface})` : hit.name);

// `exact` (config names): only an exact name counts, never a fuzzy single hit; two exact hits are `ambiguous`, never narrowed.
function resolveOnSurface(state, q, term, skip, { exact = false, accept = null } = {}) {
  const { surface, rest } = q;
  if (skip.includes(surface)) return { error: `${surface} chats are not /msg targets` };
  // A verbatim chat id: the whole term (`tg:-100…` is itself the jid) or what follows the qualifier.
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
    // A verbatim jid must still be a chat E has seen — else patchContact silently
    // no-ops (returns state unchanged) and we'd report a false "✅" for a typo'd or
    // never-seen id. Resolve it through getContact so a bad id fails loudly here.
    // Own surface first, then every other known surface in turn — first found wins
    // (jids are surface-namespaced, so a cross-surface collision isn't a practical
    // concern; no ambiguity handling needed here).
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
    // Own surface wins (unchanged) — but when the same name is an exact chat on another surface too, say so (`alsoOn`), so /msg can show which one it picked.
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
// THE TARGET OF /msg AND `send` (operator 2026-12-19): EXACT, never a fuzzy single hit. Exact = the chat's name, its slug,
// its "Group/topic" or its id, case- and accent-blind, with or without the surface qualifier (every surface without one).
// One exact match is the target; several exact, or none exact but similar names, are `choices` (at most MAX_CHOICES, each
// { jid, name, surface }; `more` = how many were left out) and nothing is picked; none at all is an `error`.
// `accept(jid, entry)` limits what is OFFERED to the chats the caller may address, so a name it could not reach is never
// listed; a single exact hit is returned whatever it says (the caller refuses it by name). `not` = the chat the line came
// from, never offered.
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
// The choices as the numbered lines a question or a refusal carries: `1. Name [slug] (surface)`; `paste`: + the exact
// target to repeat the command with (surface:slug when that resolves to this chat alone, else its id).
export function choiceLines(state, choices, { more = 0, paste = false } = {}) {
  const target = (c) => {
    const slug = state?.contacts?.[c.surface]?.[c.jid]?.slug;
    const named = slug ? `${c.surface}:${/\s/.test(slug) ? `"${slug}"` : slug}` : null;
    return named && resolveChoose(state, named).jid === c.jid ? named : c.jid;   // the one that resolves to this chat alone
  };
  const lines = choices.map((c, i) => `${i + 1}. ${listed(state, c.surface, c)} (${c.surface})${paste ? ` → ${target(c)}` : ''}`);
  return more > 0 ? [...lines, `…and ${more} more: name the chat exactly`] : lines;
}
// The refusal for a sender nobody can answer (a being's `send`, a signed-in connector): the list, each with its target.
export const choiceRefusal = (state, r) => `¿which chat? ${r.error}. Ask the operator which, then repeat with one of these targets:\n${choiceLines(state, r.choices, { more: r.more, paste: true }).join('\n')}`;

// Surfaces /msg and a heartbeat's `to:` never post into: chatbox visitors; a being's own conversation; a voice connector's (mcp).
export const MSG_SKIP_SURFACES = ['http', 'agent', 'mcp'];
// Does `being` already answer in this conversation entry (a resident)? The gate /msg and a being's heartbeat `to:` share.
export function answersIn(entry, being) {
  return !!being && residentsOf(entry).some((b) => b.toLowerCase() === String(being).toLowerCase());
}

// Top-N primary contacts across surfaces, newest first — was the `/e` / `/egpt` re-point
// wizard's browser (both retired: the wizard in phase 1, 2026-08-14; the whole /e/egpt
// command family in phase 2, 2026-08-15). Now the app limb's conversation list (boot.mjs, a door's targets).
// `recencyOf(surface, slug, entry) → ms` is supplied by the caller (the spine uses the
// transcript.md mtime, falling back to firstSeenAt) so this stays pure + testable. Skips
// aliases and slug-less entries.
export function recentContacts(state, { limit = 10, offset = 0, recencyOf } = {}) {
  const rows = [];
  for (const surface of Object.keys(state?.contacts ?? {})) {
    // Surfaces are open (no fixed list): every top-level key IS a legitimate
    // surface bucket by definition, EXCEPT an unmigrated state whose top-level
    // keys are still legacy JIDs (_isJidKeyed) — skip those the same way, by
    // the '@' they always carry, instead of a surface whitelist.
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

// Look up a contact by its slug WITHIN one surface (linear scan; N small).
function _findByslug(state, surface, slug) {
  const bucket = state.contacts?.[surface] ?? {};
  for (const [jid, entry] of Object.entries(bucket)) {
    if (entry?.aliasOf || isForkEntry(entry)) continue;   // a fork shares its parent's slug
    if (entry?.slug === slug) return { primaryJid: jid, entry };
  }
  return null;
}

// Name-search: substring match (case-insensitive) on pushedName + slug.
// Searches ALL surfaces unless one is named explicitly (operator might
// want "@e new daniel" to disambiguate by surface later — for now,
// cross-surface is the default). Returns an array of
// { jid, slug, entry, pushedName, surface } for primary entries only.
export function findContactsByName(state, term, surface = null) {
  const needle = String(term ?? '').trim().toLowerCase();
  if (!needle) return [];
  const out = [];
  const surfaces = surface ? [surface] : Object.keys(state.contacts ?? {});
  for (const surf of surfaces) {
    const bucket = state.contacts?.[surf] ?? {};
    for (const [jid, entry] of Object.entries(bucket)) {
      if (entry?.aliasOf || !entry?.slug) continue;
      const pn = String(entry.pushedName ?? '').toLowerCase();
      const sl = String(entry.slug ?? '').toLowerCase();
      if (pn.includes(needle) || sl.includes(needle)) {
        out.push({ jid, slug: entry.slug, entry, pushedName: entry.pushedName ?? '', surface: surf });
      }
    }
  }
  return out;
}

// Shared chat-target resolver for ANY slash command that takes a jid. Accepts:
//   - a real @-jid          → resolved to its LIVE name (bridge group subject)
//   - a fuzzy name term     → matched against the bridge's live chat names
//                             first (the real WA subjects), then registered
//                             contacts (pushedName + slug) as a fallback.
// Returns { jid, name } on a unique hit, { error } on none/ambiguous, or {} for
// an empty term (caller falls back to the current chat). `waBridge` is the live
// WA bridge (ctx.waBridgeRef.current) or null; this module stays bridge-free —
// the bridge is passed in. Always names the picked chat so a bare-jid echo is
// never the only feedback ([[feedback-verify-wa-chat-name]]).
export async function resolveChatTarget(term, { waBridge = null, surface = 'whatsapp', statePath = CONV_YAML_PATH } = {}) {
  if (!term) return {};
  // A JID/room-id (not a fuzzy name): a WA jid carries '@'; a Beeper room id is
  // '!<room>:beeper.local' (no '@'). Recognize BOTH — else a Beeper id falls to
  // the fuzzy-name path and never resolves (operator 2026-06-16: `/e auto status`
  // showed raw `!…:beeper.local` ids because getChatName was never consulted).
  const _t = String(term);
  if (_t.includes('@') || _t.startsWith('!') || _t.includes(':beeper')) {
    const live = waBridge?.getChatName?.(term) ?? null;
    if (live) return { jid: term, name: live };
    const cs = await readState(statePath);
    return { jid: term, name: findContactByJid(cs, surface, term) ?? null };
  }
  const needle = String(term).trim().toLowerCase();
  const hits = new Map();   // jid -> name
  try {
    // `all`/`limit`/`messagesPerChat`/`includeStatus` are baileys-era keys, inert against
    // the Beeper bridge — `full: true` is the one that makes it walk every cursor page.
    const chats = await waBridge?.listChats?.({ all: true, limit: 2000, messagesPerChat: 0, includeStatus: false, full: true }) ?? [];
    for (const c of chats) {
      const nm = String(c.name ?? '');
      if (nm && c.jid && nm.toLowerCase().includes(needle)) hits.set(c.jid, nm);
    }
  } catch { /* bridge optional */ }
  // The LIVE chat list is AUTHORITATIVE. Only consult the registry when NO live
  // chat matched (e.g. an archived chat the bridge no longer lists) — otherwise
  // stale/duplicate registry entries (a renamed or baileys→Beeper-migrated jid
  // for the SAME group) create phantom "matches N" ambiguity for what is really
  // one live chat (operator 2026-06-16: `/e auto on HFM` → "matches 2").
  if (!hits.size) {
    try {
      const cs = await readState(statePath);
      for (const m of findContactsByName(cs, term, surface)) {
        if (!hits.has(m.jid)) hits.set(m.jid, m.pushedName || m.slug || m.jid);
      }
    } catch { /* conv-state optional */ }
  }
  const arr = [...hits.entries()];
  if (!arr.length) return { error: `no chat matches "${term}" — try /channels to see exact names, or pass the @-jid` };
  if (arr.length > 1) {
    return { error: `"${term}" matches ${arr.length}: ${arr.slice(0, 8).map(([, n]) => n).join(', ')} — be more specific or pass the @-jid` };
  }
  return { jid: arr[0][0], name: arr[0][1] };
}

// Normalize a `residents` config value to a flat list of ENABLED being-names.
// Accepts any of:
//   ["e","l"]              — plain list of names
//   [{e:true},{l:false}]   — list of {name: enabled} toggles
//   {e:true, l:false}      — a {name: enabled} map
// Falsy toggles are dropped. So the operator can write residents as a list OR
// as an enable-map (which reads naturally: `e: true`, `l: false`).
export function normalizeResidents(val) {
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      if (typeof item === 'string') { if (item.trim()) out.push(item.trim()); }
      else if (item && typeof item === 'object') {
        for (const [k, v] of Object.entries(item)) if (v) out.push(k);
      }
    }
    return out;
  }
  if (val && typeof val === 'object') {
    return Object.entries(val).filter(([, v]) => v).map(([k]) => k);
  }
  return [];
}

// ── The LOBBY: the console's durable home ROOM ──────────────────────────────
// The operator's console has ONE seat, and since 2026-08-28 it is a ROOM like any other
// (operator: *"rooms is a shell… so we can have rooms/lobby, rooms/dj-son, rooms/radio"*):
// surface `room`, chatId `lobby`, folder rooms/lobby/, config key room/lobby. The shell is
// the TRANSPORT that opens into it (identity.SHELL_SURFACE) — its network stays 'shell' and
// so does its authority; only where its files land is a room's.
// That makes the lobby need NO special mapping of its own: shell-port's SHELL_CHAT_ID is
// literally this string, so the `room` rule below already gives it a fixed, suffix-less slug
// instead of the one the name-derived path would mint.
export const LOBBY_SLUG = 'lobby';
// The fixed-slug surface: `room` (2026-08-09). An operator-named room is a
// conversation whose chatId IS the name the operator typed, so its slug must be a PURE
// FUNCTION of that name — no -yymmddhhmm tail (the name is already unique by fiat: /rooms
// create refuses an existing one) and no title-driven re-slug (a room has no title). That
// makes the folder name, the chatId and the typed name ONE string, which is what lets
// /rooms print a name you can type straight back, and lets a READ verb (/rooms members,
// /rooms delete) find the room without touching conv-state at all.
// sanitizeName is the SAME kebab normalisation the /rooms verbs used to apply at five call
// sites; it lives here now, as one rule, so `/rooms create Foo` and `/rooms members foo` are
// the same room. Every other surface is untouched and keeps its title-derived slug.
// The trailing ('shell','main') arm is the RETIRED console seat: nothing in the live path
// produces it any more (the console is ('room','lobby') now), but a profile that has not run
// setup/move-rooms-out-of-conversations.mjs yet still carries a contacts.shell.main row, and
// resolving it to `lobby` rather than minting a fresh shell-<ts> beside it is what keeps that
// row readable until the migration moves it.
export function fixedSlugFor(surface, jid) {
  // `agent` joins `room` here (operator 2026-09-01). A globally pinned being's own
  // conversation is addressed by its NAME — agents/wren/, never agents/wren-2609011200/ —
  // and it must NEVER be re-slugged, because that folder IS the address every chat resolves
  // to. It also gives chatIdForEntity (boot.mjs) the reverse lookup for free: that function
  // already resolves any fixed-slug surface generically through this one.
  if (surface === 'room' || surface === 'agent') return sanitizeName(jid) || null;
  // An mcp connector (chat id mcp:<connector>) keeps its name as slug whatever the chat is titled.
  if (surface === 'mcp' && String(jid).startsWith('mcp:')) return sanitizeSlug(String(jid).slice(4)) || null;
  return (surface === 'shell' && jid === 'main') ? LOBBY_SLUG : null;
}

// ── Upsert ─────────────────────────────────────────────────────────────────

// Idempotent. Schema is surface-nested + JID-keyed. Multi-JID humans
// (within one surface) get alias entries pointing to a primary. Returns
// { state, jid, slug, entry, surface, isNew, changed } where jid is the
// PRIMARY jid (alias resolution already applied).
export function ensureContact(state, surface, jid, ctx = {}) {
  assertPathSafeSurface(surface, 'ensureContact');
  if (!jid) return { state, surface, jid: null, slug: null, entry: null, isNew: false, changed: false };

  // A fixed-slug seat (the shell 'main' → lobby) never derives its slug from a
  // title and is NEVER re-slugged on a title change — its slug is a constant.
  const fixed = fixedSlugFor(surface, jid);

  // Deep-clone the touched bucket so the original state is unchanged.
  const prevBucket = state.contacts?.[surface] ?? {};
  const nextBucket = { ...prevBucket };
  const next = { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };

  // 1. JID already known (directly or as alias) → refresh pushedName on primary,
  //    and SELF-HEAL a placeholder slug now that a real name may be known.
  const resolved = _resolveByJid(state, surface, jid);
  if (resolved) {
    const cur = resolved.entry;
    // AN ALIAS NEVER RENAMES ITS PRIMARY (operator 2026-10-01, /fork alias model; also correct
    // for the pre-existing multi-JID human). When `jid` resolved THROUGH an alias entry, the
    // resolved primary is a DIFFERENT jid than the one looked up — and the incoming `ctx.pushedName`
    // is the ALIASED chat's own name (e.g. a /fork side-group's title), NOT the primary's. Applying
    // it would re-slug + re-fs the primary conversation, flapping its folder between the two names.
    // So on alias resolution we skip BOTH the pushedName refresh and the slug-rename below; the
    // fixed-slug migration and the conversation_path backfill (keyed off the primary's own slug)
    // still run, and are no-ops for an already-correct primary.
    const viaAlias = resolved.primaryJid !== jid;
    let changed = false;
    let patch = cur;
    // A fixed-slug seat (shell 'main' → lobby) WINS over a stored slug: an entry persisted
    // under a name-derived slug (e.g. shell-2607201416, minted before the lobby seat existed)
    // is migrated to the fixed slug so ('shell','main') ALWAYS resolves to lobby — existing
    // contact or not. Slug only here; the conversation_path backfill below (keyed off patch.slug)
    // rewrites the path to the fixed folder. The orphaned old on-disk folder is left as-is (a
    // fixed seat is not worth a folder move — renamedFrom/To stay null so the caller won't move it).
    if (fixed && cur.slug !== fixed) {
      patch = { ...patch, slug: fixed };
      changed = true;
    }
    // A /split fork lives in its parent's folder: it follows the parent's slug.
    const parentSlug = isForkEntry(cur) ? _resolveByJid(state, surface, cur.parent_chat)?.entry?.slug : null;
    if (parentSlug && cur.slug !== parentSlug) {
      patch = { ...patch, slug: parentSlug };
      changed = true;
    }
    if (!viaAlias && ctx.pushedName && cur.pushedName !== ctx.pushedName) {
      patch = { ...patch, pushedName: ctx.pushedName };
      changed = true;
    }
    // Backfill the STORED conversation_path for an already-known entry (operator 2026-06-27:
    // the path must be stored). One-time per entry: once written it equals the desired value,
    // so this stops churning. Keyed off patch.slug so a fixed-slug migration above (or a rename
    // below) lands the path on the CURRENT slug. (threadCwd is retired 2026-07-02 — no v2 reader;
    // _SLIM_DROP purges any stray key on write.)
    const _wantPath = conversationPathOf(surface, patch.slug);
    if (patch.conversation_path !== _wantPath) { patch = { ...patch, conversation_path: _wantPath }; changed = true; }
    // Track the CURRENT name (operator 2026-06-14: "the slug must be updated with
    // the current contact/group name, not frozen"). Whenever the chat's title
    // (pushedName) changes — including a 'contact' placeholder finally
    // learning its name, OR a group being renamed — recompute the slug so the
    // folder always follows the name. Driven off the title ONLY (this sighting's,
    // else the stored one), so it can't flap between two slug derivations; with
    // neither, the slug minus a legacy -yymmddhhmm stamp.
    // A rename does NOT reset the thread (operator ruling 2026-07-26: "a rename to
    // the chat group doesn't reset the thread" — it's the SAME conversation under a
    // new name). The nested per-being `entry[<being>].threadId` is untouched here;
    // only the flat slug/conversation_path move, the chat's and its forks' (reslug).
    // The on-disk folder is moved by the caller (contacts.resolve), which also writes
    // a renames.log entry into the folder.
    let renamedFrom = null, renamedTo = null;
    const cap = _capOf(surface);
    const title = sanitizeSlug(ctx.pushedName, cap) || sanitizeSlug(cur.pushedName, cap) || String(cur.slug ?? '').replace(LEGACY_SUFFIX, '');
    let refused = null;
    if (!viaAlias && !fixed && !isForkEntry(cur) && title) {
      // ctx.uniqueTitle (an http chatbox's unique_title): a rename onto another chat's folder keeps the current one.
      // A folder that is already this title's suffixed form (made without the flag) is this chat's own: no refusal.
      let wanted = _slugFor(state, surface, resolved.primaryJid, title);
      // a new name only (never the chat's own folder): ctx.folderHeld(slug, ids) is a folder on disk holding another chat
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

  // 2. New JID: an alias of the chat holding its exact title if that chat was first seen
  //    ≤60 s ago (the same chat under a second id); otherwise a conversation of its own, even
  //    with the same title (a later duplicate group is a different chat, never the real one).
  // pushedName (the chat TITLE) drives the slug so a fresh contact is named like
  // the contact, AND so creation agrees with the name-tracking above (no rename
  // on the 2nd message). slugHint is a fallback for callers that pass only a slug
  // (e.g. a slash command), and 'contact' is the last-resort placeholder.
  const baseSlug = sanitizeSlug(ctx.pushedName, _capOf(surface))
    || sanitizeSlug(ctx.slugHint, _capOf(surface))
    || 'contact';
  // two nameless chats are never one; nor are two chatbox chats (one id per chat: no second id to merge, and a title can repeat);
  // ctx.ownChat: the caller knows this id is a chat of its own (a contact's 1:1), whatever its name
  const holder = !fixed && ctx.ownChat !== true && surface !== 'http' && baseSlug !== 'contact' && _slugHolder(state, surface, baseSlug, jid);
  const same = holder && holder[1].slug.replace(LEGACY_SUFFIX, '') === baseSlug ? holder[0] : null;
  const seen = same ? _firstSeenMs(same, holder[1], ctx.firstSeenOf) : null;
  if (seen != null && (ctx.now ?? Date.now()) - seen <= MERGE_WINDOW_MS) {
    nextBucket[jid] = { aliasOf: holder[0] };
    return { state: next, surface, jid: holder[0], slug: holder[1].slug, entry: holder[1], isNew: false, changed: true };
  }
  // ctx.uniqueTitle (an http chatbox's unique_title): a title another chat holds refuses this chat (nothing created).
  const taken = ctx.uniqueTitle === true && !fixed && surface === 'http' && _slugHolder(state, surface, baseSlug, jid);
  if (taken) return { state, surface, jid, slug: null, entry: null, isNew: false, changed: false, refused: { title: baseSlug, holder: taken[0] } };
  const candidateSlug = fixed || _slugFor(state, surface, jid, baseSlug, ctx.folderHeld ? (s) => ctx.folderHeld(s, chatIdsOf(state, surface, jid)) : undefined);

  // 3. Brand-new contact — the SLIM shape (operator 2026-07-02). The
  //    lifecycle timestamps (firstSeenAt/threadCreatedAt/identityInjectedAt) live in the
  //    conversation's own stats.yaml. We store `home_dir` + the (home-relative) re-based
  //    `conversation_path` so the conversation is individually relocatable. The
  //    per-conversation `personality` key is RETIRED — the identity feed is a property of
  //    the AGENT TYPE — so `ctx.personality` (still passed by legacy callers) is ignored.
  //    The flat `threadId: null` went with them (2026-07-26): a thread lives in the nested
  //    `entry[<being>]` block and the flat slot's last reader died in 50d7f40, so writing it
  //    only minted the dead key this comment says is gone.
  const entry = {
    slug: candidateSlug,
    conversation_path: conversationPathOf(surface, candidateSlug),
    home_dir: homeDirMsys(),
    pushedName: ctx.pushedName ?? '',
    // a brand-new conversation's seed only (the stranger rule's `{ agents: { <being>: { default: true } } }`)
    ...(_obj(ctx.seed) ? ctx.seed : {}),
  };
  nextBucket[jid] = entry;
  // needsFirstSeen: a same-title holder whose first-seen time the caller may know (its stats file).
  return { state: next, surface, jid, slug: candidateSlug, entry, isNew: true, changed: true, ...(same && seen == null ? { needsFirstSeen: same } : {}) };
}

// patchContact accepts EITHER a JID or a slug as the lookup key, scoped
// to one surface. The patch always lands on the primary entry. Returns
// a new state; if not found, returns the original state unchanged.
export function patchContact(state, surface, jidOrSlug, patch) {
  assertPathSafeSurface(surface, 'patchContact');
  const prevBucket = state.contacts?.[surface] ?? {};
  // First try JID lookup (preferred for new code).
  const byJid = _resolveByJid(state, surface, jidOrSlug);
  if (byJid) {
    const nextBucket = { ...prevBucket, [byJid.primaryJid]: { ...byJid.entry, ...patch } };
    return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
  }
  // Fall back: slug lookup (back-compat with slug-passing callers).
  const bySlug = _findByslug(state, surface, jidOrSlug);
  if (bySlug) {
    const nextBucket = { ...prevBucket, [bySlug.primaryJid]: { ...bySlug.entry, ...patch } };
    return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
  }
  return state;
}

// ── the WRITE side of the aliasOf read path (_resolveByJid) ──────────────────
// patchContact RESOLVES through aliasOf to the primary, so it can neither CREATE nor CLEAR a
// per-jid alias — both land on (or follow) the primary instead. These three operate on the RAW
// jid key, which is what the /fork alias model needs: point a brand-new fork-group chatId at an
// existing primary so both chat ids share ONE on-disk conversation, and drop that mapping on /end.
// (operator 2026-10-01). The entry shape is exactly `{ aliasOf: <primaryJid> }` — nothing else —
// so getContact/ensureContact/serialize treat it as the alias it is.

// Point `jid` at `primaryJid` (the alias is created, or an existing jid is overwritten to an alias).
// `extra` carries any fields stored BESIDE `aliasOf` — today just `transcript`, the side-room's
// sanitized title (operator 2026-10-04), so its per-surface transcript file (transcript-<title>.md)
// is resolvable from chatId + state at every write and read site WITHOUT a live ev.chatName. The
// entry stays otherwise opaque: every registry reader skips `entry.aliasOf`, so the extra string
// field never leaks into config/resident resolution.
export function aliasContact(state, surface, jid, primaryJid, extra = {}) {
  assertPathSafeSurface(surface, 'aliasContact');
  if (!jid || !primaryJid) return state;
  const prevBucket = state.contacts?.[surface] ?? {};
  const nextBucket = { ...prevBucket, [jid]: { aliasOf: primaryJid, ...extra } };
  return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
}

// A /split FORK (operator 2026-10-26: "/split gives the context and folder with all previous files"):
// its own entry and thread in its parent's folder — the parent's slug, so conversation_path, the box
// uid and every file are the parent's — with parent_chat, and its own log transcript-<transcript>.md.
// A /split entry without `transcript` is a fork made before this, in a folder of its own.
export function isForkEntry(entry) {
  return !!entry && !entry.aliasOf && !!entry.parent_chat && typeof entry.transcript === 'string' && !!entry.transcript;
}
// The fork's transcript key (also what keeps its warm session apart from the parent's), else null.
export function forkKeyOf(state, surface, jid) {
  const entry = state?.contacts?.[surface]?.[jid];
  return isForkEntry(entry) ? entry.transcript : null;
}
// Write `jid` as a fork of `parentJid` (replacing whatever entry it had). No-op when the parent is unknown.
export function forkContact(state, surface, jid, parentJid, { pushedName = '', transcript } = {}) {
  assertPathSafeSurface(surface, 'forkContact');
  const parent = _resolveByJid(state, surface, parentJid);
  if (!jid || !parent || !transcript) return state;
  const { slug } = parent.entry;
  const entry = { slug, conversation_path: conversationPathOf(surface, slug), home_dir: homeDirMsys(), pushedName, parent_chat: parentJid, transcript };
  return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: { ...(state.contacts?.[surface] ?? {}), [jid]: entry } } };
}

// Remove a jid's OWN entry (used by /end to close the fork room). No-op when absent.
export function dropContact(state, surface, jid) {
  const prevBucket = state.contacts?.[surface];
  if (!prevBucket || !(jid in prevBucket)) return state;
  const nextBucket = { ...prevBucket };
  delete nextBucket[jid];
  return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
}

// A chat that carries on under a new id (a Telegram group turned supergroup, 2026-10-25): its entry
// moves to `to` whole, in place (folder, threads, beings' settings), and every side room naming it
// (aliasOf, parent_chat) follows, and the entry keeps the old id (moved_from). The same state when `from` has no entry or `to` already has one.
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

// The primary a jid is an ALIAS OF, read RAW (not alias-resolved), or null when it is a primary
// itself / unknown. Behind /send + /end's "is this a fork group, and what is its original?".
export function aliasTargetOf(state, surface, jid) {
  return state.contacts?.[surface]?.[jid]?.aliasOf ?? null;
}

// The per-surface transcript KEY stored on an alias entry (the side-room's sanitized title, written
// by /join), read RAW like aliasTargetOf — or null when the jid is not an alias or carries none (a
// side-room made before this field existed). The per-surface file is transcript-<key>.md; absent, the
// caller falls back to the short chatId. (operator 2026-10-04)
export function aliasTranscriptKeyOf(state, surface, jid) {
  const entry = state.contacts?.[surface]?.[jid];
  return (entry && entry.aliasOf) ? (entry.transcript ?? null) : null;
}

// ── ONE ACCUM FOR A CHAT AND ITS SI+ SIDE GROUP (operator 2026-11-20) ─────────────────────────────
// The side group (reply_in_side_group) is the SAME conversation replying in another group: same thread,
// folder and files, a log of its own beside the chat's. Its entry is an alias marked `automatic: true`
// (aliasOf → the chat); a /join room is an alias without the mark and a /split is an entry of its own
// (parent_chat), both another log of another thread, so neither is one. Raw reads, like aliasTargetOf.
// The chats whose transcripts one accum reads for `chatId`: itself first, then the rest — the chat
// the side group(s) alias and each of its side groups. Only `chatId` when it has none (a plain chat, a
// /join room, a /split, an unknown id). The chat may itself be a /split: its side group is its own.
export function accumChatsOf(state, surface, chatId) {
  const bucket = state?.contacts?.[surface] ?? {};
  const own = bucket[chatId];
  const origin = !own ? null : own.aliasOf ? (own.automatic === true ? own.aliasOf : null) : chatId;
  if (!origin || !bucket[origin] || bucket[origin].aliasOf) return [chatId];
  const sides = Object.keys(bucket).filter((id) => bucket[id]?.aliasOf === origin && bucket[id].automatic === true);
  return [chatId, ...[origin, ...sides].filter((id) => id !== chatId)];
}

// ── THE PERSISTED MOUTH ROOM (operator 2026-10-12) ───────────────────────────
// A super/side-room lives on BOTH accounts under DIFFERENT ids; the mouth (second account) must
// deliver to ITS id. That main↔second mapping was re-derived LIVE every reply and never stored, so a
// COLD derivation (after a restart, before a message had arrived in the room) missed and the reply
// was dropped. `mouth_chat` stores the second-account room id ON the alias entry, beside transcript/
// super — a plain scalar that rides aliasContact's `extra` and that every registry reader skips
// (entry.aliasOf short-circuits them), so it never leaks into config/resident resolution and
// survives serialize (alias entries pass through untouched). Read RAW, like aliasTranscriptKeyOf.
// The mouth route has no ev.surface, so BOTH helpers key by chatId across surfaces. A /split group's own
// entry (parent_chat) is a side group too and carries it the same way (2026-10-18).

// { isAlias, mouthChat } for `chatId`: whether it is an alias at all (so the mouth knows whether a
// freshly-derived id is worth persisting) and its stored second-account room, if any.
export function aliasMouthInfo(state, chatId) {
  for (const bucket of Object.values(state?.contacts ?? {})) {
    const entry = bucket?.[chatId];
    if (entry?.aliasOf || entry?.parent_chat) return { isAlias: true, mouthChat: entry.mouth_chat ?? null };
  }
  return { isAlias: false, mouthChat: null };
}

// Persist the derived second-account room onto `chatId`'s alias entry. Writes ONLY when missing or
// changed (the reply path is hot) — returns the SAME state object otherwise so the caller skips the
// write; a non-alias chatId is a no-op. Keeps every other field (aliasOf/transcript/super/agents).
export function setAliasMouthChat(state, chatId, mouthChatId) {
  if (!chatId || !mouthChatId) return state;
  for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
    const entry = bucket?.[chatId];
    if (!entry?.aliasOf && !entry?.parent_chat) continue;
    if (entry.mouth_chat === mouthChatId) return state;        // unchanged → no write
    const nextBucket = { ...bucket, [chatId]: { ...entry, mouth_chat: mouthChatId } };
    return { ...state, contacts: { ...(state.contacts ?? {}), [surface]: nextBucket } };
  }
  return state;                                                // not an alias → nothing to persist
}

// THE write side of _beingBlock — every per-being field write (mode, threadId, access_level,
// …) lands in the ONE place getBeing reads: `entry.agents.<being>`, merged over the block's
// existing fields (siblings survive), like patchContact. Phase 1 (operator 2026-08-14): there
// is no more second "spine's own `entry[being]` snapshot" destination to split fields between
// — every field always goes here, first write included.
export function patchBeing(state, surface, jidOrSlug, being, fields) {
  const entry = _entryByJidOrSlug(state, surface, jidOrSlug) ?? {};
  const ovr = _obj(_obj(entry.agents)?.[being]);
  const patch = { agents: { ...entry.agents, [being]: { ...ovr, ...fields } } };
  return patchContact(state, surface, jidOrSlug, patch);
}

// THE delete counterpart to patchBeing — patchBeing/patchContact only ever MERGE
// ({...entry, ...patch}), so they cannot express "this being has no registry state at
// all" (a field-wise merge of `undefined`s would leave the block as a truthy object full of
// undefined values, which still reads as present). deleteBeing wipes `entry.agents.<being>`
// OUTRIGHT, so getBeing(...).present reads back false — exactly what a never-instanced
// contact looks like. Used by /agents reset <handle>|all (spine/commands.mjs's agentsReset,
// was eReset) to reset one or more beings' state without touching another resident being's
// block in the same conversation, when it isn't named. Mirrors
// patchBeing's own JID-or-slug lookup (_entryByJidOrSlug) and patchContact's no-op-on-
// not-found contract. `agents` is dropped entirely once its last being is gone, rather than
// left as a stray `{}`.
export function deleteBeing(state, surface, jidOrSlug, being) {
  const entry = _entryByJidOrSlug(state, surface, jidOrSlug);
  if (!entry) return state;
  const nextAgents = { ...entry.agents };
  delete nextAgents[being];
  const patch = { agents: Object.keys(nextAgents).length ? nextAgents : undefined };
  return patchContact(state, surface, jidOrSlug, patch);
}

// Record that a new claude thread was just spawned for a contact's resident being.
// EVERY being (persona included, operator 2026-07-10) writes into its `agents.<being>`
// block so its thread persists alongside the others — merged over the block's existing
// fields (mode survives), and it then shows up as a resident (residentsOf), the intended
// per-being conversation shape. `being` is REQUIRED (callers pass the resolved key).
// `extra`: more fields stamped with the thread (brainpool's identityFeedHash — the feed it carried).
export function recordThread(state, surface, jidOrSlug, threadId, nowIso = nowIsoString(), being, extra = {}) {
  return patchBeing(state, surface, jidOrSlug, being, { threadId, threadCreatedAt: nowIso, identityInjectedAt: nowIso, ...extra });
}

// Resolve the primary entry for a jid OR slug within a surface (the same lookup
// order patchContact uses). Returns the entry object or null. Used by the
// being-aware recordThread to read the current nested block before merging.
function _entryByJidOrSlug(state, surface, jidOrSlug) {
  const byJid = _resolveByJid(state, surface, jidOrSlug);
  if (byJid) return byJid.entry;
  return _findByslug(state, surface, jidOrSlug)?.entry ?? null;
}

// DEAD PAIR — identityDir/readIdentityDir have had NO callers since the old spine died, and
// they are STALE as of 2026-09-10: the live folder is `<slug>/directives/` (Room.directivesDir,
// room-core.mjs), holds only the SHARED layers, and is written by seedIdentityLayers. These two
// still name the pre-rename `identity.d/`, which now exists only in conversations seeded before
// the rename (no migration, by operator ruling). Left in place deliberately — deleting dead code
// was not part of that change — but do NOT reach for them: they are not the live path.
//
// <slug>/identity.d/ — the ordered set of files fed to conversation-e. Files
// sort lexically; numeric prefixes give order + insertion gaps so the operator
// (or E) can drop extras (e.g. 30-project.md) and they're fed too — no schema.
export function identityDir(surface, slug) {
  return join(slugDir(surface, slug), 'identity.d');
}

// Read + concat identity.d/*.md in lexical (= numeric-prefix) order, skipping
// empty files. This is the full bundle fed to E on /e new and /e identity.
export async function readIdentityDir(surface, slug) {
  const idd = identityDir(surface, slug);
  let names = [];
  try { const { readdir } = await import('node:fs/promises'); names = await readdir(idd); }
  catch { return ''; }
  const parts = [];
  for (const n of names.filter(x => x.endsWith('.md')).sort()) {
    try { const t = (await readFile(join(idd, n), 'utf8')).trim(); if (t) parts.push(t); }
    catch (e) { console.error(`!! readIdentityDir ${n}: ${e?.message ?? e}`); }
  }
  return parts.join('\n\n');
}

// ── Identities as flat .md files (operator 2026-07-03) ──────────────────────
// An identity is ONE markdown file `config/agents/identities/<name>.md` (profile). The
// kickoff feed = that identity file + the SHARED pointers/rules (the room template
// config/skeletons/room/{30-pointers,40-rules}.md), identity FIRST — the same content
// + order as the retired 00/30/40 folder trio, just re-sourced. A name with no profile
// identity file falls back to the room template's 00-identity.md (the shipped eGPT
// default). No back-read of the retired config/identities/ location, none of the repo
// root (the operator's new-only house rule).

// Resolve ONE room-template layer FILENAME to a path, PER FILE (operator ruling
// 2026-07-25: "roomTemplateDir prefer the newer file" — the old wholesale "profile dir
// wins whenever it exists" meant an upgraded repo-shipped layer could never reach an
// already-seeded profile, since seed.mjs's copy-if-missing had already planted the old
// content there). preferNewer is the house rule for EVERY seeded file (prefer-newer.mjs)
// — this was just its first instance.
const resolveRoomLayerFile = (name) =>
  preferNewer(join(ROOM_TEMPLATE_PROFILE_DIR, name), join(ROOM_TEMPLATE_SHIPPED_DIR, name));

// Best-effort file read; a missing/unreadable file yields the fallback (never throws).
async function _readFileOr(fp, fallback = '') {
  try { return await readFile(fp, 'utf8'); } catch { return fallback; }
}

// Resolve an identity NAME to its profile markdown file
// config/agents/identities/<name>.md. A missing/blank name is 'egpt' (operator
// 2026-09-10: `personality:` absent ⇒ egpt). Returns the path when it exists, else null
// (the caller falls back to the room template's 00-identity.md — the shipped eGPT default).
export function resolveIdentityFile(name) {
  const safe = sanitizeSlug(name || 'egpt') || 'egpt';
  const p = join(IDENTITIES_PROFILE_DIR, `${safe}.md`);
  return existsSync(p) ? p : null;
}

// Enumerate identity-LAYER names for the `/e` wizard's personality pick: the *.md
// basenames in the profile's config/agents/identities/ (operator-authored: seeded presets +
// wizard free-text layers) PLUS 'egpt' (the shipped default, which lives in the room
// template, not a profile file). Deduped case-insensitively + sorted. Never throws.
export function listIdentityLayers() {
  const seen = new Set();
  const out = [];
  const add = (n) => { const k = n.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(n); } };
  add('egpt');
  let ents = [];
  try { ents = readdirSync(IDENTITIES_PROFILE_DIR, { withFileTypes: true }); } catch { ents = []; }
  for (const ent of ents) {
    if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) add(ent.name.slice(0, -3));
  }
  return out.sort();
}

// The identity slot: the ONE layer a named persona's own file replaces.
const IDENTITY_SLOT = '00-identity.md';

// The room template's numbered feed layers, ENUMERATED (operator 2026-07-25: "there is a
// skeleton folder with numbered files 10-file 30-file2 50-file3") rather than a hardcoded
// 00/10/30/40 quartet — dropping a `50-foo.md` into the template must feed and seed with
// no code change. Enumerates the UNION of the profile AND shipped dirs, deduped by
// filename (per-file resolution — resolveRoomLayerFile — decides which copy's CONTENT is
// used; this just decides which NAMES exist at all, so a file shipped only in the repo
// dir is still found once a profile dir exists). Ordered by NUMERIC prefix (so 100- sorts
// after 40-, which lexical would not), ties broken lexically. Never throws — an
// unreadable dir contributes nothing.
function _listRoomLayerFiles() {
  const seen = new Set();
  for (const dir of [ROOM_TEMPLATE_PROFILE_DIR, ROOM_TEMPLATE_SHIPPED_DIR]) {
    let names = [];
    try { names = readdirSync(dir); } catch { names = []; }
    for (const n of names) if (/^\d+-.+\.md$/i.test(n) && !isSyncArtifact(n)) seen.add(n);
  }
  return [...seen].sort((a, b) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b));
}

// The room template's layers in feed order, as [{ file, text }] — the shape shared by the
// in-context kickoff (readIdentityFeed) and the conversation-folder copy (seedIdentityLayers),
// so what E is FED and what it can later CONSULT can never disagree. A named persona's
// profile file config/agents/identities/<name>.md replaces the 00-identity SLOT only; every other
// layer is shared. In particular the ACTIONS layer (10-actions.md) is a SPINE CONTRACT, not
// an identity trait (operator 2026-07-06: limbs are parsed by reply-actions.mjs for EVERY
// being) — a custom identity still learns the /react grammar.
async function _identityLayers(name) {
  const idFile = resolveIdentityFile(name);
  const files = _listRoomLayerFiles();
  const layers = [];
  for (const file of files) {
    layers.push({ file, text: await _readFileOr(file === IDENTITY_SLOT && idFile ? idFile : resolveRoomLayerFile(file)) });
  }
  // A profile identity with no 00-identity.md in the template still LEADS the feed — a
  // named persona must never lose its identity to a thinned-out room dir.
  if (idFile && !files.includes(IDENTITY_SLOT)) layers.unshift({ file: IDENTITY_SLOT, text: await _readFileOr(idFile) });
  return layers;
}

// The subset of those layers that is WRITTEN to a room's directives/ — the SHARED ones, i.e.
// everything except the 00-identity SLOT (operator 2026-09-10: the identity is fed in
// context, at kickoff and on compaction, and is not a file in that folder). The FEED keeps
// every layer; this narrows only the copy. ONE definition, shared by the seeder and by
// skeletonIdentityFiles, so "what gets written" and "what counts as the skeleton" cannot drift.
const _sharedLayers = (layers) => layers.filter(({ file }) => file !== IDENTITY_SLOT);

// The shared layers that name nothing internal — all an access_level `reader` being is fed or finds
// in its directives/ (2026-10-26, chatboxes). 30-pointers names src, Chrome, the spine helper and
// ssh keys, so it is out. An allowlist: a layer added later stays out until someone judges it.
export const PUBLIC_LAYERS = Object.freeze(['10-actions.md', '40-rules.md']);
const _publicLayers = (layers) => layers.filter(({ file }) => file === IDENTITY_SLOT || PUBLIC_LAYERS.includes(file));

// Seed the room's SHARED directive layers into a Room's OWN folder — a chat conversation or
// an operator-named room alike, since both ARE Rooms (operator 2026-07-25: "they
// all get to model at the beginning, but should also be copied for local consult, since by
// default conversation-e has only access to it's folder"). A brain confined to a Room's own
// tree can't read a layer that was never copied there — and the pointers card tells it to
// read ./directives/.
//
// RE-KEYED ON THE ROOM (operator 2026-07-26: "why an empty identity.d in namedrooms? fix,
// please.") — this used to take (surface, slug) and could only ever resolve
// Room.forChat(surface, slug), so it was structurally incapable of targeting rooms/<name>/.
// The caller now hands in the Room instance it already has (from the persona turn, or from
// /rooms create), and every path below reads off IT.
//
// DESTINATION `<room>/directives/<NN-name>.md`: the path the pointers card names and the one
// Room.directivesDir defines. The folder was `identity.d/` until 2026-09-10, when the operator
// ruled the name off ("models get fed their identity in the beginning and on compaction, but
// the file is not placed in identity.d. that folder needs to change name. directives/ ?").
//
// THE IDENTITY SLOT IS NOT WRITTEN. `_identityLayers` still builds the WHOLE ordered set —
// that is what readIdentityFeed puts in the model's context, personality first, on kickoff
// and on compaction — but only the SHARED layers (10-actions / 30-pointers / 40-rules) are
// filed here. A copy of the personality on disk was never the source of anything; the source
// is config/agents/identities/<name>.md. 10-actions IS filed — the retired installIdentity
// deliberately skipped it ("the limbs live only in-context") and the operator's 2026-07-25
// instruction superseded that. Because nothing per-agent lands here any more, directives/ is
// ONE folder per room, never one per agent.
//
// NO MIGRATION (operator 2026-09-10): a conversation seeded before today keeps its
// identity.d/ on disk, untouched — no shim, no dual read. New and reset rooms get directives/.
//
// COPY-IF-MISSING-OR-DIFFERENT by default (2026-11-27, "the room follows the node card"). A layer
// is written when it is missing OR when what is on disk differs from what would be written — the
// "write only when it changed" rule of writeCard (being-config-card.mjs). An unchanged file is
// not touched (no mtime churn). Before this the default was copy-if-missing, so a card edited
// after a room was seeded (a migration adding an action) never reached that room's directives/
// until a rethread. (What the running thread has in CONTEXT is a separate question, decided in
// brainpool turn() by the hash of the feed it last received.) `overwrite` re-copies every layer
// unconditionally; with the default now converging on the same content it is nearly redundant
// (it still rewrites byte-identical files and is kept, not removed, in this change).
//
// WHO PASSES overwrite:true, and A NOTE ON THE WORD "refresh". The 2026-07-26 ruling used
// "refresh" to mean A THREAD INSTANCED ANEW; since 2026-09-10 that is called `rethread`, and
// `refresh` is a DIFFERENT verb (re-feed into the RUNNING thread). The flag has two callers:
//
//   brainpool.mjs turn(), `overwrite: fresh`  — a thread being instanced (a rethread, a reset,
//                                               a dead session).
//   commands.mjs agentsRefresh + agentsReset  — the operator asking for it outright.
//
// THE TRADE: a hand-edit to <room>/directives/ is replaced on the NEXT TURN (it used to be only
// on the next overwrite). Intended — these are consult COPIES; the source is the room template.
// Two safety valves: the replaced file is first kept as directives/.bak/<file>.<timestamp> (Room.directivesBakDir), and a
// `<file>.local` beside a card (any content) opts that card out — it is never overwritten, not
// even by `overwrite`.
// /rooms create passes no overwrite: a brand-new room's directives/ is empty, so everything is
// "missing" and written.
//
// NEVER throws — a seeding hiccup must not break a turn (or a /rooms create). Returns the
// filenames it wrote.
export async function seedIdentityLayers(room, name, { io = {}, overwrite = false, publicOnly = false } = {}) {
  const readFileFn = io.readFile ?? readFile;
  const writeFileFn = io.writeFile ?? writeFile;
  const mkdirFn = io.mkdir ?? mkdir;
  const unlinkFn = io.unlink ?? unlink;
  const wrote = [];
  const statFn = io.stat ?? stat;
  const existsFn = async (p) => { try { await statFn(p); return true; } catch { return false; } };
  const readOrNull = async (p) => { try { return await readFileFn(p, 'utf8'); } catch { return null; } };   // missing → null
  try {
    const shared = _sharedLayers(await _identityLayers(name));
    const layers = publicOnly ? _publicLayers(shared) : shared;
    const dir = room.directivesDir;
    // The Room's WHOLE tree — directives/ AND media/ files/ scripts/ — through the
    // abstraction's own ensureTree, the SAME call /rooms create makes (operator 2026-07-26:
    // "the work is for the Room abstraction, it is then for free in a room or conversation
    // on any network"). Before this the list was duplicated here and had drifted from /rooms
    // create's copy.
    //
    // Created HERE — in the very function that writes the pointers card that advertises
    // ./media/ and ./scripts/ — so card and folders can never disagree. That is the lesson
    // of the `./transcripts/` dead-end (2026-07-25): a card naming a directory nothing ever
    // created sent E to a path that did not exist. Empty by design: the operator (or E)
    // puts things in; an empty folder tells E honestly that there are none yet.
    await room.ensureTree({ io: { mkdir: mkdirFn } });
    for (const { file, text } of layers) {
      if (!text.trim()) continue;                                  // an empty layer is not a file worth writing
      const fp = join(dir, file);
      // OPT-OUT: a `<file>.local` beside the card means this room keeps its own copy — never touched.
      if (await existsFn(`${fp}.local`)) continue;
      const existing = await readOrNull(fp);
      if (existing === text) { if (!overwrite) continue; }           // already there and the same — nothing to write
      else if (typeof existing === 'string') {                        // replacing a different copy: keep it
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        await mkdirFn(room.directivesBakDir, { recursive: true });
        await writeFileFn(join(room.directivesBakDir, `${file}.${stamp}`), existing, 'utf8');
      }
      await writeFileFn(fp, text, 'utf8');
      wrote.push(file);
    }
    // A public desk holds no card its being is not fed — an /agents refresh|reset or an earlier
    // level may have filed one there.
    if (publicOnly) {
      for (const { file } of shared.filter((l) => !layers.includes(l))) {
        try { await unlinkFn(join(dir, file)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
      }
    }
  } catch (e) { console.error(`!! seedIdentityLayers(${room?.baseDir?.() ?? '?'}): ${e?.message ?? e}`); }
  return wrote;
}

// The directives/ FILENAMES a fresh seedIdentityLayers(room, name) would write — i.e. what
// "just the seeded skeleton" means for a room's directives/, straight from the same source
// seedIdentityLayers reads (_identityLayers, narrowed by the SAME _sharedLayers filter),
// never a hand-kept list that could drift from it. Used by /rooms <slug> delete
// (spine/commands.mjs) to tell "still just the skeleton" apart from "something was added"
// without re-deriving the skeleton's contents itself.
export async function skeletonIdentityFiles(name = 'egpt') {
  const layers = _sharedLayers(await _identityLayers(name));
  return new Set(layers.filter(({ text }) => text.trim()).map(({ file }) => file));
}

// Read identity <name>'s concatenated kickoff feed — every room layer in numeric order,
// with the 00-identity slot resolved to the named persona. WITHOUT writing any copies (the
// copy is seedIdentityLayers' job, called beside this at the turn boundary). Never empty
// for a resolvable persona (eGPT is the default).
// Cards may quote CONFIG values with {{dotted.key}} — the pointers card names
// chrome.bin / chrome.profile_dir that way, so a being is TOLD where Chrome and
// its CDP profile live instead of guessing (operator 2026-08-24: "both the path
// to the chrome browser and the profile path need to be told in pointers, and
// configured in config.yaml"). Config stays the single source; the card quotes
// it. A placeholder that resolves to nothing removes its WHOLE line, so a card
// never advertises a path this node has not configured.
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

// The `mode: auto` operator-role instruction layer (config/skeletons/auto-mode.md). A
// seeded profile file like any other, so it resolves by the same rule: preferNewer picks
// whichever of {profile copy, shipped copy} is newer (operator 2026-07-26 — read
// profile-first, it was the room-template staleness trap all over again: seeded once,
// then no upgrade to the shipped layer could ever reach the node). '' when absent (an
// auto conversation then simply gates like 'on' with no extra layer — never throws).
// Appended to an auto conversation's kickoff feed by the brainpool.
export async function readAutoModeLayer() {
  const profile = join(SKELETONS_PROFILE_DIR, 'auto-mode.md');
  const shipped = join(SKELETONS_SHIPPED_DIR, 'auto-mode.md');
  return (await _readFileOr(preferNewer(profile, shipped))).trim();
}

// Full-install announcement: the whole LAYER bundle (manifest +
// personality + rules + pointers + any extras), re-grounding the model.
export function buildIdentityAnnouncement(personalityName, feed) {
  // Feed ONLY the identity text — no "Reboot complete / Installing persona" preamble
  // (operator 2026-06-29: that framing reads like a roleplay setup the model declines).
  return String(feed ?? '').trim();
}

// Legacy frame kept for slash/egpt.mjs (the cross-chat @egpt variant) until it
// migrates to the layer feed. Embeds the manifest first when present.
export function buildRebootAnnouncement(personalityName, bundle) {
  const { manifest = '', identity = '', rules = '', pointers = '' } = bundle;
  return [
    'Reboot complete. All systems operational.',
    `Installing persona: ${personalityName}`,
    '',
    manifest.trim(),
    manifest.trim() ? '' : null,
    identity.trim(),
    '',
    'Please, remember to:',
    '- follow the ./rules.md:',
    rules.trim(),
    '',
    '- read your ./pointers.md file when you think you lack an ability or tool:',
    pointers.trim(),
  ].filter(x => x != null).join('\n');
}

// ── YAML serialization ─────────────────────────────────────────────────────

// The ON-DISK representation is SLIM (operator 2026-07-02): each contact's `pushedName`
// becomes the INLINE COMMENT on its jid key (` # <name>`, not a data key), the derived
// `slug` is dropped (recovered from conversation_path's basename), and the lifecycle
// timestamps (firstSeenAt/threadCreatedAt/identityInjectedAt) are dropped (they live in the
// conversation's stats.yaml). `home_dir` + the home-relative `conversation_path` are always
// emitted so each entry is a relocatable pointer. The IN-MEMORY shape is UNCHANGED — parse
// re-hydrates slug + pushedName as fields — so every consumer keeps working; only the FILE
// slims. Aliases (`{aliasOf}`) pass through untouched.
//
// `readonly` and `threadId` are a different case: the pre-nested flat persona slots, dead
// since the per-being shape landed (their last reader died in 50d7f40 / 2d7d226), and unlike
// slug/pushedName they are dropped PERMANENTLY — never re-hydrated by parse() — so the entry's
// next write purges the dead keys for good.
//   readonly  (2026-07-26) OBJECT-valued, so on disk it used to read as a phantom resident.
//   threadId  (2026-07-26) the corpse that made the REGISTRY UNREADABLE. Measured on the live
//             file: of 106 primary entries, 92 carried `threadId: null` and 14 carried a real
//             UUID that nothing reads, sitting directly above the nested
//             `entry[<being>].threadId` that is actually live — and the two ids DIFFER. An
//             operator opening an entry saw a missing/wrong thread at the top and the real
//             one 30 lines below. ensureContact stopped WRITING the key on 2026-07-26; this
//             is what retires the ones already on disk.
//   mode      (2026-07-26) the same corpse one more time. MEASURED on the live file: of 106
//             primary entries, 10 carry a flat `mode` that NOTHING reads — gating.mjs resolves a
//             mode off the per-being view (getBeing → entry[<being>].mode, or the entry's
//             agents.<name>.mode override), and there has been no flat fallback since 2026-07-10.
//             Since residentsOf became a POSITIVE test (09d1fad) a string-valued flat `mode` can
//             no longer fake a resident, but it IS still contributed as registry-rung config and
//             surfaces in conversations.readonly.yaml, above the nested block that actually
//             governs — the same "wrong value at the top, real one 30 lines down" trap threadId
//             set.
// All three are TOP-LEVEL-only drops — the loop below reads `Object.entries(entry)`, one level
// deep, so a resident's own block (now `entry.agents.<being>`) is untouched (copied across
// whole, by reference, never walked).
//
// PHASE 1 (operator 2026-08-14): the per-being shape itself collapsed to ONE block,
// `entry.agents.<being>` — the `readonly` sub-object is retired everywhere, and the OLD
// `entry[<being>]` block (mode/threadId/readonly, written directly on the entry) is now the
// SAME kind of corpse threadId/mode/readonly were above. It is dropped the same way: never
// re-hydrated, purged on the entry's next write, recognized by `_isLegacyBeingBlock` (an
// object carrying any of `_LEGACY_BEING_FIELDS`) rather than by a fixed key name, since the
// key IS the being's name and isn't known in advance.
const _SLIM_DROP = new Set(['slug', 'pushedName', 'firstSeenAt', 'threadCreatedAt', 'identityInjectedAt', 'threadCwd', 'readonly', 'threadId', 'mode']);
const _pathBasename = (p) => String(p ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '';

// The slimmed plain object (derived/moved keys dropped) + the jid→name map the key comments carry:
// what serialize writes, and what writeState's write-through hydrates.
function _slim(state) {
  const src = state && typeof state === 'object' ? state : emptyState();
  const names = {};   // `${surface}\0${jid}` -> pushedName
  const outContacts = {};
  for (const [surface, bucket] of Object.entries(src.contacts ?? {})) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) { outContacts[surface] = bucket; continue; }
    const outBucket = {};
    for (const [jid, entry] of Object.entries(bucket)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.aliasOf) { outBucket[jid] = entry; continue; }
      const slim = {};
      for (const [k, v] of Object.entries(entry)) {
        if (_SLIM_DROP.has(k)) continue;
        if (k !== 'agents' && _isLegacyBeingBlock(v)) continue;   // dead entry[<being>] corpse (phase 1) — see the note above
        slim[k] = v;
      }
      // Always emit the relocatable pointer: home_dir + a (home-relative) conversation_path
      // — computed from the slug when absent so the derived slug survives the round-trip.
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
        if (nm) pair.key.comment = ' ' + nm;   // renders `"<jid>": # <name>` on the key line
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
  // Re-hydrate the in-memory fields the slim file omits: pushedName from the jid key's inline
  // comment (recovered as the value's commentBefore after a round-trip), slug from
  // conversation_path's basename. An OLD file that still carries pushedName/slug as KEYS keeps
  // them (a comment/derivation only fills when the key is absent), so pre-migration YAML reads
  // byte-for-byte the same in memory.
  const contactsNode = doc.get('contacts');
  const commentByJid = {};   // `${surface}\0${jid}` -> recovered name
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

// parse(serialize(state)) without the YAML round-trip (writeState's write-through): a JSON copy
// drops what YAML drops (undefined), and a name comes back trimmed, as a key comment does.
function _stored({ slimState, names }) {
  const obj = JSON.parse(JSON.stringify(slimState));
  _hydrate(obj.contacts, (surface, jid) => names[`${surface}\0${jid}`]?.trim());
  return obj;
}

// ── Disk I/O helpers ───────────────────────────────────────────────────────

// THE surface routing decision, read half (operator 2026-08-26): a `room` is a
// conversation with a different base dir, so its per-being state is backed by
// config/rooms.yaml, not this file — and an `agent` (a being's own global conversation,
// operator 2026-09-01) by config/agents.yaml, the SAME rung over a second registry.
// mergeRoomBeings / mergeAgentBeings hydrate each such entry's `agents:` block from the
// sibling file — read-through, so an entry whose block is still only in conversations.yaml
// keeps it (and its thread) until the next write moves it. Everything above this line
// (getBeing, patchBeing, recordThread, brainpool) sees ONE state object and never learns
// which file backed it.
// Served from the in-memory copy while the file is unchanged (src/stat-cache.mjs); each read
// gets its own copy, so a caller mutating it never reaches the next one.
const _parseFile = (text) => (text == null ? emptyState() : parse(text));
export async function readState(yamlPath, { cache = statCache } = {}) {
  let state;
  try {
    state = structuredClone(await cache.read(yamlPath, _parseFile));
  } catch (e) {
    // ENOENT on first daemon run is legitimate (empty registry).
    // Anything else (parse error, permission, IO) must surface so
    // the operator can see WHY the registry came back empty
    // — silent fallback is how we lost yesterday's contacts.
    if (e?.code !== 'ENOENT') {
      console.error(`!! readState(${yamlPath}): ${e?.stack ?? e?.message ?? e}`);
    }
    state = emptyState();
  }
  const withRooms = await mergeRoomBeings(state, { path: roomsPathBeside(yamlPath) });
  return mergeAgentBeings(withRooms, { path: agentsPathBeside(yamlPath) });
}

// Atomic write: serialize → temp file → rename to final. Protects against
// torn writes if the process is killed mid-write or if a concurrent reader
// catches the file half-written. The rename is atomic at the fs level on
// both POSIX and Windows NTFS (within the same volume). Codex review
// 2026-05-21: parse failures returning emptyState made the next write
// dangerous — atomicity removes the partial-write class of failures.
// …and the write half of that ONE decision: a room's `agents:` block is persisted into
// the sibling rooms.yaml (an agent's into agents.yaml) and STRIPPED from what this file
// serializes, so no two of them hold the same key twice. Each half only writes when the
// row actually differs.
// WRITE-THROUGH: the in-memory copy becomes what a re-read would parse, stamped with the temp
// file's stat (a rename keeps it), so the next read neither reads nor parses.
let _tmpSeq = 0;
export async function writeState(yamlPath, state, { cache = statCache } = {}) {
  const roomed = await persistRoomBeings(state, { path: roomsPathBeside(yamlPath) });
  const routed = await persistAgentBeings(roomed, { path: agentsPathBeside(yamlPath) });
  await mkdir(dirname(yamlPath), { recursive: true });
  const slim = _slim(routed);
  const tmp = `${yamlPath}.tmp-${process.pid}-${Date.now()}-${++_tmpSeq}`;
  await writeFile(tmp, _yaml(slim), 'utf8');
  const written = await stat(tmp);
  await rename(tmp, yamlPath);
  cache.put(yamlPath, written, _stored(slim), _parseFile);
}

// ── Migration: conversations.json → conversations.yaml ────────────────────

// Reads the old JID-keyed JSON shape and rebuilds it as the new slug-keyed
// YAML shape. JSON entries with the same customName merge into one
// new contact (their JIDs accumulate). Old entries without a customName
// get a slug derived from pushedName, or 'contact_<short>'.
//
// Returns { migrated: <#contacts>, jids: <#total jids merged> } or null
// when no migration needed.
// OLD-SPINE ONLY (dead on the v2 path; invoked only from egpt-spine.mjs) — retire with the old spine.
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
    // Preserve customNameSource flag if operator set one.
    if (row.customNameSource) state.contacts[slug].customNameSource = row.customNameSource;
  }
  return { state, migrated: Object.keys(state.contacts).length, jids: totalJids };
}

// LOAD-BEARING: readdirSync is used by listIdentityLayers. It sat under the
// old-spine layout-migration section, which was removed with the old spine — the
// import stays (ESM hoists it, so the mid-file position is harmless).
import { readdirSync } from 'node:fs';
// ── ISO time helper ────────────────────────────────────────────────────────

export function nowIsoString(d = new Date()) {
  return d.toISOString();
}

// Convert legacy numeric `at` (ms since epoch) → ISO. Used by persona-state
// when reading old config.json that still has numeric timestamps.
export function isoFromMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  try { return new Date(ms).toISOString(); } catch { return null; }
}
