// app-devices.test.mjs — the app limb's pairing store (src/bridges/app-devices.mjs): a one-time code, valid
// 10 minutes, traded once for a token; only sha256(token) on disk; wrong codes void the pending ones. Web UI sessions.
// v1.0: a guest's code pairs a device guest:<key> with role guest and its person's name.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createAppDevices, CODE_MS, WRONG_MAX, SESSION_MS, guestKey } from '../src/bridges/app-devices.mjs';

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
  const d = createAppDevices({ path, now: () => t, log: (m) => lines.push(m), scrypt: { N: 16, r: 1, p: 1 } });
  open.push(d);
  return { d, path, lines, tick: (ms) => { t += ms; }, reopen: async () => { const again = createAppDevices({ path, now: () => t, scrypt: { N: 16, r: 1, p: 1 } }); open.push(again); await again.load(); return again; } };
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

  it('revokeAll ends every device and its sessions, guests too, and fires onRevoke for each', async () => {
    const { d, path } = await store();
    const seen = [];
    d.onRevoke((n) => seen.push(n));
    expect(d.revokeAll()).toEqual([]);
    const a = d.pair({ code: d.issue('pixel').code });
    d.pair({ code: d.issue(null, { guest: 'Maria' }).code });
    const p = d.openSession('pixel');
    expect(d.revokeAll()).toEqual(['pixel', 'guest:maria']);
    expect(seen).toEqual(['pixel', 'guest:maria']);
    expect(d.auth(a.token)).toBeNull();
    expect(d.session(p)).toBeNull();
    expect(d.list()).toEqual([]);
    await d.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).sessions).toEqual([]);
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

describe('guests (v1.0)', () => {
  it('a guest code pairs a device named guest:<key> with role guest and the name as typed, kept across a restart', async () => {
    const { d, path, reopen } = await store();
    const issued = d.issue(null, { guest: 'María José' });
    expect(issued).toMatchObject({ code: expect.stringMatching(/^\d{8}$/), guest: 'guest:maria-jose', name: 'María José' });
    const r = d.pair({ code: issued.code, device: 'Pixel 7' });
    expect(r).toEqual({ token: expect.any(String), device: 'guest:maria-jose', role: 'guest', person: 'María José' });
    d.pair({ code: d.issue('pixel').code });
    expect([d.roleOf('guest:maria-jose'), d.roleOf('pixel')]).toEqual(['guest', 'operator']);
    expect([d.personOf('guest:maria-jose'), d.personOf('pixel')]).toEqual([{ id: 'guest:maria-jose', name: 'María José' }, null]);
    expect(d.guests()).toEqual([{ id: 'guest:maria-jose', name: 'María José' }]);
    expect(d.list().map(({ device, role, person }) => ({ device, role, person }))).toEqual([
      { device: 'guest:maria-jose', role: 'guest', person: 'María José' }, { device: 'pixel', role: 'operator', person: undefined }]);
    await d.flush();
    const doc = JSON.parse(await readFile(path, 'utf8'));
    expect(doc.devices[0]).toMatchObject({ device: 'guest:maria-jose', role: 'guest', person: 'María José' });
    expect((await reopen()).personOf('guest:maria-jose')).toEqual({ id: 'guest:maria-jose', name: 'María José' });
  });

  it('a re-pair of the same guest replaces its device; a name with no letters or digits, or a door key\'s shape, gives no code', async () => {
    const { d } = await store();
    const a = d.pair({ code: d.issue(null, { guest: 'Maria' }).code });
    const b = d.pair({ code: d.issue(null, { guest: 'maria' }).code });
    expect([d.auth(a.token), d.auth(b.token)]).toEqual([null, 'guest:maria']);
    expect(d.issue(null, { guest: '  ¿?  ' })).toBeNull();
    expect(d.issue(null, { guest: 'abcdef012345' })).toBeNull();
    expect([guestKey('Ana  Lucía'), guestKey('--x--'), guestKey('')]).toEqual(['ana-lucia', 'x', '']);
  });

  it('a role written by hand without a person is no guest person: personOf null, not in guests()', async () => {
    const { d, path, reopen } = await store();
    d.pair({ code: d.issue('tablet').code });
    await d.flush();
    const doc = JSON.parse(await readFile(path, 'utf8'));
    doc.devices[0].role = 'guest';
    await writeFile(path, JSON.stringify(doc));
    const again = await reopen();
    expect([again.roleOf('tablet'), again.personOf('tablet'), again.guests()]).toEqual(['guest', null, []]);
  });
});

