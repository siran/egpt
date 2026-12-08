// src/spine/box-sudo.mjs — BOX SUDO (operator 2026-12-08): a boxed being borrows ANOTHER conversation's
// box for ONE command, like sudo. Every sandboxed conversation runs as its own Unix uid (docker/egpt-box)
// and its folder's .ssh/ is private to that box, so two conversations keep separate access. When being B
// must act with A's access (A's uid, A's folder as cwd, A's grants) it asks the spine:
//
//     node "$EGPT_ASK_SPINE" box run <folder> -- <command line>
//
// and B never holds a copy of A's credentials: the command runs INSIDE A's box and only its output returns.
//
// THE SPINE IS THE ENFORCEMENT POINT. Who is asking comes from the being-link session (never from the
// frame); what may be borrowed is the asking being's `box_sudo:` list in conversations.yaml
// (agents.<being>.box_sudo, folder paths in the allowed_paths key forms). The `<folder>` the being types
// only SELECTS an entry of that list — a basename or the full path, matched exactly after normalisation —
// and the target path used is always the CONFIG's, never the being's. Absent/empty list = off. Only a
// boxed (sandboxed) being on Linux may ask; elsewhere it is refused with a one-line reason.
//
// THE LAUNCH is the one a boxed heartbeat command makes (sandbox-cli-session.mjs spawnBoxedCommand):
// sudo -n egpt-box -TargetFolder <A's folder> [-SharePath/-SharePathReadOnly A's grants] [-ReadMounts]
// -InnerBin /bin/bash -InnerArgs ["-lc", <command>]. NO -SetEnv at all: no Claude OAuth token and no
// being-link secret (the box sets PATH/HOME/LANG itself), and no stdin. NO LIMITS BY DEFAULT (operator
// 2026-12-08: "long running commands can be run"): no timeout and no output cap unless a caller passes
// timeoutMs / outputCap. A spine restart still ends a command in flight (it is the spine's child). Every request, allowed or refused, is audited through onLog and, when wired,
// one line to the log channel (notify).
import { basename, resolve, relative, isAbsolute, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const BOX_RUN_TIMEOUT_MS = null;   // no limit (operator 2026-12-08)
export const BOX_RUN_OUTPUT_CAP = null;   // no limit (operator 2026-12-08)
export const BOX_RUN_COMMAND_MAX = 16 * 1024;
const KILL_GRACE_MS = 5000;

// The allowed_paths key forms: msys `/c/..` -> `C:/..` (a mirror of brainpool's normalizeCwd), trimmed,
// trailing separators dropped.
export function normalizeBoxPath(p) {
  let s = String(p ?? '').trim();
  const m = s.match(/^\/([a-zA-Z])\/(.*)$/);
  if (m) s = `${m[1].toUpperCase()}:/${m[2]}`;
  if (isAbsolute(s)) s = resolve(s);
  return s.length > 1 ? s.replace(/[\\/]+$/, '') : s;
}

/**
 * Which box_sudo entry did the being name? `requested` is a basename (no separator) or a full path.
 * @returns {{ path: string }|{ reason: string }}
 */
export function matchBoxSudo(list, requested) {
  const entries = [...new Set((Array.isArray(list) ? list : []).filter((e) => typeof e === 'string' && e.trim()).map(normalizeBoxPath))];
  if (!entries.length) return { reason: 'box_sudo is not configured for this being' };
  const want = String(requested ?? '').trim();
  if (!want) return { reason: 'no folder named' };
  const hits = /[\\/]/.test(want)
    ? entries.filter((e) => e === normalizeBoxPath(want))
    : entries.filter((e) => basename(e) === want);
  if (hits.length === 1) return { path: hits[0] };
  return { reason: hits.length ? `"${want}" matches more than one box_sudo entry; name the full path` : `"${want}" is not in this being's box_sudo list` };
}

/** Folder -> conversation address ({ surface, slug } -> `ns`), by the three roots slugDir/Room use; null if outside them. */
export function entityOfFolder(folder, { conversationsRoot, roomsRoot, agentsRoot }) {
  const under = (root) => {
    const rel = relative(resolve(root), resolve(folder));
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep) : null;
  };
  let parts = under(conversationsRoot);
  if (parts?.length === 2) return `${parts[0]}/${parts[1]}`;
  parts = under(roomsRoot);
  if (parts?.length === 1) return `room/${parts[0]}`;
  parts = under(agentsRoot);
  if (parts?.length === 1) return `agent/${parts[0]}`;
  return null;
}

const oneLine = (s, n) => JSON.stringify(String(s ?? '').slice(0, n));

/**
 * @param {object} o
 * @param {(who: object) => Promise<{ list: string[], sandboxed: boolean }>} o.boxSudoOf  the ASKING being's box_sudo + whether it runs boxed here
 * @param {(folder: string, who: object) => Promise<{ folder: string, writable?: string[], readOnly?: string[], readMounts?: object[] }>} o.targetOf
 *        the target conversation's launch parameters (its own allowed_paths grants, the node's read mounts); THROWS with the reason when it is no boxed conversation
 * @param {Function} o.spawnBox  sandbox-cli-session.mjs spawnBoxedCommand (injected: tests never run sudo)
 * @param {(line: string) => void} [o.onLog]
 * @param {(line: string) => any} [o.notify]  one line to the log channel (log_to_group), best effort
 * @param {string} [o.platform]
 * @param {number|null} [o.timeoutMs]  null (default): the command runs as long as it runs
 * @param {number|null} [o.outputCap]  null (default): all of its output comes back
 * @param {object} [o.env]   spawn env of the sudo process
 */
