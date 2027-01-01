// app-voice-boot.test.mjs — a voice note in the app's own chat through a real boot: the 🎧 on it from its
// arrival, before there is a transcript; and the being's voice reply, kept in the chat folder's media/ and served. The
// transcriber is a fake held open; the piper worker is a fake on loopback.
import { describe, it, expect, afterAll, vi } from 'vitest';

const _T = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-app-voice-boot-home`;
  process.env.EGPT_HOME = dir;
  return { home: dir, decode: null };
});

// As the pipeline with a remote worker: the decode-start hook is never called.
vi.mock('../src/spine/transcription.mjs', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    createTranscription: (opts) => ({
      ...real.createTranscription(opts),
      transcribe: async (path) => _T.decode(path),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false, listeningReaction: 'operator' }),
    }),
  };
});

import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { createSignal } from './event-signal.mjs';

const { emit, until } = createSignal();
const live = [];
afterAll(async () => {
  while (live.length) await live.pop()();
  delete process.env.EGPT_HOME;
  await fs.rm(_T.home, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
});

async function piper() {
  const port = await freeSafeHttpPort();
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'audio/ogg' }); res.end('OggS voice reply'); });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  live.push(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  return `http://127.0.0.1:${port}`;
}

function sse(href, headers) {
  const ac = new AbortController(), events = [];
  (async () => {
    const res = await fetch(href, { signal: ac.signal, headers });
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
        buf = buf.slice(i + 2);
        if (data) { events.push(JSON.parse(data.slice(6))); emit(); }
      }
    }
  })().catch(() => {});
  return { events, close: () => ac.abort() };
}

describe('a voice note in an app chat, through boot', () => {
  it('🎧 on the note before its transcript; then the being\'s voice reply: in media/, a reply to the text, served', async () => {
    const { boot } = await import('../src/spine/boot.mjs');
    const { emptyState, getContact } = await import('../src/conversations-state.mjs');
    const { Room } = await import('../src/room-core.mjs');
    const endpoint = await piper();
    const port = await freeSafeHttpPort();
    let state = emptyState();
    const cfg = {
      node_name: 'kg', user_name: 'John', limbs: { app: { port, operator_name: 'An' } },
      agents: { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], body_emoji: '🐶', name: 'E' } },
      voice_service: { use_config: 'p', p: { voice: 'v', fallback_order: ['w'], w: { type: 'piper-server-remote', endpoint, token: 'a2V5' } } },
    };
    const node = await boot({
      readConfig: () => cfg,
      startBridge: async () => { throw new Error('no Beeper on this node'); },
      makeSession: () => ({ sessionId: 's', async turn() { return { text: 'claro', sessionId: 's' }; }, close() {} }),
      probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => state,
      writeState: async (s) => { state = s; },
      ingest: false, tickMs: 0, log: { line: () => {} },
    });
    live.push(() => node.stop());
    const base = `http://127.0.0.1:${port}/app/`;
    let auth = {};
    const call = (method, path, body, headers = { 'Content-Type': 'application/json' }) => fetch(`${base}${path}`, { method, headers: { ...headers, ...auth }, body });
    const { token } = await (await call('POST', 'pair', JSON.stringify({ code: node.appDevices.issue('pixel').code, device: 'Pixel' }))).json();
    auth = { Authorization: `Bearer ${token}` };
    await call('POST', 'chats', JSON.stringify({ being: 'e' }));
    const stream = sse(`${base}chats/app%3Aegpt/events?since=0`, auth);
    live.push(async () => stream.close());

    let release;
    _T.decode = () => new Promise((r) => { release = r; });
    const { message } = await (await call('POST', 'chats/app%3Aegpt/files', 'opus', { 'Content-Type': 'audio/ogg', 'X-Filename': 'voice-1.ogg', 'X-Voice': '1' })).json();
    const of = (id) => stream.events.filter((e) => e.id === id);
    await until(() => expect(of(message.id).at(-1).reactions).toEqual([{ emoji: '🎧', by: 'e' }]));
    expect(of(message.id).some((e) => e.transcript)).toBe(false);

    await until(() => expect(release).toBeTypeOf('function'));
    release('hola');
    const spoken = () => stream.events.find((e) => e.from === 'e' && e.file);
    await until(() => expect(spoken()).toBeTruthy());
    const voice = spoken();
    const text = stream.events.find((e) => e.from === 'e' && e.text === 'claro');
    expect(voice).toMatchObject({ text: '', done: true, reply_to: { id: text.id, from: 'e', text: 'claro' }, file: { mime: 'audio/ogg', ready: true } });
    expect(of(message.id).at(-1)).toMatchObject({ text: 'hola', transcript: true });
    expect((of(message.id).at(-1).reactions ?? []).map((r) => r.emoji)).not.toContain('🎧');
    expect(await (await call('GET', `files/${voice.file.id}`)).text()).toBe('OggS voice reply');
    const media = join(Room.forChat('app', getContact(state, 'app', 'app:egpt').slug).mediaDir);
    expect(await fs.readdir(media)).toContain(voice.file.name);
    const listed = await (await call('GET', 'chats/app%3Aegpt/media')).json();
    expect(listed.find((f) => f.name === voice.file.name)).toMatchObject({ type: 'audio', from: 'E' });
  });
});

