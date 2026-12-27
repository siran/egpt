// A screen per browser group on a container node. `:99` (both Beepers) is the operator's; each
// group's Chrome opens on its own Xvfb from `:100`, with its own x11vnc (localhost) and
// websockify/noVNC, so its link shows that browser only. A group keeps its display number
// (state/browser-screens.json) and its ports follow it (:100 -> 5901/6081).
//
// Processes are detached with their pids saved, so a spine restart leaves them running; a pid is
// trusted only while /proc shows that program on that display or port. A screen stays until
// /browser close.
//
// x11vnc re-reads `-passwdfile read:<file>` per client, so each tunnel gets fresh passwords
// without a restart and none appear on a command line. VNC uses only 8 characters.
//
// Without Xvfb, x11vnc, websockify and noVNC (or on Windows) `available()` is false and Chrome
// opens as a normal window.
import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, openSync, closeSync } from 'node:fs';
import { join, delimiter, basename } from 'node:path';
import { randomBytes } from 'node:crypto';

export const FIRST_DISPLAY = 100;
const NOVNC_DIR = '/usr/share/novnc';
const SCREEN = '1440x900x24';   // the size :99 runs at (docker/entrypoint.sh)
const VIEWONLY = '__BEGIN_VIEWONLY__';
const START_WAIT_MS = 10_000;

export const portsOf = (display) => ({ rfbPort: 5900 + display - 99, webPort: 6080 + display - 99 });

// A group keeps its number; a new one takes the lowest free from :100.
export function allocateDisplay(screens, group) {
  if (Number.isInteger(screens[group]?.display)) return screens[group].display;
  const used = new Set(Object.values(screens).map((s) => s?.display));
  let n = FIRST_DISPLAY;
  while (used.has(n)) n++;
  return n;
}

// /proc/net/tcp{,6} rows, ports in hex; state 01 = ESTABLISHED, 0A = LISTEN. Only the local port
// is counted, so a session counts once.
export function sessionsOn(tables, port, state = '01') {
  const hex = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  let n = 0;
  for (const t of tables) {
    for (const row of String(t ?? '').split('\n').slice(1)) {
      const f = row.trim().split(/\s+/);
      if (f[3] === state && f[1]?.endsWith(hex)) n++;
    }
  }
  return n;
}

