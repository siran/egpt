// What happens to a voice note after a limb has downloaded it, shared by every limb:
// transcription, the 👂 ack policy and the transcript markers.
//
// Imports nothing Node-only (telegram.mjs must stay bundlable for the browser): the transcriber
// is injected.
import { flagDegenerateTranscript } from './transcript-repeat-guard.mjs';

// The transcript is returned at once; only the 👂 echo waits, until a chat's burst of notes has
// been quiet this long, and then posts as one message.
export const POSTS_BACK_DELAY_MS = 5 * 60 * 1000;

// debounceKey → { handle, items[], reply, onLog, scheduler }. In memory: a restart drops a
// pending echo, not the transcript.
const _pendingAcks = new Map();
const _defaultScheduler = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h) };

// One 👂 line without the emoji: "<author> (<Ns>): <text>"; author and duration are each optional.
function _ackItem({ author, durationSec, transcript } = {}) {
  const dur = (Number.isFinite(durationSec) && durationSec > 0) ? `(${Math.round(durationSec)}s)` : '';
  let head = '';
  if (author) head = dur ? `${author} ${dur}: ` : `${author}: `;
  else if (dur) head = `${dur} `;
  return `${head}${transcript}`;
}

function _queueAck(key, line, reply, onLog, delayMs, scheduler) {
  let e = _pendingAcks.get(key);
  if (e) scheduler.clear(e.handle);                       // restart the quiet window
  else { e = { handle: null, items: [], reply, onLog, scheduler }; _pendingAcks.set(key, e); }
  e.items.push(line);
  e.reply = reply; e.onLog = onLog; e.scheduler = scheduler;   // the newest note's reply is the one quoted
  e.handle = scheduler.set(() => _firePendingAck(key), delayMs);
  if (e.handle && typeof e.handle.unref === 'function') e.handle.unref();   // no-op in browser
}

function _firePendingAck(key) {
  const e = _pendingAcks.get(key);
  if (!e) return Promise.resolve();
  _pendingAcks.delete(key);
  const body = '👂 ' + e.items.join('\n\n');
  return Promise.resolve(e.reply(body)).catch((err) => e.onLog(`👂 ack failed: ${err?.message ?? err}`));
}

// Posts a chat's pending echo now.
export function flushPostsBackAck(key) { return _firePendingAck(key); }
export function _resetPostsBackDebounce() {
  for (const e of _pendingAcks.values()) { try { e.scheduler.clear(e.handle); } catch { /* ignore */ } }
  _pendingAcks.clear();
}

// Failover between nodes sharing an account: the node ranked 1 for a note posts its 👂; rank R
// holds its own and posts at (R-1)*echoTimeoutMs only if the chat still has no matching reply.
// If that step is shorter than rank 1's worst-case latency, a slow winner gets a double 👂.
const _pendingPromotions = new Map();   // key -> { rank, handle, scheduler }

// Posts `body` after `delayMs` unless checkCovered(transcript), asked at fire time.
function _armPromotion(key, body, reply, onLog, delayMs, scheduler, rank, checkCovered, transcript) {
  const existing = _pendingPromotions.get(key);
  if (existing) { try { scheduler.clear(existing.handle); } catch { /* ignore */ } }
  const e = { rank, handle: null, scheduler };
  e.handle = scheduler.set(async () => {
    _pendingPromotions.delete(key);
    try {
      if (await checkCovered(transcript)) { onLog('👂 promotion stood down — covered'); return; }
      await reply(body);
    } catch (err) { onLog(`👂 promotion post failed: ${err?.message ?? err}`); }
  }, delayMs);
  if (e.handle && typeof e.handle.unref === 'function') e.handle.unref();   // no-op in browser
  _pendingPromotions.set(key, e);
}

export function hasPendingPromotion(key) { return _pendingPromotions.has(key); }

export function _resetPromotions() {
  for (const e of _pendingPromotions.values()) { try { e.scheduler.clear(e.handle); } catch { /* ignore */ } }
  _pendingPromotions.clear();
}

// Prefix of every posted 👂 echo. Never read by a decision: the coverage query compares word
// tokens, which drop emoji.
export const ECHO_MARKER = '👂';

/**
 * Transcribes a voice note (when `enabled`) and posts the 👂 ack (when `postsBack`). Returns the
 * bare transcript, or null when disabled or failed. So enabled without postsBack is heard and
 * recorded but silent.
 *
 * @param {object}   o
 * @param {string}   o.localPath   downloaded audio file (any ffmpeg-readable)
 * @param {Function} o.transcribe  (path, cfg, log, meta) -> transcript
 * @param {object}   [o.audioCfg]  whatsapp.media.audio_transcribe config
 * @param {Function} [o.reply]     (text) => Promise, a quoted reply to the note
 * @param {boolean}  [o.enabled]   transcribe at all
 * @param {boolean}  [o.postsBack] post the 👂 ack (default false: fail closed)
 * @param {boolean}  [o.muted]     transport mute: no ack
 * @param {string}   [o.author]    sender's display name, shown in the ack
 * @param {string}   [o.debounceKey] `${chatID}:${noteId}`: debounces the echo and keys a
 *                                 promotion. Absent: post at once, and rank > 1 never posts
 * @param {number}   [o.postsBackDelayMs] debounce window
 * @param {Function} [o.checkCovered] async (transcript) => bool: does the chat already hold a
 *                                 reply to this note with a matching transcript?
 * @param {number}   [o.echoRank]  1-indexed failover rank for this note
 * @param {number}   [o.echoTimeoutMs] per-rank delay, ms
 * @param {object}   [o.scheduler] { set, clear } for both timers
 * @param {Function} [o.onLog]
 * @param {object}   [o.meta]      out: `durationSec`, and `error` when the transcriber threw
 */
