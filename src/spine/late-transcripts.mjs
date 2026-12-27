// late-transcripts.mjs — a node with a `synced` transcription rung (src/transcription-pipeline.mjs) records, later, the
// text the other node wrote after the rung stopped waiting, or for a note this node only saved (backlog). By code alone:
// each hour it takes the voice notes of the last WINDOW_DAYS its transcripts record without a text
// (transcript-log untranscribedNotes), hashes each one's saved audio, finds that hash in the other node's transcripts of
// the same chat, and hands the text to the spine as the note's outcome line, marked `absent`: recorded, and nothing
// else (spine classify). Once a day, after a sweep, the ones still without a text are reported (boot: log_to_group).
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../tools/decode-once.mjs';
import { voiceTranscriptBody } from '../incoming-media.mjs';
import { untranscribedNotes, voiceTranscriptionForAudio } from '../transcript-log.mjs';
import { mediaIndexName } from '../media-save.mjs';
import { mediaIndexFile } from '../room-core.mjs';
import { stampOf, isDisplayId } from '../msg-id.mjs';

export const WINDOW_DAYS = 7;
const SWEEP_EVERY_MS = 3_600_000;
const FIRST_SWEEP_MS = 5 * 60_000;   // after start: the last spine's pending notes and Syncthing go first
const REPORT_FROM = '0900';          // the day's first sweep at or after this, in the node's zone

export function createLateTranscripts({
  nodes,                          // the nodes whose transcriptions this one reads (its `synced` rungs' `from`)
  chats,                          // async () -> [{ surface, chatId, chatName, path }]: path = this node's live transcript of it
  transcriptsOf,                  // (dir, chatId, node) -> that node's transcripts of the chat (conversations-state createTranscriptsOf)
  asked = null,                   // this node's requests (transcribe-requests) where a `synced` rung asks: a late answer counts too
  platformIdOf = () => null,      // (chatId, shown id) -> the platform id media/index names a file by
  pending = () => false,          // (chatId, shown id) -> its outcome is still coming
  deliver,                        // (body, from) -> the spine's handleInbound
  report = async () => {},        // ({ count, chats }) -> the daily line
  statePath,                      // state/late-transcripts.json: the last day reported
  timeZone = null,
  now = () => Date.now(),
  onLog = () => {},
}) {
  let nextAt = now() + FIRST_SWEEP_MS, run = null;

  async function audioHash(dir, chatId, note) {
    const name = note.saved ?? mediaIndexName(await readFile(join(dir, 'media', mediaIndexFile()), 'utf8').catch(() => ''), platformIdOf(chatId, note.id) ?? note.id, ['audio', 'voice']);
    return name ? readFile(join(dir, 'media', name)).then(sha256Hex, () => null) : null;
  }

  // One chat's notes without a text: the found ones recorded → how many are left.
  async function sweepChat({ surface, chatId, chatName, path }, { since, recent }) {
    const at = await stat(path).then((s) => s.mtimeMs, () => 0);
    if (at < since) return 0;
    const notes = untranscribedNotes(await readFile(path, 'utf8'), { at, timeZone }).filter((n) => recent(n) && !pending(chatId, n.id));
    if (!notes.length) return 0;
    const dir = dirname(path), theirs = [];
    for (const node of nodes) for (const f of await transcriptsOf(dir, chatId, node)) theirs.push(await readFile(f, 'utf8').catch(() => ''));
    let left = 0;
    for (const n of notes) {
      const hash = theirs.length || asked ? await audioHash(dir, chatId, n) : null;
      let hit = hash && theirs.map((t) => voiceTranscriptionForAudio(t, hash)).find(Boolean);
      for (const node of hash && asked && !hit ? nodes : []) {
        const a = await asked.answer(node, hash);
        if (a?.transcript) { hit = { text: a.transcript, durationSec: a.durationSec }; break; }
      }
      if (!hit) { left++; continue; }
      await deliver(voiceTranscriptBody(hit.text, { durationSec: hit.durationSec, audioHash: hash }), {
        chatId, chatName, network: surface, senderName: n.sender, msgKey: platformIdOf(chatId, n.id) ?? n.id, displayId: n.id,
        voiceLine: 'outcome', isTranscriptFromVoice: true, absent: true,
      });
      if (asked) for (const node of nodes) await asked.drop(node, hash);
      onLog(`#${n.id} in ${chatName}: late transcription recorded`);
    }
    return left;
  }

  async function sweep() {
    const since = now() - WINDOW_DAYS * 86_400_000, left = [], seen = new Set();
    // The shown id says a note's day (mmdd-…); a line's own day is worked back and wrong after a quiet gap (transcript-log).
    const days = new Set(Array.from({ length: WINDOW_DAYS + 1 }, (_, i) => stampOf(now() - i * 86_400_000, timeZone).slice(0, 4)));
    const recent = (n) => (isDisplayId(n.id) ? days.has(n.id.slice(0, 4)) : n.ts >= since);
    if (asked) for (const node of nodes) await asked.expire(node);
    for (const c of await chats()) {
      if (!c.path || seen.has(c.path)) continue;
      seen.add(c.path);
      try { const n = await sweepChat(c, { since, recent }); if (n) left.push({ name: c.chatName, count: n }); }
      catch (e) { onLog(`${c.chatName}: ${e?.message ?? e}`); }
    }
    const stamp = stampOf(now(), timeZone), day = stamp.slice(0, 4);
    if (stamp.slice(5, 9) < REPORT_FROM) return;
    const last = await readFile(statePath, 'utf8').then((t) => JSON.parse(t).reported, () => null);
    if (last === day) return;
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, `${JSON.stringify({ reported: day })}\n`, 'utf8');
    if (left.length) await report({ count: left.reduce((n, c) => n + c.count, 0), chats: left.map((c) => (c.count > 1 ? `${c.name} (${c.count})` : c.name)).join(', ') });
  }

  // The spine's tick. → the sweep in progress, if any.
  function tick() {
    if (!run && now() >= nextAt) {
      nextAt = now() + SWEEP_EVERY_MS;
      run = sweep().catch((e) => onLog(`sweep failed: ${e?.message ?? e}`)).finally(() => { run = null; });
    }
    return run;
  }
  return { tick };
}
