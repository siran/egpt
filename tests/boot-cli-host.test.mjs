// boot-cli-host.test.mjs — the daemon-held sessions (src/cli-host.mjs) wired end to end through boot:
// two REAL boots against ONE host, the real warm session, only `claude` fake. Proves the glue — the
// hosted spawn, the adoption after the spine starts, the wake where the key last ran — not only the pieces.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const _PRIVATE_HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-boot-cli-host-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { createCliHost, connectCliHost, CLI_HOST_ENV } from '../src/cli-host.mjs';
import { createWarmCliSession } from '../src/warm-cli-session.mjs';
import { ipcPair, fakeClaude } from './fake-claude-cli.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

// The fake claudes' pids (71xx) answer the liveness probe as alive, unless named here: pid → the code it throws.
const probe = new Map();
const realKill = process.kill;

// importing the whole spine graph is 5-20s of transform on this box, alone; the suite's 20s hook cap is not a bound on it
vi.setConfig({ hookTimeout: 120000 });

let boot, emptyState, ensureContact;
beforeAll(async () => {
  await fs.mkdir(`${_PRIVATE_HOME}/state`, { recursive: true });
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState, ensureContact } = await import('../src/conversations-state.mjs'));
  vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    if (sig !== 0 || !(pid >= 7100 && pid < 7200)) return realKill.call(process, pid, sig);
    if (probe.has(pid)) throw Object.assign(new Error(`kill ${probe.get(pid)}`), { code: probe.get(pid) });
    return true;
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  delete process.env.EGPT_HOME;
  try { await fs.rm(_PRIVATE_HOME, { recursive: true, force: true }); } catch {}
});

const CHAT = '!room:beeper.com';
const CHAT2 = '!room2:beeper.com';
const SELF_DM = '!self-dm';
const NAMES = { [CHAT]: 'fam', [CHAT2]: 'fam2', [SELF_DM]: 'self-dm' };
const CONFIG = (agent = {}, more = {}) => ({
  ...more,
  node_name: 'kg',
  user_name: 'An',
  networks: { whatsapp: { chat_ids: [SELF_DM], allowed_users: ['u-1'] } },
  beeper: { use: 'main', main: { account: 'you@example.com', token: 'TOK' } },
  agents: { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], default: true, ...agent } },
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
function fakeTransport() {
  const built = [];
  const start = async (opts) => {
    const spy = { onIncoming: opts.onIncoming, streams: [], sent: [] };
    built.push(spy);
    return {
      async send(text, o) { spy.sent.push({ chatId: o?.chatId, text }); return { ok: true }; },
      startStreamMessage(init, o) {
        const h = { init, finals: [], chatId: o?.chatId, update() {}, async finish(t) { this.finals.push(t); } };
        spy.streams.push(h); return h;
      },
      async chatHasParticipant() { return null; },
      isAlive: () => true, stop() {},
    };
  };
  return { start, built };
}

// The daemon side, once per test; each spine is a boot over its own IPC pair to it.
function daemon({ agent, cfg } = {}) {
  const spawns = [];
  const host = createCliHost({
    log: () => {}, setPriority: () => {},
    spawn: (bin, args, opts) => { const child = fakeClaude(7100 + spawns.length); spawns.push({ bin, args, opts, child }); setImmediate(() => child.emit('spawn')); return child; },
  });
  const io = memIo();
  const state = { conv: null };
  const exits = [];
  const lines = [];
  const spine = async ({ previousBuild = false, holdList = false } = {}) => {
    const pair = ipcPair();
    // A spine of the build before --strict-mcp-config: its spawns carry neither the flag nor the option.
    if (previousBuild) {
      const send = pair.spineSide.send;
      pair.spineSide.send = (m) => {
        if (m?.t !== 'cli:spawn') return send(m);
        const opened = { ...m.meta.opened };
        delete opened.strictMcpConfig;
        return send({ ...m, args: m.args.filter((a) => a !== '--strict-mcp-config'), meta: { ...m.meta, opened } });
      };
    }
    // The adoption listing (cli:list) leaves only when released: a turn can open its key before it.
    let releaseList = () => {};
    if (holdList) {
      const send = pair.spineSide.send;
      const released = new Promise((r) => { releaseList = r; });
      pair.spineSide.send = (m) => (m?.t === 'cli:list' ? released.then(() => send(m)) : send(m));
    }
    host.attach(pair.daemonSide);
    const { start, built } = fakeTransport();
    const app = await boot({
      readConfig: () => CONFIG(agent, cfg),
      startBridge: start,
      cliHost: connectCliHost(pair.spineSide, { [CLI_HOST_ENV]: '1' }),
      // The real warm session — and never a real claude: a spawn that did not come from the host is refused.
      makeSession: (o) => { if (!o.spawn) throw new Error('not hosted'); return createWarmCliSession({ ...o, cwd: undefined }); },
      probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => state.conv,
      writeState: async (s) => { state.conv = s; },
      io, ingest: false, tickMs: 0,
      spawn: () => ({ on(ev, cb) { if (ev === 'exit') cb(0); return this; } }),
      reapPort: () => 0,
      exit: (code) => exits.push(code),
      now: () => Date.UTC(2026, 9, 16, 14, 5),
      log: { line: (s) => lines.push(s) },
    });
    const say = (body, chatId = CHAT) => built[0].onIncoming(body, {
      chatId, chatName: NAMES[chatId], network: 'whatsapp', userId: 'u-1', senderName: 'An', authorized: true,
      msgKey: `m-${Math.random()}`, ...(chatId === SELF_DM ? {} : { atEStart: true, atEAnywhere: true }),
    });
    return { pair, app, spy: built[0], say, releaseList };
  };
  let conv = emptyState();
  for (const chat of [CHAT, CHAT2]) {
    conv = ensureContact(conv, 'whatsapp', chat, { pushedName: NAMES[chat], slugHint: NAMES[chat] }).state;
    const entry = conv.contacts.whatsapp[chat];
    entry.agents = { ...(entry.agents ?? {}), egpt: { ...(entry.agents?.egpt ?? {}), mode: 'on' } };
  }
  state.conv = conv;
  return { host, spawns, spine, exits, lines };
}
const finals = (spy) => spy.streams.flatMap((s) => s.finals);

