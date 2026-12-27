// reply-actions.mjs — E's LIMBS: the emitted-action surface a conversation being
// can drive from inside its OWN reply (operator 2026-07-04, "long overdue", ROADMAP
// §3 Conversation-E API). "Similar to react": E's reply text may carry own-line
// ACTION commands that the spine parses out, STRIPS from the surfaced prose, records
// RAW in the transcript (nothing E emitted is ever lost), then EXECUTES against the
// bridge AFTER the reply is recorded.
//
// This is the same shape as the persona-marker / emitted-command machinery
// (src/emitted-commands.mjs) extended into real limbs: own-line, one action per line,
// a slash mid-sentence is just prose. The parse is PURE (parseReplyActions); the
// executor (createReplyActions.execute) is the only effectful half.
//
// ...PLUS THE MISSING LINE BREAK (operator 2026-09-01, live TWICE that morning in the SPOILER
// chat). A being's reply reached the humans reading "...a simple affirmation doesn't need a
// reply from me./react #563 🤝": the model DID put the action on its own line, but the token
// stream that feeds the live message hands this parser the turn's ACCUMULATED text, and a CLI
// concatenates two consecutive assistant messages with NO separator — so the reasoning and the
// command arrived welded at the sentence's full stop and a line-anchored parse could not see the
// action at all. The delivered message is APPEND-ONLY (sender.RETAINED_SEAM), so that one frame
// stayed on screen forever. A '/' welded DIRECTLY onto sentence-ending punctuation is therefore
// read as a LOST NEWLINE and the parser restores it (WELD_AFTER_SENTENCE below).
//
// Deliberately NOT "an action anywhere in the line": /ask takes the whole rest of the line as
// its question and /reply takes any text after an id, so recognising them mid-sentence would let
// ordinary prose ("no me puedes /ask nada a nadie") FIRE the one cross-chat limb. The weld is the
// tightest rule that covers the live shape without touching the "impossible to fire by accident"
// bar: real prose that mentions a command always has a SPACE or a word character before the slash
// ("usa /react ...", "see /usr/bin", "https://x.com/reply"), never a full stop with nothing between.
//
// FAIL-CLOSED (the operator's hard constraint):
//   - every action executes ONLY in E's OWN conversation (ev.chatId) — the emit
//     syntax carries NO chat target, so cross-chat is impossible by construction;
//     the SOLE exception is /ask, which reaches ONLY the config-named advice channel
//     (mode: auto) via the injected `askAdvice` callback — never an arbitrary chat,
//     and fail-closed (dropped + logged) when no advice channel is configured;
//   - a malformed action line is STRIPPED and LOGGED, never surfaced, never executed;
//   - a /reply targeting the message THIS REPLY ALREADY QUOTES is REDUNDANT (operator
//     2026-07-08, Zurikar rogue-twin) — the action is dropped, but its TEXT DEMOTES to
//     prose (2026-07-15): redundant is not malformed, and discarding content is a bug;
//   - a /media path must resolve INSIDE the conversation dir (E's confined cwd) —
//     traversal / absolute paths are rejected at parse AND re-checked at execute;
//   - /edit only touches a message the bridge itself SENT (wasSentByUs);
//   - there is NO delete limb: a being never removes a message. If something
//     cannot be sent, or there is nothing to say, it SAYS so (operator 2026-08-24).
//   - an execution error is logged, never crashes the turn;
//   - /book and /email run ONLY for a being whose agents.<name>.actions lists them, and reach
//     only config-fixed recipients (src/spine/book.mjs, src/spine/email.mjs). Their outcome
//     returns to the being as a wake turn (spine.wakeOnBackground).
//   - /group (2026-10-26) is gated the same way and changes ONLY ev.chatId's own photo, title or
//     description (a Telegram topic's are its group's); its photo passes the /media containment
//     check (confinedFile). A bridge without setChatInfo (Beeper) answers not-supported.
//
// EMIT SYNTAX (documented for E in config/skeletons/room/10-actions.md — a SPINE
// CONTRACT that feeds EVERY being independent of identity, operator 2026-07-06):
//   /react #<id> <emoji>       react to message #<id>
//   /reply #<id> <text>        quote-reply to message #<id>; its text runs on over the lines
//                              below it, to the next action line or the end (2026-09-25)
//   /media <path> [caption]    send a file from this conversation's folder (relative path)
//   /edit #<id> <text>         edit one of your OWN earlier messages
//   /question #<id> <text>     ask the operator IN THIS CHAT as a quote-reply to #<id>; runs on like /reply's, numbered "1. …" lines are its
//                              choices (none: yes / no). It shows in the app's Pending tab; the answer comes back as an ordinary line (boot's question limb)
//   /ask <question>            (mode: auto) consult the operator in the advice channel
//   /book <YYYY-MM-DD> <HH:MM> <summary>   book a demo on the team calendar (enabled agents only)
//   /email <text>              send a lead summary to the team (enabled agents only)
//   /group photo <path>        set this chat's photo from a file in this conversation's folder
//   /group title <text>        set this chat's title
//   /group description <text>  set this chat's description (enabled agents only, all three)
//   /ban #<id> [minutes] [reason]  mute the sender of message #<id> in this chat (enabled agents only: actions: [ban])
//   /<handle> msg <chat> <text>  (also a bare /msg) a message for ANOTHER chat the being answers in; the text runs on
//                              like /reply's (its own /media lines stay part of it); executing it ASKS, it does not
//                              send (boot's msg limb: the operator's yes first, unless msg_approval is false)
import { resolve as resolvePath, relative as relPath, isAbsolute, basename, extname, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { transcodeToOpus } from '../tools/synthesizer.mjs';
// WHICH CONNECTION AN OUTBOUND GOES OUT ON — the ONE resolver (sender.mjs makeOutbound), not a
// fourth local copy of `bridgeOf(being) ?? bridge`.
import { makeOutbound } from './sender.mjs';

// The reserved action verbs. A line is an ACTION-family line iff (trimmed) it starts
// with '/' + one of these + whitespace-or-EOL — nothing else is ever touched, so
// ordinary prose (even prose that mentions "/react") passes through untouched.
// Exported so tests/skeletons.test.mjs can hold the shipped actions CARD to it. A card
// advertising a verb that is not in here is worse than a missing card: the model emits
// the line, the parser refuses it, and it is posted to the chat as literal prose.
export const ACTION_VERBS = new Set(['react', 'reply', 'media', 'edit', 'question', 'ask', 'book', 'email', 'group', 'ban']);
export const MAX_BAN_MINUTES = 10_080;   // a week
const PLACEHOLDER_ONLY = /^(?:<[^<>]*>\s*)+$/;
const ACTION_LINE = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i;
// "/<handle> msg <rest>": a being's own handle, then msg (the command form a being already knows from /<handle> msg).
const HANDLE_MSG_LINE = /^\/([^\s\/]+)[ \t]+msg(?:[ \t]+([\s\S]*))?$/i;

// WHICH ACTION A WHOLE LINE IS: { verb, args } or null. `opts.handles` (the being's own wake tokens, handed over by the
// spine) switches /msg on: the bare "/msg <chat> <text>" and "/<own handle> msg <chat> <text>" both read as the msg
// action. Without it (a heartbeat's post, a card test) msg is just prose, as before. Another being's handle never is.
function lineAction(trimmed, opts = {}) {
  const hs = Array.isArray(opts?.handles) ? opts.handles : null;
  if (hs) {
    const h = HANDLE_MSG_LINE.exec(trimmed);
    if (h && hs.includes(h[1].toLowerCase())) return { verb: 'msg', args: h[2] ?? '' };
  }
  const m = ACTION_LINE.exec(trimmed);
  const verb = m ? m[1].toLowerCase() : null;
  if (verb === 'msg') return hs ? { verb, args: m[2] ?? '' } : null;
  return verb && ACTION_VERBS.has(verb) ? { verb, args: m[2] ?? '' } : null;
}

// A tiny word→emoji alias table so `/react like` works as well as `/react 👍`.
// Beeper's reactionKey also accepts shortcodes/custom keys; a literal emoji or any
// unrecognized token passes straight through as the reactionKey.
const EMOJI_ALIASES = {
  like: '👍', thumbs: '👍', yes: '👍', ok: '👌', no: '👎', check: '✅', cross: '❌',
  heart: '❤️', love: '❤️', laugh: '😂', lol: '😂', cry: '😢', sad: '😢', wow: '😮',
  fire: '🔥', party: '🎉', pray: '🙏', thanks: '🙏', think: '🤔', eyes: '👀',
};
function resolveEmoji(tok) {
  const t = String(tok ?? '').trim();
  if (!t) return null;
  return EMOJI_ALIASES[t.toLowerCase()] ?? t;
}

// A '#<id>' token → the bare id. Beeper message ids are per-chat sequence numbers;
// accept word-chars + dash only. STRICTNESS IS LOAD-BEARING: it rejects a
// documentation/prose placeholder like `#<id>` (angle brackets aren't \w) so an
// echoed help line or an example never resolves to a live target — the "impossible to
// fire by accident" bar. A malformed target makes the whole action malformed →
// stripped + logged, never executed.
const ID_RE = /^#([\w-]+)$/;
// The text-carrying actions (reply/edit): '#<id> <text>' with a STRICT id.
const ID_TEXT_RE = /^#([\w-]+)\s+([\s\S]+)$/;

// A syntactically-unsafe media path (defense-in-depth; the executor re-checks
// containment against the resolved conversation dir): empty, absolute, a drive
// letter, or containing a '..' segment or a null byte.
function unsafePath(p) {
  const s = String(p ?? '');
  if (!s) return 'empty path';
  if (s.includes('\0')) return 'null byte';
  if (/[<>]/.test(s)) return 'placeholder, not a path';   // a doc line like "/media <path>" is not a real send
  if (isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s) || /^[\\/]/.test(s)) return 'absolute path';
  if (s.split(/[\\/]/).some((seg) => seg === '..')) return 'parent traversal (..)';
  return null;
}

