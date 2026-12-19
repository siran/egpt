// /msg <surface>:<chat> — reaching a chat on ANOTHER surface when the own surface has one of the same name.
// resolveTarget (qualifier, verbatim ids, topics, unknown id), the /msg grammar (command and reply action), and what the
// operator is shown (the surface, when it is not obvious). Generic fixtures only.
import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => { process.env.EGPT_HOME = `${process.env.TMPDIR || '/tmp'}/egpt-msg-surface-home`; });

import { createCommands } from '../src/spine/commands.mjs';
import { emptyState, ensureContact, recordThread, resolveTarget, surfaceQualifier, targetLabel, MSG_SKIP_SURFACES } from '../src/conversations-state.mjs';
import { parseReplyActions } from '../src/spine/reply-actions.mjs';

const WA_HERE = '1@g.us';
const WA_SAME = '2@g.us';
const TG_SAME = 'tg:-1000000000101';
const TG_TOPIC = 'tg:-1000000000101/3';
const APP = 'app:phone-1';

function world() {
  let st = emptyState();
  const add = (surface, jid, name) => { st = ensureContact(st, surface, jid, { pushedName: name, slugHint: name.toLowerCase().replace(/\W+/g, '-') }).state; st = recordThread(st, surface, jid, 't', '2026-11-01T00:00:00Z', 'leo'); };
  add('whatsapp', WA_HERE, 'Admin');
  add('whatsapp', WA_SAME, 'Team Room');
  add('telegram', TG_SAME, 'Team Room');
  add('telegram', TG_TOPIC, 'Billing');
  add('telegram', 'tg:-1009', 'Only Telegram');
  add('app', APP, 'Phone');
  add('http', 'http:visitor-1', 'Visitor');
  return st;
}
const SKIP = { skip: MSG_SKIP_SURFACES };

describe('resolveTarget: a surface qualifier', () => {
  const st = world();
  it('REPRODUCE: a plain name still takes the own surface, even with an exact chat of the same name elsewhere', () => {
    const r = resolveTarget(st, 'Team Room', 'whatsapp', SKIP);
    expect(r).toMatchObject({ jid: WA_SAME, surface: 'whatsapp', alsoOn: ['telegram'] });
  });
  it('tg:"Name" reaches the telegram chat of that name', () => {
    expect(resolveTarget(st, 'tg:Team Room', 'whatsapp', SKIP)).toEqual({ jid: TG_SAME, name: 'Team Room', surface: 'telegram' });
  });
  it('wa: and telegram: / whatsapp: spellings, and quotes around the name', () => {
    expect(resolveTarget(st, 'telegram:"Team Room"', 'whatsapp', SKIP).jid).toBe(TG_SAME);
    expect(resolveTarget(st, 'wa:Team Room', 'telegram', SKIP).jid).toBe(WA_SAME);
    expect(resolveTarget(st, 'WhatsApp:team room', 'telegram', SKIP).jid).toBe(WA_SAME);
  });
  it('a qualifier on each surface searches only that surface', () => {
    expect(resolveTarget(st, 'app:Phone', 'whatsapp', SKIP).jid).toBe(APP);
    expect(resolveTarget(st, 'tg:Only', 'whatsapp', SKIP).jid).toBe('tg:-1009');
    expect(resolveTarget(st, 'wa:Only', 'telegram', SKIP).error).toMatch(/no chat matches "Only" on whatsapp/);
    expect(resolveTarget(st, 'tg:Admin', 'whatsapp', SKIP).error).toMatch(/on telegram/);
  });
  it('a chatbox surface is not a /msg target, however it is asked for', () => {
    expect(resolveTarget(st, 'http:Visitor', 'whatsapp', SKIP).error).toMatch(/http chats are not \/msg targets/);
    expect(resolveTarget(st, 'http:visitor-1', 'whatsapp', SKIP).error).toMatch(/not \/msg targets/);
  });
  it('a verbatim telegram id, and a topic id', () => {
    expect(resolveTarget(st, TG_SAME, 'whatsapp', SKIP)).toMatchObject({ jid: TG_SAME, surface: 'telegram' });
    expect(resolveTarget(st, TG_TOPIC, 'whatsapp', SKIP)).toMatchObject({ jid: TG_TOPIC, surface: 'telegram' });
    expect(resolveTarget(st, `telegram:${TG_SAME}`, 'whatsapp', SKIP).jid).toBe(TG_SAME);
    expect(resolveTarget(st, APP, 'whatsapp', SKIP)).toMatchObject({ jid: APP, surface: 'app' });
  });
  it('a bare id without the prefix, from a qualifier, resolves as well', () => {
    expect(resolveTarget(st, 'tg:-1000000000101', 'whatsapp', SKIP).jid).toBe(TG_SAME);
  });
  it('an id nobody has seen is refused clearly', () => {
    expect(resolveTarget(st, 'tg:-100999', 'whatsapp', SKIP).error).toMatch(/no chat matches "tg:-100999" — telegram has no chat with that id/);
    expect(resolveTarget(st, 'tg:-1000000000101/9', 'whatsapp', SKIP).error).toMatch(/no chat/);
  });
  it('a prefix that is not a surface is not a qualifier', () => {
    expect(surfaceQualifier(st, 'Note: something')).toBeNull();
    expect(resolveTarget(st, 'Team: Room', 'whatsapp', SKIP).error).toMatch(/^no chat matches/);
  });
  it('the old shapes are untouched: unqualified cross-surface, verbatim @jid', () => {
    expect(resolveTarget(st, 'Only Telegram', 'whatsapp', SKIP)).toEqual({ jid: 'tg:-1009', name: 'Only Telegram', surface: 'telegram' });
    expect(resolveTarget(st, WA_HERE, 'telegram', SKIP)).toMatchObject({ jid: WA_HERE, surface: 'whatsapp' });
  });
});

