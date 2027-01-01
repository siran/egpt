// One Send of several files is one turn (door batch, album); mode accum loses no line written while a turn ran.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSpine } from '../src/spine/spine.mjs';
import { createBatches } from '../src/spine/batches.mjs';
import { formatDispatchLine } from '../src/dispatch-line.mjs';
import { replyLine, contextSinceLastTurn, readMarks, RETHREAD_NOTE } from '../src/transcript-log.mjs';

const T = Date.parse('2026-07-26T22:00:00Z');
const CHAT = { surface: 'whatsapp', node: 'wa', chatId: 'chat-1', chatName: 'grupo', senderId: 'u-1', senderName: 'Ana', kind: 'text', raw: {} };
const ASK = '@e mira esto';
const pic = (n) => `(image p${n}.jpg) [saved: media/p${n}.jpg]`;

let id = 0;
function build({ mode = 'accum', store = null, transcript = null, allow = false } = {}) {
  let cb = null, n = 0;
  const bridge = { onMessage(fn) { cb = fn; }, send() {}, stop() {} };
  const calls = [], held = [], steered = [];
  const ctl = { hold: false, silent: false };
  const brain = {
    async turn(being, ev) {
      calls.push(ev.line);
      if (ctl.hold) await new Promise((r) => held.push(r));
      return { text: ctl.silent ? '…' : `listo ${++n}`, being };
    },
    allowNewInput: () => (allow ? 'any' : 'none'),
    steer: async (_to, ev) => { steered.push(ev.line); return true; },
  };
  const rec = transcript ?? {
    text: '',
    async log(ev, reply) {
      this.text += (reply == null ? ev.line : replyLine({ being: 'e', body: reply.text, surfaced: reply.surfaced !== false, chatName: 'grupo', node: 'wa', now: new Date(T) })) + '\n\n';
    },
  };
  const batches = createBatches();
  const spine = createSpine({
    bridge, brain, batches, readStore: store,
    identity: { build: (m) => ({ ...m, line: formatDispatchLine({ senderName: m.senderName, chatName: m.chatName, node: 'wa', body: m.body, ts: m.ts, msgId: m.msgId }) }) },
    router: { resolve: () => 'e' },
    gating: { async decide(_b, ev) { return { mode, receives: true, mayReply: mode === 'on' || /@e\b/.test(ev.body) }; }, surfaces: () => true },
    sender: { open: () => ({ update() {}, fail() {}, async finish() {} }) },
    transcript: rec, heartbeats: { runDue() {} },
    readTranscript: async () => rec.text,
    clock: { now: () => T },
  });
  spine.start();
  const say = async (body, extra = {}) => { cb({ ...CHAT, msgId: `m${++id}`, ts: T + id * 1000, body, ...extra }); await tick(); };
  const release = async () => { held.shift()?.(); await tick(); };
  return { spine, batches, say, calls, steered, ctl, release, rec };
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const times = (text, part) => text.split(part).length - 1;
// A door line: the operator's own.
const mine = { isSender: true, senderName: 'Op', senderId: 'op' };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a Send of several files through a door', () => {
  for (const count of [2, 3]) {
    it(`${count} files, text on the first: one turn with all of them, in order`, async () => {
      const h = build();
      const parts = [];
      for (let i = 1; i <= count; i++) {
        parts.push(h.batches.expect('chat-1', { id: 'b1', count }));
        await h.say(i === 1 ? `${ASK}\n${pic(1)}` : pic(i), mine);
        parts.at(-1).done(true);
        await tick();
        expect(h.calls).toHaveLength(i === count ? 1 : 0);
      }
      expect(h.calls).toHaveLength(1);
      const p = h.calls[0];
      for (let i = 1; i <= count; i++) expect(times(p, `media/p${i}.jpg`)).toBe(1);
      expect(p.indexOf('p1.jpg')).toBeLessThan(p.indexOf(`p${count}.jpg`));
    });
  }

  it('text on a later one', async () => {
    const h = build();
    const a = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(pic(1), mine); a.done(true);
    const b = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(`${ASK}\n${pic(2)}`, mine); b.done(true);
    await tick();
    expect(h.calls).toHaveLength(1);
    expect(times(h.calls[0], 'media/p1.jpg')).toBe(1);
    expect(times(h.calls[0], 'media/p2.jpg')).toBe(1);
  });

  it('mode on: one Send is one turn, whichever line comes first', async () => {
    const h = build({ mode: 'on' });
    const a = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(pic(1), mine); a.done(true);
    const b = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(`${ASK}\n${pic(2)}`, mine); b.done(true);
    await tick();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toContain('media/p1.jpg');
    expect(h.calls[0]).toContain(ASK);
  });

  it('one upload fails: the turn runs with the rest', async () => {
    const h = build();
    const a = h.batches.expect('chat-1', { id: 'b1', count: 3 });
    await h.say(`${ASK}\n${pic(1)}`, mine); a.done(true);
    h.batches.expect('chat-1', { id: 'b1', count: 3 }).done(false);
    const c = h.batches.expect('chat-1', { id: 'b1', count: 3 });
    await h.say(pic(3), mine); c.done(true);
    await tick();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toContain('media/p3.jpg');
  });

  it('an upload that never starts: the turn runs after the idle limit', async () => {
    const h = build();
    const a = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(`${ASK}\n${pic(1)}`, mine); a.done(true);
    await tick(14_000);
    expect(h.calls).toHaveLength(0);
    await tick(2_000);
    expect(h.calls).toHaveLength(1);
  });

  it('no text, no wake: nothing runs', async () => {
    const h = build();
    for (let i = 1; i <= 2; i++) { const p = h.batches.expect('chat-1', { id: 'b1', count: 2 }); await h.say(pic(i), mine); p.done(true); }
    await tick(600_000);
    expect(h.calls).toHaveLength(0);
  });

  it("another person's picture during a Send is not joined and waits for nothing", async () => {
    const h = build();
    const a = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(`${ASK}\n${pic(1)}`, mine); a.done(true);
    await h.say(`${ASK} tambien\n${pic(9)}`, { senderName: 'Beto', senderId: 'u-2' });
    const b = h.batches.expect('chat-1', { id: 'b1', count: 2 });
    await h.say(pic(2), mine); b.done(true);
    await tick();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]).toContain('media/p2.jpg');
    expect(h.calls[0]).not.toContain('media/p9.jpg');
    expect(h.calls[1]).toContain('media/p9.jpg');
  });
});

