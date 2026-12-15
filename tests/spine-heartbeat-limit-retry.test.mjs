// A daily agent beat whose turn fails on a usage/rate limit is re-fired ONCE shortly after the stated reset.
import { describe, it, expect } from 'vitest';
import { createHeartbeatLoader, parseLimitReset } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';

const LIMIT = "the turn failed: You've hit your 5-hour limit · resets 12:20am (America/New_York)";
const T2200 = Date.UTC(2026, 11, 15, 3, 0);            // 22:00 EST on 12-14
const RESET = Date.UTC(2026, 11, 15, 5, 20);           // 00:20 EST on 12-15 is 05:20Z
const RETRY = RESET + 60_000;
const flush = () => new Promise((r) => setTimeout(r, 0));

function build({ results, daily = '22:00' }) {
  const logs = [], turns = [];
  let clock = T2200;
  const files = new Map();
  const io = {
    writeFile: async (p, c) => { files.set(p, c); }, mkdir: async () => {},
    readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); },
  };
  const resolver = createConfigResolver({
    getConfig: () => ({ agents: { e: {} } }), egptHome: '/home', io: { readFile: io.readFile, readdir: async () => [], stat: async () => null },
    listEntityDirs: async () => [{ dir: '/home/conversations/whatsapp/an', ns: 'whatsapp/an' }],
    readEntityConfig: async () => ({ heartbeats: { dojo: { daily, time_zone: 'America/New_York', agent: 'e', prompt: 'check' } } }),
  });
  const registry = createHeartbeats();
  const loader = createHeartbeatLoader({
    resolver, egptHome: '/home', platform: 'linux', aliveMs: 0, io, now: () => clock, onLog: (m) => logs.push(m),
    dispatchTurn: async (t) => { turns.push(clock); const r = results.shift(); if (r) throw new Error(r); return { text: 'ok' }; },
  });
  return { loader, registry, logs, turns, at: (ms) => { clock = ms; }, run: async (ms) => { clock = ms; registry.runDue(ms); await flush(); await flush(); } };
}

describe('parseLimitReset', () => {
  it('reads the reset clock time in its zone, the next one after now', () => {
    expect(parseLimitReset(LIMIT, T2200)).toEqual({ limit: true, at: RESET });
    expect(parseLimitReset('limit… resets 12:20am (America/New_York)', RESET + 1).limit).toBe(false);   // not a limit message
    expect(parseLimitReset("You've hit your limit · resets 3pm (UTC)", Date.UTC(2026, 0, 1, 16, 0)).at).toBe(Date.UTC(2026, 0, 2, 15, 0));
  });
  it('a limit without a readable reset is limit:true, at:null; other errors are not limits', () => {
    expect(parseLimitReset("You've hit your 5-hour limit", T2200)).toEqual({ limit: true, at: null });
    expect(parseLimitReset('exited 3', T2200).limit).toBe(false);
  });
});

describe('a daily agent beat that fails on the usage limit', () => {
  it('schedules exactly one retry at the parsed reset (+1 min), logs it, and runs it once', async () => {
    const h = build({ results: [LIMIT] });
    h.loader.wrapRegistry(h.registry);
    await h.loader.collect();
    await h.loader.activate({ stats: () => ({}) });
    await h.run(T2200);
    expect(h.turns).toHaveLength(1);
    const failed = h.logs.find((l) => /FAILED/.test(l));
    expect(failed).toContain(`retry scheduled for ${new Date(RETRY).toISOString()}`);
    expect(h.logs.filter((l) => /retry scheduled/.test(l))).toHaveLength(2);   // the FAILED line and its own line
    await h.run(RETRY - 1000);
    expect(h.turns).toHaveLength(1);                 // not yet
    await h.run(RETRY);
    expect(h.turns).toHaveLength(2);                 // the retry
    await h.run(RETRY + 60_000);
    expect(h.turns).toHaveLength(2);                 // once
  });
  it('a retry that fails on the limit again schedules no second retry', async () => {
    const h = build({ results: [LIMIT, LIMIT] });
    h.loader.wrapRegistry(h.registry);
    await h.loader.collect(); await h.loader.activate({ stats: () => ({}) });
    await h.run(T2200); await h.run(RETRY); await h.run(RETRY + 3_600_000);
    expect(h.turns).toHaveLength(2);
  });
  it('an unreadable reset retries once after 60 minutes', async () => {
    const h = build({ results: ["You've hit your 5-hour limit"] });
    h.loader.wrapRegistry(h.registry);
    await h.loader.collect(); await h.loader.activate({ stats: () => ({}) });
    await h.run(T2200);
    await h.run(T2200 + 59 * 60_000); expect(h.turns).toHaveLength(1);
    await h.run(T2200 + 60 * 60_000); expect(h.turns).toHaveLength(2);
  });
  it('a reset that lands after the next scheduled fire schedules no retry; that fire runs instead', async () => {
    const h = build({ results: ["You've hit your limit · resets 10pm (America/New_York)"] });   // next 10pm is tomorrow's slot itself
    h.loader.wrapRegistry(h.registry);
    await h.loader.collect(); await h.loader.activate({ stats: () => ({}) });
    await h.run(T2200);
    expect(h.logs.find((l) => /FAILED/.test(l))).toMatch(/next scheduled fire comes first, no retry/);
    await h.run(T2200 + 3_600_000);
    expect(h.turns).toHaveLength(1);
    await h.run(T2200 + 24 * 3_600_000);
    expect(h.turns).toHaveLength(2);
  });
  it('a plain failure is not retried', async () => {
    const h = build({ results: ['boom'] });
    h.loader.wrapRegistry(h.registry);
    await h.loader.collect(); await h.loader.activate({ stats: () => ({}) });
    await h.run(T2200); await h.run(T2200 + 7_200_000);
    expect(h.turns).toHaveLength(1);
  });
});
