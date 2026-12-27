// Which Beeper Desktop is on which port, and whose account it is. A node can run two Desktops
// (session 0 under a service, the GUI in session 1) that differ only by port, and boot order
// decides which gets 23373. A spine pointed at the wrong one raises no error; it just answers as
// the wrong person.
// Loopback is machine-wide, so a session-0 Desktop answers session 1 too. A token belongs to one
// install, so every configured token is tried on every port and a 401 tells installs apart.
//
//   node src/tools/beeper-whoami.mjs                       # who is logged in where (node x session)
//   node src/tools/beeper-whoami.mjs --ports               # every port and what holds it
//   node src/tools/beeper-whoami.mjs --host <ssh target>   # plus a node config does not name
//   node src/tools/beeper-whoami.mjs --detail [port...]    # the token x port matrix, plus extra ports
//   node src/tools/beeper-whoami.mjs --json                # the table's rows
//
// Read-only. The probe is plain fetch and boot.mjs imports this file, so nothing platform-specific
// loads at import time: only localOwners (Windows) names pids and sessions.
import { pathToFileURL } from 'node:url';
import { hostname, networkInterfaces } from 'node:os';
import { readConfigSync, beeperBlockOf } from './config-io.mjs';

const DEFAULT_PORTS = [23373, 23374, 23375 - 1];  // candidate Beeper ports
const TIMEOUT_MS = 6000;

// The connections in config.yaml: `beeper.<name>` with a token, `use` excluded. No base_url
// means the bridge default.
export function connectionsOf(cfg = {}) {
  const b = beeperBlockOf(cfg);
  if (!b || typeof b !== 'object') return [];
  // A connection may carry several `endpoints:`, each with its own token; flatten them all, or a
  // working token is never tried.
  const rows = [];
  for (const [name, v] of Object.entries(b)) {
    if (name === 'use' || name === 'auto_update' || !v || typeof v !== 'object') continue;
    const eps = Array.isArray(v.endpoints) && v.endpoints.length ? v.endpoints : null;
    const common = { account: v.account ?? null, ownerNode: v.owner_node ?? null, isUse: b.use === name };
    if (!eps) {
      rows.push({ name, baseUrl: v.base_url ?? 'http://127.0.0.1:23373', token: v.token ?? null, ...common });
      continue;
    }
    // Labelled by port to tell candidates of one connection apart.
    eps.forEach((e, i) => {
      const baseUrl = e?.base_url ?? 'http://127.0.0.1:23373';
      let tag = String(i);
      try { tag = new URL(baseUrl).port || String(i); } catch { /* keep the index */ }
      rows.push({ name: `${name}:${tag}`, baseUrl, token: e?.token ?? v.token ?? null, ...common });
    });
  }
  return rows;
}

// GET /v1/accounts. A 401 is a result: something serves there and this token is not its install's.
export async function probe(baseUrl, token, { timeoutMs = TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(new URL('/v1/accounts', baseUrl), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: ctl.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    const list = await res.json();
    const rows = Array.isArray(list) ? list : [];
    const matrix = rows.find((r) => r?.accountID === 'matrix') ?? rows[0] ?? null;
    return {
      ok: true,
      status: res.status,
      loginID: matrix?.loginID ?? null,
      email: matrix?.user?.email ?? null,
      networks: rows.map((r) => r?.network).filter(Boolean),
    };
  } catch (e) {
    return { ok: false, status: 0, error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? String(e)) };
  } finally { clearTimeout(t); }
}

// Who holds the socket: pid, Windows session, image name. Windows only and best-effort.
export async function localOwners(ports) {
  if (process.platform !== 'win32') return new Map();
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const ps = `Get-NetTCPConnection -State Listen -LocalPort ${ports.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"; '{0} {1} {2} {3}' -f $_.LocalPort,$_.OwningProcess,$p.SessionId,$p.Name }`;
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000 });
    const out = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/);
      if (m) out.set(Number(m[1]), { pid: Number(m[2]), session: Number(m[3]), image: m[4] });
    }
    return out;
  } catch { return new Map(); }
}

const portOf = (url) => { try { return Number(new URL(url).port) || (new URL(url).protocol === 'https:' ? 443 : 80); } catch { return null; } };

