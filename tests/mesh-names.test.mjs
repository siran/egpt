import { describe, expect, it } from 'vitest';
import {
  normalizeMeshPart,
  parseMeshAddress,
  sameMeshNode,
} from '../src/mesh/names.mjs';

describe('mesh names', () => {
  it('normalizes address parts', () => {
    expect(normalizeMeshPart('@Don')).toBe('don');
    expect(normalizeMeshPart('  MORGAN  ')).toBe('morgan');
    expect(normalizeMeshPart('')).toBeNull();
  });

  it('parses bare and fully-qualified addresses', () => {
    expect(parseMeshAddress('@Don.Morgan')).toEqual({
      qualified: true,
      name: 'don',
      node: 'morgan',
      fqid: 'don.morgan',
      raw: 'don.morgan',
    });
    expect(parseMeshAddress('don')).toEqual({
      qualified: false,
      name: 'don',
      node: null,
      fqid: null,
      raw: 'don',
    });
  });

  it('rejects malformed addresses', () => {
    expect(parseMeshAddress('don.morgan.extra')).toBeNull();
    expect(parseMeshAddress('don/morgan')).toBeNull();
    expect(parseMeshAddress('.morgan')).toBeNull();
  });

  it('compares node names case-insensitively', () => {
    expect(sameMeshNode('Morgan', '@morgan')).toBe(true);
    expect(sameMeshNode('morgan', 'reve')).toBe(false);
  });
});
