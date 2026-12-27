// The real Bridge adapter, unit-tested with a FAKE startBeeperBridge — no Beeper,
// no network (plans/2606291226-SPINE-REWRITE-PLAN.md Phase 2). Locks the shape translation: real
// onIncoming → port onMessage, and the flipped send/startStream arg order. The
// LIVE echo (the Phase 2 verify gate) is tests-manual/phase2-echo.mjs.
import { describe, it, expect } from 'vitest';
import { createBeeperBridgePort } from '../src/bridges/beeper-port.mjs';
import { hasNodeSignature, encodeNodeSignature } from '../src/node-signature.mjs';
import { encodeMesh, parseMesh } from '../src/mesh/relay.mjs';

// A fake real-bridge that captures the host callbacks it was constructed with,
// so a test can drive inbound by invoking the captured onIncoming.
function fakeStart() {
  const spy = { captured: null, sent: [], streams: [], statusPosts: [], statusEdits: [], statusDeletes: [], media: [], stopped: false, alive: true };
  const start = async (opts) => {
    spy.captured = opts;   // { onIncoming, onMessageEdit, onMedia, ...passthrough }
    return {
      async send(text, o) { spy.sent.push({ text, opts: o }); return { ok: true }; },
      startStreamMessage(init, o) {
        const h = { delivered: false, lastError: null, deleted: false, updates: [], finals: [], init, opts: o };
        h.update = (t) => h.updates.push(t);
        h.finish = (t) => { h.finals.push(t); h.delivered = true; };
        h.delete = () => { h.deleted = true; };
        spy.streams.push(h);
        return h;
      },
      async sendAndGetId(text, o) { const id = `id-${spy.statusPosts.length + 1}`; spy.statusPosts.push({ text, chatId: o?.chatId }); return id; },
      editMessage(chatId, msgId, text) { spy.statusEdits.push({ chatId, msgId, text }); },
      deleteMessage(chatId, msgId) { spy.statusDeletes.push({ chatId, msgId }); },
      sendMedia(chatId, filePath, o) { spy.media.push({ chatId, filePath, caption: o?.caption ?? null, ...(o?.document ? { document: true } : {}), ...(o?.own === false ? { own: false } : {}) }); return true; },
      isAlive: () => spy.alive,
      stop: () => { spy.stopped = true; },
    };
  };
  return { start, spy };
}

