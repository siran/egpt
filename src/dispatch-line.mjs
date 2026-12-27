// The line every brain reads for an inbound message, one formatter for all surfaces:
//
//   Sender@[chatname].{node} (HH:MM): body
//
// `{node}` is the surface the message arrived through ('wa', 'kg', 'chrome'). HH:MM is in the
// node's `default_time_zone`, else UTC.

import { stripInvisible } from './invisible.mjs';

// A surface tag puts the node first ('wa.<jid>') or last ('<slug>.wa', 'status.wa'), or is bare
// ('kg'). Only a fallback: callers should pass { chatName, node }.
export function splitSurfaceTag(surface) {
  const s = String(surface ?? '').trim();
  if (!s) return { name: '', node: '' };
  const segs = s.split('.').filter(Boolean);
  if (segs.length <= 1) return { name: '', node: segs[0] ?? '' };
  if (segs[0] === 'wa') return { name: segs.slice(1).join('.'), node: 'wa' };
  return { name: segs.slice(0, -1).join('.'), node: segs[segs.length - 1] };
}

// HH:MM in `timeZone`, UTC when unset or rejected by Intl. Never throws.
export function hhmm(ts, timeZone) {
  const d = new Date(ts ?? Date.now());
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-GB', { timeZone, hour12: false, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(d);
    } catch { /* invalid zone: UTC below */ }
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

// "[ 2026-09-01 ]", its own block where the day changes (lines carry no date). Deliberately not
// an entry shape (no `@[`, no time), so no reader takes it for a message or speaker. Same clock
// rules as hhmm.
export function dayBoundary(ts, timeZone) {
  const d = new Date(ts ?? Date.now());
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      const at = (t) => parts.find((p) => p.type === t)?.value ?? '';
      const y = at('year'), m = at('month'), day = at('day');
      if (y && m && day) return `[ ${y}-${m}-${day} ]`;
    } catch { /* invalid zone: UTC below */ }
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `[ ${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ]`;
}

// Exact shape only: a false positive would truncate a message body.
const _DAY_BOUNDARY_RE = /^\[\s*\d{4}-\d{2}-\d{2}\s*\]$/;
export function isDayBoundary(line) { return _DAY_BOUNDARY_RE.test(String(line ?? '').trim()); }

// Opens the body (after any `[re #<id>] `) of an operator line written in the app and posted by the bot; transcript-log strips it.
export const VIA_APP_MARK = '(from the app, posted by the bot) ';

export function formatDispatchLine({ senderName, chatName, node, surface, body, ts, msgId, replyToId, stageDirection = false, viaApp = false, timeZone = null } = {}) {
  const tstr = hhmm(ts, timeZone);
  const sender = (senderName != null && String(senderName).trim()) ? String(senderName).trim() : 'someone';
  // Explicit { chatName, node } win; the surface tag is only a fallback source.
  const fromSurface = splitSurfaceTag(surface);
  const nd = (node != null && String(node).trim()) ? String(node).trim() : (fromSurface.node || 'wa');
  const nm = (chatName != null && String(chatName).trim()) ? String(chatName).trim() : (fromSurface.name || nd);
  // A reaction, edit or delete is an event, not speech: outer brackets, and no #id (the body
  // names its target).
  if (stageDirection) return `[ ${sender}@[${nm}].${nd} (${tstr}): ${body ?? ''} ]`;
  const idTag = (msgId != null && String(msgId).trim()) ? ` #${String(msgId).trim()}` : '';
  // The reply reference opens the body as `[re #<id>] `, so every head has one shape;
  // transcript-log strips it back off.
  const replyRef = (replyToId != null && String(replyToId).trim()) ? `[re #${String(replyToId).trim()}] ` : '';
  return `${sender}@[${nm}].${nd} (${tstr})${idTag}: ${replyRef}${viaApp ? VIA_APP_MARK : ''}${body ?? ''}`;
}

