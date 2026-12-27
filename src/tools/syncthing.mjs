// src/tools/syncthing.mjs — config `sync`: the Syncthing the spine installs, configures and keeps running while sync is on
// (room-core syncModeOf). Its file watcher is the change detection; the other sync.nodes get the change.
//   - a pinned official release (SYNCTHING_ASSETS: SHA-256 from the release's sha256sum.txt.asc) into EGPT_HOME/bin;
//   - home EGPT_HOME/state/syncthing; REST on GUI_ADDRESS only, its key in state/syncthing/apikey (never config or logs);
//   - its first serve already runs OPTIONS and the GUI login (firstConfigOf, then `syncthing generate`): no window of defaults;
//   - configured over REST on every start: OPTIONS, the peers, the folder FOLDER_ID at the conversations root, and, with
//     `knowledge`, the folder KNOWLEDGE_FOLDER_ID at the knowledge root (src/spine/knowledge.mjs: handoffs and memory, per node);
//   - with `secrets`, the folder SECRETS_FOLDER_ID at EGPT_HOME/secrets (src/secrets.mjs: a folder per node_name, each node writes only its own);
//     peers are sync.nodes and nobody else (devices are replaced, never an introducer or auto-accept); without it, a folder left by an earlier start is removed;
//   - with `notes`, the folder NOTES_FOLDER_ID at EGPT_HOME/notes (src/bridges/app-notes.mjs), two-way: the operator's notes, whose
//     store takes a replica in by its rev and turns a Syncthing conflict file into a conflict copy;
//   - the root's .stignore written from sync.chats (stignoreOf): <surface>/<folder>, <surface> (its every chat) or all;
//   - restarted with backoff while the spine runs, stopped with it; its pid in state/syncthing/syncthing.pid.
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, existsSync, readFileSync, rmSync, openSync, writeSync, ftruncateSync, closeSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { procArgv } from './screen-tunnel.mjs';
import { fileFromArchive, RESTART_MIN_MS, RESTART_MAX_MS } from './front-door.mjs';
import { KNOWLEDGE_FOLDER_ID, knowledgeStignore } from '../spine/knowledge.mjs';
import { NOTES_FOLDER_ID, notesStignore } from '../bridges/app-notes.mjs';
import { SECRETS_FOLDER_ID, secretsStignore } from '../secrets.mjs';

// Bump the version and every hash together, from https://github.com/syncthing/syncthing/releases (sha256sum.txt.asc).
export const SYNCTHING_VERSION = '2.2.0';
export const SYNCTHING_ASSETS = {
  'linux-x64': { file: `syncthing-linux-amd64-v${SYNCTHING_VERSION}.tar.gz`, exe: 'syncthing', sha256: '7482a95771c7ac7adf1b59dd1c471ca11ab54387c35557a209d09a7b363dcda4' },
  'linux-arm64': { file: `syncthing-linux-arm64-v${SYNCTHING_VERSION}.tar.gz`, exe: 'syncthing', sha256: 'b318c3e4952685cc339587a5039a704e5f6c74fe39dd734b5623306f83ae4a36' },
  'darwin-x64': { file: `syncthing-macos-amd64-v${SYNCTHING_VERSION}.zip`, exe: 'syncthing', sha256: 'dbeed9ad6030fa4c1fbc8dd4871dd212711846346193e3ba8ff639575f60962f' },
  'darwin-arm64': { file: `syncthing-macos-arm64-v${SYNCTHING_VERSION}.zip`, exe: 'syncthing', sha256: '03b1a6e64ee32d953d3f4739e6e5134eb8ad6595045a55c1961427e47f3b73c4' },
  'win32-x64': { file: `syncthing-windows-amd64-v${SYNCTHING_VERSION}.zip`, exe: 'syncthing.exe', sha256: 'b1d231de3656f3f0160f0cac88c6652da8e568827971a7b418b2c07de3184315' },
};
export const GUI_ADDRESS = '127.0.0.1:8384';
export const FOLDER_ID = 'egpt-conversations';
export const GUI_USER = 'egpt';
export const OPTIONS = {
  listenAddresses: ['tcp://0.0.0.0:22000'], globalAnnounceEnabled: false, localAnnounceEnabled: true, relaysEnabled: false, natEnabled: false,
  urAccepted: -1, crashReportingEnabled: false,
};
export const CONFIG_VERSION = 52;   // SYNCTHING_VERSION's config.xml version (lib/config CurrentVersion)
// Per chat, fixed names the code reads as this node's own: not shared in place, so they cannot clobber or double-act. The
// knowledge folder (spine/knowledge.mjs) publishes each as a node-named copy (pi-sessions, a pi being's session store, is not published).
export const NODE_ONLY = ['local', '.tools', 'outbox', 'directives', '.ssh', '.credentials', 'pi-sessions'];
export const CHAT_RE = /^[^/\\]+(\/[^/\\]+)?$/;   // <surface>/<folder> or <surface>
export const MIN_DISK_FREE = { value: 5, unit: 'GB' };   // both folders stop pulling below this, so a first sync cannot fill the disk
const STABLE_MS = 60_000;
const READY_TRIES = 120;

