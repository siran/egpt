// app-devices.mjs — the app limb's paired devices (app.mjs). /pair issues a one-time 8-digit code, valid
// CODE_MS; POST /app/pair trades it for a token. Only sha256(token) is kept, with the device's name and
// when it paired and was last seen, in <EGPT_HOME>/state/app-devices.json. WRONG_MAX wrong codes void every pending one.
// A web UI session (POST /app/ui/session): a cookie for a paired device, valid SESSION_MS; its sha256, device and expiry
// kept in the same file, so a restart keeps it. A revoke or a re-pair of that name ends it.
// A device's role: "operator" (a record without one), or "guest" (API v1.0): /pair guest <name>'s code pairs a device
// named guest:<id> (its person's id, guestKey) with role and person (the name as typed) on its record. "visitor": a stranger's
// sign-in at a public connector (mcp.mjs, limbs.mcp.<name>.open): named visitor:<id> (a connection), with its person (the name it
// gave), its connector and its claim; at most `max` of them, the least used going first. A NAME is claimed with a password (scrypt,
// only salt and hash kept, in the same file): the first to take it owns it; the person is the claim, not the connection. "connector": the MCP
// door's (mcp.mjs), paired as: 'connector' by an operator's code alone; its token only ever refreshes, a session is its access.
import { randomBytes, randomInt, createHash, timingSafeEqual, scrypt } from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { stripInvisible } from '../invisible.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';

export const CODE_MS = 10 * 60_000;
export const WRONG_MAX = 5;
export const SESSION_MS = 12 * 3600_000;
export const CLAIMS_MAX = 500;             // claimed names: a never-used one makes room, a used one never does (the claim is refused: 'full')
export const NAME_WRONG_MAX = 5;           // wrong passwords for one name (from any connection) before it stops being tried…
export const LOCK_MS = 15 * 60_000;        // …for this long from the fifth; a refused try does not extend it, and a connection already signed in is not touched
export const PASSWORD_MIN = 8, PASSWORD_MAX = 200;
const SCRYPT = { N: 32768, r: 8, p: 1 };   // 32 MiB each; at most SCRYPT_PARALLEL at a time, async: the event loop is never held
const SCRYPT_PARALLEL = 2;
const SEEN_MS = 60_000;   // last_seen is written at most this often
const NAME_MAX = 40;
const SESSIONS_PER_DEVICE = 3;   // a device's newest sessions; a refresh does not pile them up

// A name as the open connector compares it: letters and digits only, no case, no accents, no spacing, punctuation or width.
export const foldName = (s) => stripInvisible(String(s ?? '')).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const sha = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const iso = (ms) => new Date(ms).toISOString();
export const deviceName = (v) => [...stripInvisible(String(v ?? '')).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('');
// A guest's id is guest:<key>: what allowed_users names, its lines' sender id. The key: the name folded to a-z 0-9 _ -;
// '' when nothing is left, or when it is 12 hex (a door's key shape, app.mjs).
export const GUEST_PREFIX = 'guest:';
export const isGuestId = (id) => String(id ?? '').toLowerCase().startsWith(GUEST_PREFIX);
export const guestKey = (name) => {
  const k = deviceName(name).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32).replace(/-$/, '');
  return /^[0-9a-f]{12}$/.test(k) ? '' : k;
};

