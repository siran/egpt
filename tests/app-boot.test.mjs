// app-boot.test.mjs — limbs.app through a real boot and a real loopback server: a paired device is the operator
// (it wakes a being an owner-only node keeps from strangers, and its /<handle> pair is a command), an app chat is
// a conversation under conversations/app/ seeded with its being, the reply leaves through the one sender over
// SSE, and /app/status is assembled from what the spine knows. v0.7: /app/node/work from the background registry and
// /app/node/heartbeats from the heartbeat loader, their chats named from the registry of contacts. v1.0: a guest reaches
// only a being that names it ('*' does not), in a conversation held to its folder; a DM is a conversation under app/.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-app-boot-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { APP_NOTE } from '../src/bridges/app.mjs';

let boot, emptyState, getContact, ensureContact, forkContact, getBeing, Room;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, getContact, ensureContact, forkContact, getBeing } = await import('../src/conversations-state.mjs'));
  ({ Room } = await import('../src/room-core.mjs'));
});
afterAll(async () => {
  delete process.env.EGPT_HOME;
  try { await fs.rm(_HOME, { recursive: true, force: true }); } catch {}
});

let envToken;
beforeEach(() => { envToken = process.env.BEEPER_ACCESS_TOKEN; delete process.env.BEEPER_ACCESS_TOKEN; });
afterEach(async () => {
  if (envToken !== undefined) process.env.BEEPER_ACCESS_TOKEN = envToken;
  await fs.rm(join(_HOME, 'state'), { recursive: true, force: true, maxRetries: 10 });
});

const AGENTS = {
  egpt: { configuration: 'egpt', handles: ['e', 'egpt'], body_emoji: '🐶', name: 'E' },
  wren: { configuration: 'egpt', handles: ['wren'], body_emoji: '🐦', name: 'Wren' },
};

function memIo() {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    files, dirs,
    appendFile: async (path, data) => files.set(path, `${files.get(path) ?? ''}${data}`),
    writeFile: async (path, data) => files.set(path, String(data)),
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
  };
}
function brain(turns) {
  return (opts) => ({
    sessionId: 'sess-1',
    async turn(m, onUpdate) { turns.push({ cwd: opts.cwd, m }); onUpdate?.('pensando'); return { text: `respuesta a ${m.split('\n').at(-1)}`, sessionId: 'sess-1' }; },
    close() {},
  });
}

// Owner-only: nobody but owner-1 may wake a being that has no list of its own.
async function bootApp({ app: appCfg = {}, cfg: more = {}, session = brain, state = null, startBridge = async () => { throw new Error('no Beeper on this node'); }, spawn, backgroundFile, createFrontDoor } = {}) {
  const port = await freeSafeHttpPort();
  const io = memIo();
  const turns = [], lines = [];
  const cfg = {
    node_name: 'kg', user_name: 'John',
    conversation_defaults: { allowed_users: ['owner-1'] },
    limbs: { app: { port, public_url: 'https://kg.example/app', ...appCfg } },
    agents: AGENTS,
    ...more,
  };
  let convState = state ?? emptyState();
  const node = await boot({
    readConfig: () => cfg,
    startBridge,
    makeSession: session(turns),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState,
    writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0,
    ...(spawn ? { spawn } : {}),
    ...(backgroundFile ? { backgroundFile } : {}),
    ...(createFrontDoor ? { createFrontDoor } : {}),
    log: { line: (s) => lines.push(s) },
  });
  const base =`http://127.0.0.1:${port}/app/`;
  let token = null;
  const call = (method, path, body) => fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const pairWith = async (code) => { const r = await call('POST', 'pair', { code, device: 'Pixel 8' }); token = (await r.json()).token; return r; };
  const messages = async (id) => (await (await call('GET', `chats/${id}/messages?since=0`)).json()).messages;
  return { node, io, turns, lines, base, call, pairWith, messages, token: () => token, setToken: (t) => { token = t; }, state: () => convState };
}

const settled = (msgs) => msgs.find((m) => m.from === 'e' && m.done && /respuesta a/.test(m.text));
// Every `data:` event of an SSE response, as it arrives.
function sse(href, headers) {
  const ac = new AbortController(), events = [];
  (async () => {
    const res = await fetch(href, { signal: ac.signal, headers });
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
        buf = buf.slice(i + 2);
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
  })().catch(() => {});
  return { events, close: () => ac.abort() };
}

