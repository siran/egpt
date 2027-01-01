// The shape of a transcript line: what is appended to a chat's transcript.md, and the readers that parse it back.
// Every surface and being writes through here (the IO wrapper is spine/transcript.mjs). No node builtins, so it
// can be bundled into a limb.
import { renderFrontMatter, stripFrontMatter } from './transcript-meta.mjs';
import { formatDispatchLine, isDayBoundary, dayBoundary, hhmm, VIA_APP_MARK, isPostedEntry } from './dispatch-line.mjs';
import { AUDIO_HASH_LEN, VOICE_MARK, VOICE_FACTS, VOICE_ARRIVAL_MARK, VOICE_FAILED_MARK } from './incoming-media.mjs';

/**
 * The bytes to append for one line, with front matter when the file is new. Throws on an empty body, so a message
 * is never dropped silently. No thread_id: none exists at ingestion (conversations-state.stampThreadId adds it).
 */
export function transcriptAppend({ existing = false, body, name, surface, slug, chatId, persona } = {}) {
  const text = String(body ?? '').trim();
  if (!text) throw new Error('transcriptAppend: empty body — a received message must not be silently dropped');
  const header = existing
    ? ''
    : renderFrontMatter({ name: name ?? chatId ?? slug, surface, slug, chat_id: chatId, persona });
  return header + text + '\n\n';
}

/**
 * A being's reply line, in the same shape as an inbound one. `being` is the agent's name; HH:MM is in `timeZone`
 * (unset: UTC). `streaming` opens an empty-bodied line that the model's bytes are appended to; the settled reply
 * still gets its own line below. `surfaced: false` marks a withheld reply.
 */
// The speaker of the node's own lines: command replies, heartbeat posts, /msg asks.
export const SYSTEM_SPEAKER = 'system';

export function replyLine({ being, body, surfaced = true, streaming = false, now = new Date(), timeZone = null, chatName = null, node = null, surface = null, msgId = null } = {}) {
  const tag = streaming ? '(streaming) ' : (surfaced ? '' : '(not surfaced) ');
  return formatDispatchLine({
    senderName: being,
    chatName, node, surface, msgId, timeZone,
    ts: now,
    body: `${tag}${String(body ?? '').trim()}`,
  });
}

// mode:accum context: what was said since the being's own last reply line, which its session does not hold.
// No clock is compared (HH:MM has no date). Another agent's reply is part of the gap, a withheld reply of this
// being is still a boundary, and a being that never replied gets the whole tail. The cap keeps the newest entries.
export const RECENT_CONTEXT_MAX_CHARS = 8000;
export const RETHREAD_NOTE = 'rethreaded — fresh session from here';   // an own line no later turn reads past
const READ_MARKS = 40;

// Reply lines on disk have three shapes, all permanent because transcripts are never rewritten:
//   <name>@[<chat>].<surface> (HH:MM)[ #<id>]: [(not surfaced) |(streaming) ]body
//   @<being>[.<node>]@[<chat>].<surface> (HH:MM)[ #<id>]: …
//   [@<being>[.<node>] (HH:MM)]: …
const _TS = String.raw`\(\d{1,2}:\d{2}\)`;
const _NODE_Q = String.raw`(?:\.[^\s\]@]+)?`;

const _escapeBeing = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Takes all the being's labels (new lines carry its name, old ones its map key). Never matches `system`.
const _ownLabels = (being) => [being].flat().filter(Boolean).filter((b) => String(b).toLowerCase() !== SYSTEM_SPEAKER);
function beingReplyRe(beings) {
  const alt = beings.map((b) => _escapeBeing(String(b).toLowerCase())).join('|');
  return new RegExp(`^(?:@?(?:${alt})${_NODE_Q}@\\[[^\\]]*\\]\\.\\S+\\s${_TS}|\\[@(?:${alt})${_NODE_Q}\\s${_TS}\\]:)`, 'i');
}

/**
 * The entries recorded since `being`'s last reply, oldest first. A multi-paragraph entry is several blocks and
 * only the first has a head, so continuation blocks are kept or dropped with their entry.
 *
 * @param {string} text  transcript.md, front matter included
 * @param {{being?: string|string[], maxChars?: number, exclude?: string|string[], reads?: string[][]}} opts
 *        being: its name and map key. exclude: lines that are a prompt, already appended, so never also context.
 *        reads: readMarks of what this being's last turns were given, newest first (one per chat); the first one
 *        found in this text counts. With it, what was written while that turn ran (above its reply) comes too, and
 *        nothing it was given comes again.
 * @returns {{ blocks: string[], truncated: boolean }}
 */
