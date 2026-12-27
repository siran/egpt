// sandbox-cli-session.mjs — OS-level confinement for a `sandboxed: true` conversation. It wraps a CLI
// session primitive through its `spawn` seam: the engine binary is launched by
// setup/sandbox-logon-launcher.ps1 (Windows: a leased unprivileged pool account, ACE'd to the
// conversation's folder) or docker/egpt-box (Linux), with stdio proxied straight through.
// bin, args and spawnOpts arrive ready-made from the primitive and are forwarded, not recomputed.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createWarmCliSession } from './warm-cli-session.mjs';
import { createCodexCliSession } from './codex-cli-session.mjs';
import { createPiCliSession } from './pi-cli-session.mjs';
import { lowerChild } from './process-priority.mjs';

const LAUNCHER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'setup', 'sandbox-logon-launcher.ps1');
// the Linux box: same parameters, root-owned, run through its one sudoers line
export const BOX_LAUNCHER = '/usr/local/sbin/egpt-box';

// Null when this platform has a box to run; else why not.
function boxUnavailable(platform, boxLauncher) {
  if (platform === 'win32') return null;
  if (platform !== 'linux') return `the box is Windows- and Linux-only on this build (platform=${platform})`;
  return existsSync(boxLauncher) ? null : `the Linux box launcher ${boxLauncher} is not installed (docker/Dockerfile installs it, with its sudoers line)`;
}

// [cmd, argv, spawnOpts] for this platform. On win32 setEnv rides the launcher's environment as
// EGPT_BOX_SETENV, never its argv: powershell.exe command lines are logged where pool accounts can read.
function launchCommand(platform, { setEnv = [], ...params }, boxLauncher, spawnOpts) {
  if (platform !== 'win32') return ['sudo', ['-n', boxLauncher, ...launcherArgv({ ...params, setEnv })], spawnOpts];
  const opts = setEnv.length ? { ...spawnOpts, env: { ...(spawnOpts?.env ?? process.env), EGPT_BOX_SETENV: JSON.stringify(setEnv) } } : spawnOpts;
  return ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER_PATH, ...launcherArgv(params)], opts];
}

// The operator's Claude subscription token (`claude setup-token`, not an API key; config
// `sandbox_oauth_token`), handed to sandboxed sessions only. A pool account has no login of its own, and
// -SetEnv puts it in that child's environment only, not in a profile or a machine variable.
const OAUTH_ENV_NAME = 'CLAUDE_CODE_OAUTH_TOKEN';

// The CLI's store goes in ~/.egpt-jsonl/<threadId>/: the launcher empties the leased account's profile on
// every lease (it must, accounts are reused across conversations), which would delete the transcript to
// `--resume`. Not the conversation folder either: `/agents reset` archives that. Keyed by thread, a new
// thread gets a fresh store.
const CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR';

// ~/.egpt-jsonl under the OPERATOR's home, so it survives the scrub. jsonlStoreRoot is for tests.
export function jsonlStoreRootOf(options = {}) {
  const override = typeof options.jsonlStoreRoot === 'string' ? options.jsonlStoreRoot.trim() : '';
  return override || join(homedir(), '.egpt-jsonl');
}

// Where a thread's store lives; null when there is no thread. Exported so `/agents rethread` and `reset`
// (src/spine/commands.mjs moveCliStore) move the same directory instead of re-deriving it.
export function jsonlStoreDirOf(threadId, options = {}) {
  const id = String(threadId ?? '').trim();
  return id ? join(jsonlStoreRootOf(options), id) : null;
}

// Claude Code does not resolve bash from PATH: it takes CLAUDE_CODE_GIT_BASH_PATH, else Git for Windows'
// hardcoded path. A pool account cannot start an msys2 runtime unless that installation already has its
// object directory, so msys64 (kept warm by the operator's shell; the launcher also grants the right to
// create it) is preferred over Git for Windows.
//
// MSYS2_PATH_TYPE=inherit goes with it: msys64 otherwise drops the Windows PATH and `node` is not found.
const GIT_BASH_ENV = 'CLAUDE_CODE_GIT_BASH_PATH';
const MSYS2_PATH_TYPE_ENTRY = 'MSYS2_PATH_TYPE=inherit';

