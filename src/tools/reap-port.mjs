// Free a TCP port by killing what listens on it. A child is not killed with its parent on
// Windows, so a soft /restart orphans a worker (llama-server, whisper-server) that keeps the
// port. The daemon runs elevated, so it can kill what a user shell cannot: each supervisor calls
// reapPort before it spawns.
import { spawnSync } from 'node:child_process';

// The lookup tool per platform, named in the log when nothing is found.
export const PORT_LOOKUP_TOOL = process.platform === 'win32' ? 'netstat -ano' : 'lsof';

// Who listens on `port` (excluding us): [{ pid, name }] (name may be null), [] if nothing found,
// which the caller must say out loud. Shares its parser with reapPort. Never throws. Spawns a
// process per call, plus one per pid, so ask on failure, not on a schedule.
export function portHolders(port) {
  const p = Number(port);
  if (!p) return [];
  const self = String(process.pid);
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true }).stdout || '';
      const re = new RegExp(`:${p}\\b\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'i');
      const pids = new Set();
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(re);
        if (m && m[1] !== self && m[1] !== '0') pids.add(m[1]);
      }
      return [...pids].map((pid) => ({ pid, name: imageName(pid) }));
    }
    const out = spawnSync('lsof', ['-nP', `-iTCP:${p}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).stdout || '';
    const pids = [...new Set(out.split(/\s+/).filter((x) => x && x !== self))];
    return pids.map((pid) => ({ pid, name: imageName(pid) }));
  } catch {
    // The caller already says it could not name the holder.
    return [];
  }
}

// The image name behind a pid, or null.
function imageName(pid) {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true }).stdout || '';
      const m = out.match(/^"([^"]+)"/m);
      return m ? m[1] : null;
    }
    const out = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).stdout || '';
    return out.trim() || null;
  } catch { return null; }
}

// The full command line behind a pid, or null. A PowerShell CIM query (wmic is gone from
// Windows 11), about 1.7 s: only for the ownership guard, never on a hot path.
export function processCommandLine(pid) {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`],
      { encoding: 'utf8', windowsHide: true }).stdout || '';
      return out.trim() || null;
    }
    const out = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' }).stdout || '';
    return out.trim() || null;
  } catch { return null; }
}

// The console limb reaps before its first bind, but the holder may be Beeper Desktop, which
// claims the first free port from 23373: killing it would stop message delivery, and the port is
// not needed to serve. So only our own stale spine is reaped, identified by a node process whose
// command line runs egpt-spine.mjs (image or port alone is not enough).
export const OWN_SPINE_LABEL = 'a node process running egpt-spine.mjs';
export function isOwnSpine({ name = null, cmdline = null } = {}) {
  if (!/^node(\.exe)?$/i.test(String(name ?? ''))) return false;
  return /(^|[\\/\s])egpt-spine\.mjs(\s|$)/i.test(String(cmdline ?? ''));
}

// Kill processes listening on `port` (other than us). Never throws; returns the number that
// actually died.
// `mine({ pid, name, cmdline })` is the ownership guard: a holder it does not vouch for, or one
// that cannot be identified, is left alone and logged. `mineLabel` names what it wanted and
// `explain(holder)` replaces the console wording. Without `mine`, any listener is killed.
// A kill counts only once the pid is gone (up to settleMs): a session-1 spine cannot terminate a
// LocalSystem service's process, and taskkill's return says nothing about it.
// holders, kill and alive are test seams; the command line is read only when there is a guard.
export function reapPort(port, log = () => {}, {
  mine = null,
  mineLabel = 'ours',
  explain = null,
  holders = null,
  kill = killPid,
  alive = pidAlive,
  settleMs = 2_000,
} = {}) {
  const p = Number(port);
  if (!p) return 0;
  const list = holders ?? ((n) => portHolders(n).map((h) => (mine ? { ...h, cmdline: processCommandLine(h.pid) } : h)));
  let killed = 0;
  try {
    for (const h of list(p)) {
      const name = h?.name ?? null;
      const cmd = h?.cmdline ?? null;
      // An unreadable command line has not been ruled out, only left unvouched-for; either way
      // the holder is not killed, so the log says "nothing establishes it is ours".
      const svc = typeof h?.service === 'string' ? `, service ${h.service}` : '';
      const who = `pid ${h?.pid} (image ${name ?? 'UNKNOWN'}, command line ${cmd ? `\`${cmd}\`` : 'UNREADABLE'}${svc})`;
      if (mine && !mine(h)) {
        if (explain) log(`reap-port: :${p} is held by ${who} — nothing observed about it establishes that it is ${mineLabel}, so NOT killing it: ${explain(h)}`);
        else log(name == null && cmd == null
          ? `reap-port: :${p} is held by ${who} — it could not be identified at all, and an unidentified process is never killed here: running without an operator console is recoverable, terminating a stranger is not.`
          : `reap-port: :${p} is held by ${who} — nothing observed about it establishes that it is ${mineLabel}, so NOT killing it. This node will run without an operator console rather than terminate a process it cannot vouch for.`);
        continue;
      }
      log(`reap-port: killing stale pid ${h?.pid}${h?.name ? ` (${h.name})` : ''} on :${p}`);
      try { kill(h?.pid); }
      catch (e) { log(`reap-port: could not kill pid ${h?.pid} on :${p} — ${e?.message ?? e}; the port stays held.`); continue; }
      if (gone(h?.pid, alive, settleMs)) { killed += 1; continue; }
      log(`!! reap-port: pid ${h?.pid}${h?.name ? ` (${h.name})` : ''} on :${p} is STILL RUNNING after the kill — it was NOT killed (this process may lack the right to terminate it, e.g. a service's process), and the port stays held.`);
    }
  } catch (e) {
    log(`reap-port(${p}): ${e?.message ?? e}`);
  }
  return killed;
}

// Is `pid` running? Signal 0 only asks; EPERM means it exists but we may not touch it.
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

// Wait synchronously (reapPort is sync) up to `ms` for `pid` to go: termination is asynchronous.
function gone(pid, alive, ms) {
  const end = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() >= end) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return true;
}

// The Windows service owning `pid` (the process itself or its parent, as nssm runs the binary as
// a child): the name, false if none, null if unreadable or not Windows. As costly as
// processCommandLine.
export function processService(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || process.platform !== 'win32') return null;
  try {
    const script = [
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${n}'`,
      `if (-not $p) { 'UNKNOWN'; exit }`,
      `$f = 'ProcessId=${n}'; if ($p.ParentProcessId -gt 0) { $f = $f + ' OR ProcessId=' + $p.ParentProcessId }`,
      `$s = Get-CimInstance Win32_Service -Filter $f | Select-Object -First 1`,
      `if ($s) { 'SERVICE ' + $s.Name } else { 'NONE' }`,
    ].join('; ');
    const out = (spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true }).stdout || '').trim();
    if (out.startsWith('SERVICE ')) return out.slice(8).trim() || null;
    return out === 'NONE' ? false : null;
  } catch { return null; }
}

function killPid(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
  else spawnSync('kill', ['-9', String(pid)]);
}