describe('boot — the daemon holds the sessions across a spine restart', () => {
  it('the new spine adopts the live claude: a task that finished in between wakes the being, and the next turn runs on the same process', async () => {
    const d = daemon();
    const one = await d.spine();
    await one.say('e, bg: run the audit');
    await vi.waitFor(() => expect(finals(one.spy).some((f) => f.includes('bg: run the audit'))).toBe(true), { timeout: 5000 });
    expect(d.spawns).toHaveLength(1);
    const claude = d.spawns[0].child;

    one.app.stop();
    one.pair.drop();                                   // /upgrade: the spine goes, the daemon and claude stay
    claude.finishBg();                                 // …and the audit finishes while nobody listens

    const two = await d.spine();
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('the audit is done'))).toBe(true), { timeout: 5000 });
    expect(two.spy.streams[0].chatId).toBe(CHAT);

    await two.say('e, sigues ahí?');
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('echo:') && f.includes('sigues ahí?'))).toBe(true), { timeout: 5000 });
    expect(d.spawns).toHaveLength(1);                  // ← before: a second claude, --resume'd, and the audit's agent dead
    expect(claude.killed).toBe(false);
    expect(d.lines.some((l) => /\[cli-host\] adopted egpt:ccode:whatsapp:/.test(l))).toBe(true);
    two.app.stop();
  });

  it('step C no longer holds a SPINE restart for background work the daemon keeps: /restart leaves at once', async () => {
    const d = daemon({ agent: { name: 'E' } });
    const one = await d.spine();
    await one.say('e, bg: run the audit');
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(1), { timeout: 5000 });
    expect(one.app.pool.background(one.app.pool.stats().keys[0])).toHaveLength(1);
    await one.say('/e restart', SELF_DM);
    await vi.waitFor(() => expect(d.exits).toEqual([43]), { timeout: 5000 });
    expect(d.lines.some((l) => l.includes('drain: waiting for'))).toBe(false);
    expect(d.spawns[0].child.killed).toBe(false);
    expect(one.spy.sent.map((m) => m.text)).toContainEqual(expect.stringMatching(/^↻ \/restart… \(pid \d+\) · background work carries on: E — audit/));
    one.app.stop();
  });

  // kg 2026-12-02 22:25-22:28: wren's own turn on a finished agent queued /restart, the spine left at once, and
  // the report that turn wrote next ("The acks are in…") never reached the chat.
  it('the CLI\'s own turn on a finished task, cut by a /restart, still reaches the chat once', async () => {
    const d = daemon();
    const one = await d.spine();
    await one.say('e, bg: run the audit');
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(1), { timeout: 5000 });
    const claude = d.spawns[0].child;
    const out = (ev) => claude.stdout.emit('data', `${JSON.stringify({ session_id: 'sess-1', ...ev })}\n`);
    out({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed' });
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    out({ type: 'system', subtype: 'init', model: claude.model });
    out({ type: 'user', isReplay: true, origin: { kind: 'task-notification' }, message: { role: 'user', content: [{ type: 'text', text: '<task-notification>' }] } });
    await vi.waitFor(() => expect(d.lines.some((l) => l.includes('the CLI answers on its own'))).toBe(true), { timeout: 5000 });
    await one.say('/e restart', SELF_DM);
    await vi.waitFor(() => expect(d.exits).toEqual([43]), { timeout: 5000 });
    one.app.stop();
    one.pair.drop();
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'the audit is done' } } });
    out({ type: 'result', subtype: 'success', result: 'the audit is done', origin: { kind: 'task-notification' } });

    const two = await d.spine();
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('the audit is done'))).toBe(true), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(two.spy.streams.filter((s) => s.finals.some((f) => f.includes('the audit is done'))).map((s) => s.chatId)).toEqual([CHAT]);
    two.app.stop();
  });

  // The spine's own session is in the daemon's listing too: it was ended as a held one whose key is "already open".
  it('a session the spine itself opened before its adoption listing came back is not ended', async () => {
    const d = daemon();
    const one = await d.spine({ holdList: true });
    await one.say('e, hola');
    await vi.waitFor(() => expect(finals(one.spy).some((f) => f.includes('echo:'))).toBe(true), { timeout: 5000 });
    one.releaseList();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));   // the listing, its reply, and any kill
    await one.say('e, sigues ahí?');
    await vi.waitFor(() => expect(finals(one.spy).some((f) => f.includes('sigues ahí?'))).toBe(true), { timeout: 5000 });
    expect(d.spawns).toHaveLength(1);
    expect(d.spawns[0].child.killed).toBe(false);
    expect(d.lines.some((l) => l.includes('[cli-host] ending held'))).toBe(false);
    one.app.stop();
  });

  it('a line taken while the held sessions are being adopted waits, and runs on the adopted claude', async () => {
    const d = daemon();
    const one = await d.spine();
    await one.say('e, hola');
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(1), { timeout: 5000 });
    one.app.stop();
    one.pair.drop();

    const two = await d.spine({ holdList: true });
    const said = two.say('e, sigues ahí?');
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(two.spy.streams).toHaveLength(0);
    two.releaseList();
    await said;
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('sigues ahí?'))).toBe(true), { timeout: 5000 });
    expect(d.spawns).toHaveLength(1);
    expect(d.spawns[0].child.killed).toBe(false);
    two.app.stop();
  });

  it('a turn still running when the spine restarts shows at work again in the app\'s door, until its reply', async () => {
    const port = await freeSafeHttpPort();
    const d = daemon({ agent: { name: 'E' }, cfg: { limbs: { app: { port, public_url: 'https://kg.example/app' } } } });
    const base = `http://127.0.0.1:${port}/app/`;
    let token;
    const call = (method, path, body) => fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const one = await d.spine();
    token = (await (await call('POST', 'pair', { code: one.app.appDevices.issue('pixel').code, device: 'Pixel 8' })).json()).token;
    await one.say('e, hola');
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(1), { timeout: 5000 });
    const id = encodeURIComponent((await (await call('POST', 'chats', { being: 'e', conversation: `whatsapp/${CHAT}` })).json()).id);
    const rows = async () => (await (await call('GET', `chats/${id}/messages?since=0`)).json()).messages.filter((m) => m.from === 'e').map((m) => [m.text.slice(0, 5), !!m.working]);
    const claude = d.spawns[0].child;
    claude.holdNext = true;
    one.say('e, piensa');
    await vi.waitFor(() => expect(claude.held).toBeTruthy(), { timeout: 5000 });
    await vi.waitFor(async () => expect((await rows()).at(-1)).toEqual(['⏳ Thi', true]), { timeout: 5000 });
    one.app.stop();
    one.pair.drop();

    const two = await d.spine();
    await vi.waitFor(async () => expect((await rows()).filter(([, working]) => working)).toHaveLength(1), { timeout: 5000 });
    claude.release();
    await vi.waitFor(async () => expect(await rows()).toEqual([['echo:', false], ['echo:', false]]), { timeout: 5000 });
    two.app.stop();
  });

  // kg 2026-12-16: wren's task spawned in one chat reported in the chat the thread last ran (a split), after a restart.
  it('one thread across chats: a task finishing after the restart reports to the chat that spawned it, not where the thread last ran', async () => {
    const d = daemon({ agent: { scope: 'agent/egpt' } });
    const one = await d.spine();
    await one.say('e, bg: run the audit');
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(1), { timeout: 5000 });
    await one.say('e, hola', CHAT2);
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(2), { timeout: 5000 });
    expect(d.spawns).toHaveLength(1);
    await one.say('/e restart', SELF_DM);
    await vi.waitFor(() => expect(d.exits).toEqual([43]), { timeout: 5000 });
    one.app.stop();
    one.pair.drop();
    d.spawns[0].child.finishBg();

    const two = await d.spine();
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('the audit is done'))).toBe(true), { timeout: 5000 });
    expect(two.spy.streams.filter((s) => s.finals.some((f) => f.includes('the audit is done'))).map((s) => s.chatId)).toEqual([CHAT]);
    two.app.stop();
  });
});

