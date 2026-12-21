// src/tools/front-door.mjs — limbs.app.front_door: the app limb's HTTPS door, a Caddy the spine installs, configures and
// keeps running. { caddy: { domain, port: 443, email: null, bin: null, download_domain: null } }:
//   - bin, else SYSTEM_CADDY when it runs and is CADDY_VERSION (the image's, allowed to bind 443), else a pinned
//     official release (CADDY_ASSETS: SHA-512 from the release's checksums.txt) into EGPT_HOME/bin;
//   - a generated EGPT_HOME/state/Caddyfile: reverse_proxy to the limb, admin off, storage EGPT_HOME/state/caddy; download_domain: a second
//     host that serves only / → /app/download (the APK; /stable its stable one) and 404s the rest;
//   - certificates by ACME TLS-ALPN-01 on that port alone (no :80, no DNS credentials): it must be the internet's 443;
//     or, with dns.route53 (bin must be a Caddy built with that module), DNS-01 in Route 53 so the port may be any, with
//     secrets/<node>/route53-acme.credentials (AWS shared-credentials format) passed to the Caddy child's env alone;
//   - restarted with backoff while the spine runs, stopped with it. Its pid is kept in state/caddy/caddy.pid, so one a
//     killed spine left holding the port is stopped by the next spine before it starts its own.
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { mkdirSync, writeFileSync, renameSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, basename, dirname, isAbsolute } from 'node:path';
import { procArgv } from './screen-tunnel.mjs';
import { secretPath } from '../secrets.mjs';

// Bump the version and every hash together, from https://github.com/caddyserver/caddy/releases (caddy_<v>_checksums.txt).
export const CADDY_VERSION = '2.11.9';
export const CADDY_ASSETS = {
  'linux-x64': { file: `caddy_${CADDY_VERSION}_linux_amd64.tar.gz`, exe: 'caddy', sha512: '0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75' },
  'linux-arm64': { file: `caddy_${CADDY_VERSION}_linux_arm64.tar.gz`, exe: 'caddy', sha512: '9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0' },
  'darwin-x64': { file: `caddy_${CADDY_VERSION}_mac_amd64.tar.gz`, exe: 'caddy', sha512: 'c36155058098d916a2f3049be3ade6ccb0a1cb0cf3cb50ee8806ea67d5249e567cf053024a5a4d2d50df5ec338c84c52aae1dfb147dfc62cabe1574a36d39282' },
  'darwin-arm64': { file: `caddy_${CADDY_VERSION}_mac_arm64.tar.gz`, exe: 'caddy', sha512: '166a8fdd183dc597ebe3a12d71e2e8eb313ab673ae8d3e286cb92bb0078d04233c23347543f7d7e8285b44136416e6718b0d106afe973de8ede4d81b6809c6bb' },
  'win32-x64': { file: `caddy_${CADDY_VERSION}_windows_amd64.zip`, exe: 'caddy.exe', sha512: '98753d5d42650383d00619ac70917a217141f9e92314185bf6c1b8b439cfcfdf8393da0ebb4675c8cb3b23d29a19aabe99dc5aca64fa1bfc3a1ba22509b06871' },
};
export const SYSTEM_CADDY = '/usr/local/bin/caddy';   // docker/Dockerfile: root-owned, cap_net_bind_service
export const RESTART_MIN_MS = 1_000;
export const RESTART_MAX_MS = 300_000;
const STABLE_MS = 60_000;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[^\s@{}"]+@[^\s@{}"]+$/;
const ZONE_RE = /^[A-Z0-9]{1,32}$/;
const CREDENTIALS = 'route53-acme.credentials';   // secrets/<node>/: the AWS shared-credentials file, handed to the Caddy child alone

// limbs.app.front_door.caddy → { domain, port, email, bin[, dns][, downloadDomain] }, { error } when a value is wrong, null when absent.
export function frontDoorOf(app) {
  const c = app?.front_door?.caddy;
  if (!c || typeof c !== 'object') return null;
  const domain = String(c.domain ?? '').trim().toLowerCase(), port = c.port ?? 443, email = c.email ?? null, bin = c.bin ?? null;
  if (!DOMAIN_RE.test(domain)) return { error: `domain ${JSON.stringify(c.domain ?? null)} is not a host name` };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: `port ${JSON.stringify(port)} is not a port` };
  if (email !== null && !EMAIL_RE.test(String(email))) return { error: `email ${JSON.stringify(email)} is not an address` };
  if (bin !== null && !(typeof bin === 'string' && isAbsolute(bin))) return { error: `bin ${JSON.stringify(bin)} is not an absolute path` };
  const dl = c.download_domain == null ? null : String(c.download_domain).trim().toLowerCase();
  if (dl !== null && !DOMAIN_RE.test(dl)) return { error: `download_domain ${JSON.stringify(c.download_domain)} is not a host name` };
  const extra = dl === null ? {} : { downloadDomain: dl };
  if (c.dns == null) return { domain, port, email, bin, ...extra };
  const dns = c.dns;
  const providers = typeof dns === 'object' ? Object.keys(dns) : [];
  if (providers.length !== 1 || providers[0] !== 'route53') return { error: `dns provider ${JSON.stringify(providers.join(', ') || null)} is not supported (route53)` };
  const zone = dns.route53?.hosted_zone_id;
  if (typeof zone !== 'string' || !ZONE_RE.test(zone)) return { error: `dns.route53.hosted_zone_id ${JSON.stringify(zone ?? null)} is not a hosted zone id` };
  if (bin === null) return { error: 'dns needs bin: the official Caddy has no DNS modules, set bin to a Caddy built with the route53 module' };
  return { domain, port, email, bin, dns: { route53: { hosted_zone_id: zone } }, ...extra };
}

