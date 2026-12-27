// media.mjs — the media service: copies an incoming attachment (onMedia(meta), already downloaded by the bridge) into
// the chat's media/ folder with a name and an index line, and returns the path so the bridge can announce it.
// Voice notes are transcribed by the bridge; this only persists files.
import { Room, roomSync } from '../room-core.mjs';
import { surfaceOf } from './identity.mjs';
import { mediaFileName, mediaIndexLine } from '../media-save.mjs';
import { extractKeyframes } from '../video-frames.mjs';
import { transcribeAudioFile } from '../tools/transcribe.mjs';
import { DEFAULT_SERVICE } from '../transcription-service.mjs';
import { copyFile as fsCopyFile, mkdir as fsMkdir, appendFile as fsAppendFile, chmod as fsChmod } from 'node:fs/promises';
import { createReadStream as fsCreateReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export function createMedia({
  contacts, surface = 'whatsapp',   // surface: fallback when a save's meta carries no network
  transcribeCfg = {},                   // whisper-cli profile (ffmpeg_command, command, model_path, language)
  transcribe = transcribeAudioFile,     // (path, cfg, log) -> transcript (reads video audio too)
  resolveTranscriptionService = async () => DEFAULT_SERVICE,   // (chatID) → { enabled, ... }, the per-chat verdict
  extractFrames = extractKeyframes,     // (path, { ffmpeg, outDir, baseName, count, log }) -> [absolute frame paths]
  frameCount = 3,
  io = {}, onLog = () => {},
} = {}) {
  if (typeof contacts?.resolve !== 'function') {
    throw new Error('createMedia: contacts (createContacts) is required');
  }
  const copyFile = io.copyFile ?? fsCopyFile;
  const mkdir = io.mkdir ?? fsMkdir;
  const appendFile = io.appendFile ?? fsAppendFile;
  const chmod = io.chmod ?? fsChmod;
  const createReadStream = io.createReadStream ?? fsCreateReadStream;
  // 8 hex of the bytes' sha256, with sync on: the same file gets the same name on every node.
  const fingerprint = async (path) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex').slice(0, 8);
  };

  return {
    // meta = { chatID, chatName, msgId, senderName, ts, kind, mime, fileName, localPath, caption, isVoiceNote,
    // backlog, ... }. Returns the saved path or null; never throws (media must not block text).
    async save(meta) {
      try {
        if (!meta?.localPath || !meta?.chatID) return null;
        // The same surfaceOf as identity, so media lands beside the chat's transcript and in the brain's cwd.
        const saveSurface = meta.network ? surfaceOf(meta.network) : surface;
        const slug = await contacts.resolve(saveSurface, meta.chatID, { chatName: meta.chatName });
        if (!slug) return null;
        const room = Room.forChat(saveSurface, slug);
        const dir = room.mediaDir;
        await mkdir(dir, { recursive: true });
        const sync = roomSync();
        const name = mediaFileName(sync ? { ...meta, fingerprint: await fingerprint(meta.localPath) } : meta);
        const dest = join(dir, name);
        await copyFile(meta.localPath, dest);
        await chmod(dest, 0o644).catch(() => {});   // Beeper's cache is 0600 and copyFile keeps it; a boxed being must read it
        await appendFile(room.mediaIndexPath, mediaIndexLine({ ...meta, msgId: sync ? meta.msgId : null, savedName: name }), 'utf8');

        // A video also gets keyframes and an audio transcript, since the being has no ffmpeg in its sandbox.
        // Best-effort. A backlog video is only saved.
        if (meta.kind === 'video' && !meta.backlog) {
          const ffmpeg = transcribeCfg?.ffmpeg_command || 'ffmpeg';
          const baseName = name.replace(/\.[^.]+$/, '');
          let framePaths = [];
          try { framePaths = await extractFrames(dest, { ffmpeg, outDir: dir, baseName, count: frameCount, log: (x) => onLog(`video-frames: ${x}`) }); }
          catch (e) { onLog(`video frames ${meta.chatID}: ${e?.message ?? e}`); }
          // Audio is transcribed only where the chat's verdict is enabled; keyframes are not gated.
          let transcript = null;
          try {
            if ((await resolveTranscriptionService(meta.chatID)).enabled) transcript = await transcribe(dest, transcribeCfg, (x) => onLog(`video-transcribe: ${x}`));
            else onLog(`video transcribe ${meta.chatID}: transcription service disabled for this chat — video audio not transcribed`);
          } catch (e) { onLog(`video transcribe ${meta.chatID}: ${e?.message ?? e}`); }
          return { savedPath: dest, framePaths, transcript };
        }
        return dest;
      } catch (e) { onLog(`media save ${meta?.chatID}: ${e?.message ?? e}`); return null; }
    },
  };
}