// First that exists wins; none contributes nothing. Never System32's bash.exe: that is the WSL launcher.
export const GIT_BASH_CANDIDATES = ['C:\\msys64\\usr\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'];
const WSL_BASH = /[\\/]system32[\\/]bash\.exe$/i;

// `candidates` is injectable for tests.
export function resolveSandboxGitBash(candidates = GIT_BASH_CANDIDATES) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim() || WSL_BASH.test(candidate)) continue;
    try { if (existsSync(candidate)) return candidate; } catch { /* unreadable — try the next one */ }
  }
  return null;
}

// The text of both credential failures. The token is static, so when it lapses every sandboxed being on
// the node fails at once. Never print the value: presence and length only.
const OAUTH_REMEDY = [
  'It is STATIC and cannot refresh itself — your own ~/.claude login rotates every ~12h, this one never does —',
  'so it takes every sandboxed being on the node down at once. To replace it:',
  '  1. Mint one AS THE OPERATOR: the `an` Windows account, the one holding the Claude subscription login.',
  '     NEVER as a pool account (egpt-sbx-NN) — those profiles are empty and have no login, by design.',
  '       claude setup-token',
  '     That is a SUBSCRIPTION token. An `sk-ant-api...` API key will NOT work here.',
  "  2. Paste it as the TOP-LEVEL `sandbox_oauth_token:` key of THIS node's own config",
  '     (~/.egpt/config/config.yaml). It is PER NODE: kg and do each hold their own, and one',
  "     node's token does nothing for the other.",
  '     Or store it as $EGPT_HOME/secrets/claude-oauth.token: node setup/claude-oauth-token.mjs',
  '  3. Make it take effect, from the repo. setup/upgrade.ps1 drops an /upgrade the running',
  '     spine consumes; the daemon then pulls, rebuilds and respawns it, and the new config is read on the way up:',
  '       powershell -ExecutionPolicy Bypass -File setup/upgrade.ps1',
].join('\n');

// A rejected token is not an error: the turn resolves as success with the 401 sentence as its text, so
// that text is where the remedy is attached. Matched narrowly (401 AND "oauth").
const oauthRejected = (text) => /\b401\b/.test(text) && /oauth/i.test(text);

