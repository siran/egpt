// late-transcripts.mjs — texts that come after a voice note's outcome, recorded by code alone as the outcome, marked
// `absent` (recorded, nothing else).
// A note whose transcriber could not be reached is decoded again: after 1, 5 and 30 minutes, then hourly for a day.
// A node with a `synced` transcription rung also records the text another node wrote after the rung stopped waiting,
// or for a note this node only saved (backlog): hourly, it matches the hash of each recent untranscribed note's saved
// audio against the other node's transcripts of the chat, and once a day reports the ones still without.
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../tools/decode-once.mjs';
import { replaceFile } from '../tools/replace-file.mjs';
import { voiceTranscriptBody, voiceFailedBody, transcribeVoiceNote, UNREACHABLE } from '../incoming-media.mjs';
import { untranscribedNotes, voiceTranscriptionForAudio } from '../transcript-log.mjs';
import { mediaIndexName } from '../media-save.mjs';
import { mediaIndexFile } from '../room-core.mjs';
import { stampOf, isDisplayId } from '../msg-id.mjs';

export const WINDOW_DAYS = 7;
export const RETRY_AT_MS = [60_000, 300_000, 1_800_000];   // after the failure; then every RETRY_THEN_MS
export const RETRY_THEN_MS = 3_600_000, RETRY_FOR_MS = 86_400_000;
const SWEEP_EVERY_MS = 3_600_000;
const FIRST_SWEEP_MS = 5 * 60_000;   // after start: the last spine's pending notes and Syncthing go first
const REPORT_FROM = '0900';          // the day's first sweep at or after this, in the node's zone

