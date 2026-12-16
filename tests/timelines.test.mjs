// timelines.test.mjs — the operator's timelines (operator 2026-12-16): off by default, the default timeline, structural capture at the
// ingestion point from every surface, the backfill from transcripts, the orchestrator (cursor, map.<node>.md, digest to the group) with a
// fake agent, and the admin-only /timelines commands.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { readFile as fsReadFile } from "node:fs/promises";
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
const BASE = { node_name: 'kg', operator_name: 'An', networks: { telegram: { allowed_users: ['tg-op'] }, whatsapp: { allowed_users: [OP], admin_chat_ids: ['!admin'] } }, agents: { e: { handles: ['e'] } } };
const CFG = { ...BASE, timelines_enabled: true };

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

function mk({ cfg = CFG, fail = false, isOperator } = {}) {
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
  it('the spine has no timelines tick: the schedule is not the service\'s', () => {
    const tick = vi.fn();
    const spine = createSpine({
      bridge: { onMessage() {}, send() {}, stop() {} }, brain: { async turn() { return {}; } }, identity: createIdentity({}),
      router: createRouter({ getAgents: () => ({}), getConfig: () => ({}) }), gating: { async decide() { return {}; }, surfaces: () => true },
      sender: { open: () => ({}) }, transcript: { async log() {} }, heartbeats: { runDue() {} }, clock: { now: () => 5 }, timelines: { capture() {}, tick },
    });
    spine.tick();
    expect(tick).not.toHaveBeenCalled();
    expect(mk().tl.tick).toBeUndefined();
  });
});

describe('off by default; the default timeline when on', () => {
  it('off: nothing is captured, even with an explicit timelines: block', async () => {
    const { tl, read } = mk({ cfg: { ...BASE, timelines: { an: { who: ['operator'] } } } });
    expect(tl.list()).toEqual([]);
    await tl.capture(build(SURFACES['Beeper whatsapp']));
    expect(read()).toEqual([]);
    expect(await tl.describe({ always: true })).toBe('timelines · kg: off');
  });

  it('on creates the default timeline: the operator\'s name lowercased, who operator, all chats, nothing excluded', () => {
    expect(parseTimelines({ ...BASE, timelines_enabled: true }).timelines).toEqual([
      { name: 'an', who: ['operator'], chats: 'all', agent: null, group: 'eGPT Timelines', configuration: null, names: [] }]);
    expect(parseTimelines({ timelines_enabled: true }).timelines[0].name).toBe('operator');
    expect(parseTimelines({ limbs: { app: { operator_name: 'Ana' } }, timelines_enabled: true }).timelines[0].name).toBe('ana');
  });

  it('an explicit block overrides the default by name and extends it with others; a bad entry is named and skipped', () => {
    const { timelines, problems } = parseTimelines({ ...BASE, timelines_enabled: true, timelines: {
      an: { chats: { exclude: ['Family'] }, agent: 'e', group: 'My Timeline', configuration: 'opus-xhigh' },
      work: { who: ['Eve'] }, 'bad name': {}, wrong: { chats: 7 }, nobody: { who: [] },
    } });
    expect(timelines.map((t) => t.name)).toEqual(['an', 'work']);
    expect(timelines[0]).toMatchObject({ who: ['operator'], chats: { exclude: ['Family'] }, agent: 'e', group: 'My Timeline', configuration: 'opus-xhigh' });
    expect(timelines[1]).toMatchObject({ who: ['Eve'], chats: 'all', group: 'eGPT Timelines' });
    expect(problems).toHaveLength(3);
    expect(parseTimelines({ ...BASE, timelines_enabled: true, timelines: [] }).problems[0]).toMatch(/must be a map/);
  });

  it('on with no block captures the operator in every chat, the Telegram bot and the app included', async () => {
    const { tl, read } = mk();
    for (const [i, f] of Object.values(SURFACES).entries()) await tl.capture(build(f, `line ${i}`, { msgKey: `k${i}` }));
    expect(read('an')[0][1].split('\n').filter(Boolean)).toHaveLength(4);
  });
});

