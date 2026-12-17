// mouth-routing.test.mjs — WHEN the peer spine says a reply, and what happens every time it
// cannot (operator 2026-09-05).
//
// THE ARRANGEMENT. One machine, two spines, one Beeper account each, one checkout, differing only
// by EGPT_HOME. The PRIMARY is the ear and the brain — it receives, logs, gates and runs the turn
// exactly as it always has — and when it wants to reply it hands the finished text over a loopback
// link and the SECONDARY says it on the other account. The TRANSPORT for that (the frames, the
// dial, the handshake, the cross-account chat mapping) shipped and is locked in
// tests/peer-mouth.test.mjs. THIS file locks the thing that was still missing: the WHEN.
//
// The decision lives in ONE place — src/spine/sender.mjs, THE reply path — and reads one fact:
// is the peer's account a participant of the chat being replied in? boot's makePeerMouth answers
// it (and hands back the raw chat payload the cross-account key is computed from); the sender acts
// on it. Everything here drives those two, with no socket, no Beeper and no network.
//
// THE TWO PROPERTIES, and they pull in opposite directions:
//
//   1. ADDITIVE. A node with no peer_spine must behave BYTE-IDENTICALLY — same placeholder, same
//      stream, same fallback, and nothing dialled. tests/single-account-node.test.mjs is the
//      baseline; the first describe here is its mouth-shaped corner.
//
//   2. FALL BACK, NEVER GO SILENT — the INVERSE of the fail-closed rule the mouth's own refusals
//      follow. Refusing to POST INTO A CHAT is fail-closed because a reply in the wrong chat is
//      public before anyone notices; refusing to REPLY AT ALL is not the same trade. So every
//      refusal the link can produce (unreachable, no-key, no-match, ambiguous, send-failed, a
//      handler that threw) must end with the reply posted on THIS node's own account and a loud
//      log line naming the reason. That is the bulk of this file.
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

// A PRIVATE profile for this file — egpt-home.mjs freezes EGPT_HOME at module load, so it must be
// set BEFORE the imports below; vi.hoisted is what does that. Private (not the suite's shared
// throwaway) because the boot cases at the end write state/spine.pid and heartbeats, and files
// running in parallel would race on them. Same shape as tests/single-account-node.test.mjs.
const _PRIVATE_HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-mouth-routing-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createSender, makeOutbound } from '../src/spine/sender.mjs';
import { createTurns } from '../src/spine/turns.mjs';
import { createReplyActions } from '../src/spine/reply-actions.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { boot, makePeerMouth } from '../src/spine/boot.mjs';
import { createMouthReceiver } from '../src/shell/peer-mouth.mjs';
import { crossAccountChatKey, crossAccountMsgKey } from '../src/bridges/beeper.mjs';
import { LIVE_FRAME_MARK } from '../src/dispatch-line.mjs';

// ── FIXTURES ───────────────────────────────────────────────────────────────────────────────────
// The MEASURED shape (tests/cross-account-chat-key.test.mjs, tests/peer-mouth.test.mjs): every
// ordinary member carries a phoneNumber, the VIEWING account carries none at all (it is its matrix
// id with isSelf true), and each account sees the others through its OWN id namespace — so the two
// views below share no id of any kind. Roles only, never people.
const PRIMARY_NUM = '+15550000001';
const SECONDARY_NUM = '+15550000002';
const M1 = '+1 (555) 111-0001';
const M2 = '+15551110002';
const ACCOUNTS = [PRIMARY_NUM, SECONDARY_NUM];
const PEER = { consolePort: 23377, consoleToken: 'peer-shell-token', accounts: ACCOUNTS };

const member = (id, phoneNumber) => ({ id, phoneNumber, fullName: id });
const self = (id) => ({ id, isSelf: true });

// The chat the brain is replying in, as the PRIMARY account sees it.
const AS_PRIMARY = {
  id: '!FakeRoomId0000000004:beeper.local', title: 'Group', type: 'group',
  participants: { items: [self('@primary:beeper.com'), member('p-secondary', SECONDARY_NUM), member('p-m1', M1), member('p-m2', M2)] },
};
// The SAME real chat as the SECONDARY account sees it: different room id, different participant
// ids, different order. Only the phone numbers line up.
const AS_SECONDARY = {
  id: '!FakeRoomId0000000003:beeper.local', title: 'Group', type: 'group',
  participants: { items: [member('s-m2', M2), self('@secondary:beeper.com'), member('s-primary', PRIMARY_NUM), member('s-m1', M1)] },
};
const SECONDARY_CHAT_ID = 'FakeRoomId0000000003';   // what shortChatId makes of it
// A chat the peer's account is NOT in: the members and this account, nobody else.
const NO_PEER_CHAT = {
  id: '!solo:beeper.local', title: 'Solo', type: 'group',
  participants: { items: [self('@primary:beeper.com'), member('p-m1', M1), member('p-m2', M2)] },
};

const CHAT_ID = 'chat-1';

// ONE REAL MESSAGE, TWO MATRIX EVENTS (measured live 2026-09-07). The id is per-account; the body
// and the timestamp are identical. That is what the reaction verb names a message by.
const STEERED_TEXT = 'and also X';
const STEERED_TS = Date.parse('2026-09-07T11:07:17.000Z');
const STEERED_ON_PRIMARY = { id: '2901', text: STEERED_TEXT, timestamp: STEERED_TS };
const STEERED_ON_SECONDARY = { id: '1118', text: STEERED_TEXT, timestamp: STEERED_TS };
const STEERED_KEY = crossAccountMsgKey(STEERED_ON_PRIMARY);

// Let the route settle. On a peer-configured node the local placeholder is opened LAZILY — the
// moment the membership answer says "local" — so a case that asserts about the placeholder before
// finish() has to let the promise chain drain first. A macrotask flushes every pending microtask,
// which is what "the route has settled" means here; the live path does not wait on anything else.
const settled = () => new Promise((r) => setTimeout(r, 0));

// The sender's bridge seam — the same fake tests/spine-sender.test.mjs uses, so "posted locally"
// means exactly what it means there: a `startStream` handle (the ⏳ placeholder edited in place)
// or a fresh `send`.
function fakeBridge() {
  const streams = [], sent = [], renders = [], reactions = [], unreactions = [], media = [], edits = [];
  // `own`: the '<chat>|<id>' pairs THIS account sent — the bridge's id-exact own-send memory
  // (beeper.mjs wasSentByUs), which /edit's fail-closed check reads (§10).
  const own = new Set();
  return {
    streams, sent, renders, reactions, media, edits, own,
    wasSentByUs(chat, msgId) { return own.has(`${chat}|${msgId}`); },
    editOwn(chat, msgId, text, opts) { edits.push({ chat, msgId, text, opts }); return true; },
    // The steer ack's primitive (src/spine/turns.mjs, and the /react limb's). It lives on the same
    // fake as `send`/`startStream` because it is the same question — WHICH ACCOUNT SAYS THIS —
    // and §6 below is the case where the two used to answer differently.
    async react(chatId, msgId, emoji) { reactions.push({ chatId, msgId, emoji }); return true; },
    // …and its removal (the 🎧 listening mark comes back off, §11).
    unreactions,
    async unreact(chatId, msgId, emoji) { unreactions.push({ chatId, msgId, emoji }); return true; },
    // THIS NODE'S OWN PERSONA WRAP, as the real port hands it out (beeper-port.renderFrame): the
    // reply path renders a frame through it before handing it to the PEER, and must never touch it
    // on any other path — the local stream is wrapped one layer down, inside the port, so a
    // pre-rendered frame there would be wrapped twice. `renders` is the assertion surface for both
    // halves of that. Deliberately NOT the real wrap: what the real bytes come out as is locked end
    // to end in tests/peer-mouth.test.mjs §2d; what matters here is WHICH tag reached it and WHEN.
    renderFrame(opts, text) { renders.push({ opts, text }); return `«${opts.bodyEmoji ?? ''}|${opts.label ?? ''}|${text}|kg»`; },
    send(chat, text, opts) { sent.push({ chat, text, opts }); return { confirmedId: 'local-1' }; },
    sendMedia(chat, path, opts) { media.push({ chat, path, opts }); return true; },
    startStream(chat, init, opts) {
      const h = {
        chat, init, opts, frames: [], finals: [], delivered: false,
        update(t) { h.frames.push(t); },
        async finish(t) { h.finals.push(t); h.delivered = true; },
      };
      streams.push(h); return h;
    },
  };
}

// The MOUTH seam at the sender's boundary: what boot's makePeerMouth hands createSender.
//
// The stream it mints stands in for src/shell/peer-mouth.mjs startPeerStream and exposes exactly
// the surface a LOCAL stream does — update / awaited finish / delivered / confirmedId — because
// that is the property this whole file rests on: the sender's only decision is which factory it
// calls, and everything past that line is the code it already had. `answer` is what the peer's
// account managed to do with the reply: `{ ok: true, chatId }`, one of the documented refusals, or
// a function that throws.
//
// WHAT THIS DOUBLE DELIBERATELY DOES NOT DO is fall back. The real stream walks three tiers before
// it gives up (a finished line through the peer, then a local placeholder) and each of those is
// locked in tests/peer-mouth.test.mjs, where the transport lives. Here a refusal is simply a
// stream that reports `delivered === false`, which is the ONE thing the sender reads — so what the
// cases below actually lock is that the sender's §7 fallback still puts the reply on this account.
function fakeMouth({ route = async () => AS_PRIMARY, answer = { ok: true, chatId: SECONDARY_CHAT_ID }, reacted = { ok: true, chatId: SECONDARY_CHAT_ID } } = {}) {
  const calls = { route: [], streams: [], reacts: [] };
  return {
    calls,
    mouth: {
      async route(chatId) { calls.route.push(chatId); return route(chatId); },
      // THE 👍 THROUGH THE PEER — boot's makePeerMouth.react, which hands the whole thing to
      // reactThroughPeer. What the real one does over a real socket is locked in
      // tests/peer-mouth.test.mjs; what matters here is WHAT the sender/turns ask it and what they
      // do with each answer.
      async react(chat, opts) { calls.reacts.push({ chat, ...opts }); return typeof reacted === 'function' ? reacted() : reacted; },
      startStream(chat, init, opts = {}) {
        const h = {
          chat, init, opts, frames: [], finals: [], delivered: false, confirmedId: null,
          update(t) { h.frames.push(t); },
          async finish(t) {
            h.finals.push(t);
            const r = typeof answer === 'function' ? answer() : answer;
            h.delivered = !!r?.ok;
            h.lastError = r?.ok ? null : `${r?.reason ?? ''}${r?.detail ? `: ${r.detail}` : ''}`;
          },
        };
        calls.streams.push(h);
        return h;
      },
    },
  };
}

// A sender wired the way boot wires the persona sender, with the mouth (or without one).
function senderWith(mouth) {
  const bridge = fakeBridge();
  const logs = [];
  const sender = createSender({ bridge, bodyEmojiOf: () => '🐶', peerMouth: mouth, onLog: (m) => logs.push(m) });
  return { bridge, logs, sender };
}

// ── 1. NO peer_spine: BYTE-IDENTICAL, AND NOTHING IS ASKED ─────────────────────────────────────
// First, because everything else is only allowed to exist if this holds.
describe('no peer_spine — the reply posts locally and no peer is ever consulted', () => {
  it('opens the placeholder EAGERLY, streams into it and settles it in place — the mouth is not in the path at all', async () => {
    const { bridge, sender } = senderWith(null);
    const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });

    // The placeholder is up SYNCHRONOUSLY, before any await — no route to wait for.
    expect(bridge.streams).toHaveLength(1);
    expect(bridge.streams[0].init).toBe(`${LIVE_FRAME_MARK} Thinking…`);
    expect(bridge.streams[0].opts).toMatchObject({ replyTo: 'm1', bodyEmoji: '🐶', persona: 'e' });

    out.update('Hola');
    expect(bridge.streams[0].frames).toEqual([`Hola ${LIVE_FRAME_MARK}`]);
    await out.finish({ text: 'Hola mundo' });
    expect(bridge.streams[0].finals).toEqual(['Hola mundo']);
    expect(bridge.sent).toHaveLength(0);
  });

  it('does not render a frame for anyone — the wrap it could hand a peer is never even consulted', async () => {
    // THE ADDITIVITY LOCK for the persona wrap (operator 2026-09-05). A peer-routed frame is
    // rendered on THIS side, because the mouth posts verbatim — but the LOCAL path must keep
    // handing the port its RAW core, exactly as it always has, or beeper-port.startStream would
    // wrap an already-wrapped frame and the reply would carry two stamps and two signatures.
    const { bridge, sender } = senderWith(null);
    const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });
    out.update('Hola');
    await out.finish({ text: 'Hola mundo' });
    expect(bridge.renders).toEqual([]);
    expect(bridge.streams[0].init).toBe(`${LIVE_FRAME_MARK} Thinking…`);
    expect(bridge.streams[0].frames).toEqual([`Hola ${LIVE_FRAME_MARK}`]);
    expect(bridge.streams[0].finals).toEqual(['Hola mundo']);
  });

  it('builds NO mouth out of a config that declares no peer — so there is nothing to dial', () => {
    // makePeerMouth is boot's ONE constructor for the speaking half; a null peer must produce a
    // null mouth, which is what createSender is then handed (and what turns this whole feature
    // off). peerSpineFrom's own reading of an absent/unusable block is locked in
    // tests/peer-mouth.test.mjs and is not repeated here.
    expect(makePeerMouth({ peer: null, bridge: fakeBridge() })).toBeNull();
    expect(makePeerMouth({})).toBeNull();
  });
});

