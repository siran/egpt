// The reactions this bridge itself placed or took off, each expected back once as an echo.
// The ear account IS the operator's, so the echo looks like a person's reaction; only this
// memory (exact chat, message, emoji, add/remove) tells it apart. One entry is spent per echo.
import { shortChatId } from './chat-id.mjs';

const TTL_MS = 60_000;
const CAP = 500;
const keyOf = (chatId, msgId, emoji, remove) =>
  [shortChatId(chatId), String(msgId), String(emoji).replace(/\uFE0F/g, ''), remove ? 'remove' : 'add'].join('\u0000');

// ttlMs and cap are a number or a function returning one (read on each note, so a config edit applies live); a value that is not
// a positive number falls back to the default.
const positive = (v, fallback) => { const n = Number(typeof v === 'function' ? v() : v); return Number.isFinite(n) && n > 0 ? n : fallback; };

export function createOwnPlacements({ now = Date.now, ttlMs = TTL_MS, cap = CAP } = {}) {
  const seen = new Map();   // key -> expiry; a repeat placement just renews it
  const live = (at) => at > now();
  return {
    note(chatId, msgId, emoji, remove = false) {
      const k = keyOf(chatId, msgId, emoji, remove);
      seen.delete(k);
      seen.set(k, now() + positive(ttlMs, TTL_MS));
      const max = positive(cap, CAP);
      while (seen.size > max) seen.delete(seen.keys().next().value);
    },
    // Spends one entry: true when an unexpired placement matches.
    take(chatId, msgId, emoji, remove = false) {
      const k = keyOf(chatId, msgId, emoji, remove);
      const at = seen.get(k);
      seen.delete(k);
      return at != null && live(at);
    },
    // A placement that failed never happens, so its echo must not be expected.
    forget(chatId, msgId, emoji, remove = false) { seen.delete(keyOf(chatId, msgId, emoji, remove)); },
  };
}
