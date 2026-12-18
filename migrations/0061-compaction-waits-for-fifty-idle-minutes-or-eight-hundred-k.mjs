// 0061 — a thread is compacted after 50 idle minutes (any size) or at once past 800k, not before.
//
// Operator, 2026-12-17. Anthropic's prompt cache lives 1 hour: compacting at 50 idle minutes reads
// the context while the cache is warm and the next turn writes only the small compacted context.
// A busy thread must not be compacted just for passing 200k after 10 quiet minutes, so the node's
// `ratio` and `critical_ratio` both go to 0.80 (the critical path already compacts past it with no
// wait; equal values are valid). Uses the existing vocabulary only; no new key besides idle_after.
//
// config.yaml `compaction:` (created when absent): idle_after: 50m added, a stated one left alone;
// ratio and critical_ratio set to 0.80 whatever they say now. Comments and line endings stay.
// Per-conversation / per-being / per-room `compaction:` overrides are NOT rewritten: each one that
// pins ratio or critical_ratio below 0.80 is only listed, file and key path.
// Satisfied when all three node keys read as above. Refuses a config.yaml that is absent, not
// UTF-8, not parsing, or whose `compaction:` is not a mapping.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { spliceYamlInsertKey, spliceYamlScalar } from '../src/tools/config-io.mjs';

export const elevated = false;
export const summary = 'compaction waits for 50 idle minutes (any size) or 800k: idle_after 50m, ratio and critical_ratio 0.80; lower overrides are listed, not changed';

const ID = '0061';
const IDLE = '50m';
const LIMIT = 0.8;
const refuse = (why) => { throw new Error(`${ID} refuses: ${why}`); };
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const share = (v) => {
  if (typeof v === 'number') return v;
  const m = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(%|k|m)?\s*$/i.exec(String(v));
  if (!m) return null;
  const n = Number(m[1]), u = (m[2] ?? '').toLowerCase();
  return u === '%' ? n / 100 : u === 'k' ? n * 1e3 / 1e6 : u === 'm' ? n : n;   // tokens read against the 1M window
};
const isLimit = (v) => share(v) === LIMIT;
const NOTES = {
  idle_after: ['# A thread with no turn for this long gets the graceful compaction (handoff, /compact, re-feed),', '# so its next turn starts light; the prompt cache lives 1h.'],
  ratio: ['# Compact past 80% of the window (a busy thread grows freely until then); idle threads compact at idle_after.'],
  critical_ratio: ['# Same as ratio: past this the compaction runs at once, no wait for quiet.'],
};

// Every `compaction:` mapping below the document root that pins ratio or critical_ratio under 0.80.
function lowOverrides(file, data, skipRoot) {
  const found = [];
  const walk = (v, path) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, [...path, i]));
    if (!isMap(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'compaction' && isMap(x) && !(skipRoot && path.length === 0)) {
        for (const key of ['ratio', 'critical_ratio']) {
          const s = Object.hasOwn(x, key) ? share(x[key]) : null;
          if (s != null && s < LIMIT) found.push(`${file}: ${[...path, k, key].join('.')} = ${JSON.stringify(x[key])} (below ${LIMIT}, left as it is)`);
        }
      } else walk(x, [...path, k]);
    }
  };
  walk(data, []);
  return found;
}

function flowSet(text, doc, set) {
  const node = doc.get('compaction', true);
  const close = text.lastIndexOf('}', node.range[1]);
  if (close < node.range[0]) throw new Error('cannot find the closing brace');
  const add = Object.entries(set).map(([k, v]) => `${k}: ${v}`).join(', ');
  const head = text.slice(0, close).replace(/\s+$/, '');
  return `${head}${node.items.length ? ', ' : ' '}${add} ${text.slice(close)}`;
}