export function contextSinceLastTurn(text, { being = null, maxChars = RECENT_CONTEXT_MAX_CHARS, exclude = null, reads = [] } = {}) {
  const blocks = _blocks(text);
  const own = _ownLabels(being);
  const mine = own.length ? beingReplyRe(own) : null;
  const skip = _heads(exclude);
  const marks = [];                                                             // by block, worked out once
  const markAt = (i) => (marks[i] ??= _markOf(blocks[i]));
  // The newest read that is of this text: another chat's is of another one.
  const read = reads.find((r) => { for (let i = blocks.length - 1; i >= 0; i--) if (markAt(i) === r.at(-1)) return true; return false; });
  const had = new Map();
  for (const m of read ?? []) had.set(m, (had.get(m) ?? 0) + 1);
  // The oldest entry of what was read that is still here; none: the reply is the boundary, as with no `read`.
  let floor = Infinity;
  const left = new Map(had);
  for (let i = blocks.length - 1; i >= 0 && left.size; i--) {
    const m = markAt(i);
    if (!left.has(m)) continue;
    floor = i;
    if (left.get(m) > 1) left.set(m, left.get(m) - 1); else left.delete(m);
  }
  const out = [];
  let used = 0, truncated = false;
  // One whole entry; false when it would pass the cap.
  const take = (entry) => {
    const keep = skip.has(entry.at(-1)) ? [] : entry;   // head last
    const size = keep.reduce((n, b) => n + b.length, 0);
    if (used + size > maxChars) { truncated = true; return false; }
    used += size;
    out.push(...keep);
    return true;
  };
  let pending = [];                                                             // headerless blocks awaiting their head
  let i = blocks.length - 1;
  for (; i >= 0 && !(floor < Infinity && i < floor); i--) {
    const b = blocks[i];
    // A day boundary counts as a head: as a headerless block, the boundary reply would discard it with its own tail.
    if (!_ENTRY_HEAD.test(b) && !isDayBoundary(b)) { pending.push(b); continue; }
    if (mine && mine.test(b)) {                                                 // its own tail is already in the session
      pending = [];
      if (floor === Infinity || i <= floor || b.includes(RETHREAD_NOTE)) break;
      continue;                                                                 // lines above it may be unread
    }
    if (floor < Infinity) {
      const m = markAt(i);
      if (had.get(m) > 0) { had.set(m, had.get(m) - 1); pending = []; continue; }
      // A day mark only over a line that is taken.
      if (isDayBoundary(b) && (!out.length || isDayBoundary(out.at(-1)))) continue;
    }
    if (!take([...pending, b])) break;
    pending = [];
  }
  if (i < 0 && pending.length) take(pending);
  out.reverse();
  return { blocks: out, truncated };
}

