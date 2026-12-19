// ban-command.test.mjs — `/<handle> ban <name> [<time>]` (commands.mjs banHere, beside /bans and /unban): the operator mutes a sender of
// the chat it is typed in, until /unban or for a time, by the name as shown or the sender id, among the recent lines (ban-limb.mjs find).
// Two senders under one name: listed, nobody banned. It survives a restart, like every flood ban (state/bans.json).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  process.env.EGPT_HOME = `${tmp}/egpt-ban-command-home`;
});

import { createCommands } from '../src/spine/commands.mjs';
import { createFloodBan, FOREVER } from '../src/flood-ban.mjs';
import { createBanLimb } from '../src/spine/ban-limb.mjs';
import { ensureContact } from '../src/conversations-state.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';

const GROUP = '!pub';
const OPERATOR = '@an:beeper.com';
const AGENTS = { e: { name: 'E', handles: ['e', 'egpt'], default: true, configuration: 'egpt' } };
const dirs = [], stores = [];
afterEach(async () => { while (stores.length) await stores.pop().flush(); while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true }); });

let seq = 0;
const line = (body, who, over = {}) => ({
  surface: 'whatsapp', node: 'wa', chatId: GROUP, chatName: 'Public', ts: 1, kind: 'text', raw: { chatType: 'group' },
  mention: { atEStart: false, atEAnywhere: false, replyToBot: false },
  senderId: who.id, senderName: who.name, msgId: `m-${++seq}`, isSender: false, authorized: false, body, ...over,
});
const ANA = { id: '@ana1:beeper.com', name: 'Ana' }, ANA2 = { id: '@ana2:beeper.com', name: 'Ana' }, PEDRO = { id: '@pedro:beeper.com', name: 'Pedro' };
const OP = { id: OPERATOR, name: 'An' };
const op = (body, over = {}) => line(body, OP, { authorized: true, ...over });

