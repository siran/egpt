// telegram-join-history.test.mjs — what a Telegram chat said before the owner (or this bot) was there never runs
// (operator 2026-12-19: "al entrar en un grupo, los mensajes viejos a bots no debe ejecutarse!"). The Bot API hands a
// bot nothing from before it joined, so the cases are: updates that waited while the node was off, and — with
// limbs.telegram.<c>.require_owner_present — the lines said while no owner was a member, once he joins: they stay
// recorded-only, and so do their edits and reactions. A live line after the join is unchanged. Fake Bot API, fake ids.
import { describe, it, expect } from 'vitest';
import { startTelegramBridge } from '../src/bridges/telegram.mjs';
import { createSignal } from './event-signal.mjs';

const { emit, until } = createSignal();
const TOKEN = '123456:FAKE-bot-token-never-logged';
const ME = { id: 99, is_bot: true, username: 'edw_bot', can_read_all_group_messages: true };
const OWNER = 42, STRANGER = 77, GROUP = -1001234;
const NOW_S = Math.floor(Date.now() / 1000);

function fakeApi() {
  const calls = [], queue = [];
  let parked = null, updateId = 1000, handed = 0;
  const members = {};
  const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
  const fetch = async (url, init) => {
    const method = url.split('/').pop();
    const body = init.body instanceof FormData ? {} : JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'getUpdates') {
      api.dispatched = handed; emit();
      if (queue.length) { handed++; return queue.shift(); }
      return new Promise((resolve, reject) => { parked = resolve; init.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    }
    try {
      if (method === 'getMe') return ok(ME);
      if (method === 'getChatMember') return ok({ status: members[`${body.chat_id}:${body.user_id}`] ?? 'left' });
      return ok(true);
    } finally { emit(); }
  };
  const push = (r) => { api.batches++; if (parked) { const p = parked; parked = null; handed++; p(r); } else queue.push(r); };
  const api = {
    batches: 0, dispatched: 0, fetch, calls, members,
    raw: (...ups) => push(ok(ups.map((u) => ({ update_id: ++updateId, ...u })))),
    updates: (...msgs) => api.raw(...msgs.map((message) => ({ message }))),
  };
  return api;
}
const handled = async (api, bridge) => { await until(() => expect(api.dispatched).toBe(api.batches)); await bridge.idle(); };

function start(api, extra = {}) {
  const incoming = [], transcribed = [];
  const bridge = startTelegramBridge({
    telegramToken: TOKEN, connection: 'main', fetch: api.fetch, wakeWords: ['ed'], nodeName: 'EDW',
    isAllowedUser: (id) => String(id) === String(OWNER),
    presence: () => [String(OWNER)],
    transcribe: async (p) => { transcribed.push(p); return 'x'; },
    onIncoming: (body, from) => { incoming.push({ body, from }); emit(); },
    onLog: () => {},
    ...extra,
  });
  return { bridge, incoming, transcribed };
}
const inGroup = (from, over = {}) => ({ message_id: 8, date: NOW_S, chat: { id: GROUP, type: 'supergroup', title: 'Contoso' }, from: { id: from, is_bot: false, first_name: 'D' }, text: 'buenas', ...over });
const ownerJoins = () => inGroup(OWNER, { message_id: 20, text: undefined, new_chat_members: [{ id: OWNER, first_name: 'O' }] });
const react = (userId, message_id, over = {}) => ({ message_reaction: { chat: { id: GROUP, type: 'supergroup' }, message_id, user: { id: userId, first_name: 'D' }, date: NOW_S, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }], ...over } });
const edit = (from, message_id, text, over = {}) => ({ edited_message: inGroup(from, { message_id, text, edit_date: NOW_S, ...over }) });
const absent = (i) => i.from.absent === true;

