// Conversation-E LIMBS (ROADMAP §3) — the emitted-action surface E drives from
// inside its own reply: parse (pure) + execute (confined, fail-closed).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReplyActions, partialProse, createReplyActions } from '../src/spine/reply-actions.mjs';

const EV = { chatId: '!room:beeper.local', surface: 'whatsapp', chatName: 'Bea' };

describe('parseReplyActions — the pure split', () => {
  it('react: #id + emoji', () => {
    const { prose, run, stripped } = parseReplyActions('/react #157204 🔥', EV);
    expect(prose).toBe('');
    expect(stripped).toEqual([]);
    expect(run).toEqual([{ type: 'react', chatId: EV.chatId, targetId: '157204', emoji: '🔥' }]);
  });

  it('react: no #id is malformed — STRICT, never defaults to an arbitrary message (live bug 2026-07-06: "/react 👋" silently reacted to ev.msgId)', () => {
    const { run, stripped } = parseReplyActions('/react 👋', EV);
    expect(run).toEqual([]);
    expect(stripped).toHaveLength(1);
    expect(stripped[0].reason).toMatch(/#<id>/);
  });

  it('react: a word alias resolves to an emoji', () => {
    expect(parseReplyActions('/react #12 heart', EV).run[0].emoji).toBe('❤️');
  });

  it('react: no emoji → stripped (malformed), never executed', () => {
    const { run, stripped } = parseReplyActions('/react', EV);
    expect(run).toEqual([]);
    expect(stripped).toHaveLength(1);
    expect(stripped[0].reason).toMatch(/emoji/);
  });

  it('reply: #id + text', () => {
    const { run } = parseReplyActions('/reply #157204 sounds good to me', EV);
    expect(run[0]).toEqual({ type: 'reply', chatId: EV.chatId, targetId: '157204', text: 'sounds good to me' });
  });

  it('reply: missing text or id → stripped', () => {
    expect(parseReplyActions('/reply #157204', EV).stripped).toHaveLength(1);
    expect(parseReplyActions('/reply hola', EV).stripped).toHaveLength(1);
  });

  // REDUNDANCY GUARD (operator 2026-07-08, Zurikar #159710): when the reply E is already
  // posting QUOTES the target, a /reply at that same id only posts a second, near-duplicate
  // message (a rogue twin). Stripped like any malformed limb.
  //
  // The premise is `quotedId` — what the reply ACTUALLY quotes — NOT ev.msgId, the message
  // being answered (made honest 2026-07-15). This test used to pass only ev.msgId and assert
  // the strip; that assertion was WRONG, not merely inconvenient: it declared a quote that
  // may not exist. The reply only quotes the trigger when its placeholder was OPENED as a
  // quote of it, which the spine did solely for @-mentions — so in a mode:on/auto chat the
  // guard discarded, as "already quoted", the one limb by which E could quote at all: the
  // main reply posted plain AND the /reply was dropped. The parse cannot see the placeholder,
  // so the caller must state the quote; absent that claim there is no redundancy (below).
  // The TARGET is redundant; the WORDS are not. Stripping the whole line ate E's reply
  // outright whenever it had no other prose (the live 2026-07-15 shape) — so a redundant
  // /reply DEMOTES: its text becomes prose in the reply that already quotes the target.
  // Still no second/duplicate post, so the 2026-07-08 rogue twin stays fixed.
  it('reply: targeting the message THIS REPLY ALREADY QUOTES is REDUNDANT — DEMOTES to prose, never executed', () => {
    const ev = { ...EV, msgId: '159710' };
    const { prose, run, stripped } = parseReplyActions('/reply #159710 Hola Zuri 👋', ev, { quotedId: '159710' });
    expect(run).toEqual([]);          // never executed — no repost, no twin
    expect(stripped).toEqual([]);     // not malformed: it carries content
    expect(prose).toBe('Hola Zuri 👋');   // …and the content survives, in the already-quoting reply
  });

  it('reply: a redundant /reply demotes ALONGSIDE prose — its words join the reply, not a second post', () => {
    const ev = { ...EV, msgId: '159710' };
    const { prose, run } = parseReplyActions('Vale, ya lo miro.\n/reply #159710 Hola Zuri 👋', ev, { quotedId: '159710' });
    expect(run).toEqual([]);
    expect(prose).toBe('Vale, ya lo miro.\nHola Zuri 👋');
  });

  // The demoted text is CONTENT, never re-parsed — otherwise a /reply carrying an action-shaped
  // line would smuggle a live limb past the guard.
  it('reply: demoted text is literal prose, NOT re-parsed as an action', () => {
    const ev = { ...EV, msgId: '159710' };
    const { prose, run } = parseReplyActions('/reply #159710 /react #7 🔥', ev, { quotedId: '159710' });
    expect(run).toEqual([]);                 // the smuggled /react does NOT fire
    expect(prose).toBe('/react #7 🔥');      // it is just text
  });

  // MALFORMED is still LOGGED as malformed (the 2026-07-08 decision stands where it belongs):
  // the target is unusable, so the limb never fires and the stripped line still reaches the log.
  it('reply: a MALFORMED /reply is still stripped, demote or not', () => {
    const ev = { ...EV, msgId: '159710' };
    expect(parseReplyActions('/reply #159710', ev, { quotedId: '159710' }).stripped).toHaveLength(1);
    expect(parseReplyActions('/reply hola', ev, { quotedId: '159710' }).stripped).toHaveLength(1);
  });

  // ECHO DEDUPE (live 2026-10-06, being P — the `pi` engine on an abliterated gemma). A weak model
  // misuses the limbs grammar: it emits its reply as PLAIN PROSE and then a REDUNDANT
  // `/reply #<already-quoted-id> <the SAME text>`. The redundancy guard demotes that text (right —
  // no second post), but the being ALREADY said it as prose, so appending the demote rendered the
  // text TWICE in one message. Demote must still rescue content that is NEW or stands ALONE; it
  // just never re-adds a line the prose already carries. (This neutralizes the DOUBLE only — it
  // does not stop P emitting the redundant /reply, a weak-model habit strong models like E lack.)
  it('reply: a redundant /reply echoing text the being ALREADY said does NOT double it (live 2026-10-06, being P)', () => {
    const ev = { ...EV, msgId: '22525' };
    const txt = '¡Hola! Muchas gracias por la bienvenida.';
    const { prose, run, stripped } = parseReplyActions(`${txt}\n/reply #22525 ${txt}`, ev, { quotedId: '22525' });
    expect(run).toEqual([]);          // redundant target → no second post, no rogue twin
    expect(stripped).toEqual([]);     // redundant is not malformed
    expect(prose).toBe(txt);          // …and the text appears ONCE, not twice
  });

  it('reply: a /reply-ONLY redundant line still demotes — nothing lost when it is the whole reply', () => {
    const ev = { ...EV, msgId: '22525' };
    const { prose, run } = parseReplyActions('/reply #22525 solo esto', ev, { quotedId: '22525' });
    expect(run).toEqual([]);
    expect(prose).toBe('solo esto');   // no prior prose → the demote is the only content, kept
  });

  it('reply: a redundant /reply whose text is NEW (not already said) is still demoted in full', () => {
    const ev = { ...EV, msgId: '22525' };
    const { prose, run } = parseReplyActions('prefacio\n/reply #22525 texto distinto', ev, { quotedId: '22525' });
    expect(run).toEqual([]);
    expect(prose).toBe('prefacio\ntexto distinto');   // genuinely new demoted content survives
  });

  it('reply: a /reply at a DIFFERENT (non-quoted) id still fires — the dedupe never touches a real limb', () => {
    const ev = { ...EV, msgId: '22525' };
    const { prose, run, stripped } = parseReplyActions('¡Hola!\n/reply #99999 ¡Hola!', ev, { quotedId: '22525' });
    expect(stripped).toEqual([]);
    expect(prose).toBe('¡Hola!');   // the plain prose, once
    expect(run).toEqual([{ type: 'reply', chatId: EV.chatId, targetId: '99999', text: '¡Hola!' }]);   // the /reply still posts
  });

  // …BUT ITS WORDS ARE NOT LOST WITH IT (operator 2026-09-14; live on both nodes). /reply is the
  // only limb whose malformed form CARRIES the model's own answer, and the whole reply is often
  // that one line — run=0 with no prose is neither actionOnly nor deliverable, so the placeholder
  // resolved to '⚠️ no reply (turn failed/empty)' and the answer survived only in a log line. The
  // TARGET is what is broken; the WORDS are content, so they DEMOTE through the same field the
  // redundancy guard already uses, verbatim and never re-parsed.
  it('reply: a malformed /reply DEMOTES its words to prose — no id, an id without #, or an empty body', () => {
    expect(parseReplyActions('/reply hola, ya lo miro', EV).prose).toBe('hola, ya lo miro');   // no id at all
    expect(parseReplyActions('/reply 1108 x', EV).prose).toBe('1108 x');                       // an id without '#'
    expect(parseReplyActions('/reply #1108', EV).prose).toBe('#1108');                         // empty body
    for (const bad of ['/reply hola, ya lo miro', '/reply 1108 x', '/reply #1108']) {
      expect(parseReplyActions(bad, EV).run).toEqual([]);            // nothing ever fires on a guess
      expect(parseReplyActions(bad, EV).stripped).toHaveLength(1);   // …and the malformation is still logged
      expect(parseReplyActions(bad, EV).prose).not.toContain('/reply');   // the verb never reaches the chat
    }
    expect(parseReplyActions('/reply', EV).prose).toBe('');          // nothing after the verb → nothing to rescue
  });

  it('reply: the live shape — a whole reply that is ONE malformed /reply still says something', () => {
    // service-stderr.log, both nodes: '#operator@[shell].room' is not '#<word>' followed by a
    // space, so the limb cannot fire — but that sentence WAS the turn's entire answer.
    const line = '/reply #operator@[shell].room No pude abrir Chrome en esta sesión.';
    const { prose, run, stripped } = parseReplyActions(line, EV);
    expect(run).toEqual([]);
    expect(stripped).toHaveLength(1);
    expect(prose).toContain('No pude abrir Chrome en esta sesión.');
    expect(prose).not.toContain('/reply');
  });

  // The ONE malformed shape with no content to rescue: a card quoting itself. '<'/'>' is the same
  // placeholder tell /react, /ask and /media already strip on, so a doc echo stays stripped whole
  // rather than surfacing '#<id> <text>   quote-reply to…' as prose.
  it('reply: a DOC/HELP echo carries no content — stripped whole, never demoted', () => {
    const { prose, run, stripped } = parseReplyActions('/reply #<id> <text>        quote-reply to a specific message', EV);
    expect(run).toEqual([]);
    expect(stripped).toHaveLength(1);
    expect(prose).toBe('');
  });

  // The weld rule is UNTOUCHED by the demotion: a half-shaped command inside a sentence is
  // indistinguishable from prose about one, so the line stays whole rather than being split at a
  // guess (only a WELL-FORMED tail, or the redundancy demote, still splits it).
  it('reply: a MALFORMED welded fragment still leaves the line WHOLE — demotion never splits a guess', () => {
    const line = 'no lo veo claro./reply 1108 x';
    const { prose, run, stripped } = parseReplyActions(line, EV);
    expect(prose).toBe(line);
    expect(run).toEqual([]); expect(stripped).toEqual([]);
  });

  // The live 2026-07-15 defect, locked: the trigger is NOT quoted (no quotedId — the reply
  // posts plain), so /reply at it is E's ONLY way to quote and MUST survive the guard.
  it('reply: targeting the trigger when the reply quotes NOTHING still executes (the guard has no premise)', () => {
    const ev = { ...EV, msgId: '159710' };
    const { run, stripped } = parseReplyActions('/reply #159710 Hola Zuri 👋', ev);
    expect(stripped).toEqual([]);
    expect(run).toEqual([{ type: 'reply', chatId: EV.chatId, targetId: '159710', text: 'Hola Zuri 👋' }]);
  });

  it('reply: targeting a DIFFERENT message than the one quoted still executes (regression-lock)', () => {
    const ev = { ...EV, msgId: '159710' };
    const { run, stripped } = parseReplyActions('/reply #157204 sounds good to me', ev, { quotedId: '159710' });
    expect(stripped).toEqual([]);
    expect(run).toEqual([{ type: 'reply', chatId: EV.chatId, targetId: '157204', text: 'sounds good to me' }]);
  });

  it('media: a relative path is accepted; an absolute path or .. is stripped', () => {
    expect(parseReplyActions('/media chart.png here you go', EV).run[0])
      .toEqual({ type: 'media', chatId: EV.chatId, path: 'chart.png', caption: 'here you go' });
    expect(parseReplyActions('/media /etc/passwd', EV).stripped[0].reason).toMatch(/absolute/);
    expect(parseReplyActions('/media ../../secrets.txt', EV).stripped[0].reason).toMatch(/traversal/);
    expect(parseReplyActions('/media C:/Windows/system32/x', EV).stripped[0].reason).toMatch(/absolute/);
  });

  it('media: a quoted path tolerates spaces in the filename', () => {
    expect(parseReplyActions('/media "my photo.png" look', EV).run[0])
      .toMatchObject({ type: 'media', path: 'my photo.png', caption: 'look' });
  });

  it('edit parses; /delete is NOT a verb at all (operator 2026-08-24: no delete limb)', () => {
    expect(parseReplyActions('/edit #12 fixed typo', EV).run[0]).toEqual({ type: 'edit', chatId: EV.chatId, targetId: '12', text: 'fixed typo' });
    // Not an action verb any more: it stays PROSE rather than becoming a limb.
    expect(parseReplyActions('/delete #12', EV).run).toHaveLength(0);
  });

  it('prose + action mixed: prose surfaces, action runs', () => {
    const { prose, run } = parseReplyActions('Nice one!\n/react #7 🔥\nsee you soon', EV);
    expect(prose).toBe('Nice one!\nsee you soon');
    expect(run).toHaveLength(1);
  });

  it('a slash INSIDE a sentence is prose, never an action', () => {
    const { prose, run, stripped } = parseReplyActions('use /react to add an emoji, see /usr/bin', EV);
    expect(prose).toBe('use /react to add an emoji, see /usr/bin');
    expect(run).toEqual([]); expect(stripped).toEqual([]);
  });

  // THE LIVE SHAPE (operator 2026-09-01, twice that morning in the SPOILER chat). The delivered
  // message read "…a simple affirmation doesn't need a reply from me./react #563 🤝": the model
  // put the action on its own line, but the accumulated token train a CLI hands up concatenates
  // two consecutive assistant messages with NO separator, so the command arrived welded to the
  // sentence's full stop and a line-anchored parse could not see it. A '/' glued straight onto
  // sentence-ending punctuation is a LOST NEWLINE — restored here, so ONE code path decides
  // prose/run for both shapes.
  it('an action WELDED to the end of a sentence is a lost newline: stripped from the prose AND run', () => {
    const live = "This is agreeing with something #560 (not in view) — a simple affirmation doesn't need a reply from me./react #563 🤝";
    const { prose, run, stripped } = parseReplyActions(live, EV);
    expect(prose).toBe("This is agreeing with something #560 (not in view) — a simple affirmation doesn't need a reply from me.");
    expect(run).toEqual([{ type: 'react', chatId: EV.chatId, targetId: '563', emoji: '🤝' }]);
    expect(stripped).toEqual([]);
    // …and the second live case, verbatim
    expect(parseReplyActions('"d d" is just a stray/typo ping — a light acknowledgment is enough./react #525 👀', EV).prose)
      .toBe('"d d" is just a stray/typo ping — a light acknowledgment is enough.');
  });

  // The weld does NOT loosen the "impossible to fire by accident" bar: prose that MENTIONS a
  // verb always has a space or a word character before the slash, never a full stop with
  // nothing between. /ask is why this matters — its grammar takes the whole rest of the line,
  // so a loose "anywhere in the line" rule would let ordinary prose fire the cross-chat limb.
  it('a space, a word char or a backtick before the slash is still PROSE — the anti-accident bar is untouched', () => {
    for (const line of [
      'usa /react #12 👍',                              // a SPACE — how prose mentions a verb
      'no me puedes /ask nada a nadie',                 // a SPACE, and /ask takes anything
      'mira https://x.com/reply #12 hola',              // a WORD CHAR — a URL
      'está en src/media foto.png',                     // a WORD CHAR — a path
      'mis acciones son `/ask` lo que sea',             // a BACKTICK — a card quoting itself
    ]) {
      const r = parseReplyActions(line, EV);
      expect(r.prose).toBe(line);
      expect(r.run).toEqual([]);
      expect(r.stripped).toEqual([]);
    }
  });

  it('a MALFORMED welded fragment leaves the line WHOLE — a half-shaped command is prose, never a guess', () => {
    const line = 'no tengo ningún react aquí./react #12 👍 y algo más';   // 3 tokens → react is malformed
    const { prose, run, stripped } = parseReplyActions(line, EV);
    expect(prose).toBe(line);
    expect(run).toEqual([]); expect(stripped).toEqual([]);
  });

  it('an unknown slash verb stays prose (only the reserved verbs are action-family)', () => {
    const { prose, run, stripped } = parseReplyActions('/help me out', EV);
    expect(prose).toBe('/help me out');
    expect(run).toEqual([]); expect(stripped).toEqual([]);
  });

  it('action-only reply → empty prose', () => {
    expect(parseReplyActions('/react #7 👍', EV).prose).toBe('');
  });

  it('DOC/HELP placeholder lines are malformed (stripped, never executed) — the anti-accident guard', () => {
    // exactly the lines E sees in its own identity feed — a verbatim echo must NOT fire
    const help = [
      '/react #<id> <emoji>       react to message #<id>',
      '/reply #<id> <text>        quote-reply to a specific message',
      '/media <path> [caption]    send a file from this folder',
      '/edit #<id> <text>         edit one of my own messages',
    ].join('\n');
    const { run, stripped } = parseReplyActions(help, EV);
    expect(run).toEqual([]);            // NOTHING executes
    expect(stripped).toHaveLength(4);   // all recognized as malformed (no /delete verb) action attempts, logged
  });

  it('react with extra words (not a single emoji) is malformed', () => {
    expect(parseReplyActions('/react thumbs up please', EV).stripped).toHaveLength(1);
  });

  it('ask: the whole line is the question; empty / placeholder is stripped', () => {
    expect(parseReplyActions('/ask should I confirm the Friday move?', EV).run[0])
      .toEqual({ type: 'ask', chatId: EV.chatId, question: 'should I confirm the Friday move?' });
    expect(parseReplyActions('/ask', EV).stripped).toHaveLength(1);             // empty
    expect(parseReplyActions('/ask <question>', EV).stripped[0].reason).toMatch(/placeholder/);   // doc echo
  });
});

// The STREAMING half of the split (operator 2026-07-15). A partial can end ANYWHERE, so the
// hard case is the trailing INCOMPLETE line: parsing whole lines only would render a
// half-typed "/repl" for a frame and snap it away — the same bug, one frame later. The tail
// is withheld while it could still become an action, and only while it could.
describe('partialProse — what a PARTIAL may safely stream', () => {
  it('withholds a trailing tail that could still become an action — every prefix of the token', () => {
    // Each is a real stream position mid-token; none may leak a character of it.
    for (const tail of ['/', '/r', '/re', '/rep', '/reply', '/reply ', '/reply #9', '/reply #99 hi'])
      expect(partialProse(`Hola\n${tail}`, EV)).toBe('Hola');
    expect(partialProse('/reply #99 hi', EV)).toBe('');           // action-only → nothing to stream yet
  });

  it('streams a tail that can NO LONGER become an action — ordinary prose is never held back', () => {
    expect(partialProse('Hola mun', EV)).toBe('Hola mun');        // mid-word, no '/' → flows
    expect(partialProse('Hola\nhttp://x', EV)).toBe('Hola\nhttp://x');   // a slash mid-line is prose
    expect(partialProse('/hello wor', EV)).toBe('/hello wor');    // '/hello' is not a verb of ours
    expect(partialProse('/reactx foo', EV)).toBe('/reactx foo');  // a verb PREFIX match is not a verb
    expect(partialProse('/123', EV)).toBe('/123');                // never action-shaped
  });

  it('strips COMPLETED action lines mid-stream while later prose keeps flowing', () => {
    expect(partialProse('Nice\n/react #7 🔥\nby', EV)).toBe('Nice\nby');
  });

  // A WELDED action must be withheld from the FIRST character of the weld (2026-09-01). The
  // delivered message is APPEND-ONLY (sender.RETAINED_SEAM), so a frame that once showed
  // '…me./react #563' would keep showing it after finish() stripped it — which is exactly the
  // text the operator read in the chat. Every frame therefore lands on the SAME prose.
  it('withholds a WELDED action from the first character of the weld — the frame never shrinks', () => {
    const head = 'no hace falta responder de mi parte.';
    for (const tail of ['', '/', '/r', '/re', '/react', '/react ', '/react #563', '/react #563 🤝'])
      expect(partialProse(head + tail, EV)).toBe(head);
  });

  it('does not withhold a weld that can never become an action — ordinary prose still flows', () => {
    expect(partialProse('mira https://x.com/rep', EV)).toBe('mira https://x.com/rep');   // word char before the slash
    expect(partialProse('listo./usr/bin', EV)).toBe('listo./usr/bin');                   // welded, but never action-shaped
  });

  it('is a pure prefix walk: the streamed prose only ever grows toward the finished prose', () => {
    const full = 'Nice one!\n/react #7 🔥\nbye';
    const seen = [];
    for (let i = 1; i <= full.length; i++) seen.push(partialProse(full.slice(0, i), EV));
    for (const s of seen) expect(s).not.toMatch(/\//);                       // no token, ever
    expect(seen[seen.length - 1]).toBe(parseReplyActions(full, EV).prose);   // lands exactly on the delivered prose
  });

  // A redundant /reply DEMOTES to prose, so partialProse must stream it — it must not be
  // withheld as a "viable action prefix" forever, or the shape that demote exists to rescue
  // would never stream at all. The id is fixed the instant whitespace terminates it, so from
  // `#<id> ` on the line is provably prose; before that the target is unknown and it stays held.
  it('streams a DEMOTING /reply as prose, but only once its id is provably the one we quote', () => {
    const opts = { quotedId: '159710' };
    for (const held of ['/', '/re', '/reply', '/reply ', '/reply #', '/reply #15971', '/reply #159710'])
      expect(partialProse(held, EV, opts)).toBe('');            // id not yet terminated — target still unknown
    expect(partialProse('/reply #159710 H', EV, opts)).toBe('H');          // id fixed → the text is prose
    expect(partialProse('/reply #159710 Hola Zuri', EV, opts)).toBe('Hola Zuri');
  });

  it('keeps WITHHOLDING a /reply aimed at a DIFFERENT id — that one is a real limb, never prose', () => {
    const opts = { quotedId: '159710' };
    expect(partialProse('/reply #157204 sounds', EV, opts)).toBe('');
    expect(partialProse('Hola\n/reply #157204 sounds good', EV, opts)).toBe('Hola');
  });

  it('demoted streaming is a monotone prefix walk that lands on the delivered prose', () => {
    const opts = { quotedId: '159710' };
    const full = '/reply #159710 Hola Zuri';
    const seen = [];
    for (let i = 1; i <= full.length; i++) seen.push(partialProse(full.slice(0, i), EV, opts));
    for (const s of seen) expect(s).not.toMatch(/\//);                             // no token, ever
    for (let i = 1; i < seen.length; i++) expect(seen[i].startsWith(seen[i - 1])).toBe(true);
    expect(seen[seen.length - 1]).toBe(parseReplyActions(full, EV, opts).prose);   // == 'Hola Zuri'
  });
});

// A fake bridge port capturing the limb calls (follows tests/beeper-port.test.mjs style).
function fakeBridge(over = {}) {
  const calls = { react: [], send: [], media: [], edit: [], del: [] };
  return {
    calls,
    react: (chat, id, emoji) => { calls.react.push({ chat, id, emoji }); return true; },
    send: (chat, text, opts) => { calls.send.push({ chat, text, opts }); return { ok: true }; },
    sendMedia: (chat, path, opts) => { calls.media.push({ chat, path, opts }); return true; },
    editOwn: (chat, id, text, opts) => { calls.edit.push({ chat, id, text, opts }); return true; },
    wasSentByUs: () => false,
    ...over,
  };
}
// A node WITH a mouth, whose account holds this chat: reactions are placed from the holder. A node
// with NO mouth (one account, the operator's) says /react as a quoted line instead (2026-10-18).
const MOUTH_HOLDS = { route: async () => null, mouthIsElsewhere: () => false };

describe('createReplyActions.execute — confined + fail-closed', () => {
  const mk = (bridge, opts = {}) => createReplyActions({
    bridge, peerMouth: MOUTH_HOLDS, bodyEmojiOf: () => '🐶', labelOf: () => 'egpt',
    resolveConvDir: opts.resolveConvDir ?? (async () => null),
    onLog: opts.onLog ?? (() => {}),
  });

  it('react hits the bridge with (ev.chatId, targetId, emoji)', async () => {
    const b = fakeBridge();
    const a = mk(b);
    const { run, stripped } = a.parse('/react #7 🔥', EV);
    await a.execute(run, stripped, EV, { being: 'e' });
    expect(b.calls.react).toEqual([{ chat: EV.chatId, id: '7', emoji: '🔥' }]);
  });

  it('NO mouth on this node: /react is a quoted line "🔥 (egpt)" from the only account, never a reaction', async () => {
    const b = fakeBridge();
    const a = createReplyActions({ bridge: b, bodyEmojiOf: () => '🐶', labelOf: () => 'egpt', onLog: () => {} });
    const { ran } = await a.execute(a.parse('/react #7 🔥', EV).run, [], EV, { being: 'e' });
    expect(b.calls.react).toEqual([]);
    expect(b.calls.send).toEqual([{ chat: EV.chatId, text: '🔥 (egpt)', opts: { replyTo: '7' } }]);
    expect(ran.map((x) => x.type)).toEqual(['react']);
  });

  it('NO mouth, but the limb\'s account is the being\'s own (beingAccount, a Telegram bot): /react is a real reaction, no text', async () => {
    const b = { ...fakeBridge(), beingAccount: true };
    const a = createReplyActions({ bridge: b, bodyEmojiOf: () => '🐶', labelOf: () => 'egpt', onLog: () => {} });
    const { ran } = await a.execute(a.parse('/react #7 🔥', EV).run, [], EV, { being: 'e' });
    expect(b.calls.react).toEqual([{ chat: EV.chatId, id: '7', emoji: '🔥' }]);
    expect(b.calls.send).toEqual([]);
    expect(ran.map((x) => x.type)).toEqual(['react']);
  });

  it('a refused reaction on the being\'s own account is not said as text either', async () => {
    const b = { ...fakeBridge(), beingAccount: true, react: async () => false };
    const a = createReplyActions({ bridge: b, bodyEmojiOf: () => '🐶', labelOf: () => 'egpt', onLog: () => {} });
    const { ran } = await a.execute(a.parse('/react #7 🎧', EV).run, [], EV, { being: 'e' });
    expect(b.calls.send).toEqual([]);
    expect(ran).toEqual([]);
  });

  it('reply routes through send() with replyTo + persona stamp opts', async () => {
    const b = fakeBridge();
    const a = mk(b);
    const { run } = a.parse('/reply #7 yes', EV);
    await a.execute(run, [], EV, { being: 'e' });
    expect(b.calls.send[0]).toMatchObject({ chat: EV.chatId, text: 'yes', opts: { replyTo: '7', bodyEmoji: '🐶', label: 'egpt' } });
  });

  it('EVERY action targets ev.chatId — a limb can never reach another chat', async () => {
    const b = fakeBridge();
    const a = mk(b);
    const { run } = a.parse('/react #7 👍\n/reply #7 hi', EV);
    await a.execute(run, [], EV, { being: 'e' });
    expect(b.calls.react[0].chat).toBe(EV.chatId);
    expect(b.calls.send[0].chat).toBe(EV.chatId);
  });

  it('edit is refused unless the message is one WE sent (wasSentByUs)', async () => {
    const logs = [];
    const b = fakeBridge({ wasSentByUs: (_c, id) => id === '5' });   // only #5 is ours
    const a = mk(b, { onLog: (m) => logs.push(m) });
    await a.execute(a.parse('/edit #9 nope', EV).run, [], EV, { being: 'e' });   // not ours
    expect(b.calls.edit).toEqual([]);
    expect(logs.filter((l) => /not one of our/.test(l))).toHaveLength(1);   // edit only — no delete limb
    // …but our own #5 goes through
    await a.execute(a.parse('/edit #5 fixed', EV).run, [], EV, { being: 'e' });
    expect(b.calls.edit[0]).toMatchObject({ chat: EV.chatId, id: '5', text: 'fixed' });
  });

  it('a media path INSIDE the conversation dir is sent; a missing file is skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-limb-'));
    writeFileSync(join(dir, 'pic.png'), 'bytes');
    const b = fakeBridge();
    const a = mk(b, { resolveConvDir: async () => dir });
    await a.execute(a.parse('/media pic.png caption here', EV).run, [], EV, { being: 'e' });
    expect(b.calls.media[0]).toMatchObject({ chat: EV.chatId, opts: { caption: 'caption here', bodyEmoji: '🐶', label: 'egpt' } });
    expect(b.calls.media[0].path).toMatch(/pic\.png$/);
    // a file that doesn't exist → no send
    b.calls.media.length = 0;
    await a.execute(a.parse('/media nope.png', EV).run, [], EV, { being: 'e' });
    expect(b.calls.media).toEqual([]);
  });

  it('REPRODUCE (2026-10-11 audit): a media path that walks through a junction out of the conversation dir is NOT sent', async () => {
    // A boxed being holds Modify on its Room and bare Bash, and a junction needs no privilege, so it
    // can plant one onto a folder only the spine (running as the operator) can read.
    const base = mkdtempSync(join(tmpdir(), 'egpt-limb-link-'));
    const dir = join(base, 'room'), outside = join(base, 'operator');
    mkdirSync(dir); mkdirSync(outside);
    writeFileSync(join(outside, 'secret.yaml'), 'token: x');
    symlinkSync(outside, join(dir, 'link'), 'junction');
    const b = fakeBridge();
    const logs = [];
    const a = mk(b, { resolveConvDir: async () => dir, onLog: (m) => logs.push(m) });
    try {
      await a.execute(a.parse('/media link/secret.yaml', EV).run, [], EV, { being: 'e' });
      expect(b.calls.media).toEqual([]);
      expect(logs.some((l) => /through a link/.test(l))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('ask: delegates to the injected askAdvice callback (never a bridge send to another chat)', async () => {
    const b = fakeBridge();
    const asked = [];
    const a = createReplyActions({
      bridge: b, bodyEmojiOf: () => '🐶', labelOf: () => 'egpt', resolveConvDir: async () => null,
      askAdvice: async (x) => { asked.push(x); return true; },
    });
    await a.execute(a.parse('/ask confirm the booking?', EV).run, [], EV, { being: 'e' });
    expect(asked).toEqual([{ ev: EV, question: 'confirm the booking?', being: 'e' }]);
    // the /ask NEVER touches the ordinary bridge send/react/media surface — the ONLY
    // cross-chat path is the sanctioned askAdvice callback.
    expect(b.calls.send).toEqual([]);
    expect(b.calls.react).toEqual([]);
    expect(b.calls.media).toEqual([]);
  });

  it('ask: no askAdvice wired → fail-closed (logged, dropped, no bridge send)', async () => {
    const logs = [];
    const b = fakeBridge();
    const a = mk(b, { onLog: (m) => logs.push(m) });   // default askAdvice = fail-closed no-op
    await a.execute(a.parse('/ask anybody home?', EV).run, [], EV, { being: 'e' });
    expect(b.calls.send).toEqual([]);                  // nothing sent anywhere
    expect(logs.some((l) => /no advice channel/i.test(l))).toBe(true);
  });

  // `ran` (operator 2026-09-01): the spine writes ONE transcript stage-direction per limb, and
  // the record must say what a limb DID, not what was attempted — so execute reports back the
  // ones that landed, on the same truthiness every branch already logged on.
  it('execute reports the limbs that LANDED — a refused one stays out of `ran`', async () => {
    const bridge = {
      react: async () => true,
      editOwn: async () => true,
      wasSentByUs: async () => false,      // the /edit target is NOT one of ours → fail-closed
    };
    const actions = createReplyActions({ bridge, peerMouth: MOUTH_HOLDS, onLog: () => {} });
    const { run } = parseReplyActions('/react #12 👍\n/edit #13 nope', EV);
    expect(run).toHaveLength(2);
    const { ran } = await actions.execute(run, [], EV);
    expect(ran.map((a) => a.type)).toEqual(['react']);
  });

  it('malformed lines are logged, never executed; a throwing limb never crashes execute', async () => {
    const logs = [];
    const b = fakeBridge({ react: () => { throw new Error('boom'); } });
    const a = mk(b, { onLog: (m) => logs.push(m) });
    const { run, stripped } = a.parse('/react\n/react #7 👍', EV);   // one malformed, one that throws
    // …and a limb that THREW is not reported as having landed: `ran` stays empty (2026-09-01).
    await expect(a.execute(run, stripped, EV, { being: 'e' })).resolves.toEqual({ ran: [] });
    expect(logs.some((l) => /stripped malformed action/.test(l))).toBe(true);
    expect(logs.some((l) => /action react failed: boom/.test(l))).toBe(true);
  });
});

// PER-BEING CONNECTION ROUTING (operator 2026-08-30, multi-connection Beeper): bridgeOf is an
// OPTIONAL (being) => Bridge selector — a node wired to more than one Beeper account runs a
// being's OWN limbs (react/reply/media/edit) against ITS OWN bridge. `bridge` stays REQUIRED
// and is the fallback: absent bridgeOf, or bridgeOf(being) returning nullish, is byte-identical
// to every test above this block (which pass only `bridge`).
describe('createReplyActions.execute — bridgeOf: per-being connection routing (multi-connection Beeper)', () => {
  it('bridgeOf present: react/reply each hit the BEING\'s OWN bridge — no cross-talk', async () => {
    const mainBridge = fakeBridge();
    const rodzBridge = fakeBridge();
    const bridgeOf = (being) => (being === 'rodz' ? rodzBridge : null);   // null for e → falls back to the default `bridge`
    const a = createReplyActions({ bridge: mainBridge, bridgeOf, peerMouth: MOUTH_HOLDS, bodyEmojiOf: () => '🐶', labelOf: (b) => b, resolveConvDir: async () => null, onLog: () => {} });

    await a.execute(a.parse('/react #7 🔥', EV).run, [], EV, { being: 'e' });
    await a.execute(a.parse('/reply #9 hola', EV).run, [], EV, { being: 'rodz' });

    expect(mainBridge.calls.react).toEqual([{ chat: EV.chatId, id: '7', emoji: '🔥' }]);
    expect(mainBridge.calls.send).toEqual([]);           // egpt's /reply never landed here
    expect(rodzBridge.calls.react).toEqual([]);           // rodz's bridge never saw egpt's /react
    expect(rodzBridge.calls.send).toEqual([{ chat: EV.chatId, text: 'hola', opts: { replyTo: '9', bodyEmoji: '🐶', label: 'rodz', persona: 'rodz' } }]);
  });

  it('bridgeOf absent or nullish for a being: falls back to the default `bridge`, never throws', async () => {
    const b = fakeBridge();
    const a = createReplyActions({ bridge: b, bridgeOf: () => null, peerMouth: MOUTH_HOLDS, bodyEmojiOf: () => '🐶', labelOf: () => 'e', resolveConvDir: async () => null, onLog: () => {} });
    await a.execute(a.parse('/react #7 🔥', EV).run, [], EV, { being: 'e' });
    expect(b.calls.react).toEqual([{ chat: EV.chatId, id: '7', emoji: '🔥' }]);
  });
});

// A LIMB THE BRIDGE REFUSES BUBBLES UP (operator 2026-10-19, live: "[actions] reply: → #34523 not
// delivered" and nothing else, anywhere): ONE onUndeliverable per lost limb, with the bridge's reason.
describe('createReplyActions.execute — a lost limb is reported once', () => {
  const SIDE = 'FakeRoomId0000000012';
  const EV_SIDE = { chatId: SIDE, surface: 'whatsapp' };
  const refusing = () => fakeBridge({ send: () => null, sendMedia: () => false, sendFailure: () => 'POST → 404 Chat not found' });

  it('REPRODUCE: /reply refused → onUndeliverable ONCE with the chat, the limb and the reason', async () => {
    const calls = [];
    const a = createReplyActions({ bridge: refusing(), peerMouth: MOUTH_HOLDS, onUndeliverable: async (o) => calls.push(o) });
    const { ran } = await a.execute(a.parse('/reply #34523 eso es cierto', EV_SIDE).run, [], EV_SIDE, { being: 'e' });
    expect(ran).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ being: 'e', chatId: SIDE, what: '/reply #34523' });
    expect(calls[0].reason).toMatch(/404 Chat not found/);
  });

  it('/media refused → reported once too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-limb-lost-'));
    writeFileSync(join(dir, 'pic.png'), 'bytes');
    const calls = [];
    const a = createReplyActions({ bridge: refusing(), peerMouth: MOUTH_HOLDS, resolveConvDir: async () => dir, onUndeliverable: async (o) => calls.push(o) });
    await a.execute(a.parse('/media pic.png', EV_SIDE).run, [], EV_SIDE, { being: 'e' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ chatId: SIDE, what: '/media pic.png' });
  });

  it('REPRODUCE (2026-12-20): /media of a file not in the conversation folder → reported once, not only logged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-limb-lost-'));
    const calls = [];
    const a = createReplyActions({ bridge: fakeBridge(), peerMouth: MOUTH_HOLDS, resolveConvDir: async () => dir, onUndeliverable: async (o) => calls.push(o) });
    const { ran } = await a.execute(a.parse('/media nope.patch', EV_SIDE).run, [], EV_SIDE, { being: 'e' });
    expect(ran).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ being: 'e', chatId: SIDE, what: '/media nope.patch' });
    expect(calls[0].reason).toMatch(/file not found "nope\.patch"/);
  });

  it('a limb that lands reports nothing (regression lock)', async () => {
    const calls = [];
    const a = createReplyActions({ bridge: fakeBridge(), peerMouth: MOUTH_HOLDS, onUndeliverable: async (o) => calls.push(o) });
    const { ran } = await a.execute(a.parse('/reply #9 hola', EV_SIDE).run, [], EV_SIDE, { being: 'e' });
    expect(ran).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

// …AND THE CHAT IS PART OF THAT QUESTION (operator 2026-09-11, sharpened 2026-09-12; the /reply
// limb was undeliverable on BOTH nodes from that day until 2026-09-14). `bridgeOf` takes the chat
// since 2026-09-11 — boot's rawBridgeOf answers with the being's MOUTH when there is no chat to
// place, and with the connection that HOLDS the chat when the mouth is another account that cannot
// reach it. THIS call site asked without the chat, so every limb resolved to the mouth while
// ev.chatId named a room only the ear has: resolveChatId missed, the send was DROPPED, ok=false,
// the limb never entered `ran`, no stage-direction was written and the text was simply lost.
//
// Riding the HOLDER is also what makes the message ids line up: ev.chatId, the '#<id>' the model
// emitted (this node's own transcript ids) and the bridge are then all in ONE namespace. With a
// mouth, every limb — /react, /reply, /media and /edit, since 2026-09-16 — acts from the mouth in
// its own room and is told a target by content: a limb from the ear's account is the operator's
// own (tests/mouth-routing.test.mjs §8–§10). With no mouth (every test here) they ride the holder
// exactly as below.
describe('createReplyActions.execute — a limb rides the connection that HOLDS the chat', () => {
  // The live two-account shape at the resolver seam, exactly as boot answers it: a chat in hand
  // ⇒ the connection holding it; no chat ⇒ the being's own mouth.
  const rawBridgeOf = (ear, mouth) => (_being, chatId = null) => (chatId ? ear : mouth);
  const mkTwo = (ear, mouth, over = {}) => createReplyActions({
    bridge: mouth, bridgeOf: rawBridgeOf(ear, mouth), peerMouth: MOUTH_HOLDS,
    bodyEmojiOf: () => '🐶', labelOf: () => 'e', resolveConvDir: async () => null, onLog: () => {}, ...over,
  });

  it("a chat heard on the EAR is answered on the ear — never blindly on the being's own mouth", async () => {
    const ear = fakeBridge(), mouth = fakeBridge();
    const a = mkTwo(ear, mouth);
    const { ran } = await a.execute(a.parse('/reply #9 hola', EV).run, [], EV, { being: 'e' });
    expect(ear.calls.send).toEqual([{ chat: EV.chatId, text: 'hola', opts: { replyTo: '9', bodyEmoji: '🐶', label: 'e', persona: 'e' } }]);
    expect(mouth.calls.send).toEqual([]);          // the mouth has no such room — this is where it was DROPPED
    expect(ran).toHaveLength(1);                   // …so the limb LANDS, and the spine writes its stage-direction
  });

  it('every limb asks the same question — react, media and edit follow the chat too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-limb-chat-'));
    writeFileSync(join(dir, 'pic.png'), 'bytes');
    const ear = fakeBridge({ wasSentByUs: () => true }), mouth = fakeBridge({ wasSentByUs: () => true });
    const a = mkTwo(ear, mouth, { resolveConvDir: async () => dir });
    const { run } = a.parse('/react #7 🔥\n/media pic.png\n/edit #5 fixed', EV);
    const { ran } = await a.execute(run, [], EV, { being: 'e' });
    expect(ran).toHaveLength(3);
    expect(ear.calls.react).toHaveLength(1);
    expect(ear.calls.media).toHaveLength(1);
    expect(ear.calls.edit).toHaveLength(1);
    expect(mouth.calls).toMatchObject({ react: [], media: [], edit: [] });
  });

  it('two /reply limbs in one turn both run, in order, on that same connection', async () => {
    const ear = fakeBridge(), mouth = fakeBridge();
    const a = mkTwo(ear, mouth);
    const { run } = a.parse('/reply #9 primero\n/reply #11 segundo', EV);
    const { ran } = await a.execute(run, [], EV, { being: 'e' });
    expect(ran.map((x) => x.targetId)).toEqual(['9', '11']);
    expect(ear.calls.send.map((s) => [s.opts.replyTo, s.text])).toEqual([['9', 'primero'], ['11', 'segundo']]);
    expect(mouth.calls.send).toEqual([]);
  });

  // THE CONSTRAINT: a node whose ear and mouth are the same connection is untouched — and a
  // resolver that only reads the being (every test above this block, and every one-connection
  // node) simply ignores the second argument and answers exactly as it did.
  it('ear and mouth are the SAME connection: byte-identical — the extra argument is ignored', async () => {
    const only = fakeBridge(), never = fakeBridge();
    const a = createReplyActions({ bridge: never, bridgeOf: (being) => (being === 'e' ? only : null), bodyEmojiOf: () => '🐶', labelOf: () => 'e', resolveConvDir: async () => null, onLog: () => {} });
    await a.execute(a.parse('/reply #9 hola', EV).run, [], EV, { being: 'e' });
    expect(only.calls.send).toEqual([{ chat: EV.chatId, text: 'hola', opts: { replyTo: '9', bodyEmoji: '🐶', label: 'e', persona: 'e' } }]);
    expect(never.calls.send).toEqual([]);
  });
});

