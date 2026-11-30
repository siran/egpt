// retry-command-boot.test.mjs — /<handle> retry in a plain chat (WhatsApp, Telegram) through a whole boot: the last line nobody
// answered (a chat in `mention` mode, a line that did not call the being) is answered as its sender, through the normal turn
// path, recorded once. Who may type it, and what it says when there is nothing to answer. Generic fixtures only.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-retry-command-boot-home`;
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

const AGENTS = { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], name: 'E' }, other: { configuration: 'egpt', handles: ['o'], name: 'O' } };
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
const fakeSession = (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn(m) { turns.push(m); return { text: `↩ ${m.split('\n').at(-1)}`, sessionId: 'sess-1' }; }, close() {} });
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


const WA = '!family-room';                 // WhatsApp group, egpt answers only when called
const TG = 'tg:-200';                     // Telegram group, the same
const HELPER = 'u-3';                     // may wake egpt here
const MEMBER = 'u-2';                     // may not
const stateWith = () => {
  let st = emptyState();
  for (const [surface, jid, name] of [['whatsapp', WA, 'Family Room'], ['telegram', TG, 'Study Group']]) {
    st = ensureContact(st, surface, jid, { pushedName: name, slugHint: name.toLowerCase().replace(/\W+/g, '-') }).state;
    st.contacts[surface][jid].agents = { egpt: { mode: 'mention', allowed_users: [HELPER] } };
  }
  return st;
};
async function bootWith() {
  turns.length = 0;
  await fs.mkdir(`${_HOME}/secrets`, { recursive: true });
  await fs.writeFile(`${_HOME}/secrets/telegram-main.token`, '123456:FAKE-telegram-token\n');
  const beeper = fakeTransport();
  const tg = fakeTransport({ visibleOnly: true });
  const io = memIo();
  let convState = stateWith();
  const app = await boot({
    readConfig: CONFIG, startBridge: beeper.start, startTelegram: tg.start, makeSession: fakeSession,
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState, writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0, exit: () => {}, now: () => Date.UTC(2026, 10, 25, 14, 5), log: { line: () => {} },
  });
  const who = { [HELPER]: 'Carla', [MEMBER]: 'Beto', 42: 'An' };
  const from = (surface, chat, userId, over = {}) => ({ chatId: chat, chatName: surface === 'whatsapp' ? 'Family Room' : 'Study Group', network: surface, chatType: 'group', userId, senderName: who[userId], authorized: false, isSender: false, msgKey: `m-${Math.random()}`, ...over });
  const say = (surface, chat, userId, body, over = {}) => (surface === 'whatsapp' ? beeper : tg).built[0].onIncoming(body, from(surface, chat, userId, over));
  const sent = (surface, chat) => (surface === 'whatsapp' ? beeper : tg).built[0].sent.filter((s) => s.chatId === chat).map((s) => s.text);
  const transcript = () => [...io.files].filter(([p]) => /transcript\.md$/.test(p)).map(([, t]) => t).join('\n');
  const counted = (name) => [...io.files].some(([p, v]) => p.includes('/stats/') && v.includes(name));   // the member stats are written beside the record
  return { app, say, sent, transcript, counted, io };
}
const count = (text, re) => text.split('\n').filter((l) => re.test(l)).length;

describe.each([['whatsapp', WA], ['telegram', TG]])('/e retry in a plain %s chat', (surface, chat) => {
  it('answers the last unanswered line as its sender, once recorded; the confirmation is short and there; a second retry has nothing to answer', async () => {
    const t = await bootWith();
    await t.say(surface, chat, MEMBER, 'alguien sabe la hora del examen?');   // does not call egpt: recorded, never answered
    await vi.waitFor(() => expect(t.transcript()).toContain('alguien sabe la hora del examen?'));
    await vi.waitFor(() => expect(t.counted('Beto')).toBe(true));
    expect(turns).toHaveLength(0);
    await t.say(surface, chat, 42, '/e retry', { authorized: true, isSender: true });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatch(/Beto@\[[^\]]*\]\.\S+ \(\d\d:\d\d\)[^\n]*: alguien sabe la hora del examen\?$/);   // Beto's line, Beto's name
    await vi.waitFor(() => expect(count(t.transcript(), /^E@.*alguien sabe la hora del examen\?$/)).toBe(1));
    expect(t.sent(surface, chat).filter((s) => /^retrying the line from \d\d:\d\d/.test(s))).toHaveLength(1);
    expect(count(t.transcript(), /^Beto@.*alguien sabe la hora del examen\?$/)).toBe(1);
    expect(count(t.transcript(), /^E@.*alguien sabe la hora del examen\?$/)).toBe(1);
    await t.say(surface, chat, 42, '/e retry', { authorized: true, isSender: true });
    await vi.waitFor(() => expect(t.sent(surface, chat).some((s) => s.startsWith('nothing to retry: the last line was answered'))).toBe(true));
    expect(turns).toHaveLength(1);
    t.app.stop();
  });

  it('someone who may wake the being here may type it; someone who may not is refused and nothing runs', async () => {
    const t = await bootWith();
    await t.say(surface, chat, MEMBER, 'una pregunta sin respuesta');
    await vi.waitFor(() => expect(t.transcript()).toContain('una pregunta sin respuesta'));
    await vi.waitFor(() => expect(t.counted('Beto')).toBe(true));
    await t.say(surface, chat, MEMBER, '/e retry');
    await vi.waitFor(() => expect(t.sent(surface, chat).some((s) => /you may not wake egpt here/.test(s))).toBe(true));
    expect(turns).toHaveLength(0);
    await t.say(surface, chat, HELPER, '/e retry');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatch(/Beto@.*: una pregunta sin respuesta$/);
    t.app.stop();
  });
});
