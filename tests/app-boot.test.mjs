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
import { dirname, join, basename } from 'node:path';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { APP_NOTE } from '../src/bridges/app.mjs';
import { withMediaLines, savedEntry } from '../src/bridges/limb-intake.mjs';
import { hasNodeSignature } from '../src/node-signature.mjs';
import { crossAccountMsgKey } from '../src/bridges/beeper.mjs';
import { startTelegramBridge } from '../src/bridges/telegram.mjs';
import { createSignal } from './event-signal.mjs';

// What each fake below records calls emit(); until() re-checks after every emit (no clock).
const { emit, until } = createSignal();
// The turn (and the reply it wrote) is over: nothing queued, no turn in flight.
const idle = (n) => n.node.spine.idle();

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
    appendFile: async (path, data) => { files.set(path, `${files.get(path) ?? ''}${data}`); emit(); },
    writeFile: async (path, data) => { files.set(path, String(data)); emit(); },
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); emit(); },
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
async function bootApp({ app: appCfg = {}, cfg: more = {}, session = brain, state = null, startBridge = async () => { throw new Error('no Beeper on this node'); }, spawn, backgroundFile, createFrontDoor, createSyncthing, io: ioOf = (io) => io, telegram = null, exit } = {}) {
  const port = await freeSafeHttpPort();
  const io = ioOf(memIo());
  const turns = [], lines = [];
  for (const list of [turns, lines]) { const push = list.push; Object.defineProperty(list, 'push', { value: (...a) => { const r = push.apply(list, a); emit(); return r; } }); }
  const cfg = {
    node_name: 'kg', user_name: 'John',
    conversation_defaults: { allowed_users: ['owner-1'] },
    limbs: { app: { port, public_url: 'https://kg.example/app', ...appCfg }, ...(telegram ? { telegram: { main: {} } } : {}) },
    agents: AGENTS,
    ...more,
  };
  if (telegram) {   // the real limb over a fake Bot API
    await fs.mkdir(join(_HOME, 'secrets'), { recursive: true });
    await fs.writeFile(join(_HOME, 'secrets', 'telegram-main.token'), '123456:FAKE-bot-token\n');
  }
  let convState = state ?? emptyState();
  const node = await boot({
    readConfig: () => cfg,
    startBridge,
    ...(telegram ? { startTelegram: (opts) => startTelegramBridge({ ...opts, fetch: telegram.fetch }) } : {}),
    makeSession: session(turns),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState,
    writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0,
    ...(exit ? { exit } : {}),
    ...(spawn ? { spawn } : {}),
    ...(backgroundFile ? { backgroundFile } : {}),
    ...(createFrontDoor ? { createFrontDoor } : {}),
    ...(createSyncthing ? { createSyncthing } : {}),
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
        if (data) { events.push(JSON.parse(data.slice(6))); emit(); }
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
    await idle(n);
    expect(settled(await n.messages('app:egpt'))).toBeTruthy();
    expect(n.turns).toHaveLength(1);
    expect(dirname(n.turns[0].cwd)).toBe(join(_HOME, 'conversations', 'app'));
    const reply = settled(await n.messages('app:egpt'));
    expect(reply.text).toContain('hola');
    expect(reply.text).not.toMatch(/[​-‏\u{E0000}-\u{E007F}]/u);
    const transcript = n.io.files.get(join(n.turns[0].cwd, 'transcript.kg.md')) ?? '';
    expect(transcript).toContain('hola');
    expect(transcript).toMatch(/respuesta a/);
    await n.node.stop();
  });

  it('a being\'s reply reaches the app as its core alone: no stamp, no node or agent signature, no frame', async () => {
    const n = await bootApp({ cfg: { bridge_signature_open: '🌉', bridge_signature_close: '🏰', agent_signature_close: '✒️' } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'wren' });
    await n.call('POST', 'chats/app:wren/messages', { text: 'hola' });
    const said = async () => (await n.messages('app:wren')).filter((m) => m.from === 'wren');
    await idle(n);
    expect((await said()).some((m) => m.done)).toBe(true);
    const [reply, ...more] = await said();
    expect(more).toEqual([]);
    expect(reply.text).toMatch(/^pensando\n[\s\S]*\nrespuesta a [^\n]*: hola$/);
    expect(reply.text).not.toMatch(/🐦|🌉|🏰|✒️|[​-‏\u{E0000}-\u{E007F}]/u);
    await n.node.stop();
  });

  it('a note reaches the being as a note', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'wren' });
    await n.call('POST', 'chats/app:wren/messages', { text: 'comprar pan', note: true });
    await until(() => expect(n.turns).toHaveLength(1));
    expect(n.turns[0].m).toContain(`${APP_NOTE} comprar pan`);
    const own = (await n.messages('app:wren')).find((m) => m.from === 'operator');
    expect(own).toMatchObject({ text: 'comprar pan', note: true });
    await n.node.stop();
  });

  it('limbs.app.operator_name names the operator\'s lines in the transcript and the turn; the API still says from: operator', async () => {
    const n = await bootApp({ app: { operator_name: 'An' } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' });
    await idle(n);
    expect(settled(await n.messages('app:egpt'))).toBeTruthy();
    const transcript = n.io.files.get(join(n.turns[0].cwd, 'transcript.kg.md')) ?? '';
    expect(transcript).toMatch(/^An@\[E\]\.app \(\d\d:\d\d\) #\S+: hola$/m);
    expect(transcript).not.toContain('operator@');
    expect(n.turns[0].m).toMatch(/An@\[E\]\.app \(\d\d:\d\d\) #\S+: hola/);
    expect((await n.messages('app:egpt'))[0]).toMatchObject({ from: 'operator', text: 'hola' });
    await n.node.stop();
  });

  it('/<handle> pair typed in the app is the operator\'s command: the code and the URL come back in the chat, and pair a second device', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    await n.call('POST', 'chats/app:egpt/messages', { text: '/e pair tablet' });
    await idle(n);
    const said = (await n.messages('app:egpt')).find((m) => m.from === 'e' && /pairing code/.test(m.text));
    const code = /\b(\d{8})\b/.exec(said?.text ?? '')?.[1];
    expect(code).toBeTruthy();
    expect(said.text).toContain('https://kg.example/app');
    expect(n.turns).toHaveLength(0);
    expect((await n.pairWith(code)).status).toBe(200);
    expect(n.node.appDevices.list().map((d) => d.device)).toEqual(['pixel', 'tablet']);
    await n.node.stop();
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
      server: expect.objectContaining({ memory: { free_bytes: expect.any(Number), total_bytes: expect.any(Number) }, process: { rss_bytes: expect.any(Number), heap_used_bytes: expect.any(Number) } }),
      you: { name: 'operator', role: 'operator' },
    });
    await n.node.stop();
  });

  it('POST /app/node/restart leaves through the one lifecycle exit: 43, after the drain, never in this test; a guest is refused', async () => {
    const exits = [];
    const n = await bootApp({ exit: (code) => { exits.push(code); emit(); } });
    const guest = n.node.appDevices.issue(null, { guest: 'Maria' }).code;
    await n.pairWith(guest);
    expect((await n.call('POST', 'node/restart', { confirm: true })).status).toBe(403);
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    expect((await n.call('POST', 'node/restart', {})).status).toBe(400);
    expect(exits).toEqual([]);
    const r = await n.call('POST', 'node/restart', { confirm: true });
    expect([r.status, await r.json()]).toEqual([202, { restarting: true }]);
    await until(() => expect(exits).toEqual([43]));
    await n.node.stop();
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
    await n.node.spine.handleInbound({ body: '(voice note, 3s — being transcribed…)', from: {
      chatId: '!fam:beeper.local', chatName: 'Familia', network: 'whatsapp', userId: 'u-bea', senderName: 'Bea', isSender: false, authorized: false,
      atEStart: false, atEAnywhere: false, replyToBot: false, isReaction: false, msgKey: '77', voiceLine: 'arrival', voicePath: join(_HOME, 'a.ogg'),
    } });
    let got = '';
    while (!got.includes('node_work')) { const { value, done } = await reader.read(); if (done) break; got += new TextDecoder().decode(value); }
    ac.abort();
    const ev = JSON.parse(got.split('\n').find((l) => l.startsWith('data: ') && l.includes('node_work')).slice(6));
    expect(ev.node_work).toMatchObject({ kind: 'transcription', state: 'running', being: null, chat: { surface: 'whatsapp', id: '!fam:beeper.local', title: 'Familia' }, title: 'voice note #77 from Bea' });
    await n.node.stop();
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
    await n.node.stop();
  });

  it('a booted node: create a beat from a suggestion, edit it, delete it, through /app/node/heartbeats, the files on disk', async () => {
    const st = ensureContact(emptyState(), 'app', 'app:egpt', { pushedName: 'E' }).state;
    const slug = getContact(st, 'app', 'app:egpt').slug;
    const folder = join(Room.forChat('app', slug).baseDir(), 'heartbeats');
    await fs.mkdir(dirname(folder), { recursive: true });
    const n = await bootApp({ state: st });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const sugg = await (await n.call('GET', 'node/heartbeats/suggestions')).json();
    const chat = sugg.chats.find((c) => c.ns === `app/${slug}`);
    expect(chat).toMatchObject({ title: 'E', being: null, beings: [] });
    const tmpl = sugg.templates.find((t) => t.key === 'daily-summary');
    expect(sugg.templates.map((t) => t.key)).not.toContain('weekly-review');

    // an unedited template still says HANDLE: refused, nothing left on disk
    const bad = await n.call('POST', 'node/heartbeats/new', { ns: chat.ns, name: 'resumen', yaml: tmpl.yaml });
    expect(bad.status).toBe(409);
    expect(await fs.readdir(folder).catch(() => [])).toEqual([]);

    const yaml = tmpl.yaml.replace('HANDLE', 'egpt');
    const made = await (await n.call('POST', 'node/heartbeats/new', { ns: chat.ns, name: 'resumen', yaml })).json();
    expect(made).toMatchObject({ name: 'resumen', paused: true, editable: true, schedule: expect.stringMatching(/^daily at 09:00 /), chat: { title: 'E' }, being: 'e' });
    const files = await fs.readdir(folder);
    expect(files).toHaveLength(1);
    const file = join(folder, files[0]);
    expect(await fs.readFile(file, 'utf8')).toBe(yaml);
    expect(Object.keys(JSON.parse(await fs.readFile(join(_HOME, 'state', 'heartbeats-paused.json'), 'utf8')))).toEqual([`app/${slug}:resumen`]);

    expect(await (await n.call('GET', `node/heartbeats/${made.id}/yaml`)).json()).toEqual({ yaml });
    const edited = yaml.replace('09:00', '10:30');
    const saved = await (await n.call('PUT', `node/heartbeats/${made.id}/yaml`, { yaml: edited })).json();
    expect(saved).toMatchObject({ id: made.id, paused: true, schedule: expect.stringContaining('daily at 10:30') });
    expect(await fs.readFile(file, 'utf8')).toBe(edited);
    const refused = await n.call('PUT', `node/heartbeats/${made.id}/yaml`, { yaml: 'frequency: nonsense\n' });
    expect(refused.status).toBe(409);
    expect(await fs.readFile(file, 'utf8')).toBe(edited);

    expect(await (await n.call('DELETE', `node/heartbeats/${made.id}`)).json()).toEqual({ id: made.id, deleted: true });
    expect(await fs.readdir(folder)).toEqual(['.deleted']);
    const kept = await fs.readdir(join(folder, '.deleted'));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(new RegExp(`^${files[0].replace(/\.yaml$/, '').replace(/\./g, '\\.')}\\.\\d{4}-.*\\.yaml$`));
    expect(await fs.readFile(join(folder, '.deleted', kept[0]), 'utf8')).toBe(edited);
    expect((await (await n.call('GET', 'node/heartbeats')).json()).map((b) => b.name)).not.toContain('resumen');
    await n.node.stop();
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
    await n.node.stop();
    expect(f.made[0].stopped).toBe(1);
  });

  it('a wrong front_door is said and starts nothing; none set, none made', async () => {
    const f = doors();
    const n = await bootApp({ app: { front_door: { caddy: { domain: 'not a host' } } }, createFrontDoor: f.create });
    expect(f.made).toEqual([]);
    expect(n.lines).toContain('[caddy] limbs.app.front_door: domain "not a host" is not a host name — not started');
    await n.node.stop();
    const m = await bootApp({ createFrontDoor: f.create });
    expect(f.made).toEqual([]);
    await m.node.stop();
  });
});

