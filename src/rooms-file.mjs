// config/rooms.yaml and config/agents.yaml, one row per room or agent conversation, keyed `<surface>/<slug>`.
// The operator owns them: a conversation folder belongs to the being and holds no operator config.
// Writes go through the YAML Document API, keeping comments and other rows.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import * as YAML from 'yaml';
import { EGPT_HOME } from './egpt-home.mjs';
import { sanitizeSlug, SLUG_MAX } from './sanitize.mjs';
import { statCache } from './stat-cache.mjs';

// Two registries that differ in surface, file and root key:
//   room  → config/rooms.yaml    rooms:  { "room/<slug>":  {…} }
//   agent → config/agents.yaml   agents: { "agent/<name>": {…} }   (a being pinned node-wide)
// Other things spelled `agents`: config.yaml's `agents:` (which beings exist), config/agents/*.yaml (type files),
// and a row's own `agents:` (its per-being blocks).
const ROOM  = { surface: 'room',  file: 'rooms.yaml',  root: 'rooms'  };
const AGENT = { surface: 'agent', file: 'agents.yaml', root: 'agents' };

// Only `agent/` keys go to agents.yaml; every other surface stays in rooms.yaml.
const registryOf = (ns) => String(ns ?? '').startsWith(`${AGENT.surface}/`) ? AGENT : ROOM;
const registryPath = ({ file }) => join(process.env.EGPT_HOME || EGPT_HOME, 'config', file);

// Read EGPT_HOME at each call: tests point it at a private profile after egpt-home.mjs froze its constant.
export const roomsFilePath = () => registryPath(ROOM);
export const agentsFilePath = () => registryPath(AGENT);
export const ROOMS_FILE = roomsFilePath();
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// config/browsers.yaml, operator-owned: `groups: { <group>: [<chat name>, …] }`, plus colors and uploads.
// Read on each call, so an edit needs no restart.
const BROWSERS = { file: 'browsers.yaml', root: 'groups' };
export const readBrowserGroups = (deps = {}) => readRoomsFile({ reg: BROWSERS, ...deps });
// Puts the chat in `group` (a profile dir name), taking it out of any other.
export async function setBrowserGroup(chatName, group, { path = registryPath(BROWSERS), read = readFile, write = writeFile, ensureDir = mkdir } = {}) {
  await ensureDir(dirname(path), { recursive: true });
  let text = '';
  try { text = await read(path, 'utf8'); } catch { /* new file */ }
  const doc = YAML.parseDocument(text || `${BROWSERS.root}:\n`);
  if (!YAML.isMap(doc.get(BROWSERS.root))) doc.set(BROWSERS.root, doc.createNode({}));
  const name = sanitizeSlug(chatName);
  for (const { value: seq } of doc.get(BROWSERS.root).items) {
    if (YAML.isSeq(seq)) seq.items = seq.items.filter((m) => sanitizeSlug(String(YAML.isScalar(m) ? m.value : m)) !== name);
  }
  const members = doc.getIn([BROWSERS.root, group]);
  if (YAML.isSeq(members)) members.add(chatName); else doc.setIn([BROWSERS.root, group], [chatName]);
  await write(path, String(doc), 'utf8');
}
// Renames group `from` to `to`. → the chats moved, or null (nothing changed) when `from` is missing or `to` exists.
export async function renameBrowserGroup(from, to, { path = registryPath(BROWSERS), read = readFile, write = writeFile } = {}) {
  let text = '';
  try { text = await read(path, 'utf8'); } catch { return null; }
  const doc = YAML.parseDocument(text);
  const groups = doc.get(BROWSERS.root);
  if (!YAML.isMap(groups) || !YAML.isSeq(groups.get(from)) || groups.has(to)) return null;
  const chats = groups.get(from).toJSON();
  groups.delete(from);
  doc.setIn([BROWSERS.root, to], chats);
  await write(path, String(doc), 'utf8');
  return chats;
}
// colors: { <group>: "#RRGGBB" }. {} when absent; never throws.
export async function readBrowserColors({ path = registryPath(BROWSERS), read = readFile } = {}) {
  try { const c = YAML.parse(await read(path, 'utf8'))?.colors; return isPlainObject(c) ? c : {}; } catch { return {}; }
}
// uploads: { <group>: false }: may a boxed being there attach files from its folder. On unless set to other than
// true. Fails closed: an unparseable file or a non-map `uploads:` turns every group off.
export function browserUploadsOn(group, { path = registryPath(BROWSERS), read = readFileSync } = {}) {
  let u;
  try { u = YAML.parse(read(path, 'utf8'))?.uploads; } catch (e) { return e?.code === 'ENOENT'; }
  return u == null || (isPlainObject(u) && (!Object.hasOwn(u, group) || u[group] === true));
}

