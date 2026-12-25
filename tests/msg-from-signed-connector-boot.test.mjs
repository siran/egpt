// msg-from-signed-connector-boot.test.mjs — a being's `send` and /msg action from a SIGNED-IN mcp connector's conversation (the operator's
// own voice) reach any chat of the node, answered in or not, recorded as the being's line, with no entry made for it there. From an ordinary
// chat the "answers in" rule stands; from an open connector's conversation nothing is sent, by either way; boxed beings stay refused.
// Boot seam like send-api-boot.test.mjs. Generic fixtures only.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-msg-signed-connector-boot-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripNodeSignature } from '../src/node-signature.mjs';
import { authMac } from '../src/shell/auth.mjs';
import { createSignal } from './event-signal.mjs';

let boot, emptyState, ensureContact, resolveTarget;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, ensureContact, resolveTarget } = await import('../src/conversations-state.mjs'));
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

const SIGNED = 'mcp:claude';            // meca's signed-in connector
const OPEN = 'mcp:public';              // mimi's open connector
const GROUP = '!fam:beeper.com';        // an ordinary group where meca answers by mention
const MIMIROOM = '!mimi-room';          // a chat where mimi answers
const TARGET = '!admin-room';           // a chat with NO agents entry at all
// Both beings are pinned to one instance each (scope: agent/<name>), unboxed, access all: their link is minted for agent/<name>, never for the chat asking.
const AGENT = (name, extra = {}) => ({ configuration: 'egpt', handles: [name], name, scope: `agent/${name}`, conversation_defaults: { access_level: 'all', sandboxed: false, allow_new_input: 'any' }, ...extra });
const CONFIG = (extra = {}) => ({
  node_name: 'nu', user_name: 'An',
  limbs: { beeper: { main: { account: 'you@example.com', token: 'TOK-b' } }, mcp: { claude: { being: 'meca' }, public: { being: 'mimi', open: true, group: 'tg:-5000000009' } } },
  agents: { meca: AGENT('meca'), mimi: AGENT('mimi') }, ...extra,
});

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
    const spy = { opts, sent: [], streams: [], media: [] };
    built.push(spy);
    return {
      async editMessage() { return true; },
      async send(text, o) { const id = `m${++n}`; spy.sent.push({ text, chatId: o?.chatId, id }); emit(); return { ok: true, confirmedId: id }; },
      async sendMedia(chatId, path, o) { const id = `m${++n}`; spy.media.push({ chatId, path, id }); emit(); return { ok: true, confirmedId: id }; },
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

let app = null;
afterEach(() => { try { app?.stop(); } catch {} app = null; });

const stateWithChats = () => {
  let st = emptyState();
  for (const [surface, jid, name, agents] of [
    ['mcp', SIGNED, 'claude', { meca: { mode: 'on' } }], ['mcp', OPEN, 'public', { mimi: { mode: 'on' } }],
    ['whatsapp', GROUP, 'fam', { meca: { mode: 'on' } }], ['whatsapp', MIMIROOM, 'Mimi Room', { mimi: { mode: 'on' } }], ['whatsapp', TARGET, 'Admin Room', {}], ['whatsapp', '!admin-annex', 'Admin Annex', {}],
  ]) {
    st = ensureContact(st, surface, jid, { pushedName: name, slugHint: name.toLowerCase().replace(/\W+/g, '-') }).state;
    st.contacts[surface][jid].agents = agents;
  }
  return st;
};

// The brain is a fake session, but every call to the spine goes through the real being link: the credential the pool minted for the
// session (opts.beingLink.mint), identified by its MAC, then `ask` — what the being's `$EGPT_ASK_SPINE send` ends in.
// `act`: what the session does during its turn, given `link.send(args)`; `sessions` counts the sessions opened (a warm one is shared).
async function bootWith(config) {
  const { emit, until } = createSignal();
  const io = memIo(emit);
  const beeper = fakeTransport(emit);
  const lines = [];
  const rec = { sessions: 0, act: async () => {}, whos: [], gate: null };
  let convState = stateWithChats();
  app = await boot({
    readConfig: () => config,
    startBridge: beeper.start,
    makeSession: (opts) => {
      rec.sessions++;
      const cred = opts.beingLink.mint();
      return {
        sessionId: opts.sessionId ?? 'sess-1', background: 0,
        inject: () => ({ ack: Promise.resolve({ ok: true }) }),
        async turn() {
          const who = app.beingLink.identify(authMac(cred.secret, 'n1'), 'n1');
          rec.whos.push(who);
          const link = { send: (args) => app.beingLink.ask(who, { ask: 'send', action: 'chat', args, extra: [] }, { send() {}, end() {} }) };
          await rec.act(link, who);
          return { text: rec.actionReply ?? '', sessionId: 'sess-1' };
        },
        close() { cred.revoke(); },
      };
    },
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState,
    writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0, exit: () => {},
    now: () => Date.UTC(2026, 11, 19, 14, 5), log: { line: (s) => { lines.push(s); emit(); } },
  });
  const spy = beeper.built[0];
  let seq = 0;
  const from = (chatId, network, over = {}) => ({ chatId, chatName: chatId.replace(/^mcp:/, ''), chatType: 'private', network, userId: 'an', senderName: 'An', isSender: false, authorized: true, atEStart: true, atEAnywhere: true, msgKey: `in${++seq}`, msgTs: 1, ...over });
  // A line in `chatId`; the turn it starts runs `fn(link)`, and the result is what `fn` returned.
  const turn = async (chatId, network, fn, body = 'hola') => {
    let out; let done = false;
    rec.act = async (link, who) => { out = await fn(link, who); done = true; };
    await app.spine.handleInbound({ body, from: from(chatId, network) });
    await until(() => expect(done).toBe(true));
    return out;
  };
  const type = (body, chatId, network) => spy.opts.onIncoming(body, from(chatId, network, { isSender: true }));
  const say = (body, chatId, network, over) => app.spine.handleInbound({ body, from: from(chatId, network, over) });
  const sentTo = (room) => spy.sent.filter((s) => s.chatId === room).map((s) => ({ ...s, text: stripNodeSignature(s.text) }));
  const transcriptOf = (needle) => [...io.files].filter(([p]) => /transcript/.test(p) && p.includes(needle)).map(([, t]) => t).join('\n');
  const entryOf = (surface, jid) => convState.contacts[surface][jid];
  return { rec, type, say, turn, until, lines, sentTo, transcriptOf, entryOf };
}

const GO = (target = 'Admin Room', text = 'hola') => (link) => link.send({ target, text });

describe('send, as a scoped being: the chat the running turn answers decides', () => {
  it('a turn from the signed-in connector reaches a chat the being has no entry in; recorded as the being\'s line; the audit names its own conversation; no entry is made', async () => {
    const t = await bootWith(CONFIG());
    const r = await t.turn(SIGNED, 'mcp', async (link, who) => ({ ...(await link.send({ target: 'Admin Room', text: 'hola' })), boxed: who.boxed, surface: who.surface }));
    expect(r).toMatchObject({ ok: true, detail: 'Admin Room (whatsapp)', boxed: false, surface: 'agent' });   // the link is the being's own agent conversation, not the chat
    expect(t.sentTo(TARGET).map((s) => s.text)).toEqual(['hola']);
    await t.until(() => expect(t.transcriptOf('Admin Room')).toContain('meca@[Admin Room]'));
    expect(t.entryOf('whatsapp', TARGET).agents).toEqual({});
    const audit = t.lines.filter((l) => /\[send\]/.test(l));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatch(/^\[send\] meca: [^ ]+ → !admin-room \(Admin Room \(whatsapp\)\): 4 chars/);
    expect(audit[0]).not.toContain(SIGNED);
  });
  it('the same warm session, the next turn from the group: refused; the turn after from the connector again: delivered', async () => {
    const t = await bootWith(CONFIG());
    expect((await t.turn(SIGNED, 'mcp', GO())).ok).toBe(true);
    const fromGroup = await t.turn(GROUP, 'whatsapp', GO('Admin Room', 'otra'));
    expect(fromGroup).toMatchObject({ ok: false, reason: 'refused', detail: 'meca does not answer in Admin Room' });
    expect((await t.turn(SIGNED, 'mcp', GO('Admin Room', 'tercera'))).ok).toBe(true);
    expect(t.rec.sessions).toBe(1);   // one warm session served both chats
    expect(t.sentTo(TARGET).map((s) => s.text)).toEqual(['hola', 'tercera']);
  });
  it('a turn from the group where it answers, to a chat where it answers too, is unchanged; no turn known (a background task) is answersIn as ever', async () => {
    const t = await bootWith(CONFIG());
    t.entryOf('whatsapp', TARGET).agents = { meca: { mode: 'on' } };
    expect((await t.turn(GROUP, 'whatsapp', GO())).ok).toBe(true);
    await t.turn(SIGNED, 'mcp', async () => null);
    await app.spine.idle();
    t.entryOf('whatsapp', TARGET).agents = {};
    const idle = await app.beingLink.ask(t.rec.whos.at(-1), { ask: 'send', action: 'chat', args: { target: 'Admin Room', text: 'x' }, extra: [] }, { send() {}, end() {} });   // the connector's turn is over
    expect(idle).toMatchObject({ ok: false, detail: 'meca does not answer in Admin Room' });
  });
  it('an open connector\'s turn sends nothing, for a scoped unboxed being at access all that answers in the target', async () => {
    const t = await bootWith(CONFIG());
    const r = await t.turn(OPEN, 'mcp', GO('Mimi Room', 'hola'));
    expect(r).toMatchObject({ ok: false, reason: 'refused', detail: '/msg is not available in a public conversation' });
    expect(t.sentTo(MIMIROOM)).toEqual([]);
  });
  it('a group line arriving during a connector turn is not steered into it (another chat never is): that turn stays the connector\'s, the group\'s own turn after it is closed', async () => {
    const t = await bootWith(CONFIG());
    const out = [];
    let calls = 0;
    t.rec.act = async (link) => {
      if (++calls === 1) {
        t.say('wait, also this', GROUP, 'whatsapp');
        await new Promise((r) => setTimeout(r, 400));
      }
      out.push(await link.send({ target: 'Admin Room', text: `n${calls}` }));
    };
    await t.say('hola', SIGNED, 'mcp');
    await t.until(() => expect(out).toHaveLength(2));
    expect(out[0].ok).toBe(true);
    expect(out[1]).toMatchObject({ ok: false, detail: 'meca does not answer in Admin Room' });
    expect(t.lines.some((l) => /handed to the live turn/.test(l))).toBe(false);
    expect(t.sentTo(TARGET).map((s) => s.text)).toEqual(['n1']);
  });
  it('boxed and msg: false stay refused from the connector', async () => {
    const t = await bootWith(CONFIG());
    expect((await t.turn(SIGNED, 'mcp', (link, who) => app.beingLink.ask({ ...who, boxed: true }, { ask: 'send', action: 'chat', args: { target: 'Admin Room', text: 'x' }, extra: [] }, { send() {}, end() {} }))).reason).toBe('boxed');
    const off = await bootWith(CONFIG({ msg: false }));
    expect((await off.turn(SIGNED, 'mcp', GO())).detail).toMatch(/off on this node/);
    expect(off.sentTo(TARGET)).toEqual([]);
  });
});

describe('a being\'s /msg action', () => {
  const ACTION = '/meca msg "Admin Room" hola';
  it('from the signed-in connector\'s conversation (a scoped being): sends at once, recorded, no entry made', async () => {
    const t = await bootWith(CONFIG());
    t.rec.actionReply = ACTION;
    await t.say('dile hola', SIGNED, 'mcp');
    await t.until(() => expect(t.sentTo(TARGET).map((s) => s.text)).toEqual(['hola']));
    await t.until(() => expect(t.transcriptOf('Admin Room')).toContain('meca@[Admin Room]'));
    expect(t.entryOf('whatsapp', TARGET).agents).toEqual({});
  });
  it('from the group where it does not answer at the target: refused, nothing sent', async () => {
    const t = await bootWith(CONFIG());
    t.rec.actionReply = ACTION;
    await t.say('meca hola', GROUP, 'whatsapp');
    await t.until(() => expect(t.sentTo(GROUP).some((s) => /^\/msg: meca does not answer in Admin Room/.test(s.text))).toBe(true));
    expect(t.sentTo(TARGET)).toEqual([]);
  });
  it('from the open connector\'s conversation: refused, nothing sent', async () => {
    const t = await bootWith(CONFIG());
    t.rec.actionReply = '/mimi msg "Mimi Room" hola';
    await t.say('mimi hola', OPEN, 'mcp');
    await t.until(() => expect(t.lines.some((l) => /\[msg\] mimi → Mimi Room: refused — \/msg is not available in a public conversation/.test(l))).toBe(true));
    expect(t.sentTo(MIMIROOM).map((s) => s.text)).not.toContain('hola');
  });
});

describe('a name that fits several chats, from the signed-in connector (nobody can tap an answer)', () => {
  const LIST = '1. Admin Room (whatsapp) → whatsapp:"Admin Room"\n2. Admin Annex (whatsapp) → whatsapp:"Admin Annex"';
  it('send is refused with the numbered list, each with the target to paste; the pasted target sends', async () => {
    const t = await bootWith(CONFIG());
    const r = await t.turn(SIGNED, 'mcp', (link) => link.send({ target: 'Admin', text: 'hola' }));
    expect(r).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.detail).toContain(LIST);
    expect(t.sentTo(TARGET)).toEqual([]);
    expect((await t.turn(SIGNED, 'mcp', (link) => link.send({ target: 'whatsapp:"Admin Annex"', text: 'hola' }))).ok).toBe(true);
    expect(t.sentTo('!admin-annex').map((s) => s.text)).toEqual(['hola']);
  });
  it('a /msg action is refused the same way, in the connector\'s conversation: no question, nothing sent', async () => {
    const t = await bootWith(CONFIG());
    t.rec.actionReply = '/meca msg Admin hola';
    await t.say('dile hola', SIGNED, 'mcp');
    await t.until(() => expect(t.lines.some((l) => /\[msg\] meca → Admin: refused — ¿which chat\?/.test(l))).toBe(true));
    expect(t.sentTo(SIGNED).some((s) => s.text.startsWith('✋'))).toBe(false);
    expect(t.sentTo(TARGET)).toEqual([]);
    expect(t.sentTo('!admin-annex')).toEqual([]);
  });
});

