// transcript.mjs — the transcript service: every inbound message and every being reply, surfaced
// or withheld, is appended to conversations/<surface>/<slug>/transcript.md. Append-only: nothing
// in the file is rewritten or removed. Lines land in arrival order.
import { recordMemberStat, isoFromMs, LOBBY_SLUG } from '../conversations-state.mjs';
import { Room } from '../room-core.mjs';
import { transcriptAppend, replyLine, datedEntries, SYSTEM_SPEAKER } from '../transcript-log.mjs';
import { renderFrontMatter } from '../transcript-meta.mjs';
import { isLiveStreamFrame, liveFrameRecord, streamRecord, dayBoundary, formatDispatchLine, limbAction, postedAction } from '../dispatch-line.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';
import { appendFile as fsAppendFile, mkdir as fsMkdir, readFile as fsReadFile, stat as fsStat } from 'node:fs/promises';
import { existsSync as fsExistsSync, statSync as fsStatSync } from 'node:fs';

export function createTranscript({
  contacts,                              // the shared contact-resolver (createContacts) — chatId → slug + rename self-heal
  labelOf: labelOfBeing = (being) => String(being ?? ''),   // being → display name (boot's labelOf, the one the sender stamps with)
  timeZone = null,                       // default_time_zone, for HH:MM and day marks; null → UTC
  io = {},                               // { appendFile, mkdir, existsSync, readFile, stat, statSync }
  now = () => new Date(),
  onLog = () => {},
  // (surface) => the room that surface has joined, or null. A joined room's file takes the write.
  currentRoomOf = () => null,
  // (ev) => what the conversation this inbound would CREATE starts with ({ agents, … }; boot: the stranger rule), or null.
  seedOf = () => null,
  // Each record as it lands: { path, entry } (the entry without front matter or day mark); for a
  // being's stream { path, being, streaming }; for turn() { path, being, turn: { id, state, ahead } }.
  // Never awaited; a throw is logged.
  onRecord = () => {},
} = {}) {
  if (typeof contacts?.resolve !== 'function') {
    throw new Error('createTranscript: contacts (createContacts) is required');
  }
  // The node's own lines are recorded as 'system', which no agent is.
  const labelOf = (being) => (being === SYSTEM_SPEAKER ? SYSTEM_SPEAKER : labelOfBeing(being));
  const appendFile = io.appendFile ?? fsAppendFile;
  const mkdir = io.mkdir ?? fsMkdir;
  const existsSync = io.existsSync ?? fsExistsSync;
  const readFile = io.readFile ?? fsReadFile;
  const statFile = io.stat ?? fsStat;
  const statSync = io.statSync ?? fsStatSync;
  // A reply line renders through the same formatter as inbound lines. Chat name and surface are
  // ev's own, wherever the write is filed.
  const lineContext = (ev) => ({ chatName: ev.chatName, node: ev.node, surface: ev.surface });

  // The (surface, chatId) a write lands on: a joined room wins over ev's own. 'lobby' is the
  // console's home room, so it redirects nothing. `ev` is never mutated; stats and the file path
  // follow the redirect, the line's text and chat name do not. Synchronous, so each write takes
  // its file's chain in call order.
  // The (surface, chatId) a write lands on — synchronous, so each write takes its file's chain in call order.
  function whereOf(ev) {
    const joinedRoom = currentRoomOf(ev.surface);
    // 'room' is both the shell's own surface and how a caller addresses a room directly: an event
    // that already names a non-lobby room is final.
    const redirected = joinedRoom && joinedRoom !== LOBBY_SLUG && (ev.surface !== 'room' || ev.chatId === LOBBY_SLUG);
    return { redirected, surface: redirected ? 'room' : ev.surface, chatId: redirected ? joinedRoom : ev.chatId };
  }
  async function target(ev) {
    const { redirected, surface, chatId } = whereOf(ev);
    // contacts.transcriptTarget picks folder and file (an aliased side room has its own
    // transcript-<room>.md in the canonical folder); without it, resolve() + transcript.md.
    const seed = redirected ? null : seedOf(ev);
    if (contacts.transcriptTarget) {
      const t = await contacts.transcriptTarget(surface, chatId, { chatName: ev.chatName, seed });
      return t ? { surface, chatId, slug: t.slug, room: t.room, transcriptPath: t.path } : null;
    }
    const slug = await contacts.resolve(surface, chatId, { chatName: ev.chatName, seed });
    if (!slug) return null;
    const room = Room.forChat(surface, slug);
    return { surface, chatId, slug, room, transcriptPath: room.transcriptPath };
  }

  // appendFile is open-write-close and token deltas outrun it, so appends are serialized per file.
  // A task catches its own errors, so nothing accumulates on a chain.
  const inOrder = makeSerialByKey();
  const onFile = (ev, task) => {
    let w; try { w = whereOf(ev); } catch { w = ev; }   // the task's own target() reports a failing redirect
    return inOrder(`${w.surface}\0${w.chatId}`, task);
  };
  // Files whose last write left a stream block open (no trailing blank line): the next ordinary
  // entry closes it.
  const openBlocks = new Set();
  // Lines carry HH:MM only, so the day is written where it changes (in `timeZone`). lastDay holds
  // the marker per file; a process's first write to a file takes the day from its mtime.
  const lastDay = new Map();

  // A scoped being's room (agent/<name>) records every line a turn was handed and every reply.
  // `seen` holds the keys of the entries already there, so a line handed over twice lands once.
  // A rolled file shrinks, which resets the set.
  const roomSeen = new Map();   // path -> { seen: Set<key>, size }
  const ROOM_SEED_BYTES = 256 * 1024;
  async function roomState(fpath) {
    let size = 0; try { size = (await statFile(fpath)).size; } catch { /* no file yet */ }
    let st = roomSeen.get(fpath);
    if (st && size >= st.size) return st;
    st = { seen: new Set(), size };
    if (size) { try { for (const e of datedEntries(String(await readFile(fpath, 'utf8')).slice(-ROOM_SEED_BYTES))) st.seen.add(e.key); } catch { /* unreadable: start empty */ } }
    roomSeen.set(fpath, st);
    return st;
  }
  const record = (r) => { try { onRecord(r); } catch (e) { onLog(`onRecord ${r.path}: ${e?.message ?? e}`); } };

  // The day mark to prepend to an entry, or ''. Never on a file that does not exist: the front
  // matter must start at byte 0, or stripFrontMatter misses it.
  function dayMark(fpath, when) {
    const mark = dayBoundary(when, timeZone);
    let prev = lastDay.get(fpath);
    if (prev === undefined) { try { prev = dayBoundary(statSync(fpath).mtimeMs, timeZone); } catch { prev = null; } }
    lastDay.set(fpath, mark);
    return (prev && prev !== mark && existsSync(fpath)) ? `${mark}\n\n` : '';
  }

  // Close an open stream block first: readers split entries on blank lines.
  async function closeBlock(fpath) {
    if (!openBlocks.has(fpath)) return;
    openBlocks.delete(fpath);
    await appendFile(fpath, '\n\n', 'utf8');
  }

  // Stream bytes go into the transcript itself. `being` is written once, when the block opens;
  // null for a peer's frames, which carry the peer's own persona stamp (ev.senderName is the
  // shared account, not the being).
  async function appendStream(ev, inc, { being, after = null }) {
    try {
      const t = await target(ev);
      if (!t) return false;
      await mkdir(t.room.baseDir(), { recursive: true });
      const fpath = t.transcriptPath;
      let head = '';
      if (!openBlocks.has(fpath)) {
        // Front matter first, when the stream is the first thing this file receives.
        if (!existsSync(fpath)) head += renderFrontMatter({ name: ev.chatName ?? t.chatId ?? t.slug, surface: t.surface, slug: t.slug, chat_id: t.chatId });
        // The day mark goes above the block, once per entry.
        head += dayMark(fpath, now());
        if (being) head += replyLine({ being: labelOf(being), body: '', streaming: true, now: now(), timeZone, ...lineContext(ev) });
        openBlocks.add(fpath);
      }
      await appendFile(fpath, head + inc, 'utf8');
      if (being && after != null) record({ path: fpath, being: labelOf(being), streaming: after });
      return true;
    } catch (e) { onLog(`stream ${ev?.surface}/${ev?.chatId}: ${e?.message ?? e}`); return false; }
  }

  // A node's own event as a stage direction under `being`'s name. An empty body writes nothing.
  const stage = (ev, body, being, what) => onFile(ev, async () => { try {
    if (!body) return false;
    const t = await target(ev);
    if (!t) return false;
    await mkdir(t.room.baseDir(), { recursive: true });
    const fpath = t.transcriptPath;
    await closeBlock(fpath);
    const line = formatDispatchLine({ senderName: labelOf(being), ...lineContext(ev), timeZone, ts: now(), body, stageDirection: true });
    // Build the entry before dayMark: transcriptAppend throws on an empty body, and dayMark
    // advances the file's day. Same order at every write site below.
    const entry = transcriptAppend({
      existing: existsSync(fpath), body: line,
      name: ev.chatName, surface: t.surface, slug: t.slug, chatId: t.chatId,
    });
    await appendFile(fpath, dayMark(fpath, now()) + entry, 'utf8');
    record({ path: fpath, entry: line });
    return true;
  } catch (e) { onLog(`${what} ${ev?.surface}/${ev?.chatId}: ${e?.message ?? e}`); return false; } });

  return {
    /**
     * Log a turn's streamed output. Engines hand over the accumulated text, not deltas, so the
     * tail is derived here (streamRecord). Later text may replace earlier text: the retracted
     * part is logged on its own `    - ` line before the replacement.
     * Not awaited by the caller (a token delta must not wait on fs); the chain keeps order.
     * @param {object} ev      the InboundEvent this turn is answering
     * @param {string} before  the accumulated text already logged for this turn ('' at turn start)
     * @param {string} after   the accumulated text as it now stands
     */
    logStream(ev, before, after, { being = null } = {}) {
      if (!ev?.chatId) return Promise.resolve(false);
      const bytes = streamRecord(before, after);
      if (!bytes) return Promise.resolve(false);
      return onFile(ev, () => appendStream(ev, bytes, { being, after }));
    },

    // A being's turn on ev's chat, told to onRecord and never written. state: 'queued' | 'working' | 'done'.
    turn(ev, { being, id, state, ahead = 0 }) {
      if (!ev?.chatId) return Promise.resolve(false);
      return onFile(ev, async () => { try {
        const t = await target(ev);
        if (t) record({ path: t.transcriptPath, being: labelOf(being), turn: { id, state, ahead } });
        return !!t;
      } catch (e) { onLog(`turn ${ev?.surface}/${ev?.chatId}: ${e?.message ?? e}`); return false; } });
    },

    /**
     * One action a being's reply drove, as a stage direction. Call after execution, only for an
     * action that landed. No stats: it is not a member's message.
     * @param {object} ev      the InboundEvent the turn was answering
     * @param {object} action  one entry of createReplyActions' parsed `run`
     */
    async logAction(ev, action, { being = null } = {}) {
      if (!ev?.chatId) return false;
      return stage(ev, limbAction(action), being, 'limb'); // an unknown limb logs nothing
    },

    // The id a being's post has in ev's chat (dispatch-line.postedAction).
    async logPosted(ev, { being = null, id, text } = {}) {
      if (!ev?.chatId || !id) return false;
      return stage(ev, postedAction({ id, text }), being, 'posted');
    },

    /**
     * A scoped being's room transcript (scope = the pin's { surface, chatId }). One call per turn:
     * `lines` are the transcript blocks the turn was handed, `reply` the answer. An entry already
     * in the file is skipped, and is day-marked by when it was said. A chat that is the room
     * writes its own file.
     */
    logRoom(ev, scope, { lines = [], reply = null } = {}) {
      if (!['agent', 'room'].includes(scope?.surface) || !scope.chatId || (scope.surface === ev?.surface && scope.chatId === ev?.chatId)) return Promise.resolve(false);
      return inOrder(scope.surface + '\0' + scope.chatId, async () => { try {
        const room = Room.forChat(scope.surface, scope.chatId);
        const fpath = room.transcriptPath;
        await mkdir(room.baseDir(), { recursive: true });
        await closeBlock(fpath);
        const st = await roomState(fpath);
        const meta = { name: scope.chatId, surface: scope.surface, slug: scope.chatId, chatId: scope.chatId };
        for (const e of datedEntries(lines.join('\n\n'), { at: now().getTime(), timeZone })) {
          if (st.seen.has(e.key)) continue;
          st.seen.add(e.key);
          await appendFile(fpath, dayMark(fpath, e.ts) + transcriptAppend({ existing: existsSync(fpath), body: e.text, ...meta }), 'utf8');
        }
        if (reply) {
          const text = typeof reply === 'string' ? reply : reply.text;
          const being = (typeof reply === 'object' && reply.being) || null;
          const surfaced = typeof reply === 'object' ? reply.surfaced !== false : true;
          const line = replyLine({ being: labelOf(being), body: text, surfaced, now: now(), timeZone, ...lineContext(ev) });
          const head = existsSync(fpath) ? '' : renderFrontMatter({ name: meta.name, surface: meta.surface, slug: meta.slug, chat_id: meta.chatId });
          await appendFile(fpath, head + dayMark(fpath, now()) + line + '\n\n', 'utf8');
          for (const e of datedEntries(line)) st.seen.add(e.key);
        }
        try { st.size = (await statFile(fpath)).size; } catch { /* no stat: the next call re-seeds */ }
        return true;
      } catch (e) { onLog('room transcript ' + scope.surface + '/' + scope.chatId + ': ' + (e?.message ?? e)); return false; } });
    },

    /**
     * Append one line to the conversation's transcript.md:
     *   log(ev)         → the inbound line, plus member stats
     *   log(ev, reply)  → a being's reply line; each answering being appends its own
     * @param {object} ev  the InboundEvent
     * @param {string|{text:string,being?:string,surfaced?:boolean}} [reply]
     */
    async log(ev, reply) {
      if (!ev?.chatId) return false;
      return onFile(ev, async () => { try {
        // A streamed reply is one message edited in place, so a peer's arrives as many edit
        // frames. A frame is not an entry (no dispatch line, no stats): only what it added, and
        // on a `    - ` line what it retracted, joins the stream block. The settled text carries
        // no live marker and is logged normally.
        if (reply == null && ev.kind === 'edit' && isLiveStreamFrame(ev.body)) {
          const bytes = liveFrameRecord(ev.body);
          if (bytes) await appendStream(ev, bytes, { being: null });
          return false; // not an entry
        }
        const t = await target(ev);
        if (!t) return false;
        const { surface: targetSurface, chatId: targetChatId, slug, room } = t;
        await mkdir(room.baseDir(), { recursive: true });
        const fpath = t.transcriptPath;
        // An ordinary entry lands under the stream block, never inside it.
        await closeBlock(fpath);
        if (reply == null) {
          // Member stats are fire-and-forget: never delay the append.
          recordMemberStat(targetSurface, targetChatId, ev.senderId, isoFromMs(ev.ts), { io, senderName: ev.senderName, chatName: ev.chatName, ev })
            .catch((e) => onLog(`stats ${ev?.surface}/${ev?.chatId}: ${e?.message ?? e}`));
          // transcriptAppend adds front matter to a fresh file.
          const entry = transcriptAppend({
            existing: existsSync(fpath), body: ev.line ?? ev.body,
            name: ev.chatName, surface: targetSurface, slug, chatId: targetChatId,
          });
          // ev.ts, not now(): the day mark must use the same clock as the line's HH:MM (backlog replay).
          await appendFile(fpath, dayMark(fpath, ev.ts) + entry, 'utf8');
          record({ path: fpath, entry: String(ev.line ?? ev.body).trim() });
        } else {
          const text = typeof reply === 'string' ? reply : reply.text;
          const being = (typeof reply === 'object' && reply.being) || null;
          const surfaced = typeof reply === 'object' ? reply.surfaced !== false : true;
          // `msgId` makes the line addressable as `#<id>`; the spine records before delivering, so
          // it is usually absent.
          const msgId = (typeof reply === 'object' ? reply.msgId : null) ?? null;
          const line = replyLine({ being: labelOf(being), body: text, surfaced, msgId, now: now(), timeZone, ...lineContext(ev) });
          await appendFile(fpath, dayMark(fpath, now()) + line + '\n\n', 'utf8');
          record({ path: fpath, entry: line });
        }
        return true;
      } catch (e) { onLog(`transcript ${ev?.surface}/${ev?.chatId}: ${e?.message ?? e}`); return false; } });
    },
  };
}
