// config-resolver.mjs — ONE NAMESPACE, THREE RUNGS, nearest the room wins
// (operator ruling 2026-07-26).
//
//   config/config.yaml            the node rung (defaults for every entity)
//     < config/conversations.yaml   the REGISTRY rung (that conversation's entry)
//       < config/rooms.yaml         the ROOM rung (that room's `<surface>/<slug>` row)
//
// Operator: *"the configuration in a rooms/<room name>, or conversations/<slug> is more
// specific than a general conversations or config file"* and *"yaml keys in
// conversations.yaml are orthogonal from config.yaml; we only separate into two files for
// logical convenience."* So ANY key may appear at ANY rung — the split between the two top
// files is FILING, not schema. That is what makes the entity folder file a RUNG of one
// resolver rather than a second home for the same setting.
//
// THE SHAPE OF THE WORK (operator: *"scan configuration files, load them into memory, dump
// memory contents to readonly.file"*): collect() scans, the resolved set lives in MEMORY,
// and writeReadonly() dumps it. Consumers read MEMORY (configFor), never the dump — the
// dump is for the operator's eyes.
//
// THIS MODULE OWNS THE WALK. It used to live inside heartbeat-loader.collect(), which
// enumerated the node config + every conversation folder + every room folder for its own
// `heartbeats:` block while three OTHER readers (warm, transcription, members) each opened
// `<entity>/config.yaml` lazily and none of them layered over the node config. There is one
// walk now and the loader consumes its output; a second walk anywhere is a bug.
//
// ── COMBINING IS NOT UNIFORM ────────────────────────────────────────────────
// A generic "entity beats node" resolver silently breaks heartbeats, so the rules are per
// BLOCK and each one is test-locked in tests/spine-config-resolver.test.mjs:
//   heartbeats:  UNION    — every rung CONTRIBUTES entries; the node's block does not lose
//                           to a conversation's. (Within ONE entity, a same-named entry at
//                           the folder rung still overrides the registry rung's.) The entity's
//                           own <dir>/heartbeats/<name>.yaml files contribute LAST and never
//                           override — see readHeartbeatFiles.
//   everything else: OVERRIDE, nearest rung wins — DEEP-merged per leaf, so a folder that
//                           pins `transcription_service.posts_back` does not delete the
//                           node's `use_config` and engine profiles. A list is one value,
//                           replaced whole.
//   members:     entity-only in practice — no node or registry rung declares it, so the
//                           generic OVERRIDE resolves it to the folder's roster verbatim.
//
// ── PROVENANCE ─────────────────────────────────────────────────────────────
// Operator: *"a nice addition to the readonly.yaml files is to specify from where the
// overriding chunk was read (the relative path to file)"*. `source` is a tree with the SAME
// SHAPE as the resolved config whose leaves are profile-relative file paths — at the same
// granularity as the merge, so a block assembled from two rungs names both.
//
// ── THE THREE AGGREGATES ───────────────────────────────────────────────────
// At the PROFILE ROOT, not state/ (operator: *"state/ hides too much"*):
//   ~/.egpt/config.readonly.yaml         the node rung as loaded
//   ~/.egpt/conversations.readonly.yaml  every entity + what ITS OWN rungs supplied
//   ~/.egpt/heartbeats.readonly.yaml     the resolved heartbeat set (written by the loader,
//                                        which owns the row shape; the path is ours)
// conversations.readonly.yaml deliberately shows only the keys the registry/entity rungs
// TOUCH: the node rung is already dumped once in config.readonly.yaml, and repeating a
// whole config.yaml under each of forty conversations is a wall, not a report.
//
// CONFIG REFRESH ON MESSAGE ARRIVAL (2026-08): config changes are picked up automatically on
// the next inbound message — spine.mjs's handleFast calls the injected refreshConfig before
// dispatching, which re-runs collect() when changed() says a file it reads moved (see boot.mjs
// configInputsStamp) — or at boot/restart. No file deletion,
// no periodic timer, no manual action needed. These three files are PURE diagnostic output;
// they carry zero control role.
//
// Nothing here is fatal: a missing dir, an unreadable registry, a malformed entity config —
// all log and degrade to the rung above.

