// box-sudo.test.mjs — BOX SUDO (operator 2026-12-08): a boxed being borrows another conversation's box for
// one command. Locks: the authorization table (allowed / not in list / not boxed / unknown folder / off /
// not Linux), the launcher argv built for the TARGET box (its grants, NO oauth token, NO being-link
// secret, no -SetEnv at all), the output cap and timeout, the being link's routing, and the client's
// `box run <folder> -- cmd` parsing and exit code. Nothing here runs sudo or egpt-box: spawn is injected.
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createBoxSudo, commandName, killBoxTree, matchBoxSudo, entityOfFolder, normalizeBoxPath, BOX_RUN_OUTPUT_CAP, BOX_RUN_TIMEOUT_MS } from '../src/spine/box-sudo.mjs';
import { spawnBoxedCommand } from '../src/sandbox-cli-session.mjs';
import { createBeingLink } from '../src/spine/being-link.mjs';
import { askSpine, parseBoxRun } from '../src/tools/ask-spine.mjs';
import { askFrame, parseAskFrame, askResultFrame, SPINE_PORT_ENV, BEING_TOKEN_ENV } from '../src/shell/being.mjs';
import { challengeFrame } from '../src/shell/auth.mjs';

const ASKER = { being: 'ed', surface: 'telegram', slug: 'side-room', boxed: true };
const TARGET = '/data/conversations/telegram/team-room';

// A fake child: emits what the test says, then closes.
function fakeChild({ chunks = [], code = 0, hang = false } = {}) {
  const p = new EventEmitter();
  p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = { end() {} };
  p.killed = [];
  p.kill = (sig) => { p.killed.push(sig); if (sig === 'SIGKILL') p.emit('close', null, sig); return true; };
  if (!hang) {
    setImmediate(() => {
      for (const [stream, text] of chunks) p[stream].write(text);
      setImmediate(() => p.emit('close', code, null));
    });
  }
  return p;
}

function make({ list = [TARGET], sandboxed = true, platform = 'linux', child = fakeChild({ chunks: [['stdout', 'hi\n']] }), targetOf, timeoutMs, outputCap } = {}) {
  const logs = [], notes = [], spawned = [];
  const sudo = createBoxSudo({
    boxSudoOf: async () => ({ list, sandboxed }),
    targetOf: targetOf ?? (async (folder) => ({ folder, writable: [`${folder}/shared`], readOnly: ['/data/ro'], readMounts: [{ name: 'repos', path: '/data/repos' }] })),
    spawnBox: (o) => { spawned.push(o); return child; },
    onLog: (m) => logs.push(m), notify: (m) => notes.push(m), platform, timeoutMs, outputCap,
  });
  return { sudo, logs, notes, spawned };
}

describe('matching the box_sudo list', () => {
  it('matches a basename or the full path, exactly', () => {
    expect(matchBoxSudo([TARGET], 'team-room')).toEqual({ path: TARGET });
    expect(matchBoxSudo([TARGET], TARGET)).toEqual({ path: TARGET });
    expect(matchBoxSudo([`${TARGET}/`], TARGET)).toEqual({ path: TARGET });
    expect(matchBoxSudo([TARGET], 'team')).toHaveProperty('reason');
    expect(matchBoxSudo([TARGET], '/data/conversations/telegram/other')).toHaveProperty('reason');
    expect(matchBoxSudo([TARGET], '../team-room')).toHaveProperty('reason');
  });
  it('refuses an ambiguous basename and an empty list', () => {
    expect(matchBoxSudo(['/a/x', '/b/x'], 'x').reason).toMatch(/more than one/);
    expect(matchBoxSudo([], 'x').reason).toMatch(/not configured/);
    expect(matchBoxSudo(undefined, 'x').reason).toMatch(/not configured/);
  });
  it('reads msys keys like allowed_paths does', () => {
    expect(normalizeBoxPath('/c/Users/x/room')).toBe('C:/Users/x/room');
  });
  it('maps a folder to its conversation address, nothing outside the three roots', () => {
    const roots = { conversationsRoot: '/h/conversations', roomsRoot: '/h/rooms', agentsRoot: '/h/agents' };
    expect(entityOfFolder('/h/conversations/telegram/team-room', roots)).toBe('telegram/team-room');
    expect(entityOfFolder('/h/rooms/lab', roots)).toBe('room/lab');
    expect(entityOfFolder('/h/agents/ed', roots)).toBe('agent/ed');
    expect(entityOfFolder('/h/conversations/telegram', roots)).toBeNull();
    expect(entityOfFolder('/h/conversations/telegram/team-room/.ssh', roots)).toBeNull();
    expect(entityOfFolder('/etc', roots)).toBeNull();
  });
});

