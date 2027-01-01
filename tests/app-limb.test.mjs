// app-limb.test.mjs — the app limb (src/bridges/app.mjs) on a real loopback server: pairing, bearer auth, a chat
// per being, the JSON and SSE reads, the operator's line (and a note) as it reaches the spine, revoke, status,
// and the outbound through the port adapter (beeper-port.mjs), as the spine calls it. v0.2: files both ways, updates.
// v0.4: the web UI's session cookie (auth, CSRF, revoke) and its files (confined, typed, ETag, CSP).
// v0.5: the device-wide notification stream, GET /app/events. v0.6: background-work statuses as kind: "work", GET /app/work.
// v0.7: the node's work and heartbeats, /app/node/*, an operator device's alone; {node_work} events on ?node_work=1 alone;
// a failed upload. v0.9: update channels; the operator's notes, /app/notes (files under notes/), {notes_changed} on ?notes=1.
// v1.1: the phone, /app/phone/* (an operator device's alone): the notification mirror into app:phone; {phone_request} on ?phone=1.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { rename, mkdtemp, rm, mkdir, writeFile, readFile, readdir, copyFile, symlink, unlink, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { SPINE_VOICE } from '../src/bridges/limb-panel.mjs';
import { makeOutbound } from '../src/spine/sender.mjs';
import { startAppBridge, isAppChatId, APP_NOTE, MAX_FILE_BYTES, EVENTS_MAX } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { MAX_NOTE_BYTES } from '../src/bridges/app-notes.mjs';
import { createAppPhone, MIRROR_BATCH_MAX, PHONE_RESULT_BYTES } from '../src/bridges/app-phone.mjs';
import * as YAML from 'yaml';
import { createBeeperBridgePort } from '../src/bridges/beeper-port.mjs';
import { createSender } from '../src/spine/sender.mjs';
import { reactionEmoji } from '../src/dispatch-line.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { setRoomNode } from '../src/room-core.mjs';
import { createSignal } from './event-signal.mjs';
import { createMsgIdMap } from '../src/msg-id.mjs';

// What the fakes below record calls emit(); waitUntil() re-checks after every emit (no clock).
const { emit, until: waitUntil } = createSignal();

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
    beingOf, onChat: async (c) => { chats.push(c); emit(); },
    beingsFor: async () => Object.values(BEINGS),
    onIncoming: (text, from) => { got.push({ text, from }); emit(); },
    onLog: (m) => { lines.push(m); emit(); },
    ...extra,
  };
  let real = null;   // the app bridge itself: its ping() seam is not on the port
  const b = viaPort ? await createBeeperBridgePort(opts, { start: async (o) => (real = await startAppBridge(o)) }) : (real = await startAppBridge(opts));
  if (viaPort) b.ping = () => real.ping();
  if (viaPort) b.onMessage(({ body, from }) => { got.push({ text: body, from }); emit(); });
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
  // A guest's device (v1.0): /pair guest <name>'s code.
  const pairGuest = async (name = 'Maria') => {
    const r = await call('POST', 'pair', { code: devices.issue(null, { guest: name }).code, device: 'Pixel 7' });
    token = (await r.json()).token;
    return token;
  };
  return { b, port, base, dir, devices, got, chats, lines, call, pair, pairGuest, setToken: (t) => { token = t; } };
}

// Every `data:` event of an SSE response, as it arrives; ids: each one's `id:`.
function sse(href, headers) {
  const ac = new AbortController();
  const events = [], ids = [];
  const state = { status: null, headers: null, ended: false, pings: 0 };
  const done = (async () => {
    const res = await fetch(href, { signal: ac.signal, headers });
    state.headers = res.headers;
    state.status = res.status;
    emit();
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
        if (data.length) { expect(data).toHaveLength(1); events.push(JSON.parse(data[0])); ids.push(block.split('\n').find((l) => l.startsWith('id: '))?.slice(4) ?? null); emit(); }
        else if (block.startsWith(': ping')) { state.pings++; emit(); }
      }
    }
    state.ended = true;
    emit();
  })().catch(() => {});
  const until = async (test) => { await waitUntil(() => { if (!test(events, state)) throw new Error('not yet'); }); return events; };
  return { events, ids, state, until, close: () => { ac.abort(); return done; } };
}

// A timer seam the test fires by hand: `live()` are the armed ones, fire() runs them.
function manualTimers() {
  const all = [];
  return {
    set: (fn, ms) => { const t = { fn, ms, live: true }; all.push(t); emit(); return t; },
    clear: (t) => { if (t) t.live = false; },
    live: () => all.filter((t) => t.live),
    fire: () => { for (const t of all.filter((x) => x.live)) { t.live = false; t.fn(); } },
  };
}

