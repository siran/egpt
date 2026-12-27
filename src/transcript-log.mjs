// transcript-log.mjs — build the bytes appended to a chat's transcript.md for
// ONE line (an inbound message or a being's reply).
//
// Limb-agnostic (C1.2 / I3): every surface + every being routes through this so a
// received message — or a reply, surfaced or withheld — always lands in
// conversations/<surface>/<slug>/transcript.md. The regression this guards
// against: the bot→Wren `forceTarget` route bypassed runDefaultBrainTurn's logger
// and Telegram went unlogged. The IO wrapper lives in egpt-spine.mjs (`_logChatLine`).
//
// Pure + Node-import-free (so it can't drag node builtins into a bundled limb).
//
// The READ side lives here too (mode:accum's window, at the bottom): the shape of a
// transcript line is defined in this module, so the one function that reads lines back
// out of transcript.md keys on THAT definition rather than on a copy of it.
import { renderFrontMatter, stripFrontMatter } from './transcript-meta.mjs';
import { formatDispatchLine, isDayBoundary, dayBoundary, hhmm, VIA_APP_MARK, isPostedEntry } from './dispatch-line.mjs';
import { AUDIO_HASH_LEN, VOICE_MARK, VOICE_FACTS, VOICE_ARRIVAL_MARK, VOICE_FAILED_MARK } from './incoming-media.mjs';

/**
 * Bytes to append for one transcript line. Prepends the YAML front matter when
 * the transcript is new (`existing` false). THROWS on an empty body so a
 * received message can never be silently dropped — a "logged nothing" is a bug,
 * not a no-op.
 *
 * The header carries the CHAT id, the static surface key this file belongs to — it is known
 * at first sight and never changes. It does NOT carry `thread_id`: this runs at ingestion,
 * before the turn, so no thread exists yet; conversations-state.stampThreadId fills that slot
 * when one is minted (operator 2026-07-26: chat id and thread id are two different static keys).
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
 * Format a being's reply line for the transcript. ONE LINE SHAPE FOR THE WHOLE FILE
 * (operator 2026-08-28, reading a live transcript: "the correct format is 'e' outside the
 * [], and better egpt instead of e") — a being's utterance reads like every other utterance
 * in the file, so this is THE inbound formatter (dispatch-line.formatDispatchLine), not a
 * second near-identical template beside it:
 *
 *   egpt@[SPOILER ALERT: chat de EyAy].wa (07:36) #202360: No, no te creería sin evidencia
 *
 * The file used to carry TWO shapes — `Sender@[chat].node (HH:MM) #id: body` for what was
 * received and `[@being (HH:MM)]: body` for what a being said — and they had already drifted
 * apart (the reply half carried no chat, no surface, no message id, and its clock/label were
 * maintained separately). Routing both through one formatter is what stops that happening
 * again; every field below is a pass-through to it.
 *
 * NO SIGIL, NO DISTINCTION (operator 2026-08-28: "an agent is just another participant in a
 * room"). The speaker is written BARE, exactly as a person's display name is, and `being` is
 * the agent's NAME — its `agents:` `name:`, else its map key, resolved by the ONE resolver
 * (boot.mjs labelOf) and handed in by the transcript service. Two things went with the sigil,
 * on purpose: the `r` quick reply, which needed a reader that could tell an agent line from a
 * human one, was evicted the same day; and the `.<node_name>` provenance qualifier, redundant
 * once the label is the name — names are unique across a shared account by construction, since
 * both nodes hear every message.
 *
 * HH:MM renders in `timeZone` — the node's config `default_time_zone` — through the formatter's
 * own `hhmm`, so the two halves of a transcript can no longer disagree about what time it is
 * even in principle. Unset/invalid → UTC (operator 2026-07-26).
 *
 * `msgId` — the posted message's id, making the line addressable for `/react` / `/reply` the way
 * an inbound line is (MESSAGES-FIRST-CLASS plan). Omitted when absent, which is every caller
 * today: the spine records the reply BEFORE it is delivered (record-first is durability), so at
 * write time no id exists yet. The slot is here so the id lands the moment a caller has one.
 *
 * `streaming` opens the RAW BYTE TRAIN of a turn (operator 2026-08-27: "whatever reply is
 * emitted by model (the bytes) gets written into the transcript"). Its body is EMPTY here —
 * the model's own bytes are appended after it as they arrive, so the block grows in place
 * (src/spine/transcript.mjs logStream) and the settled reply still lands as its own line
 * below it. The tag rides the SAME slot `(not surfaced) ` uses because it answers the same
 * question about the same line shape — a reader (human or model) must be able to tell the
 * train from the record, and every predicate keyed on this shape keeps working. Both tags now
 * open the BODY rather than following a `]:`, which is the same position relative to the
 * `: ` separator they always had.
 */
