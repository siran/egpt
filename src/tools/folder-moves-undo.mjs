// folder-moves-undo.mjs — undo conversation-folder moves and merges (contacts.resolve journals each one in
// state/folder-moves/<id>.json): the folder, the registry entries, the rooms.yaml row, the heartbeat ledger and pause
// rows, the memory links. Each entry is checked whole first; a file changed since the move, or a registry value, row or
// key that moved on, refuses it untouched. Several are undone newest first, stopping at the first refused.
//
//   node src/tools/folder-moves-undo.mjs                                # the journal, and what an undo would do
//   node src/tools/folder-moves-undo.mjs --apply <id>                   # undo one
//   node src/tools/folder-moves-undo.mjs --apply --all-since <time>     # undo every one since <time> (ISO)
//   EGPT_HOME picks the profile; --apply refuses while this node's spine runs.
import { readdir, readFile, writeFile, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readState, writeState, restoreSlugDir, FOLDER_MOVES_DIR, CONV_YAML_PATH } from '../conversations-state.mjs';
import { readRoomConfig, renameRoomRow, putRoomRow } from '../rooms-file.mjs';
import { beatStateFiles } from '../spine/heartbeat-loader.mjs';
import { unmergeMemory } from '../claude-memory.mjs';
import { liveSpinePid } from './link-peer-side-groups.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const readJson = (p) => readFile(p, 'utf8').then(JSON.parse, (e) => { if (e?.code === 'ENOENT') return {}; throw e; });

/** The journal, oldest first: [{ ...entry, file }]. */
export async function listFolderMoves(dir = FOLDER_MOVES_DIR) {
  const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json')).sort();
  return Promise.all(names.map(async (n) => ({ ...JSON.parse(await readFile(join(dir, n), 'utf8')), file: join(dir, n) })));
}

/**
 * Undo one journal entry, or (dryRun) only check it. → { refused }: why it was refused, nothing touched; [] when undone.
 * loadState / writeState: conversations.yaml (default the profile's).
 */
