// YAML front matter of a transcript: who it is with, the thread, the persona, notes. Written when the file is
// created and re-stamped when a thread id arrives (conversations-state.stampThreadId). Pure, no dependencies.

// In this order; empty fields are omitted, except `notes`, always written as an editable slot.
const ORDER = [
  'name',
  'phone',         // individual only
  'network',       // WhatsApp / Telegram / …
  'account',       // accountID
  'chat_id',
  'surface',
  'slug',
  'type',          // individual | group
  'participants',  // groups: the roster
  'thread_id',
  'persona',       // the being on this thread, or null
  'notes',
];

function _val(v) {
  if (Array.isArray(v)) return `[${v.map((x) => String(x)).join(', ')}]`;
  return String(v);
}

/**
 * The front-matter block, with its trailing blank line. Keys not in ORDER follow, in insertion order.
 */
export function renderFrontMatter(fields = {}) {
  const out = ['---'];
  const seen = new Set();
  const emit = (k) => {
    const v = fields[k];
    seen.add(k);
    if (k === 'notes') { out.push(`notes:${v ? ' ' + _val(v) : ''}`); return; }
    if (v === undefined || v === null || v === '') return;
    out.push(`${k}: ${_val(v)}`);
  };
  for (const k of ORDER) emit(k);
  for (const k of Object.keys(fields)) if (!seen.has(k)) {
    const v = fields[k];
    if (v === undefined || v === null || v === '') continue;
    out.push(`${k}: ${_val(v)}`);
  }
  out.push('---');
  return out.join('\n') + '\n\n';
}

/**
 * The block's non-empty fields as strings; {} when there is no (terminated) block.
 */
export function parseFrontMatter(text) {
  const s = String(text ?? '');
  if (!s.startsWith('---\n')) return {};
  const end = s.indexOf('\n---', 3);
  if (end === -1) return {};
  const out = {};
  for (const line of s.slice(4, end).split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):[ \t]*(.*)$/);
    if (m && m[2].trim()) out[m[1]] = m[2].trim();
  }
  return out;
}

/**
 * The text without its leading front-matter block and the blank lines after it, so readers see only turns.
 */
export function stripFrontMatter(text) {
  const s = String(text ?? '');
  if (!s.startsWith('---\n') && s !== '---') return s;
  const end = s.indexOf('\n---', 3);
  if (end === -1) return s;                    // unterminated → as is
  let rest = s.slice(end + 4);
  rest = rest.replace(/^[^\n]*\n/, '');        // drop the rest of the fence line
  return rest.replace(/^\n+/, '');
}
