// admin-channel-notice.test.mjs — the compaction notice is said in config.yaml's admin_channel.
//
// Operator, 2026-09-24: "make it's posted on admin channel, eGPT Admin. BTW the 'admin channel'
// must be defined in config.yaml." boot's noticeToAdmin reads `admin_channel` exactly as the advice
// channel is read (trimmed, empty => unset), turns a NAME into its room with the bridge's own
// resolveChatId, and says the line through sayOnce. Unset, or a name that names no chat: nothing is
// posted and the log says why. One Beeper connection here, so there is no mouth to route through
// and the assertion is simply which room the line was sent to.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
// A PRIVATE profile - egpt-home.mjs freezes EGPT_HOME at module load, so it is set before the
// imports below (the same reason tests/advice-and-peer-mouth-follow-the-chat.test.mjs gives).
const _PRIVATE_HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-admin-channel-notice-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
let boot, emptyState;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState } = await import('../src/conversations-state.mjs'));
});
afterAll(async () => {
  delete process.env.EGPT_HOME;
  try { await fs.rm(_PRIVATE_HOME, { recursive: true, force: true }); } catch {}
});

const TOKEN = 'TOK-primary';
const SELF_DM = '!self-dm';
const ADMIN_ROOM = '!egpt-admin-room';
const LOGS_ROOM = '!egpt-logs-room';
const GROUP_ROOM = '!some-group-room';
const BROKEN_ROOM = '!broken-room';
const CHATS_BY_NAME = { 'eGPT Admin': ADMIN_ROOM, 'eGPT Logs': LOGS_ROOM };
const NOTICE = '🗜️ kg · E in Fiona Ejemplar compacted its context (was 480k tokens). The full history stays in its transcript.md.';

function fakeTransport() {
  const built = [];
  const start = async (opts) => {
    const spy = { token: opts.beeperToken, sent: [], resolved: [] };
    built.push(spy);
    return {
      async send(text, o) { if (o?.chatId === BROKEN_ROOM) throw new Error('cannot post here'); spy.sent.push({ text, chatId: o?.chatId, opts: o }); return { ok: true }; },
      async sendAndGetId(text, o) { spy.sent.push({ text, chatId: o?.chatId }); return 'status-1'; },
      startStreamMessage(init, o) { return { delivered: true, chatId: o?.chatId, update() {}, async finish() {} }; },
      // The bridge's own resolver, as src/bridges/beeper.mjs exports it: a room id is itself, a
      // name is looked up among the account's chats, and no match is null.
      async resolveChatId(nameOrId) {
        spy.resolved.push(nameOrId);
        const s = String(nameOrId);
        return s.startsWith('!') ? s : (CHATS_BY_NAME[s] ?? null);
      },
      async chatHasParticipant() { return null; },
      async chatRaw() { return null; },
      async listChatsRaw() { return []; },
      isAlive: () => true, stop() {},
    };
  };
  return { start, built };
}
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
const QUIET_SESSION = (opts) => ({
  sessionId: opts.sessionId ?? 'sess-1',
  async turn(m) { return { text: `↩ ${m}`, sessionId: 'sess-1' }; },
  close() {},
});
const config = (extra = {}) => ({
  node_name: 'kg',
  user_name: 'An',
  networks: { whatsapp: { chat_ids: [SELF_DM], allowed_users: ['+15550100001'] } },
  beeper: { primary: { account: 'anaprueba42@example.com', token: TOKEN } },
  agents: { egpt: { configuration: 'egpt', default: true, handles: ['e'], name: 'E' } },
  ...extra,
});

let app = null;
afterEach(() => { try { app?.stop(); } catch {} app = null; });

async function bootWith(cfg) {
  const { start, built } = fakeTransport();
  const lines = [];
  let convState = emptyState();
  app = await boot({
    readConfig: () => cfg,
    startBridge: start,
    makeSession: QUIET_SESSION,
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState,
    writeState: async (s) => { convState = s; },
    io: memIo(), ingest: false, tickMs: 0,
    spawn: () => ({ on(ev, cb) { if (ev === 'exit') cb(0); return this; } }),
    reapPort: () => 0,
    now: () => Date.UTC(2026, 8, 24, 16, 0),
    log: { line: (s) => lines.push(s) },
  });
  const sentTo = (room) => built.flatMap((b) => b.sent).filter((s) => s.chatId === room);
  return { app, built, lines, sentTo };
}