// The chat list's voice button uploads to the being's own chat (X-Voice), so that chat's being alone must take it.
describe('a voice note to a being\'s own chat wakes that being alone, through boot', () => {
  it('no handle, another being\'s spoken name, its @handle, mode accum: one turn each, never the other being\'s', async () => {
    const { boot } = await import('../src/spine/boot.mjs');
    const { emptyState, getContact } = await import('../src/conversations-state.mjs');
    const port = await freeSafeHttpPort();
    let state = emptyState();
    const agent = (handle, emoji) => ({ configuration: 'egpt', handles: [handle], voice_handles: [`${handle}voz`], body_emoji: emoji, name: handle });
    const node = await boot({
      readConfig: () => ({ node_name: 'kg', user_name: 'John', limbs: { app: { port, operator_name: 'An' } }, agents: { uno: agent('uno', '🐶'), dos: agent('dos', '🐦') } }),
      startBridge: async () => { throw new Error('no Beeper on this node'); },
      makeSession: () => ({ sessionId: 's', async turn() { return { text: 'claro', sessionId: 's' }; }, close() {} }),
      probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => state,
      writeState: async (s) => { state = s; },
      ingest: false, tickMs: 0, log: { line: () => {} },
    });
    live.push(() => node.stop());
    const base = `http://127.0.0.1:${port}/app/`;
    let auth = {};
    const call = (method, path, body, headers = { 'Content-Type': 'application/json' }) => fetch(`${base}${path}`, { method, headers: { ...headers, ...auth }, body });
    const { token } = await (await call('POST', 'pair', JSON.stringify({ code: node.appDevices.issue('pixel').code, device: 'Pixel' }))).json();
    auth = { Authorization: `Bearer ${token}` };
    const { id } = await (await call('POST', 'chats', JSON.stringify({ being: 'uno' }))).json();
    const chat = `chats/${encodeURIComponent(id)}`;
    const stream = sse(`${base}${chat}/events?since=0`, auth);
    live.push(async () => stream.close());
    const replies = () => [...new Map(stream.events.filter((e) => e.from && e.from !== 'operator' && e.done).map((e) => [e.id, e.from])).values()];

    let n = 0;
    const note = async (heard) => {
      _T.decode = async () => heard;
      await call('POST', `${chat}/files`, 'opus', { 'Content-Type': 'audio/ogg', 'X-Filename': `voice-${++n}.ogg`, 'X-Voice': '1' });
      await until(() => expect(replies()).toHaveLength(n));
    };
    await note('hola');
    await note('dosvoz, dime la hora');
    await note('@dos dime la hora');
    const { slug } = getContact(state, 'app', id);
    state.contacts.app[id].agents.uno.mode = 'accum';
    expect(slug).toBeTruthy();
    await note('dosvoz otra vez');
    await note('hola');   // a turn of dos's from the note before would have replied by now
    expect(replies()).toEqual(['uno', 'uno', 'uno', 'uno', 'uno']);
  });
});
