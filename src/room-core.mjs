// A Room hosts members, files, media and a transcript, and every chat is one: conversations/<surface>/<slug>/,
// or rooms/<slug>/ and agents/<name>/ for surfaces `room` and `agent`, which do not arrive through Beeper.
// Imports nothing from conversations-state.mjs, which delegates its paths here.

import { mkdir } from 'node:fs/promises';
import { join, relative, sep, isAbsolute } from 'node:path';
import { EGPT_HOME } from "./egpt-home.mjs";
import { sanitizeSlug, SLUG_MAX } from './sanitize.mjs';
import { readRoomConfig, setRoomConfigBlock } from './rooms-file.mjs';

// The only place that maps a surface to its root. Exported for the two walkers (boot.listEntityDirs,
// commands.listRoomNames).
export const CONVERSATIONS_ROOT = join(EGPT_HOME, 'conversations');
export const ROOMS_ROOT = join(EGPT_HOME, 'rooms');
export const AGENTS_ROOT = join(EGPT_HOME, 'agents');

export const HEARTBEATS_DIR = 'heartbeats';
export const SCRIPTS_DIR = 'scripts';

// Names of the files THIS node writes. Conversation folders may be shared between nodes (config `sync`), so they
// carry the node name: <base>.<node>.<ext>, and node-only things live in local/. `node` null gives the plain name.
// Boot sets these once.
let NODE = null, ZONE = null, SYNC = false;
export function setRoomNode(name, timeZone = null, { sync = false } = {}) {
  NODE = String(name ?? '').trim() || null;
  ZONE = timeZone || null;
  SYNC = sync === true && NODE != null;
}
export const roomSync = () => SYNC;
const syncNode = () => (SYNC ? NODE : null);
export const roomNode = () => NODE;   // null until boot sets it

