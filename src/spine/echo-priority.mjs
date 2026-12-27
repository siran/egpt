// echo-priority.mjs — which co-account node posts a voice note's 👂 echo. Nodes sharing a Beeper account all hear the
// note; each computes the same rendezvous-hash ordering and reads its own rank, with no messages exchanged. Rank 1
// posts; lower ranks are failovers (timers in the bridge and incoming-media).
// The key is the sha256 of the downloaded audio bytes. Never msg.id (node-local) nor the transcript text (engines
// differ). Pure: an inline FNV-1a, no clock or randomness, so every process agrees.
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// This node's 1-based rank among `peers` for `noteKey` (empty peers: itself alone). Ties go to the earlier peer.
// 0 when selfNode is not in `peers`: never post (boot treats it as fatal).
export function echoRank(selfNode, peers, noteKey) {
  const self = String(selfNode).toLowerCase();
  const order = (Array.isArray(peers) && peers.length ? peers : [selfNode])
    .map((p) => String(p).toLowerCase());
  if (!order.includes(self)) return 0;
  const key = noteKey == null ? '' : String(noteKey);
  const scored = order.map((peer, index) => ({ peer, index, score: fnv1a(`${peer}\0${key}`) }));
  scored.sort((a, b) => (a.score < b.score ? 1 : a.score > b.score ? -1 : a.index - b.index));
  return 1 + scored.findIndex((s) => s.peer === self);
}
