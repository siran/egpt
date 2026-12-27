// Singleton guard for the daemon wrapper: a second daemon on one profile would fight the first for its limbs, and
// /restart would respawn only one of them. state/spine.pid holds the spine's pid, written at boot; the mtime of
// state/alive.txt, beaten every tick, is the liveness signal. A daemon is up only if the beat is fresh AND the pid is
// live: the freshness check stops a reused pid from passing for a daemon.

import { spawnSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

// state/runner.lock (the daemon whose spine holds the profile) and state/s1.claim (the Session 1 daemon, for its whole
// life) are share-none opens that the OS drops with the process, however it dies, so no pid or beat is guessed.
// 0x10000000 is libuv's UV_FS_O_EXLOCK, which node does not export; it means something only on Windows.
const EXLOCK = 0x10000000;
const lockFlags = (platform) => constants.O_RDWR | constants.O_CREAT | (platform === 'win32' ? EXLOCK : 0);

// The open handle, or null while another process holds it. Anything but a sharing violation throws.
export function openExclusive(path, platform = process.platform) {
  mkdirSync(dirname(path), { recursive: true });
  try { return openSync(path, lockFlags(platform)); }
  catch (e) { if (e?.code === 'EBUSY') return null; throw e; }
}

export function closeExclusive(fd) {
  try { closeSync(fd); } catch { /* already closed */ }
}

// Held by another process right now? Probed with an exclusive open that lets go at once.
export function heldExclusive(path, platform = process.platform) {
  let fd;
  try { fd = openSync(path, lockFlags(platform)); }
  catch (e) { return e?.code === 'EBUSY'; }
  closeExclusive(fd);
  return false;
}

// The live daemon's pid, or null. beatAgeMs: ms since alive.txt's mtime, Infinity when the file is absent.
export function liveDaemonPid({ pidFileContent, beatAgeMs } = {}, {
  staleMs = 120_000,            // alive.txt is beaten ~every 60s; 2 missed beats = gone
  isProcessAlive = defaultIsAlive,
} = {}) {
  const pid = Number(String(pidFileContent ?? '').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!(beatAgeMs < staleMs)) return null;   // absent (Infinity) / stale / NaN → not fresh
  return isProcessAlive(pid) ? pid : null;
}

// process.kill(pid, 0) probes without signalling; EPERM means alive. On Windows a session-1 process probing a session-0
// pid (the scheduled-task daemon) gets ESRCH, not EPERM, so ESRCH is checked again with `tasklist`.
export function defaultIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if (e.code === 'EPERM') return true;
    if (process.platform === 'win32' && e.code === 'ESRCH') {
      try {
        const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
          stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
        });
        const out = (r.stdout?.toString() ?? '').trim();
        return out.length > 0 && !/^INFO:/i.test(out) && new RegExp(`"${pid}"`).test(out);
      } catch { /* tasklist missing / timeout → fall through to "dead" */ }
    }
    return false;
  }
}
