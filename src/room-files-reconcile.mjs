// room-files-reconcile.mjs — the room files follow the sync switch (operator 2026-12-13). At spine start, before any
// room I/O, when the configured mode differs from the one recorded in state/room-files-mode.json (or there is no
// record), THIS node's files in every conversations/<surface>/<slug>/, rooms/<slug>/ and agents/<name>/ folder get the
// names room-core gives them in that mode, and the record is written:
//
//   sync off (legacy)                      sync on
//   transcript.md                          transcript.<node>.md
//   transcript-<key>.md                    transcript-<key>.<node>.md
//   transcripts/<thread>[--<key>].md       transcripts/transcript[-<key>].<node>.<yymmddhhmm>.md
//                                          (on: the file's mtime, default_time_zone; off: thread_id from its front matter)
//   directives/config.readonly.yaml        directives/config.readonly.<node>.yaml
//   renames.log, admin-access.log          renames.<node>.log, admin-access.<node>.log
//   media/index.md                         media/index.<node>.md
//   heartbeats/<name>.command.sh           heartbeats/<name>.<node>.command.sh
//   heartbeats/<name>.yaml                 heartbeats/<name>.<node>.yaml   (on: only after a recorded off; off: only when no
//                                                                           plain one exists). With sync on the spine also marks
//                                                                           a plain beat at each read, and 0060 did the existing ones
//   transcripts/<thread>.cli/              local/cli-stores/<thread>/
//   directives/.bak/                       local/directives.bak/
//
// Off renames back only files carrying this node's name; on never touches a name ending in another known node's.
// Nothing is overwritten. When the new name is taken (the window: legacy code wrote it again), the file being renamed is
// the older one: a live transcript is filed as an archive, an index or log merges into the other (older lines first,
// no duplicates), a generated file (config card, beat command) is dropped. Archives and stores take the next -N.
// The mode unchanged, nothing is renamed: what does not fit the mode is only logged. Was migrations 0057/0058.
import { readdirSync, renameSync, statSync, existsSync, mkdirSync, rmdirSync, readFileSync, writeFileSync, copyFileSync, openSync, readSync, closeSync, unlinkSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { nodeFile, transcriptFile, transcriptArchiveStem, yymmddhhmm, splitNodeSuffix, mediaIndexFile, cliStoreName, isSyncArtifact } from './room-core.mjs';
import { parseFrontMatter } from './transcript-meta.mjs';
import { sanitizeSlug } from './sanitize.mjs';

const ls = (p, dirs) => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() === dirs).map((d) => d.name).sort(); } catch { return []; } };
const files = (p) => ls(p, false).filter((n) => !isSyncArtifact(n));
const subdirs = (p) => ls(p, true);
const dashN = (name, n) => name.replace(/(\.[^.]+)$/, `-${n}$1`);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function threadIdOf(file) {
  const fd = openSync(file, 'r');
  try { const buf = Buffer.alloc(8192); return parseFrontMatter(buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)).replace(/\r\n/g, '\n')).thread_id ?? null; }
  finally { closeSync(fd); }
}

// The folders a node's rooms live in.
export function roomFolders(egptHome) {
  const kids = (p) => subdirs(p).map((n) => join(p, n));
  return [...kids(join(egptHome, 'conversations')).flatMap(kids), ...kids(join(egptHome, 'rooms')), ...kids(join(egptHome, 'agents'))];
}

// The mode this node's room files were last reconciled to: { mode: 'sync' | 'legacy', at } or null.
export const modeRecordPath = (egptHome) => join(egptHome, 'state', 'room-files-mode.json');
export function readModeRecord(egptHome) {
  try { const r = JSON.parse(readFileSync(modeRecordPath(egptHome), 'utf8')); return r?.mode === 'sync' || r?.mode === 'legacy' ? r : null; } catch { return null; }
}

/**
 * What brings every room folder to `sync`'s names. Read-only. `beats`: rename heartbeat .yaml files too.
 * → { moves: [{ kind, how: 'rename' | 'merge' | 'drop', from, to }], notes: string[] }
 */
