// CONTRACT C7.6 — the identity line every brain sees for an inbound message:
//   Sender@[chatname/groupname].{node} (HH:MM): body
// {node} = the ENTRY POINT (wa/kg/chrome), resolved from the surface/client
// identity, NEVER hardcoded. This test is what keeps the shape from drifting
// back to a baked-in '.wa' or to bracket-less / node-less variants.
import { describe, it, expect } from 'vitest';
import { formatDispatchLine, splitSurfaceTag, reactionAction, editAction, deletionAction, limbAction, isLiveStreamFrame } from '../src/dispatch-line.mjs';
import { createSender } from '../src/spine/sender.mjs';

// 2026-06-11 17:21 UTC — fixed so the HH:MM (UTC) assertion is deterministic.
const TS = Date.UTC(2026, 5, 11, 17, 21, 0);

describe('formatDispatchLine — canonical shape', () => {
  // MESSAGES-FIRST-CLASS-PLAN Phase 1: an optional msg id makes the line
  // addressable (#<id>) for /react · /reply · reaction references.
  it('renders #<id> when msgId is given, and is unchanged when absent', () => {
    expect(formatDispatchLine({ senderName: 'Ron', chatName: 'HFM', node: 'wa', body: 'hola', ts: TS, msgId: '142006' }))
      .toBe('Ron@[HFM].wa (17:21) #142006: hola');
    expect(formatDispatchLine({ senderName: 'Ron', chatName: 'HFM', node: 'wa', body: 'hola', ts: TS }))
      .toBe('Ron@[HFM].wa (17:21): hola');
    expect(formatDispatchLine({ senderName: 'Ron', chatName: 'HFM', node: 'wa', body: 'x', ts: TS, msgId: '' }))
      .toBe('Ron@[HFM].wa (17:21): x');   // empty id → omitted
  });

  // Reply reference (operator 2026-07-04): a quoted reply names the message being answered
  // (which the model can target back via a /reply emit action). Omitted when absent.
  //
  // IT OPENS THE BODY, BRACKETED (operator 2026-09-01, reading his own live transcript). The
  // id is followed STRAIGHT by the `:` that separates head from body, and the reference moves
  // in front of the body instead of floating bare between the id and the colon — same
  // information, one head shape for every line, parseable by eye. His words: "An@[SPOILER
  // ALERT: chat de EyAy].wa (08:26) #204778: [re #204774] no podría estar más de acuerdo".
  it('the reply reference opens the BODY as [re #<id>], with the colon straight after the id', () => {
    expect(formatDispatchLine({ senderName: 'Bea', chatName: 'HFM', node: 'wa', body: 'gracias', ts: TS, msgId: '157267', replyToId: '157204' }))
      .toBe('Bea@[HFM].wa (17:21) #157267: [re #157204] gracias');
    // the operator's own line, verbatim
    expect(formatDispatchLine({
      senderName: 'An', chatName: 'SPOILER ALERT: chat de EyAy', node: 'wa',
      body: 'no podría estar más de acuerdo', ts: Date.UTC(2026, 8, 1, 8, 26), msgId: '204778', replyToId: '204774',
    })).toBe('An@[SPOILER ALERT: chat de EyAy].wa (08:26) #204778: [re #204774] no podría estar más de acuerdo');
    // no msg id, still a reply → the reference is all the body carries ahead of the text
    expect(formatDispatchLine({ senderName: 'Bea', chatName: 'HFM', node: 'wa', body: 'gracias', ts: TS, replyToId: '157204' }))
      .toBe('Bea@[HFM].wa (17:21): [re #157204] gracias');
    expect(formatDispatchLine({ senderName: 'Bea', chatName: 'HFM', node: 'wa', body: 'gracias', ts: TS, msgId: '157267' }))
      .toBe('Bea@[HFM].wa (17:21) #157267: gracias');
    // a stage-direction never carries the ↩ tag (it references its own target)
    expect(formatDispatchLine({ senderName: 'Bea', chatName: 'HFM', node: 'wa', ts: TS, replyToId: '9', stageDirection: true, body: 'x' }))
      .toBe('[ Bea@[HFM].wa (17:21): x ]');
  });

  it('is exactly Sender@[chatname].{node} (HH:MM): body', () => {
    expect(formatDispatchLine({
      senderName: 'An', chatName: 'HFM High Frequency', node: 'wa', body: 'hola', ts: TS,
    })).toBe('An@[HFM High Frequency].wa (17:21): hola');
  });

  it('the node is NOT hardcoded — it follows the entry point', () => {
    const base = { senderName: 'An', chatName: 'notes', body: 'hi', ts: TS };
    expect(formatDispatchLine({ ...base, node: 'wa' })).toBe('An@[notes].wa (17:21): hi');
    expect(formatDispatchLine({ ...base, node: 'kg' })).toBe('An@[notes].kg (17:21): hi');     // home shell
    expect(formatDispatchLine({ ...base, node: 'chrome' })).toBe('An@[notes].chrome (17:21): hi'); // extension
  });

  it('a voice note body passes through verbatim (caller prefixes the transcription tag)', () => {
    expect(formatDispatchLine({
      senderName: 'An', chatName: 'HFM High Frequency', node: 'wa',
      body: '(voice transcription, 26s) bla bla', ts: TS,
    })).toBe('An@[HFM High Frequency].wa (17:21): (voice transcription, 26s) bla bla');
  });

  it('HH:MM is UTC and zero-padded', () => {
    expect(formatDispatchLine({ senderName: 'A', chatName: 'c', node: 'wa', body: 'x',
      ts: Date.UTC(2026, 0, 1, 3, 5, 0) })).toBe('A@[c].wa (03:05): x');
  });

  it('fail-safe defaults: missing sender -> someone, missing node -> wa', () => {
    expect(formatDispatchLine({ chatName: 'c', body: 'x', ts: TS })).toBe('someone@[c].wa (17:21): x');
  });
});

