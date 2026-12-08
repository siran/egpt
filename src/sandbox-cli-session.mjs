// sandbox-cli-session.mjs — OS-level process isolation for a `sandboxed: true`
// conversation, layered ON TOP of the existing warm-cli-session.mjs primitive
// (Unit 4) via its `spawn` injection seam (warm-cli-session.mjs line 48:
// `const _spawn = options.spawn || nodeSpawn;`) — NOT a fork of it.
//
// access_level:'all' already grants unconfined Bash / no path confinement at
// the CLI-FLAG level (dangerouslySkipPermissions, see claude-args.mjs). This
// module adds a SEPARATE, OS-level confinement layer underneath that: instead
// of spawning `claude.exe` directly, warm-cli-session.mjs's spawnProc() ends
// up spawning `powershell.exe -File setup/sandbox-logon-launcher.ps1 ...`,
// which LogonUsers the ONE shared unprivileged `egpt-sandbox` account (a
// fresh, unique logon session — and logon SID — every call), grants that
// session's SID a read/write ACE on exactly this conversation's own folder,
// and launches the real claude.exe under that token with stdio proxied
// straight through. See setup/sandbox-logon-launcher.ps1's header for the
// full mechanism + the verified deviations from the original spec
// (CreateProcessWithLogonW over CreateProcessAsUser; and the ARGUMENT CONTRACT —
// -InnerArgs, -SharePath, -SharePathReadOnly, -SetEnv and -ReadMounts are each exactly ONE
// argv element holding a JSON array, so PowerShell's parameter binder never tokenizes
// caller data).
//
// warm-cli-session.mjs's spawnProc() already resolves `bin` (full claude.exe
// path) and `args` (the full stream-json argv, via buildClaudeArgs) itself,
// and calls `_spawn(bin, args, spawnOpts)` where spawnOpts is the
// `{ stdio: ['pipe','pipe','pipe'], windowsHide: true, ...(cwd ? { cwd } : {}) }`
// object it builds. sandboxSpawn below receives that fully-formed call
// ready-made — it does NOT recompute bin/args — and just wraps it in the
// powershell.exe/launcher invocation, forwarding spawnOpts UNCHANGED (so the
// launcher's own stdio is exactly what warm-cli-session.mjs expects claude's
// stdio to be, and it runs from the same cwd) — plus, on win32, EGPT_BOX_SETENV
// in its env (see launchCommand).
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createWarmCliSession } from './warm-cli-session.mjs';
import { createCodexCliSession } from './codex-cli-session.mjs';
import { createPiCliSession } from './pi-cli-session.mjs';
import { lowerChild } from './process-priority.mjs';

const LAUNCHER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'setup', 'sandbox-logon-launcher.ps1');
// The Linux box (docker/egpt-box): same parameters, root-owned, run through its one sudoers line.
export const BOX_LAUNCHER = '/usr/local/sbin/egpt-box';

// Null when this platform has a box to run; else why not.
function boxUnavailable(platform, boxLauncher) {
  if (platform === 'win32') return null;
  if (platform !== 'linux') return `the box is Windows- and Linux-only on this build (platform=${platform})`;
  return existsSync(boxLauncher) ? null : `the Linux box launcher ${boxLauncher} is not installed (docker/Dockerfile installs it, with its sudoers line)`;
}

// The launcher per platform, given launcherArgv's parameters: [cmd, argv, spawnOpts]. On win32
// setEnv rides the launcher's own environment as EGPT_BOX_SETENV, never its argv: powershell.exe's
// command line is logged (Windows PowerShell event 400) where the pool accounts can read it.
function launchCommand(platform, { setEnv = [], ...params }, boxLauncher, spawnOpts) {
  if (platform !== 'win32') return ['sudo', ['-n', boxLauncher, ...launcherArgv({ ...params, setEnv })], spawnOpts];
  const opts = setEnv.length ? { ...spawnOpts, env: { ...(spawnOpts?.env ?? process.env), EGPT_BOX_SETENV: JSON.stringify(setEnv) } } : spawnOpts;
  return ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER_PATH, ...launcherArgv(params)], opts];
}

// THE ONE variable a sandboxed turn is ever handed, and the only reason the launcher's
// -SetEnv flag is ever passed: the operator's Claude SUBSCRIPTION credential — a long-lived
// OAuth token from `claude setup-token`, NOT an API key. config.yaml carries it as
// `sandbox_oauth_token` and brainpool.mjs resolves it FOR A SANDBOXED SESSION ONLY (a
// non-sandboxed turn runs as the operator's own account and reads ~/.claude directly, so it
// needs nothing from here).
//
// It cannot come from the sandboxed account's own profile: the turn runs as a leased pool
// account (egpt-sbx-NN) whose profile is empty and which is denied the operator's
// ~/.claude/.credentials.json by the very ACLs that make the sandbox a sandbox. -SetEnv puts
// the value in THAT child's environment block and nowhere else — not in the pool account's
// profile, where the NEXT lease of that account would inherit it, and not in a machine-wide
// variable, where every process on the box would see it.
const OAUTH_ENV_NAME = 'CLAUDE_CODE_OAUTH_TOKEN';

