// app-boot.test.mjs — limbs.app through a real boot and a real loopback server: a paired device is the operator
// (it wakes a being an owner-only node keeps from strangers, and its /<handle> pair is a command), an app chat is
// a conversation under conversations/app/ seeded with its being, the reply leaves through the one sender over
// SSE, and /app/status is assembled from what the spine knows.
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

let boot, emptyState, getContact;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, getContact } = await import('../src/conversations-state.mjs'));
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
async function bootApp({ app: appCfg = {}, cfg: more = {}, session = brain } = {}) {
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
  let convState = emptyState();
  const node = await boot({
    readConfig: () => cfg,
    startBridge: async () => { throw new Error('no Beeper on this node'); },
    makeSession: session(turns),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState,
    writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0,
    log: { line: (s) => lines.push(s) },
  });
  const base = `http://127.0.0.1:${port}/app/`;
  let token = null;
  const call = (method, path, body) => fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const pairWith = async (code) => { const r = await call('POST', 'pair', { code, device: 'Pixel 8' }); token = (await r.json()).token; return r; };
  const messages = async (id) => (await (await call('GET', `chats/${id}/messages?since=0`)).json()).messages;
  return { node, io, turns, lines, base, call, pairWith, messages, token: () => token, state: () => convState };
}

const settled = (msgs) => msgs.find((m) => m.from === 'e' && m.done && /respuesta a/.test(m.text));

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
    });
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
