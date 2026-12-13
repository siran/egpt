// 0057 — a node's own files in a conversation folder carry its node_name (operator 2026-12-12: the folders
// are about to be synced between nodes, and a file two nodes both write becomes endless conflict copies).
//
// In every conversations/<surface>/<slug>/, rooms/<slug>/ and agents/<name>/ folder, THIS node's files:
//   transcript.md                      -> transcript.<node>.md
//   transcript-<key>.md                -> transcript-<key>.<node>.md
//   transcripts/<thread>.md            -> transcripts/transcript.<node>.<yymmddhhmm>.md        (the file's mtime,
//   transcripts/<thread>--<key>.md     -> transcripts/transcript-<key>.<node>.<yymmddhhmm>.md   default_time_zone)
//   directives/config.readonly.yaml    -> directives/config.readonly.<node>.yaml
//   renames.log                        -> renames.<node>.log
//   media/index.md                     -> media/index.<node>.md
//   heartbeats/<name>.yaml[.pausado]   -> heartbeats/<name>.<node>.yaml[.pausado]   (no node suffix yet)
//   heartbeats/<name>.command.sh       -> heartbeats/<name>.<node>.command.sh
//   admin-access.log                   -> admin-access.<node>.log
// and node-only things into local/:
//   transcripts/<thread>.cli/          -> local/cli-stores/<thread>/
//   directives/.bak/                   -> local/directives.bak/
// New names come from src/room-core.mjs, the one owner. A file already ending in a known node's name
// (knownNodeNames) is left alone: this node's (done) or another node's. A taken name takes the next -N
// (heartbeats: <name>-N.<node>.yaml, so the copy stays this node's). A copy of one chat on two nodes (11-23)
// is stamped by each node with its own name. A rename, so nothing is copied and there is no backup.
// Runs at upgrade, spine down (setup/migrate.mjs). Satisfied: nothing left to rename. Refuses: no node_name.
import { readdirSync, readFileSync, renameSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, relative, basename } from 'node:path';
import * as YAML from 'yaml';
import { Room, nodeFile, transcriptFile, transcriptArchiveStem, splitNodeSuffix, mediaIndexFile } from '../src/room-core.mjs';
import { knownNodeNames } from '../src/spine/node-names.mjs';
import { resolveTimeZone } from '../src/spine/heartbeat-loader.mjs';

export const elevated = false;
export const summary = "each node's own files in a conversation folder carry its node_name (transcript.<node>.md, transcripts/transcript.<node>.<yymmddhhmm>.md, config.readonly/renames/media index/admin-access, heartbeats/<name>.<node>.yaml and .command.sh); CLI stores and directives backups go to local/";

const dirs = (p) => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(p, d.name)); } catch { return []; } };
const files = (p) => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort(); } catch { return []; } };
const subdirs = (p) => dirs(p).map((d) => d.slice(p.length + 1)).sort();
// A folder's local/ subfolders, as the Room spells them.
const R = Room.forChat('whatsapp', 'x');
const CLI_STORES = relative(R.baseDir(), R.cliStoresDir), DIRECTIVES_BAK = relative(R.baseDir(), R.directivesBakDir);
const dashN = (name, n) => name.replace(/(\.[^.]+)$/, `-${n}$1`);