// THE NODE'S OWN VOICE in a record: command replies, heartbeat posts, /msg asks (recorded as being 'system').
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

// ── RECENT CONTEXT — reading the gap back out of transcript.md ────────────────
// (operator 2026-07-26, the skin-cells incident: an un-@mentioned message never reached
// E, so the next @mention was answered from twenty-minute-old context.)
//
// THE CONTROL IS `mode: accum` (src/auto-mode.mjs) — the ONE switch, no config key beside
// it. This module is control-agnostic: it only builds the window when the spine asks.
//
// send_to_egpt:'mode' means a being only runs a turn on messages it will ANSWER, so
// everything said between two of its turns is invisible to it. This reads that gap back
// out of the record — the transcript IS the accumulated buffer, so nothing else is
// stored anywhere.
//
// THE BOUNDARY IS THIS BEING'S OWN LAST REPLY LINE (operator 2026-07-26: "should the
// window include what E already has? no"). Its warm session already holds everything up
// to its last turn, so the gap starts exactly there — no overlap, and no time window,
// which is also why NO TIMESTAMP IS PARSED here: `(HH:MM)` renders in the node's
// configured zone and carries no date, so any clock comparison would be both
// zone-sensitive and ambiguous across midnight. The predicate is the SHAPE `replyLine`
// (above) writes — `<name>@[<chat>].<surface> (HH:MM)`, plus the two older shapes still on
// disk (see below) — matched at the head of a block:
//   - only THIS being's line is the boundary; another agent's reply is part of the gap
//     (E did not see it either),
//   - a WITHHELD reply counts: `(not surfaced) ` opens the BODY, past the head, so it matches — and
//     it SHOULD, because that turn ran and the being saw everything before it,
//   - a being that has never replied here has no boundary → the whole tail.
//
// SIZE IS THE ONLY BOUND. If the being has not spoken in a chat for days the gap can be
// enormous, so `maxChars` caps it, keeping the MOST RECENT blocks (the ones nearest the
// prompt) and reporting `truncated` so the caller can SAY the gap is partial instead of
// letting the model believe it has all of it. A CONSTANT, deliberately — the mode is the
// only switch this behaviour has, and it is not getting a config knob beside it.
export const RECENT_CONTEXT_MAX_CHARS = 8000;

// ── THE SHAPES A REPLY LINE CAN HAVE ON DISK ─────────────────────────────────
// The reader below understands ALL of them, and that is permanent, not a migration window: the
// operator's live transcripts are months of history and NOTHING already written is ever
// rewritten (this file is append-only by contract). So a file straddling the 2026-08-28
// changes reads correctly end to end — old blocks above, new blocks below.
//
//   NEW — no sigil, no node qualifier, the speaker is the agent's NAME (operator 2026-08-28):
//     <name>@[<chat>].<surface> (HH:MM)[ #<id>]: [(not surfaced) |(streaming) ]body
//   OLD — the same shape carrying the being's `@` sigil and `.<node>` provenance:
//     @<being>[.<node>]@[<chat>].<surface> (HH:MM)[ #<id>]: …
//   OLDER — the reply-only template both of those replaced:
//     [@<being>[.<node>] (HH:MM)]: [(not surfaced) |(streaming) ]body
//
// Sigil and qualifier are therefore both OPTIONAL here, and `[^\s\]@]+` stops the qualifier
// swallowing the `@[` that opens the chat while still matching the `]`-terminated older form.
const _TS = String.raw`\(\d{1,2}:\d{2}\)`;
const _NODE_Q = String.raw`(?:\.[^\s\]@]+)?`;                                   // the optional .<node_name>

