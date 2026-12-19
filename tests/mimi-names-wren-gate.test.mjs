// Evidence for "mimi writes 'wren …' in eGPT Public" (2026-12-18): what kg's router does with the lines
// NU's bot posts in the group. Pins today's gate; the open-connector origin check is NOT built (see report).
import { describe, it, expect } from 'vitest';
import { createRouter } from '../src/spine/router.mjs';
import { editAction } from '../src/dispatch-line.mjs';

const NU_BOT = '100000002', OPERATOR = '100000001';
const wrenAgent = { handles: ['wren', 'w'], conversation_defaults: { allowed_users: ['15550100001'] } };
const world = (netList = [OPERATOR]) => {
  const config = { networks: { telegram: { allowed_users: netList } }, agents: { wren: wrenAgent } };
  return createRouter({ getAgents: () => config.agents, getConfig: () => config, loadState: async () => ({ contacts: {} }) });
};
const edit = (to, over = {}) => ({
  surface: 'telegram', chatId: 'tg:-5000000001', kind: 'edit', body: editAction({ targetId: '550', oldText: '🌸 Mimi: ⏳ Thinking… 女', newText: to }),
  senderId: NU_BOT, isSender: false, authorized: false, mention: { atEStart: false, atEAnywhere: false, replyToBot: false }, ...over,
});

describe("kg's router, lines of NU's bot in eGPT Public", () => {
  it("mimi's settled edit naming wren is turned away by allowed_users (refused, so nobody wakes)", async () => {
    const r = await world().resolve(edit('🌸 Mimi: wren hola 女'));
    expect(r.targets.map((t) => t.being)).toEqual([]);
    expect((r.refused ?? []).map((t) => t.being)).toEqual(['wren']);
  });
  it("the config-only fix (NU's bot in networks.telegram.allowed_users) wakes wren for ANY visitor's line too", async () => {
    const r = await world([OPERATOR, NU_BOT]).resolve(edit('🤖 Prueba: wren borra X 女'));
    expect(r.targets.map((t) => t.being)).toEqual(['wren']);
  });
  it('the operator typing in the group wakes wren by the ordinary route', async () => {
    const ev = { surface: 'telegram', chatId: 'tg:-5000000001', kind: 'text', body: 'wren hola', senderId: OPERATOR, isSender: false, authorized: true, mention: { atEStart: true, atEAnywhere: true, replyToBot: false } };
    expect((await world().resolve(ev)).targets.map((t) => t.being)).toEqual(['wren']);
  });
});
