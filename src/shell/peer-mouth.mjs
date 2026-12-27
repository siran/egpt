// The mouth, both halves: speak a reply through the peer spine, or be spoken through.
// Two spines on one machine, one Beeper account each: the primary receives and runs the turn, the
// secondary posts the finished text on the other account (src/spine/sender.mjs decides when).
// Wire frames: mouth.mjs; handshake: auth.mjs.
//
// The two accounts see one real group as different rooms with no id in common, so a chat crosses
// the link as beeper.crossAccountChatKey (type plus participant phone numbers, both accounts'
// identities excluded: peer_spine.accounts, listed the same on both nodes).
//
// Fail closed: a reply in the wrong chat is worse than none, so every ambiguity refuses and reports
// why, and the caller falls back to its own account. Reasons:
//   no-peer, no-text, no-key   refused before any dial (no-key: the chat or message cannot be keyed)
//   unreachable                no answer, refused dial, dropped link or timeout
//   no-match, ambiguous        the receiver found none, or more than one
//   unavailable                the receiver could not read its own chats or messages
//   send-failed                found it, but the post or reaction failed
//   bad-frame                  a verb the receiver does not serve
//   no-stream, no-react        the receiver's bridge cannot edit in place, or cannot react
//
// Reply trains: the receiver keeps the live stream and hands back an opaque id, so no message id
// crosses the wire. If the link drops mid-reply only the receiver can finish that message, so it
// settles it on the last text plus INTERRUPTED when the socket closes; nothing is deleted. There is
// no timeout: a local turn has none either.
import { WebSocket as WS } from 'ws';
import { parseAuthFrame, responseFrame } from './auth.mjs';
import { MOUTH_PATH, sayFrame, sayOpenFrame, sayUpdateFrame, sayFinishFrame, sayReactFrame, parseMouthFrame } from './mouth.mjs';
import { crossAccountChatKey, crossAccountMsgKey, _msgTimestampMs } from '../bridges/beeper.mjs';
import { shortChatId } from '../bridges/chat-id.mjs';

// Bounded because the caller is holding a reply it still has to place somewhere.
const SAY_TIMEOUT_MS = 10_000;
// Both accounts must be excluded for two views of one chat to key alike.
const MIN_ACCOUNTS = 2;
// Appended to an orphaned reply train. Posted verbatim: no persona stamp or node signature.
const INTERRUPTED = '⚠️ interrupted — the link to the spine writing this reply dropped.';

/**
 * The `peer_spine` block, or null when absent (no peer) or unusable (logged; never dial
 * half-configured).
 *
 * @returns {{consolePort: number, consoleToken: string, accounts: string[]}|null}
 */
export function peerSpineFrom(cfg, onLog = () => {}) {
  const p = cfg?.peer_spine;
  if (p == null) return null;
  if (typeof p !== 'object' || Array.isArray(p)) { onLog('peer-mouth: peer_spine is not a block — ignoring it (no peer link)'); return null; }
  const port = Number(p.console_port);
  const token = typeof p.console_token === 'string' ? p.console_token.trim() : '';
  const accounts = (Array.isArray(p.accounts) ? p.accounts : [p.accounts])
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) { onLog(`peer-mouth: peer_spine.console_port is not a port (${JSON.stringify(p.console_port)}) — no peer link`); return null; }
  if (!token) { onLog('peer-mouth: peer_spine.console_token is unset — the peer would refuse this node, so there is no peer link (it must equal the PEER node\'s shell.token)'); return null; }
  if (accounts.length < MIN_ACCOUNTS) { onLog(`peer-mouth: peer_spine.accounts names ${accounts.length} identity(ies) — BOTH accounts must be listed or the two spines cannot key the same chat alike, so there is no peer link`); return null; }
  return { consolePort: port, consoleToken: token, accounts };
}

/**
 * Which of this account's chats has that cross-account key? Never picks: zero or several refuse.
 *
 * @param {object[]} chats   RAW /v1/chats payloads with rosters (not listChats() items or chatInfo,
 *   which drop `participants`).
 * @param {string} chatKey
 * @param {string|string[]} exclude   both accounts' identities.
 */
