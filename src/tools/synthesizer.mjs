// synthesizer.mjs — worker-spine text-to-speech over LAN (operator 2026-08-09).
//
// Mirrors src/tools/transcriptor.mjs's shape: a GPU/services box (DOLLY) runs Piper
// TTS and returns synthesized audio for a text+voice request. The main spine uses it
// when config `voice_service` names a remote engine; a dead/asleep worker is the
// reply-pipeline chunk's problem to fall back on — this module is transport only.
//
// KISS decisions (mirrors transcriptor.mjs):
//   - Auth reuses the SAME HMAC scheme as the transcriptor worker — `signAudio` is
//     imported from transcriptor.mjs (generic over any body bytes, not audio-specific
//     despite the name) rather than reimplemented.
//   - Piper is a Python module (venv), not a standalone exe: `pythonPath -m piper
//     --model <voicesDir>/<voice>.onnx --input-file <tmp.txt> --output-file <tmp.wav>`.
//     Text goes in via --input-file (a UTF-8, no-BOM temp file), not stdin — stdin
//     decodes via the process code page and mangles non-ASCII on Windows.
//   - `voice` becomes part of a filesystem path, so it is whitelisted against the
//     ACTUAL .onnx files present in voicesDir at request time — anything not on that
//     list is a 400, never an attempted file open (closes a path-traversal hole).
//   - Piper's WAV output is transcoded to WhatsApp-ready Opus/ogg via ffmpeg.
//
// Protocol:
//   POST /v1/synthesize  { text, voice }  → 200 audio bytes, Content-Type: audio/ogg
//        headers: x-egpt-ts (epoch ms), x-egpt-sig (base64url HMAC over the JSON body)
//        401 bad/missing/stale signature · 400 bad request / unknown voice · 413 too
//        big · 500 piper/ffmpeg failure
//        failure body: JSON { ok: false, error }

import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, unlink, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signAudio } from './transcriptor.mjs';
import { lowerChild } from '../process-priority.mjs';

const execFileAsync = promisify(execFile);
const KOKORO_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'kokoro-render.py');

export const SYNTHESIZER_DEFAULT_PORT = 23391;
const MAX_BODY_BYTES = 256 * 1024;   // text requests are tiny JSON; generous ceiling
const SIG_MAX_AGE_MS = 60_000;
const CLIENT_RENDER_TIMEOUT_MS = 20_000;   // decode budget, mirrors voice_service.timeout_ms

// ── signing verification glue (local copy of transcriptor.mjs's _sigOk; the HMAC math
//    itself is NOT reimplemented — signAudio is imported from there). ──────────────
function _sigOk(keyB64, tsMs, bodyBytes, sig) {
  if (!sig || !tsMs) return false;
  if (Math.abs(Date.now() - Number(tsMs)) > SIG_MAX_AGE_MS) return false;
  const expect = Buffer.from(signAudio(keyB64, tsMs, bodyBytes));
  const got = Buffer.from(String(sig));
  return expect.length === got.length && timingSafeEqual(expect, got);
}

async function fileExists(p) {
  try { await stat(p); return true; } catch { return false; }
}

// Any audio ffmpeg reads → Opus/ogg, which WhatsApp accepts. voip tunes for speech; off for music.
export function transcodeToOpus(ffmpegCommand, input, output, { bitrate = '64k', voip = false, run = execFileAsync } = {}) {
  return run(ffmpegCommand, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-af', 'asetpts=N/SR/TB',   // first page's granule = its samples (RFC 7845 §4.5); a webm's first timestamp is not 0
    '-c:a', 'libopus', '-b:a', bitrate, ...(voip ? ['-application', 'voip'] : []),
    output,
  ]);
}