export function createSandboxCliSession(options = {}) {
  // ccode, codex and pi all spawn through the same `options.spawn` seam. Any other engine throws here
  // rather than run unsandboxed.
  const engine = options.engine ?? 'ccode';
  if (engine !== 'ccode' && engine !== 'claude-code' && engine !== 'codex' && engine !== 'pi') {
    throw new Error(`sandboxed: true does not support engine=${engine} (supported: ccode/claude-code, codex, pi)`);
  }

  // An explicit `sandboxed: true` is never downgraded: with no box, throw before any spawn. The message
  // names `access_level: regular` too, because the default level 'sandbox' forces the box and makes
  // `sandboxed: false` dead config.
  const platform = options.platform ?? process.platform;   // injectable for tests
  const boxLauncher = options.boxLauncher ?? BOX_LAUNCHER;   // injectable for tests
  const noBox = boxUnavailable(platform, boxLauncher);
  if (noBox) {
    throw new Error(`sandboxed: true does not support platform=${platform} here — ${noBox}. Run this node on Windows or in the eGPT image, or give this agent an explicit \`access_level: regular\` (the default level is now 'sandbox', which FORCES the box on — under it a \`sandboxed: false\` is dead config, not an override).`);
  }

  const _spawn = options.spawn || nodeSpawn;   // injectable for tests
  // sandboxSpawn uses it only for the launcher's launch line (tapLaunchLine)
  const onLog = typeof options.onLog === 'function' ? options.onLog : null;

  // blank or non-string → '' = no credential, no -SetEnv entry
  const oauthToken = typeof options.sandboxOauthToken === 'string' ? options.sandboxOauthToken.trim() : '';

  // No credential: fail here with the fix, not deep inside the CLI. ccode only: codex and pi authenticate
  // another way.
  if ((engine === 'ccode' || engine === 'claude-code') && !oauthToken) {
    throw new Error(
      'sandboxed: true has NO credential: config.yaml\'s `sandbox_oauth_token` is unset or blank (and there is no secrets/claude-oauth.token), and it is the '
      + 'ONLY credential a sandboxed turn ever gets — the leased pool account it runs as has an empty profile and '
      + 'is denied your ~/.claude by the very ACLs that make the sandbox a sandbox.\n' + OAUTH_REMEDY,
    );
  }

  // This thread's CLI store (ccode only). The id is minted here for a fresh thread (claude-args makes it
  // `--session-id`) so the directory exists before turn 1; a resumed id wins and is `--resume`d.
  const isCcode = engine === 'ccode' || engine === 'claude-code';
  const threadId = !isCcode ? null
    : ((typeof options.sessionId === 'string' && options.sessionId.trim()) ? options.sessionId.trim() : randomUUID());
  const jsonlStoreDir = jsonlStoreDirOf(threadId, options);
  if (jsonlStoreDir) {
    // Never carry on without it: the CLI would write into the scratch profile and lose the thread.
    try {
      mkdirSync(jsonlStoreDir, { recursive: true });
    } catch (err) {
      throw new Error(
        `sandboxed: true could not create this thread's CLI store at ${jsonlStoreDir} — ${err?.message ?? err}. `
        + 'That directory IS the sandboxed being\'s memory: it holds the transcript the next cold turn resumes from, '
        + 'and it must live outside the leased pool account\'s profile because setup/sandbox-logon-launcher.ps1 empties '
        + 'that profile on every lease acquire. Refusing the turn rather than running it without a store, which would '
        + 'silently lose the thread on the next cold start.',
      );
    }
  }

  // `allowed_paths`, full-access half: the launcher's ACE is what makes a shared folder reachable (the CLI
  // flags alone are refused by the OS). The thread's store rides the same list: its own directory,
  // never ~/.egpt-jsonl itself, which would hand every lease every thread's transcripts.
  const sharePaths = [...new Set(
    [
      ...(Array.isArray(options.sandboxSharePaths) ? options.sandboxSharePaths : []),
      ...(jsonlStoreDir ? [jsonlStoreDir] : []),
    ]
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim()),
  )];

  // The read-only half, a separate flag because it gets a ReadAndExecute ACE instead of Modify (and the
  // launcher parses only arrays of strings). A path that is also writable is dropped here.
  const sharePathsReadOnly = [...new Set(
    (Array.isArray(options.sandboxSharePathsReadOnly) ? options.sandboxSharePathsReadOnly : [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim()),
  )].filter((p) => !sharePaths.includes(p));

  // Config `global_read_paths`: junctions in the pool profile onto folders the pool group already reads,
  // so no per-turn ACE. NAME=PATH strings.
  const readMounts = readMountEntriesOf(options.sandboxReadMounts);

  // The pin (conversations.yaml sandbox_pin): lease only this pool account, which keeps its standing ACEs
  // (setup/sandbox-account.ps1). Windows only: the Linux box gives each conversation folder its own uid.
  const pin = pinOf(options.sandboxPin, platform, onLog);

  // box_as (src/spine/box-as.mjs): the conversation folder whose identity this box takes on (egpt-box
  // -AsFolder). Linux only; elsewhere dropped with a log line.
  const asFolder = typeof options.sandboxAs === 'string' ? options.sandboxAs.trim() : '';
  if (asFolder && platform !== 'linux') onLog?.(`box_as: ignored - Linux only (platform=${platform})`);
  const boxAsFolder = platform === 'linux' ? asFolder : '';

  // The bash for the CLI's own Bash tool (see GIT_BASH_ENV). Windows and ccode only, per spawn rather
  // than machine scope so no other process on the box is redirected.
  const gitBash = isCcode && platform === 'win32' ? resolveSandboxGitBash(options.gitBashCandidates) : null;

  // The being link (src/spine/being-link.mjs): a per-session credential to ask the spine for the browser.
  // Minted after every guard, so a refused session leaves no live secret; revoked on close. ccode only.
  const link = isCcode && typeof options.beingLink?.mint === 'function' ? options.beingLink.mint() : null;

  // One -SetEnv element however many entries; never a second -SetEnv flag.
  const setEnv = [
    ...(oauthToken ? [`${OAUTH_ENV_NAME}=${oauthToken}`] : []),
    ...(jsonlStoreDir ? [`${CONFIG_DIR_ENV}=${jsonlStoreDir}`] : []),
    ...(gitBash ? [`${GIT_BASH_ENV}=${gitBash}`, MSYS2_PATH_TYPE_ENTRY] : []),
    ...(link ? link.env : []),
    ...(isCcode && Array.isArray(options.backgroundAgentEnv) ? options.backgroundAgentEnv : []),
  ];

  function sandboxSpawn(bin, args, spawnOpts) {
    // cwd already normalized by the primitive; options.cwd is the fallback
    const targetFolder = spawnOpts?.cwd ?? options.cwd;
    const [cmd, argv, opts] = launchCommand(platform, { targetFolder, sharePaths, sharePathsReadOnly, setEnv, readMounts, pin, asFolder: boxAsFolder, bin, args }, boxLauncher, spawnOpts);
    if (boxAsFolder) { try { options.onBoxAs?.(); } catch { /* the audit is best effort; the launch is already decided */ } }
    const proc = _spawn(cmd, argv, opts);
    if (onLog) tapLaunchLine(proc?.stderr, onLog);
    return proc;
  }

  if (engine === 'codex') return createCodexCliSession({ ...options, spawn: sandboxSpawn });
  if (engine === 'pi') return createPiCliSession({ ...options, spawn: sandboxSpawn });
  // newSessionId becomes `--session-id`, only when there is no sessionId to resume.
  return withLinkRevoked(withOauthRemedy(
    createWarmCliSession({ ...options, beingLink: null, backgroundAgentEnv: null, spawn: sandboxSpawn, ...(threadId ? { newSessionId: threadId } : {}) }),
    oauthToken.length,
  ), link);
}

