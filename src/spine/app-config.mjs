// app-config.mjs — GET/PUT /app/config: config.yaml read and changed one option of config/config-catalog.mjs at a time,
// those of named maps (LISTS) included; /app/config/entries adds, renames and removes an entry of one. What the file holds
// that neither covers is `other`: a tree typed by its values. A secret (config-secrets.mjs's rule) or personal value
// never leaves the node ("set" or not). A write is refused when the file no longer holds what the client saw (`was`); the
// new text is checked, the old file kept as <file>.bak-app-<stamp> (the last KEEP), marked when it waits for a restart
// (config-return.mjs), then renamed into place.
// The advanced page's whole text of config.yaml or conversations.yaml (file, save, restore) goes the same way, its
// secrets as markers (config-secrets.mjs); config-return.mjs takes back one the node does not start with.
import { readFile, writeFile, copyFile, realpath, readdir, unlink, constants } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as YAML from 'yaml';
import { OPTIONS, GROUPS, LISTS } from '../../config/config-catalog.mjs';
import { configTextWith, configTextWithout, spliceYamlKey, spliceYamlScalar, YamlSpliceRefusal } from '../tools/config-io.mjs';
import { languagePack } from '../tools/template.mjs';
import { replaceFile } from '../tools/replace-file.mjs';
import { parseSize, parseDuration } from '../tools/compact-being.mjs';
import { parseIdleTtl } from './brainpool.mjs';
import { resolveTimeZone, parseFrequency } from './heartbeat-loader.mjs';
import { isRestartKey, restartKeysChanged } from './config-swap.mjs';
import { maskText, unmaskText, parseText, refusedText, lineAt, scrub, hiddenData, isHidden, secretShaped } from './config-secrets.mjs';
import { chatboxNames } from '../bridges/http.mjs';
import { textHash, stamp } from './config-return.mjs';
import { mutateState, parse as parseState, serialize as serializeState } from '../conversations-state.mjs';
import { sanitizeSlug } from '../sanitize.mjs';
import { statCache } from '../stat-cache.mjs';

const refuse = (status, error) => Object.assign(new Error(error), { status, refused: true });
const isMap = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// An option's path: dotted in the catalogue's fixed ones, segments in a named entry's (a name may hold a dot).
const segmentsOf = (path) => (Array.isArray(path) ? path : path.split('.'));
const own = (o, k) => ((isMap(o) || (Array.isArray(o) && Number.isInteger(k))) && Object.hasOwn(o, k) ? o[k] : undefined);
const at = (data, path) => segmentsOf(path).reduce(own, data);
const isSet = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length);
// Never sent: the catalogue says so, or the text page would hide it (a key it hid takes what is under it).
const hides = (opt, data, masked) => !!(opt.secret || opt.personal) || isHidden(at(masked, opt.path)) || (at(masked, opt.path) === undefined && at(data, opt.path) !== undefined);
// The file's value of an option; a switch written as a word (on, no) as the boolean it means.
const WORDS = { on: true, yes: true, true: true, off: false, no: false, false: false };
const held = (opt, data) => { const v = at(data, opt.path); return opt.type === 'switch' && typeof v === 'string' ? WORDS[v.trim().toLowerCase()] ?? v : v; };
// What the client is shown of it, and sends back as `was`.
const seen = (opt, data, masked) => (hides(opt, data, masked) ? isSet(at(data, opt.path)) : held(opt, data) ?? null);

const choicesOf = (opt, data, entry) => (typeof opt.choices === 'function' ? opt.choices(data, entry) : opt.choices);
const oneKey = (m) => isMap(m) && Object.keys(m).length === 1 && typeof Object.values(m)[0] === 'string' && !!Object.values(m)[0].trim();
const isScalar = (v) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

// The reason `v` is no value of this option, or null. Never repeats the value: it may be a secret.
function problem(opt, v, data, entry) {
  switch (opt.type) {
    case 'switch': return typeof v === 'boolean' ? null : 'true or false';
    case 'choice': { const c = choicesOf(opt, data, entry); return c.includes(v) ? null : `one of: ${c.join(', ') || '(none defined)'}`; }
    case 'number':
      if (opt.word && v === opt.word) return null;
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'a number';
      if (opt.int && !Number.isInteger(v)) return 'a whole number';
      if (opt.min != null && v < opt.min) return `${opt.min} or more`;
      return opt.max != null && v > opt.max ? `${opt.max} or less` : null;
    case 'text':
      if (opt.plainName && !(typeof v === 'string' && /^[^/\\\r\n]+$/.test(v))) return 'a name, not a path';
      return typeof v === 'string' && (opt.multiline || !/[\r\n]/.test(v)) ? null : opt.multiline ? 'a text' : 'one line of text';
    case 'picks': { const c = choicesOf(opt, data, entry); return Array.isArray(v) && v.every((x) => c.includes(x)) ? null : `a list of: ${c.join(', ') || '(none defined)'}`; }
    case 'list': return v === opt.word && opt.word ? null : Array.isArray(v) && v.every((x) => (typeof x === 'string' ? x.trim() : isScalar(x))) ? null : `a list of texts${opt.word ? `, or "${opt.word}"` : ''}`;
    case 'mounts': return Array.isArray(v) && v.every(oneKey) ? null : 'lines of name: path';
    case 'size': return parseSize(v, 1e9, { zero: opt.zero }) != null ? null : 'a share (0.2 or "20%") or tokens ("400k")';
    case 'duration': return parseDuration(v) != null ? null : 'a time such as "2m" or "3h"';
    case 'frequency': return v === 0 || parseFrequency(v) != null ? null : 'a time such as "30m", or 0';
    case 'pairs': return isMap(v) && Object.entries(v).every(([k, x]) => k.trim() && ((opt.nullable && x === null) || (typeof x === 'string' && x.trim()))) ? null : 'lines of name: value';
    case 'ttl': return parseIdleTtl(v) != null ? null : 'a time such as "30m", 0 or -1';
    case 'timezone': { let bad = typeof v !== 'string' || !v.trim(); if (!bad) resolveTimeZone(v, { onLog: () => { bad = true; } }); return bad ? 'a time zone such as Europe/Madrid' : null; }
    default: return 'edit it in config.yaml';
  }
}

