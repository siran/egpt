// app-ui-photo.test.mjs — how a photo is sent (src/bridges/app-ui/photo.js): the size arithmetic, what may be recompressed,
// the EXIF carried over (location kept, orientation upright), and shrink() over a fake decoder and canvas.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { PRESETS, photoQuality, fit, stillOpaqueWebp, exifOf, uprightExif, withExif, shrink } from '../src/bridges/app-ui/photo.js';

afterEach(() => { vi.unstubAllGlobals(); });

// A JPEG with a little-endian EXIF: IFD0 has Orientation 6 and a GPS pointer, and links a thumbnail IFD.
function exifJpeg() {
  const tiff = new Uint8Array(8 + 2 + 24 + 4 + 4), v = new DataView(tiff.buffer);
  tiff.set([0x49, 0x49, 42, 0]);
  v.setUint32(4, 8, true);
  v.setUint16(8, 2, true);
  [[0x0112, 3, 6], [0x8825, 4, 38]].forEach(([tag, type, value], i) => {
    const at = 10 + i * 12;
    v.setUint16(at, tag, true); v.setUint16(at + 2, type, true); v.setUint32(at + 4, 1, true); v.setUint32(at + 8, value, true);
  });
  v.setUint32(34, 99, true);
  const body = [...'Exif\0\0'].map((c) => c.charCodeAt(0)).concat([...tiff]);
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, body.length + 2, ...body, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
}

describe('photo.js', () => {
  it('the long side comes down to the limit; within it, or smaller, nothing is done', () => {
    expect(fit(8000, 6000, PRESETS.hd.long)).toEqual([2560, 1920]);
    expect(fit(4000, 3000, PRESETS.hd.long)).toEqual([2560, 1920]);   // a phone's 12 MP photo is always made smaller
    expect(fit(3000, 4000, PRESETS.standard.long)).toEqual([1200, 1600]);
    expect(fit(1600, 900, PRESETS.standard.long)).toBeNull();
    expect(fit(640, 480, PRESETS.hd.long)).toBeNull();
    expect(fit(20000, 2, 1600)).toEqual([1600, 1]);
  });

  it('the setting is the app\'s; an older app or a browser: hd', () => {
    expect(photoQuality()).toBe('hd');
    for (const [said, is] of [['standard', 'standard'], ['original', 'original'], ['', 'hd']]) {
      vi.stubGlobal('window', { egptNative: { photoQuality: () => said } });
      expect(photoQuality()).toBe(is);
    }
  });

  it('an animated or transparent WebP is left alone', () => {
    const head = (tag, flags = 0) => new Uint8Array([...'RIFF0000WEBP', ...tag, ...'0000', flags].map((c) => (typeof c === 'string' ? c.charCodeAt(0) : c)));
    expect([head('VP8 '), head('VP8X'), head('VP8X', 0x02), head('VP8X', 0x10), head('VP8L')].map(stillOpaqueWebp)).toEqual([true, true, false, false, false]);
  });

  it('the EXIF segment is carried over with orientation 1 and no thumbnail link; the GPS pointer stays', () => {
    const seg = exifOf(exifJpeg()), up = uprightExif(seg), v = new DataView(up.buffer);
    expect(v.getUint16(10 + 10 + 8, true)).toBe(1);
    expect([v.getUint16(10 + 22, true), v.getUint32(10 + 22 + 8, true)]).toEqual([0x8825, 38]);
    expect(v.getUint32(10 + 34, true)).toBe(0);
    const out = withExif(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), up);
    expect(exifOf(new Uint8Array([...out.slice(0, -2), 0xff, 0xda, 0, 2]))).toEqual(up);
    expect(exifOf(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBeNull();
    expect(uprightExif(seg.slice(0, 14))).toBeNull();
  });

  function decoder(width, height) {
    const drawn = [];
    vi.stubGlobal('createImageBitmap', async (file, opts) => { drawn.push(opts); return { width, height, close() {} }; });
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage: (b, x, y, w, h) => drawn.push([w, h]) }), toBlob(done, type, q) { drawn.push([this.width, this.height, type, q]); done(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type })); } }) });
    return drawn;
  }

  it('a large JPEG is redrawn upright at the preset, its EXIF kept', async () => {
    const drawn = decoder(3000, 4000);
    const out = await shrink(new File([exifJpeg()], 'a.jpg', { type: 'image/jpeg' }), PRESETS.standard);
    expect(drawn).toEqual([{ imageOrientation: 'from-image' }, [1200, 1600], [1200, 1600, 'image/jpeg', 0.8]]);
    expect([out.name, out.type]).toEqual(['a.jpg', 'image/jpeg']);
    expect(exifOf(new Uint8Array([...new Uint8Array(await out.arrayBuffer()).slice(0, -2), 0xff, 0xda, 0, 2]))).toEqual(uprightExif(exifOf(exifJpeg())));
  });

  it('within the limit, or not decodable: the very same file', async () => {
    const file = new File([exifJpeg()], 'a.jpg', { type: 'image/jpeg' });
    decoder(1000, 800);
    expect(await shrink(file, PRESETS.standard)).toBe(file);
    vi.stubGlobal('createImageBitmap', async () => { throw new Error('no'); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await shrink(file, PRESETS.standard)).toBe(file);
    vi.restoreAllMocks();
  });
});
