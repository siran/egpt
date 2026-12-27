// app-config.mjs — GET/PUT /app/config: config.yaml read and changed one option of config/config-catalog.mjs at a time,
// those of named maps (LISTS) included; /app/config/entries adds, renames and removes an engine or a profile.
// A secret or personal value never leaves the node ("set" or not). A write is refused when the file no longer holds what
// the client saw (`was`); the new text is checked, the old file kept as <file>.bak-app-<stamp> (the last KEEP), then renamed into place.
import { readFile, writeFile, rename, copyFile, realpath, readdir, unlink, constants } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as YAML from 'yaml';
import { OPTIONS, GROUPS, LISTS } from '../../config/config-catalog.mjs';
import { configTextWith, configTextWithout, spliceYamlKey, spliceYamlScalar, YamlSpliceRefusal } from '../tools/config-io.mjs';
import { languagePack } from '../tools/template.mjs';
import { parseSize, parseDuration } from '../tools/compact-being.mjs';
import { parseIdleTtl } from './brainpool.mjs';
import { resolveTimeZone, parseFrequency } from './heartbeat-loader.mjs';
import { isRestartKey, restartKeysChanged } from './config-swap.mjs';

const refuse = (status, error) => Object.assign(new Error(error), { status, refused: true });
const isMap = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// An option's path: dotted in the catalogue's fixed ones, segments in a named entry's (a name may hold a dot).
const segmentsOf = (path) => (Array.isArray(path) ? path : path.split('.'));
const own = (o, k) => (isMap(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const at = (data, path) => segmentsOf(path).reduce(own, data);
const hidden = (opt) => !!(opt.secret || opt.personal);
const isSet = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length);
// The file's value of an option; a switch written as a word (on, no) as the boolean it means.
const WORDS = { on: true, yes: true, true: true, off: false, no: false, false: false };
const held = (opt, data) => { const v = at(data, opt.path); return opt.type === 'switch' && typeof v === 'string' ? WORDS[v.trim().toLowerCase()] ?? v : v; };
// What the client is shown of it, and sends back as `was`.
const seen = (opt, data) => (hidden(opt) ? isSet(at(data, opt.path)) : held(opt, data) ?? null);

const choicesOf = (opt, data, entry) => (typeof opt.choices === 'function' ? opt.choices(data, entry) : opt.choices);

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
    case 'list': return v === opt.word && opt.word ? null : Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()) ? null : `a list of texts${opt.word ? `, or "${opt.word}"` : ''}`;
    case 'size': return parseSize(v, 1e9, { zero: opt.zero }) != null ? null : 'a share (0.2 or "20%") or tokens ("400k")';
    case 'duration': return parseDuration(v) != null ? null : 'a time such as "2m" or "3h"';
    case 'frequency': return v === 0 || parseFrequency(v) != null ? null : 'a time such as "30m", or 0';
    case 'pairs': return isMap(v) && Object.entries(v).every(([k, x]) => k.trim() && ((opt.nullable && x === null) || (typeof x === 'string' && x.trim()))) ? null : 'lines of name: value';
    case 'ttl': return parseIdleTtl(v) != null ? null : 'a time such as "30m", 0 or -1';
    case 'timezone': { let bad = typeof v !== 'string' || !v.trim(); if (!bad) resolveTimeZone(v, { onLog: () => { bad = true; } }); return bad ? 'a time zone such as Europe/Madrid' : null; }
    default: return 'edit it in config.yaml';
  }
}

function defaultOf(opt, data) {
  if (Array.isArray(opt.path) || !opt.path.startsWith('system_messages.')) return opt.default;
  try { return languagePack(data.language ?? 'en_US')[opt.path.slice('system_messages.'.length)] ?? opt.default; } catch { return opt.default; }
}

// A value this option cannot show: a block where a value belongs, a list of blocks, a map of maps.
const misshapen = (opt, raw) => (opt.type === 'switch' ? typeof raw !== 'boolean'
  : opt.type === 'pairs' ? !isMap(raw) || Object.values(raw).some((x) => x && typeof x === 'object')
    : isMap(raw) || (Array.isArray(raw) && raw.some((x) => x && typeof x === 'object')));

function view(opt, data, entry) {
  const raw = held(opt, data);
  const { fallback, choices, default: _, when, plainName, ...shown } = opt;
  const out = { ...shown, restart: isRestartKey(opt.path), set: hidden(opt) ? isSet(raw) : raw != null };
  if (choices) out.choices = choicesOf(opt, data, entry);
  if (hidden(opt)) return out;
  out.default = defaultOf(opt, data);
  if (raw == null) {
    const from = fallback?.find((p) => at(data, p) != null);
    out.value = from ? at(data, from) : out.default;
    if (from) out.inherited = from;
  } else if (misshapen(opt, raw)) out.odd = true;   // a block where a value belongs: by hand
  else out.value = raw;
  return out;
}