describe('limbs.app on a node with no Beeper', () => {
  it('boots with the app as its only limb; a paired device chats with a being as the operator', async () => {
    const n = await bootApp();
    expect(n.node.appPort.owns('app:egpt')).toBe(true);
    expect(n.node.httpPort).toBeNull();
    expect(n.lines.some((l) => l.startsWith('[app] listening on'))).toBe(true);
    expect((await n.pairWith(n.node.appDevices.issue('pixel').code)).status).toBe(200);

    const chat = await (await n.call('POST', 'chats', { being: 'e' })).json();
    expect(chat).toEqual({ id: 'app:egpt', title: 'E', being: 'e', emoji: '🐶' });
    const entry = getContact(n.state(), 'app', 'app:egpt')?.entry;
    expect(Object.keys(entry.agents)).toEqual(['egpt']);
    expect(entry.agents.egpt).toMatchObject({ default: true, mode: 'on' });

    await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' });
    await vi.waitFor(async () => expect(settled(await n.messages('app:egpt'))).toBeTruthy(), { timeout: 5000 });
    expect(n.turns).toHaveLength(1);
    expect(dirname(n.turns[0].cwd)).toBe(join(_HOME, 'conversations', 'app'));
    const reply = settled(await n.messages('app:egpt'));
    expect(reply.text).toContain('hola');
    expect(reply.text).not.toMatch(/[​-‏\u{E0000}-\u{E007F}]/u);
    const transcript = n.io.files.get(join(n.turns[0].cwd, 'transcript.md')) ?? '';
    expect(transcript).toContain('hola');
    expect(transcript).toMatch(/respuesta a/);
    n.node.stop();
  });

  it('a being\'s reply reaches the app as its core alone: no stamp, no node or agent signature, no frame', async () => {
    const n = await bootApp({ cfg: { bridge_signature_open: '🌉', bridge_signature_close: '🏰', agent_signature_close: '✒️' } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'wren' });
    await n.call('POST', 'chats/app:wren/messages', { text: 'hola' });
    const said = async () => (await n.messages('app:wren')).filter((m) => m.from === 'wren');
    await vi.waitFor(async () => expect((await said()).some((m) => m.done)).toBe(true), { timeout: 5000 });
    const [reply, ...more] = await said();
    expect(more).toEqual([]);
    expect(reply.text).toMatch(/^pensando\n[\s\S]*\nrespuesta a [^\n]*: hola$/);
    expect(reply.text).not.toMatch(/🐦|🌉|🏰|✒️|[​-‏\u{E0000}-\u{E007F}]/u);
    n.node.stop();
  });

  it('a note reaches the being as a note', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'wren' });
    await n.call('POST', 'chats/app:wren/messages', { text: 'comprar pan', note: true });
    await vi.waitFor(() => expect(n.turns).toHaveLength(1), { timeout: 5000 });
    expect(n.turns[0].m).toContain(`${APP_NOTE} comprar pan`);
    const own = (await n.messages('app:wren')).find((m) => m.from === 'operator');
    expect(own).toMatchObject({ text: 'comprar pan', note: true });
    n.node.stop();
  });

  it('limbs.app.operator_name names the operator\'s lines in the transcript and the turn; the API still says from: operator', async () => {
    const n = await bootApp({ app: { operator_name: 'An' } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' });
    await vi.waitFor(async () => expect(settled(await n.messages('app:egpt'))).toBeTruthy(), { timeout: 5000 });
    const transcript = n.io.files.get(join(n.turns[0].cwd, 'transcript.md')) ?? '';
    expect(transcript).toMatch(/^An@\[E\]\.app \(\d\d:\d\d\) #\S+: hola$/m);
    expect(transcript).not.toContain('operator@');
    expect(n.turns[0].m).toMatch(/An@\[E\]\.app \(\d\d:\d\d\) #\S+: hola/);
    expect((await n.messages('app:egpt'))[0]).toMatchObject({ from: 'operator', text: 'hola' });
    n.node.stop();
  });

  it('/<handle> pair typed in the app is the operator\'s command: the code and the URL come back in the chat, and pair a second device', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    await n.call('POST', 'chats/app:egpt/messages', { text: '/e pair tablet' });
    let code;
    await vi.waitFor(async () => {
      const said = (await n.messages('app:egpt')).find((m) => m.from === 'e' && /pairing code/.test(m.text));
      code = /\b(\d{8})\b/.exec(said?.text ?? '')?.[1];
      expect(code).toBeTruthy();
      expect(said.text).toContain('https://kg.example/app');
    }, { timeout: 5000 });
    expect(n.turns).toHaveLength(0);
    expect((await n.pairWith(code)).status).toBe(200);
    expect(n.node.appDevices.list().map((d) => d.device)).toEqual(['pixel', 'tablet']);
    n.node.stop();
  });

  it('GET /app/status: node, version, head, uptime, the beings here, background work, health', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const s = await (await n.call('GET', 'status')).json();
    const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    expect(s).toEqual({
      node: 'kg', version, head: expect.any(String), uptime_s: expect.any(Number),
      beings: [{ handle: 'e', emoji: '🐶', name: 'E' }, { handle: 'wren', emoji: '🐦', name: 'Wren' }],
      background: [],
      health: { spine: 'ok' },
      you: { name: 'operator', role: 'operator' },
    });
    n.node.stop();
  });
});

