// The room files follow the sync switch (operator 2026-12-13): when the mode differs from the one recorded in
// state/room-files-mode.json, sync on renames this node's legacy files to node-named ones (what 0057 did once) and sync
// off renames them back; the mode unchanged, nothing is renamed. Never overwriting, no -2 siblings of live files.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { reconcileRoomFiles, planRoomFiles, pointersCard, superCard, readModeRecord } from '../src/room-files-reconcile.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';
import { bodyForMessageId } from '../src/transcript-log.mjs';
import { mediaIndexName } from '../src/media-save.mjs';
import { fillCardPlaceholders } from '../src/conversations-state.mjs';

const MTIME = Date.parse('2026-12-01T15:04:00Z');   // 10:04 in New York
const head = (id) => `---\nname: Fam\nthread_id: ${id}\n---\n\n`;

function profile() {
  const home = mkdtempSync(join(tmpdir(), 'egpt-reconcile-'));
  const put = (rel, text = 'x', mtime = null) => {
    const p = join(home, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text);
    if (mtime) utimesSync(p, mtime / 1000, mtime / 1000);
  };
  const tree = () => {
    const out = {};
    const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[relative(home, p).split('\\').join('/')] = readFileSync(p, 'utf8'); } };
    walk(home);
    delete out['state/room-files-mode.json'];   // the mode record: asserted on its own
    return out;
  };
  return { home, put, tree, exists: (rel) => existsSync(join(home, ...rel.split('/'))) };
}
const run = (p, sync, extra = {}) => {
  const logs = [];
  const r = reconcileRoomFiles({ egptHome: p.home, node: 'kg', sync, known: new Set(['kg', 'do', 'nu']), timeZone: 'America/New_York', log: (l) => logs.push(l), ...extra });
  return { ...r, logs };
};

const F = 'conversations/whatsapp/fam';
function legacyRoom(p) {
  p.put(`${F}/transcript.md`, `${head('T2')}hola\n`);
  p.put(`${F}/transcript-SI+fam.md`, 'side\n');
  p.put(`${F}/transcripts/T1.md`, `${head('T1')}old\n`, MTIME);
  p.put(`${F}/transcripts/T1--SI+fam.md`, 'old side\n', MTIME);
  p.put(`${F}/transcripts/T1.cli/session.jsonl`, '{}');
  p.put(`${F}/directives/config.readonly.yaml`, 'e: {}\n');
  p.put(`${F}/directives/.bak/30-pointers.md.2026`, 'bak');
  p.put(`${F}/directives/30-pointers.md`, 'card');
  p.put(`${F}/renames.log`, 'r\n');
  p.put(`${F}/admin-access.log`, 'a\n');
  p.put(`${F}/media/index.md`, '- line\n');
  p.put(`${F}/media/20261201-150400-an-image-7.jpg`, 'jpg');
  p.put(`${F}/heartbeats/morning.yaml`, 'frequency: 1h\n');
  p.put(`${F}/heartbeats/morning.command.sh`, 'echo\n');
}
const NAMED = {
  [`${F}/transcript.kg.md`]: `${head('T2')}hola\n`,
  [`${F}/transcript-SI+fam.kg.md`]: 'side\n',
  [`${F}/transcripts/transcript.kg.2612011004.md`]: `${head('T1')}old\n`,
  [`${F}/transcripts/transcript-SI+fam.kg.2612011004.md`]: 'old side\n',
  [`${F}/local/cli-stores/T1/session.jsonl`]: '{}',
  [`${F}/directives/config.readonly.kg.yaml`]: 'e: {}\n',
  [`${F}/local/directives.bak/30-pointers.md.2026`]: 'bak',
  [`${F}/directives/30-pointers.md`]: 'card',
  [`${F}/renames.kg.log`]: 'r\n',
  [`${F}/admin-access.kg.log`]: 'a\n',
  [`${F}/media/index.kg.md`]: '- line\n',
  [`${F}/media/20261201-150400-an-image-7.jpg`]: 'jpg',
  [`${F}/heartbeats/morning.yaml`]: 'frequency: 1h\n',   // a beat is never renamed
  [`${F}/heartbeats/morning.kg.command.sh`]: 'echo\n',
};