// GET /app/notes `replicas`: the other nodes the notes folder is shared with, from Syncthing's own wiring.
describe('GET /app/notes replicas through a real boot', () => {
  const ID_NU = 'AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH', ID_KG = 'HHHHHHH-GGGGGGG-FFFFFFF-EEEEEEE-DDDDDDD-CCCCCCC-BBBBBBB-AAAAAAA';
  const replicasOf = async (cfg, createSyncthing) => {
    const n = await bootApp({ cfg, createSyncthing });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const body = await (await n.call('GET', 'notes?since=0')).json();
    await n.node.stop();
    return body;
  };
  const sync = (o = {}) => ({ sync: { enabled: true, chats: 'all', nodes: { kg: ID_KG, nu: ID_NU }, ...o } });
  const fake = (o) => ({ start: async () => {}, stop() {}, notesReplicas: () => (o.notes ? ['nu'] : null) });

  it('sync on with notes: the peers; sync.notes false or sync off: no key', async () => {
    expect((await replicasOf(sync(), fake)).replicas).toEqual(['nu']);
    expect(Object.keys(await replicasOf(sync({ notes: false }), fake))).toEqual(['notes', 'now']);
    expect(Object.keys(await replicasOf({}, fake))).toEqual(['notes', 'now']);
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
    await n.node.stop();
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
    await idle(n);
    const sent = (await n.messages('app:egpt')).find((m) => m.from === 'e' && m.file);
    expect(sent).toBeTruthy();
    expect(sent).toMatchObject({ text: 'la nota', file: { name: 'nota ñ.txt', mime: 'text/plain', size: Buffer.byteLength('hola desde el archivo') } });
    const r = await n.call('GET', `files/${sent.file.id}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('hola desde el archivo');
    await n.node.stop();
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
    await until(() => expect(n.turns).toHaveLength(1));
    const saved = /mira\n\(image foto\.png\) \[saved: (media\/[^\]]+\.png)\]/.exec(n.turns[0].m)?.[1];
    expect(saved).toBeTruthy();
    expect(await fs.readFile(join(conv, saved))).toEqual(bytes);
    expect(Buffer.from(await (await n.call('GET', `files/${message.file.id}`)).arrayBuffer())).toEqual(bytes);
    await n.node.stop();
  });
});

// A fake Bot API for the real Telegram limb: the bot's posts come back as the messages Telegram makes of them (the bot as sender).
function fakeBotApi() {
  const calls = [], me = { id: 99, is_bot: true, username: 'edw_bot', can_read_all_group_messages: true };
  const chat = { id: -100, type: 'supergroup', title: 'Trabajo' };
  const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
  let next = 600;
  const posts = new Map([[5, { message_id: 5, chat, from: { id: 77, first_name: 'Pedro' }, text: 'buen día' }]]);
  const kept = (m) => { posts.set(m.message_id, m); return ok(m); };
  const plain = (t) => String(t).replace(/<[^<>]*>/g, (tag) => (/^<\/?(b|i|a|code|pre|blockquote)\b/.test(tag) ? '' : tag)).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  const api = { calls, failing: false, of: (m) => calls.filter((c) => c.method === m).map((c) => c.body) };
  const fields = (form) => Object.fromEntries([...form.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : { name: v.name }]));
  const date = () => Math.floor(Date.now() / 1000);
  const answers = {
    getMe: () => ok(me),
    sendMessage: (b) => kept({ message_id: next++, date: date(), chat, from: me, text: plain(b.text), ...(b.reply_parameters ? { reply_to_message: { ...posts.get(b.reply_parameters.message_id), reply_to_message: undefined } } : {}) }),
    editMessageText: (b) => kept({ ...posts.get(b.message_id), text: plain(b.text) }),
    sendDocument: (b) => ok({ message_id: next++, date: date(), chat, from: me, ...(b.caption ? { caption: b.caption } : {}), document: { file_id: 'F1', file_name: b.document.name, mime_type: 'text/plain' } }),
    getFile: (b) => ok({ file_id: b.file_id, file_path: `docs/${b.file_id}` }),
  };
  api.fetch = async (url, init) => {
    if (url.includes('/file/bot')) return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('contenido').buffer };
    const method = url.split('/').pop();
    const body = init.body instanceof FormData ? fields(init.body) : JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'getUpdates') return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    if (api.failing && method.startsWith('send')) return { status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) };
    return answers[method](body);
  };
  return api;
}

describe('doors (v0.3; v1.3: the app as a client of the chat) through a real boot: an app chat that is an alias of a conversation on another surface', () => {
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
  // Option B (operator 2026-12-04): each Beeper connection's bridge by its token (P: primary, the operator's own; S: secondary,
  // the mouth). A send answers with the id the chat gives it and keeps that id as its own (wasSentByUs), as beeper.mjs's
  // confirmedId and _sentIds — but not a send with own: false (an app door's line).
  // `mouth`: the group as each account holds it (reply-follows-the-arrival.test.mjs's shape), so the secondary is the
  // mouth there: An (P) and Rodz (S) with Maria and Pedro, each account its own room; S's copy of a line is in `copies`.
  const AN = '+15550000001', RODZ = '+15550000002', MARIA = '+15551110001', PEDRO = '+15551110002';
  const roster = (...xs) => ({ items: [{ id: 'self', isSelf: true }, ...xs.map(([id, phoneNumber]) => ({ id, phoneNumber }))] });
  const worldOf = (token, spy) => (token === 'P' ? {
    async selfIdentities() { return [AN]; },
    async chatHasParticipant(_c, who) { return who === RODZ; },
    async chatRaw(c) { return { id: c, type: 'group', participants: roster(['rodz', RODZ], ['maria', MARIA], ['pedro', PEDRO]) }; },
  } : {
    async selfIdentities() { return [RODZ]; },
    async listChatsRaw() { return [{ id: '!familia-s:beeper.com', type: 'group', participants: roster(['an', AN], ['maria', MARIA], ['pedro', PEDRO]) }]; },
    recentMessages: () => spy.copies,
  });
  function beepers({ mouth = false, primary = {}, secondary = {} } = {}) {
    const spies = {};
    const start = async (opts) => {
      const spy = spies[opts.beeperToken] = { onIncoming: opts.onIncoming, onMedia: opts.onMedia, sent: [], media: [], streams: [], ids: new Set(), reactions: [], copies: [], outboundFor: opts.outboundFor };
      let n = 0;
      const id = (o) => { const i = `${opts.beeperToken}${++n}`; if (o?.own !== false) spy.ids.add(i); return Promise.resolve(i); };
      return {
        async send(text, o) { spy.sent.push({ text, chatId: o?.chatId, ...(o?.replyToMessageID ? { replyTo: o.replyToMessageID } : {}) }); return { ok: true, confirmedId: id(o) }; },
        async sendMedia(chatId, path, o) { spy.media.push({ chatId, name: basename(path), bytes: await fs.readFile(path), caption: o?.caption ?? null }); return { ok: true, confirmedId: id(o) }; },
        wasSentByUs: (chatId, msgId) => spy.ids.has(String(msgId)),
        startStreamMessage(init, o) { const h = { chatId: o?.chatId, finals: [], update() {}, async finish(t) { this.finals.push(t); this.delivered = true; } }; spy.streams.push(h); return h; },
        async sendReaction(chatId, msgId, key) { spy.reactions.push(`+${key} ${chatId} #${msgId}`); return true; },
        async removeReaction(chatId, msgId, key) { spy.reactions.push(`-${key} ${chatId} #${msgId}`); return true; },
        ...(mouth ? worldOf(opts.beeperToken, spy) : {}),
        ...(opts.beeperToken === 'P' ? primary : secondary),
        isAlive: () => true, stop() {},
      };
    };
    return { spies, start };
  }
  async function bootDoors({ agents = AGENTS, networks = null, state = seeded(), io, session = threadBrain, mouth = false, cfg = {}, telegram = null, primary = {}, secondary = {} } = {}) {
    const { spies, start } = beepers({ mouth, primary, secondary });
    const n = await bootApp({ state, session, startBridge: start, telegram, app: { operator_name: 'An' }, io,
      cfg: { agents, beeper: { primary: { account: 'you@example.com', token: 'P', ...(networks ? { networks } : {}) }, secondary: { account: 'rodz@example.com', token: 'S' } }, ...cfg } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    return { ...n, spies };
  }
  // The display id the spine minted for a platform id when it posted it (msg-id.mjs), which beeper.mjs hands the ear's line as displayId.
  const shownAs = async (chat, platform) => (await fs.readFile(join(_HOME, 'state', 'msg-ids.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((o) => o.c === chat && o.p === platform)?.d;
  const folderOf = (surface, id, state) => Room.forChat(surface, getContact(state, surface, id).slug).baseDir();
  const transcriptOf = (n, surface, id) => Room.forChat(surface, getContact(n.state(), surface, id).slug).transcriptPath;
  const transcriptAt = async (path, mtime) => { await fs.mkdir(dirname(path), { recursive: true }); await fs.writeFile(path, 'x'); await fs.utimes(path, mtime, mtime); };

  // New chat with a person: the primary account's contacts and its 1:1 with one, over a fake Beeper.
  const person = (id, fullName, phoneNumber) => ({ id, fullName, phoneNumber });
  const DIRECT = '!test-person:beeper.local';
  function people({ users = { 'whatsapp.test': [person('@wa-1', 'Test Person', '+15550100')] }, chats = [] } = {}) {
    const calls = [];
    return { calls, primary: {
      async listAccounts() { return ['whatsapp.test', 'telegram', 'matrix'].map((accountID) => ({ accountID })); },
      async searchContacts(accountID, q) { calls.push(['search', accountID, q]); if (accountID === 'telegram') throw new Error('down'); return users[accountID] ?? []; },
      async startChat(accountID, user) { calls.push(['start', accountID, user.id]); return { id: DIRECT, accountID, title: 'Test Person' }; },
      async listChatsRaw() { return chats; },
    } };
  }
  const found = async (n, q = 'test') => (await n.call('GET', `people?q=${q}`)).json();

  it('a chat with a contact: searched on the networks the ear hears, started once, the operator\'s line sent by the primary as written, the reply live in it and in Chats, no turn', async () => {
    const f = people();
    const n = await bootDoors({ primary: f.primary, networks: ['whatsapp', 'telegram'], io: () => ({}) });   // real files: the list's `last` and its live tick read them
    expect((await (await n.call('GET', 'status')).json()).people).toBe(true);
    expect((await n.call('GET', 'people?q=t')).status).toBe(400);
    const r = await found(n);
    expect(r).toEqual({ people: [{ contact: expect.any(String), name: 'Test Person', network: 'whatsapp', phone: '+15550100' }], unanswered: ['telegram'] });
    expect(f.calls.map((c) => c[1])).toEqual(['whatsapp.test', 'telegram']);

    const open = async () => (await n.call('POST', 'chats', { contact: r.people[0].contact })).json();
    const chat = await open();
    expect(chat).toEqual({ id: expect.stringMatching(/^app:~\.[0-9a-f]{12}$/), title: 'Test Person', being: null, emoji: '', conversation: `whatsapp/${DIRECT.slice(1, -13)}` });
    expect((await open()).id).toBe(chat.id);
    const id = DIRECT.slice(1, -13);
    expect(getContact(n.state(), 'whatsapp', id).entry.agents).toBeUndefined();
    expect((await found(n)).people[0].conversation).toBeUndefined();   // the fake lists no chats

    const stream = sse(`${n.base}chats/${encodeURIComponent(chat.id)}/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    const auth = { Authorization: `Bearer ${n.token()}` };
    const list = sse(`${n.base}events?chats=1`, auth);
    expect((await n.call('POST', `chats/${encodeURIComponent(chat.id)}/messages`, { text: 'hello there' })).status).toBe(200);
    expect(n.spies.P.sent).toEqual([{ text: 'hello there', chatId: id }]);
    expect(n.spies.S.sent).toEqual([]);
    const line = { chatId: id, chatName: 'Test Person', network: 'whatsapp', chatType: 'private' };
    await n.spies.P.onIncoming('hello there', { ...line, userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P1', displayId: await shownAs(id, 'P1') });
    await n.spies.P.onIncoming('hi back', { ...line, userId: '@wa-1', senderName: 'Test Person', authorized: false, msgKey: 'T1' });
    await until(() => expect(stream.events.some((e) => e.text === 'hi back')).toBe(true));
    await idle(n);
    stream.close();
    const again = sse(`${n.base}events?chats=1`, auth);   // a stream opening looks at once
    await until(() => expect(list.events.some((e) => e.chats_changed)).toBe(true));
    list.close();
    again.close();
    expect((await n.messages(encodeURIComponent(chat.id))).map((m) => [m.from, m.text])).toEqual([['operator', 'hello there'], ['Test Person', 'hi back']]);
    expect((await (await n.call('GET', 'chats')).json()).find((c) => c.id === chat.id)).toMatchObject({ title: 'Test Person', being: null, surface: 'whatsapp', last: { who: 'Test Person' } });
    expect((await (await n.call('POST', 'chats', { conversation: chat.conversation })).json()).id).toBe(chat.id);
    expect(n.turns).toEqual([]);
    await n.node.stop();
  });

  it('a contact whose chat the node already has: the search names the conversation; the door already open on it is the chat', async () => {
    const f = people({ users: { 'whatsapp.test': [person('@wa-2', 'Maria Test', '+15550101')] }, chats: [{ id: GROUP, accountID: 'whatsapp.test', type: 'single', participants: { items: [{ id: 'me', isSelf: true }, { id: '@wa-2' }] } }] });
    f.primary.startChat = async (accountID) => ({ id: GROUP, accountID, title: 'Familia' });
    const n = await bootDoors({ primary: f.primary, networks: ['whatsapp'] });
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const [hit] = (await found(n)).people;
    expect(hit.conversation).toBe(`whatsapp/${GROUP}`);
    expect((await (await n.call('POST', 'chats', { contact: hit.contact })).json())).toMatchObject({ id: door.id, being: 'e' });
    await n.node.stop();
  });

  it('a node whose default mode takes every line: the chat with a contact starts each being as mention', async () => {
    const f = people();
    const n = await bootDoors({ primary: f.primary, cfg: { dispatch: { auto_default_mode: 'on' } } });
    const [hit] = (await found(n)).people;
    expect((await n.call('POST', 'chats', { contact: hit.contact })).status).toBe(200);
    const id = DIRECT.slice(1, -13);
    expect(getContact(n.state(), 'whatsapp', id).entry.agents).toEqual({ egpt: { mode: 'mention' }, wren: { mode: 'mention' } });
    await n.spies.P.onIncoming('anyone?', { chatId: id, chatName: 'Test Person', network: 'whatsapp', chatType: 'private', userId: '@wa-1', senderName: 'Test Person', authorized: false, msgKey: 'T1' });
    await idle(n);
    expect(n.turns).toEqual([]);
    await n.node.stop();
  });

  it('a guest is refused both; a ref that names no account here is 404', async () => {
    const f = people();
    const n = await bootDoors({ primary: f.primary });
    expect((await n.call('POST', 'chats', { contact: Buffer.from(JSON.stringify(['other', { id: 'x' }])).toString('base64url') })).status).toBe(404);
    await n.pairWith(n.node.appDevices.issue('ana phone', { guest: 'ana' }).code);
    expect((await n.call('GET', 'people?q=test')).status).toBe(403);
    expect((await n.call('POST', 'chats', { contact: 'x' })).status).toBe(403);
    expect(f.calls).toEqual([]);
    await n.node.stop();
  });

  it('GET /app/conversations: where the being is resident and not off, newest transcript first; a /split by its own transcript; not its own app chat, an off or foreign one', async () => {
    const n = await bootDoors();
    await n.call('POST', 'chats', { being: 'e' });
    const st = n.state();
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath, new Date('2026-11-01'));
    await transcriptAt(Room.forChat('telegram', getContact(st, 'telegram', TG).slug).transcriptPath, new Date('2026-11-02'));
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPathFor('familia-viaje'), new Date('2026-11-04'));
    const list = async (being) => (await n.call('GET', `conversations?being=${being}`)).json();
    expect(await list('e')).toEqual([
      { conversation: `whatsapp/${SPLIT}`, title: 'Familia viaje', surface: 'whatsapp', beings: [{ handle: 'e', emoji: '🐶' }], last_ts: Date.parse('2026-11-04') },
      { conversation: `telegram/${TG}`, title: 'Trabajo', surface: 'telegram', beings: [{ handle: 'e', emoji: '🐶' }], last_ts: Date.parse('2026-11-02') },
      { conversation: `whatsapp/${GROUP}`, title: 'Familia', surface: 'whatsapp', beings: [{ handle: 'e', emoji: '🐶' }], last_ts: Date.parse('2026-11-01') },
    ]);
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath, new Date('2026-11-03'));
    expect((await list('e')).map((c) => c.title)).toEqual(['Familia viaje', 'Familia', 'Trabajo']);
    expect((await list('wren')).map((c) => c.title)).toEqual(['Familia', 'Sin E']);
    expect((await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${OFF}` })).status).toBe(404);
    expect((await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${NOT_E}` })).status).toBe(404);
    await n.node.stop();
  });

  it('GET /app/conversations with no being: every conversation with a being on it, once, each with its beings (the default first), last_ts and the door open on it; none for an off one, one with no being or an app chat; a /split is a row of its own', async () => {
    const n = await bootDoors({ agents: { ...AGENTS, wren: { ...AGENTS.wren, scope: 'agent/wren' } } });
    const st = n.state();
    st.contacts.whatsapp[GROUP].agents.wren.default = true;
    st.contacts.whatsapp['!vacio:beeper.com'] = { slug: 'vacio', pushedName: 'Vacio' };
    await n.call('POST', 'chats', { being: 'e' });
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath, new Date('2026-11-03'));
    await transcriptAt(Room.forChat('telegram', getContact(st, 'telegram', TG).slug).transcriptPath, new Date('2026-11-02'));
    await transcriptAt(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPathFor('familia-viaje'), new Date('2026-11-01'));
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const list = await (await n.call('GET', 'conversations')).json();
    expect(list.map((c) => [c.title, c.surface, c.beings.map((b) => b.handle), c.chat])).toEqual([
      ['Familia', 'whatsapp', ['wren', 'e'], door.id],
      ['Trabajo', 'telegram', ['e'], null],
      ['Familia viaje', 'whatsapp', ['e'], null],
      ['Sin E', 'whatsapp', ['wren'], null],
    ]);
    expect(list[0]).toMatchObject({ conversation: `whatsapp/${GROUP}`, last_ts: Date.parse('2026-11-03'), beings: [{ handle: 'wren', emoji: '🐦' }, { handle: 'e', emoji: '🐶' }] });
    await n.node.stop();
  });

  it('GET /app/conversations: `in`, the times of the lines from others at the end of its real transcript file (the operator\'s own not), none for a file with none; the file\'s path never shown; read again only when it grew', async () => {
    const n = await bootDoors();
    const st = n.state();
    const fam = Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath;
    await fs.mkdir(dirname(fam), { recursive: true });
    await fs.writeFile(fam, 'Maria@[Familia].whatsapp (09:00) #m1: buenos días\n\nAn@[Familia].whatsapp (09:01) #a1: hola\n\nMaria@[Familia].whatsapp (09:02) #m2: ¿ñandú?\n\n');
    await transcriptAt(Room.forChat('telegram', getContact(st, 'telegram', TG).slug).transcriptPath, new Date('2026-11-02'));
    const list = async () => (await (await n.call('GET', 'conversations')).json());
    const fams = async () => (await list()).find((c) => c.conversation === `whatsapp/${GROUP}`);
    const first = await fams();
    expect(first.in).toHaveLength(2);
    expect(first.in[1] - first.in[0]).toBe(120_000);
    expect(first).not.toHaveProperty('transcript');
    expect((await list()).find((c) => c.conversation === `telegram/${TG}`)).not.toHaveProperty('in');
    await fs.appendFile(fam, 'Maria@[Familia].whatsapp (09:03) #m3: otra\n\n');
    expect((await fams()).in).toHaveLength(3);
    await n.node.stop();
  });

  it('a door on a /split: its title is the fork\'s own, its messages are the fork\'s transcript and not the parent\'s, its line is posted in the fork\'s chat', async () => {
    const n = await bootDoors();
    const st = n.state();
    n.io.files.set(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPath, 'Maria@[Familia].whatsapp (09:00) #m1: del grupo\n\n');
    n.io.files.set(Room.forChat('whatsapp', getContact(st, 'whatsapp', GROUP).slug).transcriptPathFor('familia-viaje'), 'Maria@[Familia viaje].whatsapp (09:05) #v1: del viaje\n\n');
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${SPLIT}` })).json();
    expect(door).toMatchObject({ being: 'e', conversation: `whatsapp/${SPLIT}`, title: 'Familia viaje' });
    expect((await n.messages(encodeURIComponent(door.id))).map((m) => m.text)).toEqual(['del viaje']);
    const parent = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    expect((await n.messages(encodeURIComponent(parent.id))).map((m) => m.text)).toEqual(['del grupo']);
    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola viaje' });
    expect(n.spies.P.sent.map((x) => [x.chatId, x.text])).toEqual([[SPLIT, 'hola viaje']]);
    await n.node.stop();
  });

  it('POST /app/chats {conversation}: a new door with the conversation\'s default being, else its first; asked again, the door already open; no being on it is a 404; a door is titled by its conversation alone', async () => {
    const n = await bootDoors();
    const conv = `whatsapp/${GROUP}`;
    const first = await (await n.call('POST', 'chats', { conversation: conv })).json();
    expect(first).toMatchObject({ being: 'e', conversation: conv, title: 'Familia' });
    n.state().contacts.whatsapp[GROUP].agents.wren.default = true;
    expect((await (await n.call('POST', 'chats', { conversation: conv })).json()).id).toBe(first.id);
    expect((await (await n.call('POST', 'chats', { conversation: `telegram/${TG}` })).json())).toMatchObject({ being: 'e', title: 'Trabajo' });
    expect((await (await n.call('POST', 'chats', { conversation: `whatsapp/${NOT_E}` })).json())).toMatchObject({ being: 'wren', title: 'Sin E' });
    expect((await n.call('POST', 'chats', { conversation: `whatsapp/${OFF}` })).status).toBe(404);
    await n.node.stop();
  });

  // kg 2026-12-02: wren's picker lacked eGPT Admin. Pinned to one instance (scope: agent/wren), wren wakes by its handle
  // where it is no resident, so its list is every conversation it is not off in. E's stays its residents'.
  // A Telegram bot's chat (tg:) with no bot wired on this node is a door that shows its chat and takes no line.
  it('GET /app/conversations for a being pinned to one instance (scope:): every conversation it is not off in; a door into a Telegram bot chat with no bot wired shows it and takes no line', async () => {
    const n = await bootDoors({ agents: { ...AGENTS, wren: { ...AGENTS.wren, scope: 'agent/wren' } } });
    n.state().contacts.whatsapp[NOT_E].agents.wren.mode = 'off';
    const titles = async (being) => (await (await n.call('GET', `conversations?being=${being}`)).json()).map((c) => c.title).sort();
    expect(await titles('wren')).toEqual(['Apagado', 'Familia', 'Familia viaje', 'Trabajo']);
    expect(await titles('e')).toEqual(['Familia', 'Familia viaje', 'Trabajo']);

    n.io.files.set(transcriptOf(n, 'telegram', TG), 'Pedro@[Trabajo].telegram (09:00) #5: buen día\n\n');
    const door = await (await n.call('POST', 'chats', { being: 'wren', conversation: `telegram/${TG}` })).json();
    expect(door).toMatchObject({ being: 'wren', conversation: `telegram/${TG}`, read_only: 'a Telegram bot chat: this node has no Telegram bot wired, so the app cannot post here' });
    expect((await (await n.call('GET', 'chats')).json()).map((c) => c.read_only)).toEqual([door.read_only]);
    expect((await n.messages(encodeURIComponent(door.id))).map((m) => [m.from, m.name, m.text])).toEqual([['Pedro', 'Pedro', 'buen día']]);
    const r = await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola' });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: door.read_only, read_only: true });
    const up = await fetch(`${n.base}chats/${encodeURIComponent(door.id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${n.token()}`, 'X-Filename': 'a.txt', 'X-Caption': '' }, body: 'x' });
    expect(up.status).toBe(403);
    await idle(n);
    expect(n.turns).toEqual([]);
    expect([...n.spies.P.sent, ...n.spies.S.sent, ...n.spies.P.media]).toEqual([]);
    await n.node.stop();
  });

  // The operator 2026-12-20, replacing 2026-12-04's "avoid the telegram bot" for these chats: a door into a Telegram bot chat
  // posts through the bot ("<name>: <text>"; Telegram shows the bot as sender), and the limb takes that line as the operator's own
  // (a bot is never sent its own posts), authorized as when he types in Telegram.
  describe('a door into a Telegram bot chat posts through the bot', () => {
    const lineOf = (n, re) => (n.io.files.get(transcriptOf(n, 'telegram', TG)) ?? '').split('\n').filter((l) => re.test(l));
    // The limb has taken n of the lines the door posted (it handles them after the post answers), and the spine has settled them.
    const heard = async (n, count) => { await until(() => expect(n.lines.filter((l) => /^\[telegram\] incoming \[Trabajo\]/.test(l))).toHaveLength(count)); await idle(n); };
    async function telegramDoor(over = {}) {
      const api = fakeBotApi();
      const n = await bootDoors({ telegram: api, ...over });
      n.io.files.set(transcriptOf(n, 'telegram', TG), 'Pedro@[Trabajo].telegram (09:00) #5: buen día\n\n');
      const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `telegram/${TG}` })).json();
      const post = (body) => n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, body);
      return { ...n, api, door, post, shown: async () => (await n.messages(encodeURIComponent(door.id))).map((m) => [m.from, m.text]) };
    }

    it('is not read-only; a line is posted once as "<name>: <text>", recorded once as his own without the prefix under the real id, and shown once; an unaddressed line wakes nobody in mention mode', async () => {
      const n = await telegramDoor();
      expect(n.door).not.toHaveProperty('read_only');
      const r = await n.post({ text: 'hola desde la app' });
      expect(r.status).toBe(200);
      expect(n.api.of('sendMessage').map((b) => b.text)).toEqual(['🤖 An: hola desde la app']);
      await heard(n, 1);
      expect(lineOf(n, /hola desde la app/)).toEqual([expect.stringMatching(/^An@\[Trabajo\]\.tg \(\d\d:\d\d\) #\d{4}-\d{6}: \(from the app, posted by the bot\) hola desde la app$/)]);
      expect(n.io.files.get(transcriptOf(n, 'telegram', TG))).not.toContain('An: hola');
      expect(n.turns).toEqual([]);
      expect((await n.shown()).filter(([, t]) => /hola desde la app/.test(t))).toEqual([['operator', 'hola desde la app']]);
      await n.node.stop();
    });

    it('a line that names the being gets its turn, once', async () => {
      const n = await telegramDoor();
      await n.post({ text: '@e ¿estás?' });
      await heard(n, 1);
      await heard(n, 1);
      expect(n.turns).toHaveLength(1);
      expect(n.turns[0].m).toContain('¿estás?');
      expect(lineOf(n, /#\S+: \(from the app, posted by the bot\) @e ¿estás\?$/)).toHaveLength(1);
      expect(n.turns[0].m.match(/\(from the app, posted by the bot\)/g)).toHaveLength(1);
      expect(n.turns[0].m).toContain('(from the app, posted by the bot) ¿estás?');
      expect((await n.shown()).filter(([f, t]) => f === 'operator' && /estás/.test(t))).toEqual([['operator', '@e ¿estás?']]);
      await n.node.stop();
    });

    it('a reply is a real Telegram reply to the message it answers, and reaches the spine as one', async () => {
      const n = await telegramDoor();
      const target = (await n.messages(encodeURIComponent(n.door.id))).find((m) => m.text === 'buen día');
      const r = await n.post({ text: 'gracias', reply_to: target.id });
      expect(r.status).toBe(200);
      await heard(n, 1);
      expect(n.api.of('sendMessage')).toEqual([expect.objectContaining({ text: '🤖 An: gracias', reply_parameters: expect.objectContaining({ message_id: 5 }) })]);
      await idle(n);
      expect(lineOf(n, /gracias/)).toEqual([expect.stringMatching(/#\d{4}-\d{6}: \[re #5\] \(from the app, posted by the bot\) gracias$/)]);
      await n.node.stop();
    });

    it('a file goes with its caption as "<name>: <caption>", and is the operator\'s own file line, once', async () => {
      const n = await telegramDoor();
      const up = await fetch(`${n.base}chats/${encodeURIComponent(n.door.id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${n.token()}`, 'X-Filename': 'nota.txt', 'X-Caption': encodeURIComponent('mira') }, body: 'contenido' });
      expect(up.status).toBe(200);
      await heard(n, 1);
      expect(n.api.of('sendDocument')).toEqual([expect.objectContaining({ caption: '🤖 An: mira', document: { name: 'nota.txt' } })]);
      await idle(n);
      expect(lineOf(n, /mira/)).toEqual([expect.stringMatching(/^An@\[Trabajo\]\.tg \(\d\d:\d\d\) #\d{4}-\d{6}: \(from the app, posted by the bot\) mira/)]);
      expect(n.io.files.get(transcriptOf(n, 'telegram', TG))).not.toContain('An: mira');
      expect((await n.messages(encodeURIComponent(n.door.id))).filter((m) => m.from === 'operator' && m.file)).toEqual([expect.objectContaining({ text: 'mira', file: expect.objectContaining({ name: 'nota.txt' }) })]);
      await n.node.stop();
    });

    it('X-Document: a photo goes as a document, not as a photo', async () => {
      const n = await telegramDoor();
      const up = await fetch(`${n.base}chats/${encodeURIComponent(n.door.id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${n.token()}`, 'Content-Type': 'image/jpeg', 'X-Filename': 'foto.jpg', 'X-Caption': '', 'X-Document': '1' }, body: 'jpeg' });
      expect(up.status).toBe(200);
      await heard(n, 1);
      expect([n.api.of('sendDocument').length, n.api.of('sendPhoto').length]).toEqual([1, 0]);
      await idle(n);
      await n.node.stop();
    });

    it('a failed post is a 502 and nothing enters the spine', async () => {
      const n = await telegramDoor();
      n.api.failing = true;
      const r = await n.post({ text: '@e hola' });
      expect(r.status).toBe(502);
      expect((await r.json()).error).toMatch(/^not posted: .*chat not found/);
      await idle(n);
      expect(n.turns).toEqual([]);
      expect(lineOf(n, /hola/)).toEqual([]);
      expect((await n.shown()).filter(([, t]) => /hola/.test(t))).toEqual([]);
      await n.node.stop();
    });

    it('a reaction is refused: the bot holds one per message and the beings use it', async () => {
      const n = await telegramDoor();
      const target = (await n.messages(encodeURIComponent(n.door.id))).find((m) => m.text === 'buen día');
      const r = await n.call('POST', `chats/${encodeURIComponent(n.door.id)}/messages/${target.id}/reactions`, { emoji: '👍' });
      expect(r.status).toBe(502);
      expect((await r.json()).error).toMatch(/one reaction per message/);
      expect(n.api.of('setMessageReaction')).toEqual([]);
      await n.node.stop();
    });

    it('a chatbox visitor\'s door stays read-only', async () => {
      const st = ensureContact(seeded(), 'http', 'http:v1', { pushedName: 'Visita' }).state;
      st.contacts.http['http:v1'].agents = { egpt: { mode: 'on' } };
      const n = await bootDoors({ state: st, telegram: fakeBotApi() });
      const door = await (await n.call('POST', 'chats', { being: 'e', conversation: 'http/http:v1' })).json();
      expect(door.read_only).toMatch(/^a chatbox visitor/);
      await n.node.stop();
    });
  });

  // REPRODUCE (the operator, 2026-12-27): Reply on an agent's message in a door answered "HTTP 409 — that message has no id".
  describe('a being\'s message has its id in a door', () => {
    const TG_STATE = () => { const st = seeded(); st.contacts.telegram[TG].agents = { egpt: { mode: 'mention', threadId: 't-e' }, wren: { mode: 'mention', threadId: 't-wren' } }; return st; };
    // "dos veces": two /reply at the line's id; else the reply names the being's thread.
    let said = 0;
    const session = (turns) => (opts) => ({
      sessionId: opts.sessionId ?? 'sess-new',
      async turn(m) {
        turns.push({ sessionId: this.sessionId, m });
        return { text: /dos veces/.test(m) ? `/reply #5 uno ${this.sessionId}\n/reply #5 dos ${this.sessionId}` : `respuesta de ${this.sessionId} (${++said})`, sessionId: this.sessionId };
      },
      close() {},
    });
    async function open(over = {}) {
      const api = over.api ?? fakeBotApi();
      const n = await bootDoors({ telegram: api, state: TG_STATE(), session, ...over });
      if (!over.io) n.io.files.set(transcriptOf(n, 'telegram', TG), 'Pedro@[Trabajo].telegram (09:00) #5: buen día\n\n');
      const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `telegram/${TG}` })).json();
      const chat = encodeURIComponent(door.id);
      const post = (body) => n.call('POST', `chats/${chat}/messages`, body);
      const all = () => n.messages(chat);
      const find = async (re) => { let m; await vi.waitFor(async () => { m = (await all()).find((x) => re.test(x.text) && x.wid); expect(m).toBeDefined(); }, { timeout: 5000 }); return m; };
      // The platform's id of the bot's message that says `re` now.
      const botId = (re) => api.calls.filter((c) => c.method === 'editMessageText' && re.test(c.body.text)).at(-1)?.body.message_id;
      return { ...n, api, door, post, all, find, botId };
    }
    const turnsAfter = async (n, count, total) => { await until(() => expect(n.turns.length).toBeGreaterThanOrEqual(count + total)); await idle(n); return n.turns.slice(count).map((t) => t.sessionId); };

    it('Telegram: a fresh reply, and after a restart, is answered natively and wakes that being alone', async () => {
      const n = await open();
      await n.post({ text: '@e hola' });
      const first = await n.find(/respuesta de t-e \(1\)/);
      expect(first.from).toBe('e');
      const path = transcriptOf(n, 'telegram', TG);
      expect(n.io.files.get(path)).toMatch(new RegExp(`^\\[ \\S+@\\[Trabajo\\]\\.tg \\(\\d\\d:\\d\\d\\): posted #${first.wid} "respuesta de t-e \\(1\\)" \\]$`, 'm'));
      await idle(n);
      let r = await n.post({ text: 'otra', reply_to: first.id });
      expect(r.status).toBe(200);
      expect(await turnsAfter(n, 1, 1)).toEqual(['t-e']);
      expect(n.api.of('sendMessage').find((b) => b.text === '🤖 An: otra').reply_parameters.message_id).toBe(n.botId(/respuesta de t-e \(1\)/));
      expect(n.turns[1].m).not.toMatch(/posted #/);
      await n.node.stop();

      const again = await open({ api: n.api, io: () => n.io, state: n.state() });
      const same = await again.find(/respuesta de t-e \(1\)/);
      expect(same.wid).toBe(first.wid);
      r = await again.post({ text: 'y otra', reply_to: same.id });
      expect(r.status).toBe(200);
      expect(await turnsAfter(again, 0, 1)).toEqual(['t-e']);
      expect(again.api.of('sendMessage').find((b) => b.text === '🤖 An: y otra').reply_parameters.message_id).toBe(again.botId(/respuesta de t-e \(1\)/));
      await again.node.stop();
    });

    it('Telegram: several /reply in one turn each have their own id; with two beings the answer wakes the one answered', async () => {
      const n = await open();
      await n.post({ text: '@wren dos veces' });
      const one = await n.find(/^uno t-wren$/), two = await n.find(/^dos t-wren$/);
      expect(one.wid).not.toBe(two.wid);
      await idle(n);
      const before = n.turns.length;
      expect((await n.post({ text: 'vale', reply_to: two.id })).status).toBe(200);
      expect(await turnsAfter(n, before, 1)).toEqual(['t-wren']);
      const posted = n.api.of('sendMessage');
      expect(posted.find((b) => b.text === '🤖 An: vale').reply_parameters.message_id).toBe(600 + posted.findIndex((b) => /dos t-wren/.test(b.text)));
      await n.node.stop();
    });

    it('a being\'s line with no id (from before): no error, the answer is posted quoting it, and wakes that being alone', async () => {
      const api = fakeBotApi();
      const n = await bootDoors({ telegram: api, state: TG_STATE(), session });
      n.io.files.set(transcriptOf(n, 'telegram', TG), 'Wren@[Trabajo].tg (09:00): ¿vienes @e?\n\n');
      const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `telegram/${TG}` })).json();
      const chat = encodeURIComponent(door.id);
      const [old] = await n.messages(chat);
      expect(old).not.toHaveProperty('wid');
      const r = await n.call('POST', `chats/${chat}/messages`, { text: 'sí, voy', reply_to: old.id });
      expect(r.status).toBe(200);
      const line = '@wren sí, voy\n\n> ¿vienes ＠e?';
      expect((await r.json()).message).toMatchObject({ from: 'operator', text: line });
      expect(api.of('sendMessage')[0]).toEqual(expect.objectContaining({ text: `🤖 An: ${line.replace('>', '&gt;')}` }));
      expect(api.of('sendMessage')[0]).not.toHaveProperty('reply_parameters');
      expect(await turnsAfter(n, 0, 1)).toEqual(['t-wren']);
      expect((await n.messages(chat)).filter((m) => m.from === 'operator')).toHaveLength(1);
      await n.node.stop();
    });

    it('an old line whose post came back through the ear has the id that says', async () => {
      const n = await bootDoors();
      n.io.files.set(transcriptOf(n, 'whatsapp', GROUP), 'Wren@[Familia].wa (09:01): buenas\n\nRodz@[Familia].wa (09:01) #m2: 🐦 Wren: buenas <kg>\n\n');
      const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
      const msgs = await n.messages(encodeURIComponent(door.id));
      expect(msgs.map((m) => [m.from, m.text, m.wid])).toEqual([['wren', 'buenas', 'm2']]);
      await n.node.stop();
    });

    // WhatsApp: the id the chat's own connection holds, whichever account said it.
    for (const mouth of [false, true]) {
      it(`WhatsApp, ${mouth ? 'said by the agents\' account' : 'one account'}: a reply and a reaction from the door reach the being's post by the ear's id`, async () => {
        const wire = [];   // what was posted in the group: each account's copy under its own id
        const stream = (init) => {
          const m = { id: `${mouth ? 'S' : 'P'}-s${wire.length + 1}`, text: init, timestamp: new Date().toISOString() };
          wire.push(m);
          return { update() {}, async finish(t) { m.text = t; this.delivered = true; }, get confirmedId() { return m.id; } };
        };
        const says = { startStreamMessage: stream, async listMessagesRaw() { return wire; } };
        const n = await bootDoors({ mouth, ...(mouth ? { secondary: says, primary: { recentMessages: () => wire.map((m) => ({ ...m, id: `ear-${m.id}` })) } } : { primary: says }) });
        const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
        const chat = encodeURIComponent(door.id);
        await n.spies.P.onIncoming('@wren hola', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'h1', atEStart: true, atEAnywhere: true });
        await idle(n);
        let posted;
        await vi.waitFor(async () => { posted = (await n.messages(chat)).find((m) => m.from === 'wren' && m.wid && /respuesta/.test(m.text)); expect(posted).toBeDefined(); }, { timeout: 5000 });
        const platform = `${mouth ? 'ear-' : ''}${wire.find((m) => /🐦.*respuesta/s.test(m.text)).id}`;
        expect((await n.call('POST', `chats/${chat}/messages`, { text: 'gracias', reply_to: posted.id })).status).toBe(200);
        expect(n.spies.P.sent.find((x) => x.text === 'gracias')).toEqual({ text: 'gracias', chatId: GROUP, replyTo: platform });
        expect((await n.call('POST', `chats/${chat}/messages/${posted.id}/reactions`, { emoji: '👍' })).status).toBe(200);
        expect(n.spies.P.reactions).toContain(`+👍 ${GROUP} #${platform}`);
        await n.node.stop();
      });
    }
  });

  const NOT_YOURS = 'Your own account is not in this chat; only the agents\' is. You can read it here.';
  // The operator's account over a fake Beeper: `holds` answers chatRaw, `fails` sends and reactions.
  function owners({ holds = true, fails = false } = {}) {
    const at = { holds, fails, asked: 0, sends: 0 };
    return { at, primary: {
      async chatRaw(id) { at.asked++; return at.holds === true ? { id, type: 'group', participants: { items: [] } } : at.holds; },
      async send() { at.sends++; if (at.fails) { at.holds = false; return null; } return { ok: true, confirmedId: Promise.resolve('P1') }; },
      async sendReaction() { if (at.fails) at.holds = false; return !at.fails; },
    } };
  }
  const doorOfGroup = async (n) => (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
  const hear = async (n) => {
    await n.spies.P.onIncoming('hola', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'u1', senderName: 'Sam', authorized: false, msgKey: 'h1' });
    await idle(n);
  };

  it('a chat only the agents\' account is in: the door is read-only and says why, nothing is sent; the operator joins, it is writable again', async () => {
    const f = owners({ holds: false });
    let t = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => t);
    const n = await bootDoors({ primary: f.primary });
    const door = await doorOfGroup(n);
    expect(door.read_only).toBe(NOT_YOURS);
    const r = await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola' });
    expect([r.status, await r.json()]).toEqual([403, { error: NOT_YOURS, read_only: true }]);
    expect(f.at.sends).toBe(0);
    f.at.holds = true; t += 31_000;
    expect((await (await n.call('GET', 'chats')).json()).find((c) => c.id === door.id).read_only).toBeUndefined();
    clock.mockRestore();
    await n.node.stop();
  });

  it('when it cannot be told (Beeper down) the door stays writable', async () => {
    const f = owners({ holds: null });
    const n = await bootDoors({ primary: f.primary });
    expect(await doorOfGroup(n)).not.toHaveProperty('read_only');
    await n.node.stop();
  });

  it.each([['a line', 'messages', { text: 'hola' }], ['a reaction', 'reactions', { emoji: '👍' }]])('%s Beeper refuses because the chat is not the operator\'s: 403 with the reason, and read-only from then on', async (_, what, body) => {
    const f = owners({ fails: true });
    const n = await bootDoors({ primary: f.primary });
    const door = await doorOfGroup(n);
    expect(door).not.toHaveProperty('read_only');
    await hear(n);
    const chat = encodeURIComponent(door.id);
    const [m] = await n.messages(chat);
    const r = await n.call('POST', what === 'messages' ? `chats/${chat}/messages` : `chats/${chat}/messages/${m.id}/reactions`, body);
    expect([r.status, await r.json()]).toEqual([403, { error: NOT_YOURS, read_only: true }]);
    expect((await (await n.call('GET', 'chats')).json()).find((c) => c.id === door.id).read_only).toBe(NOT_YOURS);
    await n.node.stop();
  });

  it('a node with one account asks nothing of it', async () => {
    const f = owners({ holds: false });
    const { start } = beepers({ primary: f.primary });
    const n = await bootApp({ state: seeded(), session: threadBrain, startBridge: start, cfg: { beeper: { primary: { account: 'you@example.com', token: 'P' } } } });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    expect(await doorOfGroup(n)).not.toHaveProperty('read_only');
    expect(f.at.asked).toBe(0);
    await n.node.stop();
  });

  it('a door into a Beeper chat the ear of this node does not listen to (its networks:) shows it and takes no line; one it listens to takes it', async () => {
    const n = await bootDoors({ networks: ['whatsapp'] });
    const AMIGOS = '!amigos:beeper.local';
    const st = ensureContact(n.state(), 'telegram', AMIGOS, { pushedName: 'Amigos' }).state;
    n.state().contacts.telegram[AMIGOS] = { ...st.contacts.telegram[AMIGOS], agents: { egpt: { mode: 'mention' } } };
    const tg = await (await n.call('POST', 'chats', { being: 'e', conversation: `telegram/${AMIGOS}` })).json();
    expect(tg.read_only).toMatch(/does not listen to telegram/);
    expect((await n.call('POST', `chats/${encodeURIComponent(tg.id)}/messages`, { text: 'hola' })).status).toBe(403);
    const wa = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    expect(wa).not.toHaveProperty('read_only');
    expect((await n.call('POST', `chats/${encodeURIComponent(wa.id)}/messages`, { text: 'hola' })).status).toBe(200);
    expect(n.spies.P.sent).toEqual([{ text: 'hola', chatId: GROUP }]);
    await n.node.stop();
  });

  // REPRODUCE (operator 2026-12-04, option B): a door showed only what was typed in the app and the being's answers to it.
  it('a door is its group: the group\'s transcript, everyone and each being (not this node\'s own posts coming back); a line typed there is posted in the group on the primary, unsigned, no being handed it; back through the ear as the operator\'s line, the beings answer it in the group, and the door shows it all', async () => {
    const n = await bootDoors();
    const path = transcriptOf(n, 'whatsapp', GROUP);
    n.io.files.set(path, [
      'Maria@[Familia].wa (09:00) #m1: buenos días',
      'E@[Familia].wa (09:01): buenos días, Maria\n/react #m1 ☀️',
      'Rodz@[Familia].wa (09:01) #m2: 🐶 E: buenos días, Maria 🏰<kg>',
      '[ An@[Familia].wa (09:02): reacted 👍 to #m1 "buenos días" ]',
      'E@[Familia].wa (09:03): (not surfaced) nada',
      'Maria@[Familia].wa (09:04) #m3: [re #m2] gracias\n\ny tú?',
    ].join('\n\n') + '\n\n');
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    expect(door).toEqual({ id: expect.stringMatching(/^app:egpt\.[0-9a-f]{12}$/), title: 'Familia', being: 'e', emoji: '🐶', conversation: `whatsapp/${GROUP}` });
    const shown = async () => (await n.messages(encodeURIComponent(door.id))).map((m) => [m.from, m.text, ...(m.reactions ? [m.reactions.map((x) => `${x.emoji}${x.by}`).join(' ')] : [])]);
    expect(await shown()).toEqual([['Maria', 'buenos días', '👍An'], ['e', 'buenos días, Maria'], ['Maria', 'gracias\n\ny tú?']]);

    const { message } = await (await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola desde la app' })).json();
    expect(message).toMatchObject({ from: 'operator', text: 'hola desde la app', done: true });
    expect(n.spies.P.sent).toEqual([{ text: 'hola desde la app', chatId: GROUP }]);   // as written: no stamp, no signature, no frame
    expect(hasNodeSignature(n.spies.P.sent[0].text)).toBe(false);
    expect(n.spies.S.sent).toEqual([]);
    await idle(n);
    expect(n.turns).toEqual([]);
    expect(n.io.files.get(path)).not.toContain('hola desde la app');
    expect(Object.keys(n.state().contacts.whatsapp).filter((k) => k.startsWith('app:'))).toEqual([door.id]);

    // The ear: the operator's line, under the id the send was confirmed as. Both beings are on in the group.
    await n.spies.P.onIncoming('hola desde la app', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P1', displayId: await shownAs(GROUP, 'P1') });
    await until(() => expect(n.turns).toHaveLength(2));
    const folder = folderOf('whatsapp', GROUP, n.state());
    expect(n.turns.map((t) => [t.cwd, t.sessionId]).sort()).toEqual([[folder, 'thread-familia'], [folder, 'thread-wren']]);
    const answer = expect.stringMatching(/^respuesta a .*hola desde la app$/);
    await idle(n);
    expect((await shown()).slice(3)).toEqual(expect.arrayContaining([['e', answer], ['wren', answer]]));
    const msgs = await n.messages(encodeURIComponent(door.id));
    expect(msgs.filter((m) => m.from === 'operator')).toEqual([expect.objectContaining({ id: message.id, text: 'hola desde la app' })]);   // the record is the posted line, once
    expect(msgs.filter((m) => m.from === 'wren')[0]).toMatchObject({ emoji: '🐦', done: true });
    expect(n.io.files.get(path)).toMatch(/^An@\[Familia\]\.wa \(\d\d:\d\d\) #\d{4}-\d{6}: hola desde la app$/m);

    // Another chat's records are not this door's.
    await n.spies.P.onIncoming('en otro grupo', { chatId: NOT_E, chatName: 'Sin E', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'x1' });
    await idle(n);
    expect((await shown()).some(([, t]) => /otro grupo/.test(t))).toBe(false);
    await n.node.stop();
  });

  // REPRODUCE (the stop rule, ruled 2026-12-04): beeper.mjs kept every send's confirmed id as its own, so the ear's copy of a
  // door line was this node's output coming back — recorded, and only a being named at its start answered it. A door's
  // post is own: false: the bridge does not keep its id, and the line is the operator's, as if he had typed it there.
  it('a door line is not one of the bridge\'s own sends: its id is not kept, and the ear\'s copy reaches the beings on in the group as the operator\'s line', async () => {
    const n = await bootDoors();
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola desde la app' });
    expect(n.spies.P.ids.has('P1')).toBe(false);
    await n.spies.P.onIncoming('hola desde la app', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P1' });
    await until(() => expect(n.turns).toHaveLength(2));
    await n.node.stop();
  });

  describe('a being at work shows in its door as it does in the chat: ⏳ where the chat has the bubble, a row that is not a message', () => {
    // Each turn waits for the test: { say (stream), end (reply text), fail }.
    async function atWork(thinking_train = 'bubble') {
      const gates = [];
      const session = () => (opts) => ({ sessionId: opts.sessionId ?? 's1', turn(m, onUpdate) { return new Promise((res, rej) => { gates.push({ m, say: (t) => onUpdate(t), end: (text) => res({ text, sessionId: 's1' }), fail: () => rej(new Error('boom')) }); emit(); }); }, close() {} });
      const state = seeded();
      delete state.contacts.whatsapp[GROUP].agents.wren;
      const n = await bootDoors({ state, session, mouth: thinking_train === 'emoji', cfg: { dispatch: { thinking_train } } });
      let k = 0;
      const ask = (text) => { n.spies.P.onIncoming(text, { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: `w${++k}`, atEStart: true, atEAnywhere: true }); };
      const newDoor = async () => encodeURIComponent((await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json()).id);
      const rows = async (id) => (await n.messages(id)).filter((m) => m.from === 'e');
      const brief = async (id) => (await rows(id)).map((m) => [m.text, m.done, !!m.working]);
      const shows = async (id, ...want) => { await vi.waitFor(async () => expect(await brief(id)).toEqual(want), { timeout: 5000 }); return rows(id); };
      return { ...n, gates, ask, newDoor, rows, shows, turn: async (i) => { await until(() => expect(gates.length).toBeGreaterThan(i)); return gates[i]; } };
    }
    const thinking = ['⏳ Thinking…', false, true];

    it('with the emoji train there is no ⏳ row: the text as it comes, then the reply', async () => {
      const n = await atWork('emoji');
      const id = await n.newDoor();
      n.ask('e, hola');
      const turn = await n.turn(0);
      await new Promise((r) => setTimeout(r, 50));
      expect(await n.rows(id)).toEqual([]);
      turn.say('va');
      await n.shows(id, ['va', false, false]);
      turn.end('lista');
      await n.shows(id, ['lista', true, false]);
      await idle(n);
    });

    it('from the turn\'s opening: the placeholder row, then the streamed text, then the reply, all in one row; never a notification, a last line or a transcript line', async () => {
      const n = await atWork();
      const id = await n.newDoor();
      const auth = { Authorization: `Bearer ${n.token()}` };
      const all = sse(`${n.base}events?since=0`, auth), own = sse(`${n.base}chats/${id}/events?since=0`, auth);
      const before = (await (await n.call('GET', 'chats')).json())[0];
      n.ask('e, hola');
      const turn = await n.turn(0);
      const [row] = await n.shows(id, thinking);
      const card = (await (await n.call('GET', 'chats')).json())[0];
      expect(card.last).toEqual(before.last);
      expect(card.in).toEqual(before.in);
      expect(card.last_ts).toBeLessThanOrEqual((await n.messages(id)).find((m) => !m.working).ts);
      expect(n.io.files.get(transcriptOf(n, 'whatsapp', GROUP))).not.toContain('Thinking');

      turn.say('va');
      expect((await n.shows(id, ['va', false, true]))[0].id).toBe(row.id);
      turn.end('lista');
      const [reply] = await n.shows(id, ['lista', true, false]);
      expect(reply.id).toBe(row.id);
      await idle(n);
      await until(() => expect(all.events.map((e) => e.message.text)).toContain('lista'));
      expect(all.events.filter((e) => e.message.from === 'e').map((e) => e.message.text)).toEqual(['lista']);
      expect(own.events.filter((m) => m.id === row.id).map((m) => m.text)).toEqual(['⏳ Thinking…', 'va', 'lista']);
      await n.shows(id, ['lista', true, false]);
      all.close(); own.close();
      await n.node.stop();
    });

    it.each([
      ['a polite silence', (t) => t.end('…')],
      ['a silence after text', (t) => { t.say('mmm'); t.end('…'); }],
      ['a failed turn', (t) => t.fail()],
      ['a turn that failed after text', (t) => { t.say('mmm'); t.fail(); }],
    ])('%s leaves no row, and the open stream is told it is gone', async (_, ends) => {
      const n = await atWork();
      const id = await n.newDoor();
      const own = sse(`${n.base}chats/${id}/events?since=0`, { Authorization: `Bearer ${n.token()}` });
      n.ask('e, hola');
      const turn = await n.turn(0);
      const [row] = await n.shows(id, thinking);
      ends(turn);
      await idle(n);
      await n.shows(id);
      await until(() => expect(own.events.at(-1)).toMatchObject({ id: row.id, gone: true }));
      own.close();
      await n.node.stop();
    });

    it('a line behind a running turn keeps one row, which the next turn takes; a door made mid-turn shows it', async () => {
      const n = await atWork();
      n.ask('e, uno');
      const first = await n.turn(0);
      const id = await n.newDoor();
      await n.shows(id, thinking);
      n.ask('e, dos');
      await vi.waitFor(async () => expect((await n.messages(id)).map((m) => m.text)).toContain('e, dos'), { timeout: 5000 });
      await n.shows(id, thinking);
      first.end('uno listo');
      const second = await n.turn(1);
      await n.shows(id, ['uno listo', true, false], thinking);
      second.end('dos listo');
      await n.shows(id, ['uno listo', true, false], ['dos listo', true, false]);
      await n.node.stop();
    });
  });

  it('a line steered into a live turn carries the picture said before it, and the next turn does not get it again', async () => {
    const turns = [], injected = [];
    let release;
    const session = () => (opts) => ({
      sessionId: opts.sessionId ?? 's1',
      turn: (m) => new Promise((res) => { turns.push(m); release = () => res({ text: 'listo', sessionId: 's1' }); emit(); }),
      inject(m) { injected.push(m); emit(); return { ack: Promise.resolve({ ok: true }) }; },
      close() {},
    });
    const state = seeded();
    state.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'accum', threadId: 'thread-familia' } };
    const n = await bootDoors({ state, session });
    let k = 0;
    const line = (body, addressed) => n.spies.P.onIncoming(body, { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: `s${++k}`, atEStart: addressed, atEAnywhere: addressed });
    line('e, uno', true);
    await until(() => expect(turns).toHaveLength(1));
    await line('(image foto.jpg) [saved: media/foto.jpg]\nmira esto', false);
    line('e eso es contigo', true);
    await until(() => expect(injected).toHaveLength(1));
    expect(injected[0]).toContain('THE FOLLOWING IS ACCUMULATED CONTEXT');
    expect(injected[0]).toMatch(/An@\[Familia\]\.wa \(\d\d:\d\d\)[^\n]*: \(image foto\.jpg\) \[saved: media\/foto\.jpg\]\nmira esto$/);
    release();
    await idle(n);
    line('e, dos', true);
    await until(() => expect(turns).toHaveLength(2));
    expect(turns[1]).not.toContain('foto.jpg');
    release();
    await idle(n);
    await n.node.stop();
  });

  it('a door line is answered once: one turn per being on in the group; their replies coming back through the ear (this node\'s own posts) wake nobody, and the door shows each once', async () => {
    const n = await bootDoors();
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    await n.call('POST', `chats/${encodeURIComponent(door.id)}/messages`, { text: 'hola a todos' });
    await n.spies.P.onIncoming('hola a todos', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P1', displayId: await shownAs(GROUP, 'P1') });
    await until(() => expect(n.turns).toHaveLength(2));
    const replies = [...n.spies.P.streams, ...n.spies.S.streams].filter((s) => s.chatId === GROUP && s.finals.length);
    expect(replies).toHaveLength(2);
    for (const [i, s] of replies.entries()) {   // each as the chat got it, signed by this node, back on the ear
      expect(hasNodeSignature(s.finals.at(-1))).toBe(true);
      await n.spies.P.onIncoming(s.finals.at(-1), { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'rodz-1', senderName: 'Rodz', authorized: false, msgKey: `r${i}` });
    }
    await idle(n);
    expect(n.turns.map((t) => t.sessionId).sort()).toEqual(['thread-familia', 'thread-wren']);
    expect([...n.spies.P.sent, ...n.spies.S.sent]).toEqual([{ text: 'hola a todos', chatId: GROUP }]);
    const msgs = await n.messages(encodeURIComponent(door.id));
    expect(msgs.map((m) => m.from).sort()).toEqual(['e', 'operator', 'wren']);
    await n.node.stop();
  });

  // REPRODUCE (kg 2026-12-04 22:45–22:56): the group "eGPT Rodz Lulu An" renamed "An" could not move its folder (EBUSY, a
  // warm CLI's cwd), so every resolve tried again and logged it. Each app request on a door resolved its transcript
  // (doorOf → transcriptTarget): ~every 10 s with nobody talking, 263 lines in 7 min.
  it('a door read N times and N lines recorded in its chat cost one folder-rename attempt, not one per request or record; the door sends nothing', async () => {
    const st = seeded();
    st.contacts.whatsapp[GROUP].pushedName = 'Familia Grande';   // renamed: its folder should follow, and cannot
    const tried = [];
    const busy = (io) => ({ ...io, async rename(from, to) {
      if (basename(from) !== 'Familia') return io.rename(from, to);
      tried.push([basename(from), basename(to)]);
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' });
    } });
    const n = await bootDoors({ state: st, io: busy });
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    for (let i = 0; i < 10; i++) { await n.messages(encodeURIComponent(door.id)); await n.call('GET', 'chats'); }
    expect([...n.spies.P.sent, ...n.spies.S.sent]).toEqual([]);
    for (let i = 1; i <= 3; i++) {
      await n.spies.P.onIncoming(`línea ${i}`, { chatId: GROUP, chatName: 'Familia Grande', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: `L${i}` });
    }
    await idle(n);
    expect((await n.messages(encodeURIComponent(door.id))).filter((m) => m.from === 'operator' && /^línea/.test(m.text))).toHaveLength(3);
    for (let i = 0; i < 10; i++) await n.messages(encodeURIComponent(door.id));
    expect(tried).toEqual([['Familia', 'Familia Grande']]);
    expect(n.lines.filter((l) => l.includes('re-slug rename'))).toHaveLength(1);
    expect(getContact(n.state(), 'whatsapp', GROUP).slug).toBe('Familia');
    await n.node.stop();
  });

  // REPRODUCE (kg 2026-12-04 22:54, the operator: "the emoji thinking train is not being shown"): the train goes on the
  // line in the chat (👾 on the holder's account, then the mouth's own copy, its frames, off at the end) and was never in
  // the record the door shows. Now each placement reaches the door's message as it lands, and nothing more is sent.
  it('the train on a line of the group shows on that line in its door — 👾, 🤔, its frames — and is off once the reply is out; no send of its own', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const held = (turns) => (opts) => ({ sessionId: opts.sessionId ?? 's', async turn(m) { turns.push({ m }); await gate; return { text: 'listo', sessionId: this.sessionId }; }, close() {} });
    const st = seeded();
    st.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'on', threadId: 'thread-familia' } };
    const n = await bootDoors({ state: st, session: held, mouth: true, cfg: { dispatch: { thinking_frames: ['🤔', '🤓'], thinking_frame_ms: 30 } } });
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const events = sse(`${n.base}chats/${encodeURIComponent(door.id)}/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    n.spies.S.copies.push({ id: 'S1', text: 'hola' });   // the mouth's copy of the line
    const arrived = n.spies.P.onIncoming('hola', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'P1', msgHash: crossAccountMsgKey({ text: 'hola' }) });
    const shown = () => events.events.filter((e) => e.id === 'wP1').map((e) => (e.reactions ?? []).map((r) => `${r.emoji}${r.by}`).join(' '));
    await until(() => expect(shown()).toContain('🤓e'));
    expect(n.spies.P.reactions.slice(0, 1)).toEqual([`+👾 ${GROUP} #P1`]);
    expect(n.spies.S.reactions).toContain('+🤓 !familia-s:beeper.com #S1');   // the mouth's own copy
    release();
    await arrived;
    await until(() => expect(shown().at(-1)).toBe(''));
    const squash = (xs) => xs.filter((x, i) => x !== xs[i - 1]);
    expect(squash(shown().filter(Boolean)).slice(0, 3)).toEqual(['👾e', '🤔e', '🤓e']);
    expect((await n.messages(encodeURIComponent(door.id))).find((m) => m.id === 'wP1').reactions).toEqual([]);
    expect([...n.spies.P.sent, ...n.spies.S.sent]).toEqual([]);
    expect([...n.spies.P.streams, ...n.spies.S.streams].filter((s) => s.finals.length)).toHaveLength(1);
    events.close();
    await n.node.stop();
  });

  // REPRODUCE (the operator, 2026-12-20: Telegram shows the ack on his line, the app does not): the bridges' 🎧 listening mark is
  // placed through boot's outboundFor, which had no onReacted, so neither its placement nor its removal reached the door.
  it("the bridge's 🎧 listening mark on a door's line shows on it when placed and is off when taken off", async () => {
    const st = seeded();
    st.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'on', threadId: 'thread-familia' } };
    const n = await bootDoors({ state: st, mouth: true });
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const events = sse(`${n.base}chats/${encodeURIComponent(door.id)}/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    n.spies.S.copies.push({ id: 'S1', text: 'hola' });
    await n.spies.P.onIncoming('hola', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'P1', msgHash: crossAccountMsgKey({ text: 'hola' }) });
    const shown = () => events.events.filter((e) => e.id === 'wP1').map((e) => (e.reactions ?? []).map((r) => `${r.emoji}${r.by}`).join(' '));
    const out = n.spies.P.outboundFor(GROUP);
    const keyOf = () => ({ msgKey: crossAccountMsgKey({ text: 'hola' }) });
    const placed = await out.react('P1', '🎧', keyOf, 'listening', { temporary: true });
    expect(placed).toBe(true);
    await until(() => expect(shown().at(-1)).toMatch(/^🎧/));
    expect(await out.react('P1', '🎧', keyOf, 'listening', { remove: true })).toBe(true);
    await until(() => expect(shown().at(-1)).toBe(''));
    events.close();
    await n.node.stop();
  });

  // REPRODUCE (the operator, 2026-12-20: the app shows no train): the ear hands the line its display id, so the door's message is
  // named by that (wid) while the spine places the train by the platform id; the marks never reached the message.
  it('the train in a door reaches a line the record names by its display id, as in production', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const held = (turns) => (opts) => ({ sessionId: opts.sessionId ?? 's', async turn(m) { turns.push({ m }); await gate; return { text: 'listo', sessionId: this.sessionId }; }, close() {} });
    const st = seeded();
    st.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'on', threadId: 'thread-familia' } };
    await fs.mkdir(join(_HOME, 'state'), { recursive: true });
    await fs.writeFile(join(_HOME, 'state', 'msg-ids.jsonl'), `${JSON.stringify({ c: GROUP, p: 'P1', d: '1220-101530' })}\n`);
    const n = await bootDoors({ state: st, session: held, mouth: true, cfg: { dispatch: { thinking_frames: ['🤔', '🤓'], thinking_frame_ms: 30 } } });
    const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const events = sse(`${n.base}chats/${encodeURIComponent(door.id)}/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    n.spies.S.copies.push({ id: 'S1', text: 'hola' });
    const arrived = n.spies.P.onIncoming('hola', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'P1', displayId: '1220-101530', msgHash: crossAccountMsgKey({ text: 'hola' }) });
    const shown = () => events.events.filter((e) => e.id === 'w1220-101530').map((e) => (e.reactions ?? []).map((r) => `${r.emoji}${r.by}`).join(' '));
    await until(() => expect(shown()).toContain('🤓e'));
    release();
    await arrived;
    await until(() => expect(shown().at(-1)).toBe(''));
    events.close();
    await n.node.stop();
  });

  it('a file in a door is posted in the group as the operator (its own name, the caption, unsigned) and kept nowhere; back through the ear, saved there as any media, the door shows it from the record; a being\'s /media in the group shows as its file', async () => {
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
    expect(message).toMatchObject({ from: 'operator', text: 'mira', file: { name: 'foto.png', mime: 'image/png', size: bytes.length, ready: false } });
    expect(n.spies.P.media).toEqual([{ chatId: GROUP, name: 'foto.png', bytes, caption: 'mira' }]);
    expect(await fs.readdir(join(folder, 'media'))).toEqual([]);
    expect(n.turns).toEqual([]);

    // The ear: Beeper's copy saved under media/ as any arrival's, then its line.
    const tmp = join(_HOME, 'beeper-download.png');
    await fs.writeFile(tmp, bytes);
    const saved = await n.spies.P.onMedia({ chatID: GROUP, chatName: 'Familia', chatType: 'group', network: 'whatsapp', msgId: 'P1', senderName: 'An', isSender: true, ts: Date.now(), kind: 'image', mime: 'image/png', fileName: 'foto.png', caption: 'mira', isVoiceNote: false, backlog: false, localPath: tmp });
    await n.spies.P.onIncoming(withMediaLines('mira', [savedEntry(saved, { kind: 'image', localPath: tmp, fileName: 'foto.png' })]),
      { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P1', displayId: await shownAs(GROUP, 'P1') });
    await idle(n);
    const got = (await n.messages(encodeURIComponent(id))).find((m) => m.id === message.id);
    expect(got.file.ready).toBe(true);
    expect(got).toMatchObject({ from: 'operator', text: 'mira', file: { name: 'foto.png', mime: 'image/png', size: bytes.length } });
    expect(Buffer.from(await (await n.call('GET', `files/${got.file.id}`)).arrayBuffer())).toEqual(bytes);

    await until(() => expect(n.turns).toHaveLength(2));   // e and wren took the photo
    await n.spies.P.onIncoming('e mándame la nota', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'w2' });
    await idle(n);
    const sent = (await n.messages(encodeURIComponent(id))).find((m) => m.from === 'e' && m.file);
    expect(sent).toBeTruthy();
    expect(sent).toMatchObject({ text: 'la nota', file: { name: 'nota.txt' } });
    expect(await (await n.call('GET', `files/${sent.file.id}`)).text()).toBe('de la familia');
    await n.node.stop();
  });

  // REPRODUCE (the operator, 2026-12-20): the platform's id (Beeper's number) and the display id the transcript carries are two;
  // a message from the app must stay one bubble under both: doorSend answers the display id, the media index has the platform's.
  it('a Beeper door: a voice note, a text and a file from the app are one message each (the record settles it), the voice note has its player and its transcript on it; a reply and a reaction to it reach the platform id', async () => {
    const n = await bootDoors();
    const { id } = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const folder = folderOf('whatsapp', GROUP, n.state());
    await fs.mkdir(join(folder, 'media'), { recursive: true });
    const chat = encodeURIComponent(id);
    const upload = (name, type, extra, body) => fetch(`${n.base}chats/${chat}/files`, { method: 'POST', headers: { Authorization: `Bearer ${n.token()}`, 'Content-Type': type, 'X-Filename': name, 'X-Caption': '', ...extra }, body });
    const hear = async (text, platform, extra = {}) => n.spies.P.onIncoming(text, { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: platform, displayId: await shownAs(GROUP, platform), ...extra });
    const saveMedia = async (platform, meta, bytes) => {
      const tmp = join(_HOME, `beeper-${platform}`);
      await fs.writeFile(tmp, bytes);
      const out = await n.spies.P.onMedia({ chatID: GROUP, chatName: 'Familia', chatType: 'group', network: 'whatsapp', msgId: platform, senderName: 'An', isSender: true, ts: Date.now(), backlog: false, localPath: tmp, ...meta });
      for (const [path, data] of n.io.files) if (path.startsWith(join(folder, 'media'))) await fs.writeFile(path, data);   // memIo keeps the index in memory; the app reads the disk
      return out;
    };
    const mine = async () => (await n.messages(chat)).filter((m) => m.from === 'operator');

    const voice = (await (await upload('voice-1.ogg', 'audio/ogg', { 'X-Voice': '1' }, 'OggS voz')).json()).message;
    // answered and reacted to by the id the page has: the platform's goes out
    const reply = await n.call('POST', `chats/${chat}/messages`, { text: 'ok', reply_to: voice.id });
    expect(reply.status).toBe(200);
    const answered = await reply.json();
    expect(n.spies.P.sent.find((x) => x.text === 'ok')).toMatchObject({ replyTo: 'P1' });
    expect((await n.call('POST', `chats/${chat}/messages/${voice.id}/reactions`, { emoji: '👍' })).status).toBe(200);
    expect(n.spies.P.reactions).toContain(`+👍 ${GROUP} #P1`);
    await saveMedia('P1', { kind: 'audio', mime: 'audio/ogg', fileName: 'voice-1.ogg', caption: null, isVoiceNote: true }, 'OggS voz');
    await hear('(voice note, 3s — being transcribed…)', 'P1', { voiceLine: 'arrival' });
    await hear('(voice transcription, 3s) hola mundo', 'P1', { isTranscriptFromVoice: true, voiceLine: 'outcome' });   // answers the note: its own ids
    const text = (await (await n.call('POST', `chats/${chat}/messages`, { text: 'hola' })).json()).message;
    await hear('hola', 'P3');
    const photo = (await (await upload('foto.png', 'image/png', {}, '\x89PNG')).json()).message;
    const saved = await saveMedia('P4', { kind: 'image', mime: 'image/png', fileName: 'foto.png', caption: null, isVoiceNote: false }, '\x89PNG');
    await hear(withMediaLines('', [savedEntry(saved, { kind: 'image', localPath: 'foto.png', fileName: 'foto.png' })]), 'P4');
    await idle(n);

    const got = await mine();
    expect(got.map((m) => m.id)).toEqual([voice.id, answered.message.id, text.id, photo.id]);
    expect(got[0]).toMatchObject({ text: 'hola mundo', transcript: true, file: { id: voice.file.id, name: expect.stringMatching(/audio.*\.ogg$/), ready: true } });
    expect(await (await n.call('GET', `files/${got[0].file.id}`)).text()).toBe('OggS voz');
    expect(got[2]).toMatchObject({ text: 'hola' });
    expect(got[3]).toMatchObject({ file: { name: 'foto.png', ready: true } });

    await n.node.stop();
  });

  it('a Beeper door: two pictures of one Send, heard back as two messages, are one turn of the being with both', async () => {
    const state = seeded();
    state.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'accum', threadId: 'thread-familia' } };
    const n = await bootDoors({ state });
    const { id } = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    const upload = (index) => fetch(`${n.base}chats/${encodeURIComponent(id)}/files`, { method: 'POST', headers: { Authorization: `Bearer ${n.token()}`, 'Content-Type': 'image/png', 'X-Filename': `p${index}.png`, 'X-Caption': index ? '' : encodeURIComponent('@e mira'), 'X-Batch': 'batch-id-00000000001', 'X-Batch-Count': '2', 'X-Batch-Index': String(index) }, body: 'png' });
    const hear = async (text, platform) => n.spies.P.onIncoming(text, { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: platform, displayId: await shownAs(GROUP, platform), atEStart: text.startsWith('@e') });
    expect((await upload(0)).status).toBe(200);
    const first = hear('@e mira\n(image p0.png) [saved: media/p0.png]', 'P1');
    expect((await upload(1)).status).toBe(200);
    await hear('(image p1.png) [saved: media/p1.png]', 'P2');
    await first;
    await idle(n);
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].m).toContain('media/p0.png');
    expect(n.turns[0].m).toContain('media/p1.png');
    await n.node.stop();
  });

  it('a guest gets no door: 403 on POST /app/chats {being, conversation}, 404 on an operator\'s door', async () => {
    const n = await bootDoors({ agents: { ...AGENTS, egpt: { ...AGENTS.egpt, conversation_defaults: { allowed_users: ['guest:maria'] } } } });   // e takes Maria
    const { id } = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
    await n.pairWith(n.node.appDevices.issue(null, { guest: 'Maria' }).code);
    const r = await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` });
    expect(r.status).toBe(403);
    expect((await n.call('GET', `chats/${encodeURIComponent(id)}/messages`)).status).toBe(404);
    expect((await n.call('POST', `chats/${encodeURIComponent(id)}/messages`, { text: 'hola' })).status).toBe(404);
    expect(n.spies.P.sent).toEqual([]);
    await n.node.stop();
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
    await n.node.stop();
  });

  // A being's /question #<id> <text> (reply-actions-question.test.mjs parses it): its ask is in the SAME store as /msg's, so the
  // Pending tab lists it, and the answer reaches the being as an ordinary line of the operator's, replying to the question.
  describe('a being\'s /question ask', () => {
    const ASKS = join(_HOME, 'state', 'ingest-asks.json');
    const Q = (over = {}) => ({ chatId: GROUP, ids: ['P9'], question: { being: 'egpt', choices: ['a', 'b'] }, expiresAt: Date.now() + 600_000, post: { id: 'P9', text: '¿1 o 2?\n1. a\n2. b', expired: 'expired' }, ...over });
    const bootQ = async (asks) => {
      const n = await bootDoors({ io: (io) => { io.files.set(ASKS, JSON.stringify(asks)); return io; } });
      return n;
    };
    const pending = async (n) => (await n.call('GET', 'pending')).json();
    const answer = (n, id, a) => n.call('POST', `pending/${encodeURIComponent(GROUP)}/${id}`, { answer: a });

    it('is already listed while the node is still starting: the app is up before the bridges', async () => {
      const port = await freeSafeHttpPort();
      const { start } = beepers();
      const devices = createAppDevices({ path: join(_HOME, 'state', 'app-devices.json') });
      const { token } = devices.pair({ code: devices.issue('early').code, device: 'Pixel' });
      await devices.flush();
      let early = null;
      const startBridge = async (opts) => {
        early ??= await (async () => {
          const r = await fetch(`http://127.0.0.1:${port}/app/pending`, { headers: { Authorization: `Bearer ${token}` } });
          return [r.status, await r.json()];
        })();
        return start(opts);
      };
      const n = await bootApp({ state: seeded(), startBridge, app: { port }, io: (io) => { io.files.set(ASKS, JSON.stringify([Q()])); return io; },
        cfg: { beeper: { primary: { account: 'you@example.com', token: 'P' } } } });
      expect(early).toMatchObject([200, [{ id: 'P9', what: '/question' }]]);
      await n.node.stop();
    });

    it('is listed with its text and choices; a number from the Pending tab takes it and is posted in the chat as the operator\'s reply to the question', async () => {
      const n = await bootQ([Q()]);
      expect(await pending(n)).toMatchObject([{ chatId: GROUP, id: 'P9', what: '/question', choices: ['a', 'b'], text: '¿1 o 2?\n1. a\n2. b' }]);
      expect((await answer(n, 'P9', 2)).status).toBe(200);
      expect(await pending(n)).toEqual([]);
      expect(n.spies.P.sent).toEqual([{ text: '2. b', chatId: GROUP, replyTo: 'P9' }]);
      expect((await answer(n, 'P9', 2)).status).toBe(410);
      expect(n.spies.P.sent).toHaveLength(1);
      await n.node.stop();
    });

    it('with no numbered lines it is yes / no: yes from Pending is posted as the answer', async () => {
      const n = await bootQ([Q({ question: { being: 'egpt' } })]);
      expect((await pending(n))[0].choices).toBeUndefined();
      expect((await answer(n, 'P9', 'yes')).status).toBe(200);
      expect(n.spies.P.sent).toEqual([{ text: 'yes', chatId: GROUP, replyTo: 'P9' }]);
      await n.node.stop();
    });

    it('an operator\'s reply to the question in the chat takes the ask AND reaches the being like any line', async () => {
      const n = await bootQ([Q()]);
      await n.spies.P.onIncoming('mejor la 2', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P10', replyToId: 'P9' });
      await idle(n);
      expect(await pending(n)).toEqual([]);
      expect(n.turns.length).toBeGreaterThan(0);   // e and wren are both on in this group
      expect(n.turns.every((t) => /mejor la 2/.test(t.m))).toBe(true);
      await n.node.stop();
    });

    it('a line that is not a reply to the question leaves it open', async () => {
      const n = await bootQ([Q()]);
      await n.spies.P.onIncoming('otra cosa', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, isSender: true, msgKey: 'P11' });
      await idle(n);
      expect(await pending(n)).toHaveLength(1);
      await n.node.stop();
    });

    it('a being\'s /question in a door: the SSE event of its message carries ask {chatId, id, choices}, and POST /app/pending with those values answers it', async () => {
      const asking = (turns) => (opts) => ({ sessionId: opts.sessionId ?? 's', async turn(m) { turns.push({ m }); return { text: '/question #P1 ¿cuál?\n1. uno\n2. dos', sessionId: this.sessionId }; }, close() {} });
      const st = seeded();
      st.contacts.whatsapp[GROUP].agents = { egpt: { mode: 'on', threadId: 'thread-familia' } };
      const n = await bootDoors({ state: st, session: asking });
      const door = await (await n.call('POST', 'chats', { being: 'e', conversation: `whatsapp/${GROUP}` })).json();
      const events = sse(`${n.base}events`, { Authorization: `Bearer ${n.token()}` });
      await n.spies.P.onIncoming('hola', { chatId: GROUP, chatName: 'Familia', network: 'whatsapp', chatType: 'group', userId: 'owner-1', senderName: 'An', authorized: true, msgKey: 'P1' });
      await idle(n);
      const asked = () => events.events.filter((e) => e.chat?.id === door.id && /¿cuál\?/.test(e.message?.text ?? ''));
      await until(() => expect(asked()).toHaveLength(1));
      const [{ ask }] = asked();
      expect(ask).toEqual({ chatId: GROUP, id: expect.any(String), choices: ['uno', 'dos'] });
      expect(await pending(n)).toMatchObject([{ chatId: ask.chatId, id: ask.id, what: '/question' }]);
      const r = await n.call('POST', `pending/${encodeURIComponent(ask.chatId)}/${encodeURIComponent(ask.id)}`, { answer: 1 });
      expect(r.status).toBe(200);
      expect(n.spies.P.sent.at(-1)).toMatchObject({ text: '1. uno', chatId: GROUP, replyTo: ask.id });
      events.close();
      await n.node.stop();
    });

    it('a /msg ask answered from Pending is not posted as an operator line: it behaves as before', async () => {
      const msg = { chatId: GROUP, ids: ['P8'], expiresAt: Date.now() + 600_000, msg: { being: 'egpt', name: 'Ana', label: 'Ana', text: 'hola' }, post: { id: 'P8', text: 'q', expired: 'e' } };
      const n = await bootQ([msg]);
      expect((await pending(n))[0]).toMatchObject({ what: '/msg' });
      expect((await answer(n, 'P8', 'no')).status).toBe(200);
      expect(n.spies.P.sent.map((x) => x.text)).not.toContain('no');
      expect(n.turns).toHaveLength(0);
      await n.node.stop();
    });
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
      await until(() => expect(shownOn(chat.events, mine.id)).toContain('🤓e'));
      expect(squash(shownOn(chat.events, mine.id)).slice(0, 4)).toEqual(['', '👾e', '🤔e', '🤓e']);
      await b.entered;
      expect(n.turns).toHaveLength(1);
      b.release();
      await idle(n);
      expect(settled(await n.messages('app:egpt'))).toBeTruthy();
      await until(() => expect(shownOn(chat.events, mine.id).at(-1)).toBe(''));
      const own = (await n.messages('app:egpt')).find((m) => m.id === mine.id);
      expect(own.reactions).toEqual([]);
      expect(own.edited).toBe(false);
      chat.close();
      await n.node.stop();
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
    await until(() => expect(shownOn(chat.events, more.id).at(-1)).toBe('👍e'));
    expect(squash(shownOn(chat.events, more.id))).toEqual(['', '✍️e', '👍e']);
    expect(b.injected).toEqual([expect.stringContaining('y también esto')]);
    b.release();
    await idle(n);
      expect(settled(await n.messages('app:egpt'))).toBeTruthy();
    expect(n.turns).toHaveLength(1);
    expect((await n.messages('app:egpt')).find((m) => m.id === more.id).reactions).toEqual([{ emoji: '👍', by: 'e' }]);
    chat.close();
    await n.node.stop();
  });

  it('REPRODUCE: /app/events says the settled reply once; the train on the line is no notification', async () => {
    const b = heldBrain();
    const n = await bootApp({ session: b.session, cfg: FRAMES });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    await n.call('POST', 'chats', { being: 'e' });
    const chat = sse(`${n.base}chats/app%3Aegpt/events?since=0`, { Authorization: `Bearer ${n.token()}` });
    const all = sse(`${n.base}events`, { Authorization: `Bearer ${n.token()}` });
    const { message: mine } = await (await n.call('POST', 'chats/app:egpt/messages', { text: 'hola' })).json();
    await until(() => expect(shownOn(chat.events, mine.id)).toContain('🤓e'));
    b.release();
    await until(() => expect(shownOn(chat.events, mine.id).at(-1)).toBe(''));
    // A later being line closes the window: the feed is one ordered queue, so a notification for the train would come first.
    await n.node.appPort.send('app:egpt', 'fin', { persona: 'egpt' });
    await until(() => expect(all.events.at(-1)?.message.text).toBe('fin'));
    expect(all.events.map((e) => [e.chat.id, e.message.from])).toEqual([['app:egpt', 'e'], ['app:egpt', 'e']]);
    expect(all.events[0].message.text).toMatch(/^respuesta a .*: hola$/);
    chat.close();
    all.close();
    await n.node.stop();
  });
});

