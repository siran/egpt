// Per-chat auto mode: whether the residents receive a chat's messages, and when they reply.
// An unconfigured chat is 'mention'.
//
//   on             receive everything; reply per personality
//   auto           gates like 'on'; the being acts in the operator's role there (that instruction
//                  layer is config/skeletons/auto-mode.md, not here). Per-conversation opt-in only
//   mute           recorded, but no turn at all, not even for a handle call or a send_to_egpt
//   mention-direct reply when @e is at the start, or on a reply to E
//   mention        reply when @e appears anywhere, or on a reply to E
//   accum          gates like 'mention'; the prompt also carries everything recorded since this
//                  being's last turn. It changes the prompt only, never when a turn runs
//   off            not received; @e is ignored
//
// Keep this module pure and browser-safe (no config, env or IO): a test pins its one import.
import { VOICE_MARK } from './incoming-media.mjs';

export const AUTO_MODES = ['on', 'auto', 'mute', 'mention-direct', 'mention', 'accum', 'off'];
export const DEFAULT_AUTO_MODE = 'mention';

export function isAutoMode(m) { return AUTO_MODES.includes(String(m)); }

// 'mute' is recorded but never runs a turn.
export function receives(mode) { return mode !== 'off'; }

// The one matcher for "this text addresses <token>", for wake words and the agent registry.
// Returns [{ token, atStart }] in text order. A hit is not glued to a letter, digit, '_' or '-'
// (so not "me@e.com" or "@egpt-bot"); a dot is a boundary, so "@don.do" hits `don`. Longest token
// wins; code regions are ignored.
//
// The '@' is optional for a token that opens the message ("d, hi", not "donde"), never
// mid-sentence. So "don Pedro..." wakes `don`: accepted, do not add a word list or heuristic.
const _escapeWake = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The boundary is Unicode-aware: with ASCII \w, "dónde" would wake `d`. In the class, `-` must
// stay last: under the `u` flag, elsewhere it is a syntax error.
const _NOT_GLUED_BASE = '(?![\\p{L}\\p{N}_-])';
// Also not before an apostrophe plus letter, so "don't" does not wake `don`.
const _NOT_GLUED = _NOT_GLUED_BASE + "(?!['’][\\p{L}])";
// addressWithoutAt: false turns off the bare (no '@') form. It is config
// dispatch.address_without_at, passed in by the caller.
export function mentionHits(text, tokens, { addressWithoutAt = true } = {}) {
  const t = stripCode(String(text ?? '')).replace(/^\s+/, '');
  const list = [...new Set((Array.isArray(tokens) ? tokens : []).map((w) => String(w).toLowerCase()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (!list.length) return [];
  const alt = list.map(_escapeWake).join('|');
  const bare = addressWithoutAt ? t.match(new RegExp(`^(${alt})${_NOT_GLUED}`, 'iu')) : null;
  const hits = bare ? [{ token: bare[1].toLowerCase(), atStart: true }] : [];
  if (!t.includes('@')) return hits;
  const re = new RegExp(`(?:^|\\s)@(${alt})${_NOT_GLUED}`, 'giu');
  return hits.concat([...t.matchAll(re)].map((m) => ({ token: m[1].toLowerCase(), atStart: m.index === 0 })));
}
// Removes the opening address (the token the matcher resolved, with or without '@') from the
// trigger handed to the model; the transcript keeps the raw text. "e hi" → "hi", a bare handle →
// ''. Only the handle and following space come off, a comma stays. The voice marker is kept in
// front. Unchanged when the raw text does not open with the token (e.g. behind a code fence).
export function withoutAddress(text, token) {
  const t = String(text ?? '');
  const w = String(token ?? '');
  if (!w) return t;
  const mark = t.match(VOICE_MARK)?.[0] ?? '';
  const rest = t.slice(mark.length);
  const m = rest.match(new RegExp(`^\\s*@?${_escapeWake(w)}${_NOT_GLUED}\\s*`, 'iu'));
  return m ? mark + rest.slice(m[0].length) : t;
}
// Code must never wake anyone (a fenced /status output quotes "@e"). Each region becomes a space
// so tokens do not glue; an unclosed one runs to the end. A backtick run of any length closes on
// a run of the same length. A plain scan, not a regex: it runs on every inbound message and must
// stay linear.
function stripCode(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] !== '`') {
      out += text[i++];
      continue;
    }
    let j = i;
    while (j < n && text[j] === '`') j++;
    const runLen = j - i;
    let k = j;
    let closed = false;
    while (k < n) {
      if (text[k] === '`') {
        let m = k;
        while (m < n && text[m] === '`') m++;
        if (m - k === runLen) { k = m; closed = true; break; }
        k = m;                          // a run of a different length is not a closer
      } else {
        k++;
      }
    }
    out += ' ';
    i = closed ? k : n;
  }
  return out;
}
// Does this text address any being on this node? `wakeWords` is the whole wake set (no list,
// nothing matches). `opts` goes to mentionHits. `opts.voiceWake` is the spoken names, passed only
// for a voice note: they count only at the start of the transcript (after the voice marker) and
// then set both flags.
export function mentionStatus(text, wakeWords, opts) {
  const { voiceWake, ...matchOpts } = opts || {};
  const hits = mentionHits(text, Array.isArray(wakeWords) ? wakeWords : [], matchOpts);
  const spoken = mentionHits(String(text ?? '').replace(VOICE_MARK, ''), voiceWake, matchOpts).some((h) => h.atStart);
  return { atEAnywhere: hits.length > 0 || spoken, atEStart: hits.some((h) => h.atStart) || spoken };
}

// Given the mode and the trigger's mention status, may the reply be sent? (The being may still be
// invoked for context when not.)
export function replyAllowed(mode, status = {}) {
  const { atEStart = false, atEAnywhere = false, replyToBot = false } = status;
  switch (mode) {
    case 'on':
    case 'auto':           return true;            // silence ('…') is still dropped downstream
    case 'mute':
    case 'off':            return false;
    case 'mention-direct': return atEStart   || replyToBot;
    case 'accum':                                  // changes the prompt, never the gate
    case 'mention':        return atEAnywhere || replyToBot;
    default:               return atEAnywhere || replyToBot;   // unknown = 'mention'
  }
}

// The last gate before a reply reaches a chat, whatever path produced it. 'mute' and 'off' never
// emit, even if a caller forgot the flag; mention modes need `replyAllowed === true` (fail
// closed). Reactions pass the same gate.
export function mayEmit(mode, { replyAllowed = undefined, isReaction = false } = {}) {
  if (mode === 'mute' || mode === 'off') return false;
  if (mode === 'on' || mode === 'auto') return true;
  return replyAllowed === true;
}

// mayEmit under the operator's global pause (`whatsapp.auto_e_paused`), which overrides
// everything, an explicit "@e" included.
export function mayEmitChat({ paused = false, mode, replyAllowed = undefined, isReaction = false } = {}) {
  if (paused) return false;
  return mayEmit(mode, { replyAllowed, isReaction });
}

// The model's deliberate silence: a non-empty run of ellipsis ("..." or "…"), distinct from an
// empty or failed reply. In 'on'/'auto' it is hidden; in mention modes it shows as a reply.
export function isDeliberateSilence(reply) {
  return /^(\.{3,}|…+)$/.test(String(reply ?? '').trim());
}

// Empty or deliberate silence. Only cosmetic, for 'on' mode: never a gating input for mute or
// mention modes.
export function isSilenceReply(reply) {
  const t = String(reply ?? '').trim();
  return t === '' || isDeliberateSilence(t);
}