// ── 2. THE PEER'S ACCOUNT IS IN THE CHAT: it says it, and this account says NOTHING ─────────────
describe('peer configured and the peer account IS in the chat — the peer speaks, this node does not', () => {
  // ── THE REGRESSION LOCK (operator 2026-09-05, "let's recover the thinking train") ────────────
  // This is the test that was missing. The link shipped carrying a FINISHED LINE ONLY, so a
  // peer-routed reply showed the user nothing at all until the whole answer landed, while a local
  // one puts "⏳ Thinking…" up immediately and edits it as the tokens arrive. Written against the
  // finished-line sender it fails on its first assertion — there was no peer placeholder to find.
  it('OPENS THE PLACEHOLDER ON THE PEER\'S ACCOUNT and edits it there — the thinking train, not silence', async () => {
    const { calls, mouth } = fakeMouth();
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });
    await settled();                              // the route is a promise; the train opens the moment it says "peer"

    // THE PLACEHOLDER IS UP, on the peer, before a single token — the whole point of the feature.
    expect(calls.route).toEqual([CHAT_ID]);
    expect(calls.streams).toHaveLength(1);
    expect(calls.streams[0].chat).toBe(AS_PRIMARY);            // the RAW chat the cross-account key comes from
    expect(calls.streams[0].init).toBe(`${LIVE_FRAME_MARK} Thinking…`);

    // …and it is EDITED IN PLACE as the answer is written, exactly like a local train.
    out.update('Hol');
    out.update('Hola mun');
    expect(calls.streams[0].frames).toEqual([`Hol ${LIVE_FRAME_MARK}`, `Hola mun ${LIVE_FRAME_MARK}`]);
    await out.finish({ text: 'Hola mundo' });
    expect(calls.streams[0].finals).toEqual(['Hola mundo']);

    // NOTHING on this account — still the whole point of the arrangement ("instead of writing in
    // its beeper"). Not a second placeholder, not a duplicate: nothing.
    expect(bridge.streams).toHaveLength(0);
    expect(bridge.sent).toHaveLength(0);
  });

  it('the placeholder does NOT wait for a token — an empty turn still shows the peer thinking', async () => {
    // Latency is the point of the feature. The only thing between the inbound message and the
    // peer's "⏳" is the membership read the route already did.
    const { calls, mouth } = fakeMouth();
    const { sender } = senderWith(mouth);
    sender.open(CHAT_ID, { being: 'e' });
    await settled();
    expect(calls.streams).toHaveLength(1);
    expect(calls.streams[0].frames).toEqual([]);
  });

  it('a QUEUED peer-routed reply opens QUEUED on the peer and flips to the live train on its turn', async () => {
    // The queued placeholder's DISTINCT text is what keeps two coexisting placeholders resolvable
    // to their own message ids. Routing it through the peer must not lose that.
    const { calls, mouth } = fakeMouth();
    const { sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e', queued: true, queuedAhead: 2 });
    await settled();
    expect(calls.streams[0].init).toBe(`${LIVE_FRAME_MARK} Queued (2 ahead)…`);
    out.activate();
    expect(calls.streams[0].frames).toEqual([`${LIVE_FRAME_MARK} Thinking…`]);
  });

  it('whatever streamed BEFORE the route settled is replayed into the peer\'s placeholder, never lost', async () => {
    // The route is a promise, so a fast first token can land before there is a stream to push it
    // into. absorb() has been running regardless, and the open replays what it accumulated.
    const { calls, mouth } = fakeMouth();
    const { sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e' });
    out.update('said before the route came back');
    await settled();
    expect(calls.streams[0].frames).toEqual([`said before the route came back ${LIVE_FRAME_MARK}`]);
  });

  it('says so in the log, naming the peer\'s own chat id — which mouth spoke is never a guess', async () => {
    // The line is the STREAM's now, not the sender's: whichever tier said it knows which one that
    // was, and says so (tests/peer-mouth.test.mjs locks the wording against the real transport).
    const { mouth } = fakeMouth();
    const { bridge, sender } = senderWith(mouth);
    await sender.open(CHAT_ID, { being: 'e' }).finish({ text: 'done' });
    expect(bridge.sent).toHaveLength(0);
    expect(bridge.streams).toHaveLength(0);
  });

  it('carries the reply VERBATIM — the peer is handed the bytes the brain settled on, nothing appended', async () => {
    const { calls, mouth } = fakeMouth();
    const { sender } = senderWith(mouth);
    const body = 'line one\n\nline two 🐶 {"say":"post"}';
    await sender.open(CHAT_ID, { being: 'e' }).finish({ text: body });
    expect(calls.streams[0].finals).toEqual([body]);
  });

  it('exposes NO confirmedId — the delivered message lives in the OTHER account\'s id namespace', async () => {
    const { mouth } = fakeMouth();
    const { sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e' });
    await out.finish({ text: 'done' });
    expect(out.confirmedId).toBeNull();
  });

  it('mode:auto is NEVER routed — an operator-impersonating reply stays on the operator\'s account', async () => {
    // The point of mode:auto is that the reply looks like the operator typed it. Saying it from
    // the second account would defeat exactly the thing the mode exists for.
    const { calls, mouth } = fakeMouth();
    const { bridge, sender } = senderWith(mouth);
    await sender.open(CHAT_ID, { being: 'e', auto: true }).finish({ text: 'sure, on my way' });
    expect(calls.route).toEqual([]);
    expect(calls.streams).toEqual([]);
    expect(bridge.sent).toEqual([{ chat: CHAT_ID, text: 'sure, on my way', opts: { replyTo: null } }]);
  });

  it('a WITHHELD turn resolves the placeholder it actually opened — which is the PEER\'s', async () => {
    // The gate withheld the reply (on/auto '…' silence), so there is nothing new to say; what is
    // left is a placeholder that must not be left stuck (operator 2026-08-24, "nothing is ever
    // deleted"). A hidden '…' is EDITED to the quiet limb mark '✓' (operator 2026-10-08, never '…',
    // never deleted). That rule follows the MESSAGE, not the account — and on a peer route the
    // message is the peer's, so that is where the mark lands. Nothing is posted here.
    const { calls, mouth } = fakeMouth();
    const { bridge, sender } = senderWith(mouth);
    await sender.open(CHAT_ID, { being: 'e' }).finish({ text: '...' }, { surface: false });
    expect(calls.streams).toHaveLength(1);
    expect(calls.streams[0].finals).toEqual(['✓']);
    expect(bridge.streams).toHaveLength(0);
    expect(bridge.sent).toHaveLength(0);
  });

  it('HANDS THE PEER THIS NODE\'S OWN WRAP, bound to the being being replied as', async () => {
    // WHOSE STAMP a peer-said reply carries: the BRAIN's. The mouth posts verbatim and knows
    // nothing of personas, so the reply is rendered on this side or not at all — and the tag it is
    // rendered with is THIS being's, resolved by this sender exactly as it is for a local reply.
    //
    // What crosses THIS seam is still the RAW core plus a renderer: the transport applies it at the
    // wire (peer-mouth.mjs `wire`) so the frames it may have to replay into a LOCAL fallback stay
    // unrendered, and that stream wraps them the ordinary way. Rendering here instead is precisely
    // how a fallback reply would end up with "🏰 🏰".
    const { calls, mouth } = fakeMouth();
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });
    await settled();

    out.update('Hola');
    await out.finish({ text: 'Hola mundo' });
    expect(calls.streams[0].init).toBe(`${LIVE_FRAME_MARK} Thinking…`);       // raw on this side…
    expect(calls.streams[0].frames).toEqual([`Hola ${LIVE_FRAME_MARK}`]);
    expect(calls.streams[0].finals).toEqual(['Hola mundo']);
    expect(bridge.renders).toEqual([]);                                       // …and nothing rendered yet

    // …but what the transport renders WITH is this node's wrap, carrying this being's stamp.
    const render = calls.streams[0].opts.render;
    expect(typeof render).toBe('function');
    expect(render('Hola mundo')).toBe('«🐶||Hola mundo|kg»');
    expect(bridge.renders).toEqual([{ opts: expect.objectContaining({ bodyEmoji: '🐶', replyTo: 'm1' }), text: 'Hola mundo' }]);
  });

  it('a bridge with no wrap to hand out (a test fake, the shell port) passes the text through unchanged', async () => {
    // The console is never routed to a peer, so this branch is only ever a fake — but it must be
    // the pre-wrap behaviour rather than a throw: never a lost reply, for any reason.
    const { calls, mouth } = fakeMouth();
    const bridge = fakeBridge();
    delete bridge.renderFrame;
    const sender = createSender({ bridge, bodyEmojiOf: () => '🐶', peerMouth: mouth });
    const out = sender.open(CHAT_ID, { being: 'e' });
    await settled();
    expect(calls.streams[0].opts.render('Hola mundo')).toBe('Hola mundo');
    await out.finish({ text: 'Hola mundo' });
    expect(calls.streams[0].finals).toEqual(['Hola mundo']);
  });

  it('a turn that FAILS ends the PEER\'s placeholder with ❌ — the ⏳ a human is watching is the peer\'s', async () => {
    const { calls, mouth } = fakeMouth();
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e' });
    await settled();
    out.update('half a th');
    await out.fail();
    expect(calls.streams[0].finals).toEqual(['half a th … ❌ Sending failed.']);
    expect(bridge.sent).toHaveLength(0);
  });
});

// ── 3. THE PEER'S ACCOUNT IS NOT IN THE CHAT: unchanged, and nothing is dialled ─────────────────
describe('peer configured but the peer account is NOT in the chat — posts locally, no dial', () => {
  it('opens the ordinary placeholder, streams into it, settles it in place, and never calls say()', async () => {
    const { calls, mouth } = fakeMouth({ route: async () => null });
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });
    await settled();                              // the route is a promise; the placeholder opens the moment it says "local"

    expect(bridge.streams).toHaveLength(1);
    expect(bridge.streams[0].init).toBe(`${LIVE_FRAME_MARK} Thinking…`);
    expect(bridge.streams[0].opts).toMatchObject({ replyTo: 'm1', bodyEmoji: '🐶', persona: 'e' });
    out.update('Hola');
    expect(bridge.streams[0].frames).toEqual([`Hola ${LIVE_FRAME_MARK}`]);
    await out.finish({ text: 'Hola mundo' });
    expect(bridge.streams[0].finals).toEqual(['Hola mundo']);
    expect(bridge.sent).toHaveLength(0);
    expect(calls.streams).toEqual([]);
  });

  it('a QUEUED reply still opens queued and still flips to the live train when its turn starts', async () => {
    // The placeholder's DISTINCT queued text is not cosmetic — the bridge resolves a placeholder's
    // id by matching identical text, so two coexisting "⏳ Thinking…" placeholders collapse onto
    // one id. Deferring the open must not lose that.
    const { mouth } = fakeMouth({ route: async () => null });
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e', queued: true, queuedAhead: 2 });
    await settled();
    expect(bridge.streams[0].init).toBe(`${LIVE_FRAME_MARK} Queued (2 ahead)…`);
    out.activate();
    expect(bridge.streams[0].frames).toEqual([`${LIVE_FRAME_MARK} Thinking…`]);
    await out.finish({ text: 'now' });
    expect(bridge.streams[0].finals).toEqual(['now']);
  });

  it('a turn that FAILS still ends its local message with ❌', async () => {
    const { mouth } = fakeMouth({ route: async () => null });
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e' });
    await settled();
    out.update('half a th');
    await out.fail();
    expect(bridge.streams[0].finals).toEqual(['half a th … ❌ Sending failed.']);
  });
});

// ── 4. EVERY FAILURE FALLS BACK TO A LOCAL POST, LOUDLY ────────────────────────────────────────
// The inverse of the fail-closed rule, stated once in code and locked once here: a reply that
// arrives from the wrong mouth is a cosmetic problem; a reply that never arrives is not.
describe('every peer failure falls back to a LOCAL post and says why', () => {
  // The documented refusals, exactly as src/shell/peer-mouth.mjs's header lists them.
  const REFUSALS = [
    ['unreachable', 'the peer did not answer within 10000ms'],
    ['no-key', 'crossAccountChatKey refused this chat'],
    ['no-match', 'no chat on this account keys to that participant set'],
    ['ambiguous', '2 chats key alike (a, b) — refusing to pick'],
    ['unavailable', 'the chat list could not be read'],
    ['send-failed', 'the post into X was not accepted'],
    ['bad-frame', 'the mouth link serves say:post only'],
  ];

  for (const [reason, detail] of REFUSALS) {
    it(`${reason}: the reply still goes out, on THIS account`, async () => {
      const { mouth } = fakeMouth({ answer: { ok: false, reason, detail } });
      const { bridge, sender } = senderWith(mouth);
      const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });
      await out.finish({ text: 'the answer' });

      // The reply ARRIVED. The peer stream reported `delivered === false` — the ONE thing the
      // sender reads, whatever went wrong underneath — so the §7 fallback sent it fresh here,
      // carrying the persona tag and the reply-to, exactly as it has always done for a stream
      // that failed to deliver in place. No second finish path, no peer-specific branch: this is
      // the same line a broken LOCAL stream takes. WHICH tier failed and why is logged by the
      // stream that hit it, and locked against the real transport in tests/peer-mouth.test.mjs.
      expect(bridge.sent).toHaveLength(1);
      expect(bridge.sent[0].chat).toBe(CHAT_ID);
      expect(bridge.sent[0].text).toBe('the answer');
      expect(bridge.sent[0].opts).toMatchObject({ replyTo: 'm1', bodyEmoji: '🐶' });
      // …and the fresh send's own id supersedes the stream's, which never delivered.
      expect(out.confirmedId).toBe('local-1');
    });
  }

  it('a stream whose finish() THROWS never swallows the reply silently', async () => {
    // A wiring fault, not a transport one: no refusal the link can produce reaches the sender as
    // a throw (every one of them comes back as `delivered === false`), but a broken injection
    // could. It surfaces to the caller rather than vanishing half-way through the mouth.
    const { mouth } = fakeMouth({ answer: () => { throw new Error('the wiring is wrong'); } });
    const { sender } = senderWith(mouth);
    await expect(sender.open(CHAT_ID, { being: 'e' }).finish({ text: 'the answer' })).rejects.toThrow('the wiring is wrong');
  });

  it('a route() that THROWS posts locally the ordinary way — placeholder and all', async () => {
    const mouth = { async route() { throw new Error('roster read exploded'); }, startStream() { throw new Error('never reached'); } };
    const { bridge, logs, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e' });
    await out.finish({ text: 'the answer' });
    expect(bridge.streams).toHaveLength(1);
    expect(bridge.streams[0].finals).toEqual(['the answer']);
    expect(logs.some((l) => l.includes('could not decide the route'))).toBe(true);
  });

  it('THE STREAMED TEXT IS NOT LOST: what accumulated while the peer was being tried goes out whole', async () => {
    // absorb() has been running the entire time, whichever mouth the frames were going to — so
    // the fallback post carries the settled answer, and a settled answer that DIVERGED from the
    // narration still keeps the narration above the seam.
    const { mouth } = fakeMouth({ answer: { ok: false, reason: 'unreachable', detail: 'no answer' } });
    const { bridge, sender } = senderWith(mouth);
    const out = sender.open(CHAT_ID, { being: 'e' });
    out.update('thinking out loud');
    await out.finish({ text: 'the settled answer' });
    expect(bridge.sent).toHaveLength(1);
    expect(bridge.sent[0].text).toBe('thinking out loud\n\n— ↓ reply —\n\nthe settled answer');
  });

  it('a bridge that cannot stream at all still posts a peer-routed reply fresh, here', async () => {
    // The peer stream's LAST tier is a local stream, and a bridge with no startStream cannot give
    // it one — so `delivered` stays false and §7 sends the reply whole, which is the branch this
    // file has always had for a bridge with no streaming.
    const { mouth } = fakeMouth({ answer: { ok: false, reason: 'unreachable', detail: 'no answer' } });
    const bridge = fakeBridge();
    delete bridge.startStream;
    const sender = createSender({ bridge, bodyEmojiOf: () => '🐶', peerMouth: mouth });
    await sender.open(CHAT_ID, { being: 'e' }).finish({ text: 'the answer' });
    expect(bridge.sent).toHaveLength(1);
    expect(bridge.sent[0].text).toBe('the answer');
  });
});

