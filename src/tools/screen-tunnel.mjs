// The link to a group's screen: a Cloudflare quick tunnel to its noVNC, one per group. Asking
// again while open returns the same link; each opening writes fresh view and control passwords
// (browser-screens.mjs `passwords`), so an old link is dead.
// It closes GRACE after the last viewer (an established x11vnc session) leaves, or IDLE if none
// ever came; otherwise only /browser stop, /browser close or the idle timer (commands.mjs) close
// it. cloudflared runs detached with its pid in state/browser-screens/<group>/tunnel.pid, so a
// restarted spine adopts it. The binary is a pinned release in ~/.egpt/bin, SHA-256 checked before
// it is written.
// The group is just a key: the secrets page (http-secrets.mjs) uses it too, with no passwords and
// its own stateDir.
import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, openSync, closeSync, rmSync, readdirSync, chmodSync } from 'node:fs';
import { join, basename } from 'node:path';

export const GRACE_MS = 120_000;
export const IDLE_MS = 600_000;
const POLL_MS = 5_000;
const URL_WAIT_MS = 30_000;
// Bump the version and both hashes together, from the release notes' SHA256 list.
export const CLOUDFLARED_VERSION = '2026.11.2';
export const CLOUDFLARED_ASSETS = {
  'linux-x64': { file: 'cloudflared-linux-amd64', sha256: '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf', exe: 'cloudflared' },
  'win32-x64': { file: 'cloudflared-windows-amd64.exe', sha256: '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113', exe: 'cloudflared.exe' },
};
const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const REGISTERED = /Registered tunnel connection/;

// The one-tap link: noVNC connects at once, scaled, with the password filled in.
export const linkOf = (url, password, viewOnly) => `${url}/vnc.html?autoconnect=1&resize=scale&view_only=${viewOnly ? 1 : 0}&password=${encodeURIComponent(password)}`;

