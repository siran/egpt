// Locate Chrome and the brain profile, build the args for a browser group's Chrome (launched over
// --remote-debugging-pipe by the S1 daemon, src/chrome-host.mjs), stamp the group's name and
// color into its profile, and probe processes for the orphan sweep. Never a debug port.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, renameSync, rmSync, openSync, closeSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { EGPT_HOME } from '../egpt-home.mjs';

const CHROME_PATHS = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ],
};

export function findChromeExecutable() {
  const candidates = CHROME_PATHS[process.platform] ?? [];
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

// Domains in a profile's History or Cookies that mark it as used for an AI site (the brain
// profile).
const AI_SITE_MARKERS = ['chatgpt', 'openai', 'claude.ai', 'grok'];

// fs seams for tests; readFile is separate so a test can model a locked History.
const defaultFs = { existsSync, readdirSync, statSync };
const defaultReadFile = (p) => readFileSync(p, 'latin1');

// Subdirectory names of `dir`, or []; never throws.
function listSubdirs(fs, dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return []; }
}

// A real profile has Default/Preferences or Network/Cookies.
function isRealProfile(fs, dir) {
  const def = join(dir, 'Default');
  return fs.existsSync(join(def, 'Preferences')) || fs.existsSync(join(def, 'Network', 'Cookies'));
}

// A missing or locked file (Chrome holds History and Cookies) reads as ''.
function safeRead(readFile, file) {
  try { return readFile(file) || ''; } catch { return ''; }
}

// History or Cookies mentions an AI domain. They are SQLite blobs but the URLs are ASCII, so a
// substring test needs no DB.
function isAiBrain(fs, readFile, dir) {
  const def = join(dir, 'Default');
  for (const f of [join(def, 'History'), join(def, 'Network', 'Cookies')]) {
    const text = safeRead(readFile, f);
    if (text && AI_SITE_MARKERS.some((m) => text.includes(m))) return true;
  }
  return false;
}

// Cookies mtime (-Infinity if unreadable): breaks ties between AI profiles.
function cookiesMtimeMs(fs, dir) {
  try { return fs.statSync(join(dir, 'Default', 'Network', 'Cookies')).mtimeMs; } catch { return -Infinity; }
}

/**
 * The Chrome profile under <egptHome>/chrome/profiles that holds the AI brain. Read-only, never
 * throws. In order: an AI-site profile (the default "brain" one, else the latest by Cookies
 * mtime), else the first used profile, else the fresh default.
 * @returns {string} an absolute profile directory
 */
export function resolveBrainProfile({ egptHome = EGPT_HOME, fs = defaultFs, readFile = defaultReadFile } = {}) {
  const profilesRoot = join(egptHome, 'chrome', 'profiles');
  const v2Default = join(profilesRoot, 'brain');

  const candidates = [v2Default];
  for (const sub of listSubdirs(fs, profilesRoot)) {
    if (sub !== 'brain') candidates.push(join(profilesRoot, sub));
  }

  const real = candidates.filter((dir) => isRealProfile(fs, dir));
  const aiBrains = real.filter((dir) => isAiBrain(fs, readFile, dir));

  if (aiBrains.length) {
    // Prefer the default profile, else the most recently active.
    if (aiBrains.includes(v2Default)) return v2Default;
    return aiBrains.reduce((best, dir) => (cookiesMtimeMs(fs, dir) > cookiesMtimeMs(fs, best) ? dir : best));
  }

  // The first used profile, in candidate order.
  const used = real.find((dir) => fs.existsSync(join(dir, 'Default', 'Network', 'Cookies')));
  if (used) return used;

  // A fresh default; Chrome creates it on launch.
  return v2Default;
}

// Pipe mode, no port. Chrome 136+ requires a non-default --user-data-dir.
// --restore-last-session reopens the group's tabs on relaunch; --window-name titles the window
// opened at startup (a restored one keeps its saved title).
export function chromePipeArgs({ userDataDir, extensionDir, url = 'about:blank', windowName }) {
  const args = [
    '--remote-debugging-pipe',
    // The pipe alone sets navigator.webdriver, which captchas and bot filters refuse.
    '--disable-blink-features=AutomationControlled',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--restore-last-session',
    `--disable-features=ChromeWhatsNewUI${extensionDir ? ',DisableLoadExtensionCommandLineSwitch' : ''}`,
    '--silent-debugger-extension-api',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--new-window',
  ];
  if (windowName) args.push(`--window-name=${windowName}`);
  if (extensionDir) args.push(`--load-extension=${extensionDir}`);
  args.push(url);
  return args;
}

// A plain Chrome (no pipe or automation flags) for a human to sign in or pass a check
// (/browser refresh); the pipe Chrome then reuses the session.
export function chromePlainArgs({ userDataDir, url = 'about:blank' }) {
  return [`--user-data-dir=${userDataDir}`, '--no-first-run', url];
}