describe('boot — a held session spawned before --strict-mcp-config (deploy of 2026-10-26)', () => {
  it('idle: adopted, then reopened by resume WITH the flag on the being\'s next turn', async () => {
    const d = daemon();
    const one = await d.spine({ previousBuild: true });
    await one.say('e, hola');
    await vi.waitFor(() => expect(finals(one.spy).some((f) => f.includes('echo:'))).toBe(true), { timeout: 5000 });
    expect(d.spawns[0].args).not.toContain('--strict-mcp-config');
    one.app.stop();
    one.pair.drop();

    const two = await d.spine();
    await vi.waitFor(() => expect(d.lines.some((l) => l.includes('[cli-host] adopted'))).toBe(true), { timeout: 5000 });
    await two.say('e, sigues?');
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('sigues?'))).toBe(true), { timeout: 5000 });
    expect(d.spawns[0].child.killed).toBe(true);
    expect(d.spawns).toHaveLength(2);
    expect(d.spawns[1].args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--resume', 'sess-1']));
    expect(d.spawns[1].child.lines.at(-1)).toMatch(/sigues\?/);
    expect(d.lines.some((l) => /configuration changed: strictMcpConfig/.test(l))).toBe(true);
    two.app.stop();
  });

  it('background work running: the old process keeps serving until it ends, then the next turn reopens', async () => {
    const d = daemon();
    const one = await d.spine({ previousBuild: true });
    await one.say('e, bg: run the audit');
    await vi.waitFor(() => expect(finals(one.spy)).toHaveLength(1), { timeout: 5000 });
    one.app.stop();
    one.pair.drop();

    const two = await d.spine();
    await vi.waitFor(() => expect(d.lines.some((l) => l.includes('[cli-host] adopted'))).toBe(true), { timeout: 5000 });
    await two.say('e, sigues?');
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('sigues?'))).toBe(true), { timeout: 5000 });
    expect(d.spawns).toHaveLength(1);
    expect(d.spawns[0].child.killed).toBe(false);
    expect(d.lines.some((l) => /strictMcpConfig\) — reopen deferred: 1 background task/.test(l))).toBe(true);

    d.spawns[0].child.finishBg();
    await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('the audit is done'))).toBe(true), { timeout: 5000 });   // the CLI's own answer, sent
    await two.say('e, otra vez');                      // the next turn reopens
    await vi.waitFor(() => expect(d.spawns).toHaveLength(2), { timeout: 5000 });
    expect(d.spawns[0].child.killed).toBe(true);
    expect(d.spawns[1].args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--resume', 'sess-1']));
    two.app.stop();
  });
});

