// claude-memory-repair.mjs — one-off: Claude Code memory stranded by conversation-folder renames made before
// contacts.resolve moved it (src/claude-memory.mjs). For every boxed thread store (~/.egpt-jsonl/<threadId>) with
// more than one dir under projects/, the thread's CURRENT folder is read off conversations.yaml (+ rooms.yaml,
// agents.yaml; read only, never written), and every other dir's memory/ merges into the current one by
// mergeMemory's rules (never overwrites; the old path is left a link). A dir that is no conversation/room/agent
// folder of this profile (C--Users-egpt-sbx-NN-egpt) is skipped while its memory is empty. A thread no
// registry names is reported, not touched.
//
//   node src/tools/claude-memory-repair.mjs [--dry-run]   # what it would do (the default)
//   node src/tools/claude-memory-repair.mjs --apply       # do it
//   EGPT_HOME picks the profile; --store-root <dir> the stores (default ~/.egpt-jsonl).
import { readFileSync, existsSync } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as YAML from 'yaml';
import { readState, threadFolders, slugDir, claudeProjects, CONV_YAML_PATH } from '../conversations-state.mjs';
import { CONVERSATIONS_ROOT, ROOMS_ROOT, AGENTS_ROOT } from '../room-core.mjs';
import { jsonlStoreRootOf } from '../sandbox-cli-session.mjs';
import { mergeMemory, describeMerge } from '../claude-memory.mjs';

/**
 * @returns {Promise<{ threads: object[], unknown: object[], totals: object }>}
 *   threads: [{ threadId, current, ambiguous?, dirs: [{ dir, junk?, note?, error?, ...mergeMemory's report }] }]
 */
export async function repairClaudeMemory({ state, storeRoot = jsonlStoreRootOf(), dryRun = true, io = {}, platform = process.platform, parents = [CONVERSATIONS_ROOT, ROOMS_ROOT, AGENTS_ROOT] } = {}) {
  const ls = io.readdir ?? readdir, st = io.lstat ?? lstat;
  const cwds = new Map();   // threadId → Map(cwd → surface)
  for (const t of threadFolders(state)) cwds.set(t.threadId, (cwds.get(t.threadId) ?? new Map()).set(slugDir(t.surface, t.slug), t.surface));
  // On a chat AND a room/agent, the room/agent is its scope (spine/identity-scope.mjs: an invited group, a pinned being).
  const currentOf = (threadId) => {
    const all = [...(cwds.get(threadId) ?? new Map())];
    const scopes = all.filter(([, surface]) => surface === 'room' || surface === 'agent');
    return all.length === 1 ? [all[0][0]] : scopes.length === 1 ? [scopes[0][0]] : all.map(([cwd]) => cwd);
  };
  const threads = [], unknown = [];
  const totals = { stores: 0, moved: 0, clashes: 0, links: 0, errors: 0 };
  for (const threadId of (await ls(storeRoot).catch(() => [])).sort()) {
    const p = claudeProjects({ threadId, jsonlStoreRoot: storeRoot, platform });
    const dirs = [];
    for (const d of await ls(p.root).catch(() => [])) if ((await st(join(p.root, d)).catch(() => null))?.isDirectory()) dirs.push(d);
    if (dirs.length < 2) continue;
    totals.stores++;
    const known = currentOf(threadId);
    if (!known.length) { unknown.push({ threadId, dirs }); continue; }
    if (known.length > 1) { threads.push({ threadId, current: null, ambiguous: known, dirs: [] }); continue; }
    const [cwd] = known;
    const current = p.nameOf(cwd);
    const to = join(p.root, current, 'memory');
    const taken = new Set();
    const out = { threadId, current, dirs: [] };
    for (const dir of dirs.sort().filter((d) => p.fold(d) !== p.fold(current))) {
      const from = join(p.root, dir, 'memory');
      const junk = !p.isOf(dir, cwd) && !parents.some((parent) => p.isUnder(dir, parent));
      try {
        const at = await st(from).catch(() => null);
        if (!at) { out.dirs.push({ dir, junk, note: 'no memory' }); continue; }
        if (junk && !at.isSymbolicLink() && !(await ls(from)).length) { out.dirs.push({ dir, junk, note: 'memory empty — skipped' }); continue; }
        const r = await mergeMemory(from, to, { io, platform, dryRun, taken });
        out.dirs.push({ dir, junk, ...r });
        totals.moved += r.moved;
        totals.clashes += r.clashes.length;
        if (r.linked) totals.links++;
      } catch (e) {
        out.dirs.push({ dir, junk, error: e?.message ?? String(e) });
        totals.errors++;
      }
    }
    threads.push(out);
  }
  return { threads, unknown, totals: { ...totals, unknown: unknown.length } };
}

export function formatReport({ threads, unknown, totals }, { dryRun = true } = {}) {
  const lines = [];
  for (const t of threads) {
    if (t.ambiguous) { lines.push(`${t.threadId}  named in more than one folder (${t.ambiguous.join(', ')}) — untouched`); continue; }
    lines.push(`${t.threadId}  → ${t.current}`);
    for (const d of t.dirs) {
      const what = d.error ? `ERROR ${d.error}` : d.note ?? describeMerge(d, { dryRun });
      lines.push(`    ${d.dir}${d.junk ? ' (not a conversation folder)' : ''}: ${what}`);
    }
  }
  for (const u of unknown) lines.push(`${u.threadId}  not in conversations.yaml — untouched (${u.dirs.length} dirs)`);
  lines.push(`${dryRun ? 'dry run' : 'applied'}: ${totals.stores} store(s) with >1 dir, ${threads.length} known, ${totals.unknown} unknown; `
    + `${totals.moved} file(s) ${dryRun ? 'to move' : 'moved'}, ${totals.clashes} clash(es) kept both, ${totals.links} link(s) ${dryRun ? 'to make' : 'made'}, ${totals.errors} error(s)`);
  return lines.join('\n');
}

// The registries must parse: readState reads a broken one as empty, and every thread would look unknown.
function assertParses(dir) {
  for (const f of ['conversations.yaml', 'rooms.yaml', 'agents.yaml']) {
    const file = join(dir, f);
    if (!existsSync(file)) { if (f === 'conversations.yaml') throw new Error(`${file} not found`); continue; }
    try { YAML.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} does not parse (${e.message}) — refusing`); }
  }
}

async function main(argv) {
  const apply = argv.includes('--apply');
  if (apply && argv.includes('--dry-run')) { console.error('pick one of --dry-run, --apply'); return 2; }
  const at = argv.indexOf('--store-root');
  const storeRoot = at === -1 ? jsonlStoreRootOf() : argv[at + 1];
  if (!storeRoot) { console.error('usage: node src/tools/claude-memory-repair.mjs [--dry-run | --apply] [--store-root <dir>]'); return 2; }
  assertParses(dirname(CONV_YAML_PATH));
  const state = await readState(CONV_YAML_PATH);
  const report = await repairClaudeMemory({ state, storeRoot, dryRun: !apply });
  console.log(`${CONV_YAML_PATH}  ·  ${storeRoot}\n${formatReport(report, { dryRun: !apply })}`);
  return report.totals.errors ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e?.message ?? e); process.exitCode = 1; });
}