// The one place the launcher's argv is built. One element per parameter, every list a JSON array:
// PowerShell's binder would otherwise take `--verbose` for -Verbose, keep only the first of several
// values, and reject an empty one.
function launcherArgv({ targetFolder, sharePaths = [], sharePathsReadOnly = [], setEnv = [], readMounts = [], pin = null, asFolder = '', bin, args }) {
  return [
    '-TargetFolder', targetFolder,
    // Linux only
    ...(asFolder ? ['-AsFolder', asFolder] : []),
    // empty lists add no elements at all
    ...(sharePaths.length ? ['-SharePath', JSON.stringify(sharePaths)] : []),
    ...(sharePathsReadOnly.length ? ['-SharePathReadOnly', JSON.stringify(sharePathsReadOnly)] : []),
    // Linux only: on win32 launchCommand moves this list into EGPT_BOX_SETENV
    ...(setEnv.length ? ['-SetEnv', JSON.stringify(setEnv)] : []),
    ...(readMounts.length ? ['-ReadMounts', JSON.stringify(readMounts)] : []),
    ...(pin ? ['-PinKey', pin.key] : []),
    ...(pin?.writable.length ? ['-PinSharePath', JSON.stringify(pin.writable)] : []),
    ...(pin?.readOnly.length ? ['-PinSharePathReadOnly', JSON.stringify(pin.readOnly)] : []),
    '-InnerBin', bin,
    // the whole inner argv as ONE element
    '-InnerArgs', JSON.stringify(Array.isArray(args) ? args : []),
  ];
}

// sandboxPin ({ key, writable, readOnly }) as launcherArgv takes it, or null; a path in both stays writable.
function pinOf(pin, platform, onLog) {
  if (typeof pin?.key !== 'string' || !pin.key.trim()) return null;
  if (platform !== 'win32') { onLog?.(`sandbox: sandbox_pin is Windows-only - ignored on ${platform}`); return null; }
  const list = (v) => [...new Set((Array.isArray(v) ? v : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim()))];
  const writable = list(pin.writable);
  return { key: pin.key.trim(), writable, readOnly: list(pin.readOnly).filter((p) => !writable.includes(p)) };
}

// [{name, path}] → -ReadMounts "name=path" entries; an entry missing either half is dropped.
function readMountEntriesOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((m) => typeof m?.name === 'string' && m.name && typeof m?.path === 'string' && m.path)
    .map((m) => `${m.name}=${m.path}`);
}

