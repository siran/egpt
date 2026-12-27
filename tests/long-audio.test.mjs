// Long recordings on the GPU worker: cut at silence, decoded piece by piece behind one queue, never overlapped.
import { describe, it, expect, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  splitWav, createTurns, transcribeViaWhisperServer, makeWhisperServerTranscriber, startWhisperServer,
} from '../src/tools/whisper-server.mjs';
import { startTranscriptorServer, transcribeViaEndpoint, signAudio } from '../src/tools/transcriptor.mjs';
import { createTranscribeRequests, createTranscribeAnswerer, LONG_AUDIO } from '../src/spine/transcribe-requests.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const KEY = 'dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMDA';
const RATE = 32_000;
const cleanup = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'egpt-long-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(5); }
};

// A tone of `sec` seconds with silence over each [from, to) second span; `tag` marks the first sample.
function wav(sec, { silent = [], tag = 0, header = 44 } = {}) {
  const data = Buffer.alloc(Math.round(sec * RATE));
  for (let i = 0; i < data.length; i += 2) data.writeInt16LE((i / 2) % 40 < 20 ? 8000 : -8000, i);
  for (const [a, b] of silent) data.fill(0, Math.round(a * RATE), Math.round(b * RATE));
  if (tag) data.writeInt16LE(tag, 0);
  const extra = header - 44;                                  // ffmpeg writes a LIST chunk before data
  const h = Buffer.alloc(header);
  h.write('RIFF', 0); h.writeUInt32LE(header - 8 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(RATE, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  if (extra) { h.write('LIST', 36); h.writeUInt32LE(extra - 8, 40); }
  h.write('data', header - 8); h.writeUInt32LE(data.length, header - 4);
  return Buffer.concat([h, data]);
}
const secondsOf = (piece) => (piece.length - 44) / RATE;

describe('splitWav', () => {
  it('a short note is the same buffer, untouched', () => {
    const w = wav(60, { header: 78 });
    expect(splitWav(w)).toEqual([w]);
    expect(splitWav(w)[0]).toBe(w);
  });

  it('cuts inside the silence, losing and doubling nothing', () => {
    const w = wav(130, { silent: [[47, 47.6], [99, 99.6]], header: 78 });
    const pieces = splitWav(w);
    expect(pieces).toHaveLength(3);
    const first = secondsOf(pieces[0]), second = first + secondsOf(pieces[1]);
    expect(first).toBeGreaterThan(47); expect(first).toBeLessThan(47.6);
    expect(second).toBeGreaterThan(99); expect(second).toBeLessThan(99.6);
    expect(Buffer.concat(pieces.map((p) => p.subarray(44))).equals(w.subarray(78))).toBe(true);
  });

  it('no silence: cuts anyway, every piece between 10 and 60 s', () => {
    for (const sec of [61, 130, 600]) {
      const w = wav(sec), pieces = splitWav(w);
      for (const p of pieces) { expect(secondsOf(p)).toBeLessThanOrEqual(60); expect(secondsOf(p)).toBeGreaterThanOrEqual(10); }
      expect(Buffer.concat(pieces.map((p) => p.subarray(44))).equals(w.subarray(44))).toBe(true);
    }
  });
});

// A whisper-server stand-in: one decode at a time behind one lock, which a request with no file also takes. It does NOT
// notice a caller that left (the older builds). `decode(req)` resolves to the response object.
async function fakeWhisper(decode) {
  const seen = [], events = [];
  let lock = Promise.resolve();
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(200); return res.end('ok'); }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData();
      const prev = lock;
      let release;
      lock = new Promise((r) => { release = r; });
      await prev;
      try {
        if (!form.has('file')) { events.push('probe answered'); res.writeHead(400); return res.end('{}'); }
        const fields = Object.fromEntries([...form].filter(([k]) => k !== 'file'));
        const file = Buffer.from(await form.get('file').arrayBuffer());
        const one = { fields, file, tag: file.readInt16LE(44), sec: secondsOf(file) };
        seen.push(one); events.push(`start ${one.tag}`);
        const out = await decode(one, seen.length);
        events.push(`end ${one.tag}`);
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
      } finally { release(); }
    });
  });
  const port = await freeSafeHttpPort();
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${port}`, seen, events };
}
const audioFile = (bytes) => { const p = join(scratch(), 'a.wav'); writeFileSync(p, bytes); return p; };
const asIs = async (p) => p;

describe('transcribeViaWhisperServer — pieces', () => {
  it('a short note: one request, the fields and bytes of before', async () => {
    const f = await fakeWhisper(async () => ({ text: ' uno\n dos \n' }));
    const w = wav(30, { header: 78 });
    expect(await transcribeViaWhisperServer(audioFile(w), { url: f.url, convert: asIs })).toBe('uno\n dos');
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0].fields).toEqual({ response_format: 'json', temperature: '0' });
    expect(f.seen[0].file.equals(w)).toBe(true);
  });

  it('a long one: pieces in order, texts joined; the first piece with text names the language of the rest', async () => {
    const answers = [{ text: '  ', language: 'welsh' }, { text: ' dos ', language: 'spanish' }, { text: 'tres' }, { text: 'cuatro' }];
    const f = await fakeWhisper(async (_one, n) => answers[n - 1]);
    const meta = {}, between = [];
    const text = await transcribeViaWhisperServer(audioFile(wav(190)), { url: f.url, convert: asIs, language: 'auto', between: async () => between.push(f.seen.length) }, () => {}, meta);
    expect(text).toBe('dos\ntres\ncuatro');
    expect(meta.durationSec).toBeCloseTo(190, 0);
    expect(between).toEqual([1, 2, 3]);
    expect(f.seen.map((s) => [s.fields.language, s.fields.response_format])).toEqual([['auto', 'verbose_json'], ['auto', 'verbose_json'], ['spanish', 'json'], ['spanish', 'json']]);
    expect(f.seen[0].fields.token_timestamps).toBe('false');
  });

  it('a configured language stays, with no verbose_json', async () => {
    const f = await fakeWhisper(async () => ({ text: 'x', language: 'spanish' }));
    await transcribeViaWhisperServer(audioFile(wav(100)), { url: f.url, convert: asIs, language: 'en' });
    expect(f.seen.map((s) => [s.fields.language, s.fields.response_format])).toEqual([['en', 'json'], ['en', 'json']]);
  });
});

describe('the time limit, and a decode given up', () => {
  it('the limit grows with the audio: the same decode time passes for 1 s and fails for 0.1 s', async () => {
    const f = await fakeWhisper(async () => { await sleep(700); return { text: 'ok' }; });
    const run = (sec) => transcribeViaWhisperServer(audioFile(wav(sec)), { url: f.url, convert: asIs, timeoutMs: 100 });
    expect(await run(1)).toBe('ok');                          // 100 + 2000 ms
    await expect(run(0.1)).rejects.toThrow(/timeout|abort/i);  // 100 + 200 ms
  });

  it('it returns only once the server is free, so the next decode is not started under it', async () => {
    const f = await fakeWhisper(async (one) => { await sleep(one.tag === 1 ? 900 : 1); return { text: 'ok' }; });
    let restarts = 0;
    const transcribe = makeWhisperServerTranscriber({ url: f.url, convert: asIs, timeoutMs: 400, restart: async () => { restarts++; return true; } });
    expect(await transcribe(audioFile(wav(0.1, { tag: 1 })))).toBeNull();   // limit 600 ms
    expect(f.events).toEqual(['start 1', 'end 1', 'probe answered']);
    expect(restarts).toBe(0);
  });

  it('a server that stays busy is restarted', async () => {
    const f = await fakeWhisper(() => new Promise(() => {}));
    let restarts = 0;
    const transcribe = makeWhisperServerTranscriber({ url: f.url, convert: asIs, timeoutMs: 100, restart: async () => { restarts++; return true; } });
    expect(await transcribe(audioFile(wav(0.1)))).toBeNull();
    expect(restarts).toBe(1);
  });

  it('the handle restarts its own child and waits for the new one; an adopted server is left alone', async () => {
    const port = await freeSafeHttpPort();
    const children = [];
    const spawn = () => {
      const s = createServer((_q, res) => res.end('ok'));
      const handlers = {};
      const child = { on: (e, cb) => { handlers[e] = cb; }, kill: () => { s.closeAllConnections(); s.close(() => handlers.exit(1)); }, server: s };
      s.listen(port, '127.0.0.1');
      children.push(child);
      return child;
    };
    const opts = { command: 'whisper-server', model: 'm.bin', port, readyTimeoutMs: 8000, spawn, reap: () => {}, setPriority: () => {}, serviceFor: async () => null };
    const own = await startWhisperServer(opts);
    const adopted = await startWhisperServer(opts);
    cleanup.push(() => { own.stop(); adopted.stop(); children.at(-1).server.close(); });
    expect(await adopted.restart()).toBe(false);
    expect(await own.restart()).toBe(true);
    expect(children).toHaveLength(2);
    expect(own.isAlive()).toBe(true);
  });
});

describe('the worker queue', () => {
  const worker = async (opts) => {
    const s = await startTranscriptorServer({ port: await freeSafeHttpPort(), bind: '127.0.0.1', keyB64: KEY, ...opts });
    cleanup.push(() => s.close());
    return `http://127.0.0.1:${s.port}`;
  };

  it('a short note arriving mid-recording is decoded before the next piece; the same bytes again join', async () => {
    const gates = [];
    const f = await fakeWhisper((one) => new Promise((r) => gates.push(() => r({ text: `t${one.tag}` }))));
    const logs = [];
    const endpoint = await worker({ transcribe: makeWhisperServerTranscriber({ url: f.url, convert: asIs }), onLog: (m) => logs.push(m) });
    const long = audioFile(wav(130, { tag: 7 })), short = audioFile(wav(1, { tag: 9 }));
    const a = transcribeViaEndpoint(long, { endpoint, keyB64: KEY });
    await until(() => gates.length === 1);
    const b = transcribeViaEndpoint(short, { endpoint, keyB64: KEY });
    const again = transcribeViaEndpoint(long, { endpoint, keyB64: KEY });
    await until(() => logs.some((m) => m.includes('queue position 1')) && logs.some((m) => m.includes('existing decode')));
    for (let i = 0; i < 4; i++) { await until(() => gates.length === i + 1); gates[i](); }
    expect(await b).toBe('t9');
    expect((await a).startsWith('t7\n')).toBe(true);
    expect(await again).toBe(await a);
    expect(f.seen.map((s) => Math.round(s.sec) === 1)).toEqual([false, true, false, false]);
  });

  it('createTurns: fresh notes first, then the recordings in the order they started', async () => {
    const take = createTurns(), order = [];
    const job = (name, pieces) => {
      const turn = take();
      return (async () => {
        await turn.ready;
        for (let i = 0; i < pieces; i++) { if (i) await turn.between(); order.push(name); await sleep(1); }
        turn.release();
      })();
    };
    await Promise.all([job('A', 3), job('B', 3), job('n', 1)]);
    expect(order).toEqual(['A', 'B', 'n', 'A', 'A', 'B', 'B']);
  });

  it('a decode longer than the caller\'s timeout is waited for while the worker says it is on it', async () => {
    const endpoint = await worker({ beatMs: 50, transcribe: async () => { await sleep(2000); return 'done'; } });
    expect(await transcribeViaEndpoint(audioFile(wav(1)), { endpoint, keyB64: KEY, timeoutMs: 1000 })).toBe('done');
  });

  it('a caller still on fetch() reads the answer past those interim responses', async () => {
    const endpoint = await worker({ beatMs: 20, transcribe: async () => { await sleep(200); return 'done'; } });
    const body = Buffer.from('bytes'), ts = Date.now();
    const res = await fetch(`${endpoint}/v1/transcribe`, { method: 'POST', body, headers: { 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(KEY, ts, body) } });
    expect([res.status, (await res.json()).transcript]).toEqual([200, 'done']);
  });
});

