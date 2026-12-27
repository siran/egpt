// addressed.mjs — sync.addressed: ingest items addressed to a node or a handle, synced through the knowledge folder.
//   knowledge/_ingest/<node>/     picked up by that node
//   knowledge/_ingest/@<handle>/  picked up by the node hosting the handle (the lowest node name when several do)
// `_` and `@` cannot start a node name. Both go to the ingest reader (ingest.mjs); a picked-up file is removed, and the
// removal syncs back.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as YAML from 'yaml';

export const INGEST_DIR = '_ingest';
const PEER_TTL_MS = 60_000;

// The handles a config's agents answer to: each agent's `handles:`, else its key.
export function handlesOf(cfg) {
  const out = new Set();
  for (const [key, a] of Object.entries(cfg?.agents ?? {})) {
    const hs = Array.isArray(a?.handles) && a.handles.length ? a.handles : [key];
    for (const h of hs) out.add(String(h).toLowerCase());
  }
  return out;
}

/**
 * → { nodeDir, handleDir(h), handles(), peerHandles(), owns(h) }. peers: the other sync.nodes names.
 */
export function createAddressed({ root, node, peers = [], getConfig, now = Date.now, read = readFile }) {
  const cache = new Map();   // peer -> { at, handles }
  const peerHandles = async (peer) => {
    const hit = cache.get(peer);
    if (hit && now() - hit.at < PEER_TTL_MS) return hit.handles;
    let handles = new Set();
    try { handles = handlesOf(YAML.parse(await read(join(root, peer, 'node', 'config', 'config.yaml'), 'utf8'))); } catch {}
    cache.set(peer, { at: now(), handles });
    return handles;
  };
  return {
    nodeDir: join(root, INGEST_DIR, node),
    handleDir: (h) => join(root, INGEST_DIR, `@${h}`),
    handles: () => [...handlesOf(getConfig())],
    // From each peer's published config.
    async peerHandles() { const all = new Set(); for (const p of peers) for (const h of await peerHandles(p)) all.add(h); return [...all]; },
    // One node acts on a handle: a peer with a lower name that hosts it too wins.
    async owns(handle) {
      const h = String(handle).toLowerCase();
      if (!handlesOf(getConfig()).has(h)) return false;
      for (const p of peers) if (p < node && (await peerHandles(p)).has(h)) return false;
      return true;
    },
  };
}