describe('role connector (the mcp limb, mcp.mjs)', () => {
  it('as: connector takes an operator\'s code, names the device connector:<name>, and records the role', async () => {
    const { d, path } = await store();
    const r = d.pair({ code: d.issue('pixel').code, device: 'claude', as: 'connector' });
    expect(r).toMatchObject({ device: 'connector:pixel', role: 'connector' });
    expect(d.roleOf('connector:pixel')).toBe('connector');
    expect(d.pair({ code: d.issue('').code, device: 'claude', as: 'connector' }).device).toBe('connector:claude');
    await d.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).devices.find((x) => x.device === 'connector:claude').role).toBe('connector');
  });

  it('a guest\'s code is not taken as a connector\'s: refused as a wrong code, kept pending for its own pairing', async () => {
    const { d, lines } = await store();
    const { code } = d.issue(null, { guest: 'Ana' });
    expect(d.pair({ code, device: 'claude', as: 'connector' })).toBeNull();
    expect(d.list()).toEqual([]);
    expect(d.pair({ code, device: 'x' })).toMatchObject({ role: 'guest' });
    const op = d.issue('').code;
    d.issue(null, { guest: 'Bo' });
    for (let i = 0; i < WRONG_MAX; i++) d.pair({ code: '12345678', device: 'claude', as: 'connector' });
    expect(d.pair({ code: op, device: 'claude', as: 'connector' })).toBeNull();
    expect(lines.join('\n')).toContain('every pending code is void');
  });

  it('rotate: a new token replaces the old one, for that device only, and survives a reload; an unknown token rotates nothing', async () => {
    const { d, reopen } = await store();
    const phone = d.pair({ code: d.issue('pixel').code });
    const c = d.pair({ code: d.issue('').code, device: 'claude', as: 'connector' });
    const next = d.rotate(c.token);
    expect(next.device).toBe('connector:claude');
    expect(d.auth(c.token)).toBeNull();
    expect(d.auth(next.token)).toBe('connector:claude');
    expect(d.auth(phone.token)).toBe('pixel');
    expect(d.rotate('nope')).toBeNull();
    expect(d.rotate('')).toBeNull();
    await d.flush();
    expect((await reopen()).auth(next.token)).toBe('connector:claude');
  });
});

