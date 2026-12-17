// sender.mjs — the §2c sender service: the reply train (operator 2026-06-30).
// ONE message: post "⏳ Thinking…" eagerly as a REPLY to the question — the instant
// ack AND the streaming target in one. FIXED placeholder text so the bridge resolves
// its id before any edit (and during spin-up → smooth edits, no stutter). Once tokens
// arrive it edits in place into the answer. A send failure ends it with
// "… ❌ Sending failed."; an 'on'/'auto'-mode '...' silence resolves it to the quiet limb mark
// '✓' (an edit, never deleted; a fresh '✓' when it cannot be edited) — in mention/mention-direct/accum the '...' surfaces. A
// limb-only turn's placeholder settles the same way: edited to '✓', else a fresh '✓' replies (operator 2026-10-27).
// An 'on' turn on a non-human line (`ambient`, operator 2026-10-18) opens nothing until it has text
// or begin() is called (the being started working): its quick silence posts nothing, only a log line.
//
// No SEPARATE knee-jerk message: a per-turn "📨 Sending to E..." piled up and
// cross-deleted in busy chats (its id-resolution races the next turn's). The reply's
// own reply-to quote is the ack; nothing to linger. body_emoji is enforced by the
// bridge; the train markers (⏳ / failure) are owned here. The reply carries NO inline
// end-marker: the historical signature train end-marker was REMOVED (operator
// 2026-07-12) — its successor is the `agent_signature_close` layer, applied downstream
// in beeper-port (default EMPTY → a reply renders with no end-marker unless the operator
// sets agent_signature_close).
// The live-frame marker is defined ONCE, in dispatch-line.mjs, where its recogniser
// (isLiveStreamFrame) lives — this file is the STAMPER and imports it. They were two
// independent literals, so changing either silently stopped the guard recognising real
// frames while every fixture-built test stayed green.
import { LIVE_FRAME_MARK } from '../dispatch-line.mjs';
// A target is named to the mouth by the SAME two functions the bridge mints ev.msgHash/msgTs with (makeOutbound `keyOf`).
import { crossAccountMsgKey, _msgTimestampMs } from '../bridges/beeper.mjs';
// The model's own silence word (config 40-rules.md). isDeliberateSilence = a NON-EMPTY '…'/'...'
// run — a HIDDEN one (on/auto) resolves the placeholder to the quiet limb mark '✓' below, never a
// delete, never left as '…' (operator 2026-10-08). Owned by auto-mode.mjs.
import { isDeliberateSilence } from '../auto-mode.mjs';

const FAIL_SUFFIX = '… ❌ Sending failed.';
// A turn that was MEANT to surface but produced no deliverable text (brainpool
// returned '' / whitespace, OR the spine blanked a failed turn) must
// resolve its placeholder VISIBLY — never a silent delete or a forever "⏳ Thinking…"
// (operator 2026-07-04, DEFECT 1: turn 1 vanished with its placeholder stuck). Its own
// "⚠️ …" marker; distinct from FAIL_SUFFIX (a SEND fault). It still flows through the
// port's wrapPersona, so a configured agent_signature_close layer still appends — the
// marker no longer carries a signature itself.
// It is THE failure line, and names the failure (operator 2026-11-04: "if there's a failure it has to be
// loud"): the API's refusal or error, a timeout, the engine's reason, else an empty reply.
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
// '…' is the MODEL's word (40-rules.md). The bridge must never fabricate it:
// a silence the bridge invented is indistinguishable from one the being chose.
// When the bridge has nothing from the model, it says so in its OWN voice.
const BRIDGE_SILENCE = '<received silence (error?)>';
// A partial that may still become the '…' silence: an 'on' turn shows nothing while it is this.
const SILENCE_SO_FAR = /^[\s.…]*$/;
// A LIMB-ONLY turn is not silence (operator 2026-09-01, reading his own SPOILER transcript:
// "the bridge acted on it but forgot that the reply was non empty" ... "then bridge can say
// 'processing command' (/react is a command), something like that, so that there is legible
// record of what happened"). The model DID speak — in commands — so resolving its placeholder
// with BRIDGE_SILENCE told the chat the opposite of what happened, right beside the 🤝 the same
// turn had just landed. The bridge names what it is DOING instead, in its own voice, listing the
// verbs it is about to run (the spine calls finish() BEFORE actions.execute, so "processing" is
// literally true at that instant; whether each limb LANDED is what the transcript's
// stage-direction records afterwards — dispatch-line.limbAction).
const commandMark = (verbs = []) => `⚙️ processing ${verbs.length > 1 ? 'commands' : 'command'} (${verbs.map((v) => `/${v}`).join(' ')})`;
// …BUT ONLY WHEN verbose_thinking IS ON (operator 2026-10-06: "verbose thinking is off, and yet
// [the] reaction also appear as a thinking process"). commandMark is the DEBUG/record view — the
// legible "a limb ran" line the note above keeps for the verbose reader. With verbose OFF the chat
// should show JUST the reaction (which already landed on its target, visibly). The ⏳-only
// placeholder a limb-only turn opened holds no model content, so with verbose OFF it is EDITED to
// this minimal neutral mark — never deleted (operator 2026-10-27: "nadie borra nunca nada, ningún
// bot, ni el spine"). Text already read is kept, nothing appended (the mirror of "the silence mark
// never lands beside prose", below). NOT commandMark (the record), NOT
// BRIDGE_SILENCE (a limb turn is not silence/error), NOT a faked '…' (the model's own word). The
// legible record of WHAT ran is the transcript stage-direction (dispatch-line.limbAction), written
// regardless of verbose — so suppressing this chat line drops no record.
const quietLimbMark = () => '✓';
export const THINKING = `${LIVE_FRAME_MARK} Thinking…`;   // NOT a lone emoji (renders oversized in some clients)
// A mention that arrives while THIS conversation's train is still running gets its
// OWN placeholder immediately (the operator's per-message ack), opened in the QUEUED
// state — `ahead` = how many trains run before it. When its turn starts it flips to
// THINKING (activate) and then streams. The DISTINCT text is not cosmetic only: the
// bridge resolves a placeholder's id by matching the newest message with identical
// text, so two coexisting "⏳ Thinking…" placeholders would collapse onto one id (the
// live "stuck placeholder" bug). A queued placeholder's text differs from THINKING
// and — via `ahead` — from every other queued one, so each resolves to its own id.
export const QUEUED = (ahead) => `${LIVE_FRAME_MARK} Queued (${ahead} ahead)…`;

