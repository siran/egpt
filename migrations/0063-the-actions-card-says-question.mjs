// 0063 — the actions card teaches /question: a reply action that asks the operator, with numbered lines as choices.
//
// boot's seeder is copy-if-missing, so a profile card never gets the repo card's new lines: this adds them to
// <profile>/config/skeletons/room/10-actions.md, in the card's own line endings. Rooms' directives/ copies are
// re-copied from the card on every fresh thread. Two edits: the `/question` line after `/reply`, and its paragraph
// before the `/reply` paragraph.
//
// Satisfied: no card on this node; both lines already there; an anchor not found as shipped (the operator's own card,
// left alone - a refusal would stop the chain). Refuses: a card that is not UTF-8, or one that changed since it was
// planned. Backup: <profile>/disposable/migration-0063-<timestamp>/.
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const elevated = false;
export const summary = 'the actions card teaches /question, a reply action that asks the operator (numbered lines are the choices)';

const ROOM = ['config', 'skeletons', 'room'];
// Each edit: the block of lines `from` (compared trimmed, in a row) becomes `lines`; `has` is the line that says it is done.
export const EDITS = [
  {
    file: '10-actions.md',
    has: '/question #<id> <text>',
    from: ['/reply #<id> <text>'],
    lines: ['/reply #<id> <text>', '/question #<id> <text>'],
  },
  {
    file: '10-actions.md',
    has: '`/question` asks the operator in this chat, quoting #<id>, and runs on like a `/reply`. Numbered lines at its end',
    from: ['A `/reply` runs on to my next action or the end, so it can hold paragraphs and'],
    lines: [
      '`/question` asks the operator in this chat, quoting #<id>, and runs on like a `/reply`. Numbered lines at its end',
      '(`1. …`, `2. …`) are the choices, none means yes / no. The answer comes back as a normal message replying to it.',
      '',
      'A `/reply` runs on to my next action or the end, so it can hold paragraphs and',
    ],
  },
];

const refuse = (why) => { throw new Error(`0063 refuses: ${why}`); };

// The card's lines with `e` applied, or null when it is already there or the anchor is not in it.
function applied(lines, e) {
  if (lines.some((l) => l.trim() === e.has)) return null;
  const at = lines.findIndex((_, i) => e.from.every((f, k) => (lines[i + k] ?? '').trim() === f));
  if (at < 0) return null;
  const indent = lines[at].match(/^\s*/)[0];
  return [...lines.slice(0, at), ...e.lines.map((l) => (l ? `${indent}${l}` : l)), ...lines.slice(at + e.from.length)];
}

export async function plan(ctx) {
  const home = ctx.egptHome;
  const jobs = [], notes = [];
  for (const name of [...new Set(EDITS.map((e) => e.file))]) {
    const path = join(home, ...ROOM, name);
    if (!existsSync(path)) { notes.push(`there is no ${path} on this node - boot's seeder plants the repo's card`); continue; }
    const bytes = readFileSync(path);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) refuse(`${path} is not valid UTF-8; an edit would re-encode bytes it never meant to touch`);
    let lines = text.split(/\r?\n/);
    const added = [];
    for (const e of EDITS.filter((x) => x.file === name)) {
      const next = applied(lines, e);
      if (next) { lines = next; added.push(e.has); }
    }
    if (added.length) jobs.push({ name, path, bytes, added, next: lines.join(text.includes('\r\n') ? '\r\n' : '\n') });
    else notes.push(`${name}: already says it, or its anchor lines are not as shipped - left alone`);
  }
  if (!jobs.length) return { satisfied: true, notes };

  return {
    satisfied: false,
    changes: [
      ...jobs.flatMap((j) => [`${[...ROOM, j.name].join('/')}: gains`, ...j.added.map((l) => `  + ${l}`)]),
      ...notes,
      'backup first: disposable/migration-0063-<timestamp>/<same relative path>',
    ],
    apply: async () => {
      for (const j of jobs) if (!readFileSync(j.path).equals(j.bytes)) refuse(`${j.path} changed since it was planned - re-run`);
      const pad = (n) => String(n).padStart(2, '0');
      const d = new Date();
      const vault = join(home, 'disposable', `migration-0063-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`);
      for (const j of jobs) {
        const to = join(vault, ...ROOM, j.name);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(j.path, to);
        writeFileSync(j.path, j.next, 'utf8');
      }
      ctx.log(`backups: ${vault}`);
    },
  };
}
