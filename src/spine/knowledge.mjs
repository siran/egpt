// src/spine/knowledge.mjs — sync.knowledge: what this node holds that a fixed name keeps out of in-place sync, published
// one way as node-named copies in knowledge/<node>/, the tree Syncthing shares (everything syncs, marked with node_name).
//   <node>/<surface>/<slug>/handoffs/          the room's handoffs (*.md)
//   <node>/<surface>/<slug>/memory.<being>/    the being's Claude Code auto-memory (*.md)
//   <node>/<surface>/<slug>/session.<being>.jsonl   the being's current Claude session (found by thread id)
//   <node>/<surface>/<slug>/{ssh,local,tools,outbox,directives}/   the room's node-only dirs (.ssh, .tools: dot dropped)
//   <node>/node/{config,secrets,state}/        EGPT_HOME config/, secrets/ and state/*.json
// A node writes only its own <node>/ and reads the others'. Never loaded by the node as its own. A pass on start and on a slow
// interval, copying only files whose size or mtime changed; no watcher.
import { readdir, stat, copyFile, rename, rm, mkdir, utimes, writeFile, readFile, lstat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chmod as fsChmod } from 'node:fs/promises';
import { threadFolders, slugDir, claudeProjects } from '../conversations-state.mjs';
import { jsonlStoreDirOf } from '../sandbox-cli-session.mjs';

export const KNOWLEDGE_FOLDER_ID = 'egpt-knowledge';
export const REFRESH_SCRIPT = 'refresh.x.md';
export const PASS_MS = 15 * 60_000;
const MAX_FILE = 1024 * 1024;      // a file over it is not copied (browser profiles, caches)
const MAX_SESSION = 128 * 1024 * 1024;
const TMP = '.egpt-tmp-';
const SKELETON = fileURLToPath(new URL(`../../config/skeletons/${REFRESH_SCRIPT}`, import.meta.url));

// The knowledge root's .stignore: only the mirror's half-written temp files stay out; everything else syncs, node-named.
export const KNOWLEDGE_IGNORE = [`${TMP}*`];
export const knowledgeStignore = () => ['// egpt writes this file; edits are overwritten', ...KNOWLEDGE_IGNORE, ''].join('\n');

// A handoff or memory file: a plain *.md, never a session log.
export const isKnowledgeFile = (name) => /\.md$/i.test(name) && !/\.jsonl/i.test(name) && !name.startsWith(TMP);

