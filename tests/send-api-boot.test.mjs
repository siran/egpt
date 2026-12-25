// send-api-boot.test.mjs — `node "$EGPT_ASK_SPINE" send <chat> [--file f] [-- text]` (being-link `send chat`) through a whole
// boot: an unboxed being (access_level regular|all) says something into a chat it answers in WITHOUT the operator's yes, it
// is written to the target's transcript as the being's line, refused for boxed / sandbox / reader beings and for chats the
// being does not answer in, and the daemon log's one audit line never carries the text. Generic fixtures only.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-send-api-boot-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripNodeSignature } from '../src/node-signature.mjs';
import { reactionAction } from '../src/dispatch-line.mjs';

let boot, emptyState, ensureContact, slugDir;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, ensureContact, slugDir } = await import('../src/conversations-state.mjs'));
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

const ORIGIN = '!fam:beeper.com';        // where the being writes it: egpt answers here
const TARGET = '!contoso-hq';            // egpt answers here
const QUIET = '!quiet-room';             // egpt does not answer here
const FORK = '!side:beeper.com';         // a /split fork of ORIGIN: parent_chat + transcript + conversation_path, no slug of its own (as a topic's entry)
const AGENTS = { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], name: 'E' }, other: { configuration: 'egpt', handles: ['o'], name: 'O' } };
const CONFIG = (extra = {}) => ({ node_name: 'kg', user_name: 'An', limbs: { beeper: { main: { account: 'you@example.com', token: 'TOK-b' } } }, agents: AGENTS, ...extra });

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
    copyFile: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); },
  };
}
function fakeTransport() {
  const built = [];
  let n = 0;
  const start = async (opts) => {
    const spy = { opts, sent: [], streams: [], media: [], edits: [] };
    built.push(spy);
    return {
      async editMessage(chatId, id, text) { spy.edits.push({ chatId, id, text }); return true; },
      async send(text, o) { const id = `m${++n}`; spy.sent.push({ text, chatId: o?.chatId, id }); return { ok: true, confirmedId: id }; },
      async sendMedia(chatId, path, o) { const id = `m${++n}`; spy.media.push({ chatId, path, caption: o?.caption ?? null, id }); return { ok: true, confirmedId: id }; },
      async sendReaction() { return true; },
      startStreamMessage(init, o) {
        const h = { init, finals: [], chatId: o?.chatId, update() {}, async finish(t) { this.finals.push(t); } };
        spy.streams.push(h); return h;
      },
      wasSentByUs: (chatId, id) => spy.sent.some((m) => m.id === id) || spy.media.some((m) => m.id === id),
      isAlive: () => true, stop() {},
    };
  };
  return { start, built };
}

const T0 = Date.UTC(2026, 10, 27, 14, 5);
const MIN = 60_000;
let app = null;
afterEach(() => { try { app?.stop(); } catch {} app = null; });

const stateWithChats = () => {
  let st = emptyState();
  for (const [jid, name, being] of [[ORIGIN, 'fam', 'egpt'], [TARGET, 'Contoso HQ', 'egpt'], [QUIET, 'Quiet Room', 'other']]) {
    st = ensureContact(st, 'whatsapp', jid, { pushedName: name, slugHint: name.toLowerCase().replace(/\W+/g, '-') }).state;
    st.contacts.whatsapp[jid].agents = { [being]: { mode: 'on' } };
  }
  st.contacts.whatsapp[FORK] = { conversation_path: st.contacts.whatsapp[ORIGIN].conversation_path ?? `whatsapp/${st.contacts.whatsapp[ORIGIN].slug}`, pushedName: 'Side', parent_chat: ORIGIN, transcript: 'side', agents: { egpt: { mode: 'on' } } };
  return st;
};

