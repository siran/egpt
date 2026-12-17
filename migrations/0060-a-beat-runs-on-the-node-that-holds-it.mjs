// 0060 — a beat file carries its node's name before conversation folders sync in place (sync.chats: all).
// A plain heartbeats/<name>.yaml runs on every node that holds it, so synced as it is it would post twice. Every plain
// <name>.yaml (and .yaml.pausado) in a conversation, room or agent folder becomes <name>.<this node>.yaml. Never
// overwrites: a plain beat beside its node-named twin is left and reported. The pointers card's beat wording follows.
// Run on every node BEFORE sync.chats: all. Idempotent; satisfied when no plain beat is left.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { namesModeOf } from '../src/room-core.mjs';
import { knownNodeNames } from '../src/spine/node-names.mjs';
import { roomFolders, planBeatMarks, markPlainBeats, pointersCard } from '../src/room-files-reconcile.mjs';

export const elevated = false;
export const summary = 'plain heartbeats/<name>.yaml become <name>.<node>.yaml (a beat runs only where it was made once folders sync)';

const CARD = ['config', 'skeletons', 'room', '30-pointers.md'];

function config(egptHome) {
  try { const c = YAML.parse(readFileSync(join(egptHome, 'config', 'config.yaml'), 'utf8')); return c && typeof c === 'object' ? c : {}; } catch { return {}; }
}

export async function plan(ctx) {
  const cfg = config(ctx.egptHome), names = namesModeOf(cfg);
  if (!names.on) return { satisfied: true, notes: [`node names are off (${names.why ?? 'no node_name'}): no beat is renamed`] };
  const known = knownNodeNames(cfg);
  const moves = [], notes = [];
  for (const d of roomFolders(ctx.egptHome)) {
    const p = planBeatMarks(join(d, 'heartbeats'), names.node, known);
    moves.push(...p.moves); notes.push(...p.notes);
  }
  const card = join(ctx.egptHome, ...CARD);
  let cardNext = null;
  if (existsSync(card)) {
    const bytes = readFileSync(card), text = bytes.toString('utf8');
    if (Buffer.from(text, 'utf8').equals(bytes)) {
      const lines = text.split(/\r?\n/);
      if (pointersCard(lines, true).length) cardNext = lines.join(text.includes('\r\n') ? '\r\n' : '\n');
    }
  }
  if (!moves.length && cardNext == null) return { satisfied: true, notes: notes.length ? notes : ['no plain beat file, and the pointers card already says so'] };
  return {
    satisfied: false,
    changes: [...moves.map((m) => `rename ${m.from} -> ${m.to}`), ...(cardNext == null ? [] : [`${card}: the beat line names the spine's marking`]), ...notes],
    apply: async () => {
      let n = 0;
      for (const d of roomFolders(ctx.egptHome)) n += markPlainBeats(join(d, 'heartbeats'), names.node, known, ctx.log);
      ctx.log(`${n} beat file(s) renamed to <name>.${names.node}.yaml`);
      if (cardNext != null) {
        ctx.backup?.(card);
        writeFileSync(card, cardNext, 'utf8');
        ctx.log(`${card}: beat wording updated`);
      }
    },
  };
}
