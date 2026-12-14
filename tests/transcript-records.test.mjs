// transcript-records.test.mjs — what an app door reads (operator 2026-12-04, option B: "the app as a client of the chat"):
// the transcript service hands each record to onRecord as it lands, and transcript-log.transcriptEntries reads the
// file back entry by entry, in the same shape the service wrote.
import { describe, it, expect } from 'vitest';
import { basename, dirname } from 'node:path';
import { createTranscript } from '../src/spine/transcript.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { transcriptEntries } from '../src/transcript-log.mjs';

const ZONE = 'America/New_York';
const AT = Date.UTC(2026, 11, 4, 14, 5);   // 2026-12-04 09:05 in ZONE (−0500)
const fakeContacts = { resolve: async () => 'fam-1234567890' };
const mkIo = (files) => ({
  appendFile: async (p, d) => { files.set(p, (files.get(p) ?? '') + d); },
  mkdir: async () => {},
  existsSync: (p) => files.has(p),
  // the stats writer (recordMemberStat, fire-and-forget) too: else it reaches the real fs and logs after the test
  readFile: async (p) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
  writeFile: async (p, d) => { files.set(p, String(d)); },
  readdir: async (d) => [...files.keys()].filter((f) => dirname(f) === d).map((f) => basename(f)),
  rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
});
const identity = createIdentity({ now: () => AT, timeZone: ZONE });
const from = (msgKey, more = {}) => ({ chatId: '!fam:beeper.com', chatName: 'Familia', network: 'whatsapp', userId: 'u1', senderName: 'Maria', msgKey, ts: AT, ...more });
const mk = ({ onRecord } = {}) => {
  const files = new Map(), records = [];
  const t = createTranscript({ contacts: fakeContacts, io: mkIo(files), timeZone: ZONE, labelOf: (b) => ({ egpt: 'E' }[b] ?? b), now: () => new Date(AT), onRecord: onRecord ?? ((r) => records.push(r)) });
  return { files, records, t, file: () => [...files.values()][0] ?? '' };
};

describe('onRecord: each record as it lands', () => {
  it('an inbound line, a reply, a limb and a being\'s own stream, each with the file it went to; an observed peer frame none', async () => {
    const { t, records, files } = mk();
    const ev = identity.build({ body: 'hola\n\ncómo están', from: from('m1') });
    await t.log(ev);
    await t.logStream(ev, '', 'pensa', { being: 'egpt' });
    await t.logStream(ev, 'pensa', 'pensando', { being: 'egpt' });
    await t.log(ev, { text: 'bien\n/react #m1 👍', being: 'egpt' });
    await t.logAction(ev, { type: 'react', targetId: 'm1', emoji: '👍' }, { being: 'egpt' });
    await t.logStream(ev, '', 'de otro nodo', { being: null });
    const [path] = files.keys();
    expect(records).toEqual([
      { path, entry: 'Maria@[Familia].wa (09:05) #m1: hola\n\ncómo están' },
      { path, being: 'E', streaming: 'pensa' },
      { path, being: 'E', streaming: 'pensando' },
      { path, entry: 'E@[Familia].wa (09:05): bien\n/react #m1 👍' },
      { path, entry: '[ E@[Familia].wa (09:05): reacted 👍 to #m1 ]' },
    ]);
  });

  it('a throwing onRecord is logged; the record is written all the same', async () => {
    const { t, file } = mk({ onRecord: () => { throw new Error('boom'); } });
    expect(await t.log(identity.build({ body: 'hola', from: from('m1') }))).toBe(true);
    expect(file()).toContain('Maria@[Familia].wa (09:05) #m1: hola');
  });
});

describe('transcriptEntries: the file read back as the service wrote it', () => {
  it('each entry\'s head apart, its body whole; stage directions, tags, the reply reference; its time in the zone; day markers and front matter none', async () => {
    const { t, file } = mk();
    const ev = identity.build({ body: 'gracias\n\ny tú?', from: from('m3', { replyToId: 'm2' }) });
    await t.log(ev);
    await t.logStream(ev, '', 'pensa', { being: 'egpt' });
    await t.log(ev, { text: 'nada', being: 'egpt', surfaced: false });
    await t.log(ev, { text: 'bien', being: 'egpt' });
    await t.logAction(ev, { type: 'react', targetId: 'm3', emoji: '👍' }, { being: 'egpt' });
    const text = file();
    expect(text.startsWith('---\n')).toBe(true);
    const at = { sender: 'E', id: null, replyTo: null, ts: AT - (AT % 60_000) };
    expect(transcriptEntries(text, { at: AT, timeZone: ZONE })).toEqual([
      { ...at, sender: 'Maria', id: 'm3', replyTo: 'm2', stage: false, tag: null, body: 'gracias\n\ny tú?' },
      { ...at, stage: false, tag: 'streaming', body: 'pensa' },
      { ...at, stage: false, tag: 'withheld', body: 'nada' },
      { ...at, stage: false, tag: null, body: 'bien' },
      { ...at, stage: true, tag: null, body: 'reacted 👍 to #m3' },
    ]);
    expect(transcriptEntries(text, { at: AT, timeZone: ZONE, last: 2 }).map((e) => e.body)).toEqual(['bien', 'reacted 👍 to #m3']);
  });

  it('a line\'s day is the marker above it, its HH:MM in the zone; an edit\'s body keeps its lines', () => {
    const text = [
      'An@[Familia].wa (23:50) #a1: tarde',
      '[ 2026-12-04 ]',
      'Maria@[Familia].wa (09:00) #m1: buenos días',
      '[ Maria@[Familia].wa (09:04): edited #m1\n    - buenos días\n    + buenos días a todos ]',
    ].join('\n\n');
    const [late, morning, edit] = transcriptEntries(text, { at: AT, timeZone: ZONE });
    expect(new Date(late.ts).toISOString()).toBe('2026-12-04T04:50:00.000Z');   // 2026-12-03 23:50 in ZONE
    expect(new Date(morning.ts).toISOString()).toBe('2026-12-04T14:00:00.000Z');
    expect(edit).toMatchObject({ sender: 'Maria', stage: true, body: 'edited #m1\n    - buenos días\n    + buenos días a todos' });
  });
});