// `reply`: what the being answers with, whatever it is asked.
// `bareFork`: every read of the state shows the fork's entry without a slug, as a live node's topic entries are (arrival would otherwise heal one in).
async function bootWith(config, { reply = '', io = memIo(), bareFork = false } = {}) {
  const beeper = fakeTransport();
  const lines = [];
  let clock = T0;
  let convState = stateWithChats();
  app = await boot({
    readConfig: () => config,
    startBridge: beeper.start,
    makeSession: (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn() { return { text: reply, sessionId: 'sess-1' }; }, close() {} }),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => {
      const e = convState.contacts?.whatsapp?.[FORK];
      if (!bareFork || !e?.slug) return convState;
      const { slug, ...bare } = e;
      return { ...convState, contacts: { ...convState.contacts, whatsapp: { ...convState.contacts.whatsapp, [FORK]: bare } } };
    },
    writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0, exit: () => {},
    now: () => clock, log: { line: (s) => lines.push(s) },
  });
  const spy = beeper.built[0];
  let seq = 0;
  const human = (body, over = {}) => app.spine.handleInbound({ body, from: { chatId: ORIGIN, chatName: 'fam', network: 'whatsapp', userId: 'an', senderName: 'An', isSender: true, authorized: true, msgKey: `in${++seq}`, ...over } });
  // The owner's (or a stranger's) answer: a reply to the question post, or a reaction on it.
  const answer = (id, body, { owner = true } = {}) => human(body, { replyToId: id, ...(owner ? {} : { userId: 'pepe', senderName: 'Pepe', isSender: false, authorized: false }) });
  const react = (id, emoji, { owner = true } = {}) => app.spine.handleInbound({ body: reactionAction({ emoji, targetId: id, snippet: '✋' }), from: { chatId: ORIGIN, chatName: 'fam', network: 'whatsapp', userId: owner ? 'an' : 'pepe', senderName: owner ? 'An' : 'Pepe', isSender: false, authorized: owner, isReaction: true, msgKey: id } });
  const sentTo = (room) => spy.sent.filter((s) => s.chatId === room).map((s) => ({ ...s, text: stripNodeSignature(s.text) }));
  const finalsIn = (room) => spy.streams.filter((s) => s.chatId === room).flatMap((s) => s.finals).map((t) => stripNodeSignature(String(t)));
  const quiet = (room) => sentTo(room).length + spy.media.filter((m) => m.chatId === room).length + spy.streams.filter((s) => s.chatId === room).length;
  const question = () => sentTo(ORIGIN).find((s) => s.text.startsWith('✋'));
  const transcriptOf = (needle) => [...io.files].filter(([p]) => /transcript/.test(p) && p.includes(needle)).map(([, t]) => t).join('\n');
  const pulse = async () => { await app.asksIdle(); app.spine.tick(); await app.asksIdle(); };
  return { app, spy, lines, io, human, answer, react, sentTo, finalsIn, quiet, question, transcriptOf, pulse, advance: (ms) => { clock += ms; } };
}

const WHO = (over = {}) => ({ being: 'egpt', surface: 'whatsapp', slug: 'fam', boxed: false, ...over });
const ask = (t, args, who = WHO()) => t.app.beingLink.ask(who, { ask: 'send', action: 'chat', args, extra: [] }, { send() {}, end() {} });
const levels = (level) => CONFIG({ agents: { ...AGENTS, egpt: { ...AGENTS.egpt, conversation_defaults: { access_level: level } } } });
const SECRET = 'seekrit body';