export function planRoomFiles({ egptHome, node, sync, known = new Set(), timeZone = null, beats = false }) {
  const moves = [], notes = [], claimed = new Set();
  const taken = (p) => existsSync(p) || claimed.has(p);
  const rename = (kind, from, toDir, name, alt = (n) => dashN(name, n)) => {
    let to = name;
    for (let n = 2; taken(join(toDir, to)); n++) to = alt(n);
    if (to !== name) notes.push(`${from}: ${name} is taken - ${to}`);
    claimed.add(join(toDir, to));
    moves.push({ kind, how: 'rename', from, to: join(toDir, to) });
  };
  // A live file, renamed in place; when the name is taken it is the older one: `collide` decides.
  const live = (kind, dir, f, name, collide) => {
    const from = join(dir, f), to = join(dir, name);
    if (!taken(to)) { claimed.add(to); moves.push({ kind, how: 'rename', from, to }); return; }
    collide(from, to);
  };
  const merge = (kind) => (from, to) => moves.push({ kind, how: 'merge', from, to });
  const drop = (kind) => (from, to) => { notes.push(`${from}: ${basename(to)} exists - dropped (generated)`); moves.push({ kind, how: 'drop', from, to }); };
  // A live transcript whose name is taken is filed as an archive of the mode it leaves.
  const archive = (d, key) => (from) => {
    const at = statSync(from).mtimeMs, id = sanitizeSlug(threadIdOf(from) ?? '');
    const stem = sync ? transcriptArchiveStem(key, at, { node, timeZone })
      : id ? transcriptArchiveStem(key, at, { node: null, threadId: id }) : `${node}-window-${yymmddhhmm(at, timeZone)}${key ? `--${sanitizeSlug(key)}` : ''}`;
    rename('transcript archived', from, join(d, 'transcripts'), `${stem}.md`);
  };
  // A folder's files into another that may exist already (a backup folder): whole, else file by file.
  const folder = (kind, from, toDir) => {
    if (!taken(toDir)) { claimed.add(toDir); moves.push({ kind, how: 'rename', from, to: toDir }); return; }
    for (const f of files(from)) rename(kind, join(from, f), toDir, f);
  };
  const named = (base, ext) => nodeFile(base, ext, node);
  const legacy = (base, ext) => nodeFile(base, ext, null);
  const own = `.${node}`;   // sync off: the files carrying this node's name
  const ownSide = new RegExp(`^transcript-(.+)${esc(own)}\\.md$`), ownBeat = new RegExp(`^(.+)${esc(own)}\\.command\\.sh$`);
  const ownArchive = new RegExp(`^transcript(?:-(.+))?${esc(own)}\\.(\\d{10})(?:-\\d+)?\\.md$`);
  const ownYaml = new RegExp(`^(.+)${esc(own)}\\.yaml(\\.pausado)?$`);
  for (const d of roomFolders(egptHome)) {
    const archives = join(d, 'transcripts'), directives = join(d, 'directives'), media = join(d, 'media'), hb = join(d, 'heartbeats');
    const local = join(d, 'local'), stores = join(local, 'cli-stores');
    if (sync) {
      for (const f of files(d)) {
        if (f === 'transcript.md') live('transcript', d, f, transcriptFile(null, node), archive(d, null));
        const side = /^transcript-(.+)\.md$/.exec(f);
        if (side && !splitNodeSuffix(side[1], known).node) live('transcript', d, f, transcriptFile(side[1], node), archive(d, side[1]));
        for (const base of ['renames', 'admin-access']) if (f === legacy(base, 'log')) live(f, d, f, named(base, 'log'), merge(f));
      }
      for (const f of files(archives)) {
        if (!f.endsWith('.md') || f.startsWith('transcript.') || f.startsWith('transcript-')) continue;
        const stem = f.slice(0, -'.md'.length), at = stem.indexOf('--');
        rename('archive', join(archives, f), archives, `${transcriptArchiveStem(at > 0 ? stem.slice(at + 2) : null, statSync(join(archives, f)).mtimeMs, { node, timeZone })}.md`);
      }
      for (const c of subdirs(archives).filter((c) => c.endsWith('.cli'))) {
        const id = c.slice(0, -'.cli'.length);
        rename('cli store', join(archives, c), stores, cliStoreName(id, node), (n) => `${id}-${n}`);
      }
      if (files(directives).includes('config.readonly.yaml')) live('config card', directives, 'config.readonly.yaml', named('config.readonly', 'yaml'), drop('config card'));
      if (subdirs(directives).includes('.bak')) folder('directives backup', join(directives, '.bak'), join(local, 'directives.bak'));
      if (files(media).includes('index.md')) live('media index', media, 'index.md', mediaIndexFile(node), merge('media index'));
      for (const f of files(hb)) {
        const m = /^(.+)\.command\.sh$/.exec(f);
        if (m && !splitNodeSuffix(m[1], known).node) live('beat command', hb, f, named(m[1], 'command.sh'), drop('beat command'));
        const y = /^(.+)\.yaml(\.pausado)?$/.exec(f);
        if (beats && y && !splitNodeSuffix(y[1], known).node) {
          const to = named(y[1], 'yaml');
          if (taken(join(hb, to)) || taken(join(hb, `${to}.pausado`))) notes.push(`${join(hb, f)}: ${to} exists - kept, it runs on every node`);
          else live('beat', hb, f, `${to}${y[2] ?? ''}`, () => {});
        }
      }
    } else {
      for (const f of files(d)) {
        if (f === transcriptFile(null, node)) live('transcript', d, f, 'transcript.md', archive(d, null));
        const side = ownSide.exec(f);
        if (side) live('transcript', d, f, transcriptFile(side[1], null), archive(d, side[1]));
        for (const base of ['renames', 'admin-access']) if (f === named(base, 'log')) live(legacy(base, 'log'), d, f, legacy(base, 'log'), merge(legacy(base, 'log')));
      }
      // A side room's archive often has no front matter: it takes the thread of the main archive rolled with it (same stamp).
      const found = files(archives).map((f) => [f, ownArchive.exec(f)]).filter(([, m]) => m).map(([f, m]) => ({ f, key: m[1] ?? null, stamp: m[2], id: threadIdOf(join(archives, f)) }));
      const byStamp = new Map(found.filter((a) => !a.key && a.id).map((a) => [a.stamp, a.id]));
      for (const { f, key, stamp, id: tid } of found) {
        const id = sanitizeSlug(tid ?? (key ? byStamp.get(stamp) : null) ?? '');
        if (!id) { notes.push(`${join(archives, f)}: no thread_id in its front matter - left`); continue; }
        rename('archive', join(archives, f), archives, `${transcriptArchiveStem(key, 0, { node: null, threadId: id })}.md`);
      }
      for (const id of subdirs(stores)) rename('cli store', join(stores, id), archives, cliStoreName(id, null), (n) => `${id}-${n}.cli`);
      if (subdirs(local).includes('directives.bak')) folder('directives backup', join(local, 'directives.bak'), join(directives, '.bak'));
      if (files(directives).includes(named('config.readonly', 'yaml'))) live('config card', directives, named('config.readonly', 'yaml'), 'config.readonly.yaml', drop('config card'));
      if (files(media).includes(mediaIndexFile(node))) live('media index', media, mediaIndexFile(node), 'index.md', merge('media index'));
      for (const f of files(hb)) {
        const m = ownBeat.exec(f);
        if (m) live('beat command', hb, f, legacy(m[1], 'command.sh'), drop('beat command'));
        const y = beats ? ownYaml.exec(f) : null;
        if (y) {
          const to = legacy(y[1], 'yaml');
          if (taken(join(hb, to)) || taken(join(hb, `${to}.pausado`))) notes.push(`${join(hb, f)}: ${to} exists - kept, it runs on this node only`);
          else live('beat', hb, f, `${to}${y[2] ?? ''}`, () => {});
        }
      }
    }
  }
  return { moves, notes };
}