// Node names: lowercase letters, digits, single hyphens, at most 32. A name that is not one is cleaned, never
// fatal (a node must not be left down over it).
export const NODE_NAME_RE = /^(?=.{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const DEFAULT_NODE_NAME = 'node';
export function cleanNodeName(raw) {
  const trim = (s) => s.replace(/^-+|-+$/g, '');
  const out = trim(trim(String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-{2,}/g, '-')).slice(0, 32));
  return out || DEFAULT_NODE_NAME;
}
export const DEVICE_ID_RE = /^[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}$/i;

// sync.nodes with its keys cleaned. `clash` says why when two keys become one name (they would write the same files).
function cleanedSyncNodes(cfg) {
  const raw = cfg?.sync?.nodes;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { nodes: null, clash: null };
  const nodes = {}, from = {};
  for (const [k, id] of Object.entries(raw)) {
    const c = cleanNodeName(k);
    if (Object.hasOwn(nodes, c)) return { nodes, clash: `sync.nodes "${from[c]}" and "${k}" are the same node name once cleaned ("${c}")` };
    nodes[c] = id; from[c] = k;
  }
  return { nodes, clash: null };
}

// What Syncthing is given: this node and sync.nodes / sync.addresses by their cleaned names.
export function syncNamesOf(cfg) {
  const addresses = {};
  const a = cfg?.sync?.addresses;
  if (a && typeof a === 'object' && !Array.isArray(a)) for (const [k, v] of Object.entries(a)) addresses[cleanNodeName(k)] ??= v;
  return { node: cleanNodeName(cfg?.node_name), nodes: cleanedSyncNodes(cfg).nodes ?? {}, addresses };
}

// File names carry the node name whether or not sync is enabled, except for a boot with sync enabled and two
// sync.nodes entries that clean to one name.
// → { on, node, note, why }: note = node_name was changed by cleaning; why = what keeps names off.
export function namesModeOf(cfg) {
  const raw = String(cfg?.node_name ?? '').trim();
  if (!raw) return { on: false, node: null, note: null, why: null };
  const node = cleanNodeName(raw);
  const note = node !== raw ? `node_name "${raw}" is not URL-like; using "${node}"` : null;
  const clash = cfg?.sync?.enabled === true ? cleanedSyncNodes(cfg).clash : null;
  return { on: !clash, node, note, why: clash ? `${clash}; file names stay legacy for this boot` : null };
}

// Sync needs sync.enabled, distinct cleaned sync.nodes keys, device ids that are null or used once, and
// node_name among the keys. → { on, why } (why null: not enabled).
export function syncModeOf(cfg) {
  const s = cfg?.sync;
  if (s?.enabled !== true) return { on: false, why: null };
  const node = cleanNodeName(cfg?.node_name);
  const off = (why) => ({ on: false, why });
  const { nodes, clash } = cleanedSyncNodes(cfg);
  if (!nodes) return off('sync.nodes is not a map of node name → Syncthing device id');
  if (clash) return off(clash);
  for (const [n, id] of Object.entries(nodes)) {
    if (id == null) continue;
    if (typeof id !== 'string' || !DEVICE_ID_RE.test(id)) return off(`sync.nodes.${n}: ${JSON.stringify(id)} is not a Syncthing device id`);
    const other = Object.keys(nodes).find((m) => m !== n && String(nodes[m] ?? '').toUpperCase() === id.toUpperCase());
    if (other) return off(`sync.nodes.${n} and sync.nodes.${other} name the same device`);
  }
  if (!Object.hasOwn(nodes, node)) return off(`node_name "${node}" is not in sync.nodes`);
  return { on: true, why: null };
}

// Syncthing's conflict copies and partial downloads (src/tools/syncthing.mjs); walkers skip them.
export const isSyncArtifact = (name) => name.includes('.sync-conflict-') || name.startsWith('~syncthing~') || name.startsWith('.syncthing.');

export const nodeFile = (base, ext, node = syncNode()) => (node ? `${base}.${node}.${ext}` : `${base}.${ext}`);
// Splits a node suffix off a file stem, when the last dot segment is in `nodes` (lowercased names).
export function splitNodeSuffix(stem, nodes) {
  const at = stem.lastIndexOf('.');
  const node = at > 0 ? stem.slice(at + 1) : '';
  return node && nodes.has(node.toLowerCase()) ? { base: stem.slice(0, at), node } : { base: stem, node: null };
}
export const mediaIndexFile = (node = syncNode()) => nodeFile('index', 'md', node);   // media/index[.<node>].md
// transcript[.<node>].md, or a side room's transcript-<key>[.<node>].md.
export const transcriptFile = (key = null, node = syncNode()) => nodeFile(key ? `transcript-${sanitizeSlug(key)}` : 'transcript', 'md', node);
// The side-room key of one of this node's side transcripts, else null.
export function sideTranscriptKey(name, node = syncNode()) {
  if (!node) return /^transcript-(.+)\.md$/.exec(name)?.[1] ?? null;
  const tail = `.${node}.md`;
  return name.startsWith('transcript-') && name.endsWith(tail) && name.length > 'transcript-'.length + tail.length
    ? name.slice('transcript-'.length, -tail.length) : null;
}
// A rolled transcript's archive name without .md. With a node: <live stem>.<yymmddhhmm> (rotation time, the
// node's zone); without: <thread_id>[--<key>].
export function transcriptArchiveStem(key, at, { node = syncNode(), timeZone = ZONE, threadId = null } = {}) {
  if (!node) return key ? `${threadId}--${sanitizeSlug(key)}` : String(threadId);
  return `${transcriptFile(key, node).slice(0, -'.md'.length)}.${yymmddhhmm(at, timeZone)}`;
}
// Is `name` (in transcripts/) an archive of the folder's live transcript `live`? Either archive form counts,
// the node-less one included; another node's, another side room's and sync artifacts do not.
export function archiveOf(live, name, node = syncNode()) {
  if (!name.endsWith('.md') || isSyncArtifact(name)) return false;
  const base = live === transcriptFile(null, node), key = base ? null : sideTranscriptKey(live, node);
  if (!base && key == null) return false;
  const stem = transcriptFile(key, node).slice(0, -'.md'.length);
  if (name.startsWith(`${stem}.`) && /^\d{10}(?:-\d+)?\.md$/.test(name.slice(stem.length + 1))) return true;
  if (/^transcript[.-]/.test(name)) return false;
  return key == null ? !name.includes('--') : name.endsWith('.md') && new RegExp(`--${sanitizeSlug(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-\\d+)?\\.md$`).test(name);
}
export function yymmddhhmm(at, timeZone = ZONE) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timeZone || 'UTC', hourCycle: 'h23', year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(at));
  const p = (t) => parts.find((x) => x.type === t).value;
  return `${p('year')}${p('month')}${p('day')}${p('hour')}${p('minute')}`;
}
// A retired thread's CLI store folder, in local/cli-stores (sync) or transcripts/.
export const cliStoreName = (threadId, node = syncNode()) => (node ? String(threadId) : `${threadId}.cli`);

// A member is { kind, id, state }, the state gating what it contributes (the per-chat auto-mode):
//   muted          nothing it says is emitted (still heard and logged)
//   off            no participation at all
//   mention        replies only when @mentioned
//   mention-direct only when addressed at the start, or replied to
//   active         replies every turn ("on")
//   accum          accumulates and replies in batches
export const ROOM_MEMBER_STATES = ['muted', 'mention', 'active', 'mention-direct', 'off', 'accum'];
export const ROOM_MEMBER_KINDS  = ['wa-group', 'tg-group', 'brain', 'shell', 'extension'];
// Chat members: the id is a chat the relay sends to, and lines said there tunnel in (room-relay.mjs).
export const CHAT_MEMBER_KINDS  = ['wa-group', 'tg-group'];
export const DEFAULT_MEMBER_STATE = 'muted';

