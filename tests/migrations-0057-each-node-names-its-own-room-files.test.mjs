// tests/migrations-0057-each-node-names-its-own-room-files.test.mjs — 0057 is retired (2026-12-13): the rename follows
// config sync at spine start when the mode changes (tests/room-files-reconcile.test.mjs). It keeps its id and renames nothing.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan } from '../migrations/0057-each-node-names-its-own-room-files.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

// Every migration before `upTo` recorded, plus the ones named in `also` (the runner then looks at `upTo` alone).
const ledgerOf = (upTo, also = []) => Object.fromEntries(listMigrations(MIGRATIONS_DIR).filter(({ id }) => id < upTo || also.includes(id.slice(0, 4))).map(({ id }) => [id, { outcome: 'applied', at: '2026-12-12T20:00:00Z' }]));

function home(ledger = ledgerOf('0057')) {
  const h = join(mkdtempSync(join(tmpdir(), 'egpt-0057-')), '.egpt');
  const A = join(h, 'conversations', 'whatsapp', 'A');
  mkdirSync(join(A, 'transcripts'), { recursive: true });
  mkdirSync(join(h, 'config'), { recursive: true });
  writeFileSync(join(h, 'config', 'config.yaml'), 'node_name: kg\n');
  writeFileSync(join(A, 'transcript.md'), 'legacy\n');
  writeFileSync(join(A, 'transcript.kg.md'), 'named\n');
  writeFileSync(join(A, 'transcripts', 'T1.md'), 'old\n');
  if (ledger) { mkdirSync(join(h, 'state'), { recursive: true }); writeFileSync(join(h, 'state', 'migrations-applied.json'), JSON.stringify(ledger)); }
  return { h, A };
}

describe('0057 (retired)', () => {
  it('is satisfied and renames nothing, whatever the folders hold', async () => {
    const { h, A } = home();
    const before = [readdirSync(A).sort(), readdirSync(join(A, 'transcripts'))];
    const r = await plan({ egptHome: h, log: () => {} });
    expect(r.satisfied).toBe(true);
    expect([readdirSync(A).sort(), readdirSync(join(A, 'transcripts'))]).toEqual(before);
  });

  it('through the runner: a fresh node records it already satisfied; a node that applied it (kg, do, nu) keeps it done', async () => {
    const fresh = home();
    const results = (await runMigrations({ through: '0057', egptHome: fresh.h, elevated: false, platform: 'win32', log: () => {} })).results;
    expect(results.find((x) => x.id.startsWith('0057'))).toMatchObject({ outcome: 'satisfied' });
    const applied = home(ledgerOf('0057', ['0057']));
    const again = (await runMigrations({ through: '0057', egptHome: applied.h, elevated: false, platform: 'win32', log: () => {} })).results;
    expect(again.find((x) => x.id.startsWith('0057'))).toMatchObject({ outcome: 'in-ledger' });
    expect(readdirSync(applied.A).sort()).toEqual(['transcript.kg.md', 'transcript.md', 'transcripts']);
  });
});
