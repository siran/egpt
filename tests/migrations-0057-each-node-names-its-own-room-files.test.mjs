// tests/migrations-0057-each-node-names-its-own-room-files.test.mjs — migrations/0057-each-node-names-its-own-room-files.mjs.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { plan } from '../migrations/0057-each-node-names-its-own-room-files.mjs';
import { parseFrontMatter } from '../src/transcript-meta.mjs';
import { bodyForMessageId } from '../src/transcript-log.mjs';

const ctxFor = (h) => ({ egptHome: h, log: () => {} });
const AT = new Date('2026-11-23T03:30:40Z');        // 22:30 on 11-22 in New York
const LIVE = ['---', 'name: A', 'thread_id: T1', '---', '', 'An@[A].wa (14:05) #m1: hola', 'qué tal', '', '[ 2026-11-22 ]', '', 'E@[A].kg (14:06): hey', ''].join('\n');

function home({ config = 'node_name: kg\ndefault_time_zone: America/New_York\npeer_nodes: [kg, do, nu]\n', tree = {} } = {}) {
  const h = join(mkdtempSync(join(tmpdir(), 'egpt-0057-')), '.egpt');
  if (config != null) { mkdirSync(join(h, 'config'), { recursive: true }); writeFileSync(join(h, 'config', 'config.yaml'), config); }
  for (const [rel, text] of Object.entries(tree)) {
    const p = join(h, ...rel.split('/'));
    mkdirSync(text === null ? p : dirname(p), { recursive: true });
    if (text !== null) { writeFileSync(p, text); utimesSync(p, AT, AT); }
  }
  return h;
}
const ls = (h, rel) => readdirSync(join(h, ...rel.split('/'))).sort();
const read = (h, rel) => readFileSync(join(h, ...rel.split('/')), 'utf8');

const U1 = '0b6f1c1e-1111-4a2b-9c3d-000000000001', U2 = '0b6f1c1e-1111-4a2b-9c3d-000000000002';
const A = 'conversations/whatsapp/A';