describe('backfill from the transcripts', () => {
  const TRANSCRIPT = (chat, body) => `---\nname: ${chat}\nsurface: whatsapp\nchat_id: c-${chat}\n---\n\n${body}`;
  const ROOM = TRANSCRIPT('Team Room', [
    'An@[Team Room].wa (23:50) #11: first, before any day marker', 'Eve@[Team Room].wa (23:51) #12: not the operator\'s',
    '[ 2026-12-14 ]', 'An@[Team Room].wa (08:05) #13: second day\nline two', 'E@[Team Room].wa (08:06): a being\'s reply',
    'An@[Team Room].wa (08:07) #14: sent by the node 🏰<kg>', 'An@[Team Room].wa (08:07) #15: 🐶 egpt: a being through the operator\'s account', '[ An@[Team Room].wa (08:08): reacted 👍 to #12 ]',
  ].join('\n\n') + '\n');
  function fixture(extra = {}) {
    const conv = mkdtempSync(join(tmpdir(), 'tlconv-'));
    const put = (surface, slug, file, text) => { const d = join(conv, surface, slug, ...file.split('/').slice(0, -1)); mkdirSync(d, { recursive: true }); writeFileSync(join(conv, surface, slug, file), text); };
    put('whatsapp', 'team-room', 'transcript.kg.md', ROOM);
    put('whatsapp', 'team-room', 'transcripts/transcript.kg.2612010000.md', TRANSCRIPT('Team Room', '[ 2026-12-01 ]\n\nAn@[Team Room].wa (09:00) #5: archived hello\n'));
    put('telegram', 'tg-group', 'transcript.md', TRANSCRIPT('TG Group', '[ 2026-12-14 ]\n\nAn@[TG Group].wa (10:00) #7: from telegram\n'));
    for (const [rel, text] of Object.entries(extra)) { const [surface, slug, ...f] = rel.split('/'); put(surface, slug, f.join('/'), text); }
    return conv;
  }
  function bf({ conv = fixture(), cfg = CFG, dir = mkdtempSync(join(tmpdir(), 'tlb-')), io = {}, notes = [] } = {}) {
    const tl = createTimelines({ getConfig: () => cfg, dir, conversationsDir: conv, node: 'kg', timeZone: 'America/Caracas', now: () => T, isOperator: (ev) => isOwner(ev, cfg), io, notify: async (m) => notes.push(m), onLog: () => {} });
    const day = (d) => { try { return readFileSync(join(dir, 'an', `${d}.kg.md`), 'utf8'); } catch { return null; } };
    return { tl, dir, conv, notes, day };
  }

  it('puts every past operator line in the day file of its original date and time, and only those', async () => {
    const { tl, day, notes } = bf();
    const r = await tl.backfill(tl.list()[0]);
    expect(r).toMatchObject({ done: true, lines: 4 });
    expect(day('2026-12-13')).toBe('23:50 · whatsapp/Team Room · #11 · first, before any day marker\n');   // before the first marker: the day before it
    expect(day('2026-12-14')).toContain('08:05 · whatsapp/Team Room · #13 · second day ⏎ line two\n');
    expect(day('2026-12-14')).toContain('10:00 · telegram/TG Group · #7 · from telegram\n');
    expect(day('2026-12-01')).toBe('09:00 · whatsapp/Team Room · #5 · archived hello\n');
    expect(day('2026-12-14')).not.toMatch(/Eve|reply|node|reacted/);
    expect(notes).toEqual(['timelines · kg: backfill of "an" done — 4 past lines from 3 transcripts']);
  });

  it('dedupes against lines already captured live, and a second pass adds nothing', async () => {
    const { tl, day, notes } = bf();
    await tl.capture(build(SURFACES['Beeper whatsapp'], 'second day ⏎ line two', { msgKey: '13', ts: Date.UTC(2026, 11, 14, 12, 5) })); await tl.flush();
    const r = await tl.backfill(tl.list()[0]);
    expect(r.lines).toBe(3);
    expect(day('2026-12-14').match(/#13/g)).toHaveLength(1);
    expect(await tl.backfill(tl.list()[0])).toEqual({ skip: 'done' });
    expect(notes).toHaveLength(1);
  });

  it('a pass over files that were already added (state lost) still adds no duplicates', async () => {
    const x = bf();
    await x.tl.backfill(x.tl.list()[0]);
    const before = x.day('2026-12-14');
    const y = bf({ conv: x.conv, dir: x.dir });
    rmStateOf(x.dir);
    await y.tl.backfill(y.tl.list()[0]);
    expect(y.day('2026-12-14')).toBe(before);
  });

  it('is gentle and resumable: one file at a time with a pause, interrupted, then continued by a new process without re-reading the done files', async () => {
    const conv = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'tlr-'));
    let first;
    const sleeps = [];
    const a = bf({ conv, dir, io: { sleep: async (ms) => { sleeps.push(ms); first.tl.stopBackfills(); } } });
    first = a;
    expect(await a.tl.backfill(a.tl.list()[0])).toEqual({ interrupted: true });
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
    expect(a.notes).toEqual([]);
    const state = JSON.parse(readFileSync(join(dir, 'an', 'state.kg.json'), 'utf8'));
    expect(Object.keys(state.backfill.files)).toHaveLength(1);
    expect(state.backfill.done).toBe(false);

    const read = [];
    const b = bf({ conv, dir, io: { readFile: async (p, ...r) => { if (String(p).includes('tlconv-')) read.push(String(p)); return fsReadFile(p, ...r); }, sleep: async () => {} } });
    expect(await b.tl.backfill(b.tl.list()[0])).toMatchObject({ done: true });
    expect(read).toHaveLength(2);                                          // the third file was done before the interruption
    expect(b.notes[0]).toMatch(/done — 4 past lines from 3 transcripts/);
    const total = readdirSync(join(dir, 'an')).filter((f) => /^\d{4}-/.test(f)).map((f) => readFileSync(join(dir, 'an', f), 'utf8')).join('').split('\n').filter(Boolean);
    expect(total).toHaveLength(4);
  });

  it('toggling off halts it; a name outside who or an excluded chat is left out', async () => {
    const cfg = { ...CFG, timelines: { an: { chats: { exclude: ['TG Group'] } } } };
    const { tl, day } = bf({ cfg });
    await tl.backfill(tl.list()[0]);
    expect(day('2026-12-14')).not.toContain('telegram');
    const off = bf({ cfg: BASE });
    expect(off.tl.list()).toEqual([]);
  });
});

