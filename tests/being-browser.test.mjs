// being-browser.test.mjs — A BOXED BEING ASKS THE SPINE TO START ITS BROWSER (operator 2026-09-26).
//
// THE MEASUREMENT: the brain Chrome (CDP :9221, config chrome.profile_dir) died at a reboot, and being
// E — boxed, running as a pool account — could not restart it. /chrome is operator-gated, and a
// chrome.exe the being launched itself would run as egpt-sbx-NN against a profile sealed by DPAPI to
// the operator: logged out, and a risk to the profile. The operator's ruling, verbatim: "granting a
// sandbox being to execute any arbitrary command through the spine (operator's account) defeats the
// purpose of the sandbox. so it seems for now only the browser."
//
// So a boxed being may ask for exactly ONE thing, `browser start`, and passes NOTHING with it — no
// executable, no flags, no port, no profile. The spine alone decides what runs. What this file locks:
//   1. the wire (src/shell/being.mjs) and the link's registry + request (src/spine/being-link.mjs);
//   2. the limb (src/bridges/shell-port.mjs): /being is routed like /peer, answers only a live
//      minted secret, never touches the console seat, never reaches the turn dispatch;
//   3. the mint (src/sandbox-cli-session.mjs): three entries in the ONE -SetEnv element for a boxed
//      ccode session, revoked at close, nothing for codex/pi, the secret never logged;
//   4. the request runs /chrome's OWN launch path (src/spine/commands.mjs startBrowser), idempotent,
//      and two concurrent asks launch one browser;
//   5. the client (src/tools/ask-spine.mjs), end to end over a real loopback socket.
import { describe, it, expect, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket as WsPackage, WebSocketServer } from 'ws';
import { createShellPort } from '../src/bridges/shell-port.mjs';
import { responseFrame, authMac, macMatches } from '../src/shell/auth.mjs';
import { MOUTH_PATH } from '../src/shell/mouth.mjs';
import { BEING_PATH, isBeingDial, askFrame, askResultFrame, parseAskFrame, SPINE_PORT_ENV, BEING_TOKEN_ENV, ASK_SPINE_ENV, CDP_MODULE_ENV, NATIVE_WS_ENV, PHONE_CAPS } from '../src/shell/being.mjs';
import { createBeingLink, askSpineClientPath, readRemoteBeings } from '../src/spine/being-link.mjs';
import { createLoginLimb } from '../src/spine/login.mjs';
import { createSandboxCliSession } from '../src/sandbox-cli-session.mjs';
import { createCommands } from '../src/spine/commands.mjs';
import { fakePipeChrome } from './fake-pipe-chrome.mjs';
import { askSpine, dialSpine } from '../src/tools/ask-spine.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = join(REPO, 'src', 'tools', 'ask-spine.mjs');
const STORE = mkdtempSync(join(tmpdir(), 'egpt-being-browser-'));
afterAll(() => { try { rmSync(STORE, { recursive: true, force: true }); } catch { /* best effort */ } });
const TOKEN = 'sk-ant-oat01-FAKE-TEST-TOKEN-NOT-REAL';
const SHELL_TOKEN = 'the-operators-shell-token';
const E_IN_ACIM = { being: 'e', surface: 'room', slug: 'acim', boxed: true };

// ── THE TRANSPORT SEAM (tests/peer-mouth.test.mjs's, same shape) ───────────────────────────────
class Sock {
  constructor() { this._h = {}; this.readyState = 1; this.closed = false; this.sent = []; }
  on(ev, cb) { (this._h[ev] ||= []).push(cb); return this; }
  fire(ev, ...a) { for (const cb of [...(this._h[ev] || [])]) cb(...a); }
  send(d) { if (this.closed) throw new Error('socket is closed'); this.sent.push(String(d)); }
  close() { if (this.closed) return; this.closed = true; this.readyState = 3; this.fire('close'); }
}
function makeFakeWss() {
  const servers = [];
  class FakeWSS {
    constructor(opts) { this.opts = opts; this._h = {}; servers.push(this); }
    on(ev, cb) { (this._h[ev] ||= []).push(cb); if (ev === 'listening') cb(); return this; }
    fire(ev, ...a) { for (const cb of [...(this._h[ev] || [])]) cb(...a); }
    close() {}
    dial(path) { const ws = new Sock(); this.fire('connection', ws, path == null ? undefined : { url: path }); return ws; }
  }
  return { WebSocketServer: FakeWSS, servers };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

// A being link reduced to what the limb needs from it — real HMACs, so the handshake is the real
// one. Used where the test is about the LIMB; the real link is exercised in its own sections.
function fakeLink(secrets = { 'being-secret-1': E_IN_ACIM }) {
  const asked = [];
  return {
    asked,
    identify: (mac, nonce) => {
      for (const [s, who] of Object.entries(secrets)) if (macMatches(mac, authMac(s, nonce))) return who;
      return null;
    },
    ask: async (who, frame) => { asked.push({ who, frame }); return { ok: true, alreadyRunning: true, detail: 'already answering' }; },
  };
}

function limb({ onBeing = fakeLink(), onPeerSay = null } = {}) {
  const { WebSocketServer, servers } = makeFakeWss();
  const logs = [];
  const turns = [];
  const port = createShellPort({ WebSocketServer, token: SHELL_TOKEN, reapPort: () => 0, onBeing, onPeerSay, onLog: (m) => logs.push(m) });
  port.onMessage((ev) => turns.push(ev));
  port.start();
  return { port, server: servers[0], logs, turns, onBeing };
}
const answerChallenge = (ws, secret) => {
  const challenge = JSON.parse(ws.sent.shift());
  ws.fire('message', Buffer.from(responseFrame(secret, challenge.nonce)));
};
const seatEditor = (server) => { const ws = server.dial(); answerChallenge(ws, SHELL_TOKEN); return ws; };

// A fake launcher process: enough for createSandboxCliSession to spawn through, read synchronously.
function launcherSpawn() {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    calls.push({ args, opts });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
    proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
    proc.stdin = { write: () => {}, end: () => {} };
    proc.kill = () => {};
    return proc;
  };
  return { spawn: spawnFn, calls };
}
// win32: the launcher's setEnv list rides its env as EGPT_BOX_SETENV, never its argv.
const setEnvOf = (call) => (call.opts?.env?.EGPT_BOX_SETENV ? JSON.parse(call.opts.env.EGPT_BOX_SETENV) : []);
// A deterministic secret so a test can look for it everywhere it must NOT be.
const fixedBytes = (fill) => (n) => Buffer.alloc(n, fill);

describe('REPRODUCE: a boxed being has no way to ask the spine for its browser', () => {
  it('a boxed ccode session is handed a browser credential through the ONE setEnv list', async () => {
    const f = launcherSpawn();
    const minted = [];
    const beingLink = { mint: () => { minted.push(1); return { env: ['EGPT_BEING_TOKEN=minted-secret'], revoke: () => {} }; } };
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: 'thread-x', gitBashCandidates: [], beingLink });
    s.turn('hi').catch(() => {});
    s.close();
    expect(minted).toHaveLength(1);
    expect(setEnvOf(f.calls[0])).toContain('EGPT_BEING_TOKEN=minted-secret');
  });

  it('a being that dials /being with a credential the spine minted is heard — not treated as a console client', async () => {
    const { server, onBeing, turns, port } = limb();
    const ws = server.dial('/being');
    answerChallenge(ws, 'being-secret-1');
    ws.fire('message', Buffer.from(JSON.stringify({ ask: 'browser', action: 'start' })));
    await flush();
    expect(onBeing.asked).toHaveLength(1);
    expect(onBeing.asked[0].who).toEqual(E_IN_ACIM);
    expect(turns).toEqual([]);
    port.stop();
  });
});