describe('guests and DMs (v1.0) through a real boot', () => {
  // E takes Maria by name; Wren takes '*', which is anyone but a guest.
  const GUESTED = { egpt: { ...AGENTS.egpt, conversation_defaults: { allowed_users: ['guest:maria'] } }, wren: { ...AGENTS.wren, conversation_defaults: { allowed_users: ['*'] } } };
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
    await idle(n);
    expect(await said(n, 'app:g.maria.egpt', 'e')).toHaveLength(1);
    expect(await said(n, 'app:g.maria.egpt', 'wren')).toEqual([]);
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].cwd).toBe(join(_HOME, 'conversations', 'app', 'e.maria'));
    expect(n.io.files.get(join(n.turns[0].cwd, 'transcript.kg.md'))).toMatch(/^Maria@\[e\.maria\]\.app \(\d\d:\d\d\) #\S+: @wren hola$/m);
    // a guest's /<handle> command is no command: no pairing code, no device list
    await n.asMaria('POST', 'chats/app:g.maria.egpt/messages', { text: '/e pair guest Juan' });
    await idle(n);
    expect(await said(n, 'app:g.maria.egpt', 'e')).toHaveLength(2);
    expect((await n.messages('app:g.maria.egpt')).some((m) => /pairing code/.test(m.text))).toBe(false);
    expect(n.node.appDevices.list().map((d) => d.device)).toEqual(['pixel', 'guest:maria']);
    expect((await (await n.asOp('GET', 'chats')).json())).toEqual([]);
    await n.node.stop();
  });

  it('a DM: conversations/app/dm.maria, An@ and Maria@[dm.maria].app in its transcript, each line on the other\'s /app/events; a being only when named at the start and admitted', async () => {
    const n = await withGuest();
    const dm = await (await n.asOp('POST', 'chats', { person: 'guest:maria' })).json();
    expect(dm).toEqual({ id: 'app:dm.maria', title: 'Maria', being: null, emoji: '', kind: 'dm', person: { id: 'guest:maria', name: 'Maria' } });
    const held = { access_level: 'reader', sandboxed: true };
    expect(getContact(n.state(), 'app', 'app:dm.maria')?.entry.agents).toEqual({ egpt: held, wren: held });
    const toMaria = sse(`${n.base}events`, { Authorization: `Bearer ${n.maria}` });
    const toOp = sse(`${n.base}events`, { Authorization: `Bearer ${n.op}` });
    await until(() => expect(n.lines.filter((l) => /^\[app\] events: .* opened/.test(l))).toHaveLength(2));   // both streams are open; the feed is one ordered queue behind them
    await n.asOp('POST', 'chats/app%3Adm.maria/messages', { text: 'hola Maria' });
    await until(() => expect(toMaria.events.map((e) => e.message.text)).toEqual(['hola Maria']));
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'hola An' });
    await until(() => expect(toOp.events.map((e) => e.message.text)).toEqual(['hola An']));
    expect(toMaria.events[0]).toMatchObject({ chat: { id: 'app:dm.maria', title: 'An', kind: 'dm', person: { id: 'an@kg', name: 'An' } }, message: { from: 'operator', name: 'An' } });
    expect(toOp.events[0]).toMatchObject({ chat: { id: 'app:dm.maria', title: 'Maria', kind: 'dm', person: { id: 'guest:maria', name: 'Maria' } }, message: { from: 'guest:maria', name: 'Maria' } });
    const transcript = () => n.io.files.get(join(_HOME, 'conversations', 'app', 'dm.maria', 'transcript.kg.md')) ?? '';
    await until(() => {
      expect(transcript()).toMatch(/^An@\[dm\.maria\]\.app \(\d\d:\d\d\) #\S+: hola Maria$/m);
      expect(transcript()).toMatch(/^Maria@\[dm\.maria\]\.app \(\d\d:\d\d\) #\S+: hola An$/m);
    });
    expect(n.turns).toEqual([]);
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: '@wren ¿estás?' });
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: 'y tú, @e?' });
    await n.asMaria('POST', 'chats/app%3Adm.maria/messages', { text: '@e ¿estás?' });
    await idle(n);
    expect(await said(n, 'app:dm.maria', 'e')).toHaveLength(1);
    expect(n.turns).toHaveLength(1);
    expect(n.turns[0].cwd).toBe(join(_HOME, 'conversations', 'app', 'dm.maria'));
    expect(n.turns[0].m).toMatch(/¿estás\?$/);
    expect(await said(n, 'app:dm.maria', 'wren')).toEqual([]);
    await until(() => {
      expect(toOp.events.filter((e) => e.message.from === 'e')).toHaveLength(1);
      expect(toMaria.events.filter((e) => e.message.from === 'e')).toHaveLength(1);
    });
    toMaria.close();
    toOp.close();
    await n.node.stop();
  });
});

