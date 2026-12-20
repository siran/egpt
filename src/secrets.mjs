// secrets.mjs — tokens live in a folder, never in config.yaml (operator 2026-10-23), one value per file, trimmed:
// $EGPT_HOME/secrets/<node_name>/<name> (operator 2026-12-19: a folder per node; the whole secrets/ is one Syncthing folder,
// src/tools/syncthing.mjs, so each node holds every node's, and reads and writes only its own). The page's are in
// secrets/<node_name>/managed/. secretPath is the one place that decides; a file not there yet is read from where it was
// before the folder per node (secrets/<name>, secrets/managed/<name>) until migration 0062 has moved it.
// Read by the Telegram limb (telegram-<connection>.token) and the voice HMAC (synthesizer.token).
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
// A node's folder is its cleaned node_name, unless that is a name the layout already uses (managed/) or Windows cannot make a folder of.
const RESERVED_NODE = /^(managed|con|prn|aux|nul|com\d|lpt\d)$/;
export const nodeFolderOf = (cleaned) => (RESERVED_NODE.test(cleaned) ? null : cleaned);
// What the sync.nodes names share: the folder of each node, nothing else at the top (the old flat files and folders stay out),
// never a conflict copy or a temp file. Written by syncthing.mjs; the peers are sync.nodes and nobody else.
export const secretsStignore = (nodes) => ['// egpt writes this file; edits are overwritten', '*.sync-conflict-*', '*.tmp-*', '.egpt-tmp-*',
  ...nodes.map(nodeFolderOf).filter(Boolean).flatMap((n) => [`!/${n}`, `!/${n}/**`]), '*', ''].join('\n');

// This node's folder name: node_name in $EGPT_HOME/config/config.yaml, cleaned; null when there is none yet (then the old flat
// folder is used). Read again only when the file changes; a file that does not parse keeps the last name.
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
// A path written by hand in config.yaml, relative to the home (remote_beings.<x>.token_file: secrets/remote-beings/x.token):
// one under secrets/ is this node's file where it is now, else where it says.
export function homeFile(home, rel) {
  const m = /^secrets[\\/](.+)$/.exec(rel);
  if (m) { const now = secretPath(home, m[1]); if (existsSync(now)) return now; }
  return join(home, rel);
}
// What the page manages lives in its own folder, never beside the node's token files (shell.token, telegram-*.token …).
export const PAGE_DIR = 'managed';
// SCOPES: the page manages one scope at a time. null = the NODE scope (secrets/managed/ itself, operator only); { dir } = ONE
// GROUP's scope: dir is `<the group's conversation folder>/secrets`, resolved by the caller (http-secrets.mjs, from the chat id of
// the session, server-side) with the same layout as the node's (files, .meta.json, .history/) rooted there. The folder is the
// conversation's own (a Telegram topic, a /split and a /join room share their group's), so a folder rename carries its secrets.
export const CHAT_SECRETS_DIR = 'secrets';
export const chatSecretsDir = (conversationDir) => join(conversationDir, CHAT_SECRETS_DIR);
export const pageDir = (home, scope = null) => (scope ? scope.dir : join(secretsDir(home), PAGE_DIR));
export const pagePath = (home, name, scope = null) => join(pageDir(home, scope), name);

// Said once per name: a secret read from where it was before the folder per node.
const saidOld = new Set();
const notHere = (e) => e?.code === 'ENOENT' || e?.code === 'EISDIR' || e?.code === 'ENOTDIR';

// { token, path, warn } or { token: null, path, problem }. The node's own folder first (its file, else the one the page saved),
// then the same two in the old flat folder. A name that is a conflict copy or a temp file is no secret.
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

// Writes one secret: temp file then rename; on POSIX the file is 0600 and the folder 0700. Returns its path.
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

