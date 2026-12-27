// persona-wrap.mjs — the persona stamp and concentric signature wrap, shared by every port.
//
// personaStamp: "<body_emoji> <label>: <reply>", dropping a model-written leading "label:". No
// body_emoji: text unchanged; no label: emoji inline.
//
// makeWrapPersona: bridge layer (per node) outside, inner layer (agent signature or 👂 frame) inside,
// around the stamped core. Every outbound text is signed, stream placeholders and edits too. Each
// frame is built from the raw core, so signatures never stack.
import { applyLayers } from './signature-layers.mjs';
// The invisible tag-encoded node id is what identifies the node; bridge_signature_* are for humans.
import { encodeNodeSignature, stripNodeSignature, encodeChatCanary } from '../node-signature.mjs';
import { parseMesh } from '../mesh/relay.mjs';
import { stripInvisible } from '../invisible.mjs';

const _escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function personaStamp(bodyEmoji, label, text) {
  if (!bodyEmoji) return text;
  if (!label) return `${bodyEmoji} ${text}`;   // emoji only, no label
  const clean = String(text).replace(new RegExp(`^\\s*${_escapeRe(label)}\\s*[:：]\\s*`, 'i'), '');
  return `${bodyEmoji} ${label}: ${clean}`;
}

// The stamp as read at the head of a post (stop-guard, router). Narrow: the glyph is non-letter and
// non-digit and the label one word, so prose like "nota: mañana" keeps its prefix.
export const BEING_STAMP = /^\s*[^\p{L}\p{N}\s]{1,4}\s+[\p{L}\p{N}_-]{1,24}\s*[:：]\s*/u;

// The being whose stamp is earliest in `text`, at a word start, or null: how a surface with no
// invisible frame (Telegram) names the author. `beings`: [{ being, bodyEmoji, label }].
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

// A mesh envelope is transport and is never signed: it carries its signature inside the fence, and
// a line after the tail would stop parseMesh recognising it. Only the fenced form counts.
const isMeshEnvelope = (t) => {
  const s = String(t ?? '').trim();
  return s.startsWith('```') && s.endsWith('```') && parseMesh(s) != null;
};

/**
 * @param {object} [cfg]  { bridgeSignatureOpen, bridgeSignatureClose, nodeName, plainOf, visibleOnly, bare }.
 *   nodeName is appended invisibly; bridge signatures are visible and optional. plainOf(persona):
 *   a public being sends the text and frame only. visibleOnly (Telegram): no invisible characters.
 *   bare (the app): the core alone.
 * @returns {(o: object, text: string) => string}  o: bodyEmoji, label, agentSigOpen/Close, persona
 *   (the speaking being's key), canary, skipSignature. A mesh envelope is returned unsigned.
 */
export function makeWrapPersona({ bridgeSignatureOpen = '', bridgeSignatureClose = '', nodeName = '', plainOf = () => false, visibleOnly = false, bare = false } = {}) {
  if (bare) return (o, text) => stripInvisible(text);
  const frame = (being, canary) => (visibleOnly ? '' : encodeNodeSignature(nodeName, being) + (canary ? encodeChatCanary(canary) : ''));
  const wrap = (o, text) => {
    // An empty body stays empty (the mesh mirror opens its stream with '').
    if (!String(text ?? '').trim()) return text;
    if (o.persona && plainOf(o.persona) === true) return stripNodeSignature(text) + frame(o.persona);
    const core = personaStamp(o.bodyEmoji, o.label, text);
    if (isMeshEnvelope(core)) return core;        // transport, never signed
    // skipSignature (/send, posting as the operator): stamp kept, no signature visible or invisible.
    // Echo dedup is by id, so it is unaffected.
    if (o.skipSignature) return stripNodeSignature(core);
    const wrapped = applyLayers(core, [
      { open: bridgeSignatureOpen, close: bridgeSignatureClose },
      { open: o.agentSigOpen ?? '', close: o.agentSigClose ?? '' },
    ]);
    // Exactly one marker: a body signed elsewhere (a relayed nugget) is re-signed by the node that
    // posts it. Appended, so the stamp stays at the start. It names the being (`<node>/<being>`) for
    // quote-replies (beeper.mjs replyToBeing). `canary`: a side group's ids, a second frame.
    return stripNodeSignature(wrapped) + frame(o.persona, o.canary);
  };
  return visibleOnly ? (o, text) => stripInvisible(wrap(o, stripInvisible(text))) : wrap;
}
