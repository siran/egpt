// app-devices.test.mjs — the app limb's pairing store (src/bridges/app-devices.mjs): a one-time code, valid
// 10 minutes, traded once for a token; only sha256(token) on disk; wrong codes void the pending ones. Web UI sessions.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createAppDevices, CODE_MS, WRONG_MAX, SESSION_MS } from '../src/bridges/app-devices.mjs';

const dirs = [], open = [];
afterEach(async () => {
  while (open.length) await open.pop().flush();
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true });
});
async function store() {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-devices-'));
  dirs.push(dir);
  let t = 1_000_000;
  const lines = [];
  const path = join(dir, 'state', 'app-devices.json');
  const d = createAppDevices({ path, now: () => t, log: (m) => lines.push(m) });
  open.push(d);
  return { d, path, lines, tick: (ms) => { t += ms; }, reopen: async () => { const again = createAppDevices({ path, now: () => t }); open.push(again); await again.load(); return again; } };
}

describe('pairing', () => {
  it('a good code pairs once: a 32-byte base64url token, the /pair name, and only its sha256 on disk', async () => {
    const { d, path, lines } = await store();
    const { code } = d.issue('pixel');
    expect(code).toMatch(/^\d{8}$/);
    const r = d.pair({ code, device: 'Pixel 8 Pro' });
    expect(r.device).toBe('pixel');
    expect(Buffer.from(r.token, 'base64url')).toHaveLength(32);
    expect(d.auth(r.token)).toBe('pixel');
    await d.flush();
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(r.token);
    expect(JSON.parse(raw).devices).toEqual([expect.objectContaining({ device: 'pixel', sha256: createHash('sha256').update(r.token).digest('hex') })]);
    expect(lines.join('\n')).not.toContain(r.token);
    expect(lines.join('\n')).not.toContain(code);
  });

  it('no /pair name: the app\'s; neither: "device"', async () => {
    const { d } = await store();
    expect(d.pair({ code: d.issue('').code, device: 'Pixel 8' }).device).toBe('Pixel 8');
    expect(d.pair({ code: d.issue().code }).device).toBe('device');
  });

  it('a reused code is refused', async () => {
    const { d } = await store();
    const { code } = d.issue('a');
    expect(d.pair({ code })).toBeTruthy();
    expect(d.pair({ code })).toBeNull();
  });

  it('an expired code is refused', async () => {
    const { d, tick } = await store();
    const { code, until } = d.issue('a');
    tick(CODE_MS);
    expect(until).toBeLessThanOrEqual(1_000_000 + CODE_MS);
    expect(d.pair({ code })).toBeNull();
  });

  it(`${WRONG_MAX} wrong codes void every pending code, the right one included`, async () => {
    const { d, lines } = await store();
    const { code } = d.issue('a');
    const wrong = code === '00000000' ? '00000001' : '00000000';
    for (let i = 0; i < WRONG_MAX - 1; i++) expect(d.pair({ code: wrong })).toBeNull();
    expect(d.pair({ code: 'x' })).toBeNull();
    expect(d.pair({ code })).toBeNull();
    expect(lines.some((l) => /wrong pairing codes — every pending code is void/.test(l))).toBe(true);
    // a fresh /pair starts over
    const again = d.issue('a');
    expect(d.pair({ code: wrong === again.code ? '99999999' : wrong })).toBeNull();
    expect(d.pair({ code: again.code })).toBeTruthy();
  });

  it('pairing a device of the same name replaces it: the old token stops working', async () => {
    const { d } = await store();
    const revoked = [];
    d.onRevoke((n) => revoked.push(n));
    const a = d.pair({ code: d.issue('phone').code });
    const b = d.pair({ code: d.issue('Phone').code });
    expect(d.auth(a.token)).toBeNull();
    expect(d.auth(b.token)).toBe('Phone');
    expect(d.list().map((x) => x.device)).toEqual(['Phone']);
    expect(revoked).toEqual(['phone']);
  });
});