// THE SECOND, AND LAST, VARIABLE A SANDBOXED TURN IS HANDED (operator ruling 2026-09-11) — and
// the fix for a defect that had every sandboxed being losing its CLI memory on every cold start
// from 2026-09-05 (856a2fb) onward.
//
// THE DEFECT: the launcher's step (f) scrubs the leased account's whole scratch profile on every
// lease acquire, and with CLAUDE_CONFIG_DIR unset the CLI keeps its OWN session store under that
// profile (%USERPROFILE%\.claude\projects\<slug>\<session>.jsonl). So every cold start deleted
// the transcript it was about to `--resume`, the resume was refused, the pool evicted, and
// brainpool retried FRESH on a new thread. Measured on this node: 0 .jsonl files across all 16
// pool profiles, against 570 in the operator's own store — deletion, not the CLI's own
// housekeeping. `wren`, the one being with `sandboxed: false`, was unaffected throughout.
//
// THE SCRUB IS NOT THE BUG AND MUST STAY TOTAL. Its own header carries the ruling — "the account
// profile is SCRATCH, the conversation folder is the only durable storage" — because pool
// accounts are REUSED across different conversations and anything spared leaks to whoever leases
// that account next. There is no exemption to add here; the fix is to stop keeping durable state
// in a scratch profile at all.
//
// WHERE IT GOES INSTEAD: ~/.egpt-jsonl/<threadId>/, under the OPERATOR's profile, which nothing
// scrubs. CLAUDE_CONFIG_DIR relocates the CLI's whole config root — projects/, sessions/ and
// .claude.json — wholesale (re-measured 2026-09-11 against claude.exe 2.1.265).
//
// NOT THE CONVERSATION FOLDER, deliberately: `/agents reset` archives the whole conversation
// folder and would take the store with it. Keyed by THREAD the lifecycle is exactly right —
// `rethread` mints a new id and so gets a fresh store, `reset` orphans the old one, and ordinary
// turns reuse it.
const CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR';

// ~/.egpt-jsonl. Under the OPERATOR's home (this process runs as the operator; only the CHILD is
// a pool account), so it survives both the scrub and `/agents reset`. Injectable purely for
// tests, the same DI convention as `spawn` and `platform` — nothing in production overrides it,
// and a blank/non-string override falls back rather than resolving to a bare relative path.
export function jsonlStoreRootOf(options = {}) {
  const override = typeof options.jsonlStoreRoot === 'string' ? options.jsonlStoreRoot.trim() : '';
  return override || join(homedir(), '.egpt-jsonl');
}

// THE ONE FORMULA for "where does THIS thread's store live", exported (operator 2026-09-11) so the
// two verbs that RETIRE a thread can move it instead of orphaning it — `/agents rethread` files it
// beside the transcript it rolls, `/agents reset` sends it into the folder it archives (see
// src/spine/commands.mjs moveCliStore). It has to be shared rather than re-derived: a second
// expression of this path that drifted would leave the mover looking for a directory nothing
// writes, and it would fail SILENTLY — an absent store is indistinguishable from a being that
// never ran. Null when there is no thread (a codex/pi turn, or a caller with no id), which is
// exactly the "there is no store" answer both callers already handle.
export function jsonlStoreDirOf(threadId, options = {}) {
  const id = String(threadId ?? '').trim();
  return id ? join(jsonlStoreRootOf(options), id) : null;
}

// THE THIRD VARIABLE A SANDBOXED TURN IS HANDED (operator 2026-09-14; the being link's three joined
// it 2026-09-26, src/spine/being-link.mjs) — and the fix for
// a Bash tool that was dead on every sandboxed being on both nodes, which then silently fell back
// to PowerShell.
//
// WHAT CLAUDE CODE ACTUALLY DOES, read out of the shipped bundle (claude.exe 2.1.265/269/270, all
// three identical): it does NOT resolve `bash` from PATH. It takes CLAUDE_CODE_GIT_BASH_PATH when
// that is set, its basename is one of bash.exe/sh.exe/bash/sh, and the file exists; otherwise the
// HARDCODED C:\Program Files\Git\bin\bash.exe, then the (x86) one, then <git>\..\..\bin\bash.exe;
// otherwise "Git Bash not found; BashTool will be unavailable".
//
// THE DEFECT, REPRODUCED 2026-09-14 as a real leased pool account (reve\egpt-sbx-06, driven
// through setup/sandbox-logon-launcher.ps1 the way sandboxSpawn drives it). Git for Windows' bash
// — Claude Code's own first pick — dies under the sandbox:
//     bash: *** fatal error - NtCreateDirectoryObject(\Sessions\BNOLINKS\1\msys-2.0S5-<key>): 0xC0000022
//     exit 0xC0000142 (STATUS_DLL_INIT_FAILED)
// That 0xC0000022 is the one in the live transcripts. It is NOT the WSL launcher: System32's
// bash.exe was measured under the same sandbox exiting 1 with "Windows Subsystem for Linux has no
// installed distributions".
//
// WHY, AND IT IS WHAT DECIDES THE ORDER BELOW. An msys2/cygwin runtime keeps its shared memory in
// a per-INSTALLATION object directory under \Sessions\BNOLINKS\<session>. Measured DACL of
// \Sessions\BNOLINKS\1 on reve: the operator and the operator's logon SID hold
// CREATE_SUBDIRECTORY; Everyone holds QUERY|TRAVERSE and nothing else. A pool account is neither,
// so it can OPEN an installation's directory that is already there and can NEVER create one — and
// that directory exists only while some process of THAT SAME installation is alive in session 1.
//   C:\msys64      the operator's own shell is msys2, so its directory is up. MEASURED WORKING.
//   Git for Windows  nothing keeps a Git-bash process alive. MEASURED FAILING.
// Proven both ways: holding one operator-owned Git bash open made Git bash work from the sandbox
// too, and a third msys install that had never run failed identically — then still failed after an
// operator run of it had exited. It is not "which bash", it is "is that installation warm".
//
// SO msys64 IS FIRST, deliberately against the intuition the variable's NAME invites: Git for
// Windows is ALREADY Claude Code's own first auto-detect candidate, so naming it here would change
// nothing and fix nothing. It stays as the second candidate for a node that has no msys2 at all.
//
// THE RESIDUAL, CURED 2026-09-24 OUTSIDE THIS MODULE: on a node where nothing kept an msys2
// process alive in the session - do, whose session 1 had none - msys64's bash failed the same way.
// The launcher now grants the pool group the session logon SID's own rights on
// \Sessions\BNOLINKS\<n> at every launch (step e; THE SESSION NAMESPACE GRANT in
// setup/sandbox-account.ps1), so a box creates the directory itself and no longer depends on an
// operator process holding it open. The candidate order above is unchanged.
//
// A BASH THAT STARTS IS NOT A BASH THAT FINDS ANYTHING (measured 2026-09-27, live on kg). A boxed
// being (egpt-sbx-02) ran the pointers card's own `node "$EGPT_ASK_SPINE" browser start` in its
// Bash tool and got
//     /usr/bin/bash: line 1: node: command not found
// while the SAME session's PowerShell tool found C:\Program Files\nodejs\node.exe and the request
// worked. msys64's /etc/profile line 28 reads `case "${MSYS2_PATH_TYPE:-minimal}"`: unset means
// `minimal`, which DROPS the Windows PATH, so nothing installed under Program Files is on Bash's
// PATH. The operator's own bash has MSYS2_PATH_TYPE=inherit from the terminal that starts it — it
// is NOT in HKCU or HKLM Environment — which is why the same command works for the operator. A
// boxed session starts from a pool account's env block, which has none.
//
// SO THE BASH IS HANDED WITH `inherit`: the Bash the box is given must see the same PATH the
// operator's does. One more entry in the same one -SetEnv element, and ONLY beside
// CLAUDE_CODE_GIT_BASH_PATH — it is an msys2 variable and means nothing to anything else. `inherit`
// APPENDS the Windows PATH after /usr/local/bin:/usr/bin:/bin (the profile's MSYS branch), so msys
// tools still win over a same-named Windows one. Git for Windows' own /etc/profile line 28 already
// defaults to it (`${MSYS2_PATH_TYPE:-inherit}`, read on reve 2026-09-27), so on a node that falls
// through to that candidate the entry changes nothing.
const GIT_BASH_ENV = 'CLAUDE_CODE_GIT_BASH_PATH';
const MSYS2_PATH_TYPE_ENTRY = 'MSYS2_PATH_TYPE=inherit';