describe('sync on: legacy names become this node\'s', () => {
  it('every per-node file, archives by mtime in the node\'s zone, stores and backups to local/; counts logged', () => {
    const p = profile();
    legacyRoom(p);
    const before = Object.values(p.tree());
    const r = run(p, true);
    expect(p.tree()).toEqual(NAMED);
    expect(Object.values(p.tree()).sort()).toEqual(before.sort());   // renamed, nothing rewritten
    expect(r).toMatchObject({ moved: 11, failed: 0 });
    const line = r.logs.find((l) => l.startsWith('sync on (no record): 11 room file(s) reconciled to this mode\'s names ('));
    for (const c of ['transcript 2', 'archive 2', 'cli store 1', 'config card 1', 'directives backup 1', 'media index 1', 'renames.log 1', 'admin-access.log 1', 'beat command 1']) expect(line).toContain(c);
  });

  it('another node\'s files are never touched; rooms/ and agents/ folders too', () => {
    const p = profile();
    p.put(`${F}/transcript.nu.md`, 'nu');
    p.put(`${F}/transcript-SI+fam.nu.md`, 'nu side');
    p.put(`${F}/heartbeats/x.nu.command.sh`, 'nu');
    p.put('rooms/acim/transcript.md', 'room');
    p.put('agents/wren/transcript.md', 'agent');
    run(p, true);
    expect(p.tree()).toEqual({
      [`${F}/transcript.nu.md`]: 'nu', [`${F}/transcript-SI+fam.nu.md`]: 'nu side', [`${F}/heartbeats/x.nu.command.sh`]: 'nu',
      'rooms/acim/transcript.kg.md': 'room', 'agents/wren/transcript.kg.md': 'agent',
    });
  });
});

describe('sync off: this node\'s names go back to legacy', () => {
  it('the exact inverse of sync on: archives by their thread_id, stores back beside them, local/ removed when empty', () => {
    const p = profile();
    legacyRoom(p);
    const legacyTree = p.tree();
    run(p, true);
    const r = run(p, false);
    expect(p.tree()).toEqual(legacyTree);
    expect(p.exists(`${F}/local`)).toBe(false);
    expect(r).toMatchObject({ moved: 11, failed: 0 });
  });

  it('only this node\'s files; local/ that holds anything else stays; an archive without a thread_id is left and said', () => {
    const p = profile();
    p.put(`${F}/transcript.nu.md`, 'nu');
    p.put(`${F}/transcript.kg.md`, 'kg');
    p.put(`${F}/local/clone/README`, 'mine');
    p.put(`${F}/transcripts/transcript.kg.2612011004.md`, 'no front matter');
    p.put(`${F}/transcripts/transcript.kg.2612011004-2.md`, `${head('T9')}b`);
    const r = run(p, false);
    expect(p.tree()).toEqual({
      [`${F}/transcript.nu.md`]: 'nu', [`${F}/transcript.md`]: 'kg', [`${F}/local/clone/README`]: 'mine',
      [`${F}/transcripts/transcript.kg.2612011004.md`]: 'no front matter', [`${F}/transcripts/T9.md`]: `${head('T9')}b`,
    });
    expect(r.logs.some((l) => l.includes('transcript.kg.2612011004.md: no thread_id in its front matter - left'))).toBe(true);
  });
});