// WHATSAPP REJECTS WAV (live 10-12..10-31: every /media of a .wav → 500 MediaRejectedError, on both
// accounts). To a WhatsApp chat a .wav leaves as Opus/ogg, made in a temp dir with the node's ffmpeg.
describe('/media of a .wav to a WhatsApp chat', () => {
  const room = (...names) => { const dir = mkdtempSync(join(tmpdir(), 'egpt-limb-wav-')); for (const n of names) writeFileSync(join(dir, n), 'bytes'); return dir; };
  const capture = () => {
    const b = fakeBridge();
    b.sendMedia = (chat, path, opts) => { b.calls.media.push({ chat, path, opts, there: existsSync(path) }); return true; };
    return b;
  };
  const stub = (seen) => async (ffmpeg, input, output) => { seen.push({ ffmpeg, input, output }); writeFileSync(output, 'ogg'); };
  const mk = (bridge, dir, over = {}) => createReplyActions({ bridge, peerMouth: MOUTH_HOLDS, resolveConvDir: async () => dir, ffmpegCommand: '/opt/ffmpeg', ...over });
  const send = (a, line, ev = EV) => a.execute(a.parse(line, ev).run, [], ev, { being: 'e' });

  it('REPRODUCE: the bridge gets an .ogg made in a temp dir, never the .wav, and the temp file is gone after', async () => {
    const dir = room('saludo.wav');
    const b = capture();
    const seen = [];
    const { ran } = await send(mk(b, dir, { transcode: stub(seen) }), '/media saludo.wav hola');
    expect(b.calls.media).toHaveLength(1);
    const sent = b.calls.media[0];
    expect(sent.path).toMatch(/saludo\.ogg$/);
    expect(sent).toMatchObject({ chat: EV.chatId, there: true, opts: { caption: 'hola' } });
    expect(sent.path.startsWith(dir)).toBe(false);
    expect(existsSync(sent.path)).toBe(false);
    expect(readdirSync(dir)).toEqual(['saludo.wav']);
    expect(seen).toEqual([{ ffmpeg: '/opt/ffmpeg', input: join(dir, 'saludo.wav'), output: sent.path }]);
    expect(ran.map((x) => x.type)).toEqual(['media']);
  });

  it('no ffmpeg_command: nothing is sent, and the log and the loss report say why', async () => {
    const dir = room('saludo.wav');
    const b = capture();
    const logs = [], lost = [];
    const a = mk(b, dir, { ffmpegCommand: undefined, onLog: (m) => logs.push(m), onUndeliverable: async (o) => lost.push(o) });
    const { ran } = await send(a, '/media saludo.wav');
    expect(b.calls.media).toEqual([]);
    expect(ran).toEqual([]);
    expect(logs).toEqual(['media: send failed "saludo.wav" — WhatsApp rejects .wav; no ffmpeg_command to convert it']);
    expect(lost).toEqual([{ being: 'e', chatId: EV.chatId, what: '/media saludo.wav', reason: 'WhatsApp rejects .wav; no ffmpeg_command to convert it' }]);
  });

  it('a failed transcode: nothing is sent, ffmpeg\'s reason is logged, and no temp file is left', async () => {
    const dir = room('saludo.wav');
    const b = capture();
    const logs = [];
    let made = null;
    const transcode = async (_f, _i, output) => {
      made = output;
      writeFileSync(output, 'partial');
      throw Object.assign(new Error('Command failed: ffmpeg …'), { stderr: 'saludo.wav: Invalid data found when processing input\n' });
    };
    const { ran } = await send(mk(b, dir, { transcode, onLog: (m) => logs.push(m) }), '/media saludo.wav');
    expect(b.calls.media).toEqual([]);
    expect(ran).toEqual([]);
    expect(logs).toEqual(['media: send failed "saludo.wav" — WhatsApp rejects .wav; could not convert it: saludo.wav: Invalid data found when processing input']);
    expect(existsSync(made)).toBe(false);
  });

  it('.ogg, .mp3, .m4a, images, video and pdf go through unchanged, with no transcode', async () => {
    const names = ['a.ogg', 'b.mp3', 'c.m4a', 'd.png', 'e.jpg', 'f.mp4', 'g.pdf'];
    const dir = room(...names);
    const b = capture();
    const seen = [];
    const a = mk(b, dir, { transcode: stub(seen) });
    for (const n of names) await send(a, `/media ${n}`);
    expect(seen).toEqual([]);
    expect(b.calls.media.map((m) => m.path)).toEqual(names.map((n) => join(dir, n)));
  });

  it('a .wav to a Telegram chat goes as it is (the rejection is WhatsApp\'s)', async () => {
    const dir = room('saludo.wav');
    const b = capture();
    const seen = [];
    const tg = { ...EV, surface: 'telegram' };
    await send(mk(b, dir, { transcode: stub(seen) }), '/media saludo.wav', tg);
    expect(seen).toEqual([]);
    expect(b.calls.media.map((m) => m.path)).toEqual([join(dir, 'saludo.wav')]);
  });
});

// A being names a message by its SHOWN id (#mmdd-hhmmss); the reply quotes it by its platform id.
describe('redundant /reply at the quoted message, named by its shown id', () => {
  const ev = { ...EV, msgId: '141383' };
  const resolve = (chat, id) => (chat === EV.chatId && id === '1216-212526' ? '141383' : id);
  const mk = () => createReplyActions({ bridge: {}, resolveMsgId: resolve });

  it('demotes to prose, no limb runs', () => {
    const { prose, run } = mk().parse('/reply #1216-212526 hola', ev, { quotedId: '141383' });
    expect(run).toHaveLength(0);
    expect(prose).toBe('hola');
  });

  it('the stream shows the text, not the command', () => {
    expect(mk().partialProse('/reply #1216-212526 hola', ev, { quotedId: '141383' })).toBe('hola');
  });

  it('a shown id of another message still runs', () => {
    const { run } = mk().parse('/reply #1216-999999 hola', ev, { quotedId: '141383' });
    expect(run).toHaveLength(1);
  });
});