export async function plan(ctx) {
  const dir = join(ctx.egptHome, 'config');
  const file = join(dir, 'config.yaml');
  if (!existsSync(file)) refuse(`there is no ${file}`);
  const bytes = readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) refuse(`${file} is not valid UTF-8; an edit would re-encode bytes it never meant to touch`);
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) refuse(`${file} does not parse: ${doc.errors[0].message}`);
  const data = doc.toJS();
  if (!isMap(data)) refuse(`${file} is not a mapping`);
  const cur = data.compaction;
  if (cur != null && !isMap(cur)) refuse(`\`compaction:\` in ${file} is ${JSON.stringify(cur)}, not a mapping`);
  if (cur === null) refuse(`\`compaction:\` in ${file} is empty; fill or remove it by hand`);

  const notes = lowOverrides(file, data, true);
  for (const name of ['conversations.yaml', 'rooms.yaml', 'agents.yaml']) {
    const f = join(dir, name);
    if (!existsSync(f)) continue;
    const d = YAML.parseDocument(readFileSync(f, 'utf8'));
    if (d.errors.length) { notes.push(`${f} does not parse - its compaction overrides were not checked`); continue; }
    notes.push(...lowOverrides(f, d.toJS(), false));
  }

  // What the node block must say, in order; only what differs.
  const want = { idle_after: IDLE, ratio: LIMIT, critical_ratio: LIMIT };
  const todo = {};
  if (!isMap(cur) || !Object.hasOwn(cur, 'idle_after')) todo.idle_after = IDLE;
  for (const k of ['ratio', 'critical_ratio']) if (!isMap(cur) || !isLimit(cur[k])) todo[k] = LIMIT;
  if (!Object.keys(todo).length) return { satisfied: true, notes };

  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  let next = text;
  const fail = (e) => refuse(`${file} cannot be edited as it is written (${e?.message ?? e})`);
  try {
    if (cur === undefined) {
      const body = ['compaction:', ...Object.keys(want).flatMap((k) => [...NOTES[k].map((c) => `  ${c}`), `  ${k}: ${want[k]}`])].join('\n');
      next = spliceYamlInsertKey(text, [], { key: 'compaction', text: body });
    } else if (doc.get('compaction', true).flow) {
      const inFlow = Object.fromEntries(Object.entries(todo).filter(([k]) => !Object.hasOwn(cur, k)));
      for (const [k, v] of Object.entries(todo)) if (Object.hasOwn(cur, k)) next = spliceYamlScalar(next, ['compaction', k], { expect: cur[k], to: v });
      if (Object.keys(inFlow).length) next = flowSet(next, YAML.parseDocument(next), inFlow);
      const check = YAML.parseDocument(next);
      if (check.errors.length) throw new Error('the edit did not re-parse');
    } else {
      const keyAt = doc.get('compaction', true).items[0].key.range[0];
      const pad = ' '.repeat(keyAt - (text.lastIndexOf('\n', keyAt - 1) + 1));
      for (const [k, v] of Object.entries(todo)) {
        if (Object.hasOwn(cur, k)) {
          const was = JSON.stringify(cur[k]);
          const comment = `${v} (was ${was}; ${ID})`;
          try { next = spliceYamlScalar(next, ['compaction', k], { expect: cur[k], to: v, comment }); }
          catch { next = spliceYamlScalar(next, ['compaction', k], { expect: cur[k], to: v }); }
        } else next = spliceYamlInsertKey(next, ['compaction'], { key: k, text: [...NOTES[k].map((c) => `${pad}${c}`), `${pad}${k}: ${v}`].join('\n') });
      }
    }
  } catch (e) { fail(e); }
  if (nl === '\r\n' && /(^|[^\r])\n/.test(next)) next = next.replace(/\r?\n/g, '\r\n');

  const after = YAML.parse(next).compaction;
  if (after.idle_after == null || !isLimit(after.ratio) || !isLimit(after.critical_ratio)) refuse(`${file}: the edit did not produce the intended block`);
  return {
    satisfied: false,
    changes: [`${file}: compaction ${Object.entries(todo).map(([k, v]) => `${k}: ${v}${isMap(cur) && Object.hasOwn(cur, k) ? ` (was ${JSON.stringify(cur[k])})` : ''}`).join(', ')}`, ...notes, `backup first: ${file}.bak-${ID}-<timestamp>`],
    apply: async () => {
      if (!readFileSync(file).equals(bytes)) refuse(`${file} changed since it was planned - re-run`);
      ctx.log(`backup: ${ctx.backup(file)}`);
      for (const n of notes) ctx.log(n);
      writeFileSync(file, next, 'utf8');
    },
  };
}