describe('boot — a held session whose process is gone is not adopted', () => {
  // 7101: odd, so never a live Windows pid — the ESRCH tasklist fallback agrees.
  for (const [code, adopted] of [['ESRCH', false], ['EPERM', true]]) {
    it(`${code}: ${adopted ? 'another account\'s process is alive — adopted' : 'dropped once, the next turn spawns fresh on --resume of the same thread'}`, async () => {
      const d = daemon();
      const one = await d.spine();
      await one.say('e, hola');
      await vi.waitFor(() => expect(finals(one.spy).some((f) => f.includes('echo:'))).toBe(true), { timeout: 5000 });
      one.app.stop();
      one.pair.drop();
      d.spawns[0].child.pid = 7101;
      probe.set(7101, code);
      try {
        const two = await d.spine();
        await vi.waitFor(() => expect(d.lines.some((l) => /\[cli-host\] (adopted|dropping held)/.test(l))).toBe(true), { timeout: 5000 });
        await two.say('e, sigues?');
        await vi.waitFor(() => expect(finals(two.spy).some((f) => f.includes('sigues?'))).toBe(true), { timeout: 5000 });
        expect(d.lines.filter((l) => l.includes('[cli-host] dropping held')).length).toBe(adopted ? 0 : 1);
        expect(d.lines.some((l) => l.includes('[cli-host] adopted'))).toBe(adopted);
        expect(d.spawns).toHaveLength(adopted ? 1 : 2);
        if (!adopted) expect(d.spawns[1].args).toEqual(expect.arrayContaining(['--resume', 'sess-1']));
        two.app.stop();
      } finally { probe.delete(7101); }
    });
  }
});