// A heartbeat command a being wrote, run in its box, never as the operator (the spine's own command beats
// do). Same launcher, folder and read mounts as a turn, with bash as the inner binary. -SetEnv carries the
// bash variables, the being link and, when the caller has one, the OAuth token (a textecute beat needs it).
//
// CreateProcessWithLogonW refuses a command line over 1024 chars and quoting can at worst double it, so a
// longer command is written to `commandFile` in the room and bash runs that. Not stdin: a command that
// reads stdin would eat its own script.
//
// Throws before any spawn where there is no box or (Windows) no POSIX bash; nothing runs elsewhere.
const LOGON_CMDLINE_MAX = 1024;
export function spawnBoxedCommand({ targetFolder, command, commandFile, readMounts, sandboxOauthToken, beingLink = null, spawn = nodeSpawn, setPriority, platform = process.platform, gitBashCandidates, boxLauncher = BOX_LAUNCHER, writeFile = writeFileSync, onLog = null } = {}) {
  const noBox = boxUnavailable(platform, boxLauncher);
  if (noBox) throw new Error(`refused — a command a being wrote runs in its box, and ${noBox}`);
  const win = platform === 'win32';
  const bash = win ? resolveSandboxGitBash(gitBashCandidates) : '/bin/bash';
  if (!bash) throw new Error(`refused — no POSIX bash for the box: none of ${GIT_BASH_CANDIDATES.join(', ')} exists`);
  let args = ['-c', command];
  if (bash.length + 2 * command.length + 8 > LOGON_CMDLINE_MAX) {
    writeFile(join(targetFolder, commandFile), `${command}\n`, 'utf8');
    args = [commandFile.replaceAll('\\', '/')];
  }
  const oauthToken = typeof sandboxOauthToken === 'string' ? sandboxOauthToken.trim() : '';   // as createSandboxCliSession does
  const link = typeof beingLink?.mint === 'function' ? beingLink.mint() : null;   // one credential per run, revoked when it ends
  const setEnv = [
    ...(oauthToken ? [`${OAUTH_ENV_NAME}=${oauthToken}`] : []),
    ...(win ? [`${GIT_BASH_ENV}=${bash}`, MSYS2_PATH_TYPE_ENTRY] : []),
    ...(link ? link.env : []),
  ];
  const [cmd, argv, opts] = launchCommand(platform, { targetFolder, setEnv, readMounts: readMountEntriesOf(readMounts), bin: bash, args }, boxLauncher, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: targetFolder });
  const proc = spawn(cmd, argv, opts);
  lowerChild(proc?.pid, { onLog, setPriority });
  if (link) { proc?.once?.('close', link.revoke); proc?.once?.('error', link.revoke); }
  proc?.stdin?.end?.();   // no input: a command reading stdin gets EOF
  if (onLog) tapLaunchLine(proc?.stderr, onLog);
  return proc;
}

// Revokes the being link on close, before the inner close so a racing request is refused. Mutates
// close(): a spread would freeze the `sessionId` getter.
function withLinkRevoked(session, link) {
  if (!link) return session;
  const innerClose = session.close.bind(session);
  session.close = (...a) => { link.revoke(); return innerClose(...a); };
  return session;
}

// Forwards the launcher's one `launch` summary line (leased account, cwd, mount) to the daemon log;
// engines only print stderr when a turn fails. An extra listener, detached once the line is seen; the
// decoder keeps multi-byte room names intact when chunks are Buffers (pi).
const LAUNCH_LINE = 'sandbox-logon-launcher: launch ';
function tapLaunchLine(stderr, onLog) {
  if (typeof stderr?.on !== 'function') return;
  const decoder = new StringDecoder('utf8');
  let buf = '';
  const tap = (chunk) => {
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const lines = buf.split('\n');
    buf = lines.pop().slice(-4000);   // bounded: until the line arrives this holds CLI stderr too
    const hit = lines.map((l) => l.trim()).find((l) => l.startsWith(LAUNCH_LINE));
    if (!hit) return;
    stderr.removeListener('data', tap);
    onLog(hit);
  };
  stderr.on('data', tap);
}

// Appends the remedy to the text of a turn the API refused. Mutates turn() rather than spreading: a spread
// would freeze the `sessionId` getter at null.
function withOauthRemedy(session, tokenLength) {
  const innerTurn = session.turn.bind(session);
  session.turn = async (message, onUpdate) => {
    const r = await innerTurn(message, onUpdate);
    if (typeof r?.text !== 'string' || !oauthRejected(r.text)) return r;
    return {
      ...r,
      text: `${r.text}\n\n[egpt] THE SANDBOX CREDENTIAL WAS REJECTED. config.yaml's \`sandbox_oauth_token\` (or secrets/claude-oauth.token) is set `
        + `(${tokenLength} characters) but the API refused it — expired, revoked, or truncated on paste.\n${OAUTH_REMEDY}`,
    };
  };
  return session;
}
