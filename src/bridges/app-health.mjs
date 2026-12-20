// app-health.mjs — which network of this node (status().health: beeper, telegram, http, mcp) has been down long enough to tell
// the phone, and when it is back. Pure: the clock is injected, nothing is polled here; the app limb feeds it from its keepalive.
// A limb that is down for less than DOWN_MS (an upgrade restart takes under a minute) is never said, nor its return.

import { PING_MS } from './limb-panel.mjs';

export const DOWN_MS = 5 * 60_000;   // as the log group's INSTALL_GONE_MS: a connection that stays gone
export const GAP_MS = 3 * PING_MS;   // longer between two looks: nobody was watching, so a run not yet said is not known to be one

export function createHealthWatch({ now = () => Date.now(), downMs = DOWN_MS, gapMs = GAP_MS } = {}) {
  const downSince = new Map();   // limb → when first seen down, while it is
  const lastTold = new Map();    // limb → the last { limb, state, since, at } said
  let lastLook = null;
  return {
    // health: { limb: 'ok'|'down' } → the events to say now: { limb, state: 'down'|'ok', since, at }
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
    // Every limb as it is now, for a stream opening: down if said down, ok if up (since: when it went down, if said), none for a down not yet said.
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