// ── 5. THE ROUTING QUESTION ITSELF (boot.makePeerMouth) ────────────────────────────────────────
// "Is the peer's account in this chat?" — answered off the bridge's own roster cache, with the raw
// payload the cross-account key needs handed back on a yes.
describe('makePeerMouth — the membership question, and what each answer means', () => {
  function rig({ present = () => true, raw = AS_PRIMARY, owns = () => false } = {}) {
    const asked = [];
    const spoken = [];
    const logs = [];
    const bridge = {
      async chatHasParticipant(chatId, identity) { asked.push({ chatId, identity }); return present(identity, chatId); },
      async chatRaw(chatId) { return typeof raw === 'function' ? raw(chatId) : raw; },
    };
    const streamed = [];
    const mouth = makePeerMouth({
      peer: PEER, bridge, owns,
      speak: async (o) => { spoken.push(o); return { ok: true, chatId: SECONDARY_CHAT_ID }; },
      stream: (o) => { streamed.push(o); return { update() {}, async finish() {}, delivered: true, confirmedId: null }; },
      onLog: (m) => logs.push(m),
    });
    return { mouth, asked, spoken, streamed, logs };
  }

  it('routes when one of the two configured identities is a participant — and hands back the RAW payload', async () => {
    // The peer's identity is not configured separately and does not need to be: it is whichever
    // of the two is IN THIS ACCOUNT'S ROSTER. This account's own entry carries no phone number at
    // all (measured), so its own identity can never match here.
    const { mouth, asked } = rig({ present: (id) => id === SECONDARY_NUM });
    expect(await mouth.route(CHAT_ID)).toBe(AS_PRIMARY);
    expect(asked.map((a) => a.identity)).toEqual([PRIMARY_NUM, SECONDARY_NUM]);   // asks in order, stops at the hit
  });

  it('stops at the FIRST identity that is present — it does not keep asking once it knows', async () => {
    const { mouth, asked } = rig({ present: () => true });
    expect(await mouth.route(CHAT_ID)).toBe(AS_PRIMARY);
    expect(asked).toHaveLength(1);
  });

  it('NEITHER identity present ⇒ no route: this node says it itself', async () => {
    const { mouth } = rig({ present: () => false });
    expect(await mouth.route(CHAT_ID)).toBeNull();
  });

  // THE DOCUMENTED DECISION on the third answer.
  it('UNKNOWN membership (null) is treated exactly like ABSENT — the reply is posted locally, nothing is dialled', async () => {
    // chatHasParticipant answers true | false | null, and null means the roster could not be read
    // (a failed GET, a payload with no roster). Routing on a guess would risk handing the line to
    // a peer that is not in the chat, which then finds no match and costs a round trip before
    // falling back anyway; posting locally is guaranteed to arrive. So null routes nowhere.
    const { mouth, spoken } = rig({ present: () => null });
    expect(await mouth.route(CHAT_ID)).toBeNull();
    expect(spoken).toEqual([]);
  });

  it('a roster read that THROWS routes nowhere and says so — never a lost reply', async () => {
    const logs = [];
    const mouth = makePeerMouth({
      peer: PEER,
      bridge: { async chatHasParticipant() { throw new Error('beeper down'); } },
      speak: async () => ({ ok: true }),
      stream: () => ({ update() {}, async finish() {}, delivered: true }),
      onLog: (m) => logs.push(m),
    });
    expect(await mouth.route(CHAT_ID)).toBeNull();
    expect(logs.some((l) => l.includes('could not read the roster') && l.includes('beeper down'))).toBe(true);
  });

  it('present but UNREADABLE (no raw payload) routes nowhere — a chat that cannot be keyed is not routable', async () => {
    const { mouth, logs } = rig({ raw: null });
    expect(await mouth.route(CHAT_ID)).toBeNull();
    expect(logs.some((l) => l.includes('came back empty'))).toBe(true);
  });

  it('THE CONSOLE IS NEVER ROUTED — a shell/room chat id is not a Beeper chat, so Beeper is not asked', async () => {
    const { mouth, asked } = rig({ owns: (c) => c === 'acim' });
    expect(await mouth.route('acim')).toBeNull();
    expect(asked).toEqual([]);
  });

  it('startStream() hands the peer block, the raw chat, the placeholder and the local fallback to the transport', async () => {
    // …and the FINISHED-LINE transport with them, as `say`: it is not a separate feature, it is
    // the tier a reply train degrades into (src/shell/peer-mouth.mjs), so there is exactly one
    // definition of "speak a finished line through the peer" and this is where it is handed over.
    const { mouth, streamed } = rig();
    const fallback = () => null;
    const render = (t) => `«${t}»`;
    mouth.startStream(AS_PRIMARY, '⏳ Thinking…', { fallback, render });
    expect(streamed).toHaveLength(1);
    // `render` rides along with them and is decided nowhere here: it is the BRAIN's persona wrap,
    // bound to the being the sender is replying as, and this object only forwards it.
    expect(streamed[0]).toMatchObject({ peer: PEER, chat: AS_PRIMARY, init: '⏳ Thinking…', fallback, render });
    expect(typeof streamed[0].say).toBe('function');
  });

  it('no render handed over ⇒ none forwarded, so the transport keeps its identity default', () => {
    // The additivity seam for the wrap: a caller that hands no renderer must reach startPeerStream
    // as `undefined`, not `null`, or the default parameter would not fire and the frames would go
    // out as `String(null)`.
    const { mouth, streamed } = rig();
    mouth.startStream(AS_PRIMARY, '⏳ Thinking…');
    expect(streamed[0].render).toBeUndefined();
  });
});