function rmStateOf(dir) { try { rmSync(join(dir, 'an', 'state.kg.json')); } catch { /* none */ } }

describe('orchestrator', () => {
  const GROUP = 'eGPT Timelines';
  function orch({ reply = '<map>MAP v1</map><digest>2 things changed; Eve waits on you.</digest>', posted = true, cfg = CFG, node = 'kg', dir = mkdtempSync(join(tmpdir(), 'tlo-')) } = {}) {
    const turns = [], posts = [], logs = [];
    const tl = createTimelines({
      getConfig: () => cfg, dir, node, timeZone: null, now: () => T, isOperator: (ev) => isOwner(ev, cfg), onLog: (m) => logs.push(m),
      turn: async (t) => { turns.push(t); return { text: typeof reply === 'function' ? reply(t) : reply }; },
      post: async (p) => { posts.push(p); return posted; },
    });
    return { tl, dir, turns, posts, logs, t: tl.list()[0] };
  }
  const say = (tl, n) => Promise.all(Array.from({ length: n }, (_, i) => tl.capture(build(SURFACES['Beeper whatsapp'], `thing ${i}`, { msgKey: `o${i}${Math.random()}` }))));

  it('runs a turn on the new lines + this node\'s map, writes map.<node>.md, posts the digest to the group, and moves the cursor', async () => {
    const o = orch();
    await say(o.tl, 2); await o.tl.flush();
    expect(await (await o.tl.prepare(o.t)).run()).toEqual({ ok: true, lines: 2 });
    expect(o.turns).toHaveLength(1);
    expect(o.turns[0]).toMatchObject({ name: 'an', agent: null, configuration: null, group: GROUP });
    expect(o.turns[0].prompt).toContain('thing 0');
    expect(o.turns[0].prompt).toContain('(no map yet');
    expect(readFileSync(join(o.dir, 'an', 'map.kg.md'), 'utf8')).toBe('MAP v1\n');
    expect(existsSync(join(o.dir, 'an', 'map.md'))).toBe(false);
    expect(o.posts).toEqual([{ name: 'an', group: GROUP, chatId: null, text: '2 things changed; Eve waits on you.' }]);
    expect((await o.tl.prepare(o.t)).skip).toMatch(/no new lines/);
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.t)).run();
    expect(o.turns[1].prompt).toContain('MAP v1');
    expect(o.turns[1].prompt.match(/thing \d/g)).toHaveLength(1);
  });

  it('the digest goes to the configured group, and the agent and configuration ride the turn', async () => {
    const o = orch({ cfg: { ...CFG, timelines: { an: { agent: 'don', group: 'Mi Timeline', configuration: 'opus-xhigh' } } } });
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.tl.list()[0])).run();
    expect(o.turns[0]).toMatchObject({ agent: 'don', configuration: 'opus-xhigh', group: 'Mi Timeline' });
    expect(o.posts[0]).toMatchObject({ group: 'Mi Timeline' });
  });

  it('each node orchestrates separately: it reads every node\'s day files, writes only its own map, keeps its own cursor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tln-'));
    mkdirSync(join(dir, 'an'), { recursive: true });
    writeFileSync(join(dir, 'an', '2026-12-15.do.md'), '09:00 · whatsapp/Family · #d1 · said on the do node\n');   // arrived by sync
    const kg = orch({ dir, node: 'kg' });
    await say(kg.tl, 1); await kg.tl.flush();
    await (await kg.tl.prepare(kg.t)).run();
    expect(kg.turns[0].prompt).toContain('2026-12-15 09:00 · whatsapp/Family · #d1 · said on the do node');
    expect(kg.turns[0].prompt.indexOf('said on the do node')).toBeLessThan(kg.turns[0].prompt.indexOf('thing 0'));   // in time order
    const dn = orch({ dir, node: 'do', reply: '<map>DO view</map><digest>…</digest>' });
    await (await dn.tl.prepare(dn.t)).run();
    expect(dn.turns[0].prompt).toContain('thing 0');                       // do's cursor is its own: it reads kg's lines too
    expect(readFileSync(join(dir, 'an', 'map.kg.md'), 'utf8')).toBe('MAP v1\n');
    expect(readFileSync(join(dir, 'an', 'map.do.md'), 'utf8')).toBe('DO view\n');
    expect(readdirSync(join(dir, 'an')).filter((f) => f.startsWith('state.')).sort()).toEqual(['state.do.json', 'state.kg.json']);
    expect(dn.turns[0].prompt).toContain('(no map yet');                   // kg's map is not do's map
  });

  it('a reply without <map> writes nothing and keeps the cursor, so the lines are tried again', async () => {
    const o = orch({ reply: 'I could not' });
    await say(o.tl, 1); await o.tl.flush();
    expect(await (await o.tl.prepare(o.t)).run()).toMatchObject({ ok: false });
    expect(existsSync(join(o.dir, 'an', 'map.kg.md'))).toBe(false);
    expect(o.logs.join()).toMatch(/no <map>/);
    expect((await o.tl.prepare(o.t)).lines).toBe(1);
  });

  it('a digest to a chat that does not exist is logged and skipped; the map is still written', async () => {
    const o = orch({ posted: false });
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.t)).run();
    expect(readFileSync(join(o.dir, 'an', 'map.kg.md'), 'utf8')).toBe('MAP v1\n');
    expect(o.logs.join()).toMatch(/not found — digest not posted/);
  });

  it('a lone … digest posts nothing', async () => {
    const o = orch({ reply: '<map>m</map><digest>…</digest>' });
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.t)).run();
    expect(o.posts).toEqual([]);
  });

  it('the cursor survives a restart (state file), and a half-written last line waits', async () => {
    const o = orch();
    await say(o.tl, 1); await o.tl.flush();
    await (await o.tl.prepare(o.t)).run();
    const day = join(o.dir, 'an', '2026-12-16.kg.md');
    writeFileSync(day, readFileSync(day, 'utf8') + '10:09 · whatsapp/X · #z · half');   // no newline yet
    const again = createTimelines({ getConfig: () => CFG, dir: o.dir, node: 'kg', isOperator: () => false });
    expect((await again.prepare(again.list()[0])).skip).toMatch(/no new lines/);
  });
});

