// http-answers.test.mjs — a being message on the chatbox says which visitor lines it answers (`answers`), so the widget can
// keep the warm-up answer hidden when the visitor's typed line was NOT taken into that turn. The real limb, the real sender and
// the real steer path, joined as the port joins them (tag.replyTo / tag.answers -> replyToMessageID / answers).
import { describe, it, expect, afterEach } from 'vitest';
import { startHttpBridge } from '../src/bridges/http.mjs';
import { createSender } from '../src/spine/sender.mjs';
import { createTurns } from '../src/spine/turns.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

async function rig() {
  const port = await freeSafeHttpPort();
  const got = [];
  const b = await startHttpBridge({ port, clients: { acme: { being: 'ed' } }, onIncoming: (text, from) => got.push({ text, from }), onLog: () => {} });
  live.push(() => b.stop());
  const base = `http://127.0.0.1:${port}/chat/acme/`;
  const post = async (body) => (await fetch(`${base}messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const read = async (session, since = 0) => (await (await fetch(`${base}messages?session=${session}&since=${since}`)).json());
  // the port's own mapping: the tag's replyTo / answers reach the limb as replyToMessageID / answers
  const bridge = {
    send: (chat, text, o = {}) => b.send(text, { chatId: chat, replyToMessageID: o.replyTo ?? null, answers: o.answers ?? [] }),
    startStream: (chat, init, o = {}) => {
      const h = b.startStreamMessage(init, { chatId: chat, replyToMessageID: o.replyTo ?? null, answers: o.answers ?? [] });
      return { update: (t) => h.update(t), finish: (t) => h.finish(t), get delivered() { return h.delivered; }, answers: (ids) => h.answers(ids) };
    },
  };
  const sender = createSender({ bridge });
  const start = await post({ text: 'hola' });                // the opening phrase
  const chatId = got[0].from.chatId;
  const KEY = 'ed:http:chat';
  const steers = [];
  const brain = { async allowNewInput() { return 'any'; }, steer: async () => { let settle; const ack = new Promise((r) => { settle = r; }); steers.push(settle); return { ack }; } };
  const turns = createTurns({ brain, bridge: { async react() { return true; } }, peerMouth: { route: async () => null, mouthIsElsewhere: () => false }, log: { line: () => {} } });
  const typed = async (text) => {
    const m = (await post({ session: start.session, text })).message;
    const ev = { surface: 'http', chatId, senderId: chatId, body: text, line: text, msgId: m.id };
    return { m, ev };
  };
  return { b, base, got, start, chatId, sender, turns, KEY, steers, typed, read, post };
}
const beingOf = async (r, since = 0) => (await r.read(r.start.session, since)).messages.filter((m) => m.from === 'being');

describe('http limb — a being message says which visitor lines it answers', () => {
  it('a plain turn: answers = [its line id]', async () => {
    const r = await rig();
    const out = r.sender.open(r.chatId, { being: 'ed', replyTo: r.start.message.id });
    await out.finish({ text: 'hola, bienvenido' });
    const [m] = await beingOf(r);
    expect(m).toMatchObject({ from: 'being', text: 'hola, bienvenido', done: true, answers: [r.start.message.id] });
    expect(Object.keys(m).sort()).toEqual(['answers', 'done', 'from', 'id', 'seq', 'text']);
  });

  it('visitor and support lines carry no answers; a message with no turn behind it carries none (the old rule)', async () => {
    const r = await rig();
    const lines = (await r.read(r.start.session)).messages;
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toHaveProperty('answers');
    await r.sender.open(r.chatId, { being: 'ed' }).finish({ text: 'no line behind it' });
    expect((await beingOf(r))[0]).not.toHaveProperty('answers');
  });

  it('MAIN CASE: the steer is NOT ingested — the warm-up answer answers only the opening line, the self-turn answer answers the typed one', async () => {
    const r = await rig();
    const out = r.sender.open(r.chatId, { being: 'ed', replyTo: r.start.message.id });
    r.turns.setLive(r.KEY, { senderId: r.chatId, chatId: r.chatId, out });
    out.update('hola, ');
    const { m: q, ev } = await r.typed('what do you sell?');
    expect(await r.turns.steerLiveTurn({ to: 'ed', ev, turnKey: r.KEY })).toBe(true);
    r.steers[0]({ ok: false, reason: 'the turn ended before the CLI ingested it' });
    await flush();
    await out.finish({ text: 'hola, bienvenido' });
    let [warm] = await beingOf(r);
    expect(warm.answers).toEqual([r.start.message.id]);

    // the CLI answers the typed line in a turn of its own: wakeOnBackground asks for the ids by text
    const ids = r.turns.steeredIds('ed', r.chatId, ['what do you sell?']);
    expect(ids).toEqual([q.id]);
    await r.sender.open(r.chatId, { being: 'ed', answers: ids }).finish({ text: 'we sell tea' });
    const said = await beingOf(r);
    expect(said.map((m) => m.answers)).toEqual([[r.start.message.id], [q.id]]);
  });

  it('an INGESTED steer: the warm-up answer answers both, the change rides a bumped seq through GET and SSE', async () => {
    const r = await rig();
    const out = r.sender.open(r.chatId, { being: 'ed', replyTo: r.start.message.id });
    r.turns.setLive(r.KEY, { senderId: r.chatId, chatId: r.chatId, out });
    out.update('hola, ');
    const first = (await beingOf(r))[0];
    expect(first).toMatchObject({ done: false, answers: [r.start.message.id] });
    const ac = new AbortController();
    const res = await fetch(`${r.base}events?session=${r.start.session}&since=${first.seq}`, { signal: ac.signal });
    const frames = [];
    const reading = (async () => { let buf = ''; for await (const c of res.body) { buf += new TextDecoder().decode(c); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const d = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: ')); buf = buf.slice(i + 2); if (d) frames.push(JSON.parse(d.slice(6))); } } })().catch(() => {});
    live.push(() => ac.abort());
    const { m: q, ev } = await r.typed('and the price?');
    await r.turns.steerLiveTurn({ to: 'ed', ev, turnKey: r.KEY });
    r.steers[0]({ ok: true });
    await flush();
    const [after] = await beingOf(r);
    expect(after.id).toBe(first.id);
    expect(after.answers).toEqual([r.start.message.id, q.id]);
    expect(after.seq).toBeGreaterThan(first.seq);
    for (let i = 0; i < 40 && !frames.some((f) => f.id === first.id && f.answers?.length === 2); i++) await new Promise((x) => setTimeout(x, 25));
    expect(frames.find((f) => f.id === first.id && f.answers?.length === 2)).toMatchObject({ seq: after.seq, answers: [r.start.message.id, q.id] });
    // a client that read up to the first version sees the change on its next read
    expect((await beingOf(r, first.seq))[0].answers).toEqual([r.start.message.id, q.id]);
    await out.finish({ text: 'hola, the price is 3' });
    expect((await beingOf(r))[0]).toMatchObject({ done: true, answers: [r.start.message.id, q.id] });
    // taken lines are not left for a self-turn
    expect(r.turns.steeredIds('ed', r.chatId, ['and the price?'])).toEqual([]);
  });

  it('an ack that lands before the message is open rides its first post', async () => {
    const r = await rig();
    const out = r.sender.open(r.chatId, { being: 'ed', replyTo: r.start.message.id, ambient: true });
    r.turns.setLive(r.KEY, { senderId: r.chatId, chatId: r.chatId, out });
    const { m: q, ev } = await r.typed('one more thing');
    await r.turns.steerLiveTurn({ to: 'ed', ev, turnKey: r.KEY });
    r.steers[0]({ ok: true });
    await flush();
    await out.finish({ text: 'done' });
    expect((await beingOf(r))[0].answers).toEqual([r.start.message.id, q.id]);
  });
});
