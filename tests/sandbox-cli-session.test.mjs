// Locks sandbox-cli-session.mjs: a THIN wrapper over warm-cli-session.mjs's
// resident CLI primitive (Unit 4) that, instead of spawning claude.exe
// directly, spawns powershell.exe running setup/sandbox-logon-launcher.ps1
// (the OS-level isolation for `sandboxed: true`). Same injectable-fake-
// process style as tests/warm-cli-session.test.mjs's fakeClaude() — the fake
// here plays the launcher's role (it's the direct spawn target), speaking
// the identical stream-json protocol claude.exe would, since the launcher's
// whole job is to proxy that protocol through untouched.
import { describe, it, expect, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createSandboxCliSession, resolveSandboxGitBash, spawnBoxedCommand, GIT_BASH_CANDIDATES, BOX_LAUNCHER } from '../src/sandbox-cli-session.mjs';

// Hoisted to module scope 2026-09-06: a sandboxed CCODE session now REFUSES to be created
// without the operator's subscription credential (see the last describe in this file), so every
// ccode fixture here has to carry one. codex/pi are deliberately not guarded and still build
// with no token at all.
const TOKEN = 'sk-ant-oat01-FAKE-TEST-TOKEN-NOT-REAL';

// ...and since 2026-09-11 a ccode fixture also has to carry a STORE ROOT, for the same reason:
// creating the session now CREATES ~/.egpt-jsonl/<threadId> before anything is spawned (see
// sandbox-cli-session.mjs's CONFIG_DIR_ENV). Without an override every run of this file would
// litter the operator's real store with a directory per test. Every ccode fixture below passes
// this; codex/pi build no store at all and are unaffected.
const STORE = mkdtempSync(join(tmpdir(), 'egpt-jsonl-fixture-'));
// A PINNED thread for the argv helpers. Left unpinned, each build mints its own uuid and the
// store path — which is now part of the argv — would differ between two builds the byte-equality
// tests below are comparing.
const THREAD = 'thread-fixed';
const THREAD_STORE = join(STORE, THREAD);

// ...and a THIRD fixture since 2026-09-14: a ccode turn is also handed CLAUDE_CODE_GIT_BASH_PATH,
// which sandbox-cli-session.mjs resolves by existsSync against a candidate list of REAL paths.
// Left to the production list, every argv below would depend on which bashes the box running this
// suite happens to have installed. So the ccode helpers pin the list to one file that certainly
// exists: this one, created here inside the store that afterAll already removes.
const BASH = join(STORE, 'bash.exe');
writeFileSync(BASH, '');
const BASH_CANDIDATES = [BASH];
// A stand-in for the Linux box launcher (/usr/local/sbin/egpt-box), so a linux session can be built here.
const BOX = join(STORE, 'egpt-box');
writeFileSync(BOX, '');
// A candidate whose path ENDS in system32\bash.exe — the WSL launcher's shape. Real enough to
// exist, so the exclusion below is tested against a file that existsSync really does find.
const SYS32_BASH = join(STORE, 'System32', 'bash.exe');
mkdirSync(dirname(SYS32_BASH), { recursive: true });
writeFileSync(SYS32_BASH, '');

afterAll(() => { try { rmSync(STORE, { recursive: true, force: true }); } catch { /* best effort */ } });

// `stderr`: chunks the fake LAUNCHER writes to its stderr right after it is spawned, before any
// turn — the way the real launcher logs its lease/scrub/launch lines ahead of the CLI's first byte.
function fakeLauncherSpawn({ failOn = null, hang = false, sessionId = 'sess-123', stderr = [] } = {}) {
  let turnNo = 0;
  const calls = [];   // { bin, args, opts }
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
    proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
    if (stderr.length) setImmediate(() => { for (const c of stderr) proc.stderr.emit('data', c); });
    proc.killed = false;
    proc.kill = () => { proc.killed = true; };
    proc.stdin = {
      write: (line) => {
        const text = JSON.parse(line).message.content.map((c) => c.text).join('');
        turnNo++;
        if (hang) return;
        setImmediate(() => {
          if (turnNo === 1) proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\n');
          if (failOn && text.includes(failOn)) {
            proc.stderr.emit('data', 'boom\n');
            proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'error_during_execution' }) + '\n');
            return;
          }
          const reply = `echo:${text}`;
          proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(0, 5) } } }) + '\n');
          proc.stdout.emit('data', JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(5) } } }) + '\n');
          proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', result: reply }) + '\n');
        });
      },
      end: () => {},
    };
    return proc;
  };
  return { spawn, calls, spawnCount: () => calls.length };
}

// THE ARGUMENT CONTRACT, in one helper (rewritten 2026-09-05). Every caller-supplied LIST is
// now exactly ONE argv element holding a JSON array — `-InnerArgs '["--print","--verbose"]'`,
// not a bare trailing tail — so the inner argv is READ BACK, never sliced. See
// setup/sandbox-logon-launcher.ps1's PARAMS header for the three binder defects that forced it.
function jsonArgOf(args, flag) {
  const i = args.indexOf(flag);
  expect(i, `${flag} is not in the launcher argv`).toBeGreaterThanOrEqual(0);
  expect(args.filter((a) => a === flag), `${flag} appears more than once`).toHaveLength(1);
  const raw = args[i + 1];
  expect(typeof raw, `${flag}'s value is not a single string element`).toBe('string');
  const parsed = JSON.parse(raw);   // throws (and fails the test) if it is not valid JSON
  expect(Array.isArray(parsed), `${flag} is not a JSON ARRAY: ${raw}`).toBe(true);
  return parsed;
}

const innerArgvOf = (args) => jsonArgOf(args, '-InnerArgs');
// win32: the -SetEnv list rides the launcher's env as EGPT_BOX_SETENV, never its argv. Null when none.
const boxSetEnvOf = (call) => (call.opts?.env?.EGPT_BOX_SETENV === undefined ? null : JSON.parse(call.opts.env.EGPT_BOX_SETENV));

