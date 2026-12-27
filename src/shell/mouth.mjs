// The mouth wire: the peer-spine frames and the dial path that tells a peer from the editor. Zero
// imports, so both ends read one definition.
//
// Two spines on one machine, one Beeper account each: the primary runs the turn and the secondary
// (the mouth) says the reply. Console frames `{ text, chatId }` mean "a human said this" and RUN A
// TURN, so mouth frames carry `say` and are recognized before the console parse.
// A peer shares the console port but dials MOUTH_PATH, so it takes no seat; it passes the same
// shell-token handshake.
//
//   brain → mouth   say:'post'    { chatKey, text }       one finished line
//   brain → mouth   say:'open'    { chatKey, init }       a live reply, posting `init`
//   mouth → brain   say:'opened'  { ok, stream, chatId }
//   brain → mouth   say:'update'  { stream, text }        not answered
//   brain → mouth   say:'finish'  { stream, text }
//   brain → mouth   say:'react'   { chatKey, msgKey, timestamp, emoji }
//   mouth → brain   say:'result'  { ok, chatId }          answers post, finish and react
//
// No message id crosses the wire: `stream` is an opaque id minted by the receiver, and a message is
// named by content key and timestamp. An unserved verb is answered `bad-frame`, which the brain
// degrades on (so the two spines can be upgraded one at a time).


export const MOUTH_PATH = '/peer';

// Is this upgrade request a mouth dial? A missing req is not.
export function isMouthDial(req) { return dialsPath(req, MOUTH_PATH); }

// The one path match for every role: '/peerless' does not dial '/peer'.
export function dialsPath(req, path) {
  const url = String(req?.url ?? '');
  if (!url.startsWith(path)) return false;
  const rest = url.slice(path.length);
  return rest === '' || rest.startsWith('?') || rest.startsWith('/');
}

/**
 * "Say this verbatim in the chat this key identifies."
 * @param {object} o
 * @param {string} o.chatKey  beeper.crossAccountChatKey, not a chatId (the accounts see different rooms)
 * @param {string} o.text     the finished reply, already wrapped and signed
 */
export function sayFrame({ chatKey, text }) {
  return JSON.stringify({ say: 'post', chatKey: String(chatKey ?? ''), text: String(text ?? '') });
}

/**
 * The answer, success or refusal.
 * @param {object} r
 * @param {boolean} r.ok
 * @param {string} [r.chatId]  where the receiver posted, in its own ids
 * @param {string} [r.reason]  a reason from peer-mouth.mjs
 * @param {string} [r.detail]  for the log
 */
export function sayResultFrame({ ok, chatId = '', reason = '', detail = '' }) {
  const f = { say: 'result', ok: !!ok };
  if (chatId) f.chatId = String(chatId);
  if (reason) f.reason = String(reason);
  if (detail) f.detail = String(detail);
  return JSON.stringify(f);
}

/**
 * Open a live reply.
 * @param {object} o
 * @param {string} o.chatKey
 * @param {string} o.init  placeholder text, posted verbatim
 */
export function sayOpenFrame({ chatKey, init }) {
  return JSON.stringify({ say: 'open', chatKey: String(chatKey ?? ''), init: String(init ?? '') });
}

/** The answer to `open`: the receiver-minted stream handle, or a refusal. */
export function sayOpenedFrame({ ok, stream = '', chatId = '', reason = '', detail = '' }) {
  const f = { say: 'opened', ok: !!ok };
  if (stream) f.stream = String(stream);
  if (chatId) f.chatId = String(chatId);
  if (reason) f.reason = String(reason);
  if (detail) f.detail = String(detail);
  return JSON.stringify(f);
}

/** Edit an open stream. Not answered: every frame carries the whole text. */
export function sayUpdateFrame({ stream, text }) {
  return JSON.stringify({ say: 'update', stream: String(stream ?? ''), text: String(text ?? '') });
}

/** Settle an open stream; answered with sayResultFrame. */
export function sayFinishFrame({ stream, text }) {
  return JSON.stringify({ say: 'finish', stream: String(stream ?? ''), text: String(text ?? '') });
}

/**
 * React to a message, named by content, since the two accounts' ids for it are unrelated.
 *
 * @param {object} o
 * @param {string} o.chatKey    as in the other verbs
 * @param {string} o.msgKey     beeper.crossAccountMsgKey: a hash of the body, else of the attachments
 * @param {number} o.timestamp  the message's epoch ms, to tell same-text messages apart
 * @param {string} o.emoji
 */
export function sayReactFrame({ chatKey, msgKey, timestamp, emoji }) {
  return JSON.stringify({
    say: 'react',
    chatKey: String(chatKey ?? ''),
    msgKey: String(msgKey ?? ''),
    timestamp: Number.isFinite(Number(timestamp)) ? Number(timestamp) : 0,
    emoji: String(emoji ?? ''),
  });
}

// The normalized mouth frame, or null. Call BEFORE the console parse. An unknown verb comes back as
// `{ say }` so it is refused rather than dispatched as a turn.
export function parseMouthFrame(raw) {
  const s = (typeof raw === 'string') ? raw : (raw?.toString?.() ?? '');
  try {
    const j = JSON.parse(s);
    if (!j || typeof j !== 'object' || typeof j.say !== 'string') return null;
    if (j.say === 'post') {
      return { say: 'post', chatKey: String(j.chatKey ?? ''), text: typeof j.text === 'string' ? j.text : '' };
    }
    if (j.say === 'result') {
      return {
        say: 'result',
        ok: !!j.ok,
        chatId: j.chatId ? String(j.chatId) : '',
        reason: j.reason ? String(j.reason) : '',
        detail: j.detail ? String(j.detail) : '',
      };
    }
    if (j.say === 'open') {
      return { say: 'open', chatKey: String(j.chatKey ?? ''), init: typeof j.init === 'string' ? j.init : '' };
    }
    if (j.say === 'opened') {
      return {
        say: 'opened',
        ok: !!j.ok,
        stream: j.stream ? String(j.stream) : '',
        chatId: j.chatId ? String(j.chatId) : '',
        reason: j.reason ? String(j.reason) : '',
        detail: j.detail ? String(j.detail) : '',
      };
    }
    if (j.say === 'update' || j.say === 'finish') {
      return { say: j.say, stream: String(j.stream ?? ''), text: typeof j.text === 'string' ? j.text : '' };
    }
    if (j.say === 'react') {
      return {
        say: 'react',
        chatKey: String(j.chatKey ?? ''),
        msgKey: String(j.msgKey ?? ''),
        timestamp: Number.isFinite(Number(j.timestamp)) ? Number(j.timestamp) : 0,
        emoji: typeof j.emoji === 'string' ? j.emoji : '',
      };
    }
    return { say: j.say };
  } catch { /* not JSON → not a mouth frame */ }
  return null;
}