export async function transcribeVoiceNote({
  localPath,
  transcribe,
  audioCfg = {},
  reply = null,
  enabled = true,
  postsBack = false,
  muted = false,
  author = null,
  debounceKey = null,
  postsBackDelayMs = POSTS_BACK_DELAY_MS,
  checkCovered = async () => false,
  echoRank = 1,
  echoTimeoutMs = 0,
  scheduler = _defaultScheduler,
  onLog = () => {},
  meta = null,
} = {}) {
  if (!localPath) return null;
  if (!enabled) { onLog('transcription service disabled for this room — voice not transcribed'); return null; }
  if (typeof transcribe !== 'function') { onLog('no transcriber injected — voice not transcribed'); return null; }
  let transcript = null;
  const innerMeta = {};
  try { transcript = await transcribe(localPath, audioCfg, onLog, innerMeta); }
  catch (e) { onLog(`transcribe threw: ${e?.message ?? e}`); if (meta) meta.error = String(e?.message ?? e); }
  if (!transcript) { if (meta && innerMeta.error) meta.error = innerMeta.error; return null; }
  if (meta && Number.isFinite(innerMeta.durationSec)) meta.durationSec = innerMeta.durationSec;
  // A whisper repetition loop becomes an "unreliable" marker before anyone reads it.
  const flagged = flagDegenerateTranscript(transcript);
  if (flagged !== transcript) { onLog(`transcription flagged unreliable (repetition loop): ${JSON.stringify(transcript.slice(0, 80))}`); transcript = flagged; }
  if (reply && postsBack && !muted) {
    // Already covered in the chat: no post on any branch below. Still returned.
    if (await checkCovered(transcript)) {
      onLog('👂 already covered — standing down');
    } else {
      const line = _ackItem({ author, durationSec: innerMeta.durationSec, transcript });
      // Rank > 1 holds its 👂 (see _armPromotion) instead of posting.
      const delayMs = (echoRank - 1) * echoTimeoutMs;
      if (echoRank > 1) {
        // Without a per-note key, withhold: a missed echo beats a double one.
        if (!debounceKey) { onLog('👂 promotion NOT armed — the arm path needs a per-note debounceKey; withholding'); }
        else {
          _armPromotion(debounceKey, `👂 ${line}`, reply, onLog, delayMs, scheduler, echoRank, checkCovered, transcript);
          onLog(`👂 promotion armed (rank ${echoRank}, +${Math.round(delayMs / 1000)}s, re-checks coverage at fire) for ${debounceKey}`);
        }
      } else if (debounceKey && postsBackDelayMs > 0) {
        _queueAck(debounceKey, line, reply, onLog, postsBackDelayMs, scheduler);
        onLog(`👂 ack queued (debounced ${Math.round(postsBackDelayMs / 1000)}s, ${_pendingAcks.get(debounceKey)?.items.length ?? 1} pending) for ${debounceKey}`);
      } else {
        try { await reply(`👂 ${line}`); }
        catch (e) { onLog(`👂 ack failed: ${e?.message ?? e}`); }
      }
    }
  } else if (!postsBack) {
    onLog(`👂 ack withheld — transcription posts_back disabled for this room`);
  }
  return transcript;
}

export const AUDIO_HASH_LEN = 8;   // hex chars of the audio's sha256, in the marker and the saved file's name
/**
 * The body the model reads: "(voice transcription, 8s, audio 11bc8d49) <transcript>". Duration and
 * hash are omitted when unknown. The hash (of the audio bytes) lets a node sharing this folder
 * find this note's transcription (transcription-pipeline `synced`).
 */
export function voiceTranscriptBody(transcript, { durationSec, audioHash } = {}) {
  const t = String(transcript ?? '');
  const dur = (Number.isFinite(durationSec) && durationSec > 0) ? `, ${Math.round(durationSec)}s` : '';
  const hash = /^[0-9a-f]{8,}$/i.test(String(audioHash ?? '')) ? `, audio ${String(audioHash).slice(0, AUDIO_HASH_LEN).toLowerCase()}` : '';
  return `(voice transcription${dur}${hash}) ${t}`;
}
// Reader of that marker.
export const VOICE_MARK = /^\(voice transcription(?:,[^)]*)?\)\s*/;
// Same, capturing [1] the duration in seconds and [2] the audio hash.
export const VOICE_FACTS = /^\(voice transcription(?:, (\d+)s)?(?:, audio ([0-9a-f]{8}))?\)\s*/;

// A voice note is two lines: its arrival, recorded at once, then the transcription or failure
// answering it (`[re #id]`).
export function voiceArrivalBody({ durationSec } = {}) {
  const dur = (Number.isFinite(durationSec) && durationSec > 0) ? `, ${Math.round(durationSec)}s` : '';
  return `(voice note${dur} — being transcribed…)`;
}
export const UNREACHABLE = 'transcriber unreachable';   // the failure reason that is tried again (late-transcripts)
export function voiceFailedBody(reason) {
  return `(voice note not transcribed: ${String(reason ?? '').replace(/\s+/g, ' ').trim() || 'unknown'})`;
}
export const VOICE_ARRIVAL_MARK = /^\(voice note(?:, \d+s)? — being transcribed…\)$/;
export const VOICE_FAILED_MARK = /^\(voice note not transcribed: /;
