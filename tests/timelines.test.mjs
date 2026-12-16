// timelines.test.mjs — the operator's timelines (operator 2026-12-16): structural capture at the ingestion point from every
// surface, the orchestrator (cursor, map.md, digest) with a fake agent, the /timelines commands and the config check.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  process.env.EGPT_HOME = `${tmp}/egpt-timelines-home`;
});

import { createTimelines, parseTimelines, timelineLine } from '../src/spine/timelines.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { createRouter, isOwner } from '../src/spine/router.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { createCommands } from '../src/spine/commands.mjs';

const OP = '@an:beeper.com';
const T = Date.UTC(2026, 11, 16, 14, 5);            // 14:05 UTC, 2026-12-16
const CFG = { node_name: 'kg', networks: { telegram: { allowed_users: ['tg-op'] }, whatsapp: { allowed_users: [OP] } }, agents: { e: { handles: ['e'] } } };
const TL = { an: { who: ['operator'], chats: 'all' } };

// A bridge's `from`, per surface, as each bridge builds it (beeper.mjs, telegram.mjs, app.mjs, http.mjs).
const ident = createIdentity({ now: () => T });
const from = (over) => ({ chatId: '!room', chatName: 'Team Room', network: 'whatsapp', userId: OP, senderName: 'An', msgKey: 'm1', ts: T, isSender: false, authorized: false, atEStart: false, atEAnywhere: false, replyToBot: false, ...over });
const SURFACES = {
  'Beeper whatsapp':        from({ network: 'whatsapp', isSender: true, authorized: true }),
  'Beeper telegram':        from({ network: 'telegram', chatName: 'TG Group', isSender: true, authorized: true }),
  'Telegram bot limb':      from({ network: 'telegram', chatId: 'tg:-100', chatName: 'Bot Group', userId: 'tg-op', authorized: true }),
  'app limb':               from({ network: 'app', chatId: 'app:1', chatName: 'Phone', userId: 'dev-1', authorized: true }),
};
const build = (f, body = 'hello world', over = {}) => ident.build({ body, from: { ...f, ...over } });

function mk({ cfg = { ...CFG, timelines: TL }, fail = false, isOperator } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tl-'));
  const logs = [];
  const tl = createTimelines({
    getConfig: () => cfg, dir, node: 'kg', timeZone: 'America/Caracas', now: () => T,
    isOperator: isOperator ?? ((ev) => isOwner(ev, cfg)), onLog: (m) => logs.push(m),
    io: fail ? { appendFile: async () => { throw new Error('disk full'); } } : {},
  });
  return { tl, dir, logs, read: (name = 'an') => { try { return readdirSync(join(dir, name)).filter((f) => f.endsWith('.md') && f !== 'map.md').map((f) => [f, readFileSync(join(dir, name, f), 'utf8')]); } catch { return []; } } };
}

