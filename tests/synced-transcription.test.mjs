import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTranscriptionPipeline } from '../src/transcription-pipeline.mjs';
import { voiceTranscriptBody, VOICE_MARK, VOICE_FACTS } from '../src/incoming-media.mjs';
import { voiceTranscriptionForAudio, bodyForMessageId } from '../src/transcript-log.mjs';
import { transcriptionForNoteId } from '../src/bridges/limb-intake.mjs';
import { formatDispatchLine } from '../src/dispatch-line.mjs';
import { addressed } from '../src/spine/router.mjs';
import { mentionStatus } from '../src/auto-mode.mjs';
import { routesToOwnTranscriptor } from '../src/spine/transcriptor-worker.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const AUDIO = Buffer.from('fake-ogg-bytes');
const HASH = sha(AUDIO);
const H8 = HASH.slice(0, 8);
const T0 = Date.UTC(2026, 11, 17, 17, 11, 33);
const line = (body, o = {}) => formatDispatchLine({ senderName: 'Maria', chatName: 'Family Chat', node: 'wa', body, ts: T0, ...o });
const arrival = line('(voice note, 11s — being transcribed…)', { msgId: '1217-171133' });
const outcome = (text, o = {}) => line(voiceTranscriptBody(text, { durationSec: 11, audioHash: HASH, ...o }), { replyToId: '1217-171133' });

describe('voiceTranscriptBody — the audio hash rides in the marker', () => {
  it('writes duration and the first 8 hex, and omits what is unknown', () => {
    expect(voiceTranscriptBody('hola', { durationSec: 11, audioHash: HASH })).toBe(`(voice transcription, 11s, audio ${H8}) hola`);
    expect(voiceTranscriptBody('hola', { audioHash: HASH })).toBe(`(voice transcription, audio ${H8}) hola`);
    expect(voiceTranscriptBody('hola', { durationSec: 11 })).toBe('(voice transcription, 11s) hola');
    expect(voiceTranscriptBody('hola', { durationSec: 11, audioHash: 'zz' })).toBe('(voice transcription, 11s) hola');
    expect(voiceTranscriptBody('hola')).toBe('(voice transcription) hola');
  });
});

describe('every VOICE_MARK reader still parses the new marker', () => {
  const doc = `${arrival}\n${outcome('hola, llego tarde')}\n`;
  it('VOICE_MARK + VOICE_FACTS', () => {
    const b = voiceTranscriptBody('hola', { durationSec: 11, audioHash: HASH });
    expect(b.replace(VOICE_MARK, '')).toBe('hola');
    const m = VOICE_FACTS.exec(b);
    expect([m[1], m[2]]).toEqual(['11', H8]);
  });
  it('transcriptionForNoteId and bodyForMessageId resolve the note by its id', () => {
    expect(transcriptionForNoteId(doc, '1217-171133')).toBe('hola, llego tarde');
    expect(bodyForMessageId(doc, '1217-171133')).toBe(`(voice transcription, 11s, audio ${H8}) hola, llego tarde`);
  });
  it('the router and auto-mode scan the spoken text, marker stripped', () => {
    const agents = { e: { handle: 'e', voice_wake: ['ernesto'] } };
    const body = voiceTranscriptBody('ernesto, ven', { durationSec: 11, audioHash: HASH });
    const plain = voiceTranscriptBody('ernesto, ven', { durationSec: 11 });
    expect(addressed(body, agents, { isVoice: true })).toEqual(addressed(plain, agents, { isVoice: true }));
    expect(mentionStatus(body, ['e'], { voiceWake: ['ernesto'] })).toEqual(mentionStatus(plain, ['e'], { voiceWake: ['ernesto'] }));
  });
});

describe('voiceTranscriptionForAudio', () => {
  it('finds the hashed outcome, continuation lines included, with its duration', () => {
    const doc = `---\nname: x\n---\n${arrival}\n${outcome('hola\nsegunda línea')}\n${line('otro')}\n`;
    expect(voiceTranscriptionForAudio(doc, HASH)).toEqual({ text: 'hola\nsegunda línea', durationSec: 11 });
  });
  it('ignores the arrival placeholder, a failure line, an unhashed transcription and another hash', () => {
    const doc = [arrival, line('(voice note not transcribed: no transcript)', { replyToId: '1217-171133' }),
      line(voiceTranscriptBody('viejo', { durationSec: 11 }), { replyToId: 'x' }), outcome('otra', { audioHash: sha('other') })].join('\n');
    expect(voiceTranscriptionForAudio(doc, HASH)).toBeNull();
    expect(voiceTranscriptionForAudio('', HASH)).toBeNull();
    expect(voiceTranscriptionForAudio(doc, null)).toBeNull();
  });
});

// A virtual folder and clock: files = { path: { text, mtimeMs } }; sleep advances the clock and runs `onTick`.
function mk({ files = {}, onTick = () => {}, profile, ownNode = 'her', cli = async () => 'CLI' } = {}) {
  let clock = 0, ticks = 0;
  const stats = [], reads = [];
  const p = profile ?? { fallback_order: ['om', 'local'], om: { type: 'synced', from: 'om', wait_s: 10, poll_ms: 1000 }, local: { type: 'whisper-cli', command: 'wc', model_path: 'm' } };
  const pipe = buildTranscriptionPipeline({
    profile: p, ownNode, now: () => clock,
    sleep: async (ms) => { clock += ms; ticks++; onTick(ticks, files); },
    statFile: async (f) => { stats.push(f); if (!files[f]) throw new Error('ENOENT'); return { mtimeMs: files[f].mtimeMs ?? 1, size: files[f].text.length }; },
    readText: async (f) => { reads.push(f); return files[f].text; },
    cli, residentServing: () => null,
    transcribeViaEndpoint: async () => { throw new Error('no network'); },
    startWhisperServer: async () => { throw new Error('no model'); }, makeWhisperServerTranscriber: () => async () => null,
  });
  return { pipe, stats, reads, clock: () => clock };
}
const DIR = join(tmpdir(), 'shared-chat'), OM = join(DIR, 'transcript.om.md'), HER = join(DIR, 'transcript.her.md');
const run = (pipe, o = {}) => { const meta = {}; return pipe.transcribe(o.path ?? '/cache/a.ogg', { synced_dir: DIR, ...o.cfg }, () => {}, meta).then((t) => ({ t, meta })); };
// the audio file is read by the pipeline for its sha: give it a real temp file
const withAudio = async (fn) => {
  const d = mkdtempSync(join(tmpdir(), 'synced-')); const path = join(d, 'a.ogg'); writeFileSync(path, AUDIO);
  try { return await fn(path); } finally { rmSync(d, { recursive: true, force: true }); }
};

