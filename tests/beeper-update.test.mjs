// beeper-update.test.mjs — /update beeper and the Beeper update check (src/tools/beeper-update.mjs),
// driven through fakes; the .ps1 plan and the service-permission SDDL on win32 (touching nothing).
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  autoUpdateMethod, stateOf, cmpVersion, detect, statusLine, noticeLine, resultLine,
  refusalText, lastJson, createBeeperUpdate, holdLine, CLOSE_TRY_SEC,
  runToolDry, runTool, readInstalledVersion, readInstalledLinux, runLinuxDry, runLinux, beeperMains, ENTRYPOINT_MARKER,
  findMacApp, readInstalledMac, runMacDry, runMac, macMains, reopenArgs, readLatest,
} from '../src/tools/beeper-update.mjs';
import { createCommands } from '../src/spine/commands.mjs';
import { lifecycleExit } from '../src/spine/ingest.mjs';
import { COMMANDS } from '../src/interpreter.mjs';
import { createEarProbe } from '../src/ear-probe.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'egpt-beeper-update-'));
const flush = () => new Promise((r) => setTimeout(r, 0));

// reve on 2026-10-19: 4.3.176 installed and running, 4.3.209 downloaded.
const REVE = () => ({
  installed: '4.3.176',
  pending: { fileName: 'Beeper x64 4.3.209.exe', version: '4.3.209', adminRequired: false },
  running: [{ name: 'primary', port: 23373, version: '4.3.176' }, { name: 'secondary', port: 23374, version: '4.3.176' }],
  latest: { version: '4.3.209' },
});

describe('beeper.auto_update — the method per OS', () => {
  it('defaults to auto on every OS, silently', () => {
    expect(autoUpdateMethod({}, 'win32')).toEqual({ os: 'windows', method: 'auto', note: null });
    expect(autoUpdateMethod({}, 'linux')).toEqual({ os: 'linux', method: 'auto', note: null });
    expect(autoUpdateMethod({ beeper: { primary: { token: 't' } } }, 'darwin')).toEqual({ os: 'mac', method: 'auto', note: null });
  });

  it('reads auto | manual | none per OS', () => {
    for (const m of ['auto', 'manual', 'none']) {
      expect(autoUpdateMethod({ beeper: { auto_update: { windows: { method: m } } } }, 'win32').method).toBe(m);
    }
    expect(autoUpdateMethod({ beeper: { auto_update: { windows: { method: ' Auto ' } } } }, 'win32').method).toBe('auto');
    for (const m of ['manual', 'none']) {
      expect(autoUpdateMethod({ beeper: { auto_update: { linux: { method: m } } } }, 'linux')).toEqual({ os: 'linux', method: m, note: null });
    }
  });

  it('mac reads auto | manual | none like the others', () => {
    for (const m of ['auto', 'manual', 'none']) {
      expect(autoUpdateMethod({ beeper: { auto_update: { mac: { method: m } } } }, 'darwin')).toEqual({ os: 'mac', method: m, note: null });
    }
  });

  it('an OS with no install path accepts a method but runs none, with ONE note to log at boot', () => {
    const m = autoUpdateMethod({ beeper: { auto_update: { freebsd: { method: 'auto' } } } }, 'freebsd');
    expect(m.method).toBe('none');
    expect(m.note).toMatch(/not implemented on freebsd/);
  });

  it('an unknown method is none, said once', () => {
    const r = autoUpdateMethod({ beeper: { auto_update: { windows: { method: 'sometimes' } } } }, 'win32');
    expect(r.method).toBe('none');
    expect(r.note).toMatch(/not auto \| manual \| none/);
  });

  it('the tick logs the not-implemented note once, and never checks', async () => {
    const lines = [];
    let detects = 0;
    const u = createBeeperUpdate({ getConfig: () => ({ beeper: { auto_update: { freebsd: { method: 'auto' } } } }), platform: 'freebsd', home: tmp(), detect: async () => { detects += 1; return REVE(); }, onLog: (m) => lines.push(m) });
    u.tick(0); u.tick(CHECK_LATER); await flush(); await flush();
    expect(lines.filter((l) => /not implemented on freebsd/.test(l))).toHaveLength(1);
    expect(detects).toBe(0);
  });
});
const CHECK_LATER = 7 * 3_600_000;

describe('detection — the states, from structured facts only', () => {
  it('versions compare numerically', () => {
    expect(cmpVersion('4.3.10', '4.3.9')).toBe(1);
    expect(cmpVersion('4.3.209', '4.3.209')).toBe(0);
    expect(cmpVersion('4.3.176', '4.3.209')).toBe(-1);
  });

  it('downloaded: a newer download (reve)', () => expect(stateOf(REVE())).toBe('downloaded'));

  it('up-to-date: a STALE download equal to the install (dolly)', () => {
    expect(stateOf({ installed: '4.3.209', pending: { version: '4.3.209', adminRequired: false }, running: [{ name: 'primary', port: 23373, version: '4.3.209' }], latest: { version: '4.3.209' } })).toBe('up-to-date');
  });

  it('blocked: the download needs admin rights', () => {
    const d = REVE();
    d.pending.adminRequired = true;
    expect(stateOf(d)).toBe('blocked');
  });

  it('restart-needed: installed newer than a running Beeper', () => {
    expect(stateOf({ installed: '4.3.209', pending: null, running: [{ name: 'primary', port: 23373, version: '4.3.209' }, { name: null, port: 23375, version: '4.3.176' }], latest: { version: '4.3.209' } })).toBe('restart-needed');
  });

  it('available: the feed is newer and nothing is downloaded yet', () => {
    expect(stateOf({ installed: '4.3.176', pending: null, running: [], latest: { version: '4.3.209' } })).toBe('available');
    expect(stateOf({ installed: '4.3.176', pending: { version: '4.3.100', adminRequired: false }, running: [], latest: { version: '4.3.209' } })).toBe('available');
  });

  it('detect() reads /v1/info, the tokens, update-info.json and the feed — auto_update is not a connection', async () => {
    const lad = tmp();
    mkdirSync(join(lad, 'beepertexts-updater', 'pending'), { recursive: true });
    writeFileSync(join(lad, 'beepertexts-updater', 'pending', 'update-info.json'), JSON.stringify({ fileName: 'Beeper x64 4.3.209.exe', sha512: 'x', isAdminRightsRequired: false }));
    const owners = { 23373: 'tok-primary', 23374: 'tok-secondary' };
    const fetchImpl = async (url, opts = {}) => {
      const u = new URL(url);
      if (u.hostname === 'api.beeper.com') return { status: 200, json: async () => ({ version: '4.3.209', url: 'https://example.invalid/Beeper%20x64%204.3.209.exe', sha512: 'c2hh', download_size: 1, pub_date: '2026-10-15T11:58:08+00:00' }) };
      const port = Number(u.port);
      if (![23373, 23374, 23375].includes(port)) throw new Error('ECONNREFUSED');
      if (u.pathname === '/v1/info') return { status: 200, json: async () => ({ app: { version: '4.3.176' }, server: { port } }) };
      const ok = opts.headers?.Authorization === `Bearer ${owners[port]}`;
      return { status: ok ? 200 : 401, json: async () => [] };
    };
    const cfg = { beeper: { primary: { token: 'tok-primary' }, secondary: { token: 'tok-secondary' }, auto_update: { windows: { method: 'manual' } }, use: 'secondary' } };
    const d = await detect(cfg, { fetchImpl, platform: 'win32', installedVersion: async () => '4.3.176', localAppData: lad });
    expect(d.installed).toBe('4.3.176');
    expect(d.pending).toEqual({ fileName: 'Beeper x64 4.3.209.exe', version: '4.3.209', adminRequired: false });
    expect(d.latest).toEqual({ version: '4.3.209', date: '2026-10-15T11:58:08+00:00', url: 'https://example.invalid/Beeper%20x64%204.3.209.exe', sha512: 'c2hh' });
    expect(d.running).toEqual([
      { name: 'primary', port: 23373, version: '4.3.176' },
      { name: 'secondary', port: 23374, version: '4.3.176' },
      { name: null, port: 23375, version: '4.3.176' },
    ]);
    expect(stateOf(d)).toBe('downloaded');
    expect(statusLine('kg', d)).toBe('kg · Beeper 4.3.176 · 4.3.209 downloaded · running primary 4.3.176 :23373, secondary 4.3.176 :23374, other 4.3.176 :23375');
    rmSync(lad, { recursive: true, force: true });
  });

  it('the feed answering 204 means nothing newer', async () => {
    const d = await detect({}, { fetchImpl: async (url) => { if (String(url).includes('api.beeper.com')) return { status: 204, json: async () => null }; throw new Error('ECONNREFUSED'); }, platform: 'win32', installedVersion: async () => '4.3.209', localAppData: tmp() });
    expect(d.latest).toEqual({ version: '4.3.209', date: null });
    expect(stateOf(d)).toBe('up-to-date');
    expect(statusLine('do', d)).toBe('do · Beeper 4.3.209 · up to date');
  });

  it('the status lines say the state in words', () => {
    const blocked = REVE(); blocked.pending.adminRequired = true;
    expect(statusLine('kg', blocked)).toMatch(/^kg · Beeper 4\.3\.176 · 4\.3\.209 downloaded, blocked: needs admin rights · running /);
    const avail = { installed: '4.3.176', pending: null, running: [], latest: { version: '4.3.209' } };
    expect(statusLine('kg', avail, 'available', '/e update beeper')).toBe('kg · Beeper 4.3.176 · 4.3.209 available — /e update beeper downloads and installs it');
    expect(statusLine('kg', avail)).toBe('kg · Beeper 4.3.176 · 4.3.209 available — /update beeper downloads and installs it');
  });
});

// A service on fakes: every seam records into `calls`, in order.
function rig({ detect: det = REVE, plan = { ok: true, flow: 'services' }, result = null, log = [], method = 'manual', node = 'kg', home = tmp(), restartPending = () => false, platform = 'win32', runThrows = null, runs = [], fetchImpl = async () => { throw new Error('no network in tests'); } } = {}) {
  const calls = [], posts = [], edits = [], lines = [], tool = [];
  let drained = null;
  const cfg = { node_name: node, beeper: { auto_update: { [{ win32: 'windows', linux: 'linux', darwin: 'mac' }[platform] ?? platform]: { method } } } };
  const u = createBeeperUpdate({
    getConfig: () => cfg, platform, home, repoRoot: 'C:\\egpt', fetchImpl,
    detect: async () => { calls.push('detect'); return det(); },
    dryRun: async (o) => { calls.push(`dryRun${o.restartOnly ? ':restartOnly' : ''}`); tool.push({ dryRun: true, ...o }); return plan; },
    run: async (o) => {
      tool.push(o);
      calls.push(`run${o.restartOnly ? ':restartOnly' : ''}${o.closeAppOnly ? `:closeAppOnly:${o.waitSec}` : ''}${o.relaunchApp ? ':relaunchApp' : ''}`);
      if (runThrows) throw runThrows;
      const next = runs.shift();
      if (next) return typeof next === 'function' ? next(o) : next;
      return result ?? { ok: true, restartSec: 72, connections: [{ name: 'primary', status: 'ok' }, { name: 'secondary', status: 'ok' }] }; },
    drain: (fn) => { calls.push('drain'); drained = fn; },
    restartPending,
    beeperRestart: async (on) => { calls.push(`beeperRestart:${on}`); },
    logToGroup: async (t) => { calls.push(`post:${t.slice(0, 2)}`); posts.push(t); return true; },
    readLog: async () => { calls.push('readLog'); return [...log, ...posts.map((text, i) => ({ id: `p${i}`, text, ts: 0 }))]; },
    editLog: async (id, t) => { calls.push('edit'); edits.push({ id, t }); return true; },
    hint: () => '/e update beeper',
    now: () => 0,
    onLog: (m) => lines.push(m),
  });
  return { u, calls, posts, edits, lines, home, tool, runDrain: async () => { await drained?.(); for (let i = 0; i < 5; i++) await flush(); } };
}