export function createLateTranscripts({
  nodes = [],                     // the nodes whose transcriptions this one reads (its `synced` rungs' `from`); none: no sweep
  transcribe = null,              // the node's transcriber; null: nothing is tried again
  audioCfg = {},
  transcriptOf,                   // async (surface, chatId) -> this node's live transcript of the chat, or null
  chats,                          // async () -> [{ surface, chatId, chatName, path }]: path = this node's live transcript of it
  transcriptsOf,                  // (dir, chatId, node) -> that node's transcripts of the chat (conversations-state createTranscriptsOf)
  asked = null,                   // this node's requests (transcribe-requests) where a `synced` rung asks: a late answer counts too
  platformIdOf = () => null,      // (chatId, shown id) -> the platform id media/index names a file by
  pending = () => false,          // (chatId, shown id) -> its outcome is still coming
  deliver,                        // (body, from) -> the spine's handleInbound
  report = async () => {},        // ({ count, chats }) -> the daily line
  statePath,                      // state/late-transcripts.json: the last day reported, the notes to try again
  timeZone = null,
  now = () => Date.now(),
  onLog = () => {},
}) {
  let nextAt = now() + FIRST_SWEEP_MS, run = null;

  let state = null, writing = Promise.resolve();
  const load = () => state ??= readFile(statePath, 'utf8').then(JSON.parse).catch(() => null)
    .then((s) => ({ reported: s?.reported ?? null, retry: Array.isArray(s?.retry) ? s.retry : [] }));
  const save = (s) => writing = writing.then(async () => {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(`${statePath}.tmp`, `${JSON.stringify(s)}\n`, 'utf8');
    await replaceFile(`${statePath}.tmp`, statePath);
  }).catch((e) => onLog(`state not saved: ${e?.message ?? e}`));

  // The spine's ingestion point: an outcome line that says the transcriber was unreachable is queued.
  async function noteVoice(ev) {
    if (!transcribe || ev?.voiceLine !== 'outcome' || !String(ev.body ?? '').startsWith(voiceFailedBody(UNREACHABLE))) return;
    const id = String(ev.displayId ?? ev.msgId), since = now();
    const s = await load();
    if (s.retry.some((r) => r.chatId === ev.chatId && r.id === id)) return;
    s.retry.push({ surface: ev.surface, chatId: ev.chatId, chatName: ev.chatName ?? null, id, since, tries: 0, at: since + RETRY_AT_MS[0] });
    await save(s);
  }

  async function audioFile(dir, chatId, note) {
    const name = note.saved ?? mediaIndexName(await readFile(join(dir, 'media', mediaIndexFile()), 'utf8').catch(() => ''), platformIdOf(chatId, note.id) ?? note.id, ['audio', 'voice']);
    return name ? join(dir, 'media', name) : null;
  }
  const hashOf = (file) => (file ? readFile(file).then(sha256Hex, () => null) : null);

  async function record({ surface, chatId, chatName }, note, { text, durationSec }, hash) {
    await deliver(voiceTranscriptBody(text, { durationSec, audioHash: hash }), {
      chatId, chatName, network: surface, senderName: note.sender, msgKey: platformIdOf(chatId, note.id) ?? note.id, displayId: note.id,
      voiceLine: 'outcome', isTranscriptFromVoice: true, absent: true,
    });
    onLog(`#${note.id} in ${chatName}: late transcription recorded`);
  }

  // → true: still unreachable.
  async function tryAgain(r) {
    const path = await transcriptOf(r.surface, r.chatId);
    const at = path ? await stat(path).then((s) => s.mtimeMs, () => null) : null;
    const note = at == null ? null : untranscribedNotes(await readFile(path, 'utf8'), { at, timeZone }).find((n) => n.id === r.id);
    if (!note) return false;
    const file = await audioFile(dirname(path), r.chatId, note);
    if (!file || !await stat(file).catch(() => null)) { onLog(`#${r.id} in ${r.chatName}: its audio is not saved here — not tried again`); return false; }
    const meta = {};
    const text = await transcribeVoiceNote({ localPath: file, audioCfg, transcribe, onLog, meta });
    if (!text) return meta.error === UNREACHABLE;
    await record(r, note, { text, durationSec: meta.durationSec }, await hashOf(file));
    return false;
  }

  async function retryDue() {
    const s = await load();
    for (const r of s.retry.filter((x) => x.at <= now())) {
      let again = true;
      try { again = await tryAgain(r); } catch (e) { onLog(`#${r.id} in ${r.chatName}: ${e?.message ?? e}`); }
      r.tries++;
      r.at = r.tries < RETRY_AT_MS.length ? r.since + RETRY_AT_MS[r.tries] : now() + RETRY_THEN_MS;
      if (!again || now() - r.since >= RETRY_FOR_MS) s.retry.splice(s.retry.indexOf(r), 1);
      if (again && !s.retry.includes(r)) onLog(`#${r.id} in ${r.chatName}: unreachable for a day — left without text`);
      await save(s);
    }
  }

  // One chat's notes without a text: the found ones recorded → how many are left.
  async function sweepChat(chat, { since, recent }) {
    const { chatId, chatName, path } = chat;
    const at = await stat(path).then((s) => s.mtimeMs, () => 0);
    if (at < since) return 0;
    const notes = untranscribedNotes(await readFile(path, 'utf8'), { at, timeZone }).filter((n) => recent(n) && !pending(chatId, n.id));
    if (!notes.length) return 0;
    const dir = dirname(path), theirs = [];
    for (const node of nodes) for (const f of await transcriptsOf(dir, chatId, node)) theirs.push(await readFile(f, 'utf8').catch(() => ''));
    let left = 0;
    for (const n of notes) {
      const hash = theirs.length || asked ? await hashOf(await audioFile(dir, chatId, n)) : null;
      let hit = hash && theirs.map((t) => voiceTranscriptionForAudio(t, hash)).find(Boolean);
      for (const node of hash && asked && !hit ? nodes : []) {
        const a = await asked.answer(node, hash);
        if (a?.transcript) { hit = { text: a.transcript, durationSec: a.durationSec }; break; }
      }
      if (!hit) { left++; continue; }
      await record(chat, n, hit, hash);
      if (asked) for (const node of nodes) await asked.drop(node, hash);
    }
    return left;
  }

  async function sweep() {
    const since = now() - WINDOW_DAYS * 86_400_000, left = [], seen = new Set();
    // A display id (mmdd-…) says the note's day; a line's own day is worked back and wrong after a quiet gap.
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
    const s = await load();
    if (s.reported === day) return;
    s.reported = day;
    await save(s);
    if (left.length) await report({ count: left.reduce((n, c) => n + c.count, 0), chats: left.map((c) => (c.count > 1 ? `${c.name} (${c.count})` : c.name)).join(', ') });
  }

  async function pass() {
    await retryDue();
    if (nodes.length && now() >= nextAt) {
      nextAt = now() + SWEEP_EVERY_MS;
      await sweep();
    }
  }

  // The spine's tick. → the pass in progress.
  function tick() {
    run ??= pass().catch((e) => onLog(`pass failed: ${e?.message ?? e}`)).finally(() => { run = null; });
    return run;
  }
  return { tick, noteVoice };
}
