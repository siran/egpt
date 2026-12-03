// A guest of the app limb (API v1.0, sender id guest:<key>) is no '*': router.mayWake admits it only where a list names
// it, or guest:*, and never into a being pinned to one instance (scope:). It is never the Operator (isOwner), whatever
// list names it. Every other sender, and a being's line, is admitted as before.
import { describe, it, expect } from 'vitest';
import { createRouter, mayWake, isOwner } from '../src/spine/router.mjs';

const SURFACE = 'app';
const CHAT_ID = 'app:g.maria.finch';
const MARIA = 'guest:maria';

const lineOf = (senderId, body = '@finch hola', over = {}) => ({
  surface: SURFACE, chatId: CHAT_ID, body, senderId, isSender: false, authorized: false,
  mention: { atEStart: true, atEAnywhere: true, replyToBot: false }, raw: { chatType: 'private' }, ...over,
});
function world({ root = ['owner-1'], agent = null, chat = null, scope = null } = {}) {
  const config = {
    conversation_defaults: { allowed_users: root },
    agents: { finch: { handles: ['finch'], ...(scope ? { scope } : {}), ...(agent ? { conversation_defaults: { allowed_users: agent } } : {}) } },
  };
  const state = chat ? { contacts: { [SURFACE]: { [CHAT_ID]: { slug: 'c', agents: { finch: { allowed_users: chat } } } } } } : { contacts: {} };
  const router = createRouter({ getAgents: () => config.agents, getConfig: () => config, loadState: async () => state });
  const may = (ev) => mayWake('finch', config.agents.finch, ev, { state, config });
  const wakes = async (ev) => (await router.resolve(ev)).targets.map((t) => t.being);
  return { config, may, wakes };
}

describe("'*' is not a guest's", () => {
  it("REPRODUCE: a being with allowed_users ['*'] does not wake for a guest; it still does for a stranger", async () => {
    const w = world({ agent: ['*'] });
    expect(w.may(lineOf(MARIA))).toBe(false);
    expect(await w.wakes(lineOf(MARIA))).toEqual([]);
    expect(w.may(lineOf('stranger'))).toBe(true);
    expect(await w.wakes(lineOf('stranger'))).toEqual(['finch']);
  });

  it("'*' at the root, the network or the chat does not open it either", async () => {
    for (const lists of [{ root: ['owner-1', '*'] }, { chat: ['*'] }]) {
      const w = world(lists);
      expect(w.may(lineOf(MARIA)), JSON.stringify(lists)).toBe(false);
      expect(await w.wakes(lineOf(MARIA))).toEqual([]);
    }
  });

  it('its own id or guest:* on any level wakes the being; another guest\'s id does not', async () => {
    for (const lists of [{ agent: [MARIA] }, { agent: ['guest:*'] }, { chat: ['Guest:Maria'] }, { root: ['owner-1', 'guest:*'] }]) {
      const w = world(lists);
      expect(w.may(lineOf(MARIA)), JSON.stringify(lists)).toBe(true);
      expect(await w.wakes(lineOf(MARIA))).toEqual(['finch']);
    }
    const w = world({ agent: ['guest:juan', '*'] });
    expect(w.may(lineOf(MARIA))).toBe(false);
  });

  it('a being pinned to one instance (scope:) never wakes for a guest, even one its list names', async () => {
    const w = world({ agent: [MARIA, 'guest:*'], scope: 'agent/finch' });
    expect(w.may(lineOf(MARIA))).toBe(false);
    expect(await w.wakes(lineOf(MARIA))).toEqual([]);
    expect(w.may(lineOf('owner-1'))).toBe(true);
  });

  it('a guest is never the Operator: not by a flag it cannot set, not when the root list names it', () => {
    const { config } = world({ root: ['owner-1', MARIA, 'guest:*'] });
    expect(isOwner(lineOf(MARIA), config)).toBe(false);
    expect(isOwner(lineOf(MARIA, 'x', { authorized: true }), config)).toBe(false);
    expect(isOwner(lineOf('owner-1'), config)).toBe(true);
  });
});