describe('an album sent from a phone', () => {
  it('two people at once: each turn has its own album', async () => {
    const h = build();
    const beto = { senderName: 'Beto', senderId: 'u-2', album: 'g2' };
    await h.say(`${ASK}\n${pic(1)}`, { album: 'g1' });
    await h.say(`${ASK} tambien\n${pic(3)}`, beto);
    await h.say(pic(2), { album: 'g1' });
    await h.say(pic(4), beto);
    expect(h.calls).toHaveLength(0);
    await tick(5_000);
    await h.spine.idle();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]).toContain('media/p2.jpg');
    expect(h.calls[0].split('ACCUMULATED')[0]).not.toContain('media/p4.jpg');
    expect(h.calls[1]).toContain('media/p4.jpg');
  });

  it('a lone picture is not held', async () => {
    const h = build();
    await h.say(`${ASK}\n${pic(1)}`);
    expect(h.calls).toHaveLength(1);
  });
});

describe('mode accum: a line written while a turn runs', () => {
  it('before the reply: the next turn gets it once', async () => {
    const h = build();
    h.ctl.hold = true;
    await h.say(ASK);
    await h.say('a mitad');
    h.ctl.hold = false;
    await h.release();
    await h.say('despues');
    await h.say(ASK);
    expect(times(h.calls[1], 'a mitad')).toBe(1);
    expect(times(h.calls[1], 'despues')).toBe(1);
    await h.say(ASK);
    expect(h.calls[2]).not.toContain('a mitad');
    expect(h.calls[2]).not.toContain('despues');
  });

  it('a silent turn', async () => {
    const h = build();
    h.ctl.hold = true; h.ctl.silent = true;
    await h.say(ASK);
    await h.say('a mitad');
    h.ctl.hold = false;
    await h.release();
    await h.say(ASK);
    expect(times(h.calls[1], 'a mitad')).toBe(1);
  });

  it('queued turns: each line once, a queued trigger only as its own prompt', async () => {
    const h = build();
    h.ctl.hold = true;
    await h.say(`${ASK} uno`);
    await h.say(`${ASK} dos`);
    await h.say('suelto');
    await h.say(`${ASK} tres`);
    h.ctl.hold = false;
    await h.release();
    await h.spine.idle();
    expect(h.calls).toHaveLength(3);
    expect(times(h.calls[1], 'suelto')).toBe(1);
    expect(h.calls[1]).not.toContain('mira esto tres');
    expect(h.calls[2]).not.toContain('suelto');
    expect(times(h.calls[2], 'mira esto tres')).toBe(1);
  });

  it('across a restart', async () => {
    let saved = {};
    const store = { load: () => saved, save: (o) => { saved = JSON.parse(JSON.stringify(o)); } };
    const h = build({ store });
    h.ctl.hold = true;
    await h.say(ASK);
    await h.say('a mitad');
    h.ctl.hold = false;
    await h.release();
    const again = build({ store, transcript: h.rec });
    await again.say(ASK);
    expect(times(again.calls[0], 'a mitad')).toBe(1);
  });

  it('the transcript archived in between: the new file as it is', async () => {
    const h = build();
    await h.say(ASK);
    h.rec.text = '';
    await h.say('nuevo');
    await h.say(ASK);
    expect(times(h.calls[1], 'nuevo')).toBe(1);
  });

  it('a steered line and a mid-turn line: neither is repeated', async () => {
    const h = build({ allow: true });
    h.ctl.hold = true;
    await h.say(`${ASK} uno`);
    await h.say('suelto');
    await h.say(`${ASK} dirigido`);
    await h.say('tardio');
    h.ctl.hold = false;
    await h.release();
    expect(h.steered).toHaveLength(1);
    expect(h.steered[0]).toContain('suelto');
    await h.say(ASK);
    expect(h.calls[1]).not.toContain('suelto');
    expect(h.calls[1]).not.toContain('dirigido');
    expect(times(h.calls[1], 'tardio')).toBe(1);
  });
});

