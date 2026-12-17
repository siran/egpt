// node-signature.mjs — THE STRUCTURAL NODE ID: which spine committed this frame to a surface,
// encoded in INVISIBLE characters (operator 2026-07-26: "invisible characters are the way to go
// … there's a structural invisible and a visible pre and post signature. spine doesn't boot
// without the invisible ones. the visible one are prescindable, there are only for human purviews
// … oh, yes, the transcript must decode the signature into a <node>").
//
// A LEAF: imports nothing from the project (like sanitize.mjs / text-similarity.mjs), so the
// outbound wrap (bridges/persona-wrap.mjs), the inbound envelope builder (spine/identity.mjs) and
// the bridge's compare-key normalizer (bridges/beeper.mjs) all share ONE definition of the frame.
//
// THE FRAME
//   U+E0001 TAG LANGUAGE  +  the node name, tag-encoded  +  U+E007F CANCEL TAG
// Tag encoding is the Unicode TAGS block's own design: U+E0000 + <ASCII codepoint>, so "kg"
// becomes U+E006B U+E0067 — the name encodes and decodes with arithmetic, no lookup table, and
// the frame is unique per node because node_name already is. The block exists to carry invisible
// metadata beside text (RGI emoji tag sequences use exactly this, terminated by the same
// U+E007F), so nothing renders.
//
// A BEING'S POST NAMES THE BEING TOO (operator 2026-09-16, "make it wake structurally, not by
// reading the body (or maybe using the invisible characters)"): the interior is `<node>/<being>`,
// e.g. `kg/egpt`, so a quote-reply can tell which being wrote the quoted message from the frame
// alone (bridges/beeper.mjs replyToBeing). A line no being speaks (a system line, a `post:` beat,
// a 👂 echo) keeps the node-only frame. THE NODE HALF IS WHAT EVERY EXISTING READER GETS:
// decodeNodeSignature returns the node alone, so renderNodeSignature still writes `<kg>` and
// node-names.mjs fromOtherNode still recognises our own frames; the being is read only by
// decodeBeingSignature. The separator is '/' because it cannot occur in either half: the one name
// grammar here (mesh/names.mjs PART_RE, [a-z0-9][a-z0-9_-]*) admits neither '/' nor '.', and '.'
// is already that grammar's separator with the OPPOSITE order (`<being>.<node>`), so `kg.egpt`
// would read as being `kg` on node `egpt`.
//
// WHY THIS BLOCK. 20 candidate invisible characters were sent through the live Beeper Self chat
// and read back (operator probe, 2026-07-26): 19 of 20 survived byte-for-byte — including TAG
// LANGUAGE U+E0001 and TAG LATIN A U+E0041, the two members of this block that were tested. The
// one casualty was U+0000 NUL, which is independently disqualified (a literal NUL byte once made
// ripgrep silently truncate a source file in this repo). Two rejected alternatives: U+FEFF BOM is
// JavaScript whitespace, so String.prototype.trim() — which htmlToMarkdown and transcriptAppend
// both run — would eat it; ZWSP/ZWNJ/ZWJ runs would need a lookup table to carry a NAME.
//
// The one theoretical collision: a message whose last character is 🏴 U+1F3F4 followed by our
// frame ALMOST forms an RGI emoji tag sequence — but U+E0001 is not a valid member of one, so the
// sequence is invalid and clients render the flag as they already do.
const TAG_BASE = 0xE0000;
const TAG_BEGIN = '\u{E0001}';    // TAG LANGUAGE — the opener
const TAG_CANCEL = '\u{E007F}';   // CANCEL TAG — the terminator
// The whole frame, findable and removable in ONE regex so stripping is total. The interior is the
// tag-encoded printable-ASCII range (U+E0020..U+E007E) only, so the terminator can never be eaten.
const FRAME_SOURCE = '\u{E0001}[\u{E0020}-\u{E007E}]*\u{E007F}';
const FRAME_G = new RegExp(FRAME_SOURCE, 'gu');
const BEING_SEP = '/';                            // `<node>/<being>` — see the header for why '/'

/**
 * The invisible frame for `node`, naming `being` too when one speaks (`<node>/<being>`). '' when
 * there is no node name — the CODEC is tolerant so a directly-constructed port stays byte-identical
 * to before; boot is where a missing node_name is FATAL (src/spine/boot.mjs). Non-ASCII characters
 * are dropped (the tags block encodes ASCII).
 */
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