/**
 * Sync on: a plain <name>.yaml[.pausado] in a heartbeats/ folder is this node's own beat - renamed <name>.<node>.yaml.
 * Never overwrites; a plain beat beside its node-named twin is left and noted (the twin wins here, the plain one still
 * runs on every node without one). A name already ending in a known node, and sync artifacts, are skipped.
 * → { moves: [{ from, to }], notes }
 */
export function planBeatMarks(hb, node, known = new Set()) {
  const moves = [], notes = [], names = new Set(ls(hb, false));
  for (const f of files(hb)) {
    const y = /^(.+)\.yaml(\.pausado)?$/.exec(f);
    if (!y || splitNodeSuffix(y[1], known).node) continue;
    const to = `${nodeFile(y[1], 'yaml', node)}${y[2] ?? ''}`;
    if (names.has(to) || names.has(nodeFile(y[1], 'yaml', node)) || names.has(`${nodeFile(y[1], 'yaml', node)}.pausado`)) notes.push(`${join(hb, f)}: ${nodeFile(y[1], 'yaml', node)} exists - left plain`);
    else moves.push({ from: join(hb, f), to: join(hb, to) });
  }
  return { moves, notes };
}

/** planBeatMarks, carried out. Never throws. → how many were renamed. */
export function markPlainBeats(hb, node, known, log = () => {}) {
  let n = 0;
  try {
    const { moves, notes } = planBeatMarks(hb, node, known);
    for (const m of moves) {
      try { if (existsSync(m.to)) continue; renameSync(m.from, m.to); n++; }
      catch (e) { log(`${m.from}: not marked - ${e?.message ?? e}`); }
    }
    for (const note of notes) log(note);
  } catch (e) { log(`${hb}: not marked - ${e?.message ?? e}`); }
  return n;
}

