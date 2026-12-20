// One temp folder per suite run: tests name fixed folders under TEMP, so two runs at once (two worktrees) shared them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'egpt-run-'));
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = dir;   // the workers inherit it
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