// The decoded interior of the text's SIGNATURE (`kg`, or `kg/egpt`), or null when it has none.
// A signature is what a spine writes (persona-wrap): exactly ONE node frame, appended LAST, with
// only the canary frame (and whitespace) after it. A text with two node frames, or one that is
// followed by more words, was assembled by a PERSON — a pasted quote of signed lines (operator
// 2026-12-16: "w pls fix" + three copied lines each ending in a frame was read as a being's line
// and got no reaction train) — so it carries no signature, whatever frames it happens to contain.
// KNOWN LIMIT: a message that is nothing but ONE pasted signed line, or ends with one, is
// byte-identical to a real signature, and still reads signed.
function frameInterior(text) {
  const t = String(text ?? '');
  const frames = [...t.matchAll(FRAME_G)].map((m) => ({ at: m.index, end: m.index + m[0].length, interior: interiorOf(m[0]) }));
  const nodes = frames.filter((f) => !f.interior.startsWith(CANARY_LEAD));
  if (nodes.length !== 1) return null;
  const rest = t.slice(nodes[0].end).replace(FRAME_G, (m) => (interiorOf(m).startsWith(CANARY_LEAD) ? '' : m));
  return rest.trim() === '' ? nodes[0].interior : null;
}

/** The node name carried by the signature in `text`, or null when there is none (the ordinary case). */
export function decodeNodeSignature(text) {
  return frameInterior(text)?.split(BEING_SEP)[0] || null;
}

/** The being key carried by the signature in `text`, or null when it names none (a node-only frame, or no signature). */
export function decodeBeingSignature(text) {
  const s = frameInterior(text);
  const i = s ? s.indexOf(BEING_SEP) : -1;
  return i >= 0 ? (s.slice(i + 1) || null) : null;
}

/**
 * Was this text committed to a surface BY A SPINE? PRESENCE of the frame is the whole test — an
 * unknown, empty or garbled node name still means a bridge wrote it, so this never requires a
 * successful decode (decoding is for ATTRIBUTION, this is for PROVENANCE: stop-guard's isHumanTurn).
 * It is the frame, NOT "any invisible character": an RGI emoji tag sequence (🏴 + tag letters +
 * U+E007F — Scotland/Wales/England) lands in this very block and shares our terminator, but has no
 * U+E0001 opener, and a pasted ZWSP/BOM is not in the block at all. Both stay human.
 */
export function hasNodeSignature(text) {
  return frameInterior(text) != null;
}

/** Remove EVERY frame — total, so no invisible byte survives into a prompt. */
export function stripNodeSignature(text) {
  return String(text ?? '').replace(FRAME_G, '');
}

/** Replace every frame with a legible `<node>` — what a human (and the model) reads in the record. */
export function renderNodeSignature(text) {
  return String(text ?? '').replace(FRAME_G, (frame) => {
    const node = decodeNodeSignature(frame);
    return node ? `<${node}>` : '';
  });
}

// ── THE CANARY (a side group's opener, 2026-10-18; kind + transcript 2026-10-19) ──
// A second frame beside the node frame naming everything the other node needs to hold the same group
// (commands.postOpener, commands.linkSideGroup), and by which Rodz's copy names Rodz's own room:
//   '/<group> <origin> <kind> <transcript>'
// group = the primary account's id for it; origin = the conversation it came from; kind = join | split |
// automatic; transcript = the alias's transcript key, URI-encoded (join/automatic only).
// Read back too: '/<group>' (a /join or /split opener before 2026-10-19: no origin, so nothing to link)
// and '/<group> <origin>' (an automatic one). Same TAGS codec; its interior leads with '/', which a
// node name never does, so decodeNodeSignature reads the node frame alone and renderNodeSignature
// erases this one.
const CANARY_LEAD = '/';
/**
 * The invisible canary frame for `{ group, origin, kind, transcript }`, or '' with no group. A string is
 * written as is (the pre-kind form). Non-ASCII is dropped (the transcript key is URI-encoded first).
 */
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
/** `{ group, origin, kind, transcript }` from the canary frame in `text` (null fields when absent), or null. */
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

/**
 * Strip a RENDERED `<node>` marker (renderNodeSignature's output) from `text` — the strip
 * counterpart to renderNodeSignature, for a caller reading a TRANSCRIPT rather than the
 * wire: by the time a line is on the record the frame is already legible (identity.build renders
 * it before anything writes the file), so stripNodeSignature (raw invisible bytes) finds nothing
 * there. Anchored to the END of the string on purpose — renderNodeSignature's frame is always
 * APPENDED last (persona-wrap.mjs), so this only ever removes that trailing tag, never a
 * coincidental `<word>` the message itself contains earlier on.
 */
const RENDERED_TRAILING = /\s*<[^<>\s]+>\s*$/;
export function stripRenderedNodeSignature(text) {
  return String(text ?? '').replace(RENDERED_TRAILING, '');
}