// ── the cards (was 0058): the node's pointers card and super identity name the transcript of its mode ──
export const TRANSCRIPT = { on: './transcript.{{node_name}}.md', off: './transcript.md' };
export const LOCAL = ['./local/', 'node-only and rebuildable things go here'];
export const BEAT_OFF = 'my schedule — one <name>.yaml per beat, three kinds:';
export const BEAT_ON = ['my schedule — one <name>.yaml per beat; the spine marks it', '<name>.{{node_name}}.yaml, and it runs only on this node;', 'three kinds:'];
export const BEAT_ON_OLD = ['my schedule — one <name>.{{node_name}}.yaml per beat, run', 'only on this node (a plain <name>.yaml runs on every node);', 'three kinds:'];
const SUPER = { on: 'transcript.{{node_name}}.md,', off: 'transcript.md,' };
const POINTER = /^(\s+)(\.\/\S+)(\s+)(\S.*)$/;

// One card's lines brought to `sync`'s wording, in place; → what changed. Only the exact wording is edited.
export function pointersCard(lines, sync) {
  const done = [];
  const pointers = () => lines.map((l, i) => ({ i, m: POINTER.exec(l) })).filter(({ m }) => m);
  const [from, to] = sync ? [TRANSCRIPT.off, TRANSCRIPT.on] : [TRANSCRIPT.on, TRANSCRIPT.off];
  const live = pointers().find(({ m }) => m[2] === from);
  if (live) {
    const [, indent, , , desc] = live.m;
    const col = pointers().find(({ m }) => m[2] !== from);
    const pad = col ? Math.max(2, col.m[1].length + col.m[2].length + col.m[3].length - indent.length - to.length) : 2;
    lines[live.i] = `${indent}${to}${' '.repeat(pad)}${desc}`;
    done.push(`${from} -> ${to}`);
  }
  const local = pointers().find(({ m }) => m[2] === LOCAL[0] && m[4] === LOCAL[1]);
  if (sync && !pointers().some(({ m }) => m[2] === LOCAL[0])) {
    const desk = pointers().find(({ m }) => m[2] === './desktop/');
    if (desk) {
      const [, indent, path, gap] = desk.m;
      lines.splice(desk.i + 1, 0, `${indent}${LOCAL[0]}${' '.repeat(Math.max(1, path.length + gap.length - LOCAL[0].length))}${LOCAL[1]}`);
      done.push(`+ ${LOCAL[0]}`);
    }
  } else if (!sync && local) { lines.splice(local.i, 1); done.push(`- ${LOCAL[0]}`); }
  const beats = pointers().find(({ m }) => m[2] === './heartbeats/');
  if (beats) {
    const [, indent, path, gap, desc] = beats.m;
    const column = ' '.repeat(indent.length + path.length + gap.length);
    const at = (on) => desc === on[0] && on.slice(1).every((l, k) => lines[beats.i + 1 + k]?.trim() === l);
    const onAt = at(BEAT_ON), oldAt = at(BEAT_ON_OLD);
    if (sync && oldAt) {
      lines.splice(beats.i, BEAT_ON_OLD.length, `${indent}${path}${gap}${BEAT_ON[0]}`, ...BEAT_ON.slice(1).map((l) => `${column}${l}`));
      done.push('./heartbeats/: the spine marks a plain <name>.yaml');
    } else if (sync && desc === BEAT_OFF) {
      lines.splice(beats.i, 1, `${indent}${path}${gap}${BEAT_ON[0]}`, ...BEAT_ON.slice(1).map((l) => `${column}${l}`));
      done.push('./heartbeats/: <name>.{{node_name}}.yaml');
    } else if (!sync && (onAt || oldAt)) {
      lines.splice(beats.i, BEAT_ON.length, `${indent}${path}${gap}${BEAT_OFF}`);
      done.push('./heartbeats/: <name>.yaml');
    }
  }
  return done;
}
export function superCard(lines, sync) {
  const [from, to] = sync ? [SUPER.off, SUPER.on] : [SUPER.on, SUPER.off];
  const at = lines.findIndex((l) => l.includes('I start in it:') && l.includes(from));
  if (at < 0) return [];
  lines[at] = lines[at].replace(from, to);
  return [`"I start in it: ${from}" -> ${to}`];
}

