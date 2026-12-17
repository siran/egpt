// timelines.test.mjs — the operator's timelines (operator 2026-12-16): off by default, the default timeline, structural capture at the
// ingestion point from every surface, the backfill from transcripts, the orchestration beat (seeded, never overwritten, removed only while unedited, fired by update), and the admin-only /timelines commands.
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
      expect(file).toBe('timeline-2026-12-16.kg.md');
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
    expect(read().map(([f]) => f)).toEqual(['timeline-2026-12-16.kg.md', 'timeline-2026-12-17.kg.md']);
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
    const day = (d) => { try { return readFileSync(join(dir, 'an', `timeline-${d}.kg.md`), 'utf8'); } catch { return null; } };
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
    const state = JSON.parse(readFileSync(join(dir, 'an', 'timeline-state.kg.json'), 'utf8'));
    expect(Object.keys(state.backfill.files)).toHaveLength(1);
    expect(state.backfill.done).toBe(false);

    const read = [];
    const b = bf({ conv, dir, io: { readFile: async (p, ...r) => { if (String(p).includes('tlconv-')) read.push(String(p)); return fsReadFile(p, ...r); }, sleep: async () => {} } });
    expect(await b.tl.backfill(b.tl.list()[0])).toMatchObject({ done: true });
    expect(read).toHaveLength(2);                                          // the third file was done before the interruption
    expect(b.notes[0]).toMatch(/done — 4 past lines from 3 transcripts/);
    const total = readdirSync(join(dir, 'an')).filter((f) => /^timeline-\d{4}-/.test(f)).map((f) => readFileSync(join(dir, 'an', f), 'utf8')).join('').split('\n').filter(Boolean);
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

function rmStateOf(dir) { try { rmSync(join(dir, 'an', 'timeline-state.kg.json')); } catch { /* none */ } }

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
    const tl = createTimelines({ getConfig: () => cfg, dir, node: name, timeZone: null, now: () => T, isOperator: (ev) => isOwner(ev, cfg), beingOf: async () => 'e', runBeat: async (q) => { runs.push(q); return 'fired'; }, locate: async () => ({ chatId: 'C', dir: join(dir, 'conv'), ns: 'whatsapp/egpt-timelines' }) });
    const sent = [];
    const cmds = createCommands({ adminChat: async () => (over.adminChatId ? { chatId: over.adminChatId } : { reason: 'unset' }), getConfig: () => cfg, configPath, send: async (chatId, text) => sent.push(text), exit: () => {}, loadState: async () => over.state ?? ({ contacts: {} }), writeState: async () => {}, logTranscript: async () => true, defaultKey: name === 'kg' ? 'e' : 'don', timelines: tl });
    return { cmds, sent, tl, runs, dir, cfg, configPath };
  }
  const hear = async (n, ev) => { const cmd = n.cmds.commandOf(ev) ?? ev; if (await n.cmds.isCommand(cmd)) await n.cmds.run(cmd); };
  const say = (ev, body) => ({ ...ev, body });
  const on = { timelines_enabled: true };
  // the admin group as the ledger holds it: the room (ear id) with its mouth copy, a SI+ side alias, an app alias, a /split fork
  const LEDGER = { contacts: {
    whatsapp: {
      '!grp': { slug: 'admin', pushedName: 'eGPT Admin', mouth_chat: '!grp-mouth' },
      '!side': { aliasOf: '!grp', automatic: true, transcript: 'SI+eGPT Admin', mouth_chat: '!side-mouth' },
      '!fork': { slug: 'admin', parent_chat: '!grp', transcript: 'fork', mouth_chat: '!fork-mouth' },
    },
    app: { 'app:x': { aliasOf: '!grp', transcript: 'e.eGPT Admin' } },
  } };

  it('bare /timelines: EVERY node answers with its own — on or off, who and chats, lines today, group, beat', async () => {
    const kg = node('kg', on);
    const dn = node('do', { ...on, timelines: { work: { who: ['Eve'], chats: { exclude: ['Family'] } } } });
    const off = node('xx');
    await kg.tl.capture(build(SURFACES['Beeper whatsapp'])); await kg.tl.flush();
    for (const n of [kg, dn, off]) await hear(n, say(OPERATOR, '/timelines'));
    expect(kg.sent).toEqual(['timelines · kg: on\n• an — operator · all chats · today 1 lines · group eGPT Timelines · no beat · backfill pending']);
    expect(dn.sent[0]).toBe('timelines · do: on\n• an — operator · all chats · today 0 lines · group eGPT Timelines · no beat · backfill pending\n• work — Eve · all but Family · today 0 lines · group eGPT Timelines · no beat · backfill pending');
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

  it('the admin group resolved to its mouth copy still takes the owner; its side alias, fork and app alias do not', async () => {
    const REFUSED = 'timelines commands work only in the admin chat, from the owner';
    const kg = node('kg', { ...on, adminChatId: '!grp-mouth', state: LEDGER });
    await hear(kg, say({ ...OPERATOR, chatId: '!grp' }, '/timelines off'));
    expect(kg.sent[0]).toMatch(/^timelines · kg: off/);
    expect(kg.cfg.timelines_enabled).toBe(false);
    kg.sent.length = 0;
    for (const chatId of ['!side', '!side-mouth', '!fork', '!fork-mouth', 'app:x']) await hear(kg, say({ ...OPERATOR, chatId }, '/timelines on'));
    expect(kg.sent).toEqual(Array(5).fill(REFUSED));
    expect(kg.cfg.timelines_enabled).toBe(false);
  });

  it('the admin_channel group (not in admin_chat_ids) takes the owner; a non-owner there, another group, and the Self chat behave', async () => {
    const GROUP = { ...OPERATOR, chatId: '!grp', chatName: 'eGPT Admin' };
    const kg = node('kg', { ...on, adminChatId: '!grp' });
    await hear(kg, say(GROUP, '/timelines off'));
    expect(kg.sent[0]).toMatch(/^timelines · kg: off/);
    expect(kg.cfg.timelines_enabled).toBe(false);
    kg.sent.length = 0;
    await hear(kg, say({ ...STRANGER, chatId: '!grp' }, '/timelines on'));
    await hear(kg, say(ELSEWHERE, '/timelines on'));
    expect(kg.sent).toEqual(['timelines commands work only in the admin chat, from the owner']);   // the owner in another group; a non-owner is not a command at all
    expect(kg.cfg.timelines_enabled).toBe(false);
    await hear(kg, say(OPERATOR, '/timelines'));
    expect(kg.sent[1]).toMatch(/^timelines · kg:/);
  });

  it('update (bare, by name, by handle) fires the beat now and says so when it is off', async () => {
    for (const body of ['/timelines update', '/timelines an update', '/e timelines update', '/e timelines an update']) {
      const kg = node('kg', on);
      await hear(kg, say(OPERATOR, body));
      expect(kg.sent[0], body).toContain('• an: beat fired — its digest goes to eGPT Timelines');
      expect(kg.runs, body).toEqual([{ ns: 'whatsapp/egpt-timelines', node: 'kg' }]);
    }
    const off = node('xx');
    await hear(off, say(OPERATOR, '/timelines update'));
    expect(off.sent[0]).toBe('timelines · xx: off');
    expect(off.runs).toEqual([]);
  });
});