// ── types are kept ──
const NUMBER = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const asNumber = (s) => { const n = Number(s); return NUMBER.test(s) && Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : null; };
// Typed lines against the list they replace: an item that stays keeps its value; a new one takes the list's own type.
function likeList(old, next) {
  const pool = Array.isArray(old) ? [...old] : [];
  const all = (type) => pool.length > 0 && pool.every((x) => typeof x === type);
  const numbers = all('number'), switches = all('boolean');
  return next.map((x) => {
    if (typeof x !== 'string') return x;
    const i = pool.findIndex((o) => o != null && typeof o !== 'object' && String(o) === x);
    if (i >= 0) return pool.splice(i, 1)[0];
    if (numbers && asNumber(x) != null) return asNumber(x);
    return switches && (x === 'true' || x === 'false') ? x === 'true' : x;
  });
}
const likeHeld = (opt, raw, v) => (opt.type === 'list' && Array.isArray(v) ? likeList(raw, v)
  : opt.type === 'text' && typeof raw === 'number' && typeof v === 'string' ? asNumber(v) ?? v : v);

function defaultOf(opt, data) {
  if (Array.isArray(opt.path) || !opt.path.startsWith('system_messages.')) return opt.default;
  try { return languagePack(data.language ?? 'en_US')[opt.path.slice('system_messages.'.length)] ?? opt.default; } catch { return opt.default; }
}

// A value this option cannot show: a block where a value belongs, a list of blocks, a map of maps.
const misshapen = (opt, raw) => (opt.type === 'switch' ? typeof raw !== 'boolean'
  : opt.type === 'pairs' ? !isMap(raw) || Object.values(raw).some((x) => x && typeof x === 'object')
    : opt.type === 'mounts' ? !(Array.isArray(raw) && raw.every(oneKey))
      : isMap(raw) || (Array.isArray(raw) && raw.some((x) => x && typeof x === 'object')));

// What a wrong value would do, for the page's question before the write; null: none asked.
function warnOf(path, { secret, confirm } = {}) {
  const [a, b, c] = segmentsOf(path);
  if (a === 'node_name') return 'name';
  if (a === 'shell') return 'shell';
  if (a === 'limbs' && (b === 'app' || b === 'mcp')) return 'app';
  if ((a === 'limbs' && (b === 'beeper' || b === 'telegram')) || a === 'beeper' || a === 'beeper_token' || a === 'peer_spine'
    || (a === 'whatsapp' && b === 'beeper_token') || (a === 'agents' && (c === 'use' || c === 'beeper_connection'))) return 'account';
  if (secret) return 'token';
  return confirm ? 'risk' : null;
}

function view(opt, data, masked, entry) {
  const raw = held(opt, data);
  const { fallback, choices, default: _, when, plainName, ifPresent, ...shown } = opt;
  const out = { ...shown, restart: isRestartKey(opt.path), set: raw != null };
  if (choices) out.choices = choicesOf(opt, data, entry);
  const hide = hides(opt, data, masked);
  if (hide && !opt.personal) out.secret = true;
  const warn = warnOf(opt.path, out);
  if (warn) { out.confirm = true; out.warn = warn; }
  if (!opt.personal && raw != null && misshapen(opt, raw)) out.odd = true;   // a block where a value belongs: under `other`
  if (hide) { out.set = isSet(raw); return out; }
  out.default = defaultOf(opt, data);
  if (raw == null) {
    const from = fallback?.find((p) => at(data, p) != null);
    out.value = from ? at(masked, from) : out.default;
    if (from) out.inherited = from;
  } else if (!out.odd) out.value = raw;
  return out;
}