// ── 6. END TO END, THROUGH THE REAL PRIMITIVES ─────────────────────────────────────────────────
// The sender's decision, boot's routing question, the REAL crossAccountChatKey and the REAL
// receiver, composed. The only thing stubbed is the socket itself — the frames and the handshake
// that ride it are locked end to end in tests/peer-mouth.test.mjs.
describe('end to end: a reply in the primary\'s room is streamed in the SECONDARY\'s room', () => {
  function twoSpines({ primaryChat = AS_PRIMARY, secondaryChats = [AS_SECONDARY], secondaryMessages = [STEERED_ON_SECONDARY] } = {}) {
    const posted = [];       // what actually landed on the secondary's account: { chatId, frames, final }
    const reacted = [];      // …and what it reacted to, in ITS OWN id namespace
    const listed = [];
    const logs = [];
    // The receiving spine, built exactly as boot builds it — the REAL verb table, the REAL chat
    // lookup, the REAL map of live streams.
    const receiver = createMouthReceiver({
      listChats: async () => secondaryChats,
      post: async (chatId, text) => { posted.push({ chatId, frames: [], final: text }); return { ok: true }; },
      startStream: (chatId, init) => {
        const m = { chatId, init, frames: [], final: null, delivered: false };
        posted.push(m);
        return { update(t) { m.frames.push(t); }, async finish(t) { m.final = t; m.delivered = true; }, get delivered() { return m.delivered; } };
      },
      // The secondary's OWN copies of the chat's messages, and its reaction primitive — the two
      // seams `say: react` reads. The steered message is here under the SECONDARY's id (1118); the
      // brain only ever knew it as 2901.
      listMessages: async (chatId) => { listed.push(chatId); return secondaryMessages; },
      react: async (chatId, msgId, emoji) => { reacted.push({ chatId, msgId, emoji }); return true; },
      accounts: ACCOUNTS,
      onLog: (m) => logs.push(`[secondary] ${m}`),
    });
    // The speaking spine. `stream` stands in for THE SOCKET AND NOTHING ELSE: it drives the
    // receiver's own verbs in the order the frames would arrive on the wire, with the same
    // buffering the real speaker does while the open answer is in flight. It is DELIBERATELY
    // thinner than startPeerStream — no tier 2, no tier 3 — because the tiering is the transport's
    // and is locked against the real transport in tests/peer-mouth.test.mjs. Here a peer that
    // refuses simply reports `delivered === false`, and the sender's §7 does the rest.
    const conn = { link: 'the one socket' };
    const mouth = makePeerMouth({
      peer: PEER,
      bridge: {
        async chatHasParticipant(_chatId, identity) { return crossAccountChatKey(primaryChat, []).includes(identity.replace(/\D/g, '')); },
        async chatRaw() { return primaryChat; },
      },
      stream: ({ peer, chat, init }) => {
        const chatKey = crossAccountChatKey(chat, peer.accounts);
        let id = '', last = '', delivered = false;
        const opened = receiver.open({ chatKey, init }, conn).then((r) => {
          if (r.ok) { id = r.stream; if (last) receiver.update({ stream: id, text: last }, conn); }
          return r;
        });
        return {
          update(t) { last = t; if (id) receiver.update({ stream: id, text: last }, conn); },
          async finish(t) {
            await opened;
            if (!id) return;
            delivered = !!(await receiver.finish({ stream: id, text: t }, conn))?.ok;
          },
          get delivered() { return delivered; },
          get confirmedId() { return null; },
        };
      },
      // …and the REACTION, driven the same way: `reactor` stands in for the socket alone, handing
      // the frame straight to the receiver's own `react` verb. Everything past that is real — the
      // chat key, the message key, the timestamp tie-break and the refusals.
      reactor: async ({ peer, chat, msgKey, timestamp, emoji }) => {
        const chatKey = crossAccountChatKey(chat, peer.accounts);
        if (!chatKey) return { ok: false, reason: 'no-key', detail: 'crossAccountChatKey refused this chat' };
        return receiver.react({ chatKey, msgKey, timestamp, emoji });
      },
      onLog: (m) => logs.push(`[primary] ${m}`),
    });
    const bridge = fakeBridge();
    const sender = createSender({ bridge, bodyEmojiOf: () => '🐶', peerMouth: mouth, onLog: (m) => logs.push(`[primary] ${m}`) });
    return { sender, bridge, mouth, posted, reacted, listed, logs };
  }

  it('opens, edits and settles ONE message in the secondary\'s OWN chat id, and posts nothing on the primary', async () => {
    const { sender, bridge, posted } = twoSpines();
    const out = sender.open(CHAT_ID, { being: 'e', replyTo: 'm1' });
    await settled();
    out.update('said by');
    await out.finish({ text: 'said by the other account' });
    expect(posted).toHaveLength(1);
    expect(posted[0].chatId).toBe(SECONDARY_CHAT_ID);
    expect(posted[0].init).toBe(`${LIVE_FRAME_MARK} Thinking…`);
    expect(posted[0].frames).toEqual([`said by ${LIVE_FRAME_MARK}`]);
    expect(posted[0].final).toBe('said by the other account');
    expect(bridge.streams).toHaveLength(0);
    expect(bridge.sent).toHaveLength(0);
  });

  it('a chat the peer is NOT in never reaches the link at all', async () => {
    const { sender, bridge, posted } = twoSpines({ primaryChat: NO_PEER_CHAT });
    const out = sender.open(CHAT_ID, { being: 'e' });
    await out.finish({ text: 'said here' });
    expect(posted).toEqual([]);
    expect(bridge.streams).toHaveLength(1);
    expect(bridge.streams[0].finals).toEqual(['said here']);
  });

  it('the receiver finding NO chat of its own puts the reply back on the primary, not nowhere', async () => {
    const { sender, bridge, posted, logs } = twoSpines({ secondaryChats: [] });
    await sender.open(CHAT_ID, { being: 'e' }).finish({ text: 'said here after all' });
    expect(posted).toEqual([]);
    expect(bridge.sent).toHaveLength(1);
    expect(bridge.sent[0].text).toBe('said here after all');
    expect(logs.some((l) => l.includes('[secondary]') && l.includes('no-match'))).toBe(true);
  });

  it('the receiver finding TWO chats that key alike puts it back on the primary too — it never picks', async () => {
    const twin = { ...AS_SECONDARY, id: '!twin:beeper.local' };
    const { sender, bridge, posted, logs } = twoSpines({ secondaryChats: [AS_SECONDARY, twin] });
    await sender.open(CHAT_ID, { being: 'e' }).finish({ text: 'said here after all' });
    expect(posted).toEqual([]);
    expect(bridge.sent[0].text).toBe('said here after all');
    expect(logs.some((l) => l.includes('[secondary]') && l.includes('ambiguous'))).toBe(true);
  });

  // ── AND THE 👍, END TO END (operator 2026-09-07) ─────────────────────────────────────────────
  // The whole path, composed: the REAL steer machinery, boot's REAL makePeerMouth, the REAL
  // cross-account chat and message keys, and the REAL receiving verb table. Only the socket is
  // stood in for. This is the case that had no answer before the verb existed — the ack was
  // suppressed and the reader saw nothing — and it is the one the operator asked to be placed by
  // the account that actually answers.
  const KEY = 'e:wa:chat-1';
  // `{ ack }`, not a bare `true` (2026-09-09): the 👍 is placed only on the session's own word
  // that the MODEL took the line, so a fake claiming success without evidence would get ✍️ and
  // no 👍 at all. See tests/steer-ack.test.mjs for the Julia fault that split the two.
  const steerable = () => ({ async allowNewInput() { return 'any'; }, steer: () => ({ ack: Promise.resolve({ ok: true }) }) });
  const STEER_EV = {
    surface: 'wa', chatId: CHAT_ID, senderId: 'marina', senderName: 'marina', body: STEERED_TEXT,
    msgId: STEERED_ON_PRIMARY.id, msgHash: STEERED_KEY, msgTs: STEERED_TS,
  };

  it("the 👍 lands on the SECONDARY's own copy of the message — 1118, never the brain's 2901", async () => {
    const { sender, bridge, mouth, reacted, listed, logs } = twoSpines();
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });

    // The reply is on the peer's account, as always.
    const out = sender.open(CHAT_ID, { being: 'e' });
    await settled();
    // …and a message steered into that live turn is acknowledged by the SAME account.
    turns.setLive(KEY, { senderId: 'an', chatId: CHAT_ID });
    expect(await turns.steerLiveTurn({ to: 'e', ev: STEER_EV, turnKey: KEY })).toBe(true);
    await settled();                                          // the 👍 waits on the model's ack

    // BOTH reactions, on the SECONDARY's own copy and in order: the bridge's receipt, then the
    // model's acknowledgement. Neither ever lands on the account that is not answering.
    expect(reacted).toEqual([
      { chatId: SECONDARY_CHAT_ID, msgId: '1118', emoji: '✍️' },
      { chatId: SECONDARY_CHAT_ID, msgId: '1118', emoji: '👍' },
    ]);
    expect(listed).toEqual([SECONDARY_CHAT_ID, SECONDARY_CHAT_ID]);
    expect(bridge.reactions).toEqual([]);                     // nothing from the account not answering
    expect(logs.some((l) => l.includes('[secondary]') && /placed a peer's 👍 on FakeRoomId0000000003\/1118/.test(l))).toBe(true);
    expect(notes.join('\n')).toMatch(/placed the 👍 on its own copy/);

    await out.finish({ text: 'done' });
  });

  it('the secondary not holding that message reacts NOWHERE — never on the brain\'s account instead', async () => {
    const { sender, bridge, mouth, reacted, logs } = twoSpines({ secondaryMessages: [{ id: '1117', text: 'something else', timestamp: STEERED_TS }] });
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
    sender.open(CHAT_ID, { being: 'e' });
    await settled();
    turns.setLive(KEY, { senderId: 'an', chatId: CHAT_ID });

    expect(await turns.steerLiveTurn({ to: 'e', ev: STEER_EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(reacted).toEqual([]);
    expect(bridge.reactions).toEqual([]);
    expect(logs.some((l) => l.includes('[secondary]') && /REFUSING to react.*no-match/.test(l))).toBe(true);
    expect(notes.join('\n')).toMatch(/could not place the ✍️ \(no-match/);
    expect(notes.join('\n')).toMatch(/could not place the 👍 \(no-match/);
  });

  it('two identical bodies at the same instant on the secondary: nobody reacts, and it says which two', async () => {
    const twin = { id: '1200', text: STEERED_TEXT, timestamp: STEERED_TS };
    const { sender, bridge, mouth, reacted, logs } = twoSpines({ secondaryMessages: [STEERED_ON_SECONDARY, twin] });
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
    sender.open(CHAT_ID, { being: 'e' });
    await settled();
    turns.setLive(KEY, { senderId: 'an', chatId: CHAT_ID });

    expect(await turns.steerLiveTurn({ to: 'e', ev: STEER_EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(reacted).toEqual([]);
    expect(bridge.reactions).toEqual([]);
    expect(logs.some((l) => l.includes('[secondary]') && /ambiguous: 2 messages key alike \(1118, 1200\)/.test(l))).toBe(true);
    expect(notes.join('\n')).toMatch(/could not place the 👍 \(ambiguous/);
  });

  it('a chat the peer is NOT in: the reply is local and so is the 👍 — the two never disagree', async () => {
    const { sender, bridge, mouth, reacted } = twoSpines({ primaryChat: NO_PEER_CHAT });
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth });
    sender.open(CHAT_ID, { being: 'e' });
    await settled();
    turns.setLive(KEY, { senderId: 'an', chatId: CHAT_ID });

    expect(await turns.steerLiveTurn({ to: 'e', ev: STEER_EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(reacted).toEqual([]);                                     // the peer was never asked
    expect(bridge.reactions).toEqual([
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '✍️' },
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '👍' },
    ]);
  });
});

// ── 7. BOOT WIRES BOTH HALVES, OR NEITHER ──────────────────────────────────────────────────────
// The real boot(), on the smallest config that works, with and without the block. Everything is
// injected (in-memory fs, fake transport, fake sessions, ingest off) — no socket is opened and no
// port is bound, which is also why the SPEAKING half is only asked its routing question here and
// never asked to dial.
afterAll(async () => {
  delete process.env.EGPT_HOME;
  try { await fs.rm(_PRIVATE_HOME, { recursive: true, force: true }); } catch {}
});

// Complete in-memory fs seam — the same shape tests/single-account-node.test.mjs uses.
function memIo() {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    files,
    appendFile: async (path, data) => files.set(path, `${files.get(path) ?? ''}${data}`),
    writeFile: async (path, data) => files.set(path, String(data)),
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
  };
}

// The transport seam, carrying the two roster readers the mouth asks it for. A node that never
// routes never calls them; a node that does must reach THIS bridge through boot's wiring, which is
// what the route assertion below actually proves.
function fakeTransport() {
  const start = async () => ({
    async send() { return { ok: true }; },
    startStreamMessage() { return { delivered: false, update() {}, async finish() {} }; },
    async chatHasParticipant(_chatId, identity) { return identity === SECONDARY_NUM; },
    async chatRaw() { return AS_PRIMARY; },
    async listChatsRaw() { return [AS_SECONDARY]; },
    isAlive: () => true, stop() {},
  });
  return { start };
}

const NODE = () => ({
  node_name: 'primary', user_name: 'John',
  beeper: { use: 'main', main: { account: 'you@example.com', token: 'TOK-mouth' } },
  agents: { egpt: { configuration: 'egpt', name: 'egpt', handles: ['e', 'egpt'], default: true } },
  shell: { token: 'this-node-shell-token', port: 23375 },
});

async function bootWith(config) {
  const lines = [];
  let convState = null;
  const app = await boot({
    readConfig: () => config,
    startBridge: fakeTransport().start,
    makeSession: (o) => ({ sessionId: o.sessionId ?? 's1', async turn() { return { text: '' }; }, close() {} }),
    loadState: async () => convState ?? (convState = { contacts: {} }),
    writeState: async (s) => { convState = s; },
    io: memIo(), ingest: false, tickMs: 0,
    now: () => Date.UTC(2026, 8, 5, 14, 5),
    log: { line: (s) => lines.push(s) },
    // This node's connection carries account+token and no base_url, so boot LOOKS ITS PORT UP
    // (src/spine/boot.mjs discovery). Injected so the sweep never leaves the process — nothing
    // here cares which install answers; tests/beeper-endpoint-candidates.test.mjs owns that.
    probeEndpoint: async () => ({ ok: false, status: 0 }),
  });
  return { app, lines };
}

describe('boot — a node with no peer_spine builds neither half, and one with it builds both', () => {
  it('ABSENT: no mouth on the reply path, no receiver offered, and not a word about it', async () => {
    const { app, lines } = await bootWith(NODE());
    expect(app.peerMouth).toBeNull();
    expect(lines.filter((l) => l.startsWith('[mouth]'))).toEqual([]);
    app.stop();
  });

  it('PRESENT: the reply path gets a mouth wired to THIS node\'s bridge, and the console offers the receiver', async () => {
    const { app, lines } = await bootWith({
      ...NODE(),
      peer_spine: { console_port: 23377, console_token: 'peer-shell-token', accounts: ACCOUNTS },
    });

    // THE SPEAKING HALF, and that it is wired to the real bridge rather than to nothing: asked
    // about a chat, it goes to the bridge's roster reader and comes back with the RAW payload the
    // cross-account key is computed from. No socket is touched — routing is a read.
    expect(app.peerMouth).toBeTruthy();
    expect(await app.peerMouth.route('!room:beeper.com')).toBe(AS_PRIMARY);

    // THE RECEIVING HALF is constructed on the same condition and handed to the console limb as
    // its peer handler; this is the line boot logs when it is (and the limb refuses a /peer dial
    // outright without one — tests/peer-mouth.test.mjs).
    expect(lines.filter((l) => /^\[mouth\] offering the mouth link/.test(l) && l.includes('23377'))).toHaveLength(1);

    // …and the three bridge methods that receiver will call exist on what boot handed it. A typo
    // here would be silently undefined until a peer actually dialled, which is the worst possible
    // moment to find out.
    expect(typeof app.bridge.listChatsRaw).toBe('function');
    expect(typeof app.bridge.postVerbatim).toBe('function');
    expect(typeof app.bridge.startStreamVerbatim).toBe('function');   // the reply train's target
    expect(typeof app.bridge.listMessagesRaw).toBe('function');       // the reaction's message lookup
    expect(typeof app.bridge.react).toBe('function');                 // …and the reaction itself

    // The SPEAKING half opens trains as well as routing them — the sender calls exactly this.
    expect(typeof app.peerMouth.startStream).toBe('function');
    // …and places the steer 👍 through the peer — src/spine/turns.mjs calls exactly this.
    expect(typeof app.peerMouth.react).toBe('function');

    app.stop();
  });
});

// ── 6. THE 👍 RIDES THE SAME MOUTH THE REPLY DOES (operator 2026-09-07) ─────────────────────────
// THE LIVE FAULT. In a WhatsApp group where BOTH accounts are present, a message steered into a
// running turn got its 👍 acknowledgement from the PRIMARY account while the ANSWER arrived from
// the SECONDARY. The read receipt and the reply disagreed — which is exactly what gives away that
// the primary is the account really listening.
//
// THE CAUSE WAS ONE DUPLICATION, NOT TWO BUGS. `bridgeOf(being) ?? bridge` was written out in four
// places (turns.mjs's steer ack, sender.mjs's reply, reply-actions.mjs's limbs, spine.mjs's
// voice-out media) and only ONE of them — the reply path — also asked the mouth. sender.mjs's
// `makeOutbound` is now the single answer to "which connection does this outbound go out on", and
// the steer ack asks it too, so the two can never disagree again.
//
// WHERE THE ACK GOES, AND THE ONE RELEASE IT WENT NOWHERE (operator 2026-09-07). The 👍 sits on the
// INBOUND MESSAGE, and the two accounts see one real message as two different Matrix events in two
// different rooms — id 2901 here, 1118 there, measured. No Beeper message id crosses the mouth
// link, by design, so for one release the fix above SUPPRESSED the ack on a peer route: the peer
// could not be told which message and this account must not react when it is not the one
// answering. The link now carries a verb that names a message the same way it has always named a
// chat — by a key both accounts compute alike (mouth.mjs `say: react`) — so the ack goes where the
// answer goes, placed by the peer on ITS OWN copy.
//
// SUPPRESSION IS NOW THE FALLBACK, NOT THE ANSWER, and every case below that ends in silence is
// that floor being held: a missing 👍 is cosmetic, a 👍 from the wrong account is the bug.
describe('the steer ack rides the same mouth the reply does', () => {
  const KEY = 'e:wa:chat-1';
  // `{ ack }`, not a bare `true` (2026-09-09): the 👍 is placed only on the session's own word
  // that the MODEL took the line, so a fake claiming success without evidence would get ✍️ and
  // no 👍 at all. See tests/steer-ack.test.mjs for the Julia fault that split the two.
  const steerable = () => ({ async allowNewInput() { return 'any'; }, steer: () => ({ ack: Promise.resolve({ ok: true }) }) });
  // The steered message as the BRAIN's account sees it: its own local id, plus the two fields the
  // bridge mints for naming it across accounts (beeper.crossAccountMsgKey / the payload timestamp).
  const EV = {
    surface: 'wa', chatId: CHAT_ID, senderId: 'marina', senderName: 'marina', body: STEERED_TEXT,
    msgId: STEERED_ON_PRIMARY.id, msgHash: STEERED_KEY, msgTs: STEERED_TS,
  };
  const LIVE = { senderId: 'an', chatId: CHAT_ID };

  it('the peer IS in the chat: the PEER places the 👍 and this account places none', async () => {
    const { calls, mouth } = fakeMouth();
    const bridge = fakeBridge();
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
    const sender = createSender({ bridge, bodyEmojiOf: () => '🐶', peerMouth: mouth });

    // The live turn's reply, routed exactly as it is today: the peer's account holds the train.
    const out = sender.open(CHAT_ID, { being: 'e' });
    await settled();
    expect(calls.streams).toHaveLength(1);           // the answer is coming out of the PEER's mouth
    expect(bridge.streams).toHaveLength(0);          // …and nothing at all on this account

    // …and NOW the steer, into that same live turn.
    turns.setLive(KEY, LIVE);
    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);

    // THE ASSERTION THIS CHUNK EXISTS FOR: the ack was asked of the SAME mouth the reply rides, on
    // the SAME chat payload the route handed back, naming the message by content + timestamp.
    await settled();
    expect(calls.reacts).toEqual([
      { chat: AS_PRIMARY, msgKey: STEERED_KEY, timestamp: STEERED_TS, emoji: '✍️' },
      { chat: AS_PRIMARY, msgKey: STEERED_KEY, timestamp: STEERED_TS, emoji: '👍' },
    ]);
    // …and nothing at all on the account that is not answering.
    expect(bridge.reactions).toEqual([]);
    expect(notes.filter((l) => /steer-ack/.test(l) && /placed the ✍️ on its own copy/.test(l))).toHaveLength(1);
    expect(notes.filter((l) => /steer-ack/.test(l) && /placed the 👍 on its own copy/.test(l))).toHaveLength(1);

    await out.finish({ text: 'done' });
    expect(bridge.sent).toHaveLength(0);
  });

  it('the peer CANNOT place it: nobody reacts, and the refusal is named — suppression is the floor', async () => {
    for (const refusal of [
      { ok: false, reason: 'no-match', detail: 'no message on this account keys to that body' },
      { ok: false, reason: 'ambiguous', detail: '2 messages key alike (1118, 1200) and 2 of them at 2026-09-07T11:07:17.000Z — refusing to pick' },
      { ok: false, reason: 'unreachable', detail: 'the peer closed the link before answering' },
      { ok: false, reason: 'no-react', detail: 'this bridge cannot list its messages or cannot react' },
    ]) {
      const { mouth } = fakeMouth({ reacted: refusal });
      const bridge = fakeBridge();
      const notes = [];
      const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
      turns.setLive(KEY, LIVE);

      expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);   // the weave still landed
      await settled();
      expect(bridge.reactions, `${refusal.reason} must not fall back to this account`).toEqual([]);
      const line = notes.find((l) => /steer-ack/.test(l) && /could not place the 👍/.test(l));
      expect(line).toContain(refusal.reason);
      expect(line).toMatch(/no reaction from this account either/);
    }
  });

  it('a peer mouth that THROWS asking for the reaction still leaves the weave landed and nobody reacting', async () => {
    const { mouth } = fakeMouth();
    mouth.react = async () => { throw new Error('the link exploded'); };
    const bridge = fakeBridge();
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(bridge.reactions).toEqual([]);
    expect(notes.join('\n')).toMatch(/asking the peer to react threw — the link exploded/);
    expect(notes.join('\n')).toMatch(/could not place the 👍/);
  });

  it('a message with NO cross-account key (no body, no sized attachment) is refused by the link, and nobody reacts', async () => {
    // The bridge mints null for a message with no body and no sized attachment, so there is nothing to name. The transport
    // refuses before it dials (tests/peer-mouth.test.mjs); here the sender must not paper over it
    // by reacting locally instead.
    const { calls, mouth } = fakeMouth({ reacted: { ok: false, reason: 'no-key', detail: 'the message carries no cross-account key' } });
    const bridge = fakeBridge();
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: { ...EV, msgHash: null, msgTs: null }, turnKey: KEY })).toBe(true);
    await settled();
    expect(calls.reacts).toEqual([
      { chat: AS_PRIMARY, msgKey: null, timestamp: null, emoji: '✍️' },
      { chat: AS_PRIMARY, msgKey: null, timestamp: null, emoji: '👍' },
    ]);
    expect(bridge.reactions).toEqual([]);
    expect(notes.join('\n')).toMatch(/could not place the 👍 \(no-key/);
  });

  it('the peer is NOT in the chat: the reply is local and the 👍 goes out here, exactly as before', async () => {
    const { calls, mouth } = fakeMouth({ route: async () => null });
    const bridge = fakeBridge();
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth });
    const sender = createSender({ bridge, bodyEmojiOf: () => '🐶', peerMouth: mouth });

    const out = sender.open(CHAT_ID, { being: 'e' });
    await settled();
    expect(calls.streams).toHaveLength(0);
    expect(bridge.streams).toHaveLength(1);          // this account holds the train…

    turns.setLive(KEY, LIVE);
    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(bridge.reactions).toEqual([                                                                   // …so both are this account's too
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '✍️' },
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '👍' },
    ]);
    await out.finish({ text: 'done' });
  });

  // The single-account path (operator 2026-10-18): the only account is the operator's, so the
  // mechanical acks are skipped, never posted as reactions or text.
  it('NO mouth on this node: the steer still lands, and neither ✍️ nor 👍 is placed — logged', async () => {
    const bridge = fakeBridge();
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(bridge.reactions).toEqual([]);
    expect(bridge.sent).toEqual([]);
    expect(notes.filter((l) => /no mouth account on this node/.test(l))).toHaveLength(2);
  });

  // A chat a limb with no reactions owns (a chatbox, the console: boot's reactsAsBeing false), kg 2026-12-02.
  it('a limb\'s chat with no reactions: the steer lands, nothing is placed, and nothing is said about a mouth', async () => {
    const bridge = { ...fakeBridge(), reactsAsBeing: () => false };
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(bridge.reactions).toEqual([]);
    expect(bridge.sent).toEqual([]);
    expect(notes.filter((l) => /no mouth account/.test(l))).toEqual([]);
  });

  // A Telegram bot is the being's OWN account (EDW): its limb says so, and the acks are placed on it.
  it('NO mouth, but the limb\'s account is the being\'s own (beingAccount): ✍️ and 👍 are placed on it', async () => {
    const bridge = { ...fakeBridge(), beingAccount: true };
    const reactions = [];
    bridge.react = async (chatId, msgId, emoji) => { reactions.push({ chatId, msgId, emoji }); return true; };
    const turns = createTurns({ brain: steerable(), bridge });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(reactions).toEqual([
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '✍️' },
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '👍' },
    ]);
  });

  it('a route that THROWS acks HERE — the fail-safe direction: the primary can never be the wrong answer', async () => {
    const bridge = fakeBridge();
    const notes = [];
    const mouth = { async route() { throw new Error('roster boom'); }, startStream() { throw new Error('must not be reached'); } };
    const turns = createTurns({ brain: steerable(), bridge, peerMouth: mouth, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(bridge.reactions).toEqual([
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '✍️' },
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '👍' },
    ]);
    expect(notes.filter((l) => /could not decide the route/.test(l))).toHaveLength(2);   // asked once per reaction
  });

  // The 2026-10-14 ✍️/👍 outbreak: a LOCAL mouth not in the chat, so the ack fell back to the ear and
  // came back as the operator's own reaction. Now neither account acks.
  it('a LOCAL mouth that is not in this chat: no ✍️/👍 from the ear either, and the log says why', async () => {
    const { ear, mouthBridge, peerMouth } = earAndMouth({ mouthIsMember: false });
    const notes = [];
    const turns = createTurns({ brain: steerable(), bridge: ear, peerMouth, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);

    expect(await turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY })).toBe(true);
    await settled();
    expect(ear.reactions).toEqual([]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(notes.filter((l) => /the mouth has no room in this chat/.test(l))).toHaveLength(2);
  });

  // CALL SITE 1's per-being half, locked the way sender.mjs's and reply-actions.mjs's already are
  // (tests/spine-sender.test.mjs, tests/reply-actions.test.mjs): the ack rides the BEING's own
  // connection, because it is the same resolver answering.
  it('the ack rides the BEING\'s own connection when the node holds more than one', async () => {
    const main = fakeBridge(), rodz = fakeBridge();
    const holderIsMouth = { route: async () => null, mouthIsElsewhere: () => false };
    const turns = createTurns({ brain: steerable(), bridge: main, bridgeOf: (b) => (b === 'rodz' ? rodz : null), peerMouth: holderIsMouth });
    turns.setLive('rodz:wa:chat-1', LIVE);

    expect(await turns.steerLiveTurn({ to: 'rodz', ev: EV, turnKey: 'rodz:wa:chat-1' })).toBe(true);
    await settled();
    expect(rodz.reactions).toEqual([
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '✍️' },
      { chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '👍' },
    ]);
    expect(main.reactions).toEqual([]);
  });
});

