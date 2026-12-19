// telegram-presence.test.mjs — limbs.telegram.<c>.require_owner_present (src/bridges/telegram.mjs): the bot answers only where an owner is.
// A private chat counts when its other person is an owner; a group (topics too) when an owner is a member, by getChatMember,
// kept per group; an owner's own line is proof; a join/leave service message settles or voids it; a failed check keeps the last
// answer. Where none is present the line still reaches the spine, flagged `absent` (recorded there, nothing else), and the limb
// itself transcribes no voice note, reads back no bare name, mirrors no edit. Owner ids are read live. Fake Bot API, fake ids.
import { describe, it, expect } from 'vitest';
import { startTelegramBridge } from '../src/bridges/telegram.mjs';
import { createSignal } from './event-signal.mjs';

const { emit, until } = createSignal();
const TOKEN = '123456:FAKE-bot-token-never-logged';
const ME = { id: 99, is_bot: true, username: 'edw_bot', can_read_all_group_messages: true };
const OWNER = 42, OWNER2 = 43, STRANGER = 77;
const NOW_S = Math.floor(Date.now() / 1000);
const GROUP = -1001234;

function fakeApi() {
  const calls = [], queue = [];
  let parked = null, updateId = 1000, nextId = 500, handed = 0;
  const members = {};                       // `${chat}:${user}` → status | { status, is_member } | Error
  const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
  const err = (code, description) => ({ status: code, json: async () => ({ ok: false, error_code: code, description }) });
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
      if (method === 'getChatMember') {
        const m = members[`${body.chat_id}:${body.user_id}`] ?? 'left';
        if (m instanceof Error) return err(500, m.message);
        return ok(typeof m === 'string' ? { status: m } : m);
      }
      if (method === 'sendMessage') return ok({ message_id: nextId++, chat: { id: Number(body.chat_id) }, text: body.text });
      return ok(true);
    } finally { emit(); }
  };
  const push = (r) => { api.batches++; if (parked) { const p = parked; parked = null; handed++; p(r); } else queue.push(r); };
  const api = {
    batches: 0, dispatched: 0, fetch, calls, members,
    updates: (...msgs) => push(ok(msgs.map((message) => ({ update_id: ++updateId, message })))),
    raw: (...ups) => push(ok(ups.map((u) => ({ update_id: ++updateId, ...u })))),
    of: (method) => calls.filter((c) => c.method === method),
  };
  return api;
}
async function handled(api, bridge) { await until(() => expect(api.dispatched).toBe(api.batches)); await bridge.idle(); }

function start(api, extra = {}) {
  const lines = [], incoming = [], edits = [], clock = { t: Date.now() };
  const owners = { list: [String(OWNER)] };
  const bridge = startTelegramBridge({
    telegramToken: TOKEN, connection: 'main', fetch: api.fetch, wakeWords: ['ed'], nodeName: 'EDW',
    isAllowedUser: (id) => String(id) === String(OWNER),
    presence: () => owners.list,
    now: () => clock.t,
    onIncoming: (body, from) => { incoming.push({ body, from }); emit(); },
    onMessageEdit: async (...a) => { edits.push(a); return false; },
    onLog: (m) => { lines.push(m); emit(); },
    ...extra,
  });
  return { bridge, lines, incoming, edits, owners, clock };
}
const privateMsg = (from = OWNER, over = {}) => ({ message_id: 7, date: NOW_S, chat: { id: from, type: 'private', first_name: 'P' }, from: { id: from, is_bot: false, first_name: 'P' }, text: 'hola', ...over });
const groupMsg = (from = STRANGER, over = {}) => ({ message_id: 8, date: NOW_S, chat: { id: GROUP, type: 'supergroup', title: 'Contoso' }, from: { id: from, is_bot: false, first_name: 'D' }, text: 'buenas', ...over });
const absent = (i) => i.from.absent === true;

describe('off by default', () => {
  it('without the option nothing is asked and nothing is flagged', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api, { presence: undefined });
    await bridge.startupReady;
    api.updates(groupMsg(), privateMsg(STRANGER));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([false, false]);
    expect(api.of('getChatMember')).toHaveLength(0);
  });
});