describe('the notice — ONE line per newly downloaded version, per node', () => {
  it('manual: one line, never repeated, persisted across a restart, a new version is a new line', async () => {
    const home = tmp();
    const a = rig({ home });
    await a.u.check();
    await a.u.check();
    expect(a.posts).toEqual(['⬆ kg · Beeper 4.3.209 downloaded (running 4.3.176) — send /e update beeper']);
    const b = rig({ home });   // the next spine, same profile
    await b.u.check();
    expect(b.posts).toEqual([]);
    const c = rig({ home, detect: () => ({ ...REVE(), pending: { version: '4.3.210', adminRequired: false } }) });
    await c.u.check();
    expect(c.posts).toEqual(['⬆ kg · Beeper 4.3.210 downloaded (running 4.3.176) — send /e update beeper']);
    expect([...a.calls, ...b.calls, ...c.calls]).not.toContain('drain');   // manual never installs by itself
  });

  it('none: no detection, no notice', async () => {
    const r = rig({ method: 'none' });
    expect(await r.u.check()).toBe(null);
    expect(r.calls).toEqual([]);
  });

  it('nothing downloaded: no notice', async () => {
    const r = rig({ detect: () => ({ ...REVE(), pending: null }) });
    expect(await r.u.check()).toBe('available');
    expect(r.posts).toEqual([]);
  });

  it('blocked: the notice names the launcher that asks for administrator', async () => {
    const r = rig({ detect: () => ({ ...REVE(), pending: { version: '4.3.209', adminRequired: true } }) });
    await r.u.check();
    expect(r.posts).toEqual(['⬆ kg · Beeper 4.3.209 downloaded, needs admin rights — run C:\\egpt\\src\\tools\\beeper-update.cmd (it asks for administrator)']);
  });

  it('auto: the notice, then the drain — once per version', async () => {
    const r = rig({ method: 'auto' });
    await r.u.check();
    expect(r.posts[0]).toBe('⬆ kg · Beeper 4.3.209 downloaded (running 4.3.176) — installing at the next quiet moment');
    expect(r.calls.filter((c) => c === 'drain')).toHaveLength(1);
    await r.runDrain();
    await r.u.check();
    expect(r.calls.filter((c) => c === 'drain')).toHaveLength(1);
  });

  it('auto refused (no permission): said once, not retried every 6 h', async () => {
    const r = rig({ method: 'auto', plan: { ok: false, step: 'permission', error: 'this user may not stop/start egpt-beeper-primary', remedy: 'run C:\\egpt\\setup\\grant-beeper-service-control.cmd once as administrator' } });
    await r.u.check();
    await r.u.check();
    expect(r.posts.filter((p) => /needs elevation/.test(p))).toEqual(['kg · Beeper 4.3.209 not installed: needs elevation: run C:\\egpt\\setup\\grant-beeper-service-control.cmd once as administrator']);
    expect(r.calls).not.toContain('drain');
  });

  it('noticeLine and the tick: first tick checks, the next one within 6 h does not', async () => {
    const r = rig();
    r.u.tick(1000);
    r.u.tick(2000);
    for (let i = 0; i < 5; i++) await flush();
    expect(r.calls.filter((c) => c === 'detect')).toHaveLength(1);
    expect(noticeLine('do', REVE(), 'downloaded', { method: 'manual', hint: '/don update beeper' })).toBe('⬆ do · Beeper 4.3.209 downloaded (running 4.3.176) — send /don update beeper');
  });
});

describe('/<handle> update beeper — the command', () => {
  const OP = { whatsapp: { chat_id: '!self' }, agents: { e: {} } };
  const cmdHarness = (beeperUpdate) => {
    const sent = [];
    const cmds = createCommands({ getConfig: () => OP, send: async (chatId, text) => sent.push(text), beeperUpdate, io: { writeFile: async () => {}, mkdir: async () => {} } });
    // A typed line as the spine reads it: `/<handle> <command>` → the command (commandOf), else the line.
    const typed = (body, over = {}) => { const ev = { surface: 'whatsapp', chatId: '!self', body, ...over }; return cmds.commandOf(ev) ?? ev; };
    return { cmds, sent, typed };
  };

  it('is registered as /update, wired, and is not /upgrade', () => {
    const e = COMMANDS.find((c) => c.cmd === '/update');
    expect(e).toMatchObject({ usage: '/<handle> update beeper', wired: true });
    expect(lifecycleExit('/update beeper')).toBe(null);
    expect(lifecycleExit('/upgrade')).toBe(42);
  });

  it('operator: /e update beeper runs the update on e\'s node and replies with its line', async () => {
    let n = 0;
    const { cmds, sent, typed } = cmdHarness({ update: async () => { n += 1; return 'kg · Beeper 4.3.209 · up to date'; } });
    const ev = typed('/e update beeper');
    expect(ev).toMatchObject({ body: '/update beeper', commandBeing: 'e' });
    expect(await cmds.isCommand(ev)).toBe(true);
    await cmds.run(ev);
    expect(n).toBe(1);
    expect(sent).toEqual(['kg · Beeper 4.3.209 · up to date']);
  });

  it('a progress line (the download starting) reaches the same chat before the reply', async () => {
    const { cmds, sent, typed } = cmdHarness({ update: async (say) => { await say('⬇ downloading'); return 'the reply'; } });
    await cmds.run(typed('/e update beeper'));
    expect(sent).toEqual(['⬇ downloading', 'the reply']);
  });

  it('another node\'s handle runs nothing here', async () => {
    const { cmds, typed } = cmdHarness({ update: async () => 'x' });
    const ev = typed('/don update beeper');
    expect(ev.commandElsewhere).toBe('don');
    expect(await cmds.isCommand(ev)).toBe(false);
  });

  it('an unknown or missing target gets the usage line, in the handle typed', async () => {
    let n = 0;
    const { cmds, sent, typed } = cmdHarness({ update: async () => { n += 1; return 'x'; } });
    await cmds.run(typed('/e update foo'));
    await cmds.run(typed('/e update'));
    const usage = 'usage: /e update beeper — install the Beeper update this node downloaded (eGPT itself: /e upgrade)';
    expect(sent).toEqual([usage, usage]);
    expect(n).toBe(0);
  });

  it('operator only, and never bare in a chat', async () => {
    const { cmds, typed } = cmdHarness({ update: async () => 'x' });
    expect(await cmds.isCommand(typed('/e update beeper', { chatId: '!some-group', senderId: '@someone:beeper.local' }))).toBe(false);
    expect(await cmds.isCommand(typed('/update beeper'))).toBe(false);
  });

  it('the notice names the node\'s own handle (boot passes commands.hintOf)', () => {
    const kg = createCommands({ getConfig: () => OP, defaultKey: 'e', send: async () => {} });
    const dolly = createCommands({ getConfig: () => ({ agents: { egpt: { handles: ['don', 'egpt'], default: true } } }), defaultKey: 'egpt', send: async () => {} });
    expect(kg.hintOf('update beeper')).toBe('/e update beeper');
    expect(dolly.hintOf('update beeper')).toBe('/don update beeper');
  });

  it('a node without the service says so', async () => {
    const { cmds, sent, typed } = cmdHarness(null);
    await cmds.run(typed('/e update beeper'));
    expect(sent).toEqual(['Beeper updates are not wired on this node']);
  });
});

