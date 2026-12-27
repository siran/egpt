// Resident whisper.cpp server: whisper-server keeps the model loaded and serves POST /inference,
// instead of whisper-cli reloading it per note (transcribe.mjs). This module owns its lifecycle
// (spawn or adopt, readiness, respawn with backoff) and the transcribe-over-HTTP call. Used by
// the transcriptor worker; the spine's local fallback stays whisper-cli.
import { spawn, execFile } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import { convertToWav16k, wavDurationSec, audioCtxFor } from './transcribe.mjs';
import { lowerChild } from '../process-priority.mjs';
import { reapPort, portHolders, processService } from './reap-port.mjs';

const READY_POLL_MS = 500;
const WHISPER_CPP_DEFAULT_PORT = 8080;   // whisper.cpp's server listens here when given no --port

// A whisper-server holding the port is a stray, and killable, only when it is a whisper-server
// image AND known not to be owned by a service. Anything else, or an unreadable owner, is left.
export function isStrayWhisperServer({ name = null, service } = {}) {
  return /^whisper-server(\.exe)?$/i.test(String(name ?? '')) && service === false;
}

// reapPort options for every whisper-port reap.
export const STRAY_WHISPER_REAP = Object.freeze({
  mine: isStrayWhisperServer,
  mineLabel: 'a stray whisper-server that no service owns',
  holders: (port) => portHolders(port).map((h) => ({ ...h, service: processService(h.pid) })),
  explain: (h) => {
    if (!/^whisper-server(\.exe)?$/i.test(String(h?.name ?? ''))) return 'it is not a whisper-server, and a stranger on the whisper port is never killed.';
    if (typeof h?.service === 'string') return `the ${h.service} service owns it. This node adopts a service's whisper-server; it never kills one.`;
    return 'whether a service owns it could not be read, and a whisper-server that may be a service\'s is never killed.';
  },
});

// The Windows service that runs whisper-server on `port` ({ name, commandLine } or null), read
// from the service registry (ImagePath, and nssm's parameters) so it answers even while the
// service is restarting or loading and nothing listens. Other platforms: null.
const SERVICES_SCRIPT = [
  "Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Services' -ErrorAction SilentlyContinue | ForEach-Object {",
  "try { $k = $_; $l = [string]$k.GetValue('ImagePath'); $pk = $k.OpenSubKey('Parameters');",
  "if ($pk) { $l = $l + ' ' + [string]$pk.GetValue('Application') + ' ' + [string]$pk.GetValue('AppParameters'); $pk.Close() }",
  "if ($l -match 'whisper-server') { $k.PSChildName + [char]9 + $l } } catch {} }",
].join(' ');

export function whisperServiceFor(port) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', SERVICES_SCRIPT],
      { windowsHide: true, timeout: 20_000 },
      (_err, stdout) => resolve(parseWhisperServices(stdout, port)));
  });
}

// The scan's "<service>\t<command line>" lines -> the service serving `port` (--port, else the
// default), or null.
export function parseWhisperServices(text, port) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const name = line.slice(0, tab).trim();
    const commandLine = line.slice(tab + 1).trim();
    if (!/whisper-server/i.test(commandLine)) continue;
    const m = commandLine.match(/--port\s+(\d+)/);
    if (Number(m ? m[1] : WHISPER_CPP_DEFAULT_PORT) === Number(port)) return { name, commandLine };
  }
  return null;
}

// Every server this process started or adopted, until stop(). The cli rung asks before loading a
// model of its own: two large-v3 models do not fit in memory. { url, adopted } or null.
const residents = new Set();
export function residentWhisperServer() {
  for (const r of residents) if (r.isAlive()) return { url: r.url, adopted: r.isAdopted() };
  return null;
}