describe('formatDispatchLine — viaApp', () => {
  const a = { senderName: 'An', chatName: 'Trabajo', node: 'tg', ts: TS, msgId: '1220-095118', body: 'prueba' };
  it('the mark opens the body, after a reply reference, once; absent without viaApp', () => {
    expect(formatDispatchLine({ ...a, viaApp: true })).toBe('An@[Trabajo].tg (17:21) #1220-095118: (from the app, posted by the bot) prueba');
    expect(formatDispatchLine({ ...a, viaApp: true, replyToId: '5' })).toBe('An@[Trabajo].tg (17:21) #1220-095118: [re #5] (from the app, posted by the bot) prueba');
    expect(formatDispatchLine(a)).toBe('An@[Trabajo].tg (17:21) #1220-095118: prueba');
  });
});

describe('formatDispatchLine — stage-direction (reactions etc.)', () => {
  // MESSAGES-FIRST-CLASS-PLAN Phase 2: a meta-event is wrapped in outer brackets
  // (theater-play model) so it reads as a stage-direction, not an utterance.
  // contract 6.4
  it('wraps the body in [ … ] and carries no #<id> tag (the id is in the action)', () => {
    expect(formatDispatchLine({
      senderName: 'An', chatName: 'HFM', node: 'wa', ts: TS, msgId: '142379',
      stageDirection: true, body: reactionAction({ emoji: '👍', targetId: '142378', snippet: 'ron is bold person' }),
    })).toBe('[ An@[HFM].wa (17:21): reacted 👍 to #142378 "ron is bold person" ]');
  });
});

