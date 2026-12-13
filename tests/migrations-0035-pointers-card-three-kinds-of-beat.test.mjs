// tests/migrations-0035-pointers-card-three-kinds-of-beat.test.mjs — migrations/0035-the-pointers-card-names-three-kinds-of-beat.mjs.
//
// Same shape as 0030's test (the same card line, replaced now rather than added). The card is a table
// a being reads, so the assertions are on the FULL text: the block replaces 0030's line in place, at
// that line's own indent and description column, with the card's own line endings. The fixture is the
// profile card as 0033 left it (CRLF, 0030's ./heartbeats/ line, the browser paragraph, the mounts).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, HEAD, REST } from '../migrations/0035-the-pointers-card-names-three-kinds-of-beat.mjs';
import { PARAGRAPH } from '../migrations/0032-the-pointers-card-says-ask-the-spine-for-the-browser.mjs';
import { BLOCK as MOUNTS } from '../migrations/0033-the-pointers-card-names-the-read-only-mounts.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

const crlf = (lines) => lines.map((l) => `${l}\r\n`).join('');

const OLD_LINE = '  ./heartbeats/     my schedule — one <name>.yaml per beat, turns only (agent: + prompt:)';
const CARD_LINES = [
  '# Pointers',
  '',
  '  ./transcript.md   this thread',
  '  ./transcripts/    older threads',
  '  ./directives/     my actions, pointers, rules',
  '  ./media/          files from this chat',
  '  ./files/          the operator\'s shelf — what /inject leaves here for me',
  '  ./desktop/        mine — what I\'m working on right now',
  OLD_LINE,
  '  ./scripts/        *.x.md textecutables — when asked to DO something, look',
  '                    here first and carry out the steps with my own tools',
  '',
  ...MOUNTS,
  '',
  '  chrome            {{chrome.bin}}',
  '  chrome profile    {{chrome.profile_dir}}  (--user-data-dir for CDP)',
  '',
  ...PARAGRAPH,
  '',
  'If I don\'t know something, I look before I say so.',
];
// The block as the repo card carries it: 0030's line's own indent and column (20).
const NEW_BLOCK = [
  '  ./heartbeats/     my schedule — one <name>.yaml per beat, three kinds:',
  '                    structural  when:/daily: + command:, run as me in my box;',
  '                                post: "{stdout}" says its output in this chat',
  '                    browser     browser: true + agent: + prompt:',
  '                    pure AI     agent: + prompt:',
];
const LINE_NO = CARD_LINES.indexOf(OLD_LINE) + 1;
const replaced = (lines) => lines.flatMap((l) => (l === OLD_LINE ? NEW_BLOCK : [l]));
const CARD = crlf(CARD_LINES);
const AFTER = crlf(replaced(CARD_LINES));

function home({ card = CARD } = {}) {
  const h = join(mkdtempSync(join(tmpdir(), 'egpt-0035-')), '.egpt');
  mkdirSync(join(h, 'config', 'skeletons', 'room'), { recursive: true });
  if (card !== null) writeFileSync(cardPath(h), card);
  return h;
}
const cardPath = (h) => join(h, 'config', 'skeletons', 'room', '30-pointers.md');
const ctxFor = (h) => ({ egptHome: h, log: () => {}, backup: (f) => { const to = `${f}.bak-0035-test`; writeFileSync(to, readFileSync(f)); return to; } });
const baks = (h) => readdirSync(join(h, 'config', 'skeletons', 'room')).filter((f) => f.includes('.bak-'));

