// Stable @waN <-> chat-jid bindings: a chat keeps its number for the daemon session however the
// list is reordered, so @wa1 cannot silently retarget. New chats take the next index; bindings
// are in memory only.

const _byJid = new Map();   // chat jid → stableIdx (1-based)
let   _nextIdx = 1;

// The 1-based index for `jid`, assigned on first use.
export function assignWaIndex(jid) {
  if (!jid) return null;
  const existing = _byJid.get(jid);
  if (existing != null) return existing;
  const idx = _nextIdx++;
  _byJid.set(jid, idx);
  return idx;
}

// Lookup without assigning.
export function getWaIndex(jid) {
  return _byJid.get(jid) ?? null;
}

// idx -> jid, or null.
export function getJidByWaIndex(idx) {
  for (const [jid, i] of _byJid) if (i === idx) return jid;
  return null;
}

// A chat list in any order -> a sparse array where out[idx - 1] is the chat (what @waN reads).
// Assigns indices to new jids.
export function waListToStableCache(chats) {
  const out = [];
  if (!Array.isArray(chats)) return out;
  for (const c of chats) {
    if (!c?.jid) continue;
    const idx = assignWaIndex(c.jid);
    out[idx - 1] = c;
  }
  return out;
}
