// beeper-port.mjs — the Bridge port over a chat bridge: startBeeperBridge by default, or the `start` a limb injects
// (telegram.mjs, http.mjs, app.mjs) or a test fakes. It turns onIncoming(body, from) into onMessage({ body, from }) and
// (chat, …) calls into the bridge's (…, { chatId }), applies the persona stamp and signature wrap (persona-wrap.mjs),
// runs the live reply stream, and forwards the rest. A new bridge method must be forwarded here too.
import { startBeeperBridge } from './beeper.mjs';
import { makeWrapPersona } from './persona-wrap.mjs';
// The one '⏳' that marks a live frame: a peer classifies a streaming frame by its presence.
import { LIVE_FRAME_MARK } from '../dispatch-line.mjs';
import { SPINE_VOICE } from './limb-panel.mjs';

// Replaces ⏳ once a showThink stream settles; nothing parses it.
const DONE_MARK = '✅';

// Identical-text placeholders never coexist in one chat (turns are serialised per chat and queued
// ones say their position), so newest-match id resolution needs no nonce.

/**
 * @param {object} opts  forwarded to startBeeperBridge; onIncoming / onMessageEdit / onMedia are
 *   owned by this adapter and overwritten.
 * @param {{ start?: typeof startBeeperBridge }} [io]  test seam.
 * @param {{ start?: typeof startBeeperBridge }} [io]  injection seam for tests.
 * @returns {Promise<Bridge>}
 */
