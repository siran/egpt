// forward.js — messages sent on to other chats: each one a message of its own, in chat order, through uploads.js's send. A
// file is read and sent before the next is read. The job is the page's, not the view's: it goes on if the chat is left.
import { request, newId, MAX_FILE_BYTES } from './api.js';
import { isAudio, size, showError } from './dom.js';
import { doorOf } from './chats.js';
import { isPhoto, photoQuality } from './photo.js';
import { t } from './i18n.js';
import * as uploads from './uploads.js';

// The phone's copy of a message's file, when it is the file the message has (a resized one may be of another type).
const copyOf = (chatId, m) => { const here = m.file && uploads.local(chatId, m.id); return here?.file && here.mime === m.file.mime ? here : null; };
const named = (m) => m.file?.name ?? String(m.text ?? '').trim().split('\n')[0].slice(0, 40);

// Why a message cannot go now, or null.
function whyNot(chatId, m) {
  if (m.done === false) return t('{name}: still being written', { name: named(m) || '…' });
  if (!m.file) return m.text ? null : t('A message with nothing to forward');
  const here = copyOf(chatId, m);
  if (!here && m.file.failed) return t('{name}: could not be saved', { name: m.file.name });
  if (!here && m.file.ready === false) return t('{name}: not saved yet', { name: m.file.name });
  if (m.file.size > MAX_FILE_BYTES) return t('{name} is {size}; the server takes up to {max}', { name: m.file.name, size: size(m.file.size), max: size(MAX_FILE_BYTES) });
  return null;
}
// What of `messages` goes, and why each of the others does not.
export function plan(chatId, messages) {
  const go = [], left = [];
  for (const m of messages) { const why = whyNot(chatId, m); if (why) left.push(why); else go.push(m); }
  return { go, left };
}

// What goes for one message: a text as it is; a file with its caption (a transcript is not one), unshrunk.
async function partOf(chatId, m) {
  if (!m.file) return { text: m.text };
  const { id, name, mime } = m.file;
  const blob = copyOf(chatId, m)?.file ?? await (await request(`files/${encodeURIComponent(id)}`)).blob();
  const file = new File([blob], name, { type: mime || blob.type });
  return { file, text: m.transcript ? '' : m.text ?? '',
    voice: isAudio(m.file) && (!!m.transcript || /^voice-\d+\./.test(name)),
    document: photoQuality() === 'original' && isPhoto(file.type) };
}

// Resolves once an item is sent, or will not go by itself now: 'sent' | 'queued' | 'failed'.
function outcome(item) {
  return new Promise((resolve) => {
    let off = null;
    const done = (how) => { off?.(); resolve(how); };
    const look = (kind) => {
      if (kind === 'sent') done('sent');
      else if (kind === 'gone' || item.state === 'failed') done('failed');
      else if (item.state === 'waiting' || item.state === 'held' || uploads.outbox(item.chatId).some((x) => x.n < item.n && x.state === 'waiting')) done('queued');
    };
    off = uploads.watch(item.chatId, (kind, x) => look(x === item ? kind : 'change'));
    look('change');
  });
}

// chats: the picker's rows. opened(ids): their chats' ids, once known. → { sent, queued, failed, unread: [names] }, the
// first three counting a message to a chat.
export async function forward({ from, messages, chats, opened }) {
  const ids = [], tally = { sent: 0, queued: 0, failed: 0, unread: [] }, going = [];
  for (const i of chats) {
    try { ids.push(i.chat ?? decodeURIComponent((await doorOf(i)).slice('#/chat/'.length))); }
    catch (e) { showError(e); tally.failed += messages.length; }
  }
  opened?.(ids);
  for (const m of ids.length ? messages : []) {
    let part;
    try { part = await partOf(from, m); }
    catch (e) { tally.unread.push(named(m)); console.warn(`not forwarded: ${named(m)}: ${e?.message ?? e}`); continue; }
    const made = ids.map((chatId) => outcome(uploads.add(chatId, { ...part, id: newId() })));
    going.push(...made);
    if (part.file) await Promise.all(made);
  }
  for (const how of await Promise.all(going)) tally[how]++;
  return tally;
}