describe('/timelines commands — admin chat, owner only', () => {
  const OPERATOR = { chatId: '!admin', surface: 'whatsapp', node: 'wa', chatName: 'eGPT Admin', kind: 'text', senderId: OP, senderName: 'An', isSender: true, authorized: true, fromNode: null, msgId: 'c1', raw: {}, mention: {} };
  const ELSEWHERE = { ...OPERATOR, chatId: '!room', chatName: 'Team Room' };
  const STRANGER = { ...OPERATOR, isSender: false, authorized: false, senderId: 'x' };
  function node(name, over = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'tlc-'));
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, `node_name: ${name}\n`);
    const cfg = { ...BASE, node_name: name, agents: { [name === 'kg' ? 'e' : 'don']: { handles: [name === 'kg' ? 'e' : 'don'] } }, ...over };
    const runs = [];
    const tl = createTimelines({ getConfig: () => cfg, dir, node: name, timeZone: null, now: () => T, isOperator: (ev) => isOwner(ev, cfg), turn: async (t) => { runs.push(t); return { text: '<map>m</map><digest>d</digest>' }; }, post: async () => true });
    const sent = [];
    const cmds = createCommands({ getConfig: () => cfg, configPath, send: async (chatId, text) => sent.push(text), exit: () => {}, loadState: async () => ({ contacts: {} }), writeState: async () => {}, logTranscript: async () => true, defaultKey: name === 'kg' ? 'e' : 'don', timelines: tl });
    return { cmds, sent, tl, runs, dir, cfg, configPath };
  }
  const hear = async (n, ev) => { const cmd = n.cmds.commandOf(ev) ?? ev; if (await n.cmds.isCommand(cmd)) await n.cmds.run(cmd); };
  const say = (ev, body) => ({ ...ev, body });
  const on = { timelines_enabled: true };

  it('bare /timelines: EVERY node answers with its own — on or off, who and chats, lines today, last orchestration, group', async () => {
    const kg = node('kg', on);
    const dn = node('do', { ...on, timelines: { work: { who: ['Eve'], chats: { exclude: ['Family'] } } } });
    const off = node('xx');
    await kg.tl.capture(build(SURFACES['Beeper whatsapp'])); await kg.tl.flush();
    for (const n of [kg, dn, off]) await hear(n, say(OPERATOR, '/timelines'));
    expect(kg.sent).toEqual(['timelines · kg: on\n• an — operator · all chats · today 1 lines · last orchestration never · group eGPT Timelines · backfill pending']);
    expect(dn.sent[0]).toBe('timelines · do: on\n• an — operator · all chats · today 0 lines · last orchestration never · group eGPT Timelines · backfill pending\n• work — Eve · all but Family · today 0 lines · last orchestration never · group eGPT Timelines · backfill pending');
    expect(off.sent).toEqual(['timelines · xx: off']);
  });

  it('/<handle> timelines: only that handle\'s node answers; the other stays silent', async () => {
    const kg = node('kg', on), dn = node('do', on);
    for (const n of [kg, dn]) await hear(n, say(OPERATOR, '/e timelines'));
    expect(kg.sent).toHaveLength(1);
    expect(dn.sent).toEqual([]);
  });

  it('/timelines <name>: only nodes with that timeline answer', async () => {
    const kg = node('kg', on);
    const dn = node('do', { ...on, operator_name: 'Don' });
    for (const n of [kg, dn]) await hear(n, say(OPERATOR, '/timelines an'));
    expect(kg.sent[0]).toMatch(/^timelines · kg: on\n• an —/);
    expect(dn.sent).toEqual([]);
  });

  it('/timelines on|off toggles EVERY node, written to each node\'s config and live at once', async () => {
    const nodes = [node('kg'), node('do')];
    for (const n of nodes) { expect(n.tl.list()).toEqual([]); await hear(n, say(OPERATOR, '/timelines on')); }
    for (const n of nodes) {
      expect(n.cfg.timelines_enabled).toBe(true);
      expect(readFileSync(n.configPath, 'utf8')).toMatch(/timelines_enabled: true/);
      expect(n.tl.list().map((t) => t.name)).toEqual(['an']);
      expect(n.sent[0]).toMatch(/^timelines · (kg|do): on — "an" \(operator · all chats\); the past is being added/);
      await hear(n, say(OPERATOR, '/timelines off'));
      expect(n.cfg.timelines_enabled).toBe(false);
      expect(readFileSync(n.configPath, 'utf8')).toMatch(/timelines_enabled: false/);
      expect(n.tl.list()).toEqual([]);
    }
  });

  it('/<handle> timelines on|off toggles only that node', async () => {
    const kg = node('kg'), dn = node('do');
    for (const n of [kg, dn]) await hear(n, say(OPERATOR, '/e timelines on'));
    expect(kg.cfg.timelines_enabled).toBe(true);
    expect(dn.cfg.timelines_enabled).toBeUndefined();
    expect(dn.sent).toEqual([]);
  });

  it('refused anywhere but the admin chat, with one line, and nothing changes', async () => {
    const kg = node('kg', on);
    for (const b of ['/timelines on', '/timelines off', '/timelines update', '/timelines', '/e timelines']) await hear(kg, say(ELSEWHERE, b));
    expect(kg.sent).toEqual(Array(5).fill('timelines commands work only in the admin chat, from the owner'));
    expect(kg.cfg.timelines_enabled).toBe(true);
    expect(readFileSync(kg.configPath, 'utf8')).not.toMatch(/timelines_enabled/);
  });

  it('a non-owner runs nothing: in the admin chat the one refusal line, elsewhere silence; a node\'s signed line is never a command', async () => {
    const kg = node('kg', on);
    for (const b of ['/timelines', '/timelines on', '/timelines update', '/e timelines']) await hear(kg, say({ ...STRANGER, chatId: '!room' }, b));
    expect(kg.sent).toEqual([]);
    await hear(kg, say(STRANGER, '/timelines on'));
    expect(kg.sent).toEqual(['timelines commands work only in the admin chat, from the owner']);
    expect(kg.cfg.timelines_enabled).toBe(true);
    expect(readFileSync(kg.configPath, 'utf8')).not.toMatch(/timelines_enabled/);
    expect(await kg.cmds.isCommand(kg.cmds.commandOf({ ...say(OPERATOR, '/timelines'), fromNode: 'do' }) ?? {})).toBe(false);
  });

  it('update (bare, by name, by handle) runs the orchestrator now and says so when there is nothing or it is off', async () => {
    for (const body of ['/timelines update', '/timelines an update', '/e timelines update', '/e timelines an update']) {
      const kg = node('kg', on);
      await kg.tl.capture(build(SURFACES['Beeper whatsapp'])); await kg.tl.flush();
      await hear(kg, say(OPERATOR, body));
      for (let i = 0; i < 100 && !existsSync(join(kg.dir, 'an', 'map.kg.md')); i++) await new Promise((r) => setTimeout(r, 20));
      expect(kg.sent[0], body).toContain('• an: updating from 1 new lines — the digest goes to eGPT Timelines');
      expect(kg.runs.map((r) => r.name), body).toEqual(['an']);
    }
    const kg = node('kg', on), off = node('xx');
    await hear(kg, say(OPERATOR, '/timelines update')); await hear(off, say(OPERATOR, '/timelines update'));
    expect(kg.sent[0]).toBe('timelines · kg:\n• an: no new lines since the last run');
    expect(off.sent[0]).toBe('timelines · xx: off');
    expect(kg.runs).toEqual([]);
  });
});