describe('beeper-port adapter', () => {
  it('forwards passthrough opts but OWNS the three host callbacks', async () => {
    const { start, spy } = fakeStart();
    await createBeeperBridgePort({ beeperToken: 'tok', networks: ['whatsapp'] }, { start });
    expect(spy.captured.beeperToken).toBe('tok');
    expect(spy.captured.networks).toEqual(['whatsapp']);
    expect(typeof spy.captured.onIncoming).toBe('function');
    expect(typeof spy.captured.onMessageEdit).toBe('function');
    expect(typeof spy.captured.onMedia).toBe('function');
  });

  it('forwards hearFriend to the real bridge (a Telegram limb\'s method the facade must carry), false where it has none', async () => {
    const { start } = fakeStart();
    const bare = await createBeeperBridgePort({}, { start });
    expect(bare.hearFriend({ botId: '1' })).toBe(false);
    const heard = [];
    const port = await createBeeperBridgePort({}, { start: async () => ({ hearFriend: (p) => { heard.push(p); return true; } }) });
    expect(port.hearFriend({ botId: '1' })).toBe(true);
    expect(heard).toEqual([{ botId: '1' }]);
  });
  it('real onIncoming(body, from) → port onMessage({ body, from })', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    const got = [];
    port.onMessage((m) => got.push(m));

    await spy.captured.onIncoming('hola', { chatId: '!room', senderName: 'An' });
    expect(got).toEqual([{ body: 'hola', from: { chatId: '!room', senderName: 'An' } }]);
  });

  it('an inbound that arrives before onMessage is registered waits for it, in order, and settles with its result', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    const first = spy.captured.onIncoming('early', { chatId: '!room' });
    const second = spy.captured.onIncoming('next', { chatId: '!room' });
    const got = [];
    port.onMessage((m) => { got.push(m.body); return `took ${m.body}`; });
    expect(got).toEqual(['early', 'next']);
    await expect(Promise.all([first, second])).resolves.toEqual(['took early', 'took next']);
  });

  it('port send(chat, text) → real send(text, { chatId: chat }) — arg order flips', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    await port.send('!room', 'echo back');
    expect(spy.sent).toEqual([{ text: 'echo back', opts: { chatId: '!room', replyToMessageID: null } }]);
  });

  it('startStream wraps the real handle: update/finish proxy, delivered/lastError pass through', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    const s = port.startStream('!room', '⌛');
    expect(s.delivered).toBe(false);
    s.update('partial');
    s.finish('done');
    const h = spy.streams[0];
    expect(h.init).toBe('⌛');                        // placeholder is exactly the stamped init — no nonce suffix
    expect(h.opts).toMatchObject({ chatId: '!room' });
    expect(h.updates).toEqual(['partial']);          // markers are the sender's job — port only stamps
    expect(h.finals).toEqual(['done']);
    expect(s.delivered).toBe(true);          // reflects the live handle
  });

  it('B reply stream: enforces the "🐶 egpt" persona header line on every frame + strips a model self-label, replies-to', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    const s = port.startStream('!room', '⏳', { persona: 'e', bodyEmoji: '🐶', label: 'egpt', replyTo: 'm7' });
    s.update('Aquí estoy ⏳');                                     // sender supplies the ⏳ marker
    s.update('egpt: Aquí estoy bien ⏳');                          // model wrote "egpt:" → bridge strips it
    s.finish('Aquí estoy bien');                                  // sender supplies the completed reply — NO inline end-marker
    const h = spy.streams[0];
    expect(h.init).toBe('🐶 egpt: ⏳');                            // persona header line + placeholder, no nonce suffix
    expect(h.opts).toMatchObject({ chatId: '!room', persona: 'e', replyToMessageID: 'm7' });
    expect(h.updates).toEqual(['🐶 egpt: Aquí estoy ⏳', '🐶 egpt: Aquí estoy bien ⏳']);   // header on every frame; "egpt:" stripped
    expect(h.finals).toEqual(['🐶 egpt: Aquí estoy bien']);
  });

  it('exposes NO delete — not as a limb, not on a status, not on a stream: nothing is ever deleted', async () => {
    // operator 2026-08-24: no delete limb. 2026-10-27 (operator): "nadie borra nunca nada, ningún bot,
    // ni el spine" — a limb-only turn's ⏳ placeholder is EDITED (src/spine/sender.mjs), never deleted.
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    expect(port.deleteOwn).toBeUndefined();
    expect(port.deleteStatus).toBeUndefined();
    const s2 = port.startStream('!room', '⏳', { persona: 'e', bodyEmoji: '🐶', label: 'egpt' });
    expect(s2.delete).toBeUndefined();
    expect(spy.streams[0].deleted).toBe(false);
  });

  // The 🎧 listening mark comes back off (2026-09-16): react and its removal both reach the real bridge.
  it('react → real sendReaction; unreact → real removeReaction, same arguments', async () => {
    const calls = [];
    const port = await createBeeperBridgePort({}, { start: async () => ({
      sendReaction: async (...a) => { calls.push(['add', ...a]); return true; },
      removeReaction: async (...a) => { calls.push(['remove', ...a]); return true; },
    }) });
    expect(await port.react('!room', '7004', '🎧')).toBe(true);
    expect(await port.unreact('!room', '7004', '🎧')).toBe(true);
    expect(calls).toEqual([['add', '!room', '7004', '🎧'], ['remove', '!room', '7004', '🎧']]);
  });

  it('react / unreact with own: false (an app door\'s) tell the real bridge so; without it the arguments are unchanged', async () => {
    const calls = [];
    const port = await createBeeperBridgePort({}, { start: async () => ({
      sendReaction: async (...a) => { calls.push(['add', ...a]); return true; },
      removeReaction: async (...a) => { calls.push(['remove', ...a]); return true; },
    }) });
    await port.react('!room', '7004', '👍', { own: false });
    await port.unreact('!room', '7004', '👍', { own: false });
    expect(calls).toEqual([['add', '!room', '7004', '👍', { own: false }], ['remove', '!room', '7004', '👍', { own: false }]]);
  });

  it('A status: postStatus posts + returns id; editStatus edits; it is never deleted', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    const id = await port.postStatus('!room', '📨 Sending to E...');
    await port.editStatus('!room', id, '📨 Sending to E... ✅');
    expect(spy.statusPosts).toContainEqual({ text: '📨 Sending to E...', chatId: '!room' });
    expect(spy.statusEdits).toContainEqual({ chatId: '!room', msgId: id, text: '📨 Sending to E... ✅' });
    expect(spy.statusDeletes).toEqual([]);
  });

  it('ENFORCES body_emoji on a one-shot send too', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    await port.send('!room', 'hola', { bodyEmoji: '🐶' });
    expect(spy.sent).toEqual([{ text: '🐶 hola', opts: { chatId: '!room', replyToMessageID: null } }]);
  });

  it('threads replyTo → replyToMessageID on both stream + send (mention reply quotes the message)', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    port.startStream('!room', '🤔', { replyTo: 'm7' });
    await port.send('!room', 'hi', { replyTo: 'm7' });
    expect(spy.streams[0].opts.replyToMessageID).toBe('m7');
    expect(spy.sent[0].opts.replyToMessageID).toBe('m7');
  });

  it('onEdit verdict flows back to the bridge; default is false when unwired', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    expect(await spy.captured.onMessageEdit('!room', 'm1', 'new', 'old')).toBe(false);
    port.onEdit(() => true);
    expect(await spy.captured.onMessageEdit('!room', 'm1', 'new', 'old')).toBe(true);
  });

  // (The port-level flood guard was removed with the guard unification —
  // plans/260722-COMMAND-SURFACE-ROADMAP.md phase 3. The single turn-counter guard at the
  // spine chokepoint is the whole loop-breaker now; its coverage lives in
  // tests/stop-guard.test.mjs + tests/guard-provenance.test.mjs.)

  it('isAlive + stop proxy to the real bridge', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    expect(port.isAlive()).toBe(true);
    port.stop();
    expect(spy.stopped).toBe(true);
  });
});

