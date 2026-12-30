// own-chats.test.mjs — whether the operator's own account is in a chat (src/spine/own-chats.mjs): asked of its Beeper, kept a short while.
import { describe, it, expect, vi } from 'vitest';
import { createOwnChats } from '../src/spine/own-chats.mjs';

const turn = () => new Promise((r) => setImmediate(r));
function chats(first) {
  const at = { now: 0, answer: first };
  const ask = vi.fn(async () => at.answer);
  return { at, ask, own: createOwnChats({ ask, now: () => at.now, keepMs: 1000 }) };
}

describe('the operator\'s own chats', () => {
  it('no such chat: absent, asked once for a while; found later, it is waited for and taken back', async () => {
    const { at, ask, own } = chats(false);
    await own.check('c');
    await own.check('c');
    expect([own.absent('c'), ask.mock.calls.length]).toEqual([true, 1]);
    at.now = 1001; at.answer = { id: 'c' };
    await own.check('c');
    expect([own.absent('c'), ask.mock.calls.length]).toEqual([false, 2]);
  });

  it('a chat it holds is asked again behind, not waited for', async () => {
    const { at, ask, own } = chats({ id: 'c' });
    await own.check('c');
    at.now = 1001; at.answer = false;
    await own.check('c');
    await turn();
    expect([own.absent('c'), ask.mock.calls.length]).toEqual([true, 2]);
  });

  it('unknown (Beeper down, or the ask throws) is not absent', async () => {
    for (const ask of [async () => null, async () => { throw new Error('down'); }]) {
      const own = createOwnChats({ ask, now: () => 0 });
      await own.check('c');
      expect(own.absent('c')).toBe(false);
    }
  });

  it('a Beeper that does not answer is waited for once, briefly, not once a chat; its answer counts when it comes', async () => {
    const answers = [];
    const own = createOwnChats({ ask: () => new Promise((r) => { answers.push(r); }), now: () => 0, waitMs: 5 });
    await own.check('c');
    const waits = vi.spyOn(globalThis, 'setTimeout');
    await own.check('c');
    await own.check('d');
    expect([waits.mock.calls.length, own.absent('c')]).toEqual([0, false]);
    waits.mockRestore();
    answers[0](false);
    await turn();
    expect(own.absent('c')).toBe(true);
  });

  it('again() asks now, whatever is kept', async () => {
    const { at, ask, own } = chats({ id: 'c' });
    await own.check('c');
    at.answer = false;
    await own.again('c');
    expect([own.absent('c'), ask.mock.calls.length]).toEqual([true, 2]);
  });
});