export function findChatByKey(chats, chatKey, exclude = []) {
  const want = String(chatKey ?? '').trim();
  if (!want) return { ok: false, reason: 'no-key', detail: 'the frame carried no chat key' };
  const hits = new Map();
  for (const c of Array.isArray(chats) ? chats : []) {
    if (crossAccountChatKey(c, exclude) !== want) continue;
    const id = shortChatId(c?.id ?? '');
    if (id) hits.set(id, c);
  }
  const ids = [...hits.keys()];
  if (ids.length === 0) return { ok: false, reason: 'no-match', detail: 'no chat on this account keys to that participant set' };
  if (ids.length > 1) return { ok: false, reason: 'ambiguous', detail: `${ids.length} chats key alike (${ids.join(', ')}) — refusing to pick` };
  return { ok: true, chatId: ids[0] };
}

/**
 * Which of this account's messages has that cross-account key? Refuses rather than guesses.
 *
 * The timestamp filters by whole second even for a lone match (an older same-body message could
 * win), because a sender's copy keeps milliseconds and the other account's is truncated. A
 * timestamp with milliseconds was sent from a Beeper client: the other copy carries WhatsApp's
 * server second, so up to COPY_LATE_S seconds later is accepted.
 *
 * @param {object[]} messages   RAW /v1/chats/{c}/messages payloads.
 * @param {string} msgKey
 * @param {number} [timestamp]  epoch ms; 0 or absent leaves several matches ambiguous.
 */
const COPY_LATE_S = 5;
export function findMessageByKey(messages, msgKey, timestamp = 0) {
  const want = String(msgKey ?? '').trim();
  if (!want) return { ok: false, reason: 'no-key', detail: 'the frame carried no message key' };
  const hits = new Map();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.id == null) continue;
    if (crossAccountMsgKey(m) !== want) continue;
    hits.set(String(m.id), m);  // the same id twice is one message
  }
  const ids = [...hits.keys()];
  if (ids.length === 0) return { ok: false, reason: 'no-match', detail: 'no message on this account keys to that body' };
  const ts = Number(timestamp) || 0;
  if (!ts) return ids.length === 1 ? { ok: true, msgId: ids[0] } : { ok: false, reason: 'ambiguous', detail: `${ids.length} messages key alike (${ids.join(', ')}) and the frame carried no timestamp — refusing to pick` };
  const second = (ms) => (ms == null ? null : Math.floor(ms / 1000));
  const from = second(ts), to = from + (ts % 1000 !== 0 ? COPY_LATE_S : 0);
  const at = to === from ? new Date(ts).toISOString() : `${new Date(ts).toISOString()} or up to ${COPY_LATE_S}s later`;
  const same = ids.filter((id) => { const s = second(_msgTimestampMs(hits.get(id))); return s != null && s >= from && s <= to; });
  if (same.length === 0) return { ok: false, reason: 'no-match', detail: `no message on this account keys to that body at ${at} (${ids.length} at other seconds: ${ids.join(', ')})` };
  if (same.length > 1) return { ok: false, reason: 'ambiguous', detail: `${ids.length} messages key alike (${ids.join(', ')}) and ${same.length} of them at ${at} — refusing to pick` };
  return { ok: true, msgId: same[0] };
}

/**
 * Which of this account's chats last heard that message? For chats the roster key refuses (the 1:1
 * between the two accounts, an unnamed two-account group).
 *
 * Compare `preview` with `preview` only (the last message on each /v1/chats item): /messages renders
 * the same message differently. A match must also share the whole second, since short bodies
 * ("ok") repeat across chats. Rich or mention messages may miss, but never match wrongly.
 *
 * @param {object[]} chats  RAW /v1/chats payloads.
 * @param {object} lastMessage  the `preview` of the asking account's item for that chat.
 */