describe('capture — every surface, the operator only', () => {
  for (const [label, f] of Object.entries(SURFACES)) {
    it(`${label}: the operator's line lands in <day>.<node>.md with its network`, async () => {
      const { tl, read } = mk();
      await tl.capture(build(f));
      const [[file, text]] = read();
      expect(file).toBe('2026-12-16.kg.md');
      expect(text).toBe(`10:05 · ${f.network}/${f.chatName} · #${f.msgKey} · hello world\n`);   // Caracas is UTC-4
    });
  }

  it('Beeper telegram and the Telegram bot limb are told apart by their chats, both say telegram', async () => {
    const { tl, read } = mk();
    await tl.capture(build(SURFACES['Beeper telegram']));
    await tl.capture(build(SURFACES['Telegram bot limb'], 'second', { msgKey: 'm2' }));
    expect(read()[0][1].split('\n').filter(Boolean).map((l) => l.split(' · ')[1])).toEqual(['telegram/TG Group', 'telegram/Bot Group']);
  });

  it('other people, a chatbox visitor, a node-signed line and a being\'s line are not the operator\'s', async () => {
    const { tl, read } = mk();
    await tl.capture(build(from({ userId: 'someone', senderName: 'Eve' })));
    await tl.capture(build(from({ network: 'http', userId: 'visitor', senderName: 'V' })));
    await tl.capture(build(from({ isSender: true, authorized: true }), 'frame', { fromNode: 'do' }), { human: false });
    await tl.capture(build(from({ isSender: true, authorized: true }), 'being', { fromBeing: 'e' }), { human: true });
    expect(read()).toEqual([]);
  });

  it('who: a named sender (name or id) is captured as well; operator is not implied', async () => {
    const cfg = { ...CFG, timelines: { team: { who: ['Eve', 'id-9'] } } };
    const { tl, read } = mk({ cfg });
    await tl.capture(build(from({ userId: 'x', senderName: 'eve' }), 'by name', { msgKey: 'a' }));
    await tl.capture(build(from({ userId: 'id-9', senderName: 'Zed' }), 'by id', { msgKey: 'b' }));
    await tl.capture(build(from({ isSender: true, authorized: true }), 'operator', { msgKey: 'c' }));
    expect(read('team')[0][1].split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('chats: a list admits only those; { exclude } admits all but those', async () => {
    const only = mk({ cfg: { ...CFG, timelines: { an: { chats: ['Team Room'] } } } });
    const but = mk({ cfg: { ...CFG, timelines: { an: { chats: { exclude: ['team room'] } } } } });
    for (const x of [only, but]) {
      await x.tl.capture(build(SURFACES['Beeper whatsapp'], 'in', { msgKey: 'a' }));
      await x.tl.capture(build(SURFACES['Beeper telegram'], 'out', { msgKey: 'b' }));
    }
    expect(only.read()[0][1]).toContain('whatsapp/Team Room');
    expect(only.read()[0][1]).not.toContain('TG Group');
    expect(but.read()[0][1]).not.toContain('Team Room');
    expect(but.read()[0][1]).toContain('TG Group');
  });

  it('the double arrival (primary account and the mouth) is logged once; a re-upsert too', async () => {
    const { tl, read } = mk();
    const a = build(SURFACES['Beeper whatsapp'], 'same text', { msgKey: 'p1', msgHash: 'h-1' });
    const b = build(from({ network: 'whatsapp', isSender: false, authorized: true }), 'same text', { msgKey: 'mouth-77', msgHash: 'h-1' });
    await tl.capture(a); await tl.capture(b); await tl.capture(a);
    expect(read()[0][1].split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('day files follow the configured zone: 23:30 Caracas is still that day, 00:30 is the next', async () => {
    const { tl, read } = mk();
    await tl.capture(build(SURFACES['Beeper whatsapp'], 'late', { ts: Date.UTC(2026, 11, 17, 3, 30), msgKey: 'a' }));    // 23:30 on the 16th
    await tl.capture(build(SURFACES['Beeper whatsapp'], 'next', { ts: Date.UTC(2026, 11, 17, 4, 30), msgKey: 'b' }));    // 00:30 on the 17th
    expect(read().map(([f]) => f)).toEqual(['2026-12-16.kg.md', '2026-12-17.kg.md']);
  });

  it('edits and reactions are short lines; an attachment with no body names its file', async () => {
    const f = SURFACES['Beeper whatsapp'];
    expect(timelineLine(build(f, 'reacted 👍 to #12', { isReaction: true }), null)).toMatch(/^14:05 · whatsapp\/Team Room · #m1 · reacted 👍 to #12$/);
    expect(timelineLine(build(f, 'edited #12: new text', { isStageDirection: true }), null)).toContain('edited #12: new text');
    const media = build(f, '', {}); media.raw = { ...media.raw, network: 'whatsapp', fileName: 'quote.pdf' };
    expect(timelineLine(media, null)).toMatch(/· quote\.pdf$/);
    expect(timelineLine(build(f, 'a\nb'), null)).toContain('a ⏎ b');
  });

  it('a failing write is logged once and never throws', async () => {
    const { tl, logs } = mk({ fail: true });
    await expect(tl.capture(build(SURFACES['Beeper whatsapp'], 'x', { msgKey: 'a' }))).resolves.toBeDefined();
    await tl.capture(build(SURFACES['Beeper whatsapp'], 'y', { msgKey: 'b' }));
    expect(logs.filter((l) => l.includes('disk full'))).toHaveLength(1);
  });
});

describe('the ingestion point', () => {
  function spineWith(timelines) {
    let cb = null;
    const bridge = { onMessage(fn) { cb = fn; }, send() {}, emit: (m) => cb(m), stop() {} };
    const spine = createSpine({
      bridge, brain: { async turn() { return { text: '…' }; } }, identity: createIdentity({ now: () => T }),
      router: createRouter({ getAgents: () => CFG.agents, getConfig: () => ({ dispatch: { auto_default_mode: 'mention' } }) }),
      gating: { async decide() { return { mode: 'mention', receives: true, mayReply: false }; }, surfaces: () => true },
      sender: { open: () => ({ update() {}, fail() {}, async finish() {} }) },
      transcript: { logged: [], async log(ev) { this.logged.push(ev.body); } }, heartbeats: { runDue() {} },
      clock: { now: () => T }, timelines,
    });
    spine.start();
    return bridge;
  }
  it('feeds a real spine from Beeper, the Telegram bot and the app alike', async () => {
    const { tl, read } = mk();
    const bridge = spineWith(tl);
    for (const [i, f] of Object.values(SURFACES).entries()) await bridge.emit({ body: `line ${i}`, from: { ...f, msgKey: `k${i}` } });
    await bridge.emit({ body: 'stranger', from: from({ userId: 'z', msgKey: 'zz' }) });
    await tl.flush();
    expect(read()[0][1].split('\n').filter(Boolean).map((l) => l.split(' · ')[1])).toEqual(['whatsapp/Team Room', 'telegram/TG Group', 'telegram/Bot Group', 'app/Phone']);
  });
  it('a capture that throws or rejects never breaks the message', async () => {
    for (const capture of [() => { throw new Error('boom'); }, async () => { throw new Error('boom'); }]) {
      const bridge = spineWith({ capture });
      await expect(bridge.emit({ body: 'hi', from: SURFACES['Beeper whatsapp'] })).resolves.not.toThrow();
    }
  });
  it('the tick runs the timelines', async () => {
    const tick = vi.fn();
    let cb = null;
    const spine = createSpine({
      bridge: { onMessage(fn) { cb = fn; }, send() {}, stop() {} }, brain: { async turn() { return {}; } }, identity: createIdentity({}),
      router: createRouter({ getAgents: () => ({}), getConfig: () => ({}) }), gating: { async decide() { return {}; }, surfaces: () => true },
      sender: { open: () => ({}) }, transcript: { async log() {} }, heartbeats: { runDue() {} }, clock: { now: () => 5 }, timelines: { capture() {}, tick },
    });
    spine.tick();
    expect(tick).toHaveBeenCalledWith(5);
  });
});

describe('orchestrator', () => {
  const ORCH = { agent: 'e', configuration: 'opus-xhigh', every: '3h', to: 'An timeline' };
  const cfg = { ...CFG, timelines: { an: { who: ['operator'], chats: 'all', orchestrator: ORCH } } };
  function orch({ reply = '<map>MAP v1</map><digest>2 things changed; Eve waits on you.</digest>', posted = true } = {}) {
    const turns = [], posts = [];
    const x = mk({ cfg });
    let clock = T;
    x.tl = createTimelines({
      getConfig: () => cfg, dir: x.dir, node: 'kg', timeZone: null, now: () => clock, isOperator: (ev) => isOwner(ev, cfg), onLog: (m) => x.logs.push(m),
      turn: async (t) => { turns.push(t); return { text: typeof reply === 'function' ? reply(t) : reply }; },
      post: async (p) => { posts.push(p); return posted; },
    });
    return { ...x, turns, posts, at: (ms) => { clock = ms; } };
  }
  const say = (tl, n) => Promise.all(Array.from({ length: n }, (_, i) => tl.capture(build(SURFACES['Beeper whatsapp'], `thing ${i}`, { msgKey: `o${i}${Math.random()}` }))));
  const settle = async (tl) => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); await tl.flush(); };

  it('config: the orchestrator shape is validated; a bad entry is skipped and named', () => {
    const { timelines, problems } = parseTimelines({ timelines: {
      ok: { orchestrator: ORCH },
      'bad name': {}, nocad: { orchestrator: { agent: 'e', every: 'soon', to: 'x' } }, fast: { orchestrator: { agent: 'e', every: '5s', to: 'x' } },
      noto: { orchestrator: { agent: 'e', every: '1h' } }, noagent: { orchestrator: { every: '1h', to: 'x' } },
      chats: { chats: 7 }, who: { who: [] },
    } });
    expect(timelines.map((t) => t.name)).toEqual(['ok']);
    expect(timelines[0].orchestrator).toMatchObject({ agent: 'e', configuration: 'opus-xhigh', everyMs: 3 * 3600_000, to: 'An timeline' });
    expect(problems).toHaveLength(7);
    expect(parseTimelines({}).timelines).toEqual([]);
    expect(parseTimelines({ timelines: [] }).problems[0]).toMatch(/must be a map/);
  });

  it('runs a turn on the new lines + map, writes map.md, posts the digest, and moves the cursor', async () => {
    const o = orch();
    await say(o.tl, 2); await o.tl.flush();
    o.tl.tick(T);
    await settle(o.tl);
    expect(o.turns).toHaveLength(1);
    expect(o.turns[0]).toMatchObject({ name: 'an', agent: 'e', configuration: 'opus-xhigh', to: 'An timeline' });
    expect(o.turns[0].prompt).toContain('thing 0');
    expect(o.turns[0].prompt).toContain('(no map yet');
    expect(readFileSync(join(o.dir, 'an', 'map.md'), 'utf8')).toBe('MAP v1\n');
    expect(o.posts).toEqual([{ name: 'an', to: 'An timeline', text: '2 things changed; Eve waits on you.' }]);
    // nothing new → no second turn, even when due; then a new line → the next turn sees only it and the map
    o.at(T + 3 * 3600_000 + 1); o.tl.tick(T + 3 * 3600_000 + 1); await settle(o.tl);
    expect(o.turns).toHaveLength(1);
    await say(o.tl, 1); await o.tl.flush();
    o.at(T + 6 * 3600_000 + 2); o.tl.tick(T + 6 * 3600_000 + 2); await settle(o.tl);
    expect(o.turns).toHaveLength(2);
    expect(o.turns[1].prompt).toContain('MAP v1');
    expect(o.turns[1].prompt.match(/thing \d/g)).toHaveLength(1);
  });

  it('is not due before its cadence', async () => {
    const o = orch();
    await say(o.tl, 1); await o.tl.flush();
    o.tl.tick(T); await settle(o.tl);
    await say(o.tl, 1); await o.tl.flush();
    o.tl.tick(T + 3600_000); await settle(o.tl);
    expect(o.turns).toHaveLength(1);
  });

  it('a reply without <map> writes nothing and keeps the cursor, so the lines are tried again', async () => {
    const o = orch({ reply: 'I could not' });
    await say(o.tl, 1); await o.tl.flush();
    const p = await o.tl.prepare(o.tl.list()[0], { force: true });
    expect(await p.run()).toMatchObject({ ok: false });
    expect(existsSync(join(o.dir, 'an', 'map.md'))).toBe(false);
    expect(o.logs.join()).toMatch(/no <map>/);
    const again = await o.tl.prepare(o.tl.list()[0], { force: true });
    expect(again.lines).toBe(1);
  });

  it('a digest to a chat that does not exist is logged and skipped; the map is still written', async () => {
    const o = orch({ posted: false });
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.tl.list()[0], { force: true })).run();
    expect(readFileSync(join(o.dir, 'an', 'map.md'), 'utf8')).toBe('MAP v1\n');
    expect(o.logs.join()).toMatch(/not found — digest not posted/);
  });

  it('a lone … digest posts nothing', async () => {
    const o = orch({ reply: '<map>m</map><digest>…</digest>' });
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.tl.list()[0], { force: true })).run();
    expect(o.posts).toEqual([]);
  });

  it('the cursor survives a restart (state file), and a half-written last line waits', async () => {
    const o = orch();
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.tl.list()[0], { force: true })).run();
    const day = join(o.dir, 'an', '2026-12-16.kg.md');
    writeFileSync(day, readFileSync(day, 'utf8') + '10:09 · whatsapp/X · #z · half');   // no newline yet
    const again = createTimelines({ getConfig: () => cfg, dir: o.dir, node: 'kg', isOperator: () => false });
    expect(await (await again.prepare(again.list()[0], { force: true })).skip).toMatch(/no new lines/);
  });
});