const readOr = (p, fallback) => { try { return readFileSync(p, 'utf8'); } catch { return fallback; } };
// Linux: /proc. Windows: only the image name, from tasklist ([] if no such process).
export const procArgv = (pid) => {
  if (process.platform !== 'win32') return readOr(`/proc/${pid}/cmdline`, '').split('\0').filter(Boolean);
  try { return [/^"([^"]*)"/.exec(execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }))?.[1]].filter(Boolean); } catch { return []; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {string} o.egptHome
 * @param {object} o.screens   browser-screens.mjs: portsOf(group), viewers(group), passwords(group, { fresh }) (optional)
 * @param {string} [o.stateDir] under state/: where each key's tunnel.pid and tunnel.log live (default browser-screens)
 * Seams (tests): spawn, fetch, argvOf(pid), kill(pid), setInterval/clearInterval, graceMs/idleMs/pollMs, urlWaitMs, platform, arch.
 */
export function createScreenTunnel({
  egptHome, screens, stateDir = 'browser-screens', platform = process.platform, arch = process.arch, spawn = nodeSpawn, fetch = globalThis.fetch, argvOf = procArgv, kill = (pid) => process.kill(pid),
  setInterval: every = setInterval, clearInterval: stopEvery = clearInterval,
  graceMs = GRACE_MS, idleMs = IDLE_MS, pollMs = POLL_MS, urlWaitMs = URL_WAIT_MS, log = () => {},
}) {
  const asset = CLOUDFLARED_ASSETS[`${platform}-${arch}`] ?? null;
  const bin = join(egptHome, 'bin', asset?.exe ?? 'cloudflared');
  const root = join(egptHome, 'state', stateDir);
  const fileOf = (group, f) => join(root, group, f);
  const pidOf = (group) => Number(readOr(fileOf(group, 'tunnel.pid'), '')) || null;
  const alive = (group) => { const pid = pidOf(group); return !!pid && argvOf(pid).some((a) => basename(a).startsWith('cloudflared')); };
  const urlOf = (group) => TUNNEL_URL.exec(readOr(fileOf(group, 'tunnel.log'), ''))?.[0] ?? null;
  const watchers = new Map();  // group -> interval
  const opening = new Map();    // group → in-flight open

  function close(group, why = 'stopped') {
    stopEvery(watchers.get(group));
    watchers.delete(group);
    const pid = alive(group) ? pidOf(group) : null;
    if (pid) { try { kill(pid); } catch (e) { log(`screen link ${group}: could not stop cloudflared pid ${pid} — ${e?.message ?? e}`); } }
    rmSync(fileOf(group, 'tunnel.pid'), { force: true });
    rmSync(fileOf(group, 'tunnel.log'), { force: true });
    if (pid) log(`screen link ${group}: closed (${why})`);
    return !!pid;
  }

  // Close GRACE after the last viewer leaves, IDLE if none came; stop watching a tunnel that died.
  function watch(group) {
    stopEvery(watchers.get(group));
    let seen = false, quiet = 0;
    const t = every(() => {
      if (!alive(group)) { stopEvery(t); if (watchers.get(group) === t) watchers.delete(group); return; }
      if (screens.viewers(group) > 0) { seen = true; quiet = 0; return; }
      quiet += pollMs;
      if (seen && quiet >= graceMs) close(group, `no viewer for ${graceMs / 1000}s`);
      else if (!seen && quiet >= idleMs) close(group, `nobody connected in ${idleMs / 1000}s`);
    }, pollMs);
    t?.unref?.();
    watchers.set(group, t);
  }

  async function cloudflared() {
    if (existsSync(bin)) return bin;
    if (!asset) throw new Error(`no cloudflared build for ${platform}-${arch} (linux-x64 and win32-x64 only): put one at ${bin}`);
    log(`screen link: fetching cloudflared ${CLOUDFLARED_VERSION} into ${bin}`);
    const r = await fetch(`https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${asset.file}`);
    if (!r.ok) throw new Error(`could not fetch cloudflared (${r.status})`);
    const bytes = Buffer.from(await r.arrayBuffer());
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== asset.sha256) throw new Error(`cloudflared ${CLOUDFLARED_VERSION} ${asset.file}: SHA-256 ${sha} is not the pinned ${asset.sha256}; not installed`);
    mkdirSync(join(egptHome, 'bin'), { recursive: true });
    writeFileSync(bin, bytes);
    chmodSync(bin, 0o755);
    return bin;
  }

  async function start(group) {
    const ports = screens.portsOf(group);
    if (!ports) throw new Error(`the "${group}" browser has no screen`);
    const exe = await cloudflared();
    const pw = screens.passwords?.(group, { fresh: true }) ?? {};
    mkdirSync(join(root, group), { recursive: true, mode: 0o700 });
    writeFileSync(fileOf(group, 'tunnel.log'), '', { mode: 0o600 });
    const fd = openSync(fileOf(group, 'tunnel.log'), 'a');
    let child;
    try {
      child = spawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${ports.webPort}`], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
      child.on?.('error', (e) => log(`screen link ${group}: cloudflared — ${e?.message ?? e}`));
      child.unref?.();
    } finally { closeSync(fd); }
    writeFileSync(fileOf(group, 'tunnel.pid'), String(child.pid));
    // The URL is printed before the edge serves it, so wait for a registered connection. Do not
    // probe the page: a resolver may cache the fresh name as NXDOMAIN for minutes.
    const ready = () => REGISTERED.test(readOr(fileOf(group, 'tunnel.log'), '')) && urlOf(group);
    for (let t = 0; !ready(); t += 500) {
      if (t >= urlWaitMs) { close(group, 'no URL'); throw new Error(`cloudflared gave no tunnel URL in ${urlWaitMs / 1000}s`); }
      await sleep(500);
    }
    const url = urlOf(group);
    watch(group);
    log(`screen link ${group}: opened ${url} (pid ${child.pid})`);
    return { url, ...pw, reused: false };
  }

  // Watch links still up from before a restart.
  try { for (const g of readdirSync(root)) if (alive(g)) watch(g); } catch {}

  return {
    // -> { url, control, view, reused }: the open link, else a new tunnel with fresh passwords.
    open(group) {
      if (alive(group) && urlOf(group)) return Promise.resolve({ url: urlOf(group), ...screens.passwords?.(group), reused: true });
      if (!opening.has(group)) opening.set(group, start(group).finally(() => opening.delete(group)));
      return opening.get(group);
    },
    close: (group) => close(group),
    isOpen: (group) => alive(group),
  };
}