describe('a private chat', () => {
  it('alive when the other person is an owner; a stranger\'s line is delivered flagged absent, never asked about', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(privateMsg(OWNER), privateMsg(STRANGER, { message_id: 9 }));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([false, true]);
    expect(api.of('getChatMember')).toHaveLength(0);
    expect(api.of('sendMessage')).toHaveLength(0);
  });
});

describe('a group', () => {
  it.each([['creator'], ['administrator'], ['member'], [{ status: 'restricted', is_member: true }]])('an owner who is %j is present', async (status) => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER}`] = status;
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg());
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([false]);
    expect(api.of('getChatMember')[0].body).toEqual({ chat_id: String(GROUP), user_id: String(OWNER) });
  });
  it.each([['left'], ['kicked'], [{ status: 'restricted', is_member: false }]])('an owner who is %j is not', async (status) => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER}`] = status;
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg());
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([true]);
  });
  it('a line an owner wrote is proof by itself: no getChatMember', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg(OWNER), groupMsg(STRANGER, { message_id: 9 }));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([false, false]);
    expect(api.of('getChatMember')).toHaveLength(0);
  });
  it('any one of several owners is enough, and the ids are read live', async () => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER2}`] = 'member';
    const { bridge, incoming, owners, clock } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg());
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([true]);          // only OWNER is an owner: absent
    owners.list = [String(OWNER), String(OWNER2)];          // config changed, no restart
    clock.t += 2 * 60_000;                                  // past the absent answer's life
    api.updates(groupMsg(STRANGER, { message_id: 9 }));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([true, false]);
  });
  it('the answer is kept per group: one check serves the lines after it, until it runs out', async () => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER}`] = 'member';
    const { bridge, clock } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg(), groupMsg(STRANGER, { message_id: 9 }), groupMsg(STRANGER, { message_id: 10, message_thread_id: 3, is_topic_message: true }));
    await handled(api, bridge);
    expect(api.of('getChatMember')).toHaveLength(1);        // a topic asks about its group
    clock.t += 11 * 60_000;
    api.updates(groupMsg(STRANGER, { message_id: 11 }));
    await handled(api, bridge);
    expect(api.of('getChatMember')).toHaveLength(2);
  });
  it('a bot added before the owner joins is silent; his join (a service message) makes it answer, no restart, no check', async () => {
    const api = fakeApi();
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg());
    await handled(api, bridge);
    api.members[`${GROUP}:${OWNER}`] = 'member';
    api.updates({ message_id: 20, date: NOW_S, chat: { id: GROUP, type: 'supergroup', title: 'Contoso' }, from: { id: OWNER }, new_chat_members: [{ id: OWNER, first_name: 'O' }] });
    api.updates(groupMsg(STRANGER, { message_id: 21 }));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([true, false]);
    expect(api.of('getChatMember')).toHaveLength(1);        // only the first line's check
  });
  it('his leaving voids the answer: the next line asks again', async () => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER}`] = 'member';
    const { bridge, incoming } = start(api);
    await bridge.startupReady;
    api.updates(groupMsg());
    await handled(api, bridge);
    api.members[`${GROUP}:${OWNER}`] = 'left';
    api.updates({ message_id: 20, date: NOW_S, chat: { id: GROUP, type: 'supergroup', title: 'Contoso' }, from: { id: OWNER }, left_chat_member: { id: OWNER } });
    api.updates(groupMsg(STRANGER, { message_id: 21 }));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([false, true]);
    expect(api.of('getChatMember')).toHaveLength(2);
  });
  it('a failed check keeps the last answer; with none the group is absent and one line says so', async () => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER}`] = 'member';
    const a = start(api);
    await a.bridge.startupReady;
    api.updates(groupMsg());
    await handled(api, a.bridge);
    api.members[`${GROUP}:${OWNER}`] = new Error('Bad Gateway');
    a.clock.t += 11 * 60_000;
    api.updates(groupMsg(STRANGER, { message_id: 9 }));
    await handled(api, a.bridge);
    expect(a.incoming.map(absent)).toEqual([false, false]);

    const api2 = fakeApi(); api2.members[`${GROUP}:${OWNER}`] = new Error('Bad Gateway');
    const b = start(api2);
    await b.bridge.startupReady;
    api2.updates(groupMsg());
    await handled(api2, b.bridge);
    b.clock.t += 31_000;
    api2.updates(groupMsg(STRANGER, { message_id: 9 }));
    await handled(api2, b.bridge);
    expect(b.incoming.map(absent)).toEqual([true, true]);
    expect(b.lines.filter((l) => /could not tell whether an owner is a member/.test(l))).toHaveLength(1);
    expect(b.lines.join('\n')).not.toContain(TOKEN);
  });
});

