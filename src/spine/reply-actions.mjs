// reply-actions.mjs — a being's limbs: action lines its own reply carries. The spine strips them
// from the surfaced prose, records the reply raw, then executes them. parseReplyActions is pure;
// createReplyActions.execute is the effectful half.
//
// One action per line; a slash mid-sentence is prose. A '/' glued to sentence-ending punctuation
// ("me./react #5 👍") also counts: a CLI joins two assistant messages with no separator. Nothing
// looser, or ordinary prose could fire /ask.
//
// Fail-closed:
//   - an action acts only in its own conversation (no chat target in the syntax); the exception
//     is /ask, which reaches only the configured advice channel
//   - a malformed line is stripped and logged, never executed
//   - a /reply to the message this reply already quotes is dropped and its text becomes prose
//   - a /media or /group photo file must resolve inside the conversation folder
//   - /edit only touches a message the bridge sent
//   - there is no delete: a being never removes a message
//   - /book /email /group /ban run only for a being whose agents.<name>.actions lists them
//
// Emit syntax (beings read it in config/skeletons/room/10-actions.md):
//   /react #<id> <emoji>       react to message #<id>
//   /reply #<id> <text>        quote-reply; the text runs on to the next action line or the end
//   /media <path> [caption]    send a file from this conversation's folder (relative path)
//   /edit #<id> <text>         edit one of your OWN earlier messages
//   /question #<id> <text>     ask the operator in this chat, quoting #<id>; runs on like /reply, numbered
//                              lines are its choices (none: yes / no)
//   /ask <question>            (mode: auto) consult the operator in the advice channel
//   /book <YYYY-MM-DD> <HH:MM> <summary>   book a demo on the team calendar (enabled agents only)
//   /email <text>              send a lead summary to the team (enabled agents only)
//   /group photo <path>        set this chat's photo from a file in this conversation's folder
//   /group title <text>        set this chat's title
//   /group description <text>  set this chat's description (enabled agents only, all three)
//   /ban #<id> [minutes] [reason]  mute the sender of message #<id> here (actions: [ban])
//   /<handle> msg <chat> <text>  (or bare /msg) a message for another chat the being answers in; runs on
//                              like /reply, keeping its own /media lines. It asks the operator first
//                              unless msg_approval is false
import { resolve as resolvePath, relative as relPath, isAbsolute, basename, extname, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { transcodeToOpus } from '../tools/synthesizer.mjs';
import { makeOutbound } from './sender.mjs';

// The action verbs. A line is an action only if it starts with '/' + one of these.
// tests/skeletons.test.mjs holds the shipped actions card to this set.
export const ACTION_VERBS = new Set(['react', 'reply', 'media', 'edit', 'question', 'ask', 'book', 'email', 'group', 'ban']);
export const MAX_BAN_MINUTES = 10_080;   // a week
const PLACEHOLDER_ONLY = /^(?:<[^<>]*>\s*)+$/;
const ACTION_LINE = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i;
// "/<handle> msg <rest>"
const HANDLE_MSG_LINE = /^\/([^\s\/]+)[ \t]+msg(?:[ \t]+([\s\S]*))?$/i;

// Which action a whole line is: { verb, args } or null. /msg is recognised only with
// `opts.handles` (the being's own wake tokens); otherwise it is prose.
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

// `/react like` works as well as `/react 👍`; an unknown token passes through as the reaction key.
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

// '#<id>' → the id. Strict on purpose: a placeholder like `#<id>` in a help line must never
// resolve to a live target.
const ID_RE = /^#([\w-]+)$/;
// '#<id> <text>'
const ID_TEXT_RE = /^#([\w-]+)\s+([\s\S]+)$/;

// Rejected at parse time; the executor re-checks containment.
function unsafePath(p) {
  const s = String(p ?? '');
  if (!s) return 'empty path';
  if (s.includes('\0')) return 'null byte';
  if (/[<>]/.test(s)) return 'placeholder, not a path'; // a doc line like "/media <path>"
  if (isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s) || /^[\\/]/.test(s)) return 'absolute path';
  if (s.split(/[\\/]/).some((seg) => seg === '..')) return 'parent traversal (..)';
  return null;
}

