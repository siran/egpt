// app-limb-diary.test.mjs — GET /app/diary/<day>: the day's timeline (files, links, changed notes) on a real loopback server.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

const BEINGS = { egpt: { key: 'egpt', handle: 'e', name: 'E', emoji: '🐶' } };
const NOON = Date.UTC(2026, 11, 21, 12, 0);
const line = (when, kind, id, name) => `- ${when} · Ana · ${kind} · #${id} · [${name}](${name})\n`;

async function diaryLimb(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-diary-'));
  const root = join(dir, 'conv'), other = join(dir, 'other'), notesDir = join(dir, 'notes');
  for (const d of [join(root, 'media'), join(other, 'media'), notesDir]) await mkdir(d, { recursive: true });
  const port = await freeSafeHttpPort();
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const b = await startAppBridge({
    port, stateDir: dir, devices, notesDir, now: () => NOON,
    node: () => ({ name: 'kg', version: '0.2.0' }), status: async () => ({ node: 'kg', beings: [] }),
    beingOf: (w) => BEINGS[w] ?? Object.values(BEINGS).find((x) => x.handle === w) ?? null, beingsFor: async () => Object.values(BEINGS), onChat: async () => {}, onIncoming: () => {}, onLog: () => {},
    folderOf: async () => root, operatorName: 'An',
    conversations: async () => [{ conversation: 'conv-other', title: 'Other group', last_ts: NOON, transcript: null }, { conversation: 'conv-old', title: 'Old group', last_ts: NOON - 5 * 86_400_000, transcript: null }],
    conversationFolder: async (c) => (c === 'conv-other' ? { dir: other, title: 'Other group' } : null),
    ...extra,
  });
  live.push(async () => { await b.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}/app/`;
  let token = null;
  const call = (method, path, body) => fetch(`${base}${path}`, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const pair = async (guest) => {
    const r = await call('POST', 'pair', { code: devices.issue(guest ? null : 'pixel', guest ? { guest } : {}).code, device: 'Pixel' });
    token = (await r.json()).token;
  };
  return { b, call, pair, root, other };
}

describe('GET /app/diary/<day>', () => {
  it('merges files, links and notes of the day, newest first; other days and diary notes are left out', async () => {
    const L = await diaryLimb();
    await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    const names = ['20261221-090000-ana-image-m1.jpg', '20261221-100000-ana-audio-m2.ogg', '20261220-100000-ana-image-m3.jpg', '20261221-110000-ana-document-m4.pdf'];
    for (const n of names) await writeFile(join(L.root, 'media', n), 'x');
    await writeFile(join(L.root, 'media', 'index.md'), line('2026-12-21 09:00', 'image', 'm1', names[0]).replace('\n', ' — the bridge\nsecond line\n') + line('2026-12-21 10:00', 'audio', 'm2', names[1]) + line('2026-12-20 10:00', 'image', 'm3', names[2]));
    await writeFile(join(L.other, 'media', names[3]), 'x');
    await writeFile(join(L.other, 'media', 'index.md'), line('2026-12-21 11:00', 'document', 'm4', names[3]));
    await L.b.send('mira https://example.com/a', { chatId: 'app:egpt' });
    expect((await L.call('PUT', 'notes/note-0001', { body: '# Compras\n\npan', base_rev: 0 })).status).toBe(200);
    expect((await L.call('PUT', 'notes/diary-2026-12-21', { body: '# 2026-12-21', base_rev: 0 })).status).toBe(200);
    const r = await L.call('GET', 'diary/2026-12-21?tz=0');
    expect(r.status).toBe(200);
    const items = await r.json();
    expect(items.map((i) => [i.kind, i.name ?? i.title])).toEqual([
      ['link', 'https://example.com/a'], ['note', 'Compras'], ['media', names[3]], ['voice', names[1]], ['media', names[0]],
    ]);
    expect(items.map((i) => i.ts)).toEqual([...items.map((i) => i.ts)].sort((a, b) => b - a));
    expect(items.find((i) => i.name === names[3]).chat).toEqual({ id: 'conv-other', title: 'Other group' });
    expect(items.find((i) => i.name === names[0])).toMatchObject({ from: 'Ana', caption: 'the bridge', thumb_url: expect.stringMatching(/^\/app\/files\//) });
    expect(items.find((i) => i.name === names[1])).not.toHaveProperty('thumb_url');
    const file = await L.call('GET', items.find((i) => i.name === names[0]).url.replace('/app/', ''));
    expect(await file.text()).toBe('x');
  });

  it('tz shifts the day window; a bad day or tz is 400; a guest is 403; a conversation untouched since the day is not read', async () => {
    const L = await diaryLimb();
    await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    await L.b.send('hola', { chatId: 'app:egpt' });
    await writeFile(join(L.root, 'media', '20261221-230000-ana-image-m1.jpg'), 'x');
    await writeFile(join(L.root, 'media', 'index.md'), line('2026-12-21 23:00', 'image', 'm1', '20261221-230000-ana-image-m1.jpg'));
    const names = async (q) => (await (await L.call('GET', `diary/${q}`)).json()).map((i) => i.name);
    expect(await names('2026-12-21?tz=0')).toEqual(['20261221-230000-ana-image-m1.jpg']);
    expect(await names('2026-12-22?tz=-60')).toEqual([]);
    expect(await names('2026-12-21?tz=120')).toEqual([]);          // 23:00 UTC is 01:00 on the 22nd at UTC+2
    expect(await names('2026-12-21?tz=-60')).toEqual(['20261221-230000-ana-image-m1.jpg']);
    for (const q of ['2026-13-01', '2026-02-30', 'today', '2026-12-21?tz=x', '2026-12-21?tz=5000']) expect((await L.call('GET', `diary/${q}`)).status).toBe(400);
    await L.pair('Maria');
    expect((await L.call('GET', 'diary/2026-12-21')).status).toBe(403);
  });

  it('one entry per message, the operator\'s own; captions without the stamp and sign; msg: what a jump needs', async () => {
    const L = await diaryLimb({ signsOf: () => ['🏰'], msgIds: { displayOf: (to, id) => (to === 'conv-other' && id === '7' ? '1221-090000' : null), assign: () => null, resolve: () => null } });
    await L.pair();
    const file = async (name) => writeFile(join(L.other, 'media', name), 'x');
    const mine = '20261221-090000-an-image-aaaa1111.jpg', heard = '20261221-090001-e-bot-image-aaaa1111.jpg', doc = '20261221-100000-e-bot-document-bbbb2222.apk';
    for (const n of [mine, heard, doc]) await file(n);
    const entry = (when, who, kind, id, name, caption) => `- ${when} · ${who} · ${kind} · #${id} · [${name}](${name}) — ${caption}\n`;
    await writeFile(join(L.other, 'media', 'index.nu.md'), entry('2026-12-21 09:00', 'E Bot', 'image', '7', heard, '🤖 An: mira') + entry('2026-12-21 10:00', 'E Bot', 'document', '8', doc, '🐶 E: eGPT 1.0 🏰'));
    await writeFile(join(L.other, 'media', 'index.kg.md'), entry('2026-12-21 09:00', 'An', 'image', '7', mine, 'mira'));
    const items = await (await L.call('GET', 'diary/2026-12-21?tz=0')).json();
    expect(items.map((i) => [i.name, i.caption])).toEqual([[doc, 'E: eGPT 1.0'], [mine, 'mira']]);
    expect(items[1].msg).toEqual({ wid: '1221-090000', ts: Date.UTC(2026, 11, 21, 9, 0), who: 'An', mine: true, text: 'mira' });
    expect(items[0].msg).toEqual({ ts: Date.UTC(2026, 11, 21, 10, 0), who: 'E', text: 'eGPT 1.0' });
  });

  it('a link carries the message it is in', async () => {
    const L = await diaryLimb();
    await L.pair();
    await L.call('POST', 'chats', { being: 'e' });
    await L.b.send('mira https://example.com/a', { chatId: 'app:egpt' });
    const [link] = await (await L.call('GET', 'diary/2026-12-21?tz=0')).json();
    expect(link).toMatchObject({ chat: { id: 'app:egpt' }, msg: { ts: NOON, text: 'mira https://example.com/a' } });
  });
});
