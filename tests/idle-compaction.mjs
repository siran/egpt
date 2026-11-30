// createCompaction with the IDLE rule on (compaction.on_idle: true; operator 2026-11-30 made size
// the default trigger). For tests that pin the cooling wait, alert_before and critical_ratio: they
// keep their own config and only gain on_idle: true at the node tier (a tier's own value still wins).
import { createCompaction as create } from '../src/spine/compaction.mjs';

export function createIdleCompaction(opts = {}) {
  const get = opts.getConfig ?? (() => ({}));
  return create({
    ...opts,
    getConfig: () => {
      const c = get() ?? {};
      const k = (c.compaction && typeof c.compaction === 'object' && !Array.isArray(c.compaction)) ? c.compaction : null;
      return { ...c, compaction: { on_idle: true, ...(k ?? {}) }, ...(c.compaction && !k ? { compaction: c.compaction } : {}) };
    },
  });
}