// LIVENESS (operator 2026-10-15: "perhaps the bridge can maintain an animation"). A live message is
// re-edited with its elapsed time (src/spine/liveness.mjs). WhatsApp refuses an edit ~15 min after
// the post, so NOTHING here edits a message older than LIVE_EDIT_MS — 2 min short, for clock skew:
// past it a reply goes out fresh and the old message stays on its last frame.
export const LIVE_EDIT_MS = 13 * 60_000;
export function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}
// The ⏳ is what keeps a pulse off the record and out of the spine (dispatch-line.isLiveStreamFrame).
const withMark = (s) => (String(s).includes(LIVE_FRAME_MARK) ? String(s) : `${s} ${LIVE_FRAME_MARK}`);
// Pulse n shows LIVE_TICKS[n % 2] on every live message (operator 2026-10-15/16).
export const LIVE_TICKS = ['⤴️', '↪️'];
export const liveFrame = (base, ms, n = 0) => `${withMark(base)} ${LIVE_TICKS[n % 2]} ${elapsed(ms)}`;
// What liveFrame appends to its base, as a regex source (stop-guard's status line).
export const LIVE_TICK_SUFFIX = ` (?:${LIVE_TICKS.join('|')}) \\d+(?:s|m\\d{2}s|h\\d{2}m)`;

// THE MESSAGE IS APPEND-ONLY (operator 2026-08-28: "the message is replaced for a 'final'
// message, and the in-transit thinking is deleted … sometimes it is writing something and
// then boom, it changes … the messages should also be stable").
//
// The living mirror is ONE message edited in place, and every edit used to SUPERSEDE the
// last: `update()` assigned the whole partial, `finish()` posted the settled text whole.
// When the settled text is not an EXTENSION of what streamed — warm-cli resolves with
// `ev.result` (the LAST assistant message, not the accumulated train) and codex assigns
// `currentTurn.text = item.text` wholesale on item/completed — the last edit ERASED what a
// human had already read.
//
// So the message is now kept append-only: an extension grows the tail in place (the ordinary
// token stream, unchanged), a DIVERGENCE seals what was already read above this seam and
// writes the new text below it. Every value the message takes has its predecessor as a
// literal PREFIX — which is exactly what "nothing shown is ever removed" reduces to.
// The settled answer is therefore always the LAST block, where a chat reader's eye lands.
//
// IT CARRIES NO LIVE_FRAME_MARK, and that is load-bearing, not cosmetic: a peer node
// classifies a streaming frame by that marker's PRESENCE (dispatch-line.isLiveStreamFrame,
// 372c17f) and drops it from the record. A seam containing ⏳ would make every settled
// message look transient to an observing node and vanish from its transcript.
export const RETAINED_SEAM = '\n\n— ↓ reply —\n\n';

// ── WHICH MOUTH SAYS IT (operator 2026-09-05, the peer-spine mouth link) ──────────────────────
// One machine, two spines, one Beeper account each, differing only by EGPT_HOME. The PRIMARY is
// the ear and the brain — it receives, logs, gates and runs the turn exactly as it always has —
// and when it wants to reply it hands the finished text to the SECONDARY over a loopback link,
// and the secondary says it on the OTHER account (src/shell/peer-mouth.mjs; the whole arrangement
// is in src/shell/mouth.mjs's header).
//
// THE DECISION IS MADE HERE AND NOWHERE ELSE, because this is THE reply path: every persona reply
// on every surface is opened by open() below. `peerMouth` is boot's injected pair — route(chatId)
// answers "should the peer say this one?" (it does when the peer's account is a participant of
// the chat) with the RAW chat payload the key is computed from, and startStream(chat, init, …)
// opens the reply on that account. ABSENT (the ordinary single-account node) ⇒ not one line of
// this runs and the sender behaves byte-identically, which is the whole additivity requirement.
//
// FALL BACK, NEVER GO SILENT — the INVERSE of the fail-closed rule the mouth's own refusals
// follow, and the difference is worth stating. Refusing to POST INTO A CHAT is fail-closed
// because a reply in the wrong chat is public before anyone notices and cannot be taken back.
// Refusing to REPLY AT ALL is not the same trade: a reply that comes out of the wrong mouth is
// cosmetic. So every failure the link can produce — unreachable, no-key, no-match, ambiguous,
// send-failed, a handler that threw — falls back to posting on THIS node's own account, loudly
// logged. The transport reports every refusal back over the same socket for exactly this.
//
// THE TRAIN GOES WHEREVER THE MOUTH IS (operator 2026-09-05, "it's working, but please let's
// recover the thinking train"). The first cut of the link carried a FINISHED line and nothing
// else, so a peer-routed reply had no placeholder at all: silence, then the whole answer at once,
// while a local one shows "⏳ Thinking…" immediately and edits it in place as the tokens land.
// The link carries the train now — src/shell/peer-mouth.mjs startPeerStream — and it does so
// WITHOUT any message identity crossing the wire: the receiver keeps the live stream object and
// hands back an opaque id of its own (src/shell/mouth.mjs).
//
// WHICH IS WHY THE ONLY THING THE ROUTE DECIDES HERE IS WHICH FACTORY MINTS THE STREAM. A peer
// stream implements the SAME surface a local one does — update / awaited finish / delivered /
// confirmedId — so everything past that line is the code this file already had, the §7 fallback
// included: `delivered === false` means "it was not said", whether the stream was this account's
// or the peer's, and it has always meant "send it fresh here". There is no second finish path.
//
// THE WRAP IS THIS SIDE'S JOB, THOUGH (operator 2026-09-05). The mouth posts VERBATIM by contract,
// so the two factories are NOT symmetric about signing: a local stream is wrapped one layer down,
// in beeper-port, and a peer stream has no layer down at all. `renderForPeer` below closes that —
// see its note. Beyond the pixels it buys one thing worth naming, and one it does not:
//   IT DOES fix the PROVENANCE of the reply coming back. The brain is in the same chat, so the
//   line the mouth posts arrives here as an ordinary inbound from the other account, and the
//   bridge's own-send suppression cannot help (it is id-based — beeper.mjs wasSentByUs — and those
//   ids belong to the other spine). Unsigned it read as a HUMAN turn (stop-guard.isHumanTurn) and
//   RESET the very loop counter that exists to stop two spines answering each other; signed, its
//   node id is legible (identity.build) and it counts as node-committed instead.
//   IT DOES NOT keep that copy off the record or away from the router. The transcript ingestion
//   (spine.mjs, "THE INGESTION POINT") logs every non-transit inbound regardless of provenance, and
//   the frame still reaches the router — fromOtherNode is FALSE for our OWN node name, and nothing
//   in src/ calls it anyway (spine.mjs's InboundEvent note: provenance "does NOT gate waking").
//   What actually keeps the reply from being answered is that it mentions nobody.
//
// THE STREAM IS STILL OPENED LAZILY on a peer-configured node, because the route has to settle
// before there is a factory to choose — a cached membership read, normally landing before the
// first token. What changed is what happens when it says "peer": the placeholder used to be
// SUPPRESSED (nothing was posted anywhere until the answer was finished) and is now OPENED ON THE
// PEER'S ACCOUNT. THE SEAM, stated plainly: a node with a peer pays the membership read plus one
// loopback hop before its "⏳" appears; a node without one is untouched.
//
// bridgeOf (operator 2026-08-30, multi-connection Beeper): OPTIONAL (being) => Bridge, resolved
// PER open() CALL (open() already receives `being`) — a node wired to more than one Beeper
// connection routes each being's reply through its OWN bridge. Absent, or returning nullish for
// a given being, falls straight back to the single `bridge` above — BYTE-IDENTICAL to before for
// every caller that only passes `bridge` (memberSender, every existing test).
//
// PURELY OUTBOUND, and now provably so (operator 2026-09-10): boot resolves this from `outboundOf`
// — an agent's own `use:` (alias `beeper_connection`), else the node's default output connection
// — which is one HALF of what used to be a single binding that also decided what the node could
// HEAR. Nothing here can move an ear; boot's inboundConnections/inboundOf is the other half, and
// the router's connection gate is its only reader.

