// limb-intake.mjs — inbound handling shared by the Beeper and Telegram limbs: the voice note
// (transcription, 🎧, 👂 echo, its two lines) and the bare-name readback (contract 8.4). Log lines
// carry no limb prefix: the caller's onLog adds it.
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcribeVoiceNote, voiceTranscriptBody, voiceArrivalBody, voiceFailedBody, VOICE_ARRIVAL_MARK, VOICE_FAILED_MARK, ECHO_MARKER } from '../incoming-media.mjs';
import { bodyForMessageId } from '../transcript-log.mjs';
import { MEDIA_LINE } from '../media-kind.mjs';
import { sha256Hex } from '../tools/decode-once.mjs';
import { cleanForSpeech } from '../speech-clean.mjs';
import { relMediaPath } from '../media-path.mjs';
import { transcriptFile } from '../room-core.mjs';

// The "I am listening" mark, distinct from the 👂 echo (ECHO_MARKER). Placed and removed by the
// bridge; a model can do neither.
export const LISTENING_REACTION = '🎧';

// A note is transcribed once, on arrival; a reply reads that text from the transcript by id.
const _VOICE_MARK = /^\(voice transcription(?:,[^)]*)?\)\s*/;
// A saved-media announcement line, which must never be synthesized as prose.
const _MEDIA_MARK = MEDIA_LINE;
// What the arrival path writes when a note produced no transcript; readBack must recognise these
// so it never reads them aloud. The failed one is only read, from history.
export const VOICE_NOTE_PLACEHOLDER = '[voice note]';
const VOICE_NOTE_FAILED_PLACEHOLDER = '[voice note — transcription failed]';
const _isVoicePlaceholder = (body) => {
  const t = String(body ?? '').trim();
  return t === VOICE_NOTE_PLACEHOLDER || t === VOICE_NOTE_FAILED_PLACEHOLDER || VOICE_ARRIVAL_MARK.test(t) || VOICE_FAILED_MARK.test(t);
};

export function transcriptionForNoteId(doc, noteId) {
  const body = bodyForMessageId(doc, noteId);
  const vm = body?.match(_VOICE_MARK);
  if (!vm) return null;                                      // no entry, or not a voice note
  return body.slice(vm[0].length).trim() || null;
}

/**
 * A voice note whose file is local (`path`). Returns { text, pending, listening }: its arrival line
 * (or the placeholder when transcription is off), a promise of { body, caption } (null when off),
 * and whether a 🎧 may be up.
 * From the limb: svc (this chat's transcription verdict), echoPlan (audioHash → { rank }),
 * ownEcho(audioHash) (our own voice reply re-entered), reply (the 👂 send), checkCovered,
 * outboundFor, serial (the whisper slot). `roomDirOf(chatId, { chatName })`: the chat's folder, for
 * the `synced` rung. `onlyHere`: no other node gets the note, so 🎧 goes on at arrival.
 * `backlog`: never transcribed.
 */