// Includes the auto-mode words (on, mute). Unknown → null.
const _MEMBER_STATE_ALIASES = {
  muted:    'muted',  mute:    'muted', silent: 'muted',
  mention:  'mention',
  active:   'active', on:      'active', unmute: 'active', unmuted: 'active', open: 'active',
  'mention-direct': 'mention-direct', direct: 'mention-direct',
  off:      'off',
  accum:    'accum', accumulate: 'accum',
};

export function normalizeMemberState(token) {
  const t = String(token ?? '').trim().toLowerCase();
  return _MEMBER_STATE_ALIASES[t] ?? null;
}

/**
 * Every path derives from baseDir(), the only thing a subclass overrides.
 */
export class Room {
  baseDir() {
    throw new Error('Room is abstract — baseDir() must be implemented by a subclass (ConversationRoom)');
  }

  // The room's key in config/rooms.yaml: <surface>/<slug>. A folder under ROOMS_ROOT or AGENTS_ROOT is `room/…`
  // or `agent/…`; anything else is taken relative to conversations/.
  ns() {
    const room = relative(ROOMS_ROOT, this.baseDir());
    if (room && !room.startsWith('..') && !isAbsolute(room)) return `room/${room.split(sep).join('/')}`;
    const agent = relative(AGENTS_ROOT, this.baseDir());
    if (agent && !agent.startsWith('..') && !isAbsolute(agent)) return `agent/${agent.split(sep).join('/')}`;
    return relative(CONVERSATIONS_ROOT, this.baseDir()).split(sep).join('/');
  }
  // Never truncated: it rotates only with the thread (rollTranscript).
  get transcriptPath() { return join(this.baseDir(), transcriptFile()); }
  // A /join side room shares the folder (it is an alias of the chat) but keeps its own log, keyed by its stored
  // title. null key: the main transcript.
  transcriptPathFor(sideRoomKey = null) {
    return join(this.baseDir(), transcriptFile(sideRoomKey));
  }
  // transcripts/<stem>; the caller adds .md, or -N.md when taken.
  transcriptArchiveBase(sideRoomKey, at, threadId) { return join(this.transcriptsDir, transcriptArchiveStem(sideRoomKey, at, { threadId })); }
  get renamesLogPath() { return join(this.baseDir(), nodeFile('renames', 'log')); }
  get mediaDir()       { return join(this.baseDir(), 'media'); }
  get mediaIndexPath() { return join(this.mediaDir, mediaIndexFile()); }
  get filesDir()       { return join(this.baseDir(), 'files'); }
  // Copies of the shared layers, for a being confined to this folder to reread. The identity is not filed here.
  get directivesDir()  { return join(this.baseDir(), 'directives'); }
  get configCardPath() { return join(this.directivesDir, nodeFile('config.readonly', 'yaml')); }
  get scriptsDir()     { return join(this.baseDir(), SCRIPTS_DIR); }
  get transcriptsDir() { return join(this.baseDir(), 'transcripts'); }
  // The being's own working space: the cwd, durable and always writable. Not the sandbox account's Windows
  // profile, which is wiped on every lease.
  get desktopDir()     { return join(this.baseDir(), 'desktop'); }
  // What the being hands out. The spine drains it to a destination the operator configured
  // (src/room-outbox.mjs). The being chooses the files and can never name or influence the destination.
  get outboxDir()      { return join(this.baseDir(), 'outbox'); }
  // One <name>.yaml per beat, written by the being, so whatever it schedules runs boxed or not at all.
  get heartbeatsDir()  { return join(this.baseDir(), HEARTBEATS_DIR); }
  // The being's ssh keys: the pool account's ~/.ssh is wiped on every lease, this persists. Excluded from backup.
  get sshDir()         { return join(this.baseDir(), '.ssh'); }
  get localDir()       { return join(this.baseDir(), 'local'); }           // node-only and rebuildable: clones, node_modules, venvs, caches
  get cliStoresDir()   { return SYNC ? join(this.localDir, 'cli-stores') : this.transcriptsDir; }
  get directivesBakDir() { return SYNC ? join(this.localDir, 'directives.bak') : join(this.directivesDir, '.bak'); }

  // Every folder is created eagerly: the pointers card names them, a confined being may not be able to create
  // one, and the outbox drain creates nothing.
  treeDirs() {
    return [this.baseDir(), this.mediaDir, this.filesDir, this.directivesDir, this.scriptsDir, this.transcriptsDir, this.desktopDir, this.outboxDir, this.heartbeatsDir, this.sshDir, ...(SYNC ? [this.localDir] : [])];
  }