describe('the timeline is a conversation folder', () => {
  const GROUP = 'eGPT Timelines', CHAT = 'DBjoBlCK8IV77nX3MHAI';
  function lay({ exists = true, cfg = CFG } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'tlf-')), conv = mkdtempSync(join(tmpdir(), 'tlfc-'));
    const groupDir = join(conv, 'whatsapp', 'egpt-timelines');
    const w = { now: T, exists, renamed: false, byGroup: 0, byId: 0 };
    const locate = async ({ chatId, group }) => {
      if (chatId) { w.byId++; return chatId === CHAT && w.exists ? { chatId, dir: groupDir, ns: 'whatsapp/egpt-timelines' } : null; }
      w.byGroup++;
      return w.exists && !w.renamed && group === GROUP ? { chatId: CHAT, dir: groupDir, ns: 'whatsapp/egpt-timelines' } : null;
    };
    const turns = [], posts = [], logs = [], reloads = [];
    const tl = createTimelines({
      getConfig: () => cfg, dir, locate, reloadBeats: () => reloads.push(1), conversationsDir: conv, node: 'kg', timeZone: null, now: () => w.now,
      isOperator: (ev) => isOwner(ev, cfg), onLog: (m) => logs.push(m), io: { sleep: async () => {} },
      turn: async (t) => { turns.push(t); return { text: '<map>M</map><digest>D</digest>' }; }, post: async (p) => { posts.push(p); return true; },
    });
    const wait = () => { w.now += 61_000; };
    return { tl, dir, conv, groupDir, w, wait, turns, posts, logs, reloads, cfg };
  }
  const op = (text, key) => build(SURFACES['Beeper whatsapp'], text, { msgKey: key });
  const names = (d) => { try { return readdirSync(d).sort(); } catch { return null; } };

  it('writes day files into <conversation folder>/timeline/, found by the stored chat id — a group rename breaks nothing', async () => {
    const o = lay();
    await o.tl.capture(op('one', 'a1')); await o.tl.flush();
    expect(names(join(o.groupDir, 'timeline'))).toEqual(['2026-12-16.kg.md']);
    expect(o.w.byGroup).toBe(1);
    expect(JSON.parse(readFileSync(join(o.dir, 'an', 'chat.kg.json'), 'utf8'))).toEqual({ chatId: CHAT });
    o.w.renamed = true; o.wait();                                   // the title no longer resolves; the id does
    await o.tl.capture(op('two', 'a2')); await o.tl.flush();
    expect(readFileSync(join(o.groupDir, 'timeline', '2026-12-16.kg.md'), 'utf8').split('\n').filter(Boolean)).toHaveLength(2);
    expect(o.w.byGroup).toBe(1);                                    // never a title lookup again
    expect(o.w.byId).toBeGreaterThan(0);
    expect((await o.tl.stateOf('an')).chatId).toBe(CHAT);
  });

  it('until the group exists it writes the fallback; when it appears the files move once and the log says so', async () => {
    const o = lay({ exists: false });
    await o.tl.capture(op('early', 'b1')); await o.tl.flush();
    const s = await o.tl.stateOf('an'); s.cursors = { '2026-12-16.kg.md': 5 };
    expect(names(join(o.dir, 'an'))).toEqual(['2026-12-16.kg.md']);
    o.w.exists = true; o.wait();
    await o.tl.capture(op('late', 'b2')); await o.tl.flush();
    expect(names(join(o.dir, 'an'))).toEqual(['chat.kg.json']);
    const day = readFileSync(join(o.groupDir, 'timeline', '2026-12-16.kg.md'), 'utf8');
    expect(day).toMatch(/early/); expect(day).toMatch(/late/);
    expect(o.logs.filter((l) => /moved 1 files/.test(l))).toHaveLength(1);
    await o.tl.capture(op('again', 'b3')); await o.tl.flush();
    expect(o.logs.filter((l) => /moved/.test(l))).toHaveLength(1);
  });

  it('the backfill writes into the group folder', async () => {
    const o = lay();
    mkdirSync(join(o.conv, 'whatsapp', 'team'), { recursive: true });
    writeFileSync(join(o.conv, 'whatsapp', 'team', 'transcript.kg.md'), '---\nname: Team\nsurface: whatsapp\nchat_id: c1\n---\n\n[ 2026-12-14 ]\n\nAn@[Team].wa (08:05) #1: back then\n');
    expect(await o.tl.backfill(o.tl.list()[0])).toMatchObject({ done: true, lines: 1 });
    expect(readFileSync(join(o.groupDir, 'timeline', '2026-12-14.kg.md'), 'utf8')).toMatch(/back then/);
    expect(existsSync(join(o.groupDir, 'timeline', 'state.kg.json'))).toBe(true);
    expect(names(join(o.dir, 'an'))).toEqual(['chat.kg.json']);
  });

  it('the orchestrator reads and writes the group folder, and its turn and digest address the stored chat id', async () => {
    const o = lay();
    await o.tl.capture(op('plan', 'c1')); await o.tl.flush();
    const [b] = await o.tl.beats();
    expect(await b.run()).toBe('1 lines');
    expect(readFileSync(join(o.groupDir, 'timeline', 'map.kg.md'), 'utf8')).toBe('M\n');
    expect(o.turns[0]).toMatchObject({ group: GROUP, chatId: CHAT });
    expect(o.posts).toEqual([{ name: 'an', group: GROUP, chatId: CHAT, text: 'D' }]);
  });

  describe('the beat', () => {
    it('appears while timelines are on (every 3h, in the group\'s entity), is gone when off', async () => {
      const cfg = { ...CFG };
      const o = lay({ cfg });
      expect(await o.tl.beats()).toMatchObject([{ name: 'timeline-an', frequency: '3h', ns: 'whatsapp/egpt-timelines' }]);
      cfg.timelines_enabled = false;
      expect(await o.tl.beats()).toEqual([]);
      o.tl.toggled(false); o.tl.toggled(true); o.tl.stopBackfills();
      expect(o.reloads).toHaveLength(2);                              // on and off both reload the loader's beats
    });
    it('without the group it is a node-level beat; with nothing new it is a quiet ok', async () => {
      const o = lay({ exists: false });
      const [b] = await o.tl.beats();
      expect(b.ns).toBeUndefined();
      expect(await b.run()).toBe('no new lines since the last run');
      expect(o.turns).toEqual([]);
    });
    it('a failed orchestration throws, so the loader reports it; nothing retries', async () => {
      const cfg = CFG, dir = mkdtempSync(join(tmpdir(), 'tlx-'));
      const tl = createTimelines({ getConfig: () => cfg, dir, node: 'kg', now: () => T, isOperator: () => true, turn: async () => ({ text: 'no map' }), onLog: () => {} });
      await tl.capture(ident.build({ body: 'hi', from: from({ isSender: true, authorized: true, msgKey: 'z' }) })); await tl.flush();
      const [b] = await tl.beats();
      await expect(b.run()).rejects.toThrow(/no <map>/);
    });
  });
});
