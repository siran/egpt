// browser-screen.test.mjs — a desktop node's browser screen (operator 2026-12-15): /<handle> browser on a node with no virtual screens and
// limbs.app.public_url set answers with <public_url>/screen/<token>, served by the app limb's own server; the page shows the group's
// Chrome (CDP screencast) over a WebSocket and takes taps and keys. A FAKE Chrome speaks CDP over the pool's pipe channel; no real Chrome here
// (tests-manual/browser-screen-real.mjs drives a throwaway one).
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import * as YAML from 'yaml';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createScreenHub } from '../src/bridges/browser-screen.mjs';
import { json } from '../src/bridges/limb-panel.mjs';
import { mapPoint, keyEvents, navigableUrl } from '../src/tools/screen-view.mjs';
import { createCommands } from '../src/spine/commands.mjs';
import { readBrowserGroups, setBrowserGroup } from '../src/rooms-file.mjs';
import { fakePipeChrome } from './fake-pipe-chrome.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const PUBLIC = 'https://kg.example.org:8443';
const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

describe('input mapping', () => {
  const meta = { deviceWidth: 400, deviceHeight: 800, offsetTop: 0, pageScaleFactor: 1 };
  it('a fraction of the picture is a fraction of the tab\'s CSS viewport (zoom, devicePixelRatio and the jpeg size do not enter)', () => {
    expect(mapPoint(meta, 0.5, 0.25, { w: 1280, h: 720 })).toEqual({ x: 640, y: 180 });
    expect(mapPoint(meta, 1, 1, { w: 1280, h: 720 })).toEqual({ x: 1280, y: 720 });
    expect(mapPoint(meta, 0, 0, { w: 1280, h: 720 })).toEqual({ x: 0, y: 0 });
  });
  it('without layout metrics: the frame\'s own deviceWidth/deviceHeight in DIP, less the offset at the top', () => {
    expect(mapPoint({ ...meta, offsetTop: 56 }, 0.5, 0.5)).toEqual({ x: 200, y: 344 });
    expect(mapPoint(undefined, 0.5, 0.5)).toBeNull();
  });
  it('a point outside the picture is clamped, a non-number is no point', () => {
    expect(mapPoint(meta, 1.7, -3, { w: 100, h: 100 })).toEqual({ x: 100, y: 0 });
    expect(mapPoint(meta, NaN, 0.5, { w: 100, h: 100 })).toBeNull();
    expect(mapPoint(meta, '0.5', 0.5, { w: 100, h: 100 })).toBeNull();
  });
  it('keys: Enter types a return, the others are raw keys; nothing but the listed keys', () => {
    expect(keyEvents('Enter')).toEqual([
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    ]);
    expect(keyEvents('Backspace')[0]).toMatchObject({ type: 'rawKeyDown', windowsVirtualKeyCode: 8 });
    for (const [k, vk] of [['Tab', 9], ['Escape', 27], ['ArrowLeft', 37], ['ArrowUp', 38], ['ArrowRight', 39], ['ArrowDown', 40]]) expect(keyEvents(k)[0]).toMatchObject({ key: k, windowsVirtualKeyCode: vk });
    expect(keyEvents('F13')).toBeNull();
    expect(keyEvents('constructor')).toBeNull();
  });
  it('the address bar: http(s), a bare host, a search; never another scheme', () => {
    expect(navigableUrl('https://example.org/a b')).toBe('https://example.org/a%20b');
    expect(navigableUrl('example.org/x')).toBe('https://example.org/x');
    expect(navigableUrl('localhost:3000')).toBe('https://localhost:3000/');
    expect(navigableUrl('two words')).toBe('https://www.google.com/search?q=two%20words');
    expect(navigableUrl('weather')).toBe('https://www.google.com/search?q=weather');
    expect(navigableUrl('about:blank')).toBe('about:blank');
    for (const bad of ['javascript:alert(1)', 'file:///C:/Users', 'data:text/html,x', 'chrome://settings', 'view-source:https://a.b', '', '   ']) expect(navigableUrl(bad)).toBeNull();
  });
});