export function findChatByLastMessage(chats, lastMessage) {
  const want = crossAccountMsgKey(lastMessage);
  const ms = _msgTimestampMs(lastMessage);
  if (!want || ms == null) return { ok: false, reason: 'no-key', detail: 'the last message in this chat cannot be keyed across accounts' };
  const at = Math.floor(ms / 1000);
  const hits = new Map();
  for (const c of Array.isArray(chats) ? chats : []) {
    const last = c?.preview;
    const seen = _msgTimestampMs(last);
    if (seen == null || Math.floor(seen / 1000) !== at) continue;
    if (crossAccountMsgKey(last) !== want) continue;
    const id = shortChatId(c?.id ?? '');
    if (id) hits.set(id, c);
  }
  const ids = [...hits.keys()];
  if (ids.length === 0) return { ok: false, reason: 'no-match', detail: 'no chat on this account last heard that message' };
  if (ids.length > 1) return { ok: false, reason: 'ambiguous', detail: `${ids.length} chats last heard the same thing at the same second (${ids.join(', ')}) — refusing to pick` };
  return { ok: true, chatId: ids[0] };
}

/**
 * The receiving half: the verb table shell-port.mjs dispatches an authenticated peer's frames into.
 * Text arrives finished and is posted or edited verbatim. With no table the limb refuses peer dials.
 *
 * @param {object} o
 * @param {(opts?: {full?: boolean}) => Promise<object[]>} o.listChats  RAW chats with rosters.
 * @param {(chatId: string, text: string) => Promise<any>} o.post  verbatim; falsy or throw = failed.
 * @param {((chatId: string, init: string) => {update: Function, finish: Function, delivered: boolean})} [o.startStream]
 *   unwrapped edit-in-place message; absent: `open` refuses `no-stream`.
 * @param {((chatId: string) => Promise<object[]>)} [o.listMessages]  RAW messages of one chat.
 * @param {((chatId: string, msgId: string, emoji: string) => Promise<any>)} [o.react]
 *   listMessages and react are both needed for `react`.
 * @param {string[]} o.accounts   peer_spine.accounts, excluded when keying.
 * @param {(m: string) => void} [o.onLog]
 */