/**
 * WHICH CONNECTION DOES THIS OUTBOUND GO OUT ON — THE ONE ANSWER (operator 2026-09-07).
 *
 * Everything above was true of the REPLY and of nothing else, and that was the defect. The
 * per-being half — `bridgeOf(being) ?? bridge` — had been COPY-PASTED into four places, and only
 * this file's copy also asked the mouth. Live consequence, in a group holding both accounts: a
 * message steered into a running turn was 👀'd by the PRIMARY while the answer came from the
 * SECONDARY, so the read receipt and the reply pointed at different accounts.
 *
 * The four sites now ask THIS, and it answers both halves at once:
 *   src/spine/turns.mjs        the steer 👀
 *   src/spine/sender.mjs       the reply (below)
 *   src/spine/reply-actions.mjs  the limbs (/react, /reply, /media, /edit)
 *   src/spine/spine.mjs        the voice-out media attach
 * …and boot's own lines (command replies, the lifecycle announces, the STOP line, the Self alert,
 * heartbeat posts) ask it too, through `say` (src/spine/boot.mjs `sayOnce`).
 *
 * `bridge` is the connection THIS being's own sends ride — the operator's fail-safe half, which
 * can never be wrong. `route()` is the peer question, and it is a THUNK on purpose: a caller that
 * cannot act on the answer (mode:auto below, which is never routed) must not pay the membership
 * read to receive it. Nullish peerMouth ⇒ null ⇒ no peer was ever consulted, which is the whole
 * additivity requirement in one expression.
 *
 * …AND THE CHAT IS PART OF THE QUESTION (operator 2026-09-11): *"inter-spine messaging chat-group
 * matching is first done by name and members. if rodz is not in, reply flows back from primary."*
 * `bridgeOf` was asked about the BEING alone, so a reply the peer mouth could not place went out
 * on the being's own `use:` — and one real chat is a DIFFERENT Matrix room per Beeper account
 * (crossAccountChatKey's header, measured live), so a chatId heard on one connection names a room
 * the other install is not in. That is not the wrong voice, it is a room that does not exist.
 *
 * So the chat goes to the resolver too. Boot's answer (src/spine/boot.mjs outboundConnectionFor)
 * is: the being's own connection whenever it CAN REACH this chat — the same Beeper account, or a
 * chat this node cannot place at all (a synthesized turn, a heartbeat, the console) — and the
 * connection the chat LIVES ON otherwise. Boot knows that from two facts: the connection the chat
 * ARRIVED on, and this node's own declared Self chat, which is a room on its ear whether anything
 * has arrived yet or not (which is what lets a node-level announce ask the same question at boot).
 * A one-argument `bridgeOf` — every test that injects one — simply ignores the extra argument and
 * answers exactly as it did before.
 *
 * IT MOVES ONLY THE LOCAL HALF. `route()` is the mouth's own answer and is decided in
 * src/spine/boot.mjs makePeerMouth; this is where the reply lands when no mouth takes it.
 *
 * …AND THE BEING GOES TO `route()` TOO (operator 2026-09-12): *"if secondary is present it should
 * be used as mouth… all agents use secondary to speak, when present."* WHICH connection is the
 * mouth is a per-AGENT fact (its `use:`, else the node's default output), so the mouth cannot be
 * resolved without knowing who is replying. It was not passed, and could not have been, while the
 * only mouth was a peer spine — that one is a property of the node.
 *
 * `react()` IS THE ONE PLACEMENT OF A REACTION (2026-09-16), shared by the steer ✍️/👍
 * (turns.mjs) and the /react limb (reply-actions.mjs). Live on kg the limb reacted on the EAR —
 * `bridge` above — so the 👍 came from the operator's own account while the reply came from the
 * mouth; the steer ack already asked route() first. Moved here from turns.mjs so both ask it:
 *   no mouth    ⇒ nothing is placed, logged (2026-10-18): the only account is the operator's.
 *                 A removal still runs on `bridge` (a stale 🎧 from before). A limb whose account
 *                 is the being's own (`beingAccount`, the Telegram bot) reacts on `bridge`.
 *   holder IS the mouth ⇒ `bridge` reacts with the local `msgId`. A throw propagates:
 *                 each caller already had its own handling for that.
 *   a mouth     ⇒ the mouth reacts on ITS OWN copy, named by the cross-account key `keyOf()`
 *                 yields — a THUNK for the same reason route() is: the no-mouth path must not pay
 *                 for a read it cannot use. Every failure ends with NO REACTION ANYWHERE and a line
 *                 naming why: a missing reaction is cosmetic, one from the wrong account is the bug.
 *   a mouth with no room in this chat ⇒ nothing, logged (2026-10-18) — except the /react limb, which
 *                 reacts from the ear (2026-12-17, dispatch.react_without_mouth; 'none' = nothing).
 * Returns whether it landed (the limb's `ran` is written from it).
 * `{ remove: true }` TAKES ONE BACK OFF the same way — the connection's own bridge, or the mouth on
 * its own copy — and `{ temporary: true }` places one that will be: the 🎧 listening mark
 * (src/bridges/beeper.mjs, 2026-09-16), the only reaction the spine removes. A peer-spine mouth has
 * no verb that removes, so a temporary mark is not placed there at all.
 *
 * `say()` IS THE SAME PLACEMENT FOR A LIMB THAT SAYS SOMETHING (2026-09-16) — /reply and /media;
 * and, by the ruling "every output of the spine comes through the mouth" (same day), /edit, the
 * voice attach and boot's own lines. Live in a WhatsApp group: being-stamped /reply quotes went out
 * from the OPERATOR's account, because they rode `bridge` (the ear) with the ear's id.
 * `act(on, room, id)` is the output's own send, handed whichever account says it and the target's
 * id IN THAT ACCOUNT'S ROOM:
 *   no mouth    ⇒ `bridge`, this chat, the local `msgId` — exactly as before. A throw propagates.
 *   local mouth ⇒ the mouth's bridge, ITS OWN room (route() resolved it, as for a reply), and its
 *                 own copy of the target, found by the key `keyOf()` yields (boot's `quote`).
 *                 `msgId` is the target's id on `bridge` and may be null where the target lives
 *                 only on the mouth (the voice attach's text); `keyOf` is what the mouth is told.
 *                 THE FLOOR IS NOT /react's: a target that cannot be found (unkeyable, no match,
 *                 ambiguous, past the lookback) hands `act` a null id and says why — a reply or a
 *                 voice note then goes UNQUOTED from the mouth, never dropped; an /edit, which
 *                 needs the message itself, refuses it (reply-actions.mjs).
 *   peer mouth  ⇒ the link has no verb that quotes and none for media or edits: a line's `text` is
 *                 said unquoted through the same reply train the sender opens, rendered with the
 *                 sender's wrap; anything without `text` is a line this mouth cannot say.
 * A mouth that cannot say it at all ends where the sender's §7 fallback ends an ordinary reply:
 * this account says it, as before, loudly. Returns whether it landed.
 *
 * `keyOf(msgId, what, at)` IS HOW AN OUTPUT NAMES ITS TARGET TO THE MOUTH — the target's
 * cross-account key, read off the copy held by `at` ({ bridge, chatId, connection }: a local
 * mouth's room) or, by default, off this chat's own connection, where the '#<id>' a limb emits
 * lives. A THUNK, so the no-mouth path never reads a message list. Shared by /react, /reply, /edit
 * and the voice attach.
 */
