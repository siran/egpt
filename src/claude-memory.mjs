// claude-memory.mjs — a being's Claude Code auto-memory follows its conversation folder.
// The CLI keys memory by cwd (conversations-state.claudeProjects), so a renamed folder opens on an empty memory/
// while the old one strands. mergeMemory moves the old into the new and leaves the old path a link to it, so a
// being still writing there lands in the same place. Never overwrites: an entry in both with different content
// keeps both, the old one as <name>.old<ext>. The .jsonl stays put (resume finds it by id; a warm session may
// hold it open).
import { readdir, lstat, mkdir, rename, readFile, rmdir, unlink, symlink, realpath, readlink, copyFile } from 'node:fs/promises';
import { join, dirname, extname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { claudeProjects } from './conversations-state.mjs';

const fsOf = (io = {}) => ({
  readdir: io.readdir ?? readdir, lstat: io.lstat ?? lstat, mkdir: io.mkdir ?? mkdir, rename: io.rename ?? rename,
  readFile: io.readFile ?? readFile, rmdir: io.rmdir ?? rmdir, unlink: io.unlink ?? unlink,
  symlink: io.symlink ?? symlink, realpath: io.realpath ?? realpath, readlink: io.readlink ?? readlink, copyFile: io.copyFile ?? copyFile,
});

async function lstatOr(f, p) {
  try { return await f.lstat(p); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
}
async function sameTarget(f, a, b, fold) {
  try { return fold(await f.realpath(a)) === fold(await f.realpath(b)); } catch { return false; }
}
async function identical(f, a, b) {
  try {
    const [sa, sb] = [await f.lstat(a), await f.lstat(b)];
    return sa.isFile() && sb.isFile() && Buffer.from(await f.readFile(a)).equals(Buffer.from(await f.readFile(b)));
  } catch { return false; }
}
function oldName(name, present, fold) {
  const ext = extname(name), base = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const alt = `${base}.old${n > 1 ? `-${n}` : ''}${ext}`;
    if (!present.has(fold(alt))) return alt;
  }
}
const sha256Of = async (f, p) => { try { return (await f.lstat(p)).isFile() ? createHash('sha256').update(await f.readFile(p)).digest('hex') : null; } catch { return null; } };
// junction on Windows (no admin needed, absolute target); a relative symlink elsewhere
const linkTo = (f, target, at, platform) => (platform === 'win32'
  ? f.symlink(target, at, 'junction')
  : f.symlink(relative(dirname(at), target), at, 'dir'));

/**
 * Merge memory dir `from` into `to`, then make `from` a link to `to`. Throws on an fs failure (callers log it).
 * `taken`: names a dry run already placed in `to` (several old dirs into one).
 * `taken`: names already placed in `to` by a dry run (several old dirs into one).
 * The report, for unmergeMemory: files [name, place, sha256], dropped names, whole (`from` renamed to `to`),
 * created (`to` was no dir before), was / toWas (the link `from` / `to` was before).
 * @returns {{from, to, moved:number, same:number, clashes:string[], linked:boolean, note:string|null, files, dropped, whole, created, was, toWas}}
 */
export async function mergeMemory(from, to, { io, platform = process.platform, dryRun = false, taken = new Set() } = {}) {
  const f = fsOf(io);
  const { fold } = claudeProjects({ platform });
  const r = { from, to, moved: 0, same: 0, clashes: [], linked: false, note: null, files: [], dropped: [], whole: false, created: false, was: null, toWas: null };
  const at = await lstatOr(f, from);
  if (!at) return { ...r, note: 'no memory' };
  if (at.isSymbolicLink()) {
    if (await sameTarget(f, from, to, fold)) return { ...r, note: 'already linked' };
    if (!dryRun) { r.was = await f.readlink(from); r.created = !(await lstatOr(f, to)); await f.unlink(from); await f.mkdir(to, { recursive: true }); }
  } else {
    let dest = await lstatOr(f, to);
    // `to` a link back here (a rename undone) or dangling: drop it, `from` is the real one
    if (dest?.isSymbolicLink() && (await sameTarget(f, to, from, fold) || !(await sameTarget(f, to, to, fold)))) {
      if (!dryRun) { r.toWas = await f.readlink(to); await f.unlink(to); }
      dest = null;
    }
    const names = await f.readdir(from);
    const present = new Set([...(dest ? await f.readdir(to) : []), ...taken].map(fold));
    if (!present.size && names.length) {
      if (!dryRun) {
        if (dest) await f.rmdir(to);
        await f.mkdir(dirname(to), { recursive: true });
        await f.rename(from, to);
      }
      r.moved = names.length;
      r.whole = true;
      r.created = !dest;
      r.files = names.map((n) => [n, n]);
      for (const n of names) taken.add(n);
    } else {
      if (!dest && !dryRun) await f.mkdir(to, { recursive: true });
      r.created = !dest;
      for (const name of names) {
        const src = join(from, name);
        let place = name;
        if (present.has(fold(name))) {
          if (await identical(f, src, join(to, name))) { if (!dryRun) await f.unlink(src); r.same++; r.dropped.push(name); continue; }
          place = oldName(name, present, fold);
          r.clashes.push(`${name} → ${place}`);
        }
        if (!dryRun) await f.rename(src, join(to, place));
        r.moved++;
        r.files.push([name, place]);
        present.add(fold(place));
        taken.add(place);
      }
      if (!dryRun) await f.rmdir(from);
    }
  }
  if (!dryRun) {
    await linkTo(f, to, from, platform);
    for (const e of r.files) e.push(await sha256Of(f, join(to, e[1])));
  }
  return { ...r, linked: true };
}

/**
 * Undo mergeMemory's report `r`: `from` holds again what it moved out, or is again the link it was; `to` as it was.
 * Checks first and throws, touching nothing, when `from` is no longer the link to `to` or a moved file changed since.
 */
export async function unmergeMemory(r, { io, platform = process.platform, dryRun = false } = {}) {
  if (!r.linked) return;
  const f = fsOf(io);
  const { fold } = claudeProjects({ platform });
  const type = platform === 'win32' ? 'junction' : 'dir';
  if (!(await lstatOr(f, r.from))?.isSymbolicLink() || !(await sameTarget(f, r.from, r.to, fold))) throw new Error(`${r.from} is no longer the link to ${r.to}`);
  for (const [, place, sha] of r.files) {
    const p = join(r.to, place);
    if (!(await lstatOr(f, p))) throw new Error(`${p} is gone`);
    if (sha && await sha256Of(f, p) !== sha) throw new Error(`${p} changed since the move`);
  }
  for (const name of r.dropped) if (!(await lstatOr(f, join(r.to, name)))) throw new Error(`${join(r.to, name)} is gone`);
  if (dryRun) return;
  await f.unlink(r.from);
  if (r.was) await f.symlink(r.was, r.from, type);
  else await f.mkdir(r.from);
  for (const [name, place] of r.files) await f.rename(join(r.to, place), join(r.from, name));
  for (const name of r.dropped) await f.copyFile(join(r.to, name), join(r.from, name));
  if (r.created && !(await f.readdir(r.to)).length) await f.rmdir(r.to);
  if (r.toWas) await f.symlink(r.toWas, r.to, type);
}

export const describeMerge = (r, { dryRun = false } = {}) => [
  `${r.moved} ${dryRun ? 'to move' : 'moved'}`,
  ...(r.same ? [`${r.same} already there`] : []),
  ...(r.clashes.length ? [`kept both: ${r.clashes.join(', ')}`] : []),
  dryRun ? 'old path to link' : 'old path linked',
].join(', ');

/**
 * A conversation folder moved fromCwd → toCwd: each memory/ filed under the old one follows it — in ~/.claude
 * (unboxed beings) and in the store of each thread that ran there (boxed). Never throws; logs what it did.
 * @returns {Promise<object[]>} the mergeMemory report of each memory that followed (the folder-moves journal)
 */
export async function followMemory({ fromCwd, toCwd, threadIds = [], jsonlStoreRoot = null, claudeProjectsRoot = null, io, platform = process.platform, onLog = () => {} } = {}) {
  const f = fsOf(io);
  const out = [];
  const stores = [claudeProjects({ claudeProjectsRoot, platform }), ...[...new Set(threadIds)].map((threadId) => claudeProjects({ threadId, jsonlStoreRoot, platform }))];
  for (const p of stores) {
    let dirs;
    try { dirs = await f.readdir(p.root); } catch (e) { if (e?.code !== 'ENOENT') onLog(`claude memory: ${p.root}: ${e?.message ?? e}`); continue; }
    const to = p.nameOf(toCwd);
    for (const from of dirs.filter((d) => p.isOf(d, fromCwd) && p.fold(d) !== p.fold(to))) {
      const [a, b] = [join(p.root, from, 'memory'), join(p.root, to, 'memory')];
      try {
        const r = await mergeMemory(a, b, { io, platform });
        if (r.linked) { onLog(`claude memory ${a} → ${b}: ${describeMerge(r)}`); out.push(r); }
      } catch (e) { onLog(`claude memory ${a} did not follow to ${b}: ${e?.message ?? e}`); }
    }
  }
  return out;
}