async function setup({ clock = { t: 1_000_000 } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-ban-cmd-'));
  dirs.push(dir);
  const file = join(dir, 'bans.json');
  const floodBan = createFloodBan({ file, now: () => clock.t });
  const limb = createBanLimb({ floodBan });
  const devices = createAppDevices({ path: join(dir, 'devices.json'), now: () => clock.t, scrypt: { N: 16, r: 1, p: 1 } });
  stores.push(devices);
  const sent = [];
  let st = ensureContact({ contacts: {} }, 'whatsapp', GROUP, { pushedName: 'Public' }).state;
  const cmds = createCommands({
    getConfig: () => ({ networks: { whatsapp: { chat_ids: ['!self'], allowed_users: [OPERATOR] } }, agents: AGENTS }),
    send: async (chatId, text) => sent.push({ chatId, text }), exit: () => {},
    loadState: async () => st, writeState: async (s) => { st = s; }, logTranscript: async () => true, defaultKey: 'e', now: () => clock.t,
    floodBan, banFind: (chats, who) => limb.find(chats, who), appDevices: devices, logToGroup: async () => true,
  });
  // As the spine takes a line: the command it names, only if the sender may run it.
  const typed = async (ev) => { const c = cmds.commandOf(ev); if (await cmds.isCommand(c)) await cmds.run(c); };
  const say = async (who, body, over) => { const ev = line(body, who, over); limb.note(ev); await typed(ev); };
  return { cmds, typed, sent, devices, floodBan, limb, say, file, clock, reopen: () => createFloodBan({ file, now: () => clock.t }) };
}

describe('/<handle> ban <name> [<time>]', () => {
  it('mutes the sender until lifted, by the name as shown (any case); /bans says so; /unban lifts it; a restart keeps it', async () => {
    const t = await setup();
    await t.say(ANA, 'hola');
    await t.typed(op('/e ban ana'));
    expect(t.sent.at(-1).text).toMatch(/^banned ana \(@ana1:beeper.com\) until lifted: \/e unban ana$/);
    expect(t.floodBan.isBanned('whatsapp', GROUP, ANA.id)).toBe(true);
    expect(t.floodBan.list()[0].until).toBe(FOREVER);
    await t.typed(op('/e bans'));
    expect(t.sent.at(-1).text).toContain('until lifted');
    t.clock.t += 365 * 86_400_000;
    expect(t.floodBan.isBanned('whatsapp', GROUP, ANA.id)).toBe(true);
    expect(t.reopen().isBanned('whatsapp', GROUP, ANA.id)).toBe(true);   // the file
    await t.typed(op('/e unban Ana'));
    expect(t.floodBan.isBanned('whatsapp', GROUP, ANA.id)).toBe(false);
    expect(t.reopen().isBanned('whatsapp', GROUP, ANA.id)).toBe(false);
  });

  it('with a time: 30m, 2h, 7d, a bare number is minutes; the ban lifts by itself', async () => {
    const t = await setup();
    await t.say(PEDRO, 'hola');
    await t.typed(op('/e ban Pedro 2h'));
    expect(t.floodBan.list()[0].until).toBe(1_000_000 + 2 * 3_600_000);
    t.floodBan.unban('whatsapp', GROUP, 'Pedro');
    await t.typed(op('/e ban Pedro 45'));
    expect(t.floodBan.list()[0].until).toBe(1_000_000 + 45 * 60_000);
    t.clock.t += 46 * 60_000;
    expect(t.floodBan.isBanned('whatsapp', GROUP, PEDRO.id)).toBe(false);
  });

  it('by sender id; a quoted name with spaces; two senders under one name: listed, nobody banned', async () => {
    const t = await setup();
    await t.say(ANA, 'a'); await t.say(ANA2, 'b'); await t.say({ id: '@lu:beeper.com', name: 'Lu Díaz' }, 'c');
    await t.typed(op('/e ban Ana'));
    expect(t.sent.at(-1).text).toMatch(/several senders are called "Ana", nobody banned.*@ana1:beeper.com, @ana2:beeper.com/);
    expect(t.floodBan.list()).toEqual([]);
    await t.typed(op('/e ban @ana2:beeper.com'));
    expect(t.floodBan.isBanned('whatsapp', GROUP, ANA2.id)).toBe(true);
    expect(t.floodBan.isBanned('whatsapp', GROUP, ANA.id)).toBe(false);
    await t.typed(op('/e ban "Lu Díaz" 1d'));
    expect(t.floodBan.isBanned('whatsapp', GROUP, '@lu:beeper.com')).toBe(true);
  });

  it('refused: nobody of that name, the operator, an allowed user, a being; and anyone else cannot run it', async () => {
    const t = await setup();
    await t.say(OP, 'hola', { authorized: true });
    await t.say(PEDRO, 'hola');
    await t.typed(op('/e ban Nadie'));
    expect(t.sent.at(-1).text).toBe('nobody called "Nadie" has spoken here recently');
    await t.typed(op('/e ban An'));
    expect(t.sent.at(-1).text).toMatch(/operator, an allowed user or a being/);
    const n = t.sent.length;
    await t.typed(line('/e ban Pedro', ANA));
    expect(t.sent).toHaveLength(n);   // a stranger's /ban is no command at all
    expect(t.floodBan.list()).toEqual([]);
    await t.typed(op('/e ban'));
    expect(t.sent.at(-1).text).toMatch(/^usage: \/e ban/);
  });

  it('typed in a group that tunnels into a conversation, it bans in the conversation and in the group, and /unban clears both', async () => {
    const t = await setup();
    const MCP = 'mcp:public';
    const visitor = { id: 'visitor:ab12', name: 'Ana' };
    t.limb.note({ ...line('hola', visitor), surface: 'mcp', chatId: MCP, chatName: 'public' });
    t.limb.note(line('hola', PEDRO));
    await t.typed({ ...op('/e ban Ana'), surface: 'mcp', chatId: MCP, chatName: 'public', origin: { surface: 'whatsapp', chatId: GROUP, chatName: 'Public' } });
    expect(t.floodBan.isBanned('mcp', MCP, visitor.id)).toBe(true);
    await t.typed({ ...op('/e ban Pedro'), surface: 'mcp', chatId: MCP, chatName: 'public', origin: { surface: 'whatsapp', chatId: GROUP, chatName: 'Public' } });
    expect(t.floodBan.isBanned('whatsapp', GROUP, PEDRO.id)).toBe(true);
    await t.typed({ ...op('/e unban Pedro'), surface: 'mcp', chatId: MCP, chatName: 'public', origin: { surface: 'whatsapp', chatId: GROUP, chatName: 'Public' } });
    expect(t.floodBan.isBanned('whatsapp', GROUP, PEDRO.id)).toBe(false);
  });

  it('a command typed in a group and run in the conversation it tunnels into is answered in that group — a public connector\'s and a chatbox\'s team topic alike', async () => {
    for (const [surface, chatId] of [['mcp', 'mcp:public'], ['http', 'http:site-0123456789abcdef']]) {
      const t = await setup();
      t.limb.note({ ...line('hola', PEDRO), surface, chatId, chatName: 'conv' });
      await t.typed({ ...op('/e ban Pedro'), surface, chatId, chatName: 'conv', origin: { surface: 'whatsapp', chatId: GROUP, chatName: 'Public' } });
      expect(t.sent.at(-1)).toMatchObject({ chatId: GROUP });
      expect(t.sent.at(-1).text).toMatch(/^banned Pedro/);
      await t.typed({ ...op('/e bans'), surface, chatId, chatName: 'conv', origin: { surface: 'whatsapp', chatId: GROUP, chatName: 'Public' } });
      expect(t.sent.at(-1).chatId).toBe(GROUP);
      await t.typed({ ...op('/e bans'), surface, chatId, chatName: 'conv' });   // typed in the conversation itself: answered there
      expect(t.sent.at(-1).chatId).toBe(chatId);
    }
  });
});

describe('/<handle> devices forget <name>', () => {
  it('operator only: frees a claimed name and ends its connections; a ban on the name stays; unknown names and a stranger are told or ignored', async () => {
    const t = await setup();
    await t.devices.claimName({ name: 'Ana', password: 'una clave larga' });
    const v = t.devices.enroll({ person: 'Ana', connector: 'public', claim: 'ana' });
    t.floodBan.ban('mcp', 'mcp:public', 'name:ana', { forever: true, senderName: 'Ana', chatName: 'public' });
    await t.typed(op('/e devices forget A n a'));
    expect(t.sent.at(-1).text).toBe('name "A n a" is free again; 1 connection ended');
    expect(t.devices.auth(v.token)).toBeNull();
    expect(t.floodBan.isBanned('mcp', 'mcp:public', 'name:ana')).toBe(true);   // the ban is on the name's sender id
    await t.typed(op('/e devices forget nadie'));
    expect(t.sent.at(-1).text).toBe('no claimed name "nadie"');
    await t.typed(op('/e devices forget'));
    expect(t.sent.at(-1).text).toMatch(/^usage: \/e devices .*forget <name>/);
    const n = t.sent.length;
    await t.typed(line('/e devices forget Ana', ANA));
    expect(t.sent.length).toBe(n);
  });
});