// A LOST NEWLINE (operator 2026-09-01 — see the module docstring). A '/' glued straight onto the
// end of a sentence, with nothing between, is not prose about a command: nobody writes
// "me./react", and the two live cases were exactly that ("...from me./react #563 🤝",
// "...is enough./react #525 👀"). The three excluded neighbours are what keeps the anti-accident
// bar intact — WHITESPACE before the slash is how prose actually mentions a verb, a WORD
// CHARACTER is a path or a URL ("src/media a.png", "https://x.com/reply #1 hi"), and a backtick
// or quote is a card quoting itself ("mis acciones son `/react`, `/reply`").
const WELD_AFTER_SENTENCE = /[.!?…]/;
function* weldStarts(line) {
  const s = String(line ?? '');
  for (let i = 1; i < s.length; i++) if (s[i] === '/' && WELD_AFTER_SENTENCE.test(s[i - 1])) yield i;
}

// Is `id` (as a being typed it: a shown id or a platform one) the message this reply quotes? `opts.resolveId` maps shown -> platform.
function isQuoted(id, chatId, quotedId, opts = {}) {
  if (!quotedId) return false;
  return id === quotedId || (opts.resolveId?.(chatId, id) ?? null) === quotedId;
}

// Parse ONE action line's arguments into an executable action, or a malformed
// verdict. `ev` supplies the chatId every action is pinned to; `opts.quotedId` is the
// message THIS reply is itself posted as a quote of (null = it quotes nothing).
function parseOne(verb, args, ev, opts = {}) {
  const chatId = ev?.chatId ?? null;
  const raw = String(args ?? '').trim();
  switch (verb) {
    case 'react': {
      // #<id> <emoji> — STRICT: the target id is required (no default to "the
      // message being answered") so a degenerate "/react <emoji>" can never
      // silently fire against an arbitrary message; it is malformed and stripped
      // instead. The emoji must be a SINGLE token (a real emoji has no spaces,
      // even multi-codepoint ones) with no placeholder brackets — so a doc line
      // like "#<id> <emoji>  react to…" is malformed, not a live react.
      const toks = raw ? raw.split(/\s+/) : [];
      if (toks.length !== 2 || !ID_RE.test(toks[0])) return { ok: false, reason: 'react: expected "#<id> <emoji>"' };
      if (/[<>\[\]]/.test(toks[1])) return { ok: false, reason: 'react: placeholder, not an emoji' };
      const emoji = resolveEmoji(toks[1]);
      if (!emoji) return { ok: false, reason: 'react: no emoji' };
      const targetId = ID_RE.exec(toks[0])[1];
      return { ok: true, action: { type: 'react', chatId, targetId, emoji } };
    }
    case 'reply': {
      // #<id> <text>
      const m = ID_TEXT_RE.exec(raw);
      // MALFORMED — no id, no text after one, or an id that is not '#<word>' ('/reply 1108 x').
      // The TARGET is what is broken; the WORDS after the verb are E's actual answer, and /reply is
      // the only limb whose malformed form CARRIES one. Stripping the line ate it whenever the whole
      // reply WAS that line: run=0 with no prose is neither actionOnly nor deliverable, so the
      // placeholder resolved to '⚠️ no reply (turn failed/empty)' (src/spine/sender.mjs) and the
      // answer survived only in the onLog below — live on both nodes, operator 2026-09-14.
      //
      // So it DEMOTES, through the SAME field the redundancy guard below uses: the text becomes
      // prose VERBATIM, never re-parsed, and the line is STILL reported malformed (`reason` rides
      // along) because the limb really did not fire and the log must still say so. The unusable
      // target token rides along as prose — it is the model's own text, and guessing which half of
      // a broken line to keep is the accident this module exists to prevent.
      //
      // A DOC/HELP ECHO is the one malformed shape with nothing to rescue: '<'/'>' is the same
      // placeholder tell /react, /ask and /media already refuse on, so a card quoting itself strips
      // whole rather than surfacing '#<id> <text>  quote-reply to…' as prose.
      if (!m) {
        const bad = { ok: false, reason: 'reply: expected "#<id> <text>"' };
        return (raw && !/[<>]/.test(raw)) ? { ...bad, demote: raw } : bad;
      }
      // REDUNDANCY GUARD (operator 2026-07-08, Zurikar rogue-twin; made HONEST + demoting
      // 2026-07-15). When the message E is ALREADY posting quotes the target, a /reply at that
      // same target would only duplicate the train as a second, un-stamped post — the rogue twin.
      //
      // The premise is the reply's ACTUAL quote target (opts.quotedId), NOT "the message being
      // answered" (ev.msgId). Those coincide only when the placeholder was in fact opened as a
      // quote of it; comparing against ev.msgId claimed a quote that did not exist and discarded
      // the ONE limb by which E could quote at all.
      //
      // Redundant is NOT malformed, so it DEMOTES rather than strips: only the TARGET is
      // redundant — the TEXT is E's actual reply, and stripping the line ate it whenever there
      // was no other prose (the live 2026-07-15 shape: E's whole reply was one /reply line, so
      // the turn went action-only and the placeholder was deleted with E's words inside it).
      // Demoted, the text becomes prose in the reply that already quotes the target: exactly one
      // message, nothing lost, and STILL no second post — the twin stays fixed. A /reply at any
      // OTHER message — or from a reply that quotes NOTHING — is untouched: that is the real,
      // useful case, and Beeper cannot retarget an existing message (its edit endpoint carries
      // no reply target), so it can only be honored as a fresh post.
      const quotedId = opts?.quotedId != null ? String(opts.quotedId) : null;
      if (isQuoted(m[1], chatId, quotedId, opts)) return { ok: false, demote: m[2].trim() };
      return { ok: true, action: { type: 'reply', chatId, targetId: m[1], text: m[2].trim() } };
    }
    case 'edit': {
      // #<id> <text> — an own-message edit (ownership enforced at execute).
      const m = ID_TEXT_RE.exec(raw);
      if (!m) return { ok: false, reason: 'edit: expected "#<id> <text>"' };
      return { ok: true, action: { type: 'edit', chatId, targetId: m[1], text: m[2].trim() } };
    }
    case 'question': {
      // #<id> <text> — a question to the operator, in this chat, quoting #<id>; the text keeps its line breaks (the choices are its numbered lines).
      const m = ID_TEXT_RE.exec(raw);
      if (!m || PLACEHOLDER_ONLY.test(m[2].trim())) return { ok: false, reason: 'question: expected "#<id> <text>"' };
      return { ok: true, action: { type: 'question', chatId, targetId: m[1], text: m[2].trim() } };
    }
    case 'ask': {
      // <question> — the WHOLE line is the question. The ONE sanctioned cross-chat emit:
      // it carries NO chat target (the destination is the config advice channel, resolved
      // at execute), so E can never aim it at another conversation. A placeholder echo
      // ("/ask <question>") or an empty ask is malformed → stripped + logged, never sent.
      if (!raw) return { ok: false, reason: 'ask: empty question' };
      if (/[<>]/.test(raw)) return { ok: false, reason: 'ask: placeholder, not a real question' };
      return { ok: true, action: { type: 'ask', chatId, question: raw } };
    }
    case 'book': {
      // <YYYY-MM-DD> <HH:MM> <summary>. An unreadable date still runs, so its 'failed' reaches the being.
      if (!raw || PLACEHOLDER_ONLY.test(raw)) return { ok: false, reason: 'book: empty or placeholder' };
      const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})(?:\s+([\s\S]*))?$/.exec(raw);
      return { ok: true, action: { type: 'book', chatId, date: m?.[1] ?? null, time: m?.[2] ?? null, summary: (m ? m[3] ?? '' : raw).trim() } };
    }
    case 'email': {
      // <text> — the whole line is the body; recipients and subject are config's.
      if (!raw || PLACEHOLDER_ONLY.test(raw)) return { ok: false, reason: 'email: empty or placeholder' };
      return { ok: true, action: { type: 'email', chatId, text: raw } };
    }
    case 'group': {
      // photo <path> | title <text> | description <text> — the chat is ev.chatId, never an argument.
      const m = /^(photo|title|description)\s+([\s\S]+)$/i.exec(raw);
      if (!m) return { ok: false, reason: 'group: expected "photo <path>", "title <text>" or "description <text>"' };
      const what = m[1].toLowerCase(), value = m[2].trim();
      const bad = what === 'photo' ? unsafePath(value) : PLACEHOLDER_ONLY.test(value) ? 'placeholder' : null;
      if (bad) return { ok: false, reason: `group: ${bad}` };
      return { ok: true, action: { type: 'group', chatId, what, value } };
    }
    case 'ban': {
      // #<id> [minutes] [reason] — the SENDER of message #<id> in this chat, never a name. Minutes: whole, 1..MAX_BAN_MINUTES.
      const m = /^(#\S+)(?:\s+(\d+)(?=\s|$))?(?:\s+([\s\S]*))?$/.exec(raw);
      if (!m || !ID_RE.test(m[1])) return { ok: false, reason: 'ban: expected "#<id> [minutes] [reason]"' };
      if (/[<>]/.test(m[1])) return { ok: false, reason: 'ban: placeholder, not an id' };
      const minutes = m[2] != null ? Math.min(MAX_BAN_MINUTES, Math.max(1, Number(m[2]))) : null;
      return { ok: true, action: { type: 'ban', chatId, targetId: ID_RE.exec(m[1])[1], minutes, reason: (m[3] ?? '').trim() || null } };
    }
    case 'msg': {
      // <chat> <text> — <chat> is the first word or a "quoted name" (also curly quotes), exactly as commands.mjs msgTo reads
      // it; the text is the rest, line breaks kept. No target, no text, or a placeholder ("<chat>") is malformed:
      // stripped + logged, never asked, never sent.
      const m = /^([A-Za-z][\w-]*:)?(?:"([^"]+)"|\u201c([^\u201d]+)\u201d|(\S+))(?:[ \t]*\r?\n|[ \t]+)?([\s\S]*)$/.exec(raw);
      const target = ((m?.[1] ?? '') + (m?.[2] ?? m?.[3] ?? m?.[4] ?? '')).trim();   // `tg:"Team Room"`: a surface qualifier, then the name
      const text = (m?.[5] ?? '').trim();
      if (!target || !text) return { ok: false, reason: 'msg: expected "<chat> <text>"' };
      if (/[<>]/.test(target)) return { ok: false, reason: 'msg: placeholder, not a chat' };
      return { ok: true, action: { type: 'msg', chatId, target, text } };
    }
    case 'media': {
      // <path> [caption]. A leading "quoted path" tolerates a filename with spaces.
      let path, caption = null;
      const q = /^"([^"]+)"\s*([\s\S]*)$/.exec(raw);
      if (q) { path = q[1]; caption = q[2].trim() || null; }
      else { const sp = raw.indexOf(' '); if (sp < 0) { path = raw; } else { path = raw.slice(0, sp); caption = raw.slice(sp + 1).trim() || null; } }
      const bad = unsafePath(path);
      if (bad) return { ok: false, reason: `media: ${bad}` };
      return { ok: true, action: { type: 'media', chatId, path, caption } };
    }
    default:
      return { ok: false, reason: `unknown action /${verb}` };
  }
}

