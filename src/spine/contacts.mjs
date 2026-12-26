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
import { slugDir, ensureContact, renameLogLine, mutateState, aliasTargetOf, aliasTranscriptKeyOf, forkKeyOf, getContact, reslug, chatFirstSeen, accumChatsOf, threadFolders, renameSlugDir, findChatFolder, fixedSlugFor, patchContact, FOLDER_MOVES_DIR, folderMoveId, residentsOf, chatIdsOf, otherChatIn } from '../conversations-state.mjs';
import { Room } from '../room-core.mjs';
import { renameRoomRow } from '../rooms-file.mjs';
import { shortChatId } from '../bridges/chat-id.mjs';
import { followMemory } from '../claude-memory.mjs';
import { appendFile as fsAppendFile, writeFile as fsWriteFile, mkdir as fsMkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

// A folder rename that failed (EBUSY: a CLI holds the folder as its cwd) is not tried again for this long, per chat.
export const RENAME_RETRY_MS = 5 * 60_000;
// After an adoption by chat id, a title rename back to the old folder waits this long (this node's title may be stale).
export const ADOPT_HOLD_MS = 30 * 60_000;

// jsonlStoreRoot / claudeProjectsRoot: the CLI roots a renamed folder's memory follows in (tests point them at a fixture).
// rekeyBeats(fromNs, toNs): the heartbeat loader's rekey. warm: { keyOf: brain.warmKey, busy(key), evict: brain.evict } (boot).
// movesDir: the folder-moves journal (boot: FOLDER_MOVES_DIR; null: none kept).
// onMixedFolder({ surface, slug, chatId, other }): a chat's folder holds another chat's transcript (boot: to admin_channel).
export function createContacts({ loadState, writeState, io = {}, onLog = () => {}, uniqueTitleOf = () => false, jsonlStoreRoot = null, claudeProjectsRoot = null, now = () => Date.now(), renameRetryMs = RENAME_RETRY_MS, rekeyBeats = null, warm = null, movesDir = null, onMixedFolder = () => {} } = {}) {
  if (typeof loadState !== 'function' || typeof writeState !== 'function') {
    throw new Error('createContacts: loadState + writeState are required');
  }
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
  const ctxOf = (surface, chatName, seed, chatId, ownChat = false) => ({ pushedName: chatName, ownChat, slugHint: chatName, seed, uniqueTitle: uniqueTitleOf(surface, chatId), firstSeenOf: (id) => firstSeen.get(`${surface}\0${id}`), folderHeld: (slug, ids) => folderHeld(surface, chatId, slug, ids) });
  // `${surface}\0${chat id}\0${slug}` → until: that folder held another chat's transcript; not read again till then.
  const heldFolders = new Map();
  const folderHeld = (surface, chatId, slug, ids) => {
    const key = `${surface}\0${chatId}\0${slug}`;
    if (now() < (heldFolders.get(key) ?? 0)) return true;
    if (!otherChatIn(slugDir(surface, slug), ids)) return false;
    heldFolders.set(key, now() + renameRetryMs);
    return true;
  };
  // `${surface}\0${primary jid}` → { to, until }: its folder rename to `to` failed; until then the folder is kept, untried.
  const renameHeld = new Map();
  const heldAt = (surface, jid, to) => { const h = renameHeld.get(`${surface}\0${jid}`); return !!h && h.to === to && now() < h.until; };
  // `${surface}\0${primary jid}` → { from, to, until }: its folder was adopted by chat id; a rename to → from waits till `until`.
  const adoptedFrom = new Map();
  const heldBack = (surface, ens) => {
    const a = adoptedFrom.get(`${surface}\0${ens.jid}`);
    if (!a || a.from !== ens.renamedTo || a.to !== ens.renamedFrom || now() >= a.until || !(io.existsSync ?? existsSync)(Room.forChat(surface, a.to).transcriptPath)) return false;
    if (!a.said) { a.said = true; onLog(`not renamed back "${a.to}" → "${a.from}": adopted by chat id, held ${Math.round(ADOPT_HOLD_MS / 60_000)} min`); }
    return true;
  };
  const held = (surface, ens) => heldAt(surface, ens.jid, ens.renamedTo) || heldBack(surface, ens);
  // The rename not taken: the entry and its forks stay on the old folder. { next, changed } against `state`.
  const keepFolder = (state, ens, surface, chatId) => {
    const next = reslug(ens.state, surface, ens.jid, ens.renamedTo, ens.renamedFrom);
    return { next, changed: JSON.stringify(getContact(next, surface, chatId)?.entry) !== JSON.stringify(getContact(state, surface, chatId)?.entry) };
  };
  // `${surface}\0${primary jid}` → until: the chat's folder was looked for by chat id and not found; not looked for again till then.
  const lookMiss = new Map();
  const fold = (s) => (process.platform === 'linux' ? s : s.toLowerCase());
  // `${surface}\0${chat}\0${other}`: two chats found in one folder, said once.
  const mixedSaid = new Set();
  const sayMixed = (surface, slug, chatId, ids) => {
    const other = otherChatIn(slugDir(surface, slug), ids), key = other && `${surface}\0${[chatId, other].sort().join('\0')}`;
    if (!other || mixedSaid.has(key)) return;
    mixedSaid.add(key);
    onLog(`two chats in one folder "${surface}/${slug}": ${chatId} and ${other}; nothing moved`);
    onMixedFolder({ surface, slug, chatId, other });
  };
  // The registry's folder lacks the chat's live transcript: the folder that has it, by chat id (never one the registry gives a chat), else null.
  async function foundAt(state, surface, jid, slug) {
    if (!slug || fixedSlugFor(surface, jid) || (io.existsSync ?? existsSync)(Room.forChat(surface, slug).transcriptPath)) return null;
    const key = `${surface}\0${jid}`;
    if (now() < (lookMiss.get(key) ?? 0)) return null;
    const slugs = new Set(Object.values(state.contacts?.[surface] ?? {}).filter((e) => e?.slug && !e.aliasOf).map((e) => fold(e.slug)));
    const at = await findChatFolder({ dir: dirname(slugDir(surface, slug)), ids: chatIdsOf(state, surface, jid), skip: (name) => slugs.has(fold(name)) });
    if (!at) lookMiss.set(key, now() + renameRetryMs);
    return at;
  }
  // The chat moves to the folder found: its name stands in for a title that would name the old folder straight back.
  const adopt = (ens, surface, to) => {
    let state = reslug(ens.state, surface, ens.jid, ens.renamedTo ?? ens.slug, to);
    if (!ens.renamedTo) state = patchContact(state, surface, ens.jid, { pushedName: to });
    return { ...ens, state, slug: to, changed: true, renamedFrom: ens.renamedFrom ?? ens.slug, renamedTo: to };
  };
  // The old folder whose leftovers still wait to merge into the chat's (`leftovers_from`), set or cleared (null).
  const withLeftovers = (state, surface, jid, from) => {
    const { leftovers_from: _, ...e } = state.contacts[surface][jid];
    return { ...state, contacts: { ...state.contacts, [surface]: { ...state.contacts[surface], [jid]: from ? { ...e, leftovers_from: from } : e } } };
  };
  // The entries of `surface` a move changed, as they were and are.
  const entriesChanged = (a, b, surface) => {
    const out = { before: {}, after: {} };
    const [x, y] = [a.contacts?.[surface] ?? {}, b.contacts?.[surface] ?? {}];
    for (const id of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (JSON.stringify(x[id]) === JSON.stringify(y[id])) continue;
      out.before[id] = x[id] ?? null;
      out.after[id] = y[id] ?? null;
    }
    return out;
  };
  // The chat's warm sessions whose cwd is its folder (a fork's too): [being, ev] pairs; null when one is busy. Not a being
  // pinned elsewhere. A warm key is being:engine:surface:slug[:fork] (brainpool keepsWarm reads it the same way).
  function warmIn(state, surface, ids, slug) {
    const out = [];
    for (const being of new Set([...ids].flatMap((x) => residentsOf(state.contacts?.[surface]?.[x] ?? {})))) {
      for (const x of ids) {
        const ev = { surface, chatId: x }, key = warm.keyOf(being, ev);
        const [, , s, k] = String(key ?? '').split(':');
        if (!key || s !== surface || k !== slug) continue;
        if (warm.busy(key)) return null;
        out.push([being, ev]);
      }
    }
    return out;
  }
  async function writeJournal(entry) {
    try {
      await (io.mkdir ?? fsMkdir)(movesDir, { recursive: true });
      await (io.writeFile ?? fsWriteFile)(join(movesDir, `${entry.id}.json`), `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
    } catch (e) { onLog(`folder-moves journal ${entry.id} not written: ${e?.message ?? e}`); }
  }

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
  async function resolve(surface, chatId, { chatName, seed, ownChat } = {}) {
      // A known chat with nothing to change is a READ: answered without the node-wide lock. So is one whose only
      // change is a folder rename held back (renameHeld).
      if (chatId) {
        try {
          const st = await loadState();
          const seen = ensureContact(st, surface, current(surface, chatId), ctxOf(surface, chatName, seed, chatId, ownChat));
          if (!seen.changed) {
            const at = await foundAt(st, surface, seen.jid, seen.slug);
            const leftovers = !!seen.entry?.leftovers_from && !heldAt(surface, seen.jid, seen.slug);
            if ((!at || heldAt(surface, seen.jid, at)) && !leftovers) { if (seen.refused) refusal(seen); return seen.slug ?? null; }
          }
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
        let ens = ensureContact(state, surface, chatId, ctxOf(surface, chatName, seed, chatId, ownChat));
        if (ens.needsFirstSeen) {
          const holder = ens.needsFirstSeen;
          const ms = await statsFirstSeen(surface, holder, getContact(state, surface, holder)?.entry?.pushedName);
          if (ms != null) { firstSeen.set(`${surface}\0${holder}`, ms); ens = ensureContact(state, surface, chatId, ctxOf(surface, chatName, seed, chatId, ownChat)); }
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
        // The registry's folder lacks the chat's transcript and another folder has it (renamed underneath, e.g. by sync):
        // that folder is the chat's, adopted through the rename below, so everything that follows a rename follows it.
        const byId = ens.isNew ? null : await foundAt(state, surface, ens.jid, ens.renamedFrom ?? ens.slug);
        if (byId && byId !== ens.renamedTo) ens = adopt(ens, surface, byId);
        // the old folder's leftovers, left behind when the found folder was adopted while the old one was held: merged now
        if (!ens.renamedTo && ens.entry?.leftovers_from) ens = { ...ens, renamedFrom: ens.entry.leftovers_from, renamedTo: ens.slug, leftovers: true };
        let { state: next, changed, slug } = ens;
        let journal = null;
        if (ens.renamedFrom && ens.renamedTo) {
          const newDir = slugDir(surface, ens.renamedTo);
          const id = folderMoveId(now(), surface, ens.jid);
          const ids = chatIdsOf(state, surface, ens.jid);
          // onto a folder whose transcript is another chat's: a name collision, not a move
          const refuse = ({ own, others }) => {
            const other = [own, ...others].find((x) => x && !ids.has(x) && (x === own || getContact(state, surface, x)));
            return other ? `"${ens.renamedTo}" holds another chat's transcript (${other})` : null;
          };
          const reason = byId || ens.leftovers ? 'found by chat id' : 'name changed';
          let failed = held(surface, ens) ? { code: 'HELD' } : null, files = null, memory = [], deferred = false;
          // a warm CLI holds the folder as its cwd: released (its exit awaited) first, its next turn spawns in the new folder and
          // resumes by id; never mid-turn — then the move is held like any busy folder
          const here = !failed && warm ? warmIn(state, surface, ids, ens.renamedFrom) : [];
          if (!here) failed = { code: 'EBUSY', message: 'a turn is running in the folder' };
          for (const [being, ev] of here ?? []) {
            try { await warm.evict(being, ev); } catch (e) { onLog(`warm session ${being} ${surface}/${ev.chatId} not released: ${e?.message ?? e}`); }
          }
          if (!failed) { try { files = await renameSlugDir(surface, ens.renamedFrom, ens.renamedTo, { io, stage: join(movesDir ?? FOLDER_MOVES_DIR, id, 'dropped'), refuse }); } catch (e) { failed = e; } }
          if (!failed) {
            renameHeld.delete(`${surface}\0${ens.jid}`);
            onLog(`re-slugged "${ens.renamedFrom}" → "${ens.renamedTo}" (${reason}${files.kind === 'merge' ? ', merged into the existing folder' : ''})`);
            // appendRenameLog hard-codes the real fs, so append via the io seam to
            // stay in-memory-testable (operator: renames logged in the conv folder).
            if (files.kind !== 'none') {
              try { await appendFile(Room.forChat(surface, ens.renamedTo).renamesLogPath, renameLogLine(ens.renamedFrom, ens.renamedTo, reason), 'utf8'); }
              catch (e) { onLog(`renames.log "${ens.renamedTo}": ${e?.message ?? e}`); }
            }
            if (ens.leftovers) { next = withLeftovers(next, surface, ens.jid, null); changed = true; }
          } else {
            // Found by chat id: the registry takes the found folder now, so every writer writes there; only the old folder's
            // leftovers wait (leftovers_from). Otherwise the entry and its forks stay on the old folder. Either way a sighting
            // after renameRetryMs retries.
            deferred = !!ens.leftovers || (!!byId && failed.code !== 'ECHAT' && failed.code !== 'HELD');
            if (failed.code !== 'HELD') {
              renameHeld.set(`${surface}\0${ens.jid}`, { to: ens.renamedTo, until: now() + renameRetryMs });
              onLog(`re-slug rename "${ens.renamedFrom}"→"${ens.renamedTo}" failed, ${deferred ? 'the found folder adopted, the old one\'s leftovers wait' : 'kept old folder'} (tried again in ${Math.round(renameRetryMs / 60_000)} min): ${failed.message ?? failed}`);
            }
            if (byId && deferred) { next = withLeftovers(next, surface, ens.jid, ens.renamedFrom); changed = true; }
            else if (!deferred) { slug = ens.renamedFrom; ({ next, changed } = keepFolder(state, ens, surface, chatId)); }
          }
          if (byId && slug === ens.renamedTo) adoptedFrom.set(`${surface}\0${ens.jid}`, { from: ens.renamedFrom, to: slug, until: now() + ADOPT_HOLD_MS });
          if (failed?.code !== 'HELD') sayMixed(surface, slug, ens.jid, ids);
          // Its config/rooms.yaml row (members, radio, heartbeats, …) and its beats' ledger and pause rows are keyed by the slug too.
          const [from, to] = [ens.renamedFrom, ens.renamedTo].map((s) => Room.forChat(surface, s).ns());
          let row = null, beats = null;
          if (slug === ens.renamedTo && !(failed && ens.leftovers)) {
            // Claude Code keys auto-memory by cwd: the memory of every thread that ran in the folder follows it.
            const threadIds = threadFolders(state).filter((t) => t.surface === surface && t.slug === ens.renamedFrom).map((t) => t.threadId);
            memory = await followMemory({ fromCwd: slugDir(surface, ens.renamedFrom), toCwd: newDir, threadIds, jsonlStoreRoot, claudeProjectsRoot, io, onLog });
            try { row = await renameRow(from, to); if (row) onLog(`rooms.yaml row "${from}" → "${to}"${row.before?.to ? ' (merged)' : ''}`); }
            catch (e) { onLog(`rooms.yaml row "${from}" not moved: ${e?.message ?? e}`); }
            try { beats = await rekeyBeats?.(from, to) ?? null; }
            catch (e) { onLog(`heartbeat rows "${from}" not moved: ${e?.message ?? e}`); }
          }
          if (!failed || failed.partial || (deferred && byId)) {
            const none = { kind: 'none', from: slugDir(surface, ens.renamedFrom), to: newDir, stage: null, moved: [], dropped: [], clashes: [] };
            journal = {
              id, at: new Date(now()).toISOString(), surface, chat_id: ens.jid,
              kind: byId ? 'adopt-by-id' : (files ?? failed.partial ?? none).kind === 'merge' ? 'merge' : 'rename',
              from: ens.renamedFrom, to: ens.renamedTo, ...(failed ? { error: failed.message ?? String(failed.code) } : {}),
              ...(deferred && byId ? { leftovers: 'deferred' } : ens.leftovers ? { leftovers: 'merged' } : {}),
              files: files ?? failed.partial ?? none,
              registry: entriesChanged(state, next, surface),
              rooms_row: row && typeof row === 'object' ? { from, to, ...row } : null,
              heartbeats: beats, memory,
            };
          }
        }

        if (journal && movesDir) await writeJournal(journal);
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
  async function transcriptPathOf(surface, chatId, loaded = null) {
    const state = loaded ?? await loadState();
    const slug = getContact(state, surface, current(surface, chatId))?.slug;
    return slug ? Room.forChat(surface, slug).transcriptPathFor(transcriptKeyOf(state, surface, chatId)) : null;
  }
  // …and the folder it files into, registered or not: a read too. A mouth's copy of a chat the ear is in asks this, and
  // registering that second id would make the ear's chat its alias (ensureContact's same-title merge).
  async function folderOf(surface, chatId, { chatName } = {}) {
    if (!chatId) return null;
    const ens = ensureContact(await loadState(), surface, current(surface, chatId), ctxOf(surface, chatName, undefined, chatId));
    const slug = ens.renamedTo && held(surface, ens) ? ens.renamedFrom : ens.slug;
    return slug ? slugDir(surface, slug) : null;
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

  return { resolve, transcriptTarget, transcriptPathOf, folderOf, accumTargets, moved: (surface, from, to) => movedTo.set(`${surface}\0${from}`, to) };
}