describe('both ways: idempotent, never overwrites', () => {
  it('a second run renames nothing', () => {
    for (const sync of [true, false]) {
      const p = profile();
      legacyRoom(p);
      run(p, true);
      if (!sync) run(p, false);
      const tree = p.tree();
      const r = run(p, sync);
      expect(r).toMatchObject({ moved: 0, left: 0 });
      expect(r.logs).toEqual([]);
      expect(p.tree()).toEqual(tree);
    }
  });

  it('a taken live name: the transcript is archived, an index or log merges, a generated file goes; never a -2 sibling', () => {
    const p = profile();
    p.put(`${F}/transcript.md`, `${head('T1')}legacy`, MTIME);
    p.put(`${F}/transcript.kg.md`, 'named');
    p.put(`${F}/media/index.md`, '- a\n- b\n');
    p.put(`${F}/media/index.kg.md`, '- b\n- c\n');
    p.put(`${F}/directives/config.readonly.yaml`, 'old card');
    p.put(`${F}/directives/config.readonly.kg.yaml`, 'card');
    run(p, true);
    expect(p.tree()).toEqual({
      [`${F}/transcript.kg.md`]: 'named', [`${F}/transcripts/transcript.kg.2612011004.md`]: `${head('T1')}legacy`,
      [`${F}/media/index.kg.md`]: '- a\n- b\n- c\n', [`${F}/directives/config.readonly.kg.yaml`]: 'card',
    });
  });

  it('the plan is read-only', () => {
    const p = profile();
    legacyRoom(p);
    const tree = p.tree();
    expect(planRoomFiles({ egptHome: p.home, node: 'kg', sync: true, known: new Set(['kg']) }).moves).toHaveLength(11);
    expect(p.tree()).toEqual(tree);
  });
});

describe('old-shape lines, both ways', () => {
  it('a transcript\'s old lines and an index line without #id read the same after each rename', () => {
    const LIVE = ['---', 'name: A', 'thread_id: T1', '---', '', 'An@[A].wa (14:05) #m1: hola', 'qué tal', '', '[ 2026-11-22 ]', '', 'E@[A].kg (14:06): hey', ''].join('\n');
    const INDEX = '- 2026-12-03 20:59 · Roger · audio · [20261203-205947-roger-audio-v1.ogg](20261203-205947-roger-audio-v1.ogg)\n';
    const p = profile();
    p.put(`${F}/transcript.md`, LIVE);
    p.put(`${F}/media/index.md`, INDEX);
    const body = bodyForMessageId(LIVE, 'm1');
    expect(body).toContain('hola');
    run(p, true);
    expect(bodyForMessageId(p.tree()[`${F}/transcript.kg.md`], 'm1')).toBe(body);
    expect(mediaIndexName(p.tree()[`${F}/media/index.kg.md`], 'v1', ['audio', 'voice'])).toBe('20261203-205947-roger-audio-v1.ogg');
    run(p, false);
    expect(bodyForMessageId(p.tree()[`${F}/transcript.md`], 'm1')).toBe(body);
    expect(p.tree()[`${F}/media/index.md`]).toBe(INDEX);
  });
});

describe('sync off on an install with no node-named files: nothing changes at all', () => {
  it('a main-shaped profile is byte-identical after the reconcile', () => {
    const p = profile();
    legacyRoom(p);
    p.put('config/skeletons/room/30-pointers.md', readFileSync(new URL('../config/skeletons/room/30-pointers.md', import.meta.url), 'utf8'));
    p.put('config/agents/identities/super.md', readFileSync(new URL('../config/skeletons/agents/identities/super.md', import.meta.url), 'utf8'));
    const tree = p.tree();
    const stats = Object.keys(tree).map((k) => statSync(join(p.home, k)).mtimeMs);
    const r = run(p, false);
    expect(r.moved).toBe(0);
    expect(p.tree()).toEqual(tree);
    expect(Object.keys(tree).map((k) => statSync(join(p.home, k)).mtimeMs)).toEqual(stats);
    expect(readModeRecord(p.home)).toMatchObject({ mode: 'legacy' });   // the one file written: outside every room
  });
});