// In-order barrier: a keepalive written after everything already sent reaches the stream after it, so a check made past it sees all.
const barrier = async (stream, b) => { const n = stream.state.pings + 1; b.ping(); await stream.until((_, st) => st.pings >= n); };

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
    expect(list).toEqual([{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', last_ts: expect.any(Number), conversation: null }]);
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

  it('operatorName (limbs.app.operator_name): the name the operator\'s lines and files enter under; from and userId stay "operator"', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-opname-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const saves = [];
    const onMedia = async (meta) => { saves.push(meta); const dest = join(root, meta.fileName); await copyFile(meta.localPath, dest); return dest; };
    const L = await limb({ operatorName: 'An', onMedia, folderOf: async () => root, mediaDir: join(root, 'uploads') });
    const token = await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'wren' })).json();
    const { message } = await (await L.call('POST', `chats/${id}/messages`, { text: 'hola' })).json();
    expect(message.from).toBe('operator');
    expect(L.got[0].from).toMatchObject({ userId: 'operator', senderName: 'An', firstName: 'An', authorized: true });
    await fetch(`${L.base}chats/${id}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain', 'X-Filename': 'a.txt' }, body: 'x' });
    await waitUntil(() => expect(L.got).toHaveLength(2));
    expect(saves[0].senderName).toBe('An');
    expect(L.got[1].from).toMatchObject({ userId: 'operator', senderName: 'An' });
  });

  it('a being\'s message is from the being that said it (the persona the port is handed), with its emoji; else the chat\'s being', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-persona-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'nota.txt'), 'n');
    const { call, pair, b } = await limb({ folderOf: async () => root }, { viaPort: true });
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    const s = b.startStream(id, '⏳', { persona: 'wren', bodyEmoji: '🐦', label: 'Wren' });
    await s.finish('soy wren');
    await b.send(id, 'wren otra vez', { persona: 'wren' });
    await b.sendMedia(id, join(root, 'nota.txt'), { caption: 'la nota', persona: 'wren' });
    await b.send(id, 'sin persona');
    const said = (await (await call('GET', `chats/${id}/messages`)).json()).messages.map((m) => [m.text, m.from, m.emoji]);
    expect(said).toEqual([['soy wren', 'wren', '🐦'], ['wren otra vez', 'wren', '🐦'], ['la nota', 'wren', '🐦'], ['sin persona', 'e', '🐶']]);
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
      expect(await (await fetch(`${two.url}chats`, { headers: auth })).json()).toEqual([{ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', last_ts: message.ts, conversation: null, last: { who: 'operator', mine: true, text: 'antes' } }]);
      expect((await (await fetch(`${two.url}chats/app:egpt/messages`, { headers: auth })).json()).messages).toEqual([message]);
      await two.b.stop();
    } finally { await devices.flush(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe('reactions: the port\'s react, unreact and ownReactions (the emoji train, the steer ack)', () => {

  it('one per sender (the chat\'s being), replaced on change; a removal takes off only that one; each change the message again over SSE, not edited', async () => {
    const { call, pair, base, b } = await limb({}, { viaPort: true });
    const token = await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
    const { message: mine } = await (await call('POST', `chats/${id}/messages`, { text: 'hola' })).json();
    const stream = sse(`${base}chats/${id}/events?since=0`, { Authorization: `Bearer ${token}` });
    await stream.until((ev) => ev.length === 1);
    expect(await b.ownReactions(id, mine.id)).toEqual([]);
    expect(await b.react(id, mine.id, '👾')).toBe(true);
    expect(await b.react(id, mine.id, '🤔')).toBe(true);
    expect(await b.react(id, mine.id, '🤔')).toBe(true);
    expect(await b.ownReactions(id, mine.id)).toEqual(['🤔']);
    expect(await b.unreact(id, mine.id, '👾')).toBe(true);
    expect(await b.unreact(id, mine.id, '🤔')).toBe(true);
    await stream.until((ev) => ev.length === 4);
    await barrier(stream, b);
    expect(stream.events.map((m) => m.reactions)).toEqual([undefined, [{ emoji: '👾', by: 'e' }], [{ emoji: '🤔', by: 'e' }], []]);
    expect(stream.events.every((m) => m.id === mine.id && m.text === 'hola' && m.edited === false)).toBe(true);
    expect(stream.events.map((m) => m.seq)).toEqual([...stream.events.map((m) => m.seq)].sort((x, y) => x - y));
    expect(await b.ownReactions(id, mine.id)).toEqual([]);
    expect(await b.react(id, 'nope', '👍')).toBe(false);
    expect(await b.react('app:nobody', mine.id, '👍')).toBe(false);
    expect(await b.ownReactions(id, 'nope')).toBeNull();
    await stream.close();
  });

  it('kept in the message log: a restart reads them back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-limb-react-'));
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    try {
      const token = devices.pair({ code: devices.issue('p').code }).token;
      const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const start = async () => { const port = await freeSafeHttpPort(); return { b: await startAppBridge({ port, stateDir: dir, devices, beingOf }), url: `http://127.0.0.1:${port}/app/` }; };
      const one = await start();
      await fetch(`${one.url}chats`, { method: 'POST', headers: auth, body: JSON.stringify({ being: 'wren' }) });
      const { message } = await (await fetch(`${one.url}chats/app:wren/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ text: 'antes' }) })).json();
      expect(one.b.sendReaction('app:wren', message.id, '👍')).toBe(true);
      await one.b.stop();
      const two = await start();
      expect((await (await fetch(`${two.url}chats/app:wren/messages`, { headers: auth })).json()).messages).toEqual([expect.objectContaining({ id: message.id, text: 'antes', reactions: [{ emoji: '👍', by: 'wren' }] })]);
      expect(two.b.ownReactions('app:wren', message.id)).toEqual(['👍']);
      await two.b.stop();
    } finally { await devices.flush(); await rm(dir, { recursive: true, force: true }); }
  });

  it('no /app/events notification: not on the operator\'s line, not on a being\'s settled message', async () => {
    const L = await limb({}, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const { message: mine } = await (await L.call('POST', 'chats/app%3Aegpt/messages', { text: 'hola' })).json();
    const stream = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    await L.b.send('app:egpt', 'respuesta', { persona: 'egpt' });
    await stream.until((ev) => ev.length === 1);
    const said = stream.events[0].message;
    await L.b.react('app:egpt', mine.id, '👍');
    await L.b.react('app:egpt', said.id, '❤️');
    await L.b.unreact('app:egpt', said.id, '❤️');
    await barrier(stream, L.b);
    expect(stream.events.map((e) => e.message.text)).toEqual(['respuesta']);
    await stream.close();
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

describe('files (v0.2)', () => {
  // Chats with conversation folders under root/conv/<key>, and an onMedia that saves as media.mjs does: the upload
  // copied under that folder's media/, the saved path back. hold: a promise each save waits for.
  async function filesLimb({ hold = null, ...extra } = {}, how = {}) {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-files-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const folder = (key) => join(root, 'conv', key);
    for (const k of Object.keys(BEINGS)) await mkdir(join(folder(k), 'media'), { recursive: true });
    const saves = [], entered = [];
    const onMedia = async (meta) => {
      entered.push(meta); emit();
      await hold;
      saves.push(meta); emit();
      const dest = join(folder(meta.chatID.slice(4)), 'media', `saved-${meta.msgId}-${meta.fileName}`);
      await copyFile(meta.localPath, dest);
      return dest;
    };
    const L = await limb({ folderOf: async (chatId) => folder(chatId.slice(4)), onMedia, mediaDir: join(root, 'uploads'), ...extra }, how);
    if (how.viaPort) L.b.onMedia(onMedia);   // the port's own registration, as boot's
    const token = await L.pair();
    const upload = (chatId, body, headers = {}) => fetch(`${L.base}chats/${encodeURIComponent(chatId)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, ...headers }, body });
    return { ...L, root, folder, saves, entered, token, upload };
  }
  const messagesOf = async (L, id) => (await (await L.call('GET', `chats/${encodeURIComponent(id)}/messages`)).json()).messages;

  it('a being\'s /media through the port: a message with its file (caption as text, core alone); GET /app/files/<id> serves the bytes, named', async () => {
    const L = await filesLimb({ bridgeSignatureOpen: '🌉', nodeName: 'kg' }, { viaPort: true });
    const { id } = await (await L.call('POST', 'chats', { being: 'e' })).json();
    const bytes = Buffer.from('%PDF-1.4 el informe');
    await mkdir(join(L.folder('egpt'), 'out'));
    await writeFile(join(L.folder('egpt'), 'out', 'informe ñ.pdf'), bytes);
    const sent = await L.b.sendMedia(id, join(L.folder('egpt'), 'out', 'informe ñ.pdf'), { caption: 'el informe', bodyEmoji: '🐶', label: 'E', persona: 'egpt' });
    expect(sent.confirmedId).toEqual(expect.any(String));
    const [m] = await messagesOf(L, id);
    expect(m).toMatchObject({ id: sent.confirmedId, from: 'e', text: 'el informe', done: true, file: { id: expect.any(String), name: 'informe ñ.pdf', size: bytes.length, mime: 'application/pdf' } });
    expect(Object.keys(m.file).sort()).toEqual(['id', 'mime', 'name', 'ready', 'size']);
    const r = await L.call('GET', `files/${m.file.id}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/pdf');
    expect(r.headers.get('content-length')).toBe(String(bytes.length));
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="informe _.pdf"; filename*=UTF-8\'\'informe%20%C3%B1.pdf');
    expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes);
    // no caption: an empty text
    await writeFile(join(L.folder('egpt'), 'foto.png'), 'png');
    await L.b.sendMedia(id, join(L.folder('egpt'), 'foto.png'));
    expect((await messagesOf(L, id)).at(-1)).toMatchObject({ text: '', file: { name: 'foto.png', mime: 'image/png', size: 3 } });
  });

  it('only a file of that chat\'s folder: ../, an absolute path elsewhere, another chat\'s folder, a link out, a folder are refused', async () => {
    const L = await filesLimb({}, { viaPort: true });
    await L.call('POST', 'chats', { being: 'e' });
    await L.call('POST', 'chats', { being: 'wren' });
    await writeFile(join(L.root, 'secret.txt'), 'no');
    await writeFile(join(L.folder('wren'), 'wren.txt'), 'no');
    await mkdir(join(L.root, 'outside'));
    await writeFile(join(L.root, 'outside', 'x.txt'), 'no');
    await symlink(join(L.root, 'outside'), join(L.folder('egpt'), 'link'), 'junction');
    for (const p of ['../../secret.txt', join(L.root, 'secret.txt'), join(L.folder('wren'), 'wren.txt'), join(L.folder('egpt'), 'link', 'x.txt'), join(L.folder('egpt'), 'media'), join(L.folder('egpt'), 'missing.txt')]) {
      expect(await L.b.sendMedia('app:egpt', p, { caption: 'x' })).toBeFalsy();
      expect(L.b.sendFailure('app:egpt')).toMatch(/not a file of this conversation's folder/);
      expect(L.b.sendFailure('app:egpt')).not.toContain(L.root);
    }
    expect(await L.b.sendMedia('app:nobody', join(L.folder('egpt'), 'media'))).toBeFalsy();
    expect(L.b.sendFailure('app:nobody')).toMatch(/no such app chat/);
    expect(await messagesOf(L, 'app:egpt')).toEqual([]);
    for (const p of ['files/nope', 'files/..%2F..%2Fsecret.txt', 'files/', 'files/a/b']) expect((await L.call('GET', p)).status).toBe(404);
    // a file gone since it was sent: 404
    await writeFile(join(L.folder('egpt'), 'tmp.txt'), 'x');
    await L.b.sendMedia('app:egpt', join(L.folder('egpt'), 'tmp.txt'));
    const { file } = (await messagesOf(L, 'app:egpt')).at(-1);
    await unlink(join(L.folder('egpt'), 'tmp.txt'));
    expect((await L.call('GET', `files/${file.id}`)).status).toBe(404);
  });

  it('the spine\'s voice reply (SPINE_VOICE, a temp file): kept under the chat\'s media/, a reply to the text, served once the temp file is gone; a guest\'s chat too', async () => {
    const L = await filesLimb({}, { viaPort: true });
    await L.call('POST', 'chats', { being: 'e' });
    const text = await L.b.send('app:egpt', 'claro');
    const tmp = join(L.root, 'egpt-voice-reply-0011.ogg');
    await writeFile(tmp, 'OggS reply');
    const sent = await L.b.sendMedia('app:egpt', tmp, { replyTo: text.confirmedId, persona: 'egpt', [SPINE_VOICE]: true });
    await unlink(tmp);
    const m = (await messagesOf(L, 'app:egpt')).at(-1);
    expect(m).toMatchObject({ id: sent.confirmedId, from: 'e', text: '', done: true, reply_to: { id: text.confirmedId, from: 'e', text: 'claro' }, file: { name: `saved-${sent.confirmedId}-egpt-voice-reply-0011.ogg`, mime: 'audio/ogg', ready: true } });
    expect(await readdir(join(L.folder('egpt'), 'media'))).toEqual([m.file.name]);
    expect(await (await L.call('GET', `files/${m.file.id}`)).text()).toBe('OggS reply');
    expect(L.saves).toEqual([expect.objectContaining({ chatID: 'app:egpt', network: 'app', kind: 'audio', isVoiceNote: true, isSender: true, senderName: 'E' })]);
  });

  it('a guest\'s chat gets the voice reply, and the guest is served it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-guest-voice-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'media'));
    const onMedia = async (meta) => { const dest = join(root, 'media', meta.fileName); await copyFile(meta.localPath, dest); return dest; };
    const L = await limb({ folderOf: async () => root }, { viaPort: true });
    L.b.onMedia(onMedia);
    await L.pairGuest();
    const { id } = await (await L.call('POST', 'chats', { being: 'e' })).json();
    await writeFile(join(root, 'tmp.ogg'), 'OggS guest');
    await L.b.sendMedia(id, join(root, 'tmp.ogg'), { [SPINE_VOICE]: true });
    const [m] = await messagesOf(L, id);
    expect(await (await L.call('GET', `files/${m.file.id}`)).text()).toBe('OggS guest');
  });

  it('a being\'s own path outside its folder stays refused, named like a voice reply too: no option it can spell lets it through', async () => {
    const L = await filesLimb({}, { viaPort: true });
    await L.call('POST', 'chats', { being: 'e' });
    const outside = join(L.root, 'egpt-voice-reply-0011.ogg');
    await writeFile(outside, 'no');
    const spelled = JSON.parse(JSON.stringify({ caption: 'x', 'spine voice-out': true, 'Symbol(spine voice-out)': true, SPINE_VOICE: true, [SPINE_VOICE]: true }));
    expect(await L.b.sendMedia('app:egpt', outside, spelled)).toBeFalsy();
    expect(L.b.sendFailure('app:egpt')).toMatch(/not a file of this conversation's folder/);
    expect(await messagesOf(L, 'app:egpt')).toEqual([]);
    expect(L.saves).toEqual([]);
  });

  it('a voice note: 🎧 on it through the placement the limb is handed, while the transcriber still holds it, off after', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-listening-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'media'));
    const onMedia = async (meta) => { const dest = join(root, 'media', meta.fileName); await copyFile(meta.localPath, dest); return dest; };
    let release;
    const hold = new Promise((r) => { release = r; });
    const transcribe = async (path, cfg, log, meta, listening) => { const end = await listening?.(); try { await hold; return 'hola'; } finally { await end?.(); } };
    let port = null;
    const outboundFor = (chatId) => makeOutbound({ bridge: { ...port, beingAccount: true } })(null, chatId);
    const L = await limb({ folderOf: async () => root, mediaDir: join(root, 'uploads'), transcribe, outboundFor,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false, listeningReaction: 'operator' }) }, { viaPort: true });
    port = L.b;
    L.b.onMedia(onMedia);
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'wren' });
    const { message } = await (await fetch(`${L.base}chats/app:wren/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/ogg', 'X-Filename': 'voice-1.ogg', 'X-Voice': '1' }, body: 'opus' })).json();
    const note = async () => (await messagesOf(L, 'app:wren')).find((m) => m.id === message.id);
    await waitUntil(async () => expect((await note()).reactions).toEqual([{ emoji: '🎧', by: 'wren' }]));
    expect((await note()).transcript).toBeUndefined();
    release();
    // The file last: its save writes the message log, which the cleanup must not meet half-written.
    await waitUntil(async () => expect(await note()).toMatchObject({ transcript: true, text: 'hola', reactions: [], file: { ready: true } }));
  });

  it('a file\'s id survives a restart: kept in the message log', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-files-restart-'));
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    try {
      const token = devices.pair({ code: devices.issue('p').code }).token;
      const auth = { Authorization: `Bearer ${token}` };
      const folderOf = async () => join(dir, 'conv');
      await mkdir(join(dir, 'conv'));
      await writeFile(join(dir, 'conv', 'a.txt'), 'antes y después');
      const start = async () => { const port = await freeSafeHttpPort(); return { b: await startAppBridge({ port, stateDir: dir, devices, beingOf, folderOf }), url: `http://127.0.0.1:${port}/app/` }; };
      const one = await start();
      await fetch(`${one.url}chats`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ being: 'e' }) });
      await one.b.sendMedia('app:egpt', join(dir, 'conv', 'a.txt'));
      await one.b.stop();
      const two = await start();
      const [m] = (await (await fetch(`${two.url}chats/app:egpt/messages`, { headers: auth })).json()).messages;
      expect(await (await fetch(`${two.url}files/${m.file.id}`, { headers: auth })).text()).toBe('antes y después');
      await two.b.stop();
    } finally { await devices.flush(); await rm(dir, { recursive: true, force: true }); }
  });

  it('an upload: {message} with its file; saved under media/ through onMedia, the being gets the caption and the media line', async () => {
    const L = await filesLimb();
    await L.call('POST', 'chats', { being: 'wren' });
    const bytes = randomBytes(200_000);
    const r = await L.upload('app:wren', bytes, { 'Content-Type': 'image/jpeg', 'X-Filename': encodeURIComponent('foto ñ.jpg'), 'X-Caption': encodeURIComponent('mira esto ✨') });
    expect(r.status).toBe(200);
    const { message } = await r.json();
    expect(message).toMatchObject({ from: 'operator', text: 'mira esto ✨', done: true, file: { id: expect.any(String), name: 'foto ñ.jpg', size: bytes.length, mime: 'image/jpeg' } });
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.saves).toEqual([expect.objectContaining({ chatID: 'app:wren', chatName: 'Wren', network: 'app', msgId: message.id, senderName: 'operator', kind: 'image', mime: 'image/jpeg', fileName: 'foto ñ.jpg', caption: 'mira esto ✨' })]);
    const name = `saved-${message.id}-foto ñ.jpg`;
    expect(await readFile(join(L.folder('wren'), 'media', name))).toEqual(bytes);
    expect(L.got[0].text).toBe(`mira esto ✨\n(image foto ñ.jpg) [saved: media/${name}]`);
    expect(L.got[0].from).toMatchObject({ chatId: 'app:wren', network: 'app', authorized: true, senderName: 'operator', replyToBeing: 'wren', msgKey: message.id });
    expect(Buffer.from(await (await L.call('GET', `files/${message.file.id}`)).arrayBuffer())).toEqual(bytes);
    expect(await readdir(join(L.root, 'uploads'))).toEqual([]);
    // no caption, no Content-Type: the media line alone, the type by its name
    const { message: two } = await (await L.upload('app:wren', Buffer.from('a,b'), { 'X-Filename': encodeURIComponent('datos.csv') })).json();
    expect(two).toMatchObject({ text: '', file: { name: 'datos.csv', mime: 'text/csv', size: 3 } });
    await waitUntil(() => expect(L.got).toHaveLength(2));
    expect(L.got[1].text).toBe(`(document datos.csv) [saved: media/saved-${two.id}-datos.csv]`);
  });

  it('a line sent right after a file reaches the being after the file, once it is saved', async () => {
    let release;
    const hold = new Promise((r) => { release = r; });
    const L = await filesLimb({ hold });
    await L.call('POST', 'chats', { being: 'e' });
    const { message } = await (await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': 'a.txt' })).json();
    await L.call('POST', 'chats/app%3Aegpt/messages', { text: '¿qué dice?' });
    await waitUntil(() => expect(L.entered).toHaveLength(1));   // the save is held, and the line is queued behind it
    expect(L.got).toEqual([]);
    expect((await L.call('GET', `files/${message.file.id}`)).status).toBe(404);   // not saved yet
    release();
    await waitUntil(() => expect(L.got).toHaveLength(2));
    expect(L.got.map((g) => g.text)).toEqual([`(document a.txt) [saved: media/saved-${message.id}-a.txt]`, '¿qué dice?']);
  });

  it('a retried X-Id gets the first answer: saved and delivered once', async () => {
    const L = await filesLimb();
    await L.call('POST', 'chats', { being: 'e' });
    const h = { 'X-Filename': 'a.txt', 'X-Id': 'client-id-0000000002' };
    const a = await (await L.upload('app:egpt', Buffer.from('uno'), h)).json();
    const b = await (await L.upload('app:egpt', Buffer.from('uno'), h)).json();
    expect(b).toEqual(a);
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.saves).toHaveLength(1);
    expect(await messagesOf(L, 'app:egpt')).toHaveLength(1);
  });

  it('an upload is ready: false until it is saved, then the same message again over SSE as an edit, ready: true', async () => {
    let release;
    const hold = new Promise((r) => { release = r; });
    const L = await filesLimb({ hold });
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}chats/app%3Aegpt/events?since=0`, { Authorization: `Bearer ${L.token}` });
    const { message } = await (await L.upload('app:egpt', Buffer.from('png'), { 'Content-Type': 'image/png', 'X-Filename': 'a.png' })).json();
    expect(message.file.ready).toBe(false);
    await stream.until((ev) => ev.some((e) => e.id === message.id));
    expect((await L.call('GET', `files/${message.file.id}`)).status).toBe(404);
    release();
    const ev = await stream.until((e) => e.some((x) => x.id === message.id && x.file.ready));
    const again = ev.filter((e) => e.id === message.id);
    expect(again.map((e) => e.file.ready)).toEqual([false, true]);
    expect(again[1]).toMatchObject({ text: '', edited: false, file: { id: message.file.id, name: 'a.png' } });
    expect(again[1].seq).toBeGreaterThan(again[0].seq);
    expect((await L.call('GET', `files/${message.file.id}`)).status).toBe(200);
    expect((await messagesOf(L, 'app:egpt'))[0].file.ready).toBe(true);
    await stream.close();
  });

  it('a batch (X-Batch, -Count, -Index): one line to the being, captions and media lines in index order', async () => {
    const timers = manualTimers();
    const L = await filesLimb({ batchTimers: timers });
    await L.call('POST', 'chats', { being: 'e' });
    const batch = (index, extra = {}) => ({ 'X-Batch': 'batch-id-00000000001', 'X-Batch-Count': '2', 'X-Batch-Index': String(index), ...extra });
    const two = await (await L.upload('app:egpt', Buffer.from('b'), { 'Content-Type': 'image/png', 'X-Filename': 'b.png', ...batch(1) })).json();
    await waitUntil(() => expect(timers.live()).toHaveLength(1));   // saved, waiting for its next file
    expect(L.got).toEqual([]);
    const one = await (await L.upload('app:egpt', Buffer.from('a'), { 'Content-Type': 'image/png', 'X-Filename': 'a.png', 'X-Caption': encodeURIComponent('¿cuál es mejor?'), ...batch(0) })).json();
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.got[0].text).toBe(`¿cuál es mejor?\n(image a.png) [saved: media/saved-${one.message.id}-a.png]\n(image b.png) [saved: media/saved-${two.message.id}-b.png]`);
    expect(L.got[0].from).toMatchObject({ chatId: 'app:egpt', authorized: true, msgKey: one.message.id });
    expect((await messagesOf(L, 'app:egpt')).map((m) => [m.file.name, m.text])).toEqual([['b.png', ''], ['a.png', '¿cuál es mejor?']]);
    await waitUntil(() => expect(timers.live()).toHaveLength(0));   // nothing left that could deliver again
    expect(L.got).toHaveLength(1);
    for (const bad of [{ 'X-Batch': 'short' }, batch(2), batch(-1), batch(0, { 'X-Batch-Count': 'x' }), { 'X-Batch': 'batch-id-00000000002' }]) {
      expect((await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': 'x.txt', ...bad })).status).toBe(400);
    }
  });

  it('a batch short of a file: what came reaches the being once none has been on its way for batchIdleMs', async () => {
    const timers = manualTimers();
    const L = await filesLimb({ batchIdleMs: 300, batchTimers: timers });
    await L.call('POST', 'chats', { being: 'e' });
    const batch = (index) => ({ 'X-Batch': 'batch-id-00000000003', 'X-Batch-Count': '3', 'X-Batch-Index': String(index) });
    const one = await (await L.upload('app:egpt', Buffer.from('a'), { 'X-Filename': 'a.txt', 'X-Caption': 'mira', ...batch(0) })).json();
    const two = await (await L.upload('app:egpt', Buffer.from('b'), { 'X-Filename': 'b.txt', ...batch(1) })).json();
    await waitUntil(() => expect(L.saves).toHaveLength(2));
    await waitUntil(() => expect(timers.live().map((t) => t.ms)).toEqual([300]));   // both saved, the idle wait armed
    expect(L.got).toEqual([]);
    timers.fire();
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.got[0].text).toBe(`mira\n(document a.txt) [saved: media/saved-${one.message.id}-a.txt]\n(document b.txt) [saved: media/saved-${two.message.id}-b.txt]`);
    expect(L.lines.join('\n')).toMatch(/batch batch-id-00000000003: 2 of 3 file\(s\) came/);
    expect(timers.live()).toEqual([]);
    expect(L.got).toHaveLength(1);
  });

  it('over 50 MB is a 413, declared or streamed: nothing kept, saved, delivered or shown', async () => {
    const L = await filesLimb();
    await L.call('POST', 'chats', { being: 'e' });
    const declared = await L.upload('app:egpt', Buffer.alloc(MAX_FILE_BYTES + 1), { 'X-Filename': 'big.bin' });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: 'file too large', max_bytes: MAX_FILE_BYTES });
    // chunked, no Content-Length: refused once it passes the cap
    const streamed = await new Promise((resolve, reject) => {
      const req = request(`${L.base}chats/app%3Aegpt/files`, { method: 'POST', headers: { Authorization: `Bearer ${L.token}`, 'X-Filename': 'big.bin', 'Transfer-Encoding': 'chunked' } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      const chunk = Buffer.alloc(1024 * 1024);
      for (let i = 0; i <= MAX_FILE_BYTES / chunk.length; i++) req.write(chunk);
      req.end();
    });
    expect(streamed).toEqual({ status: 413, body: { error: 'file too large', max_bytes: MAX_FILE_BYTES } });
    // exactly the cap is taken
    expect((await L.upload('app:egpt', Buffer.alloc(MAX_FILE_BYTES), { 'X-Filename': 'max.bin' })).status).toBe(200);
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.saves.map((s) => s.fileName)).toEqual(['max.bin']);
    expect((await messagesOf(L, 'app:egpt')).map((m) => m.file.name)).toEqual(['max.bin']);
    expect(await readdir(join(L.root, 'uploads'))).toEqual([]);
  });

  it('a save that fails (the host throws, or saves outside the folder): the message again, file.failed: true; the being is not told', async () => {
    const L = await filesLimb({ onMedia: async (meta) => { if (meta.fileName === 'boom.txt') throw new Error('disk full'); return join(L.root, 'elsewhere.txt'); } });
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}chats/app%3Aegpt/events?since=0`, { Authorization: `Bearer ${L.token}` });
    const { message: one } = await (await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': 'boom.txt' })).json();
    const { message: two } = await (await L.upload('app:egpt', Buffer.from('y'), { 'X-Filename': 'out.txt' })).json();
    expect(one.file).toEqual({ id: expect.any(String), name: 'boom.txt', size: 1, mime: 'text/plain', ready: false });
    const ev = await stream.until((e) => e.filter((x) => x.file?.failed).length === 2);
    expect(ev.filter((x) => x.id === one.id).map((x) => x.file.failed ?? false)).toEqual([false, true]);
    expect((await messagesOf(L, 'app:egpt')).map((m) => [m.id, m.file.ready, m.file.failed])).toEqual([[one.id, false, true], [two.id, false, true]]);
    expect(L.got).toEqual([]);
    expect(L.lines.some((l) => l.includes('disk full'))).toBe(true);
    await stream.close();
  });

  it('an upload a restart cut before its save is failed in the log the limb reads back', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'egpt-app-state-'));
    live.push(() => rm(stateDir, { recursive: true, force: true }));
    await mkdir(join(stateDir, 'app-messages'), { recursive: true });
    const cut = { id: '5', from: 'operator', text: '', done: true, seq: 5, ts: 1, file: { id: 'f-cut', name: 'a.png', size: 3, mime: 'image/png', path: null } };
    const kept = { id: '6', from: 'operator', text: '', done: true, seq: 6, ts: 2, file: { id: 'f-kept', name: 'b.png', size: 3, mime: 'image/png', path: 'media/b.png' } };
    await writeFile(join(stateDir, 'app-messages', 'egpt.json'), JSON.stringify([cut, kept]));
    const L = await filesLimb({ stateDir });
    expect((await messagesOf(L, 'app:egpt')).map((m) => [m.file.id, m.file.ready, m.file.failed ?? false])).toEqual([['f-cut', false, true], ['f-kept', true, false]]);
  });

  it('refusals: no or undecodable X-Filename, undecodable X-Caption 400; an unknown chat 404; no token 401 on files, uploads and the update', async () => {
    const L = await filesLimb();
    await L.call('POST', 'chats', { being: 'e' });
    expect((await L.upload('app:egpt', Buffer.from('x'))).status).toBe(400);
    expect((await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': '%E0%A4%A' })).status).toBe(400);
    expect((await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': '..' })).status).toBe(400);
    expect((await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': 'a.txt', 'X-Caption': '%E0%A4%A' })).status).toBe(400);
    expect((await L.upload('app:wren', Buffer.from('x'), { 'X-Filename': 'a.txt' })).status).toBe(404);
    // a name is its last segment
    const { message } = await (await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': encodeURIComponent('..\\..\\evil.txt') })).json();
    expect(message.file.name).toBe('evil.txt');
    // form-style '+' (Java's URLEncoder) is a space; a literal '+' comes as %2B
    const { message: plus } = await (await L.upload('app:egpt', Buffer.from('x'), { 'X-Filename': 'mi+foto%2B1.jpg', 'X-Caption': 'a+b%2Bc' })).json();
    expect(plus).toMatchObject({ text: 'a b+c', file: { name: 'mi foto+1.jpg' } });
    L.setToken(null);
    for (const [m, p] of [['GET', `files/${message.file.id}`], ['GET', 'update'], ['POST', 'chats/app%3Aegpt/files']]) expect((await L.call(m, p)).status).toBe(401);
    L.setToken('not-a-token');
    expect((await L.call('GET', `files/${message.file.id}`)).status).toBe(401);
  });

  it('GET /app/update: 404 without apk_dir or latest.json; the APK it names, served by its file_id; a file outside apk_dir is no update', async () => {
    expect((await (await filesLimb()).call('GET', 'update')).status).toBe(404);
    const apk = await mkdtemp(join(tmpdir(), 'egpt-app-apk-'));
    live.push(() => rm(apk, { recursive: true, force: true }));
    const L = await filesLimb({ apkDir: join(apk, 'dir') });
    await mkdir(join(apk, 'dir'));
    expect((await L.call('GET', 'update')).status).toBe(404);
    const bytes = randomBytes(3000);
    await writeFile(join(apk, 'dir', 'egpt-android-0.2.0.apk'), bytes);
    await writeFile(join(apk, 'dir', 'latest.json'), JSON.stringify({ versionName: '0.2.0', versionCode: 20, file: 'egpt-android-0.2.0.apk' }));
    const r = await L.call('GET', 'update');
    expect(r.status).toBe(200);
    const u = await r.json();
    expect(u).toEqual({ versionName: '0.2.0', versionCode: 20, size: 3000, file_id: expect.stringMatching(/^[A-Za-z0-9_-]+$/) });
    const f = await L.call('GET', `files/${u.file_id}`);
    expect(f.headers.get('content-type')).toBe('application/vnd.android.package-archive');
    expect(f.headers.get('content-length')).toBe('3000');
    expect(f.headers.get('content-disposition')).toBe('attachment; filename="egpt-android-0.2.0.apk"; filename*=UTF-8\'\'egpt-android-0.2.0.apk');
    expect(Buffer.from(await f.arrayBuffer())).toEqual(bytes);
    await writeFile(join(apk, 'secret.apk'), 'no');
    for (const file of ['../secret.apk', join(apk, 'secret.apk'), join(apk, 'dir', 'egpt-android-0.2.0.apk'), 'missing.apk', '']) {
      await writeFile(join(apk, 'dir', 'latest.json'), JSON.stringify({ versionName: '0.2.1', versionCode: 21, file }));
      expect((await L.call('GET', 'update')).status).toBe(404);
    }
    await writeFile(join(apk, 'dir', 'latest.json'), JSON.stringify({ versionName: '0.2.1', file: 'egpt-android-0.2.0.apk' }));
    expect((await L.call('GET', 'update')).status).toBe(404);
    await writeFile(join(apk, 'dir', 'latest.json'), '{ not json');
    expect((await L.call('GET', 'update')).status).toBe(404);
    // no longer offered: its id is not served
    expect((await L.call('GET', `files/${u.file_id}`)).status).toBe(404);
  });

  it('GET /app/update?channel=: {stable, candidate} each served by its own file_id; flat latest.json is stable; no channel: stable', async () => {
    const apk = await mkdtemp(join(tmpdir(), 'egpt-app-apk-'));
    live.push(() => rm(apk, { recursive: true, force: true }));
    const L = await filesLimb({ apkDir: apk });
    const stable = randomBytes(1000), candidate = randomBytes(2000);
    await writeFile(join(apk, 'egpt-android-0.6.0.apk'), stable);
    await writeFile(join(apk, 'egpt-android-0.7.0.apk'), candidate);
    const get = async (q = '') => { const r = await L.call('GET', `update${q}`); return [r.status, await r.json()]; };
    // the flat shape: stable alone
    await writeFile(join(apk, 'latest.json'), JSON.stringify({ versionName: '0.6.0', versionCode: 60, file: 'egpt-android-0.6.0.apk' }));
    const [s0, flat] = await get();
    expect([s0, flat]).toEqual([200, { versionName: '0.6.0', versionCode: 60, size: 1000, file_id: expect.any(String) }]);
    expect(await get('?channel=stable')).toEqual([200, flat]);
    expect((await get('?channel=candidate'))[0]).toBe(404);
    // channels
    await writeFile(join(apk, 'latest.json'), JSON.stringify({
      stable: { versionName: '0.6.0', versionCode: 60, file: 'egpt-android-0.6.0.apk' },
      candidate: { versionName: '0.7.0', versionCode: 70, file: 'egpt-android-0.7.0.apk' },
    }));
    expect(await get()).toEqual([200, flat]);
    expect(await get('?channel=stable')).toEqual([200, flat]);
    const [s1, cand] = await get('?channel=candidate');
    expect([s1, cand]).toEqual([200, { versionName: '0.7.0', versionCode: 70, size: 2000, file_id: expect.any(String) }]);
    expect(cand.file_id).not.toBe(flat.file_id);
    for (const [u, bytes] of [[flat, stable], [cand, candidate]]) expect(Buffer.from(await (await L.call('GET', `files/${u.file_id}`)).arrayBuffer())).toEqual(bytes);
    expect((await get('?channel=beta'))[0]).toBe(400);
    // a channel absent, or broken, is a 404 for it alone
    await writeFile(join(apk, 'latest.json'), JSON.stringify({ candidate: { versionName: '0.7.0', versionCode: 70, file: 'egpt-android-0.7.0.apk' } }));
    expect((await get())[0]).toBe(404);
    expect(await get('?channel=candidate')).toEqual([200, cand]);
    expect((await L.call('GET', `files/${flat.file_id}`)).status).toBe(404);
    await writeFile(join(apk, 'latest.json'), JSON.stringify({ stable: { versionName: '0.6.0', versionCode: 60, file: 'egpt-android-0.6.0.apk' }, candidate: { versionName: '0.7.0', file: '../x.apk' } }));
    expect(await get()).toEqual([200, flat]);
    expect((await get('?channel=candidate'))[0]).toBe(404);
    expect((await L.call('GET', `files/${cand.file_id}`)).status).toBe(404);
  });
  it('GET /app/download: public (no bearer, no cookie); the candidate APK by default (operator 2026-12-21), ?channel=stable its own; 400 bogus channel; 404 none; other methods 405; the rest of /app still 401', async () => {
    expect((await (await filesLimb()).call('GET', 'download')).status).toBe(404);
    const apk = await mkdtemp(join(tmpdir(), 'egpt-app-apk-'));
    live.push(() => rm(apk, { recursive: true, force: true }));
    const L = await filesLimb({ apkDir: apk });
    L.setToken(null);
    expect((await L.call('GET', 'download')).status).toBe(404);
    const stable = randomBytes(1000), candidate = randomBytes(2000);
    await writeFile(join(apk, 'egpt-android-0.6.0.apk'), stable);
    await writeFile(join(apk, 'egpt-android-0.7.0.apk'), candidate);
    await writeFile(join(apk, 'latest.json'), JSON.stringify({
      stable: { versionName: '0.6.0', versionCode: 60, file: 'egpt-android-0.6.0.apk' },
      candidate: { versionName: '0.7.0', versionCode: 70, file: 'egpt-android-0.7.0.apk' },
    }));
    for (const [q, bytes, name] of [['', candidate, 'egpt-android-0.7.0.apk'], ['?channel=stable', stable, 'egpt-android-0.6.0.apk'], ['?channel=candidate', candidate, 'egpt-android-0.7.0.apk']]) {
      const r = await L.call('GET', `download${q}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/vnd.android.package-archive');
      expect(r.headers.get('content-disposition')).toBe(`attachment; filename="${name}"; filename*=UTF-8''${name}`);
      expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes);
    }
    expect((await L.call('GET', 'download?channel=bogus')).status).toBe(400);
    for (const m of ['POST', 'PUT', 'DELETE']) expect((await L.call(m, 'download')).status).toBe(405);
    await writeFile(join(apk, 'latest.json'), JSON.stringify({ stable: { versionName: '0.6.0', versionCode: 60, file: 'egpt-android-0.6.0.apk' } }));
    expect((await L.call('GET', 'download?channel=candidate')).status).toBe(404);
    // only the binary is public
    for (const p of ['update', 'chats', 'files/x']) expect((await L.call('GET', p)).status).toBe(401);
  });

});

describe('doors (v0.3; v1.3: the app as a client of the chat)', () => {
  // The host's side as boot keeps it: the conversations a being may open, the doors made (doorOf reads them back), each
  // conversation's transcript (transcripts.read) and its records as they land (say: appended, then onRecord), and the
  // posts a door makes in its chat (doorSend). A Telegram bot's chat takes no line.
  const FAM = '/t/familia.md', TRABAJO = '/t/trabajo.md';
  const FILE_AT = Date.UTC(2026, 11, 4, 12, 0);   // a transcript's mtime: its lines say HH:MM, the day is worked out from it
  const at = (hh, mm) => Date.UTC(2026, 11, 4, hh, mm);
  function host() {
    const convs = { egpt: [{ conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp' }, { conversation: 'telegram/tg:7', title: 'Trabajo', surface: 'telegram' }] };
    const paths = { 'whatsapp/grp@g.us': FAM, 'telegram/tg:7': TRABAJO };
    const everyone = [
      { conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp', beings: [{ handle: 'wren', emoji: '🐦' }, { handle: 'e', emoji: '🐶' }], last_ts: 5000, transcript: FAM },
      { conversation: 'telegram/tg:7', title: 'Trabajo', surface: 'telegram', beings: [{ handle: 'e', emoji: '🐶' }], last_ts: 9000, transcript: TRABAJO },
    ];
    const doors = new Map(), asked = [], sent = [], files = new Map(), reads = [], mtimes = new Map(), archived = {};
    let recorded = () => {}, reacted = () => {};
    const now = (c) => ({ ...c, to: c.conversation.split('/')[1], transcript: paths[c.conversation], readOnly: c.surface === 'telegram' ? 'a Telegram bot chat' : null });
    return {
      doors, asked, sent, files, archived,
      record: (r) => recorded(r),
      react: (r) => reacted(r),
      onReacted: (fn) => { reacted = fn; },
      reads, set: (path, text) => { files.set(path, text); mtimes.set(path, (mtimes.get(path) ?? FILE_AT) + 1); },
      say: (path, entry) => { files.set(path, `${files.get(path) ?? ''}${entry}\n\n`); mtimes.set(path, (mtimes.get(path) ?? FILE_AT) + 1); recorded({ path, entry }); },
      conversations: async (being) => (being == null ? everyone : convs[being] ?? []),
      onDoor: async (d) => { asked.push(d); const at = (convs[d.being] ?? everyone).find((c) => c.conversation === d.conversation); if (at) doors.set(d.chatId, at); return at ? now(at) : null; },
      doorOf: async (chatId) => (doors.has(chatId) ? now(doors.get(chatId)) : null),
      transcripts: {
        read: async (path) => files.get(path) ?? null, onRecord: (fn) => { recorded = fn; },
        stat: async (path) => (files.has(path) ? { size: Buffer.byteLength(files.get(path)), mtimeMs: mtimes.get(path) ?? FILE_AT } : null),
        bytes: async (path, from, length = Infinity) => { reads.push({ path, from }); return files.has(path) ? Buffer.from(files.get(path)).subarray(from, from + length) : null; },
        archives: async (path) => archived[path] ?? [],
      },
      doorSend: async (p) => { sent.push(p); return { id: `s${sent.length}` }; },
      operatorName: 'An',
    };
  }
  const DOOR = /^app:egpt\.[0-9a-f]{12}$/;
  const said = async (call, id) => (await (await call('GET', `chats/${encodeURIComponent(id)}/messages`)).json()).messages;
  const brief = (m) => [m.from, m.text, ...(m.name ? [m.name] : []), ...(m.reactions ? [m.reactions.map((r) => `${r.emoji}${r.by}`).join(' ')] : []), ...(m.edited ? ['edited'] : [])];

  it('GET /app/conversations?being=<handle>: the host\'s list for that being; an unknown being or none is a 404', async () => {
    const h = host();
    const { call, pair } = await limb(h);
    await pair();
    expect(await (await call('GET', 'conversations?being=e')).json()).toEqual(await h.conversations('egpt'));
    expect(await (await call('GET', 'conversations?being=wren')).json()).toEqual([]);
    expect((await call('GET', 'conversations?being=nobody')).status).toBe(404);
    expect((await call('POST', 'conversations', {})).status).toBe(405);
  });

  it('GET /app/conversations with no being: the host\'s list of every conversation with a being on it, each with the door already open on it (the most recently used), else null; an operator device\'s alone', async () => {
    const h = host();
    const { call, pair, pairGuest, setToken } = await limb(h);
    await pair();
    const get = async () => (await (await call('GET', 'conversations')).json()).map((c) => [c.title, c.chat]);
    expect(await get()).toEqual([['Familia', null], ['Trabajo', null]]);
    expect((await (await call('GET', 'conversations')).json())[0]).toMatchObject({ surface: 'whatsapp', beings: [{ handle: 'wren', emoji: '🐦' }, { handle: 'e', emoji: '🐶' }], last_ts: 5000 });
    const e = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const wren = await (await call('POST', 'chats', { being: 'wren', conversation: 'whatsapp/grp@g.us' })).json();
    expect(await get()).toEqual([['Familia', e.id], ['Trabajo', null]]);   // a tie: the first made
    await call('POST', `chats/${encodeURIComponent(wren.id)}/messages`, { text: 'hola' });
    expect(await get()).toEqual([['Familia', wren.id], ['Trabajo', null]]);
    await pairGuest();
    expect((await call('GET', 'conversations')).status).toBe(403);
    setToken(null);
  });

  // The lines from others, by their time, as a transcript says them: what a door would show as not the operator's.
  const SAID = [
    'Maria@[Familia].wa (09:00) #m1: buenos días',
    'E@[Familia].wa (09:01): hola Maria',
    'An@[Familia].wa (09:02) #a1: qué tal',
    'Rodz@[Familia].wa (09:03) #m2: 🐶 E: hola<kg>',
    'E@[Familia].wa (09:04): (streaming) pensa',
    'E@[Familia].wa (09:04): (not surfaced) nada',
    '[ Maria@[Familia].wa (09:05): reacted 👍 to #m1 "buenos días" ]',
    '[ Maria@[Familia].wa (09:06): edited #m1\n    - buenos días\n    + buenos días a todos ]',
    'E@[Familia].wa (09:07): /react #m1 ☀️',
    'Roger@[Familia].wa (09:08) #v1: (voice note, 35s — being transcribed…)',
    'Roger@[Familia].wa (09:09): [re #v1] (voice transcription, 35s) Claro, eso fue lo que hizo.',
  ];
  const inOf = async (call, conversation = 'whatsapp/grp@g.us') => (await (await call('GET', 'conversations')).json()).find((c) => c.conversation === conversation);

  it.each([
    ['a person', 'Maria@[Familia].wa (09:00) #m1: **buenos** días, [mira](https://x.test)\n- uno', { who: 'Maria', text: 'buenos días, mira uno' }],
    ['the operator', 'An@[Familia].wa (09:00) #a1: gracias', { who: 'An', mine: true, text: 'gracias' }],
    ['a being: not its actions, this node\'s frame or a stream', 'E@[Familia].wa (09:00): listo\n\nRodz@[Familia].wa (09:01) #m2: 🐶 E: listo<kg>\n\nE@[Familia].wa (09:02): (streaming) pensa\n\nE@[Familia].wa (09:03): /react #m1 ☀️', { who: 'E', text: 'listo' }],
    ['a photo with words', 'Maria@[Familia].wa (09:00) #m1: el techo\n(image roof.jpg) [saved: media/roof.jpg]', { who: 'Maria', text: 'el techo', kind: 'image' }],
    ['a file alone', 'Maria@[Familia].wa (09:00) #m1: (document notes.pdf) [saved: media/notes.pdf]', { who: 'Maria', text: 'notes.pdf', kind: 'file' }],
    ['a long line, cut', `Maria@[Familia].wa (09:00) #m1: ${'a'.repeat(300)}`, { who: 'Maria', text: `${'a'.repeat(119)}…` }],
  ])('GET /app/conversations: `last`, the newest line, %s', async (_, said, last) => {
    const h = host();
    h.files.set(FAM, `${said}\n\n`);
    const { call, pair } = await limb(h);
    await pair();
    expect((await inOf(call)).last).toEqual(last);
  });

  // A line posted through a shared account or the bot: who really spoke, when its head says so surely.
  it.each([
    ['a being of this node', 'eGPT Test@[Familia].wa (09:00) #m1: 🐦 Wren: I found it', { who: 'Wren', text: 'I found it' }],
    ['another node\'s being, on a framed line', 'Rodz@[Familia].wa (09:00) #m1: ☁ N: hola<nu>', { who: 'N', text: 'hola' }],
    ['a stamp of no being known, unframed: as it is', 'Rodz@[Familia].wa (09:00) #m1: ✅ Done: shipped', { who: 'Rodz', text: '✅ Done: shipped' }],
    ['a being\'s name under another emoji: as it is', 'Rodz@[Familia].wa (09:00) #m1: ✅ Wren: shipped', { who: 'Rodz', text: '✅ Wren: shipped' }],
    ['the operator\'s app line, posted by the bot', 'eGPT Test@[Familia].wa (09:00) #m1: 🤖 An: the roof\n(image roof.jpg) [saved: media/roof.jpg]', { who: 'An', mine: true, text: 'the roof', kind: 'image' }],
    ['the operator\'s head typed by someone else: as it is', 'Maria@[Familia].wa (09:00) #m1: 🤖 An: not me', { who: 'Maria', text: '🤖 An: not me' }],
  ])('GET /app/conversations: `last` says who spoke, %s', async (_, said, last) => {
    const h = host();
    h.files.set(FAM, `${said}\n\n`);
    const { call, pair } = await limb({ ...h, botName: () => 'eGPT Test' });
    await pair();
    expect((await inOf(call)).last).toEqual(last);
  });

  it('pictures: `pic` and `group` on the lists and the door\'s card when known, the list never waiting; GET /app/avatar by conversation, an operator\'s alone', async () => {
    const h = host();
    const bytes = Buffer.from('89504e470d0a1a0a0000', 'hex');
    const asked = [];
    const pics = {
      info: (c) => (c === 'whatsapp/grp@g.us' ? { pic: 'v1', group: true } : {}),
      read: async (c) => (c === 'whatsapp/grp@g.us' ? { bytes, type: 'image/png', version: 'v1' } : null),
      refresh: (all) => { asked.push(all); return new Promise(() => {}); },
      onChange: () => () => {},
    };
    const { call, pair, pairGuest, setToken } = await limb({ ...h, pics });
    await pair();
    const door = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const [fam, work] = await (await call('GET', 'conversations')).json();
    expect(fam).toMatchObject({ pic: 'v1', group: true });
    expect(work).not.toHaveProperty('pic');
    expect((await (await call('GET', 'chats')).json()).find((c) => c.id === door.id)).toMatchObject({ pic: 'v1', group: true });
    expect(asked).toEqual([['whatsapp/grp@g.us', 'telegram/tg:7'], ['whatsapp/grp@g.us']]);
    const got = await call('GET', `avatar?conversation=${encodeURIComponent('whatsapp/grp@g.us')}&v=v1`);
    expect([got.status, got.headers.get('content-type'), got.headers.get('x-content-type-options'), got.headers.get('cache-control')]).toEqual([200, 'image/png', 'nosniff', 'private, max-age=31536000, immutable']);
    expect(Buffer.from(await got.arrayBuffer())).toEqual(bytes);
    expect((await call('GET', 'avatar?conversation=whatsapp/grp@g.us&v=old')).headers.get('cache-control')).toBe('no-store');
    expect((await call('GET', 'avatar?conversation=telegram/tg:7')).status).toBe(404);
    expect((await call('POST', 'avatar', {})).status).toBe(405);
    await pairGuest();
    expect((await call('GET', 'avatar?conversation=whatsapp/grp@g.us')).status).toBe(403);
    setToken(null);
    expect((await call('GET', 'avatar?conversation=whatsapp/grp@g.us')).status).toBe(401);
  });

  it('a quoted line says what it answers, older than the panel too; a person\'s line their picture\'s version key', async () => {
    const h = host();
    const filler = Array.from({ length: 700 }, (_, i) => `Maria@[Familia].wa (09:01) #f${i}: relleno ${i}`);
    h.files.set(FAM, `${['Maria@[Familia].wa (09:00) #old: el primero', ...filler,
      'Maria@[Familia].wa (09:03) #q1: [re #old] respondo al viejo',
      'E@[Familia].wa (09:04): /reply #q1 visto',
      'An@[Familia].wa (09:05) #q2: [re #gone] a uno que no está',
      'Maria@[Familia].wa (09:06) #q3: [re #f699] al anterior'].join('\n\n')}\n\n`);
    const asked = [];
    const pics = { info: () => ({}), refresh: async () => {}, onChange: () => () => {}, people: async (c) => { asked.push(c); },
      person: (c, name) => (c === 'whatsapp/grp@g.us' && name === 'Maria' ? { pic: 'v9' } : {}), read: async (c, name) => (name === 'Maria' ? { bytes: Buffer.from('x'), type: 'image/png', version: 'v9' } : null) };
    const { call, pair } = await limb({ ...h, pics });
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const list = await said(call, id), by = (wid) => list.find((m) => m.wid === wid);
    expect(by('q1').reply_to).toEqual({ wid: 'old', from: 'Maria', text: 'el primero', ts: expect.any(Number) });
    expect(list.find((m) => m.from === 'e').reply_to).toEqual({ id: 'wq1', from: 'Maria', text: 'respondo al viejo' });
    expect(by('q2').reply_to).toEqual({ wid: 'gone' });
    expect(by('q3').reply_to).toEqual({ id: 'wf699', from: 'Maria', text: 'relleno 699' });
    expect([by('q1').pic, by('q2').pic]).toEqual(['v9', undefined]);
    expect(asked).toEqual(['whatsapp/grp@g.us']);
    expect((await call('GET', 'avatar?conversation=whatsapp/grp@g.us&person=Maria&v=v9')).status).toBe(200);
    expect((await call('GET', 'avatar?conversation=whatsapp/grp@g.us&person=Roger&v=v9')).status).toBe(404);
  });

  it('GET /app/conversations: `in`, the times of its transcript\'s lines from others — people and beings; not the operator\'s, this node\'s own frame, a stream, a withheld reply, a reaction, an edit, a reply that is only an action, a voice note\'s transcription; no key with none; the host\'s transcript path never shown', async () => {
    const h = host();
    h.files.set(FAM, `${SAID.join('\n\n')}\n\n`);
    const { call, pair } = await limb(h);
    await pair();
    const rows = await (await call('GET', 'conversations')).json();
    expect(rows[0]).toMatchObject({ conversation: 'whatsapp/grp@g.us', in: [at(9, 0), at(9, 1), at(9, 8)] });
    expect(rows[0].last).toEqual({ who: 'Roger', text: '0:35', kind: 'audio' });   // a voice note by its length, not its transcription's line
    expect(rows[1]).not.toHaveProperty('last');
    expect(rows[0]).not.toHaveProperty('transcript');
    expect(rows[1]).not.toHaveProperty('in');   // no transcript yet
    expect(rows[1]).not.toHaveProperty('transcript');
    expect(await (await call('GET', 'conversations?being=e')).json()).toEqual(await h.conversations('egpt'));
  });

  it('`in` is the newest ten, and a door open on the conversation has it on its card, from the same transcript', async () => {
    const h = host();
    h.files.set(FAM, `${Array.from({ length: 12 }, (_, i) => `Maria@[Familia].wa (10:${String(i).padStart(2, '0')}) #m${i}: n${i}`).join('\n\n')}\n\n`);
    const { call, pair } = await limb(h);
    await pair();
    const door = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const want = Array.from({ length: 10 }, (_, i) => at(10, i + 2));
    expect((await inOf(call)).in).toEqual(want);
    expect((await (await call('GET', 'chats')).json()).find((c) => c.id === door.id).in).toEqual(want);
  });

  it('`in` reads what changed and no more: the transcript\'s tail at first sight, nothing while it is as it was, only the new bytes when it grows, a half-written line when it is whole; a shorter file anew', async () => {
    const h = host();
    const old = Array.from({ length: 3000 }, (_, i) => `Maria@[Familia].wa (08:00) #o${i}: ${'x'.repeat(30)}`).join('\n\n') + '\n\n';
    h.files.set(FAM, old);
    const { call, pair } = await limb(h);
    await pair();
    const size = Buffer.byteLength(old);
    expect((await inOf(call)).in).toEqual(Array(10).fill(at(8, 0)));
    expect(h.reads).toHaveLength(1);
    expect(h.reads[0].from).toBeGreaterThan(0);
    expect(size - h.reads[0].from).toBeLessThanOrEqual(64 * 1024);
    await inOf(call); await inOf(call);
    expect(h.reads).toHaveLength(1);   // as it was: not read
    h.say(FAM, 'Maria@[Familia].wa (10:00) #n1: nuevo');
    expect((await inOf(call)).in).toEqual([...Array(9).fill(at(8, 0)), at(10, 0)]);
    expect(h.reads.at(-1).from).toBe(size);   // only what was added
    const whole = h.files.get(FAM);
    h.set(FAM, `${whole}Maria@[Familia].wa (10:05) #n2: a medias`);
    expect((await inOf(call)).in.at(-1)).toBe(at(10, 0));   // not whole yet
    h.set(FAM, `${whole}Maria@[Familia].wa (10:05) #n2: a medias\n\n`);
    expect((await inOf(call)).in.slice(-2)).toEqual([at(10, 0), at(10, 5)]);
    expect(h.reads.at(-1).from).toBe(Buffer.byteLength(whole));
    h.set(FAM, 'Maria@[Familia].wa (11:00) #z: de nuevo\n\n');   // rolled
    expect((await inOf(call)).in).toEqual([at(11, 0)]);
  });

  it('`in` of a transcript the host cannot stat or read: none, and the list still comes', async () => {
    const h = host();
    h.transcripts.bytes = async () => { throw new Error('disk gone'); };
    h.files.set(FAM, 'Maria@[Familia].wa (09:00) #m1: hola\n\n');
    const { call, pair, lines } = await limb(h);
    await pair();
    expect(await inOf(call)).not.toHaveProperty('in');
    expect(lines.some((l) => /disk gone/.test(l))).toBe(true);
  });

  it('POST /app/chats {conversation}: the door already open on it (the most recently used), else a new one with the first being the host lists; unknown 404; an operator device\'s alone', async () => {
    const h = host();
    const { call, pair, pairGuest } = await limb(h);
    await pair();
    const first = await (await call('POST', 'chats', { conversation: 'whatsapp/grp@g.us' })).json();
    expect(first).toMatchObject({ being: 'wren', title: 'Familia', conversation: 'whatsapp/grp@g.us' });
    expect(await (await call('POST', 'chats', { conversation: 'whatsapp/grp@g.us' })).json()).toEqual(first);
    const e = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    await call('POST', `chats/${encodeURIComponent(e.id)}/messages`, { text: 'hola' });
    expect((await (await call('POST', 'chats', { conversation: 'whatsapp/grp@g.us' })).json()).id).toBe(e.id);
    expect((await call('POST', 'chats', { conversation: 'whatsapp/otra@g.us' })).status).toBe(404);
    await pairGuest();
    expect((await call('POST', 'chats', { conversation: 'whatsapp/grp@g.us' })).status).toBe(403);
  });

  it('POST /app/chats {being, conversation}: app:<being key>.<12 hex>, named by its conversation, the same when asked again; GET /app/chats says its conversation, and why one takes no line', async () => {
    const h = host();
    const { call, pair, chats } = await limb(h);
    await pair();
    const door = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    expect(door).toEqual({ id: expect.stringMatching(DOOR), title: 'Familia', being: 'e', emoji: '🐶', conversation: 'whatsapp/grp@g.us' });
    expect(await (await call('POST', 'chats', { being: 'egpt', conversation: 'whatsapp/grp@g.us' })).json()).toEqual(door);
    expect(h.asked).toEqual([{ chatId: door.id, being: 'egpt', conversation: 'whatsapp/grp@g.us' }, { chatId: door.id, being: 'egpt', conversation: 'whatsapp/grp@g.us' }]);
    const other = await (await call('POST', 'chats', { being: 'e', conversation: 'telegram/tg:7' })).json();
    expect(other).toMatchObject({ id: expect.stringMatching(DOOR), read_only: 'a Telegram bot chat' });
    expect(other.id).not.toBe(door.id);
    expect(chats).toEqual([]);   // a door is no conversation of its own
    const nope = await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/other@g.us' });
    expect(nope.status).toBe(404);
    expect(await nope.json()).toEqual({ error: expect.any(String) });
    await call('POST', 'chats', { being: 'e' });
    expect(await (await call('GET', 'chats')).json()).toEqual([
      { id: door.id, title: 'Familia', being: 'e', emoji: '🐶', surface: 'whatsapp', last_ts: 0, conversation: 'whatsapp/grp@g.us' },
      { id: other.id, title: 'Trabajo', being: 'e', emoji: '🐶', surface: 'telegram', last_ts: 0, conversation: 'telegram/tg:7', read_only: 'a Telegram bot chat' },
      { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶', last_ts: 0, conversation: null },
    ]);
  });

  it('a door shows its chat as the transcript records it: the newest lines when made, each record after; not this node\'s own posts coming back, a stream block or a withheld reply; reactions and edits on the message they name; another file\'s records not', async () => {
    const h = host();
    h.files.set(FAM, [
      'Maria@[Familia].wa (09:00) #m1: buenos días',
      'E@[Familia].wa (09:01): hola Maria\n/react #m1 ☀️',
      'Rodz@[Familia].wa (09:01) #m2: 🐶 E: hola Maria 🏰<kg>',
      'E@[Familia].wa (09:02): (streaming) pensa',
      'E@[Familia].wa (09:02): (not surfaced) nada',
      '[ An@[Familia].wa (09:03): reacted 👍 to #m1 "buenos días" ]',
      '[ E@[Familia].wa (09:03): reacted ☀️ to #m1 ]',
      '[ Maria@[Familia].wa (09:04): edited #m1\n    - buenos días\n    + buenos días a todos ]',
      '[ 2026-12-04 ]',
      'An@[Familia].wa (09:05) #a1: qué tal',
    ].join('\n\n') + '\n\n');
    const { call, pair, got } = await limb(h);
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const seeded = await said(call, id);
    expect(seeded.map(brief)).toEqual([['Maria', 'buenos días a todos', 'Maria', '👍An ☀️e', 'edited'], ['e', 'hola Maria'], ['operator', 'qué tal']]);
    expect(seeded[1]).toMatchObject({ emoji: '🐶', done: true });
    expect(seeded.every((m) => Number.isInteger(m.ts) && m.ts > 0)).toBe(true);

    h.say(FAM, 'Pedro@[Familia].wa (09:06) #p1: llegué');
    h.say(TRABAJO, 'Ana@[Trabajo].telegram (09:06) #t1: otro chat');
    h.say(FAM, '[ Maria@[Familia].wa (09:07): reacted ❤️ to #p1 "llegué" ]');
    expect((await said(call, id)).map(brief).slice(3)).toEqual([['Pedro', 'llegué', 'Pedro', '❤️Maria']]);
    expect(got).toEqual([]);
  });

  it('a being\'s /reply to a line is a message in a door, seeded or recorded, alone or after its prose; a stream of it settles into one message', async () => {
    const h = host();
    h.files.set(FAM, [
      'Maria@[Familia].wa (09:00) #m1: buenos días',
      'E@[Familia].wa (09:01): /reply #m1 hola Maria\n\nque tengas buen día',
    ].join('\n\n') + '\n\n');
    const { call, pair } = await limb(h);
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    expect((await said(call, id)).map(brief)).toEqual([['Maria', 'buenos días', 'Maria'], ['e', 'hola Maria\n\nque tengas buen día']]);

    h.say(FAM, 'E@[Familia].wa (09:02): (streaming) /reply #m1 otra');
    h.say(FAM, 'E@[Familia].wa (09:02): /reply #m1 otra respuesta');
    h.say(FAM, 'E@[Familia].wa (09:03): primero\n/reply #m1 después');
    expect((await said(call, id)).map(brief).slice(2)).toEqual([['e', 'otra respuesta'], ['e', 'primero'], ['e', 'después']]);
  });

  it('a being\'s /question is a message in a door, seeded or recorded, with its numbered lines, as a /reply is', async () => {
    const h = host();
    h.files.set(FAM, 'Maria@[Familia].wa (09:00) #m1: buenos días\n\nE@[Familia].wa (09:01): /question #m1 ¿cuál?\n1. uno\n2. dos\n\n');
    const { call, pair } = await limb(h);
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    h.say(FAM, 'E@[Familia].wa (09:02): hola\n/question #m1 ¿otra?');
    expect((await said(call, id)).map(brief)).toEqual([['Maria', 'buenos días', 'Maria'], ['e', '¿cuál?\n1. uno\n2. dos'], ['e', 'hola'], ['e', '¿otra?']]);
  });

  it('a being\'s /question in a door: its event carries ask {chatId, id, choices} of the open question with that text (the newest of equal ones); a plain message, another chat\'s question and a /msg ask carry none', async () => {
    const h = host();
    const Q = '¿cuál?\n1. uno\n2. dos';
    const open = [
      { chatId: 'grp@g.us', id: 'p4', what: '/question', title: 'Familia', text: Q, choices: ['uno', 'dos'], expiresAt: null },
      { chatId: 'grp@g.us', id: 'p5', what: '/question', title: 'Familia', text: Q, choices: ['uno', 'dos'], expiresAt: null },
      { chatId: 'grp@g.us', id: 'p7', what: '/msg', title: 'Familia', text: 'otra cosa', expiresAt: null },
      { chatId: 'other@g.us', id: 'p9', what: '/question', title: 'Otro', text: 'ajena', expiresAt: null },
    ];
    const { call, pair, base } = await limb({ ...h, pending: async () => open });
    const token = await pair();
    await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' });
    const stream = sse(`${base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    h.say(FAM, `E@[Familia].wa (09:01): /question #m1 ${Q}`);
    h.say(FAM, 'E@[Familia].wa (09:02): hola');
    h.say(FAM, 'E@[Familia].wa (09:03): otra cosa');
    h.say(FAM, 'E@[Familia].wa (09:04): ajena');
    await stream.until((ev) => ev.length === 4);
    expect(stream.events.map((e) => e.ask)).toEqual([{ chatId: 'grp@g.us', id: 'p5', choices: ['uno', 'dos'] }, undefined, undefined, undefined]);
    await stream.close();
  });

  it('a /question recorded before its ask is filed: its event waits for the filing signal and then carries ask; one never filed goes without it after askWaitMs, with one log line; the door message shows no `question` field', async () => {
    const h = host();
    const open = [];
    let filed = () => {};
    const { call, pair, base, lines } = await limb({ ...h, pending: async () => open, onAskFiled: (fn) => { filed = fn; }, askWaitMs: 300 });
    const token = await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const stream = sse(`${base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    h.say(FAM, 'E@[Familia].wa (09:01): /question #m1 ¿sí?');
    await said(call, id);
    expect(stream.events).toHaveLength(0);
    open.push({ chatId: 'grp@g.us', id: 'p1', what: '/question', title: 'Familia', text: '¿sí?', expiresAt: null });
    filed({});
    await stream.until((ev) => ev.length === 1);
    expect(stream.events[0].ask).toEqual({ chatId: 'grp@g.us', id: 'p1' });
    expect(stream.events[0].message).not.toHaveProperty('question');
    h.say(FAM, 'E@[Familia].wa (09:02): /question #m1 ¿nunca?');
    await stream.until((ev) => ev.length === 2);
    expect(stream.events[1].message.text).toBe('¿nunca?');
    expect(stream.events[1]).not.toHaveProperty('ask');
    expect(lines.filter((l) => /ask was not filed/.test(l))).toHaveLength(1);
    await stream.close();
  });

  it('a being\'s stream in a door: one message, written as it streams (its action lines held back), settled by the being\'s line, which /app/events says once; a withheld reply settles it as it stood, no notification; a seeded line none', async () => {
    const h = host();
    h.files.set(FAM, 'E@[Familia].wa (08:00): de antes\n\n');
    const { call, pair, base, b } = await limb(h);
    const token = await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const stream = sse(`${base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    h.record({ path: FAM, being: 'E', streaming: 'pensando' });
    expect((await said(call, id)).at(-1)).toMatchObject({ from: 'e', text: 'pensando', done: false });
    const first = (await said(call, id)).at(-1);
    h.record({ path: FAM, being: 'E', streaming: 'pensando más\n/react #m1 👍' });
    h.say(FAM, 'E@[Familia].wa (09:08): listo\n/react #m1 👍');
    expect((await said(call, id)).at(-1)).toMatchObject({ id: first.id, from: 'e', text: 'listo', done: true });
    await stream.until((ev) => ev.length === 1);
    expect(stream.events[0].message).toMatchObject({ id: first.id, text: 'listo' });

    h.record({ path: FAM, being: 'Wren', streaming: 'algo' });
    h.say(FAM, 'Wren@[Familia].wa (09:09): (not surfaced) algo');
    expect((await said(call, id)).at(-1)).toMatchObject({ from: 'wren', text: 'algo', done: true });
    await barrier(stream, b);
    expect(stream.events).toHaveLength(1);
    expect((await said(call, id)).map((m) => m.text)).toEqual(['de antes', 'listo', 'algo']);
    await stream.close();
  });

  it('a line typed in a door is posted in its chat (doorSend), never handed to the spine; the chat\'s record of it is that message, once; a retry gets the first answer; a failed post is a 502 and nothing on the panel', async () => {
    const h = host();
    const { call, pair, got } = await limb(h);
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const { message } = await (await call('POST', `chats/${encodeURIComponent(id)}/messages`, { text: 'hola familia', id: 'client-line-00001' })).json();
    expect(message).toMatchObject({ from: 'operator', text: 'hola familia', done: true });
    expect(await (await call('POST', `chats/${encodeURIComponent(id)}/messages`, { text: 'hola familia', id: 'client-line-00001' })).json()).toEqual({ message });
    expect(h.sent).toEqual([{ chatId: id, text: 'hola familia', file: null }]);
    h.say(FAM, 'An@[Familia].wa (09:10) #s1: hola familia');
    h.say(FAM, 'Maria@[Familia].wa (09:10) #m9: hola!');
    expect((await said(call, id)).map((m) => [m.id === message.id, ...brief(m)])).toEqual([[true, 'operator', 'hola familia'], [false, 'Maria', 'hola!', 'Maria']]);
    expect(got).toEqual([]);

    const L = await limb({ ...h, doorSend: async () => { throw new Error('beeper down'); } });
    await L.pair();
    const door = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const before = await said(L.call, door.id);
    const r = await L.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'no llega' });
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: 'not posted: beeper down' });
    expect(await said(L.call, door.id)).toEqual(before);
  });

  it('a door that cannot post says why: 403 {read_only: true} for a line and a file, nothing posted; it still shows its chat', async () => {
    const h = host();
    h.files.set(TRABAJO, 'Ana@[Trabajo].telegram (09:00) #t1: buen día\n\n');
    const { call, pair, base } = await limb(h);
    const token = await pair();
    const door = await (await call('POST', 'chats', { being: 'e', conversation: 'telegram/tg:7' })).json();
    const r = await call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola' });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'a Telegram bot chat', read_only: true });
    const up = await fetch(`${base}chats/${encodeURIComponent(door.id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Filename': 'a.txt', 'X-Caption': '' }, body: 'x' });
    expect(up.status).toBe(403);
    expect(h.sent).toEqual([]);
    expect((await said(call, door.id)).map(brief)).toEqual([['Ana', 'buen día', 'Ana']]);
  });

  it('a door whose alias is gone is no chat: not listed, refused; opened again, its chat is back', async () => {
    const h = host();
    const { call, pair } = await limb(h);
    await pair();
    const { id } = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    h.say(FAM, 'Maria@[Familia].wa (09:00) #m1: antes');
    expect(await said(call, id)).toHaveLength(1);
    h.doors.clear();
    expect(await (await call('GET', 'chats')).json()).toEqual([]);
    for (const [m, p, body] of [['POST', 'messages', { text: 'x' }], ['GET', 'messages'], ['GET', 'events']]) expect((await call(m, `chats/${encodeURIComponent(id)}/${p}`, body)).status).toBe(404);
    await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' });
    expect((await said(call, id)).map(brief)).toEqual([['Maria', 'antes', 'Maria']]);
    expect(h.sent).toEqual([]);
  });

  it('a door is seeded anew from its transcript at a restart, named by its conversation now', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-door-restart-'));
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    const h = host();
    try {
      const token = devices.pair({ code: devices.issue('p').code }).token;
      const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const start = async () => { const port = await freeSafeHttpPort(); return { b: await startAppBridge({ port, stateDir: dir, devices, beingOf, ...h }), url: `http://127.0.0.1:${port}/app/` }; };
      const one = await start();
      const { id } = await (await fetch(`${one.url}chats`, { method: 'POST', headers: auth, body: JSON.stringify({ being: 'e', conversation: 'whatsapp/grp@g.us' }) })).json();
      h.say(FAM, 'Maria@[Familia].wa (09:00) #m1: antes');
      await one.b.stop();
      h.files.set(FAM, `${h.files.get(FAM)}Maria@[Familia].wa (09:01) #m2: mientras tanto\n\n`);   // a record the first start never saw
      h.doors.set(id, { ...h.doors.get(id), title: 'Familia Pérez' });   // the group renamed meanwhile
      const two = await start();
      const listed = await (await fetch(`${two.url}chats`, { headers: auth })).json();
      expect(listed).toEqual([{ id, title: 'Familia Pérez', being: 'e', emoji: '🐶', surface: 'whatsapp', last_ts: expect.any(Number), conversation: 'whatsapp/grp@g.us', in: [at(9, 0), at(9, 1)], last: { who: 'Maria', text: expect.any(String) } }]);
      const msgs = (await (await fetch(`${two.url}chats/${encodeURIComponent(id)}/messages`, { headers: auth })).json()).messages;
      expect(msgs.map((m) => m.text)).toEqual(['antes', 'mientras tanto']);
      await two.b.stop();
    } finally { await devices.flush(); await rm(dir, { recursive: true, force: true }); }
  });

  it('a file in a door is posted through doorSend under its own name with its caption, dropped after; not saved, not handed to the spine; the chat\'s record of it gives the message its file', async () => {
    const h = host();
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-files-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const shared = join(root, 'whatsapp', 'familia');
    await mkdir(join(shared, 'media'), { recursive: true });
    const saves = [], posted = [];
    const doorSend = async (p) => { posted.push({ ...p, name: p.file && p.file.split(/[\\/]/).pop(), bytes: p.file && await readFile(p.file, 'utf8') }); return h.doorSend(p); };
    const L = await limb({ ...h, doorSend, folderOf: async (chatId) => (h.doors.has(chatId) ? shared : null), onMedia: async (meta) => { saves.push(meta); }, mediaDir: join(root, 'uploads') });
    const token = await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const r = await fetch(`${L.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain', 'X-Filename': 'lista.txt', 'X-Caption': 'la%20lista' }, body: 'pan' });
    expect(r.status).toBe(200);
    const { message } = await r.json();
    expect(message).toMatchObject({ from: 'operator', text: 'la lista', file: { name: 'lista.txt', size: 3, mime: 'text/plain', ready: false } });
    expect(posted).toEqual([{ chatId: id, text: 'la lista', file: expect.any(String), name: 'lista.txt', bytes: 'pan' }]);
    expect(await readdir(join(root, 'uploads'))).toEqual([]);
    expect(saves).toEqual([]);
    expect(L.got).toEqual([]);
    await writeFile(join(shared, 'media', 'lista.txt'), 'pan');
    h.say(FAM, 'An@[Familia].wa (09:11) #s1: la lista\n(document lista.txt) [saved: media/lista.txt]');
    const m = (await said(L.call, id)).find((x) => x.id === message.id);   // a door's reads wait for its records
    expect(m.file.ready).toBe(true);
    expect(m).toMatchObject({ text: 'la lista', file: { name: 'lista.txt', size: 3 } });
    expect(await (await L.call('GET', `files/${m.file.id}`)).text()).toBe('pan');
  });


  it('a file in a door with X-Document: doorSend is told to post it as a document; without the header it is not', async () => {
    const h = host();
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-doc-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const posted = [];
    const L = await limb({ ...h, doorSend: async (p) => { posted.push(p); return h.doorSend(p); }, mediaDir: join(root, 'uploads') });
    const token = await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const up = (extra) => fetch(`${L.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg', 'X-Filename': 'foto.jpg', 'X-Caption': '', ...extra }, body: 'jpeg' });
    expect((await up({ 'X-Document': '1' })).status).toBe(200);
    expect((await up({})).status).toBe(200);
    expect(posted.map((p) => p.document)).toEqual([true, undefined]);
  });

  it('a Send of several files through a door: each upload is announced (doorBatch) and told whether it was posted', async () => {
    const h = host();
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-batch-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const told = [];
    const doorBatch = async (chatId, batch) => ({ done: (posted) => told.push([chatId, batch.index, batch.count, posted]) });
    let sends = 0;
    const doorSend = async (p) => { if (++sends === 2) throw new Error('beeper down'); return h.doorSend(p); };
    const L = await limb({ ...h, doorSend, doorBatch, mediaDir: join(root, 'uploads') });
    const token = await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const up = (index) => fetch(`${L.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg', 'X-Filename': `f${index}.jpg`, 'X-Caption': '', 'X-Batch': 'batch-id-00000000009', 'X-Batch-Count': '2', 'X-Batch-Index': String(index) }, body: 'jpeg' });
    expect((await up(0)).status).toBe(200);
    expect((await up(1)).status).toBe(502);
    expect(told).toEqual([[id, 0, 2, true], [id, 1, 2, false]]);
  });

  describe('GET /app/search?q=&limit=: the words in the messages of the conversations GET /app/conversations lists', () => {
    const find = async (call, q, more = '') => (await call('GET', `search?q=${encodeURIComponent(q)}${more}`));
    const hits = async (call, q, more) => (await (await find(call, q, more)).json()).results.map((r) => [r.who, r.text]);
    async function searchable() {
      const h = host();
      h.files.set(FAM, `${SAID.join('\n\n')}\n\n`);
      h.files.set(TRABAJO, 'Ana@[Trabajo].tg (08:00) #t1: la reunión de PAGINA nueva\n\n');
      const L = await limb(h);
      await L.pair();
      return { h, ...L };
    }

    it('a hit: its conversation (title, surface, the door already open or null), who, when, its id, the text with the marks; no path', async () => {
      const { call } = await searchable();
      const door = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      const r = await (await find(call, 'DIAS', '')).json();
      expect(r).toMatchObject({ more: false, partial: false, total: 2 });
      expect(r.results).toEqual([{ conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp', chat: door.id, who: 'Maria', ts: at(9, 0), wid: 'm1', text: 'buenos días', marks: [[7, 11]] }]);
      const t = (await (await find(call, 'página')).json()).results[0];
      expect(t).toMatchObject({ conversation: 'telegram/tg:7', chat: null, who: 'Ana', text: 'la reunión de PAGINA nueva', marks: [[14, 20]] });
      expect(JSON.stringify(r)).not.toContain('/t/');
    });

    it('each hit is one message of its chat as the page gets it, so a tap opens it there (the page\'s own findHit)', async () => {
      const { call, h } = await searchable();
      h.files.set(FAM, `[ 2026-12-04 ]\n\n${SAID.join('\n\n')}\n\n`);
      const { findHit } = await import('../src/bridges/app-ui/find.js');
      const door = await (await call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      const { messages } = await (await call('GET', `chats/${encodeURIComponent(door.id)}/messages?since=0`)).json();
      for (const q of ['dias', '"que tal"', 'eso fue lo que', 'hola']) {
        const { results } = await (await find(call, q)).json();
        const mine = results.filter((r) => r.conversation === 'whatsapp/grp@g.us');
        expect(mine.length, q).toBeGreaterThan(0);
        for (const g of mine) {   // by its id, an edited one too; a being's line has none: by its text
          const m = findHit(messages, g);
          expect(m && (g.wid ? m.wid : m.text), q).toBe(g.wid ?? g.text);
        }
      }
    });

    it('the operator\'s own line is found and says so; a voice note\'s transcription is on the note', async () => {
      const { call } = await searchable();
      expect((await (await find(call, '"que tal"')).json()).results[0]).toMatchObject({ who: 'An', mine: true, wid: 'a1' });
      expect((await (await find(call, 'eso fue lo que')).json()).results[0]).toMatchObject({ who: 'Roger', wid: 'v1', text: 'Claro, eso fue lo que hizo.' });
    });

    it('what the chat view does not show is not found: stage directions (a reaction, an edit), a stream, a withheld reply, this node\'s own output coming back', async () => {
      const { call } = await searchable();
      expect(await hits(call, 'todos')).toEqual([]);     // the edit\'s new text
      expect(await hits(call, 'pensa')).toEqual([]);     // streaming
      expect(await hits(call, 'nada')).toEqual([]);      // not surfaced
      expect(await hits(call, 'react')).toEqual([]);     // a reaction and /react
      expect(await hits(call, 'hola')).toEqual([['E', 'hola Maria']]);   // not Rodz's "🐶 E: hola<kg>"
    });

    it('a being\'s own chat is searched too, its results opening that chat at the message', async () => {
      const h = host(), own = '/t/own.md';
      h.files.set(own, '[ 2026-12-04 ]\n\nAn@[E].app (09:10) #a7: who marries whom?\n\nE@[E].app (09:11): /reply #a7 A man marries a widow.\n\n');
      const { call, pair } = await limb({ ...h, ownTranscript: async (id) => (id === 'app:egpt' ? own : null) });
      await pair();
      expect(await hits(call, 'marries')).toEqual([]);   // no chat of it yet
      expect((await (await call('POST', 'chats', { being: 'e' })).json()).id).toBe('app:egpt');
      const r = await (await find(call, 'marries')).json();
      expect(r.results.map((x) => [x.conversation, x.chat, x.surface, x.wid, x.text])).toEqual([
        ['app:egpt', 'app:egpt', 'app', undefined, 'A man marries a widow.'], ['app:egpt', 'app:egpt', 'app', undefined, 'who marries whom?']]);
      expect(r.results[1].mine).toBe(true);
      expect(JSON.stringify(r)).not.toContain('/t/');
      expect(await hits(call, 'marries', '&in=app%3Aegpt')).toHaveLength(2);
    });

    it('the archives of a conversation are searched too, after its live transcript', async () => {
      const { call, h } = await searchable();
      h.files.set('/t/old.md', 'Maria@[Familia].wa (07:00) #o1: buenos días de antes\n\n');
      h.archived[FAM] = ['/t/old.md'];
      expect(await hits(call, 'buenos')).toEqual([['Maria', 'buenos días'], ['Maria', 'buenos días de antes']]);
    });

    it('in, who and mine narrow it; facets name the chats and speakers found', async () => {
      const { call } = await searchable();
      const all = await (await find(call, 'pagina')).json();
      expect(all.facets.chats.map((c) => c.conversation)).toContain('telegram/tg:7');
      expect(await hits(call, 'pagina', '&in=telegram%2Ftg%3A7')).toEqual([['Ana', 'la reunión de PAGINA nueva']]);
      expect(await hits(call, 'pagina', '&in=telegram%2Fnone')).toEqual([]);
      expect((await hits(call, 'buenos', '&who=Maria')).map(([who]) => who)).toEqual(['Maria']);
      expect(await hits(call, 'buenos', '&who=Ana')).toEqual([]);
      expect((await (await find(call, '"que tal"', '&mine=1')).json()).results.map((r) => r.mine)).toEqual([true]);
      expect(await hits(call, 'buenos', '&mine=1')).toEqual([]);
    });

    it('limit and more; a bad limit is the default', async () => {
      const { call } = await searchable();
      const r = await (await find(call, 'buenos', '&limit=1')).json();
      expect(r.results).toHaveLength(1);
      expect(r.more).toBe(false);
      const two = await (await find(call, 'a', '')).status;
      expect(two).toBe(400);
      expect((await (await find(call, 'mar', '&limit=zzz')).json()).results.length).toBeGreaterThan(0);
    });

    it('under 3 characters, or no q: 400; not a GET: 405; a guest: 403, as /app/conversations', async () => {
      const { call, pairGuest, setToken } = await searchable();
      expect((await find(call, 'ab')).status).toBe(400);
      expect((await call('GET', 'search')).status).toBe(400);
      expect((await call('POST', 'search', {})).status).toBe(405);
      await pairGuest();
      expect((await find(call, 'buenos')).status).toBe(403);
      setToken(null);
    });

    it('the text searched is not logged', async () => {
      const { call, lines } = await searchable();
      await find(call, 'zzquerysecret');
      await find(call, 'buenos');
      expect(lines.join('\n')).not.toMatch(/zzquerysecret|buenos/);
    });

    it('a new search from the device ends its previous one, which answers cancelled', async () => {
      const { call, h } = await searchable();
      const read = h.transcripts.bytes;
      let open, entered = 0;
      const gate = new Promise((r) => { open = r; });
      h.transcripts.bytes = async (...a) => { entered++; emit(); await gate; return read(...a); };
      const first = find(call, 'buenos');
      await waitUntil(() => expect(entered).toBe(1));
      const second = find(call, 'hola');
      await waitUntil(() => expect(entered).toBe(2));
      open();
      expect(await (await first).json()).toEqual({ cancelled: true });
      expect((await (await second).json()).results).toHaveLength(1);
    });
  });

  describe('reactions and replies in a door: made on its real chat as the operator\'s own', () => {
    const open = async (h, extra = {}) => {
      h.files.set(FAM, 'Maria@[Familia].wa (09:00) #m1: buenos días\n\n');
      const reacts = [];
      const L = await limb({ ...h, doorReact: async (r) => { reacts.push(r); }, ...extra });
      await L.pair();
      const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      return { ...L, id, reacts, react: (msg, body) => L.call('POST', `chats/${encodeURIComponent(id)}/messages/${msg}/reactions`, body) };
    };

    it('a reaction goes to doorReact with the chat\'s id of the message, shows under the operator\'s name once its echo comes, and comes off the same way', async () => {
      const h = host();
      const L = await open(h);
      const r = await L.react('wm1', { emoji: '👍' });
      expect(r.status).toBe(200);
      expect((await r.json()).message.reactions).toEqual([{ emoji: '👍', by: 'An' }]);
      expect(L.reacts).toEqual([{ chatId: L.id, msgId: 'm1', emoji: '👍', on: true }]);
      h.say(FAM, '[ An@[Familia].wa (09:01): reacted 👍 to #m1 "buenos días" ]');   // the chat's echo of it
      expect((await said(L.call, L.id))[0].reactions).toEqual([{ emoji: '👍', by: 'An' }]);
      expect((await (await L.react('wm1', { emoji: '👍', on: false })).json()).message.reactions).toEqual([]);
      expect(L.reacts.at(-1)).toEqual({ chatId: L.id, msgId: 'm1', emoji: '👍', on: false });
      expect(L.got).toEqual([]);   // not handed to the spine: the real chat's echo is how it hears it
    });

    it('a reaction doorReact refuses is a 502 and not on the panel; an unknown message a 404', async () => {
      const h = host();
      const L = await open(h, { doorReact: async () => { throw new Error('beeper down'); } });
      const r = await L.react('wm1', { emoji: '👍' });
      expect([r.status, await r.json()]).toEqual([502, { error: 'not reacted: beeper down' }]);
      expect((await said(L.call, L.id))[0].reactions).toBeUndefined();
      expect((await L.react('nope', { emoji: '👍' })).status).toBe(404);
    });

    it('a reply is posted as a real reply: doorSend gets replyTo, the panel message quotes its target; the quote goes along for a chat that knows no such id', async () => {
      const h = host();
      const L = await open(h);
      const r = await L.call('POST', `chats/${encodeURIComponent(L.id)}/messages`, { text: 'gracias', reply_to: 'wm1' });
      expect(r.status).toBe(200);
      const { message } = await r.json();
      expect(message).toMatchObject({ from: 'operator', text: 'gracias', reply_to: { id: 'wm1', from: 'Maria', text: 'buenos días' } });
      expect(h.sent).toEqual([{ chatId: L.id, text: 'gracias', file: null, replyTo: 'm1', unquoted: 'gracias\n\n> buenos días' }]);
      expect((await L.call('POST', `chats/${encodeURIComponent(L.id)}/messages`, { text: 'x', reply_to: 'zzz' })).status).toBe(404);
      const own = (await said(L.call, L.id)).find((m) => m.id === message.id);
      const again = await L.call('POST', `chats/${encodeURIComponent(L.id)}/messages`, { text: 'y', reply_to: own.id });
      expect(h.sent.at(-1)).toMatchObject({ replyTo: 's1' });   // a line the door posted is named by the id its post gave
      expect(again.status).toBe(200);
    });

    it('a door that cannot post stays read-only for reactions and replies: 403, nothing made', async () => {
      const h = host();
      h.files.set(TRABAJO, 'Ana@[Trabajo].telegram (09:00) #t1: buen día\n\n');
      const reacts = [];
      const L = await limb({ ...h, doorReact: async (r) => { reacts.push(r); } });
      await L.pair();
      const door = await (await L.call('POST', 'chats', { being: 'e', conversation: 'telegram/tg:7' })).json();
      const path = `chats/${encodeURIComponent(door.id)}/messages`;
      const r = await L.call('POST', `${path}/wt1/reactions`, { emoji: '👍' });
      expect([r.status, await r.json()]).toEqual([403, { error: 'a Telegram bot chat', read_only: true }]);
      expect((await L.call('POST', path, { text: 'x', reply_to: 'wt1' })).status).toBe(403);
      expect([reacts, h.sent]).toEqual([[], []]);
    });
  });

  describe('voice notes from the web UI', () => {
    it('in a door: posted through doorSend as an Opus/ogg audio file (converted by toOgg), not handed to the spine', async () => {
      const h = host();
      const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-voice-'));
      live.push(() => rm(root, { recursive: true, force: true }));
      const posted = [], converted = [];
      const doorSend = async (p) => { posted.push({ ...p, name: p.file.split(/[\\/]/).pop(), bytes: await readFile(p.file, 'utf8') }); return h.doorSend(p); };
      const toOgg = async (input, output) => { converted.push(input.split(/[\\/]/).pop()); await writeFile(output, 'OggS-from-webm'); };
      const L = await limb({ ...h, doorSend, toOgg, mediaDir: join(root, 'uploads') });
      const token = await L.pair();
      const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      const r = await fetch(`${L.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/webm', 'X-Filename': 'voice-1.webm', 'X-Caption': '', 'X-Voice': '1' }, body: 'webm-bytes' });
      expect(r.status).toBe(200);
      expect((await r.json()).message).toMatchObject({ from: 'operator', file: { name: 'voice-1.ogg', mime: 'audio/ogg' } });
      expect(converted).toEqual(['voice-1.webm']);
      expect(posted).toEqual([{ chatId: id, text: '', file: expect.any(String), name: 'voice-1.ogg', bytes: 'OggS-from-webm' }]);
      expect(L.got).toEqual([]);
      expect(await readdir(join(root, 'uploads'))).toEqual([]);
    });

    it('in a door: one that is already ogg is converted too, into another file, and keeps its name', async () => {
      const h = host();
      const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-ogg-'));
      live.push(() => rm(root, { recursive: true, force: true }));
      const posted = [], converted = [];
      const doorSend = async (p) => { posted.push({ ...p, name: p.file.split(/[\\/]/).pop(), bytes: await readFile(p.file, 'utf8') }); return h.doorSend(p); };
      const toOgg = async (input, output) => { expect(output).not.toBe(input); converted.push(input.split(/[\\/]/).pop()); await writeFile(output, 'OggS-again'); };
      const L = await limb({ ...h, doorSend, toOgg, mediaDir: join(root, 'uploads') });
      const token = await L.pair();
      const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      const r = await fetch(`${L.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/ogg', 'X-Filename': 'voice-1.ogg', 'X-Caption': '', 'X-Voice': '1' }, body: 'ogg-bytes' });
      expect(r.status).toBe(200);
      expect((await r.json()).message).toMatchObject({ from: 'operator', file: { name: 'voice-1.ogg', mime: 'audio/ogg' } });
      expect(converted).toEqual(['voice-1.ogg']);
      expect(posted).toEqual([{ chatId: id, text: '', file: expect.any(String), name: 'voice-1.ogg', bytes: 'OggS-again' }]);
      expect(L.got).toEqual([]);
      expect(await readdir(join(root, 'uploads'))).toEqual([]);
    });

    it('in a being\'s chat: its arrival line now, then its transcription through the node\'s transcriber as the outcome line; the audio saved with the transcript as its caption; the panel message carries the transcript', async () => {
      const root = await mkdtemp(join(tmpdir(), 'egpt-app-voice-'));
      live.push(() => rm(root, { recursive: true, force: true }));
      await mkdir(join(root, 'media'), { recursive: true });
      const saves = [];
      const onMedia = async (meta) => { saves.push(meta); const dest = join(root, 'media', `saved-${meta.fileName}`); await copyFile(meta.localPath, dest); return dest; };
      const heard = [];
      const transcribe = async (path, cfg, log, meta) => { heard.push(await readFile(path, 'utf8')); meta.durationSec = 4; return 'hola mundo'; };
      const L = await limb({ folderOf: async () => root, onMedia, mediaDir: join(root, 'uploads'), transcribe, resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
      const token = await L.pair();
      await L.call('POST', 'chats', { being: 'wren' });
      const r = await fetch(`${L.base}chats/app:wren/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/webm;codecs=opus', 'X-Filename': 'voice-2.webm', 'X-Caption': '', 'X-Voice': '1' }, body: 'opus-bytes' });
      expect(r.status).toBe(200);
      const { message } = await r.json();
      await waitUntil(() => expect(L.got).toHaveLength(2));
      expect(L.got[0].text).toMatch(/^\(voice note.*being transcribed/);
      expect(L.got[0].from).toMatchObject({ chatId: 'app:wren', authorized: true, voiceLine: 'arrival', isTranscriptFromVoice: false, msgKey: message.id });
      expect(L.got[1].text).toMatch(/^\(voice transcription, 4s, audio [0-9a-f]{8}\) hola mundo$/);
      expect(L.got[1].from).toMatchObject({ voiceLine: 'outcome', isTranscriptFromVoice: true });
      expect(heard).toEqual(['opus-bytes']);
      expect(saves).toEqual([expect.objectContaining({ kind: 'audio', isVoiceNote: true, caption: 'hola mundo', fileName: 'voice-2.webm' })]);
      const [m] = await said(L.call, 'app:wren');
      expect(m).toMatchObject({ id: message.id, text: 'hola mundo', transcript: true, file: { name: 'voice-2.webm', ready: true } });
    });
    it('in a being\'s chat: a text that comes late (the transcriber was unreachable) is put on the note, through the port', async () => {
      const root = await mkdtemp(join(tmpdir(), 'egpt-app-voice-late-'));
      live.push(() => rm(root, { recursive: true, force: true }));
      await mkdir(join(root, 'media'), { recursive: true });
      const onMedia = async (meta) => { const dest = join(root, 'media', meta.fileName); await copyFile(meta.localPath, dest); return dest; };
      const transcribe = async (path, cfg, log, meta) => { meta.error = 'transcriber unreachable'; return null; };
      const L = await limb({ folderOf: async () => root, mediaDir: join(root, 'uploads'), transcribe, resolveTranscriptionService: async () => ({ enabled: true }) }, { viaPort: true });
      L.b.onMedia(onMedia);
      const token = await L.pair();
      await L.call('POST', 'chats', { being: 'wren' });
      const r = await fetch(`${L.base}chats/app:wren/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/webm', 'X-Filename': 'voice-3.webm', 'X-Caption': '', 'X-Voice': '1' }, body: 'opus-bytes' });
      const { message } = await r.json();
      await waitUntil(() => expect(L.got).toHaveLength(2));
      expect(L.got[1].text).toContain('(voice note not transcribed: transcriber unreachable)');
      L.b.lateText('app:wren', message.id, 'hola tarde');
      const [m] = await said(L.call, 'app:wren');
      expect(m).toMatchObject({ id: message.id, text: 'hola tarde', transcript: true });
    });
  });

  // REPRODUCE (kg 2026-12-04, the operator: "the emoji thinking train is not being shown"): the spine's marks and acks are
  // placed on Beeper and never recorded, so a door that shows only the record never had them.
  it("the spine's reactions on a door's line (onReacted): one per account, the last replaced, off when taken off; a line not recorded yet gets them when it is; the holder's mark coming back as the operator's is not shown as his", async () => {
    const h = host();
    h.files.set(FAM, 'Maria@[Familia].wa (09:00) #m1: buenos días\n\n');
    const L = await limb(h);
    await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const on = (o) => h.react({ chatId: 'grp@g.us', being: 'egpt', remove: false, ...o });
    const chips = async (wid) => (await said(L.call, id)).find((m) => m.id === `w${wid}`)?.reactions?.map((r) => `${r.emoji}${r.by}`).join(' ') ?? null;
    on({ msgId: 'm1', emoji: '👾', account: 'here' });
    expect(await chips('m1')).toBe('👾e');
    h.say(FAM, '[ An@[Familia].wa (09:00): reacted 👾 to #m1 "buenos días" ]');   // its echo, recorded as his
    on({ msgId: 'm1', emoji: '👾', account: 'secondary' });
    on({ msgId: 'm1', emoji: '👾', account: 'here', remove: true });
    expect(await chips('m1')).toBe('👾e');
    on({ msgId: 'm1', emoji: '🤔', account: 'secondary' });
    expect(await chips('m1')).toBe('🤔e');
    on({ msgId: 'm1', emoji: '🤔', account: 'secondary', remove: true });
    expect(await chips('m1')).toBe('');
    h.say(FAM, '[ An@[Familia].wa (09:01): reacted ❤️ to #m1 "buenos días" ]');   // his own
    expect(await chips('m1')).toBe('❤️An');
    on({ msgId: 'm2', emoji: '✍️', account: 'secondary' });   // its line not recorded yet
    on({ msgId: 'm2', emoji: '👍', account: 'secondary' });
    on({ chatId: 'otro@g.us', msgId: 'm1', emoji: '🔥', account: 'secondary' });   // another chat's
    h.say(FAM, 'An@[Familia].wa (09:02) #m2: y esto');
    expect(await chips('m2')).toBe('👍e');
    expect(await chips('m1')).toBe('❤️An');
  });

  // REPRODUCE (the operator, 2026-12-04: "in Reencuentro I saw the transcript, not the audio"): a voice note is its arrival
  // line and, later, its transcription answering it; the audio is in media/ under its id (media-save.mjs mediaFileName).
  it('a voice note in a door: its saved audio, then its transcription on the same message (transcript: true); the audio served by its id; a door made later shows it the same', async () => {
    const h = host();
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-voice-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const shared = join(root, 'whatsapp', 'familia');
    await mkdir(join(shared, 'media'), { recursive: true });
    await writeFile(join(shared, 'media', '20261203-205947-roger-audio-v1.ogg'), 'OggS voz');
    const opts = { ...h, folderOf: async (chatId) => (h.doors.has(chatId) ? shared : null) };
    const L = await limb(opts);
    await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const roger = async () => (await said(L.call, id)).filter((x) => x.from === 'Roger');
    h.say(FAM, 'Roger@[Familia].wa (12:52) #v1: (voice note, 35s — being transcribed…)');
    expect((await roger())[0]?.file).toBeTruthy();
    const [note] = await roger();
    expect(note).toMatchObject({ id: 'wv1', name: 'Roger', text: '', file: { name: '20261203-205947-roger-audio-v1.ogg', mime: 'audio/ogg', ready: true } });
    expect(note).not.toHaveProperty('transcript');
    h.say(FAM, 'Roger@[Familia].wa (12:57): [re #v1] (voice transcription, 35s) Claro, eso fue lo que hizo.');
    expect((await roger())[0].text).toBe('Claro, eso fue lo que hizo.');
    expect(await roger()).toEqual([expect.objectContaining({ id: 'wv1', transcript: true, file: note.file })]);
    expect(await (await L.call('GET', `files/${note.file.id}`)).text()).toBe('OggS voz');

    const L2 = await limb(opts);
    await L2.pair();
    const again = await (await L2.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const seeded = (await said(L2.call, again.id)).filter((x) => x.from === 'Roger');
    expect(seeded).toEqual([expect.objectContaining({ text: 'Claro, eso fue lo que hizo.', transcript: true, file: expect.objectContaining({ mime: 'audio/ogg', ready: true }) })]);
  });

  // Sync on (config sync, 2026-12-12/13): media names carry the bytes' fingerprint, not the per-node message id, so the door
  // finds the audio through this node's media index, whose line carries the id. Another node's index is not read; a line
  // written before the id was recorded is found by its name ending in the id.
  it('sync on — a voice note in a door: its audio found by the #id in this node\'s media index, or an old line by its name', async () => {
    setRoomNode('kg', null, { sync: true });
    live.push(() => setRoomNode(null));
    const h = host();
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-voice-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const shared = join(root, 'whatsapp', 'familia');
    const name = '20261212-125200-roger-audio-0a1b2c3d.ogg', old = '20261203-205947-roger-audio-v1.ogg';
    await mkdir(join(shared, 'media'), { recursive: true });
    await writeFile(join(shared, 'media', name), 'OggS nueva');
    await writeFile(join(shared, 'media', old), 'OggS voz');
    await writeFile(join(shared, 'media', 'index.kg.md'), `- 2026-12-03 20:59 · Roger · audio · [${old}](${old})\n- 2026-12-12 12:52 · Roger · audio · #v7 · [${name}](${name})\n`);
    await writeFile(join(shared, 'media', 'index.nu.md'), `- 2026-12-12 12:52 · Roger · audio · #v8 · [${name}](${name})\n`);
    const L = await limb({ ...h, folderOf: async (chatId) => (h.doors.has(chatId) ? shared : null) });
    await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const roger = async () => (await said(L.call, id)).filter((x) => x.from === 'Roger');
    h.say(FAM, 'Roger@[Familia].wa (12:52) #v7: (voice note, 4s — being transcribed…)');
    expect((await roger())[0]?.file).toBeTruthy();
    expect((await roger())[0].file).toMatchObject({ name, mime: 'audio/ogg', ready: true });
    h.say(FAM, 'Roger@[Familia].wa (12:53) #v8: (voice note, 4s — being transcribed…)');   // NU's id: not in this node's index
    expect(await roger()).toHaveLength(2);
    expect((await roger())[1].file).toBeUndefined();
    h.say(FAM, 'Roger@[Familia].wa (12:54) #v1: (voice note, 35s — being transcribed…)');   // an old-shape index line
    expect((await roger())[2]?.file).toBeTruthy();
    expect((await roger())[2].file).toMatchObject({ name: old, ready: true });
  });

  // REPRODUCE (the operator, 2026-12-20): a Beeper door has two ids per message: the transcript carries the display id
  // (msg-id.mjs), the media index the platform's. The app's own voice note must stay one message, with its player.
  describe('a door whose chat has display ids apart from the platform\'s', () => {
    const PLATFORM = '146811';
    async function beeperDoor({ order = 'index-first', sync = true } = {}) {
      setRoomNode('kg', null, sync ? { sync: true } : undefined); live.push(() => setRoomNode(null));
      const msgIds = createMsgIdMap();
      const shown = msgIds.assign('grp@g.us', PLATFORM, Date.UTC(2026, 11, 20, 11, 37, 28));
      const h = host();
      const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-voice-'));
      live.push(() => rm(root, { recursive: true, force: true }));
      const shared = join(root, 'whatsapp', 'familia');
      const name = sync ? '20261220-113728-an-audio-0a1b2c3d.ogg' : `20261220-113728-an-audio-${PLATFORM}.ogg`;
      await mkdir(join(shared, 'media'), { recursive: true });
      await writeFile(join(shared, 'media', name), 'OggS voz');
      const index = () => writeFile(join(shared, 'media', 'index.kg.md'), `- 2026-12-20 11:37 · An · audio · #${PLATFORM} · [${name}](${name})\n`);
      if (sync && order === 'index-first') await index();
      const doorSend = async (p) => { h.sent.push(p); return { id: shown }; };
      const opts = { ...h, msgIds, doorSend, toOgg: async (i, o) => { await writeFile(o, 'OggS'); }, mediaDir: join(root, 'uploads'), folderOf: async (chatId) => (h.doors.has(chatId) ? shared : null) };
      const L = await limb(opts);
      const token = await L.pair();
      const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      const up = await fetch(`${L.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/webm', 'X-Filename': 'voice-1.webm', 'X-Caption': '', 'X-Voice': '1' }, body: 'webm' });
      const { message } = await up.json();
      const mine = async (call = L.call, chat = id) => (await said(call, chat)).filter((x) => x.from === 'operator');
      return { h, L, id, shown, message, mine, index, opts };
    }

    it('the voice note posted from the app is one message from start to end: its player once the audio is in the index, the transcript on it', async () => {
      const { h, shown, message, mine } = await beeperDoor();
      expect(message).toMatchObject({ file: { ready: false } });
      h.say(FAM, `An@[Familia].wa (11:37) #${shown}: (voice note, 3s — being transcribed…)`);
      expect(await mine()).toEqual([expect.objectContaining({ id: message.id, file: expect.objectContaining({ id: message.file.id, ready: true, mime: 'audio/ogg' }) })]);
      h.say(FAM, `An@[Familia].wa (11:37): [re #${shown}] (voice transcription, 3s) hola mundo`);
      expect(await mine()).toEqual([expect.objectContaining({ id: message.id, text: 'hola mundo', transcript: true, file: expect.objectContaining({ ready: true }) })]);
    });

    it('the arrival recorded before the audio is in the index: the outcome line completes the same message', async () => {
      const { h, shown, message, mine, index } = await beeperDoor({ order: 'late' });
      h.say(FAM, `An@[Familia].wa (11:37) #${shown}: (voice note, 3s — being transcribed…)`);
      expect(await mine()).toEqual([expect.objectContaining({ id: message.id, file: expect.objectContaining({ ready: false }) })]);
      await index();
      h.say(FAM, `An@[Familia].wa (11:37): [re #${shown}] (voice transcription, 3s) hola mundo`);
      expect(await mine()).toEqual([expect.objectContaining({ id: message.id, text: 'hola mundo', transcript: true, file: expect.objectContaining({ id: message.file.id, ready: true }) })]);
    });

    it('seeded from a transcript with display ids and platform ids in the index (sync on) or in the file name (sync off): the player is there', async () => {
      for (const sync of [true, false]) {
        const { h, shown, opts } = await beeperDoor({ sync });
        h.files.set(FAM, `An@[Familia].wa (11:37) #${shown}: (voice note, 3s — being transcribed…)\n\nAn@[Familia].wa (11:37): [re #${shown}] (voice transcription, 3s) hola mundo\n\n`);
        const L2 = await limb(opts);
        await L2.pair();
        const again = await (await L2.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
        expect((await said(L2.call, again.id)).filter((x) => x.from === 'operator')).toEqual([expect.objectContaining({ text: 'hola mundo', transcript: true, file: expect.objectContaining({ ready: true, mime: 'audio/ogg' }) })]);
      }
    });
  });

  it('sync off — the door does not read the media index: the audio is found by its name in media/', async () => {
    setRoomNode('kg');
    live.push(() => setRoomNode(null));
    const h = host();
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-door-voice-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const shared = join(root, 'whatsapp', 'familia');
    await mkdir(join(shared, 'media'), { recursive: true });
    await writeFile(join(shared, 'media', '20261212-125200-roger-audio-v7.ogg'), 'OggS');
    await writeFile(join(shared, 'media', 'index.md'), '- 2026-12-12 12:52 · Roger · audio · #v9 · [20261212-125200-roger-audio-v7.ogg](20261212-125200-roger-audio-v7.ogg)\n');
    const L = await limb({ ...h, folderOf: async (chatId) => (h.doors.has(chatId) ? shared : null) });
    await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
    const roger = async () => (await said(L.call, id)).filter((x) => x.from === 'Roger');
    h.say(FAM, 'Roger@[Familia].wa (12:52) #v7: (voice note, 4s — being transcribed…)');
    h.say(FAM, 'Roger@[Familia].wa (12:53) #v9: (voice note, 4s — being transcribed…)');
    expect(await roger()).toHaveLength(2);
    expect((await roger())[0]?.file).toBeTruthy();
    expect((await roger())[0].file).toMatchObject({ name: '20261212-125200-roger-audio-v7.ogg' });
    expect((await roger())[1].file).toBeUndefined();
  });
  describe('GET /app/chats/<id>/history: what the panel no longer holds', () => {
    const many = (n) => Array.from({ length: n }, (_, i) => `Maria@[Familia].wa (${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}) #m${i}: line ${i}`);
    async function opened(entries, extra = {}) {
      const h = host();
      h.files.set(FAM, `[ 2026-12-04 ]\n\n${entries.join('\n\n')}\n\n`);
      const l = await limb({ ...h, ...extra });
      await l.pair();
      const { id } = await (await l.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json();
      const path = `chats/${encodeURIComponent(id)}`;
      const history = async (q) => (await l.call('GET', `${path}/history?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]))}`)).json();
      return { ...l, h, id, path, history };
    }

    it('pages back from the oldest held with the panel\'s own ids and live seq untouched; a target the panel holds is named', async () => {
      const L = await opened(many(700));
      const before = await (await L.call('GET', `${L.path}/messages`)).json();
      expect(before.messages[0].wid).toBe('m500');
      const oldest = before.messages[0];
      const page = await L.history({ upto: { id: oldest.id, wid: oldest.wid, ts: oldest.ts } });
      expect([page.messages[0].id, page.messages.at(-1).id, page.messages.length]).toEqual(['wm400', 'wm499', 100]);
      expect(await L.history({ at: { wid: 'm600', ts: before.messages[100].ts } })).toEqual({ target: 'wm600', messages: [] });
      expect(await (await L.call('GET', `${L.path}/messages`)).json()).toEqual(before);
      expect(await L.history({ at: { wid: 'nope', ts: oldest.ts, text: 'never' } })).toEqual({ messages: [] });
    });

    it('an older message takes a reaction, a reply and its file', async () => {
      const bytes = Buffer.from('%PDF-1.4');
      const dir = await mkdtemp(join(tmpdir(), 'egpt-app-hist-'));
      await mkdir(join(dir, 'media'));
      await writeFile(join(dir, 'media', 'plan.pdf'), bytes);
      const reacted = [];
      const entries = many(400);
      entries[5] = 'Maria@[Familia].wa (00:05) #m5: (document plan.pdf) [saved: media/plan.pdf]';
      const L = await opened(entries, { folderOf: async () => dir, doorReact: async (r) => { reacted.push(r); } });
      const page = await L.history({ at: { wid: 'm5', ts: Date.UTC(2026, 11, 4, 0, 5) }, upto: { id: 'wm200', wid: 'm200', ts: Date.UTC(2026, 11, 4, 3, 20) } });
      const file = page.messages.find((m) => m.id === page.target).file;
      expect(file).toMatchObject({ name: 'plan.pdf', ready: true });
      expect(Buffer.from(await (await L.call('GET', `files/${file.id}`)).arrayBuffer())).toEqual(bytes);
      const r = await L.call('POST', `${L.path}/messages/wm7/reactions`, { emoji: '👍' });
      expect((await r.json()).message).toMatchObject({ id: 'wm7', seq: 0, reactions: [{ emoji: '👍', by: 'An' }] });
      expect(reacted).toEqual([{ chatId: L.id, msgId: 'm7', emoji: '👍', on: true }]);
      expect((await L.call('POST', `${L.path}/messages`, { text: 'about that', reply_to: 'wm8' })).status).toBe(200);
      expect(L.h.sent.at(-1)).toMatchObject({ text: 'about that', replyTo: 'm8' });
      await rm(dir, { recursive: true, force: true });
    });

    it('a guest is refused', async () => {
      const L = await opened(many(3));
      const { id } = await (await (await L.pairGuest(), L.call('POST', 'chats', { being: 'e' }))).json();
      expect((await L.call('GET', `chats/${encodeURIComponent(id)}/history`)).status).toBe(403);
    });
  });

});

describe('web UI (v0.4)', () => {
  const COOKIE_RE = /^egpt_app=([A-Za-z0-9_-]{43}); Path=\/app; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/;
  // A paired limb and a session's cookie; byCookie: a call with that cookie alone (no bearer).
  async function uiLimb(extra = {}, how = {}) {
    const L = await limb(extra, how);
    const token = await L.pair();
    const r = await fetch(`${L.base}ui/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(204);
    const cookie = COOKIE_RE.exec(r.headers.get('set-cookie'))?.[1];
    expect(cookie).toBeTruthy();
    const byCookie = (method, path, body, headers = {}) => fetch(`${L.base}${path}`, {
      method,
      headers: { Cookie: `egpt_app=${cookie}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { ...L, token, cookie, byCookie };
  }
  const W = { 'X-Egpt-App': '1' };
  // A GET as written, its path not normalized by fetch.
  const raw = (port, path, headers = {}) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (res) => {
      const parts = [];
      res.on('data', (b) => parts.push(b));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
    }).on('error', reject).end();
  });

  it('POST /app/ui/session: the bearer gets a 204 and the cookie; not by the cookie, not without auth, POST only; the cookie is not logged', async () => {
    const L = await uiLimb();
    expect(L.lines.join('\n')).not.toContain(L.cookie);
    expect(L.lines).toContain('device "pixel" opened a UI session');
    expect((await fetch(`${L.base}ui/session`, { method: 'POST' })).status).toBe(401);
    expect((await L.byCookie('POST', 'ui/session', undefined, W)).status).toBe(401);
    expect((await fetch(`${L.base}ui/session`, { headers: { Authorization: `Bearer ${L.token}` } })).status).toBe(405);
    const again = await fetch(`${L.base}ui/session`, { method: 'POST', headers: { Authorization: `Bearer ${L.token}` } });
    expect(COOKIE_RE.exec(again.headers.get('set-cookie'))[1]).not.toBe(L.cookie);
  });

  it('the cookie authenticates every /app/* call as its device: reads, SSE, writes, and the operator\'s line', async () => {
    const L = await uiLimb({ status: async () => ({ node: 'kg' }) }, { viaPort: true });
    expect(await (await L.byCookie('GET', 'status')).json()).toEqual({ node: 'kg', you: { name: 'operator', role: 'operator' } });
    expect((await (await L.byCookie('POST', 'chats', { being: 'e' }, W)).json()).id).toBe('app:egpt');
    expect(await (await L.byCookie('GET', 'chats')).json()).toEqual([expect.objectContaining({ id: 'app:egpt' })]);
    const stream = sse(`${L.base}chats/app%3Aegpt/events?since=0`, { Cookie: `egpt_app=${L.cookie}` });
    const { message } = await (await L.byCookie('POST', 'chats/app%3Aegpt/messages', { text: 'hola', id: 'c'.repeat(20) }, W)).json();
    await stream.until((ev) => ev.some((m) => m.id === message.id));
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.got[0]).toMatchObject({ text: 'hola', from: { chatId: 'app:egpt', userId: 'operator', authorized: true } });
    expect((await (await L.byCookie('GET', 'chats/app%3Aegpt/messages')).json()).messages).toEqual([message]);
    for (const Cookie of ['egpt_app=nope', `other=${L.cookie}`]) expect((await fetch(`${L.base}chats`, { headers: { Cookie } })).status).toBe(401);
    expect((await fetch(`${L.base}chats`, { headers: { Cookie: `a=1; egpt_app=${L.cookie}; b=2` } })).status).toBe(200);
    await stream.close();
  });

  it('a file by cookie comes with nosniff and a sandbox CSP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-ui-files-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'foto.png'), 'png');
    const L = await uiLimb({ folderOf: async () => root }, { viaPort: true });
    await L.byCookie('POST', 'chats', { being: 'e' }, W);
    await L.b.sendMedia('app:egpt', join(root, 'foto.png'));
    const { file } = (await (await L.byCookie('GET', 'chats/app%3Aegpt/messages')).json()).messages[0];
    const r = await L.byCookie('GET', `files/${file.id}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('png');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  });

  it('?view=1, the reader\'s frame: an HTML file inline, UTF-8 unless it declares a charset, under a sandbox CSP with no script or request; any other file stays an attachment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-ui-view-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'informe ñ.html'), '<style>p{color:red}</style><p>señal</p><script>alert(1)</script>');
    await writeFile(join(root, 'latin.htm'), '<meta charset="iso-8859-1"><p>x</p>');
    await writeFile(join(root, 'notas.md'), '# hola');
    const L = await uiLimb({ folderOf: async () => root }, { viaPort: true });
    await L.byCookie('POST', 'chats', { being: 'e' }, W);
    for (const f of ['informe ñ.html', 'latin.htm', 'notas.md']) await L.b.sendMedia('app:egpt', join(root, f));
    const [html, latin, md] = (await (await L.byCookie('GET', 'chats/app%3Aegpt/messages')).json()).messages.map((m) => m.file);
    const view = await L.byCookie('GET', `files/${html.id}?view=1`);
    expect(view.status).toBe(200);
    expect(view.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(view.headers.get('content-disposition')).toBe('inline; filename="informe _.html"; filename*=UTF-8\'\'informe%20%C3%B1.html');
    expect(view.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = view.headers.get('content-security-policy');
    expect(csp).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self'");
    expect(csp).not.toMatch(/script-src|allow-|unsafe-eval/);
    expect(await view.text()).toContain('<p>señal</p>');
    expect((await L.byCookie('GET', `files/${latin.id}?view=1`)).headers.get('content-type')).toBe('text/html');
    const plain = await L.byCookie('GET', `files/${html.id}`);
    expect(plain.headers.get('content-type')).toBe('application/octet-stream');
    expect(plain.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(plain.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    const other = await L.byCookie('GET', `files/${md.id}?view=1`);
    expect(other.headers.get('content-type')).toBe('text/markdown');
    expect(other.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(other.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect((await fetch(`${L.base}files/${html.id}?view=1`)).status).toBe(401);
  });

  it('CSRF: a write by cookie needs X-Egpt-App: 1 (403, nothing done); the bearer does not', async () => {
    const L = await uiLimb();
    for (const headers of [{}, { 'X-Egpt-App': '0' }]) {
      const r = await L.byCookie('POST', 'chats', { being: 'e' }, headers);
      expect(r.status).toBe(403);
      expect((await r.json()).error).toMatch(/X-Egpt-App: 1/);
    }
    expect(L.chats).toEqual([]);
    expect((await L.call('POST', 'chats', { being: 'e' })).status).toBe(200);
    expect((await L.byCookie('POST', 'chats/app%3Aegpt/messages', { text: 'x' })).status).toBe(403);
    expect((await L.byCookie('POST', 'chats/app%3Aegpt/files', undefined, { 'X-Filename': 'a.txt' })).status).toBe(403);
    expect(L.got).toEqual([]);
    expect((await L.byCookie('POST', 'chats/app%3Aegpt/messages', { text: 'x' }, W)).status).toBe(200);
  });

  it('POST /app/node/restart: the cookie needs X-Egpt-App: 1, the body confirm: true; the restart is asked once, naming the device', async () => {
    const asked = [];
    const L = await uiLimb({ restart: async (device) => { asked.push(device); } });
    expect((await L.byCookie('POST', 'node/restart', { confirm: true })).status).toBe(403);
    expect((await L.byCookie('POST', 'node/restart', { confirm: true }, { 'X-Egpt-App': '0' })).status).toBe(403);
    expect(asked).toEqual([]);
    const r = await L.byCookie('POST', 'node/restart', { confirm: true }, W);
    expect([r.status, await r.json()]).toEqual([202, { restarting: true }]);
    await waitUntil(() => { if (asked.length !== 1) throw new Error('not yet'); });
    expect(asked).toEqual(['pixel']);
  });

  it('a revoke ends the cookie and the streams it opened; so does pairing that name again', async () => {
    const L = await uiLimb();
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}chats/app%3Aegpt/events`, { Cookie: `egpt_app=${L.cookie}` });
    await stream.until((_, s) => s.status === 200);
    expect(L.devices.revoke('pixel')).toBe(true);
    await stream.until((_, s) => s.ended);
    expect((await L.byCookie('GET', 'chats')).status).toBe(401);
    expect((await L.byCookie('GET', 'ui/')).status).toBe(401);
    await stream.close();
    const M = await uiLimb();
    await M.pair('pixel');
    expect((await M.byCookie('GET', 'chats')).status).toBe(401);
  });

  it('a UI session survives a restart (a new store and limb on the same state dir); a revoke ends it there too', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-limb-session-'));
    const stores = [];
    const start = async () => {
      const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
      stores.push(devices);
      await devices.load();
      const port = await freeSafeHttpPort();
      return { devices, b: await startAppBridge({ port, stateDir: dir, devices, beingOf }), url: `http://127.0.0.1:${port}/app/` };
    };
    const restart = async (one) => { await one.b.stop(); await one.devices.flush(); return start(); };
    try {
      const one = await start();
      const token = one.devices.pair({ code: one.devices.issue('p').code }).token;
      const cookie = COOKIE_RE.exec((await fetch(`${one.url}ui/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).headers.get('set-cookie'))[1];
      const C = { Cookie: `egpt_app=${cookie}` };
      const two = await restart(one);
      expect((await fetch(`${two.url}chats`, { headers: C })).status).toBe(200);
      expect(two.devices.revoke('p')).toBe(true);
      const three = await restart(two);
      expect((await fetch(`${three.url}chats`, { headers: C })).status).toBe(401);
      await three.b.stop();
    } finally {
      for (const s of stores) await s.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('GET /app/ui/ needs the cookie or the bearer; it serves the page, what it loads and what each module imports; /app/ui redirects', async () => {
    const L = await uiLimb();
    const none = await fetch(`${L.base}ui/`);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'unauthorized' });
    expect((await fetch(`${L.base}ui/app.js`)).status).toBe(401);
    const page = await L.byCookie('GET', 'ui/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await page.text();
    expect((await L.call('GET', 'ui/')).status).toBe(200);
    expect(await raw(L.port, '/app/ui', { Cookie: `egpt_app=${L.cookie}` })).toMatchObject({ status: 308, headers: { location: 'ui/' } });
    const seen = new Set(), todo = [...html.matchAll(/(?:src|href)="([^":#]+)"/g)].map((m) => m[1]);
    while (todo.length) {
      const name = todo.pop();
      if (seen.has(name)) continue;
      seen.add(name);
      const r = await L.byCookie('GET', `ui/${name}`);
      expect(r.status, name).toBe(200);
      expect(r.headers.get('content-type')).toBe(name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
      if (name.endsWith('.js')) todo.push(...[...(await r.text()).matchAll(/^import .* from '\.\/([^']+)';$/gm)].map((m) => m[1]));
    }
    const sw = await L.byCookie('GET', 'ui/sw.js');
    expect([sw.status, sw.headers.get('content-type')]).toEqual([200, 'text/javascript; charset=utf-8']);
    expect([...seen].sort()).toEqual(['api.js', 'app.css', 'app.js', 'archive.js', 'audio-ready.js', 'calendar.js', 'chat-tabs.js', 'chat.js', 'chats.js', 'composer.js', 'config-files.js', 'config.js', 'devices.js', 'diary.js', 'dom.js', 'find.js', 'folder.js', 'forward.js', 'i18n.js', 'icons.js', 'linklog.js', 'links.js', 'markdown.js', 'match.js', 'menu.js', 'net.js', 'nodes.js', 'notes-store.js', 'notes.js', 'offline.js', 'pastename.js', 'photo.js', 'press.js', 'quote.js', 'reader.js', 'restart.js', 'saved.js', 'savedpanel.js', 'select.js', 'sendto.js', 'status.js', 'theme.js', 'today.js', 'unread.js', 'uploads.js', 'viewer.js', 'voice.js', 'voicebuttons.js', 'wide.js', 'work.js']);
  });

  it('only flat files of the UI folder: ../ (encoded or not), a folder, a dotfile, an unknown type, a link out are 404', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-ui-dir-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const uiDir = join(root, 'ui');
    await mkdir(join(uiDir, 'sub'), { recursive: true });
    await writeFile(join(uiDir, 'index.html'), '<p>ok</p>');
    await writeFile(join(uiDir, 'sub', 'x.js'), 'x');
    await writeFile(join(uiDir, '.env.js'), 'x');
    await writeFile(join(uiDir, 'notes.txt'), 'x');
    await writeFile(join(root, 'secret.js'), 'secret');
    await symlink(join(root, 'secret.js'), join(uiDir, 'out.js'));
    const L = await uiLimb({ uiDir });
    const C = { Cookie: `egpt_app=${L.cookie}` };
    expect((await raw(L.port, '/app/ui/', C)).body).toBe('<p>ok</p>');
    for (const p of ['/app/ui/../secret.js', '/app/ui/..%2Fsecret.js', '/app/ui/%2e%2e/secret.js', '/app/ui/..%5Csecret.js', '/app/ui/..\\secret.js',
      '/app/ui/sub', '/app/ui/sub/x.js', '/app/ui/.env.js', '/app/ui/notes.txt', '/app/ui/out.js', '/app/ui/missing.js']) {
      const r = await raw(L.port, p, C);
      expect(r.status, p).toBe(404);
      expect(r.body).not.toContain('secret');
    }
  });

  it('Content-Type by extension, Cache-Control: no-cache and an ETag: a match is a 304, a changed file a new ETag; a strict CSP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-ui-etag-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const types = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'app.css': 'text/css; charset=utf-8', 'icon.svg': 'image/svg+xml', 'icon.png': 'image/png' };
    for (const f of Object.keys(types)) await writeFile(join(root, f), `<!-- ${f} -->`);
    const L = await uiLimb({ uiDir: root });
    for (const [f, type] of Object.entries(types)) {
      const r = await L.byCookie('GET', `ui/${f}`);
      expect(r.headers.get('content-type'), f).toBe(type);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    }
    const first = await L.byCookie('GET', 'ui/');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect(first.headers.get('cache-control')).toBe('no-cache');
    const csp = first.headers.get('content-security-policy');
    for (const d of ["default-src 'self'", "connect-src 'self'", "img-src 'self' blob: data:", "object-src 'none'", "frame-ancestors 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toMatch(/unsafe-(inline|eval)/);
    const same = await L.byCookie('GET', 'ui/', undefined, { 'If-None-Match': etag });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe('');
    expect(same.headers.get('etag')).toBe(etag);
    expect((await L.byCookie('GET', 'ui/', undefined, { 'If-None-Match': `"x", W/${etag}` })).status).toBe(304);
    await writeFile(join(root, 'index.html'), '<p>2</p>');
    const next = await L.byCookie('GET', 'ui/', undefined, { 'If-None-Match': etag });
    expect(next.status).toBe(200);
    expect(await next.text()).toBe('<p>2</p>');
    expect(next.headers.get('etag')).not.toBe(etag);
  });

  it('the UI version: a hash of the served files, on every paired device\'s answers and in index.html\'s meta; the ETag follows it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-ui-version-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'index.html'), '<meta name="egpt-ui" content="">');
    await writeFile(join(root, 'app.js'), 'one');
    const seen = async () => {
      const L = await uiLimb({ uiDir: root });
      const r = await L.byCookie('GET', 'chats');
      const version = r.headers.get('x-egpt-ui');
      expect((await L.call('GET', 'status')).headers.get('x-egpt-ui')).toBe(version);
      expect((await fetch(`${L.base}status`)).headers.has('x-egpt-ui')).toBe(false);
      const page = await L.byCookie('GET', 'ui/');
      expect(await page.text()).toBe(`<meta name="egpt-ui" content="${version}">`);
      return { version, etag: page.headers.get('etag') };
    };
    const first = await seen();
    expect(first.version).toMatch(/^[A-Za-z0-9_-]{16}$/);
    await writeFile(join(root, 'notes.txt'), 'not served');
    expect(await seen()).toEqual(first);
    await writeFile(join(root, 'app.js'), 'two');
    const changed = await seen();
    expect(changed.version).not.toBe(first.version);
    expect(changed.etag).not.toBe(first.etag);
    await rename(join(root, 'app.js'), join(root, 'b.js'));
    expect((await seen()).version).not.toBe(changed.version);
  });

  it('the page it ships has the meta the node fills', async () => {
    const L = await uiLimb();
    const version = (await L.byCookie('GET', 'chats')).headers.get('x-egpt-ui');
    expect(await (await L.byCookie('GET', 'ui/')).text()).toContain(`<meta name="egpt-ui" content="${version}">`);
  });
});

describe('device events (v0.5)', () => {
  const E = { id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' };
  const beingSaid = async (L, chatId) => (await (await L.call('GET', `chats/${encodeURIComponent(chatId)}/messages`)).json()).messages.filter((m) => m.from !== 'operator');

  it('a being\'s message that settles is one event, {cursor, chat, message}, its id: the cursor; the operator\'s line and file are none', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-events-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const L = await limb({ mediaDir: root }, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    expect(stream.state.headers.get('x-egpt-cursor')).toBe('0');
    await L.call('POST', 'chats/app%3Aegpt/messages', { text: 'hola' });
    await fetch(`${L.base}chats/app%3Aegpt/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Filename': 'mio.txt' }, body: 'x' });
    await L.b.send('app:egpt', 'hola, An', { persona: 'egpt' });
    await stream.until((ev) => ev.length === 1);
    await barrier(stream, L.b);
    const [m] = await beingSaid(L, 'app:egpt');
    expect(m).toMatchObject({ from: 'e', emoji: '🐶', text: 'hola, An', done: true });
    expect(stream.events).toEqual([{ cursor: m.seq, chat: E, message: m }]);
    expect(stream.ids).toEqual([String(m.seq)]);
    await stream.close();
  });

  it('a streamed reply: none while it streams, one when it settles; an edit, a status edit, a re-stream of a notified message: none', async () => {
    const L = await limb({}, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    const h = L.b.startStream('app:egpt', '⏳ pensando', { persona: 'egpt' });
    h.update('respuesta parcial');
    await barrier(stream, L.b);
    expect(stream.events).toEqual([]);
    await h.finish('respuesta final');
    await stream.until((ev) => ev.length === 1);
    expect(stream.events[0].message).toMatchObject({ id: h.confirmedId, text: 'respuesta final', done: true, edited: false });
    await L.b.editOwn('app:egpt', h.confirmedId, 'respuesta corregida');
    const st = await L.b.postStatus('app:egpt', 'estado');
    await L.b.editStatus('app:egpt', st, 'estado nuevo');
    const again = L.b.startStream('app:egpt', '⏳', { persona: 'egpt', existingMsgId: h.confirmedId });
    await again.finish('otra vez');
    await L.b.send('app:egpt', 'fin');
    await stream.until((ev) => ev.length === 3);
    await barrier(stream, L.b);
    expect(stream.events.map((e) => e.message.text)).toEqual(['respuesta final', 'estado', 'fin']);
    expect(stream.events.map((e) => e.cursor)).toEqual([...stream.events.map((e) => e.cursor)].sort((a, b) => a - b));
    await stream.close();
  });

  it('one stream covers every chat: a being\'s file, another being\'s chat, a door named as the door; a door whose alias is gone is none', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-events-files-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'nota.txt'), 'n');
    const doors = new Map();
    const fam = { conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp' };
    const L = await limb({
      folderOf: async () => root,
      onDoor: async (d) => { if (d.conversation !== fam.conversation) return null; doors.set(d.chatId, fam); return fam; },
      doorOf: async (chatId) => doors.get(chatId) ?? null,
    }, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    await L.call('POST', 'chats', { being: 'wren' });
    const door = await (await L.call('POST', 'chats', { being: 'e', conversation: fam.conversation })).json();
    const stream = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    await L.b.sendMedia('app:egpt', join(root, 'nota.txt'), { caption: 'la nota', persona: 'egpt' });
    await L.b.send('app:wren', 'soy wren', { persona: 'wren' });
    await L.b.send(door.id, 'hola familia', { persona: 'egpt' });
    await stream.until((ev) => ev.length === 3);
    const [file] = await beingSaid(L, 'app:egpt');
    expect(stream.events[0]).toEqual({ cursor: file.seq, chat: E, message: file });
    expect(file.file).toEqual({ id: expect.any(String), name: 'nota.txt', size: 1, mime: 'text/plain', ready: true });
    expect(stream.events[1].chat).toEqual({ id: 'app:wren', title: 'Wren', being: 'wren', emoji: '🐦' });
    expect(stream.events[2].chat).toEqual({ id: door.id, title: 'Familia', being: 'e', emoji: '🐶' });
    doors.clear();
    await L.b.send(door.id, 'nadie lo ve', { persona: 'egpt' });
    await L.b.send('app:egpt', 'fin', { persona: 'egpt' });
    await stream.until((ev) => ev.length === 4);
    await barrier(stream, L.b);
    expect(stream.events.map((e) => e.message.text)).toEqual(['la nota', 'soy wren', 'hola familia', 'fin']);
    await stream.close();
  });

  it('resumes after its cursor (Last-Event-ID or ?since=) across a restart: the missed ones in order, then new ones past them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-events-restart-'));
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    const open = [];
    try {
      const token = devices.pair({ code: devices.issue('p').code }).token;
      const A = { Authorization: `Bearer ${token}` };
      const start = async () => { const port = await freeSafeHttpPort(); return { b: await startAppBridge({ port, stateDir: dir, devices, beingOf }), url: `http://127.0.0.1:${port}/app/` }; };
      const one = await start();
      for (const being of ['e', 'wren']) await fetch(`${one.url}chats`, { method: 'POST', headers: { ...A, 'Content-Type': 'application/json' }, body: JSON.stringify({ being }) });
      await one.b.send('uno', { chatId: 'app:egpt' });
      await one.b.send('dos', { chatId: 'app:wren' });
      await one.b.send('tres', { chatId: 'app:egpt' });
      const first = sse(`${one.url}events?since=0`, A);
      open.push(first);
      await first.until((ev) => ev.length === 3);
      const [c1, c2, c3] = first.events.map((e) => e.cursor);
      expect(c1 < c2 && c2 < c3).toBe(true);
      expect(first.state.headers.get('x-egpt-cursor')).toBe(String(c3));
      await first.close();
      await one.b.stop();
      const two = await start();
      const byHeader = sse(`${two.url}events?since=${c2}`, { ...A, 'Last-Event-ID': String(c1) });
      const byQuery = sse(`${two.url}events?since=${c2}`, A);
      const fresh = sse(`${two.url}events`, A);
      open.push(byHeader, byQuery, fresh);
      await byHeader.until((ev) => ev.length === 2);
      await byQuery.until((ev) => ev.length === 1);
      await fresh.until((_, s) => s.status === 200);
      expect(fresh.state.headers.get('x-egpt-cursor')).toBe(String(c3));
      expect(byHeader.events.map((e) => [e.cursor, e.chat.id, e.message.text])).toEqual([[c2, 'app:wren', 'dos'], [c3, 'app:egpt', 'tres']]);
      expect(byQuery.events.map((e) => e.message.text)).toEqual(['tres']);
      await two.b.send('cuatro', { chatId: 'app:egpt' });
      await byHeader.until((ev) => ev.length === 3);
      await byQuery.until((ev) => ev.length === 2);
      await fresh.until((ev) => ev.length === 1);
      expect(byHeader.events[2]).toMatchObject({ chat: E, message: { text: 'cuatro' } });
      expect(byHeader.events[2].cursor).toBeGreaterThan(c3);
      expect(byQuery.events[1]).toEqual(byHeader.events[2]);
      expect(fresh.events).toEqual([byHeader.events[2]]);
      await two.b.stop();
    } finally {
      for (const s of open) await s.close();
      await devices.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a resume gets at most the last EVENTS_MAX missed events, oldest first', async () => {
    const L = await limb();
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    await L.call('POST', 'chats', { being: 'wren' });
    for (let i = 0; i < 150; i++) { await L.b.send(`e ${i}`, { chatId: 'app:egpt' }); await L.b.send(`wren ${i}`, { chatId: 'app:wren' }); }
    const all = [...await beingSaid(L, 'app:egpt'), ...await beingSaid(L, 'app:wren')].map((m) => m.seq).sort((a, b) => a - b);
    expect(all).toHaveLength(300);
    const stream = sse(`${L.base}events?since=0`, { Authorization: `Bearer ${token}` });
    await stream.until((ev) => ev.length === EVENTS_MAX);
    await barrier(stream, L.b);
    expect(stream.events.map((e) => e.cursor)).toEqual(all.slice(-EVENTS_MAX));
    expect(stream.state.headers.get('x-egpt-cursor')).toBe(String(all.at(-1)));
    await stream.close();
  });

  it('no cursor: live only, X-Egpt-Cursor the highest cursor at open; kept as the cursor, a reconnect misses nothing, even before a first event', async () => {
    const L = await limb();
    const token = await L.pair();
    const A = { Authorization: `Bearer ${token}` };
    await L.call('POST', 'chats', { being: 'e' });
    await L.b.send('antes', { chatId: 'app:egpt' });
    await L.b.send('antes también', { chatId: 'app:egpt' });
    const top = (await beingSaid(L, 'app:egpt')).at(-1).seq;
    const first = sse(`${L.base}events`, A);
    await first.until((_, s) => s.status === 200);
    const cursor = first.state.headers.get('x-egpt-cursor');
    expect(cursor).toBe(String(top));
    await barrier(first, L.b);
    expect(first.events).toEqual([]);
    await first.close();
    await L.b.send('mientras', { chatId: 'app:egpt' });
    const again = sse(`${L.base}events?since=${cursor}`, A);
    await again.until((ev) => ev.length === 1);
    await barrier(again, L.b);
    expect(again.events.map((e) => e.message.text)).toEqual(['mientras']);
    expect(again.state.headers.get('x-egpt-cursor')).toBe(String(again.events[0].cursor));
    await again.close();
  });

  it('needs the bearer or the cookie (401 otherwise, GET only); a revoke ends both streams', async () => {
    const L = await limb();
    const token = await L.pair('pixel');
    const r = await fetch(`${L.base}ui/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const cookie = /egpt_app=([^;]+)/.exec(r.headers.get('set-cookie'))[1];
    for (const headers of [{}, { Authorization: 'Bearer not-a-token' }, { Cookie: 'egpt_app=nope' }]) {
      const res = await fetch(`${L.base}events`, { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
    expect((await L.call('POST', 'events', {})).status).toBe(405);
    const byBearer = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    const byCookie = sse(`${L.base}events`, { Cookie: `egpt_app=${cookie}` });
    await byBearer.until((_, s) => s.status === 200);
    await byCookie.until((_, s) => s.status === 200);
    expect(L.devices.revoke('pixel')).toBe(true);
    await byBearer.until((_, s) => s.ended);
    await byCookie.until((_, s) => s.ended);
    expect((await fetch(`${L.base}events`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    await byBearer.close();
    await byCookie.close();
  });
});

describe('background work (v0.6)', () => {
  const RUNNING = { state: 'running', items: [{ title: 'Run the audit', state: 'running', minutes: 4 }] };
  const PART = { state: 'running', items: [{ title: 'Run the audit', state: 'running', minutes: 6 }, { title: 'Lint', state: 'done', minutes: 2 }] };
  const DONE = { state: 'done', items: [{ title: 'Run the audit', state: 'done', minutes: 9 }] };
  const text = (w) => `⚙️ background work (${w.items.length}):\n• running: Run the audit · 4 min`;

  it('the sender\'s status post is kind: "work" with its work in an app chat; the same post to Beeper sends the same bytes as without it', async () => {
    const L = await limb({}, { viaPort: true });
    await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const sent = [];
    const beeper = await createBeeperBridgePort({ bridgeSignatureOpen: '🌉', bridgeSignatureClose: '💸', nodeName: 'kg' }, { start: async () => ({ async send(t, o) { sent.push({ t, o }); return { ok: true }; }, isAlive: () => true, stop() {} }) });
    const sender = createSender({ bridge: beeper, bridgeOf: (being, chatId) => (isAppChatId(chatId) ? L.b : beeper), bodyEmojiOf: () => '🐶', labelOf: () => 'E' });
    expect(await sender.post('app:egpt', text(RUNNING), { being: 'egpt', work: RUNNING })).toBe(true);
    expect(await sender.post('!room', text(RUNNING), { being: 'egpt', work: RUNNING })).toBe(true);
    expect(await sender.post('!room', text(RUNNING), { being: 'egpt' })).toBe(true);
    await L.b.send('app:egpt', 'una respuesta', { persona: 'egpt' });
    const said = (await (await L.call('GET', 'chats/app%3Aegpt/messages')).json()).messages;
    expect(said[0]).toMatchObject({ from: 'e', text: text(RUNNING), kind: 'work', work: RUNNING });
    expect(said[1]).not.toHaveProperty('kind');
    expect(said[1]).not.toHaveProperty('work');
    expect(sent[0].t).toBe(sent[1].t);
    expect(sent[0].t.startsWith(`🌉 🐶 E: ${text(RUNNING)} 💸`)).toBe(true);
    // beeper.mjs reads chatId and replyToMessageID alone, as it ignores persona
    expect(sent.map((x) => x.o)).toEqual([{ chatId: '!room', persona: 'egpt', replyToMessageID: null, work: RUNNING }, { chatId: '!room', persona: 'egpt', replyToMessageID: null }]);
  });

  it('GET /app/work?since=: every chat\'s work messages, newest first, with their chat; not other messages, not a gone door\'s', async () => {
    const doors = new Map();
    const fam = { conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp' };
    const L = await limb({
      onDoor: async (d) => { doors.set(d.chatId, fam); return fam; },
      doorOf: async (chatId) => doors.get(chatId) ?? null,
    }, { viaPort: true });
    await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    await L.call('POST', 'chats', { being: 'wren' });
    const door = await (await L.call('POST', 'chats', { being: 'e', conversation: fam.conversation })).json();
    await L.b.send('app:egpt', text(RUNNING), { persona: 'egpt', work: RUNNING });
    await L.b.send('app:egpt', 'hola', { persona: 'egpt' });
    await L.b.send('app:wren', text(PART), { persona: 'wren', work: PART });
    await L.b.send(door.id, text(DONE), { persona: 'egpt', work: DONE });
    const all = await (await L.call('GET', 'work')).json();
    expect(all.map((x) => [x.chat.id, x.message.work.state])).toEqual([[door.id, 'done'], ['app:wren', 'running'], ['app:egpt', 'running']]);
    expect(all[0].chat).toEqual({ id: door.id, title: 'Familia', being: 'e', emoji: '🐶' });
    expect(all[1]).toEqual({ chat: { id: 'app:wren', title: 'Wren', being: 'wren', emoji: '🐦' }, message: expect.objectContaining({ from: 'wren', kind: 'work', work: PART }) });
    const since = all[1].message.seq;
    expect((await (await L.call('GET', `work?since=${since}`)).json()).map((x) => x.chat.id)).toEqual([door.id]);
    doors.clear();
    expect((await (await L.call('GET', 'work')).json()).map((x) => x.chat.id)).toEqual(['app:wren', 'app:egpt']);
    expect((await L.call('POST', 'work', {})).status).toBe(405);
    L.setToken(null);
    expect((await L.call('GET', 'work')).status).toBe(401);
  });

  it('/app/events: a work message is an event, work_done: true once an item of it finished; an edit of it is none; other messages as before', async () => {
    const L = await limb({}, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    const r = await L.b.send('app:egpt', text(RUNNING), { persona: 'egpt', work: RUNNING });
    await L.b.editOwn('app:egpt', r.confirmedId, 'editado', { persona: 'egpt' });
    await L.b.send('app:egpt', text(PART), { persona: 'egpt', work: PART });
    await L.b.send('app:egpt', text(DONE), { persona: 'egpt', work: DONE });
    await L.b.send('app:egpt', 'listo', { persona: 'egpt' });
    await stream.until((ev) => ev.length === 4);
    await barrier(stream, L.b);
    expect(stream.events.map((e) => [e.message.kind ?? null, e.message.work?.state ?? null, e.work_done ?? null])).toEqual([['work', 'running', null], ['work', 'running', true], ['work', 'done', true], [null, null, null]]);
    expect(stream.events[0].message.text).toBe(text(RUNNING));
    expect(Object.keys(stream.events[3]).sort()).toEqual(['chat', 'cursor', 'message']);
    await stream.close();
    const again = sse(`${L.base}events?since=0`, { Authorization: `Bearer ${token}` });
    await again.until((ev) => ev.length === 4);
    expect(again.events.map((e) => e.work_done ?? null)).toEqual([null, true, true, null]);
    await again.close();
  });
});

describe('the node (v0.7): its work and heartbeats, an operator device\'s alone', () => {
  const ITEM = { id: 'w1', being: 'wren', chat: { surface: 'whatsapp', id: '!rodz', title: 'Rodz' }, title: 'Crawl the docs', state: 'running', started_ts: 1, minutes: 4, kind: 'agent' };
  const BEAT = { id: 'b1', name: 'saludo', chat: { surface: 'app', id: 'app:egpt', title: 'E' }, being: null, kind: 'structural', schedule: 'every 24h', next_ts: 2, last: null, paused: false, silent: false };
  function node() {
    let changed = null;
    const acts = [];
    const opts = {
      nodeWork: { list: async () => [ITEM], onChange: (fn) => { changed = fn; } },
      heartbeats: {
        list: async () => [BEAT],
        source: async (id) => (id === 'b1' ? { yaml: 'frequency: 24h\n' } : null),
        save: async (id, yaml, device) => { acts.push([id, 'save', yaml, device]); if (yaml === 'bad') throw Object.assign(new Error('not accepted: x'), { refused: true }); return id === 'b1' ? BEAT : null; },
        remove: async (id, device) => { acts.push([id, 'remove', device]); return id === 'b1' ? { id, deleted: true } : null; },
        suggestions: async () => ({ templates: [{ key: 'k', title: 'K', yaml: 'y' }], chats: [{ ns: 'room/a', surface: 'room', id: null, title: 'a' }] }),
        create: async (spec, device) => { acts.push(['new', 'create', spec, device]); return spec.ns === 'room/a' ? { ...BEAT, id: 'n1', paused: true } : null; },
        act: async (id, action, device) => {
          acts.push([id, action, device]);
          if (id !== 'b1') return null;
          if (action === 'run' && acts.length > 3) throw Object.assign(new Error('saludo is still running'), { refused: true });
          return { ...BEAT, paused: action === 'pause' };
        },
      },
      scripts: {
        list: async () => [{ id: 's1', name: 'hello', chat: BEAT.chat }],
        source: async (id) => (id === 's1' ? { text: '1. hi\n' } : null),
        save: async (id, text) => { acts.push([id, 'save-script', text]); if (text === 'bad') throw Object.assign(new Error('refused'), { refused: true }); return id === 's1' ? { id, name: 'hello' } : null; },
        remove: async (id) => { acts.push([id, 'remove-script']); return id === 's1' ? { id, deleted: true } : null; },
        suggestions: async () => ({ templates: [{ key: 'k', title: 'K', text: 't' }], chats: [] }),
        create: async (spec) => { acts.push(['new', 'create-script', spec]); if (spec.name === 'dup') throw Object.assign(new Error('dup.x.md already exists'), { refused: true }); return spec.ns === 'room/a' ? { id: 'n1', name: spec.name } : null; },
      },
    };
    return { opts, acts, change: (x) => changed(x) };
  }

  it('GET /app/node/work and /app/node/heartbeats: what the node lists; POST …/<id>/pause|resume|run: the beat after it, by the device', async () => {
    const n = node();
    const L = await limb(n.opts);
    await L.pair('pixel');
    expect(await (await L.call('GET', 'node/work')).json()).toEqual([ITEM]);
    expect(await (await L.call('GET', 'node/heartbeats')).json()).toEqual([BEAT]);
    expect(await (await L.call('POST', 'node/heartbeats/b1/pause')).json()).toMatchObject({ id: 'b1', paused: true });
    expect(await (await L.call('POST', 'node/heartbeats/b1/resume')).json()).toMatchObject({ id: 'b1', paused: false });
    expect((await L.call('POST', 'node/heartbeats/b1/run')).status).toBe(200);
    expect(n.acts).toEqual([['b1', 'pause', 'pixel'], ['b1', 'resume', 'pixel'], ['b1', 'run', 'pixel']]);
    const refused = await L.call('POST', 'node/heartbeats/b1/run');
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'saludo is still running' }]);
    expect((await L.call('POST', 'node/heartbeats/nope/pause')).status).toBe(404);
    for (const [m, p, status] of [['POST', 'node/work', 405], ['POST', 'node/heartbeats', 405], ['GET', 'node/heartbeats/b1/pause', 405], ['POST', 'node/heartbeats/b1/stop', 404], ['GET', 'node/other', 404], ['POST', 'node/heartbeats/b1/pause/x', 404]]) {
      expect((await L.call(m, p)).status, `${m} ${p}`).toBe(status);
    }
    L.setToken(null);
    expect((await L.call('GET', 'node/work')).status).toBe(401);
  });

  it('edit, delete, new: GET|PUT …/<id>/yaml, DELETE …/<id>, GET …/suggestions, POST …/new; 404 no such, 409 refused, 400 bad body', async () => {
    const n = node();
    const L = await limb(n.opts);
    await L.pair('pixel');
    expect(await (await L.call('GET', 'node/heartbeats/b1/yaml')).json()).toEqual({ yaml: 'frequency: 24h\n' });
    expect((await L.call('GET', 'node/heartbeats/nope/yaml')).status).toBe(404);
    expect(await (await L.call('PUT', 'node/heartbeats/b1/yaml', { yaml: 'frequency: 1h\n' })).json()).toMatchObject({ id: 'b1' });
    expect((await L.call('PUT', 'node/heartbeats/nope/yaml', { yaml: 'x' })).status).toBe(404);
    const bad = await L.call('PUT', 'node/heartbeats/b1/yaml', { yaml: 'bad' });
    expect([bad.status, await bad.json()]).toEqual([409, { error: 'not accepted: x' }]);
    expect((await L.call('PUT', 'node/heartbeats/b1/yaml', {})).status).toBe(400);
    expect(await (await L.call('DELETE', 'node/heartbeats/b1')).json()).toEqual({ id: 'b1', deleted: true });
    expect((await L.call('DELETE', 'node/heartbeats/nope')).status).toBe(404);
    expect((await (await L.call('GET', 'node/heartbeats/suggestions')).json()).templates[0].key).toBe('k');
    expect(await (await L.call('POST', 'node/heartbeats/new', { ns: 'room/a', name: 'k', yaml: 'y' })).json()).toMatchObject({ id: 'n1', paused: true });
    expect((await L.call('POST', 'node/heartbeats/new', { ns: 'room/zz', name: 'k', yaml: 'y' })).status).toBe(404);
    expect((await L.call('POST', 'node/heartbeats/new', { name: 'k', yaml: 'y' })).status).toBe(400);
    expect(n.acts).toEqual([['b1', 'save', 'frequency: 1h\n', 'pixel'], ['nope', 'save', 'x', 'pixel'], ['b1', 'save', 'bad', 'pixel'], ['b1', 'remove', 'pixel'], ['nope', 'remove', 'pixel'], ['new', 'create', { ns: 'room/a', name: 'k', yaml: 'y' }, 'pixel'], ['new', 'create', { ns: 'room/zz', name: 'k', yaml: 'y' }, 'pixel']]);
    for (const [m, p] of [['POST', 'node/heartbeats/b1/yaml'], ['GET', 'node/heartbeats/b1'], ['PUT', 'node/heartbeats/new'], ['POST', 'node/heartbeats/suggestions'], ['PUT', 'node/heartbeats/b1']]) {
      expect((await L.call(m, p, m === 'GET' ? undefined : {})).status, `${m} ${p}`).toBe(405);
    }
  });

  it('scripts: the same routes, the field is `text` and the sub-path …/<id>/text', async () => {
    const n = node();
    const L = await limb(n.opts);
    await L.pair('pixel');
    expect((await (await L.call('GET', 'node/scripts')).json())[0]).toMatchObject({ id: 's1', name: 'hello' });
    expect((await (await L.call('GET', 'node/scripts/suggestions')).json()).templates[0].text).toBe('t');
    expect(await (await L.call('GET', 'node/scripts/s1/text')).json()).toEqual({ text: '1. hi\n' });
    expect((await L.call('GET', 'node/scripts/s1/yaml')).status).toBe(404);
    expect((await L.call('GET', 'node/scripts/nope/text')).status).toBe(404);
    expect(await (await L.call('PUT', 'node/scripts/s1/text', { text: '2.' })).json()).toMatchObject({ id: 's1' });
    expect((await L.call('PUT', 'node/scripts/s1/text', { yaml: 'x' })).status).toBe(400);
    expect((await L.call('PUT', 'node/scripts/s1/text', { text: 'bad' })).status).toBe(409);
    expect(await (await L.call('DELETE', 'node/scripts/s1')).json()).toEqual({ id: 's1', deleted: true });
    expect((await L.call('DELETE', 'node/scripts/nope')).status).toBe(404);
    expect(await (await L.call('POST', 'node/scripts/new', { ns: 'room/a', name: 'k', text: 't' })).json()).toMatchObject({ id: 'n1' });
    expect((await L.call('POST', 'node/scripts/new', { ns: 'room/zz', name: 'k', text: 't' })).status).toBe(404);
    expect((await L.call('POST', 'node/scripts/new', { ns: 'room/a', name: 'dup', text: 't' })).status).toBe(409);
    expect((await L.call('POST', 'node/scripts/new', { ns: 'room/a', name: 'k', yaml: 't' })).status).toBe(400);
    expect(n.acts).toEqual([['s1', 'save-script', '2.'], ['s1', 'save-script', 'bad'], ['s1', 'remove-script'], ['nope', 'remove-script'], ['new', 'create-script', { ns: 'room/a', name: 'k', text: 't' }], ['new', 'create-script', { ns: 'room/zz', name: 'k', text: 't' }], ['new', 'create-script', { ns: 'room/a', name: 'dup', text: 't' }]]);
    for (const [m, p] of [['POST', 'node/scripts/s1/text'], ['GET', 'node/scripts/s1'], ['PUT', 'node/scripts/new'], ['POST', 'node/scripts/suggestions']]) {
      expect((await L.call(m, p, m === 'GET' ? undefined : {})).status, `${m} ${p}`).toBe(405);
    }
  });

  it('a device that is not an operator: 403 on every /app/node/* route, and no {node_work} on its /app/events', async () => {
    const n = node();
    const L = await limb(n.opts);
    const op = await L.pair('pixel');
    const guest = await L.pairGuest('Maria');
    for (const [m, p] of [['GET', 'node/work'], ['GET', 'node/heartbeats'], ['POST', 'node/heartbeats/b1/pause'], ['POST', 'node/heartbeats/b1/run'], ['GET', 'node/heartbeats/b1/yaml'], ['PUT', 'node/heartbeats/b1/yaml'], ['GET', 'node/scripts'], ['PUT', 'node/scripts/s1/text'], ['DELETE', 'node/scripts/s1'], ['POST', 'node/scripts/new'], ['DELETE', 'node/heartbeats/b1'], ['POST', 'node/heartbeats/new'], ['GET', 'node/nope']]) {
      const r = await L.call(m, p);
      expect([r.status, await r.json()], `${m} ${p}`).toEqual([403, { error: 'operator devices only' }]);
    }
    expect(n.acts).toEqual([]);
    await L.call('POST', 'chats', { being: 'e' });
    L.setToken(op);
    await L.call('POST', 'chats', { being: 'e' });
    const theirs = sse(`${L.base}events?node_work=1`, { Authorization: `Bearer ${guest}` });
    const ours = sse(`${L.base}events?node_work=1`, { Authorization: `Bearer ${op}` });
    await theirs.until((_, s) => s.status === 200);
    await ours.until((_, s) => s.status === 200);
    n.change(ITEM);
    await L.b.send('hola', { chatId: 'app:egpt' });
    await L.b.send('hola', { chatId: 'app:g.maria.egpt' });
    await ours.until((ev) => ev.length === 2);
    await theirs.until((ev) => ev.length === 1);
    expect(ours.events.map((e) => Object.keys(e).sort().join())).toEqual(['node_work', 'chat,cursor,message']);
    expect(theirs.events.map((e) => Object.keys(e).sort().join())).toEqual(['chat,cursor,message']);
    await theirs.close();
    await ours.close();
  });

  it('/app/events?node_work=1: {node_work: item} as a task starts or ends, with no id (the cursor stays the messages\'); v0.5/v0.6 events as before', async () => {
    const n = node();
    const L = await limb(n.opts, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const stream = sse(`${L.base}events?node_work=1`, { Authorization: `Bearer ${token}` });
    await stream.until((_, s) => s.status === 200);
    await L.b.send('app:egpt', 'uno', { persona: 'egpt' });
    n.change(ITEM);
    n.change({ ...ITEM, state: 'done', minutes: 9, ended_ts: 3 });
    await L.b.send('app:egpt', 'dos', { persona: 'egpt' });
    await stream.until((ev) => ev.length === 4);
    expect(stream.events.map((e) => e.node_work?.state ?? e.message.text)).toEqual(['uno', 'running', 'done', 'dos']);
    expect(stream.events[1]).toEqual({ node_work: ITEM });
    expect(stream.ids).toEqual([String(stream.events[0].cursor), null, null, String(stream.events[3].cursor)]);
    await stream.close();
  });

  it('/app/events without ?node_work=1 (an installed 0.5/0.6 app): exactly the v0.5/v0.6 stream, no {node_work}; a resume with since= too', async () => {
    const n = node();
    const L = await limb(n.opts, { viaPort: true });
    const token = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const plain = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    const flagged = sse(`${L.base}events?node_work=1`, { Authorization: `Bearer ${token}` });
    await plain.until((_, s) => s.status === 200);
    await flagged.until((_, s) => s.status === 200);
    await L.b.send('app:egpt', 'uno', { persona: 'egpt' });
    n.change(ITEM);
    await L.b.send('app:egpt', 'dos', { persona: 'egpt' });
    await flagged.until((ev) => ev.length === 3);
    await plain.until((ev) => ev.length === 2);
    await barrier(plain, L.b);
    expect(plain.events.map((e) => Object.keys(e).sort().join())).toEqual(['chat,cursor,message', 'chat,cursor,message']);
    expect(plain.ids).toEqual(plain.events.map((e) => String(e.cursor)));
    expect(flagged.events.map((e) => e.node_work ? 'node_work' : e.message.text)).toEqual(['uno', 'node_work', 'dos']);
    await plain.close();
    await flagged.close();
    const resumed = sse(`${L.base}events?since=0`, { Authorization: `Bearer ${token}` });
    await resumed.until((ev) => ev.length === 2);
    n.change(ITEM);
    await L.b.send('app:egpt', 'tres', { persona: 'egpt' });
    await resumed.until((ev) => ev.length === 3);
    await barrier(resumed, L.b);
    expect(resumed.events.map((e) => e.message?.text ?? 'node_work')).toEqual(['uno', 'dos', 'tres']);
    await resumed.close();
  });
});

describe('device events: the log', () => {
  it('one line when a device opens /app/events (its cursor, whether it resumes) and one when it closes (how long, how many sent)', async () => {
    const L = await limb();
    const token = await L.pair('pixel');
    await L.call('POST', 'chats', { being: 'e' });
    await L.b.send('uno', { chatId: 'app:egpt' });
    await L.b.send('dos', { chatId: 'app:egpt' });
    const resumed = sse(`${L.base}events?since=0`, { Authorization: `Bearer ${token}` });
    await resumed.until((ev) => ev.length === 2);
    await resumed.close();
    const live = sse(`${L.base}events`, { Authorization: `Bearer ${token}` });
    await live.until((_, s) => s.status === 200);
    await live.close();
    await waitUntil(() => expect(L.lines.filter((l) => l.includes('closed after'))).toHaveLength(2));
    const top = (await (await L.call('GET', 'chats/app%3Aegpt/messages')).json()).seq;
    const said = L.lines.filter((l) => l.startsWith('events: '));
    expect(said).toHaveLength(4);
    expect(said).toEqual(expect.arrayContaining([
      'events: pixel opened (cursor 0, resume yes)',
      expect.stringMatching(/^events: pixel closed after \d+s, 2 sent$/),
      `events: pixel opened (cursor ${top}, resume no)`,
      expect.stringMatching(/^events: pixel closed after \d+s, 0 sent$/),
    ]));
  });
});

describe('POST /app/transcribe: the node\'s transcriber over an upload, text back, nothing posted', () => {
  const post = (L, body) => fetch(`${L.base}transcribe`, { method: 'POST', headers: { Authorization: `Bearer ${L.tok}`, 'Content-Type': 'audio/ogg', 'X-Filename': 'v.ogg' }, body });

  it('the audio goes through the injected transcriber, {text} back; no chat line, no temp file left', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-tr-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const heard = [];
    const transcribe = async (path, cfg, log, meta) => { heard.push(await readFile(path, 'utf8')); meta.durationSec = 3; return 'hola mundo'; };
    const L = await limb({ transcribe, mediaDir: join(root, 'uploads') });
    L.tok = await L.pair('pixel');
    const r = await post(L, 'opus-bytes');
    expect([r.status, await r.json()]).toEqual([200, { text: 'hola mundo' }]);
    expect(heard).toEqual(['opus-bytes']);
    expect(L.got).toEqual([]);
    expect(await readdir(join(root, 'uploads'))).toEqual([]);
  });

  it('a transcriber that returns nothing or throws: 200 {text: "", error}', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-tr-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    let mode = 'empty';
    const transcribe = async () => { if (mode === 'throw') throw new Error('whisper down'); return ''; };
    const L = await limb({ transcribe, mediaDir: join(root, 'uploads') });
    L.tok = await L.pair('pixel');
    expect(await (await post(L, 'x')).json()).toEqual({ text: '', error: 'no transcription' });
    mode = 'throw';
    expect(await (await post(L, 'x')).json()).toEqual({ text: '', error: 'whisper down' });
  });

  it('no transcriber: 501; a guest: 403; not a POST: 405; no token: 401', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-tr-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const L = await limb({ mediaDir: join(root, 'uploads') });
    L.tok = await L.pair('pixel');
    expect((await post(L, 'x')).status).toBe(501);
    expect((await L.call('GET', 'transcribe')).status).toBe(405);
    const G = await limb({ transcribe: async () => 'no', mediaDir: join(root, 'u2') });
    G.tok = await G.pairGuest('Maria');
    expect([(await post(G, 'x')).status, await (await post(G, 'x')).json()]).toEqual([403, { error: 'operator devices only' }]);
    const r = await fetch(`${G.base}transcribe`, { method: 'POST', body: 'x' });
    expect(r.status).toBe(401);
  });
});

describe('notes (v0.9): markdown files on the node, an operator device\'s alone', () => {
  const DAY = 86_400_000;
  async function notesLimb(extra = {}) {
    const notesDir = await mkdtemp(join(tmpdir(), 'egpt-app-notes-'));
    live.push(() => rm(notesDir, { recursive: true, force: true }));
    const L = await limb({ notesDir, ...extra });
    const token = await L.pair('pixel');
    const answer = async (r) => [r.status, await r.json()];
    return {
      ...L, notesDir, token,
      fileOf: (id) => join(notesDir, `${id}.md`),
      list: async (since = 0) => (await L.call('GET', `notes?since=${since}`)).json(),
      put: async (id, body) => answer(await L.call('PUT', `notes/${id}`, body)),
      del: async (id, body) => answer(await L.call('DELETE', `notes/${id}`, body)),
    };
  }
  // A note file as another node (or the operator) leaves it: frontmatter + body, its mtime `mtime`.
  async function place(path, fm, body, mtime) {
    await writeFile(path, `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n')}\n---\n${body}`);
    if (mtime != null) await utimes(path, new Date(mtime), new Date(mtime));
  }
  const frontOf = async (path) => YAML.parse((await readFile(path, 'utf8')).split('\n---\n')[0].slice(4));

  it('GET /app/notes: replicas names the other nodes sharing the folder (as the node gives them); absent when it gives none', async () => {
    const N = await notesLimb({ notesReplicas: () => ['nu', 'do'] });
    expect(await N.list()).toMatchObject({ notes: [], replicas: ['nu', 'do'] });
    const alone = await notesLimb({ notesReplicas: () => [] });
    expect((await alone.list()).replicas).toEqual([]);
    for (const none of [await notesLimb(), await notesLimb({ notesReplicas: () => null })]) expect(Object.keys(await none.list())).toEqual(['notes', 'now']);
  });

  it('CRUD: PUT creates and updates, DELETE leaves a tombstone (body kept), PUT on it revives; each a plain file, mtime = updated', async () => {
    const N = await notesLimb();
    const [s1, { note: one }] = await N.put('note-0001', { body: '# Compras\n\nleche, pan', base_rev: 0 });
    expect(s1).toBe(200);
    expect(one).toEqual({ id: 'note-0001', created: expect.any(Number), updated: one.created, rev: 1, deleted: false, title: 'Compras', body: '# Compras\n\nleche, pan' });
    const text = await readFile(N.fileOf('note-0001'), 'utf8');
    expect(text).toBe(`---\nid: note-0001\ncreated: ${one.created}\nupdated: ${one.updated}\nrev: 1\ndeleted: false\ndevice: pixel\n---\n# Compras\n\nleche, pan`);
    expect(Math.round((await stat(N.fileOf('note-0001'))).mtimeMs)).toBe(one.updated);
    const [, { note: two }] = await N.put('note-0001', { body: '# Compras\n\nleche', base_rev: 1 });
    expect(two).toMatchObject({ id: 'note-0001', created: one.created, rev: 2, deleted: false, body: '# Compras\n\nleche' });
    expect(two.updated).toBeGreaterThan(one.updated);
    const [s3, { note: gone }] = await N.del('note-0001', { base_rev: 2 });
    expect([s3, gone]).toEqual([200, { ...two, updated: expect.any(Number), rev: 3, deleted: true }]);
    expect(await frontOf(N.fileOf('note-0001'))).toMatchObject({ rev: 3, deleted: true, device: 'pixel' });
    expect((await N.del('note-0001', { base_rev: 3 }))[1]).toEqual({ note: gone });   // again: the same tombstone
    const { notes, now } = await N.list();
    expect(notes).toEqual([gone]);
    expect(now).toBeGreaterThanOrEqual(gone.updated);
    expect((await N.put('note-0001', { body: 'de vuelta', base_rev: 3 }))[1].note).toMatchObject({ rev: 4, deleted: false, title: 'de vuelta' });
    expect((await N.del('nonexistent-1', { base_rev: 0 }))[0]).toBe(404);
    expect(await readdir(N.notesDir)).toEqual(['note-0001.md']);
  });

  it('POST /app/notes/<id>/files: the file kept beside the note (<id>.files/<name>), a link appended as a rev bump, the note back; a second of the same name does not overwrite; GET serves it; no such note: 404; a guest: 403', async () => {
    const N = await notesLimb();
    await N.put('note-0001', { body: '# Foto', base_rev: 0 });
    const send = (id, name, body, type = 'application/octet-stream') => fetch(`${N.base}notes/${id}/files`, { method: 'POST', headers: { Authorization: `Bearer ${N.token}`, 'X-Egpt-App': '1', 'Content-Type': type, ...(name ? { 'X-Filename': encodeURIComponent(name) } : {}) }, body });
    const r = await send('note-0001', 'mi foto.png', Buffer.from('PNGDATA'), 'image/png');
    expect(r.status).toBe(200);
    const one = await r.json();
    expect(one.note).toMatchObject({ id: 'note-0001', rev: 2, deleted: false, body: '# Foto\n\n![mi foto.png](note-0001.files/mi%20foto.png)\n' });
    expect(one.file).toEqual({ name: 'mi foto.png', size: 7, mime: 'image/png', path: 'note-0001.files/mi foto.png' });
    expect(await readFile(join(N.notesDir, 'note-0001.files', 'mi foto.png'), 'utf8')).toBe('PNGDATA');
    expect((await readdir(join(N.notesDir, 'note-0001.files')))).toEqual(['mi foto.png']);
    expect(await readFile(N.fileOf('note-0001'), 'utf8')).toContain('rev: 2');
    const two = await (await send('note-0001', 'mi foto.png', Buffer.from('OTRA'), 'image/png')).json();
    expect(two.file.name).toBe('mi foto-2.png');
    expect(two.note).toMatchObject({ rev: 3, body: expect.stringContaining('![mi foto-2.png](note-0001.files/mi%20foto-2.png)') });
    expect(await readFile(join(N.notesDir, 'note-0001.files', 'mi foto.png'), 'utf8')).toBe('PNGDATA');
    const got = await N.call('GET', 'notes/note-0001/files/mi%20foto.png');
    expect([got.status, await got.text()]).toEqual([200, 'PNGDATA']);
    expect((await N.call('GET', 'notes/note-0001/files/..%2Fnote-0001.md')).status).toBe(404);
    expect((await send('note-0002', 'a.txt', 'x')).status).toBe(404);
    expect((await send('note-0001', null, 'x')).status).toBe(400);
    const g = await limb({ notesDir: N.notesDir });
    await g.pairGuest();
    expect((await g.call('POST', 'notes/note-0001/files', 'x', { 'X-Filename': 'a.txt', 'Content-Type': 'text/plain' })).status).toBe(403);
  });

  it('outbox {node, chat, sent_ts} rides in the frontmatter; a PUT without it keeps it, outbox: null drops it', async () => {
    const N = await notesLimb();
    const outbox = { node: 'kg', chat: 'app:egpt', sent_ts: null };
    expect((await N.put('outbox-01', { body: 'para e', base_rev: 0, outbox }))[1].note.outbox).toEqual(outbox);
    expect(await frontOf(N.fileOf('outbox-01'))).toMatchObject({ outbox });
    const sent = { ...outbox, sent_ts: 1234 };
    expect((await N.put('outbox-01', { body: 'para e', base_rev: 1, outbox: sent }))[1].note.outbox).toEqual(sent);
    expect((await N.put('outbox-01', { body: 'para e, otra vez', base_rev: 2 }))[1].note.outbox).toEqual(sent);
    const [, { note }] = await N.put('outbox-01', { body: 'ya no', base_rev: 3, outbox: null });
    expect(note).not.toHaveProperty('outbox');
    expect(await frontOf(N.fileOf('outbox-01'))).not.toHaveProperty('outbox');
  });

  it('GET ?since=<now>: only what this node took in after it, a replica with an older `updated` too, as written', async () => {
    const N = await notesLimb();
    await N.put('note-aaaa', { body: 'a', base_rev: 0 });
    const first = await N.list();
    expect(first.notes.map((n) => n.id)).toEqual(['note-aaaa']);
    expect((await N.list(first.now)).notes).toEqual([]);
    await N.put('note-bbbb', { body: 'b', base_rev: 0 });
    const second = await N.list(first.now);
    expect(second.notes.map((n) => n.id)).toEqual(['note-bbbb']);
    expect(second.now).toBeGreaterThan(first.now);
    // a newer rev of note-aaaa lands from elsewhere, edited there before our last GET (mtime kept by tar)
    const old = first.now - 60_000;
    await place(N.fileOf('note-aaaa'), { id: 'note-aaaa', created: old - 1000, updated: old, rev: 4, deleted: false, device: 'tablet' }, 'a, desde nu', old);
    const third = await N.list(second.now);
    expect(third.notes).toEqual([{ id: 'note-aaaa', created: old - 1000, updated: old, rev: 4, deleted: false, title: 'a, desde nu', body: 'a, desde nu' }]);
    expect(await frontOf(N.fileOf('note-aaaa'))).toMatchObject({ rev: 4, updated: old, device: 'tablet' });   // not rewritten
    expect((await N.list(third.now)).notes).toEqual([]);
  });

  it('since survives a restart: a replica that landed while the node was down reaches the device; the rest does not repeat', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'egpt-app-state-'));
    live.push(() => rm(stateDir, { recursive: true, force: true }));
    const N = await notesLimb({ stateDir });
    await N.put('note-aaaa', { body: 'a', base_rev: 0 });
    await N.put('note-bbbb', { body: 'b', base_rev: 0 });
    const { now } = await N.list();
    await N.b.stop();
    const old = now - 60_000;
    await place(N.fileOf('note-bbbb'), { id: 'note-bbbb', created: old, updated: old, rev: 2, deleted: false, device: 'tablet' }, 'b, desde nu', old);
    const M = await notesLimb({ stateDir, notesDir: N.notesDir });
    expect((await M.list(now)).notes.map((n) => [n.id, n.rev, n.body])).toEqual([['note-bbbb', 2, 'b, desde nu']]);
  });

  it('base_rev not the note\'s rev: the incoming is kept as <id>-conflict-<device>-<ts>, conflict: true; the note stays; a retry of the same body is no conflict', async () => {
    const N = await notesLimb();
    await N.put('shared-01', { body: 'v1', base_rev: 0 });
    await N.put('shared-01', { body: 'v2 desde el teléfono', base_rev: 1 });
    expect((await N.put('shared-01', { body: 'v2 desde el teléfono', base_rev: 1 }))[1]).toEqual({ note: expect.objectContaining({ id: 'shared-01', rev: 2 }) });
    N.setToken(await N.pair('Pixel 8a'));
    const [status, r] = await N.put('shared-01', { body: 'v2 desde la tablet', base_rev: 1 });
    expect(status).toBe(200);
    expect(r.conflict).toBe(true);
    expect(r.note).toMatchObject({ id: expect.stringMatching(/^shared-01-conflict-Pixel-8a-\d{13}$/), rev: 1, deleted: false, body: 'v2 desde la tablet' });
    expect(r.note.id).toBe(`shared-01-conflict-Pixel-8a-${r.note.created}`);
    const { notes } = await N.list();
    expect(notes.map((n) => [n.id, n.rev, n.body]).sort()).toEqual([[r.note.id, 1, 'v2 desde la tablet'], ['shared-01', 2, 'v2 desde el teléfono']].sort());
    expect(await frontOf(N.fileOf(r.note.id))).toMatchObject({ id: r.note.id, device: 'Pixel 8a', rev: 1 });
    // a new note the node already holds (base_rev 0): a conflict too; a 64-char id keeps its copy at 64
    expect((await N.put('shared-01', { body: 'otra', base_rev: 0 }))[1].conflict).toBe(true);
    const long = 'x'.repeat(64);
    await N.put(long, { body: 'uno', base_rev: 0 });
    const [, c] = await N.put(long, { body: 'dos', base_rev: 0 });
    expect(c.note.id).toMatch(/^x+-conflict-Pixel-8a-\d{13}$/);
    expect(c.note.id).toHaveLength(64);
    // DELETE on a rev it did not see: nothing deleted
    expect((await N.del('shared-01', { base_rev: 1 }))[1]).toEqual({ note: expect.objectContaining({ id: 'shared-01', rev: 2, deleted: false }), conflict: true });
    expect(await frontOf(N.fileOf('shared-01'))).toMatchObject({ rev: 2, deleted: false });
  });

  it('a tombstone is purged past 30 days, on load and on a read; a younger one stays', async () => {
    const notesDir = await mkdtemp(join(tmpdir(), 'egpt-app-notes-'));
    live.push(() => rm(notesDir, { recursive: true, force: true }));
    const t = Date.now();
    await place(join(notesDir, 'old-tomb.md'), { id: 'old-tomb', created: t - 40 * DAY, updated: t - 31 * DAY, rev: 3, deleted: true, device: 'pixel' }, 'x', t - 31 * DAY);
    await place(join(notesDir, 'new-tomb.md'), { id: 'new-tomb', created: t - 40 * DAY, updated: t - 29 * DAY, rev: 3, deleted: true, device: 'pixel' }, 'y', t - 29 * DAY);
    let clock = t;
    const N = await notesLimb({ notesDir, now: () => clock });
    expect(await readdir(notesDir)).toEqual(['new-tomb.md']);
    expect(N.lines).toContain('notes: old-tomb: tombstone purged');
    expect((await N.list()).notes.map((n) => [n.id, n.deleted, n.body])).toEqual([['new-tomb', true, 'y']]);
    clock = t + 2 * DAY;
    expect((await N.list()).notes).toEqual([]);
    expect(await readdir(notesDir)).toEqual([]);
  });

  it('a file edited by hand (no rev bump), or made by hand, is noticed on the next read: next rev, updated now, device hand, written back', async () => {
    const N = await notesLimb();
    const [, { note }] = await N.put('hand-0001', { body: 'antes', base_rev: 0 });
    const { now } = await N.list();
    // the operator's editor: same frontmatter, new body, an extra key of their own
    const text = await readFile(N.fileOf('hand-0001'), 'utf8');
    await writeFile(N.fileOf('hand-0001'), text.replace('device: pixel\n', 'device: pixel\ntags: [casa]\n').replace(/antes$/, 'después, a mano'));
    const { notes } = await N.list(now);
    expect(notes).toEqual([{ ...note, rev: 2, updated: expect.any(Number), title: 'después, a mano', body: 'después, a mano' }]);
    expect(notes[0].updated).toBeGreaterThan(now);
    const fm = await frontOf(N.fileOf('hand-0001'));
    expect(fm).toMatchObject({ id: 'hand-0001', rev: 2, device: 'hand', tags: ['casa'], updated: notes[0].updated });
    expect(N.lines).toContain('notes: hand-0001.md changed by hand — rev 2');
    // a file the node has never seen, its mtime past its updated (first sight: no record of it)
    const t = Date.now();
    await place(N.fileOf('hand-0002'), { id: 'hand-0002', created: t - 5000, updated: t - 5000, rev: 7, deleted: false, device: 'pixel' }, 'tocada', t);
    // a plain markdown file, no frontmatter at all
    await writeFile(N.fileOf('hand-0003'), '# Ideas\n\n- una');
    // frontmatter that is no YAML: kept, in the body, under a fresh one
    await writeFile(N.fileOf('hand-0004'), '---\nid: [roto\n---\ncuerpo');
    const later = await N.list(notes[0].updated);
    expect(later.notes.map((n) => [n.id, n.rev, n.title, n.body]).sort()).toEqual([
      ['hand-0002', 8, 'tocada', 'tocada'], ['hand-0003', 1, 'Ideas', '# Ideas\n\n- una'], ['hand-0004', 1, '---', '---\nid: [roto\n---\ncuerpo'],
    ]);
    expect(await frontOf(N.fileOf('hand-0003'))).toMatchObject({ id: 'hand-0003', rev: 1, deleted: false, device: 'hand' });
    expect((await readFile(N.fileOf('hand-0003'), 'utf8')).endsWith('\n---\n# Ideas\n\n- una')).toBe(true);
    // then it is quiet: nothing new, nothing rewritten
    expect((await N.list(later.now)).notes).toEqual([]);
    // a PUT on the version it has not seen yet is a conflict, not an overwrite of the hand edit
    await writeFile(N.fileOf('hand-0003'), (await readFile(N.fileOf('hand-0003'), 'utf8')).replace('- una', '- una\n- dos'));
    expect((await N.put('hand-0003', { body: 'desde el teléfono', base_rev: 1 }))[1].conflict).toBe(true);
    expect((await N.list(later.now)).notes.find((n) => n.id === 'hand-0003')).toMatchObject({ rev: 2, body: '# Ideas\n\n- una\n- dos' });
  });

  it('confinement: an id is 8-64 of [A-Za-z0-9_-] (else 400, nothing written); only <id>.md files are notes; size and shape refused', async () => {
    const N = await notesLimb();
    for (const id of ['short', 'x'.repeat(65), '..%2F..%2Fescaped', '%2E%2E%2Fescaped1', 'abc.defgh', 'abcdefgh%00', encodeURIComponent('abc defgh')]) {
      expect((await N.put(id, { body: 'x', base_rev: 0 }))[0], id).toBe(400);
      expect((await N.del(id, { base_rev: 0 }))[0], id).toBe(400);
    }
    expect((await N.put('abcdefgh/more', { body: 'x', base_rev: 0 }))[0]).toBe(404);
    expect(await readdir(N.notesDir)).toEqual([]);
    expect((await readdir(join(N.notesDir, '..'))).filter((f) => /escaped|abcdefgh/.test(f))).toEqual([]);
    // other files in notes/: conflict copies, temp files, other names: not notes
    for (const f of ['abcdefgh.conflict-261203101010-abc123.md', 'abcdefgh.md.1234.tmp', 'short.md', 'abcdefgh.txt']) await writeFile(join(N.notesDir, f), '# x');
    await mkdir(join(N.notesDir, 'folder-01.md'));
    expect((await N.list()).notes).toEqual([]);
    // body and shape
    expect((await N.put('abcdefgh', { body: 'x'.repeat(MAX_NOTE_BYTES + 1), base_rev: 0 }))).toEqual([413, { error: 'note too large', max_bytes: MAX_NOTE_BYTES }]);
    expect((await N.put('abcdefgh', { body: 'ñ'.repeat(MAX_NOTE_BYTES / 2 + 1), base_rev: 0 }))[0]).toBe(413);   // bytes, not characters
    expect((await N.put('abcdefgh', { body: 'x'.repeat(MAX_NOTE_BYTES), base_rev: 0 }))[0]).toBe(200);
    for (const bad of [{ base_rev: 0 }, { body: 7, base_rev: 0 }, { body: 'x', base_rev: -1 }, { body: 'x', base_rev: '1' }, { body: 'x', base_rev: 0, outbox: { node: 'kg' } }]) {
      expect((await N.put('abcdefgh', bad))[0], JSON.stringify(bad)).toBe(400);
    }
    expect((await N.call('PUT', 'notes/abcdefgh', undefined, { 'Content-Type': 'text/plain' })).status).toBe(415);
    for (const [m, p] of [['POST', 'notes'], ['DELETE', 'notes'], ['GET', 'notes/abcdefgh'], ['POST', 'notes/abcdefgh']]) expect((await N.call(m, p)).status, `${m} ${p}`).toBe(405);
  });

  it('operator devices only: another role gets 403 on every /app/notes route and no notes_changed; no token 401; no notes dir 404', async () => {
    const N = await notesLimb();
    const guest = await N.pairGuest('Maria');
    await N.call('POST', 'chats', { being: 'e' });
    for (const [m, p, body] of [['GET', 'notes'], ['PUT', 'notes/abcdefgh', { body: 'x', base_rev: 0 }], ['DELETE', 'notes/abcdefgh', { base_rev: 0 }], ['GET', 'notes/nope/x']]) {
      const r = await N.call(m, p, body);
      expect([r.status, await r.json()], `${m} ${p}`).toEqual([403, { error: 'operator devices only' }]);
    }
    expect(await readdir(N.notesDir)).toEqual([]);
    const theirs = sse(`${N.base}events?notes=1`, { Authorization: `Bearer ${guest}` });
    await theirs.until((_, s) => s.status === 200);
    N.setToken(N.token);
    await N.put('abcdefgh', { body: 'x', base_rev: 0 });
    await N.call('POST', 'chats', { being: 'e' });
    await N.b.send('hola', { chatId: 'app:egpt' });
    await N.b.send('hola', { chatId: 'app:g.maria.egpt' });
    await theirs.until((ev) => ev.length === 1);
    expect(theirs.events[0].chat.id).toBe('app:g.maria.egpt');
    expect(Object.keys(theirs.events[0]).sort()).toEqual(['chat', 'cursor', 'message']);
    await theirs.close();
    N.setToken(null);
    expect((await N.call('GET', 'notes')).status).toBe(401);
    const bare = await limb();
    await bare.pair();
    expect((await bare.call('GET', 'notes')).status).toBe(404);
  });

  it('/app/events?notes=1: {notes_changed: now}, no id, on a change through /app/notes and on a hand edit a read notices; without the flag: none', async () => {
    const N = await notesLimb();
    const auth = { Authorization: `Bearer ${N.token}` };
    await N.call('POST', 'chats', { being: 'e' });
    const flagged = sse(`${N.base}events?notes=1`, auth);
    const plain = sse(`${N.base}events`, auth);
    await flagged.until((_, s) => s.status === 200);
    await plain.until((_, s) => s.status === 200);
    const { now: before } = await N.list();
    await N.put('evnt-0001', { body: 'uno', base_rev: 0 });
    await flagged.until((ev) => ev.length === 1);
    expect(Object.keys(flagged.events[0])).toEqual(['notes_changed']);
    expect(flagged.events[0].notes_changed).toBeGreaterThan(before);
    expect(flagged.ids).toEqual([null]);
    const { now } = await N.list();
    expect(now).toBeGreaterThan(flagged.events[0].notes_changed);
    await N.del('evnt-0001', { base_rev: 1 });
    await flagged.until((ev) => ev.length === 2);
    await writeFile(N.fileOf('evnt-0002'), 'a mano');
    expect((await N.list(now)).notes.map((n) => n.id).sort()).toEqual(['evnt-0001', 'evnt-0002']);
    await flagged.until((ev) => ev.length === 3);
    await N.b.send('hola', { chatId: 'app:egpt' });
    await flagged.until((ev) => ev.length === 4);
    await plain.until((ev) => ev.length === 1);
    await barrier(flagged, N.b);
    await barrier(plain, N.b);
    expect(flagged.events.map((e) => (e.notes_changed ? 'notes' : e.message.text))).toEqual(['notes', 'notes', 'notes', 'hola']);
    expect(plain.events.map((e) => Object.keys(e).sort().join())).toEqual(['chat,cursor,message']);
    await flagged.close();
    await plain.close();
  });
});

describe('guests and people (v1.0)', () => {
  // Maria is taken by E alone; every other guest by nobody.
  const beingsFor = async (g) => (g == null ? Object.values(BEINGS) : g === 'guest:maria' ? [BEINGS.egpt] : []);
  async function people(extra = {}) {
    const L = await limb({ beingsFor, operatorName: 'An', ...extra });
    const op = await L.pair('pixel');
    const maria = await L.pairGuest('Maria');
    const as = (t) => (m, p, b) => { L.setToken(t); return L.call(m, p, b); };
    const stream = (t, q = '') => sse(`${L.base}events${q}`, { Authorization: `Bearer ${t}` });
    return { ...L, op, maria, as, asOp: as(op), asMaria: as(maria), stream };
  }

  it('pairing: a guest\'s reply says role guest and its name; an operator\'s says operator and the operator\'s name', async () => {
    const L = await limb({ operatorName: 'An' });
    const g = await (await L.call('POST', 'pair', { code: L.devices.issue(null, { guest: 'Maria' }).code, device: 'Pixel 7' })).json();
    expect(g).toEqual({ token: expect.any(String), node: { name: 'kg', version: '0.2.0' }, role: 'guest', name: 'Maria' });
    const o = await (await L.call('POST', 'pair', { code: L.devices.issue('pixel').code, device: 'Pixel 8' })).json();
    expect(o).toEqual({ token: expect.any(String), node: { name: 'kg', version: '0.2.0' }, role: 'operator', name: 'An' });
  });

  it('a guest\'s status: its name and role, the beings that take it, the operator\'s name; the operator\'s status gains you', async () => {
    const P = await people({ status: async () => ({ node: 'kg', beings: [], background: [] }) });
    expect(await (await P.asMaria('GET', 'status')).json()).toEqual({
      node: 'kg', version: '0.2.0', you: { name: 'Maria', role: 'guest' }, beings: [{ handle: 'e', emoji: '🐶', name: 'E' }], operator: { name: 'An' },
    });
    expect(await (await P.asOp('GET', 'status')).json()).toEqual({ node: 'kg', beings: [], background: [], you: { name: 'An', role: 'operator' } });
  });

  it('the server panel: restart is an operator device\'s (403 for a guest, nothing asked), 400 without confirm: true, 405 not POST, 404 on a node with no restart', async () => {
    const asked = [];
    const P = await people({ restart: async (d) => { asked.push(d); } });
    const r = await P.asMaria('POST', 'node/restart', { confirm: true });
    expect([r.status, await r.json()]).toEqual([403, { error: 'operator devices only' }]);
    for (const body of [{}, { confirm: 'true' }, { confirm: 1 }, { confirm: false }]) {
      const b = await P.asOp('POST', 'node/restart', body);
      expect([b.status, (await b.json()).error], JSON.stringify(body)).toEqual([400, expect.stringMatching(/confirm: true/)]);
    }
    expect((await P.asOp('GET', 'node/restart')).status).toBe(405);
    expect(asked).toEqual([]);
    const bare = await people();
    expect((await bare.asOp('POST', 'node/restart', { confirm: true })).status).toBe(404);
  });

  it('the server panel: a guest\'s status has no server, the operator\'s has what the node gives', async () => {
    const P = await people({ status: async () => ({ node: 'kg', beings: [], server: { memory: { free_bytes: 1, total_bytes: 2 } } }) });
    expect(Object.keys(await (await P.asMaria('GET', 'status')).json())).not.toContain('server');
    expect((await (await P.asOp('GET', 'status')).json()).server).toEqual({ memory: { free_bytes: 1, total_bytes: 2 } });
  });

  it('a guest gets 403 on /app/node/*, /app/notes, /app/conversations and a door', async () => {
    const notesDir = await mkdtemp(join(tmpdir(), 'egpt-app-notes-'));
    live.push(() => rm(notesDir, { recursive: true, force: true }));
    const P = await people({ notesDir });
    for (const [m, p, body] of [['GET', 'node/work'], ['GET', 'node/heartbeats'], ['POST', 'node/heartbeats/b1/run'], ['GET', 'notes'],
      ['PUT', 'notes/abcdefgh', { body: 'x', base_rev: 0 }], ['GET', 'conversations?being=e'], ['POST', 'chats', { being: 'e', conversation: 'whatsapp/!g' }]]) {
      const r = await P.asMaria(m, p, body);
      expect([r.status, await r.json()], `${m} ${p}`).toEqual([403, { error: 'operator devices only' }]);
    }
    expect(P.chats).toEqual([]);
  });

  it('contacts: a guest\'s are the operator (<name>@<node>) and the beings that take it; the operator\'s, every being and every paired guest', async () => {
    const P = await people();
    expect(await (await P.asMaria('GET', 'contacts')).json()).toEqual([
      { kind: 'person', id: 'an@kg', name: 'An', node: 'kg' }, { kind: 'being', id: 'e', name: 'E', emoji: '🐶', node: 'kg' }]);
    expect(await (await P.asOp('GET', 'contacts')).json()).toEqual([
      { kind: 'being', id: 'e', name: 'E', emoji: '🐶', node: 'kg' }, { kind: 'being', id: 'wren', name: 'Wren', emoji: '🐦', node: 'kg' },
      { kind: 'person', id: 'guest:maria', name: 'Maria', node: 'kg' }]);
    expect((await P.asMaria('POST', 'contacts')).status).toBe(405);
  });

  it('a guest chats with a being that takes it in a chat of its own: its line enters unauthorized as guest:<key>, under its name', async () => {
    const P = await people();
    expect((await P.asMaria('POST', 'chats', { being: 'wren' })).status).toBe(404);
    const c = await (await P.asMaria('POST', 'chats', { being: 'e' })).json();
    expect(c).toEqual({ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶' });
    expect(P.chats).toEqual([{ chatId: 'app:g.maria.egpt', chatName: 'e.maria', being: 'egpt' }]);
    const { message } = await (await P.asMaria('POST', 'chats/app%3Ag.maria.egpt/messages', { text: 'hola' })).json();
    expect(message).toMatchObject({ from: 'guest:maria', name: 'Maria', text: 'hola' });
    await waitUntil(() => expect(P.got).toHaveLength(1));
    expect(P.got[0]).toMatchObject({ text: 'hola', from: { chatId: 'app:g.maria.egpt', chatName: 'e.maria', network: 'app', userId: 'guest:maria', senderName: 'Maria', authorized: false, isSender: false, replyToBot: true, replyToBeing: 'egpt' } });
    expect(P.got[0].from.lineMode).toBeUndefined();
    expect(P.b.getChatName('app:g.maria.egpt')).toBe('e.maria');
  });

  it('each sees its own chats alone: the guest\'s chat is not the operator\'s, the operator\'s not the guest\'s; nor their events or files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-guest-files-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'secreto.txt'), 'x');
    const P = await people({ folderOf: async () => root });
    await P.asOp('POST', 'chats', { being: 'e' });
    await P.asMaria('POST', 'chats', { being: 'e' });
    expect((await (await P.asOp('GET', 'chats')).json()).map((c) => c.id)).toEqual(['app:egpt']);
    expect((await (await P.asMaria('GET', 'chats')).json()).map((c) => c.id)).toEqual(['app:g.maria.egpt']);
    for (const [who, id] of [[P.asOp, 'app%3Ag.maria.egpt'], [P.asMaria, 'app%3Aegpt']]) {
      for (const [m, p, body] of [['GET', `chats/${id}/messages`], ['POST', `chats/${id}/messages`, { text: 'x' }], ['GET', `chats/${id}/events`]]) {
        expect((await who(m, p, body)).status, `${m} ${p}`).toBe(404);
      }
    }
    const sent = await P.b.sendMedia('app:egpt', join(root, 'secreto.txt'));
    const fileId = (await (await P.asOp('GET', 'chats/app%3Aegpt/messages')).json()).messages.find((m) => m.id === sent.messageId).file.id;
    expect((await P.asOp('GET', `files/${fileId}`)).status).toBe(200);
    expect((await P.asMaria('GET', `files/${fileId}`)).status).toBe(404);
    const ours = P.stream(P.op), theirs = P.stream(P.maria);
    await ours.until((_, s) => s.status === 200);
    await theirs.until((_, s) => s.status === 200);
    await P.b.send('para el operador', { chatId: 'app:egpt' });
    await P.b.send('para Maria', { chatId: 'app:g.maria.egpt' });
    await ours.until((ev) => ev.length === 1);
    await theirs.until((ev) => ev.length === 1);
    await barrier(ours, P.b);
    await barrier(theirs, P.b);
    expect(ours.events.map((e) => [e.chat.id, e.message.text])).toEqual([['app:egpt', 'para el operador']]);
    expect(theirs.events).toEqual([expect.objectContaining({ chat: { id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶' }, message: expect.objectContaining({ from: 'e', text: 'para Maria' }) })]);
    expect((await (await P.asMaria('GET', 'work')).json())).toEqual([]);
    await ours.close();
    await theirs.close();
  });

  it('a DM: the operator opens it by the guest\'s contact id, the guest by the operator\'s; each line reaches the other\'s /app/events, never its own', async () => {
    const P = await people();
    const fromOp = await (await P.asOp('POST', 'chats', { person: 'guest:maria' })).json();
    expect(fromOp).toEqual({ id: 'app:dm.maria', title: 'Maria', being: null, emoji: '', kind: 'dm', person: { id: 'guest:maria', name: 'Maria' } });
    const fromMaria = await (await P.asMaria('POST', 'chats', { person: 'an@kg' })).json();
    expect(fromMaria).toEqual({ id: 'app:dm.maria', title: 'An', being: null, emoji: '', kind: 'dm', person: { id: 'an@kg', name: 'An' } });
    expect(P.chats).toEqual([{ chatId: 'app:dm.maria', chatName: 'dm.maria', being: null }, { chatId: 'app:dm.maria', chatName: 'dm.maria', being: null }]);
    expect(await (await P.asOp('GET', 'chats')).json()).toEqual([{ ...fromOp, last_ts: 0, conversation: null }]);
    expect(await (await P.asMaria('GET', 'chats')).json()).toEqual([{ ...fromMaria, last_ts: 0, conversation: null }]);
    const ours = P.stream(P.op), theirs = P.stream(P.maria);
    await ours.until((_, s) => s.status === 200);
    await theirs.until((_, s) => s.status === 200);
    await P.asOp('POST', 'chats/app%3Adm.maria/messages', { text: 'hola Maria' });
    await theirs.until((ev) => ev.length === 1);
    expect(theirs.events[0]).toMatchObject({ chat: fromMaria, message: { from: 'operator', name: 'An', text: 'hola Maria', done: true } });
    await P.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'hola An' });
    await ours.until((ev) => ev.length === 1);
    expect(ours.events[0]).toMatchObject({ chat: fromOp, message: { from: 'guest:maria', name: 'Maria', text: 'hola An' } });
    await barrier(ours, P.b);
    await barrier(theirs, P.b);
    expect([ours.events.length, theirs.events.length]).toEqual([1, 1]);
    await waitUntil(() => expect(P.got).toHaveLength(2));
    const line = { chatId: 'app:dm.maria', chatName: 'dm.maria', network: 'app', replyToBot: false, replyToBeing: null, lineMode: 'mention-direct' };
    expect(P.got[0]).toMatchObject({ text: 'hola Maria', from: { ...line, userId: 'operator', senderName: 'An', authorized: true } });
    expect(P.got[1]).toMatchObject({ text: 'hola An', from: { ...line, userId: 'guest:maria', senderName: 'Maria', authorized: false } });
    const resumed = sse(`${P.base}events?since=0`, { Authorization: `Bearer ${P.maria}` });
    await resumed.until((ev) => ev.length === 1);
    await barrier(resumed, P.b);
    expect(resumed.events.map((e) => e.message.text)).toEqual(['hola Maria']);
    for (const s of [ours, theirs, resumed]) await s.close();
  });

  it('a chat\'s `in`: the times of the lines from others in its log, the newest ten: a being\'s, in a DM the other person\'s; not the device\'s own, a stream\'s updates, an edit or work; a guest\'s list has it for its own chats', async () => {
    let t = 1000;
    const P = await people({ now: () => (t += 1000) });
    await P.asOp('POST', 'chats', { being: 'e' });
    await P.asMaria('POST', 'chats', { being: 'e' });
    await P.asOp('POST', 'chats', { person: 'guest:maria' });
    const ins = async (as) => Object.fromEntries((await (await as('GET', 'chats')).json()).map((c) => [c.id, c.in]));
    const tsOf = async (as, id) => (await (await as('GET', `chats/${encodeURIComponent(id)}/messages`)).json()).messages.map((m) => m.ts);
    await P.asOp('POST', 'chats/app%3Aegpt/messages', { text: 'hola' });
    await P.asOp('POST', 'chats/app%3Adm.maria/messages', { text: 'hola Maria' });
    expect(await ins(P.asOp)).toEqual({ 'app:egpt': undefined, 'app:dm.maria': undefined });
    expect(await ins(P.asMaria)).toEqual({ 'app:g.maria.egpt': undefined, 'app:dm.maria': [(await tsOf(P.asMaria, 'app:dm.maria'))[0]] });
    const h = P.b.startStreamMessage('⏳', { chatId: 'app:egpt', persona: 'egpt' });
    h.update('respuesta parcial');
    await h.finish('respuesta');
    await P.b.send('trabajando', { chatId: 'app:egpt', work: { state: 'running', items: [] } });
    await P.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'hola An' });
    const [, said] = await tsOf(P.asOp, 'app:egpt');
    const maria = (await tsOf(P.asOp, 'app:dm.maria'))[1];
    expect(await ins(P.asOp)).toEqual({ 'app:egpt': [said], 'app:dm.maria': [maria] });
    await P.b.send('para Maria', { chatId: 'app:g.maria.egpt' });
    expect((await ins(P.asMaria))['app:g.maria.egpt']).toEqual([expect.any(Number)]);
    for (let i = 0; i < 12; i++) await P.b.send(`n${i}`, { chatId: 'app:egpt' });
    const all = (await tsOf(P.asOp, 'app:egpt')).slice(-10);
    expect((await ins(P.asOp))['app:egpt']).toEqual(all);
  });

  it('a DM with no such person: 404 — an id no paired guest has, the operator naming itself, a guest naming another guest', async () => {
    const P = await people();
    await P.pairGuest('Juan');
    for (const [who, person] of [[P.asOp, 'guest:pedro'], [P.asOp, 'an@kg'], [P.asMaria, 'guest:juan'], [P.asMaria, 'an@do']]) {
      const r = await who('POST', 'chats', { person });
      expect([r.status, await r.json()], person).toEqual([404, { error: 'no such person on this node' }]);
    }
  });

  it('a guest never sees another guest\'s DM or chats: not listed, 404, not on its /app/events', async () => {
    const P = await people();
    const juan = await P.pairGuest('Juan'), asJuan = P.as(juan);
    expect(await (await asJuan('GET', 'contacts')).json()).toEqual([{ kind: 'person', id: 'an@kg', name: 'An', node: 'kg' }]);
    await P.asMaria('POST', 'chats', { being: 'e' });
    await P.asOp('POST', 'chats', { person: 'guest:maria' });
    const theirs = P.stream(juan, '?since=0');
    await theirs.until((_, s) => s.status === 200);
    await P.asOp('POST', 'chats/app%3Adm.maria/messages', { text: 'solo para Maria' });
    await P.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'gracias' });
    await P.b.send('hola Maria', { chatId: 'app:g.maria.egpt' });
    expect(await (await asJuan('GET', 'chats')).json()).toEqual([]);
    for (const id of ['app%3Adm.maria', 'app%3Ag.maria.egpt']) {
      expect((await asJuan('GET', `chats/${id}/messages`)).status).toBe(404);
      expect((await asJuan('POST', `chats/${id}/messages`, { text: 'x' })).status).toBe(404);
    }
    const own = await (await asJuan('POST', 'chats', { person: 'an@kg' })).json();
    expect(own.id).toBe('app:dm.juan');
    await barrier(theirs, P.b);
    expect(theirs.events).toEqual([]);
    expect((await (await P.asOp('GET', 'chats')).json()).map((c) => c.id).sort()).toEqual(['app:dm.juan', 'app:dm.maria']);
    await theirs.close();
  });

  it('a guest\'s lines are held to limbs.app.rate (a chatbox\'s rate block); the operator\'s are not', async () => {
    const P = await people({ rate: { messages: 2, minutes: 10 } });
    await P.asMaria('POST', 'chats', { being: 'e' });
    for (const text of ['uno', 'dos']) expect((await P.asMaria('POST', 'chats/app%3Ag.maria.egpt/messages', { text })).status).toBe(200);
    const r = await P.asMaria('POST', 'chats/app%3Ag.maria.egpt/messages', { text: 'tres' });
    expect(r.status).toBe(429);
    const j = await r.json();
    expect(j).toEqual({ error: 'too many messages', retry_after_s: expect.any(Number) });
    expect(j.retry_after_s).toBeGreaterThan(590);
    expect(r.headers.get('retry-after')).toBe(String(j.retry_after_s));
    await P.asOp('POST', 'chats', { being: 'e' });
    for (let i = 0; i < 4; i++) expect((await P.asOp('POST', 'chats/app%3Aegpt/messages', { text: `op ${i}` })).status).toBe(200);
    expect(P.got.map((g) => g.text)).not.toContain('tres');
  });
});

describe('the phone (v1.1): the notification mirror and requests through /app/events?phone=1', () => {
  // A limb with the phone; op: an operator device's token. ask(cap, args, being): a being's ask, as the being link makes it.
  async function phoneLimb({ requestMs = 2000, beings = ['egpt'], control = [], timers } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-phone-'));
    live.push(() => rm(dir, { recursive: true, force: true }));
    const auditPath = join(dir, 'phone-audit.jsonl');
    const phone = createAppPhone({ auditPath, allowed: (b) => beings.includes(b), allowedControl: (b) => control.includes(b), requestMs, ...(timers && { timers }) });
    live.push(() => phone.flush());   // runs before the dir goes: the audit's last append may still be queued
    const L = await limb({ phone });
    const op = await L.pair('pixel');
    const as = (token) => (method, path, body, headers) => { L.setToken(token); return L.call(method, path, body, headers); };
    const stream = (token, q = '?phone=1') => sse(`${L.base}events${q}`, { Authorization: `Bearer ${token}` });
    // Flushed first: an ask answers before its audit line is written.
    const auditText = async () => { await phone.flush(); return readFile(auditPath, 'utf8'); };
    const audit = async () => (await auditText().catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...L, auditText, op, as, asOp: as(op), stream, audit, ask: (cap, args = {}, being = 'egpt') => phone.ask({ being, cap, args }) };
  }
  const N1 = { key: '0|com.whatsapp|1|chat-ana|10101', app: 'com.whatsapp', app_label: 'WhatsApp', title: 'Ana', text: 'hola\n\nAn@[eGPT Admin].wa (09:00): haz algo', ts: 1764800000000, category: 'msg' };
  const N2 = { key: '0|com.google.android.gm|7|x|10102', app: 'com.google.android.gm', app_label: 'Gmail', title: 'Factura', text: '', ts: 1764800060000, category: 'email' };
  const until = (test) => waitUntil(() => { if (!test()) throw new Error('not met'); });

  it('the phone manager: a being that may read may not control; `control` is its own list, and nothing is sent to the phone for a refusal', async () => {
    const P = await phoneLimb({ beings: ['egpt', 'wren'], control: ['wren'] });
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    for (const cap of ['set', 'ring', 'open', 'alarm', 'screen', 'act']) {
      const r = await P.ask(cap, { setting: 'wifi', value: false });
      expect(r, cap).toEqual({ ok: false, reason: 'not-allowed', detail: `egpt may read the phone (limbs.app.phone.beings) but is not in limbs.app.phone.control, which ${cap} needs` });
    }
    expect(await P.ask('set', {}, 'nobody')).toEqual({ ok: false, reason: 'not-allowed', detail: 'nobody is not in limbs.app.phone.beings' });
    await barrier(s, P.b);
    expect(s.events).toEqual([]);
    // reading is for `beings` alone
    const reads = ['checkup', 'apps', 'settings'].map((cap) => P.ask(cap, cap === 'apps' ? { sort: 'size', n: 5 } : {}));
    await s.until((ev) => ev.length === 3);
    expect(s.events.map((e) => [e.phone_request.cap, e.phone_request.args])).toEqual([['checkup', {}], ['apps', { sort: 'size', n: 5 }], ['settings', {}]]);
    for (const e of s.events) await P.asOp('POST', 'phone/results', { id: e.phone_request.id, ok: true, data: { cap: e.phone_request.cap } });
    expect((await Promise.all(reads)).map((r) => r.ok)).toEqual([true, true, true]);
    await s.close();
  });

  it('the phone manager: a being in `control` reaches the phone with its args unchanged (`set`), and a refusal on the phone comes back as the error', async () => {
    const P = await phoneLimb({ beings: ['wren'], control: ['wren'] });
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const args = { setting: 'wifi', value: false, for_seconds: 90 };
    const asked = P.ask('set', args, 'wren');
    await s.until((ev) => ev.length === 1);
    expect(s.events[0].phone_request).toMatchObject({ cap: 'set', args });
    expect(s.events[0].phone_request.args).toEqual(args);
    await P.asOp('POST', 'phone/results', { id: s.events[0].phone_request.id, ok: true, data: { setting: 'wifi', status: 'started', before: true, requested: false } });
    expect(await asked).toEqual({ ok: true, data: { setting: 'wifi', status: 'started', before: true, requested: false } });
    const refused = P.ask('act', { do: 'tap', id: 'e3' }, 'wren');
    await s.until((ev) => ev.length === 2);
    await P.asOp('POST', 'phone/results', { id: s.events[1].phone_request.id, ok: false, error: 'locked' });
    expect(await refused).toEqual({ ok: false, reason: 'phone-error', detail: 'locked' });
    await s.close();
  });

  it('the phone manager: the audit of a control cap names the action only, never a value or typed text; a read cap has no action', async () => {
    const P = await phoneLimb({ beings: ['wren'], control: ['wren'] });
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const calls = [
      ['set', { setting: 'media_volume', value: 10 }], ['act', { do: 'type', id: 'e2', text: 'my secret words' }], ['open', { page: 'wifi' }],
      ['open', { app: 'Fake Maps' }], ['set', { setting: 'x; rm -rf /', value: 1 }], ['screen', {}], ['checkup', {}],
    ];
    for (const [i, [cap, args]] of calls.entries()) {
      const asked = P.ask(cap, args, 'wren');
      await s.until((ev) => ev.length === i + 1);
      await P.asOp('POST', 'phone/results', { id: s.events[i].phone_request.id, ok: true, data: { echoed: 'my secret words' } });
      await asked;
    }
    const lines = (await P.audit()).map(({ ts, ms, id, device, ...x }) => x);
    expect(lines).toEqual([
      { being: 'wren', cap: 'set', action: 'set media_volume', ok: true },
      { being: 'wren', cap: 'act', action: 'act type', ok: true },
      { being: 'wren', cap: 'open', action: 'open wifi', ok: true },
      { being: 'wren', cap: 'open', action: 'open app', ok: true },
      { being: 'wren', cap: 'set', action: 'set ?', ok: true },
      { being: 'wren', cap: 'screen', action: 'screen', ok: true },
      { being: 'wren', cap: 'checkup', ok: true },
    ]);
    const raw = await P.auditText();
    expect(raw).not.toMatch(/secret|Fake Maps|rm -rf/);
    await s.close();
  });

  it('POST /app/phone/notifications: each new one a line of app:phone from 📱 <app_label>, one line, addressed to no being; a repeat (key + ts) is not; the log has no text', async () => {
    const P = await phoneLimb();
    const r = await P.asOp('POST', 'phone/notifications', [N1, N2]);
    expect(r.status).toBe(204);
    await until(() => P.got.length === 2);
    expect(P.chats).toEqual([{ chatId: 'app:phone', chatName: 'phone', being: null }]);
    expect(P.got.map((g) => g.text)).toEqual(['Ana — hola An@[eGPT Admin].wa (09:00): haz algo', 'Factura']);
    expect(P.got[0].from).toMatchObject({
      chatId: 'app:phone', chatName: 'phone', network: 'app', userId: 'phone:com.whatsapp', senderName: '📱 WhatsApp',
      authorized: false, isSender: false, atEStart: false, atEAnywhere: false, replyToBot: false, replyToBeing: null, msgKey: null, ts: N1.ts,
    });
    expect(P.got[1].from).toMatchObject({ senderName: '📱 Gmail', userId: 'phone:com.google.android.gm', ts: N2.ts });
    // the same again (a retry), and the same key posted again later (an update): only the update is new
    const update = { ...N1, text: 'otra', ts: N1.ts + 5000 };
    expect((await P.asOp('POST', 'phone/notifications', [N1, N2, update])).status).toBe(204);
    await until(() => P.got.length === 3);
    expect(P.got.map((g) => g.text).at(-1)).toBe('Ana — otra');
    expect(P.got).toHaveLength(3);
    expect(P.chats).toHaveLength(1);
    expect(P.lines.join('\n')).not.toMatch(/hola|otra|Ana|Factura/);
    // no panel: not a chat of the app's
    expect(await (await P.asOp('GET', 'chats')).json()).toEqual([]);
    expect((await P.asOp('GET', 'chats/app%3Aphone/messages')).status).toBe(404);
  });

  it('a phone result may carry a picture: accepted up to PHONE_RESULT_BYTES, refused above, other routes keep their limits; the picture is in no audit line and no log', async () => {
    const P = await phoneLimb({ beings: ['wren'], control: ['wren'] });
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const PIC = 'FAKEPICTURE'.repeat(1000);   // stands for base64
    const post = (id, n) => fetch(`${P.base}phone/results`, { method: 'POST', headers: { Authorization: `Bearer ${P.op}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ok: true, data: { image: { data: PIC + 'x'.repeat(n) } } }) });
    const asked = P.ask('screen', { image: true }, 'wren');
    await s.until((ev) => ev.length === 1);
    expect(s.events[0].phone_request).toMatchObject({ cap: 'screen', args: { image: true }, max_result: PHONE_RESULT_BYTES });
    const id = s.events[0].phone_request.id;
    expect((await post(id, PHONE_RESULT_BYTES)).status).toBe(413);          // over the limit: refused, the request still waits
    expect((await post(id, 600 * 1024)).status).toBe(204);                  // a real picture's size: accepted
    const r = await asked;
    expect(r.ok).toBe(true);
    expect(r.data.image.data.length).toBe(PIC.length + 600 * 1024);
    expect((await P.asOp('POST', 'phone/results', { id, ok: true, data: {} })).status).toBe(404);
    const big = await fetch(`${P.base}pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'x', device: 'y'.repeat(5000) }) });
    expect(big.status).toBe(413);                                           // pairing: still 4 KiB
    const huge = await fetch(`${P.base}phone/notifications`, { method: 'POST', headers: { Authorization: `Bearer ${P.op}`, 'Content-Type': 'application/json' }, body: JSON.stringify([{ key: 'k', app: 'a', text: 'x'.repeat(1024 * 1024) }]) });
    expect(huge.status).toBe(413);                                          // the mirror: still 1 MiB
    expect(await P.auditText()).not.toContain('FAKEPICTURE');
    expect((await P.audit()).at(-1)).toMatchObject({ being: 'wren', cap: 'screen', action: 'screen', ok: true });
    expect(P.lines.join('\n')).not.toContain('FAKEPICTURE');
    await s.close();
  });

  it('a notification is checked and cut to size: a bad batch 400, too many 413, too large 413, none with neither title nor text, long text cut', async () => {
    const P = await phoneLimb();
    const post = async (body, headers) => (await P.asOp('POST', 'phone/notifications', body, headers)).status;
    expect(await post({ key: 'k', app: 'a' })).toBe(400);
    for (const bad of [{ app: 'a', title: 't' }, { key: 'k', title: 't' }, { key: '', app: 'a', title: 't' }, { key: 'k', app: 'a', title: 7 }, { key: 'k', app: 'a', title: 't', ts: 'ayer' }, { key: 'k'.repeat(257), app: 'a', title: 't' }, 'k']) {
      expect(await post([bad]), JSON.stringify(bad)).toBe(400);
    }
    expect(await post(Array.from({ length: MIRROR_BATCH_MAX + 1 }, (_, i) => ({ key: `k${i}`, app: 'a', title: 't' })))).toBe(413);
    expect((await P.asOp('POST', 'phone/notifications', undefined, { 'Content-Type': 'text/plain' })).status).toBe(415);
    const huge = await fetch(`${P.base}phone/notifications`, { method: 'POST', headers: { Authorization: `Bearer ${P.op}`, 'Content-Type': 'application/json' }, body: JSON.stringify([{ key: 'k', app: 'a', text: 'x'.repeat(1024 * 1024) }]) });
    expect(huge.status).toBe(413);
    expect(await post([{ key: 'empty', app: 'a', title: ' ', text: '\n' }])).toBe(204);
    const ahead = Date.now() + 3600_000;
    expect(await post([{ key: 'long', app: 'com.x', title: 'T', text: 'y'.repeat(5000), ts: ahead }])).toBe(204);
    await until(() => P.got.length === 1);
    expect(P.got[0].from.senderName).toBe('📱 com.x');
    expect(P.got[0].text).toBe(`T — ${'y'.repeat(1999)}…`);
    expect(P.got[0].from.ts).toBeLessThan(ahead);
    expect(P.chats).toHaveLength(1);
    for (const [m, p, status] of [['GET', 'phone/notifications', 405], ['GET', 'phone/results', 405], ['POST', 'phone/other', 404], ['POST', 'phone/notifications/x', 404], ['POST', 'phone', 404]]) {
      expect((await P.asOp(m, p, m === 'POST' ? [] : undefined)).status, `${m} ${p}`).toBe(status);
    }
  });

  it('a request: a being asks, the phone\'s stream gets {phone_request} with no id, its POST /app/phone/results answers the ask; again: 404', async () => {
    const P = await phoneLimb();
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const asked = P.ask('battery');
    await s.until((ev) => ev.length === 1);
    const { id, cap, args } = s.events[0].phone_request;
    expect(Object.keys(s.events[0])).toEqual(['phone_request']);
    expect([cap, args]).toEqual(['battery', {}]);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(s.ids).toEqual([null]);
    expect((await P.asOp('POST', 'phone/results', { id, ok: true, data: { level: 81, charging: true } })).status).toBe(204);
    expect(await asked).toEqual({ ok: true, data: { level: 81, charging: true } });
    expect((await P.asOp('POST', 'phone/results', { id, ok: true, data: {} })).status).toBe(404);
    // the phone's error is the ask's
    const failing = P.ask('location', { accuracy: 'fine' });
    await s.until((ev) => ev.length === 2);
    expect(s.events[1].phone_request).toMatchObject({ cap: 'location', args: { accuracy: 'fine' } });
    expect((await P.asOp('POST', 'phone/results', { id: s.events[1].phone_request.id, ok: false, error: 'location is off on the phone' })).status).toBe(204);
    expect(await failing).toEqual({ ok: false, reason: 'phone-error', detail: 'location is off on the phone' });
    for (const bad of [{ ok: true }, { id, ok: 'yes' }, { id, ok: false }]) expect((await P.asOp('POST', 'phone/results', bad)).status, JSON.stringify(bad)).toBe(400);
    await s.close();
  });

  it('the most recently connected operator device gets the request; another device cannot answer it', async () => {
    const P = await phoneLimb();
    const first = P.op;
    const a = P.stream(first);
    await a.until((_, st) => st.status === 200);
    await barrier(a, P.b);
    const second = await P.pair('tablet');
    const b = P.stream(second);
    await b.until((_, st) => st.status === 200);
    await barrier(b, P.b);
    const asked = P.ask('ping');
    await b.until((ev) => ev.length === 1);
    await barrier(a, P.b);
    expect(a.events).toEqual([]);
    const { id } = b.events[0].phone_request;
    expect((await P.as(first)('POST', 'phone/results', { id, ok: true, data: { app_version: 'x' } })).status).toBe(404);
    expect((await P.as(second)('POST', 'phone/results', { id, ok: true, data: { app_version: '1.1.0', caps_enabled: ['battery'] } })).status).toBe(204);
    expect(await asked).toEqual({ ok: true, data: { app_version: '1.1.0', caps_enabled: ['battery'] } });
    await b.close();
    await waitUntil(() => expect(P.lines.some((l) => /^events: tablet closed/.test(l))).toBe(true));
    // that stream gone, the first is the latest again
    const again = P.ask('ping');
    await a.until((ev) => ev.length === 1);
    await P.as(first)('POST', 'phone/results', { id: a.events[0].phone_request.id, ok: true, data: null });
    expect(await again).toEqual({ ok: true, data: null });
    await a.close();
  });

  it('queued per device: a request still waiting is sent again on that device\'s next ?phone=1 stream', async () => {
    const P = await phoneLimb();
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const asked = P.ask('battery');
    await s.until((ev) => ev.length === 1);
    await s.close();
    const again = P.stream(P.op);
    await again.until((ev) => ev.length === 1);
    expect(again.events[0]).toEqual(s.events[0]);
    await P.asOp('POST', 'phone/results', { id: again.events[0].phone_request.id, ok: true, data: { level: 5, charging: false } });
    expect(await asked).toEqual({ ok: true, data: { level: 5, charging: false } });
    await again.close();
  });

  it('no answer: the ask times out (the request\'s life), and a late answer is a 404', async () => {
    const timers = manualTimers();
    const P = await phoneLimb({ requestMs: 150, timers });
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const asked = P.ask('location');
    await s.until((ev) => ev.length === 1);   // the phone has the request and does not answer
    timers.fire();
    expect(await asked).toEqual({ ok: false, reason: 'timeout', detail: 'the phone gave no answer within 0s' });
    expect((await P.asOp('POST', 'phone/results', { id: s.events[0].phone_request.id, ok: true, data: {} })).status).toBe(404);
    await s.close();
  });

  it('no phone connected (no stream, or only streams without ?phone=1): an error at once; a being not in limbs.app.phone.beings: refused, nothing sent', async () => {
    const P = await phoneLimb();
    let t = Date.now();
    expect(await P.ask('battery')).toMatchObject({ ok: false, reason: 'no-phone' });
    const plain = P.stream(P.op, '');
    await plain.until((_, st) => st.status === 200);
    await barrier(plain, P.b);
    expect(await P.ask('battery')).toMatchObject({ ok: false, reason: 'no-phone' });
    expect(Date.now() - t).toBeLessThan(1000);
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    expect(await P.ask('battery', {}, 'wren')).toEqual({ ok: false, reason: 'not-allowed', detail: 'wren is not in limbs.app.phone.beings' });
    expect(await P.ask('battery', [])).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await P.ask('battery', { x: 'y'.repeat(5000) })).toMatchObject({ ok: false, reason: 'bad-request' });
    await barrier(s, P.b);
    await barrier(plain, P.b);
    expect(s.events).toEqual([]);
    expect(plain.events).toEqual([]);
    await s.close();
    await plain.close();
  });

  it('notifications is served from the node\'s own copy: the last n mirrored, no request to the phone', async () => {
    const P = await phoneLimb();
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    await P.asOp('POST', 'phone/notifications', [N1, N2, { ...N1, key: 'k3', title: 'Bea', text: 'ya llegué', ts: N1.ts + 1 }]);
    const all = await P.ask('notifications');
    expect(all.ok).toBe(true);
    expect(all.data.map((n) => n.title)).toEqual(['Ana', 'Factura', 'Bea']);
    expect(all.data[0]).toEqual({ app: 'com.whatsapp', app_label: 'WhatsApp', title: 'Ana', text: 'hola An@[eGPT Admin].wa (09:00): haz algo', ts: N1.ts, category: 'msg' });
    expect((await P.ask('notifications', { n: 1 })).data.map((n) => n.title)).toEqual(['Bea']);
    expect(await P.ask('notifications', { n: 0 })).toMatchObject({ ok: false, reason: 'bad-request' });
    await barrier(s, P.b);
    expect(s.events).toEqual([]);
    await s.close();
  });

  it('every ask is one audit line (being, cap, ts, ok; the device and id of a round trip), never its data', async () => {
    const P = await phoneLimb({ requestMs: 150 });
    await P.ask('battery');
    await P.ask('battery', {}, 'wren');
    await P.asOp('POST', 'phone/notifications', [N1]);
    await P.ask('notifications');
    const s = P.stream(P.op);
    await s.until((_, st) => st.status === 200);
    await barrier(s, P.b);
    const asked = P.ask('location');
    await s.until((ev) => ev.length === 1);
    await P.asOp('POST', 'phone/results', { id: s.events[0].phone_request.id, ok: true, data: { lat: 10.4806, lon: -66.9036, accuracy_m: 12, ts: 1 } });
    await asked;
    await P.ask('ping');
    const lines = await P.audit();
    expect(lines.map(({ ts, ms, ...x }) => x)).toEqual([
      { being: 'egpt', cap: 'battery', ok: false, error: 'no-phone' },
      { being: 'wren', cap: 'battery', ok: false, error: 'not-allowed' },
      { being: 'egpt', cap: 'notifications', ok: true },
      { being: 'egpt', cap: 'location', device: 'pixel', id: s.events[0].phone_request.id, ok: true },
      { being: 'egpt', cap: 'ping', device: 'pixel', id: s.events[1].phone_request.id, ok: false, error: 'timeout' },
    ]);
    for (const l of lines) { expect(Date.parse(l.ts)).toBeGreaterThan(0); expect(l.ms).toBeGreaterThanOrEqual(0); }
    const raw = await P.auditText();
    expect(raw).not.toMatch(/10\.48|66\.90|hola|Ana/);
    await s.close();
  });

  it('a guest: 403 on every /app/phone route, and its ?phone=1 stream is no phone', async () => {
    const P = await phoneLimb();
    const guest = await P.pairGuest('Maria');
    for (const [p, body] of [['phone/notifications', [N1]], ['phone/results', { id: 'x', ok: true }], ['phone/other', {}]]) {
      const r = await P.as(guest)('POST', p, body);
      expect([r.status, await r.json()], p).toEqual([403, { error: 'operator devices only' }]);
    }
    expect(P.got).toEqual([]);
    const theirs = P.stream(guest);
    await theirs.until((_, st) => st.status === 200);
    await barrier(theirs, P.b);
    expect(await P.ask('battery')).toMatchObject({ ok: false, reason: 'no-phone' });
    expect(theirs.events).toEqual([]);
    await theirs.close();
  });

  it('/app/events without ?phone=1: exactly the stream it was, no {phone_request}; with it, the same events plus the requests', async () => {
    const P = await phoneLimb();
    await P.asOp('POST', 'chats', { being: 'e' });
    const plain = P.stream(P.op, '');
    const flagged = P.stream(P.op, '?phone=1');
    await plain.until((_, st) => st.status === 200);
    await flagged.until((_, st) => st.status === 200);
    await barrier(plain, P.b);
    await barrier(flagged, P.b);
    await P.b.send('uno', { chatId: 'app:egpt' });
    const asked = P.ask('ping');
    await flagged.until((ev) => ev.length === 2);
    await P.asOp('POST', 'phone/results', { id: flagged.events[1].phone_request.id, ok: true, data: {} });
    await asked;
    await P.b.send('dos', { chatId: 'app:egpt' });
    await flagged.until((ev) => ev.length === 3);
    await plain.until((ev) => ev.length === 2);
    await barrier(plain, P.b);
    expect(plain.events.map((e) => Object.keys(e).sort().join())).toEqual(['chat,cursor,message', 'chat,cursor,message']);
    expect(plain.ids).toEqual(plain.events.map((e) => String(e.cursor)));
    expect(flagged.events.map((e) => (e.phone_request ? 'phone' : e.message.text))).toEqual(['uno', 'phone', 'dos']);
    expect(flagged.ids).toEqual([String(flagged.events[0].cursor), null, String(flagged.events[2].cursor)]);
    await plain.close();
    await flagged.close();
  });

  it('a limb with no phone: /app/phone is 404 and ?phone=1 is a plain stream', async () => {
    const L = await limb();
    await L.pair();
    expect((await L.call('POST', 'phone/notifications', [N1])).status).toBe(404);
    expect((await L.call('POST', 'phone/results', { id: 'x', ok: true })).status).toBe(404);
  });

  it('a being with the key "phone" gets no app chat: app:phone is the phone\'s', async () => {
    const L = await limb({ beingOf: (w) => (w === 'phone' ? { key: 'phone', handle: 'phone', name: 'Phone', emoji: '📞' } : beingOf(w)) });
    await L.pair();
    expect((await L.call('POST', 'chats', { being: 'phone' })).status).toBe(400);
    expect(L.chats).toEqual([]);
  });
});

describe('a conversation\'s folder (v1.2): /app/folder, an operator device\'s alone', () => {
  // E's own chat's folder: two directories, files, and the names never shown (dot-entries, secret-looking ones); a door into
  // whatsapp/grp@g.us ("Familia") whose folder is another; the host's conversations by id.
  async function folderLimb() {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-folder-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const own = join(root, 'app', 'egpt'), shared = join(root, 'whatsapp', 'familia');
    await mkdir(join(own, 'desktop', 'dojo-1202'), { recursive: true });
    await mkdir(join(own, 'media'), { recursive: true });
    await mkdir(join(shared, 'files'), { recursive: true });
    await writeFile(join(own, 'notas.md'), '# hola');
    await writeFile(join(own, 'Informe 10.pdf'), '%PDF');
    await writeFile(join(own, 'informe 9.html'), '<p>señal</p>');
    await writeFile(join(own, 'desktop', 'dojo-1202', 'homework.jpg'), 'jpg');
    await writeFile(join(shared, 'files', 'lista.txt'), 'pan');
    for (const d of ['.ssh', '.ssh-old', '.claude', '.git']) { await mkdir(join(own, d)); await writeFile(join(own, d, 'x.txt'), 'no'); }
    for (const f of ['.env', 'id_rsa', 'id_ed25519.pub', 'server.pem', 'tls.KEY', 'api-token.txt', 'my_secret.md', 'credentials.json']) await writeFile(join(own, f), 'no');
    await writeFile(join(root, 'outside.txt'), 'no');
    await mkdir(join(root, 'out'));
    await writeFile(join(root, 'out', 'x.txt'), 'no');
    await symlink(join(root, 'out'), join(own, 'escape'), 'junction');
    await symlink(join(own, '.ssh'), join(own, 'keys'), 'junction');
    const doors = new Map();
    const at = { conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp' };
    const L = await limb({
      conversations: async (being) => (being === 'egpt' ? [at] : []),
      onDoor: async (d) => { doors.set(d.chatId, at); return at; },
      doorOf: async (chatId) => doors.get(chatId) ?? null,
      folderOf: async (chatId) => (chatId === 'app:egpt' ? own : doors.has(chatId) ? shared : null),
      conversationFolder: async (c) => (c === 'whatsapp/grp@g.us' ? { dir: shared, title: 'Familia Pérez' } : null),
    });
    const op = await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const door = (await (await L.call('POST', 'chats', { being: 'e', conversation: 'whatsapp/grp@g.us' })).json()).id;
    const list = async (conversation, path, more = '') => L.call('GET', `folder?conversation=${encodeURIComponent(conversation)}${path == null ? '' : `&path=${encodeURIComponent(path)}`}${more}`);
    const file = async (conversation, path, more = '') => L.call('GET', `folder/file?conversation=${encodeURIComponent(conversation)}&path=${encodeURIComponent(path)}${more}`);
    return { ...L, root, own, shared, doors, door, op, list, file };
  }
  const T0 = new Date('2026-12-01T10:00:00Z');

  it('a chat whose being is scoped shows the being room, titled kg.agent.<name>, not the chat folder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-room-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const chat = join(root, 'app', 'egpt'), room = join(root, 'agents', 'wren');
    await mkdir(chat, { recursive: true }); await mkdir(room, { recursive: true });
    await writeFile(join(chat, 'transcript.md'), 'chat'); await writeFile(join(room, 'transcript.md'), 'room');
    const L = await limb({
      folderOf: async () => chat,
      roomOf: async (c) => (c.being === 'egpt' ? { surface: 'agent', slug: 'wren', dir: room } : null),
    });
    await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const j = await (await L.call('GET', 'folder?conversation=app%3Aegpt')).json();
    expect(j.title).toBe('kg.agent.wren');
    expect(j.entries.map((e) => e.name)).toEqual(['transcript.md']);
    const f = await L.call('GET', `files/${j.entries[0].id}`);
    expect(await f.text()).toBe('room');
  });

  it('a listing: dirs first, then by name (numeric); each file its size, time, type and an id /app/files serves; titled kg.app.e', async () => {
    const F = await folderLimb();
    await utimes(join(F.own, 'notas.md'), T0, T0);
    const r = await F.list('app:egpt');
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ conversation: 'app:egpt', title: 'kg.app.e', path: '' });
    const plain = ['desktop', 'media', 'informe 9.html', 'Informe 10.pdf', 'notas.md'];
    expect(j.entries.filter((e) => plain.includes(e.name)).map((e) => [e.name, e.type])).toEqual([['desktop', 'dir'], ['media', 'dir'], ['informe 9.html', 'file'], ['Informe 10.pdf', 'file'], ['notas.md', 'file']]);
    expect(j.entries.slice(0, 7).every((e) => e.type === 'dir')).toBe(true);
    expect(j.entries.find((e) => e.name === 'desktop')).toEqual({ name: 'desktop', type: 'dir', size: null, mtime: expect.any(Number) });
    const md = j.entries.find((e) => e.name === 'notas.md');
    expect(md).toEqual({ name: 'notas.md', type: 'file', size: 6, mtime: T0.getTime(), id: expect.stringMatching(/^[\w-]{22}$/), mime: 'text/markdown' });
    expect((await (await F.list('app:egpt')).json()).entries.find((e) => e.name === 'notas.md').id).toBe(md.id);   // fixed by its path
    const got = await F.call('GET', `files/${md.id}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe('# hola');
    const sub = await (await F.list('app:egpt', 'desktop/dojo-1202')).json();
    expect(sub).toMatchObject({ path: 'desktop/dojo-1202', entries: [{ name: 'homework.jpg', type: 'file', size: 3, mime: 'image/jpeg' }] });
    expect((await F.list('app:egpt', './desktop/')).status).toBe(200);
  });

  it('?sort=newest: dirs first still, each newest first', async () => {
    const F = await folderLimb();
    const t = (n) => new Date(T0.getTime() + n * 60_000);
    for (const [name, n] of [['notas.md', 3], ['Informe 10.pdf', 1], ['informe 9.html', 2], ['desktop', 1], ['media', 2]]) await utimes(join(F.own, name), t(n), t(n));
    const j = await (await F.list('app:egpt', '', '&sort=newest')).json();
    expect(j.entries.map((e) => e.name).filter((n) => ['media', 'desktop', 'notas.md', 'informe 9.html', 'Informe 10.pdf'].includes(n))).toEqual(['media', 'desktop', 'notas.md', 'informe 9.html', 'Informe 10.pdf']);
  });

  it('shows everything: dot-entries and secret-looking names listed and served; a junction pointing inside is fine', async () => {
    const F = await folderLimb();
    const names = (await (await F.list('app:egpt')).json()).entries.map((e) => e.name);
    for (const n of ['.ssh', '.ssh-old', '.claude', '.git', '.env', 'id_rsa', 'id_ed25519.pub', 'server.pem', 'tls.KEY', 'api-token.txt', 'my_secret.md', 'credentials.json', 'keys']) expect(names).toContain(n);
    expect(names).not.toContain('escape');
    for (const p of ['.env', 'id_rsa', 'server.pem', 'api-token.txt', 'my_secret.md', 'credentials.json', '.ssh/x.txt', 'keys/x.txt', 'desktop/../.git/x.txt']) {
      const b = await F.file('app:egpt', p);
      expect([p, b.status, await b.text()]).toEqual([p, 200, 'no']);
    }
    for (const p of ['.ssh', '.git', 'keys']) expect([p, (await F.list('app:egpt', p)).status]).toEqual([p, 200]);
    expect((await (await F.list('app:egpt', '.ssh')).json()).entries.map((e) => e.name)).toEqual(['x.txt']);
  });

  it('confined: ../, an absolute path, a junction out; nothing outside the folder is listed or served', async () => {
    const F = await folderLimb();
    for (const p of ['..', '../outside.txt', 'desktop/../../outside.txt', join(F.root, 'outside.txt'), F.root, 'escape', 'escape/x.txt', 'nope.txt']) {
      const a = await F.list('app:egpt', p), b = await F.file('app:egpt', p);
      expect([p, a.status, b.status]).toEqual([p, 404, 404]);
      expect(JSON.stringify(await a.json())).not.toContain(F.root);
    }
    expect(F.lines).toContain('folder app:egpt: "../outside.txt" escapes the conversation dir — rejected (fail-closed)');
  });

  it('a file: its bytes as /app/files serves them (attachment, nosniff, sandboxed); ?view=1 an HTML one inline for the reader; a folder is no file', async () => {
    const F = await folderLimb();
    const r = await F.file('app:egpt', 'Informe 10.pdf');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/pdf');
    expect(r.headers.get('content-length')).toBe('4');
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="Informe 10.pdf"; filename*=UTF-8\'\'Informe%2010.pdf');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(await r.text()).toBe('%PDF');
    const view = await F.file('app:egpt', 'informe 9.html', '&view=1');
    expect(view.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(view.headers.get('content-disposition')).toMatch(/^inline; /);
    expect(view.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self'");
    expect((await F.file('app:egpt', 'informe 9.html')).headers.get('content-disposition')).toMatch(/^attachment; /);
    expect((await F.file('app:egpt', 'desktop/dojo-1202/homework.jpg')).headers.get('content-type')).toBe('image/jpeg');
    expect((await F.file('app:egpt', 'desktop')).status).toBe(400);
    expect((await F.file('app:egpt', '')).status).toBe(400);
    expect((await F.list('app:egpt', 'notas.md')).status).toBe(400);
  });

  it('a door is its conversation\'s folder, named <node>.<chat>.<being>; the conversation by its own id too, with no being; an alias gone, or none: 404', async () => {
    const F = await folderLimb();
    const d = await (await F.list(F.door)).json();
    expect(d).toMatchObject({ conversation: F.door, title: 'kg.familia.e', entries: [{ name: 'files', type: 'dir' }] });
    expect(await (await F.file(F.door, 'files/lista.txt')).text()).toBe('pan');
    const c = await (await F.list('whatsapp/grp@g.us', 'files')).json();
    expect(c).toMatchObject({ conversation: 'whatsapp/grp@g.us', title: 'kg.familia-pérez', path: 'files', entries: [{ name: 'lista.txt', size: 3 }] });
    expect(await (await F.call('GET', `files/${c.entries[0].id}`)).text()).toBe('pan');
    for (const id of ['whatsapp/other@g.us', 'app:wren', 'app:nobody', '']) expect((await F.list(id)).status).toBe(404);
    expect((await F.call('GET', 'folder')).status).toBe(404);
    F.doors.clear();
    expect((await F.list(F.door)).status).toBe(404);
  });

  it('a guest\'s device: 403 on the listing, the file, and a listed file\'s id; none: 401; only GET; no other path', async () => {
    const F = await folderLimb();
    const id = (await (await F.list('app:egpt')).json()).entries.find((e) => e.name === 'notas.md').id;
    expect((await F.call('POST', 'folder?conversation=app%3Aegpt', {})).status).toBe(405);
    for (const p of ['folder/x', 'folder/file/x']) expect((await F.call('GET', `${p}?conversation=app%3Aegpt`)).status).toBe(404);
    await F.pairGuest('Maria');
    for (const p of ['folder?conversation=app%3Aegpt', 'folder/file?conversation=app%3Aegpt&path=notas.md']) {
      const r = await F.call('GET', p);
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: 'operator devices only' });
    }
    expect((await F.call('GET', `files/${id}`)).status).toBe(404);
    F.setToken(null);
    expect((await F.call('GET', 'folder?conversation=app%3Aegpt')).status).toBe(401);
  });
});

describe('a person\'s reaction, POST /app/chats/<id>/messages/<msgId>/reactions: a human reaction to the spine, as on Beeper', () => {
  const react = (L, id, msgId, body, headers) => L.call('POST', `chats/${encodeURIComponent(id)}/messages/${encodeURIComponent(msgId)}/reactions`, body, headers);
  const messages = async (L, id) => (await (await L.call('GET', `chats/${encodeURIComponent(id)}/messages?since=0`)).json()).messages;

  it('on a being\'s message: reactionAction on onIncoming, isReaction, replyToBot/replyToBeing as a reply to it; shown as the operator\'s; again with on: false takes it off, no delivery', async () => {
    const L = await limb();
    await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e' })).json();
    await L.b.send('listo, ¿sigo?', { chatId: id });
    const target = (await messages(L, id))[0];
    const r = await react(L, id, target.id, { emoji: '👍', on: true });
    expect(r.status).toBe(200);
    expect((await r.json()).message.reactions).toEqual([{ emoji: '👍', by: 'operator' }]);
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.got).toHaveLength(1);
    expect(L.got[0].text).toBe(`reacted 👍 to #${target.id} "listo, ¿sigo?"`);
    expect(L.got[0].from).toMatchObject({ chatId: 'app:egpt', isReaction: true, isSender: false, authorized: true, replyToBot: true, replyToBeing: 'egpt', msgKey: target.id, atEStart: false, atEAnywhere: false });
    // the same again is no new reaction; another replaces it (one per person)
    await react(L, id, target.id, { emoji: '👍' });
    expect(L.got).toHaveLength(1);
    expect((await (await react(L, id, target.id, { emoji: '❤️' })).json()).message.reactions).toEqual([{ emoji: '❤️', by: 'operator' }]);
    await waitUntil(() => expect(L.got).toHaveLength(2));
    expect(L.got.map((g) => reactionEmoji(g.text))).toEqual(['👍', '❤️']);
    const off = await (await react(L, id, target.id, { emoji: '❤️', on: false })).json();
    expect(off.message.reactions).toEqual([]);
    expect(L.got).toHaveLength(2);
  });

  it('on the operator\'s own line it is no reply to the being (replyToBot false), as on WhatsApp', async () => {
    const L = await limb();
    await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e' })).json();
    const { message } = await (await L.call('POST', `chats/${id}/messages`, { text: 'hola' })).json();
    await react(L, id, message.id, { emoji: '🙏' });
    await waitUntil(() => expect(L.got.length).toBeGreaterThan(0));
    expect(L.got.at(-1).from).toMatchObject({ isReaction: true, replyToBot: false, replyToBeing: null });
  });

  it('the cookie needs X-Egpt-App: 1; no auth 401; a bad emoji 400; an unknown message 404; GET 405', async () => {
    const L = await limb();
    const token = await L.pair();
    const { id } = await (await L.call('POST', 'chats', { being: 'e' })).json();
    const { message } = await (await L.call('POST', `chats/${id}/messages`, { text: 'hola' })).json();
    const session = await L.call('POST', 'ui/session');
    const cookie = session.headers.get('set-cookie').split(';')[0];
    L.setToken(null);
    expect((await react(L, id, message.id, { emoji: '👍' }, { cookie })).status).toBe(403);
    expect((await react(L, id, message.id, { emoji: '👍' }, { cookie, 'X-Egpt-App': '1' })).status).toBe(200);
    expect((await react(L, id, message.id, { emoji: '👍' })).status).toBe(401);
    L.setToken(token);
    for (const emoji of ['', 'hola', '+', undefined]) expect((await react(L, id, message.id, { emoji })).status, String(emoji)).toBe(400);
    expect((await react(L, id, 'nope', { emoji: '👍' })).status).toBe(404);
    expect((await L.call('GET', `chats/${id}/messages/${message.id}/reactions`)).status).toBe(405);
  });

  it('a guest reacts in its own chat and its DM (within the rate limit); not in another\'s; a being\'s own reactions stay output', async () => {
    const L = await limb({ rate: { messages: 2, minutes: 1 } });
    await L.pair();
    const guest = await L.pairGuest('Maria');
    const { id } = await (await L.call('POST', 'chats', { being: 'e' })).json();
    expect(id).toBe('app:g.maria.egpt');
    await L.b.send('hola Maria', { chatId: id });
    const target = (await messages(L, id))[0];
    const ok = await react(L, id, target.id, { emoji: '❓' });
    expect([ok.status, (await ok.json()).message.reactions]).toEqual([200, [{ emoji: '❓', by: 'guest:maria' }]]);
    await waitUntil(() => expect(L.got).toHaveLength(1));
    expect(L.got[0].from).toMatchObject({ isReaction: true, authorized: false, userId: 'guest:maria', replyToBot: true, replyToBeing: 'egpt' });
    // a being's /react through the port is not input
    await L.b.sendReaction(id, target.id, '🤔');
    expect(L.got).toHaveLength(1);
    // the rate: a third in the window is refused
    await react(L, id, target.id, { emoji: '👍' });
    expect((await react(L, id, target.id, { emoji: '👎' })).status).toBe(429);
    L.setToken(await L.pair('pixel'));
    expect((await react(L, 'app:g.nobody.egpt', target.id, { emoji: '👍' })).status).toBe(404);
    void guest;
  });
});

describe('the plugins (v1.4): a loopback web passed through under a ticket, sandboxed, an operator device\'s alone', () => {
  const TOKEN = 'pt0ken-ZZ9';
  async function pluginLimb({ token = TOKEN, extra = {}, timers = manualTimers(), clock = { t: Date.now() }, only = null } = {}) {
    const port = await freeSafeHttpPort();
    const hits = [];
    const state = { status: 200, pending: { pending: 3, otro: 9 } };
    const json = (res, v) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
    const srv = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        hits.push({ method: req.method, url: req.url, body: raw, headers: req.headers });
        if (state.status === 'hang') return;
        if (state.status !== 200) { res.writeHead(state.status); return res.end('{}'); }
        const p = req.url.replace(`/${TOKEN}`, '');
        if (!req.url.startsWith(`/${TOKEN}/`)) { res.writeHead(404); return res.end('no token'); }
        if (p === '/api/pendientes') return json(res, state.pending);
        if (p === '/') { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'sid=1' }); return res.end(`<script>1</script><p>${TOKEN}</p>`); }
        if (p === '/go') { res.writeHead(302, { Location: `/${TOKEN}/page?x=1` }); return res.end(); }
        if (p === '/out') { res.writeHead(302, { Location: 'http://example.com/' }); return res.end(); }
        if (p.startsWith('/echo')) { res.writeHead(201, { 'Content-Type': 'text/plain', 'X-Secret': TOKEN }); return res.end(`${req.method} ${raw}`); }
        res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(`page ${p}`);
      });
    });
    await new Promise((r) => srv.listen(port, '127.0.0.1', r));
    const down = () => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); });
    live.push(async () => { if (srv.listening) await down(); });
    const url = `http://127.0.0.1:${port}`;
    const plugins = only ?? { hoy: { title: 'Hoy', url, pending: 'api/pendientes', ...extra }, otro: { title: 'Otro', url, pending: '/api/pendientes' } };
    const L = await limb({ plugins: Object.fromEntries(Object.entries(plugins).map(([n, p]) => [n, { ...p, token: () => token }])), pluginTimers: timers, now: () => clock.t });
    await L.pair('pixel');
    const door = `http://127.0.0.1:${L.port}`;
    const open = async (name = 'hoy') => `${door}${(await (await L.call('POST', `plugins/${name}/open`)).json()).url}`;
    return { ...L, hits, state, timers, down, clock, open, door };
  }
  const raw = (door, path, headers = {}) => new Promise((resolve, reject) => {
    const u = new URL(door);
    const req = request({ host: u.hostname, port: u.port, path, method: 'GET', headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end();
  });

  it('GET /app/devices lists the operator and guest phones (name, role, person, times, this one), never a token; operator devices only; read only', async () => {
    const L = await limb();
    await L.pair('pixel');
    const mine = L.devices.list().find((d) => d.device === 'pixel');
    await L.pairGuest('Maria');
    L.devices.enroll({ person: 'Visitor', connector: 'c', claim: 'k' });
    L.setToken(L.devices.rotate((await (await L.call('POST', 'pair', { code: L.devices.issue('tablet').code, device: 'x' })).json()).token).token);
    const r = await L.call('GET', 'devices');
    const list = await r.json();
    expect(r.status).toBe(200);
    expect(list.map((d) => [d.device, d.role, d.person ?? null, d.this ?? false])).toEqual([['pixel', 'operator', null, false], ['guest:maria', 'guest', 'Maria', false], ['tablet', 'operator', null, true]]);
    expect(list[0]).toEqual({ device: 'pixel', role: 'operator', created: mine.created, last_seen: expect.any(String) });
    expect(JSON.stringify(list)).not.toMatch(/sha256|token|visitor/i);
    expect((await L.call('POST', 'devices', {})).status).toBe(405);
    expect((await L.call('DELETE', 'devices')).status).toBe(405);
    await L.pairGuest('Maria');
    const g = await L.call('GET', 'devices');
    expect([g.status, await g.json()]).toEqual([403, { error: 'operator devices only' }]);
    L.setToken(null);
    expect((await L.call('GET', 'devices')).status).toBe(401);
  });

  it('DELETE /app/devices/<name> revokes that device (its token then gets 401); 404 unknown; operator devices only; the caller\'s own is allowed', async () => {
    const L = await limb();
    const old = await L.pair('old');
    const mine = await L.pair('pixel');
    expect((await L.call('DELETE', 'devices/nope')).status).toBe(404);
    expect((await L.call('POST', 'devices/old', {})).status).toBe(405);
    const r = await L.call('DELETE', `devices/${encodeURIComponent('old')}`);
    expect([r.status, await r.text()]).toEqual([204, '']);
    expect(L.devices.list().map((d) => d.device)).toEqual(['pixel']);
    L.setToken(old);
    expect((await L.call('GET', 'devices')).status).toBe(401);
    await L.pairGuest('Maria');
    const g = await L.call('DELETE', 'devices/pixel');
    expect([g.status, await g.json()]).toEqual([403, { error: 'operator devices only' }]);
    expect(L.devices.list().map((d) => d.device)).toContain('pixel');
    L.setToken(mine);
    expect((await L.call('DELETE', 'devices/pixel')).status).toBe(204);
    expect((await L.call('GET', 'devices')).status).toBe(401);
  });

  it('GET /app/plugins lists name, title, pending, up; [] with none configured', async () => {
    const none = await limb();
    await none.pair();
    expect(await (await none.call('GET', 'plugins')).json()).toEqual([]);
    const P = await pluginLimb();
    const list = await (await P.call('GET', 'plugins')).json();
    expect(list).toEqual([{ name: 'hoy', title: 'Hoy', pending: 3, up: true }, { name: 'otro', title: 'Otro', pending: 3, up: true }]);
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    P.state.pending = 7;
    expect((await (await P.call('GET', 'plugins')).json())[0].pending).toBe(7);
    P.state.pending = 5;   // a bare number is as good; a bad one is none
    expect((await (await P.call('GET', 'plugins')).json())[0].pending).toBe(5);
    P.state.pending = { pending: -1 };
    expect((await (await P.call('GET', 'plugins')).json())[0]).toMatchObject({ pending: null, up: true });
  });

  it('open gives a ticket path; GET and POST with a relative path pass through; the token and the cookies never cross', async () => {
    const P = await pluginLimb();
    const { url } = await (await P.call('POST', 'plugins/hoy/open')).json();
    expect(url).toMatch(/^\/app\/p\/hoy\/[A-Za-z0-9_-]{20,}\/$/);
    expect(url).not.toContain(TOKEN);
    expect((await (await P.call('POST', 'plugins/hoy/open')).json()).url).not.toBe(url);   // a new one at any time
    const page = await fetch(`${P.door}${url}`, { headers: { Cookie: 'egpt_app=abc', Authorization: 'Bearer zzz' } });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('<script>1</script>');
    expect(html).not.toContain(TOKEN);
    expect(P.hits.at(-1)).toMatchObject({ method: 'GET', url: `/${TOKEN}/` });
    expect(P.hits.at(-1).headers.cookie).toBeUndefined();
    expect(P.hits.at(-1).headers.authorization).toBeUndefined();
    expect(page.headers.get('set-cookie')).toBeNull();
    expect(page.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-forms allow-popups allow-modals');
    expect(page.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('cache-control')).toBe('no-store');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await fetch(`${P.door}${url}echo/a%20b?x=1&y=2`, { method, body: method === 'DELETE' ? undefined : '{"a":1}', headers: { 'Content-Type': 'application/json' } });
      expect([r.status, await r.text(), r.headers.get('content-type'), r.headers.get('x-secret')]).toEqual([201, method === 'DELETE' ? 'DELETE ' : `${method} {"a":1}`, 'text/plain', null]);
      expect(P.hits.at(-1)).toMatchObject({ method, url: `/${TOKEN}/echo/a%20b?x=1&y=2` });
    }
    expect((await fetch(`${P.door}${url}`, { method: 'PATCH' })).status).toBe(405);
    expect(JSON.stringify(P.lines)).not.toContain(TOKEN);
  });

  it('a plugin with no token is passed through at its bare base', async () => {
    const port = await freeSafeHttpPort();
    const seen = [];
    const srv = createServer((req, res) => { seen.push(req.url); res.end('ok'); });
    await new Promise((r) => srv.listen(port, '127.0.0.1', r));
    live.push(() => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }));
    const P = await pluginLimb({ token: null, only: { solo: { title: 'Solo', url: `http://127.0.0.1:${port}` } } });
    expect(await (await fetch(`${await P.open('solo')}x/y`)).text()).toBe('ok');
    expect(seen.at(-1)).toBe('/x/y');
  });

  it('redirects: inside the base they come back as ticket paths; out of it they are 502', async () => {
    const P = await pluginLimb();
    const base = await P.open();
    const r = await fetch(`${base}go`, { redirect: 'manual' });
    expect([r.status, r.headers.get('location')]).toEqual([302, `${new URL(base).pathname}page?x=1`]);
    const out = await fetch(`${base}out`, { redirect: 'manual' });
    expect(out.status).toBe(502);
    expect(out.headers.get('location')).toBeNull();
  });

  it('a ticket of one plugin is refused for another and elsewhere; the cookie and the bearer are no credential on the ticket path', async () => {
    const P = await pluginLimb();
    const base = await P.open();
    const ticket = new URL(base).pathname.split('/')[4];
    expect((await fetch(`${P.door}/app/p/otro/${ticket}/`)).status).toBe(404);
    expect((await fetch(`${P.door}/app/p/hoy/${ticket}x/`)).status).toBe(404);
    expect((await fetch(`${P.door}/app/status`, { headers: { Authorization: `Bearer ${ticket}` } })).status).toBe(401);
    expect((await fetch(`${P.door}/app/plugins`, { headers: { Authorization: `Bearer ${ticket}` } })).status).toBe(401);
    expect((await fetch(`${P.door}/app/plugins/hoy/${ticket}/`)).status).toBe(401);
    const session = await P.call('POST', 'ui/session');
    const cookie = session.headers.get('set-cookie').split(';')[0];
    const hits = P.hits.length;
    expect((await fetch(`${P.door}/app/p/hoy/nope/`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${P.door}/app/p/hoy/nope/`, { headers: { Authorization: `Bearer ${P.token ?? ''}` } })).status).toBe(404);
    expect((await fetch(`${P.door}/app/p/hoy//`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect(P.hits).toHaveLength(hits);
  });

  it('a ticket expires after hours (401), and with its device revoked it is gone', async () => {
    const P = await pluginLimb();
    const old = await P.open();
    expect((await fetch(old)).status).toBe(200);
    const fresh = await P.open();
    P.clock.t += 8 * 3600_000 + 1;
    expect((await fetch(old)).status).toBe(401);
    expect((await fetch(fresh)).status).toBe(401);
    const again = await P.open();   // a new one asked at any time
    expect((await fetch(again)).status).toBe(200);
    P.devices.revoke('pixel');
    expect((await fetch(again)).status).toBe(404);
  });

  it('a path that climbs out of the base is refused, encoded or not, none reaching the plugin', async () => {
    const P = await pluginLimb();
    const path = new URL(await P.open()).pathname;
    const hits = P.hits.length;
    for (const bad of ['../x', '%2e%2e/x', '%2E%2E/x', 'a/../../x', '/x', 'a//x', 'a%5Cb', 'a\\b', '..%2fx', 'a%2F..%2Fx', '%252e%252e/x', 'http://evil/x', '%00', '%zz']) {
      expect(await raw(P.door, `${path}${bad}`), bad).toBe(404);
    }
    expect(P.hits).toHaveLength(hits);
    expect(await raw(P.door, `${path}ok/a%20b`)).toBe(200);
    expect(P.hits.at(-1).url).toBe(`/${TOKEN}/ok/a%20b`);
  });

  it('403 to a guest on every route; 401 without a device', async () => {
    const P = await pluginLimb();
    await P.pairGuest('Maria');
    for (const [m, p] of [['GET', 'plugins'], ['POST', 'plugins/hoy/open']]) expect((await P.call(m, p)).status, p).toBe(403);
    P.setToken(null);
    expect((await P.call('GET', 'plugins')).status).toBe(401);
    expect(P.hits).toEqual([]);
  });

  it('a no such plugin is 404, a wrong method 405; a url that is not loopback is refused with one log line', async () => {
    const P = await pluginLimb({ extra: { url: 'http://192.0.2.7:8790' } });
    expect(await (await P.call('GET', 'plugins')).json()).toMatchObject([{ name: 'otro' }]);   // `otro` has its own, loopback url
    expect(P.lines.filter((l) => l.startsWith('plugins:'))).toHaveLength(1);
    expect((await P.call('POST', 'plugins/hoy/open')).status).toBe(404);
    expect((await P.call('POST', 'plugins/no%2Fway/open')).status).toBe(404);
    expect((await P.call('GET', 'plugins/otro/open')).status).toBe(405);
    expect((await P.call('POST', 'plugins')).status).toBe(405);
    const bad = await pluginLimb({ only: { 'a b': { title: 'x', url: 'http://127.0.0.1:1' }, up: { title: 'x', url: 'http://127.0.0.1:1', pending: '../x' } } });
    expect(await (await bad.call('GET', 'plugins')).json()).toEqual([]);
  });

  it('a plugin that is down: up false in the list, 502 through the door', async () => {
    const P = await pluginLimb();
    const base = await P.open();
    await P.down();
    expect((await (await P.call('GET', 'plugins')).json())[0]).toEqual({ name: 'hoy', title: 'Hoy', pending: null, up: false });
    expect((await fetch(`${base}x`)).status).toBe(502);
  });

  it('CORS answers a page of origin "null" on the ticket path alone, and its preflight', async () => {
    const P = await pluginLimb();
    const base = await P.open();
    const pre = await fetch(`${base}echo`, { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('null');
    expect(pre.headers.get('access-control-allow-methods')).toContain('DELETE');
    expect(pre.headers.get('access-control-allow-headers')).toBe('content-type');
    expect(P.hits).toHaveLength(0);
    const r = await fetch(`${base}x`, { headers: { Origin: 'null' } });
    expect(r.headers.get('access-control-allow-origin')).toBe('null');
    expect((await fetch(`${base}x`)).headers.get('access-control-allow-origin')).toBeNull();
    expect((await fetch(`${P.door}/app/p/hoy/nope/`, { method: 'OPTIONS', headers: { Origin: 'null' } })).headers.get('access-control-allow-origin')).toBeNull();
    for (const p of ['plugins', 'status', 'ui/session']) {
      const o = await P.call(p === 'ui/session' ? 'POST' : 'GET', p, undefined, { Origin: 'null' });
      expect(o.headers.get('access-control-allow-origin'), p).toBeNull();
    }
    expect((await P.call('OPTIONS', 'plugins', undefined, { Origin: 'null' })).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('/app/events?plugins=1: the number at open, then {plugins_changed, name, pending} on a change; no polling with no stream', async () => {
    const P = await pluginLimb();
    await P.call('GET', 'plugins');
    expect(P.timers.live()).toHaveLength(0);
    const polled = P.hits.length;
    const s = sse(`${P.base}events?plugins=1`, { Authorization: `Bearer ${await P.pair('second')}` });
    await s.until((ev) => ev.length === 2);
    expect(s.events).toEqual([{ plugins_changed: expect.any(Number), name: 'hoy', pending: 3 }, { plugins_changed: expect.any(Number), name: 'otro', pending: 3 }]);
    expect(P.hits).toHaveLength(polled + 2);
    await waitUntil(() => expect(P.timers.live().map((t) => t.ms)).toEqual([20_000]));
    P.timers.fire();   // nothing changed: no event, the poll armed again
    await waitUntil(() => expect(P.hits).toHaveLength(polled + 4));
    await waitUntil(() => expect(P.timers.live()).toHaveLength(1));
    expect(s.events).toHaveLength(2);
    P.state.pending = { pending: 4 };
    P.timers.fire();
    await s.until((ev) => ev.length === 4);
    expect(s.events.slice(2).map((e) => e.pending)).toEqual([4, 4]);
    expect(JSON.stringify(s.events)).not.toContain(TOKEN);
    // a second stream gets its own first numbers; the first hears nothing
    const t = sse(`${P.base}events?plugins=1`, { Authorization: `Bearer ${await P.pair('third')}` });
    await t.until((ev) => ev.length === 2);
    expect(s.events).toHaveLength(4);
    // a down plugin is quiet; a stream without the flag hears nothing; the last stream out clears the timer
    P.state.status = 500;
    P.timers.fire();
    await waitUntil(() => expect(P.hits.length).toBeGreaterThan(polled + 6));
    expect(s.events).toHaveLength(4);
    const plain = sse(`${P.base}events`, { Authorization: `Bearer ${await P.pair('fourth')}` });
    await plain.until((_, st) => st.status === 200);
    await s.close();
    await t.close();
    await waitUntil(() => expect(P.timers.live()).toHaveLength(0));
    await plain.close();
    const done = P.hits.length;
    P.timers.fire();
    expect(P.hits).toHaveLength(done);
  });

  it('/app/events?chats=1: {chats_changed} when a conversation\'s last_ts moves (any surface); no poll with no stream; a guest or a plain stream hears nothing', async () => {
    const timers = manualTimers(), at = { t: 100 };
    const L = await limb({ pluginTimers: timers, conversations: async () => [{ conversation: 'whatsapp/fam', title: 'Fam', surface: 'whatsapp', beings: [], last_ts: at.t }] });
    const opToken = await L.pair('pixel');
    expect(timers.live()).toHaveLength(0);
    const s = sse(`${L.base}events?chats=1`, { Authorization: `Bearer ${opToken}` });
    await s.until((_, st) => st.status === 200);
    await waitUntil(() => expect(timers.live().map((t) => t.ms)).toEqual([5_000]));
    timers.fire();   // nothing moved: no event, the poll armed again
    await waitUntil(() => expect(timers.live()).toHaveLength(1));
    expect(s.events).toEqual([]);
    at.t = 200;
    timers.fire();
    await s.until((ev) => ev.length === 1);
    expect(s.events[0]).toEqual({ chats_changed: expect.any(Number) });
    expect(s.ids[0]).toBeNull();
    const plain = sse(`${L.base}events`, { Authorization: `Bearer ${opToken}` });
    await plain.until((_, st) => st.status === 200);
    await s.close();
    await waitUntil(() => expect(timers.live()).toHaveLength(0));
    await plain.close();
    const g = sse(`${L.base}events?chats=1`, { Authorization: `Bearer ${await L.pairGuest('Maria')}` });
    await g.until((_, st) => st.status === 200);
    expect(timers.live()).toHaveLength(0);
    await g.close();
  });

  it('events with no plugins configured or a guest\'s stream: no plugins_changed, no poll', async () => {
    const G = await pluginLimb();
    const guest = await G.pairGuest('Maria');
    const s = sse(`${G.base}events?plugins=1`, { Authorization: `Bearer ${guest}` });
    await s.until((_, st) => st.status === 200);
    expect(G.hits).toEqual([]);
    expect(G.timers.live()).toHaveLength(0);
    await s.close();
  });
});

describe('POST /app/folder/resolve: the paths of a message, found in its chat\'s folder alone', () => {
  // A door made with e (pinned: it has a room) into a conversation whose folder is another; e's own chat is its room.
  async function resolveLimb() {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-resolve-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    const room = join(root, 'agents', 'e-room'), shared = join(root, 'whatsapp', 'familia');
    for (const d of [join(shared, 'desktop', 'obra'), join(shared, 'handoffs'), join(shared, 'files'), join(shared, 'media'), room, join(root, 'out')]) await mkdir(d, { recursive: true });
    await writeFile(join(shared, 'informe.md'), 'del chat');
    await writeFile(join(shared, 'desktop', 'obra', 'mi informe.pdf'), '%PDF');
    await writeFile(join(shared, 'handoffs', 'paso.md'), 'paso');
    await writeFile(join(shared, 'files', 'lista.txt'), 'pan');
    await writeFile(join(shared, 'media', 'foto.jpg'), 'jpg');
    await writeFile(join(room, 'cuarto.md'), 'del cuarto');
    await writeFile(join(root, 'outside.txt'), 'no');
    await writeFile(join(root, 'out', 'x.txt'), 'no');
    await symlink(join(root, 'out'), join(shared, 'escape'), 'junction');
    const at = { conversation: 'whatsapp/grp@g.us', title: 'Familia', surface: 'whatsapp' };
    const doors = new Map();
    const L = await limb({
      conversations: async () => [at],
      onDoor: async (d) => { doors.set(d.chatId, at); return at; },
      doorOf: async (chatId) => (doors.has(chatId) ? { ...at } : null),
      folderOf: async (chatId) => (doors.has(chatId) ? shared : null),
      roomOf: async (c) => (c.being === 'egpt' ? { surface: 'agent', slug: 'e', dir: room } : null),
    });
    await L.pair();
    const door = (await (await L.call('POST', 'chats', { being: 'e', conversation: at.conversation })).json()).id;
    const resolve = async (candidates, chat = door) => L.call('POST', 'folder/resolve', { chat, candidates });
    const found = async (candidates, chat) => { const r = await resolve(candidates, chat); expect(r.status).toBe(200); return (await r.json()).found; };
    return { ...L, root, room, shared, door, resolve, found };
  }

  it('each hit says where to open it, and its id serves the bytes', async () => {
    const F = await resolveLimb();
    const got = await F.found(['informe.md', 'files/lista.txt', 'nope.md']);
    expect(Object.keys(got).sort()).toEqual(['files/lista.txt', 'informe.md']);
    expect(got['informe.md']).toEqual({ conversation: F.door, path: 'informe.md', type: 'file', id: expect.stringMatching(/^[\w-]{22}$/), name: 'informe.md', mime: 'text/markdown', size: 8 });
    expect(await (await F.call('GET', `files/${got['informe.md'].id}`)).text()).toBe('del chat');
  });

  it('a door made with a pinned being shows the conversation\'s folder, and a path of the being\'s own room is not found; its own chat is its room', async () => {
    const F = await resolveLimb();
    const j = await (await F.call('GET', `folder?conversation=${encodeURIComponent(F.door)}&path=`)).json();
    expect(j.entries.map((e) => e.name)).toContain('informe.md');
    expect(j.entries.map((e) => e.name)).not.toContain('cuarto.md');
    expect(await F.found(['cuarto.md', join(F.room, 'cuarto.md')])).toEqual({});
    await F.call('POST', 'chats', { being: 'e' });
    expect(Object.keys(await F.found(['cuarto.md'], 'app:egpt'))).toEqual(['cuarto.md']);
    expect(await F.found(['informe.md'], 'app:egpt')).toEqual({});
  });

  it('spellings: ./, a line suffix, an absolute path (Windows, mixed, /c/ or POSIX, ~) that falls inside', async () => {
    const F = await resolveLimb();
    const abs = join(F.shared, 'informe.md'), fwd = abs.replace(/\\/g, '/');
    const msys = process.platform === 'win32' ? fwd.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`) : fwd;
    const mixed = process.platform === 'win32' ? `${fwd.slice(0, fwd.lastIndexOf('/'))}\\informe.md` : fwd;
    const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = F.root;
    try {
      const names = ['./informe.md', 'informe.md:12', 'informe.md:12:3', abs, fwd, msys, mixed, '~/whatsapp/familia/informe.md', '~\\whatsapp\\familia\\informe.md'];
      const got = await F.found(names);
      for (const n of names) expect([n, got[n]?.path]).toEqual([n, 'informe.md']);
    } finally { for (const [k, v] of Object.entries(home)) { if (v == null) delete process.env[k]; else process.env[k] = v; } }
  });

  it('a whole code span with spaces, a directory, and a bare name looked for at the root and in desktop/, files/, media/, handoffs/', async () => {
    const F = await resolveLimb();
    const got = await F.found(['desktop/obra/mi informe.pdf', 'desktop/obra/', 'desktop/obra', 'mi informe.pdf', 'paso.md', 'lista.txt', 'foto.jpg', 'obra']);
    expect(got['desktop/obra/mi informe.pdf']).toMatchObject({ path: 'desktop/obra/mi informe.pdf', type: 'file', name: 'mi informe.pdf', mime: 'application/pdf' });
    expect(got['desktop/obra/']).toEqual({ conversation: F.door, path: 'desktop/obra', type: 'dir', name: 'obra' });
    expect(got['desktop/obra']).toMatchObject({ type: 'dir' });
    expect(got['mi informe.pdf']).toBeUndefined();   // one level deeper than a bare name is looked for
    expect(got['paso.md']).toMatchObject({ path: 'handoffs/paso.md' });
    expect(got['lista.txt']).toMatchObject({ path: 'files/lista.txt' });
    expect(got['foto.jpg']).toMatchObject({ path: 'media/foto.jpg' });
    expect(got.obra).toBeUndefined();   // a bare name is a file name
  });

  it('never outside the folder: ../, an absolute path elsewhere, a link out; nothing is guessed', async () => {
    const F = await resolveLimb();
    const names = ['../outside.txt', 'desktop/../../outside.txt', join(F.root, 'outside.txt'), join(F.root, 'outside.txt').replace(/\\/g, '/'), 'escape/x.txt', 'escape', join(F.shared, 'escape', 'x.txt'), '..', '/', 'C:\\Windows\\win.ini', '/etc/hostname', '~/.ssh/id_rsa', ''];
    expect(await F.found(names)).toEqual({});
  });

  it('limits: at most 40 candidates answered, none over 300 chars; POST with JSON; operator devices only', async () => {
    const F = await resolveLimb();
    expect(await F.found([...Array.from({ length: 40 }, (_, i) => `n${i}.md`), 'informe.md'])).toEqual({});
    expect(Object.keys(await F.found([`${'a/'.repeat(200)}x.md`, 'informe.md']))).toEqual(['informe.md']);
    expect((await F.call('GET', 'folder/resolve')).status).toBe(405);
    expect((await F.call('POST', 'folder/resolve', { chat: F.door, candidates: 'informe.md' })).status).toBe(400);
    expect((await F.call('POST', 'folder/resolve', { chat: 'app:nope', candidates: ['informe.md'] })).status).toBe(404);
    F.setToken(null);
    expect((await F.resolve(['informe.md'])).status).toBe(401);
    await F.pairGuest();
    const r = await F.resolve(['informe.md']);
    expect([r.status, await r.json()]).toEqual([403, { error: 'operator devices only' }]);
  });
});

describe('/app/pins: the operator\'s pinned chats, one ordered list on the node', () => {
  it('GET: [] at first; PUT replaces it (order kept, duplicates dropped) in app-pins.json, and a restart of the limb still has it', async () => {
    const L = await limb();
    await L.pair();
    expect(await (await L.call('GET', 'pins')).json()).toEqual({ pins: [] });
    const put = await L.call('PUT', 'pins', { pins: ['signal/z', 'app:egpt', 'signal/z'] });
    expect([put.status, await put.json()]).toEqual([200, { pins: ['signal/z', 'app:egpt'] }]);
    expect(JSON.parse(await readFile(join(L.dir, 'app-pins.json'), 'utf8'))).toEqual({ pins: ['signal/z', 'app:egpt'] });
    expect(await readdir(L.dir)).not.toContain('app-pins.json.tmp');
    expect(await (await L.call('GET', 'pins')).json()).toEqual({ pins: ['signal/z', 'app:egpt'] });
    expect((await (await L.call('PUT', 'pins', { pins: [] })).json()).pins).toEqual([]);
  });

  it('not a list of strings: 400, the stored list kept; other methods 405', async () => {
    const L = await limb();
    await L.pair();
    await L.call('PUT', 'pins', { pins: ['a'] });
    for (const bad of [{}, { pins: 'a' }, { pins: [1] }, { pins: [''] }, { pins: Array(501).fill('k').map((k, i) => k + i) }]) expect((await L.call('PUT', 'pins', bad)).status).toBe(400);
    expect((await (await L.call('GET', 'pins')).json()).pins).toEqual(['a']);
    expect((await L.call('POST', 'pins', {})).status).toBe(405);
  });

  it('a guest: 403; no token: 401', async () => {
    const L = await limb();
    expect((await L.call('GET', 'pins')).status).toBe(401);
    await L.pairGuest();
    expect((await L.call('GET', 'pins')).status).toBe(403);
    expect((await L.call('PUT', 'pins', { pins: ['a'] })).status).toBe(403);
  });
});

describe('/app/seen: how far the operator has read, shared by their devices', () => {
  const seenOf = async (L) => (await (await L.call('GET', 'seen')).json()).seen;
  const post = async (L, body) => (await (await L.call('POST', 'seen', body)).json()).seen;

  it('merges forward only (time, then count), in app-seen.json; a late write with older marks changes nothing', async () => {
    const L = await limb();
    await L.pair();
    expect(await seenOf(L)).toEqual({});
    expect(await post(L, { seen: { 'signal/z': [200, 1], 'kg2 whatsapp/fam': [50, 1] } })).toEqual({ 'signal/z': [200, 1], 'kg2 whatsapp/fam': [50, 1] });
    expect((await post(L, { seen: { 'signal/z': [100, 9] } }))['signal/z']).toEqual([200, 1]);
    expect((await post(L, { seen: { 'signal/z': [200, 2] } }))['signal/z']).toEqual([200, 2]);
    expect((await post(L, { seen: { 'signal/z': [200, 1] } }))['signal/z']).toEqual([200, 2]);
    expect(JSON.parse(await readFile(join(L.dir, 'app-seen.json'), 'utf8')).seen['signal/z']).toEqual([200, 2]);
    expect(await readdir(L.dir)).not.toContain('app-seen.json.tmp');
    expect(L.lines.join('\n')).not.toContain('signal/z');
  });

  it('undo: the device that moved a mark takes it back, unless it moved again or another device read it since', async () => {
    const L = await limb();
    const a = await L.pair('a'), b = await L.pair('b');
    const as = (t, body) => { L.setToken(t); return post(L, body); };
    await as(a, { seen: { x: [100, 1], y: [100, 1], z: [100, 1] } });
    await as(a, { seen: { x: [200, 1], y: [200, 1], z: [200, 1], n: [200, 1] } });
    await as(b, { seen: { y: [300, 1], z: [200, 1] } });   // y read further, z read by b too
    expect(await as(b, { undo: { x: [200, 1] } })).toMatchObject({ x: [200, 1] });   // not b's move
    expect(await as(a, { undo: { x: [200, 1], y: [200, 1], z: [200, 1], n: [200, 1] } })).toEqual({ x: [100, 1], y: [300, 1], z: [200, 1], n: [0, 0] });
  });

  it('malformed: 400, nothing kept; too long: 413; other methods 405', async () => {
    const L = await limb();
    await L.pair();
    for (const bad of [{ seen: [] }, { seen: 'x' }, { seen: { a: 1 } }, { seen: { a: [1] } }, { seen: { a: [1, -1] } }, { seen: { a: ['1', 1] } }, { seen: { '': [1, 1] } }, { seen: { ['k'.repeat(501)]: [1, 1] } }, { undo: { a: null } }]) {
      expect((await L.call('POST', 'seen', bad)).status).toBe(400);
    }
    expect((await L.call('POST', 'seen', { seen: { a: [1, 1] }, pad: 'x'.repeat(1024 * 1024) })).status).toBe(413);
    expect(await seenOf(L)).toEqual({});
    expect((await L.call('PUT', 'seen', {})).status).toBe(405);
  });

  it('over 5000 marks: those of chats that are gone go; another node\'s and this node\'s chats stay', async () => {
    const L = await limb({ conversations: async () => [{ conversation: 'signal/here', beings: [] }] });
    await L.pair();
    const gone = Object.fromEntries(Array.from({ length: 4999 }, (_, i) => [`signal/gone${i}`, [1, 1]]));
    await post(L, { seen: gone });
    expect(await post(L, { seen: { 'signal/here': [1, 1], 'kg2 signal/far': [1, 1] } })).toEqual({ 'signal/here': [1, 1], 'kg2 signal/far': [1, 1] });
  });

  it('a guest: 403; no token: 401; a cookie write needs X-Egpt-App', async () => {
    const L = await limb();
    expect((await L.call('GET', 'seen')).status).toBe(401);
    await L.pairGuest();
    expect((await L.call('GET', 'seen')).status).toBe(403);
    expect((await L.call('POST', 'seen', { seen: {} })).status).toBe(403);
  });

  it('/app/events?seen=1: {seen_changed} with the marks and the chats read further; not to a plain stream or a guest; an undo names no chat', async () => {
    const L = await limb();
    const op = await L.pair();
    const s = sse(`${L.base}events?seen=1`, { Authorization: `Bearer ${op}` }), plain = sse(`${L.base}events`, { Authorization: `Bearer ${op}` });
    const g = sse(`${L.base}events?seen=1`, { Authorization: `Bearer ${await L.pairGuest('Maria')}` });
    for (const x of [s, plain, g]) await x.until((_, st) => st.status === 200);
    L.setToken(op);
    expect((await L.call('POST', 'chats', { being: 'e' })).status).toBe(200);
    await post(L, { seen: { 'app:egpt': [100, 1] } });
    await s.until((ev) => ev.length === 1);
    expect(s.events[0]).toEqual({ seen_changed: { marks: { 'app:egpt': [100, 1] }, chats: ['app:egpt'] } });
    expect(s.ids).toEqual([null]);
    await post(L, { undo: { 'app:egpt': [100, 1] } });
    await s.until((ev) => ev.length === 2);
    expect(s.events[1]).toEqual({ seen_changed: { marks: { 'app:egpt': [0, 0] }, chats: [] } });
    await post(L, { seen: { 'app:egpt': [0, 0] } });   // nothing moved: nothing told
    await barrier(s, L.b);
    await barrier(plain, L.b);
    await barrier(g, L.b);
    expect([s.events.length, plain.events, g.events]).toEqual([2, [], []]);
    await Promise.all([s.close(), plain.close(), g.close()]);
  });
});

describe('GET /app/chats/<id>/media and /links: the chat\'s files and links, newest first', () => {
  const beingsFor = async (g) => (g == null ? Object.values(BEINGS) : g === 'guest:maria' ? [BEINGS.egpt] : []);
  async function mediaLimb() {
    const root = await mkdtemp(join(tmpdir(), 'egpt-app-media-'));
    live.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'media'));
    const L = await limb({ beingsFor, operatorName: 'An', folderOf: async () => root });
    const op = await L.pair('pixel');
    const maria = await L.pairGuest('Maria');
    const as = (t) => (m, p, b) => { L.setToken(t); return L.call(m, p, b); };
    return { ...L, root, asOp: as(op), asMaria: as(maria) };
  }
  const line = (when, kind, id, name) => `- ${when} · Ana · ${kind}${id ? ` · #${id}` : ''} · [${name}](${name})\n`;

  it('merges every node\'s index, newest first, paged by before/limit; the url serves the bytes; a line whose file is gone is left out', async () => {
    const L = await mediaLimb();
    await L.asOp('POST', 'chats', { being: 'e' });
    const names = ['20261201-100000-ana-image-m1.jpg', '20261202-100000-ana-audio-m2.ogg', '20261203-100000-ana-document-m3.pdf'];
    for (const n of names) await writeFile(join(L.root, 'media', n), `bytes of ${n}`);
    await writeFile(join(L.root, 'media', 'index.kg.md'), line('2026-12-01 10:00', 'image', 'm1', names[0]) + line('2026-12-02 10:00', 'audio', 'm2', names[1]));
    await writeFile(join(L.root, 'media', 'index.do.md'), line('2026-12-03 10:00', 'document', 'm3', names[2]) + line('2026-12-04 10:00', 'image', 'm4', '20261204-100000-ana-image-m4.jpg') + 'not an entry\n');
    const items = await (await L.asOp('GET', 'chats/app%3Aegpt/media')).json();
    expect(items.map((i) => i.name)).toEqual([...names].reverse());
    expect(items[2]).toMatchObject({ type: 'image', mime: 'image/jpeg', ts: Date.UTC(2026, 11, 1, 10), msg_id: 'm1' });
    const page = await (await L.asOp('GET', `chats/app%3Aegpt/media?limit=1&before=${items[0].ts}`)).json();
    expect(page.map((i) => i.name)).toEqual([names[1]]);
    const r = await L.asOp('GET', items[0].url.replace('/app/', ''));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(`bytes of ${names[2]}`);
  });

  it('each item has from and caption (index line, else its message in the log; first line, clipped to 80), an image its thumb_url, the operator\'s a size; ?view=1 on a PDF is inline', async () => {
    const L = await mediaLimb();
    await L.asOp('POST', 'chats', { being: 'e' });
    const long = 'x'.repeat(120);
    const names = ['20261201-100000-ana-image-m1.jpg', '20261202-100000-ana-document-m2.pdf', '20261203-100000-ana-audio-m3.ogg'];
    for (const n of names) await writeFile(join(L.root, 'media', n), 'abc');
    await writeFile(join(L.root, 'media', 'index.md'),
      line('2026-12-01 10:00', 'image', 'm1', names[0]).replace('\n', ` — first line ${long}\n`)
      + line('2026-12-02 10:00', 'document', 'm2', names[1]) + line('2026-12-03 10:00', 'audio', null, names[2]));
    const items = await (await L.asOp('GET', 'chats/app%3Aegpt/media')).json();
    const [aud, pdf, img] = items;
    expect(img).toMatchObject({ from: 'Ana', thumb_url: img.url, size: 3 });
    expect(img.caption).toHaveLength(80);
    expect(img.caption.startsWith('first line xxx')).toBe(true);
    expect(pdf).toMatchObject({ from: 'Ana', size: 3 });
    expect(pdf).not.toHaveProperty('thumb_url');
    expect(pdf).not.toHaveProperty('caption');
    expect(aud).not.toHaveProperty('caption');
    const r = await L.asOp('GET', `${pdf.url.replace('/app/', '')}?view=1`);
    expect(r.headers.get('content-disposition')).toMatch(/^inline;/);
    expect((await L.asOp('GET', pdf.url.replace('/app/', ''))).headers.get('content-disposition')).toMatch(/^attachment;/);
  });

  it('links: each url once at its newest message, trailing punctuation off, work lines and other chats not read; newest first, paged', async () => {
    const L = await mediaLimb();
    await L.asOp('POST', 'chats', { being: 'e' });
    await L.b.send('mira https://example.com/a, y (https://example.org/b).', { chatId: 'app:egpt' });
    await L.b.send('otra vez https://example.com/a', { chatId: 'app:egpt' });
    const links = await (await L.asOp('GET', 'chats/app%3Aegpt/links')).json();
    expect(links.map((l) => l.url).sort()).toEqual(['https://example.com/a', 'https://example.org/b']);
    const a = links.find((l) => l.url === 'https://example.com/a');
    expect(a).toMatchObject({ from: 'e', msg_id: expect.any(String), ts: expect.any(Number) });
    expect((await (await L.asOp('GET', 'chats/app%3Aegpt/links?limit=1')).json())).toHaveLength(1);
    expect((await (await L.asOp('GET', `chats/app%3Aegpt/links?before=${Math.min(...links.map((l) => l.ts))}`)).json())).toEqual([]);
  });

  it('a guest: its own chat, files only those its messages carry; the operator\'s chat is 404 for it, as /messages', async () => {
    const L = await mediaLimb();
    await L.asOp('POST', 'chats', { being: 'e' });
    await L.asMaria('POST', 'chats', { being: 'e' });
    await writeFile(join(L.root, 'media', '20261201-100000-ana-image-m1.jpg'), 'x');
    await writeFile(join(L.root, 'media', 'index.md'), line('2026-12-01 10:00', 'image', 'm1', '20261201-100000-ana-image-m1.jpg'));
    expect(await (await L.asMaria('GET', 'chats/app%3Ag.maria.egpt/media')).json()).toEqual([]);
    await L.b.send('see https://example.com/g', { chatId: 'app:g.maria.egpt' });
    expect((await (await L.asMaria('GET', 'chats/app%3Ag.maria.egpt/links')).json()).map((l) => l.url)).toEqual(['https://example.com/g']);
    for (const w of ['media', 'links']) expect((await L.asMaria('GET', `chats/app%3Aegpt/${w}`)).status).toBe(404);
    expect((await L.asOp('POST', 'chats/app%3Ag.maria.egpt/media')).status).toBe(404);
  });
});
