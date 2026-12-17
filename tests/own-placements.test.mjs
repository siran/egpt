import { describe, it, expect } from 'vitest';
import { createOwnPlacements } from '../src/bridges/own-placements.mjs';

describe('own placements: echo memory', () => {
  it('defaults: an echo within 60 s is spent once, a later one is not', () => {
    let t = 0;
    const p = createOwnPlacements({ now: () => t });
    p.note('c', 'm', '👍');
    t = 59_000;
    expect(p.take('c', 'm', '👍')).toBe(true);
    expect(p.take('c', 'm', '👍')).toBe(false);
    p.note('c', 'm', '👍');
    t = 59_000 + 61_000;
    expect(p.take('c', 'm', '👍')).toBe(false);
  });

  it('defaults: 500 entries are kept, the oldest goes first', () => {
    const p = createOwnPlacements();
    for (let i = 0; i < 501; i++) p.note('c', `m${i}`, '👍');
    expect(p.take('c', 'm0', '👍')).toBe(false);
    expect(p.take('c', 'm1', '👍')).toBe(true);
  });

  it('ttlMs and cap passed in (dispatch.own_reaction_ttl_ms / own_reaction_cap) take effect, live when a function', () => {
    let t = 0, ttl = 1000, cap = 2;
    const p = createOwnPlacements({ now: () => t, ttlMs: () => ttl, cap: () => cap });
    p.note('c', 'a', '👍');
    t = 1500;
    expect(p.take('c', 'a', '👍')).toBe(false);
    p.note('c', 'a', '👍'); p.note('c', 'b', '👍'); p.note('c', 'c', '👍');
    expect(p.take('c', 'a', '👍')).toBe(false);
    expect(p.take('c', 'b', '👍')).toBe(true);
    ttl = 10_000; p.note('c', 'd', '👍'); t += 5000;
    expect(p.take('c', 'd', '👍')).toBe(true);
  });

  it('a value that is not a positive number falls back to the default', () => {
    let t = 0;
    const p = createOwnPlacements({ now: () => t, ttlMs: () => undefined, cap: 'x' });
    p.note('c', 'a', '👍');
    t = 30_000;
    expect(p.take('c', 'a', '👍')).toBe(true);
  });
});
