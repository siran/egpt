// A renamed conversation folder takes its beings' Claude Code memory with it (contacts.resolve → claude-memory),
// and the one-off repair merges memory already stranded in a store's older project dirs. Real fs under a private
// profile; the CLI roots are fixture dirs.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-memfollow-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, existsSync, rmSync } from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';
import { join } from 'node:path';
import { createContacts } from '../src/spine/contacts.mjs';
import { emptyState, ensureContact, recordThread, slugDir, claudeProjects } from '../src/conversations-state.mjs';
import { repairClaudeMemory } from '../src/tools/claude-memory-repair.mjs';

const SURFACE = 'whatsapp';
const CHAT = '!memfollow:beeper.com';
const TID = '8d876900-0000-4000-8000-000000000001';
const STORES = join(_HOME, 'jsonl');
const CLAUDE = join(_HOME, 'claude-projects');
const nameOf = (cwd) => claudeProjects().nameOf(cwd);
const storeMem = (cwd, tid = TID) => join(STORES, tid, 'projects', nameOf(cwd), 'memory');
const put = (dir, files) => { mkdirSync(dir, { recursive: true }); for (const [n, t] of Object.entries(files)) writeFileSync(join(dir, n), t); };
const files = (dir) => readdirSync(dir).sort();
const tree = (root) => {
  const out = [];
  const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); const s = lstatSync(p); out.push(`${p}${s.isSymbolicLink() ? ' ->' : ''}`); if (s.isDirectory() && !s.isSymbolicLink()) walk(p); } };
  walk(root);
  return out;
};

let state, logs;
const contacts = (io = {}) => createContacts({ loadState: async () => state, writeState: async (s) => { state = s; }, io, onLog: (l) => logs.push(l), jsonlStoreRoot: STORES, claudeProjectsRoot: CLAUDE });
const oldCwd = () => slugDir(SURFACE, 'fam');
const newCwd = () => slugDir(SURFACE, 'crew');

beforeEach(() => {
  rmSync(_HOME, { recursive: true, force: true });
  logs = [];
  const ens = ensureContact(emptyState(), SURFACE, CHAT, { pushedName: 'fam' });
  state = recordThread(ens.state, SURFACE, CHAT, TID, undefined, 'egpt');
  mkdirSync(oldCwd(), { recursive: true });
  writeFileSync(join(oldCwd(), 'transcript.md'), 'HISTORY\n');
  put(join(STORES, TID, 'projects', nameOf(oldCwd())), { [`${TID}.jsonl`]: '{}\n' });
});
afterAll(() => { delete process.env.EGPT_HOME; rmSync(_HOME, { recursive: true, force: true }); });

describe('a renamed folder takes its Claude memory along', () => {
  it('moves the old memory into an empty new one, in the thread store and in ~/.claude; the .jsonl stays', async () => {
    put(storeMem(oldCwd()), { 'MEMORY.md': '- [a](a.md)\n', 'a.md': 'A' });
    put(storeMem(newCwd()), {});
    put(join(CLAUDE, nameOf(oldCwd()), 'memory'), { 'MEMORY.md': 'unboxed\n' });

    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');

    expect(files(storeMem(newCwd()))).toEqual(['MEMORY.md', 'a.md']);
    expect(readFileSync(join(storeMem(newCwd()), 'a.md'), 'utf8')).toBe('A');
    expect(readFileSync(join(CLAUDE, nameOf(newCwd()), 'memory', 'MEMORY.md'), 'utf8')).toBe('unboxed\n');
    expect(existsSync(join(STORES, TID, 'projects', nameOf(oldCwd()), `${TID}.jsonl`))).toBe(true);
    expect(existsSync(join(STORES, TID, 'projects', nameOf(newCwd()), `${TID}.jsonl`))).toBe(false);
  });

  it('both non-empty: merges, keeps both on a clash, never overwrites', async () => {
    put(storeMem(oldCwd()), { 'MEMORY.md': 'old index\n', 'only-old.md': 'O', 'same.md': 'S' });
    put(storeMem(newCwd()), { 'MEMORY.md': 'new index\n', 'same.md': 'S' });

    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });

    const mem = storeMem(newCwd());
    expect(files(mem)).toEqual(['MEMORY.md', 'MEMORY.old.md', 'only-old.md', 'same.md']);
    expect(readFileSync(join(mem, 'MEMORY.md'), 'utf8')).toBe('new index\n');
    expect(readFileSync(join(mem, 'MEMORY.old.md'), 'utf8')).toBe('old index\n');
    expect(logs.some((l) => /kept both: MEMORY\.md → MEMORY\.old\.md/.test(l))).toBe(true);
  });

  it('leaves the old memory path a link to the new one', async () => {
    put(storeMem(oldCwd()), { 'MEMORY.md': 'x\n' });

    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });

    expect(lstatSync(storeMem(oldCwd())).isSymbolicLink()).toBe(true);
    writeFileSync(join(storeMem(oldCwd()), 'late.md'), 'written to the old path');
    expect(readFileSync(join(storeMem(newCwd()), 'late.md'), 'utf8')).toBe('written to the old path');
  });

  it('a memory failure is logged and never fails the rename', async () => {
    put(storeMem(oldCwd()), { 'MEMORY.md': 'x\n' });
    const io = {
      rename: async (from, to) => { if (String(from).includes('projects')) { const e = new Error('EBUSY: memory busy'); e.code = 'EBUSY'; throw e; } return fsRename(from, to); },
      symlink: async () => { throw new Error('EPERM: no links'); },
    };

    expect(await contacts(io).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');

    expect(existsSync(join(newCwd(), 'transcript.md'))).toBe(true);
    expect(files(storeMem(oldCwd()))).toEqual(['MEMORY.md']);
    expect(logs.some((l) => /did not follow/.test(l) && /EBUSY/.test(l))).toBe(true);
  });
});

