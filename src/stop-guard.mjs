// What STOP means on this node: the kill switch (the EGPT_HOME/STOP file) and the bot-to-bot
// loop counter. The spine calls it at its one prompt chokepoint (handleFast), so a paused
// channel never reaches a brain.
//
// The whole vocabulary is STOP, RESUME, RESUME ALL, plus the configurable kill phrase.
//   STOP writes the STOP file and takes the service down. It counts only in the Self chat (the
//   spine's gate); elsewhere it is ordinary text. "STOP ALL" is ordinary text.
//   RESUME / RESUME ALL clear the loop guard's channel pauses, in any chat.
//
// The loop guard pauses a channel on either a rate of non-human turns or a repeated line; new
// things said by bots are welcome. A human turn resets both. "Human" is decided by provenance,
// never display name, and this node's own echo is not a turn at all.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EGPT_HOME } from './egpt-home.mjs';
import { hasNodeSignature, stripNodeSignature, stripRenderedNodeSignature } from './node-signature.mjs';
import { THINKING, QUEUED, LIVE_TICK_SUFFIX } from './spine/sender.mjs';
import { shortChatId } from './bridges/chat-id.mjs';
import { BEING_STAMP } from './bridges/persona-wrap.mjs';

// A chat paused on every surface (the send-rate trip knows only the chat id). blocked() matches
// either key.
export const anyChannel = (chatId) => `*:${shortChatId(chatId)}`;
const anyOf = (channel) => anyChannel(String(channel).slice(String(channel).indexOf(':') + 1));

// The pause notice, said in the paused chat.
export const pauseNotice = (why) => `⏸️ egpt paused this chat — ${why}.\nSay \`resume\` here to let it speak again, or \`resume all\` to clear every paused chat.`;

// The kill switch is this file, in the profile root so `ls` shows a stopped node. The file is
// the only state: deleting it is the whole recovery.
export const STOP_FILE = join(EGPT_HOME, 'STOP');

// Checked at boot and on every spine tick. Never throws.
export function stopFilePresent(file = STOP_FILE) {
  try { return existsSync(file); } catch { return false; }
}

// The file explains itself: a halted node has no chat to do it in. Never clobbers an existing
// one. Returns whether it wrote.
export function writeStopFile({ reason = 'STOP', who = 'unknown', where = 'unknown', at = new Date().toISOString() } = {}, file = STOP_FILE) {
  if (existsSync(file)) return false;
  writeFileSync(file, [
    'egpt is STOPPED.',
    '',
    `reason: ${reason}`,
    `who:    ${who}`,
    `where:  ${where}`,
    `when:   ${at}`,
    '',
    'This node refuses to start while this file exists, and a running node halts on its',
    `next tick. Delete this file to let egpt start again:  rm ${file}`,
    '',
  ].join('\n'), 'utf8');
  return true;
}

// 'stop' | 'resume' | 'resume_all' | null. The whole message must be the word; only trailing
// '.', '!' and space are tolerated, so an emphatic "STOP!" still works.
export function parseStopWord(text) {
  const t = String(text ?? '').trim().toLowerCase().replace(/[.!\s]+$/, '');
  if (t === 'stop') return 'stop';
  if (t === 'resume all' || t === 'resumeall') return 'resume_all';
  if (t === 'resume') return 'resume';
  return null;
}

// The kill phrase (config stop_phrase). Unlike STOP it counts in any chat. Same whole-message
// rule, also spacing-insensitive. '' = off.
export const STOP_PHRASE = 'EGPT STOP';
const foldPhrase = (s) => String(s ?? '').trim().toLowerCase().replace(/[.!\s]+$/, '').replace(/\s+/g, ' ');
export function isStopPhrase(text, phrase = STOP_PHRASE) {
  const want = foldPhrase(phrase ?? STOP_PHRASE);
  return want !== '' && foldPhrase(text) === want;
}

// The provenance gate: only a genuine inbound human message resets the loop counter or pulls the
// kill switch. Not human:
//   backlog             a replay on wake
//   fromMember 'brain'  a room brain's own reply re-fed; other members (an invited group) are people
//   fromNode != null    a spine committed this text, even an unnamed one (''). On a shared account
//                       a peer's post looks like the operator's otherwise. identity.build strips
//                       the frame from ev.body, so inside the spine this field is what fires
//   node signature      the same test for raw text; only the frame, not any invisible character
//   envelope / our send relay traffic or our own message re-entering
export function isHumanTurn(ev, { isEnvelope = () => false, wasSentByUs = () => false } = {}) {
  if (!ev || ev.backlog) return false;
  if (ev.fromMember?.kind === 'brain') return false;
  if (ev.fromNode != null) return false;
  if (hasNodeSignature(ev.body)) return false;
  if (isEnvelope(ev)) return false;
  if (wasSentByUs(ev)) return false;
  return true;
}

// 'human' resets the count. 'echo' is this node's own output coming back (by send id or own
// frame): it neither counts nor resets. 'being' is another machine's turn and counts.
// `fromThisNode` is injected; absent, no frame counts as ours.
export function turnKind(ev, { isEnvelope = () => false, wasSentByUs = () => false, fromThisNode = () => false } = {}) {
  if (isHumanTurn(ev, { isEnvelope, wasSentByUs })) return 'human';
  if (wasSentByUs(ev) || fromThisNode(ev)) return 'echo';
  return 'being';
}

/**
 * The comparable line of a body: node signature (raw and rendered) and being stamp removed,
 * whitespace collapsed, so the same sentence from two nodes or beings is one line. Do not fold
 * more (emoji, punctuation, case): that could pause a live conversation. '' for no text or for
 * a status placeholder.
 */
