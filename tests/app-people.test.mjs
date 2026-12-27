// app-people.test.mjs — the people search's time limit (a slow or failing network hides no other) and a
// contact's chat never filed under another chat of the same name, on a fake port and fake timers.
import { describe, it, expect } from 'vitest';
import { createAppPeople, PEOPLE_TIMEOUT_MS } from '../src/spine/app-people.mjs';
import { emptyState, ensureContact } from '../src/conversations-state.mjs';

function harness({ searchContacts, resolve, listChatsRaw, startChat, picture } = {}) {
  const armed = [];
  let state = emptyState();
  const port = {
    async listAccounts() { return [{ accountID: 'whatsapp.test' }, { accountID: 'telegram' }]; },
    searchContacts: searchContacts ?? (async () => [{ id: '@u1', fullName: 'Test Person' }]),
    startChat: startChat ?? (async () => ({ id: '!new:beeper.local', title: 'Test Person' })),
    listChatsRaw: listChatsRaw ?? (async () => []),
  };
  const people = createAppPeople({ bridge: () => port, reaches: () => true, picture, loadState: async () => state, resolve: resolve ?? (async () => 'x'),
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

const group = (id, title, lastActivity, more = {}) => ({ id, title, type: 'group', accountID: 'whatsapp.test', lastActivity, ...more });
const nobody = async () => [];

describe('chats of that title', () => {
  it('a chat with a picture known says its version and the conversation it is asked by', async () => {
    const h = harness({ searchContacts: nobody, listChatsRaw: async () => [group('!new', 'Peña', '2026-05-01'), group('!old', 'Peña vieja', '2026-01-01')],
      picture: (c) => (c === 'whatsapp/!new' ? { pic: 'v1', group: true } : {}) });
    const { people } = await h.people.search('pena');
    expect(people.map((p) => [p.pic, p.of])).toEqual([['v1', 'whatsapp/!new'], [undefined, undefined]]);
  });

  it('groups with no being too, words in any order, accents and case ignored: newest first, the archived after, 20 at most', async () => {
    const chats = [group('!old', 'Peña del Río', '2026-01-01'), group('!gone', 'Rio Peña viejo', '2026-09-01', { isArchived: true }),
      group('!new', 'RIO pena', '2026-05-01'), group('!other', 'Peña', '2026-06-01'), group('!far', 'Peña Rio', '2026-07-01', { accountID: 'signal' })];
    const h = harness({ searchContacts: nobody, listChatsRaw: async () => chats });
    const { people, unanswered } = await h.people.search('rio pena');
    expect(people.map((p) => [p.name, p.kind, p.network])).toEqual([['RIO pena', 'group', 'whatsapp'], ['Peña del Río', 'group', 'whatsapp'], ['Rio Peña viejo', 'group', 'whatsapp']]);
    expect(unanswered).toEqual([]);
    chats.push(...Array.from({ length: 30 }, (_, n) => group(`!n${n}`, `Río pena ${n}`, '2026-02-01')));
    expect((await h.people.search('rio pena')).people).toHaveLength(20);
    expect((await h.people.search('pe')).people.length).toBe(20);
  });

  it('a 1:1 whose contact is in the answer is not listed again', async () => {
    const one = { id: '!one', title: 'Test Person', type: 'single', accountID: 'whatsapp.test', participants: { items: [{ id: '@u1' }] } };
    const h = harness({ searchContacts: async (account) => (account === 'telegram' ? [] : [{ id: '@u1', fullName: 'Test Person' }]), listChatsRaw: async () => [one, group('!g', 'Test group', '2026-01-01')] });
    expect((await h.people.search('test')).people.map((p) => p.name)).toEqual(['Test group', 'Test Person']);
  });

  it('a slow walk holds nothing back and no network is called silent; finished, the next search has it, one walk for both', async () => {
    let done, walks = 0;
    const h = harness({ listChatsRaw: () => { walks++; return new Promise((r) => { done = r; }); } });
    const first = h.people.search('test');
    await tick();
    h.armed[0].fn();
    expect(await first).toEqual({ people: [expect.objectContaining({ name: 'Test Person' }), expect.objectContaining({ name: 'Test Person' })], unanswered: [] });
    const second = h.people.search('test');
    await tick();
    done([group('!g', 'Test group', '2026-01-01')]);
    expect((await second).people.map((p) => p.name)).toContain('Test group');
    expect(walks).toBe(1);
    const third = h.people.search('test');
    await tick();
    h.armed[0].fn();   // the walk again slow: the last one finished
    expect((await third).people.map((p) => p.name)).toContain('Test group');
  });

  it('its ref opens that chat by its id, none started; known already, its own conversation', async () => {
    let started = 0, h;
    const seen = { firstSeenOf: () => Date.now(), now: Date.now() };
    h = harness({ searchContacts: nobody, listChatsRaw: async () => [group('!g', 'Test group', '2026-01-01')], startChat: async () => { started++; },
      resolve: async (surface, chatId, { chatName, ownChat }) => { const r = ensureContact(h.state(), surface, chatId, { ...seen, pushedName: chatName, ownChat }); h.set(r.state); return r.slug; } });
    const [hit] = (await h.people.search('test')).people;
    expect(hit.conversation).toBeUndefined();
    expect(await h.people.start(hit.contact)).toBe('whatsapp/!g');
    expect(h.state().contacts.whatsapp['!g'].pushedName).toBe('Test group');
    expect((await h.people.search('test')).people[0].conversation).toBe('whatsapp/!g');
    expect(started).toBe(0);
  });
});
