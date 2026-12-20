// tests/app-notes-sync.test.mjs — the notes store (src/bridges/app-notes.mjs) in a folder two nodes share through Syncthing:
// a replica with a newer rev is taken in, a *.sync-conflict-* file becomes the store's conflict copy (or is dropped), and
// the same conflict on two nodes makes the same copy. Hermetic: temp dirs, a counter clock.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppNotes, conflictId, isCopyOf, notesStignore } from '../src/bridges/app-notes.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

const ID = 'note-0001';
const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const file = (o, body) => `---\nid: ${o.id ?? ID}\ncreated: ${o.created ?? T0}\nupdated: ${o.updated}\nrev: ${o.rev}\ndeleted: ${o.deleted ?? false}\ndevice: ${o.device ?? 'phone'}\n---\n${body}`;
function node(clock = T0 + 10_000) {
  const root = mkdtempSync(join(tmpdir(), 'egpt-notes-sync-'));
  dirs.push(root);
  const dir = join(root, 'notes'), logs = [];
  let t = clock;
  const store = createAppNotes({ dir, indexPath: join(root, 'app-notes.json'), now: () => (t += 1000), log: (m) => logs.push(m) });
  const put = (name, text, mtime) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), text); const d = new Date(mtime); utimesSync(join(dir, name), d, d); };
  return { dir, store, logs, put, names: () => readdirSync(dir).sort() };
}
const CONFLICT = `${ID}.sync-conflict-20261217-120500-ABCDEFG.md`;
const COPY = conflictId(ID, 'ABCDEFG', '20261217120500');

describe('notes shared between nodes', () => {
  it('a file another node wrote with a newer rev is a replica: taken as it is, and new to the devices', async () => {
    const n = node();
    await n.store.put(ID, { body: 'uno', base: 0 }, 'phone');
    const before = (await n.store.list(0)).now;
    n.put(`${ID}.md`, file({ updated: T0 + 5000, rev: 3, device: 'phone' }, 'tres'), T0 + 5000);
    const r = await n.store.list(before);
    expect(r.notes.map((x) => [x.id, x.rev, x.body])).toEqual([[ID, 3, 'tres']]);
  });

  it('a conflict file becomes the conflict copy: its own id from the file name, its content kept, the file removed', async () => {
    const n = node();
    await n.store.put(ID, { body: 'uno', base: 0 }, 'phone');
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1, device: 'tablet' }, 'otra versión'), T0 + 3000);
    const { notes } = await n.store.list(0);
    expect(notes.map((x) => x.id).sort()).toEqual([ID, COPY].sort());
    const copy = notes.find((x) => x.id === COPY);
    expect(copy).toMatchObject({ rev: 1, deleted: false, body: 'otra versión', updated: T0 + 3000 });
    expect(isCopyOf(COPY, ID)).toBe(true);
    expect(n.names()).toEqual([`${ID}.md`, `${COPY}.md`].sort());
    expect(readFileSync(join(n.dir, `${COPY}.md`), 'utf8')).toContain('device: tablet');
  });

  it('a conflict file that only repeats the note, or is a delete, or was already made is dropped: nothing left as junk', async () => {
    const n = node();
    await n.store.put(ID, { body: 'uno', base: 0 }, 'phone');
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1 }, 'uno'), T0 + 3000);
    n.put(`${ID}.sync-conflict-20261217-120600-ABCDEFG.md`, file({ updated: T0 + 4000, rev: 2, deleted: true }, 'dos'), T0 + 4000);
    expect((await n.store.list(0)).notes.map((x) => x.id)).toEqual([ID]);
    expect(n.names()).toEqual([`${ID}.md`]);
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1 }, 'distinta'), T0 + 3000);
    await n.store.list(0);
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1 }, 'distinta'), T0 + 3000);
    const { notes } = await n.store.list(0);
    expect(notes.map((x) => x.id).sort()).toEqual([ID, COPY].sort());
    expect(n.names()).toEqual([`${ID}.md`, `${COPY}.md`].sort());
  });

  it('the same conflict on two nodes makes the same copy, byte for byte', async () => {
    const a = node(), b = node(T0 + 50_000);
    for (const n of [a, b]) {
      await n.store.put(ID, { body: 'uno', base: 0 }, 'phone');
      n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1, device: 'tablet' }, 'otra'), T0 + 3000);
      await n.store.list(0);
    }
    expect(readFileSync(join(a.dir, `${COPY}.md`), 'utf8')).toBe(readFileSync(join(b.dir, `${COPY}.md`), 'utf8'));
  });

  it('a conflict file whose note is gone is kept too', async () => {
    const n = node();
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 2 }, 'sola'), T0 + 3000);
    expect((await n.store.list(0)).notes.map((x) => [x.id, x.body])).toEqual([[COPY, 'sola']]);
  });

  it('rescan takes in what arrived and tells the devices (onChange); the folder is not shared with tmp or conflict files', async () => {
    const n = node();
    const told = [];
    const store = createAppNotes({ dir: n.dir, now: () => T0 + 99_000, onChange: (x) => told.push(x) });
    await store.load();
    n.put(`${ID}.md`, file({ updated: T0 + 2000, rev: 2 }, 'llegó'), T0 + 2000);
    await store.rescan();
    expect(told).toHaveLength(1);
    expect(notesStignore()).toMatch(/^\*\.tmp$/m);
    expect(existsSync(join(n.dir, `${ID}.md`))).toBe(true);
  });
});

describe('a deleted note saved again (the app\'s Saved messages: unsave = DELETE, save again = PUT)', () => {
  it('a PUT over the tombstone with base = its rev revives it, same id, rev + 1, no conflict copy', async () => {
    const n = node();
    const a = await n.store.put('saved-abc123', { body: 'uno', base: 0 }, 'phone');
    const gone = await n.store.remove('saved-abc123', a.note.rev, 'phone');
    expect(gone.note).toMatchObject({ deleted: true, rev: 2 });
    const back = await n.store.put('saved-abc123', { body: 'uno', base: gone.note.rev }, 'phone');
    expect(back.conflict).toBeUndefined();
    expect(back.note).toMatchObject({ id: 'saved-abc123', deleted: false, rev: 3, body: 'uno' });
    const all = (await n.store.list(0)).notes;
    expect(all.map((x) => [x.id, x.deleted])).toEqual([['saved-abc123', false]]);
  });
});
