// /<handle> metasplit — a pinned being forks its pinned thread into one chat; every other chat keeps the pin.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-metasplit-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createCommands } from '../src/spine/commands.mjs';
import { createIdentityScope } from '../src/spine/identity-scope.mjs';
import { ensureContact, recordThread, getBeing, emptyState } from '../src/conversations-state.mjs';

const PIN_THREAD = 'aaaaaaaa-1111-2222-3333-444444444444';
const CLAUDE = join(HOME, 'claude-projects');
const PROJ = join(CLAUDE, 'C--Users-an');
const config = { agents: { wren: { handles: ['w'], scope: 'room/wren' }, e: { handles: ['e'] } } };
const lines = (id) => [
  { type: 'user', sessionId: id, cwd: 'C:/Users/user', message: { content: 'hola' } },
  { type: 'assistant', sessionId: id, message: { content: [{ type: 'text', text: 'ok' }] } },
  { type: 'user', sessionId: id, message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } },
  { type: 'user', sessionId: id, cwd: 'C:/Users/user', message: { content: 'otra' } },
].map((l) => JSON.stringify(l)).join('\n') + '\n';

let state;
function seed() {
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(PROJ, { recursive: true });
  writeFileSync(join(PROJ, `${PIN_THREAD}.jsonl`), lines(PIN_THREAD));
  state = emptyState();
  state = ensureContact(state, 'room', 'wren', { pushedName: 'wren' }).state;
  state = recordThread(state, 'room', 'wren', PIN_THREAD, undefined, 'wren');
  state = ensureContact(state, 'whatsapp', 'chatA', { pushedName: 'eGPT Admin-egpt-app' }).state;
  state = ensureContact(state, 'whatsapp', 'chatB', { pushedName: 'Other' }).state;
  state = recordThread(state, 'whatsapp', 'chatA', 'e-thread', undefined, 'e');
}
const sent = [];
function cmds() {
  return createCommands({
    getConfig: () => config, send: async (chatId, text) => sent.push(text),
    loadState: async () => state, writeState: async (s) => { state = s; },
    jsonlStoreRoot: join(HOME, 'stores'), claudeProjectsRoot: CLAUDE, onLog: () => {},
  });
}
const owner = { chatId: 'chatA', surface: 'whatsapp', senderId: 'an', isSender: true, authorized: true, raw: { chatType: 'group' } };
async function typed(c, body, extra = {}) {
  const ev = c.commandOf({ ...owner, body, ...extra }) ?? { ...owner, body, ...extra };
  return (await c.isCommand(ev)) ? c.run(ev) : 'not a command';
}
const scope = () => createIdentityScope({
  resolveMembers: async () => ({ tunnelRooms: [] }), getConfig: () => config,
  forkedHere: async (b, s, c) => getBeing(state, s, c, b)?.metasplit === true,
});

beforeEach(() => { seed(); sent.length = 0; });

describe('/w metasplit', () => {
  it('forks the pinned thread into this chat; other chats keep the pin', async () => {
    await typed(cmds(), '/w metasplit');
    const b = getBeing(state, 'whatsapp', 'chatA', 'wren');
    expect(b.metasplit).toBe(true);
    expect(b.threadId).not.toBe(PIN_THREAD);
    expect(b.identityRefreshArmed).toBe(true);
    expect(sent[0]).toBe(`🍴 wren forked here: thread ${b.threadId.slice(0, 8)}, from aaaaaaaa (2 turns of context)`);
    const s = scope();
    expect(await s('wren', 'whatsapp', 'chatA')).toBeNull();
    expect(await s('wren', 'whatsapp', 'chatB')).toEqual({ surface: 'room', chatId: 'wren', pinned: true });
    expect(getBeing(state, 'room', 'wren', 'wren').threadId).toBe(PIN_THREAD);
  });

  it('copies the session with the rewritten id and cwd intact', async () => {
    await typed(cmds(), '/w metasplit');
    const id = getBeing(state, 'whatsapp', 'chatA', 'wren').threadId;
    const files = readdirSync(PROJ);
    expect(files.sort()).toEqual([`${PIN_THREAD}.jsonl`, `${id}.jsonl`].sort());
    const recs = readFileSync(join(PROJ, `${id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(recs.every((r) => r.sessionId === id)).toBe(true);
    expect(recs[0].cwd).toBe('C:/Users/user');
    expect(readFileSync(join(PROJ, `${PIN_THREAD}.jsonl`), 'utf8')).toBe(lines(PIN_THREAD));
  });

  it('end restores the pin and keeps the forked file', async () => {
    const c = cmds();
    await typed(c, '/w metasplit');
    const id = getBeing(state, 'whatsapp', 'chatA', 'wren').threadId;
    await typed(c, '/w metasplit end');
    expect(getBeing(state, 'whatsapp', 'chatA', 'wren').metasplit).toBe(false);
    expect(await scope()('wren', 'whatsapp', 'chatA')).toEqual({ surface: 'room', chatId: 'wren', pinned: true });
    expect(readdirSync(PROJ)).toContain(`${id}.jsonl`);
    expect(sent.at(-1)).toContain('back on the pinned thread');
  });

  it('refuses an unpinned being', async () => {
    await typed(cmds(), '/e metasplit');
    expect(sent[0]).toMatch(/not pinned/);
    expect(getBeing(state, 'whatsapp', 'chatA', 'e').metasplit).toBe(false);
    expect(readdirSync(PROJ)).toHaveLength(1);
  });

  it('refuses a non-owner', async () => {
    const c = cmds();
    const ev = c.commandOf({ ...owner, isSender: false, authorized: false, senderId: 'zed', body: '/w metasplit' });
    await c.run(ev);
    expect(sent[0]).toMatch(/owner only/);
    expect(getBeing(state, 'whatsapp', 'chatA', 'wren').metasplit).toBe(false);
    expect(readdirSync(PROJ)).toHaveLength(1);
  });

  it('refuses a second fork while one is open', async () => {
    const c = cmds();
    await typed(c, '/w metasplit');
    await typed(c, '/w metasplit');
    expect(sent[1]).toMatch(/already runs its own fork/);
    expect(readdirSync(PROJ)).toHaveLength(2);
  });
});
