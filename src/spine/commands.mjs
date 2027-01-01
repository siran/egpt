// commands.mjs — runs slash commands, so they are never sent to a being: node lifecycle (restart, upgrade), beings
// (/agents), rooms and members, side groups (split, send, end), browser and login, config and status. isCommand
// says which lines are commands and who may run them; run does them. The command registry is src/interpreter.mjs.
import { operatorHeadOf } from '../bridges/peer-relay.mjs';
import { RETHREAD_NOTE } from '../transcript-log.mjs';
import { FOREVER } from '../flood-ban.mjs';
import { lifecycleExit, lifecycleForce } from './ingest.mjs';
import { isAutoMode, AUTO_MODES, DEFAULT_AUTO_MODE } from '../auto-mode.mjs';
import { patchBeing, patchContact, deleteBeing, getContact, getBeing, recordThread, forkContact, forkKeyOf, stampThreadId, aliasContact, dropContact, aliasTargetOf, residentsOf, answersIn, resolveTarget, resolveChoose, choiceRefusal, targetLabel, MSG_SKIP_SURFACES, defaultBeingOf, setAliasMouthChat, slugDir, statsPath, conversationPathOf, seedIdentityLayers, skeletonIdentityFiles, slugSuffix, rollTranscript, fixedSlugFor, mutateState, DETERMINISTIC_MODEL, DETERMINISTIC_EFFORT, DEFAULT_ALLOWED_TOOLS, LOBBY_SLUG } from '../conversations-state.mjs';
import { stripFrontMatter } from '../transcript-meta.mjs';
import { scopePinOf } from './identity-scope.mjs';
// The one formula for a sandboxed being's CLI store, from the module that creates it (see moveCliStore).
import { jsonlStoreDirOf } from '../sandbox-cli-session.mjs';
import { coerceAllowedTools, resolveDefaultBrainDef, resolveBeingDef } from './brainpool.mjs';
import { loadPermissionLevel, ACCESS_LEVELS, isAccessLevel } from './permission-levels.mjs';
// Handles resolve through the router's own scan, the one a typed @mention goes through.
import { addressed, addressableTokens, addressingView, adminChatIdsOf, agentsInChat, fallbackWake, isKnownSender, isOwner, mayWake, wakeTokens, voiceWakeTokens } from './router.mjs';
import { superChannelAlive, resolveMode } from './gating.mjs';
import { stat as fsStat, readFile as fsReadFile, writeFile as fsWriteFile, mkdir as fsMkdir, readdir as fsReaddir, rm as fsRm, rename as fsRename } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID, randomInt } from 'node:crypto';
import { join, basename, dirname, sep, relative } from 'node:path';
import * as YAML from 'yaml';
import { EGPT_HOME } from '../egpt-home.mjs';
import { shortChatId } from '../bridges/chat-id.mjs';
import { isOpenConnector } from '../bridges/mcp.mjs';
import { closestNames } from '../text-similarity.mjs';
import { ownNodeNamesOf, knownNodeNames, fromOtherNode } from './node-names.mjs';
import { Room, ROOMS_ROOT, transcriptFile, cliStoreName } from '../room-core.mjs';
import { SHELL_SURFACE, surfaceOf as surfaceOfNetwork } from './identity.mjs';
// For reads of a room, which must not mint one (see roomOnDisk). The /rooms verbs pass the raw string.
import { sanitizeName, sanitizeSlug } from '../sanitize.mjs';
import { loadAdapters as defaultLoadAdapters, matchAdapter } from '../adapters/registry.mjs';
import { agentPaths } from '../mesh/relay.mjs';
import { compactionTargets, dueForCompaction, windowForModel, compactionPolicy, compactionOverrideOf, findSessionFile } from '../tools/compact-being.mjs';
import { fill, logLine } from '../tools/template.mjs';
import { SECRET_NAME_RE } from '../secrets.mjs';
import { compactionRatio } from './compaction.mjs';
import { NODE_FILE, REGISTRY_FILE } from './config-resolver.mjs';
import { CONFIG_YAML_PATH, writeConfigKey, beeperBlockOf } from '../tools/config-io.mjs';
import { isRestartKey } from './config-swap.mjs';
import { resolveConfigKey } from '../../config/config-schema.mjs';
import { createCdpClient, createChannelTransport } from '../tools/cdp.mjs';
import { resolveBrainProfile, chromePipeArgs, chromePlainArgs, stampGroupProfile, profileHolder as defaultProfileHolder, killProcessTree as defaultKillProcessTree, chromeProcesses as defaultChromeProcesses, cmdUsesProfile } from '../tools/chrome-launcher.mjs';
import { connectChromeHost } from '../chrome-host.mjs';
import { linkOf, GRACE_MS, IDLE_MS } from '../tools/screen-tunnel.mjs';
import { appPublicUrl } from '../tools/front-door.mjs';
import { admitLaunch, estimateChromeBytes, BRAIN_GROUP, SHARED_GROUP, isSafeGroupName, chromeConversationOf } from './chrome-pool.mjs';
import { freemem } from 'node:os';
import { helpText, COMMAND_SET, parseBeingCommand } from '../interpreter.mjs';
import { uploadNote, radioNoteFilename, pickSpeaker } from '../radio-relay.mjs';
import { stripNodeSignature, stripRenderedNodeSignature, decodeChatCanary } from '../node-signature.mjs';
import { bodyForMessageId } from '../transcript-log.mjs';
import { htmlToMarkdown } from '../html-to-markdown.mjs';
import { readRoomConfig, readBrowserGroups, setBrowserGroup, renameBrowserGroup, readBrowserColors } from '../rooms-file.mjs';
import { hhmm, dayBoundary } from '../dispatch-line.mjs';
import { statCache } from '../stat-cache.mjs';

// The Chrome profile to launch: whichever existing one is signed in to an AI site, else the default.
// Scanned once at load; rooted at EGPT_HOME. See src/tools/chrome-launcher.mjs.
export const CHROME_BRAIN_PROFILE = resolveBrainProfile();

// Memory admission for a Chrome launch; config chrome.launch_estimate_mb and chrome.memory_margin_mb override.
const CHROME_LAUNCH_ESTIMATE_MB = 500;
const CHROME_MEMORY_MARGIN_MB = 1024;
const BROWSER_IDLE_MINUTES = 30;   // chrome.idle_minutes: a screen link closes after this long with no browser use; 0 / "keep" = never
const IDLE_SWEEP_MS = 30_000;
const MB = 1024 * 1024;

// Working set of a pid in bytes, or null when unreadable (a null sample is dropped, never counted as 0).
function defaultRssOf(pid) {
  if (!pid) return null;
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true }).stdout || '';
      const m = out.match(/"([\d.,]+)\s*K"\s*$/m);
      return m ? Number(m[1].replace(/[.,]/g, '')) * 1024 : null;
    }
    const out = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '';
    const kb = Number(String(out).trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch { return null; }
}

// The --user-data-dir of a launch: the one place the profile is decided.
// `conversation` is chromeConversationOf's { key, name, group }. No conversation, or the `brain` group:
// config chrome.profile_dir (the signed-in profile beings are told to drive), else CHROME_BRAIN_PROFILE.
// Another group: a sibling folder named after it. Missing or unsafe group name: null, never brain.
export const chromeProfileOf = (c, conversation) => {
  const legacy = c?.chrome?.profile_dir || CHROME_BRAIN_PROFILE;
  if (!conversation || conversation.group === BRAIN_GROUP) return legacy;
  return isSafeGroupName(conversation.group) ? join(dirname(CHROME_BRAIN_PROFILE), conversation.group) : null;
};
// The profile /login reads a saved password from. login.chrome_profile_path overrides the brain's only;
// no group: null, nothing is read.
export const loginProfilePathOf = (c, conversation) =>
  ((!conversation || conversation.group === BRAIN_GROUP) && c?.login?.chrome_profile_path) || chromeProfileOf(c, conversation);
// null lets chrome-launcher run its own per-platform search.
const chromeBinOf = (c) => c?.chrome?.bin || null;

// A room gets no config file of its own: its rung is the `<surface>/<slug>` row of config/rooms.yaml.
// Member-mode words of the command surface <-> the stored auto-mode tokens. Other stored tokens render as
// themselves and cannot be set by disable|mention|all.
const MODE_TO_STATE = { disable: 'muted', mention: 'mention', all: 'active' };
const STATE_TO_MODE = { muted: 'disable', mention: 'mention', active: 'all' };
const MODE_GLOSS = { disable: 'receives nothing', mention: 'reached only when @mentioned', all: 'receives every message' };
// chatgpt-cdp is addressed as chatgpt.
const shortAdapterId = (name) => String(name).replace(/-cdp$/i, '');
const hostOf = (url) => { try { return new URL(String(url)).host; } catch { return String(url ?? ''); } };

