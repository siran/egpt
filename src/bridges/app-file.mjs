// app-file.mjs — one file over HTTP: validators, a private cache lifetime, a single byte range.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const KEPT = 'private, max-age=604800';   // a chat's media: written once
const ASK = 'private, no-cache';          // may change under its name: asked again, 304 when it has not

// → { start, end }, null (the whole file: no range, several, or not understood), or false (416).
export function rangeOf(header, size) {
  const m = /^bytes=[ \t]*(\d*)-(\d*)[ \t]*$/i.exec(String(header ?? ''));
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) { const n = Number(m[2]); return n && size ? { start: Math.max(0, size - n), end: size - 1 } : false; }
  const start = Number(m[1]), last = m[2] ? Number(m[2]) : Infinity;
  if (last < start) return null;
  return start < size ? { start, end: Math.min(last, size - 1) } : false;
}

const bare = (tag) => tag.trim().replace(/^W\//, '');
function unchanged(req, etag, mtime) {
  const tags = req.headers['if-none-match'];
  if (tags != null) return tags.split(',').some((t) => t.trim() === '*' || bare(t) === etag);
  return Date.parse(req.headers['if-modified-since'] ?? '') >= mtime;
}

// f: { abs, kept? }. headers: what every answer carries. → resolves once the answer is out; false: no such file.
export async function sendAppFile(req, res, f, headers, { open = createReadStream } = {}) {
  const st = await stat(f.abs).catch(() => null);
  if (!st?.isFile()) return false;
  const size = st.size, mtime = Math.floor(st.mtimeMs / 1000) * 1000;
  const etag = `"${size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const modified = new Date(mtime).toUTCString();
  const all = { ...headers, 'Accept-Ranges': 'bytes', ETag: etag, 'Last-Modified': modified, 'Cache-Control': f.kept ? KEPT : ASK };
  if (unchanged(req, etag, mtime)) { res.writeHead(304, all); res.end(); return true; }
  const ifRange = req.headers['if-range'];
  const range = req.method === 'GET' && (ifRange == null || ifRange === etag || ifRange === modified) ? rangeOf(req.headers.range, size) : null;
  if (range === false) { res.writeHead(416, { ...all, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 }); res.end(); return true; }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, { ...all, 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
  if (req.method === 'HEAD' || !size) { res.end(); return true; }
  try { await pipeline(open(f.abs, { start, end }), res); }
  catch (e) { if (e?.code !== 'ERR_STREAM_PREMATURE_CLOSE' && !res.destroyed) throw e; }   // the reader left: the file is closed
  return true;
}
