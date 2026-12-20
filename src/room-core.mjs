// room-core.mjs — the Room ABSTRACTION (GENOME §2.5; ROOMS-MERGE-PLAN Phase 0).
//
// A Room is a host to members, files, media, and a transcript. A surface chat
// (1:1 or group) natively fulfils that contract, so a conversation IS a Room —
// it is NOT a thing a Room points at. There is ONE implementation now:
//   ConversationRoom → conversations/<surface>/<slug>/, and rooms/<slug>/ for
//   surface `room`.
// An operator-named room is NOT a second kind: `/rooms create acim` mints a
// contact on surface `room` (chatId = the name) through the SAME ensureContact
// every Beeper chat goes through, so every path keyed by (surface, chatId)
// reaches it for free (2026-08-09 — the chatId-less NamedRoom subclass is gone,
// and with it the split that let /members write one file while the relay read
// another).
// Its FOLDER, though, sits outside conversations/ (operator 2026-08-28): *"voice,
// instagram, telegram, whatsapp, matrix is all under beeper, only rooms is not…
// rooms does belong outside conversations"* — conversations/ IS the Beeper tree.
// That is the ONLY difference: same chatId, same ns `room/<slug>` (so every
// config/rooms.yaml key is byte-identical), same ONE member model, ONE rung, ONE
// tree, same constructor.
//
// The base owns the folder tree (derived from baseDir()); the subclass overrides
// ONLY baseDir(). **Anything added to the base flows downstream** — that is the
// whole point of an abstraction over a shared helper. conversations-state.slugDir
// DELEGATES here so paths stay byte-identical.
//
// Depends only on the leaf src/sanitize.mjs (+ node builtins): it imports nothing
// from conversations-state.mjs, so that module can delegate to it without an
// import cycle (that is why Phase 0a moved the sanitizers).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, relative, sep, isAbsolute } from 'node:path';
import { EGPT_HOME } from "./egpt-home.mjs";
import { homedir } from 'node:os';
import * as YAML from 'yaml';
import { sanitizeSlug, SLUG_MAX } from './sanitize.mjs';
import { readRoomConfig, setRoomConfigBlock } from './rooms-file.mjs';

// ── THE surface → filesystem-root map ───────────────────────────────────────
// The ONLY place in the codebase that decides which root a surface's folders
// live under. conversations/ is the BEEPER tree; surfaces `room` and `agent` are
// the ones that do not arrive through Beeper, so they root beside it (operator
// 2026-08-28 for rooms; 2026-09-01 for agents — an agent's own instance is not a
// room: *"agents/wren/ holds the Room instance from wren as a conversation"*).
// Exported for the two ENUMERATORS that walk a root rather than address one
// folder — boot.listEntityDirs (THE walk) and commands.listRoomNames — so
// neither re-derives a root of its own.
export const CONVERSATIONS_ROOT = join(EGPT_HOME, 'conversations');
export const ROOMS_ROOT = join(EGPT_HOME, 'rooms');
export const AGENTS_ROOT = join(EGPT_HOME, 'agents');

// The being's schedule folder's NAME, spelled once: Room.heartbeatsDir builds it, and the config
// resolver's reader (which has an entity dir, not a Room) joins it.
export const HEARTBEATS_DIR = 'heartbeats';
export const SCRIPTS_DIR = 'scripts';   // likewise: Room.scriptsDir, and the operator app's script store (src/spine/script-store.mjs)

// ── THIS NODE's files (operator 2026-12-12; opt-in 2026-12-13) ──────────────
// THE ONE SWITCH, now independent of Syncthing and on by default (namesModeOf; operator 2026-12-16). Names on:
// conversation folders may be shared between nodes (config `sync`, syncModeOf), so a file a node writes for itself is <base>.<node>.<ext>, an archive transcript.<node>.<yymmddhhmm>.md,
// and node-only things live in local/. Off (only when two sync.nodes entries clean to one name, for that boot): the legacy names. Every name below takes
// `node`: null is the legacy name. Boot sets all three once (the cleaned node_name, default_time_zone, sync: restart keys).
let NODE = null, ZONE = null, SYNC = false;
export function setRoomNode(name, timeZone = null, { sync = false } = {}) {
  NODE = String(name ?? '').trim() || null;
  ZONE = timeZone || null;
  SYNC = sync === true && NODE != null;
}
export const roomSync = () => SYNC;
const syncNode = () => (SYNC ? NODE : null);
export const roomNode = () => NODE;   // null until boot sets it

