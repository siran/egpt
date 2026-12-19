// spine-absent.test.mjs — an event the limb flags `absent` (no owner is present where it was said, Telegram's
// require_owner_present) is recorded by the ONE ingestion point and then NOTHING else happens: classify's first branch
// returns a record-only action, and handleFast skips the view tunnel and the side-group link before it. Real router + real
// commands, fake brain/sender/relays, so a path that still answered would show in a call log. Generic fixtures only.
import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => { process.env.EGPT_HOME = `${process.env.TMPDIR || '/tmp'}/egpt-spine-absent-home`; });

import { createSpine } from '../src/spine/spine.mjs';
import { createRouter } from '../src/spine/router.mjs';
import { createCommands } from '../src/spine/commands.mjs';
import { mentionStatus } from '../src/auto-mode.mjs';
import { ensureContact, recordThread } from '../src/conversations-state.mjs';

const CFG = { node_name: 'kg', agents: { egpt: { handles: ['e', 'egpt'], conversation_defaults: { allowed_users: ['*'] } } }, networks: { telegram: { allowed_users: [42] } } };
const GROUP = 'tg:-1000000000801';

function node() {
  let st = { contacts: {} };
  st = ensureContact(st, 'telegram', GROUP, { pushedName: 'Contoso' }).state;
  st = recordThread(st, 'telegram', GROUP, 't', '2026-12-19T00:00:00Z', 'egpt');
  const calls = { brain: [], ran: [], logged: [], opened: 0, asked: 0, answerChecked: 0, viewed: 0, linked: 0, radio: 0, sent: [] };
  const real = createCommands({
    getConfig: () => CFG, send: async (c, t) => { calls.sent.push(t); }, loadState: async () => st, writeState: async (s) => { st = s; },
    forkBridge: { createGroup: async () => ({ success: true, chatID: 'tg:-9' }), postReply: async () => ({ ok: true }), chatRaw: async () => null, chatTitle: async () => null },
  });
  const commands = { ...real, run: (e) => { calls.ran.push(e.body); return real.run(e); }, linkSideGroup: async (e) => { calls.linked++; return real.linkSideGroup(e); } };
  const spine = createSpine({
    bridge: { onMessage() {}, send() {}, stop() {}, wasSentByUs: () => false },
    brain: { async turn(being, ev) { calls.brain.push(ev.body); return { text: 'ok', sessionId: 't', being }; }, async accessLevel() { return 'regular'; } },
    commands, router: createRouter({ getAgents: () => CFG.agents, defaultBeing: 'egpt' }),
    heartbeats: { runDue() {} },
    identity: { build: (m) => ({ ...m }) },
    gating: {
      async decide(being, ev, mention) { return { mode: 'on', receives: true, mayReply: true, sendToEgpt: 'mode' }; },
      surfaces: (d) => d.mayReply,
    },
    sender: { open() { calls.opened++; return { update() {}, activate() {}, fail() {}, async finish() {} }; } },
    transcript: { async log(ev) { calls.logged.push(ev.body); } },
    ingestAsk: { isAnswer: async (ev) => { calls.answerChecked++; return ev.replyToId === 'q1'; }, answer: async () => {}, ask: async () => { calls.asked++; }, tick() {} },
    roomRelay: { viewOf: async () => { calls.viewed++; return []; }, view() {}, fanOut() {} },
    radioRelay: async () => { calls.radio++; },
    defaultBeing: 'egpt', clock: { now: () => 1 }, turnTimeoutMs: 0,
  });
  const say = (body, over = {}) => spine.handleInbound({
    surface: 'telegram', chatId: GROUP, chatName: 'Contoso', ts: 1, kind: 'text', raw: { chatType: 'group' },
    senderId: '9001', senderName: 'Guest', msgId: `m${Math.random()}`, isSender: false, authorized: false, body,
    mention: { ...mentionStatus(body, ['e', 'egpt']), replyToBot: false }, ...over,
  });
  return { say, calls };
}

describe('an absent line', () => {
  it('is recorded once and wakes nobody, runs no command, asks and answers nothing, tunnels and relays nothing, posts nothing', async () => {
    const n = node();
    await n.say('e hola, ¿estás?', { absent: true });
    await n.say('/e split x', { absent: true });
    await n.say('/e config', { absent: true, authorized: true, senderId: '42' });
    await n.say('yes', { absent: true, replyToId: 'q1' });
    await n.say('e mirá esto', { absent: true, isVoice: true });
    await n.say('e dijo', { absent: true, kind: 'reaction' });
    await n.say('e dijo otra', { absent: true, kind: 'edit' });
    expect(n.calls.logged).toHaveLength(7);
    expect(n.calls.brain).toEqual([]);
    expect(n.calls.ran).toEqual([]);
    expect(n.calls.opened).toBe(0);
    expect(n.calls.asked).toBe(0);
    expect(n.calls.answerChecked).toBe(0);
    expect(n.calls.viewed).toBe(0);
    expect(n.calls.linked).toBe(0);
    expect(n.calls.radio).toBe(0);
    expect(n.calls.sent).toEqual([]);
  });
  it('control: the same lines with an owner present wake the being, run the command, are looked at by the view tunnel and the link', async () => {
    const n = node();
    await n.say('e hola, ¿estás?');
    await n.say('/e split x');
    expect(n.calls.brain.length).toBeGreaterThan(0);
    expect(n.calls.ran).toEqual(['/split x']);
    expect(n.calls.viewed).toBe(2);
    expect(n.calls.linked).toBe(2);
    expect(n.calls.logged).toEqual(expect.arrayContaining(['e hola, ¿estás?', '/e split x']));
  });
});
