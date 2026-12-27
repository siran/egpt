// Mint a token for a running Beeper Desktop without its settings UI. A token belongs to one
// install, and a session-0 service has no window to mint one in. The Desktop API has a local
// OAuth 2.1 server (authorization_code + PKCE, open registration); consent is a prompt inside the
// Beeper app, the one click that stops any local process from minting itself a key.
//
//   node src/tools/beeper-mint-token.mjs                 # mint against 23373
//   node src/tools/beeper-mint-token.mjs --port 23378
//   node src/tools/beeper-mint-token.mjs --name rodz-s1  # the client name the prompt shows
//   node src/tools/beeper-mint-token.mjs --json          # {token, account, port}
//
// Prints the token and its account; it does not write config.yaml (paste it under
// beeper.<name>.token). Aimed at a session-0 install it hangs forever, the prompt being in a
// window nobody sees: adopt the profile (setup/adopt-beeper-profile.ps1) or mint in session 1.
// To revoke: POST /oauth/revoke with body token=<token>.

import { createHash, randomBytes } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const PORT = Number(flag('port', 23373));
const CLIENT_NAME = flag('name', 'egpt');
const JSON_OUT = args.includes('--json');
const REDIRECT_URI = 'http://127.0.0.1:1/egpt-mint';  // never dialled: we read the code off the POST
const BASE = `http://127.0.0.1:${PORT}`;

const say = (...m) => { if (!JSON_OUT) console.log(...m); };
const die = (msg) => { console.error(msg); process.exit(1); };

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function api(path, init = {}) {
  const res = await fetch(BASE + path, init);
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function main() {
  // 1. A Beeper API answers /.well-known even unauthenticated.
  let meta;
  try {
    const r = await api('/.well-known/oauth-authorization-server');
    if (r.status !== 200) die(`${BASE}: no OAuth metadata (HTTP ${r.status}) — is this a Beeper Desktop API port?`);
    meta = r.body;
  } catch (e) {
    die(`${BASE}: nothing listening (${e?.message ?? e}). Run beeper-whoami.mjs --ports for the live map.`);
  }
  say(`${BASE} — Beeper Desktop API, OAuth issuer ${meta.issuer}`);

  // 2. Register a client; auth method "none", the PKCE verifier is the secret.
  const reg = await api('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (reg.status !== 200 && reg.status !== 201) die(`register failed: HTTP ${reg.status} ${JSON.stringify(reg.body)}`);
  const clientID = reg.body.client_id;

  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());

  // 3. Consent blocks until answered in the app, so say so first.
  say(`\n>>> APPROVE THE PROMPT IN BEEPER (it names the client "${CLIENT_NAME}"). Waiting...`);
  const auth = await api('/oauth/authorize/callback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'oauth2',
      clientInfo: { name: CLIENT_NAME, clientID },
      scopes: ['read', 'write'],
      redirectUri: REDIRECT_URI,
      scope: 'read write',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
    }),
  });
  if (auth.status !== 200 || !auth.body?.code) {
    const why = auth.body?.error?.message || auth.body?.error || JSON.stringify(auth.body);
    die(`not authorized: ${why}\n(denied, timed out, or the prompt had no window to appear in — see LIMIT in this file's header)`);
  }

  // 4. Exchange.
  const tok = await api('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: auth.body.code,
      redirect_uri: REDIRECT_URI,
      client_id: clientID,
      code_verifier: verifier,
    }),
  });
  if (tok.status !== 200 || !tok.body?.access_token) die(`token exchange failed: HTTP ${tok.status} ${JSON.stringify(tok.body)}`);
  const token = tok.body.access_token;

  // 5. Prove the token reads /v1/accounts.
  const who = await api('/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
  if (who.status !== 200) die(`minted, but it does not authenticate: HTTP ${who.status} ${JSON.stringify(who.body)}`);
  const matrix = (Array.isArray(who.body) ? who.body : []).find((a) => a.accountID === 'matrix');
  const account = matrix?.user?.email || matrix?.loginID || '(unknown)';

  if (JSON_OUT) { console.log(JSON.stringify({ port: PORT, account, token }, null, 2)); return; }
  say(`\nAccount : ${account}`);
  say(`Port    : ${PORT}  (discovered at boot, not configured — do not pin it)`);
  say(`Token   : ${token}`);
  say(`\nPaste into ~/.egpt/config/config.yaml:\n`);
  say(`  beeper:\n    <name>:\n      account: ${account}\n      token: ${token}`);
}

main().catch((e) => die(String(e?.stack || e)));