// Room names: the subfolders of the rooms root. A missing root yields [].
function defaultListRoomNames() {
  try {
    return readdirSync(ROOMS_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch { return []; }
}

const CCODE = 'ccode';

// Tabs /chrome lists before "+N more".
const CHROME_TAB_LIMIT = 5;
// A sign-in window's page: http(s) or about:, a bare host as https. Never a Chrome switch.
const signinUrlOf = (raw) => {
  try { const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`); return /^(https?|about):$/.test(u.protocol) ? u.href : null; }
  catch { return null; }
};
// A dot, a slash or a scheme: a url, never a group name.
const urlShaped = (s) => /[./]|^[a-z][a-z0-9+.-]*:/i.test(s);
function defaultProfileFolders() {
  try { return readdirSync(dirname(CHROME_BRAIN_PROFILE), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return []; }
}
const trunc = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// "2h13m" / "13m05s" / "42s".
function humanizeUptime(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

// A reply must never begin with '/': on a shared account another node would read it as a command, and two
// nodes answer each other forever. A leading command token is wrapped in backticks.
const quoteLeadingCommand = (text) => String(text ?? '').replace(/^\/([a-z0-9_-]*)/i, '`/$1`');

// Commands anyone in a chat may run: config.yaml public_commands, or the chat's conversations.yaml list,
// which replaces it. The rest are for the node's allowed users.
const PUBLIC_COMMANDS_DEFAULT = ['split', 'send', 'end', 'side', 'secret'];
// Bare /agents: a non-operator gets agentsPublic where public_commands lists agents.
const AGENTS_BARE_CMD = /^\/agents\s*$/i;
// /<handle> super <message>: a turn of the chat's superintendent, agents.super.
const SUPER_CMD = /^\/super\b/i;
// The only commands a being's own signed line runs (commandOf reads them; isCommand holds each one's rule).
const BEING_LINE_CMDS = new Set(['/super', '/msg']);
const TIMELINES_ALL_RE = /^\/timelines(?:[ \t]+([\s\S]*))?$/i;   // the bare form every node answers
const SUPER_BEING = 'super';
// The public list's words for a reply mode; 'off' has none (that being is not listed).
const PUBLIC_MODE_WORDS = {
  on: 'answers everything', auto: 'answers everything',
  mention: 'answers only when called', accum: 'answers only when called',
  'mention-direct': 'answers only when called at the start of a message',
  mute: 'only logs the chat, never answers',
};

// /recap's listing: one line per backlog message, in time order, the day said once where it changes.
// Never called with an empty list.
const RECAP_BODY_CHARS = 100;
function recapText(messages, timeZone) {
  const lines = [`${messages.length} message${messages.length === 1 ? '' : 's'} in the backlog:`];
  let day = null;
  for (const m of [...messages].sort((a, b) => a.ts - b.ts)) {
    const d = dayBoundary(m.ts, timeZone);
    if (d !== day) { lines.push(d); day = d; }
    const body = String(m.body ?? '').replace(/\s+/g, ' ').trim();
    lines.push(`${m.sender} (${hhmm(m.ts, timeZone)}): ${body.length > RECAP_BODY_CHARS ? `${body.slice(0, RECAP_BODY_CHARS)}…` : body}`);
  }
  return lines.join('\n');
}

// Command grammar: /<command> <verb> [<value>] <target> [<conversation>]. Plural command word; every
// verb's arity is fixed and its value comes from a closed set.
//   /agents <handle>|force all [<conv>]                       status
//   /agents refresh|rethread|reset|compact|stop <handle>|force all [<conv>]
//   /agents mode <mode> <handle>|force all [<conv>]
//   /agents access_level <level> <handle>|force all [<conv>]
// The object-first order (`/agents e rethread`) is detected and refused with the right line.
//
//   refresh   re-feed identity + directives into the running thread; context untouched
//   rethread  new thread; transcript.md moves to transcripts/, the folder stays
//   reset     the whole folder moves to conversations/archive/, a pristine one is minted
//
// `restart` parses but is refused by name: it means restarting the node process, and left unparsed it
// would be read as a handle.

export const AGENT_SUB_ARITY = { refresh: 0, rethread: 0, reset: 0, compact: 0, stop: 0, mode: 1, access_level: 1, restart: 0 };
// Refused verbs: verb -> the one to type instead.
export const RETIRED_AGENT_SUBS = { restart: 'rethread' };
// Verbs that still work under another name. `auto` is also a mode value, hence `mode`.
export const AGENT_SUB_ALIASES = { auto: 'mode' };
const canonicalAgentSub = (verb) => AGENT_SUB_ALIASES[verb] ?? verb;
// Verbs that act: what operator-facing text may list.
const LIVE_AGENT_SUBS = Object.keys(AGENT_SUB_ARITY).filter((v) => !Object.hasOwn(RETIRED_AGENT_SUBS, v));
export const AGENTS_USAGE = `usage: /<handle> agents [<verb>] [<value>] [<handle>|force all [<conversation>]] — verbs: refresh | rethread | reset | compact | stop | mode <${AUTO_MODES.join('|')}> | access_level <${ACCESS_LEVELS.join('|')}>. A verb with no target acts on the being the command was typed to. \`/<handle> agents <handle>|force all\` shows status; bare \`all\` is refused. <conversation> is the rest of the line, spaces and all: \`/e agents refresh e eGPT Rodz Lola An\`.`;

// Splits /agents args into { args: [handle, verb, value], slug }, or { retired } for the object-first order.
//
// The conversation is everything after the handle (names carry spaces). `force all` is one target.
const FORCE_ALL = 'force all';
const targetAt = (args, i) => (args[i]?.toLowerCase() === 'force' && args[i + 1]?.toLowerCase() === 'all'
  ? { handle: FORCE_ALL, slug: args.slice(i + 2).join(' ') || null }
  : { handle: args[i], slug: args.slice(i + 1).join(' ') || null });
export function normalizeAgentsArgs(args) {
  const verb = canonicalAgentSub(args[0]?.toLowerCase());
  if (verb && Object.hasOwn(AGENT_SUB_ARITY, verb)) {
    const takesValue = AGENT_SUB_ARITY[verb] === 1;
    const value = takesValue ? args[1] : undefined;
    const { handle, slug } = targetAt(args, takesValue ? 2 : 1);
    return { args: [handle, verb, value], slug };
  }
// No leading verb: the bare status form (`<handle> [<conv>]`) or the object-first order.
  const second = canonicalAgentSub(args[1]?.toLowerCase());
  if (second && Object.hasOwn(AGENT_SUB_ARITY, second)) {
    return { retired: { handle: args[0], verb: args[1], rest: args.slice(2) } };
  }
  const { handle, slug } = targetAt(args, 0);
  return { args: [handle], slug };
}

// The surface is plural (/agents, /rooms, /members); a singular is answered with a question, not aliased.
export const PLURAL_OF = { agent: 'agents', room: 'rooms', member: 'members' };
export const SINGULAR_CMD = /^\/(agent|room|member)(?:=\S+)?(?:\s+[\s\S]*)?$/i;

// /split forks the chat into a side group with its own entry and threads in the original's folder.
// /send relays a replied-to message back to the original chat. /end archives the side group.
// The user-facing texts are in config; these are the fallbacks when a key is unset.
export const SPLIT_PLACEHOLDER_DEFAULT = '🍴🤖 ...';
// A chat with a link (a Telegram topic) is opened, not joined: /split answers with the link.
export const SPLIT_LINK_DEFAULT = '🍴 the fork is here: {link}';
export const GROUP_TITLE_DEFAULT = '{group}-{name}';
// Prefix of every side group's title; config group_title_prefix replaces it ("" = none).
export const SIDE_GROUP_PREFIX = 'SI+';
// reply_in_side_group: truthy word → true ("SI+<group>"), falsy or empty → false, other string → the title.
const replyInSideGroupOf = (v) => {
  if (v === true || v === 1) return true;
  const s = typeof v === 'string' ? v.trim() : '';
  if (['true', 'yes', 'on', '1'].includes(s.toLowerCase())) return true;
  return ['false', 'no', 'off', '0', ''].includes(s.toLowerCase()) ? false : s;
};
// Does the node default (config reply_in_side_group) give this chat an SI+ group? Only a group chat whose
// entry says nothing; never a 1:1, an alias or fork entry, or Telegram. `group` comes from the chat type.
export const sideGroupByDefault = (entry, { surface, group }, config = {}) =>
  replyInSideGroupOf(config?.reply_in_side_group) === true && entry?.reply_in_side_group == null
  && !entry?.aliasOf && !entry?.parent_chat && group === true && surface !== 'telegram';
// /send posts as the operator (primary) unless config send.post_back_from says 'secondary'.
export const SEND_POST_BACK_FROM_DEFAULT = 'primary';
// config send.origin (auto | always | never) and send.origin_template ({group} = side group title).
export const SEND_ORIGIN_DEFAULT = 'auto';
export const SEND_ORIGIN_TEMPLATE_DEFAULT = '↪ from {group}:\n';
// config split.opener: posted into a new side group, because Beeper hides a chat with no messages.
export const SPLIT_OPENER_DEFAULT = '🍴 Fork of {group} — a diverging copy: same agents, its own thread from here. Reply /{handle} send to a message to copy it back to the original chat; /{handle} end to close.';
// The automatic group's opener: /end is off there.
export const AUTO_OPENER = '🔗 Side-room of {group} — same agents, same conversation. Reply /{handle} send to a message to copy it back to the original chat.';
// How long the mouth's copy of the opener may take to reach its account.
const OPENER_COPY_MS = 5000;

// Each claude-code jsonl record carries the sessionId and cwd of its conversation; a raw copy under a new
// id resumes as a blank session. Rewrites those two fields per line; a line that is not JSON passes verbatim.
export function rewriteForkSessionJsonl(raw, { sessionId, cwd = null }) {
  return String(raw).split('\n').map((line) => {
    if (!line) return line;
    let rec;
    try { rec = JSON.parse(line); } catch { return line; }
    if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
      if ('sessionId' in rec) rec.sessionId = sessionId;
      if (cwd != null && 'cwd' in rec) rec.cwd = cwd;   // a fork in its parent's folder keeps the cwd
    }
    return JSON.stringify(rec);
  }).join('\n');
}

// The mouth is addressed from the primary account's roster by phone number only (idKey in
// src/bridges/beeper.mjs; its @mouth-acct id does not work from there). Digits, or null for any other id.
function phoneDigitsOf(v) {
  const s = String(v ?? '').trim();
  const d = s.replace(/\D/g, '');
  return (/^\+?[\d\s().-]+$/.test(s) && d.length >= 7) ? d : null;
}

export function createCommands({
  getConfig = () => ({}),
  floodBan = null,   // media-flood auto-ban (flood-ban.mjs), the instance the bridges observe into; null → /ban, /bans, /unban say not wired
  banFind = null,   // /ban <name>: (chat ids, name or id) → matching recent senders (ban-limb.mjs); null → not wired
  background = null,   // the node's background-work registry, listed by the operator's bare /agents
  beeperUpdate = null,   // /update beeper (tools/beeper-update.mjs); null → not wired
  secretLink = null,   // /secret: the secrets page's link and confirm (http-secrets.mjs); null → not wired
  appDevices = null,   // /pair, /devices: the app limb's paired devices; null → not wired
  migrate = null,   // /migrate: (args) => { exitCode, out, … }; null → not wired
  send: rawSend,                         // (chatId, text) -> deliver a plain system reply
  msgAsk = null,   // /msg in a being's line: ({ ev, being, term, text, replyTo }) → { error } | { asked | sent, name }, the operator's yes first (msg_approval); null → sent at once
  exit = (code) => process.exit(code),
  writeRewindTarget,
  seedOf = () => null,   // (ev) → what a chat with no entry yet will be created with
  loadState = null, writeState = null,   // conv-state IO — lets /agents mode persist a mode
  brains = null,   // the brain registry, to resolve a being's live definition
  // scopeOf and evictWarm are the same brain instance turns use, so a command resolves a being's address and
  // warm session as its turn will. Without them a conversation is its own scope and nothing is evicted.
  scopeOf = null,   // (being, ev) → { surface, chatId } where this being's instance lives (a `wa-group` member resolves to its room)
  evictWarm = () => {},   // (being, ev) → drop the being's warm session so a new access level takes effect
  // /agents compact|stop.
  compactBeing = () => ({ ok: false, reason: 'compaction is not wired on this node' }),   // (being, ev, { sessionId }) -> { ok, reason } | { ok, inFlight, done }
  stopBeing = async () => ({ stopped: false, reason: 'not wired on this node' }),         // (being, ev) -> { stopped: false|'interrupt'|'evict' }
  configPath = CONFIG_YAML_PATH,   // where /config <key>=<value> writes
  io = {},   // { stat, readFile, writeFile, mkdir, readdir, rm }
  // /login <site>: returns an outcome (logged-in | needs-2fa | captcha-posted | failed | no-credential),
  // never a credential.
  requestLogin = null,
  // Saved room names, and the web-brain adapters (config/brains/*-cdp.mjs).
  listRoomNames = defaultListRoomNames,
  loadAdapters = defaultLoadAdapters,
  // (surface, chatId) → the conversation's Room. Boot injects the resolver the room relay reads members
  // through, so /members writes where the relay reads. Also how a named room is created (surface `room`);
  // reads use roomOnDisk, which mints nothing. The default only finds a known chat.
  resolveConvRoom = async (surface, chatId) => {
    if (!loadState) return null;
    try { const slug = getContact(await loadState(), surface, chatId)?.slug; return slug ? Room.forChat(surface, slug) : null; }
    catch { return null; }
  },
  // (surface, chatId) → { slug, room, path } of this conversation's transcript file, so a quoted message is
  // looked up in a side room's own transcript-<key>.md. Null → room.transcriptPath.
  transcriptTarget = null,
  // Chat name → chat id, for `/members add group <name>`. Null → that form refuses: a raw name stored as an
  // id fails silently at relay time.
  resolveChatId = null,
  // The bridge's chat list: only to suggest near-miss names and to name wa-group members in messages,
  // never to resolve an argument into a member id.
  listChats = null,
  // Root of the sandboxed CLI stores (~/.egpt-jsonl), for /agents rethread and reset.
  jsonlStoreRoot = null,
  claudeProjectsRoot = null,   // ~/.claude/projects, for /split's copy of an unboxed thread
  now = () => Date.now(),
  // Group-Chrome pool. chromeHost is the S1 daemon that launches and holds every pipe Chrome (null → no
  // browser); profileHolder says whether another Chrome holds a profile; freeMem/rssOf feed the admission.
  chromeHost = connectChromeHost(),
  // Run by the Session 0 service: no desktop, so no browser until someone logs in.
  inSession0 = process.env.EGPT_SUPERVISED === '1' && String(process.env.EGPT_SESSION1 ?? '').trim() !== '1',
  profileHolder = defaultProfileHolder,
  killProcessTree = defaultKillProcessTree,   // injectable so tests never kill a real pid
  chromeProcesses = defaultChromeProcesses,
  freeMem = () => freemem(),
  rssOf = defaultRssOf,
  platform = process.platform,   // memoryOf is omitted on win32
  onChromeLog = () => {},
  timelines = null,   // the operator's timelines: describe / update, per node
  browserGroups = readBrowserGroups,   // config/browsers.yaml's groups, read fresh
  assignBrowserGroup = setBrowserGroup,   // (chat name, group): records the chat's group in that table
  profileFolders = defaultProfileFolders,   // the folder names under the profiles root
  renameGroup = renameBrowserGroup,   // (from, to): renames a group in browsers.yaml
  pollSleep = (ms) => new Promise((r) => setTimeout(r, ms)),   // waits for a Chrome to let go of its profile
  removeDir = (p) => fsRm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }),   // deletes the old profile on `/browser fresh`
  browserColors = readBrowserColors,   // optional colors: map, read at each launch
  // browserScreens starts a browser group's virtual screen, screenTunnel its link. Null, or
  // browserScreens.available() false: a desktop node, where Chrome is a normal window. adminChat →
  // { chatId } | { reason, to } is where /browser posts the control link.
  browserScreens = null,
  screenTunnel = null,
  // A desktop node's browser screen: with limbs.app.public_url set, /browser answers with its link. Null: none.
  desktopScreen = null,
  adminChat = async () => ({ reason: 'unset' }),
  commandAliasesPath = join(EGPT_HOME, 'config', 'commands_alias.yaml'),   // alias → command line
  // For /status.
  gitOut = (args) => { try { return spawnSync('git', args, { cwd: process.cwd() }).stdout?.toString().trim() || ''; } catch { return ''; } },
  // /status: warm-session pool stats and whether the operator's editor is connected.
  warmStats = () => null,
  shellConnected = () => false,
  // The compaction probe, read by /status only.
  dueFor = dueForCompaction,
  // /radio say: the uploader and send gate of the radio note relay.
  uploadNote: uploadNoteFn = uploadNote,
  gate: gateFn = (fn) => fn(),
  // Bare /radio: every conversation/room entity on this node, and the probe for a station's listener count.
  listEntityDirs = async () => [],
  fetch: fetchFn = globalThis.fetch,
  // The transcript writer every reply goes through; used by /agents rethread's accum boundary.
  logTranscript = async () => {},
  // (surface, slug|null) whenever the current room changes.
  onRoomChange = () => {},
  // /recap: the spine's messages of this chat that arrived while the node slept ([{ sender, ts, body }]),
  // and the transcript's time zone (null → UTC).
  backlogOf = () => [],
  timeZone = null,
   // /super's turn: ({ being, ev }) → { turn } | null
  commandTurn = async () => null,
  // /split, /send and /end act on the bridge the chat lives on. editMessage is a raw edit, not a being
  // speaking; postReply's `via` picks the account: 'primary' (operator) or 'secondary' (mouth).
  forkBridge = {
    editMessage:   async () => false,   // (chatId, msgId, text) -> bool
    createGroup:   async () => null,    // ({accountID, participantIDs, type, title, messageText}, { via, origin }) -> { success, chatID, link? } | { success: false, reason } | null
    postReply:     async () => false,   // (chatId, text, replyToMessageID, { via }) -> truthy on success
    archiveChat:   async () => false,   // (chatId) -> bool
    chatAccountId: async () => null,    // (chatId) -> the accountID the chat lives on
    chatTitle:     async () => null,    // (chatId) -> the chat's display title
    roomsInside:   () => false,         // (chatId) -> a side room made here is inside it (a Telegram topic): nobody to invite
    topicParentOf: () => null,          // (chatId) -> a Telegram topic's General chat id | null
    chatRaw:       async () => null,    // (chatId) -> the GET /v1/chats/{id} payload (roster) | null when gone
    resolveUserIdByPhone: async () => null,   // (phoneDigits, { accountID }) -> "@whatsapp_lid-…:beeper.local" | null
    awaitMouthMessage: async () => null,   // (test, ms) -> the next raw message Rodz's account receives, in any chat, passing test | null
  },
  // (text) => Promise<bool>: the metadata-only audit line per command, to config.log_to_group.
  // A failed post never affects the command.
  logToGroup = async () => false,
   // the log_to_group line for a lost opener/reply/limb
  reportUndelivered = async () => false,
  onLog = () => {},
} = {}) {
  const cfg = () => getConfig() ?? {};
  // Every reply goes out here, so none can start with '/'. A command typed in a team or public group reaches
  // its conversation as a tunnelled line: its reply goes back to that group.
  const answeredAt = new Map();   // the conversation's chat id → the group a command in it is running for
  const send = (chatId, text) => rawSend?.(answeredAt.get(chatId) ?? chatId, quoteLeadingCommand(text));
  const stat = io.stat ?? fsStat;
  const readFile = io.readFile ?? fsReadFile;
  const writeFile = io.writeFile ?? fsWriteFile;
  const mkdir = io.mkdir ?? fsMkdir;
  const readdir = io.readdir ?? fsReaddir;
  const rm = io.rm ?? fsRm;
  const rename = io.rename ?? fsRename;

  // The joined room per surface, in memory: what room-scoped commands act on.
  const currentRoom = new Map();   // surface -> room slug
  const surfaceOf = (ev) => ev?.surface ?? 'whatsapp';
  const curRoomName = (ev) => currentRoom.get(surfaceOf(ev)) ?? null;
  const currentRoomOf = (surface) => currentRoom.get(surface) ?? null;

  // What "this conversation" means to a room-scoped command (/members, /activate, /radio, r-quickreply):
  // the room /rooms join'd on this surface, else the chat itself. One selector for the Room and for its
  // transcript file.
  const convScopeOf = (ev) => {
    const joined = currentRoomOf(surfaceOf(ev));
    return { surface: joined ? 'room' : surfaceOf(ev), chatId: joined ?? ev.chatId };
  };
  const convRoomOf = (ev) => { const s = convScopeOf(ev); return resolveConvRoom(s.surface, s.chatId); };

  // Web-brain adapters, loaded once; adapterFor(url) → the adapter, or null.
  let _adapters = null;
  async function adapterFor(url) {
    if (!_adapters) _adapters = await loadAdapters();
    return matchAdapter(url, _adapters);
  }

  // Beeper accounts by name, parsed once, for /status. Only the account name is kept: the token is dropped
  // here so it cannot reach a reply or a log.
  const beeperAccounts = (() => {
    const raw = beeperBlockOf(cfg());
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [name, entry] of Object.entries(raw)) {
      if (name === 'use' || name === 'auto_update') continue;   // settings, not account entries
      if (!entry || typeof entry !== 'object' || !entry.account) { onLog(`beeper registry: "${name}" missing account — skipped`); continue; }
      out[name] = entry.account;
    }
    return out;
  })();

  // A command typed in any of a surface's admin chats is the operator's.
  function commandChatIds(surface) { return adminChatIdsOf(cfg() ?? {}, surface); }
  // The operator gate: an admin chat, an authorized sender, or the account owner.
  function isOperator(ev) {
    // Both sides shortened so a config chat id of either form matches.
    const here = shortChatId(ev?.chatId);
    const inSelfDm = commandChatIds(ev?.surface ?? 'whatsapp').some((id) => shortChatId(id) === here);
    return inSelfDm || !!ev?.authorized || !!ev?.isSender;
  }
  // Posted by an account of this node. A node signature is text anyone can write, so it gives command
  // standing only on such a line.
  const ownAccount = (ev) => ev?.ownOutput === true || isOperator(ev);

  // A command names its being: `/<handle> <command> [args]` runs on the node of the being that handle wakes,
  // as { commandBeing, commandHandle }; a handle no local being answers to → commandElsewhere. A bare
  // `/<command>` is no command, except on the console.
  const isRelayAgent = (a) => !!a?.relay_channel || Array.isArray(a?.paths) || String(a?.configuration ?? '').toLowerCase() === 'relay';
  // `agents`: the registry as this chat sees it (per-chat handles).
  function beingOfHandle(handle, agents = cfg().agents ?? {}) {
    const hit = addressed(handle, agents, { addressWithoutAt: true })[0];
    return hit && hit.token === handle && !isRelayAgent(hit.agent) ? hit.name : null;
  }
  // The being a conversation view describes: the owner, else the first local resident, else this node's
  // first local being. Null: this node runs none.
  function subjectOf(entry) {
    const agents = cfg().agents ?? {};
    const local = Object.keys(agents).filter((k) => !k.startsWith('_') && agents[k] && typeof agents[k] === 'object' && !isRelayAgent(agents[k]));
    return defaultBeingOf(entry) ?? residentsOf(entry).find((b) => local.includes(b)) ?? local[0] ?? null;
  }
  function commandOf(ev, agents) {
    let body = String(ev?.body ?? '').trim();
    let alias = null;
    if (!body.startsWith('/')) {
      // A being's signed line, read past its stamp and frame: only /super is found there.
      const view = ev?.fromNode != null ? addressingView(ev).trim() : null;
      const hit = view && BEING_LINE_CMDS.has(parseBeingCommand(view)?.cmd) ? { body: view, alias: null } : aliasOf(ev, body);
      if (!hit) return null;
      ({ body, alias } = hit);
    }
    // Bare /timelines is the one command every node answers, each with its own list; never from a signed line.
    const all = ev?.fromNode == null ? TIMELINES_ALL_RE.exec(body) : null;
    if (all) return { ...ev, body: all[1] ? `/timelines ${all[1].trim()}` : '/timelines', commandAllNodes: true };
    const p = parseBeingCommand(body);
    if (!p) return null;
    const tag = alias ? { alias } : {};
    const being = beingOfHandle(p.handle, agents ?? undefined);
    if (!being) return { ...ev, commandElsewhere: p.handle, ...tag };
    return { ...ev, body: p.rest ? `${p.cmd} ${p.rest}` : p.cmd, commandBeing: being, commandHandle: p.handle, ...tag };
  }
  // The handle a reply tells a person to type: the one typed, else the persona's first.
  const handleOf = (ev) => { if (ev?.commandHandle) return ev.commandHandle; const k = subjectOf(null); return k ? (wakeTokens(k, cfg().agents?.[k])[0] ?? k) : '<handle>'; };
  const hintOf = (cmd, ev = null) => `/${handleOf(ev)} ${cmd}`;

  // rs, the radio quick reply (radio_quick_reply_string; "" disables): reads a quoted message aloud through
  // the same operator-gated path as /radio say.
  const RADIO_QUICK_REPLY_DEFAULT = 'rs';
  function radioQuickReplyToken() {
    const t = cfg().radio_quick_reply_string;
    return t == null ? RADIO_QUICK_REPLY_DEFAULT : String(t).trim();
  }
  function isRadioQuickReply(ev) {
    const t = radioQuickReplyToken();
    return !!t && String(ev?.body ?? '').trim().toLowerCase() === t.toLowerCase();
  }

  // Is this line a command, and may its sender run it? The operator may from anywhere they are recognised
  // (admin chats are per surface); anyone else only the chat's public commands, never from a node-signed line,
  // except a being's /super. `ev` is commandOf's: it names its being, except a registered command on the console.
  async function isCommand(ev) {
    const body = String(ev?.body ?? '').trim();
    if (isOperator(ev) && isRadioQuickReply(ev)) return true;
    if (!body.startsWith('/')) return false;
    const onConsole = surfaceOf(ev) === SHELL_SURFACE && COMMAND_SET.has(body.split(/\s/)[0].toLowerCase());
    if (ev?.commandAllNodes) return isOperator(ev) && ev.fromNode == null;
    if (ev?.commandBeing == null && !onConsole) return false;
    // /msg: never from a chatbox (http) or a public connector's chat. A being's signed line passes (msgTo asks
    // the operator first); a person's follows the rule below.
    if (/^\/msg\b/i.test(body)) {
      if (surfaceOf(ev) === 'http' || isOpenConnector(cfg(), ev.chatId)) return false;
      if (ev?.fromNode != null) return ownAccount(ev);
    }
    // A being's line runs /super, but never this node's own superintendent's line.
    if (ev?.fromNode != null && SUPER_CMD.test(body)) return ownAccount(ev) && !(String(ev.fromBeing ?? '').toLowerCase() === SUPER_BEING && !fromOtherNode(cfg(), ev));
    if (isOperator(ev)) return true;
    if (ev?.fromNode != null) return false;
    const word = body.slice(1).split(/[\s=]/)[0].toLowerCase();
    // Public /agents is the bare list only.
    return (await publicCommandsOf(ev)).includes(word) && (word !== 'agents' || AGENTS_BARE_CMD.test(body));
  }
  // The chat's own list (a chat with no entry yet: its seed's), else config.yaml's, else the default.
  async function publicCommandsOf(ev) {
    const entry = loadState ? (await loadState()).contacts?.[surfaceOf(ev)]?.[ev.chatId] : undefined;
    const own = entry ? entry.public_commands : seedOf(ev)?.public_commands;
    const global = cfg().public_commands;
    const list = Array.isArray(own) ? own : Array.isArray(global) ? global : PUBLIC_COMMANDS_DEFAULT;
    return list.map((w) => String(w).trim().replace(/^\//, '').toLowerCase());
  }

  // One audit line per command to log_to_group, emitted only from run(). Metadata only, never the reply body,
  // so a /config dump or a contact list cannot reach the log group. A failed post changes nothing.
  const NO_AUDIT = Symbol('no-audit');   // runDispatch returns it when nothing auditable ran here
  const auditCommand = async (ev, cmd, outcome = null) => {
    const chat = ev?.chatName || ev?.chatId || '?';
    const who = ev?.senderName || ev?.senderId || 'someone';
    // ev.msgHash is the same on co-account nodes, so their audit lines merge into one message.
    const what = ev?.alias ? `alias '${ev.alias}' → /${cmd}` : `/${cmd}`;   // never the arguments
    // system_messages.command_audit; blank = no line.
    const line = logLine(cfg(), 'command_audit', { command: what, chat, sender: who, outcome: outcome ?? '', details: outcome ? ` → ${outcome}` : '' });
    if (!line) return;
    try { await logToGroup(line, { key: ev?.msgHash ?? null }); }
    catch { /* fail-closed: a broken audit never breaks the command */ }
  };
  // Runs the command, then audits it. A command that opened a turn (/super) returns { turn }, so the chat's
  // lane does not wait on it.
  async function run(ev) {
    const group = ev?.origin?.chatId;
    const held = group && group !== ev.chatId && !answeredAt.has(ev.chatId);
    if (held) answeredAt.set(ev.chatId, group);
    let outcome;
    try { outcome = await runDispatch(ev); } finally { if (held) answeredAt.delete(ev.chatId); }
    if (outcome === NO_AUDIT) return;
    const m = /^\/(\w+)/.exec(String(ev?.body ?? '').trim());
    if (m) await auditCommand(ev, m[1], typeof outcome === 'string' ? outcome : null);
    return outcome?.turn ? { turn: outcome.turn } : undefined;
  }

  async function runDispatch(ev) {
    const line = String(ev.body ?? '').trim();

    // rs: the one non-slash message that reaches run().
    if (isRadioQuickReply(ev)) { await radioQuickReply(ev); return; }

    const code = lifecycleExit(line, { writeRewindTarget });
    if (code != null) {
      onLog(`${line} -> exit ${code}`);
      await exit(code, { force: lifecycleForce(line), chatId: ev.chatId });   // the daemon respawns
      return;
    }

    // Before the plural dispatches: this only claims lines the catch-all would otherwise get.
    const singular = SINGULAR_CMD.exec(line);
    if (singular) {
      const one = singular[1].toLowerCase();
      await send?.(ev.chatId, `/${one} → did you mean \`/${PLURAL_OF[one]}\`? the commands are plural.`);
      return;
    }

    // /agents[=<slug>] <verb> [<value>] <handle>|force all [<conversation>]: see the command grammar above.
    // `=<slug>` and the trailing <conversation> are the same thing; omitted = this conversation.
    const agentsMatch = /^\/agents(?:=(\S+))?(?:\s+(.+?))?\s*$/i.exec(line);
    if (agentsMatch) {
      if (!isOperator(ev) && AGENTS_BARE_CMD.test(line)) return await agentsPublic(ev);
      const handling = AGENTS_BARE_CMD.test(line) ? background?.status() : '';
      if (handling) { await send?.(ev.chatId, `${handling}\n\n${AGENTS_USAGE}`); return; }
      const raw = (agentsMatch[2] ?? '').trim().split(/\s+/).filter(Boolean);
      const { args, slug, retired } = normalizeAgentsArgs(raw);
      // A verb with no target means the being the command was typed to.
      if (args?.[1] && args[0] == null && ev.commandHandle) args[0] = ev.commandHandle;
      // The object-first order is answered with the exact line to type.
      if (retired) {
        // Under the verb's live name, so one reply fixes both mistakes.
        const vraw = retired.verb.toLowerCase();
        const verb = RETIRED_AGENT_SUBS[vraw] ?? canonicalAgentSub(vraw);
        const fixed = AGENT_SUB_ARITY[canonicalAgentSub(vraw)] === 1
          ? `${hintOf('agents', ev)} ${verb} ${retired.rest[0] ?? '<value>'} ${retired.handle}`
          : `${hintOf('agents', ev)} ${verb} ${retired.handle}`;
        await send?.(ev.chatId, `/agents: the verb comes first now — \`${fixed}\``);
        return;
      }
      if (slug && agentsMatch[1]) { await send?.(ev.chatId, `/agents: conversation named twice (=${agentsMatch[1]} and ${slug}) — name it once`); return; }
      return await agentsCmd(ev, agentsMatch[1] || slug || null, args);   // an outcome for the audit line when this node does not host the being
    }

    // /status [<target>]: node health, or one conversation's facts. Never throws; a failed probe shows '?'.
    const statusMatch = /^\/status(?:\s+(.+))?\s*$/i.exec(line);
    if (statusMatch) {
      const target = statusMatch[1]?.trim() || null;
      await send?.(ev.chatId, target ? await statusTarget(ev, target) : await status(ev));
      return;
    }

    // Every command must be matched before the catch-all at the end, which answers any /token.
    const chromeMatch = /^\/chrome\b/i.exec(line);
    if (chromeMatch) { await chrome(ev); return; }

    // /tabs, /open <url>, /tab <n>, /close <n>. The tab number is resolved against listTabs() on every call:
    // Chrome's tab order can shift between commands.
    const tabsMatch = /^\/tabs\s*$/i.exec(line);
    if (tabsMatch) { await send?.(ev.chatId, await tabsReport(await chatClientOf(ev))); return; }
    const openMatch = /^\/open\s+(\S+)\s*$/i.exec(line);
    if (openMatch) { await send?.(ev.chatId, await openTabCmd(await chatClientOf(ev), openMatch[1])); return; }
    const tabMatch = /^\/tab\s+(\d+)\s*$/i.exec(line);
    if (tabMatch) { await send?.(ev.chatId, await activateTabCmd(await chatClientOf(ev), Number(tabMatch[1]))); return; }
    const closeMatch = /^\/close\s+(\d+)\s*$/i.exec(line);
    if (closeMatch) { await send?.(ev.chatId, await closeTabCmd(await chatClientOf(ev), Number(closeMatch[1]))); return; }

    // /login <site>: Chrome's saved password into the site's form, on this chat's group profile. The reply is
    // the outcome only; no credential is ever read.
    const loginMatch = /^\/login\s+(\S+)\s*$/i.exec(line);
    if (loginMatch) { await send?.(ev.chatId, await loginCmd(ev, loginMatch[1])); return; }

    // /browser refresh [group] [url]: a plain Chrome window for a human sign-in; /browser [all|stop|close]
    // [group]: the screen's link.
    const browserMatch = /^\/browser\b[ \t]*(.*)$/i.exec(line);
    if (browserMatch) { await send?.(ev.chatId, await browserCmd(ev, browserMatch[1].trim())); return; }

    // /timelines [on|off | <name>] [update]. Bare: every node answers with its own; /<handle> timelines: that
    // node only, even when off. A node without the named one stays silent. Admin chat and owner only.
    const timelinesMatch = /^\/timelines(?:\s+(.*))?$/i.exec(line);
    if (timelinesMatch) {
      if (!timelines) { if (ev.commandBeing) await send?.(ev.chatId, 'timelines are not available on this node'); return NO_AUDIT; }
      const here = shortChatId(ev.chatId);
      // the Self chat, or the admin_channel group
      const adminId = shortChatId((await adminChat().catch(() => null))?.chatId);
      const inAdmin = commandChatIds(ev.surface ?? 'whatsapp').some((id) => shortChatId(id) === here)
        || (here !== '' && adminId !== '' && adminId === here);
      if (!inAdmin || !isOwner(ev, cfg() ?? {})) {
        await send?.(ev.chatId, 'timelines commands work only in the admin chat, from the owner');
        return 'timelines refused';
      }
      const words = (timelinesMatch[1] ?? '').trim().split(/\s+/).filter(Boolean);
      const switchTo = words.length === 1 ? { on: true, off: false }[words[0].toLowerCase()] : undefined;
      if (switchTo !== undefined) {
        cfg().timelines_enabled = switchTo;
        await writeConfigKey(configPath, 'timelines_enabled', switchTo);
        await send?.(ev.chatId, await timelines.toggled(switchTo));
        return `timelines ${switchTo ? 'on' : 'off'}`;
      }
      const update = words.some((w) => w.toLowerCase() === 'update');
      const name = words.filter((w) => w.toLowerCase() !== 'update').join(' ') || null;
      const own = { name, always: !ev.commandAllNodes };
      const text = update ? await timelines.update(own) : await timelines.describe(own);
      if (text) await send?.(ev.chatId, text);
      return text ? `timelines ${update ? 'update' : 'list'}${name ? ` ${name}` : ''}` : NO_AUDIT;
    }

    // /browsers: the open browsers. `/browser\b` above does not match it.
    const browsersMatch = /^\/browsers\s*$/i.test(line);
    if (browsersMatch) { await send?.(ev.chatId, await browsersCmd()); return; }

    // /rooms [<verb> [<room>]]; bare: list.
    const roomsMatch = /^\/rooms(?:\s+(\S+))?(?:\s+(.+?))?\s*$/i.exec(line);
    if (roomsMatch) {
      const verb = roomsMatch[1]?.toLowerCase() || null;
      if (!verb) { await send?.(ev.chatId, await roomsList(ev)); return; }
      await room(ev, verb, roomsMatch[2]?.trim() || null);
      return;
    }

    // /members [add tab <n> | mode <mode> <id>]: the current room's roster.
    const membersMatch = /^\/members(?:\s+(.+?))?\s*$/i.exec(line);
    if (membersMatch) { await members(ev, membersMatch[1]?.trim() || null); return; }

    // /radio [join|leave]: which node relays this conversation's room to the radio station. `say` is matched
    // first because its text spans lines.
    const radioSayMatch = /^\/radio\s+say\b[ \t]*([\s\S]*)$/i.exec(line);
    if (radioSayMatch) { await radio(ev, 'say', radioSayMatch[1]?.trim() || null, true); return; }
    const radioMatch = /^\/radio(?:\s+(\S+))?(?:\s+(.+?))?\s*$/i.exec(line);
    if (radioMatch) { await radio(ev, radioMatch[1]?.toLowerCase() || null, radioMatch[2]?.trim() || null, true); return; }

    // /config [<key>[=<value>]]: a redacted dump, a get, or a set.
    const configMatch = /^\/config(?:\s+(.+?))?\s*$/i.exec(line);
    if (configMatch) { await send?.(ev.chatId, await configCmd(configMatch[1]?.trim() || null)); return; }

    // /help: the registry and renderer are src/interpreter.mjs's.
    const helpMatch = /^\/help\b/i.exec(line);
    if (helpMatch) { await send?.(ev.chatId, helpText([], 'shell')); return; }

    // /recap: this chat's messages that arrived while the node slept. Nothing to list = silent: on a shared
    // account a node that never slept must not answer beside the one that did.
    const recapMatch = /^\/recap\b/i.exec(line);
    if (recapMatch) {
      const backlog = backlogOf(ev);
      if (backlog.length) await send?.(ev.chatId, recapText(backlog, timeZone));
      return;
    }

    // /activate <id>: reopen a brain member whose tab was closed. A no-op when live.
    const activateMatch = /^\/activate\s+(\S+)\s*$/i.exec(line);
    if (activateMatch) { await activate(ev, activateMatch[1]); return; }

    // /bans, /unban [name], /ban: media-flood bans, in memory only. The `<name>Match = /^\/word` shape is
    // what the /help drift test reads.
    const bansMatch = /^\/bans\b/i.exec(line);
    if (bansMatch) { await send?.(ev.chatId, bansReport()); return; }
    const unbanMatch = /^\/unban\b[ \t]*(.*)$/i.exec(line);
    if (unbanMatch) { await send?.(ev.chatId, unbanHere(ev, unbanMatch[1]?.trim() || null)); return; }
    const banMatch = /^\/ban\b[ \t]*(.*)$/i.exec(line);
    if (banMatch) { await send?.(ev.chatId, banHere(ev, banMatch[1].trim())); return; }

    // /update beeper: install the downloaded Beeper update (restarts Beeper, not the spine).
    const updateMatch = /^\/update\b[ \t]*(.*)$/i.exec(line);
    if (updateMatch) {
      const target = updateMatch[1].trim().toLowerCase();
      const usage = `usage: ${hintOf('update beeper', ev)} — install the Beeper update this node downloaded (eGPT itself: ${hintOf('upgrade', ev)})`;
      await send?.(ev.chatId, target !== 'beeper' ? usage : beeperUpdate ? await beeperUpdate.update((t) => send?.(ev.chatId, t)) : 'Beeper updates are not wired on this node');
      return;
    }

    // /migrate [approve|decline <id[,id]>]: the operator's yes or no to migrations of operator-owned config.
    const migrateMatch = /^\/migrate\b[ \t]*(.*)$/i.exec(line);
    if (migrateMatch) return await migrateCmd(ev, migrateMatch[1].trim());

    // /secret [name | confirm <code>]: a 15-minute secrets page bound to this chat and asker; typing the page's
    // code back here activates it. Public by default.
    const secretMatch = /^\/secret\b[ \t]*(.*)$/i.exec(line);
    if (secretMatch) return await secretCmd(ev, secretMatch[1].trim());

    // /pair, /devices: the app's paired devices. Operator only.
    const pairMatch = /^\/pair\b[ \t]*(.*)$/i.exec(line);
    if (pairMatch) return await pairCmd(ev, pairMatch[1].trim());
    const devicesMatch = /^\/devices\b[ \t]*(.*)$/i.exec(line);
    if (devicesMatch) return await devicesCmd(ev, devicesMatch[1].trim());

    // /split, /send, /end: public by default; /split needs a group, /send and /end act only in a side group and
    // stay silent where this node holds no alias or parent. /join answers with /split and makes nothing.
    const joinMatch = /^\/join\b[ \t]*(.*)$/i.exec(line);
    if (joinMatch) {
      await send?.(ev.chatId, `/join is retired — ${hintOf('split', ev)}${joinMatch[1].trim() ? ` ${joinMatch[1].trim()}` : ''} makes a fork: same agents and files, its own thread.`);
      return 'retired — pointed to /split';
    }
    const metasplitMatch = /^\/metasplit\b[ \t]*(.*)$/i.exec(line);
    if (metasplitMatch) return await metasplitCmd(ev, metasplitMatch[1].trim());
    const splitMatch = /^\/split\b[\s\S]*$/i.exec(line);
    if (splitMatch) { await splitGroup(ev); return; }
    const sendMatch = /^\/send\b[\s\S]*$/i.exec(line);
    if (sendMatch) { await sendToOriginal(ev); return; }
    // /msg <target> <text>
    const msgMatch = /^\/msg\b[\s\S]*$/i.exec(line);
    if (msgMatch) { return await msgTo(ev); }
    const endMatch = /^\/end\b[\s\S]*$/i.exec(line);
    if (endMatch) { return await end(ev); }   // end() returns its outcome for the audit line

    // /side <prompt>: one turn of this chat's being, answered in the chat's SI+ group.
    const sideMatch = /^\/side\b[ \t]*([\s\S]*)$/i.exec(line);
    if (sideMatch) return await sideTurn(ev, sideMatch[1].trim());

    // /super <message>: a turn of this chat's superintendent, answered here.
    const superMatch = /^\/super\b[ \t]*([\s\S]*)$/i.exec(line);
    if (superMatch) {
      if (!superMatch[1].trim()) { await send?.(ev.chatId, `usage: ${hintOf('super <message>', ev)}`); return; }
      if (!cfg().agents?.[SUPER_BEING]) { await send?.(ev.chatId, `/super: no ${SUPER_BEING} agent on this node (config.yaml agents.${SUPER_BEING})`); return 'no super agent'; }
      return (await commandTurn({ being: SUPER_BEING, ev })) ?? 'no turn';
    }

    // A registered command no branch above dispatches.
    const tok = line.split(/\s+/)[0];
    await send?.(ev.chatId, `${tok}: recognized, not wired yet — ${hintOf('help', ev)} lists what is.`);
  }

  // /chrome: launches this chat's group Chrome if needed and reports its tabs. The Session 1 daemon
  // (chrome-host.mjs) spawns and holds every Chrome, so the window is on the operator's desktop: a Session 0
  // spine's child would not be. No such daemon, no browser.
  async function chrome(ev) {
    await send?.(ev.chatId, await chromeReport(await browserConversationOf(surfaceOf(ev), ev.chatId)));
  }

  // Group Chrome pool: one pipe-driven chrome.exe per profile dir, none listening on a port. The daemon holds
  // each process; the decisions are here. brain and shared serve many chats and are never evicted; brain is
  // never memory-gated. Short memory evicts an idle group Chrome, else launches anyway: never denied.
  const _groups = new Map();   // profileDir → { group, channel, client, pid, lastUsedAt, busy }
  const _ensuring = new Map();   // profileDir → in-flight launch
  const _signin = new Map();   // profileDir → { group, pid, chatId }: a plain Chrome holds it (/browser refresh)
  const chromeAlive = (e) => !!e && !e.channel.closed;
  // A group watched through its link is not idle.
  const evictable = (e) => !e.busy && chromeAlive(e) && e.group !== BRAIN_GROUP && e.group !== SHARED_GROUP && !(hasScreens() && screenTunnel?.isOpen(e.group)) && !desktopScreen?.isOpen?.(e.group);
  const launchEstimateBytes = () => (Number(cfg()?.chrome?.launch_estimate_mb) || CHROME_LAUNCH_ESTIMATE_MB) * MB;
  const memoryMarginBytes = () => (Number(cfg()?.chrome?.memory_margin_mb) || CHROME_MEMORY_MARGIN_MB) * MB;

  // Evicts the least recently used; its profile persists, so it comes back signed in.
  const dropChrome = (dir, e) => { try { chromeHost.kill(e.group); } catch {} _groups.delete(dir); };
  function evictIdlest() {
    let victim = null;
    for (const [dir, e] of _groups) {
      if (!evictable(e)) continue;
      if (!victim || e.lastUsedAt < victim.e.lastUsedAt) victim = { dir, e };
    }
    if (!victim) return false;
    dropChrome(victim.dir, victim.e);
    onChromeLog(`evicted group Chrome ${victim.dir} (pid ${victim.e.pid ?? '?'}) under memory pressure`);
    return true;
  }

  const track = (group, profileDir, { pid, channel }) => {
    const e = { group, channel, client: createCdpClient(createChannelTransport(channel)), pid, lastUsedAt: now(), busy: false };
    const send = channel.send;   // any CDP request is use
    channel.send = (...a) => { e.lastUsedAt = now(); return send.apply(channel, a); };
    _groups.set(profileDir, e);
    idleCloseSweeping();
    return e;
  };
  // A restarted spine joins the Chromes the daemon still holds before any launch, never over one.
  const _reattached = (async () => {
    if (!chromeHost) return;
    chromeHost.onExit(({ group, pid, code, signal }) => {
      for (const [dir, e] of _groups) if (e.pid === pid) _groups.delete(dir);
      for (const [dir, h] of _signin) if (h.pid === pid) signinDone(dir, h);
      onChromeLog(`"${group}" Chrome (pid ${pid}) exited (${signal ? `signal ${signal}` : `code ${code}`}) — nothing restarted; it relaunches on next need`);
    });
    try {
      for (const g of await chromeHost.list()) {
        if (g.plain) { _signin.set(g.profileDir, { group: g.group, pid: g.pid, chatId: null }); onChromeLog(`"${g.group}" held for sign-in: plain Chrome pid ${g.pid}, held by the daemon`); continue; }
        track(g.group, g.profileDir, g);
        onChromeLog(`re-attached "${g.group}" Chrome ${g.profileDir} (pid ${g.pid}), held by the daemon`);
      }
    } catch (e) { onChromeLog(`could not list the daemon's Chromes — ${e?.message ?? e}`); }
  })();
  const NO_CHROME_HOST = inSession0
    ? 'no browser while nobody is logged in to this machine — browser work is available once someone logs in'
    : 'this spine has no daemon chrome-host (run by hand, or not the Session 1 daemon) — it launches no browser';

  // The one launch path. No conversation → brain. A live profile is never relaunched; one launch in flight per
  // profile; `launch: false` only reports. Fails closed (refused chat, non-brain group on the brain's dir,
  // profile held by another Chrome) with a log line. Never throws.
  // Resolves { group, profileDir, client, pid, launched, running, why? }.
  function ensureChrome(conversation, opts) { return _reattached.then(() => ensureGroupChrome(conversation, opts)); }
  // The group and profile dir, or profileDir null + why. One profile, one Chrome (SingletonLock).
  function groupProfileOf(conversation) {
    const group = conversation ? conversation.group : BRAIN_GROUP;
    const profileDir = chromeProfileOf(cfg(), conversation);
    let why = conversation?.why;
    if (profileDir && (group === BRAIN_GROUP || profileDir !== chromeProfileOf(cfg()))) {
      const heldBy = chromeAlive(_groups.get(profileDir)) ? _groups.get(profileDir).group : _signin.get(profileDir)?.group;
      if (heldBy && heldBy !== group) why = `the "${basename(profileDir)}" profile is open in group "${heldBy}"'s browser — one profile, one Chrome; close that browser first`;
      else return { group, profileDir };
    }
    why ||= `browser group "${group}" ${profileDir ? 'is the brain profile dir' : 'is unusable'}`;
    onChromeLog(`no browser for "${conversation?.name ?? ''}": ${why}`);
    return { group, profileDir: null, why };
  }
  function ensureGroupChrome(conversation, { launch = true } = {}) {
    conversation ??= { key: '', name: '', group: BRAIN_GROUP };
    const { group, profileDir, why } = groupProfileOf(conversation);
    if (!profileDir) return Promise.resolve({ group, profileDir: null, client: null, launched: false, running: false, why });
    if (_signin.has(profileDir)) return Promise.resolve({ group, profileDir, client: null, launched: false, running: false, why: `the "${group}" browser is held for sign-in: the operator is using it in a normal Chrome window; it is back when they close that window` });
    const live = _groups.get(profileDir);
    if (chromeAlive(live)) { live.lastUsedAt = now(); return Promise.resolve({ group, profileDir, client: live.client, pid: live.pid, launched: false, running: true }); }
    if (!launch) return Promise.resolve({ group, profileDir, client: null, launched: false, running: false, why: `the "${group}" browser is not running` });
    if (_ensuring.has(profileDir)) return _ensuring.get(profileDir);
    const p = (async () => {
      if (!chromeHost) {
        onChromeLog(`no browser for "${conversation.name ?? ''}": ${NO_CHROME_HOST}`);
        return { group, profileDir, client: null, launched: false, running: false, why: NO_CHROME_HOST };
      }
      const holder = profileHolder(profileDir);
      if (holder) {
        onChromeLog(`not launching "${group}" Chrome ${profileDir}: another Chrome holds it (${holder})`);
        return { group, profileDir, client: null, launched: false, running: false, why: `the "${group}" browser is open in a normal window; close it to hand it back to the spine, or \`browser close\` closes it for you` };
      }
      if (group !== BRAIN_GROUP) {
        const estimateBytes = estimateChromeBytes({
          runningRssBytes: [..._groups.values()].filter(chromeAlive).map((e) => rssOf(e.pid)),
          floorBytes: launchEstimateBytes(),
        });
        const marginBytes = memoryMarginBytes();
        for (;;) {
          const d = admitLaunch({ availableBytes: freeMem(), estimateBytes, marginBytes, canEvict: [..._groups.values()].some(evictable) });
          if (d.action === 'launch') break;
          if (d.action === 'evict' && evictIdlest()) continue;
          onChromeLog(`memory looks short for group Chrome ${profileDir} (${d.reason}) — launching anyway: browsers are never denied`);
          break;
        }
      }
      stampGroupProfile({ userDataDir: profileDir, group, colors: await browserColors(), log: onChromeLog });   // no Chrome holds it (checked above)
      let spawned;
      try {
        const display = await displayOf(group);
        spawned = await chromeHost.launch({ group, profileDir, bin: chromeBinOf(cfg()), argv: chromePipeArgs({ userDataDir: profileDir, windowName: group }), ...(display && { display }) });
        oldDaemon(group, display, spawned);
      } catch (e) {
        onChromeLog(`group Chrome ${profileDir} launch failed — ${e?.message ?? e}`);
        return { group, profileDir, client: null, launched: false, running: false, why: String(e?.message ?? e) };
      }
      const { client } = track(group, profileDir, spawned);
      onChromeLog(`launched "${group}" Chrome ${profileDir} (pid ${spawned.pid ?? '?'}) over --remote-debugging-pipe, held by the daemon`);
      return { group, profileDir, client, pid: spawned.pid, launched: true, running: true };
    })().finally(() => { _ensuring.delete(profileDir); });
    _ensuring.set(profileDir, p);
    return p;
  }

  // chat → browser group, reading browsers.yaml fresh; an unlisted /split takes its parent's group.
  // No registry → null (brain); a failed read → group null (no browser).
  async function browserConversationOf(surface, chatId) {
    if (!loadState) return null;
    try {
      const state = await loadState();
      const entry = getContact(state, surface, chatId)?.entry ?? { slug: fixedSlugFor(surface, chatId) };
      return chromeConversationOf(entry, await browserGroups(), (e) => getContact(state, surface, e.parent_chat)?.entry);
    } catch (e) { return { key: '', name: '', group: null, why: `browser group lookup failed — ${e?.message ?? e}` }; }
  }

  // A chat's group and the client that drives it.
  async function chatChromeOf(surface, chatId, opts) {
    const conversation = await browserConversationOf(surface, chatId);
    const { client, why } = await ensureChrome(conversation, opts);
    return { conversation, client, why };
  }
  const chatClientOf = async (ev, opts) => (await chatChromeOf(surfaceOf(ev), ev.chatId, opts)).client;

  // /browser refresh: sites refuse a pipe-driven Chrome at sign-ins and captchas, so eGPT's Chrome closes and a
  // plain one opens on the same profile, holding the group until it exits. No stealth, no captcha solving.
  // [group] is a known group's name (any case, never url-shaped), else the chat's group and [url].
  async function browserCmd(ev, args) {
    const [verb = '', ...rest] = args.split(/\s+/).filter(Boolean);
    const usage = (more = '') => `usage: ${hintOf('browser refresh [group] [url]', ev)} — close my browser for this chat (or [group]) and open a normal Chrome window on its profile, for you to sign in or pass a check · ${hintOf('browser [all] [<profile> [new]] [keep]', ev)} — this chat's browser and its link; <profile> (default: the chat's, else \`shared\`) puts this chat on that profile for good — \`new\` makes one that does not exist, \`shared\` undoes it. The link: view-only here and control to the admin channel; all: control here; keep: the link stays open however idle the browser is · ${hintOf('browser fresh [group]', ev)} — close the browser, DELETE its profile and move its chats to a new <group>-<YYMMDD-HHMM> group · ${hintOf('browser stop|close [group|all]', ev)} — stop: close the link; close: close the browser, or every open browser (all) · ${hintOf('browsers', ev)} (or ${hintOf('browser list', ev)}) — the open browsers${more}`;
    const v = verb.toLowerCase();
    if (v === 'fresh') return rest.length > 1 ? usage() : browserFresh(ev, rest[0]);
    if (v === 'list') return rest.length ? usage() : browsersCmd();   // alias of /browsers
    if (v !== 'refresh') {
      const op = ['all', 'stop', 'close'].includes(v) ? v : '';
      const words = op ? rest : [verb, ...rest].filter(Boolean);
      const known = await knownBrowserGroups();
      if (op === 'stop' || op === 'close') {   // these name a group
        if (words.length > 1) return usage();
        if (op === 'close' && words[0]?.toLowerCase() === 'all') return browserCloseAll();   // the keyword wins over a group named "all"
        const named = words[0] ? known.find((g) => g.toLowerCase() === words[0].toLowerCase()) : null;
        if (words[0] && !named) return usage(`; groups: ${known.join(', ')}`);
        return op === 'stop' ? browserStop(ev, named) : browserClose(ev, named);
      }
      // [<profile> [new]] [keep]: the profile this chat is put on
      const keep = words.at(-1)?.toLowerCase() === 'keep' && !!words.pop();
      const isNew = words.length === 2 && words[1].toLowerCase() === 'new' && !!words.pop();
      if (words.length > 1) return usage();
      let profile = null;
      if (words[0]) {
        profile = known.find((g) => g.toLowerCase() === words[0].toLowerCase());
        if (!profile && !isNew) return `no profile "${words[0]}" — ${hintOf(`browser ${words[0]} new`, ev)} makes it; profiles: ${known.join(', ')}`;
        profile ??= words[0];
        if (!isSafeGroupName(profile)) return usage();
      }
      return browserShow(ev, profile, op === 'all', keep);
    }
    if (rest.length > 2) return usage();
    let group = null;
    if (rest[0] && !urlShaped(rest[0])) {
      const known = await knownBrowserGroups();
      group = known.find((g) => g.toLowerCase() === rest[0].toLowerCase());
      if (!group) return usage(`; groups: ${known.join(', ')}`);
      rest.shift();
    }
    const url = rest.length > 1 ? null : signinUrlOf(rest[0] ?? 'about:blank');
    if (!url) return usage();
    return browserRefresh(ev, url, group);
  }
  // The groups a name can pick: brain, shared, browsers.yaml's and the profile folders.
  async function knownBrowserGroups() {
    const names = [BRAIN_GROUP, SHARED_GROUP, ...Object.keys(await browserGroups()), ...profileFolders()];
    return [...new Set(names)].filter((g) => isSafeGroupName(g) && !/\s/.test(g) && !urlShaped(g)).sort();
  }
  // The group a /browser line names, else this chat's.
  async function browserTarget(ev, named) {
    const conversation = named ? { key: '', name: named, group: named } : await browserConversationOf(surfaceOf(ev), ev.chatId);
    return { conversation, ...groupProfileOf(conversation) };
  }
  async function browserRefresh(ev, url, named) {
    const whose = named ? `group "${named}"` : 'this chat';
    const { group, profileDir, why } = await browserTarget(ev, named);
    if (!profileDir) return `no browser for ${whose} — ${why}`;
    if (!chromeHost) return `no browser for ${whose} — ${NO_CHROME_HOST}`;
    await _reattached;
    if (_signin.has(profileDir)) return `the "${group}" browser is already held for sign-in — close that Chrome window first`;
    let display;
    try { display = await displayOf(group); }
    catch (e) { return `/browser refresh: the "${group}" screen did not start — ${e?.message ?? e}`; }
    const hold = { group, pid: null, chatId: ev.chatId };
    _signin.set(profileDir, hold);
    await _ensuring.get(profileDir);
    const live = _groups.get(profileDir);
    const closed = chromeAlive(live);
    if (closed) chromeHost.kill(group);
    // Gone = the daemon reported its exit and the profile lock is free.
    const holderOf = () => (closed && _groups.get(profileDir) === live ? `pid ${live.pid}, closing` : profileHolder(profileDir));
    let holder = holderOf();
    for (let i = 0; holder && closed && i < 40; i++) { await pollSleep(250); holder = holderOf(); }
    try {
      if (holder) throw new Error(`another Chrome holds the "${group}" profile (${holder}) — close it first`);
      const spawned = await chromeHost.launchPlain({ group, profileDir, bin: chromeBinOf(cfg()), argv: chromePlainArgs({ userDataDir: profileDir, url }), ...(display && { display }) });
      hold.pid = spawned.pid;
      oldDaemon(group, display, spawned);
    } catch (e) {
      _signin.delete(profileDir);
      onChromeLog(`"${group}" sign-in window not opened — ${e?.message ?? e}`);
      return `/browser refresh: ${e?.message ?? e}`;
    }
    onChromeLog(`"${group}" held for sign-in: plain Chrome pid ${hold.pid} on ${profileDir}`);
    const lead = closed ? `I closed my browser for ${group}.` : `My browser for ${group} was not open.`;
    const done = `${lead} A normal Chrome window opened on ${cfg().node_name ?? 'this node'} at ${url}: sign in / pass the check yourself, then close that window — I'll use the session next time.`;
    // With a screen, the answer carries its link.
    return display ? `${done}\n${await shareLinks(ev, group, false)}` : done;
  }

  // A screen per browser group. A container node shows each group's Chrome on its own virtual screen
  // (browserScreens) and shares it by a quick tunnel (screenTunnel); a desktop node has neither. /browser
  // answers with the link, no being turn. The link closes itself on its viewers (screen-tunnel.mjs) or on idleness.
  const hasScreens = () => !!browserScreens?.available();
  // A desktop node with limbs.app.public_url serves /browser's link from the app limb, /screen/<token>.
  const hasDesktopScreen = () => !hasScreens() && !!desktopScreen && !!String(cfg()?.limbs?.app?.public_url ?? '').trim();
  // Idle timer. Activity is browser use (lastUsedAt) or human input on the group's X display; a viewer on a
  // static tab is neither. Past chrome.idle_minutes the link and VNC close (Chrome and Xvfb stay). `keep` skips it.
  const _keep = new Set();   // groups whose link was opened with keep, until /browser close or stop
  const _linkChat = new Map();   // group → the chat its link was shared in
  let _sweep = null;
  const idleMinutes = () => {
    const v = cfg()?.chrome?.idle_minutes;
    if (v == null) return BROWSER_IDLE_MINUTES;
    return String(v).toLowerCase() === 'keep' ? 0 : Number(v) >= 0 ? Number(v) : BROWSER_IDLE_MINUTES;
  };
  // A probe that cannot answer counts as active (a broken probe never closes a screen), logged once per group.
  const _probeFailed = new Set();
  function activityOf(e) {
    try {
      const ms = browserScreens.idleMs(e.group);
      _probeFailed.delete(e.group);
      return Math.max(e.lastUsedAt, now() - ms);
    } catch (err) {
      if (!_probeFailed.has(e.group)) onChromeLog(`"${e.group}" X idle probe failed — ${err?.message ?? err}; treating the screen as ACTIVE: the idle timer will not close it until the probe works (docker needs xprintidle)`);
      _probeFailed.add(e.group);
      return now();
    }
  }
  // chrome.close_idle_minutes: a group Chrome (brain too) unused that long is killed; the next use relaunches it.
  // An open link with recent input, or `keep`, counts as use.
  const closeIdleMinutes = () => Math.max(0, Number(cfg()?.chrome?.close_idle_minutes) || 0);
  let _closeSweep = null;
  function closeIdleChromes() {
    const mins = closeIdleMinutes();
    if (!mins) return [];
    const closed = [];
    for (const [dir, e] of [..._groups]) {
      if (!chromeAlive(e) || e.busy || _keep.has(e.group) || desktopScreen?.isOpen?.(e.group)) continue;   // an open desktop screen ends on its own idle timer first
      const linkOpen = hasScreens() && screenTunnel?.isOpen(e.group);
      if (now() - (linkOpen ? activityOf(e) : e.lastUsedAt) < mins * 60_000) continue;
      dropChrome(dir, e);
      if (hasScreens()) {
        try { screenTunnel?.close(e.group); browserScreens.close(e.group); } catch (err) { onChromeLog(`"${e.group}" screen did not close with its idle Chrome — ${err?.message ?? err}`); }
      }
      _linkChat.delete(e.group);
      onChromeLog(`closed idle group Chrome ${dir} (pid ${e.pid ?? '?'}) after ${mins} min idle; it relaunches on next use`);
      closed.push(e.group);
    }
    return closed;
  }
  function idleCloseSweeping() {
    if (_closeSweep || !closeIdleMinutes()) return;
    _closeSweep = setInterval(() => {
      closeIdleChromes();
      if (!closeIdleMinutes() || ![..._groups.values()].some(chromeAlive)) { clearInterval(_closeSweep); _closeSweep = null; }
    }, IDLE_SWEEP_MS);
    _closeSweep.unref?.();
  }
  const linked = () => [..._groups.values()].filter((e) => chromeAlive(e) && screenTunnel?.isOpen(e.group));
  function idleSweeping() {
    if (_sweep) return;
    _sweep = setInterval(() => {
      const idle = idleMinutes();
      for (const e of linked()) {
        if (!idle || _keep.has(e.group) || now() - activityOf(e) < idle * 60_000) continue;
        idleClose(e.group, idle);
      }
      if (!linked().length) { clearInterval(_sweep); _sweep = null; }
    }, IDLE_SWEEP_MS);
    _sweep.unref?.();
  }
  function idleClose(group, idle) {
    const chatId = _linkChat.get(group);
    _linkChat.delete(group);
    const say = (text) => { if (chatId) Promise.resolve(send?.(chatId, text)).catch((e) => onChromeLog(`"${group}" idle line not posted — ${e?.message ?? e}`)); };
    try {
      screenTunnel.close(group);
      browserScreens.close(group, { keepDisplay: true });
    } catch (e) {
      onChromeLog(`"${group}" screen did not close after ${idle} min idle — ${e?.message ?? e}`);
      say(`browser ${group} screen did not close after ${idle} min idle — ${e?.message ?? e}`);
      return;
    }
    onChromeLog(`"${group}" screen closed after ${idle} min idle (link and VNC; the Chrome stays)`);
    say(`browser ${group} screen closed after ${idle} min idle`);
  }
  // The display a group's Chrome opens on; null on a desktop node.
  const displayOf = async (group) => (hasScreens() ? (await browserScreens.ensure(group)).display : null);
  // An old chrome-host daemon ignores `display` and opens on :99.
  function oldDaemon(group, display, spawned) {
    if (display && spawned?.display !== display) onChromeLog(`"${group}" Chrome opened on the daemon's own display, not ${display}: the daemon predates browser screens — restart it`);
  }
  const noAdmin = (ev, a) => `no link: the control link goes to the admin channel and admin_channel ${a?.reason === 'unset' ? 'is not set in config.yaml' : `${JSON.stringify(a?.to)} names no chat on this node`} — set it, or ${hintOf('browser all', ev)} gives this chat the control link`;
  // The group's link in the chat: `all` → the control link here; else view-only here and control to the admin
  // channel (both here when this is it).
  async function shareLinks(ev, group, all) {
    const admin = all ? null : await adminChat();
    if (!all && !admin?.chatId) return noAdmin(ev, admin);
    let t;
    try { t = await screenTunnel.open(group); }
    catch (e) { onChromeLog(`"${group}" link not opened — ${e?.message ?? e}`); return `no link for ${group} — ${e?.message ?? e}`; }
    const view = linkOf(t.url, t.view, true), control = linkOf(t.url, t.control, false);
    _linkChat.set(group, ev.chatId);
    idleSweeping();
    const idle = idleMinutes();
    const life = `It closes ${GRACE_MS / 60_000} min after the last viewer leaves (${IDLE_MS / 60_000} min if nobody opens it)${_keep.has(group) ? '; kept open until browser close' : idle ? `, and after ${idle} min with no browser use (add keep to hold it)` : ''}; ${hintOf('browser stop', ev)} closes it now.`;
    if (all) return `${group} browser — anyone with this link can drive it: ${control}\n${life}`;
    if (shortChatId(admin.chatId) === shortChatId(ev.chatId)) return `${group} browser, view only: ${view}\ncontrol: ${control}\n${life}`;
    await send?.(admin.chatId, `${group} browser, control (asked in ${ev.chatName || ev.chatId}): ${control}`);
    return `${group} browser, view only: ${view}\nThe control link is in the admin channel. ${life}`;
  }
  // /browser [all] [<profile>] [keep]: this chat's group Chrome up on its screen, and its link. <profile> moves
  // the chat to that group in browsers.yaml, once the browser is up.
  async function browserShow(ev, profile, all, keep) {
    const whose = 'this chat';
    const base = await browserConversationOf(surfaceOf(ev), ev.chatId);
    if (profile && (base.group === BRAIN_GROUP || profile === BRAIN_GROUP) && profile !== base.group) return `no browser for ${whose} — the "${BRAIN_GROUP}" group is fixed: its chats cannot leave it and no other chat can join`;
    if (profile && !base.name) return `no browser for ${whose} — ${base.why || 'its name is unknown, so it cannot be recorded in browsers.yaml'}`;
    const conversation = profile ? { ...base, group: profile, why: undefined } : base;
    const { group, profileDir, why } = groupProfileOf(conversation);
    if (!profileDir) return `no browser for ${whose} — ${why}`;
    if (!chromeHost) return `no browser for ${whose} — ${NO_CHROME_HOST}`;
    await _reattached;
    const up = async () => { if (_signin.has(profileDir)) return null; const r = await ensureChrome(conversation); return r.client ? null : `no browser for ${whose} — ${r.why}`; };
    if (!hasScreens()) {   // a desktop node: the window itself
      if (hasDesktopScreen() && !isOperator(ev)) return 'the browser link is for the operator only';
      if (hasDesktopScreen() && _signin.has(profileDir)) return `the "${group}" browser is held for sign-in: it is a normal Chrome window on ${cfg().node_name ?? 'this PC'}; the link is back when that window is closed`;
      const refused = await up();
      if (refused) return refused;
      if (profile && profile !== base.group) await assignBrowserGroup(base.name, profile);
      if (hasDesktopScreen()) return desktopLink(ev, group, keep);
      return `the "${group}" browser is open as a normal window on ${cfg().node_name ?? 'this PC'} — you are at that PC: no screen to share, no link.`;
    }
    if (!all) { const admin = await adminChat(); if (!admin?.chatId) return noAdmin(ev, admin); }   // refused before anything starts
    try { await browserScreens.ensure(group); }   // a Chrome already up keeps its screen
    catch (e) { return `no screen for ${group} — ${e?.message ?? e}`; }
    const refused = await up();
    if (refused) return refused;
    if (profile && profile !== base.group) await assignBrowserGroup(base.name, profile);
    keep ? _keep.add(group) : _keep.delete(group);
    return shareLinks(ev, group, all);
  }
  // A desktop node's link: the hub opens a screen on the group's Chrome and the app's HTTPS serves it. The
  // first browser to press Open owns it.
  function desktopLink(ev, group, keep) {
    if (!isOperator(ev)) return 'the browser link is for the operator only';
    let r;
    try { r = desktopScreen.open({ group, chatId: ev.chatId, who: ev.senderName || ev.senderId || 'operator', keep, appUrl: cfg().limbs?.app?.public_url }); }
    catch (e) { onChromeLog(`"${group}" link not opened — ${e?.message ?? e}`); return `no link for ${group} — ${e?.message ?? e}`; }
    keep ? _keep.add(group) : _keep.delete(group);   // after open(): a replaced link has just released its own keep
    const idle = idleMinutes();
    return `${group} browser — open it on your phone to watch, tap and type: ${r.url}\nPress Open: the first browser to do so owns the link (a second one gets not found). It closes after 15 min if nobody opens it${keep ? '; once open it stays until browser stop or close' : idle ? `, and after ${idle} min with no taps or typing in it (add keep to hold it)` : ''}; ${hintOf('browser stop', ev)} closes it now. The browser itself stays open on ${cfg().node_name ?? 'this PC'}.`;
  }
  // The hub reaches a Chrome through the pool, never launching one, and tells the chat when a link ends by itself.
  desktopScreen?.attach?.({
    clientOf: async (group) => { const r = await ensureChrome({ key: '', name: group, group }, { launch: false }); return r.client ? { client: r.client } : null; },
    onEnded: (s, reason) => {
      _keep.delete(s.group);
      if (!/^idle|not opened/.test(reason) || !s.chatId) return;
      Promise.resolve(send?.(s.chatId, `browser ${s.group} link closed: ${reason === 'link not opened' ? 'nobody opened it' : `after ${reason.replace(/^idle /, '')} with no taps or typing`}; ${hintOf('browser', { chatId: s.chatId })} gives a new one`)).catch((e) => onChromeLog(`"${s.group}" link line not posted — ${e?.message ?? e}`));
    },
  });
  // /browser stop [group]: close the link; the browser and its screen stay.
  async function browserStop(ev, named) {
    const { group, profileDir, why } = await browserTarget(ev, named);
    if (!profileDir) return `no browser for ${named ? `group "${named}"` : 'this chat'} — ${why}`;
    if (!hasScreens()) {
      if (!hasDesktopScreen()) return `no link to close: the "${group}" browser is a normal window on ${cfg().node_name ?? 'this PC'}.`;
      _keep.delete(group);
      return desktopScreen.close(group, '/browser stop') ? `closed the ${group} link; the browser stays.` : `no ${group} link is open.`;
    }
    _keep.delete(group); _linkChat.delete(group);
    return screenTunnel.close(group) ? `closed the ${group} link; the browser stays.` : `no ${group} link is open.`;
  }
  // /browser close [group]: its Chrome (eGPT's or the sign-in one), link and screen.
  async function browserClose(ev, named) {
    const { group, profileDir, why } = await browserTarget(ev, named);
    if (!profileDir) return `no browser for ${named ? `group "${named}"` : 'this chat'} — ${why}`;
    const { closed, unclosed } = await closeGroupBrowser(group, profileDir);
    return closed.length ? `closed the ${group} browser: ${closed.join(', ')}${unclosed}. It starts again on next need.` : `the ${group} browser was not open${unclosed}.`;
  }
  // /browser fresh [group]: close the browser, move its chats to <group>-<YYMMDD-HHMM>, delete the old profile.
  // A failed delete keeps the move, so no chat stays on the old profile. brain and shared are refused.
  async function browserFresh(ev, named) {
    if (!isOperator(ev)) return '/browser fresh is for the operator only';
    const known = await knownBrowserGroups();
    const asked = named ? known.find((g) => g.toLowerCase() === named.toLowerCase()) : null;
    if (named && !asked) return `no group "${named}" — groups: ${known.join(', ')}`;
    const { group, profileDir, why } = await browserTarget(ev, asked);
    if (group === BRAIN_GROUP) return `browser fresh: the "${BRAIN_GROUP}" group is fixed and holds your logins — it is never deleted`;
    if (group === SHARED_GROUP) return `browser fresh: "${SHARED_GROUP}" is the default for unlisted chats — name a group`;
    if (!profileDir) return `browser fresh: no browser for ${asked ? `group "${asked}"` : 'this chat'} — ${why}`;
    if (!chromeHost) return `browser fresh: ${NO_CHROME_HOST}`;
    await closeGroupBrowser(group, profileDir);
    let holder = profileHolder(profileDir);   // closeGroupBrowser only waits on a container node
    for (let i = 0; holder && i < 40; i++) { await pollSleep(250); holder = profileHolder(profileDir); }
    if (holder) return `browser fresh: the "${group}" Chrome has not exited (${holder}) — nothing changed`;
    const d = new Date(now());
    const p2 = (n) => String(n).padStart(2, '0');
    const fresh = `${group.replace(/-\d{6}-\d{4}$/, '')}-${p2(d.getFullYear() % 100)}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const chats = await renameGroup(group, fresh);
    let deleted = 'profile deleted';
    try { await removeDir(profileDir); }
    catch (e) { deleted = `profile NOT deleted (${e?.code ?? e?.message ?? e}) — ${profileDir} is still there`; onChromeLog(`/browser fresh "${group}": ${e?.message ?? e}`); }
    onChromeLog(`/browser fresh "${group}" → "${fresh}": ${deleted}`);
    return `${group} → ${fresh}${chats ? ` (${chats.join(', ') || 'no chats'})` : ' (no chats listed; browsers.yaml unchanged)'}: ${deleted}`;
  }
  // → { closed: ['its Chrome', …], unclosed }. `hosted`: the daemon listed a Chrome for it, so kill it even if
  // the spine's table lacks it.
  async function closeGroupBrowser(group, profileDir, hosted = false) {
    await _reattached;
    const live = _groups.get(profileDir);
    const tracked = chromeAlive(live) || _signin.has(profileDir) || hosted;
    // A Chrome nobody tracks may hold the profile. SingletonLock can be stale and its pid reused, so kill only a
    // pid that is a Chrome on this profile. Windows names no pid: nothing is killed.
    const lockHolder = tracked ? null : profileHolder(profileDir);
    const lockPid = /^pid (\d+)$/.exec(lockHolder ?? '')?.[1];
    const isOurChrome = lockPid && chromeProcesses().some((p) => String(p.pid) === lockPid && cmdUsesProfile(p.cmd, profileDir, platform));
    const holder = lockPid && !isOurChrome ? null : lockHolder;
    const holderPid = isOurChrome ? lockPid : undefined;
    const chrome = tracked || !!holderPid;
    if (tracked) { chromeHost?.kill(group); _groups.delete(profileDir); }
    else if (holderPid) killProcessTree(Number(holderPid));
    // The X server goes only after Chrome has written its profile and let go.
    for (let i = 0; chrome && hasScreens() && profileHolder(profileDir) && i < 40; i++) await pollSleep(250);
    _keep.delete(group); _linkChat.delete(group);
    const link = hasScreens() ? screenTunnel.close(group) : !!desktopScreen?.close?.(group, '/browser close');
    const screen = hasScreens() && browserScreens.close(group);
    const closed = [chrome && 'its Chrome', link && 'its link', screen && 'its screen'].filter(Boolean);
    onChromeLog(`/browser close "${group}": ${closed.join(', ') || 'nothing was open'}`);
    const unclosed = holder && !holderPid ? ` (a Chrome holds the profile; it could not be closed by pid)` : '';
    return { closed, unclosed };
  }
  // What is open, → [{ group, profileDir?, pid?, kind: 'egpt'|'signin'|null, display?, link }]. The daemon's list
  // is the truth, the spine's tables the fallback; a screen or link with no Chrome is a row too.

  async function openBrowsers() {
    await _reattached;
    const rows = new Map();
    const row = (group) => rows.get(group) ?? rows.set(group, { group, kind: null, link: false }).get(group);
    let hosted = null;
    try { hosted = chromeHost ? await chromeHost.list() : null; } catch { /* the daemon did not answer: the spine's tables below */ }
    if (hosted) for (const g of hosted) Object.assign(row(g.group), { profileDir: g.profileDir, pid: g.pid, kind: g.plain ? 'signin' : 'egpt' });
    else for (const e of _groups.values()) if (chromeAlive(e)) Object.assign(row(e.group), { profileDir: [..._groups].find(([, v]) => v === e)?.[0], pid: e.pid, kind: 'egpt' });
    for (const [profileDir, h] of _signin) Object.assign(row(h.group), { profileDir, pid: h.pid, kind: 'signin' });
    if (hasScreens()) {
      let screens = [];
      try { screens = browserScreens.open?.() ?? []; } catch { /* no list of screens: the Chromes' own */ }
      for (const s of screens) row(s.group).display = s.display;
      for (const g of await knownBrowserGroups()) if (screenTunnel?.isOpen(g)) row(g);
      for (const r of rows.values()) r.link = !!screenTunnel?.isOpen(r.group);
    }
    else if (desktopScreen) {
      for (const g of desktopScreen.groups?.() ?? []) row(g);
      for (const r of rows.values()) r.link = !!desktopScreen.isOpen(r.group);
    }
    return [...rows.values()].sort((a, b) => a.group.localeCompare(b.group));
  }
  // The chats that use a group, inverted from browsers.yaml.
  function chatsOf(group, table) {
    const names = [].concat(table?.[group] ?? []).map(String);
    const shown = names.length > 5 ? [...names.slice(0, 5), `+${names.length - 5} more`] : names;
    if (group === SHARED_GROUP) shown.push('every unlisted chat');
    if (group === BRAIN_GROUP) shown.push('the brain');
    return shown.join(', ');
  }
  // MB of the Chromes on this profile; null on Windows or when unreadable.
  function memoryOf(profileDir) {
    if (!profileDir || platform === 'win32') return null;
    try {
      let sum = 0, any = false;
      for (const p of chromeProcesses()) {
        if (!cmdUsesProfile(p.cmd, profileDir, platform)) continue;
        const b = rssOf(p.pid);
        if (b > 0) { sum += b; any = true; }
      }
      return any ? Math.round(sum / MB) : null;
    } catch { return null; }
  }
  // Minutes idle (activityOf; an untracked window has only the display's input), or null when unknown.
  function idleMinOf(r) {
    try {
      const e = [..._groups.values()].find((x) => x.group === r.group && chromeAlive(x));
      const at = e ? activityOf(e) : hasScreens() && r.display ? now() - browserScreens.idleMs(r.group) : null;
      return at == null ? null : Math.max(0, Math.floor((now() - at) / 60_000));
    } catch { return null; }
  }
  // /browsers: one line per open browser, or one line saying none is.
  async function browsersCmd() {
    const rows = await openBrowsers();
    if (!rows.length) return 'no browsers open.';
    let table = {};
    try { table = await browserGroups(); } catch { /* names are a nicety */ }
    const lines = rows.map((r) => {
      const chats = chatsOf(r.group, table);
      const screen = [r.display && `screen ${r.display}`, r.link && 'link open'].filter(Boolean).join(', ');
      const idle = idleMinOf(r);
      const mb = memoryOf(r.profileDir);
      const parts = [r.kind === 'signin' ? 'sign-in window' : r.kind === 'egpt' ? 'eGPT' : 'screen only, no Chrome', chats && `chats: ${chats}`, screen, idle != null && `idle ${idle < 1 ? '<1' : idle} min`, mb != null && `${mb} MB`].filter(Boolean);
      return `• ${r.group} — ${parts.join(' · ')}`;
    });
    return `browsers open (${rows.length}):\n${lines.join('\n')}`;
  }
  // /browser close all: each open browser closed as close does for one group; one summary.
  async function browserCloseAll() {
    const rows = await openBrowsers();
    if (!rows.length) return 'no browsers open: nothing to close.';
    const done = [];
    for (const r of rows) {
      const dir = r.profileDir ?? groupProfileOf({ key: '', name: r.group, group: r.group }).profileDir;
      const { closed, unclosed } = dir ? await closeGroupBrowser(r.group, dir, r.kind != null) : { closed: [], unclosed: ' (no usable profile)' };
      done.push(`${r.group} (${closed.join(', ') || 'was not open'}${unclosed})`);
    }
    return `closed ${rows.length} browser${rows.length === 1 ? '' : 's'}: ${done.join('; ')}. They start again on next need.`;
  }
  // The plain window's Chrome exited: the group is eGPT's again.
  function signinDone(dir, h) {
    _signin.delete(dir);
    onChromeLog(`"${h.group}" sign-in window (pid ${h.pid}) closed — its Chrome relaunches on next need`);
    if (h.chatId) Promise.resolve(send?.(h.chatId, `browser ${h.group} is back — signed-in session will be used`)).catch((e) => onChromeLog(`"${h.group}" back line not posted — ${e?.message ?? e}`));
  }

  // A boxed being's `browser start`: the one launch path, no arguments from the being, no tab list.
  // A running Chrome is reported, not relaunched.
  async function startBrowser(conversation) {
    const r = await ensureChrome(conversation);
    if (!r.client) return { ok: false, reason: 'no-browser', detail: r.why };
    return { ok: true, ...(r.launched ? { launched: true } : { alreadyRunning: true }), detail: `the "${r.group}" browser is ${r.launched ? 'up' : 'already running'}${r.pid ? ` (pid ${r.pid})` : ''}` };
  }

  // The /chrome report. Never throws.
  async function chromeReport(conversation) {
    const r = await ensureChrome(conversation);
    if (!r.client) return `no browser for this chat — ${r.why}`;
    const host = `the "${r.group}" browser (pipe)`;
    let tabs = null;
    try { tabs = await r.client.listTabs(); } catch { tabs = null; }
    if (!tabs) return `${host}: its tab list failed`;

    const lines = [`attached: ${host}`];
    if (r.launched && r.pid) lines.push(`launched: pid ${r.pid}`);
    lines.push(`tabs: ${tabs.length}`);
    for (const t of tabs.slice(0, CHROME_TAB_LIMIT)) {
      lines.push(`  · ${trunc(t?.title ?? '(untitled)', 48)}`);
      lines.push(`    ${trunc(t?.url ?? '', 72)}`);
    }
    if (tabs.length > CHROME_TAB_LIMIT) lines.push(`  … +${tabs.length - CHROME_TAB_LIMIT} more`);
    return '```yaml\n' + lines.join('\n') + '\n```';
  }

  // /tabs: like /chrome's list, with the 1-based index /tab and /close take. Never throws.
  async function tabsReport(c) {
    let tabs;
    try { tabs = await c.listTabs(); } catch { return 'no Chrome to list tabs from — try /<handle> chrome first'; }
    const lines = [`tabs: ${tabs.length}`];
    tabs.forEach((t, i) => {
      lines.push(`  ${i + 1} · ${trunc(t?.title ?? '(untitled)', 48)}`);
      lines.push(`      ${trunc(t?.url ?? '', 72)}`);
    });
    return '```yaml\n' + lines.join('\n') + '\n```';
  }

  // /open <url>. The reply names the url: a just-opened tab has no title yet.
  async function openTabCmd(c, url) {
    if (!c) return '/open: no browser for this chat';
    try { await c.openTab(url); return `opened: ${url}`; }
    catch (e) { return `/open: failed — ${e?.message ?? e}`; }
  }

  // The nth tab of a fresh listTabs(), as { tab } or { error }.
  async function nthTab(c, n) {
    let tabs;
    try { tabs = await c.listTabs(); } catch { return { error: 'no Chrome to list tabs from — try /<handle> chrome first' }; }
    const tab = tabs[n - 1];
    if (!tab) return { error: `no tab ${n} — ${tabs.length} open` };
    return { tab };
  }

  // /tab <n>
  async function activateTabCmd(c, n) {
    const { tab, error } = await nthTab(c, n);
    if (error) return `/tab: ${error}`;
    try { await c.activateTarget(tab.id); return `activated ${n} · ${trunc(tab?.title ?? '(untitled)', 48)}`; }
    catch (e) { return `/tab: failed — ${e?.message ?? e}`; }
  }

  // /close <n>
  async function closeTabCmd(c, n) {
    const { tab, error } = await nthTab(c, n);
    if (error) return `/close: ${error}`;
    try { await c.closeTab(tab.id); return `closed ${n} · ${trunc(tab?.title ?? '(untitled)', 48)}`; }
    catch (e) { return `/close: failed — ${e?.message ?? e}`; }
  }

  // /login <site>: the reply is the limb's outcome only; the limb keeps the secret.
  async function loginCmd(ev, site) {
    if (typeof requestLogin !== 'function') return `/login: the auto-login limb isn't wired on this node`;
    const { conversation, client, why } = await chatChromeOf(surfaceOf(ev), ev.chatId);
    if (!client) return `/login: no browser for this chat${why ? ` — ${why}` : ''}`;
    try { return `/login ${site} → ${await requestLogin(site, { conversation, client })}`; }
    catch (e) { return `/login: failed — ${e?.message ?? e}`; }
  }

  const ROOM_USAGE = 'usage: /<handle> rooms | /<handle> rooms create <name> | /<handle> rooms join|leave|members <room> | /<handle> rooms delete [force] <room>';
  const MEMBERS_USAGE = 'usage: /<handle> members | /<handle> members add tab <n> [alias=<name>|<name>] | /<handle> members add group <chat name|id> | /<handle> members remove <id|name> | /<handle> members mode <disable|mention|all> <id|name>';
  const noRoomMsg = (slug) => `no room '${slug}' — /rooms lists them, /rooms create ${slug} makes it`;

  // /rooms, verb first: {create, join, leave, members, delete, help}, then the room name. An unknown first
  // token never touches a room, so a typo cannot render a room that does not exist.
  async function room(ev, first, rest) {
    if (!first || first === 'help') { await send?.(ev.chatId, ROOM_USAGE); return; }
    if (first === 'create') { await roomCreate(ev, rest); return; }
    if (first === 'join') {
      if (!rest) { await send?.(ev.chatId, ROOM_USAGE); return; }
      await roomJoin(ev, rest); return;
    }
    if (first === 'leave') {
      if (!rest) {
        const current = curRoomName(ev);
        if (!current) { await send?.(ev.chatId, 'not in any room'); return; }
        await roomLeave(ev, current); return;
      }
      await roomLeave(ev, rest); return;
    }
    if (first === 'members') {
      if (!rest) { await send?.(ev.chatId, ROOM_USAGE); return; }
      // Only an existing room has a roster.
      const room = await roomOnDisk(rest);
      if (!room) { await send?.(ev.chatId, noRoomMsg(rest)); return; }
      // Labelled by the slug actually read.
      await send?.(ev.chatId, await renderMembers(ev, room, room.slug)); return;
    }
    if (first === 'delete') {
      const forceMatch = /^force\s+(.+)$/i.exec(rest || '');
      const force = !!forceMatch;
      const name = forceMatch ? forceMatch[1] : rest;
      if (!name) { await send?.(ev.chatId, ROOM_USAGE); return; }
      await roomDelete(ev, name, force); return;
    }
    // Never a room lookup.
    await send?.(ev.chatId, `/rooms: unknown verb "${first}" — create|join|leave|members|delete`);
  }

  // /agents: validates the verb and value, resolves the conversation (slugArg, else the joined room, else
  // here) and the being(s), then calls the verb's handler, which resolves nothing again. args =
  // [handle | 'force all', verb?, value?]. `named` is the reply's word for the being(s).
  async function agentsCmd(ev, slugArg, args) {
    const [handleArg, subRaw, valueRaw] = args;
    if (!handleArg) { await send?.(ev.chatId, AGENTS_USAGE); return; }
    if (!loadState || !writeState) { await send?.(ev.chatId, '/agents: conversation state not wired'); return; }
    const sub = subRaw?.toLowerCase() || null;
    // Refused by name: `restart` reads as the node lifecycle command.
    if (sub && Object.hasOwn(RETIRED_AGENT_SUBS, sub)) {
      await send?.(ev.chatId, `/agents: "${subRaw}" is not a verb here any more — did you mean \`${hintOf('agents', ev)} ${RETIRED_AGENT_SUBS[sub]} ${handleArg}\`? (${hintOf('restart', ev)} is the NODE's lifecycle; ${RETIRED_AGENT_SUBS[sub]} gives this conversation a new thread). Nothing was changed.`);
      return;
    }
    if (sub && !LIVE_AGENT_SUBS.includes(sub)) {
      await send?.(ev.chatId, `/agents: unknown subcommand "${subRaw}" — ${LIVE_AGENT_SUBS.join('|')} (mode <${AUTO_MODES.join('|')}>, access_level <${ACCESS_LEVELS.join('|')}>). Verb first: ${hintOf('agents', ev)} <sub> <handle>.`);
      return;
    }
    if (sub === 'mode') {
      const mode = valueRaw?.toLowerCase() || null;
      if (!mode) { await send?.(ev.chatId, `/agents: mode needs a value — one of: ${AUTO_MODES.join(', ')}`); return; }
      if (!isAutoMode(mode)) { await send?.(ev.chatId, `/agents: unknown mode "${mode}" — use one of: ${AUTO_MODES.join(', ')}`); return; }
    }
    if (sub === 'access_level' && !isAccessLevel(valueRaw?.toLowerCase())) {
      await send?.(ev.chatId, `usage: ${hintOf('agents', ev)} access_level ${ACCESS_LEVELS.join('|')} [<handle>|force all]`);
      return;
    }
    if (handleArg.toLowerCase() === 'all') {
      const forced = [hintOf('agents', ev), subRaw, valueRaw, FORCE_ALL, slugArg].filter(Boolean).join(' ');
      await send?.(ev.chatId, `/agents: \`all\` changes every being at once — say \`${forced}\` to mean it. Nothing was changed.`);
      return;
    }

    let state;
    try { state = await loadState(); } catch (e) { await send?.(ev.chatId, `/agents: failed — ${e?.message ?? e}`); return; }

    // Bare means the joined room when there is one, else this chat; an explicit conversation wins.
    let surface = ev.surface, jid = ev.chatId, where = 'here';
    if (slugArg) {
      const r = resolveTarget(state, slugArg, ev.surface);
      if (r.error) { await send?.(ev.chatId, `/agents: ${r.error}`); return; }
      surface = r.surface; jid = r.jid; where = `for ${r.name}`;
    } else {
      const room = currentRoomOf(ev.surface);
      if (room) {
        const r = resolveTarget(state, room, ev.surface);
        if (r.error) { await send?.(ev.chatId, `/agents: ${r.error}`); return; }
        surface = r.surface; jid = r.jid; where = `for ${r.name}`;
      }
    }

    // The argument is a HANDLE; records are keyed by being key, so it is resolved through the router's
    // `addressed` (same winner as a typed @mention) before anything is written: writing under the typed
    // word would invent a new record and leave the real thread alone.
    // Only other way to name a being: a resident with no config.yaml entry, by its record name. A key its
    // own agent does not answer to belongs to another node's being, which would act on the same command.
    // Anything else: no chat reply and nothing written.
    let handles, named;
    if (handleArg === FORCE_ALL) {
      // Every resident of the conversation, as keys. Each node acts on its own state only.
      const entry = getContact(state, surface, jid)?.entry;
      handles = residentsOf(entry);
      if (!handles.length) { onLog(`/agents: force all — no resident beings ${where} on this node`); return; }
      named = handles.join(', ');
    } else {
      const typed = handleArg.toLowerCase();
      const agentsMap = (cfg() ?? {}).agents ?? {};
      const residents = residentsOf(getContact(state, surface, jid)?.entry);
      const configKey = (n) => Object.keys(agentsMap).some((k) => !k.startsWith('_') && k.toLowerCase() === n);
      const key = addressed(typed, agentsMap, { addressWithoutAt: true })[0]?.name
        ?? (!configKey(typed) ? residents.find((h) => String(h).toLowerCase() === typed) : null)
        ?? null;
      if (!key) {
        // Silent in the chat: the node hosting it answers. The audit line says it is not here.
        onLog(`/agents: no being on this node answers to "${handleArg}" — silent (addressable here: ${[...new Set(addressableTokens(agentsMap))].join(', ')})`);
        return `no ${handleArg} in node ${cfg()?.node_name ?? '?'}`;
      }
      handles = [key];
      named = typed === String(key).toLowerCase() ? key : `${handleArg} (${key})`;
    }

    if (sub === 'refresh') { await agentsRefresh(ev, surface, jid, where, handles, state, named); return; }
    if (sub === 'reset') { await agentsReset(ev, surface, jid, where, handles, state, named); return; }
    if (sub === 'rethread') { await agentsRethread(ev, surface, jid, where, handles, state, named); return; }
    if (sub === 'compact') { await agentsCompact(ev, surface, jid, where, handles, state, named); return; }
    if (sub === 'stop') { await agentsStop(ev, surface, jid, where, handles, named); return; }
    if (sub === 'mode') { await agentsMode(ev, surface, jid, where, handles, valueRaw.toLowerCase(), state, named); return; }
    if (sub === 'access_level') { await agentsAccessLevel(ev, surface, jid, where, handles, valueRaw.toLowerCase(), state, named); return; }
    await send?.(ev.chatId, await agentsStatus(ev, surface, jid, handles, state, named));
  }

  // A being's state lives at its scope, not necessarily at the chat the command was typed in: a room and its
  // wa-group members are one being (one thread, warm CLI, access_level). The address comes from brain's
  // scopeOf, the one turns use, never derived here. Never throws; on failure the conversation is its own
  // scope, which is only narrower than asked.
  async function scopeAt(being, ev, surface, jid) {
    let s = null;
    try { s = await scopeOf?.(being, { ...ev, surface, chatId: jid }); }
    catch (e) { onLog(`/agents: scope ${being} ${surface}/${jid}: ${e?.message ?? e}`); }
    const moved = !!s?.surface && s.chatId != null && !(s.surface === surface && String(s.chatId) === String(jid));
    return moved ? { surface: s.surface, chatId: s.chatId, moved: true } : { surface, chatId: jid, moved: false };
  }

  // refresh/rethread/reset act on one folder, so they need one scope. `all` can straddle two (an agent may pin
  // its own scope): refused before any write.
  async function oneScope(handles, ev, surface, jid) {
    const scopes = [];
    for (const h of handles) scopes.push([h, await scopeAt(h, ev, surface, jid)]);
    const addrs = new Set(scopes.map(([, s]) => `${s.surface}/${s.chatId}`));
    if (addrs.size > 1) return { error: `${scopes.map(([h, s]) => `${h} lives in ${s.surface}/${s.chatId}`).join(', ')} — name them one at a time` };
    return scopes[0][1];
  }

  // The reply's name for the place written: the real address when a scope moved, else `where`.
  const whereWrote = (scopes, where) => (scopes.some((s) => s.moved)
    ? `on ${[...new Set(scopes.map((s) => `${s.surface}/${s.chatId}`))].join(', ')}`
    : where);

  // A retiring thread's CLI store (~/.egpt-jsonl/<threadId>, the model's own memory) moves to the room's
  // cliStoresDir, under the archived folder on reset. Moved, never deleted. Call it after the verb's own work, so
  // a failure costs a store and not the verb. Never throws. null = no store, else { dest } or { error }.
  async function moveCliStore(threadId, destDir) {
    const src = jsonlStoreDirOf(threadId, { jsonlStoreRoot });
    if (!src) return null;   // no thread id
    try { await stat(src); } catch { return null; }   // nothing on disk
    if (!destDir) {
      const detail = `${src} — the conversation folder was not archived, so there is nowhere beside it to put the store`;
      onLog(`/agents: CLI store NOT moved — ${detail}`);
      return { error: detail };
    }
    // basename: cannot climb out of destDir.
    const dest = join(destDir, cliStoreName(basename(src)));
    try {
      await mkdir(destDir, { recursive: true });
      await rename(src, dest);
      return { dest };
    } catch (e) {
      const detail = `${src} → ${dest}: ${e?.message ?? e}`;
      onLog(`/agents: CLI store NOT moved — ${detail}`);
      return { error: detail };
    }
  }

  // The reply clause about stores, empty when there were none. `where` names whose transcripts/ folder.
  const cliStoresRel = () => { const r = Room.forChat('whatsapp', 'x'); return relative(r.baseDir(), r.cliStoresDir).split(sep).join('/'); };
  const cliStoreNote = (results, where = '') => (results.length
    ? ` ${results.map(([h, r]) => (r.error
      ? `⚠️ ${h}'s CLI store was NOT moved (${r.error}) — it is still where it was`
      : `${h}'s CLI store moved to ${where}${cliStoresRel()}/${basename(r.dest)}`)).join('; ')}.`
    : '');

  // /agents reset: archive the conversation's folder, wipe the target beings' registry blocks, reseed a fresh tree
  // at the same path. Other residents keep theirs. access_level and allowed_users are grants and survive. Acts on
  // the scope the being lives in (scopeAt). The next message starts a fresh thread.
  async function agentsReset(ev, surface, jid, where, handles, state, named = handles.join(', ')) {
    const sc = await oneScope(handles, ev, surface, jid);
    if (sc.error) { await send?.(ev.chatId, `/agents: reset — ${sc.error}`); return; }
    if (forkKeyOf(state, sc.surface, sc.chatId)) { await send?.(ev.chatId, '/agents: reset — this /split fork shares its parent\'s folder; use rethread for a new thread here, or reset in the main chat'); return; }
    const room = sc.moved ? await resolveConvRoom(sc.surface, sc.chatId)
      : (where === 'here') ? await convRoomOf(ev) : await resolveConvRoom(surface, jid);
    if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }
    where = whereWrote([sc], where);

    // Archive: the flat conversations/archive/ under EGPT_HOME, away from the live folders.
    const archiveRoot = join(EGPT_HOME, 'conversations', 'archive');
    const archivedDir = join(archiveRoot, `${room.slug}-archived-${slugSuffix()}`);
    const base = room.baseDir();
    // No folder yet (no turn has run): nothing to archive, reseed anyway.
    let archived = false;
    try { await mkdir(archiveRoot, { recursive: true }); await rename(base, archivedDir); archived = true; } catch { /* nothing to archive yet */ }

    // Read before the wipe: the grants to reapply, and the thread ids that key the CLI stores.
    const retiring = handles.map((h) => [h, getBeing(state, sc.surface, sc.chatId, h)?.threadId ?? null]);
    const preserved = handles.map((h) => {
      const b = getBeing(state, sc.surface, sc.chatId, h);
      const fields = {};
      if (b?.accessLevel != null) fields.access_level = b.accessLevel;
      if (b?.allowedUsers != null) fields.allowed_users = b.allowedUsers;
      if (b?.allowedUsersInheritance != null) fields.allowed_users_inheritance = b.allowedUsersInheritance;
      return [h, fields];
    });
    let next = state;
    for (const h of handles) next = deleteBeing(next, room.surface, room.slug, h);
    for (const [h, fields] of preserved) {
      if (Object.keys(fields).length) next = patchBeing(next, sc.surface, sc.chatId, h, fields);
    }
    try { await writeState(next); } catch (e) { onLog(`/agents reset ${ev.chatId}: ${e?.message ?? e}`); }

    // Reseed a pristine tree at the original path, as /rooms create does.
    await room.ensureTree({ io: { mkdir } });
    await seedIdentityLayers(room, 'egpt', { io: { mkdir, readFile, writeFile } });

    // Stores go into the archived folder, never the fresh one.
    const stores = [];
    for (const [h, tid] of retiring) {
      const r = await moveCliStore(tid, archived ? join(archivedDir, relative(room.baseDir(), room.cliStoresDir)) : null);
      if (r) stores.push([h, r]);
    }

    // The reply never shows the archive path.
    await send?.(ev.chatId, `✅ ${room.slug} reset ${where === 'here' ? '' : where + ' '}— ${named} state cleared (access_level/allowed_users preserved), next message starts fresh.${cliStoreNote(stores, 'the archived folder\'s ')}`);
  }

  // /agents refresh: re-copies the shared layers into <room>/directives/ now, and clears identityInjectedAt so the
  // running thread is re-fed identity on its next turn (an idle CLI session cannot be pushed to). Same thread,
  // nothing moved. The 'egpt' argument only selects the identity slot, which is never written here. Acts on the
  // scope the being lives in.
  async function agentsRefresh(ev, surface, jid, where, handles, state, named = handles.join(', ')) {
    const sc = await oneScope(handles, ev, surface, jid);
    if (sc.error) { await send?.(ev.chatId, `/agents: refresh — ${sc.error}`); return; }
    const room = sc.moved ? await resolveConvRoom(sc.surface, sc.chatId)
      : (where === 'here') ? await convRoomOf(ev) : await resolveConvRoom(surface, jid);
    if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }
    where = whereWrote([sc], where);
    let wrote = [];
    try {
      // Never throws; returns what it wrote.
      wrote = await seedIdentityLayers(room, 'egpt', { io: { mkdir, readFile, writeFile }, overwrite: true });
      let next = state;
      for (const h of handles) next = patchBeing(next, sc.surface, sc.chatId, h, { identityInjectedAt: null });
      await writeState(next);
    } catch (e) { onLog(`/agents refresh ${ev.chatId}: ${e?.message ?? e}`); await send?.(ev.chatId, `/agents: refresh failed — ${e?.message ?? e}`); return; }
    // An empty copy is said as such.
    const copied = wrote.length ? `directives/ re-copied (${wrote.join(', ')})` : 'directives/ re-copied: NOTHING was written (no layer had content to copy)';
    await send?.(ev.chatId, `✅ ${named} refresh ${where} — ${copied}; identity re-feeds into the RUNNING thread on its next turn (threadId unchanged, nothing moved, context kept).`);
  }

  // /agents rethread: clears only threadId (mode, access_level etc. survive) and rolls transcript.md into
  // transcripts/ under the retiring thread's id; the folder stays. No evictWarm: warm-sessions drops an entry
  // whose session id differs from the turn's. Acts on the scope the being lives in; only the accum boundary
  // goes to the typed chat, whose transcript the accum window reads.
  async function agentsRethread(ev, surface, jid, where, handles, state, named = handles.join(', ')) {
    try {
      const r = await rethreadAt(ev, surface, jid, where, handles, state);
      if (r.error) { await send?.(ev.chatId, r.error); return; }
      // A roll that did not happen is said, not folded into the ✅.
      const rolled = r.dest
        ? `and ${transcriptFile()} moved to transcripts/${basename(r.dest)}`
        : `but ${transcriptFile()} was NOT moved (nothing written there yet, or it names no thread to file it under)`;
      await send?.(ev.chatId, `✅ ${named} rethread ${r.where} — threadId cleared, ${rolled}.${cliStoreNote(r.stores)} An accum boundary is marked in ${transcriptFile()}, so nothing said before now is fed back; the next message starts a fresh session (mode/access_level unchanged, the conversation folder stays where it is — /agents reset is what archives).`);
      await rethreadBoundary(ev, surface, jid, handles, state);
    } catch (e) { onLog(`/agents rethread ${ev.chatId}: ${e?.message ?? e}`); await send?.(ev.chatId, `/agents: rethread failed — ${e?.message ?? e}`); }
  }

  // The rethread itself, shared with endConversation. { error } before any write, else { where, dest, stores }.
  // The caller marks the accum boundary after.
  async function rethreadAt(ev, surface, jid, where, handles, state) {
    const sc = await oneScope(handles, ev, surface, jid);
    if (sc.error) return { error: `/agents: rethread — ${sc.error}` };
    const room = sc.moved ? await resolveConvRoom(sc.surface, sc.chatId)
      : (where === 'here') ? await convRoomOf(ev) : await resolveConvRoom(surface, jid);
    if (!room) return { error: "can't resolve this conversation's room" };
    // Read before the ids are nulled: they key the CLI stores.
    const retiring = handles.map((h) => [h, getBeing(state, sc.surface, sc.chatId, h)?.threadId ?? null]);
    let next = state;
    for (const h of handles) next = patchBeing(next, sc.surface, sc.chatId, h, { threadId: null });
    await writeState(next);
    const dest = await rollTranscript(room.surface, room.slug, { io: { readFile, writeFile, rename, mkdir, readdir }, key: forkKeyOf(state, sc.surface, sc.chatId) });
    // After the roll, so a store that cannot move never costs the rethread.
    const stores = [];
    for (const [h, tid] of retiring) {
      const r = await moveCliStore(tid, room.cliStoresDir);
      if (r) stores.push([h, r]);
    }
    return { where: whereWrote([sc], where), dest, stores };
  }

  // A chatbox visitor's "end conversation" (bridges/http.mjs): rethread every being there, with no reply in the
  // chat. Returns the beings rethreaded; throws when it could not.
  async function endConversation(ev) {
    const state = await loadState();
    const handles = residentsOf(getContact(state, ev.surface, ev.chatId)?.entry);
    if (!handles.length) return [];
    const r = await rethreadAt(ev, ev.surface, ev.chatId, 'here', handles, state);
    if (r.error) throw new Error(r.error);
    await rethreadBoundary(ev, ev.surface, ev.chatId, handles, state);
    return handles;
  }

  // The accum boundary, one withheld reply line per being: `mode: accum` reads the gap since the last turn from
  // transcript.md, which would hand a rethreaded being old history when the roll moved nothing. Must be a single
  // block (a blank line would leak its tail into the window) and written after the confirmation, which boot also
  // records. It lands in the named conversation, not the one the command was typed in.
  async function rethreadBoundary(ev, surface, jid, handles, state) {
    const contact = getContact(state, surface, jid);
    const chatName = contact?.entry?.pushedName ?? contact?.slug ?? ev.chatName;
    const at = { ...ev, surface, chatId: jid, chatName };
    for (const h of handles) {
      await logTranscript(at, { text: `${RETHREAD_NOTE}; nothing above this line is in context`, being: h, surfaced: false });
    }
  }

  // /agents compact: handoff + /compact now, same thread. It can wait minutes and a command holds the inbound
  // pump, so this answers at once and reports again when done.
  async function agentsCompact(ev, surface, jid, where, handles, state, named = handles.join(', ')) {
    const scopes = [], parts = [], started = [];
    for (const h of handles) {
      const sc = await scopeAt(h, ev, surface, jid);
      scopes.push(sc);
      const sessionId = getBeing(state, sc.surface, sc.chatId, h)?.threadId ?? null;
      let r = null;
      if (sessionId) {
        try { r = await compactBeing(h, { ...ev, surface: sc.surface, chatId: sc.chatId }, { sessionId }); }
        catch (e) { r = { ok: false, reason: e?.message ?? String(e) }; }
      }
      const said = !sessionId ? 'no thread, nothing to compact'
        : !r?.ok ? `nothing to compact — ${r?.reason ?? 'no answer'}`
        : `${r.inFlight ? 'queued behind the turn in flight' : 'started'}: handoff, then /compact (same thread)`;
      parts.push(handles.length > 1 ? `${h}: ${said}` : said);
      if (r?.ok) started.push([handles.length > 1 ? h : named, r.done]);
    }
    where = whereWrote(scopes, where);
    await send?.(ev.chatId, `${started.length ? '🗜️ ' : ''}${named} compact ${where} — ${parts.join('; ')}.`);
    for (const [who, done] of started) {
      Promise.resolve(done)
        .then((r) => send?.(ev.chatId, compactedLine(who, where, r)), (e) => send?.(ev.chatId, `⚠️ ${who} compact ${where} failed: ${e?.message ?? e}`))
        .catch((e) => onLog(`/agents compact ${ev.chatId}: ${e?.message ?? e}`));
    }
  }
  const kTok = (n) => `${Math.round(n / 1000)}k`;
  function compactedLine(who, where, r) {
    if (!r?.compacted) return `⚠️ ${who} compact ${where} failed: ${r?.reason ?? 'nothing was compacted'}`;
    const size = Number.isFinite(r.tokens) && r.window > 0
      ? `was ${kTok(r.tokens)} tokens (${Math.round((r.tokens / r.window) * 100)}% of ${kTok(r.window)})` : 'done';
    const handoff = r.handoff === true ? '; handoff written first' : r.handoff === false ? '; ⚠️ the handoff turn FAILED (compacted anyway)' : '';
    return `✅ ${who} compacted ${where} — ${size}${handoff}; same thread, identity re-feeds on its next turn.`;
  }

  // /agents stop: interrupt the turn in flight (else end its process). Thread and transcript untouched.
  async function agentsStop(ev, surface, jid, where, handles, named = handles.join(', ')) {
    const scopes = [], parts = [];
    let any = false;
    for (const h of handles) {
      const sc = await scopeAt(h, ev, surface, jid);
      scopes.push(sc);
      let r;
      try { r = await stopBeing(h, { ...ev, surface: sc.surface, chatId: sc.chatId }); }
      catch (e) { r = { stopped: false, reason: e?.message ?? String(e) }; }
      if (r?.stopped) any = true;
      const said = r?.stopped === 'interrupt' ? 'interrupted the turn in flight'
        : r?.stopped === 'evict' ? 'ended its process mid-turn (no interrupt took)'
        : `nothing in flight${r?.reason ? ` (${r.reason})` : ''}`;
      parts.push(handles.length > 1 ? `${h}: ${said}` : said);
    }
    const tail = any ? ' — same thread, transcript untouched; queued messages run next' : '';
    await send?.(ev.chatId, `${any ? '⏹️ ' : ''}${named} stop ${whereWrote(scopes, where)} — ${parts.join('; ')}${tail}.`);
  }

  // /agents mode: sets agents.<being>.mode. The one verb that writes at the typed chat, not the being's scope:
  // gating reads mode from the chat the message arrived in.
  async function agentsMode(ev, surface, jid, where, handles, mode, state, named = handles.join(', ')) {
    try {
      let next = state;
      // An alias room keeps its mode on its own entry: patchBeing would follow aliasOf and write the origin.
      for (const h of handles) {
        const { aliasOf, ...room } = next.contacts?.[surface]?.[jid] ?? {};
        next = aliasOf
          ? aliasContact(next, surface, jid, aliasOf, { ...room, agents: { ...room.agents, [h]: { ...room.agents?.[h], mode } } })
          : patchBeing(next, surface, jid, h, { mode });
      }
      await writeState(next);
      await send?.(ev.chatId, `✅ ${named} mode ${where} → ${mode}`);
    } catch (e) { onLog(`/agents mode ${ev.chatId}: ${e?.message ?? e}`); await send?.(ev.chatId, `/agents: mode failed — ${e?.message ?? e}`); }
  }

  // /agents access_level: writes only access_level; each turn reads config/permissions/<level>.md fresh.
  async function agentsAccessLevel(ev, surface, jid, where, handles, target, state, named = handles.join(', ')) {
    const perm = loadPermissionLevel(target);
    if (!perm) { await send?.(ev.chatId, `/agents: permissions file for "${target}" not found or unparseable`); return; }
    const scopes = [];
    try {
      let next = state;
      for (const h of handles) {
        // Written at the being's scope, where turns read it.
        const sc = await scopeAt(h, ev, surface, jid);
        scopes.push(sc);
        next = patchBeing(next, sc.surface, sc.chatId, h, { access_level: target });
        // A warm process fixes its allowedTools at open, so it is evicted, through the brain's own evict (it
        // knows the key that actually ran).
        await evictWarm(h, { ...ev, surface: sc.surface, chatId: sc.chatId });
      }
      await writeState(next);
    } catch (e) { onLog(`/agents access_level ${ev.chatId}: ${e?.message ?? e}`); await send?.(ev.chatId, `/agents: access_level failed — ${e?.message ?? e}`); return; }
    // What each tier means; a level with no line names its file.
    const blurb = {
      regular: 'confined default tools',
      all: 'unconfined: full filesystem, bare Bash',
      sandbox: "all's capability, but only ever inside the OS sandbox",
      reader: 'Read, Glob and Grep in its own folder only',
    }[target] ?? `see config/permissions/${target}.md`;
    await send?.(ev.chatId, `✅ ${named} access ${whereWrote(scopes, where)} → ${target} (${blurb})`);
  }

  // /agents status: live, one fenced block per being, read at each being's scope. A header line names the typed
  // handle when it differs from the key. Never throws.
  async function agentsStatus(ev, surface, jid, handles, state, named = handles.join(', ')) {
    const blocks = [];
    for (const h of handles) blocks.push(agentsBeingBlock(await scopeAt(h, ev, surface, jid), surface, jid, h, state));
    const head = (handles.length === 1 && named !== handles[0]) ? `${named}\n` : '';
    return head + '```yaml\n' + blocks.join('\n---\n') + '\n```';
  }

  // One being's block, resolved as its next turn will be (resolveBeingDef, then the access-level override, then
  // tool coercion). `sc` is its scope; only `mode` is read at the typed chat.
  function agentsBeingBlock(sc, surface, jid, handle, state) {
    try {
      // Every node hears the command, so a being that is neither configured here nor resident is said to be
      // absent: resolveBeingDef always returns some def and would make it look real.
      const b = getBeing(state, sc.surface, sc.chatId, handle);
      if (!((cfg() ?? {}).agents ?? {})[handle] && !b?.present) {
        return `being: ${handle}\nnot configured on this node`;
      }
      const c = getContact(state, sc.surface, sc.chatId);
      const slug = c?.slug ?? sc.chatId;
      let convDir = null;
      try { convDir = slugDir(sc.surface, slug); } catch { /* non-default surface */ }

      let def = null;
      // This conversation's own `configuration:`, as the next turn will pass it.
      try { def = resolveBeingDef(handle, convDir, { getConfig: cfg, brains, brainType: CCODE, configuration: b?.configuration, onLog }); } catch { def = null; }
      if (def && isAccessLevel(b?.accessLevel)) {
        const perm = loadPermissionLevel(b.accessLevel);
        if (perm) def = { ...def, dangerously_skip_permissions: perm.dangerouslySkipPermissions, allowed_tools: perm.allowedTools };
      }
      const previewDef = def ? (def.dangerously_skip_permissions === true ? def : coerceAllowedTools(def)) : null;

      // A ccode run always has a concrete model and effort; a local engine may have neither.
      const ccode = (previewDef?.type ?? CCODE) === CCODE;
      const modelVal = previewDef?.model ?? (ccode ? DETERMINISTIC_MODEL : null);
      const effortVal = previewDef?.effort ?? (ccode ? DETERMINISTIC_EFFORT : null);
      const toolsRaw = previewDef?.allowed_tools ?? DEFAULT_ALLOWED_TOOLS;
      const toolsVal = Array.isArray(toolsRaw) ? `[${toolsRaw.join(', ')}]` : (toolsRaw ?? '?');
      const homeDir = previewDef?.cwd ?? convDir ?? '?';
      // Where the def came from: this conversation's `configuration:`, else config.yaml's.
      const confOf = (c) => (c && typeof c === 'object' ? JSON.stringify(c) : String(c));
      const confVal = b?.configuration != null
        ? `${confOf(b.configuration)} (this conversation)`
        : `${confOf(((cfg() ?? {}).agents ?? {})[handle]?.configuration ?? 'none')} (config.yaml)`;
      // The same probe /status uses.
      let contextVal = 'no thread';
      if (b?.threadId) {
        try {
          const p = compactionPolicy(cfg(), modelVal, compactionOverrideOf(b, cfg(), handle));
          const { tokens } = dueFor({ sessionId: b.threadId, model: modelVal, window: p.window }, { ratio: p.ratio });
          contextVal = Number.isFinite(tokens) ? `${tokens} tok (${Math.round((tokens / p.window) * 100)}% of ${p.window})` : 'no session file';
        } catch { contextVal = '?'; }
      }

      return [
        `being: ${handle}`,
        `name: ${previewDef?.name ?? handle}`,
        `surface: ${sc.surface}`,
        `slug: ${slug}`,
        // mode is the typed chat's.
        `mode: ${getBeing(state, surface, jid, handle)?.mode ?? 'default'}`,
        `access_level: ${b?.accessLevel ?? 'unset'}`,
        `configuration: ${confVal}`,
        `engine: ${previewDef?.type ?? CCODE}`,
        `model: ${modelVal ?? 'inherit (CLI default)'}`,
        `effort: ${effortVal ?? 'inherit (CLI default)'}`,
        `allowed_tools: ${toolsVal}`,
        `thread_id: ${b?.threadId ?? 'not started'}`,
        `context: ${contextVal}`,
        `conversation_dir: ${convDir ?? '?'}`,
        `home_dir: ${homeDir}`,
      ].join('\n');
    } catch (e) { return `being: ${handle}\nerror: ${e?.message ?? e}`; }
  }

  // The room called <name> if its folder exists, else null. A read never mints: resolveConvRoom would leave a
  // contact entry behind for a typo.
  async function roomOnDisk(name) {
    const room = Room.forChat('room', sanitizeName(name));
    try { await stat(room.baseDir()); return room; } catch { return null; }
  }

  // /rooms create: a room is a conversation on surface `room` with its name as chatId. The one room path that
  // mints a contact.
  async function roomCreate(ev, name) {
    // Refuse an empty or punctuation-only name before touching fs.
    if (!name || !/[a-z0-9]/i.test(name)) { await send?.(ev.chatId, 'usage: /<handle> rooms create <name>'); return; }
    const r = await resolveConvRoom('room', name);
    if (!r) { await send?.(ev.chatId, `can't resolve room '${name}'`); return; }
    const slug = r.slug;
    const rel = `rooms/${slug}/`;
    // An existing room folder is never clobbered.
    try { await stat(r.baseDir()); await send?.(ev.chatId, `room ${slug} already exists at ${rel}`); return; }
    catch { /* absent → create below */ }
    await r.ensureTree({ io: { mkdir } });
    // Seeds directives/ like a conversation. Never throws, so a failed seed still leaves a created room.
    await seedIdentityLayers(r, 'egpt', { io: { mkdir, readFile, writeFile } });
    await send?.(ev.chatId, `room ${slug} created at ${rel}`);
  }

  // /rooms: the saved rooms with member counts, the current one marked. Never throws. Names are slugs, so they go
  // through Room.forChat: resolveConvRoom would mint a contact for each.
  async function roomsList(ev) {
    const names = listRoomNames();
    if (!names.length) return 'no rooms yet — /rooms create <name> to make one';
    const cur = curRoomName(ev);
    const lines = ['rooms:'];
    for (const name of names) {
      let n = 0;
      try { n = (await Room.forChat('room', name).members()).length; } catch { n = 0; }
      lines.push(`  · ${name}   ${n} members${name === cur ? '   (current)' : ''}`);
    }
    return lines.join('\n');
  }

  // /rooms join <slug>: the current room for this surface, in memory.
  async function roomJoin(ev, slug) {
    currentRoom.set(surfaceOf(ev), slug);
    onRoomChange(surfaceOf(ev), slug);
    await send?.(ev.chatId, `joined '${slug}' — now current.`);
  }

  // /rooms leave [<slug>], only if <slug> is current.
  async function roomLeave(ev, slug) {
    if (curRoomName(ev) === slug) { currentRoom.delete(surfaceOf(ev)); onRoomChange(surfaceOf(ev), null); await send?.(ev.chatId, `left '${slug}' — no current room.`); return; }
    await send?.(ev.chatId, `not in '${slug}' — current room is ${curRoomName(ev) ? `'${curRoomName(ev)}'` : 'none'}`);
  }

  // /rooms delete [force] <slug>: irreversible. Without `force` only a still-seeded-only room is removed.
  async function roomDelete(ev, slug, force) {
    // The room's contact entry stays in conv-state.
    const room = await roomOnDisk(slug);
    if (!room) { await send?.(ev.chatId, noRoomMsg(slug)); return; }
    if (!force) {
      const contents = await roomContents(room);
      if (contents.length) {
        await send?.(ev.chatId, `room ${slug} has content — ${contents.join(', ')} — ${hintOf('rooms', ev)} delete force ${slug} to remove anyway`);
        return;
      }
    }
    await rm(room.baseDir(), { recursive: true, force: true });
    for (const [surface, cur] of currentRoom) if (cur === slug) { currentRoom.delete(surface); onRoomChange(surface, null); }
    await send?.(ev.chatId, `room ${slug} deleted`);
  }

  // What a room holds beyond the seeded skeleton, via Room's own getters. directives/ counts only names that are
  // not the seeded ones.
  async function roomContents(room) {
    const parts = [];
    try { await stat(room.transcriptPath); parts.push(basename(room.transcriptPath)); } catch { /* none */ }
    for (const dir of new Set([room.mediaDir, room.filesDir, room.scriptsDir, room.transcriptsDir, room.cliStoresDir])) {   // a retired thread's CLI store is content too
      let names = [];
      try { names = await readdir(dir); } catch { names = []; }
      if (names.length) parts.push(`${names.length} file${names.length === 1 ? '' : 's'} in ${basename(dir)}/`);
    }
    let idNames = [];
    try { idNames = await readdir(room.directivesDir); } catch { idNames = []; }
    const skeleton = await skeletonIdentityFiles('egpt');
    const extra = idNames.filter((n) => !skeleton.has(n));
    if (extra.length) parts.push(`${extra.length} extra file${extra.length === 1 ? '' : 's'} in directives/`);
    return parts;
  }

  // A room's roster as a fenced yaml block. A brain is "active" when its targetId is a live tab; other kinds
  // always are.
  // The shell lobby's default members, this node's local beings: display only, never written to config.
  // `_` keys are comments.
  function lobbyBeings(ev, room) {
    if (surfaceOf(ev) !== SHELL_SURFACE || room?.slug !== LOBBY_SLUG) return [];
    const agents = cfg().agents;
    if (!agents || typeof agents !== 'object') return [];
    return Object.entries(agents)
      .filter(([name, a]) => !name.startsWith('_') && a && typeof a === 'object')
      .map(([name]) => ({ kind: 'being', id: name, state: 'active', local: true }));
  }

  async function renderMembers(ev, room, label, extra = []) {
    let ms = [];
    try { ms = await room.members(); } catch { ms = []; }
    // Synthetic rows first, deduped by id.
    if (extra.length) {
      const stored = new Set(ms.map((m) => m.id));
      ms = [...extra.filter((m) => !stored.has(m.id)), ...ms];
    }
    let liveIds = new Set();
    try { liveIds = new Set((await (await chatClientOf(ev, { launch: false })).listTabs()).map((t) => t.id)); } catch { /* no Chrome → all brains inactive */ }
    const lines = [`${label} (${ms.length} members):`];
    for (const m of ms) {
      const mode = STATE_TO_MODE[m.state] ?? m.state;
      const presence = m.kind === 'brain' ? ((m.targetId && liveIds.has(m.targetId)) ? 'active' : 'inactive') : 'active';
      lines.push(`  · ${m.id}   ${m.kind}   ${presence}   mode:${mode}`);
      // Which tab a brain drives.
      if (m.kind === 'brain') {
        if (m.url) lines.push(`      url:   ${m.url}`);
        if (m.title) lines.push(`      title: ${m.title}`);
      }
    }
    if (!ms.length) lines.push('  (no members yet)');
    return '```yaml\n' + lines.join('\n') + '\n```';
  }

  // /members: the current conversation's room, the same Room the relay reads.
  async function members(ev, rest) {
    const room = await convRoomOf(ev);
    if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }
    const label = room.slug ?? 'this conversation';
    if (!rest) { await send?.(ev.chatId, await renderMembers(ev, room, label, lobbyBeings(ev, room))); return; }
    // `add tab <n> [alias=<name> | <name>]`
    const add = /^add\s+tab\s+(\d+)(?:\s+(\S+))?$/i.exec(rest);
    if (add) { await membersAddTab(ev, room, Number(add[1]), add[2] ?? null); return; }
    // `add group <chat name|id>`: to end of line, names have spaces.
    const addGroup = /^add\s+group\s+(\S.*)$/i.exec(rest);
    if (addGroup) { await membersAddGroup(ev, room, addGroup[1].trim()); return; }
    // remove/mode targets run to end of line too.
    const remove = /^remove\s+(\S.*)$/i.exec(rest);
    if (remove) { await membersRemove(ev, room, remove[1].trim()); return; }
    const mode = /^mode\s+(\S+)\s+(\S.*)$/i.exec(rest);
    if (mode) { await membersSetMode(ev, room, mode[2].trim(), mode[1]); return; }
    await send?.(ev.chatId, MEMBERS_USAGE);
  }

  // /members add tab <n>: only a tab some adapter drives. The same url again refreshes that member's targetId;
  // a new tab gets a unique id (base, base-2, …). New members start muted.
  async function membersAddTab(ev, room, n, aliasArg) {
    let tabs;
    try { tabs = await (await chatClientOf(ev)).listTabs(); } catch { await send?.(ev.chatId, `no Chrome to list tabs from — try ${hintOf('chrome', ev)} first`); return; }
    const tab = tabs[n - 1];
    if (!tab) { await send?.(ev.chatId, `no tab ${n} — ${tabs.length} open`); return; }
    const adapter = await adapterFor(tab.url);
    if (!adapter) {
      await send?.(ev.chatId, `can't add tab ${n} — no adapter matches ${hostOf(tab.url)}.\nadapters are per-site drivers (chatgpt, claude, grok…); add one to support it.`);
      return;
    }
    const base = shortAdapterId(adapter.name);
    const existing = await room.members();
    const same = existing.find((m) => m.kind === 'brain' && m.url === tab.url);
    // alias=<name> or a bare trailing word.
    const named = aliasArg ? /^alias=(.+)$/i.exec(aliasArg) : null;
    const alias = aliasArg ? (named ? named[1] : aliasArg) : null;
    if (same) {
      // No renaming: a member id is @mentionable and appears in transcript history.
      if (alias && alias !== same.id) {
        const modeWord = STATE_TO_MODE[same.state] ?? same.state;
        await send?.(ev.chatId, `can't add tab ${n} as '${alias}' — tab is already member '${same.id}' (mode:${modeWord}); ${hintOf('members', ev)} remove ${same.id} first if you want to replace it`);
        return;
      }
      await room.setMember({ ...same, targetId: tab.id, title: tab.title });
      const modeWord = STATE_TO_MODE[same.state] ?? same.state;
      await send?.(ev.chatId, `refreshed '${same.id}' (tab ${n}) — mode:${modeWord}`);
      return;
    }
    const taken = new Set(existing.map((m) => m.id));
   // a taken alias is refused, never suffixed
    let id;
    if (alias) {
      if (taken.has(alias)) { await send?.(ev.chatId, `can't add tab ${n} — alias '${alias}' is already taken in this room`); return; }
      id = alias;
    } else {
      id = base;
      let i = 2;
      while (taken.has(id)) id = `${base}-${i++}`;
    }
    await room.setMember({ kind: 'brain', id, state: 'muted', adapter: adapter.name, url: tab.url, targetId: tab.id, title: tab.title });
    await send?.(ev.chatId, `added '${id}' (tab ${n} · adapter:${base}) — mode:disable (no chatter reaches it yet)`);
  }

  // Chat argument → { id } or { error }, shared by add group / remove / mode. A '!' argument is an id already;
  // else resolveChatId. Never falls back to the raw string: it would be a member id that silently never delivers.
  // The caller words the failure.
  async function resolveChatArg(arg) {
    if (arg.startsWith('!')) return { id: arg };
    if (!resolveChatId) return { error: `can't resolve '${arg}' — this node has no chat resolver; give the chat id instead (it looks like !xxxx:beeper.local)` };
    let found = null;
    try { found = await resolveChatId(arg); } catch { found = null; }
    if (found) return { id: found };
    // Only `add group` shows this; remove/mode answer with the roster (noMemberHere).
    return { error: `no chat named '${arg}' — nothing added; check the name, or give the chat id instead (it looks like !xxxx:beeper.local)${await didYouMeanChat(arg)}` };
  }

  // Compare ids in short form: stored ids may be short (`add group <name>`) or full (`add group !…:beeper.local`,
  // which listings and Beeper show). Anything that is not a room id is unchanged.
  const sameChat = (a, b) => shortChatId(String(a ?? '')) === shortChatId(String(b ?? ''));

  // Short chat id → name, for messages only. Empty on any failure.
  async function chatNames() {
    if (!listChats) return new Map();
    try {
      const out = new Map();
      for (const c of (await listChats()) ?? []) if (c?.id && c?.name) out.set(shortChatId(c.id), String(c.name));
      return out;
    } catch { return new Map(); }
  }

  // "did you mean …?" for a near-miss chat name; empty when nothing is close.
  async function didYouMeanChat(arg) {
    const near = closestNames(arg, [...(await chatNames()).values()]);
    return near.length ? `\ndid you mean: ${near.map((n) => `'${n}'`).join(' · ')}` : '';
  }

  // Argument → { member, roster }. A stored id wins without touching the bridge; only then is the argument tried
  // as a chat name.
  async function memberFor(room, arg) {
    const roster = await room.members();
    const stored = roster.find((m) => sameChat(m.id, arg));
    if (stored) return { member: stored, roster };
    const { id } = await resolveChatArg(arg);
    return { member: id ? roster.find((m) => sameChat(m.id, id)) : undefined, roster };
  }

  // Roster rows shown in a "no member" reply.
  const ROSTER_HINT_MAX = 6;

  // The "no member" reply lists who is here (id, kind, chat name), nearest first.
  async function noMemberHere(arg, roster) {
    const head = `no member '${arg}' in this conversation`;
    if (!roster.length) return `${head} — the roster is empty; /members add tab <n> or /members add group <chat name|id> seats one`;
    const names = await chatNames();
    const nameOf = (m) => names.get(shortChatId(m.id)) ?? m.title ?? null;
    // Ranked by id or name; the rest in roster order.
    const byKey = new Map();
    for (const m of roster) { if (!byKey.has(m.id)) byKey.set(m.id, m); const n = nameOf(m); if (n && !byKey.has(n)) byKey.set(n, m); }
    const ranked = [], seen = new Set();
    for (const k of closestNames(arg, [...byKey.keys()], { limit: byKey.size })) {
      const m = byKey.get(k);
      if (m && !seen.has(m.id)) { seen.add(m.id); ranked.push(m); }
    }
    for (const m of roster) if (!seen.has(m.id)) ranked.push(m);
    const shown = ranked.slice(0, ROSTER_HINT_MAX);
    // Aligned, so it can be scanned.
    const wId = Math.max(...shown.map((m) => m.id.length));
    const wKind = Math.max(...shown.map((m) => m.kind.length));
    const lines = shown.map((m) => `  · ${m.id.padEnd(wId)}   ${m.kind.padEnd(wKind)}${nameOf(m) ? `   ${nameOf(m)}` : ''}`.trimEnd());
    const more = ranked.length - lines.length;
    if (more > 0) lines.push(`  … and ${more} more — /members lists them all`);
    return `${head}. members here:\n${lines.join('\n')}`;
  }

  // /members add group <chat name|id>: a WhatsApp group becomes a member, keyed by its chat id (what the relay
  // sends to and looks rooms up by). Starts muted.
  async function membersAddGroup(ev, room, arg) {
    const { id, error } = await resolveChatArg(arg);
    if (!id) { await send?.(ev.chatId, error); return; }
    // sameChat: the same group must not be seated twice under its two id forms.
    if ((await room.members()).some((m) => sameChat(m.id, id))) { await send?.(ev.chatId, `'${id}' is already a member here`); return; }
    await room.setMember({ kind: 'wa-group', id, state: 'muted' });
    const what = id === arg ? `'${id}'` : `'${arg}' → '${id}'`;
    await send?.(ev.chatId, `added group ${what} — mode:disable (no chatter reaches it yet)`);
  }

  // /members remove <id|name>: removes the stored id.
  async function membersRemove(ev, room, arg) {
    const { member, roster } = await memberFor(room, arg);
    if (!member) { await send?.(ev.chatId, await noMemberHere(arg, roster)); return; }
    await room.removeMember(member.id);
    const what = sameChat(member.id, arg) ? `'${member.id}'` : `'${arg}' (${member.id})`;
    await send?.(ev.chatId, `removed ${what}`);
  }

  // /members mode <disable|mention|all> <id|name>. The mode word is checked before the chat list is walked.
  async function membersSetMode(ev, room, arg, word) {
    const w = word.toLowerCase();
    const token = MODE_TO_STATE[w];
    if (!token) { await send?.(ev.chatId, `/members mode: unknown mode "${word}" — use disable|mention|all`); return; }
    const { member, roster } = await memberFor(room, arg);
    if (!member) { await send?.(ev.chatId, await noMemberHere(arg, roster)); return; }
    await room.setMemberState(member.id, token);
    // A name is echoed with the id it resolved to.
    const what = sameChat(member.id, arg) ? `${member.id}` : `'${arg}' (${member.id})`;
    await send?.(ev.chatId, `${what} → mode:${w} (${MODE_GLOSS[w]})`);
  }

  // /radio [join [<radio>] | leave [all|<slug>] | say <text> | disable [<radio>|<node>|<person>]]. A room's
  // radio.join names a key of this node's radio_service; room configs are per node. Bare `/radio` is a node-wide
  // report; join, leave and say act on this conversation's room, `leave all|<slug>` on others.
  // An unaddressed call (not `explicit`) replies only if this node can act on it; an addressed one always
  // replies. "can't resolve this conversation's room" always replies.
  const RADIO_USAGE = 'usage: /<handle> radio | /<handle> radio join [<radio>] | /<handle> radio leave [all|<slug>] | /<handle> radio say <text> | /<handle> radio disable [<radio>|<node>|<person>]';

  // Entities on this node joined to a radio, from listEntityDirs. `display` is the ns after its surface.
  async function radioJoinedEntities() {
    let dirs = [];
    try { dirs = await listEntityDirs(); } catch { dirs = []; }
    const out = [];
    for (const { dir, ns } of dirs) {
      let doc = {};
      try { doc = await readRoomConfig(ns); } catch { doc = {}; }
      const joinKey = doc.radio?.join || null;
      if (!joinKey) continue;
      out.push({ ns, joinKey, display: ns.slice(ns.indexOf('/') + 1) });
    }
    return out;
  }

  // ns is always <surface>/<slug>, rooms included.
  function roomFromNs(ns) {
    const i = ns.indexOf('/');
    return Room.forChat(ns.slice(0, i), ns.slice(i + 1));
  }

  // Every radio.hosts entry (sender id → speaker name) on this node.
  async function radioHostEntries() {
    let dirs = [];
    try { dirs = await listEntityDirs(); } catch { dirs = []; }
    const out = [];
    for (const { ns } of dirs) {
      let doc = {};
      try { doc = await readRoomConfig(ns); } catch { doc = {}; }
      const hosts = (doc.radio?.hosts && typeof doc.radio.hosts === 'object') ? doc.radio.hosts : {};
      for (const [senderId, speakerName] of Object.entries(hosts)) out.push({ senderId, speakerName: String(speakerName ?? '') });
    }
    return out;
  }

  // Contacts in state/stats/<surface>/*.yaml whose name matches, any surface.
  async function contactCandidates(needle) {
    const out = [];
    let surfaces = [];
    try { surfaces = await readdir(join(EGPT_HOME, 'state', 'stats')); } catch { surfaces = []; }
    for (const surface of surfaces) {
      let files = [];
      try { files = await readdir(join(EGPT_HOME, 'state', 'stats', surface)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.yaml')) continue;
        let body;
        try { body = YAML.parse(await readFile(join(EGPT_HOME, 'state', 'stats', surface, f), 'utf8')); } catch { continue; }
        if (!body?.sender_id || !body?.name) continue;
        if (String(body.name).toLowerCase() === needle) out.push({ senderId: body.sender_id, name: body.name, surface });
      }
    }
    return out;
  }

  // /radio disable <x>: tried as a radio name, node name, speaker name, contact name, then a raw id. A plain word
  // matching none is 'none', never blocked as if it were a sender id.
  async function resolveDisableSlug(rest) {
    const needle = rest.toLowerCase();
    const radios = (cfg().radio_service && typeof cfg().radio_service === 'object') ? cfg().radio_service : {};
    const radioName = Object.keys(radios).find((n) => n.toLowerCase() === needle);
    if (radioName) return { kind: 'radio', name: radioName };
    if (knownNodeNames(cfg()).has(needle)) return ownNodeNamesOf(cfg()).has(needle) ? { kind: 'node-self' } : { kind: 'node-other' };
    for (const h of await radioHostEntries()) {
      if (h.speakerName.toLowerCase() === needle) return { kind: 'sender', id: h.senderId, label: h.speakerName };
    }
    const contacts = await contactCandidates(needle);
    if (contacts.length === 1) return { kind: 'sender', id: contacts[0].senderId, label: contacts[0].name };
    if (contacts.length > 1) return { kind: 'ambiguous', candidates: contacts.map((c) => `${c.name} (${c.surface})`) };
    if (/[@!]|:beeper/.test(rest)) return { kind: 'sender', id: rest, label: rest };
    return { kind: 'none' };
  }

  // enabled: false, written to config and set on the live object, so the next relay sees it without a restart.
  async function disableRadiosOnThisNode(names) {
    const radios = cfg().radio_service;
    for (const name of names) {
      if (radios?.[name] && typeof radios[name] === 'object') radios[name].enabled = false;
      await writeConfigKey(configPath, `radio_service.${name}.enabled`, false);
    }
  }

  // Blocks a sender from every radio here, live and persisted (radio_blocked_senders).
  async function blockSenderOnThisNode(id) {
    const live = cfg();
    const list = Array.isArray(live.radio_blocked_senders) ? live.radio_blocked_senders : [];
    if (list.includes(id)) return;
    const updated = [...list, id];
    live.radio_blocked_senders = updated;
    await writeConfigKey(configPath, 'radio_blocked_senders', updated);
  }

  // Bare /radio: per radio, its listener count ('unknown' on any failure) and the rooms relaying to it.
  async function radioStatusReport() {
    const radios = (cfg().radio_service && typeof cfg().radio_service === 'object') ? cfg().radio_service : {};
    const configuredNames = Object.keys(radios);
    if (!configuredNames.length) return `no radio configured on ${cfg().node_name}`;
    const joinedByRadio = new Map();
    for (const e of await radioJoinedEntities()) {
      if (!joinedByRadio.has(e.joinKey)) joinedByRadio.set(e.joinKey, []);
      joinedByRadio.get(e.joinKey).push(e.display);
    }
    const lines = [];
    for (const name of configuredNames) {
      const r = radios[name];
      const base = r.listen_url || r.endpoint;
      let listeners = 'unknown';
      if (base) {
        try {
          const res = await fetchFn(`${String(base).replace(/\/+$/, '')}/status-json.xsl`);
          if (res?.ok) {
            const body = await res.json();
            const src = body?.icestats?.source;
            if (src) {
              const arr = Array.isArray(src) ? src : [src];
              listeners = String(arr.reduce((sum, s) => sum + (Number(s?.listeners) || 0), 0));
            }
          }
        } catch { /* stays 'unknown' — a station hiccup must never blank the whole reply */ }
      }
      const joined = joinedByRadio.get(name) ?? [];
      lines.push(`${name}:`);
      lines.push(`  listeners: ${listeners}`);
      lines.push(joined.length ? '  joined:' : '  joined: []');
      for (const j of joined) lines.push(`    - ${j}`);
    }
    return '```yaml\n' + lines.join('\n') + '\n```';
  }

  async function radio(ev, first, rest, explicit) {
    if (first && first !== 'join' && first !== 'leave' && first !== 'say' && first !== 'disable') { await send?.(ev.chatId, RADIO_USAGE); return; }
    const radios = (cfg().radio_service && typeof cfg().radio_service === 'object') ? cfg().radio_service : {};
    const configuredNames = Object.keys(radios);
    const thisNode = cfg().node_name;
    const radioNote = (name) => {
      const r = radios[name];
      if (!r) return ' — not configured on this node';
      return r.enabled === true ? '' : ' — disabled in config';
    };

    // Bare status: silent with nothing configured unless addressed.
    if (!first) {
      if (!configuredNames.length) { if (explicit) await send?.(ev.chatId, `no radio configured on ${thisNode}`); return; }
      await send?.(ev.chatId, await radioStatusReport());
      return;
    }

    if (first === 'join') {
      const room = await convRoomOf(ev);
      if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }
      let target = rest ? rest.toLowerCase() : null;
      if (!target) {
        if (configuredNames.length === 0) {
          if (explicit) await send?.(ev.chatId, `no radio configured on ${thisNode}`);
          return;
        }
        if (configuredNames.length > 1) {
          if (explicit) await send?.(ev.chatId, `which radio? configured: ${configuredNames.join(', ')}`);
          return;
        }
        [target] = configuredNames;
      }
      if (!configuredNames.includes(target)) {
        if (explicit) await send?.(ev.chatId, `no radio '${target}' on ${thisNode} — configured: ${configuredNames.length ? configuredNames.join(', ') : 'none'}`);
        return;
      }
      const doc = await room.loadConfig();
      const joinedRadio = doc.radio?.join || null;
      await room.setRadioJoin(target);   // leaves hosts: alone
      const name = radios[target].name || target;
      const sentence = radios[target].listen_url
        ? `relaying to ${name}. you can listen in ${radios[target].listen_url}. voice notes are broadcasted to the radio's listeners.`
        : `relaying to ${name}. voice notes are broadcasted to the radio's listeners.`;
      const switchPrefix = (joinedRadio && joinedRadio !== target) ? `switched from ${radios[joinedRadio]?.name || joinedRadio} — ` : '';
      await send?.(ev.chatId, `${switchPrefix}${sentence}${radioNote(target)}`);
      return;
    }

    if (first === 'leave') {
      if (!rest) {
        const room = await convRoomOf(ev);
        if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }   // always replies
        const doc = await room.loadConfig();
        const joinedRadio = doc.radio?.join || null;
        if (!joinedRadio) { if (explicit) await send?.(ev.chatId, 'not relaying — nothing to leave'); return; }
        await room.setRadioJoin(null);
        await send?.(ev.chatId, `left ${joinedRadio} — relaying stopped`);
        return;
      }
      if (rest.toLowerCase() === 'all') {
        const entries = await radioJoinedEntities();
        if (!entries.length) { if (explicit) await send?.(ev.chatId, 'not relaying anywhere on this node — nothing to leave'); return; }
        for (const e of entries) await roomFromNs(e.ns).setRadioJoin(null);
        await send?.(ev.chatId, `left ${entries.length} room${entries.length === 1 ? '' : 's'}`);
        return;
      }
      const entries = await radioJoinedEntities();
      const hit = entries.find((e) => e.display.toLowerCase() === rest.toLowerCase());
      if (!hit) { if (explicit) await send?.(ev.chatId, `'${rest}' is not joined to a radio on this node`); return; }
      await roomFromNs(hit.ns).setRadioJoin(null);
      await send?.(ev.chatId, `left ${hit.display}`);
      return;
    }

    if (first === 'disable') {
      const summary = (names) => `disabled ${names.length} radio${names.length === 1 ? '' : 's'} on ${thisNode}: ${names.join(', ')}`;
      if (!rest) {
        // Every radio on this node; each node that hears the broadcast does its own.
        if (!configuredNames.length) { if (explicit) await send?.(ev.chatId, `no radio configured on ${thisNode} — nothing to disable`); return; }
        await disableRadiosOnThisNode(configuredNames);
        await send?.(ev.chatId, summary(configuredNames));
        return;
      }
      const resolved = await resolveDisableSlug(rest);
      if (resolved.kind === 'radio') {
        await disableRadiosOnThisNode([resolved.name]);
        await send?.(ev.chatId, `disabled ${resolved.name} on ${thisNode}`);
        return;
      }
      if (resolved.kind === 'node-self') {
        if (!configuredNames.length) { await send?.(ev.chatId, `no radio configured on ${thisNode} — nothing to disable`); return; }
        await disableRadiosOnThisNode(configuredNames);
        await send?.(ev.chatId, summary(configuredNames));
        return;
      }
      if (resolved.kind === 'node-other') return;   // named a different node — silent, whether bare or explicit
      if (resolved.kind === 'ambiguous') { await send?.(ev.chatId, `'${rest}' matches ${resolved.candidates.length}: ${resolved.candidates.join(', ')} — be more specific`); return; }
      if (resolved.kind === 'sender') {
        await blockSenderOnThisNode(resolved.id);
        await send?.(ev.chatId, `blocked ${resolved.label} on ${thisNode}`);
        return;
      }
      // Nothing matched: silent unless addressed.
      if (explicit) await send?.(ev.chatId, `'${rest}' doesn't match a radio, node, speaker or contact on ${thisNode}`);
      return;
    }

    const room = await convRoomOf(ev);
    if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }   // always replies
    if (!rest) { await send?.(ev.chatId, RADIO_USAGE); return; }
    const doc = await room.loadConfig();
    const joinedRadio = doc.radio?.join || null;
    if (!joinedRadio) { if (explicit) await send?.(ev.chatId, `not relaying — ${hintOf('radio', ev)} join <radio> first`); return; }
    if (!radios[joinedRadio] || radios[joinedRadio].enabled !== true) {
      if (explicit) await send?.(ev.chatId, `radio '${joinedRadio}' not configured or disabled on ${thisNode}`);
      return;
    }
    // A policy refusal, not a mismatch: always replies.
    const blockedSenders = Array.isArray(cfg().radio_blocked_senders) ? cfg().radio_blocked_senders : [];
    if (blockedSenders.includes(ev.senderId)) { await send?.(ev.chatId, 'blocked — relaying disabled for you'); return; }
    const speaker = pickSpeaker(doc.radio?.hosts, ev.senderId, radios[joinedRadio].default_speaker);
    if (!speaker) { if (explicit) await send?.(ev.chatId, `no speaker for you on ${joinedRadio} — no default_speaker configured either`); return; }
    const filename = radioNoteFilename(now(), 'md');
    const bytes = Buffer.from(rest, 'utf8');
    const result = await gateFn(() => uploadNoteFn({ radio: radios[joinedRadio], speaker, filename, bytes, onLog }));
    if (result == null) return;   // gate refused: silent
    if (!result.ok) {
      await send?.(ev.chatId, `radio say failed — ${result.error}${result.status ? ` (${result.status})` : ''}`);
      return;
    }
    await send?.(ev.chatId, rest.length > 500
      ? `said as ${speaker} — ${rest.length} chars, will take a while to air`
      : `said as ${speaker}`);
  }

  // rs: reply to a message with the token and it airs through /radio say. It names no node, so not `explicit`.
  // With nothing to read it follows the silence rule, unlike an empty `/radio say`, which gets usage.
  const RS_NOTHING_TO_READ = 'nothing to read';

  // The room, join and enabled gate of the say branch, asked before there is any text.
  async function radioCanActIn(room) {
    const doc = await room.loadConfig();
    const joinedRadio = doc.radio?.join || null;
    if (!joinedRadio) return false;
    const radios = (cfg().radio_service && typeof cfg().radio_service === 'object') ? cfg().radio_service : {};
    return radios[joinedRadio]?.enabled === true;
  }

  // Strips a trailing bridge_signature_close (may be multi-line) from a quoted body, only on a complete match.
  function stripBridgeClose(text, close) {
    const closeLines = String(close ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    if (!closeLines.length) return text;
    const lines = String(text).split('\n');
    let i = lines.length, j = closeLines.length;
    while (i > 0 && j > 0 && lines[i - 1].trim() === closeLines[j - 1]) { i--; j--; }
    if (j === 0) return lines.slice(0, i).join('\n');
    // A one-line close can end up inline on the last line (editAction collapses replies); strip that exact token,
    // only when real content precedes it.
    if (closeLines.length === 1) {
      const tok = closeLines[0];
      const last = lines[lines.length - 1].replace(/\s+$/, '');
      if (last.length > tok.length && last.endsWith(tok)) {
        lines[lines.length - 1] = last.slice(0, -tok.length).replace(/\s+$/, '');
        return lines.join('\n');
      }
    }
    return text;
  }

  // Removes personaStamp's header, matched against configured stamps only: a whole "<body_emoji> <label>" line,
  // or a leading "<stamp>: " on a one-line reply.
  function stripPersonaStampHeader(text) {
    const stamps = new Set();
    for (const [name, agent] of Object.entries(cfg().agents ?? {})) {
      if (!agent || typeof agent !== 'object') continue;
      stamps.add(`${agent.body_emoji || '🐶'} ${agent.name || name}`);
    }
    if (!stamps.size) return text;
    let out = String(text).split('\n').filter((l) => !stamps.has(l)).join('\n');
    for (const s of stamps) {
      if (out.startsWith(`${s}: `)) { out = out.slice(s.length + 2); break; }
    }
    return out;
  }

  // A quoted message may be a spine's own reply coming back on a shared account: strip the node signature, the
  // bridge close and the persona stamp. Null when nothing legible remains.
  function cleanQuotedBody(body) {
    let t = stripNodeSignature(body);
    t = stripRenderedNodeSignature(t);
    t = stripBridgeClose(t, cfg().bridge_signature_close);
    t = stripPersonaStampHeader(t);
    t = t.trim();
    return t || null;
  }

  async function radioQuickReply(ev) {
    const scope = convScopeOf(ev);
    const room = await resolveConvRoom(scope.surface, scope.chatId);
    const nothingToRead = async () => { if (room && await radioCanActIn(room)) await send?.(ev.chatId, RS_NOTHING_TO_READ); };
    if (ev.replyToId == null) { await nothingToRead(); return; }
    let text = null;
    if (room) {
      // The quoted message is in this surface's own transcript file (a side room has its own).
      const path = (transcriptTarget && (await transcriptTarget(scope.surface, scope.chatId, { chatName: ev.chatName }))?.path) || room.transcriptPath;
      try { text = await readFile(path, 'utf8'); } catch { text = null; }
    }
    const body = text ? bodyForMessageId(text, [ev.replyToDisplayId, ev.replyToId]) : null;
    const cleaned = body ? cleanQuotedBody(body) : null;
    if (!cleaned) { await nothingToRead(); return; }
    await radio(ev, 'say', cleaned, false);
  }

  // /split, /send, /end. Alias side rooms (one shared thread) are the automatic group's and older /join rooms.
  // /split runs on the handle's node, which creates the group on its primary account; a being must reside here
  // (there is a thread to copy). /send and /end act only where this node holds the group (alias or parent).
  const residesHere = (state, surface, chatId) => {
    const agents = getContact(state, surface, chatId)?.entry?.agents ?? {};
    return Object.values(agents).some((b) => b && typeof b === 'object' && b.threadId != null);
  };

  // `/split [invite] [<name>]`: `invite` brings the chat's members in; <name> fills {name} in the title, else random.
  const splitArgsOf = (body) => {
    const rest = /^\/split\b[ \t]*(.*)$/i.exec(String(body ?? '').trim())?.[1].trim() ?? '';
    const invite = /^invite(?:\s+(.*))?$/i.exec(rest);
    return { invite: !!invite, name: (invite ? invite[1]?.trim() : rest) || randomName() };
  };

  const placeholderOf = (block, dflt) => (block && typeof block.placeholder === 'string' && block.placeholder.trim()) ? block.placeholder : dflt;
  const groupTitleTpl = () => ((typeof cfg().group_title === 'string' && cfg().group_title.trim()) ? cfg().group_title : GROUP_TITLE_DEFAULT);
  const sidePrefix = () => (typeof cfg().group_title_prefix === 'string' ? cfg().group_title_prefix : SIDE_GROUP_PREFIX);
  // The prefix only once.
  const sidePrefixed = (title) => (String(title).toLowerCase().startsWith(sidePrefix().toLowerCase()) ? String(title) : sidePrefix() + title);
  const groupTitleOf = (groupName, name) =>
    sidePrefixed(fill(groupTitleTpl(), { group: groupName, name }));
  // Discreet side groups made before the `discreet` flag: the title's {name} is 5 hex chars (maybe with a
  // " HHMM-MMDDYYYY" suffix). A typed 5-hex name matches too, which only drops the prefix.
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const titleLooksDiscreet = (title) => {
    const tpl = groupTitleTpl();
    if (!title || !tpl.includes('{name}')) return false;
    const body = tpl.split('{name}').map((p) => p.split('{group}').map(esc).join('.*')).join('[0-9a-f]{5}');
    return new RegExp(`^(?:${esc(sidePrefix())})?${body}( \\d{4}-\\d{8})?$`).test(String(title));
  };
  // The message posted into a new side group so it shows up in Beeper.
  const openerOf = (block, dflt, groupName, ev = null) =>
    fill((block && typeof block.opener === 'string' && block.opener.trim()) ? block.opener : dflt, { group: groupName, handle: handleOf(ev) });
  // Never all hex: that is the discreet group's shape (titleLooksDiscreet).
  const randomName = () => {
    let s;
    do s = Array.from({ length: 5 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[randomInt(36)]).join('');
    while (/^[0-9a-f]{5}$/.test(s));
    return s;
  };
  // The mouth's (Rodz's) Beeper user id, which the group must carry: WhatsApp's create refuses a `+phone`
  // member, so it is resolved from config.beeper.secondary.phone. Null = stop, log only.
  const resolveRodz = async (chatId, verb) => {
    const accountID = await forkBridge.chatAccountId(chatId);
    const rodzDigits = phoneDigitsOf(beeperBlockOf(cfg())?.secondary?.phone);
    const rodzUserId = rodzDigits ? await forkBridge.resolveUserIdByPhone(rodzDigits, { accountID }) : null;
    if (!rodzUserId) { onLog(`${verb}: could not resolve Rodz's Beeper user id from the Beeper secondary connection's phone — refusing, nothing created.`); return null; }
    return { accountID, rodzUserId };
  };

  // The mouth's copy of a side group's opener, named by the canary, or null with no mouth. Gives mouth_chat.
  const mouthCopyOf = (group) => (hasMouth() ? forkBridge.awaitMouthMessage?.((m) => decodeChatCanary(m?.text)?.group === group, OPENER_COPY_MS) ?? null : null);
  // Posts the opener from the primary (Beeper hides an empty chat). Its canary carries what the other node needs
  // to hold the group (linkSideGroup). mouth_chat is learnt by id, never by title. A failure never fails the
  // command, but only a confirmed id counts as posted.
  const postOpener = async ({ verb, newChatId, openerText, origin, kind, transcript = null }) => {
    try {
      const copy = mouthCopyOf(newChatId);
      const sent = await forkBridge.postReply(newChatId, openerText, null, { via: 'primary', canary: { group: newChatId, origin, kind, transcript } });
      const id = sent ? await sent.confirmedId : null;
      if (id) onLog(`${verb}: opener posted by the primary into ${newChatId} (#${id})`);
      else {
        const why = sent ? 'the send went out but its id was never confirmed' : null;
        onLog(sent ? `${verb}: opener sent into ${newChatId} but its id was never confirmed — not counted as posted` : `${verb}: opener NOT posted into ${newChatId} — the send was refused`);
        await reportUndelivered({ what: 'opener', chatId: newChatId, why });
        if (!sent) return;
      }
      if (!copy) return;
      const room = (await copy)?.chatID ?? null;
      if (!room) { onLog(`${verb}: Rodz's copy of the opener did not arrive within ${OPENER_COPY_MS}ms — replies in ${newChatId} come from the primary until the mouth finds its room`); return; }
      await mutateState(writeState, async () => {
        const s = await loadState();
        const next = setAliasMouthChat(s, newChatId, room);
        if (next !== s) await writeState(next);
      });
      onLog(`${verb}: ${newChatId} is ${room} on Rodz's account (its copy of the opener) — stored as the mouth room`);
    } catch (e) {
      onLog(`${verb}: opener post failed — ${e?.message ?? e} (the group already succeeded; moving on)`);
    }
  };

  // The primary makes every side group. /split invites the mouth and the requester (the operator's own: the mouth
  // alone); the automatic group (`everyone`) the mouth and all members. A room inside the chat (a topic) invites
  // nobody. → { accountID, participantIDs } or null (logged).
  const hasMouth = () => !!phoneDigitsOf(beeperBlockOf(cfg())?.secondary?.phone);
  const invitableOf = (ev) => (String(ev?.senderId ?? '').endsWith(':beeper.local') || (ev?.chatId != null && forkBridge.roomsInside?.(ev.chatId)) ? ev.senderId : null);
  async function sideGroupPlan(ev, verb, { everyone = false } = {}) {
    if (!everyone && forkBridge.roomsInside?.(ev.chatId)) return { accountID: null, participantIDs: [] };
    const rodz = hasMouth() ? await resolveRodz(ev.chatId, verb) : null;
    if (hasMouth() && !rodz) return null;
    const accountID = rodz?.accountID ?? await forkBridge.chatAccountId(ev.chatId);
    if (!accountID) { onLog(`${verb}: could not resolve the account of ${ev.chatId} — nothing created.`); return null; }
    const members = everyone ? await membersOf(ev.chatId, verb) : [ev.isSender ? null : invitableOf(ev)];
    if (!members) return null;
    const participantIDs = [...new Set([rodz?.rodzUserId, ...members].filter(Boolean))];
    if (!participantIDs.length) { onLog(`${verb}: nobody to invite — nothing created.`); return null; }
    return { accountID, participantIDs };
  }
  // The chat's members as the primary sees them, minus our own accounts. Null (logged) when unreadable.
  async function membersOf(chatId, verb) {
    const items = (await forkBridge.chatRaw?.(chatId))?.participants?.items;
    if (!Array.isArray(items)) { onLog(`${verb}: could not read the members of ${chatId} — nothing created.`); return null; }
    const ours = new Set(Object.values(beeperBlockOf(cfg()) ?? {}).map((a) => phoneDigitsOf(a?.phone)).filter(Boolean));
    return items.filter((p) => !p?.isSelf && !ours.has(phoneDigitsOf(p?.phoneNumber))).map((p) => invitableOf({ senderId: p?.id })).filter(Boolean);
  }
  // → { chatId (short), link }, or null (logged; the bridge's reason is said in `origin`).
  async function createSideGroup(plan, title, verb, origin) {
    const created = await forkBridge.createGroup({ accountID: plan.accountID, participantIDs: plan.participantIDs, type: 'group', title }, { via: 'primary', origin });
    const raw = created?.chatID ?? created?.chatId ?? null;
    if (raw) return { chatId: shortChatId(raw), link: created.link ?? '' };
    onLog(`${verb}: createGroup returned no chatID (${JSON.stringify(created)}) — aborted, nothing edited/posted`);
    if (created?.reason) await send?.(origin, `${verb}: ${created.reason}`);
    return null;
  }

  // Creates the automatic group and aliases it onto ev's conversation (one thread, two chats). The chat id must
  // be the short form the spine keys by, or arrivals spawn a separate folder and thread.
  // → { chatId, primaryJid, transcript } or null; the caller posts the opener.
  async function createAliasedSideGroup(ev, surface, title, plan, verb, extra = {}) {
    const made = await createSideGroup(plan, title, verb, ev.chatId);
    if (!made) return null;
    const { chatId } = made;
    // Reload after the async create.
    return mutateState(writeState, async () => {
      const state = await loadState();
      const primaryJid = getContact(state, surface, ev.chatId)?.jid ?? ev.chatId;
      const transcript = sanitizeSlug(title);
      await writeState(aliasContact(state, surface, chatId, primaryJid, { transcript, ...extra }));
      return { chatId, primaryJid, transcript };
    });
  }

  // Whom a being would wake for this sender here (router's allowed_users test), for bare /agents' public list.
  const senderMayWake = (state, surface, chatId, ev, being) => {
    const owner = defaultBeingOf(getContact(state, surface, chatId)?.entry);
    if (owner && being !== owner && !isKnownSender(ev?.senderId, cfg())) return false;
    return mayWake(being, cfg().agents?.[being], ev, { state, config: cfg(), surface, chatId });
  };
  // Besides the operator, a member may /split only in a group. Refused: log and audit line, nothing in the chat.
  const memberRefusal = (ev, verb) => {
    if (isOperator(ev) || ev?.raw?.chatType === 'group') return null;
    onLog(`${verb}: ${ev.senderName ?? ev.senderId ?? '?'} is not in a group here — refused.`);
    return 'refused — a member may run it only in a group';
  };

  // Bare /agents from a non-operator: one list per chat per agents_list.every_ms; a sender with ban_after ignored
  // calls inside ban_window_ms is muted through floodBan.
  const agentsListAt = new Map();   // surface\0chatId → when the last list was allowed
  const agentsListIgnored = new Map();   // surface\0chatId\0senderId → times of ignored calls
  const msOr = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);
  async function agentsPublic(ev) {
    const o = cfg().agents_list ?? {};
    const t = now();
    const chat = `${surfaceOf(ev)}\u0000${ev.chatId}`;
    const last = agentsListAt.get(chat);
    if (last != null && t - last < msOr(o.every_ms, 60_000)) {
      const who = `${chat}\u0000${ev.senderId}`;
      const recent = [...(agentsListIgnored.get(who) ?? []).filter((x) => t - x < msOr(o.ban_window_ms, 600_000)), t];
      const banAfter = o.ban_after ?? 5;
      if (Number.isInteger(banAfter) && banAfter >= 1 && recent.length >= banAfter
          && floodBan?.ban(surfaceOf(ev), ev.chatId, ev.senderId, { reason: '/agents flood', senderName: ev.senderName, chatName: ev.chatName })) {
        agentsListIgnored.delete(who);
        return 'banned — /agents flood';
      }
      agentsListIgnored.set(who, recent);
      return NO_AUDIT;
    }
    agentsListAt.set(chat, t);
    const text = await agentsPublicText(ev);
    if (text) await send?.(ev.chatId, text);
  }

  // This node's local agents that read this chat: name, handles, voice handles, mode, and whether this sender can
  // call them. Left out: relays, public beings, ones pinned to another surface, mode 'off'. A public own agent
  // = nothing. Null = nothing to say.
  async function agentsPublicText(ev) {
    if (!loadState) return null;
    let state;
    try { state = await loadState(); } catch { return null; }
    const c = cfg();
    const surface = surfaceOf(ev);
    const entry = getContact(state, surface, ev.chatId)?.entry;
    const agentOf = (b) => {
      const k = Object.keys(c.agents ?? {}).find((n) => !n.startsWith('_') && n.toLowerCase() === String(b).toLowerCase());
      const a = k ? c.agents[k] : null;
      return a && typeof a === 'object' && !Array.isArray(a) ? a : null;
    };
    if (agentOf(defaultBeingOf(entry))?.public === true) return null;
    const arrived = String((ev.origin ?? ev).surface ?? '').toLowerCase();
    const bare = c.dispatch?.address_without_at !== false;
    const beings = Object.keys(c.agents ?? {}).filter((n) => !n.startsWith('_'));
    const here = agentsInChat(c.agents ?? {}, state, surface, ev.chatId);
    const lines = [];
    for (const b of beings) {
      const a = agentOf(b);
      if (!a || a.public === true || a.relay_channel || Array.isArray(a.paths) || String(a.configuration ?? '').toLowerCase() === 'relay') continue;
      if (a.surface != null && surfaceOfNetwork(String(a.surface).toLowerCase()) !== arrived) continue;
      const { mode } = resolveMode(getBeing(state, surface, ev.chatId, b), b, c);
      if (!PUBLIC_MODE_WORDS[mode]) continue;
      const hs = wakeTokens(b, here[b]);
      const voice = voiceWakeTokens(a);
      lines.push([
        `${a.body_emoji || '🐶'} ${a.name || hs[0] || b} — ${hs.length ? `call: ${hs.map((h) => `@${h}`).join(', ')}${bare ? ` (or start a message with "${hs[0]}")` : ''}` : 'no handle'}`,
        ...(voice.length ? [`voice: ${voice.map((v) => `"${v}"`).join(', ')}`] : []),
        PUBLIC_MODE_WORDS[mode],
        `you can call it: ${mode !== 'mute' && senderMayWake(state, surface, ev.chatId, ev, b) ? 'yes' : 'no'}`,
      ].join(' · '));
    }
    return lines.length ? ['Agents in this chat:', ...lines].join('\n') : null;
  }

  // /split: a side group backed by a new conversation whose threads are copies of this chat's residents'.
  // In a topic the answer is the room's link.
  async function splitGroup(ev) {
    const surface = surfaceOf(ev);
    if (!loadState || !writeState) return;   // state not wired: silent
    const refused = memberRefusal(ev, '/split');
    if (refused) return refused;
    let state = await loadState();
    if (!residesHere(state, surface, ev.chatId)) return;   // no thread to copy: silent
    if (!ev.isSender && !invitableOf(ev)) {
      await send?.(ev.chatId, '/split: I can\'t add you to a group from this account.');
      return 'refused — the sender id cannot be invited';
    }
    const { invite, name } = splitArgsOf(ev.body);
    const plan = await sideGroupPlan(ev, '/split', { everyone: invite && !forkBridge.roomsInside?.(ev.chatId) });
    if (!plan) return;
    const cTitle = ev.chatName || (await forkBridge.chatTitle(ev.chatId)) || ev.chatId;
    const title = groupTitleOf(cTitle, name);

    // The group. Its short id keys the new entry and parent_chat (a short-form arrival would otherwise spawn a
    // second entry). Null → aborted, placeholder not edited.
    const made = await createSideGroup(plan, title, '/split', ev.chatId);
    if (!made) return;
    const { chatId: splitChatId, link } = made;
    const placeholder = fill(placeholderOf(cfg().split, link ? SPLIT_LINK_DEFAULT : SPLIT_PLACEHOLDER_DEFAULT), { link });
    state = await loadState();
    const split = await registerSplit(state, surface, splitChatId, ev.chatId, { title, verb: '/split', openTo: ev.commandBeing });
    await writeState(split.state);
    // Only the operator's own message can be edited into the placeholder. A topic room is found only by its
    // link, so anyone else gets it as a reply.
    if (ev.isSender) await forkBridge.editMessage(ev.chatId, ev.msgId, placeholder);
    else if (link) await send?.(ev.chatId, placeholder);
    onLog(`/split: ${cTitle} -> fork ${splitChatId} in ${split.slug} (transcript-${split.transcript}.md, invited ${plan.participantIDs.join(', ')}); copied threads for ${split.copied.join(', ') || '(none)'} (parent ${ev.chatId})`);
    // A failed opener undoes nothing.
    await postOpener({ verb: '/split', newChatId: splitChatId, openerText: openerOf(cfg().split, SPLIT_OPENER_DEFAULT, cTitle, ev), origin: ev.chatId, kind: 'split' });
  }

  const userTurnsOf = (raw) => raw.split('\n').filter((l) => {
    try { const m = JSON.parse(l); return m?.type === 'user' && !(Array.isArray(m.message?.content) && m.message.content.every((c) => c?.type === 'tool_result')); } catch { return false; }
  }).length;
  // Copies a session file under a new thread id, beside its source (same cwd); never clobbers.
  // → { ok, missing, turns } (turns = user records).
  async function copyThread(srcThreadId, newThreadId, verb, being) {
    const src = findSessionFile(srcThreadId, { storeRoot: jsonlStoreRoot, ...(claudeProjectsRoot ? { claudeProjects: claudeProjectsRoot } : {}) });
    if (!src) return { ok: false, missing: true, turns: 0 };
    const srcStore = jsonlStoreDirOf(srcThreadId, { jsonlStoreRoot });
    const boxed = !!srcStore && src.startsWith(srcStore + sep);
    const projDir = boxed ? join(jsonlStoreDirOf(newThreadId, { jsonlStoreRoot }), 'projects', basename(dirname(src))) : dirname(src);
    const destJsonl = join(projDir, `${newThreadId}.jsonl`);
    try {
      await mkdir(projDir, { recursive: true });
      const srcRaw = await readFile(src, 'utf8');
      await writeFile(destJsonl, rewriteForkSessionJsonl(srcRaw, { sessionId: newThreadId }), { flag: 'wx' });
      return { ok: true, missing: false, turns: userTurnsOf(srcRaw) };
    } catch (e) {
      onLog(`${verb}: thread copy for ${being} ${src} -> ${destJsonl} failed — ${e?.message ?? e}`);
      return { ok: false, missing: false, turns: 0 };
    }
  }

  // /<handle> metasplit [end] (owner only, a pinned being): this chat runs its own fork of the pinned thread
  // (agents.<being>.metasplit, read by identity-scope). `end` drops it; the session file stays.
  async function metasplitCmd(ev, arg) {
    const reply = async (t, audit) => { await send?.(ev.chatId, t); return audit ?? t; };
    if (!loadState || !writeState) return;
    if (!isOwner(ev, cfg() ?? {})) return await reply('/metasplit is for the owner only');
    const being = ev.commandBeing;
    const pin = being ? scopePinOf(being, cfg() ?? {}) : null;
    if (!pin) return await reply(`/metasplit: ${being ?? 'this being'} is not pinned to one thread; ${hintOf('split', ev)} forks a normal being`);
    const surface = surfaceOf(ev);
    let state = await loadState();
    const here = getBeing(state, surface, ev.chatId, being);
    const end = /^end$/i.test(arg);
    if (arg && !end) return await reply(`usage: ${hintOf('metasplit', ev)} [end]`);
    if (end) {
      if (!here?.metasplit) return await reply(`/metasplit: ${being} has no fork here`);
      await writeState(patchBeing(state, surface, ev.chatId, being, { metasplit: null }));
      return await reply(`🍴 ${being} is back on the pinned thread here (fork #${String(here.threadId).slice(0, 8)} kept)`);
    }
    if (here?.metasplit) return await reply(`/metasplit: ${being} already runs its own fork here (thread #${String(here.threadId).slice(0, 8)}); \`end\` drops it`);
    const srcThreadId = getBeing(state, pin.surface, pin.chatId, being)?.threadId;
    if (!srcThreadId) return await reply(`/metasplit: ${being} has no thread yet to fork`);
    const newThreadId = randomUUID();
    const r = await copyThread(srcThreadId, newThreadId, '/metasplit', being);
    if (!r.ok) return await reply(`/metasplit: could not copy ${being}'s session #${String(srcThreadId).slice(0, 8)}${r.missing ? ' (not found)' : ''}`);
    state = await loadState();
    // identityInjectedAt: null re-feeds identity from this chat's folder, so its pointers name this chat's log.
    state = recordThread(state, surface, ev.chatId, newThreadId, undefined, being, { metasplit: true, identityInjectedAt: null });
    await writeState(state);
    const slug = getContact(state, surface, ev.chatId)?.slug;
    if (slug) await stampThreadId(surface, slug, newThreadId, { key: forkKeyOf(state, surface, ev.chatId), io: { readFile, writeFile } });
    onLog(`/metasplit: ${being} in ${surface}/${ev.chatId}: #${newThreadId} from #${srcThreadId} (${r.turns} turns)`);
    return await reply(`🍴 ${being} forked here: thread ${newThreadId.slice(0, 8)}, from ${String(srcThreadId).slice(0, 8)} (${r.turns} turns of context)`);
  }

  // Thread bookkeeping in a being block: a fork gets its own.
  const THREAD_FIELDS = new Set(['threadId', 'threadCreatedAt', 'identityInjectedAt', 'compactionWelcome']);
  // Registers a /split group's fork, on the creator and on the other node (linkSideGroup):
  // → { state, slug, transcript, copied }; the caller writes the state. `openTo`: the being /split was typed to,
  // which anyone in the group may call unless it runs at access_level all.
  async function registerSplit(state, surface, splitChatId, parentChatId, { title, verb, openTo = null }) {
    // A fork: the parent's folder, its own transcript-<key>.md, parent_chat for /send and /end.
    const base = sanitizeSlug(title) || 'fork';
    const keys = new Set(Object.values(state.contacts?.[surface] ?? {}).map((e) => e?.transcript).filter(Boolean));
    let transcript = base;
    for (let n = 2; keys.has(transcript); n++) transcript = `${base}-${n}`;
    state = forkContact(state, surface, splitChatId, parentChatId, { pushedName: title, transcript });
    const slug = getContact(state, surface, splitChatId)?.slug ?? null;
    // Each resident's thread is copied as a new diverging one.
    const origEntry = getContact(state, surface, parentChatId)?.entry;
    // The beings' chat settings come with the fork.
    for (const [being, block] of Object.entries(origEntry?.agents ?? {})) {
      const settings = Object.fromEntries(Object.entries(block ?? {}).filter(([k]) => !THREAD_FIELDS.has(k)));
      if (Object.keys(settings).length) state = patchBeing(state, surface, splitChatId, being, settings);
    }
    if (openTo) {
      const level = getBeing(state, surface, splitChatId, openTo)?.accessLevel ?? cfg().agents?.[openTo]?.conversation_defaults?.access_level ?? 'sandbox';
      if (level !== 'all') state = patchBeing(state, surface, splitChatId, openTo, { allowed_users: ['*'] });
      else onLog(`${verb}: ${openTo} runs at access_level all — the split keeps its allowed_users`);
    }
    const residents = residentsOf(origEntry)
      .map((being) => [being, getBeing(state, surface, parentChatId, being)?.threadId ?? null])
      .filter(([, threadId]) => threadId);
    const copied = [];
    let lastThread = null;
    for (const [being, srcThreadId] of residents) {
      const newThreadId = randomUUID();
      const r = await copyThread(srcThreadId, newThreadId, verb, being);
      if (r.ok) copied.push(being);
      else if (r.missing) onLog(`${verb}: can't find ${being}'s session for #${srcThreadId} — recording the new thread id without a copy`);
      state = recordThread(state, surface, splitChatId, newThreadId, undefined, being);
      lastThread = newThreadId;
    }
    // The fork's log names its thread, so the parent's next roll leaves it alone.
    if (slug && lastThread) {
      try { await mkdir(slugDir(surface, slug), { recursive: true }); } catch { /* the stamp says why */ }
      await stampThreadId(surface, slug, lastThread, { key: transcript, io: { readFile, writeFile } });
    }
    return { state, slug, transcript, copied };
  }

  // The delivery into another chat, shared by /send (as the operator or mouth) and /msg (as `being`, recorded as
  // that being's line).
  const deliverTo = (chatId, text, { via = null, unsigned = false, being = null, surface = null } = {}) =>
    forkBridge.postReply(chatId, text, null, { via, unsigned, ...(being ? { being, surface } : {}) });
  async function sendToOriginal(ev) {
    const surface = surfaceOf(ev);
    if (!loadState) return;   // state not wired
    const state = await loadState();
    const originalChatId = aliasTargetOf(state, surface, ev.chatId)
      ?? getContact(state, surface, ev.chatId)?.entry?.parent_chat ?? null;
    if (!originalChatId) return;   // not a side group: silent
    if (!residesHere(state, surface, ev.chatId)) return;
    if (ev.replyToId == null) { await send?.(ev.chatId, `reply to a message with ${hintOf('send', ev)} to send it to the original chat`); return; }
    // Read from this chat's own transcript file (a side room has its own).
    const tt = transcriptTarget ? await transcriptTarget(surface, ev.chatId, { chatName: ev.chatName }) : null;
    const path = tt?.path ?? (await resolveConvRoom(surface, ev.chatId))?.transcriptPath ?? null;
    let text = null;
    if (path) { try { text = await readFile(path, 'utf8'); } catch { text = null; } }
    // The chat's copy first: an edited message is on the record only as one flattened line.
    const live = (await forkBridge.listMessagesRaw?.(ev.chatId, { via: ev.connection ?? null }))?.find((m) => m?.id != null && String(m.id) === String(ev.replyToId));
    const body = htmlToMarkdown(live?.text) || (text ? bodyForMessageId(text, [ev.replyToDisplayId, ev.replyToId]) : null);
    const cleaned = body ? cleanQuotedBody(body) : null;
    if (!cleaned) { await send?.(ev.chatId, '/send: nothing to send — reply to a message that has text'); return; }
    // Name the side group, unless send.origin is never, or auto and the group is discreet.
    const om = String(cfg().send?.origin ?? '').trim().toLowerCase();
    const origin = ['auto', 'always', 'never'].includes(om) ? om : SEND_ORIGIN_DEFAULT;
    const originTpl = typeof cfg().send?.origin_template === 'string' ? cfg().send.origin_template : SEND_ORIGIN_TEMPLATE_DEFAULT;
    let prefix = '';
    if (origin !== 'never' && originTpl) {
      const raw = state.contacts?.[surface]?.[ev.chatId];
      const side = raw?.aliasOf ? raw : (getContact(state, surface, ev.chatId)?.entry ?? {});
      const stored = side.aliasOf ? side.transcript : side.pushedName;
      const sideTitle = ev.chatName || (await forkBridge.chatTitle(ev.chatId)) || stored || null;
      const discreet = side.discreet === true || [sideTitle, stored].some(titleLooksDiscreet);
      if (sideTitle && (origin === 'always' || !discreet)) prefix = fill(originTpl, { group: sideTitle });
    }
    const pbf = String(cfg().send?.post_back_from ?? '').trim().toLowerCase();
    // A member's /send is said by the mouth, signed; only the operator's posts as the operator.
    const member = !isOperator(ev);
    const via = member ? (hasMouth() ? 'secondary' : 'primary') : ((pbf === 'primary' || pbf === 'secondary') ? pbf : SEND_POST_BACK_FROM_DEFAULT);
    // 'secondary' goes through the mouth's own room for the original (never looked up by title). The operator's
    // goes unsigned; its sent id is still tracked, so this node does not re-ingest it.
    const posted = await deliverTo(originalChatId, prefix + cleaned, { via, unsigned: !member });
    if (!posted) { await send?.(ev.chatId, '/send: could not post to the original chat'); return; }
    onLog(`/send: ${ev.chatId} -> original ${originalChatId} via ${via} (message ${ev.replyToId}; origin ${prefix ? 'named' : 'omitted'})`);
  }

  // /msg <target> <text>: post <text> as this being into another chat. <target> is a word or "quoted name", resolved
  // by resolveChoose; several or only similar matches ask which by number and send nothing. Never a chatbox or a
  // being's own chat. Only the operator's own typed line may reach any chat, others only where the being
  // answers; a being's signed line arrives on the node's account, so it is never the operator's, and it only
  // asks (msgAsk; msg_approval: false sends at once). The text goes out as written. config.msg: false = off.
  async function msgTo(ev) {
    const refuse = async (why) => { await send?.(ev.chatId, `/msg: ${why}`); return `refused — ${why}`; };
    if (cfg().msg === false) return refuse('off on this node (msg: false)');
    const m = /^\/msg\b[ \t]*([A-Za-z][\w-]*:)?(?:"([^"]+)"|\u201c([^\u201d]+)\u201d|(\S+))(?:[ \t]*\r?\n|[ \t]+)?([\s\S]*)$/i.exec(String(ev.body ?? '').trim());
    const term = ((m?.[1] ?? '') + (m?.[2] ?? m?.[3] ?? m?.[4] ?? '')).trim();   // `tg:"Team Room"`: surface qualifier, then the name
    const said = (m?.[5] ?? '').trim();
    const text = operatorHeadOf({ operator_name: cfg().limbs?.app?.operator_name }, said) == null ? said : said.replace(/^(?:🤖|\[)\s*/u, '');   // a being's /msg never wears the operator's head (peer-relay reads that as the operator's turn)
    if (!term || !text) return refuse(`say where and what: ${hintOf('msg', ev)} <chat> <text> (a "quoted name" if it has spaces)`);
    if (!loadState) return refuse('no state');
    if (surfaceOf(ev) === 'http' || isOpenConnector(cfg(), ev.chatId)) return refuse('not from a chatbox');
    const being = ev.commandBeing;
    const operatorsOwn = ev.fromNode == null && isOperator(ev);
    // A being's line is model-generated: it asks the operator first.
    if (ev.fromNode != null && msgAsk) {
      const r = await msgAsk({ ev, being, term, text, replyTo: ev.msgId ?? null });
      if (r.error) return refuse(r.error);
      return r.sent ? `sent to ${r.label ?? r.name}` : `asked the operator — ${being} → ${r.label ?? r.name}`;
    }
    if (!being) return refuse('it does not answer there');
    const state = await loadState();
    const hit = resolveChoose(state, term, { skip: MSG_SKIP_SURFACES, not: ev.chatId, accept: operatorsOwn ? null : (_jid, entry) => answersIn(entry, being) });
    // Several fit: ask by number.
    if (hit.choices) {
      if (!msgAsk) return refuse(choiceRefusal(state, hit));
      const r = await msgAsk({ ev, being, term, text, replyTo: ev.msgId ?? null, operator: operatorsOwn });
      if (r.error) return refuse(r.error);
      return `asked which chat — ${being} → ${term}`;
    }
    if (hit.error) return refuse(hit.error);
    if (hit.jid === ev.chatId) return refuse('that is this chat');
    const label = targetLabel(hit, surfaceOf(ev));
    if (!operatorsOwn && !answersIn(getContact(state, hit.surface, hit.jid)?.entry, being)) return refuse(`${being} does not answer in ${hit.name}`);
    const posted = await deliverTo(hit.jid, text, { being, surface: hit.surface });
    if (!posted) return refuse(`could not post to ${hit.name}`);
    await send?.(ev.chatId, `sent to ${label}`);
    return `sent to ${label}`;
  }

  // /end: archive the side group and drop its mapping (the alias, or the split's own entry; its folder and jsonl
  // stay). Posts nothing.
  async function end(ev) {
    const surface = surfaceOf(ev);
    if (!loadState || !writeState) return;   // state not wired
    const state = await loadState();
    const aliasTarget = aliasTargetOf(state, surface, ev.chatId);
    const parent = getContact(state, surface, ev.chatId)?.entry?.parent_chat ?? null;
    if (!aliasTarget && !parent) return 'no-op — not a /join or /split side channel';   // silent in the chat; the audit says why
    if (state.contacts?.[surface]?.[ev.chatId]?.automatic === true) {   // off in the automatic group
      onLog(`/end: ${ev.chatId} is the automatic side group of ${aliasTarget} — /end is off there, nothing done`);
      return 'no-op — /end is off in the automatic side group';
    }
    await forkBridge.archiveChat(ev.chatId, { via: ev.connection ?? null });   // the account the group was heard on
    await writeState(dropContact(await loadState(), surface, ev.chatId));
    onLog(`/end: ${aliasTarget ? 'join' : 'split'} group ${ev.chatId} archived + ${aliasTarget ? `alias to ${aliasTarget}` : `split conv mapping (parent ${parent})`} dropped`);
    return `archived ${ev.chatName || ev.chatId}`;   // the audit outcome
  }

  // The automatic side group. With reply_in_side_group on a chat's entry (else the node default), no being replies
  // there. gating asks before a reply: the side group's chat id (an alias marked automatic); with `create` false
  // and none yet, a function that makes it when there is something to post; false = withhold (create failed);
  // null = in place. The replying node makes it; two nodes making one each is fine, each keeps its own.
  // Group chat: the bridge's chatType, else the chat's record.
  const isGroupChat = async (ev) => (ev.raw ? ev.raw.chatType : (await forkBridge.chatRaw?.(ev.chatId))?.type) === 'group';
  const autoCreating = new Map();   // one reply makes one group
  const autoRoomOf = (state, surface, chatId) => Object.keys(state.contacts[surface]).find((id) => state.contacts[surface][id]?.aliasOf === chatId && state.contacts[surface][id].automatic === true) ?? null;
  async function autoSideGroup(ev, { create = true, late = false, once = false } = {}) {
    if (!loadState || !writeState) return null;
    const surface = surfaceOf(ev);
    let state;
    try { state = await loadState(); } catch { return null; }
    const own = state?.contacts?.[surface]?.[ev.chatId];
    if (own?.aliasOf) return null;
    // A chat first heard now has no entry until the transcript writes it, after this gate: under the node default
    // the group is made with the reply, once (`late`).
    if (!own) {
      const byDefault = !late && sideGroupByDefault(own, { surface, group: true }, cfg()) && await isGroupChat(ev);
      return byDefault ? () => autoSideGroup(ev, { late: true }) : null;
    }
    // `once` (/side): this reply goes to the side group whatever the setting; a title it names still stands.
    const setting = (own.reply_in_side_group != null ? replyInSideGroupOf(own.reply_in_side_group)
      : sideGroupByDefault(own, { surface, group: true }, cfg()) && await isGroupChat(ev)) || once;
    if (!setting) return null;
    const room = autoRoomOf(state, surface, ev.chatId);
    if (room) {
      const alive = forkBridge.chatRaw ? await superChannelAlive(room, { chatRaw: forkBridge.chatRaw, config: cfg() }) : null;
      if (alive !== false) return room;
      await mutateState(writeState, async () => writeState(dropContact(await loadState(), surface, room)));
      onLog(`automatic: ${room} (the SI+ group of ${ev.chatName || ev.chatId}) is gone — alias dropped`);
    }
    if (!create) return () => autoSideGroup(ev);
    const key = `${surface}\u0000${ev.chatId}`;
    if (!autoCreating.has(key)) autoCreating.set(key, openAutoSideGroup(ev, surface, setting, once).finally(() => autoCreating.delete(key)));
    return (await autoCreating.get(key)) ?? false;
  }
  // /side <prompt>: one turn of the chat's being, in the chat's own thread, answered in its automatic side group;
  // the chat gets one line naming the group. The being is prompted with the prompt alone (`trigger`).
  async function sideTurn(ev, prompt) {
    const refuse = async (why) => { await send?.(ev.chatId, `/side: ${why}`); return `refused — ${why}`; };
    if (!prompt) { await send?.(ev.chatId, `usage: ${hintOf('side <prompt>', ev)}`); return; }
    const surface = surfaceOf(ev);
    if (surface === 'telegram') return refuse(`Telegram has no side groups — use ${hintOf('split', ev)}`);
    const own = (await loadState())?.contacts?.[surface]?.[ev.chatId];
    if (!own) return refuse('this chat has no record here yet');
    if (own.aliasOf) return refuse('this is a side group already — a reply here stays here');
    if (own.parent_chat) return refuse('this is a /split, another thread — it has no side group');
    // A 1:1: the group invites the other person and the mouth.
    if (!(await isGroupChat(ev)) && !(await membersOf(ev.chatId, '/side'))?.length) return refuse('I cannot tell who the other person in this chat is — no side group');
    if (!senderMayWake(await loadState(), surface, ev.chatId, ev, ev.commandBeing)) return refuse(`you may not wake ${ev.commandBeing} here`);
    const head = ev.line != null && ev.line.endsWith(prompt) ? ev.line.slice(0, ev.line.length - prompt.length).replace(/\/\S+[ \t]+\S+[ \t]+$/, '') : '';
    const ran = await commandTurn({ being: ev.commandBeing, ev, trigger: head + prompt, side: true });
    if (!ran) return refuse(`no turn — the side group could not be made, or ${ev.commandBeing} is quiet in this chat`);
    const room = autoRoomOf(await loadState(), surface, ev.chatId);
    await send?.(ev.chatId, `↪ replying in ${(room && await forkBridge.chatTitle?.(room)) || sidePrefixed(ev.chatName || ev.chatId)}`);
    return ran;
  }
  // `once`: marked `side: true` and canary kind 'side', so the other node links it without switching the chat to
  // reply_in_side_group.
  async function openAutoSideGroup(ev, surface, setting, once = false) {
    const plan = await sideGroupPlan(ev, 'automatic', { everyone: true });
    if (!plan) return null;
    const cTitle = ev.chatName || (await forkBridge.chatTitle(ev.chatId)) || ev.chatId;
    const title = setting === true ? sidePrefixed(cTitle) : setting;
    const aliased = await createAliasedSideGroup(ev, surface, title, plan, 'automatic', { automatic: true, ...(once ? { side: true } : {}) });
    if (!aliased) return null;
    onLog(`automatic: ${cTitle} -> ${aliased.chatId} "${title}" (invited ${plan.participantIDs.join(', ')})`);
    await postOpener({ verb: 'automatic', newChatId: aliased.chatId, openerText: openerOf(null, AUTO_OPENER, cTitle), origin: aliased.primaryJid, kind: once ? 'side' : 'automatic', transcript: aliased.transcript });
    return aliased.chatId;
  }
  // The other node's half: the opener's canary names the group, origin and kind. A node not holding the group
  // links it as the creator does: join/automatic → an alias of the origin, split → its own conversation with
  // this node's threads forked. A chat with a being thread of its own is left for the operator. The mouth's copy
  // is awaited first, so the group is never usable without its mouth_chat (one write holds both). An automatic
  // group also sets reply_in_side_group on this node's origin entry when it says nothing and the node default
  // does not already cover it.
  const SIDE_KINDS = new Set(['join', 'split', 'automatic', 'side']);
  async function linkSideGroup(ev) {
    const c = ev?.canary;
    if (!c?.origin || ev.fromNode == null || !ownAccount(ev) || !loadState || !writeState) return;
    const surface = surfaceOf(ev);
    const chatId = shortChatId(ev.chatId);
    if (shortChatId(c.group) !== chatId) return;
    if (!SIDE_KINDS.has(c.kind)) { onLog(`side group: ${chatId} names an unknown kind "${c.kind}" — not linked`); return; }
    // '' = already held here; null = link it.
    const refusal = (state) => {
      const own = state?.contacts?.[surface]?.[chatId];
      if (own?.aliasOf || own?.parent_chat) return '';
      if (residesHere(state, surface, chatId)) return `${chatId} already has its own conversation here, with a being thread — not linked to ${c.origin}; left for the operator`;
      return getContact(state, surface, c.origin) ? null : `${chatId} names ${c.origin} as its chat, which this node does not have — not linked`;
    };
    const why = refusal(await loadState());
    if (why != null) { if (why) onLog(`${c.kind}: ${why}`); return; }
    const copy = mouthCopyOf(chatId);
    const room = copy ? ((await copy)?.chatID ?? null) : null;
    await mutateState(writeState, async () => {
      let state = await loadState();
      if (refusal(state) != null) return;
      const own = state.contacts[surface]?.[chatId];
      let as, switched = null;
      if (c.kind === 'split') {
        const split = await registerSplit(state, surface, chatId, c.origin, { title: ev.chatName || chatId, verb: 'split' });
        state = split.state;
        as = `a fork in ${split.slug} (parent ${c.origin}; copied threads for ${split.copied.join(', ') || '(none)'})`;
      } else {
        const { jid } = getContact(state, surface, c.origin);
        state = aliasContact(state, surface, chatId, jid, { transcript: c.transcript ?? sanitizeSlug(ev.chatName || chatId), ...(c.kind === 'automatic' ? { automatic: true } : c.kind === 'side' ? { automatic: true, side: true } : {}) });
        as = `an alias of ${jid}`;
        const originEntry = getContact(state, surface, jid)?.entry;
        if (c.kind === 'automatic' && originEntry?.reply_in_side_group == null && !sideGroupByDefault(originEntry, { surface, group: true }, cfg())) {
          state = patchContact(state, surface, jid, { reply_in_side_group: 'on' });
          switched = jid;
        }
      }
      await writeState(setAliasMouthChat(state, chatId, room));
      const mouth = room ? `; Rodz's room ${room} (its copy of the opener)` : copy ? `; Rodz's copy of the opener did not arrive within ${OPENER_COPY_MS}ms — replies there come from the primary until the mouth finds its room` : '';
      onLog(`${c.kind}: ${chatId} linked as ${as}${own ? ', converting the entry it had from being seen' : ''}${mouth} — from its opener (made by <${ev.fromNode}>)`);
      if (switched) onLog(`automatic: reply_in_side_group set on for ${switched} here, as on <${ev.fromNode}> (its side group ${chatId})`);
    });
  }

  // A Telegram topic made outside /split always forks: its first event, with no entry and its General chat a
  // conversation, registers it as that chat's fork before the line is routed.
  async function forkTopic(ev) {
    const parent = forkBridge.topicParentOf?.(ev?.chatId) ?? null;
    if (!parent || !loadState || !writeState) return;
    const surface = surfaceOf(ev);
    const { chatId } = ev;
    const unclaimed = (state) => !state?.contacts?.[surface]?.[chatId] && !!getContact(state, surface, parent);
    try {
      if (!unclaimed(await loadState())) return;
      await mutateState(writeState, async () => {
        const state = await loadState();
        if (!unclaimed(state)) return;
        const title = ev.chatName || `topic ${chatId.slice(parent.length + 1)}`;
        const split = await registerSplit(state, surface, chatId, parent, { title, verb: 'topic' });
        await writeState(split.state);
        onLog(`topic: ${chatId} "${title}" -> fork of ${parent} in ${split.slug} (transcript-${split.transcript}.md); copied threads for ${split.copied.join(', ') || '(none)'}`);
      });
    } catch (e) { onLog(`topic: ${chatId} not forked from ${parent} — ${e?.message ?? e}`); }
  }

  // Command aliases, config/commands_alias.yaml `<alias>: /<handle> <command> [args]`. A line starting with an
  // alias (any case, whole words, longest first) is that command plus the rest, so the command's own gates apply.
  // An edit applies on the next message.
  const parseAliasFile = (text) => { try { return { map: text == null ? null : YAML.parse(text) }; } catch (e) { return { error: e?.message ?? String(e) }; } };
  let aliasMemo = { key: null, list: [] };
  function aliasList() {
    let file;
    try { file = statCache.readSync(commandAliasesPath, parseAliasFile); } catch (e) { file = { error: e?.message ?? String(e) }; }
    const agents = cfg().agents ?? {};
    const handles = new Set([...addressableTokens(agents), ...Object.values(agents).flatMap((a) => fallbackWake(a)?.handles ?? [])]);
    const key = JSON.stringify([file, [...handles]]);
    if (key === aliasMemo.key) return aliasMemo.list;
    const list = [];
    const { map, error } = file;
    if (error || (map != null && (typeof map !== 'object' || Array.isArray(map)))) onLog(`commands_alias.yaml: ${error ?? 'not a map of <alias>: /<command>'} — no aliases`);
    else for (const [k, v] of Object.entries(map ?? {})) {
      const alias = String(k).trim().toLowerCase().split(/\s+/).join(' ');
      const line = typeof v === 'string' ? v.trim() : '';
      const bare = COMMAND_SET.has(line.split(/[\s=]/)[0].toLowerCase());
      const why = !alias ? 'is empty'
        : alias.startsWith('/') ? 'starts with "/"'
        : handles.has(alias.replace(/^@/, '').split(' ')[0]) ? 'starts with a being handle'
        : bare ? `maps to ${JSON.stringify(v)}, a command with no being — write /<handle> ${line.slice(1)}`
        : !parseBeingCommand(line) ? `maps to ${JSON.stringify(v)}, not /<handle> <known command>` : null;
      if (why) { onLog(`commands_alias.yaml: "${k}" ${why} — refused`); continue; }
      list.push({ alias, line, re: new RegExp(`^${alias.split(' ').map(esc).join('\\s+')}(?![\\p{L}\\p{N}_])`, 'iu') });
    }
    aliasMemo = { key, list: list.sort((a, b) => b.alias.length - a.alias.length) };
    return aliasMemo.list;
  }
  // { body, alias } or null. A leading , . : ; ! ? of the rest is dropped. A node-signed line never is one: being
  // output is never input.
  function aliasOf(ev, body) {
    if (ev?.fromNode != null || !body) return null;
    for (const { alias, line, re } of aliasList()) {
      const hit = re.exec(body);
      if (!hit) continue;
      const rest = body.slice(hit[0].length).replace(/^[\s,.:;!?]+/, '');
      return { body: rest ? `${line} ${rest}` : line, alias };
    }
    return null;
  }

  // /config: bare = redacted dump, <key> = get, <key>=<value> = set (value JSON.parsed, else the string). A dump
  // goes to a real chat and stays there, so credentials and personal identifiers are redacted by key name.
  // `account` is anchored so peer_nodes stays visible.
  const CONFIG_REDACT_RE = /token|key|secret|password|^account$|allowed_users|ics_url/i;   // ics_url: book's secret iCal address
  function redactConfigValue(value) {
    if (Array.isArray(value)) return value.map(redactConfigValue);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = CONFIG_REDACT_RE.test(k) ? '<redacted>' : redactConfigValue(v);
      return out;
    }
    return value;
  }
  const CONFIG_USAGE = 'usage: /<handle> config | /<handle> config <key> | /<handle> config <key>=<value>';
  async function configCmd(rest) {
    if (!rest) return '```json\n' + JSON.stringify(redactConfigValue(cfg()), null, 2) + '\n```';
    const eq = rest.indexOf('=');
    if (eq === -1) {
      // GET
      const resolved = resolveConfigKey(rest);
      if (resolved.error) return `/config: ${resolved.message}`;
      const segments = resolved.path.split('.');
      const value = segments.reduce((o, k) => o?.[k], cfg());
      if (value === undefined) return `${resolved.path} is unset`;
      // Wrapped in the leaf's key so the key-name check covers the value itself.
      const leaf = segments[segments.length - 1];
      const redacted = redactConfigValue({ [leaf]: value })[leaf];
      return `${resolved.path} = ${JSON.stringify(redacted)}`;
    }
    // SET: split on the first '=' (a value may contain one); no spaces around it.
    if (rest[eq - 1] === ' ' || rest[eq + 1] === ' ') return `${CONFIG_USAGE} — no spaces around '='`;
    const keyArg = rest.slice(0, eq);
    const valueRaw = rest.slice(eq + 1);
    const resolved = resolveConfigKey(keyArg);
    if (resolved.error) return `/config: ${resolved.message}`;
    let val = valueRaw;
    try { val = JSON.parse(valueRaw); } catch { /* keep the raw string, exactly like the extension */ }
    await writeConfigKey(configPath, resolved.path, val);
    // The echo is redacted too: a token is a settable key and replies are kept in transcripts.
    const echoLeaf = resolved.path.split('.').pop();
    const shown = redactConfigValue({ [echoLeaf]: val })[echoLeaf];
    return isRestartKey(resolved.path)
      ? `set ${resolved.path} = ${JSON.stringify(shown)} — a restart-only key: the spine restarts itself if auto_restart_on_config_change is on, else run /restart (the spine, not the editor)`
      : `set ${resolved.path} = ${JSON.stringify(shown)} — applies on the spine's next tick, no restart`;
  }

  // /activate <id>: a brain member is active while its tab is open; reopens the saved url otherwise. Mode is
  // unchanged.
  async function activate(ev, id) {
    const room = await convRoomOf(ev);
    if (!room) { await send?.(ev.chatId, "can't resolve this conversation's room"); return; }
    const m = (await room.members()).find((x) => x.id === id);
    if (!m) { await send?.(ev.chatId, `no member '${id}' in this conversation`); return; }
    if (m.kind !== 'brain') { await send?.(ev.chatId, `'${id}' is not a tab/brain member`); return; }
    const { client, why } = await chatChromeOf(surfaceOf(ev), ev.chatId);
    if (!client) { await send?.(ev.chatId, `/activate: no browser for this chat — ${why}`); return; }
    let liveIds = new Set();
    try { liveIds = new Set((await client.listTabs()).map((t) => t.id)); } catch { /* no Chrome → treat as closed */ }
    if (m.targetId && liveIds.has(m.targetId)) { await send?.(ev.chatId, `${id} already active · tab ${m.targetId}`); return; }
    let newId;
    try { newId = await client.openTab(m.url); } catch (e) { await send?.(ev.chatId, `/activate: failed — ${e?.message ?? e}`); return; }
    await room.setMember({ ...m, targetId: newId });   // spread keeps state/adapter/url; targetId refreshed
    await send?.(ev.chatId, `reopened ${m.url} · tab ${newId ?? '?'} · active`);
  }

  // /secret [name]: a link to a 15-minute secrets page. Without `node` it holds the secrets of this chat's group
  // (<folder>/secrets/; a topic, /split or /join room uses its group's): everyone who can run /secret here sees
  // them. `/secret node` is the node's (secrets/managed/), operator only. The scope is decided here, never taken
  // from the browser.
  async function secretCmd(ev, rest) {
    if (surfaceOf(ev) === 'http' && !isOperator(ev)) { await send?.(ev.chatId, '/secret is not available here'); return 'refused'; }   // never from a website chatbox, whatever public_commands says
    if (!secretLink) { await send?.(ev.chatId, 'the secrets page is not wired on this node'); return 'not configured'; }
    const operator = ev.senderId ?? '';
    if (/^confirm\b/i.test(rest)) { await send?.(ev.chatId, 'secrets: there is nothing to confirm any more; open the link and press Open'); return 'not needed'; }
    const operatorHere = isOperator(ev);
    const nodeScope = /^node(?:[ \t]+(.*))?$/i.exec(rest);
    if (nodeScope) {
      if (!operatorHere) { await send?.(ev.chatId, "the node's secrets are for the operator only"); return 'refused'; }
      rest = (nodeScope[1] ?? '').trim();
    }
    if (rest && !SECRET_NAME_RE.test(rest)) { await send?.(ev.chatId, `usage: ${hintOf('secret [name]', ev)} · ${hintOf('secret node [name]', ev)} (operator: the node's secrets) (a name: letters, digits, . _ -)`); return; }
    if (!nodeScope) {   // the group's folder must exist
      const known = loadState ? getContact(await loadState(), surfaceOf(ev), ev.chatId)?.slug : null;
      if (!known) { await send?.(ev.chatId, 'secrets: this chat has no conversation folder yet, so nowhere to keep its secrets'); return 'refused'; }
    }
    const http = cfg().limbs?.http;
    let r;
    try {
      r = await secretLink.open({ who: ev.senderName || ev.senderId || 'operator', operator, chatId: ev.chatId, surface: surfaceOf(ev), title: ev.chatName || null, isOperator: operatorHere, node: !!nodeScope, name: rest, appUrl: cfg().limbs?.app?.public_url, publicUrl: http?.public_url, path: String(http?.ayde?.path ?? '/ayde').replace(/^\/+|\/+$/g, '') });
    } catch (e) { await send?.(ev.chatId, `secrets: no link: ${e?.message ?? e}`); return 'failed'; }
    await send?.(ev.chatId, `secrets of ${nodeScope ? 'the node (operator only)' : 'this group'}: ${r.url}\nvalid until ${new Date(r.expires).toISOString().slice(11, 16)} UTC (15 minutes, as many saves as you like). Open it and press Open: the first browser to do so owns the session and sees the form. If the page says not found, someone else opened it first: ask again.`);
    return 'link';
  }

  // /pair [device]: a one-time code the app trades for its token; the token never shows here. /pair guest <name>:
  // a guest's device, never under the operator's name.
  async function pairCmd(ev, rest) {
    if (!isOperator(ev)) { await send?.(ev.chatId, '/pair is operator-only'); return 'not operator'; }
    if (!appDevices) { await send?.(ev.chatId, 'the app limb is not wired on this node (limbs.app)'); return 'not configured'; }
    const claim = /^name\b[ \t]*(.*)$/i.exec(rest)?.[1].trim();   // a reserved name's one-time code for the open connector's sign-in; pairs no device
    if (claim != null) {
      if (isOpenConnector(cfg(), ev.chatId)) { await send?.(ev.chatId, 'not here: this chat is public and would show the code. Ask for it in a private chat'); return 'refused'; }
      const named = claim ? appDevices.issue(null, { name: claim }) : null;
      if (!named) { await send?.(ev.chatId, `usage: ${hintOf('pair name <name>', ev)} — the reserved name (letters or digits) its owner will take at the open connector`); return 'usage'; }
      await send?.(ev.chatId, `code for the name ${named.name}: ${named.code}\nvalid once, until ${new Date(named.until).toISOString().slice(11, 16)} UTC (10 minutes)\nits owner types it on the open connector's sign-in page with the name and a new password; it pairs no device`);
      return 'name code';
    }
    const app = cfg().limbs?.app;
    const guest = /^guest\b[ \t]*(.*)$/i.exec(rest)?.[1].trim();
    const operatorName = String(app?.operator_name ?? '').trim() || 'operator';
    const issued = guest == null ? appDevices.issue(rest) : guest && guest.toLowerCase() !== operatorName.toLowerCase() ? appDevices.issue(null, { guest }) : null;
    if (!issued) { await send?.(ev.chatId, `usage: ${hintOf('pair guest <name>', ev)} — the person's name (letters or digits), not the operator's · ${hintOf('pair name <name>', ev)}`); return 'usage'; }
    const { code, until } = issued;
    const who = issued.guest ? ` for guest ${issued.name} (${issued.guest}, role guest)` : rest ? ` for "${rest}"` : '';
    const reach = issued.guest ? `\nit reaches a being whose allowed_users names ${issued.guest} or guest:*` : '';
    await send?.(ev.chatId, `pairing code${who}: ${code}\nvalid once, until ${new Date(until).toISOString().slice(11, 16)} UTC (10 minutes)\nnode URL: ${appPublicUrl(app) || '(limbs.app.public_url is not set)'}${reach}`);
    return 'code';
  }
  // /devices [revoke <device>|all | forget <name>]
  async function devicesCmd(ev, rest) {
    if (!isOperator(ev)) { await send?.(ev.chatId, '/devices is operator-only'); return 'not operator'; }
    if (!appDevices) { await send?.(ev.chatId, 'the app limb is not wired on this node (limbs.app)'); return 'not configured'; }
    const revoke = /^revoke\b[ \t]*(.*)$/i.exec(rest), forget = /^forget\b[ \t]*(.*)$/i.exec(rest);
    if (rest && !(revoke ?? forget)?.[1].trim()) { await send?.(ev.chatId, `usage: ${hintOf('devices', ev)} · ${hintOf('devices revoke <device>|all', ev)} · ${hintOf('devices forget <name>', ev)}`); return; }
    if (forget) {   // frees a name claimed at the open connector and ends its connections; a ban on it stays
      const name = forget[1].trim(), ended = appDevices.forgetName(name);
      await send?.(ev.chatId, ended == null ? `no claimed name "${name}"` : `name "${name}" is free again; ${ended} connection${ended === 1 ? '' : 's'} ended`);
      return ended == null ? 'no such name' : 'forgot';
    }
    if (revoke && revoke[1].trim().toLowerCase() === 'all') {
      const names = appDevices.revokeAll();
      const own = ev.appDevice && names.some((n) => n.toLowerCase() === String(ev.appDevice).toLowerCase());
      await send?.(ev.chatId, names.length ? `revoked ${names.length}: ${names.join(', ')}${own ? ` — including this device (${ev.appDevice}); it must pair again` : ''}` : 'no paired devices');
      return names.length ? 'revoked all' : 'no devices';
    }
    if (revoke) {
      const name = revoke[1].trim();
      const ok = appDevices.revoke(name);
      await send?.(ev.chatId, ok ? `device "${name}" revoked` : `no paired device "${name}"`);
      return ok ? 'revoked' : 'no such device';
    }
    const at = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
    const list = appDevices.list();
    await send?.(ev.chatId, list.length
      ? `paired devices:\n${list.map((d) => `· ${d.device} — ${d.role}${d.person ? ` ${d.person}` : ''}, paired ${at(d.created)}, last seen ${at(d.last_seen)}`).join('\n')}`
      : `no paired devices — ${hintOf('pair [device]', ev)}`);
  }

  // /migrate: the migrations runner with --dry-run, --approve or --decline; the id check keeps a typo from
  // becoming a flag.
  async function migrateCmd(ev, rest) {
    if (!isOperator(ev)) { await send?.(ev.chatId, '/migrate is operator-only'); return 'not operator'; }
    if (!migrate) { await send?.(ev.chatId, 'migrations are not wired on this node'); return; }
    const [verb, ...more] = rest.split(/\s+/).filter(Boolean);
    const ids = more.join(',').split(',').filter(Boolean);
    const usage = `usage: ${hintOf('migrate', ev)} — list · ${hintOf('migrate approve <id[,id]>', ev)} · ${hintOf('migrate decline <id[,id]>', ev)} (ids: 0025, or 0025,0028,0029)`;
    if (verb && (!['approve', 'decline'].includes(verb.toLowerCase()) || !ids.length || ids.some((i) => !/^\d{4}(-[a-z0-9-]+)?$/.test(i)))) { await send?.(ev.chatId, usage); return; }
    if (!verb) {
      const r = await migrate(['--dry-run']);
      if (r.exitCode !== 0) { await send?.(ev.chatId, `migrations: ${r.failedId ? `${r.failedId} FAILED: ` : ''}${r.reason ?? `the runner exited ${r.exitCode}`}`); return 'failed'; }
      const nums = (re) => [...r.out.matchAll(re)].map((m) => m[1]);
      const list = (xs) => (xs.length ? xs.join(', ') : 'none');
      await send?.(ev.chatId, [
        'migrations on this node:',
        `pending approval: ${r.pendingApproval.length ? r.pendingApproval.map((a) => `${a.id}${a.quiet ? ' [quiet: newer applied]' : ''} (${a.summary})`).join('; ') : 'none'}`,
        `approved: ${list(nums(/^\s+(\d{4})\S*\s+done \(applied by operator/gm))}`,
        `declined: ${list(nums(/^\s+(\d{4})\S*\s+done \(declined/gm))}`,
        `pending, runs at the next upgrade: ${list(nums(/^\s+(\d{4})\S*\s+PENDING - /gm))}`,
      ].join('\n'));
      return 'list';
    }
    const r = await migrate([`--${verb.toLowerCase()}`, ids.join(',')]);
    if (r.exitCode !== 0 && r.exitCode !== 2 && r.exitCode !== 3) { await send?.(ev.chatId, `/migrate ${verb.toLowerCase()}: ${r.failedId ? `migration ${r.failedId} FAILED: ` : ''}${r.reason}`); return 'failed'; }
    const wanted = new Set(ids.map((i) => i.slice(0, 4)));
    const done = [...r.out.matchAll(/^\s+(\d{4})\S*\s+(APPLIED|DECLINED).*$/gm)].filter((m) => wanted.has(m[1])).map((m) => m[0].trim());
    const left = r.pendingApproval.map((a) => a.id);
    await send?.(ev.chatId, [...(done.length ? done : [`${ids.join(', ')}: nothing ran`]), ...(left.length ? [`still pending approval: ${left.join(', ')}`] : [])].join('\n'));
    return verb.toLowerCase();
  }

  // /bans, /unban [name]: the one in-memory floodBan the bridges share. /unban clears this chat's.
  function bansReport() {
    if (!floodBan) return 'flood-ban not wired on this node';
    const bans = floodBan.list();
    if (!bans.length) return 'no active flood bans';
    const now = Date.now();
    const lines = bans.map((b) => `${b.senderName} in ${b.chatName}${b.reason ? ` (${b.reason})` : ''} — ${b.until >= FOREVER ? 'until lifted' : `${Math.max(1, Math.ceil((b.until - now) / 60_000))}m left`}`);
    return [`${bans.length} active flood ban${bans.length === 1 ? '' : 's'}:`, ...lines].join('\n');
  }
  // /ban <name|id> [<time>] (operator only): mutes a sender of this chat (a tunnelled line's group too) until
  // /unban or <time> (30m, 2h, 7d; bare = minutes). Matched among recent lines; two senders under one name:
  // listed, nobody banned. The operator, allowed users and beings are refused.
  function banHere(ev, arg) {
    if (!floodBan || !banFind) return 'flood-ban not wired on this node';
    const m = /^(.*?)(?:[ \t]+(\d+)([smhd]?))?$/s.exec(arg);
    const who = (m?.[1] ?? '').trim().replace(/^"(.*)"$/s, '$1');
    if (!who) return `usage: ${hintOf('ban', ev)} <name or sender id> [<time>: 30m, 2h, 7d]`;
    const minutes = m[2] ? Number(m[2]) * ({ s: 1 / 60, m: 1, h: 60, d: 1440 }[m[3] || 'm']) : null;
    const hits = banFind([ev.chatId, ev.origin?.chatId].filter(Boolean), who);
    const ids = [...new Set(hits.map((h) => h.senderId))];
    if (!ids.length) return `nobody called "${who}" has spoken here recently`;
    if (ids.length > 1) return `several senders are called "${who}", nobody banned — ban one by its id: ${ids.join(', ')}`;
    if (hits.some((h) => h.authorized || h.isSender || h.fromNode != null)) return `${who} is the operator, an allowed user or a being: not banned`;
    for (const h of hits) floodBan.ban(h.surface, h.chatId, h.senderId, { reason: '/ban', senderName: h.senderName, chatName: h.chatName, by: 'operator', ...(minutes ? { minutes } : { forever: true }) });
    return `banned ${who} (${ids[0]}) ${minutes ? `for ${m[2]}${m[3] || 'm'}` : 'until lifted'}: ${hintOf('unban', ev)} ${who}`;
  }
  function unbanHere(ev, name) {
    if (!floodBan) return 'flood-ban not wired on this node';
    const n = floodBan.unban(surfaceOf(ev), ev.chatId, name) + (ev.origin ? floodBan.unban(ev.origin.surface, ev.origin.chatId, name) : 0);   // a line tunnelled in from a group clears that group's too
    if (n) return `cleared ${n} flood ban${n === 1 ? '' : 's'}${name ? ` matching "${name}"` : ''} here`;
    return name ? `no flood ban matching "${name}" here` : 'no active flood ban here';
  }

  // /status: the fenced yaml node report. Each probe is guarded; a failed one shows '?'.
  async function status(ev) {
    let sha = '?', subject = '';
    try { sha = gitOut(['rev-parse', '--short', 'HEAD']) || '?'; } catch { sha = '?'; }
    try { subject = gitOut(['log', '-1', '--format=%s']) || ''; } catch { subject = ''; }

    const pid = process.pid;
    let up = '?';
    try { up = humanizeUptime(process.uptime()); } catch { up = '?'; }

    // Liveness = the age of alive.txt, rewritten each tick.
    let beat = '?';
    try {
      const s = await stat(join(EGPT_HOME, 'state', 'alive.txt'));
      beat = `${Math.max(0, Math.round((Date.now() - s.mtimeMs) / 1000))}s`;
    } catch { beat = '?'; }

    // From the spine's heartbeats.readonly.yaml.
    let hb = '?';
    try {
      const doc = YAML.parse(await readFile(join(EGPT_HOME, 'heartbeats.readonly.yaml'), 'utf8'));
      if (Array.isArray(doc?.heartbeats)) hb = String(doc.heartbeats.length);
    } catch { hb = '?'; }

    // Non-alias, slugged contacts on every surface.
    let convs = '?', mode = null;
    try {
      const st = loadState ? await loadState() : null;
      if (st) {   // unresolvable stays '?', not a false 0
        let n = 0;
        for (const bucket of Object.values(st.contacts ?? {})) {
          for (const entry of Object.values(bucket ?? {})) {
            if (entry && !entry.aliasOf && entry.slug) n++;
          }
        }
        convs = String(n);
        try { mode = getBeing(st, ev.surface, ev.chatId, subjectOf(getContact(st, ev.surface, ev.chatId)?.entry))?.mode ?? null; } catch { mode = null; }
      }
    } catch { convs = '?'; }

    // The first line is capped at 60 chars.
    const val = sha === '?' ? '?' : (subject ? `${sha} · ${subject}` : sha);
    let egptLine = `egpt: ${val}`;
    if (egptLine.length > 60) egptLine = `${egptLine.slice(0, 60)}…`;

    const lines = [
      egptLine,
      `pid: ${pid}`,
      `up: ${up}`,
      `beat: ${beat} ago`,
      `heartbeats: ${hb}`,
      `conversations: ${convs}`,
      // The file these values come from.
      `config: ${NODE_FILE}`,
    ];
    if (mode) lines.push(`mode: ${mode} (${REGISTRY_FILE})`);
    // Name and account only, never the token.
    const beeperNames = Object.keys(beeperAccounts);
    if (beeperNames.length) {
      lines.push('beeper_accounts:');
      for (const name of beeperNames) lines.push(`  ${name}: ${beeperAccounts[name]}`);
    }

    try { const nn = cfg().node_name; if (nn) lines.push(`node_name: ${nn}`); } catch { /* omit */ }
    try {
      const peers = cfg().peer_nodes;
      if (Array.isArray(peers) && peers.length) lines.push(`peers: [${peers.join(', ')}]`);
    } catch { /* omit */ }

    // transcription: enabled, use_config, and per fallback_order engine its type and where it runs. Never the
    // token (a secret).
    try {
      const txSvc = cfg().transcription_service;
      const txEnabled = !!txSvc && txSvc.enabled !== false;
      if (txEnabled) {
        const useConfig = txSvc.use_config;
        const profile = useConfig ? txSvc[useConfig] : null;
        lines.push('transcription:', '  enabled: true', `  use_config: ${useConfig ?? '?'}`);
        if (useConfig) {
          if (profile && typeof profile === 'object') {
            const fallbackOrder = Array.isArray(profile.fallback_order) ? profile.fallback_order : [];
            lines.push(`  fallback_order: [${fallbackOrder.join(', ')}]`);
            for (const name of fallbackOrder) {
              const engine = profile[name];
              const type = engine?.type ?? '?';
              let where = '?';
              if (engine?.endpoint) {
                where = engine.endpoint;
                try { where = new URL(engine.endpoint).origin; } catch { /* keep the raw string */ }
              } else if (engine?.command) {
                where = basename(String(engine.command));
              }
              lines.push(`  ${name}: ${type} @ ${where}`);
            }
          } else {
            lines.push('  fallback_order: ?');   // use_config named a profile that isn't defined
          }
        }
      } else {
        lines.push('transcription: off');
      }
    } catch { lines.push('transcription: off'); }

    // agents: local ones with their handles, relay ones with `to`.
    try {
      const agentsCfg = cfg().agents;
      if (agentsCfg && typeof agentsCfg === 'object' && !Array.isArray(agentsCfg)) {
        const agentLines = [];
        for (const [name, agent] of Object.entries(agentsCfg)) {
          try {
            if (agent && typeof agent === 'object' && !isRelayAgent(agent)) {
              const handles = Array.isArray(agent.handles) ? agent.handles.join(', ') : '';
              agentLines.push(`  ${name} (${handles})`);
            } else {
              const to = agentPaths(agent).find((p) => p.to)?.to;
              if (to) agentLines.push(`  ${name} → ${to}`);
            }
          } catch { /* skip this one malformed agent entry */ }
        }
        if (agentLines.length) lines.push('agents:', ...agentLines);
      }
    } catch { /* omit the whole block */ }

    // chrome: only if already up (a status read never launches one).
    try {
      const client = await chatClientOf(ev, { launch: false });
      if (client) {
        let tabs = [];
        try { tabs = await client.listTabs(); } catch { tabs = []; }
        let n = 0;
        for (const t of tabs) {
          try { if (await adapterFor(t?.url)) n++; } catch { /* skip this tab */ }
        }
        lines.push(`chrome: up · ${n} brain tabs`);
      } else {
        lines.push('chrome: off');
      }
    } catch { lines.push('chrome: off'); }

    // warm: the pool's size/max and each warm key (<being>:<engine>:<surface>:<slug>) with its context size
    // against the spine's compaction threshold. View only. A key with no target is still listed. Session ids come
    // from compactionTargets, whose keys match the pool's.
    try {
      const s = warmStats();
      if (s && typeof s.size === 'number' && typeof s.max === 'number') {
        lines.push(`warm: ${s.size}${Number.isFinite(s.max) ? `/${s.max}` : ''}`);
        const keys = Array.isArray(s.keys) ? s.keys : [];
        if (keys.length) {
          let targets = [];
          try {
            const st = loadState ? await loadState() : null;
            // Each being's own model, so window and ratio are the ones the spine compacts it at.
            const modelOf = ({ being, surface, slug, beingView }) => resolveBeingDef(being, slugDir(surface, slug), { getConfig: cfg, brains, brainType: CCODE, configuration: beingView?.configuration, onLog })?.model ?? null;
            targets = compactionTargets({ config: cfg(), convState: st ?? {}, slugDir, modelOf });
          } catch { targets = []; }
          const byKey = new Map(targets.map((t) => [t.key, t]));
          const ratio = compactionRatio(cfg());
          for (const key of keys) {
            const t = byKey.get(key);
            let detail = 'no session';
            if (t) {
              try {
                const r = t.ratio ?? ratio;
                const { tokens, threshold } = dueFor(t, { ratio: r });
                const limit = threshold ?? Math.round((t.window || windowForModel(t.model)) * r);
                detail = tokens == null ? 'no session file' : `${tokens}/${limit} tok (${Math.round((tokens / limit) * 100)}% of compact)`;
              } catch { detail = '?'; }
            }
            lines.push(`  ${key}: ${detail}`);
          }
        }
      }
    } catch { /* omit */ }

    // shell: whether the operator's editor is connected.
    try { lines.push(shellConnected() ? 'shell: connected' : 'shell: none'); }
    catch { lines.push('shell: none'); }

    return '```yaml\n' + lines.join('\n') + '\n```';
  }

  // Speakers in a transcript's tail, from the "Sender@[chat]" line head (a `[` wrap allowed) or "[@being (HH:MM)]:".
  // A sigil and `.<node>` qualifier are stripped together: a person's name may contain a dot.
  const _SENDER_RE = /^\[?\s*(?:@([^\s@]+?)(?:\.[^\s.@]+)?|([^@\s][^@]*?))@\[|^\[@([^\s@]+?)(?:\.[^\s.@]+)?\s\(\d{1,2}:\d{2}\)\]:/;
  function membersFromTranscript(text, { tailLines = 200 } = {}) {
    const lines = stripFrontMatter(String(text ?? '')).split('\n').slice(-tailLines);
    const seen = new Set();
    for (const line of lines) {
      const m = _SENDER_RE.exec(line);
      if (m) seen.add((m[1] ?? m[2] ?? m[3]).trim());
    }
    return [...seen];
  }

  // /status <fragment>: one conversation's facts, resolved like /agents' `=<slug>`. Never throws.
  async function statusTarget(ev, term) {
    if (!loadState) return '/status: conversation state not wired';
    const surface = ev.surface ?? 'whatsapp';   // search origin only; r.surface may differ
    let state, r;
    try {
      state = await loadState();
      r = resolveTarget(state, term, surface);
    } catch (e) { return `/status: failed — ${e?.message ?? e}`; }
    if (r.error) return `/status: ${r.error}`;

    const c = getContact(state, r.surface, r.jid);
    const slug = c?.slug ?? r.name;
    const displayName = c?.entry?.pushedName ?? r.name;

    let convDir = null;
    try { convDir = slugDir(r.surface, slug); } catch { /* non-default surface */ }

    let convPath = c?.entry?.conversation_path;
    if (!convPath) { try { convPath = conversationPathOf(r.surface, slug); } catch { convPath = '?'; } }

    const being = subjectOf(c?.entry);
    const b = being ? getBeing(state, r.surface, r.jid, being) : null;
    const mode = b?.mode ?? `${DEFAULT_AUTO_MODE} (default)`;

    // The same def brainpool's turn() would run (resolveDefaultBrainDef).
    let previewDef = null;
    try {
      const raw = resolveDefaultBrainDef({ getConfig: cfg, brains, convDir, brainType: CCODE, being });
      previewDef = raw?.dangerously_skip_permissions === true ? raw : coerceAllowedTools(raw);
    } catch { previewDef = null; }

    const personality = previewDef?.personality ?? 'egpt';

    let members = 'unknown';
    if (convDir) {
      try { members = membersFromTranscript(await readFile(join(convDir, transcriptFile()), 'utf8')).join(', ') || 'unknown'; }
      catch { members = 'unknown'; }
    }

    // Prefer the stats file's per-sender count and last_seen, else the transcript's names.
    if (convDir) {
      try {
        const statsFp = await statsPath(r.surface, r.jid, { name: displayName, io, rename: false });
        const m = YAML.parse(await readFile(statsFp, 'utf8'))?.members;
        if (m && typeof m === 'object' && Object.keys(m).length) {
          const aliases = cfg().aliases ?? {};
          // Label: the operator's alias, else the sender's own name, else the id.
          members = Object.entries(m)
            .map(([id, v]) => `${aliases[id] ?? v?.name ?? id}: ${v?.count ?? 0} (last ${v?.last_seen ?? '?'})`)
            .join(', ');
        }
      } catch { /* no stats file / unreadable → keep the transcript derivation */ }
    }

    // This conversation's heartbeat count.
    let hb = null;
    try {
      const doc = YAML.parse(await readFile(join(EGPT_HOME, 'heartbeats.readonly.yaml'), 'utf8'));
      // Matched on cwd, the entity folder.
      if (Array.isArray(doc?.heartbeats) && convDir) hb = doc.heartbeats.filter((h) => h?.cwd === convDir).length;
    } catch { hb = null; }

    // Context size and compaction threshold, as the spine applies them; omitted with no thread (0 would read
    // as empty).
    let context = null;
    if (b?.threadId) {
      try {
        const model = previewDef?.model ?? cfg().default_brain?.model ?? 'haiku';
        const p = compactionPolicy(cfg(), model, compactionOverrideOf(b, cfg(), being));
        const { tokens, threshold } = dueFor({ sessionId: b.threadId, model, window: p.window }, { ratio: p.ratio });
        const limit = threshold ?? p.threshold;
        if (tokens != null) context = `${tokens}/${limit} tok (compact at ${Math.round(p.ratio * 100)}% of ${p.window})`;
      } catch { context = null; }
    }

    const agentVal = previewDef?.name ?? 'egpt';
    const engineVal = previewDef?.type ?? CCODE;
    const modelVal = previewDef?.model ?? DETERMINISTIC_MODEL;
    const effortVal = previewDef?.effort ?? DETERMINISTIC_EFFORT;
    const toolsRaw = previewDef?.allowed_tools ?? DEFAULT_ALLOWED_TOOLS;
    const toolsVal = Array.isArray(toolsRaw) ? `[${toolsRaw.join(', ')}]` : (toolsRaw ?? '?');

    const lines = [
      `name: ${displayName}`,
      `surface: ${r.surface}`,
      `slug: ${slug}`,
      `conversation_path: ${convPath}`,
      `being: ${being ?? 'none'}`,
      `mode: ${mode}`,
      `agent: ${agentVal}`,
      `engine: ${engineVal}`,
      `model: ${modelVal}`,
      `effort: ${effortVal}`,
      `allowed_tools: ${toolsVal}`,
      `personality: ${personality}`,
      `thread_id: ${b?.threadId ?? 'not started'}`,
      ...(context ? [`context: ${context}`] : []),
      `members: ${members}`,
    ];
    if (hb != null) lines.push(`heartbeats: ${hb}`);
    // The three config files that could have supplied a value, nearest last.
    lines.push(
      'config_rungs:',
      `  1: ${NODE_FILE}`,
      `  2: ${REGISTRY_FILE}`,
      `  3: ${convPath ? `${String(convPath).replace(/\/?$/, '/')}config.yaml` : '?'}`,
      '  resolved: conversations.readonly.yaml',
    );
    return '```yaml\n' + lines.join('\n') + '\n```';
  }

  return { isCommand, commandOf, hintOf, run, currentRoomOf, startBrowser, chromeClientFor: ensureChrome, closeIdleChromes, browserConversationOf, chatChromeOf, autoSideGroup, linkSideGroup, forkTopic, endConversation, audit: auditCommand };
}
