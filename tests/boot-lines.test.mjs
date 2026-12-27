// boot-lines.test.mjs — the two ends of a restart: a line or a file a limb takes before the spine listens is
// handled once, in order; a line taken while the going-down line is said gets its turn before the exit.
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-boot-lines-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { createSignal } from './event-signal.mjs';

vi.setConfig({ hookTimeout: 120000 });
const { emit, until } = createSignal();

let boot, emptyState, ensureContact, envToken;
beforeAll(async () => {
  envToken = process.env.BEEPER_ACCESS_TOKEN; delete process.env.BEEPER_ACCESS_TOKEN;
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, ensureContact } = await import('../src/conversations-state.mjs'));
  await fs.mkdir(join(_HOME, 'secrets'), { recursive: true });
  await fs.writeFile(join(_HOME, 'secrets', 'telegram-main.token'), '123456:FAKE-telegram-token\n');
});
afterAll(async () => {
  if (envToken !== undefined) process.env.BEEPER_ACCESS_TOKEN = envToken;
  delete process.env.EGPT_HOME;
  await fs.rm(_HOME, { recursive: true, force: true }).catch(() => {});
});

const CONFIG = {
  node_name: 'edw', user_name: 'John', agents: { egpt: { configuration: 'egpt', handles: ['e', 'egpt'] } },
  limbs: { telegram: { main: { account: 'edw_bot' } } },
  networks: { telegram: { admin_chat_ids: ['tg:42'], allowed_users: [42] } },
};
const from = (msgKey) => ({ chatId: 'tg:42', chatName: 'An R', chatType: 'private', network: 'telegram', userId: '42', senderName: 'An R', authorized: true, msgKey });
const seeded = () => {
  const { state } = ensureContact(emptyState(), 'telegram', 'tg:42', { pushedName: 'An R', slugHint: 'An R' });
  state.contacts.telegram['tg:42'].agents = { egpt: { mode: 'on' } };
  return state;
};
const gate = () => { let open; const shut = new Promise((r) => { open = r; }); return { open, shut }; };

// `before`: run at a point of boot where the limb exists and the spine does not yet listen.
async function bootNode({ before = null, turn = async () => {}, onSend = () => {} } = {}) {
  const files = new Map(), asked = [], finals = [], exits = [];
  const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  let limb = null, state = seeded(), ran = false;
  const app = await boot({
    readConfig: () => CONFIG,
    startTelegram: async (opts) => {
      limb = opts;
      return {
        visibleOnly: true,
        async send(text) { onSend(text, opts); return { ok: true }; },
        startStreamMessage() { return { update() {}, async finish(t) { finals.push(t); emit(); } }; },
        async sendReaction() { return true; }, async removeReaction() { return true; },
        wasSentByUs: () => false, isAlive: () => true, stop() {},
      };
    },
    makeSession: () => ({ sessionId: 's', async turn(m) { asked.push(m); emit(); await turn(m); return { text: m.includes("late line") ? "re late" : "ok", sessionId: "s" }; }, close() {} }),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => state,
    writeState: async (s) => { state = s; },
    io: {
      appendFile: async (p, d) => files.set(p, `${files.get(p) ?? ''}${d}`),
      writeFile: async (p, d) => files.set(p, String(d)),
      readFile: async (p) => {
        if (before && !ran && p.endsWith('ingest-asks.json')) { ran = true; await before(limb); }
        if (!files.has(p)) throw missing();
        return files.get(p);
      },
      mkdir: async () => {}, existsSync: (p) => files.has(p),
      readdir: async (p) => [...files.keys()].filter((f) => dirname(f) === p).map((f) => f.slice(p.length + 1)),
      rename: async (a, b) => { files.set(b, files.get(a)); files.delete(a); },
    },
    ingest: false, tickMs: 0,
    exit: (code) => { exits.push(code); emit(); },
    log: { line: () => {} },
  });
  return { app, limb, files, asked, finals, exits };
}

describe('before the spine listens', () => {
  it('lines and a file a limb takes then are kept, and handled once, in order', async () => {
    const taken = [];
    let saved;
    const n = await bootNode({ before: async (limb) => {
      taken.push(limb.onIncoming('zulu-one', from('1')), limb.onIncoming('zulu-two', from('2')));
      saved = limb.onMedia({ chatID: 'tg:42', chatName: 'An R', network: 'telegram', msgId: '3', kind: 'document', fileName: 'a.txt', ts: Date.now(), localPath: join(_HOME, 'none.txt') });
      saved.catch(() => {});
    } });
    await Promise.all(taken);
    await n.app.spine.idle();
    const transcript = [...n.files].filter(([p]) => p.includes('transcript')).map(([, v]) => v).join('');
    expect(transcript.match(/zulu-one|zulu-two/g).slice(0, 2)).toEqual(['zulu-one', 'zulu-two']);
    expect(n.asked.join('\n').match(/zulu-one/g)).toHaveLength(1);
    expect(n.asked.join('\n').match(/zulu-two/g)).toHaveLength(1);
    await saved;
    await n.app.stop();
  });
});

describe('while the node is leaving', () => {
  it('a line taken after the drain ended has its turn before the exit', async () => {
    const running = gate();
    let late = null;
    const n = await bootNode({
      turn: async (m) => { if (m.includes('late line')) await running.shut; },
      onSend: (text, opts) => { if (!late && /↻.*pid/.test(text)) late = opts.onIncoming('late line', from('9')); },
    });
    await n.limb.onIncoming('/e restart', from('8'));
    await until(() => expect(n.asked.some((m) => m.includes("late line"))).toBe(true));
    // the sidecar's write and the going-down post are behind us; only the turn holds the exit
    await new Promise((r) => setImmediate(r));
    expect(n.exits).toEqual([]);
    running.open();
    await until(() => expect(n.exits).toHaveLength(1));
    expect(n.exits).toEqual([43]);
    expect(n.finals.join('\n')).toContain("re late");
    await n.app.stop();
  });
});