// ── named maps ──
const isEntry = (list, name, v) => isMap(v) && !list.reserved.includes(name);
const entriesOf = (list, data) => Object.entries(at(data, list.path) ?? {}).filter(([name, v]) => isEntry(list, name, v));
const enginesOf = (list, entry) => Object.entries(entry).filter(([name, v]) => isMap(v) && !list.engines.refs.includes(name));
const fieldAt = (field, base) => ({ ...field, path: [...base, ...field.path.split('.')] });
const fieldsOf = (fields, base, data, entry, name) => (fields ?? []).filter((f) => !f.when || f.when(entry, name)).map((f) => view(fieldAt(f, base), data, entry));

function listsOf(data) {
  return LISTS.map((list) => ({
    id: list.id, group: list.group, path: list.path, title: list.title, add: !!list.engines,
    items: entriesOf(list, data).map(([name, entry]) => {
      const path = [...list.path, name];
      const item = { name, path, change: !!list.engines, options: fieldsOf(list.fields, path, data, entry, name), lists: [] };
      if (list.engines) {
        item.lists = [{
          id: `${list.id}/engines`, path, title: list.engines.title, add: true, types: Object.keys(list.engines.types),
          items: enginesOf(list, entry).map(([engine, v]) => ({ name: engine, path: [...path, engine], change: true, type: String(v.type ?? ''), lists: [], options: fieldsOf(own(list.engines.types, v.type), [...path, engine], data, v, engine) })),
        }];
      }
      return item;
    }),
  }));
}

// The catalogued option a path names, and the entry it sits in. A dotted string: a fixed one.
function optionAt(path, data) {
  if (typeof path === 'string') return { opt: OPTIONS.find((o) => o.path === path) };
  if (!Array.isArray(path) || !path.every((k) => typeof k === 'string' && k)) return {};
  const fixed = OPTIONS.find((o) => isDeepStrictEqual(o.path.split('.'), path));
  if (fixed) return { opt: fixed };
  for (const list of LISTS) {
    if (!isDeepStrictEqual(path.slice(0, list.path.length), list.path)) continue;
    const base = path.slice(0, list.path.length + 1), name = base.at(-1), entry = at(data, base);
    if (!isEntry(list, name, entry)) continue;
    const field = list.fields.find((f) => isDeepStrictEqual(f.path.split('.'), path.slice(base.length)) && (!f.when || f.when(entry, name)));
    if (field) return { opt: fieldAt(field, base), entry };
    const inner = [...base, path[base.length]], engine = list.engines && at(data, inner);
    if (!isMap(engine) || list.engines.refs.includes(inner.at(-1))) continue;
    const f = own(list.engines.types, engine.type)?.find((x) => isDeepStrictEqual(x.path.split('.'), path.slice(inner.length)));
    if (f) return { opt: fieldAt(f, inner), entry: engine };
  }
  return {};
}

// A name a new or renamed entry may take: a plain one, so the file reads it back as that text.
const NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
// The list an engine or a profile sits in, from its container's path: { list, engine: true for an engine }.
function container(path, data) {
  for (const list of LISTS) {
    if (!list.engines || !isDeepStrictEqual(path?.slice?.(0, list.path.length), list.path)) continue;
    if (path.length === list.path.length) return { list, engine: false };
    if (path.length === list.path.length + 1 && isEntry(list, path.at(-1), at(data, path))) return { list, engine: true };
  }
  throw refuse(400, 'only engines and profiles are added, renamed or removed here');
}
function freeName(name, { list, engine }, path, data) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || /^(true|false|null)$/i.test(name)) throw refuse(400, 'a name: a letter, then letters, digits, _ . -');
  if ((engine ? list.fields.map((f) => f.path) : list.reserved).includes(name)) throw refuse(400, `${name} is a setting, not a name`);
  if (own(at(data, path), name) !== undefined) throw refuse(409, `there is a ${name} already`);
}

