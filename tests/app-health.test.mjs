// app-health.test.mjs — when a network of the node counts as down for the phone, and when it is said to be back (app-health.mjs),
// then the same through /app/events?health=1 on a real loopback server. No real waiting: the clock is a number.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createHealthWatch, DOWN_MS } from '../src/bridges/app-health.mjs';
import { PING_MS } from '../src/bridges/limb-panel.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { createSignal } from './event-signal.mjs';

const MIN = 60_000;
const ok = { spine: 'ok', beeper: 'ok', http: 'ok' };
const down = { spine: 'ok', beeper: 'down', http: 'ok' };

describe('createHealthWatch', () => {
  const make = (t0 = 1_000_000) => { const c = { t: t0 }; return { c, w: createHealthWatch({ now: () => c.t }) }; };
  // Time passing as the keepalive sees it: an observation every PING_MS; the events said meanwhile.
  const pass = (c, w, ms, h) => { const out = []; for (let t = 0; t < ms; t += PING_MS) { c.t += Math.min(PING_MS, ms - t); out.push(...w.observe(h)); } return out; };

  it('says nothing while everything is ok', () => {
    const { c, w } = make();
    expect(w.observe(ok)).toEqual([]);
    expect(pass(c, w, 60 * MIN, ok)).toEqual([]);
  });

  it('a limb down for less than DOWN_MS is never said, nor its return: an upgrade restart is not an alarm', () => {
    const { c, w } = make();
    expect(w.observe(down)).toEqual([]);
    expect(pass(c, w, DOWN_MS - 1, down)).toEqual([]);
    expect(pass(c, w, 1_000, ok)).toEqual([]);
    expect(w.snapshot(ok).map((e) => e.state)).toEqual(['ok', 'ok', 'ok']);
  });

  it('down for DOWN_MS: said once, with the time it was first seen down', () => {
    const { c, w } = make();
    w.observe(down);
    const since = c.t;
    const said = pass(c, w, DOWN_MS, down);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ limb: 'beeper', state: 'down', since });
    expect(pass(c, w, 30 * MIN, down)).toEqual([]);
  });

  it('said back once, with when it went down', () => {
    const { c, w } = make();
    w.observe(down);
    const since = c.t;
    pass(c, w, 7 * MIN, down);
    const back = pass(c, w, MIN, ok);
    expect(back).toEqual([{ limb: 'beeper', state: 'ok', since, at: back[0].at }]);
    expect(pass(c, w, MIN, ok)).toEqual([]);
  });

  it('a blip inside the wait restarts the wait', () => {
    const { c, w } = make();
    w.observe(down);
    pass(c, w, DOWN_MS - MIN, down);
    w.observe(ok);
    c.t += PING_MS;
    w.observe(down);
    expect(pass(c, w, DOWN_MS - PING_MS, down)).toEqual([]);
  });

  it('limbs are judged apart', () => {
    const { c, w } = make();
    w.observe({ beeper: 'down', http: 'ok' });
    expect(pass(c, w, DOWN_MS, { beeper: 'down', http: 'down' }).map((e) => e.limb)).toEqual(['beeper']);
    expect(pass(c, w, DOWN_MS, { http: 'down' }).map((e) => e.limb)).toEqual(['http']);
  });

  it('snapshot() is every limb as it is now: down if said down, ok if up, nothing for a down not yet said', () => {
    const { c, w } = make();
    w.observe(down);
    expect(w.snapshot(down).map((e) => `${e.limb}:${e.state}`)).toEqual(['spine:ok', 'http:ok']);
    pass(c, w, DOWN_MS, down);
    const since = c.t - DOWN_MS;
    expect(w.snapshot(down)).toEqual([
      { limb: 'spine', state: 'ok', since: 0, at: c.t },
      { limb: 'beeper', state: 'down', since, at: c.t },
      { limb: 'http', state: 'ok', since: 0, at: c.t },
    ]);
    c.t += MIN;
    expect(w.snapshot(ok).find((e) => e.limb === 'beeper')).toEqual({ limb: 'beeper', state: 'ok', since, at: c.t });
  });

  it('a new process that never said down still says ok for every limb that is up', () => {
    const { c, w } = make();
    expect(w.snapshot(ok)).toEqual(['spine', 'beeper', 'http'].map((limb) => ({ limb, state: 'ok', since: 0, at: c.t })));
  });

  it('a run seen down, then not observed for a while, starts again: no "down" with an old hour', () => {
    const { c, w } = make();
    w.observe(down);
    c.t += 3 * PING_MS + 1;   // every stream closed; the limb came back and went down again unseen
    expect(w.observe(down)).toEqual([]);
    expect(pass(c, w, DOWN_MS - PING_MS, down)).toEqual([]);
    const said = pass(c, w, PING_MS, down);
    expect(said).toHaveLength(1);
    expect(said[0].since).toBe(c.t - DOWN_MS);
  });

  it('a limb said down stays said across a gap', () => {
    const { c, w } = make();
    w.observe(down);
    pass(c, w, DOWN_MS, down);
    c.t += 10 * PING_MS;
    expect(w.observe(down)).toEqual([]);
    expect(w.snapshot(down).find((e) => e.limb === 'beeper').state).toBe('down');
  });

  it('only "down" is down: a value it does not know is not an outage', () => {
    const { c, w } = make();
    w.observe({ beeper: 'weird' });
    expect(pass(c, w, DOWN_MS * 2, { beeper: 'weird' })).toEqual([]);
  });
});

