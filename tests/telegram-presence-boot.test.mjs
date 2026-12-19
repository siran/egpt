// telegram-presence-boot.test.mjs — require_owner_present through a whole boot: the limb is handed the owners live (boot's
// presence), and a line the limb flags `absent` is recorded in the transcript and nothing else happens — no being wakes, no
// command runs (/split included), no question is answered or asked, nothing is posted. The same line with an owner present
// does all of it (the control). Generic fixtures only.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-telegram-presence-boot-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

let boot, emptyState, ensureContact;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, ensureContact } = await import('../src/conversations-state.mjs'));
});
afterAll(async () => {
  delete process.env.EGPT_HOME;
  try { await fs.rm(_HOME, { recursive: true, force: true }); } catch {}
});

const AGENTS = { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], name: 'E', conversation_defaults: { allowed_users: ['*'] } }, other: { configuration: 'egpt', handles: ['o'], name: 'O' } };
const CONFIG = () => ({
  node_name: 'kg', user_name: 'John', bridge_signature_close: '🏰',
  limbs: { beeper: { main: { account: 'you@example.com', token: 'TOK-b' } }, telegram: { main: { account: 'edw_bot' } } },
  networks: { telegram: { allowed_users: [42] } },
  agents: AGENTS,
});

function memIo() {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    files,
    appendFile: async (path, data) => files.set(path, `${files.get(path) ?? ''}${data}`),
    writeFile: async (path, data) => files.set(path, String(data)),
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
  };
}
const turns = [];
const fakeSession = (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn(m) { turns.push(String(m)); return { text: `↩ ${m}`, sessionId: 'sess-1' }; }, close() {} });
// One spy per start call; send() sees the bytes the port finally posts. Telegram declares visibleOnly, as the real limb does.
function fakeTransport(declared = {}) {
  const built = [];
  const start = async (opts) => {
    const spy = { opts, onIncoming: opts.onIncoming, sent: [], streams: [] };
    built.push(spy);
    return {
      ...declared,
      async send(text, o) { spy.sent.push({ text, chatId: o?.chatId }); return { ok: true }; },
      startStreamMessage(init, o) { const h = { delivered: false, chatId: o?.chatId, update() {}, async finish() { this.delivered = true; } }; spy.streams.push(h); return h; },
      wasSentByUs: () => false,
      isAlive: () => true, stop() {},
    };
  };
  return { start, built };
}


const GROUP = 'tg:-1000000000701';
let REQUIRE = true;
const stateWithChats = () => {
  let st = emptyState();
  st = ensureContact(st, 'telegram', GROUP, { pushedName: 'Contoso', slugHint: 'contoso' }).state;
  st.contacts.telegram[GROUP].agents = { egpt: { mode: 'on' } };
  return st;
};
async function bootWith() {
  await fs.mkdir(`${_HOME}/secrets`, { recursive: true });
  await fs.writeFile(`${_HOME}/secrets/telegram-main.token`, '123456:FAKE-telegram-token\n');
  const beeper = fakeTransport();
  const tg = fakeTransport({ visibleOnly: true });
  const io = memIo();
  const config = CONFIG();
  config.limbs.telegram.main.require_owner_present = REQUIRE;
  let convState = stateWithChats();
  const app = await boot({
    readConfig: () => config, startBridge: beeper.start, startTelegram: tg.start, makeSession: fakeSession,
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState, writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0, exit: () => {}, now: () => Date.UTC(2026, 11, 19, 14, 5), log: { line: () => {} },
  });
  const spy = tg.built[0];
  let seq = 0;
  const line = (body, over = {}) => spy.onIncoming(body, { chatId: GROUP, chatName: 'Contoso', chatType: 'group', network: 'telegram', userId: '9001', senderName: 'Guest', isSender: false, authorized: false, atEStart: true, atEAnywhere: true, msgKey: `m${++seq}`, msgTs: Date.now(), ...over });
  const transcript = () => [...io.files].filter(([p]) => p.includes('transcript')).map(([, t]) => t).join('\n');
  return { app, spy, tg, config, line, transcript };
}

describe('boot hands the limb the owners, live', () => {
  it('presence() is the node\'s owners for telegram when the option is on, null when off, read from the config each call', async () => {
    const on = await bootWith();
    expect(on.spy.opts.presence()).toEqual([42]);
    on.config.networks.telegram.allowed_users = [42, 43];
    expect(on.spy.opts.presence()).toEqual([42, 43]);
    on.config.limbs.telegram.main.require_owner_present = false;
    expect(on.spy.opts.presence()).toBeNull();
    on.app.stop();
  });
});

describe('a line the limb flags absent', () => {
  it('is recorded and wakes nobody, runs no command (/split included), answers no question, posts nothing', async () => {
    turns.length = 0;
    const t = await bootWith();
    await t.line('/e split quiet', { absent: true });
    await t.line('/e config', { absent: true, userId: '42', authorized: true });
    await t.line('e hola, ¿estás?', { absent: true });
    await t.line('e hola desde un edit', { absent: true, isStageDirection: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(turns).toEqual([]);
    expect(t.tg.built[0].sent).toEqual([]);
    expect(t.transcript()).toContain('e hola, ¿estás?');
    expect(t.transcript()).toContain('/e split quiet');
    t.app.stop();
  });
  it('control: the same lines with an owner present wake the being', async () => {
    turns.length = 0;
    const t = await bootWith();
    await t.line('e hola, ¿estás?');
    await vi.waitFor(() => expect(turns.length).toBeGreaterThan(0));
    t.app.stop();
  });
});
