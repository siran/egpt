// media-kind.mjs — infer a WhatsApp attachment kind + mimetype from a file's
// extension/mimetype, for outbound bridge.sendMedia. Unknowns → document.

export const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', '3gp': 'video/3gpp',
  ogg: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  json: 'application/json', zip: 'application/zip',
  apk: 'application/vnd.android.package-archive',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

// The line the bridge announces a saved attachment with — `(<kind> <file>) [saved: media/…]` —
// so the bridge and the stats collector read one shape. Group 1 = the kind.
export const MEDIA_LINE = /^\((image|video|audio|document)(?: [^)]*)?\) \[saved: /;

// A text with the announced-media tail (withMediaLines appends it AFTER the caption, with a
// video's frames/transcription lines) cut off: what the sender actually wrote.
const MEDIA_TAIL = new RegExp(`(^|\\n)${MEDIA_LINE.source.slice(1)}[\\s\\S]*$`);
export function stripMediaTail(text) {
  return typeof text === 'string' ? text.replace(MEDIA_TAIL, '') : text;
}

// 'image' | 'video' | 'audio' | 'document' — prefer the mimetype, fall back to
// the extension, else 'document'.
export function mediaKind(mime, ext) {
  const m = String(mime ?? '');
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m) return 'document';
  const e = String(ext ?? '').toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(e)) return 'image';
  if (['mp4', 'mov', 'webm', 'mkv', '3gp'].includes(e)) return 'video';
  if (['ogg', 'opus', 'mp3', 'm4a', 'wav', 'aac'].includes(e)) return 'audio';
  return 'document';
}
