// A config value that names a chat takes the /msg qualifier (`<network>:<name>`), and a bare name goes to default_network first.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
const _HOME = vi.hoisted(() => {
  const dir = `${process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp'}/egpt-config-chat-network-home`;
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

const WA_LOGS = '!wa-logs', TG_LOGS = 'tg:-500', TG_TL = 'tg:-600';
const config = (extra = {}) => ({
  node_name: 'kg', user_name: 'An',
  limbs: { beeper: { main: { account: 'you@example.com', token: 'TOK-b' } }, telegram: { main: { account: 'edw_bot' } } },
  networks: { telegram: { allowed_users: [42] } },
  agents: { egpt: { configuration: 'egpt', default: true, handles: ['e'], name: 'E' } },
  ...extra,
});
function memIo() {
  const files = new Map(), dirs = new Set();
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
const fakeSession = (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn(m) { return { text: `↩ ${m}`, sessionId: 'sess-1' }; }, close() {} });
function fakeTransport(names = {}) {
  const built = [];
  const start = async (opts) => {
    const spy = { sent: [] };
    built.push(spy);
    return {
      async send(text, o) { spy.sent.push({ text, chatId: o?.chatId }); return { ok: true }; },
      async sendAndGetId(text, o) { spy.sent.push({ text, chatId: o?.chatId }); return 'id-1'; },
      startStreamMessage(init, o) { return { delivered: true, chatId: o?.chatId, update() {}, async finish() {} }; },
      async resolveChatId(n) { const s = String(n); return s.startsWith('!') || s.startsWith('tg:') ? s : (names[s] ?? null); },
      async chatHasParticipant() { return null; }, async chatRaw() { return null; }, async listChatsRaw() { return []; },
      wasSentByUs: () => false, isAlive: () => true, stop() {},
    };
  };
  return { start, built };
}
// The same title on both networks, so which one a name reaches is the thing under test.
const BASE_CHATS = [['whatsapp', WA_LOGS, 'eGPT Logs'], ['telegram', TG_LOGS, 'eGPT Logs'], ['telegram', TG_TL, 'eGPT Timelines']];
const stateWithChats = (chats = BASE_CHATS) => {
  let st = emptyState();
  for (const [surface, jid, name] of chats) {
    st = ensureContact(st, surface, jid, { pushedName: name, slugHint: name.toLowerCase().replace(/\W+/g, '-') }).state;
  }
  return st;
};
let app = null;
afterEach(() => { try { app?.stop(); } catch {} app = null; });
async function bootWith(cfg, waNames = { 'eGPT Logs': WA_LOGS }, chats = BASE_CHATS) {
  await fs.mkdir(`${_HOME}/secrets`, { recursive: true });
  await fs.writeFile(`${_HOME}/secrets/telegram-main.token`, '123456:FAKE-telegram-token\n');
  const wa = fakeTransport(waNames), tg = fakeTransport();
  const lines = [];
  let st = stateWithChats(chats);
  app = await boot({
    readConfig: () => cfg, startBridge: wa.start, startTelegram: tg.start, makeSession: fakeSession,
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => st, writeState: async (s) => { st = s; },
    io: memIo(), ingest: false, tickMs: 0, exit: () => {}, now: () => Date.UTC(2026, 11, 16, 12, 0), log: { line: (l) => lines.push(l) },
  });
  const sentTo = (id) => [...wa.built, ...tg.built].flatMap((b) => b.sent).filter((s) => s.chatId === id);
  return { app, sentTo, lines };
}

describe('config chat references take <network>:<name>', () => {
  it('log_to_group with telegram: resolves to the Telegram chat', async () => {
    for (const v of ['telegram:eGPT Logs', 'telegram:"eGPT Logs"', 'tg:"eGPT Logs"']) {
      const t = await bootWith(config({ log_to_group: v }));
      await t.app.logToGroup('audit line');
      expect(t.sentTo(TG_LOGS)).toHaveLength(1);
      expect(t.sentTo(WA_LOGS)).toHaveLength(0);
      app.stop(); app = null;
    }
  });

  it('a bare name stays on WhatsApp when default_network is unset, and follows default_network when set', async () => {
    const wa = await bootWith(config({ log_to_group: 'eGPT Logs' }));
    await wa.app.logToGroup('audit line');
    expect(wa.sentTo(WA_LOGS)).toHaveLength(1);
    expect(wa.sentTo(TG_LOGS)).toHaveLength(0);
    app.stop(); app = null;
    const tg = await bootWith(config({ log_to_group: 'eGPT Logs', default_network: 'telegram' }));
    await tg.app.logToGroup('audit line');
    expect(tg.sentTo(TG_LOGS)).toHaveLength(1);
    expect(tg.sentTo(WA_LOGS)).toHaveLength(0);
  });

  it('a bare name resolves by the conversations state, never by the bridge\'s title lookup (which finds the mouth copy)', async () => {
    const MOUTH_COPY = '!mouth-copy';
    const t = await bootWith(config({ admin_channel: 'eGPT Logs' }), { 'eGPT Logs': MOUTH_COPY });
    expect(await t.app.noticeToAdmin('notice')).toBeTruthy();
    expect(t.sentTo(WA_LOGS)).toHaveLength(1);
    expect(t.sentTo(MOUTH_COPY)).toHaveLength(0);
  });

  it('a name the state does not know still falls back to the bridge lookup', async () => {
    const t = await bootWith(config({ admin_channel: 'Unlisted' }), { Unlisted: '!bridge-only' });
    await t.app.noticeToAdmin('notice');
    expect(t.sentTo('!bridge-only')).toHaveLength(1);
  });

  it('a timelines group: "telegram:eGPT Timelines" resolves to that chat', async () => {
    const t = await bootWith(config({ default_time_zone: 'UTC', timelines: { an: { who: ['operator'], chats: 'all', group: 'telegram:eGPT Timelines' } } }));
    await t.app.timelines.folder('an');
    expect((await t.app.timelines.stateOf('an')).chatId).toBe(TG_TL);
  });
});

describe('a config name is exact, and tried Beeper Telegram, WhatsApp, bot Telegram', () => {
  const TG_BEEPER = 'AbCdEfGhIj0123456789', TG_BOT = 'tg:-700', WA_ADMIN = '!wa-admin';
  const say = async (cfg, chats, waNames = {}) => {
    const t = await bootWith(cfg, waNames, chats);
    await t.app.logToGroup('audit line');
    return t;
  };

  it('a fuzzy Telegram hit loses to an exact WhatsApp chat', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BEEPER, 'EDW eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(t.sentTo(TG_BEEPER)).toHaveLength(0);
  });

  it('an exact Telegram chat wins over WhatsApp', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BEEPER, 'eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect(t.sentTo(TG_BEEPER)).toHaveLength(1);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(0);
  });

  it('Telegram through Beeper comes before the bot, and the bot comes after WhatsApp', async () => {
    const both = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BOT, 'eGPT Admin'], ['telegram', TG_BEEPER, 'eGPT Admin']]);
    expect(both.sentTo(TG_BEEPER)).toHaveLength(1);
    expect(both.sentTo(TG_BOT)).toHaveLength(0);
    app.stop(); app = null;
    const wa = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BOT, 'eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect(wa.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(wa.sentTo(TG_BOT)).toHaveLength(0);
    app.stop(); app = null;
    const bot = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BOT, 'eGPT Admin']]);
    expect(bot.sentTo(TG_BOT)).toHaveLength(1);
  });

  it('a name that is only a fuzzy match resolves to nothing from the state, and the bridge fallback runs', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BEEPER, 'EDW eGPT Admin']], { 'eGPT Admin': '!bridge-only' });
    expect(t.sentTo(TG_BEEPER)).toHaveLength(0);
    expect(t.sentTo('!bridge-only')).toHaveLength(1);
  });

  it('two exact chats on one network is an error: logged, nothing sent, no fallback', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin' }), [['telegram', TG_BEEPER, 'eGPT Admin'], ['telegram', 'ZyXwVuTsRq9876543210', 'eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']], { 'eGPT Admin': '!bridge-only' });
    expect([TG_BEEPER, WA_ADMIN, '!bridge-only'].flatMap((id) => t.sentTo(id))).toHaveLength(0);
    expect(t.lines.some((l) => /ambiguous/.test(l))).toBe(true);
  });

  it('default_network: whatsapp still forces WhatsApp', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin', default_network: 'whatsapp' }), [['telegram', TG_BEEPER, 'eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(t.sentTo(TG_BEEPER)).toHaveLength(0);
  });

  it('a qualified name is exact too', async () => {
    const t = await say(config({ log_to_group: 'telegram:eGPT Admin' }), [['telegram', TG_BEEPER, 'EDW eGPT Admin']], { 'telegram:eGPT Admin': '!bridge-only' });
    expect(t.sentTo(TG_BEEPER)).toHaveLength(0);
  });
});

