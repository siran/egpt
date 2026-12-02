// persona-wrap.mjs — the ONE definition of the persona stamp + concentric signature wrap,
// shared by every surface port (beeper-port, shell-port). Extracted from beeper-port
// (operator 2026-07-25: "the bridge must have ONE path") so the operator SHELL renders a
// persona reply through the EXACT same machinery Beeper does — no shell-specific copy.
//
// personaStamp — the bridge-ENFORCED persona identifier: body_emoji + the agent's name as
// the FIRST LINE, then the reply below — "🐶 egpt\n<reply>". A leading model-written
// self-label ("egpt:") is stripped first so the identifier is the bridge's, not the model's.
// No body_emoji (system sends) → text passes through untouched; body_emoji with no label
// (echo sends) → inline emoji only, no header line.
//
// makeWrapPersona — wrap what a spine emits concentrically: outer bridge layer (per-node,
// bridgeSignatureOpen/Close, above), inner layer (per-message: the being's agent signature on a
// persona reply, the transcription frame on a 👂 echo — from o.agentSig*), around the stamped
// core. The bridge layer is UNCONDITIONAL (operator 2026-07-25: "all messages coming out from a
// spine to any surface are signed. period."). SIGNING IS A PROPERTY OF THE SEND, not of whether
// this module wrote an identity line: the old `bodyEmoji && label` gate made "sign it" and
// "stamp it" one switch, so a node could not sign a body it had not stamped — exactly the mesh
// nugget case (a remote being's reply, relayed home) and exactly the 👂 echo case (which had to
// grow its OWN copy of the wrap in beeper.mjs to get signed at all). The persona STAMP stays
// conditional (there is an identity to stamp, or there isn't); with every slot empty the wrap is
// still byte-identical to the bare core, so a node that configures no signature is unchanged.
//
// It is a property of the SEND, therefore of EVERY frame — including the transient ones (operator
// 2026-07-26: "bridge must sign. always. structurally." / "it should also sign 'thinking... 💸|🌉'").
// A stream's ⏳ placeholder and its intermediate edits are real messages, live on the surface and
// ingestible by a co-account peer for the whole duration of a turn; both ports used to send them
// bare-stamped and wrap only the settled frame, so "a bridge always signs" was false for exactly
// as long as anyone was watching. Every port now renders EVERY outbound text through this one
// function. Signing is IDEMPOTENT by construction, not by inspection: each frame is built from the
// raw core, never from the previous frame, so replacing a signed frame with the next one can never
// stack "💸 💸 💸".
import { applyLayers } from './signature-layers.mjs';
// The STRUCTURAL layer (operator 2026-07-26: "there's a structural invisible and a visible pre and
// post signature … the visible one are prescindable, there are only for human purviews"). The
// invisible tag-encoded node id is what actually IDENTIFIES the node; the bridge_signature_*
// strings above it are decoration a human reads. ONE codec, shared with the inbound decode
// (spine/identity.mjs) and the bridge's compare key (beeper.mjs normEchoText).
import { encodeNodeSignature, stripNodeSignature, encodeChatCanary } from '../node-signature.mjs';
// parseMesh — the SAME envelope test the spine applies inbound (mesh.isEnvelope), reused here so
// there is one definition of "this is relay traffic, not chat". See isMeshEnvelope below.
import { parseMesh } from '../mesh/relay.mjs';
import { stripInvisible } from '../invisible.mjs';

const _escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function personaStamp(bodyEmoji, label, text) {
  if (!bodyEmoji) return text;
  if (!label) return `${bodyEmoji} ${text}`;   // body_emoji only (system/echo sends) → inline, no header line
  const clean = String(text).replace(new RegExp(`^\\s*${_escapeRe(label)}\\s*[:：]\\s*`, 'i'), '');
  return `${bodyEmoji} ${label}: ${clean}`;      // persona header: "🐶 egpt:" then the reply, one line
}

// The stamp personaStamp writes, as a reader finds it at the head of a post: "<body_emoji> <label>: ".
// Read by stop-guard (repetition) and the router (addressing). NARROW ON PURPOSE: the leading glyph
// must be non-letter/non-digit and the label a single bare word, so ordinary prose ("nota: mañana",
// "Juan: dijo que sí") keeps its prefix.
export const BEING_STAMP = /^\s*[^\p{L}\p{N}\s]{1,4}\s+[\p{L}\p{N}_-]{1,24}\s*[:：]\s*/u;

// The being whose stamp ("<emoji> <name>:") is earliest in `text`, at a word start; null when none.
// `beings`: [{ being, bodyEmoji, label }]. How a surface with no invisible frame (Telegram) names the author.
export function stampedBeing(text, beings = []) {
  const s = stripInvisible(text);
  let best = null, at = Infinity;
  for (const b of beings ?? []) {
    if (!b?.bodyEmoji || !b?.label) continue;
    const stamp = stripInvisible(`${b.bodyEmoji} ${b.label}:`);
    for (let i = s.indexOf(stamp); i >= 0 && i < at; i = s.indexOf(stamp, i + 1)) {
      if (i === 0 || /\s/.test(s[i - 1])) { best = b.being; at = i; break; }
    }
  }
  return best;
}