// Spawn and supervise a resident whisper-server -> { url, stop, isAlive }. Respawns with backoff;
// stop() is idempotent.
//
// If something already answers on the port it is ADOPTED: monitored, never reaped or killed, so
// whisper-server can run as a Windows service without two supervisors fighting over the port.
// A dead adopted server is not replaced: isAlive goes false and whisper-cli takes over. When
// nothing answers, the service registry is asked first (whisperServiceFor): a service's server
// that is restarting or loading is waited for, never spawned beside.
//
// adoptOnly: never spawn (no command or model needed); returns at once and the monitor adopts
// when one answers, so it still reaches the resident registry.
export async function startWhisperServer({
  command,                 // path to whisper-server(.exe)
  model,                   // GGUF model path (-m)
  host = '127.0.0.1',
  port = 8089,
  language,                // optional ISO 639-1 default (-l); per-request can override
  extraArgs = [],
  antiRepetition = true,  // -mc 0 -sns at launch
  readyTimeoutMs = 120_000,
  onLog = () => {},
  adoptOnly = false,
  // Injection seams for tests.
  spawn: spawnFn = spawn,
  setPriority,
  reap: reapFn = reapPort,
  serviceFor: serviceForFn = whisperServiceFor,
  // Probe interval for an adopted server; a spawned one is watched by its process handle.
  adoptedProbeMs = 15_000,
} = {}) {
  if (!adoptOnly && !command) throw new Error('startWhisperServer: command (whisper-server path) required');
  if (!adoptOnly && !model) throw new Error('startWhisperServer: model path required');
  const url = `http://${host}:${port}`;

  let proc = null, stopped = false, backoff = 1000, ready = false, stableTimer = null;
  // adopted: already running; monitored, never owned.
  let adopted = false, adoptedTimer = null;

  const spawnOnce = () => {
    if (stopped) return;
    const args = ['-m', model, '--host', host, '--port', String(port)];
    if (language) args.push('-l', String(language));
    // -mc 0 -sns against repetition, as in the whisper-cli builder; extraArgs come after so
    // config can override.
    if (antiRepetition) args.push('-mc', '0', '-sns');
    args.push(...extraArgs.map(String));
    // Free the port: a soft restart on Windows orphans the child, which keeps it. Guarded.
    reapFn(port, onLog, STRAY_WHISPER_REAP);
    onLog(`whisper-server: spawning ${command} ${args.join(' ')}`);
    proc = spawnFn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    lowerChild(proc.pid, { onLog, setPriority });
    proc.stdout?.on('data', (d) => { const s = d.toString().trim(); if (s) onLog(`whisper-server: ${s.slice(0, 200)}`); });
    proc.stderr?.on('data', (d) => { const s = d.toString().trim(); if (/error|fail|load/i.test(s)) onLog(`whisper-server: ${s.slice(0, 200)}`); });
    proc.on('exit', (code) => {
      ready = false;
      proc = null;
      if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
      if (stopped) return;
      onLog(`whisper-server: exited code=${code}; respawning in ${backoff}ms`);
      setTimeout(spawnOnce, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    });
    proc.on('error', (e) => onLog(`whisper-server: spawn error — ${e?.message ?? e}`));
    // Reset backoff after a stable minute.
    stableTimer = setTimeout(() => { if (proc && !stopped) backoff = 1000; }, 60_000);
  };

  const pingReady = async () => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      return r.status > 0;   // any HTTP response = listener is up
    } catch { return false; }
  };

  const adopt = (line) => {
    adopted = true;
    onLog(line);
    // Keep `ready` honest; unref so the timer does not hold the process open.
    adoptedTimer = setInterval(async () => {
      if (stopped) return;
      const up = await pingReady();
      if (up !== ready) onLog(`whisper-server: adopted server at ${url} is now ${up ? 'up' : 'DOWN — falling through to the cli floor'}`);
      ready = up;
    }, adoptedProbeMs);
    adoptedTimer.unref?.();
  };

  // Probe first: anything already serving the port is adopted, not reaped.
  if (await pingReady()) {
    ready = true;
    adopt(`whisper-server: ADOPTED the server already serving ${url} — monitoring it, not supervising it`);
  } else if (adoptOnly) {
    adopt(`whisper-server: nothing serves ${url} yet — watching it; adopted the moment something answers, never spawned`);
  } else {
    const svc = await Promise.resolve().then(() => serviceForFn(port)).catch(() => null);
    if (svc) adopt(`whisper-server: nothing answers on ${url} yet, but the ${svc.name} service runs whisper-server on :${port} — waiting to ADOPT it. A service's server is never reaped and never doubled by a spawn.`);
    else spawnOnce();
  }
  if (!adoptOnly) {
    const deadline = Date.now() + readyTimeoutMs;
    while (!ready && Date.now() < deadline && !stopped) {
      if (await pingReady()) { ready = true; break; }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    if (!ready) onLog(`whisper-server: NOT ready within ${readyTimeoutMs}ms — first request will retry the readiness check`);
    else onLog(`whisper-server: ready at ${url}`);
  }

  const handle = {
    url,
    // For a server that no longer answers: kill our child (the exit handler respawns it) and wait for the new one.
    restart: async () => {
      const old = proc;
      if (stopped || adopted || !old) return false;
      ready = false;
      old.kill();
      const deadline = Date.now() + readyTimeoutMs;
      while (!ready && !stopped && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, READY_POLL_MS));
        if (proc && proc !== old) ready = await pingReady();
      }
      return true;
    },
    // An adopted server has no `proc`; its probe decides.
    isAlive: () => ready && (adopted || !!proc),
    // True when the server belongs to someone else.
    isAdopted: () => adopted,
    stop: () => {
      stopped = true;
      residents.delete(handle);
      if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
      if (adoptedTimer) { clearInterval(adoptedTimer); adoptedTimer = null; }
      // Never kill an adopted server: its service would fight us for the port.
      if (!adopted) { try { proc?.kill(); } catch { /* already gone */ } }
      proc = null;
    },
  };
  residents.add(handle);
  return handle;
}

