import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, readFile, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replaceFile } from '../src/tools/replace-file.mjs';

describe('replaceFile', () => {
  it('a reader that has the file open for a moment does not lose the save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-replace-'));
    try {
      const to = join(dir, 'state.json');
      await writeFile(to, 'old');
      await writeFile(`${to}.tmp`, 'new');
      const reader = await open(to, 'r');
      const saved = replaceFile(`${to}.tmp`, to, { tries: 1000, waitMs: 5 });
      await new Promise((r) => setTimeout(r, 50));
      await reader.close();
      await saved;
      expect(await readFile(to, 'utf8')).toBe('new');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('any other failure is thrown at once', async () => {
    await expect(replaceFile(join(tmpdir(), 'egpt-no-such-file'), join(tmpdir(), 'egpt-nowhere'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
