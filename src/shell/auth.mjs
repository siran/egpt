// The shell socket's authentication, one definition for both ends (shell-port.mjs challenges,
// spine-link.mjs answers). Loopback is not an authenticator: Windows sandbox accounts can bind and
// dial 127.0.0.1, so each end proves it holds the shared token.
//   spine  → editor : { auth: 'challenge', nonce }   fresh 32 random bytes per socket
//   editor → spine  : { auth: 'response',  mac }     HMAC-SHA256(token, "egpt-shell:" + nonce)
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Appended to a refusal. Fail closed: no generated secret, no unauthenticated mode.
export const SHELL_TOKEN_HELP =
  'add a shared secret to ~/.egpt/config/config.yaml as `shell:` / `  token: <32+ random chars>`, then restart the spine AND the editor';

// The secret, from the config the caller already read.
export function shellTokenFrom(cfg) {
  const t = cfg?.shell?.token;
  return typeof t === 'string' ? t.trim() : '';
}

export function newNonce() { return randomBytes(32).toString('hex'); }

// Domain-separated, so the token's other HMAC uses cannot be replayed here.
export function authMac(token, nonce) {
  return createHmac('sha256', String(token ?? '')).update(`egpt-shell:${String(nonce ?? '')}`).digest('hex');
}

export function challengeFrame(nonce) { return JSON.stringify({ auth: 'challenge', nonce }); }
export function responseFrame(token, nonce) { return JSON.stringify({ auth: 'response', mac: authMac(token, nonce) }); }

// The normalized auth frame, or null. Call before reading a frame as text.
export function parseAuthFrame(raw) {
  const s = (typeof raw === 'string') ? raw : (raw?.toString?.() ?? '');
  try {
    const j = JSON.parse(s);
    if (j && typeof j === 'object' && (j.auth === 'challenge' || j.auth === 'response')) {
      return { auth: j.auth, nonce: typeof j.nonce === 'string' ? j.nonce : '', mac: typeof j.mac === 'string' ? j.mac : '' };
    }
  } catch { /* not JSON → not an auth frame */ }
  return null;
}

// Constant-time compare of two hex MACs.
export function macMatches(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