// ── named maps ──
const isEntry = (list, name, v) => isMap(v) && !list.reserved.includes(name);
// The entries of a list whose map (or, `seq`, YAML list) is at `base`: [[name or index, entry]].
function entriesAt(list, base, data) {
  const map = at(data, base);
  if (list.seq) return Array.isArray(map) ? map.flatMap((v, i) => (isMap(v) ? [[i, v]] : [])) : [];
  const names = list.names?.(data);
  return Object.entries(isMap(map) ? map : {}).filter(([name, v]) => isEntry(list, name, v) && (!names || names.includes(name)));
}
const kidBase = (kid, entryPath) => (kid.path ? [...entryPath, ...kid.path.split('.')] : entryPath);
const enginesOf = (list, entry) => Object.entries(entry).filter(([name, v]) => isMap(v) && !list.engines.refs.includes(name));
const fieldAt = (field, base) => ({ ...field, path: [...base, ...field.path.split('.')] });
const fieldsOf = (fields, base, data, masked, entry, name) => (fields ?? []).filter((f) => !f.when || f.when(entry, name))
  .map((f) => view(fieldAt(f, base), data, masked, entry));

function listView(list, base, data, masked, id = list.id) {
  return {
    id, group: list.group, path: base, title: list.title, add: !!(list.engines || list.add) && !list.names,
    items: entriesAt(list, base, data).map(([name, entry]) => {
      const path = [...base, name];
      const called = list.seq ? [name + 1, list.label && at(masked, [...path, list.label])].filter(Boolean).join(' · ') : name;
      const item = { name: called, path, change: !!(list.engines || list.add) && !list.names, options: fieldsOf(list.fields, path, data, masked, entry, name), lists: [] };
      if (list.engines) {
        item.lists.push({
          id: `${id}/engines`, path, title: list.engines.title, add: true, types: Object.keys(list.engines.types),
          items: enginesOf(list, entry).map(([engine, v]) => ({ name: engine, path: [...path, engine], change: true, type: String(v.type ?? ''), lists: [], options: fieldsOf(own(list.engines.types, v.type), [...path, engine], data, masked, v, engine) })),
        });
      }
      for (const kid of list.kids ?? []) {
        const inner = listView(kid, kidBase(kid, path), data, masked, `${id}/${kid.id}`);
        if (inner.items.length || inner.add) item.lists.push(inner);
      }
      return item;
    }),
  };
}
const listsOf = (data, masked) => LISTS.map((list) => ({ list, shown: listView(list, list.path, data, masked) }))
  .filter(({ list, shown }) => !list.ifPresent || shown.items.length).map(({ shown }) => shown);
const optionsOf = (data, masked) => OPTIONS.map((o) => view(o, data, masked)).filter((o, i) => o.set || !OPTIONS[i].ifPresent);

// The field a path names in a list (or in a list inside one of its entries), and the entry it sits in.
function fieldIn(list, base, path, data) {
  if (path.length <= base.length + 1 || !base.every((k, i) => path[i] === k)) return null;
  const found = entriesAt(list, base, data).find(([n]) => n === path[base.length]);
  if (!found) return null;
  const [name, entry] = found, here = [...base, name], rest = path.slice(here.length);
  const field = list.fields.find((f) => isDeepStrictEqual(f.path.split('.'), rest) && (!f.when || f.when(entry, name)));
  if (field) return { opt: fieldAt(field, here), entry };
  const engine = list.engines && own(entry, rest[0]);
  if (isMap(engine) && !list.engines.refs.includes(rest[0])) {
    const f = own(list.engines.types, engine.type)?.find((x) => isDeepStrictEqual(x.path.split('.'), rest.slice(1)));
    if (f) return { opt: fieldAt(f, [...here, rest[0]]), entry: engine };
  }
  for (const kid of list.kids ?? []) {
    const inner = fieldIn(kid, kidBase(kid, here), path, data);
    if (inner) return inner;
  }
  return null;
}
const isPath = (path) => Array.isArray(path) && path.length > 0 && path.every((k) => (typeof k === 'string' && k) || (Number.isInteger(k) && k >= 0));
// The catalogued option a path names, and the entry it sits in. A dotted string: a fixed one.
function optionAt(path, data) {
  if (typeof path === 'string') return { opt: OPTIONS.find((o) => o.path === path) };
  if (!isPath(path)) return {};
  const fixed = OPTIONS.find((o) => isDeepStrictEqual(o.path.split('.'), path));
  if (fixed) return { opt: fixed };
  for (const list of LISTS) {
    const found = fieldIn(list, list.path, path, data);
    if (found) return found;
  }
  return {};
}