export async function report({ cfg = readConfigSync(), extraPorts = [], deps = {} } = {}) {
  const conns = connectionsOf(cfg);
  const ports = [...new Set([...conns.map((c) => portOf(c.baseUrl)), ...DEFAULT_PORTS, ...extraPorts].filter(Boolean))].sort((a, b) => a - b);
  const owners = await (deps.localOwners ?? localOwners)(ports);
  const p = deps.probe ?? probe;

  const lines = [];
  // `beeper.use` is optional (it overrides this node's default mouth), so print it only if set.
  const use = beeperBlockOf(cfg)?.use;
  lines.push(`node ${cfg.node_name ?? '?'}${use != null ? ` — beeper.use = ${use} (overrides the default MOUTH; the ear is decided without it)` : ''}`);
  lines.push('');
  for (const port of ports) {
    const o = owners.get(port);
    const where = o ? `pid ${o.pid}, SESSION ${o.session}, ${o.image}` : 'nothing listening (or not visible from here)';
    lines.push(`:${port}  ${where}`);
    if (!o && !conns.some((c) => portOf(c.baseUrl) === port)) continue;
    // The token answering 200 names the install.
    for (const c of conns) {
      const tag = `${c.name}${c.isUse ? ' (use)' : ''}${c.ownerNode ? ` owner_node=${c.ownerNode}` : ''}`;
      // Check for no token first: its 401 would read as "a different Desktop" when we never asked.
      if (!c.token) { lines.push(`        ${tag}: no token in config — cannot ask`); continue; }
      const r = await p(`http://127.0.0.1:${port}`, c.token);
      if (r.ok) lines.push(`        ${tag}: 200  ${r.loginID ?? '?'}  ${r.email ?? ''}  [${(r.networks ?? []).join(', ')}]`);
      // A 401 is evidence about this token only (it may also be revoked), hence "likely".
      else if (r.status === 401) lines.push(`        ${tag}: 401  refused — likely a different install (or this token is stale)`);
      else lines.push(`        ${tag}: ${r.status || '—'} ${r.error ?? ''}`);
    }
  }
  lines.push('');
  for (const c of conns) {
    const port = portOf(c.baseUrl);
    const o = owners.get(port);
    lines.push(`config beeper.${c.name} → ${c.baseUrl}${c.baseUrl.includes(':2337') ? '' : ' (bridge default)'}  account: ${c.account ?? '?'}${o ? `  → SESSION ${o.session}` : '  → nobody listening'}`);
  }
  return lines.join('\n');
}

// The port table, one line per port:  host | ip | node | port | S0/S1 | account | state
// Which account is primary or secondary is data from /v1/accounts; nothing is named after a
// person, machine or service.
const API_SCAN = { from: 23373, to: 23385 };  // Beeper takes the NEXT FREE port from 23373 up
const CDP_SCAN = { from: 9222, to: 9230 };    // the Chrome/Electron debugger — the number a driver is aimed at
// eGPT's Beeper services serve no debugger; a Beeper row here was started with one by hand.
// Must equal shell-port's SHELL_WS_PORT, and stay outside API_SCAN.
const DEFAULT_SHELL_PORT = 23475;
// What a WebSocket server answers to a plain GET: a spine console inside the API scan.
const WS_UPGRADE_REQUIRED = 426;
const SCAN_TIMEOUT_MS = 2500;                 // a scan is ~25 loopback ports; a black hole must not hold the table
const range = ({ from, to }) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// The spine console's port (config `shell.port`, else the default). Not imported from
// shell-port.mjs: that pulls node:child_process in at import, which boot.mjs must not.
export function shellPortOf(cfg) {
  const n = Number(cfg?.shell?.port);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_SHELL_PORT;
}