import { writeFile as fsWriteFile, mkdir as fsMkdir, readdir as fsReaddir, readFile as fsReadFile } from 'node:fs/promises';
import { join, dirname, relative, sep } from 'node:path';
import * as YAML from 'yaml';
import { EGPT_HOME } from '../egpt-home.mjs';
import { CONTACT_BOOKKEEPING_KEYS, residentsOf, defaultBeingOf, folderChatIds, getContact, isForkEntry } from '../conversations-state.mjs';
import { HEARTBEATS_DIR, splitNodeSuffix, isSyncArtifact } from '../room-core.mjs';

// The two top rungs, named the way they are written into `source:` — profile-relative.
export const NODE_FILE = 'config/config.yaml';
export const REGISTRY_FILE = 'config/conversations.yaml';

// Blocks that UNION instead of overriding. Collected per rung-owner and never layered, so
// an entity declaring its own can't delete the node's.
export const UNION_KEYS = new Set(['heartbeats']);

export function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/**
 * An entity config.yaml's text → its whole doc, tolerantly ({} when absent / empty /
 * malformed / not a map). ONE parse for every block, replacing the per-block text parsers
 * (a heartbeats one, a warm one, a transcription one) that each re-read the same file.
 */
export function parseEntityConfig(yamlText) {
  if (!yamlText || !String(yamlText).trim()) return {};
  let doc;
  try { doc = YAML.parse(yamlText); } catch { return {}; }
  return isPlainObject(doc) ? doc : {};
}

