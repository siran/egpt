// Textecutables: a plain-text script interpreted by one Claude turn with tools. A `*.x.md` file is
// the program; running it is a fresh, stateless `claude` session working in the script's folder.
// The .x.md extension is the consent: a plain .md is refused before anything spawns.
// Run by CLI (`node src/tools/textecute.mjs script.x.md [--model X] [--effort Y] [--tools "..."]`),
// by a `command:` in a heartbeats block (overlap-guarded by the spine), or by E via Bash.
// allowedTools defaults to 'all' (operator-authored), and there is no timeout: browser scripts run
// for minutes.

import { readFile as fsReadFile, appendFile as fsAppendFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWarmCliSession } from '../warm-cli-session.mjs';

// The interpreter framing, prepended to the script. Exported so a heartbeat's `agent:` entry
// (heartbeat-loader.mjs) uses the same prompt.
export function framePrompt(base, content) {
  return `This file is a TEXTECUTABLE — a script written in plain text. You are its interpreter: EXECUTE its steps in order using your tools, don't discuss them. Work from this directory. If a step fails, say which and why, then stop.\n\n--- ${base} ---\n${content}`;
}

// The one .x.md test, shared with the heartbeat path.
export function isTextecutable(path) {
  return /\.x\.md$/i.test(String(path ?? ''));
}

/**
 * Run a textecutable, cwd = its folder. Never throws.
 * @param {string} scriptPath  a `*.x.md` file
 * @param {object} [opts]  model, effort, tools (default 'all'), makeSession and io (test seams)
 * @returns {Promise<{ok:boolean, text?:string, error?:string}>}
 */
export async function textecute(scriptPath, opts = {}) {
  const readFile = opts.io?.readFile ?? fsReadFile;
  const appendFile = opts.io?.appendFile ?? fsAppendFile;
  const makeSession = opts.makeSession ?? createWarmCliSession;

  // Refuse a non-`.x.md` before reading or spawning.
  if (!isTextecutable(scriptPath)) {
    return { ok: false, error: `textecute: not a textecutable (must end in .x.md): ${scriptPath}` };
  }

  let content;
  try {
    content = await readFile(scriptPath, 'utf8');
  } catch (e) {
    return { ok: false, error: `textecute: cannot read ${scriptPath}: ${e?.message ?? e}` };
  }

  // opts, else the plain `claude` login defaults (config.default_brain does not apply).
  const model = opts.model;
  const effort = opts.effort;

  const dir = dirname(scriptPath);
  const prompt = framePrompt(basename(scriptPath), content);
  const logPath = `${scriptPath}.log`;

  const session = makeSession({
    cwd: dir,                        // the script's world — relative steps resolve here
    allowedTools: opts.tools ?? 'all',
    model,
    effort,
    sessionId: null,                 // every run is a fresh, stateless session
  });

  try {
    const { text } = await session.turn(prompt);
    await appendFile(logPath, `--- run ${new Date().toISOString()} ---\n${text}\n`);
    return { ok: true, text };
  } catch (e) {
    const error = e?.message ?? String(e);
    try { await appendFile(logPath, `--- run ${new Date().toISOString()} ---\n!! failed: ${error}\n`); } catch { /* log is best-effort */ }
    return { ok: false, error };
  } finally {
    try { session.close(); } catch { /* already closing */ }
  }
}

// argv -> { path, model, effort, tools }; accepts `--flag value` and `--flag=value`.
export function parseArgs(argv = []) {
  const out = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.match(/^--(model|effort|tools)=(.*)$/s);
    if (eq) { out[eq[1]] = eq[2]; continue; }
    if (a === '--model' || a === '--effort' || a === '--tools') { out[a.slice(2)] = argv[++i]; continue; }
    rest.push(a);
  }
  out.path = rest[0];
  return out;
}

// CLI
const _invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (_invokedDirectly) {
  const { path, model, effort, tools } = parseArgs(process.argv.slice(2));
  if (!path) {
    console.error('textecute: usage: node src/tools/textecute.mjs <script.x.md> [--model X] [--effort Y] [--tools "..."]');
    process.exit(1);
  }
  const r = await textecute(path, { model, effort, tools });
  if (r.ok) {
    process.stdout.write((r.text ?? '') + '\n');
    process.exit(0);
  }
  console.error(r.error ?? 'textecute: failed');
  process.exit(1);
}