describe('/update beeper — the flow', () => {
  it('nothing to install: the one-line state, nothing else runs', async () => {
    const r = rig({ detect: () => ({ ...REVE(), pending: null, latest: { version: '4.3.176' } }) });
    expect(await r.u.update()).toBe('kg · Beeper 4.3.176 · up to date · running primary 4.3.176 :23373, secondary 4.3.176 :23374');
    expect(r.calls).toEqual(['detect']);
  });

  it('refuses without the service permission, names the remedy, and touches nothing', async () => {
    const r = rig({ plan: { ok: false, step: 'permission', error: 'this user may not stop/start egpt-beeper-secondary', remedy: 'run C:\\egpt\\setup\\grant-beeper-service-control.cmd once as administrator' } });
    expect(await r.u.update()).toBe('kg · Beeper 4.3.209 not installed: needs elevation: run C:\\egpt\\setup\\grant-beeper-service-control.cmd once as administrator');
    expect(r.calls).toEqual(['detect', 'dryRun']);
    expect(r.u.busy()).toBe(false);
  });

  it('other refusals carry the tool\'s own reason and fix', async () => {
    const r = rig({ plan: { ok: false, step: 'sha512', error: 'the download does not match its sha512', remedy: 'delete X and let Beeper download it again' } });
    expect(await r.u.update()).toBe('kg · Beeper 4.3.209 not installed: the download does not match its sha512 — delete X and let Beeper download it again');
  });

  it('drain first; once quiet: the start line, the restart state around the tool, then ONE result line', async () => {
    const r = rig();
    const reply = await r.u.update();
    expect(reply).toMatch(/^⏳ kg · Beeper 4\.3\.176 → 4\.3\.209: restarting Beeper for the update once turns finish/);
    expect(r.calls).toEqual(['detect', 'dryRun', 'drain']);   // the tool waits for the drain
    expect(r.u.busy()).toBe(true);
    await r.runDrain();
    expect(r.calls.slice(3)).toEqual(['post:🔄', 'beeperRestart:true', 'run', 'beeperRestart:false', 'readLog', 'edit']);
    expect(r.posts[0]).toMatch(/^🔄 kg · Beeper 4\.3\.176 → 4\.3\.209 · restarting for update… ⟦bu-kg-/);
    expect(r.edits).toEqual([{ id: 'p0', t: '🔄 kg · Beeper 4.3.176 → 4.3.209 · restarted in 72 s · primary ✓ · secondary ✓' }]);
    expect(r.u.busy()).toBe(false);
  });

  describe('the open app goes first, with every bridge still serving', () => {
    const OPEN = { ok: true, flow: 'services', closeApp: true };
    const STUCK = { ok: false, quit: false, step: 'close-app', error: 'the Beeper app is still running after closing and ending it', remedy: 'quit Beeper from its tray icon (Quit), then update again', connections: [] };
    const QUIT = { ok: true, quit: true };
    const fromStart = (r) => r.calls.slice(r.calls.indexOf('post:🔄'));

    it('ONE close run (WM_CLOSE, else its process tree ended): no tray line, then the restart state and the run that relaunches it', async () => {
      const r = rig({ plan: OPEN, runs: [QUIT] });
      await r.u.update();
      await r.runDrain();
      expect(fromStart(r)).toEqual(['post:🔄', `run:closeAppOnly:${CLOSE_TRY_SEC}`, 'beeperRestart:true', 'run:relaunchApp', 'beeperRestart:false', 'readLog', 'edit']);
      expect(r.posts.some((p) => p.startsWith('⏳'))).toBe(false);
      expect(r.edits).toEqual([{ id: 'p0', t: '🔄 kg · Beeper 4.3.176 → 4.3.209 · restarted in 72 s · primary ✓ · secondary ✓' }]);
      expect(CLOSE_TRY_SEC).toBe(30);
      expect(r.u.busy()).toBe(false);
    });

    // kg, eGPT Admin 2026-11-21 14:13: "⏳ kg · … quit Beeper from the tray (Quit) and the update continues",
    // 14:23: "FAILED at close-app: the Beeper app hid instead of quitting".
    it('still there after closing and ending it: the tray remedy is the reported failure — no ask, no second wait, no restart state', async () => {
      const r = rig({ plan: OPEN, runs: [STUCK, QUIT] });
      await r.u.update();
      await r.runDrain();
      expect(fromStart(r)).toEqual(['post:🔄', `run:closeAppOnly:${CLOSE_TRY_SEC}`, 'readLog', 'edit']);
      expect(r.posts.some((p) => p.startsWith('⏳'))).toBe(false);
      expect(r.edits[0].t).toBe('🔄 kg · Beeper 4.3.176 → 4.3.209 · FAILED at close-app: the Beeper app is still running after closing and ending it — quit Beeper from its tray icon (Quit), then update again');
      expect(r.u.busy()).toBe(false);
    });

    it('the close step itself fails: that is the result, no tray line, no restart state', async () => {
      const r = rig({ plan: OPEN, runs: [{ ok: false, step: 'tool', error: 'spawn powershell.exe ENOENT' }] });
      await r.u.update();
      await r.runDrain();
      expect(r.calls).not.toContain('beeperRestart:true');
      expect(r.posts.some((p) => p.startsWith('⏳'))).toBe(false);
      expect(r.edits[0].t).toBe('🔄 kg · Beeper 4.3.176 → 4.3.209 · FAILED at tool: spawn powershell.exe ENOENT');
    });

    it('a handover hold during the close is refused; the update goes on once the app is gone', async () => {
      let gone;
      const r = rig({ plan: OPEN, runs: [() => new Promise((res) => { gone = res; })] });
      await r.u.update();
      await r.runDrain();
      expect(r.calls.at(-1)).toBe(`run:closeAppOnly:${CLOSE_TRY_SEC}`);
      expect(r.u.busy()).toBe(true);
      expect(await r.u.hold(true)).toBe(false);
      expect(r.lines).toContain('hold refused: an update is under way');
      expect(r.calls).not.toContain('beeperRestart:true');
      gone(QUIT);
      for (let i = 0; i < 10; i++) await flush();
      expect(r.calls.slice(-5)).toEqual(['beeperRestart:true', 'run:relaunchApp', 'beeperRestart:false', 'readLog', 'edit']);
      expect(r.u.busy()).toBe(false);
    });
  });

  // eGPT Admin 2026-11-21 14:13/14:14: /d update beeper answered "⏸ do · … not started — kg is restarting
  // its Beeper" twice. Each node updates its own Beeper; another node's 🔄 line holds nothing.
  it('another node\'s open 🔄 line holds nothing here: this node updates its own Beeper', async () => {
    const r = rig({ node: 'do', log: [{ id: 'x', text: '🔄 kg · Beeper 4.3.308 → 4.3.340 · restarting for update… ⟦bu-kg-1⟧', ts: 0 }] });
    await r.u.update();
    await r.runDrain();
    expect(r.posts.some((p) => p.startsWith('⏸'))).toBe(false);
    expect(r.calls.slice(r.calls.indexOf('drain') + 1)).toEqual(['post:🔄', 'beeperRestart:true', 'run', 'beeperRestart:false', 'readLog', 'edit']);
    expect(r.edits).toEqual([{ id: 'p0', t: '🔄 do · Beeper 4.3.176 → 4.3.209 · restarted in 72 s · primary ✓ · secondary ✓' }]);
    expect(r.u.busy()).toBe(false);
  });

  it('a busy update refuses a second; idle() settles when it is done', async () => {
    const r = rig();
    await r.u.update();
    expect(await r.u.update()).toBe('kg · a Beeper update is already under way');
    const idle = r.u.idle();
    await r.runDrain();
    await expect(idle).resolves.toBeUndefined();
  });

  it('a pending /restart goes first', async () => {
    const r = rig({ restartPending: () => true });
    expect(await r.u.update()).toBe('kg · a restart is pending — send /e update beeper after it');
    expect(r.calls).toEqual([]);
  });

  it('restart-needed restarts without installing', async () => {
    const r = rig({ detect: () => ({ installed: '4.3.209', pending: { version: '4.3.209', adminRequired: false }, running: [{ name: 'primary', port: 23373, version: '4.3.176' }], latest: { version: '4.3.209' } }) });
    expect(await r.u.update()).toMatch(/Beeper 4\.3\.176 → 4\.3\.209/);
    await r.runDrain();
    expect(r.calls).toContain('dryRun:restartOnly');
    expect(r.calls).toContain('run:restartOnly');
  });

  it('a tool that throws still ends the restart state, and the line says what failed', async () => {
    const r = rig({ runThrows: new Error('spawn powershell.exe ENOENT') });
    await r.u.update();
    await r.runDrain();
    expect(r.calls).toContain('beeperRestart:false');
    expect(r.edits[0].t).toBe('🔄 kg · Beeper 4.3.176 → 4.3.209 · FAILED at tool: spawn powershell.exe ENOENT');
  });

  it('blocked: the state line names the launcher that asks for administrator; nothing runs', async () => {
    const r = rig({ detect: () => ({ ...REVE(), pending: { version: '4.3.209', adminRequired: true } }) });
    expect(await r.u.update()).toMatch(/· 4\.3\.209 downloaded, blocked: needs admin rights · running .* — run C:\\egpt\\src\\tools\\beeper-update\.cmd \(it asks for administrator\)$/);
    expect(r.calls).toEqual(['detect']);
  });

  it('a failure entering the restart state still clears it, and the line says so', async () => {
    let first = true;
    const calls = [];
    const u = createBeeperUpdate({
      getConfig: () => ({ node_name: 'kg' }), platform: 'win32', home: tmp(), now: () => 0,
      detect: async () => REVE(), dryRun: async () => ({ ok: true, flow: 'app' }), run: async () => { calls.push('run'); return { ok: true }; },
      drain: (fn) => fn(),
      beeperRestart: async (on) => { calls.push(`beeperRestart:${on}`); if (on && first) { first = false; throw new Error('bridge gone'); } },
      logToGroup: async (t) => { calls.push(t); return true; },
    });
    await u.update();
    for (let i = 0; i < 5; i++) await flush();
    expect(calls).toContain('beeperRestart:false');
    expect(calls).not.toContain('run');
    expect(calls.at(-1)).toBe('🔄 kg · Beeper 4.3.176 → 4.3.209 · FAILED at tool: bridge gone');
    expect(u.busy()).toBe(false);
  });

  it('not implemented on an OS with no install path', async () => {
    const r = rig({ platform: 'freebsd' });
    expect(await r.u.update()).toBe('kg · Beeper updates are not implemented on freebsd yet');
    expect(r.calls).toEqual([]);
  });
});

// kg on 2026-10-30: 4.3.229 installed and running, the feed offers 4.3.264, Beeper's own updater never
// downloaded it (and empties its pending folder, so eGPT keeps its download in its own).
const BYTES = Buffer.from('fake installer bytes');
const b64 = (buf) => createHash('sha512').update(buf).digest('base64');
const FILE = 'Beeper x64 4.3.264.exe';
const KG = () => ({
  installed: '4.3.229', pending: null,
  running: [{ name: 'primary', port: 23373, version: '4.3.229' }, { name: 'secondary', port: 23374, version: '4.3.229' }],
  latest: { version: '4.3.264', date: null, url: `https://example.invalid/builds/${encodeURIComponent(FILE)}`, sha512: b64(BYTES) },
});
const serving = (bytes, fetched = []) => async (url) => { fetched.push(String(url)); return new Response(bytes, { status: 200, headers: { 'content-length': String(235 * 2 ** 20) } }); };

describe('/update beeper — available: eGPT downloads the feed\'s installer itself', () => {
  const dlDir = (home) => join(home, 'state', 'beeper-update');

  it('downloads into state/beeper-update, says so once, then plans and runs the tool on THAT installer', async () => {
    const fetched = [], said = [];
    const r = rig({ detect: KG, fetchImpl: serving(BYTES, fetched) });
    const reply = await r.u.update((t) => { said.push(t); });
    const path = join(dlDir(r.home), FILE);
    expect(fetched).toEqual([KG().latest.url]);
    expect(readFileSync(path)).toEqual(BYTES);
    expect(readdirSync(dlDir(r.home))).toEqual([FILE]);   // no temp name left behind
    expect(said).toEqual(['⬇ kg · Beeper 4.3.229 → 4.3.264: downloading the installer (235 MB) first']);
    expect(reply).toMatch(/^⏳ kg · Beeper 4\.3\.229 → 4\.3\.264: restarting Beeper for the update once turns finish/);
    expect(r.calls).toEqual(['detect', 'dryRun', 'drain']);
    await r.runDrain();
    expect(r.tool).toEqual([
      { dryRun: true, restartOnly: false, installer: path, sha512: b64(BYTES) },
      { restartOnly: false, relaunchApp: false, installer: path, sha512: b64(BYTES) },
    ]);
    expect(r.edits[0].t).toBe('🔄 kg · Beeper 4.3.229 → 4.3.264 · restarted in 72 s · primary ✓ · secondary ✓');
  });

  it('a sha512 mismatch: the download is deleted, ONE refusal line, nothing else runs', async () => {
    const said = [];
    const r = rig({ detect: KG, fetchImpl: serving(Buffer.from('tampered')) });
    expect(await r.u.update((t) => { said.push(t); })).toBe('kg · Beeper 4.3.264 not downloaded: the download does not match the feed\'s sha512 — deleted');
    expect(said).toHaveLength(1);
    expect(readdirSync(dlDir(r.home))).toEqual([]);
    expect(r.calls).toEqual(['detect']);
    expect(r.u.busy()).toBe(false);
  });

  it('a complete file whose sha512 already matches is reused: no fetch, no download line', async () => {
    const said = [];
    const r = rig({ detect: KG, fetchImpl: async () => { throw new Error('must not fetch'); } });
    mkdirSync(dlDir(r.home), { recursive: true });
    writeFileSync(join(dlDir(r.home), FILE), BYTES);
    expect(await r.u.update((t) => { said.push(t); })).toMatch(/^⏳ kg · Beeper 4\.3\.229 → 4\.3\.264/);
    expect(said).toEqual([]);
    expect(r.tool[0]).toEqual({ dryRun: true, restartOnly: false, installer: join(dlDir(r.home), FILE), sha512: b64(BYTES) });
  });

  it('a file that does not match (cut short) is downloaded again', async () => {
    const fetched = [];
    const r = rig({ detect: KG, fetchImpl: serving(BYTES, fetched) });
    mkdirSync(dlDir(r.home), { recursive: true });
    writeFileSync(join(dlDir(r.home), FILE), BYTES.subarray(0, 4));
    expect(await r.u.update()).toMatch(/^⏳ /);
    expect(fetched).toHaveLength(1);
    expect(readFileSync(join(dlDir(r.home), FILE))).toEqual(BYTES);
  });

  it('a second /update beeper while it downloads is refused as under way', async () => {
    let open;
    const gate = new Promise((res) => { open = res; });
    const r = rig({ detect: KG, fetchImpl: async () => { await gate; return new Response(BYTES); } });
    const first = r.u.update();
    await flush();
    expect(await r.u.update()).toBe('kg · a Beeper update is already under way');
    open();
    expect(await first).toMatch(/^⏳ /);
  });

  it('a feed without an installer url and sha512: one line, nothing fetched', async () => {
    const r = rig({ detect: () => ({ ...KG(), latest: { version: '4.3.264', date: null, url: null, sha512: null } }) });
    expect(await r.u.update()).toBe('kg · Beeper 4.3.264 not downloaded: the update feed names no installer url and sha512');
    expect(r.calls).toEqual(['detect']);
  });

  it('downloaded (Beeper\'s own pending file) is today\'s path: no fetch, no -Installer', async () => {
    const r = rig({ fetchImpl: async () => { throw new Error('must not fetch'); } });
    await r.u.update();
    await r.runDrain();
    expect(r.tool.map((o) => o.installer)).toEqual([undefined, undefined]);
  });

  it('the tool gets -Installer <path> -Sha512 <b64>, dry run and real run alike', async () => {
    const argvs = [];
    const spawn = (exe, args) => {
      argvs.push(args);
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.kill = () => {};
      setTimeout(() => { c.stdout.emit('data', '{"ok":true}\n'); c.emit('exit', 0); c.emit('close', 0); }, 0);
      return c;
    };
    const home = tmp(), exe = join(home, FILE);
    await runToolDry({ repoRoot: ROOT, home, installer: exe, sha512: 'abc=', spawn });
    await runTool({ repoRoot: ROOT, home, relaunchApp: true, installer: exe, sha512: 'abc=', spawn, readFileImpl: async () => '{"ok":true}' });
    await runToolDry({ repoRoot: ROOT, home, spawn });
    expect(argvs[0].slice(-5)).toEqual(['-DryRun', '-Installer', exe, '-Sha512', 'abc=']);
    expect(argvs[1].slice(-5)).toEqual(['-RelaunchApp', '-Installer', exe, '-Sha512', 'abc=']);
    expect(argvs[2]).not.toContain('-Installer');
  });
});

