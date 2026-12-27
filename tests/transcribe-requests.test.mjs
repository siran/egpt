// transcribe-requests.test.mjs — a node asks another for a note's text through the folder the two share (here one temp
// folder stands for both replicas), and the named node answers with its own chain.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTranscribeRequests, createTranscribeAnswerer, MAX_AUDIO, RETRY_MS } from '../src/spine/transcribe-requests.mjs';
import { buildTranscriptionPipeline } from '../src/transcription-pipeline.mjs';
import { createLateTranscripts } from '../src/spine/late-transcripts.mjs';
import { transcriptAppend } from '../src/transcript-log.mjs';
import { formatDispatchLine } from '../src/dispatch-line.mjs';
import { voiceArrivalBody, voiceFailedBody } from '../src/incoming-media.mjs';
import { mediaIndexLine } from '../src/media-save.mjs';
import { mediaIndexFile } from '../src/room-core.mjs';

const homes = [];
const home = () => { const d = mkdtempSync(join(tmpdir(), 'egpt-ask-')); homes.push(d); return d; };
afterEach(() => { for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true }); });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const HOUR = 3_600_000;

// "alpha" asks, "beta" answers.
function mk({ decode = async () => ({ text: 'hola', durationSec: 7 }) } = {}) {
  const root = home(), box = join(root, '_transcribe', 'beta'), work = join(home(), 'work');
  let t = 1_000_000;
  const now = () => t, seen = [];
  const asker = createTranscribeRequests({ root, node: 'alpha', now });
  const answerer = (node = 'beta') => createTranscribeAnswerer({ root, node, workDir: work, now, transcribe: async (path, meta) => {
    seen.push(readFileSync(path, 'utf8'));
    const r = await decode(path);
    meta.durationSec = r?.durationSec;
    return r?.text ?? null;
  } });
  const ask = (bytes = 'OGG', keepMs = HOUR) => asker.ask('beta', { sha: sha(bytes), audioPath: put(join(root, '..', `${sha(bytes).slice(0, 8)}-src`, 'n.ogg'), bytes), keepMs });
  return { root, box, work, asker, answerer, ask, seen, tick: (ms) => { t += ms; }, ls: () => (existsSync(box) ? readdirSync(box) : []) };
}

describe('a request and its answer', () => {
  it('the named node decodes the carried bytes; the asker reads and removes both files', async () => {
    const m = mk();
    await m.ask();
    await m.answerer().sweep();
    expect(await m.asker.answer('beta', sha('OGG'))).toEqual({ transcript: 'hola', durationSec: 7 });
    expect(m.seen).toEqual(['OGG']);
    expect(readdirSync(m.work)).toEqual([]);
    await m.asker.drop('beta', sha('OGG'));
    expect(m.ls()).toEqual([]);
  });

  it('asked twice and either side restarted: decoded once', async () => {
    const m = mk();
    await m.ask(); await m.ask();
    await m.answerer().sweep();
    await m.ask();
    await m.answerer().sweep();   // a new answerer: the answer file is its memory
    expect(m.seen).toHaveLength(1);
    expect(m.ls()).toHaveLength(2);
  });

  it('only the named node answers', async () => {
    const m = mk();
    await m.ask();
    await m.answerer('gamma').sweep();
    expect(m.seen).toEqual([]);
    expect(await m.asker.answer('beta', sha('OGG'))).toBeNull();
  });

  it('a dropped file never makes it read a path: bad names are ignored, a request that is not its own bytes is removed', async () => {
    const m = mk(), secret = put(join(home(), 'secret'), 'SECRET');
    put(join(m.box, 'note.json'), JSON.stringify({ path: secret }));
    put(join(m.box, `.egpt-tmp-alpha.${sha('OGG')}.req.json`), '{"half":');
    put(join(m.box, `alpha.${sha('SECRET')}.req.json`), JSON.stringify({ sha: sha('SECRET'), size: 6, until: 2_000_000, path: secret, ext: '/../../x' }));
    put(join(m.box, `alpha.${sha('x')}.req.json`), JSON.stringify({ size: 1, until: 2_000_000, audio: Buffer.from('y').toString('base64') }));
    await m.answerer().sweep();
    expect(m.seen).toEqual([]);
    expect(m.ls().sort()).toEqual([`.egpt-tmp-alpha.${sha('OGG')}.req.json`, 'note.json']);
    expect(existsSync(secret)).toBe(true);
  });

  it('audio over the cap is not asked', async () => {
    const m = mk();
    const big = put(join(home(), 'big.ogg'), Buffer.alloc(MAX_AUDIO + 1));
    await expect(m.asker.ask('beta', { sha: sha('b'), audioPath: big, keepMs: HOUR })).rejects.toThrow('over');
    expect(m.ls()).toEqual([]);
  });

  it('one at a time, oldest first, and a sweep during a decode does not start a second', async () => {
    let release, running = 0, peak = 0;
    const m = mk({ decode: async () => { peak = Math.max(peak, ++running); await new Promise((r) => { release = r; }); running--; return { text: 'ok' }; } });
    await m.ask('second'); await m.ask('first');
    const at = (b, s) => utimesSync(join(m.box, `alpha.${sha(b)}.req.json`), s, s);
    at('second', 2000); at('first', 1000);
    const a = m.answerer();
    for (const expected of ['first', 'second']) {
      release = null;
      const run = a.sweep();
      a.sweep();
      while (!release) await new Promise((r) => setImmediate(r));
      expect(m.seen.at(-1)).toBe(expected);
      release();
      await run;
    }
    expect(peak).toBe(1);
  });

  it('no text: tried again after each wait, then answered as a failure', async () => {
    const m = mk({ decode: async () => null }), a = m.answerer();
    await m.ask('OGG', 24 * HOUR);
    for (const wait of RETRY_MS) {
      await a.sweep(); await a.sweep();
      expect(await m.asker.answer('beta', sha('OGG'))).toBeNull();
      m.tick(wait);
    }
    await a.sweep();
    expect(m.seen).toHaveLength(RETRY_MS.length + 1);
    expect(await m.asker.answer('beta', sha('OGG'))).toEqual({ error: 'no transcript' });
  });

  it('leftovers: an answer whose request is gone, a request past its time (either side)', async () => {
    const m = mk();
    await m.ask('one');
    await m.answerer().sweep();
    rmSync(join(m.box, `alpha.${sha('one')}.req.json`));
    await m.answerer().sweep();
    expect(m.ls()).toEqual([]);
    await m.ask('two'); await m.ask('three');
    m.tick(HOUR);
    await m.asker.expire('beta');
    expect(m.ls()).toEqual([]);
    await m.ask('four'); m.tick(HOUR);
    await m.answerer().sweep();
    expect(m.ls()).toEqual([]);
    expect(m.seen).toEqual(['one']);
  });
});

