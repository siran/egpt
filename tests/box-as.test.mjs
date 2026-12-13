// box-as.test.mjs - BOX AS (operator 2026-12-08, builds on #130 by Leo): a boxed being's box launches with another
// conversation's identity. Locks: config parsing and path matching, the refusal table (off / not Linux / own folder /
// unknown or unboxed target / list or relative value), the launch argv (-AsFolder, A's grants joined to the being's
// own, no extra env), the audit line, and that nothing here ever runs sudo or egpt-box (spawn is injected).
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeBoxPath, parseBoxAs, resolveBoxAs, boxAsAudit, entityOfFolder } from '../src/spine/box-as.mjs';
import { createSandboxCliSession } from '../src/sandbox-cli-session.mjs';
import { createBrainPool } from '../src/spine/brainpool.mjs';
import { createBrains } from '../src/spine/brains.mjs';
import { createContacts } from '../src/spine/contacts.mjs';
import { emptyState, ensureContact, patchBeing } from '../src/conversations-state.mjs';
import { setRoomNode } from '../src/room-core.mjs';
setRoomNode('kg');   // this node's file names (boot sets it from node_name)

const A = '/home/egpt/.egpt/conversations/telegram/team-room';
const B = '/home/egpt/.egpt/conversations/telegram/board';

describe('parsing box_as', () => {
  it('normalises like the allowed_paths keys, the same on every OS', () => {
    expect(normalizeBoxPath(`${A}/`)).toBe(A);
    expect(normalizeBoxPath(`  ${A}//  `)).toBe(A);
    expect(normalizeBoxPath('/c/Users/x/room')).toBe('C:/Users/x/room');
    expect(normalizeBoxPath('C:\\Users\\x\\room\\')).toBe('C:/Users/x/room');
    expect(normalizeBoxPath('/home/egpt/./x/../y')).toBe('/home/egpt/y');
  });
  it('is off when unset or empty, one path when a string, a reason otherwise', () => {
    expect(parseBoxAs(undefined)).toBeNull();
    expect(parseBoxAs(null)).toBeNull();
    expect(parseBoxAs('')).toBeNull();
    expect(parseBoxAs(`${A}/`)).toEqual({ path: A });
    expect(parseBoxAs([A]).reason).toMatch(/one conversation folder/);
    expect(parseBoxAs({ path: A }).reason).toMatch(/one conversation folder/);
    expect(parseBoxAs('team-room').reason).toMatch(/not an absolute path/);
    expect(parseBoxAs('../team-room').reason).toMatch(/not an absolute path/);
    expect(parseBoxAs(`${A}/../..`)).toEqual({ path: '/home/egpt/.egpt/conversations' });   // normalised, then refused as no conversation by the target check
  });
  it('maps a folder to its conversation, and nothing outside the three roots', () => {
    const roots = { conversationsRoot: '/h/.egpt/conversations', roomsRoot: '/h/.egpt/rooms', agentsRoot: '/h/.egpt/agents' };
    expect(entityOfFolder('/h/.egpt/conversations/telegram/x', roots)).toBe('telegram/x');
    expect(entityOfFolder('/h/.egpt/rooms/lab', roots)).toBe('room/lab');
    expect(entityOfFolder('/h/.egpt/agents/lark', roots)).toBe('agent/lark');
    expect(entityOfFolder('/h/.egpt/conversations/telegram', roots)).toBeNull();
    expect(entityOfFolder('/h/.egpt/conversations/telegram/x/desktop', roots)).toBeNull();
    expect(entityOfFolder('/h/.egpt/config', roots)).toBeNull();
  });
});