// ── the operator's secrets page (http-secrets.mjs): list, history, meta, rename ──
// Every function below takes an optional scope (see SCOPES) as its last argument (saveSecret/renameSecret: options.scope).
// Everything the node-scope page manages is under secrets/<node>/managed/ (PAGE_DIR), apart from the node's token files: the page can
// neither list, read nor overwrite shell.token, telegram-*.token, … (a name that is a file in secrets/<node>/ is refused).
// Meta: managed/.meta.json { <name>: { created_by, created_at, changed_by, changed_at } }.
// History: managed/.history/<name>/<UTC stamp>, one per save, METADATA ONLY: JSON { kind: plain | encrypted, fingerprint
// (first 8 hex of the SHA-256 of the replaced value), changed_by, changed_at (who wrote it, when), replaced_by,
// replaced_at }. An old plain value is never kept; an old locked value is kept as its ciphertext (`value`, enc:v1:),
// which only its password opens. purgeHistory forgets it. A name outside SECRET_NAME_RE, a dotfile and a *.tmp-*
// file are never listed or written here. On Windows each folder and file is locked to the user and SYSTEM (lockPath).
const nameOk = (name) => typeof name === 'string' && SECRET_NAME_RE.test(name) && !/\.tmp-/.test(name) && !isSyncArtifact(name);
function needName(name) { if (!nameOk(name)) throw new Error('bad name: letters, digits, . _ - (at most 100, starting with a letter or digit)'); }
// The node's own token files only clash in the node scope: a group's folder is nowhere near them.
function needFree(home, name, scope = null) { if (!scope && existsSync(secretPath(home, name))) throw new Error(`'${name}' is one of the node's own files (secrets/${name}); this page does not manage it`); }
const stampOf = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');   // 20261125T101500123Z
const posix = (platform) => platform !== 'win32';
const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 8);

// Windows: the owner and SYSTEM only, inheritance off (what 0600/0700 are on POSIX; chmod does nothing there). `icacls` is a seam.
const runIcacls = (args) => execFileSync('icacls', args, { stdio: 'pipe', windowsHide: true });
export function lockPath(path, { platform = process.platform, dir = false, icacls = runIcacls, user = userInfo().username } = {}) {
  if (posix(platform)) return;
  const perm = dir ? '(OI)(CI)F' : 'F';
  icacls([path, '/inheritance:r', '/grant:r', `${user}:${perm}`, `*S-1-5-18:${perm}`]);
}
// A group's scope keeps the group bits (770/660): with POSIX ACLs they are the mask, so 700/600 would blank the conversation
// folder's inherited per-being entries and the group's own beings could not read its secrets. `other` stays 0 in both scopes.
function lockedDir(path, o) {
  const m = o.scope ? 0o770 : 0o700;
  mkdirSync(path, { recursive: true, mode: m });
  if (posix(o.platform)) chmodSync(path, m); else lockPath(path, { ...o, dir: true });
}
function writeFile600(path, text, o) {
  lockedDir(dirname(path), o);
  const tmp = `${path}.tmp-${process.pid}`;
  const m = o.scope ? 0o660 : 0o600;
  try {
    writeFileSync(tmp, text, { mode: m });
    if (posix(o.platform)) chmodSync(tmp, m); else lockPath(tmp, o);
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

// [{ name, locked, created_by, created_at, changed_by, changed_at }], by name; the secrets the page may touch.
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

// Newest first: [{ stamp, kind, fingerprint, value? (ciphertext, locked ones only), changed_by, changed_at, replaced_by, replaced_at }].
export function secretHistory(home, name, scope = null) {
  if (!nameOk(name)) return [];
  const dir = join(pageDir(home, scope), HISTORY_DIR, name);
  let stamps;
  try { stamps = readdirSync(dir); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
  return stamps.filter((s) => !s.includes('.tmp-')).sort().reverse()
    .map((stamp) => ({ stamp, ...JSON.parse(readFileSync(join(dir, stamp), 'utf8')) }));
}

// Forgets the history of one secret, or of all of them (name null). Returns how many entries went.
export function purgeHistory(home, name = null, scope = null) {
  if (name != null && !nameOk(name)) throw new Error('bad name');
  const root = join(pageDir(home, scope), HISTORY_DIR), dir = name == null ? root : join(root, name);
  const n = name != null ? secretHistory(home, name, scope).length : existsSync(root) ? readdirSync(root).reduce((a, d) => a + readdirSync(join(root, d)).length, 0) : 0;
  rmSync(dir, { recursive: true, force: true });
  return n;
}

// Moves a secret with its history and meta. Refuses a missing source or an existing target.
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

// Saves a value as stored (plain, or an enc:v1: string the browser made); what it replaces goes to the history as
// metadata only (see above) and who/when to the meta. `from`: the name it had, a rename first.
// Returns { action: created | changed | renamed, locked }.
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