// Layered signatures (operator 2026-07-12) — the persona reply wraps [bridge, agent] concentrically
// around the stamped core (🐶 egpt\n<reply>). bridge_signature_open/close are per-NODE (port construction);
// agent_signature_open/close are per-AGENT, resolved by the sender and delivered in the send/stream opts
// (agentSigOpen/agentSigClose). Order top→bottom: bridge_open, agent_open, CORE, agent_close, bridge_close.
// The core carries NO inline end-marker (the historical ∎ / signature was removed 2026-07-12); the agent
// close is now the sole agent-side end line. Applied ONLY on a full persona header (bodyEmoji + label) —
// NEVER on mode:auto plain posts. The 👂 echo layers live one layer down (beeper.mjs); this layer forwards
// bridge_* + transcription_* onward.
describe('beeper-port adapter — layered signatures (bridge + agent wrap)', () => {
  it('a streamed persona reply renders CONCENTRIC (bridge_open, agent_open, CORE, agent_close, bridge_close) on EVERY frame', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' }, { start });
    const s = port.startStream('!room', '⏳', { persona: 'e', bodyEmoji: '🐶', label: 'egpt', replyTo: 'm7', agentSigOpen: '— e —', agentSigClose: '~ e' });
    s.update('Hola ⏳');
    s.finish('Hola mundo');                                      // sender supplies the completed reply — NO inline end-marker
    const h = spy.streams[0];
    // WAS: "placeholder/updates stay un-wrapped … sigs appear once, at the end". C13 (operator
    // 2026-07-26) reversed that — a live frame is a message on a surface, so it signs. Id
    // resolution is unaffected: beeper.mjs matches on the exact bytes it posted.
    expect(h.init).toBe('🌉kg — e — 🐶 egpt: ⏳ ~ e 💸');    // placeholder: FULL wrap
    expect(h.updates).toEqual(['🌉kg — e — 🐶 egpt: Hola ⏳ ~ e 💸']);   // intermediate frame: FULL wrap
    // FINAL: outer bridge_open, inner agent_open, the stamped core, inner agent_close, outer bridge_close
    expect(h.finals).toEqual(['🌉kg — e — 🐶 egpt: Hola mundo ~ e 💸']);
    expect(h.finals[0].startsWith('🌉kg')).toBe(true);
    expect(h.finals[0].endsWith(' 💸')).toBe(true);
  });

  // THE STREAMING MARKER (operator 2026-08-31, on the mesh living mirror in "perrito
  // traducciones"): "'done' is printed off the signature, which is kind of strange" / "Done should
  // replace the thinking hour-clock for when it is streaming a reply. instead of 'done' please use
  // an emoji." Two faults in ONE line (beeper.mjs's final edit, which posted the frame plus a
  // trailing "✅ Done" line): the word was appended to an ALREADY-WRAPPED frame, so it dangled
  // BELOW bridge_signature_close as detached debris, and it existed ONLY at the end — a showThink
  // stream ran with no in-progress mark at all. The marker therefore belongs HERE, stamped on the
  // raw CORE before the wrap, exactly where sender.mjs stamps LIVE_FRAME_MARK on a live frame of
  // the local reply train: ONE marker, two states, INSIDE the frame. ⏳ while it streams, ✅ once
  // it settles — and the done state REPLACES the live one for free, because every frame is
  // rebuilt from the core, never from the previous frame (the same idempotence the wrap relies on).
  it('showThink: ⏳ rides INSIDE the frame while streaming, and ✅ REPLACES it on the final frame', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' }, { start });
    // The mesh origin mirror — the ONE showThink caller (mesh.mjs openOriginStream): an
    // already-posted placeholder edited in place, with no persona to stamp (the RESPONDER
    // stamped the nugget before it travelled).
    const s = port.startStream('!room', '', { existingMsgId: 'post-1', showThink: true });
    s.update('🤝 Jaja');
    s.finish('🤝 Jaja, aquí');
    const h = spy.streams[0];
    expect(h.updates).toEqual(['🌉kg 🤝 Jaja ⏳ 💸']);            // live: the hour-clock, inside the wrap
    expect(h.finals).toEqual(['🌉kg 🤝 Jaja, aquí ✅ 💸']);       // settled: ✅ in the SAME position
    expect(h.finals[0].endsWith(' 💸')).toBe(true);              // …never past the node signature
  });

  // THE OFF PATH IS BYTE-IDENTICAL. showThink is false for every ordinary reply and for the mesh's
  // own plumbing frames (mesh.mjs: the relay's placeholder/done-marker are deliberately not the
  // AI-thinking ones), so nothing this layer adds may reach them. The ⏳ below is the SENDER's own
  // live-frame marker riding in the text — proof the two never compose into two markers.
  it('showThink OFF adds no marker to any frame (every ordinary reply)', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' }, { start });
    const s = port.startStream('!room', '⏳', { bodyEmoji: '🐶', label: 'egpt' });
    s.update('Hola ⏳');
    s.finish('Hola mundo');
    const h = spy.streams[0];
    expect(h.updates).toEqual(['🌉kg 🐶 egpt: Hola ⏳ 💸']);
    expect(h.finals).toEqual(['🌉kg 🐶 egpt: Hola mundo 💸']);
  });

  it('each slot works alone — only agent_open+agent_close set (bridge empty) wraps just the inner layer', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });   // no bridge_* → outer layer invisible
    const s = port.startStream('!room', '⏳', { bodyEmoji: '🐶', label: 'egpt', agentSigOpen: 'A_open', agentSigClose: 'A_close' });
    s.finish('Hola');
    expect(spy.streams[0].finals).toEqual(['A_open 🐶 egpt: Hola A_close']);   // agent layer only, concentric around the core
  });

  it('only bridge_open+bridge_close set (agent empty) wraps just the outer layer', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: 'B_open', bridgeSignatureClose: 'B_close' }, { start });
    const s = port.startStream('!room', '⏳', { bodyEmoji: '🐶', label: 'egpt' });   // no agentSig* → inner layer invisible
    s.finish('Hola');
    expect(spy.streams[0].finals).toEqual(['B_open 🐶 egpt: Hola B_close']);
  });

  it('the §7 fallback send of a persona reply carries the same concentric wrap', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    await port.send('!room', 'reply', { bodyEmoji: '🐶', label: 'egpt', replyTo: 'm1', agentSigOpen: 'A_open', agentSigClose: 'A_close' });
    expect(spy.sent[0].text).toBe('🌉 A_open 🐶 egpt: reply A_close 💸');
  });

  // WAS "mode:auto plain posts get NO layers". Operator 2026-07-25: "all messages coming out from a
  // spine to any surface are signed. period." — the bridge layer says WHICH SPINE posted, which is
  // true of a plain post too, so it no longer waits for a persona stamp. ⚠️ mode:auto is E writing
  // AS the operator (src/spine/sender.mjs `auto`): it now carries the node signature like every
  // other send — flagged to the operator as the one case that may want to stay bare.
  it('a plain/auto post is SIGNED too — unstamped (nothing to stamp) but carrying the node bridge layer', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    await port.send('!room', 'Hey, all good', {});   // auto branch: no bodyEmoji/label passed
    expect(spy.sent[0].text).toBe('🌉 Hey, all good 💸');
  });

  // C12 (HANDOFF 2026-07-26). postStatus was the ONE outbound in this port that never met the
  // wrap. Its two callers are the mesh ORIGIN placeholder and — the reason this matters — the
  // advice-channel post (src/spine/advice.mjs `ask`), a real, terminal message to a real chat:
  // E's "❓ eGPT needs advice" landed with no node signature on a two-node account, so the
  // operator could not tell WHICH spine was asking. "All messages coming out from a spine to any
  // surface are signed. period." — same wrap, no second stamping site.
  it('REPRODUCE-FIRST: postStatus is SIGNED — the advice post carries the node bridge layer', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    const text = '❓ eGPT needs advice — «Bea» (whatsapp):\nconfirm the Friday move?';
    const id = await port.postStatus('!advice', text);
    expect(spy.statusPosts[0]).toEqual({ text: `🌉 ${text} 💸`, chatId: '!advice' });
    expect(id).toBe('id-1');                       // the CONFIRMED id advice.ask routes answers on
  });

  // A mesh envelope rides bridge.send too (mesh.mjs `send`/relayDispatch fallback) — but it is
  // spine→spine TRANSPORT, and a signature below the provenance tail would make parseMesh stop
  // recognising it. The port must post it verbatim.
  it('a mesh ENVELOPE is posted verbatim — transport is never signed', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    const env = encodeMesh({ by: 'An', body: '@don hola', from: 'HFM', from_node: 'kg', to: 'don.do' });
    await port.send('!room', env, {});
    expect(spy.sent[0].text).toBe(env);
    expect(parseMesh(spy.sent[0].text)).toMatchObject({ to: 'don.do' });
  });

  it('with ALL slots empty (default), a streamed persona reply is BYTE-IDENTICAL to today (regression lock)', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });   // no bridge_*, no agentSig*
    const s = port.startStream('!room', '⏳', { bodyEmoji: '🐶', label: 'egpt' });
    s.finish('Hola');
    expect(spy.streams[0].finals).toEqual(['🐶 egpt: Hola']);   // exactly today's output — bare core, no end-marker
  });

  // C13 (operator 2026-07-26): "how is that that dolly posted without signing? bridge must sign.
  // always. structurally." — and, on the placeholder specifically: "it should also sign
  // 'thinking... 💸|🌉'". LIVE EVIDENCE from a real transcript: a PEER node's frames arrived BARE
  // for the whole life of the stream —
  //     🤝 don
  //     ⏳ Thinking…                     ← the placeholder, no 💸
  //     🤝 don
  //     30 años ya — ⏳                  ← every intermediate edit, no 💸
  // and only the SETTLED frame ended "… 💸". The placeholder and every edit are REAL messages,
  // visible to (and ingested by) the co-account node for the entire duration of the turn, so
  // "a bridge always signs" was false for all of it. THREE unsigned sites lived in startStream:
  // the placeholder (`stamp(init)`) and every `update` (`stamp(t)`); only `finish` met the wrap.
  it('REPRODUCE-FIRST: placeholder → N updates → finish — EVERY frame carries the node signature, exactly once', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' }, { start });
    const s = port.startStream('!room', '⏳ Thinking…', { persona: 'don', bodyEmoji: '🤝', label: 'don', agentSigOpen: '— e —', agentSigClose: '~ e' });
    s.update('30 años ⏳');
    s.update('30 años ya — ⏳');
    s.finish('30 años ya — y aquí seguimos');
    const h = spy.streams[0];

    // the placeholder is a real posted message → signed
    expect(h.init).toBe('🌉kg — e — 🤝 don: ⏳ Thinking… ~ e 💸');
    // every intermediate edit → signed
    expect(h.updates).toEqual([
      '🌉kg — e — 🤝 don: 30 años ⏳ ~ e 💸',
      '🌉kg — e — 🤝 don: 30 años ya — ⏳ ~ e 💸',
    ]);
    // the settled reply is BYTE-IDENTICAL to what finish produced before this change
    expect(h.finals).toEqual(['🌉kg — e — 🤝 don: 30 años ya — y aquí seguimos ~ e 💸']);
    // NO ACCUMULATION: a frame EDITS a message that already carries the signature — each frame is
    // built from the raw core, so every one of them carries exactly one open and one close.
    const count = (s2, needle) => s2.split(needle).length - 1;
    for (const frame of [h.init, ...h.updates, ...h.finals]) {
      expect(count(frame, '🌉kg')).toBe(1);
      expect(count(frame, '💸')).toBe(1);
      expect(count(frame, '🤝 don')).toBe(1);
    }
  });

  // The mesh's RESPONDER streams ENVELOPES (mesh.mjs relayDispatch: init + every update are
  // encodeMesh output). parseMesh trusts the TRAILING run of provenance lines, so a close line
  // appended below the tail makes the envelope unrecognisable and the mesh goes deaf. Signing
  // every frame must NOT reach transport.
  it('a streamed mesh ENVELOPE stays unsigned on EVERY frame — placeholder, update and final', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    const env = (body, done) => encodeMesh({ by: 'don.do', body, re: 'HFM.kg', post_id: 'p1', done });
    const s = port.startStream('!relay', env('🤔', false), {});
    s.update(env('🤝 don\nYep', false));
    s.finish(env('🤝 don\nYep, still here', true));
    const h = spy.streams[0];
    for (const frame of [h.init, ...h.updates, ...h.finals]) {
      expect(frame.includes('💸')).toBe(false);
      expect(parseMesh(frame)).toMatchObject({ by: 'don.do' });
    }
  });

  // The remaining outbound text surfaces of this port. sendMedia's caption is E speaking (a real
  // committed message with a persona stamp on it); editOwn REPLACES the text of a message that was
  // signed when it was sent; editStatus replaces the text of a postStatus line that IS signed. All
  // three stamped but never wrapped → an unsigned frame out of a spine.
  it('sendMedia caption, editOwn and editStatus are signed too', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    await port.sendMedia('!room', '/tmp/a.png', { caption: 'mira esto', bodyEmoji: '🐶', label: 'egpt' });
    await port.editOwn('!room', 'm1', 'corregido', { bodyEmoji: '🐶', label: 'egpt' });
    await port.editStatus('!room', 'm2', '📨 … ✅');
    expect(spy.media[0].caption).toBe('🌉 🐶 egpt: mira esto 💸');
    expect(spy.statusEdits).toEqual([
      { chatId: '!room', msgId: 'm1', text: '🌉 🐶 egpt: corregido 💸' },
      { chatId: '!room', msgId: 'm2', text: '🌉 📨 … ✅ 💸' },
    ]);
  });

  it('sendMedia forwards document', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    await port.sendMedia('!room', '/tmp/a.jpg', { document: true });
    expect(spy.media[0].document).toBe(true);
  });

  // THE MOUTH'S POST (operator 2026-09-05) — the ONE outbound on this port that must NOT wrap.
  // The line arrived from the PEER SPINE already wrapped and signed by the brain that wrote it
  // (src/shell/mouth.mjs: "the mouth posts exactly these bytes and adds nothing"), so rendering it
  // through wrapPersona would staple THIS node's bridge signature onto a line the other node
  // already signed and one reply would carry two nodes' marks. Asserted against a port that DOES
  // have layers configured, beside a send() through the same port, so the difference is the point.
  it('postVerbatim posts the bytes UNWRAPPED — while send() through the same port still wraps', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    await port.postVerbatim('!room', '🌉 🐶 egpt: said by the other spine 💸');
    await port.send('!room', 'said by this one', { bodyEmoji: '🐶', label: 'egpt' });
    expect(spy.sent).toEqual([
      { text: '🌉 🐶 egpt: said by the other spine 💸', opts: { chatId: '!room' } },
      { text: '🌉 🐶 egpt: said by this one 💸', opts: { chatId: '!room', replyToMessageID: null } },
    ]);
  });

  // THE MOUTH'S STREAM (operator 2026-09-05, the reply train across the link) — postVerbatim's
  // edit-in-place twin, unwrapped for exactly the same reason, and unmarked besides: the ⏳ on a
  // peer-routed reply is stamped by the BRAIN's sender before the text reaches the wire, so a
  // second one added here would double it. Every frame — placeholder, edits, settled answer — is
  // the other node's bytes and nothing else.
  it('startStreamVerbatim streams the bytes UNWRAPPED and UNMARKED — while startStream through the same port wraps every frame', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start });
    const peer = port.startStreamVerbatim('!room', '⏳ Thinking…');
    peer.update('🐶 egpt: half an ans ⏳');
    await peer.finish('🌉 🐶 egpt: the whole answer 💸');
    const mine = port.startStream('!room', '⏳ Thinking…', { bodyEmoji: '🐶', label: 'egpt' });
    await mine.finish('the whole answer');

    expect(spy.streams[0].init).toBe('⏳ Thinking…');            // no layers, no persona stamp
    expect(spy.streams[0].opts).toEqual({ chatId: '!room' });    // and no replyTo/persona of ours
    expect(spy.streams[0].updates).toEqual(['🐶 egpt: half an ans ⏳']);
    expect(spy.streams[0].finals).toEqual(['🌉 🐶 egpt: the whole answer 💸']);
    expect(peer.delivered).toBe(true);
    // …beside this node's OWN stream through the same port, which wraps every frame as it always has.
    expect(spy.streams[1].init).toBe('🌉 🐶 egpt: ⏳ Thinking… 💸');
    expect(spy.streams[1].finals).toEqual(['🌉 🐶 egpt: the whole answer 💸']);
  });

  it('startStreamVerbatim answers null on a transport that cannot stream — the mouth then refuses with no-stream', async () => {
    const start = async () => ({ async send() { return { ok: true }; }, isAlive: () => true, stop() {} });
    const port = await createBeeperBridgePort({}, { start });
    expect(port.startStreamVerbatim('!room', '⏳ Thinking…')).toBeNull();
  });

  // THE RAW ROSTERS (operator 2026-09-05) — the two READS the mouth needs and the normalized
  // surface cannot give it: crossAccountChatKey reads `participants.items[]`, which listChats
  // normalizes away and chatInfo's cache has already reduced to keys. A bridge that has neither (a
  // test fake, an older transport) answers empty/null rather than throwing, which the mouth reads
  // as "cannot key this chat" and falls back from.
  it('forwards listChatsRaw / chatRaw — and answers empty/null on a transport that has neither', async () => {
    const { start, spy } = fakeStart();
    const raw = [{ id: '!room:beeper.local', participants: { items: [{ id: 'p1', phoneNumber: '+15551110001' }] } }];
    const port = await createBeeperBridgePort({}, { start });
    expect(await port.listChatsRaw()).toEqual([]);       // the fake transport has no raw readers
    expect(await port.chatRaw('!room')).toBeNull();

    const withRaw = await createBeeperBridgePort({}, {
      start: async (o) => ({ ...(await start(o)), listChatsRaw: async (opts) => { spy.rawOpts = opts; return raw; }, chatRaw: async (c) => ({ id: c }) }),
    });
    expect(await withRaw.listChatsRaw({ full: true })).toBe(raw);
    expect(spy.rawOpts).toEqual({ full: true });         // `full` reaches the transport — the walk is the caller's choice
    expect(await withRaw.chatRaw('!room')).toEqual({ id: '!room' });
  });

  // /fork + /end OPS (operator 2026-10-01) — REPRODUCE-FIRST for the live bug. The fork handler is
  // wired off the ear's PORT; editMessage/createGroup/archiveChat/getChatName live on the RAW bridge
  // and were NOT forwarded here, so `earBridge.editMessage` threw "is not a function" on the live
  // node. They must forward (raw, no persona wrap), and answer false/null on a transport without them.
  it('forwards editMessage / createGroup / archiveChat / getChatName / resolveUserIdByPhone to the raw bridge (raw, no persona)', async () => {
    const calls = [];
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' }, { start: async () => ({
      editMessage: async (...a) => { calls.push(['edit', ...a]); return true; },
      createGroup: async (...a) => { calls.push(['create', ...a]); return { success: true, chatID: '!new:beeper.com' }; },
      archiveChat: async (...a) => { calls.push(['archive', ...a]); return true; },
      setChatInfo: async (...a) => { calls.push(['info', ...a]); return { ok: true }; },
      getChatName: (id) => (id === '!room' ? 'Proyecto X' : null),
      resolveUserIdByPhone: async (digits, opts) => { calls.push(['resolve', digits, opts]); return '@whatsapp_lid-99:beeper.local'; },
      isAlive: () => true, stop() {},
    }) });
    expect(typeof port.editMessage).toBe('function');     // the method the live node was missing
    expect(await port.editMessage('!room', 'm1', '🤖↔️🤔 ...')).toBe(true);
    const opts = { accountID: 'wa', participantIDs: ['@whatsapp_lid-99:beeper.local'], type: 'group', title: 'T' };
    const created = await port.createGroup('!room', opts);   // made from !room
    expect(created).toEqual({ success: true, chatID: '!new:beeper.com' });
    expect(calls).toContainEqual(['create', opts, { chatId: '!room' }]);
    expect(await port.archiveChat('!room')).toBe(true);
    // /group (2026-10-26): a chat's title is not speech — RAW, no persona wrap
    expect(await port.setChatInfo('!room', { title: 'T' })).toEqual({ ok: true });
    expect(calls).toContainEqual(['info', '!room', { title: 'T' }]);
    expect(port.getChatName('!room')).toBe('Proyecto X');
    // the create's participant is resolved from a phone → the person's Beeper user id
    expect(await port.resolveUserIdByPhone('15550100002', { accountID: 'wa' })).toBe('@whatsapp_lid-99:beeper.local');
    // RAW: the /fork marker edit is NOT persona-wrapped (no bridge signature stapled on)
    expect(calls[0]).toEqual(['edit', '!room', 'm1', '🤖↔️🤔 ...']);
    expect(calls).toContainEqual(['resolve', '15550100002', { accountID: 'wa' }]);
  });

  it('editMessage / createGroup / archiveChat / getChatName / resolveUserIdByPhone answer false/null on a transport without them', async () => {
    const port = await createBeeperBridgePort({}, { start: async () => ({ async send() { return { ok: true }; }, isAlive: () => true, stop() {} }) });
    expect(await port.editMessage('!room', 'm1', 'x')).toBe(false);
    expect(await port.createGroup('!room', {})).toBe(null);
    expect(await port.archiveChat('!room')).toBe(false);
    expect(await port.setChatInfo('!room', { title: 'T' })).toBe(null);
    expect(port.getChatName('!room')).toBe(null);
    expect(await port.resolveUserIdByPhone('1347', {})).toBe(null);
  });

  // skipSignature (operator 2026-10-04, the /send relay) — the ONE outbound that posts back AS THE
  // OPERATOR and carries NO node signature. It threads straight through wrapPersona's skipSignature,
  // so the UNSIGNED bytes still reach real.send (and therefore beeper.mjs's id-tracking / echo-dedup)
  // exactly like any other send — only without the visible 🏰 close or the invisible node tag.
  it('REPRODUCE-FIRST: send({ skipSignature:true }) posts UNSIGNED bytes to real.send (no 🏰, no node tag) — while a normal send signs', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '🏰', nodeName: 'kg' }, { start });
    await port.send('!room', 'la respuesta elegida', { skipSignature: true });
    await port.send('!room', 'la respuesta elegida', {});   // SAME text, normal send → signed
    expect(spy.sent[0].text).toBe('la respuesta elegida');  // unsigned: raw bytes reached real.send
    expect(hasNodeSignature(spy.sent[0].text)).toBe(false); // …and no invisible node-tag chars
    expect(spy.sent[1].text).toMatch(/🏰/);                 // the normal send still carries the visible close
    expect(hasNodeSignature(spy.sent[1].text)).toBe(true);  // …and the invisible node tag
  });

  // own: false (operator 2026-12-04, an app door's line) reaches real.send / real.sendMedia, where beeper.mjs leaves its id
  // unkept; every other send carries no `own` at all.
  it('send and sendMedia forward own: false to the real bridge; a send without it carries none', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({}, { start });
    await port.send('!room', 'hola', { skipSignature: true, own: false });
    await port.send('!room', 'hola', { skipSignature: true });
    await port.sendMedia('!room', '/tmp/a.png', { caption: 'mira', skipSignature: true, own: false });
    expect(spy.sent.map((s) => s.opts.own)).toEqual([false, undefined]);
    expect(spy.sent[1].opts).not.toHaveProperty('own');
    expect(spy.media).toEqual([{ chatId: '!room', filePath: '/tmp/a.png', caption: 'mira', own: false }]);
  });

  it('forwards bridge_* + transcription_* through to startBeeperBridge (the 👂 echo layers are applied there)', async () => {
    const { start, spy } = fakeStart();
    await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', transcriptionOpen: 'T_open', transcriptionClose: 'T_close' }, { start });
    expect(spy.captured.bridgeSignatureOpen).toBe('🌉');
    expect(spy.captured.bridgeSignatureClose).toBe('💸');
    expect(spy.captured.transcriptionOpen).toBe('T_open');    // reaches beeper.mjs for the 👂 echo wrap
    expect(spy.captured.transcriptionClose).toBe('T_close');
  });

  // Telegram's limb declares visibleOnly (2026-10-24); a Beeper transport does not, so kg/do keep
  // the invisible structural frame on every outbound, byte for byte.
  it('REGRESSION LOCK: a transport without visibleOnly (Beeper) keeps the invisible frame on every outbound', async () => {
    const { start, spy } = fakeStart();
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', nodeName: 'kg' }, { start });
    const e = { persona: 'egpt', bodyEmoji: '🐶', label: 'E' };
    const frame = encodeNodeSignature('kg', 'egpt');
    await port.send('!room', 'hola', e);
    const s = port.startStream('!room', '⏳ Thinking…', e);
    s.update('ho');
    s.finish('hola');
    await port.postStatus('!room', 'st');
    expect(spy.sent[0].text).toBe(`🌉 🐶 E: hola 💸${frame}`);
    expect(spy.streams[0].init).toBe(`🌉 🐶 E: ⏳ Thinking… 💸${frame}`);
    expect(spy.streams[0].updates).toEqual([`🌉 🐶 E: ho 💸${frame}`]);
    expect(spy.streams[0].finals).toEqual([`🌉 🐶 E: hola 💸${frame}`]);
    expect(spy.statusPosts[0].text).toBe(`🌉 st 💸${encodeNodeSignature('kg')}`);
    expect(port.renderFrame(e, 'x')).toBe(`🌉 🐶 E: x 💸${frame}`);
  });

  // The app limb declares bare (2026-12-01): it shows the speaking being itself, so every outbound is the core alone.
  it('a transport that declares bare (the app): every outbound is the core — no stamp, no layers, no frame', async () => {
    const { start: fake, spy } = fakeStart();
    const start = async (o) => ({ ...(await fake(o)), visibleOnly: true, bare: true });
    const port = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', nodeName: 'kg' }, { start });
    const e = { persona: 'egpt', bodyEmoji: '🐶', label: 'E', agentSigOpen: '<', agentSigClose: '>' };
    await port.send('!room', 'hola', e);
    const s = port.startStream('!room', '⏳ Thinking…', e);
    s.update('ho');
    s.finish('hola');
    await port.postStatus('!room', 'st');
    port.editStatus('!room', 'id-1', 'st2');
    port.editOwn('!room', 'm1', 'editado', e);
    port.sendMedia('!room', 'a.png', { ...e, caption: 'pie' });
    expect(spy.sent[0].text).toBe('hola');
    expect(spy.streams[0].init).toBe('⏳ Thinking…');
    expect(spy.streams[0].updates).toEqual(['ho']);
    expect(spy.streams[0].finals).toEqual(['hola']);
    expect(spy.statusPosts[0].text).toBe('st');
    expect(spy.statusEdits.map((x) => x.text)).toEqual(['st2', 'editado']);
    expect(spy.media[0].caption).toBe('pie');
    expect(port.renderFrame(e, 'x')).toBe('x');
  });
});
