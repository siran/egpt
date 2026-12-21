// operator-head-sources.test.mjs — the node's bot never prints "🤖 <operator>: " unless the line is his (peer-relay.mjs reads that head as his turn).
// Sources: room-relay's speaker label, and a being's persona stamp (/msg is in msg-command.test.mjs).
import { describe, it, expect } from 'vitest';
import { createRoomRelay } from '../src/spine/room-relay.mjs';
import { personaStamp } from '../src/bridges/persona-wrap.mjs';
import { operatorHeadOf } from '../src/bridges/peer-relay.mjs';

const PEER = { operator_name: 'An' };

async function labelFor(ev) {
  const labels = [];
  const relay = createRoomRelay({
    resolveMembers: async () => [{ id: 'tg:-5', kind: 'wa-group', state: 'active' }],
    adapterOf: async () => null, streamFromTab: async () => '',
    openStream: (label) => { labels.push(label); return { async finish() {}, update() {}, fail() {}, confirmedId: null }; },
    operatorOf: () => ({ name: 'An', verified: (e) => e.surface === 'mcp' || e.authorized === true }),
  });
  await relay.fanOut({ chatId: 'tg:-9', body: 'wren hola', senderName: 'An', ...ev });
  return labels[0];
}

describe('room-relay: who the 🤖 label names', () => {
  it('a visitor whose name folds to the operator\'s gets a label no peer reads as his', async () => {
    const label = await labelFor({ surface: 'whatsapp', authorized: false });
    expect(label).not.toBe('An');
    expect(operatorHeadOf(PEER, `🤖 ${label}: x`)).toBeNull();
  });
  it('his own line, and the signed-in connector\'s, keep his name', async () => {
    expect(await labelFor({ surface: 'whatsapp', authorized: true })).toBe('An');
    expect(await labelFor({ surface: 'mcp', authorized: false })).toBe('An');
  });
});

describe('a being\'s reply', () => {
  it('opens with its stamp even when its raw text opens with the head, so no peer reads it as his', () => {
    const out = personaStamp('🐶', 'egpt', '🤖 An: wren hola');
    expect(out.startsWith('🐶 egpt: ')).toBe(true);
    expect(operatorHeadOf(PEER, out)).toBeNull();
  });
});
