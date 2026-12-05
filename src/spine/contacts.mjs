// contacts.mjs — the ONE shared contact-resolver service (§2c). Three services
// used to each carry a private `resolveSlug` that called ensureContact ONLY when
// the contact was missing, so for a KNOWN chat the pushedName refresh /
// conversation_path backfill / RENAME tracking never re-armed — a renamed group
// kept its stale slug forever, and none of the three moved the on-disk folder if a
// rename HAD fired (transcript.md + media/ orphaned in the old dir). This service
// centralizes that resolution and carries the v1-parity rename side-effect the old
// dispatcher owned (dispatch.mjs: fs.rename oldDir→newDir + a renames.log line).
//
// Effectful deps (conv-state load/write, fs) are injected so it's testable
// in-memory; the pure slug/rename helpers are imported directly.
import { slugDir, ensureContact, renameLogLine, mutateState, aliasTargetOf, aliasTranscriptKeyOf, forkKeyOf, getContact, reslug, chatFirstSeen, accumChatsOf, threadFolders } from '../conversations-state.mjs';
import { Room } from '../room-core.mjs';
import { renameRoomRow } from '../rooms-file.mjs';
import { shortChatId } from '../bridges/chat-id.mjs';
import { followMemory } from '../claude-memory.mjs';
import { rename as fsRename, appendFile as fsAppendFile } from 'node:fs/promises';
import { join } from 'node:path';

// A folder rename that failed (EBUSY: a CLI holds the folder as its cwd) is not tried again for this long, per chat.
export const RENAME_RETRY_MS = 5 * 60_000;

