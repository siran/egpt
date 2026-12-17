// resolveTarget: one exact name wins over partial ones (2026-11-30). A heartbeat's `to: "chat-edu"` was refused
// as ambiguous because "chat-edu" is also a part of "chat-edu-other", so the beat failed before its turn.
import { describe, it, expect } from 'vitest';
import { emptyState, ensureContact, forkContact, resolveTarget } from '../src/conversations-state.mjs';

const withChats = (names, surface = 'telegram') => {
  let st = emptyState();
  names.forEach((name, i) => { st = ensureContact(st, surface, `tg:-100${i}`, { pushedName: name, slugHint: name }).state; });
  return st;
};

describe('resolveTarget — an exact name wins', () => {
  it('REPRODUCE: "chat-room" with "chat-room-two" beside it resolves to chat-room', () => {
    const r = resolveTarget(withChats(['chat-room', 'chat-room-two']), 'chat-room', 'telegram');
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ name: 'chat-room', surface: 'telegram' });
  });
  it('case- and accent-blind, like the partial match', () => {
    expect(resolveTarget(withChats(['Sala Común', 'Sala Común Dos']), 'sala comun', 'telegram').name).toBe('Sala Común');
  });
  it('two partial hits and no exact one stay ambiguous', () => {
    expect(resolveTarget(withChats(['chat-room-one', 'chat-room-two']), 'chat-room', 'telegram').error).toMatch(/matches 2/);
  });
  it('a single partial hit still resolves, and the result keeps its shape', () => {
    expect(resolveTarget(withChats(['chat-room-one', 'other']), 'room', 'telegram')).toEqual({ jid: 'tg:-1000', name: 'chat-room-one', surface: 'telegram' });
  });
  it('the same on another surface (cross hits)', () => {
    const r = resolveTarget(withChats(['chat-room', 'chat-room-two'], 'whatsapp'), 'chat-room', 'telegram');
    expect(r).toMatchObject({ name: 'chat-room', surface: 'whatsapp' });
  });
});

describe('resolveTarget exact (config names) — the full name only', () => {
  const build = () => {
    let st = withChats(['Ops Room'], 'whatsapp');
    st = ensureContact(st, 'whatsapp', 'room-b', { pushedName: 'Side Room', slugHint: 'Side Room' }).state;
    st = forkContact(st, 'whatsapp', 'fork-1', 'tg:-1000', { pushedName: 'Ops Room-egpt-app', transcript: 'Ops Room-egpt-app' });
    st.contacts.app = { 'app:1': { slug: 'app-one', pushedName: 'e.Ops Room', aliasOf: 'tg:-1000' } };
    st.contacts.whatsapp['side-1'] = { aliasOf: 'tg:-1000', pushedName: 'SI+Ops Room' };
    return st;
  };
  it('REPRODUCE: the room resolves, not ambiguous with its /split (same slug)', () => {
    const r = resolveTarget(build(), 'whatsapp:Ops Room', 'whatsapp', { exact: true });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ jid: 'tg:-1000', name: 'Ops Room' });
  });
  it('the split full name resolves to the split', () => {
    expect(resolveTarget(build(), 'whatsapp:Ops Room-egpt-app', 'whatsapp', { exact: true })).toMatchObject({ jid: 'fork-1' });
  });
  it('/msg (not exact) keeps its fuzzy behaviour', () => {
    expect(resolveTarget(build(), 'whatsapp:egpt-app', 'whatsapp')).toMatchObject({ jid: 'fork-1' });
  });
});