// Linux (the docker node): Beeper unpacked from its AppImage — the image's copy in /opt/beeper, updates
// unpacked onto the volume as $EGPT_HOME/beeper/<version>/. Same service, same states; only the seams differ.
const desktop = (v) => `[Desktop Entry]\nName=Beeper\nX-AppImage-Version=${v}\n`;
const exe = (path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '', { mode: 0o755 }); };
// A home with the image's Beeper at <home>/opt-beeper and `volume` versions unpacked under <home>/beeper.
function linuxHome({ image = '4.3.229', volume = [] } = {}) {
  const home = tmp(), imageDir = join(home, 'opt-beeper');
  mkdirSync(imageDir);
  if (image) writeFileSync(join(imageDir, 'beepertexts.desktop'), desktop(image));
  for (const v of volume) exe(join(home, 'beeper', v, 'beepertexts'));
  return { home, imageDir };
}
const volumeOf = (home) => readdirSync(join(home, 'beeper')).sort();
const APPIMAGE = 'Beeper-4.3.334-x86_64.AppImage';

describe('linux — detection: the version the entrypoint WOULD launch', () => {
  it('the newest unpacked on the volume (by version, not by name), else the image\'s', async () => {
    expect(await readInstalledLinux(linuxHome({ volume: ['4.3.99', '4.3.100', '4.3.264'] }))).toBe('4.3.264');
    expect(await readInstalledLinux(linuxHome({ image: '4.3.20', volume: ['4.3.99', '4.3.100'] }))).toBe('4.3.100');
    expect(await readInstalledLinux(linuxHome({ image: '4.3.229' }))).toBe('4.3.229');
  });

  it('the image wins when its version is newer than every copy on the volume (a rebuilt image)', async () => {
    expect(await readInstalledLinux(linuxHome({ image: '4.3.500', volume: ['4.3.264', '4.3.334'] }))).toBe('4.3.500');
    expect(await readInstalledLinux(linuxHome({ image: '4.3.229', volume: ['4.3.264'] }))).toBe('4.3.264');
  });

  it('readInstalledVersion on linux is that rule, from the home it is given', async () => {
    expect(await readInstalledVersion({ platform: 'linux', home: linuxHome({ volume: ['999.0.0'] }).home })).toBe('999.0.0');
  });

  it('a directory the entrypoint could not launch does not count: no executable, a temp name, a file', async () => {
    const { home, imageDir } = linuxHome({ volume: ['4.3.264'] });
    mkdirSync(join(home, 'beeper', '4.3.400'));
    mkdirSync(join(home, 'beeper', '.extract-abc', 'squashfs-root'), { recursive: true });
    writeFileSync(join(home, 'beeper', '4.3.500'), '');
    expect(await readInstalledLinux({ home, imageDir })).toBe('4.3.264');
  });

  it('nothing anywhere: null', async () => {
    expect(await readInstalledLinux(linuxHome({ image: null }))).toBe(null);
  });

  it('detect() on linux asks the feed for platform=linux, reads the volume, and has no pending download', async () => {
    const { home } = linuxHome({ volume: ['4.3.264'] });
    const feeds = [];
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.hostname === 'api.beeper.com') { feeds.push(u.searchParams.get('platform')); return { status: 200, json: async () => ({ version: '4.3.334', url: `https://example.invalid/builds/${APPIMAGE}`, sha512: 'c2hh' }) }; }
      if (u.port === '23373' && u.pathname === '/v1/info') return { status: 200, json: async () => ({ app: { version: '4.3.229' } }) };
      throw new Error('ECONNREFUSED');
    };
    const d = await detect({}, { fetchImpl, platform: 'linux', home });
    expect(feeds).toEqual(['linux']);
    expect(d.installed).toBe('4.3.264');
    expect(d.pending).toBe(null);
    expect(d.running).toEqual([{ name: null, port: 23373, version: '4.3.229' }]);
    expect(d.latest).toMatchObject({ version: '4.3.334', url: `https://example.invalid/builds/${APPIMAGE}` });
    expect(stateOf(d)).toBe('restart-needed');   // the volume's 4.3.264 is newer than the running 4.3.229
    await detect({}, { fetchImpl, platform: 'win32', installedVersion: async () => '4.3.229', localAppData: tmp() });
    expect(feeds).toEqual(['linux', 'win32']);   // windows still asks for its own build
  });
});

describe('linux — the dry run: does the image launch Beeper from the volume?', () => {
  const REFUSED = { ok: false, step: 'entrypoint', error: 'this image launches Beeper from /opt/beeper only', remedy: 'rebuild the image (docker/aws/build-push.sh) once' };

  it('an entrypoint without the marker is refused, with the one-time rebuild as the remedy', async () => {
    const entrypoint = join(tmp(), 'egpt-entrypoint');
    writeFileSync(entrypoint, '#!/bin/bash\nkeep_running beeper /opt/beeper/beepertexts --no-sandbox\n');
    expect(await runLinuxDry({ entrypoint })).toEqual(REFUSED);
    expect(refusalText(REFUSED)).toBe('this image launches Beeper from /opt/beeper only — rebuild the image (docker/aws/build-push.sh) once');
  });

  it('no entrypoint file at all is refused too', async () => {
    expect(await runLinuxDry({ entrypoint: join(tmp(), 'absent') })).toEqual(REFUSED);
  });

  it('an entrypoint with the marker plans the volume flow', async () => {
    const entrypoint = join(tmp(), 'egpt-entrypoint');
    writeFileSync(entrypoint, `#!/bin/bash\n${ENTRYPOINT_MARKER} {\n  echo x\n}\n`);
    expect(await runLinuxDry({ entrypoint })).toEqual({ ok: true, flow: 'volume' });
  });
});

describe('linux — docker/entrypoint.sh launches the newest Beeper, on every relaunch', () => {
  const script = readFileSync(join(ROOT, 'docker', 'entrypoint.sh'), 'utf8');

  it('carries the marker the dry run looks for', () => expect(script).toContain(ENTRYPOINT_MARKER));

  it('/opt/beeper is named once, in beeper_bin; both launch paths ask beeper_bin', () => {
    expect(script.match(/\/opt\/beeper/g)).toHaveLength(1);
    expect(script).toMatch(/beeper_run\(\) \{[^}]*"\$\(beeper_bin\)"/);
    expect(script).toMatch(/keep_running beeper beeper_single/);
    expect(script).toMatch(/beeper_single\(\) \{[^}]*"\$\(beeper_bin\)"/);
  });

  // One rule, two implementations (beeper_bin here, readInstalledLinux in beeper-update.mjs): the highest version
  // among the image's and the volume's launchable copies; a tie is the image's. want: 'image' | a volume version.
  const RULE = [
    { why: 'neither', image: null, volume: [], want: 'image' },
    { why: 'the image alone', image: '4.3.229', volume: [], want: 'image' },
    { why: 'the volume alone (no image desktop file)', image: null, volume: ['4.3.9'], want: '4.3.9' },
    { why: 'by version, not by name: 4.3.100 beats 4.3.60 and 4.3.9', image: '4.3.60', volume: ['4.3.9', '4.3.100', '4.3.50'], want: '4.3.100' },
    { why: 'volume copies older than the image lose', image: '4.3.60', volume: ['4.3.9', '4.3.50'], want: 'image' },
    { why: 'a rebuilt image newer than the whole volume wins', image: '4.3.500', volume: ['4.3.264', '4.3.334'], want: 'image' },
    { why: 'a tie is the image\'s', image: '4.3.600', volume: ['4.3.600'], want: 'image' },
    { why: 'not launchable: no executable, a file, a non-version name, a temp name', image: '4.3.60', volume: ['4.3.100'], junk: true, want: '4.3.100' },
  ];

  it.skipIf(process.platform === 'win32')('beeper_bin and readInstalledLinux agree on every case of the rule', async () => {
    const fn = /^beeper_bin\(\) \{[\s\S]*?^\}/m.exec(script)?.[0];
    expect(fn).toBeTruthy();
    for (const c of RULE) {
      const { home, imageDir } = linuxHome(c);
      if (c.junk) {
        mkdirSync(join(home, 'beeper', '4.3.900'));                          // no beepertexts
        writeFileSync(join(home, 'beeper', '4.3.901'), '');                  // a file
        exe(join(home, 'beeper', 'latest', 'beepertexts'));                  // not a version
        exe(join(home, 'beeper', '.extract-x', 'squashfs-root', 'beepertexts'));
      }
      const bash = spawnSync('bash', ['-c', `${fn.replaceAll('/opt/beeper', imageDir)}\nbeeper_bin`], { env: { PATH: process.env.PATH, EGPT_HOME: home }, encoding: 'utf8' }).stdout.trim();
      expect(bash, `bash: ${c.why}`).toBe(c.want === 'image' ? join(imageDir, 'beepertexts') : join(home, 'beeper', c.want, 'beepertexts'));
      expect(await readInstalledLinux({ home, imageDir }), `ts: ${c.why}`).toBe(c.want === 'image' ? c.image : c.want);
    }
  });
});

