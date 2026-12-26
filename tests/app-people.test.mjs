// app-people.test.mjs — the people search's time limit (a slow or failing network hides no other) and a
// contact's chat never filed under another chat of the same name, on a fake port and fake timers.
import { describe, it, expect } from 'vitest';
import { createAppPeople, PEOPLE_TIMEOUT_MS } from '../src/spine/app-people.mjs';
import { emptyState, ensureContact } from '../src/conversations-state.mjs';

function harness({ searchContacts, resolve } = {}) {
  const armed = [];
  let state = emptyState();
  const port = {
    async listAccounts() { return [{ accountID: 'whatsapp.test' }, { accountID: 'telegram' }]; },
    searchContacts: searchContacts ?? (async () => [{ id: '@u1', fullName: 'Test Person' }]),
    async startChat() { return { id: '!new:beeper.local', title: 'Test Person' }; },
    async listChatsRaw() { return []; },
  };
  const people = createAppPeople({ bridge: () => port, reaches: () => true, loadState: async () => state, resolve: resolve ?? (async () => 'x'),
    timers: { set: (fn, ms) => { const t = { fn, ms }; armed.push(t); return t; }, clear: (t) => { const i = armed.indexOf(t); if (i >= 0) armed.splice(i, 1); } } });
  return { people, armed, state: () => state, set: (s) => { state = s; } };
}
const tick = () => new Promise((r) => setImmediate(r));

describe('people', () => {
  it('a network that does not answer in time is named; the others\' people come', async () => {
    const h = harness({ searchContacts: (account) => (account === 'telegram' ? new Promise(() => {}) : Promise.resolve([{ id: '@u1', fullName: 'Test Person' }, { id: '@me', isSelf: true, fullName: 'Me' }])) });
    const r = h.people.search('test');
    await tick();
    expect(h.armed.map((t) => t.ms)).toEqual([PEOPLE_TIMEOUT_MS]);
    h.armed[0].fn();
    expect(await r).toEqual({ people: [{ contact: expect.any(String), name: 'Test Person', network: 'whatsapp' }], unanswered: ['telegram'] });
    expect(h.armed).toEqual([]);
  });

  it('a contact named as a chat first seen a moment ago keeps a chat of its own', async () => {
    const seen = { firstSeenOf: () => Date.now(), now: Date.now() };
    let h;
    h = harness({ resolve: async (surface, chatId, { chatName, ownChat }) => {
      const r = ensureContact(h.state(), surface, chatId, { ...seen, pushedName: chatName, ownChat });
      h.set(r.state);
      return r.slug;
    } });
    h.set(ensureContact(emptyState(), 'whatsapp', 'other', { ...seen, pushedName: 'Test Person' }).state);
    const [hit] = (await h.people.search('test')).people;
    const conversation = await h.people.start(hit.contact);
    expect(conversation).not.toBe('whatsapp/other');
    const id = conversation.slice('whatsapp/'.length);
    expect(h.state().contacts.whatsapp[id].aliasOf).toBeUndefined();
    expect(h.state().contacts.whatsapp[id].slug).not.toBe(h.state().contacts.whatsapp.other.slug);
  });
});