export async function createBeeperBridgePort(opts = {}, { start = startBeeperBridge } = {}) {
  // Read at call time: the spine registers these after the WS is already live.
  let onMsg = null, onEditCb = null, onMediaCb = null;
  // A limb takes lines and files before the host registers for them (boot): they wait here, in order.
  const waitingMsg = [], waitingMedia = [];
  const held = (queue, run) => new Promise((resolve, reject) => queue.push((cb) => { try { resolve(run(cb)); } catch (e) { reject(e); } }));

  const { ...rest } = opts;
  // Bridge and node layers go on every send; the persona stamp only with a bodyEmoji/label. The
  // exception is a mesh envelope.
  const bridgeSignatureOpen = opts.bridgeSignatureOpen ?? '';
  const bridgeSignatureClose = opts.bridgeSignatureClose ?? '';
  // Invisible node id appended to every frame.
  const nodeName = opts.nodeName ?? '';
  const real = await start({
    ...rest,
    // Resolves when the message's turn completes, so a direct caller can await end to end;
    // beeper.mjs does not await it.
    onIncoming: async (body, from) => (onMsg ? onMsg({ body, from }) : held(waitingMsg, (cb) => cb({ body, from }))),   // resolves to what the line's turn settled with ({ joined } for a steered line)
    // Resolves truthy if the host consumed the edit.
    onMessageEdit: async (chatId, msgId, newText, oldText) =>
      onEditCb ? onEditCb({ chatId, msgId, newText, oldText }) : false,
    // The bridge expects the saved path back.
    onMedia: async (m) => (onMediaCb ? onMediaCb(m) : held(waitingMedia, (cb) => cb(m))),
  });
  // plainOf: a public being's sends are unstamped. visibleOnly: the surface takes no invisible
  // characters (Telegram). bare: the surface shows the being itself (the app).
  const wrapPersona = makeWrapPersona({ bridgeSignatureOpen, bridgeSignatureClose, nodeName, plainOf: opts.plainOf, visibleOnly: real.visibleOnly === true, bare: real.bare === true });

  return {
    onMessage(cb) { onMsg = cb; for (const run of waitingMsg.splice(0)) run(cb); },
    onEdit(cb) { onEditCb = cb; },
    onMedia(cb) { onMediaCb = cb; for (const run of waitingMedia.splice(0)) run(cb); },

    // chat: room id, exact title or slug.
    send(chat, text, opts = {}) {
      // `work`: a background status as data, for a transport that keeps it apart (the app).
      // `own: false`: the operator's own line, not remembered as this node's output.
      return real.send(wrapPersona(opts, text), { chatId: chat, persona: opts.persona, replyToMessageID: opts.replyTo ?? null, ...(opts.work ? { work: opts.work } : {}), ...(opts.answers?.length ? { answers: opts.answers } : {}), ...(opts.own === false ? { own: false } : {}) });
    },

    // This node's wrap, exposed for a frame another account will post (sender.mjs, peer mouth), so
    // a peer-routed reply looks like a local one. Sends nothing.
    renderFrame(opts, text) { return wrapPersona(opts ?? {}, text); },

    // No wrap: the text arrived signed by a peer spine (shell/mouth.mjs). Only for that.
    postVerbatim(chat, text) { return real.send(text, { chatId: chat }); },

    // postVerbatim's edit-in-place twin: the peer wraps each frame and adds ⏳ itself.
    startStreamVerbatim(chat, init) {
      return real.startStreamMessage ? real.startStreamMessage(String(init ?? ''), { chatId: chat }) : null;
    },

    // In-place edit stream: { update, finish, delivered, lastError, confirmedId, fail }. The sender
    // sends afresh only when not delivered. opts: { persona, bodyEmoji, replyTo }.
    startStream(chat, init, opts = {}) {
      // Each frame is wrapped from the raw core, so signatures never accumulate.
      const frame = (t) => wrapPersona(opts, t);
      // ⏳ while streaming, ✅ when settled, stamped on the core so it lands inside the signature.
      // Only with showThink; an empty frame stays empty.
      const mark = (t, m) => (opts.showThink && String(t ?? '').trim() ? `${t} ${m}` : t);
      // beeper.mjs finds the placeholder's id by the very bytes it posted.
      const placeholder = frame(mark(init, LIVE_FRAME_MARK));
      // existingMsgId: edit an already-posted placeholder (mesh mirror). showThink is consumed here.
      const h = real.startStreamMessage(placeholder, { chatId: chat, persona: opts.persona, replyToMessageID: opts.replyTo ?? null, existingMsgId: opts.existingMsgId ?? null, ...(opts.answers?.length ? { answers: opts.answers } : {}) });
      return {
        update: (t) => h.update(frame(mark(t, LIVE_FRAME_MARK))),
        finish: (t) => h.finish(frame(mark(t, DONE_MARK))),
        get delivered() { return h.delivered; },
        get lastError() { return h.lastError; },
        get confirmedId() { return h.confirmedId; },
        fail: (e) => h.fail?.(e),
        answers: (ids) => h.answers?.(ids),   // lines this reply also answers (a steer the model took), after it is posted
      };
    },

    // Status message: post (returns the confirmed id) or edit, never delete. Signed like any send;
    // no persona on a status line.
    async postStatus(chat, text) { return real.sendAndGetId ? real.sendAndGetId(wrapPersona({}, text), { chatId: chat }) : null; },
    // Wrapped too, or the edit would strip the signature.
    editStatus(chat, msgId, text) { return real.editMessage?.(chat, msgId, wrapPersona({}, text)); },

    // A being's limbs. A caption and an edit are persona-stamped; react carries no text. There is
    // no delete. `own: false`: the operator's own mark.
    react(chat, msgId, emoji, opts = {}) {
      return opts.own === false ? real.sendReaction?.(chat, msgId, emoji, { own: false }) : real.sendReaction?.(chat, msgId, emoji);
    },
    // Only the 🎧 mark is removed; no model can emit this.
    unreact(chat, msgId, emoji, opts = {}) {
      return opts.own === false ? real.removeReaction?.(chat, msgId, emoji, { own: false }) : real.removeReaction?.(chat, msgId, emoji);
    },
    // This account's own reaction keys on a message; null = unknown.
    async ownReactions(chat, msgId) {
      return real.ownReactions ? await real.ownReactions(chat, msgId) : null;
    },
    sendMedia(chat, filePath, opts = {}) {
      const caption = opts.caption != null ? wrapPersona(opts, opts.caption) : null;
      return real.sendMedia?.(chat, filePath, { caption, persona: opts.persona, replyTo: opts.replyTo ?? null, ...(opts.document ? { document: true } : {}), ...(opts.own === false ? { own: false } : {}), ...(opts[SPINE_VOICE] ? { [SPINE_VOICE]: true } : {}) });
    },
    editOwn(chat, msgId, text, opts = {}) { return real.editMessage?.(chat, msgId, wrapPersona(opts, text)); },
    // posted by the bot into a Telegram bot chat and taken as the operator's own (telegram.mjs postAsOperator); null elsewhere
    postAsOperator(chat, opts) { return real.postAsOperator ? real.postAsOperator(chat, opts) : null; },
    wasSentByUs(chat, msgId) { return real.wasSentByUs?.(chat, msgId); },
    // Why the last send to `chat` failed (beeper.mjs sendFailure) — the reason a lost reply reports. null without one.
    sendFailure(chat) { return real.sendFailure ? real.sendFailure(chat) : null; },
    // For fallback_handle (router.mjs): null = unknown, never absence.
    async chatHasParticipant(chat, identity) {
      return real.chatHasParticipant ? await real.chatHasParticipant(chat, identity) : null;
    },

    // The Telegram limb's own bot ({ id, username }); Beeper bridges defer to it.
    botIdentity() { return real.botIdentity ? real.botIdentity() : null; },
    hearFriend(post) { return real.hearFriend ? real.hearFriend(post) : false; },   // a friend's post a Beeper bridge heard (telegram.mjs)

    async selfIdentities() {
      return real.selfIdentities ? await real.selfIdentities() : [];
    },

    async resolveChatId(nameOrId, opts) {
      return real.resolveChatId ? await real.resolveChatId(nameOrId, opts) : null;
    },

    // The cached, paginated chat list (commands.mjs /members error wording).
    async listChats(opts) {
      return real.listChats ? await real.listChats(opts) : [];
    },

    // Raw reads for cross-account keying; a bridge without them answers empty/null.
    async listChatsRaw(opts) {
      return real.listChatsRaw ? await real.listChatsRaw(opts) : [];
    },
    // For app-pics.mjs: asset bytes (Beeper), chat photo and file bytes (Telegram bot).
    async assetBytes(url, max) { return real.assetBytes ? await real.assetBytes(url, max) : null; },
    async chatPhoto(chat) { return real.chatPhoto ? await real.chatPhoto(chat) : null; },
    async userPhoto(user) { return real.userPhoto ? await real.userPhoto(user) : null; },
    async fileBytes(fileId, max) { return real.fileBytes ? await real.fileBytes(fileId, max) : null; },
    async chatRaw(chat) {
      return real.chatRaw ? await real.chatRaw(chat) : null;
    },

    // /fork and /end, unwrapped: editMessage here edits the operator's own /fork message, not a
    // being's speech.
    async editMessage(chat, msgId, text) {
      return real.editMessage ? await real.editMessage(chat, msgId, text) : false;
    },
    // `chat`: the chat the room is made from (a Telegram topic lives in it; Beeper ignores it).
    async createGroup(chat, opts) {
      return real.createGroup ? await real.createGroup(opts, { chatId: chat }) : null;
    },
    // /fork needs the Beeper user id behind a phone; null = unresolvable.
    async resolveUserIdByPhone(phoneDigits, opts) {
      return real.resolveUserIdByPhone ? await real.resolveUserIdByPhone(phoneDigits, opts) : null;
    },
    // The app's New chat (app-people.mjs).
    async listAccounts() { return real.listAccounts ? await real.listAccounts() : []; },
    async searchContacts(accountID, query) { return real.searchContacts ? await real.searchContacts(accountID, query) : []; },
    async startChat(accountID, user) { return real.startChat ? await real.startChat(accountID, user) : null; },
    async archiveChat(chat, opts) {
      return real.archiveChat ? await real.archiveChat(chat, opts) : false;
    },
    // /group: photo, title, description. null = not supported (Beeper).
    async setChatInfo(chat, info) {
      return real.setChatInfo ? await real.setChatInfo(chat, info) : null;
    },
    getChatName(id) {
      return real.getChatName ? real.getChatName(id) : null;
    },
    // The app limb's notes ({ list, edit, onChange }) for app-links.mjs; null elsewhere.
    notes: real.notes ?? null,
    // Raw messages of one chat, to find a message by content key; [] = none.
    async listMessagesRaw(chat, opts) {
      return real.listMessagesRaw ? await real.listMessagesRaw(chat, opts) : [];
    },
    // Arrivals seen, with no GET, and a wait for the next.
    recentMessages(chat) { return real.recentMessages ? real.recentMessages(chat) : []; },
    awaitMessage(chat, test, ms) { return real.awaitMessage ? real.awaitMessage(chat, test, ms) : Promise.resolve(null); },

    isAlive: () => real.isAlive(),
    // /update beeper's "Beeper is restarting" state.
    setBeeperRestart: (on) => real.setBeeperRestart?.(on),
    lateText: (chatId, msgId, text) => real.lateText?.(chatId, msgId, text),
    stop: () => real.stop(),
  };
}