export async function plan(ctx) {
  const home = ctx.egptHome;
  const folders = [...dirs(join(home, 'conversations')).flatMap(dirs), ...dirs(join(home, 'rooms')), ...dirs(join(home, 'agents'))];
  if (!folders.length) return { satisfied: true, notes: ['no conversation folders'] };
  const cfgFile = join(home, 'config', 'config.yaml');
  const cfg = existsSync(cfgFile) ? (YAML.parse(readFileSync(cfgFile, 'utf8')) ?? {}) : {};
  const node = String(cfg.node_name ?? '').trim();
  if (!node) throw new Error(`0057 refuses: no node_name in ${cfgFile} - the new names carry it`);
  const timeZone = cfg.default_time_zone ? resolveTimeZone(cfg.default_time_zone) : null;
  const known = knownNodeNames(cfg);

  const moves = [], counts = {}, notes = [];
  const claimed = new Set();
  const free = (dir, name, alt) => {
    let to = name;
    for (let n = 2; existsSync(join(dir, to)) || claimed.has(join(dir, to)); n++) to = alt(n);
    claimed.add(join(dir, to));
    return to;
  };
  const moveTo = (kind, dir, from, toDir, name, alt) => {
    const to = free(toDir, name, alt);
    if (to !== name) notes.push(`${join(dir, from)}: ${name} is taken - ${to}`);
    moves.push({ from: join(dir, from), to: join(toDir, to) });
    counts[kind] = (counts[kind] ?? 0) + 1;
  };
  const move = (kind, dir, from, name, alt = (n) => dashN(name, n)) => moveTo(kind, dir, from, dir, name, alt);

  for (const d of folders) {
    for (const f of files(d)) {
      if (f === 'transcript.md') move('transcript.md', d, f, transcriptFile(null, node));
      const side = /^transcript-(.+)\.md$/.exec(f);
      if (side && !splitNodeSuffix(side[1], known).node) move('transcript-<key>.md', d, f, transcriptFile(side[1], node));
      if (f === 'renames.log') move('renames.log', d, f, nodeFile('renames', 'log', node));
      if (f === 'admin-access.log') move('admin-access.log', d, f, nodeFile('admin-access', 'log', node));
    }
    const archives = join(d, 'transcripts');
    for (const f of files(archives)) {
      if (!f.endsWith('.md') || f.startsWith('transcript.') || f.startsWith('transcript-')) continue;
      const stem = f.slice(0, -'.md'.length);
      const at = stem.indexOf('--');
      const key = at > 0 ? stem.slice(at + 2) : null;
      move('transcripts/<thread>.md', archives, f, `${transcriptArchiveStem(key, statSync(join(archives, f)).mtimeMs, { node, timeZone })}.md`);
    }
    for (const c of subdirs(archives).filter((c) => c.endsWith('.cli'))) moveTo('transcripts/<thread>.cli/', archives, c, join(d, CLI_STORES), c.slice(0, -'.cli'.length), (n) => `${c.slice(0, -'.cli'.length)}-${n}`);
    if (files(join(d, 'directives')).includes('config.readonly.yaml')) move('directives/config.readonly.yaml', join(d, 'directives'), 'config.readonly.yaml', nodeFile('config.readonly', 'yaml', node));
    if (subdirs(join(d, 'directives')).includes('.bak')) moveTo('directives/.bak/', join(d, 'directives'), '.bak', dirname(join(d, DIRECTIVES_BAK)), basename(DIRECTIVES_BAK), (n) => `${basename(DIRECTIVES_BAK)}-${n}`);
    if (files(join(d, 'media')).includes('index.md')) move('media/index.md', join(d, 'media'), 'index.md', mediaIndexFile(node));
    const beats = join(d, 'heartbeats');
    for (const f of files(beats)) {
      const m = /^(.+)\.yaml(\.pausado)?$/.exec(f);
      if (!m || splitNodeSuffix(m[1], known).node) continue;
      const tail = m[2] ?? '';
      move('heartbeats/<name>.yaml', beats, f, `${nodeFile(m[1], 'yaml', node)}${tail}`, (n) => `${nodeFile(`${m[1]}-${n}`, 'yaml', node)}${tail}`);
    }
    for (const f of files(beats)) {
      const m = /^(.+)\.command\.sh$/.exec(f);
      if (m && !splitNodeSuffix(m[1], known).node) move('heartbeats/<name>.command.sh', beats, f, nodeFile(m[1], 'command.sh', node), (n) => nodeFile(`${m[1]}-${n}`, 'command.sh', node));
    }
  }
  if (!moves.length) return { satisfied: true, notes: [`every file is already named for its node (${node})`] };

  const to = {
    'transcript.md': `transcript.${node}.md`, 'transcript-<key>.md': `transcript-<key>.${node}.md`,
    'transcripts/<thread>.md': `transcripts/transcript[-<key>].${node}.<yymmddhhmm>.md (mtime, ${timeZone ?? 'UTC'})`,
    'directives/config.readonly.yaml': `directives/config.readonly.${node}.yaml`, 'renames.log': `renames.${node}.log`,
    'media/index.md': `media/index.${node}.md`, 'heartbeats/<name>.yaml': `heartbeats/<name>.${node}.yaml`,
    'heartbeats/<name>.command.sh': `heartbeats/<name>.${node}.command.sh`, 'admin-access.log': `admin-access.${node}.log`,
    'transcripts/<thread>.cli/': `${CLI_STORES.split(/[\\/]/).join('/')}/<thread>/`, 'directives/.bak/': `${DIRECTIVES_BAK.split(/[\\/]/).join('/')}/`,
  };
  const lines = Object.entries(counts).map(([k, n]) => `${k} -> ${to[k]}: ${n}`);
  return {
    satisfied: false,
    changes: [`rename ${moves.length} in ${folders.length} folders:`, ...lines.map((l) => `  ${l}`), ...notes],
    apply: async () => {
      for (const { from, to: dest } of moves) {
        if (existsSync(dest)) throw new Error(`0057 refuses: ${dest} appeared since it was planned - re-run`);
        mkdirSync(dirname(dest), { recursive: true });
        renameSync(from, dest);
      }
      for (const l of lines) ctx.log(l);
    },
  };
}