describe('the operator\'s typed /msg', () => {
  it('goes from a signed-in connector\'s conversation as from any chat of his; from an open one it is no command and sends nothing', async () => {
    const t = await bootWith(CONFIG());
    await t.type('/meca msg "Admin Room" hola', SIGNED, 'mcp');
    await t.until(() => expect(t.sentTo(TARGET).map((s) => s.text)).toEqual(['hola']));
    await t.type('/mimi msg "Admin Room" adios', OPEN, 'mcp');
    await new Promise((r) => setTimeout(r, 300));
    expect(t.sentTo(TARGET)).toHaveLength(1);
    expect(t.sentTo(GROUP).map((s) => s.text)).not.toContain('adios');
  });
});

describe('the ambiguity answer', () => {
  it('lists a same-named chat with its folder slug, so the next try can name it', () => {
    let st = emptyState();
    for (const [jid, slug] of [['tg:-5000000001', 'Ops'], ['tg:-5000000002', 'Ops-000002']]) {
      st = ensureContact(st, 'telegram', jid, { pushedName: 'Ops', slugHint: slug }).state;
      st.contacts.telegram[jid].slug = slug;
    }
    const r = resolveTarget(st, 'Ops', 'mcp', { skip: ['mcp'] });
    expect(r.error).toContain('Ops (telegram), Ops [Ops-000002] (telegram)');
    expect(resolveTarget(st, 'tg:Ops-000002', 'mcp', { skip: ['mcp'] })).toMatchObject({ jid: 'tg:-5000000002' });
  });
});