export async function undoFolderMove(entry, { dryRun = true, loadState = () => readState(CONV_YAML_PATH), writeState: write = (s) => writeState(CONV_YAML_PATH, s), egptHome = EGPT_HOME, io = {} } = {}) {
  const refused = [];
  const check = (p, what) => p.catch((e) => { refused.push(`${what}: ${e?.message ?? e}`); });
  if (entry.undone_at) return { refused: [`undone already, ${entry.undone_at}`] };

  await check(restoreSlugDir(entry.files, { io, dryRun: true }), 'folder');

  const state = await loadState();
  const bucket = state.contacts?.[entry.surface] ?? {};
  const { before: regBefore = {}, after: regAfter = {} } = entry.registry ?? {};
  for (const [id, after] of Object.entries(regAfter)) {
    const keys = [...new Set([...Object.keys(regBefore[id] ?? {}), ...Object.keys(after ?? {})])].filter((k) => !same(regBefore[id]?.[k], after?.[k]));
    for (const k of keys) if (!same(bucket[id]?.[k], after?.[k])) refused.push(`registry ${id} ${k} is ${JSON.stringify(bucket[id]?.[k] ?? null)} now, not ${JSON.stringify(after?.[k] ?? null)}`);
  }

  const row = entry.rooms_row;
  if (row) {
    if (Object.keys(await readRoomConfig(row.from)).length) refused.push(`rooms.yaml row ${row.from} exists again`);
    if (!same(await readRoomConfig(row.to), row.after ?? {})) refused.push(`rooms.yaml row ${row.to} changed since the move`);
  }

  const beatFiles = beatStateFiles(egptHome);
  const beats = {};
  for (const kind of ['ledger', 'paused', 'seen']) {
    const rows = entry.heartbeats?.[kind];
    if (!rows || !Object.keys(rows.after).length) continue;
    beats[kind] = await readJson(beatFiles[kind]);
    for (const [k, v] of Object.entries(rows.after)) if (!same(beats[kind][k], v)) refused.push(`${kind} row ${k} is ${JSON.stringify(beats[kind][k] ?? null)} now, not ${JSON.stringify(v)}`);
  }

  for (const m of entry.memory ?? []) await check(unmergeMemory(m, { io, dryRun: true }), 'memory');

  if (refused.length || dryRun) return { refused };

  await restoreSlugDir(entry.files, { io });
  if (Object.keys(regAfter).length) {
    const next = { ...bucket };
    for (const [id, after] of Object.entries(regAfter)) {
      const was = regBefore[id];
      if (was == null) { delete next[id]; continue; }
      const e = { ...next[id] };
      for (const k of new Set([...Object.keys(was), ...Object.keys(after ?? {})])) {
        if (same(was[k], after?.[k])) continue;
        if (was[k] === undefined) delete e[k]; else e[k] = was[k];
      }
      next[id] = e;
    }
    await write({ ...state, contacts: { ...state.contacts, [entry.surface]: next } });
  }
  if (row) {
    if (row.before.to == null) await renameRoomRow(row.to, row.from);
    else { await putRoomRow(row.to, row.before.to); await putRoomRow(row.from, row.before.from); }
  }
  for (const [kind, map] of Object.entries(beats)) {
    for (const [k, v] of Object.entries(entry.heartbeats[kind].before)) { if (v == null) delete map[k]; else map[k] = v; }
    await writeFile(beatFiles[kind], `${JSON.stringify(map, null, 2)}\n`, 'utf8');
  }
  for (const m of [...(entry.memory ?? [])].reverse()) await unmergeMemory(m, { io });
  if (entry.file) {
    const { file, ...rest } = entry;
    await writeFile(file, `${JSON.stringify({ ...rest, undone_at: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    if (entry.files?.stage) await rmdir(join(entry.files.stage, '..')).catch(() => {});
  }
  return { refused };
}

export function describeMove(e) {
  const f = e.files ?? {};
  const parts = [
    f.kind === 'none' ? 'no folder moved' : f.kind === 'rename' ? 'folder renamed' : `${f.moved.length} moved, ${f.dropped.length} left in the stage, ${f.clashes.length} name clash(es)`,
    e.leftovers ? `old folder's leftovers ${e.leftovers}` : null,
    `${Object.keys(e.registry?.after ?? {}).length} registry entr(ies)`,
    e.rooms_row ? `rooms.yaml row${e.rooms_row.before?.to ? ' merged' : ''}` : null,
    `${Object.keys(e.heartbeats?.ledger?.after ?? {}).length + Object.keys(e.heartbeats?.paused?.after ?? {}).length} heartbeat row(s)`,
    `${(e.memory ?? []).length} memory link(s)`,
  ].filter(Boolean);
  return `${e.id}  ${e.kind}  ${e.surface} "${e.from}" → "${e.to}"${e.error ? ` (failed: ${e.error})` : ''}${e.undone_at ? `  UNDONE ${e.undone_at}` : ''}\n    ${parts.join('; ')}`;
}

async function main(argv) {
  const apply = argv.includes('--apply');
  const at = argv.indexOf('--all-since');
  const since = at === -1 ? null : Date.parse(argv[at + 1]);
  const one = argv.find((a, i) => !a.startsWith('--') && (at === -1 || i !== at + 1));
  if (at !== -1 && Number.isNaN(since)) { console.error(`--all-since: "${argv[at + 1]}" is not a time`); return 2; }
  if (apply && !one && since == null) { console.error('usage: node src/tools/folder-moves-undo.mjs [--apply <id> | --apply --all-since <time>]'); return 2; }
  const all = await listFolderMoves();
  const picked = (one ? all.filter((e) => e.id === one.replace(/\.json$/, '')) : since != null ? all.filter((e) => Date.parse(e.at) >= since && !e.undone_at) : all).reverse();
  if (one && !picked.length) { console.error(`no journal entry ${one} in ${FOLDER_MOVES_DIR}`); return 1; }
  if (apply) {
    const pid = liveSpinePid();
    if (pid) { console.error(`refused: this node's spine runs (pid ${pid}) and holds the registry and heartbeat rows in memory — stop it, then --apply`); return 1; }
  }
  console.log(`${FOLDER_MOVES_DIR}  ·  ${apply ? 'undoing' : 'dry run'}, newest first`);
  for (const e of picked) {
    console.log(describeMove(e));
    if (e.undone_at) continue;
    const { refused } = await undoFolderMove(e, { dryRun: !apply });
    if (refused.length) {
      console.log(`    REFUSED: ${refused.join('; ')}`);
      if (apply) return 1;
    } else console.log(`    ${apply ? 'undone' : 'would undo'}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e?.message ?? e); process.exitCode = 1; });
}