// A fake Chrome behind the pool's pipe: tabs, a screencast per attached tab, and a record of everything the spine sent.
function fakeCdp() {
  const st = { tabs: [{ id: 'T1', title: 'One', url: 'https://one.example/' }, { id: 'T2', title: 'Two', url: 'https://two.example/' }], visible: 'T1', css: { w: 1280, h: 720 }, frames: 0, acks: [], sent: [], child: null, history: { currentIndex: 1, entries: [{ id: 10 }, { id: 11 }, { id: 12 }] } };
  const frame = (sessionId, n) => ({ method: 'Page.screencastFrame', sessionId, params: { data: Buffer.from(`JPEG-${n}`).toString('base64'), sessionId: n, metadata: { offsetTop: 0, pageScaleFactor: 1, deviceWidth: 1280, deviceHeight: 720, scrollOffsetX: 0, scrollOffsetY: 0, timestamp: n } } });
  st.emit = (m) => { const c = st.fake?.handles.at(-1)?.child; if (c && !c.killed) c.stdio[4].write(JSON.stringify(m) + '\0'); };
  st.cdp = async (msg) => {
    st.sent.push(msg);
    const { method, params = {}, sessionId } = msg;
    switch (method) {
      case 'Target.getTargets': return { targetInfos: st.tabs.map((t) => ({ targetId: t.id, type: 'page', title: t.title, url: t.url })) };
      case 'Target.attachToTarget': return { sessionId: `S-${params.targetId}` };
      case 'Runtime.evaluate': return { result: { value: /innerWidth/.test(params.expression) ? st.css : sessionId === `S-${st.visible}` ? 'visible' : 'hidden' } };
      case 'Page.getLayoutMetrics': return { cssVisualViewport: { clientWidth: 1, clientHeight: 1 } };
      case 'Page.getNavigationHistory': return st.history;
      case 'Page.startScreencast': setImmediate(() => st.emit(frame(sessionId, ++st.frames))); return {};
      case 'Page.screencastFrameAck': st.acks.push(params.sessionId); if (st.frames < 3) setImmediate(() => st.emit(frame(sessionId, ++st.frames))); return {};
      default: return {};
    }
  };
  st.methods = () => st.sent.map((m) => m.method);
  st.of = (method) => st.sent.filter((m) => m.method === method);
  return st;
}

const CHATS = { contacts: { whatsapp: { '!work': { slug: 'Work chat-2601010000' }, '!other': { slug: 'Other chat-2601010000' } } } };
const NAMES = { '!work': 'Work chat', '!other': 'Other chat' };

