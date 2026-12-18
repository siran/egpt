// The arrival ack must not wait for the config refresh (live kg 2026-12-18: the ack came 13 s late
// while the refresh walked ~950 folders). The refresh is still started per message, and a turn
// still starts only after it settled.
import { describe, it, expect } from 'vitest';
import { createSpine } from '../src/spine/spine.mjs';
import { createTurns } from '../src/spine/turns.mjs';
import { createTranscript } from '../src/spine/transcript.mjs';

const files = () => new Map();
const memIo = (m) => ({
  appendFile: async (p, d) => { m.set(p, (m.get(p) ?? '') + d); }, mkdir: async () => {}, existsSync: (p) => m.has(p),
  readFile: async (p) => { if (!m.has(p)) throw new Error('ENOENT'); return m.get(p); },
  writeFile: async (p, d) => { m.set(p, d); }, readdir: async () => [], rename: async () => {},
});
const identity = { build: (m) => ({ ...m, line: `${m.senderName}@[${m.chatName}] #${m.msgId}: ${m.body}` }) };
const MSG = { surface: 'whatsapp', node: 'wa', chatId: '!room:beeper.com', chatName: 'fam', senderId: 'u-1', senderName: 'An', msgId: 'm1', ts: 1, body: '@e hi', kind: 'text' };
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const deferred = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

function build({ steer = false, onTurn = () => {} } = {}) {
  const order = [];
  const gate = deferred();
  const bridge = { onMessage(fn) { this.cb = fn; }, emit(m) { return this.cb(m); }, send() {}, stop() {} };
  const brain = { async turn(being) { order.push('turn'); onTurn(); return { text: 'ok', being, sessionId: 's' }; } };
  const turns = createTurns({ brain, bridge: { async react() { return true; } }, peerMouth: { route: async () => null, mouthIsElsewhere: () => false }, log: { line() {} } });
  const mark = { started() {}, off() { return Promise.resolve(); }, settled: () => Promise.resolve() };
  turns.train = () => { order.push('ack'); return mark; };
  if (steer) turns.steerLiveTurn = async () => { order.push('ack'); return true; };
  const refreshConfig = () => { order.push('refresh'); return gate.p; };
  const sender = { open: () => ({ activate() {}, update() {}, async fail() {}, async finish() {} }) };
  const spine = createSpine({
    bridge, brain, identity, turns, refreshConfig, sender,
    router: { resolve: () => ({ targets: [{ being: 'e', mention: {} }] }) },
    gating: { async decide() { return { mode: 'on', receives: true, mayReply: true, sendToEgpt: 'mode', emoji: true }; }, surfaces: () => true },
    transcript: createTranscript({ contacts: { resolve: async () => 'fam-1' }, io: memIo(files()) }),
    heartbeats: { runDue() {} }, clock: { now: () => 1000 }, turnTimeoutMs: 0,
  });
  spine.start();
  return { bridge, order, gate };
}

describe('the arrival ack does not wait for the config refresh', () => {
  it('the emoji train is placed while the refresh is still pending; the turn waits for the refresh', async () => {
    const { bridge, order, gate } = build();
    const done = bridge.emit(MSG);
    await settle();
    expect(order).toEqual(['refresh', 'ack']);   // refresh started, never resolved; ack already out, no turn yet
    gate.go();
    await done; await settle();
    expect(order).toEqual(['refresh', 'ack', 'turn']);
  });

  it('a steered message is acked while the refresh is still pending', async () => {
    const { bridge, order, gate } = build({ steer: true });
    const done = bridge.emit(MSG);
    await settle();
    expect(order).toEqual(['refresh', 'ack']);
    gate.go();
    await done;
  });

  it('lock: the turn of a message reads what ITS refresh loaded (an edit applies to the very next message)', async () => {
    let loaded = 'old', seen = null;
    const { bridge, gate } = build({ onTurn: () => { seen = loaded; } });
    const done = bridge.emit(MSG);
    await settle();
    expect(seen).toBe(null);          // no turn before the refresh settled
    loaded = 'new'; gate.go();        // the refresh lands the edit
    await done; await settle();
    expect(seen).toBe('new');
  });
});
