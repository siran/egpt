// persona-wrap.test.mjs — the SHARED persona stamp + concentric wrap (operator 2026-07-25).
// Extracted from beeper-port so both surface ports (beeper, shell) render a persona reply
// through ONE definition. These assertions are ported from the beeper-port wrap tests: the
// shared module must behave identically to the code beeper-port carried before the move.
import { describe, it, expect } from 'vitest';
import { personaStamp, makeWrapPersona, stampedBeing } from '../src/bridges/persona-wrap.mjs';
import { hasNodeSignature, encodeNodeSignature, encodeChatCanary } from '../src/node-signature.mjs';
import { encodeMesh, parseMesh } from '../src/mesh/relay.mjs';

describe('personaStamp — the bridge-enforced persona identifier', () => {
  it('no body_emoji → text passes through untouched (system sends)', () => {
    expect(personaStamp(undefined, 'egpt', 'hola')).toBe('hola');
    expect(personaStamp('', 'egpt', 'hola')).toBe('hola');
  });

  it('body_emoji but no label → inline emoji only, no header line (echo sends)', () => {
    expect(personaStamp('🐶', null, 'hola')).toBe('🐶 hola');
  });

  it('body_emoji + label → two-line persona header, and a model self-label is stripped', () => {
    expect(personaStamp('🐶', 'egpt', 'Aquí estoy')).toBe('🐶 egpt: Aquí estoy');
    expect(personaStamp('🐶', 'egpt', 'egpt: Aquí estoy')).toBe('🐶 egpt: Aquí estoy');   // self-label stripped
  });
});

describe('makeWrapPersona — concentric [bridge, agent] wrap around the stamped core', () => {
  it('all slots empty → byte-identical to the bare stamp (regression lock)', () => {
    const wrap = makeWrapPersona({});
    expect(wrap({ bodyEmoji: '🐶', label: 'egpt' }, 'Hola')).toBe('🐶 egpt: Hola');
  });

  it('bridge + agent both set → bridge_open, agent_open, CORE, agent_close, bridge_close', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' });
    const out = wrap({ bodyEmoji: '🐶', label: 'egpt', agentSigOpen: '— e —', agentSigClose: '~ e' }, 'Hola mundo');
    expect(out).toBe('🌉kg — e — 🐶 egpt: Hola mundo ~ e 💸');
  });

  it('agent layer alone (bridge empty) wraps just the inner layer', () => {
    const wrap = makeWrapPersona({});
    expect(wrap({ bodyEmoji: '🐶', label: 'egpt', agentSigOpen: 'A_open', agentSigClose: 'A_close' }, 'Hola'))
      .toBe('A_open 🐶 egpt: Hola A_close');
  });

  it('bridge layer alone (agent empty) wraps just the outer layer', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: 'B_open', bridgeSignatureClose: 'B_close' });
    expect(wrap({ bodyEmoji: '🐶', label: 'egpt' }, 'Hola')).toBe('B_open 🐶 egpt: Hola B_close');
  });

  // THE PERIOD (operator 2026-07-25: "all messages coming out from a spine to any surface are
  // signed. period."). Was: "no full persona header (plain/auto) → no stamp, no layers". That gate
  // made "sign it" and "stamp it" ONE switch, so a node could not sign a body it had not stamped —
  // the mesh nugget (a remote being's reply) and the 👂 echo both fell through it, and the echo grew
  // its own private copy of the wrap in beeper.mjs to get signed at all. Signing is a property of
  // the SEND; only the persona STAMP still depends on there being an identity to stamp.
  it('a plain/auto send carries the node bridge layer — signing does NOT depend on a persona header', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸' });
    expect(wrap({}, 'Hey, all good')).toBe('🌉 Hey, all good 💸');   // no stamp (nothing to stamp) — but signed
  });

  it('with every slot empty a plain send is still byte-identical to the bare text (unsigned node unchanged)', () => {
    expect(makeWrapPersona({})({}, 'Hey, all good')).toBe('Hey, all good');
  });

  // C13 (2026-07-26): now that EVERY frame signs — including a stream's opener — an EMPTY opener
  // must not become a signature with no message under it. The mesh origin mirror opens its stream
  // with '' (mesh.mjs openOriginStream) and rides an already-posted placeholder; that empty frame
  // has to stay empty on both ports.
  it('an empty body is not a message — nothing to sign, passed through untouched', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' });
    expect(wrap({}, '')).toBe('');
    expect(wrap({ bodyEmoji: '🐶', label: 'egpt' }, '   ')).toBe('   ');
  });

  // The stream frames REPLACE one another (a Beeper edit, a shell live-line swap). Each is built
  // from the RAW core, never from the previous frame, so a hundred frames cannot stack "💸 💸 💸".
  it('signing is idempotent by construction — re-signing successive frames never accumulates', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '💸' });
    const frames = ['H ⏳', 'Hola ⏳', 'Hola mundo ⏳', 'Hola mundo'].map((t) => wrap({ bodyEmoji: '🐶', label: 'egpt' }, t));
    for (const f of frames) {
      expect(f.split('🌉kg').length - 1).toBe(1);
      expect(f.split('💸').length - 1).toBe(1);
    }
    expect(frames.at(-1)).toBe('🌉kg 🐶 egpt: Hola mundo 💸');
  });

  // THE 👂 ECHO through the ONE path (operator 2026-07-25). beeper.mjs used to apply
  // applyLayers([bridge, transcription]) ITSELF (`withEchoLayers`, now deleted) because this wrap
  // refused a core with no persona header. The echo core arrives already carrying its 👂 marker, so
  // personaStamp adds nothing; the layers are the same two, in the same order — the render is
  // byte-identical to the deleted copy (tests/beeper-bridge.test.mjs locks the live beeper output).
  it('a 👂 echo core (no persona header) renders through the SHARED wrap: bridge outside, transcription inside', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: 'BO', bridgeSignatureClose: 'BC' });
    expect(wrap({ agentSigOpen: 'TO', agentSigClose: 'TC' }, '👂 hola')).toBe('BO TO 👂 hola TC BC');
  });
});