const _escapeBeing = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// THIS being's reply line, in any of the shapes above — the accum boundary (below). Takes a
// LIST of the being's own labels because a straddling file carries more than one of them: new
// blocks say the NAME (`don`), old blocks say the map KEY (`egpt`), and on a node where the two
// differ neither alone finds the boundary. The caller passes both; the match is on either.
// …never the node's own voice: a `system@` line is no being's reply, whatever a being is called.
const _ownLabels = (being) => [being].flat().filter(Boolean).filter((b) => String(b).toLowerCase() !== SYSTEM_SPEAKER);
function beingReplyRe(beings) {
  const alt = beings.map((b) => _escapeBeing(String(b).toLowerCase())).join('|');
  return new RegExp(`^(?:@?(?:${alt})${_NODE_Q}@\\[[^\\]]*\\]\\.\\S+\\s${_TS}|\\[@(?:${alt})${_NODE_Q}\\s${_TS}\\]:)`, 'i');
}

/**
 * The conversation blocks recorded since `being`'s last reply — oldest first.
 *
 * AN ENTRY IS NOT ALWAYS ONE BLOCK (operator 2026-08-29, the "restart didn't clear the accum"
 * incident). transcriptAppend/replyLine end `\n\n`, so an entry whose body has no blank line
 * IS one blank-line-separated block — but a multi-paragraph body is written as SEVERAL, and
 * only the FIRST carries the `<name>@[<chat>].<surface> (HH:MM):` head. Walking backward, the
 * headerless paragraphs of the being's own last reply were therefore collected BEFORE the
 * boundary was reached, and the being was re-fed the tail of what it had just said, labelled
 * "what was said since your last turn", on every accum turn.
 *
 * So a HEADERLESS block belongs to the entry above it: it is held pending until an entry head
 * is reached (_ENTRY_HEAD — the SAME definition bodyForMessageId reads entries with, below),
 * and then included or dropped WITH that entry. A human's continuation paragraphs are equally
 * headerless and equally real context — only the run belonging to the BOUNDARY reply is
 * dropped, which is why the pending buffer is discarded exactly there and flushed everywhere
 * else. The cap applies to the whole entry, so a block never lands without its head.
 *
 * @param {string} text      transcript.md, front matter included
 * @param {{being?: string|string[], maxChars?: number, exclude?: string}} opts
 *        being — the being's label(s): its NAME (what new blocks carry) and its map KEY
 *        (what old blocks carry). Either matches; see beingReplyRe.
 *        exclude — the TRIGGERING line, which was already appended at ingestion: it is
 *        THE prompt, so it must never also appear as context.
 * @returns {{ blocks: string[], truncated: boolean }}
 */
export function contextSinceLastTurn(text, { being = null, maxChars = RECENT_CONTEXT_MAX_CHARS, exclude = null } = {}) {
  const blocks = stripFrontMatter(String(text ?? '')).split(/\n{2,}/).map((b) => b.trim()).filter((b) => b && !isPostedEntry(b));
  const own = _ownLabels(being);
  const mine = own.length ? beingReplyRe(own) : null;
  const skip = String(exclude ?? '').trim();
  const out = [];
  let used = 0, truncated = false;
  // ONE entry — its head plus the continuation blocks it owns, newest-first like the walk.
  // False = the cap is reached, so the caller stops (`out` stays whole-entry aligned).
  const take = (entry) => {
    const keep = entry.filter((b) => !(skip && b === skip));                    // the prompt itself
    const size = keep.reduce((n, b) => n + b.length, 0);
    if (used + size > maxChars) { truncated = true; return false; }             // cap: keep the most recent
    used += size;
    out.push(...keep);
    return true;
  };
  let pending = [];                                                             // headerless blocks awaiting their head
  let i = blocks.length - 1;
  for (; i >= 0; i--) {
    const b = blocks[i];
    // A DAY BOUNDARY IS ITS OWN BLOCK, never a continuation (operator 2026-09-01,
    // dispatch-line.dayBoundary). Treated as a head here for one reason: emitted with the
    // FIRST entry of a new day, it sits directly under the being's own last reply whenever
    // that reply closed the previous day — and as a headerless block it would be swept into
    // the `pending` run that the boundary reply DISCARDS, so the model would be handed the
    // new day's messages with nothing saying the day had changed. Nothing can accumulate
    // under it: the block below a boundary is always a real entry with its own head.
    if (!_ENTRY_HEAD.test(b) && !isDayBoundary(b)) { pending.push(b); continue; }  // a continuation of the entry below
    if (mine && mine.test(b)) { pending = []; break; }                          // the boundary — it and its own tail are already in the session
    if (!take([...pending, b])) break;
    pending = [];
  }
  if (i < 0 && pending.length) take(pending);                                   // continuations with no head in the file
  out.reverse();
  return { blocks: out, truncated };
}