// ── 8. THE /react LIMB RIDES THE MOUTH THE STEER ACK RIDES (live 2026-09-16) ──────────────────
// THE LIVE FAULT, node kg, "conversas con fiona": the operator wrote "e gracias" and E's whole
// turn was `/react #7530 👍`. The 👍 landed from the OPERATOR'S OWN account on his own message,
// while the same turn's placeholder correctly went out on the mouth ("[mouth] … the mouth says
// this reply, in its own room"). The limb reacted on the EAR with the ear's id; the steer ack
// already knew how to hand a reaction to the mouth. Both now go through one placement
// (sender.mjs makeOutbound's `react`). The limb names its target by the EAR's id, so the mouth is
// told the target's cross-account key, read off the ear's own copy of that message.
//
// Everything here is real except the two bridges: boot's makePeerMouth with a LOCAL mouth (one
// node, two connections — kg's shape), its routeLocally/reactLocally, the real chat and message
// keys, and the real createReplyActions.
//
// The ear/mouth pair is shared with §9 (/reply and /media), which is why it sits outside the block.
const LIMB_EV = { surface: 'wa', chatId: CHAT_ID, chatName: 'Group' };
function earAndMouth({ earMessages = [STEERED_ON_PRIMARY], mouthMessages = [STEERED_ON_SECONDARY], mouthIsMember = true, withMouth = true, resolveConvDir } = {}) {
  const logs = [];
  const earListed = [];
  // `primary`: the connection that HOLDS the chat (the ear) — the operator's account.
  const ear = {
    ...fakeBridge(),
    async selfIdentities() { return [PRIMARY_NUM]; },
    async chatHasParticipant(_chatId, identity) { return mouthIsMember && identity === SECONDARY_NUM; },
    async chatRaw() { return AS_PRIMARY; },
    async listMessagesRaw(chatId) { earListed.push(chatId); return earMessages; },
  };
  // `secondary`: the MOUTH — its own room id and its own ids for the same messages, as its bridge
  // noted them arriving (recentMessages: the only place its own copy is looked for).
  const mouthListed = [];
  const mouthBridge = {
    ...fakeBridge(),
    async selfIdentities() { return [SECONDARY_NUM]; },
    async listChatsRaw() { return [AS_SECONDARY]; },
    recentMessages() { return mouthMessages; },
    async listMessagesRaw(chatId) { mouthListed.push(chatId); return mouthMessages; },
  };
  const peerMouth = withMouth
    ? makePeerMouth({ peer: null, bridge: ear, localMouth: () => ({ name: 'secondary', home: 'primary', bridge: mouthBridge }), onLog: (m) => logs.push(`[mouth] ${m}`) })
    : null;
  const actions = createReplyActions({ bridge: ear, peerMouth, bodyEmojiOf: () => '🐶', labelOf: () => 'e', resolveConvDir, onLog: (m) => logs.push(`[actions] ${m}`) });
  const run = async (line) => actions.execute(actions.parse(line, LIMB_EV).run, [], LIMB_EV, { being: 'e' });
  return { ear, mouthBridge, peerMouth, earListed, mouthListed, logs, run, react: () => run(`/react #${STEERED_ON_PRIMARY.id} 👍`) };
}

