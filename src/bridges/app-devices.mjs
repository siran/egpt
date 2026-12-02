// app-devices.mjs — the app limb's paired devices (app.mjs). /pair issues a one-time 8-digit code, valid
// CODE_MS; POST /app/pair trades it for a token. Only sha256(token) is kept, with the device's name and
// when it paired and was last seen, in <EGPT_HOME>/state/app-devices.json. WRONG_MAX wrong codes void every pending one.
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { stripInvisible } from '../invisible.mjs';

export const CODE_MS = 10 * 60_000;
export const WRONG_MAX = 5;
const SEEN_MS = 60_000;   // last_seen is written at most this often
const NAME_MAX = 40;

const sha = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const iso = (ms) => new Date(ms).toISOString();
export const deviceName = (v) => [...stripInvisible(String(v ?? '')).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('');

export function createAppDevices({ path, now = () => Date.now(), log = () => {} }) {
  let devices = [];   // { device, sha256 (hex), created, last_seen }
  let pending = [];   // { hash, device, until }
  let wrong = 0;
  const seenAt = new Map();
  let revoked = () => {};
  let saving = Promise.resolve();
  const save = () => (saving = saving.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, `${JSON.stringify({ devices }, null, 2)}\n`, 'utf8');
    await rename(`${path}.tmp`, path);
  }).catch((e) => log(`could not save ${path} — ${e?.message ?? e}`)));
  const named = (name) => devices.find((d) => d.device.toLowerCase() === name.toLowerCase());

  async function load() {
    try {
      const doc = JSON.parse(await readFile(path, 'utf8'));
      devices = (Array.isArray(doc?.devices) ? doc.devices : []).filter((d) => typeof d?.device === 'string' && /^[0-9a-f]{64}$/.test(d?.sha256 ?? ''));
    } catch (e) { if (e?.code !== 'ENOENT') log(`${path} unreadable (${e?.message ?? e}) — no paired devices`); }
  }

  // A new code for `device` (the /pair argument; empty: the name the app sends).
  function issue(device) {
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const until = now() + CODE_MS;
    pending = [...pending.filter((p) => p.until > now()), { hash: sha(code), device: deviceName(device), until }];
    wrong = 0;
    return { code, until };
  }

  // { token, device } for a pending, unexpired code (then spent); null otherwise. A device of the same name is replaced.
  function pair({ code, device } = {}) {
    const n = now();
    pending = pending.filter((p) => p.until > n);
    const hash = sha(typeof code === 'string' ? code.trim() : '');
    const hit = pending.find((p) => same(p.hash, hash));
    if (!hit) {
      if (++wrong >= WRONG_MAX) {
        if (pending.length) log(`${WRONG_MAX} wrong pairing codes — every pending code is void; /pair again`);
        pending = [];
        wrong = 0;
      }
      return null;
    }
    pending = pending.filter((p) => p !== hit);
    const name = hit.device || deviceName(device) || 'device';
    const token = randomBytes(32).toString('base64url');
    const old = named(name);
    devices = [...devices.filter((d) => d !== old), { device: name, sha256: sha(token).toString('hex'), created: iso(n), last_seen: iso(n) }];
    if (old) revoked(old.device);
    seenAt.set(name, n);
    save();
    log(`device "${name}" paired${old ? ' (it replaces the one of that name)' : ''}`);
    return { token, device: name };
  }

  // The device a bearer token belongs to, or null.
  function auth(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = sha(token);
    const d = devices.find((x) => same(Buffer.from(x.sha256, 'hex'), hash));
    if (!d) return null;
    const n = now();
    if (n - (seenAt.get(d.device) ?? 0) >= SEEN_MS) { seenAt.set(d.device, n); d.last_seen = iso(n); save(); }
    return d.device;
  }

  const list = () => devices.map(({ device, created, last_seen }) => ({ device, created, last_seen }));

  function revoke(name) {
    const d = named(deviceName(name));
    if (!d) return false;
    devices = devices.filter((x) => x !== d);
    save();
    revoked(d.device);
    log(`device "${d.device}" revoked`);
    return true;
  }

  return { load, issue, pair, auth, list, revoke, onRevoke: (fn) => { revoked = fn; }, flush: () => saving };
}