describe('sandbox-cli-session — wraps warm-cli-session with the OS-isolation launcher', () => {
  it('spawns powershell.exe running the launcher with TargetFolder/InnerBin, not claude.exe directly', async () => {
    const f = fakeLauncherSpawn();
    const cwd = process.cwd();   // must exist — warm-cli-session.mjs's spawnProc validates it
    const s = createSandboxCliSession({ spawn: f.spawn, cwd, platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
    await s.turn('hi');

    expect(f.spawnCount()).toBe(1);
    const call = f.calls[0];
    expect(call.bin).toBe('powershell.exe');

    const fileIdx = call.args.indexOf('-File');
    expect(fileIdx).toBeGreaterThanOrEqual(0);
    expect(call.args[fileIdx + 1]).toMatch(/sandbox-logon-launcher\.ps1$/);

    const tfIdx = call.args.indexOf('-TargetFolder');
    expect(tfIdx).toBeGreaterThanOrEqual(0);
    expect(call.args[tfIdx + 1]).toBe(cwd);

    const ibIdx = call.args.indexOf('-InnerBin');
    expect(ibIdx).toBeGreaterThanOrEqual(0);
    expect(typeof call.args[ibIdx + 1]).toBe('string');
    expect(call.args[ibIdx + 1].length).toBeGreaterThan(0);

    // -InnerArgs IS a literal named flag now, carrying the WHOLE inner argv as ONE argv
    // element holding a JSON array. It replaced ValueFromRemainingArguments precisely because
    // a trailing tail is data the PowerShell binder gets to interpret — and it did: it ate the
    // argv's own `--verbose` into [CmdletBinding()]'s common -Verbose switch.
    expect(call.args).toContain('-InnerArgs');
    const innerArgs = innerArgvOf(call.args);
    expect(innerArgs.length).toBeGreaterThan(0);
    expect(innerArgs[0]).toBe('--input-format');
    expect(innerArgs[1]).toBe('stream-json');
    // ...and NOTHING of the inner argv is loose in the launcher argv any more: the element
    // right after -InnerBin <bin> is the -InnerArgs flag itself.
    expect(call.args[ibIdx + 2]).toBe('-InnerArgs');
    expect(call.args[call.args.indexOf('-InnerArgs') + 2]).toBeUndefined();   // -InnerArgs is last

    s.close();
  });

  it('still satisfies turn()/sessionId/streaming exactly like a plain warm-cli-session (thin wrapper)', async () => {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
    const updates = [];
    const r1 = await s.turn('ONE', (t) => updates.push(t));
    const r2 = await s.turn('TWO');
    expect(r1.text).toBe('echo:ONE');
    expect(r2.text).toBe('echo:TWO');
    expect(r1.sessionId).toBe('sess-123');
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(f.spawnCount()).toBe(1);   // ONE resident powershell/launcher/claude tree serves both turns
    s.close();
  });

  it('throws synchronously for an unsupported engine, without spawning anything', () => {
    const f = fakeLauncherSpawn();
    expect(() => createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), engine: 'llama', platform: 'win32' })).toThrow(/llama/);
    expect(f.spawnCount()).toBe(0);
  });

  // engine: 'codex' — createCodexCliSession's own spawn seam (codex-cli-session.mjs line 62:
  // `const _spawn = options.spawn || nodeSpawn;`) receives sandboxSpawn exactly like
  // createWarmCliSession's does, unmodified. codexCliSession spawns `codex app-server --stdio`,
  // NOT the stream-json protocol the fakeLauncherSpawn() stdin-driven fake above speaks — so
  // this test only asserts on the launcher argv shape, not a full turn.
  it("engine: 'codex' — the launcher wraps codex's `app-server --stdio` argv under powershell.exe", () => {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
      proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
      proc.stdin = { write: () => {}, end: () => {} };
      proc.kill = () => {};
      return proc;
    };
    const cwd = process.cwd();
    const s = createSandboxCliSession({ spawn, cwd, engine: 'codex', platform: 'win32' });
    s.turn('hi').catch(() => {});   // fire the spawn; the app-server never replies here, so the turn itself is left pending/uninspected

    expect(calls.length).toBe(1);
    const call = calls[0];
    expect(call.bin).toBe('powershell.exe');
    const ibIdx = call.args.indexOf('-InnerBin');
    expect(ibIdx).toBeGreaterThanOrEqual(0);
    const innerArgs = innerArgvOf(call.args);
    expect(innerArgs).toContain('app-server');
    expect(innerArgs).toContain('--stdio');

    s.close();
  });

  // engine: 'pi' — createPiCliSession's own spawn seam (pi-cli-session.mjs line 30) likewise
  // receives sandboxSpawn unmodified. pi-cli-session speaks the same LF-delimited JSONL protocol
  // the fakeLauncherSpawn() fixture above was built for stream-json, not pi's — so this fake
  // just replies to the FIRST write with an immediate agent_settled, matching pi-cli-session's
  // own onStdout/handleEvent contract closely enough to resolve turn().
  it("engine: 'pi' — the launcher wraps pi's `--mode rpc --offline` argv, and turn() resolves through it", async () => {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
      proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
      proc.stdin = {
        write: () => {
          setImmediate(() => {
            proc.stdout.emit('data', JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }) + '\n');
            proc.stdout.emit('data', JSON.stringify({ type: 'agent_settled' }) + '\n');
          });
        },
        end: () => {},
      };
      proc.kill = () => {};
      return proc;
    };
    const cwd = process.cwd();
    const s = createSandboxCliSession({ spawn, cwd, engine: 'pi', platform: 'win32' });
    const r = await s.turn('hi');
    expect(r.text).toBe('hi');

    expect(calls.length).toBe(1);
    const call = calls[0];
    expect(call.bin).toBe('powershell.exe');
    const ibIdx = call.args.indexOf('-InnerBin');
    expect(ibIdx).toBeGreaterThanOrEqual(0);
    const innerArgs = innerArgvOf(call.args);
    expect(innerArgs).toContain('--mode');
    expect(innerArgs).toContain('rpc');
    expect(innerArgs).toContain('--offline');

    s.close();
  });

  // ── PLATFORM GUARD (operator 2026-09-04). Every test above pins `platform: 'win32'`: they lock
  //    the WINDOWS path, which must stay byte-identical, and pinning it is what lets them keep
  //    doing that on a POSIX runner. The seam still DEFAULTS to the real process.platform (last
  //    test below).
  //
  //    A DEFAULT may be platform-aware — brainpool.mjs's `sandboxed` fallback is (unset at both
  //    tiers = true on win32, false elsewhere). AN EXPLICIT REQUEST MAY NOT BE: reaching this
  //    factory at all means some tier said `sandboxed: true`, so on a non-Windows node it must
  //    fail LOUDLY and BEFORE the spawn — never run the being unsandboxed behind a config key
  //    that claims otherwise, and never leak the bare ENOENT naming a shell binary that an
  //    unguarded spawn used to produce. ──
  for (const [platform, why, extra] of [['darwin', 'Windows- and Linux-only', {}], ['linux', 'is not installed', { boxLauncher: join(STORE, 'no-such-egpt-box') }]]) {
    it(`REPRODUCE-FIRST: an explicit sandboxed:true on ${platform} with no box throws, naming the feature and the fix, WITHOUT spawning`, () => {
      const f = fakeLauncherSpawn();
      let err = null;
      try { createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform, ...extra }); } catch (e) { err = e; }
      expect(err, `a sandboxed session was created on ${platform}, which has no launcher to run`).toBeTruthy();
      expect(err.message).toContain('sandboxed: true');    // the feature, named by its config key
      expect(err.message).toContain(platform);             // ...and why it cannot run here
      expect(err.message).toContain(why);
      expect(err.message).toContain('access_level: regular');   // THE FIX, named in the message itself
      expect(f.spawnCount()).toBe(0);                      // and no ENOENT is possible: nothing was spawned
    });
  }

  it('the platform seam DEFAULTS to the real process.platform (injection is for tests, not a requirement)', () => {
    const f = fakeLauncherSpawn();
    const make = () => createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
    if (process.platform === 'win32') {
      const s = make();                 // the operator's own node: created exactly as before...
      expect(f.spawnCount()).toBe(0);   // ...and still lazy — the launcher spawns on the first turn()
      s.close();
    } else if (process.platform !== 'linux' || !existsSync(BOX_LAUNCHER)) {
      expect(make).toThrow(/Windows- and Linux-only|is not installed/);
      expect(f.spawnCount()).toBe(0);
    }
  });
});