const _blocks = (text) => stripFrontMatter(String(text ?? '')).split(/\n{2,}/).map((b) => b.trim()).filter((b) => b && !isPostedEntry(b));
const _heads = (lines) => new Set([lines].flat().map((l) => String(l ?? '').trim().split(/\n{2,}/)[0].trim()).filter(Boolean));
// A short mark for an entry's head (FNV-1a), so what a turn read is kept without its words.
function _markOf(block) {
  let h = 0x811c9dc5;
  for (let i = 0; i < block.length; i++) h = Math.imul(h ^ block.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(36)}.${block.length}`;
}
/** Marks of the last entries of what a turn was given (`read`); `skip`: lines still to be a prompt of their own. */
export function readMarks(text, { skip = [] } = {}) {
  const not = _heads(skip);
  return _blocks(text).filter((b) => _ENTRY_HEAD.test(b) && !not.has(b)).slice(-READ_MARKS).map(_markOf);
}

// A chat and its side group have a transcript each (conversations-state.accumChatsOf); joinTranscripts merges
// them in time order. A line has HH:MM and no date, so each line's day is worked back per file:
//   - after a day marker, the marker's day, one more when the time falls back by over MIDNIGHT_SLACK;
//     lines before the first marker count back from it;
//   - with no marker, back from `at`, when the file was last written.
// The slack keeps a late delivery or a DST hour from counting as midnight. A gap of a day or more with no marker
// cannot be seen. On the same minute the being's own reply goes first, so the other file's lines are told twice
// at worst, never lost.
const MIDNIGHT_SLACK = 120;
const _CLOCK_END = /\((\d{1,2}):(\d{2})\)(?:\]:)?$/;
const _dayNumber = (y, m, d) => Date.UTC(y, m - 1, d) / 86_400_000;
const _dayOf = (ts, timeZone) => _dayNumber(...dayBoundary(ts, timeZone).match(/\d+/g).map(Number));
const _minuteOf = (ts, timeZone) => { const [h, m] = hhmm(ts, timeZone).split(':').map(Number); return h * 60 + m; };

// One transcript → [{ blocks, minute, day }] in file order, day markers dropped.
function _datedEntries(text, { at, timeZone }) {
  const segs = [{ day: null, entries: [] }];
  for (const b of stripFrontMatter(String(text ?? '')).split(/\n{2,}/).map((x) => x.trim()).filter(Boolean)) {
    if (isDayBoundary(b)) { segs.push({ day: _dayNumber(...b.match(/\d+/g).map(Number)), entries: [] }); continue; }
    const { entries } = segs.at(-1);
    const head = _ENTRY_HEAD.exec(b);
    const clock = head && _CLOCK_END.exec(head[0]);
    if (clock) entries.push({ blocks: [b], minute: Number(clock[1]) * 60 + Number(clock[2]) });
    else if (entries.length) entries.at(-1).blocks.push(b);
    else entries.push({ blocks: [b], minute: null });                 // …or, with none, takes the next one's time
  }
  for (const { entries } of segs) for (let i = entries.length - 1; i >= 0; i--) entries[i].minute ??= entries[i + 1]?.minute ?? 0;
  segs.forEach(({ day, entries }, k) => {
    if (k > 0) {
      let d = day;
      entries.forEach((e, i) => { if (i && entries[i - 1].minute - e.minute > MIDNIGHT_SLACK) d++; e.day = d; });
    } else if (entries.length) {
      let d = segs.length > 1 ? segs[1].day - 1 : _dayOf(at, timeZone) - (entries.at(-1).minute - _minuteOf(at, timeZone) > MIDNIGHT_SLACK ? 1 : 0);
      for (let i = entries.length - 1; i >= 0; i--) { if (i < entries.length - 1 && entries[i].minute - entries[i + 1].minute > MIDNIGHT_SLACK) d--; entries[i].day = d; }
    }
  });
  return segs.flatMap(({ entries }) => entries);
}

// An entry's identity: its chat and message id, else its text (beings' lines and stage directions have no id).
const _CHAT_ID = new RegExp(String.raw`^(?:\[\s*)?@?[^@\n]+@\[([^\]]*)\]\.(\S+)\s+${_TS}\s+#([^\s:]+)`);
const _keyOf = (text) => { const m = _CHAT_ID.exec(text); return m ? `${m[1]}\0${m[2]}\0#${m[3]}` : text; };

/**
 * One transcript's entries, oldest first: { text, ts (epoch ms), key }.
 * @param {string} text  transcript.md, or lines as they were handed to a turn
 * @param {{at?: number, timeZone?: string|null}} opts  at: when its last line was written (ms)
 */
export function datedEntries(text, { at = Date.now(), timeZone = null } = {}) {
  return _datedEntries(text, { at, timeZone }).map((e) => {
    const t = e.blocks.join('\n\n');
    return { text: t, ts: _epochOf(e.day, e.minute, timeZone), key: _keyOf(t) };
  });
}

/**
 * Several transcripts as one text in time order, readable by contextSinceLastTurn.
 *
 * @param {Array<{text: string|null, at?: number}>} sources  at: ms last written (default `now`)
 * @param {{being?: string|string[], now?: number, timeZone?: string|null}} opts  timeZone: of the HH:MM
 * @returns {string}
 */
export function joinTranscripts(sources, { being = null, now = Date.now(), timeZone = null } = {}) {
  const own = _ownLabels(being);
  const mine = own.length ? beingReplyRe(own) : null;
  const lists = sources.map((s) => _datedEntries(s?.text, { at: s?.at ?? now, timeZone }));
  const at = (e) => e.day * 1440 + e.minute;
  const next = lists.map(() => 0);
  const out = [];
  let day = null;
  for (;;) {
    let pick = -1;
    for (let i = 0; i < lists.length; i++) {
      const e = lists[i][next[i]];
      if (!e) continue;
      const p = pick < 0 ? null : lists[pick][next[pick]];
      if (!p || at(e) < at(p) || (at(e) === at(p) && !!mine && mine.test(e.blocks[0]) && !mine.test(p.blocks[0]))) pick = i;
    }
    if (pick < 0) break;
    const e = lists[pick][next[pick]++];
    if (day != null && e.day !== day) out.push(dayBoundary(e.day * 86_400_000, null));
    day = e.day;
    out.push(...e.blocks);
  }
  return out.join('\n\n');
}

const _FRAME_END = /<([^<>\s]+)>(?:\s*\])?\s*$/;