// ── 1. THE WIRE AND THE LINK ──────────────────────────────────────────────────────────────────
describe('the wire: one dial path, one two-field request', () => {
  it('/being is recognised by the same path rule the mouth uses — and nothing that merely starts like it', () => {
    expect(BEING_PATH).toBe('/being');
    expect(isBeingDial({ url: '/being' })).toBe(true);
    expect(isBeingDial({ url: '/being?x=1' })).toBe(true);
    expect(isBeingDial({ url: '/beings' })).toBe(false);
    expect(isBeingDial({ url: MOUTH_PATH })).toBe(false);
    expect(isBeingDial(undefined)).toBe(false);
  });

  it('a request is ask + action and nothing else; any other field is reported by NAME, never by value', () => {
    expect(JSON.parse(askFrame({ ask: 'browser', action: 'start' }))).toEqual({ ask: 'browser', action: 'start' });
    expect(parseAskFrame(askFrame({ ask: 'browser', action: 'start' }))).toEqual({ ask: 'browser', action: 'start', extra: [] });
    const smuggled = parseAskFrame(JSON.stringify({ ask: 'browser', action: 'start', executable: 'C:/evil.exe', args: ['--x'] }));
    expect(smuggled.extra).toEqual(['executable', 'args']);
    expect(JSON.stringify(smuggled)).not.toContain('evil');
    for (const junk of ['', 'hola', '{"text":"/upgrade"}', '[1]', '{"auth":"response","mac":"x"}']) expect(parseAskFrame(junk)).toBe(null);
  });

  it('the answer frame round-trips', () => {
    expect(parseAskFrame(askResultFrame({ ok: true, launched: true, detail: 'up' }))).toEqual({ ask: 'result', ok: true, launched: true, alreadyRunning: false, reason: '', detail: 'up' });
    expect(parseAskFrame(askResultFrame({ ok: false, reason: 'launch-failed', detail: 'no exe' }))).toMatchObject({ ok: false, reason: 'launch-failed', detail: 'no exe' });
  });
});

describe('the link: a secret per boxed session, and one request', () => {
  it('mints four entries — the port, THIS session\'s secret, the client, the CDP module — and identifies its own answers only', () => {
    const link = createBeingLink({ port: 23475, clientPath: 'C:/x/ask-spine.mjs', startBrowser: async () => ({ ok: true }), randomBytes: fixedBytes(7) });
    const { env } = link.forBeing(E_IN_ACIM).mint();
    const secret = '07'.repeat(32);
    expect(env).toEqual([`${SPINE_PORT_ENV}=23475`, `${BEING_TOKEN_ENV}=${secret}`, `${ASK_SPINE_ENV}=C:/x/ask-spine.mjs`, `${CDP_MODULE_ENV}=file:///C:/x/being-cdp.mjs`]);
    expect(link.identify(authMac(secret, 'n1'), 'n1')).toEqual(E_IN_ACIM);
    // a replayed answer to ANOTHER nonce, and the operator's shell token, are nobody
    expect(link.identify(authMac(secret, 'n1'), 'n2')).toBe(null);
    expect(link.identify(authMac(SHELL_TOKEN, 'n1'), 'n1')).toBe(null);
  });

  it('shell.being_native_websocket: false mints a fifth entry, EGPT_NATIVE_WEBSOCKET=0', () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), nativeWebSocket: false });
    const { env } = link.forBeing(E_IN_ACIM).mint();
    expect(env).toHaveLength(5);
    expect(env.at(-1)).toBe(`${NATIVE_WS_ENV}=0`);
  });

  it('two sessions get two secrets, and revoking one leaves the other live', () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }) });
    const a = link.forBeing(E_IN_ACIM).mint();
    const b = link.forBeing({ being: 'ken', surface: 'whatsapp', slug: 'x' }).mint();
    const secretOf = (m) => m.env.find((e) => e.startsWith(`${BEING_TOKEN_ENV}=`)).split('=')[1];
    expect(secretOf(a)).not.toBe(secretOf(b));
    expect(secretOf(a)).toMatch(/^[0-9a-f]{64}$/);
    a.revoke();
    expect(link.identify(authMac(secretOf(a), 'n'), 'n')).toBe(null);
    expect(link.identify(authMac(secretOf(b), 'n'), 'n')).toMatchObject({ being: 'ken' });
    expect(link.size).toBe(1);
  });

  it('the default client path is the copy in the eGPT checkout the pool profiles mount, not the running tree', () => {
    expect(askSpineClientPath('C:\\Users\\op')).toBe(join('C:\\Users\\op', 'src', 'egpt', 'src', 'tools', 'ask-spine.mjs'));
  });

  it('browser start runs the shared launch path once and writes ONE audit line: being, room, action, outcome', async () => {
    const logs = [];
    let starts = 0;
    const link = createBeingLink({ port: 1, startBrowser: async () => { starts++; return { ok: true, launched: true, detail: 'the browser is up on localhost:9221 (pid 42)' }; }, onLog: (m) => logs.push(m), randomBytes: fixedBytes(9) });
    link.forBeing(E_IN_ACIM).mint();
    const r = await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'browser', action: 'start' })));
    expect(r).toEqual({ ok: true, launched: true, detail: 'the browser is up on localhost:9221 (pid 42)' });
    expect(starts).toBe(1);
    expect(logs).toEqual(['e (room/acim) asked browser start → launched — the browser is up on localhost:9221 (pid 42)']);
    expect(logs.join('\n')).not.toContain('09'.repeat(32));
  });

  it('PROVEN: a request carrying an executable, flags, a port or a profile is REFUSED, and nothing is launched', async () => {
    const logs = [];
    let starts = 0;
    const link = createBeingLink({ port: 1, startBrowser: async () => { starts++; return { ok: true }; }, onLog: (m) => logs.push(m) });
    for (const extra of [{ executable: 'C:/evil.exe' }, { args: ['--remote-debugging-port=1'] }, { port: 9999 }, { profile: 'C:/Users/user/AppData' }, { url: 'https://x' }]) {
      const r = await link.ask(E_IN_ACIM, parseAskFrame(JSON.stringify({ ask: 'browser', action: 'start', ...extra })));
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('bad-request');
      expect(r.detail).toMatch(/takes no arguments/);
    }
    expect(starts).toBe(0);
    expect(logs).toHaveLength(5);
    for (const l of logs) expect(l).toMatch(/^e \(room\/acim\) asked "browser" "start" → REFUSED \(bad-request\)/);
    // the log names the FIELDS a being tried, never what it put in them
    expect(logs.join('\n')).not.toMatch(/evil|9999|AppData|https/);
  });

  it('anything but browser start is refused as unknown — there is no run/exec verb to find', async () => {
    let starts = 0;
    const link = createBeingLink({ port: 1, startBrowser: async () => { starts++; return { ok: true }; } });
    for (const [ask, action] of [['browser', 'stop'], ['exec', 'run'], ['run', 'start'], ['browser', ''], ['constructor', 'start'], ['__proto__', 'start']]) {
      const r = await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask, action })));
      expect(r, `${ask} ${action}`).toMatchObject({ ok: false, reason: 'unknown' });
    }
    expect((await link.ask(E_IN_ACIM, null)).reason).toBe('bad-request');
    expect(starts).toBe(0);
  });

  it('a launch path that throws is a launch-failed answer, never an unanswered request', async () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => { throw new Error('spawn EPERM'); } });
    expect(await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'browser', action: 'start' })))).toEqual({ ok: false, reason: 'launch-failed', detail: 'spawn EPERM' });
  });
});