// A mesh ENVELOPE is TRANSPORT, not a message to a surface — the one thing the "period" does not
// cover. Its signature already travels INSIDE the fence (the responder renders the nugget through
// THIS wrap before encodeMesh, mesh.mjs renderReply), and signing the envelope again on the way out
// would break the wire format outright: parseMesh trusts the TRAILING run of provenance lines, so a
// close line appended below the tail makes the envelope unrecognisable and the mesh goes deaf.
// Recognition is the spine's own inbound rule (mesh.isEnvelope = parseMesh != null), narrowed to the
// intact fenced form encodeMesh emits so ordinary prose that happens to end in "by: …" is still signed.
const isMeshEnvelope = (t) => {
  const s = String(t ?? '').trim();
  return s.startsWith('```') && s.endsWith('```') && parseMesh(s) != null;
};

/**
 * @param {{ bridgeSignatureOpen?: string, bridgeSignatureClose?: string, nodeName?: string }} [cfg]
 *   the per-NODE layers. `nodeName` is the STRUCTURAL one — tag-encoded and appended invisibly to
 *   every frame; bridgeSignature* are the OPTIONAL visible ones. All default empty → byte-identical
 *   to a bare stamp (boot, not this module, is where a missing node_name is fatal).
 * @returns {(o: object, text: string) => string}  wrapPersona(o, text): stamps the core (when there
 *   is an identity to stamp), then wraps [bridge, inner] concentrically and appends the structural
 *   node id — ALWAYS, except around a mesh envelope. `o` carries bodyEmoji, label, the inner
 *   agentSigOpen/agentSigClose, and `persona`: the key of the being speaking, if one is.
 */
// plainOf(persona) (2026-10-15): true for a PUBLIC being (agents.<name>.public) — its sends carry
// the text alone: no stamp, no visible layers, only the invisible structural frame.
// visibleOnly (2026-10-24, a surface that reads hidden text as spam: Telegram): no structural frame
// at all, and every invisible character is stripped from the frame (invisible.mjs).
// bare (2026-12-01, a surface that shows the speaking being itself: the app): the core alone, visible
// characters only — no stamp, no visible layers, no frame.
export function makeWrapPersona({ bridgeSignatureOpen = '', bridgeSignatureClose = '', nodeName = '', plainOf = () => false, visibleOnly = false, bare = false } = {}) {
  if (bare) return (o, text) => stripInvisible(text);
  const frame = (being, canary) => (visibleOnly ? '' : encodeNodeSignature(nodeName, being) + (canary ? encodeChatCanary(canary) : ''));
  const wrap = (o, text) => {
    // Nothing to sign is not a message: an empty body (the mesh origin mirror opens its stream
    // with '') must stay empty, never become a signature with no content under it.
    if (!String(text ?? '').trim()) return text;
    if (o.persona && plainOf(o.persona) === true) return stripNodeSignature(text) + frame(o.persona);
    const core = personaStamp(o.bodyEmoji, o.label, text);
    if (isMeshEnvelope(core)) return core;        // transport, not a surface send → never signed
    // skipSignature (operator 2026-10-04, the /send relay) — post back AS THE OPERATOR with NO node
    // signature: no visible bridge_signature_close AND no invisible node tag. The persona STAMP still
    // applies (it is in `core`); only the SIGNATURE is skipped. stripNodeSignature so a body that
    // already carried a tag (a relayed, pre-signed line) comes out clean. Echo-dedup is id-based
    // (beeper.mjs _sentIds, keyed chat|id), never the signature, so an unsigned send still dedups
    // exactly like a signed one — this changes only what the surface shows.
    if (o.skipSignature) return stripNodeSignature(core);
    const wrapped = applyLayers(core, [
      { open: bridgeSignatureOpen, close: bridgeSignatureClose },
      { open: o.agentSigOpen ?? '', close: o.agentSigClose ?? '' },
    ]);
    // EXACTLY ONE marker, by construction rather than by inspection: strip whatever the body
    // arrived carrying, then append THIS node's. Idempotence already held for the stream (each
    // frame is built from the raw core), but a body can be signed BEFORE it reaches here — a
    // relayed mesh nugget was wrapped on the responder node. The frame belongs to whichever spine
    // commits it to the surface, so that older marker is replaced, never stacked. Appended
    // (not prepended) so the leading edge stays exactly as before: the 👂 observe-cancel query
    // and the persona stamp both read the START of a message.
    // The being speaking rides the same frame (`<node>/<being>`, operator 2026-09-16), so a
    // quote-reply to this message names its author structurally (bridges/beeper.mjs
    // replyToBeing). `o.persona` is the being key the reply train already hands the stream
    // (src/spine/sender.mjs `tag`); a send with none keeps the node-only frame.
    // `o.canary` (a side group's opener): the group's ids (commands.postOpener), a second frame after the node one.
    return stripNodeSignature(wrapped) + frame(o.persona, o.canary);
  };
  return visibleOnly ? (o, text) => stripInvisible(wrap(o, stripInvisible(text))) : wrap;
}