describe('the compaction notice goes to config.yaml\'s admin_channel', () => {
  it('REPRODUCE: a NAME is resolved to its room and the line is said there', async () => {
    const t = await bootWith(config({ admin_channel: 'eGPT Admin' }));
    expect(typeof t.app.noticeToAdmin).toBe('function');
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    const hits = t.sentTo(ADMIN_ROOM);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toContain(NOTICE);
    expect(t.built.flatMap((b) => b.resolved)).toContain('eGPT Admin');
  });

  it('a raw room id works as it is, like advice_channel', async () => {
    const t = await bootWith(config({ admin_channel: ADMIN_ROOM }));
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    expect(t.sentTo(ADMIN_ROOM)).toHaveLength(1);
  });

  it('unset: nothing is posted anywhere, and the log says the notice stays there', async () => {
    const t = await bootWith(config());
    const before = t.built.flatMap((b) => b.sent).length;
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    expect(t.built.flatMap((b) => b.sent).length).toBe(before);
    expect(t.lines.join('\n')).toContain(NOTICE);
    expect(t.lines.join('\n')).toMatch(/admin_channel is not set in config\.yaml/);
  });

  it('blank is unset, read the same way as advice_channel', async () => {
    const t = await bootWith(config({ admin_channel: '   ' }));
    const before = t.built.flatMap((b) => b.sent).length;
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    expect(t.built.flatMap((b) => b.sent).length).toBe(before);
    expect(t.lines.join('\n')).toMatch(/admin_channel is not set/);
  });

  it('a name that names no chat on this node: nothing is posted, and the log names it', async () => {
    const t = await bootWith(config({ admin_channel: 'No Such Group' }));
    const before = t.built.flatMap((b) => b.sent).length;
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    expect(t.built.flatMap((b) => b.sent).length).toBe(before);
    expect(t.lines.join('\n')).toMatch(/admin_channel "No Such Group" names no chat on this node - notice not sent/);
  });
});

// The per-command audit sink is the SAME resolver + poster as the compaction notice, bound to a
// DIFFERENT config key (log_to_group) — the generalization the operator asked for (2026-10-08:
// "reconfigure, don't add a second subsystem"). boot exposes it as app.logToGroup, so the resolve +
// fail-closed behavior for the new key is assertable without running the whole command dispatch.
describe('the per-command audit goes to config.yaml\'s log_to_group (generalized from admin_channel)', () => {
  const AUDIT = '/end in Fiona Ejemplar by An → no-op — not a /join or /split side channel';

  it('a NAME is resolved to its room (the SAME resolveChatId admin_channel uses) and the audit line is said there', async () => {
    const t = await bootWith(config({ log_to_group: 'eGPT Admin' }));
    expect(typeof t.app.logToGroup).toBe('function');
    await t.app.logToGroup(AUDIT);
    const hits = t.sentTo(ADMIN_ROOM);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toContain(AUDIT);
    expect(t.built.flatMap((b) => b.resolved)).toContain('eGPT Admin');
  });

  it('a raw room id works as it is — and log_to_group is INDEPENDENT of admin_channel', async () => {
    // admin_channel unset, log_to_group set: the audit still lands (the two keys are not coupled).
    const t = await bootWith(config({ log_to_group: ADMIN_ROOM }));
    await t.app.logToGroup(AUDIT);
    expect(t.sentTo(ADMIN_ROOM)).toHaveLength(1);
  });

  it('unset (or blank): auditing is OFF, silently — nothing is posted and nothing is even logged', async () => {
    for (const cfg of [config(), config({ log_to_group: '   ' })]) {
      const t = await bootWith(cfg);
      const before = t.built.flatMap((b) => b.sent).length;
      const result = await t.app.logToGroup(AUDIT);
      expect(result).toBe(false);
      expect(t.built.flatMap((b) => b.sent).length).toBe(before);   // nothing posted
      expect(t.lines.join('\n')).not.toContain(AUDIT);               // OFF silently — no log spam either
    }
  });

  it('a name that names no chat: fail-closed through the SAME machinery — nothing posted, the log names log_to_group', async () => {
    const t = await bootWith(config({ log_to_group: 'No Such Group' }));
    const before = t.built.flatMap((b) => b.sent).length;
    await t.app.logToGroup(AUDIT);
    expect(t.built.flatMap((b) => b.sent).length).toBe(before);
    expect(t.lines.join('\n')).toMatch(/log_to_group "No Such Group" names no chat on this node - notice not sent/);
  });
});

