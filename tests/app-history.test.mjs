// app-history.mjs — pages and jumps over a transcript (and its finished threads), read through the door's mirror.
import { describe, it, expect } from 'vitest';
import { createHistory, PAGE, JUMP_MAX } from '../src/bridges/app-history.mjs';
import { createDoorMirror } from '../src/bridges/app-door.mjs';

const LIVE = '/t/demo.md';
const FRONT = '---\nname: Demo\n---\n\n';
const day = (d) => `[ 2026-12-${String(d).padStart(2, '0')} ]`;
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const line = (i, text = `message ${i}`, who = 'Ana') => `${who}@[Demo].wa (${clock(i % 1440)}) #m${i}: ${text}`;
const lines = (from, to) => Array.from({ length: to - from }, (_, k) => line(from + k));
const text = (blocks) => `${FRONT}${blocks.join('\n\n')}\n\n`;
const at = (d, m) => Date.UTC(2026, 11, d, 0, m);

function world(files, { archives = [] } = {}) {
  const read = [], mtime = new Map();
  const transcripts = {
    stat: async (p) => (files.has(p) ? { size: Buffer.byteLength(files.get(p)), mtimeMs: mtime.get(p) ?? at(20, 0) } : null),
    bytes: async (p, from, length) => { read.push({ p, from, length }); return Buffer.from(files.get(p)).subarray(from, from + length); },
    archives: async () => archives.filter((p) => files.has(p)),
  };
  const mirror = createDoorMirror({ panels: {}, beingOf: (w) => (w === 'e' ? { key: 'egpt', name: 'E' } : null), operator: 'An', node: () => ({ name: 'kg' }), mimeOf: () => 'audio/ogg',
    fileAt: async () => ({ why: 'no file' }) });
  const history = createHistory({ transcripts, mirror });
  return { history, files, read, mtime, open: () => history.open(LIVE, { key: 'k', chatId: 'app:k' }) };
}
const ids = (r) => r.messages.map((m) => m.wid);
const range = (from, to) => Array.from({ length: to - from }, (_, k) => `m${from + k}`);