// skipSignature (operator 2026-10-04, the /send relay) — ONE send posts back AS THE OPERATOR and
// carries NO node signature: no visible bridge_signature_close (🏰) AND no invisible node tag. The
// persona STAMP (if any) still applies — only the SIGNATURE is skipped — and a stray tag already in
// the body is stripped, so the output is guaranteed clean. Echo-dedup is id-based (beeper.mjs
// _sentIds, keyed chat|id), NEVER the signature, so an unsigned send still dedups exactly like a
// signed one; this flag changes only what the SURFACE shows, never how the node recognises its echo.
describe('makeWrapPersona — skipSignature posts unsigned (the /send relay back to the operator)', () => {
  it('REPRODUCE-FIRST: skipSignature:true → no visible 🏰 AND no invisible node tag; a bare body comes out verbatim', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '🏰', nodeName: 'kg' });
    const out = wrap({ skipSignature: true }, 'la respuesta elegida');
    expect(out).toBe('la respuesta elegida');          // no 🌉kg open, no 🏰 close
    expect(out).not.toMatch(/🏰/);
    expect(hasNodeSignature(out)).toBe(false);          // …and no invisible node-tag chars either
  });

  it('a persona-stamped body keeps its stamp but loses the signature under skipSignature', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '🏰', nodeName: 'kg' });
    const out = wrap({ bodyEmoji: '🐶', label: 'egpt', skipSignature: true }, 'hola');
    expect(out).toBe('🐶 egpt: hola');                  // stamp stays, signature gone
    expect(hasNodeSignature(out)).toBe(false);
  });

  it('a body that ALREADY carries an invisible tag is stripped clean under skipSignature (no stray tag survives)', () => {
    const alreadySigned = makeWrapPersona({ nodeName: 'kg' })({}, 'relayed line');   // carries the kg tag
    expect(hasNodeSignature(alreadySigned)).toBe(true);
    const out = makeWrapPersona({ bridgeSignatureClose: '🏰', nodeName: 'kg' })({ skipSignature: true }, alreadySigned);
    expect(out).toBe('relayed line');
    expect(hasNodeSignature(out)).toBe(false);
  });

  it('CONTRAST: the SAME wrap WITHOUT skipSignature still signs — visible 🏰 close AND invisible node tag', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '🏰', nodeName: 'kg' });
    const out = wrap({}, 'la respuesta elegida');
    expect(out).toMatch(/🏰/);
    expect(hasNodeSignature(out)).toBe(true);
  });
});

// TRANSPORT IS NOT A SURFACE — the ONE thing the "period" does not cover. A mesh envelope posted
// into a relay channel is spine→spine: its signature already rides INSIDE the fence (the responder
// renders the nugget through this wrap before encodeMesh), and a close line appended BELOW the
// provenance tail would make parseMesh stop recognising the envelope — the mesh would go deaf.
describe('makeWrapPersona — a mesh envelope is transport, never signed', () => {
  it('an encoded envelope passes through VERBATIM and still parses', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '🌉' });
    const env = encodeMesh({ by: 'don.do', body: '🤝 Yep, still here', re: 'HFM.kg', post_id: 'p1', done: true });
    expect(wrap({}, env)).toBe(env);                                  // byte-identical — nothing added
    expect(parseMesh(wrap({}, env))).toMatchObject({ by: 'don.do', done: true });
  });

  it('ordinary prose that merely ENDS in a provenance-looking line is still signed (the fence is required)', () => {
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉kg', bridgeSignatureClose: '🌉' });
    expect(wrap({}, 'shipping it\nby: An')).toBe('🌉kg shipping it\nby: An 🌉');
  });
});