// The compaction notice is a LOG-type notice. Operator An, 2026-11-20: "please put eGPT Logs in its
// channel, so eGPT Admin stays clean" ... "configure log_channel it's in config.yaml" (the key is
// log_to_group; there is no log_channel). boot's logChannelKey picks log_to_group when it is set, else
// admin_channel, and noticeToAdmin (compaction's pre-warning AND its "compacted" line ride it) passes
// that key to the SAME noticeToChannel. The browser link, the captcha notice and a `silent:` beat stay
// on admin_channel; the last is locked here with both keys set.
describe('the compaction notice goes to log_to_group, and to admin_channel only when that is unset', () => {
  it('REPRODUCE: both set: the notice lands in eGPT Logs and NOTHING in eGPT Admin', async () => {
    const t = await bootWith(config({ admin_channel: 'eGPT Admin', log_to_group: 'eGPT Logs' }));
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    const hits = t.sentTo(LOGS_ROOM);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toContain(NOTICE);
    expect(t.sentTo(ADMIN_ROOM)).toHaveLength(0);
  });

  it('only admin_channel set (or log_to_group blank): it lands in admin_channel, as before', async () => {
    for (const cfg of [config({ admin_channel: 'eGPT Admin' }), config({ admin_channel: 'eGPT Admin', log_to_group: '   ' })]) {
      const t = await bootWith(cfg);
      await t.app.noticeToAdmin(NOTICE, 'egpt');
      expect(t.sentTo(ADMIN_ROOM)).toHaveLength(1);
      expect(t.sentTo(LOGS_ROOM)).toHaveLength(0);
    }
  });

  it('only log_to_group set: it lands there', async () => {
    const t = await bootWith(config({ log_to_group: 'eGPT Logs' }));
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    expect(t.sentTo(LOGS_ROOM)).toHaveLength(1);
    expect(t.sentTo(ADMIN_ROOM)).toHaveLength(0);
  });

  it('log_to_group set but naming no chat: fail-closed on log_to_group, never diverted to admin_channel', async () => {
    const t = await bootWith(config({ admin_channel: 'eGPT Admin', log_to_group: 'No Such Group' }));
    const before = t.built.flatMap((b) => b.sent).length;
    await t.app.noticeToAdmin(NOTICE, 'egpt');
    expect(t.built.flatMap((b) => b.sent).length).toBe(before);
    expect(t.lines.join('\n')).toMatch(/log_to_group "No Such Group" names no chat on this node - notice not sent/);
  });

  it('LOCK: a silent: heartbeat stays on admin_channel with both keys set (operator 2026-09-30)', async () => {
    const t = await bootWith(config({ admin_channel: 'eGPT Admin', log_to_group: 'eGPT Logs' }));
    await t.app.dispatchHeartbeatPost({ ns: 'whatsapp/primes', text: 'el primo es 1637', silent: true });
    expect(t.sentTo(ADMIN_ROOM)).toHaveLength(1);
    expect(t.sentTo(LOGS_ROOM)).toHaveLength(0);
  });
});

// compaction.notice: chat. noticeToAdmin(text, being, chatId): a chat id says the line in that
// conversation through the same sayOnce (a system line: it wakes no being, starts no turn); null is
// the log channel as before. A chat that cannot be posted in falls back to the log channel, logged.
describe('the compaction notice said in the conversation itself', () => {
  const cfg = () => config({ admin_channel: 'eGPT Admin', log_to_group: 'eGPT Logs' });

  it('a chat id posts the line there, and nothing goes to the log channel', async () => {
    const t = await bootWith(cfg());
    await t.app.noticeToAdmin(NOTICE, 'egpt', GROUP_ROOM);
    const hits = t.sentTo(GROUP_ROOM);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toContain(NOTICE);
    expect(t.sentTo(LOGS_ROOM)).toHaveLength(0);
  });

  it('it is a system line: the loop guard neither counts nor holds it, so it is never taken for a being\'s own output', async () => {
    const t = await bootWith(cfg());
    for (let i = 0; i < 12; i++) await t.app.noticeToAdmin(NOTICE, 'egpt', GROUP_ROOM);
    expect(t.sentTo(GROUP_ROOM)).toHaveLength(12);
  });

  it('no chat id is the log channel, as before', async () => {
    const t = await bootWith(cfg());
    await t.app.noticeToAdmin(NOTICE, 'egpt', null);
    expect(t.sentTo(LOGS_ROOM)).toHaveLength(1);
    expect(t.sentTo(GROUP_ROOM)).toHaveLength(0);
  });

  it('a chat that cannot be posted in (the send fails) falls back to the log channel, and the log says why', async () => {
    const t = await bootWith(cfg());
    await t.app.noticeToAdmin(NOTICE, 'egpt', BROKEN_ROOM);
    expect(t.sentTo(LOGS_ROOM)).toHaveLength(1);
    expect(t.lines.join('\n')).toMatch(/could not be said in .*broken-room.*log channel/);
  });

  it('a chat with no poster (an app or mcp chat) falls back to the log channel, and the log says why', async () => {
    const t = await bootWith(cfg());
    for (const id of ['mcp:voice', 'app:phone']) await t.app.noticeToAdmin(NOTICE, 'egpt', id);
    expect(t.sentTo(LOGS_ROOM)).toHaveLength(2);
    expect(t.lines.join('\n')).toMatch(/mcp:voice.*no poster.*log channel/);
  });
});