describe('authorization', () => {
  it('runs for a listed folder and audits it', async () => {
    const { sudo, logs, notes, spawned } = make();
    const r = await sudo.run(ASKER, { folder: 'team-room', command: 'echo hi' });
    expect(r).toMatchObject({ ok: true, data: { code: 0, output: 'hi\n', truncated: false } });
    expect(spawned).toHaveLength(1);
    expect(spawned[0].targetFolder).toBe(TARGET);
    expect(logs.at(-1)).toMatch(/ed \(telegram\/side-room\).*team-room.*"echo".*exit 0/);
    expect(logs.at(-1)).not.toMatch(/echo hi/);
    expect(notes).toHaveLength(1);
  });
  it('carries a nonzero exit code', async () => {
    const { sudo } = make({ child: fakeChild({ chunks: [['stderr', 'boom\n']], code: 3 }) });
    expect(await sudo.run(ASKER, { folder: 'team-room', command: 'false' })).toMatchObject({ ok: true, data: { code: 3, output: 'boom\n' } });
  });
  it.each([
    ['not in the list', { list: ['/data/conversations/telegram/elsewhere'] }, 'team-room', 'not-allowed'],
    ['feature off (empty list)', { list: [] }, 'team-room', 'not-allowed'],
    ['not sandboxed', { sandboxed: false }, 'team-room', 'not-boxed'],
    ['not linux', { platform: 'win32' }, 'team-room', 'unsupported'],
    ['unknown folder', { targetOf: async () => { throw new Error('that path is not a conversation folder of this node'); } }, 'team-room', 'unknown-folder'],
  ])('refuses: %s', async (_n, opts, folder, reason) => {
    const { sudo, logs, notes, spawned } = make(opts);
    const r = await sudo.run(ASKER, { folder, command: 'id' });
    expect(r).toMatchObject({ ok: false, reason });
    expect(spawned).toHaveLength(0);
    expect(logs.at(-1)).toMatch(/REFUSED/);
    expect(notes).toHaveLength(1);
  });
  it('refuses an unboxed link session and a missing command or folder', async () => {
    const { sudo, spawned } = make();
    expect(await sudo.run({ ...ASKER, boxed: false }, { folder: 'team-room', command: 'id' })).toMatchObject({ ok: false, reason: 'not-boxed' });
    expect(await sudo.run(ASKER, { folder: 'team-room', command: '  ' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(await sudo.run(ASKER, { folder: '', command: 'id' })).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(spawned).toHaveLength(0);
  });
  it('reports a launcher that cannot start', async () => {
    const sudo = createBoxSudo({ boxSudoOf: async () => ({ list: [TARGET], sandboxed: true }), targetOf: async (f) => ({ folder: f }), spawnBox: () => { throw new Error('no box here'); }, platform: 'linux' });
    expect(await sudo.run(ASKER, { folder: 'team-room', command: 'id' })).toMatchObject({ ok: false, reason: 'launch-failed' });
  });
});

describe('output cap and timeout', () => {
  it('has no limits by default: all the output comes back, nothing is truncated', async () => {
    expect(BOX_RUN_OUTPUT_CAP).toBeNull();
    expect(BOX_RUN_TIMEOUT_MS).toBeNull();
    const big = 'x'.repeat(256 * 1024);
    const { sudo } = make({ child: fakeChild({ chunks: [['stdout', big]] }) });
    const r = await sudo.run(ASKER, { folder: 'team-room', command: 'yes' });
    expect(r.data.output).toHaveLength(big.length);
    expect(r.data.truncated).toBe(false);
  });
  it('caps the output when a cap is set, and says so', async () => {
    const cap = 1024;
    const big = 'x'.repeat(cap + 500);
    const { sudo, logs } = make({ child: fakeChild({ chunks: [['stdout', big]] }), outputCap: cap });
    const r = await sudo.run(ASKER, { folder: 'team-room', command: 'yes' });
    expect(r.data.output).toHaveLength(cap);
    expect(r.data.truncated).toBe(true);
    expect(logs.at(-1)).toMatch(/truncated/);
  });
  it('kills a command past the timeout when one is set', async () => {
    const child = fakeChild({ hang: true });
    const { sudo } = make({ child, timeoutMs: 20 });
    const r = await sudo.run(ASKER, { folder: 'team-room', command: 'sleep 99' });
    expect(r).toMatchObject({ ok: false, reason: 'timeout' });
    expect(child.killed[0]).toBe('SIGTERM');
  });
});

describe('logging, tree kill and limits', () => {
  it('logs the command name only, never arguments', async () => {
    expect(commandName('TOKEN=abc /opt/tools/trello.sh list --key s3cret')).toBe('trello.sh');
    expect(commandName('  ls -la')).toBe('ls');
    const { sudo, logs, notes } = make();
    await sudo.run(ASKER, { folder: 'team-room', command: './bin/deploy --token s3cret' });
    for (const l of [...logs, ...notes]) expect(l).not.toMatch(/s3cret|--token/);
    expect(notes[0]).toMatch(/"deploy"/);
  });
  it('kills the whole tree: taskkill /T on Windows, the process group elsewhere', () => {
    const runs = [], kills = [];
    killBoxTree({ pid: 42 }, 'SIGTERM', { platform: 'win32', run: (...a) => runs.push(a), kill: (...a) => kills.push(a) });
    expect(runs[0].slice(0, 2)).toEqual(['taskkill', ['/PID', '42', '/T', '/F']]);
    expect(kills).toEqual([]);
    killBoxTree({ pid: 42 }, 'SIGKILL', { platform: 'linux', run: (...a) => runs.push(a), kill: (...a) => kills.push(a) });
    expect(kills).toEqual([[-42, 'SIGKILL']]);
  });
  it('a configured timeout goes through the tree kill', async () => {
    const child = fakeChild({ hang: true });
    const killed = [];
    const sudo = createBoxSudo({ boxSudoOf: async () => ({ list: [TARGET], sandboxed: true }), targetOf: async (f) => ({ folder: f }), spawnBox: () => child, platform: 'linux', limitsOf: () => ({ timeoutMs: 20 }), killTree: (p, sig) => { killed.push([p, sig]); } });
    const r = await Promise.race([sudo.run(ASKER, { folder: 'team-room', command: 'sleep 99' }), new Promise((res) => setTimeout(() => res('hung'), 8000))]);
    expect(r).toMatchObject({ reason: 'timeout' });
    expect(killed[0]).toEqual([child, 'SIGTERM']);
  });
  it('max_parallel refuses the extra run; unset allows any number', async () => {
    const mk = (limits) => createBoxSudo({ boxSudoOf: async () => ({ list: [TARGET], sandboxed: true }), targetOf: async (f) => ({ folder: f }), spawnBox: () => fakeChild({ chunks: [['stdout', 'x']] }), platform: 'linux', limitsOf: () => limits });
    const one = mk({ maxParallel: 1 });
    const [a, b] = await Promise.all([one.run(ASKER, { folder: 'team-room', command: 'a' }), one.run(ASKER, { folder: 'team-room', command: 'b' })]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => !r.ok).reason).toBe('busy');
    const many = mk({});
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => many.run(ASKER, { folder: 'team-room', command: 'a' })));
    expect(rs.every((r) => r.ok)).toBe(true);
  });
});