/**
 * What `text` holds that `given` (a running turn's prompt) did not, for a line steered into that turn. Leaves out
 * the being's own lines, this node's posts (`ownNode(name)`) and `exclude`; capped like contextSinceLastTurn.
 * @returns {{ blocks: string[], truncated: boolean }}
 */
export function contextNotGiven(text, given, { being = null, maxChars = RECENT_CONTEXT_MAX_CHARS, exclude = null, ownNode = () => false } = {}) {
  const own = _ownLabels(being);
  const mine = own.length ? beingReplyRe(own) : null;
  const had = new Set(datedEntries(given).map((e) => e.key));
  if (exclude) had.add(_keyOf(String(exclude).trim()));
  const posted = (t) => { const f = _FRAME_END.exec(t); return !!f && ownNode(f[1]); };
  const fresh = datedEntries(text).filter((e) => !had.has(e.key) && !mine?.test(e.text) && !posted(e.text) && !isPostedEntry(e.text));
  let used = 0, from = fresh.length;
  while (from > 0 && used + fresh[from - 1].text.length <= maxChars) used += fresh[--from].text.length;
  return { blocks: fresh.slice(from).map((e) => e.text), truncated: from > 0 };
}

/**
 * The prompt with the accumulated context under it, labelled so the model answers the line and not the context.
 * No context: the line unchanged.
 */
export function promptWithRecentContext(line, { blocks = [], truncated = false } = {}) {
  const trigger = String(line ?? '');
  if (!blocks.length) return trigger;
  const note = truncated ? '\n[earlier messages omitted — this is only the most recent part of what you missed]' : '';
  return `THIS LINE IS THE PROMPT — answer THIS:\n${trigger}\n\n`
    + `THE FOLLOWING IS ACCUMULATED CONTEXT — what was said in this conversation since your last turn, oldest first. `
    + `It is BACKGROUND for the prompt above; do not answer it.${note}\n${blocks.join('\n\n')}`;
}