// Two accounts: the log group is a room only 'primary' (the ear) has; 'secondary' (the mouth) answers
// it with a 404. Nothing has arrived in it since boot, so the node must ask which account holds it.
describe('a config-named channel nothing has arrived in is placed before the first send', () => {
  const PRIMARY = 'TOK-primary', SECONDARY = 'TOK-secondary';
  const NAME_OF = { [PRIMARY]: 'primary', [SECONDARY]: 'secondary' };
  const LOG_ROOM = '!log-group-only-primary-has';
  const twoAccounts = () => {
    const built = [];
    const start = async (opts) => {
      const connection = NAME_OF[opts.beeperToken];
      const has = (c) => connection === 'primary' && c === LOG_ROOM;
      const spy = { connection, sent: [], failed: [] };
      built.push(spy);
      const post = (text, o) => { if (!has(o?.chatId)) { spy.failed.push(o?.chatId); return null; } spy.sent.push({ text, chatId: o.chatId }); return { ok: true }; };
      return {
        send: async (text, o) => post(text, o),
        sendAndGetId: async (text, o) => (post(text, o) ? 'id-1' : null),
        startStreamMessage: (init, o) => ({ delivered: true, chatId: o?.chatId, update() {}, async finish() {} }),
        async resolveChatId(n) { return String(n).startsWith('!') ? String(n) : null; },
        async chatHasParticipant() { return null; },
        async chatRaw(c) { return has(c) ? { id: c, title: 'log', participants: { items: [] } } : null; },
        async listChatsRaw() { return []; },
        isAlive: () => true, stop() {},
      };
    };
    return { start, built };
  };
  const boot2 = async (extra, startBridge) => {
    const lines = [];
    let convState = emptyState();
    const cfg = config({ beeper: { primary: { account: 'a@example.com', token: PRIMARY }, secondary: { account: 'b@example.org', token: SECONDARY } }, ...extra });
    app = await boot({
      readConfig: () => cfg, startBridge, makeSession: QUIET_SESSION, probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => convState, writeState: async (s) => { convState = s; },
      io: memIo(), ingest: false, tickMs: 0, spawn: () => ({ on(ev, cb) { if (ev === 'exit') cb(0); return this; } }),
      reapPort: () => 0, now: () => Date.UTC(2026, 8, 24, 16, 0), log: { line: (s) => lines.push(s) },
    });
    return { lines };
  };

  it('the compaction notice reaches log_to_group on the first send', async () => {
    const t = twoAccounts();
    await boot2({ log_to_group: LOG_ROOM }, t.start);
    const by = Object.fromEntries(t.built.map((b) => [b.connection, b]));
    await app.noticeToAdmin(NOTICE, 'egpt', null);
    expect(by.primary.sent.map((s) => s.chatId)).toEqual([LOG_ROOM]);
    expect(by.secondary.failed).toEqual([]);
  });

  it('a send that still fails says so once, naming the config key', async () => {
    const t = twoAccounts();
    const { lines } = await boot2({ log_to_group: '!room-nobody-has' }, t.start);
    await app.noticeToAdmin(NOTICE, 'egpt', null);
    expect(lines.filter((l) => /log_to_group .*not delivered/.test(l))).toHaveLength(1);
  });
});