// A LIMB (operator 2026-09-01): the being drove an action from INSIDE its own reply and the
// transcript said nothing about it — the 🤝 landed in WhatsApp, the record showed only the
// settled message. A limb is a meta-event, so it takes the stage-direction shape the bridge
// already writes for everyone else's reactions — and for /react, the SAME words.
describe('limbAction — an action the being drove from inside its own reply', () => {
  it('a /react renders in the SAME vocabulary as an observed reaction — one line shape for both', () => {
    expect(limbAction({ type: 'react', targetId: '563', emoji: '🤝' })).toBe('reacted 🤝 to #563');
    expect(limbAction({ type: 'react', targetId: '563', emoji: '🤝' })).toBe(reactionAction({ emoji: '🤝', targetId: '563' }));
  });

  it('names the other limbs, and invents no vocabulary for one it does not know', () => {
    expect(limbAction({ type: 'reply', targetId: '9', text: 'hola' })).toBe('replied to #9 "hola"');
    expect(limbAction({ type: 'edit', targetId: '9', text: 'fixed' })).toBe('edited #9 → "fixed"');
    expect(limbAction({ type: 'media', path: 'media/a.png', caption: 'mira' })).toBe('sent media media/a.png "mira"');
    expect(limbAction({ type: 'ask', question: '¿sigo?' })).toBe('asked the advice channel "¿sigo?"');
    expect(limbAction({ type: 'nope' })).toBe(null);
    expect(limbAction()).toBe(null);
  });

  it('wraps as the stage-direction the bridge already writes for a reaction', () => {
    expect(formatDispatchLine({
      senderName: 'don', chatName: 'SPOILER ALERT: chat de EyAy', node: 'wa', ts: TS,
      stageDirection: true, body: limbAction({ type: 'react', targetId: '563', emoji: '🤝' }),
    })).toBe('[ don@[SPOILER ALERT: chat de EyAy].wa (17:21): reacted 🤝 to #563 ]');
  });
});

describe('reactionAction — reaction stage-direction body', () => {
  it('renders "reacted <emoji> to #<id> \"<snippet>\""', () => {
    expect(reactionAction({ emoji: '👍', targetId: '142378', snippet: 'hola mundo' }))
      .toBe('reacted 👍 to #142378 "hola mundo"');
  });
  it('omits the quote when there is no snippet, collapses whitespace, trims length', () => {
    expect(reactionAction({ emoji: '❤️', targetId: '7' })).toBe('reacted ❤️ to #7');
    expect(reactionAction({ emoji: '😂', targetId: '7', snippet: '  a\n b   c ' })).toBe('reacted 😂 to #7 "a b c"');
    expect(reactionAction({ emoji: '👍', targetId: '7', snippet: 'x'.repeat(80) })).toContain('"' + 'x'.repeat(60) + '"');
  });
  it('falls back to ❓ when the emoji is missing', () => {
    expect(reactionAction({ targetId: '7', snippet: 'hi' })).toBe('reacted ❓ to #7 "hi"');
  });
});

describe('editAction — edit stage-direction body', () => {
  it('renders the old/new change as a two-line -/+ diff', () => {
    expect(editAction({ targetId: '142438', oldText: 'imbécil', newText: 'pobrecito' }))
      .toBe('edited #142438\n    - imbécil\n    + pobrecito');
  });
  it('collapses whitespace but does NOT truncate long text', () => {
    expect(editAction({ targetId: '7', oldText: '  a\n b ', newText: 'c   d' }))
      .toBe('edited #7\n    - a b\n    + c d');
    expect(editAction({ targetId: '7', oldText: 'x'.repeat(80), newText: 'y' }))
      .toContain('- ' + 'x'.repeat(80));
  });
  // Reproduce-first: a completion/append/late-typo fix changes text PAST char
  // 50. The old `.slice(0, 50)` collapsed old/new to the SAME prefix, so the
  // edit read as "X" → "X" — invisible. The new output must show BOTH full
  // strings, and they must differ in the rendered result.
  it('a change beyond char 50 stays visible (the slice(0,50) bug this replaces)', () => {
    const prefix = 'a'.repeat(60); // common prefix, well past the old 50-char slice
    const oldText = `${prefix} old tail`;
    const newText = `${prefix} new tail`;
    // what the old .slice(0, 50) behavior would have produced: identical prefixes
    const oldSliced = oldText.slice(0, 50);
    const newSliced = newText.slice(0, 50);
    expect(oldSliced).toBe(newSliced); // confirms the bug: truncation collapses them

    const rendered = editAction({ targetId: '9', oldText, newText });
    expect(rendered).toBe(`edited #9\n    - ${oldText}\n    + ${newText}`);
    expect(rendered).toContain('old tail');
    expect(rendered).toContain('new tail');
  });
});

