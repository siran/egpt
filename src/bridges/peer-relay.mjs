// peer-relay.mjs — is this line of a PEER node's bot, in the group the peer entry names, the operator's turn there?
// (limbs.telegram.<connection>.peers). A leaf: the Telegram limb asks it of every line; the router reads the answer.
//
// The peer's bot posts an open connector's visitors as "🤖 <name>: <words>" (room-relay fanOut → memberSender) and a being's reply as
// "<emoji> <Being>: <words>", the reply a Telegram reply to that visitor post (room-relay fanOutReply). The sender id is Telegram's own
// word on who posted; the operator's name is reserved at the peer's connector, so no visitor can sign in as it, and the peer refuses
// ':' in names and shows none (mcp.mjs), so the label ends at the FIRST colon. Evidence, never a mark text can make:
//   operator — the post is the peer's "🤖 <operator_name>: …", at the very start, not a reply (a continuation of a long post is one:
//              telegram.mjs send), the label equal to the operator's name folded WHOLE (Cyrillic look-alikes differ);
//   being    — the post is a being of `beings` ("<emoji> <Being>: …") replying to such an operator post of the same bot, which still
//              holds his words (a parent without them, or cut, is no evidence).
//   friend   — an entry of `friends` (another person's node; bot, node, chat, beings, wake): the beings it lists speak for themselves. Any
//              settled post of that bot in that group, reply or not, whose stamp label is one of them, with words after it. No operator words are claimed.
//   invoked  — an entry with operator_only: true, for a peer whose beings only the operator can invoke (a signed-in connector): any post
//              of that bot in that group, no reply, that OPENS with a wake name. No proof of his words; the post says nothing of who wrote it.
// A line still being written (⏳) is no evidence. Anything missing or unknown: null, and the line stays what it was.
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

/** One post of a friend's bot, whichever copy brings it (Bot API or Beeper): chat, bot, Telegram's own date in seconds, the stamp's label; a file adds its name and size. */
export const friendPostKey = (chatId, userId, dateS, text, file = null) => `${chatId}#${userId}@${dateS}/${foldName(BEING_HEAD.exec(String(text ?? ''))?.[1] ?? '')}${file ? `|${file.name ?? ''}:${file.size ?? ''}` : ''}`;

/** The words after the operator's head ("🤖 <name>: …", or the bare "🤖 <name>" a caption can be), or null when the head is not his. */
export const operatorHeadOf = (peer, text) => {
  const t = String(text ?? '');
  const m = /^🤖 ([^:：\n]{1,60})(?:[:：][ \t]*|$)/u.exec(t);
  return m && foldName(peer.operator_name) && foldName(m[1]) === foldName(peer.operator_name) ? t.slice(m[0].length).trim() : null;
};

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