describe('/timelines commands', () => {
  const OPERATOR = { chatId: '!room', surface: 'whatsapp', node: 'wa', chatName: 'Team Room', kind: 'text', senderId: OP, senderName: 'An', isSender: true, authorized: true, fromNode: null, msgId: 'c1', raw: {}, mention: {} };
  const STRANGER = { ...OPERATOR, isSender: false, authorized: false, senderId: 'x' };
  function node(name, timelines, cfgOver = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'tlc-'));
    const cfg = { ...CFG, node_name: name, agents: { [name === 'kg' ? 'e' : 'don']: { handles: [name === 'kg' ? 'e' : 'don'] } }, timelines, ...cfgOver };
    const runs = [];
    const tl = createTimelines({ getConfig: () => cfg, dir, node: name, timeZone: null, now: () => T, isOperator: (ev) => isOwner(ev, cfg), turn: async (t) => { runs.push(t); return { text: '<map>m</map><digest>d</digest>' }; }, post: async () => true });
    const sent = [];
    const cmds = createCommands({ getConfig: () => cfg, send: async (chatId, text) => sent.push(text), exit: () => {}, loadState: async () => ({ contacts: {} }), writeState: async () => {}, logTranscript: async () => true, defaultKey: 'e', timelines: tl });
    return { cmds, sent, tl, runs, dir };
  }
  const ORCH = { agent: 'e', every: '3h', to: 'An timeline' };
  // what the spine does with a line: commandOf, then isCommand, then run
  const hear = async (n, ev) => { const cmd = n.cmds.commandOf(ev) ?? ev; if (await n.cmds.isCommand(cmd)) await n.cmds.run(cmd); };
  const say = (ev, body) => ({ ...ev, body });

  it('bare /timelines: EVERY node answers with its own — name, what it captures, lines today, last orchestration, next run', async () => {
    const kg = node('kg', { an: { who: ['operator'], chats: 'all', orchestrator: ORCH } });
    const dn = node('do', { work: { who: ['Eve'], chats: { exclude: ['Family'] } } });
    const none = node('xx', undefined);
    await kg.tl.capture(build(SURFACES['Beeper whatsapp'])); await kg.tl.flush();
    for (const n of [kg, dn, none]) await hear(n, say(OPERATOR, '/timelines'));
    expect(kg.sent).toEqual(['timelines · kg:\n• an — operator · all chats · today 1 lines · last orchestration never · next due now · every 3h by e → An timeline']);
    expect(dn.sent).toEqual(['timelines · do:\n• work — Eve · all but Family · today 0 lines · last orchestration never · next no orchestrator']);
    expect(none.sent).toEqual(['timelines · xx: none configured']);
  });

  it('/<handle> timelines: only that handle\'s node answers, even with none; the other records it and stays silent', async () => {
    const kg = node('kg', { an: { orchestrator: ORCH } });
    const dn = node('do', {});
    for (const n of [kg, dn]) await hear(n, say(OPERATOR, '/e timelines'));
    expect(kg.sent).toHaveLength(1);
    expect(dn.sent).toEqual([]);
    await hear(node('kg', undefined), say(OPERATOR, '/e timelines'));
  });

  it('/timelines <name>: only nodes with that timeline answer', async () => {
    const kg = node('kg', { an: { orchestrator: ORCH } });
    const dn = node('do', { work: {} });
    for (const n of [kg, dn]) await hear(n, say(OPERATOR, '/timelines an'));
    expect(kg.sent[0]).toMatch(/^timelines · kg:\n• an —/);
    expect(dn.sent).toEqual([]);
  });

  it('update (bare, by name, by handle) runs the orchestrator now', async () => {
    for (const body of ['/timelines update', '/timelines an update', '/e timelines update', '/e timelines an update']) {
      const kg = node('kg', { an: { orchestrator: ORCH }, other: { orchestrator: ORCH } });
      await kg.tl.capture(build(SURFACES['Beeper whatsapp'])); await kg.tl.flush();
      await hear(kg, say(OPERATOR, body));
      for (let i = 0; i < 100 && !existsSync(join(kg.dir, 'an', 'map.md')); i++) await new Promise((r) => setTimeout(r, 20));
      expect(kg.sent[0], body).toContain('• an: updating from 1 new lines');
      expect(kg.runs.map((r) => r.name), body).toContain('an');
      expect(existsSync(join(kg.dir, 'an', 'map.md')), body).toBe(true);
    }
  });

  it('update with no new lines or no orchestrator says so and spends no turn', async () => {
    const kg = node('kg', { an: { orchestrator: ORCH }, plain: {} });
    await hear(kg, say(OPERATOR, '/timelines update'));
    expect(kg.sent[0]).toBe('timelines · kg:\n• an: no new lines since the last run\n• plain: no orchestrator configured');
    expect(kg.runs).toEqual([]);
  });

  it('operator only: a stranger\'s /timelines and /e timelines run nothing', async () => {
    const kg = node('kg', { an: { orchestrator: ORCH } });
    for (const b of ['/timelines', '/timelines update', '/e timelines']) await hear(kg, say(STRANGER, b));
    expect(kg.sent).toEqual([]);
    expect(await kg.cmds.isCommand(kg.cmds.commandOf({ ...say(OPERATOR, '/timelines'), fromNode: 'do' }) ?? {})).toBe(false);   // a node's signed line is never one
  });
});