describe('remote beings: a being on another node answers with a standing secret from config', () => {
  const SECRET = 'r'.repeat(40);
  const entry = { being: 'egpt', surface: 'telegram', slug: 'An', token_file: 'secrets/ekg.token' };
  const WHO = { being: 'egpt', surface: 'telegram', slug: 'An', boxed: true, remote: 'ekg' };
  const files = (m) => (f) => { if (!(f in m)) throw new Error(`ENOENT ${f}`); return m[f]; };
  const read = (cfg, m) => readRemoteBeings(cfg, { home: '/h', read: files(m) });

  it('readRemoteBeings: a complete entry is read (token trimmed, relative to home); the incomplete are skipped', () => {
    expect(read({ remote_beings: { ekg: entry } }, { [join('/h', 'secrets/ekg.token')]: `${SECRET}\n` })).toEqual([{ name: 'ekg', being: 'egpt', surface: 'telegram', slug: 'An', secret: SECRET }]);
    const m = { [join('/h', 'secrets/ekg.token')]: SECRET };
    for (const bad of [{ ...entry, slug: '' }, { ...entry, being: undefined }, { ...entry, token_file: '' }, null, 'x']) {
      expect(read({ remote_beings: { ekg: bad } }, m)).toEqual([]);
    }
  });

  it('readRemoteBeings: a short token, an unreadable file, and a non-object remote_beings are skipped', () => {
    expect(read({ remote_beings: { ekg: entry } }, { [join('/h', 'secrets/ekg.token')]: 'r'.repeat(31) })).toEqual([]);
    expect(read({ remote_beings: { ekg: entry } }, {})).toEqual([]);
    for (const v of [undefined, null, 'ekg', 5, [entry]]) expect(read({ remote_beings: v }, {})).toEqual([]);
    expect(read(undefined, {})).toEqual([]);
  });

  it('readRemoteBeings: an absolute token_file is used as is, not joined to home', () => {
    const abs = join(STORE, 'abs.token');
    expect(read({ remote_beings: { ekg: { ...entry, token_file: abs } } }, { [abs]: SECRET })).toHaveLength(1);
  });

  it('identify: a remote\'s secret names the being it stands in for, boxed, with remote: name; a wrong mac is nobody', () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), remotes: () => [{ name: 'ekg', ...entry, secret: SECRET }] });
    expect(link.identify(authMac(SECRET, 'n'), 'n')).toEqual(WHO);
    expect(link.identify(authMac('s'.repeat(40), 'n'), 'n')).toBe(null);
    expect(link.identify(authMac(SECRET, 'n1'), 'n2')).toBe(null);
  });

  it('identify: live session secrets still work alongside remotes', () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), randomBytes: fixedBytes(7), remotes: () => [{ name: 'ekg', ...entry, secret: SECRET }] });
    link.forBeing(E_IN_ACIM).mint();
    expect(link.identify(authMac('07'.repeat(32), 'n'), 'n')).toEqual(E_IN_ACIM);
    expect(link.identify(authMac(SECRET, 'n'), 'n')).toEqual(WHO);
  });

  it('identify: a remotes() that throws is null plus a log line, never a throw; live secrets still answer', () => {
    const logs = [];
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), randomBytes: fixedBytes(7), remotes: () => { throw new Error('bad yaml'); }, onLog: (m) => logs.push(m) });
    link.forBeing(E_IN_ACIM).mint();
    expect(link.identify(authMac(SECRET, 'n'), 'n')).toBe(null);
    expect(logs).toEqual(['remote_beings unreadable — bad yaml']);
    expect(link.identify(authMac('07'.repeat(32), 'n'), 'n')).toEqual(E_IN_ACIM);
  });

  it('identify: read fresh per handshake — an entry removed between handshakes stops matching', () => {
    let list = [{ name: 'ekg', ...entry, secret: SECRET }];
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), remotes: () => list });
    expect(link.identify(authMac(SECRET, 'n'), 'n')).toEqual(WHO);
    list = [];
    expect(link.identify(authMac(SECRET, 'n'), 'n')).toBe(null);
  });

  it('ask: the audit line names the remote — "via remote ekg" — and a local being\'s line is unchanged', async () => {
    const logs = [];
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true, launched: true, detail: 'up' }), onLog: (m) => logs.push(m) });
    await link.ask(WHO, parseAskFrame(askFrame({ ask: 'browser', action: 'start' })));
    await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'browser', action: 'start' })));
    expect(logs).toEqual(['egpt (telegram/An) via remote ekg asked browser start → launched — up', 'e (room/acim) asked browser start → launched — up']);
  });
});

