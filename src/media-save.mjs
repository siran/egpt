// Pure helpers for saving an incoming attachment into a chat's media/ folder: its file name and
// index line.
import { MIME_BY_EXT, mediaKind } from './media-kind.mjs';

// First extension per mimetype.
const EXT_BY_MIME = (() => {
  const m = {};
  for (const [ext, mime] of Object.entries(MIME_BY_EXT)) if (!(mime in m)) m[mime] = ext;
  return m;
})();

const KIND_DEFAULT_EXT = { image: 'jpg', video: 'mp4', audio: 'ogg', document: 'bin' };

// The original file name's extension wins, then the mimetype, then a default per kind.
export function extFromMeta({ fileName, mime, kind } = {}) {
  const fromName = String(fileName ?? '').match(/\.([A-Za-z0-9]{1,8})$/)?.[1];
  if (fromName) return fromName.toLowerCase();
  const fromMime = EXT_BY_MIME[String(mime ?? '').toLowerCase()];
  if (fromMime) return fromMime;
  return KIND_DEFAULT_EXT[kind ?? mediaKind(mime, '')] ?? 'bin';
}

// whatsapp.media.download: 'off' | 'images_docs' (image + document) | 'all' (default, also for
// unknown values).
export function shouldDownload(policy, kind) {
  const p = String(policy ?? 'all').toLowerCase();
  if (p === 'off') return false;
  if (p === 'images_docs') return kind === 'image' || kind === 'document';
  return true;
}

const pad = (n) => String(n).padStart(2, '0');

// 'YYYYMMDD-HHMMSS', UTC.
function tsStamp(ts) {
  const d = new Date(ts ?? Date.now());
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
       + `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

export function slugPart(s, fallback) {
  const v = String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return v || fallback;
}

// <YYYYMMDD-HHMMSS>-<sender>-<kind>[-<msgId>|-<fingerprint>].<ext>. With sync on, the
// fingerprint (8 hex of the bytes' sha256) replaces msgId so every node names the file alike.
export function mediaFileName({ ts, senderName, kind, msgId, fingerprint, fileName, mime } = {}) {
  const k = kind ?? mediaKind(mime, '');
  const ext = extFromMeta({ fileName, mime, kind: k });
  const parts = [tsStamp(ts), slugPart(senderName, 'someone'), slugPart(k, 'media')];
  if (fingerprint) parts.push(fingerprint);
  else if (msgId != null && String(msgId).trim()) parts.push(slugPart(msgId, 'x'));
  return `${parts.join('-')}.${ext}`;
}

// One line of the media index; `#<msgId>` (sync on) names its message.
export const INDEX_CAPTION_MAX = 200;
export function mediaIndexLine({ ts, senderName, kind, msgId, savedName, caption } = {}) {
  const d = new Date(ts ?? Date.now());
  const iso = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
            + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  const cap = caption && String(caption).trim()
    ? ` — ${String(caption).trim().replace(/\s+/g, ' ').slice(0, INDEX_CAPTION_MAX)}`
    : '';
  const id = msgId != null && String(msgId).trim() ? ` · #${String(msgId).trim()}` : '';
  return `- ${iso} · ${senderName ?? 'someone'} · ${kind ?? 'media'}${id} · [${savedName}](${savedName})${cap}\n`;
}

// The saved file of message `msgId`: its `#<msgId>` line of one of `kinds`, or, for lines
// without an id, the name ending -<kind>-<msgId>.<ext>. The last wins.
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

// Every index entry: [{ name, kind, msgId, ts, from, caption }]. ts is epoch ms from the file
// name's stamp, else the line's minute.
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
