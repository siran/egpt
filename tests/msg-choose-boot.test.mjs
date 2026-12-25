// msg-choose-boot.test.mjs — /msg's and `send`'s target is EXACT (name, slug or id, case- and accent-blind); several exact
// chats, or only similar names, send nothing and ask which by number, in the same store as the yes / no asks. Through a whole
// boot: the operator's typed line, a being's action (the number is the approval), a person where public_commands lists msg,
// and the being-link `send` (refused with the list and each target). Generic fixtures only.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-msg-choose-boot-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripNodeSignature } from '../src/node-signature.mjs';
import { reactionAction } from '../src/dispatch-line.mjs';
import { createSignal } from './event-signal.mjs';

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

function memIo(emit = () => {}) {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    files,
    appendFile: async (path, data) => { files.set(path, `${files.get(path) ?? ''}${data}`); emit(); },
    writeFile: async (path, data) => { files.set(path, String(data)); emit(); },
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); emit(); },
    copyFile: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); emit(); },
  };
}
function fakeTransport(emit = () => {}) {
  const built = [];
  let n = 0;
  const start = async (opts) => {
    const spy = { opts, sent: [], streams: [], media: [], edits: [] };
    built.push(spy);
    return {
      async editMessage(chatId, id, text) { spy.edits.push({ chatId, id, text }); emit(); return true; },
      async send(text, o) { const id = `m${++n}`; spy.sent.push({ text, chatId: o?.chatId, id }); emit(); return { ok: true, confirmedId: id }; },
      async sendMedia(chatId, path, o) { const id = `m${++n}`; spy.media.push({ chatId, path, caption: o?.caption ?? null, id }); emit(); return { ok: true, confirmedId: id }; },
      async sendReaction() { return true; },
      startStreamMessage(init, o) {
        const h = { init, finals: [], chatId: o?.chatId, update() {}, async finish(t) { this.finals.push(t); emit(); } };
        spy.streams.push(h); emit(); return h;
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

const DANI = ['!dani-1', '!dani-2', '!dani-3'];
const TEAM_TG = 'tg:-1000000000501';
const stateWithChats = () => {
  let st = emptyState();
  const rooms = Array.from({ length: 12 }, (_, i) => ['whatsapp', `!room-${i + 1}`, `Room ${String(i + 1).padStart(2, '0')}`, 'egpt']);
  for (const [surface, jid, name, being] of [
    ['whatsapp', ORIGIN, 'fam', 'egpt'], ['whatsapp', TARGET, 'Contoso HQ', 'egpt'], ['whatsapp', QUIET, 'Quiet Room', 'other'],
    ['whatsapp', DANI[0], 'Dani Ruiz', 'egpt'], ['whatsapp', DANI[1], 'Daniel', 'egpt'], ['whatsapp', DANI[2], 'Dani Quiet', 'other'],
    ['whatsapp', '!team-wa', 'Team', 'egpt'], ['telegram', TEAM_TG, 'Team', 'egpt'], ['whatsapp', '!jose', 'José', 'egpt'], ...rooms,
  ]) {
    st = ensureContact(st, surface, jid, { pushedName: name, slugHint: name.toLowerCase().replace(/\W+/g, '-') }).state;
    st.contacts[surface][jid].agents = { [being]: { mode: 'on' } };
  }
  return st;
};

// `reply`: what the being answers with, whatever it is asked.
// `bareFork`: every read of the state shows the fork's entry without a slug, as a live node's topic entries are (arrival would otherwise heal one in).
async function bootWith(config, { reply = '', bareFork = false } = {}) {
  const { emit, until } = createSignal();
  const io = memIo(emit);
  const beeper = fakeTransport(emit);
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
    now: () => clock, log: { line: (s) => { lines.push(s); emit(); } },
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
  return { app, spy, lines, io, until, human, answer, react, sentTo, finalsIn, quiet, question, transcriptOf, pulse, advance: (ms) => { clock += ms; } };
}

const MEMBER = { userId: 'pepe', senderName: 'Pepe', isSender: false, authorized: false };
const lastQuestion = (t) => t.sentTo(ORIGIN).filter((s) => s.text.startsWith('✋')).at(-1);
const waitQuestion = async (t) => { await t.until(() => expect(lastQuestion(t)).toBeTruthy()); return lastQuestion(t); };
const WHICH = '¿which chat? reply with the number, or no';
const WHO = (over = {}) => ({ being: 'egpt', surface: 'whatsapp', slug: 'fam', boxed: false, ...over });
const sendApi = (t, args, who = WHO()) => t.app.beingLink.ask(who, { ask: 'send', action: 'chat', args, extra: [] }, { send() {}, end() {} });

describe("the operator's typed /msg", () => {
  it('an exact name (case, accents ignored), a slug and an id send at once; nothing is asked', async () => {
    const t = await bootWith(CONFIG());
    await t.human('/e msg "dani ruiz" uno');
    await t.human('/e msg jose dos');
    await t.human(`/e msg ${DANI[1]} tres`);
    await t.until(() => expect(t.quiet(DANI[0]) + t.quiet('!jose') + t.quiet(DANI[1])).toBe(3));
    expect(t.sentTo('!jose')[0].text).toBe('dos');
    expect(lastQuestion(t)).toBeUndefined();
  });

  it('a partial name sends nothing and asks which: the list (name, slug when it differs, surface), no text; the number sends it', async () => {
    const t = await bootWith(CONFIG());
    await t.human('/e msg dani hola\nsegunda');
    const q = await waitQuestion(t);
    expect(q.text).toBe(`✋ E → "dani":\n${WHICH}\n1. Dani Ruiz (whatsapp)\n2. Daniel (whatsapp)\n3. Dani Quiet (whatsapp) · ⏳ 10 min`);
    expect(DANI.map((c) => t.quiet(c))).toEqual([0, 0, 0]);
    await t.answer(q.id, '2');
    await t.until(() => expect(t.sentTo(DANI[1])).toHaveLength(1));
    expect(t.sentTo(DANI[1])[0].text).toBe('hola\nsegunda');   // the operator's text, as written
    expect(t.quiet(DANI[0]) + t.quiet(DANI[2])).toBe(0);
    await t.until(() => expect(t.sentTo(ORIGIN).map((s) => s.text)).toContain('✅ sent to Daniel'));
    await t.answer(q.id, '1');   // answered once
    expect(t.quiet(DANI[0])).toBe(0);
  });

  it('a reaction 2️⃣ on the question picks too; "no" drops; yes, an out-of-range number and a non-owner pick nothing', async () => {
    const a = await bootWith(CONFIG());
    await a.human('/e msg dani x'); const qa = await waitQuestion(a);
    await a.answer(qa.id, 'yes'); await a.answer(qa.id, '7'); await a.answer(qa.id, '1', { owner: false }); await a.react(qa.id, '1️⃣', { owner: false });
    expect(DANI.map((c) => a.quiet(c))).toEqual([0, 0, 0]);
    await a.react(qa.id, '2️⃣');
    await a.until(() => expect(a.sentTo(DANI[1])).toHaveLength(1));
    a.app.stop();
    const b = await bootWith(CONFIG());
    await b.human('/e msg dani x'); const qb = await waitQuestion(b);
    await b.answer(qb.id, 'no');
    await b.until(() => expect(b.sentTo(ORIGIN).map((s) => s.text)).toContain('🚫 dropped'));
    await b.answer(qb.id, '1');
    expect(DANI.map((c) => b.quiet(c))).toEqual([0, 0, 0]);
  });

  it('unanswered it expires: the post says so and nothing is sent', async () => {
    const t = await bootWith(CONFIG());
    await t.human('/e msg dani x'); const q = await waitQuestion(t);
    t.advance(10 * MIN); await t.pulse();
    expect(t.spy.edits.map((e) => stripNodeSignature(e.text)).at(-1)).toBe('⌛ E → "dani":\nexpired, not sent');
    await t.answer(q.id, '1');
    expect(DANI.map((c) => t.quiet(c))).toEqual([0, 0, 0]);
  });

  it('the same name on two surfaces is several exact chats: asked, each with its surface; a qualifier sends', async () => {
    const t = await bootWith(CONFIG());
    await t.human('/e msg team hola');
    const q = await waitQuestion(t);
    expect(q.text).toContain('1. Team (whatsapp)\n2. Team (telegram)');
    await t.human('/e msg wa:team directo');
    await t.until(() => expect(t.sentTo('!team-wa').map((s) => s.text)).toEqual(['directo']));
  });

  it('at most 9 are listed, the rest counted; no match at all is "no chat matches"', async () => {
    const t = await bootWith(CONFIG());
    await t.human('/e msg room x'); const q = await waitQuestion(t);
    expect(q.text.split('\n').filter((l) => /^\d\. /.test(l))).toHaveLength(9);
    expect(q.text).toContain('…and 4 more: name the chat exactly');
    await t.human('/e msg nowhere x');
    await t.until(() => expect(t.sentTo(ORIGIN).some((s) => /\/msg`?: no chat matches "nowhere"/.test(s.text))).toBe(true));
  });
});

describe("a being's /msg action: the number is the approval", () => {
  it('the question shows the whole text and only the chats the being answers in; the number sends it', async () => {
    const t = await bootWith(CONFIG(), { reply: 'ok\n/e msg dani hola\nsegunda' });
    await t.human('hello');
    const q = await waitQuestion(t);
    expect(q.text).toBe(`✋ E → "dani":\nhola\nsegunda\n\n${WHICH}\n1. Dani Ruiz (whatsapp)\n2. Daniel (whatsapp) · ⏳ 10 min`);
    expect(q.text).not.toContain('Dani Quiet');
    await t.answer(q.id, '1');
    await t.until(() => expect(t.sentTo(DANI[0]).map((s) => s.text)).toEqual(['hola\nsegunda']));
    expect(t.transcriptOf('Dani Ruiz')).toContain('E@[Dani Ruiz].wa');
  });
  it('"no" drops it; it expires; a text too long to show is refused, never cut', async () => {
    const a = await bootWith(CONFIG(), { reply: 'ok\n/e msg dani hola' });
    await a.human('hello'); const qa = await waitQuestion(a);
    await a.answer(qa.id, 'no');
    await a.until(() => expect(a.sentTo(ORIGIN).map((s) => s.text)).toContain('🚫 dropped'));
    a.app.stop();
    const b = await bootWith(CONFIG(), { reply: 'ok\n/e msg dani hola' });
    await b.human('hello'); await waitQuestion(b);
    b.advance(10 * MIN); await b.pulse();
    expect(b.spy.edits.map((e) => stripNodeSignature(e.text)).at(-1)).toBe('⌛ E → "dani":\nhola\n\nexpired, not sent');
    b.app.stop();
    const c = await bootWith(CONFIG(), { reply: `ok\n/e msg dani ${'palabra '.repeat(200).trim()}` });
    await c.human('hello');
    await c.until(() => expect(c.sentTo(ORIGIN).some((s) => /\/msg`?: too long to ask approval for/.test(s.text))).toBe(true));
    expect(lastQuestion(c)).toBeUndefined();
  });
  it('a name only unreachable chats fit is "no chat matches" (the chat is not named), not a list', async () => {
    const t = await bootWith(CONFIG(), { reply: 'ok\n/e msg quiet hola' });
    await t.human('hello');
    await t.until(() => expect(t.sentTo(ORIGIN).some((s) => /\/msg`?: no chat matches "quiet"/.test(s.text))).toBe(true));
    expect(lastQuestion(t)).toBeUndefined();
  });
});

describe('a person who is not the operator', () => {
  const listed = () => CONFIG({ public_commands: ['msg'] });
  it('is no command unless msg is listed; listed, an exact reachable name sends, a partial one asks, and only reachable chats are named', async () => {
    const off = await bootWith(CONFIG({ public_commands: ['split'] }));
    await off.human('/e msg "contoso hq" hola', MEMBER);
    await new Promise((r) => setTimeout(r, 100));
    expect(off.quiet(TARGET)).toBe(0);
    expect(off.sentTo(ORIGIN).some((s) => /\/msg/.test(s.text))).toBe(false);
    off.app.stop();

    const t = await bootWith(listed());
    await t.human('/e msg "contoso hq" hola', MEMBER);
    await t.until(() => expect(t.sentTo(TARGET).map((s) => s.text)).toEqual(['hola']));
    await t.human('/e msg dani hola', MEMBER);
    const q = await waitQuestion(t);
    expect(q.text).not.toContain('Dani Quiet');
    expect(q.text).toContain('hola');
    await t.answer(q.id, '1', { owner: false });   // the person cannot pick: an owner does
    expect(t.quiet(DANI[0])).toBe(0);
    await t.answer(q.id, '1');
    await t.until(() => expect(t.sentTo(DANI[0]).map((s) => s.text)).toEqual(['hola']));
    await t.human('/e msg "quiet room" x', MEMBER);
    await t.until(() => expect(t.sentTo(ORIGIN).some((s) => /does not answer in Quiet Room/.test(s.text))).toBe(true));
    await t.human('/e msg quiet x', MEMBER);
    await t.until(() => expect(t.sentTo(ORIGIN).some((s) => /\/msg`?: no chat matches "quiet"/.test(s.text))).toBe(true));
  });
});

const REGULAR = () => CONFIG({ agents: { ...AGENTS, egpt: { ...AGENTS.egpt, conversation_defaults: { access_level: 'regular' } } } });
describe('send: refused with the list, each with its target', () => {
  it('a partial name: nothing sent; the detail lists the reachable chats with a target to paste, which then sends', async () => {
    const t = await bootWith(REGULAR());
    const r = await sendApi(t, { target: 'dani', text: 'hola' });
    expect(r.ok).toBe(false);
    expect(r.detail).toBe('¿which chat? "dani" names no single chat. Ask the operator which, then repeat with one of these targets:\n1. Dani Ruiz (whatsapp) → whatsapp:"Dani Ruiz"\n2. Daniel (whatsapp) → whatsapp:Daniel');
    expect(DANI.map((c) => t.quiet(c))).toEqual([0, 0, 0]);
    expect((await sendApi(t, { target: 'whatsapp:Daniel', text: 'hola' })).ok).toBe(true);
    expect(t.sentTo(DANI[1]).map((s) => s.text)).toEqual(['hola']);
    expect((await sendApi(t, { target: DANI[0], text: 'otra' })).ok).toBe(true);
  });
  it('the same name on two surfaces, and no match', async () => {
    const t = await bootWith(REGULAR());
    const r = await sendApi(t, { target: 'Team', text: 'x' });
    expect(r.detail).toContain('1. Team (whatsapp) → whatsapp:Team\n2. Team (telegram) → telegram:Team');
    expect((await sendApi(t, { target: 'Nowhere', text: 'x' })).detail).toMatch(/^no chat matches "Nowhere"/);
  });
});