// The welded action inside ONE line: { head (the prose before it), verb, args, r (the parseOne
// verdict on the line's own tail) }, or null when the line carries none. Only a WELL-FORMED (or
// demoting) tail splits the line — see the anti-accident note in parseReplyActions.
function weldedAction(line, ev, opts) {
  const s = String(line ?? '');
  for (const i of weldStarts(s)) {
    const m = ACTION_LINE.exec(s.slice(i));
    const verb = m ? m[1].toLowerCase() : null;
    if (!verb || !ACTION_VERBS.has(verb)) continue;          // not a verb of ours — keep looking
    const r = parseOne(verb, m[2] ?? '', ev, opts);
    // A MALFORMED verdict carries a `reason` even when it demotes, and it must NOT split a line
    // here: inside a sentence a half-shaped command is indistinguishable from prose about one, so
    // the line stays whole (parseReplyActions' note below). Only a well-formed tail — or the
    // redundancy demote, which is not malformed — splits it.
    return (r.ok || (r.demote != null && r.reason == null)) ? { head: s.slice(0, i), verb, args: m[2] ?? '', r } : null;
  }
  return null;
}

/**
 * PURE split of a reply into { prose, run, stripped }.
 *   prose    — the reply with every action-family line removed (what gets surfaced), plus the
 *              TEXT of any redundant /reply, which DEMOTES to prose rather than being discarded
 *   run      — well-formed actions to execute (in order)
 *   stripped — malformed action lines { raw, reason } (logged, never executed/surfaced)
 * @param {string} text  the being's raw reply
 * @param {object} ev    the InboundEvent (supplies chatId + the default react target)
 * @param {object} opts  { quotedId } — the message this reply itself quotes (redundancy guard)
 */