// onReacted({ chatId, msgId, being, emoji, remove, account }): each reaction react() placed or took off, on the line's
// own id; account: 'here' (the holder's) or the mouth's connection (an app door shows it, app-door.mjs).
export function makeOutbound({ bridge, bridgeOf = null, peerMouth = null, onReacted = null, onLog = () => {} } = {}) {
  return (being, chatId = null) => {
    const out = {
      bridge: bridgeOf ? (bridgeOf(being, chatId) ?? bridge) : bridge,
      route: () => (peerMouth ? Promise.resolve().then(() => peerMouth.route(chatId, being)).catch((e) => { onLog(`mouth: could not decide the route for ${chatId} — posting locally: ${e?.message ?? e}`); return null; }) : null),
      // May a being react here? A mouth, or a limb whose account is the being's own (a bot: `beingAccount`).
      // A chat a limb owns is the limb's to answer (boot makeLimbAwareBridge `reactsAsBeing`, 2026-11-03):
      // the chatbox and the console have no reactions, whatever else this node holds.
      reacts: () => out.bridge?.reactsAsBeing?.(chatId) ?? (!!peerMouth || out.bridge?.beingAccount === true),
      // CAN A TEMPORARY MARK GO ON A MESSAGE HERE AND COME BACK OFF — react()'s own branches for
      // `temporary`, nothing placed (the emoji train, 2026-11-03): the mouth's own room, or the holder
      // when it is the mouth; never a peer link (no verb takes one back), never a chat the mouth is not in.
      async canMark() {
        if (!out.reacts()) return false;
        const says = out.route();
        const mouthChat = says ? await says : null;
        if (mouthChat) return !!mouthChat.bridge;
        if (peerMouth?.mouthIsElsewhere?.(chatId, being)) return false;
        return typeof out.bridge?.react === 'function';
      },
      // `wait`: how long a local mouth waits for its own copy to arrive (the emoji train's 👾, 2026-11-03).
      // `here`: by the account holding the chat, by its own id — the train at first byte (operator 2026-11-04).
      async react(msgId, emoji, keyOf, what = 'react', { remove = false, temporary = false, wait = null, here = false } = {}) {
        // NO MOUTH ON THIS NODE — one account, the operator's (operator 2026-10-18): a reaction from
        // it is his own, so none is placed (taking one off still works: a stale 🎧 from before).
        // The /react limb says it as a quoted line instead. A limb's chat with no reactions (chatbox, console): quietly.
        if (!out.reacts() && !remove) { if (out.bridge?.reactsAsBeing?.(chatId) == null) onLog(`${what} ${being}/${chatId}: no mouth account on this node — no ${emoji} placed`); return false; }
        const landed = (account) => (ok) => {
          if (ok && onReacted) { try { onReacted({ chatId, msgId, being, emoji, remove, account }); } catch (e) { onLog(`${what} ${being}/${chatId}: onReacted — ${e?.message ?? e}`); } }
          return ok;
        };
        const onHolder = async () => landed('here')(await (remove ? out.bridge.unreact?.(chatId, msgId, emoji) : out.bridge.react?.(chatId, msgId, emoji)));
        if (here) return onHolder();
        const says = out.route();
        const mouthChat = says ? await says : null;
        // A being reacts ONLY through its mouth (operator 2026-10-18): where the mouth is a different
        // account from the chat's holder but has no room here (not a member, or its route could not
        // be decided), nothing is placed — from the ear it came back as the operator's own reaction.
        // A holder that IS the mouth reacts from its own bridge.
        if (!mouthChat && peerMouth?.mouthIsElsewhere?.(chatId, being)) {
          // The /react limb only (operator 2026-12-17): dispatch.react_without_mouth 'ear' (default) places it from the
          // holder through onHolder, so the bridge's own-placement ledger drops the echo; 'none' places nothing.
          if (what === 'react' && !temporary && !remove && (peerMouth.reactWithoutMouth?.() ?? 'ear') === 'ear') {
            onLog(`${what} ${being}/${chatId}: the mouth has no room in this chat — ${emoji} placed from the ear account (dispatch.react_without_mouth)`);
            return onHolder();
          }
          onLog(`${what} ${being}/${chatId}: the mouth has no room in this chat — no ${emoji} from either account`);
          return false;
        }
        if (!mouthChat) return onHolder();
        // The mouth's own refusals are logged by name where they happen; this line says what it cost.
        const who = mouthChat.connection ? `'${mouthChat.connection}'` : 'the peer';
        // A TEMPORARY mark must come back off from the account that placed it, and a peer spine's link
        // has no verb that removes a reaction (src/shell/mouth.mjs) — so it is not placed at all.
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
      // The reactions the account react() would use shows on the message, its own only (the bridge's
      // ownReactions, 2026-11-25): their keys, or null when they cannot be read (no such read, a peer link).
      async ownReactions(msgId, keyOf, { here = false } = {}) {
        if (here) return (await out.bridge.ownReactions?.(chatId, msgId)) ?? null;
        const says = out.route();
        const mouthChat = says ? await says : null;
        if (!mouthChat) return peerMouth?.mouthIsElsewhere?.(chatId, being) ? null : ((await out.bridge.ownReactions?.(chatId, msgId)) ?? null);
        if (!mouthChat.bridge) return null;
        return (await peerMouth.ownReactions?.(mouthChat, await keyOf())) ?? null;
      },
      // Does a local mouth on another account hold its own copy of the message `keyOf` names, within
      // `wait` (the train's handover, 2026-11-04)? false: none, or no such mouth.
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
        const says = out.route();                         // null with no mouth wired — never awaited, so that path is untouched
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

// A local mouth's lookup of its own copy of the quoted message (open's quoteIn: two Beeper lists).
// Past this the placeholder opens unquoted rather than late.
const QUOTE_WAIT_MS = 1000;
const QUOTE_MEMO_MAX = 200;

// publicOf(being) / noticeAdmin({ being, chatId, text }) (2026-10-15): a PUBLIC being
// (agents.<name>.public) takes the plain branch below, and its error lines go to noticeAdmin
// (boot: the log channel, log_to_group else admin_channel) instead of the chat.
export function createSender({ bridge, bridgeOf = null, bodyEmojiOf = () => null, labelOf = () => null, agentSignatureOpenOf = () => '', agentSignatureCloseOf = () => '', peerMouth = null, publicOf = () => false, noticeAdmin = async () => {}, onUndeliverable = () => {}, onLog = () => {}, now = () => Date.now() } = {}) {
  if (!bridge) throw new Error('createSender: bridge is required');
  const textOf = (v) => (typeof v === 'string' ? v : v?.text ?? '');
  // A being's stamp, as every message it says carries it. The per-AGENT signature WRAP (operator
  // 2026-07-12): agent_signature_open/close bracket the stamped reply as the INNER layer (the bridge
  // does the concentric wrap in beeper-port). Resolved per-being here (agent → node → ''); default
  // empty → nothing added. agent_signature_close is the SOLE agent close now — the historical inline
  // signature end-marker was removed 2026-07-12.
  const stampOf = (being) => ({ bodyEmoji: bodyEmojiOf(being), label: labelOf(being), agentSigOpen: agentSignatureOpenOf(being), agentSigClose: agentSignatureCloseOf(being), persona: being });
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onLog });
  const copies = new Map();   // one lookup per message and mouth room, shared by concurrent opens; misses are dropped
  // `chatId` a function → a room made only once the reply has something to post (a side group not made
  // yet, gating.decide): asked at the first real text or a surfaced finish (a reply, or a failure: 2026-11-04), at once for a status. A
  // silence asks nothing. The reply then opens there like any other.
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
    // `status`: a liveness status message (src/spine/liveness.mjs) — opens on that line instead of THINKING.
    // `replyIn`: the room `replyTo` (an id, or a promise of one) lives in — a local mouth's route answer, or
    // null for this chat's own connection. Given, the quote is resolved for the room the stream opens in.
    // `replyKey`: replyTo's cross-account key ({ msgKey, timestamp }) when the caller holds it (the
    // inbound event's own) — the mouth is told it as is, with no list read to compute it.
    // `hideSilence`: an 'on' turn — a partial that may still be its '…' silence is never shown (operator 2026-10-18).
    open(chatId, opts = {}) {
      if (typeof chatId === 'function') return later(chatId, opts);
      let { being = null, replyTo = null, replyIn = undefined, replyKey = null, queued = false, queuedAhead = 0, auto = false, ambient = false, whole = false, hideSilence = false, origin = null, status = null, answers = [] } = opts;
      const { bridge: bridgeForThisBeing, route: peerRoute, keyOf } = outbound(being, chatId);
      // ROUTED-TARGET FALLBACK (never a silent drop): a send the sending account can't place on the
      // routed room (a super/alias room it isn't a member of → resolveChatId null → DROPPED) re-sends
      // to the origin chat. origin unset / == chatId ⇒ byte-identical to before. When the mouth is
      // the sender it may be in NEITHER (not the base chat either) → both sends null: NOT a silent
      // return — notify (onUndeliverable, default no-op → byte-identical when unset), so the drop is
      // at least surfaced to the logging group instead of vanishing.
      // Any reply that lands nowhere is reported ONCE, with the bridge's reason (operator 2026-10-19).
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
      // mode:auto — E impersonates the operator, so the reply is PLAIN operator text:
      // NO persona line (no body_emoji/label tag passed → the port stamps nothing), no
      // end-marker, and NO thinking scaffold — no "⏳ Thinking…" placeholder, no streamed
      // edits, no queued placeholder. It posts ONCE, complete, when the turn finishes, the
      // way a human types a single message. A withheld ('…' silence, surface:false) or
      // empty reply posts NOTHING — silence is a valid operator move.
      //
      // AND IT IS NEVER ROUTED THROUGH THE PEER MOUTH: the point of mode:auto is that the reply
      // looks like the OPERATOR typed it, on the operator's own account. Saying it from the
      // second account would defeat exactly the thing the mode exists for.
      // A PUBLIC being (2026-10-15) takes this same plain path: the lead sees only the reply. Its
      // `persona` rides the send so persona-wrap drops the stamp and visible layers; what would
      // have been an error line in the chat goes to noticeAdmin instead.
      const isPublic = publicOf(being) === true;
      if (auto || isPublic) {
        // sendResult (operator 2026-08-10, voice-reply-as-a-reply-to-the-text chunk): the
        // delivered message's own confirmedId, exposed so a caller can thread a FOLLOW-UP
        // send (the synthesized voice note) as a reply TO this text once it's out.
        let sendResult = null;
        const notice = async (text) => { if (isPublic) { try { await noticeAdmin({ being, chatId, text }); } catch (e) { onLog(`sender: admin notice failed — ${e?.message ?? e}`); } } };
        return {
          activate() {},
          update() {},
          async finish(reply, { surface = true, commands = null } = {}) {
            const t = textOf(reply);
            if (surface && isPublic && reply?.failed) { await notice(`model error: ${String(reply.error ?? '').trim().slice(0, 300)}`); return; }   // the CLI's error, not the being's words
            if (surface && t.trim()) { sendResult = await deliverHere(t, isPublic ? { replyTo, persona: being } : { replyTo }); return; }   // plain text: no bodyEmoji/label, no end-marker
            // withheld / empty → post nothing; a public being's empty turn is an admin notice
            if (surface) await notice(noReplyMark(reply));
            else if (!t.trim() && !commands?.length) await notice(BRIDGE_SILENCE);
          },
          async fail(e) { await notice(`turn failed: ${e?.message ?? e}`); },   // a human doesn't post a failure scaffold
          get confirmedId() { return sendResult?.confirmedId ?? null; },
        };
      }
      const tag = { ...stampOf(being), replyTo, ...(answers.length ? { answers: [...answers] } : {}) };   // the bridge enforces the persona stamp (emoji + label) + wraps the layers from these; `persona` names the being in the invisible frame (persona-wrap.mjs)
      // WHOSE STAMP A PEER-SAID REPLY CARRIES: THIS node's, the BRAIN's (operator 2026-09-05, "if
      // an receives 'e hi' if Rodz is present let him reply as the king"). A routed reply used to
      // cross the wire as bare text and be posted bare, because the mouth posts VERBATIM by
      // contract — so the same being read "🤴 King Ken: … 🏰" in one chat and naked in the next.
      // The frame is rendered HERE instead, through the very wrap the local stream one line down
      // would have used, `tag` and all: the reply carries this being's persona stamp, this node's
      // bridge signature and this node's invisible node id even though the other account's name is
      // on the message. Wrapping on the MOUTH was the alternative and is worse — it would have to
      // be told the brain's persona, emoji and signature over the wire, strictly more coupling for
      // the same pixels, and a second definition of a stamp persona-wrap.mjs owns alone.
      //
      // It is a RENDERER, applied per frame at the wire and to nothing else (peer-mouth.mjs's
      // `wire`), so every frame is built from the raw core and the §7 fallback and the peer's own
      // tier-3 local stream still get RAW text — which the ordinary local path then wraps exactly
      // once, as it always has. A bridge with no renderFrame (the shell port, a test fake) is
      // never on this path anyway (the console is never routed), and hands the text over unchanged.
      const renderForPeer = (t) => (bridgeForThisBeing.renderFrame ? bridgeForThisBeing.renderFrame(tag, t) : t);
      // WHICH MOUTH SAYS IT (header). Started HERE, at the top of the reply, so the answer is in
      // hand by the time there is anything to show. A route that throws — or a peerMouth that
      // throws synchronously — reads as "no peer": never a lost reply. Absent peerMouth ⇒ null ⇒
      // the local stream opens immediately below, exactly as it always has.
      const decided = peerRoute();
      // `replyIn` given: that room's id as-is, a local mouth's own copy (keyOf + quote, as `say`), else unquoted.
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
      // No mouth wired and the id in hand: the placeholder opens now, as it always has.
      const route = (replyIn === undefined || (decided == null && typeof replyTo?.then !== 'function')) ? decided
        : Promise.resolve(decided).then(async (via) => { tag.replyTo = await quoteIn(via); return via; });
      // What the human has already read, in two parts: `tail` is the block the current
      // frame extends, `head` everything sealed behind a seam. See RETAINED_SEAM.
      let head = '';
      let tail = '';
      const shown = () => (head ? `${head}${RETAINED_SEAM}${tail}` : tail);
      // Absorb the message's next value and return the text to display. EXTENSION → the tail
      // grows in place (the common case: no seam, no duplication, the settled answer reads as
      // the whole message). DIVERGENCE → seal the tail into `head` and start a new one below
      // the seam. Never removes; the previous rendering is always a prefix of the new one.
      const absorb = (next) => {
        const t = String(next ?? '');
        if (!t) return shown();
        if (t.startsWith(tail)) { tail = t; return shown(); }
        head = head ? `${head}${RETAINED_SEAM}${tail}` : tail;
        tail = t;
        return shown();
      };
      // RESTATEMENT vs DIVERGENCE (operator 2026-10-06, the live double: E's answer posted, then
      // the seam, then the SAME answer reworded). warm-cli streams the WHOLE train (acc = ALL the
      // assistant messages) but settles ccode with `ev.result` — only the LAST message, which on a
      // multi-message turn is a byte-SUFFIX of the train, never its prefix. absorb() tests only a
      // PREFIX, so it reads that final as a divergence, seals it behind the seam and the answer
      // shows twice. The distinction the fix needs is cleanly decidable from the two values: when
      // the settled body is ALREADY in what was read, the stream is the fuller rendering — settle
      // on it (no seam, no re-append). When it is NOT (a genuinely new final the human never saw —
      // the 2026-08-28 "never erase read text" case the seam exists for), absorb keeps both.
      // Whitespace-normalized so the '\n' message boundary and trimming never defeat the match;
      // never fuzzy, so a final carrying new content can never be silently dropped.
      const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const alreadyRead = (s) => { const n = norm(s); return n !== '' && norm(shown()).includes(n); };
      // THE PLACEHOLDER, opened once. With NO peer this runs on the next line, at the exact moment
      // it always has, with `shown()` still empty — so the call is byte-identical to the one that
      // used to sit here. With a peer it waits for the route and then opens on whichever account
      // is going to say this reply, replaying whatever streamed in the meantime so nothing a human
      // should have seen is lost.
      let activated = false;
      let stream = null;
      let streamOpened = false;
      let streamMouth = null;                          // the LOCAL mouth's route answer, when the stream was opened in its room (confirmedIn)
      let openedAt = 0, ended = false, lastFrame = null, pulses = 0;   // liveness: the post time (edit window), done, last frame shown, pulses shown
      const editable = () => now() - openedAt < LIVE_EDIT_MS;
      // Past the edit window: `text` as a fresh message from the mouth that posted the placeholder.
      const postFresh = async (text) => { const h = mint(streamVia, text); await h?.finish?.(text); return h; };
      const push = (f) => { if (!stream || !editable()) return; lastFrame = f; stream.update?.(f); };
      // The text the placeholder opens with. A QUEUED one differs from THINKING and, via `ahead`,
      // from every other queued one, which is what keeps two coexisting placeholders resolvable to
      // their own message ids (see QUEUED).
      const placeholderText = () => ((queued && !activated) ? QUEUED(queuedAhead) : status ? withMark(status) : THINKING);
      // A STREAM ON A CONNECTION THIS NODE HOLDS — this being's own by default, and also the LAST
      // RESORT the peer stream falls back to when it can neither stream nor speak through the peer
      // (peer-mouth.startPeerStream, tier 3), which is why it is a factory rather than an inline
      // call: only this file knows the chat, the tag and the placeholder, so it is this file that
      // hands the fallback over. Tier 3 calls it with NO arguments and therefore gets exactly the
      // stream it always got.
      //
      // THE TWO ARGUMENTS ARE FOR THE LOCAL MOUTH (operator 2026-09-12). When the mouth is another
      // connection ON THIS NODE, the reply is an ORDINARY local stream — opened on that
      // connection's bridge, in that account's OWN room id for this chat (boot's route() resolves
      // it; src/spine/boot.mjs makePeerMouth). Same factory, same tag, same wrap one layer down in
      // beeper-port: there is no second sender and no second definition of what a reply looks
      // like, only a different bridge and a different room.
      const openLocalStream = (on = bridgeForThisBeing, room = chatId, init = placeholderText()) => on.startStream?.(room, init, tag);
      // THE ONE DECISION (header): which factory mints the stream. All three hand back the same
      // surface, so nothing below this line knows or cares which mouth it is driving. A LOCAL
      // mouth is told apart from a PEER one by `.bridge`, which only the local answer carries.
      // `text`: a fresh message from that same mouth (a late reply); absent = the placeholder.
      const mint = (via, text) => (via?.bridge
        ? openLocalStream(via.bridge, via.chatId, text)
        : via ? peerMouth.startStream(via, text ?? placeholderText(), { fallback: () => openLocalStream(undefined, undefined, text), render: renderForPeer }) : openLocalStream(undefined, undefined, text));
      let streamVia = null;                            // the route answer the placeholder was opened through
      let started = false;                             // an open was asked for (ambient: not before there is text)
      const openStream = (mouthChat = null, init = undefined) => {
        started = true;
        if (streamOpened) return stream;
        streamOpened = true;
        openedAt = now();
        streamVia = mouthChat;
        if (mouthChat?.bridge) streamMouth = mouthChat;
        const already = shown();
        // ambient: the message opens on `init`, else the text so far, else (begin) the ⏳ placeholder
        stream = mint(mouthChat, ambient ? (init ?? (already ? `${already} ${LIVE_FRAME_MARK}` : undefined)) : undefined);
        if (already && !ambient) stream?.update?.(`${already} ${LIVE_FRAME_MARK}`);
        return stream;
      };
      const start = () => {
        if (started) return;
        started = true;
        if (!route) openStream();
        // …and a placeholder that cannot be opened is LOGGED, never an unhandled rejection: on the
        // no-peer path a throwing startStream propagates out of open() as it always has, but on this
        // path there is no caller left to catch it. finish() then finds no stream and posts the
        // reply fresh, which is the branch it already has for a bridge with no streaming at all.
        else route.then((peerChat) => openStream(peerChat)).catch((e) => onLog(`mouth: could not open the placeholder for ${chatId} — the reply will be posted whole: ${e?.message ?? e}`));
      };
      if (!ambient) start();
      // fallbackResult (operator 2026-08-10, voice-reply-as-a-reply-to-the-text chunk): set
      // ONLY when the §7 fallback below fires (a FRESH send, not an edit-in-place) — its own
      // confirmedId then supersedes the stream's, which never delivered.
      let fallbackResult = null;
      // A fresh message from the placeholder's mouth; the §7 fallback if that did not deliver.
      const sayFresh = async (text) => { const fresh = await postFresh(text); if (fresh?.delivered) stream = fresh; else fallbackResult = await deliverHere(text, tag); };
      // A withheld turn settles its placeholder on `text`; past the edit window, or when the edit
      // fails, `text` goes fresh — never a stuck ⏳ (operator 2026-10-19).
      const settle = async (text) => {
        if (!stream) return;
        if (editable()) { try { await stream.finish?.(absorb(text)); if (stream.delivered === true) return; } catch { /* fresh below */ } }
        if (!text) return;
        onLog(`sender: ${being}/${chatId} placeholder could not be edited — ${JSON.stringify(text)} goes fresh`);
        await sayFresh(text);
      };
      return {
        // A queued placeholder flips from the queue into the live train the instant
        // its turn starts (before the first token), so the user sees it move. No-op
        // for a placeholder that was never queued.
        activate() { activated = true; if (queued) push(THINKING); },
        // ambient: open the train now (the being started working, or a human steered in). No-op otherwise.
        begin() { if (!ended && !whole) start(); },   // whole (the emoji train): opens on its first text only
        // More lines this reply answers (a steered one the model took): on the reply's tag for a message not yet open, else on its message.
        answers(ids) { tag.answers = [...new Set([...(tag.answers ?? []), ...ids])]; stream?.answers?.(ids); },
        // absorb() runs UNCONDITIONALLY, before the push. `stream?.update?.(`${absorb(t)} …`)`
        // reads as if it did, but optional chaining short-circuits the WHOLE call expression —
        // arguments included — so with no stream yet (a peer route being resolved, or a peer
        // route outright) the running text was silently never accumulated, and a fallback post
        // would have carried only the settled value with the narration above it lost.
        update(partial) {
          const t = textOf(partial); if (!t) return;
          // on: nothing is shown while the text may still be the hidden '…' silence; ambient opens on the first other text
          if ((ambient || hideSilence) && SILENCE_SO_FAR.test(t)) return;
          if (ambient && !started) { absorb(t); start(); return; }
          const frame = `${absorb(t)} ${LIVE_FRAME_MARK}`; push(frame);
        },
        // LIVENESS: the live frame again with the time since `ms` ago, never absorbed into what was
        // read. `label` relabels a status. false = past the edit window.
        pulse(ms, label = null) {
          if (ended || !stream) return true;
          if (!editable()) return false;
          if (label && status) status = label;
          push(liveFrame(shown() || placeholderText(), ms, pulses++));
          return true;
        },
        // Settle a status, on `text` or its last frame. Never a fallback send.
        async end(text = null) {
          if (ended) return;
          ended = true;
          if (route) await route;
          if (stream && editable()) await stream.finish?.(text ?? lastFrame ?? placeholderText());
        },
        // `commands` (operator 2026-09-01): the verbs of a LIMB-ONLY reply — the turn's whole
        // answer was action commands, so there is no prose to deliver but plenty happened. Null
        // for every other turn, which is why a reply with no action and a genuinely empty reply
        // both resolve byte-identically to before.
        async finish(reply, { surface = true, commands = null, verbose = false } = {}) {
          ended = true;
          // Settle the mouth decision before anything is written anywhere. With no peer this is
          // null and costs nothing; with one, the `route.then` above has already opened the stream
          // by the time this resolves (microtask order), so every branch below sees the same
          // `stream` it always did. Still read here for the withheld branch, which may be reached
          // before any token arrived and therefore before anything opened it.
          const peerChat = route ? await route : null;
          const t = textOf(reply);
          // Gate-withheld ('on'-mode silence / not surfaced). NOTHING IS EVER
          // DELETED (operator 2026-08-24; 2026-10-27: "nadie borra nunca nada, ningún
          // bot, ni el spine"). The placeholder resolves to the
          // silence mark instead of vanishing. 40-rules.md already names it —
          // "A polite silence is '...' or '…'" — so the withheld turn reads as
          // a deliberate silence rather than a message that disappeared.
          if (!surface) {
            // ambient, nothing posted: a withheld turn posts nothing — logged only (operator 2026-10-18)
            if (ambient && !started) {
              onLog(`sender: ${being}/${chatId} on-mode ambient turn withheld (${commands?.length ? commands.map((v) => `/${v}`).join(' ') : JSON.stringify(t.trim().slice(0, 40))}) — nothing posted`);
              return;
            }
            // A WITHHELD TURN RESOLVES THE PLACEHOLDER IT ACTUALLY OPENED — which, on a peer
            // route, is the one on the peer's account. The rule this branch exists for is that a
            // placeholder must never be left stuck (operator 2026-08-24, "nothing is ever
            // deleted"), and that rule follows the message, not the account. Idempotent: the
            // stream is normally already open by now, and this only matters when the turn was
            // withheld before the route settled.
            openStream(peerChat);
            // A LIMB-ONLY turn says what it is DOING, never that it heard nothing. With verbose ON
            // that is the legible commandMark record; with verbose OFF the chat shows just the
            // reaction — keep what was already read (append nothing), else EDIT the ⏳-only
            // placeholder to quietLimbMark where it opened (settle). Never deleted (operator 2026-10-27).
            if (commands?.length) {
              const settled = verbose ? commandMark(commands) : (shown() ? '' : quietLimbMark());
              await settle(settled);
              return;
            }
            // A DELIBERATE '…' hidden here (on/auto) never held content, so its eager ⏳ placeholder
            // is EDITED AWAY to the quiet limb mark '✓' — never deleted (operator 2026-08-24,
            // "nothing is ever deleted"), never left showing '…' (operator 2026-10-08). An EMPTY turn
            // is different: the bridge got NOTHING from the model, so it says so in its OWN voice
            // (BRIDGE_SILENCE) — never a faked '…'.
            //
            // ...BUT NEITHER MARK EVER LANDS BESIDE PROSE (operator 2026-09-01). The message is
            // append-only, so appending a silence mark under a seam to text a human has ALREADY READ
            // asserts a silence that visibly did not happen (live: "...doesn't need a reply from me.
            // — ↓ reply — <received silence (error?)>", the operator's "the bridge acted on it but
            // forgot that the reply was non empty"). With something already shown there is nothing to
            // resolve: the placeholder settles on exactly what was read, the ⏳ comes off, nothing is
            // erased and nothing invented. Nothing shown ⇒ the mark ('✓' for '…', BRIDGE_SILENCE for
            // empty).
            const settled = isDeliberateSilence(t) ? (shown() ? '' : quietLimbMark())
              : t.trim() ? t
              : (shown() ? '' : BRIDGE_SILENCE);
            await settle(settled);
            return;
          }
          // Surfaced: deliver the reply, OR — when it came back empty — the no-reply
          // marker (a turn meant to reply that produced nothing is resolved VISIBLY,
          // not silently deleted / left stuck). A settled reply already present in what was
          // read is a RESTATEMENT, not a divergence (see alreadyRead): settle on the stream so
          // the answer is not doubled; anything new still absorbs (seam, both kept).
          const settled = t.trim() ? t : noReplyMark(reply);
          // Past the edit window the placeholder stays on its last frame; the reply is a fresh message
          // from the same mouth, and the §7 fallback only if that did not deliver.
          if (stream && !editable()) {
            await sayFresh(settled);
            return;
          }
          const body = alreadyRead(settled) ? shown() : absorb(settled);
          if (ambient && !started) openStream(peerChat, body);   // ambient, nothing posted yet: the reply opens on itself
          // AND THAT IS THE WHOLE MOUTH DECISION, spent. A peer stream settles the message the peer
          // has been editing; a local one settles this account's. Either way `delivered` says
          // whether it was said, and the §7 line below — unchanged, and the only fallback in this
          // file — sends the reply fresh HERE when it was not. Every reason it might not have been
          // (link dropped, peer refused, unknown verb, timeout, handler threw) is logged by name
          // inside the stream that hit it, so an operator reading the chat can see which mouth
          // spoke and why. NEVER a silent drop, and never a lost reply.
          if (stream) {
            await stream.finish?.(body);
            if (!stream.delivered) fallbackResult = await deliverHere(body, tag);   // §7 fallback
          } else {
            fallbackResult = await deliverHere(body, tag);
          }
        },
        async fail() {                                 // visible failure: the message ends with ❌
          ended = true;
          try {
            const peerChat = route ? await route : null;   // …after the mouth decision, so the placeholder that was opened is the one this EDITS rather than posting a fresh ❌ beside it
            if (ambient && !started) openStream(peerChat, FAIL_SUFFIX);   // ambient, nothing posted yet: the failure is the message
            // The failure ends the placeholder wherever it lives — the peer's account on a peer
            // route, this one otherwise — because that is where a human is watching a "⏳" that
            // must not be left thinking forever. Only a turn that never opened a stream at all
            // (no streaming bridge) posts the ❌ fresh, which is the branch this always had.
            if (stream && editable()) await stream.finish?.(`${shown() ? `${shown()} ` : ''}${FAIL_SUFFIX}`);
            else if (stream) await postFresh(FAIL_SUFFIX);
            else await bridgeForThisBeing.send(chatId, FAIL_SUFFIX, tag);
          } catch { /* best effort */ }
        },
        // null after a PEER-said reply: the delivered message lives on the other account, in the
        // other spine's id namespace, and an id from there means nothing here (mouth.mjs). Its
        // one consumer threads a follow-up voice note as a reply to the text — with no local id
        // that follow-up simply goes out unthreaded, which is the same thing it already does
        // whenever a stream fails to resolve its placeholder.
        //
        // A LOCAL-MOUTH reply DOES hand one back, and it is honest: the message lives on the
        // other account but in a room THIS node holds a bridge to, so the id is addressable here
        // — by that bridge, in that room. `confirmedIn` says WHICH: that mouth's route answer
        // ({ bridge, chatId, connection }), or null when the id is this chat's own connection's
        // (no mouth, or the §7 fallback said it). The voice attach (spine.mjs) reads its target's
        // key off exactly that copy (makeOutbound `keyOf`), so one account's id is never read in
        // the other account's room (2026-09-16).
        get confirmedId() { return fallbackResult ? (fallbackResult?.confirmedId ?? null) : (stream?.confirmedId ?? null); },
        get confirmedIn() { return fallbackResult ? null : streamMouth; },
      };
    },
    // A background status (src/spine/liveness.mjs): said ONCE, whole — no placeholder, never edited
    // (operator 2026-10-30: "en lugar de editar los mensajes, puedes solo publicar el estatus"). Stamped
    // as `being`, through the one placement for a line said in one go (makeOutbound `say`), replying to
    // `replyTo` as the voice attach does: its key read off the room it lives in (`replyIn`: a local
    // mouth's, else this chat's own connection). A being on the plain path (auto, public) shows no
    // status, as it shows no placeholder. `work`: the status as data, handed to the bridge with the send.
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