// ── ONE ACCUM FROM SEVERAL TRANSCRIPTS (operator 2026-11-20) ───────────────────────────────────
// A chat and its SI+ side group are one conversation in two groups, each with its own transcript
// (conversations-state.accumChatsOf). joinTranscripts puts their lines in TIME ORDER, each line as it
// stands (its head names the group it was said in), and the text it returns is read like any one
// transcript: contextSinceLastTurn's boundary is the being's last reply in EITHER file.
// contextSinceLastTurn parses no clock, on purpose (one file needs none: the boundary is a line, not a
// time). Putting two files in order needs one, and this is the only place that reads it.
//
// A line carries HH:MM and no date (the operator-mandated shape) and a day marker only where the day
// changed under a running process, so the day of each line is worked back per file from what the file
// does say, and the clock for the rest:
//   - after a marker, the marker's day, a day more whenever the time falls back by more than
//     MIDNIGHT_SLACK (a restart can lose a marker); the lines before a file's first marker count back
//     from it, a day less whenever the time rises going backward;
//   - a file with no marker counts back from `at`, when its last line was written (its mtime; the clock
//     when the caller has none): that line is `at`'s day unless its time is after `at`'s.
// MIDNIGHT_SLACK is why a late delivery (a line stamped a minute before the one above it) or the
// repeated hour of a DST change is not a midnight. A gap of a day or more with no marker is the one
// thing this cannot see.
// Lines of one file keep their order; between files the earlier time goes first, and on the same
// minute the being's own reply does, so what the other file said in that minute is read after the
// boundary: told twice at worst, never lost. A day marker is written again wherever the day changes.
const MIDNIGHT_SLACK = 120;
const _CLOCK_END = /\((\d{1,2}):(\d{2})\)(?:\]:)?$/;
const _dayNumber = (y, m, d) => Date.UTC(y, m - 1, d) / 86_400_000;
const _dayOf = (ts, timeZone) => _dayNumber(...dayBoundary(ts, timeZone).match(/\d+/g).map(Number));
const _minuteOf = (ts, timeZone) => { const [h, m] = hhmm(ts, timeZone).split(':').map(Number); return h * 60 + m; };

