// A beat file carries its node's name once folders sync in place: markPlainBeats (spine, each beat read) and migration 0060.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { planBeatMarks, markPlainBeats, pointersCard, BEAT_ON, BEAT_ON_OLD, BEAT_OFF } from '../src/room-files-reconcile.mjs';
import { plan } from '../migrations/0060-a-beat-runs-on-the-node-that-holds-it.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

const homes = [];
afterEach(() => { while (homes.length) rmSync(homes.pop(), { recursive: true, force: true }); });
const put = (p, text = 'frequency: 1h\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const ls = (p) => (existsSync(p) ? readdirSync(p).sort() : []);
const known = new Set(['kg', 'nu']);

function home() {
  const h = mkdtempSync(join(tmpdir(), 'egpt-beats-'));
  homes.push(h);
  return h;
}

describe('markPlainBeats', () => {
  it('a plain beat (and a paused one) gets this node\'s name; named ones, other nodes\' and artifacts stay', () => {
    const hb = join(home(), 'heartbeats');
    for (const f of ['a.yaml', 'b.yaml.pausado', 'c.kg.yaml', 'd.nu.yaml', 'e.sync-conflict-20261217-101500-NUNODE7.yaml', 'a.command.sh', 'notes.md']) put(join(hb, f));
    expect(markPlainBeats(hb, 'kg', known)).toBe(2);
    expect(ls(hb)).toEqual(['a.command.sh', 'a.kg.yaml', 'b.kg.yaml.pausado', 'c.kg.yaml', 'd.nu.yaml', 'e.sync-conflict-20261217-101500-NUNODE7.yaml', 'notes.md']);
  });

  it('never overwrites: a plain beat beside its node-named twin is left and reported; a second run renames nothing', () => {
    const hb = join(home(), 'heartbeats');
    put(join(hb, 'x.yaml'), 'plain'); put(join(hb, 'x.kg.yaml'), 'mine');
    const said = [];
    expect(markPlainBeats(hb, 'kg', known, (l) => said.push(l))).toBe(0);
    expect(readFileSync(join(hb, 'x.kg.yaml'), 'utf8')).toBe('mine');
    expect(ls(hb)).toEqual(['x.kg.yaml', 'x.yaml']);
    expect(said.join('\n')).toMatch(/x\.kg\.yaml exists - left plain/);
    expect(planBeatMarks(join(hb, 'nope'), 'kg', known)).toEqual({ moves: [], notes: [] });
  });
});

describe('the pointers card', () => {
  it('the old sync wording ("a plain <name>.yaml runs on every node") becomes the marking wording, and back off', () => {
    const card = (beat) => ['# Pointers', '', `  ./heartbeats/     ${beat[0]}`, ...beat.slice(1).map((l) => `                    ${l}`), '                    structural  when:', ''];
    const lines = card(BEAT_ON_OLD);
    expect(pointersCard(lines, true).join()).toMatch(/spine marks/);
    expect(lines).toEqual(card(BEAT_ON));
    expect(pointersCard(lines, true)).toEqual([]);
    expect(pointersCard(lines, false).join()).toMatch(/<name>\.yaml/);
    expect(lines.join('\n')).toContain(BEAT_OFF);
  });
});

describe('migration 0060', () => {
  function world(cfg = 'node_name: kg\npeer_nodes: [nu]\n') {
    const h = home();
    put(join(h, 'config', 'config.yaml'), cfg);
    put(join(h, 'conversations', 'whatsapp', 'Group One', 'heartbeats', 'morning.yaml'));
    put(join(h, 'conversations', 'whatsapp', 'Group One', 'heartbeats', 'paused.yaml.pausado'));
    put(join(h, 'conversations', 'whatsapp', 'Group One', 'heartbeats', 'both.yaml'), 'plain');
    put(join(h, 'conversations', 'whatsapp', 'Group One', 'heartbeats', 'both.kg.yaml'), 'mine');
    put(join(h, 'conversations', 'telegram', 'Chat', 'heartbeats', 'x.nu.yaml'), 'nu');
    put(join(h, 'agents', 'wren', 'heartbeats', 'tick.yaml'));
    put(join(h, 'config', 'skeletons', 'room', '30-pointers.md'), ['# Pointers', '', `  ./heartbeats/     ${BEAT_ON_OLD[0]}`, ...BEAT_ON_OLD.slice(1).map((l) => `                    ${l}`), ''].join('\n'));
    return h;
  }
  const ctx = (h) => ({ id: '0060', egptHome: h, repo: h, dryRun: false, log: () => {}, backup: (p) => { writeFileSync(`${p}.bak`, readFileSync(p)); } });
  const beats = (h, ...p) => ls(join(h, ...p, 'heartbeats'));

  it('renames every plain beat on this node, never over a file, updates the card, and is then satisfied', async () => {
    const h = world();
    const p = await plan(ctx(h));
    expect(p.satisfied).toBe(false);
    expect(beats(h, 'conversations', 'whatsapp', 'Group One')).toEqual(['both.kg.yaml', 'both.yaml', 'morning.yaml', 'paused.yaml.pausado']);
    await p.apply();
    expect(beats(h, 'conversations', 'whatsapp', 'Group One')).toEqual(['both.kg.yaml', 'both.yaml', 'morning.kg.yaml', 'paused.kg.yaml.pausado']);
    expect(readFileSync(join(h, 'conversations', 'whatsapp', 'Group One', 'heartbeats', 'both.kg.yaml'), 'utf8')).toBe('mine');
    expect(beats(h, 'conversations', 'telegram', 'Chat')).toEqual(['x.nu.yaml']);
    expect(beats(h, 'agents', 'wren')).toEqual(['tick.kg.yaml']);
    expect(readFileSync(join(h, 'config', 'skeletons', 'room', '30-pointers.md'), 'utf8')).toContain(BEAT_ON[1]);
    const again = await plan(ctx(h));
    expect(again.satisfied).toBe(true);
    expect(again.notes.join('\n')).toMatch(/both\.kg\.yaml exists - left plain/);
  });

  it('does nothing when node names are off (no node_name)', async () => {
    const h = world('tokens: x\n');
    expect((await plan(ctx(h))).satisfied).toBe(true);
    expect(beats(h, 'agents', 'wren')).toEqual(['tick.yaml']);
  });

  it('is in the runner\'s list, after 0059', () => {
    const ids = listMigrations(MIGRATIONS_DIR).map((m) => m.id ?? m.file ?? m);
    expect(JSON.stringify(ids)).toContain('0060');
    expect(typeof runMigrations).toBe('function');
  });
});