// ── 2. THE LIMB ───────────────────────────────────────────────────────────────────────────────
describe('/being on the console port: routed like /peer, never the console seat', () => {
  it('a WRONG secret is refused and logged; the operator\'s editor still takes the seat afterwards', async () => {
    const { server, onBeing, logs, port } = limb();
    const ws = server.dial(BEING_PATH);
    answerChallenge(ws, 'a-secret-nobody-minted');
    ws.fire('message', Buffer.from(askFrame({ ask: 'browser', action: 'start' })));
    await flush();
    expect(ws.closed).toBe(true);
    expect(ws.sent).toEqual([]);                          // told nothing past the challenge
    expect(onBeing.asked).toEqual([]);
    expect(logs.join('\n')).toMatch(/on \/being answered with a credential this spine did not mint, or has revoked/);
    seatEditor(server);
    expect(port.isConnected).toBe(true);
    port.stop();
  });

  it('a REVOKED secret is refused — the real link, the session closed', async () => {
    let starts = 0;
    const link = createBeingLink({ port: 1, startBrowser: async () => { starts++; return { ok: true, alreadyRunning: true, detail: 'x' }; } });
    const m = link.forBeing(E_IN_ACIM).mint();
    const secret = m.env.find((e) => e.startsWith(`${BEING_TOKEN_ENV}=`)).split('=')[1];
    m.revoke();
    const { server, port } = limb({ onBeing: link });
    const ws = server.dial(BEING_PATH);
    answerChallenge(ws, secret);
    ws.fire('message', Buffer.from(askFrame({ ask: 'browser', action: 'start' })));
    await flush();
    expect(ws.closed).toBe(true);
    expect(starts).toBe(0);
    port.stop();
  });

  it('the node\'s SHELL TOKEN is not a being credential, and a being secret does not open the console', async () => {
    const { server, onBeing, port } = limb();
    const asBeing = server.dial(BEING_PATH);
    answerChallenge(asBeing, SHELL_TOKEN);
    expect(asBeing.closed).toBe(true);
    const asEditor = server.dial();
    answerChallenge(asEditor, 'being-secret-1');
    expect(asEditor.closed).toBe(true);
    expect(port.isConnected).toBe(false);
    expect(onBeing.asked).toEqual([]);
    port.stop();
  });

  it('a SEATED EDITOR neither blocks a being nor loses the console to it', async () => {
    const { server, onBeing, port } = limb();
    const editor = seatEditor(server);
    const ws = server.dial(BEING_PATH);
    answerChallenge(ws, 'being-secret-1');
    ws.fire('message', Buffer.from(askFrame({ ask: 'browser', action: 'start' })));
    await flush();
    expect(onBeing.asked).toHaveLength(1);
    expect(JSON.parse(ws.sent[0])).toEqual({ ask: 'result', ok: true, alreadyRunning: true, detail: 'already answering' });
    expect(port.isConnected).toBe(true);
    expect(editor.closed).toBe(false);
    expect(editor.sent).toEqual([]);
    port.stop();
  });

  it('nothing a being sends reaches the turn dispatch — a console-shaped line is handed to the link, which refuses it', async () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }) });
    const m = link.forBeing(E_IN_ACIM).mint();
    const secret = m.env.find((e) => e.startsWith(`${BEING_TOKEN_ENV}=`)).split('=')[1];
    const { server, turns, port } = limb({ onBeing: link });
    const ws = server.dial(BEING_PATH);
    answerChallenge(ws, secret);
    ws.fire('message', Buffer.from(JSON.stringify({ text: '/upgrade', chatId: 'lobby' })));
    await flush();
    expect(turns).toEqual([]);
    expect(JSON.parse(ws.sent[0])).toMatchObject({ ask: 'result', ok: false, reason: 'bad-request' });
    port.stop();
  });

  it('/peer is unaffected: with no mouth configured it is still refused on the spot, being link or not', () => {
    const { server, logs, port } = limb();
    const peer = server.dial(MOUTH_PATH);
    expect(peer.closed).toBe(true);
    expect(peer.sent).toEqual([]);
    expect(logs.join('\n')).toMatch(/offers no mouth link/);
    port.stop();
  });

  it('a limb handed NO being link closes a /being dial on the spot and tells it nothing', () => {
    const { server, logs, port } = limb({ onBeing: null });
    const ws = server.dial(BEING_PATH);
    expect(ws.closed).toBe(true);
    expect(ws.sent).toEqual([]);
    expect(logs.join('\n')).toMatch(/offers no being link/);
    seatEditor(server);
    expect(port.isConnected).toBe(true);
    port.stop();
  });

  it('stop() closes an authenticated being connection too', () => {
    const { server, port } = limb();
    const ws = server.dial(BEING_PATH);
    answerChallenge(ws, 'being-secret-1');
    expect(ws.closed).toBe(false);
    port.stop();
    expect(ws.closed).toBe(true);
  });
});

// ── 3. THE MINT ───────────────────────────────────────────────────────────────────────────────
describe('the mint: a boxed ccode session is handed its credential, and loses it at close', () => {
  const build = (extra = {}) => {
    const f = launcherSpawn();
    const logs = [];
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: 'thread-y', gitBashCandidates: [], onLog: (l) => logs.push(String(l)), ...extra });
    s.turn('hi').catch(() => {});
    return { s, f, logs };
  };

  it('four NAME=VALUE entries join the ONE setEnv list, after the existing ones; nothing in the argv moves', () => {
    const link = createBeingLink({ port: 23475, clientPath: 'C:/x/ask-spine.mjs', startBrowser: async () => ({ ok: true }), randomBytes: fixedBytes(5) });
    const plain = build();
    const withLink = build({ beingLink: link.forBeing(E_IN_ACIM) });
    const secret = '05'.repeat(32);
    expect(setEnvOf(withLink.f.calls[0])).toEqual([
      ...setEnvOf(plain.f.calls[0]),
      `${SPINE_PORT_ENV}=23475`, `${BEING_TOKEN_ENV}=${secret}`, `${ASK_SPINE_ENV}=C:/x/ask-spine.mjs`, `${CDP_MODULE_ENV}=file:///C:/x/being-cdp.mjs`,
    ]);
    expect(withLink.f.calls[0].args).toEqual(plain.f.calls[0].args);
    // the value is in the child's environment and NOWHERE the node logs
    for (const l of withLink.logs) expect(l).not.toContain(secret);
    plain.s.close(); withLink.s.close();
  });

  it('REVOKED AT CLOSE: the warm pool closes a session on every eviction, and the secret dies with it', () => {
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), randomBytes: fixedBytes(6) });
    const { s } = build({ beingLink: link.forBeing(E_IN_ACIM) });
    const secret = '06'.repeat(32);
    expect(link.identify(authMac(secret, 'n'), 'n')).toEqual(E_IN_ACIM);
    s.close();
    expect(link.identify(authMac(secret, 'n'), 'n')).toBe(null);
    expect(link.size).toBe(0);
  });

  it('codex and pi mint nothing and keep their argv byte-identical', () => {
    for (const engine of ['codex', 'pi']) {
      let mints = 0;
      const beingLink = { mint: () => { mints++; return { env: ['EGPT_BEING_TOKEN=x'], revoke: () => {} }; } };
      const run = (extra) => {
        const f = launcherSpawn();
        const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', engine, sessionId: 'sess-pinned', ...extra });
        s.turn('hi').catch(() => {});
        s.close();
        return f.calls[0];
      };
      expect(run({ beingLink }), engine).toEqual(run({}));
      expect(mints, engine).toBe(0);
    }
  });

  it('a session REFUSED by an earlier guard mints nothing — no live secret for a process that never ran', () => {
    let mints = 0;
    const beingLink = { mint: () => { mints++; return { env: [], revoke: () => {} }; } };
    expect(() => createSandboxCliSession({ spawn: launcherSpawn().spawn, cwd: process.cwd(), platform: 'win32', jsonlStoreRoot: STORE, beingLink })).toThrow(/NO credential/);
    expect(() => createSandboxCliSession({ spawn: launcherSpawn().spawn, cwd: process.cwd(), platform: 'linux', sandboxOauthToken: TOKEN, beingLink })).toThrow(/platform=linux/);
    expect(mints).toBe(0);
  });
});