describe('the timeline is a conversation folder', () => {
  const GROUP = 'eGPT Timelines', CHAT = 'DBjoBlCK8IV77nX3MHAI';
  function lay({ exists = true, cfg = CFG, beingOf = ({ agent }) => agent ?? 'e' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'tlf-')), conv = mkdtempSync(join(tmpdir(), 'tlfc-'));
    const groupDir = join(conv, 'whatsapp', 'egpt-timelines');
    const w = { now: T, exists, renamed: false, byGroup: 0, byId: 0, result: 'fired' };
    const locate = async ({ chatId, group }) => {
      if (chatId) { w.byId++; return chatId === CHAT && w.exists ? { chatId, dir: groupDir, ns: 'whatsapp/egpt-timelines' } : null; }
      w.byGroup++;
      return w.exists && !w.renamed && group === GROUP ? { chatId: CHAT, dir: groupDir, ns: 'whatsapp/egpt-timelines' } : null;
    };
    const fired = [], logs = [], reloads = [];
    const tl = createTimelines({
      getConfig: () => cfg, dir, locate, reloadBeats: () => reloads.push(1), conversationsDir: conv, node: 'kg', timeZone: null, now: () => w.now,
      isOperator: (ev) => isOwner(ev, cfg), onLog: (m) => logs.push(m), io: { sleep: async () => {} },
      beingOf: async (q) => beingOf(q), runBeat: async (q) => { fired.push(q); return w.result; },
    });
    const wait = () => { w.now += 61_000; };
    return { tl, dir, conv, groupDir, w, wait, fired, logs, reloads, cfg };
  }
  const op = (text, key) => build(SURFACES['Beeper whatsapp'], text, { msgKey: key });
  const names = (d) => { try { return readdirSync(d).sort(); } catch { return null; } };

  it('writes day files into <conversation folder> as timeline-*, found by the stored chat id — a group rename breaks nothing', async () => {
    const o = lay();
    await o.tl.capture(op('one', 'a1')); await o.tl.flush();
    expect(names(o.groupDir).filter((f) => f.startsWith('timeline-'))).toEqual(['timeline-2026-12-16.kg.md']);
    expect(o.w.byGroup).toBe(1);
    expect(JSON.parse(readFileSync(join(o.dir, 'an', 'chat.kg.json'), 'utf8'))).toEqual({ chatId: CHAT });
    o.w.renamed = true; o.wait();                                   // the title no longer resolves; the id does
    await o.tl.capture(op('two', 'a2')); await o.tl.flush();
    expect(readFileSync(join(o.groupDir, 'timeline-2026-12-16.kg.md'), 'utf8').split('\n').filter(Boolean)).toHaveLength(2);
    expect(o.w.byGroup).toBe(1);                                    // never a title lookup again
    expect(o.w.byId).toBeGreaterThan(0);
    expect((await o.tl.stateOf('an')).chatId).toBe(CHAT);
  });

  it('a retired timeline/ subfolder is moved into the group folder under the flat names, once, and removed', async () => {
    const o = lay();
    const old = join(o.groupDir, 'timeline');
    mkdirSync(old, { recursive: true });
    for (const f of ['2026-12-15.kg.md', 'map.kg.md', 'cursor.kg.json', 'state.kg.json']) writeFileSync(join(old, f), 'x\n');
    await o.tl.capture(op('now', 'm1')); await o.tl.flush();
    expect(names(o.groupDir).filter((f) => f.startsWith('timeline-'))).toEqual(
      ['timeline-2026-12-15.kg.md', 'timeline-2026-12-16.kg.md', 'timeline-cursor.kg.json', 'timeline-map.kg.md', 'timeline-state.kg.json']);
    expect(existsSync(old)).toBe(false);
  });

  it('until the group exists it writes the fallback; when it appears the files move once and the log says so', async () => {
    const o = lay({ exists: false });
    await o.tl.capture(op('early', 'b1')); await o.tl.flush();
    const s = await o.tl.stateOf('an'); s.cursors = { 'timeline-2026-12-16.kg.md': 5 };
    expect(names(join(o.dir, 'an'))).toEqual(['timeline-2026-12-16.kg.md']);
    o.w.exists = true; o.wait();
    await o.tl.capture(op('late', 'b2')); await o.tl.flush();
    expect(names(join(o.dir, 'an'))).toEqual(['chat.kg.json']);
    const day = readFileSync(join(o.groupDir, 'timeline-2026-12-16.kg.md'), 'utf8');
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
    expect(readFileSync(join(o.groupDir, 'timeline-2026-12-14.kg.md'), 'utf8')).toMatch(/back then/);
    expect(existsSync(join(o.groupDir, 'timeline-state.kg.json'))).toBe(true);
    expect(names(join(o.dir, 'an'))).toEqual(['chat.kg.json']);
  });

  describe('the orchestration beat', () => {
    const beatFile = (o) => join(o.groupDir, 'heartbeats', 'timeline.kg.yaml');
    const x = (o) => join(o.groupDir, 'scripts', 'timeline.kg.x.md');

    it('on seeds the beat (3h, the timeline\'s agent) and the textecutable into the group folder, and reloads the loader', async () => {
      const o = lay();
      const reply = await o.tl.toggled(true); o.tl.stopBackfills();
      const beat = readFileSync(beatFile(o), 'utf8');
      expect(beat).toMatch(/^frequency: "3h"$/m);
      expect(beat).toMatch(/^agent: e$/m);
      expect(beat).toMatch(/^prompt: Follow scripts\/timeline\.kg\.x\.md/m);
      const text = readFileSync(x(o), 'utf8');
      expect(text).toMatch(/timeline "an" as node kg/);
      expect(text).toMatch(/cursor\.kg\.json/); expect(text).toMatch(/map\.kg\.md/);
      expect(reply).toMatch(/an: seeded scripts\/timeline\.kg\.x\.md, heartbeats\/timeline\.kg\.yaml \(agent e, every 3h\)/);
      expect(o.reloads.length).toBeGreaterThan(0);
    });

    it('moves a legacy timeline/orchestrate.x.md into scripts/ instead of seeding a second', async () => {
      const o = lay();
      mkdirSync(join(o.groupDir, 'timeline'), { recursive: true });
      writeFileSync(join(o.groupDir, 'timeline', 'orchestrate.x.md'), 'old steps\n');
      await o.tl.toggled(true); o.tl.stopBackfills();
      expect(readFileSync(x(o), 'utf8')).toBe('old steps\n');
      expect(existsSync(join(o.groupDir, 'timeline', 'orchestrate.x.md'))).toBe(false);
    });

    it('the timeline\'s own agent is the beat\'s agent, else the group\'s default being', async () => {
      const o = lay({ cfg: { ...CFG, timelines: { an: { agent: 'don' } } } });
      await o.tl.toggled(true); o.tl.stopBackfills();
      expect(readFileSync(beatFile(o), 'utf8')).toMatch(/^agent: don$/m);
      const p = lay({ beingOf: ({ agent }) => agent ?? 'groupdefault' });
      await p.tl.toggled(true); p.tl.stopBackfills();
      expect(readFileSync(beatFile(p), 'utf8')).toMatch(/^agent: groupdefault$/m);
    });

    it('never overwrites the operator\'s edits, to either file, and says it is already there', async () => {
      const o = lay();
      await o.tl.toggled(true); o.tl.stopBackfills();
      writeFileSync(beatFile(o), 'frequency: "1h"\nagent: e\nprompt: mine\n'); writeFileSync(x(o), 'my steps\n');
      expect(await o.tl.toggled(true)).toMatch(/an: beat already there/); o.tl.stopBackfills();
      expect(readFileSync(beatFile(o), 'utf8')).toBe('frequency: "1h"\nagent: e\nprompt: mine\n');
      expect(readFileSync(x(o), 'utf8')).toBe('my steps\n');
    });

    it('a missing group or being seeds nothing and says why', async () => {
      const a = lay({ exists: false });
      expect(await a.tl.toggled(true)).toMatch(/no group "eGPT Timelines" yet/); a.tl.stopBackfills();
      expect(existsSync(join(a.groupDir, 'heartbeats'))).toBe(false);
      const b = lay({ beingOf: () => null });
      expect(await b.tl.toggled(true)).toMatch(/no being on this node/); b.tl.stopBackfills();
      expect(existsSync(beatFile(b))).toBe(false);
    });

    it('off removes the beat while it is still the unedited seed; the textecutable and day files stay', async () => {
      const cfg = { ...CFG };
      const o = lay({ cfg });
      await o.tl.toggled(true); o.tl.stopBackfills();
      await o.tl.capture(op('keep', 'h1')); await o.tl.flush();
      cfg.timelines_enabled = false;
      expect(await o.tl.toggled(false)).toMatch(/an: beat removed/);
      expect(existsSync(beatFile(o))).toBe(false);
      expect(existsSync(x(o))).toBe(true);
      expect(names(o.groupDir)).toContain('timeline-2026-12-16.kg.md');
    });

    it('off leaves an edited beat, and one this node did not seed, and says so', async () => {
      const cfg = { ...CFG };
      const o = lay({ cfg });
      await o.tl.toggled(true); o.tl.stopBackfills();
      writeFileSync(beatFile(o), 'frequency: "2h"\nagent: e\nprompt: edited\n');
      cfg.timelines_enabled = false;
      expect(await o.tl.toggled(false)).toMatch(/was edited or is not this node's seed — left in place/);
      expect(readFileSync(beatFile(o), 'utf8')).toMatch(/edited/);
      const p = lay();
      mkdirSync(join(p.groupDir, 'heartbeats'), { recursive: true });
      writeFileSync(beatFile(p), 'frequency: "3h"\nagent: e\nprompt: theirs\n');
      const cfg2 = { ...CFG, timelines_enabled: false };
      const q = lay({ cfg: cfg2 });
      mkdirSync(join(q.groupDir, 'heartbeats'), { recursive: true });
      writeFileSync(beatFile(q), 'x: 1\n');
      const t = { name: 'an' };
      expect(await q.tl.removeBeat(t)).toMatch(/left in place/);
      expect(existsSync(beatFile(q))).toBe(true);
    });

    it('update fires the beat through runBeat with the group\'s ns, seeding it first if missing; running and no-beat are said', async () => {
      const o = lay();
      expect(await o.tl.update()).toMatch(/an: beat fired — its digest goes to eGPT Timelines/);
      expect(o.fired).toEqual([{ ns: 'whatsapp/egpt-timelines', node: 'kg' }]);
      expect(existsSync(beatFile(o))).toBe(true);
      o.w.result = 'running';
      expect(await o.tl.update()).toMatch(/the beat is still running/);
      o.w.result = null;
      expect(await o.tl.update()).toMatch(/nothing to fire/);
      const g = lay({ exists: false });
      expect(await g.tl.update()).toMatch(/no group "eGPT Timelines" yet — no beat to fire/);
    });
  });
});
