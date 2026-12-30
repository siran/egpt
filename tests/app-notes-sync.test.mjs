// tests/app-notes-sync.test.mjs — the notes store (src/bridges/app-notes.mjs) in a folder two nodes share through Syncthing:
// a replica with a newer rev is taken in, a *.sync-conflict-* file becomes the store's conflict copy (or is dropped), and
// the same conflict on two nodes makes the same copy. Hermetic: temp dirs, a counter clock.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync, statSync } from 'node:fs';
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
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1, device: 'tablet' }, 'distinta'), T0 + 3000);
    await n.store.list(0);
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1, device: 'tablet' }, 'distinta'), T0 + 3000);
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

// Syncthing's copy: the file as it is on `from`, mtime kept, over the same path on `to`.
const sync = (from, to, name = `${ID}.md`) => to.put(name, readFileSync(join(from.dir, name), 'utf8'), statSync(join(from.dir, name)).mtimeMs);

describe('a replica is never taken for a hand edit', () => {
  const twoNodes = async () => {
    const a = node(T0 + 10_000), b = node(T0 + 12_500);
    for (const n of [a, b]) await n.store.put(ID, { body: 'uno', base: 0 }, 'phone');
    for (const n of [a, b]) await n.store.put(ID, { body: 'dos', base: 1 }, 'phone');
    return { a, b };
  };

  it('the phone writes the same rev to both nodes; Syncthing brings one over the other: no rev bump, no conflict for the phone\'s next write', async () => {
    const { a, b } = await twoNodes();
    const was = readFileSync(join(a.dir, `${ID}.md`), 'utf8');
    expect(was).not.toBe(readFileSync(join(b.dir, `${ID}.md`), 'utf8'));   // same rev and text, another `updated`
    sync(b, a);
    n_conflict(a, was);
    const { notes } = await a.store.list(0);
    expect(notes.map((x) => [x.id, x.rev, x.body])).toEqual([[ID, 2, 'dos']]);
    expect(a.logs.filter((l) => /by hand/.test(l))).toEqual([]);
    expect(readFileSync(join(a.dir, `${ID}.md`), 'utf8')).toBe(readFileSync(join(b.dir, `${ID}.md`), 'utf8'));
    const r = await a.store.put(ID, { body: 'tres', base: 2 }, 'phone');
    expect(r).toMatchObject({ note: { rev: 3, body: 'tres' } });
    expect(r.conflict).toBeUndefined();
    sync(a, b);
    expect((await b.store.list(0)).notes.map((x) => [x.rev, x.body])).toEqual([[3, 'tres']]);
    expect(b.logs.filter((l) => /by hand|kept as/.test(l))).toEqual([]);
  });

  // The loser Syncthing sets aside on a concurrent write: its text, as a conflict file that is not shared.
  const n_conflict = (n, text) => n.put(`${ID}.sync-conflict-20261217-120500-ABCDEFG.md`, text, T0 + 1000);

  it('the same rev with another text is taken as it is too; the set-aside text is kept as the conflict copy', async () => {
    const a = node(), b = node(T0 + 12_500);
    await a.store.put(ID, { body: 'uno', base: 0 }, 'phone');
    await b.store.put(ID, { body: 'otro', base: 0 }, 'tablet');
    const was = readFileSync(join(a.dir, `${ID}.md`), 'utf8');
    sync(b, a);
    n_conflict(a, was);
    const { notes } = await a.store.list(0);
    expect(notes.map((x) => [x.id, x.rev, x.body]).sort()).toEqual([[ID, 1, 'otro'], [COPY, 1, 'uno']].sort());
  });

  it('a lower rev over a newer one: its text kept as the next rev, updated moved on, so nodes converge', async () => {
    const { a, b } = await twoNodes();
    await a.store.put(ID, { body: 'tres', base: 2 }, 'phone');   // a: rev 3
    const mine = readFileSync(join(a.dir, `${ID}.md`), 'utf8');
    const low = readFileSync(join(b.dir, `${ID}.md`), 'utf8');
    const lowAt = statSync(join(b.dir, `${ID}.md`)).mtimeMs;
    a.put(`${ID}.md`, low, lowAt);
    n_conflict(a, mine);   // the newer text Syncthing set aside, by the same device: kept, not taken for typing
    const { notes } = await a.store.list(0);
    expect(notes.map((x) => [x.id, x.rev, x.body]).sort()).toEqual([[ID, 4, 'dos'], [COPY, 1, 'tres']].sort());
    notes.splice(notes.findIndex((x) => x.id === COPY), 1);
    expect(notes[0].updated).toBeGreaterThan(lowAt);
    expect(a.logs.filter((l) => /by hand/.test(l))).toEqual([]);
    sync(a, b);
    expect((await b.store.list(0)).notes.map((x) => [x.rev, x.body])).toEqual([[4, 'dos']]);
    expect(b.logs.filter((l) => /by hand|kept as/.test(l))).toEqual([]);
    expect((await a.store.list(0)).notes.map((x) => x.rev).sort()).toEqual([1, 4]);
  });

  it('a real hand edit still gets the next rev, device hand: touched after its updated, or edited in place with the mtime kept', async () => {
    const n = node();
    await n.store.put(ID, { body: 'uno', base: 0 }, 'phone');
    const text = readFileSync(join(n.dir, `${ID}.md`), 'utf8');
    const at = statSync(join(n.dir, `${ID}.md`)).mtimeMs;
    n.put(`${ID}.md`, text.replace('uno', 'editado'), at + 60_000);
    expect((await n.store.list(0)).notes.map((x) => [x.rev, x.body])).toEqual([[2, 'editado']]);
    const again = readFileSync(join(n.dir, `${ID}.md`), 'utf8');
    expect(again).toContain('device: hand');
    n.put(`${ID}.md`, again.replace('editado', 'otra vez'), statSync(join(n.dir, `${ID}.md`)).mtimeMs);   // mtime kept
    expect((await n.store.list(0)).notes.map((x) => [x.rev, x.body])).toEqual([[3, 'otra vez']]);
    expect(n.logs.filter((l) => /by hand/.test(l))).toHaveLength(2);
  });

  describe('a set-aside earlier version', () => {
    const typing = async (device = 'phone') => {
      const n = node();
      await n.store.put(ID, { body: 'a', base: 0 }, 'phone');
      await n.store.put(ID, { body: 'ab', base: 1 }, 'phone');
      const cur = readFileSync(join(n.dir, `${ID}.md`), 'utf8');
      const early = (o, body) => n.put(CONFLICT, file({ updated: T0 + 1000, rev: 1, device, ...o }, body), T0 + 1000);
      return { n, cur, early };
    };
    it('by the device that wrote the note now, earlier: superseded, dropped', async () => {
      const { n, early } = await typing();
      early({}, 'a');
      expect((await n.store.list(0)).notes.map((x) => x.id)).toEqual([ID]);
      expect(n.names()).toEqual([`${ID}.md`]);
    });
    it('by another device, or hand, or later than the note, or a higher rev: kept', async () => {
      for (const o of [{ device: 'tablet' }, { device: 'hand' }, { updated: T0 + 99_000_000 }, { rev: 9 }]) {
        const { n, early } = await typing(o.device === 'hand' ? 'hand' : 'phone');
        early(o, 'una concurrente');
        const ids = (await n.store.list(0)).notes.map((x) => x.id);
        expect(ids).toHaveLength(2);
        expect(ids).toContain(COPY);
      }
    });
  });
});

