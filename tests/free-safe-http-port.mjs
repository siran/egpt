// A free loopback port that fetch() and the global WebSocket will dial. listen(0) can hand out one of
// fetch's blocked ports ("bad port"), and reve's ephemeral range (1024-15000) holds 19 of them.
import { createServer } from 'node:http';

const BAD_FETCH_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]);

// Probe-then-close raced other workers' listen(0) for the same port (a limb went inert, its fetch hit another
// file's server). Each worker slot, of each shard, draws from its own slice above the ephemeral range, never twice.
const SLICE = 1000, FIRST = 20000, SLICES = 30;
const slot = (Number(process.env.VITEST_POOL_ID) || (process.pid % 16) + 1) - 1;
const [shard, shards] = (process.env.EGPT_TEST_SHARD ?? '1/1').split('/').map(Number);
const each = Math.max(1, Math.floor(SLICES / shards));
const base = FIRST + (((shard - 1) * each + (slot % each)) % SLICES) * SLICE;
const handedOut = new Set();

export function freeSafeHttpPort() {
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const port = base + Math.floor(Math.random() * SLICE);
      if (BAD_FETCH_PORTS.has(port) || handedOut.has(port)) return tryOnce();
      const probe = createServer();
      probe.once('error', () => tryOnce());   // taken (or reserved by the OS): another one of our slice
      probe.listen(port, '127.0.0.1', () => probe.close(() => { handedOut.add(port); resolve(port); }));
    };
    tryOnce();
  });
}