// The spine's side (createCommands over the fake Chrome) + the hub + the app limb's server, as boot wires them.
async function world({ available = false, publicUrl = PUBLIC, idle = 30, appLimb = true, withHub = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-screen-'));
  let t = 1_800_000_000_000;
  const cdp = fakeCdp();
  const fake = fakePipeChrome({ cdp: cdp.cdp });
  cdp.fake = fake;
  const logs = [], audits = [], ended = [], sent = [];
  const hub = createScreenHub({ now: () => t, json, appLimb: () => appLimb, idleMinutes: () => idle, audit: (a) => audits.push(a), log: (m) => logs.push(m) });
  hub.enabled = () => !!publicUrl;
  const browsersFile = join(dir, 'browsers.yaml');
  writeFileSync(browsersFile, YAML.stringify({ groups: { work: ['Work chat'] } }));
  const tableIO = { path: browsersFile, read: (p, e) => readFile(p, e) };
  const ops = [];
  const cfg = { node_name: 'kg', agents: { n: {} }, chrome: { bin: '/x/chrome' }, limbs: { app: { ...(publicUrl && { public_url: publicUrl }) } } };
  const cmds = createCommands({
    getConfig: () => cfg,
    chromeHost: fake.chromeHost,
    profileHolder: () => null, killProcessTree: () => {}, chromeProcesses: () => [], freeMem: () => 8192 * 1024 * 1024, rssOf: () => null, platform: 'win32',
    browserGroups: () => readBrowserGroups(tableIO), assignBrowserGroup: (name, g) => setBrowserGroup(name, g, { path: browsersFile }), profileFolders: () => [],
    loadState: async () => CHATS, writeState: async () => {},
    send: async (chatId, text) => sent.push({ chatId, text }),
    brains: { resolve: (name) => ({ name, type: 'ccode' }) },
    now: () => t,
    browserScreens: { available: () => available, ensure: async (g) => { ops.push(`screen:${g}`); return { group: g, display: ':101' }; }, idleMs: () => Infinity, close: (g) => { ops.push(`screen-close:${g}`); return true; } },
    screenTunnel: { open: async (g) => { ops.push(`link:${g}`); return { url: 'https://q.trycloudflare.com', control: 'CTL', view: 'VIEW' }; }, close: () => false, isOpen: () => false },
    ...(withHub && { desktopScreen: hub }),
    adminChat: async () => ({ chatId: '!admin' }), onChromeLog: (m) => logs.push(m),
  });
  const run = (chatId, body, extra = {}) => cmds.run({ chatId, chatName: NAMES[chatId] ?? 'eGPT Admin', surface: 'whatsapp', authorized: true, commandHandle: 'n', body, senderName: 'An', ...extra });

  const port = await freeSafeHttpPort();
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const app = await startAppBridge({ port, stateDir: dir, devices, onLog: () => {}, beingOf: () => null, onIncoming: () => {}, screenPage: hub });
  live.push(async () => { hub.stop(); await app.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });

  const get = (path, init) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual', ...init });
  const link = async (body = '/browser', chat = '!work') => {
    await run(chat, body);
    const text = sent.at(-1)?.text ?? '';
    const m = /(https:\/\/kg\.example\.org:8443\/screen\/([A-Za-z0-9_-]{43}))/.exec(text);
    return { text, url: m?.[1], token: m?.[2] };
  };
  const claim = async (token) => {
    const r = await get(`/screen/${token}/claim`, { method: 'POST' });
    return { status: r.status, setCookie: r.headers.get('set-cookie'), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  // A WebSocket as the page opens it: everything it receives is kept in order.
  const ws = (token, { cookie, headers = {} } = {}) => new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}/screen/${token}/ws`, { headers: { ...(cookie && { cookie }), ...headers } });
    const got = [];
    const waiters = [];
    const check = () => { for (const w of [...waiters]) { const i = got.findIndex(w.test); if (i >= 0) { waiters.splice(waiters.indexOf(w), 1); w.resolve(got[i]); } } };
    sock.on('message', (d, bin) => { got.push(bin ? { bin: true, data: Buffer.from(d) } : JSON.parse(String(d))); check(); });
    const api = {
      sock, got,
      waitFor: (test, ms = 3000) => new Promise((res, rej) => { waiters.push({ test, resolve: res }); check(); setTimeout(() => rej(new Error(`waited for a message; got ${JSON.stringify(got.map((g) => (g.bin ? 'bin' : g.t)))}`)), ms).unref(); }),
      send: (m) => sock.send(JSON.stringify(m)),
      closed: new Promise((r) => sock.on('close', (code) => r(code))),
    };
    sock.on('open', () => resolve(api));
    sock.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`upgrade refused: ${res.statusCode}`), { status: res.statusCode })));
    sock.on('error', (e) => { if (!/unexpected server response/i.test(String(e.message))) reject(e); });
  });
  const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 15)); };
  return { run, link, claim, get, ws, hub, cdp, fake, logs, audits, sent, ops, advance: (ms) => { t += ms; }, settle, port, ended };
}

describe('/<handle> browser on a desktop node with limbs.app.public_url', () => {
  it('ensures the group\'s Chrome through the pool (no screen, no display) and answers with <public_url>/screen/<32-byte token>', async () => {
    const w = await world();
    const l = await w.link();
    expect(l.url).toMatch(/^https:\/\/kg\.example\.org:8443\/screen\/[A-Za-z0-9_-]{43}$/);   // 32 random bytes, base64url
    expect(l.text).toContain('Press Open: the first browser to do so owns the link');
    expect(l.text).toContain('after 30 min with no taps or typing');
    expect(w.fake.calls).toHaveLength(1);
    expect(w.fake.calls[0]).toMatchObject({ group: 'work' });
    expect(w.fake.calls[0]).not.toHaveProperty('display');
    expect(w.ops).toEqual([]);    // no screen, no tunnel
    expect(w.hub.isOpen('work')).toBe(true);
    expect(w.audits).toEqual([{ action: 'opened', group: 'work', who: 'An', keep: false }]);
    expect(JSON.stringify(w.audits) + w.logs.join('\n')).not.toContain(l.token);   // the audit never carries the token
  });

  it('with `keep` the text says it stays; <profile> works as before (the chat moves to it)', async () => {
    const w = await world();
    const l = await w.link('/browser work keep');
    expect(l.text).toContain('stays until browser stop or close');
    expect(l.text).not.toContain('add keep to hold it');
  });

  it('asking again ends the old link and gives a new one', async () => {
    const w = await world();
    const a = await w.link();
    const b = await w.link();
    expect(b.token).not.toBe(a.token);
    expect((await w.get(`/screen/${a.token}/`)).status).toBe(404);
    expect((await w.get(`/screen/${b.token}/`)).status).toBe(200);
    expect(w.audits.map((x) => x.action)).toEqual(['opened', 'closed', 'opened']);
    expect(w.audits[1].reason).toBe('replaced by a new link');
    expect(w.fake.calls).toHaveLength(1);   // the same Chrome
  });

  it('a Linux node (screens available) is unchanged even with public_url: the noVNC links, no /screen', async () => {
    const w = await world({ available: true });
    await w.run('!work', '/browser');
    expect(w.sent.map((m) => m.text).join('\n')).toContain('vnc.html');
    expect(w.sent.map((m) => m.text).join('\n')).not.toContain('/screen/');
    expect(w.hub.isOpen('work')).toBe(false);
    expect(w.ops).toContain('link:work');
  });

  it('a desktop node with no public_url is unchanged: the window on that PC, no link', async () => {
    const w = await world({ publicUrl: '' });
    await w.run('!work', '/browser');
    expect(w.sent).toEqual([{ chatId: '!work', text: 'the "work" browser is open as a normal window on kg — you are at that PC: no screen to share, no link.' }]);
    expect(w.hub.isOpen('work')).toBe(false);
    await w.run('!work', '/browser stop');
    expect(w.sent.at(-1).text).toBe('no link to close: the "work" browser is a normal window on kg.');
  });

  it('a desktop node whose command has no hub wired is unchanged too', async () => {
    const w = await world({ withHub: false });
    await w.run('!work', '/browser');
    expect(w.sent.at(-1).text).toContain('no screen to share, no link');
  });

  it('public_url set but the app limb is not running: says so, opens nothing', async () => {
    const w = await world({ appLimb: false });
    await w.run('!work', '/browser');
    expect(w.sent.at(-1).text).toContain('limbs.app.public_url is set but the app limb is not running');
    expect(w.hub.isOpen('work')).toBe(false);
  });

  it('a Chrome that will not start gives its reason, not a link', async () => {
    const w = await world();
    w.fake.chromeHost.launch = async () => { throw new Error('boom'); };
    await w.run('!work', '/browser');
    expect(w.sent.at(-1).text).toContain('no browser for this chat');
    expect(w.hub.isOpen('work')).toBe(false);
  });
});

describe('the page and its auth', () => {
  it('no token, a wrong token, a made-up path: 404; and rate-limited with a log line', async () => {
    const w = await world();
    for (const p of ['/screen/', '/screen', `/screen/${'a'.repeat(43)}/`, `/screen/${'a'.repeat(43)}/ws`, '/screen/x/page.js']) expect((await w.get(p)).status).toBe(404);
    expect(w.logs.some((l) => /screen page: unknown or ended token/.test(l))).toBe(true);
    for (let i = 0; i < 25; i++) await w.get(`/screen/${'b'.repeat(43)}/`);
    expect((await w.get(`/screen/${'b'.repeat(43)}/`)).status).toBe(429);
    expect(w.logs.some((l) => /over 20 wrong tokens/.test(l))).toBe(true);
  });

  it('with limbs.app.public_url unset the app server serves nothing under /screen', async () => {
    const w = await world({ publicUrl: '' });
    expect((await w.get(`/screen/${'a'.repeat(43)}/`)).status).toBe(404);
  });

  it('not claimed: an Open button only (a link-preview GET changes nothing), no page, no script, no socket', async () => {
    const w = await world();
    const { token } = await w.link();
    const first = await w.get(`/screen/${token}/`);
    expect(first.status).toBe(200);
    const body = await first.text();
    expect(body).toContain(`action="/screen/${token}/claim"`);
    expect(body).not.toContain('page.js');
    expect((await w.get(`/screen/${token}/page.js`)).status).toBe(404);
    expect((await w.get(`/screen/${token}/`)).status).toBe(200);   // still unclaimed after a second GET
    await expect(w.ws(token)).rejects.toMatchObject({ status: 404 });
  });

  it('the first browser to press Open gets the owner cookie: HttpOnly, Secure, SameSite=Strict, Path=/screen/<token>; no chat line', async () => {
    const w = await world();
    const { token } = await w.link();
    const sentBefore = w.sent.length;
    const c = await w.claim(token);
    expect(c.status).toBe(303);
    expect(c.setCookie).toMatch(/^screen_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/screen\/[A-Za-z0-9_-]{43}$/);
    expect(c.setCookie).toContain(`Path=/screen/${token}`);
    expect(w.sent.length).toBe(sentBefore);   // nothing was asked of the chat
    const page = await w.get(`/screen/${token}/`, { headers: { cookie: c.cookie } });
    expect(page.status).toBe(200);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('content-security-policy')).toMatch(/default-src 'none'; script-src 'self'; style-src 'nonce-.+'; .*connect-src 'self' wss:\/\/127\.0\.0\.1:\d+/);
    const html = await page.text();
    expect(html).toContain(`src="/screen/${token}/page.js"`);
    expect(html).not.toMatch(/https?:\/\/[^"' ]*\.(?:com|net|org|io)/);   // no CDN, no third party
    const js = await (await w.get(`/screen/${token}/page.js`, { headers: { cookie: c.cookie } })).text();
    expect(js).toContain(`const PREFIX = '/screen/${token}'`);
    expect(w.audits.map((x) => x.action)).toEqual(['opened', 'claimed']);
  });

  it('a second browser is refused: 404 for everything, a second claim included, the socket too', async () => {
    const w = await world();
    const { token } = await w.link();
    const first = await w.claim(token);
    expect((await w.get(`/screen/${token}/`)).status).toBe(404);                                  // no cookie
    expect((await w.get(`/screen/${token}/page.js`, { headers: { cookie: 'screen_session=nope' } })).status).toBe(404);
    expect((await w.get(`/screen/${token}/claim`, { method: 'POST' })).status).toBe(404);          // a second claim
    await expect(w.ws(token)).rejects.toMatchObject({ status: 404 });
    await expect(w.ws(token, { cookie: 'screen_session=nope' })).rejects.toMatchObject({ status: 404 });
    expect((await w.get(`/screen/${token}/`, { headers: { cookie: first.cookie } })).status).toBe(200);   // the owner is untouched
  });

  it('the cookie of one link opens nothing of another', async () => {
    const w = await world();
    const a = await w.link('/browser', '!work');
    const ca = await w.claim(a.token);
    const b = await w.link('/browser work', '!work');   // replaces a
    expect((await w.get(`/screen/${a.token}/`, { headers: { cookie: ca.cookie } })).status).toBe(404);
    expect((await w.get(`/screen/${b.token}/page.js`, { headers: { cookie: ca.cookie } })).status).toBe(404);   // b is not claimed yet, and a's cookie is not its owner's
  });

  it('a socket from another origin is refused even with the cookie', async () => {
    const w = await world();
    const { token } = await w.link();
    const { cookie } = await w.claim(token);
    await expect(w.ws(token, { cookie, headers: { origin: 'https://evil.example' } })).rejects.toMatchObject({ status: 404 });
    const ok = await w.ws(token, { cookie, headers: { origin: `http://127.0.0.1:${w.port}` } });
    ok.sock.close();
  });

  it('the app\'s own routes are unaffected: /app/* still needs a device; an upgrade to anything else is refused', async () => {
    const w = await world();
    for (const path of ['/app/status', '/app/chats', '/app/events']) expect((await w.get(path)).status).toBe(401);
    const sock = new WebSocket(`ws://127.0.0.1:${w.port}/app/events`);
    await new Promise((res) => { sock.on('error', () => res()); sock.on('unexpected-response', (_r, resp) => { expect(resp.statusCode).toBe(404); res(); }); });
  });
});