// A DELETION (operator An, 2026-11-25): Irene deleted several messages in "Un grupo yen" and
// nothing in the transcript said which — a being asked "what did she delete?" could not tell.
// It is one more stage-direction, in the reaction's words: `deleted #<id> "<excerpt>"`, the
// excerpt being the SAME quote a reaction line carries (whitespace collapsed, 60 chars).
describe('deletionAction — deletion stage-direction body', () => {
  it('renders "deleted #<id> \"<snippet>\"" — the quote a reaction line would carry', () => {
    expect(deletionAction({ targetId: '41899', snippet: '¿Qué les parece Jason silva?' }))
      .toBe('deleted #41899 "¿Qué les parece Jason silva?"');
    // collapsed and cut exactly as reactionAction cuts its own (see 'reactionAction' above)
    expect(deletionAction({ targetId: '7', snippet: '  a\n b   c ' })).toBe('deleted #7 "a b c"');
    expect(deletionAction({ targetId: '7', snippet: 'x'.repeat(80) })).toBe('deleted #7 "' + 'x'.repeat(60) + '"');
  });
  it('omits the quote when the original text is unknown (a restart lost it, or it was media)', () => {
    expect(deletionAction({ targetId: '7' })).toBe('deleted #7');
    expect(deletionAction({ targetId: '7', snippet: '   ' })).toBe('deleted #7');
  });
  it('wraps as the stage-direction every other event takes, with no #<id> tag of its own', () => {
    expect(formatDispatchLine({
      senderName: 'Irene', chatName: 'Un grupo yen', node: 'wa', ts: TS, msgId: '41950',
      stageDirection: true, body: deletionAction({ targetId: '41899', snippet: '¿Qué les parece Jason silva?' }),
    })).toBe('[ Irene@[Un grupo yen].wa (17:21): deleted #41899 "¿Qué les parece Jason silva?" ]');
  });
});

// THE TRANSCRIPT CLOCK READS IN THE CONFIGURED ZONE (operator 2026-07-26: "timestamps
// should be rendered as per the configuration key"). Config `default_time_zone` — the
// SAME key + the SAME resolver the heartbeat loader uses (resolveTimeZone). Live defect:
// the operator (−0400) read his own 15:07 message rendered "(19:07)", scrolled to the
// bottom of a live file and believed it was missing. Absent/invalid zone → UTC, unchanged.
describe('formatDispatchLine — renders the clock in the configured zone', () => {
  const T = Date.UTC(2026, 6, 25, 19, 7, 0);   // the live line: 19:07 UTC = 15:07 America/New_York
  const base = { senderName: 'An', chatName: 'SPOILER', node: 'wa', body: 'hola', ts: T };
  it('renders the configured zone, not UTC', () => {
    expect(formatDispatchLine({ ...base, timeZone: 'America/New_York' })).toBe('An@[SPOILER].wa (15:07): hola');
  });
  it('no zone → UTC, byte-identical to before', () => {
    expect(formatDispatchLine(base)).toBe('An@[SPOILER].wa (19:07): hola');
  });
  it('an invalid zone never throws — it falls back to UTC', () => {
    expect(formatDispatchLine({ ...base, timeZone: 'Not/AZone' })).toBe('An@[SPOILER].wa (19:07): hola');
  });
  it('the zone rides a stage-direction line too', () => {
    expect(formatDispatchLine({ ...base, stageDirection: true, body: 'x', timeZone: 'America/New_York' }))
      .toBe('[ An@[SPOILER].wa (15:07): x ]');
  });
});