export function parseReplyActions(text, ev = {}, opts = {}) {
  const proseLines = [];
  const run = [];
  const stripped = [];
  // DEMOTE (a redundant /reply, or a malformed one): the action is dropped but its TEXT is
  // content — it becomes prose VERBATIM, never re-parsed, so an action-shaped payload can't
  // smuggle a live limb. A verdict may carry BOTH: a malformed limb demotes its words AND is
  // still logged as the malformed limb it is.
  const settle = (r, raw) => {
    if (r.ok) run.push(r.action);
    else {
      // ECHO DEDUPE (live 2026-10-06, being P — the `pi` engine on an abliterated gemma). A weak
      // model misuses the limbs grammar: it emits its reply as PLAIN PROSE and then a REDUNDANT
      // `/reply #<already-quoted-id> <the SAME text>`. The guard above correctly DEMOTES that text
      // (so no second post, no rogue twin), but the being already said it as prose, so appending
      // the demote verbatim rendered the text TWICE in one message. Demote still rescues content
      // that is NEW or stands ALONE (prose so far holds no copy → still pushed, nothing lost); it
      // just never re-adds a line the prose already carries. This stays a guard at the one append
      // site — it does not touch the redundancy guard, the demote field, or any other path.
      if (r.demote != null) {
        const d = String(r.demote).trim();
        if (d && !proseLines.join('\n').includes(d)) proseLines.push(r.demote);
      }
      if (r.reason) stripped.push({ raw, reason: r.reason });
    }
  };
  // A /REPLY'S TEXT RUNS ON (operator 2026-09-25). King Ken's quote-replies arrived as one flat
  // paragraph with "1) ... 2) ... 3)" inline: the text was the rest of ONE line, so a quote-reply
  // could never carry a line break, while the same beings' plain messages kept their paragraphs.
  // So a /reply stays OPEN over the lines below it, blank ones included, and is parsed ONCE, whole,
  // when the next action starts (a whole line or a weld) or the message ends. That is the ONE rule
  // for which lines belong to an action; partialProse streams through this same parse, so the live
  // message hides the continuation exactly as the delivered one does. /edit and the rest keep their
  // one-line form: the operator asked for quote-replies, and a multi-line /edit would swallow the
  // prose after it, changing what a being's edits have meant since 2026-07.
  // /MSG RUNS ON THE SAME WAY (2026-11-27), with one difference: its own /media lines are part of its text (they leave
  // with it, to the other chat, the file from the being's folder), so only another kind of action line ends it.
  let open = null;   // the /reply or /msg still collecting: { verb, raw: [lines], args: [its text, line by line] }
  const close = () => {
    if (!open) return;
    const o = open; open = null;
    settle(parseOne(o.verb, o.args.join('\n'), ev, opts), o.raw.join('\n').trim());
  };
  for (const line of String(text ?? '').split('\n')) {
    // The historical rule first: the WHOLE line is the action.
    const act = lineAction(line.trim(), opts);
    if (act && open?.verb === 'msg' && act.verb === 'media') { open.raw.push(line); open.args.push(line); continue; }
    if (act) {
      close();
      if (act.verb === 'reply' || act.verb === 'msg' || act.verb === 'question') { open = { verb: act.verb, raw: [line.trim()], args: [act.args] }; continue; }
      settle(parseOne(act.verb, act.args, ev, opts), line.trim());
      continue;
    }
    // ...then the LOST NEWLINE (weldStarts). RESTORING it is the whole treatment: the sentence
    // becomes its own line and the command becomes the line it was always meant to be, so ONE code
    // path decides prose/run/demote for both shapes and the stream cannot disagree with the
    // delivered text. A welded fragment that is MALFORMED is left ALONE — the line stays whole,
    // exactly as before — because a half-shaped command is indistinguishable from prose about one,
    // and executing on a guess is the accident this module exists to prevent.
    const w = weldedAction(line, ev, opts);
    if (!w) {
      if (open) { open.raw.push(line); open.args.push(line); } else proseLines.push(line);
      continue;
    }
    // The sentence before the weld belongs to whatever it was part of: an open /reply's text, or prose.
    if (open) { open.raw.push(w.head); open.args.push(w.head); close(); } else proseLines.push(w.head);
    if (w.verb === 'reply') { open = { verb: 'reply', raw: [line.slice(w.head.length).trim()], args: [w.args] }; continue; }
    settle(w.r, line.slice(w.head.length).trim());
  }
  close();
  // Collapse the blank lines a removed action leaves behind; trim the ends.
  const prose = proseLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { prose, run, stripped };
}