describe('frames, acks, input', () => {
  async function open(opts) {
    const w = await world(opts);
    const { token } = await w.link();
    const { cookie } = await w.claim(token);
    const page = await w.ws(token, { cookie });
    return { w, token, cookie, page };
  }

  it('the visible tab is shown: hello, its frame metadata then its jpeg bytes, each acked once sent; later frames keep coming', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.t === 'hello' && m.group === 'work');
    const meta = await page.waitFor((m) => m.t === 'frame');
    expect(meta).toMatchObject({ deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1 });
    const bin = await page.waitFor((m) => m.bin);
    expect(bin.data.toString()).toBe('JPEG-1');
    await page.waitFor((m) => m.bin && m.data.toString() === 'JPEG-3');   // each ack let Chrome send the next
    expect(w.cdp.acks).toEqual([1, 2, 3]);
    const order = page.got.map((g) => (g.bin ? 'bin' : g.t)).filter((x) => x === 'bin' || x === 'frame');
    expect(order).toEqual(['frame', 'bin', 'frame', 'bin', 'frame', 'bin']);   // a frame's metadata always right before its jpeg
    const start = w.cdp.of('Page.startScreencast');
    expect(start).toHaveLength(1);
    expect(start[0].sessionId).toBe('S-T1');
    expect(start[0].params).toMatchObject({ format: 'jpeg', quality: 60, maxWidth: 1280 });
  });

  it('shows the tab that is visible, not the first', async () => {
    const w = await world();
    w.cdp.visible = 'T2';
    const { token } = await w.link();
    const { cookie } = await w.claim(token);
    const page = await w.ws(token, { cookie });
    await page.waitFor((m) => m.t === 'tab' && m.id === 'T2');
    expect(w.cdp.of('Page.startScreencast')[0].sessionId).toBe('S-T2');
  });

  it('a tap: moved, pressed, released at the fraction of the tab\'s CSS viewport (innerWidth/innerHeight of the page at that moment)', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    w.cdp.css = { w: 800, h: 400 };   // the PC zoomed the page: the viewport in CSS px changed
    page.send({ t: 'tap', fx: 0.5, fy: 0.25 });
    await w.settle(10);
    const ev = w.cdp.of('Input.dispatchMouseEvent').map((m) => m.params);
    expect(ev).toEqual([
      { type: 'mouseMoved', x: 400, y: 100, button: 'none' },
      { type: 'mousePressed', x: 400, y: 100, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseReleased', x: 400, y: 100, button: 'left', buttons: 0, clickCount: 1 },
    ]);
    expect(w.cdp.of('Input.dispatchMouseEvent')[0].sessionId).toBe('S-T1');
  });

  it('a drag is a mouse wheel in CSS pixels; text is inserted; the listed keys are pressed, others ignored', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    page.send({ t: 'wheel', fx: 0.5, fy: 0.5, fdx: 0, fdy: 0.25 });
    page.send({ t: 'text', text: 'hola mundo' });
    page.send({ t: 'key', key: 'Enter' });
    page.send({ t: 'key', key: 'Backspace' });
    page.send({ t: 'key', key: 'F13' });
    page.send({ t: 'key', key: '__proto__' });
    await w.settle(10);
    expect(w.cdp.of('Input.dispatchMouseEvent').map((m) => m.params)).toEqual([{ type: 'mouseWheel', x: 640, y: 360, button: 'none', deltaX: 0, deltaY: 180 }]);
    expect(w.cdp.of('Input.insertText').map((m) => m.params)).toEqual([{ text: 'hola mundo' }]);
    expect(w.cdp.of('Input.dispatchKeyEvent').map((m) => `${m.params.type}:${m.params.key}`)).toEqual(['keyDown:Enter', 'keyUp:Enter', 'rawKeyDown:Backspace', 'keyUp:Backspace']);
  });

  it('address bar, back, forward, reload', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    page.send({ t: 'nav', url: 'example.org' });
    page.send({ t: 'nav', url: 'javascript:alert(1)' });
    page.send({ t: 'back' });
    page.send({ t: 'forward' });
    page.send({ t: 'reload' });
    const refused = await page.waitFor((m) => m.t === 'status' && /not an address/.test(m.text));
    expect(refused).toBeTruthy();
    await w.settle(10);
    expect(w.cdp.of('Page.navigate').map((m) => m.params)).toEqual([{ url: 'https://example.org/' }]);
    expect(w.cdp.of('Page.navigateToHistoryEntry').map((m) => m.params)).toEqual([{ entryId: 10 }, { entryId: 12 }]);
    expect(w.cdp.of('Page.reload')).toHaveLength(1);
  });

  it('the tab switcher lists the page targets and switching moves the screencast (and the real window) to the chosen one', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    page.send({ t: 'tabs' });
    const tabs = await page.waitFor((m) => m.t === 'tabs');
    expect(tabs).toEqual({ t: 'tabs', current: 'T1', tabs: [{ id: 'T1', title: 'One', url: 'https://one.example/' }, { id: 'T2', title: 'Two', url: 'https://two.example/' }] });
    page.send({ t: 'tab', id: 'T2' });
    await page.waitFor((m) => m.t === 'tab' && m.id === 'T2');
    expect(w.cdp.of('Target.activateTarget').map((m) => m.params)).toEqual([{ targetId: 'T2' }]);
    const starts = w.cdp.of('Page.startScreencast').map((m) => m.sessionId);
    expect(starts).toEqual(['S-T1', 'S-T2']);
    expect(w.cdp.of('Page.stopScreencast').map((m) => m.sessionId)).toEqual(['S-T1']);
  });

  it('closing the page tab, the screen goes to the next one', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    w.cdp.tabs = w.cdp.tabs.filter((t) => t.id !== 'T1');
    await page.waitFor((m) => m.t === 'tab' && m.id === 'T2', 6000);
  });

  it('a newer window replaces the older one (one live at a time)', async () => {
    const { w, token, cookie, page } = await open();
    await page.waitFor((m) => m.bin);
    const second = await w.ws(token, { cookie });
    expect(await page.closed).toBe(4001);
    await second.waitFor((m) => m.t === 'hello');
    expect(w.hub.isOpen('work')).toBe(true);
  });

  it('a page that closes lets go: the screencast is stopped, the link stays', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    page.sock.close();
    await page.closed;
    await w.settle(10);
    expect(w.cdp.of('Page.stopScreencast')).toHaveLength(1);
    expect(w.hub.isOpen('work')).toBe(true);
  });

  it('junk from the page is dropped, not fatal', async () => {
    const { w, page } = await open();
    await page.waitFor((m) => m.bin);
    page.sock.send('not json');
    page.sock.send(JSON.stringify({ t: 'constructor' }));
    page.sock.send(JSON.stringify([1]));
    page.sock.send(Buffer.from([1, 2, 3]));
    page.send({ t: 'ping' });
    await page.waitFor((m) => m.t === 'pong');
    expect(w.hub.isOpen('work')).toBe(true);
  });
});

