// resolveTarget: one exact name wins over partial ones (2026-11-30). A heartbeat's `to: "chat-edu"` was refused
// as ambiguous because "chat-edu" is also a part of "chat-edu-other", so the beat failed before its turn.
import { describe, it, expect } from 'vitest';
import { emptyState, ensureContact, resolveTarget } from '../src/conversations-state.mjs';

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