describe('devices', () => {
  it('roleOf: a paired device is an operator (a record without a role); a role on its record is kept; no such device: null', async () => {
    const { d, path, reopen } = await store();
    d.pair({ code: d.issue('pixel').code });
    d.pair({ code: d.issue('tablet').code });
    expect([d.roleOf('pixel'), d.roleOf('Tablet'), d.roleOf('nope'), d.roleOf(null)]).toEqual(['operator', 'operator', null, null]);
    await d.flush();
    const doc = JSON.parse(await readFile(path, 'utf8'));
    expect(doc.devices.every((x) => !('role' in x))).toBe(true);
    doc.devices[1].role = 'guest';
    await writeFile(path, JSON.stringify(doc));
    const again = await reopen();
    expect([again.roleOf('pixel'), again.roleOf('tablet')]).toEqual(['operator', 'guest']);
  });

  it('an unknown or empty token is no device', async () => {
    const { d } = await store();
    d.pair({ code: d.issue('a').code });
    expect(d.auth('nope')).toBeNull();
    expect(d.auth('')).toBeNull();
    expect(d.auth(undefined)).toBeNull();
  });

  it('revoke removes the device and tells the listener; the token is refused, also after a reload', async () => {
    const { d, reopen } = await store();
    const revoked = [];
    d.onRevoke((n) => revoked.push(n));
    const a = d.pair({ code: d.issue('pixel').code });
    const b = d.pair({ code: d.issue('tablet').code });
    expect(d.revoke('PIXEL')).toBe(true);
    expect(d.revoke('pixel')).toBe(false);
    expect(revoked).toEqual(['pixel']);
    expect(d.auth(a.token)).toBeNull();
    await d.flush();
    const again = await reopen();
    expect(again.auth(a.token)).toBeNull();
    expect(again.auth(b.token)).toBe('tablet');
    expect(again.list()).toEqual([expect.objectContaining({ device: 'tablet' })]);
  });

  it('last_seen moves on use, written at most once a minute', async () => {
    const { d, tick } = await store();
    const a = d.pair({ code: d.issue('a').code });
    const first = d.list()[0].last_seen;
    tick(30_000);
    d.auth(a.token);
    expect(d.list()[0].last_seen).toBe(first);
    tick(60_000);
    d.auth(a.token);
    expect(d.list()[0].last_seen).not.toBe(first);
  });
});

describe('web UI sessions', () => {
  it('a session cookie is its device\'s for SESSION_MS; each is new; a token is no cookie, nor the reverse', async () => {
    const { d, tick } = await store();
    const a = d.pair({ code: d.issue('pixel').code });
    const one = d.openSession('pixel'), two = d.openSession('pixel');
    expect(Buffer.from(one, 'base64url')).toHaveLength(32);
    expect(one).not.toBe(two);
    expect(d.session(one)).toBe('pixel');
    expect(d.session(a.token)).toBeNull();
    expect(d.auth(one)).toBeNull();
    for (const v of ['', 'nope', undefined]) expect(d.session(v)).toBeNull();
    tick(SESSION_MS - 1);
    expect(d.session(one)).toBe('pixel');
    tick(1);
    expect(d.session(one)).toBeNull();
  });

  it('a session survives a reload until it expires: only its sha256, device and expiry on disk; an expired one is dropped', async () => {
    const { d, path, tick, reopen } = await store();
    d.pair({ code: d.issue('pixel').code });
    const one = d.openSession('pixel');
    tick(SESSION_MS / 2);
    const two = d.openSession('pixel');
    await d.flush();
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(one);
    expect(JSON.parse(raw).sessions).toEqual([
      { sha256: createHash('sha256').update(one).digest('hex'), device: 'pixel', until: new Date(1_000_000 + SESSION_MS).toISOString() },
      { sha256: createHash('sha256').update(two).digest('hex'), device: 'pixel', until: new Date(1_000_000 + SESSION_MS * 1.5).toISOString() },
    ]);
    tick(SESSION_MS / 2 - 1);
    const again = await reopen();
    expect(again.session(one)).toBe('pixel');
    expect(again.session(two)).toBe('pixel');
    await again.flush();
    tick(1);
    const later = await reopen();
    expect(later.session(one)).toBeNull();
    expect(later.session(two)).toBe('pixel');
    later.openSession('pixel');
    await later.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).sessions.map((s) => s.sha256)).not.toContain(createHash('sha256').update(one).digest('hex'));
  });

  it('a revoke ends the device\'s sessions, not another\'s, on disk too; so does pairing that name again', async () => {
    const { d, path, reopen } = await store();
    d.pair({ code: d.issue('pixel').code });
    d.pair({ code: d.issue('tablet').code });
    const p = d.openSession('pixel'), t = d.openSession('tablet');
    expect(d.revoke('pixel')).toBe(true);
    expect(d.session(p)).toBeNull();
    expect(d.session(t)).toBe('tablet');
    await d.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).sessions.map((s) => s.device)).toEqual(['tablet']);
    const again = await reopen();
    expect(again.session(p)).toBeNull();
    expect(again.session(t)).toBe('tablet');
    await again.flush();
    d.pair({ code: d.issue('tablet').code });
    expect(d.session(t)).toBeNull();
    await d.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).sessions).toEqual([]);
    expect((await reopen()).session(t)).toBeNull();
  });
});