// sync.chats → null (all), else the <surface>/<folder>s and <surface>s it lists.
export function sharedChats(chats) {
  const list = [].concat(chats ?? []).map((c) => String(c).trim());
  return list.includes('all') ? null : list.filter((c) => CHAT_RE.test(c));
}

// Syncthing hides .stignore on Windows, where a truncating open of a hidden file is EPERM: an existing one is rewritten in place.
function rewriteFile(path, text) {
  if (!existsSync(path)) return writeFileSync(path, text);
  const fd = openSync(path, 'r+'), bytes = Buffer.from(text);
  try { writeSync(fd, bytes, 0, bytes.length, 0); ftruncateSync(fd, bytes.length); } finally { closeSync(fd); }
}

// sync.chats → .stignore: first match wins, so the per-chat dirs go first, then each shared chat or surface, then everything else.
// `addressed` (sync.addressed): outbox/<node>/ for each node syncs, the files of the root outbox/ still do not.
// `nodes` (sync.nodes names): only a node-suffixed beat travels; a plain heartbeats/<name>.yaml stays where it was written until it is marked.
// `content` (sync.content): all (default); text: no chat's media/; transcripts: only each shared chat's transcript.*.md (the beat,
// outbox and node lines are dropped). There each chat dir is un-ignored by a `!` after its other children are ignored: without it
// Syncthing leaves the parent dirs ignored and the db holds the files orphaned (first match wins; `!` includes: docs.syncthing.net/users/ignoring.html).
export const SYNC_CONTENTS = ['all', 'text', 'transcripts'];
export function stignoreOf(chats, addressed = [], nodes = [], content = 'all') {
  const shared = sharedChats(chats), esc = (c) => c.replace(/[\\*?[\]{}]/g, '\\$&');
  if (content === 'transcripts') {
    return [
      '// egpt writes this file from sync.chats; edits are overwritten',
      '#escape=\\',
      ...(shared ? shared.map((c) => (c.includes('/') ? esc(c) : `${esc(c)}/*`)) : ['*/*']).flatMap((c) => [`!/${c}/transcript.*.md`, `/${c}/*`, `!/${c}`]),
      '*',
      '',
    ].join('\n');
  }
  return [
    '// egpt writes this file from sync.chats; edits are overwritten',
    '#escape=\\',
    ...NODE_ONLY.flatMap((d) => (d === 'outbox' && addressed.length ? [...addressed.map((n) => `!/*/*/outbox/${n}`), '/*/*/outbox/*'] : [`/*/*/${d}`])),
    ...(content === 'text' ? ['/*/*/media'] : []),
    ...nodes.flatMap((n) => [`!/*/*/heartbeats/*.${n}.yaml`, `!/*/*/heartbeats/*.${n}.yaml.pausado`]),
    ...(nodes.length ? ['/*/*/heartbeats/*.yaml', '/*/*/heartbeats/*.yaml.pausado'] : []),
    ...(shared ? [...shared.map((c) => `!/${esc(c)}`), '*'] : []),
    '',
  ].join('\n');
}

