// claude-memory.mjs — a being's Claude Code auto-memory follows its conversation folder.
// The CLI keys memory by cwd (conversations-state.claudeProjects), so a renamed folder opens on an empty memory/
// while the old one strands. mergeMemory moves the old into the new and leaves the old path a link to it, so a
// being still writing there lands in the same place. Never overwrites: an entry in both with different content
// keeps both, the old one as <name>.old<ext>. The .jsonl stays put (resume finds it by id; a warm session may
// hold it open).
import { readdir, lstat, mkdir, rename, readFile, rmdir, unlink, symlink, realpath } from 'node:fs/promises';
import { join, dirname, extname, relative } from 'node:path';
import { claudeProjects } from './conversations-state.mjs';

const fsOf = (io = {}) => ({
  readdir: io.readdir ?? readdir, lstat: io.lstat ?? lstat, mkdir: io.mkdir ?? mkdir, rename: io.rename ?? rename,
  readFile: io.readFile ?? readFile, rmdir: io.rmdir ?? rmdir, unlink: io.unlink ?? unlink,
  symlink: io.symlink ?? symlink, realpath: io.realpath ?? realpath,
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
// junction on Windows (no admin needed, absolute target); a relative symlink elsewhere
const linkTo = (f, target, at, platform) => (platform === 'win32'
  ? f.symlink(target, at, 'junction')
  : f.symlink(relative(dirname(at), target), at, 'dir'));

/**
 * Merge memory dir `from` into `to`, then make `from` a link to `to`. Throws on an fs failure (callers log it).
 * `taken`: names a dry run already placed in `to` (several old dirs into one).
 * @returns {{from, to, moved:number, same:number, clashes:string[], linked:boolean, note:string|null}}
 */
export async function mergeMemory(from, to, { io, platform = process.platform, dryRun = false, taken = new Set() } = {}) {
  const f = fsOf(io);
  const { fold } = claudeProjects({ platform });
  const r = { from, to, moved: 0, same: 0, clashes: [], linked: false, note: null };
  const at = await lstatOr(f, from);
  if (!at) return { ...r, note: 'no memory' };
  if (at.isSymbolicLink()) {
    if (await sameTarget(f, from, to, fold)) return { ...r, note: 'already linked' };
    if (!dryRun) { await f.unlink(from); await f.mkdir(to, { recursive: true }); }
  } else {
    let dest = await lstatOr(f, to);
    // `to` a link back here (a rename undone) or dangling: drop it, `from` is the real one
    if (dest?.isSymbolicLink() && (await sameTarget(f, to, from, fold) || !(await sameTarget(f, to, to, fold)))) {
      if (!dryRun) await f.unlink(to);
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
      for (const n of names) taken.add(n);
    } else {
      if (!dest && !dryRun) await f.mkdir(to, { recursive: true });
      for (const name of names) {
        const src = join(from, name);
        let place = name;
        if (present.has(fold(name))) {
          if (await identical(f, src, join(to, name))) { if (!dryRun) await f.unlink(src); r.same++; continue; }
          place = oldName(name, present, fold);
          r.clashes.push(`${name} → ${place}`);
        }
        if (!dryRun) await f.rename(src, join(to, place));
        r.moved++;
        present.add(fold(place));
        taken.add(place);
      }
      if (!dryRun) await f.rmdir(from);
    }
  }
  if (!dryRun) await linkTo(f, to, from, platform);
  return { ...r, linked: true };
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
 */
export async function followMemory({ fromCwd, toCwd, threadIds = [], jsonlStoreRoot = null, claudeProjectsRoot = null, io, platform = process.platform, onLog = () => {} } = {}) {
  const f = fsOf(io);
  const stores = [claudeProjects({ claudeProjectsRoot, platform }), ...[...new Set(threadIds)].map((threadId) => claudeProjects({ threadId, jsonlStoreRoot, platform }))];
  for (const p of stores) {
    let dirs;
    try { dirs = await f.readdir(p.root); } catch (e) { if (e?.code !== 'ENOENT') onLog(`claude memory: ${p.root}: ${e?.message ?? e}`); continue; }
    const to = p.nameOf(toCwd);
    for (const from of dirs.filter((d) => p.isOf(d, fromCwd) && p.fold(d) !== p.fold(to))) {
      const [a, b] = [join(p.root, from, 'memory'), join(p.root, to, 'memory')];
      try {
        const r = await mergeMemory(a, b, { io, platform });
        if (r.linked) onLog(`claude memory ${a} → ${b}: ${describeMerge(r)}`);
      } catch (e) { onLog(`claude memory ${a} did not follow to ${b}: ${e?.message ?? e}`); }
    }
  }
}
