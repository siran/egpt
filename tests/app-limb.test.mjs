// app-limb.test.mjs — the app limb (src/bridges/app.mjs) on a real loopback server: pairing, bearer auth, a chat
// per being, the JSON and SSE reads, the operator's line (and a note) as it reaches the spine, revoke, status,
// and the outbound through the port adapter (beeper-port.mjs), as the spine calls it.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge, isAppChatId, APP_NOTE } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createBeeperBridgePort } from '../src/bridges/beeper-port.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

const BEINGS = { egpt: { key: 'egpt', handle: 'e', name: 'E', emoji: '🐶' }, wren: { key: 'wren', handle: 'wren', name: 'Wren', emoji: '🐦' } };
const beingOf = (w) => BEINGS[w] ?? Object.values(BEINGS).find((b) => b.handle === w) ?? null;

async function limb(extra = {}, { viaPort = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-limb-'));
  const port = await freeSafeHttpPort();
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const got = [], chats = [], lines = [];
  const opts = {
    port, stateDir: dir, devices,
    node: () => ({ name: 'kg', version: '0.2.0' }),
    status: async () => ({ node: 'kg', beings: [] }),
    beingOf, onChat: async (c) => { chats.push(c); },
    onIncoming: (text, from) => got.push({ text, from }),
    onLog: (m) => lines.push(m),
    ...extra,
  };
  const b = viaPort ? await createBeeperBridgePort(opts, { start: startAppBridge }) : await startAppBridge(opts);
  if (viaPort) b.onMessage(({ body, from }) => got.push({ text: body, from }));
  live.push(async () => { await b.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}/app/`;
  let token = null;
  const call = (method, path, body, headers = {}) => fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const pair = async (name = 'pixel') => {
    const r = await call('POST', 'pair', { code: devices.issue(name).code, device: 'Pixel 8' });
    token = (await r.json()).token;
    return token;
  };
  return { b, port, base, dir, devices, got, chats, lines, call, pair, setToken: (t) => { token = t; } };
}

// Every `data:` event of an SSE response, as it arrives.
function sse(href, headers) {
  const ac = new AbortController();
  const events = [];
  const state = { status: null, ended: false };
  const done = (async () => {
    const res = await fetch(href, { signal: ac.signal, headers });
    state.status = res.status;
    if (!res.ok) return;
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        expect(block).not.toMatch(/^event:/m);
        const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
        if (data.length) { expect(data).toHaveLength(1); events.push(JSON.parse(data[0])); }
      }
    }
    state.ended = true;
  })().catch(() => {});
  const until = async (test, ms = 3000) => {
    const end = Date.now() + ms;
    while (!test(events, state)) {
      if (Date.now() > end) throw new Error(`SSE: condition not met; saw ${JSON.stringify(events)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return events;
  };
  return { events, state, until, close: () => { ac.abort(); return done; } };
}

describe('pairing and auth', () => {
  it('POST /app/pair trades a code for a token and the node; the token is never logged', async () => {
    const { call, devices, lines } = await limb();
    const { code } = devices.issue('pixel');
    const r = await call('POST', 'pair', { code, device: 'Pixel 8' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(Buffer.from(j.token, 'base64url')).toHaveLength(32);
    expect(j.node).toEqual({ name: 'kg', version: '0.2.0' });
    expect(lines.join('\n')).not.toContain(j.token);
    // the code is spent
    expect((await call('POST', 'pair', { code, device: 'Pixel 8' })).status).toBe(401);
  });

  it('a wrong or expired code is a 401 with { error }', async () => {
    const { call } = await limb();
    const r = await call('POST', 'pair', { code: '12345678', device: 'x' });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: expect.any(String) });
  });

  it('every other call needs a known bearer token', async () => {
    const { call, setToken, pair } = await limb();
    for (const [m, p, body] of [['GET', 'status'], ['GET', 'chats'], ['POST', 'chats', { being: 'e' }], ['GET', 'chats/app%3Aegpt/messages'], ['GET', 'nope']]) {
      expect((await call(m, p, body)).status).toBe(401);
    }
    setToken('not-a-token');
    expect((await call('GET', 'chats')).status).toBe(401);
    await pair();
    expect((await call('GET', 'chats')).status).toBe(200);
    expect((await call('GET', 'nope')).status).toBe(404);
  });

  it('GET /app/status is what the spine assembles', async () => {
    const { call, pair } = await limb({ status: async () => ({ node: 'kg', version: '0.2.0', head: 'abc1234', uptime_s: 5, beings: [{ handle: 'e', emoji: '🐶', name: 'E' }], background: [], health: { spine: 'ok' } }) });
    await pair();
    const r = await call('GET', 'status');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ node: 'kg', head: 'abc1234', health: { spine: 'ok' } });
  });
});