// Is anything holding this port? A raw TCP connect: the console answers nothing useful over HTTP.
export async function tcpListening(port, { host = '127.0.0.1', timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  const { connect } = await import('node:net');
  return new Promise((resolve) => {
    const sock = connect({ port, host });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// What is behind a CDP port: /json/version tells an Electron app (a driven Desktop) from a browser.
export async function cdpProbe(port, { timeoutMs = SCAN_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: ctl.signal });
    if (!res.ok) return { ok: false };
    const v = await res.json();
    const blob = `${v?.Browser ?? ''} ${v?.['User-Agent'] ?? ''}`;
    // Beeper first: an Electron user agent also says Chrome, so the looser tests must come last.
    const label = /beeper/i.test(blob) ? 'Beeper'
      : /electron/i.test(blob) ? 'Electron'
      : /chrom(e|ium)/i.test(blob) ? 'Chrome'
      : 'unknown';
    return { ok: true, label };
  } catch { return { ok: false }; }
  finally { clearTimeout(t); }
}

// Addresses a peer might reach this node on. Returns the list, since there is no one right
// answer. Host-only virtual switches are dropped; VPN/overlay addresses are kept, as they may be
// the only way in.
const HOST_ONLY_IFACE = /^(vethernet|virtualbox|vmware|hyper-v|docker|wsl|loopback|npcap)/i;
export function localAddresses(ifaces = networkInterfaces()) {
  const pick = (skipVirtual) => {
    const out = [];
    for (const [name, addrs] of Object.entries(ifaces ?? {})) {
      if (skipVirtual && HOST_ONLY_IFACE.test(name)) continue;
      for (const a of addrs ?? []) {
        if (!a || a.internal) continue;
        if (a.family !== 'IPv4' && a.family !== 4) continue;
        if (a.address.startsWith('169.254.')) continue;   // link-local: self-assigned, reaches nobody
        out.push(a.address);
      }
    }
    return [...new Set(out)];
  };
  const real = pick(true);
  return real.length ? real : pick(false);   // filtered everything away ⇒ better a virtual one than nothing
}

// The nodes in `egpt_nodes` (config.yaml), optional. Every entry not `type: self` is a peer,
// reached by `host`, which defaults to the map key and is never derived from `ip`. Two `self`
// entries are reported, not resolved.
export function nodesOf(cfg = {}) {
  const block = cfg?.egpt_nodes;
  if (!block || typeof block !== 'object') return { self: null, peers: [], notes: [] };
  const entries = Object.entries(block).filter(([, v]) => v && typeof v === 'object');
  const node = (key, v) => ({ key, host: v.host ?? key, name: v.name ?? null, ip: v.ip ?? null });
  const selves = entries.filter(([, v]) => v.type === 'self');
  const peers = entries.filter(([, v]) => v.type !== 'self').map(([k, v]) => node(k, v));
  const notes = [];
  if (selves.length > 1) {
    notes.push(`egpt_nodes: ${selves.map(([k]) => k).join(', ')} all say type: self - exactly ONE entry is this machine. None is used, so the local row stays auto-detected.`);
  }
  return { self: selves.length === 1 ? node(...selves[0]) : null, peers, notes };
}

// The first real address wins; '?' counts as none.
const firstAddr = (...candidates) => candidates.find((a) => a && a !== '?') ?? '?';

// A remote node is an opaque ssh target from egpt_nodes or --host; nothing is scanned or
// discovered. It runs this same tool with --json. Any failure reads as `unreachable`.
export const DEFAULT_REMOTE_PATH = 'src/egpt/src/tools/beeper-whoami.mjs';  // relative ⇒ resolved against the login home by both cmd.exe and sh

const sshIp = (stderr = '') => (stderr.match(/Connecting to \S+ \[([^\]]+)\] port/) ?? [])[1] ?? null;
const sshWhy = (stderr = '') => stderr.split(/\r?\n/).map((l) => l.trim())
  .find((l) => l && !/^(debug\d|OpenSSH_|Warning: Permanently)/.test(l)) ?? 'ssh failed';

export async function remoteProbe(host, { remotePath = DEFAULT_REMOTE_PATH, connectTimeoutSec = 6, timeoutMs = 20_000 } = {}) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  // -v so ssh prints the address it connected to (the ip column). BatchMode fails rather than
  // prompts; ConnectTimeout and `timeout` stop one asleep node from holding the table.
  const args = ['-v', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${connectTimeoutSec}`, host, 'node', remotePath, '--json'];
  try {
    const { stdout, stderr } = await run('ssh', args, { timeout: timeoutMs, maxBuffer: 4_000_000 });
    let rows = null;
    try { rows = JSON.parse(stdout); } catch { /* not our JSON — handled below */ }
    if (!Array.isArray(rows)) return { ok: false, ip: sshIp(stderr), error: `connected, but no --json from ${remotePath} (pass --remote-path)` };
    return { ok: true, ip: sshIp(stderr), rows };
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, noSsh: true };   // no ssh client here at all
    return { ok: false, ip: sshIp(e?.stderr ?? ''), error: sshWhy(e?.stderr ?? String(e?.message ?? e)) };
  }
}

// Another spine's console can sit inside the API scan (one machine may run several profiles, and
// nothing registers their ports). It is recognised by behaviour: a WebSocket server answers a
// plain GET with 426, which a Beeper API never does.
const consoleVerdict = () => ({ role: 'console', account: '-', state: 'listening' });

// One port's verdict, trying every token. "401 to every token we hold" and "we hold no token"
// must not be conflated.
async function apiState(port, conns, probeImpl) {
  const base = `http://127.0.0.1:${port}`;
  const tokened = conns.filter((c) => c.token);
  if (!tokened.length) {
    const r = await probeImpl(base, null, { timeoutMs: SCAN_TIMEOUT_MS });
    if (r.status === WS_UPGRADE_REQUIRED) return consoleVerdict();
    return r.status ? { account: '-', state: 'no token in config' } : { account: '-', state: 'not listening' };
  }
  const statuses = [];
  for (const c of tokened) {
    const r = await probeImpl(base, c.token, { timeoutMs: SCAN_TIMEOUT_MS });
    if (r.ok) return { account: r.loginID ?? r.email ?? '?', state: 'logged in' };
    // Not a refusal of our token: a different kind of server.
    if (r.status === WS_UPGRADE_REQUIRED) return consoleVerdict();
    if (!r.status) break;            // nothing answered — the other tokens would fail the same way
    statuses.push(r.status);
  }
  if (!statuses.length) return { account: '-', state: 'not listening' };
  // All 401 means "up, no token of ours works". Never word it as a login state: a signed-in
  // install whose token we lack looks the same as one with nobody signed in.
  if (statuses.every((s) => s === 401)) return { account: '-', state: 'up, no token of ours works' };
  return { account: '-', state: `listening (HTTP ${statuses[statuses.length - 1]})` };
}

// Row order: node, then session, then role (api before cdp), then port, so one install's rows sit
// together. Node order is as listed (local, egpt_nodes, --host), not alphabetical.
const ROLE_ORDER = ['api', 'cdp', 'console'];  // order matters; place a new role deliberately
const roleRank = (role) => { const i = ROLE_ORDER.indexOf(role); return i < 0 ? ROLE_ORDER.length : i; };
// Rows with no session or port sort last within their node.
const sessionRank = (s) => (/^S\d+$/.test(s ?? '') ? Number(String(s).slice(1)) : Infinity);
const portRank = (p) => (Number.isFinite(Number(p)) ? Number(p) : Infinity);
const byRow = (a, b) => (sessionRank(a.session) - sessionRank(b.session))
  || (roleRank(a.role) - roleRank(b.role))
  || (portRank(a.port) - portRank(b.port));

export async function topology({ cfg = readConfigSync(), hosts = [], extraPorts = [], remotePath, configPeers = true, deps = {} } = {}) {
  const conns = connectionsOf(cfg);
  const shellPort = shellPortOf(cfg);
  const { self, peers, notes: nodeNotes } = nodesOf(cfg);
  // Config peers, then any --host not already among them, deduplicated by ssh target.
  const targets = [];
  for (const t of [...(configPeers ? peers : []), ...hosts.map((h) => ({ key: h, host: h, name: null, ip: null }))]) {
    if (!targets.some((x) => x.host === t.host)) targets.push(t);
  }
  // A port named in config or on the command line gets a row even when dead. This profile's
  // console port is dropped from the API scan (others are recognised by their 426).
  const named = new Set([...conns.map((c) => portOf(c.baseUrl)), ...extraPorts].filter(Boolean));
  const apiPorts = [...new Set([...range(API_SCAN), ...named])].filter((p) => p !== shellPort).sort((a, b) => a - b);
  const cdpPorts = range(CDP_SCAN);

  const owners = await (deps.localOwners ?? localOwners)([...apiPorts, shellPort, ...cdpPorts]);
  const probeImpl = deps.probe ?? probe;
  const cdp = deps.cdpProbe ?? cdpProbe;
  const listening = deps.tcpListening ?? tcpListening;
  const addrs = (deps.localAddresses ?? localAddresses)();
  // A declared self name/ip wins over the interface list.
  const host = self?.name ?? (deps.hostname ?? hostname)();
  const node = cfg.node_name ?? '?';
  const ip = self?.ip ?? (addrs.length === 1 ? addrs[0] : '?');
  // Sessions are a Windows fact; elsewhere every row reads `-`.
  const sessionOf = (port) => { const o = owners.get(port); return o ? `S${o.session}` : '-'; };
  const here = { host, ip, node };

  // `api` is only the default role: apiState may rewrite it to `console`.
  const [apiRows, consoleRow, cdpFound] = await Promise.all([
    Promise.all(apiPorts.map(async (port) => ({ ...here, port, role: 'api', session: sessionOf(port), ...(await apiState(port, conns, probeImpl)) })))
      .then((rs) => rs.filter((r) => r.state !== 'not listening' || named.has(r.port))),
    listening(shellPort).then((up) => ({ ...here, port: shellPort, role: 'console', session: sessionOf(shellPort), account: '-', state: up ? 'listening' : 'not listening' })),
    Promise.all(cdpPorts.map(async (port) => {
      const r = await cdp(port);
      return r.ok ? { port, label: r.label } : null;
    })).then((rs) => rs.filter(Boolean)),
  ]);

  // Whose install is each CDP port? An install's API and debugger belong to one pid, so join the
  // cdp socket's pid to the api row that named the account. The pid is the evidence, not the
  // /json/version label. No api row for a pid means `-`; an api row without an account lends its
  // state verbatim. Console rows are not installs and are skipped.
  const isApi = (r) => r.role === 'api';
  const apiByPid = new Map();
  for (const r of apiRows) {
    const pid = owners.get(r.port)?.pid;
    // A silent port names no install.
    if (pid != null && isApi(r) && r.state !== 'not listening') apiByPid.set(pid, r);
  }
  const cdpRows = cdpFound.map(({ port, label }) => {
    const pid = owners.get(port)?.pid;
    const api = pid == null ? undefined : apiByPid.get(pid);
    return {
      ...here, port, role: 'cdp', session: sessionOf(port),
      account: api?.account ?? '-',
      state: api && api.account === '-' ? `listening (${label}, ${api.state})` : `listening (${label})`,
    };
  });

  // The reverse join: each api row carries its install's cdp port. Done on the node that measured
  // the pids, so nothing joins across nodes.
  const cdpByPid = new Map();
  for (const { port } of cdpFound) {
    const pid = owners.get(port)?.pid;
    if (pid != null && !cdpByPid.has(pid)) cdpByPid.set(pid, port);
  }
  for (const r of apiRows) {
    if (!isApi(r)) continue;   // the local console row carries no `cdp` either; a scanned one must match it
    const pid = owners.get(r.port)?.pid;
    r.cdp = pid != null && r.state !== 'not listening' ? cdpByPid.get(pid) ?? null : null;
  }

  const rows = [...apiRows, consoleRow, ...cdpRows].sort(byRow);

  // Notes are ASCII: a double-clicked console uses the OEM codepage.
  const notes = [...nodeNotes];
  // The ip column needs a note only when no self entry settles it.
  if (!self?.ip) {
    if (addrs.length > 1) notes.push(`${host}: several addresses (${addrs.join(', ')}) - none of them is THE one, so ip reads ?`);
    else if (!addrs.length) notes.push(`${host}: no non-internal IPv4 address found, so ip reads ?`);
  }

  // Concurrently: N asleep nodes cost one timeout.
  const remote = deps.remoteProbe ?? remoteProbe;
  const results = await Promise.all(targets.map(async (t) => [t, await remote(t.host, { remotePath })]));
  for (const [t, r] of results) {
    if (r?.noSsh) continue;   // no ssh client on this machine — skip remote silently, as asked
    // Notes keep the ssh target, which is what you would retype.
    const label = t.name ?? t.host;
    // Sorted again in case the remote runs an older build.
    if (r?.ok) { rows.push(...r.rows.map((row) => ({ ...row, host: label, ip: firstAddr(r.ip, row.ip, t.ip) })).sort(byRow)); continue; }
    rows.push({ host: label, ip: firstAddr(r?.ip, t.ip), node: '?', port: '-', role: '', session: '-', account: '-', state: 'unreachable' });
    if (r?.error) notes.push(`${t.host}: unreachable - ${r.error}`);
  }
  if (!targets.length) notes.push('remote nodes: list them in config.yaml under egpt_nodes (see config/config-schema.mjs), or name one with --host <ssh target> (repeatable). None is ever guessed - and none is ever discovered, because a node can be off-LAN.');

  return { rows, notes };
}

const COLUMNS = [
  ['host', (r) => r.host],
  ['ip', (r) => r.ip],
  ['node', (r) => r.node],
  // The role rides in the port cell (api, console, cdp), number right-aligned.
  ['port', (r, pw) => (r.role ? `${String(r.port).padStart(pw)} ${r.role}` : String(r.port))],
  ['S0/S1', (r) => r.session],
  ['account', (r) => r.account],
  ['state', (r) => r.state],
];

// Header, dashes, padded cells, notes. Both tables print through this.
function renderColumns(headers, rowCells, notes = []) {
  const cells = [headers, ...rowCells];
  const width = headers.map((_, i) => Math.max(...cells.map((c) => c[i].length)));
  const line = (c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(width[i]))).join('  ').trimEnd();
  const out = [line(cells[0]), width.map((n) => '-'.repeat(n)).join('  ')];
  for (const c of cells.slice(1)) out.push(line(c));
  if (notes.length) out.push('', ...notes);
  return out.join('\n');
}