export function createBoxSudo({ boxSudoOf, targetOf, spawnBox, onLog = () => {}, notify = null, platform = process.platform, timeoutMs = BOX_RUN_TIMEOUT_MS, outputCap = BOX_RUN_OUTPUT_CAP, env = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' } } = {}) {
  return {
    /** Never throws. Resolves { ok, reason?, detail, data?: { code, output, truncated } }; ok is false only for a refusal / failure to run. */
    async run(who, { folder, command } = {}) {
      const tag = `${who?.being || '?'} (${who?.surface || '?'}/${who?.slug || '?'})`;
      let target = String(folder ?? '');
      const audit = (outcome) => {
        const line = `box sudo: ${tag} → ${oneLine(target, 120)} ${oneLine(command, 200)} → ${outcome}`;
        try { onLog(line); } catch { /* logging */ }
        if (notify) { try { Promise.resolve(notify(line)).catch(() => {}); } catch { /* best effort */ } }
      };
      const refuse = (reason, detail) => { audit(`REFUSED (${reason}): ${detail}`); return { ok: false, reason, detail }; };
      try {
        if (typeof command !== 'string' || !command.trim()) return refuse('bad-request', 'no command given');
        if (command.length > BOX_RUN_COMMAND_MAX) return refuse('bad-request', `the command is over ${BOX_RUN_COMMAND_MAX} characters`);
        if (typeof folder !== 'string' || !folder.trim()) return refuse('bad-request', 'no folder named');
        if (platform !== 'linux') return refuse('unsupported', `box sudo is Linux-only (platform=${platform})`);
        if (who?.boxed !== true) return refuse('not-boxed', 'only a sandboxed being may borrow another conversation\'s box');
        const me = await boxSudoOf(who);
        if (!me?.sandboxed) return refuse('not-boxed', 'this being does not run sandboxed here; box sudo is for sandboxed beings');
        const hit = matchBoxSudo(me.list, folder);
        if (!hit.path) return refuse('not-allowed', hit.reason);
        target = hit.path;
        let t;
        try { t = await targetOf(hit.path, who); } catch (e) { return refuse('unknown-folder', String(e?.message ?? e)); }
        let proc;
        try {
          // NO sandboxOauthToken, NO beingLink: nothing of the asking being's, nor of the spine's, enters A's box.
          proc = spawnBox({ targetFolder: t.folder, command, sharePaths: t.writable ?? [], sharePathsReadOnly: t.readOnly ?? [], readMounts: t.readMounts, login: true, inline: true, env, platform, onLog: (m) => onLog(`box sudo: ${m}`) });
        } catch (e) { return refuse('launch-failed', String(e?.message ?? e)); }
        const r = await collect(proc, { timeoutMs, outputCap });
        audit(r.timedOut ? `TIMEOUT after ${Math.round(timeoutMs / 1000)}s${r.truncated ? ' (output truncated)' : ''}` : `exit ${r.code}${r.truncated ? ' (output truncated)' : ''}`);
        if (r.timedOut) return { ok: false, reason: 'timeout', detail: `the command ran past ${Math.round(timeoutMs / 1000)}s and was killed`, data: { code: 1, output: r.output, truncated: r.truncated } };
        return { ok: true, detail: `exit ${r.code}`, data: { code: r.code, output: r.output, truncated: r.truncated } };
      } catch (e) {
        return refuse('failed', String(e?.message ?? e));
      }
    },
  };
}

// stdout+stderr in arrival order, capped only when outputCap is set; the child is killed at the timeout only when
// timeoutMs is set. No stdin (the runner ends it).
function collect(proc, { timeoutMs, outputCap }) {
  return new Promise((resolveRun) => {
    let out = '', truncated = false, done = false, timedOut = false, timer = null;
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    const take = (i) => (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoders[i].write(chunk);
      if (outputCap == null) { out += text; return; }
      if (out.length >= outputCap) { if (text) truncated = true; return; }
      if (out.length + text.length > outputCap) { out += text.slice(0, outputCap - out.length); truncated = true; } else out += text;
    };
    const finish = (code) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolveRun({ code: Number.isInteger(code) ? code : 1, output: out, truncated, timedOut });
    };
    proc?.stdout?.on?.('data', take(0));
    proc?.stderr?.on?.('data', take(1));
    proc?.once?.('error', (e) => { take(1)(`\n[spawn error: ${e?.message ?? e}]\n`); finish(1); });
    proc?.once?.('close', (code, signal) => finish(code ?? (signal ? 1 : 0)));
    if (timeoutMs == null) return;
    timer = setTimeout(() => {
      timedOut = true;
      try { proc?.kill?.('SIGTERM'); } catch { /* gone */ }
      setTimeout(() => { try { proc?.kill?.('SIGKILL'); } catch { /* gone */ } finish(1); }, KILL_GRACE_MS).unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}
