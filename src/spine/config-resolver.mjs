// config-resolver.mjs — resolves each entity's config from three rungs, nearest wins:
//   config/config.yaml (node) < config/conversations.yaml (registry entry) < config/rooms.yaml (that room's row)
// Any key may appear at any rung: the split between files is filing, not schema.
//
// Merge rules:
//   heartbeats: union, every rung contributes. Within one entity the room row overrides the registry entry by name, and the
//               entity's own heartbeats/ files never override either.
//   the rest:   nearest rung wins, deep-merged per leaf; a list is replaced whole.
// `source` mirrors the config's shape, each leaf naming the profile-relative file it came from.
//
// This is the only walk over entity folders: a second one anywhere is a bug. Consumers read memory (configFor); the
// *.readonly.yaml dumps in the profile root are for the operator's eyes and control nothing. Nothing here is fatal: a missing
// or malformed input is logged and degrades to the rung above.

import { writeFile as fsWriteFile, mkdir as fsMkdir, readdir as fsReaddir, readFile as fsReadFile } from 'node:fs/promises';
import { join, dirname, relative, sep } from 'node:path';
import * as YAML from 'yaml';
import { EGPT_HOME } from '../egpt-home.mjs';
import { CONTACT_BOOKKEEPING_KEYS, residentsOf, defaultBeingOf, folderChatIds, getContact, isForkEntry } from '../conversations-state.mjs';
import { HEARTBEATS_DIR, splitNodeSuffix, isSyncArtifact } from '../room-core.mjs';

// Named as they appear in `source:`.
export const NODE_FILE = 'config/config.yaml';
export const REGISTRY_FILE = 'config/conversations.yaml';

// Blocks that union instead of overriding, so an entity declaring its own can't delete the node's.
export const UNION_KEYS = new Set(['heartbeats']);

export function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/** An entity config.yaml's text → its doc; {} when absent, empty, malformed or not a map. */
export function parseEntityConfig(yamlText) {
  if (!yamlText || !String(yamlText).trim()) return {};
  let doc;
  try { doc = YAML.parse(yamlText); } catch { return {}; }
  return isPlainObject(doc) ? doc : {};
}

/**
 * A being's own beats: `<dir>/heartbeats/<name>.yaml`, one entry per file → `{ <name>: { body, file } }`. A file that does not
 * parse is skipped and logged. `<name>.<node>.yaml`, with <node> in `known`, runs only where it is in `own`, and wins over
 * `<name>.yaml` there.
 */
export async function readHeartbeatFiles(dir, { onLog = () => {}, io = {}, own = new Set(), known = new Set() } = {}) {
  const readdir = io.readdir ?? fsReaddir;
  const readFile = io.readFile ?? fsReadFile;
  const folder = join(dir, HEARTBEATS_DIR);
  let names;
  try { names = await readdir(folder); }
  catch (e) { if (e?.code !== 'ENOENT') onLog(`${folder}: ${e?.message ?? e}`); return {}; }
  const out = {};
  for (const f of names.sort()) {
    const m = /^(.+)\.yaml$/.exec(f);
    if (!m || isSyncArtifact(f)) continue;
    const { base, node } = splitNodeSuffix(m[1], known);
    if (node ? !own.has(node.toLowerCase()) : out[base]) continue;
    try { out[base] = { body: YAML.parse(await readFile(join(folder, f), 'utf8')), file: f }; }
    catch (e) { onLog(`${join(folder, f)}: unreadable — skipped (${e?.message ?? e})`); }
  }
  return out;
}

/** A provenance tree shaped like `value`, every leaf the file `src` was read from. */
export function mirrorSource(value, src) {
  if (!isPlainObject(value)) return src;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = mirrorSource(v, src);
  return out;
}

/**
 * Layer `doc` over {config, source}: plain maps merge deep, anything else replaces whole. `top` skips the union blocks
 * (nested keys of the same name are ordinary). Copy-on-write: untouched subtrees stay shared with the rung below.
 */
