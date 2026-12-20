// tests/spine-ingested.test.mjs — the spine's optional `ingested` observer: told once per line the ingestion point takes
// (the operator's own included), with whether it is a person's, never for a line that is not recorded, never in the way of routing.
import { describe, it, expect } from 'vitest';
import { createSpine } from '../src/spine/spine.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { createRouter } from '../src/spine/router.mjs';
import { createGating } from '../src/spine/gating.mjs';

const AGENTS = { lark: { handles: ['lark'], conversation_defaults: { allowed_users: ['*'] } } };
function build(extra = {}) {
  const config = { node_name: 'nodea', dispatch: { auto_default_mode: 'mention' } };
  const transcript = { logged: [], async log(ev) { this.logged.push(ev); } };
  const spine = createSpine({
    bridge: { onMessage() {}, send() {}, stop() {}, wasSentByUs: () => false },
    brain: { async turn() { return { text: 'x' }; } }, identity: createIdentity({ now: () => 1000 }),
    router: createRouter({ getAgents: () => AGENTS, getConfig: () => config }),
    gating: createGating({ getConfig: () => config, loadState: null }),
    sender: { open() { return { activate() {}, begin() {}, update() {}, async finish() {}, fail() {} }; } },
    transcript, heartbeats: { runDue() {} }, mesh: { isEnvelope: () => false, async handle() {} },
    fromThisNode: () => false, isSelfChat: () => false, clock: { now: () => 1000 }, ...extra,
  });
  return { spine, transcript };
}
const line = (body, extra = {}) => ({ body, from: { chatId: 'tg:42', chatName: 'Plan', network: 'telegram', userId: '77', senderName: 'Maya', authorized: true, msgKey: '7', atEStart: false, atEAnywhere: false, ...extra } });

describe('spine ingested observer', () => {
  it('sees each recorded line with human: true for a person, the operator\'s own too', async () => {
    const seen = [];
    const { spine, transcript } = build({ ingested: (ev, o) => seen.push([ev.body, ev.isSender, o.human]) });
    await spine.handleInbound(line('https://a.example/x'));
    await spine.handleInbound(line('mine https://b.example', { isSender: true, msgKey: '8' }));
    await spine.idle();
    expect(seen).toEqual([['https://a.example/x', false, true], ['mine https://b.example', true, true]]);
    expect(transcript.logged).toHaveLength(2);
  });
  it('is not told of a line that is not recorded (a limb\'s stand-in echo)', async () => {
    const seen = [];
    const { spine } = build({ ingested: (ev) => seen.push(ev.body) });
    await spine.handleInbound(line('echo', { isSender: true, recorded: true, fromNode: 'nodeA', fromBeing: 'lark' }));
    await spine.idle();
    expect(seen).toEqual([]);
  });
  it('a throwing or rejecting observer changes nothing', async () => {
    for (const ingested of [() => { throw new Error('x'); }, async () => { throw new Error('y'); }]) {
      const { spine, transcript } = build({ ingested });
      await spine.handleInbound(line('hello'));
      await spine.idle();
      expect(transcript.logged).toHaveLength(1);
    }
  });
  it('absent (the default): the spine runs as before', async () => {
    const { spine, transcript } = build();
    await spine.handleInbound(line('hello'));
    await spine.idle();
    expect(transcript.logged).toHaveLength(1);
  });
});