// FIRST ONE THAT EXISTS WINS; when NEITHER does this contributes nothing at all, so a node with no
// bash keeps today's argv byte for byte. NEVER System32's bash.exe — that is the WSL launcher, it
// sits on the machine PATH ahead of msys64, and it is excluded by name below rather than merely
// left out of the list.
export const GIT_BASH_CANDIDATES = ['C:\\msys64\\usr\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'];
const WSL_BASH = /[\\/]system32[\\/]bash\.exe$/i;

// Same shape as warm-cli-session.mjs's resolveClaudeBin and codex-cli-session.mjs's
// resolveCodexCommand: walk a candidate list, hand back the first that is really on disk, else
// null. `candidates` is injectable purely for tests — the same DI convention as jsonlStoreRoot
// above, and nothing in production passes it.
export function resolveSandboxGitBash(candidates = GIT_BASH_CANDIDATES) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim() || WSL_BASH.test(candidate)) continue;
    try { if (existsSync(candidate)) return candidate; } catch { /* unreadable — try the next one */ }
  }
  return null;
}

// THE REMEDY, WORD FOR WORD, IN BOTH FAILURES BELOW (operator 2026-09-06). This is the one
// credential on a sandboxed node that a human must mint by hand, and it is STATIC — so when it
// lapses, every sandboxed being on the node dies at the same moment (38 conversations across 16
// pool accounts on 2026-09-05) with nothing in the failure that says what to do. The operator
// reads this at 2am, in a chat reply or a log line, so it carries the commands themselves rather
// than pointing at a doc. NEVER the token VALUE: presence and LENGTH only (see brainpool.mjs's
// "NEVER LOGGED" note on the same value).
const OAUTH_REMEDY = [
  'It is STATIC and cannot refresh itself — your own ~/.claude login rotates every ~12h, this one never does —',
  'so it takes every sandboxed being on the node down at once. To replace it:',
  '  1. Mint one AS THE OPERATOR: the `an` Windows account, the one holding the Claude subscription login.',
  '     NEVER as a pool account (egpt-sbx-NN) — those profiles are empty and have no login, by design.',
  '       claude setup-token',
  '     That is a SUBSCRIPTION token. An `sk-ant-api...` API key will NOT work here.',
  "  2. Paste it as the TOP-LEVEL `sandbox_oauth_token:` key of THIS node's own config",
  '     (~/.egpt/config/config.yaml). It is PER NODE: kg and do each hold their own, and one',
  "     node's token does nothing for the other.",
  '     Or store it as $EGPT_HOME/secrets/claude-oauth.token: node setup/claude-oauth-token.mjs',
  '  3. Make it take effect, from the repo. setup/upgrade.ps1 drops an /upgrade the running',
  '     spine consumes; the daemon then pulls, rebuilds and respawns it, and the new config is read on the way up:',
  '       powershell -ExecutionPolicy Bypass -File setup/upgrade.ps1',
].join('\n');

// CASE B — THE CREDENTIAL IS THERE AND THE API REFUSED IT. MEASURED on 2026-09-06 against
// claude.exe 2.1.263 with a deliberately invalid token and a fresh profile, NOT assumed:
// stderr stayed EMPTY (0 bytes) and the whole failure arrived on stdout as the turn's final
// stream-json event — `{"type":"result","subtype":"success","is_error":true,
// "api_error_status":401,"result":"Failed to authenticate. API Error: 401 OAuth access token is
// invalid."}`. subtype **success**, so warm-cli-session.mjs RESOLVES the turn and the being
// replies that sentence into the chat. The resolved TEXT is therefore where a sandboxed auth
// failure actually surfaces, and the only place the remedy can be attached.
//
// NARROW BY DESIGN: the 401 AND the OAuth wording, never the vendor's whole sentence, which is
// theirs to reword. A miss costs the operator the remedy (exactly today's behaviour); a false
// positive would staple it onto an innocent reply, which requiring the 401 makes implausible.
const oauthRejected = (text) => /\b401\b/.test(text) && /oauth/i.test(text);

