import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import { closeSync as nodeCloseSync, existsSync as nodeExistsSync, fstatSync as nodeFstatSync, mkdirSync as nodeMkdirSync, openSync as nodeOpenSync, readFileSync as nodeReadFileSync, renameSync as nodeRenameSync, statSync as nodeStatSync, unlinkSync as nodeUnlinkSync, writeFileSync as nodeWriteFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as YAML from 'yaml';
import { liveDaemonPid as defaultLiveDaemonPid, openExclusive, closeExclusive, heldExclusive } from './daemon-singleton.mjs';
import { raiseSelfToNormal } from './process-priority.mjs';
import { gitEnv } from './git-env.mjs';

export const RESTART_MIN_MS = 2_000;
export const RESTART_MAX_MS = 60_000;
export const UPGRADE_EXIT_CODE = 42;
export const RESTART_EXIT_CODE = 43;
export const REWIND_EXIT_CODE = 44;
// /standdown: the spine handed the profile to the waiting Session 1 daemon.
export const STANDDOWN_EXIT_CODE = 45;
// /upgrade full: the upgrade, then the daemon exits too so its supervisor respawns it on the new code.
// /upgrade alone renews only the spine: chrome-host, cli-host and this file stay as loaded.
export const UPGRADE_FULL_EXIT_CODE = 46;
// The container's entrypoint, whose keep_running respawns a daemon that exits.
export const CONTAINER_ENTRYPOINT = '/usr/local/bin/egpt-entrypoint';
// Does anything bring the daemon back when it exits? Also asked by the spine (egpt-update.mjs).
export const respawnsOf = (env, platform, exists = nodeExistsSync) => env?.EGPT_DAEMON_RESPAWNS === '1' || (platform === 'linux' && exists(CONTAINER_ENTRYPOINT));
export const CLEAN_EXIT_CODE = 0;
const HOLD_LOG_MS = 60_000;   // how often a waiting daemon says who holds the profile
const S1_RENEW_HOLD_MS = 60_000;   // how long Session 0 waits on state/s1.renewing for the relaunch

// Boot-failure ladder, counted over consecutive crashes of a spine that never beat (e.g. a SyntaxError at module
// load). Counts, not durations: such a spine dies in under a second.
export const NEVER_HEALTHY_RESCUE_AT = 3;     // step 2: archive + clean a dirty working tree
export const NEVER_HEALTHY_ROLLBACK_AT = 6;   // step 3: 3 MORE failures -> roll code back
// Uptime after which a beating child's HEAD is recorded as last known good: well past the boot grace and the whole
// ladder, so a spine merely surviving the ladder never marks a broken commit as good.
export const LAST_GOOD_UPTIME_MS = 600_000;

const DEFAULT_ROOT = dirname(fileURLToPath(new URL('../egpt-daemon.mjs', import.meta.url)));

// Runs setup/migrate.mjs as a child, so it is the code on disk that runs: bare on upgrade, with --approve /
// --decline / --dry-run for the operator's migrate command. Returns its exit code, stdout, the pending-elevation ids
// and command, the pending-approval items ({ id, summary, quiet? }) and the failed one.
export function runMigrationsChild({ root = DEFAULT_ROOT, egptHome, args = [], spawnSync = nodeSpawnSync, execPath = process.execPath, env = process.env, log = () => {} }) {
  const runner = join(root, 'setup', 'migrate.mjs');
  const r = spawnSync(execPath, [runner, '--egpt-home', egptHome, ...args], { cwd: root, stdio: 'pipe', env: { ...env, EGPT_HOME: egptHome } });
  const out = (r.stdout?.toString() ?? '') + (r.error ? `\n${r.error.message}` : '');
  const lines = out.split('\n');
  for (const ln of lines) if (ln.trim()) log(`  migrate: ${ln.trimEnd()}`);
  const exitCode = r.status ?? 1;
  // An id is number plus slug (0025-everyone-in-a-box); the operator types the number.
  const res = {
    exitCode,
    out,
    pendingIds: lines.map((l) => /^\s+(\d{4})\S*\s+PENDING\s.*\[needs elevation\]/.exec(l)?.[1]).filter(Boolean),
    command: /from an ADMINISTRATOR shell:\s+(.+)$/m.exec(out)?.[1]?.trim() ?? null,
    pendingApproval: lines.map((l) => /^\s+(\d{4})\S*\s+PENDING APPROVAL( \(quiet: newer applied\))? - (.*?)(?:\s+\[needs elevation\])?\s*$/.exec(l)).filter(Boolean).map((m) => ({ id: m[1], summary: m[3], ...(m[2] && { quiet: true }) })),
  };
  if (![0, 2, 3].includes(exitCode)) {
    const i = lines.findIndex((l) => /^\s+\d{4}\S*\s+FAILED/.test(l));
    if (i >= 0) {
      res.failedId = /(\d{4})/.exec(lines[i])[1];
      const why = [];
      for (let j = i + 1; j < lines.length && lines[j].trim(); j++) why.push(lines[j].trim());
      res.reason = why.join(' ');
    } else {
      // The runner refused before running anything (bad --approve/--decline id, unreadable ledger).
      const early = lines.find((l) => l.startsWith('FAILED before any migration ran'));
      res.reason = early ?? (lines.map((l) => l.trim()).filter(Boolean).slice(-3).join(' ') || `the runner exited ${r.status}`);
    }
  }
  return res;
}
// One daemon per profile per session (marker: state/daemon-<s0|s1>.pid). EGPT_SESSION1=1 is set by the Session 1
// task's launcher. Across sessions there is one runner: the Session 0 service runs while nobody is logged in; at
// logon the Session 1 daemon takes state/s1.claim and asks the S0 spine to /standdown, and the S0 daemon holds off
// until the claim is gone. Whoever has a spine holds state/runner.lock; blocker() is checked before every spawn.
const SESSION1_ENV = 'EGPT_SESSION1';
// Trimmed: cmd yields "1 " for the unquoted `set A=1 && …`.
const isSession1 = (env) => String(env?.[SESSION1_ENV] ?? '').trim() === '1';

// The Session 1 daemon holds every browser group's Chrome and its pipe, so a spine restart never restarts one.
// A module that fails to load costs the browser, never the watchdog.
const chromeHostModule = isSession1(process.env) ? await import('./chrome-host.mjs').catch((e) => e) : null;
// …and every being's `claude` session (in both sessions), so a spine restart never ends one or its background agents.
const cliHostModule = await import('./cli-host.mjs').catch((e) => e);

// Size and rolled name match NSSM's, so rotated files look the same in the same directory.
export const CHILD_LOG_MAX_BYTES = 10 * 1024 * 1024;
const humanBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${n} bytes`);
const rolledName = (path, at) => {
  const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/Z$/, '');
  return path.replace(/\.log$/, '') + `-${stamp}.log`;
};

// Profiles this process supervises: EGPT_HOMES if set, else the single EGPT_HOME. Pure over
// the environment so the fan-out below and its tests share one rule.
export function resolveProfiles(env = process.env, platform = process.platform) {
  const single = () => [env?.EGPT_HOME || join(homedir(), '.egpt')];
  const raw = String(env?.EGPT_HOMES ?? '').trim();
  if (!raw) return single();
  const seen = new Set();
  const out = [];
  // Comma or semicolon, as install-nssm-service.ps1 accepts on -EgptHomes (in bash an unquoted `;` splits the command).
  for (const entry of raw.split(/[;,]/).map((s) => s.trim()).filter(Boolean)) {
    // Normalised dedupe: `C:/a` and `C:/a/` must not get two supervisors.
    let key = entry.replace(/\\/g, '/').replace(/\/+$/, '');
    if (platform === 'win32') key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.length ? out : single();
}

export function createDaemonRuntime(opts = {}) {
  const root = opts.root ?? DEFAULT_ROOT;
  // EGPT_HOME selects the node: each has its own singleton and alive.txt.
  const egptHome = opts.egptHome ?? process.env.EGPT_HOME ?? join(homedir(), '.egpt');
  const argv = opts.argv ?? process.argv.slice(2);
  const platform = opts.platform ?? process.platform;
  const spawn = opts.spawn ?? nodeSpawn;
  const spawnSync = opts.spawnSync ?? nodeSpawnSync;
  const readFileSync = opts.readFileSync ?? nodeReadFileSync;
  const statSync = opts.statSync ?? nodeStatSync;
  const unlinkSync = opts.unlinkSync ?? nodeUnlinkSync;
  const existsSync = opts.existsSync ?? nodeExistsSync;
  const writeFileSync = opts.writeFileSync ?? nodeWriteFileSync;
  const mkdirSync = opts.mkdirSync ?? nodeMkdirSync;
  const openSync = opts.openSync ?? nodeOpenSync;
  const closeSync = opts.closeSync ?? nodeCloseSync;
  const renameSync = opts.renameSync ?? nodeRenameSync;
  const fstatSync = opts.fstatSync ?? nodeFstatSync;
  const liveDaemonPid = opts.liveDaemonPid ?? defaultLiveDaemonPid;
  const processObj = opts.processObj ?? process;
  const stdout = opts.stdout ?? process.stdout;
  const setTimeoutFn = opts.setTimeout ?? setTimeout;
  const setImmediateFn = opts.setImmediate ?? setImmediate;
  const setIntervalFn = opts.setInterval ?? setInterval;
  const clearIntervalFn = opts.clearInterval ?? clearInterval;
  const importModule = opts.importModule ?? ((url) => import(url));
  const now = opts.now ?? Date.now;
  const createChromeHost = opts.createChromeHost ?? chromeHostModule?.createChromeHost;
  const createCliHost = 'createCliHost' in opts ? opts.createCliHost : cliHostModule?.createCliHost;
  const lockFile = opts.lockFile ?? openExclusive;
  const unlockFile = opts.unlockFile ?? closeExclusive;
  const lockHeld = opts.lockHeld ?? heldExclusive;
  const holdPollMs = opts.holdPollMs ?? 3_000;
  const sleepSync = opts.sleepSync ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));

  const rewindSidecar = opts.rewindSidecar ?? join(egptHome, 'rewind-target.txt');
  const alivePath = opts.alivePath ?? join(egptHome, 'state', 'alive.txt');
  const spinePidPath = opts.spinePidPath ?? join(egptHome, 'state', 'spine.pid');
  const runnerLockPath = join(egptHome, 'state', 'runner.lock');
  const s1ClaimPath = join(egptHome, 'state', 's1.claim');
  // A Session 1 daemon leaving to be relaunched (/upgrade full) writes the time here while it still holds
  // s1.claim; the relaunched one removes it once it holds the claim again.
  const s1RenewPath = join(egptHome, 'state', 's1.renewing');
  const ingestDir = join(egptHome, 'state', 'ingest');

  const session1 = opts.session1 ?? isSession1(processObj.env);
  const sessionKey = session1 ? 's1' : 's0';
  const sessionLabel = session1 ? 'the s1 (logon) session' : 'the s0 (service) session';
  const chromeHost = session1 && createChromeHost ? createChromeHost({ profilesRoot: join(egptHome, 'chrome', 'profiles'), log }) : null;
  const cliHost = createCliHost ? createCliHost({ log }) : null;
  // Only a daemon something respawns may end for /upgrade full: the container's entrypoint and the Session 1 task's
  // launcher do; the Session 0 service is not assumed to; a process shared by several profiles never does.
  const daemonRespawns = opts.daemonRespawns
    ?? respawnsOf(processObj.env, platform, existsSync);
  const sharedProcess = opts.sharedProcess ?? false;
  // The daemon's own pid file, per session. state/spine.pid is the spine's and cannot say which session it is in.
  const daemonPidPath = opts.daemonPidPath ?? join(egptHome, 'state', `daemon-${sessionKey}.pid`);
  // One profile: the child inherits the service's handles and NSSM captures and rotates them. Several profiles in one
  // process (perProfileLogs): each child needs its own pair, at the paths NSSM uses.
  const perProfileLogs = opts.perProfileLogs ?? false;
  // The supervisor's own lines stay in one log, so each names its profile.
  const logTag = opts.logTag ?? null;
  const childLogPaths = opts.childLogPaths ?? {
    stdout: join(egptHome, 'config', 'logs', 'service-stdout.log'),
    stderr: join(egptHome, 'config', 'logs', 'service-stderr.log'),
  };
  const childLogMaxBytes = opts.childLogMaxBytes ?? CHILD_LOG_MAX_BYTES;
  let childLogFds = null;      // the pair the CURRENT child holds, or null
  let childLogWarned = false;  // one oversize warning per child, not one per liveness tick
  // boot.mjs reads this sidecar back. The daemon writes it only where the dying spine could not: a crash or a
  // wedge kill.
  const restartAnnouncePath = join(egptHome, 'state', 'restart-announce.json');
  const configYamlPath = join(egptHome, 'config', 'config.yaml');
  // {sha, at} of the last commit a spine was seen healthy on: the ladder's rollback target.
  const lastGoodPath = opts.lastGoodPath ?? join(egptHome, 'state', 'last-good.json');

  // Wedge check: the spine beats alive.txt (~60s); a running child that stops beating is restarted. The grace
  // covers boot.
  const livenessIntervalMs = opts.livenessIntervalMs ?? 30_000;
  const aliveStaleMs = opts.aliveStaleMs ?? 150_000;
  const aliveGraceMs = opts.aliveGraceMs ?? 90_000;
  const lastGoodUptimeMs = opts.lastGoodUptimeMs ?? LAST_GOOD_UPTIME_MS;
  let childStartedAt = 0, livenessTimer = null;

  // egpt-spine.mjs ignores argv.
  const shellArgs = argv;

  let stopping = false;
  let backoff = RESTART_MIN_MS;
  let child = null;
  let runnerLock = null;     // our handle on state/runner.lock while this daemon has a spine
  let s1Claim = null;        // the Session 1 daemon's handle on state/s1.claim, for its whole life
  let holdTimer = null;      // while the profile is held elsewhere: asks the gate again every holdPollMs
  let holding = null;        // why, while holding off
  let holdSince = 0, holdLoggedAt = 0;
  let askedOf = null;        // the spine pid this Session 1 daemon already asked to stand down
  let lastChildPid = null;   // our own last spine: gone by the time the gate asks, whatever spine.pid says
  // Wedge kills in a row without a fresh beat; each escalates the respawn delay, so a permanently dead heartbeat
  // does not hot-loop. It keeps respawning.
  let wedgeStreak = 0;
  // Sleep is not a wedge: alive.txt age is wall-clock, and in Modern Standby the spine's timers do not fire. A gap
  // between our own ticks far over the interval means a resume, and the child gets a fresh grace.
  let lastLivenessTickAt = null;
  let resumeGraceUntil = 0;
  // Set before a wedge SIGTERM so the exit handler respawns: on POSIX the child exits 0, like a clean /exit.
  let wedgeKilled = false;
  // Crashes in a row of children that never beat (the ladder's counter). A child that beat and crashed clears it.
  let neverHealthyStreak = 0;
  // alive.txt's mtime before each spawn: if it does not move, the spine never booted.
  let spawnBeatMtime = null;
  let lastGoodRecorded = false;   // once per child; reset in spawnShell

  // The primary Beeper follows the runner, one PowerShell pass per tick, never two at once. S1: the operator's window
  // (beeper-window.ps1 -Once). S0: the services (s0-identity-reconcile.ps1 -BeeperOnly, which leaves the primary to
  // S1 while s1.claim is held).
  const beeperIntervalMs = opts.beeperIntervalMs ?? (session1 ? 15_000 : 60_000);
  const beeperArgs = session1 ? ['beeper-window.ps1', '-Once'] : ['s0-identity-reconcile.ps1', '-BeeperOnly'];
  let beeperTimer = null;
  let beeperPass = null;
  // between passes, a cheap probe of the shared profile's lockfile: free → pass now
  const beeperProbeMs = opts.beeperProbeMs ?? 1_000;
  const beeperLockHeld = opts.beeperLockHeld ?? lockfileHeld;
  let beeperProbeTimer = null;
  let beeperProfile = null;   // the profile the last pass reported (profile=<dir>); null: no probe
  let beeperArmed = true;     // a free lock fires one pass, then waits until it is seen held again

  function log(msg) {
    stdout.write(`[egpt-daemon ${new Date(now()).toISOString()}]${logTag ? ` [${logTag}]` : ''} ${msg}\n`);
  }

  // A ladder step must stand out in a log of routine respawn lines.
  function alarm(msg) {
    const rule = '!'.repeat(78);
    log(rule);
    log(`!! ${msg}`);
    log(rule);
  }

  // Liveness is alive.txt's mtime, not its content. Missing file → beatAge() is Infinity.
  function beatMtime() {
    try { return statSync(alivePath).mtimeMs; } catch { return null; /* no beat file yet */ }
  }

  function beatAge() {
    const mtimeMs = beatMtime();
    return mtimeMs == null ? Infinity : now() - mtimeMs;
  }

  // Did the current child ever beat? Any change from the snapshot counts: erring towards "don't escalate" is safe.
  function childEverBeat() {
    const m = beatMtime();
    return m != null && m !== spawnBeatMtime;
  }

  // A beat seen anywhere resets the ladder.
  function noteBeatObserved() {
    if (!neverHealthyStreak || !childEverBeat()) return;
    log(`spine is beating again — clearing the never-healthy streak (was ${neverHealthyStreak})`);
    neverHealthyStreak = 0;
  }

  // Records a child that has been up lastGoodUptimeMs as the rollback target. Once per child, even if the write
  // fails.
  function recordLastGood() {
    if (lastGoodRecorded || now() - childStartedAt < lastGoodUptimeMs) return;
    lastGoodRecorded = true;
    try {
      const { sha } = gitVersion(root);
      if (!sha || sha === '???') { log('healthy long enough to mark last-known-good, but git could not name HEAD — not marking'); return; }
      writeFileSync(lastGoodPath, JSON.stringify({ sha, at: new Date(now()).toISOString() }));
      log(`last-known-good = ${sha} (spine healthy for ${Math.round((now() - childStartedAt) / 60_000)}m)`);
    } catch (e) {
      log(`could not write the last-known-good marker (${e.message}) — a future rollback will have nothing to aim at`);
    }
  }

  function readLastGood() {
    try {
      const j = JSON.parse(readFileSync(lastGoodPath, 'utf8'));
      return (typeof j?.sha === 'string' && j.sha.trim()) ? { sha: j.sha.trim(), at: j.at ?? null } : null;
    } catch { return null; }
  }

  // alive.txt's last non-empty line, for the wedge log only.
  function lastBeatLine() {
    try {
      const lines = readFileSync(alivePath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
      return lines.length ? lines[lines.length - 1].trim() : null;
    } catch { return null; }
  }

  // A child that stopped beating gets SIGTERM and is respawned by the exit handler; a booting one is spared.
  function checkLiveness() {
    if (stopping) return;
    const at = now();
    const sinceTick = lastLivenessTickAt == null ? 0 : at - lastLivenessTickAt;
    lastLivenessTickAt = at;
    if (livenessIntervalMs > 0 && sinceTick > livenessIntervalMs * 3) {
      resumeGraceUntil = at + aliveGraceMs;
      log(`resumed after ~${Math.round(sinceTick / 1000)}s without a liveness tick (the machine slept) — not a wedge; giving the spine ${Math.round(aliveGraceMs / 1000)}s to beat again`);
    }
    if (!child) return;
    noteBeatObserved();
    if (at - childStartedAt < aliveGraceMs) return;
    const age = beatAge();
    if (age > aliveStaleMs) {
      if (at < resumeGraceUntil) return;
      const tail = lastBeatLine();
      log(`spine wedged — alive beat ${age === Infinity ? 'absent' : `${Math.round(age / 1000)}s old`} (> ${Math.round(aliveStaleMs / 1000)}s)${tail ? ` — last beat: ${tail}` : ''} — restarting`);
      wedgeKilled = true;   // the exit handler respawns, even on exit 0
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      return;
    }
    wedgeStreak = 0;   // a fresh beat — heartbeat restored, clear the escalation
    recordLastGood();  // …and the only place we KNOW the child is past grace and beating
    warnIfLogOversize();
  }

  // Logs can only be rolled between children, so a long-running spine's log grows: say so once per child.
  function warnIfLogOversize() {
    if (!childLogFds || childLogWarned) return;
    let size;
    try { size = statSync(childLogPaths.stdout).size; } catch { return; }
    if (!(size >= childLogMaxBytes)) return;
    childLogWarned = true;
    log(`${childLogPaths.stdout} is ${humanBytes(size)} and nothing rotates it while this spine is up — it rolls on the next respawn. Restart the spine, or move the file aside, if that is too big.`);
  }

  // The admin chat to announce in, as boot.mjs picks it, read straight from config.yaml (no resolved config here):
  // whatsapp, else telegram, else any other network; per network admin_chat_ids, else chat_ids, else chat_id.
  // Never throws.
  // Never throws.
  function resolveSelfChatId() {
    try {
      const doc = YAML.parse(readFileSync(configYamlPath, 'utf8')) ?? {};
      const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
      for (const s of new Set(['whatsapp', 'telegram', ...Object.keys(isMap(doc.networks) ? doc.networks : {})])) {
        const raw = isMap(doc.networks?.[s]) ? doc.networks[s] : isMap(doc[s]) ? doc[s] : {};
        const ids = Array.isArray(raw.admin_chat_ids) ? raw.admin_chat_ids
                  : Array.isArray(raw.chat_ids) ? raw.chat_ids
                  : (raw.chat_id != null ? [raw.chat_id] : []);
        if (ids[0] != null) return ids[0];
      }
      return null;
    } catch { return null; }
  }

  // Sidecar for a crash or wedge exit, so boot.mjs has something to announce. Never overwrites one (a spine
  // may be mid-exit) unless `force`: only the ladder does, so a stale marker cannot hide the rescue branch.
  // `note` is appended to the "egpt back up!" line.
  function writeFallbackAnnounce(kind, pid, { note = null, force = false } = {}) {
    try {
      if (!force && existsSync(restartAnnouncePath)) return;
      const chatId = resolveSelfChatId();
      if (!chatId) return;
      const payload = { chatId, kind, preSha: gitVersion(root).sha, pid };
      if (note) payload.note = note;
      writeFileSync(restartAnnouncePath, JSON.stringify(payload));
    } catch { /* best-effort — never block the respawn */ }
  }

  function gitVersion(cwd = root) {
    const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, stdio: 'pipe' });
    const tag = spawnSync('git', ['describe', '--tags', '--abbrev=0'], { cwd, stdio: 'pipe' });
    const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, stdio: 'pipe' });
    return {
      sha: (sha.stdout?.toString() ?? '').trim() || '???',
      tag: (tag.stdout?.toString() ?? '').trim() || '(no tag)',
      branch: (branch.stdout?.toString() ?? '').trim() || '???',
    };
  }

  async function buildExtension(buildRoot = root) {
    log('building extension dist (in-process import)');
    try {
      const url = pathToFileURL(join(buildRoot, 'extension', 'build.mjs')).href + `?t=${now()}`;
      await importModule(url);
      return true;
    } catch (e) {
      log(`build:ext failed: ${e.message}; continuing with current build`);
      return false;
    }
  }

  // Adds what /upgrade or /rewind did to the sidecar the leaving spine wrote; boot.mjs says it after the shas.
  // `note` is a ⚠️ paragraph, also sent to the log group. No sidecar: the daemon log is all there is.
  function addOutcome(outcome, note = null) {
    try { writeFileSync(restartAnnouncePath, JSON.stringify({ ...JSON.parse(readFileSync(restartAnnouncePath, 'utf8')), outcome, ...(note && { note }) })); }
    catch { /* best-effort */ }
  }
  function appendOutcome(more) {
    let was = '';
    try { was = JSON.parse(readFileSync(restartAnnouncePath, 'utf8')).outcome ?? ''; } catch { /* no sidecar */ }
    addOutcome(was ? `${was}, ${more}` : more);
  }

  // Every node runs its pending migrations on upgrade, in a child after the pull and npm install and before the
  // respawn; never at boot (a broken one would crash-loop). Exit code: 0 current, 1 failed/refused, 2 pending
  // elevation, 3 pending approval.
  const runPendingMigrations = () => {
    log(`running pending migrations (${join(root, 'setup', 'migrate.mjs')})`);
    return runMigrationsChild({ root, egptHome, spawnSync, execPath: processObj.execPath ?? process.execPath, env: processObj.env, log });
  };

  async function runUpgrade() {
    const before = gitVersion(root).sha;
    log(`upgrade requested — git pull (currently ${before})`);
    const pull = spawnSync('git', ['pull', '--ff-only'], { cwd: root, stdio: 'pipe' });
    if (pull.status !== 0) {
      const why = gitWhy(pull).replace(/^: /, '') || `exit ${pull.status}`;
      log(`git pull failed (${why}); continuing with current code`);
      addOutcome(`git pull failed (${why}), still on ${before}`);
      return { pulled: false, migrations: null };
    }
    const after = gitVersion(root);
    let outcome;
    let npmOk = true;
    if (after.sha !== before) {
      log(`pulled ${before} -> ${after.sha} — running npm install`);
      const n = Number(gitOut(git(['rev-list', '--count', `${before}..${after.sha}`])));
      const r = spawnSync('npm install', { cwd: root, stdio: 'inherit', shell: true });
      if (r.status !== 0) {
        log(`npm install exited ${r.status}${r.error ? `: ${r.error.message}` : ''}; continuing with current deps`);
      }
      npmOk = r.status === 0;
      outcome = `pulled ${n} commit${n === 1 ? '' : 's'}, npm install ${npmOk ? 'ok' : `exited ${r.status}`}`;
    } else {
      log(`already up to date at ${after.sha} (${after.tag}, branch ${after.branch}) — rebuilding dist anyway`);
      outcome = 'already up to date';
    }
    if (!(await buildExtension(root))) outcome += ', build:ext failed';
    // Nothing pending is silent. A failed migration still respawns the new code, and says so.
    let migrations = null;
    let note = null;
    if (!npmOk) outcome += ', migrations skipped';
    else {
      migrations = runPendingMigrations();
      if (migrations.exitCode === 2) {
        const ids = migrations.pendingIds;
        outcome += ', migrations pending elevation';
        note = `migration${ids.length === 1 ? '' : 's'} ${ids.join(', ')} need${ids.length === 1 ? 's' : ''} elevation and did not run; from an administrator shell: ${migrations.command ?? `node setup/migrate.mjs --egpt-home ${egptHome}`}`;
      } else if (migrations.exitCode !== 0 && migrations.exitCode !== 3) {
        outcome += migrations.failedId ? `, migration ${migrations.failedId} FAILED` : ', migrations FAILED';
        note = `MIGRATION FAILED${migrations.failedId ? ` ${migrations.failedId}` : ''}: ${migrations.reason} — the new code is running, the node is NOT migrated and the chain stopped there; fix it and run: node setup/migrate.mjs --egpt-home ${egptHome}`;
      }
      // What the operator must approve or decline; neither applied nor recorded until then.
      const asks = (migrations.pendingApproval ?? []).filter((a) => !a.quiet);   // quiet ones are asked for, never posted
      if (asks.length) {
        outcome += `, ${asks.length} migration${asks.length === 1 ? '' : 's'} pending approval`;
        const lines = asks.map(({ id, summary }) => `migration ${id} needs your approval: ${summary} — /<handle> migrate approve ${id}  or  /<handle> migrate decline ${id}  (shell: node setup/migrate.mjs --approve ${id} | --decline ${id})`);
        note = [note, ...lines].filter(Boolean).join('\n');
      }
    }
    addOutcome(outcome, note);
    log(`upgrade complete — now at ${after.sha} (${after.tag}, branch ${after.branch})`);
    return { pulled: true, migrations };
  }

  // The ref: given by the ladder, else from the sidecar (/rewind <ref>).
  async function runRewind({ ref: providedRef = null } = {}) {
    let ref = providedRef;
    if (!ref) {
      try {
        ref = readFileSync(rewindSidecar, 'utf8').trim();
        unlinkSync(rewindSidecar);
      } catch (e) {
        log(`rewind requested but sidecar not readable (${e.message}); restarting anyway`);
        return false;
      }
      if (!ref) {
        log('rewind sidecar empty; restarting anyway');
        return false;
      }
    }
    if (ref.startsWith('-') || !/^[\w./^~@-]+$/.test(ref)) {
      log(`rewind ref ${JSON.stringify(ref)} doesn't look like a git ref; refusing — restarting with current code`);
      return false;
    }
    log(`rewind requested → git checkout ${ref} && npm install && build:ext`);
    const co = spawnSync('git', ['checkout', ref], { cwd: root, stdio: 'inherit' });
    if (co.status !== 0) {
      log(`rewind step failed (git checkout ${ref})${co.error ? `: ${co.error.message}` : ''}; restarting anyway with current code`);
      addOutcome(`git checkout ${ref} failed, still on ${gitVersion(root).sha}`);
      return false;
    }
    const ni = spawnSync('npm install', { cwd: root, stdio: 'inherit', shell: true });
    if (ni.status !== 0) {
      log(`rewind step failed (npm install)${ni.error ? `: ${ni.error.message}` : ''}; restarting anyway with current code`);
      addOutcome(`checked out ${ref}, npm install exited ${ni.status}`);
      return false;
    }
    addOutcome(`checked out ${ref}${(await buildExtension(root)) ? '' : ', build:ext failed'}`);
    log(`rewind to ${ref} complete`);
    return true;
  }

  const git = (args, extra = {}) => spawnSync('git', args, { cwd: root, stdio: 'pipe', env: gitEnv(), ...extra });
  const gitOut = (r) => (r.stdout?.toString() ?? '').trim();
  const gitWhy = (r) => {
    if (r.error) return `: ${r.error.message}`;
    const err = (r.stderr?.toString() ?? '').trim();
    return err ? `: ${err.split('\n')[0]}` : '';
  };

  // Archives a dirty tree onto a rescue/<ts> branch (a branch, not a stash, which is easy to lose) and checks the
  // original back out. The only destructive step is that checkout, taken only once the branch resolves and the tree
  // is clean; losing uncommitted work is worse than the spine staying down a cycle.
  // Returns {dirty, branch, cleaned, reason}; dirty null: could not tell.
  function archiveAndCleanDirtyTree() {
    const st = git(['status', '--porcelain']);
    if (st.status !== 0) return { dirty: null, branch: null, cleaned: false, reason: `git status --porcelain failed${gitWhy(st)}` };
    if (!gitOut(st)) return { dirty: false, branch: null, cleaned: false, reason: null };

    const v = gitVersion(root);
    // By name, not `git checkout -`, which depends on the reflog; detached HEAD uses the sha.
    const original = (v.branch && v.branch !== 'HEAD' && v.branch !== '???') ? v.branch : v.sha;
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const branch = `rescue/${stamp}`;
    // Only before a commit can have landed, where a checkout cannot lose anything.
    const restoreBeforeCommit = () => {
      const back = git(['checkout', original]);
      if (back.status !== 0) alarm(`could not return to ${original} after a failed archive${gitWhy(back)} — the repo is left on ${branch} with your work INTACT and uncommitted`);
    };

    const co = git(['checkout', '-b', branch]);
    if (co.status !== 0) return { dirty: true, branch: null, cleaned: false, reason: `git checkout -b ${branch} failed${gitWhy(co)}` };
    const add = git(['add', '-A']);
    if (add.status !== 0) { restoreBeforeCommit(); return { dirty: true, branch: null, cleaned: false, reason: `git add -A failed${gitWhy(add)}` }; }
    const ci = git(['commit', '-m', `rescue: dirty tree at boot failure ${stamp}`]);
    if (ci.status !== 0) { restoreBeforeCommit(); return { dirty: true, branch: null, cleaned: false, reason: `git commit failed${gitWhy(ci)}` }; }

    // A commit may exist now: unless the archive is proven, check nothing out, not even back. The work is in the
    // rescue commit or the working copy, both intact.
    const verify = git(['rev-parse', '--verify', `${branch}^{commit}`]);
    if (verify.status !== 0 || !gitOut(verify)) return { dirty: true, branch: null, cleaned: false, reason: `${branch} does not resolve to a commit after the archive commit${gitWhy(verify)} — left the repo on ${branch}, nothing checked out` };
    const after = git(['status', '--porcelain']);
    if (after.status !== 0 || gitOut(after)) return { dirty: true, branch: null, cleaned: false, reason: `work is STILL uncommitted after the archive commit${gitOut(after) ? ` (${gitOut(after).split('\n').length} path(s))` : gitWhy(after)} — left the repo on ${branch}, nothing checked out` };

    // Best-effort offsite copy; timed out, since a hung push would stall the supervisor.
    const push = git(['push', '-u', 'origin', branch], { timeout: 30_000 });
    if (push.status !== 0) log(`rescue branch ${branch} could not be pushed${gitWhy(push)} — it exists locally; recovery continues`);

    const back = git(['checkout', original]);
    if (back.status !== 0) return { dirty: true, branch, cleaned: false, reason: `archived to ${branch} but could not check ${original} back out${gitWhy(back)}` };
    return { dirty: true, branch, cleaned: true, reason: null };
  }

  // Ladder step 2. Never throws or blocks the respawn.
  function runBootRescue(pid) {
    alarm(`the spine has failed to BOOT ${neverHealthyStreak}x in a row (it never beat once) — checking the working tree before it fails again`);
    const r = archiveAndCleanDirtyTree();
    if (r.dirty === false) {
      log('working tree is clean — nothing to archive; the breakage is in committed code, counting towards the rollback');
      return;
    }
    if (!r.cleaned) {
      const where = r.branch ? `archived to branch ${r.branch}, but the working copy could NOT be restored` : 'NOT archived, so the working copy was left exactly as it was';
      alarm(`REFUSING to clean the working tree: ${r.reason}. Your work is ${where}. The spine will keep restarting, still broken — fix it by hand.`);
      writeFallbackAnnounce('rescue-failed', pid, { force: true, note: `boot failed ${neverHealthyStreak}x with a dirty tree — the rescue did not complete (${r.reason}); your work is ${where}` });
      return;
    }
    alarm(`dirty tree archived to branch ${r.branch} and the working copy cleaned — retrying the boot on committed code`);
    writeFallbackAnnounce('rescue', pid, { force: true, note: `boot failed ${neverHealthyStreak}x with a dirty tree — your uncommitted work is archived on branch ${r.branch}, the working copy was cleaned and the spine restarted` });
  }

  // Ladder step 3: roll back to the last known good commit. Without one, say so; never guess a ref.
  async function runBootRollback(pid) {
    const good = readLastGood();
    if (!good) {
      alarm(`the spine has failed to BOOT ${neverHealthyStreak}x — I would roll the code back, but ${lastGoodPath} is missing or unreadable, so there is no commit known to boot. NOT guessing. Restarting on the current code.`);
      writeFallbackAnnounce('rollback-impossible', pid, { force: true, note: `boot failed ${neverHealthyStreak}x and there is no last-known-good marker — could not roll back; still restarting` });
      return;
    }
    alarm(`the spine has failed to BOOT ${neverHealthyStreak}x even after the working tree was dealt with — rolling the code back to last-known-good ${good.sha}${good.at ? ` (healthy at ${good.at})` : ''}`);
    const ok = await runRewind({ ref: good.sha });
    writeFallbackAnnounce(ok ? 'rollback' : 'rollback-failed', pid, {
      force: true,
      note: ok
        ? `boot failed ${neverHealthyStreak}x — the code was rolled back to last-known-good ${good.sha}`
        : `boot failed ${neverHealthyStreak}x and the rollback to ${good.sha} did NOT complete — restarting on the current code`,
    });
    if (!ok) alarm(`rollback to ${good.sha} did not complete — restarting on the current code anyway`);
  }

  // Is `path` the file our own stdout is captured into (NSSM's, on the primary profile)? A second handle would
  // give it two appenders, and NSSM's rotation would rename it from under ours.
  function isOurOwnCapture(path, fd) {
    try {
      const a = statSync(path);
      const b = fstatSync(fd);
      if (a?.ino == null || b?.ino == null) return false;   // no inode = no answer, so no claim
      if (!a.ino && !b.ino) return false;                   // Windows reports inode 0 for some handles
      return a.ino === b.ino && a.dev === b.dev;
    } catch { return false; }
  }

  // Rolled at spawn time, when no child holds the file.
  function rollIfOversize(path) {
    let size;
    try { size = statSync(path).size; } catch { return; }   // absent is the ordinary first boot
    if (!(size >= childLogMaxBytes)) return;
    try {
      renameSync(path, rolledName(path, now()));
      log(`rolled ${path} (${humanBytes(size)}) — a fresh one starts now`);
    } catch (e) {
      log(`could not roll ${path} at ${humanBytes(size)} (${e.message}) — it keeps growing`);
    }
  }

  function closeChildLogs() {
    if (!childLogFds) return;
    for (const fd of [childLogFds.out, childLogFds.err]) { try { closeSync(fd); } catch { /* already gone */ } }
    childLogFds = null;
  }

  // The log pair for the next child, or null: inherit.
  function openChildLogs() {
    if (!perProfileLogs) return null;
    const selfOut = processObj.stdout?.fd ?? 1;
    if (isOurOwnCapture(childLogPaths.stdout, selfOut)) {
      log(`${childLogPaths.stdout} is the file this service is already capturing my own output into, so I will NOT open a second handle on it — this profile's spine keeps writing to the service handles, mixed in with the other profiles. Re-run the service installer with -EgptHomes so the service captures its own output into daemon-{stdout,stderr}.log instead.`);
      return null;
    }
    try { mkdirSync(dirname(childLogPaths.stdout), { recursive: true }); } catch { /* the open below reports it */ }
    const fds = {};
    try {
      for (const [key, path] of [['out', childLogPaths.stdout], ['err', childLogPaths.stderr]]) {
        rollIfOversize(path);
        fds[key] = openSync(path, 'a');
      }
    } catch (e) {
      for (const fd of Object.values(fds)) { try { closeSync(fd); } catch { /* partial open */ } }
      log(`could not open this profile's own log files under ${dirname(childLogPaths.stdout)} (${e.message}) — its spine will write to the service handles, mixed in with the other profiles. Nothing is lost, but nothing distinguishes it either.`);
      return null;
    }
    return fds;
  }

  // The gate before every spawn.
  function tryLock(path) {
    try { return lockFile(path); }
    catch (e) { log(`could not open ${path} (${e?.code ?? e?.message ?? e}) — not spawning until it can be`); return null; }
  }

  // Why this daemon may not have a spine now, or null. The lock is taken last, so it is held only with a spine.
  function blocker() {
    if (!session1 && lockHeld(s1ClaimPath)) return { why: 'the Session 1 daemon holds state/s1.claim' };
    if (!session1 && s1Renewing()) return { why: 'the Session 1 daemon is renewing (state/s1.renewing)' };
    const holder = livePidIn(spinePidPath);
    if (holder && holder !== lastChildPid) return { why: `spine pid ${holder} holds the profile`, holder };
    if (!runnerLock) runnerLock = tryLock(runnerLockPath);
    if (!runnerLock) return { why: 'another daemon holds state/runner.lock' };
    return null;
  }

  function s1Renewing() {
    try { return now() - Number(readFileSync(s1RenewPath, 'utf8')) < S1_RENEW_HOLD_MS; } catch { return false; }
  }

  // Release the lock, end sessions no other daemon can adopt, and retry on a ref'd timer, which keeps the process up.
  function holdOff({ why, holder = null }) {
    if (runnerLock) { unlockFile(runnerLock); runnerLock = null; }
    if (session1 && holder && askedOf !== holder) { askedOf = holder; askToStandDown(holder); }
    const at = now();
    if (holding !== why) {
      if (cliHost?.size) cliHost.endAll(`${why} — no spine of this daemon will adopt them`);
      holding = why;
      holdSince = holdLoggedAt = at;
      log(session1
        ? `${why} — waiting for it before spawning a spine`
        : `${why} — this Session 0 daemon holds off (no spine) and takes the profile back when it is free`);
    } else if (at - holdLoggedAt >= HOLD_LOG_MS) {
      holdLoggedAt = at;
      log(`still waiting ${Math.round((at - holdSince) / 1000)}s: ${why}${holder ? ` (if nothing is draining it is an orphan: taskkill /PID ${holder} /T /F)` : ''}`);
    }
    if (!holdTimer) {
      holdTimer = setIntervalFn(() => { if (!stopping && !child) spawnShell(); }, holdPollMs);
      holdTimer?.ref?.();
    }
  }

  function endHold() {
    if (holdTimer) { clearIntervalFn(holdTimer); holdTimer = null; }
    if (holding) log(`the profile is free after ${Math.round((now() - holdSince) / 1000)}s (${holding} no longer) — taking it`);
    holding = null;
    askedOf = null;
  }

  // Asks the spine holding the profile, through its ingest box, to stand down; it finishes its turns in flight first.
  function askToStandDown(holder) {
    const name = `standdown-${now()}`;
    const tmp = join(ingestDir, `${name}.tmp`);
    try {
      mkdirSync(ingestDir, { recursive: true });
      writeFileSync(tmp, '/standdown');
      renameSync(tmp, join(ingestDir, name));
      log(`asked spine pid ${holder} to hand the profile over (/standdown in ${ingestDir})`);
    } catch (e) {
      log(`could not ask spine pid ${holder} to stand down (${e.message}) — waiting for it to leave on its own`);
    }
  }

  // A Beeper this pass opens inherits its env, so EGPT_SESSION1 is left out.
  function runBeeperPass() {
    if (stopping || beeperPass) return;
    const [script, mode] = beeperArgs;
    const { [SESSION1_ENV]: _session1, ...env } = processObj.env;
    const name = `${script} ${mode}`;
    try {
      beeperPass = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'setup', script), mode, '-EgptHome', egptHome], {
        cwd: root, env: { ...env, EGPT_HOME: egptHome }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (e) { log(`beeper: could not run ${name} (${e.message})`); return; }
    let reported = null;
    const say = (buf) => {
      for (const line of String(buf).split(/\r?\n/)) {
        const m = /^profile=(.+)$/.exec(line.trim());
        if (m) reported = m[1];
        else if (line.trim()) log(`beeper: ${line.trim()}`);
      }
    };
    beeperPass.stdout?.on('data', say);
    beeperPass.stderr?.on('data', say);
    beeperPass.on('error', (e) => { log(`beeper: ${name} failed to run (${e.message})`); beeperPass = null; });
    beeperPass.on('exit', (code) => { beeperPass = null; beeperProfile = reported; if (code) log(`beeper: ${name} exited ${code}`); });
  }

  // Chromium holds <profile>\lockfile without write sharing while running: a write open fails exactly then.
  function lockfileHeld(dir) {
    try { closeSync(openSync(join(dir, 'lockfile'), 'r+')); return false; }
    catch (e) { return e?.code !== 'ENOENT'; }
  }

  function probeBeeper() {
    if (!beeperProfile || beeperPass) return;
    if (beeperLockHeld(beeperProfile)) { beeperArmed = true; return; }
    if (beeperArmed) { beeperArmed = false; runBeeperPass(); }
  }

  function spawnShell() {
    if (stopping) return null;
    const blocked = blocker();
    if (blocked) { holdOff(blocked); return null; }
    endHold();
    const appPath = join(root, 'egpt-spine.mjs');
    const args = [appPath, ...shellArgs];
    log('starting node egpt-spine.mjs');
    childStartedAt = now();
    // Snapshot the beat before the spawn (see childEverBeat).
    spawnBeatMtime = beatMtime();
    lastGoodRecorded = false;
    // Close the previous child's log handles first.
    closeChildLogs();
    childLogWarned = false;
    childLogFds = openChildLogs();
    // Several profiles: this one's own log files, stdin dropped.
    const stdio = childLogFds ? ['ignore', childLogFds.out, childLogFds.err] : 'inherit';
    child = spawn('node', args, {
      cwd: root,
      // ipc: the channel to chrome-host and cli-host
      stdio: chromeHost || cliHost ? [...(childLogFds ? stdio : ['inherit', 'inherit', 'inherit']), 'ipc'] : stdio,
      // EGPT_HOME is explicit: one process may supervise several profiles.
      env: { ...processObj.env, EGPT_HOME: egptHome, EGPT_SUPERVISED: '1', ...(chromeHost && { EGPT_CHROME_HOST: '1' }), ...(cliHost && { EGPT_CLI_HOST: '1' }) },
    });
    chromeHost?.attach(child);
    cliHost?.attach(child);

    child.on('exit', async (code, signal) => {
      const exitedPid = child?.pid;
      child = null;
      lastChildPid = exitedPid ?? null;
      if (stopping) return;
      log(`shell exited code=${code} signal=${signal ?? '-'}`);

      // A wedge kill respawns whatever the exit code, with an escalating delay.
      if (wedgeKilled) {
        wedgeKilled = false;
        wedgeStreak += 1;
        const delay = Math.min(RESTART_MIN_MS * 2 ** (wedgeStreak - 1), RESTART_MAX_MS);
        log(`no heartbeat from the spine — respawn #${wedgeStreak} in ${Math.round(delay / 1000)}s (stop the service or restore the heartbeat)`);
        writeFallbackAnnounce('wedge', exitedPid);
        setTimeoutFn(spawnShell, delay);
        return;
      }

      if (code === CLEAN_EXIT_CODE) {
        log('clean exit — egpt-daemon stopping (user wanted out)');
        processObj.exit(0);
        return;
      }

      if (code === UPGRADE_EXIT_CODE) {
        await runUpgrade();
        backoff = RESTART_MIN_MS;
        spawnShell();
        return;
      }

      // Renews the daemon even if the pull brought nothing: an earlier /upgrade may be on disk, not yet loaded.
      if (code === UPGRADE_FULL_EXIT_CODE) {
        await runUpgrade();
        if (daemonRespawns && !sharedProcess) {
          appendOutcome('daemon renewed');
          log('/upgrade full — the daemon exits now; its supervisor respawns it on the new code');
          if (session1) {
            try { writeFileSync(s1RenewPath, String(now())); }
            catch (e) { log(`could not write ${s1RenewPath} (${e.message}) — the Session 0 daemon may take the profile until the relaunched daemon asks for it back`); }
          }
          stopAll();
          cliHost?.endAll('/upgrade full: the daemon renews');
          chromeHost?.closeAll?.('/upgrade full: the daemon renews');
          setTimeoutFn(() => processObj.exit(UPGRADE_FULL_EXIT_CODE), 500);
          return;
        }
        const why = sharedProcess ? 'this process supervises other profiles too' : 'nothing respawns this daemon (EGPT_DAEMON_RESPAWNS unset)';
        appendOutcome(`daemon NOT renewed: ${why} — restart the service`);
        log(`/upgrade full — ${why}: only the spine renews; restart the service to renew the daemon`);
        backoff = RESTART_MIN_MS;
        spawnShell();
        return;
      }

      if (code === RESTART_EXIT_CODE) {
        log('restart requested — no upgrade, no build, no backoff');
        backoff = RESTART_MIN_MS;
        setImmediateFn(spawnShell);
        return;
      }

      if (code === REWIND_EXIT_CODE) {
        cliHost?.endAll('/rewind: older code may not adopt them');
        await runRewind();
        backoff = RESTART_MIN_MS;
        spawnShell();
        return;
      }

      // The gate holds off while Session 1 claims the profile.
      if (code === STANDDOWN_EXIT_CODE) {
        log('/standdown — the spine handed the profile over');
        backoff = RESTART_MIN_MS;
        spawnShell();
        return;
      }

      // A child that beat is a plain crash and clears the ladder; one that never did did not boot, and escalates.
      // The ladder never stops respawning.
      if (childEverBeat()) {
        neverHealthyStreak = 0;
        log(`crash — restarting in ${backoff}ms`);
        writeFallbackAnnounce('crash', exitedPid);
      } else {
        neverHealthyStreak += 1;
        if (neverHealthyStreak === NEVER_HEALTHY_RESCUE_AT) {
          runBootRescue(exitedPid);
        } else if (neverHealthyStreak === NEVER_HEALTHY_ROLLBACK_AT) {
          await runBootRollback(exitedPid);
        } else if (neverHealthyStreak > NEVER_HEALTHY_ROLLBACK_AT) {
          alarm(`the spine STILL cannot boot after ${neverHealthyStreak} tries, a tree rescue and a rollback — restarting in ${backoff}ms and I will not stop. This needs a human.`);
          writeFallbackAnnounce('boot-failure', exitedPid, { force: true, note: `the spine could not boot ${neverHealthyStreak}x in a row; the tree rescue and the rollback both failed to fix it` });
        } else {
          log(`crash before the spine ever beat (never-healthy #${neverHealthyStreak}/${NEVER_HEALTHY_RESCUE_AT}) — restarting in ${backoff}ms`);
          writeFallbackAnnounce('crash', exitedPid);
        }
      }
      setTimeoutFn(() => {
        backoff = Math.min(backoff * 2, RESTART_MAX_MS);
        spawnShell();
      }, backoff);
    });

    child.on('error', (err) => {
      log(`spawn error: ${err.message}`);
    });
    return child;
  }

  function shutdown(sig) {
    log(`${sig} received — stopping egpt-daemon`);
    stopAll();
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
    }
    setTimeoutFn(() => processObj.exit(0), 500);
  }

  // Releases the claim, logs, timers and locks.
  function stopAll() {
    stopping = true;
    releaseSession();
    closeChildLogs();
    if (livenessTimer) { clearIntervalFn(livenessTimer); livenessTimer = null; }
    if (holdTimer) { clearIntervalFn(holdTimer); holdTimer = null; }
    if (beeperTimer) { clearIntervalFn(beeperTimer); beeperTimer = null; }
    if (beeperProbeTimer) { clearIntervalFn(beeperProbeTimer); beeperProbeTimer = null; }
    try { beeperPass?.kill('SIGTERM'); } catch { /* already gone */ }
    for (const fd of [runnerLock, s1Claim]) if (fd != null) unlockFile(fd);
    runnerLock = s1Claim = null;
  }

  // The live pid recorded in `path`, or null (pid file plus alive.txt age).
  function livePidIn(path) {
    let pidFileContent = '';
    try { pidFileContent = readFileSync(path, 'utf8'); } catch { /* absent = clear field */ }
    return liveDaemonPid({ pidFileContent, beatAgeMs: beatAge() });
  }

  function checkSingleton() {
    const otherPid = livePidIn(daemonPidPath);
    if (otherPid) {
      log(`another egpt daemon is already alive in ${sessionLabel} on this profile (daemon pid ${otherPid}, alive.txt fresh) — refusing to start a second daemon that would fight over WhatsApp. Exiting.`);
      log('to open an interactive shell instead, run `node egpt.mjs` — it opens the operator shell, which SERVES a WS the running spine dials into (no pidfile handshake, no WA handback; the shell and the spine run as independent processes).');
      processObj.exit(0);
      return false;
    }
    // A live spine on the profile does not refuse a daemon: it waits at the gate.
    if (session1) {
      // the S0 daemon and setup scripts probe with a share-none open of their own
      for (let i = 0; i < 10 && s1Claim == null; i += 1) {
        s1Claim = tryLock(s1ClaimPath);
        if (s1Claim == null && i < 9) sleepSync(200);
      }
      if (s1Claim == null) {
        log('another Session 1 daemon holds state/s1.claim on this profile — refusing to start a second. Exiting.');
        processObj.exit(0);
        return false;
      }
      try { unlinkSync(s1RenewPath); } catch { /* not renewing */ }
    }
    return true;
  }

  // The pid file a second daemon in this session is refused by.
  function claimSession() {
    try {
      mkdirSync(dirname(daemonPidPath), { recursive: true });
      writeFileSync(daemonPidPath, String(processObj.pid ?? process.pid));
    } catch (e) {
      log(`could not write ${daemonPidPath} (${e.message}) — a second daemon started in ${sessionLabel} on this profile would NOT be refused. Fix the profile's state/ directory.`);
    }
  }

  function releaseSession() {
    try { unlinkSync(daemonPidPath); } catch { /* never written, or already gone */ }
  }

  function registerSignals() {
    processObj.on('SIGINT', () => shutdown('SIGINT'));
    processObj.on('SIGTERM', () => shutdown('SIGTERM'));
    if (platform !== 'win32') processObj.on('SIGHUP', () => shutdown('SIGHUP'));
  }

  function start() {
    registerSignals();
    if (!checkSingleton()) return null;
    claimSession();
    const v = gitVersion(root);
    log(`egpt-daemon up — running app from ${root} (profile ${egptHome}, ${sessionLabel})`);
    log(`version: ${v.sha} (${v.tag}, branch ${v.branch})`);
    if (session1 && !chromeHost) log(`no chrome-host${chromeHostModule instanceof Error ? ` (${chromeHostModule.message})` : ''} — this daemon's spine launches no browser`);
    if (session1 && !cliHost) log(`no cli-host${cliHostModule instanceof Error ? ` (${cliHostModule.message})` : ''} — this daemon's spine holds its own sessions; a restart ends them`);
    chromeHost?.sweepOrphans();
    const c = spawnShell();
    if (livenessIntervalMs > 0 && !livenessTimer) {
      livenessTimer = setIntervalFn(checkLiveness, livenessIntervalMs);
      livenessTimer?.unref?.();
    }
    if (platform === 'win32' && beeperIntervalMs > 0 && !beeperTimer) {
      beeperTimer = setIntervalFn(runBeeperPass, beeperIntervalMs);
      beeperTimer?.unref?.();
      beeperProbeTimer = setIntervalFn(probeBeeper, beeperProbeMs);
      beeperProbeTimer?.unref?.();
      runBeeperPass();
    }
    return c;
  }

  return {
    buildExtension,
    checkLiveness,
    checkSingleton,
    gitVersion,
    registerSignals,
    runRewind,
    runUpgrade,
    shutdown,
    spawnShell,
    start,
    get child() { return child; },
    get state() { return { stopping, backoff, wedgeStreak, neverHealthyStreak, holding, session: sessionKey, egptHome, shellArgs: [...shellArgs] }; },
  };
}