// Body of a reaction stage direction: `reacted 👍 to #<id> "<snippet>"`.
export function reactionAction({ emoji, targetId, snippet } = {}) {
  const e = String(emoji ?? '').trim() || '❓';
  const id = String(targetId ?? '').trim();
  const snip = String(snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return `reacted ${e} to #${id}${snip ? ` "${snip}"` : ''}`;
}
// The emoji of such a body, else null.
export function reactionEmoji(body) { return /^reacted (\S+) to #/.exec(String(body ?? ''))?.[1] ?? null; }

// Body of an edit: old and new on two diff lines, untruncated so a late change stays visible.
// The original line stays in the transcript.
export function editAction({ targetId, oldText, newText } = {}) {
  const id = String(targetId ?? '').trim();
  const o = String(oldText ?? '').replace(/\s+/g, ' ').trim();
  const n = String(newText ?? '').replace(/\s+/g, ' ').trim();
  return `edited #${id}\n    - ${o}\n    + ${n}`;
}

// The new (`+`) text of such a body, else null. Classifiers read this side.
export function editNewText(body) {
  const m = /^edited #\S+\n {4}- [^\n]*\n {4}\+ ([^\n]*)$/.exec(String(body ?? ''));
  return m ? m[1] : null;
}

// Body of a deletion: `deleted #<id> "<snippet>"`; the original line stays.
export function deletionAction({ targetId, snippet } = {}) {
  const id = String(targetId ?? '').trim();
  const snip = String(snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return `deleted #${id}${snip ? ` "${snip}"` : ''}`;
}

// Body for an action the being performed from inside its reply (/react, /reply, …), so the
// transcript records it as an event. Ids are this node's own (Beeper ids are per account).
export function limbAction(action = {}) {
  const snip = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const id = String(action?.targetId ?? '').trim();
  switch (action?.type) {
    case 'react': return reactionAction({ emoji: action.emoji, targetId: id });
    case 'reply': return `replied to #${id}${snip(action.text) ? ` "${snip(action.text)}"` : ''}`;
    case 'edit': return `edited #${id}${snip(action.text) ? ` → "${snip(action.text)}"` : ''}`;
    case 'media': return `sent media ${snip(action.path)}${snip(action.caption) ? ` "${snip(action.caption)}"` : ''}`;
    case 'ask': return `asked the advice channel${snip(action.question) ? ` "${snip(action.question)}"` : ''}`;
    case 'book': return `/book ${action.date ?? '?'} ${action.time ?? '?'}${snip(action.summary) ? ` "${snip(action.summary)}"` : ''} → ${action.outcome ?? '?'}`;
    case 'email': return `/email${snip(action.text) ? ` "${snip(action.text)}"` : ''} → ${action.outcome ?? '?'}`;
    case 'group': return `/group ${action.what}${snip(action.value) ? ` "${snip(action.value)}"` : ''} → ${action.outcome ?? '?'}`;
    default: return null;   // unknown action: the raw reply line already holds it
  }
}

// A being's post with the id its chat gave it, written once delivered. For the app; never part of
// a prompt.
export const postedAction = ({ id, text } = {}) => `posted #${id} "${[...String(text ?? '').replace(/\s+/g, ' ').trim()].slice(0, 60).join('').trimEnd()}"`;
export const POSTED = /^posted #(\S+) "(.*)"$/;
export const isPostedEntry = (block) => /^\[ [^\n]*\(\d{1,2}:\d{2}\): posted #\S+ "[^\n]*" \]$/.test(block);

// sender.mjs stamps this on every intermediate frame of a streaming reply, never on the final
// text.
export const LIVE_FRAME_MARK = '⏳';

// The reply placeholders and tick counter, defined beside the recogniser so they cannot drift.
export const THINKING = `${LIVE_FRAME_MARK} Thinking…`;   // NOT a lone emoji (some clients render it oversized)
// Must differ from THINKING and between queue positions: the bridge finds a placeholder's id by
// matching identical text.
export const QUEUED = (ahead) => `${LIVE_FRAME_MARK} Queued (${ahead} ahead)…`;
export const STILL_THINKING = `${LIVE_FRAME_MARK} still thinking…`;
// Pulse n shows LIVE_TICKS[n % 2] on every live message.
export const LIVE_TICKS = ['⤴️', '↪️'];
// What liveFrame appends to its base, as a regex source.
export const LIVE_TICK_SUFFIX = ` (?:${LIVE_TICKS.join('|')}) \\d+(?:s|m\\d{2}s|h\\d{2}m)`;

// Is this a message still being written (transient), not history? A peer's streaming reply
// reaches this node as a series of edits. The test is our own marker, so a human's edit is never
// caught. Marked means opening with a placeholder (after the being's stamp) or ending with ⏳,
// then at most the tick and the node signature; quoting ⏳ mid-sentence does not count. Takes an
// edit body (reads the `+` side only) or plain text.
const _escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const _OPENS = new RegExp(`^(?:[^:：]{0,60}[:：]\\s*)?(?:${[THINKING, QUEUED('\0'), STILL_THINKING].map(_escRe).join('|').replace('\0', '\\d+')})`, 'u');
const _ENDS = new RegExp(`${LIVE_FRAME_MARK}\\uFE0F?(?:${LIVE_TICK_SUFFIX})?(?:\\s*[^\\s\\w\\p{P}]{1,4})?$`, 'u');
export function isLiveStreamFrame(body) {
  const t = stripInvisible(editNewText(body) ?? String(body ?? '')).replace(/\s+/g, ' ').trim();
  return _OPENS.test(t) || _ENDS.test(t);
}

// What `after` added to `before`: the middle of `after` between their common prefix and suffix.
// Not startsWith(): a live frame is wrapped in a bridge signature and ends with ⏳, and no
// signature format may be assumed. A shrink gives ''; a rewrite gives the new text whole.
// Prefix is scanned before suffix, or the suffix over-matches into content. On wrapped frames a
// space can shift by one token.
const _isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const _isLow = (c) => c >= 0xdc00 && c <= 0xdfff;
// p = common prefix length, s = common suffix length, never overlapping: added is
// b.slice(p, b.length - s), taken back is a.slice(p, a.length - s).
function _scan(a, b) {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  // Never split a surrogate pair (signatures are emoji).
  if (p > 0 && _isHigh(a.charCodeAt(p - 1))) p--;
  if (s > 0 && _isLow(b.charCodeAt(b.length - s))) s--;
  return { p, s };
}
export function streamIncrement(before, after) {
  const a = String(before ?? ''), b = String(after ?? '');
  if (a === b) return '';
  const { p, s } = _scan(a, b);
  const inc = b.slice(p, b.length - s);
  // Nothing in common: a rewrite, so start a new line.
  return (p === 0 && a && inc) ? `\n${inc}` : inc;
}

// What `before` had that `after` does not keep; '' for a pure append. A streaming reply mostly
// appends, so this records only what the model took back.
export function streamRetraction(before, after) {
  const a = String(before ?? ''), b = String(after ?? '');
  if (a === b) return '';
  const { p, s } = _scan(a, b);
  return a.slice(p, a.length - s);
}

// What one frame adds to the record: the retracted text first, flattened on a `    - ` line (a
// blank line would split the block), then the replacement.
export function streamRecord(before, after) {
  const inc = streamIncrement(before, after);
  const back = streamRetraction(before, after).replace(/\s+/g, ' ').trim();
  if (!back) return inc;
  return `\n    - ${back}\n${inc.startsWith('\n') ? inc.slice(1) : inc}`;
}

// ⏳ comes off both sides first: it moves on every frame and would be recorded as model text.
const _MARK_RE = new RegExp(LIVE_FRAME_MARK, 'g');
const _demark = (s) => s.replace(_MARK_RE, '').replace(/\s+/g, ' ');
function _frameSides(editBody) {
  const lines = String(editBody ?? '').split('\n');
  const side = (mark) => { const l = lines.find((x) => x.startsWith(mark)); return l == null ? '' : _demark(l.slice(mark.length)); };
  return { minus: side('    - '), plus: side('    + ') };
}
// streamRecord for an observed peer's live-frame edit body.
export function liveFrameRecord(editBody) {
  const { minus, plus } = _frameSides(editBody);
  return streamRecord(minus, plus);
}