// ── what the file holds that no option or field covers ──
const keyOf = (path) => JSON.stringify(path);
// The paths with a control already (`done`) and those to look inside (`inside`).
function coveredBy(options, lists) {
  const done = new Set(), inside = new Set();
  const within = (path) => { for (let n = 0; n <= path.length; n++) inside.add(keyOf(path.slice(0, n))); };
  const option = (o) => {
    if (o.odd) return;
    const path = segmentsOf(o.path);
    done.add(keyOf(path));
    within(path.slice(0, -1));
  };
  const list = (l) => {
    within(l.path);
    for (const item of l.items) {
      within(item.path);
      item.options.forEach(option);
      if (item.type != null) done.add(keyOf([...item.path, 'type']));
      item.lists.forEach(list);
    }
  };
  options.forEach(option);
  lists.forEach(list);
  return { done, inside };
}
const LABELS = ['name', 'id', 'bot', 'node', 'account', 'url'];
const itemName = (masked, i) => {
  const key = isMap(masked) ? LABELS.find((k) => typeof masked[k] === 'string' && !isHidden(masked[k])) : null;
  return key ? `${i + 1} · ${masked[key]}` : String(i + 1);
};
// `data` with `masked` beside it (the same shape, hidden values as markers) → the tree of nodes with a control each.
function otherOf(data, masked, options, lists) {
  const { done, inside } = coveredBy(options, lists);
  const chatboxes = chatboxNames(data);
  const node = (path, key, type, more) => ({ path, key, type, label: { en: key, es: key }, help: { en: '', es: '' }, other: true, ...more });
  function leaf(path, key, type, value, hidden) {
    const out = node(path, key, type, { set: value != null, restart: isRestartKey(path) || chatboxes.includes(path[0]) });
    if (hidden) Object.assign(out, { secret: true, set: isSet(value) }); else out.value = value;
    if (typeof value === 'string' && value.includes('\n')) out.multiline = true;
    const warn = warnOf(path, out);
    if (warn) Object.assign(out, { confirm: true, warn });
    const last = path.findLastIndex((k) => typeof k === 'number');
    if (last >= 0) out.item = textHash(JSON.stringify(at(masked, path.slice(0, last + 1)) ?? null));
    return out;
  }
  const branch = (path, key, type, kids, whole) => (kids.length || whole ? node(path, key, type, { kids }) : null);
  function walk(path, key, value, shown) {
    const k = keyOf(path);
    if (done.has(k)) return null;
    const whole = !inside.has(k);
    if (isMap(value)) {
      const keys = Object.keys(value);
      if (!keys.length) return whole ? leaf(path, key, 'pairs', value, false) : null;
      // a key that is hidden, or looks like a secret: none of the map is shown
      if (!isMap(shown) || !keys.every((x) => Object.hasOwn(shown, x) && !secretShaped(x))) return node(path, key, 'byhand', {});
      return branch(path, key, 'map', keys.map((x) => walk([...path, x], x, value[x], shown[x])).filter(Boolean), whole);
    }
    if (Array.isArray(value)) {
      if (!Array.isArray(shown) || shown.length !== value.length) return node(path, key, 'byhand', {});
      const hidden = shown.filter((x) => isHidden(x)).length;
      if (whole && value.every((x) => isScalar(x) && (typeof x !== 'number' || Math.abs(x) <= Number.MAX_SAFE_INTEGER)) && (!hidden || hidden === value.length)) {
        return leaf(path, key, 'list', value, hidden > 0);
      }
      return branch(path, key, 'items', value.map((x, i) => walk([...path, i], itemName(shown[i], i), x, shown[i])).filter(Boolean), whole);
    }
    if (value == null) return leaf(path, key, 'nothing', null, false);
    const type = { boolean: 'switch', number: 'number', string: 'text' }[typeof value];
    if (!type || (type === 'number' && !(Math.abs(value) <= Number.MAX_SAFE_INTEGER))) return node(path, key, 'byhand', {});
    return leaf(path, key, type, value, isHidden(shown));
  }
  if (!isMap(data)) return [];
  return Object.keys(data).map((k, i) => (secretShaped(k) || !Object.hasOwn(masked, k) ? node(['…', i], '…', 'byhand', {}) : walk([k], k, data[k], masked[k]))).filter(Boolean);
}
const nodeAt = (nodes, path) => {
  for (const n of nodes) {
    if (isDeepStrictEqual(n.path, path)) return n;
    const inner = n.kids && nodeAt(n.kids, path);
    if (inner) return inner;
  }
  return null;
};
// What was typed into a node of `other` → the value to write, or a refusal. The type in the file is kept.
function typedFor(node, raw, v) {
  // a value where there is none yet: read as YAML would read it bare
  const word = (x) => {
    if (typeof x !== 'string') return x;
    const t = x.trim();
    return t === 'true' || t === 'false' ? t === 'true' : asNumber(t) ?? x;
  };
  const no = (what) => refuse(400, `${node.path.join('.')} takes ${what}`);
  switch (node.type) {
    case 'switch': if (typeof v === 'boolean') return v; throw no('true or false');
    case 'number': if (typeof v === 'number' && Number.isFinite(v)) return v; throw no('a number');
    case 'text': if (typeof v === 'string') return v; throw no('a text');
    case 'list': if (Array.isArray(v) && v.every(isScalar)) return likeList(raw, v); throw no('a list');
    case 'nothing': if (isScalar(v) && v !== '') return word(v); throw no('a value');
    case 'pairs':
      if (isMap(v) && Object.entries(v).every(([k, x]) => k.trim() && (x === null || isScalar(x)))) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === '' ? null : word(x)]));
      throw no('lines of name: value');
    default: throw no('a change in the file itself');
  }
}