// ── -SetEnv, THE OPERATOR'S SUBSCRIPTION CREDENTIAL (config sandbox_oauth_token, resolved by
//    brainpool.mjs for a SANDBOXED turn only and handed here as options.sandboxOauthToken).
//
//    THE INVARIANT THESE LOCK is not "a -SetEnv appears" — it is that adding the token moves
//    NOTHING ELSE in the launcher argv. So the with-token argv is asserted AGAINST the no-token
//    argv (a real array comparison), never against a hand-copied literal that could drift with
//    the caller.
//
//    THE NO-TOKEN BASELINE MOVED TO `pi` ON 2026-09-06. A ccode session can no longer be built
//    without a token at all — it throws, actionably (last describe in this file) — but -SetEnv
//    is inserted by sandboxSpawn, which is engine-independent, so a pi session exercises the
//    IDENTICAL argv build and still yields a real no-token baseline to diff against. ──
describe('sandbox-cli-session — -SetEnv CLAUDE_CODE_OAUTH_TOKEN (config sandbox_oauth_token)', () => {
  // One turn through the fake launcher; returns the psArgs it was spawned with.
  async function argvFor(extra = {}) {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: THREAD, gitBashCandidates: BASH_CANDIDATES, ...extra });
    await s.turn('hi');
    s.close();
    expect(f.spawnCount()).toBe(1);
    return f.calls[0];
  }

  // The unguarded engine, so the no-token half of the diff is buildable. pi does not speak the
  // stream-json fake above, so the spawn is read SYNCHRONOUSLY — same technique as the codex/pi
  // tests further up: warm/codex/pi all spawn inside turn() before returning the promise.
  function piArgvFor(extra = {}) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
      proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
      proc.stdin = { write: () => {}, end: () => {} };
      proc.kill = () => {};
      return proc;
    };
    // sessionId PINNED: pi mints a random UUID into its own `--session-id` when the caller
    // leaves it null (pi-cli-session.mjs line 110), which would make two argv builds differ by
    // that one element and break the byte comparison this helper exists for.
    const s = createSandboxCliSession({ spawn, cwd: process.cwd(), platform: 'win32', engine: 'pi', sessionId: 'sess-pinned', ...extra });
    s.turn('hi').catch(() => {});
    s.close();
    expect(calls.length).toBe(1);
    return calls[0];
  }

  it('with NO token there is no -SetEnv at all, and -TargetFolder is still followed straight by -InnerBin', () => {
    const { args, opts } = piArgvFor();
    expect(args).not.toContain('-SetEnv');
    expect(opts.env).toBeUndefined();
    const tfIdx = args.indexOf('-TargetFolder');
    expect(args[tfIdx + 2]).toBe('-InnerBin');   // nothing inserted between them
  });

  it('a token puts EXACTLY ["CLAUDE_CODE_OAUTH_TOKEN=<value>"] in EGPT_BOX_SETENV — and changes nothing in the argv', () => {
    const plain = piArgvFor();
    const withTok = piArgvFor({ sandboxOauthToken: TOKEN });
    expect(withTok.args).toEqual(plain.args);            // the WHOLE argv, not a probe for the flag
    expect(boxSetEnvOf(withTok)).toEqual([`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`]);
    expect({ ...withTok.opts, env: undefined }).toEqual({ ...plain.opts, env: undefined });
  });

  it('the ccode argv carries ONE -SetEnv element — the token, this thread\'s store AND its bash — and its inner argv is still the stream-json one', async () => {
    const call = await argvFor();
    // THREE entries since 2026-09-14, still ONE list: a ccode turn is handed its
    // credential, the CLAUDE_CONFIG_DIR of its own jsonl store, and the CLAUDE_CODE_GIT_BASH_PATH
    // its Bash tool spawns (see sandbox-cli-session.mjs). A second -SetEnv FLAG would be the bug;
    // another entry inside the one JSON array is not. FOUR since 2026-09-27: the bash brings
    // MSYS2_PATH_TYPE=inherit with it, so that bash sees the Windows PATH (node among it).
    expect(boxSetEnvOf(call)).toEqual([
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`,
      `CLAUDE_CONFIG_DIR=${THREAD_STORE}`,
      `CLAUDE_CODE_GIT_BASH_PATH=${BASH}`,
      'MSYS2_PATH_TYPE=inherit',
    ]);
    expect(call.args).not.toContain('-SetEnv');
    expect(innerArgvOf(call.args)[0]).toBe('--input-format');
  });

  it('a blank, whitespace-only or non-string token is NOT a credential on the unguarded engines either', () => {
    const plain = piArgvFor();
    for (const junk of ['', '   ', null, undefined, 0, false, {}, ['x']]) {
      expect(piArgvFor({ sandboxOauthToken: junk }), `sandboxOauthToken=${JSON.stringify(junk)} changed the argv`).toEqual(plain);
    }
  });

  it('THE VALUE IS NEVER LOGGED: nothing the session emits through onLog contains the token', async () => {
    const f = fakeLauncherSpawn();
    const logs = [];
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, onLog: (l) => logs.push(String(l)) });
    await s.turn('hi');
    s.close();
    expect(logs.length).toBeGreaterThan(0);                              // the spawn line really was emitted...
    expect(logs.some((l) => l.includes('warm-cli: spawn'))).toBe(true);
    for (const l of logs) expect(l, `a log line leaked the token: ${l}`).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');   // not even the name
  });

  it("engine: 'codex' and 'pi' route through the SAME sandboxSpawn, so both get the setEnv list too", () => {
    for (const engine of ['codex', 'pi']) {
      const calls = [];
      const spawn = (bin, args, opts) => {
        calls.push({ bin, args, opts });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
        proc.stdin = { write: () => {}, end: () => {} };
        proc.kill = () => {};
        return proc;
      };
      const s = createSandboxCliSession({ spawn, cwd: process.cwd(), engine, platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
      s.turn('hi').catch(() => {});
      expect(boxSetEnvOf(calls[0]), `engine ${engine} lost the setEnv list`).toEqual([`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`]);
      expect(calls[0].args).not.toContain('-SetEnv');
      s.close();
    }
  });
});

// ── -SetEnv CLAUDE_CODE_GIT_BASH_PATH — THE SANDBOXED Bash TOOL (operator 2026-09-14).
//
//    THE DEFECT, REPRODUCED as a real leased pool account (reve\egpt-sbx-06, driven through
//    setup/sandbox-logon-launcher.ps1 exactly the way sandboxSpawn drives it): Claude Code does
//    NOT resolve `bash` from PATH — it takes CLAUDE_CODE_GIT_BASH_PATH when set and valid, else
//    the HARDCODED C:\Program Files\Git\bin\bash.exe. Under the sandbox that Git bash dies:
//      bash: *** fatal error - NtCreateDirectoryObject(\Sessions\BNOLINKS\1\msys-2.0S5-<key>): 0xC0000022
//      exit 0xC0000142
//    because a pool account may OPEN an msys installation's object directory but never CREATE
//    one (measured DACL of \Sessions\BNOLINKS\1: Everyone gets QUERY|TRAVERSE, the operator gets
//    CREATE_SUBDIRECTORY), and that directory only exists while a process of that SAME
//    installation is alive in session 1. C:\msys64\usr\bin\bash.exe was measured WORKING from
//    the sandbox for exactly that reason, which is why it is the first candidate.
//
//    THESE LOCK THE CALLER'S HALF: the entry is present for ccode, absent for codex/pi, absent
//    when the node has no bash at all (and then the argv is what it was before this existed), and
//    System32's WSL launcher is never chosen. ──
describe('sandbox-cli-session — -SetEnv CLAUDE_CODE_GIT_BASH_PATH (the sandboxed Bash tool)', () => {
  async function ccodeArgv(extra = {}) {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: THREAD, gitBashCandidates: BASH_CANDIDATES, ...extra });
    await s.turn('hi');
    s.close();
    expect(f.spawnCount()).toBe(1);
    return f.calls[0];
  }

  function otherEngineArgv(engine, extra = {}) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
      proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
      proc.stdin = { write: () => {}, end: () => {} };
      proc.kill = () => {};
      return proc;
    };
    const s = createSandboxCliSession({ spawn, cwd: process.cwd(), platform: 'win32', engine, sessionId: 'sess-pinned', gitBashCandidates: BASH_CANDIDATES, ...extra });
    s.turn('hi').catch(() => {});
    s.close();
    expect(calls.length).toBe(1);
    return calls[0];
  }

  it('REPRODUCE-FIRST: a ccode turn is handed CLAUDE_CODE_GIT_BASH_PATH, in the ONE setEnv list', async () => {
    const call = await ccodeArgv();
    const { args } = call;
    expect(boxSetEnvOf(call)).toContain(`CLAUDE_CODE_GIT_BASH_PATH=${BASH}`);
    // ...and nothing of it is loose where PowerShell's binder could reach it.
    expect(args).not.toContain('CLAUDE_CODE_GIT_BASH_PATH');
    expect(args).not.toContain(BASH);
  });

  // THE BASH WAS THERE AND node WAS NOT (measured 2026-09-27, live on kg). A boxed being
  // (egpt-sbx-02) ran the pointers card's own `node "$EGPT_ASK_SPINE" browser start` in its Bash
  // tool and got `/usr/bin/bash: line 1: node: command not found`; the SAME session's PowerShell
  // tool found C:\Program Files\nodejs\node.exe and the request worked. msys64's /etc/profile reads
  // `case "${MSYS2_PATH_TYPE:-minimal}"`: unset drops the Windows PATH. The operator's bash is
  // started with `inherit` by the terminal that launches it; a pool account's env block has none.
  it('REPRODUCE-FIRST: the bash is handed WITH MSYS2_PATH_TYPE=inherit, in the same ONE setEnv list', async () => {
    const call = await ccodeArgv();
    expect(boxSetEnvOf(call)).toContain('MSYS2_PATH_TYPE=inherit');
    expect(call.args).not.toContain('MSYS2_PATH_TYPE=inherit');   // inside the JSON, never loose
  });

  it('MSYS2_PATH_TYPE rides ONLY with the bash — not when the node has none, never to codex/pi', async () => {
    const none = await ccodeArgv({ gitBashCandidates: [] });
    expect(boxSetEnvOf(none).join('\u0000'), 'handed with no bash to read it').not.toContain('MSYS2_PATH_TYPE');
    for (const engine of ['codex', 'pi']) {
      // WITH a token, so these spawns DO carry a setEnv list and the absence below is not vacuous; and
      // with a real bash candidate, so only the engine can be what keeps it out.
      const call = otherEngineArgv(engine, { sandboxOauthToken: TOKEN });
      expect(boxSetEnvOf(call)).toEqual([`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`]);
    }
  });

  it('codex and pi never get it — CLAUDE_CODE_GIT_BASH_PATH is a Claude Code variable', () => {
    for (const engine of ['codex', 'pi']) {
      const call = otherEngineArgv(engine);
      const { args } = call;
      // Neither engine has a credential or a store here, so the whole list is absent — and it
      // must stay absent: the bash is the only thing that could have conjured one.
      expect(args, `engine ${engine} gained a -SetEnv out of nowhere`).not.toContain('-SetEnv');
      expect(boxSetEnvOf(call), `engine ${engine} gained a setEnv list out of nowhere`).toBe(null);
      expect(args.join('\u0000'), `engine ${engine} was handed a git bash`).not.toContain('CLAUDE_CODE_GIT_BASH_PATH');
    }
  });

  it('NO candidate on the node contributes NOTHING — the argv is what it was before this existed', async () => {
    const none = await ccodeArgv({ gitBashCandidates: [] });
    expect(boxSetEnvOf(none)).toEqual([
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`,
      `CLAUDE_CONFIG_DIR=${THREAD_STORE}`,
    ]);
    // Byte-identical argv: the bash rides INSIDE the one setEnv list, which is not in the argv.
    const withBash = await ccodeArgv();
    expect(withBash.args).toEqual(none.args);
  });

  it('a candidate list of paths that do not exist resolves to null, same as an empty one', () => {
    expect(resolveSandboxGitBash([])).toBe(null);
    expect(resolveSandboxGitBash([join(STORE, 'no-such-dir', 'bash.exe')])).toBe(null);
    // Junk entries are skipped rather than thrown on, and a real one after them still wins.
    expect(resolveSandboxGitBash(['', '   ', join(STORE, 'no-such-dir', 'bash.exe'), BASH])).toBe(BASH);
  });

  it('FIRST candidate that exists wins — that ordering IS the fix', () => {
    const second = join(STORE, 'second-bash.exe');
    writeFileSync(second, '');
    expect(resolveSandboxGitBash([BASH, second])).toBe(BASH);
    expect(resolveSandboxGitBash([second, BASH])).toBe(second);
    // ...and in production msys64 is that first candidate, DELIBERATELY ahead of Git for Windows:
    // Git for Windows is already Claude Code's own first auto-detect candidate, so naming it here
    // would change nothing and fix nothing, and it is the one measured DYING under the sandbox.
    expect(GIT_BASH_CANDIDATES[0]).toContain('msys64');
    expect(GIT_BASH_CANDIDATES.some((c) => c.includes('Git'))).toBe(true);
  });

  it('System32\'s bash.exe is NEVER chosen, even when it exists and is offered first', () => {
    // The WSL launcher. It is on the pool accounts' machine PATH ahead of msys64 and, with no
    // distro installed, exits 1 ("Windows Subsystem for Linux has no installed distributions" —
    // measured under the real launcher). SYS32_BASH is a real file, so this is not vacuous.
    expect(resolveSandboxGitBash([SYS32_BASH])).toBe(null);
    expect(resolveSandboxGitBash([SYS32_BASH, BASH])).toBe(BASH);
    expect(GIT_BASH_CANDIDATES.some((c) => /system32/i.test(c)), 'the WSL launcher is a production candidate').toBe(false);
  });
});

