// peer-relay.mjs — is this line of a peer node's bot (limbs.telegram.<connection>.peers), in the group the
// peer entry names, the operator's turn there? The Telegram limb asks of every line; the router reads it.
//
// A peer's bot posts visitors as "🤖 <name>: <words>" and a being's reply as "<emoji> <Being>: <words>"
// replying to that post. The sender id is Telegram's; the peer reserves the operator's name and refuses
// ':' in names, so the label ends at the first colon. Evidence, never a mark text can make:
//   operator — "🤖 <operator_name>: …" or "[ <emoji> <operator_name> ] …" at the start, not a reply, the label folded whole (Cyrillic
//              look-alikes differ).
//   being    — a being of `beings` replying to such a post of the same bot that still holds the words.
//   friend   — an entry of `friends` (another person's node): any settled post stamped as a listed
//              being, with words after it. No operator words are claimed.
//   invoked  — operator_only: true (only the operator can invoke that peer's beings): a non-reply that
//              opens with a wake name. No proof of the words or of who wrote it.
// A line still being written (⏳) is no evidence; anything missing or unknown is null.
import { foldName } from './app-devices.mjs';
import { isLiveStreamFrame } from '../dispatch-line.mjs';

const OPENING_WORD = /^@?([\p{L}\p{N}_-]+)/u;
const BEING_HEAD = /^[^\p{L}\p{N}\s]{1,8} ([\p{L}\p{N}_ -]{1,40})[:：][ \t]*/u;

const listOf = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map((x) => String(x ?? '').trim()).filter(Boolean);

/** The peer entry for a bot's post in a chat, or null. A malformed entry is none. */
export function peerOf(peers, userId, chatId) {
  if (!Array.isArray(peers)) return null;
  const id = String(userId ?? '');
  return peers.find((p) => p && typeof p === 'object' && id !== '' && String(p.bot ?? '') === id && String(p.chat ?? '') === String(chatId ?? '')
    && String(p.node ?? '').trim() && (p.operator_only === true || foldName(p.operator_name)) && listOf(p.wake).length) ?? null;
}

/** The friend entry for a bot's post in a chat, marked as one, or null. */
export function friendOf(friends, userId, chatId) {
  if (!Array.isArray(friends)) return null;
  const id = String(userId ?? '');
  const f = friends.find((p) => p && typeof p === 'object' && id !== '' && String(p.bot ?? '') === id && String(p.chat ?? '') === String(chatId ?? '')
    && String(p.node ?? '').trim() && listOf(p.beings).length && listOf(p.wake).length);
  return f ? { ...f, friend: true } : null;
}

/** Key of one friend-bot post across copies (Bot API or Beeper): chat, bot, Telegram date (s), stamp label; a file adds name and size. */
export const friendPostKey = (chatId, userId, dateS, text, file = null) => `${chatId}#${userId}@${dateS}/${foldName(BEING_HEAD.exec(String(text ?? ''))?.[1] ?? '')}${file ? `|${file.name ?? ''}:${file.size ?? ''}` : ''}`;

const OPERATOR_HEADS = [/^🤖 ([^:：\n]{1,60})(?:[:：][ \t]*|$)/u, /^\[ [^\p{L}\p{N}\s[\]]{1,16} ([^\]\n]{1,60}) \](?:\s+|$)/u];
/** The words after the operator's head ("[ 🧑 <name> ] …" or "🤖 <name>: …", bare as a caption), or null when the head is not the operator's. */
export const operatorHeadOf = (peer, text) => {
  const t = String(text ?? '');
  const m = OPERATOR_HEADS.map((re) => re.exec(t)).find(Boolean);
  return m && foldName(peer.operator_name) && foldName(m[1]) === foldName(peer.operator_name) ? t.slice(m[0].length).trim() : null;
};

/** The operator's line as the bot posts it: under his emoji (limbs.app.operator_emoji), else, or with one no peer could read, under 🤖. */
export function operatorPost({ name, emoji = null }, text = '') {
  const head = emoji ? `[ ${emoji} ${name} ]` : null;
  if (head && operatorHeadOf({ operator_name: name }, head) != null) return text.trim() ? `${head} ${text}` : head;
  return text.trim() ? `🤖 ${name}: ${text}` : `🤖 ${name}`;
}

const operatorWords = (peer, text) => (isLiveStreamFrame(String(text ?? '')) ? null : operatorHeadOf(peer, text) || null);

/**
 * @param peer   peerOf's or friendOf's entry
 * @param text   the post's settled text
 * @param parent the post it replies to, { fromId, text }, or null when it is no reply
 * @returns {{ kind: 'operator'|'being'|'friend'|'invoked', node: string, wake: string[], words?: string, by?: string } | null}
 */
export function relayEvidence(peer, text, parent = null) {
  if (!peer) return null;
  const own = String(text ?? '');
  if (isLiveStreamFrame(own)) return null;
  const base = { node: String(peer.node).trim(), wake: listOf(peer.wake).map((w) => w.toLowerCase()) };
  if (peer.operator_only === true) {
    const first = OPENING_WORD.exec(own)?.[1]?.toLowerCase();
    return !parent && first && base.wake.includes(first) ? { kind: 'invoked', ...base } : null;
  }
  if (peer.friend) {
    const head = BEING_HEAD.exec(own);
    return head && own.slice(head[0].length).trim() && listOf(peer.beings).some((b) => foldName(b) === foldName(head[1])) ? { kind: 'friend', ...base, by: head[1].trim() } : null;
  }
  if (!parent) {
    const words = operatorWords(peer, own);
    return words ? { kind: 'operator', ...base, words } : null;
  }
  if (String(parent.fromId ?? '') !== String(peer.bot)) return null;
  const said = operatorWords(peer, parent.text);
  const head = BEING_HEAD.exec(own);
  if (!said || !head || !own.slice(head[0].length).trim()) return null;
  if (!listOf(peer.beings).some((b) => foldName(b) === foldName(head[1]))) return null;
  return { kind: 'being', ...base, words: said, by: head[1].trim() };
}