export function createSandboxCliSession(options = {}) {
  // sandboxed:true wraps whichever CLI engine's own session primitive spawns a
  // process — ccode (claude.exe), codex (app-server), or pi (--mode rpc) — all
  // three go through the identical `options.spawn || nodeSpawn` DI seam
  // (warm-cli-session.mjs, codex-cli-session.mjs, pi-cli-session.mjs), so
  // sandboxSpawn below wraps any of them unmodified. Mirrors brain-session.mjs's
  // engine dispatch exactly. Any OTHER engine throws here, before the inner
  // session is ever created, so a misconfigured being fails loudly instead of
  // silently running unsandboxed.
  const engine = options.engine ?? 'ccode';
  if (engine !== 'ccode' && engine !== 'claude-code' && engine !== 'codex' && engine !== 'pi') {
    throw new Error(`sandboxed: true does not support engine=${engine} (supported: ccode/claude-code, codex, pi)`);
  }

  // ...and the SAME loud-failure rule for the PLATFORM (operator 2026-09-04): the box is
  // setup/sandbox-logon-launcher.ps1 on Windows and docker/egpt-box on Linux (EDW 2026-10-24);
  // anywhere else, or on a Linux node without the launcher, there is nothing to run.
  //
  // Note the ASYMMETRY with brainpool.mjs's `sandboxed` resolution, which IS platform-aware
  // (unset at both tiers => true on win32, false elsewhere). A DEFAULT may be platform-aware
  // because nobody asked for it. AN EXPLICIT REQUEST MAY NOT BE SILENTLY DOWNGRADED: reaching
  // this factory at all means some tier said `sandboxed: true`, so we refuse rather than quietly
  // run the being unsandboxed behind a config key that claims otherwise. Thrown BEFORE the inner
  // session exists — and therefore before any spawn — exactly like the engine check above.
  // AND THE REMEDY DEPENDS ON WHICH RUNG ASKED (2026-09-23). Since the access-level default
  // became 'sandbox', a being that declares NOTHING reaches here on a posix node — and for that
  // being `sandboxed: false` is DEAD config, because access_level 'sandbox' forces the box ahead
  // of it (resolveSandboxed rung 1). Naming only that remedy would send the operator to a line
  // that changes nothing, so both are named and the message says which is which.
  const platform = options.platform ?? process.platform;   // injectable for tests, same DI convention as `spawn` below
  const boxLauncher = options.boxLauncher ?? BOX_LAUNCHER;   // injectable for tests
  const noBox = boxUnavailable(platform, boxLauncher);
  if (noBox) {
    throw new Error(`sandboxed: true does not support platform=${platform} here — ${noBox}. Run this node on Windows or in the eGPT image, or give this agent an explicit \`access_level: regular\` (the default level is now 'sandbox', which FORCES the box on — under it a \`sandboxed: false\` is dead config, not an override).`);
  }

  const _spawn = options.spawn || nodeSpawn;   // injectable for tests, same DI convention as warm-cli-session.mjs
  // The same hook every engine session already logs through (warm-sessions.mjs hands it to
  // makeSession); sandboxSpawn uses it only for the launcher's launch line, see tapLaunchLine.
  const onLog = typeof options.onLog === 'function' ? options.onLog : null;

  // Normalised ONCE, here, so sandboxSpawn stays a pure argv build: a non-string, an empty
  // string and an all-whitespace string all collapse to '' = "no credential", and the psArgs
  // spread below then contributes ZERO elements. Read from options like every other field —
  // brainpool.mjs only puts it there when the being actually resolved `sandboxed: true`.
  const oauthToken = typeof options.sandboxOauthToken === 'string' ? options.sandboxOauthToken.trim() : '';

  // CASE A — THE CREDENTIAL IS SIMPLY NOT THERE (operator 2026-09-06). Third guard, same loud
  // shape and same position as the engine and platform checks above: thrown before the inner
  // session exists, therefore before any spawn. Without it the turn spawned with NOTHING (the
  // -SetEnv spread above contributes zero elements), reached the API with no credential, and
  // died deep inside the CLI in a message that named neither the config key nor the fix.
  //
  // ccode ONLY, deliberately. CLAUDE_CODE_OAUTH_TOKEN is a Claude Code credential and the
  // remedy below is `claude setup-token`; a sandboxed codex/pi being authenticates some other
  // way entirely, so refusing it with THIS text would be a confident wrong diagnosis. Those two
  // keep exactly today's behaviour — no token, no -SetEnv, spawn unchanged.
  if ((engine === 'ccode' || engine === 'claude-code') && !oauthToken) {
    throw new Error(
      'sandboxed: true has NO credential: config.yaml\'s `sandbox_oauth_token` is unset or blank (and there is no secrets/claude-oauth.token), and it is the '
      + 'ONLY credential a sandboxed turn ever gets — the leased pool account it runs as has an empty profile and '
      + 'is denied your ~/.claude by the very ACLs that make the sandbox a sandbox.\n' + OAUTH_REMEDY,
    );
  }

  // THIS THREAD'S OWN CLI STORE — see CONFIG_DIR_ENV above for what it is and why it moved.
  // Resolved HERE, once, next to the other guards and before the inner session exists, because
  // three things downstream need the same answer and must never disagree: the -SetEnv entry that
  // points the CLI at it, the -SharePath entry that gets the leased account an ACE on it, and
  // the `--session-id` the CLI is told to open it under.
  //
  // ccode ONLY. CLAUDE_CONFIG_DIR is a Claude Code variable; a sandboxed codex/pi turn keeps its
  // argv byte-identical to what it was — no store, no extra -SetEnv entry, no extra share path.
  //
  // THE THREAD ID IS OURS TO MINT when the caller has none (a fresh thread), and claude-args.mjs
  // turns it into `--session-id`. That is the whole reason the store can exist BEFORE the first
  // byte: letting the CLI mint the id would leave turn 1 with nowhere to write. Same shape
  // pi-cli-session.mjs:110 already uses. `options.sessionId` — a thread we are RESUMING — always
  // wins, and then it is `--resume` that runs, not `--session-id`.
  const isCcode = engine === 'ccode' || engine === 'claude-code';
  const threadId = !isCcode ? null
    : ((typeof options.sessionId === 'string' && options.sessionId.trim()) ? options.sessionId.trim() : randomUUID());
  const jsonlStoreDir = jsonlStoreDirOf(threadId, options);
  if (jsonlStoreDir) {
    // LOUD, AND BEFORE ANY SPAWN — same discipline as the three guards above. The tempting
    // alternative (log it and carry on with CLAUDE_CONFIG_DIR unset) is not a fallback, it is
    // THIS EXACT BUG restored invisibly: the CLI would silently go back to writing into the
    // scratch profile that step (f) empties, and the being would go back to losing its memory on
    // every cold start with nothing anywhere saying so.
    try {
      mkdirSync(jsonlStoreDir, { recursive: true });
    } catch (err) {
      throw new Error(
        `sandboxed: true could not create this thread's CLI store at ${jsonlStoreDir} — ${err?.message ?? err}. `
        + 'That directory IS the sandboxed being\'s memory: it holds the transcript the next cold turn resumes from, '
        + 'and it must live outside the leased pool account\'s profile because setup/sandbox-logon-launcher.ps1 empties '
        + 'that profile on every lease acquire. Refusing the turn rather than running it without a store, which would '
        + 'silently lose the thread on the next cold start.',
      );
    }
  }

  // THE OS-LAYER, FULL-ACCESS HALF OF A BEING'S `allowed_paths` (brainpool.mjs's
  // sandboxSharePathsFor, handed here as options.sandboxSharePaths — the read-only half is the
  // block below). Same normalisation discipline as the token
  // above, and for the same reason — sandboxSpawn must stay a pure argv build: anything that
  // is not a non-blank string is dropped, duplicates are dropped, and an empty result
  // contributes ZERO argv elements so the no-share argv is byte-identical to what it was.
  //
  // WHY IT EXISTS: `allowed_paths` produced an `--add-dir` at the CLI layer and NOTHING at the
  // OS layer, so under the sandbox the folder was permitted by Claude Code and denied by the
  // kernel — the being was told it may use a directory that then refused it. Under the
  // `all`/`sandbox` tiers there is no CLI layer at all (confinementFor returns {} for
  // dangerously_skip_permissions), so the launcher's ACE is the ONLY way a shared folder is
  // reachable at all.
  //
  // ...AND THIS THREAD'S STORE RIDES THE SAME LIST (operator 2026-09-11). It is a per-path ACE
  // on exactly one directory, granted and revoked with the lease, which is precisely what step
  // (d2) already does — so there is no second mechanism, only one more entry. LAST, after the
  // being's own paths, so the caller's declaration order is unchanged. THE THREAD'S OWN
  // DIRECTORY, never ~/.egpt-jsonl itself: granting the root would hand every lease every
  // thread's transcripts, which is the one thing this must not do.
  const sharePaths = [...new Set(
    [
      ...(Array.isArray(options.sandboxSharePaths) ? options.sandboxSharePaths : []),
      ...(jsonlStoreDir ? [jsonlStoreDir] : []),
    ]
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim()),
  )];

  // ...AND THE READ-ONLY HALF OF THE SAME `allowed_paths` (operator 2026-09-13), normalised the
  // identical way and kept in its OWN list because the launcher grants it a DIFFERENT ACE:
  // ReadAndExecute, against Modify for the list above. Until this existed both classes rode
  // `sharePaths` and the launcher's one ACE mode made every declared path writable, so a being
  // holding Bash wrote past the CLI layer's read-only deny rule (brainpool.mjs's
  // sandboxSharePathsFor carries the full account).
  //
  // TWO FLAGS, NOT ONE FLAG OF {path, access} OBJECTS: the launcher's ConvertFrom-JsonArgv is
  // ONE parser for every list it takes — "a JSON array of strings", and anything else
  // throws by name — and that parser is the reason no caller data ever reaches PowerShell's
  // parameter binder. A second element TYPE inside it would be a union at exactly the boundary
  // that must stay dumb. A fourth flag of the same shape costs the contract nothing, and a
  // launcher invoked with only -SharePath behaves as it always did (the new parameter's default
  // is "no entries").
  //
  // A PATH THAT IS ALSO WRITABLE IS DROPPED FROM HERE, so the launcher is never handed two
  // classes for one path. allowedPathsFor puts each declared path in exactly one bucket, so this
  // cannot come from a being's config; the thread store above is the only other contributor and
  // it must stay writable.
  const sharePathsReadOnly = [...new Set(
    (Array.isArray(options.sandboxSharePathsReadOnly) ? options.sandboxSharePathsReadOnly : [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim()),
  )].filter((p) => !sharePaths.includes(p));

  // THE NODE'S READ MOUNTS (operator 2026-09-28, config.yaml `global_read_paths`, validated by
  // brainpool.mjs's globalReadPathsOf and handed here as options.sandboxReadMounts): a junction of
  // each name beside `src` in the pool profile, onto a folder the pool GROUP already reads through
  // the provisioner's standing grant - so, unlike the two lists above, no ACE is written per turn.
  // NAME=PATH STRINGS, the -SetEnv shape, because ConvertFrom-JsonArgv parses a JSON array of
  // strings and nothing else (see the TWO FLAGS note above). An entry missing either half is
  // dropped, and none at all contributes ZERO argv elements.
  const readMounts = readMountEntriesOf(options.sandboxReadMounts);

  // THE PIN (brainpool.mjs, conversations.yaml sandbox_pin): this being-in-conversation leases only its
  // own pool account, which keeps the pin's standing ACEs across leases (setup/sandbox-account.ps1,
  // PINNED ACCOUNTS). Windows only — the Linux box already gives each conversation folder its own uid.
  const pin = pinOf(options.sandboxPin, platform, onLog);

  // BOX AS (operator 2026-12-08, src/spine/box-as.mjs): the conversation folder whose identity this box takes on
  // (egpt-box -AsFolder). The spine decides it (config box_as, validated in brainpool); here it is only passed on.
  // Linux only: elsewhere it is dropped with a line, so the launch is the being's own.
  const asFolder = typeof options.sandboxAs === 'string' ? options.sandboxAs.trim() : '';
  if (asFolder && platform !== 'linux') onLog?.(`box_as: ignored - Linux only (platform=${platform})`);
  const boxAsFolder = platform === 'linux' ? asFolder : '';

  // THE BASH THE CLI'S OWN Bash TOOL WILL SPAWN — see GIT_BASH_ENV above for the measured defect
  // and for why msys64 is the first candidate. Windows only (Linux has /bin/bash), and ccode ONLY, exactly like CLAUDE_CONFIG_DIR:
  // CLAUDE_CODE_GIT_BASH_PATH is a Claude Code variable, so a codex/pi turn is untouched. Null
  // when the node has neither candidate, and then the spread below contributes ZERO elements.
  //
  // PER-SPAWN, NOT MACHINE SCOPE, and that is the whole point of routing it through -SetEnv:
  // provision-sandbox-account.ps1's PI_CODING_AGENT_DIR comment records the cost of the other way
  // ("redirects EVERY pi on the box, including the operator's own terminal. Not eGPT's call to
  // make"). It had no per-spawn channel; this one does.
  const gitBash = isCcode && platform === 'win32' ? resolveSandboxGitBash(options.gitBashCandidates) : null;

  // THE BEING'S WAY TO ASK ITS SPINE FOR THE BROWSER (operator 2026-09-26: "for now only the
  // browser") — a secret minted for THIS session, plus the port to dial and the client to dial it
  // with, as three more entries in the one -SetEnv element (src/spine/being-link.mjs owns all of
  // it). `options.beingLink` is the handle brainpool hands a boxed turn: it mints for that being in
  // that room and nothing else, so this module never learns who it is minting for.
  //
  // MINTED LAST, after every guard above has had its chance to throw, so a refused session leaves
  // no live secret behind; revoked when the session closes (withLinkRevoked below) — the warm pool
  // closes a session on every eviction.
  //
  // ccode ONLY, like the two variables above, though not for their reason — this credential is
  // not Claude-specific. A boxed codex/pi turn keeps its argv byte-identical until a being on one
  // of those engines needs the browser; widening it is this one condition. Absent handle (every
  // caller before this existed, every test that passes none) contributes nothing at all.
  const link = isCcode && typeof options.beingLink?.mint === 'function' ? options.beingLink.mint() : null;

  // The -SetEnv payload, built ONCE beside the share list rather than inside sandboxSpawn, for
  // the same reason everything else here is: sandboxSpawn stays a pure argv build. Still ONE argv
  // element however many entries — a second -SetEnv FLAG would be the bug, another entry in the
  // one JSON array is not.
  const setEnv = [
    ...(oauthToken ? [`${OAUTH_ENV_NAME}=${oauthToken}`] : []),
    ...(jsonlStoreDir ? [`${CONFIG_DIR_ENV}=${jsonlStoreDir}`] : []),
    ...(gitBash ? [`${GIT_BASH_ENV}=${gitBash}`, MSYS2_PATH_TYPE_ENTRY] : []),
    ...(link ? link.env : []),
    ...(isCcode && Array.isArray(options.backgroundAgentEnv) ? options.backgroundAgentEnv : []),
  ];

  function sandboxSpawn(bin, args, spawnOpts) {
    // spawnOpts.cwd is already normalizeCwd()'d by warm-cli-session.mjs's
    // spawnProc() by the time we're called; fall back to the raw
    // options.cwd only for the (untested-in-practice) case spawnProc ran
    // with no cwd at all.
    const targetFolder = spawnOpts?.cwd ?? options.cwd;
    const [cmd, argv, opts] = launchCommand(platform, { targetFolder, sharePaths, sharePathsReadOnly, setEnv, readMounts, pin, asFolder: boxAsFolder, bin, args }, boxLauncher, spawnOpts);
    if (boxAsFolder) { try { options.onBoxAs?.(); } catch { /* the audit is best effort; the launch is already decided */ } }
    const proc = _spawn(cmd, argv, opts);
    if (onLog) tapLaunchLine(proc?.stderr, onLog);
    return proc;
  }

  if (engine === 'codex') return createCodexCliSession({ ...options, spawn: sandboxSpawn });
  if (engine === 'pi') return createPiCliSession({ ...options, spawn: sandboxSpawn });
  // Case A above guarantees a non-empty token on this path, so the length below is always the
  // length of a real credential — never zero, and never the value itself.
  // `newSessionId` is what claude-args.mjs turns into `--session-id` — and ONLY when there is no
  // `options.sessionId` to `--resume`, so a resumed thread's argv is unchanged. Spread in only
  // when there is one (ccode), so the codex/pi options object is untouched.
  return withLinkRevoked(withOauthRemedy(
    createWarmCliSession({ ...options, beingLink: null, backgroundAgentEnv: null, spawn: sandboxSpawn, ...(threadId ? { newSessionId: threadId } : {}) }),
    oauthToken.length,
  ), link);
}