// One decode at a time per server. A fresh note goes before the next piece of a long recording;
// started recordings resume oldest first. take() -> { ready, between, release }.
export function createTurns() {
  let busy = false, seq = 0;
  const fresh = [], resumed = [];
  const pass = () => { const w = fresh.shift() ?? resumed.shift(); if (w) w.go(); else busy = false; };
  const wait = (list, n) => new Promise((go) => {
    if (!busy) { busy = true; return go(); }
    list.push({ n, go });
    list.sort((a, b) => a.n - b.n);
  });
  return function take() {
    const n = seq++;
    return {
      ready: wait(fresh, n),
      release: pass,
      between: async () => {
        if (!fresh.length && !(resumed[0]?.n < n)) return;
        const again = wait(resumed, n);
        pass();
        await again;
      },
    };
  };
}

// Up to PIECE_MAX_SEC is one request. Longer audio is cut at the quietest 0.3s between
// PIECE_MIN_SEC and PIECE_MAX_SEC, so a waiting note is at most one piece away. No piece is
// shorter than PIECE_TAIL_SEC.
export const PIECE_MAX_SEC = 60;
const PIECE_MIN_SEC = 40;
const PIECE_TAIL_SEC = 10;
const BYTES_PER_SEC = 32_000;                                // 16kHz mono s16le
const FRAME = BYTES_PER_SEC / 50, QUIET_FRAMES = 15;         // 20ms frames

function wavData(bytes) {
  if (bytes.toString('latin1', 0, 4) !== 'RIFF') return null;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4);
    if (bytes.toString('latin1', at, at + 4) === 'data') return bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  return null;
}