describe('requests through the shared folder', () => {
  it('a short note is answered while a long recording is still decoding', async () => {
    const root = scratch(), work = scratch();
    const asker = createTranscribeRequests({ root, node: 'alpha' });
    const src = scratch();
    mkdirSync(src, { recursive: true });
    const ask = async (name, bytes) => {
      const path = join(src, `${name}.ogg`); writeFileSync(path, bytes);
      const sha = createHash('sha256').update(bytes).digest('hex');
      await asker.ask('beta', { sha, audioPath: path, keepMs: 3_600_000 });
      return sha;
    };
    let finish;
    const answerer = createTranscribeAnswerer({ root, node: 'beta', workDir: work, transcribe: (path) => (
      readFileSync(path).length > LONG_AUDIO ? new Promise((r) => { finish = r; }) : Promise.resolve('short')) });
    const long = await ask('long', Buffer.alloc(LONG_AUDIO + 1, 1));
    const first = answerer.sweep();
    await until(() => !!finish);
    const short = await ask('short', Buffer.from('OGG'));
    answerer.sweep();
    let got;
    await until(() => { asker.answer('beta', short).then((a) => { got = a; }); return !!got; });
    expect(got.transcript).toBe('short');
    expect(await asker.answer('beta', long)).toBeNull();
    finish('long');
    await first;
    expect((await asker.answer('beta', long)).transcript).toBe('long');
  });
});
