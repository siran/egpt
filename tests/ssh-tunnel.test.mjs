// ssh-tunnel.test.mjs — the secrets page's last-resort tunnel (src/tools/ssh-tunnel.mjs): localhost.run over the system ssh, a fake ssh child here.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { writeSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSshTunnel, sshArgs, urlFromOutput, SSH_HOST_KEY } from '../src/tools/ssh-tunnel.mjs';

let home;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'egpt-ssh-tunnel-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const BANNER = (url) => `\n=====\nWelcome to localhost.run!\n\nTo set up and manage custom domains go to https://admin.localhost.run/\nMore at https://localhost.run/docs/\n\n** your connection id is 1.2.3.4:5 **\n\n${url ? `abc.app.lhr.life tunneled with tls termination, ${url}\n` : ''}create an account ... see https://localhost.run/docs/forever-free/\n`;

function make({ output = BANNER('https://abc123.app.lhr.life'), dies = false, spawnError = null, ...opts } = {}) {
  const spawns = [], kills = [], procs = new Map();
  let pid = 900, ticks = [];
  const tunnel = createSshTunnel({
    egptHome: home, stateDir: 'secret-link', platform: 'linux', screens: { portsOf: () => ({ webPort: 41234 }), viewers: () => 0 },
    urlWaitMs: 1000, graceMs: 10_000, idleMs: 60_000, pollMs: 5_000,
    spawn: (bin, args, o) => {
      const p = ++pid;
      spawns.push({ bin, args, o });
      if (output) writeSync(o.stdio[1], output);
      if (!dies) procs.set(p, [bin]);
      return { pid: p, on(ev, fn) { if (ev === 'error' && spawnError) setTimeout(() => fn(spawnError), 10); }, unref() {} };
    },
    argvOf: (p) => procs.get(p) ?? [], kill: (p) => { kills.push(p); procs.delete(p); },
    setInterval: (fn) => { const t = { fn }; ticks.push(t); return t; }, clearInterval: (t) => { ticks = ticks.filter((x) => x !== t); },
    ...opts,
  });
  return { tunnel, spawns, kills, tick: () => ticks.forEach((t) => t.fn()) };
}

describe('the URL out of ssh\'s output', () => {
  it('finds the https lhr.life address in the banner, through colours, and ignores the other links', () => {
    expect(urlFromOutput(BANNER('https://abc123.app.lhr.life'))).toBe('https://abc123.app.lhr.life');
    expect(urlFromOutput(`x \u001b[1mhttps://Zed9.lhr.life\u001b[0m y`)).toBe('https://zed9.lhr.life');
    expect(urlFromOutput(BANNER(null))).toBeNull();   // admin.localhost.run and /docs links are not the tunnel
    expect(urlFromOutput('https://evil.example.org/x.lhr.life')).toBeNull();
    expect(urlFromOutput('http://abc.lhr.life')).toBeNull();
    expect(urlFromOutput('')).toBeNull();
  });
});

