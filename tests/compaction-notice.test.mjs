// The notice a compaction leaves behind (operator 2026-09-24: "can the bridge emit notice of this
// when it happens?", then "make it's posted on admin channel, eGPT Admin"). brainpool hands a
// closure out on afterTurn, bound to the turn's being and conversation; the service freezes it onto
// the target and calls it once a /compact has SUCCEEDED, never otherwise, and a notice that fails is
// logged and is never a failed compact. Where it is SAID (the admin channel) is boot's, and is
// pinned in tests/admin-channel-notice.test.mjs.
import { describe, it, expect } from 'vitest';
import { createCompaction, compactedNotice, warnNotice } from '../src/spine/compaction.mjs';
import { setRoomNode } from '../src/room-core.mjs';
setRoomNode('kg');   // this node's file names (boot sets it from node_name)

function makeScheduler() {
  const s = {
    fn: null,
    set(fn) { s.fn = fn; return { id: 1 }; },
    clear() { s.fn = null; },
    async fire() { const f = s.fn; s.fn = null; if (f) await f(); },
  };
  return s;
}

const TURN = { key: 'egpt:ccode:whatsapp:acim', sessionId: 'sid-1', model: 'opus', cwd: '/c', allowedTools: 'all' };

function arm({ due = true, tokens = 480_000, runFails = false, noticeFails = false } = {}) {
  const order = [], logs = [];
  const sched = makeScheduler();
  const pool = { run: async () => { order.push('compact'); if (runFails) throw new Error('warm session died'); return { text: '' }; } };
  const c = createCompaction({
    pool, scheduler: sched, getConfig: () => ({}), onLog: (m) => logs.push(m),
    dueFor: () => ({ due, tokens, threshold: 160_000 }),
  });
  c.afterTurn({
    ...TURN,
    armIdentityRefresh: async () => { order.push('arm'); },
    noticeCompacted: async (arg) => { order.push(['notice', arg]); if (noticeFails) throw new Error('bridge down'); },
  });
  return { sched, order, logs };
}

describe('compaction: the notice', () => {
  it('REPRODUCE: a compact that succeeded is told, with the size it was compacted at', async () => {
    const a = arm();
    await a.sched.fire();
    expect(a.order).toContainEqual(['notice', { tokens: 480_000 }]);
  });

  it('comes AFTER the compact and after the identity is re-armed - it reports what already happened', async () => {
    const a = arm();
    await a.sched.fire();
    expect(a.order).toEqual(['compact', 'arm', ['notice', { tokens: 480_000 }]]);
  });

  it('says nothing when the session was not due', async () => {
    const a = arm({ due: false });
    await a.sched.fire();
    expect(a.order).toEqual([]);
  });

  it('says nothing when the compact itself failed - a notice never claims a compact that did not happen', async () => {
    const a = arm({ runFails: true });
    await a.sched.fire();
    expect(a.order).toEqual(['compact']);
    expect(a.logs.join('\n')).toMatch(/warm session died/);
  });

  it('a notice that fails is logged as a notice, never as a failed compact, and never throws', async () => {
    const a = arm({ noticeFails: true });
    await expect(a.sched.fire()).resolves.toBeUndefined();
    expect(a.order).toEqual(['compact', 'arm', ['notice', { tokens: 480_000 }]]);
    expect(a.logs.join('\n')).toMatch(/compacted, but the admin-channel notice failed: bridge down/);
  });

  it('a turn that hands no notice compacts exactly as before', async () => {
    const order = [];
    const sched = makeScheduler();
    const c = createCompaction({ pool: { run: async () => { order.push('compact'); } }, scheduler: sched, getConfig: () => ({}), dueFor: () => ({ due: true, tokens: 1, threshold: 0 }) });
    c.afterTurn({ ...TURN });
    await sched.fire();
    expect(order).toEqual(['compact']);
  });
});

describe('compactedNotice: the line itself', () => {
  it('names the node, the being, the conversation and the size - every node posts into one channel', () => {
    expect(compactedNotice({ node: 'kg', label: 'E', chat: 'Fiona Ejemplar', tokens: 480_000 }))
      .toBe('🗜️ kg · E in Fiona Ejemplar compacted its context (was 480k tokens). The full history stays in its transcript.kg.md.');
  });
  it('rounds to thousands', () => {
    expect(compactedNotice({ node: 'do', label: 'Ken', chat: 'acim', tokens: 213_499 }))
      .toBe('🗜️ do · Ken in acim compacted its context (was 213k tokens). The full history stays in its transcript.do.md.');
  });
  it('an unknown part is left out rather than invented', () => {
    expect(compactedNotice({ label: 'E', chat: 'acim', tokens: undefined })).toBe('🗜️ E in acim compacted its context. The full history stays in its transcript.kg.md.');
    expect(compactedNotice({ node: 'kg', label: 'E', tokens: 0 })).toBe('🗜️ kg · E compacted its context. The full history stays in its transcript.kg.md.');
  });
});

// ── THE PRE-COMPACTION WARN LINE (operator 2026-10-08) — the primary compaction notice now ──────
// Said at the WARN threshold, a few % before the /compact, so the operator is warned and the
// handoff already exists. The service builds the body ({agent}/{percent}/{path}-resolved); this
// pure builder only adds the same node · chat prefix compactedNotice uses.
describe('warnNotice: the pre-compaction line itself', () => {
  it('prefixes node · chat, then the service-built body', () => {
    expect(warnNotice({ node: 'kg', label: 'E', chat: 'Fiona Ejemplar', text: 'the conversation is at 17%, handoff being written, compaction next. you can read the handoff here: /c/handoffs/e.handoff.md' }))
      .toBe('🗜️ kg · E in Fiona Ejemplar: the conversation is at 17%, handoff being written, compaction next. you can read the handoff here: /c/handoffs/e.handoff.md');
  });
  it('leaves out an unknown node or chat rather than inventing it', () => {
    expect(warnNotice({ label: 'E', chat: 'acim', text: 'at 18%' })).toBe('🗜️ E in acim: at 18%');
    expect(warnNotice({ node: 'kg', label: 'E', text: 'at 18%' })).toBe('🗜️ kg · E: at 18%');
  });
});
