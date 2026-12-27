// Filesystem-safe name sanitizers. A leaf (imports nothing) so room-core and conversations-state
// can share it without a cycle.
//
// sanitizeSlug stays close to the real chat name (accents and spaces kept): only what Windows
// forbids goes. Idempotent.

// Longest conversation folder name (an http chatbox title); other surfaces keep 80.
export const SLUG_MAX = 255;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export function sanitizeSlug(s, cap = 80) {
  let out = String(s ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')   // Windows-illegal + control → space
    .replace(/\s+/g, ' ')                       // collapse whitespace runs
    .replace(/^[.\s]+|[.\s]+$/g, '')            // no leading/trailing dot or space
    .slice(0, cap)
    .replace(/[.\s]+$/g, '');                   // re-trim if slice landed on a dot/space
  if (!out || out === '.' || out === '..') return '';
  if (WIN_RESERVED.test(out)) out += '_';       // CON → CON_ (reserved device name)
  return out;
}

// A room name as a lowercase kebab token; empty → "room", so a folder always exists.
export function sanitizeName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'room';
}