// Where a '/' is welded to a sentence end. Whitespace, a word character (a path, a URL) or a
// backtick before the slash is how prose mentions a command, so those never count.
const WELD_AFTER_SENTENCE = /[.!?…]/;
function* weldStarts(line) {
  const s = String(line ?? '');
  for (let i = 1; i < s.length; i++) if (s[i] === '/' && WELD_AFTER_SENTENCE.test(s[i - 1])) yield i;
}

// Is `id` (a shown id or a platform one) the message this reply quotes? opts.resolveId maps shown → platform.
function isQuoted(id, chatId, quotedId, opts = {}) {
  if (!quotedId) return false;
  return id === quotedId || (opts.resolveId?.(chatId, id) ?? null) === quotedId;
}

// One action line's arguments → { ok, action } or a malformed verdict. ev.chatId pins every
// action; opts.quotedId is the message this reply is itself posted as a quote of.
function parseOne(verb, args, ev, opts = {}) {
  const chatId = ev?.chatId ?? null;
  const raw = String(args ?? '').trim();
  switch (verb) {
    case 'react': {
      // Both the id and a single emoji token are required, so a stray "/react 👍" or a help line
      // never fires.
      const toks = raw ? raw.split(/\s+/) : [];
      if (toks.length !== 2 || !ID_RE.test(toks[0])) return { ok: false, reason: 'react: expected "#<id> <emoji>"' };
      if (/[<>\[\]]/.test(toks[1])) return { ok: false, reason: 'react: placeholder, not an emoji' };
      const emoji = resolveEmoji(toks[1]);
      if (!emoji) return { ok: false, reason: 'react: no emoji' };
      const targetId = ID_RE.exec(toks[0])[1];
      return { ok: true, action: { type: 'react', chatId, targetId, emoji } };
    }
    case 'reply': {

      const m = ID_TEXT_RE.exec(raw);
      // A malformed /reply usually carries the being's whole answer, so its words are demoted to
      // prose (and still logged as malformed). A help echo with <placeholders> is stripped whole.
      if (!m) {
        const bad = { ok: false, reason: 'reply: expected "#<id> <text>"' };
        return (raw && !/[<>]/.test(raw)) ? { ...bad, demote: raw } : bad;
      }
      // A /reply to the message this reply already quotes would post the text twice, so the text
      // is demoted into this reply instead. The test is the actual quote target (opts.quotedId),
      // not ev.msgId. A /reply to any other message is a real fresh post.
      const quotedId = opts?.quotedId != null ? String(opts.quotedId) : null;
      if (isQuoted(m[1], chatId, quotedId, opts)) return { ok: false, demote: m[2].trim() };
      return { ok: true, action: { type: 'reply', chatId, targetId: m[1], text: m[2].trim() } };
    }
    case 'edit': {
      // Ownership is enforced at execute.
      const m = ID_TEXT_RE.exec(raw);
      if (!m) return { ok: false, reason: 'edit: expected "#<id> <text>"' };
      return { ok: true, action: { type: 'edit', chatId, targetId: m[1], text: m[2].trim() } };
    }
    case 'question': {
      // The text keeps its line breaks: numbered lines are the choices.
      const m = ID_TEXT_RE.exec(raw);
      if (!m || PLACEHOLDER_ONLY.test(m[2].trim())) return { ok: false, reason: 'question: expected "#<id> <text>"' };
      return { ok: true, action: { type: 'question', chatId, targetId: m[1], text: m[2].trim() } };
    }
    case 'ask': {
      // The destination is the configured advice channel, resolved at execute.
      if (!raw) return { ok: false, reason: 'ask: empty question' };
      if (/[<>]/.test(raw)) return { ok: false, reason: 'ask: placeholder, not a real question' };
      return { ok: true, action: { type: 'ask', chatId, question: raw } };
    }
    case 'book': {
      // An unreadable date still runs, so its 'failed' reaches the being.
      if (!raw || PLACEHOLDER_ONLY.test(raw)) return { ok: false, reason: 'book: empty or placeholder' };
      const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})(?:\s+([\s\S]*))?$/.exec(raw);
      return { ok: true, action: { type: 'book', chatId, date: m?.[1] ?? null, time: m?.[2] ?? null, summary: (m ? m[3] ?? '' : raw).trim() } };
    }
    case 'email': {
      // Recipients and subject come from config.
      if (!raw || PLACEHOLDER_ONLY.test(raw)) return { ok: false, reason: 'email: empty or placeholder' };
      return { ok: true, action: { type: 'email', chatId, text: raw } };
    }
    case 'group': {
      // The chat is ev.chatId, never an argument.
      const m = /^(photo|title|description)\s+([\s\S]+)$/i.exec(raw);
      if (!m) return { ok: false, reason: 'group: expected "photo <path>", "title <text>" or "description <text>"' };
      const what = m[1].toLowerCase(), value = m[2].trim();
      const bad = what === 'photo' ? unsafePath(value) : PLACEHOLDER_ONLY.test(value) ? 'placeholder' : null;
      if (bad) return { ok: false, reason: `group: ${bad}` };
      return { ok: true, action: { type: 'group', chatId, what, value } };
    }
    case 'ban': {
      // The target is the sender of #<id>, never a name.
      const m = /^(#\S+)(?:\s+(\d+)(?=\s|$))?(?:\s+([\s\S]*))?$/.exec(raw);
      if (!m || !ID_RE.test(m[1])) return { ok: false, reason: 'ban: expected "#<id> [minutes] [reason]"' };
      if (/[<>]/.test(m[1])) return { ok: false, reason: 'ban: placeholder, not an id' };
      const minutes = m[2] != null ? Math.min(MAX_BAN_MINUTES, Math.max(1, Number(m[2]))) : null;
      return { ok: true, action: { type: 'ban', chatId, targetId: ID_RE.exec(m[1])[1], minutes, reason: (m[3] ?? '').trim() || null } };
    }
    case 'msg': {
      // <chat> is the first word or a "quoted name", as commands.mjs msgTo reads it.
      const m = /^([A-Za-z][\w-]*:)?(?:"([^"]+)"|\u201c([^\u201d]+)\u201d|(\S+))(?:[ \t]*\r?\n|[ \t]+)?([\s\S]*)$/.exec(raw);
      const target = ((m?.[1] ?? '') + (m?.[2] ?? m?.[3] ?? m?.[4] ?? '')).trim(); // `tg:"Team Room"`: a surface qualifier, then the name
      const text = (m?.[5] ?? '').trim();
      if (!target || !text) return { ok: false, reason: 'msg: expected "<chat> <text>"' };
      if (/[<>]/.test(target)) return { ok: false, reason: 'msg: placeholder, not a chat' };
      return { ok: true, action: { type: 'msg', chatId, target, text } };
    }
    case 'media': {
      // A "quoted path" allows spaces.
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

// The welded action inside one line: { head, verb, args, r }, or null.
function weldedAction(line, ev, opts) {
  const s = String(line ?? '');
  for (const i of weldStarts(s)) {
    const m = ACTION_LINE.exec(s.slice(i));
    const verb = m ? m[1].toLowerCase() : null;
    if (!verb || !ACTION_VERBS.has(verb)) continue;
    const r = parseOne(verb, m[2] ?? '', ev, opts);
    // Only a well-formed tail (or the redundant-reply demote) splits the line: half a command
    // inside a sentence is prose.
    return (r.ok || (r.demote != null && r.reason == null)) ? { head: s.slice(0, i), verb, args: m[2] ?? '', r } : null;
  }
  return null;
}

/**
 * Pure split of a reply into { prose, run, stripped }.
 *   prose    — the reply without action lines, plus the text of any demoted /reply
 *   run      — well-formed actions, in order
 *   stripped — malformed lines { raw, reason }
 * @param {string} text  the being's raw reply
 * @param {object} ev    the InboundEvent (supplies chatId)
 * @param {object} opts  { quotedId, handles, resolveId }
 */
export function parseReplyActions(text, ev = {}, opts = {}) {
  const proseLines = [];
  const run = [];
  const stripped = [];
  // Demoted text becomes prose verbatim, never re-parsed, so it cannot smuggle an action.
  const settle = (r, raw) => {
    if (r.ok) run.push(r.action);
    else {
      // A weak model may write its reply as prose and repeat it in a redundant /reply: do not add
      // text the prose already holds.
      if (r.demote != null) {
        const d = String(r.demote).trim();
        if (d && !proseLines.join('\n').includes(d)) proseLines.push(r.demote);
      }
      if (r.reason) stripped.push({ raw, reason: r.reason });
    }
  };
  // A /reply, /msg or /question stays open over the lines below, blank ones included, and is
  // parsed once when the next action starts or the text ends. partialProse uses this same parse.
  // /msg keeps its own /media lines.
  let open = null; // { verb, raw: [lines], args: [its text, line by line] }
  const close = () => {
    if (!open) return;
    const o = open; open = null;
    settle(parseOne(o.verb, o.args.join('\n'), ev, opts), o.raw.join('\n').trim());
  };
  for (const line of String(text ?? '').split('\n')) {
    // The whole line is the action.
    const act = lineAction(line.trim(), opts);
    if (act && open?.verb === 'msg' && act.verb === 'media') { open.raw.push(line); open.args.push(line); continue; }
    if (act) {
      close();
      if (act.verb === 'reply' || act.verb === 'msg' || act.verb === 'question') { open = { verb: act.verb, raw: [line.trim()], args: [act.args] }; continue; }
      settle(parseOne(act.verb, act.args, ev, opts), line.trim());
      continue;
    }
    // Otherwise a welded action: split the line in two and treat both as if on their own lines.
    const w = weldedAction(line, ev, opts);
    if (!w) {
      if (open) { open.raw.push(line); open.args.push(line); } else proseLines.push(line);
      continue;
    }
    // The head belongs to the open /reply, else to prose.
    if (open) { open.raw.push(w.head); open.args.push(w.head); close(); } else proseLines.push(w.head);
    if (w.verb === 'reply') { open = { verb: 'reply', raw: [line.slice(w.head.length).trim()], args: [w.args] }; continue; }
    settle(w.r, line.slice(w.head.length).trim());
  }
  close();
  // Collapse the blank lines a removed action leaves.
  const prose = proseLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { prose, run, stripped };
}

// Could a still-unterminated last line become an action? '/' still being typed counts if some
// verb starts with it; '/reactx' or '/hello world' is prose.
const VERB_PREFIX = /^\/([a-z]*)$/i;
function couldBecomeAction(fragment, opts = {}) {
  const t = String(fragment ?? '').trim();
  if (!t || t[0] !== '/') return false;
  // With handles, "/le", "/leo ms", "/leo msg x" are all a msg line in the making.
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

// A /reply that will already demote is prose, so it must stream. The verdict is final once the
// id is followed by whitespace and text.
function isDemotingReply(fragment, ev, opts = {}) {
  const quotedId = opts?.quotedId != null ? String(opts.quotedId) : null;
  if (!quotedId) return false;
  const m = ACTION_LINE.exec(String(fragment ?? '').trim());
  if (!m || m[1].toLowerCase() !== 'reply') return false;
  const a = ID_TEXT_RE.exec(String(m[2] ?? '').trim());
  return !!a && isQuoted(a[1], ev?.chatId ?? null, quotedId, opts);
}

/**
 * The prose a partial may stream: the same split as parseReplyActions, holding back a trailing
 * fragment that could still become an action. The posted message is append-only, so a frame must
 * never shrink: every frame is a prefix of the delivered prose.
 * @param {string} partial  the cumulative raw text streamed so far
 * @param {object} ev       the InboundEvent
 * @param {object} opts     as for parseReplyActions
 */
export function partialProse(partial, ev = {}, opts = {}) {
  const s = String(partial ?? '');
  const cut = s.lastIndexOf('\n');
  const tail = cut < 0 ? s : s.slice(cut + 1);
  // Where the last line's action could start (the line, or a weld inside it): hold from there.
  let hold = -1;
  if (couldBecomeAction(tail, opts) && !isDemotingReply(tail, ev, opts)) hold = tail.length - tail.trimStart().length;
  else for (const i of weldStarts(tail)) {
    const frag = tail.slice(i);
    if (couldBecomeAction(frag, opts) && !isDemotingReply(frag, ev, opts)) { hold = i; break; }
  }
  let upTo = hold < 0 ? s.length : cut + 1 + hold;
  // A trailing '/reply #5' with no text yet may continue on the line below: hold it too.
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
 * Execute-time containment check for a file a being names (/media, /group photo): `path` inside
 * `convDir`, present, and still inside after links are followed. { ok: true, path } or
 * { ok: false, reason }; the reason never names the host path, since the being sees it.
 */
export function confinedFile(convDir, path) {
  if (!convDir) return { ok: false, reason: 'no conversation dir — skipped' };
  const abs = resolvePath(convDir, path);
  const escapes = (rel) => rel === '' || rel.startsWith('..') || isAbsolute(rel);
  // The resolved path must stay inside convDir.
  if (escapes(relPath(convDir, abs))) return { ok: false, reason: `"${path}" escapes the conversation dir — rejected (fail-closed)` };
  let real;
  try { real = realpathSync.native(abs); } catch { return { ok: false, reason: `file not found "${path}" in the conversation dir — skipped` }; }
  // And its real path: a boxed being can plant a junction, and the spine reads as the operator.
  if (escapes(relPath(realpathSync.native(convDir), real))) return { ok: false, reason: `"${path}" leaves the conversation dir through a link — rejected (fail-closed)` };
  return { ok: true, path: abs };
}

/**
 * The executor: .parse (the pure split) and .execute (run the actions, confined and logged).
 */
// bridgeOf: (being, chatId) => Bridge, else `bridge`. limbs = { book, email, group, msg, question, ban },
// each (action, ev, being) -> { outcome, detail }; actionsOf(being) -> that agent's `actions` list;
// wake = spine.wakeOnBackground, which returns an outcome to the being as a turn.
// onUndeliverable({ being, chatId, what, reason }): a limb that said nothing anywhere.
export function createReplyActions({ bridge, bridgeOf = null, peerMouth = null, onReacted = null, onPosted = null, bodyEmojiOf = () => null, labelOf = () => null, resolveConvDir = async () => null, askAdvice = null, resolveMsgId = null, limbs = {}, actionsOf = () => null, handlesOf = () => null, wake = null, onUndeliverable = async () => {}, ffmpegCommand = null, transcode = transcodeToOpus, onLog = () => {} } = {}) {
  if (!bridge) throw new Error('createReplyActions: bridge is required');
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onReacted, onLog });
  const lost = async (out, ev, being, what, why = null) => {
    try { await onUndeliverable({ being, chatId: ev.chatId, what, reason: why ?? out.bridge.sendFailure?.(ev.chatId) ?? 'the send returned nothing' }); }
    catch (e) { onLog(`${what}: could not report the loss — ${e?.message ?? e}`); }
  };
  // Every limb resolves its connection by being and chat: the being's mouth may not hold this
  // chat. Ids are the ear's, so a mouth is given its target by content (`keyOf`, a thunk). All
  // output goes through the mouth, and the account that said a line is the one that edits it.
  // No advice channel wired → log and drop.
  const _askAdvice = askAdvice ?? (async ({ question } = {}) => { onLog(`ask: no advice channel wired — dropped (fail-closed): ${JSON.stringify(String(question ?? '').slice(0, 120))}`); return false; });

  // WhatsApp rejects WAV: a .wav leaves as Opus/ogg, made in a temp dir.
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

  // Tell onPosted what landed; `via` is the room it was said in when that is not this chat's connection.
  const posted = (said, out, ev, being, text) => {
    if (said) onPosted?.({ being, ev, text, id: said.r.confirmedId, via: said.on === out.bridge && said.room === ev.chatId ? null : { bridge: said.on, chatId: said.room } });
  };

  // `confineEv`: the conversation whose folder holds the file, when that is not the chat it is said to.
  async function runMedia(a, ev, being, confineEv = null) {
    const f = confinedFile(await resolveConvDir(confineEv ?? ev), a.path);
    if (!f.ok) { onLog(`media: ${f.reason} (${ev.surface}/${ev.chatId})`); await lost(outbound(being, ev.chatId), ev, being, `/media ${a.path}`, f.reason); return false; }
    // No target to key: `say` posts it as this being's line.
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

  // /book, /email, /group. The wake is not awaited: this turn holds the FIFO the wake queues on.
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

  // Returns whether the limb landed, so the transcript records what it did.
  async function runOne(a, ev, being, confineEv = null) {
    // The being names a target by its shown id; the platform is told its own.
    if (a.targetId != null && resolveMsgId) {
      const pid = resolveMsgId(ev.chatId, a.targetId);
      if (pid == null) { onLog(`${a.type}: #${a.targetId} is not a message this chat knows — dropped`); await lost(outbound(being, ev.chatId), ev, being, `/${a.type} #${a.targetId}`, 'no such message id in this chat'); return false; }
      a = { ...a, targetId: pid, shownId: a.targetId };
    }
    const shown = a.shownId ?? a.targetId;
    switch (a.type) {
      case 'react': {
        // The key is read off the ear's copy, only when a mouth will place it.
        const out = outbound(being, ev.chatId);
        // No mouth on this node: the only account is the operator's, so the reaction is said as a
        // quoted line "👌 (E)". No being in its frame, so its echo wakes nobody.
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
        // Quoting the speaking account's own copy of the target.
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
        // Fails closed inside _askAdvice.
        const ok = await _askAdvice({ ev, question: a.question, being });
        if (!ok) onLog(`ask: not delivered (no advice channel or post failed): ${JSON.stringify(String(a.question).slice(0, 120))}`);
        return !!ok;
      }
      case 'media': return runMedia(a, ev, being, confineEv);
      case 'question': {
        // Boot's limb posts it as a quote-reply and files the ask.
        if (!limbs?.question) { onLog(`question: no question limb wired — dropped (fail-closed)`); return false; }
        const ok = !!(await limbs.question(a, ev, being));
        if (!ok) await lost(outbound(being, ev.chatId), ev, being, `/question #${shown}`);
        return ok;
      }
      case 'msg': {
        // Boot's limb asks the operator first unless msg_approval is false, and says its own
        // refusals. Not gated by agents.<being>.actions.
        if (!limbs?.msg) { onLog(`msg: no msg limb wired — dropped (fail-closed)`); return false; }
        return !!(await limbs.msg(a, ev, being));
      }
      case 'book':
      case 'email':
      case 'group': return runGated(a, ev, being);
      case 'ban': {
        // Enabled per agent; no wake turn (a silent being has no chat to answer in).
        if (!(actionsOf(being) ?? []).includes?.('ban')) { onLog(`ban: not enabled for ${being} (agents.${being}.actions) — refused`); return false; }
        if (!limbs?.ban) { onLog('ban: no ban limb wired — dropped (fail-closed)'); return false; }
        const r = await limbs.ban(a, ev, being);
        a.outcome = r?.outcome ?? 'failed';
        return a.outcome === 'banned';
      }
      case 'edit': {
        // The being's speaking account edits its own copy, and only if that account sent it
        // (an unidentified copy is a null id: refused).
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

  // `opts.being` → that being's handles, which switches /msg on.
  const withHandles = (opts) => {
    if (opts?.handles || opts?.being == null) return opts;
    const handles = handlesOf(opts.being);
    return Array.isArray(handles) ? { ...opts, handles: handles.map((h) => String(h).toLowerCase()) } : opts;
  };

  const withResolve = (opts) => (resolveMsgId ? { ...opts, resolveId: resolveMsgId } : opts);

  return {
    parse: (text, ev, opts) => parseReplyActions(text, ev, withResolve(withHandles(opts))),
    // What a partial may show.
    partialProse: (partial, ev, opts) => partialProse(partial, ev, withResolve(withHandles(opts))),
    /**
     * Run the parsed actions; `stripped` lines are only logged. Errors go to onLog, so a bad limb
     * never crashes the turn. Returns { ran }: the actions that landed, in order.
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