export function renderTable(rows, notes = []) {
  const pw = Math.max(0, ...rows.map((r) => String(r.port).length));
  return renderColumns(COLUMNS.map(([h]) => h), rows.map((r) => COLUMNS.map(([, f]) => String(f(r, pw) ?? '-'))), notes);
}

// The default view: which account is signed in, per node and session, ports dropped. A
// projection of topology()'s rows with state strings verbatim. Only api rows (and unreachable
// nodes) make lines; two installs in one session print two lines.
const SUMMARY_COLUMNS = [
  // The egpt node name identifies a node; the host name is the fallback for one that gave none.
  ['node', (r) => r.node],
  ['session', (r) => r.session],
  ['account', (r) => r.account],
  ['state', (r) => r.state],
  ['cdp', (r) => r.cdp],
];

export function summarize(rows = []) {
  const out = [];
  for (const r of rows) {
    const node = r.node && r.node !== '?' ? r.node : r.host;
    // An unreachable node must still show.
    if (r.state === 'unreachable') out.push({ node, host: r.host, session: '-', account: '-', state: r.state, cdp: '-' });
    else if (r.role === 'api') out.push({ node, host: r.host, session: r.session, account: r.account, state: r.state, cdp: r.cdp == null ? '-' : String(r.cdp) });
  }
  return out;
}

