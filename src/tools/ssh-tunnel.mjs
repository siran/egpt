// The secrets page's last-resort link for a node with no HTTPS of its own: localhost.run over the
// system OpenSSH client (`ssh -R 80:127.0.0.1:<port> nokey@localhost.run`), no account or binary.
// localhost.run terminates TLS and sees unlocked values, so limbs.app / limbs.http public_url
// come first.
// The host key is pinned in our own known_hosts with StrictHostKeyChecking=yes, so a changed key
// fails closed. No key, agent or X11 is offered, and ssh never prompts.
// Same interface and lifecycle as screen-tunnel.mjs (open, close, isOpen; GRACE/IDLE; detached,
// adopted after a restart).
import { spawn as nodeSpawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, rmSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { procArgv } from './screen-tunnel.mjs';

export const SSH_HOST = 'localhost.run';
// localhost.run's ED25519 host key (SHA256:pG6qrBxubYfWa1Zadu/V0NUgjEDiBds/7e2xzte/QNM). If they
// rotate it the tunnel fails closed until this line is updated.
export const SSH_HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILVqOuSMnyeGDVO1lG6EaG5In/dXABCchhmHKkuRU2s9';
export const SSH_GRACE_MS = 120_000, SSH_IDLE_MS = 600_000;
const POLL_MS = 5_000, URL_WAIT_MS = 30_000;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const LINK = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.lhr\.life\b/i;
const HOSTKEY_FAIL = /host key verification failed|remote host identification has changed|host key for .* has changed/i;
const readOr = (p, fallback) => { try { return readFileSync(p, 'utf8'); } catch { return fallback; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const urlFromOutput = (text) => LINK.exec(String(text).replace(ANSI, ''))?.[0].toLowerCase() ?? null;
const opt = (v) => (/\s/.test(v) ? `"${v}"` : v);

// ssh args to forward the port; `knownHosts` is the pinned file. Exported for tests.
export const sshArgs = ({ port, knownHosts }) => [
  '-T', '-n',
  '-R', `80:127.0.0.1:${port}`,
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', `UserKnownHostsFile=${opt(knownHosts.replace(/\\/g, '/'))}`,
  '-o', 'GlobalKnownHostsFile=none',
  '-o', 'HostKeyAlgorithms=ssh-ed25519',
  '-o', 'ServerAliveInterval=30',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ConnectTimeout=15',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
  '-o', 'IdentitiesOnly=yes', '-o', 'IdentityFile=none',
  '-o', 'PreferredAuthentications=none,password,keyboard-interactive',
  `nokey@${SSH_HOST}`,
];

export function createSshTunnel({
  egptHome, screens, stateDir = 'secret-link', platform = process.platform, spawn = nodeSpawn, argvOf = procArgv, kill = (pid) => process.kill(pid),
  ssh = platform === 'win32' ? 'C:/Windows/System32/OpenSSH/ssh.exe' : 'ssh',
  setInterval: every = setInterval, clearInterval: stopEvery = clearInterval,
  graceMs = SSH_GRACE_MS, idleMs = SSH_IDLE_MS, pollMs = POLL_MS, urlWaitMs = URL_WAIT_MS, log = () => {},
}) {
  const root = join(egptHome, 'state', stateDir);
  const knownHosts = join(root, 'known_hosts');
  const fileOf = (key, f) => join(root, key, f);
  const pidOf = (key) => Number(readOr(fileOf(key, 'tunnel.pid'), '')) || null;
  const alive = (key) => { const pid = pidOf(key); return !!pid && argvOf(pid).some((a) => /^ssh(\.exe)?$/i.test(basename(a))); };
  const logOf = (key) => readOr(fileOf(key, 'tunnel.log'), '').replace(ANSI, '');
  const urlOf = (key) => urlFromOutput(logOf(key));
  const watchers = new Map(), opening = new Map();

  function close(key, why = 'stopped') {
    stopEvery(watchers.get(key));
    watchers.delete(key);
    const pid = alive(key) ? pidOf(key) : null;
    if (pid) { try { kill(pid); } catch (e) { log(`secret link ${key}: could not stop ssh pid ${pid} — ${e?.message ?? e}`); } }
    rmSync(fileOf(key, 'tunnel.pid'), { force: true });
    rmSync(fileOf(key, 'tunnel.log'), { force: true });
    if (pid) log(`secret link ${key}: closed (${why})`);
    return !!pid;
  }

  function watch(key) {
    stopEvery(watchers.get(key));
    let seen = false, quiet = 0;
    const t = every(() => {
      if (!alive(key)) { stopEvery(t); if (watchers.get(key) === t) watchers.delete(key); return; }
      if (screens.viewers(key) > 0) { seen = true; quiet = 0; return; }
      quiet += pollMs;
      if (seen && quiet >= graceMs) close(key, `no viewer for ${graceMs / 1000}s`);
      else if (!seen && quiet >= idleMs) close(key, `nobody connected in ${idleMs / 1000}s`);
    }, pollMs);
    t?.unref?.();
    watchers.set(key, t);
  }

  async function start(key) {
    const ports = screens.portsOf(key);
    if (!ports) throw new Error(`the "${key}" link has no local page to serve`);
    mkdirSync(join(root, key), { recursive: true, mode: 0o700 });
    writeFileSync(knownHosts, `${SSH_HOST} ${SSH_HOST_KEY}\n`, { mode: 0o600 });   // always the pinned key, whatever the file held
    writeFileSync(fileOf(key, 'tunnel.log'), '', { mode: 0o600 });
    const fd = openSync(fileOf(key, 'tunnel.log'), 'a');
    let child, spawnError = null;
    try {
      child = spawn(ssh, sshArgs({ port: ports.webPort, knownHosts }), { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
      child.on?.('error', (e) => { spawnError = e; log(`secret link ${key}: ssh — ${e?.message ?? e}`); });
      child.unref?.();
    } finally { closeSync(fd); }
    writeFileSync(fileOf(key, 'tunnel.pid'), String(child.pid));
    const fail = (msg) => { close(key, 'failed'); log(`secret link ${key}: ${msg}`); throw new Error(msg); };
    for (let t = 0; !urlOf(key); t += 500) {
      const out = logOf(key);
      if (HOSTKEY_FAIL.test(out)) fail(`${SSH_HOST}'s host key changed (it no longer matches the one pinned in src/tools/ssh-tunnel.mjs): no tunnel; use limbs.app.public_url or limbs.http.public_url`);
      if (spawnError) fail(`could not run ssh (${spawnError.code === 'ENOENT' ? `no OpenSSH client at ${ssh}` : spawnError.message})`);
      if (!alive(key) && t > 0) fail(`ssh to ${SSH_HOST} ended without a tunnel URL${out.trim() ? `: ${out.trim().split('\n').at(-1).slice(0, 200)}` : ''}`);
      if (t >= urlWaitMs) fail(`${SSH_HOST} gave no tunnel URL in ${urlWaitMs / 1000}s`);
      await sleep(500);
    }
    const url = urlOf(key);
    watch(key);
    log(`secret link ${key}: opened ${url} via ${SSH_HOST} (pid ${child.pid})`);
    return { url, reused: false };
  }

  // Watch links still up from before a restart.
  try { for (const g of readdirSync(root)) if (alive(g)) watch(g); } catch {}

  return {
    open(key) {
      if (alive(key) && urlOf(key)) return Promise.resolve({ url: urlOf(key), reused: true });
      if (!opening.has(key)) opening.set(key, start(key).finally(() => opening.delete(key)));
      return opening.get(key);
    },
    close: (key) => close(key),
    isOpen: (key) => alive(key),
  };
}
