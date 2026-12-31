// knowledge.mjs — sync.knowledge: publishes what a fixed name keeps out of in-place sync, one way, as node-named copies in
// knowledge/<node>/, the tree Syncthing shares.
//   <node>/<surface>/<slug>/handoffs/          the room's handoffs (*.md)
//   <node>/<surface>/<slug>/memory.<being>/    the being's Claude Code auto-memory (*.md)
//   <node>/<surface>/<slug>/{ssh,credentials,local,tools,outbox,directives}/   the room's node-only dirs (leading dot dropped)
//   <node>/node/{config,state}/                EGPT_HOME config/ and state/*.json but chat-map.json, private to this node
//                                              (secrets/ is its own Syncthing folder)
//   <node>/node/syncthing/                     this node's Syncthing identity and config, GUI key and password removed
// A node writes only its own <node>/ and never loads it as its own. A pass on start and on an interval; no watcher.
import { readdir, stat, copyFile, rename, rm, rmdir, mkdir, utimes, writeFile, readFile, lstat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { chmod as fsChmod } from 'node:fs/promises';
import { threadFolders, slugDir, claudeProjects } from '../conversations-state.mjs';
import { jsonlStoreDirOf } from '../sandbox-cli-session.mjs';
import { createHash } from 'node:crypto';
import { secretsDir, secretsNode } from '../secrets.mjs';
import { replaceFile } from '../tools/replace-file.mjs';
import { CHAT_MAP_FILE } from './chat-map.mjs';

export const KNOWLEDGE_FOLDER_ID = 'egpt-knowledge';
export const PASS_MS = 15 * 60_000;
const MAX_FILE = 1024 * 1024;  // bigger files are not copied (browser profiles, caches)
const TMP = '.egpt-tmp-';

// Only the mirror's half-written temp files stay out of the sync.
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

// Syncthing's identity and config; its database and the GUI's key and https cert stay out.
export const SYNCTHING_FILES = ['cert.pem', 'key.pem'];
// A published config.xml never carries the GUI's REST key or password hash.
export const redactGui = (xml) => xml.replace(/(<(apikey|password)>)[^<]*(<\/\2>)/g, '$1$3');

// Each thread's Claude project dir, by thread id: a boxed being's CLI store (~/.egpt-jsonl/<id>), else the dir under
// ~/.claude/projects holding that thread's session.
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

// Copies when size or mtime differs. → 1 if written.
async function copyIf(from, to, s) {
  const d = await stat(to).catch(() => null);
  if (d && d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2) return 0;
  await mkdir(join(to, '..'), { recursive: true });
  const tmp = join(to, '..', `${TMP}${to.split(/[\\/]/).pop()}`);
  await copyFile(from, tmp);
  await utimes(tmp, s.atime, s.mtime);
  await replaceFile(tmp, to);
  return 1;
}

// Makes `to` hold exactly `from`'s admitted files under maxFile (subdirs when `deep`; never a link). An unreadable file is
// skipped. → files written or removed.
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

// ssh refuses a key that is not 0600, and one synced from Windows is not. Off Windows, another node's ssh/, credentials/ and
// syncthing/ files become 0600 and their dirs 0700 (the folder ignores permissions, so it sticks).
// `all` (the secrets folder): the root and every file of every other folder too.
export async function fixKeyModes(root, node, { chmod = fsChmod, platform = process.platform, all = false } = {}) {
  if (platform === 'win32') return 0;
  let n = 0;
  if (all) await chmod(root, 0o700).catch(() => {});
  const walk = async (dir, inSsh) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (inSsh) await chmod(p, 0o700).catch(() => {}); await walk(p, inSsh || ['ssh', 'credentials', 'syncthing'].includes(e.name)); }
      else if (inSsh && e.isFile()) { await chmod(p, 0o600).catch(() => {}); n++; }
    }
  };
  for (const other of await dirsOf(root)) {
    if (other === node) continue;
    if (all) await chmod(join(root, other), 0o700).catch(() => {});
    await walk(join(root, other), all);
  }
  return n;
}

// Nothing else from Syncthing's home.
async function publishSyncthing(from, to, maxFile) {
  let changed = 0;
  for (const f of SYNCTHING_FILES) {
    const s = await stat(join(from, f)).catch(() => null);
    if (s?.isFile() && s.size <= maxFile) { try { changed += await copyIf(join(from, f), join(to, f), s); } catch {} }
  }
  const xml = await readFile(join(from, 'config.xml'), 'utf8').catch(() => null);
  if (xml != null && xml.length <= maxFile) {
    const text = redactGui(xml);
    if (await readFile(join(to, 'config.xml'), 'utf8').catch(() => null) !== text) {
      await mkdir(to, { recursive: true });
      const tmp = join(to, `${TMP}config.xml`);
      await writeFile(tmp, text, 'utf8');
      await rename(tmp, join(to, 'config.xml'));
      changed++;
    }
  }
  return changed;
}

