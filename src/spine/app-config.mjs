// app-config.mjs — GET/PUT /app/config: config.yaml read and changed one option of config/config-catalog.mjs at a time.
// A secret or personal value never leaves the node ("set" or not). A write is refused when the file no longer holds what
// the client saw (`was`); the new text is checked, the old file kept as <file>.bak-app-<stamp> (the last KEEP), then renamed into place.
import { readFile, writeFile, rename, copyFile, realpath, readdir, unlink, constants } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as YAML from 'yaml';
import { OPTIONS, GROUPS } from '../../config/config-catalog.mjs';
import { configTextWith, configTextWithout } from '../tools/config-io.mjs';
import { languagePack } from '../tools/template.mjs';
import { parseSize, parseDuration } from '../tools/compact-being.mjs';
import { parseIdleTtl } from './brainpool.mjs';
import { resolveTimeZone, parseFrequency } from './heartbeat-loader.mjs';
import { isRestartKey, restartKeysChanged } from './config-swap.mjs';

const refuse = (status, error) => Object.assign(new Error(error), { status, refused: true });
const isMap = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const at = (data, path) => path.split('.').reduce((o, k) => (isMap(o) ? o[k] : undefined), data);
const hidden = (opt) => !!(opt.secret || opt.personal);
const isSet = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length);
// The file's value of an option; a switch written as a word (on, no) as the boolean it means.
const WORDS = { on: true, yes: true, true: true, off: false, no: false, false: false };
const held = (opt, data) => { const v = at(data, opt.path); return opt.type === 'switch' && typeof v === 'string' ? WORDS[v.trim().toLowerCase()] ?? v : v; };
// What the client is shown of it, and sends back as `was`.
const seen = (opt, data) => (hidden(opt) ? isSet(at(data, opt.path)) : held(opt, data) ?? null);

const choicesOf = (opt, data) => (typeof opt.choices === 'function' ? opt.choices(data) : opt.choices);

// The reason `v` is no value of this option, or null. Never repeats the value: it may be a secret.
function problem(opt, v, data) {
  switch (opt.type) {
    case 'switch': return typeof v === 'boolean' ? null : 'true or false';
    case 'choice': { const c = choicesOf(opt, data); return c.includes(v) ? null : `one of: ${c.join(', ') || '(none defined)'}`; }
    case 'number':
      if (opt.word && v === opt.word) return null;
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'a number';
      if (opt.int && !Number.isInteger(v)) return 'a whole number';
      if (opt.min != null && v < opt.min) return `${opt.min} or more`;
      return opt.max != null && v > opt.max ? `${opt.max} or less` : null;
    case 'text': return typeof v === 'string' && (opt.multiline || !/[\r\n]/.test(v)) ? null : opt.multiline ? 'a text' : 'one line of text';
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
  if (!opt.path.startsWith('system_messages.')) return opt.default;
  try { return languagePack(data.language ?? 'en_US')[opt.path.slice('system_messages.'.length)] ?? opt.default; } catch { return opt.default; }
}

// A value this option cannot show: a block where a value belongs, a list of blocks, a map of maps.
const misshapen = (opt, raw) => (opt.type === 'switch' ? typeof raw !== 'boolean'
  : opt.type === 'pairs' ? !isMap(raw) || Object.values(raw).some((x) => x && typeof x === 'object')
    : isMap(raw) || (Array.isArray(raw) && raw.some((x) => x && typeof x === 'object')));

function view(opt, data) {
  const raw = held(opt, data);
  const { fallback, choices, default: _, ...shown } = opt;
  const out = { ...shown, restart: isRestartKey(opt.path), set: hidden(opt) ? isSet(raw) : raw != null };
  if (choices) out.choices = choicesOf(opt, data);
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

// `data` with the option's path set (or removed), and without the maps that removal left empty: what the new text must parse to.
function changed(data, path, value, unset) {
  const out = structuredClone(data ?? {});
  const keys = path.split('.'), leaf = keys.pop();
  let o = out;
  for (const k of keys) {
    if (o[k] == null) { if (unset) return out; o[k] = {}; }
    if (!isMap(o[k])) throw refuse(409, `${path}: the file has something else there; edit it by hand`);
    o = o[k];
  }
  if (unset) delete o[leaf]; else o[leaf] = value;
  return out;
}
function withoutEmpty(data, path) {
  const out = structuredClone(data ?? {});
  const keys = path.split('.').slice(0, -1);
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

  async function read() {
    const { data } = await load();
    return { node: data.node_name ?? null, groups: GROUPS, options: OPTIONS.map((o) => view(o, data)), ...state(data) };
  }

  async function apply(body, device) {
    const opt = OPTIONS.find((o) => o.path === body?.path);
    if (!opt) throw refuse(400, 'unknown option');
    if (opt.readonly) throw refuse(400, `${opt.path} is changed by hand, not from here`);
    const unset = body.unset === true;
    if (unset === ('value' in body)) throw refuse(400, 'send value, or unset: true');
    if (!('was' in body)) throw refuse(400, 'send was: what the option held when it was read');
    const { file, text, data } = await load();
    const why = unset ? null : problem(opt, body.value, data);
    if (why) throw refuse(400, `${opt.path} takes ${why}`);
    if (!isDeepStrictEqual(seen(opt, data), body.was)) throw refuse(409, `${opt.path} changed on the node since it was read`);

    const next = unset ? configTextWithout(text, opt.path) : configTextWith(text, opt.path, body.value);
    const doc = YAML.parseDocument(next);
    const expected = changed(data, opt.path, body.value, unset);
    const got = doc.errors.length ? null : doc.toJS() ?? {};
    if (!got || !isDeepStrictEqual(unset ? withoutEmpty(got, opt.path) : got, unset ? withoutEmpty(expected, opt.path) : expected)) {
      throw refuse(409, `${opt.path} cannot be changed safely from here; edit config.yaml by hand`);
    }
    let broken = null;
    try { check(got); } catch (e) { broken = e; }
    if (broken) {
      let already = false;
      try { check(data); } catch { already = true; }
      if (!already) throw refuse(400, broken.message);
    }
    if (next !== text) {
      const tmp = `${file}.tmp-app`;
      try {
        await writeFile(tmp, next, 'utf8');
        if (text) await backup(file, now);
        if (await readFile(file, 'utf8').catch(() => '') !== text) throw refuse(409, 'config.yaml changed while saving; try again');
        await replace(tmp, file);
      } finally { await unlink(tmp).catch(() => {}); }
      log(`config: ${unset ? 'unset' : 'set'} ${opt.path} by ${device}`);
      await Promise.resolve(audit(device, opt.path)).catch((e) => log(`config: audit — ${e?.message ?? e}`));
    }
    const after = state(got);
    return { option: view(opt, got), ...after, applies: after.pending.length ? 'restart' : 'now' };
  }

  let queue = Promise.resolve();   // one write at a time
  const write = (body, device) => {
    const done = queue.then(() => apply(body, device));
    queue = done.catch(() => {});
    return done;
  };
  return { read, write };
}