// A node name is URL-like (operator 2026-12-16): lowercase letters and digits, single hyphens between, at most 32.
// A configured node_name or sync.nodes key that is not one is never fatal ("no puedes dejar un nodo caido"): it is CLEANED
// (cleanNodeName) and the cleaned name is what names files and Syncthing devices.
export const NODE_NAME_RE = /^(?=.{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const DEFAULT_NODE_NAME = 'node';
export function cleanNodeName(raw) {
  const trim = (s) => s.replace(/^-+|-+$/g, '');
  const out = trim(trim(String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-{2,}/g, '-')).slice(0, 32));
  return out || DEFAULT_NODE_NAME;
}
export const DEVICE_ID_RE = /^[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}$/i;

// sync.nodes with its keys cleaned. → { nodes: { <cleaned>: id }, clash: why|null }; clash when two keys become the same name
// (two nodes would write the same files), null `nodes` when sync.nodes is not a map.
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

// What Syncthing is given when sync is on: this node and sync.nodes / sync.addresses by their CLEANED names.
export function syncNamesOf(cfg) {
  const addresses = {};
  const a = cfg?.sync?.addresses;
  if (a && typeof a === 'object' && !Array.isArray(a)) for (const [k, v] of Object.entries(a)) addresses[cleanNodeName(k)] ??= v;
  return { node: cleanNodeName(cfg?.node_name), nodes: cleanedSyncNodes(cfg).nodes ?? {}, addresses };
}

// THE NAMES SWITCH (operator 2026-12-16): independent of Syncthing, ALWAYS ON. A node names the files it writes for
// itself with its CLEANED node_name; `sync` only decides whether Syncthing shares the folders. The one case that keeps the
// legacy names for a boot: sync is enabled and two sync.nodes entries clean to the same name.
// → { on, node, note, why }: `node` the cleaned name (null: no node_name), `note` a line when cleaning changed it, `why` what keeps names off.
export function namesModeOf(cfg) {
  const raw = String(cfg?.node_name ?? '').trim();
  if (!raw) return { on: false, node: null, note: null, why: null };
  const node = cleanNodeName(raw);
  const note = node !== raw ? `node_name "${raw}" is not URL-like; using "${node}"` : null;
  const clash = cfg?.sync?.enabled === true ? cleanedSyncNodes(cfg).clash : null;
  return { on: !clash, node, note, why: clash ? `${clash}; file names stay legacy for this boot` : null };
}

// Sync is on only when names cannot collide: sync.enabled is true, sync.nodes has no two keys that clean to one name,
// each device id is null or a Syncthing id used once, and node_name (cleaned) is one of the keys (cleaned).
// → { on, why }: `why` says what keeps it off (null: not enabled).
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

// What Syncthing leaves beside a synced file (src/tools/syncthing.mjs): a conflict copy <stem>.sync-conflict-<stamp>-<device><ext>,
// or one being pulled. A walker that acts on a folder's files skips them.
export const isSyncArtifact = (name) => name.includes('.sync-conflict-') || name.startsWith('~syncthing~') || name.startsWith('.syncthing.');

export const nodeFile = (base, ext, node = syncNode()) => (node ? `${base}.${node}.${ext}` : `${base}.${ext}`);
// A file stem's node suffix, when its last dot-segment names a node in `nodes` (lowercased names).
export function splitNodeSuffix(stem, nodes) {
  const at = stem.lastIndexOf('.');
  const node = at > 0 ? stem.slice(at + 1) : '';
  return node && nodes.has(node.toLowerCase()) ? { base: stem.slice(0, at), node } : { base: stem, node: null };
}
export const mediaIndexFile = (node = syncNode()) => nodeFile('index', 'md', node);   // media/index[.<node>].md
// The live transcript: transcript[.<node>].md, a side room's transcript-<key>[.<node>].md.
export const transcriptFile = (key = null, node = syncNode()) => nodeFile(key ? `transcript-${sanitizeSlug(key)}` : 'transcript', 'md', node);
// The side-room key of one of this node's live side transcripts, else null.
export function sideTranscriptKey(name, node = syncNode()) {
  if (!node) return /^transcript-(.+)\.md$/.exec(name)?.[1] ?? null;
  const tail = `.${node}.md`;
  return name.startsWith('transcript-') && name.endsWith(tail) && name.length > 'transcript-'.length + tail.length
    ? name.slice('transcript-'.length, -tail.length) : null;
}
// A rolled transcript's archive stem (+ .md, or -N.md when taken). Sync: <live stem>.<yymmddhhmm>, the rotation
// time in the node's zone; legacy: <thread_id>[--<key>].
export function transcriptArchiveStem(key, at, { node = syncNode(), timeZone = ZONE, threadId = null } = {}) {
  if (!node) return key ? `${threadId}--${sanitizeSlug(key)}` : String(threadId);
  return `${transcriptFile(key, node).slice(0, -'.md'.length)}.${yymmddhhmm(at, timeZone)}`;
}
// Is `name`, a file of transcripts/, an archive of the live transcript `live` (a file name of the folder)? What rollTranscript
// made from it: its stem, then the stamp (transcriptArchiveStem), -N when taken; and, from before sync was on, the node-less
// <thread_id>[--<key>] (-N) of the chat it says. Not another node's, not another side room's, not a sync artifact.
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
// A retired thread's CLI store folder: <thread>/ in local/cli-stores (sync), <thread>.cli/ in transcripts/ (legacy).
export const cliStoreName = (threadId, node = syncNode()) => (node ? String(threadId) : `${threadId}.cli`);

// ── Member model (the Room's contribution gate) ─────────────────────────────
// A member is { kind, id, state }. `state` is the contribution gate, mirroring
// the per-chat auto-mode (GENOME §2.5): muted = nothing it says enters · mention
// = only @mentioning messages · active = everything. These primitives were moved
// here from src/rooms.mjs (Phase 1a) because they ARE part of the Room
// abstraction; that module and its roster-file model are gone (2026-08-09), so
// this is their ONE home.
// The member state IS the per-chat auto-mode (GENOME §2.5; operator 2026-06-15
// "one gate, zero loss"): the full 6-state enum so a brain member (incl. E) can
// carry its exact reply behavior. Canonical words keep the room vocabulary
// (active/muted) with the auto-mode tokens (on/mute) as aliases, so the seeding
// resolver can normalize an auto_e_mode straight into a member state losslessly:
//   muted          — nothing it contributes is emitted (still heard/logged)
//   off            — no participation at all (stronger than muted; cf C5.2)
//   mention        — replies only when @mentioned
//   mention-direct — replies only when addressed at the start / a reply to it
//   active         — replies on every turn ("on")
//   accum          — accumulate; reply on a batched cadence
export const ROOM_MEMBER_STATES = ['muted', 'mention', 'active', 'mention-direct', 'off', 'accum'];
export const ROOM_MEMBER_KINDS  = ['wa-group', 'tg-group', 'brain', 'shell', 'extension'];
// A CHAT member: its id is a chat id the relay sends to, and a line said there tunnels in (room-relay.mjs).
export const CHAT_MEMBER_KINDS  = ['wa-group', 'tg-group'];
export const DEFAULT_MEMBER_STATE = 'muted';

// Operator-friendly aliases for the member state — `on`/`unmute` read more
// naturally than `active`, etc. — all normalize to a canonical state. The
// auto-mode tokens (on→active, mute→muted) are aliases so an auto_e_mode maps in
// losslessly. Unknown → null.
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

// Recognized — useful for the CLI to know "this looks like a state word" before
// it commits to the parse (e.g. distinguishing a state token from a member id).
export function isMemberStateAlias(token) {
  return normalizeMemberState(token) !== null;
}

/**
 * The Room abstraction. Subclasses implement baseDir(); every path in the tree
 * derives from it, so adding a derived member here adds it to BOTH roots.
 */
export class Room {
  /** The root folder of this Room. Subclasses MUST implement this. */
  baseDir() {
    throw new Error('Room is abstract — baseDir() must be implemented by a subclass (ConversationRoom)');
  }

  // ── the identical tree (GENOME §2.5) ──────────────────────────────────────
  // The ROOM RUNG's key in config/rooms.yaml — `<surface>/<slug>`, the same
  // namespace listEntityDirs and the resolver already compute. DERIVED from
  // baseDir(), so every subclass (including a test's own) has one for free.
  // Operator 2026-08-24: a conversation folder belongs to the BEING and carries
  // no operator config; the rung moved to a registry file the operator owns.
  // A folder under the ROOMS root maps back to `room/<slug>`, one under the AGENTS
  // root to `agent/<name>` — the INVERSE of the one surface→root map above — so the
  // base cannot key such a folder as `../rooms/<slug>` (or `../agents/<name>`) and
  // silently lose the operator's block (2026-08-28; agent 2026-09-01). The three
  // roots are SIBLINGS under EGPT_HOME and relative() is segment-aware, so a folder
  // under one always relativizes to a `..`-prefixed path from the others (a sibling
  // that merely shares a prefix, `agents-archive/`, is not swallowed either): the
  // two tests are mutually exclusive and conversations/ stays the unconditional LAST
  // fallback. A folder under NO root (a test fixture in a temp dir) relativizes
  // against conversations/ exactly as before.
  ns() {
    const room = relative(ROOMS_ROOT, this.baseDir());
    if (room && !room.startsWith('..') && !isAbsolute(room)) return `room/${room.split(sep).join('/')}`;
    const agent = relative(AGENTS_ROOT, this.baseDir());
    if (agent && !agent.startsWith('..') && !isAbsolute(agent)) return `agent/${agent.split(sep).join('/')}`;
    return relative(CONVERSATIONS_ROOT, this.baseDir()).split(sep).join('/');
  }
  // First-class (I3). NOT a rolling window — nothing truncates or ages it out. It rotates with
  // the THREAD: a reset archives it into transcripts/ (2026-07-26). With sync on, transcript.<node>.md (2026-12-12).
  get transcriptPath() { return join(this.baseDir(), transcriptFile()); }
  // The PER-SURFACE transcript file inside this (shared) folder (operator 2026-10-03, /join
  // side-rooms). A `/join` side-room's chatId is an `aliasOf` the original, so it resolves to the
  // SAME canonical slug and therefore the SAME baseDir() — but the operator wants each surface's
  // LOG kept apart: transcript.md for the original chat, transcript-<key>.md for each side-room (each .<node> with sync on),
  // side by side in the ONE folder. `sideRoomKey` is the side-room's stored key — its sanitized
  // TITLE (operator 2026-10-04), decided once by /join and read off state by chatId, so it is
  // identical on the write path and every read path. (Sanitized again here — idempotent — so a
  // raw-title key is still filesystem-safe.) Null (the canonical chat) → transcript.md,
  // byte-identical to transcriptPath. baseDir()/media/thread are untouched: ONLY the filename is
  // per-surface. The files stay apart as LOGS; the accum of a chat and its SI+ side group (an alias
  // marked automatic) reads both (operator 2026-11-20, src/spine/accum.mjs).
  transcriptPathFor(sideRoomKey = null) {
    return join(this.baseDir(), transcriptFile(sideRoomKey));
  }
  // transcripts/<transcriptArchiveStem> — + .md, or -N.md when taken (rollTranscript).
  transcriptArchiveBase(sideRoomKey, at, threadId) { return join(this.transcriptsDir, transcriptArchiveStem(sideRoomKey, at, { threadId })); }
  get renamesLogPath() { return join(this.baseDir(), nodeFile('renames', 'log')); }
  get mediaDir()       { return join(this.baseDir(), 'media'); }           // per-room downloads (C2)
  get mediaIndexPath() { return join(this.mediaDir, mediaIndexFile()); }
  get filesDir()       { return join(this.baseDir(), 'files'); }           // operator /inject — the shared shelf
  // The SHARED directive layers (NN-*.md: actions, pointers, rules) copied here for local
  // consult by a brain confined to this folder. RENAMED from identity.d/ on 2026-09-10
  // (operator: "models get fed their identity in the beginning and on compaction, but the
  // file is not placed in identity.d. that folder needs to change name. directives/ ?") —
  // the personality layer is FED in context and never written here, so the old name
  // described a file that was not in the folder. ONE folder per room, not one per agent:
  // with the only per-agent layer gone from disk there is nothing left to split.
  get directivesDir()  { return join(this.baseDir(), 'directives'); }      // NN-*.md the room's brain(s) can re-read
  get configCardPath() { return join(this.directivesDir, nodeFile('config.readonly', 'yaml')); }   // being-config-card.mjs
  get scriptsDir()     { return join(this.baseDir(), SCRIPTS_DIR); }         // *.x.md TEXTECUTABLES the room's brain(s) can be asked to carry out
  get transcriptsDir() { return join(this.baseDir(), 'transcripts'); }     // finished threads: archived here when the thread changes (transcriptArchiveBase)
  // The being's OWN surface — whatever it is working on right now, in the open (operator
  // 2026-09-20: "perhaps in a conversations/<slug>/{desktop, transcripts, media,
  // directives...}/ folder as part of Room. I think it would help the model feel more at
  // home"). Every other folder here belongs to someone else or to a process: media/ is what
  // the chat sent, files/ is the operator's shelf, directives/ and scripts/ are given to it,
  // transcripts/ is its past. Nothing was the being's own working space, so it had none.
  //
  // IT IS THE CONVERSATION FOLDER, NOT THE WINDOWS PROFILE, and that was a ruling, not a
  // detail. A sandboxed turn runs as a leased pool account whose profile is SCRATCH —
  // sandbox-logon-launcher.ps1 empties it on every lease acquire — and which is not the cwd
  // and not reachable from the conversation. A Desktop there would be wiped between turns and
  // invisible from where the being actually works. Here it is the cwd, it is durable, and it
  // is the one directory a confined being can always write.
  get desktopDir()     { return join(this.baseDir(), 'desktop'); }         // the being's own working surface — its, not a process's
  // WHAT LEAVES THE ROOM — and ONLY what, never where (operator 2026-09-22). A sandboxed being
  // runs as a leased pool account: the destination it was asked to deliver to (a Google Drive
  // folder on the operator's own session, on a FAT32 volume with no ACLs to grant and no drive
  // letter in that account's session) is not merely unreadable to it, it is ABSENT from its
  // world. There was no permission to grant, so the copy moved to the side that already has one:
  // the spine, running as the operator, drains this folder to a destination the OPERATOR
  // configured (config/rooms.yaml, a file the being cannot write — see src/room-outbox.mjs).
  //
  // THE FOLDER IS THE WHOLE INTERFACE, and that is what makes it safe. The being chooses which
  // files go in it; it can never name, influence or escape where they go, because the
  // destination never travels through anything it wrote. An emptied outbox is also the shared
  // record: what is still sitting here is what has NOT been delivered, and both the being and
  // the operator read that off the same folder.
  get outboxDir()      { return join(this.baseDir(), 'outbox'); }          // files the being is handing OUT — the spine drains it to the operator's destination
  // THE BEING'S OWN SCHEDULE (operator 2026-09-25: "please add the possibility for beings to write
  // their own heartbeat … maybe a heartbeats/ with the different yaml files"). One <name>.yaml per
  // beat, read by the config resolver's walk (src/spine/config-resolver.mjs readHeartbeatFiles) as
  // one more contributor to this entity's heartbeats. Being-writable, so whatever it schedules runs
  // BOXED or not at all — a command in the conversation's box, a turn only into a boxed being
  // (src/spine/heartbeat-loader.mjs, operator 2026-09-28).
  get heartbeatsDir()  { return join(this.baseDir(), HEARTBEATS_DIR); }    // one <name>.yaml per beat — a being's own, run boxed or not at all
  // THE BEING'S OWN SSH KEYS (operator 2026-10-04). The analog of desktop/ for ~/.ssh: a home-like
  // folder that belongs in the conversation tree, not the scratch pool profile. A sandboxed turn runs
  // as a leased pool account whose ~/.ssh is WIPED on every lease (sandbox-logon-launcher.ps1), so a
  // key kept there vanishes between turns. Kept HERE it is PERSISTENT — the conversation folder
  // survives lease rotation and is re-ACL'd to each lessee — and backup-excluded (the FFS Drive backup
  // now skips *\.ssh\), so keys and known_hosts live where the being works and never leak into backup.
  get sshDir()         { return join(this.baseDir(), '.ssh'); }            // the being's own ssh keys — persistent and backup-excluded, unlike the pool home's ~/.ssh
  get localDir()       { return join(this.baseDir(), 'local'); }           // node-only, rebuildable: clones, node_modules, venvs, browser profiles, caches
  get cliStoresDir()   { return SYNC ? join(this.localDir, 'cli-stores') : this.transcriptsDir; }        // a retired thread's CLI store, cliStoreName (commands.moveCliStore)
  get directivesBakDir() { return SYNC ? join(this.localDir, 'directives.bak') : join(this.directivesDir, '.bak'); }   // a replaced directives/ copy (seedIdentityLayers)

  // ── the tree, ENSURED (ONE owner) ─────────────────────────────────────────
  // The list used to be written out twice — /rooms create's mkdir loop (spine/commands.mjs)
  // and seedIdentityLayers (conversations-state.mjs) — and the two copies had ALREADY
  // drifted: create made media/ + files/, seeding did not, so a NamedRoom's identity.d was
  // born empty while a conversation's was seeded, and a conversation never got the shelf.
  // The list lives HERE now, beside the getters that define it: one edit gives BOTH
  // implementations the folder, which is the whole point of the abstraction (operator
  // 2026-07-26: "the work is for the Room abstraction, it is then for free in a room or
  // conversation on any network").
  //
  // transcripts/ JOINED the list on 2026-07-26, which is what ENDS that dead end: it is where
  // a changed thread's transcript.md gets archived (conversations-state.rollTranscript — see
  // its header, not wired yet), so the pointers card lands E in a folder that exists.
  //
  // ALL SEVEN dirs, for both roots. media/ and files/ were NamedRoom-only in practice, but a
  // conversation IS a Room: the shipped pointers card already tells every brain to look in
  // ./media/, and /inject's shelf must land somewhere in a conversation too. An empty folder
  // is the honest answer ("nothing here yet") — the same reasoning that created scripts/
  // eagerly; a card naming a folder nothing creates is the ./transcripts/ dead-end of
  // 2026-07-25.
  //
  // desktop/ JOINED on 2026-09-20 and rides exactly the same reasoning transcripts/ did: it is
  // created eagerly, for every room and every conversation, so that the pointers card can name
  // a folder that is really there. An existing conversation picks it up on its next turn —
  // seedLayers calls ensureTree on every turn, not only at kickoff — so there is no migration
  // and no second code path.
  //
  // outbox/ JOINED on 2026-09-22 on exactly that reasoning again, and it needs it MORE than
  // desktop/ did: a being confined to this folder cannot mkdir its way out of a missing one, and
  // the drain deliberately creates NOTHING (not the outbox, not the destination) — so if the
  // tree did not make it eagerly, the one folder the feature is addressed at would not exist
  // until someone made it by hand. Created for every room and every conversation whether or not
  // a destination is configured: an empty folder is the honest "nothing pending here".
  //
  // heartbeats/ JOINED on 2026-09-25 for the pointers card's sake: a being told it has a
  // schedule folder must find one there.
  //
  // .ssh/ JOINED on 2026-10-04 on exactly desktop/'s and heartbeats/' reasoning: a sandboxed being's
  // pool home ~/.ssh is wiped each lease, so the ssh keys the pointers card names must live in a folder
  // that is really here and persists — created eagerly for every room and every conversation.
  //
  // local/ JOINED on 2026-12-12, with sync on only: the folders are shared between nodes; what only this
  // node can use (clones, node_modules, venvs, browser profiles, caches) goes here, and the card says so.
  treeDirs() {
    return [this.baseDir(), this.mediaDir, this.filesDir, this.directivesDir, this.scriptsDir, this.transcriptsDir, this.desktopDir, this.outboxDir, this.heartbeatsDir, this.sshDir, ...(SYNC ? [this.localDir] : [])];
  }

  // Create the tree. Idempotent (mkdir -p on every call). `io.mkdir` is the seam both
  // callers already thread so their tests stay in-memory; absent, real fs/promises.
  // Deliberately does NOT swallow: /rooms create wants an fs failure to reach the operator,
  // and seedIdentityLayers already runs inside its own never-throw try/catch — so error
  // behavior at each call site is exactly what it was.
  async ensureTree({ io = {} } = {}) {
    const mkdirFn = io.mkdir ?? mkdir;
    for (const dir of this.treeDirs()) await mkdirFn(dir, { recursive: true });
  }

  // ── config.yaml (shared with the heartbeat + transcription services) ───────
  // Read the whole config.yaml as a plain object ({} when absent/malformed).
  // This file is the NEAREST rung of the config resolver (src/spine/config-resolver.mjs):
  // config/config.yaml < config/conversations.yaml < THIS. `members:` is the one block with
  // no rung above it, which is why this reader still opens the file directly — there is
  // nothing to layer, and reading through the resolver's cached set would only add
  // staleness between a /members write and the next read.
  async loadConfig() { return readRoomConfig(this.ns()); }

  // Write a single top-level block WITHOUT clobbering the operator's other blocks
  // or their comments: edit via the YAML Document API (comment-preserving) and
  // round-trip. mkdir the room folder first so a never-seen room can be written.
  async _setConfigBlock(key, value) {
    // The FOLDER still IS the room — /rooms members and friends test existence
    // with stat(baseDir()). Writing the rung no longer touches the folder, so
    // materialize it here as the config write used to.
    await mkdir(this.baseDir(), { recursive: true });
    await setRoomConfigBlock(this.ns(), key, value);
  }

  // ── members (the Room's contribution roster) ───────────────────────────────
  // members[] = [{ kind, id, state }]. Normalized on read; unknown kind → brain,
  // unknown state → DEFAULT_MEMBER_STATE. Extra per-member fields (brain/options/
  // emoji/bio) are preserved verbatim.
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

  // Add or update a member (by id). Persists; preserves sibling config blocks.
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

  // Change ONLY a member's state (its contribution mode), preserving every other
  // field — kind, id, and the brain extras (adapter / url / targetId). setMember
  // defaults an omitted state to muted, so a mode flip must NOT go through it (that
  // would clobber the state you're trying to keep for the OTHER fields); this touches
  // state alone. Errors if no member has that id. Returns the roster.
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

  // Remove a member by id. Returns true iff one was removed.
  async removeMember(id) {
    const doc = await this.loadConfig();
    if (!Array.isArray(doc.members)) return false;
    const next = doc.members.filter((m) => m && String(m.id) !== String(id));
    if (next.length === doc.members.length) return false;
    await this._setConfigBlock('members', next);
    return true;
  }

  // ── radio (WhatsApp-voice-note-to-station relay, config + command only) ────────────
  // Set (or clear, via a falsy radioName) the ONE key `/radio` owns: radio.join, the
  // radio (a key in this node's radio_service map, config/config-schema.mjs) THIS room
  // relays to. Preserves every other key in the `radio:` block — especially `hosts`
  // (sender-id -> station-speaker name), which is operator-maintained by hand and must
  // NEVER be written by this command. Used for both /radio join (radioName = the radio
  // being joined) and /radio leave (radioName = null).
  async setRadioJoin(radioName) {
    const doc = await this.loadConfig();
    const radio = (doc.radio && typeof doc.radio === 'object') ? { ...doc.radio } : {};
    if (radioName) radio.join = radioName; else delete radio.join;
    await this._setConfigBlock('radio', radio);
  }

  // ── resolver ──────────────────────────────────────────────────────────────
  /** THE Room constructor: a Room is always (surface, slug). */
  static forChat(surface, slug) { return new ConversationRoom(surface, slug); }
}

/**
 * A conversation: the Room a surface chat IS. Roots at
 * ~/.egpt/conversations/<surface>/<sanitizeSlug(slug)>/ — except surfaces `room`
 * and `agent`, which root at ~/.egpt/rooms/<sanitizeSlug(slug)>/ and
 * ~/.egpt/agents/<sanitizeSlug(slug)>/ (the surfaces that do not arrive through
 * Beeper). An operator-named room is one of these on surface `room`, and an
 * agent's own conversation one on surface `agent`: same kind, same tree, same
 * members, different root.
 */
export class ConversationRoom extends Room {
  constructor(surface, slug) {
    super();
    this.surface = surface;
    this.slug = slug;
  }
  // THE surface→root decision, made once, here (see the map at the top of the
  // file). A room — and an agent — differs from every other chat in this ONE
  // expression and nowhere else.
  baseDir() {
    const slug = sanitizeSlug(this.slug, SLUG_MAX);
    return this.surface === 'room'  ? join(ROOMS_ROOT, slug)
         : this.surface === 'agent' ? join(AGENTS_ROOT, slug)
         : join(CONVERSATIONS_ROOT, this.surface, slug);
  }
  // From (surface, slug) DIRECTLY, never derived from baseDir(): a Room whose
  // folder is not under EGPT_HOME (a test fixture in a temp dir) would otherwise
  // relativize to `../../tmp-xxxx/conv` and write junk rows into rooms.yaml.
  ns() { return `${this.surface}/${sanitizeSlug(this.slug, SLUG_MAX)}`; }
}
