// tests/migrations-0058-the-cards-name-this-nodes-transcript-and-local.test.mjs — 0058 is retired (2026-12-13): the cards
// follow config sync at spine start when the mode changes (tests/room-files-reconcile.test.mjs). It keeps its id and edits nothing.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan } from '../migrations/0058-the-cards-name-this-nodes-transcript-and-local.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

describe('0058 (retired)', () => {
  it('is satisfied and leaves the cards as they are, through the runner too', async () => {
    const h = join(mkdtempSync(join(tmpdir(), 'egpt-0058-')), '.egpt');
    const card = join(h, 'config', 'skeletons', 'room', '30-pointers.md');
    mkdirSync(join(card, '..'), { recursive: true });
    const text = readFileSync(new URL('../config/skeletons/room/30-pointers.md', import.meta.url), 'utf8');
    writeFileSync(card, text);
    expect((await plan({ egptHome: h, log: () => {} })).satisfied).toBe(true);
    mkdirSync(join(h, 'state'), { recursive: true });
    writeFileSync(join(h, 'state', 'migrations-applied.json'), JSON.stringify(Object.fromEntries(listMigrations(MIGRATIONS_DIR).filter(({ id }) => id < '0058').map(({ id }) => [id, { outcome: 'applied', at: '2026-12-12T20:00:00Z' }]))));
    const results = (await runMigrations({ through: '0058', egptHome: h, elevated: false, platform: 'win32', log: () => {} })).results;
    expect(results.find((x) => x.id.startsWith('0058'))).toMatchObject({ outcome: 'satisfied' });
    expect(readFileSync(card, 'utf8')).toBe(text);
  });
});