export function renderSummary(rows, notes = []) {
  // Off Windows no session is named; keep the rows and add a note.
  const installs = rows.filter((r) => r.state !== 'unreachable');
  const said = installs.some((r) => /^S\d+$/.test(r.session));
  const n = installs.length && !said
    ? [...notes, 'session: the OS named none of these - only Windows can say which session owns a socket.']
    : notes;
  return renderColumns(SUMMARY_COLUMNS.map(([h]) => h), rows.map((r) => SUMMARY_COLUMNS.map(([, f]) => String(f(r) ?? '-'))), n);
}

// pathToFileURL: a hand-built file:/// string never matches on POSIX.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const hosts = [], extraPorts = [];
  let json = false, detail = false, ports = false, remotePath;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host') hosts.push(argv[++i]);
    else if (a === '--remote-path') remotePath = argv[++i];
    else if (a === '--json') json = true;
    else if (a === '--detail') detail = true;
    else if (a === '--ports') ports = true;
    else if (/^\d+$/.test(a)) extraPorts.push(Number(a));
  }
  if (detail) console.log(await report({ extraPorts }));
  else {
    // --json is what a remote node returns: full rows, and no fan-out to hosts or peers, so two
    // nodes listing each other cannot loop.
    const { rows, notes } = await topology({ hosts: json ? [] : hosts, configPeers: !json, extraPorts, remotePath });
    if (json) console.log(JSON.stringify(rows));
    else console.log(ports ? renderTable(rows, notes) : renderSummary(summarize(rows), notes));
  }
}