// `<exe> version`'s first word (v2.11.9), or null when it does not run.
export const caddyVersionOf = (exe) => new Promise((done) => execFile(exe, ['version'], { timeout: 10_000, windowsHide: true },
  (e, out) => done(e ? null : String(out).trim().split(/\s+/)[0] || null)));

// limbs.app.public_url, else https://<front door domain>[:port].
export function appPublicUrl(app) {
  if (app?.public_url) return app.public_url;
  const d = frontDoorOf(app);
  return d && !d.error ? `https://${d.domain}${d.port === 443 ? '' : `:${d.port}`}` : null;
}

// The limb's address as Caddy dials it: a wildcard bind is reached on loopback.
export function upstreamOf(bind, port) {
  const host = !bind || bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : String(bind);
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

// The Caddy child's env with dns.route53: that key file alone. Any other AWS variable of the spine's would win over the file, so none is passed.
const route53Env = (env, credentials) => ({
  ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^AWS_/i.test(k))),
  AWS_SHARED_CREDENTIALS_FILE: credentials, AWS_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true',
});
const quoted = (p) => `"${String(p).replace(/\\/g, '/')}"`;
export function caddyfileOf({ domain, port = 443, email = null, upstream, storage, dns = null, downloadDomain = null }) {
  const tls = [
    '\ttls {',
    '\t\tissuer acme {',
    ...(email ? [`\t\t\temail ${email}`] : []),
    '\t\t\tdisable_http_challenge',
    ...(dns ? ['\t\t\tdisable_tlsalpn_challenge', '\t\t\tdns route53 {', `\t\t\t\thosted_zone_id ${dns.route53.hosted_zone_id}`, '\t\t\t}'] : []),
    '\t\t}',
    '\t}',
  ];
  return [
    '{',
    '\tadmin off',
    '\tpersist_config off',
    '\tauto_https disable_redirects',
    `\thttps_port ${port}`,
    '\tgrace_period 5s',
    `\tstorage file_system ${quoted(storage)}`,
    '\tlog {',
    '\t\tformat console',
    '\t}',
    '}',
    '',
    `${domain} {`,
    ...tls,
    `\treverse_proxy ${upstream}`,
    '}',
    '',
    ...(downloadDomain ? [
      `${downloadDomain} {`, ...tls,   // only the APK: / redirects to it, any other path 404s
      '\thandle / {', '\t\tredir * /app/download?{query} 302', '\t}',
      '\thandle /stable {', '\t\tredir * /app/download?channel=stable 302', '\t}',
      '\thandle /app/download {', `\t\treverse_proxy ${upstream}`, '\t}',
      '\thandle {', '\t\trespond 404', '\t}',
      '}', '',
    ] : []),
  ].join('\n');
}

// The file named `name` in a .tar.gz (ustar) or a .zip (central directory; stored or deflated).
export function fileFromArchive(archive, name) {
  if (archive[0] === 0x1f && archive[1] === 0x8b) {
    const tar = gunzipSync(archive);
    for (let off = 0; off + 512 <= tar.length && tar[off]; ) {
      const field = (at, len) => tar.toString('utf8', off + at, off + at + len).replace(/\0[\s\S]*$/, '');
      const size = parseInt(field(124, 12).trim(), 8) || 0;
      if (basename(field(0, 100)) === name && '0\0'.includes(String.fromCharCode(tar[off + 156]))) return tar.subarray(off + 512, off + 512 + size);
      off += 512 + Math.ceil(size / 512) * 512;
    }
  } else {
    const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    for (let i = 0, off = end < 0 ? 0 : archive.readUInt32LE(end + 16); end >= 0 && i < archive.readUInt16LE(end + 10); i++) {
      const nameLen = archive.readUInt16LE(off + 28);
      if (basename(archive.toString('utf8', off + 46, off + 46 + nameLen)) === name) {
        const local = archive.readUInt32LE(off + 42);
        const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
        const data = archive.subarray(start, start + archive.readUInt32LE(off + 20));
        return archive.readUInt16LE(off + 10) === 8 ? inflateRawSync(data) : data;
      }
      off += 46 + nameLen + archive.readUInt16LE(off + 30) + archive.readUInt16LE(off + 32);
    }
  }
  throw new Error(`no ${name} in the archive`);
}

