// Read the brain Chrome profile's saved login for a domain: no CDP command triggers Chrome's own
// autofill, so the spine reads and decrypts the password and login.mjs types it. Nothing here is
// logged, returned to a being or posted.
// Steps: os_crypt.encrypted_key from Local State (drop the "DPAPI" prefix); DPAPI-unprotect it via
// PowerShell (only the encrypted blob goes on the command line); copy Default/Login Data (Chrome
// locks it) and read `logins` with node:sqlite; AES-256-GCM-decrypt a row of the same registrable
// domain (v10/v11: nonce [3:15], tag last 16). The I/O calls are injectable for tests.

import { readFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';

function hostnameOf(urlOrHost) {
  const s = String(urlOrHost || '').trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try { return new URL(s).hostname.toLowerCase() || null; } catch { return null; }
  }
  return s.replace(/^\/+/, '').split('/')[0].split(':')[0].toLowerCase() || null;
}

// Registrable domain as the last two labels, so home.x.com matches a login saved for www.x.com.
// Multi-part public suffixes (co.uk) are not handled.
function registrableDomain(urlOrHost) {
  const host = hostnameOf(urlOrHost);
  if (!host) return null;
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.') || null;
  return labels.slice(-2).join('.');
}

// node:sqlite returns BLOBs as Uint8Array.
function toBuf(x) {
  if (Buffer.isBuffer(x)) return x;
  if (x instanceof Uint8Array || Array.isArray(x)) return Buffer.from(x);
  return null;
}

// v10/v11 is AES-256-GCM; anything else -> null so the row is skipped. Never throws.
function decryptPassword(value, aesKey) {
  const buf = toBuf(value);
  if (!buf || buf.length < 3 + 12 + 16) return null;         // prefix + nonce + tag minimum
  const scheme = buf.subarray(0, 3).toString('latin1');
  if (scheme !== 'v10' && scheme !== 'v11') return null;
  try {
    const nonce = buf.subarray(3, 15);
    const tag = buf.subarray(buf.length - 16);
    const ciphertext = buf.subarray(15, buf.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', aesKey, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch { return null; }
}

// Embeds only the encrypted key blob, never a password. Add-Type is needed on PowerShell 5.1.
function dpapiUnprotectScript(encKeyBlobB64) {
  return [
    'Add-Type -AssemblyName System.Security;',
    `$b=[Convert]::FromBase64String('${encKeyBlobB64}');`,
    '$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($k)',
  ].join(' ');
}

// Its errors carry only an exit code. stdout is the AES key: the caller must not log it.
function defaultRunPowerShell(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 20 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`DPAPI unprotect failed (powershell exit ${r.status})`);
  return r.stdout;
}

// Copy the locked Login Data and read `logins`. node:sqlite is imported lazily, as it warns that
// it is experimental.
async function defaultReadLogins(loginDataPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'egpt-cred-'));
  const tmp = join(dir, 'Login Data');
  try {
    copyFileSync(loginDataPath, tmp);
    const db = new DatabaseSync(tmp, { readOnly: true });
    try { return db.prepare('SELECT origin_url, username_value, password_value FROM logins').all(); }
    finally { db.close(); }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp copy — best-effort */ }
  }
}

/**
 * The saved { username, password } for `domain` (by registrable domain), or null if there is none
 * or decryption fails; never throws. The password is plaintext: the caller types it and nulls it.
 *
 * @param {object} o
 * @param {string} o.profilePath  the Chrome user-data-dir
 * @param {string} o.domain       host or URL
 * @param {object} [seams]  readFile, runPowerShell, readLogins (test seams)
 * @returns {Promise<{username:string,password:string}|null>}
 */
export async function readChromeCredential({ profilePath, domain } = {}, {
  readFile = (p) => readFileSync(p, 'utf8'),
  runPowerShell = defaultRunPowerShell,
  readLogins = defaultReadLogins,
} = {}) {
  try {
    if (!profilePath || !domain) return null;
    const target = registrableDomain(domain);
    if (!target) return null;

    // 1. The encrypted master key from Local State.
    let localState;
    try { localState = JSON.parse(readFile(join(profilePath, 'Local State'))); } catch { return null; }
    const encKeyB64 = localState?.os_crypt?.encrypted_key;
    if (!encKeyB64) return null;
    let keyBlob = Buffer.from(String(encKeyB64), 'base64');
    if (keyBlob.length >= 5 && keyBlob.subarray(0, 5).toString('latin1') === 'DPAPI') keyBlob = keyBlob.subarray(5);

    // 2. DPAPI-unprotect it.
    const aesKey = Buffer.from(String(runPowerShell(dpapiUnprotectScript(keyBlob.toString('base64')))).trim(), 'base64');
    if (aesKey.length !== 32) return null;

    // 3. The saved logins.
    const rows = await readLogins(join(profilePath, 'Default', 'Login Data'));

    // 4. The first row of the same registrable domain that decrypts.
    for (const row of rows || []) {
      if (registrableDomain(row?.origin_url) !== target) continue;
      const password = decryptPassword(row?.password_value, aesKey);
      if (password == null) continue;
      const username = typeof row?.username_value === 'string' ? row.username_value : String(row?.username_value ?? '');
      return { username, password };
    }
    return null;
  } catch { return null; }
}