describe('claude-memory-repair', () => {
  // A store with three dirs: two older names of the folder, and the current one the CLI already opened.
  const seed = () => {
    const [a, b] = [slugDir(SURFACE, 'fam-2610131705'), slugDir(SURFACE, 'famille')];
    put(storeMem(a), { 'MEMORY.md': 'first\n', 'one.md': '1' });
    put(storeMem(b), { 'MEMORY.md': 'second\n', 'two.md': '2' });
    put(storeMem(oldCwd()), { 'MEMORY.md': 'current\n' });
    put(join(STORES, TID, 'projects', 'C--Users-egpt-sbx-01-egpt', 'memory'), {});
    put(join(STORES, 'ffffffff-0000-4000-8000-000000000009', 'projects', 'x'), {});
    put(join(STORES, 'ffffffff-0000-4000-8000-000000000009', 'projects', 'y'), {});
    return [a, b];
  };

  it('dry run reports and changes nothing', async () => {
    seed();
    const before = tree(STORES);
    const r = await repairClaudeMemory({ state, storeRoot: STORES, dryRun: true });
    expect(tree(STORES)).toEqual(before);
    const t = r.threads.find((x) => x.threadId === TID);
    expect(t.current).toBe(nameOf(oldCwd()));
    expect(r.totals).toMatchObject({ moved: 4, clashes: 2, links: 2, errors: 0, unknown: 1 });
  });

  it('apply merges a 3-dir store into the current folder, links the old paths, skips an empty non-conversation dir', async () => {
    const [a, b] = seed();
    const r = await repairClaudeMemory({ state, storeRoot: STORES, dryRun: false });

    const mem = storeMem(oldCwd());
    expect(files(mem)).toEqual(['MEMORY.md', 'MEMORY.old-2.md', 'MEMORY.old.md', 'one.md', 'two.md']);
    expect(readFileSync(join(mem, 'MEMORY.md'), 'utf8')).toBe('current\n');
    expect([readFileSync(join(mem, 'MEMORY.old.md'), 'utf8'), readFileSync(join(mem, 'MEMORY.old-2.md'), 'utf8')].sort()).toEqual(['first\n', 'second\n']);
    for (const old of [a, b]) expect(lstatSync(storeMem(old)).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(STORES, TID, 'projects', 'C--Users-egpt-sbx-01-egpt', 'memory')).isSymbolicLink()).toBe(false);
    expect(r.totals).toMatchObject({ moved: 4, clashes: 2, links: 2, errors: 0, unknown: 1 });

    const again = await repairClaudeMemory({ state, storeRoot: STORES, dryRun: false });
    expect(again.totals).toMatchObject({ moved: 0, links: 0, errors: 0 });
  });
});