describe('the phone (v1.1) through a real boot', () => {
  const N = { key: '0|com.whatsapp|1|ana|1', app: 'com.whatsapp', app_label: 'WhatsApp', title: 'Ana', text: 'hola, ¿vienes?', ts: Date.now() - 60_000, category: 'msg' };

  it('the mirror: conversations/app/phone, no being on, its lines 📱 <app_label>@[phone].app with no id; no turn; the text in the transcript alone', async () => {
    const n = await bootApp();
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    expect((await n.call('POST', 'phone/notifications', [N, { ...N, key: 'k2', app: 'com.google.android.gm', app_label: 'Gmail', title: 'Factura', text: null }])).status).toBe(204);
    const transcript = () => n.io.files.get(join(_HOME, 'conversations', 'app', 'phone', 'transcript.kg.md')) ?? '';
    await until(() => {
      expect(transcript()).toMatch(/^📱 WhatsApp@\[phone\]\.app \(\d\d:\d\d\): Ana — hola, ¿vienes\?$/m);
      expect(transcript()).toMatch(/^📱 Gmail@\[phone\]\.app \(\d\d:\d\d\): Factura$/m);
    });
    const entry = getContact(n.state(), 'app', 'app:phone');
    expect(entry.slug).toBe('phone');
    expect(Object.keys(entry.entry.agents ?? {})).toEqual([]);
    await idle(n);
    expect(n.turns).toEqual([]);
    expect(n.lines.join('\n')).not.toMatch(/vienes|Factura/);
    expect(await (await n.call('GET', 'chats')).json()).toEqual([]);
    await n.node.stop();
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
    await n.node.stop();
  });
});

