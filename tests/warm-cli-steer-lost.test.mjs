// A LINE HANDED TO A LIVE TURN THAT NEVER TOOK IT IS STILL ANSWERED, EXACTLY ONCE (live 2026-12-03, a
// chatbox node: 58 `steer NOT INGESTED` in 3 days, the visitor's line left unanswered).
// Measured behaviour modelled here (warm-cli-session.mjs header, 2026-08-30 / 09-09): a PURE-TEXT turn does not
// absorb a mid-flight line; after its own `result` the CLI opens a second `init`, echoes the line (isReplay) and
// answers it in a turn of its own. With no `pending` that answer reached no chat, and a turn() written right after
// could take its `result` as its own (one message late).
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { createWarmCliSession } from '../src/warm-cli-session.mjs';

// Fake CLI. A pure-text turn: every line written during it is queued; at the turn's `result` the queue drains as turns of
// the CLI's own, each `init` + echo + text + `result`. `agentic` echoes a mid-flight line inside the live turn.
function pureTextClaude({ agentic = false, dropQueued = false } = {}) {
  let proc = null, live = null;
  const queued = [];
  const written = [];
  const out = (o) => proc.stdout.emit('data', JSON.stringify(o) + '\n');
  const echo = (text) => out({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] } });
  const turnOf = (text) => {
    out({ type: 'system', subtype: 'init', session_id: 's1' });
    echo(text);
    out({ type: 'result', subtype: 'success', result: `answer:${text}`, session_id: 's1' });
  };
  const spawn = () => {
    proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
    proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
    proc.kill = () => {};
    proc.stdin = {
      write: (line) => {
        const text = JSON.parse(line).message.content.map((c) => c.text).join('');
        written.push(text);
        if (live) { if (agentic) echo(text); else queued.push(text); return; }
        live = text;                                   // the held turn: ends when finish() is called
        out({ type: 'system', subtype: 'init', session_id: 's1' });
        echo(text);
      },
      end: () => {},
    };
    return proc;
  };
  const finish = (result) => {
    const t = live; live = null;
    out({ type: 'result', subtype: 'success', result: result ?? `answer:${t}`, session_id: 's1' });
    if (!dropQueued) for (const q of queued.splice(0)) turnOf(q);   // the CLI's own next turn(s)
  };
  return { spawn, written, finish, turnOf, out };
}
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

describe('warm-cli-session — a steered line the turn ended without taking', () => {
  it('THE LIVE SEQUENCE: warm-up turn, a steer handed, the turn ends with no echo — the CLI answers it on its own and it is reported up ONCE; the next real turn gets its OWN answer', async () => {
    const f = pureTextClaude();
    const done = [];
    const s = createWarmCliSession({ spawn: f.spawn, onBackgroundDone: (i) => done.push(i) });
    const t1 = s.turn('hola');
    await tick();
    const h = s.inject('are you there?');
    expect(h).toBeTruthy();
    f.finish('hola!');
    expect(await t1).toMatchObject({ text: 'hola!' });
    expect(await h.ack).toMatchObject({ ok: false });
    // the next real line arrives before the CLI's own turn has started: it waits behind it
    const t2 = s.turn('second');
    await tick();
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ steered: ['are you there?'], reply: 'answer:are you there?' });
    expect(f.written).toEqual(['hola', 'are you there?', 'second']);
    f.out({ type: 'system', subtype: 'init', session_id: 's1' });   // `second`'s own turn
    f.out({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'second' }] } });
    f.out({ type: 'result', subtype: 'success', result: 'answer:second', session_id: 's1' });
    expect(await t2).toMatchObject({ text: 'answer:second' });
    expect(done).toHaveLength(1);                                    // answered exactly once
    s.close();
  });

  it('the CLI never runs the leftover line: after the start window the being is asked to answer it (once)', async () => {
    const f = pureTextClaude({ dropQueued: true });
    const done = [];
    const s = createWarmCliSession({ spawn: f.spawn, onBackgroundDone: (i) => done.push(i) });
    const t1 = s.turn('hola');
    await tick();
    s.inject('lost line');
    f.finish();
    await t1;
    expect(done).toEqual([]);
    await new Promise((r) => setTimeout(r, 5200));
    expect(done).toEqual([{ steered: ['lost line'] }]);
    s.close();
  }, 15000);

  it('LOCK: an ingested steer (echo seen) is answered inside the live turn — no extra turn, nothing reported up', async () => {
    const f = pureTextClaude({ agentic: true });
    const done = [];
    const s = createWarmCliSession({ spawn: f.spawn, onBackgroundDone: (i) => done.push(i) });
    const t1 = s.turn('work');
    await tick();
    const h = s.inject('actually do X');
    f.finish('did X');
    expect(await h.ack).toEqual({ ok: true });
    expect(await t1).toMatchObject({ text: 'did X' });
    await tick();
    expect(done).toEqual([]);
    expect(await Promise.race([s.turn('next').then(() => 'ran'), tick().then(() => 'waited')])).toBe('waited');
    s.close();
  });

  it('LOCK: a refused steer (nothing in flight) is false, and queues as today', () => {
    const f = pureTextClaude();
    const s = createWarmCliSession({ spawn: f.spawn });
    expect(s.inject('too early')).toBe(false);
    s.close();
  });

  it('two steered lines the CLI answers in two turns: each is reported up once, in order', async () => {
    const f = pureTextClaude();
    const done = [];
    const s = createWarmCliSession({ spawn: f.spawn, onBackgroundDone: (i) => done.push(i) });
    const t1 = s.turn('hola');
    await tick();
    s.inject('one'); s.inject('two');
    f.finish();
    await t1;
    await tick();
    expect(done.map((d) => [d.steered, d.reply])).toEqual([[['one'], 'answer:one'], [['two'], 'answer:two']]);
    s.close();
  });
});
