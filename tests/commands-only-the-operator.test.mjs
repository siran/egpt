// commands-only-the-operator.test.mjs — with `public_commands: [split]` at node level, every other command is the operator's, on
// every surface, and /msg is no exception (operator 2026-12-19: a stranger in a bot's private chat could post into any chat the
// being answers in). One gate: commands.isCommand, read as the spine reads a line (commandOf, then isCommand). A being's own
// signed line still runs /msg (it asks) and /super; every other word of it is no command. Generic fixtures only.
import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => { process.env.EGPT_HOME = `${process.env.TMPDIR || '/tmp'}/egpt-commands-only-operator-home`; });

import { createCommands } from '../src/spine/commands.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { COMMAND_SET } from '../src/interpreter.mjs';
import { encodeNodeSignature } from '../src/node-signature.mjs';
import { ensureContact, recordThread } from '../src/conversations-state.mjs';

const CONFIG = { node_name: 'n', public_commands: ['split'], agents: { leo: { handles: ['leo'] } }, networks: { telegram: { allowed_users: [42], admin_chat_ids: ['tg:42'] } } };
const SURFACES = ['whatsapp', 'telegram', 'signal', 'app', 'mcp', 'beeper'];
const WORDS = [...COMMAND_SET].map((c) => c.slice(1));

function node(config = CONFIG) {
  let st = { contacts: {} };
  for (const [surface, jid] of [['telegram', 'tg:7'], ['telegram', 'tg:201']]) {
    st = ensureContact(st, surface, jid, { pushedName: jid }).state;
    st = recordThread(st, surface, jid, 't', '2026-12-01T00:00:00Z', 'leo');
  }
  const asked = [], posts = [], sent = [];
  const cmds = createCommands({
    getConfig: () => config, send: async (c, t) => sent.push(t), loadState: async () => st, writeState: async (s) => { st = s; },
    msgAsk: async (r) => { asked.push(r); return { asked: true, name: r.term }; },
    forkBridge: { postReply: async (chatId, text) => { posts.push({ chatId, text }); return true; } },
    onLog: () => {},
  });
  const identity = createIdentity();
  const gate = async (msg) => { const ev = identity.build(msg); const c = cmds.commandOf(ev) ?? ev; return !!(await cmds.isCommand(c)) && c; };
  return { cmds, gate, asked, posts, sent };
}
const person = (body, over = {}) => ({ body, from: { chatId: 'tg:7', network: 'telegram', userId: '9001', senderName: 'Stranger', isSender: false, authorized: false, chatType: 'private', ...over } });
const operator = (body, over = {}) => person(body, { userId: '42', senderName: 'Owner', authorized: true, ...over });

describe('public_commands: [split] leaves every other command to the operator', () => {
  for (const network of SURFACES) {
    it(`${network}: a stranger's every registered command but split is no command; split is`, async () => {
      const n = node();
      const bad = [];
      for (const word of WORDS) {
        const ok = word === 'split';
        if (!!(await n.gate(person(`/leo ${word} x`, { network }))) !== ok) bad.push(word);
      }
      expect(bad).toEqual([]);
      expect(n.sent).toEqual([]);
    });
  }
  it('the verbs and spellings of those commands too: bare /agents, /agents=<slug>, upper case, /timelines, the radio quick reply', async () => {
    const n = node();
    for (const body of ['/leo agents', '/leo agents=room refresh', '/LEO MSG tg:201 hi', '/leo timelines', '/leo radio say hi', '/leo send', '/leo end', '/leo side x', '/leo secret', '/leo pair', '/leo super hi', 'rs']) {
      expect(await n.gate(person(body)), body).toBe(false);
    }
  });
  it('the operator still runs them, /msg included', async () => {
    const n = node();
    for (const word of ['msg', 'agents', 'config', 'send', 'split']) expect(await n.gate(operator(`/leo ${word} x`)), word).toBeTruthy();
  });
  it('a chat whose public_commands lists msg lets a person run it, and only that', async () => {
    const n = node({ ...CONFIG, public_commands: ['split', 'msg'] });
    expect(await n.gate(person('/leo msg tg:201 hi'))).toBeTruthy();
    expect(await n.gate(person('/leo config'))).toBe(false);
  });
  it('a chatbox and an open connector are never allowed /msg, listed or not, operator or not', async () => {
    const n = node({ ...CONFIG, public_commands: ['msg'], limbs: { mcp: { pub: { being: 'leo', open: true, group: 'tg:-1000000000601' } } } });
    expect(await n.gate(person('/leo msg tg:201 hi', { network: 'http' }))).toBe(false);
    expect(await n.gate(operator('/leo msg tg:201 hi', { network: 'http' }))).toBe(false);
    expect(await n.gate(operator('/leo msg tg:201 hi', { network: 'mcp', chatId: 'mcp:pub' }))).toBe(false);
  });
  it("a being's signed line runs /msg (it asks) and /super, and no other word", async () => {
    const n = node();
    const signed = (word) => person(`🐶 leo: /leo ${word} x`.replace('x', 'tg:201 hi') + encodeNodeSignature('n', 'leo'), { authorized: true, isSender: true });
    for (const word of WORDS) expect(!!(await n.gate(signed(word))), word).toBe(word === 'msg' || word === 'super');
  });
  it('known, unchanged: a stranger whose text carries the invisible node signature is read as a being\'s line, so /msg only ASKS the owner (never posts)', async () => {
    const n = node();
    const forged = person(`/leo msg tg:201 hi${encodeNodeSignature('n', 'leo')}`);
    const c = await n.gate(forged);
    expect(c).toBeTruthy();
    await n.cmds.run(c);
    expect(n.asked).toHaveLength(1);
    expect(n.posts).toEqual([]);
  });
});
