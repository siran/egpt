// server-stats.mjs — the node's half of the app's server panel (GET /app/status → server): disk of EGPT_HOME's volume,
// memory, load, the last upgrade, a waiting update. Plain data; a field the OS cannot give is left out, never an error.
// Disk and the upgrade record are read at most once per ttlMs; the rest is a cheap in-process call.
import * as nodeOs from 'node:os';
import { statfs as fsStatfs, readFile as fsReadFile } from 'node:fs/promises';
import { join } from 'node:path';

const SHORT = 8;
const soft = (fn) => { try { return fn(); } catch { return undefined; } };

export function createServerStats({
  home,                             // EGPT_HOME: its volume is the one measured
  platform = process.platform,      // win32 has no load average
  os = nodeOs,
  proc = process,
  statfs = fsStatfs,                // (path) → { bsize, blocks, bavail }; null where the runtime has none
  readFile = fsReadFile,
  now = Date.now,
  ttlMs = 30_000,
  updatePending = () => null,       // egptUpdate.pending: { behind, to } | null (no look yet)
} = {}) {
  let slow = null, at = -Infinity;

  async function disk() {
    const s = await statfs?.(home);
    const total = s?.blocks * s?.bsize, free = s?.bavail * s?.bsize;
    return total > 0 ? { free_bytes: free, total_bytes: total } : undefined;
  }
  // state/last-upgrade.json: written by boot's "back up" when it came up on a new commit after /upgrade.
  async function lastUpgrade() {
    const j = JSON.parse(await readFile(join(home, 'state', 'last-upgrade.json'), 'utf8'));
    return typeof j?.at === 'string' ? { at: j.at, from: j.from, to: j.to, kind: j.kind } : undefined;
  }
  async function slowPart() {
    if (slow && now() - at < ttlMs) return slow;
    const [d, u] = await Promise.all([disk().catch(() => undefined), lastUpgrade().catch(() => undefined)]);
    at = now();
    return (slow = { ...(d ? { disk: d } : {}), ...(u ? { last_upgrade: u } : {}) });
  }

  return async () => {
    const { disk: d, last_upgrade } = await slowPart();
    const memory = soft(() => ({ free_bytes: os.freemem(), total_bytes: os.totalmem() }));
    const mem = soft(() => proc.memoryUsage());
    const load = platform === 'win32' ? undefined : soft(() => os.loadavg());
    const look = soft(updatePending);
    return {
      ...(d ? { disk: d } : {}),
      ...(memory ? { memory } : {}),
      ...(mem ? { process: { rss_bytes: mem.rss, heap_used_bytes: mem.heapUsed } } : {}),
      ...(load ? { load } : {}),
      ...(last_upgrade ? { last_upgrade } : {}),
      ...(look ? { update: look.behind > 0 ? { waiting: true, behind: look.behind, to: String(look.to).slice(0, SHORT) } : { waiting: false } } : {}),
    };
  };
}