describe('the launcher argv for the target box', () => {
  it('uses the target folder and grants, and passes no credential', () => {
    const calls = [];
    spawnBoxedCommand({
      targetFolder: TARGET, command: 'echo $HOME', sharePaths: [`${TARGET}/shared`], sharePathsReadOnly: ['/data/ro'],
      readMounts: [{ name: 'repos', path: '/data/repos' }], login: true, inline: true, env: { PATH: '/usr/bin' },
      platform: 'linux', boxLauncher: process.execPath,
      spawn: (cmd, argv, opts) => { calls.push({ cmd, argv, opts }); return fakeChild({}); },
    });
    const [{ cmd, argv, opts }] = calls;
    expect(cmd).toBe('sudo');
    expect(argv.slice(0, 3)).toEqual(['-n', process.execPath, '-TargetFolder']);
    expect(argv[argv.indexOf('-TargetFolder') + 1]).toBe(TARGET);
    expect(JSON.parse(argv[argv.indexOf('-SharePath') + 1])).toEqual([`${TARGET}/shared`]);
    expect(JSON.parse(argv[argv.indexOf('-SharePathReadOnly') + 1])).toEqual(['/data/ro']);
    expect(JSON.parse(argv[argv.indexOf('-ReadMounts') + 1])).toEqual(['repos=/data/repos']);
    expect(argv[argv.indexOf('-InnerBin') + 1]).toBe('/bin/bash');
    expect(JSON.parse(argv[argv.indexOf('-InnerArgs') + 1])).toEqual(['-lc', 'echo $HOME']);
    expect(argv).not.toContain('-SetEnv');
    expect(JSON.stringify(argv)).not.toMatch(/OAUTH|EGPT_BEING_TOKEN/);
    expect(opts.env).toEqual({ PATH: '/usr/bin' });
    expect(opts.cwd).toBe(TARGET);
  });
  it('a long command stays inline for box sudo; a beat is unchanged', () => {
    const long = 'echo ' + 'a'.repeat(2000);
    const run = (extra) => { const c = []; spawnBoxedCommand({ targetFolder: TARGET, command: long, commandFile: 'x.sh', writeFile: () => {}, platform: 'linux', boxLauncher: process.execPath, spawn: (a, b) => { c.push(b); return fakeChild({}); }, ...extra }); return JSON.parse(c[0][c[0].indexOf('-InnerArgs') + 1]); };
    expect(run({})).toEqual(['x.sh']);
    expect(run({ inline: true, login: true })).toEqual(['-lc', long]);
  });
  it('the real wiring (createBoxSudo + spawnBoxedCommand) never sets -SetEnv', async () => {
    const seen = [];
    const sudo = createBoxSudo({
      boxSudoOf: async () => ({ list: [TARGET], sandboxed: true }), targetOf: async (f) => ({ folder: f, writable: [], readOnly: [] }),
      spawnBox: (o) => spawnBoxedCommand({ ...o, boxLauncher: process.execPath, spawn: (_c, argv) => { seen.push(argv); return fakeChild({}); } }), platform: 'linux',
    });
    expect((await sudo.run(ASKER, { folder: 'team-room', command: 'id' })).ok).toBe(true);
    expect(seen[0]).not.toContain('-SetEnv');
  });
});

