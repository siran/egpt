// 0062 — secrets/<name> becomes secrets/<node_name>/<name> (the page's secrets/managed/ too, subfolders and all).
// The whole secrets/ is then one Syncthing folder (src/secrets.mjs), each node writing only its own folder.
// A file is copied, the copy is read back and compared by SHA-256, and only then is the old one removed; a file already
// in the new place with the same bytes just has its old copy removed; one with other bytes REFUSES the migration (nothing is
// overwritten, nothing moves). Nothing is edited, so there is nothing to back up: until the end every file is in two places.
// Paths written by hand in config.yaml (remote_beings.<x>.token_file: secrets/remote-beings/x.token) are not rewritten: the
// reader resolves them to the new place (secrets.mjs homeFile), so they work before and after, on every node, from one text.
// Off Windows a moved top-level FILE leaves a symlink at its old path (something outside egpt may name it: an ssh -i, a tool's
// token_file); folders are not linked. In a container the names its shell scripts read at the old path stay put (PINNED).
// Another node's folder (a sync.nodes name) and Syncthing's own entries are never touched. Idempotent: satisfied when only
// pinned entries, other nodes' folders and links into this node's folder are left in secrets/.
import { existsSync, readFileSync, readdirSync, lstatSync, mkdirSync, copyFileSync, renameSync, rmSync, rmdirSync, chmodSync, symlinkSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import * as YAML from 'yaml';
import { cleanNodeName, isSyncArtifact } from '../src/room-core.mjs';
import { nodeFolderOf } from '../src/secrets.mjs';

export const elevated = false;
export const summary = 'secrets/<name> moves to secrets/<node_name>/<name> (copied, verified by hash, then removed), the folder every node of sync.nodes shares';

const PINNED = new Set(['ssh', 'vnc.password', 'claude-oauth.token', 'oficina-tunnel.key', 'oficina-tunnel.target', 'oficina.known_hosts']);
const SYNCTHING = new Set(['.stfolder', '.stignore', '.stversions']);
const refuse = (why) => { throw new Error(`0062 refuses: ${why}`); };
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function config(home) {
  try { const c = YAML.parse(readFileSync(join(home, 'config', 'config.yaml'), 'utf8')); return c && typeof c === 'object' ? c : {}; } catch { return {}; }
}

// Every file under `dir`, relative (a link is left alone; the walk never follows one).
function filesUnder(dir, rel = '') {
  const out = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const at = join(rel, e.name);
    if (e.isSymbolicLink() || isSyncArtifact(e.name) || /\.tmp-/.test(e.name)) continue;
    if (e.isDirectory()) out.push(...filesUnder(dir, at)); else if (e.isFile()) out.push(at);
  }
  return out;
}

export async function plan(ctx) {
  const home = ctx.egptHome, root = join(home, 'secrets'), posix = (ctx.platform ?? process.platform) !== 'win32';
  if (!existsSync(root)) return { satisfied: true, notes: ['no secrets/ folder: nothing to move'] };
  const cfg = config(home), raw = String(cfg.node_name ?? '').trim();
  const others = new Set(Object.keys(cfg.sync?.nodes ?? {}).map(cleanNodeName));
  const container = ctx.container ?? existsSync('/.dockerenv');
  const todo = [];   // top-level entries to move
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (SYNCTHING.has(e.name) || isSyncArtifact(e.name) || /\.tmp-/.test(e.name) || others.has(e.name) || (container && PINNED.has(e.name))) continue;
    if (e.isSymbolicLink()) continue;
    todo.push(e);
  }
  const node = raw ? cleanNodeName(raw) : null, folder = node && nodeFolderOf(node);
  const mine = folder ? join(root, folder) : null;
  const moving = todo.filter((e) => e.name !== folder);
  if (!moving.length) return { satisfied: true, notes: ['secrets/ holds nothing outside secrets/<node_name>/ (other nodes\' folders and pinned names aside)'] };
  if (!raw) refuse('config.yaml has no node_name (secrets/<node_name>/ cannot be named); set it first');
  if (!folder) refuse(`node_name "${raw}" cleans to "${node}", a name secrets/ already uses or Windows cannot make a folder of; rename the node`);
  if (todo.some((e) => e.name === folder && !e.isDirectory())) refuse(`secrets/${folder} is a file; move it away so secrets/${folder}/ can be made`);

  const jobs = [], clashes = [];
  for (const e of moving) {
    const files = e.isDirectory() ? filesUnder(root, e.name) : [e.name];
    for (const f of files) {
      const to = join(mine, f), from = join(root, f);
      if (!existsSync(to)) jobs.push({ from, to, copy: true });
      else if (lstatSync(to).isFile() && sha(from) === sha(to)) jobs.push({ from, to, copy: false });
      else clashes.push(relative(root, from));
    }
  }
  if (clashes.length) refuse(`secrets/${folder}/ already holds a different file for: ${clashes.join(', ')}; compare them and remove the one you do not want`);
  const links = posix ? moving.filter((e) => !e.isDirectory()).map((e) => e.name) : [];
  if (!jobs.length && !links.length) return { satisfied: true, notes: ['nothing left to move in secrets/ (empty folders, links and pinned names aside)'] };
  const handWritten = Object.entries(cfg.remote_beings ?? {}).filter(([, v]) => /^secrets[\\/]/.test(String(v?.token_file ?? ''))).map(([k]) => k);
  const notes = handWritten.length ? [`config.yaml remote_beings ${handWritten.join(', ')}: token_file keeps its text; it is read from secrets/${folder}/ once moved`] : [];
  return {
    satisfied: false,
    changes: [...jobs.map((j) => `${j.copy ? 'copy' : 'old copy of'} ${relative(root, j.from)} -> secrets/${folder}/ (verified by SHA-256, then the old one is removed)`), ...links.map((n) => `leave a link at secrets/${n}`), ...notes],
    apply: async () => {
      mkdirSync(mine, { recursive: true, mode: 0o700 });
      if (posix) { chmodSync(root, 0o700); chmodSync(mine, 0o700); }
      let moved = 0;
      for (const j of jobs) {
        if (j.copy) {
          mkdirSync(dirname(j.to), { recursive: true, mode: 0o700 });
          const tmp = `${j.to}.tmp-0062`;
          copyFileSync(j.from, tmp);
          if (posix) chmodSync(tmp, 0o600);
          if (existsSync(j.to)) { rmSync(tmp, { force: true }); throw new Error(`0062: ${relative(root, j.to)} appeared meanwhile; run it again`); }
          renameSync(tmp, j.to);
        }
        if (sha(j.from) !== sha(j.to)) throw new Error(`0062: ${relative(root, j.to)} differs from its source after the copy; the old file stays`);
        rmSync(j.from);
        moved++;
      }
      for (const e of moving) if (e.isDirectory()) pruneEmpty(join(root, e.name));
      for (const n of links) {
        const at = join(root, n);
        if (!existsSync(join(mine, n)) || existsSync(at)) continue;
        symlinkSync(join(mine, n), at);
      }
      ctx.log(`${moved} secret file(s) now in secrets/${folder}/; ${links.length} link(s) left`);
    },
  };
}

// Empty folders only: whatever is left in one (a link, a file a clash would have refused) stays.
function pruneEmpty(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) pruneEmpty(join(dir, e.name));
  try { if (!readdirSync(dir).length) rmdirSync(dir); } catch {}
}
