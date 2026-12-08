// The moderator being: `silent` (invisible), woken only by a stranger's line, whose only act is /ban (capability: actions: [ban]).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../src/spine/router.mjs';
import { createGating } from '../src/spine/gating.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { createReplyActions, parseReplyActions } from '../src/spine/reply-actions.mjs';
import { createFloodBan } from '../src/flood-ban.mjs';
import { createBanLimb } from '../src/spine/ban-limb.mjs';

const OP = '+15550100001', STRANGER = '+15550100999';
const base = { chatId: '!g', chatName: 'grupo', chatType: 'group', network: 'whatsapp', atEStart: false, atEAnywhere: false };
const stranger = (id, extra = {}) => ({ body: 'buy my coins', from: { ...base, userId: STRANGER, senderName: 'Spammer', authorized: false, msgKey: id, ...extra } });
const operator = (id) => ({ body: 'hola', from: { ...base, userId: OP, senderName: 'An', authorized: true, msgKey: id } });

function build({ reply = '/ban #m1 30 spam', actionsList = ['ban'] } = {}) {
  const agents = {
    mod: { configuration: 'haiku-low', mode: 'on', silent: true, actions: actionsList, handles: [], conversation_defaults: { allowed_users: ['*'] } },
    egpt: { configuration: 'egpt', handles: ['e'], mode: 'mention' },
  };
  const config = { agents };
  const bans = [], seen = {};
  const wire = { sent: [], reacted: [] };
  const bridge = {
    onMessage(fn) { seen.cb = fn; }, emit(m) { return seen.cb(m); }, stop() {}, wasSentByUs: () => false,
    send(...a) { wire.sent.push(a); return 'x'; }, react(...a) { wire.reacted.push(a); return true; },
  };
  const brain = { calls: [], async turn(being, ev) { this.calls.push(being); return { text: being === 'mod' ? reply : 'hi', sessionId: 's', being }; } };
  const transcript = { async log() {} };
  const out = { opens: [], updates: [], finishes: [] };
  const sender = { open(chatId, o) { out.opens.push(o); return { update(t) { out.updates.push(t); }, fail() { out.updates.push('FAIL'); }, async finish(r, o2) { out.finishes.push({ r, o2 }); } }; } };
  const actions = createReplyActions({ bridge, actionsOf: (b) => config.agents[b]?.actions, limbs: { ban: async (a, ev, being) => { bans.push({ ...a, being }); return { outcome: 'banned' }; } } });
  const spine = createSpine({
    bridge, brain, sender, transcript, actions,
    router: createRouter({ getAgents: () => agents, getConfig: () => config }),
    gating: createGating({ getConfig: () => config }),
    identity: createIdentity({ now: () => 1 }), fromThisNode: (ev) => ev.fromNode === 'kg',
    heartbeats: { runDue() {} }, readTranscript: async () => '', clock: { now: () => 1 },
  });
  spine.start();
  return { bridge, brain, bans, out, wire };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('mod wakes only on a stranger\'s line', () => {
  it('wakes on a stranger, not on the operator, a being\'s line or the mouth\'s', async () => {
    const t = build();
    await t.bridge.emit(stranger('m1')); await settle();
    expect(t.brain.calls).toContain('mod');
    const o = build();
    await o.bridge.emit(operator('m2')); await settle();
    expect(o.brain.calls).not.toContain('mod');
    const b = build();
    await b.bridge.emit(stranger('m3', { isSender: true })); await settle();
    await b.bridge.emit(stranger('m4', { fromNode: 'kg' })); await settle();
    expect(b.brain.calls).not.toContain('mod');
  });
});

describe('mod is invisible', () => {
  it('no mark, no bubble, no post; its words go nowhere; the /ban still runs', async () => {
    const t = build({ reply: 'this is spam, banning.\n/ban #m1 30 spam\n/reply #m1 hello' });
    await t.bridge.emit(stranger('m1')); await settle();
    expect(t.brain.calls).toContain('mod');
    expect(t.wire.sent).toEqual([]);
    expect(t.wire.reacted).toEqual([]);
    expect(t.out.updates).toEqual([]);
    const modOpen = t.out.opens.find((o) => o.being === 'mod');
    expect(modOpen.ambient).toBe(true);
    expect(modOpen.whole).toBe(false);
    for (const f of t.out.finishes) expect(f.o2.surface).toBe(false);
    expect(t.bans).toEqual([expect.objectContaining({ type: 'ban', targetId: 'm1', minutes: 30, reason: 'spam', being: 'mod' })]);   // /reply was refused, only /ban ran
  });
});

describe('/ban capability and syntax', () => {
  const ev = { chatId: '!g' };
  it('parses #id, optional minutes, optional reason', () => {
    const run = (t) => parseReplyActions(t, ev, {}).run[0];
    expect(run('/ban #12 30 spam spam')).toMatchObject({ type: 'ban', targetId: '12', minutes: 30, reason: 'spam spam' });
    expect(run('/ban #12 flooding')).toMatchObject({ minutes: null, reason: 'flooding' });
    expect(run('/ban #12')).toMatchObject({ minutes: null, reason: null });
    expect(parseReplyActions('/ban someone', ev, {}).run).toEqual([]);
  });
  it('refuses a being without actions: [ban]', async () => {
    const calls = [], logs = [];
    const acts = createReplyActions({ bridge: {}, actionsOf: (b) => (b === 'mod' ? ['ban'] : []), limbs: { ban: async () => { calls.push(1); return { outcome: 'banned' }; } }, onLog: (m) => logs.push(m) });
    const a = { type: 'ban', chatId: '!g', targetId: 'm1', minutes: 5, reason: null };
    expect((await acts.execute([a], [], ev, { being: 'egpt' })).ran).toEqual([]);
    expect(calls).toEqual([]);
    expect(logs.join()).toMatch(/not enabled for egpt/);
    expect((await acts.execute([a], [], ev, { being: 'mod' })).ran).toHaveLength(1);
  });
});

describe('the ban limb', () => {
  function limb(extra = {}) {
    let t = 0;
    const lines = [];
    const fb = createFloodBan({ now: () => t, ...extra.fb });
    const l = createBanLimb({ floodBan: fb, say: (x) => lines.push(x), now: () => t, ...extra.limb });
    const say = (id, o = {}) => l.note({ chatId: '!g', msgId: id, surface: 'whatsapp', senderId: STRANGER, senderName: 'Spammer', chatName: 'grupo', ...o });
    return { fb, l, lines, say, tick: (ms) => { t += ms; } };
  }
  const act = (id, o = {}) => ({ type: 'ban', chatId: '!g', targetId: id, minutes: 30, reason: 'spam', ...o });

  it('/ban #id 30 spam mutes the sender, logs one line, /unban clears it', async () => {
    const { fb, l, lines, say } = limb();
    say('m1');
    expect((await l.ban(act('m1'), { chatId: '!g' }, 'mod')).outcome).toBe('banned');
    expect(fb.isBanned('whatsapp', '!g', STRANGER)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Spammer in grupo muted 30m by mod — spam \(#m1\)/);
    expect(fb.list()[0]).toMatchObject({ reason: 'spam' });
    expect(fb.unban('whatsapp', '!g', 'Spammer')).toBe(1);
    expect(fb.isBanned('whatsapp', '!g', STRANGER)).toBe(false);
  });
  it('refuses the operator, a being, the mouth, own accounts and unknown ids', async () => {
    const { fb, l, lines, say } = limb({ limb: { wasSentByUs: (c, id) => id === 'm3', ownAccounts: () => ['+1 555 010 0777'] } });
    say('m1', { authorized: true, senderId: OP });
    say('m2', { fromNode: 'kg' });
    say('m3');
    say('m4', { senderId: '+15550100777' });
    say('m5', { isSender: true });
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5', 'nope']) expect((await l.ban(act(id), { chatId: '!g' }, 'mod')).outcome).toBe('refused');
    expect(fb.list()).toEqual([]);
    expect(lines).toHaveLength(6);
    expect(lines.every((x) => /^ban refused/.test(x))).toBe(true);
  });
});

describe('bans persist in a state file', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'egpt-bans-'));
  it('a ban survives a fresh floodBan on the same file, and /unban rewrites it', () => {
    const file = join(dir(), 'state', 'bans.json');
    let t = 1_000;
    const a = createFloodBan({ file, now: () => t });
    a.ban('whatsapp', '!g', 'S1', { reason: 'spam', senderName: 'Spammer', chatName: 'grupo', minutes: 30, by: 'being' });
    for (let i = 0; i < 5; i++) { t += 1000; a.observe('whatsapp', '!h', 'S2', { isMedia: true, senderName: 'Flooder', chatName: 'otro' }); }
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved).toHaveLength(2);
    expect(saved.find((e) => e.senderId === 'S1')).toMatchObject({ surface: 'whatsapp', chatId: '!g', senderName: 'Spammer', chatName: 'grupo', reason: 'spam', by: 'being', until: 1_000 + 30 * 60_000 });
    expect(saved.find((e) => e.senderId === 'S2').by).toBe('flood');
    const b = createFloodBan({ file, now: () => t });
    expect(b.isBanned('whatsapp', '!g', 'S1')).toBe(true);
    expect(b.isBanned('whatsapp', '!h', 'S2')).toBe(true);
    b.unban('whatsapp', '!g', 'S1');
    expect(JSON.parse(readFileSync(file, 'utf8')).map((e) => e.senderId)).toEqual(['S2']);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });
  it('an expired entry is dropped on load; the file is rewritten without it', () => {
    const file = join(dir(), 'bans.json');
    writeFileSync(file, JSON.stringify([
      { surface: 'whatsapp', chatId: '!g', senderId: 'old', senderName: 'Old', chatName: 'g', until: 500, reason: 'x', by: 'flood' },
      { surface: 'whatsapp', chatId: '!g', senderId: 'live', senderName: 'Live', chatName: 'g', until: 5_000, reason: 'y', by: 'being' },
    ]));
    const fb = createFloodBan({ file, now: () => 1_000 });
    expect(fb.isBanned('whatsapp', '!g', 'old')).toBe(false);
    expect(fb.isBanned('whatsapp', '!g', 'live')).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).map((e) => e.senderId)).toEqual(['live']);
  });
});