describe('role visitor (an open connector\'s sign-in, mcp.mjs)', () => {
  it('enroll: a device visitor:<id> with its person and connector, no code; only the hash on disk; it survives a reload', async () => {
    const { d, path, reopen } = await store();
    const v = d.enroll({ person: '  Ana \n López ', connector: 'public', claim: 'analopez' });
    expect(v.device).toMatch(/^visitor:[0-9a-f]{12}$/);
    expect(d.roleOf(v.device)).toBe('visitor');
    expect(d.connectorOf(v.device)).toBe('public');
    expect(d.list()[0]).toMatchObject({ role: 'visitor', person: 'Ana López', connector: 'public', claim: 'analopez' });
    expect(d.claimOf(v.device)).toBe('analopez');
    expect(d.auth(v.token)).toBe(v.device);
    await d.flush();
    expect(await readFile(path, 'utf8')).not.toContain(v.token);
    expect((await reopen()).connectorOf(v.device)).toBe('public');
    expect(d.guests()).toEqual([]);   // no guest, no operator: a visitor has no standing of its own
  });

  it('over `max` the one never used goes first, then the least recently seen', async () => {
    const { d, tick } = await store();
    const a = d.enroll({ person: 'A', connector: 'c', claim: 'a', max: 3 });
    const b = d.enroll({ person: 'B', connector: 'c', claim: 'b', max: 3 });
    const c = d.enroll({ person: 'C', connector: 'c', claim: 'c', max: 3 });
    tick(120_000);
    expect(d.auth(a.token)).toBe(a.device);   // A and C are used, B never
    expect(d.auth(c.token)).toBe(c.device);
    const e = d.enroll({ person: 'E', connector: 'c', claim: 'e', max: 3 });
    expect(d.list().map((x) => x.person).sort()).toEqual(['A', 'C', 'E']);
    expect(d.auth(b.token)).toBeNull();
    tick(120_000);
    d.auth(c.token); d.auth(e.token);
    d.enroll({ person: 'F', connector: 'c', claim: 'f', max: 3 });
    expect(d.list().map((x) => x.person).sort()).toEqual(['C', 'E', 'F']);   // A, the least recently seen, went
  });

  it('a device keeps its newest three sessions: a refresh does not pile them up', async () => {
    const { d } = await store();
    const v = d.enroll({ person: 'A', connector: 'c', claim: 'a' });
    const cookies = [1, 2, 3, 4, 5].map(() => d.openSession(v.device));
    expect(cookies.map((c) => d.session(c))).toEqual([null, null, v.device, v.device, v.device]);
  });

  it('a visitor enrolled before names had owners (no claim) is dropped at load, with its sessions; a claimed one stays', async () => {
    const { d, path, reopen } = await store();
    const old = d.enroll({ person: 'Viejo', connector: 'public' });   // no claim: what the first public connector made
    const own = d.enroll({ person: 'Ana', connector: 'public', claim: 'ana' });
    d.openSession(old.device);
    await d.flush();
    const again = await reopen();
    expect(again.list().map((x) => x.device)).toEqual([own.device]);
    await again.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).devices).toHaveLength(1);
  });

  it('claimName keeps only a salt and a scrypt hash; the password is never in the file or the log', async () => {
    const { d, path, lines } = await store();
    const r = await d.claimName({ name: ' A  n a', password: 'mi clave secreta' });
    expect(r).toEqual({ ok: true, key: 'ana', name: 'A n a' });
    await d.flush();
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain('mi clave secreta');
    expect(JSON.parse(raw).names[0]).toMatchObject({ key: 'ana', used: false });
    expect(JSON.parse(raw).names[0].hash).toMatch(/^[0-9a-f]{64}$/);
    expect(lines.join('\n')).not.toContain('mi clave secreta');
    expect(await d.claimName({ name: 'x', password: 'corta' })).toEqual({ error: 'password' });
    expect(await d.claimName({ name: '...', password: 'una clave larga' })).toEqual({ error: 'name' });
  });

  it('forgetName: the name is free, the person\'s connections end, the count comes back; unknown: null', async () => {
    const { d } = await store();
    await d.claimName({ name: 'Ana', password: 'una clave larga' });
    const a = d.enroll({ person: 'Ana', connector: 'p', claim: 'ana' }), b = d.enroll({ person: 'Ana', connector: 'p', claim: 'ana' });
    const other = d.enroll({ person: 'Bo', connector: 'p', claim: 'bo' });
    expect(d.forgetName('A N A')).toBe(2);
    expect([d.auth(a.token), d.auth(b.token), d.auth(other.token)]).toEqual([null, null, other.device]);
    expect(d.forgetName('ana')).toBeNull();
    expect((await d.claimName({ name: 'Ana', password: 'otra clave larga' })).ok).toBe(true);
  });
});

