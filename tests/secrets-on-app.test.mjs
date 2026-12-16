// secrets-on-app.test.mjs — the secrets page on the app limb's own server (limbs.app.public_url, operator 2026-12-15): served at
// /secret/<token>/… apart from the device auth, with the same claim cookie and 404s; the app's /app/* routes are untouched.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createSecretSessions, createSecretsPage, createSecretLink } from '../src/bridges/http-secrets.mjs';
import { json, readBody } from '../src/bridges/limb-panel.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

async function world({ enabled = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-secrets-app-'));
  const port = await freeSafeHttpPort();
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const audits = [], logs = [];
  const opened = [];
  const sessions = createSecretSessions({ onOpened: (s) => opened.push({ who: s.who }) });
  const page = createSecretsPage({ home: dir, sessions, base: '/', json, readBody, audit: (a) => audits.push(a), log: (m) => logs.push(m) });
  const app = await startAppBridge({
    port, stateDir: dir, devices, onLog: () => {}, beingOf: () => null, onIncoming: () => {},
    secretsPage: Object.assign((...a) => page(...a), { enabled: () => enabled }),
  });
  live.push(async () => { await app.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
  const link = createSecretLink({ sessions, appLimb: () => true, door: null, tunnel: null });
  const open = async () => {
    const r = await link.open({ who: 'An', operator: '@an', chatId: '!c', isOperator: true, node: true, appUrl: 'https://kg.example.org:8443' });
    return { ...r, token: /\/secret\/([A-Za-z0-9_-]{43})$/.exec(r.url)[1] };
  };
  const get = (path, init) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual', ...init });
  return { get, open, sessions, logs, port, opened };
}

describe('the secrets page on the app limb', () => {
  it('open -> claim (cookie) -> the form at once, all under /secret/<token>, with no device auth', async () => {
    const w = await world();
    const r = await w.open();
    expect(r.via).toBe('app_public_url');
    expect(r.url).toBe(`https://kg.example.org:8443/secret/${r.token}`);
    const first = await w.get(`/secret/${r.token}/`);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain(`action="/secret/${r.token}/claim"`);
    const claim = await w.get(`/secret/${r.token}/claim`, { method: 'POST' });
    expect(claim.status).toBe(303);
    const setCookie = claim.headers.get('set-cookie');
    expect(setCookie).toMatch(/^secret_session=[^;]+; HttpOnly; Secure; SameSite=Strict; Path=\/secret\/[A-Za-z0-9_-]{43}; Max-Age=\d+$/);
    expect(setCookie).toContain(`Path=/secret/${r.token};`);
    const cookie = setCookie.split(';')[0];
    expect(w.opened).toEqual([{ who: 'An' }]);
    const ok = await w.get(`/secret/${r.token}/`, { headers: { cookie } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-frame-options')).toBe('DENY');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect((await w.get(`/secret/${r.token}/api/list`, { headers: { cookie } })).status).toBe(200);
    expect((await w.get(`/secret/${r.token}/api/list`)).status).toBe(404);   // another browser, no cookie
  });

  it('an unknown token is 404 (and rate-limited), nothing else of /secret is served', async () => {
    const w = await world();
    expect((await w.get(`/secret/${'x'.repeat(43)}/`)).status).toBe(404);
    expect((await w.get('/secret/')).status).toBe(404);
    expect((await w.get('/secret')).status).toBe(404);
    expect(w.logs.some((l) => /unknown or expired token/.test(l))).toBe(true);
    for (let i = 0; i < 25; i++) await w.get(`/secret/${'y'.repeat(43)}/`);
    expect((await w.get(`/secret/${'y'.repeat(43)}/`)).status).toBe(429);
  });

  it("the app's own routes are unaffected: /app/* still needs a device", async () => {
    const w = await world();
    for (const path of ['/app/status', '/app/chats', '/app/node/work', '/app/ui/', '/app/files/x']) expect((await w.get(path)).status).toBe(401);
    expect((await w.get('/other')).status).toBe(404);
    expect((await w.get('/secretive/x')).status).toBe(404);
  });

  it('a path that tries to leave the page (../app) reaches nothing of the app without a device', async () => {
    const w = await world();
    const r = await w.open();
    for (const p of [`/secret/${r.token}/../../app/status`, `/secret/${r.token}/%2e%2e/app/chats`]) {
      const res = await w.get(p);
      expect([301, 303, 400, 401, 404]).toContain(res.status);
      expect(res.status).not.toBe(200);
    }
  });

  it('with limbs.app.public_url unset (enabled() false) the app server does not serve the page', async () => {
    const w = await world({ enabled: false });
    const r = await w.open();
    expect((await w.get(`/secret/${r.token}/`)).status).toBe(404);
  });
});