// Session logs are not published: removes any session.*.jsonl under this node's own tree.
async function dropSessions(own) {
  let n = 0;
  for (const surface of await dirsOf(own)) {
    if (surface === 'node') continue;
    for (const slug of await dirsOf(join(own, surface))) {
      for (const e of await readdir(join(own, surface, slug), { withFileTypes: true }).catch(() => [])) {
        if (e.isFile() && /^session\..+\.jsonl$/.test(e.name)) { await rm(join(own, surface, slug, e.name), { force: true }).catch(() => {}); n++; }
      }
    }
  }
  return n;
}

// Removes the copy of secrets/ under this node's tree, a file only once the same bytes are in this node's secrets folder
// (`now`; null = no folder yet, nothing removed).
const sha = async (p) => createHash('sha256').update(await readFile(p)).digest('hex');
async function dropOldSecrets(old, now, rel = '') {
  if (!now) return 0;
  let n = 0;
  for (const e of await readdir(join(old, rel), { withFileTypes: true }).catch(() => [])) {
    const at = join(rel, e.name);
    if (e.isDirectory()) { n += await dropOldSecrets(old, now, at); await rmdir(join(old, at)).catch(() => {}); continue; }
    const same = await Promise.all([sha(join(old, at)), sha(join(now, at))]).then(([a, b]) => a === b, () => false);
    if (same) { await rm(join(old, at), { force: true }); n++; }
  }
  return n;
}

// A room's node-only dirs, published node-named.
export const ROOM_DIRS = { '.ssh': 'ssh', local: 'local', '.tools': 'tools', outbox: 'outbox', directives: 'directives', '.credentials': 'credentials' };

/**
 * @param {object} o  root (the knowledge root); node (the cleaned node name); loadState(); egptHome (for the node level); log(line)
 * Seams: storeRoot, claudeRoot, roomDir, platform, setTimeout, clearTimeout. intervalMs, maxFile: boot passes sync.knowledge_* (defaults here).
 */
export function createKnowledge({
  root, node, loadState, egptHome = null, log = () => {}, storeRoot = null, claudeRoot = null, roomDir = slugDir, platform = process.platform,
  setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, intervalMs = PASS_MS, maxFile = MAX_FILE,
}) {
  let timer = null, stopped = false, running = null;

  async function pass() {
    const state = await loadState();
    let changed = 0, rooms = 0;
    for (const s of await sourcesOf(state, { storeRoot, claudeRoot, roomDir })) {
      const to = join(root, node, ...s.room.split('/'));
      try {
        const hasHandoffs = (await mdOf(join(s.dir, 'handoffs'))).length > 0;
        if (hasHandoffs) { changed += await mirrorDir(join(s.dir, 'handoffs'), join(to, 'handoffs'), { keep: isKnowledgeFile, maxFile }); rooms++; }
        if (s.project) {
          changed += await mirrorDir(join(s.project, 'memory'), join(to, `memory.${s.being}`), { keep: isKnowledgeFile, maxFile });
        }
        for (const [name, as] of Object.entries(ROOM_DIRS)) changed += await mirrorDir(join(s.dir, name), join(to, as), { deep: true, maxFile });
      } catch (e) { log(`${s.room}#${s.being}: ${e?.message ?? e}`); }
    }
    if (egptHome) {
      const at = join(root, node, 'node');
      changed += await mirrorDir(join(egptHome, 'config'), join(at, 'config'), { deep: true, maxFile });
      changed += await mirrorDir(join(egptHome, 'state'), join(at, 'state'), { keep: (n) => extname(n) === '.json' && n !== CHAT_MAP_FILE, maxFile });
      changed += await publishSyncthing(join(egptHome, 'state', 'syncthing'), join(at, 'syncthing'), maxFile);
    }
    changed += await dropSessions(join(root, node));
    if (egptHome) changed += await dropOldSecrets(join(root, node, 'node', 'secrets'), secretsNode(egptHome) ? secretsDir(egptHome) : null);
    await fixKeyModes(root, node, { platform });
    if (egptHome) await fixKeyModes(join(egptHome, 'secrets'), null, { platform, all: true });
    if (changed) log(`${changed} file(s) published into ${join(root, node)}`);
    return { changed, rooms };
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