// A LIVING-MIRROR STREAM FRAME IS NOT HISTORY (operator 2026-07-26). The reply train
// (src/spine/sender.mjs `update()`) stamps ⏳ onto every intermediate frame and only there;
// `finish()` posts the settled text without it. A node observing a PEER's reply on the
// shared account receives each frame as an incoming edit, so this predicate is what keeps
// them out of the record — while a human's edit of an earlier message stays in it.
describe('isLiveStreamFrame — the ⏳ marker, wherever the frame carries it', () => {
  const frame = (oldText, newText) => editAction({ targetId: '176209', oldText, newText });
  // The bridge signature is STRUCTURAL (2026-07-26): every frame a spine commits to a
  // surface is wrapped — open ABOVE the core, close BELOW it — so ⏳ is NOT the last
  // character of a real frame. The close differs per node (kg vs DOLLY), so nothing here
  // may key on a particular signature; the marker's PRESENCE is the whole test.
  const signed = (open, core, close) => [open, core, close].filter(Boolean).join('\n');

  it('an UNSIGNED intermediate frame is a stream frame', () => {
    expect(isLiveStreamFrame(frame('🤝 don ⏳ Thinking…', '🤝 don Buen lugar random para ⏳'))).toBe(true);
  });
  it('a SIGNED intermediate frame is a stream frame — on either node', () => {
    const kg = signed('🌉kg', '🤝 don\nBuen lugar random para ⏳', '🌉');
    const dolly = signed('💸do', '🤝 don\nBuen lugar random para ⏳', '💸');
    expect(isLiveStreamFrame(frame('🌉kg\n🤝 don\n⏳ Thinking…\n🌉', kg))).toBe(true);
    expect(isLiveStreamFrame(frame('💸do\n🤝 don\n⏳ Thinking…\n💸', dolly))).toBe(true);
  });
  it('the SETTLE frame is NOT a stream frame — its `-` side still carries the marker, its `+` side does not', () => {
    const settled = signed('🌉kg', '🤝 don\n¿la disfrutaste o se sintió como fan service?', '🌉');
    expect(isLiveStreamFrame(frame('🌉kg\n🤝 don\n¿la disfrutaste o se sint ⏳\n🌉', settled))).toBe(false);
  });
  it('a HUMAN edit of an earlier message is NEVER a stream frame', () => {
    expect(isLiveStreamFrame(frame('parece la corte frances', 'parece la corte francesa'))).toBe(false);
    expect(isLiveStreamFrame(frame('tiene que botarla poe honor', 'tiene que botarla por honor'))).toBe(false);
    expect(isLiveStreamFrame(frame('senegal va a sodomizar a bé\'lgica', 'senegal va a sodomizar a bélgica'))).toBe(false);
  });
  it('a settled message that only QUOTES the marker mid-sentence is NOT a stream frame', () => {
    const quoting = 'el ⏳ es la marca de lo que sigue escribiéndose, nada más';
    expect(isLiveStreamFrame(frame('🤝 don ⏳ Thinking…', `🤝 don: ${quoting} 🌉`))).toBe(false);
    expect(isLiveStreamFrame(`🤝 don: ${quoting}`)).toBe(false);
  });
  it('a partial is a stream frame with its tick counter, its node signature, or both — and a plain text works too', () => {
    for (const t of ['🌊 mer: hola ⏳', '🌊 mer: hola ⏳ ⤴️ 5s', '🌊 mer: hola ⏳ 女', '🌊 mer: hola ⏳\u{E0001}\u{E006B}\u{E007F} 🏰', '🌊 mer: hola ⏳ ↪️ 1m05s 女', '🌊 mer: ⏳ Thinking… 女', '🌊 mer: ⏳ Queued (2 ahead)…', '⏳ still thinking… ⤴️ 3s']) {
      expect(isLiveStreamFrame(t), t).toBe(true);
      expect(isLiveStreamFrame(frame('x', t)), t).toBe(true);
    }
  });
  it('is inert on anything that is not an edit body', () => {
    expect(isLiveStreamFrame('')).toBe(false);
    expect(isLiveStreamFrame(null)).toBe(false);
    expect(isLiveStreamFrame('reacted 👍 to #7 "hola"')).toBe(false);
  });

  // ONE DEFINITION OF THE TOKEN (2026-07-26). The recogniser above and the STAMPER
  // (src/spine/sender.mjs) were two independent literals, so changing either one silently
  // stopped the guard recognising real frames — and every test here stayed green, because
  // they all build their own fixtures. This one drives the REAL sender and feeds its REAL
  // output back into the REAL recogniser. It never names the marker, so it is the assertion
  // that breaks the moment the two disagree.
  // contract 6.5
  it('recognises the REAL sender\'s own frames — one marker, not two literals', () => {
    const inits = [], frames = [];
    const bridge = {
      send() {},
      startStream(chat, init) { inits.push(init); return { update: (t) => frames.push(t), async finish() {}, async delete() {} }; },
    };
    createSender({ bridge }).open('!c', { being: 'e' }).update('Buen lugar random para');
    expect(isLiveStreamFrame(frame('', inits[0]))).toBe(true);          // the eager placeholder
    expect(isLiveStreamFrame(frame(inits[0], frames[0]))).toBe(true);   // every intermediate frame
    // …and the QUEUED placeholder, which is the same train opened behind another one.
    const queuedInit = [];
    createSender({ bridge: { ...bridge, startStream: (c, init) => (queuedInit.push(init), { update() {} }) } })
      .open('!c', { being: 'e', queued: true, queuedAhead: 2 });
    expect(isLiveStreamFrame(frame('', queuedInit[0]))).toBe(true);
  });

  // THE RETAINED NARRATION (operator 2026-08-28). A settle whose text DIVERGES from the
  // streamed narration now keeps that narration above a seam instead of erasing it, so the
  // settled message carries text that was previously stamped as a live frame. The seam itself
  // must carry NO marker: an observing node classifies by PRESENCE, anywhere in the frame, so a
  // marker anywhere in the retained block would make every settled reply look transient and drop
  // it from the peer's record. Driven through the REAL sender, signed with BOTH node closes.
  it('the REAL sender\'s settle is history even when it RETAINS the narration — on either node', async () => {
    const frames = [], finals = [];
    const bridge = {
      send() {},
      startStream(chat, init) { return { update: (t) => frames.push(t), async finish(t) { finals.push(t); this.delivered = true; }, async delete() {}, delivered: false }; },
    };
    const out = createSender({ bridge }).open('!c', { being: 'e' });
    out.update('Buen lugar random para');
    await out.finish({ text: '¿la disfrutaste o se sintió como fan service?' });   // diverges → narration retained
    expect(finals[0]).toContain('Buen lugar random para');                          // nothing the human read is gone
    expect(isLiveStreamFrame(frame(frames[0], signed('🌉kg', finals[0], '🌉')))).toBe(false);
    expect(isLiveStreamFrame(frame(frames[0], signed('💸do', finals[0], '💸')))).toBe(false);
  });
});