describe('linux — the install and the restart, through injected seams', () => {
  // The feed's AppImage at its download place; extract() unpacks a Beeper of version `unpacks`.
  function install({ image = '4.3.229', volume = [], unpacks = '4.3.334', running, capMs, extractThrows = null } = {}) {
    const { home, imageDir } = linuxHome({ image, volume });
    const dl = join(home, 'state', 'beeper-update');
    const installer = join(dl, APPIMAGE);
    mkdirSync(dl, { recursive: true });
    writeFileSync(installer, 'appimage bytes');
    const events = [];
    let clock = 0, polls = 0;
    const seams = {
      home, imageDir, installer,
      extract: async (file, cwd) => {
        events.push(`extract:${file === installer}`);
        if (extractThrows) throw new Error(extractThrows);
        exe(join(cwd, 'squashfs-root', 'beepertexts'));
        writeFileSync(join(cwd, 'squashfs-root', 'beepertexts.desktop'), desktop(unpacks));
      },
      mains: async () => [101, 102],
      kill: (pid) => events.push(`kill:${pid}`),
      // before the kill: the old version; after it: running(poll), by default the new one from the third answer on
      running: async () => {
        if (!events.some((e) => e.startsWith('kill'))) return [{ name: 'primary', port: 23373, version: '4.3.229' }, { name: 'secondary', port: 23374, version: '4.3.229' }];
        polls += 1;
        return running ? running(polls) : [{ name: 'primary', port: 23373, version: polls < 3 ? '4.3.229' : unpacks }, { name: 'secondary', port: 23374, version: polls < 3 ? null : unpacks }];
      },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      capMs,
    };
    return { seams, events, home };
  }

  it('unpacks the AppImage onto the volume, kills the Beeper mains, waits for the new version, then prunes to two', async () => {
    const t = install({ volume: ['4.3.100', '4.3.200', '4.3.264'] });
    const r = await runLinux(t.seams);
    expect(r).toEqual({ ok: true, restartSec: 10, connections: [{ name: 'primary', status: 'ok' }, { name: 'secondary', status: 'ok' }] });
    expect(t.events).toEqual(['extract:true', 'kill:101', 'kill:102']);   // unpacked before anything is killed
    expect(volumeOf(t.home)).toEqual(['4.3.264', '4.3.334']);             // the newest two; no temp name left
    expect(readFileSync(join(t.home, 'beeper', '4.3.334', 'beepertexts.desktop'), 'utf8')).toBe(desktop('4.3.334'));
    expect(readdirSync(join(t.home, 'state', 'beeper-update'))).toEqual([]);   // the AppImage is deleted
    expect(await readInstalledLinux({ home: t.home, imageDir: t.seams.imageDir })).toBe('4.3.334');
    expect(resultLine('nu', { from: '4.3.229', to: '4.3.334', result: r })).toBe('🔄 nu · Beeper 4.3.229 → 4.3.334 · restarted in 10 s · primary ✓ · secondary ✓');
  });

  it('a Beeper that never reports the new version: FAILED at restart after the cap, nothing pruned', async () => {
    const t = install({ volume: ['4.3.100', '4.3.264'], running: () => [{ name: 'primary', port: 23373, version: '4.3.229' }, { name: 'secondary', port: 23374, version: null }], capMs: 180_000 });
    const r = await runLinux(t.seams);
    expect(r).toEqual({
      ok: false, step: 'restart', error: 'not every Beeper reported 4.3.334 within 3 min', restartSec: 180,
      connections: [{ name: 'primary', status: 'still 4.3.229' }, { name: 'secondary', status: 'still down' }],
    });
    expect(volumeOf(t.home)).toEqual(['4.3.100', '4.3.264', '4.3.334']);   // pruning waits for a good restart
    expect(resultLine('nu', { from: '4.3.229', to: '4.3.334', result: r })).toBe('🔄 nu · Beeper 4.3.229 → 4.3.334 · FAILED at restart: not every Beeper reported 4.3.334 within 3 min · restarted in 180 s · primary ✗ still 4.3.229 · secondary ✗ still down');
  });

  it('a failed unpack: FAILED at extract, no process touched, no temp directory, the download kept for a retry', async () => {
    const t = install({ volume: ['4.3.264'], extractThrows: 'squashfs: no space left on device' });
    expect(await runLinux(t.seams)).toEqual({ ok: false, step: 'extract', error: 'squashfs: no space left on device' });
    expect(t.events).toEqual(['extract:true']);
    expect(volumeOf(t.home)).toEqual(['4.3.264']);
    expect(readdirSync(join(t.home, 'state', 'beeper-update'))).toEqual([APPIMAGE]);
  });

  it('an AppImage that unpacks without a version is refused, not installed', async () => {
    const t = install();
    const r = await runLinux({ ...t.seams, extract: async (file, cwd) => { exe(join(cwd, 'squashfs-root', 'beepertexts')); } });
    expect(r).toEqual({ ok: false, step: 'extract', error: `${APPIMAGE} unpacked without an X-AppImage-Version` });
    expect(t.events).toEqual([]);
    expect(volumeOf(t.home)).toEqual([]);
  });

  it('stale .extract-* directories from a crashed unpack are gone before the next one extracts', async () => {
    const t = install({ volume: ['4.3.264'] });
    mkdirSync(join(t.home, 'beeper', '.extract-crashed', 'squashfs-root'), { recursive: true });
    writeFileSync(join(t.home, 'beeper', '.extract-crashed', 'squashfs-root', 'big'), 'x');
    const seen = [];
    const r = await runLinux({ ...t.seams, extract: async (file, cwd) => { seen.push(readdirSync(join(t.home, 'beeper')).filter((n) => n.startsWith('.extract-')).length); return t.seams.extract(file, cwd); } });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([1]);                                   // only this unpack's own directory
    expect(volumeOf(t.home)).toEqual(['4.3.264', '4.3.334']);    // and none left behind
  });

  it('restart only (restart-needed): no unpack; waits for the version the volume already holds', async () => {
    const t = install({ volume: ['4.3.264'], unpacks: '4.3.264' });
    const { installer, ...seams } = t.seams;
    const r = await runLinux({ ...seams, extract: async () => { throw new Error('must not unpack'); } });
    expect(r.ok).toBe(true);
    expect(t.events).toEqual(['kill:101', 'kill:102']);
    expect(volumeOf(t.home)).toEqual(['4.3.264']);
    expect(readdirSync(join(t.home, 'state', 'beeper-update'))).toEqual([APPIMAGE]);   // not an install: nothing deleted
  });

  it('beeperMains: the beepertexts main processes of the image and the volume, never their --type= children or anything else', async () => {
    const proc = tmp();
    const put = (pid, ...argv) => { mkdirSync(join(proc, String(pid))); writeFileSync(join(proc, String(pid), 'cmdline'), `${argv.join('\0')}\0`); };
    put(29, '/opt/beeper/beepertexts', '--no-sandbox', '--pas-port=23373');
    put(35, '/home/egpt/.egpt/beeper/4.3.334/beepertexts', '--no-sandbox', '--pas-port=23374');
    put(51, '/opt/beeper/beepertexts', '--type=zygote', '--no-sandbox');
    put(171, '/home/egpt/.egpt/beeper/4.3.334/beepertexts', '--type=gpu-process');
    put(146, '/opt/beeper/chrome_crashpad_handler', '--monitor-self');
    put(300, '/usr/bin/other/beepertexts', '--no-sandbox');
    put(301, 'node', 'egpt-daemon.mjs');
    mkdirSync(join(proc, 'self'));
    mkdirSync(join(proc, '400'));   // gone: no cmdline
    expect((await beeperMains(['/opt/beeper', '/home/egpt/.egpt/beeper'], proc)).sort((a, b) => a - b)).toEqual([29, 35]);
  });
});

describe('linux — the same service: states, drain, restart state, lines', () => {
  const LFILE = 'Beeper-4.3.264-x86_64.AppImage';
  const FEED = () => ({
    installed: '4.3.229', pending: null,
    running: [{ name: 'primary', port: 23373, version: '4.3.229' }, { name: 'secondary', port: 23374, version: '4.3.229' }],
    latest: { version: '4.3.264', date: null, url: `https://example.invalid/builds/${LFILE}`, sha512: b64(BYTES) },
  });

  it('auto (the default): the available version is downloaded, then the SAME drain / start line / restart state / ONE result line', async () => {
    const r = rig({ platform: 'linux', node: 'nu', method: 'auto', detect: FEED, fetchImpl: serving(BYTES) });
    expect(await r.u.check()).toBe('available');
    expect(r.posts).toEqual([]);   // no "downloaded" notice: Beeper downloaded nothing of its own
    expect(r.calls.filter((c) => c === 'drain')).toHaveLength(1);
    const path = join(r.home, 'state', 'beeper-update', LFILE);
    expect(readFileSync(path)).toEqual(BYTES);
    await r.runDrain();
    expect(r.calls.slice(r.calls.indexOf('drain') + 1)).toEqual(['post:🔄', 'beeperRestart:true', 'run', 'beeperRestart:false', 'readLog', 'edit']);
    expect(r.tool).toEqual([
      { dryRun: true, restartOnly: false, installer: path, sha512: b64(BYTES) },
      { restartOnly: false, relaunchApp: false, installer: path, sha512: b64(BYTES) },
    ]);
    expect(r.posts[0]).toMatch(/^🔄 nu · Beeper 4\.3\.229 → 4\.3\.264 · restarting for update… ⟦bu-nu-/);
    expect(r.edits[0].t).toBe('🔄 nu · Beeper 4.3.229 → 4.3.264 · restarted in 72 s · primary ✓ · secondary ✓');
    await r.u.check();
    expect(r.calls.filter((c) => c === 'drain')).toHaveLength(1);   // once per version
  });

  it('the shared auto rule: an available version is installed by itself on windows too; Beeper\'s own download of it later is still tried', async () => {
    let d = FEED();
    const r = rig({ method: 'auto', plan: { ok: false, step: 'permission', error: 'x', remedy: 'y' }, detect: () => d, fetchImpl: serving(BYTES) });
    await r.u.check();
    expect(r.posts).toEqual(['kg · Beeper 4.3.264 not installed: needs elevation: y']);   // refused, said once
    d = { ...REVE(), pending: { version: '4.3.264', adminRequired: false }, latest: { version: '4.3.264' } };
    const ok = rig({ method: 'auto', home: r.home, detect: () => d });
    await ok.u.check();
    expect(ok.calls.filter((c) => c === 'drain')).toHaveLength(1);   // 'downloaded' 4.3.264 is a new attempt, not the refused 'available' one
  });

  it('manual: the same check installs nothing by itself', async () => {
    const r = rig({ platform: 'linux', node: 'nu', method: 'manual', detect: FEED });
    expect(await r.u.check()).toBe('available');
    expect(r.calls).toEqual(['detect']);
    expect(r.posts).toEqual([]);
  });

  it('/update beeper on linux plans and runs; the reply names the flow', async () => {
    const r = rig({ platform: 'linux', node: 'nu', detect: FEED, fetchImpl: serving(BYTES), plan: { ok: true, flow: 'volume' } });
    expect(await r.u.update()).toBe('⏳ nu · Beeper 4.3.229 → 4.3.264: restarting Beeper for the update once turns finish (about a minute, volume flow); the result goes to log_to_group');
  });

  it('the image without the new entrypoint: refused ONCE per version, nothing drained', async () => {
    const entrypoint = join(tmp(), 'egpt-entrypoint');
    writeFileSync(entrypoint, '#!/bin/bash\n');
    const r = rig({ platform: 'linux', node: 'nu', method: 'auto', detect: FEED, fetchImpl: serving(BYTES), plan: await runLinuxDry({ entrypoint }) });
    await r.u.check();
    await r.u.check();
    expect(r.posts).toEqual(['nu · Beeper 4.3.264 not installed: this image launches Beeper from /opt/beeper only — rebuild the image (docker/aws/build-push.sh) once']);
    expect(r.calls).not.toContain('drain');
  });

  it('restart-needed on linux: restart only, no download', async () => {
    const r = rig({ platform: 'linux', node: 'nu', method: 'auto', detect: () => ({ ...FEED(), installed: '4.3.264', latest: { version: '4.3.264' } }), fetchImpl: async () => { throw new Error('must not fetch'); } });
    expect(await r.u.check()).toBe('restart-needed');
    await r.runDrain();
    expect(r.tool).toEqual([{ dryRun: true, restartOnly: true }, { restartOnly: true, relaunchApp: false }]);
    expect(r.edits[0].t).toBe('🔄 nu · Beeper 4.3.229 → 4.3.264 · restarted in 72 s · primary ✓ · secondary ✓');
  });

  describe('pending() — what the operator could apply now', () => {
    it('available / downloaded / restart-needed: { from, to, hint }', async () => {
      expect(await rig({ platform: 'linux', detect: FEED }).u.pending()).toEqual({ from: '4.3.229', to: '4.3.264', hint: '/e update beeper' });
      expect(await rig().u.pending()).toEqual({ from: '4.3.176', to: '4.3.209', hint: '/e update beeper' });
      expect(await rig({ platform: 'linux', detect: () => ({ ...FEED(), installed: '4.3.264', latest: { version: '4.3.264' } }) }).u.pending()).toEqual({ from: '4.3.229', to: '4.3.264', hint: '/e update beeper' });
    });

    it('up to date, blocked, or method none: null', async () => {
      expect(await rig({ detect: () => ({ ...REVE(), pending: null, latest: { version: '4.3.176' } }) }).u.pending()).toBe(null);
      expect(await rig({ detect: () => ({ ...REVE(), pending: { version: '4.3.209', adminRequired: true } }) }).u.pending()).toBe(null);
      const none = rig({ platform: 'linux', method: 'none', detect: FEED });
      expect(await none.u.pending()).toBe(null);
      expect(none.calls).toEqual([]);   // none: no checks
    });

    it('changes nothing: no drain, no download, no line', async () => {
      const r = rig({ platform: 'linux', detect: FEED, fetchImpl: async () => { throw new Error('must not fetch'); } });
      await r.u.pending();
      expect(r.calls).toEqual(['detect']);
      expect(r.u.busy()).toBe(false);
    });
  });
});

