// Voice-note transcription: ffmpeg (16kHz mono WAV), then whisper-cli, one process per note.
// Config: whatsapp.media.audio_transcribe { command, model_path (required), language,
// ffmpeg_command }.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unlink, stat } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { lowerChild } from '../process-priority.mjs';

// A 16kHz mono 16-bit WAV has a fixed byte rate, so its duration is arithmetic on the file size.
const WAV16K_BYTES_PER_SEC = 16000 * 1 * 2;
const WAV_HEADER_BYTES = 44;
export function wavDurationSec(byteLength) {
  return Math.max(0, (Number(byteLength) - WAV_HEADER_BYTES) / WAV16K_BYTES_PER_SEC);
}

// audio_ctx: 'auto' sizes the encoder window to the note (cli -ac, server audio_ctx), since
// whisper.cpp otherwise encodes 30 s (1500 frames, 50/s). Duration + 2 s, rounded up to a multiple
// of 64, at least 512 (smaller windows can loop); null at 1500+ (never truncate) or no duration.
export function audioCtxFor(durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const n = Math.max(512, Math.ceil((durationSec + 2) * 50 / 64) * 64);
  return n < 1500 ? n : null;
}

// whisper-cli argv. -mc 0 (no text context across segments) stops repetition loops; -sns drops
// non-speech tokens so silence stops hallucinating. Defaults come first so extra_args override;
// anti_repetition: false opts out.
export function buildWhisperArgs({ model, wav, language, extra_args, anti_repetition, audio_ctx, durationSec } = {}) {
  const args = ['-m', model, '-nt', '-f', wav];
  if (language) args.push('-l', String(language));
  if (anti_repetition !== false) args.push('-mc', '0', '-sns');
  const ac = audio_ctx === 'auto' ? audioCtxFor(durationSec) : null;
  if (ac != null) args.push('-ac', String(ac));
  if (Array.isArray(extra_args)) args.push(...extra_args.map(String));
  return args;
}

export function _run(cmd, args, { captureStdout = false, setPriority } = {}) {
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    let child;
    try { child = spawn(cmd, args, { windowsHide: true }); }
    catch (e) { return reject(e); }
    lowerChild(child.pid, { setPriority });
    if (captureStdout) child.stdout?.on('data', d => { out += d.toString(); });
    child.stderr?.on('data', d => { err += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited ${code}${err ? `: ${err.trim().slice(-200)}` : ''}`));
    });
  });
}

/**
 * Convert any ffmpeg-readable audio to a 16kHz mono PCM WAV. Returns a temp path the caller
 * unlinks. It goes to the OS temp dir, never beside the source, which is in the messaging client's
 * store where this process may not be able to delete. The name is random: two notes can
 * transcode at once.
 */
export async function convertToWav16k(audioPath, ffmpeg = 'ffmpeg') {
  const wav = join(tmpdir(), `egpt-transcribe-${randomBytes(8).toString('hex')}.wav`);
  try {
    await _run(ffmpeg, ['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
  } catch (e) {
    // ffmpeg can die leaving a partial wav, which nobody else would unlink.
    try { await unlink(wav); } catch { /* ignore */ }
    throw e;
  }
  return wav;
}

/** Transcribe an audio file -> text, or null on failure or when disabled. */
export async function transcribeAudioFile(audioPath, cfg = {}, log = () => {}, meta = null) {
  if (cfg.enabled === false) return null;
  const ffmpeg = cfg.ffmpeg_command || 'ffmpeg';
  const whisper = cfg.command || 'whisper-cli';
  const model = cfg.model_path;
  if (!model) { log('transcribe: model_path not set — skipping'); return null; }
  const t0 = Date.now();
  let wav;
  try {
    wav = await convertToWav16k(audioPath, ffmpeg);
    // Duration for meta and audio_ctx: 'auto'.
    let durationSec;
    if (meta || cfg.audio_ctx === 'auto') { try { durationSec = wavDurationSec((await stat(wav)).size); if (meta) meta.durationSec = durationSec; } catch { /* best-effort */ } }
    // -nt prints the transcript to stdout.
    const args = buildWhisperArgs({ model, wav, language: cfg.language, extra_args: cfg.extra_args, anti_repetition: cfg.anti_repetition, audio_ctx: cfg.audio_ctx, durationSec });
    const stdout = await _run(whisper, args, { captureStdout: true });
    // Join segment lines, collapse whitespace.
    const text = stdout.split('\n').map(l => l.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    log(`transcribe: ${audioPath.split(/[\\/]/).pop()} → ${text.length}ch in ${Date.now() - t0}ms`);
    return text || null;
  } catch (e) {
    log(`transcribe: failed for ${audioPath.split(/[\\/]/).pop()} — ${e?.message ?? e}`);
    return null;
  } finally {
    if (wav) { try { await unlink(wav); } catch { /* ignore */ } }
  }
}

// CLI: node src/tools/transcribe.mjs <audiofile> [lang]
if (process.argv[1]?.endsWith('transcribe.mjs')) {
  const file = process.argv[2];
  if (!file) { console.log('usage: node src/tools/transcribe.mjs <audiofile> [lang]'); process.exit(1); }
  const cfg = {
    ffmpeg_command: 'C:\\ffmpeg\\bin\\ffmpeg.exe',
    command: join(homedir(), 'bin', 'whisper.cpp', 'whisper-cli.exe'),
    model_path: join(homedir(), 'bin', 'whisper.cpp', 'models', 'ggml-large-v3.bin'),
    language: process.argv[3] || 'es',
  };
  transcribeAudioFile(file, cfg, m => console.log('  ', m)).then(t => { console.log('\nTRANSCRIPT:', JSON.stringify(t)); process.exit(0); });
}