// A trailing INCOMPLETE line: could it still BECOME an action line once it terminates?
// The line's first non-space character is fixed as soon as it exists, so anything not
// starting with '/' can never be an action and streams at once. After the '/', either the
// verb is still being typed (no whitespace yet → viable iff some verb starts with it) or
// it is complete (→ viable iff it IS one of ours). '/reactx', '/hello world' and '/123'
// are all prose by this test, exactly as ACTION_LINE + ACTION_VERBS will judge them.
const VERB_PREFIX = /^\/([a-z]*)$/i;
function couldBecomeAction(fragment, opts = {}) {
  const t = String(fragment ?? '').trim();
  if (!t || t[0] !== '/') return false;
  // /msg (only where the spine handed over the being's handles): "/le", "/leo", "/leo ms", "/leo msg x" are all still
  // a msg line in the making, like "/rep" is a /reply's; "/leo is great" can no longer be one and streams at once.
  const hs = Array.isArray(opts?.handles) ? opts.handles : null;
  if (hs) {
    const word = /^\/([^\s\/]*)$/.exec(t);
    if (word && ['msg', ...hs].some((h) => h.startsWith(word[1].toLowerCase()))) return true;
    const typing = /^\/([^\s\/]+)[ \t]+(\S*)$/.exec(t);
    if (typing && hs.includes(typing[1].toLowerCase()) && 'msg'.startsWith(typing[2].toLowerCase())) return true;
    if (lineAction(t, opts)?.verb === 'msg') return true;
  }
  const p = VERB_PREFIX.exec(t);
  if (p) return [...ACTION_VERBS].some((verb) => verb.startsWith(p[1].toLowerCase()));
  const m = ACTION_LINE.exec(t);
  return !!m && ACTION_VERBS.has(m[1].toLowerCase());
}

// Is this trailing fragment ALREADY a redundant /reply — i.e. one that will DEMOTE to prose?
// Load-bearing for streaming: a demoted line IS prose, so withholding it as a "viable action
// prefix" would hold it back forever (its line never terminates until the reply ends), and the
// very shape demote exists to rescue would never stream. Decidable early: ID_TEXT_RE requires
// whitespace after the id, and that whitespace FIXES the id — no later character can change it
// (only extend the text). So from `#<id> <first char>` on, the verdict is final and the text
// grows monotonically. Before that (`/reply #15971`) the target is still unknown → keep holding.
function isDemotingReply(fragment, ev, opts = {}) {
  const quotedId = opts?.quotedId != null ? String(opts.quotedId) : null;
  if (!quotedId) return false;
  const m = ACTION_LINE.exec(String(fragment ?? '').trim());
  if (!m || m[1].toLowerCase() !== 'reply') return false;
  const a = ID_TEXT_RE.exec(String(m[2] ?? '').trim());
  return !!a && isQuoted(a[1], ev?.chatId ?? null, quotedId, opts);
}

/**
 * The prose a PARTIAL may safely stream (operator 2026-07-15: E's `/reply #<id> …` token
 * rendered live in the chat because the raw partial was piped straight to the placeholder).
 * Same PURE split as parseReplyActions — so the stream shows exactly what finish() will
 * deliver — plus the mid-line guard: a partial can end ANYWHERE, so its last line may be an
 * action still being typed ('/', '/re', '/reply #9'). A line-based parse would render that
 * fragment for a frame and snap it away once the newline landed, which only MOVES the bug.
 * Such a tail is WITHHELD until it terminates; a tail that can no longer become a STRIPPED
 * action — ordinary prose, or a /reply that will demote — streams immediately, so nothing E
 * will actually say is ever held back.
 *
 * The un-withheld tail is handed to parseReplyActions as part of the WHOLE text (not appended
 * to a separately-parsed head), so blank-line collapsing and demotion are decided exactly once,
 * by the same code that decides the finished reply. That is what keeps every frame a true
 * prefix of the delivered prose.
 * @param {string} partial  the cumulative raw text streamed so far
 * @param {object} ev       the InboundEvent (threaded to the same parse)
 * @param {object} opts     { quotedId } — same premise as parseReplyActions (see isDemotingReply)
 */
