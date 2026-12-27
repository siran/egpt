// app-health.mjs — which network has been down long enough to tell the phone, and its return. A down shorter than
// DOWN_MS (an upgrade restart) is never said.

import { PING_MS } from './limb-panel.mjs';

export const DOWN_MS = 5 * 60_000;
export const GAP_MS = 3 * PING_MS;   // a longer gap between two looks means nobody was watching, so a run not yet said restarts

export function createHealthWatch({ now = () => Date.now(), downMs = DOWN_MS, gapMs = GAP_MS } = {}) {
  const downSince = new Map();
  const lastTold = new Map();
  let lastLook = null;
  return {
    // Returns the events to say now: { limb, state, since, at }.
    observe(health) {
      const out = [], t = now();
      if (lastLook !== null && t - lastLook > gapMs) for (const limb of [...downSince.keys()]) if (lastTold.get(limb)?.state !== 'down') downSince.delete(limb);
      lastLook = t;
      for (const [limb, v] of Object.entries(health ?? {})) {
        if (v === 'down') {
          if (!downSince.has(limb)) downSince.set(limb, t);
          const since = downSince.get(limb);
          if (lastTold.get(limb)?.state !== 'down' && t - since >= downMs) out.push({ limb, state: 'down', since, at: t });
        } else if (downSince.has(limb)) {
          const since = downSince.get(limb);
          downSince.delete(limb);
          if (lastTold.get(limb)?.state === 'down') out.push({ limb, state: 'ok', since, at: t });
        }
      }
      for (const e of out) lastTold.set(e.limb, e);
      return out;
    },
    // For a stream opening; a down not yet said is left out.
    snapshot(health) {
      const t = now();
      return Object.entries(health ?? {}).flatMap(([limb, v]) => {
        const told = lastTold.get(limb);
        if (v === 'down') return told?.state === 'down' ? [told] : [];
        return [{ limb, state: 'ok', since: told?.state === 'down' ? told.since : 0, at: t }];
      });
    },
  };
}