// ONE ARGV ELEMENT PER LAUNCHER PARAMETER, AND EVERY LIST IS A JSON ARRAY. This is THE one place
// the launcher's argv is built — a boxed turn's (sandboxSpawn) and a being's boxed heartbeat
// command's (spawnBoxedCommand) — and the contract is the launcher's own PARAMS header. Every
// JSON.stringify() below is LOAD-BEARING, not tidiness — passed as bare tokens instead,
// PowerShell's parameter binder:
//   * ATE the inner argv's `--verbose`, prefix-matching [CmdletBinding()]'s common
//     -Verbose switch, which made `--print --output-format stream-json` illegal and killed
//     every sandboxed ccode turn before the model ("requires --verbose");
//   * bound only the FIRST value of a multi-value flag and spilled the rest into the inner
//     argv, silently (`-SharePath A B` -> SharePath=[A], InnerArgs=[B, ...]);
//   * rejected the empty `--setting-sources ''` element outright.
// Inside a JSON string none of the three defects has a token the binder can see.
//
// ORDER: the optional flags stay BEFORE -InnerBin and -InnerArgs comes last. Nothing binds
// by position any more, so this is purely for readers — the argv reads in the same order
// the launcher's param block declares.
function launcherArgv({ targetFolder, sharePaths = [], sharePathsReadOnly = [], setEnv = [], readMounts = [], pin = null, asFolder = '', bin, args }) {
  return [
    '-TargetFolder', targetFolder,
    // The borrowed identity (Linux box only): absent for every being that borrows none.
    ...(asFolder ? ['-AsFolder', asFolder] : []),
    // WITH NO SHARE PATHS AND NO TOKEN both spreads are EMPTY and the launcher's own
    // defaults ('' = "no entries") apply. That is the common case and it must stay unchanged.
    ...(sharePaths.length ? ['-SharePath', JSON.stringify(sharePaths)] : []),
    // The read-only class, same shape, its own flag. Absent entirely when there are none, so
    // the argv of every being that declares no read-only path is byte-identical to before.
    ...(sharePathsReadOnly.length ? ['-SharePathReadOnly', JSON.stringify(sharePathsReadOnly)] : []),
    // ONE -SetEnv element carrying every NAME=VALUE this turn needs, exactly as before — the
    // store's CLAUDE_CONFIG_DIR is a second ENTRY in that one JSON array, not a second flag.
    // (The launcher's Set-EnvBlockEntry re-sorts the block itself, so the order here is only
    // for readers.) A codex/pi turn has no store, so with a token alone this is byte-identical
    // to what it was, and with neither it still contributes ZERO argv elements.
    // Linux only: on win32 launchCommand moves this list into EGPT_BOX_SETENV.
    ...(setEnv.length ? ['-SetEnv', JSON.stringify(setEnv)] : []),
    // The node's read mounts, same shape, its own flag; absent when the node has none.
    ...(readMounts.length ? ['-ReadMounts', JSON.stringify(readMounts)] : []),
    // The pin, absent for every unpinned turn.
    ...(pin ? ['-PinKey', pin.key] : []),
    ...(pin?.writable.length ? ['-PinSharePath', JSON.stringify(pin.writable)] : []),
    ...(pin?.readOnly.length ? ['-PinSharePathReadOnly', JSON.stringify(pin.readOnly)] : []),
    '-InnerBin', bin,
    // The WHOLE inner argv as ONE element. Empty elements, `--flags` and repeated flags all
    // ride INSIDE the JSON, verbatim, and the launcher's ConvertFrom-JsonArgv hands them to
    // CreateProcessWithLogonW one array slot each.
    '-InnerArgs', JSON.stringify(Array.isArray(args) ? args : []),
  ];
}