// One transcript → its entries [{ blocks, minute, day }] in file order, the day markers dropped.
function _datedEntries(text, { at, timeZone }) {
  const segs = [{ day: null, entries: [] }];                          // split at the file's own day markers
  for (const b of stripFrontMatter(String(text ?? '')).split(/\n{2,}/).map((x) => x.trim()).filter(Boolean)) {
    if (isDayBoundary(b)) { segs.push({ day: _dayNumber(...b.match(/\d+/g).map(Number)), entries: [] }); continue; }
    const { entries } = segs.at(-1);
    const head = _ENTRY_HEAD.exec(b);
    const clock = head && _CLOCK_END.exec(head[0]);
    if (clock) entries.push({ blocks: [b], minute: Number(clock[1]) * 60 + Number(clock[2]) });
    else if (entries.length) entries.at(-1).blocks.push(b);           // a headerless block belongs to the entry above it
    else entries.push({ blocks: [b], minute: null });                 // …or, with none, takes the next one's time
  }
  for (const { entries } of segs) for (let i = entries.length - 1; i >= 0; i--) entries[i].minute ??= entries[i + 1]?.minute ?? 0;
  segs.forEach(({ day, entries }, k) => {
    if (k > 0) {                                                       // forward from the marker
      let d = day;
      entries.forEach((e, i) => { if (i && entries[i - 1].minute - e.minute > MIDNIGHT_SLACK) d++; e.day = d; });
    } else if (entries.length) {                                       // backward from the next marker, else from `at`
      let d = segs.length > 1 ? segs[1].day - 1 : _dayOf(at, timeZone) - (entries.at(-1).minute - _minuteOf(at, timeZone) > MIDNIGHT_SLACK ? 1 : 0);
      for (let i = entries.length - 1; i >= 0; i--) { if (i < entries.length - 1 && entries[i].minute - entries[i + 1].minute > MIDNIGHT_SLACK) d--; entries[i].day = d; }
    }
  });
  return segs.flatMap(({ entries }) => entries);
}

// An entry's identity in a record: the chat and message id its head names (`<who>@[<chat>].<surface> (HH:MM) #<id>`),
// else its text — a being's line, a stage direction and a voice outcome carry no id of their own.
const _CHAT_ID = new RegExp(String.raw`^(?:\[\s*)?@?[^@\n]+@\[([^\]]*)\]\.(\S+)\s+${_TS}\s+#([^\s:]+)`);
const _keyOf = (text) => { const m = _CHAT_ID.exec(text); return m ? `${m[1]}\0${m[2]}\0#${m[3]}` : text; };

/**
 * One transcript's entries as written, oldest first: { text, ts, key }. ts: when it was said (epoch ms; its day worked
 * out as joinTranscripts does, in timeZone); key: its chat + message id, else its text. Day markers are not entries.
 * @param {string} text  transcript.md, front matter included, or lines as they were handed to a turn
 * @param {{at?: number, timeZone?: string|null}} opts  at: when its last line was written (ms)
 */
export function datedEntries(text, { at = Date.now(), timeZone = null } = {}) {
  return _datedEntries(text, { at, timeZone }).map((e) => {
    const t = e.blocks.join('\n\n');
    return { text: t, ts: _epochOf(e.day, e.minute, timeZone), key: _keyOf(t) };
  });
}

/**
 * Several transcripts' lines as ONE text, in time order (see above), for contextSinceLastTurn.
 *
 * @param {Array<{text: string|null, at?: number}>} sources  each transcript's text (front matter included) and,
 *        when known, the ms it was last written. null/empty text is an empty transcript.
 * @param {{being?: string|string[], now?: number, timeZone?: string|null}} opts
 *        being — the being's labels, as contextSinceLastTurn takes them (its reply wins a tie);
 *        now — the ms a source with no `at` was last written; timeZone — the zone the HH:MM were rendered in.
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
 * What `text` holds that `given` (the text a live turn was prompted from) did not: the lines a line steered into that
 * turn brings along. The being's own lines, what `ownNode(name)` says this node posted (a line or edit ending `<name>`,
 * its own output coming back) and `exclude` (the steered line) are left out; capped like contextSinceLastTurn.
 *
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
 * The labelled prompt (ROADMAP §backburner: "this line is THE prompt; the following is
 * accumulated context"). The trigger comes FIRST under an unmistakable header — without
 * a hard boundary a model answers the context instead of the question, which is the same
 * failure from the other direction. An EMPTY gap renders nothing at all: the line is
 * returned unchanged, so a chat with nothing accumulated prompts exactly as it does with
 * the option off.
 */
export function promptWithRecentContext(line, { blocks = [], truncated = false } = {}) {
  const trigger = String(line ?? '');
  if (!blocks.length) return trigger;
  const note = truncated ? '\n[earlier messages omitted — this is only the most recent part of what you missed]' : '';
  return `THIS LINE IS THE PROMPT — answer THIS:\n${trigger}\n\n`
    + `THE FOLLOWING IS ACCUMULATED CONTEXT — what was said in this conversation since your last turn, oldest first. `
    + `It is BACKGROUND for the prompt above; do not answer it.${note}\n${blocks.join('\n\n')}`;
}