// ── THE ARGUMENT CONTRACT (operator 2026-09-05). THREE DEFECTS, ONE ROOT CAUSE: caller-supplied
//    data was reaching PowerShell's PARAMETER BINDER, which then interpreted it. Every list the
//    caller supplies is now exactly ONE argv element holding a JSON array, so the binder sees a
//    flag name and one opaque string and nothing else.
//
//    (1) THE LIVE OUTAGE. `[CmdletBinding()]` enables PowerShell's COMMON parameters and
//        PowerShell prefix-matches them, so the inner argv's own `--verbose` bound the common
//        -Verbose SWITCH: 7 args sent, 6 arrived, and claude died with "When using --print,
//        --output-format=stream-json requires --verbose" BEFORE the model, on every sandboxed
//        ccode turn.
//    (2) MULTI-VALUE SPILL. `-SharePath A B` bound ['A'] and dropped 'B' into the inner argv;
//        `-SharePath A,B` bound the single literal string 'A,B'.
//    (3) THE EMPTY ELEMENT. `--setting-sources ''` — the empty string IS the value — was
//        rejected by the binder and papered over with [AllowEmptyString()].
//
//    These lock the CALLER's half. The launcher's half (ConvertFrom-JsonArgv, and the PS 5.1
//    ConvertFrom-Json array trap it exists for) is exercised by setup/test-sandbox-logon-launcher.ps1. ──
describe('sandbox-cli-session — the launcher argument contract (one argv element per parameter, each a JSON array)', () => {
  // sandboxOauthToken is a FIXTURE here, not the subject: a ccode session cannot be built
  // without one since 2026-09-06. It is constant across every argv this helper returns, so the
  // "changed the argv" comparisons below still isolate the thing each test is about.
  async function argvFor(extra = {}) {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: THREAD, gitBashCandidates: BASH_CANDIDATES, ...extra });
    await s.turn('hi');
    s.close();
    expect(f.spawnCount()).toBe(1);
    return f.calls[0].args;
  }

  it('REPRODUCE-FIRST (defect 1, the outage): --verbose reaches the launcher INSIDE -InnerArgs and NEVER as a bare argv token', async () => {
    const args = await argvFor();
    const inner = innerArgvOf(args);
    expect(inner).toContain('--print');
    expect(inner).toContain('--output-format');
    expect(inner).toContain('--verbose');   // claude REQUIRES it alongside --print --output-format stream-json
    // THE FIX, stated as the binder sees it: the binder can only interpret argv ELEMENTS, so no
    // element of the launcher argv may BE a `--flag`. Not one is.
    expect(args).not.toContain('--verbose');
    expect(args.filter((a) => typeof a === 'string' && a.startsWith('--')), 'a `--flag` is loose in the launcher argv where the binder can reach it').toEqual([]);
    // ...and every element of the inner argv really did survive the trip, none eaten:
    expect(inner.length).toBeGreaterThanOrEqual(7);
  });

  it('defect 2: TWO share paths ride in ONE -SharePath element, and neither spills into the inner argv', async () => {
    const args = await argvFor({ sandboxSharePaths: ['C:\\shared\\one', 'C:\\shared\\two'] });
    // The thread's own store is a THIRD entry in the same one element, appended after the
    // being's own paths (2026-09-11) — it needs the identical per-path ACE, so it rides the
    // identical list rather than growing a second mechanism.
    expect(jsonArgOf(args, '-SharePath')).toEqual(['C:\\shared\\one', 'C:\\shared\\two', THREAD_STORE]);
    const inner = innerArgvOf(args);
    expect(inner).not.toContain('C:\\shared\\two');   // the old shape dropped it exactly here
    expect(inner[0]).toBe('--input-format');
    // one flag, one value, then the next flag — nothing loose between them. (On win32 the
    // helper's token rides EGPT_BOX_SETENV, so the next flag is -InnerBin.)
    const spIdx = args.indexOf('-SharePath');
    expect(args[spIdx + 2]).toBe('-InnerBin');
  });

  it('defect 3: an EMPTY argv element survives as an empty ELEMENT of -InnerArgs, and no empty element is ever loose in the launcher argv', async () => {
    const cwd = process.cwd();
    const args = await argvFor({ cwd, confineToDirs: [cwd], allowedTools: ['Read'] });
    const inner = innerArgvOf(args);
    const i = inner.indexOf('--setting-sources');
    expect(i, 'the confined argv no longer carries --setting-sources at all').toBeGreaterThanOrEqual(0);
    expect(inner[i + 1]).toBe('');   // the EMPTY string IS the value — it is what stops a being inheriting the operator's ~/.claude
    expect(args.some((a) => a === ''), 'an empty argv element is loose where the binder can reject it').toBe(false);
  });

  it('every caller-supplied list is EXACTLY ONE argv element — a flag, one value, then the next flag', async () => {
    const args = await argvFor({ sandboxOauthToken: 'sk-ant-oat01-FAKE', sandboxSharePaths: ['C:\\a', 'C:\\b'] });
    expect(args.indexOf('-SharePath')).toBeLessThan(args.indexOf('-InnerBin'));
    expect(args.indexOf('-InnerBin')).toBeLessThan(args.indexOf('-InnerArgs'));
    for (const flag of ['-SharePath', '-InnerArgs']) {
      const next = args[args.indexOf(flag) + 2];
      expect(next === undefined || next.startsWith('-'), `${flag} carries more than one argv value`).toBe(true);
      expect(() => jsonArgOf(args, flag)).not.toThrow();
    }
    expect(args[args.length - 2]).toBe('-InnerArgs');   // the inner argv is the LAST element, and it is one element
  });

  it('REPRODUCE-FIRST: with no share paths of its own a ccode turn shares ONLY its thread store, and junk is not a share path either', async () => {
    // WAS "no -SharePath at all" until 2026-09-11. A ccode turn now always has exactly one
    // shared path — the jsonl store its own memory lives in — so the invariant this test exists
    // for moved rather than went away: junk in `sandboxSharePaths` still contributes NOTHING,
    // and the argv is byte-identical whichever flavour of junk is passed.
    const plain = await argvFor();
    expect(jsonArgOf(plain, '-SharePath')).toEqual([THREAD_STORE]);
    for (const junk of [undefined, [], ['', '   '], 'C:\\not-an-array', null, [null, 42, {}]]) {
      expect(await argvFor({ sandboxSharePaths: junk }), `sandboxSharePaths=${JSON.stringify(junk)} changed the argv`).toEqual(plain);
    }
  });

  it("the store ROOT is never shared — only this thread's own directory under it", async () => {
    // Granting ~/.egpt-jsonl itself would hand every lease every OTHER thread's transcripts,
    // which is the one thing the per-thread ACE exists to prevent. VERIFIED against the real
    // launcher on 2026-09-11: a pool account granted one thread's directory read it, and got
    // "Access is denied" on a sibling thread and "File Not Found" listing the root.
    const shares = jsonArgOf(await argvFor(), '-SharePath');
    expect(shares).toEqual([THREAD_STORE]);
    expect(shares).not.toContain(STORE);
  });

  it('share paths are trimmed and de-duplicated, in declaration order (one ACE per path, never two on the same one)', async () => {
    const args = await argvFor({ sandboxSharePaths: ['  C:\\a  ', 'C:\\b', 'C:\\a', '', 42] });
    expect(jsonArgOf(args, '-SharePath')).toEqual(['C:\\a', 'C:\\b', THREAD_STORE]);
  });

  // ── READ-ONLY SHARE PATHS (operator 2026-09-13). brainpool.mjs's allowedPathsFor already sorts
  //    every declared `allowed_paths` grant into TWO classes — full access, and read-only (a grant
  //    listing no write-class tool). Both classes used to arrive here as ONE list, and the
  //    launcher's only ACE mode was Modify, so a path declared READ-ONLY got a WRITE-capable OS
  //    grant: the sandboxed beings on this node hold Bash/PowerShell, so a shell command wrote
  //    straight past the CLI layer's deny rule and "read-only" was advisory.
  //
  //    THE SHAPE, and why it is a SECOND FLAG rather than one flag carrying {path, access}
  //    objects: the launcher's ConvertFrom-JsonArgv is THE ONE PARSER for -InnerArgs/-SharePath/
  //    -SetEnv, all three of which mean "a JSON array of STRINGS" and must fail identically when
  //    they are not one. Objects would make it a union type at the exact boundary whose whole
  //    purpose is that nothing a caller supplies is ever interpreted. A fourth flag of the SAME
  //    shape keeps the contract intact — and an old caller that passes only -SharePath still gets
  //    byte-identical behaviour, because the new parameter's default is "no entries". ──
  it('REPRODUCE-FIRST: a READ-ONLY declared path is distinguishable from a writable one — it rides its own -SharePathReadOnly', async () => {
    const args = await argvFor({ sandboxSharePaths: ['C:\\rw'], sandboxSharePathsReadOnly: ['C:\\ro'] });
    // the WRITE-ACE list carries the writable paths only (plus this thread's own CLI store, which
    // the sandboxed CLI must be able to write) ...
    expect(jsonArgOf(args, '-SharePath')).toEqual(['C:\\rw', THREAD_STORE]);
    // ... and the read-only one travels in its own list, never merged into the write-ACE list.
    expect(jsonArgOf(args, '-SharePathReadOnly')).toEqual(['C:\\ro']);
    expect(jsonArgOf(args, '-SharePath')).not.toContain('C:\\ro');
  });

  it('the read-only list keeps the SAME argument contract: one flag, ONE argv element holding a JSON array', async () => {
    const args = await argvFor({ sandboxSharePathsReadOnly: ['C:\\ro one', 'C:\\ro two'] });
    expect(args.filter((a) => a === '-SharePathReadOnly'), '-SharePathReadOnly appears more than once').toHaveLength(1);
    const i = args.indexOf('-SharePathReadOnly');
    expect(args[i + 2].startsWith('-'), '-SharePathReadOnly carries more than one argv value').toBe(true);
    expect(jsonArgOf(args, '-SharePathReadOnly')).toEqual(['C:\\ro one', 'C:\\ro two']);
    // ...and nothing new is loose where PowerShell's binder can reach it.
    expect(args.filter((a) => typeof a === 'string' && a.startsWith('--'))).toEqual([]);
  });

  it('WITH NO READ-ONLY PATHS the flag is absent entirely, so the argv is byte-identical to what it was', async () => {
    const plain = await argvFor();
    expect(plain).not.toContain('-SharePathReadOnly');
    for (const junk of [undefined, [], ['', '   '], 'C:\\not-an-array', null, [null, 42, {}]]) {
      expect(await argvFor({ sandboxSharePathsReadOnly: junk }), `sandboxSharePathsReadOnly=${JSON.stringify(junk)} changed the argv`).toEqual(plain);
    }
  });

  it('read-only paths are trimmed and de-duplicated, and a path that is ALSO writable stays writable ONLY', async () => {
    // allowedPathsFor puts each declared path in exactly ONE bucket, so the overlap cannot arise
    // from a being's config. The filter is here so the launcher is never handed two classes for
    // one path and never has to choose between them.
    const args = await argvFor({ sandboxSharePaths: ['C:\\both'], sandboxSharePathsReadOnly: ['  C:\\ro  ', 'C:\\ro', 'C:\\both', '', 42] });
    expect(jsonArgOf(args, '-SharePath')).toEqual(['C:\\both', THREAD_STORE]);
    expect(jsonArgOf(args, '-SharePathReadOnly')).toEqual(['C:\\ro']);
  });

  // ── THE NODE'S READ MOUNTS (operator 2026-09-28: "please frame this in config.yaml as
  //    global_read_paths list"). brainpool.mjs hands the validated list as sandboxReadMounts; the
  //    launcher mounts each beside `src` once the provisioner's standing grant is on it. SAME
  //    CONTRACT as every list here: one flag, ONE argv element holding a JSON array of STRINGS -
  //    `NAME=PATH`, the -SetEnv shape - because ConvertFrom-JsonArgv parses nothing else. ──
  it('REPRODUCE-FIRST: a node read mount reaches the launcher as ONE -ReadMounts element of NAME=PATH strings', async () => {
    const args = await argvFor({ sandboxReadMounts: [{ name: 'repos', path: 'C:/Users/user/src/siran' }, { name: 'notes', path: 'D:/notes' }] });
    expect(jsonArgOf(args, '-ReadMounts')).toEqual(['repos=C:/Users/user/src/siran', 'notes=D:/notes']);
    const i = args.indexOf('-ReadMounts');
    expect(args[i + 2].startsWith('-'), '-ReadMounts carries more than one argv value').toBe(true);
    // ...before -InnerBin, in the launcher's param-block order, and -InnerArgs is still last.
    expect(i).toBeGreaterThan(args.indexOf('-SetEnv'));
    expect(i).toBeLessThan(args.indexOf('-InnerBin'));
    expect(args[args.length - 2]).toBe('-InnerArgs');
  });

  it('WITH NO READ MOUNTS the flag is absent entirely, so the argv is byte-identical to what it was', async () => {
    const plain = await argvFor();
    expect(plain).not.toContain('-ReadMounts');
    for (const junk of [undefined, [], 'C:\\not-an-array', null, [null, 42, {}, { name: 'x' }, { path: 'C:/y' }]]) {
      expect(await argvFor({ sandboxReadMounts: junk }), `sandboxReadMounts=${JSON.stringify(junk)} changed the argv`).toEqual(plain);
    }
  });

  // ── THE PIN (operator 2026-10-27, conversations.yaml sandbox_pin). brainpool.mjs hands
  //    { key, writable, readOnly }; the launcher leases only the pinned account and keeps the standing
  //    ACEs (setup/sandbox-account.ps1, PINNED ACCOUNTS). Same contract: the key is one scalar like
  //    -TargetFolder, each path list one JSON-array element. ──
  it('a pinned turn hands the launcher -PinKey and its standing paths, apart from the per-turn shares', async () => {
    const args = await argvFor({
      sandboxSharePaths: ['C:\\turn'],
      sandboxPin: { key: 'egpt:whatsapp:89xiq', writable: [' C:\\w '], readOnly: ['C:/Users/user/Documents', 'C:\\w', '', 7] },
    });
    expect(args[args.indexOf('-PinKey') + 1]).toBe('egpt:whatsapp:89xiq');
    expect(jsonArgOf(args, '-PinSharePath')).toEqual(['C:\\w']);
    expect(jsonArgOf(args, '-PinSharePathReadOnly')).toEqual(['C:/Users/user/Documents']);
    expect(jsonArgOf(args, '-SharePath')).toEqual(['C:\\turn', THREAD_STORE]);
    expect(args.indexOf('-PinKey')).toBeLessThan(args.indexOf('-InnerBin'));
    expect(args[args.length - 2]).toBe('-InnerArgs');
  });

  it('a pin with no standing paths is -PinKey alone', async () => {
    const args = await argvFor({ sandboxPin: { key: 'egpt:whatsapp:89xiq', writable: [], readOnly: [] } });
    expect(args).toContain('-PinKey');
    expect(args).not.toContain('-PinSharePath');
    expect(args).not.toContain('-PinSharePathReadOnly');
  });

  it('REGRESSION LOCK: an unpinned turn (or a pin with no key) gets no -Pin* flag - the argv is byte-identical', async () => {
    const plain = await argvFor();
    for (const f of ['-PinKey', '-PinSharePath', '-PinSharePathReadOnly']) expect(plain).not.toContain(f);
    for (const junk of [undefined, null, {}, { key: '' }, { key: 42, readOnly: ['C:/x'] }]) {
      expect(await argvFor({ sandboxPin: junk }), `sandboxPin=${JSON.stringify(junk)} changed the argv`).toEqual(plain);
    }
  });

  it("engine: 'codex' and 'pi' route through the SAME sandboxSpawn, so both get -SharePath and -InnerArgs in the same shape", () => {
    for (const engine of ['codex', 'pi']) {
      const calls = [];
      const spawn = (bin, args, opts) => {
        calls.push({ bin, args, opts });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
        proc.stdin = { write: () => {}, end: () => {} };
        proc.kill = () => {};
        return proc;
      };
      const s = createSandboxCliSession({ spawn, cwd: process.cwd(), engine, platform: 'win32', sandboxSharePaths: ['C:\\a', 'C:\\b'] });
      s.turn('hi').catch(() => {});
      expect(jsonArgOf(calls[0].args, '-SharePath'), `engine ${engine} lost the -SharePath`).toEqual(['C:\\a', 'C:\\b']);
      expect(Array.isArray(innerArgvOf(calls[0].args)), `engine ${engine} lost the -InnerArgs JSON`).toBe(true);
      s.close();
    }
  });
});