describe('the Beeper handover hold — /beeper-hold on|off through the ingest box', () => {
  const restarts = (calls) => calls.filter((c) => c.startsWith('beeperRestart'));

  it('holdLine parses exactly on / off; lifecycleExit ignores it', () => {
    expect(holdLine('/beeper-hold on')).toBe(true);
    expect(holdLine(' /beeper-hold off\n')).toBe(false);
    for (const l of ['/beeper-hold', '/beeper-hold ON', '/beeper-hold on now', '/restart', '', null]) expect(holdLine(l)).toBe(null);
    expect(lifecycleExit('/beeper-hold on')).toBe(null);
    expect(lifecycleExit('/beeper-hold off')).toBe(null);
  });

  it('on then off: the restart state once each way, busy in between', async () => {
    const r = rig();
    expect(await r.u.hold(true)).toBe(true);
    expect(r.u.busy()).toBe(true);
    expect(await r.u.hold(false)).toBe(true);
    expect(r.u.busy()).toBe(false);
    expect(r.calls).toEqual(['beeperRestart:true', 'beeperRestart:false']);
  });

  it('a second hold while held is refused', async () => {
    const r = rig();
    await r.u.hold(true);
    expect(await r.u.hold(true)).toBe(false);
    expect(restarts(r.calls)).toEqual(['beeperRestart:true']);
    expect(r.lines).toContain('hold refused: already held');
    await r.u.hold(false);
  });

  it('refused during an update; off during an update leaves its restart state alone', async () => {
    let open;
    const gate = new Promise((res) => { open = res; });
    const calls = [];
    const u = createBeeperUpdate({
      getConfig: () => ({ node_name: 'kg' }), platform: 'win32', home: tmp(), now: () => 0,
      detect: async () => REVE(), dryRun: async () => ({ ok: true, flow: 'services' }),
      run: async () => { calls.push('run'); await gate; return { ok: true }; },
      drain: (fn) => fn(),
      beeperRestart: async (on) => { calls.push(`beeperRestart:${on}`); },
    });
    await u.update();
    for (let i = 0; i < 5; i++) await flush();
    expect(calls).toEqual(['beeperRestart:true', 'run']);   // the update is mid-tool
    expect(await u.hold(true)).toBe(false);
    expect(await u.hold(false)).toBe(false);
    expect(calls).toEqual(['beeperRestart:true', 'run']);
    expect(u.busy()).toBe(true);
    open();
    await u.idle();
    expect(calls).toEqual(['beeperRestart:true', 'run', 'beeperRestart:false']);
    expect(u.busy()).toBe(false);
  });

  it('/update beeper while held refuses with the handover line and runs nothing; the auto check skips', async () => {
    const r = rig({ method: 'auto' });
    await r.u.hold(true);
    expect(await r.u.update()).toBe('kg · a Beeper handover is under way');
    await r.u.check();
    expect(r.calls).not.toContain('dryRun');
    expect(r.calls).not.toContain('drain');
    expect(restarts(r.calls)).toEqual(['beeperRestart:true']);
    await r.u.hold(false);
  });

  it('the cap releases a hold nobody released', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const r = rig();
      await r.u.hold(true);
      await vi.advanceTimersByTimeAsync(3 * 60_000 - 1);
      expect(r.u.busy()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(r.calls).toEqual(['beeperRestart:true', 'beeperRestart:false']);
      expect(r.u.busy()).toBe(false);
      expect(r.lines).toContain('hold released by its 180 s cap');
      expect(await r.u.hold(false)).toBe(false);   // nothing left to release
    } finally { vi.useRealTimers(); }
  });

  it('a failure entering the state clears it and refuses', async () => {
    const calls = [];
    const u = createBeeperUpdate({
      getConfig: () => ({ node_name: 'kg' }), platform: 'win32', home: tmp(),
      beeperRestart: async (on) => { calls.push(`beeperRestart:${on}`); if (on) throw new Error('bridge gone'); },
    });
    expect(await u.hold(true)).toBe(false);
    expect(calls).toEqual(['beeperRestart:true', 'beeperRestart:false']);
    expect(u.busy()).toBe(false);
  });
});

describe('the lines', () => {
  it('the result line: success, failure, a connection that did not come back', () => {
    expect(resultLine('kg', { from: '4.3.176', to: '4.3.209', result: { ok: true, restartSec: 72, connections: [{ name: 'primary', status: 'ok' }, { name: 'secondary', status: 'ok' }] } }))
      .toBe('🔄 kg · Beeper 4.3.176 → 4.3.209 · restarted in 72 s · primary ✓ · secondary ✓');
    expect(resultLine('kg', { from: '4.3.176', to: '4.3.209', result: { ok: false, step: 'start', error: 'secondary no-port', restartSec: 190, connections: [{ name: 'primary', status: 'ok' }, { name: 'secondary', status: 'no-port' }] } }))
      .toBe('🔄 kg · Beeper 4.3.176 → 4.3.209 · FAILED at start: secondary no-port · restarted in 190 s · primary ✓ · secondary ✗ no-port');
    expect(resultLine('do', { from: '4.3.176', to: '4.3.209', result: { ok: false, step: 'install', error: 'installer exit 2; Beeper.exe is 4.3.176, expected 4.3.209', restartSec: 40, connections: [] } }))
      .toBe('🔄 do · Beeper 4.3.176 → 4.3.209 · FAILED at install: installer exit 2; Beeper.exe is 4.3.176, expected 4.3.209 · restarted in 40 s');
  });

  it('the tool\'s JSON is its last JSON line', () => {
    expect(lastJson('[beeper-update] x\r\n{"ok":true,"flow":"app"}\r\n')).toEqual({ ok: true, flow: 'app' });
    expect(lastJson('[beeper-update] no json here')).toBe(null);
  });
});

describe('the ear probe while Beeper restarts for an update', () => {
  const clock = () => {
    let id = 0; const timers = new Map();
    return { set: (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, clear: (h) => timers.delete(h), fire: async () => { for (const [k, t] of [...timers]) { timers.delete(k); await t.fn(); } }, size: () => timers.size };
  };

  it('starts no probe while paused', async () => {
    const s = clock(); const injected = [];
    let paused = true;
    createEarProbe({ inject: async (t) => injected.push(t), restart: () => {}, everyMs: 60_000, scheduler: s, paused: () => paused });
    await s.fire();
    expect(injected).toEqual([]);
    paused = false;
    await s.fire();
    expect(injected).toHaveLength(1);
  });

  it('a probe in flight when the restart starts gives no verdict — no restart, no alarm', async () => {
    const s = clock(); const restarts = []; const lines = [];
    let paused = false;
    createEarProbe({ inject: async () => true, restart: (why) => restarts.push(why), everyMs: 60_000, timeoutMs: 45_000, scheduler: s, paused: () => paused, onLog: (m) => lines.push(m) });
    await s.fire();            // the probe goes out; its arrival window is armed
    paused = true;             // Beeper restarts for the update
    await s.fire();            // the window elapses
    expect(restarts).toEqual([]);
    expect(lines.some((l) => /EAR DEAF/.test(l))).toBe(false);
    expect(lines).toContain('ear probe: no verdict — Beeper is restarting for an update');
  });
});

// ── the PowerShell half (win32): the plan on recorded states, and the service permission ─────────
const ps = (args) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { encoding: 'utf8', windowsHide: true });
const TOOL = join(ROOT, 'src', 'tools', 'beeper-update.ps1');
const LIB = join(ROOT, 'setup', 'beeper-desktop.ps1');