// kg 2026-12-02: "[wake] wren: NO CONNECTION HOLDS app:egpt.…" — the Beeper connections were asked about the app's chat.
describe('the node (v0.7) through a real boot', () => {
  afterEach(async () => { await fs.rm(join(_HOME, 'config'), { recursive: true, force: true }); });

  it('GET /app/node/work: the background registry\'s tasks across surfaces, each chat by its name, each being by its handle, a pinned being\'s marked', async () => {
    let st = ensureContact(emptyState(), 'app', 'app:egpt', { pushedName: 'E' }).state;
    st = ensureContact(st, 'whatsapp', '!fam:beeper.local', { pushedName: 'Familia' }).state;
    const backgroundFile = join(_HOME, 'state', 'background.json');
    await fs.mkdir(dirname(backgroundFile), { recursive: true });
    const since = new Date(Date.now() - 5 * 60_000).toISOString();
    await fs.writeFile(backgroundFile, JSON.stringify({ transcriptions: [], agents: [
      { being: 'wren', surface: 'whatsapp', chatId: '!fam:beeper.local', taskId: 'b1', description: 'Crawl the docs', since },
      { being: 'egpt', surface: 'app', chatId: 'app:egpt', taskId: 'b2', taskType: 'local_bash', description: '1 command', since },
    ] }));
    const n = await bootApp({ state: st, backgroundFile, cfg: { agents: { ...AGENTS, wren: { ...AGENTS.wren, scope: 'agent/wren' } } } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const work = await (await n.call('GET', 'node/work')).json();
    expect(work.map((x) => [x.being, x.chat, x.title, x.kind, x.state, x.pinned])).toEqual(expect.arrayContaining([
      ['wren', { surface: 'whatsapp', id: '!fam:beeper.local', title: 'Familia' }, 'Crawl the docs', 'agent', 'ended', true],
      ['e', { surface: 'app', id: 'app:egpt', title: 'E' }, '1 command', 'shell', 'ended', undefined],
    ]));
    expect(work).toHaveLength(2);

    // live: a voice note being transcribed in WhatsApp reaches an operator's /app/events?node_work=1 as {node_work}
    const ac = new AbortController();
    const res = await fetch(`${n.base}events?node_work=1`, { headers: { Authorization: `Bearer ${n.token()}` }, signal: ac.signal });
    const reader = res.body.getReader();
    await new Promise((r) => setTimeout(r, 50));
    await n.node.spine.handleInbound({ body: '(voice note, 3s — being transcribed…)', from: {
      chatId: '!fam:beeper.local', chatName: 'Familia', network: 'whatsapp', userId: 'u-bea', senderName: 'Bea', isSender: false, authorized: false,
      atEStart: false, atEAnywhere: false, replyToBot: false, isReaction: false, msgKey: '77', voiceLine: 'arrival', voicePath: join(_HOME, 'a.ogg'),
    } });
    let got = '';
    for (const end = Date.now() + 3000; !got.includes('node_work') && Date.now() < end;) got += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    const ev = JSON.parse(got.split('\n').find((l) => l.startsWith('data: ') && l.includes('node_work')).slice(6));
    expect(ev.node_work).toMatchObject({ kind: 'transcription', state: 'running', being: null, chat: { surface: 'whatsapp', id: '!fam:beeper.local', title: 'Familia' }, title: 'voice note #77 from Bea' });
    n.node.stop();
  });

  it('GET /app/node/heartbeats: a room\'s beat with its chat; pause is kept in state/heartbeats-paused.json, rooms.yaml untouched', async () => {
    const st = ensureContact(emptyState(), 'app', 'app:egpt', { pushedName: 'E' }).state;
    const slug = getContact(st, 'app', 'app:egpt').slug;
    await fs.mkdir(Room.forChat('app', slug).baseDir(), { recursive: true });
    await fs.mkdir(join(_HOME, 'config'), { recursive: true });
    const rooms = ['rooms:', `  "app/${slug}":`, '    heartbeats:', '      saludo:', '        frequency: 24h', '        command: echo hola', ''].join('\n');
    await fs.writeFile(join(_HOME, 'config', 'rooms.yaml'), rooms);
    const exits = () => { const child = { stdout: { setEncoding() {}, on() {} }, on(ev, cb) { if (ev === 'exit' || ev === 'close') setTimeout(() => cb(0, null), 0); return child; } }; return child; };
    const n = await bootApp({ state: st, spawn: exits });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const beats = await (await n.call('GET', 'node/heartbeats')).json();
    const saludo = beats.find((b) => b.name === 'saludo');
    expect(saludo).toMatchObject({ chat: { surface: 'app', id: 'app:egpt', title: 'E' }, being: null, kind: 'structural', schedule: 'every 24h', paused: false, silent: false });
    expect(await (await n.call('POST', `node/heartbeats/${saludo.id}/pause`)).json()).toMatchObject({ id: saludo.id, paused: true, next_ts: null, chat: { title: 'E' } });
    expect(Object.keys(JSON.parse(await fs.readFile(join(_HOME, 'state', 'heartbeats-paused.json'), 'utf8')))).toEqual([`app/${slug}:saludo`]);
    expect(await fs.readFile(join(_HOME, 'config', 'rooms.yaml'), 'utf8')).toBe(rooms);
    expect(n.lines).toContain(`[heartbeat] app/${slug}:saludo: paused by pixel`);
    n.node.stop();
  });
});

// limbs.app.front_door: boot makes the limb's Caddy (src/tools/front-door.mjs, tested there) and stops it with the node.
describe('limbs.app.front_door through a real boot', () => {
  const doors = () => {
    const made = [];
    const create = (o) => { const d = { o, started: 0, stopped: 0, start: async () => { d.started++; }, stop: () => { d.stopped++; } }; made.push(d); return d; };
    return { made, create };
  };

  it('starts a Caddy for the limb: its domain, port 443, no email, the limb behind it; node.stop() stops it', async () => {
    const f = doors();
    const n = await bootApp({ app: { front_door: { caddy: { domain: 'NU.example.org' } } }, createFrontDoor: f.create });
    expect(f.made).toHaveLength(1);
    expect(f.made[0].o).toMatchObject({ egptHome: process.env.EGPT_HOME, domain: 'nu.example.org', port: 443, email: null, bin: null, upstream: `127.0.0.1:${new URL(n.base).port}` });
    expect(f.made[0].started).toBe(1);
    n.node.stop();
    expect(f.made[0].stopped).toBe(1);
  });

  it('a wrong front_door is said and starts nothing; none set, none made', async () => {
    const f = doors();
    const n = await bootApp({ app: { front_door: { caddy: { domain: 'not a host' } } }, createFrontDoor: f.create });
    expect(f.made).toEqual([]);
    expect(n.lines).toContain('[caddy] limbs.app.front_door: domain "not a host" is not a host name — not started');
    n.node.stop();
    const m = await bootApp({ createFrontDoor: f.create });
    expect(f.made).toEqual([]);
    m.node.stop();
  });
});

describe('an app chat on a node with two Beeper connections is the app limb\'s', () => {
  afterEach(async () => { await fs.rm(join(_HOME, 'config'), { recursive: true, force: true }); });

  it('placing it (a beat that posts there, registered at boot) is no Beeper connection\'s question: not "NO CONNECTION HOLDS"', async () => {
    const st = ensureContact(emptyState(), 'app', 'app:egpt', { pushedName: 'E' }).state;
    const slug = getContact(st, 'app', 'app:egpt').slug;
    await fs.mkdir(Room.forChat('app', slug).baseDir(), { recursive: true });
    await fs.mkdir(join(_HOME, 'config'), { recursive: true });
    await fs.writeFile(join(_HOME, 'config', 'rooms.yaml'), ['rooms:', `  "app/${slug}":`, '    heartbeats:', '      saludo:', '        frequency: 24h', '        command: echo hola', '        post: "{stdout}"', ''].join('\n'));
    const startBridge = async () => ({ async send() { return { ok: true }; }, isAlive: () => true, stop() {} });
    const exits = () => { const child = { stdout: { setEncoding() {}, on() {} }, on(ev, cb) { if (ev === 'exit' || ev === 'close') setTimeout(() => cb(0, null), 0); return child; } }; return child; };
    const n = await bootApp({ state: st, startBridge, spawn: exits, cfg: { beeper: { primary: { account: 'a@example.com', token: 'T1' }, secondary: { account: 'b@example.com', token: 'T2' } } } });
    expect(n.lines.some((l) => l.includes(`[heartbeat] app/E:saludo: fire`))).toBe(true);
    expect(n.lines.filter((l) => l.includes('NO CONNECTION HOLDS') || l.includes('app:egpt is a chat on'))).toEqual([]);
    n.node.stop();
  });
});

describe('limbs.app files (v0.2) through a real boot', () => {
  // A being that writes a file in its conversation folder and sends it with /media.
  const mediaBrain = (turns) => (opts) => ({
    sessionId: 'sess-1',
    async turn(m) {
      turns.push({ cwd: opts.cwd, m });
      await fs.mkdir(opts.cwd, { recursive: true });
      await fs.writeFile(join(opts.cwd, 'nota ñ.txt'), 'hola desde el archivo');
      return { text: 'aquí está\n/media "nota ñ.txt" la nota', sessionId: 'sess-1' };
    },
    close() {},
  });

  it('a being\'s /media in an app chat reaches the app as a message with its file; GET /app/files/<id> serves its bytes', async () => {
    const n = await bootApp({ session: mediaBrain });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    await n.call('POST', 'chats/app:egpt/messages', { text: 'mándame la nota' });
    let sent;
    await vi.waitFor(async () => {
      sent = (await n.messages('app:egpt')).find((m) => m.from === 'e' && m.file);
      expect(sent).toBeTruthy();
    }, { timeout: 5000 });
    expect(sent).toMatchObject({ text: 'la nota', file: { name: 'nota ñ.txt', mime: 'text/plain', size: Buffer.byteLength('hola desde el archivo') } });
    const r = await n.call('GET', `files/${sent.file.id}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('hola desde el archivo');
    n.node.stop();
  });

  it('an upload is saved under the conversation\'s media/ (media.save), the being\'s turn carries the caption and the media line', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'wren' });
    const conv = join(_HOME, 'conversations', 'app', getContact(n.state(), 'app', 'app:wren').slug);
    await fs.mkdir(join(conv, 'media'), { recursive: true });   // memIo's mkdir makes no real folder
    const bytes = Buffer.from('\x89PNG fake');
    const r = await fetch(`${n.base}chats/app%3Awren/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${n.token()}`, 'Content-Type': 'image/png', 'X-Filename': encodeURIComponent('foto.png'), 'X-Caption': encodeURIComponent('mira') },
      body: bytes,
    });
    expect(r.status).toBe(200);
    const { message } = await r.json();
    expect(message).toMatchObject({ from: 'operator', text: 'mira', file: { name: 'foto.png', mime: 'image/png', size: bytes.length } });
    await vi.waitFor(() => expect(n.turns).toHaveLength(1), { timeout: 5000 });
    const saved = /mira\n\(image foto\.png\) \[saved: (media\/[^\]]+\.png)\]/.exec(n.turns[0].m)?.[1];
    expect(saved).toBeTruthy();
    expect(await fs.readFile(join(conv, saved))).toEqual(bytes);
    expect(Buffer.from(await (await n.call('GET', `files/${message.file.id}`)).arrayBuffer())).toEqual(bytes);
    n.node.stop();
  });
});

describe('doors (v0.3) through a real boot: an app chat that is an alias of a conversation on another surface', () => {
  const GROUP = '!familia:beeper.com', TG = 'tg:-100', OFF = '!apagado:beeper.com', NOT_E = '!sin-e:beeper.com', SPLIT = '!viaje:beeper.com';
  // A WhatsApp group with e and wren on (each its own thread), a Telegram chat e is in, one where e is off, one without
  // e, and a /split of the group.
  function seeded() {
    let st = emptyState();
    for (const [surface, id, name] of [['whatsapp', GROUP, 'Familia'], ['telegram', TG, 'Trabajo'], ['whatsapp', OFF, 'Apagado'], ['whatsapp', NOT_E, 'Sin E']]) st = ensureContact(st, surface, id, { pushedName: name }).state;
    st.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'on', threadId: 'thread-familia' }, wren: { mode: 'on', threadId: 'thread-wren' } };
    st.contacts.telegram[TG].agents = { egpt: { mode: 'mention' } };
    st.contacts.whatsapp[OFF].agents = { egpt: { mode: 'off' } };
    st.contacts.whatsapp[NOT_E].agents = { wren: { mode: 'on' } };
    st = forkContact(st, 'whatsapp', SPLIT, GROUP, { pushedName: 'Familia viaje', transcript: 'familia-viaje' });
    st.contacts.whatsapp[SPLIT].agents = { egpt: { mode: 'on', threadId: 'thread-viaje' } };
    return st;
  }
  // Each turn: its folder and the thread it resumed. A being keeps its thread; "mándame" makes it send a file it wrote.
  const threadBrain = (turns) => (opts) => ({
    sessionId: opts.sessionId ?? 'sess-new',
    async turn(m) {
      turns.push({ cwd: opts.cwd, sessionId: opts.sessionId ?? null, m });
      if (/mándame/.test(m)) {
        await fs.mkdir(opts.cwd, { recursive: true });
        await fs.writeFile(join(opts.cwd, 'nota.txt'), 'de la familia');
        return { text: '/media nota.txt la nota', sessionId: this.sessionId };
      }
      return { text: `respuesta a ${m.split('\n').at(-1)}`, sessionId: this.sessionId };
    },
    close() {},
  });
  function beeper() {
    const spy = { onIncoming: null, streams: [], sent: [] };
    const start = async (opts) => {
      spy.onIncoming = opts.onIncoming;
      return {
        async send(text, o) { spy.sent.push({ text, chatId: o?.chatId }); return { ok: true }; },
        startStreamMessage(init, o) { const h = { chatId: o?.chatId, finals: [], update() {}, async finish(t) { this.finals.push(t); this.delivered = true; } }; spy.streams.push(h); return h; },
        isAlive: () => true, stop() {},
      };
    };
    return { spy, start };
  }
  async function bootDoors({ agents = AGENTS } = {}) {
    const { spy, start } = beeper();
    const n = await bootApp({ state: seeded(), session: threadBrain, startBridge: start, cfg: { agents, beeper: { use: 'main', main: { account: 'you@example.com', token: 'TOK' } } } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    return { ...n, spy };
  }
  const folderOf = (surface, id, state) => Room.forChat(surface, getContact(state, surface, id).slug).baseDir();
  const transcriptAt = async (path, mtime) => { await fs.mkdir(dirname(path), { recursive: true }); await fs.writeFile(path, 'x'); await fs.utimes(path, mtime, mtime); };

  it('GET /app/conversations: where the being is resident and not off, newest transcript first; not its own app chat, a /split, an off or foreign one', async () => {
    const n = await bootDoors();
    await n.call('POST', 'chats', { being: 'e' });
    const st = n.state();
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath, new Date('2026-11-01'));
    await transcriptAt(Room.forChat('telegram', getContact(st, 'telegram', TG).slug).transcriptPath, new Date('2026-11-02'));
    const list = async (being) => (await n.call('GET', `conversations?being=${being}`)).json();
    expect(await list('e')).toEqual([
      { conversation: `telegram/${TG}`, title: 'Trabajo', surface: 'telegram' },
      { conversation: `whatsapp/${GROUP}`, title: 'Familia', surface: 'whatsapp' },
    ]);
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath, new Date('2026-11-03'));
    expect((await list('e')).map((c) => c.title)).toEqual(['Familia', 'Trabajo']);
    expect((await list('wren')).map((c) => c.title)).toEqual(['Familia', 'Sin E']);
    expect((await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${OFF}` })).status).toBe(404);
    expect((await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${SPLIT}` })).status).toBe(404);
    expect((await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${NOT_E}` })).status).toBe(404);
    n.node.stop();
  });

  // kg 2026-12-02: wren's picker lacked eGPT Admin. Pinned to one instance (scope: agent/wren), wren wakes by its handle
  // where it is no resident, so its list is every conversation it is not off in. E's stays its residents'.
  it('GET /app/conversations for a being pinned to one instance (scope:): every conversation it is not off in, resident or not; a door into one reaches it', async () => {
    const n = await bootDoors({ agents: { ...AGENTS, wren: { ...AGENTS.wren, scope: 'agent/wren' } } });
    n.state().contacts.whatsapp[NOT_E].agents.wren.mode = 'off';
    const titles = async (being) => (await (await n.call('GET', `conversations?being=${being}`)).json()).map((c) => c.title).sort();
    expect(await titles('wren')).toEqual(['Apagado', 'Familia', 'Trabajo']);
    expect(await titles('e')).toEqual(['Familia', 'Trabajo']);

    const door = await (await n.call('POST', 'chats', { being: 'wren', conversation: `telegram/${TG}` })).json();
    expect(door).toMatchObject({ being: 'wren', conversation: `telegram/${TG}` });
    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola' });
    await vi.waitFor(async () => expect((await n.messages(encodeURIComponent(door.id))).some((m) => m.from === 'wren' && m.done)).toBe(true), { timeout: 5000 });
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].cwd).not.toBe(folderOf('telegram', TG, n.state()));
    expect(n.spy.streams).toEqual([]);
    n.node.stop();
  });

  it('a door is an alias in the conversation\'s own bucket: its folder, the being\'s thread; a line typed in it reaches that thread and the reply comes back to the app only; the group\'s own replies stay in the group', async () => {
    const n = await bootDoors();
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    expect(door).toEqual({ id: expect.stringMatching(/^app:egpt\.[0-9a-f]{12}$/), title: 'e.Familia', being: 'e', emoji: '🐶', conversation: `whatsapp/${GROUP}` });
    expect(n.state().contacts.whatsapp[door.id]).toEqual({ aliasOf: GROUP, transcript: 'e.Familia' });
    expect(n.state().contacts.app?.[door.id]).toBeUndefined();
    expect(getContact(n.state(), 'whatsapp', door.id).slug).toBe(getContact(n.state(), 'whatsapp', GROUP).slug);
    expect(getBeing(n.state(), 'whatsapp', door.id, 'egpt').threadId).toBe('thread-familia');
    expect((await (await n.call('GET', 'chats')).json()).map((c) => c.conversation)).toEqual([`whatsapp/${GROUP}`]);

    const folder = folderOf('whatsapp', GROUP, n.state());
    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola desde la app' });
    await vi.waitFor(async () => expect((await n.messages(encodeURIComponent(door.id))).some((m) => m.from === 'e' && m.done && /respuesta a/.test(m.text))).toBe(true), { timeout: 5000 });
    expect(n.turns).toHaveLength(1);   // e alone: wren, on in the group, takes a door's line only when named
    expect(n.turns[0]).toMatchObject({ cwd: folder, sessionId: 'thread-familia' });
    expect(n.turns[0].m).toContain('hola desde la app');
    expect(n.spy.streams).toEqual([]);
    expect(n.spy.sent).toEqual([]);
    const doorLog = n.io.files.get(join(folder, 'transcript-e.Familia.md')) ?? '';
    expect(doorLog).toMatch(/^operator@\[e\.Familia\]\.app \(\d\d:\d\d\) #\S+: hola desde la app$/m);   // typed in the app, filed in the group's folder
    expect(n.turns[0].m).toMatch(/operator@\[e\.Familia\]\.app \(/);
    expect(doorLog).toMatch(/respuesta a/);
    expect(n.io.files.get(join(folder, 'transcript.md')) ?? '').not.toContain('hola desde la app');
    expect(getBeing(n.state(), 'whatsapp', GROUP, 'egpt').threadId).toBe('thread-familia');

    await n.spy.onIncoming('hola grupo', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'w1' });
    await vi.waitFor(() => expect(n.spy.streams.filter((s) => s.finals.length)).toHaveLength(2), { timeout: 5000 });
    expect(n.spy.streams.map((s) => s.chatId)).toEqual([GROUP, GROUP]);
    expect(n.turns.slice(1).map((t) => [t.cwd, t.sessionId]).sort()).toEqual([[folder, 'thread-familia'], [folder, 'thread-wren']]);
    expect((await n.messages(encodeURIComponent(door.id))).some((m) => /hola grupo/.test(m.text))).toBe(false);
    expect(n.io.files.get(join(folder, 'transcript.md'))).toMatch(/^An@\[Familia\]\.wa \(\d\d:\d\d\) #w1: hola grupo$/m);
    n.node.stop();
  });

  // kg 2026-12-02: "w estás?" in E's door woke wren AND E. wren as on kg: unboxed, pinned to one thread for every chat.
  it('a door line opening with another being\'s handle is that being\'s alone, its reply in the door; a plain line is still the door\'s being\'s', async () => {
    const n = await bootDoors({ agents: { ...AGENTS, wren: { ...AGENTS.wren, scope: 'agent/wren', conversation_defaults: { sandboxed: false } } } });
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const folder = folderOf('whatsapp', GROUP, n.state());
    const answers = async () => (await n.messages(encodeURIComponent(door.id))).filter((m) => m.from !== 'operator' && m.done).map((m) => [m.from, m.emoji]);   // each reply from the being that said it

    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'wren estás?' });
    await vi.waitFor(async () => expect(await answers()).toHaveLength(1), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].m).toContain('estás?');
    expect(n.turns[0].cwd).not.toBe(folder);
    expect(n.turns[0].sessionId).not.toBe('thread-familia');
    expect(await answers()).toEqual([['wren', '🐦']]);

    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'y tú?' });
    await vi.waitFor(async () => expect(await answers()).toHaveLength(2), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(n.turns).toHaveLength(2);
    expect(n.turns[1]).toMatchObject({ cwd: folder, sessionId: 'thread-familia' });
    expect(await answers()).toEqual([['wren', '🐦'], ['e', '🐶']]);
    expect(n.spy.streams).toEqual([]);
    expect(n.spy.sent).toEqual([]);
    n.node.stop();
  });

  it('files in a door: an upload lands in the shared folder\'s media/, the being\'s /media there reaches the app', async () => {
    const n = await bootDoors();
    const { id } = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const folder = folderOf('whatsapp', GROUP, n.state());
    await fs.mkdir(join(folder, 'media'), { recursive: true });   // memIo's mkdir makes no real folder
    const bytes = Buffer.from('\x89PNG familia');
    const r = await fetch(`${n.base}chats/${encodeURIComponent(id)}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${n.token()}`, 'Content-Type': 'image/png', 'X-Filename': 'foto.png', 'X-Caption': 'mira' },
      body: bytes,
    });
    expect(r.status).toBe(200);
    const { message } = await r.json();
    await vi.waitFor(() => expect(n.turns).toHaveLength(1), { timeout: 5000 });
    const saved = /mira\n\(image foto\.png\) \[saved: (media\/[^\]]+\.png)\]/.exec(n.turns[0].m)?.[1];
    expect(saved).toBeTruthy();
    expect(await fs.readFile(join(folder, saved))).toEqual(bytes);
    expect(n.turns[0]).toMatchObject({ cwd: folder, sessionId: 'thread-familia' });
    expect(Buffer.from(await (await n.call('GET', `files/${message.file.id}`)).arrayBuffer())).toEqual(bytes);

    await n.call('POST', `chats/${encodeURIComponent(id)}/messages`, { text: 'mándame la nota' });
    let sent;
    await vi.waitFor(async () => {
      sent = (await n.messages(encodeURIComponent(id))).find((m) => m.from === 'e' && m.file);
      expect(sent).toBeTruthy();
    }, { timeout: 5000 });
    expect(sent).toMatchObject({ text: 'la nota', file: { name: 'nota.txt' } });
    expect(await (await n.call('GET', `files/${sent.file.id}`)).text()).toBe('de la familia');
    expect(n.spy.streams).toEqual([]);
    n.node.stop();
  });

  it('GET /app/folder (v1.2): a door lists the conversation\'s own folder as kg.familia.e; the conversation by its id as kg.familia; an unknown one 404', async () => {
    const n = await bootDoors();
    const { id } = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const folder = folderOf('whatsapp', GROUP, n.state());
    await fs.mkdir(join(folder, 'desktop'), { recursive: true });
    await fs.writeFile(join(folder, 'desktop', 'tarea.md'), '# tarea');
    const list = async (conversation, path = '') => n.call('GET', `folder?conversation=${encodeURIComponent(conversation)}&path=${encodeURIComponent(path)}`);
    const door = await (await list(id, 'desktop')).json();
    expect(door).toMatchObject({ conversation: id, title: 'kg.familia.e', path: 'desktop', entries: [{ name: 'tarea.md', type: 'file', size: 7 }] });
    const own = await (await list(`whatsapp/${GROUP}`, 'desktop')).json();
    expect(own).toMatchObject({ title: 'kg.familia', entries: door.entries.map(({ id: _, ...e }) => e) });
    expect(await (await n.call('GET', `files/${own.entries[0].id}`)).text()).toBe('# tarea');
    expect((await list('whatsapp/!nadie:beeper.com')).status).toBe(404);
    expect((await list('../whatsapp/x')).status).toBe(404);
    n.node.stop();
  });
});