// ── THE CREDENTIAL IS GONE (operator 2026-09-06). `sandbox_oauth_token` is the ONLY credential
//    a sandboxed turn has, and it is STATIC: unlike the operator's own ~/.claude login (refresh
//    token, rotates every ~12h) it cannot renew itself, so when it lapses EVERY sandboxed being
//    on the node dies at the same moment — 38 conversations across 16 pool accounts the day
//    before this was written — and the operator's only clue was whatever the CLI happened to
//    say. These lock the two failures and, above all, that the REMEDY travels inside the error
//    itself: mint it as `an`, subscription not API key, into each node's own config.yaml, then
//    setup\upgrade.ps1 once per node.
//
//    NEITHER MESSAGE MAY EVER CARRY THE TOKEN VALUE (brainpool.mjs: "NEVER LOGGED") — presence
//    and LENGTH only. Asserted at the bottom of this block. ──
describe('sandbox-cli-session — a missing or rejected sandbox_oauth_token tells the operator how to mint a new one', () => {
  // Every clause the operator needs at 2am, checked one by one, so a reworded message that
  // silently drops the mint command, the node paths or the redeploy line fails HERE.
  function expectRemedy(text) {
    expect(text, 'the mint command is not in the message').toContain('claude setup-token');
    expect(text, 'nothing says WHICH account to mint it on').toContain('`an`');
    expect(text, 'nothing warns that a pool account is the wrong place').toContain('egpt-sbx-NN');
    expect(text, 'nothing says it is a subscription token, not an API key').toContain('sk-ant-api');
    expect(text, 'the config key is not named').toContain('sandbox_oauth_token');
    expect(text, "node 1's config path is missing").toContain('~/.egpt/config/config.yaml');
    expect(text, 'nothing says the token is PER NODE').toMatch(/PER NODE/);
    expect(text, 'the redeploy command is missing').toContain('powershell -ExecutionPolicy Bypass -File setup/upgrade.ps1');
    // The second profile was EXPUNGED on 2026-09-13 (one spine, both accounts). This message used to
    // send the operator to ~/.egpt-secondary for a 'kg2' that no longer exists - guidance read at 2am,
    // so a stale path here costs more than a stale comment. Locked so it cannot come back.
    expect(text, 'the expunged second profile is back in the remedy').not.toMatch(/egpt-secondary|kg2/);
    expect(text, 'nothing explains WHY it happened (a static credential that cannot refresh)').toMatch(/STATIC and cannot refresh/);
  }

  // ── CASE A: absent or blank ──
  it('REPRODUCE-FIRST: a sandboxed ccode session with NO token throws the actionable error, WITHOUT spawning anything', () => {
    const f = fakeLauncherSpawn();
    let err = null;
    try { createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32' }); } catch (e) { err = e; }
    expect(err, 'a sandboxed ccode session was created with no credential at all').toBeTruthy();
    expect(err.message).toContain('sandbox_oauth_token');
    expectRemedy(err.message);
    expect(f.spawnCount(), 'the turn was spawned anyway — the whole point is to fail BEFORE the launcher').toBe(0);
  });

  it('blank, whitespace-only and non-string tokens are all "no credential", and all throw the same way', () => {
    for (const junk of [undefined, '', '   ', '\t\n', null, 0, false, {}, ['x']]) {
      const f = fakeLauncherSpawn();
      let err = null;
      try { createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: junk }); } catch (e) { err = e; }
      expect(err, `sandboxOauthToken=${JSON.stringify(junk)} was accepted as a credential`).toBeTruthy();
      expectRemedy(err.message);
      expect(f.spawnCount()).toBe(0);
    }
  });

  it('the guard runs AFTER the engine and platform guards, so those keep their own diagnosis', () => {
    const f = fakeLauncherSpawn();
    expect(() => createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', engine: 'llama' })).toThrow(/engine=llama/);
    expect(() => createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'darwin' })).toThrow(/Windows- and Linux-only/);
    expect(f.spawnCount()).toBe(0);
  });

  it('codex and pi are NOT refused: CLAUDE_CODE_OAUTH_TOKEN is not their credential, so they behave exactly as before', () => {
    for (const engine of ['codex', 'pi']) {
      const calls = [];
      const spawn = (bin, args, opts) => {
        calls.push({ bin, args, opts });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
        proc.stdin = { write: () => {}, end: () => {} };
        proc.kill = () => {};
        return proc;
      };
      const s = createSandboxCliSession({ spawn, cwd: process.cwd(), platform: 'win32', engine });
      s.turn('hi').catch(() => {});
      expect(calls.length, `engine ${engine} was refused for want of a ccode credential`).toBe(1);
      expect(calls[0].args, `engine ${engine} gained a -SetEnv out of nowhere`).not.toContain('-SetEnv');
      s.close();
    }
  });

  // ── CASE B: present, and the API refused it ──
  //
  //    THE FIXTURE IS MEASURED OUTPUT, not a guess. claude.exe 2.1.263, fresh profile, a
  //    deliberately invalid CLAUDE_CODE_OAUTH_TOKEN, the same argv warm-cli-session.mjs sends:
  //    stderr was EMPTY (0 bytes) and the failure arrived on stdout as the FINAL result event,
  //    subtype "success" with is_error/api_error_status alongside — so the turn RESOLVES, and
  //    its text is what the being posts into the chat. That resolved text is the only place the
  //    remedy can be attached.
  const REJECTED = 'Failed to authenticate. API Error: 401 OAuth access token is invalid.';

  function fakeApiResult(resultEvent) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
      proc.stderr = new EventEmitter(); proc.stderr.setEncoding = () => {};
      proc.stdin = {
        write: () => { setImmediate(() => proc.stdout.emit('data', JSON.stringify(resultEvent) + '\n')); },
        end: () => {},
      };
      proc.kill = () => {};
      return proc;
    };
    return { spawn, calls };
  }

  const rejectedEvent = {
    type: 'result', subtype: 'success', is_error: true, api_error_status: 401,
    session_id: 'sess-401', terminal_reason: 'api_error', result: REJECTED,
  };

  it("REPRODUCE-FIRST: a 401-rejected sandboxed turn comes back with the remedy stapled to the CLI's own sentence", async () => {
    const f = fakeApiResult(rejectedEvent);
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
    const r = await s.turn('hi');
    expect(r.text.startsWith(REJECTED), 'the vendor sentence was replaced instead of appended to').toBe(true);
    expectRemedy(r.text);
    expect(r.text).toContain('REJECTED');
    expect(r.text, 'the LENGTH is what distinguishes "set but wrong" from "blank"').toContain(`(${TOKEN.length} characters)`);
    expect(r.sessionId, 'wrapping turn() must not break the sessionId getter').toBe('sess-401');
    expect(r.failed, 'the remedy keeps the CLI\'s is_error flag, so the spine still fails the turn').toBe(true);
    s.close();
  });

  it('an ordinary reply is returned untouched — the matcher needs BOTH a 401 and the OAuth wording', async () => {
    for (const result of [
      'Sure, here is the answer.',
      'The server replied 401 Unauthorized for that URL.',   // a 401 the MODEL is talking about
      'OAuth is a delegated authorization framework.',       // OAuth, no 401
    ]) {
      const f = fakeApiResult({ type: 'result', subtype: 'success', session_id: 's', result });
      const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
      expect((await s.turn('hi')).text, `a remedy was appended to an innocent reply: ${result}`).toBe(result);
      s.close();
    }
  });

  it('NEITHER message ever contains the token VALUE — only its length', async () => {
    let caseA = '';
    try { createSandboxCliSession({ spawn: fakeLauncherSpawn().spawn, cwd: process.cwd(), platform: 'win32', jsonlStoreRoot: STORE }); } catch (e) { caseA = e.message; }
    const f = fakeApiResult(rejectedEvent);
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE });
    const caseB = (await s.turn('hi')).text;
    s.close();
    for (const [name, text] of [['case A', caseA], ['case B', caseB]]) {
      expect(text.length, `${name} produced no message`).toBeGreaterThan(0);
      expect(text, `${name} leaked the token value`).not.toContain(TOKEN);
      expect(text, `${name} leaked a slice of the token value`).not.toContain(TOKEN.slice(0, 16));
    }
  });
});

