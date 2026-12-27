// node-names.mjs — this node's own names (node_name ∪ node_alias, lowercased) and the relay routes to other nodes.
// Co-account nodes share a Beeper account, so only the node addressed by one of its names answers.
// Its own file so commands.mjs can import it without a cycle through boot.mjs.
import { agentPaths } from '../mesh/relay.mjs';
import { surfaceOf } from './identity.mjs';
import { cleanNodeName } from '../room-core.mjs';

/** @returns {Set<string>} lowercased node_name ∪ node_alias (empty/absent entries dropped) */
export function ownNodeNames({ nodeName = null, nodeAlias = [] } = {}) {
  return new Set(
    [nodeName, ...(Array.isArray(nodeAlias) ? nodeAlias : [])]
      .map((s) => String(s ?? '').trim().toLowerCase())
      .filter(Boolean),
  );
}

/** The same set from a config object, plus node_name's file-name form ("Leo Mac" → `leo-mac`). */
export function ownNodeNamesOf(cfg) {
  const own = ownNodeNames({ nodeName: cfg?.node_name ?? null, nodeAlias: cfg?.node_alias ?? [] });
  if (String(cfg?.node_name ?? '').trim()) own.add(cleanNodeName(cfg.node_name));
  return own;
}

// The routing table, derived from the agents block: an entry (or each of its `paths:`) with `relay_channel:` and
// `to: <being>.<node>` reaches that node. `surface` is the agent's surface pin (null: unpinned).
/** @returns {{name:string,being:string,node:string,relay_channel:string,network?:string,surface:string|null,label:string,to:string}[]} */
export function agentRoutes(cfg) {
  const out = [];
  for (const [name, agent] of Object.entries(cfg?.agents ?? {})) {
    if (!agent || typeof agent !== 'object' || name.startsWith('_')) continue;
    // Resolved with the same map that builds ev.surface.
    const surface = agent.surface != null ? surfaceOf(String(agent.surface).toLowerCase()) : null;
    for (const p of agentPaths(agent)) {
      const to = String(p.to ?? '').trim();
      if (!to || !p.relay_channel) continue;
      const parts = to.split('.');
      if (parts.length < 2) continue;
      out.push({
        name: name.toLowerCase(), being: parts[0].toLowerCase(), node: parts[parts.length - 1].toLowerCase(),
        relay_channel: String(p.relay_channel), ...(p.network ? { network: String(p.network).toLowerCase() } : {}),
        surface, label: p.label ?? '', to,
      });
    }
  }
  return out;
}

// A relay channel is transit, not a conversation: Beeper already holds its envelopes, so it gets no record here.
/** @returns {Set<string>} every relay_channel this node routes through, trimmed + lowercased */
export function relayChannels(cfg) {
  const out = new Set();
  for (const r of agentRoutes(cfg)) {
    const s = String(r.relay_channel ?? '').trim().toLowerCase();
    if (s) out.add(s);
  }
  return out;
}

// Name and id are both compared: relay_channel may be configured as either.
/** @returns {boolean} true when this event arrived on a transit channel */
export function isRelayChannelChat(cfg, ev) {
  const chans = relayChannels(cfg);
  if (!chans.size) return false;
  const k = (s) => String(s ?? '').trim().toLowerCase();
  return chans.has(k(ev?.chatName)) || chans.has(k(ev?.chatId));
}

// A being does not wake on a frame committed by another node's spine. `ev.fromNode != null` is not the test: it is
// also set on this node's own synthetics (room-relay's tunnelOf). '' (signed by a node with no readable name) is
// another node.
/** @returns {boolean} true when this frame was committed by a spine that is not this node */
export function fromOtherNode(cfg, ev) {
  const from = ev?.fromNode;
  if (from == null) return false;   // unsigned: a person
  return !ownNodeNamesOf(cfg).has(String(from).trim().toLowerCase());
}

/** Every node name this config KNOWS: our own ∪ peer_nodes ∪ sync.nodes ∪ every node an agent routes to. */
export function knownNodeNames(cfg) {
  const out = ownNodeNamesOf(cfg);
  const synced = cfg?.sync?.nodes && typeof cfg.sync.nodes === 'object' && !Array.isArray(cfg.sync.nodes) ? Object.keys(cfg.sync.nodes) : [];
  for (const p of [...(Array.isArray(cfg?.peer_nodes) ? cfg.peer_nodes : []), ...synced]) {
    const s = String(p ?? '').trim().toLowerCase();
    if (s) { out.add(s); out.add(cleanNodeName(s)); }
  }
  for (const r of agentRoutes(cfg)) out.add(r.node);
  return out;
}