describe('0057', () => {
  it('REPRODUCE: renames this node\'s files to the node-named shape, content intact; another node\'s files stay; a re-plan is satisfied', async () => {
    const h = home({ tree: {
      [`${A}/transcript.md`]: LIVE,
      [`${A}/transcript-SI+A.md`]: 'side\n',
      [`${A}/transcript-e.An.md`]: 'dotted key\n',
      [`${A}/transcript-x.nu.md`]: 'nu\n',
      [`${A}/transcript.nu.md`]: 'nu live\n',
      [`${A}/transcripts/${U1}.md`]: 'old thread\n',
      [`${A}/transcripts/${U1}--SI+A.md`]: 'old side\n',
      [`${A}/transcripts/${U2}.md`]: 'older thread, same minute\n',
      [`${A}/transcripts/${U1}.cli`]: null,
      [`${A}/directives/config.readonly.yaml`]: 'card\n',
      [`${A}/directives/30-pointers.md`]: 'pointers\n',
      [`${A}/renames.log`]: 'a -> b\n',
      [`${A}/media/index.md`]: '- index\n',
      [`${A}/media/20261209-143303-an-image-117886.jpg`]: 'jpg',
      [`${A}/heartbeats/a.yaml`]: 'frequency: 1h\n',
      [`${A}/heartbeats/b.kg.yaml`]: 'frequency: 2h\n',
      [`${A}/heartbeats/c.nu.yaml`]: 'frequency: 3h\n',
      [`${A}/heartbeats/morning.v2.yaml`]: 'frequency: 4h\n',
      [`${A}/heartbeats/d.yaml.pausado`]: 'frequency: 5h\n',
      [`${A}/heartbeats/archive/e.yaml`]: 'frequency: 6h\n',
      'rooms/acim/transcript.md': 'room\n',
      'agents/wren/transcript.md': 'agent\n',
    } });
    const p = await plan(ctxFor(h));
    expect(p.satisfied).toBe(false);
    expect(p.changes).toEqual([
      'rename 15 in 3 folders:',
      '  renames.log -> renames.kg.log: 1',
      '  transcript-<key>.md -> transcript-<key>.kg.md: 2',
      '  transcript.md -> transcript.kg.md: 3',
      '  transcripts/<thread>.md -> transcripts/transcript[-<key>].kg.<yymmddhhmm>.md (mtime, America/New_York): 3',
      '  transcripts/<thread>.cli/ -> local/cli-stores/<thread>/: 1',
      '  directives/config.readonly.yaml -> directives/config.readonly.kg.yaml: 1',
      '  media/index.md -> media/index.kg.md: 1',
      '  heartbeats/<name>.yaml -> heartbeats/<name>.kg.yaml: 3',
      expect.stringContaining('transcript.kg.2611222230.md is taken - transcript.kg.2611222230-2.md'),
    ]);
    await p.apply();

    expect(ls(h, A)).toEqual(['directives', 'heartbeats', 'local', 'media', 'renames.kg.log', 'transcript-SI+A.kg.md', 'transcript-e.An.kg.md', 'transcript-x.nu.md', 'transcript.kg.md', 'transcript.nu.md', 'transcripts']);
    expect(read(h, `${A}/transcript.kg.md`)).toBe(LIVE);
    expect(read(h, `${A}/transcript.nu.md`)).toBe('nu live\n');
    expect(ls(h, `${A}/transcripts`)).toEqual(['transcript-SI+A.kg.2611222230.md', 'transcript.kg.2611222230-2.md', 'transcript.kg.2611222230.md']);
    expect(ls(h, `${A}/local/cli-stores`)).toEqual([U1]);
    expect(read(h, `${A}/transcripts/transcript.kg.2611222230.md`)).toBe('old thread\n');
    expect(read(h, `${A}/transcripts/transcript.kg.2611222230-2.md`)).toBe('older thread, same minute\n');
    expect(read(h, `${A}/transcripts/transcript-SI+A.kg.2611222230.md`)).toBe('old side\n');
    expect(ls(h, `${A}/directives`)).toEqual(['30-pointers.md', 'config.readonly.kg.yaml']);
    expect(ls(h, `${A}/media`)).toEqual(['20261209-143303-an-image-117886.jpg', 'index.kg.md']);
    expect(ls(h, `${A}/heartbeats`)).toEqual(['a.kg.yaml', 'archive', 'b.kg.yaml', 'c.nu.yaml', 'd.kg.yaml.pausado', 'morning.v2.kg.yaml']);
    expect(ls(h, `${A}/heartbeats/archive`)).toEqual(['e.yaml']);
    expect(read(h, 'rooms/acim/transcript.kg.md')).toBe('room\n');
    expect(read(h, 'agents/wren/transcript.kg.md')).toBe('agent\n');

    const again = await plan(ctxFor(h));
    expect(again.satisfied).toBe(true);
  });

  it('the rest a node writes for itself: CLI stores and directives backups into local/, the command file and the ayde audit log named for the node', async () => {
    const h = home({ tree: {
      [`${A}/transcripts/${U1}.cli/projects/p/${U1}.jsonl`]: 'memory\n',
      [`${A}/directives/.bak/10-actions.md.2026-11-01T00-00-00-000Z`]: 'old card\n',
      [`${A}/heartbeats/primo.command.sh`]: 'echo x\n',
      [`${A}/heartbeats/segundo.nu.command.sh`]: 'echo y\n',
      [`${A}/admin-access.log`]: 'tina viewed\n',
    } });
    const p = await plan(ctxFor(h));
    expect(p.changes).toEqual([
      'rename 4 in 1 folders:',
      '  admin-access.log -> admin-access.kg.log: 1',
      '  transcripts/<thread>.cli/ -> local/cli-stores/<thread>/: 1',
      '  directives/.bak/ -> local/directives.bak/: 1',
      '  heartbeats/<name>.command.sh -> heartbeats/<name>.kg.command.sh: 1',
    ]);
    await p.apply();
    expect(read(h, `${A}/local/cli-stores/${U1}/projects/p/${U1}.jsonl`)).toBe('memory\n');
    expect(read(h, `${A}/local/directives.bak/10-actions.md.2026-11-01T00-00-00-000Z`)).toBe('old card\n');
    expect(ls(h, `${A}/directives`)).toEqual([]);
    expect(ls(h, `${A}/heartbeats`)).toEqual(['primo.kg.command.sh', 'segundo.nu.command.sh']);
    expect(read(h, `${A}/admin-access.kg.log`)).toBe('tina viewed\n');
    expect((await plan(ctxFor(h))).satisfied).toBe(true);
  });

  it('old-shape transcript lines still parse in the renamed file', async () => {
    const h = home({ tree: { [`${A}/transcript.md`]: LIVE } });
    await (await plan(ctxFor(h))).apply();
    const text = read(h, `${A}/transcript.kg.md`);
    expect(parseFrontMatter(text).thread_id).toBe('T1');
    expect(bodyForMessageId(text, 'm1')).toBe('hola\nqué tal');
  });

  it('never overwrites: a taken name takes the next -N (a beat stays this node\'s)', async () => {
    const h = home({ tree: {
      [`${A}/transcript.md`]: 'legacy\n', [`${A}/transcript.kg.md`]: 'already\n',
      [`${A}/heartbeats/f.yaml`]: 'frequency: 1h\n', [`${A}/heartbeats/f.kg.yaml`]: 'frequency: 2h\n',
    } });
    await (await plan(ctxFor(h))).apply();
    expect(read(h, `${A}/transcript.kg.md`)).toBe('already\n');
    expect(read(h, `${A}/transcript.kg-2.md`)).toBe('legacy\n');
    expect(read(h, `${A}/heartbeats/f.kg.yaml`)).toBe('frequency: 2h\n');
    expect(read(h, `${A}/heartbeats/f-2.kg.yaml`)).toBe('frequency: 1h\n');
    expect((await plan(ctxFor(h))).satisfied).toBe(true);
  });

  it('UTC stamps when the node has no default_time_zone', async () => {
    const h = home({ config: 'node_name: nu\n', tree: { [`${A}/transcripts/${U1}.md`]: 'x\n' } });
    await (await plan(ctxFor(h))).apply();
    expect(ls(h, `${A}/transcripts`)).toEqual(['transcript.nu.2611230330.md']);
  });

  it('satisfied with no folders; refuses, naming the key, when there are files and no node_name', async () => {
    expect((await plan(ctxFor(home()))).satisfied).toBe(true);
    await expect(plan(ctxFor(home({ config: 'peer_nodes: [kg]\n', tree: { [`${A}/transcript.md`]: 'x' } })))).rejects.toThrow(/node_name/);
  });
});