describe.skipIf(process.platform !== 'win32')('beeper-update.ps1 -DryRun on a recorded state (touches nothing)', () => {
  const svc = (name, running, canControl) => ({ name, running, canControl });
  const state = (over = {}) => ({
    system: false, elevated: false, installed: '4.3.176',
    pending: { installer: 'x.exe', version: '4.3.209', adminRequired: false, sha512Ok: true },
    services: [svc('egpt-beeper-primary', true, true), svc('egpt-beeper-secondary', true, true)],
    appRunning: true, ...over,
  });
  const plan = (s, extra = []) => {
    const dir = tmp();
    const f = join(dir, 'state.json');
    writeFileSync(f, JSON.stringify(s));
    const r = ps(['-File', TOOL, '-StateFile', f, '-LocalAppData', dir, ...extra]);
    rmSync(dir, { recursive: true, force: true });
    return lastJson(r.stdout);
  };

  it('services flow: stop both, close the app, install, start them one at a time, the app last', { timeout: 30_000 }, () => {
    expect(plan(state())).toEqual({ ok: true, dryRun: true, flow: 'services', from: '4.3.176', to: '4.3.209', install: true, stop: ['egpt-beeper-primary', 'egpt-beeper-secondary'], closeApp: true, start: ['egpt-beeper-primary', 'egpt-beeper-secondary'], relaunchApp: true });
  });

  it('-Only: that service alone restarts, the app untouched, only its permission asked', { timeout: 60_000 }, () => {
    const s = state({ services: [svc('egpt-beeper-primary', true, false), svc('egpt-beeper-secondary', true, true)] });
    expect(plan(s, ['-Only', 'secondary'])).toEqual({ ok: true, dryRun: true, flow: 'services', from: '4.3.176', to: '4.3.176', install: false, stop: ['egpt-beeper-secondary'], closeApp: false, start: ['egpt-beeper-secondary'], relaunchApp: false });
    expect(plan(state({ services: [] }), ['-Only', 'secondary'])).toMatchObject({ ok: false, step: 'service', error: 'no running service egpt-beeper-secondary' });
  });

  it('app-only flow: no Beeper service → no stop/start and no permission check', { timeout: 30_000 }, () => {
    expect(plan(state({ services: [] }))).toEqual({ ok: true, dryRun: true, flow: 'app', from: '4.3.176', to: '4.3.209', install: true, stop: [], closeApp: true, start: [], relaunchApp: true });
    // A service that is installed but not running is left alone, and its permission is never asked.
    expect(plan(state({ services: [svc('egpt-beeper-primary', false, false)] }))).toMatchObject({ ok: true, flow: 'app', stop: [], start: [] });
  });

  it('no permission on a running service: refused before anything, the remedy is the grant launcher', { timeout: 30_000 }, () => {
    const r = plan(state({ services: [svc('egpt-beeper-primary', true, true), svc('egpt-beeper-secondary', true, false)] }));
    expect(r).toMatchObject({ ok: false, step: 'permission', error: 'this user may not stop/start egpt-beeper-secondary' });
    expect(r.remedy).toBe(`run ${join(ROOT, 'setup', 'grant-beeper-service-control.cmd')} once as administrator`);
  });

  it('refuses a stale download, a sha512 mismatch, an admin-rights installer, nothing downloaded, and SYSTEM', { timeout: 60_000 }, () => {
    expect(plan(state({ pending: { installer: 'x.exe', version: '4.3.176', adminRequired: false, sha512Ok: true } }))).toMatchObject({ ok: false, step: 'nothing-to-install' });
    expect(plan(state({ pending: { installer: 'x.exe', version: '4.3.209', adminRequired: false, sha512Ok: false } }))).toMatchObject({ ok: false, step: 'sha512' });
    expect(plan(state({ pending: { installer: 'x.exe', version: '4.3.209', adminRequired: true, sha512Ok: true } }))).toMatchObject({ ok: false, step: 'admin-rights' });
    expect(plan(state({ pending: null }))).toMatchObject({ ok: false, step: 'pending' });
    expect(plan(state({ system: true }))).toMatchObject({ ok: false, step: 'identity' });
  });

  it('-RelaunchApp: the app eGPT closed first comes back though it is not running now; -NoRelaunchGui still wins', { timeout: 30_000 }, () => {
    expect(plan(state({ appRunning: false }), ['-RelaunchApp'])).toMatchObject({ ok: true, closeApp: false, relaunchApp: true });
    expect(plan(state({ appRunning: false }))).toMatchObject({ ok: true, closeApp: false, relaunchApp: false });
    expect(plan(state({ appRunning: false }), ['-RelaunchApp', '-NoRelaunchGui'])).toMatchObject({ relaunchApp: false });
  });

  it('-RestartOnly needs no download', { timeout: 30_000 }, () => {
    expect(plan(state({ installed: '4.3.209', pending: null }), ['-RestartOnly'])).toMatchObject({ ok: true, install: false, from: '4.3.209', to: '4.3.209' });
  });

  it('-Installer/-Sha512: that file is the download in place of the pending one; every refusal still applies', { timeout: 60_000 }, () => {
    const dir = tmp();
    const exe = join(dir, FILE);
    writeFileSync(exe, BYTES);
    const own = (sha, f = exe) => ['-Installer', f, '-Sha512', sha];
    // the recorded pending (needs admin) is replaced: version from the file name, adminRequired false
    const blocked = { installer: 'x.exe', version: '4.3.209', adminRequired: true, sha512Ok: true };
    expect(plan(state({ installed: '4.3.229', pending: blocked }), own(b64(BYTES)))).toEqual({ ok: true, dryRun: true, flow: 'services', from: '4.3.229', to: '4.3.264', install: true, stop: ['egpt-beeper-primary', 'egpt-beeper-secondary'], closeApp: true, start: ['egpt-beeper-primary', 'egpt-beeper-secondary'], relaunchApp: true });
    expect(plan(state({ installed: '4.3.229', pending: null }), own(b64(Buffer.from('other'))))).toMatchObject({ ok: false, step: 'sha512' });
    expect(plan(state({ installed: '4.3.229', pending: null }), own(b64(BYTES), join(dir, 'Beeper x64 4.3.265.exe')))).toMatchObject({ ok: false, step: 'sha512' });
    expect(plan(state({ installed: '4.3.264', pending: null }), own(b64(BYTES)))).toMatchObject({ ok: false, step: 'nothing-to-install' });
    expect(plan(state({ installed: '4.3.229', pending: null, system: true }), own(b64(BYTES)))).toMatchObject({ ok: false, step: 'identity' });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe.skipIf(process.platform !== 'win32')('the service permission — one ACE, as SDDL text', () => {
  const NSSM_DEFAULT = 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)';
  const SID = 'S-1-5-21-1111-2222-3333-1001';
  // One powershell start for all the calls: a cold start per call is seconds each under parallel load.
  const run = (...exprs) => ps(['-Command', `. '${LIB}'; ${exprs.join('; ')}`]).stdout.trim().split(/\r?\n/);

  it('grants query + start + stop to the user, inside the DACL, idempotently; revoke restores it', { timeout: 30_000 }, () => {
    const granted = NSSM_DEFAULT.replace('S:(AU', `(A;;CCLCSWRPWPLORC;;;${SID})S:(AU`);
    const out = run(
      `Add-BeeperServiceAce '${NSSM_DEFAULT}' '${SID}'`,
      `Add-BeeperServiceAce '${granted}' '${SID}'`,
      `Test-BeeperServiceAce '${granted}' '${SID}'`,
      `Test-BeeperServiceAce '${NSSM_DEFAULT}' '${SID}'`,
      `Remove-BeeperServiceAce '${granted}' '${SID}'`,
    );
    expect(out).toEqual([granted, granted, 'True', 'False', NSSM_DEFAULT]);
  });
});

// 2026-10-21 17:02: CloseMainWindow cannot reach a window hidden in the tray, so the tool killed
// the operator's Beeper ("6 Beeper processes still up - terminating"): WM_CLOSE goes first since.
// 2026-11-21 (operator): eGPT closes and opens Beeper; an app that only hid is ended, not asked for.
describe('beeper-update.ps1 closes the app through Close-BeeperApp only', () => {
  const src = readFileSync(TOOL, 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  it('the tool kills nothing itself; the app is closed BEFORE any service stops', () => {
    expect(code).not.toMatch(/Stop-Process|\.Kill\(|CloseMainWindow|taskkill/i);
    expect(code.indexOf('Close-BeeperApp ')).toBeGreaterThan(0);
    expect(code.indexOf('Close-BeeperApp ')).toBeLessThan(code.indexOf('Stop-Service $svc'));
  });
  it('Close-BeeperApp: WM_CLOSE first (hidden window included), then the app\'s process trees ended; never a Session 0 Beeper', () => {
    const lib = readFileSync(LIB, 'utf8');
    const fn = lib.slice(lib.indexOf('function Close-BeeperApp('));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('SessionId -ne 0');
    expect(body.indexOf('Close-BeeperAppWindows')).toBeGreaterThan(0);
    expect(body).toMatch(/taskkill\.exe \/PID \$\w+ \/T \/F/);
    expect(body.indexOf('taskkill.exe')).toBeGreaterThan(body.indexOf('Close-BeeperAppWindows'));
    expect(body).not.toMatch(/Stop-Process|\.Kill\(|CloseMainWindow/);
  });
  it('-CloseAppOnly answers before any plan, refusal or service is touched', () => {
    const at = code.indexOf('if ($CloseAppOnly)');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(code.indexOf('Read-MachineState }'));
    expect(at).toBeLessThan(code.indexOf('Stop-Service'));
  });
  it('an app still there after closing and ending it: refused at close-app, nothing stopped, and the line says what to do', () => {
    expect(code).toMatch(/step = 'close-app'; error = 'the Beeper app is still running after closing and ending it'; remedy = 'quit Beeper from its tray icon \(Quit\), then update again'/);
    expect(resultLine('kg', { from: '4.3.209', to: '4.3.229', result: { ok: false, step: 'close-app', error: 'the Beeper app is still running after closing and ending it', remedy: 'quit Beeper from its tray icon (Quit), then update again', connections: [] } }))
      .toBe('🔄 kg · Beeper 4.3.209 → 4.3.229 · FAILED at close-app: the Beeper app is still running after closing and ending it — quit Beeper from its tray icon (Quit), then update again');
  });
});

// kg, eGPT Admin 2026-11-21 14:23: "FAILED at close-app: the Beeper app hid instead of quitting". A throwaway
// window that swallows WM_CLOSE, as Beeper does with "Quit Beeper when closing the main window" off; never Beeper.
describe.skipIf(process.platform !== 'win32')('Close-BeeperApp on an app that only hides', () => {
  it('its process tree is ended: $true, and the process is gone', { timeout: 60_000 }, () => {
    const dir = tmp();
    const form = join(dir, 'hides.ps1');
    writeFileSync(form, [
      'Add-Type -AssemblyName System.Windows.Forms',
      "Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class EatClose : System.Windows.Forms.IMessageFilter { public bool PreFilterMessage(ref System.Windows.Forms.Message m) { return m.Msg == 0x10; } }'; [Windows.Forms.Application]::AddMessageFilter((New-Object EatClose))",
      '$f = New-Object Windows.Forms.Form; $f.ShowInTaskbar = $false; $f.add_Shown({ $f.Hide() })',
      '[Windows.Forms.Application]::Run($f)',
    ].join('\r\n'));
    const drive = join(dir, 'drive.ps1');
    writeFileSync(drive, [
      `. '${LIB}'`,
      `$si = New-Object Diagnostics.ProcessStartInfo 'powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "${form}"'`,
      '$si.UseShellExecute = $false; $si.CreateNoWindow = $true',
      '$p = [Diagnostics.Process]::Start($si)',
      'Start-Sleep -Seconds 4',
      'try {',
      '  $get = { @(Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)") }.GetNewClosure()',
      `  $r = Close-BeeperApp 3 '${join(dir, 'no-profile')}' $get 'WindowsForms10.Window.*'`,
      '  Write-Output "closed=$r exited=$($p.WaitForExit(5000))"',
      '} finally { if (-not $p.HasExited) { $p.Kill() } }',
    ].join('\r\n'));
    const out = ps(['-File', drive]).stdout;
    rmSync(dir, { recursive: true, force: true });
    expect(out).toMatch(/closed=True exited=True/);
  });
});

// dolly 2026-11-15: the relaunch started Beeper.exe with no --user-data-dir (the default profile, an
// extra instance on :23374, not the shared one), and the watcher could not reopen the right one while
// the tool still ran: "FAILED at start: ... primary no-port".
describe('beeper-update.ps1 hands the window back to beeper-window', () => {
  const src = readFileSync(TOOL, 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  it('(d) the relaunch never starts Beeper.exe itself: beeper-window opens the window, on its profile', () => {
    expect(code).not.toMatch(/Start-Process explorer\.exe -ArgumentList "`"\$exe`""/);
    expect(code).toMatch(/Start-Process explorer\.exe -ArgumentList "`"\$windowVbs`""/);
    expect(code).toContain("$windowVbs  = Join-Path $repo 'setup\\beeper-window.vbs'");
  });
  it('(d) the update lock: held while the app is closed, the services stopped, installed and started; released for the relaunch', () => {
    const take = "$updateLock = Open-BeeperClaim (Get-BeeperUpdateLockPath $LocalAppData)";
    const closeOnly = code.slice(code.indexOf('if ($CloseAppOnly)'));
    expect(closeOnly.indexOf(take)).toBeGreaterThan(0);
    expect(closeOnly.indexOf(take)).toBeLessThan(closeOnly.indexOf('Close-BeeperApp '));
    const main = code.slice(code.indexOf('$t0 = Get-Date'));
    expect(main.indexOf(take)).toBeGreaterThan(0);
    expect(main.indexOf(take)).toBeLessThan(main.indexOf('Close-BeeperApp 30'));
    const release = main.indexOf('$updateLock.Dispose()');
    expect(release).toBeGreaterThan(main.lastIndexOf('Start-Service $svc'));
    expect(release).toBeLessThan(main.indexOf('$windowVbs'));
  });
  it('(d) the final check follows each connection to the port it answers on now', () => {
    const wait = code.slice(code.indexOf('function Wait-Connection('));
    expect(wait.slice(0, wait.indexOf('\n}'))).toContain('Find-BeeperPort $Token');
    const lib = readFileSync(LIB, 'utf8');
    expect(lib).toMatch(/function Find-BeeperPort\(\[string\] \$Token\) \{\r?\n  foreach \(\$port in \$BeeperApiPorts\)/);
  });
});

describe('the service installer grants the same ACE on the service it creates', () => {
  const src = readFileSync(join(ROOT, 'setup', 'install-beeper-s0-service.ps1'), 'utf8');
  it('dot-sources the one library and grants after `nssm install`, to the user who ran it (carried through UAC)', () => {
    expect(src).toContain(". (Join-Path $PSScriptRoot 'beeper-desktop.ps1')");
    const install = src.indexOf('& $nssm install $ServiceName');
    const grant = src.indexOf('Set-BeeperServiceAccess -Name $ServiceName -Sid $GrantSid');
    expect(install).toBeGreaterThan(0);
    expect(grant).toBeGreaterThan(install);
    expect(src).toMatch(/\$GrantSid = \[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)\.User\.Value/);
    expect(src).toContain("$a += @('-GrantSid', $GrantSid)");
  });

  it('the standalone script is one file with -Revoke, behind one self-elevating launcher', () => {
    const grant = readFileSync(join(ROOT, 'setup', 'grant-beeper-service-control.ps1'), 'utf8');
    expect(grant).toContain('Set-BeeperServiceAccess -Name $s.Name -Sid $Sid -Revoke:$Revoke -DryRun:$DryRun');
    expect(grant).toContain("-Verb RunAs");
    expect(readFileSync(join(ROOT, 'setup', 'grant-beeper-service-control.cmd'), 'utf8')).toContain('grant-beeper-service-control.ps1');
  });
});

// ── mac: the feed's zip swapped in for Beeper Desktop.app ────────────────────────────────────────
const BEEPER_ID = 'com.automattic.beeper.desktop';
const MAC_APP = 'Beeper Desktop.app';
// The Info.plist the 4.3.334 arm64 zip carries, cut to the two keys read.
const plist = (id, v) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>${id}</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${v}</string>\n</dict>\n</plist>\n`;
function macApp(dir, version, id = BEEPER_ID) {
  const app = join(dir, MAC_APP);
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), plist(id, version));
  writeFileSync(join(app, 'Contents', 'MacOS', 'Beeper Desktop'), '', { mode: 0o755 });
  return app;
}
const bundleVersion = (app) => (/<string>(\d[^<]*)<\/string>/.exec(readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8')) ?? [])[1];

describe('mac — detection: the app bundle', () => {
  it('the first candidate that is Beeper\'s bundle, with its version; none: null', async () => {
    const sys = tmp(), user = tmp();
    macApp(sys, '4.3.229', 'com.example.other');
    macApp(user, '4.3.264');
    const candidates = [join(sys, MAC_APP), join(user, MAC_APP)];
    expect(await findMacApp({ candidates })).toEqual({ app: join(user, MAC_APP), version: '4.3.264' });
    expect(await readInstalledMac({ candidates })).toBe('4.3.264');
    expect(await readInstalledMac({ candidates: [join(tmp(), MAC_APP)] })).toBe(null);
  });

  it('the feed is asked for the Mac\'s own architecture; every other OS stays x64', async () => {
    const asked = [];
    const fetchImpl = async (url) => { const q = new URL(url).searchParams; asked.push(`${q.get('platform')}/${q.get('arch')}`); return { status: 204 }; };
    for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'arm64'], ['win32', 'arm64']]) await readLatest('4.3.229', { fetchImpl, platform, arch });
    expect(asked).toEqual(['darwin/arm64', 'darwin/x64', 'linux/x64', 'win32/x64']);
  });
});

describe('mac — the dry run: the app found, and writable by this process', () => {
  it('a writable bundle plans the bundle flow and leaves no probe behind', async () => {
    const app = macApp(tmp(), '4.3.229');
    expect(await runMacDry({ candidates: [app] })).toEqual({ ok: true, flow: 'bundle' });
    expect(readdirSync(join(app, 'Contents')).sort()).toEqual(['Info.plist', 'MacOS']);
  });

  it('no Beeper app: refused, naming where it looked', async () => {
    const dir = tmp();
    expect(await runMacDry({ candidates: [join(dir, MAC_APP)] })).toEqual({ ok: false, step: 'find-app', error: `no ${MAC_APP} of ${BEEPER_ID} in ${dir}`, remedy: 'install Beeper Desktop there' });
  });

  it('a bundle macOS will not let this process write (App Management): refused, with the setting to grant', async () => {
    const app = macApp(tmp(), '4.3.229');
    const io = { access: async () => {}, writeFile: async () => { throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }); }, rm: async () => {} };
    const r = await runMacDry({ candidates: [app], io });
    expect(r).toEqual({ ok: false, step: 'bundle', error: `${app} is not writable by this process (EPERM)`, remedy: 'give the app that runs eGPT App Management (System Settings → Privacy & Security → App Management)' });
    expect(refusalText(r)).toBe(`${app} is not writable by this process (EPERM) — give the app that runs eGPT App Management (System Settings → Privacy & Security → App Management)`);
  });
});

describe('mac — the Beeper processes', () => {
  const app = '/Applications/Beeper Desktop.app';

  it('macMains: the app\'s own executable, never its helpers or another app; its flags kept for the reopen', async () => {
    const ps = async () => [
      `  412 ${app}/Contents/MacOS/Beeper Desktop`,
      `  518 ${app}/Contents/MacOS/Beeper Desktop --user-data-dir=/Users/user/Library/Application Support/BeeperTexts2 --pas-port=23374`,
      `  420 ${app}/Contents/Frameworks/Beeper Desktop Helper (Renderer).app/Contents/MacOS/Beeper Desktop Helper (Renderer) --type=renderer`,
      `  421 ${app}/Contents/MacOS/Beeper Desktop --type=gpu-process`,
      '  430 /Applications/Other.app/Contents/MacOS/Other',
      `  431 ${app}/Contents/MacOS/Beeper Desktop -psn_0_12345`,
    ].join('\n');
    expect(await macMains(app, { ps })).toEqual([
      { pid: 412, args: [] },
      { pid: 518, args: ['--user-data-dir=/Users/user/Library/Application Support/BeeperTexts2', '--pas-port=23374'] },
      { pid: 431, args: [] },
    ]);
  });

  it('reopenArgs: a plain main as the app itself, one with flags as a new instance with them, each once', () => {
    expect(reopenArgs(app, [{ pid: 1, args: [] }, { pid: 2, args: ['--user-data-dir=/x y'] }, { pid: 3, args: [] }])).toEqual([
      ['-g', '-a', app],
      ['-n', '-g', '-a', app, '--args', '--user-data-dir=/x y'],
    ]);
    expect(reopenArgs(app, [])).toEqual([]);
  });
});

describe('mac — the install and the restart, through injected seams', () => {
  // Beeper Desktop.app at `installed`; the feed's zip in a download folder; unzip() unpacks a bundle of `unpacks`.
  // Two mains, quitting quitMs after their SIGTERM; after the reopen, both report `unpacks` from the third poll.
  function install({ installed = '4.3.229', unpacks = '4.3.334', unpackId = BEEPER_ID, running, capMs, quitMs = 2_000, unzipThrows = null } = {}) {
    const dir = tmp(), dl = tmp();
    const app = macApp(dir, installed);
    const installer = join(dl, 'Beeper-4.3.334-arm64-mac.zip');
    writeFileSync(installer, 'zip bytes');
    const events = [], dead = new Set();
    let clock = 0, polls = 0, termAt = null;
    const seams = {
      installer, candidates: [app],
      unzip: async (zip, stage) => {
        events.push(`unzip:${zip === installer && dirname(stage) === dir}`);
        if (unzipThrows) throw new Error(unzipThrows);
        macApp(stage, unpacks, unpackId);
      },
      mains: async (a) => { events.push(`mains:${a === app}:${bundleVersion(app)}`); return [{ pid: 201, args: [] }, { pid: 202, args: ['--user-data-dir=/u/b'] }]; },
      kill: (pid, sig) => { events.push(`${sig}:${pid}`); if (sig === 'SIGTERM') termAt ??= clock; else dead.add(pid); },
      alive: (pid) => !dead.has(pid) && (termAt == null || clock - termAt < quitMs),
      open: async (args) => { events.push(`open:${args.join(' ')}:${bundleVersion(app)}`); },
      running: async () => {
        if (!events.some((e) => e.startsWith('open'))) return [{ name: 'primary', port: 23373, version: installed }, { name: 'secondary', port: 23374, version: installed }];
        polls += 1;
        return running ? running(polls) : [{ name: 'primary', port: 23373, version: polls < 3 ? null : unpacks }, { name: 'secondary', port: 23374, version: polls < 3 ? null : unpacks }];
      },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      capMs,
    };
    return { seams, events, app, dir, dl };
  }
  const REOPEN = (app, v) => [`open:-g -a ${app}:${v}`, `open:-n -g -a ${app} --args --user-data-dir=/u/b:${v}`];

  it('unzips beside the app, quits the mains, swaps the bundle, reopens them, waits for the new version; the old bundle and the zip go', async () => {
    const t = install();
    const r = await runMac(t.seams);
    expect(r).toEqual({ ok: true, restartSec: 12, connections: [{ name: 'primary', status: 'ok' }, { name: 'secondary', status: 'ok' }] });
    // unzipped before anything quits; the old bundle until they have quit; the new one when they reopen
    expect(t.events).toEqual(['unzip:true', 'mains:true:4.3.229', 'SIGTERM:201', 'SIGTERM:202', ...REOPEN(t.app, '4.3.334')]);
    expect(await readInstalledMac({ candidates: [t.app] })).toBe('4.3.334');
    expect(readdirSync(t.dir)).toEqual([MAC_APP]);   // no stage folder, no old bundle
    expect(readdirSync(t.dl)).toEqual([]);           // the zip is deleted
    expect(resultLine('mac', { from: '4.3.229', to: '4.3.334', result: r })).toBe('🔄 mac · Beeper 4.3.229 → 4.3.334 · restarted in 12 s · primary ✓ · secondary ✓');
  });

  it('a main that does not quit within a minute is killed before the swap', async () => {
    const t = install({ quitMs: Infinity });
    const r = await runMac(t.seams);
    expect(r.ok).toBe(true);
    expect(r.restartSec).toBe(70);
    expect(t.events).toEqual(['unzip:true', 'mains:true:4.3.229', 'SIGTERM:201', 'SIGTERM:202', 'SIGKILL:201', 'SIGKILL:202', ...REOPEN(t.app, '4.3.334')]);
  });

  it('a failed unzip: FAILED at extract, nothing quit, the app as it was, no stage folder, the zip kept for a retry', async () => {
    const t = install({ unzipThrows: 'ditto: No space left on device' });
    expect(await runMac(t.seams)).toEqual({ ok: false, step: 'extract', error: 'ditto: No space left on device' });
    expect(t.events).toEqual(['unzip:true']);
    expect(bundleVersion(t.app)).toBe('4.3.229');
    expect(readdirSync(t.dir)).toEqual([MAC_APP]);
    expect(readdirSync(t.dl)).toEqual(['Beeper-4.3.334-arm64-mac.zip']);
  });

  it('a zip without Beeper\'s bundle is refused, not installed', async () => {
    const t = install({ unpackId: 'com.example.other' });
    expect(await runMac(t.seams)).toEqual({ ok: false, step: 'extract', error: `Beeper-4.3.334-arm64-mac.zip unpacked without ${MAC_APP} of ${BEEPER_ID}` });
    expect(t.events).toEqual(['unzip:true']);
    expect(bundleVersion(t.app)).toBe('4.3.229');
    expect(readdirSync(t.dir)).toEqual([MAC_APP]);
  });

  it('a swap that fails puts the old bundle back and reopens it; the stage goes only once the app is back', async () => {
    const t = install();
    const r = await runMac({ ...t.seams, mains: async (a) => {
      const stage = readdirSync(t.dir).find((n) => n.startsWith('.beeper-update-'));
      rmSync(join(t.dir, stage, MAC_APP), { recursive: true });   // the unzipped bundle gone between the check and the swap
      return t.seams.mains(a);
    } });
    expect(r).toMatchObject({ ok: false, step: 'swap', error: expect.stringMatching(/ENOENT/) });
    expect(t.events).toEqual(['unzip:true', 'mains:true:4.3.229', 'SIGTERM:201', 'SIGTERM:202', ...REOPEN(t.app, '4.3.229')]);
    expect(readdirSync(t.dir)).toEqual([MAC_APP]);
    expect(readdirSync(t.dl)).toEqual(['Beeper-4.3.334-arm64-mac.zip']);   // kept for a retry
  });

  it('a Beeper that never reports the new version: FAILED at restart after the cap', async () => {
    const t = install({ running: () => [{ name: 'primary', port: 23373, version: '4.3.334' }, { name: 'secondary', port: 23374, version: null }], capMs: 180_000 });
    const r = await runMac(t.seams);
    expect(r).toEqual({ ok: false, step: 'restart', error: 'not every Beeper reported 4.3.334 within 3 min', restartSec: 182, connections: [{ name: 'primary', status: 'ok' }, { name: 'secondary', status: 'still down' }] });
    expect(bundleVersion(t.app)).toBe('4.3.334');   // swapped in; the reopen is what failed
  });

  it('restart only (restart-needed): no unzip, the same quit and reopen, waits for the version the bundle holds', async () => {
    const t = install({ installed: '4.3.264', unpacks: '4.3.264' });
    const { installer, ...seams } = t.seams;
    const r = await runMac({ ...seams, unzip: async () => { throw new Error('must not unzip'); } });
    expect(r.ok).toBe(true);
    expect(t.events).toEqual(['mains:true:4.3.264', 'SIGTERM:201', 'SIGTERM:202', ...REOPEN(t.app, '4.3.264')]);
    expect(readdirSync(t.dl)).toEqual(['Beeper-4.3.334-arm64-mac.zip']);   // not an install: nothing deleted
  });

  it('a stage folder a crashed update left beside the app is gone before the next unzip', async () => {
    const t = install();
    mkdirSync(join(t.dir, '.beeper-update-crashed', MAC_APP), { recursive: true });
    const seen = [];
    const r = await runMac({ ...t.seams, unzip: async (zip, stage) => { seen.push(readdirSync(t.dir).filter((n) => n.startsWith('.beeper-update-')).length); return t.seams.unzip(zip, stage); } });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([1]);
    expect(readdirSync(t.dir)).toEqual([MAC_APP]);
  });

  it('the same service on a Mac: the available zip downloaded, planned and run as the bundle flow', async () => {
    const MFILE = 'Beeper-4.3.264-arm64-mac.zip';
    const feed = () => ({ ...KG(), latest: { ...KG().latest, url: `https://example.invalid/builds/${MFILE}` } });
    const r = rig({ platform: 'darwin', node: 'mac', method: 'auto', plan: { ok: true, flow: 'bundle' }, detect: feed, fetchImpl: serving(BYTES) });
    expect(await r.u.check()).toBe('available');
    await r.runDrain();
    const path = join(r.home, 'state', 'beeper-update', MFILE);
    expect(r.tool).toEqual([
      { dryRun: true, restartOnly: false, installer: path, sha512: b64(BYTES) },
      { restartOnly: false, relaunchApp: false, installer: path, sha512: b64(BYTES) },
    ]);
    expect(r.edits[0].t).toBe('🔄 mac · Beeper 4.3.229 → 4.3.264 · restarted in 72 s · primary ✓ · secondary ✓');
  });
});