// brainpool.mjs's sandboxPin ({ key, writable, readOnly }) as launcherArgv takes it, or null. Paths
// normalised like the share lists; one in both classes stays writable.
function pinOf(pin, platform, onLog) {
  if (typeof pin?.key !== 'string' || !pin.key.trim()) return null;
  if (platform !== 'win32') { onLog?.(`sandbox: sandbox_pin is Windows-only - ignored on ${platform}`); return null; }
  const list = (v) => [...new Set((Array.isArray(v) ? v : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim()))];
  const writable = list(pin.writable);
  return { key: pin.key.trim(), writable, readOnly: list(pin.readOnly).filter((p) => !writable.includes(p)) };
}

// brainpool.mjs's globalReadPathsOf list ({name, path}) as the launcher's -ReadMounts entries — see
// THE NODE'S READ MOUNTS in createSandboxCliSession, the first of the two callers.
function readMountEntriesOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((m) => typeof m?.name === 'string' && m.name && typeof m?.path === 'string' && m.path)
    .map((m) => `${m.name}=${m.path}`);
}

// A HEARTBEAT COMMAND A BEING WROTE, RUN IN ITS BOX (operator 2026-09-28: "structural: no ai.
// usually datetime and command. being are allowed any command, since they are sandboxed and the
// command runs under their unprivileged account"; 2026-09-27: "a heartbeat of a sandboxed being must
// also run sandboxed"). The spine's own command beats run `<bash> -c <command>` as the OPERATOR
// (heartbeat-loader.mjs _spawnAction); a command from <room>/heartbeats/ must never run there, so
// boot hands it here instead, after refusing it for a conversation that does not run boxed.
//
// IT IS THE LAUNCH A TURN MAKES, WITH A BASH WHERE THE CLI WOULD BE: the same launcherArgv, the
// conversation's folder as -TargetFolder — so the launcher leases a pool account for THAT folder,
// grants it the Modify ACE on it, and runs the inner process with its cwd on the `egpt` mount of it,
// i.e. in the room — and the same read mounts a boxed turn gets. -SetEnv carries the bash pair a
// boxed CLI is handed (CLAUDE_CODE_GIT_BASH_PATH + MSYS2_PATH_TYPE=inherit, see GIT_BASH_ENV above)
// and nothing else of a turn's: no CLI store, no share path, none of the operator's own environment.
// THE ONE EXCEPTION IS THE CREDENTIAL (operator 2026-09-28: "a sandboxed being is running claude from
// sandbox credentials and thus executes any command with those privileges"), whenever the caller hands
// one — boot does for every beat when config.yaml has sandbox_oauth_token: CLAUDE_CODE_OAUTH_TOKEN
// (OAUTH_ENV_NAME above), in the same one -SetEnv element, normalised the same way, never logged. A
// `script_path:` beat's textecute needs it for its own Claude session; a command holds nothing its
// box's turns do not. The bash is THE resolver's (resolveSandboxGitBash, msys64 first, never WSL), the one the
// loader runs the operator's beats under, handed `-c <command>` exactly as they are (measured live
// 2026-09-28 as egpt-sbx-00 through the launcher: the non-login `bash -c` finds /usr/bin's date and
// cat, node and git, and PWD is the room's mount).
//
// THE 1024-CHARACTER CEILING. The launcher's Invoke-AsLeasedAccount BUDGET note: CreateProcessWithLogonW
// refuses (E_INVALIDARG, measured 2026-08-26) a command line over 1024 characters. What it is handed
// is InnerBin and InnerArgs, each through Format-Win32Arg, which at WORST doubles a character (a `"`
// becomes `\"`, backslashes before one double) plus two quotes. So `-c <command>` goes inline only
// when that worst case fits; otherwise the command is WRITTEN TO A FILE IN THE ROOM (`commandFile`,
// relative to it — the caller names it) and bash runs the file by its relative path, which resolves
// from the inner cwd, the room's own mount. The file sits under the room's ACL, so the leased account
// the launcher grants reads it; the argv then carries only a short path. Not stdin: a command that
// reads stdin itself would eat its own script.
//
// THROWS, before any spawn, where there is no box (boxUnavailable) and, on Windows, with no POSIX bash — the caller's run
// then FAILS, loudly, and nothing runs anywhere else.
const LOGON_CMDLINE_MAX = 1024;
export function spawnBoxedCommand({ targetFolder, command, commandFile, readMounts, sandboxOauthToken, beingLink = null, spawn = nodeSpawn, setPriority, platform = process.platform, gitBashCandidates, boxLauncher = BOX_LAUNCHER, writeFile = writeFileSync, onLog = null } = {}) {
  const noBox = boxUnavailable(platform, boxLauncher);
  if (noBox) throw new Error(`refused — a command a being wrote runs in its box, and ${noBox}`);
  const win = platform === 'win32';
  const bash = win ? resolveSandboxGitBash(gitBashCandidates) : '/bin/bash';
  if (!bash) throw new Error(`refused — no POSIX bash for the box: none of ${GIT_BASH_CANDIDATES.join(', ')} exists`);
  let args = ['-c', command];
  if (bash.length + 2 * command.length + 8 > LOGON_CMDLINE_MAX) {
    writeFile(join(targetFolder, commandFile), `${command}\n`, 'utf8');
    args = [commandFile.replaceAll('\\', '/')];
  }
  const oauthToken = typeof sandboxOauthToken === 'string' ? sandboxOauthToken.trim() : '';   // createSandboxCliSession's normalisation
  const link = typeof beingLink?.mint === 'function' ? beingLink.mint() : null;   // one credential per run, revoked when it ends
  const setEnv = [
    ...(oauthToken ? [`${OAUTH_ENV_NAME}=${oauthToken}`] : []),
    ...(win ? [`${GIT_BASH_ENV}=${bash}`, MSYS2_PATH_TYPE_ENTRY] : []),
    ...(link ? link.env : []),
  ];
  const [cmd, argv, opts] = launchCommand(platform, { targetFolder, setEnv, readMounts: readMountEntriesOf(readMounts), bin: bash, args }, boxLauncher, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: targetFolder });
  const proc = spawn(cmd, argv, opts);
  lowerChild(proc?.pid, { onLog, setPriority });
  if (link) { proc?.once?.('close', link.revoke); proc?.once?.('error', link.revoke); }
  proc?.stdin?.end?.();   // a beat has no input: a command that reads stdin gets EOF, not a wait
  if (onLog) tapLaunchLine(proc?.stderr, onLog);
  return proc;
}

