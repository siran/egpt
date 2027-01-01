// The several files of one Send, as one turn. A door batch is announced upload by upload (expect); an album says so
// on each line (ev.album). add() is given every recorded line; the batch's first waking turn waits on `ready`.
import { MEDIA_LINE } from '../media-kind.mjs';

export const BATCH_IDLE_MS = 15_000;    // door: since the last upload or line, no upload in progress
export const ALBUM_IDLE_MS = 5_000;     // album: since its last line (no count is known)
export const BATCH_MAX_MS = 180_000;    // from the batch's start, whatever happens

const hasMedia = (body) => String(body ?? '').split('\n').some((l) => MEDIA_LINE.test(l.trim()));
// The operator's own line: typed by them on the account, or posted for them from the app.
const operators = (ev) => ev.viaApp === true || (ev.isSender === true && ev.fromNode == null);

export function createBatches({ setTimeout: set = (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: clear = (t) => globalThis.clearTimeout(t), idleMs = BATCH_IDLE_MS, albumIdleMs = ALBUM_IDLE_MS, maxMs = BATCH_MAX_MS } = {}) {
  const open = new Map();   // key -> batch
  const after = (fn, ms) => { const t = set(fn, ms); t?.unref?.(); return t; };

  function end(b) {
    if (open.get(b.key) !== b) return;
    open.delete(b.key);
    clear(b.idle); clear(b.max);
    b.resolve();
  }
  function rest(b) {
    clear(b.idle);
    if (b.count != null && b.lines.length >= b.count - b.failed) return end(b);
    if (!b.busy) b.idle = after(() => end(b), b.count != null ? idleMs : albumIdleMs);
  }
  function batch(key, chatId, count) {
    let b = open.get(key);
    if (b) return b;
    b = { key, chatId, count, busy: 0, failed: 0, lines: [], held: new Set(), idle: null };
    b.ready = new Promise((r) => { b.resolve = r; });
    b.max = after(() => end(b), maxMs);
    open.set(key, b);
    return b;
  }

  return {
    // One file of a door batch is on its way: { done(posted) } once it is in the chat, or is not.
    expect(chatId, { id, count }) {
      const b = batch(`${chatId} door ${id}`, chatId, count);
      b.busy++;
      clear(b.idle);
      return { done(posted) { b.busy--; if (!posted) b.failed++; if (open.get(b.key) === b) rest(b); } };
    },
    // A recorded line: sets ev.batch when it is part of one.
    add(ev) {
      let b = null;
      if (ev.album != null) b = batch(`${ev.chatId} album ${ev.senderId} ${ev.album}`, ev.chatId, null);
      else if (operators(ev) && hasMedia(ev.body)) b = [...open.values()].find((x) => x.count != null && x.chatId === ev.chatId) ?? null;
      if (!b) return;
      ev.batch = b;
      b.lines.push(ev);
      // Telegram saves an album's files side by side, so they can arrive out of order.
      if (b.count == null && b.lines.every((l) => Number.isFinite(Number(l.msgId)))) b.lines.sort((x, y) => x.msgId - y.msgId);
      rest(b);
    },
    // The node is stopping: no waiting turn is started.
    stop() { for (const b of open.values()) { clear(b.idle); clear(b.max); } open.clear(); },
  };
}
