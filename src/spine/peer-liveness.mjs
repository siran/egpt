// peer-liveness.mjs — is the peer spine on this machine alive? Observed (a probe of its console port), never
// negotiated; while it is not, this spine takes its fallback handle.
// Yield eagerly, claim reluctantly: one live probe hands the handle back, claimAfter dead ones take it, because a
// wrong claim answers twice while a wrong yield only stays silent. So the peer is presumed alive until probed.

const DEFAULT_EVERY_MS = 5_000;
const DEFAULT_CLAIM_AFTER = 3;

/**
 * @param {object} deps
 * @param {() => Promise<boolean>} deps.probe   true = the peer answered; a throw counts as dead
 * @param {number} [deps.everyMs]      probe interval
 * @param {number} [deps.claimAfter]   consecutive dead probes before claiming the handle
 * @returns {{ isAlive: () => boolean, isClaiming: () => boolean, tick: () => Promise<void>,
 *             start: () => void, stop: () => void }}
 */
export function createPeerLiveness({
  probe,
  everyMs = DEFAULT_EVERY_MS,
  claimAfter = DEFAULT_CLAIM_AFTER,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onLog = () => {},
} = {}) {
  if (typeof probe !== 'function') throw new Error('createPeerLiveness: probe is required');
  const needed = Number.isInteger(claimAfter) && claimAfter > 0 ? claimAfter : DEFAULT_CLAIM_AFTER;

  let alive = true;
  let deadStreak = 0;
  let timer = null;
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    let up = false;
    try { up = !!(await probe()); } catch { up = false; }

    if (up) {
      deadStreak = 0;
      if (!alive) { alive = true; onLog('peer is back — yielding its fallback handle'); }
      return;
    }

    deadStreak += 1;
    if (alive && deadStreak >= needed) {
      alive = false;
      onLog(`peer has not answered ${deadStreak} consecutive probes — claiming its fallback handle`);
    }
  };

  return {
    isAlive: () => alive,
    isClaiming: () => !alive,
    // Exposed so the caller (and the tests) can force an observation without waiting a tick.
    tick,
    start() {
      if (timer || stopped) return;
      timer = setIntervalFn(() => { void tick(); }, everyMs);
      // Never hold the process open for a probe.
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) { clearIntervalFn(timer); timer = null; }
    },
  };
}

/**
 * A bare TCP connect to the peer's console port (its `shell.port`): no handshake, so no secret is needed.
 * @returns {() => Promise<boolean>}
 */
export function tcpProbe({ port, host = '127.0.0.1', timeoutMs = 1500, net = null } = {}) {
  return async () => {
    const mod = net ?? (await import('node:net'));
    return await new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; try { sock.destroy(); } catch { /* already gone */ } resolve(v); } };
      const sock = mod.connect({ port, host });
      sock.setTimeout?.(timeoutMs);
      sock.once('connect', () => finish(true));
      sock.once('timeout', () => finish(false));
      sock.once('error', () => finish(false));
    });
  };
}