describe('the /react limb is placed by the MOUTH, on its own copy — never from the ear\'s account', () => {
  const EV = LIMB_EV;
  const LIMB = `/react #${STEERED_ON_PRIMARY.id} 👍`;

  it('THE REPRODUCTION: the 👍 lands on the MOUTH\'s copy (its room, its id) and the ear reacts to nothing', async () => {
    const { ear, mouthBridge, logs, react } = earAndMouth();
    const { ran } = await react();

    expect(mouthBridge.reactions).toEqual([{ chatId: SECONDARY_CHAT_ID, msgId: STEERED_ON_SECONDARY.id, emoji: '👍' }]);
    expect(ear.reactions).toEqual([]);
    expect(ran).toHaveLength(1);                     // it LANDED — the transcript stage-direction is truthful
    expect(logs.join('\n')).toMatch(/'secondary' is saying this reply and placed the 👍 on its own copy/);
  });

  it('a PEER mouth is told the target by the key of the ear\'s copy — the same frame the steer ack sends', async () => {
    const { calls, mouth } = fakeMouth();
    const ear = { ...fakeBridge(), async listMessagesRaw() { return [STEERED_ON_PRIMARY]; } };
    const actions = createReplyActions({ bridge: ear, peerMouth: mouth, onLog: () => {} });
    const { ran } = await actions.execute(actions.parse(LIMB, EV).run, [], EV, { being: 'e' });

    expect(calls.reacts).toEqual([{ chat: AS_PRIMARY, msgKey: STEERED_KEY, timestamp: STEERED_TS, emoji: '👍' }]);
    expect(ear.reactions).toEqual([]);
    expect(ran).toHaveLength(1);
  });

  // A node with no second account (the single-account baseline, operator 2026-10-18): the only
  // account is the operator's, so the being's reaction is a quoted line "👍 (e)", never a reaction.
  it('NO mouth on this node: the /react is a quoted line from the only account, no reaction anywhere', async () => {
    const { ear, mouthBridge, earListed, react } = earAndMouth({ withMouth: false });
    const { ran } = await react();
    expect(ear.reactions).toEqual([]);
    expect(ear.sent).toEqual([{ chat: CHAT_ID, text: '👍 (e)', opts: { replyTo: STEERED_ON_PRIMARY.id } }]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(earListed).toEqual([]);
    expect(ran).toHaveLength(1);
  });

  // A being reacts only through its mouth (operator 2026-10-18). From the ear — the operator's own
  // account — the reaction came back "by An" and was taken as his input.
  // Operator 2026-12-17: with no mouth room the /react is placed from the ear (dispatch.react_without_mouth, default 'ear').
  it('the mouth is NOT in this chat: the 👍 is placed from the ear, the limb lands, and the log says where', async () => {
    const { ear, mouthBridge, logs, react } = earAndMouth({ mouthIsMember: false });
    const { ran } = await react();
    expect(ear.reactions).toEqual([{ chatId: CHAT_ID, msgId: STEERED_ON_PRIMARY.id, emoji: '👍' }]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(ran).toHaveLength(1);
    expect(logs.join('\n')).toMatch(/the mouth has no room in this chat — 👍 placed from the ear account/);
  });

  it('react_without_mouth: none keeps the old behaviour — nobody places the 👍 and the log says why', async () => {
    const { ear, mouthBridge, peerMouth, logs, run } = earAndMouth({ mouthIsMember: false });
    peerMouth.reactWithoutMouth = () => 'none';
    const { ran } = await run(`/react #${STEERED_ON_PRIMARY.id} 👍`);
    expect(ear.reactions).toEqual([]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(ran).toEqual([]);
    expect(logs.join('\n')).toMatch(/the mouth has no room in this chat — no 👍 from either account/);
  });

  // REGRESSION LOCK 2: the mouth is present and the target cannot be named or found on its side.
  // SUPPRESSION IS THE FLOOR — no reaction on EITHER account, the limb does not land, and the log
  // names why. Never a fallback to the ear's account.
  it('mouth present but the target is unkeyable or unmatched: nobody reacts, the limb does not land, the reason is logged', async () => {
    const other = { id: '1117', text: 'something else', timestamp: STEERED_TS };
    for (const [reason, shape] of [
      ['no-key', { earMessages: [] }],                                                        // not on the ear's list at all
      ['no-key', { earMessages: [{ ...STEERED_ON_PRIMARY, text: '' }] }],                     // no body and no attachment: nothing to key
      ['no-match', { mouthMessages: [other] }],                                               // the mouth has no such message
      ['ambiguous', { mouthMessages: [STEERED_ON_SECONDARY, { ...STEERED_ON_SECONDARY, id: '1200' }] }],
    ]) {
      const { ear, mouthBridge, logs, react } = earAndMouth(shape);
      const { ran } = await react();
      expect(ear.reactions, reason).toEqual([]);
      expect(mouthBridge.reactions, reason).toEqual([]);
      expect(ran, reason).toEqual([]);
      const line = logs.find((l) => /could not place the 👍/.test(l));
      expect(line, reason).toContain(reason);
      expect(line).toMatch(/no reaction from this account either/);
    }
  });
});

// ── 9. /reply AND /media ARE SAID BY THE MOUTH TOO (live 2026-09-16) ────────────────────────────
// THE LIVE FAULT, a WhatsApp group: two being-stamped quote-replies ("🐶 Rodz: …", "🐦 wren: …")
// were SENT BY THE OPERATOR'S ACCOUNT (isSender=true), so every other human read a message from the
// operator carrying a being's stamp. The limb sent on the EAR with the ear's id, exactly as /react
// did before §8. Both now go through sender.mjs makeOutbound `say`.
//
// THE FLOOR IS NOT /react's. A reaction that cannot be placed is dropped (cosmetic); a reply
// carries the being's words, so a quote that cannot be placed goes out UNQUOTED from the mouth.
// Only a mouth that cannot say it AT ALL falls back to the ear — the sender's §7 policy for an
// ordinary reply, not a new one.
describe('/reply and /media are said by the MOUTH, in its own room — never from the ear\'s account', () => {
  const TARGET = STEERED_ON_PRIMARY.id;
  const REPLY = `/reply #${TARGET} exacto`;
  const stamp = { bodyEmoji: '🐶', label: 'e', persona: 'e' };
  const convDir = () => { const d = mkdtempSync(join(tmpdir(), 'egpt-mouth-media-')); writeFileSync(join(d, 'pic.png'), 'bytes'); return d; };

  it('THE REPRODUCTION: the mouth says the /reply in its own room, quoting ITS OWN copy (1118), and the ear sends nothing', async () => {
    const { ear, mouthBridge, logs, run } = earAndMouth();
    const { ran } = await run(REPLY);

    expect(mouthBridge.sent).toEqual([{ chat: SECONDARY_CHAT_ID, text: 'exacto', opts: { replyTo: STEERED_ON_SECONDARY.id, ...stamp } }]);
    expect(ear.sent).toEqual([]);
    expect(ran).toHaveLength(1);                     // it LANDED — the stage-direction is truthful
    expect(logs.join('\n')).toMatch(/'secondary' said it in its own room \(its chat FakeRoomId0000000003\), naming its own #1118/);
  });

  it('the mouth cannot find the target: the SAME text goes out UNQUOTED from the mouth, never from the ear, and the log says why', async () => {
    const other = { id: '1117', text: 'something else', timestamp: STEERED_TS };
    for (const [reason, shape] of [
      ['no-key', { earMessages: [] }],                                                        // not on the ear's recent list
      ['no-key', { earMessages: [{ ...STEERED_ON_PRIMARY, text: '' }] }],                     // no body and no attachment: nothing to key
      ['no-match', { mouthMessages: [other] }],                                               // the mouth has no such message (or it is past the lookback)
      ['ambiguous', { mouthMessages: [STEERED_ON_SECONDARY, { ...STEERED_ON_SECONDARY, id: '1200' }] }],
    ]) {
      const { ear, mouthBridge, logs, run } = earAndMouth(shape);
      const { ran } = await run(REPLY);
      expect(mouthBridge.sent, reason).toEqual([{ chat: SECONDARY_CHAT_ID, text: 'exacto', opts: { replyTo: null, ...stamp } }]);
      expect(ear.sent, reason).toEqual([]);
      expect(ran, reason).toHaveLength(1);
      const line = logs.find((l) => /cannot find #2901 on its own copy/.test(l));
      expect(line, reason).toContain(reason);
      expect(logs.join('\n')).toMatch(/'secondary' said it in its own room \(its chat FakeRoomId0000000003\), UNQUOTED/);
    }
  });

  it('/media in a mouth chat goes out through the mouth, in its own room', async () => {
    const { ear, mouthBridge, run } = earAndMouth({ resolveConvDir: async () => convDir() });
    const { ran } = await run('/media pic.png look');

    expect(mouthBridge.media).toHaveLength(1);
    expect(mouthBridge.media[0]).toMatchObject({ chat: SECONDARY_CHAT_ID, opts: { caption: 'look', ...stamp } });
    expect(mouthBridge.media[0].path).toMatch(/pic\.png$/);
    expect(ear.media).toEqual([]);
    expect(ran).toHaveLength(1);
  });

  // REGRESSION LOCK: a chat the ear's own account answers in is byte-identical to before.
  it('NO mouth for this chat: /reply and /media go out on the ear exactly as before, and nothing extra is read', async () => {
    for (const shape of [{ withMouth: false }, { mouthIsMember: false }]) {
      const { ear, mouthBridge, earListed, run } = earAndMouth({ ...shape, resolveConvDir: async () => convDir() });
      const { ran } = await run(`${REPLY}\n/media pic.png look`);
      expect(ear.sent, JSON.stringify(shape)).toEqual([{ chat: CHAT_ID, text: 'exacto', opts: { replyTo: TARGET, ...stamp } }]);
      expect(ear.media).toHaveLength(1);
      expect(ear.media[0]).toMatchObject({ chat: CHAT_ID, opts: { caption: 'look', ...stamp } });
      expect(mouthBridge.sent).toEqual([]);
      expect(mouthBridge.media).toEqual([]);
      expect(earListed).toEqual([]);
      expect(ran).toHaveLength(2);
    }
  });

  // THE MOUTH CANNOT SAY IT AT ALL: the sender's §7 policy for an ordinary reply — this account
  // says it, loudly. `ran` stays truthful either way.
  it('the mouth\'s own send fails: the ear says it, quoting its own id, and says so; both failing lands nothing', async () => {
    const a = earAndMouth();
    a.mouthBridge.send = () => null;
    const { ran } = await a.run(REPLY);
    expect(a.ear.sent).toEqual([{ chat: CHAT_ID, text: 'exacto', opts: { replyTo: TARGET, ...stamp } }]);
    expect(ran).toHaveLength(1);
    expect(a.logs.join('\n')).toMatch(/FALLING BACK TO THIS ACCOUNT — 'secondary' did not say it/);

    const b = earAndMouth();
    b.mouthBridge.send = () => { throw new Error('mouth down'); };
    b.ear.send = () => null;
    const r = await b.run(REPLY);
    expect(r.ran).toEqual([]);
    expect(b.logs.join('\n')).toMatch(/'secondary' threw saying it — mouth down/);
    expect(b.logs.join('\n')).toMatch(/reply: → #2901 not delivered/);
  });

  // THE PEER SPINE: the link has no verb that quotes and none for media (mouth.mjs). The reply is
  // said UNQUOTED through the same reply train the sender opens, with the sender's wrap; media falls
  // to the ear like any line the mouth cannot say.
  it('a PEER mouth says the /reply unquoted through its reply train; /media, which the link cannot carry, stays on the ear', async () => {
    const { calls, mouth } = fakeMouth();
    const ear = { ...fakeBridge(), async listMessagesRaw() { return [STEERED_ON_PRIMARY]; } };
    const logs = [];
    const actions = createReplyActions({ bridge: ear, peerMouth: mouth, bodyEmojiOf: () => '🐶', labelOf: () => 'e', resolveConvDir: async () => convDir(), onLog: (m) => logs.push(m) });
    const { ran } = await actions.execute(actions.parse(`${REPLY}\n/media pic.png look`, LIMB_EV).run, [], LIMB_EV, { being: 'e' });

    expect(calls.streams).toHaveLength(1);
    expect(calls.streams[0].chat).toBe(AS_PRIMARY);
    expect(calls.streams[0].finals).toEqual(['exacto']);
    expect(calls.streams[0].opts.render('exacto')).toBe('«🐶|e|exacto|kg»');   // this node's wrap, bound to the being
    expect(ear.sent).toEqual([]);
    expect(ear.media).toHaveLength(1);
    expect(ran).toHaveLength(2);
    expect(logs.join('\n')).toMatch(/the peer says it UNQUOTED/);
    expect(logs.join('\n')).toMatch(/media e\/chat-1: the mouth link has no verb for this/);
  });

  it('a PEER mouth that cannot deliver the reply: the ear says it, quoted with its own id', async () => {
    const { mouth } = fakeMouth({ answer: { ok: false, reason: 'unreachable', detail: 'link gone' } });
    const ear = fakeBridge();
    const actions = createReplyActions({ bridge: ear, peerMouth: mouth, bodyEmojiOf: () => '🐶', labelOf: () => 'e', onLog: () => {} });
    const { ran } = await actions.execute(actions.parse(REPLY, LIMB_EV).run, [], LIMB_EV, { being: 'e' });
    expect(ear.sent).toEqual([{ chat: CHAT_ID, text: 'exacto', opts: { replyTo: TARGET, ...stamp } }]);
    expect(ran).toHaveLength(1);
  });
});

// ── 10. /edit IS MADE BY THE ACCOUNT THAT SAID THE LINE (operator 2026-09-16) ────────────────────
// *"every output of the spine comes through the mouth … I doubt edits come out of the ear, since it
// is Rodz who is replying."* A being's lines are sent BY THE MOUTH, so the '#<id>' the model names
// for one of them is the EAR's copy of a message the MOUTH sent — and the ear's own-send memory,
// correctly, has never heard of it. /edit asked the ear, so on a two-account node every edit of a
// being's own line was refused: not misrouted, broken. It now goes through the placement /reply
// uses (sender.mjs makeOutbound `say`): the mouth finds ITS OWN copy by the cross-account key and
// edits it only if IT sent it — the fail-closed check asked in the namespace of the account editing.
//
// THE FLOOR IS THE OLD ONE: never an edit on a message that is not ours. A mouth that cannot name its
// own copy has nothing to edit; the ear is then asked the same question of ITS id, which refuses a
// line the mouth said and edits only a line the ear itself sent (the §7 fallback's, say).
const SAID_TEXT = '🐶 e: hola a todos';
const SAID_TS = Date.parse('2026-09-16T18:00:00.000Z');
const SAID_ON_PRIMARY = { id: '2950', text: SAID_TEXT, timestamp: SAID_TS };     // the ear's view — the '#<id>' the model reads
const SAID_ON_SECONDARY = { id: '1150', text: SAID_TEXT, timestamp: SAID_TS };   // the mouth's own

describe('/edit is made by the MOUTH on its own message — and never lands on one that is not ours', () => {
  const EDIT = `/edit #${SAID_ON_PRIMARY.id} hola, corregido`;
  const stamp = { bodyEmoji: '🐶', label: 'e', persona: 'e' };
  const edited = (chat, msgId) => [{ chat, msgId, text: 'hola, corregido', opts: stamp }];
  // The ordinary two-account shape: the mouth said the line, so the MOUTH's memory holds it.
  const node = (shape = {}) => {
    const n = earAndMouth({ earMessages: [SAID_ON_PRIMARY], mouthMessages: [SAID_ON_SECONDARY], ...shape });
    n.mouthBridge.own.add(`${SECONDARY_CHAT_ID}|${SAID_ON_SECONDARY.id}`);
    return n;
  };

  it('THE REPRODUCTION: the mouth edits ITS OWN copy (1150, its room), and the ear edits nothing', async () => {
    const { ear, mouthBridge, logs, run } = node();
    const { ran } = await run(EDIT);

    expect(mouthBridge.edits).toEqual(edited(SECONDARY_CHAT_ID, SAID_ON_SECONDARY.id));
    expect(ear.edits).toEqual([]);
    expect(ran).toHaveLength(1);                     // it LANDED — the stage-direction is truthful
    expect(logs.join('\n')).toMatch(/edit e\/chat-1: 'secondary' said it in its own room \(its chat FakeRoomId0000000003\), naming its own #1150/);
  });

  it('the mouth cannot identify its own copy: NOTHING is edited on either account, the limb does not land, and the log says why', async () => {
    const other = { id: '1149', text: 'otra cosa', timestamp: SAID_TS };
    for (const [reason, shape] of [
      ['no-key', { earMessages: [] }],                                                    // not on the ear's recent list
      ['no-key', { earMessages: [{ ...SAID_ON_PRIMARY, text: '' }] }],                    // no body to key
      ['no-match', { mouthMessages: [other] }],                                           // the mouth holds no such message
      ['ambiguous', { mouthMessages: [SAID_ON_SECONDARY, { ...SAID_ON_SECONDARY, id: '1151' }] }],
    ]) {
      const { ear, mouthBridge, logs, run } = node(shape);
      const { ran } = await run(EDIT);
      expect(mouthBridge.edits, reason).toEqual([]);
      expect(ear.edits, reason).toEqual([]);
      expect(ran, reason).toEqual([]);
      const line = logs.find((l) => /edit e\/chat-1: 'secondary' cannot find #2950 on its own copy/.test(l));
      expect(line, `${reason}\n${logs.join('\n')}`).toContain(reason);
      expect(logs.join('\n'), reason).toMatch(/edit: #2950 is not one of our messages — rejected \(fail-closed\)/);
    }
  });

  // The mouth FINDS a copy — but the line was never its own: the ear said it (the sender's §7
  // fallback). The mouth refuses by its own memory, and the ear, asked the same question, edits
  // ITS own line by its own id. Nothing is edited that the editing account did not send.
  it('a line the EAR said: the mouth refuses its copy, and the ear edits its own line by its own id', async () => {
    const { ear, mouthBridge, run } = earAndMouth({ earMessages: [SAID_ON_PRIMARY], mouthMessages: [SAID_ON_SECONDARY] });
    ear.own.add(`${CHAT_ID}|${SAID_ON_PRIMARY.id}`);
    const { ran } = await run(EDIT);
    expect(mouthBridge.edits).toEqual([]);
    expect(ear.edits).toEqual(edited(CHAT_ID, SAID_ON_PRIMARY.id));
    expect(ran).toHaveLength(1);
  });

  // REGRESSION LOCK: no mouth, or a chat the mouth cannot reach (a Self-DM) — the ear, its own id,
  // its own ownership check, exactly as before, and no message list is read.
  it('NO mouth, or one that cannot reach the chat: the ear edits its own line by its own id, exactly as before', async () => {
    for (const shape of [{ withMouth: false }, { mouthIsMember: false }]) {
      const { ear, mouthBridge, earListed, run } = node(shape);
      ear.own.add(`${CHAT_ID}|${SAID_ON_PRIMARY.id}`);
      const { ran } = await run(EDIT);
      expect(ear.edits, JSON.stringify(shape)).toEqual(edited(CHAT_ID, SAID_ON_PRIMARY.id));
      expect(mouthBridge.edits).toEqual([]);
      expect(earListed).toEqual([]);
      expect(ran).toHaveLength(1);
    }
  });

  // THE PEER SPINE: the link has no verb that edits (mouth.mjs), so /edit stays where /media stays —
  // on this account, under this account's own ownership check. A documented limit, not a new one.
  it('a PEER mouth: /edit stays on the ear, under the ear\'s own ownership check', async () => {
    const { mouth } = fakeMouth();
    const ear = { ...fakeBridge(), async listMessagesRaw() { return [SAID_ON_PRIMARY]; } };
    ear.own.add(`${CHAT_ID}|${SAID_ON_PRIMARY.id}`);
    const actions = createReplyActions({ bridge: ear, peerMouth: mouth, bodyEmojiOf: () => '🐶', labelOf: () => 'e', onLog: () => {} });
    const { ran } = await actions.execute(actions.parse(EDIT, LIMB_EV).run, [], LIMB_EV, { being: 'e' });
    expect(ear.edits).toEqual(edited(CHAT_ID, SAID_ON_PRIMARY.id));
    expect(ran).toHaveLength(1);
  });
});

// ── 11. THE VOICE NOTE A REPLY ATTACHES IS SAID BY THE MOUTH TOO (operator 2026-09-16) ───────────
// A voice-triggered turn attaches synthesized audio as a reply TO the text just delivered
// (src/spine/spine.mjs, VOICE-OUT). The text rides the mouth; the attach rode the EAR — so the
// operator's own account posted the being's voice. It now goes through makeOutbound `say`, as /media
// does, and the text it quotes is named to the mouth by the key of the copy its id actually lives on:
// the mouth's own room when the mouth said it, this chat's connection when the §7 fallback did.
describe('the voice attach is said by the MOUTH, replying to the text in its own room', () => {
  const VOICE_EV = { surface: 'wa', node: 'wa', chatId: CHAT_ID, chatName: 'Group', senderId: 'u-1', senderName: 'An', msgId: 'm1', ts: 1000, body: 'hola', kind: 'text', raw: {}, isVoice: true };
  // THE WHOLE TURN, real: createSpine + createSender + makePeerMouth with a local mouth (kg's shape).
  // Only the two bridges and the brain are fakes. Each stream settles with the id its own account
  // gave the delivered text: 'mouth-said' on the mouth, 'ear-said' on the ear.
  const voiceNode = ({ mouthDelivers = true, ...shape } = {}) => {
    const n = earAndMouth(shape);
    let cb = null;
    Object.assign(n.ear, { onMessage(fn) { cb = fn; }, emit: (m) => cb(m), stop() {} });
    const settle = (bridge, id, delivers = true) => {
      const open = bridge.startStream;
      bridge.startStream = (...a) => {
        const h = open(...a);
        const finish = h.finish;
        h.finish = async (t) => { await finish(t); h.delivered = delivers; h.confirmedId = delivers ? id : null; };
        return h;
      };
    };
    settle(n.mouthBridge, 'mouth-said', mouthDelivers);
    settle(n.ear, 'ear-said');
    const sender = createSender({ bridge: n.ear, bodyEmojiOf: () => '🐶', peerMouth: n.peerMouth, onLog: (m) => n.logs.push(`[mouth] ${m}`) });
    const spine = createSpine({
      bridge: n.ear, peerMouth: n.peerMouth,
      brain: { async turn() { return { text: 'hola a todos', sessionId: 's1' }; } },
      identity: { build: (msg) => ({ ...msg, line: msg.body }) }, router: { resolve: () => 'e' },
      gating: { async decide() { return { mode: 'on', receives: true, mayReply: true, sendToEgpt: 'mode' }; }, surfaces: (d) => d.mayReply },
      sender, transcript: { log() {}, logAction() {} }, heartbeats: { runDue() {} }, store: { recordThread() {} },
      clock: { now: () => 1000 }, synthesize: async () => Buffer.from('AUDIO'), voice: 'v',
      log: { line: (m) => n.logs.push(m) },
    });
    spine.start();
    return { ...n, say: () => n.ear.emit(VOICE_EV) };
  };
  const SAID_BY_MOUTH = { id: 'mouth-said', text: SAID_TEXT, timestamp: SAID_TS };
  const SAID_BY_EAR = { id: 'local-1', text: SAID_TEXT, timestamp: SAID_TS };       // fakeBridge.send's confirmedId
  const COPY_ON_MOUTH = { id: 'mouth-copy', text: SAID_TEXT, timestamp: SAID_TS };

  it('THE REPRODUCTION: the mouth said the text, and the mouth attaches the voice in its own room, replying to ITS own text', async () => {
    const { ear, mouthBridge, say } = voiceNode({ mouthMessages: [SAID_BY_MOUTH] });
    await say();

    expect(mouthBridge.media).toHaveLength(1);
    expect(mouthBridge.media[0]).toMatchObject({ chat: SECONDARY_CHAT_ID, opts: { replyTo: 'mouth-said' } });
    expect(ear.media).toEqual([]);
  });

  it('the mouth cannot find the text on its own copy: the voice still goes out from the MOUTH, UNQUOTED, and the log says why', async () => {
    const { ear, mouthBridge, logs, say } = voiceNode({ mouthMessages: [] });
    await say();

    expect(mouthBridge.media).toHaveLength(1);
    expect(mouthBridge.media[0]).toMatchObject({ chat: SECONDARY_CHAT_ID, opts: { replyTo: null } });
    expect(ear.media).toEqual([]);
    expect(logs.join('\n')).toMatch(/voice: #mouth-said is not among the recent messages of FakeRoomId0000000003 on 'secondary'/);
    expect(logs.join('\n')).toMatch(/voice e\/chat-1: 'secondary' cannot find its target on its own copy \(no-key/);
  });

  // The mouth's stream did not deliver, so the §7 fallback said the text on the ear, with the ear's
  // id. The voice is still the mouth's to say — quoting the mouth's own copy of that text, keyed off
  // the ear's copy, where that id actually lives.
  it('the text fell back to the ear: the voice goes from the MOUTH, replying to its own copy of that text', async () => {
    const { ear, mouthBridge, say } = voiceNode({ mouthDelivers: false, earMessages: [SAID_BY_EAR], mouthMessages: [COPY_ON_MOUTH] });
    await say();

    expect(ear.sent.map((s) => s.chat)).toEqual([CHAT_ID]);                             // the §7 fallback, as before
    expect(mouthBridge.media).toHaveLength(1);
    expect(mouthBridge.media[0]).toMatchObject({ chat: SECONDARY_CHAT_ID, opts: { replyTo: 'mouth-copy' } });
    expect(ear.media).toEqual([]);
  });

  // REGRESSION LOCK: no mouth, or a chat the mouth cannot reach (a Self-DM) — the ear attaches to its
  // own text by its own id, exactly as before, and no message list is read.
  it('NO mouth, or one that cannot reach the chat: the ear attaches the voice to its own text, exactly as before', async () => {
    for (const shape of [{ withMouth: false }, { mouthIsMember: false }]) {
      const { ear, mouthBridge, earListed, say } = voiceNode(shape);
      await say();
      expect(ear.media, JSON.stringify(shape)).toHaveLength(1);
      expect(ear.media[0]).toMatchObject({ chat: CHAT_ID, opts: { replyTo: 'ear-said' } });
      expect(mouthBridge.media).toEqual([]);
      expect(earListed).toEqual([]);
    }
  });
});

// ── 10b. A BACKGROUND STATUS QUOTES THE BEING'S OWN REPLY, IN THE ROOM IT IS SAID IN (2026-10-16) ──
// liveness posts the status (sender.post, one send — operator 2026-10-30) with the dispatching turn's
// reply id and the room that id lives in (`replyIn`, the sender's confirmedIn). Said by the mouth, it
// quotes the mouth's own copy, found as /reply and the voice attach find it (keyOf + quote); else
// unquoted. Never another room's id.
describe("a background status quotes the being's reply in the room the status is said in", () => {
  const STATUS = '⚙️ background work (1):\n• Run the audit · 4m00s';
  const statusNode = (shape) => {
    const n = earAndMouth(shape);
    const sender = createSender({ bridge: n.ear, bodyEmojiOf: () => '🐶', peerMouth: n.peerMouth, onLog: (m) => n.logs.push(`[mouth] ${m}`) });
    const post = async (replyTo, replyIn) => { await sender.post(CHAT_ID, STATUS, { being: 'e', replyTo, replyIn }); };
    return { ...n, post };
  };
  const mouthRoom = (bridge) => ({ connection: 'secondary', bridge, chatId: SECONDARY_CHAT_ID });
  const opened = (bridge) => bridge.sent.map((s) => [s.chat, s.opts.replyTo]);

  it('the mouth said the reply: the status is ONE send by the mouth, quoting that same message', async () => {
    const { ear, mouthBridge, post } = statusNode({ mouthMessages: [SAID_ON_SECONDARY] });
    await post(SAID_ON_SECONDARY.id, mouthRoom(mouthBridge));
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, SAID_ON_SECONDARY.id]]);
    expect(mouthBridge.sent[0]).toMatchObject({ text: STATUS, opts: { bodyEmoji: '🐶', persona: 'e' } });
    expect(mouthBridge.streams).toEqual([]);
    expect(ear.sent).toEqual([]);
  });

  it("the reply fell back to the ear: the status is said by the mouth, quoting the MOUTH's own copy — never the ear's id", async () => {
    const { ear, mouthBridge, post } = statusNode({ earMessages: [SAID_ON_PRIMARY], mouthMessages: [SAID_ON_SECONDARY] });
    await post(SAID_ON_PRIMARY.id, null);
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, SAID_ON_SECONDARY.id]]);
    expect(ear.sent).toEqual([]);
  });

  it('the mouth cannot find its copy: the status goes out UNQUOTED from the mouth, and the log says why', async () => {
    const { mouthBridge, logs, post } = statusNode({ earMessages: [SAID_ON_PRIMARY], mouthMessages: [] });
    await post(SAID_ON_PRIMARY.id, null);
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, null]]);
    expect(logs.join('\n')).toMatch(/status e\/chat-1: 'secondary' cannot find #2950 on its own copy/);
  });

  it("the reply lives in the mouth's room but the status is said on the ear: UNQUOTED, never the mouth's id", async () => {
    const { ear, mouthBridge, post } = statusNode({ mouthIsMember: false });
    await post(SAID_ON_SECONDARY.id, mouthRoom(mouthBridge));
    expect(opened(ear)).toEqual([[CHAT_ID, null]]);
    expect(mouthBridge.sent).toEqual([]);
  });

  it("NO mouth: the status quotes the ear's own id and no message list is read", async () => {
    const { ear, earListed, post } = statusNode({ withMouth: false });
    await post(SAID_ON_PRIMARY.id, null);
    expect(opened(ear)).toEqual([[CHAT_ID, SAID_ON_PRIMARY.id]]);
    expect(earListed).toEqual([]);
  });
});

// ── 10c. AN ORDINARY REPLY QUOTES THE MOUTH'S OWN COPY OF WHAT IT ANSWERS (live 2026-10-16) ──────
// SI+Contoso: the placeholder opened in the mouth's room carrying the EAR's id, so it quoted nothing.
// It now quotes the mouth's own copy (quoteIn, as the status does), looked up at most WAIT before the
// placeholder opens unquoted, once per message.
describe("an ordinary reply quotes the mouth's own copy of the message it answers", () => {
  const WAIT = 1000;   // sender.mjs QUOTE_WAIT_MS
  const TEXT_EV = { surface: 'wa', node: 'wa', chatId: CHAT_ID, chatName: 'Group', senderId: 'u-1', senderName: 'An', msgId: STEERED_ON_PRIMARY.id, ts: 1000, body: STEERED_TEXT, kind: 'text', raw: {} };
  const node = (shape = {}) => {
    const n = earAndMouth(shape);
    const sender = createSender({ bridge: n.ear, bodyEmojiOf: () => '🐶', peerMouth: n.peerMouth, onLog: (m) => n.logs.push(`[mouth] ${m}`) });
    return { ...n, sender };
  };
  // The whole turn, real, as §11's voiceNode: createSpine + createSender + makePeerMouth.
  const spineNode = (shape) => {
    const n = node(shape);
    let cb = null;
    Object.assign(n.ear, { onMessage(fn) { cb = fn; }, stop() {} });
    createSpine({
      bridge: n.ear, peerMouth: n.peerMouth,
      brain: { async turn() { return { text: 'hola a todos', sessionId: 's1' }; } },
      identity: { build: (msg) => ({ ...msg, line: msg.body }) }, router: { resolve: () => 'e' },
      gating: { async decide() { return { mode: 'on', receives: true, mayReply: true, sendToEgpt: 'mode' }; }, surfaces: (d) => d.mayReply },
      sender: n.sender, transcript: { log() {}, logAction() {} }, heartbeats: { runDue() {} }, store: { recordThread() {} },
      clock: { now: () => 1000 }, log: { line: (m) => n.logs.push(m) },
    }).start();
    return { ...n, say: (extra = {}) => cb({ ...TEXT_EV, ...extra }) };
  };
  const opened = (bridge) => bridge.streams.map((s) => [s.chat, s.opts.replyTo]);
  const open = (sender, opts = {}) => sender.open(CHAT_ID, { being: 'e', replyTo: STEERED_ON_PRIMARY.id, replyIn: null, ...opts });
  afterEach(() => vi.useRealTimers());

  it("THE REPRODUCTION: the placeholder opens in the mouth's room quoting the MOUTH's copy (1118), never the ear's 2901", async () => {
    const { ear, mouthBridge, earListed, mouthListed, say } = spineNode();
    await say();
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, STEERED_ON_SECONDARY.id]]);
    expect(ear.streams).toEqual([]);
    expect(earListed).toEqual([CHAT_ID]);                 // the key, off the ear's copy
    expect(mouthListed).toEqual([]);                      // its own copy from its arrival record — never a GET
  });

  it('NO mouth, or one not in the chat: the ear quotes its own id and no message list is read', async () => {
    for (const shape of [{ withMouth: false }, { mouthIsMember: false }]) {
      const { ear, mouthBridge, earListed, mouthListed, say } = spineNode(shape);
      await say();
      expect(opened(ear), JSON.stringify(shape)).toEqual([[CHAT_ID, STEERED_ON_PRIMARY.id]]);
      expect(mouthBridge.streams).toEqual([]);
      expect([...earListed, ...mouthListed]).toEqual([]);
    }
  });

  it('no mouth wired: the placeholder still opens on the same tick', () => {
    const { ear, sender } = node({ withMouth: false });
    open(sender);
    expect(opened(ear)).toEqual([[CHAT_ID, STEERED_ON_PRIMARY.id]]);
  });

  it("a peer-spine mouth: unchanged — no quote is asked, and its local fallback quotes the ear's id in the ear's room", async () => {
    const { mouth, calls } = fakeMouth();
    mouth.quote = vi.fn();
    const { bridge, sender } = senderWith(mouth);
    open(sender);
    await settled();
    expect(calls.streams).toHaveLength(1);
    expect(mouth.quote).not.toHaveBeenCalled();
    expect(bridge.streams).toEqual([]);
    calls.streams[0].opts.fallback();
    expect(opened(bridge)).toEqual([[CHAT_ID, STEERED_ON_PRIMARY.id]]);
  });

  it('the mouth has no copy: UNQUOTED from the mouth, and the log says why', async () => {
    const { ear, mouthBridge, logs, sender } = node({ mouthMessages: [] });
    open(sender);
    await settled();
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, null]]);
    expect(ear.streams).toEqual([]);
    expect(logs.join('\n')).toMatch(/reply e\/chat-1: 'secondary' cannot find #2901 on its own copy \(no-match/);
  });

  it('a copy that never arrives: the placeholder opens UNQUOTED at WAIT, not later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { mouthBridge, logs, sender } = node({ mouthMessages: [] });
    mouthBridge.awaitMessage = () => new Promise(() => {});
    open(sender);
    await vi.advanceTimersByTimeAsync(WAIT - 1);
    expect(mouthBridge.streams).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, null]]);
    expect(logs.join('\n')).toMatch(/reply e\/chat-1: 'secondary' did not find #2901 within 1000ms — unquoted/);
  });

  it('one message answered by two beings: the ear is listed once, the mouth never', async () => {
    const { mouthBridge, earListed, mouthListed, sender } = node();
    open(sender);
    open(sender, { being: 'k' });
    await settled();
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, STEERED_ON_SECONDARY.id], [SECONDARY_CHAT_ID, STEERED_ON_SECONDARY.id]]);
    expect(earListed).toEqual([CHAT_ID]);
    expect(mouthListed).toEqual([]);
  });

  // ── FROM DATA ALREADY AT HAND (2026-10-18: the quote held the placeholder ~1s on two GETs) ──
  const KEY = { msgKey: STEERED_KEY, timestamp: STEERED_TS };
  it("the event carries its own cross-account key: the ear's list is never read", async () => {
    const { ear, mouthBridge, earListed, say } = spineNode();
    await say({ msgHash: STEERED_KEY, msgTs: STEERED_TS });
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, STEERED_ON_SECONDARY.id]]);
    expect(ear.streams).toEqual([]);
    expect(earListed).toEqual([]);
  });

  it('the mouth already saw its copy arrive: the placeholder opens quoting it while a slow list never returns', async () => {
    const { mouthBridge, mouthListed, sender } = node();
    mouthBridge.recentMessages = () => [STEERED_ON_SECONDARY];
    mouthBridge.listMessagesRaw = () => new Promise(() => {});
    open(sender, { replyKey: KEY });
    await settled();
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, STEERED_ON_SECONDARY.id]]);
    expect(mouthListed).toEqual([]);
  });

  it("its copy lands after the placeholder was asked for: taken on arrival, not after the list", async () => {
    const { mouthBridge, sender } = node();
    const waiters = [];
    mouthBridge.recentMessages = () => [];
    mouthBridge.awaitMessage = (_chat, test) => new Promise((r) => waiters.push({ test, r }));
    mouthBridge.listMessagesRaw = () => new Promise(() => {});
    open(sender, { replyKey: KEY });
    await settled();
    expect(mouthBridge.streams).toEqual([]);            // not yet: no copy, list still out
    for (const w of waiters) if (w.test(STEERED_ON_SECONDARY)) w.r(STEERED_ON_SECONDARY);
    await settled();
    expect(opened(mouthBridge)).toEqual([[SECONDARY_CHAT_ID, STEERED_ON_SECONDARY.id]]);
  });
});

