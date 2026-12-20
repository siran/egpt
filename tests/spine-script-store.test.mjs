// spine-script-store.test.mjs — the operator app's textecutables (src/spine/script-store.mjs): a conversation's
// scripts/*.x.md listed, read, edited, deleted (moved, never destroyed) and created (exclusive) over real files.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScriptStore } from '../src/spine/script-store.mjs';

let root, store;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'script-store-'));
  await mkdir(join(root, 'dj', 'scripts', '.deleted'), { recursive: true });
  await mkdir(join(root, 'web'), { recursive: true });
  const entities = new Map([['room/dj', { ns: 'room/dj', dir: join(root, 'dj') }], ['room/web', { ns: 'room/web', dir: join(root, 'web') }]]);
  store = createScriptStore({ resolver: { snapshot: () => ({ entities }) }, now: () => Date.UTC(2026, 11, 20, 10, 0, 0, 5) });
});
afterEach(() => rm(root, { recursive: true, force: true }));
const scripts = (dir = 'dj') => join(root, dir, 'scripts');

describe('script-store', () => {
  it('list: only *.x.md files of each conversation, never plain notes, folders or .deleted', async () => {
    await writeFile(join(scripts(), 'hello.x.md'), '1. hi\n');
    await writeFile(join(scripts(), 'notes.md'), 'n');
    await writeFile(join(scripts(), '.hidden.x.md'), 'h');
    await writeFile(join(scripts(), '.deleted', 'old.2026.x.md'), 'o');
    expect((await store.list()).map(({ name, ns }) => [name, ns])).toEqual([['hello', 'room/dj']]);
  });

  it('source and save: read and overwrite an existing script; a missing one is null, not created', async () => {
    await writeFile(join(scripts(), 'hello.x.md'), '1. hi\n');
    const [{ id }] = await store.list();
    expect(await store.source(id)).toEqual({ text: '1. hi\n' });
    expect(await store.save(id, '1. bye\n')).toMatchObject({ id, name: 'hello', ns: 'room/dj' });
    expect(await readFile(join(scripts(), 'hello.x.md'), 'utf8')).toBe('1. bye\n');
    await store.remove(id);
    expect(await store.source(id)).toBeNull();
    expect(await store.save(id, 'x')).toBeNull();
  });

  it('remove: the file moves to scripts/.deleted/<stem>.<ISO>.x.md with its text', async () => {
    await writeFile(join(scripts(), 'hello.x.md'), '1. hi\n');
    const [{ id }] = await store.list();
    expect(await store.remove(id)).toEqual({ id, deleted: true });
    expect(await readdir(scripts())).toEqual(['.deleted']);
    const kept = await readdir(join(scripts(), '.deleted'));
    expect(kept).toEqual(['hello.2026-12-20T10-00-00-005Z.x.md']);
    expect(await readFile(join(scripts(), '.deleted', kept[0]), 'utf8')).toBe('1. hi\n');
  });

  it('create: makes scripts/ if missing, never overwrites, refuses path tricks and bad names', async () => {
    const made = await store.create({ ns: 'room/web', name: 'tidy-report', text: '1. go\n' });
    expect(made).toMatchObject({ name: expect.stringMatching(/^tidy-report/), ns: 'room/web' });
    expect(await store.source(made.id)).toEqual({ text: '1. go\n' });
    await expect(store.create({ ns: 'room/web', name: 'tidy-report', text: 'x' })).rejects.toMatchObject({ refused: true, message: expect.stringContaining('already exists') });
    expect(await store.source(made.id)).toEqual({ text: '1. go\n' });
    for (const name of ['../x', 'a/b', '.x', 'A b', '', 'a.b']) await expect(store.create({ ns: 'room/web', name, text: 'x' }), name).rejects.toMatchObject({ refused: true });
    expect(await store.create({ ns: 'room/none', name: 'ok', text: 'x' })).toBeNull();
    expect(await readdir(scripts('web'))).toHaveLength(1);
  });

  it('an id that is not a script of a known conversation reads, writes and deletes nothing', async () => {
    const id = (s) => Buffer.from(s).toString('base64url');
    for (const bad of ['nope', id('room/dj\n../secret'), id('room/dj\na/b'), id('room/zz\nhello'), id('room/dj\nhello\nextra'), id('room/dj\n.hidden')]) {
      expect(await store.source(bad), bad).toBeNull();
      expect(await store.save(bad, 'x'), bad).toBeNull();
      expect(await store.remove(bad), bad).toBeNull();
    }
  });

  it('suggestions: the shipped templates (each a numbered step list) and the conversations', async () => {
    const { templates, namespaces } = await store.suggestions();
    expect(templates.length).toBeGreaterThanOrEqual(2);
    for (const t of templates) expect([typeof t.key, typeof t.title, /^1\. /m.test(t.text)]).toEqual(['string', 'string', true]);
    expect(namespaces).toEqual(['room/dj', 'room/web']);
  });
});
