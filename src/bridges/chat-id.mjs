// chat-id.mjs — short and full Beeper room ids. Inside egpt a chat id is short (no '!' or
// ':beeper.local'); the full Matrix form exists only at the API boundary (beeper.mjs). Only
// ':beeper.local' is stripped: other homeservers keep their full id.
const SUFFIX = ':beeper.local';

// '!xxxx:beeper.local' -> 'xxxx'. Anything else passes through.
export function shortChatId(id) {
  const s = String(id ?? '');
  if (s.startsWith('!') && s.endsWith(SUFFIX)) return s.slice(1, -SUFFIX.length);
  return s;
}

// 'xxxx' -> '!xxxx:beeper.local'. An id already full, on any homeserver, passes through (wrapping it
// again 404s). Never pass a name or slug.
export function fullChatId(id) {
  const s = String(id ?? '');
  if (!s || (s.startsWith('!') && s.slice(1).includes(':'))) return s;
  return `!${s}${SUFFIX}`;
}

// A chat id, not a name: the full '!…' form, or a short Beeper room id (20 letters/digits).
const SHORT_ID = /^[A-Za-z0-9]{20}$/;
export function isChatId(id) {
  const s = String(id ?? '');
  return s.startsWith('!') || SHORT_ID.test(s);
}