describe('reactions in an app chat through a real boot: the emoji train and the steer ack, as on Beeper', () => {
  // A turn held open until `release()`; `entered`: the model has it (the pool marks a turn live before handing it over).
  // A line handed into it is taken by the model at once (the CLI's replay).
  function heldBrain() {
    let release, enter;
    const gate = new Promise((r) => { release = r; });
    const entered = new Promise((r) => { enter = r; });
    const injected = [];
    const session = (turns) => () => ({
      sessionId: 'sess-1',
      async turn(m) { turns.push({ m }); enter(); await gate; return { text: `respuesta a ${m.split('\n').at(-1)}`, sessionId: 'sess-1' }; },
      inject(m) { injected.push(m); return { ack: Promise.resolve({ ok: true }) }; },
      close() {},
    });
    return { session, release: () => release(), entered, injected };
  }
  // Every data event of an SSE stream, as it arrives.
  // What a message showed, frame by frame: its reactions, '' for none.
  const shownOn = (events, id) => events.filter((e) => e.id === id).map((e) => (e.reactions ?? []).map((r) => `${r.emoji}${r.by}`).join(' '));
  const squash = (xs) => xs.filter((x, i) => x !== xs[i - 1]);
  const BACKSTOP = { timeout: 15_000 };   // every wait is on an event or a condition; this only bounds a failure
  const FRAMES = { dispatch: { thinking_frames: ['🤔', '🤓'], thinking_frame_ms: 30 } };
  const TWO_BEEPER = { beeper: { primary: { account: 'a@example.com', token: 'T1' }, secondary: { account: 'b@example.com', token: 'T2' } } };
  const fakeBeeper = async () => ({ async send() { return { ok: true }; }, isAlive: () => true, stop() {} });
  const TOPOLOGIES = [['with no Beeper', {}], ['beside two Beeper connections', { cfg: TWO_BEEPER, startBridge: fakeBeeper }]];

  for (const [where, more] of TOPOLOGIES) {
    it(`REPRODUCE (${where}): the operator's line carries the train while the turn runs — 👾, 🤔, its frames — and it is off once the reply settles`, async () => {
      const b = heldBrain();
      const n = await bootApp({ session: b.session, ...more, cfg: { ...FRAMES, ...more.cfg } });
      await n.pairWith(n.node.appDevices.issue('pixel').code);
      await n.call('POST', 'chats', { being: 'e' });
      const chat = sse(`${n.base}chats/app%3Aegpt/events?since=0`, { Authorization: `Bearer ${n.token()}` });
      const { message: mine } = await (await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' })).json();
      await vi.waitFor(() => expect(shownOn(chat.events, mine.id)).toContain('🤓e'), BACKSTOP);
      expect(squash(shownOn(chat.events, mine.id)).slice(0, 4)).toEqual(['', '👾e', '🤔e', '🤓e']);
      await b.entered;
      expect(n.turns).toHaveLength(1);
      b.release();
      await vi.waitFor(async () => expect(settled(await n.messages('app:egpt'))).toBeTruthy(), BACKSTOP);
      await vi.waitFor(() => expect(shownOn(chat.events, mine.id).at(-1)).toBe(''), BACKSTOP);
      const own = (await n.messages('app:egpt')).find((m) => m.id === mine.id);
      expect(own.reactions).toEqual([]);
      expect(own.edited).toBe(false);
      chat.close();
      n.node.stop();
    });
  }

  it('REPRODUCE: a line steered into the live turn gets ✍️, then 👍 once the model took it; no turn of its own', async () => {
    const b = heldBrain();
    const n = await bootApp({ session: b.session });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    const chat = sse(`${n.base}chats/app%3Aegpt/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' });
    await b.entered;   // not the 🤔: it goes on before the turn reaches the model, and a line before that queues
    const { message: more } = await (await n.call('POST', 'chats/app:egpt/messages', { text: 'y también esto' })).json();
    await vi.waitFor(() => expect(shownOn(chat.events, more.id).at(-1)).toBe('👍e'), BACKSTOP);
    expect(squash(shownOn(chat.events, more.id))).toEqual(['', '✍️e', '👍e']);
    expect(b.injected).toEqual([expect.stringContaining('y también esto')]);
    b.release();
    await vi.waitFor(async () => expect(settled(await n.messages('app:egpt'))).toBeTruthy(), BACKSTOP);
    expect(n.turns).toHaveLength(1);
    expect((await n.messages('app:egpt')).find((m) => m.id === more.id).reactions).toEqual([{ emoji: '👍', by: 'e' }]);
    chat.close();
    n.node.stop();
  });

  it('REPRODUCE: /app/events says the settled reply once; the train on the line is no notification', async () => {
    const b = heldBrain();
    const n = await bootApp({ session: b.session, cfg: FRAMES });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    const chat = sse(`${n.base}chats/app%3Aegpt/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    const all = sse(`${n.base}events`, { Authorization: `Bearer ${n.token()}` });
    const { message: mine } = await (await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' })).json();
    await vi.waitFor(() => expect(shownOn(chat.events, mine.id)).toContain('🤓e'), BACKSTOP);
    b.release();
    await vi.waitFor(() => expect(shownOn(chat.events, mine.id).at(-1)).toBe(''), BACKSTOP);
    // A later being line closes the window: the feed is one ordered queue, so a notification for the train would come first.
    await n.node.appPort.send('app:egpt', 'fin', { persona: 'egpt' });
    await vi.waitFor(() => expect(all.events.at(-1)?.message.text).toBe('fin'), BACKSTOP);
    expect(all.events.map((e) => [e.chat.id, e.message.from])).toEqual([['app:egpt', 'e'], ['app:egpt', 'e']]);
    expect(all.events[0].message.text).toMatch(/^respuesta a .*: hola$/);
    chat.close();
    all.close();
    n.node.stop();
  });
});

describe('guests and DMs (v1.0) through a real boot', () => {
  // E takes Maria by name; Wren takes '*', which is anyone but a guest.
  const GUESTED = { egpt: { ...AGENTS.egpt, conversation_defaults: { allowed_users: ['guest:maria'] } }, wren: { ...AGENTS.wren, conversation_defaults: { allowed_users: ['*'] } } };
  const BACKSTOP = { timeout: 15_000 };
  async function withGuest() {
    const n = await bootApp({ app: { operator_name: 'An' }, cfg: { agents: GUESTED } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const op = n.token();
    await n.pairWith(n.node.appDevices.issue(null, { guest: 'Maria' }).code);
    const maria = n.token();
    const as = (t) => (m, p, b) => { n.setToken(t); return n.call(m, p, b); };
    return { ...n, op, maria, asOp: as(op), asMaria: as(maria) };
  }
  const said = async (n, chatId, from) => (await n.messages(chatId)).filter((m) => m.from === from && m.done);

  it("REPRODUCE: a being with '*' is neither offered to a guest nor answers it; one naming guest:maria does, its conversation reader + sandboxed", async () => {
    const n = await withGuest();
    expect(await (await n.asMaria('GET', 'status')).json()).toEqual({
      node: 'kg', version: expect.any(String), you: { name: 'Maria', role: 'guest' }, beings: [{ handle: 'e', emoji: '🐶', name: 'E' }], operator: { name: 'An' },
    });
    expect((await n.asMaria('POST', 'chats', { being: 'wren' })).status).toBe(404);
    expect(await (await n.asMaria('POST', 'chats', { being: 'e' })).json()).toEqual({ id: 'app:g.maria.egpt', title: 'E', being: 'e', emoji: '🐶' });
    const entry = getContact(n.state(), 'app', 'app:g.maria.egpt')?.entry;
    expect(entry.agents).toEqual({ egpt: { default: true, mode: 'on', access_level: 'reader', sandboxed: true } });
    expect(entry.public_commands).toEqual([]);
    await n.asMaria('POST', 'chats/app:g.maria.egpt/messages', { text: '@wren hola' });
    await vi.waitFor(async () => expect(await said(n, 'app:g.maria.egpt', 'e')).toHaveLength(1), BACKSTOP);
    expect(await said(n, 'app:g.maria.egpt', 'wren')).toEqual([]);
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].cwd).toBe(join(_HOME, 'conversations', 'app', 'e.maria'));
    expect(n.io.files.get(join(n.turns[0].cwd, 'transcript.md'))).toMatch(/^Maria@\[e\.maria\]\.app \(\d\d:\d\d\) #\S+: @wren hola$/m);
    // a guest's /<handle> command is no command: no pairing code, no device list
    await n.asMaria('POST', 'chats/app:g.maria.egpt/messages', { text: '/e pair guest Juan' });
    await vi.waitFor(async () => expect(await said(n, 'app:g.maria.egpt', 'e')).toHaveLength(2), BACKSTOP);
    expect((await n.messages('app:g.maria.egpt')).some((m) => /pairing code/.test(m.text))).toBe(false);
    expect(n.node.appDevices.list().map((d) => d.device)).toEqual(['pixel', 'guest:maria']);
    expect((await (await n.asOp('GET', 'chats')).json())).toEqual([]);
    n.node.stop();
  });

  it('a DM: conversations/app/dm.maria, An@ and Maria@[dm.maria].app in its transcript, each line on the other\'s /app/events; a being only when named at the start and admitted', async () => {
    const n = await withGuest();
    const dm = await (await n.asOp('POST', 'chats', { person: 'guest:maria' })).json();
    expect(dm).toEqual({ id: 'app:dm.maria', title: 'Maria', being: null, emoji: '', kind: 'dm', person: { id: 'guest:maria', name: 'Maria' } });
    const held = { access_level: 'reader', sandboxed: true };
    expect(getContact(n.state(), 'app', 'app:dm.maria')?.entry.agents).toEqual({ egpt: held, wren: held });
    const toMaria = sse(`${n.base}events`, { Authorization: `Bearer ${n.maria}` });
    const toOp = sse(`${n.base}events`, { Authorization: `Bearer ${n.op}` });
    await new Promise((r) => setTimeout(r, 100));
    await n.asOp('POST', 'chats/app%3Adm.maria/messages', { text: 'hola Maria' });
    await vi.waitFor(() => expect(toMaria.events.map((e) => e.message.text)).toEqual(['hola Maria']), BACKSTOP);
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'hola An' });
    await vi.waitFor(() => expect(toOp.events.map((e) => e.message.text)).toEqual(['hola An']), BACKSTOP);
    expect(toMaria.events[0]).toMatchObject({ chat: { id: 'app:dm.maria', title: 'An', kind: 'dm', person: { id: 'an@kg', name: 'An' } }, message: { from: 'operator', name: 'An' } });
    expect(toOp.events[0]).toMatchObject({ chat: { id: 'app:dm.maria', title: 'Maria', kind: 'dm', person: { id: 'guest:maria', name: 'Maria' } }, message: { from: 'guest:maria', name: 'Maria' } });
    const transcript = () => n.io.files.get(join(_HOME, 'conversations', 'app', 'dm.maria', 'transcript.md')) ?? '';
    await vi.waitFor(() => {
      expect(transcript()).toMatch(/^An@\[dm\.maria\]\.app \(\d\d:\d\d\) #\S+: hola Maria$/m);
      expect(transcript()).toMatch(/^Maria@\[dm\.maria\]\.app \(\d\d:\d\d\) #\S+: hola An$/m);
    }, BACKSTOP);
    expect(n.turns).toEqual([]);
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: '@wren ¿estás?' });
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'y tú, @e?' });
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: '@e ¿estás?' });
    await vi.waitFor(async () => expect(await said(n, 'app:dm.maria', 'e')).toHaveLength(1), BACKSTOP);
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].cwd).toBe(join(_HOME, 'conversations', 'app', 'dm.maria'));
    expect(n.turns[0].m).toMatch(/¿estás\?$/);
    expect(await said(n, 'app:dm.maria', 'wren')).toEqual([]);
    await vi.waitFor(() => {
      expect(toOp.events.filter((e) => e.message.from === 'e')).toHaveLength(1);
      expect(toMaria.events.filter((e) => e.message.from === 'e')).toHaveLength(1);
    }, BACKSTOP);
    toMaria.close();
    toOp.close();
    n.node.stop();
  });
});

