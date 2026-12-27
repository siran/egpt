// transcriptor-worker.mjs — the `transcriptor` worker role: a node serving the signed POST /v1/transcribe endpoint
// (tools/transcriptor.mjs) for another spine's voice notes. Owns the resident whisper-server, the :23390 HTTP server
// and their teardown. boot does not await start(): model readiness can take 120 s and the spine's tick must not wait.

import { networkInterfaces } from 'node:os';
import { startWhisperServer as realStartWhisperServer, makeWhisperServerTranscriber as realMakeTranscriber } from '../tools/whisper-server.mjs';
import { startTranscriptorServer as realStartTranscriptorServer, TRANSCRIPTOR_DEFAULT_PORT } from '../tools/transcriptor.mjs';
import { listenRetrying } from './bind-retry.mjs';

const WHISPER_DEFAULT_PORT = 8089;   // mirrors src/tools/whisper-server.mjs (port = 8089)

// Is this node its own worker? Returns { at, endpoint } for the first whisper-server-remote rung of the active
// profile's fallback_order that points at this machine on the transcriptor port, else null.
export function routesToOwnTranscriptor(cfg, { localAddresses = localAddressSet() } = {}) {
  const txSvc = cfg?.transcription_service;
  const name = txSvc?.use_config;
  const profile = txSvc?.[name];
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.fallback_order)) return null;
  const port = Number(cfg?.transcriptor?.port) > 0 ? Number(cfg.transcriptor.port) : TRANSCRIPTOR_DEFAULT_PORT;
  for (const rung of profile.fallback_order) {
    const eng = profile[rung];
    if (eng?.type !== 'whisper-server-remote' || typeof eng.endpoint !== 'string') continue;
    let u;
    try { u = new URL(eng.endpoint); } catch { continue; }
    if (Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== port) continue;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host === '::1' || /^127\./.test(host) || localAddresses.has(host)) {
      return { at: `transcription_service.${name}.${rung}`, endpoint: eng.endpoint };
    }
  }
  return null;
}

function localAddressSet() {
  return new Set(Object.values(networkInterfaces()).flat().map((i) => String(i?.address ?? '').toLowerCase()));
}

// Config resolution, canonical key first.

// The whisper-cli engine, also the per-note fallback.
export function resolveAudioCfg(cfg) {
  return cfg?.transcription?.cli ?? cfg?.transcription?.whisper ?? cfg?.whatsapp?.media?.audio_transcribe ?? {};
}

// The key the calling spine signs its POSTs with.
export function resolveToken(cfg) {
  return cfg?.transcription?.server?.token ?? cfg?.transcription?.token ?? cfg?.transcription_token ?? null;
}

// The resident whisper.cpp server.
export function resolveServerCfg(cfg, audioCfg) {
  return cfg?.transcriptor?.server ?? audioCfg?.server ?? {};
}

export function createTranscriptorWorker({
  getConfig = () => ({}),
  // Seams: tests spawn no whisper-server and bind no port.
  startWhisperServer = realStartWhisperServer,
  makeWhisperServerTranscriber = realMakeTranscriber,
  startTranscriptorServer = realStartTranscriptorServer,
  setTimeout: setTimeoutFn = globalThis.setTimeout,       // the bind retry's timer seams
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  stateDir = null,                                        // EGPT_HOME/state: the endpoint keeps its memory of decoded transcripts there
  onLog = () => {},
} = {}) {
  let server = null, whisper = null, closed = false;
  const stopping = new AbortController();   // ends a pending bind retry on stop()

  async function start() {
    const cfg = getConfig() ?? {};
    const tcfg = cfg.transcriptor;
    if (!tcfg?.enabled) {   // gate: not a transcriptor worker → nothing to run
      // A node routing its own notes to an endpoint nothing listens on fails that rung silently: say so.
      const own = routesToOwnTranscriptor(cfg);
      if (own) onLog(`!! transcriptor: ${own.at} sends this node's voice notes to ${own.endpoint}, this node's OWN transcriptor endpoint, but transcriptor.enabled is not true — nothing listens there, and every note falls past that rung. Enable the transcriptor worker role on this node, or point that rung at another node.`);
      return;
    }
    const keyB64 = resolveToken(cfg);
    if (!keyB64) {
      onLog('!! transcriptor enabled but transcription token unset — refusing to start an unauthenticated server. Set transcription.server.token (same value as the main spine) in config.yaml.');
      return;
    }
    const audioCfg = resolveAudioCfg(cfg);
    const scfg = resolveServerCfg(cfg, audioCfg);
    const bind = tcfg.bind || '127.0.0.1';   // default 127.0.0.1 — set transcriptor.bind to the LAN ip to expose
    const port = Number(tcfg.port) > 0 ? Number(tcfg.port) : TRANSCRIPTOR_DEFAULT_PORT;
    try {
      let transcribe;   // undefined → startTranscriptorServer uses whisper-cli per-note
      if (scfg?.enabled) {
        // Resident server: the model loads once instead of per note.
        whisper = await startWhisperServer({
          command: scfg.command,
          model: scfg.model ?? audioCfg.model_path,
          host: scfg.host || '127.0.0.1',
          port: Number(scfg.port) > 0 ? Number(scfg.port) : WHISPER_DEFAULT_PORT,
          language: scfg.language ?? audioCfg.language,
          extraArgs: Array.isArray(scfg.extra_args) ? scfg.extra_args : [],
          antiRepetition: scfg.anti_repetition !== false,   // false opts out of -mc 0 -sns
          onLog,
        });
        if (closed) { whisper.stop(); return; }   // stopped mid-start
        transcribe = makeWhisperServerTranscriber({ url: whisper.url, ffmpeg: audioCfg.ffmpeg_command, language: audioCfg.language, restart: whisper.restart });
      }
      const s = await listenRetrying(() => startTranscriptorServer({ port, bind, keyB64, audioCfg, transcribe, stateDir, onLog }), {
        signal: stopping.signal, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn,
        onRetry: (attempt, delay) => onLog(`transcriptor: could not bind ${bind}:${port} — EADDRINUSE (attempt ${attempt}); retrying in ${Math.round(delay / 1000)}s. Notes sent to this endpoint fall past it until it binds.`),
      });
      if (!s) return;                                        // stopped during a bind retry (stop() already stopped whisper)
      if (closed) { s.close(); whisper?.stop(); return; }   // stopped mid-start
      server = s;
      onLog(`transcriptor: worker role up on ${bind}:${s.port}${scfg?.enabled ? ' (resident whisper-server)' : ' (whisper-cli per-note)'}`);
    } catch (e) {
      onLog(`!! transcriptor failed to start: ${e?.message ?? e}`);
    }
  }

  // Idempotent, and safe while start() is in flight (its `closed` checks).
  function stop() {
    closed = true;
    stopping.abort();
    try { server?.close(); } catch { /* already gone */ }
    try { whisper?.stop(); } catch { /* already gone */ }
  }

  return { start, stop };
}
