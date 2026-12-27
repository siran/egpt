// sender.mjs — the reply train. One message: "⏳ Thinking…" posted at once as a reply to the
// question (fixed text, so the bridge resolves its id before any edit), then edited in place into
// the answer. Nothing posted is ever deleted: a hidden '…' silence or a limb-only turn settles the
// placeholder to '✓' (a fresh '✓' when it cannot be edited); a send failure appends
// "… ❌ Sending failed.". An 'on' turn on a non-human line (`ambient`) opens nothing until it has
// text or begin() is called.
// The live-frame marker lives in dispatch-line.mjs, beside its recogniser isLiveStreamFrame.
import { LIVE_FRAME_MARK, THINKING, QUEUED, LIVE_TICKS, LIVE_TICK_SUFFIX, isLiveStreamFrame } from '../dispatch-line.mjs';
export { THINKING, QUEUED, LIVE_TICKS, LIVE_TICK_SUFFIX };
// The same two functions the bridge mints ev.msgHash/msgTs with (makeOutbound `keyOf`).
import { crossAccountMsgKey, _msgTimestampMs } from '../bridges/beeper.mjs';
// '…' is the model's own silence word (auto-mode.mjs).
import { isDeliberateSilence } from '../auto-mode.mjs';

const FAIL_SUFFIX = '… ❌ Sending failed.';
// A turn meant to surface that produced no text resolves its placeholder visibly, naming the
// failure.
function failureName({ failed = false, error = '', failReason = null } = {}) {
  if (!failed) return 'empty reply';
  const e = String(error ?? '');
  if (/safeguards/i.test(e)) return 'API error (safeguards)';
  const api = /API Error:?\s*(\d{3})?/i.exec(e);
  if (api) return `API error${api[1] ? ` ${api[1]}` : ''}`;
  const ms = /^turn timeout after (\d+)ms/.exec(e)?.[1];
  if (ms) return `timed out after ${elapsed(Number(ms))}`;
  return String(failReason ?? '').replace(/^is_error\b\s*/, '').split('\n')[0].slice(0, 80).trim() || 'engine error';
}
const noReplyMark = (reply) => `⚠️ the turn failed — ${failureName(reply ?? {})}; not answered`;
// '…' is the model's word and the bridge never fabricates it: with nothing from the model it says
// so in its own voice.
const BRIDGE_SILENCE = '<received silence (error?)>';
// a partial that may still become the '…' silence
const SILENCE_SO_FAR = /^[\s.…]*$/;
// A limb-only turn is not a silence: verbose readers see which commands it is running.
const commandMark = (verbs = []) => `⚙️ processing ${verbs.length > 1 ? 'commands' : 'command'} (${verbs.map((v) => `/${v}`).join(' ')})`;
// With verbose_thinking off, the chat shows only the reaction: the placeholder is edited to '✓'.
const quietLimbMark = () => '✓';
// Liveness: a live message is re-edited with its elapsed time (liveness.mjs). WhatsApp refuses an
// edit ~15 min after the post, so nothing edits a message older than LIVE_EDIT_MS (2 min short,
// for clock skew).
export const LIVE_EDIT_MS = 13 * 60_000;
export function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}
// The ⏳ keeps a pulse off the record and out of the spine (dispatch-line.isLiveStreamFrame).
const withMark = (s) => (isLiveStreamFrame(s) ? String(s) : `${s} ${LIVE_FRAME_MARK}`);
export const liveFrame = (base, ms, n = 0) => `${withMark(base)} ${LIVE_TICKS[n % 2]} ${elapsed(ms)}`;

// The message is append-only: an extension grows the tail; a divergence (the final text is not an
// extension of what streamed) seals what was read above this seam and writes below it. Every value
// has its predecessor as a literal prefix. The seam must not contain LIVE_FRAME_MARK, or a peer
// node would drop every settled message from its record as a live frame.
export const RETAINED_SEAM = '\n\n— ↓ reply —\n\n';

// Which account says a reply: when `peerMouth` is wired and the mouth's account can reach the chat,
// the reply opens there (a local bridge, or a peer spine over a loopback link); otherwise here.
// Unlike posting into a chat, replying fails open: any failure on the mouth falls back to this
// account, logged. A peer mouth posts verbatim, so its frames are wrapped on this side
// (renderForPeer); signed, they also count as node-committed, not as a human turn.