describe('the phone (v1.1) through a real boot', () => {
  const BACKSTOP = { timeout: 15_000 };
  const N = { key: '0|com.whatsapp|1|ana|1', app: 'com.whatsapp', app_label: 'WhatsApp', title: 'Ana', text: 'hola, ¿vienes?', ts: Date.now() - 60_000, category: 'msg' };

  it('the mirror: conversations/app/phone, no being on, its lines 📱 <app_label>@[phone].app with no id; no turn; the text in the transcript alone', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    expect((await n.call('POST', 'phone/notifications', [N, { ...N, key: 'k2', app: 'com.google.android.gm', app_label: 'Gmail', title: 'Factura', text: null }])).status).toBe(204);
    const transcript = () => n.io.files.get(join(_HOME, 'conversations', 'app', 'phone', 'transcript.md')) ?? '';
    await vi.waitFor(() => {
      expect(transcript()).toMatch(/^📱 WhatsApp@\[phone\]\.app \(\d\d:\d\d\): Ana — hola, ¿vienes\?$/m);
      expect(transcript()).toMatch(/^📱 Gmail@\[phone\]\.app \(\d\d:\d\d\): Factura$/m);
    }, BACKSTOP);
    const entry = getContact(n.state(), 'app', 'app:phone');
    expect(entry.slug).toBe('phone');
    expect(Object.keys(entry.entry.agents ?? {})).toEqual([]);
    await new Promise((r) => setTimeout(r, 100));
    expect(n.turns).toEqual([]);
    expect(n.lines.join('\n')).not.toMatch(/vienes|Factura/);
    expect(await (await n.call('GET', 'chats')).json()).toEqual([]);
    n.node.stop();
  });

  it('limbs.app.phone.beings (by handle or key) may ask; another being is refused; each ask a line of state/phone-audit.jsonl', async () => {
    const n = await bootApp({ app: { phone: { beings: ['e'] } } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'phone/notifications', [N]);
    const got = await n.node.appPhone.ask({ being: 'egpt', cap: 'notifications', args: { n: 5 } });
    expect(got).toEqual({ ok: true, data: [{ app: 'com.whatsapp', app_label: 'WhatsApp', title: 'Ana', text: 'hola, ¿vienes?', ts: N.ts, category: 'msg' }] });
    expect(await n.node.appPhone.ask({ being: 'wren', cap: 'battery', args: {} })).toEqual({ ok: false, reason: 'not-allowed', detail: 'wren is not in limbs.app.phone.beings' });
    expect(await n.node.appPhone.ask({ being: 'egpt', cap: 'battery', args: {} })).toMatchObject({ ok: false, reason: 'no-phone' });
    await n.node.appPhone.flush();
    const audit = (await fs.readFile(join(_HOME, 'state', 'phone-audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(audit.map(({ being, cap, ok, error }) => [being, cap, ok, error ?? null])).toEqual([['egpt', 'notifications', true, null], ['wren', 'battery', false, 'not-allowed'], ['egpt', 'battery', false, 'no-phone']]);
    n.node.stop();
  });
});