function cards({ egptHome, sync, stamp, log }) {
  for (const [rel, edit] of [[['config', 'skeletons', 'room', '30-pointers.md'], pointersCard], [['config', 'agents', 'identities', 'super.md'], superCard]]) {
    const file = join(egptHome, ...rel);
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) { log(`${file}: not UTF-8 - left alone`); continue; }
    const lines = text.split(/\r?\n/);
    const done = edit(lines, sync);
    if (!done.length) continue;
    copyFileSync(file, `${file}.bak-sync-${stamp}`);
    writeFileSync(file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'), 'utf8');
    log(`${file}: ${done.join('; ')} (backup ${basename(file)}.bak-sync-${stamp})`);
  }
}

// `from`'s lines, then `to`'s, each once, into `to`; `from` goes.
function mergeInto(from, to) {
  const lines = (p) => readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
  writeFileSync(`${to}.merge`, `${[...new Set([...lines(from), ...lines(to)])].join('\n')}\n`, 'utf8');
  renameSync(`${to}.merge`, to);
  unlinkSync(from);
}

/**
 * Bring this node's room files and cards to `sync`'s names when the mode changed since the last record (or there is
 * none), then record it; the mode unchanged, only log what does not fit it. Never throws.
 * → { moved, failed, left }.
 */
export function reconcileRoomFiles({ egptHome, node, sync, known = new Set(), timeZone = null, now = Date.now, log = () => {} }) {
  const mode = sync ? 'sync' : 'legacy', label = sync ? 'sync on' : 'sync off';
  const last = readModeRecord(egptHome);
  // Plain beats are this node's own only when it leaves a recorded legacy mode; its node-named ones whenever it turns off.
  const beats = sync ? last?.mode === 'legacy' : last?.mode !== 'legacy';
  let plan;
  try { plan = planRoomFiles({ egptHome, node, sync, known, timeZone, beats }); }
  catch (e) { log(`${label}: room files not reconciled - ${e?.message ?? e}`); return { moved: 0, failed: 0, left: 0 }; }
  const counts = (moves) => Object.entries(moves.reduce((c, m) => ({ ...c, [m.kind]: (c[m.kind] ?? 0) + 1 }), {})).map(([k, n]) => `${k} ${n}`).join(', ');
  if (last?.mode === mode) {
    if (plan.moves.length) log(`${label}: ${plan.moves.length} room file(s) not named for this mode, left as they are (mode unchanged since ${last.at}): ${counts(plan.moves)}`);
    return { moved: 0, failed: 0, left: plan.moves.length };
  }
  const done = [];
  let failed = 0;
  for (const m of plan.moves) {
    try {
      if (m.how === 'merge') mergeInto(m.from, m.to);
      else if (m.how === 'drop') unlinkSync(m.from);
      else {
        if (existsSync(m.to)) throw new Error(`${m.to} appeared since it was planned`);
        mkdirSync(dirname(m.to), { recursive: true });
        renameSync(m.from, m.to);
      }
      done.push(m);
    } catch (e) { failed++; log(`${label}: ${m.from} not reconciled - ${e?.message ?? e}`); }
  }
  for (const d of roomFolders(egptHome)) {
    const emptied = sync ? [join(d, 'directives', '.bak')] : [join(d, 'local', 'directives.bak'), join(d, 'local', 'cli-stores'), join(d, 'local')];
    for (const p of emptied) { try { rmdirSync(p); } catch { /* absent, not empty or in use */ } }
  }
  for (const n of plan.notes) log(`${label}: ${n}`);
  const was = last ? `was ${last.mode === 'sync' ? 'on' : 'off'}` : 'no record';
  log(done.length ? `${label} (${was}): ${done.length} room file(s) reconciled to this mode's names (${counts(done)})` : `${label} (${was}): room files already named for this mode`);
  try { cards({ egptHome, sync, stamp: new Date(now()).toISOString().replace(/[:.]/g, '-'), log: (l) => log(`${label}: ${l}`) }); }
  catch (e) { log(`${label}: cards not reconciled - ${e?.message ?? e}`); }
  if (failed) log(`${label}: ${failed} not reconciled - tried again at the next start`);
  else {
    try { mkdirSync(dirname(modeRecordPath(egptHome)), { recursive: true }); writeFileSync(modeRecordPath(egptHome), `${JSON.stringify({ mode, at: new Date(now()).toISOString() })}\n`, 'utf8'); }
    catch (e) { log(`${label}: ${modeRecordPath(egptHome)} not written - ${e?.message ?? e}`); }
  }
  return { moved: done.length, failed, left: 0 };
}
