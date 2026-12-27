// heartbeats.mjs — named functions the spine's tick() runs on a cadence (no scheduler: a cadence finer than tickMs is
// not honoured). The alive-file writer is the first one registered, so these are a deadman switch: a broken beat is
// caught and logged, never taking the tick or its siblings down.

export function createHeartbeats({ onLog = () => {} } = {}) {
  const beats = [];

  // clear() then register() is a reload: a beat with the same name and cadence keeps its clock, else a long-cadence
  // beat would fire on every reload.
  let prior = new Map();   // name → { everyMs, lastRun }, snapshotted at the last clear()

  // A new beat, or one whose cadence changed, fires on the next runDue.
  function register(name, everyMs, fn) {
    const carried = prior.get(name);
    const lastRun = carried && carried.everyMs === everyMs ? carried.lastRun : 0;
    beats.push({ name, everyMs, fn, lastRun });
  }

  function runDue(now) {
    for (const b of beats) {
      if (now - b.lastRun < b.everyMs) continue;
      b.lastRun = now;
      try {
        const r = b.fn(now);
        if (r && typeof r.then === 'function') r.then(undefined, (e) => onLog(`${b.name}: ${e?.message ?? e}`));
      } catch (e) {
        onLog(`${b.name}: ${e?.message ?? e}`);
      }
    }
  }

  function list() {
    return beats.map(({ name, everyMs, lastRun }) => ({ name, everyMs, lastRun }));
  }

  // Drops every beat for a reload, remembering each schedule (see register).
  function clear() {
    prior = new Map(beats.map((b) => [b.name, { everyMs: b.everyMs, lastRun: b.lastRun }]));
    beats.length = 0;
  }

  return { register, runDue, list, clear };
}