describe('lifetime', () => {
  async function open(opts = {}, body = '/browser') {
    const w = await world(opts);
    const { token } = await w.link(body);
    const { cookie } = await w.claim(token);
    const page = await w.ws(token, { cookie });
    await page.waitFor((m) => m.bin);
    return { w, token, cookie, page };
  }

  it('closes after chrome.idle_minutes with no input — taps and keys count, the picture and the ping do not', async () => {
    const { w, page } = await open({ idle: 30 });
    w.advance(20 * 60_000);
    page.send({ t: 'tap', fx: 0.1, fy: 0.1 });
    await w.settle(8);
    w.advance(29 * 60_000);
    w.hub.sweep();
    expect(w.hub.isOpen('work')).toBe(true);            // 29 min since the tap
    page.send({ t: 'ping' }); page.send({ t: 'tabs' });
    await w.settle(8);
    w.advance(2 * 60_000);
    w.hub.sweep();
    expect(w.hub.isOpen('work')).toBe(false);           // 31 min since the tap
    const ended = await page.waitFor((m) => m.t === 'ended');
    expect(ended.reason).toBe('idle 30 min');
    expect(await page.closed).toBe(4000);
    await w.settle(10);
    expect(w.cdp.of('Page.stopScreencast').length).toBeGreaterThan(0);
    expect(w.audits.at(-1)).toEqual({ action: 'closed', group: 'work', who: 'An', reason: 'idle 30 min' });
    expect(w.sent.at(-1)).toEqual({ chatId: '!work', text: expect.stringContaining('browser work link closed: after 30 min with no taps or typing') });
    expect(w.fake.handles[0].child.killed).toBe(false);   // only the link: the Chrome stays
  });

  it('the idle minutes are read live, and 0 / keep never closes', async () => {
    const { w } = await open({ idle: 0 });
    w.advance(48 * 3600_000);
    w.hub.sweep();
    expect(w.hub.isOpen('work')).toBe(true);
  });

  it('`keep` holds a link however idle', async () => {
    const { w } = await open({ idle: 30 }, '/browser keep');
    w.advance(5 * 3600_000);
    w.hub.sweep();
    expect(w.hub.isOpen('work')).toBe(true);
  });

  it('a link nobody opens ends after 15 minutes (keep or not), and says so in the chat', async () => {
    const w = await world();
    const { token } = await w.link('/browser keep');
    w.advance(14 * 60_000);
    w.hub.sweep();
    expect((await w.get(`/screen/${token}/`)).status).toBe(200);
    w.advance(61_000);
    w.hub.sweep();
    expect((await w.get(`/screen/${token}/`)).status).toBe(404);
    expect(w.audits.at(-1)).toMatchObject({ action: 'closed', reason: 'link not opened' });
    expect(w.sent.at(-1).text).toContain('nobody opened it');
  });

  it('the idle clock starts when the link is opened in a browser, not when it was asked for', async () => {
    const w = await world({ idle: 30 });
    const { token } = await w.link();
    w.advance(14 * 60_000);
    await w.claim(token);
    w.advance(29 * 60_000);
    w.hub.sweep();
    expect(w.hub.isOpen('work')).toBe(true);
    w.advance(2 * 60_000);
    w.hub.sweep();
    expect(w.hub.isOpen('work')).toBe(false);
  });

  it('`/browser stop` closes the link and keeps the Chrome; the page is told and the link is 404', async () => {
    const { w, token, page } = await open();
    await w.run('!work', '/browser stop');
    expect(w.sent.at(-1).text).toBe('closed the work link; the browser stays.');
    expect((await page.waitFor((m) => m.t === 'ended')).reason).toBe('/browser stop');
    expect((await w.get(`/screen/${token}/`)).status).toBe(404);
    expect(w.fake.handles[0].child.killed).toBe(false);
    await w.run('!work', '/browser stop');
    expect(w.sent.at(-1).text).toBe('no work link is open.');
  });

  it('`/browser close` closes the link, the Chrome and says so', async () => {
    const { w, token, page } = await open();
    await w.run('!work', '/browser close');
    expect(w.sent.at(-1).text).toBe('closed the work browser: its Chrome, its link. It starts again on next need.');
    await page.waitFor((m) => m.t === 'ended');
    expect((await w.get(`/screen/${token}/`)).status).toBe(404);
    expect(w.fake.handles[0].child.killed).toBe(true);
    expect(w.audits.at(-1)).toMatchObject({ action: 'closed', reason: '/browser close' });
  });

  it('`/browser close all` closes the links too; /browsers lists a link as open', async () => {
    const { w, token } = await open();
    await w.run('!work', '/browsers');
    expect(w.sent.at(-1).text).toContain('link open');
    await w.run('!work', '/browser close all');
    expect(w.hub.isOpen('work')).toBe(false);
    expect((await w.get(`/screen/${token}/`)).status).toBe(404);
  });

  it('the group\'s Chrome going away ends the link', async () => {
    const { w, page } = await open();
    w.fake.handles[0].child.kill();
    await page.waitFor((m) => m.t === 'ended');
    expect(w.hub.isOpen('work')).toBe(false);
    expect(w.audits.at(-1).reason).toBe('the browser closed');
  });

  it('a page that connects after the Chrome is gone is told so and the link ends', async () => {
    const w = await world();
    const { token } = await w.link();
    const { cookie } = await w.claim(token);
    await w.run('!work', '/browser close');   // ends the link itself; a new one with no Chrome:
    w.fake.handles[0].child.kill();
    const l2 = await w.hub.open({ group: 'work', appUrl: PUBLIC });
    const c2 = await w.claim(l2.token);
    const page = await w.ws(l2.token, { cookie: c2.cookie });
    const s = await page.waitFor((m) => m.t === 'status');
    expect(s.text).toMatch(/not running/);
    await page.waitFor((m) => m.t === 'ended');
    expect(w.hub.isOpen('work')).toBe(false);
    void cookie;
  });

  it('a link open keeps its Chrome from the idle-Chrome sweep and from eviction', async () => {
    const w = await world();
    await w.link();
    expect(w.hub.isOpen('work')).toBe(true);
    // commands' evictable() consults desktopScreen.isOpen: the hub answers per group
    expect(w.hub.isOpen('other')).toBe(false);
    expect(w.hub.groups()).toEqual(['work']);
  });
});
