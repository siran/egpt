// app-notes.mjs — the operator's notes: EGPT_HOME/notes/<id>.md, YAML frontmatter and markdown, editable by hand.
// A write is atomic and sets mtime to `updated` (Syncthing keeps it). A file changed outside is a node's replica when
// its rev is newer or its mtime is no later than `updated`, else a hand edit, given the next rev. A rev never goes
// back. ?since= filters on when this node first held a version, not on `updated`, so older replicas reach devices.
// A Syncthing conflict file that holds nothing new is dropped; a links note takes its missing lines in (linklog.js merge);
// any other becomes a conflict copy. Its id and content come from the files alone, so every node makes the same one.
import { readdir, readFile, writeFile, mkdir, unlink, lstat, utimes } from 'node:fs/promises';
import { watch as fsWatch, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import * as YAML from 'yaml';
import { replaceFile } from '../tools/replace-file.mjs';
import { merge as mergeLinks, isLinksNote } from './app-ui/linklog.js';

export const NOTE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const filesDirOf = (id) => `${id}.files`;
export const MAX_NOTE_BYTES = 1024 * 1024;
export const TOMBSTONE_MS = 30 * 86_400_000;
export const HAND = 'hand';
const MERGED = 'merge', AUTO = ['links', MERGED];   // writers that are each node's own: app-links.mjs, a merge
export const NOTES_FOLDER_ID = 'egpt-notes';
// Each node settles its own conflict files, so they are not shared.
export const notesStignore = () => ['// egpt writes this file; edits are overwritten', '*.tmp', '*.sync-conflict-*', ''].join('\n');
const CONFLICT_RE = /^([A-Za-z0-9_-]{8,64})\.sync-conflict-(\d{8})-(\d{6})(?:-([A-Za-z0-9]{1,16}))?\.md$/;
const WATCH_MS = 1500;
const FILE_RE = /^([A-Za-z0-9_-]{8,64})\.md$/;
const FM_RE = /^﻿?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;
const SLACK_MS = 1000;   // a file's mtime past its updated by more: written by hand
const OWN = ['id', 'created', 'updated', 'rev', 'deleted', 'device', 'outbox'];

const sha = (text) => createHash('sha256').update(text).digest('base64url').slice(0, 22);
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const titleOf = (body) => [...(String(body).split(/\r?\n/).find((l) => l.trim()) ?? '').replace(/^\s*#+\s*/, '').trim()].slice(0, 80).join('');
export const outboxOf = (v) => (isMap(v) && typeof v.node === 'string' && typeof v.chat === 'string' && (v.sent_ts == null || Number.isFinite(v.sent_ts))
  ? { node: v.node, chat: v.chat, sent_ts: v.sent_ts ?? null } : null);
// The id is cut to keep the result at most 64 characters.
export const conflictId = (id, device, ts) => {
  const tail = `-conflict-${(String(device).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'device').slice(0, 16)}-${ts}`;
  return `${id.slice(0, 64 - tail.length)}${tail}`;
};
export const isCopyOf = (copy, id) => {
  for (let p = copy.indexOf('-conflict-'); p > 0; p = copy.indexOf('-conflict-', p + 1)) {
    const tail = copy.slice(p);
    if (/^-conflict-[A-Za-z0-9_-]{1,16}-\d+$/.test(tail) && copy.slice(0, p) === id.slice(0, 64 - tail.length)) return true;
  }
  return false;
};
export const viewNote = (n) => ({ id: n.id, created: n.created, updated: n.updated, rev: n.rev, deleted: n.deleted, title: titleOf(n.body), body: n.body, ...(n.outbox ? { outbox: n.outbox } : {}) });

// Every line of `part` is in `whole`, in order; blank ones aside.
function within(part, whole) {
  const lines = (s) => String(s).split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean), have = lines(whole);
  let i = 0;
  return lines(part).every((l) => { while (i < have.length && have[i] !== l) i++; return i++ < have.length; });
}
// fm {}: no frontmatter; null: not a YAML mapping.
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
  const index = new Map();   // the version this node last held
  const cache = new Map();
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
      await replaceFile(`${indexPath}.tmp`, indexPath);
    }
    if (changed) { const n = changed; changed = 0; onChange(n); }
  }
  // One operation at a time.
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
      await replaceFile(tmp, path);
    } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
    const st = await lstat(path);
    cache.set(n.id, { mtimeMs: st.mtimeMs, size: st.size, note: n });
    held(n, text, seen);
    return n;
  }

  async function refresh(id, st) {
    const c = cache.get(id);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.note;
    const text = await readFile(file(id), 'utf8');
    const h = sha(text), known = index.get(id), { fm, body } = parse(text);
    const extra = Object.fromEntries(Object.entries(fm ?? {}).filter(([k]) => !OWN.includes(k)));
    // A replica: a newer rev, or written by a node, unless the text was edited in place under the same rev and updated.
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

  async function current(id) {
    const st = await lstat(file(id)).catch((e) => { if (e?.code === 'ENOENT') return null; throw e; });
    if (st?.isFile()) return refresh(id, st);
    forget(id);
    return null;
  }

  // A conflict that holds nothing new, or is a delete, is dropped; a links note's is merged in.
  async function settleConflict(name) {
    const [, id, day, time, by] = CONFLICT_RE.exec(name);
    const path = join(dir, name), text = await readFile(path, 'utf8');
    const { fm, body } = parse(text);
    const cur = await current(id);
    const outbox = outboxOf(fm?.outbox) ?? null;
    const copy = conflictId(id, by ?? fm?.device ?? 'sync', `${day}${time}`);
    const live = !!cur && !cur.deleted, links = live && isLinksNote(id), one = links ? mergeLinks(cur.body, body) : null;
    // Superseded: an earlier version by the device that wrote the note now (typing makes one per save). Any other is kept,
    // as it may be a concurrent edit.
    const typed = live && valid(fm, id) && fm.device !== HAND && !(links && AUTO.includes(fm.device)) && fm.device === cur.device && fm.rev < cur.rev && fm.updated < cur.updated;
    const held = live && (links ? one === cur.body : within(body, cur.body)) && (outbox == null || JSON.stringify(cur.outbox ?? null) === JSON.stringify(outbox));
    if (fm?.deleted === true || typed || held || await current(copy)) {
      log(`${name}: nothing to keep — dropped`);
    } else if (one != null) {
      // Stamped from the two files alone: two nodes merging them write the same bytes.
      const stamp = Number.isFinite(fm?.updated) ? fm.updated : Math.round((await lstat(path)).mtimeMs);
      await save({ ...cur, created: Math.min(cur.created, Number.isFinite(fm?.created) ? fm.created : cur.created), updated: Math.max(cur.updated, stamp) + 1,
        rev: Math.max(cur.rev, Number.isInteger(fm?.rev) ? fm.rev : 0) + 1, device: MERGED, body: one }, tick());
      log(`${name}: merged into ${id}.md`);
    } else {
      const t = tick(), st = await lstat(path);
      const extra = Object.fromEntries(Object.entries(fm ?? {}).filter(([k]) => !OWN.includes(k)));
      const updated = Number.isFinite(fm?.updated) ? fm.updated : Math.round(st.mtimeMs);
      await save({ id: copy, created: Number.isFinite(fm?.created) ? fm.created : updated, updated, rev: 1, deleted: false, device: String(fm?.device ?? by ?? 'sync'), outbox, body, extra }, t);
      log(`${name}: kept as ${copy}`);
    }
    await unlink(path);
  }

  // Conflict files are settled first.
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

  // `since` and `now` are this node's clock.
  const list = (since) => serial(async () => {
    const notes = (await scan()).filter((n) => n.seen > since).sort((a, b) => b.updated - a.updated);
    return { notes: notes.map(viewNote), now: tick() };
  });

  // A stale base makes a conflict copy instead: { note, conflict: true }.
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

  // A tombstone; a stale base deletes nothing.
  const remove = (id, base, device) => serial(async () => {
    const cur = await current(id);
    if (!cur) return null;
    if (cur.deleted) return { note: viewNote(cur) };
    if (cur.rev !== base) return { note: viewNote(cur), conflict: true };
    const n = await save({ ...cur, updated: tick(), rev: cur.rev + 1, deleted: true, device });
    log(`${id}: deleted (rev ${n.rev}) by ${device}`);
    return { note: viewNote(n) };
  });

  // Read and write inside the queue, so no PUT falls between. fn returning null or the same text writes nothing.
  const edit = (id, fn, device) => serial(async () => {
    const cur = await current(id);
    if (!cur || cur.deleted) return null;
    const body = fn(cur.body);
    if (body == null || body === cur.body) return { note: viewNote(cur) };
    const n = await save({ ...cur, updated: tick(), rev: cur.rev + 1, device, body });
    log(`${id}: rev ${n.rev} by ${device} (edited)`);
    return { note: viewNote(n) };
  });
  const append = (id, text, device) => edit(id, (body) => `${body.trimEnd()}${body.trim() ? '\n\n' : ''}${text}\n`, device);

  // Takes in what Syncthing brought.
  const rescan = () => serial(scan);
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
