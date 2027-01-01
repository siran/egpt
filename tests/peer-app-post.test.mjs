// peer-app-post.test.mjs — the operator's app line posted by node KG's bot (postAsOperator) is read by node HER through its limbs.telegram.<c>.peers entry:
// it opens with the head peer-relay.mjs already reads ("🤖 <name>: "), so it is the operator's turn there and wakes the @mentioned being.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startTelegramBridge } from '../src/bridges/telegram.mjs';
import { relayWakes } from '../src/spine/router.mjs';
import { createSignal } from './event-signal.mjs';

const { emit, until } = createSignal();
const KGBOT = '100000002', CHAT = 'tg:-5000000001', RAW_CHAT = -5000000001;
const PEER = { bot: KGBOT, node: 'kg', chat: CHAT, operator_name: 'An', wake: ['wren'] };
const NOW_S = Math.floor(Date.now() / 1000);

function fakeApi(me) {
  const queue = []; let parked = null, updateId = 1000, handed = 0, nextId = 700;
  const api = { batches: 0, dispatched: 0, sent: [] };
  const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
  api.fetch = async (url, init) => {
    if (url.includes('/file/bot')) return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('opus').buffer };
    const method = url.split('/').pop();
    if (method === 'getFile') return ok({ file_id: 'n1', file_path: 'voice/n1.oga' });
    if (method === 'getUpdates') {
      api.dispatched = handed; emit();
      if (queue.length) { handed++; return queue.shift(); }
      return new Promise((resolve, reject) => { parked = resolve; init.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    }
    if (method === 'getMe') return ok(me);
    if (method === 'sendMessage') { const b = JSON.parse(init.body); api.sent.push(b.text); return ok({ message_id: nextId++, date: NOW_S, chat: { id: RAW_CHAT, type: 'supergroup', title: 'Fake Group' }, text: b.text }); }
    return ok(true);
  };
  api.raw = (...ups) => { const r = ok(ups.map((u) => ({ update_id: ++updateId, ...u }))); api.batches++; if (parked) { const p = parked; parked = null; handed++; p(r); } else queue.push(r); };
  return api;
}
const start = (api, extra = {}) => {
  const incoming = [];
  const bridge = startTelegramBridge({
    telegramToken: '123456:FAKE', connection: 'main', fetch: api.fetch, isAllowedUser: () => false, wakeWords: ['wren'], nodeName: 'her',
    onIncoming: (body, from) => { incoming.push({ body, from }); emit(); }, ...extra,
  });
  return { bridge, incoming };
};
const fromKg = (over = {}) => ({ message_id: 31, date: NOW_S, chat: { id: RAW_CHAT, type: 'supergroup', title: 'Fake Group' }, from: { id: Number(KGBOT), is_bot: true, first_name: 'kg' }, ...over });
const herHears = async (message, peers = [PEER]) => {
  const api = fakeApi({ id: 99, is_bot: true, username: 'her_bot', can_read_all_group_messages: true });
  const { bridge, incoming } = start(api, { peers: () => peers });
  await bridge.startupReady;
  api.raw({ message });
  await until(() => expect(api.dispatched).toBe(api.batches)); await bridge.idle();
  bridge.stop();
  return incoming[0];
};

describe('the operator\'s app post, kg → her', () => {
  it('kg\'s postAsOperator posts the head the peers path reads; her peers entry makes it his turn and wakes the @mentioned being', async () => {
    const kgApi = fakeApi({ id: Number(KGBOT), is_bot: true, username: 'kg_bot', can_read_all_group_messages: true });
    const kg = start(kgApi);
    await kg.bridge.startupReady;
    await kg.bridge.postAsOperator(CHAT, { text: 'wren hola', name: 'An', userId: '100000001' });
    kg.bridge.stop();
    expect(kgApi.sent).toEqual(['🤖 An: wren hola']);
    const got = await herHears(fromKg({ text: kgApi.sent[0] }));
    expect(got.from).toMatchObject({ fromNode: 'kg', relay: { kind: 'operator', words: 'wren hola' } });
    const ev = { surface: 'telegram', fromNode: got.from.fromNode, relay: got.from.relay, body: got.body };
    expect(relayWakes('wren', {}, ev)).toBe(true);
    expect(relayWakes('finch', {}, ev)).toBe(false);
  });
  it('under his emoji it is read the same way', async () => {
    const kgApi = fakeApi({ id: Number(KGBOT), is_bot: true, username: 'kg_bot', can_read_all_group_messages: true });
    const kg = start(kgApi);
    await kg.bridge.startupReady;
    await kg.bridge.postAsOperator(CHAT, { text: 'wren hola', name: 'An', emoji: '🧑', userId: '100000001' });
    kg.bridge.stop();
    expect(kgApi.sent).toEqual(['[ 🧑 An ] wren hola']);
    const got = await herHears(fromKg({ text: kgApi.sent[0] }));
    expect(got.body).toBe('wren hola');
    expect(got.from).toMatchObject({ senderName: 'An', fromNode: 'kg', relay: { kind: 'operator', words: 'wren hola' } });
  });
  it('a caption carries the head the same way', async () => {
    const got = await herHears(fromKg({ caption: '🤖 An: wren mira', photo: [{ file_id: 'p', file_unique_id: 'p', file_size: 1 }] }));
    expect(got.from.relay).toMatchObject({ kind: 'operator', words: 'wren mira' });
  });
  it.each([
    ['an unlisted bot', fromKg({ text: '🤖 An: wren hola', from: { id: 555, is_bot: true, first_name: 'x' } }), [PEER]],
    ['no peers configured', fromKg({ text: '🤖 An: wren hola' }), []],
    ['a being\'s stamp', fromKg({ text: '🌊 mer: wren hola' }), [PEER]],
    ['another name', fromKg({ text: '🤖 Ana: wren hola' }), [PEER]],
    ['a bare name without the head', fromKg({ text: 'An: wren hola' }), [PEER]],
    ['another chat', fromKg({ text: '🤖 An: wren hola', chat: { id: -5000000009, type: 'supergroup', title: 'Other' } }), [PEER]],
  ])('%s: the line stays the bot\'s', async (_n, msg, peers) => {
    const got = await herHears(msg, peers);
    expect(got.from.relay ?? null).toBeNull();
    expect(got.from.fromNode ?? null).toBeNull();
  });

  it('the identity is his: his name, the app mark, the words without the head; authorized stays false and the wake is the relay\'s alone', async () => {
    const got = await herHears(fromKg({ text: '🤖 An: wren hola' }));
    expect(got.body).toBe('wren hola');
    expect(got.from).toMatchObject({ senderName: 'An', viaApp: true, authorized: false, userId: KGBOT });
  });
  it('a voice note from the app: the caption head is read before the transcript replaces the text; the transcribed words are his turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-peer-voice-'));
    try {
      const api = fakeApi({ id: 99, is_bot: true, username: 'her_bot', can_read_all_group_messages: true });
      const { bridge, incoming } = start(api, {
        peers: () => [PEER], mediaDir: dir, postsBackDelayMs: 0,
        transcribe: async (p, cfg, log, meta) => { meta.durationSec = 3; return 'wren hola'; },
        resolveTranscriptionService: async () => ({ enabled: true, postsBack: false, listeningReaction: false }),
      });
      await bridge.startupReady;
      api.raw({ message: fromKg({ caption: '🤖 An', voice: { file_id: 'n1', duration: 3, mime_type: 'audio/ogg' } }) });
      await until(() => expect(incoming).toHaveLength(2));
      bridge.stop();
      const out = incoming[1];
      expect(out.body).toMatch(/^\(voice transcription, 3s.*\) wren hola$/);
      expect(out.from).toMatchObject({ voiceLine: 'outcome', senderName: 'An', viaApp: true, fromNode: 'kg', relay: { kind: 'operator' } });
      const ev = { surface: 'telegram', fromNode: out.from.fromNode, relay: out.from.relay, body: out.body, isVoice: true };
      expect(relayWakes('wren', {}, ev)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