// ── 10d. THE MOUTH'S OWN COPY, FROM ITS ARRIVAL ALONE (live 2026-10-18, reve) ────────────────────
// "e" from the operator's Beeper client: the ear's copy carries ms (…16.013Z), the mouth's arrives
// ~0.8s later truncated (…16.000Z). The waiter compared the timestamp exactly, so the ✍️ / quote
// found nothing; with an older "e" in the chat it picked the old one, or refused both. The copy is
// now taken from the mouth's arrival record only (no GET), matched to the second.
describe("the mouth's own copy is found by its arrival, to the second — never by a search", () => {
  const KEY = 'e:wa:chat-1';
  const LIVE = { senderId: 'an', chatId: CHAT_ID };
  const EAR_TS = Date.parse('2026-10-19T01:44:16.013Z');
  const E_ON_EAR = { id: '34360', text: 'e', timestamp: EAR_TS };
  const NEW_E = { id: '14688', text: 'e', timestamp: '2026-10-19T01:44:16.000Z' };
  const OLD_E = { id: '14685', text: 'e', timestamp: '2026-10-19T01:33:51.000Z' };
  const E_KEY = crossAccountMsgKey(E_ON_EAR);
  const EV = { surface: 'wa', chatId: CHAT_ID, senderId: 'an', senderName: 'An', body: 'e', msgId: E_ON_EAR.id, msgHash: E_KEY, msgTs: EAR_TS };
  // The mouth bridge's arrival record as beeper.mjs keeps it: noted on arrival, waiters fired then.
  const arrivals = (bridge, seen) => {
    const waiters = new Set();
    bridge.recentMessages = () => [...seen];
    bridge.awaitMessage = (_chat, test, ms) => new Promise((resolve) => {
      const w = { test, done: (m) => { clearTimeout(t); waiters.delete(w); resolve(m); } };
      const t = setTimeout(() => w.done(null), ms);
      waiters.add(w);
    });
    return (msg) => { seen.push(msg); for (const w of [...waiters]) if (w.test(msg)) w.done(msg); };
  };
  const steerNode = (already = []) => {
    const n = earAndMouth({ earMessages: [E_ON_EAR], mouthMessages: [...already] });
    const arrive = arrivals(n.mouthBridge, [...already]);
    const notes = [];
    const brain = { async allowNewInput() { return 'any'; }, steer: () => ({ ack: Promise.resolve({ ok: true }) }) };
    const turns = createTurns({ brain, bridge: n.ear, peerMouth: n.peerMouth, log: { line: (s) => notes.push(s) } });
    turns.setLive(KEY, LIVE);
    return { ...n, arrive, notes, steer: () => turns.steerLiveTurn({ to: 'e', ev: EV, turnKey: KEY }) };
  };
  const on = (id, ...emojis) => emojis.map((emoji) => ({ chatId: SECONDARY_CHAT_ID, msgId: id, emoji }));
  afterEach(() => vi.useRealTimers());

  it('THE REPRODUCTION (21:33): the copy lands 800ms after the lookup, ms vs whole second — the ✍️ goes on it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { ear, mouthBridge, mouthListed, arrive, steer } = steerNode();
    const steered = steer();
    await vi.advanceTimersByTimeAsync(800);
    arrive(NEW_E);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await steered).toBe(true);
    expect(mouthBridge.reactions).toEqual(on('14688', '✍️', '👍'));
    expect(ear.reactions).toEqual([]);
    expect(mouthListed).toEqual([]);                      // no search
  });

  it('THE REPRODUCTION (21:44): an older "e" and the new one, ms vs whole second — the new one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { mouthBridge, mouthListed, steer } = steerNode([OLD_E, NEW_E]);
    const steered = steer();
    await vi.advanceTimersByTimeAsync(10);
    expect(await steered).toBe(true);
    expect(mouthBridge.reactions).toEqual(on('14688', '✍️', '👍'));
    expect(mouthListed).toEqual([]);
  });

  it('only the older "e" has arrived: it is never taken — the new one is waited for', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { mouthBridge, mouthListed, arrive, steer } = steerNode([OLD_E]);
    const steered = steer();
    await vi.advanceTimersByTimeAsync(300);
    expect(mouthBridge.reactions).toEqual([]);            // not on 14685
    arrive(NEW_E);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await steered).toBe(true);
    expect(mouthBridge.reactions).toEqual(on('14688', '✍️', '👍'));
    expect(mouthListed).toEqual([]);
  });

  it('the reply quote: the copy lands 400ms late — the placeholder quotes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const n = earAndMouth({ earMessages: [E_ON_EAR], mouthMessages: [] });
    const arrive = arrivals(n.mouthBridge, []);
    const sender = createSender({ bridge: n.ear, bodyEmojiOf: () => '🐶', peerMouth: n.peerMouth, onLog: (m) => n.logs.push(m) });
    sender.open(CHAT_ID, { being: 'e', replyTo: E_ON_EAR.id, replyIn: null, replyKey: { msgKey: E_KEY, timestamp: EAR_TS } });
    await vi.advanceTimersByTimeAsync(400);
    expect(n.mouthBridge.streams).toEqual([]);
    arrive(NEW_E);
    await vi.advanceTimersByTimeAsync(10);
    expect(n.mouthBridge.streams.map((s) => [s.chat, s.opts.replyTo])).toEqual([[SECONDARY_CHAT_ID, '14688']]);
    expect(n.mouthListed).toEqual([]);
  });

  it('REGRESSION LOCK: a copy that never arrives — no-match after COPY_WAIT_MS, no reaction anywhere, logged', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { ear, mouthBridge, mouthListed, notes, steer } = steerNode([OLD_E]);
    const steered = steer();
    await vi.advanceTimersByTimeAsync(999);
    expect(notes.join('\n')).not.toMatch(/could not place the ✍️/);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await steered).toBe(true);
    expect(mouthBridge.reactions).toEqual([]);
    expect(ear.reactions).toEqual([]);
    expect(notes.join('\n')).toMatch(/could not place the ✍️ \(no-match: .*nor did it arrive within 1000ms\)/);
    expect(mouthListed).toEqual([]);
  });

  it('REGRESSION LOCK: two "e" in the same second — refused, no reaction anywhere', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { ear, mouthBridge, notes, steer } = steerNode([NEW_E, { ...NEW_E, id: '14689' }]);
    const steered = steer();
    await vi.advanceTimersByTimeAsync(10);
    expect(await steered).toBe(true);
    expect(mouthBridge.reactions).toEqual([]);
    expect(ear.reactions).toEqual([]);
    expect(notes.join('\n')).toMatch(/could not place the ✍️ \(ambiguous: .*refusing to pick/);
  });
});