// The config.xml written before the first serve; `syncthing generate` then adds the key pair and hashes the GUI password.
export function firstConfigOf({ options = OPTIONS, guiAddress = GUI_ADDRESS, key }) {
  const el = (name, value) => `        <${name}>${value}</${name}>`;
  return [
    `<configuration version="${CONFIG_VERSION}">`,
    '    <gui enabled="true" tls="false">',
    el('address', guiAddress), el('user', GUI_USER), el('apikey', key),
    '    </gui>',
    '    <options>',
    ...Object.entries(options).flatMap(([k, v]) => [].concat(v).map((x) => el(k === 'listenAddresses' ? 'listenAddress' : k, x))),
    '    </options>',
    '</configuration>',
    '',
  ].join('\n');
}

// sync.nodes minus this node, those with a device id: [{ deviceID, name, addresses }] (sync.addresses.<node>, else dynamic).
export function peersOf({ node, nodes = {}, addresses = {} }) {
  return Object.entries(nodes ?? {}).filter(([name, id]) => name !== node && id)
    .map(([name, id]) => ({ deviceID: String(id).toUpperCase(), name, addresses: [].concat(addresses?.[name] ?? 'dynamic').map(String) }));
}

/**
 * @param {object} o  egptHome; root (the conversations folder); node (node_name); nodes, addresses, chats (config sync);
 *   knowledge (the knowledge root to share too, or null); secrets (the secrets root, or null); notes (the notes root, or null); log(line)
 * Seams (tests): spawn, fetch, platform, arch, argvOf(pid), kill(pid), onExit(fn), setTimeout/clearTimeout, guiAddress, options.
 */