  // `io.mkdir` is the test seam. Errors propagate: /rooms create reports them.
  async ensureTree({ io = {} } = {}) {
    const mkdirFn = io.mkdir ?? mkdir;
    for (const dir of this.treeDirs()) await mkdirFn(dir, { recursive: true });
  }

  // This reads the room's own block directly, not through the config resolver: `members` has no rung above it,
  // and a cached read could be stale right after /members.
  async loadConfig() { return readRoomConfig(this.ns()); }

  // Writes one block, keeping the operator's other blocks and comments.
  async _setConfigBlock(key, value) {
    // The folder's existence is how /rooms knows the room, so create it.
    await mkdir(this.baseDir(), { recursive: true });
    await setRoomConfigBlock(this.ns(), key, value);
  }

  // Unknown kind → brain, unknown state → default; other fields are kept.
  async members() {
    const doc = await this.loadConfig();
    const raw = Array.isArray(doc.members) ? doc.members : [];
    return raw.filter((m) => m && m.id != null).map((m) => ({
      ...m,
      kind: ROOM_MEMBER_KINDS.includes(m.kind) ? m.kind : 'brain',
      id: String(m.id),
      state: normalizeMemberState(m.state) ?? DEFAULT_MEMBER_STATE,
    }));
  }

  async memberState(id) {
    const m = (await this.members()).find((x) => x.id === String(id));
    return m ? m.state : null;
  }

  // Add or update by id.
  async setMember({ kind = 'brain', id, state = DEFAULT_MEMBER_STATE, ...extra } = {}) {
    if (id == null || id === '') throw new Error('Room.setMember: id required');
    if (!ROOM_MEMBER_KINDS.includes(kind)) throw new Error(`Room.setMember: unknown kind "${kind}" (expected ${ROOM_MEMBER_KINDS.join('|')})`);
    const st = normalizeMemberState(state);
    if (!st) throw new Error(`Room.setMember: unknown state "${state}" (expected ${ROOM_MEMBER_STATES.join('|')})`);
    const doc = await this.loadConfig();
    const list = Array.isArray(doc.members) ? doc.members.slice() : [];
    const i = list.findIndex((m) => m && String(m.id) === String(id));
    const next = { ...(i >= 0 ? list[i] : {}), ...extra, kind, id: String(id), state: st };
    if (i >= 0) list[i] = next; else list.push(next);
    await this._setConfigBlock('members', list);
    return list.map((m) => ({ ...m }));
  }

  // Changes only the state: setMember would default an omitted kind to brain.
  // Throws when there is no such member.
  async setMemberState(id, state) {
    const st = normalizeMemberState(state);
    if (!st) throw new Error(`Room.setMemberState: unknown state "${state}" (expected ${ROOM_MEMBER_STATES.join('|')})`);
    const doc = await this.loadConfig();
    const list = Array.isArray(doc.members) ? doc.members.slice() : [];
    const i = list.findIndex((m) => m && String(m.id) === String(id));
    if (i < 0) throw new Error(`Room.setMemberState: no member "${id}"`);
    list[i] = { ...list[i], state: st };
    await this._setConfigBlock('members', list);
    return list.map((m) => ({ ...m }));
  }

  // True iff one was removed.
  async removeMember(id) {
    const doc = await this.loadConfig();
    if (!Array.isArray(doc.members)) return false;
    const next = doc.members.filter((m) => m && String(m.id) !== String(id));
    if (next.length === doc.members.length) return false;
    await this._setConfigBlock('members', next);
    return true;
  }

  // Sets radio.join (the radio_service this room relays to), or deletes it when radioName is empty.
  // Never writes radio.hosts, which the operator maintains by hand.
  async setRadioJoin(radioName) {
    const doc = await this.loadConfig();
    const radio = (doc.radio && typeof doc.radio === 'object') ? { ...doc.radio } : {};
    if (radioName) radio.join = radioName; else delete radio.join;
    await this._setConfigBlock('radio', radio);
  }

  /** A Room is always (surface, slug). */
  static forChat(surface, slug) { return new ConversationRoom(surface, slug); }
}

/** The Room a chat, a named room (surface `room`) or an agent's own conversation (surface `agent`) is. */
export class ConversationRoom extends Room {
  constructor(surface, slug) {
    super();
    this.surface = surface;
    this.slug = slug;
  }
  baseDir() {
    const slug = sanitizeSlug(this.slug, SLUG_MAX);
    return this.surface === 'room'  ? join(ROOMS_ROOT, slug)
         : this.surface === 'agent' ? join(AGENTS_ROOT, slug)
         : join(CONVERSATIONS_ROOT, this.surface, slug);
  }
  // Not derived from baseDir(): a folder outside EGPT_HOME (a test's temp dir) would write junk rows into rooms.yaml.
  ns() { return `${this.surface}/${sanitizeSlug(this.slug, SLUG_MAX)}`; }
}
