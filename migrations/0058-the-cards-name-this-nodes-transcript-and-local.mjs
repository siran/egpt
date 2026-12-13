// 0058 — the pointers card names this node's transcript (./transcript.{{node_name}}.md) and ./local/, and tells a being
// to name a beat <name>.{{node_name}}.yaml; the super identity names that transcript too (operator 2026-12-12, with
// 0057: a node's own files carry its node_name, node-only, rebuildable things go in ./local/, and a plain <name>.yaml
// beat runs on every node once the folders are synced).
//
// WHY A MIGRATION: 0037's reason. boot's seedSkeletons is COPY-IF-MISSING, so a node that already carries
// config/skeletons/room/30-pointers.md and config/agents/identities/super.md never receives the repo's lines.
//
// THE EDITS, each in the file's own style: the `./transcript.md` pointer's path becomes ./transcript.{{node_name}}.md
// (its description kept); a `./local/` pointer goes right after ./desktop/, at the card's description column; the
// ./heartbeats/ head `one <name>.yaml per beat, three kinds:` (0035's) becomes BEAT, wrapped at that column; in
// super.md, "transcript.md," on the "I start in it:" line becomes "transcript.{{node_name}}.md,". The placeholder is
// filled from config node_name when the card is fed.
//
// SATISFIED, NOT REFUSED: no file on this node; the edit already made; or nothing to anchor on (the operator's own
// wording, left alone with a note). REFUSES only a file that is not UTF-8, or one that changed since it was planned.
// Backup beside each file: <file>.bak-0058-<timestamp>.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const elevated = false;
export const summary = "the pointers card names this node's transcript (./transcript.{{node_name}}.md), ./local/ (node-only, rebuildable things) and beats as <name>.{{node_name}}.yaml; the super identity names that transcript";

const CARD = ['config', 'skeletons', 'room', '30-pointers.md'];
const SUPER = ['config', 'agents', 'identities', 'super.md'];
export const TRANSCRIPT = './transcript.{{node_name}}.md';
export const LOCAL = ['./local/', 'node-only and rebuildable things go here'];
export const BEAT_OLD = 'my schedule — one <name>.yaml per beat, three kinds:';
export const BEAT = ['my schedule — one <name>.{{node_name}}.yaml per beat, run', 'only on this node (a plain <name>.yaml runs on every node);', 'three kinds:'];
const POINTER = /^(\s+)(\.\/\S+)(\s+)(\S.*)$/;

const refuse = (why) => { throw new Error(`0058 refuses: ${why}`); };

function card(lines) {
  const done = [], notes = [];
  const pointers = () => lines.map((l, i) => ({ i, m: POINTER.exec(l) })).filter(({ m }) => m);
  const live = pointers().find(({ m }) => m[2] === './transcript.md');
  if (live) {
    const [, indent, , , desc] = live.m;
    lines[live.i] = `${indent}${TRANSCRIPT}  ${desc}`;
    done.push(`./transcript.md -> ${TRANSCRIPT}`);
  } else if (!pointers().some(({ m }) => m[2] === TRANSCRIPT)) notes.push('no ./transcript.md pointer - left alone');
  if (!pointers().some(({ m }) => m[2] === LOCAL[0])) {
    const desk = pointers().find(({ m }) => m[2] === './desktop/');
    if (desk) {
      const [, indent, path, gap] = desk.m;
      const pad = ' '.repeat(Math.max(1, path.length + gap.length - LOCAL[0].length));
      lines.splice(desk.i + 1, 0, `${indent}${LOCAL[0]}${pad}${LOCAL[1]}`);
      done.push(`+ ${LOCAL[0]} after ./desktop/`);
    } else notes.push('no ./desktop/ pointer to put ./local/ after - left alone');
  }
  const beats = pointers().find(({ m }) => m[2] === './heartbeats/');
  if (beats && beats.m[4] === BEAT_OLD) {
    const [, indent, path, gap] = beats.m;
    const column = ' '.repeat(indent.length + path.length + gap.length);
    lines.splice(beats.i, 1, `${indent}${path}${gap}${BEAT[0]}`, ...BEAT.slice(1).map((l) => `${column}${l}`));
    done.push('./heartbeats/: a beat is <name>.{{node_name}}.yaml');
  } else if (beats && beats.m[4] !== BEAT[0]) notes.push(`./heartbeats/ is described in the operator's own words - left alone: ${beats.m[4]}`);
  return { done, notes };
}

function superCard(lines) {
  const at = lines.findIndex((l) => l.includes('I start in it:') && l.includes('transcript.md,'));
  if (at < 0) return { done: [], notes: lines.some((l) => l.includes('transcript.{{node_name}}.md')) ? [] : ['no "I start in it: transcript.md," - left alone'] };
  lines[at] = lines[at].replace('transcript.md,', 'transcript.{{node_name}}.md,');
  return { done: ['"I start in it: transcript.md," -> transcript.{{node_name}}.md'], notes: [] };
}

export async function plan(ctx) {
  const jobs = [], notes = [];
  for (const [rel, edit] of [[CARD, card], [SUPER, superCard]]) {
    const file = join(ctx.egptHome, ...rel);
    if (!existsSync(file)) { notes.push(`there is no ${file} on this node`); continue; }
    const bytes = readFileSync(file);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) refuse(`${file} is not valid UTF-8; an edit would re-encode bytes it never meant to touch`);
    const lines = text.split(/\r?\n/);
    const r = edit(lines);
    notes.push(...r.notes.map((n) => `${file}: ${n}`));
    if (r.done.length) jobs.push({ file, bytes, done: r.done, next: lines.join(text.includes('\r\n') ? '\r\n' : '\n') });
  }
  if (!jobs.length) return { satisfied: true, notes };
  return {
    satisfied: false,
    changes: [...jobs.flatMap((j) => j.done.map((d) => `${j.file}: ${d}`)), ...notes, 'backup first, beside each: <file>.bak-0058-<timestamp>'],
    apply: async () => {
      for (const j of jobs) if (!readFileSync(j.file).equals(j.bytes)) refuse(`${j.file} changed since it was planned - re-run`);
      for (const j of jobs) {
        ctx.log(`backup: ${ctx.backup(j.file)}`);
        writeFileSync(j.file, j.next, 'utf8');
      }
    },
  };
}
