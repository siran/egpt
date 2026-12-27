// A Beeper that answers its API but serves neither chats nor the websocket: beeper.mjs says it
// (onDeaf), beeper-update.mjs restarts that install, boot.mjs says one line to log_to_group.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const _PRIVATE_HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-beeper-deaf-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import http from 'node:http';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { startBeeperBridge } from '../src/bridges/beeper.mjs';
import { createBeeperUpdate, createBeeperRepair } from '../src/tools/beeper-update.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

let boot, emptyState;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState } = await import('../src/conversations-state.mjs'));
});
afterAll(async () => {
  delete process.env.EGPT_HOME;
  try { await fs.rm(_PRIVATE_HOME, { recursive: true, force: true }); } catch {}
});

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
const until = async (cond) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > 10_000) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

// The half-started Desktop: HTTP answers, every websocket upgrade is refused with `status`.
async function halfBeeper({ status = 404, chats = [] } = {}) {
  const hits = { upgrades: 0 };
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url.startsWith('/v1/chats') ? { items: chats } : []));
  });
  server.on('upgrade', (req, socket) => { hits.upgrades += 1; socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); });
  const port = await freeSafeHttpPort();
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { port, hits, close: () => new Promise((r) => server.close(r)) };
}

async function dial(fake, opts) {
  const said = [], log = [];
  const bridge = await startBeeperBridge({ beeperToken: 't', baseUrl: `http://127.0.0.1:${fake.port}`, wsUrl: `ws://127.0.0.1:${fake.port}/v1/ws`, onDeaf: (e) => said.push(e), deafAfterMs: 0, onLog: (m) => log.push(m), ...opts });
  return { bridge, said, log, stop: async () => { bridge.stop(); await fake.close(); } };
}

describe('the bridge says when its Beeper is up without its chats', () => {
  it('a 404 on the websocket says so, chats or not', async () => {
    const t = await dial(await halfBeeper({ status: 404, chats: [{ id: '!a' }] }));
    await until(() => t.said.length);
    expect(t.said[0]).toMatchObject({ status: 404 });
    expect(typeof t.said[0].hold).toBe('function');
    await t.stop();
  });

  it('another refusal says so only with an empty chat list', async () => {
    const empty = await dial(await halfBeeper({ status: 503 }));
    await until(() => empty.said.length);
    await empty.stop();
    const full = await dial(await halfBeeper({ status: 503, chats: [{ id: '!a' }] }));
    await until(() => full.log.some((m) => m.includes('WS error')));
    await new Promise((r) => setTimeout(r, 200));
    expect(full.said).toEqual([]);
    await full.stop();
  });

  it('says nothing before the refusals have lasted', async () => {
    const t = await dial(await halfBeeper(), { deafAfterMs: 3 * 60_000 });
    await until(() => t.log.some((m) => m.includes('WS error')));
    await new Promise((r) => setTimeout(r, 100));
    expect(t.said).toEqual([]);
    await t.stop();
  });
});

const MIN = 60_000;
function repairer({ result = { ok: true }, comesBack = true } = {}) {
  let clock = 1_000 * MIN;
  const lines = [], tried = [];
  let repair;
  repair = createBeeperRepair({
    node: () => 'kg', now: () => clock, say: async (t) => lines.push(t), sleep: async () => {},
    restart: async (name) => { tried.push(name); if (comesBack && result.ok) repair.heard(name); return result; },
  });
  const deaf = async (minutes, name = 'secondary') => { clock += minutes * MIN; await repair.deaf(name, { since: clock - 3 * MIN }); };
  const ready = (minutes, name = 'secondary') => { clock += minutes * MIN; repair.heard(name); };
  return { deaf, ready, lines, tried };
}

describe('one restart, then growing pauses', () => {
  it('restarts once and says one line', async () => {
    const t = repairer();
    await t.deaf(0);
    expect(t.tried).toEqual(['secondary']);
    expect(t.lines).toEqual(["⚠️ kg · the agents' Beeper was up without its chats · restarted · ✓"]);
  });

  it('a restart that does not bring the websocket back is ✗; the next waits 3 min, 15 min, then an hour each', async () => {
    const t = repairer({ comesBack: false });
    await t.deaf(0);
    expect(t.lines[0]).toBe("⚠️ kg · the agents' Beeper was up without its chats · restarted · ✗ still without them");
    const tries = async (minutes) => { await t.deaf(minutes); return t.tried.length; };
    expect(await tries(2)).toBe(1);
    expect(await tries(1)).toBe(2);
    expect(await tries(14)).toBe(2);
    expect(await tries(1)).toBe(3);
    expect(await tries(59)).toBe(3);
    expect(await tries(1)).toBe(4);
    expect(await tries(59)).toBe(4);
    expect(await tries(1)).toBe(5);
  });

  it('an hour on a ready websocket starts the pauses afresh', async () => {
    const t = repairer({ comesBack: false });
    await t.deaf(0);
    await t.deaf(3);
    t.ready(1);
    await t.deaf(5);
    expect(t.tried).toHaveLength(2);   // barely back: still pausing
    t.ready(1);
    await t.deaf(64);
    expect(t.tried).toHaveLength(3);
  });

  it("the operator's own Beeper is never restarted: the line, once", async () => {
    const t = repairer();
    await t.deaf(0, 'primary');
    await t.deaf(90, 'primary');
    expect(t.tried).toEqual([]);
    expect(t.lines).toEqual(['⚠️ kg · your Beeper is up without its chats · not restarted by me — restart it']);
  });

  it('where no restart is available: the line with the reason, once', async () => {
    const t = repairer({ result: { available: false, why: 'no running service' } });
    await t.deaf(0);
    await t.deaf(90);
    expect(t.lines).toEqual(["⚠️ kg · the agents' Beeper is up without its chats · not restarted by me (no running service) — restart it"]);
  });

  it('busy (an update under way): nothing said, tried again at the next refusal', async () => {
    const t = repairer({ result: { busy: true } });
    await t.deaf(0);
    await t.deaf(1);
    expect(t.tried).toHaveLength(2);
    expect(t.lines).toEqual([]);
  });
});