const dirsOf = async (p) => (await readdir(p, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
const mdOf = async (dir) => {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isFile() && isKnowledgeFile(e.name)) out.push(e.name);
  return out;
};

// Each thread's Claude project dir (memory/ and <threadId>.jsonl in it), by the thread id: a boxed being's CLI store
// (~/.egpt-jsonl/<id>, which no lease scrubs), else the operator's ~/.claude/projects, in the dir holding that thread's session.
async function projectsOf(threads, { storeRoot, claudeRoot }) {
  const out = new Map();
  const loose = [];
  for (const t of threads) {
    const store = jsonlStoreDirOf(t.threadId, storeRoot ? { jsonlStoreRoot: storeRoot } : {});
    const projects = store ? join(store, 'projects') : null;
    const boxed = projects ? await dirsOf(projects) : [];
    if (boxed.length) {
      let pick = null;
      for (const d of boxed) if (await lstat(join(projects, d, `${t.threadId}.jsonl`)).catch(() => null)) { pick = d; break; }
      for (const d of pick ? [] : boxed) if ((await mdOf(join(projects, d, 'memory'))).length) { pick = d; break; }
      if (pick) out.set(t.threadId, join(projects, pick));
    } else loose.push(t);
  }
  if (loose.length) {
    const want = new Set(loose.map((t) => `${t.threadId}.jsonl`)), at = new Map();
    const root = claudeRoot ?? claudeProjects().root;
    for (const d of await dirsOf(root)) for (const f of await readdir(join(root, d)).catch(() => [])) if (want.has(f)) at.set(f.slice(0, -6), join(root, d));
    for (const t of loose) if (at.has(t.threadId)) out.set(t.threadId, at.get(t.threadId));
  }
  return out;
}

/** → [{ room: 'surface/slug', dir, being, project }]: every room with a thread, its folder, and each being's Claude project dir (or null). */
export async function sourcesOf(state, { storeRoot = null, claudeRoot = null, roomDir = slugDir } = {}) {
  const threads = threadFolders(state);
  const at = await projectsOf(threads, { storeRoot, claudeRoot });
  const seen = new Set(), out = [];
  for (const t of threads) {
    const key = `${t.surface}/${t.slug}#${t.being}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ room: `${t.surface}/${t.slug}`, dir: roomDir(t.surface, t.slug), being: t.being, project: at.get(t.threadId) ?? null, threadId: t.threadId });
  }
  return out;
}

// Copy one file when its size or mtime differs from the copy's. → 1 if written.
async function copyIf(from, to, s) {
  const d = await stat(to).catch(() => null);
  if (d && d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2) return 0;
  await mkdir(join(to, '..'), { recursive: true });
  const tmp = join(to, '..', `${TMP}${to.split(/[\\/]/).pop()}`);
  await copyFile(from, tmp);
  await utimes(tmp, s.atime, s.mtime);
  await rename(tmp, to);
  return 1;
}

// Make `to` hold exactly `from`'s files (those `keep` admits, under maxFile bytes; subdirs when `deep`; never a link).
// A file that cannot be read is skipped. → files written or removed.
async function mirrorDir(from, to, { maxFile = MAX_FILE, keep = () => true, deep = false, top = true } = {}) {
  let changed = 0;
  const names = new Set();
  for (const e of await readdir(from, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith(TMP) || e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (deep) { names.add(e.name); changed += await mirrorDir(join(from, e.name), join(to, e.name), { maxFile, keep, deep, top: false }); }
      continue;
    }
    if (!e.isFile() || !keep(e.name)) continue;
    const s = await stat(join(from, e.name)).catch(() => null);
    if (!s || s.size > maxFile) continue;
    names.add(e.name);
    try { changed += await copyIf(join(from, e.name), join(to, e.name), s); } catch {}
  }
  for (const e of await readdir(to, { withFileTypes: true }).catch(() => [])) {
    if (names.has(e.name) || e.name.startsWith(TMP)) continue;
    await rm(join(to, e.name), { recursive: true, force: true }); changed++;
  }
  return changed;
}

// Synced private keys: a key that arrives from Windows is not 0600, and ssh refuses it. Off Windows, every file in a
// <node>/<surface>/<slug>/ssh/ dir of another node becomes 0600 and the dirs 0700 (the folder ignores permissions, so this sticks).
export async function fixKeyModes(root, node, { chmod = fsChmod, platform = process.platform } = {}) {
  if (platform === 'win32') return 0;
  let n = 0;
  const walk = async (dir, inSsh) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (inSsh) await chmod(p, 0o700).catch(() => {}); await walk(p, inSsh || e.name === 'ssh'); }
      else if (inSsh && e.isFile()) { await chmod(p, 0o600).catch(() => {}); n++; }
    }
  };
  for (const other of await dirsOf(root)) if (other !== node) await walk(join(root, other), false);
  return n;
}

// The refresh script, put in the folder of a room that writes handoffs (or is an agent); never over a file already there.
async function seedRefresh(dir) {
  const at = join(dir, 'scripts', REFRESH_SCRIPT);
  if (await lstat(at).catch(() => null)) return false;
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(at, await readFile(SKELETON, 'utf8'), 'utf8');
  return true;
}

// A room's node-only dirs, by their fixed names: published here, node-named, never loaded back as the node's own.
export const ROOM_DIRS = { '.ssh': 'ssh', local: 'local', '.tools': 'tools', outbox: 'outbox', directives: 'directives' };

/**
 * @param {object} o  root (the knowledge root); node (the cleaned node name); loadState(); egptHome (for the node level); log(line)
 * Seams: storeRoot, claudeRoot, roomDir, platform, setTimeout, clearTimeout. intervalMs, maxFile, maxSession: boot passes sync.knowledge_* (defaults here).
 */
export function createKnowledge({
  root, node, loadState, egptHome = null, log = () => {}, storeRoot = null, claudeRoot = null, roomDir = slugDir, platform = process.platform,
  setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, intervalMs = PASS_MS, maxFile = MAX_FILE, maxSession = MAX_SESSION,
}) {
  let timer = null, stopped = false, running = null;

  async function pass() {
    const state = await loadState();
    let changed = 0, rooms = 0, seeded = 0;
    for (const s of await sourcesOf(state, { storeRoot, claudeRoot, roomDir })) {
      const to = join(root, node, ...s.room.split('/'));
      try {
        const hasHandoffs = (await mdOf(join(s.dir, 'handoffs'))).length > 0;
        if (hasHandoffs) { changed += await mirrorDir(join(s.dir, 'handoffs'), join(to, 'handoffs'), { keep: isKnowledgeFile, maxFile }); rooms++; }
        if (s.project) {
          changed += await mirrorDir(join(s.project, 'memory'), join(to, `memory.${s.being}`), { keep: isKnowledgeFile, maxFile });
          const j = join(s.project, `${s.threadId}.jsonl`), js = await stat(j).catch(() => null);
          if (js && js.size <= maxSession) changed += await copyIf(j, join(to, `session.${s.being}.jsonl`), js);
        }
        for (const [name, as] of Object.entries(ROOM_DIRS)) changed += await mirrorDir(join(s.dir, name), join(to, as), { deep: true, maxFile });
        if ((hasHandoffs || s.room.startsWith('agent/')) && await seedRefresh(s.dir)) seeded++;
      } catch (e) { log(`${s.room}#${s.being}: ${e?.message ?? e}`); }
    }
    if (egptHome) {
      const at = join(root, node, 'node');
      changed += await mirrorDir(join(egptHome, 'config'), join(at, 'config'), { deep: true, maxFile });
      changed += await mirrorDir(join(egptHome, 'secrets'), join(at, 'secrets'), { deep: true, maxFile });
      changed += await mirrorDir(join(egptHome, 'state'), join(at, 'state'), { keep: (n) => extname(n) === '.json', maxFile });
    }
    await fixKeyModes(root, node, { platform });
    if (changed || seeded) log(`${changed} file(s) published into ${join(root, node)}${seeded ? `, ${REFRESH_SCRIPT} seeded in ${seeded} room(s)` : ''}`);
    return { changed, rooms, seeded };
  }

  const tick = () => {
    if (stopped) return;
    running = pass().catch((e) => log(`pass failed: ${e?.message ?? e}`)).finally(() => { if (!stopped) timer = later(tick, intervalMs); });
  };

  return {
    root, pass,
    async start() {
      await mkdir(join(root, node), { recursive: true });
      tick();
      return running;
    },
    stop() { stopped = true; cancel(timer); },
  };
}