describe('a links note\'s conflict', () => {
  const LINKS = 'links-2026-12-17', NAME = `${LINKS}.sync-conflict-20261217-120500-ABCDEFG.md`;
  const HEAD = '# Links 2026-12-17';
  const a = '- 09:00 https://example.com/a (via app)', b = '- 09:30 https://example.com/b', c = '- 10:00 https://example.com/c';
  const text = (...lines) => `${[HEAD, ...lines].join('\n')}\n`;
  const of = (body, rev, device = 'links') => file({ id: LINKS, updated: T0 + rev * 1000, rev, device }, body);
  async function settled(note, conflict) {
    const n = node();
    n.put(`${LINKS}.md`, note, T0 + 2000);
    n.put(NAME, conflict, T0 + 3000);
    const { notes } = await n.store.list(0);
    return { ...n, notes, body: notes.find((x) => x.id === LINKS).body, text: readFileSync(join(n.dir, `${LINKS}.md`), 'utf8') };
  }

  it('its missing lines are put in their place, and both nodes write the same bytes whichever held which', async () => {
    const one = of(text(a, '  - title: A', c, '  - sent: 2026-12-17 10:05 · Ana · whatsapp'), 2), two = of(text(a, b, '  - note: read it', c), 3);
    const x = await settled(one, two), y = await settled(two, one);
    expect(x.body).toBe(text(a, '  - title: A', b, '  - note: read it', c, '  - sent: 2026-12-17 10:05 · Ana · whatsapp'));
    expect(y.text).toBe(x.text);
    expect(x.names()).toEqual([`${LINKS}.md`]);
    expect(x.notes[0]).toMatchObject({ rev: 4 });
  });

  it('nothing new in it: dropped, the note as it was, though the lines sit in another order', async () => {
    const note = of(text(b, a), 3);
    const n = await settled(note, of(text(a), 2, 'phone'));
    expect(n.text).toBe(note);
    expect(n.names()).toEqual([`${LINKS}.md`]);
  });

  it('a comment that differs, or a line of no entry, keeps the copy', async () => {
    for (const [mine, theirs] of [[text(a, '  - note: one'), text(a, '  - note: two')], [text(a), text(a, 'scribbled', b)]]) {
      const n = await settled(of(mine, 2), of(theirs, 2, 'phone'));
      expect(n.body).toBe(mine);
      expect(n.notes.map((x) => x.id).sort()).toEqual([LINKS, conflictId(LINKS, 'ABCDEFG', '20261217120500')]);
    }
  });

  it('an earlier version typed by the device that wrote the note now is still superseded', async () => {
    const n = await settled(of(text(a, '  - note: new'), 3, 'phone'), of(text(a, '  - note: old'), 1, 'phone'));
    expect(n.names()).toEqual([`${LINKS}.md`]);
    expect(n.body).toBe(text(a, '  - note: new'));
  });
});

describe('a conflict wholly in the note', () => {
  it('is dropped, whatever the note', async () => {
    const n = node();
    await n.store.put(ID, { body: 'uno\n\ndos\ntres\n', base: 0 }, 'phone');
    n.put(CONFLICT, file({ updated: T0 + 3000, rev: 1, device: 'tablet' }, 'uno\ntres\n'), T0 + 3000);
    expect((await n.store.list(0)).notes.map((x) => x.id)).toEqual([ID]);
    expect(n.names()).toEqual([`${ID}.md`]);
  });
});