// The new text of an add, rename or removal, and the data it must parse to.
function entryEdit(method, body, text, data) {
  if (method === 'POST') {
    const where = container(body.list, data);
    freeName(body.name, where, body.list, data);
    const types = where.list.engines.types;
    if (where.engine && !Object.hasOwn(types, body.type)) throw refuse(400, `type: ${Object.keys(types).join(', ')}`);
    const path = [...body.list, body.name], [key, value] = where.engine ? ['type', body.type] : ['fallback_order', []];
    return { path, what: `add ${path.join('.')}`, next: configTextWith(text, [...path, key], value), expected: changed(data, [...path, key], value, false) };
  }
  if (body.confirm !== true) throw refuse(400, 'send confirm: true');
  const path = Array.isArray(body.path) ? body.path : [];
  const where = container(path.slice(0, -1), data), { list, engine } = where;
  const base = path.slice(0, -1), name = path.at(-1);
  const found = at(data, path);
  if (!isMap(found) || (engine ? list.engines.refs : list.reserved).includes(name)) throw refuse(409, 'no such entry now');
  // who names it: the profile's order lists (an engine), use_config (a profile)
  const refs = engine
    ? list.engines.refs.flatMap((r) => { const v = at(data, [...base, r]); return Array.isArray(v) ? v.flatMap((x, i) => (x === name ? [[...base, r, i]] : [])) : v === name ? [[...base, r]] : []; })
    : at(data, [...base, list.selected]) === name ? [[...base, list.selected]] : [];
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
    if (!isMap(o[k])) throw refuse(409, `${segmentsOf(path).join('.')}: the file has something else there; edit it by hand`);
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

const two = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}T${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;

const KEEP = 10;
async function backup(file, now) {
  for (let n = 0; ; n++) {
    try { await copyFile(file, `${file}.bak-app-${stamp(new Date(now()))}${n ? `-${n}` : ''}`, constants.COPYFILE_EXCL); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const mine = (await readdir(dirname(file))).filter((f) => f.startsWith(`${basename(file)}.bak-app-`)).sort();
  for (const old of mine.slice(0, -KEEP)) await unlink(join(dirname(file), old)).catch(() => {});
}
// Windows refuses a rename while a reader has the target open: a few short tries.
async function replace(from, to) {
  for (let n = 0; ; n++) {
    try { return await rename(from, to); }
    catch (e) { if (n >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; await new Promise((r) => setTimeout(r, 40)); }
  }
}

export function createAppConfig({
  path,                                   // config.yaml
  running = () => null,                   // () → the config the spine runs (boot's), for what still waits for a restart
  check = () => {},                       // boot's assertConfig: throws on a config the node would not boot with
  audit = async () => {},                 // (device, dottedPath) → the command audit line; never a value
  now = Date.now,
  log = () => {},
} = {}) {
  const load = async () => {
    const file = await realpath(path).catch((e) => { if (e.code === 'ENOENT') return path; throw e; });
    const text = await readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
    const doc = YAML.parseDocument(text);
    // the parser's own message quotes the file's lines, secrets included: not passed on
    if (doc.errors.length) throw refuse(409, 'config.yaml does not parse; fix it on the node');
    return { file, text, data: doc.toJS() ?? {} };
  };
  const state = (data) => {
    const run = running();
    return { pending: run ? restartKeysChanged(run, data) : [], auto_restart: data.auto_restart_on_config_change === true };
  };

  const answer = (data) => ({ node: data.node_name ?? null, groups: GROUPS, options: OPTIONS.map((o) => view(o, data)), lists: listsOf(data), ...state(data) });
  const read = async () => answer((await load()).data);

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
    try {
      await writeFile(tmp, next, 'utf8');
      if (text) await backup(file, now);
      if (await readFile(file, 'utf8').catch(() => '') !== text) throw refuse(409, 'config.yaml changed while saving; try again');
      await replace(tmp, file);
    } finally { await unlink(tmp).catch(() => {}); }
    return { got, written: true };
  }
  const record = async (device, verb, what) => {
    log(`config: ${verb}${what} by ${device}`);
    await Promise.resolve(audit(device, what)).catch((e) => log(`config: audit — ${e?.message ?? e}`));
  };

  async function apply(body, device) {
    const loaded = await load();
    const { text, data } = loaded;
    const { opt, entry } = optionAt(body?.path, data);
    if (!opt) throw refuse(400, 'unknown option');
    const label = segmentsOf(opt.path).join('.');
    if (opt.readonly) throw refuse(400, `${label} is changed by hand, not from here`);
    const unset = body.unset === true;
    if (unset === ('value' in body)) throw refuse(400, 'send value, or unset: true');
    if (!('was' in body)) throw refuse(400, 'send was: what the option held when it was read');
    const why = unset ? null : problem(opt, body.value, data, entry);
    if (why) throw refuse(400, `${label} takes ${why}`);
    if (!isDeepStrictEqual(seen(opt, data), body.was)) throw refuse(409, `${label} changed on the node since it was read`);

    const { got, written } = await commit(loaded, {
      next: unset ? configTextWithout(text, opt.path) : configTextWith(text, opt.path, body.value),
      expected: changed(data, opt.path, body.value, unset),
      removed: unset ? opt.path : null,
      label,
    });
    if (written) await record(device, unset ? 'unset ' : 'set ', label);
    const after = state(got);
    return { option: view(opt, got, optionAt(body.path, got).entry), ...after, applies: after.pending.length ? 'restart' : 'now' };
  }

  async function change(method, body, device) {
    const loaded = await load();
    let edit;
    try { edit = entryEdit(method, body ?? {}, loaded.text, loaded.data); }
    catch (e) { throw e instanceof YamlSpliceRefusal ? refuse(409, 'not changed safely from here; edit config.yaml by hand') : e; }
    const { got } = await commit(loaded, { next: edit.next, expected: edit.expected, removed: method === 'DELETE' ? edit.path : null, label: edit.path.join('.') });
    await record(device, '', edit.what);
    return answer(got);
  }

  let queue = Promise.resolve();   // one write at a time
  const inTurn = (work) => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };
  return { read, write: (body, device) => inTurn(() => apply(body, device)), entry: (method, body, device) => inTurn(() => change(method, body, device)) };
}
