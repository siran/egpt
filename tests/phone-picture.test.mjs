// phone-picture.test.mjs — `phone screen {"image":true}`: the picture crosses the spine as base64 in memory and reaches the being as a
// private temp file whose path is printed; it is in no log, no audit line, not on stdout. Fake data only.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync, utimesSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShellPort } from '../src/bridges/shell-port.mjs';
import { SPINE_PORT_ENV } from '../src/shell/being.mjs';
import { createBeingLink } from '../src/spine/being-link.mjs';
import { askSpine, withPictureFile, PICTURE_DIR, PICTURE_TTL_MS } from '../src/tools/ask-spine.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const E = { being: 'e', surface: 'room', slug: 'acim', boxed: true };
const cleanup = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'egpt-pic-test-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };

// A JPEG-looking blob (SOI marker, then filler), ~650 KB raw → ~870 KB of base64: past the old 64 KiB, near the new limit.
const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7), Buffer.from([0xff, 0xd9])]);
const answer = (bytes) => ({ elements: [], image: { format: 'jpeg', width: 1080, height: 2340, scale: 0.5, data: bytes.toString('base64') } });

describe('withPictureFile', () => {
  it('writes the JPEG to <tmp>/egpt-phone with a random name, prints no base64, keeps the other fields', () => {
    const t = tmp();
    const bytes = jpeg(5000);
    const out = withPictureFile(answer(bytes), t);
    expect(out.image.data).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain(bytes.toString('base64').slice(8, 60));
    expect(out.image).toMatchObject({ format: 'jpeg', width: 1080, height: 2340, scale: 0.5, bytes: bytes.length });
    expect(out.image.path.startsWith(join(t, PICTURE_DIR))).toBe(true);
    expect(out.image.path).toMatch(/screen-[0-9a-f]{32}\.jpg$/);
    expect(readFileSync(out.image.path).equals(bytes)).toBe(true);
    expect(withPictureFile(answer(bytes), t).image.path).not.toBe(out.image.path);
    if (process.platform !== 'win32') {
      expect(statSync(out.image.path).mode & 0o777).toBe(0o600);
      expect(statSync(join(t, PICTURE_DIR)).mode & 0o777).toBe(0o700);
    }
  });

  it('the phone sends base64url (no / or +): it decodes to the same bytes', () => {
    const t = tmp();
    const bytes = Buffer.from([0xff, 0xd8, 0xfb, 0xff, 0xfe, 0x3e, 0x3f, 0xff, 0xd9]);
    const url = bytes.toString('base64url');
    expect(url).toMatch(/[-_]/);
    expect(readFileSync(withPictureFile({ image: { data: url } }, t).image.path).equals(bytes)).toBe(true);
  });

  it('deletes this folder\'s pictures older than an hour on each call, and nothing else', () => {
    const t = tmp();
    const dir = join(t, PICTURE_DIR);
    mkdirSync(dir);
    const old = join(dir, `screen-${'a'.repeat(32)}.jpg`), fresh = join(dir, `screen-${'b'.repeat(32)}.jpg`), other = join(dir, 'notes.txt');
    for (const f of [old, fresh, other]) writeFileSync(f, 'x');
    const hoursAgo = (h) => new Date(Date.now() - h * 3600_000);
    utimesSync(old, hoursAgo(1.5), hoursAgo(1.5));
    utimesSync(other, hoursAgo(5), hoursAgo(5));
    utimesSync(fresh, hoursAgo(0.5), hoursAgo(0.5));
    withPictureFile(answer(jpeg(10)), t);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(PICTURE_TTL_MS).toBe(3600_000);
  });

  it('an answer without a picture (an older app: image is a sentence, or absent) passes through unchanged and writes nothing', () => {
    const t = tmp();
    for (const d of [{ elements: [] }, { elements: [], image: 'not available yet' }, null, [1], { image: { note: 'x' } }]) expect(withPictureFile(d, t)).toEqual(d);
    expect(existsSync(join(t, PICTURE_DIR))).toBe(false);
  });

  it('a picture that is not a JPEG is refused, and no file is left', () => {
    const t = tmp();
    expect(() => withPictureFile({ image: { data: Buffer.from('<html>not a picture</html>').toString('base64') } }, t)).toThrow(/not a JPEG/);
    expect(existsSync(join(t, PICTURE_DIR))).toBe(false);
  });
});

describe('the client against a real in-process spine', () => {
  async function spine(phone, logs) {
    const link = createBeingLink({ port: 0, startBrowser: async () => ({ ok: true }), phone, onLog: (m) => logs.push(m) });
    const port = createShellPort({ port: await freeSafeHttpPort(), token: 'the-operators-shell-token', reapPort: () => 0, onBeing: link, onLog: (m) => logs.push(m) });
    const wss = port.start();
    await new Promise((r) => wss.once('listening', r));
    cleanup.push(() => port.stop());
    const m = link.forBeing(E).mint();
    const env = Object.fromEntries(m.env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    env[SPINE_PORT_ENV] = String(wss.address().port);
    return env;
  }

  it('a ~650 KB picture crosses the being link; the line printed is the path, never the base64; the file is the picture; no log has it', async () => {
    const logs = [], t = tmp();
    const bytes = jpeg(650 * 1024);
    const b64 = bytes.toString('base64');
    const env = await spine(async () => ({ ok: true, data: answer(bytes) }), logs);
    const r = await askSpine({ argv: ['phone', 'screen', '{"image":true}'], env, tmpDir: t });
    expect(r.code).toBe(0);
    expect(r.line.length).toBeLessThan(1000);
    expect(r.line).not.toContain(b64.slice(100, 200));
    const data = JSON.parse(r.line);
    expect(data.image.path).toMatch(/screen-[0-9a-f]{32}\.jpg$/);
    expect(readFileSync(data.image.path).equals(bytes)).toBe(true);
    expect(readdirSync(join(t, PICTURE_DIR))).toHaveLength(1);
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(l).not.toContain(b64.slice(100, 200));
    expect(logs.join('\n')).toContain('asked phone screen → answered');
  });

  it('a refusal prints no file and creates none', async () => {
    const t = tmp();
    const env = await spine(async () => ({ ok: false, reason: 'phone-error', detail: 'locked' }), []);
    expect(await askSpine({ argv: ['phone', 'screen', '{"image":true}'], env, tmpDir: t })).toEqual({ code: 1, line: 'ask-spine: phone screen — phone-error: locked' });
    expect(existsSync(join(t, PICTURE_DIR))).toBe(false);
  });
});