/**
 * makeOutbound(...)(being, chatId) — the one answer to "which connection does this output go out
 * on", for replies, steer acks, limbs, media and boot's own lines.
 *
 *   bridge      the connection that holds the chat (bridgeOf(being, chatId), else `bridge`). A
 *               chat is a different Matrix room per Beeper account, so the chat is part of it
 *   route()     the mouth's answer for this chat, or null; a thunk, so a caller that cannot use it
 *               pays no membership read
 *   react()     place (or `remove`) a reaction; returns whether it landed. A being reacts only
 *               through its mouth: with no mouth account, or a mouth with no room in the chat,
 *               nothing is placed, except the /react limb under dispatch.react_without_mouth 'ear'.
 *               A mouth reacts on its own copy, named by `keyOf()`. `temporary` marks must be
 *               removable, so a peer link (which cannot remove) places none
 *   say(act)    the same placement for output that says something (/reply, /media, /edit, voice,
 *               boot's lines). act(on, room, id) sends on whichever account says it, `id` being the
 *               target in that account's room, or null when not found (send unquoted; an edit
 *               refuses). A peer mouth can only say `text`, unquoted. A mouth that cannot say it
 *               falls back to this account
 *   keyOf()     a thunk for the target's cross-account key, read off the copy at `at` (a mouth's
 *               room) or this chat's connection
 */