describe('name codes (a reserved name handed to its owner)', () => {
  const PW = 'una clave larga';
  it('claims its own name once, with a password of the right length; a spent code is not good again', async () => {
    const { d } = await store();
    const { code, name } = d.issue(null, { name: 'A n a' });
    expect(name).toBe('A n a');
    expect(await d.claimName({ name: 'ana', password: 'corta', code })).toEqual({ error: 'password' });   // a correctable mistake does not spend it
    expect(await d.claimName({ name: 'ana', password: PW, code })).toMatchObject({ ok: true, key: 'ana' });
    d.forgetName('ana');
    expect(await d.claimName({ name: 'ana', password: PW, code })).toEqual({ error: 'code' });
  });

  it('two simultaneous claims: one takes the name, the other is a password check on it', async () => {
    const { d } = await store();
    const { code } = d.issue(null, { name: 'Ana' });
    const [a, b] = await Promise.all([d.claimName({ name: 'Ana', password: PW, code }), d.claimName({ name: 'Ana', password: 'otra clave larga', code })]);
    expect(a.ok).toBe(true);
    expect(b).toEqual({ error: 'wrong' });
  });

  it('is tied to its name; a taken name ignores the code; no code asked when `code` is undefined', async () => {
    const { d } = await store();
    const { code } = d.issue(null, { name: 'Ana' });
    expect(await d.claimName({ name: 'Eva', password: PW, code })).toEqual({ error: 'code' });
    expect(await d.claimName({ name: 'Ana', password: PW, code: '' })).toEqual({ error: 'code' });
    expect((await d.claimName({ name: 'Ana', password: PW, code })).ok).toBe(true);
    expect((await d.claimName({ name: 'Ana', password: PW, code: 'x' })).ok).toBe(true);
    expect((await d.claimName({ name: 'Eva', password: PW })).ok).toBe(true);
    expect(d.isClaimed('e v a')).toBe(true);
    expect(d.isClaimed('nadie')).toBe(false);
  });

  it('expires after CODE_MS', async () => {
    const { d, tick } = await store();
    const { code } = d.issue(null, { name: 'Ana' });
    tick(CODE_MS + 1);
    expect(await d.claimName({ name: 'Ana', password: PW, code })).toEqual({ error: 'code' });
  });

  it('never pairs a device (with or without `as`), and no pairing code claims a name', async () => {
    const { d } = await store();
    const { code } = d.issue(null, { name: 'Ana' });
    expect(d.pair({ code, device: 'x' })).toBeNull();
    expect(d.pair({ code, device: 'x', as: 'connector' })).toBeNull();
    for (const other of [d.issue('tablet'), d.issue(null, { guest: 'Eva' })]) expect(await d.claimName({ name: 'Ana', password: PW, code: other.code })).toEqual({ error: 'code' });
    expect(await d.claimName({ name: 'Ana', password: PW, code })).toMatchObject({ ok: true });
  });

  it('WRONG_MAX wrong name codes void the name codes only; wrong pairing codes void the pairing codes only', async () => {
    const { d } = await store();
    const n = d.issue(null, { name: 'Ana' }), p = d.issue('tablet');
    for (let i = 0; i < WRONG_MAX; i++) d.pair({ code: '00000000' });   // wrong pairing codes: a name code is not the target
    expect(d.pair({ code: p.code })).toBeNull();   // …the pairing codes are void
    expect((await d.claimName({ name: 'Ana', password: PW, code: n.code })).ok).toBe(true);   // …the name code is not
    const m = d.issue(null, { name: 'Eva' }), q = d.issue('phone');
    for (let i = 0; i < WRONG_MAX; i++) await d.claimName({ name: 'Eva', password: PW, code: '00000000' });
    expect(await d.claimName({ name: 'Eva', password: PW, code: m.code })).toEqual({ error: 'code' });
    expect(d.pair({ code: q.code })).toMatchObject({ device: 'phone' });
  });

  it('a name with nothing to compare gives no code', async () => {
    const { d } = await store();
    expect(d.issue(null, { name: '¿?' })).toBeNull();
  });
});