describe('what was read, across turns', () => {
  const head = (n, body) => formatDispatchLine({ senderName: 'Ana', chatName: 'grupo', node: 'wa', body, ts: T, msgId: `x${n}` });
  const own = (body, extra = {}) => replyLine({ being: 'e', body, chatName: 'grupo', node: 'wa', now: new Date(T), ...extra });
  const since = (blocks, read) => contextSinceLastTurn(blocks.join('\n\n'), { being: 'e', reads: [readMarks(read.join('\n\n'))] }).blocks;

  it('a reply written elsewhere: what was read does not come again', () => {
    const read = [head(1, 'uno'), head(2, 'dos')];
    expect(since([...read, head(3, 'tres')], read)).toEqual([head(3, 'tres')]);
  });

  it('a day mark among lines already read does not come alone', () => {
    const read = [head(1, 'uno'), '[ 2026-07-27 ]', head(2, 'dos')];
    expect(since([...read, own('ok')], read)).toEqual([]);
  });

  it('a rethread line is not read past', () => {
    const read = [head(1, 'uno')];
    expect(since([...read, head(2, 'dos'), own('ok'), own(`${RETHREAD_NOTE}; x`, { surfaced: false })], read)).toEqual([]);
  });

  it('a read line edited away: the others still count', () => {
    const read = [head(1, 'uno'), head(2, 'dos')];
    expect(since([read[1], head(3, 'tres'), own('ok')], read)).toEqual([head(3, 'tres')]);
  });
});
