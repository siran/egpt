// 0057 — a node's own files in a conversation folder carry its node_name. RETIRED 2026-12-13: per-node names are
// opt-in (config `sync`), so the rename follows the node's mode at spine start when the mode changes (src/room-files-reconcile.mjs)
// instead of running once here. Kept, doing nothing, so its id stays taken: kg, do and nu recorded it applied.
export const elevated = false;
export const summary = 'retired: room file names follow config sync at spine start when the mode changes (src/room-files-reconcile.mjs)';

export async function plan() {
  return { satisfied: true, notes: ['nothing to do here: the spine renames room files to its sync mode at start'] };
}
