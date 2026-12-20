// room-archive-of.test.mjs — which files of a folder's transcripts/ are the archives of a live transcript (room-core archiveOf):
// the ones rollTranscript made from it (same base name, then the stamp, -N when taken), not another node's, not another
// side room's; node-less names (sync off, or from before it was turned on) go to the chat they say, once.
import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { archiveOf, transcriptFile, transcriptArchiveStem } from '../src/room-core.mjs';

const AT = Date.UTC(2026, 11, 4, 12, 30), LATER = AT + 86_400_000;
const arch = (key, node, at = AT, threadId = 't1') => `${transcriptArchiveStem(key, at, { node, timeZone: 'UTC', threadId })}.md`;
const names = (live, all, node) => all.filter((n) => archiveOf(live, n, node)).sort();

describe('archiveOf, sync on (two nodes, a base chat and a split)', () => {
  const kgBase = arch(null, 'kg'), nuBase = arch(null, 'nu'), kgSplit = arch('Some split', 'kg'), nuSplit = arch('Some split', 'nu');
  const all = [kgBase, nuBase, kgSplit, nuSplit, arch(null, 'kg', LATER), arch(null, 'kg', AT).replace('.md', '-2.md'), arch('Other', 'kg'), `${kgBase.slice(0, -3)}.sync-conflict-20261204-ABC.md`];

  it('the stems are what the naming code makes', () => {
    expect(kgBase).toMatch(/^transcript\.kg\.\d{10}\.md$/);
    expect(kgSplit).toMatch(/^transcript-Some.split\.kg\.\d{10}\.md$/);
  });
  it('a base chat gets its own node\'s archives alone, each once, the -N copy too', () => {
    expect(names(transcriptFile(null, 'kg'), all, 'kg')).toEqual([kgBase, arch(null, 'kg', LATER), kgBase.replace('.md', '-2.md')].sort());
    expect(names(transcriptFile(null, 'nu'), all, 'nu')).toEqual([nuBase]);
  });
  it('a split gets its own, and never the base chat\'s or another split\'s', () => {
    expect(names(transcriptFile('Some split', 'kg'), all, 'kg')).toEqual([kgSplit]);
    expect(names(transcriptFile('Some split', 'nu'), all, 'nu')).toEqual([nuSplit]);
    expect(names(transcriptFile('Other', 'kg'), all, 'kg')).toEqual([arch('Other', 'kg')]);
  });
  it('older archives with no node (sync turned on later) go to the chat they name, with no duplicates', () => {
    const old = ['t1.md', 't1-2.md', `t1--Some split.md`];
    const everything = [...all, ...old];
    const base = names(transcriptFile(null, 'kg'), everything, 'kg');
    expect(base).toContain('t1.md');
    expect(base).toContain('t1-2.md');
    expect(base).not.toContain('t1--Some split.md');
    expect(new Set(base).size).toBe(base.length);
    expect(names(transcriptFile('Some split', 'kg'), everything, 'kg')).toEqual([kgSplit, 't1--Some split.md'].sort());
  });
  it('a file that is not a transcript of this folder is no live transcript', () => {
    expect(names('notes.md', all, 'kg')).toEqual([]);
    expect(names('transcript.nu.md', all, 'kg')).toEqual([]);
  });
});

describe('archiveOf, sync off (no node in the names)', () => {
  const base = arch(null, null), split = arch('Some split', null);
  it('the live transcript.md gets <thread>.md and its -N; a split gets <thread>--<key>.md', () => {
    const all = [base, 't2.md', 't2-2.md', split, 't2--Some split.md', 't3--Other.md'];
    expect(names('transcript.md', all, null)).toEqual(['t1.md', 't2-2.md', 't2.md']);
    expect(names('transcript-Some split.md', all, null)).toEqual(['t1--Some split.md', 't2--Some split.md']);
  });
});

describe('archiveOf on a real folder', () => {
  it('lists the same on disk (the names are the files\')', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-archive-of-'));
    try {
      await mkdir(join(dir, 'transcripts'));
      const all = [arch(null, 'kg'), arch(null, 'nu'), arch('Some split', 'kg')];
      for (const n of all) await writeFile(join(dir, 'transcripts', n), 'x');
      await mkdir(join(dir, 'transcripts', 'transcript.kg.cli'));
      const found = (await readdir(join(dir, 'transcripts'))).filter((n) => archiveOf(basename(join(dir, 'transcript.kg.md')), n, 'kg'));
      expect(found).toEqual([arch(null, 'kg')]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