export async function startVoiceNote({
  path, chatId, title, msgId, tsMs, durationSec, author, muted = false, operatorSent = () => false, backlog = false,
  svc, echoPlan, ownEcho = () => false, echoMaxAgeMs, echoTimeoutMs, postsBackDelayMs, audioCfg, roomDirOf = null,
  transcribe, outboundFor, reply, checkCovered, scheduler, serial = (k, fn) => fn(), onLog = () => {}, onlyHere = false,
}) {
  if (backlog) { onLog(`backlog voice note [${title}] #${msgId ?? '?'} — saved, not transcribed`); return { text: voiceFailedBody('backlog'), pending: null, listening: false }; }
  const vmeta = {};
  // Age is the note's own timestamp, not bridge start; none = echo.
  const tooOldForEcho = echoMaxAgeMs > 0 && tsMs != null && (Date.now() - tsMs) > echoMaxAgeMs;
  if (tooOldForEcho) onLog(`echo suppressed - note older than bound [${title}] (${new Date(tsMs).toISOString()}, bound ${echoMaxAgeMs}ms)`);
  // The rank is keyed on the sha256 of the audio bytes, identical on co-account nodes, so both
  // order alike and only one posts. Unreadable audio = rank 0: a node-local key would double 👂.
  let audioHash = null;
  try { audioHash = sha256Hex(await readFile(path)); }
  catch (e) { onLog(`👂 NOT echoed [${title}] — the note's audio is unreadable, so this node cannot compute the co-account-stable echo key, and echoing on a node-local one double-👂s. Still transcribed + logged; a peer that can read the audio echoes it (${e?.message ?? e})`); }
  // Our own .ogg re-entering on a single-account install is rank 0.
  const ownVoiceEcho = audioHash != null && ownEcho(audioHash);
  const plan = (audioHash == null || ownVoiceEcho) ? { rank: 0, winner: false } : echoPlan(audioHash);
  const echoOn = plan.rank >= 1 && !tooOldForEcho;
  // 🎧 goes on when this node starts decoding (transcription-pipeline.mjs `walk`) and off when the
  // decode ends, a throw included.
  const listening = async () => {
    const out = outboundFor?.(chatId);
    if (!out) return null;
    let key = null;
    const keyOf = () => (key ??= out.keyOf(msgId, 'listening')());   // read once, for both halves
    if (!(await out.react(msgId, LISTENING_REACTION, keyOf, 'listening', { temporary: true }))) return null;
    return () => out.react(msgId, LISTENING_REACTION, keyOf, 'listening', { remove: true });
  };
  // listening_reaction: true, or 'operator' (only for the operator's notes).
  const listens = svc.listeningReaction === true || (svc.listeningReaction === 'operator' && !!operatorSent());
  // For the `synced` rung.
  const syncedDir = roomDirOf ? await Promise.resolve(roomDirOf(chatId, { chatName: title })).catch(() => null) : null;
  const mark = svc.enabled && onlyHere && listens ? listening().catch((e) => { onLog(`🎧 #${msgId}: ${e?.message ?? e}`); return null; }) : null;
  const transcription = serial('whisper', () => transcribeVoiceNote({
    localPath: path, audioCfg: syncedDir ? { ...audioCfg, synced_dir: syncedDir, synced_chat: chatId } : audioCfg,
    transcribe: (p, c, l, m) => transcribe(p, c, l, m, listens && !onlyHere ? listening : null),
    reply,
    enabled: svc.enabled,
    // Rank > 1 waits for higher ranks; rank 0 or too old never posts.
    postsBack: echoOn ? svc.postsBack : false,
    echoRank: plan.rank,
    echoTimeoutMs,
    checkCovered,
    scheduler,
    muted,
    author,
    // One delayed 👂 per note, replying to itself.
    debounceKey: `${chatId}:${msgId}`,
    // The chat's delay, else the node's.
    postsBackDelayMs: svc.postsBackDelayMs ?? postsBackDelayMs,
    onLog,
    meta: vmeta,
  }));
  if (mark) { const off = async () => { try { await (await mark)?.(); } catch (e) { onLog(`🎧 off #${msgId}: ${e?.message ?? e}`); } }; transcription.then(off, off); }
  // Two lines: the arrival now, the transcript or the failure later.
  if (!svc.enabled) { await transcription; return { text: VOICE_NOTE_PLACEHOLDER, pending: null, listening: listens }; }
  const pending = transcription.catch((e) => { vmeta.error ??= String(e?.message ?? e); return null; }).then((transcript) => {
    if (!transcript) return { body: voiceFailedBody(vmeta.error ?? 'no transcript'), caption: null };
    onLog(`voice transcribed [${chatId}] → ${JSON.stringify(transcript.slice(0, 80))}`);
    // The body is marked as audio; the bare transcript still feeds the 👂 and the media caption.
    return { body: voiceTranscriptBody(transcript, { durationSec: vmeta.durationSec, audioHash }), caption: transcript };
  });
  return { text: voiceArrivalBody({ durationSec }), pending, listening: listens };
}

/**
 * A reply whose whole text is a local being's token, from the owner: to a voice note posts its 👂
 * transcript (from transcript.md); to a text, with a voice service, the 🔊 reading; to a media
 * announcement, a describe turn. The first two wake nobody and leave the trigger untouched.
 * Returns { done: true } when the reply replaced the turn, else { text } (maybe rewritten).
 * `quoted()`: the quoted text when transcript.md has none. `send` returns { confirmedId }.
 */
