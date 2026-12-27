// synthesizer-worker.mjs — the `synthesizer` worker role: a node serving the signed POST /v1/synthesize endpoint
// (tools/synthesizer.mjs) that renders another spine's voice replies to Opus/ogg. Owns the :23391 HTTP server; piper
// and ffmpeg are spawned per request. boot does not await start().

import { posix, win32 } from 'node:path';
import { startSynthesizerServer as realStartSynthesizerServer, SYNTHESIZER_DEFAULT_PORT } from '../tools/synthesizer.mjs';
import { listenRetrying } from './bind-retry.mjs';
import { readSecret, SYNTH_TOKEN_FILE } from '../secrets.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';

// `synthesizer:` is the worker's block, `voice_service:` the client's; else $EGPT_HOME/secrets/synthesizer.token.
export function resolveToken(cfg, { home = EGPT_HOME } = {}) {
  return cfg?.synthesizer?.server?.token ?? cfg?.voice_service?.server?.token ?? readSecret(home, SYNTH_TOKEN_FILE).token;
}

// Deliberately not falling back to transcription.cli.ffmpeg_command.
export function resolveFfmpegCommand(cfg) {
  return cfg?.synthesizer?.ffmpeg_command ?? 'ffmpeg';
}

export function createSynthesizerWorker({
  getConfig = () => ({}),
  // Seam: tests bind no port.
  startSynthesizerServer = realStartSynthesizerServer,
  setTimeout: setTimeoutFn = globalThis.setTimeout,       // the bind retry's timer seams
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  onLog = () => {},
  platform = process.platform,
} = {}) {
  let server = null, closed = false;
  const stopping = new AbortController();   // ends a pending bind retry on stop()

  async function start() {
    const cfg = getConfig() ?? {};
    const scfg = cfg.synthesizer;
    if (!scfg?.enabled) return;   // gate: not a synthesizer worker → nothing to run

    // The piper install is machine layout: from the environment, never config.yaml.
    const radioPiper = process.env.RADIO_PIPER;
    const engine = scfg.engine ?? 'piper';
    const kcfg = scfg.kokoro ?? {};
    if (!radioPiper && !(engine === 'kokoro' && kcfg.python && kcfg.dir)) {
      onLog('!! synthesizer enabled but RADIO_PIPER env var unset — refusing to start. Set RADIO_PIPER to the piper install root on this machine (contains venv/ and voices/), or for a Piper-less kokoro host set synthesizer.kokoro.python and synthesizer.kokoro.dir.');
      return;
    }

    const keyB64 = resolveToken(cfg);
    if (!keyB64) {
      onLog('!! synthesizer enabled but voice token unset — refusing to start an unauthenticated server. Set synthesizer.server.token (same value as the main spine) in config.yaml, or write it to $EGPT_HOME/secrets/synthesizer.token.');
      return;
    }

    const { join } = platform === 'win32' ? win32 : posix;
    const venvPython = (root) => (platform === 'win32' ? join(root, 'venv', 'Scripts', 'python.exe') : join(root, 'venv', 'bin', 'python'));
    const pythonPath = radioPiper ? venvPython(radioPiper) : undefined;   // unset = Piper not installed
    const voicesDir = radioPiper ? join(radioPiper, 'voices') : undefined;
    const ffmpegCommand = resolveFfmpegCommand(cfg);
    const kdir = kcfg.dir ?? join(radioPiper, 'kokoro');
    const kokoro = {
      voice: kcfg.voice ?? 'ef_dora', lang: kcfg.lang ?? 'es',
      pythonPath: kcfg.python ?? pythonPath,
      modelPath: join(kdir, 'kokoro-v1.0.int8.onnx'), voicesPath: join(kdir, 'voices-v1.0.bin'),
    };
    const bind = scfg.bind || '127.0.0.1';   // default 127.0.0.1 — set synthesizer.bind to the LAN ip to expose
    const port = Number(scfg.port) > 0 ? Number(scfg.port) : SYNTHESIZER_DEFAULT_PORT;
    try {
      const s = await listenRetrying(() => startSynthesizerServer({ port, bind, keyB64, pythonPath, voicesDir, ffmpegCommand, engine, kokoro, onLog }), {
        signal: stopping.signal, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn,
        onRetry: (attempt, delay) => onLog(`synthesizer: could not bind ${bind}:${port} — EADDRINUSE (attempt ${attempt}); retrying in ${Math.round(delay / 1000)}s. Text sent to this endpoint falls past it until it binds.`),
      });
      if (!s) return;                      // stopped during a bind retry
      if (closed) { s.close(); return; }   // stopped mid-start
      server = s;
      onLog(`synthesizer: worker role up on ${bind}:${s.port}`);
    } catch (e) {
      onLog(`!! synthesizer failed to start: ${e?.message ?? e}`);
    }
  }

  // Idempotent, and safe while start() is in flight.
  function stop() {
    closed = true;
    stopping.abort();
    try { server?.close(); } catch { /* already gone */ }
  }

  return { start, stop };
}
