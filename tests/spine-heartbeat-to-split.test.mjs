// A beat's `to:` naming a /split whose room only the EAR holds: boot places that room at registration, so the
// announce goes out the mouth's stored room (mouth_chat) instead of the split's raw id on the wrong account.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-heartbeat-to-split-home`;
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
const SPLIT = '!split-anna';
const MOUTH_ROOM = '!split-anna-mouth';
const NAME_OF = { 'TOK-primary': 'primary', 'TOK-secondary': 'secondary' };
// primary (the ear) holds PARENT and SPLIT; secondary (the mouth) holds only MOUTH_ROOM and 404s anything else.
const HELD = { primary: [PARENT, SPLIT], secondary: [MOUTH_ROOM] };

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

describe('a beat with to: naming a /split', () => {
  it('REPRODUCE: the announce reaches the split through the mouth\'s stored room', async () => {
    const dir = join(slugDir('whatsapp', 'an'), 'heartbeats');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, 'dojo.yaml'), 'daily: "07:00"\ntime_zone: America/New_York\nagent: e\nto: "An-anna"\nprompt: check\n');
    const s = emptyState();
    s.contacts = { whatsapp: {
      [PARENT]: { slug: 'an', pushedName: 'An', agents: { egpt: {} } },
      [SPLIT]: { slug: 'an', pushedName: 'An-anna', parent_chat: PARENT, transcript: 'An-anna', mouth_chat: MOUTH_ROOM, agents: { egpt: {} } },
    } };
    const { start, built } = fakeTransport();
    const lines = [];
    const app = await boot({
      readConfig: () => ({
        node_name: 'kg', user_name: 'An',
        networks: { whatsapp: { chat_ids: ['!self'], allowed_users: ['u-1'] } },
        beeper: { primary: { account: 'a@example.com', token: 'TOK-primary' }, secondary: { account: 'b@example.org', token: 'TOK-secondary' } },
        agents: { egpt: { configuration: 'egpt', default: true, handles: ['e'], name: 'E' } },
      }),
      startBridge: start, makeSession: () => ({ sessionId: 's', async turn() { return { text: 'x', sessionId: 's' }; }, close() {} }),
      probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => s, writeState: async () => {}, io: memIo(), ingest: false, tickMs: 0,
      spawn: () => ({ on(ev, cb) { if (ev === 'exit') cb(0); return this; } }), reapPort: () => 0,
      now: () => Date.UTC(2026, 11, 15, 12, 0), log: { line: (l) => lines.push(l) },
    });
    try {
      await app.dispatchHeartbeatPost({ ns: 'whatsapp/an', text: 'announce', to: 'An-anna' });
      const sent = built.flatMap((b) => b.sent.map((m) => ({ via: b.name, ...m })));
      expect(sent.filter((m) => !m.ok)).toEqual([]);
      expect(sent.filter((m) => m.ok && m.text.includes('announce'))).toHaveLength(1);
      expect(lines.join('\n')).toMatch(/to An-anna.*recorded/);
    } finally { app.stop(); }
  });
});