// ── THE QUOTED MESSAGE — one recorded entry, read back by its id ──────────────
// (operator 2026-07-26: someone replied to a message with `@e ubica esto en yotube` and E
// answered "No veo el contenido de #177210". Beeper carries a reply's quoted message ID ONLY —
// no inline quoted text/sender, src/bridges/beeper.mjs:1335 — so ` re #<id>` rode the dispatch
// line and the CONTENT was never resolved anywhere. E was handed a pointer and nothing else.)
//
// The content is already on the record: the quoted message is an entry in THIS file. The walk
// below is the one the voice-note reuse path has used since 2026-07-20 (beeper.mjs
// transcriptionForNoteId), GENERALISED — it was voice-specific for exactly one reason, a marker
// test on the matched entry, so that test moved out to the wrapper and one walk now serves both
// callers. Its home is here, beside contextSinceLastTurn, because this module defines the SHAPE
// of a transcript line (transcriptAppend/replyLine) and every function that reads a line back
// out must key on that definition rather than on a copy of it — and because the spine reads it
// too, which must not mean the spine importing a bridge's parser.
//
// An entry header is a dispatch line — "Sender@[chat].node (HH:MM)…" — whoever spoke, human or
// agent (operator 2026-08-28: no sigil, no distinction), optionally "[ "-wrapped for a
// stage-direction, and optionally carrying the older being sigil ("@egpt.kg@[chat].wa (HH:MM)…")
// still on disk — OR the older-still reply template ("[@being (HH:MM)]:"). A plain continuation
// line matches NONE of them, so it is kept as body and a multi-line message stays whole. The id
// is the tag directly AFTER the time, so a ` re #<id>` reply tag can never be mistaken for an
// entry's own id. Front matter is dropped with the shared stripFrontMatter so a `name:`/`---`
// line can't match. Since 2026-09-01 the reply reference no longer sits between them at all —
// it opens the BODY as `[re #<id>] ` (dispatch-line.formatDispatchLine) — but the id is still
// read as the tag directly after the time, so the OLD shape still on disk (` re #<rid>:`) reads
// exactly as it always did: this file is append-only and months of history keep both.
// The id is compared as a STRING extracted from the header, so no
// caller-supplied id is ever spliced into a regex. (`@?` is all the old sigil costs here:
// `[^@\n]+` still demands a real speaker name before the `@[`, so an @mention inside a body
// line stays a continuation.)
const _ENTRY_HEAD = new RegExp(String.raw`^(?:\[\s*)?@?[^@\n]+@\[[^\]]*\]\.\S+\s+${_TS}|^\[@\S+\s+${_TS}\]:`);
export const isEntryHead = (block) => _ENTRY_HEAD.test(block);   // a block that starts an entry (the app's search cuts chunks there)
const _ID_AFTER_TS = new RegExp(`${_TS}\\s+#([^\\s:]+)`);   // the message-id tag directly after the time
const _TS_RE = new RegExp(_TS);                            // the `(HH:MM)` alone — used to find a stage-direction's `: ` separator, which carries no `#<id>` after the time (edit-awareness below)
// The `[re #<id>] ` prefix formatDispatchLine puts at the FRONT OF THE BODY since 2026-09-01
// (the legibility move: the reference used to sit bare between the id and the `:`). It is a HEAD
// field wearing a body's clothes — it names what the message ANSWERS, not what it SAYS — so it
// comes back off here. That is what keeps this reader's contract byte-identical across the move:
// every caller that asks this module for "the recorded body" (promptWithQuotedMessage's quoted
// text, beeper.transcriptionForNoteId's `(voice transcription, Ns)` marker test) gets exactly the
// bytes it got when the reference lived before the colon. Anchored + `[^\]\s]+`, so an ordinary
// body that merely starts with a bracket is untouched.
const _REPLY_REF = /^\s*\[re #([^\]\s]+)\]\s*/;
// …and the via-app mark after it (same head-in-body-clothes): dispatch-line.VIA_APP_MARK.
const _unmarked = (body) => { const t = body.trimStart(); return t.startsWith(VIA_APP_MARK) ? t.slice(VIA_APP_MARK.length) : body; };
// A voice note's OUTCOME line (operator 2026-10-16): no id of its own, `[re #<note>]`, then the
// transcription or its failure. Read back as the note's body once its arrival line is found.
const _isVoiceOutcome = (body) => VOICE_MARK.test(body) || VOICE_FAILED_MARK.test(body);

/**
 * The recorded body of the entry whose OWN message id is `msgId`: the text after the header's
 * `: ` separator, plus every continuation line up to the next entry.
 *
 * NULL when no entry carries that id — a message older than any record, another node's, or one
 * never logged. The caller must then change nothing: never fabricate, never emit an empty block.
 *
 * @param {string} text   transcript.md, front matter included
 * @param {string|number|Array<string|number>} msgId  one id, or the ids one message has gone by (display id, then the numeric one older lines carry)
 */
export function bodyForMessageId(text, msgId) {
  const wants = new Set([msgId].flat().filter((x) => x != null).map(String));
  if (!text || !wants.size) return null;
  const lines = stripFrontMatter(String(text)).split('\n');
  // THE CURRENT TEXT, NOT THE FIRST RECORDING. A being's reply is delivered by EDITING a
  // "⏳ Thinking…" placeholder in place, and a co-account peer observing that reply records the
  // placeholder as the `#<id>:` entry and each settled text as a SEPARATE `edited #<id>`
  // stage-direction (dispatch-line.editAction, wrapped by formatDispatchLine). Returning the
  // entry body alone would hand back the stale placeholder (the live /send bug, 2026-10-04). So
  // we track BOTH in one pass and PREFER the latest edit: `entryBody` is the `#<id>:` entry's own
  // body (today's behaviour, byte-for-byte for a message that was never edited); `editBody` is the
  // NEW (`+`) side of the LAST `edited #<id>` block, which is the message's current text.
  let entryBody = null;
  let editBody = null;
  let voiceBody = null;   // the outcome line answering a voice note's arrival (`[re #<id>]`, no id of its own)
  // The body that starts on line i with `first`: …up to the next entry OR the next DAY BOUNDARY
  // (operator 2026-09-01). The walk collects every headerless line as body, and a boundary is
  // deliberately headerless — so without this the marker (and the blank line before it) would be
  // appended to the body of the last entry of the previous day, and every caller asking this
  // module for "the recorded body" would get it: promptWithQuotedMessage would quote it back to
  // the model, and beeper.transcriptionForNoteId would hand the 👂 echo a transcription with
  // `[ 2026-09-01 ]` stuck on the end. The marker terminates a body; it is never part of one.
  const bodyFrom = (i, first) => {
    const parts = [first];
    for (let j = i + 1; j < lines.length && !_ENTRY_HEAD.test(lines[j]) && !isDayBoundary(lines[j]); j++) parts.push(lines[j]);
    return parts.join('\n').trim() || null;
  };
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    if (!_ENTRY_HEAD.test(head)) continue;                            // only a real entry header
    const idm = head.match(_ID_AFTER_TS);
    if (idm && wants.has(idm[1]) && entryBody === null) {               // the entry whose OWN id is msgId
      const colon = head.indexOf(':', idm.index + idm[0].length);     // the separator after `#<id>` (or, on pre-2026-09-01 lines, after `#<id> re #<rid>`)
      if (colon >= 0) entryBody = bodyFrom(i, _unmarked(head.slice(colon + 1).replace(_REPLY_REF, '')));   // see _REPLY_REF: the reply reference is head, not body
      continue;
    }
    // An `edited #<id>` stage-direction for the SAME id. Its head body (after the `: ` separator,
    // which carries NO `#<id>` tag — hence _TS_RE, not _ID_AFTER_TS — with `_REPLY_REF` stripped)
    // is EXACTLY `edited #<id>`, and the new text is the `    + ` line that follows, with the
    // leading `    + ` removed and the trailing ` ]` (formatDispatchLine's stage-direction wrapper
    // close) removed. The constant `^edited #(\S+)$` match string-compares the captured id, so no
    // caller-supplied id is ever spliced into a regex. LAST edit wins (a message edited twice).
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
      if (lines[j].startsWith('    + ')) plus = lines[j];             // the one `+` line of this block
    }
    if (plus != null) {
      const v = plus.slice('    + '.length).replace(/\s*\]\s*$/, '').trim();
      if (v) editBody = v;
    }
  }
  // A voice note's arrival says "being transcribed" until its outcome is on the record; a backlog one's failure, until its late text is.
  if (voiceBody != null && (VOICE_ARRIVAL_MARK.test(entryBody ?? '') || VOICE_FAILED_MARK.test(entryBody ?? ''))) return voiceBody;
  return editBody ?? entryBody;
}