// Real piper render + ffmpeg transcode. Writes a UTF-8-no-BOM temp text file (piper
// takes --input-file, not stdin — stdin decodes via the process code page and mangles
// non-ASCII on Windows), spawns piper, checks BOTH exit code AND that the WAV actually
// exists (a model-load failure exits nonzero before any file is written; a mid-synthesis
// death can leave no file, or a partial one, with a clean exit either), then transcodes
// to Opus/ogg. Returns the ogg bytes (Buffer); throws on any piper/ffmpeg failure. All
// temp files cleaned up in a `finally`, best-effort.
export async function synthesizeWithPiper(text, { pythonPath, modelPath, ffmpegCommand = 'ffmpeg', setPriority }) {
  const run = (cmd, args) => { const p = execFileAsync(cmd, args); lowerChild(p.child?.pid, { setPriority }); return p; };
  const id = randomBytes(8).toString('hex');
  const txtPath = join(tmpdir(), `egpt-synthesizer-${id}.txt`);
  const wavPath = join(tmpdir(), `egpt-synthesizer-${id}.wav`);
  const oggPath = join(tmpdir(), `egpt-synthesizer-${id}.ogg`);
  try {
    await writeFile(txtPath, text, 'utf8');
    await run(pythonPath, [
      '-m', 'piper',
      '--model', modelPath,
      '--input-file', txtPath,
      '--output-file', wavPath,
    ]);
    if (!(await fileExists(wavPath))) throw new Error('piper produced no output file');
    await transcodeToOpus(ffmpegCommand, wavPath, oggPath, { bitrate: '24k', voip: true, run });
    return await readFile(oggPath);
  } finally {
    for (const p of [txtPath, wavPath, oggPath]) { try { await unlink(p); } catch { /* tmp cleanup is best-effort */ } }
  }
}