/** The whole file, { "<surface>/<slug>": {…} }; never throws. Cached while unchanged; an injected `read` skips the cache. */
const parseRegistryFile = (text) => (text == null ? null : YAML.parse(text));
export async function readRoomsFile({ reg = ROOM, path = registryPath(reg), read = readFile, cache = read === readFile ? statCache : null } = {}) {
  let doc;
  try { doc = cache ? structuredClone(await cache.read(path, parseRegistryFile)) : YAML.parse(await read(path, 'utf8')); } catch { return {}; }
  if (!isPlainObject(doc)) return {};
  // Both the wrapped shape (rooms: / agents:) and a bare map are accepted.
  const rooms = isPlainObject(doc[reg.root]) ? doc[reg.root] : doc;
  return isPlainObject(rooms) ? rooms : {};
}

/** One row, {} when absent. */
export async function readRoomConfig(ns, deps = {}) {
  const all = await readRoomsFile({ reg: registryOf(ns), ...deps });
  const row = all[String(ns ?? '')];
  return isPlainObject(row) ? row : {};
}

// Edits to one file run one at a time: two at once would start from the same text and drop a change.
const editing = new Map();
const serialized = (path, edit) => {
  const run = (editing.get(path) ?? Promise.resolve()).then(edit);
  const tail = run.catch(() => {});
  editing.set(path, tail);
  tail.then(() => { if (editing.get(path) === tail) editing.delete(path); });
  return run;
};

/** Sets one block of one row, creating the file when absent. */
export async function setRoomConfigBlock(ns, key, value, { reg = registryOf(ns), path = registryPath(reg), read = readFile, write = writeFile, ensureDir = mkdir } = {}) {
  return serialized(path, async () => {
    await ensureDir(dirname(path), { recursive: true });
    let text = '';
    try { text = await read(path, 'utf8'); } catch { /* new file */ }
    const doc = YAML.parseDocument(text || `${reg.root}:\n`);
    if (doc.get(reg.root) == null) doc.set(reg.root, doc.createNode({}));
    doc.setIn([reg.root, String(ns), key], value);
    await write(path, String(doc), 'utf8');
  });
}

/**
 * Re-keys a row (its folder was renamed). Onto an existing row, merges: that row's blocks win.
 * → false when nothing moved, else { before: { from, to }, after }.
 */
export async function renameRoomRow(fromNs, toNs, { reg = registryOf(fromNs), path = registryPath(reg), read = readFile, write = writeFile } = {}) {
  return serialized(path, async () => {
    let text = '';
    try { text = await read(path, 'utf8'); } catch { return false; }
    const doc = YAML.parseDocument(text || '');
    const rows = doc.get(reg.root) ?? doc.contents;   // the wrapped map, or a bare one
    if (!YAML.isMap(rows) || !rows.has(String(fromNs))) return false;
    const before = { from: rows.get(String(fromNs))?.toJSON?.() ?? rows.get(String(fromNs)) ?? null, to: rows.get(String(toNs))?.toJSON?.() ?? rows.get(String(toNs)) ?? null };
    const pair = rows.items.find((p) => String(YAML.isScalar(p.key) ? p.key.value : p.key) === String(fromNs));
    const onto = rows.get(String(toNs));
    if (!rows.has(String(toNs))) { if (YAML.isScalar(pair.key)) pair.key.value = String(toNs); else pair.key = String(toNs); }
    else {
      if (!YAML.isMap(onto) || !YAML.isMap(pair.value)) return false;
      for (const p of pair.value.items) if (!onto.has(YAML.isScalar(p.key) ? p.key.value : p.key)) onto.items.push(p);
      rows.delete(String(fromNs));
    }
    await write(path, String(doc), 'utf8');
    return { before, after: rows.get(String(toNs))?.toJSON?.() ?? null };
  });
}