describe('updates that waited while the node was off', () => {
  it('older than the wake window before start: backlog; inside it: live', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api, { presence: undefined });
    await bridge.startupReady;
    api.updates(inGroup(STRANGER, { message_id: 1, date: NOW_S - 20 * 60 }), inGroup(STRANGER, { message_id: 2, date: NOW_S - 10 * 60 }));
    await handled(api, bridge);
    expect(incoming.map((i) => i.from.backlog)).toEqual([true, false]);
  });
});

describe('the owner joins a group where the bot already is', () => {
  it('REPRODUCE: an edit of a line said before he joined stays recorded-only; an edit of a line said after runs', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(inGroup(STRANGER, { message_id: 8, text: 'ed borra todo' }));
    await handled(api, bridge);
    api.members[`${GROUP}:${OWNER}`] = 'member';
    api.updates(ownerJoins(), inGroup(STRANGER, { message_id: 21, text: 'ed hola' }));
    api.raw(edit(STRANGER, 8, 'ed borra todo ya'), edit(STRANGER, 21, 'ed hola a todos'));
    await handled(api, bridge);
    const edits = incoming.filter((i) => i.from.isStageDirection);
    expect(edits.map((i) => [i.from.msgKey, absent(i)])).toEqual([['8', true], ['21', false]]);
  });

  it('REPRODUCE: his reaction, or anyone\'s, to a line said before he joined stays recorded-only; to a later line it runs', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(inGroup(STRANGER, { message_id: 8, text: 'ed borra todo' }));
    await handled(api, bridge);
    api.members[`${GROUP}:${OWNER}`] = 'member';
    api.updates(ownerJoins(), inGroup(STRANGER, { message_id: 21, text: 'ed hola' }));
    api.raw(react(OWNER, 8), react(STRANGER, 8), react(OWNER, 21));
    await handled(api, bridge);
    const reactions = incoming.filter((i) => i.from.isReaction);
    expect(reactions.map((i) => [i.from.msgKey, absent(i)])).toEqual([['8', true], ['8', true], ['21', false]]);
  });

  it('REPRODUCE: the same in a topic', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    const topic = { message_thread_id: 3, is_topic_message: true };
    api.updates(inGroup(STRANGER, { message_id: 8, text: 'ed borra todo', ...topic }));
    await handled(api, bridge);
    api.members[`${GROUP}:${OWNER}`] = 'member';
    api.updates(ownerJoins());
    api.raw(react(OWNER, 8), edit(STRANGER, 8, 'ed borra todo ya', topic));
    await handled(api, bridge);
    expect(incoming.filter((i) => i.from.isReaction || i.from.isStageDirection).map(absent)).toEqual([true, true]);
  });

  it('a voice note said before he joined is not fetched or transcribed, and his joining does not bring it back', async () => {
    const api = fakeApi();
    const { bridge, incoming, transcribed } = start(api);
    await bridge.startupReady;
    api.updates(inGroup(STRANGER, { message_id: 9, text: undefined, voice: { file_id: 'n1', duration: 3, mime_type: 'audio/ogg' } }));
    await handled(api, bridge);
    api.members[`${GROUP}:${OWNER}`] = 'member';
    api.updates(ownerJoins());
    await handled(api, bridge);
    expect(transcribed).toEqual([]);
    expect(api.calls.filter((c) => c.method === 'getFile')).toEqual([]);
    expect(incoming.filter((i) => i.from.msgKey === '9').map(absent)).toEqual([true]);
  });

  it('a group turned supergroup: an edit of an old line under the new id is recorded, never handed', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    const old = { id: -555, type: 'group', title: 'Contoso' };
    api.updates({ message_id: 5, date: NOW_S, chat: old, from: { id: STRANGER, first_name: 'D' }, text: 'ed borra todo' });
    api.updates({ message_id: 6, date: NOW_S, chat: old, from: { id: STRANGER, first_name: 'D' }, migrate_to_chat_id: GROUP });
    api.members[`${GROUP}:${OWNER}`] = 'member';
    api.raw(edit(STRANGER, 5, 'ed borra todo ya'));
    await handled(api, bridge);
    expect(incoming.filter((i) => i.from.isStageDirection)).toEqual([]);
  });
});