// ── THE LAUNCH LINE REACHES THE DAEMON LOG ON A SUCCESSFUL TURN (2026-09-23). The launcher logs to
//    stderr, and every engine keeps stderr only in a failure-tail buffer that is printed when a turn
//    FAILS — so on the success path the line naming the leased account, the cwd and the mount was
//    discarded, and a being quoting the wrong `pwd` could not be diagnosed from the log. sandboxSpawn
//    owns the launcher for all three engines, so it taps the launcher's stderr and forwards the ONE
//    `launch` summary line to onLog, leaving the engine's own stderr handling exactly as it was. ──
describe('sandbox-cli-session — the launcher\'s launch summary line reaches onLog', () => {
  const LAUNCH = String.raw`sandbox-logon-launcher: launch account=egpt-sbx-08 cwd=C:\Users\egpt-sbx-08\egpt junction=ok target=C:\Users\user\.egpt\conversations\whatsapp\Some One-2608141626`;
  const NOISE = String.raw`sandbox-logon-launcher: environment block for 'egpt-sbx-08' rebased on its own profile at C:\Users\egpt-sbx-08: APPDATA` + '\r\n';
  // The launch line split mid-line across two chunks, CRLF-terminated as PowerShell writes it.
  const CHUNKS = [NOISE, LAUNCH.slice(0, 40), `${LAUNCH.slice(40)}\r\n`, 'sandbox-logon-launcher: launching exited 0\r\n'];

  it('REPRODUCE-FIRST: on a SUCCESSFUL ccode turn the launch line is forwarded to onLog — and nothing else from stderr is', async () => {
    const f = fakeLauncherSpawn({ stderr: CHUNKS });
    const logs = [];
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, onLog: (l) => logs.push(String(l)) });
    const r = await s.turn('hi');
    s.close();
    expect(r.text).toBe('echo:hi');
    const fromStderr = logs.filter((l) => l.startsWith('sandbox-logon-launcher:'));
    expect(fromStderr).toEqual([LAUNCH]);
  });

  it("the engine's OWN stderr handling still sees the whole stream — a failed turn's tail carries every line, the launch line included", async () => {
    const f = fakeLauncherSpawn({ stderr: CHUNKS, failOn: 'BAD' });
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, onLog: () => {} });
    let err = null;
    try { await s.turn('BAD'); } catch (e) { err = e; }
    s.close();
    expect(err, 'the turn was meant to fail').toBeTruthy();
    // warm-cli-session's tail is the last 300 chars of its stderr buffer: the launch line and what
    // followed it are all in there, byte for byte — the tap consumed nothing.
    expect(err.message).toContain(LAUNCH.slice(-150));
    expect(err.message).toContain('launching exited 0');
    expect(err.message).toContain('boom');
  });

  it("engine: 'codex' and 'pi' forward it too — one sandboxSpawn, and pi's stderr arrives as Buffers", async () => {
    for (const engine of ['codex', 'pi']) {
      const logs = [];
      const spawn = (bin, args, opts) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter();
        if (engine === 'codex') proc.stderr.setEncoding = () => {};
        proc.stdin = { write: () => {}, end: () => {} };
        proc.kill = () => {};
        setImmediate(() => { for (const c of CHUNKS) proc.stderr.emit('data', engine === 'pi' ? Buffer.from(c, 'utf8') : c); });
        return proc;
      };
      const s = createSandboxCliSession({ spawn, cwd: process.cwd(), engine, platform: 'win32', onLog: (l) => logs.push(String(l)) });
      s.turn('hi').catch(() => {});   // fires the spawn; nothing ever replies
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      s.close();
      expect(logs.filter((l) => l.startsWith('sandbox-logon-launcher:')), engine).toEqual([LAUNCH]);
    }
  });
});

