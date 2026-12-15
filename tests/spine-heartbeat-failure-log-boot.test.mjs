// A beat's `to:` naming a /split whose room only the EAR holds: boot places that room at registration, so the
// announce goes out the mouth's stored room (mouth_chat) instead of the split's raw id on the wrong account.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-heartbeat-failure-log-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
let boot, emptyState, slugDir;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, slugDir } = await import('../src/conversations-state.mjs'));
});
afterAll(async () => { delete process.env.EGPT_HOME; try { await fs.rm(_HOME, { recursive: true, force: true }); } catch {} });

const PARENT = '!parent-an';
const LOG = '!log-room';
const NAME_OF = { 'TOK-primary': 'primary', 'TOK-secondary': 'secondary' };
// primary holds the entity chat; secondary (the mouth) holds the log room.
const HELD = { primary: [PARENT], secondary: [LOG] };

function fakeTransport() {
  const built = [];
  const start = async (opts) => {
    const name = NAME_OF[opts.beeperToken];
    const spy = { name, sent: [] };
    built.push(spy);
    const send = async (text, o) => { spy.sent.push({ text, chatId: o?.chatId, ok: HELD[name].includes(o?.chatId) }); return HELD[name].includes(o?.chatId) ? { ok: true } : null; };
    return {
      send,
      async sendAndGetId(text, o) { await send(text, o); return 'id-1'; },
      startStreamMessage(init, o) { return { delivered: true, chatId: o?.chatId, update() {}, async finish() {} }; },
      async resolveChatId(n) { return String(n).startsWith('!') ? n : null; },
      async chatHasParticipant() { return null; },
      async chatRaw(id) { return HELD[name].includes(id) ? { id } : null; },
      async listChatsRaw() { return []; },
      async selfIdentities() { return [`${name}@example.com`]; },
      isAlive: () => true, stop() {},
    };
  };
  return { start, built };
}
function memIo() {
  const files = new Map(); const dirs = new Set();
  const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  return {
    files,
    appendFile: async (p, d) => files.set(p, `${files.get(p) ?? ''}${d}`),
    writeFile: async (p, d) => files.set(p, String(d)),
    readFile: async (p) => { if (!files.has(p)) throw missing(p); return files.get(p); },
    mkdir: async (p) => { dirs.add(p); },
    existsSync: (p) => files.has(p) || dirs.has(p),
    readdir: async (p) => [...files.keys()].filter((f) => dirname(f) === p).map((f) => f.slice(p.length + 1)),
    rename: async (a, b) => { files.set(b, files.get(a)); files.delete(a); },
  };
}


async function runBeat(exitCode) {
  const dir = join(slugDir('whatsapp', 'an'), 'heartbeats');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'dojo.yaml'), 'daily: "12:00"\ntime_zone: UTC\ncommand: "exit 1"\n');
  const s = emptyState();
  s.contacts = { whatsapp: { [PARENT]: { slug: 'an', pushedName: 'An', agents: { egpt: {} } } } };
  const { start, built } = fakeTransport();
  let tick = null;
  const app = await boot({
    readConfig: () => ({
      node_name: 'kg', user_name: 'An', log_to_group: LOG,
      networks: { whatsapp: { chat_ids: ['!self'], allowed_users: ['u-1'] } },
      beeper: { primary: { account: 'a@example.com', token: 'TOK-primary' }, secondary: { account: 'b@example.org', token: 'TOK-secondary' } },
      agents: { egpt: { configuration: 'egpt', default: true, handles: ['e'], name: 'E' } },
    }),
    startBridge: start, makeSession: () => ({ sessionId: 's', async turn() { return { text: 'x', sessionId: 's' }; }, close() {} }),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => s, writeState: async () => {}, io: memIo(), ingest: false, tickMs: 1000,
    setInterval: (fn) => { tick = fn; return 0; }, clearInterval: () => {},
    spawn: () => ({ on(ev, cb) { if (ev === 'exit') queueMicrotask(() => cb(exitCode)); return this; } }), reapPort: () => 0,
    now: () => Date.UTC(2026, 11, 15, 12, 0), log: { line: () => {} },
  });
  try {
    await tick();
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
    return built.flatMap((b) => b.sent).filter((m) => m.chatId === LOG && m.ok).map((m) => m.text);
  } finally { app.stop(); }
}

describe('beat failures reach log_to_group', () => {
  it('a failed beat posts exactly one line', async () => {
    const posts = (await runBeat(1)).filter((t) => /beat /.test(t));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/^⚠️ kg · beat whatsapp\/an:dojo failed — exited 1/);
  });
  it('an ok run posts none', async () => {
    expect((await runBeat(0)).filter((t) => /beat /.test(t))).toEqual([]);
  });
});