export function normalizeLine(text) {
  const line = stripRenderedNodeSignature(stripNodeSignature(String(text ?? '')))
    .replace(BEING_STAMP, '')
    .trim()
    .replace(/\s+/g, ' ');
  return isStatusLine(line) ? '' : line;
}

// sender.mjs's THINKING / QUEUED placeholders, with any pulse tick, alone or with only signature
// decoration (no letter or digit): a turn's ack, not something said.
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const STATUS = new RegExp(`(?:${[THINKING, QUEUED('\0')].map(escRe).join('|').replace('\0', '\\d+')})(?:${LIVE_TICK_SUFFIX})?`, 'u');
const isStatusLine = (line) => STATUS.test(line) && !/[\p{L}\p{N}]/u.test(line.replace(STATUS, ''));

const clip = (s, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Why the recent non-human turns are a repeat (one author's line `reps` times, or A,B,A,B), or
// null. The reason names the text, for the channel notice.
function repeatReason(entries, reps, windowMin) {
  if (!(reps > 1)) return null;
  const lines = entries.filter((e) => e.line);
  const seen = new Map();
  for (const e of lines) {
    const k = `${e.author.length}:${e.author}${e.line}`;   // length-prefixed: author and line cannot run together
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    if (n >= reps) return `the same line ${n}× in ${windowMin} min: “${clip(e.line)}”`;
  }
  if (lines.length >= 4) {
    const [a, b, c, d] = lines.slice(-4).map((e) => e.line);
    if (a === c && b === d && a !== b) return `two lines alternating in ${windowMin} min: “${clip(a, 40)}” ↔ “${clip(b, 40)}”`;
  }
  return null;
}

// turns: non-human turns within `window` minutes that pause a channel (<= 0: the whole guard is
// off, repetition too; warns once two below). window <= 0: consecutive count. repeats: times a
// line may repeat within repeatWindow minutes. A conversation's { turns, window } override wins.
export function createStopGuard({ turns = 6, window = 2, repeats = 3, repeatWindow = 10, now = Date.now, onLog = () => {} } = {}) {
  const counts = new Map();           // channel -> [{ t, line, author }] recent non-human turns
  const stoppedChannels = new Set();  // channels the loop guard auto-stopped
  const reasons = new Map();          // channel -> why it was auto-stopped

  const blocked = (channel) => stoppedChannels.has(channel) || stoppedChannels.has(anyOf(channel));

  const limitsOf = (override) => ({
    hard: Number.isFinite(override?.turns) ? override.turns : turns,
    windowMin: Number.isFinite(override?.window) ? override.window : window,
  });

  return {
    blocked,

    // Resets the count; does not clear an active stop, only RESUME does.
    noteHuman(channel) { counts.set(channel, []); },

    // Another's machine turn, never our own echo. A '…' silence also takes a rate slot but has no
    // line. `override` is { turns?, window? } or null; `turn` is { body, author } for the
    // repetition check. Returns 'stop', 'warn' once at the soft limit, or 'none'.
    noteBeing(channel, override = null, { body = '', author = '' } = {}) {
      const { hard, windowMin } = limitsOf(override);
      if (!(hard > 0)) return 'none';
      const soft = Math.max(1, hard - 2);
      const t = now();
      // Kept for the longer of the two windows, so a short rate window cannot blind repetition.
      const keepMs = windowMin > 0 ? Math.max(windowMin, repeats > 1 ? repeatWindow : 0) * 60_000 : Infinity;
      const arr = (counts.get(channel) || []).filter((e) => t - e.t < keepMs);
      arr.push({ t, line: normalizeLine(body), author: String(author ?? '') });
      counts.set(channel, arr);

      const rep = repeatReason(arr.filter((e) => t - e.t < repeatWindow * 60_000), repeats, repeatWindow);
      if (rep) { reasons.set(channel, rep); return 'stop'; }

      const n = windowMin > 0 ? arr.filter((e) => t - e.t < windowMin * 60_000).length : arr.length;
      if (n >= hard) {
        reasons.set(channel, windowMin > 0 ? `${n} non-human turns in ${windowMin} min` : `${n} consecutive non-human turns`);
        return 'stop';
      }
      if (n === soft) return 'warn';
      return 'none';
    },

    // Over the node's own window; ignores per-conversation overrides.
    countOf(channel) {
      const t = now();
      const arr = counts.get(channel) || [];
      return window > 0 ? arr.filter((e) => t - e.t < window * 60_000).length : arr.length;
    },

    reasonOf(channel) { return reasons.get(channel) ?? 'a loop'; },

    stopChannel(channel) { if (channel != null) { stoppedChannels.add(channel); onLog(`STOP ${channel}`); } },
    resumeChannel(channel) { stoppedChannels.delete(channel); stoppedChannels.delete(anyOf(channel)); counts.set(channel, []); reasons.delete(channel); onLog(`RESUME ${channel}`); },
    resumeAll() { stoppedChannels.clear(); counts.clear(); reasons.clear(); onLog('RESUME ALL'); },

    // Only RESUME words: STOP is the kill switch and never arrives here.
    applyControl(word, channel) {
      if (word === 'resume_all') this.resumeAll();
      else if (word === 'resume') this.resumeChannel(channel);
    },

    status() { return { stoppedChannels: [...stoppedChannels], counts: Object.fromEntries([...counts].map(([k, v]) => [k, v.length])) }; },
  };
}
