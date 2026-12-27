// nodes.js — the app's linked nodes (Android): who they are, the list's own page among their pages, a GET of another one,
// and their chats merged into this node's list. Each egptNative function may be missing (an older app, a browser).
import { newId } from './api.js';
import { WAIT_MS } from './offline.js';

// The phone's linked nodes and their beings, as the app last saw them; none in a browser, an older app, a guest's page ('') or
// a malformed answer.
export function linkedNodes() {
  try {
    return JSON.parse(window.egptNative?.nodeBeings?.() || '[]').filter((n) => n && typeof n.node === 'string' && Array.isArray(n.beings));
  } catch { return []; }
}

// The one list is one node's page (listNode): whether this is another's.
export function onOtherNode() {
  try {
    const n = window.egptNative, list = n?.listNode?.(), here = linkedNodes().find((x) => x.here)?.node;
    return !!list && !!here && list !== here && typeof n.toList === 'function';
  } catch { return false; }
}
// On another's, the app is asked to show the list's. True when asked.
export function toListNode() {
  if (!onOtherNode()) return false;
  try { window.egptNative.toList(); return true; } catch { return false; }
}

// Whether the app can read and open other nodes' chats.
export const canMerge = () => typeof window.egptNative?.nodeRead === 'function' && typeof window.egptNative?.openChat === 'function';

// GETs of other nodes: read(node, path) → { status, body (parsed, of a 200) }; status 0: no answer in WAIT_MS, or refused.
export function nodeReader() {
  const waiting = new Map();   // request id → { take, timer }
  const on = (e) => waiting.get(e.detail?.id)?.take(e.detail);
  window.addEventListener('egpt-node-read', on);
  return {
    read: (node, path) => new Promise((resolve) => {
      const id = newId();
      const done = (status, body = null) => { clearTimeout(waiting.get(id)?.timer); waiting.delete(id); resolve({ status, body }); };
      const take = (d) => {
        if (d.status !== 200) return done(d.status);
        try { done(200, JSON.parse(d.body)); } catch { done(0); }
      };
      waiting.set(id, { take, timer: setTimeout(() => done(0), WAIT_MS) });
      try { window.egptNative.nodeRead(node, path, id); } catch { done(0); }
    }),
    dispose() { window.removeEventListener('egpt-node-read', on); for (const w of waiting.values()) clearTimeout(w.timer); waiting.clear(); },
  };
}

// One list of this node's rows (chats.js itemsOf) and the other nodes' (others: [{ node, down, items }]): a conversation
// once; another node's app chats (with a person, or a being's own) stay its own rows. A row another node
// has too says where it is (at: [{ node (null: here), chat, conversation, in, down, seen: its mark's key }]) and where it
// opens (away: the at of another node; else here): here if up, else another node that is up, else the copy here.
export function mergeRows(mine, others, hereDown) {
  const rows = new Map(mine.map((i) => [i.key, [{ node: null, item: i, down: hereDown }]]));
  for (const { node, down, items } of others) {
    for (const i of items) {
      const key = i.key.startsWith('app:') ? `${node} ${i.key}` : i.key;
      if (!rows.has(key)) rows.set(key, []);
      // Its picture is that node's own (a text-only nodeRead cannot bring it): the icon.
      rows.get(key).push({ node, mark: `${node} ${i.key}`, item: { ...i, key, ...(i.face ? { face: { group: i.face.group } } : {}) }, down });
    }
  }
  return [...rows.values()].map((sources) => {
    if (sources.length === 1 && !sources[0].node) return sources[0].item;
    const base = sources[0].item, byTime = sources.map((s) => s.item).sort((a, b) => b.last_ts - a.last_ts);
    const at = sources.map(({ node, mark, item, down }) => ({ node, chat: item.chat, conversation: item.conversation, in: item.in, down, seen: mark ?? base.key }));
    const here = at.find((a) => !a.node), open = here && !here.down ? here : at.find((a) => a.node && !a.down) ?? here ?? at[0];
    return { ...base, last_ts: byTime[0].last_ts, last: byTime.find((i) => i.last)?.last, at, chat: open.node ? null : open.chat, away: open.node ? open : null };
  });
}