describe('resolving the borrowed identity', () => {
  const target = async (folder) => ({ folder, writable: [`${folder}/shared`, '/data/rw'], readOnly: ['/data/ro'], readMounts: [{ name: 'repos', path: '/srv/repos' }] });
  const run = (o = {}) => { const logs = []; return resolveBoxAs({ value: A, selfFolder: B, targetOf: target, platform: 'linux', onLog: (l) => logs.push(l), ...o }).then((r) => ({ r, logs })); };

  it('hands over A\'s folder and grants', async () => {
    const { r, logs } = await run();
    expect(r).toEqual({ folder: A, writable: [`${A}/shared`, '/data/rw'], readOnly: ['/data/ro'], readMounts: [{ name: 'repos', path: '/srv/repos' }] });
    expect(logs).toEqual([]);
  });
  it('off: nothing is asked and nothing is logged', async () => {
    let asked = 0;
    const { r, logs } = await run({ value: undefined, targetOf: async () => { asked++; } });
    expect(r).toBeNull(); expect(asked).toBe(0); expect(logs).toEqual([]);
  });
  for (const platform of ['win32', 'darwin']) {
    it(`${platform}: ignored with a log line, the target is not even looked up`, async () => {
      let asked = 0;
      const { r, logs } = await run({ platform, targetOf: async () => { asked++; } });
      expect(r).toBeNull(); expect(asked).toBe(0);
      expect(logs).toEqual([expect.stringMatching(/ignored - Linux only/)]);
    });
  }
  it('A == B is refused', async () => {
    const { r, logs } = await run({ value: `${B}/` });
    expect(r).toBeNull(); expect(logs[0]).toMatch(/REFUSED.*own conversation/);
  });
  it('an unknown or unboxed A (the target check throws) is refused with its reason', async () => {
    const { r, logs } = await run({ targetOf: async () => { throw new Error('conversation telegram/team-room has a resident that is not boxed'); } });
    expect(r).toBeNull(); expect(logs[0]).toMatch(/REFUSED \(conversation telegram\/team-room has a resident that is not boxed\)/);
  });
  it('a list, a relative value or a folder the target check answers for another path is refused', async () => {
    expect((await run({ value: [A] })).r).toBeNull();
    expect((await run({ value: 'team-room' })).r).toBeNull();
    expect((await run({ targetOf: async () => ({ folder: '/elsewhere' }) })).r).toBeNull();
  });
  it('audit line: being, chat and A\'s folder; there is no command to name', () => {
    expect(boxAsAudit({ being: 'ed', surface: 'telegram', chatId: '-100board', folder: A })).toBe(`box_as: ed (telegram/-100board) launches its box as ${A}`);
  });
});

describe('the launch argv', () => {
  const STORE = mkdtempSync(join(tmpdir(), 'egpt-box-as-'));
  const BOX = join(STORE, 'egpt-box');
  writeFileSync(BOX, '');
  const ROOM = join(STORE, 'board');
  mkdirSync(ROOM);
  async function argvFor(platform, extra = {}) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const p = new EventEmitter();
      p.stdout = new EventEmitter(); p.stdout.setEncoding = () => {};
      p.stderr = new EventEmitter(); p.stderr.setEncoding = () => {};
      p.kill = () => {};
      p.stdin = { write: () => setImmediate(() => { p.stdout.emit('data', `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' })}\n`); p.stdout.emit('data', `${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', session_id: 's' })}\n`); }), end() {} };
      return p;
    };
    const s = createSandboxCliSession({ spawn, cwd: ROOM, platform, boxLauncher: BOX, sandboxOauthToken: 'tok', jsonlStoreRoot: STORE, sessionId: 'thread-1', gitBashCandidates: [], sandboxSharePaths: ['/b/rw'], sandboxSharePathsReadOnly: ['/b/ro'], ...extra });
    await s.turn('hi');
    s.close();
    return calls[0];
  }
  const flag = (args, name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };

  it('linux: -AsFolder names A, B stays the -TargetFolder (cwd), grants are the ones handed in, the audit fires once per spawn', async () => {
    let audits = 0;
    const { bin, args, opts } = await argvFor('linux', { sandboxAs: A, onBoxAs: () => { audits++; }, sandboxSharePaths: ['/b/rw', '/a/rw'], sandboxSharePathsReadOnly: ['/a/ro'] });
    expect(bin).toBe('sudo');
    expect(args.slice(0, 2)).toEqual(['-n', BOX]);
    expect(flag(args, '-AsFolder')).toBe(A);
    expect(flag(args, '-TargetFolder')).toBe(ROOM);
    expect(opts.cwd).toBe(ROOM);
    expect(JSON.parse(flag(args, '-SharePath'))).toEqual(['/b/rw', '/a/rw', join(STORE, 'thread-1')]);   // the thread store stays granted
    expect(JSON.parse(flag(args, '-SharePathReadOnly'))).toEqual(['/a/ro']);
    expect(audits).toBe(1);
  });
  it('linux: nothing else changes - the env is exactly what the same box gets without box_as, and A\'s folder is not in it', async () => {
    const plain = await argvFor('linux', { sandboxAs: '' });
    const as = await argvFor('linux', { sandboxAs: A });
    const strip = (args) => args.filter((a, i) => a !== '-AsFolder' && args[i - 1] !== '-AsFolder');
    expect(strip(as.args)).toEqual(plain.args);
    expect(flag(plain.args, '-AsFolder')).toBeUndefined();
    expect(flag(as.args, '-SetEnv')).toBe(flag(plain.args, '-SetEnv'));
    expect(flag(as.args, '-SetEnv')).not.toContain(A);
  });
  it('win32: never gets -AsFolder, and says so', async () => {
    const logs = [];
    const { args } = await argvFor('win32', { sandboxAs: A, onLog: (l) => logs.push(String(l)), gitBashCandidates: [BOX] });
    expect(args).not.toContain('-AsFolder');
    expect(logs.some((l) => /box_as: ignored - Linux only/.test(l))).toBe(true);
  });
});