// An entry head: `Sender@[chat].node (HH:MM)`, optionally "[ "-wrapped (stage direction) or with an old `@`
// sigil, or the old `[@being (HH:MM)]:`. Anything else is a continuation line. An entry's own id is the tag right
// after the time, so ` re #<id>` is never taken for it. Ids are compared as strings, never spliced into a regex.
const _ENTRY_HEAD = new RegExp(String.raw`^(?:\[\s*)?@?[^@\n]+@\[[^\]]*\]\.\S+\s+${_TS}|^\[@\S+\s+${_TS}\]:`);
export const isEntryHead = (block) => _ENTRY_HEAD.test(block);   // a block that starts an entry
const _ID_AFTER_TS = new RegExp(`${_TS}\\s+#([^\\s:]+)`);   // the message id, right after the time
const _TS_RE = new RegExp(_TS);                            // (HH:MM) alone: stage directions have no #<id>
// `[re #<id>] ` opens the body but says what the message answers, so readers strip it.
const _REPLY_REF = /^\s*\[re #([^\]\s]+)\]\s*/;
// …and the via-app mark after it.
const _unmarked = (body) => { const t = body.trimStart(); return t.startsWith(VIA_APP_MARK) ? t.slice(VIA_APP_MARK.length) : body; };
// A voice note's outcome line has no id, only `[re #<note>]`.
const _isVoiceOutcome = (body) => VOICE_MARK.test(body) || VOICE_FAILED_MARK.test(body);

/**
 * The recorded body of the message `msgId`, continuation lines included; null when no entry has that id (the
 * caller then changes nothing).
 *
 * @param {string} text  transcript.md
 * @param {string|number|Array<string|number>} msgId  one id, or all the ids one message has gone by
 */
export function bodyForMessageId(text, msgId) {
  const wants = new Set([msgId].flat().filter((x) => x != null).map(String));
  if (!text || !wants.size) return null;
  const lines = stripFrontMatter(String(text)).split('\n');
  // The current text wins over the first: replies are delivered by editing a placeholder, and a peer records each
  // edit as an `edited #<id>` stage direction, the new text on its `    + ` line. The last edit counts.
  let entryBody = null;
  let editBody = null;
  let voiceBody = null;   // the outcome line of a voice note
  // A body ends at the next entry or day boundary.
  const bodyFrom = (i, first) => {
    const parts = [first];
    for (let j = i + 1; j < lines.length && !_ENTRY_HEAD.test(lines[j]) && !isDayBoundary(lines[j]); j++) parts.push(lines[j]);
    return parts.join('\n').trim() || null;
  };
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    if (!_ENTRY_HEAD.test(head)) continue;
    const idm = head.match(_ID_AFTER_TS);
    if (idm && wants.has(idm[1]) && entryBody === null) {
      const colon = head.indexOf(':', idm.index + idm[0].length);     // the separator after `#<id>` (old lines: after `#<id> re #<rid>`)
      if (colon >= 0) entryBody = bodyFrom(i, _unmarked(head.slice(colon + 1).replace(_REPLY_REF, '')));
      continue;
    }
    // An `edited #<id>` stage direction: its head carries no id of its own.
    const tsm = _TS_RE.exec(head);
    const sep = tsm ? head.indexOf(':', tsm.index + tsm[0].length) : -1;
    if (sep < 0) continue;
    const ref = idm ? null : _REPLY_REF.exec(head.slice(sep + 1));
    if (ref && wants.has(ref[1])) {
      const body = head.slice(sep + 1 + ref[0].length);
      if (_isVoiceOutcome(body)) { voiceBody = bodyFrom(i, body); continue; }
    }
    const em = /^edited #(\S+)$/.exec(head.slice(sep + 1).replace(_REPLY_REF, '').trim());
    if (!em || !wants.has(em[1])) continue;
    let plus = null;
    for (let j = i + 1; j < lines.length && !_ENTRY_HEAD.test(lines[j]) && !isDayBoundary(lines[j]); j++) {
      if (lines[j].startsWith('    + ')) plus = lines[j];
    }
    if (plus != null) {
      const v = plus.slice('    + '.length).replace(/\s*\]\s*$/, '').trim();
      if (v) editBody = v;
    }
  }
  // A voice note's arrival reads as its outcome once that is recorded.
  if (voiceBody != null && (VOICE_ARRIVAL_MARK.test(entryBody ?? '') || VOICE_FAILED_MARK.test(entryBody ?? ''))) return voiceBody;
  return editBody ?? entryBody;
}

/**
 * The transcription recorded for the voice note with this audio hash, from its outcome line
 * `(voice transcription, Ns, audio <hash8>) <text>`: { text, durationSec }, or null.
 * @param {string} text  a transcript, front matter included
 * @param {string} audioHash  sha256 hex (the first AUDIO_HASH_LEN count)
 */
export function voiceTranscriptionForAudio(text, audioHash) {
  const want = String(audioHash ?? '').slice(0, AUDIO_HASH_LEN).toLowerCase();
  if (!text || want.length !== AUDIO_HASH_LEN) return null;
  const lines = stripFrontMatter(String(text)).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!_ENTRY_HEAD.test(lines[i])) continue;
    const tsm = _TS_RE.exec(lines[i]);
    const sep = tsm ? lines[i].indexOf(':', tsm.index + tsm[0].length) : -1;
    if (sep < 0) continue;
    const first = _unmarked(lines[i].slice(sep + 1).replace(_REPLY_REF, '')).trimStart();
    const m = VOICE_FACTS.exec(first);
    if (!m || m[2] !== want) continue;
    const parts = [first.slice(m[0].length)];
    for (let j = i + 1; j < lines.length && !_ENTRY_HEAD.test(lines[j]) && !isDayBoundary(lines[j]); j++) parts.push(lines[j]);
    const body = parts.join('\n').trim();
    if (body) return { text: body, durationSec: m[1] ? Number(m[1]) : null };
  }
  return null;
}