describe('formatDispatchLine — derives {node,name} from a legacy surface tag', () => {
  // Back-compat: callers that still pass only `surface` (dispatch.mjs,
  // slash/rules.mjs) must still produce the canonical shape.
  it('group tag "<slug>.wa" -> [slug].wa', () => {
    expect(formatDispatchLine({ senderName: 'An', surface: 'compren_bitcoin.wa', body: 'x', ts: TS }))
      .toBe('An@[compren_bitcoin].wa (17:21): x');
  });
  it('status tag "status.wa" -> [status].wa', () => {
    expect(formatDispatchLine({ senderName: 'An', surface: 'status.wa', body: 'x', ts: TS }))
      .toBe('An@[status].wa (17:21): x');
  });
  it('DM/fallback tag "wa.<jid>" (node FIRST) -> [<jid>].wa', () => {
    expect(formatDispatchLine({ senderName: 'An', surface: 'wa.15550100001', body: 'x', ts: TS }))
      .toBe('An@[15550100001].wa (17:21): x');
  });
  it('explicit chatName/node OVERRIDE whatever the surface implies', () => {
    expect(formatDispatchLine({ senderName: 'An', surface: 'wa.15550100001', chatName: 'Mauricio', node: 'wa', body: 'x', ts: TS }))
      .toBe('An@[Mauricio].wa (17:21): x');
  });
});

describe('splitSurfaceTag', () => {
  it('node-last, node-first, bare, empty', () => {
    expect(splitSurfaceTag('compren_bitcoin.wa')).toEqual({ name: 'compren_bitcoin', node: 'wa' });
    expect(splitSurfaceTag('status.wa')).toEqual({ name: 'status', node: 'wa' });
    expect(splitSurfaceTag('wa.15550100001')).toEqual({ name: '15550100001', node: 'wa' });
    expect(splitSurfaceTag('kg')).toEqual({ name: '', node: 'kg' });
    expect(splitSurfaceTag('')).toEqual({ name: '', node: '' });
  });
});