describe('the synced rung with ask', () => {
  const rung = (m, onSleep = async () => {}) => {
    let clock = 0;
    return buildTranscriptionPipeline({
      profile: { fallback_order: ['beta'], beta: { type: 'synced', from: 'beta', ask: true, wait_s: 10, poll_ms: 1000 } }, ownNode: 'alpha',
      requests: m.asker, now: () => clock, sleep: async (ms) => { clock += ms; await onSleep(); },
    });
  };

  it('no conversation folder needed: the answer is the note\'s text, nothing left', async () => {
    const m = mk(), meta = {};
    const pipe = rung(m, () => m.answerer().sweep());
    expect(await pipe.transcribe(put(join(home(), 'n.ogg'), 'OGG'), {}, () => {}, meta)).toBe('hola');
    expect(meta.durationSec).toBe(7);
    expect(m.ls()).toEqual([]);
  });

  it('the other node away: the request waits for it past the rung\'s wait', async () => {
    const m = mk();
    expect(await rung(m).transcribe(put(join(home(), 'n.ogg'), 'OGG'))).toBeNull();
    expect(m.ls()).toEqual([`alpha.${sha('OGG')}.req.json`]);
  });

  it('a late answer is recorded by the sweep as the note\'s outcome, then removed', async () => {
    const m = mk(), dir = join(home(), 'whatsapp', 'Fulano'), t0 = Date.UTC(2026, 11, 20, 10, 0);
    const line = (body) => formatDispatchLine({ senderName: 'Fulano', chatName: 'Fulano', node: 'wa', body, ts: t0, msgId: '1220-100000' });
    const failed = formatDispatchLine({ senderName: 'Fulano', chatName: 'Fulano', node: 'wa', body: voiceFailedBody('no transcript'), ts: t0, replyToId: '1220-100000' });
    const path = put(join(dir, 'transcript.alpha.md'), [line(voiceArrivalBody({ durationSec: 7 })), failed].reduce((d, body, i) => d + transcriptAppend({ existing: i > 0, body, name: 'x', surface: 'whatsapp', slug: 'x', chatId: '!c' }), ''));
    utimesSync(path, t0 / 1000, t0 / 1000);
    put(join(dir, 'media', 'aaaa1111.ogg'), 'OGG');
    put(join(dir, 'media', mediaIndexFile()), mediaIndexLine({ ts: t0, senderName: 'Fulano', kind: 'audio', msgId: '1220-100000', savedName: 'aaaa1111.ogg' }));
    await m.ask('OGG', 24 * HOUR);
    await m.answerer().sweep();
    let clock = t0;
    const delivered = [];
    const late = createLateTranscripts({
      nodes: ['beta'], asked: m.asker, transcriptsOf: async () => [], now: () => clock, timeZone: 'UTC', statePath: join(home(), 's.json'),
      chats: async () => [{ surface: 'whatsapp', chatId: '!c', chatName: 'Fulano', path }],
      deliver: async (body, from) => delivered.push({ body, from }),
    });
    clock += HOUR;
    await late.tick();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].body).toContain(`audio ${sha('OGG').slice(0, 8)}) hola`);
    expect(delivered[0].from.absent).toBe(true);
    expect(m.ls()).toEqual([]);
  });
});

describe('answer_with: a decode for another node', () => {
  it('uses the listed rungs only: never the cli, never a synced one', async () => {
    const calls = [];
    const pipe = buildTranscriptionPipeline({
      profile: {
        fallback_order: ['peer', 'worker', 'cli'], peer: { type: 'synced', from: 'alpha' },
        worker: { type: 'whisper-server-remote', endpoint: 'http://x', token: 'k' }, cli: { type: 'whisper-cli' },
      },
      ownNode: 'beta', residentServing: () => null,
      transcribeViaEndpoint: async () => { calls.push('worker'); throw new Error('down'); },
      cli: async () => { calls.push('cli'); return 'small model'; },
    });
    expect(await pipe.transcribe(put(join(home(), 'n.ogg'), 'OGG'), { only_rungs: ['peer', 'worker'] })).toBeNull();
    expect(calls).toEqual(['worker']);
  });
});