describe('the ssh command', () => {
  it('forwards the door\'s loopback port, pins the host key, offers no key, never asks', async () => {
    const { tunnel, spawns } = make();
    const r = await tunnel.open('secrets');
    expect(r).toEqual({ url: 'https://abc123.app.lhr.life', reused: false });
    const { bin, args, o } = spawns[0];
    expect(bin).toBe('ssh');
    expect(args.slice(-1)).toEqual(['nokey@localhost.run']);
    const has = (...a) => expect(args.join(' ')).toContain(a.join(' '));
    has('-R', '80:127.0.0.1:41234');
    for (const x of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'GlobalKnownHostsFile=none', 'HostKeyAlgorithms=ssh-ed25519', 'ServerAliveInterval=30', 'ExitOnForwardFailure=yes', 'ForwardAgent=no', 'ForwardX11=no', 'IdentitiesOnly=yes', 'IdentityFile=none']) has('-o', x);
    expect(args.join(' ')).not.toMatch(/StrictHostKeyChecking=(no|accept-new|off)|UserKnownHostsFile=\/dev\/null|-i /);
    const kh = join(home, 'state', 'secret-link', 'known_hosts').replace(/\\/g, '/');
    has('-o', `UserKnownHostsFile=${kh}`);
    expect(o.detached).toBe(true);
    expect(await readFile(join(home, 'state', 'secret-link', 'known_hosts'), 'utf8')).toBe(`localhost.run ${SSH_HOST_KEY}\n`);
    expect(SSH_HOST_KEY).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA/);
  });

  it('rewrites the known_hosts with the pinned key on each start, whatever it held', async () => {
    const { tunnel } = make();
    await tunnel.open('secrets');
    const f = join(home, 'state', 'secret-link', 'known_hosts');
    await (await import('node:fs/promises')).writeFile(f, 'localhost.run ssh-ed25519 AAAAattacker\n');
    tunnel.close('secrets');
    await tunnel.open('secrets');
    expect(await readFile(f, 'utf8')).toBe(`localhost.run ${SSH_HOST_KEY}\n`);
  });

  it('quotes a known_hosts path with spaces and uses the OpenSSH client by full path on Windows', async () => {
    expect(sshArgs({ port: 1, knownHosts: 'C:\\Users\\a b\\kh' }).join(' ')).toContain('UserKnownHostsFile="C:/Users/a b/kh"');
    const { tunnel, spawns } = make({ platform: 'win32', argvOf: () => ['ssh.exe'] });
    await tunnel.open('secrets');
    expect(spawns[0].bin).toBe('C:/Windows/System32/OpenSSH/ssh.exe');
  });
});

describe('lifecycle and failures', () => {
  it('asking again while open returns the same link; close kills ssh and removes its files', async () => {
    const { tunnel, spawns, kills } = make();
    await tunnel.open('secrets');
    expect(await tunnel.open('secrets')).toEqual({ url: 'https://abc123.app.lhr.life', reused: true });
    expect(spawns).toHaveLength(1);
    expect(tunnel.isOpen('secrets')).toBe(true);
    tunnel.close('secrets');
    expect(kills).toEqual([901]);
    expect(tunnel.isOpen('secrets')).toBe(false);
    expect(existsSync(join(home, 'state', 'secret-link', 'secrets', 'tunnel.pid'))).toBe(false);
  });

  it('closes itself after the idle time when nobody (no session) is behind it', async () => {
    const { tunnel, tick } = make();
    await tunnel.open('secrets');
    for (let i = 0; i < 13; i++) tick();
    expect(tunnel.isOpen('secrets')).toBe(false);
  });

  it('no URL in time: a clear error, ssh stopped, nothing left', async () => {
    const { tunnel, kills } = make({ output: BANNER(null), urlWaitMs: 600 });
    await expect(tunnel.open('secrets')).rejects.toThrow(/localhost\.run gave no tunnel URL in 0\.6s/);
    expect(kills).toHaveLength(1);
    expect(tunnel.isOpen('secrets')).toBe(false);
  });

  it('a changed host key fails closed with a clear message, and no tunnel', async () => {
    const logs = [];
    const { tunnel, kills } = make({ output: '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n', log: (m) => logs.push(m) });
    await expect(tunnel.open('secrets')).rejects.toThrow(/host key changed.*pinned/);
    expect(logs.some((m) => /host key changed/.test(m))).toBe(true);
    expect(kills).toHaveLength(1);
    expect(tunnel.isOpen('secrets')).toBe(false);
  });

  it('ssh that ends without a URL says why (its last line)', async () => {
    const { tunnel } = make({ output: 'nokey@localhost.run: Permission denied (publickey).\n', dies: true });
    await expect(tunnel.open('secrets')).rejects.toThrow(/ended without a tunnel URL: nokey@localhost\.run: Permission denied/);
  });

  it('no ssh client installed: said, not hung', async () => {
    const { tunnel } = make({ output: '', spawnError: Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }) });
    await expect(tunnel.open('secrets')).rejects.toThrow(/no OpenSSH client at ssh/);
  });
});