describe('the Pending tab (GET /app/pending, POST /app/pending/<chat>/<id>) through a real boot', () => {
  const ASKS = join(_HOME, 'state', 'ingest-asks.json');
  const FAR = () => Date.now() + 10 * 60_000;
  const TO = (over = {}) => ({ chatId: 'app:egpt', ids: ['p1'], body: 'echo hi', expiresAt: FAR(), post: { id: 'p1', text: 'received "message", dispatch?\nline two', expired: 'expired' }, ...over });
  const MSG = (over = {}) => ({ chatId: 'app:egpt', ids: ['m1'], expiresAt: FAR(), msg: { being: 'egpt', name: 'Ana', label: 'Ana', text: 'hola' }, post: { id: 'm1', text: 'egpt wants to send to Ana', expired: 'expired' }, ...over });
  const bootAsks = async (asks, extra = {}) => {
    const n = await bootApp({ io: (io) => { io.files.set(ASKS, JSON.stringify(asks)); return io; }, ...extra });
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    return n;
  };
  const post = (n, chat, id, answer) => n.call('POST', `pending/${encodeURIComponent(chat)}/${id}`, { answer });
  const taken = (n, what) => n.lines.filter((l) => l.includes(what));

  it('GET lists a live ask with what, title, text and its deadline; an expired one is not listed', async () => {
    const at = FAR();
    const n = await bootAsks([TO({ expiresAt: at, ev: { chatName: 'Casa' } }), MSG({ expiresAt: Date.now() - 1000 })]);
    expect(await (await n.call('GET', 'pending')).json()).toEqual([{ chatId: 'app:egpt', id: 'p1', what: '/to', title: 'Casa', text: 'received "message", dispatch?\nline two', expiresAt: at }]);
    await n.node.stop();
  });

  it('POST yes on a /msg ask is the owner\'s reply: approved, taken, and a second answer is 410', async () => {
    const n = await bootAsks([MSG()]);
    expect((await post(n, 'app:egpt', 'm1', 'yes')).status).toBe(200);
    expect(taken(n, 'approved by')).toHaveLength(1);
    expect(await (await n.call('GET', 'pending')).json()).toEqual([]);
    expect((await post(n, 'app:egpt', 'm1', 'yes')).status).toBe(410);
    expect(taken(n, 'approved by')).toHaveLength(1);
    await n.node.stop();
  });

  it('POST no drops it; a number picks one of the choices', async () => {
    const choices = [{ surface: 'x', jid: 'j1', name: 'A' }, { surface: 'x', jid: 'j2', name: 'B' }];
    const n = await bootAsks([MSG({ choices: undefined, msg: { ...MSG().msg, choices } }), MSG({ ids: ['m2'], post: { id: 'm2', text: 'q', expired: 'e' } })]);
    expect((await (await n.call('GET', 'pending')).json())[0]).toMatchObject({ id: 'm1', choices: ['A', 'B'] });
    expect((await post(n, 'app:egpt', 'm1', 2)).status).toBe(200);
    expect((await post(n, 'app:egpt', 'm2', 'no')).status).toBe(200);
    expect(taken(n, 'dropped by')).toHaveLength(1);
    expect(taken(n, 'approved by')).toHaveLength(1);
    await n.node.stop();
  });

  it('an answer that is neither yes, no nor a number is 400 and leaves the ask', async () => {
    const n = await bootAsks([MSG()]);
    expect((await post(n, 'app:egpt', 'm1', 'maybe')).status).toBe(400);
    expect(await (await n.call('GET', 'pending')).json()).toHaveLength(1);
    await n.node.stop();
  });

  it('a chat id with a slash (a Telegram topic) round-trips through the URL', async () => {
    const n = await bootAsks([TO({ chatId: 'tg:-100123/42' })]);
    expect((await (await n.call('GET', 'pending')).json())[0].chatId).toBe('tg:-100123/42');
    expect((await post(n, 'tg:-100123/42', 'p1', 'yes')).status).toBe(200);
    expect(taken(n, 'dispatched by')).toHaveLength(1);
    expect(await (await n.call('GET', 'pending')).json()).toEqual([]);
    await n.node.stop();
  });

  it('two answers at once: exactly one takes effect, the other is 410 and sends nothing', async () => {
    const n = await bootAsks([MSG()]);
    const rs = await Promise.all([post(n, 'app:egpt', 'm1', 'yes'), post(n, 'app:egpt', 'm1', 'yes')]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 410]);
    expect(taken(n, 'approved by')).toHaveLength(1);
    await n.node.stop();
  });

  it('a guest gets 403 on both', async () => {
    const n = await bootApp({ io: (io) => { io.files.set(ASKS, JSON.stringify([MSG()])); return io; } });
    await n.pairWith(n.node.appDevices.issue(null, { guest: 'Maria' }).code);
    expect((await n.call('GET', 'pending')).status).toBe(403);
    expect((await post(n, 'app:egpt', 'm1', 'yes')).status).toBe(403);
    expect(taken(n, 'approved by')).toHaveLength(0);
    await n.node.stop();
  });
});

describe('GET/PUT /app/config through boot', () => {
  it('reads and writes the node\'s config.yaml; the change is audited as /config on the logging group\'s line', async () => {
    const file = join(_HOME, 'config', 'config.yaml');
    await fs.mkdir(dirname(file), { recursive: true });
    const n = await bootApp();
    await fs.writeFile(file, 'node_name: kg\n# mine\nstop_phrase: HALT NOW\n');
    await n.pairWith(n.node.appDevices.issue('pixel').code);
    const got = await (await n.call('GET', 'config')).json();
    expect(got.options.find((o) => o.path === 'stop_phrase')).toMatchObject({ set: true, value: 'HALT NOW' });
    const r = await n.call('PUT', 'config', { path: 'stop_phrase', value: 'HALT', was: 'HALT NOW' });
    expect(r.status).toBe(200);
    expect(await fs.readFile(file, 'utf8')).toBe('node_name: kg\n# mine\nstop_phrase: HALT\n');
    await n.node.stop();
    await fs.rm(dirname(file), { recursive: true, force: true });
  });
});