export function partialProse(partial, ev = {}, opts = {}) {
  const s = String(partial ?? '');
  const cut = s.lastIndexOf('\n');
  const tail = cut < 0 ? s : s.slice(cut + 1);
  // WHERE the trailing line's action could start: the line itself (the historical rule), else a
  // WELD inside it (2026-09-01). Everything from that point is withheld until it terminates, so
  // "...from me./", "...from me./re", "...from me./react #563" and the finished
  // "...from me./react #563 🤝" all stream the SAME "...from me." and the frame never SHRINKS
  // when the line completes. A shrink is not cosmetic here: the message is append-only, so a
  // frame that once showed the command would keep showing it after finish() stripped it — which
  // is exactly the text the operator read in the chat.
  let hold = -1;
  if (couldBecomeAction(tail, opts) && !isDemotingReply(tail, ev, opts)) hold = tail.length - tail.trimStart().length;
  else for (const i of weldStarts(tail)) {
    const frag = tail.slice(i);
    if (couldBecomeAction(frag, opts) && !isDemotingReply(frag, ev, opts)) { hold = i; break; }
  }
  let upTo = hold < 0 ? s.length : cut + 1 + hold;
  // A /REPLY THAT SO FAR NAMES ONLY ITS TARGET ('/reply #5', then nothing but blank lines) is still
  // being written: its text may start on the line below (2026-09-25), so the parse would call it
  // malformed and demote '#5' to prose for a frame, and the next line would make it a real
  // quote-reply and SHRINK the frame — on an append-only message the '#5' would stay shown. So the
  // unfinished reply is withheld until its text begins.
  const lines = s.slice(0, upTo).split('\n');
  let k = lines.length - 1;
  while (k > 0 && !lines[k].trim()) k--;
  const last = ACTION_LINE.exec(lines[k].trim());
  if (last && last[1].toLowerCase() === 'reply' && ID_RE.test(String(last[2] ?? '').trim())) {
    upTo = lines.slice(0, k).join('\n').length + (k > 0 ? 1 : 0);
  }
  return parseReplyActions(s.slice(0, upTo), ev, opts).prose;
}

/**
 * THE execute-time containment check for a file a being names (/media, /group photo — boot's group
 * limb): `path` resolved inside `convDir` (the conversation folder, E's confined cwd), present, and
 * still inside it once every link is followed. { ok: true, path } (absolute) or { ok: false, reason };
 * the reason never names the host path, since /group hands it back to the being.
 */
export function confinedFile(convDir, path) {
  if (!convDir) return { ok: false, reason: 'no conversation dir — skipped' };
  const abs = resolvePath(convDir, path);
  const escapes = (rel) => rel === '' || rel.startsWith('..') || isAbsolute(rel);
  // Belt-and-suspenders confinement: the resolved path must stay INSIDE convDir.
  if (escapes(relPath(convDir, abs))) return { ok: false, reason: `"${path}" escapes the conversation dir — rejected (fail-closed)` };
  let real;
  try { real = realpathSync.native(abs); } catch { return { ok: false, reason: `file not found "${path}" in the conversation dir — skipped` }; }
  // ...and so must its REAL path: a boxed being can plant a junction in its Room, and the spine reads as the operator.
  if (escapes(relPath(realpathSync.native(convDir), real))) return { ok: false, reason: `"${path}" leaves the conversation dir through a link — rejected (fail-closed)` };
  return { ok: true, path: abs };
}

/**
 * The effectful executor. Injected with the bridge port + persona resolvers + a
 * conversation-dir resolver (for /media confinement). Exposes .parse (the pure
 * split) and .execute (run the actions against the bridge, confined + logged).
 */