describe('GET /app/events?health=1', () => {
  const { emit, until: waitUntil } = createSignal();
  const live = [];
  afterEach(async () => { while (live.length) await live.pop()(); });

  async function node() {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-health-'));
    const port = await freeSafeHttpPort();
    const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
    const c = { t: 5_000_000, health: ok };
    const b = await startAppBridge({
      port, stateDir: dir, devices, node: () => ({ name: 'kg', version: '0.2.0' }), status: async () => ({ node: 'kg', beings: [] }),
      beingOf: () => null, onChat: async () => {}, beingsFor: async () => [], onIncoming: () => {}, onLog: () => {},
      now: () => c.t, health: () => c.health,
    });
    live.push(async () => { await b.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${port}/app/`;
    const pair = async (guest = false) => {
      const code = devices.issue(guest ? null : 'pixel', guest ? { guest: 'Maria' } : undefined).code;
      const r = await fetch(`${base}pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, device: 'Pixel 8' }) });
      return (await r.json()).token;
    };
    return { b, c, base, pair };
  }

  function stream(href, token) {
    const ac = new AbortController(), events = [], st = { pings: 0 };
    const done = (async () => {
      const res = await fetch(href, { signal: ac.signal, headers: { Authorization: `Bearer ${token}` } });
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const d = block.split('\n').find((l) => l.startsWith('data: '));
          if (d) events.push(JSON.parse(d.slice(6))); else if (block.startsWith(': ping')) st.pings++;
          emit();
        }
      }
    })().catch(() => {});
    live.push(() => { ac.abort(); return done; });
    return { events, st, until: (f) => waitUntil(() => { if (!f()) throw new Error('not yet'); }) };
  }
  // A ping before the stream is in the feeds is lost, so ask again until one comes back (I/O sync only; the clock stays a number).
  // Time as the keepalive sees it: a ping every PING_MS, all in order.
  const pass = (b, c, ms) => { for (let t = 0; t < ms; t += PING_MS) { c.t += Math.min(PING_MS, ms - t); b.ping(); } };
  const barrier = async (s, b) => {
    const n = s.st.pings + 1;
    for (let i = 0; i < 500 && s.st.pings < n; i++) { b.ping(); await new Promise((r) => setTimeout(r, 10)); }
    expect(s.st.pings).toBeGreaterThanOrEqual(n);
  };

  it('an operator stream gets {health} once when a limb has been down for DOWN_MS, and once when it is back', async () => {
    const { b, c, base, pair } = await node();
    const s = stream(`${base}events?health=1`, await pair());
    await barrier(s, b);
    expect(s.events.map((e) => e.health.state)).toEqual(['ok', 'ok', 'ok']);   // the state of every limb at open
    s.events.length = 0;
    c.health = down;
    await barrier(s, b);
    const since = c.t;
    pass(b, c, DOWN_MS - PING_MS);
    await barrier(s, b);
    expect(s.events).toEqual([]);
    pass(b, c, PING_MS);
    await barrier(s, b);
    await barrier(s, b);
    expect(s.events).toEqual([{ health: { limb: 'beeper', state: 'down', since, at: c.t } }]);
    c.health = ok;
    pass(b, c, 2 * MIN);
    await barrier(s, b);
    await barrier(s, b);
    expect(s.events).toHaveLength(2);
    expect(s.events[1]).toMatchObject({ health: { limb: 'beeper', state: 'ok', since } });
  });

  it('a stream opened without ?health=1 hears nothing of it (an older app); a guest never does', async () => {
    const { b, c, base, pair } = await node();
    const old = stream(`${base}events`, await pair());
    const guest = stream(`${base}events?health=1`, await pair(true));
    c.health = down;
    await barrier(old, b);
    pass(b, c, DOWN_MS);
    await barrier(old, b);
    await barrier(guest, b);
    expect(old.events).toEqual([]);
    expect(guest.events).toEqual([]);
  });

  it('a stream opened while a limb is said down is told every limb as it is, in the health order', async () => {
    const { b, c, base, pair } = await node();
    const token = await pair();
    const first = stream(`${base}events?health=1`, token);
    await barrier(first, b);
    first.events.length = 0;
    c.health = down;
    await barrier(first, b);
    pass(b, c, DOWN_MS);
    await barrier(first, b);
    await first.until(() => first.events.length === 1);
    const late = stream(`${base}events?health=1`, token);
    await late.until(() => late.events.length === 3);
    expect(late.events.map((e) => `${e.health.limb}:${e.health.state}`)).toEqual(['spine:ok', 'beeper:down', 'http:ok']);
    expect(late.events[1]).toEqual(first.events[0]);
    await barrier(late, b);
    expect(late.events).toHaveLength(3);
  });

  it('said down, then the node restarts (a new bridge) with the limb up: the stream opening is told ok for it', async () => {
    const one = await node();
    const token = await one.pair();
    const s1 = stream(`${one.base}events?health=1`, token);
    await barrier(s1, one.b);
    one.c.health = down;
    await barrier(s1, one.b);
    pass(one.b, one.c, DOWN_MS);
    await barrier(s1, one.b);
    await s1.until(() => s1.events.some((e) => e.health.state === 'down'));
    const since = s1.events.find((e) => e.health.state === 'down').health.since;
    const two = await node();   // the restarted process: an empty watch, everything up
    const s2 = stream(`${two.base}events?health=1`, await two.pair());
    await s2.until(() => s2.events.length === 3);
    expect(s2.events.find((e) => e.health.limb === 'beeper').health).toMatchObject({ state: 'ok' });
    expect(since).toBeGreaterThan(0);
  });
});