// A name a new or renamed entry may take: a plain one, so the file reads it back as that text; `ids`: any one line.
const NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
// Every map an entry may be added to, renamed or removed in: { base, list, engine: true for a profile's engines }.
function containers(data) {
  const out = [];
  const walk = (list, base) => {
    if ((list.engines || list.add) && !list.names) out.push({ base, list, engine: false });
    for (const [name] of entriesAt(list, base, data)) {
      const path = [...base, name];
      if (list.engines) out.push({ base: path, list, engine: true });
      for (const kid of list.kids ?? []) walk(kid, kidBase(kid, path));
    }
  };
  for (const list of LISTS) walk(list, list.path);
  return out;
}
function container(path, data) {
  const found = containers(data).find((c) => isDeepStrictEqual(c.base, path));
  if (!found) throw refuse(400, 'nothing is added, renamed or removed here');
  return found;
}
function freeName(name, { list, engine }, path, data) {
  const ids = !engine && list.ids;
  const ok = typeof name === 'string' && (ids ? name.trim() === name && /^[^\r\n]{1,200}$/.test(name) : NAME_RE.test(name) && !/^(true|false|null)$/i.test(name));
  if (!ok || name === '__proto__') throw refuse(400, ids ? 'an id: one line' : 'a name: a letter, then letters, digits, _ . -');
  if ((engine ? list.fields.map((f) => f.path) : list.reserved).includes(name)) throw refuse(400, `${name} is a setting, not a name`);
  if (own(at(data, path), name) !== undefined) throw refuse(409, `there is a ${name} already`);
}

// The new text of an add, rename or removal, and the data it must parse to.
function entryEdit(method, body, text, data) {
  if (method === 'POST') {
    const where = container(body.list, data), { list, engine } = where;
    freeName(body.name, where, body.list, data);
    if (engine && !Object.hasOwn(list.engines.types, body.type)) throw refuse(400, `type: ${Object.keys(list.engines.types).join(', ')}`);
    const path = [...body.list, body.name];
    const seed = engine ? ['type', body.type] : list.engines ? ['fallback_order', []] : list.seed;
    const [to, value] = seed ? [[...path, seed[0]], seed[1]] : [path, {}];
    return { path, what: `add ${path.join('.')}`, next: configTextWith(text, to, value), expected: changed(data, to, value, false) };
  }
  if (body.confirm !== true) throw refuse(400, 'send confirm: true');
  const path = Array.isArray(body.path) ? body.path : [];
  const where = container(path.slice(0, -1), data), { list, engine } = where;
  const base = path.slice(0, -1), name = path.at(-1);
  const found = at(data, path);
  if (!isMap(found) || (engine ? list.engines.refs : list.reserved).includes(name)) throw refuse(409, 'no such entry now');
  // who names it: the profile's order lists (an engine), use_config (a profile), whatever the list says
  const refs = engine
    ? list.engines.refs.flatMap((r) => { const v = at(data, [...base, r]); return Array.isArray(v) ? v.flatMap((x, i) => (x === name ? [[...base, r, i]] : [])) : v === name ? [[...base, r]] : []; })
    : list.selected && at(data, [...base, list.selected]) === name ? [[...base, list.selected]] : list.referrers?.(data, name) ?? [];
  const expected = structuredClone(data);
  const parent = base.reduce((o, k) => o[k], expected);
  if (method === 'DELETE') {
    if (refs.length) throw refuse(409, `${name} is still named in ${refs.map((r) => r.filter((k) => typeof k === 'string').join('.')).join(', ')}: take it out there first`);
    delete parent[name];
    return { path, what: `remove ${path.join('.')}`, next: configTextWithout(text, path), expected };
  }
  freeName(body.name, where, base, data);
  parent[body.name] = parent[name];
  delete parent[name];
  let next = spliceYamlKey(text, base, { from: name, to: body.name });
  for (const ref of refs) {
    next = spliceYamlScalar(next, ref, { expect: name, to: body.name });
    ref.slice(0, -1).reduce((o, k) => o[k], expected)[ref.at(-1)] = body.name;
  }
  return { path, what: `rename ${path.join('.')} → ${body.name}`, next, expected };
}

// `data` with the option's path set (or removed), and without the maps that removal left empty: what the new text must parse to.
function changed(data, path, value, unset) {
  const out = structuredClone(data ?? {});
  const keys = [...segmentsOf(path)], leaf = keys.pop();
  let o = out;
  for (const k of keys) {
    if (o[k] == null) { if (unset) return out; o[k] = {}; }
    if (!isMap(o[k]) && !Array.isArray(o[k])) throw refuse(409, `${segmentsOf(path).join('.')}: the file has something else there; edit it by hand`);
    o = o[k];
  }
  if (unset) delete o[leaf]; else o[leaf] = value;
  return out;
}
function withoutEmpty(data, path) {
  const out = structuredClone(data ?? {});
  const keys = segmentsOf(path).slice(0, -1);
  for (let n = keys.length; n > 0; n--) {
    const parent = keys.slice(0, n - 1).reduce((o, k) => o?.[k], out), k = keys[n - 1];
    if (parent && k in parent && (parent[k] == null || (isMap(parent[k]) && !Object.keys(parent[k]).length))) delete parent[k];
  }
  return out;
}

