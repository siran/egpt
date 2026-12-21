// tests/front-door.test.mjs — limbs.app.front_door (src/tools/front-door.mjs): a pinned Caddy fetched and checked, a
// generated Caddyfile, the process kept running with backoff and stopped with the spine. Hermetic: fake fetch, spawn,
// timers and pids; a temp EGPT_HOME.
import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { gzipSync, deflateRawSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CADDY_VERSION, CADDY_ASSETS, SYSTEM_CADDY, RESTART_MAX_MS, createFrontDoor, frontDoorOf, appPublicUrl, upstreamOf, caddyfileOf, fileFromArchive,
  caddyVersionOf,
} from '../src/tools/front-door.mjs';

const homes = [];
afterEach(() => { while (homes.length) rmSync(homes.pop(), { recursive: true, force: true }); });

const tarGz = (files) => {
  const parts = [];
  for (const [name, body] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h[156] = 0x30;
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
};
// Sizes only in the central directory (local header 0, as Go's writer leaves it), stored or deflated.
const zip = (files, deflate = true) => {
  const locals = [], centrals = [];
  let off = 0;
  for (const [name, body] of Object.entries(files)) {
    const n = Buffer.from(name), data = deflate ? deflateRawSync(body) : body;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(deflate ? 8 : 0, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(body.length, 24);
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data); centrals.push(ch, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
};
const sha512 = (b) => createHash('sha512').update(b).digest('hex');
const CADDY = Buffer.from('not really caddy');

// system: what `/usr/local/bin/caddy version` says (null: there is none).
function world({ platform = 'linux', arch = 'x64', archive = null, installed = true, port = 443, email = null, bin = null, system = null, dns = undefined } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'egpt-front-door-'));
  homes.push(home);
  const urls = [], spawns = [], kills = [], logs = [], timers = [], exits = [], asked = [];
  const procs = new Map();
  let pid = 700;
  const door = createFrontDoor({
    egptHome: home, domain: 'nu.example.org', port, email, bin, dns, upstream: '127.0.0.1:8710', platform, arch,
    log: (m) => logs.push(m),
    versionOf: async (exe) => { asked.push(exe); return exe === SYSTEM_CADDY ? system : null; },
    fetch: async (u) => { urls.push(u); return { ok: true, status: 200, arrayBuffer: async () => archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) }; },
    spawn: (bin, args, opts) => {
      const c = Object.assign(new EventEmitter(), { pid: ++pid, stdout: new EventEmitter(), stderr: new EventEmitter() });
      procs.set(c.pid, [bin, ...args]);
      spawns.push({ bin, args, c, env: opts?.env });
      return c;
    },
    argvOf: (p) => procs.get(p) ?? [],
    kill: (p) => { kills.push(p); procs.delete(p); },
    onExit: (fn) => exits.push(fn),
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  if (installed) { mkdirSync(join(home, 'bin'), { recursive: true }); writeFileSync(door.bin, CADDY); }
  const fire = (ms) => { const t = timers.find((x) => x.ms === ms); timers.splice(timers.indexOf(t), 1); return t.fn(); };
  return { home, door, urls, spawns, kills, logs, timers, exits, procs, fire, asked };
}

describe('limbs.app.front_door: the config', () => {
  it('frontDoorOf: absent is null; defaults port 443, no email, no bin; a wrong value is an error', () => {
    expect(frontDoorOf({ port: 8710 })).toBeNull();
    expect(frontDoorOf({ front_door: { caddy: { domain: ' NU.Example.org ' } } })).toEqual({ domain: 'nu.example.org', port: 443, email: null, bin: null });
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', port: 8443, email: 'ops@example.org', bin: '/opt/caddy/caddy' } } }))
      .toEqual({ domain: 'nu.example.org', port: 8443, email: 'ops@example.org', bin: '/opt/caddy/caddy' });
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', bin: 'caddy' } } }).error).toMatch(/bin "caddy" is not an absolute path/);
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', bin: true } } }).error).toMatch(/bin true is not an absolute path/);
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org {' } } }).error).toMatch(/is not a host name/);
    expect(frontDoorOf({ front_door: { caddy: {} } }).error).toMatch(/domain null is not a host name/);
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', port: '443' } } }).error).toMatch(/port "443" is not a port/);
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', email: 'x y@z' } } }).error).toMatch(/is not an address/);
  });

  it('appPublicUrl: public_url wins; else https://<domain>, with the port when it is not 443; else null', () => {
    expect(appPublicUrl({ public_url: 'https://kg.example:8443', front_door: { caddy: { domain: 'nu.example.org' } } })).toBe('https://kg.example:8443');
    expect(appPublicUrl({ front_door: { caddy: { domain: 'nu.example.org' } } })).toBe('https://nu.example.org');
    expect(appPublicUrl({ front_door: { caddy: { domain: 'nu.example.org', port: 8443 } } })).toBe('https://nu.example.org:8443');
    expect(appPublicUrl({ front_door: { caddy: { domain: 'bad domain' } } })).toBeNull();
    expect(appPublicUrl({ port: 1 })).toBeNull();
    expect(appPublicUrl(undefined)).toBeNull();
  });

  it('upstreamOf: the limb\'s bind, a wildcard on loopback, IPv6 in brackets', () => {
    expect(upstreamOf(undefined, 8710)).toBe('127.0.0.1:8710');
    expect(upstreamOf('0.0.0.0', 8710)).toBe('127.0.0.1:8710');
    expect(upstreamOf('::', 8710)).toBe('127.0.0.1:8710');
    expect(upstreamOf('10.0.0.5', 8710)).toBe('10.0.0.5:8710');
    expect(upstreamOf('::1', 8710)).toBe('[::1]:8710');
  });

  it('caddyfileOf: admin off, no :80 (no redirects, no http challenge), the port, 5 s to stop (open streams), storage, the limb behind the domain', () => {
    const f = caddyfileOf({ domain: 'nu.example.org', port: 443, upstream: '127.0.0.1:8710', storage: 'C:\\egpt home\\state\\caddy' });
    expect(f).toBe([
      '{', '\tadmin off', '\tpersist_config off', '\tauto_https disable_redirects', '\thttps_port 443', '\tgrace_period 5s',
      '\tstorage file_system "C:/egpt home/state/caddy"', '\tlog {', '\t\tformat console', '\t}', '}', '',
      'nu.example.org {', '\ttls {', '\t\tissuer acme {', '\t\t\tdisable_http_challenge', '\t\t}', '\t}', '\treverse_proxy 127.0.0.1:8710', '}', '',
    ].join('\n'));
    expect(caddyfileOf({ domain: 'nu.example.org', port: 8443, email: 'ops@example.org', upstream: 'u', storage: '/s' }))
      .toMatch(/https_port 8443\n[\s\S]*issuer acme \{\n\t\t\temail ops@example\.org\n\t\t\tdisable_http_challenge\n/);
  });

  it('download_domain: absent changes nothing; set adds a second block that serves only the APK path; a bad host is an error', () => {
    const base = { domain: 'nu.example.org', port: 443, upstream: '127.0.0.1:8710', storage: '/s' };
    expect(caddyfileOf({ ...base, downloadDomain: null })).toBe(caddyfileOf(base));
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org' } } })).not.toHaveProperty('downloadDomain');
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', download_domain: ' App.Example.org ' } } }).downloadDomain).toBe('app.example.org');
    expect(frontDoorOf({ front_door: { caddy: { domain: 'nu.example.org', download_domain: 'app.example.org {' } } }).error).toMatch(/download_domain .* is not a host name/);
    const f = caddyfileOf({ ...base, downloadDomain: 'app.example.org' });
    expect(f.startsWith(caddyfileOf(base))).toBe(true);
    expect(f.slice(caddyfileOf(base).length)).toBe('\n' + [
      'app.example.org {', '\ttls {', '\t\tissuer acme {', '\t\t\tdisable_http_challenge', '\t\t}', '\t}',
      '\thandle / {', '\t\tredir * /app/download?{query} 302', '\t}',
      '\thandle /stable {', '\t\tredir * /app/download?channel=stable 302', '\t}',
      '\thandle /app/download {', '\t\treverse_proxy 127.0.0.1:8710', '\t}',
      '\thandle {', '\t\trespond 404', '\t}', '}', '',
    ].join('\n'));
  });

  it('fileFromArchive: the named file of a .tar.gz or a .zip (deflated or stored); none is an error', () => {
    const files = { LICENSE: Buffer.from('license'), 'README.md': Buffer.alloc(700, 'r'), caddy: CADDY };
    expect(fileFromArchive(tarGz(files), 'caddy')).toEqual(CADDY);
    expect(fileFromArchive(zip({ ...files, 'caddy.exe': CADDY }), 'caddy.exe')).toEqual(CADDY);
    expect(fileFromArchive(zip({ 'caddy.exe': CADDY }, false), 'caddy.exe')).toEqual(CADDY);
    expect(() => fileFromArchive(tarGz({ LICENSE: Buffer.from('x') }), 'caddy')).toThrow('no caddy in the archive');
  });
});

describe('limbs.app.front_door: the pinned Caddy', () => {
  it('pins 2.11.9, one SHA-512 per platform from the release\'s checksums.txt', () => {
    expect(CADDY_VERSION).toBe('2.11.9');
    expect(CADDY_ASSETS['linux-x64']).toEqual({ file: 'caddy_2.11.9_linux_amd64.tar.gz', exe: 'caddy', sha512: '0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75' });
    expect(CADDY_ASSETS['linux-arm64']).toEqual({ file: 'caddy_2.11.9_linux_arm64.tar.gz', exe: 'caddy', sha512: '9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0' });
    expect(CADDY_ASSETS['darwin-x64']).toEqual({ file: 'caddy_2.11.9_mac_amd64.tar.gz', exe: 'caddy', sha512: 'c36155058098d916a2f3049be3ade6ccb0a1cb0cf3cb50ee8806ea67d5249e567cf053024a5a4d2d50df5ec338c84c52aae1dfb147dfc62cabe1574a36d39282' });
    expect(CADDY_ASSETS['darwin-arm64']).toEqual({ file: 'caddy_2.11.9_mac_arm64.tar.gz', exe: 'caddy', sha512: '166a8fdd183dc597ebe3a12d71e2e8eb313ab673ae8d3e286cb92bb0078d04233c23347543f7d7e8285b44136416e6718b0d106afe973de8ede4d81b6809c6bb' });
    expect(CADDY_ASSETS['win32-x64']).toEqual({ file: 'caddy_2.11.9_windows_amd64.zip', exe: 'caddy.exe', sha512: '98753d5d42650383d00619ac70917a217141f9e92314185bf6c1b8b439cfcfdf8393da0ebb4675c8cb3b23d29a19aabe99dc5aca64fa1bfc3a1ba22509b06871' });
  });

  for (const [platform, arch, archive] of [['linux', 'x64', tarGz({ LICENSE: Buffer.from('l'), caddy: CADDY })], ['darwin', 'x64', tarGz({ LICENSE: Buffer.from('l'), caddy: CADDY })], ['darwin', 'arm64', tarGz({ LICENSE: Buffer.from('l'), caddy: CADDY })], ['win32', 'x64', zip({ LICENSE: Buffer.from('l'), 'caddy.exe': CADDY })]]) {
    const key = `${platform}-${arch}`;
    it(`${key}: fetches the pinned asset, installs its ${CADDY_ASSETS[key].exe} only when the hash matches, runs it on the generated Caddyfile`, async () => {
      const saved = CADDY_ASSETS[key].sha512;
      CADDY_ASSETS[key].sha512 = sha512(archive);
      try {
        const w = world({ platform, arch, archive, installed: false });
        await w.door.start();
        expect(w.urls).toEqual([`https://github.com/caddyserver/caddy/releases/download/v2.11.9/${CADDY_ASSETS[key].file}`]);
        expect(w.door.bin).toBe(join(w.home, 'bin', platform === 'win32' ? 'caddy-2.11.9.exe' : 'caddy-2.11.9'));
        expect(readFileSync(w.door.bin)).toEqual(CADDY);
        expect(w.spawns.map((s) => [s.bin, s.args])).toEqual([[w.door.bin, ['run', '--config', join(w.home, 'state', 'Caddyfile'), '--adapter', 'caddyfile']]]);
        expect(readFileSync(w.door.caddyfile, 'utf8')).toBe(caddyfileOf({ domain: 'nu.example.org', port: 443, upstream: '127.0.0.1:8710', storage: join(w.home, 'state', 'caddy') }));
        expect(readFileSync(join(w.home, 'state', 'caddy', 'caddy.pid'), 'utf8')).toBe(String(w.spawns[0].c.pid));
        expect(w.door.isRunning()).toBe(true);
      } finally { CADDY_ASSETS[key].sha512 = saved; }
    });
  }

  it('a download that is not the pinned hash installs nothing, runs nothing, and is tried again with backoff', async () => {
    const w = world({ archive: tarGz({ caddy: CADDY }), installed: false });
    await w.door.start();
    expect(existsSync(w.door.bin)).toBe(false);
    expect(w.spawns).toEqual([]);
    expect(w.logs.at(-1)).toMatch(/^not installed: caddy_2\.11\.9_linux_amd64\.tar\.gz: SHA-512 [0-9a-f]+ is not the pinned 0e8554[0-9a-f]+; not installed; again in 1s$/);
    expect(w.timers.map((t) => t.ms)).toEqual([1000]);
  });

  it('a platform with no release is said, not guessed', async () => {
    const w = world({ platform: 'freebsd', arch: 'x64', installed: false });
    await w.door.start();
    expect(w.urls).toEqual([]);
    expect(w.logs.at(-1)).toMatch(/^not installed: no Caddy release for freebsd-x64 \(linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64\): put one at .*caddy-2\.11\.9; again in 1s$/);
  });
});

describe('limbs.app.front_door: which Caddy runs', () => {
  it('the image\'s /usr/local/bin/caddy at the pinned version wins over a fetched one, and fetches nothing', async () => {
    const w = world({ system: 'v2.11.9', installed: true });
    await w.door.start();
    expect(w.asked).toEqual([SYSTEM_CADDY]);
    expect(w.urls).toEqual([]);
    expect(w.spawns.map((s) => s.bin)).toEqual([SYSTEM_CADDY]);
    expect(w.logs.at(-1)).toBe(`running ${SYSTEM_CADDY}: https://nu.example.org → 127.0.0.1:8710 (pid ${w.spawns[0].c.pid})`);
  });

  it('another version there is said and not used: the pinned one runs (fetched when missing)', async () => {
    const w = world({ system: 'v2.10.0' });
    await w.door.start();
    expect(w.logs[0]).toBe(`${SYSTEM_CADDY} is v2.10.0, not v2.11.9: not used`);
    expect(w.spawns.map((s) => s.bin)).toEqual([w.door.bin]);
  });

  it('none there (or not runnable): the pinned one, silently, as before', async () => {
    const w = world();
    await w.door.start();
    expect(w.asked).toEqual([SYSTEM_CADDY]);
    expect(w.spawns.map((s) => s.bin)).toEqual([w.door.bin]);
    expect(w.logs).toHaveLength(1);
  });

  it('front_door.caddy.bin is run as given: no version asked, nothing fetched', async () => {
    const w = world({ bin: '/opt/caddy/caddy', system: 'v2.11.9', installed: false });
    await w.door.start();
    expect(w.asked).toEqual([]);
    expect(w.urls).toEqual([]);
    expect(w.spawns.map((s) => s.bin)).toEqual(['/opt/caddy/caddy']);
  });

  it('caddyVersionOf: a binary that does not run is null', async () => {
    expect(await caddyVersionOf(join(tmpdir(), 'egpt-no-such-caddy'))).toBeNull();
  });

  it('docker/Dockerfile installs the same version and linux-x64 SHA-512 at /usr/local/bin/caddy, allowed to bind below 1024', () => {
    const f = readFileSync(new URL('../docker/Dockerfile', import.meta.url), 'utf8');
    expect(f).toContain(`ARG CADDY_VERSION=${CADDY_VERSION}\n`);
    expect(f).toContain(`ARG CADDY_SHA512=${CADDY_ASSETS['linux-x64'].sha512}\n`);
    expect(f).toContain('caddy_${CADDY_VERSION}_linux_amd64.tar.gz');
    expect(f).toContain(`install -o root -g root -m 755 caddy ${SYSTEM_CADDY}`);
    expect(f).toContain(`setcap cap_net_bind_service=+ep ${SYSTEM_CADDY}`);
  });
});

describe('limbs.app.front_door: the process', () => {
  it('an exit restarts it after 1s, 2s, 4s … capped at 5 min; a minute up resets the backoff', async () => {
    const w = world();
    await w.door.start();
    const delays = [];
    for (let i = 0; i < 12; i++) {
      w.spawns.at(-1).c.emit('exit', 1, null);
      expect(w.door.isRunning()).toBe(false);
      delays.push(w.timers.find((t) => t.ms !== 60_000).ms);
      await w.fire(delays.at(-1));
    }
    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300].map((s) => s * 1000));
    expect(RESTART_MAX_MS).toBe(300_000);
    expect(w.spawns).toHaveLength(13);
    w.fire(60_000);
    w.spawns.at(-1).c.emit('exit', null, 'SIGKILL');
    expect(w.logs.at(-1)).toBe('exited (SIGKILL); again in 1s');
  });

  it('a spawn error is retried like an exit, once even when both arrive', async () => {
    const w = world();
    await w.door.start();
    w.spawns[0].c.emit('error', new Error('spawn EACCES'));
    w.spawns[0].c.emit('exit', -2, null);
    expect(w.timers.map((t) => t.ms)).toEqual([1000]);
    expect(w.logs.at(-1)).toMatch(/^could not run .*caddy-2\.11\.9: spawn EACCES; again in 1s$/);
  });

  it('stop: kills it, its exit then restarts nothing, the pid file goes; the process exit is hooked to it', async () => {
    const w = world();
    await w.door.start();
    expect(w.exits).toEqual([w.door.stop]);
    const { c } = w.spawns[0];
    w.door.stop();
    expect(w.kills).toEqual([c.pid]);
    c.emit('exit', null, 'SIGTERM');
    expect(w.timers).toEqual([]);
    expect(existsSync(join(w.home, 'state', 'caddy', 'caddy.pid'))).toBe(false);
    w.exits[0]();
    expect(w.kills).toEqual([c.pid]);
  });

  it('a caddy a previous spine left running (its pid file) is stopped before the new one starts; another process on that pid is not', async () => {
    const a = world();
    mkdirSync(join(a.home, 'state', 'caddy'), { recursive: true });
    writeFileSync(join(a.home, 'state', 'caddy', 'caddy.pid'), '4242');
    a.procs.set(4242, ['/home/egpt/.egpt/bin/caddy-2.11.9', 'run']);
    await a.door.start();
    expect(a.kills).toEqual([4242]);
    expect(a.logs[0]).toBe('stopped the caddy (pid 4242) a previous spine left running');
    expect(a.spawns).toHaveLength(1);

    const b = world();
    mkdirSync(join(b.home, 'state', 'caddy'), { recursive: true });
    writeFileSync(join(b.home, 'state', 'caddy', 'caddy.pid'), '4242');
    b.procs.set(4242, ['/usr/bin/node', 'egpt-spine.mjs']);
    await b.door.start();
    expect(b.kills).toEqual([]);
  });

  it('its lines reach the log without colours or its timestamp; a refused bind adds, once, how to allow the port', async () => {
    const w = world();
    await w.door.start();
    const { c } = w.spawns[0];
    c.stderr.emit('data', Buffer.from('2026/12/02 21:48:42.449\t\x1b[34mINFO\x1b[0m\tusing config from file\n\nERROR\tloading new config: http app module: start: listening on :443: listen tcp :443: bind: permission denied\n'));
    c.stderr.emit('data', Buffer.from('listen tcp :443: bind: permission denied\n'));
    expect(w.logs.slice(1)).toEqual([
      'INFO using config from file',
      'ERROR loading new config: http app module: start: listening on :443: listen tcp :443: bind: permission denied',
      'this user may not listen on port 443: on Linux allow it (CAP_NET_BIND_SERVICE, or sysctl net.ipv4.ip_unprivileged_port_start=443)',
      'listen tcp :443: bind: permission denied',
    ]);
  });
});

const ROUTE53 = { route53: { hosted_zone_id: 'ZEXAMPLE0000000000000' } };
describe('limbs.app.front_door: DNS-01 through Route 53', () => {
  const cfg = (c) => frontDoorOf({ front_door: { caddy: { domain: 'her.example.org', ...c } } });
  it('frontDoorOf: dns route53 with a hosted zone and a bin is parsed', () => {
    expect(cfg({ port: 9443, bin: '/opt/caddy-route53', dns: ROUTE53 })).toEqual({ domain: 'her.example.org', port: 9443, email: null, bin: '/opt/caddy-route53', dns: ROUTE53 });
  });
  it('frontDoorOf: dns without bin, another provider, a bad hosted zone are errors', () => {
    expect(cfg({ dns: ROUTE53 }).error).toMatch(/dns needs bin.*Caddy built with the route53 module/);
    expect(cfg({ bin: '/opt/c', dns: { cloudflare: { api_token: 'x' } } }).error).toMatch(/dns provider "cloudflare" is not supported \(route53\)/);
    expect(cfg({ bin: '/opt/c', dns: {} }).error).toMatch(/dns/);
    for (const id of [undefined, '', 'z1', 'Z1 2', 'Z'.repeat(33), 5]) {
      expect(cfg({ bin: '/opt/c', dns: { route53: { hosted_zone_id: id } } }).error).toMatch(/hosted_zone_id/);
    }
  });
  it('caddyfileOf: dns adds the route53 block and disables both challenges; without dns it is the same bytes as before', () => {
    const f = caddyfileOf({ domain: 'her.example.org', port: 9443, upstream: 'u', storage: '/s', dns: ROUTE53 });
    expect(f).toContain('\t\tissuer acme {\n\t\t\tdisable_http_challenge\n\t\t\tdisable_tlsalpn_challenge\n\t\t\tdns route53 {\n\t\t\t\thosted_zone_id ZEXAMPLE0000000000000\n\t\t\t}\n\t\t}\n');
    expect(caddyfileOf({ domain: 'her.example.org', port: 9443, upstream: 'u', storage: '/s' })).toBe([
      '{', '\tadmin off', '\tpersist_config off', '\tauto_https disable_redirects', '\thttps_port 9443', '\tgrace_period 5s',
      '\tstorage file_system "/s"', '\tlog {', '\t\tformat console', '\t}', '}', '',
      'her.example.org {', '\ttls {', '\t\tissuer acme {', '\t\t\tdisable_http_challenge', '\t\t}', '\t}', '\treverse_proxy u', '}', '',
    ].join('\n'));
  });
  it('the AWS key file goes to the Caddy child only when dns is set; never into the Caddyfile or the log', async () => {
    const w = world({ bin: '/opt/caddy-route53', dns: ROUTE53 });
    const creds = join(w.home, 'secrets', 'route53-acme.credentials');
    mkdirSync(join(w.home, 'secrets'), { recursive: true }); writeFileSync(creds, '[default]\naws_secret_access_key = SECRETVALUE\n');
    const before = process.env.AWS_ACCESS_KEY_ID;
    process.env.AWS_ACCESS_KEY_ID = 'THESPINES';
    try { await w.door.start(); } finally { if (before === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = before; }
    expect(w.spawns[0].env.AWS_ACCESS_KEY_ID).toBeUndefined();   // the spine's own AWS variables would win over the file
    expect(w.spawns[0].env.PATH ?? w.spawns[0].env.Path).toBeTruthy();
    expect(w.spawns[0].env.AWS_SHARED_CREDENTIALS_FILE).toBe(creds);
    expect(w.spawns[0].env.AWS_EC2_METADATA_DISABLED).toBe('true');   // the key alone, never the server's role
    expect(w.spawns[0].env.AWS_REGION).toBe('us-east-1');
    expect(readFileSync(w.door.caddyfile, 'utf8')).not.toContain(creds);
    expect(w.logs.join('\n')).not.toMatch(/SECRETVALUE|route53-acme/);
    const plain = world();
    await plain.door.start();
    expect(plain.spawns[0].env?.AWS_SHARED_CREDENTIALS_FILE).toBeUndefined();
  });
  it('a missing credentials file: no spawn, one line naming the expected path', async () => {
    const w = world({ bin: '/opt/caddy-route53', dns: ROUTE53 });
    await w.door.start();
    expect(w.spawns).toEqual([]);
    expect(w.logs.some((l) => l.includes(join(w.home, 'secrets', 'route53-acme.credentials')))).toBe(true);
  });
});
