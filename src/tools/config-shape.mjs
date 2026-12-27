// The shape of a config file: which keys exist, not their values. Nodes differ in values by
// design; a key one node has and another lacks is a half-finished change. Only key paths leave
// the node, so a drift report leaks no tokens or passwords.
import * as YAML from 'yaml';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Sorted dotted key paths; arrays collapse to `[]`, since length is a value. */
export function shapeOf(text, { maxDepth = 12 } = {}) {
  let doc;
  try { doc = YAML.parse(String(text ?? '')); } catch { return []; }
  const out = new Set();
  const walk = (node, prefix, depth) => {
    if (depth > maxDepth) return;
    if (Array.isArray(node)) {
      out.add(`${prefix}[]`);
      for (const item of node) if (isObj(item)) walk(item, `${prefix}[]`, depth + 1);
      return;
    }
    if (!isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${k}` : k;
      out.add(path);
      walk(v, path, depth + 1);
    }
  };
  walk(doc, '', 0);
  return [...out].sort();
}

/** Keys present on exactly one side. */
export function diffShapes(a, b) {
  const A = new Set(a), B = new Set(b);
  return {
    onlyA: [...A].filter((k) => !B.has(k)).sort(),
    onlyB: [...B].filter((k) => !A.has(k)).sort(),
  };
}

/** Per-conversation and per-room identity keys, expected to differ, dropped before diffing. */
export const PER_NODE_PREFIXES = [
  'contacts.',          // conversations.yaml: one entry per chat
  'rooms.',             // rooms.yaml: one row per room
  'whatsapp.chat_id',
  'whatsapp.egpt_chats',
  'node_name',
];
export function dropPerNode(keys, prefixes = PER_NODE_PREFIXES) {
  return keys.filter((k) => !prefixes.some((p) => k === p || k.startsWith(p)));
}