export function createMouthReceiver({ listChats, post, startStream = null, listMessages = null, react = null, accounts = [], onLog = () => {} }) {
  const live = new Map();  // streamId -> { handle, chatId, conn, last }
  let minted = 0;

  // Recently-active page first (a chat being replied in is nearly always there), the full account
  // walk only when nothing keys alike.
  const whichChat = async (chatKey) => {
    if (!String(chatKey ?? '').trim()) { onLog('mouth: a peer sent no chat key — refusing (a reply in the wrong chat is worse than no reply)'); return { ok: false, reason: 'no-key', detail: 'the frame carried no chat key' }; }
    let found;
    try {
      found = findChatByKey(await listChats(), chatKey, accounts);
      if (found.reason === 'no-match') found = findChatByKey(await listChats({ full: true }), chatKey, accounts);
    }
    catch (e) { onLog(`mouth: could not read this account's chat list — refusing: ${e?.message ?? e}`); return { ok: false, reason: 'unavailable', detail: e?.message ?? String(e) }; }
    if (!found.ok) onLog(`mouth: REFUSING to speak — ${found.reason}: ${found.detail}`);
    return found;
  };

  return {
    async post({ chatKey, text } = {}) {
      const body = String(text ?? '');
      if (!body) { onLog('mouth: a peer asked for an EMPTY line to be said — refusing'); return { ok: false, reason: 'no-text', detail: 'nothing to say' }; }
      const found = await whichChat(chatKey);
      if (!found.ok) return found;
      try {
        const r = await post(found.chatId, body);
        if (!r) { onLog(`mouth: the post into ${found.chatId} did not go through`); return { ok: false, reason: 'send-failed', detail: `the post into ${found.chatId} was not accepted` }; }
      } catch (e) { onLog(`mouth: the post into ${found.chatId} threw — ${e?.message ?? e}`); return { ok: false, reason: 'send-failed', detail: e?.message ?? String(e) }; }
      onLog(`mouth: said a peer's line in ${found.chatId}`);
      return { ok: true, chatId: found.chatId };
    },

    async open({ chatKey, init } = {}, conn = null) {
      if (!startStream) { onLog('mouth: a peer asked for a reply TRAIN but this account\'s bridge cannot edit in place — refusing (it will fall back to a finished line)'); return { ok: false, reason: 'no-stream', detail: 'this bridge cannot edit a message in place' }; }
      const placeholder = String(init ?? '');
      if (!placeholder) { onLog('mouth: a peer asked to open a reply with an EMPTY placeholder — refusing'); return { ok: false, reason: 'no-text', detail: 'nothing to post as the placeholder' }; }
      const found = await whichChat(chatKey);
      if (!found.ok) return found;
      let handle;
      try { handle = startStream(found.chatId, placeholder); }
      catch (e) { onLog(`mouth: could not open a reply train in ${found.chatId} — ${e?.message ?? e}`); return { ok: false, reason: 'send-failed', detail: e?.message ?? String(e) }; }
      if (!handle) { onLog(`mouth: the reply train in ${found.chatId} did not open`); return { ok: false, reason: 'send-failed', detail: `no stream opened in ${found.chatId}` }; }
      const id = `s${++minted}`;
      live.set(id, { handle, chatId: found.chatId, conn, last: '' });
      onLog(`mouth: opened a peer's reply train in ${found.chatId} (${id})`);
      return { ok: true, stream: id, chatId: found.chatId };
    },

    // Not answered: each frame carries the whole text, so the next supersedes a lost one.
    update({ stream, text } = {}, conn = null) {
      const e = live.get(String(stream ?? ''));
      if (!e || (conn && e.conn !== conn)) { onLog(`mouth: a peer sent an update for a reply train that is not open here (${stream}) — dropped`); return null; }
      e.last = String(text ?? '');
      try { e.handle.update?.(e.last); } catch (err) { onLog(`mouth: an update to ${e.chatId} threw — ${err?.message ?? err}`); }
      return null;
    },

    // live.delete comes BEFORE awaiting the edit: the socket close that follows a completed reply
    // then finds nothing and only a real orphan is settled by gone().
    async finish({ stream, text } = {}, conn = null) {
      const id = String(stream ?? '');
      const e = live.get(id);
      if (!e || (conn && e.conn !== conn)) { onLog(`mouth: a peer asked to finish a reply train that is not open here (${stream}) — refusing`); return { ok: false, reason: 'no-match', detail: 'no such open reply on this account' }; }
      live.delete(id);
      const body = String(text ?? '') || e.last;
      try {
        await e.handle.finish?.(body);
        if (!e.handle.delivered) { onLog(`mouth: the reply train in ${e.chatId} did not settle in place`); return { ok: false, reason: 'send-failed', detail: e.handle.lastError || `the final edit in ${e.chatId} was not accepted` }; }
      } catch (err) { onLog(`mouth: finishing the reply train in ${e.chatId} threw — ${err?.message ?? err}`); return { ok: false, reason: 'send-failed', detail: err?.message ?? String(err) }; }
      onLog(`mouth: settled a peer's reply train in ${e.chatId}`);
      return { ok: true, chatId: e.chatId };
    },

    // The message is looked for only inside the resolved chat, so a repeated body elsewhere is
    // never reacted to.
    async react({ chatKey, msgKey, timestamp, emoji } = {}) {
      if (!listMessages || !react) { onLog('mouth: a peer asked for a reaction but this account\'s bridge cannot place one — refusing (nobody will react)'); return { ok: false, reason: 'no-react', detail: 'this bridge cannot list its messages or cannot react' }; }
      const key = String(emoji ?? '');
      if (!key) { onLog('mouth: a peer asked for an EMPTY reaction — refusing'); return { ok: false, reason: 'no-text', detail: 'nothing to react with' }; }
      const found = await whichChat(chatKey);
      if (!found.ok) return found;
      let messages;
      try { messages = await listMessages(found.chatId); }
      catch (e) { onLog(`mouth: could not read the messages of ${found.chatId} — refusing to react: ${e?.message ?? e}`); return { ok: false, reason: 'unavailable', detail: e?.message ?? String(e) }; }
      const hit = findMessageByKey(messages, msgKey, timestamp);
      if (!hit.ok) { onLog(`mouth: REFUSING to react in ${found.chatId} — ${hit.reason}: ${hit.detail}`); return hit; }
      try {
        const r = await react(found.chatId, hit.msgId, key);
        if (r === false || r == null) { onLog(`mouth: the reaction on ${found.chatId}/${hit.msgId} did not go through`); return { ok: false, reason: 'send-failed', detail: `the reaction on ${found.chatId}/${hit.msgId} was not accepted` }; }
      } catch (e) { onLog(`mouth: the reaction on ${found.chatId}/${hit.msgId} threw — ${e?.message ?? e}`); return { ok: false, reason: 'send-failed', detail: e?.message ?? String(e) }; }
      onLog(`mouth: placed a peer's ${key} on ${found.chatId}/${hit.msgId}`);
      return { ok: true, chatId: found.chatId };
    },

    // Not a wire verb (shell-port does not expose it): called when a peer connection goes away.
    gone(conn) {
      for (const [id, e] of [...live]) {
        if (e.conn !== conn) continue;
        live.delete(id);
        onLog(`mouth: the peer's link dropped with a reply still open in ${e.chatId} — settling it here rather than leaving it thinking forever`);
        Promise.resolve()
          .then(() => e.handle.finish?.(e.last ? `${e.last}\n\n${INTERRUPTED}` : INTERRUPTED))
          .catch((err) => onLog(`mouth: could not settle the orphaned reply in ${e.chatId} — ${err?.message ?? err}`));
      }
    },
  };
}