const readOr = (p, fallback) => { try { return readFileSync(p, 'utf8'); } catch { return fallback; } };
const procTcp = () => ['/proc/net/tcp', '/proc/net/tcp6'].map((p) => readOr(p, ''));
const procArgv = (pid) => readOr(`/proc/${pid}/cmdline`, '').split('\0').filter(Boolean);
const onPath = (bin) => String(process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, bin)));
// Ms since the last X input on a display (VNC clients inject real events). Throws if unknown.
const xprintidle = (display) => {
  const ms = Number.parseInt(execFileSync('xprintidle', { env: { ...process.env, DISPLAY: display }, encoding: 'utf8', timeout: 5000 }), 10);
  if (!Number.isFinite(ms) || ms < 0) throw new Error(`xprintidle gave no idle time on ${display}`);
  return ms;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {string} o.egptHome
 * Seams (tests): platform, spawn, argvOf(pid) → argv[], kill(pid), tcp() → /proc/net/tcp texts, xIdle(display) → ms, has(bin), exists(path).
 */
export function createBrowserScreens({ egptHome, platform = process.platform, spawn = nodeSpawn, argvOf = procArgv, kill = (pid) => process.kill(pid), tcp = procTcp, xIdle = xprintidle, has = onPath, exists = existsSync, startWaitMs = START_WAIT_MS, log = () => {} }) {
  const statePath = join(egptHome, 'state', 'browser-screens.json');
  const dirOf = (group) => join(egptHome, 'state', 'browser-screens', group);
  const pwPath = (group) => join(dirOf(group), 'passwd');
  const read = () => { try { return JSON.parse(readFileSync(statePath, 'utf8')) ?? {}; } catch { return {}; } };
  const write = (all) => { mkdirSync(join(egptHome, 'state'), { recursive: true }); writeFileSync(statePath, JSON.stringify(all, null, 2) + '\n'); };
  // The pid is still that program on that display or port (argv[1] under an interpreter, as
  // websockify is python).
  const running = (pid, bin, needle) => { if (!pid) return false; const a = argvOf(pid); return a.slice(0, 2).some((x) => basename(x).startsWith(bin)) && a.includes(String(needle)); };
  const ensuring = new Map();

  function start(group, bin, args) {
    const fd = openSync(join(dirOf(group), 'screen.log'), 'a', 0o600);
    try {
      const child = spawn(bin, args, { detached: true, stdio: ['ignore', fd, fd] });
      child.on?.('error', (e) => log(`browser screen ${group}: ${bin} — ${e?.message ?? e}`));
      child.unref?.();
      return child.pid;
    } finally { closeSync(fd); }
  }
  async function until(ready, what, group) {
    for (let t = 0; !ready(); t += 100) {
      if (t >= startWaitMs) throw new Error(`${what} did not start (see ${join(dirOf(group), 'screen.log')})`);
      await sleep(100);
    }
  }
  const listening = (port) => sessionsOn(tcp(), port, '0A') > 0;

  // Fresh passwords, or the current ones.
  function passwords(group, { fresh = false } = {}) {
    if (!fresh) {
      const [control, , view] = readOr(pwPath(group), '').split('\n');
      if (control && view) return { control, view };
    }
    const pw = { control: randomBytes(6).toString('base64url'), view: randomBytes(6).toString('base64url') };
    mkdirSync(dirOf(group), { recursive: true, mode: 0o700 });
    writeFileSync(pwPath(group), `${pw.control}\n${VIEWONLY}\n${pw.view}\n`, { mode: 0o600 });
    return pw;
  }

  async function bringUp(group) {
    const all = read();
    const s = all[group] = { ...all[group], display: allocateDisplay(all, group) };
    const save = () => write({ ...read(), [group]: s });   // the number at once (another group may be starting), each pid as it starts
    save();
    const n = s.display, d = `:${n}`;
    const { rfbPort, webPort } = portsOf(n);
    mkdirSync(dirOf(group), { recursive: true, mode: 0o700 });
    if (!exists(pwPath(group))) passwords(group, { fresh: true });
    const fresh = [];
    if (!running(s.xvfb, 'Xvfb', d)) {
      s.xvfb = start(group, 'Xvfb', [d, '-screen', '0', SCREEN, '-nolisten', 'tcp', '-nolisten', 'local']);
      save();
      fresh.push(`Xvfb ${d}`);
      await until(() => exists(`/tmp/.X11-unix/X${n}`), `Xvfb ${d}`, group);
    }
    if (!running(s.vnc, 'x11vnc', rfbPort)) {
      s.vnc = start(group, 'x11vnc', ['-display', d, '-passwdfile', `read:${pwPath(group)}`, '-localhost', '-rfbport', String(rfbPort), '-shared', '-forever', '-quiet']);
      save();
      fresh.push(`x11vnc :${rfbPort}`);
      await until(() => listening(rfbPort), `x11vnc on ${rfbPort}`, group);
    }
    if (!running(s.web, 'websockify', `localhost:${rfbPort}`)) {
      s.web = start(group, 'websockify', ['--web', NOVNC_DIR, `127.0.0.1:${webPort}`, `localhost:${rfbPort}`]);
      save();
      fresh.push(`noVNC :${webPort}`);
      await until(() => listening(webPort), `websockify on ${webPort}`, group);
    }
    if (fresh.length) log(`browser screen ${group}: started ${fresh.join(', ')}`);
    return { group, display: d, rfbPort, webPort };
  }

  return {
    // Container node only.
    available: () => platform !== 'win32' && ['Xvfb', 'x11vnc', 'websockify'].every((b) => has(b)) && exists(NOVNC_DIR),
    // Start or find the group's screen -> { group, display, rfbPort, webPort }, single-flight.
    ensure(group) {
      if (!ensuring.has(group)) ensuring.set(group, bringUp(group).finally(() => ensuring.delete(group)));
      return ensuring.get(group);
    },
    // X input idle ms. Throws if no screen or no answer.
    idleMs(group) {
      const n = read()[group]?.display;
      if (!Number.isInteger(n)) throw new Error(`no screen for ${group}`);
      return xIdle(`:${n}`);
    },
    // Stop noVNC, x11vnc and Xvfb (and so its Chrome); the number stays. `keepDisplay` stops only
    // the viewing side. Returns whether anything ran.
    close(group, { keepDisplay = false } = {}) {
      const all = read();
      const s = all[group];
      if (!s) return false;
      const d = `:${s.display}`, { rfbPort } = portsOf(s.display);
      let any = false;
      for (const [k, bin, needle] of [['web', 'websockify', `localhost:${rfbPort}`], ['vnc', 'x11vnc', rfbPort], ['xvfb', 'Xvfb', d]]) {
        if (keepDisplay && k === 'xvfb') continue;
        if (running(s[k], bin, needle)) { try { kill(s[k]); any = true; } catch (e) { log(`browser screen ${group}: could not stop ${bin} pid ${s[k]} — ${e?.message ?? e}`); } }
        delete s[k];
      }
      write(all);
      if (any) log(`browser screen ${group}: closed ${d}`);
      return any;
    },
    // Groups whose Xvfb runs -> [{ group, display }] (/browsers).
    open: () => Object.entries(read()).filter(([, s]) => Number.isInteger(s?.display) && running(s.xvfb, 'Xvfb', `:${s.display}`)).map(([group, s]) => ({ group, display: `:${s.display}` })),
    // Ports for a numbered group; starts nothing.
    portsOf: (group) => { const n = read()[group]?.display; return Number.isInteger(n) ? portsOf(n) : null; },
    // Established sessions on the x11vnc port (cloudflared keeps keep-alives on the noVNC one).
    viewers(group) { const n = read()[group]?.display; return Number.isInteger(n) ? sessionsOn(tcp(), portsOf(n).rfbPort) : 0; },
    passwords,
  };
}