// One daemon process supervises N profiles of its session: one createDaemonRuntime each. The only shared thing is
// process exit: one profile's /exit or refusal retires it alone, and the process exits when the last is gone.
export function startProfileDaemons({ profiles, createRuntime = createDaemonRuntime, setPriority, ...opts } = {}) {
  const processObj = opts.processObj ?? process;
  const stdout = opts.stdout ?? process.stdout;
  const now = opts.now ?? Date.now;
  const homes = profiles ?? resolveProfiles(processObj.env);
  const say = (m) => stdout.write(`[egpt-daemon ${new Date(now()).toISOString()}] ${m}\n`);
  // Sharing a process means per-profile child logs and tagged log lines.
  const shared = homes.length > 1;
  const perProfileLogs = opts.perProfileLogs ?? shared;
  // ~/.egpt-secondary → egpt-secondary, as the service and task names are derived.
  const tagFor = (home) => (shared ? basename(home.replace(/[\\/]+$/, '')).replace(/^\./, '') : null);

  const live = new Set(homes);
  const retire = (home, code) => {
    if (!live.delete(home)) return;
    if (live.size === 0) { processObj.exit(code); return; }
    say(`profile ${home} is no longer supervised (exit ${code}) — still supervising ${[...live].join(', ')}`);
  };
  const seamFor = (home) => ({
    get env() { return processObj.env; },
    get pid() { return processObj.pid; },
    // Lets a runtime see what this process's stdout is captured into (isOurOwnCapture).
    get stdout() { return processObj.stdout; },
    on: (...a) => processObj.on(...a),
    exit: (code) => retire(home, code),
  });

  say(`supervising ${homes.length} profile(s): ${homes.join(', ')}`);
  raiseSelfToNormal({ setPriority, onLog: say });
  const runtimes = [];
  const failed = [];
  for (const home of homes) {
    const runtime = createRuntime({
      ...opts, perProfileLogs, sharedProcess: shared, logTag: opts.logTag ?? tagFor(home), egptHome: home, processObj: seamFor(home),
    });
    runtimes.push({ egptHome: home, runtime });
    let child = null;
    try { child = runtime.start(); } catch (e) { say(`profile ${home} threw while starting: ${e?.message ?? e}`); }
    if (child == null && !runtime.state?.holding) failed.push(home);   // holding off is supervising
  }
  // A node asked for two profiles that came up with one must not look healthy.
  if (failed.length) {
    const rule = '!'.repeat(78);
    say(rule);
    say(`!! asked to supervise ${homes.length} profile(s) but ${failed.length} did not come up: ${failed.join(', ')} — this node is supervising ${homes.length - failed.length} of ${homes.length}`);
    say(rule);
  }
  return { profiles: homes, runtimes, failed };
}