// bridgeOf (operator 2026-08-30, multi-connection Beeper): OPTIONAL (being) => Bridge — a node
// wired to more than one Beeper connection runs a being's own limbs (react/reply/media/edit)
// against ITS OWN bridge. Absent, or returning nullish for a given being, falls straight back
// to the single `bridge` below — BYTE-IDENTICAL to before for every existing caller.
// limbs / actionsOf / wake (2026-10-15, /book + /email; /group 2026-10-26): limbs = { book, email, group, msg } — each
// (action, ev, being) -> { outcome, detail }; actionsOf(being) -> that agent's `actions` list;
// wake = spine.wakeOnBackground, which carries the outcome back to the being as a turn.
// onUndeliverable({ being, chatId, what, reason }) (2026-10-19): a limb that said nothing anywhere —
// boot posts it to log_to_group, once (the sender's own hook, for the reply).
export function createReplyActions({ bridge, bridgeOf = null, peerMouth = null, onReacted = null, onPosted = null, bodyEmojiOf = () => null, labelOf = () => null, resolveConvDir = async () => null, askAdvice = null, resolveMsgId = null, limbs = {}, actionsOf = () => null, handlesOf = () => null, wake = null, onUndeliverable = async () => {}, ffmpegCommand = null, transcode = transcodeToOpus, onLog = () => {} } = {}) {
  if (!bridge) throw new Error('createReplyActions: bridge is required');
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onReacted, onLog });
  const lost = async (out, ev, being, what, why = null) => {
    try { await onUndeliverable({ being, chatId: ev.chatId, what, reason: why ?? out.bridge.sendFailure?.(ev.chatId) ?? 'the send returned nothing' }); }
    catch (e) { onLog(`${what}: could not report the loss — ${e?.message ?? e}`); }
  };
  // …AND THE CHAT IS PART OF THE QUESTION (operator 2026-09-11, sharpened 2026-09-12). This site
  // asked the resolver about the BEING alone, which answers with the being's MOUTH — and since the
  // mouth became the SECOND account, ev.chatId named a room only the EAR has. resolveChatId missed,
  // the send was DROPPED, ok=false, the limb never entered `ran`, no stage-direction was written
  // and the text was lost (measured: reve's last landed 'replied to #' is 2026-09-09; dolly has
  // zero in 1516 placeholders). Every limb already holds `ev`, so it hands the chat over exactly
  // as sender.mjs does — boot's rawBridgeOf then answers with the connection that HOLDS the chat.
  //
  // That is also what keeps the IDS honest: ev.chatId, the '#<id>' the model emitted (this node's
  // own transcript ids) and the bridge all name the same account. So no limb hands the MOUTH that
  // id: each names its target to the mouth by content, with the key read off the ear's own copy
  // (sender.mjs makeOutbound `keyOf` — a thunk: the no-mouth path never reads). /react (2026-09-16)
  // goes through the one placement the steer ack uses; /reply and /media (same day) through
  // makeOutbound `say`, because a being's line from the ear's account reads as the operator's; and
  // /edit too, by the ruling "every output of the spine comes through the mouth" — the account
  // that said the line is the one that edits it, and only if IT sent it.
  // The /ask limb delegates the sole sanctioned cross-chat post to the advice service
  // (createAdvice.ask). Absent (unit tests, no advice wiring) → fail-closed: log + drop,
  // never a bridge send. Keeps reply-actions' "every direct bridge action targets
  // ev.chatId" invariant honest — the cross-chat send lives ONLY in the advice service.
  const _askAdvice = askAdvice ?? (async ({ question } = {}) => { onLog(`ask: no advice channel wired — dropped (fail-closed): ${JSON.stringify(String(question ?? '').slice(0, 120))}`); return false; });

  // WhatsApp rejects WAV (MediaRejectedError): a .wav leaves as Opus/ogg, made in a temp dir.
  async function asOgg(wav) {
    if (!ffmpegCommand) return { why: 'no ffmpeg_command to convert it' };
    const dir = await mkdtemp(join(tmpdir(), 'egpt-media-'));
    const path = join(dir, `${basename(wav, extname(wav))}.ogg`);
    try { await transcode(ffmpegCommand, wav, path); return { dir, path }; }
    catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return { why: `could not convert it: ${String(e?.stderr ?? '').trim().split('\n').pop() || (e?.message ?? e)}` };
    }
  }

  // What landed, told to onPosted: `via` the room it was said in when that is not this chat's own connection.
  const posted = (said, out, ev, being, text) => {
    if (said) onPosted?.({ being, ev, text, id: said.r.confirmedId, via: said.on === out.bridge && said.room === ev.chatId ? null : { bridge: said.on, chatId: said.room } });
  };

  // `confineEv`: the conversation whose FOLDER the file must sit in, when that is not the chat it is said to (a heartbeat
  // posting into another chat sends ITS OWN files). Absent = ev's own, as ever.
  async function runMedia(a, ev, being, confineEv = null) {
    const f = confinedFile(await resolveConvDir(confineEv ?? ev), a.path);
    if (!f.ok) { onLog(`media: ${f.reason} (${ev.surface}/${ev.chatId})`); await lost(outbound(being, ev.chatId), ev, being, `/media ${a.path}`, f.reason); return false; }
    // No target, so nothing to key: whoever says this being's lines in this chat posts it (sender.mjs makeOutbound `say`).
    const out = outbound(being, ev.chatId);
    const ogg = ev.surface === 'whatsapp' && extname(f.path).toLowerCase() === '.wav' ? await asOgg(f.path) : null;
    if (ogg?.why) {
      const why = `WhatsApp rejects .wav; ${ogg.why}`;
      onLog(`media: send failed "${a.path}" — ${why}`);
      await lost(out, ev, being, `/media ${a.path}`, why);
      return false;
    }
    const abs = ogg?.path ?? f.path;
    try {
      let said = null;
      const ok = await out.say(async (on, room) => { const r = await on.sendMedia?.(room, abs, { caption: a.caption, bodyEmoji: bodyEmojiOf(being), label: labelOf(being), persona: being }); if (r) said = { r, on, room }; return r; }, { what: 'media' });
      if (ok) posted(said, out, ev, being, a.caption || basename(a.path));
      if (!ok) { onLog(`media: send failed "${a.path}"`); await lost(out, ev, being, `/media ${a.path}`); }
      return !!ok;
    } finally {
      if (ogg) await rm(ogg.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // /book, /email, /group: refused unless enabled for this being; the outcome is recorded on the action
  // and handed back through `wake`. Not awaited: this turn holds the FIFO the wake turn queues on.
  async function runGated(a, ev, being) {
    const enabled = actionsOf(being);
    if (!Array.isArray(enabled) || !enabled.includes(a.type)) {
      onLog(`${a.type}: not enabled for ${being} (agents.${being}.actions) — refused`);
      return false;
    }
    const r = limbs?.[a.type] ? await limbs[a.type](a, ev, being) : { outcome: 'not-configured' };
    a.outcome = r?.outcome ?? 'failed';
    const what = a.type === 'book' && a.date ? `/book ${a.date} ${a.time}` : a.type === 'group' ? `/group ${a.what}` : `/${a.type}`;
    const result = `${what} → ${a.outcome}${r?.detail ? `: ${r.detail}` : ''}`;
    if (typeof wake !== 'function') { onLog(`${a.type}: no wake wired — result not returned to ${being}: ${result}`); return true; }
    Promise.resolve()
      .then(() => wake({ being, surface: ev.surface, chatId: ev.chatId, summaries: [result] }))
      .catch((e) => onLog(`${a.type}: result wake failed: ${e?.message ?? e}`));
    return true;
  }

  // Returns whether the limb LANDED. The SAME truthiness every branch already logged on, promoted
  // to a return value (operator 2026-09-01) so the caller can record in the transcript what the
  // limb DID rather than what was merely attempted — see execute's `ran`.
  async function runOne(a, ev, being, confineEv = null) {
    // A target is named as the being saw it (`#mmdd-hhmmss`, or an older numeric id); the platform is told its own id.
    if (a.targetId != null && resolveMsgId) {
      const pid = resolveMsgId(ev.chatId, a.targetId);
      if (pid == null) { onLog(`${a.type}: #${a.targetId} is not a message this chat knows — dropped`); await lost(outbound(being, ev.chatId), ev, being, `/${a.type} #${a.targetId}`, 'no such message id in this chat'); return false; }
      a = { ...a, targetId: pid, shownId: a.targetId };
    }
    const shown = a.shownId ?? a.targetId;
    switch (a.type) {
      case 'react': {
        // The target is named by the EAR's id, so the key is read off the ear's own copy — and only
        // when a mouth is actually going to place it (sender.mjs makeOutbound `react`).
        const out = outbound(being, ev.chatId);
        // NO MOUTH ON THIS NODE (operator 2026-10-18): the only account is the operator's, so the
        // reaction is said as a quoted line, "👌 (E)" — ordinary own output, never a reaction. No
        // being in its frame, so its echo wakes nobody (not even the being it quotes).
        if (!out.reacts()) {
          const text = `${a.emoji} (${labelOf(being) ?? being})`;
          const ok = await out.say(async (on, room, replyTo) => { const r = await on.send?.(room, text, { replyTo }); return !(r?.blocked || r == null); }, { msgId: a.targetId, text, what: 'react' });
          if (!ok) { onLog(`react: ${text} → #${shown} not delivered`); await lost(out, ev, being, `/react #${shown}`); }
          return !!ok;
        }
        const ok = await out.react(a.targetId, a.emoji, out.keyOf(a.targetId, 'react'));
        if (!ok) onLog(`react: ${a.emoji} → #${shown} failed`);
        return !!ok;
      }
      case 'reply': {
        // A persona-stamped quote-reply (reuses the bridge's send + replyTo threading), said by
        // whoever says this being's lines in this chat — quoting ITS OWN copy of the target
        // (sender.mjs makeOutbound `say`).
        const out = outbound(being, ev.chatId);
        const tag = { bodyEmoji: bodyEmojiOf(being), label: labelOf(being), persona: being };
        let said = null;
        const send = async (on, room, replyTo) => { const r = await on.send?.(room, a.text, { replyTo, ...tag }); const landed = !(r?.blocked || r == null); if (landed) said = { r, on, room }; return landed; };
        const ok = await out.say(send, { msgId: a.targetId, keyOf: out.keyOf(a.targetId, 'reply'), text: a.text, tag });
        if (!ok) { onLog(`reply: → #${shown} not delivered`); await lost(out, ev, being, `/reply #${shown}`); }
        else posted(said, out, ev, being, a.text);
        return ok;
      }
      case 'ask': {
        // The ONE sanctioned cross-chat emit. Delegated to the advice service, which
        // resolves the config advice channel, posts the question (tagged with this
        // conversation's name), and stores the origin mapping for answer routing.
        // Fail-closed inside _askAdvice when no advice channel is configured.
        const ok = await _askAdvice({ ev, question: a.question, being });
        if (!ok) onLog(`ask: not delivered (no advice channel or post failed): ${JSON.stringify(String(a.question).slice(0, 120))}`);
        return !!ok;
      }
      case 'media': return runMedia(a, ev, being, confineEv);
      case 'question': {
        // Asked in the chat as a quote-reply (a.targetId is already the platform's id); boot's limb posts it and files the ask.
        if (!limbs?.question) { onLog(`question: no question limb wired — dropped (fail-closed)`); return false; }
        const ok = !!(await limbs.question(a, ev, being));
        if (!ok) await lost(outbound(being, ev.chatId), ev, being, `/question #${shown}`);
        return ok;
      }
      case 'msg': {
        // Asked, not sent: boot's limb puts the text to the operator first (msg_approval), or sends it at once when
        // that is false. Wired by boot, not behind agents.<being>.actions. It says its own refusals in the chat.
        if (!limbs?.msg) { onLog(`msg: no msg limb wired — dropped (fail-closed)`); return false; }
        return !!(await limbs.msg(a, ev, being));
      }
      case 'book':
      case 'email':
      case 'group': return runGated(a, ev, being);
      case 'ban': {
        // Enabled per agent like /book; the answer is the limb's own log, not a wake turn (a silent being has no chat to answer in).
        if (!(actionsOf(being) ?? []).includes?.('ban')) { onLog(`ban: not enabled for ${being} (agents.${being}.actions) — refused`); return false; }
        if (!limbs?.ban) { onLog('ban: no ban limb wired — dropped (fail-closed)'); return false; }
        const r = await limbs.ban(a, ev, being);
        a.outcome = r?.outcome ?? 'failed';
        return a.outcome === 'banned';
      }
      case 'edit': {
        // Made by whoever says this being's lines in this chat, on ITS OWN copy of the target
        // (sender.mjs makeOutbound `say`) — and only if THAT account sent it: the fail-closed check
        // is asked in the namespace of the account editing. A copy it cannot identify arrives as a
        // null id, which is refused. No `text` is handed over: a peer mouth has no verb that edits.
        const out = outbound(being, ev.chatId);
        const edit = async (on, room, id) => {
          if (id == null || !(await on.wasSentByUs?.(room, id))) { onLog(`edit: #${shown} is not one of our messages — rejected (fail-closed)`); return false; }
          const ok = await on.editOwn?.(room, id, a.text, { bodyEmoji: bodyEmojiOf(being), label: labelOf(being), persona: being });
          if (!ok) onLog(`edit: #${shown} failed`);
          return !!ok;
        };
        return out.say(edit, { msgId: a.targetId, keyOf: out.keyOf(a.targetId, 'edit'), what: 'edit' });
      }
      default: onLog(`action: unknown type ${a?.type}`); return false;
    }
  }

  // `opts.being` (the spine names the being whose reply it is) → that being's handles, which is what switches /msg on.
  const withHandles = (opts) => {
    if (opts?.handles || opts?.being == null) return opts;
    const handles = handlesOf(opts.being);
    return Array.isArray(handles) ? { ...opts, handles: handles.map((h) => String(h).toLowerCase()) } : opts;
  };

  const withResolve = (opts) => (resolveMsgId ? { ...opts, resolveId: resolveMsgId } : opts);

  return {
    parse: (text, ev, opts) => parseReplyActions(text, ev, withResolve(withHandles(opts))),
    // The streaming half of the SAME split: what a partial may show (see partialProse).
    partialProse: (partial, ev, opts) => partialProse(partial, ev, withResolve(withHandles(opts))),
    /**
     * Execute the parsed actions. `stripped` lines are logged (never run). Every
     * action targets ev.chatId (the emit syntax has no cross-chat target); errors are
     * swallowed to onLog so a bad limb can never crash the turn.
     *
     * Returns { ran } — the actions that LANDED, in order (operator 2026-09-01: "we need to put
     * in transcript its reaction"). The spine writes one stage-direction per entry, so the record
     * says what a limb DID, not what was merely attempted: a react the bridge refused, an /edit on
     * someone else's message, a /media file that isn't there all log and stay OUT of `ran`.
     * Additive — every existing caller ignored the (previously undefined) return value.
     */
    async execute(run = [], stripped = [], ev = {}, { being = null, confineEv = null } = {}) {
      for (const s of stripped) onLog(`stripped malformed action (${s.reason}): ${JSON.stringify(String(s.raw).slice(0, 120))}`);
      const ran = [];
      for (const a of run) {
        try { if (await runOne(a, ev, being, confineEv)) ran.push(a); }
        catch (e) { onLog(`action ${a?.type} failed: ${e?.message ?? e}`); }
      }
      return { ran };
    },
  };
}
