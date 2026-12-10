import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { refusalText, resultLine } from '../src/tools/beeper-update.mjs';

// 2026-12-10 00:03: "FAILED at close-app: still running after closing and ending it" named no process.
const STUCK = { ok: false, step: 'close-app', error: 'the Beeper app is still running after closing and ending it', remedy: 'quit Beeper from its tray icon (Quit), then update again', survivors: ['pid 28208 session 1 main', 'lockfile held in C:\\p'] };

describe('close-app refusal names what stayed', () => {
  it('the refusal text lists the survivors before the remedy', () => {
    expect(refusalText(STUCK)).toBe('the Beeper app is still running after closing and ending it (left: pid 28208 session 1 main; lockfile held in C:\\p) — quit Beeper from its tray icon (Quit), then update again');
  });
  it('the result line carries them', () => {
    expect(resultLine('kg', { from: '4.3.412', to: '4.3.418', result: STUCK })).toContain('(left: pid 28208 session 1 main');
  });
  it('the tool fills survivors at both refusal points', () => {
    const ps = readFileSync(new URL('../src/tools/beeper-update.ps1', import.meta.url), 'utf8');
    expect(ps.match(/closeAppRefusal\.survivors = @\(Get-BeeperAppSurvivors/g)).toHaveLength(2);
  });
});
