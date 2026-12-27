// secrets.mjs — tokens live in files, never in config.yaml, one value per file, trimmed:
// $EGPT_HOME/secrets/<node_name>/<name>. secrets/ is one Syncthing folder (src/tools/syncthing.mjs): each node
// holds every node's files and reads and writes only its own. The secrets page's are in <node_name>/managed/.
// A file not there yet is read from the older flat paths (secrets/<name>, secrets/managed/<name>).
import { readFileSync, statSync, writeFileSync, renameSync, mkdirSync, chmodSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as YAML from 'yaml';
import { cleanNodeName, isSyncArtifact } from './room-core.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';

// The voice HMAC key, shared by the synthesizer worker and its voice_service clients.
export const SYNTH_TOKEN_FILE = 'synthesizer.token';
// A boxed being's Claude credential (`claude setup-token`) when config.yaml has no sandbox_oauth_token.
export const CLAUDE_OAUTH_TOKEN_FILE = 'claude-oauth.token';
// The console / being-link HMAC key when config.yaml has no shell.token.
export const SHELL_TOKEN_FILE = 'shell.token';
// The token in the URL of an app plugin's web (limbs.app.plugins.<name>, app-plugins.mjs).
export const appPluginTokenFile = (name) => `app-plugin-${name}.token`;

// A value locked with a password in the browser (http-secrets.mjs): enc:v1:<b64 salt>:<b64 iv>:<b64 ciphertext>.
export const ENCRYPTED_PREFIX = 'enc:v1:';
export const SECRET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const MAX_SECRET_BYTES = 64 * 1024;
const META_FILE = '.meta.json', HISTORY_DIR = '.history';

export const SECRETS_FOLDER_ID = 'egpt-secrets';
// A node's folder is its cleaned node_name, unless the layout uses that name or Windows cannot make it.
const RESERVED_NODE = /^(managed|con|prn|aux|nul|com\d|lpt\d)$/;
export const nodeFolderOf = (cleaned) => (RESERVED_NODE.test(cleaned) ? null : cleaned);
// The secrets folder's .stignore (written by syncthing.mjs): only the folder of each sync.nodes name,
// never conflict copies or temp files.
export const secretsStignore = (nodes) => ['// egpt writes this file; edits are overwritten', '*.sync-conflict-*', '*.tmp-*', '.egpt-tmp-*',
  ...nodes.map(nodeFolderOf).filter(Boolean).flatMap((n) => [`!/${n}`, `!/${n}/**`]), '*', ''].join('\n');

// This node's folder name from config.yaml, or null when there is none (then the flat folder is used).
// Re-read only when the file changes; a file that does not parse keeps the last name.
const nodeSeen = new Map();
export function secretsNode(home) {
  const file = join(home, 'config', 'config.yaml'), prev = nodeSeen.get(home);
  let st;
  try { st = statSync(file); } catch { return null; }
  const stamp = `${st.mtimeMs}:${st.size}`;
  if (prev?.stamp === stamp) return prev.node;
  let node;
  try {
    const raw = String(YAML.parse(readFileSync(file, 'utf8'))?.node_name ?? '').trim();
    node = raw ? nodeFolderOf(cleanNodeName(raw)) : null;
  } catch { return prev?.node ?? null; }
  nodeSeen.set(home, { stamp, node });
  return node;
}
export const secretsDir = (home) => { const n = secretsNode(home); return n ? join(home, 'secrets', n) : join(home, 'secrets'); };
export const secretPath = (home, name) => join(secretsDir(home), name);
const oldPlaces = (home, name) => [join(home, 'secrets', name), join(home, 'secrets', 'managed', name)];
// A path from config.yaml, relative to the home: one under secrets/ resolves to this node's file if it
// exists, else is used as written.
export function homeFile(home, rel) {
  const m = /^secrets[\\/](.+)$/.exec(rel);
  if (m) { const now = secretPath(home, m[1]); if (existsSync(now)) return now; }
  return join(home, rel);
}
// the page's own folder, apart from the node's token files
export const PAGE_DIR = 'managed';
// Scopes: null = the node's managed/ (operator only); { dir } = one group's `<conversation folder>/secrets`,
// same layout, resolved by the caller from the session's chat id.
export const CHAT_SECRETS_DIR = 'secrets';
export const chatSecretsDir = (conversationDir) => join(conversationDir, CHAT_SECRETS_DIR);
export const pageDir = (home, scope = null) => (scope ? scope.dir : join(secretsDir(home), PAGE_DIR));
export const pagePath = (home, name, scope = null) => join(pageDir(home, scope), name);

// once per name
const saidOld = new Set();
const notHere = (e) => e?.code === 'ENOENT' || e?.code === 'EISDIR' || e?.code === 'ENOTDIR';

// → { token, path, warn } or { token: null, path, problem }. Node folder (file, then managed/) before the
// flat folder; a conflict copy or temp file is no secret.
export function readSecret(home, name, { platform = process.platform, log = console.warn } = {}) {
  const own = secretPath(home, name);
  if (isSyncArtifact(basename(name)) || /\.tmp-/.test(name)) return { token: null, path: own, problem: 'not a secret name' };
  const places = [own, join(secretsDir(home), PAGE_DIR, name), ...oldPlaces(home, name)];
  let path = own, token;
  for (const p of places) {
    try { token = readFileSync(p, 'utf8').trim(); path = p; break; }
    catch (e) { if (!notHere(e)) return { token: null, path: p, problem: e?.message ?? String(e) }; }
  }
  if (token === undefined) return { token: null, path: own, problem: 'missing' };
  if (!token) return { token: null, path, problem: 'empty' };
  if (token.startsWith(ENCRYPTED_PREFIX)) return { token: null, path, problem: 'encrypted' };   // locked in a browser: the node cannot use it
  if (secretsNode(home) && oldPlaces(home, name).includes(path) && !saidOld.has(path)) { saidOld.add(path); log(`[secrets] ${name}: read from ${path}, not in ${secretsDir(home)} yet (node setup/migrate.mjs moves it)`); }
  let warn = null;
  if (platform !== 'win32') {
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) warn = `mode ${mode.toString(8)}, expected 600`;
  }
  return { token, path, warn };
}