const KEEP = 10;
const backupsOf = async (file) => (await readdir(dirname(file))).filter((f) => f.startsWith(`${basename(file)}.bak-app-`)).sort();
// → the backup's path. Those a pending text edit would go back to are never pruned.
async function backup(file, now, keep = []) {
  let to;
  for (let n = 0; ; n++) {
    to = `${file}.bak-app-${stamp(new Date(now()))}${n ? `-${n}` : ''}`;
    try { await copyFile(file, to, constants.COPYFILE_EXCL); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  for (const old of (await backupsOf(file)).slice(0, -KEEP)) {
    const path = join(dirname(file), old);
    if (!keep.includes(path)) await unlink(path).catch(() => {});
  }
  return to;
}
const VERSION = /^\d{8}T\d{6}(-\d+)?$/;   // a backup's id: its stamp, never a path
const listed = (file, names) => names.map((f) => f.slice(`${basename(file)}.bak-app-`.length)).filter((id) => VERSION.test(id)).reverse()
  .map((id) => ({ id, at: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}:${id.slice(13, 15)}` }));

// ── the whole text ──
const BOM = '\uFEFF';
const plain = (text) => text.replace(BOM, '').replace(/\r\n/g, '\n');
// The page's text (LF, from a textarea) in the file's own line ends.
const asFile = (text, current) => {
  const lf = plain(text);
  return (current.startsWith(BOM) ? BOM : '') + (current.includes('\r\n') ? lf.replace(/\n/g, '\r\n') : lf);
};
// The line of the deepest part of `path` the document holds.
function lineOf(doc, text, path) {
  for (let n = path.length; n > 0; n--) {
    const node = doc.getIn(path.slice(0, n), true);
    if (node?.range) return lineAt(text, node.range[0]);
  }
  return 1;
}
// conversations.yaml: the shape the spine reads and writes back. A file that parses but lacks it reads as an empty
// registry, or fails every later write.
function assertConversations(text) {
  const doc = parseText(text), data = doc.toJS();
  const no = (why, path) => { throw refusedText(why, lineOf(doc, text, path)); };
  if (!isMap(data) || !isMap(data.contacts)) no('the file needs a `contacts:` block', ['contacts']);
  for (const [surface, bucket] of Object.entries(data.contacts)) {
    const at = ['contacts', surface];
    if (sanitizeSlug(surface) !== surface) no(`"${surface}" cannot name a surface: it is used as a folder name`, at);
    if (bucket == null) continue;
    if (!isMap(bucket)) no(`${surface}: a block of chats`, at);
    for (const [chat, entry] of Object.entries(bucket)) {
      const here = [...at, chat];
      if (!isMap(entry)) no('a chat entry is a block of settings', here);
      if ('aliasOf' in entry) { if (typeof entry.aliasOf !== 'string' || !entry.aliasOf) no('aliasOf: the id of another chat', [...here, 'aliasOf']); continue; }
      const folder = String(entry.conversation_path ?? entry.slug ?? '').split(/[\\/]/).filter(Boolean).at(-1);
      if (!folder || !sanitizeSlug(folder)) no('a chat entry needs its conversation_path', here);
      if (entry.agents != null && !isMap(entry.agents)) no('agents: a block, one per being', [...here, 'agents']);
    }
  }
  try { serializeState(parseState(text)); } catch { throw refusedText('the node could not write this file back'); }
}

export function createAppConfig({
  path,                                   // config.yaml
  running = () => null,                   // () → the config the spine runs (boot's), for what still waits for a restart
  check = () => {},                       // boot's assertConfig: throws on a config the node would not boot with
  audit = async () => {},                 // (device, dottedPath) → the command audit line; never a value
  conversationsPath = null,               // conversations.yaml, for the advanced page
  writeState = null,                      // the spine's conversation-state writer: a text save takes its turn with it (mutateState)
  edits = null,                           // config-return.mjs: marks a text save until a start with it is healthy
  now = Date.now,
  log = () => {},
} = {}) {
  const load = async () => {
    const file = await realpath(path).catch((e) => { if (e.code === 'ENOENT') return path; throw e; });
    const text = await readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
    const doc = YAML.parseDocument(text);
    // the parser's own message quotes the file's lines, secrets included: not passed on
    if (doc.errors.length) throw refuse(409, 'config.yaml does not parse; fix it on the node');
    return { file, text, data: doc.toJS() ?? {}, masked: hiddenData(plain(text)) };
  };
  const state = (data) => {
    const run = running();
    return { pending: run ? restartKeysChanged(run, data) : [], auto_restart: data.auto_restart_on_config_change === true };
  };

  const answer = ({ data, masked }) => {
    const options = optionsOf(data, masked), lists = listsOf(data, masked);
    return { node: data.node_name ?? null, groups: GROUPS, options, lists, other: otherOf(data, masked, options, lists), ...state(data) };
  };
  const read = async () => answer(await load());
  const parsed = (text) => { const doc = YAML.parseDocument(text); return { data: doc.toJS() ?? {}, masked: hiddenData(plain(text)) }; };

  // The new text in place of the old: parsed back to exactly what was meant, bootable, the old one kept.
  async function commit({ file, text, data }, { next, expected, removed = null, label }) {
    const doc = YAML.parseDocument(next);
    const got = doc.errors.length ? null : doc.toJS() ?? {};
    const same = (x) => (removed ? withoutEmpty(x, removed) : x);
    if (!got || !isDeepStrictEqual(same(got), same(expected))) throw refuse(409, `${label} cannot be changed safely from here; edit config.yaml by hand`);
    let broken = null;
    try { check(got); } catch (e) { broken = e; }
    if (broken) {
      let already = false;
      try { check(data); } catch { already = true; }
      if (!already) throw refuse(400, broken.message);
    }
    if (next === text) return { got, written: false };
    const tmp = `${file}.tmp-app`;
    let undo = null;
    try {
      await writeFile(tmp, next, 'utf8');
      const kept = text ? await backup(file, now, edits?.marked()) : null;
      // A change that waits for a restart is marked as a text save is: a node that does not start with it goes back.
      const waits = !!kept && restartKeysChanged(data, got).length > 0;
      if (waits) undo = edits?.saving('config', { backup: kept, hash: textHash(next), proven: !state(data).pending.length }) ?? null;
      if (await readFile(file, 'utf8').catch(() => '') !== text) throw refuse(409, 'config.yaml changed while saving; try again');
      await replaceFile(tmp, file);
      undo = null;
      if (!waits) edits?.followed('config', textHash(text), textHash(next));
    } finally {
      undo?.();
      await unlink(tmp).catch(() => {});
    }
    return { got, written: true };
  }
  const record = async (device, verb, what) => {
    log(`config: ${verb}${what} by ${device}`);
    await Promise.resolve(audit(device, what)).catch((e) => log(`config: audit — ${e?.message ?? e}`));
  };

  const afterWrite = (got) => { const after = state(got); return { ...after, applies: after.pending.length ? 'restart' : 'now' }; };
  const sent = (body) => {
    const unset = body.unset === true;
    if (unset === ('value' in body)) throw refuse(400, 'send value, or unset: true');
    if (!('was' in body)) throw refuse(400, 'send was: what the option held when it was read');
    return unset;
  };
  async function applyOther(loaded, node, body, device) {
    const { text, data } = loaded, label = node.path.join('.');
    if (sent(body)) throw refuse(400, `${label} is removed in the file itself`);
    const raw = at(data, node.path);
    const value = typedFor(node, raw, body.value);
    if (body.item !== node.item || !isDeepStrictEqual(node.secret ? node.set : raw ?? null, body.was)) throw refuse(409, `${label} changed on the node since it was read`);
    const { got, written } = await commit(loaded, { next: configTextWith(text, node.path, value), expected: changed(data, node.path, value, false), label });
    if (written) await record(device, 'set ', label);
    const { other } = answer(parsed(written ? await readFile(loaded.file, 'utf8') : text));
    return { option: nodeAt(other, node.path), other, ...afterWrite(got) };
  }

  async function apply(body, device) {
    const loaded = await load();
    const { text, data, masked } = loaded;
    if (isPath(body?.path)) {
      const node = nodeAt(answer(loaded).other, body.path);
      if (node) return applyOther(loaded, node, body, device);
    }
    const { opt, entry } = optionAt(body?.path, data);
    if (!opt) throw refuse(400, 'unknown option');
    const label = segmentsOf(opt.path).join('.');
    if (opt.readonly) throw refuse(400, `${label} is changed by hand, not from here`);
    const unset = sent(body);
    const why = unset ? null : problem(opt, body.value, data, entry);
    if (why) throw refuse(400, `${label} takes ${why}`);
    if (!isDeepStrictEqual(seen(opt, data, masked), body.was)) throw refuse(409, `${label} changed on the node since it was read`);
    const value = unset ? undefined : likeHeld(opt, at(data, opt.path), body.value);

    const { got, written } = await commit(loaded, {
      next: unset ? configTextWithout(text, opt.path) : configTextWith(text, opt.path, value),
      expected: changed(data, opt.path, value, unset),
      removed: unset ? opt.path : null,
      label,
    });
    if (written) await record(device, unset ? 'unset ' : 'set ', label);
    const now_ = parsed(written ? await readFile(loaded.file, 'utf8') : text);
    return { option: view(opt, now_.data, now_.masked, optionAt(body.path, now_.data).entry), ...afterWrite(got) };
  }

  async function change(method, body, device) {
    const loaded = await load();
    let edit;
    try { edit = entryEdit(method, body ?? {}, loaded.text, loaded.data); }
    catch (e) { throw e instanceof YamlSpliceRefusal ? refuse(409, 'not changed safely from here; edit config.yaml by hand') : e; }
    await commit(loaded, { next: edit.next, expected: edit.expected, removed: method === 'DELETE' ? edit.path : null, label: edit.path.join('.') });
    await record(device, '', edit.what);
    return answer(await load());
  }

  // ── the whole text of a file, by its fixed name ──
  const FILES = { config: path, conversations: conversationsPath };
  async function textOf(name) {
    if (!Object.hasOwn(FILES, name) || !FILES[name]) throw refuse(404, 'no such file');
    const file = await realpath(FILES[name]).catch((e) => { if (e.code === 'ENOENT') return FILES[name]; throw e; });
    const text = await readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
    return { name, file, text, hash: textHash(text) };
  }
  // The text as it may leave the node; one that does not parse cannot be masked, so none of it leaves.
  function shown(name, text) {
    try { return { text: maskText(plain(text), name).text }; }
    catch (e) { if (!e?.refused) throw e; return { text: null, broken: { error: e.message, line: e.line } }; }
  }
  const pendingOf = (name, text) => {
    if (name !== 'config') return {};
    try { return state(parseText(plain(text)).toJS() ?? {}); } catch { return {}; }
  };
  async function file(name, version = null) {
    const at = await textOf(name);
    const names = await backupsOf(at.file);
    if (version != null) {
      const found = VERSION.test(version) && names.includes(`${basename(at.file)}.bak-app-${version}`);
      if (!found) throw refuse(404, 'no such version');
      return { name, version, ...shown(name, await readFile(`${at.file}.bak-app-${version}`, 'utf8')) };
    }
    return { name, ...shown(name, at.text), hash: at.hash, backups: listed(at.file, names), ...pendingOf(name, at.text), returned: edits?.returned(name) ?? null };
  }
  const changedSince = (name, at) => Object.assign(refuse(409, 'the file changed on the node since it was read'), { more: { ...shown(name, at.text), hash: at.hash } });

  function assertText(name, text) {
    const lf = plain(text);
    if (name !== 'config') return assertConversations(lf);
    const doc = parseText(lf), data = doc.toJS() ?? {};
    try { check(data); } catch (e) {
      const agent = /agent "([^"]+)"/.exec(e.message)?.[1];
      const key = agent ? ['agents', agent] : /node_name/.test(e.message) ? ['node_name'] : /language/.test(e.message) ? ['language'] : ['agents'];
      throw refusedText(e.message, lineOf(doc, lf, key));
    }
  }
  // `next` in place of `at.text`: checked, the old kept, marked for the start, refused if the file moved meanwhile.
  async function put(name, at, next, device, verb) {
    assertText(name, next);
    if (next === at.text) return { ...(await file(name)), unchanged: true };
    const tmp = `${at.file}.tmp-app`;
    let undo = null;
    try {
      await writeFile(tmp, next, 'utf8');
      // The file before this save is good unless it still holds changes no start has run.
      const proven = name !== 'config' || !(state(YAML.parseDocument(at.text).toJS() ?? {}).pending.length);
      const kept = at.text ? await backup(at.file, now, edits?.marked()) : null;
      if (kept) undo = edits?.saving(name, { backup: kept, hash: textHash(next), proven }) ?? null;
      if (await readFile(at.file, 'utf8').catch(() => '') !== at.text) throw changedSince(name, await textOf(name));
      await replaceFile(tmp, at.file);
      undo = null;
    } finally {
      undo?.();
      await unlink(tmp).catch(() => {});
    }
    statCache.forget(at.file);
    await record(device, '', `${name}.yaml ${verb}`);
    return file(name);
  }
  // A write of conversations.yaml holds the spine's own turn at it, so neither is lost.
  const ownTurn = (name, work) => inTurn(() => (name === 'conversations' && writeState ? mutateState(writeState, work) : work()));
  function save(body, device) {
    const name = body?.name;
    return ownTurn(name, async () => {
      const at = await textOf(name);
      if (typeof body.text !== 'string' || typeof body.hash !== 'string') throw refuse(400, 'send name, text and the hash it was read with');
      if (body.hash !== at.hash) throw changedSince(name, at);
      const current = plain(at.text);
      const { text, items } = unmaskText(plain(body.text), current, name);
      try { return await put(name, at, asFile(text, at.text), device, 'saved'); }
      catch (e) { if (e?.refused) e.message = scrub(e.message, items); throw e; }
    });
  }
  function restore(body, device) {
    const name = body?.name;
    return ownTurn(name, async () => {
      const at = await textOf(name);
      if (typeof body.hash !== 'string' || !VERSION.test(body.id ?? '')) throw refuse(400, 'send name, id and hash');
      if (body.hash !== at.hash) throw changedSince(name, at);
      const old = await readFile(`${at.file}.bak-app-${body.id}`, 'utf8').catch((e) => { if (e.code === 'ENOENT') throw refuse(404, 'no such version'); throw e; });
      return put(name, at, old, device, `restored to ${body.id}`);
    });
  }

  let queue = Promise.resolve();   // one write at a time
  const inTurn = (work) => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };
  return { read, write: (body, device) => inTurn(() => apply(body, device)), entry: (method, body, device) => inTurn(() => change(method, body, device)), file, save, restore };
}