describe('targetLabel', () => {
  it('names the surface when the name is also elsewhere, or the chat is on another surface; else the bare name', () => {
    expect(targetLabel({ name: 'Team Room', surface: 'whatsapp', alsoOn: ['telegram'] }, 'whatsapp')).toBe('Team Room (whatsapp)');
    expect(targetLabel({ name: 'Billing', surface: 'telegram' }, 'whatsapp')).toBe('Billing (telegram)');
    expect(targetLabel({ name: 'Daniel', surface: 'telegram' }, 'telegram')).toBe('Daniel');
  });
});

describe('the /msg grammar carries the qualifier', () => {
  it('a reply action: tg:"Name" text, tg:id text, and the old forms', () => {
    const run = (t) => parseReplyActions(t, { surface: 'whatsapp', chatId: 'c1' }, { handles: ['e'] }).run[0];
    expect(run('/e msg tg:"Team Room" hola')).toMatchObject({ target: 'tg:Team Room', text: 'hola' });
    expect(run('/e msg tg:-1000000000101/3 hola\nmas')).toMatchObject({ target: 'tg:-1000000000101/3', text: 'hola\nmas' });
    expect(run('/e msg "Team Room" hola')).toMatchObject({ target: 'Team Room', text: 'hola' });
    expect(run('/e msg Daniel hola')).toMatchObject({ target: 'Daniel', text: 'hola' });
  });
});

describe('the /msg command', () => {
  function build() {
    let st = world();
    const sent = [], posts = [];
    const cmds = createCommands({
      getConfig: () => ({ node_name: 'n', agents: { leo: {} } }),
      send: async (chatId, text) => sent.push({ chatId, text }),
      loadState: async () => st, writeState: async (s) => { st = s; },
      forkBridge: { postReply: async (chatId, text, reply, opts) => { posts.push({ chatId, text, opts }); return true; } },
      onLog: () => {},
    });
    const msg = (body) => cmds.run({ chatId: WA_HERE, surface: 'whatsapp', msgId: 'm1', body, isSender: true, commandBeing: 'leo', commandHandle: 'leo' });
    return { msg, sent, posts };
  }
  it('a plain name that is exact on two surfaces sends nothing and lists both, each with its target', async () => {
    const { msg, sent, posts } = build();
    await msg('/msg "Team Room" hi');
    expect(posts).toHaveLength(0);
    expect(sent.at(-1).text).toContain('1. Team Room (whatsapp) → whatsapp:"Team Room"\n2. Team Room (telegram) → telegram:"Team Room"');
  });
  it('wa:"Team Room" sends to the WhatsApp one, the confirmation naming the surface', async () => {
    const { msg, sent, posts } = build();
    await msg('/msg wa:"Team Room" hi');
    expect(posts.map((p) => p.chatId)).toEqual([WA_SAME]);
    expect(sent.at(-1).text).toBe('sent to Team Room');
  });
  it('tg:"Team Room" goes to the telegram chat; so does the id, and a topic', async () => {
    const { msg, sent, posts } = build();
    await msg('/msg tg:"Team Room" one');
    await msg(`/msg ${TG_SAME} two`);
    await msg(`/msg ${TG_TOPIC} three`);
    expect(posts.map((p) => [p.chatId, p.text])).toEqual([[TG_SAME, 'one'], [TG_SAME, 'two'], [TG_TOPIC, 'three']]);
    expect(sent.map((s) => s.text)).toEqual(['sent to Team Room (telegram)', 'sent to Team Room (telegram)', 'sent to Billing (telegram)']);
  });
  it('an unknown id is refused, nothing posted', async () => {
    const { msg, sent, posts } = build();
    await msg('/msg tg:-100777 hi');
    expect(posts).toEqual([]);
    expect(sent.at(-1).text).toMatch(/^`?\/msg`?: no chat matches "tg:-100777"/);
  });
});