describe('0035 on a card that still says "turns only"', () => {
  it('REPRODUCE: the profile card tells a being its heartbeats are turns only — no command, no browser', async () => {
    const h = home();
    const text = readFileSync(cardPath(h), 'utf8');
    expect(text).toContain('turns only (agent: + prompt:)');
    expect(text).not.toMatch(/structural|browser: true/);
    expect((await plan(ctxFor(h))).satisfied).toBe(false);
  });

  it('plans the one line replaced in place by the block, at the line\'s own column', async () => {
    const h = home();
    const p = await plan(ctxFor(h));
    expect(p.changes).toEqual([
      `${cardPath(h)}:${LINE_NO}  the ./heartbeats/ line names the three kinds of beat (1 line -> 5):`,
      `  - ${OLD_LINE}`,
      ...NEW_BLOCK.map((l) => `  + ${l}`),
      'a being\'s command: beat now runs in its box, and browser: true starts the browser before its turn (src/spine/heartbeat-loader.mjs) - a being that is told "turns only" never writes either',
      'backup first, beside it: <file>.bak-0035-<timestamp>',
    ]);
  });

  it('apply: byte-identical apart from that line - CRLF kept, the table still a table - and a re-plan reads satisfied', async () => {
    const h = home();
    const ctx = ctxFor(h);
    await (await plan(ctx)).apply();
    const out = readFileSync(cardPath(h), 'utf8');
    expect(out).toBe(AFTER);
    const cols = out.split('\r\n').filter((l) => /^\s+\.\//.test(l)).map((l) => /^(\s+\.\/\S+\s+)/.exec(l)[1].length);
    expect(new Set(cols).size).toBe(1);
    expect(readFileSync(`${cardPath(h)}.bak-0035-test`, 'utf8')).toBe(CARD);
    expect(await plan(ctx)).toMatchObject({ satisfied: true });
  });

  it('a card with LF endings keeps LF', async () => {
    const h = home({ card: CARD_LINES.join('\n') + '\n' });
    await (await plan(ctxFor(h))).apply();
    expect(readFileSync(cardPath(h), 'utf8')).toBe(replaced(CARD_LINES).join('\n') + '\n');
  });

  it('a card in a DIFFERENT style (0030 matched it): the block keeps that line\'s indent and column', async () => {
    const h = home({ card: crlf(['# Pointers', '', '    ./transcript.md  this thread', '    ./heartbeats/    my schedule — one <name>.yaml per beat, turns only (agent: + prompt:)', '', 'I look.']) });
    await (await plan(ctxFor(h))).apply();
    const col = ' '.repeat(21);
    expect(readFileSync(cardPath(h), 'utf8')).toBe(crlf([
      '# Pointers',
      '',
      '    ./transcript.md  this thread',
      `    ./heartbeats/    ${HEAD}`,
      ...REST.map((r) => `${col}${r}`),
      '',
      'I look.',
    ]));
  });
});

describe('0035 is satisfied where it has nothing to do', () => {
  it('the card already names the three kinds', async () => {
    const h = home({ card: AFTER });
    const p = await plan(ctxFor(h));
    expect(p.satisfied).toBe(true);
    expect(p.notes[0]).toBe(`${cardPath(h)} already names the three kinds of beat`);
    expect(readFileSync(cardPath(h), 'utf8')).toBe(AFTER);
  });

  it('the ./heartbeats/ line is in the operator\'s own words - left alone, with a note', async () => {
    const mine = '  ./heartbeats/     my reminders, whatever I like';
    const h = home({ card: crlf(CARD_LINES.map((l) => (l === OLD_LINE ? mine : l))) });
    const p = await plan(ctxFor(h));
    expect(p.satisfied).toBe(true);
    expect(p.notes[0]).toBe(`${cardPath(h)}:${LINE_NO} describes ./heartbeats/ in words that are not 0030's - the operator's own, left alone: my reminders, whatever I like`);
  });

  it('no ./heartbeats/ line at all, or no card on this node', async () => {
    const without = home({ card: crlf(CARD_LINES.filter((l) => l !== OLD_LINE)) });
    expect(await plan(ctxFor(without))).toMatchObject({ satisfied: true });
    const none = home({ card: null });
    expect(await plan(ctxFor(none))).toMatchObject({ satisfied: true });
    expect(existsSync(cardPath(none))).toBe(false);
  });
});

describe('0035 refuses, naming the place', () => {
  it('a card that is not valid UTF-8', async () => {
    const h = home();
    writeFileSync(cardPath(h), Buffer.from([0x20, 0x2e, 0x2f, 0xff, 0xfe, 0x0a]));
    await expect(plan(ctxFor(h))).rejects.toThrow(/0035 refuses: .* is not valid UTF-8/);
  });

  it('the card changed between plan and apply', async () => {
    const h = home();
    const p = await plan(ctxFor(h));
    writeFileSync(cardPath(h), CARD.replace('# Pointers', '# Pointers (mine)'));
    await expect(p.apply()).rejects.toThrow(/0035 refuses: .*30-pointers\.md changed since it was planned - re-run/);
    expect(baks(h)).toEqual([]);
  });
});

describe('0035 through the runner', () => {
  // A real node's ledger, so the runner never loads an earlier migration against this minimal
  // fixture (not a whole node, and not meant to satisfy them) - 0029's pattern.
  function withLedger(h) {
    mkdirSync(join(h, 'state'), { recursive: true });
    const earlier = listMigrations(MIGRATIONS_DIR).filter(({ id }) => id < '0035');
    writeFileSync(join(h, 'state', 'migrations-applied.json'),
      JSON.stringify(Object.fromEntries(earlier.map(({ id }) => [id, { outcome: 'applied', at: '2026-09-28T00:00:00Z' }]))));
    return h;
  }
  const ledger = (h) => JSON.parse(readFileSync(join(h, 'state', 'migrations-applied.json'), 'utf8'))['0035-the-pointers-card-names-three-kinds-of-beat'].outcome;

  it('applied and recorded, the block in place, a backup beside the card', async () => {
    const h = withLedger(home());
    const { exitCode } = await runMigrations({ through: '0035', egptHome: h, elevated: false, platform: 'win32', log: () => {} });
    expect(exitCode).toBe(0);
    expect(ledger(h)).toBe('applied');
    expect(readFileSync(cardPath(h), 'utf8')).toBe(AFTER);
    expect(baks(h).filter((f) => f.startsWith('30-pointers.md.bak-0035-'))).toHaveLength(1);
  });

  it('a card that already names them: recorded as already satisfied, nothing touched', async () => {
    const h = withLedger(home({ card: AFTER }));
    const { exitCode } = await runMigrations({ through: '0035', egptHome: h, elevated: false, platform: 'win32', log: () => {} });
    expect(exitCode).toBe(0);
    expect(ledger(h)).toBe('already-satisfied');
    expect(baks(h)).toEqual([]);
  });

  it('the REPO\'s card already carries the block, in 0030\'s place, and the migration never touches it', async () => {
    const repoCard = join(import.meta.dirname, '..', 'config', 'skeletons', 'room', '30-pointers.md');
    const before = readFileSync(repoCard);
    const text = before.toString('utf8');
    expect(text).toContain(NEW_BLOCK.slice(1).join('\n'));   // the kinds; the head is 0058's since 2026-12-12 (a beat named for its node)
    expect(text).toContain('  ./heartbeats/     my schedule — one <name>.{{node_name}}.yaml per beat, run');
    expect(text).not.toContain('turns only');
    expect(text.indexOf('  ./heartbeats/')).toBeGreaterThan(text.indexOf('  ./desktop/'));
    await runMigrations({ through: '0035', egptHome: withLedger(home()), elevated: false, platform: 'win32', log: () => {} });
    expect(readFileSync(repoCard).equals(before)).toBe(true);
  });
});
