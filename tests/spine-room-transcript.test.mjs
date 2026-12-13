// A being pinned node-wide (agents.<name>.scope: agent/<name>) is ONE thread across every chat, so its
// room's transcript.md is that thread's record: every line its turns were handed and every reply, in
// order, across chats. The chats' own transcripts are unchanged.
import { describe, it, expect } from 'vitest';
import { createSpine } from '../src/spine/spine.mjs';
import { createTranscript } from '../src/spine/transcript.mjs';
import { setRoomNode } from '../src/room-core.mjs';
setRoomNode('kg');   // this node's file names (boot sets it from node_name)

const norm = (p) => String(p).split(String.fromCharCode(92)).join('/');
const body = (files, suffix) => [...files.entries()].find(([p]) => norm(p).endsWith(suffix))?.[1] ?? null;
const blocks = (text) => String(text ?? '').split(/\n{2,}/).map((b) => b.trim()).filter((b) => b && !b.startsWith('---') && !/^(name|surface|slug|chat_id|thread_id):/m.test(b));

function build({ pin = true } = {}) {
  const files = new Map();
  const io = {
    appendFile: async (p, d) => { files.set(p, (files.get(p) ?? '') + d); },
    mkdir: async () => {},
    existsSync: (p) => files.has(p),
    readFile: async (p) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
    writeFile: async (p, d) => { files.set(p, d); },
    stat: async (p) => { if (!files.has(p)) throw new Error('ENOENT'); return { size: files.get(p).length }; },
    readdir: async () => [],
  };
  const transcript = createTranscript({ contacts: { resolve: async (_s, c) => `slug-${c}` }, io, now: () => new Date(Date.UTC(2026, 11, 8, 15, 0)) });
  let cb = null;
  const brain = {
    turn: async (_b, ev) => ({ text: `answer to ${ev.body}`, being: 'wren' }),
    ...(pin ? { scopeOf: async () => ({ surface: 'agent', chatId: 'wren', pinned: true }) } : {}),
  };
  const spine = createSpine({
    bridge: { onMessage(fn) { cb = fn; }, send() {}, stop() {} }, brain, store: { recordThread() {} },
    identity: { build: (m) => ({ ...m, line: `An@[${m.chatName}].wa (10:00): ${m.body}` }) },
    router: { resolve: () => 'wren' },
    gating: { async decide(_t, ev) { return { mode: 'accum', receives: true, mayReply: !ev.body.startsWith('amb'), sendToEgpt: 'mode' }; }, surfaces: () => true },
    sender: { open() { return { update() {}, fail() {}, async finish() {} }; } },
    transcript, heartbeats: { runDue() {} },
    readTranscript: async (chatId) => body(files, `slug-${chatId}/transcript.kg.md`),
    clock: { now: () => 1000 },
  });
  spine.start();
  const emit = (chatId, text) => cb({ surface: 'wa', chatId, chatName: chatId, senderId: 'u-1', senderName: 'An', msgId: `${chatId}-${text}`, ts: Date.UTC(2026, 11, 8, 10, 0), body: text, kind: 'text', raw: {} });
  return { files, emit };
}

describe('a pinned being\'s room transcript', () => {
  it('records both chats\' accumulated lines, prompt lines and replies in order, once each', async () => {
    const h = build();
    await h.emit('A', 'amb1');
    await h.emit('A', 'hi A');
    await h.emit('B', 'amb2');
    await h.emit('B', 'hi B');
    const room = blocks(body(h.files, 'agents/wren/transcript.kg.md'));
    expect(room.filter((b) => !b.startsWith('[ '))).toEqual([
      'An@[A].wa (10:00): amb1',
      'An@[A].wa (10:00): hi A',
      expect.stringMatching(/^wren@\[A\]\.wa \(15:00\): answer to hi A/),
      'An@[B].wa (10:00): amb2',
      'An@[B].wa (10:00): hi B',
      expect.stringMatching(/^wren@\[B\]\.wa \(15:00\): answer to hi B/),
    ]);
    // the chats keep their own record
    expect(blocks(body(h.files, 'slug-A/transcript.kg.md')).some((b) => b.includes('hi A'))).toBe(true);
    expect(blocks(body(h.files, 'slug-A/transcript.kg.md')).some((b) => b.includes('hi B'))).toBe(false);
  });

  it('starts over after the room\'s transcript rolls (rethread)', async () => {
    const h = build();
    await h.emit('A', 'hi A');
    const path = [...h.files.keys()].find((p) => norm(p).endsWith('agents/wren/transcript.kg.md'));
    h.files.set(path, '---\nthread_id: null\n---\n\n');
    await h.emit('A', 'again');
    const room = blocks(body(h.files, 'agents/wren/transcript.kg.md'));
    expect(room[0]).toBe('An@[A].wa (10:00): again');
  });

  it('an unscoped being writes nothing to a room', async () => {
    const h = build({ pin: false });
    await h.emit('A', 'hi A');
    expect([...h.files.keys()].some((p) => norm(p).includes('agents/'))).toBe(false);
  });
});