// A group's color: browsers.yaml `colors.<group>` when it is "#RRGGBB", else a fixed pick by name hash.
export const GROUP_PALETTE = ['#1a73e8', '#d93025', '#188038', '#e8710a', '#9334e6', '#12b5cb', '#e52592', '#795548'];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
export function groupColor(group, colors = {}) {
  const set = colors?.[group];
  if (typeof set === 'string' && HEX_COLOR.test(set)) return set.toLowerCase();
  let h = 0x811c9dc5;   // FNV-1a
  for (let i = 0; i < group.length; i++) h = Math.imul(h ^ group.charCodeAt(i), 0x01000193);
  return GROUP_PALETTE[(h >>> 0) % GROUP_PALETTE.length];
}

// Stamp the name and theme color into the profile. Chrome rewrites these files on exit, so call
// only while none holds the profile. A missing or bad file is logged and skipped; never throws.
export function stampGroupProfile({ userDataDir, group, colors = {}, log = () => {} }) {
  const color = groupColor(group, colors);
  if (colors?.[group] !== undefined && colors[group]?.toLowerCase?.() !== color) {
    log(`browsers.yaml colors.${group} ${JSON.stringify(colors[group])} is not "#RRGGBB"; using ${color}`);
  }
  const argb = (0xff000000 | parseInt(color.slice(1), 16)) | 0;   // SkColor as Chrome stores it
  const done = [
    editProfileJson(join(userDataDir, 'Local State'), log, (doc) => {
      const entry = doc.profile?.info_cache?.Default;
      if (!entry) throw new Error('no profile.info_cache.Default');
      return [put(entry, 'name', group), put(entry, 'is_using_default_name', false)];
    }),
    editProfileJson(join(userDataDir, 'Default', 'Preferences'), log, (doc) => [
      put(dict(doc, 'profile'), 'name', group),
      put(dict(doc, 'profile'), 'using_default_name', false),
      put(dict(doc, 'extensions', 'theme'), 'id', 'user_color_theme_id'),
      put(dict(doc, 'browser', 'theme'), 'user_color2', argb),
    ]),
  ];
  if (done.includes(true)) log(`stamped "${group}" profile ${userDataDir}: name "${group}", color ${color}`);
}

const put = (o, k, v) => (JSON.stringify(o[k]) === JSON.stringify(v) ? false : ((o[k] = v), true));
const dict = (o, ...keys) => keys.reduce((d, k) => (d[k] && typeof d[k] === 'object' ? d[k] : (d[k] = {})), o);
// Numbers keep their source text, so a double Chrome wrote as 1.0 is not read back as an int.
const keepNumbers = (k, v, ctx) => (typeof v === 'number' ? JSON.rawJSON(ctx.source) : v);

// Parse, apply, write by tmp+rename only if changed -> true when rewritten.
function editProfileJson(file, log, apply) {
  const tmp = `${file}.egpt-tmp`;
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'), keepNumbers);
    if (!apply(doc).includes(true)) return false;
    writeFileSync(tmp, JSON.stringify(doc));
    renameSync(tmp, file);
    return true;
  } catch (e) {
    log(`profile stamp skipped ${file}: ${e.code === 'ENOENT' ? 'not there yet' : e.message}`);
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    return false;
  }
}

// Who already runs Chrome on this dir, or null. The lockfile (Windows) and SingletonLock (POSIX)
// outlive an exited Chrome, so open it / check the pid; existence means nothing.
export function profileHolder(userDataDir) {
  if (process.platform === 'win32') {
    try { closeSync(openSync(join(userDataDir, 'lockfile'), 'r+')); return null; }
    catch (e) { return e.code === 'ENOENT' ? null : e.code; }
  }
  let pid;
  try { pid = Number(/-(\d+)$/.exec(readlinkSync(join(userDataDir, 'SingletonLock')))?.[1]); } catch { return null; }
  try { process.kill(pid, 0); return `pid ${pid}`; } catch (e) { return e.code === 'EPERM' ? `pid ${pid}` : null; }
}

// Does this command line use exactly this --user-data-dir? Never a substring match (/p/work vs
// /p/work2). Quoted or bare values; Windows ignores case and slash direction; trailing slash ignored.
export function cmdUsesProfile(cmd, profileDir, platform = process.platform) {
  if (!cmd || !profileDir) return false;
  const norm = (p) => { const t = String(p).replace(/[\\/]+$/, ''); return platform === 'win32' ? t.replace(/\\/g, '/').toLowerCase() : t; };
  const want = norm(profileDir);
  for (const m of String(cmd).matchAll(/(?:^|\s)(?:"--user-data-dir=([^"]*)"|--user-data-dir=(?:"([^"]*)"|(\S+)))/g)) {
    if (norm(m[1] ?? m[2] ?? m[3]) === want) return true;
  }
  return false;
}

// Every running chrome.exe as { pid, cmd }, for the orphan sweep.
export function chromeProcesses() {
  if (process.platform === 'win32') {
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const out = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).stdout?.trim();
    return [].concat(JSON.parse(out || '[]')).map((p) => ({ pid: p.ProcessId, cmd: p.CommandLine ?? '' }));
  }
  const out = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout ?? '';
  return out.split('\n').map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), cmd: m[2] }));
}

export function killProcessTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}
