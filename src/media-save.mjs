// media-save.mjs — pure helpers for persisting an incoming attachment into a
// chat's media/ folder (CONTRACT C2). Division of labour:
//   bridge  — downloads the attachment + decides whether to (shouldDownload),
//             then hands egpt the local path via onMedia(meta).
//   egpt    — copies it into slugDir/media/ with a meaningful name
//             (mediaFileName) + a sidecar caption + an index line
//             (mediaIndexLine).
// These are the pure pieces, exported so tests/media-save.test.mjs locks the
// shape the bridge end-to-end test guards (the regression: a voice note was
// transcribed but its file dropped instead of saved).

import { MIME_BY_EXT, mediaKind } from './media-kind.mjs';

// Reverse of MIME_BY_EXT: first ext that maps to a given mimetype.
const EXT_BY_MIME = (() => {
  const m = {};
  for (const [ext, mime] of Object.entries(MIME_BY_EXT)) if (!(mime in m)) m[mime] = ext;
  return m;
})();

const KIND_DEFAULT_EXT = { image: 'jpg', video: 'mp4', audio: 'ogg', document: 'bin' };

// Best file extension for an attachment: the original fileName's ext wins (it
// carries the truest type), else derive from the mimetype, else a kind default.
// Lowercased, no leading dot.
export function extFromMeta({ fileName, mime, kind } = {}) {
  const fromName = String(fileName ?? '').match(/\.([A-Za-z0-9]{1,8})$/)?.[1];
  if (fromName) return fromName.toLowerCase();
  const fromMime = EXT_BY_MIME[String(mime ?? '').toLowerCase()];
  if (fromMime) return fromMime;
  return KIND_DEFAULT_EXT[kind ?? mediaKind(mime, '')] ?? 'bin';
}

// Download policy (whatsapp.media.download):
//   'off'         → save nothing
//   'images_docs' → save only image + document (skip audio/video)
//   'all'         → save everything (default; also the fallback for unknowns)
export function shouldDownload(policy, kind) {
  const p = String(policy ?? 'all').toLowerCase();
  if (p === 'off') return false;
  if (p === 'images_docs') return kind === 'image' || kind === 'document';
  return true;
}

const pad = (n) => String(n).padStart(2, '0');

// 'YYYYMMDD-HHMMSS' (UTC) — consistent with the dispatch-line/transcript clocks.
function tsStamp(ts) {
  const d = new Date(ts ?? Date.now());
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
       + `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

export function slugPart(s, fallback) {
  const v = String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return v || fallback;
}

// Meaningful, collision-resistant filename:
//   <YYYYMMDD-HHMMSS>-<sender>-<kind>[-<msgId>|-<fingerprint>].<ext>
// The timestamp + msgId keep two notes in the same second distinct; sender+kind make the folder
// human-scannable. With sync on (2026-12-12) the fingerprint (8 hex of the bytes' sha256) replaces the
// msgId, so the same bytes get the same name on every node.
export function mediaFileName({ ts, senderName, kind, msgId, fingerprint, fileName, mime } = {}) {
  const k = kind ?? mediaKind(mime, '');
  const ext = extFromMeta({ fileName, mime, kind: k });
  const parts = [tsStamp(ts), slugPart(senderName, 'someone'), slugPart(k, 'media')];
  if (fingerprint) parts.push(fingerprint);
  else if (msgId != null && String(msgId).trim()) parts.push(slugPart(msgId, 'x'));
  return `${parts.join('-')}.${ext}`;
}

// One markdown line appended to the media index, linking the saved file; `#<msgId>` (sync on) names its message.
export function mediaIndexLine({ ts, senderName, kind, msgId, savedName, caption } = {}) {
  const d = new Date(ts ?? Date.now());
  const iso = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
            + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  const cap = caption && String(caption).trim()
    ? ` — ${String(caption).trim().replace(/\s+/g, ' ').slice(0, 200)}`
    : '';
  const id = msgId != null && String(msgId).trim() ? ` · #${String(msgId).trim()}` : '';
  return `- ${iso} · ${senderName ?? 'someone'} · ${kind ?? 'media'}${id} · [${savedName}](${savedName})${cap}\n`;
}

// The saved file of message `msgId` in a media index: its `#<msgId>` line of one of `kinds`, or (a line written
// before the id was recorded) the one whose name ends -<kind>-<msgId>.<ext>. The last such line wins.
const INDEX_LINE = / · ([^·\s]+)(?: · #(\S+))? · \[([^\]]+)\]\(/;
export function mediaIndexName(text, msgId, kinds) {
  const legacy = new RegExp(`-(?:${kinds.join('|')})-${slugPart(msgId, 'x')}\\.\\w+$`);
  let hit = null;
  for (const line of String(text ?? '').split('\n')) {
    const m = INDEX_LINE.exec(line);
    if (m && (m[2] ? m[2] === String(msgId) && kinds.includes(m[1]) : legacy.test(m[3]))) hit = m[3];
  }
  return hit;
}

// Every entry of a media index, as written by mediaIndexLine: [{ name, kind, msgId, ts, from, caption }] (ts: epoch ms, UTC; the file
// name's own stamp when it has one, else the line's minute).
const ENTRY = /^- (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d) · (.*?) · ([^·\s]+)(?: · #(\S+))? · \[([^\]]+)\]\([^)]*\)?(?: — (.*))?/;
const STAMP = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-/;
export function parseMediaIndex(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = ENTRY.exec(line);
    if (!m) continue;
    const s = STAMP.exec(m[9]);
    const ts = s ? Date.UTC(+s[1], s[2] - 1, +s[3], +s[4], +s[5], +s[6]) : Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
    out.push({ name: m[9], kind: m[7], msgId: m[8] ?? null, ts, from: m[6], caption: m[10] ?? '' });
  }
  return out;
}