describe('chats', () => {
  it('POST /app/chats {being} gets or creates app:<being key>, by handle; the spine is told once per call', async () => {
    const { call, pair, chats } = await limb();
    await pair();
    const r = await call('POST', 'chats', { being: 'e' });
    expect(r.status).toBe(200);
    const c = await r.json();
    expect(c).toEqual({ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' });
    expect(isAppChatId(c.id)).toBe(true);
    expect(await (await call('POST', 'chats', { being: 'egpt' })).json()).toEqual(c);
    expect(chats).toEqual([{ chatId: 'app:egpt', chatName: 'E', being: 'egpt' }, { chatId: 'app:egpt', chatName: 'E', being: 'egpt' }]);
    expect((await call('POST', 'chats', { being: 'nobody' })).status).toBe(404);
    const list = await (await call('GET', 'chats')).json();
    expect(list).toEqual([{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', last_ts: expect.any(Number) }]);
  });

  it('the operator\'s line: {message}, on the panel, and into the spine as the operator addressing the chat\'s being', async () => {
    const { call, pair, got } = await limb({ now: () => 1_700_000_000_000 });
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'wren' })).json();
    const r = await call('POST', `chats/${encodeURIComponent(id)}/messages`, { text: 'hola wren' });
    expect(r.status).toBe(200);
    const { message } = await r.json();
    expect(message).toEqual({ seq: expect.any(Number), id: expect.any(String), from: 'operator', text: 'hola wren', ts: 1_700_000_000_000, edited: false, done: true });
    expect(got).toHaveLength(1);
    expect(got[0].text).toBe('hola wren');
    expect(got[0].from).toMatchObject({ chatId: 'app:wren', chatName: 'Wren', chatType: 'private', network: 'app', authorized: true, isSender: false, senderName: 'operator', replyToBot: true, replyToBeing: 'wren', msgKey: message.id });
    const j = await (await call('GET', `chats/${encodeURIComponent(id)}/messages?since=0`)).json();
    expect(j).toEqual({ seq: message.seq, messages: [message] });
    expect(await (await call('GET', `chats/${encodeURIComponent(id)}/messages?since=${message.seq}`)).json()).toEqual({ seq: message.seq, messages: [] });
  });

  it('a note reaches the being marked as a note; the panel keeps the text as typed, note: true', async () => {
    const { call, pair, got } = await limb();
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    const { message } = await (await call('POST', `chats/${id}/messages`, { text: 'comprar pan', note: true })).json();
    expect(message).toMatchObject({ text: 'comprar pan', note: true, from: 'operator' });
    expect(got[0].text).toBe(`${APP_NOTE} comprar pan`);
  });

  it('a retried client id gets the first answer and enters once', async () => {
    const { call, pair, got } = await limb();
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    const a = await (await call('POST', `chats/${id}/messages`, { text: 'uno', id: 'client-id-0000000001' })).json();
    const b = await (await call('POST', `chats/${id}/messages`, { text: 'uno', id: 'client-id-0000000001' })).json();
    expect(b).toEqual(a);
    expect(got).toHaveLength(1);
  });

  it('refuses an unknown chat, an empty text, a non-JSON body', async () => {
    const { call, pair } = await limb();
    await pair();
    expect((await call('POST', 'chats/app%3Aegpt/messages', { text: 'x' })).status).toBe(404);
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    expect((await call('POST', `chats/${id}/messages`, { text: '  ' })).status).toBe(400);
    expect((await call('POST', `chats/${id}/messages`, undefined, { 'Content-Type': 'text/plain' })).status).toBe(415);
  });

  it('SSE: the backlog after ?since, then each being message as posted, streamed and settled, from the being\'s handle', async () => {
    const { call, pair, base, b } = await limb({}, { viaPort: true });
    const token = await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    const { message: first } = await (await call('POST', `chats/${id}/messages`, { text: 'hola' })).json();
    const stream = sse(`${base}chats/${id}/events?since=0`, { Authorization: `Bearer ${token}` });
    await stream.until((ev) => ev.length === 1);
    expect(stream.events[0]).toEqual(first);
    // the spine's reply path, through the port adapter
    const h = b.startStream(id, '⏳ pensando', { persona: 'egpt' });
    h.update('respuesta parcial');
    await h.finish('respuesta final');
    expect(h.delivered).toBe(true);
    await stream.until((ev) => ev.some((m) => m.done && m.from === 'e' && /respuesta final/.test(m.text)));
    const frames = stream.events.filter((m) => m.id === h.confirmedId);
    expect(frames[0].done).toBe(false);
    expect(frames.every((m) => m.from === 'e')).toBe(true);
    expect(frames.at(-1).text).not.toMatch(/[​-‏\u{E0000}-\u{E007F}]/u);
    await b.send(id, 'otra');
    const ownId = await b.postStatus(id, 'estado');
    await b.editOwn(id, ownId, 'estado nuevo');
    await stream.until((ev) => ev.some((m) => m.id === ownId && m.edited === true && m.text === 'estado nuevo'));
    expect(b.wasSentByUs(id, ownId)).toBe(true);
    expect(b.wasSentByUs(id, first.id)).toBe(false);
    expect(b.getChatName(id)).toBe('E');
    expect(b.sendFailure(id)).toBeNull();
    expect(await b.send('app:nobody', 'x')).toBeNull();
    expect(b.sendFailure('app:nobody')).toMatch(/no such app chat/);
    await stream.close();
  });

  it('a being\'s message is its core alone: no stamp, no signature layers, no frame — posted, streamed, settled, edited', async () => {
    const { call, pair, base, b } = await limb({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '🏰', nodeName: 'kg' }, { viaPort: true });
    const token = await pair();
    const { id } = await (await call('POST', 'chats', { being: 'wren' })).json();
    const stream = sse(`${base}chats/${id}/events?since=0`, { Authorization: `Bearer ${token}` });
    const tag = { persona: 'wren', bodyEmoji: '🐦', label: 'Wren', agentSigOpen: '<', agentSigClose: '>' };
    const h = b.startStream(id, '⏳ Thinking…', tag);
    await stream.until((ev) => ev.length === 1);
    h.update('It works');
    await stream.until((ev) => ev.length === 2);
    await h.finish('It works…');
    await b.send(id, 'otra', tag);
    const st = await b.postStatus(id, 'estado');
    await b.editStatus(id, st, 'estado nuevo');
    await stream.until((ev) => ev.some((m) => m.id === st && m.edited));
    const frames = stream.events.filter((m) => m.id === h.confirmedId).map((m) => m.text);
    expect(frames).toEqual(['⏳ Thinking…', 'It works', 'It works…']);
    expect(stream.events.filter((m) => m.id !== h.confirmedId).map((m) => m.text)).toEqual(['otra', 'estado', 'estado nuevo']);
    await stream.close();
  });

  it('the chat and its history survive a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-limb-restart-'));
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    try {
      const token = devices.pair({ code: devices.issue('p').code }).token;
      const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const start = async () => { const port = await freeSafeHttpPort(); return { b: await startAppBridge({ port, stateDir: dir, devices, beingOf }), url: `http://127.0.0.1:${port}/app/` }; };
      const one = await start();
      await fetch(`${one.url}chats`, { method: 'POST', headers: auth, body: JSON.stringify({ being: 'e' }) });
      const { message } = await (await fetch(`${one.url}chats/app:egpt/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ text: 'antes' }) })).json();
      await one.b.stop();
      const two = await start();
      expect(await (await fetch(`${two.url}chats`, { headers: auth })).json()).toEqual([{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', last_ts: message.ts }]);
      expect((await (await fetch(`${two.url}chats/app:egpt/messages`, { headers: auth })).json()).messages).toEqual([message]);
      await two.b.stop();
    } finally { await devices.flush(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe('revoke', () => {
  it('ends the device\'s open streams; its token is refused from then on', async () => {
    const { call, pair, base, devices } = await limb();
    const token = await pair('pixel');
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    const stream = sse(`${base}chats/${id}/events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    expect(devices.revoke('pixel')).toBe(true);
    await stream.until((_, s) => s.ended);
    expect((await call('GET', 'chats')).status).toBe(401);
    await stream.close();
  });
});