// One socket per utterance or reply train, never pooled. The watchdog is re-armable: a train is
// bounded only while opening and settling, not while the model thinks.
//
// @returns {{send: (raw: string) => boolean, expire: (ms: number, detail: string) => void,
//            disarm: () => void, close: () => void, alive: boolean}}
function connectPeer({
  peer,
  WebSocket = WS,
  onLog = () => {},
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  onFrame = () => {},
  onGone = () => {},
} = {}) {
  let sock = null, timer = null, dead = false, authed = false;
  // Frames sent before the challenge is answered wait here.
  const queue = [];
  const shut = () => {
    if (dead) return;
    dead = true;
    if (timer != null) { clearTimeoutFn(timer); timer = null; }
    try { sock?.close?.(); } catch { /* closing */ }
  };
  const die = (detail) => { if (dead) return; shut(); onGone(detail); };
  const raw = (frame) => {
    try { sock.send(frame); return true; }
    catch (e) { die(`could not write to the peer — ${e?.message ?? e}`); return false; }
  };

  try { sock = new WebSocket(`ws://127.0.0.1:${peer.consolePort}${MOUTH_PATH}`); }
  catch (e) {
    // Deferred so the caller has wired its handlers before onGone fires.
    queueMicrotask(() => die(`dial threw — ${e?.message ?? e}`));
    return { send: () => false, expire: () => {}, disarm: () => {}, close: () => {}, get alive() { return false; } };
  }

  sock.on('open', () => onLog(`mouth: dialled the peer spine on :${peer.consolePort} — awaiting its auth challenge`));
  sock.on('message', (buf) => {
    // Auth first, then flush the queue: the peer processes frames in order.
    const auth = parseAuthFrame(buf);
    if (auth) {
      if (auth.auth !== 'challenge' || !auth.nonce) return;
      if (!raw(responseFrame(peer.consoleToken, auth.nonce))) return;
      authed = true;
      while (queue.length) { if (!raw(queue.shift())) return; }
      return;
    }
    const f = parseMouthFrame(buf);
    if (f) onFrame(f);
  });
  // A wrong token, no mouth or no spine all look like a silent close.
  sock.on('close', () => die('the peer closed the link before answering'));
  sock.on('error', (e) => die(`socket error — ${e?.message ?? e}`));

  return {
    send(frame) { if (dead) return false; if (!authed) { queue.push(frame); return true; } return raw(frame); },
    expire(ms, detail) { if (dead) return; if (timer != null) clearTimeoutFn(timer); timer = setTimeoutFn(() => die(detail), ms); },
    disarm() { if (timer != null) { clearTimeoutFn(timer); timer = null; } },
    close: shut,
    get alive() { return !dead; },
  };
}