// Temp file then rename; on POSIX file 0600, folder 0700. Returns the path.
export function writeSecret(home, name, value, { platform = process.platform } = {}) {
  const path = secretPath(home, name);
  const posix = platform !== 'win32';
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (posix) for (const d of new Set([join(home, 'secrets'), secretsDir(home), dirname(path)])) chmodSync(d, 0o700);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${value}\n`, { mode: 0o600 });
    if (posix) chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return path;
}

// ── the secrets page (http-secrets.mjs) ──
// Every function takes an optional scope (saveSecret/renameSecret: options.scope). The page can never reach
// the node's own token files. Meta: managed/.meta.json { <name>: { created_by, created_at, changed_by, changed_at } }.
// History: managed/.history/<name>/<UTC stamp>, metadata only: an old plain value is never kept, an old
// locked one is kept as ciphertext (`value`).
const nameOk = (name) => typeof name === 'string' && SECRET_NAME_RE.test(name) && !/\.tmp-/.test(name) && !isSyncArtifact(name);
function needName(name) { if (!nameOk(name)) throw new Error('bad name: letters, digits, . _ - (at most 100, starting with a letter or digit)'); }
// node-token name clashes only matter in the node scope
function needFree(home, name, scope = null) { if (!scope && existsSync(secretPath(home, name))) throw new Error(`'${name}' is one of the node's own files (secrets/${name}); this page does not manage it`); }
const stampOf = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');   // 20261125T101500123Z
const posix = (platform) => platform !== 'win32';
const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 8);

// Windows equivalent of 0600/0700: owner and SYSTEM only, inheritance off. `icacls` is injectable.
const runIcacls = (args) => execFileSync('icacls', args, { stdio: 'pipe', windowsHide: true });
export function lockPath(path, { platform = process.platform, dir = false, icacls = runIcacls, user = userInfo().username } = {}) {
  if (posix(platform)) return;
  const perm = dir ? '(OI)(CI)F' : 'F';
  icacls([path, '/inheritance:r', '/grant:r', `${user}:${perm}`, `*S-1-5-18:${perm}`]);
}
function lockedDir(path, o) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (posix(o.platform)) chmodSync(path, 0o700); else lockPath(path, { ...o, dir: true });
}
function writeFile600(path, text, o) {
  lockedDir(dirname(path), o);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    if (posix(o.platform)) chmodSync(tmp, 0o600); else lockPath(tmp, o);
    renameSync(tmp, path);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}
const readStored = (home, name, scope = null) => {
  try { return readFileSync(pagePath(home, name, scope), 'utf8').replace(/\n$/, ''); }
  catch (e) { if (e?.code === 'ENOENT' || e?.code === 'EISDIR') return null; throw e; }
};

export function readMeta(home, scope = null) {
  try { return JSON.parse(readFileSync(join(pageDir(home, scope), META_FILE), 'utf8')); }
  catch (e) { if (e?.code === 'ENOENT') return {}; throw e; }
}
const writeMeta = (home, meta, o) => writeFile600(join(pageDir(home, o.scope), META_FILE), `${JSON.stringify(meta, null, 2)}\n`, o);