export function createSyncthing({
  egptHome, root, node, nodes = {}, addresses = {}, chats = [], knowledge = null, secrets = null, notes = null, addressed = false, content = 'all', minDiskFree = MIN_DISK_FREE, log = () => {},
  spawn = nodeSpawn, fetch = globalThis.fetch, platform = process.platform, arch = process.arch,
  argvOf = procArgv, kill = (pid) => process.kill(pid), onExit = (fn) => process.once('exit', fn),
  setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout, guiAddress = GUI_ADDRESS, options = OPTIONS,
}) {
  const asset = SYNCTHING_ASSETS[`${platform}-${arch}`] ?? null;
  const bin = join(egptHome, 'bin', `syncthing-${SYNCTHING_VERSION}${platform === 'win32' ? '.exe' : ''}`);
  const home = join(egptHome, 'state', 'syncthing');
  const pidFile = join(home, 'syncthing.pid');
  const keyFile = join(home, 'apikey');
  const configFile = join(home, 'config.xml');
  const stignore = join(root, '.stignore');
  const peers = peersOf({ node, nodes, addresses });
  let child = null, stopped = false, backoff = RESTART_MIN_MS, retry = null, stable = null, key = null, saidId = false;

  async function install() {
    if (existsSync(bin)) return bin;
    if (!asset) throw new Error(`no Syncthing release for ${platform}-${arch} (${Object.keys(SYNCTHING_ASSETS).join(', ')}): put one at ${bin}`);
    log(`fetching Syncthing ${SYNCTHING_VERSION} (${asset.file}) into ${bin}`);
    const r = await fetch(`https://github.com/syncthing/syncthing/releases/download/v${SYNCTHING_VERSION}/${asset.file}`);
    if (!r.ok) throw new Error(`could not fetch ${asset.file} (${r.status})`);
    const archive = Buffer.from(await r.arrayBuffer());
    const sha = createHash('sha256').update(archive).digest('hex');
    if (sha !== asset.sha256) throw new Error(`${asset.file}: SHA-256 ${sha} is not the pinned ${asset.sha256}; not installed`);
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(`${bin}.tmp`, fileFromArchive(archive, asset.exe), { mode: 0o755 });
    renameSync(`${bin}.tmp`, bin);
    return bin;
  }

  function apiKey() {
    try { const k = readFileSync(keyFile, 'utf8').trim(); if (k) return k; } catch {}
    const k = randomBytes(24).toString('base64url');
    writeFileSync(keyFile, k, { mode: 0o600 });
    return k;
  }

  // Before the first serve. A generate that leaves no GUI password removes the file, so the next attempt writes it again.
  async function firstConfig(exe) {
    if (existsSync(configFile)) return;
    writeFileSync(configFile, firstConfigOf({ options, guiAddress, key }));
    try {
      await new Promise((done, fail) => {
        const c = spawn(exe, ['generate', '--home', home, '--gui-password', '-'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, STNOUPGRADE: '1' } });
        c.stdout?.on('data', said);
        c.stderr?.on('data', said);
        c.on('error', fail);
        c.on('exit', (code) => (code === 0 ? done() : fail(new Error(`syncthing generate exited ${code}`))));
        c.stdin?.end(`${key}\n`);
      });
      if (!/<password>\$2[aby]\$/.test(readFileSync(configFile, 'utf8'))) throw new Error('syncthing generate set no GUI password');
    } catch (e) { rmSync(configFile, { force: true }); throw e; }
  }

  async function rest(method, path, body) {
    const r = await fetch(`http://${guiAddress}${path}`, {
      method, headers: { 'X-API-Key': key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${String(await r.text()).trim().slice(0, 200)}`);
    return method === 'GET' ? r.json() : null;
  }

  // Waits for the REST API, then sets the same config every start; a change Syncthing applies only on restart, restarts it.
  async function configure(c) {
    let status = null;
    for (let i = 0; !status && child === c; i++) {
      try { status = await rest('GET', '/rest/system/status'); }
      catch (e) { if (i >= READY_TRIES) throw e; await new Promise((done) => later(done, 1000)); }
    }
    if (!status) return;
    const me = status.myID;
    if (!saidId) {
      saidId = true;
      const said = nodes?.[node];
      log(`this node's Syncthing id: ${me}${said && String(said).toUpperCase() !== me ? ` (sync.nodes.${node} says ${said})` : ''}`);
    }
    await rest('PATCH', '/rest/config/options', options);
    await rest('PUT', '/rest/config/devices', [{ deviceID: me, name: node }, ...peers]);
    const folder = (id, label, path, extra = {}) => rest('PUT', `/rest/config/folders/${id}`, {
      id, label, path, type: 'sendreceive', minDiskFree, ...extra,
      devices: [me, ...peers.map((p) => p.deviceID)].map((deviceID) => ({ deviceID })), fsWatcherEnabled: true, versioning: { type: '' },
    });
    await folder(FOLDER_ID, 'eGPT conversations', root);
    // fsWatcherDelayS 1 (default 10 each way): transcription requests and answers travel here.
    if (knowledge) await folder(KNOWLEDGE_FOLDER_ID, 'eGPT knowledge', knowledge, { ignorePerms: true, fsWatcherDelayS: 1 });   // the spine sets key modes itself
    if (secrets) await folder(SECRETS_FOLDER_ID, 'eGPT secrets', secrets, { ignorePerms: true });   // the spine sets modes itself
    else if (existsSync(configFile) && readFileSync(configFile, 'utf8').includes(`id="${SECRETS_FOLDER_ID}"`)) await rest('DELETE', `/rest/config/folders/${SECRETS_FOLDER_ID}`);
    if (notes) await folder(NOTES_FOLDER_ID, 'eGPT notes', notes, { ignorePerms: true });
    if ((await rest('GET', '/rest/config/restart-required')).requiresRestart) {
      log('restarting it for its new config');
      return rest('POST', '/rest/system/restart');
    }
    // A login on the GUI, so another local account cannot drive it; last, as Syncthing then restarts its REST listener.
    const gui = await rest('GET', '/rest/config/gui');
    if (gui.user !== GUI_USER || !gui.password) await rest('PATCH', '/rest/config/gui', { user: GUI_USER, password: key });
  }

  function reapStale() {
    let pid = null;
    try { pid = Number(readFileSync(pidFile, 'utf8')) || null; } catch {}
    if (pid && argvOf(pid).some((a) => basename(a).startsWith('syncthing'))) {
      try { kill(pid); log(`stopped the syncthing (pid ${pid}) a previous spine left running`); } catch (e) { log(`could not stop the old syncthing pid ${pid}: ${e?.message ?? e}`); }
    }
    rmSync(pidFile, { force: true });
  }

  function again(why) {
    if (stopped) return;
    log(`${why}; again in ${Math.round(backoff / 1000)}s`);
    retry = later(attempt, backoff);
    backoff = Math.min(backoff * 2, RESTART_MAX_MS);
  }

  // Syncthing's lines without its timestamp (the node log stamps its own).
  function said(chunk) {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const line = raw.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\s+/, '').trim();
      if (line) log(line.slice(0, 400));
    }
  }

  async function attempt() {
    retry = null;
    if (stopped) return;
    let exe;
    try { exe = await install(); } catch (e) { again(`not installed: ${e?.message ?? e}`); return; }
    try { await firstConfig(exe); } catch (e) { again(`no first config: ${e?.message ?? e}`); return; }
    if (stopped) return;
    const env = { ...process.env, STGUIADDRESS: guiAddress, STGUIAPIKEY: key, STNOUPGRADE: '1', STMONITORED: 'yes' };
    const c = spawn(exe, ['serve', '--no-browser', '--home', home], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
    child = c;
    let ended = false;
    const end = (why) => {
      if (ended) return;
      ended = true;
      cancel(stable);
      if (child === c) child = null;
      again(why);
    };
    c.stdout?.on('data', said);
    c.stderr?.on('data', said);
    c.on('exit', (code, signal) => end(`exited (${signal ?? code})`));
    c.on('error', (e) => end(`could not run ${exe}: ${e?.message ?? e}`));
    if (c.pid) writeFileSync(pidFile, String(c.pid));
    log(`running ${exe}: ${root}${[knowledge, secrets, notes].filter(Boolean).map((p) => ` and ${p}`).join('')} shared with ${peers.map((p) => p.name).join(', ') || 'no device yet'} (pid ${c.pid})`);
    stable = later(() => { if (child === c) backoff = RESTART_MIN_MS; }, STABLE_MS);
    try { await configure(c); } catch (e) { log(`not configured: ${e?.message ?? e}`); }
  }

  function stop() {
    stopped = true;
    cancel(retry);
    cancel(stable);
    const c = child;
    child = null;
    if (c?.pid) { try { kill(c.pid); } catch {} }
    rmSync(pidFile, { force: true });
  }

  return {
    bin, home,
    async start() {
      mkdirSync(home, { recursive: true });
      mkdirSync(root, { recursive: true });
      for (const c of [].concat(chats ?? []).map((x) => String(x).trim())) if (c !== 'all' && !CHAT_RE.test(c)) log(`sync.chats: ${JSON.stringify(c)} is not <surface>, <surface>/<folder> or all; not shared`);
      if (!SYNC_CONTENTS.includes(content)) { log(`sync.content: ${JSON.stringify(content)} is not ${SYNC_CONTENTS.join(', ')}; using all`); content = 'all'; }
      const text = stignoreOf(chats, addressed ? Object.keys(nodes ?? {}) : [], Object.keys(nodes ?? {}), content);
      if ((existsSync(stignore) ? readFileSync(stignore, 'utf8') : null) !== text) rewriteFile(stignore, text);
      if (knowledge) {
        mkdirSync(knowledge, { recursive: true });
        const ignore = join(knowledge, '.stignore'), text = knowledgeStignore();
        if ((existsSync(ignore) ? readFileSync(ignore, 'utf8') : null) !== text) rewriteFile(ignore, text);
      }
      if (secrets) {
        mkdirSync(secrets, { recursive: true, mode: 0o700 });
        const ignore = join(secrets, '.stignore'), text = secretsStignore(Object.keys(nodes ?? {}));
        if ((existsSync(ignore) ? readFileSync(ignore, 'utf8') : null) !== text) rewriteFile(ignore, text);
      }
      if (notes) {
        mkdirSync(notes, { recursive: true });
        const ignore = join(notes, '.stignore'), text = notesStignore();
        if ((existsSync(ignore) ? readFileSync(ignore, 'utf8') : null) !== text) rewriteFile(ignore, text);
      }
      key = apiKey();
      reapStale();
      onExit(stop);
      return attempt();
    },
    stop,
    isRunning: () => !!child,
    // The other nodes the notes folder is shared with, by their sync.nodes names; null without the notes folder.
    notesReplicas: () => (notes ? peers.map((p) => p.name) : null),
  };
}
