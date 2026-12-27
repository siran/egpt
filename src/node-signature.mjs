// node-signature.mjs — which node committed a message to a surface, encoded in invisible characters.
// Imports nothing from the project: persona-wrap, spine/identity and bridges/beeper share this one frame.
//
// Frame: U+E0001 + the text in Unicode TAG characters (U+E0000 + ASCII) + U+E007F. The interior is `<node>`,
// or `<node>/<being>` when a being speaks ('/' is in neither name grammar; '.' is, in the opposite order).
// The TAGS block survives Beeper byte for byte and is not eaten by String.trim() (U+FEFF would be).
const TAG_BASE = 0xE0000;
const TAG_BEGIN = '\u{E0001}';    // TAG LANGUAGE — the opener
const TAG_CANCEL = '\u{E007F}';   // CANCEL TAG — the terminator
// the interior is printable tag characters only, so the terminator is never eaten
const FRAME_SOURCE = '\u{E0001}[\u{E0020}-\u{E007E}]*\u{E007F}';
const FRAME_G = new RegExp(FRAME_SOURCE, 'gu');
const BEING_SEP = '/';                            // `<node>/<being>` — see the header for why '/'

// The frame for `node` (and `being`), or '' without a node name (boot is where that is fatal). Non-ASCII
// characters are dropped.
export function encodeNodeSignature(node, being = null) {
  const name = String(node ?? '').trim();
  const who = String(being ?? '').trim();
  let out = '';
  for (const ch of (name && who ? `${name}${BEING_SEP}${who}` : name)) {
    const c = ch.codePointAt(0);
    if (c >= 0x20 && c <= 0x7E) out += String.fromCodePoint(TAG_BASE + c);
  }
  return out ? `${TAG_BEGIN}${out}${TAG_CANCEL}` : '';
}

const interiorOf = (frame) => {
  let out = '';
  for (const ch of frame.slice(TAG_BEGIN.length, -TAG_CANCEL.length)) out += String.fromCodePoint(ch.codePointAt(0) - TAG_BASE);
  return out;
};

// The interior of the text's SIGNATURE (`kg` or `kg/egpt`), or null. A signature is exactly ONE node frame,
// appended last, followed only by the canary frame and whitespace: two frames, or words after one, mean a
// person pasted signed lines. Limit: a message that is only, or ends with, one pasted line reads as signed.
function frameInterior(text) {
  const t = String(text ?? '');
  const frames = [...t.matchAll(FRAME_G)].map((m) => ({ at: m.index, end: m.index + m[0].length, interior: interiorOf(m[0]) }));
  const nodes = frames.filter((f) => !f.interior.startsWith(CANARY_LEAD));
  if (nodes.length !== 1) return null;
  const rest = t.slice(nodes[0].end).replace(FRAME_G, (m) => (interiorOf(m).startsWith(CANARY_LEAD) ? '' : m));
  return rest.trim() === '' ? nodes[0].interior : null;
}

// the node name, or null
export function decodeNodeSignature(text) {
  return frameInterior(text)?.split(BEING_SEP)[0] || null;
}

// the being key, or null (node-only frame or no signature)
export function decodeBeingSignature(text) {
  const s = frameInterior(text);
  const i = s ? s.indexOf(BEING_SEP) : -1;
  return i >= 0 ? (s.slice(i + 1) || null) : null;
}

// Was this committed to a surface by a spine? Presence of the signature is the test, whatever the name
// decodes to. An RGI emoji tag sequence (🏴 flags) shares the terminator but has no opener, so it stays human.
export function hasNodeSignature(text) {
  return frameInterior(text) != null;
}

// removes EVERY frame, so no invisible byte reaches a prompt
export function stripNodeSignature(text) {
  return String(text ?? '').replace(FRAME_G, '');
}

// every frame → a legible `<node>`, for the record
export function renderNodeSignature(text) {
  return String(text ?? '').replace(FRAME_G, (frame) => {
    const node = decodeNodeSignature(frame);
    return node ? `<${node}>` : '';
  });
}

// THE CANARY: a second frame on a side group's opener, telling the other node how to hold the same group
// (commands.postOpener, linkSideGroup): '/<group> <origin> <kind> <transcript>'. group = the primary
// account's id for it; origin = the conversation it came from; kind = join | split | automatic; transcript =
// the alias's transcript key, URI-encoded (join/automatic). Shorter forms '/<group>' and '/<group> <origin>'
// are still read. The leading '/' never starts a node name, so node decoding ignores this frame.
const CANARY_LEAD = '/';
// The canary frame for `{ group, origin, kind, transcript }` (or a plain group string); '' with no group.
export function encodeChatCanary(canary) {
  const c = canary && typeof canary === 'object' ? canary : { group: canary };
  const group = String(c.group ?? '').trim();
  if (!group) return '';
  const fields = c.origin ? [group, c.origin, c.kind ?? 'automatic', ...(c.transcript ? [encodeURIComponent(c.transcript)] : [])] : [group];
  let out = '';
  for (const ch of `${CANARY_LEAD}${fields.join(' ')}`) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7E) out += String.fromCodePoint(TAG_BASE + code);
  }
  return `${TAG_BEGIN}${out}${TAG_CANCEL}`;
}
const uriDecoded = (s) => { try { return s ? decodeURIComponent(s) : null; } catch { return null; } };
// { group, origin, kind, transcript } from the canary frame in `text` (absent fields null), or null.
export function decodeChatCanary(text) {
  for (const f of String(text ?? '').match(FRAME_G) ?? []) {
    let interior = '';
    for (const ch of f.slice(TAG_BEGIN.length, -TAG_CANCEL.length)) interior += String.fromCodePoint(ch.codePointAt(0) - TAG_BASE);
    if (!interior.startsWith(CANARY_LEAD)) continue;
    const [group, origin, kind, fourth] = interior.slice(CANARY_LEAD.length).split(' ');
    if (!group) return null;
    return { group, origin: origin || null, kind: kind || (origin ? 'automatic' : null), transcript: uriDecoded(fourth) };
  }
  return null;
}

// Strips a trailing rendered `<node>` marker, for readers of a transcript (by then the frame is already
// legible). Anchored to the end so a `<word>` earlier in the message stays.
const RENDERED_TRAILING = /\s*<[^<>\s]+>\s*$/;
export function stripRenderedNodeSignature(text) {
  return String(text ?? '').replace(RENDERED_TRAILING, '');
}