/**
 * THE BEING'S OWN BEATS (operator 2026-09-25: "please add the possibility for beings to write their
 * own heartbeat … maybe a heartbeats/ with the different yaml files") — `<dir>/heartbeats/*.yaml`
 * → `{ <name>: <body> }`: one file per beat, the name is the filename minus `.yaml`, the body ONE
 * heartbeat entry as the loader parses it. No folder → no beats; other files are ignored; a file
 * that does not parse is skipped and logged. Boot wires this as the resolver's `readEntityBeats`.
 * NODE-DIRECTED (operator 2026-12-12): `<name>.<node>.yaml`, <node> one of `known`, runs only where
 * it is one of `own`, and wins over a legacy `<name>.yaml` there; no node suffix runs as before.
 * → `{ <name>: { body, file } }`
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
 * Layer one rung's `doc` over the accumulating {config, source}. Plain maps merge DEEP
 * (nearest rung wins per leaf); anything else replaces whole. `top` skips the UNION blocks,
 * which are collected separately — nested keys of the same name are ordinary keys.
 * Copy-on-write: untouched subtrees stay shared with the rung below.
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

// A profile-relative, forward-slashed path — what `source:` shows for an entity file.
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
  stamp = null,   // () => Promise<string>: a stat fingerprint of every file the walk reads (boot); null = always walk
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

  let _set = null;   // the in-memory resolved set — what consumers read
  let _seen = null;  // { cfg, stamp } the last walk read
  let _tick = 0;     // orders walks and rereads
  const _fresh = new Map();   // dir -> { at, entity }: a reread, until a walk that began after it has read the folder

  // The node rung, resolved on its own: the whole doc (heartbeats included — the node's
  // block is one of the UNION's contributors) plus the base every entity layers over
  // (the same doc MINUS the union blocks, so they can't leak in as an override).
  function _node() {
    const doc = getConfig() ?? {};
    const config = {}, source = {};
    layerInto(config, source, doc, NODE_FILE);
    const baseConfig = {}, baseSource = {};
    layerInto(baseConfig, baseSource, doc, NODE_FILE, true);
    return { config, source, baseConfig, baseSource };
  }

  // A registry entry is a MIXED bag: the registry's own bookkeeping (slug/pushedName/
  // pointers), the resident beings' blocks, and — as the middle rung — configuration. Only
  // the last is contributed. Both exclusions come from conversations-state, which owns that
  // vocabulary; nothing is re-spelled here.
  //
  // The ROOM rung is now the SAME mixed bag (operator 2026-08-26): a room's per-being
  // state lives in its config/rooms.yaml row as `agents: { <being>: … }`, so this filter
  // runs over that rung too. Without it the room's per-being CONTAINER would layer over
  // the node rung's `agents:` — the unrelated agent REGISTRY — which is exactly the
  // namespace collision CONTACT_BOOKKEEPING_KEYS was written to prevent.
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

  // slug-keyed index of the registry, per surface: `<surface>/<slug>` → entry. The entity
  // walk hands back that exact ns for a conversation folder, so the join is a lookup.
  function _indexRegistry(state) {
    const index = new Map();
    for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
      for (const entry of Object.values(bucket ?? {})) {
        if (!entry || entry.aliasOf || !entry.slug) continue;
        const ns = `${surface}/${entry.slug}`;
        if (!isForkEntry(entry) || !index.has(ns)) index.set(ns, entry);   // a split shares its parent's folder, which is the parent's
      }
    }
    return index;
  }
  // A folder no entry's slug names (renamed underneath, e.g. by sync): the entry of the chat its transcript names, unless
  // that entry's own folder is walked too (one entity per entry: its beats never register twice).
  function _entryByChatId(state, ns, dir, walked) {
    const surface = ns.slice(0, ns.indexOf('/'));
    const { own, others } = folderChatIds(dir);
    const entry = [own, ...others].map((id) => id && getContact(state, surface, id)?.entry).find(Boolean);
    return entry?.slug && !walked.has(`${surface}/${entry.slug}`) ? entry : undefined;
  }

  /** Scan every rung and load the resolved set into memory. Never throws. */
  async function collect() {
    const began = ++_tick;
    const seen = { cfg: getConfig(), stamp: stamp ? await stamp() : null };   // taken BEFORE the reads: a change during the walk shows next time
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
    for (const [dir, e] of _fresh) { if (e.at > began) entities.set(dir, e.entity); else _fresh.delete(dir); }   // a reread that landed during this walk is newer than what the walk read

    _set = { node, entities };
    _seen = seen;
    return _set;
  }

  // ONE entity's rungs, resolved: the registry entry < its rooms.yaml row, + its beats.
  async function _entity({ dir, ns }, { node, registryState, index, walked }) {
      let folder = {};
      try { folder = (await readEntityConfig(dir, ns)) ?? {}; }
      catch (e) { onLog(`${ns}: ${e?.message ?? e}`); folder = {}; }
      if (!isPlainObject(folder)) folder = {};
      folder = _registryConfig(folder);   // the room rung carries per-being state now — see _registryConfig

      const entry = index.get(ns) ?? _entryByChatId(registryState, ns, dir, walked);
      const entryRung = _registryConfig(entry);
      // The room rung's provenance is the shared registry file now, not a
      // per-room config.yaml (operator 2026-08-24).
      const folderFile = 'config/rooms.yaml';

      const config = { ...node.baseConfig };
      const source = { ...node.baseSource };
      const touched = [];
      for (const [rung, file] of [[entryRung, REGISTRY_FILE], [folder, folderFile]]) {
        for (const k of Object.keys(rung)) if (!UNION_KEYS.has(k) && !touched.includes(k)) touched.push(k);
        layerInto(config, source, rung, file, true);
      }

      // UNION block: the entity's own contribution, registry rung first so a same-named
      // folder entry wins WITHIN this entity. The node's block is a separate contributor
      // and is never merged in here.
      const heartbeats = {}, heartbeatSource = {};
      // NO BEATS where the conversation's own agent says `heartbeats: false` (operator 2026-10-15):
      // neither the rungs nor the folder's heartbeats/ files are read.
      const owner = defaultBeingOf(entry);
      const beatsOff = !!owner && node.config.agents?.[owner]?.heartbeats === false;
      for (const [rung, file] of beatsOff ? [] : [[entryRung, REGISTRY_FILE], [folder, folderFile]]) {
        for (const [name, raw] of Object.entries(isPlainObject(rung.heartbeats) ? rung.heartbeats : {})) {
          heartbeats[name] = raw;
          heartbeatSource[name] = file;
        }
      }

      // The entity's OWN heartbeats/ files — the one contributor a being can WRITE: the folder is
      // the conversation's, where setup/sandbox-logon-launcher.ps1 grants the leased pool account
      // Modify. So a file never takes a name the operator's rungs above already declare (it could
      // otherwise replace or disable their beat), and every name it does add is in `beingWritten`,
      // which the loader runs BOXED or not at all (a command in the conversation's box, a turn only
      // into a boxed being — heartbeat-loader.mjs, 2026-09-28). Same `<ns>:<name>` as any other entry,
      // so the daily ledger row is shared: a beat moved into a file cannot fire twice in a day.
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

  /** One folder's entity read again now, beside any walk (a turn needs its own conversation, not all of them). */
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

  /** Would a walk now read anything the last one did not? A new node config, or a changed stamp. */
  async function changed() {
    if (!stamp || !_seen) return true;
    return getConfig() !== _seen.cfg || (await stamp()) !== _seen.stamp;
  }

  /** The resolved entity record for a folder, or null when it wasn't in the last walk. */
  function entityFor(dir) { return _set?.entities.get(dir) ?? null; }

  /**
   * The resolved config a consumer reads. An unknown dir — a folder born since the last
   * collect — resolves to the node rung alone; its own file joins on the next reload,
   * exactly as a new conversation's heartbeats already did.
   */
  function configFor(dir) {
    const e = entityFor(dir);
    if (e) return e.config;
    return (_set?.node ?? _node()).baseConfig;
  }

  /** The provenance tree for the same lookup. */
  function sourceFor(dir) {
    const e = entityFor(dir);
    if (e) return e.source;
    return (_set?.node ?? _node()).baseSource;
  }

  /** The in-memory set (null before the first collect). */
  function snapshot() { return _set; }

  async function _write(path, text) {
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, 'utf8');
    } catch (e) { onLog(`readonly write ${path}: ${e?.message ?? e}`); }
  }

  // Only the keys the entity's OWN rungs supplied — resolved value + per-leaf source. The
  // node rung is dumped once, in config.readonly.yaml.
  function _entityRow(e) {
    const config = {}, source = {};
    for (const k of e.touched) { config[k] = e.config[k]; source[k] = e.source[k]; }
    const row = { kind: e.kind, dir: e.dir, config };
    if (e.touched.length) row.source = source;
    if (Object.keys(e.heartbeats).length) row.heartbeats = Object.keys(e.heartbeats);
    return row;
  }

  /** Dump the node rung + the per-entity overlay. The loader writes the heartbeats one. */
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
      '#   config/conversations.yaml (the entry)  <  <entity>/config.yaml   — nearest wins.\n' +
      '# `source:` names the file each value was read from. Keys resolved purely from the\n' +
      '# node rung are NOT repeated here — they are in config.readonly.yaml. A change takes\n' +
      '# effect automatically on the next inbound message (or at boot/restart); this file is\n' +
      '# purely informational, regenerated then — deleting or editing it does nothing special.\n\n' +
      YAML.stringify({ entities }, { lineWidth: 0 }));
  }

  return { collect, reread, changed, configFor, sourceFor, entityFor, snapshot, writeReadonly, paths };
}