export function createAppDevices({ path, now = () => Date.now(), log = () => {}, scrypt: cost = SCRYPT, claimsMax = CLAIMS_MAX }) {
  let devices = [];   // { device, sha256 (hex), created, last_seen, role?, person? }
  let pending = [];   // { hash, device, until, role?, person? }
  let sessions = [];  // { hash, device, until }
  let wrong = 0, nameWrong = 0;   // wrong codes: pairing's, and name codes' (apart: a stranger's guesses void only the name codes)
  let names = [];    // claimed names: { key (foldName), name (as first typed), salt, hash (hex), created, used }
  const tries = new Map();   // name key → { fails, last, until }: wrong passwords, in memory
  const serial = makeSerialByKey(), slots = { busy: 0, wait: [] };
  const seenAt = new Map();
  let revoked = () => {};
  const gone = (name) => { sessions = sessions.filter((s) => s.device !== name); revoked(name); };
  let saving = Promise.resolve();
  const save = () => (saving = saving.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    const n = now(), kept = sessions.filter((s) => s.until > n).map((s) => ({ sha256: s.hash.toString('hex'), device: s.device, until: iso(s.until) }));
    await writeFile(`${path}.tmp`, `${JSON.stringify({ devices, sessions: kept, names }, null, 2)}\n`, 'utf8');
    await rename(`${path}.tmp`, path);
  }).catch((e) => log(`could not save ${path} — ${e?.message ?? e}`)));
  const named = (name) => devices.find((d) => d.device.toLowerCase() === name.toLowerCase());

  async function load() {
    try {
      const doc = JSON.parse(await readFile(path, 'utf8'));
      const all = (Array.isArray(doc?.devices) ? doc.devices : []).filter((d) => typeof d?.device === 'string' && /^[0-9a-f]{64}$/.test(d?.sha256 ?? ''));
      devices = all.filter((d) => d.role !== 'visitor' || d.claim);   // a visitor with no claimed name (before names had owners) signs in again
      names = (Array.isArray(doc?.names) ? doc.names : []).filter((c) => typeof c?.key === 'string' && c.key && /^[0-9a-f]+$/.test(c?.salt ?? '') && /^[0-9a-f]+$/.test(c?.hash ?? ''));
      if (devices.length !== all.length) save();
      const n = now();
      sessions = (Array.isArray(doc?.sessions) ? doc.sessions : [])
        .filter((s) => typeof s?.device === 'string' && /^[0-9a-f]{64}$/.test(s?.sha256 ?? '') && Date.parse(s?.until) > n)
        .map((s) => ({ hash: Buffer.from(s.sha256, 'hex'), device: s.device, until: Date.parse(s.until) }));
    } catch (e) { if (e?.code !== 'ENOENT') log(`${path} unreadable (${e?.message ?? e}) — no paired devices`); }
  }

  // A new code for `device` (the /pair argument; empty: the name the app sends). guest: a person's name, the code a guest
  // device's ({ code, until, guest: <id>, name }); null when the name gives no key.
  // name: a code that claims that reserved name at the open connector (role 'name', tied to the folded name; pair() never takes it).
  function issue(device, { guest = null, name = null } = {}) {
    if (name != null) {
      const key = foldName(name);
      if (!key) return null;
      const code = String(randomInt(0, 100_000_000)).padStart(8, '0'), until = now() + CODE_MS;
      pending = [...pending.filter((p) => p.until > now()), { hash: sha(code), device: '', role: 'name', name: key, until }];
      nameWrong = 0;
      return { code, until, name: deviceName(name) };
    }
    const key = guest == null ? null : guestKey(guest);
    if (key === '') return null;
    const person = key ? { device: `${GUEST_PREFIX}${key}`, role: 'guest', person: deviceName(guest) } : { device: deviceName(device) };
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const until = now() + CODE_MS;
    pending = [...pending.filter((p) => p.until > now()), { hash: sha(code), ...person, until }];
    wrong = 0;
    return { code, until, ...(key ? { guest: person.device, name: person.person } : {}) };
  }

  // { token, device, role, person? } for a pending, unexpired code (then spent); null otherwise. A device of the same name is replaced.
  // as: 'connector' takes an operator's code only (a guest's counts as a wrong one) and names the device connector:<name>.
  function pair({ code, device, as = null } = {}) {
    const n = now();
    pending = pending.filter((p) => p.until > n);
    const hash = sha(typeof code === 'string' ? code.trim() : '');
    const hit = pending.find((p) => same(p.hash, hash) && p.role !== 'name' && !(as && p.role));
    if (!hit) {
      if (++wrong >= WRONG_MAX) {
        if (pending.length) log(`${WRONG_MAX} wrong pairing codes — every pending code is void; /pair again`);
        pending = pending.filter((p) => p.role === 'name');
        wrong = 0;
      }
      return null;
    }
    pending = pending.filter((p) => p !== hit);
    const name = as ? `${as}:${hit.device || deviceName(device) || as}` : hit.device || deviceName(device) || 'device';
    const token = randomBytes(32).toString('base64url');
    const old = named(name);
    const guest = as ? { role: as } : hit.role ? { role: hit.role, person: hit.person } : {};
    devices = [...devices.filter((d) => d !== old), { device: name, sha256: sha(token).toString('hex'), created: iso(n), last_seen: iso(n), ...guest }];
    if (old) gone(old.device);
    seenAt.set(name, n);
    save();
    log(`device "${name}" paired${as || hit.role ? ` (${as ?? hit.role})` : ''}${old ? ' (it replaces the one of that name)' : ''}`);
    return { token, device: name, role: as ?? hit.role ?? 'operator', ...(hit.person ? { person: hit.person } : {}) };
  }

  // A visitor's connection: { token, device } named visitor:<id>, bound to `connector` and to `claim` (a name claimed below), `person` its name. Over `max`
  // (visitors of any connector) the one never used, else the least recently seen, is dropped first.
  function enroll({ person, connector, claim, client, max = 200 } = {}) {
    const n = now(), mine = devices.filter((d) => d.role === 'visitor');
    const rank = (d) => (d.last_seen === d.created ? 0 : 1);
    const order = [...mine].sort((a, b) => rank(a) - rank(b) || (a.last_seen < b.last_seen ? -1 : a.last_seen > b.last_seen ? 1 : 0));
    for (const d of order.slice(0, Math.max(0, mine.length - max + 1))) revoke(d.device);
    const name = `visitor:${randomBytes(6).toString('hex')}`, token = randomBytes(32).toString('base64url');
    devices = [...devices, { device: name, sha256: sha(token).toString('hex'), created: iso(n), last_seen: iso(n), role: 'visitor', person: deviceName(person), connector, claim, ...(client ? { client } : {}) }];
    seenAt.set(name, n);
    save();
    log(`device "${name}" enrolled (visitor of ${connector})`);
    return { token, device: name };
  }

  // A name code for `key`, spent: true; else false. WRONG_MAX wrong ones void every pending name code (and only those).
  function spendNameCode(key, code) {
    const n = now(), hash = sha(typeof code === 'string' ? code.trim() : '');
    pending = pending.filter((p) => p.until > n);
    const hit = pending.find((p) => p.role === 'name' && p.name === key && same(p.hash, hash));
    if (!hit) {
      if (++nameWrong >= WRONG_MAX) {
        if (pending.some((p) => p.role === 'name')) log(`${WRONG_MAX} wrong name codes — every pending name code is void; /pair name again`);
        pending = pending.filter((p) => p.role !== 'name');
        nameWrong = 0;
      }
      return false;
    }
    pending = pending.filter((p) => p !== hit);
    return true;
  }

  // scrypt of a password, off the event loop and at most SCRYPT_PARALLEL at a time (each holds 32 MiB while it runs).
  const derive = async (password, salt) => {
    if (slots.busy >= SCRYPT_PARALLEL) await new Promise((go) => slots.wait.push(go));
    slots.busy++;
    try { return await new Promise((ok, no) => scrypt(password, salt, 32, { ...cost, maxmem: 128 * cost.N * cost.r * 2 }, (e, k) => (e ? no(e) : ok(k)))); }
    finally { slots.busy--; slots.wait.shift()?.(); }
  };

  // Claim a name, or come back to it: { ok, key, name } (name as its owner first typed it; key: what its sender id is made of), or
  // { error }: 'name' (nothing to compare), 'password' (length), 'code' (see `code`), 'wrong', 'locked' (see LOCK_MS: only new sign-ins wait), 'full'.
  // code (a string, even empty): a free name is taken only with a pending name code for it, spent after the password's length is
  // checked and the room found; a taken name ignores it. undefined: no code needed.
  // A free name is taken with this password; a taken one signs in with its own. One at a time per name, so two claims of one name at
  // the same moment are the first's, then a return (or a wrong password) for the second.
  const claimName = ({ name, password, code } = {}) => {
    const shown = deviceName(name), key = foldName(shown), len = [...String(password ?? '')].length;
    if (!key) return Promise.resolve({ error: 'name' });
    if (typeof password !== 'string' || len < PASSWORD_MIN || len > PASSWORD_MAX) return Promise.resolve({ error: 'password' });
    return serial(key, async () => {
      const have = names.find((c) => c.key === key), n = now();
      if (!have) {
        if (names.length >= claimsMax && !names.some((c) => !c.used)) return { error: 'full' };
        if (code !== undefined && !spendNameCode(key, code)) return { error: 'code' };
        const salt = randomBytes(16), hash = await derive(password, salt);
        if (names.length >= claimsMax) {   // room: the oldest name nobody has used. A name that was used is never given up.
          const idle = names.filter((c) => !c.used).sort((a, b) => (a.created < b.created ? -1 : 1))[0];
          if (!idle) return { error: 'full' };
          forgetName(idle.key);
        }
        names = [...names, { key, name: shown, salt: salt.toString('hex'), hash: hash.toString('hex'), created: iso(now()), used: false }];
        save();
        log(`name "${shown}" claimed`);
        return { ok: true, key, name: shown };
      }
      const t = tries.get(key);
      if (t?.until > n) return { error: 'locked' };
      const hash = await derive(password, Buffer.from(have.salt, 'hex'));
      if (same(hash, Buffer.from(have.hash, 'hex'))) { tries.delete(key); return { ok: true, key, name: have.name }; }
      const fails = (t && now() - t.last < LOCK_MS ? t.fails : 0) + 1;
      tries.set(key, { fails: fails >= NAME_WRONG_MAX ? 0 : fails, last: now(), until: fails >= NAME_WRONG_MAX ? now() + LOCK_MS : 0 });
      for (const [k, v] of tries) if (now() - v.last >= LOCK_MS && v.until <= now()) tries.delete(k);
      if (fails >= NAME_WRONG_MAX) log(`name "${have.name}": ${NAME_WRONG_MAX} wrong passwords — new sign-ins for it wait ${LOCK_MS / 60_000} min`);
      return { error: 'wrong' };
    });
  };
  // A name freed, and every connection of its person ended: how many (null: no such name). (A ban is on the sender id, which is the name's: it stays.)
  function forgetName(name) {
    const key = foldName(name), had = names.some((c) => c.key === key);
    if (!had) return null;
    names = names.filter((c) => c.key !== key);
    const mine = devices.filter((d) => d.claim === key).map((d) => d.device);
    for (const d of mine) revoke(d);
    tries.delete(key);
    save();
    log(`name "${key}" forgotten (${mine.length} connection(s) ended)`);
    return mine.length;
  }
  const isClaimed = (name) => { const key = foldName(name); return !!key && names.some((c) => c.key === key); };
  // The claim a connection belongs to (its key), once; the first call it makes marks the name used.
  const claimOf = (device) => (device ? named(device)?.claim ?? null : null);
  const markUsed = (key) => { const c = names.find((x) => x.key === key); if (c && !c.used) { c.used = true; save(); } };

  // The device's token replaced by a new one (a refresh): { token, device }; null for a token no device holds.
  function rotate(token) {
    const d = typeof token === 'string' && token ? devices.find((x) => same(Buffer.from(x.sha256, 'hex'), sha(token))) : null;
    if (!d) return null;
    const fresh = randomBytes(32).toString('base64url');
    d.sha256 = sha(fresh).toString('hex');
    save();
    return { token: fresh, device: d.device };
  }

  const seen = (d) => {
    const n = now();
    if (n - (seenAt.get(d.device) ?? 0) >= SEEN_MS) { seenAt.set(d.device, n); d.last_seen = iso(n); save(); }
    return d.device;
  };

  // The device a bearer token belongs to, or null.
  function auth(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = sha(token);
    const d = devices.find((x) => same(Buffer.from(x.sha256, 'hex'), hash));
    return d ? seen(d) : null;
  }

  // A new session cookie's value for a paired device.
  function openSession(device) {
    const n = now(), cookie = randomBytes(32).toString('base64url');
    sessions = [...sessions.filter((s) => s.until > n && s.device !== device), ...sessions.filter((s) => s.until > n && s.device === device).slice(-(SESSIONS_PER_DEVICE - 1)), { hash: sha(cookie), device, until: n + SESSION_MS }];
    save();
    return cookie;
  }

  // The device a session cookie belongs to, or null.
  function session(cookie) {
    if (typeof cookie !== 'string' || !cookie) return null;
    const n = now(), hash = sha(cookie);
    const s = sessions.find((x) => x.until > n && same(x.hash, hash));
    const d = s && named(s.device);
    return d ? seen(d) : null;
  }

  const list = () => devices.map(({ device, created, last_seen, role, person, connector, claim, client }) => ({ device, role: role ?? 'operator', ...(person ? { person } : {}), ...(connector ? { connector } : {}), ...(claim ? { claim } : {}), ...(client ? { client } : {}), created, last_seen }));
  const clientOf = (name) => (name ? named(name)?.client ?? null : null);   // which app signed the connection in, when it is not the first one (the default)
  const connectorOf = (name) => (name ? named(name)?.connector ?? null : null);
  const roleOf = (name) => { const d = name ? named(name) : null; return d ? d.role ?? 'operator' : null; };
  // A guest device's person { id, name }; null for any other (a role written by hand, without a person, is no one).
  const personOf = (name) => { const d = name ? named(name) : null; return d?.role === 'guest' && d.person && isGuestId(d.device) ? { id: d.device.toLowerCase(), name: d.person } : null; };
  const guests = () => devices.map((d) => personOf(d.device)).filter(Boolean);

  function revoke(name) {
    const d = named(deviceName(name));
    if (!d) return false;
    devices = devices.filter((x) => x !== d);
    save();
    gone(d.device);
    log(`device "${d.device}" revoked`);
    return true;
  }

  // Every paired device, guests included, as revoke does each: the names revoked.
  function revokeAll() {
    const names = devices.map((d) => d.device);
    devices = [];
    save();
    for (const n of names) { gone(n); log(`device "${n}" revoked`); }
    return names;
  }

  return { load, issue, pair, enroll, claimName, isClaimed, forgetName, claimOf, markUsed, rotate, auth, openSession, session, list, roleOf, connectorOf, clientOf, personOf, guests, revoke, revokeAll, onRevoke: (fn) => { revoked = fn; }, flush: () => saving };
}
