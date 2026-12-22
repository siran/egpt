// app-notes.mjs — the operator's notes (app API v0.9), kept by the node: EGPT_HOME/notes/<id>.md, YAML frontmatter
// (id, created, updated, rev, deleted, device, outbox?; other keys kept as written) and the markdown body after it.
// Plain files, so the operator can edit them by hand. A write is atomic (tmp + rename)
// and sets the file's mtime to `updated` (Syncthing keeps it). A file that changed outside this store is a replica, taken as
// it is, when it carries a newer rev or its mtime is no later than its `updated` (a node wrote it); a lower rev than the one
// held is kept as the next rev (the rev never goes back; device "sync", updated just past both), the text as it came. Otherwise (a hand edit: the file
// touched after its `updated`, or the same rev and `updated` with another text, or broken frontmatter) it gets the next rev,
// now as updated, device "hand", written back. seen: when this node first held a version, by its own clock, kept in
// state/app-notes.json; ?since= filters on it, so a replica whose `updated` is older still reaches every device.
// With sync on the folder is shared between the nodes, two-way (syncthing.mjs NOTES_FOLDER_ID, notesStignore). A file
// Syncthing sets aside on a conflict (<id>.sync-conflict-<date>-<time>-<device>.md) becomes the conflict copy a stale PUT
// makes, <id>-conflict-<device>-<date><time>: its id and content come from the file alone, so every node that sees it
// makes the same copy; one that says what the note already says, or an earlier version of it by the device that wrote
// the note now (superseded), is dropped.
import { readdir, readFile, writeFile, mkdir, rename, unlink, lstat, utimes } from 'node:fs/promises';
import { watch as fsWatch, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import * as YAML from 'yaml';

export const NOTE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// A note's files, beside it in the shared folder: <id>.files/<name>.
export const filesDirOf = (id) => `${id}.files`;
export const MAX_NOTE_BYTES = 1024 * 1024;
export const TOMBSTONE_MS = 30 * 86_400_000;
export const HAND = 'hand';
export const NOTES_FOLDER_ID = 'egpt-notes';
// What the notes folder does not share: a write's temporary file, and the conflict files each node settles for itself.
export const notesStignore = () => ['// egpt writes this file; edits are overwritten', '*.tmp', '*.sync-conflict-*', ''].join('\n');
const CONFLICT_RE = /^([A-Za-z0-9_-]{8,64})\.sync-conflict-(\d{8})-(\d{6})(?:-([A-Za-z0-9]{1,16}))?\.md$/;
const WATCH_MS = 1500;   // a change in the folder, taken in this long after the last
const FILE_RE = /^([A-Za-z0-9_-]{8,64})\.md$/;
const FM_RE = /^﻿?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;
const SLACK_MS = 1000;   // a file's mtime past its updated by more: written by hand
const OWN = ['id', 'created', 'updated', 'rev', 'deleted', 'device', 'outbox'];

const sha = (text) => createHash('sha256').update(text).digest('base64url').slice(0, 22);
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const titleOf = (body) => [...(String(body).split(/\r?\n/).find((l) => l.trim()) ?? '').replace(/^\s*#+\s*/, '').trim()].slice(0, 80).join('');
// { node, chat, sent_ts } of a note sent to a being, or null.
export const outboxOf = (v) => (isMap(v) && typeof v.node === 'string' && typeof v.chat === 'string' && (v.sent_ts == null || Number.isFinite(v.sent_ts))
  ? { node: v.node, chat: v.chat, sent_ts: v.sent_ts ?? null } : null);
// <id>-conflict-<device>-<ts>, the id cut to keep it 64 at most.
export const conflictId = (id, device, ts) => {
  const tail = `-conflict-${(String(device).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'device').slice(0, 16)}-${ts}`;
  return `${id.slice(0, 64 - tail.length)}${tail}`;
};
// Whether `copy` is a conflict copy of the note `id` (conflictId's shape).
export const isCopyOf = (copy, id) => {
  for (let p = copy.indexOf('-conflict-'); p > 0; p = copy.indexOf('-conflict-', p + 1)) {
    const tail = copy.slice(p);
    if (/^-conflict-[A-Za-z0-9_-]{1,16}-\d+$/.test(tail) && copy.slice(0, p) === id.slice(0, 64 - tail.length)) return true;
  }
  return false;
};
export const viewNote = (n) => ({ id: n.id, created: n.created, updated: n.updated, rev: n.rev, deleted: n.deleted, title: titleOf(n.body), body: n.body, ...(n.outbox ? { outbox: n.outbox } : {}) });

// A file's text: { fm, body }; fm {} when it has no frontmatter, null when it is no YAML mapping.
function parse(text) {
  const m = FM_RE.exec(text);
  if (!m || m.index !== 0) return { fm: {}, body: text.replace(/^﻿/, '') };
  let fm;
  try { fm = YAML.parse(m[1]) ?? {}; } catch { return { fm: null, body: text }; }
  return isMap(fm) ? { fm, body: text.slice(m[0].length) } : { fm: null, body: text };
}
const valid = (fm, id) => isMap(fm) && String(fm.id ?? '') === id && Number.isFinite(fm.created) && Number.isFinite(fm.updated)
  && Number.isInteger(fm.rev) && fm.rev >= 1 && typeof fm.deleted === 'boolean' && (fm.outbox == null || !!outboxOf(fm.outbox));

export function createAppNotes({ dir, indexPath = null, now = () => Date.now(), log = () => {}, onChange = () => {} }) {
  const index = new Map();   // id → { rev, updated, sha, seen }: the version this node last held
  const cache = new Map();   // id → { mtimeMs, size, note }
  let last = 0, dirty = false, changed = 0;
  const tick = () => (last = Math.max(last + 1, now()));
  const file = (id) => join(dir, `${id}.md`);
  const held = (n, text, seen) => {
    n.seen = seen;
    index.set(n.id, { rev: n.rev, updated: n.updated, sha: sha(text), seen });
    dirty = true;
    changed = Math.max(changed, seen);
  };
  const forget = (id) => { cache.delete(id); if (index.delete(id)) dirty = true; };

  async function flush() {
    if (dirty && indexPath) {
      dirty = false;
      await mkdir(dirname(indexPath), { recursive: true });
      await writeFile(`${indexPath}.tmp`, JSON.stringify(Object.fromEntries(index)), 'utf8');
      await rename(`${indexPath}.tmp`, indexPath);
    }
    if (changed) { const n = changed; changed = 0; onChange(n); }
  }
  // One operation at a time; each ends with the index saved and a change told.
  let queue = Promise.resolve();
  const serial = (fn) => {
    const p = queue.then(async () => { try { return await fn(); } finally { await flush().catch((e) => log(`${indexPath}: not saved — ${e?.message ?? e}`)); } });
    queue = p.catch(() => {});
    return p;
  };

  async function save(n, seen = n.updated) {
    const fm = { id: n.id, created: n.created, updated: n.updated, rev: n.rev, deleted: n.deleted, device: n.device, ...(n.outbox ? { outbox: n.outbox } : {}), ...n.extra };
    const text = `---\n${YAML.stringify(fm)}---\n${n.body}`;
    const path = file(n.id), tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(tmp, text, 'utf8');
      await utimes(tmp, new Date(n.updated), new Date(n.updated));
      await rename(tmp, path);
    } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
    const st = await lstat(path);
    cache.set(n.id, { mtimeMs: st.mtimeMs, size: st.size, note: n });
    held(n, text, seen);
    return n;
  }

  // The note in its file, as of lstat `st`, the file's outside changes taken in.
  async function refresh(id, st) {
    const c = cache.get(id);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.note;
    const text = await readFile(file(id), 'utf8');
    const h = sha(text), known = index.get(id), { fm, body } = parse(text);
    const extra = Object.fromEntries(Object.entries(fm ?? {}).filter(([k]) => !OWN.includes(k)));
    // As it was, or a replica: a newer rev, or written by a node (mtime no later than its updated) other than as the version held
    // (same rev and updated, another text: an edit in place, whatever its mtime). On first sight only the mtime tells.
    const stamped = valid(fm, id) && st.mtimeMs <= fm.updated + SLACK_MS;
    const inPlace = known && fm?.rev === known.rev && fm.updated === known.updated;
    if (valid(fm, id) && (known ? known.sha === h || fm.rev > known.rev || (stamped && !inPlace) : stamped)) {
      const behind = known && fm.rev < known.rev;   // Syncthing put an older rev over a newer: the rev never goes back
      const n = { id, created: fm.created, updated: behind ? Math.max(fm.updated, known.updated) + 1 : fm.updated, rev: behind ? known.rev + 1 : fm.rev, deleted: fm.deleted, device: behind ? 'sync' : String(fm.device ?? ''), outbox: outboxOf(fm.outbox), body, extra };
      if (behind) { log(`${id}.md: rev ${fm.rev} came over rev ${known.rev} — kept as rev ${n.rev}`); return save(n, tick()); }
      if (known?.sha === h) n.seen = known.seen;
      else held(n, text, tick());
      cache.set(id, { mtimeMs: st.mtimeMs, size: st.size, note: n });
      return n;
    }
    const t = tick();
    const prev = Math.max(Number.isInteger(fm?.rev) ? fm.rev : 0, known?.rev ?? 0);
    log(`${id}.md changed by hand${fm ? '' : ' (its frontmatter is no YAML mapping: kept in the body)'} — rev ${prev + 1}`);
    return save({
      id, created: Number.isFinite(fm?.created) ? fm.created : c?.note.created ?? Math.round(st.mtimeMs), updated: t, rev: prev + 1,
      deleted: fm?.deleted === true, device: HAND, outbox: outboxOf(fm?.outbox), body, extra,
    });
  }

  // The note `id` now, or null.
  async function current(id) {
    const st = await lstat(file(id)).catch((e) => { if (e?.code === 'ENOENT') return null; throw e; });
    if (st?.isFile()) return refresh(id, st);
    forget(id);
    return null;
  }

  // A conflict file Syncthing set aside: its note kept as the conflict copy, unless it only repeats the note or is a delete.
  async function settleConflict(name) {
    const [, id, day, time, by] = CONFLICT_RE.exec(name);
    const path = join(dir, name), text = await readFile(path, 'utf8');
    const { fm, body } = parse(text);
    const cur = await current(id);
    const outbox = outboxOf(fm?.outbox) ?? null;
    const copy = conflictId(id, by ?? fm?.device ?? 'sync', `${day}${time}`);
    // Superseded: an earlier version by the device that wrote the note now (typing makes one per save). From the file alone no
    // other earlier version can be told from a concurrent edit, so any other is kept; hand edits never count as typing.
    const typed = cur && !cur.deleted && valid(fm, id) && fm.device !== HAND && fm.device === cur.device && fm.rev < cur.rev && fm.updated < cur.updated;
    if (fm?.deleted === true || typed || (cur && !cur.deleted && cur.body === body && JSON.stringify(cur.outbox ?? null) === JSON.stringify(outbox)) || await current(copy)) {
      log(`${name}: nothing to keep — dropped`);
    } else {
      const t = tick(), st = await lstat(path);
      const extra = Object.fromEntries(Object.entries(fm ?? {}).filter(([k]) => !OWN.includes(k)));
      const updated = Number.isFinite(fm?.updated) ? fm.updated : Math.round(st.mtimeMs);
      await save({ id: copy, created: Number.isFinite(fm?.created) ? fm.created : updated, updated, rev: 1, deleted: false, device: String(fm?.device ?? by ?? 'sync'), outbox, body, extra }, t);
      log(`${name}: kept as ${copy}`);
    }
    await unlink(path);
  }

  // Every note on file, tombstones past TOMBSTONE_MS purged; Syncthing's conflict files settled first.
  async function scan() {
    let names = await readdir(dir).catch((e) => { if (e?.code === 'ENOENT') return []; throw e; });
    const conflicts = names.filter((f) => CONFLICT_RE.test(f));
    for (const name of conflicts) await settleConflict(name).catch((e) => log(`${name}: not settled (${e?.message ?? e}) — left as it is`));
    if (conflicts.length) names = await readdir(dir).catch(() => []);
    const out = [];
    for (const name of names) {
      const id = FILE_RE.exec(name)?.[1];
      if (!id) continue;
      try {
        const n = await current(id);
        if (!n) continue;
        if (n.deleted && now() - n.updated > TOMBSTONE_MS) { await unlink(file(id)); forget(id); log(`${id}: tombstone purged`); continue; }
        out.push(n);
      } catch (e) {
        log(`${name}: unreadable (${e?.message ?? e}) — as last read`);
        if (cache.has(id)) out.push(cache.get(id).note);
      }
    }
    const kept = new Set(names.map((f) => FILE_RE.exec(f)?.[1]));
    for (const id of [...index.keys()]) if (!kept.has(id)) { forget(id); log(`${id}.md is gone — forgotten`); }
    return out;
  }

  async function load() {
    if (indexPath) {
      try {
        for (const [id, x] of Object.entries(JSON.parse(await readFile(indexPath, 'utf8')))) {
          if (!NOTE_ID_RE.test(id) || !isMap(x)) continue;
          index.set(id, x);
          last = Math.max(last, Number(x.seen) || 0);
        }
      } catch (e) { if (e?.code !== 'ENOENT') log(`${indexPath} unreadable (${e?.message ?? e}) — every note is new to devices`); }
    }
    await serial(scan);
  }

  // GET ?since=: the notes this node took in after `since` (its clock), and `now`, the next since.
  const list = (since) => serial(async () => {
    const notes = (await scan()).filter((n) => n.seen > since).sort((a, b) => b.updated - a.updated);
    return { notes: notes.map(viewNote), now: tick() };
  });

  // PUT: { body, base, outbox } (outbox: undefined keeps the note's, null drops it). On a rev other than base the incoming
  // becomes a new note, <id>-conflict-<device>-<ts>, unless a copy of id already holds it: { note, conflict: true }; the same
  // body again is no change.
  const put = (id, { body, base, outbox }, device) => serial(async () => {
    const cur = await current(id), t = tick();
    if (!cur || cur.rev === base) {
      const n = await save(cur
        ? { ...cur, updated: t, rev: cur.rev + 1, deleted: false, device, outbox: outbox === undefined ? cur.outbox : outbox, body }
        : { id, created: t, updated: t, rev: base + 1, deleted: false, device, outbox: outbox ?? null, body, extra: {} });
      log(`${id}: rev ${n.rev} by ${device}`);
      return { note: viewNote(n) };
    }
    if (!cur.deleted && cur.body === body && (outbox === undefined || JSON.stringify(outbox) === JSON.stringify(cur.outbox))) return { note: viewNote(cur) };
    const twin = (await scan()).find((n) => isCopyOf(n.id, id) && !n.deleted && n.body === body && JSON.stringify(n.outbox ?? null) === JSON.stringify(outbox ?? null));
    if (twin) return { note: viewNote(twin), conflict: true };
    const copy = await save({ id: conflictId(id, device, t), created: t, updated: t, rev: 1, deleted: false, device, outbox: outbox ?? null, body, extra: {} });
    log(`${id}: ${device} wrote on rev ${base}, it is at ${cur.rev} — kept as ${copy.id}`);
    return { note: viewNote(copy), conflict: true };
  });

  // DELETE: a tombstone, the body kept; null: no such note. On a rev other than base nothing is deleted: { note, conflict: true }.
  const remove = (id, base, device) => serial(async () => {
    const cur = await current(id);
    if (!cur) return null;
    if (cur.deleted) return { note: viewNote(cur) };
    if (cur.rev !== base) return { note: viewNote(cur), conflict: true };
    const n = await save({ ...cur, updated: tick(), rev: cur.rev + 1, deleted: true, device });
    log(`${id}: deleted (rev ${n.rev}) by ${device}`);
    return { note: viewNote(n) };
  });

  // The note's body made fn(body) as a rev bump by `device`, read and written inside the queue, so no PUT falls between and no
  // rev is stale: { note }; null: no such note, or deleted. fn returning null or the same text writes nothing.
  const edit = (id, fn, device) => serial(async () => {
    const cur = await current(id);
    if (!cur || cur.deleted) return null;
    const body = fn(cur.body);
    if (body == null || body === cur.body) return { note: viewNote(cur) };
    const n = await save({ ...cur, updated: tick(), rev: cur.rev + 1, device, body });
    log(`${id}: rev ${n.rev} by ${device} (edited)`);
    return { note: viewNote(n) };
  });
  // A line added at the end of the note (a file's link).
  const append = (id, text, device) => edit(id, (body) => `${body.trimEnd()}${body.trim() ? '\n\n' : ''}${text}\n`, device);

  // The folder read again: what arrived from another node (Syncthing) reaches the devices.
  const rescan = () => serial(scan);
  // Watches the folder, refreshing WATCH_MS after its last change; returns the stop.
  function watch() {
    let timer = null;
    try {
      mkdirSync(dir, { recursive: true });
      const w = fsWatch(dir, { persistent: false }, () => { clearTimeout(timer); timer = setTimeout(() => rescan().catch((e) => log(`not refreshed — ${e?.message ?? e}`)), WATCH_MS); timer.unref?.(); });
      w.on('error', () => {});
      return () => { clearTimeout(timer); w.close(); };
    } catch (e) { log(`${dir} is not watched (${e?.message ?? e})`); return () => {}; }
  }

  return { load, list, put, remove, append, edit, rescan, watch };
}
