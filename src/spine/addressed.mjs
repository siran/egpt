// src/spine/addressed.mjs — sync.addressed: ingest items addressed to a node or to a handle, synced through the knowledge folder.
//   knowledge/_ingest/<node>/   picked up by the node of that name
//   knowledge/_ingest/@<handle>/ picked up by the node hosting that handle (the one the lowest node name, when several do)
// `_` and `@` cannot start a cleaned node name, so neither collides with a node's own folder. Both go to the existing ingest reader
// (spine/ingest.mjs createIngest, the same handler as state/ingest); a picked-up file is removed, and that removal syncs back.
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
 * @param {object} o  root (the knowledge root); node; peers (the other sync.nodes names); getConfig(); now
 * → { nodeDir, handleDir(h), handles(), owns(h) }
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
    // Every peer's handles (their published config's agents' `handles:`, else their keys): all the names of theirs this reads. None synced: none.
    async peerHandles() { const all = new Set(); for (const p of peers) for (const h of await peerHandles(p)) all.add(h); return [...all]; },
    // One node acts on a handle: this one, unless a peer with a lower name publishes a config that hosts it too.
    async owns(handle) {
      const h = String(handle).toLowerCase();
      if (!handlesOf(getConfig()).has(h)) return false;
      for (const p of peers) if (p < node && (await peerHandles(p)).has(h)) return false;
      return true;
    },
  };
}