// onReacted({ chatId, msgId, being, emoji, remove, account }): each reaction placed or removed, on
// the line's own id; account: 'here' (the holder's) or the mouth's connection.
export function makeOutbound({ bridge, bridgeOf = null, peerMouth = null, onReacted = null, onLog = () => {} } = {}) {
  return (being, chatId = null) => {
    const out = {
      bridge: bridgeOf ? (bridgeOf(being, chatId) ?? bridge) : bridge,
      route: () => (peerMouth ? Promise.resolve().then(() => peerMouth.route(chatId, being)).catch((e) => { onLog(`mouth: could not decide the route for ${chatId} — posting locally: ${e?.message ?? e}`); return null; }) : null),
      // May a being react here? A mouth, or a limb whose account is the being's own (`beingAccount`).
      // A limb's own chat answers for itself (`reactsAsBeing`).
      reacts: () => out.bridge?.reactsAsBeing?.(chatId) ?? (!!peerMouth || out.bridge?.beingAccount === true),
      // Can a temporary mark go on a message here and come back off? Places nothing.
      async canMark() {
        if (!out.reacts()) return false;
        const says = out.route();
        const mouthChat = says ? await says : null;
        if (mouthChat) return !!mouthChat.bridge;
        if (peerMouth?.mouthIsElsewhere?.(chatId, being)) return false;
        return typeof out.bridge?.react === 'function';
      },
      // `wait`: how long a local mouth waits for its copy to arrive.
      // `here`: react by the account holding the chat, by its own id.
      async react(msgId, emoji, keyOf, what = 'react', { remove = false, temporary = false, wait = null, here = false } = {}) {
        // One account on this node is the operator's, so no reaction is placed (removal still works).
        if (!out.reacts() && !remove) { if (out.bridge?.reactsAsBeing?.(chatId) == null) onLog(`${what} ${being}/${chatId}: no mouth account on this node — no ${emoji} placed`); return false; }
        const landed = (account) => (ok) => {
          if (ok && onReacted) { try { onReacted({ chatId, msgId, being, emoji, remove, account }); } catch (e) { onLog(`${what} ${being}/${chatId}: onReacted — ${e?.message ?? e}`); } }
          return ok;
        };
        const onHolder = async () => landed('here')(await (remove ? out.bridge.unreact?.(chatId, msgId, emoji) : out.bridge.react?.(chatId, msgId, emoji)));
        if (here) return onHolder();
        const says = out.route();
        const mouthChat = says ? await says : null;
        // A being reacts only through its mouth: from the holder's account it would read as the
        // operator's own reaction.
        if (!mouthChat && peerMouth?.mouthIsElsewhere?.(chatId, being)) {
          // Placed through onHolder, so the bridge's own-placement ledger drops the echo.
          if (what === 'react' && !temporary && !remove && (peerMouth.reactWithoutMouth?.() ?? 'ear') === 'ear') {
            onLog(`${what} ${being}/${chatId}: the mouth has no room in this chat — ${emoji} placed from the ear account (dispatch.react_without_mouth)`);
            return onHolder();
          }
          onLog(`${what} ${being}/${chatId}: the mouth has no room in this chat — no ${emoji} from either account`);
          return false;
        }
        if (!mouthChat) return onHolder();

        const who = mouthChat.connection ? `'${mouthChat.connection}'` : 'the peer';
        // A temporary mark must come off again and a peer link cannot remove one.
        if (temporary && !mouthChat.bridge) {
          onLog(`${what} ${being}/${chatId}: ${who} is saying this reply but the mouth link has no verb that takes a reaction back — no ${emoji} from either account, since it could never come off`);
          return false;
        }
        let r = null;
        try {
          const { msgKey, timestamp } = await keyOf();
          r = await peerMouth.react?.(mouthChat, { msgKey, timestamp, emoji, ...(remove ? { remove } : {}), ...(wait ? { wait } : {}) });
        } catch (e) { onLog(`${what} ${being}/${chatId}: asking ${who} to react threw — ${e?.message ?? e}`); }
        if (remove) onLog(r?.ok ? `${what} ${being}/${chatId}: ${who} took the ${emoji} off its own copy (its chat ${r.chatId})` : `${what} ${being}/${chatId}: ${who} could not take the ${emoji} off its own copy (${r?.reason ?? 'no answer'}${r?.detail ? `: ${r.detail}` : ''})`);
        else if (r?.ok) onLog(`${what} ${being}/${chatId}: ${who} is saying this reply and placed the ${emoji} on its own copy (its chat ${r.chatId})`);
        else onLog(`${what} ${being}/${chatId}: ${who} is saying this reply but could not place the ${emoji} (${r?.reason ?? 'no answer'}${r?.detail ? `: ${r.detail}` : ''}) — no reaction from this account either, it is not the one answering`);
        return landed(mouthChat.connection ?? 'peer')(r?.ok === true);
      },
      // The keys of this account's own reactions on the message, or null when unreadable.
      async ownReactions(msgId, keyOf, { here = false } = {}) {
        if (here) return (await out.bridge.ownReactions?.(chatId, msgId)) ?? null;
        const says = out.route();
        const mouthChat = says ? await says : null;
        if (!mouthChat) return peerMouth?.mouthIsElsewhere?.(chatId, being) ? null : ((await out.bridge.ownReactions?.(chatId, msgId)) ?? null);
        if (!mouthChat.bridge) return null;
        return (await peerMouth.ownReactions?.(mouthChat, await keyOf())) ?? null;
      },
      // Does a local mouth hold its own copy of the message `keyOf` names, within `wait`?
      async mouthHas(keyOf, wait = null, what = 'react', quiet = false) {
        const says = out.route();
        const mouthChat = says ? await says : null;
        if (!mouthChat?.bridge || !peerMouth?.quote) return false;
        let r = null;
        try { r = await peerMouth.quote(mouthChat, { ...(await keyOf()), ...(wait != null ? { wait } : {}) }); }
        catch (e) { r = { reason: 'threw', detail: e?.message ?? String(e) }; }
        if (!r?.ok && !quiet) onLog(`${what} ${being}/${chatId}: '${mouthChat.connection}' has no copy of its own (${r?.reason ?? 'no answer'}${r?.detail ? `: ${r.detail}` : ''}) — the mark stays on this account`);
        return r?.ok === true;
      },
      keyOf(msgId, what = 'reply', at = null) {
        return async () => {
          const m = ((await (at?.bridge ?? out.bridge).listMessagesRaw?.(at?.chatId ?? chatId)) ?? []).find((x) => x?.id != null && String(x.id) === String(msgId));
          if (!m) onLog(`${what}: #${msgId} is not among the recent messages of ${at?.chatId ?? chatId} on ${at?.connection ? `'${at.connection}'` : 'this account'} — the mouth cannot be told which message`);
          return { msgKey: m ? crossAccountMsgKey(m) : null, timestamp: m ? _msgTimestampMs(m) : null };
        };
      },
      async say(act, { msgId = null, keyOf = null, text = null, tag = {}, what = 'reply' } = {}) {
        const says = out.route(); // null with no mouth wired: never awaited
        const mouthChat = says ? await says : null;
        if (!mouthChat) return act(out.bridge, chatId, msgId);
        const at = `${what} ${being}/${chatId}`;
        const who = mouthChat.connection ? `'${mouthChat.connection}'` : 'the peer';
        try {
          if (mouthChat.bridge) {
            let own = null;
            if (keyOf) {
              let hit = null;
              try { hit = await peerMouth.quote?.(mouthChat, await keyOf()); }
              catch (e) { hit = { ok: false, reason: 'threw', detail: e?.message ?? String(e) }; }
              if (hit?.ok) own = hit.msgId;
              else onLog(`${at}: ${who} cannot find ${msgId != null ? `#${msgId}` : 'its target'} on its own copy (${hit?.reason ?? 'no answer'}${hit?.detail ? `: ${hit.detail}` : ''}) — it acts with no target of its own, never with this account's id`);
            }
            if (await act(mouthChat.bridge, mouthChat.chatId, own)) {
              onLog(`${at}: ${who} said it in its own room (its chat ${mouthChat.chatId})${keyOf ? (own != null ? `, naming its own #${own}` : ', UNQUOTED') : ''}`);
              return true;
            }
          } else if (text != null) {
            onLog(`${at}: the peer says it UNQUOTED — the mouth link has no verb that quotes a message`);
            const stream = peerMouth.startStream(mouthChat, text, { render: (t) => (out.bridge.renderFrame ? out.bridge.renderFrame(tag, t) : t) });
            await stream?.finish?.(text);
            if (stream?.delivered) return true;
          } else onLog(`${at}: the mouth link has no verb for this`);
        } catch (e) { onLog(`${at}: ${who} threw saying it — ${e?.message ?? e}`); }
        onLog(`${at}: FALLING BACK TO THIS ACCOUNT — ${who} did not say it`);
        return act(out.bridge, chatId, msgId);
      },
    };
    return out;
  };
}

// A local mouth's lookup of its copy of the quoted message; past this the placeholder opens unquoted.
const QUOTE_WAIT_MS = 1000;
const QUOTE_MEMO_MAX = 200;

// publicOf(being): a public being takes the plain path below, and its error lines go to
// noticeAdmin({ being, chatId, text }) instead of the chat.
export function createSender({ bridge, bridgeOf = null, bodyEmojiOf = () => null, labelOf = () => null, agentSignatureOpenOf = () => '', agentSignatureCloseOf = () => '', peerMouth = null, publicOf = () => false, noticeAdmin = async () => {}, onUndeliverable = () => {}, onLog = () => {}, now = () => Date.now() } = {}) {
  if (!bridge) throw new Error('createSender: bridge is required');
  const textOf = (v) => (typeof v === 'string' ? v : v?.text ?? '');
  // A being's stamp. agentSignatureOpen/Close are the inner layer of the wrap, default empty.
  const stampOf = (being) => ({ bodyEmoji: bodyEmojiOf(being), label: labelOf(being), agentSigOpen: agentSignatureOpenOf(being), agentSigClose: agentSignatureCloseOf(being), persona: being });
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onLog });
  const copies = new Map(); // one lookup per message and mouth room, shared by concurrent opens; misses are dropped
  // `chatId` as a function makes its room only once there is something to post: the first real text,
  // a surfaced finish, or at once for a status. A silence asks nothing.
  const later = (room, opts) => {
    let asked = null, out = null;
    const ask = () => (asked ??= Promise.resolve().then(room)
      .catch((e) => { onLog(`sender: ${opts.being ?? '?'} — making its room threw: ${e?.message ?? e}`); return null; })
      .then((id) => {
        if (id) out = sender.open(id, opts);
        else onLog(`sender: ${opts.being ?? '?'} — its room could not be made, nothing posted`);
        return out;
      }));
    const onOpen = (f) => ask().then((o) => (o ? f(o) : undefined));
    if (opts.status) ask();
    return {
      activate() { if (asked) onOpen((o) => o.activate()); },
      begin() {},                                     // an early start makes no room: it waits for real text
      update(partial) { const t = textOf(partial); if (asked || (t && !SILENCE_SO_FAR.test(t))) onOpen((o) => o.update(partial)); },
      pulse(ms, label) { return out ? out.pulse(ms, label) : true; },
      async end(text) { if (asked) await onOpen((o) => o.end(text)); },
      async finish(reply, o = {}) {
        if (asked || o.surface !== false) return onOpen((x) => x.finish(reply, o));   // a reply, or its failure line
        onLog(`sender: ${opts.being ?? '?'} turn withheld before its room was made — nothing posted`);
      },
      async fail(e) { if (asked) await onOpen((o) => o.fail(e)); },
      get confirmedId() { return out?.confirmedId ?? null; },
      get confirmedIn() { return out?.confirmedIn ?? null; },
    };
  };
  const sender = {
    // `status`: a liveness status message, opening on that line instead of THINKING.
    // `replyIn`: the room `replyTo` (an id or a promise) lives in: a local mouth's route answer, or
    // null for this chat's connection. `replyKey`: replyTo's cross-account key, when already held.
    // `hideSilence`: an 'on' turn; a partial that may still be '…' is never shown.
    open(chatId, opts = {}) {
      if (typeof chatId === 'function') return later(chatId, opts);
      let { being = null, replyTo = null, replyIn = undefined, replyKey = null, queued = false, queuedAhead = 0, auto = false, ambient = false, whole = false, hideSilence = false, origin = null, status = null, answers = [] } = opts;
      const { bridge: bridgeForThisBeing, route: peerRoute, keyOf } = outbound(being, chatId);
      // A send the routed room refuses (the account is not in it) is re-sent to `origin`; one that
      // lands nowhere is reported once, with the bridge's reason.
      const why = (chat) => bridgeForThisBeing.sendFailure?.(chat) ?? 'the send returned nothing';
      const deliverHere = async (payload, sendOpts) => {
        const r = await bridgeForThisBeing.send(chatId, payload, sendOpts);
        if (r) return r;
        if (!origin || origin === chatId) {
          onLog(`sender: ${being} reply undeliverable to ${chatId} — notifying`);
          await onUndeliverable({ being, chatId, origin, what: 'reply', reason: why(chatId) });
          return r;
        }
        onLog(`sender: ${being} reply undeliverable to routed ${chatId} — delivering to origin ${origin}`);
        const r2 = await bridgeForThisBeing.send(origin, payload, sendOpts);
        if (!r2) {
          onLog(`sender: ${being} reply ALSO undeliverable to origin ${origin} — neither room accepted it, notifying`);
          await onUndeliverable({ being, chatId, origin, what: 'reply', reason: `routed room ${chatId} and origin ${origin} both refused the send — ${why(origin)}` });
        }
        return r2;
      };
      // mode:auto impersonates the operator: plain text, no stamp, placeholder or edits, posted once,
      // and never through the mouth. Silence or empty posts nothing. A public being takes this path
      // too (`persona` makes persona-wrap drop the visible layers); its errors go to noticeAdmin.
      const isPublic = publicOf(being) === true;
      if (auto || isPublic) {
        // confirmedId lets a caller reply to this text with the voice note.
        let sendResult = null;
        const notice = async (text) => { if (isPublic) { try { await noticeAdmin({ being, chatId, text }); } catch (e) { onLog(`sender: admin notice failed — ${e?.message ?? e}`); } } };
        return {
          activate() {},
          update() {},
          async finish(reply, { surface = true, commands = null } = {}) {
            const t = textOf(reply);
            if (surface && isPublic && reply?.failed) { await notice(`model error: ${String(reply.error ?? '').trim().slice(0, 300)}`); return; } // the CLI's error, not the being's words
            if (surface && t.trim()) { sendResult = await deliverHere(t, isPublic ? { replyTo, persona: being } : { replyTo }); return; } // plain text
            // withheld / empty → post nothing; a public being's empty turn is an admin notice
            if (surface) await notice(noReplyMark(reply));
            else if (!t.trim() && !commands?.length) await notice(BRIDGE_SILENCE);
          },
          async fail(e) { await notice(`turn failed: ${e?.message ?? e}`); },   // a human doesn't post a failure scaffold
          get confirmedId() { return sendResult?.confirmedId ?? null; },
        };
      }
      const tag = { ...stampOf(being), replyTo, ...(answers.length ? { answers: [...answers] } : {}) }; // `persona` names the being in the invisible frame (persona-wrap.mjs)
      // A peer mouth posts verbatim, so frames are wrapped here, per frame, with this node's stamp.
      // Only at the wire: fallbacks get raw text and are wrapped once downstream.
      const renderForPeer = (t) => (bridgeForThisBeing.renderFrame ? bridgeForThisBeing.renderFrame(tag, t) : t);
      // Resolved up front. A route that throws reads as "no peer", never a lost reply.
      const decided = peerRoute();
      // `replyIn` given: that room's id as is, or a local mouth's own copy, else unquoted.
      const what = status ? 'status' : 'reply';
      const quoteIn = async (via) => {
        const id = await replyTo;
        const into = via?.bridge ? via : null;
        if (id == null || (into?.bridge === replyIn?.bridge && into?.chatId === replyIn?.chatId)) return id ?? null;
        if (!into) return null;
        const memo = `${into.connection} ${into.chatId} ${id} ${replyIn?.chatId ?? chatId}`;
        let look = copies.get(memo);
        if (!look) {
          look = (async () => {
            let hit = null;
            try { hit = await peerMouth.quote?.(into, replyKey?.msgKey ? replyKey : await keyOf(id, what, replyIn)()); }
            catch (e) { hit = { reason: 'threw', detail: e?.message ?? String(e) }; }
            if (hit?.ok) return hit.msgId;
            copies.delete(memo);
            onLog(`${what} ${being}/${chatId}: '${into.connection}' cannot find #${id} on its own copy (${hit?.reason ?? 'no answer'}${hit?.detail ? `: ${hit.detail}` : ''}) — unquoted`);
            return null;
          })();
          if (copies.size >= QUOTE_MEMO_MAX) copies.delete(copies.keys().next().value);
          copies.set(memo, look);
        }
        let timer;
        const late = new Promise((done) => { timer = setTimeout(() => { onLog(`${what} ${being}/${chatId}: '${into.connection}' did not find #${id} within ${QUOTE_WAIT_MS}ms — unquoted`); done(null); }, QUOTE_WAIT_MS); });
        try { return await Promise.race([look, late]); } finally { clearTimeout(timer); }
      };
      // No mouth wired and the id in hand: the placeholder opens now.
      const route = (replyIn === undefined || (decided == null && typeof replyTo?.then !== 'function')) ? decided
        : Promise.resolve(decided).then(async (via) => { tag.replyTo = await quoteIn(via); return via; });
      // What the human has read: `tail` is the block being extended, `head` what is sealed.
      let head = '';
      let tail = '';
      const shown = () => (head ? `${head}${RETAINED_SEAM}${tail}` : tail);
      // Take the message's next value: extend the tail, or seal it and start below the seam.
      const absorb = (next) => {
        const t = String(next ?? '');
        if (!t) return shown();
        if (t.startsWith(tail)) { tail = t; return shown(); }
        head = head ? `${head}${RETAINED_SEAM}${tail}` : tail;
        tail = t;
        return shown();
      };
      // An engine may settle with only the last message, a suffix of the streamed text. If the final
      // text is already in what was read, settle on the stream instead of repeating it.
      // Whitespace-normalised, never fuzzy.
      const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const alreadyRead = (s) => { const n = norm(s); return n !== '' && norm(shown()).includes(n); };
      // The placeholder, opened once; with a mouth it waits for the route, then replays what streamed.
      let activated = false;
      let stream = null;
      let streamOpened = false;
      let streamMouth = null; // the local mouth's route answer, when the stream opened in its room
      let openedAt = 0, ended = false, lastFrame = null, pulses = 0; // liveness: post time, done, last frame, pulses
      const editable = () => now() - openedAt < LIVE_EDIT_MS;
      // `text` as a fresh message from the mouth that posted the placeholder.
      const postFresh = async (text) => { const h = mint(streamVia, text); await h?.finish?.(text); return h; };
      const push = (f) => { if (!stream || !editable()) return; lastFrame = f; stream.update?.(f); };
      // Queued placeholders differ by `ahead`, so coexisting ones resolve to their own ids.
      const placeholderText = () => ((queued && !activated) ? QUEUED(queuedAhead) : status ? withMark(status) : THINKING);
      // A stream on a connection this node holds: this being's, a local mouth's (its own room id),
      // and the peer stream's last-resort fallback.
      const openLocalStream = (on = bridgeForThisBeing, room = chatId, init = placeholderText()) => on.startStream?.(room, init, tag);
      // Mint the stream: local mouth (`.bridge`), peer mouth, or here. `text` absent = the placeholder.
      const mint = (via, text) => (via?.bridge
        ? openLocalStream(via.bridge, via.chatId, text)
        : via ? peerMouth.startStream(via, text ?? placeholderText(), { fallback: () => openLocalStream(undefined, undefined, text), render: renderForPeer }) : openLocalStream(undefined, undefined, text));
      let streamVia = null; // the route answer the placeholder opened through
      let started = false; // an open was asked for
      const openStream = (mouthChat = null, init = undefined) => {
        started = true;
        if (streamOpened) return stream;
        streamOpened = true;
        openedAt = now();
        streamVia = mouthChat;
        if (mouthChat?.bridge) streamMouth = mouthChat;
        const already = shown();
        // ambient opens on `init`, else the text so far, else the ⏳ placeholder
        stream = mint(mouthChat, ambient ? (init ?? (already ? `${already} ${LIVE_FRAME_MARK}` : undefined)) : undefined);
        if (already && !ambient) stream?.update?.(`${already} ${LIVE_FRAME_MARK}`);
        return stream;
      };
      const start = () => {
        if (started) return;
        started = true;
        if (!route) openStream();
        // A failed open is logged; finish() then posts the reply fresh.
        else route.then((peerChat) => openStream(peerChat)).catch((e) => onLog(`mouth: could not open the placeholder for ${chatId} — the reply will be posted whole: ${e?.message ?? e}`));
      };
      if (!ambient) start();
      // Set only when a fresh send replaces the stream; its confirmedId then wins.
      let fallbackResult = null;
      // A fresh message from the placeholder's mouth; sent from here if that did not deliver.
      const sayFresh = async (text) => { const fresh = await postFresh(text); if (fresh?.delivered) stream = fresh; else fallbackResult = await deliverHere(text, tag); };
      // Settle a withheld turn's placeholder on `text`; if it cannot be edited, `text` goes fresh, so
      // no ⏳ is left stuck.
      const settle = async (text) => {
        if (!stream) return;
        if (editable()) { try { await stream.finish?.(absorb(text)); if (stream.delivered === true) return; } catch { /* fresh below */ } }
        if (!text) return;
        onLog(`sender: ${being}/${chatId} placeholder could not be edited — ${JSON.stringify(text)} goes fresh`);
        await sayFresh(text);
      };
      return {
        // A queued placeholder flips to the live train when its turn starts.
        activate() { activated = true; if (queued) push(THINKING); },
        // ambient: open now (the being started working, or a human steered in).
        begin() { if (!ended && !whole) start(); }, // whole (the emoji train) opens on its first text only
        // A whole turn whose line turned out to carry no mark: begin() may open it after all. false = too late.
        allowBubble() { if (ended) return false; whole = false; return true; },
        // More lines this reply answers (a steered one the model took).
        answers(ids) { tag.answers = [...new Set([...(tag.answers ?? []), ...ids])]; stream?.answers?.(ids); },
        // absorb() must run before the push: `stream?.update?.(absorb(t))` would skip it when there
        // is no stream yet, losing the text.
        update(partial) {
          const t = textOf(partial); if (!t) return;
          // nothing is shown while the text may still be the hidden '…'
          if ((ambient || hideSilence) && SILENCE_SO_FAR.test(t)) return;
          if (ambient && !started) { absorb(t); start(); return; }
          const frame = `${absorb(t)} ${LIVE_FRAME_MARK}`; push(frame);
        },
        // Re-send the live frame with the elapsed time. false = past the edit window.
        pulse(ms, label = null) {
          if (ended || !stream) return true;
          if (!editable()) return false;
          if (label && status) status = label;
          push(liveFrame(shown() || placeholderText(), ms, pulses++));
          return true;
        },
        // Settle a status on `text` or its last frame. Never a fallback send.
        async end(text = null) {
          if (ended) return;
          ended = true;
          if (route) await route;
          if (stream && editable()) await stream.finish?.(text ?? lastFrame ?? placeholderText());
        },
        // `commands`: the verbs of a reply that was only action commands, else null.
        async finish(reply, { surface = true, commands = null, verbose = false } = {}) {
          ended = true;
          // Settle the mouth decision first: with one, the stream has opened by the time this resolves.
          const peerChat = route ? await route : null;
          const t = textOf(reply);
          // Withheld by the gate. Nothing is deleted: the placeholder settles on a mark instead.
          if (!surface) {
            // ambient and nothing posted: post nothing
            if (ambient && !started) {
              onLog(`sender: ${being}/${chatId} on-mode ambient turn withheld (${commands?.length ? commands.map((v) => `/${v}`).join(' ') : JSON.stringify(t.trim().slice(0, 40))}) — nothing posted`);
              return;
            }
            // Open it (on a peer route, on the peer's account) if the turn was withheld before the
            // route settled: a placeholder is never left stuck.
            openStream(peerChat);
            // Limb-only: verbose shows commandMark; otherwise keep what was read, else '✓'.
            if (commands?.length) {
              const settled = verbose ? commandMark(commands) : (shown() ? '' : quietLimbMark());
              await settle(settled);
              return;
            }
            // A '…' settles to '✓'; an empty turn to BRIDGE_SILENCE. Neither mark is appended to text
            // already read: that stands, only the ⏳ comes off.
            const settled = isDeliberateSilence(t) ? (shown() ? '' : quietLimbMark())
              : t.trim() ? t
              : (shown() ? '' : BRIDGE_SILENCE);
            await settle(settled);
            return;
          }
          // Surfaced: the reply, or the no-reply marker when empty. A restatement settles as read.
          const settled = t.trim() ? t : noReplyMark(reply);
          // Past the edit window the reply is a fresh message from the same mouth.
          if (stream && !editable()) {
            await sayFresh(settled);
            return;
          }
          const body = alreadyRead(settled) ? shown() : absorb(settled);
          if (ambient && !started) openStream(peerChat, body); // ambient, nothing posted yet: the reply opens on itself
          // If the stream did not deliver (local or peer), send it here: never a lost reply.
          if (stream) {
            await stream.finish?.(body);
            if (!stream.delivered) fallbackResult = await deliverHere(body, tag);
          } else {
            fallbackResult = await deliverHere(body, tag);
          }
        },
        async fail() { // visible failure: the message ends with ❌
          ended = true;
          try {
            const peerChat = route ? await route : null; // after the mouth decision, so the opened placeholder is the one edited
            if (ambient && !started) openStream(peerChat, FAIL_SUFFIX); // ambient, nothing posted yet: the failure is the message
            // The failure ends the placeholder wherever it lives; with no stream the ❌ is posted fresh.
            if (stream && editable()) await stream.finish?.(`${shown() ? `${shown()} ` : ''}${FAIL_SUFFIX}`);
            else if (stream) await postFresh(FAIL_SUFFIX);
            else await bridgeForThisBeing.send(chatId, FAIL_SUFFIX, tag);
          } catch { /* best effort */ }
        },
        // confirmedId is null after a peer-said reply (another spine's id namespace). After a local
        // mouth it is that room's id, and confirmedIn is that mouth's route answer, so the id is
        // never read in the other account's room. confirmedIn is null for this chat's connection.
        get confirmedId() { return fallbackResult ? (fallbackResult?.confirmedId ?? null) : (stream?.confirmedId ?? null); },
        get confirmedIn() { return fallbackResult ? null : streamMouth; },
      };
    },
    // A background status (liveness.mjs): said once, whole, never edited, as `being`, replying to
    // `replyTo`. auto and public beings show none. `work`: the status as data for the bridge.
    // Returns whether it landed.
    async post(chatId, text, { being = null, replyTo = null, replyIn = null, auto = false, work = null } = {}) {
      if (auto || publicOf(being) === true) return false;
      const room = typeof chatId === 'function' ? await chatId() : chatId;
      if (!room) { onLog(`sender: ${being ?? '?'} — its room could not be made, no status posted`); return false; }
      const tag = stampOf(being);
      const o = outbound(being, room);
      const ok = await o.say(async (on, at, id) => { const r = await on.send?.(at, text, { ...tag, replyTo: id, ...(work ? { work } : {}) }); return !(r?.blocked || r == null); }, { msgId: replyIn ? null : replyTo, keyOf: replyTo == null ? null : o.keyOf(replyTo, 'status', replyIn), text, tag, what: 'status' });
      if (!ok) onLog(`status ${being ?? '?'}/${room}: not delivered`);
      return ok;
    },
  };
  return sender;
}
