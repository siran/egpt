// spine-steered-settles.test.mjs — a line handed to a live turn (steered) settles at once, as it always did, with { joined }: a promise
// of that turn's end, what the mcp limb (mcp.mjs) waits on to read the answer.
import { describe, it, expect } from 'vitest';
import { createRouter } from '../src/spine/router.mjs';
import { createGating } from '../src/spine/gating.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { createSender } from '../src/spine/sender.mjs';
import { createReplyActions } from '../src/spine/reply-actions.mjs';
import { mentionStatus } from '../src/auto-mode.mjs';

const MOUTH_HOLDS = { route: async () => null, mouthIsElsewhere: () => false };
const CHAT = { surface: 'whatsapp', node: 'wa', chatId: '!g', chatName: 'grupo', kind: 'text', raw: { chatType: 'group' }, senderId: 'u-1', senderName: 'An' };
let seq = 0;
const msg = (body) => ({ ...CHAT, body, msgId: `m${++seq}`, ts: 1, mention: { ...mentionStatus(body, ['e', 'egpt']), replyToBot: false } });
const flush = () => new Promise((r) => setImmediate(r));
async function until(cond) { for (let i = 0; i < 50 && !cond(); i++) await flush(); }

function build({ steers }) {
  let cb = null, open;
  const gate = new Promise((r) => { open = r; });
  const bridge = {
    onMessage(fn) { cb = fn; }, emit(m) { return cb(m); }, stop() {},
    send: () => ({ ok: true }), react: () => true,
    startStream: (chat, init) => ({ chat, init, update() {}, async finish() {}, delivered: false, confirmedId: `${chat}#1` }),
  };
  const calls = [];
  const brain = {
    async turn() { calls.push(1); await gate; return { text: 'Listo.' }; },
    ...(steers ? { allowNewInput: async () => 'any', steer: async () => true } : {}),
  };
  const agents = { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], default: true, mode: 'on' } };
  const config = { conversation_defaults: { allowed_users: ['u-1'] }, agents, dispatch: { thinking_train: 'bubble' } };
  const onLog = () => {};
  const spine = createSpine({
    bridge, brain, transcript: { async log() {} }, defaultBeing: 'egpt', peerMouth: MOUTH_HOLDS,
    sender: createSender({ bridge, bodyEmojiOf: () => '🐶', labelOf: () => 'E', onLog }),
    actions: createReplyActions({ bridge, peerMouth: MOUTH_HOLDS, bodyEmojiOf: () => '🐶', labelOf: () => 'E', onLog }),
    router: createRouter({ getAgents: () => agents, getConfig: () => config, defaultBeing: 'egpt' }),
    gating: createGating({ getConfig: () => config, defaultKey: 'egpt' }),
    identity: { build: (m) => ({ ...m, line: m.body }) },
    heartbeats: { runDue() {} }, readTranscript: async () => '', clock: { now: () => 1 }, log: { line: onLog },
  });
  spine.start();
  return { bridge, calls, release: open };
}

describe('a steered line settles at once, with the live turn it joined', () => {
  it('REPRODUCE: it settles with { joined } (not before, as every steer test expects), and joined ends with the live turn', async () => {
    const b = build({ steers: true });
    const first = b.bridge.emit(msg('@e revisa esto'));
    await until(() => b.calls.length);
    const second = await b.bridge.emit(msg('e y esto también'));   // returns while the turn is still live
    expect(second).toEqual({ joined: expect.any(Promise) });
    let ended = false;
    const end = second.joined.then(() => { ended = true; });
    await flush(); await flush();
    expect(ended).toBe(false);
    b.release();
    await end;
    await first;
    expect(b.calls).toHaveLength(1);
  });

  it('a line that is not steered (nothing live to join, or no steering) settles as it did: with its own turn', async () => {
    const b = build({ steers: false });
    b.release();
    const v = await b.bridge.emit(msg('@e hola'));
    expect(v?.joined).toBeUndefined();
    expect(b.calls).toHaveLength(1);
  });
});