describe('on node N a config name also matches the chat "N <name>"', () => {
  const TG_NU = 'tg:-800', TG_NU2 = 'tg:-801', WA_ADMIN = '!wa-admin';
  const say = async (cfg, chats) => {
    const t = await bootWith(cfg, {}, chats);
    await t.app.logToGroup('audit line');
    return t;
  };
  const both = [['telegram', TG_NU, 'NU eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']];

  it('nu: the node-named Telegram chat beats a plain WhatsApp one', async () => {
    const t = await say(config({ node_name: 'nu', log_to_group: 'eGPT Admin' }), both);
    expect(t.sentTo(TG_NU)).toHaveLength(1);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(0);
  });

  it('kg: only the plain WhatsApp chat resolves, and a "NU ..." chat is never picked', async () => {
    const wa = await say(config({ node_name: 'kg', log_to_group: 'eGPT Admin' }), [['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect(wa.sentTo(WA_ADMIN)).toHaveLength(1);
    app.stop(); app = null;
    const t = await say(config({ node_name: 'kg', log_to_group: 'eGPT Admin' }), both);
    expect(t.sentTo(TG_NU)).toHaveLength(0);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(1);
  });

  it('the node name is compared the way an exact name is (case-insensitive)', async () => {
    const t = await say(config({ node_name: 'nu', log_to_group: 'eGPT Admin' }), [['telegram', TG_NU, 'nu eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect(t.sentTo(TG_NU)).toHaveLength(1);
  });

  it('two node-named chats are ambiguous: logged, nothing sent, no plain fallback', async () => {
    const t = await say(config({ node_name: 'nu', log_to_group: 'eGPT Admin' }), [['telegram', TG_NU, 'NU eGPT Admin'], ['telegram', TG_NU2, 'NU eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']]);
    expect([TG_NU, TG_NU2, WA_ADMIN].flatMap((id) => t.sentTo(id))).toHaveLength(0);
    expect(t.lines.some((l) => /ambiguous/.test(l))).toBe(true);
  });

  it('default_network: whatsapp tries node-named on WhatsApp first, then plain on WhatsApp', async () => {
    const cfg = config({ node_name: 'nu', log_to_group: 'eGPT Admin', default_network: 'whatsapp' });
    const t = await say(cfg, [...both, ['whatsapp', '!wa-nu', 'NU eGPT Admin']]);
    expect(t.sentTo('!wa-nu')).toHaveLength(1);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(0);
    expect(t.sentTo(TG_NU)).toHaveLength(0);
    app.stop(); app = null;
    const plain = await say(cfg, both);
    expect(plain.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(plain.sentTo(TG_NU)).toHaveLength(0);
  });

  it('a qualified name tries the node-named form then the plain one; a name already starting with the node is not doubled', async () => {
    const q = await say(config({ node_name: 'nu', log_to_group: 'telegram:eGPT Admin' }), both);
    expect(q.sentTo(TG_NU)).toHaveLength(1);
    app.stop(); app = null;
    const twice = await say(config({ node_name: 'nu', log_to_group: 'NU eGPT Admin' }), [['telegram', TG_NU, 'NU eGPT Admin'], ['telegram', TG_NU2, 'NU NU eGPT Admin']]);
    expect(twice.sentTo(TG_NU)).toHaveLength(1);
  });
});

describe('config_chat: the policy comes from config', () => {
  const TG_BEEPER = 'AbCdEfGhIj0123456789', TG_BOT = 'tg:-700', WA_ADMIN = '!wa-admin', TG_NU = 'tg:-800';
  const say = async (cfg, chats) => {
    const t = await bootWith(cfg, {}, chats);
    await t.app.logToGroup('audit line');
    return t;
  };
  const tgAndWa = [['telegram', TG_BEEPER, 'eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']];

  it('network_order puts WhatsApp first', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin', config_chat: { network_order: ['whatsapp', 'telegram'] } }), tgAndWa);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(t.sentTo(TG_BEEPER)).toHaveLength(0);
  });

  it('a network left out of network_order is never tried', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin', config_chat: { network_order: ['telegram-bot'] } }), [...tgAndWa, ['telegram', TG_BOT, 'eGPT Admin']]);
    expect(t.sentTo(TG_BOT)).toHaveLength(1);
    expect(t.sentTo(TG_BEEPER)).toHaveLength(0);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(0);
  });

  it('an unknown network is logged and skipped, never thrown; a list with none valid is the default order', async () => {
    const t = await say(config({ log_to_group: 'eGPT Admin', config_chat: { network_order: ['signal', 'whatsapp'] } }), tgAndWa);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(t.lines.some((l) => /unknown network "signal"/.test(l))).toBe(true);
    app.stop(); app = null;
    const d = await say(config({ log_to_group: 'eGPT Admin', config_chat: { network_order: ['signal'] } }), tgAndWa);
    expect(d.sentTo(TG_BEEPER)).toHaveLength(1);
  });

  it('node_prefixed: false never tries "<node> <name>"', async () => {
    const chats = [['telegram', TG_NU, 'NU eGPT Admin'], ['whatsapp', WA_ADMIN, 'eGPT Admin']];
    const t = await say(config({ node_name: 'nu', log_to_group: 'eGPT Admin', config_chat: { node_prefixed: false } }), chats);
    expect(t.sentTo(WA_ADMIN)).toHaveLength(1);
    expect(t.sentTo(TG_NU)).toHaveLength(0);
  });

  it('exact: false lets a single fuzzy hit resolve', async () => {
    const chats = [['telegram', TG_BEEPER, 'EDW eGPT Admin']];
    const t = await say(config({ log_to_group: 'eGPT Admin', config_chat: { exact: false } }), chats);
    expect(t.sentTo(TG_BEEPER)).toHaveLength(1);
  });
});