// visibleOnly (2026-10-24): the option a surface that takes no hidden text (Telegram) sets on THIS wrap.
describe('makeWrapPersona — visibleOnly: no structural frame, no invisible character', () => {
  const layers = { bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', nodeName: 'EDW' };
  const ed = { persona: 'ed', bodyEmoji: '🦉', label: 'ED' };

  it('the stamp and the visible layers stay; the frame, the canary and the being\'s own hidden characters go', () => {
    const wrap = makeWrapPersona({ ...layers, visibleOnly: true });
    expect(wrap({ ...ed, canary: { group: 'g', origin: 'o' } }, 'hola\u200B ❤️‍🔥\uFEFF')).toBe('🌉 🦉 ED: hola ❤️‍🔥 💸');
    expect(wrap({}, `relayed${encodeNodeSignature('kg', 'e')}`)).toBe('🌉 relayed 💸');
    expect(wrap({ skipSignature: true }, 'as the operator\u2060')).toBe('as the operator');
    expect(wrap({}, '\u200B')).toBe('');
  });

  it('a public being: the text alone, no frame', () => {
    const wrap = makeWrapPersona({ ...layers, plainOf: (b) => b === 'pub', visibleOnly: true });
    expect(wrap({ persona: 'pub' }, 'hi\u200C there')).toBe('hi there');
  });

  it('REGRESSION LOCK (Beeper): without visibleOnly the frame, the being and the canary are still appended', () => {
    const wrap = makeWrapPersona(layers);
    expect(wrap({ ...ed, canary: { group: 'g', origin: 'o' } }, 'hola'))
      .toBe(`🌉 🦉 ED: hola 💸${encodeNodeSignature('EDW', 'ed')}${encodeChatCanary({ group: 'g', origin: 'o' })}`);
    expect(makeWrapPersona({ ...layers, plainOf: () => true })({ persona: 'pub' }, 'hi')).toBe(`hi${encodeNodeSignature('EDW', 'pub')}`);
  });
});

// bare (2026-12-01): the option a surface that shows the speaking being itself (the app) sets on THIS wrap.
describe('makeWrapPersona — bare: the core alone', () => {
  const layers = { bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', nodeName: 'EDW' };
  const ed = { persona: 'ed', bodyEmoji: '🦉', label: 'ED', agentSigOpen: '<', agentSigClose: '>' };

  it('no stamp, no visible layers, no frame or canary, no invisible character — for a reply, a status line and a relayed body', () => {
    const wrap = makeWrapPersona({ ...layers, visibleOnly: true, bare: true });
    expect(wrap({ ...ed, canary: { group: 'g', origin: 'o' } }, 'hola​ ❤️‍🔥')).toBe('hola ❤️‍🔥');
    expect(wrap({}, 'st')).toBe('st');
    expect(wrap({}, `relayed${encodeNodeSignature('kg', 'e')}`)).toBe('relayed');
    expect(wrap({ skipSignature: true }, 'as the operator')).toBe('as the operator');
    expect(makeWrapPersona({ ...layers, bare: true, plainOf: () => true })({ persona: 'pub' }, 'hi')).toBe('hi');
  });

  it('REGRESSION LOCK (Telegram, http): visibleOnly alone keeps the stamp and the visible layers', () => {
    expect(makeWrapPersona({ ...layers, visibleOnly: true })(ed, 'hola')).toBe('🌉 < 🦉 ED: hola > 💸');
  });
});

// stampedBeing: who wrote a message, read off the visible stamp personaStamp writes.
describe('stampedBeing — the being named by a visible stamp', () => {
  const beings = [{ being: 'lark', bodyEmoji: '🐦', label: 'Lark' }, { being: 'ed', bodyEmoji: '🦉', label: 'ED' }, { being: 'relay', bodyEmoji: '🐶', label: '' }];

  it('reads the stamp personaStamp writes, inside visible layers; the earliest stamp wins', () => {
    expect(stampedBeing(personaStamp('🦉', 'ED', 'hola'), beings)).toBe('ed');
    const wrap = makeWrapPersona({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', visibleOnly: true });
    expect(stampedBeing(wrap({ bodyEmoji: '🐦', label: 'Lark' }, 'as 🦉 ED: said'), beings)).toBe('lark');
  });

  it('no stamp, a stamp inside a word, another name, or a being with no name → null', () => {
    expect(stampedBeing('📨 status', beings)).toBeNull();
    expect(stampedBeing('x🦉 ED: no', beings)).toBeNull();
    expect(stampedBeing('🦉 Eddy: no', beings)).toBeNull();
    expect(stampedBeing('🐶 hola', beings)).toBeNull();
    expect(stampedBeing('🦉 ED: hi', [])).toBeNull();
  });
});