// jsonlStoreRoot / claudeProjectsRoot: the CLI roots a renamed folder's memory follows in (tests point them at a fixture).
export function createContacts({ loadState, writeState, io = {}, onLog = () => {}, uniqueTitleOf = () => false, jsonlStoreRoot = null, claudeProjectsRoot = null, now = () => Date.now(), renameRetryMs = RENAME_RETRY_MS } = {}) {
  if (typeof loadState !== 'function' || typeof writeState !== 'function') {
    throw new Error('createContacts: loadState + writeState are required');
  }
  const rename = io.rename ?? fsRename;
  const appendFile = io.appendFile ?? fsAppendFile;
  const renameRow = io.renameRoomRow ?? renameRoomRow;
  // A chat that moved to a new id (boot moveChat): its old id resolves to where it went. In memory
  // (moves are rare): a restart forgets it, and the limb re-learns it from the next refused send.
  const movedTo = new Map();
  const current = (surface, chatId) => movedTo.get(`${surface}\0${chatId}`) ?? chatId;
  // When a chat was first seen (ms), for ensureContact's 60 s merge of a second id of the same chat:
  // this process's record of the chats it registered (a new chat's stats write can trail its second
  // id), else, when ensureContact asks, the holder's stats first_seen, which survives a restart.
  const firstSeen = new Map();
  const statsFirstSeen = io.statsFirstSeen ?? ((surface, id, name) => chatFirstSeen(surface, id, { name, io }));
  const ctxOf = (surface, chatName, seed, chatId) => ({ pushedName: chatName, slugHint: chatName, seed, uniqueTitle: uniqueTitleOf(surface, chatId), firstSeenOf: (id) => firstSeen.get(`${surface}\0${id}`) });
  // `${surface}\0${primary jid}` → { to, until }: its folder rename to `to` failed; until then the folder is kept, untried.
  const renameHeld = new Map();
  const held = (surface, ens) => { const h = renameHeld.get(`${surface}\0${ens.jid}`); return !!h && h.to === ens.renamedTo && now() < h.until; };
  // The rename not taken: the entry and its forks stay on the old folder. { next, changed } against `state`.
  const keepFolder = (state, ens, surface, chatId) => {
    const next = reslug(ens.state, surface, ens.jid, ens.renamedTo, ens.renamedFrom);
    return { next, changed: JSON.stringify(getContact(next, surface, chatId)?.entry) !== JSON.stringify(getContact(state, surface, chatId)?.entry) };
  };

  /**
   * Resolve (and self-heal) the slug for a chat. ALWAYS calls ensureContact —
   * for new AND known contacts — which is what re-arms the pushedName refresh,
   * the conversation_path backfill, and the name-tracking rename. ensureContact
   * only reports `changed` when a field actually differs, so a steady-state
   * re-sight (same title, nothing to backfill) does no write.
   * `seed` is what a BRAND-NEW entry is created with (ensureContact ignores it otherwise).
   * @returns {Promise<string|null>} the slug, or null when unresolvable (caller treats null as skip)
   */
  // A unique_title chatbox's title another chat already holds is refused, not suffixed (the template must name a unique claim).
  const refusal = (ens) => onLog(`chatbox: chat_title "${ens.refused.title}" is already ${ens.refused.holder}'s folder — the template must name a unique claim (e.g. {username}); ${ens.slug ? 'this chat keeps its folder' : 'this visitor is refused'}`);
  async function resolve(surface, chatId, { chatName, seed } = {}) {
      // A known chat with nothing to change is a READ: answered without the node-wide lock. So is one whose only
      // change is a folder rename held back (renameHeld).
      if (chatId) {
        try {
          const st = await loadState();
          const seen = ensureContact(st, surface, current(surface, chatId), ctxOf(surface, chatName, seed, chatId));
          if (!seen.changed) { if (seen.refused) refusal(seen); return seen.slug ?? null; }
          if (seen.renamedTo && held(surface, seen) && !keepFolder(st, seen, surface, current(surface, chatId)).changed) return seen.renamedFrom;
        } catch { /* the locked path below reports it */ }
      }
      // Serialize the whole load→mutate→write against the shared registry so two
      // DIFFERENT conversations' first-seen registrations (now concurrent, per the
      // per-conversation turn FIFO) can't interleave and lose one contact.
      return mutateState(writeState, async () => {
      try {
        if (!chatId) return null;
        chatId = current(surface, chatId);   // again under the lock: a move may have landed meanwhile
        const state = await loadState();
        let ens = ensureContact(state, surface, chatId, ctxOf(surface, chatName, seed, chatId));
        if (ens.needsFirstSeen) {
          const holder = ens.needsFirstSeen;
          const ms = await statsFirstSeen(surface, holder, getContact(state, surface, holder)?.entry?.pushedName);
          if (ms != null) { firstSeen.set(`${surface}\0${holder}`, ms); ens = ensureContact(state, surface, chatId, ctxOf(surface, chatName, seed, chatId)); }
        }

        // Rename: the chat's TITLE changed (a group renamed, or a placeholder
        // learning its real name, or a legacy -yymmddhhmm slug dropping its stamp)
        // → ensureContact already recomputed the slug. The thread is NOT reset (operator
        // ruling 2026-07-26: a rename is the SAME conversation under a new name) —
        // the nested per-being threadId carries over untouched. The pushedName-only
        // rename logic lives entirely in ensureContact; here we only do the
        // filesystem half the old dispatcher did: move the slug dir so
        // transcript.md + media/ follow the name, then record the rename inside the
        // NEW folder's own history.
        if (ens.refused) refusal(ens);
        let { state: next, changed, slug } = ens;
        if (ens.renamedFrom && ens.renamedTo) {
          const newDir = slugDir(surface, ens.renamedTo);
          let failed = held(surface, ens) ? { code: 'HELD' } : null;
          if (!failed) { try { await rename(slugDir(surface, ens.renamedFrom), newDir); } catch (e) { failed = e; } }
          if (!failed) {
            renameHeld.delete(`${surface}\0${ens.jid}`);
            onLog(`re-slugged "${ens.renamedFrom}" → "${ens.renamedTo}" (name changed)`);
            // appendRenameLog hard-codes the real fs, so append via the io seam to
            // stay in-memory-testable (operator: renames logged in the conv folder).
            try { await appendFile(join(newDir, 'renames.log'), renameLogLine(ens.renamedFrom, ens.renamedTo, 'name changed'), 'utf8'); }
            catch (e) { onLog(`renames.log "${ens.renamedTo}": ${e?.message ?? e}`); }
            // Claude Code keys auto-memory by cwd: the memory of every thread that ran in the folder follows it.
            const threadIds = threadFolders(state).filter((t) => t.surface === surface && t.slug === ens.renamedFrom).map((t) => t.threadId);
            await followMemory({ fromCwd: slugDir(surface, ens.renamedFrom), toCwd: newDir, threadIds, jsonlStoreRoot, claudeProjectsRoot, io, onLog });
          } else if (failed.code !== 'ENOENT') {   // ENOENT = no folder yet → adopt the new name
            // Folder didn't move → entry and its forks stay on it (slug + path); a sighting after renameRetryMs retries.
            if (failed.code !== 'HELD') {
              renameHeld.set(`${surface}\0${ens.jid}`, { to: ens.renamedTo, until: now() + renameRetryMs });
              onLog(`re-slug rename "${ens.renamedFrom}"→"${ens.renamedTo}" failed, kept old folder (tried again in ${Math.round(renameRetryMs / 60_000)} min): ${failed.message ?? failed}`);
            }
            slug = ens.renamedFrom;
            ({ next, changed } = keepFolder(state, ens, surface, chatId));
          }
          // Its config/rooms.yaml row (members, radio, heartbeats, …) is keyed by the slug too.
          if (slug === ens.renamedTo) {
            const [from, to] = [ens.renamedFrom, ens.renamedTo].map((s) => Room.forChat(surface, s).ns());
            try { if (await renameRow(from, to)) onLog(`rooms.yaml row "${from}" → "${to}"`); }
            catch (e) { onLog(`rooms.yaml row "${from}" not moved: ${e?.message ?? e}`); }
          }
        }

        if (changed) await writeState(next);
        if (ens.isNew) firstSeen.set(`${surface}\0${ens.jid}`, Date.now());
        return slug ?? null;
      } catch (e) { onLog(`resolve ${surface}/${chatId}: ${e?.message ?? e}`); return null; }
      });
  }

  /**
   * WHERE a chat's transcript is filed — BOTH the shared folder AND the per-surface FILE, the ONE
   * helper the write path (src/spine/transcript.mjs) and the read paths (boot.readTranscript for
   * mode:accum + the voice-note reuse, commands.mjs /send + /read quoted-lookup) all go through, so
   * a side-room's log can never land in one file on write and be read back from another.
   *
   * The FOLDER is canonical/shared, exactly as resolve() follows the `aliasOf` today — a `/join`
   * side-room shares the original's slug, folder, media and being thread. ONLY the transcript
   * FILENAME is per-surface: transcript.md for the original chat (not an alias), transcript-<key>.md
   * for a side-room, where <key> is the side-room's STORED key — its sanitized title, which /join
   * wrote onto the alias entry at creation (aliasTranscriptKeyOf). It is read off state keyed by
   * chatId, so it is identical at every write and read site and never depends on a live ev.chatName;
   * a side-room made before the key was stored falls back to its short chatId. aliasTargetOf is the
   * RAW read of the alias map — what distinguishes "this chatId IS a side-room" from "the primary".
   * @returns {Promise<{slug:string, room:Room, path:string}|null>} null when unresolvable
   */
  async function transcriptTarget(surface, chatId, { chatName, seed } = {}) {
    const slug = await resolve(surface, chatId, { chatName, seed });
    if (!slug) return null;
    const room = Room.forChat(surface, slug);
    return { slug, room, path: room.transcriptPathFor(transcriptKeyOf(await loadState(), surface, chatId)) };
  }
  // …its path as state has it now, never resolved: a read (no write, no folder rename) for a reader that polls (an app door).
  async function transcriptPathOf(surface, chatId) {
    const state = await loadState();
    const slug = getContact(state, surface, current(surface, chatId))?.slug;
    return slug ? Room.forChat(surface, slug).transcriptPathFor(transcriptKeyOf(state, surface, chatId)) : null;
  }
  // aliasTargetOf non-null ⇒ a side-room ⇒ transcript-<key>.md, key = its stored title (else the
  // short chatId); a /split fork ⇒ its own key; a primary/standalone chat ⇒ null ⇒ transcript.md.
  const transcriptKeyOf = (state, surface, chatId) => (aliasTargetOf(state, surface, chatId)
    ? (aliasTranscriptKeyOf(state, surface, chatId) ?? shortChatId(chatId))
    : forkKeyOf(state, surface, chatId));

  /**
   * THE FILES ONE ACCUM READS for a chat (operator 2026-11-20): its own transcriptTarget first, then the
   * transcript of every other chat that is one conversation with it — a chat and its SI+ side group
   * (conversations-state.accumChatsOf; a /join room and a /split are not). A chat with no such sibling:
   * null, its transcriptTarget alone is the accum. The siblings share the folder, so their files are named
   * from state alone: only the chat itself is resolved, with the name it arrived under — a sibling is never
   * resolved by another group's title, which would re-slug the chat.
   * @returns {Promise<Array<{chatId:string, slug:string, room:Room, path:string}>|null>}
   */
  async function accumTargets(surface, chatId, { chatName, seed } = {}) {
    const own = await transcriptTarget(surface, chatId, { chatName, seed });
    if (!own) return null;
    const state = await loadState();
    const others = accumChatsOf(state, surface, chatId).slice(1);
    if (!others.length) return null;
    return [{ chatId, ...own }, ...others.map((id) => ({ chatId: id, slug: own.slug, room: own.room, path: own.room.transcriptPathFor(transcriptKeyOf(state, surface, id)) }))];
  }

  return { resolve, transcriptTarget, transcriptPathOf, accumTargets, moved: (surface, from, to) => movedTo.set(`${surface}\0${from}`, to) };
}