/**
 * @param {object} o  egptHome; domain, port, email, bin, dns (frontDoorOf); upstream (upstreamOf); log(line)
 * Seams (tests): spawn, fetch, versionOf(exe), platform, arch, argvOf(pid), kill(pid), onExit(fn), setTimeout/clearTimeout.
 */
export function createFrontDoor({
  egptHome, domain, port = 443, email = null, bin: configured = null, dns = null, downloadDomain = null, upstream, log = () => {},
  spawn = nodeSpawn, fetch = globalThis.fetch, versionOf = caddyVersionOf, platform = process.platform, arch = process.arch,
  argvOf = procArgv, kill = (pid) => process.kill(pid), onExit = (fn) => process.once('exit', fn),
  setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout,
}) {
  const asset = CADDY_ASSETS[`${platform}-${arch}`] ?? null;
  const bin = join(egptHome, 'bin', `caddy-${CADDY_VERSION}${platform === 'win32' ? '.exe' : ''}`);
  const storage = join(egptHome, 'state', 'caddy');
  const caddyfile = join(egptHome, 'state', 'Caddyfile');
  const pidFile = join(storage, 'caddy.pid');
  let child = null, stopped = false, backoff = RESTART_MIN_MS, retry = null, stable = null, saidBind = false;

  async function install() {
    if (configured) return configured;
    const v = await versionOf(SYSTEM_CADDY);
    if (v === `v${CADDY_VERSION}`) return SYSTEM_CADDY;
    if (v) log(`${SYSTEM_CADDY} is ${v}, not v${CADDY_VERSION}: not used`);
    if (existsSync(bin)) return bin;
    if (!asset) throw new Error(`no Caddy release for ${platform}-${arch} (${Object.keys(CADDY_ASSETS).join(', ')}): put one at ${bin}`);
    log(`fetching Caddy ${CADDY_VERSION} (${asset.file}) into ${bin}`);
    const r = await fetch(`https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/${asset.file}`);
    if (!r.ok) throw new Error(`could not fetch ${asset.file} (${r.status})`);
    const archive = Buffer.from(await r.arrayBuffer());
    const sha = createHash('sha512').update(archive).digest('hex');
    if (sha !== asset.sha512) throw new Error(`${asset.file}: SHA-512 ${sha} is not the pinned ${asset.sha512}; not installed`);
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(`${bin}.tmp`, fileFromArchive(archive, asset.exe), { mode: 0o755 });
    renameSync(`${bin}.tmp`, bin);
    return bin;
  }

  function reapStale() {
    let pid = null;
    try { pid = Number(readFileSync(pidFile, 'utf8')) || null; } catch {}
    if (pid && argvOf(pid).some((a) => basename(a).startsWith('caddy'))) {
      try { kill(pid); log(`stopped the caddy (pid ${pid}) a previous spine left running`); } catch (e) { log(`could not stop the old caddy pid ${pid}: ${e?.message ?? e}`); }
    }
    rmSync(pidFile, { force: true });
  }

  function again(why) {
    if (stopped) return;
    log(`${why}; again in ${Math.round(backoff / 1000)}s`);
    retry = later(attempt, backoff);
    backoff = Math.min(backoff * 2, RESTART_MAX_MS);
  }

  // Caddy's console lines without its colours and timestamp (the node log stamps its own).
  function said(chunk) {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d(\.\d+)?\s+/, '').replace(/\t/g, ' ').trim();
      if (!line) continue;
      log(line.slice(0, 400));
      if (!saidBind && /bind: permission denied/.test(line)) {
        saidBind = true;
        log(`this user may not listen on port ${port}: on Linux allow it (CAP_NET_BIND_SERVICE, or sysctl net.ipv4.ip_unprivileged_port_start=${port})`);
      }
    }
  }

  async function attempt() {
    retry = null;
    if (stopped) return;
    let exe;
    try { exe = await install(); } catch (e) { again(`not installed: ${e?.message ?? e}`); return; }
    if (stopped) return;
    const credentials = secretPath(egptHome, CREDENTIALS);
    if (dns && !existsSync(credentials)) { again(`dns route53: the AWS credentials file ${credentials} is missing; not started`); return; }
    const c = spawn(exe, ['run', '--config', caddyfile, '--adapter', 'caddyfile'], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(dns ? { env: route53Env(process.env, credentials) } : {}),
    });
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
    log(`running ${exe}: https://${domain}${port === 443 ? '' : `:${port}`} → ${upstream} (pid ${c.pid})`);
    stable = later(() => { if (child === c) backoff = RESTART_MIN_MS; }, STABLE_MS);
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
    bin, caddyfile,
    async start() {
      mkdirSync(storage, { recursive: true });
      writeFileSync(caddyfile, caddyfileOf({ domain, port, email, upstream, storage, dns, downloadDomain }));
      reapStale();
      onExit(stop);
      return attempt();
    },
    stop,
    isRunning: () => !!child,
  };
}