// One warm kokoro-render.py per host: model loaded once, one JSON request per line on
// stdin, one JSON reply per line on stdout. Requests are serialized. A death or timeout
// kills that child, rejects the request, and the next request starts a fresh child.
// A changed python/model/voices path is a new process. Seams (spawn, timers) are injectable.
export function createKokoroHost({ spawn = nodeSpawn, setTimer = setTimeout, clearTimer = clearTimeout, timeoutMs = 60_000, setPriority } = {}) {
  let proc = null;   // { child, key, pending, buf }
  let tail = Promise.resolve();

  const stop = () => {
    const p = proc;
    proc = null;
    if (!p) return;
    p.child.removeAllListeners?.('exit');
    try { p.child.kill(); } catch { /* already gone */ }
    p.pending?.fail(new Error('kokoro host stopped'));
  };

  const start = (key, pythonPath, modelPath, voicesPath) => {
    const child = spawn(pythonPath, [KOKORO_SCRIPT, modelPath, voicesPath], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    lowerChild(child.pid, { setPriority });
    const p = { child, key, pending: null, buf: '' };
    const die = (err) => {
      if (proc === p) proc = null;
      try { child.kill(); } catch { /* already gone */ }
      p.pending?.fail(err);
    };
    child.stdout.on('data', (d) => {
      p.buf += d.toString('utf8');
      let i;
      while ((i = p.buf.indexOf('\n')) >= 0) {
        const line = p.buf.slice(0, i);
        p.buf = p.buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        p.pending?.done(msg);
      }
    });
    child.stdin.on?.('error', (e) => die(e));
    child.on('error', (e) => die(e));
    child.on('exit', (code) => die(new Error(`kokoro process exited (${code})`)));
    return p;
  };

  const run = ({ pythonPath, modelPath, voicesPath }, req) => new Promise((resolve, reject) => {
    const key = JSON.stringify([pythonPath, modelPath, voicesPath]);
    if (proc && proc.key !== key) stop();
    try { proc ??= start(key, pythonPath, modelPath, voicesPath); } catch (e) { return reject(e); }
    const p = proc;
    const settle = (fn, v) => { clearTimer(timer); p.pending = null; fn(v); };
    const timer = setTimer(() => {
      if (proc === p) proc = null;
      try { p.child.kill(); } catch { /* already gone */ }
      settle(reject, new Error(`kokoro timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    p.pending = {
      done: (msg) => (msg?.ok ? settle(resolve) : settle(reject, new Error(msg?.error ?? 'kokoro render failed'))),
      fail: (err) => settle(reject, err),
    };
    try { p.child.stdin.write(JSON.stringify(req) + '\n'); } catch (e) { p.pending.fail(e); }
  });

  return {
    render: (cfg, req) => {
      const r = tail.then(() => run(cfg, req));
      tail = r.catch(() => {});
      return r;
    },
    stop,
  };
}

let sharedKokoroHost = null;

// Kokoro render (kokoro-onnx via the warm kokoro-render.py host) → same transcode as Piper.
// Same conventions as synthesizeWithPiper: UTF-8 temp text file, reply AND output-file check.
export async function synthesizeWithKokoro(text, { pythonPath, modelPath, voicesPath, voice = 'ef_dora', lang = 'es', ffmpegCommand = 'ffmpeg', setPriority, host = (sharedKokoroHost ??= createKokoroHost({ setPriority })) }) {
  const run = (cmd, args) => { const p = execFileAsync(cmd, args); lowerChild(p.child?.pid, { setPriority }); return p; };
  const id = randomBytes(8).toString('hex');
  const txtPath = join(tmpdir(), `egpt-synthesizer-${id}.txt`);
  const wavPath = join(tmpdir(), `egpt-synthesizer-${id}.wav`);
  const oggPath = join(tmpdir(), `egpt-synthesizer-${id}.ogg`);
  try {
    await writeFile(txtPath, text, 'utf8');
    await host.render({ pythonPath, modelPath, voicesPath }, { text_path: txtPath, wav_path: wavPath, voice, lang });
    if (!(await fileExists(wavPath))) throw new Error('kokoro produced no output file');
    await transcodeToOpus(ffmpegCommand, wavPath, oggPath, { bitrate: '24k', voip: true, run });
    return await readFile(oggPath);
  } finally {
    for (const p of [txtPath, wavPath, oggPath]) { try { await unlink(p); } catch { /* tmp cleanup is best-effort */ } }
  }
}

// ── worker side ───────────────────────────────────────────────────────
// Starts the synthesizer HTTP server. `pythonPath` is the piper venv's python.exe;
// `voicesDir` holds the whitelisted `<voice>.onnx` model files. `synthesize` is the
// injected piper+ffmpeg pipeline (mirrors transcriptor.mjs's `transcribe` seam) —
// defaults to the real synthesizeWithPiper; tests inject a fake so no real process
// spawns. `engine` 'piper' (default) | 'kokoro'; kokoro = { voice, lang, modelPath,
// voicesPath, pythonPath? }. A failed Kokoro render falls back to Piper for that request
// only when Piper is configured (pythonPath + voicesDir); otherwise it is a 500.
// Returns { port, close }.
export async function startSynthesizerServer({
  port = SYNTHESIZER_DEFAULT_PORT,
  bind = '127.0.0.1',
  keyB64,
  pythonPath,
  voicesDir,
  ffmpegCommand = 'ffmpeg',
  synthesize = synthesizeWithPiper,
  engine = 'piper',
  kokoro = {},
  synthesizeKokoro = synthesizeWithKokoro,
  kokoroHost = engine === 'kokoro' ? createKokoroHost() : null,
  onLog = () => {},
} = {}) {
  if (!keyB64) throw new Error('startSynthesizerServer: keyB64 (bus.key) is required');
  if (engine !== 'piper' && engine !== 'kokoro') throw new Error(`startSynthesizerServer: unknown engine "${engine}"`);
  const piperConfigured = Boolean(pythonPath && voicesDir);   // kokoro-only hosts (no Piper) leave both unset
  if (engine === 'piper' && !piperConfigured) throw new Error('startSynthesizerServer: pythonPath and voicesDir are required for engine piper');
  if (engine === 'kokoro' && !(kokoro.pythonPath ?? pythonPath)) throw new Error('startSynthesizerServer: kokoro.pythonPath is required');

  const server = createServer((req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.method !== 'POST' || req.url !== '/v1/synthesize') {
      return json(404, { ok: false, error: 'not found' });
    }

    const chunks = [];
    let size = 0, overflow = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { overflow = true; req.destroy(); return; }
      chunks.push(c);
    });
    req.on('error', () => { /* destroyed on overflow / client drop — response below or never */ });
    req.on('end', async () => {
      if (overflow) return json(413, { ok: false, error: 'body too large' });
      const body = Buffer.concat(chunks);
      const ts = req.headers['x-egpt-ts'];
      const sig = req.headers['x-egpt-sig'];
      if (!_sigOk(keyB64, ts, body, sig)) {
        onLog(`synthesizer: REJECTED unsigned/stale request from ${req.socket.remoteAddress}`);
        return json(401, { ok: false, error: 'bad signature' });
      }

      let text, voice;
      try {
        ({ text, voice } = JSON.parse(body.toString('utf8')));
      } catch {
        return json(400, { ok: false, error: 'bad JSON body' });
      }
      if (!text || typeof text !== 'string') return json(400, { ok: false, error: 'text is required' });
      if (!voice || typeof voice !== 'string') return json(400, { ok: false, error: 'voice is required' });

      // Piper voice whitelist: ACTUAL .onnx files in voicesDir, AT REQUEST TIME — closes the
      // path-traversal hole (voice becomes a filesystem path). Returns the model path, or
      // { code, error } on rejection.
      const piperModel = async () => {
        let entries;
        try {
          entries = await readdir(voicesDir);
        } catch (e) {
          onLog(`synthesizer: ERROR reading voicesDir — ${e?.message ?? e}`);
          return { code: 500, error: 'voices directory unavailable' };
        }
        const known = new Set(entries.filter((f) => f.endsWith('.onnx')).map((f) => f.slice(0, -'.onnx'.length)));
        if (!known.has(voice)) {
          onLog(`synthesizer: REJECTED unknown voice "${voice}" from ${req.socket.remoteAddress}`);
          return { code: 400, error: 'unknown voice' };
        }
        return { modelPath: join(voicesDir, `${voice}.onnx`) };
      };

      const t0 = Date.now();
      try {
        let audio, used = engine === 'kokoro' ? 'kokoro' : voice;
        if (engine === 'kokoro') {
          try {
            audio = await synthesizeKokoro(text, { ffmpegCommand, ...kokoro, pythonPath: kokoro.pythonPath ?? pythonPath, ...(kokoroHost && { host: kokoroHost }) });
          } catch (e) {
            if (!piperConfigured) throw e;
            onLog(`synthesizer: kokoro failed (${e?.message ?? e}) — falling back to piper`);
          }
        }
        if (audio === undefined) {
          const m = await piperModel();
          if (m.error) return json(m.code, { ok: false, error: m.error });
          used = voice;
          audio = await synthesize(text, { pythonPath, modelPath: m.modelPath, ffmpegCommand });
        }
        const ms = Date.now() - t0;
        onLog(`synthesizer: ${text.length}ch (${used}) → ${audio.length}b in ${ms}ms for ${req.socket.remoteAddress}`);
        res.writeHead(200, { 'Content-Type': 'audio/ogg' });
        res.end(audio);
      } catch (e) {
        onLog(`synthesizer: ERROR — ${e?.message ?? e}`);
        json(500, { ok: false, error: String(e?.message ?? e) });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bind, resolve);
  });
  const actualPort = server.address().port;
  onLog(`synthesizer: listening on ${bind}:${actualPort}`);
  return {
    port: actualPort,
    close: () => { kokoroHost?.stop(); try { server.closeAllConnections?.(); } catch { /* node <18.2 */ } server.close(); },
  };
}

// ── main-spine side ───────────────────────────────────────────────────
// POST one text+voice request to a worker. Returns the audio bytes (Buffer).
// Throws on transport/auth/server errors — the reply-pipeline chunk decides fallback.
export async function synthesizeViaEndpoint(text, voice, { endpoint, keyB64, timeoutMs = CLIENT_RENDER_TIMEOUT_MS }, log = () => {}) {
  const body = Buffer.from(JSON.stringify({ text, voice }), 'utf8');
  const ts = Date.now();
  const res = await fetch(`${endpoint.replace(/\/+$/, '')}/v1/synthesize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-egpt-ts': String(ts),
      'x-egpt-sig': signAudio(keyB64, ts, body),
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !(res.headers.get('content-type') || '').startsWith('audio/')) {
    const j = await res.json().catch(() => ({}));
    throw new Error(`worker ${res.status}: ${j.error ?? 'synthesis failed'}`);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  log(`synthesize: remote worker → ${audio.length}b for ${voice}`);
  return audio;
}