// THE CREDENTIAL DIES WITH ITS SESSION. Mutates close() for withOauthRemedy's reason (a spread
// would freeze the `sessionId` getter). Revoked BEFORE the inner close, so a request racing the
// shutdown is refused rather than served for a process that is on its way out.
function withLinkRevoked(session, link) {
  if (!link) return session;
  const innerClose = session.close.bind(session);
  session.close = (...a) => { link.revoke(); return innerClose(...a); };
  return session;
}

// THE LAUNCHER'S ONE SUCCESS-PATH LINE, FORWARDED TO THE DAEMON LOG (2026-09-23). The launcher
// logs to stderr only, and every engine keeps stderr in a failure-tail buffer that is printed only
// when a turn FAILS — so on a successful turn the line naming the leased account, the cwd and the
// state of the `egpt` mount was discarded, and a being quoting the wrong `pwd` could not be
// diagnosed. This is an EXTRA listener beside the engine's own: an EventEmitter hands every
// listener the same chunk, so the engine's buffer is byte-identical with or without it.
// ONE line: only the launcher's `launch` summary (sandbox-account.ps1's Get-SandboxLaunchSummary),
// never the rest of its stderr; the listener detaches once it has it, so a long-lived warm CLI
// pays nothing once the launch line has passed. Chunks are Buffers for pi (it never sets an encoding),
// hence the decoder: a Room path is often a person's name, and a split multi-byte character must
// not mangle it.
const LAUNCH_LINE = 'sandbox-logon-launcher: launch ';
function tapLaunchLine(stderr, onLog) {
  if (typeof stderr?.on !== 'function') return;
  const decoder = new StringDecoder('utf8');
  let buf = '';
  const tap = (chunk) => {
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const lines = buf.split('\n');
    buf = lines.pop().slice(-4000);   // bounded: until the line arrives this is the CLI's stderr too
    const hit = lines.map((l) => l.trim()).find((l) => l.startsWith(LAUNCH_LINE));
    if (!hit) return;
    stderr.removeListener('data', tap);
    onLog(hit);
  };
  stderr.on('data', tap);
}