// ── A HEARTBEAT COMMAND A BEING WROTE, RUN IN ITS BOX (operator 2026-09-28: "structural: no ai …
//    being are allowed any command, since they are sandboxed and the command runs under their
//    unprivileged account"). spawnBoxedCommand is the launcher invocation a turn uses, with a bash
//    as the InnerBin instead of a CLI: the SAME argv builder, the conversation's folder as
//    -TargetFolder (so the lease, the ACE and the `egpt` mount the inner cwd is are the room's), the
//    node's read mounts, and in -SetEnv only the bash pair a boxed CLI is handed. None of a turn's
//    credential, store or share paths. And CreateProcessWithLogonW's 1024-character command line
//    (the launcher's Invoke-AsLeasedAccount BUDGET note, measured 2026-08-26) is respected: a command
//    that might not fit inline goes through a file in the room. ──
describe('sandbox-cli-session — spawnBoxedCommand: a being\'s heartbeat command, run as the conversation\'s pool account', () => {
  const ROOM = join(STORE, 'room-wren');
  mkdirSync(join(ROOM, 'heartbeats'), { recursive: true });
  const MOUNTS = [{ name: 'repos', path: 'C:\\Users\\user\\src\\siran' }];
  // The launcher's Format-Win32Arg, ported for the assertion only: what CreateProcessWithLogonW is
  // handed is these quoted elements joined by spaces (Invoke-AsLeasedAccount's $cmdParts).
  const win32Arg = (a) => {
    if (a.length && !/[\s"]/.test(a)) return a;
    let out = '"';
    for (let i = 0; i < a.length;) {
      let n = 0;
      while (i < a.length && a[i] === '\\') { n++; i++; }
      if (i === a.length) { out += '\\'.repeat(n * 2); break; }
      if (a[i] === '"') { out += `${'\\'.repeat(n * 2 + 1)}"`; i++; } else { out += '\\'.repeat(n) + a[i]; i++; }
    }
    return `${out}"`;
  };
  const cmdLineOf = (args) => [args[args.indexOf('-InnerBin') + 1], ...innerArgvOf(args)].map(win32Arg).join(' ');
  function run(command, extra = {}) {
    const f = fakeLauncherSpawn();
    const proc = spawnBoxedCommand({ targetFolder: ROOM, command, commandFile: join('heartbeats', 'primo.command.sh'), readMounts: MOUNTS, spawn: f.spawn, platform: 'win32', gitBashCandidates: BASH_CANDIDATES, ...extra });
    return { f, proc, args: f.calls[0]?.args, setEnv: boxSetEnvOf(f.calls[0] ?? {}) };
  }

  it('REPRODUCE-FIRST: a short command runs INLINE as <bash> -c <command>, through the launcher, from the room, with the node\'s read mounts', () => {
    const { f, proc, args, setEnv } = run('date +%F > hoy.txt');
    expect(f.spawnCount()).toBe(1);
    expect(proc).toBeTruthy();
    expect(f.calls[0].bin).toBe('powershell.exe');
    expect(args.slice(0, 4)).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']);
    expect(args[4]).toMatch(/[\\/]setup[\\/]sandbox-logon-launcher\.ps1$/);
    expect(args[args.indexOf('-TargetFolder') + 1]).toBe(ROOM);
    expect(args[args.indexOf('-InnerBin') + 1]).toBe(BASH);
    expect(innerArgvOf(args)).toEqual(['-c', 'date +%F > hoy.txt']);
    expect(setEnv).toEqual([`CLAUDE_CODE_GIT_BASH_PATH=${BASH}`, 'MSYS2_PATH_TYPE=inherit']);
    expect(jsonArgOf(args, '-ReadMounts')).toEqual(['repos=C:\\Users\\user\\src\\siran']);
    expect(f.calls[0].opts).toMatchObject({ cwd: ROOM, windowsHide: true });
  });

  it('nothing of a TURN rides along: no credential, no CLI store, no share path', () => {
    const { args, setEnv } = run('date');
    expect(args).not.toContain('-SharePath');
    expect(args).not.toContain('-SharePathReadOnly');
    expect(setEnv.some((e) => /^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR)=/.test(e))).toBe(false);
  });

  // Boot hands every boxed beat the credential when config.yaml has one (operator 2026-09-28: "a
  // sandboxed being is running claude from sandbox credentials and thus executes any command with
  // those privileges") — the SAME variable, in the SAME one -SetEnv element a boxed turn uses.
  // Names only in the assertions: the value is never printed.
  it('handed sandboxOauthToken: CLAUDE_CODE_OAUTH_TOKEN joins the one setEnv list, first, as in a turn; blank is none', () => {
    const names = (setEnv) => setEnv.map((e) => e.slice(0, e.indexOf('=')));
    const script = run('node t.mjs dj.x.md', { sandboxOauthToken: ` ${TOKEN} ` }).setEnv;
    expect(names(script)).toEqual(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_GIT_BASH_PATH', 'MSYS2_PATH_TYPE']);
    expect(script.includes(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`), 'trimmed, as createSandboxCliSession trims it').toBe(true);
    expect(names(run('date', { sandboxOauthToken: '   ' }).setEnv)).toEqual(['CLAUDE_CODE_GIT_BASH_PATH', 'MSYS2_PATH_TYPE']);
  });

  it('ONE argv builder: up to -InnerBin it is the argv a boxed turn in the same room gets, minus the turn\'s own lists', async () => {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: ROOM, platform: 'win32', sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: THREAD, gitBashCandidates: BASH_CANDIDATES, sandboxReadMounts: MOUNTS });
    await s.turn('hi');
    s.close();
    const turn = f.calls[0].args;
    const { args, setEnv } = run('date');
    expect(args.slice(0, 7)).toEqual(turn.slice(0, 7));   // -NoProfile … -File <launcher> -TargetFolder <room>
    expect(jsonArgOf(args, '-ReadMounts')).toEqual(jsonArgOf(turn, '-ReadMounts'));
    expect(boxSetEnvOf(f.calls[0])).toEqual(expect.arrayContaining(setEnv));   // the same bash pair
  });

  it('a command that might not fit CreateProcessWithLogonW\'s 1024 characters goes through a FILE in the room — the argv names it relative, and stays under the limit', () => {
    const long = `echo ${'x'.repeat(700)}`;
    const { args } = run(long);
    expect(innerArgvOf(args)).toEqual(['heartbeats/primo.command.sh']);
    expect(readFileSync(join(ROOM, 'heartbeats', 'primo.command.sh'), 'utf8')).toBe(`${long}\n`);
    expect(cmdLineOf(args).length).toBeLessThan(1024);
  });

  it('the inline budget is the WORST case: the longest all-quotes command still inline fits in 1024, one more character goes to the file', () => {
    const n = Math.floor((1024 - 8 - BASH.length) / 2);
    const worst = run('"'.repeat(n)).args;
    expect(innerArgvOf(worst)[0]).toBe('-c');
    expect(cmdLineOf(worst).length).toBeLessThanOrEqual(1024);
    expect(innerArgvOf(run('"'.repeat(n + 1)).args)).toEqual(['heartbeats/primo.command.sh']);
  });

  it('REFUSED, before any spawn, where there is no box and with no POSIX bash to run it', () => {
    const f = fakeLauncherSpawn();
    expect(() => spawnBoxedCommand({ targetFolder: ROOM, command: 'date', commandFile: 'x.sh', spawn: f.spawn, platform: 'darwin', gitBashCandidates: BASH_CANDIDATES })).toThrow(/runs in its box, and the box is Windows- and Linux-only.*platform=darwin/);
    expect(() => spawnBoxedCommand({ targetFolder: ROOM, command: 'date', commandFile: 'x.sh', spawn: f.spawn, platform: 'linux', boxLauncher: join(STORE, 'no-such-egpt-box') })).toThrow(/runs in its box, and the Linux box launcher .* is not installed/);
    expect(() => spawnBoxedCommand({ targetFolder: ROOM, command: 'date', commandFile: 'x.sh', spawn: f.spawn, platform: 'win32', gitBashCandidates: [join(STORE, 'no-such-bash.exe')] })).toThrow(/no POSIX bash for the box/);
    expect(f.spawnCount()).toBe(0);
  });

  it('the launcher\'s launch line (which pool account ran it) reaches onLog', async () => {
    const LAUNCH = String.raw`sandbox-logon-launcher: launch account=egpt-sbx-03 cwd=C:\Users\egpt-sbx-03\egpt junction=ok`;
    const logs = [];
    const f = fakeLauncherSpawn({ stderr: [`${LAUNCH}\r\n`] });
    spawnBoxedCommand({ targetFolder: ROOM, command: 'date', commandFile: 'x.sh', spawn: f.spawn, platform: 'win32', gitBashCandidates: BASH_CANDIDATES, onLog: (l) => logs.push(l) });
    await new Promise((r) => setImmediate(r));
    expect(logs).toEqual([LAUNCH]);
  });
});

// ── THE LINUX BOX (EDW 2026-10-24): the same launcher parameters, behind `sudo -n <egpt-box>`
//    instead of `powershell.exe … -File <ps1>`; no Windows-only env. Windows stays byte-identical. ──
describe('sandbox-cli-session — the Linux box: same parameters through sudo -n docker/egpt-box', () => {
  async function turnArgv(platform, extra = {}) {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform, boxLauncher: BOX, sandboxOauthToken: TOKEN, jsonlStoreRoot: STORE, sessionId: THREAD, gitBashCandidates: BASH_CANDIDATES, ...extra });
    await s.turn('hi');
    s.close();
    expect(f.spawnCount()).toBe(1);
    return f.calls[0];
  }
  const LINK = { mint: () => ({ env: ['EGPT_SPINE_PORT=1', 'EGPT_BEING_TOKEN=s', 'EGPT_ASK_SPINE=/a', 'EGPT_CDP=file:///c'], revoke: () => {} }) };
  const EXTRA = { sandboxSharePaths: ['/w'], sandboxSharePathsReadOnly: ['/r'], sandboxReadMounts: [{ name: 'repos', path: '/srv/repos' }], beingLink: LINK };

  it('REPRODUCE-FIRST: a linux turn spawns `sudo -n <launcher>` with the Windows parameters, minus the git-bash pair', async () => {
    const linux = await turnArgv('linux', EXTRA);
    const win = await turnArgv('win32', EXTRA);
    expect(linux.bin).toBe('sudo');
    expect(linux.args.slice(0, 2)).toEqual(['-n', BOX]);
    expect(win.bin).toBe('powershell.exe');
    expect(win.args.slice(0, 5)).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expect.stringMatching(/sandbox-logon-launcher\.ps1$/)]);
    const withoutSetEnv = (args) => args.filter((a, i) => a !== '-SetEnv' && args[i - 1] !== '-SetEnv');
    expect(withoutSetEnv(linux.args.slice(2))).toEqual(win.args.slice(5));
    expect(jsonArgOf(linux.args, '-SetEnv')).toEqual(boxSetEnvOf(win).filter((e) => !/^(CLAUDE_CODE_GIT_BASH_PATH|MSYS2_PATH_TYPE)=/.test(e)));
    expect(jsonArgOf(linux.args, '-SetEnv').map((e) => e.split('=')[0])).toEqual(
      ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'EGPT_SPINE_PORT', 'EGPT_BEING_TOKEN', 'EGPT_ASK_SPINE', 'EGPT_CDP']);
    expect(jsonArgOf(linux.args, '-SharePath')).toEqual(['/w', THREAD_STORE]);
    expect(jsonArgOf(linux.args, '-SharePathReadOnly')).toEqual(['/r']);
    expect(jsonArgOf(linux.args, '-ReadMounts')).toEqual(['repos=/srv/repos']);
    expect(linux.opts).toMatchObject({ cwd: process.cwd() });
  });

  it('a sandbox_pin is Windows-only: the linux box is handed no -Pin* flag, and the turn log says so', async () => {
    const logs = [];
    const PIN = { sandboxPin: { key: 'egpt:whatsapp:89xiq', writable: [], readOnly: ['/srv/docs'] }, onLog: (l) => logs.push(String(l)) };
    const { args } = await turnArgv('linux', PIN);
    expect(args.some((a) => a.startsWith('-Pin'))).toBe(false);
    expect(args).toEqual((await turnArgv('linux')).args);
    expect(logs.some((l) => /sandbox_pin is Windows-only/.test(l))).toBe(true);
  });

  it('win32 regression lock: the exact argv shape, with the setEnv list in EGPT_BOX_SETENV', async () => {
    const call = await turnArgv('win32');
    const { bin, args } = call;
    expect(bin).toBe('powershell.exe');
    expect(args.slice(0, 7)).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', expect.stringMatching(/[\\/]setup[\\/]sandbox-logon-launcher\.ps1$/), '-TargetFolder', process.cwd()]);
    expect(args.filter((a) => a.startsWith('-') && !a.startsWith('--') && !a.startsWith('-['))).toEqual(
      ['-NoProfile', '-ExecutionPolicy', '-File', '-TargetFolder', '-SharePath', '-InnerBin', '-InnerArgs']);
    expect(boxSetEnvOf(call)).toEqual([`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`, `CLAUDE_CONFIG_DIR=${THREAD_STORE}`, `CLAUDE_CODE_GIT_BASH_PATH=${BASH}`, 'MSYS2_PATH_TYPE=inherit']);
  });

  it('a linux heartbeat command runs /bin/bash through the same launcher, with no git-bash env', () => {
    const ROOM = join(STORE, 'room-linux');
    mkdirSync(ROOM, { recursive: true });
    const f = fakeLauncherSpawn();
    spawnBoxedCommand({ targetFolder: ROOM, command: 'date', commandFile: 'x.sh', readMounts: [{ name: 'repos', path: '/srv/repos' }], sandboxOauthToken: TOKEN, spawn: f.spawn, platform: 'linux', boxLauncher: BOX, gitBashCandidates: BASH_CANDIDATES });
    const { bin, args, opts } = f.calls[0];
    expect(bin).toBe('sudo');
    expect(args.slice(0, 4)).toEqual(['-n', BOX, '-TargetFolder', ROOM]);
    expect(args[args.indexOf('-InnerBin') + 1]).toBe('/bin/bash');
    expect(innerArgvOf(args)).toEqual(['-c', 'date']);
    expect(jsonArgOf(args, '-SetEnv')).toEqual([`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`]);
    expect(jsonArgOf(args, '-ReadMounts')).toEqual(['repos=/srv/repos']);
    expect(opts).toMatchObject({ cwd: ROOM });
  });

  it('BOX_LAUNCHER is the path docker/Dockerfile installs and the sudoers line names', () => {
    const root = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    expect(BOX_LAUNCHER).toBe('/usr/local/sbin/egpt-box');
    expect(readFileSync(join(root, 'docker', 'Dockerfile'), 'utf8')).toContain(`COPY --chmod=755 docker/egpt-box ${BOX_LAUNCHER}`);
    expect(readFileSync(join(root, 'docker', 'sudoers-egpt-box'), 'utf8')).toContain(`egpt ALL=(root) NOPASSWD: ${BOX_LAUNCHER}`);
  });
});

// ── SECRETS OFF THE WINDOWS ARGV (2026-11-29). powershell.exe's command line is logged in full
//    (Windows PowerShell event 400, HostApplication=…) and that log is readable by the pool accounts,
//    so on win32 the setEnv list rides the launcher's own environment as EGPT_BOX_SETENV. Linux keeps -SetEnv. ──
describe('sandbox-cli-session — win32 setEnv rides the launcher env (EGPT_BOX_SETENV), never its argv', () => {
  const OAUTH = 'sk-ant-oat01-FAKE-ARGV-CANARY-0001';
  const BEING = 'fake-being-token-ARGV-CANARY-0002';
  const LINK = { mint: () => ({ env: ['EGPT_SPINE_PORT=1', `EGPT_BEING_TOKEN=${BEING}`, 'EGPT_ASK_SPINE=/a', 'EGPT_CDP=file:///c'], revoke: () => {} }) };
  const LINK_ENV = LINK.mint().env;
  const leaks = (args) => args.filter((a) => a.includes(OAUTH) || a.includes(BEING));
  async function turnCall(platform) {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), platform, boxLauncher: BOX, sandboxOauthToken: OAUTH, jsonlStoreRoot: STORE, sessionId: THREAD, gitBashCandidates: BASH_CANDIDATES, beingLink: LINK });
    await s.turn('hi');
    s.close();
    return f.calls[0];
  }
  const ROOM = join(STORE, 'room-setenv');
  mkdirSync(ROOM, { recursive: true });
  function beatCall(platform) {
    const f = fakeLauncherSpawn();
    spawnBoxedCommand({ targetFolder: ROOM, command: 'date', commandFile: 'x.sh', sandboxOauthToken: OAUTH, beingLink: LINK, spawn: f.spawn, platform, boxLauncher: BOX, gitBashCandidates: BASH_CANDIDATES });
    return f.calls[0];
  }

  it('REPRODUCE-FIRST: a boxed turn on win32 — no setEnv value in the argv, the exact list in EGPT_BOX_SETENV', async () => {
    const { args, opts } = await turnCall('win32');
    expect(args).not.toContain('-SetEnv');
    expect(leaks(args)).toEqual([]);
    expect(opts.env.EGPT_BOX_SETENV).toBe(JSON.stringify([
      `CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`, `CLAUDE_CONFIG_DIR=${THREAD_STORE}`, `CLAUDE_CODE_GIT_BASH_PATH=${BASH}`, 'MSYS2_PATH_TYPE=inherit', ...LINK_ENV]));
    expect(opts.env.PATH ?? opts.env.Path).toBe(process.env.PATH ?? process.env.Path);   // the launcher still gets the spine's own env
    expect(opts).toMatchObject({ cwd: process.cwd(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  });

  it('REPRODUCE-FIRST: a boxed heartbeat command on win32 — same rule', () => {
    const { args, opts } = beatCall('win32');
    expect(args).not.toContain('-SetEnv');
    expect(leaks(args)).toEqual([]);
    expect(opts.env.EGPT_BOX_SETENV).toBe(JSON.stringify([`CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`, `CLAUDE_CODE_GIT_BASH_PATH=${BASH}`, 'MSYS2_PATH_TYPE=inherit', ...LINK_ENV]));
    expect(opts).toMatchObject({ cwd: ROOM, windowsHide: true });
  });

  it('nothing to hand (a codex/pi turn with no token): win32 spawn options are passed through untouched', async () => {
    const f = fakeLauncherSpawn();
    const s = createSandboxCliSession({ spawn: f.spawn, cwd: process.cwd(), engine: 'codex', platform: 'win32' });
    s.turn('hi').catch(() => {});
    expect(f.calls[0].args).not.toContain('-SetEnv');
    expect(f.calls[0].opts.env).toBeUndefined();
    s.close();
  });

  it('linux lock: the argv is byte-identical to before (-SetEnv in argv) and no EGPT_BOX_SETENV is set', async () => {
    const turn = await turnCall('linux');
    expect(turn.args.slice(0, turn.args.indexOf('-InnerBin'))).toEqual([
      '-n', BOX, '-TargetFolder', process.cwd(), '-SharePath', JSON.stringify([THREAD_STORE]),
      '-SetEnv', JSON.stringify([`CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`, `CLAUDE_CONFIG_DIR=${THREAD_STORE}`, ...LINK_ENV])]);
    expect(turn.opts.env).toBeUndefined();
    const beat = beatCall('linux');
    expect(beat.args).toEqual(['-n', BOX, '-TargetFolder', ROOM, '-SetEnv', JSON.stringify([`CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`, ...LINK_ENV]), '-InnerBin', '/bin/bash', '-InnerArgs', JSON.stringify(['-c', 'date'])]);
    expect(beat.opts).toEqual({ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: ROOM });
  });
});