/** Sets a whole row, or drops it (null): undoing a folder move (src/tools/folder-moves-undo.mjs). */
export async function putRoomRow(ns, row, { reg = registryOf(ns), path = registryPath(reg), read = readFile, write = writeFile, ensureDir = mkdir } = {}) {
  return serialized(path, async () => {
    await ensureDir(dirname(path), { recursive: true });
    let text = '';
    try { text = await read(path, 'utf8'); } catch { /* new file */ }
    const doc = YAML.parseDocument(text || `${reg.root}:\n`);
    if (doc.get(reg.root) == null) doc.set(reg.root, doc.createNode({}));
    if (row == null) doc.deleteIn([reg.root, String(ns)]); else doc.setIn([reg.root, String(ns)], row);
    await write(path, String(doc), 'utf8');
  });
}

/** Drops one block of a row. */
export async function deleteRoomConfigBlock(ns, key, { reg = registryOf(ns), path = registryPath(reg), read = readFile, write = writeFile } = {}) {
  return serialized(path, async () => {
    let text = '';
    try { text = await read(path, 'utf8'); } catch { return; }
    const doc = YAML.parseDocument(text || '');
    // Wrapped and bare shapes.
    const gone = doc.deleteIn([reg.root, String(ns), key]) || doc.deleteIn([String(ns), key]);
    if (!gone) return;
    await write(path, String(doc), 'utf8');
  });
}

// A room's per-being state ({ agents: { <being>: {…} } } under its row) is kept in its registry, not in
// conversations.yaml. conversations-state.readState/writeState call merge on the way in and persist on the way
// out, so nothing else knows which file backs a surface. The merge is per being: state still only in
// conversations.yaml is kept, and moves over at the first write.
// nsOf matches ConversationRoom.ns(), which cannot be imported: room-core imports this module.
const nsOf = (reg, slug) => `${reg.surface}/${sanitizeSlug(slug, SLUG_MAX)}`;
const _agentsOf = (row) => (isPlainObject(row) && isPlainObject(row.agents)) ? row.agents : null;
const _movable = (entry) => isPlainObject(entry) && !entry.aliasOf && !!entry.slug;

/** The registry file beside a conversations.yaml. */
const pathBeside = (convYamlPath, reg) => join(dirname(String(convYamlPath ?? '')), reg.file);
export const roomsPathBeside = (convYamlPath) => pathBeside(convYamlPath, ROOM);
export const agentsPathBeside = (convYamlPath) => pathBeside(convYamlPath, AGENT);

// Adds each entry's `agents:` from the registry; the registry wins per being.
async function mergeBeings(state, reg, deps) {
  const bucket = state?.contacts?.[reg.surface];
  if (!isPlainObject(bucket)) return state;
  const rooms = await readRoomsFile({ reg, ...deps });
  let changed = false;
  const next = { ...bucket };
  for (const [jid, entry] of Object.entries(bucket)) {
    if (!_movable(entry)) continue;
    const near = _agentsOf(rooms[nsOf(reg, entry.slug)]);
    if (!near) continue;
    next[jid] = { ...entry, agents: { ...(isPlainObject(entry.agents) ? entry.agents : {}), ...near } };
    changed = true;
  }
  return changed ? { ...state, contacts: { ...state.contacts, [reg.surface]: next } } : state;
}

// Writes the `agents:` blocks into the registry (only when changed) and returns the state without them.
async function persistBeings(state, reg, deps) {
  const bucket = state?.contacts?.[reg.surface];
  if (!isPlainObject(bucket)) return state;
  const rooms = await readRoomsFile({ reg, ...deps });
  let changed = false;
  const next = { ...bucket };
  for (const [jid, entry] of Object.entries(bucket)) {
    if (!_movable(entry) || !('agents' in entry)) continue;
    const ns = nsOf(reg, entry.slug);
    const have = _agentsOf(rooms[ns]);
    const want = isPlainObject(entry.agents) && Object.keys(entry.agents).length ? entry.agents : null;
    if (want) {
      if (JSON.stringify(have) !== JSON.stringify(want)) await setRoomConfigBlock(ns, 'agents', want, { reg, ...deps });
    } else if (have) {
      await deleteRoomConfigBlock(ns, 'agents', { reg, ...deps });   // deleteBeing wiped the last being
    }
    const { agents, ...rest } = entry;
    next[jid] = rest;
    changed = true;
  }
  return changed ? { ...state, contacts: { ...state.contacts, [reg.surface]: next } } : state;
}

export const mergeRoomBeings    = (state, deps = {}) => mergeBeings(state, ROOM, deps);
export const mergeAgentBeings   = (state, deps = {}) => mergeBeings(state, AGENT, deps);
export const persistRoomBeings  = (state, deps = {}) => persistBeings(state, ROOM, deps);
export const persistAgentBeings = (state, deps = {}) => persistBeings(state, AGENT, deps);