// Case B's other half: the resolved text of a turn the API refused gets the remedy stapled to
// it, so the sentence the being would otherwise post into the chat ("Failed to authenticate.
// API Error: 401 OAuth access token is invalid.") carries the fix with it. Only ever reached
// from the ccode branch above, which is only ever reached for `sandboxed: true` — a
// non-sandboxed turn never constructs this wrapper at all, so its path is untouched.
//
// MUTATES the one method instead of spreading into a new object: warm-cli-session.mjs returns
// `sessionId` as a GETTER, and a spread would freeze it to the value it had at creation (null)
// rather than tracking the live session id.
function withOauthRemedy(session, tokenLength) {
  const innerTurn = session.turn.bind(session);
  session.turn = async (message, onUpdate) => {
    const r = await innerTurn(message, onUpdate);
    if (typeof r?.text !== 'string' || !oauthRejected(r.text)) return r;
    return {
      ...r,
      text: `${r.text}\n\n[egpt] THE SANDBOX CREDENTIAL WAS REJECTED. config.yaml's \`sandbox_oauth_token\` (or secrets/claude-oauth.token) is set `
        + `(${tokenLength} characters) but the API refused it — expired, revoked, or truncated on paste.\n${OAUTH_REMEDY}`,
    };
  };
  return session;
}
