import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { createKokoroHost } from '../src/tools/synthesizer.mjs';

const cfg = { pythonPath: 'py', modelPath: 'm.onnx', voicesPath: 'v.bin' };
const req = (n) => ({ text_path: `t${n}.txt`, wav_path: `o${n}.wav`, voice: 'ef_dora', lang: 'es' });
const tick = () => new Promise((r) => setImmediate(r));

function fakeSpawner() {
  const children = [];
  const spawn = (cmd, args) => {
    const c = new EventEmitter();
    c.pid = 1000 + children.length;
    c.cmd = cmd; c.args = args; c.written = []; c.killed = false;
    c.stdout = new EventEmitter();
    c.stdin = { write: (s) => { c.written.push(JSON.parse(s)); } };
    c.kill = () => { c.killed = true; };
    c.reply = (o) => c.stdout.emit('data', Buffer.from(JSON.stringify(o) + '\n'));
    children.push(c);
    return c;
  };
  return { spawn, children };
}

function fakeTimers() {
  const t = [];
  return {
    setTimer: (fn) => { const h = { fn, cleared: false }; t.push(h); return h; },
    clearTimer: (h) => { h.cleared = true; },
    fire: () => t.filter((h) => !h.cleared).forEach((h) => { h.cleared = true; h.fn(); }),
  };
}

const noPrio = () => {};

describe('createKokoroHost', () => {
  it('reuses one child across requests', async () => {
    const { spawn, children } = fakeSpawner();
    const host = createKokoroHost({ spawn, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    await tick();
    children[0].reply({ ok: true });
    await a;
    const b = host.render(cfg, req(2));
    await tick();
    children[0].reply({ ok: true });
    await b;
    expect(children).toHaveLength(1);
    expect(children[0].args.slice(1)).toEqual(['m.onnx', 'v.bin']);
    expect(children[0].written).toEqual([req(1), req(2)]);
  });

  it('serializes: the second request is written only after the first reply', async () => {
    const { spawn, children } = fakeSpawner();
    const host = createKokoroHost({ spawn, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    const b = host.render(cfg, req(2));
    await tick();
    expect(children[0].written).toHaveLength(1);
    children[0].reply({ ok: true });
    await a;
    await tick();
    expect(children[0].written).toHaveLength(2);
    children[0].reply({ ok: true });
    await b;
  });

  it('a render error reply rejects but keeps the child', async () => {
    const { spawn, children } = fakeSpawner();
    const host = createKokoroHost({ spawn, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    await tick();
    children[0].reply({ ok: false, error: 'bad voice' });
    await expect(a).rejects.toThrow('bad voice');
    const b = host.render(cfg, req(2));
    await tick();
    children[0].reply({ ok: true });
    await b;
    expect(children).toHaveLength(1);
  });

  it('death rejects the request and the next one respawns', async () => {
    const { spawn, children } = fakeSpawner();
    const host = createKokoroHost({ spawn, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    await tick();
    children[0].emit('exit', 1);
    await expect(a).rejects.toThrow('exited');
    const b = host.render(cfg, req(2));
    await tick();
    expect(children).toHaveLength(2);
    children[1].reply({ ok: true });
    await b;
  });

  it('timeout kills that child, rejects, and respawns on the next request', async () => {
    const { spawn, children } = fakeSpawner();
    const timers = fakeTimers();
    const host = createKokoroHost({ spawn, ...timers, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    await tick();
    timers.fire();
    await expect(a).rejects.toThrow('timed out');
    expect(children[0].killed).toBe(true);
    const b = host.render(cfg, req(2));
    await tick();
    expect(children).toHaveLength(2);
    children[1].reply({ ok: true });
    await b;
  });

  it('changed model path starts a new process and stops the old one', async () => {
    const { spawn, children } = fakeSpawner();
    const host = createKokoroHost({ spawn, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    await tick();
    children[0].reply({ ok: true });
    await a;
    const b = host.render({ ...cfg, modelPath: 'other.onnx' }, req(2));
    await tick();
    expect(children[0].killed).toBe(true);
    expect(children).toHaveLength(2);
    children[1].reply({ ok: true });
    await b;
  });

  it('stop() kills the child and rejects an in-flight request', async () => {
    const { spawn, children } = fakeSpawner();
    const host = createKokoroHost({ spawn, setPriority: noPrio });
    const a = host.render(cfg, req(1));
    await tick();
    host.stop();
    await expect(a).rejects.toThrow('stopped');
    expect(children[0].killed).toBe(true);
  });
});
