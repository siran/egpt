// HMAC-SHA256 signing of bus events, against forgery: a peer without the shared key cannot make a
// valid _sig. Bodies are not encrypted.
// signEvent adds _sig (base64url HMAC over canonical JSON without the two fields) and _sig_v
// (scheme version). Canonical JSON sorts keys recursively so equal events sign alike. Web Crypto
// works in both the browser and Node.

const SIG_VERSION = 1;
const HMAC_ALGO = { name: 'HMAC', hash: 'SHA-256' };
const _enc = new TextEncoder();

export function canonicalize(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    out[k] = canonicalize(value[k]);
  }
  return out;
}

export function canonicalString(value) {
  return JSON.stringify(canonicalize(value));
}

function bytesToBase64Url(bytes) {
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64UrlToBytes(s) {
  if (typeof s !== 'string') throw new Error('base64UrlToBytes: not a string');
  let p = s.replace(/-/g, '+').replace(/_/g, '/');
  while (p.length % 4) p += '=';
  const str = atob(p);
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
  return bytes;
}

export function keyToString(bytes) { return bytesToBase64Url(bytes); }
export function keyFromString(s)   { return base64UrlToBytes(s); }

// A 256-bit random key as base64url, storable as one string.
export async function generateKey() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return keyToString(bytes);
}

async function _importKey(keyBytes) {
  if (!(keyBytes instanceof Uint8Array)) {
    throw new Error('importKey: keyBytes must be Uint8Array (use keyFromString first)');
  }
  return globalThis.crypto.subtle.importKey('raw', keyBytes, HMAC_ALGO, false, ['sign', 'verify']);
}

// A new event with _sig and _sig_v; earlier ones are stripped first.
export async function signEvent(event, keyBytes) {
  const ck = await _importKey(keyBytes);
  const { _sig: _drop1, _sig_v: _drop2, ...payload } = event ?? {};
  const data = _enc.encode(canonicalString(payload));
  const sig = await globalThis.crypto.subtle.sign('HMAC', ck, data);
  return { ...payload, _sig: bytesToBase64Url(new Uint8Array(sig)), _sig_v: SIG_VERSION };
}

// 'valid', 'invalid' (forged or tampered) or 'missing' (unsigned; the caller decides).
export async function verifyEvent(event, keyBytes) {
  if (!event || typeof event !== 'object') return 'missing';
  if (typeof event._sig !== 'string') return 'missing';
  const { _sig, _sig_v: _drop, ...payload } = event;
  const data = _enc.encode(canonicalString(payload));
  let sigBytes;
  try { sigBytes = base64UrlToBytes(_sig); }
  catch { return 'invalid'; }
  const ck = await _importKey(keyBytes);
  const ok = await globalThis.crypto.subtle.verify('HMAC', ck, sigBytes, data);
  return ok ? 'valid' : 'invalid';
}