describe('the being link', () => {
  const link = (boxRun) => createBeingLink({ port: 1, startBrowser: async () => ({ ok: true }), boxRun });
  it('hands the asking identity from the session, not the frame, and returns data', async () => {
    const got = [];
    const l = link(async (who, a) => { got.push({ who, a }); return { ok: true, detail: 'exit 0', data: { code: 0, output: 'x', truncated: false } }; });
    const frame = parseAskFrame(askFrame({ ask: 'box', action: 'run', args: { folder: 'team-room', command: 'id' } }));
    const r = await l.ask(ASKER, frame);
    expect(got[0]).toEqual({ who: ASKER, a: { folder: 'team-room', command: 'id' } });
    expect(r.data.output).toBe('x');
  });
  it('is refused when unwired, and other asks still refuse args', async () => {
    expect(await link(null).ask(ASKER, parseAskFrame(askFrame({ ask: 'box', action: 'run', args: { folder: 'a', command: 'b' } })))).toMatchObject({ ok: false, reason: 'unknown' });
    const l = link(async () => ({ ok: true }));
    expect(await l.ask(ASKER, parseAskFrame(askFrame({ ask: 'browser', action: 'start', args: { x: 1 } })))).toMatchObject({ ok: false, reason: 'bad-request' });
  });
});

describe('the client', () => {
  it('parses box run <folder> -- <command line>', () => {
    expect(parseBoxRun(['team-room', '--', 'ls', '-la'])).toEqual({ folder: 'team-room', command: 'ls -la' });
    expect(parseBoxRun(['team-room', '--', '.tools/trello list --x'])).toEqual({ folder: 'team-room', command: '.tools/trello list --x' });
    expect(parseBoxRun(['team-room', 'ls'])).toBeNull();
    expect(parseBoxRun(['team-room', '--'])).toBeNull();
    expect(parseBoxRun(['--', 'ls'])).toBeNull();
    expect(parseBoxRun([])).toBeNull();
  });
  // A fake WebSocket that plays the spine: challenge, then answers the request frame.
  function fakeWs(answer) {
    return class {
      constructor() { this.h = {}; this.sent = []; setImmediate(() => { this.fire('open'); this.fire('message', { data: challengeFrame('n') }); }); }
      addEventListener(ev, cb) { (this.h[ev] ||= []).push(cb); }
      removeEventListener() {}
      fire(ev, a) { for (const cb of this.h[ev] || []) cb(a); }
      send(t) { this.sent.push(t); const f = JSON.parse(t); if (f.ask) { FakeSeen.push(f); setImmediate(() => this.fire('message', { data: askResultFrame(answer) })); } }
      close() {}
    };
  }
  const FakeSeen = [];
  const env = { [SPINE_PORT_ENV]: '1234', [BEING_TOKEN_ENV]: 's3cret' };
  it('prints the output and exits with the command\'s code', async () => {
    const r = await askSpine({ argv: ['box', 'run', 'team-room', '--', 'false'], env, WebSocket: fakeWs({ ok: true, detail: 'exit 3', data: { code: 3, output: 'out\n', truncated: true } }) });
    expect(r.code).toBe(3);
    expect(r.out).toBe(true);
    expect(r.line).toMatch(/^out\n\[ask-spine: output truncated/);
    expect(FakeSeen.at(-1)).toEqual({ ask: 'box', action: 'run', args: { folder: 'team-room', command: 'false' } });
  });
  it('exits 1 on a refusal, and without a round trip on bad usage', async () => {
    const r = await askSpine({ argv: ['box', 'run', 'nope', '--', 'id'], env, WebSocket: fakeWs({ ok: false, reason: 'not-allowed', detail: 'no' }) });
    expect(r.code).toBe(1);
    expect(r.line).toMatch(/REFUSED \(not-allowed\)/);
    const bad = await askSpine({ argv: ['box', 'run', 'x'], env });
    expect(bad.code).toBe(1);
    expect(bad.line).toMatch(/usage/);
  });
});