function wavOf(data) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(BYTES_PER_SEC, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

// The middle of the quietest window within [from, to); the latest of equals.
function quietestCut(data, from, to) {
  const energy = [];
  for (let f = from; f + FRAME <= to; f += FRAME) {
    let e = 0;
    for (let i = f; i < f + FRAME; i += 2) { const s = data.readInt16LE(i); e += s * s; }
    energy.push(e);
  }
  let sum = 0, best = Infinity, at = 0;
  for (let i = 0; i < energy.length; i++) {
    sum += energy[i] - (energy[i - QUIET_FRAMES] ?? 0);
    if (i >= QUIET_FRAMES - 1 && sum <= best) { best = sum; at = i; }
  }
  return from + (at - (QUIET_FRAMES >> 1)) * FRAME;
}

// A converted wav → the wavs to send, in order. A short one (or not a wav) is itself, untouched.
export function splitWav(bytes) {
  const data = wavData(bytes);
  if (!data || data.length <= PIECE_MAX_SEC * BYTES_PER_SEC) return [bytes];
  const pieces = [];
  let at = 0;
  while (data.length - at > PIECE_MAX_SEC * BYTES_PER_SEC) {
    const to = Math.min(at + PIECE_MAX_SEC * BYTES_PER_SEC, data.length - PIECE_TAIL_SEC * BYTES_PER_SEC);
    const cut = quietestCut(data, at + PIECE_MIN_SEC * BYTES_PER_SEC, to - (to % 2));
    pieces.push(wavOf(data.subarray(at, cut)));
    at = cut;
  }
  pieces.push(wavOf(data.subarray(at)));
  return pieces;
}

// A given-up decode is never overlapped: aborting the request may not stop the server's decode.
// /inference holds one lock, so a request with no file is answered only once it is free; if that
// is not answered either, restart the server, when it is ours.
async function settle(url, ms, restart, log) {
  const probe = new FormData();
  probe.append('probe', '1');
  try {
    await (await fetch(`${url}/inference`, { method: 'POST', body: probe, signal: AbortSignal.timeout(ms) })).arrayBuffer();
  } catch (e) {
    if (e?.name !== 'TimeoutError') return;                  // nothing listens: nothing decodes
    const restarted = await restart?.();
    log(`whisper-server: still busy ${ms}ms after a request was given up — ${restarted ? 'restarted it' : 'it is not ours to restart'}`);
  }
}

const FETCH_CEILING_MS = 290_000;                            // fetch() itself gives up on a response at 300s

async function infer(wav, { url, language, audio_ctx, timeoutMs, restart, detect }, log) {
  const sec = wavDurationSec(wav.length);
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  form.append('response_format', detect ? 'verbose_json' : 'json');
  form.append('temperature', '0');
  if (language) form.append('language', String(language));
  const ac = audio_ctx === 'auto' ? audioCtxFor(sec) : null;
  if (ac != null) form.append('audio_ctx', String(ac));
  if (detect) {
    form.append('token_timestamps', 'false');                // else verbose_json wraps the text mid-word
    form.append('no_language_probabilities', 'true');
  }
  const base = url.replace(/\/+$/, '');
  const limit = Math.ceil(Math.min(timeoutMs + 2000 * sec, FETCH_CEILING_MS));
  let res, body;
  try {
    res = await fetch(`${base}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(limit) });
    body = await res.text();
  } catch (e) {
    await settle(base, limit, restart, log);
    throw e;
  }
  if (!res.ok) throw new Error(`/inference ${res.status}: ${body.slice(0, 200)}`);
  try { return JSON.parse(body); } catch { return {}; }
}

// Transcribe a file through a running server: 16kHz WAV, multipart POST -> text, or null if
// empty. Throws on transport or HTTP errors so the caller can fall back. timeoutMs is the floor
// of a request's limit (2s more per second of audio); `between` is awaited between the pieces of
// a long recording.
export async function transcribeViaWhisperServer(audioPath, { url, ffmpeg = 'ffmpeg', language, audio_ctx, timeoutMs = 120_000, convert = convertToWav16k, restart, between }, log = () => {}, meta = null) {
  const t0 = Date.now();
  let wav;
  try {
    wav = await convert(audioPath, ffmpeg);
    const bytes = await readFile(wav);
    const durationSec = wavDurationSec(bytes.length);
    if (meta) meta.durationSec = durationSec;
    const pieces = splitWav(bytes);
    // With no language set, the first piece with text names it for the rest.
    let lang = language, detect = pieces.length > 1 && (!language || language === 'auto');
    const texts = [];
    for (const [i, piece] of pieces.entries()) {
      if (i) await between?.();
      const j = await infer(piece, { url, language: lang, audio_ctx, timeoutMs, restart, detect }, log);
      const part = String(j.text ?? '').trim();
      if (!part) continue;
      texts.push(part);
      if (detect && j.language && !['auto', 'unknown'].includes(j.language)) { lang = j.language; detect = false; }
    }
    const text = texts.join('\n');
    log(`whisper-server: ${audioPath.split(/[\\/]/).pop()} → ${text.length}ch in ${Date.now() - t0}ms${pieces.length > 1 ? ` (${pieces.length} pieces)` : ''}`);
    return text || null;
  } finally {
    if (wav) { try { await unlink(wav); } catch { /* ignore */ } }
  }
}

// The `transcribe` shape startTranscriptorServer expects, bound to a running server. Errors
// return null, so the worker answers 422 and the spine falls back to local whisper.
export function makeWhisperServerTranscriber({ url, ffmpeg, language, audio_ctx, timeoutMs, convert, restart }) {
  return async function transcribe(audioPath, cfg = {}, log = () => {}, meta = null, between) {
    try {
      return await transcribeViaWhisperServer(audioPath, {
        url,
        ffmpeg: cfg.ffmpeg_command || ffmpeg || 'ffmpeg',
        language: cfg.language ?? language,
        audio_ctx: cfg.audio_ctx ?? audio_ctx,
        timeoutMs,
        convert,
        restart,
        between,
      }, log, meta);
    } catch (e) {
      log(`whisper-server: transcribe failed — ${e?.message ?? e}`);
      return null;
    }
  };
}