describe('where no owner is: the line is recorded and the limb does nothing else', () => {
  it('a voice note is neither downloaded nor transcribed nor echoed; a bare-name reply posts no readback; nothing is sent', async () => {
    const api = fakeApi();
    let transcribed = 0;
    const { bridge, incoming } = start(api, { transcribe: async () => { transcribed++; return 'x'; }, readTranscript: async () => 'a transcript' });
    await bridge.startupReady;
    api.updates(privateMsg(STRANGER, { text: undefined, voice: { file_id: 'n1', duration: 3, mime_type: 'audio/ogg' } }));
    api.updates(privateMsg(STRANGER, { message_id: 12, text: 'ed', reply_to_message: { message_id: 5, from: { id: 99 }, text: 'earlier' } }));
    await handled(api, bridge);
    expect(transcribed).toBe(0);
    expect(api.of('getFile')).toHaveLength(0);
    expect(api.of('sendMessage')).toHaveLength(0);
    expect(incoming).toHaveLength(2);
    expect(incoming.every(absent)).toBe(true);
    expect(incoming[0].from.isTranscriptFromVoice).toBe(false);
  });
  it('an edit and a reaction are flagged the same, and the edit is not mirrored', async () => {
    const api = fakeApi();
    const { bridge, incoming, edits } = start(api);
    await bridge.startupReady;
    api.updates(privateMsg(STRANGER, { text: 'uno' }));
    api.raw({ edited_message: privateMsg(STRANGER, { text: 'dos', edit_date: NOW_S }) });
    api.raw({ message_reaction: { chat: { id: STRANGER, type: 'private' }, message_id: 7, user: { id: STRANGER, first_name: 'P' }, date: NOW_S, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } });
    await handled(api, bridge);
    expect(incoming).toHaveLength(3);
    expect(incoming.every(absent)).toBe(true);
    expect(edits).toEqual([]);
  });
  it('the owner\'s own edit is mirrored as ever', async () => {
    const api = fakeApi();
    const { bridge, incoming, edits } = start(api);
    await bridge.startupReady;
    api.updates(privateMsg(OWNER, { text: 'uno' }));
    api.raw({ edited_message: privateMsg(OWNER, { text: 'dos', edit_date: NOW_S }) });
    await handled(api, bridge);
    expect(incoming.some(absent)).toBe(false);
    expect(edits).toHaveLength(1);
  });
});

describe('what must keep working: the owner is a member, the lines come from others', () => {
  it('a visitor\'s line and a peer bot\'s post in a group the owner belongs to are alive', async () => {
    const api = fakeApi(); api.members[`${GROUP}:${OWNER}`] = 'administrator';
    const peers = [{ bot: '555', node: 'nu', chat: `tg:${GROUP}`, operator_only: true, wake: ['wren'] }];
    const { bridge, incoming } = start(api, { peers: () => peers });
    await bridge.startupReady;
    api.updates(groupMsg(STRANGER, { text: 'ed hola, soy un visitante' }), groupMsg(555, { message_id: 9, text: 'wren hola' }));
    await handled(api, bridge);
    expect(incoming.map(absent)).toEqual([false, false]);
  });
});