describe('restartInstall — the update tool, that service alone', () => {
  const make = (o = {}) => {
    const calls = [];
    const u = createBeeperUpdate({
      platform: 'win32', getConfig: () => ({}),
      dryRun: async (a) => { calls.push(['dry', a]); return { ok: true }; },
      run: async (a) => { calls.push(['run', a]); return { ok: true }; },
      ...o,
    });
    return { u, calls, hold: async (on) => { calls.push(['hold', on]); } };
  };

  it('plans, holds that bridge, restarts only that connection, releases', async () => {
    const { u, calls, hold } = make();
    expect(await u.restartInstall('secondary', hold)).toEqual({ ok: true });
    const only = { restartOnly: true, only: 'secondary' };
    expect(calls).toEqual([['dry', only], ['hold', true], ['run', only], ['hold', false]]);
    expect(u.busy()).toBe(false);
  });

  it('a refused plan is "not available here"; nothing is held or run', async () => {
    const { u, calls, hold } = make({ dryRun: async () => ({ ok: false, step: 'service', error: 'no running service egpt-beeper-secondary' }) });
    expect(await u.restartInstall('secondary', hold)).toEqual({ available: false, why: 'no running service egpt-beeper-secondary' });
    expect(calls).toEqual([]);
  });

  it('not on Linux', async () => {
    const { u, calls } = make({ platform: 'linux' });
    expect(await u.restartInstall('secondary')).toEqual({ available: false, why: null });
    expect(calls).toEqual([]);
  });

  it('never while a handover holds, an update runs, or a restart is pending', async () => {
    const held = make();
    await held.u.hold(true);
    expect(await held.u.restartInstall('secondary')).toEqual({ busy: true });
    await held.u.hold(false);
    expect(await make({ restartPending: () => true }).u.restartInstall('secondary')).toEqual({ busy: true });
    const locked = make({ run: async () => ({ ok: false, step: 'busy', error: 'a Beeper update is running' }) });
    expect(await locked.u.restartInstall('secondary', locked.hold)).toEqual({ busy: true });
    expect(held.calls).toEqual([]);
  });
});

function memIo() {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    appendFile: async (path, data) => files.set(path, `${files.get(path) ?? ''}${data}`),
    writeFile: async (path, data) => files.set(path, String(data)),
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
  };
}

describe('boot routes the bridge onDeaf to log_to_group', () => {
  it('a node that cannot restart it says so, once', async () => {
    const sent = [];
    let opts = null;
    const app = await boot({
      readConfig: () => ({ node_name: 'kg', log_to_group: '!egpt-log-room', agents: { egpt: { configuration: 'egpt', handles: ['e'], default: true } }, beeper: { use: 'secondary', secondary: { account: 'a@b', token: 'T' } } }),
      startBridge: async (o) => {
        opts = o;
        return {
          async send(text, so) { sent.push({ text, chatId: so?.chatId }); return { ok: true }; },
          async sendAndGetId(text, so) { sent.push({ text, chatId: so?.chatId }); return 'id-1'; },
          startStreamMessage() { return { delivered: false, update() {}, async finish() {} }; },
          async resolveChatId(s) { return String(s); },
          async chatHasParticipant() { return null; },
          async chatRaw() { return null; },
          isAlive: () => true, stop() {},
        };
      },
      makeSession: () => ({ sessionId: 's', async turn(m) { return { text: m, sessionId: 's' }; }, close() {} }),
      loadState: async () => emptyState(), writeState: async () => {},
      io: memIo(), ingest: false, tickMs: 0,
      log: { line: () => {} }, probeEndpoint: async () => ({ ok: true, status: 200 }),
    });
    await opts.onDeaf({ since: Date.now() - 3 * MIN, status: 404, hold: async () => {} });
    await opts.onDeaf({ since: Date.now() - 3 * MIN, status: 404, hold: async () => {} });
    await flush();
    const lines = sent.filter((s) => s.chatId === '!egpt-log-room').map((s) => s.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("kg · the agents' Beeper is up without its chats · not restarted by me — restart it");
    app.stop();
  });
});
