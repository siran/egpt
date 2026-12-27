// claude-args.mjs — builds the `claude` CLI argv for a headless, streaming turn, with the being's
// confinement. Pure: argv from options, no spawn, no I/O (tests/claude-args.test.mjs).
//
// Tiers:
//   dangerouslySkipPermissions, or osConfined with no `tools` list → bypassPermissions.
//   osConfined with a `tools` list → dontAsk: the CLI denies what --allowedTools does not allow.
//   confineToDirs (no OS box) → --permission-mode default, no inherited settings, file tools not
//     pre-approved so they stay inside the --add-dir roots.
// 'all'/'*' in allowedTools never grants bypass: it becomes DEFAULT_ALLOWED_TOOLS.

export const FILE_TOOLS = new Set(['read', 'write', 'edit', 'multiedit', 'notebookedit', 'glob', 'grep']);

// The tool list granted when an agent type omits allowed_tools (conversations-state re-exports it).
// Bare Bash and Agent are never in it.
export const DEFAULT_ALLOWED_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Task'];

// The `/e` wizard's "read-only" option: read and web only.
export const READONLY_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];

// Denied under a read-only dir; reads stay allowed.
export const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

// `Tool(path/**)` deny rules that write-protect each read-only dir (forward slashes for glob matching).
export function readOnlyDenyRules(readOnlyDirs) {
  const out = [];
  for (const d of (Array.isArray(readOnlyDirs) ? readOnlyDirs : [])) {
    if (!d || typeof d !== 'string') continue;
    const root = d.replace(/[\\/]+$/, '').replace(/\\/g, '/');
    for (const t of WRITE_TOOLS) out.push(`${t}(${root}/**)`);
  }
  return out;
}

// every headless streaming turn
export const BASE_ARGS = ['--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];

function _cleanList(v) {
  return (Array.isArray(v) ? v : []).filter((d) => d && typeof d === 'string');
}

// A hash of the launch line these options build, so the warm pool can tell that a process's argv is out of
// date. Excluded because they change without a new process: the session id (and which flag carries it),
// model and effort (applied live).
import { createHash } from 'node:crypto';
export function launchFingerprint(options = {}) {
  const { sessionId, newSessionId, model, effort, ...rest } = options;
  return createHash('sha256').update(JSON.stringify(buildClaudeArgs(rest))).digest('hex').slice(0, 16);
}

export function buildClaudeArgs(options = {}) {
  const args = [...BASE_ARGS];

  const readOnlyDirs = _cleanList(options.readOnlyDirs);
  const confineRoots = _cleanList(options.confineToDirs);
  // osConfined is an explicit flag (the OS box's cwd is a junction the spine cannot name, so no
  // confineToDirs): a permission tier is never inferred from a missing value.
  const osConfined = options.osConfined === true;
  // In an OS box the account is the boundary (the kernel checks every open), so the CLI confines nothing.
  // Without a box (`access_level: regular`) confineToDirs is the only boundary there is.
  const confined = confineRoots.length > 0;

  // Exception: a boxed being with an explicit `tools` list gets dontAsk, so the CLI enforces it.
  const bypass = options.dangerouslySkipPermissions === true || (osConfined && !Array.isArray(options.tools));
  const scopedInBox = osConfined && !bypass;
  if (bypass) {
    args.push('--dangerously-skip-permissions');
    args.push('--permission-mode', 'bypassPermissions');
  } else if (scopedInBox) {
    args.push('--permission-mode', 'dontAsk');
  }
  if (Array.isArray(options.tools)) args.push('--tools', options.tools.join(','));
  if (options.strictMcpConfig !== false) args.push('--strict-mcp-config');

  // No --allowedTools under bypass: it would decide nothing while reading as a fence. It IS spelled for a
  // scopedInBox being, where under dontAsk the list is the fence.
  if (options.allowedTools && (!osConfined || scopedInBox)) {
    // 'all'/'*' is rejected: it becomes the default list, never a bypass.
    const at = (options.allowedTools === 'all' || options.allowedTools === '*')
      ? DEFAULT_ALLOWED_TOOLS
      : options.allowedTools;
    const list = Array.isArray(at) ? at : String(at).trim().split(/\s+/).filter(Boolean);
    if (confined && !osConfined) {
      // No inherited ~/.claude settings ('' also keeps the operator's MCP servers out), and only non-file
      // tools are pre-approved: an allow-list entry bypasses the path check.
      // A boxed turn never reaches this branch.
      args.push('--setting-sources', '');
      // `default` so the engine enforces rather than auto-approves
      args.push('--permission-mode', 'default');
      const preApprove = list.filter((t) => !FILE_TOOLS.has(t.toLowerCase()));
      if (preApprove.length) args.push('--allowedTools', preApprove.join(' '));
    } else if (list.length) {
      args.push('--allowedTools', list.join(' '));
    }
  }

  if (typeof options.appendSystemPrompt === 'string' && options.appendSystemPrompt.trim()) {
    args.push('--append-system-prompt', options.appendSystemPrompt.trim());
  }
  if (typeof options.model === 'string' && options.model.trim()) {
    args.push('--model', options.model.trim());
  }
  // reasoning depth
  if (typeof options.effort === 'string' && options.effort.trim()) {
    args.push('--effort', options.effort.trim());
  }

  // addDirs ∪ confineRoots ∪ readOnlyDirs (read-only dirs must be readable). None for a boxed turn: the
  // account's ACEs decide, and each root would put a real operator path into the being's argv.
  if (!osConfined) {
    const dirs = [];
    const seen = new Set();
    for (const d of [..._cleanList(options.addDirs), ...confineRoots, ...readOnlyDirs]) {
      if (!seen.has(d)) { seen.add(d); dirs.push(d); }
    }
    for (const d of dirs) args.push('--add-dir', d);
  }

  // cleanupPeriodDays: the CLI prunes transcripts older than 30 days, and a thread must stay resumable
  // however long it sat idle. It must be a positive int, hence a huge number.
  // idleCompaction off: compaction is the spine's (config `compaction:`); auto-compact at a full window stays.
  // --settings overrides only the keys it names and loads even with --setting-sources ''.
  const settings = { cleanupPeriodDays: 3650000, idleCompaction: false };

  // read-only grants; not for a boxed turn, where the kernel already refuses the write
  if (readOnlyDirs.length && !osConfined) {
    settings.permissions = { deny: readOnlyDenyRules(readOnlyDirs) };
  }
  args.push('--settings', JSON.stringify(settings));

  if (options.sessionId) args.push('--resume', String(options.sessionId));
  // --session-id CREATES a session under an id the caller minted (a boxed turn's store directory must
  // exist and be ACL'd before the CLI writes); on an existing id the CLI refuses, so never with --resume.
  else if (options.newSessionId) args.push('--session-id', String(options.newSessionId));

  return args;
}
