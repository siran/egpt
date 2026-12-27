// A few keyframes from a video, written into the chat's media/ so a sandboxed being can look at
// them: the host runs ffmpeg outside the sandbox. Node-only.
import { join, dirname } from 'node:path';
import { _run } from './tools/transcribe.mjs';

// ffprobe ships beside ffmpeg, so one config knob (ffmpeg_command) covers both.
export function ffprobeFromFfmpeg(ffmpeg = 'ffmpeg') {
  return String(ffmpeg).replace(/ffmpeg(\.exe)?$/i, (_, ext) => `ffprobe${ext || ''}`);
}

// Evenly spaced, avoiding the start and end (black frames). Unknown duration → one early frame.
export function pickFrameTimestamps(durationSec, count = 3) {
  const d = Number(durationSec);
  const n = Math.max(1, Math.floor(count));
  if (!Number.isFinite(d) || d <= 0) return [1];
  const out = [];
  for (let i = 1; i <= n; i++) out.push(Math.round((d * i / (n + 1)) * 100) / 100);
  return out;
}

export async function videoDurationSec(videoPath, ffprobe) {
  try {
    const out = await _run(ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', videoPath,
    ], { captureStdout: true });
    const d = parseFloat(String(out).trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch { return null; }
}

/**
 * Writes up to `count` JPEGs named <baseName>-frame-NN.jpg in `outDir` (default: beside the
 * video) and returns their paths. A failed frame is logged, not fatal.
 */
export async function extractKeyframes(videoPath, {
  ffmpeg = 'ffmpeg', ffprobe, count = 3, outDir, baseName, log = () => {},
} = {}) {
  if (!videoPath) return [];
  const probe = ffprobe || ffprobeFromFfmpeg(ffmpeg);
  const dir = outDir || dirname(videoPath);
  const base = baseName || (videoPath.split(/[\\/]/).pop() || 'video').replace(/\.[^.]+$/, '');
  const dur = await videoDurationSec(videoPath, probe);
  const times = pickFrameTimestamps(dur, count);
  const paths = [];
  for (let i = 0; i < times.length; i++) {
    const out = join(dir, `${base}-frame-${String(i + 1).padStart(2, '0')}.jpg`);
    try {
      // -ss before -i = fast input seek.
      await _run(ffmpeg, ['-ss', String(times[i]), '-i', videoPath, '-frames:v', '1', '-q:v', '3', '-y', out]);
      paths.push(out);
    } catch (e) { log(`video-frames: frame ${i + 1} @${times[i]}s failed — ${e?.message ?? e}`); }
  }
  log(`video-frames: ${base} → ${paths.length}/${times.length} frames (dur=${dur ?? '?'}s)`);
  return paths;
}
