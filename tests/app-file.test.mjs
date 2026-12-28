// app-file.test.mjs — the app limb's file answers (src/bridges/app-file.mjs): ranges, validators, cache lifetime,
// security headers on each, a reader that leaves; then the routes on a real limb.
import { describe, it, expect, afterEach } from 'vitest';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendAppFile, rangeOf } from '../src/bridges/app-file.mjs';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });
const temp = async () => { const d = await mkdtemp(join(tmpdir(), 'egpt-app-file-')); live.push(() => rm(d, { recursive: true, force: true })); return d; };

async function served(bytes, f = {}, opts) {
  const abs = join(await temp(), 'a.ogg');
  await writeFile(abs, bytes);
  const done = [];
  const server = createServer((req, res) => { done.push(sendAppFile(req, res, { abs, ...f }, { 'Content-Type': 'audio/ogg', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' }, opts)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  live.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return { abs, url, done, get: (headers = {}, method = 'GET') => fetch(url, { method, headers }) };
}
const seen = async (r) => [r.status, r.headers.get('content-range'), r.headers.get('content-length'), await r.text()];

describe('rangeOf', () => {
  it('one range: closed, open, suffix, clamped; what is not understood is the whole file; impossible is false', () => {
    expect(['bytes=2-4', 'bytes=7-', 'bytes=-3', 'bytes=-99', 'bytes=8-99'].map((h) => rangeOf(h, 10))).toEqual([{ start: 2, end: 4 }, { start: 7, end: 9 }, { start: 7, end: 9 }, { start: 0, end: 9 }, { start: 8, end: 9 }]);
    for (const h of [undefined, '', 'bytes=', 'bytes=-', 'bytes=4-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=a-b']) expect(rangeOf(h, 10), h).toBeNull();
    for (const [h, size] of [['bytes=10-', 10], ['bytes=-0', 10], ['bytes=0-', 0], ['bytes=-5', 0]]) expect(rangeOf(h, size), h).toBe(false);
  });
});

describe('sendAppFile', () => {
  it('whole: 200 with validators, Accept-Ranges and a private lifetime; a range: 206; an impossible one: 416', async () => {
    const s = await served('0123456789');
    const whole = await s.get();
    expect(await seen(whole)).toEqual([200, null, '10', '0123456789']);
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('etag')).toMatch(/^"[\da-f]+-[\da-f]+"$/);
    expect(Date.parse(whole.headers.get('last-modified'))).toBeGreaterThan(0);
    expect(whole.headers.get('cache-control')).toBe('private, no-cache');
    expect(await seen(await s.get({ Range: 'bytes=2-4' }))).toEqual([206, 'bytes 2-4/10', '3', '234']);
    expect(await seen(await s.get({ Range: 'bytes=-2' }))).toEqual([206, 'bytes 8-9/10', '2', '89']);
    const past = await s.get({ Range: 'bytes=20-' });
    expect(past.headers.get('x-content-type-options')).toBe('nosniff');
    expect(past.headers.get('content-security-policy')).toBe('sandbox');
    expect(await seen(past)).toEqual([416, 'bytes */10', '0', '']);
    expect((await served('x', { kept: true }).then((k) => k.get())).headers.get('cache-control')).toBe('private, max-age=604800');
  });

  it('HEAD says the same headers and no body; If-None-Match and If-Modified-Since: 304', async () => {
    const s = await served('0123456789');
    const h = await s.get({ Range: 'bytes=0-1' }, 'HEAD');
    expect(await seen(h)).toEqual([200, null, '10', '']);
    const etag = h.headers.get('etag');
    for (const headers of [{ 'If-None-Match': etag }, { 'If-None-Match': `"x", W/${etag}` }, { 'If-Modified-Since': h.headers.get('last-modified') }]) {
      const r = await s.get(headers);
      expect([r.status, r.headers.get('x-content-type-options'), r.headers.get('etag'), await r.text()]).toEqual([304, 'nosniff', etag, '']);
    }
    expect((await s.get({ 'If-None-Match': '"other"' })).status).toBe(200);
  });

  it('If-Range: the range only of the same file, else the whole new one', async () => {
    const s = await served('0123456789');
    const first = await s.get();
    for (const v of [first.headers.get('etag'), first.headers.get('last-modified')]) expect((await s.get({ Range: 'bytes=1-2', 'If-Range': v })).status).toBe(206);
    await writeFile(s.abs, 'changed!');
    expect(await seen(await s.get({ Range: 'bytes=1-2', 'If-Range': first.headers.get('etag') }))).toEqual([200, null, '8', 'changed!']);
  });

  it('an empty file, and one that is gone', async () => {
    const s = await served('');
    expect(await seen(await s.get())).toEqual([200, null, '0', '']);
    await rm(s.abs);
    expect(await sendAppFile({ headers: {}, method: 'GET' }, {}, { abs: s.abs }, {})).toBe(false);
  });

  it('a reader that leaves half way: the file is closed, nothing thrown', async () => {
    let stream;
    const s = await served(Buffer.alloc(8 * 1024 * 1024), {}, { open: (...a) => (stream = createReadStream(...a)) });
    await new Promise((resolve) => {
      const req = request(s.url, (res) => res.once('data', () => { req.destroy(); resolve(); }));
      req.on('error', () => {});
      req.end();
    });
    await expect(s.done[0]).resolves.toBe(true);
    if (!stream.closed) await new Promise((r) => stream.once('close', r));
    expect(stream.destroyed).toBe(true);
  });
});

describe('the app limb\'s file routes', () => {
  async function limb() {
    const dir = await temp(), port = await freeSafeHttpPort();
    await mkdir(join(dir, 'apk'));
    await writeFile(join(dir, 'apk', 'app.apk'), 'APKBYTES');
    await writeFile(join(dir, 'apk', 'latest.json'), JSON.stringify({ versionName: '1', versionCode: 1, file: 'app.apk' }));
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    const b = await startAppBridge({ port, stateDir: dir, devices, apkDir: join(dir, 'apk'), node: () => ({ name: 'kg', version: '0.2.0' }), status: async () => ({}), beingOf: () => null, onLog: () => {} });
    live.push(async () => { await b.stop(); await devices.flush(); });
    return `http://127.0.0.1:${port}/app/`;
  }
  it('the download answers ranges and HEAD like every file, its headers kept; without Range as before', async () => {
    const base = await limb();
    const whole = await fetch(`${base}download?channel=stable`);
    expect(await seen(whole)).toEqual([200, null, '8', 'APKBYTES']);
    expect(whole.headers.get('content-disposition')).toMatch(/^attachment; filename="app\.apk"/);
    const part = await fetch(`${base}download?channel=stable`, { headers: { Range: 'bytes=0-2' } });
    expect(part.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(await seen(part)).toEqual([206, 'bytes 0-2/8', '3', 'APK']);
    expect(await seen(await fetch(`${base}download?channel=stable`, { method: 'HEAD' }))).toEqual([200, null, '8', '']);
  });
});