// ── 4. THE REQUEST IS /chrome's LAUNCH PATH ───────────────────────────────────────────────────
describe('browser start goes through /chrome\'s own launch path', () => {
  const kg = { node_name: 'kg', whatsapp: { chat_id: '!self' }, chrome: { bin: 'C:/x/chrome.exe', profile_dir: 'C:/x/brain' } };
  function cmdsWith({ chromeHost }) {
    const sent = [];
    const cmds = createCommands({
      getConfig: () => kg, chromeHost, profileHolder: () => null,
      send: async (chatId, text) => sent.push(text), brains: { resolve: (name) => ({ name, type: 'ccode' }) },
    });
    return { cmds, sent };
  }
  const browser = () => fakePipeChrome({ listTabs: async () => [{ id: 'T1', title: 'ChatGPT', url: 'https://chatgpt.com/' }] });

  it('it launches brain\'s Chrome over the pipe with config\'s profile and binary — no port', async () => {
    const b = browser();
    const { cmds } = cmdsWith(b);
    expect(await cmds.startBrowser()).toEqual({ ok: true, launched: true, detail: 'the "brain" browser is up (pid 1001)' });
    expect(b.calls.map((c) => [c.profileDir, c.bin])).toEqual([['C:/x/brain', 'C:/x/chrome.exe']]);
  });

  it('IDEMPOTENT: a running Chrome launches nothing and says so', async () => {
    const b = browser();
    const { cmds } = cmdsWith(b);
    await cmds.startBrowser();
    expect(await cmds.startBrowser()).toEqual({ ok: true, alreadyRunning: true, detail: 'the "brain" browser is already running (pid 1001)' });
    expect(b.calls).toHaveLength(1);
  });

  it('TWO CONCURRENT STARTS LAUNCH ONE BROWSER — and a /chrome arriving in the middle joins it too', async () => {
    const b = browser();
    const { cmds, sent } = cmdsWith(b);
    const [one, two] = await Promise.all([cmds.startBrowser(), cmds.startBrowser(), cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/chrome kg' })]);
    expect(b.calls).toHaveLength(1);
    expect(one.ok && two.ok).toBe(true);
    expect(sent[0]).toMatch(/attached: the "brain" browser \(pipe\)/);
    expect(await cmds.startBrowser()).toMatchObject({ ok: true, alreadyRunning: true });
    expect(b.calls).toHaveLength(1);
  });

  it('a launch that fails is reported with the launcher\'s own detail', async () => {
    const { cmds } = cmdsWith({ chromeHost: { ...fakePipeChrome().chromeHost, launch: async () => { throw new Error('Chrome executable not found in standard locations'); } } });
    expect(await cmds.startBrowser()).toEqual({ ok: false, reason: 'no-browser', detail: 'Chrome executable not found in standard locations' });
  });

  it('ONE launch path: /chrome and startBrowser both go through ensureChrome, the one chromeHost.launch call', () => {
    const src = readFileSync(join(REPO, 'src', 'spine', 'commands.mjs'), 'utf8');
    expect(src.match(/chromeHost\.launch\(/g)).toHaveLength(1);
    const report = src.slice(src.indexOf('async function chromeReport('));
    const start = src.slice(src.indexOf('async function startBrowser('), src.indexOf('async function chromeReport('));
    expect(report).toMatch(/await ensureChrome\(conversation\)/);
    expect(start).toMatch(/await ensureChrome\(conversation\)/);
  });
});

// ── 5. THE CLIENT, END TO END ─────────────────────────────────────────────────────────────────
// A REAL limb on a real ephemeral loopback port, the real link, and the client over a real socket —
// in-process, and once as the script a being actually runs.
describe('ask-spine: the client a boxed being runs, against a real in-process spine', () => {
  async function spine(startBrowser, linkOpts = {}) {
    const logs = [];
    const link = createBeingLink({ port: 0, startBrowser, onLog: (m) => logs.push(m), ...linkOpts });
    const port = createShellPort({ port: await freeSafeHttpPort(), token: SHELL_TOKEN, reapPort: () => 0, onBeing: link, onLog: () => {} });
    const wss = port.start();
    await new Promise((r) => wss.once('listening', r));
    const live = wss.address().port;
    // The env a boxed session is handed, with the port the limb actually bound.
    const envFor = (who = E_IN_ACIM) => {
      const m = link.forBeing(who).mint();
      const env = Object.fromEntries(m.env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
      env[SPINE_PORT_ENV] = String(live);
      return { env, revoke: m.revoke };
    };
    return { port, link, logs, envFor, live };
  }

  it('started: exit 0, one line; the being is named in the audit line', async () => {
    const { port, envFor, logs } = await spine(async () => ({ ok: true, launched: true, detail: 'the browser is up on localhost:9221 (pid 42)' }));
    const r = await askSpine({ argv: ['browser', 'start'], env: envFor().env });
    expect(r).toEqual({ code: 0, line: 'ask-spine: browser start — started: the browser is up on localhost:9221 (pid 42)' });
    expect(logs).toEqual(['e (room/acim) asked browser start → launched — the browser is up on localhost:9221 (pid 42)']);
    port.stop();
  });

  it('already running: exit 0', async () => {
    const { port, envFor } = await spine(async () => ({ ok: true, alreadyRunning: true, detail: 'already answering' }));
    expect(await askSpine({ argv: ['browser', 'start'], env: envFor().env })).toEqual({ code: 0, line: 'ask-spine: browser start — already running: already answering' });
    port.stop();
  });

  it('launch failed: exit 1 with the spine\'s detail', async () => {
    const { port, envFor } = await spine(async () => ({ ok: false, reason: 'launch-failed', detail: 'Chrome executable not found' }));
    expect(await askSpine({ argv: ['browser', 'start'], env: envFor().env })).toEqual({ code: 1, line: 'ask-spine: browser start FAILED — Chrome executable not found' });
    port.stop();
  });

  it('revoked (its session closed): exit 1, REFUSED, and the launch path never ran', async () => {
    let starts = 0;
    const { port, envFor } = await spine(async () => { starts++; return { ok: true }; });
    const { env, revoke } = envFor();
    revoke();
    const r = await askSpine({ argv: ['browser', 'start'], env });
    expect(r.code).toBe(1);
    expect(r.line).toMatch(/^ask-spine: REFUSED — the spine on 127\.0\.0\.1:\d+ closed the connection without an answer/);
    expect(starts).toBe(0);
    port.stop();
  });

  it('not a boxed session: exit 1 without dialling anything', async () => {
    let dialled = 0;
    class NeverDial { constructor() { dialled++; } }
    const r = await askSpine({ argv: ['browser', 'start'], env: {}, WebSocket: NeverDial });
    expect(r.code).toBe(1);
    expect(r.line).toMatch(/not a boxed session/);
    expect(dialled).toBe(0);
  });

  it('spine unreachable: exit 1, naming where it looked', async () => {
    const dead = await new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
    const r = await askSpine({ argv: ['browser', 'start'], env: { [BEING_TOKEN_ENV]: 'x', [SPINE_PORT_ENV]: String(dead) } });
    expect(r.code).toBe(1);
    expect(r.line).toMatch(new RegExp(`^ask-spine: spine unreachable on 127\\.0\\.0\\.1:${dead}`));
  });

  it('anything but `browser start` is refused before a dial — there is nothing else to ask for', async () => {
    let dialled = 0;
    class NeverDial { constructor() { dialled++; } }
    for (const argv of [[], ['browser'], ['browser', 'stop'], ['browser', 'start', '--profile', 'x'], ['exec', 'calc.exe']]) {
      const r = await askSpine({ argv, env: { [BEING_TOKEN_ENV]: 'x', [SPINE_PORT_ENV]: '1' }, WebSocket: NeverDial });
      expect(r.code).toBe(1);
      expect(r.line).toMatch(/usage: node "\$EGPT_ASK_SPINE" browser start/);
    }
    expect(dialled).toBe(0);
  });

  it('AS THE SCRIPT A BEING RUNS: `node ask-spine.mjs browser start` prints one line and exits 0', async () => {
    const { port, envFor } = await spine(async () => ({ ok: true, alreadyRunning: true, detail: 'already answering' }));
    const { env } = envFor();
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLIENT, 'browser', 'start'], { env: { ...process.env, ...env }, windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    expect(out).toEqual({ code: 0, stdout: 'ask-spine: browser start — already running: already answering\n', stderr: '' });
    port.stop();
  });

  it('a spine that never answers: exit 1 at the deadline', async () => {
    const silent = new WebSocketServer({ port: await freeSafeHttpPort(), host: '127.0.0.1' });
    await new Promise((r) => silent.once('listening', r));
    const p = silent.address().port;
    const r = await askSpine({ argv: ['browser', 'start'], env: { [BEING_TOKEN_ENV]: 'x', [SPINE_PORT_ENV]: String(p) }, timeoutMs: 200 });
    expect(r).toEqual({ code: 1, line: `ask-spine: the spine on 127.0.0.1:${p} gave no answer within 0s` });
    await new Promise((r) => silent.close(r));
  });

  it('dials with Node\'s built-in WebSocket by default; EGPT_NATIVE_WEBSOCKET=0 imports ws and still works', async () => {
    const on = await spine(async () => ({ ok: true, alreadyRunning: true, detail: 'up' }));
    const a = await dialSpine({ env: on.envFor().env, ask: 'browser', action: 'start' });
    expect(a.result.ok).toBe(true);
    expect(a.ws).toBeInstanceOf(globalThis.WebSocket);
    expect(a.ws).not.toBeInstanceOf(WsPackage);
    a.ws.close();
    on.port.stop();

    const off = await spine(async () => ({ ok: true, alreadyRunning: true, detail: 'up' }), { nativeWebSocket: false });
    const { env } = off.envFor();
    expect(env[NATIVE_WS_ENV]).toBe('0');
    const b = await dialSpine({ env, ask: 'browser', action: 'start' });
    expect(b.ws).toBeInstanceOf(WsPackage);
    b.ws.close();
    expect(await askSpine({ argv: ['browser', 'start'], env })).toEqual({ code: 0, line: 'ask-spine: browser start — already running: up' });
    off.port.stop();
  });

  // The live failure: an /upgrade's npm install emptied node_modules while a being was mid-checkout.
  it('AS THE SCRIPT, with every package unresolvable: still exits 0', async () => {
    const NO_PACKAGES = `data:text/javascript,${encodeURIComponent("import{registerHooks}from'node:module';registerHooks({resolve(s,c,n){if(!/^(node:|file:|\\.\\.?\\/)/.test(s))throw new Error('node_modules is gone: '+s);return n(s,c)}})")}`;
    const { port, envFor } = await spine(async () => ({ ok: true, alreadyRunning: true, detail: 'already answering' }));
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', NO_PACKAGES, CLIENT, 'browser', 'start'], { env: { ...process.env, ...envFor().env }, windowsHide: true });
      let stdout = '', stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    expect(out).toEqual({ code: 0, stdout: 'ask-spine: browser start — already running: already answering\n', stderr: '' });
    port.stop();
  });
});

// The regression lock for the same failure: everything a being's link loads — ask-spine.mjs and
// $EGPT_CDP's being-cdp.mjs, through every relative import — names only node: builtins and
// relative files. The one package is ws, import()ed only behind the switch.
describe('the being link never depends on node_modules', () => {
  const IMPORT = /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*(?:new URL\(\s*)?['"]([^'"]+)['"]/gm;
  const chain = new Map();
  for (const todo = [CLIENT, join(REPO, 'src', 'tools', 'being-cdp.mjs')]; todo.length;) {
    const file = todo.pop();
    const key = relative(REPO, file).replaceAll('\\', '/');
    if (chain.has(key)) continue;
    const specs = [...readFileSync(file, 'utf8').matchAll(IMPORT)].map(([, from, plain, dyn]) => ({ spec: from ?? plain ?? dyn, dynamic: !!dyn }));
    chain.set(key, specs);
    for (const { spec } of specs) if (spec.startsWith('.')) todo.push(join(dirname(file), spec));
  }

  it('walks the whole chain', () => {
    expect([...chain.keys()]).toEqual(expect.arrayContaining(['src/tools/ask-spine.mjs', 'src/tools/being-cdp.mjs', 'src/tools/cdp.mjs', 'src/shell/auth.mjs', 'src/shell/being.mjs', 'src/shell/mouth.mjs']));
  });

  it('no bare specifier but the switched-off ws', () => {
    const bare = [...chain].flatMap(([file, specs]) => specs
      .filter(({ spec }) => !spec.startsWith('node:') && !spec.startsWith('.'))
      .map(({ spec, dynamic }) => `${file} ${dynamic ? 'import()s' : 'imports'} ${spec}`));
    expect(bare).toEqual(['src/tools/ask-spine.mjs import()s ws']);
  });
});

// ── 6. BOOT HANDS ONE LINK TO BOTH ENDS ───────────────────────────────────────────────────────
// Running boot for real would bind a real console; the wiring is locked at the source, the way
// tests/spine-commands.test.mjs locks the launcher choice.
describe('boot wires ONE being link into the brain and the console limb', () => {
  const BOOT_SRC = readFileSync(join(REPO, 'src', 'spine', 'boot.mjs'), 'utf8');
  it('one createBeingLink, handed to createShellPort as onBeing and to createBrainPool as beingLink', () => {
    expect(BOOT_SRC.match(/createBeingLink\(/g)).toHaveLength(1);
    expect(BOOT_SRC).toMatch(/onBeing: beingLink,/);
    expect(BOOT_SRC).toMatch(/createBrainPool\(\{[^\n]*\bbeingLink\b/);
    expect(BOOT_SRC).toMatch(/port: shellPortFrom\(cfg\),\s*startBrowser: \(conversation\) => commands\.startBrowser\(conversation\),\s*chromeClientFor: \(conversation\) => commands\.chromeClientFor\(conversation\),/);
    expect(BOOT_SRC).toMatch(/createHeartbeatBoxRunner\(\{[^}]*\bbeingLink,/);
  });
  // browser login reuses the SAME requestLogin /login calls — one limb, wired into the being link.
  it('the auto-login limb /login uses is handed to the being link as requestLogin', () => {
    expect(BOOT_SRC).toMatch(/requestLogin: \(site, o\) => requestLogin\(site, o\),/);
  });
  it('shell.being_native_websocket reaches the link, on unless exactly false', () => {
    expect(BOOT_SRC).toMatch(/nativeWebSocket: cfg\.shell\?\.being_native_websocket !== false,/);
  });
});

// ── 7. BROWSER LOGIN: A BEING TRIGGERS THE SAME AUTO-LOGIN /login RUNS, FOR ITS OWN GROUP ───────
// (operator 2026-10-12). A being hit a login wall in its group Chrome and had to ask the operator
// to type /login. Now it asks the spine directly — the SAME requestLogin limb, the SAME group the
// chat resolves to. It may name only the `site`; it cannot point login at another chat/group, and
// the credential never crosses back — only the limb's outcome token.
describe('the wire carries the one login site, and nothing else changes', () => {
  it('browser login round-trips its site; a no-site frame is byte-identical to before', () => {
    expect(parseAskFrame(askFrame({ ask: 'browser', action: 'login', site: 'chatgpt.com' }))).toEqual({ ask: 'browser', action: 'login', site: 'chatgpt.com', extra: [] });
    expect(parseAskFrame(askFrame({ ask: 'browser', action: 'start' }))).toEqual({ ask: 'browser', action: 'start', extra: [] });
    expect(parseAskFrame(askFrame({ ask: 'browser', action: 'login' }))).toEqual({ ask: 'browser', action: 'login', extra: [] });
    // a field that is NOT the login site is still reported by name, never by value
    const smuggled = parseAskFrame(JSON.stringify({ ask: 'browser', action: 'login', site: 'x', executable: 'C:/evil.exe' }));
    expect(smuggled).toMatchObject({ site: 'x', extra: ['executable'] });
    expect(JSON.stringify(smuggled)).not.toContain('evil');
  });
});

describe('the link: browser login runs /login\'s own limb for the being\'s group', () => {
  // The real auto-login limb (src/spine/login.mjs) with fake CDP + credential seams, so the whole
  // chain being-link → requestLogin → readCredential runs without a browser. The password is a
  // SENTINEL we then prove never leaves the limb.
  const SENTINEL = 'p@ssw0rd-SENTINEL-MUST-NOT-LEAK';
  const fakeCdp = {
    openOrFocus: async () => ({ targetId: 'T1' }),
    evaluate: async (_id, expr) => {
      if (expr.includes('no-password-input')) return { ok: true, username: { selector: '#u' }, password: { selector: '#p' }, form: null, submit: { selector: '#s', box: { x: 1, y: 1, width: 2, height: 2 } } };
      if (expr.includes('hasPw')) return 'logged-in';
      return null;
    },
    click: async () => true,
    fill: async () => true,
    screenshot: async () => '',
  };
  const realLogin = (cred) => (site, { conversation, client }) => {
    realLogin.calls.push({ site, conversation, client });
    return createLoginLimb({ cdp: fakeCdp, bridge: { noticeToChannel: async () => {} }, readCredential: async () => cred }).requestLogin(site);
  };
  realLogin.calls = [];

  function loginLink({ requestLogin, readGroups = async () => ({ acim: ['acim'] }), client = { channel: () => ({}) } } = {}) {
    const logs = [];
    const link = createBeingLink({
      port: 1,
      startBrowser: async () => ({ ok: true }),
      chromeClientFor: async () => ({ client }),
      requestLogin,
      readGroups,
      onLog: (m) => logs.push(m),
    });
    link.forBeing(E_IN_ACIM).mint();
    return { link, logs };
  }
  const login = (link, frame) => link.ask(E_IN_ACIM, parseAskFrame(JSON.stringify({ ask: 'browser', action: 'login', ...frame })));

  it('a being\'s browser login runs the limb against ITS group\'s client and returns ok — credential never crosses or is logged', async () => {
    realLogin.calls = [];
    const { link, logs } = loginLink({ requestLogin: realLogin({ username: 'u', password: SENTINEL }) });
    const r = await login(link, { site: 'chatgpt.com' });
    expect(r.ok).toBe(true);
    expect(r.detail).toBe('logged-in');          // the outcome token, nothing more
    expect(realLogin.calls[0].site).toBe('chatgpt.com');
    expect(realLogin.calls[0].conversation.group).toBe('acim');   // its OWN group, from who.slug
    // the credential is nowhere the being or the log can see it
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
    expect(logs.join('\n')).not.toContain(SENTINEL);
    expect(logs.join('\n')).toMatch(/^e \(room\/acim\) asked browser login → logged-in$/);
    // and nothing but ok + token survives onto the wire (what the being's client actually reads)
    expect(parseAskFrame(askResultFrame(r))).toMatchObject({ ask: 'result', ok: true, detail: 'logged-in' });
    expect(askResultFrame(r)).not.toContain(SENTINEL);
  });

  it('no saved credential → the token no-credential, exit path ok:false, still no leak', async () => {
    const { link } = loginLink({ requestLogin: realLogin(null) });
    const r = await login(link, { site: 'chatgpt.com' });
    expect(r).toMatchObject({ ok: false, login: 'no-credential', detail: 'no-credential' });
  });

  it('a being CANNOT name another chat/group/profile — a group field is refused as an argument, login never runs', async () => {
    let ran = 0;
    const { link } = loginLink({ requestLogin: () => { ran++; return 'logged-in'; } });
    for (const extra of [{ site: 'x', group: 'other' }, { site: 'x', chatId: '!other' }, { site: 'x', profile: 'C:/Users/user' }]) {
      const r = await login(link, extra);
      expect(r).toMatchObject({ ok: false, reason: 'bad-request' });
    }
    expect(ran).toBe(0);
  });

  it('the login site is refused on browser start / browser cdp — those stay argument-free', async () => {
    let ran = 0;
    const link = createBeingLink({ port: 1, startBrowser: async () => { ran++; return { ok: true }; }, chromeClientFor: async () => ({ client: { channel: () => ({}) } }), requestLogin: () => { ran++; return 'logged-in'; }, readGroups: async () => ({ acim: ['acim'] }) });
    link.forBeing(E_IN_ACIM).mint();
    for (const action of ['start', 'cdp']) {
      const r = await link.ask(E_IN_ACIM, parseAskFrame(JSON.stringify({ ask: 'browser', action, site: 'x' })));
      expect(r, action).toMatchObject({ ok: false, reason: 'bad-request' });
    }
    expect(ran).toBe(0);
  });

  it('a node with no login limb wired refuses browser login as unknown — never a half-answer', async () => {
    const { link } = loginLink({ requestLogin: null });
    expect(await login(link, { site: 'x' })).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('no browser group for the chat → no-browser, the limb never runs', async () => {
    let ran = 0;
    const { link } = loginLink({ requestLogin: () => { ran++; return 'logged-in'; }, readGroups: async () => ({ acim: ['acim'], beta: ['acim'] }) });   // listed in two groups → null, no browser
    expect(await login(link, { site: 'x' })).toMatchObject({ ok: false, reason: 'no-browser' });
    expect(ran).toBe(0);
  });
});

describe('ask-spine: browser login over a real in-process spine', () => {
  async function spine(requestLogin) {
    const link = createBeingLink({ port: 0, startBrowser: async () => ({ ok: true }), chromeClientFor: async () => ({ client: { channel: () => ({}) } }), requestLogin, readGroups: async () => ({ acim: ['acim'] }) });
    const port = createShellPort({ port: await freeSafeHttpPort(), token: SHELL_TOKEN, reapPort: () => 0, onBeing: link, onLog: () => {} });
    const wss = port.start();
    await new Promise((r) => wss.once('listening', r));
    const live = wss.address().port;
    const m = link.forBeing(E_IN_ACIM).mint();
    const env = Object.fromEntries(m.env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    env[SPINE_PORT_ENV] = String(live);
    return { port, env };
  }

  it('logged-in: exit 0, the token is the line; the site reaches the limb', async () => {
    let seen = null;
    const { port, env } = await spine((site) => { seen = site; return 'logged-in'; });
    const r = await askSpine({ argv: ['browser', 'login', 'chatgpt.com'], env });
    expect(r).toEqual({ code: 0, line: 'ask-spine: browser login — logged-in' });
    expect(seen).toBe('chatgpt.com');
    port.stop();
  });

  it('no-credential: exit 1, the token is the line', async () => {
    const { port, env } = await spine(() => 'no-credential');
    expect(await askSpine({ argv: ['browser', 'login', 'chatgpt.com'], env })).toEqual({ code: 1, line: 'ask-spine: browser login — no-credential' });
    port.stop();
  });

  it('more than one site is refused before a dial — the limb takes a single site', async () => {
    let dialled = 0;
    class NeverDial { constructor() { dialled++; } }
    const r = await askSpine({ argv: ['browser', 'login', 'a', 'b'], env: { [BEING_TOKEN_ENV]: 'x', [SPINE_PORT_ENV]: '1' }, WebSocket: NeverDial });
    expect(r.code).toBe(1);
    expect(r.line).toMatch(/browser login takes at most a site/);
    expect(dialled).toBe(0);
  });
});

// THE PHONE (app API v1.1): `phone <cap> [json-args]` — the one request that carries `args`, answered with `data`.
describe('phone <cap> [json-args]: the wire, the link, the client', () => {
  it('the wire: args (a JSON object) rides a request, data an answer; args that is not an object is an extra field', () => {
    expect(JSON.parse(askFrame({ ask: 'phone', action: 'notifications', args: { n: 5 } }))).toEqual({ ask: 'phone', action: 'notifications', args: { n: 5 } });
    expect(parseAskFrame(askFrame({ ask: 'phone', action: 'notifications', args: { n: 5 } }))).toEqual({ ask: 'phone', action: 'notifications', args: { n: 5 }, extra: [] });
    expect(askFrame({ ask: 'browser', action: 'start' })).toBe('{"ask":"browser","action":"start"}');
    for (const args of [['x'], 'x', 3, null]) expect(parseAskFrame(JSON.stringify({ ask: 'phone', action: 'ping', args })).extra).toEqual(['args']);
    expect(parseAskFrame(askResultFrame({ ok: true, data: { level: 80 } }))).toMatchObject({ ok: true, data: { level: 80 } });
    expect(parseAskFrame(askResultFrame({ ok: true, data: null })).data).toBe(null);
    expect('data' in parseAskFrame(askResultFrame({ ok: true, detail: 'up' }))).toBe(false);
  });

  it('the link: each cap goes to the phone with the being and its args; the audit line says answered, never the data', async () => {
    const logs = [], asked = [];
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), onLog: (m) => logs.push(m), phone: async (who, cap, args) => { asked.push({ who, cap, args }); return { ok: true, data: { lat: 10.48, lon: -66.9 } }; } });
    for (const cap of PHONE_CAPS) {
      expect(await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'phone', action: cap, ...(cap === 'notifications' ? { args: { n: 3 } } : {}) }))), cap).toEqual({ ok: true, data: { lat: 10.48, lon: -66.9 }, phone: cap });
    }
    expect(asked.map((a) => [a.who.being, a.cap, a.args])).toEqual(PHONE_CAPS.map((cap) => ['e', cap, cap === 'notifications' ? { n: 3 } : {}]));
    expect(PHONE_CAPS).toEqual(expect.arrayContaining(['checkup', 'apps', 'settings', 'set', 'ring', 'open', 'alarm', 'screen', 'act']));
    expect(logs).toEqual(PHONE_CAPS.map((cap) => `e (room/acim) asked phone ${cap} → answered`));
    expect(logs.join('\n')).not.toMatch(/10\.48|66\.9/);
  });

  it('the link: `set` reaches the phone with its args exactly as given, and its answer comes back unchanged', async () => {
    const asked = [];
    const answer = { setting: 'media_volume', before: 40, after: 10, requested: 10, took: true };
    const link = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), onLog: () => {}, phone: async (who, cap, args) => { asked.push({ cap, args }); return { ok: true, data: answer }; } });
    const args = { setting: 'wifi', value: false, for_seconds: 60, extra: { nested: ['x', 1, null] } };
    expect(await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'phone', action: 'set', args })))).toEqual({ ok: true, data: answer, phone: 'set' });
    expect(asked).toEqual([{ cap: 'set', args }]);
    expect(asked[0].args).toEqual(args);
  });

  it('the link: the phone\'s refusal is the answer; an unknown cap is unknown; args on any other request is refused; no phone wired: said so', async () => {
    const logs = [];
    let starts = 0;
    const link = createBeingLink({ port: 1, startBrowser: async () => { starts++; return { ok: true }; }, onLog: (m) => logs.push(m), phone: async () => ({ ok: false, reason: 'not-allowed', detail: 'e is not in limbs.app.phone.beings' }) });
    expect(await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'phone', action: 'battery' })))).toEqual({ ok: false, reason: 'not-allowed', detail: 'e is not in limbs.app.phone.beings', phone: 'battery' });
    expect(logs.at(-1)).toBe('e (room/acim) asked phone battery → not-allowed — e is not in limbs.app.phone.beings');
    for (const action of ['sms', 'call', '', 'constructor']) expect(await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'phone', action }))), action).toMatchObject({ ok: false, reason: 'unknown' });
    const r = await link.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'browser', action: 'start', args: { profile: 'C:/x' } })));
    expect(r).toMatchObject({ ok: false, reason: 'bad-request', detail: expect.stringMatching(/takes no arguments.*"args"/) });
    expect(starts).toBe(0);
    expect(logs.join('\n')).not.toContain('C:/x');
    const bare = createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }) });
    expect(await bare.ask(E_IN_ACIM, parseAskFrame(askFrame({ ask: 'phone', action: 'ping' })))).toEqual({ ok: false, reason: 'unknown', detail: 'the phone is not wired on this node (limbs.app)' });
  });

  describe('the client, against a real in-process spine', () => {
    async function spine(phone) {
      const link = createBeingLink({ port: 0, startBrowser: async () => ({ ok: true }), phone });
      const port = createShellPort({ port: await freeSafeHttpPort(), token: SHELL_TOKEN, reapPort: () => 0, onBeing: link, onLog: () => {} });
      const wss = port.start();
      await new Promise((r) => wss.once('listening', r));
      const m = link.forBeing(E_IN_ACIM).mint();
      const env = Object.fromEntries(m.env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
      env[SPINE_PORT_ENV] = String(wss.address().port);
      return { port, env };
    }

    it('answered: exit 0, the JSON answer is the line; json-args reach the phone', async () => {
      let seen = null;
      const { port, env } = await spine(async (who, cap, args) => { seen = { cap, args }; return { ok: true, data: [{ app: 'com.whatsapp', title: 'Ana' }] }; });
      expect(await askSpine({ argv: ['phone', 'notifications', '{"n": 1}'], env })).toEqual({ code: 0, line: '[{"app":"com.whatsapp","title":"Ana"}]' });
      expect(seen).toEqual({ cap: 'notifications', args: { n: 1 } });
      port.stop();
    });

    it('`phone set <json>`: the args reach the phone unchanged', async () => {
      let seen = null;
      const { port, env } = await spine(async (who, cap, args) => { seen = { cap, args }; return { ok: true, data: { took: true } }; });
      const json = '{"setting":"media_volume","value":10}';
      expect(await askSpine({ argv: ['phone', 'set', json], env })).toEqual({ code: 0, line: '{"took":true}' });
      expect(seen).toEqual({ cap: 'set', args: JSON.parse(json) });
      port.stop();
    });

    it('refused or failed: exit 1 with the reason and detail', async () => {
      const { port, env } = await spine(async () => ({ ok: false, reason: 'no-phone', detail: 'no phone is connected' }));
      expect(await askSpine({ argv: ['phone', 'battery'], env })).toEqual({ code: 1, line: 'ask-spine: phone battery — no-phone: no phone is connected' });
      port.stop();
    });

    it('an unknown cap, args that are not a JSON object, or more words: refused before a dial', async () => {
      let dialled = 0;
      class NeverDial { constructor() { dialled++; } }
      for (const argv of [['phone'], ['phone', 'sms'], ['phone', 'battery', 'x'], ['phone', 'battery', '[1]'], ['phone', 'battery', 'null'], ['phone', 'battery', '{}', '{}']]) {
        const r = await askSpine({ argv, env: { [BEING_TOKEN_ENV]: 'x', [SPINE_PORT_ENV]: '1' }, WebSocket: NeverDial });
        expect(r.code, argv.join(' ')).toBe(1);
        expect(r.line).toMatch(new RegExp(`^ask-spine: (the spine serves phone ${PHONE_CAPS.join('\\|')}|phone battery: json-args must be a JSON object)`));
      }
      expect(dialled).toBe(0);
    });
  });
});