export function layerInto(config, source, doc, src, top = false) {
  if (!isPlainObject(doc)) return;
  for (const [k, v] of Object.entries(doc)) {
    if (top && UNION_KEYS.has(k)) continue;
    if (isPlainObject(v) && isPlainObject(config[k])) {
      source[k] = isPlainObject(source[k]) ? { ...source[k] } : mirrorSource(config[k], source[k]);
      config[k] = { ...config[k] };
      layerInto(config[k], source[k], v, src);
    } else {
      config[k] = v;
      source[k] = mirrorSource(v, src);
    }
  }
}

// Profile-relative, forward slashes.
function _rel(egptHome, abs) {
  const r = relative(egptHome, abs);
  return r ? r.split(sep).join('/') : abs;
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig                               the node rung (boot's config.yaml)
 * @param {() => Promise<object>} deps.loadRegistry                   conversations.yaml state ({contacts:{surface:{jid:entry}}})
 * @param {() => Promise<Array<{dir:string, ns:string}>>} deps.listEntityDirs  conversation + room folders
 * @param {(dir:string) => Promise<object>} deps.readEntityConfig     a folder's WHOLE config.yaml doc ({} when absent/malformed)
 * @param {(dir:string, o:{onLog:Function}) => Promise<object>} [deps.readEntityBeats]  a folder's heartbeats/ files, `{ <name>: { body, file } }` (boot: readHeartbeatFiles; default none)
 * @param {string} [deps.egptHome]
 * @param {{writeFile?:Function, mkdir?:Function}} [deps.io]
 * @param {(m:string) => void} [deps.onLog]
 */
export function createConfigResolver({
  getConfig = () => ({}),
  loadRegistry = async () => ({}),
  listEntityDirs = async () => [],
  readEntityConfig = async () => ({}),
  readEntityBeats = async () => ({}),
  stamp = null,  // () => Promise<string>: stat fingerprint of every file the walk reads; null = always walk
  egptHome = EGPT_HOME,
  io = {},
  onLog = () => {},
} = {}) {
  const writeFile = io.writeFile ?? fsWriteFile;
  const mkdir = io.mkdir ?? fsMkdir;

  const paths = {
    config: join(egptHome, 'config.readonly.yaml'),
    conversations: join(egptHome, 'conversations.readonly.yaml'),
    heartbeats: join(egptHome, 'heartbeats.readonly.yaml'),
  };

  let _set = null;  // what consumers read
  let _seen = null;  // { cfg, stamp } the last walk read
  let _tick = 0;  // orders walks and rereads
  const _fresh = new Map();  // dir → { at, entity }: a reread, held until a walk begun after it has read the folder

  // The whole node doc, plus the base entities layer over (the same minus the union blocks, so they can't leak in as overrides).
  function _node() {
    const doc = getConfig() ?? {};
    const config = {}, source = {};
    layerInto(config, source, doc, NODE_FILE);
    const baseConfig = {}, baseSource = {};
    layerInto(baseConfig, baseSource, doc, NODE_FILE, true);
    return { config, source, baseConfig, baseSource };
  }

  // A registry entry or rooms.yaml row also holds bookkeeping and per-being state; only the rest is configuration. Without this
  // filter a row's per-being `agents:` would layer over the node's agent registry.
  function _registryConfig(entry) {
    if (!isPlainObject(entry)) return {};
    const residents = new Set(residentsOf(entry));
    const out = {};
    for (const [k, v] of Object.entries(entry)) {
      if (CONTACT_BOOKKEEPING_KEYS.has(k) || residents.has(k)) continue;
      out[k] = v;
    }
    return out;
  }

  // `<surface>/<slug>` → entry.
  function _indexRegistry(state) {
    const index = new Map();
    for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
      for (const entry of Object.values(bucket ?? {})) {
        if (!entry || entry.aliasOf || !entry.slug) continue;
        const ns = `${surface}/${entry.slug}`;
        if (!isForkEntry(entry) || !index.has(ns)) index.set(ns, entry);  // a fork shares its parent's folder, which is the parent's
      }
    }
    return index;
  }
  // A folder no slug names (renamed underneath, e.g. by sync): the entry of the chat its transcript names, unless that entry's
  // own folder is walked too, so its beats never register twice.
  function _entryByChatId(state, ns, dir, walked) {
    const surface = ns.slice(0, ns.indexOf('/'));
    const { own, others } = folderChatIds(dir);
    const entry = [own, ...others].map((id) => id && getContact(state, surface, id)?.entry).find(Boolean);
    return entry?.slug && !walked.has(`${surface}/${entry.slug}`) ? entry : undefined;
  }

  /** Scan every rung into memory. Never throws. */
  async function collect() {
    const began = ++_tick;
    const seen = { cfg: getConfig(), stamp: stamp ? await stamp() : null };  // taken before the reads: a change during the walk shows next time
    const node = _node();

    let registryState = {};
    try { registryState = (await loadRegistry()) ?? {}; }
    catch (e) { onLog(`registry: ${e?.message ?? e}`); }
    const index = _indexRegistry(registryState);

    let dirs = [];
    try { dirs = (await listEntityDirs()) ?? []; }
    catch (e) { onLog(`listEntityDirs: ${e?.message ?? e}`); }

    const entities = new Map();
    const ctx = { node, registryState, index, walked: new Set(dirs.map((d) => d.ns)) };
    for (const d of dirs) entities.set(d.dir, await _entity(d, ctx));
    for (const [dir, e] of _fresh) { if (e.at > began) entities.set(dir, e.entity); else _fresh.delete(dir); }  // a reread that landed during this walk is newer than what the walk read

    _set = { node, entities };
    _seen = seen;
    return _set;
  }

  // One entity's rungs resolved, plus its beats.
  async function _entity({ dir, ns }, { node, registryState, index, walked }) {
      let folder = {};
      try { folder = (await readEntityConfig(dir, ns)) ?? {}; }
      catch (e) { onLog(`${ns}: ${e?.message ?? e}`); folder = {}; }
      if (!isPlainObject(folder)) folder = {};
      folder = _registryConfig(folder);

      const entry = index.get(ns) ?? _entryByChatId(registryState, ns, dir, walked);
      const entryRung = _registryConfig(entry);
      const folderFile = 'config/rooms.yaml';

      const config = { ...node.baseConfig };
      const source = { ...node.baseSource };
      const touched = [];
      for (const [rung, file] of [[entryRung, REGISTRY_FILE], [folder, folderFile]]) {
        for (const k of Object.keys(rung)) if (!UNION_KEYS.has(k) && !touched.includes(k)) touched.push(k);
        layerInto(config, source, rung, file, true);
      }

      // Union block: the registry entry first, so a same-named room entry wins. The node's beats contribute separately.
      const heartbeats = {}, heartbeatSource = {};
      // A conversation whose agent says `heartbeats: false` gets no beats from any of these sources.
      const owner = defaultBeingOf(entry);
      const beatsOff = !!owner && node.config.agents?.[owner]?.heartbeats === false;
      for (const [rung, file] of beatsOff ? [] : [[entryRung, REGISTRY_FILE], [folder, folderFile]]) {
        for (const [name, raw] of Object.entries(isPlainObject(rung.heartbeats) ? rung.heartbeats : {})) {
          heartbeats[name] = raw;
          heartbeatSource[name] = file;
        }
      }

      // The entity's heartbeats/ files are the one contributor a being can write (the sandbox account has Modify there). So a
      // file never takes a name declared above, and every name it adds is in `beingWritten`, which the loader runs boxed or not
      // at all. Names are `<ns>:<name>` like any other, so a beat moved into a file cannot fire twice in a day.
      const beingWritten = new Set();
      let files = {};
      try { files = beatsOff ? {} : ((await readEntityBeats(dir, { onLog })) ?? {}); }
      catch (e) { onLog(`${ns}: ${e?.message ?? e}`); }
      for (const [name, { body: raw, file: f }] of Object.entries(files)) {
        const file = _rel(egptHome, join(dir, HEARTBEATS_DIR, f));
        if (Object.hasOwn(heartbeats, name)) { onLog(`${ns}:${name}: ${file} ignored — ${heartbeatSource[name]} declares that beat, and a file a being can write never overrides the operator's`); continue; }
        heartbeats[name] = raw;
        heartbeatSource[name] = file;
        beingWritten.add(name);
      }

      return {
        ns, dir,
        kind: ns.startsWith('room/') ? 'room' : 'conversation',
        config, source, touched, heartbeats, heartbeatSource, beingWritten,
      };
  }

  /** Re-read one folder's entity now, without a walk. */
  async function reread(dir) {
    if (!_set) return;
    let ns = _set.entities.get(dir)?.ns;
    try { ns ??= (await listEntityDirs()).find((d) => d.dir === dir)?.ns; } catch (e) { onLog(`listEntityDirs: ${e?.message ?? e}`); }
    if (!ns) return;
    const at = ++_tick;
    let registryState = {};
    try { registryState = (await loadRegistry()) ?? {}; } catch (e) { onLog(`registry: ${e?.message ?? e}`); }
    const walked = new Set([..._set.entities.values()].map((e) => e.ns));
    const entity = await _entity({ dir, ns }, { node: _node(), registryState, index: _indexRegistry(registryState), walked });
    _fresh.set(dir, { at, entity });
    _set.entities.set(dir, entity);
  }

  /** Would a walk now read anything the last one did not? */
  async function changed() {
    if (!stamp || !_seen) return true;
    return getConfig() !== _seen.cfg || (await stamp()) !== _seen.stamp;
  }

  /** The entity record for a folder, or null if the last walk lacked it. */
  function entityFor(dir) { return _set?.entities.get(dir) ?? null; }

  /** An unknown dir (born since the last walk) resolves to the node rung alone. */
  function configFor(dir) {
    const e = entityFor(dir);
    if (e) return e.config;
    return (_set?.node ?? _node()).baseConfig;
  }

  function sourceFor(dir) {
    const e = entityFor(dir);
    if (e) return e.source;
    return (_set?.node ?? _node()).baseSource;
  }

  /** null before the first collect. */
  function snapshot() { return _set; }

  async function _write(path, text) {
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, 'utf8');
    } catch (e) { onLog(`readonly write ${path}: ${e?.message ?? e}`); }
  }

  // Only the keys the entity's own rungs supplied; the node rung is dumped once.
  function _entityRow(e) {
    const config = {}, source = {};
    for (const k of e.touched) { config[k] = e.config[k]; source[k] = e.source[k]; }
    const row = { kind: e.kind, dir: e.dir, config };
    if (e.touched.length) row.source = source;
    if (Object.keys(e.heartbeats).length) row.heartbeats = Object.keys(e.heartbeats);
    return row;
  }

  /** The loader writes the heartbeats dump. */
  async function writeReadonly() {
    const set = _set ?? (await collect());
    await _write(paths.config,
      '# config.readonly.yaml — spine-written. DO NOT EDIT.\n' +
      '# The NODE rung of the config resolver, as loaded into memory. Edit config/config.yaml —\n' +
      '# the change takes effect automatically on the next inbound message (or at boot/restart).\n' +
      '# This file is purely informational: deleting or editing it does nothing special, and it\n' +
      '# is regenerated on every boot + refresh, overwriting.\n\n' +
      YAML.stringify({ source: NODE_FILE, config: set.node.config }, { lineWidth: 0 }));

    const entities = {};
    for (const e of set.entities.values()) entities[e.ns] = _entityRow(e);
    await _write(paths.conversations,
      '# conversations.readonly.yaml — spine-written. DO NOT EDIT.\n' +
      '# Every conversation + room the spine walked, and the values ITS OWN rungs supplied:\n' +
      '#   config/conversations.yaml (the entry)  <  config/rooms.yaml (a room)   — nearest wins.\n' +
      '# `source:` names the file each value was read from. Keys resolved purely from the\n' +
      '# node rung are NOT repeated here — they are in config.readonly.yaml. A change takes\n' +
      '# effect automatically on the next inbound message (or at boot/restart); this file is\n' +
      '# purely informational, regenerated then — deleting or editing it does nothing special.\n\n' +
      YAML.stringify({ entities }, { lineWidth: 0 }));
  }

  return { collect, reread, changed, configFor, sourceFor, entityFor, snapshot, writeReadonly, paths };
}