// ── 11. A REACTION THAT COMES BACK OFF (2026-09-16, the 🎧 listening mark) ───────────────────────
// THE LIVE FAULT, node kg: `reaction 🎧 by An → #7780` — the listening mark on a voice note came from
// the operator's own account, because the bridge placed it on whichever connection received the note.
// It now goes through the one placement (sender.mjs makeOutbound `react`), which could only ADD. A
// mark has to come back off, from the same account, on the same copy — so the placement and the
// mouth's react verb take `remove`, and a mark that could not come back off (a PEER mouth: the link
// has no verb for it) is never placed.
describe('the one placement takes a reaction back off, on the account that placed it', () => {
  // The inbound voice note as the two accounts' APIs serve it: no body, the same attachment.
  const NOTE_TS = '2026-09-15T15:33:38.000Z';
  const att = (id) => ({ type: 'audio', mimeType: 'audio/ogg; codecs=opus', fileName: 'Voice message.ogg', fileSize: 22740, isVoiceNote: true, id: `mxc://local.beeper.com/${id}` });
  const NOTE_ON_EAR = { id: '7004', timestamp: NOTE_TS, type: 'VOICE', text: null, attachments: [att('ear')] };
  const NOTE_ON_MOUTH = { id: '2404', timestamp: NOTE_TS, type: 'VOICE', text: null, attachments: [att('mouth')] };

  it('THE MOUTH REMOVES a reaction on its OWN copy (makePeerMouth.react with remove)', async () => {
    const { mouthBridge, ear, peerMouth } = earAndMouth({ earMessages: [NOTE_ON_EAR], mouthMessages: [NOTE_ON_MOUTH] });
    const chat = { connection: 'secondary', home: 'primary', bridge: mouthBridge, chatId: SECONDARY_CHAT_ID };
    const r = await peerMouth.react(chat, { msgKey: crossAccountMsgKey(NOTE_ON_EAR), timestamp: Date.parse(NOTE_TS), emoji: '🎧', remove: true });
    expect(r).toEqual({ ok: true, chatId: SECONDARY_CHAT_ID });
    expect(mouthBridge.unreactions).toEqual([{ chatId: SECONDARY_CHAT_ID, msgId: '2404', emoji: '🎧' }]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(ear.unreactions).toEqual([]);
  });

  it('through the one placement: the mouth places the 🎧 on its own copy and takes it back off there; the ear does neither', async () => {
    const { ear, mouthBridge, peerMouth, logs } = earAndMouth({ earMessages: [NOTE_ON_EAR], mouthMessages: [NOTE_ON_MOUTH] });
    const out = makeOutbound({ bridge: ear, peerMouth, onLog: (m) => logs.push(m) })(null, CHAT_ID);
    const keyOf = out.keyOf(NOTE_ON_EAR.id, 'listening');
    expect(await out.react(NOTE_ON_EAR.id, '🎧', keyOf, 'listening', { temporary: true })).toBe(true);
    expect(await out.react(NOTE_ON_EAR.id, '🎧', keyOf, 'listening', { remove: true })).toBe(true);
    expect(mouthBridge.reactions).toEqual([{ chatId: SECONDARY_CHAT_ID, msgId: '2404', emoji: '🎧' }]);
    expect(mouthBridge.unreactions).toEqual([{ chatId: SECONDARY_CHAT_ID, msgId: '2404', emoji: '🎧' }]);
    expect(ear.reactions).toEqual([]);
    expect(ear.unreactions).toEqual([]);
    expect(logs.join('\n')).toMatch(/took the 🎧 off its own copy/);
  });

  // No mouth (one account, the operator's — 2026-10-18): the 🎧 is never placed; taking one off
  // (a stale mark from before) still goes to the connection's own bridge, by its own id.
  it('NO mouth: the 🎧 is not placed; a removal still reaches the own bridge, and no message list is read', async () => {
    const { ear, mouthBridge, peerMouth, earListed } = earAndMouth({ withMouth: false, earMessages: [NOTE_ON_EAR], mouthMessages: [NOTE_ON_MOUTH] });
    const out = makeOutbound({ bridge: ear, peerMouth })(null, CHAT_ID);
    const keyOf = out.keyOf(NOTE_ON_EAR.id, 'listening');
    expect(await out.react(NOTE_ON_EAR.id, '🎧', keyOf, 'listening', { temporary: true })).toBe(false);
    expect(await out.react(NOTE_ON_EAR.id, '🎧', keyOf, 'listening', { remove: true })).toBe(true);
    expect(ear.reactions).toEqual([]);
    expect(ear.unreactions).toEqual([{ chatId: CHAT_ID, msgId: '7004', emoji: '🎧' }]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(earListed).toEqual([]);
  });

  // THE LIVE FAULT, node do, 2026-09-17: `reaction 🎧 by An → #2838 [Maria (Mom) Muestra]`. The mouth was
  // wired but not a member of that 1:1 chat, so route() found no room and the mark fell back to the ear.
  it('a mouth that is NOT A MEMBER of the chat: no 🎧 from either account, and the log says why', async () => {
    const logs = [];
    const { ear, mouthBridge, peerMouth } = earAndMouth({ mouthIsMember: false, earMessages: [NOTE_ON_EAR], mouthMessages: [NOTE_ON_MOUTH] });
    const out = makeOutbound({ bridge: ear, peerMouth, onLog: (m) => logs.push(m) })(null, CHAT_ID);
    expect(await out.react(NOTE_ON_EAR.id, '🎧', out.keyOf(NOTE_ON_EAR.id, 'listening'), 'listening', { temporary: true })).toBe(false);
    expect(ear.reactions).toEqual([]);
    expect(mouthBridge.reactions).toEqual([]);
    expect(logs.join('\n')).toMatch(/the mouth has no room in this chat — no 🎧 from either account/);
  });

  // THE FLOOR: a mouth that cannot find its copy places nothing, and the ear places nothing either.
  it('the mouth cannot find its own copy: no 🎧 on either account, and the log says why', async () => {
    const other = { ...NOTE_ON_MOUTH, id: '2390', attachments: [{ ...att('mouth'), fileSize: 46699 }] };
    const { ear, mouthBridge, peerMouth, logs } = earAndMouth({ earMessages: [NOTE_ON_EAR], mouthMessages: [other] });
    const out = makeOutbound({ bridge: ear, peerMouth, onLog: (m) => logs.push(m) })(null, CHAT_ID);
    expect(await out.react(NOTE_ON_EAR.id, '🎧', out.keyOf(NOTE_ON_EAR.id, 'listening'), 'listening', { temporary: true })).toBe(false);
    expect(mouthBridge.reactions).toEqual([]);
    expect(ear.reactions).toEqual([]);
    expect(logs.join('\n')).toMatch(/could not place the 🎧 \(no-match/);
  });

  // A PEER-SPINE mouth: the link has a verb that adds a reaction and none that removes one. A mark
  // placed there could never come off, so it is not placed at all, and nothing is dialled.
  it('a PEER mouth: a temporary mark is not placed anywhere, and a removal is refused, both named', async () => {
    const { calls, mouth } = fakeMouth();
    const bridge = fakeBridge();
    const logs = [];
    const out = makeOutbound({ bridge, peerMouth: mouth, onLog: (m) => logs.push(m) })(null, CHAT_ID);
    const keyOf = () => ({ msgKey: 'k', timestamp: 1 });
    expect(await out.react('7004', '🎧', keyOf, 'listening', { temporary: true })).toBe(false);
    expect(calls.reacts).toEqual([]);
    expect(bridge.reactions).toEqual([]);
    expect(logs.join('\n')).toMatch(/no verb that takes a reaction back/);

    let dialled = 0;
    const real = makePeerMouth({ peer: PEER, bridge, reactor: async () => { dialled += 1; return { ok: true, chatId: 'x' }; } });
    expect(await real.react(AS_PRIMARY, { msgKey: 'k', timestamp: 1, emoji: '🎧', remove: true })).toMatchObject({ ok: false, reason: 'no-verb' });
    expect(dialled).toBe(0);
  });

  // REGRESSION LOCK: the steer 👍 and /react on a TEXT message ask the mouth exactly what they asked
  // before — no `remove` on the frame, and nothing is ever taken back off.
  it('/react and the steer ack on a text message are unchanged: added once, never removed', async () => {
    const { ear, mouthBridge, react } = earAndMouth();
    await react();
    expect(mouthBridge.reactions).toEqual([{ chatId: SECONDARY_CHAT_ID, msgId: STEERED_ON_SECONDARY.id, emoji: '👍' }]);
    expect(mouthBridge.unreactions).toEqual([]);
    expect(ear.reactions).toEqual([]);

    const { calls, mouth } = fakeMouth();
    const out = makeOutbound({ bridge: fakeBridge(), peerMouth: mouth })('e', CHAT_ID);
    await out.react(STEERED_ON_PRIMARY.id, '👍', () => ({ msgKey: STEERED_KEY, timestamp: STEERED_TS }), 'steer-ack');
    expect(calls.reacts).toEqual([{ chat: AS_PRIMARY, msgKey: STEERED_KEY, timestamp: STEERED_TS, emoji: '👍' }]);
  });
});

// ── 12. THE STORED MOUTH ROOM — no cold-derivation drop, and self-heal (operator 2026-10-12) ──────
// THE LIVE BUG (Fiona/super): a reply routed to a super room by its MAIN id is handed to the MOUTH;
// the mouth must translate that to ITS OWN room id. The mapping was re-derived LIVE every reply from
// the mouth's roster/chat-list, and a COLD derivation (after a restart, before any message had
// arrived in the super room) missed → the reply was dropped. The fix stores the second-account room
// id on the alias (`mouth_chat`): read it first (no guessing), and when it is absent, derive live
// AND persist what was derived so the next reply — and every one after a restart — is cold-proof.
//
// The rig is §8/§9's ear+mouth shape (one node, two connections) driving makePeerMouth.route()
// DIRECTLY, with the two store seams boot wires to conversations-state. Call counters prove which
// path ran. `found.chatId` is the mouth's OWN (short) id for the chat — SECONDARY_CHAT_ID.
describe('makePeerMouth.route — the persisted mouth room is preferred, and a cold alias self-heals', () => {
  const MOUTH_FULL = SECONDARY_CHAT_ID;   // what findChatByKey resolves on the mouth's own chat list (short form)
  function superRig({ info = { isAlias: true, mouthChat: null }, withStore = true } = {}) {
    const logs = [];
    const earCalls = { chatHasParticipant: 0, chatRaw: 0, selfIdentities: 0 };
    const mouthCalls = { selfIdentities: 0, listChatsRaw: 0 };
    const ear = {
      ...fakeBridge(),
      async selfIdentities() { earCalls.selfIdentities += 1; return [PRIMARY_NUM]; },
      async chatHasParticipant(_c, id) { earCalls.chatHasParticipant += 1; return id === SECONDARY_NUM; },
      async chatRaw() { earCalls.chatRaw += 1; return AS_PRIMARY; },
      async listChatsRaw() { return [AS_PRIMARY]; },
    };
    const mouthBridge = {
      ...fakeBridge(),
      async selfIdentities() { mouthCalls.selfIdentities += 1; return [SECONDARY_NUM]; },
      async listChatsRaw() { mouthCalls.listChatsRaw += 1; return [AS_SECONDARY]; },
    };
    const mouthRoomForCalls = [];
    const remembered = [];
    const peerMouth = makePeerMouth({
      peer: null, bridge: ear,
      localMouth: () => ({ name: 'secondary', home: 'primary', bridge: mouthBridge }),
      ...(withStore ? {
        mouthRoomFor: async (cid) => { mouthRoomForCalls.push(cid); return info; },
        rememberMouthRoom: async (cid, mid) => { remembered.push({ cid, mid }); },
      } : {}),
      onLog: (m) => logs.push(m),
    });
    return { peerMouth, earCalls, mouthCalls, mouthRoomForCalls, remembered, logs };
  }

  it('FIX 2 — a stored mouth_chat is delivered to DIRECTLY; the roster/chat-list is never consulted', async () => {
    const { peerMouth, earCalls, mouthCalls, remembered, logs } = superRig({ info: { isAlias: true, mouthChat: MOUTH_FULL } });
    const r = await peerMouth.route(CHAT_ID, 'e');
    expect(r).toMatchObject({ connection: 'secondary', home: 'primary', chatId: MOUTH_FULL });
    // The whole live derivation is skipped — THE point of storing it (the cold path that dropped).
    expect(earCalls).toEqual({ chatHasParticipant: 0, chatRaw: 0, selfIdentities: 0 });
    expect(mouthCalls).toEqual({ selfIdentities: 0, listChatsRaw: 0 });
    expect(remembered).toEqual([]);                            // already stored → nothing re-written
    expect(logs.join('\n')).toMatch(/in its STORED room/);
  });

  it('FIX 1b — a COLD alias (no mouth_chat) derives live AND persists the derived id to the alias', async () => {
    const { peerMouth, earCalls, mouthCalls, remembered } = superRig({ info: { isAlias: true, mouthChat: null } });
    const r = await peerMouth.route(CHAT_ID, 'e');
    expect(r).toMatchObject({ connection: 'secondary', chatId: MOUTH_FULL });   // derived the right room…
    expect(earCalls.chatHasParticipant).toBeGreaterThan(0);                     // …by actually deriving
    expect(mouthCalls.listChatsRaw).toBeGreaterThan(0);
    expect(remembered).toEqual([{ cid: CHAT_ID, mid: MOUTH_FULL }]);            // …and SELF-HEALED the alias
  });

  it('an ORDINARY chat (not an alias) derives live but persists NOTHING — no write on the hot path', async () => {
    const { peerMouth, remembered, mouthCalls } = superRig({ info: { isAlias: false, mouthChat: null } });
    const r = await peerMouth.route(CHAT_ID, 'e');
    expect(r).toMatchObject({ chatId: MOUTH_FULL });
    expect(mouthCalls.listChatsRaw).toBeGreaterThan(0);        // derived
    expect(remembered).toEqual([]);                            // but a non-alias is never persisted
  });

  it('REGRESSION — with NO store wired, a reply still translates & delivers to the mouth\'s room, unchanged', async () => {
    const { peerMouth, mouthCalls, remembered } = superRig({ withStore: false });
    const r = await peerMouth.route(CHAT_ID, 'e');
    expect(r).toMatchObject({ connection: 'secondary', chatId: MOUTH_FULL });
    expect(mouthCalls.listChatsRaw).toBeGreaterThan(0);        // the working path (arrival IN the room) is untouched
    expect(remembered).toEqual([]);
  });
});

// REPRODUCE (kg 2026-12-04 22:50–22:56): the train routes each frame, and each route said the chat's room again — 226
// "[mouth] … the mouth says this reply, in its own room" lines in 7 minutes for one chat.
describe('makePeerMouth.route — a chat\'s room is said once, and again when its answer changes', () => {
  const AN = '+15550000001', RODZ = '+15550000002', M1 = '+15551110001', M2 = '+15551110002';
  const raw = { id: '!g:beeper.local', type: 'group', participants: { items: [{ id: 'self', isSelf: true }, { id: 'rodz', phoneNumber: RODZ }, { id: 'm1', phoneNumber: M1 }, { id: 'm2', phoneNumber: M2 }] } };
  const mouthSide = { id: '!m:beeper.local', type: 'group', participants: { items: [{ id: 'self', isSelf: true }, { id: 'an', phoneNumber: AN }, { id: 'm1', phoneNumber: M1 }, { id: 'm2', phoneNumber: M2 }] } };
  it('ten routes of one chat: one line; the mouth leaving: one line; back: one line', async () => {
    let member = true;
    const logs = [];
    const ear = { async selfIdentities() { return [AN]; }, async chatHasParticipant(_c, id) { return member && id === RODZ; }, async chatRaw() { return raw; } };
    const mouthBridge = { async selfIdentities() { return [RODZ]; }, async listChatsRaw() { return [mouthSide]; } };
    const mouth = makePeerMouth({ peer: null, bridge: ear, localMouth: () => ({ name: 'secondary', home: 'primary', bridge: mouthBridge }), onLog: (m) => logs.push(m) });
    for (let i = 0; i < 10; i++) expect(await mouth.route('!g:beeper.local')).toMatchObject({ chatId: 'm' });
    member = false;
    for (let i = 0; i < 3; i++) expect(await mouth.route('!g:beeper.local')).toBeNull();
    member = true;
    for (let i = 0; i < 3; i++) await mouth.route('!g:beeper.local');
    expect(logs.map((l) => l.replace(/ — .*/, ''))).toEqual(["g on 'primary' is m on 'secondary'", "'secondary' is not a member of g", "g on 'primary' is m on 'secondary'"]);
  });
});