describe('type: synced rung', () => {
  it('uses the other node\'s transcription when it is already in its transcript', () => withAudio(async (path) => {
    const m = mk({ files: { [OM]: { text: `${arrival}\n${outcome('de om')}\n` } } });
    const { t, meta } = await run(m.pipe, { path });
    expect(t).toBe('de om');
    expect(meta.durationSec).toBe(11);
    expect(m.clock()).toBe(0);
    expect(m.stats).toEqual([OM]);
  }));
  it('finds it when it is written during the wait, reading only when the file changed', () => withAudio(async (path) => {
    const files = {};
    const m = mk({ files, onTick: (n) => {
      if (n === 2) files[OM] = { text: `${arrival}\n`, mtimeMs: 1 };
      if (n === 4) files[OM] = { text: `${arrival}\n${outcome('llegó')}\n`, mtimeMs: 2 };
    } });
    const { t } = await run(m.pipe, { path });
    expect(t).toBe('llegó');
    expect(m.reads.length).toBe(2);          // the placeholder-only version, then the changed one
    expect(m.stats.length).toBe(5);          // one stat per poll
    expect(m.clock()).toBe(4000);
  }));
  it('times out and falls through to the next rung', () => withAudio(async (path) => {
    const m = mk({ files: { [OM]: { text: `${arrival}\n` } } });
    const { t } = await run(m.pipe, { path });
    expect(t).toBe('CLI');
    expect(m.clock()).toBeGreaterThanOrEqual(9000);
    expect(m.clock()).toBeLessThanOrEqual(10_000);
    expect(m.reads.length).toBe(1);          // unchanged file is never re-read
  }));
  it('never reads this node\'s own transcript, and declines when from is this node', () => withAudio(async (path) => {
    const own = { text: `${outcome('mío')}\n` };
    const m = mk({ files: { [HER]: own, [OM]: { text: '' } } });
    expect((await run(m.pipe, { path })).t).toBe('CLI');
    expect(m.stats.every((f) => f === OM)).toBe(true);
    const self = mk({ files: { [HER]: own }, profile: { fallback_order: ['her', 'local'], her: { type: 'synced', from: 'her', wait_s: 10 }, local: { type: 'whisper-cli' } } });
    expect((await run(self.pipe, { path })).t).toBe('CLI');
    expect(self.stats).toEqual([]);
  }));
  it('declines with no folder, a bad node name, or unreadable audio', () => withAudio(async (path) => {
    const m = mk({ files: { [OM]: { text: `${outcome('x')}\n` } } });
    expect((await m.pipe.transcribe(path, {}, () => {}, {})).valueOf()).toBe('CLI');
    const bad = mk({ profile: { fallback_order: ['x', 'local'], x: { type: 'synced', from: '../etc' }, local: { type: 'whisper-cli' } } });
    expect(await run(bad.pipe, { path })).toMatchObject({ t: 'CLI' });
    expect(bad.stats).toEqual([]);
    expect((await run(m.pipe, { path: '/nope/missing.ogg' })).t).toBe('CLI');
  }));
  it('does not announce a transition when it wins or loses', () => withAudio(async (path) => {
    const seen = [];
    const files = { [OM]: { text: `${outcome('de om')}\n` } };
    const pipe = buildTranscriptionPipeline({ profile: { fallback_order: ['om', 'local'], om: { type: 'synced', from: 'om' }, local: { type: 'whisper-cli' } }, ownNode: 'her',
      statFile: async (f) => ({ mtimeMs: 1, size: files[f].text.length }), readText: async (f) => files[f].text, cli: async () => 'CLI', residentServing: () => null, onTransition: (x) => seen.push(x) });
    expect(await pipe.transcribe(path, { synced_dir: DIR }, () => {}, {})).toBe('de om');
    expect(seen).toEqual([]);
  }));
});

describe('transcriptor-worker ignores a synced rung', () => {
  const cfg = (rungs) => ({ transcriptor: { port: 23390 }, transcription_service: { use_config: 'p', p: { fallback_order: Object.keys(rungs), ...rungs } } });
  const om = { type: 'synced', from: 'om', endpoint: 'http://127.0.0.1:23390' };   // an `endpoint` on it must not make it a worker rung
  const w = { type: 'whisper-server-remote', endpoint: 'http://127.0.0.1:23390', token: 'k' };
  it('a profile of synced + cli routes to no own transcriptor', () => {
    expect(routesToOwnTranscriptor(cfg({ om, cli: { type: 'whisper-cli' } }))).toBeNull();
  });
  it('walks past it to the remote rung that is this node\'s', () => {
    expect(routesToOwnTranscriptor(cfg({ om, w, cli: { type: 'whisper-cli' } }))).toEqual({ at: 'transcription_service.p.w', endpoint: 'http://127.0.0.1:23390' });
  });
});