// Entries with their heads parsed, for the app. `tag` is 'streaming', 'withheld' or null. Day markers and the
// old `[@being (HH:MM)]:` template are not entries.
const _HEAD = new RegExp(String.raw`^(\[\s*)?(@?)([^@\n]+?)@\[[^\]]*\]\.\S+\s+${_TS}(?:\s+#([^\s:]+))?(?:\s+re\s+#\S+)?:[ \t]?`);
const _TAGS = [['(streaming) ', 'streaming'], ['(not surfaced) ', 'withheld']];
const _zoneFormats = new Map();
const _zoneOffsets = new Map();   // per zone and quarter hour: asking Intl for every line of 350 chats takes a second
function _zoneOffset(t, timeZone) {
  if (!timeZone) return 0;
  const key = `${timeZone} ${Math.floor(t / 900_000)}`, had = _zoneOffsets.get(key);
  if (had !== undefined) return had;
  try {
    if (!_zoneFormats.has(timeZone)) _zoneFormats.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }));
    const p = Object.fromEntries(_zoneFormats.get(timeZone).formatToParts(t).map((x) => [x.type, x.value]));
    const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(t / 60_000) * 60_000;
    if (_zoneOffsets.size > 50_000) _zoneOffsets.clear();
    _zoneOffsets.set(key, offset);
    return offset;
  } catch { return 0; }
}
const _epochOf = (day, minute, timeZone) => { const wall = day * 86_400_000 + minute * 60_000; return wall - _zoneOffset(wall - _zoneOffset(wall, timeZone), timeZone); };

/**
 * A transcript's entries { sender, id, replyTo, stage, tag, body, ts }, oldest first, the last `last` of them.
 * @param {{at?: number, timeZone?: string|null, last?: number}} opts  at, timeZone: as in joinTranscripts
 */
export function transcriptEntries(text, { at = Date.now(), timeZone = null, last = Infinity } = {}) {
  const out = [];
  for (const e of _datedEntries(text, { at, timeZone }).slice(-last)) {
    const raw = e.blocks.join('\n\n');
    const h = _HEAD.exec(raw);
    if (!h) continue;
    const stage = !!h[1];
    let body = raw.slice(h[0].length);
    if (stage) body = body.replace(/\s*\]\s*$/, '');
    const ref = _REPLY_REF.exec(body);
    if (ref) body = body.slice(ref[0].length);
    body = _unmarked(body);
    const tag = _TAGS.find(([t]) => body.startsWith(t));
    out.push({
      sender: h[2] ? h[3].replace(/\.[^.\s]+$/, '') : h[3].trim(), id: h[4] ?? null, replyTo: ref?.[1] ?? null, stage,
      tag: tag?.[1] ?? null, body: tag ? body.slice(tag[0].length) : body, ts: _epochOf(e.day, e.minute, timeZone),
    });
  }
  return out;
}

/**
 * The voice notes recorded without a text: never settled, failed or backlog.
 * @returns {Array<{id: string, sender: string, ts: number, saved: string|null}>}  saved: the file in media/
 */
export function untranscribedNotes(text, opts) {
  const open = new Map();
  for (const e of transcriptEntries(text, opts)) {
    const first = e.body.split('\n')[0];
    if (e.id && (VOICE_ARRIVAL_MARK.test(first) || VOICE_FAILED_MARK.test(first))) {
      open.set(e.id, { id: e.id, sender: e.sender, ts: e.ts, saved: /\[saved: media\/([^\]/\\]+)\]/.exec(e.body)?.[1] ?? null });
    } else if (!e.id && e.replyTo && VOICE_MARK.test(first)) open.delete(e.replyTo);
  }
  return [...open.values()];
}

/**
 * The prompt with the quoted message after it, labelled by id as what the prompt refers to. No body: the line
 * unchanged. Prompt only: never written back to the transcript.
 */
export function promptWithQuotedMessage(line, { id, body } = {}) {
  const trigger = String(line ?? '');
  const text = String(body ?? '').trim();
  if (!text) return trigger;
  return `${trigger}\n\nTHE MESSAGE THIS REPLIES TO — #${id}. The prompt is a reply to it: `
    + `this is WHAT the prompt refers to, not what to answer.\n${text}`;
}