// The window: an install that auto-updated to d5e088b8 (2026-12-13 10:50-12:40) ran 0057 and 0058, then got the revert,
// whose legacy code wrote new transcript.md / media/index.md beside the renamed ones.
describe('the window case: 0057 and 0058 ran, then the revert; sync is off', () => {
  const CARD_0058 = ['# Pointers', '', '  ./transcript.{{node_name}}.md  this thread', '  ./transcripts/    older threads', '  ./desktop/        mine — what I\'m working on right now',
    '  ./local/          node-only and rebuildable things go here', '  ./heartbeats/     my schedule — one <name>.{{node_name}}.yaml per beat, run',
    '                    only on this node (a plain <name>.yaml runs on every node);', '                    three kinds:', '                    structural  when:/daily: + command:', ''].join('\n');
  const CARD_MAIN = ['# Pointers', '', '  ./transcript.md   this thread', '  ./transcripts/    older threads', '  ./desktop/        mine — what I\'m working on right now',
    '  ./heartbeats/     my schedule — one <name>.yaml per beat, three kinds:', '                    structural  when:/daily: + command:', ''].join('\n');

  it('the files and the cards come back; what the revert wrote stays live, the older files are archived, merged or dropped', async () => {
    const p = profile();
    p.put(`${F}/transcript.OM.md`, `${head('T2')}before the window\n`);
    p.put(`${F}/transcript.md`, '---\nname: Fam\n---\n\nafter the revert\n');
    p.put(`${F}/transcript-SI+fam.OM.md`, 'side before\n', Date.parse('2026-12-13T16:05:00Z'));
    p.put(`${F}/transcript-SI+fam.md`, 'side after\n');
    p.put(`${F}/directives/config.readonly.yaml`, 'e: { model: new }\n');
    p.put(`${F}/media/index.md`, '- after\n');
    p.put(`${F}/renames.OM.log`, 'r1\n');
    p.put(`${F}/renames.log`, 'r2\n');
    p.put(`${F}/heartbeats/x.OM.command.sh`, 'old\n');
    p.put(`${F}/heartbeats/x.command.sh`, 'new\n');
    p.put(`${F}/local/directives.bak/30-pointers.md.1`, 'b1');
    p.put(`${F}/directives/.bak/30-pointers.md.2`, 'b2');
    p.put(`${F}/transcripts/transcript.OM.2612011004.md`, `${head('T1')}old\n`);
    p.put(`${F}/local/cli-stores/T1/s.jsonl`, '{}');
    p.put(`${F}/directives/config.readonly.OM.yaml`, 'e: {}\n');
    p.put(`${F}/media/index.OM.md`, '- before\n');
    p.put(`${F}/heartbeats/morning.OM.yaml`, 'frequency: 1h\n');
    p.put('config/skeletons/room/30-pointers.md', CARD_0058);
    p.put('config/agents/identities/super.md', 'I know\nthis chat\'s history (my thread) and its folder (I start in it: transcript.{{node_name}}.md,\nfiles/, desktop/).\n');
    p.put('state/migrations-applied.json', JSON.stringify(Object.fromEntries(listMigrations(MIGRATIONS_DIR).filter(({ id }) => id <= '0059').map(({ id }) => [id, { outcome: 'applied', at: '2026-12-13T11:00:00Z' }]))));
    const r = reconcileRoomFiles({ egptHome: p.home, node: 'OM', sync: false, known: new Set(['om']), timeZone: 'America/New_York', log: () => {}, now: () => 0 });
    expect(r.failed).toBe(0);
    const t = p.tree();
    expect(Object.keys(t).filter((k) => k.startsWith(F)).sort()).toEqual([
      'directives/.bak/30-pointers.md.1', 'directives/.bak/30-pointers.md.2', 'directives/config.readonly.yaml', 'heartbeats/morning.yaml', 'heartbeats/x.command.sh',
      'media/index.md', 'renames.log', 'transcript-SI+fam.md', 'transcript.md', 'transcripts/OM-window-2612131105--SI+fam.md', 'transcripts/T1.cli/s.jsonl', 'transcripts/T1.md', 'transcripts/T2.md',
    ].map((k) => `${F}/${k}`));
    expect(t[`${F}/transcript.md`]).toBe('---\nname: Fam\n---\n\nafter the revert\n');
    expect(t[`${F}/transcripts/T2.md`]).toBe(`${head('T2')}before the window\n`);
    expect(t[`${F}/transcripts/OM-window-2612131105--SI+fam.md`]).toBe('side before\n');   // no thread_id: filed by its time
    expect(t[`${F}/transcripts/T1.md`]).toBe(`${head('T1')}old\n`);
    expect(t[`${F}/directives/config.readonly.yaml`]).toBe('e: { model: new }\n');
    expect(t[`${F}/media/index.md`]).toBe('- before\n- after\n');
    expect(t[`${F}/renames.log`]).toBe('r1\nr2\n');
    expect(t[`${F}/heartbeats/x.command.sh`]).toBe('new\n');
    expect(t[`${F}/heartbeats/morning.yaml`]).toBe('frequency: 1h\n');
    expect(t['config/skeletons/room/30-pointers.md']).toBe(CARD_MAIN);
    expect(t['config/skeletons/room/30-pointers.md.bak-sync-1970-01-01T00-00-00-000Z']).toBe(CARD_0058);
    expect(t['config/agents/identities/super.md']).toContain('(I start in it: transcript.md,');
    expect(p.exists(`${F}/local`)).toBe(false);
    expect(readModeRecord(p.home)).toEqual({ mode: 'legacy', at: '1970-01-01T00:00:00.000Z' });
    // the ledger stays as it is: 0057 and 0058 are done there, and they no longer rename anything anywhere
    const said = [];
    await runMigrations({ through: '0058', egptHome: p.home, elevated: false, platform: 'win32', log: (l) => said.push(l), dryRun: true });
    expect(said.join('\n')).toMatch(/0057-each-node-names-its-own-room-files {2}done \(applied/);
    expect(said.join('\n')).toMatch(/0058-the-cards-name-this-nodes-transcript-and-local {2}done \(applied/);
  });
});

describe('only on a change of mode (state/room-files-mode.json)', () => {
  it('no record: reconciled once to the mode and recorded; then the mode unchanged renames nothing', () => {
    const p = profile();
    legacyRoom(p);
    expect(readModeRecord(p.home)).toBeNull();
    run(p, true, { now: () => MTIME });
    expect(readModeRecord(p.home)).toEqual({ mode: 'sync', at: '2026-12-01T15:04:00.000Z' });
    expect(p.tree()).toEqual(NAMED);
  });

  it('sync on and recorded: a legacy transcript.md that arrives later (a peer not in sync) is left and logged, not claimed', () => {
    const p = profile();
    run(p, true);
    p.put(`${F}/transcript.md`, 'a peer still on legacy names');
    p.put(`${F}/media/index.md`, '- theirs\n');
    const r = run(p, true);
    expect(r).toMatchObject({ moved: 0, left: 2 });
    expect(p.tree()).toEqual({ [`${F}/transcript.md`]: 'a peer still on legacy names', [`${F}/media/index.md`]: '- theirs\n' });
    expect(r.logs).toEqual([expect.stringMatching(/^sync on: 2 room file\(s\) not named for this mode, left as they are \(mode unchanged since .+\): transcript 1, media index 1$/)]);
  });

  it('a recorded change of mode reconciles again, and records it', () => {
    const p = profile();
    legacyRoom(p);
    run(p, false);
    expect(readModeRecord(p.home).mode).toBe('legacy');
    const on = run(p, true);
    expect(on.logs.find((l) => l.startsWith('sync on (was off): 12 room file(s) reconciled to this mode\'s names ('))).toContain('beat 1');   // morning.yaml: off was recorded
    expect(readModeRecord(p.home).mode).toBe('sync');
  });

  it('a failure leaves no record: the next start tries again', () => {
    const p = profile();
    p.put(`${F}/transcript.md`, 'x');
    p.put(`${F}/transcript.kg.md`, 'y');
    const r = run(p, true, { timeZone: 'Not/AZone' });   // the archive stamp throws: planned nothing, recorded nothing
    expect(r.moved).toBe(0);
    expect(readModeRecord(p.home)).toBeNull();
  });
});

describe('beats: renamed only when this node changes mode', () => {
  const beatsOf = (p) => Object.keys(p.tree()).filter((k) => k.includes('/heartbeats/')).map((k) => k.split('/').pop()).sort();

  it('recorded off, then on: this node\'s plain beats become <name>.<node>.yaml; one whose node-named file exists stays plain (every node) and is logged', () => {
    const p = profile();
    p.put(`${F}/heartbeats/morning.yaml`, 'a');
    p.put(`${F}/heartbeats/paused.yaml.pausado`, 'b');
    p.put(`${F}/heartbeats/both.yaml`, 'plain');
    p.put(`${F}/heartbeats/both.kg.yaml`, 'mine');
    p.put(`${F}/heartbeats/theirs.nu.yaml`, 'nu');
    run(p, false);
    const r = run(p, true);
    expect(beatsOf(p)).toEqual(['both.kg.yaml', 'both.yaml', 'morning.kg.yaml', 'paused.kg.yaml.pausado', 'theirs.nu.yaml']);
    expect(r.logs.some((l) => l.includes('both.yaml: both.kg.yaml exists - kept, it runs on every node'))).toBe(true);
  });

  it('no record, sync on (kg, do, nu): a plain beat is left — it means every node', () => {
    const p = profile();
    p.put(`${F}/heartbeats/everyone.yaml`, 'a');
    p.put(`${F}/heartbeats/mine.kg.yaml`, 'b');
    run(p, true);
    expect(beatsOf(p)).toEqual(['everyone.yaml', 'mine.kg.yaml']);
  });

  it('turning off: this node\'s <name>.<node>.yaml back to <name>.yaml unless a plain one exists (kept and logged)', () => {
    const p = profile();
    run(p, true);
    p.put(`${F}/heartbeats/mine.kg.yaml`, 'a');
    p.put(`${F}/heartbeats/both.kg.yaml`, 'mine');
    p.put(`${F}/heartbeats/both.yaml`, 'plain');
    p.put(`${F}/heartbeats/theirs.nu.yaml`, 'nu');
    const r = run(p, false);
    expect(beatsOf(p)).toEqual(['both.kg.yaml', 'both.yaml', 'mine.yaml', 'theirs.nu.yaml']);
    expect(r.logs.some((l) => l.includes('both.kg.yaml: both.yaml exists - kept, it runs on this node only'))).toBe(true);
  });
});

describe('the cards follow the mode', () => {
  const repoCard = readFileSync(new URL('../config/skeletons/room/30-pointers.md', import.meta.url), 'utf8');

  it('the repo card is legacy; on gives 0058\'s wording, off gives the repo card back byte for byte', () => {
    expect(repoCard).toMatch(/^ {2}\.\/transcript\.md {3}this thread$/m);
    expect(repoCard).not.toContain('./local/');
    const lines = repoCard.split('\n');
    expect(pointersCard(lines, true)).toEqual(['./transcript.md -> ./transcript.{{node_file}}.md', '+ ./local/', './heartbeats/: <name>.{{node_file}}.yaml']);
    const on = lines.join('\n');
    expect(on).toMatch(/^ {2}\.\/transcript\.\{\{node_file\}\}\.md {2}this thread$/m);
    expect(on).toMatch(/^ {2}\.\/local\/ {10}node-only and rebuildable things go here$/m);
    expect(on).toContain('  ./heartbeats/     my schedule — one <name>.{{node_file}}.yaml per beat, run\n                    only on this node (a plain <name>.yaml runs on every node);\n                    three kinds:\n');
    expect(pointersCard(lines, true)).toEqual([]);
    expect(pointersCard(lines, false)).toEqual(['./transcript.{{node_file}}.md -> ./transcript.md', '- ./local/', './heartbeats/: <name>.yaml']);
    expect(lines.join('\n')).toBe(repoCard);
    expect(pointersCard(lines, false)).toEqual([]);
  });

  it('an operator\'s own wording is left alone', () => {
    const lines = ['  ./transcript.md   my log', '  ./heartbeats/     whatever I wrote'];
    expect(pointersCard(lines, true)).toEqual(['./transcript.md -> ./transcript.{{node_file}}.md']);
    expect(lines[1]).toBe('  ./heartbeats/     whatever I wrote');
  });

  it('the super identity', () => {
    const lines = ['this chat\'s history (my thread) and its folder (I start in it: transcript.md,'];
    expect(superCard(lines, true)).toHaveLength(1);
    expect(lines[0]).toContain('(I start in it: transcript.{{node_file}}.md,');
    expect(superCard(lines, false)).toHaveLength(1);
    expect(lines[0]).toContain('(I start in it: transcript.md,');
    expect(superCard(lines, false)).toEqual([]);
  });

  it('cards in the {{node_name}} wording (before node_file) still turn off; left alone turning on', () => {
    const on = repoCard.split('\n');
    pointersCard(on, true);
    const old = on.join('\n').replaceAll('{{node_file}}', '{{node_name}}');
    let lines = old.split('\n');
    expect(pointersCard(lines, true)).toEqual([]);
    expect(lines.join('\n')).toBe(old);
    expect(pointersCard(lines, false)).toEqual(['./transcript.{{node_name}}.md -> ./transcript.md', '- ./local/', './heartbeats/: <name>.yaml']);
    expect(lines.join('\n')).toBe(repoCard);
    lines = ['(I start in it: transcript.{{node_name}}.md,'];
    expect(superCard(lines, true)).toEqual([]);
    expect(superCard(lines, false)).toEqual(['"I start in it: transcript.{{node_name}}.md," -> transcript.md,']);
    expect(lines[0]).toBe('(I start in it: transcript.md,');
  });

  it('node_name "Leo Mac": the cards name ./transcript.Leo-Mac.md and <name>.Leo-Mac.yaml', () => {
    const lines = repoCard.split('\n');
    pointersCard(lines, true);
    const card = fillCardPlaceholders(lines.join('\n'), { node_name: 'Leo Mac' });
    expect(card).toMatch(/^ {2}\.\/transcript\.Leo-Mac\.md {2}this thread$/m);
    expect(card).toContain('one <name>.Leo-Mac.yaml per beat');
    const sup = ['(I start in it: transcript.md,'];
    superCard(sup, true);
    expect(fillCardPlaceholders(sup[0], { node_name: 'Leo Mac' })).toBe('(I start in it: transcript.Leo-Mac.md,');
  });
});

describe('a node_name with spaces: its room files carry it with \'-\'', () => {
  it('sync on renames transcript.md to transcript.Leo-Mac.md; off renames it back', () => {
    const p = profile();
    p.put(`${F}/transcript.md`, 'x');
    p.put(`${F}/heartbeats/m.command.sh`, 'echo\n');
    p.put(`${F}/transcript.kg.md`, 'kg');
    const leo = { node: 'Leo Mac', known: new Set(['leo mac', 'kg']) };
    expect(run(p, true, leo)).toMatchObject({ moved: 2, failed: 0 });
    expect(p.tree()).toEqual({ [`${F}/transcript.Leo-Mac.md`]: 'x', [`${F}/heartbeats/m.Leo-Mac.command.sh`]: 'echo\n', [`${F}/transcript.kg.md`]: 'kg' });
    expect(run(p, false, leo)).toMatchObject({ moved: 2, failed: 0 });
    expect(p.tree()).toEqual({ [`${F}/transcript.md`]: 'x', [`${F}/heartbeats/m.command.sh`]: 'echo\n', [`${F}/transcript.kg.md`]: 'kg' });
  });
});