describe('through the brain pool', () => {
  const EV = { surface: 'telegram', chatId: 'board', chatName: 'board', line: 'V@[x].telegram (14:05) #m1: hola', body: 'hola' };
  async function turn({ boxAs, platform = 'linux', level = 'sandbox', targetOf = async (folder) => ({ folder, writable: ['/a/rw'], readOnly: ['/a/ro'] }) } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-box-as-bp-'));
    writeFileSync(join(dir, 'mk.yaml'), 'type: ccode\nmodel: haiku\neffort: high\npersonality: egpt\n');
    const config = { node_name: 'kg', agents: { mk: { configuration: 'mk', conversation_defaults: { access_level: level, allowed_users: ['*'] } } } };
    let state = ensureContact(emptyState(), EV.surface, EV.chatId, { pushedName: EV.chatName, slugHint: EV.chatName }).state;
    state = patchBeing(state, EV.surface, EV.chatId, 'mk', { ...(boxAs === undefined ? {} : { box_as: boxAs }), allowed_paths: { '/b/own': { allowed_tools: ['Read'] } } });
    const calls = [], logs = [], audits = [], asked = [];
    const pool = { run: async (key, message, onPartial, opts) => { calls.push(opts.brainOptions); return { text: 'ok', sessionId: 'sid-1' }; }, steer: async () => false, evict() {} };
    const loadState = async () => state;
    const writeState = async (s) => { state = s; };
    const brain = createBrainPool({
      pool, getConfig: () => config, contacts: createContacts({ loadState, writeState, io: { mkdir: async () => {} } }), loadState, writeState,
      io: { mkdir: async () => {}, readFile: async () => null, writeFile: async () => {} }, resolveConfig: () => ({}),
      loadFeed: async () => 'FEED', loadManifest: async () => '', labelOf: () => 'Fixture', seedLayers: async () => {}, writeCard: async () => {},
      brains: createBrains({ builtinDir: join(dir, 'no-builtin'), agentsDir: dir }), beingLink: { forBeing: () => ({ mint: () => null }) },
      boxAsOf: async (f) => { asked.push(f); return targetOf(f); }, onBoxAs: (l) => audits.push(l),
      onLog: (l) => logs.push(l), defaultKey: 'mk', platform,
    });
    await brain.turn('mk', EV);
    return { opts: calls[0], logs, audits, asked };
  }

  it('a boxed being with box_as gets A\'s folder and its grants joined to its own; the audit goes out only when the box spawns', async () => {
    const { opts, audits, asked } = await turn({ boxAs: A });
    expect(asked).toEqual([A]);
    expect(opts.sandboxAs).toBe(A);
    expect(opts.sandboxSharePaths).toEqual(expect.arrayContaining(['/a/rw']));
    expect(opts.sandboxSharePathsReadOnly).toEqual(expect.arrayContaining(['/a/ro']));
    expect(opts.cwd).not.toContain('team-room');   // B's own conversation is still the cwd
    expect(audits).toEqual([]);
    opts.onBoxAs();
    expect(audits).toEqual([`box_as: mk (telegram/board) launches its box as ${A}`]);
  });
  it('without box_as a boxed linux turn states an empty sandboxAs (so removing it reopens the warm session) and no audit hook', async () => {
    const { opts, asked } = await turn({});
    expect(opts.sandboxAs).toBe('');
    expect(opts.onBoxAs).toBeUndefined();
    expect(asked).toEqual([]);
  });
  it('a refused target: the being runs as itself, with a log line', async () => {
    const { opts, logs } = await turn({ boxAs: A, targetOf: async () => { throw new Error('that path is not a conversation folder of this node'); } });
    expect(opts.sandboxAs).toBe('');
    expect(opts.onBoxAs).toBeUndefined();
    expect(opts.sandboxSharePaths ?? []).not.toContain('/a/rw');
    expect(logs.some((l) => /box_as: REFUSED/.test(l))).toBe(true);
  });
  it('win32: nothing is asked, nothing is stated, the setting is ignored with a log line', async () => {
    const { opts, logs, asked } = await turn({ boxAs: A, platform: 'win32' });
    expect(opts).not.toHaveProperty('sandboxAs');
    expect(asked).toEqual([]);
    expect(logs.some((l) => /box_as: ignored - Linux only/.test(l))).toBe(true);
  });
  it('an unboxed being ignores it', async () => {
    const { opts, asked, logs } = await turn({ boxAs: A, level: 'regular', platform: 'linux' });
    expect(opts.sandboxed).toBe(false);
    { expect(asked).toEqual([]); expect(opts).not.toHaveProperty('sandboxAs'); expect(logs.some((l) => /box_as: ignored/.test(l))).toBe(true); }
  });
});
