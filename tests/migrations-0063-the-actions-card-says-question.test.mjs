// tests/migrations-0063-the-actions-card-says-question.test.mjs — migrations/0063-the-actions-card-says-question.mjs.
//
// The fixture is the REPO's actions card with 0063's two additions taken out: what a node's card is before it.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, EDITS } from '../migrations/0063-the-actions-card-says-question.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

const ROOM = ['config', 'skeletons', 'room'];
const NAME = '10-actions.md';
const REPO = readFileSync(join(import.meta.dirname, '..', ...ROOM, NAME), 'utf8');
const [LINE, PARA] = EDITS;
const OLD = REPO
  .replace(`    ${LINE.lines[1]}\n`, '')
  .replace(PARA.lines.slice(0, 3).join('\n') + '\n', '');

function home(card = OLD) {
  const h = join(mkdtempSync(join(tmpdir(), 'egpt-0063-')), '.egpt');
  mkdirSync(join(h, ...ROOM), { recursive: true });
  if (card !== null) writeFileSync(join(h, ...ROOM, NAME), card);
  return h;
}
const read = (h) => readFileSync(join(h, ...ROOM, NAME), 'utf8');
const ctxFor = (h) => ({ egptHome: h, log: () => {} });
const vaults = (h) => (existsSync(join(h, 'disposable')) ? readdirSync(join(h, 'disposable')) : []);

describe('0063 on the card as shipped before /question', () => {
  it('REPRODUCE: the old card lacks /question, the repo card carries it', async () => {
    expect(OLD).not.toBe(REPO);
    expect(OLD).not.toContain('/question');
    expect(REPO).toContain('    /question #<id> <text>');
    expect((await plan(ctxFor(home()))).satisfied).toBe(false);
  });

  it("apply: exactly the two additions, the card becomes the repo's, backup holds the original, a re-plan is satisfied", async () => {
    const h = home();
    await (await plan(ctxFor(h))).apply();
    expect(read(h)).toBe(REPO);
    const v = vaults(h);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^migration-0063-\d{8}T\d{6}$/);
    expect(readFileSync(join(h, 'disposable', v[0], ...ROOM, NAME), 'utf8')).toBe(OLD);
    expect(await plan(ctxFor(h))).toMatchObject({ satisfied: true });
  });

  it('running twice changes nothing', async () => {
    const h = home();
    await (await plan(ctxFor(h))).apply();
    const once = read(h);
    const again = await plan(ctxFor(h));
    expect(again.satisfied).toBe(true);
    expect(read(h)).toBe(once);
    expect(vaults(h)).toHaveLength(1);
  });

  it('a CRLF card keeps CRLF', async () => {
    const h = home(OLD.replace(/\n/g, '\r\n'));
    await (await plan(ctxFor(h))).apply();
    expect(read(h)).toBe(REPO.replace(/\n/g, '\r\n'));
  });

  it("an operator edit near one anchor: only the other addition is made, the edit stays", async () => {
    const mine = OLD.replace('A `/reply` runs on', 'My own `/reply` rule runs on');
    const h = home(mine);
    await (await plan(ctxFor(h))).apply();
    expect(read(h)).toBe(mine.replace('    /reply #<id> <text>\n', '    /reply #<id> <text>\n    /question #<id> <text>\n'));
  });
});

describe('0063 is satisfied where it has nothing to do, and touches nothing', () => {
  it('already there', async () => {
    const h = home(REPO);
    expect(await plan(ctxFor(h))).toMatchObject({ satisfied: true });
    expect(vaults(h)).toEqual([]);
  });

  it("no anchors: the operator's own card, left alone", async () => {
    const h = home('# Mine\n');
    expect(await plan(ctxFor(h))).toMatchObject({ satisfied: true });
    expect(read(h)).toBe('# Mine\n');
    expect(vaults(h)).toEqual([]);
  });

  it('no card on this node', async () => {
    expect(await plan(ctxFor(home(null)))).toMatchObject({ satisfied: true });
  });
});

describe('0063 refuses, naming the place', () => {
  it('a card that is not valid UTF-8', async () => {
    const h = home();
    writeFileSync(join(h, ...ROOM, NAME), Buffer.from([0x20, 0x2e, 0x2f, 0xff, 0xfe, 0x0a]));
    await expect(plan(ctxFor(h))).rejects.toThrow(/0063 refuses: .*10-actions\.md is not valid UTF-8/);
  });

  it('a card changed between plan and apply: nothing written, no backup', async () => {
    const h = home();
    const p = await plan(ctxFor(h));
    writeFileSync(join(h, ...ROOM, NAME), OLD + '\nmine\n');
    await expect(p.apply()).rejects.toThrow(/0063 refuses: .*10-actions\.md changed since it was planned - re-run/);
    expect(read(h)).toBe(OLD + '\nmine\n');
    expect(vaults(h)).toEqual([]);
  });
});

describe('0063 through the runner', () => {
  it('applied and recorded, then in the ledger', async () => {
    const h = home();
    mkdirSync(join(h, 'state'), { recursive: true });
    const earlier = listMigrations(MIGRATIONS_DIR).filter(({ id }) => id < '0063');
    writeFileSync(join(h, 'state', 'migrations-applied.json'),
      JSON.stringify(Object.fromEntries(earlier.map(({ id }) => [id, { outcome: 'applied', at: '2026-12-21T00:00:00Z' }]))));
    const run = () => runMigrations({ through: '0063', egptHome: h, elevated: false, platform: 'win32', log: () => {} });
    const first = await run();
    expect(first.exitCode).toBe(0);
    expect(first.results.at(-1)).toMatchObject({ id: '0063-the-actions-card-says-question', outcome: 'applied' });
    expect(read(h)).toBe(REPO);
    expect((await run()).results.at(-1).outcome).toBe('in-ledger');
  });
});
