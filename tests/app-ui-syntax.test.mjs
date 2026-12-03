// Every module of the node-served app UI must parse as the browser parses it: one syntax error blanks the whole UI.
import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const dir = fileURLToPath(new URL('../src/bridges/app-ui/', import.meta.url));

describe('app UI modules parse', () => {
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    it(f, () => {
      expect(() => execFileSync(process.execPath, ['--check', join(dir, f)], { stdio: 'pipe' })).not.toThrow();
    });
  }
});