describe('the send API', () => {
  it('REPRODUCE: no question, the text lands in the target as written, recorded as the being\'s line; one audit line, no text', async () => {
    const t = await bootWith(levels('all'));
    const r = await ask(t, { target: 'Contoso HQ', text: SECRET });
    expect(r).toMatchObject({ ok: true, detail: 'Contoso HQ' });
    expect(t.sentTo(TARGET).map((s) => s.text)).toEqual([SECRET]);
    expect(t.transcriptOf('Contoso HQ')).toContain('E@[Contoso HQ].wa');
    expect(t.transcriptOf('Contoso HQ')).toContain(SECRET);
    expect(t.question()).toBeUndefined();
    const audit = t.lines.filter((l) => /\[send\]/.test(l));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatch(/egpt: .*→ !contoso-hq .*: 12 chars/);
    expect(t.lines.join('\n')).not.toContain(SECRET);
  });
  it('a regular being may too', async () => {
    const t = await bootWith(levels('regular'));
    expect((await ask(t, { target: 'Contoso HQ', text: 'hola' })).ok).toBe(true);
  });
  it('a surface qualifier works (wa:"Contoso HQ"); an unseen telegram id is refused', async () => {
    const t = await bootWith(levels('all'));
    expect((await ask(t, { target: 'wa:Contoso HQ', text: 'hola' })).ok).toBe(true);
    const bad = await ask(t, { target: 'tg:-100123', text: 'hola' });
    expect(bad).toMatchObject({ ok: false, reason: 'refused' });
    expect(bad.detail).toMatch(/telegram has no chat with that id/);
    expect(t.sentTo(TARGET)).toHaveLength(1);
  });
  it('refused for a boxed being, a remote one, and the sandbox / reader levels; nothing is sent', async () => {
    const t = await bootWith(levels('all'));
    expect(await ask(t, { target: 'Contoso HQ', text: 'x' }, WHO({ boxed: true }))).toMatchObject({ ok: false, reason: 'boxed' });
    expect(await ask(t, { target: 'Contoso HQ', text: 'x' }, WHO({ remote: 'ekg' }))).toMatchObject({ ok: false, reason: 'boxed' });
    expect(t.quiet(TARGET)).toBe(0);
    for (const level of ['sandbox', 'reader']) {
      const u = await bootWith(levels(level));
      expect(await ask(u, { target: 'Contoso HQ', text: 'x' }), level).toMatchObject({ ok: false, reason: 'access' });
      expect(u.quiet(TARGET)).toBe(0);
      app.stop();
    }
  });
  it('refused for a chat the being does not answer in, this chat, an unknown one, and msg: false', async () => {
    const t = await bootWith(levels('all'));
    expect((await ask(t, { target: 'Quiet Room', text: 'x' })).detail).toBe('egpt does not answer in Quiet Room');
    expect((await ask(t, { target: 'fam', text: 'x' })).detail).toBe('that is this chat');
    expect((await ask(t, { target: 'Nowhere', text: 'x' })).detail).toMatch(/^no chat matches/);
    expect(t.quiet(QUIET)).toBe(0);
    const off = await bootWith({ ...levels('all'), msg: false });
    expect((await ask(off, { target: 'Contoso HQ', text: 'x' })).detail).toMatch(/off on this node/);
    expect(t.lines.filter((l) => /\[send\].*REFUSED/.test(l)).length).toBeGreaterThanOrEqual(3);
  });
  it('a request with nothing to say is refused', async () => {
    const t = await bootWith(levels('all'));
    expect((await ask(t, { target: 'Contoso HQ' })).reason).toBe('bad-request');
    expect((await ask(t, { text: 'x' })).reason).toBe('bad-request');
  });
  it('--file: a file of the being\'s own folder goes along, confined to it', async () => {
    await fs.mkdir(join(slugDir('whatsapp', 'fam'), 'out'), { recursive: true });
    await fs.writeFile(join(slugDir('whatsapp', 'fam'), 'out', 'a.png'), 'img');
    const t = await bootWith(levels('all'));
    expect((await ask(t, { target: 'Contoso HQ', file: 'out/a.png' })).ok).toBe(true);
    expect(t.spy.media.find((m) => m.chatId === TARGET).path).toBe(join(slugDir('whatsapp', 'fam'), 'out', 'a.png'));
    const bad = await ask(t, { target: 'Contoso HQ', file: '../contoso-hq/x.png' });
    expect(bad.ok).toBe(false);
  });
  it('the client: send <chat> -- <text> becomes one request with the target and the text', async () => {
    const { askSpine } = await import('../src/tools/ask-spine.mjs');
    const r = await askSpine({ argv: ['send', 'tg:"x', '--file', 'a.png', '--', 'hi', 'there'], env: {} });
    expect(r.code).toBe(1);
    expect(r.line).toMatch(/not a boxed session/);          // got as far as dialling: the arguments parsed
    expect((await askSpine({ argv: ['send', 'x'], env: {} })).line).toMatch(/needs a text/);
    expect((await askSpine({ argv: ['send'], env: {} })).line).toMatch(/needs a chat/);
  });
});