describe('pages older than what is held', () => {
  it('a page before the oldest held, then the ones before it, to the first line; appending moves no cursor', async () => {
    const w = world(new Map([[LIVE, text([day(1), ...lines(0, 450)])]]));
    const a = await (await w.open()).older({ upto: { wid: 'm250', ts: at(1, 250) } });
    expect(ids(a)).toEqual(range(150, 250));
    w.files.set(LIVE, `${w.files.get(LIVE)}${line(450)}\n\n`);
    w.mtime.set(LIVE, at(20, 1));
    const b = await (await w.open()).older({ cursor: a.before });
    expect(ids(b)).toEqual(range(50, 150));
    const c = await (await w.open()).older({ cursor: b.before });
    expect(ids(c)).toEqual(range(0, 50));
    expect(c.before).toBeNull();
    expect(ids(await (await w.open()).older({}))).toEqual(range(351, 451));
  });

  it('a page reads its own bytes only, once the file is indexed', async () => {
    const w = world(new Map([[LIVE, text([day(1), ...lines(0, 2000)].map((b) => b.replace(/message (\d+)/, `message $1 ${'x'.repeat(400)}`)))]]));
    const a = await (await w.open()).older({});
    w.read.length = 0;
    await (await w.open()).older({ cursor: a.before });
    expect(w.read.reduce((n, r) => n + Math.min(r.length, Buffer.byteLength(w.files.get(LIVE))), 0)).toBeLessThan(Buffer.byteLength(w.files.get(LIVE)) / 4);
  });

  it('runs on into the finished threads, and a thread roll moves no cursor', async () => {
    const old = '/t/transcripts/demo.1.md';
    const w = world(new Map([[old, text([day(1), ...lines(0, 120)])], [LIVE, text([day(2), ...lines(120, 180)])]]), { archives: [old, '/t/transcripts/demo.2.md'] });
    w.mtime.set(old, at(1, 1400));
    const a = await (await w.open()).older({});
    expect(ids(a)).toEqual(range(80, 180));
    // The live file is renamed to an archive, and a new one starts.
    w.files.set('/t/transcripts/demo.2.md', w.files.get(LIVE));
    w.mtime.set('/t/transcripts/demo.2.md', at(2, 700));
    w.files.set(LIVE, text([line(180)]));
    const b = await (await w.open()).older({ cursor: a.before });
    expect(ids(b)).toEqual(range(0, 80));
    expect(ids(await (await w.open()).older({}))).toEqual(range(81, 181));
  });

  it('marks, edits, a note\'s text and a quoted line recorded far from the message reach it', async () => {
    const note = 'Ana@[Demo].wa (00:05) #v1: (voice note, 5s — being transcribed…)';
    const w = world(new Map([[LIVE, text([day(1), ...lines(0, 5), note, ...lines(6, 300),
      '[ Beto@[Demo].wa (05:00): reacted 👍 to #m2 "message 2" ]',
      '[ Ana@[Demo].wa (05:00): edited #m3\n    - message 3\n    + message three ]',
      'Ana@[Demo].wa (05:00): [re #v1] (voice transcription, 5s) the words said',
      'Beto@[Demo].wa (05:01) #q1: [re #m1] and this'])]]));
    const h = await w.open();
    const r = await h.around({ at: { wid: 'm2', ts: at(1, 2) } });
    const by = new Map(r.messages.map((m) => [m.wid, m]));
    expect(by.get('m2').reactions).toEqual([{ emoji: '👍', by: 'Beto' }]);
    expect(by.get('m3').text).toBe('message three');
    expect(by.get('v1')).toMatchObject({ text: 'the words said', transcript: true });
    expect(r.messages.filter((m) => m.wid === 'v1')).toHaveLength(1);
    const last = await h.older({});
    expect(ids(last).filter((x) => x === 'v1')).toEqual([]);
    expect(last.messages.at(-1).quote).toMatchObject({ from: 'Ana', text: 'message 1' });
  });

  it('a line\'s id is the door panel\'s own for it', async () => {
    const w = world(new Map([[LIVE, text([day(1), line(1), 'E@[Demo].wa (00:02): hello'])]]));
    const r = await (await w.open()).older({});
    expect(r.messages.map((m) => m.id)).toEqual(['wm1', expect.stringMatching(/^d/)]);
    expect(r.messages[1]).toMatchObject({ from: 'being', being: 'egpt', done: true, seq: 0 });
  });
});

describe('a jump to a message', () => {
  const many = () => world(new Map([[LIVE, text([day(1), ...lines(0, 1200), day(2), ...lines(1440, 1500)])]]));
  const held = { wid: 'm1440', ts: at(2, 0) };

  it('near: everything from it up to what is held, with some before it', async () => {
    const r = await (await many().open()).around({ at: { wid: 'm1000', ts: at(1, 1000) }, upto: held });
    expect(r.target).toBe('wm1000');
    expect(ids(r)).toEqual(range(975, 1200));
    expect(r.after).toBeNull();
  });

  it('far: a window on it, and on from there to what is held', async () => {
    const w = many(), h = await w.open();
    const r = await h.around({ at: { wid: 'm100', ts: at(1, 100) }, upto: held });
    expect(ids(r)).toEqual(range(100 - PAGE / 4, 100 + PAGE / 2));
    expect(1200 - 100).toBeGreaterThan(JUMP_MAX);
    let after = r.after, got = [];
    while (after) { const n = await h.newer({ cursor: after, upto: held }); got.push(...ids(n)); after = n.after; }
    expect(got).toEqual(range(150, 1200));
  });

  it('with no id: by its time and words, a cut caption by its start, a saved file by its name', async () => {
    const w = world(new Map([[LIVE, text([day(1), ...lines(0, 200), 'Ana@[Demo].wa (03:30) #p1: a long\ncaption of the roof\n(image roof.jpg) [saved: media/roof.jpg]', ...lines(211, 300)])]]));
    const h = await w.open();
    expect((await h.around({ at: { ts: at(1, 40), text: 'message 40' } })).target).toBe('wm40');
    expect((await h.around({ at: { ts: at(1, 210), text: 'a long caption of', trunc: true } })).target).toBe('wp1');
  });

  it('is null for what is not on disk', async () => {
    const h = await many().open();
    expect(await h.around({ at: { wid: 'gone', ts: at(1, 5), text: 'never said' } })).toBeNull();
  });
});