/**
 * The transcription a transcript records for the voice note whose audio hashes to `audioHash`: its
 * outcome line `(voice transcription, Ns, audio <hash8>) <text>` (+ continuation lines). An arrival
 * ("being transcribed…"), a failure, and a transcription written before the hash was recorded carry no
 * such marker, so none of them can match. Returns { text, durationSec } or null.
 * @param {string} text  a transcript.<node>.md, front matter included
 * @param {string} audioHash  the audio's sha256 hex (the first AUDIO_HASH_LEN are compared)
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

// ── THE ENTRIES, READ BACK (operator 2026-12-04: an app door shows its chat as the transcript records it) ──────
// Each entry's head read apart, by _ENTRY_HEAD's shape: { sender, id, replyTo, stage, tag, body, ts }. stage: a bracketed
// stage direction (body: its action, the closing bracket off); tag: 'streaming' | 'withheld' (a `(streaming) ` or
// `(not surfaced) ` body) or null; ts: epoch ms of its (HH:MM) on the day _datedEntries works out, in timeZone. A day
// marker is no entry, nor a block no head reads (the older `[@being (HH:MM)]:` reply template).
const _HEAD = new RegExp(String.raw`^(\[\s*)?(@?)([^@\n]+?)@\[[^\]]*\]\.\S+\s+${_TS}(?:\s+#([^\s:]+))?(?:\s+re\s+#\S+)?:[ \t]?`);
const _TAGS = [['(streaming) ', 'streaming'], ['(not surfaced) ', 'withheld']];
const _zoneFormats = new Map();
const _zoneOffsets = new Map();   // zone and quarter hour → its offset: asking Intl for every line of 350 chats is a second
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
 * A transcript's entries, oldest first (the last `last` of them).
 * @param {string} text  transcript.md, front matter included, or one entry as it was appended
 * @param {{at?: number, timeZone?: string|null, last?: number}} opts  at, timeZone: as joinTranscripts takes them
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
 * The voice notes a transcript records without a text: arrived and never settled, failed, or backlog.
 * @returns {Array<{id: string, sender: string, ts: number, saved: string|null}>}  saved: the file its line names in media/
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
 * Append the quoted message to the prompt, LABELLED as the REFERENT — "esto" is that message,
 * and answering it instead of the prompt is the failure from the other direction. The label
 * names the id rather than a position, because this block is appended LAST: with
 * `mode: accum` it lands under the accumulated context, and the id is what ties it back
 * to the ` re #<id>` on the triggering line wherever it sits.
 *
 * Nothing resolved → the line is returned UNCHANGED, so an unresolvable quote prompts exactly
 * as it does today. PROMPT ONLY: no caller writes this back to the transcript or the surface —
 * the quoted message is already further up the record.
 */
export function promptWithQuotedMessage(line, { id, body } = {}) {
  const trigger = String(line ?? '');
  const text = String(body ?? '').trim();
  if (!text) return trigger;
  return `${trigger}\n\nTHE MESSAGE THIS REPLIES TO — #${id}. The prompt is a reply to it: `
    + `this is WHAT the prompt refers to, not what to answer.\n${text}`;
}
