// photo.js — how a photo from the gallery or the camera is sent: the app's Settings, Photos (egptNative.photoQuality():
// 'standard' | 'hd' | 'original'); without it (a browser, the desktop) the Status page's choice, else 'hd'. Standard and HD are recompressed here, the EXIF
// (location included, as far as the phone gave it) carried over; original goes untouched, as a document.
export const PRESETS = { standard: { long: 1600, quality: 0.8 }, hd: { long: 4096, quality: 0.9 } };

const KEY = 'egpt-photo-quality';
export const QUALITIES = ['standard', 'hd', 'original'];
export function photoQuality() {
  try {
    const native = window.egptNative?.photoQuality;
    const v = native ? window.egptNative.photoQuality() : localStorage.getItem(KEY);
    return v === 'standard' || v === 'original' ? v : 'hd';
  } catch { return 'hd'; }
}
export function setPhotoQuality(v) {
  if (!QUALITIES.includes(v)) return;
  try { localStorage.setItem(KEY, v); } catch { /* blocked: not saved */ }
}

export const isPhoto = (mime) => /^image\/(jpeg|png|webp|heic|heif|avif)$/.test(mime ?? '');
export const shrinkable = (mime) => mime === 'image/jpeg' || mime === 'image/webp';   // a PNG keeps its transparency and sharp text

// How a picked or shared file goes at `quality`; asFile (the File picker): as it is.
export const howToSend = (type, quality, asFile = false) =>
  (asFile ? {} : quality === 'original' ? { document: isPhoto(type) } : { photo: shrinkable(type) ? quality : null });

// The size that brings the long side to `long`; null: already within it.
export function fit(width, height, long) {
  const k = long / Math.max(width, height);
  return k >= 1 ? null : [Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k))];
}

// A WebP that may become a JPEG: neither animated nor with transparency.
export function stillOpaqueWebp(head) {
  const tag = String.fromCharCode(...head.subarray(12, 16));
  return tag === 'VP8 ' || (tag === 'VP8X' && !(head[20] & 0x12));
}

// A JPEG's EXIF segment (marker and length included), or null.
export function exifOf(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 4 <= b.length && b[i] === 0xff && b[i + 1] !== 0xda;) {
    const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
    if (end > b.length) return null;
    if (b[i + 1] === 0xe1 && String.fromCharCode(...b.subarray(i + 4, i + 10)) === 'Exif\0\0') return b.slice(i, end);
    i = end;
  }
  return null;
}

// The segment for pixels already turned upright: Orientation 1, and no link to the old thumbnail. null: not readable.
export function uprightExif(segment) {
  const out = segment.slice(), tiff = 10;
  try {
    const v = new DataView(out.buffer), little = v.getUint16(tiff) === 0x4949;
    const ifd = tiff + v.getUint32(tiff + 4, little), count = v.getUint16(ifd, little);
    for (let i = 0; i < count; i++) {
      const at = ifd + 2 + i * 12;
      if (v.getUint16(at, little) === 0x0112) v.setUint16(at + 8, 1, little);
    }
    v.setUint32(ifd + 2 + count * 12, 0, little);
    return out;
  } catch { return null; }
}

export function withExif(jpeg, segment) {
  const out = new Uint8Array(jpeg.length + segment.length);
  out.set(jpeg.subarray(0, 2));
  out.set(segment, 2);
  out.set(jpeg.subarray(2), 2 + segment.length);
  return out;
}

// The photo within the preset's size, as a JPEG; the file itself when it is within it already or cannot be decoded.
export async function shrink(file, { long, quality }) {
  let bitmap = null;
  try {
    const head = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
    if (file.type === 'image/webp' && !stillOpaqueWebp(head)) return file;
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const to = fit(bitmap.width, bitmap.height, long);
    if (!to) return file;
    const canvas = Object.assign(document.createElement('canvas'), { width: to[0], height: to[1] });
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(bitmap, 0, 0, to[0], to[1]);
    const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', quality));
    if (!blob) return file;
    const exif = exifOf(head), upright = exif && uprightExif(exif);
    const name = file.type === 'image/jpeg' ? file.name : `${file.name.replace(/\.\w+$/, '')}.jpg`;
    return new File([upright ? withExif(new Uint8Array(await blob.arrayBuffer()), upright) : blob], name, { type: 'image/jpeg' });
  } catch (e) {
    console.warn(`photo not resized, sent as it is: ${e?.message ?? e}`);
    return file;
  } finally { bitmap?.close(); }
}