export async function readBack({
  text, replyToId, replyToDisplayId = null, ownerSent, replyWake, readTranscript, chatId, title, network, msgId,
  quoted = () => null, send, sendMedia, editMessage, synthesize = null, voice = null, onLog = () => {},
}) {
  const bareReply = (text || '').trim().toLowerCase();
  // `@e` or bare `e`. `replyWake`, not wakeWords: a fallback token is the router's to judge.
  const isReplyWakeWord = (w) => bareReply === `@${String(w).toLowerCase()}` || bareReply === String(w).toLowerCase();
  if (!(replyToId && ownerSent() && replyWake.some(isReplyWakeWord))) return { text };
  const doc = await readTranscript(chatId, { chatName: title, network });
  const t = transcriptionForNoteId(doc, [replyToDisplayId, replyToId]);
  if (t) {
    const sent = await send(chatId, `${ECHO_MARKER} ${t}`, { replyToMessageID: replyToId });
    const confirmedId = sent ? await sent.confirmedId : null;
    if (confirmedId) {
      onLog(`👂 transcript sent [${title}] ↩${replyToId} (reused from ${transcriptFile()}; trigger #${msgId} untouched)`);
      return { done: true };   // replaces the @e→E routing for this message
    }
    onLog(`👂 transcript send FAILED to confirm [${title}] #${msgId} ↩${replyToId} — falling through to @e→E`);
    return { text };
  }
  // Else read the quoted text aloud, never a voice entry or placeholder. The '🔊 reading…' ack is
  // edited, never deleted. E's own lines carry no id in transcript.md, so `quoted()` supplies them.
  const quotedText = bodyForMessageId(doc, [replyToDisplayId, replyToId]) ?? quoted() ?? null;
  if (quotedText && _MEDIA_MARK.test(quotedText)) {
    // Never synthesized: a describe turn instead, with the token kept at the head for the router.
    text = `${(text || '').trim()} Describe what you see in the message you're replying to.`;
    onLog(`👁 quoted media announcement ↩${replyToId} [${title}] — falling through to @e→E with a describe instruction`);
  } else if (quotedText && !_VOICE_MARK.test(quotedText) && !_isVoicePlaceholder(quotedText) && synthesize && voice) {
    const ack = await send(chatId, '🔊 reading…', { replyToMessageID: replyToId });
    const ackId = ack ? await ack.confirmedId : null;
    if (ackId) {
      let audio = null;
      try { audio = await synthesize(cleanForSpeech(quotedText), voice, onLog); }
      catch (e) { onLog(`🔊 synthesize threw ↩${replyToId} [${title}] — ${e?.message ?? e}`); }
      if (audio) {
        const tmpPath = join(tmpdir(), `egpt-voice-quote-${randomBytes(8).toString('hex')}.ogg`);
        let sent = false;
        try {
          await writeFile(tmpPath, audio);
          sent = !!(await sendMedia(chatId, tmpPath, { replyTo: replyToId }));
        } catch (e) { onLog(`🔊 media send failed ↩${replyToId} [${title}] — ${e?.message ?? e}`); }
        finally { try { await unlink(tmpPath); } catch { /* ignore */ } }
        if (sent) {
          await editMessage(chatId, ackId, '🔊');
          onLog(`🔊 quoted text synthesized + sent [${title}] #${msgId} ↩${replyToId} (ack edited; trigger untouched)`);
          return { done: true };
        }
        await editMessage(chatId, ackId, '🔊 could not read it aloud');
        onLog(`🔊 quoted-text audio send FAILED ↩${replyToId} [${title}] — ack edited to say so, falling through to @e→E`);
      } else {
        await editMessage(chatId, ackId, '🔊 could not read it aloud');
        onLog(`🔊 quoted-text synthesis declined/failed ↩${replyToId} [${title}] — ack edited to say so, falling through to @e→E`);
      }
    } else {
      onLog(`🔊 ack send FAILED to confirm ↩${replyToId} [${title}] — falling through to @e→E`);
    }
  }
  // Nothing to reuse or read: a normal turn.
  onLog(VOICE_ARRIVAL_MARK.test(String(quotedText ?? '').trim())
    ? `👂 ↩${replyToId} is still being transcribed [${title}] — falling through to @e→E`
    : `👂 no voice-transcript entry for ↩${replyToId} [${title}] — falling through to @e→E`);
  return { text };
}

// onMedia's answer as one saved entry: a path, or for a video { savedPath, framePaths, transcript }.
export function savedEntry(r, { kind, localPath, fileName = null, inText = false }) {
  const savedPath = (r && typeof r === 'object') ? r.savedPath : r;
  const framePaths = (r && typeof r === 'object' && Array.isArray(r.framePaths)) ? r.framePaths : [];
  const transcript = (r && typeof r === 'object') ? (r.transcript ?? null) : null;
  return { kind, savedPath: savedPath ?? localPath, fileName, inText, framePaths, transcript };
}

// Announces saved non-voice media to the model, by path relative to the conversation folder, never
// the absolute host path.
export function withMediaLines(body, saved) {
  const lines = saved
    // All but the voice note already in `text`; an audio file or a backlog note is announced.
    .filter((m) => m.savedPath && !m.inText)
    .map((m) => {
      let line = `(${m.kind}${m.fileName ? ` ${m.fileName}` : ''}) [saved: ${relMediaPath(m.savedPath)}]`;
      // A video comes with keyframes and a transcript.
      if (m.kind === 'video') {
        if (Array.isArray(m.framePaths) && m.framePaths.length) line += `\nframes (Read these): ${m.framePaths.map(relMediaPath).join('  ')}`;
        if (m.transcript) line += `\n(video transcription) ${m.transcript}`;
      }
      return line;
    });
  return lines.length ? [body, ...lines].filter(Boolean).join('\n') : body;
}