// The secrets the page may touch, by name: [{ name, locked, created_by, created_at, changed_by, changed_at }].
export function listSecrets(home, scope = null) {
  let files;
  try { files = readdirSync(pageDir(home, scope), { withFileTypes: true }); }
  catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
  const meta = readMeta(home, scope);
  return files.filter((f) => f.isFile() && nameOk(f.name)).map((f) => f.name).sort()
    .map((name) => ({ name, locked: readStored(home, name, scope)?.startsWith(ENCRYPTED_PREFIX) === true, ...meta[name] }));
}

// { name, value (as stored), locked, ...meta } or null.
export function getSecret(home, name, scope = null) {
  if (!nameOk(name)) return null;
  const value = readStored(home, name, scope);
  return value == null ? null : { name, value, locked: value.startsWith(ENCRYPTED_PREFIX), ...readMeta(home, scope)[name] };
}

// Newest first: [{ stamp, kind, fingerprint, value? (locked only), changed_by, changed_at, replaced_by, replaced_at }].
export function secretHistory(home, name, scope = null) {
  if (!nameOk(name)) return [];
  const dir = join(pageDir(home, scope), HISTORY_DIR, name);
  let stamps;
  try { stamps = readdirSync(dir); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
  return stamps.filter((s) => !s.includes('.tmp-')).sort().reverse()
    .map((stamp) => ({ stamp, ...JSON.parse(readFileSync(join(dir, stamp), 'utf8')) }));
}

// One secret's history, or all (name null). Returns how many entries went.
export function purgeHistory(home, name = null, scope = null) {
  if (name != null && !nameOk(name)) throw new Error('bad name');
  const root = join(pageDir(home, scope), HISTORY_DIR), dir = name == null ? root : join(root, name);
  const n = name != null ? secretHistory(home, name, scope).length : existsSync(root) ? readdirSync(root).reduce((a, d) => a + readdirSync(join(root, d)).length, 0) : 0;
  rmSync(dir, { recursive: true, force: true });
  return n;
}

// Moves a secret with its history and meta; refuses a missing source or existing target.
export function renameSecret(home, from, to, o = {}) {
  o = { platform: process.platform, scope: null, ...o };
  const { scope } = o;
  needName(from); needName(to); needFree(home, to, scope);
  if (readStored(home, from, scope) == null) throw new Error(`no secret '${from}'`);
  if (existsSync(pagePath(home, to, scope))) throw new Error(`a secret '${to}' exists`);
  renameSync(pagePath(home, from, scope), pagePath(home, to, scope));
  const hist = join(pageDir(home, scope), HISTORY_DIR);
  if (existsSync(join(hist, from))) { rmSync(join(hist, to), { recursive: true, force: true }); renameSync(join(hist, from), join(hist, to)); }
  const meta = readMeta(home, scope);
  if (meta[from]) { meta[to] = meta[from]; delete meta[from]; writeMeta(home, meta, o); }
}

// Saves a value as stored (plain or enc:v1:). What it replaces goes to the history (metadata only), who and
// when to the meta. `from` renames first. → { action: created | changed | renamed, locked }.
export function saveSecret(home, name, value, who, { from = null, now = Date.now, platform = process.platform, icacls, scope = null } = {}) {
  const o = { platform, scope, ...(icacls && { icacls }) };
  needName(name); needFree(home, name, scope);
  if (typeof value !== 'string' || !value.length) throw new Error('empty value');
  if (Buffer.byteLength(value) > MAX_SECRET_BYTES) throw new Error(`value over ${MAX_SECRET_BYTES / 1024} KB`);
  const renamed = from != null && from !== name;
  if (renamed) renameSecret(home, from, name, o);
  const at = now(), meta = readMeta(home, scope), prev = readStored(home, name, scope);
  if (prev != null) {
    const m = meta[name] ?? {};
    let stamp = at;   // two saves in one millisecond must not overwrite each other
    while (existsSync(join(pageDir(home, scope), HISTORY_DIR, name, stampOf(stamp)))) stamp += 1;
    const locked = prev.startsWith(ENCRYPTED_PREFIX);
    writeFile600(join(pageDir(home, scope), HISTORY_DIR, name, stampOf(stamp)), `${JSON.stringify({
      kind: locked ? 'encrypted' : 'plain', fingerprint: fingerprint(prev), ...(locked && { value: prev }),
      changed_by: m.changed_by ?? null, changed_at: m.changed_at ?? null, replaced_by: who, replaced_at: new Date(at).toISOString(),
    })}\n`, o);
  }
  writeFile600(pagePath(home, name, scope), `${value}\n`, o);
  const iso = new Date(at).toISOString();
  meta[name] = { created_by: meta[name]?.created_by ?? who, created_at: meta[name]?.created_at ?? iso, changed_by: who, changed_at: iso };
  writeMeta(home, meta, o);
  return { action: renamed ? 'renamed' : prev == null ? 'created' : 'changed', locked: value.startsWith(ENCRYPTED_PREFIX) };
}