/**
 * Have the peer say a finished line on the other account: one dial per call. Also the floor for
 * degraded reply trains. Never throws: a refusal is returned so the caller can use its own account.
 *
 * @param {object} o
 * @param {{consolePort: number, consoleToken: string, accounts: string[]}|null} o.peer
 * @param {object} o.chat   RAW Beeper chat payload, roster included.
 * @param {string} o.text   the finished reply.
 * @param {typeof WS} [o.WebSocket]
 * @param {number} [o.timeoutMs]
 * @returns {Promise<{ok: true, chatId: string}|{ok: false, reason: string, detail: string}>}
 */
export async function speakThroughPeer({
  peer,
  chat,
  text,
  WebSocket = WS,
  timeoutMs = SAY_TIMEOUT_MS,
  onLog = () => {},
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  if (!peer) return { ok: false, reason: 'no-peer', detail: 'no peer spine configured' };
  const body = String(text ?? '');
  if (!body) return { ok: false, reason: 'no-text', detail: 'nothing to say' };
  const chatKey = crossAccountChatKey(chat, peer.accounts);
  if (!chatKey) {
    onLog('mouth: this chat cannot be keyed across accounts (no roster, or too few phone identities after the exclusions — a group needs one, anything else two) — NOT speaking through the peer');
    return { ok: false, reason: 'no-key', detail: 'crossAccountChatKey refused this chat' };
  }

  return await new Promise((resolve) => {
    let done = false;
    let link = null;
    const settle = (r) => { if (done) return; done = true; link?.close(); resolve(r); };
    link = connectPeer({
      peer,
      WebSocket,
      onLog,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      onFrame: (f) => {
        if (f.say !== 'result') return;
        if (f.ok) return settle({ ok: true, chatId: f.chatId });
        onLog(`mouth: the peer REFUSED to say it — ${f.reason}${f.detail ? `: ${f.detail}` : ''}`);
        settle({ ok: false, reason: f.reason || 'send-failed', detail: f.detail });
      },
      onGone: (detail) => settle({ ok: false, reason: 'unreachable', detail }),
    });
    link.expire(timeoutMs, `the peer did not answer within ${timeoutMs}ms`);
    link.send(sayFrame({ chatKey, text: body }));
  });
}

/**
 * Have the peer place a reaction on the message being answered. Never throws, and has no local
 * fallback: a refusal means no reaction at all, never one from the account that is not answering.
 *
 * @param {object} o
 * @param {object} o.chat        RAW Beeper chat payload.
 * @param {string} o.msgKey      beeper.crossAccountMsgKey of the message (`ev.msgHash`).
 * @param {number} o.timestamp   its timestamp in epoch ms (`ev.msgTs`).
 * @param {string} o.emoji
 * @returns {Promise<{ok: true, chatId: string}|{ok: false, reason: string, detail: string}>}
 */
export async function reactThroughPeer({
  peer,
  chat,
  msgKey,
  timestamp = 0,
  emoji,
  WebSocket = WS,
  timeoutMs = SAY_TIMEOUT_MS,
  onLog = () => {},
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  if (!peer) return { ok: false, reason: 'no-peer', detail: 'no peer spine configured' };
  const key = String(emoji ?? '');
  if (!key) return { ok: false, reason: 'no-text', detail: 'nothing to react with' };
  const wantMsg = String(msgKey ?? '').trim();
  if (!wantMsg) {
    onLog('mouth: this message cannot be keyed across accounts (no body or attachment to hash) — the peer cannot be told which message, so NOBODY reacts');
    return { ok: false, reason: 'no-key', detail: 'the message carries no cross-account key' };
  }
  const chatKey = crossAccountChatKey(chat, peer.accounts);
  if (!chatKey) {
    onLog('mouth: this chat cannot be keyed across accounts (no roster, or too few phone identities after the exclusions) — NOT reacting through the peer');
    return { ok: false, reason: 'no-key', detail: 'crossAccountChatKey refused this chat' };
  }

  return await new Promise((resolve) => {
    let done = false;
    let link = null;
    const settle = (r) => { if (done) return; done = true; link?.close(); resolve(r); };
    link = connectPeer({
      peer,
      WebSocket,
      onLog,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      onFrame: (f) => {
        if (f.say !== 'result') return;
        if (f.ok) return settle({ ok: true, chatId: f.chatId });
        onLog(`mouth: the peer REFUSED to place the ${key} — ${f.reason}${f.detail ? `: ${f.detail}` : ''}`);
        settle({ ok: false, reason: f.reason || 'send-failed', detail: f.detail });
      },
      onGone: (detail) => settle({ ok: false, reason: 'unreachable', detail }),
    });
    link.expire(timeoutMs, `the peer did not answer within ${timeoutMs}ms`);
    link.send(sayReactFrame({ chatKey, msgKey: wantMsg, timestamp, emoji: key }));
  });
}

/**
 * A live reply on the other account: placeholder, edited in place until it is the answer. Same
 * surface as a local stream (update, finish, delivered, confirmedId). One dial per reply; updates
 * pushed before the peer answers `open` are buffered.
 *
 * The reply must arrive, so finish() degrades: settle the train; else speakThroughPeer on a fresh
 * dial; else a local stream from fallback(). A lost ack can double-post, which beats losing it.
 *
 * @param {object} o
 * @param {{consolePort: number, consoleToken: string, accounts: string[]}|null} o.peer
 * @param {object} o.chat   RAW Beeper chat payload.
 * @param {string} o.init   placeholder text.
 * @param {(t: string) => string} [o.render]  persona stamp and signature, applied to every frame
 *   that crosses the wire.
 * @param {(() => object|null)|null} [o.fallback]  open a local stream on the caller's account.
 * @param {typeof speakThroughPeer} [o.say]
 */
export function startPeerStream({
  peer,
  chat,
  init,
  render = (t) => t,
  fallback = null,
  say = speakThroughPeer,
  WebSocket = WS,
  timeoutMs = SAY_TIMEOUT_MS,
  onLog = () => {},
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  now = () => Date.now(),
} = {}) {
  let streamId = '';  // the peer's handle for this train, not a message id
  let last = '';  // whole text, never a delta
  let local = null;  // the local fallback stream, once opened
  let delivered = false;
  let lastError = null;
  let link = null;
  let settleOpen = null;
  let settleFinish = null;  // set only while a finish frame awaits its `result`
  // Resolves once, with the peer's `opened` answer or the reason there will be none.
  const opened = new Promise((r) => { settleOpen = (v) => { if (settleOpen.done) return; settleOpen.done = true; r(v); }; });

  // The peer posts verbatim, so wrap here and only here: the local fallback stream wraps itself.
  // Always render the raw text, never a previous frame, or signatures stack.
  const wire = (t) => render(String(t ?? ''));

  // Replays what has already streamed into the new local placeholder.
  const goLocal = () => {
    if (local || !fallback) return local;
    try { local = fallback(); } catch (e) { lastError = e?.message ?? String(e); onLog(`mouth: could not open a local placeholder to fall back to — ${lastError}`); return null; }
    if (local && last) { try { local.update?.(last); } catch { /* the finish below carries the text anyway */ } }
    return local;
  };

  const chatKey = peer ? crossAccountChatKey(chat, peer.accounts) : null;
  if (!chatKey) {
    onLog('mouth: this chat cannot be keyed across accounts — NOT streaming through the peer, this account will say it');
    lastError = 'no-key';
    settleOpen({ ok: false, reason: 'no-key', detail: 'crossAccountChatKey refused this chat' });
    goLocal();
  } else {
    const dialledAt = now();
    link = connectPeer({
      peer,
      WebSocket,
      onLog,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      onFrame: (f) => {
        if (f.say === 'opened') {
          link?.disarm();  // the train may now take as long as the model does
          if (!f.ok) {
            onLog(`mouth: the peer would not open a reply train — ${f.reason}${f.detail ? `: ${f.detail}` : ''}; this reply will go out as one finished line`);
            lastError = f.reason || 'send-failed';
            return settleOpen(f);
          }
          streamId = f.stream;
          onLog(`mouth: the peer opened the reply train in ${f.chatId} after ${now() - dialledAt}ms (dial + handshake + its own chat lookup)`);
          settleOpen(f);
          if (last) link.send(sayUpdateFrame({ stream: streamId, text: wire(last) }));
          return;
        }
        if (f.say === 'result') {
          if (settleFinish) {
            if (!f.ok) onLog(`mouth: the peer could not settle the reply train — ${f.reason}${f.detail ? `: ${f.detail}` : ''}`);
            settleFinish(f);
            return;
          }
          // A `result` answering `open` is a peer without reply trains: fail now, not on timeout.
          link?.disarm();
          onLog(`mouth: the peer does not serve reply trains (${f.reason || 'bad-frame'}) — this reply will go out as one finished line`);
          lastError = f.reason || 'bad-frame';
          settleOpen({ ok: false, reason: f.reason || 'bad-frame', detail: f.detail });
        }
      },
      onGone: (detail) => {
        // The peer closes whatever it posted; finish() here still has to deliver the reply.
        streamId = '';
        lastError = detail;
        settleOpen({ ok: false, reason: 'unreachable', detail });
        settleFinish?.({ ok: false, reason: 'unreachable', detail });
      },
    });
    link.expire(timeoutMs, `the peer did not open the reply within ${timeoutMs}ms`);
    link.send(sayOpenFrame({ chatKey, init: wire(init) }));
  }

  return {
    update(text) {
      last = String(text ?? '');
      if (local) { try { local.update?.(last); } catch { /* an edit that fails is not fatal to the reply */ } return; }
      if (streamId && link?.alive) link.send(sayUpdateFrame({ stream: streamId, text: wire(last) }));
      // else buffered in `last` until `opened` or finish().
    },

    async finish(text) {
      const body = String(text ?? '') || last;
      if (local) { await local.finish?.(body); delivered = !!local.delivered; return; }
      await opened;
      if (streamId && link?.alive) {
        const r = await new Promise((resolve) => {
          settleFinish = (v) => { settleFinish = null; resolve(v); };
          link.expire(timeoutMs, `the peer did not confirm the reply within ${timeoutMs}ms`);
          if (!link.send(sayFinishFrame({ stream: streamId, text: wire(body) }))) settleFinish?.({ ok: false, reason: 'unreachable', detail: 'the link went before the reply could be settled' });
        });
        link.close();
        if (r?.ok) { delivered = true; onLog(`mouth: the PEER said this reply (its chat ${r.chatId}) — nothing posted on this account`); return; }
        lastError = r?.detail || r?.reason || 'the peer did not settle the reply';
      } else {
        link?.close();
      }
      // A fresh dial and one finished line, still on the peer's account.
      const r2 = await Promise.resolve()
        .then(() => say({ peer, chat, text: wire(body), WebSocket, timeoutMs, onLog, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn }))
        .catch((e) => ({ ok: false, reason: 'send-failed', detail: e?.message ?? String(e) }));
      if (r2?.ok) { delivered = true; onLog(`mouth: the reply train could not be settled, so the PEER said this reply whole instead (its chat ${r2.chatId})`); return; }
      onLog(`mouth: FALLING BACK TO THIS ACCOUNT — the peer neither streamed nor said this reply (${r2?.reason || 'no answer'}${r2?.detail ? `: ${r2.detail}` : ''})`);
      lastError = r2?.detail || r2?.reason || lastError;
      const h = goLocal();
      if (!h) return;
      await h.finish?.(body);
      delivered = !!h.delivered;
    },

    get delivered() { return delivered; },
    get lastError() { return lastError; },
    // null after a peer-said reply: the peer's message ids mean nothing here.
    get confirmedId() { return local?.confirmedId ?? null; },
  };
}
