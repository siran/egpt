// brainpool.mjs — the Brain port: runs a being's turn through the warm pool and returns { text, sessionId }.
//   - warm key `<being>:<engine>:<surface>:<slug>[:<fork>]` (the compactor reseeds the same key);
//   - the conversation's stored sessionId is passed as brainOptions.sessionId, which arms the pool's re-pin guard;
//   - context overflow (thrown, or returned as the text) evicts and retries once on a fresh session;
//   - a fresh thread's first turn is prefixed with the personality's identity feed (not a system prompt).
// Every agents.<name> resolves the same way (resolveBeingDef) and keeps its own thread.
import { slugDir, getBeing, getContact, recentContacts, answersIn, MSG_SKIP_SURFACES, forkKeyOf, recordThread, patchBeing, readIdentityFeed, seedIdentityLayers, readAutoModeLayer, appendThreadStat, recordAgentTurn, turnUser, mutateState, nowIsoString, rollTranscript, stampThreadId, DETERMINISTIC_MODEL, DETERMINISTIC_EFFORT, DEFAULT_ALLOWED_TOOLS } from '../conversations-state.mjs';
import { backgroundAgentEnvOf } from '../background-agents.mjs';
import { Room, transcriptFile, roomSync } from '../room-core.mjs';
// The file a being's history is in: transcript.md, or with sync on this node's file for the fork.
const historyFile = (fork) => transcriptFile(roomSync() ? fork : null);
// The room's ./directives/config.readonly.yaml and the mode ladder it states.
import { renderConfigBlock, writeConfigCard } from './being-config-card.mjs';
import { resolveMode } from './gating.mjs';
// Compaction's chat lines and per-conversation override.
import { compactedNotice, warnNotice, noticeWhere } from './compaction.mjs';
import { compactionOverrideOf } from '../tools/compact-being.mjs';
// Resolves which approved target a room's outbox/ drains to. A conversation names a key; only config.yaml holds paths.
import { resolveOutboxTarget } from '../room-outbox.mjs';
import { isContextOverflowError, isDeadSessionError } from '../brain-errors.mjs';
import { parseFrequency } from './heartbeat-loader.mjs';
import { WRITE_TOOLS } from '../claude-args.mjs';
import { verboseOf } from '../warm-cli-session.mjs';
import { loadPermissionLevel, isAccessLevel, isDeskOnly } from './permission-levels.mjs';
import { readSecret, CLAUDE_OAUTH_TOKEN_FILE } from '../secrets.mjs';
import { isSandboxPin, sandboxPinKeyOf } from './sandbox-pins.mjs';
import { resolveBoxAs, boxAsAudit } from './box-as.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';
import { mkdir as fsMkdir, readFile as fsReadFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// MSYS "/c/Users/.." → "C:/Users/.." (as warm-cli's normalizeCwd), so --add-dir gets a root the CLI can match.
function normalizeCwd(p) {
  if (!p) return p;
  const m = String(p).match(/^\/([a-zA-Z])\/(.*)$/);
  return m ? `${m[1].toUpperCase()}:/${m[2]}` : p;
}

// allowed_tools: a list = confined (file tools limited to cwd + allowed_paths); any other value passes through. The
// literal 'all'/'*' is rejected: coerced to the default list. Every caller that resolves a def goes through here.
export function coerceAllowedTools(def) {
  if (def && (def.allowed_tools === 'all' || def.allowed_tools === '*')) {
    return { ...def, allowed_tools: DEFAULT_ALLOWED_TOOLS };
  }
  return def;
}

// allow_new_input: may a message arriving mid-turn steer that turn instead of queueing? 'same_sender' = only the
// sender who triggered it. Tested only with ccode; the capability is the session's `inject` (warm-sessions.mjs steer).
export const ALLOW_NEW_INPUT_VALUES = ['none', 'same_sender', 'any'];
export const DEFAULT_ALLOW_NEW_INPUT = 'same_sender';

// A typo must not take a conversation down: log and use the default.
export function normalizeAllowNewInput(v, being = '?', onLog = () => {}) {
  if (ALLOW_NEW_INPUT_VALUES.includes(v)) return v;
  onLog(`brainpool: ${being} allow_new_input ${JSON.stringify(v)} is not one of ${ALLOW_NEW_INPUT_VALUES.join('|')} — using '${DEFAULT_ALLOW_NEW_INPUT}'`);
  return DEFAULT_ALLOW_NEW_INPUT;
}

// The one `allowed_paths` walk, shared by the CLI layer (confinementFor) and the OS layer (sandboxSharePathsFor) so
// they cannot disagree. A tool list with no write tools = read-only; anything else = full access. No tier checks:
// those are the callers'. The node's allowed_paths are already merged into the def (withNodeAllowedPaths).
function allowedPathsFor(def, onLog = () => {}) {
  const addDirs = [], readOnlyDirs = [];
  const paths = (def?.allowed_paths && typeof def.allowed_paths === 'object' && !Array.isArray(def.allowed_paths)) ? def.allowed_paths : {};
  for (const [rawPath, grant] of Object.entries(paths)) {
    const p = normalizeCwd(String(rawPath).trim());
    if (!p) continue;
    const tools = (grant && typeof grant === 'object' && !Array.isArray(grant) && Array.isArray(grant.allowed_tools)) ? grant.allowed_tools : null;
    if (tools && !tools.some((t) => WRITE_TOOLS.includes(t))) {
      readOnlyDirs.push(p);
    } else {
      if (tools) onLog(`brainpool: allowed_paths ${p} lists write tools — per-path tool granularity beyond read-only isn't native; granting full access`);
      addDirs.push(p);
    }
  }
  return { addDirs, readOnlyDirs };
}

// A sandboxed being gets no CLI root or path lists, only `osConfined`: the leased OS account's ACEs are the boundary,
// and `--add-dir` of the real room path would tell the being the operator's username and the conversation name. The
// walk still runs, for its one warning. Not sandboxed (non-win32) ⇒ the cwd root is the boundary.
// `osConfined` is explicit: buildClaudeArgs derives "confined" from it.
function confinementFor(def, cwd, onLog, sandboxed = false) {
  if (def?.dangerously_skip_permissions === true) return {};  // the unconfined tier
  if (!Array.isArray(def?.allowed_tools)) return {};  // after coercion this is always a list
  const { addDirs, readOnlyDirs } = allowedPathsFor(def, onLog);  // for the warning; the answer is the OS layer's
  if (sandboxed === true) return { osConfined: true };
  return {
    confineToDirs: [cwd],
    ...(addDirs.length ? { addDirs } : {}),
    ...(readOnlyDirs.length ? { readOnlyDirs } : {}),
  };
}

// The OS layer's view: every declared path, for the launcher to ACE on the leased account. Two lists because it
// grants Modify and ReadAndExecute: flattening them made read-only paths writable. No dangerously_skip_permissions or
// allowed_tools early return: for 'all'/'sandbox' tiers this is the only layer.
export function sandboxSharePathsFor(def) {
  const { addDirs, readOnlyDirs } = allowedPathsFor(def);  // no onLog: confinementFor already logged this turn
  return { writable: addDirs, readOnly: readOnlyDirs };
}

// A resolved config doc's `warm:` → { idleTtlMs, keep }. idle_ttl beats the class TTL: ms or "<qty><unit>"; 0 = evict
// at turn end; negative = never idle-evict; absent or unparseable → null (class TTL).
export function parseWarmBlock(doc) {
  const w = (doc && typeof doc === 'object' && doc.warm && typeof doc.warm === 'object' && !Array.isArray(doc.warm))
    ? doc.warm : {};
  const keep = w.keep === true;  // never idle- or LRU-evicted (keepsWarm)
  return { idleTtlMs: parseIdleTtl(w.idle_ttl), keep };
}

// One warm idle TTL value (a conversation's idle_ttl, a class's idle_ttl_by_class entry) → ms, or null.
export function parseIdleTtl(v) {
  if (v === undefined || v === null) return null;
  if (v === 0) return 0;  // 0 = evict at turn end (parseFrequency rejects it)
  if (typeof v === 'number' && v < 0) return v;  // negative = never evict
  return parseFrequency(v) ?? null;
}

// The shipped e_identity.md (config brains.identity overrides, or 'off'): the fallback feed for a personality with no
// identities/<name>/ folder.
async function defaultLoadManifest(getConfig) {
  const p = (getConfig() ?? {}).brains?.identity;
  if (p === 'off') return '';
  try {
    return await fsReadFile(p && p !== 'off' ? p : new URL('../../e_identity.md', import.meta.url), 'utf8');
  } catch { return ''; }
}

// The named agent's key, entry and `configuration` (a type name or an inline map); nulls when not declared.
function personaAgentConfigurationFrom(getConfig, being) {
  const a = ((getConfig?.() ?? {}).agents ?? {})[being];
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { key: null, agent: null, configuration: null };
  return { key: being, agent: a, configuration: a.configuration ?? null };
}

// personality: the agent entry's, else the def's (a def is shared, a personality is the being's). The 'egpt' default
// is applied by whoever uses the name. Shared by shapeDef (turns) and resolveDefaultBrainDef (/status).
const personalityFor = (agent, def) => agent?.personality ?? def?.personality ?? undefined;

// The persona's brain def, resolved fresh from config on every turn: its `configuration`, else the shipped 'egpt'
// type. Returned unshaped (/status prints its `name`), with the personality ladder overlaid.
export function resolveDefaultBrainDef({ getConfig = () => ({}), brains = null, convDir, brainType = 'ccode', being = null } = {}) {
  const { key, agent, configuration } = personaAgentConfigurationFrom(getConfig, being);
  const withPersonality = (def) => { const p = personalityFor(agent, def); return p === undefined ? def : { ...def, personality: p }; };
  if (configuration) {  // an inline map lands here too
    const def = brains?.resolve?.(configuration, { convDir, agent: key });
    if (def) return withPersonality(def);
  }
  return withPersonality(brains?.resolve?.('egpt', { convDir }) ?? { name: 'egpt', type: brainType });
}

// A resolved registry def → the brainpool's def shape; the agent entry may override the display name.
function shapeDef(name, def, agent = {}, brainType = 'ccode') {
  const type = String(def?.type ?? '').toLowerCase() === 'claude-code' ? 'ccode' : (def?.type ?? brainType);
  return {
    name: agent.name ?? def?.name ?? name,
    type,
    model: def?.model ?? null,
    effort: def?.effort ?? null,
    allowed_tools: def?.allowed_tools ?? DEFAULT_ALLOWED_TOOLS,
    allowed_paths: def?.allowed_paths ?? undefined,  // a confined agent's extra roots
    cwd: def?.cwd ?? undefined,
    system_prompt: def?.system_prompt ?? undefined,
    // The agent entry's personality outranks the type file's.
    personality: personalityFor(agent, def),
    dangerously_skip_permissions: def?.dangerously_skip_permissions === true,
    // A type's OWN top-level list (not 'all'/'*'), so it can narrow its access level's grant in turn().
    ...(def?.allowed_tools != null && def.allowed_tools !== 'all' && def.allowed_tools !== '*' ? { declares_tools: true } : {}),
    // Also set by two config.yaml tiers above this one (resolveConv); this is the bottom tier.
    verbose_thinking: verboseOf(def?.verbose_thinking),
  };
}

// config.yaml's top-level `allowed_paths:` is merged into every being's def here, so both consumers of the walk read
// one map. The def wins on the same path (compared as allowedPathsFor reads them). Nothing to add → def itself.
function withNodeAllowedPaths(def, config) {
  const pathMap = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  const node = pathMap(config?.allowed_paths);
  if (!node) return def;
  const own = pathMap(def?.allowed_paths) ?? {};
  const claimed = new Set(Object.keys(own).map((k) => normalizeCwd(String(k).trim())));
  const extra = Object.entries(node).filter(([k]) => !claimed.has(normalizeCwd(String(k).trim())));
  if (!extra.length) return def;
  return { ...def, allowed_paths: { ...own, ...Object.fromEntries(extra) } };
}

// The conversation's own allowed_paths (conversations.yaml agents.<being>, e.g. written by /fork) are applied last
// and win. Nothing to add → def itself.
function withConvAllowedPaths(def, convAllowedPaths) {
  const pathMap = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  const conv = pathMap(convAllowedPaths);
  if (!conv || !Object.keys(conv).length) return def;
  const own = pathMap(def?.allowed_paths) ?? {};
  return { ...def, allowed_paths: { ...own, ...conv } };
}

// config.yaml `sandbox_oauth_token`, else $EGPT_HOME/secrets/claude-oauth.token; '' when unset. NEVER LOG IT.
export function sandboxOauthTokenOf(config, home = EGPT_HOME) {
  return String(config?.sandbox_oauth_token ?? '').trim() || (readSecret(home, CLAUDE_OAUTH_TOKEN_FILE).token ?? '');
}

// config.yaml's `global_read_paths:`, a list of one-key maps `- <mount name>: <path>`: a standing read grant to the
// sandbox pool group (provision-sandbox-account.ps1) and a junction of that name in each pool profile. One reading
// for both the grant and the mount. An invalid entry is skipped with a log line, never thrown. A path needs a drive
// (junction target) and no quote (the launcher single-quotes it); `src`/`egpt` are taken.
const GLOBAL_READ_RESERVED = ['src', 'egpt'];
export function globalReadPathsOf(value, onLog = () => {}, platform = process.platform) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    onLog(`config.yaml global_read_paths is not a list (a YAML list of \`- <mount name>: <path>\` entries) - no read mounts`);
    return [];
  }
  const mounts = [];
  value.forEach((entry, i) => {
    const skip = (why) => onLog(`config.yaml global_read_paths entry ${i + 1} (${JSON.stringify(entry)}) skipped - ${why}`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== 1) return skip('each entry is ONE `<mount name>: <path>` pair');
    const [name, raw] = Object.entries(entry)[0];
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return skip('the mount name must be letters, digits, - or _');
    if (GLOBAL_READ_RESERVED.includes(name.toLowerCase())) return skip(`\`${name}\` is reserved - the built-in ${GLOBAL_READ_RESERVED.join(' and ')} mounts`);
    if (mounts.some((m) => m.name.toLowerCase() === name.toLowerCase())) return skip(`\`${name}\` is already listed above`);
    const path = typeof raw === 'string' ? normalizeCwd(raw.trim()) : '';
    if (platform !== 'win32' ? !path.startsWith('/') : !/^[A-Za-z]:[\\/]/.test(path)) return skip(platform !== 'win32' ? 'not an absolute path' : 'not an absolute path (<drive>:/... or /<drive>/...)');
    if (/['"]/.test(path)) return skip('a path with a quote in it cannot ride the launcher\'s scrub command');
    mounts.push({ name, path });
  });
  return mounts;
}

// The one agent-def resolver: agents.<being>.configuration (a type name or an inline map), resolved fresh, never
// frozen. No entry or an unresolvable one → a bare ccode def, which keeps the being runnable (it does not try the
// shipped egpt.yaml).
export function resolveBeingDef(being, convDir, { getConfig = () => ({}), brains = null, brainType = 'ccode', configuration = null, convAllowedPaths = null, onLog = () => {} } = {}) {
  // Node-wide allowed_paths are applied at BOTH returns.
  const config = getConfig() ?? {};
  const agent = (config.agents ?? {})[being];
  // `relay` is a word, so only a string can be it.
  const isRelay = typeof agent?.configuration === 'string' && agent.configuration.toLowerCase() === 'relay';
  if (agent && typeof agent === 'object' && !Array.isArray(agent) && !isRelay) {
    // The conversation's own `configuration:` (conversations.yaml) wins. That file is hand-edited and unchecked at
    // boot, so a bad value is logged every turn and the being runs on its config.yaml configuration.
    let def = null;
    if (configuration != null) {
      const own = agent.configuration;
      const instead = `running on config.yaml's configuration (${typeof own === 'string' ? own : (own ? 'an inline map' : 'none')}) instead`;
      try {
        def = brains?.resolve?.(configuration, { convDir, agent: being, source: 'conversations.yaml' }) ?? null;
        if (!def) onLog(`brainpool: agent '${being}' has an unusable \`configuration\` in conversations.yaml — '${configuration}' names no config/agents/${configuration}.yaml (${convDir}); ${instead}`);
      } catch (e) {
        onLog(`brainpool: ${e?.message ?? e} (${convDir}); ${instead}`);
      }
    }
    def ??= brains?.resolve?.(agent.configuration, { convDir, agent: being }) ?? null;
    if (def) return withConvAllowedPaths(withNodeAllowedPaths(shapeDef(being, def, agent, brainType), config), convAllowedPaths);
    // Named but no file → the bare def below.
  }
  return withConvAllowedPaths(withNodeAllowedPaths({
    name: (agent && typeof agent === 'object' ? agent.name : null) ?? being,
    type: brainType,
    model: null,
    effort: null,
    allowed_tools: DEFAULT_ALLOWED_TOOLS,
    // The agent's own personality survives the fallback: a typo in `configuration:` must not run the being as eGPT.
    personality: personalityFor(agent, null),
  }, config), convAllowedPaths);
}

// The frame a scoped turn's prompt carries: one thread hears several chats, so say which one this line came from and
// where the reply goes.
function withOrigin(ev) {
  const line = ev?.line ?? ev?.body ?? '';
  const name = (ev?.chatName != null && String(ev.chatName).trim()) ? String(ev.chatName).trim() : String(ev?.chatId ?? '?');
  return `THIS LINE ARRIVED IN "${name}" (${ev?.surface ?? '?'}) — one of the several chats that share this thread, not the conversation the thread is named for. Your reply to it is delivered THERE, to the people in that chat.\n${line}`;
}

// sandboxed = OS isolation (sandbox-logon-launcher.ps1), decided by four rungs, highest first. Unset at both tiers
// means true on win32 and false elsewhere (the isolation is Windows machinery). An explicit true resolves true on
// every platform; sandbox-cli-session.mjs refuses it off win32. access_level 'sandbox' forces true: it is all's
// capability only inside the box.
export function resolveSandboxed(args) {
  return resolveSandboxedRung(args).value;
}

// The same, also saying which rung decided (for the room's config.readonly.yaml).
export function resolveSandboxedRung({ accessLevel, conversationValue, agentDefaultValue, platform }) {
  if (accessLevel === 'sandbox') return { value: true, rung: 'level' };  // 1. the level forces the box
  // 'reader' forces it off: a boxed turn drops the CLI gate and mounts src/ and global_read_paths.
  if (isDeskOnly(accessLevel)) return { value: false, rung: 'level' };
  if (conversationValue != null) return { value: conversationValue, rung: 'conversation' };  // 2. this being in this conversation
  if (agentDefaultValue != null) return { value: agentDefaultValue, rung: 'agent' };  // 3. agents.<being>.conversation_defaults.sandboxed
  return { value: platform === 'win32', rung: 'platform' };  // 4. the platform default
}

// access_level 'sandbox' beside an explicit unboxed rung: that rung is dead config. boot.mjs makes it fatal for
// config.yaml; resolveConv logs it every turn for conversations.yaml.
export function isSandboxContradiction(accessLevel, sandboxedValue) {
  return accessLevel === 'sandbox' && sandboxedValue != null && !sandboxedValue;
}

export function createBrainPool({
  pool,                              // a createWarmPool instance ({ run, evict })
  getConfig = () => ({}),
  contacts,  // slug and rename self-heal
  loadState, writeState,            // conversations-state YAML IO (injected)
  brains = null,  // the brain registry (createBrains)
  brainType = 'ccode',  // fallback engine
  io = {},
  isOverflow = isContextOverflowError,
  isDeadSession = isDeadSessionError,
  readyConfig = async () => {},  // (convDir) => promise: that conversation's config read again now
  resolveConfig = () => ({}),  // (convDir) => its resolved config doc (config-resolver configFor)
  resolveScope = null,  // (being, surface, chatId) => {surface, chatId}|null, identity-scope.mjs; null = every conversation is its own scope
  loadFeed = readIdentityFeed,      // (personality, config, {publicOnly}) -> the persona's full feed (publicOnly: a reader's)
  labelOf = () => '',  // (being) => display name, stamped in the kickoff as {{agent_name}}; '' leaves the line out
  seedLayers = seedIdentityLayers,  // (room, personality, {io, overwrite, publicOnly}) -> copy the SHARED fed layers into <room>/directives
  writeCard = writeConfigCard,      // (room, being, block, {io, onLog}) -> <room>/directives/config.readonly.yaml when it changed
  loadAutoLayer = readAutoModeLayer, // () => the `mode: auto` operator-role layer
  loadManifest = null,  // () => e_identity.md fallback
  afterTurn = null,                 // ({key, klass, sessionId, model, cwd, folder, allowedTools, compaction, outbox, armIdentityRefresh, noticeCompacted, noticeWarn}) — the one post-turn hook (auto-compaction and room-outbox drain)
  loadPermission = loadPermissionLevel,  // (level) -> {dangerouslySkipPermissions, allowedTools}|null, from config/permissions/<level>.md; uncached
  // Read by the platform-aware `sandboxed` default.
  platform = process.platform,
  // The few recoveries the operator must hear about (a thread thrown away: overflow, dead resume), which are
  // otherwise invisible in the chat. boot sends them to the Self chat.
  onAlert = () => {},
  boxAsOf = null,  // (folder) => A's launch parameters, throws when A is no boxed conversation; null = box_as ignored
  onBoxAs = () => {},  // the audit line when a box launches as another conversation
  // (text, being, chatId|null) => Promise: one line in the log channel or a chat, from the being's mouth
  // (compaction notices).
  noticeTo = null,
  // being-link.mjs, the same instance the console limb verifies against; mints a boxed turn's secret.
  beingLink = null,
  recordTurn = recordAgentTurn,  // usage stats, one call per turn
  onLog = () => {},
} = {}) {
  // The other beings' live threads here, which the shared transcript must not roll out from under.
  async function liveThreadsBesides(being, scope) {
    let entry = null;
    try { entry = getContact(await loadState(), scope.surface, scope.chatId)?.entry; } catch { entry = null; }
    return new Set(Object.entries(entry?.agents ?? {}).filter(([b]) => b !== being).map(([, v]) => v?.threadId).filter(Boolean).map(String));
  }
  if (!pool || typeof pool.run !== 'function') throw new Error('createBrainPool: pool (createWarmPool) is required');
  if (typeof contacts?.resolve !== 'function') throw new Error('createBrainPool: contacts (createContacts) is required');
  if (typeof loadState !== 'function' || typeof writeState !== 'function') throw new Error('createBrainPool: loadState + writeState are required');
  const alert = (m) => { try { onAlert(m); } catch (e) { onLog(`brainpool: alert failed: ${e?.message ?? e}`); } };
  const mkdir = io.mkdir ?? fsMkdir;
  const _loadManifest = loadManifest ?? (() => defaultLoadManifest(getConfig));

  // The answering agent's name as a feed placeholder, so one identity card serves any node. {{agent_name}} is the
  // registry `name:`; blank drops its line. Handles are not fed: the router decides who wakes.
  const feedConfig = (being) => ({ ...(getConfig() ?? {}), agent_name: labelOf(being) });

  // Last warm key per conversation, so the turn timeout can evict exactly the wedged entry.
  const warnedNotice = new Set();
  const warnNoticeOnce = (m) => { if (!warnedNotice.has(m)) { warnedNotice.add(m); onLog(`brainpool: ${m}`); } };
  const lastKeyByConv = new Map();
  // "<being>|<scope surface>|<scope chat>" → one Set per running turn of the chats it answers: a warm session is
  // shared by scoped chats, and boot's send/msg gate reads this.
  const running = new Map();
  const runKey = (being, scope) => `${being}|${scope.surface}|${scope.chatId}`;
  const holdTurn = (being, scope, ev) => {
    const key = runKey(being, scope), turn = new Set([`${ev.surface}|${ev.chatId}`]);
    running.set(key, [...(running.get(key) ?? []), turn]);
    return () => { const rest = (running.get(key) ?? []).filter((t) => t !== turn); if (rest.length) running.set(key, rest); else running.delete(key); };
  };
  // the map read backwards
  const newestConvOf = (key) => [...lastKeyByConv].reverse().find(([, k]) => k === key)?.[0] ?? null;

  // Conversations whose thread already got the `mode: auto` layer (at kickoff, or once after a flip). In memory;
  // bounded.
  const autoDelivered = new Set();
  function markAuto(key) {
    autoDelivered.add(key);
    if (autoDelivered.size > 1000) autoDelivered.delete(autoDelivered.values().next().value);
  }

  // The conversation's warm idle TTL; null → class TTL.
  function readWarmTtl(convDir) {
    return parseWarmBlock(resolveConfig(convDir)).idleTtlMs;
  }

  // chatId → the conversation's per-being view. The shared resolver registers the contact and follows renames; the
  // warm key embeds the current slug. The identity scope is resolved first: the thread, warm key, folder and run
  // config follow it. A scope that fails to resolve falls back to the conversation itself (a half-resolved one
  // would put two processes on one session file).
  async function scopeAddr(being, ev) {
    if (!resolveScope) return { surface: ev.surface, chatId: ev.chatId, scoped: false };
    let s = null;
    try { s = await resolveScope(being, ev.surface, ev.chatId); }
    catch (e) { onLog(`brainpool: scope ${being} ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`); }
    // `pinned` rides on both returns: a being pinned to a room is pinned in that room too.
    if (!s || (s.surface === ev.surface && String(s.chatId) === String(ev.chatId))) {
      return { surface: ev.surface, chatId: ev.chatId, scoped: false, pinned: s?.pinned };
    }
    return { surface: s.surface, chatId: s.chatId, scoped: true, pinned: s.pinned };
  }

  async function resolveConv(ev, being) {
    const scope = await scopeAddr(being, ev);
    // The origin chat keeps its own registration, folder and transcript.
    const own = await contacts.resolve(ev.surface, ev.chatId, { chatName: ev.chatName });
    // The scope's slug, without the origin's chatName, or the room would be renamed after the last group to speak.
    const slug = scope.scoped ? await contacts.resolve(scope.surface, scope.chatId) : own;
    const state = slug ? await loadState() : null;
    const b = state ? getBeing(state, scope.surface, scope.chatId, being) : null;
    // `mode` alone stays with the ORIGIN chat, as gating.decide reads it; everything else follows the scope.
    const b0 = (state && scope.scoped) ? getBeing(state, ev.surface, ev.chatId, being) : b;
    const accessLevel = b?.accessLevel ?? getConfig()?.agents?.[being]?.conversation_defaults?.access_level ?? 'sandbox';
    // See resolveSandboxed. The contradiction is logged every turn for this hand-edited tier.
    const convSandboxed = b?.sandboxed ?? null;
    if (isSandboxContradiction(accessLevel, convSandboxed)) {
      onLog(`brainpool: ${being} access_level 'sandbox' FORCES the OS sandbox on — this conversation's sandboxed:${JSON.stringify(convSandboxed)} is dead config, not an override (conversations.yaml). Remove it, or set this conversation's access_level to 'all'/'regular' to run unboxed.`);
    }
    // Which rung and which tier decided, for config.readonly.yaml.
    const cd = getConfig()?.agents?.[being]?.conversation_defaults ?? {};
    if (isDeskOnly(accessLevel) && (convSandboxed ?? cd.sandboxed) === true) {
      onLog(`brainpool: ${being} access_level 'reader' runs unboxed, held to its own folder by the CLI — sandboxed: true is dead config here`);
    }
    const box = resolveSandboxedRung({ accessLevel, conversationValue: convSandboxed, agentDefaultValue: cd.sandboxed ?? null, platform });
    const tierOf = (conv, agent) => (conv != null ? 'conversation' : agent != null ? 'agent' : 'default');
    // allowed_users_inheritance: false makes a level's list final, as router.mayWake joins them.
    const convFinal = b?.allowedUsersInheritance === false, agentFinal = cd.allowed_users_inheritance === false;
    const joinedUsers = (convFinal ? [b?.allowedUsers] : [cd.allowed_users, b?.allowedUsers]).filter(Array.isArray);
    return {
      scope,
      slug,
      fork: state ? forkKeyOf(state, scope.surface, scope.chatId) : null,  // a /split fork in the parent's folder: its own log and warm key
      sessionId: b?.threadId ?? null,
      sources: {
        accessLevel: tierOf(b?.accessLevel, cd.access_level),
        allowedUsers: convFinal && b?.allowedUsers != null ? 'final' : b?.allowedUsers != null && cd.allowed_users != null ? (agentFinal ? 'joinedFinal' : 'joined') : agentFinal && cd.allowed_users != null ? 'agentFinal' : tierOf(b?.allowedUsers, cd.allowed_users),
        verboseThinking: tierOf(b0?.verboseThinking ?? b?.verboseThinking, cd.verbose_thinking),
        compaction: tierOf(b?.compaction, cd.compaction),
        outboxTo: tierOf(b?.outboxTo, cd.outbox_to),
      },
      // `/agents refresh <handle>` armed an identity re-feed (an explicit null identityInjectedAt).
      identityRefreshArmed: b?.identityRefreshArmed === true,
      // Hash of the identity feed this thread last received; null = unrecorded.
      identityFeedHash: b?.identityFeedHash ?? null,
      // The welcome armed with a compaction re-feed; null otherwise.
      compactionWelcome: b?.compactionWelcome ?? null,
      // Read raw: auto is an explicit per-conversation opt-in to the kickoff layer.
      mode: b0?.mode ?? null,
      // Conversation override, else agents.<being>.conversation_defaults.access_level, else 'sandbox'. 'sandbox' as
      // the default matters: rung 1 of resolveSandboxed reads the level, so a stale `sandboxed: false` cannot undo it.
      // It joins the scope (a group invited into a room runs at the room's level); allowed_users gates who may wake it.
      accessLevel,
      // The agent's and the conversation's lists joined, as router.mjs mayWake reads them; null = only the owners.
      allowedUsers: joinedUsers.length ? joinedUsers.flat() : null,
      sandboxed: box.value,
      sandboxedRung: box.rung,
      // conversations.yaml, else conversation_defaults, else null (not false): the type file's verbose_thinking is the
      // third tier, applied in turn(). The ORIGIN chat speaks first, as it is what that chat watches.
      verboseThinking: b0?.verboseThinking ?? b?.verboseThinking ?? getConfig()?.agents?.[being]?.conversation_defaults?.verbose_thinking ?? null,
      // Two tiers only (a property of a conversation, not of an agent type). `??` so an explicit 'none' stops the walk.
      allowNewInput: normalizeAllowNewInput(
        b?.allowNewInput ?? getConfig()?.agents?.[being]?.conversation_defaults?.allow_new_input ?? DEFAULT_ALLOW_NEW_INPUT,
        being, onLog,
      ),
      // Compaction override: the conversation's block beats conversation_defaults; it replaces, never merges.
      compaction: compactionOverrideOf(b, getConfig(), being),
      // The same for the chat this turn came from: a pinned being states `notice` per group.
      originCompaction: compactionOverrideOf(b0, getConfig(), being),
      // Which approved target this room's outbox/ drains to. A KEY into config.yaml's `outbox_targets:`, never a path,
      // so whoever can write the conversation record can only select a granted folder. null = off.
      outboxTarget: resolveOutboxTarget(b, being, getConfig()),
      // This conversation's own configuration, raw; resolveBeingDef falls back and validates.
      configuration: b?.configuration ?? null,
      // Merged over the def's paths (withConvAllowedPaths).
      allowedPaths: b?.allowedPaths ?? null,
  // the conversation folder whose identity this being's box takes on (box-as.mjs)
      boxAs: b?.boxAs ?? null,
      // sandbox_pin: the pin's key (as the releaser reads it) and its standing paths; null = not pinned here.
      sandboxPin: isSandboxPin(b?.sandboxPin) ? { key: sandboxPinKeyOf(being, b.surface, b.jid), paths: b.sandboxPin } : null,
    };
  }

  const api = {
    /** @returns {Promise<{ text: string, sessionId: string|null, being: string }>} */
    async turn(being, ev, onPartial = () => {}, meter = {}) {
      // `scope` is where this being's instance lives (the room, for a chat invited into one): thread, warm key, folder,
      // run config, transcript roll and stats derive from it. The message's line and reply stay with `ev`.
      const { scope, slug, fork, sessionId, identityRefreshArmed, identityFeedHash, compactionWelcome, mode, accessLevel, allowedUsers, sandboxed, sandboxedRung, verboseThinking, compaction: compactionOver, originCompaction, outboxTarget, configuration, allowedPaths, sandboxPin: pin, boxAs: boxAsRaw, sources } = await resolveConv(ev, being);
      meter.scope = scope;
      meter.release = holdTurn(being, scope, ev);
      if (!slug) throw new Error(`brainpool: no slug for ${scope.surface}/${scope.chatId}`);

      // A heartbeat a being wrote (ev.beingWritten, from <entity>/heartbeats/, a folder a sandboxed being can write)
      // has no sender for allowed_users to check: it never wakes an 'all' being, and must resolve BOXED, or a
      // pool account's file would run as the operator.
      if (ev?.beingWritten) {
        const refused = 'a heartbeat a being wrote (<entity>/heartbeats/) may not wake it';
        if (accessLevel === 'all') throw new Error(`brainpool: ${being} has access_level 'all' — ${refused}; declare the beat in config/rooms.yaml`);
        if (sandboxed !== true) throw new Error(`brainpool: ${being} would run UNBOXED here (sandboxed: ${JSON.stringify(sandboxed)}, from the ${sandboxedRung} rung) — ${refused}: a heartbeat of a sandboxed being must also run sandboxed; declare the beat in config/rooms.yaml`);
      }

      const convDir = slugDir(scope.surface, slug);
      // mode:auto gets the operator-role layer at kickoff.
      const wantAuto = mode === 'auto';
      const autoKey = (tid) => `${scope.surface}:${scope.chatId}:${tid}`;
      // fresh: this turn starts a new thread.
      const fresh = !sessionId;
      // `/agents refresh` armed: the thread is resumed, and the feed rides this turn as its kickoff wrap. Never
      // while `fresh`, which feeds it anyway.
      let identityRefresh = !fresh && identityRefreshArmed;
      // Resolved fresh every turn, so a config edit reaches every conversation. ev.configurationOverride: a scheduled
      // turn naming its own. dangerously_skip_permissions skips coercion.
      const rawDef = resolveBeingDef(being, convDir, { getConfig, brains, brainType, configuration: ev?.configurationOverride ?? configuration, convAllowedPaths: allowedPaths, onLog });
      let def = rawDef.dangerously_skip_permissions === true ? rawDef : coerceAllowedTools(rawDef);  // 'all' → explicit list
      // A ccode run always carries a concrete model and effort, never the login default; other engines keep theirs.
      const ccode = (def.type ?? brainType) === 'ccode';
      if (ccode && (def.model == null || def.effort == null)) onLog(`type ${def.name} omits model/effort — using deterministic fallback`);
      const runModel = ccode ? (def.model ?? DETERMINISTIC_MODEL) : def.model;
      const runEffort = ccode ? (def.effort ?? DETERMINISTIC_EFFORT) : def.effort;
      // transcript.md is one file shared by every resident being. Roll it for a fresh thread, unless it names another
      // being's live thread. Never throws.
      if (fresh) await rollTranscript(scope.surface, slug, { io, keep: await liveThreadsBesides(being, scope), key: fork });
      meter.model = runModel ?? null;
      // Access level override, read fresh from config/permissions/<level>.md, before confinement is built. A ccode type
      // with its own list only NARROWS the level's (level ∩ type, sent as --tools); a scoped `Tool(args)` entry is
      // admitted by its base `Tool`.
      let narrowedTools = null;
      const toolBase = (t) => String(t).replace(/\(.*$/s, '').trim();
      if (isAccessLevel(accessLevel)) {
        const perm = loadPermission(accessLevel);
        if (perm) {
          if (def.declares_tools === true && (def.type ?? brainType) === 'ccode') {
            const own = Array.isArray(def.allowed_tools) ? def.allowed_tools : String(def.allowed_tools).split(/[\s,]+/).filter(Boolean);
            const granted = new Set(perm.allowedTools.map((t) => toolBase(t).toLowerCase()));
            narrowedTools = own.filter((t) => granted.has(toolBase(t).toLowerCase()));
          }
          // A listed `sandbox` being drops the level's bypass flag, or the CLI would not enforce its list.
          const listedInBox = narrowedTools != null && accessLevel === 'sandbox';
          def = { ...def, dangerously_skip_permissions: perm.dangerouslySkipPermissions && !listedInBox, allowed_tools: narrowedTools ?? perm.allowedTools };
        } else if (isDeskOnly(accessLevel)) {
          throw new Error(`brainpool: ${being} is access_level 'reader' but config/permissions/reader.md is missing or unparseable — refusing the turn`);
        }
      }
      // 'reader': its own folder only.
      const desk = isDeskOnly(accessLevel);
      if (desk) def = { ...def, allowed_paths: undefined, cwd: undefined };
      const engine = def.type ?? brainType;
      if (desk && engine !== 'ccode') throw new Error(`brainpool: ${being} is access_level 'reader' on engine '${engine}' — only ccode can hold it to its tools (--tools); refusing the turn`);
      // The identity feed's selector; personalityFor has already run.
      const personality = def.personality ?? 'egpt';
      // The being works in the conversation folder unless the def pins a cwd. warm-cli throws on a missing one.
      const cwd = def.cwd ?? convDir;
      await mkdir(cwd, { recursive: true });
      // Copy the shared layers into the conversation's own folder for consult (overwritten on a fresh thread). Every
      // turn, so old conversations get them. Into convDir, never a pinned cwd. Never throws.
      await seedLayers(Room.forChat(scope.surface, slug), personality, { io, overwrite: fresh, publicOnly: desk });
      // The being's block in directives/config.readonly.yaml, written before the spawn so a first turn finds it. None
      // for a 'reader': it names the node and allowed_users.
      const verboseMode = verboseOf(verboseThinking ?? def.verbose_thinking);
      const verbose = verboseMode !== false;
      if (!desk) await writeCard(Room.forChat(scope.surface, slug), being, renderConfigBlock({
        being, config: getConfig() ?? {}, scoped: scope.scoped, configuration, def, engine,
        model: runModel, effort: runEffort, accessLevel, sandboxed, sandboxedRung,
        mode: resolveMode({ mode }, being, getConfig() ?? {}),
        verboseThinking: verboseMode,
        verboseSource: verboseThinking != null ? sources.verboseThinking : (def.verbose_thinking != null ? 'type' : 'default'),
        allowedUsers, compaction: compactionOver, sources, outboxTarget, threadId: sessionId,
      }), { io, onLog });

      const key = `${being}:${engine}:${scope.surface}:${slug}${fork ? `:${fork}` : ''}`;
      lastKeyByConv.set(`${being}:${ev.surface}:${ev.chatId}`, key);
      // ...and under the scope's address too, so evict()/steer() (which resolve no scope) work from either.
      if (scope.scoped) lastKeyByConv.set(`${being}:${scope.surface}:${scope.chatId}`, key);
      // The arrival address moves to the end, newest last: convOfKey reads the map backwards.
      lastKeyByConv.delete(`${being}:${ev.surface}:${ev.chatId}`);
      lastKeyByConv.set(`${being}:${ev.surface}:${ev.chatId}`, key);
      // Only the def's own system_prompt; who an agent is comes from its identity feed.
      const appendSystemPrompt = def.system_prompt;
      // The subscription token goes to boxed turns only: a pool account has no credential of its own. NEVER LOG IT
      // (it lands in baseOpts, not in the logged claude argv).
      const sandboxOauthToken = sandboxed === true ? sandboxOauthTokenOf(getConfig()) : '';
      // allowed_paths as OS grants (boxed only), two lists for the two ACE classes.
      const { writable: sandboxSharePaths, readOnly: sandboxSharePathsReadOnly } =
        sandboxed === true ? sandboxSharePathsFor(def) : { writable: [], readOnly: [] };
      // global_read_paths, boxed only (they are junctions in a pool profile).
      const sandboxReadMounts = sandboxed === true ? globalReadPathsOf(getConfig()?.global_read_paths, onLog) : [];
      const cfgNow = getConfig();
      const backgroundAgentEnv = ccode ? backgroundAgentEnvOf(cfgNow?.background_agents, cfgNow?.agents?.[being]?.background_agents, onLog) : [];
      // sandbox_pin: its own pool account here, and its standing paths.
      const sandboxPin = sandboxed === true && pin ? { key: pin.key, ...sandboxSharePathsFor({ allowed_paths: pin.paths }) } : null;
      // box_as: the box takes conversation A's identity (uid, folder, grants) for its session; A's grants JOIN its own.
      // Always stated on a boxed turn ('' = none), so removing it reopens the warm session.
      const boxAs = sandboxed === true && boxAsOf ? await resolveBoxAs({ value: boxAsRaw, selfFolder: convDir, targetOf: boxAsOf, platform, onLog }) : null;
      if (boxAsRaw != null && sandboxed !== true) onLog(`box_as: ignored - ${being} does not run boxed here`);
      const allWritable = boxAs ? [...new Set([...sandboxSharePaths, ...boxAs.writable])] : sandboxSharePaths;
      const allReadOnly = (boxAs ? [...new Set([...sandboxSharePathsReadOnly, ...boxAs.readOnly])] : sandboxSharePathsReadOnly).filter((p) => !allWritable.includes(p));
      const boxAsLine = boxAs ? boxAsAudit({ being, surface: ev.surface, chatId: ev.chatId, folder: boxAs.folder }) : null;
  // the tools that exist (--tools)
      const toolsOnly = narrowedTools ?? (desk ? def.allowed_tools : null);
      const baseOpts = {
        engine,
        cwd,
        allowedTools: def.allowed_tools ?? DEFAULT_ALLOWED_TOOLS,
        ...(toolsOnly ? { tools: [...new Set(toolsOnly.map(toolBase))] } : {}),
        // MCP off for every being. Stated, so a live session spawned without it reopens by resume.
        strictMcpConfig: true,
        ...(runModel ? { model: runModel } : {}),
        ...(runEffort ? { effort: runEffort } : {}),
        ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
        // The conversation's own thread; never a shared default session, which would cross-wire chats.
        sessionId: sessionId ?? null,
        // `sandboxed` decides which confinement: the OS box, or the CLI's cwd root.
        ...confinementFor(def, cwd, onLog, sandboxed === true),
        // Explicit, not inferred. True only from the type file (conversation-local layers cannot set it) or from the
        // access level: never attacker-writable.
        dangerouslySkipPermissions: def.dangerously_skip_permissions === true,
        // per-conversation ?? conversation_defaults ?? type file ?? false.
        verboseThinking: verboseMode,
        // boot's makeSession picks createSandboxCliSession on it.
        sandboxed: sandboxed === true,
        ...(sandboxOauthToken ? { sandboxOauthToken } : {}),
        // The launcher's -SharePath / -SharePathReadOnly.
        ...(allWritable.length ? { sandboxSharePaths: allWritable } : {}),
        ...(allReadOnly.length ? { sandboxSharePathsReadOnly: allReadOnly } : {}),
        ...(sandboxed === true && platform === 'linux' ? { sandboxAs: boxAs?.folder ?? '' } : {}),
        ...(boxAsLine ? { onBoxAs: () => { onLog(boxAsLine); try { onBoxAs(boxAsLine); } catch (e) { onLog(`brainpool: box_as audit failed: ${e?.message ?? e}`); } } } : {}),
        // The launcher's -ReadMounts.
        ...(sandboxReadMounts.length ? { sandboxReadMounts } : {}),
        ...(sandboxPin ? { sandboxPin } : {}),
        // Sub-agent model/effort env; applies when a process spawns.
        ...(backgroundAgentEnv.length ? { backgroundAgentEnv } : {}),
        // The being link: a per-session credential for this being in this room, so it can ask the spine for its chat's
        // browser (`boxed`: CDP filtered). A 'reader' gets none.
        ...(beingLink && !desk ? { beingLink: beingLink.forBeing({ being, surface: scope.surface, slug, boxed: sandboxed === true }) } : {}),
      };

      // The identity kickoff prefixes a fresh thread's first turn (and the reset retry's). A scoped turn's line says
      // where it came from.
      let line = scope.scoped ? withOrigin(ev) : (ev.line ?? ev.body);
      // Loaded once per turn. A resumed thread is re-fed when the feed's hash differs from the one it last received
      // (stamped only after a turn that succeeded); no recorded hash = left alone.
      let feedMemo = null, fedHash = null;
      const identityFeed = async () => {
        if (feedMemo != null) return feedMemo;
        let feed = (await loadFeed(personality, feedConfig(being), { publicOnly: desk })) || '';
        if (!feed.trim()) feed = (await _loadManifest()) || '';
        return (feedMemo = feed);
      };
      const hashOf = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
      if (!fresh && !identityRefresh && identityFeedHash) identityRefresh = hashOf(await identityFeed()) !== identityFeedHash;
      const wrapFresh = async () => {
        let feed = await identityFeed();
        fedHash = hashOf(feed);
        // mode:auto appends the operator-role layer.
        if (wantAuto) {
          const auto = (await loadAutoLayer()) || '';
          if (auto.trim()) feed = `${feed.trim() ? `${feed.trim()}\n\n` : ''}${auto.trim()}`;
        }
        // The compaction welcome follows the identity, on a compaction-armed refresh only.
        const welcome = (identityRefresh && typeof compactionWelcome === 'string' && compactionWelcome.trim()) ? compactionWelcome.trim() : '';
        const preamble = [feed.trim(), welcome].filter(Boolean).join('\n\n');
        if (!preamble) return line;  // no identity and no welcome → raw line
        return `${preamble}\n\n---\n\nLive message from the chat (envelope \`Sender@[Chat or group name] (HH:MM): body\`):\n${line}`;
      };
      // A resumed thread that flipped to auto gets the layer ONCE, as a preamble.
      const wrapAutoResume = async () => {
        const auto = (await loadAutoLayer()) || '';
        if (!auto.trim()) return line;
        return `${auto.trim()}\n\n---\n\n${line}`;
      };
      // First message: the feed on a fresh thread or a refresh (same session), the auto preamble once after a flip,
      // else the plain line.
      let firstMsg;
      if (!sessionId || identityRefresh) {
        firstMsg = await wrapFresh();
      } else if (wantAuto && !autoDelivered.has(autoKey(sessionId))) {
        firstMsg = await wrapAutoResume();
        markAuto(autoKey(sessionId));
      } else {
        firstMsg = line;
      }

      // The conversation's warm idle_ttl, re-stamped on the warm entry every run (compaction's own pool.run omits it,
      // keeping it).
      await readyConfig(convDir);
      const idleTtlMs = readWarmTtl(convDir);
      const klass = scope.surface === 'http' ? 'chatbox' : 'conversation';  // the chatbox limb: its own warm class, evicted first
      const run = (msg, opts) => pool.run(key, msg, onPartial, { brainOptions: opts, klass, idleTtlMs });

      let r, overflow = false, deadSession = false;
      try { r = await run(firstMsg, baseOpts); }
      catch (e) { if (isOverflow(e?.message)) overflow = true; else if (isDeadSession(e?.message)) deadSession = true; else throw e; }
      // Overflow can also arrive as the result text.
      if (!overflow && isOverflow(typeof r === 'string' ? r : r?.text)) overflow = true;
      // A dead resume target (the CLI no longer has the session): same recovery, reset and retry once fresh.
      if (!overflow && !deadSession && isDeadSession(typeof r === 'string' ? r : r?.text)) deadSession = true;
      if (overflow) {
        onLog(`brainpool: context overflow on ${key} — reset + retry once fresh`);
        alert(`⚠️ ${labelOf(being) || being} overflowed its context in ${slug} — thread reset, it is answering from a blank one. History is in ${historyFile(fork)}.`);
        pool.evict?.(key);
        r = await run(await wrapFresh(), { ...baseOpts, sessionId: null });
      } else if (deadSession) {
        onLog(`brainpool: dead session ${sessionId} for ${key} — retrying fresh`);
        alert(`⚠️ ${labelOf(being) || being} lost its thread in ${slug} — the resume target ${sessionId} is gone, so it is answering from a blank one. History is in ${historyFile(fork)}.`);
        pool.evict?.(key);
        r = await run(await wrapFresh(), { ...baseOpts, sessionId: null });
      }

      const text = typeof r === 'string' ? r : (r?.text ?? '');
      const newSession = (r && typeof r === 'object' && r.sessionId) || null;
      if (r && typeof r === 'object') Object.assign(meter, { usage: r.usage ?? null, bgStarted: r.bgStarted ?? 0 }, r.model ? { model: r.model } : {});
      // Persist a new session, per being.
      if (wantAuto && newSession) markAuto(autoKey(newSession));
      if (newSession && newSession !== sessionId) {
        const nowIso = nowIsoString();
        await mutateState(writeState, async () => {
          await writeState(recordThread(await loadState(), scope.surface, scope.chatId, newSession, nowIso, being, fedHash ? { identityFeedHash: fedHash } : {}));
        });
        // The transcript now names its thread (a turn that throws leaves it unstamped, and the roll skips it).
        await stampThreadId(scope.surface, slug, newSession, { io, key: fork });
        // Thread history in state/stats, keyed by the SCOPE's chatId. Never fatal.
        try { await appendThreadStat(scope.surface, scope.chatId, { id: newSession, created: nowIso, identity_injected: nowIso }, { io }); } catch { /* non-fatal */ }
      } else if (identityRefresh) {
        // The feed went into the same thread: stamp identityInjectedAt, only on a turn that got here, and consume the
        // compaction welcome.
        await mutateState(writeState, async () => {
          await writeState(patchBeing(await loadState(), scope.surface, scope.chatId, being, {
            identityInjectedAt: nowIsoString(),
            ...(fedHash ? { identityFeedHash: fedHash } : {}),
            ...(compactionWelcome != null ? { compactionWelcome: null } : {}),
          }));
        });
      }
      // A native /compact can summarise the identity away, so a successful compact re-arms the feed the way
      // `/agents refresh` does (identityInjectedAt: null). Handed to compaction.mjs, which knows whether it succeeded.
      // Only this path writes `compactionWelcome`, which gates the welcome.
      const armIdentityRefresh = async (welcome = null) => {
        const w = (typeof welcome === 'string' && welcome.trim()) ? welcome : null;
        await mutateState(writeState, async () => {
          await writeState(patchBeing(await loadState(), scope.surface, scope.chatId, being, {
            identityInjectedAt: null,
            ...(w ? { compactionWelcome: w } : {}),
          }));
        });
      };
      // The post-turn hook (auto-compaction and outbox drain), fire-and-forget. `outbox` carries the room (scope) and
      // the chat replied to; a target whose key named nothing still rides, so the typo is reported.
      const outbox = outboxTarget ? { target: outboxTarget, surface: scope.surface, slug, being, chatId: ev.chatId } : null;
      // Compaction notices go to the log channel (to the chat only with compaction.notice `chat`), so they name the
      // conversation.
      const noticeAt = () => (noticeWhere([originCompaction, compactionOver], getConfig(), warnNoticeOnce) === 'chat' ? ev.chatId : null);
      // A scoped thread serves several chats: each one set to `notice: chat` gets the line too.
      const say = async (line) => {
        if (!scope.scoped) return noticeTo(line, being, noticeAt());
        const state = await loadState();
        const asked = recentContacts(state, { limit: Infinity }).filter((r) => !MSG_SKIP_SURFACES.includes(r.surface) && !(r.surface === scope.surface && r.jid === scope.chatId) && answersIn(r.entry, being)
          && !getBeing(state, r.surface, r.jid, being).metasplit
          && noticeWhere([compactionOverrideOf(getBeing(state, r.surface, r.jid, being), null, being)], null) === 'chat').map((r) => r.jid);
        const chats = [...new Set([noticeAt(), ...asked].filter(Boolean))];
        const sent = await Promise.all([null, ...chats].map((chatId) => noticeTo(line, being, chatId)));
        return sent.some(Boolean);
      };
      const noticeCompacted = typeof noticeTo === 'function'
        ? ({ tokens } = {}) => {
          const line = compactedNotice({
            node: getConfig()?.node_name ?? null,
            label: labelOf(being) || being,
            chat: scope.scoped ? slug : (ev.chatName || slug),
            tokens,
            config: getConfig(),
            transcript: historyFile(fork),
          });
          return line ? say(line) : false;  // blank in system_messages: not posted
        }
        : null;
      // The pre-compaction warning: the primary notice.
      const noticeWarn = typeof noticeTo === 'function'
        ? ({ text } = {}) => {
          const line = warnNotice({
            node: getConfig()?.node_name ?? null,
            label: labelOf(being) || being,
            chat: scope.scoped ? slug : (ev.chatName || slug),
            text,
            config: getConfig(),
          });
          return line ? say(line) : false;
        }
        : null;
      try { afterTurn?.({ key, klass, sessionId: newSession ?? sessionId ?? null, model: def.model, cwd, folder: convDir, allowedTools: baseOpts.allowedTools, compaction: compactionOver, outbox, armIdentityRefresh, noticeCompacted, noticeWarn, chat: scope.scoped ? slug : (ev.chatName || slug) }); } catch { /* non-fatal */ }
      // `verbose` rides out so the spine can gate the limb-only commandMark (sender.mjs).
      return { text, sessionId: newSession ?? sessionId ?? null, being, verbose, ...(r?.failed ? { failed: true, failReason: r.failReason ?? null } : {}) };
    },

    // Where this being's instance lives, for the spine's turn FIFO: an address, never a key. `pinned` tells a
    // node-wide pin from a membership scope (only the pin suppresses the cycle prepend). Read per call.
    async scopeOf(being, ev) {
      const s = await scopeAddr(being, ev ?? {});
      return { surface: s.surface, chatId: s.chatId, pinned: s.pinned };
    },

    // Evicts the warm entry of this being+conversation (the turn timeout), by its last key.
    evict(being, ev) {
      const k = lastKeyByConv.get(`${being}:${ev?.surface}:${ev?.chatId}`);
      if (k) return pool.evict?.(k);
    },

    // A key adopted from the daemon after a restart, so it is found before its next turn.
    adoptKey(key, conv) {
      const c = `${conv?.being}:${conv?.surface}:${conv?.chatId}`;
      if (conv?.being && conv?.surface && conv?.chatId && !lastKeyByConv.has(c)) lastKeyByConv.set(c, key);
    },

    // The being + conversation a warm key last ran for: where a finished background task is woken.
    convOfKey(key) {
      const conv = newestConvOf(key);
      if (!conv) return null;
      const [being, surface, ...chat] = conv.split(':');
      return { being, surface, chatId: chat.join(':') };
    },

    // warm.keep for the conversation a warm key is for, asked live by the pool's idle and LRU checks.
    keepsWarm(key) {
      const [, , surface, slug] = String(key).split(':');   // a fork's key adds :<fork>
      return parseWarmBlock(resolveConfig(slugDir(surface, slug))).keep;
    },

    // /agents compact|stop. null when it never ran here.
    warmKey(being, ev) {
      return lastKeyByConv.get(`${being}:${ev?.surface}:${ev?.chatId}`) ?? null;
    },
    // Stop the turn in flight; the thread, its record and the queue are untouched.
    async stop(being, ev) {
      const k = lastKeyByConv.get(`${being}:${ev?.surface}:${ev?.chatId}`);
      if (!k) return { stopped: false };
      return (await pool.interrupt?.(k)) ?? { stopped: false };
    },

    // The spine compares who triggered the streaming turn; config resolution stays here. Read per call.
    async allowNewInput(being, ev) {
      return (await resolveConv(ev, being)).allowNewInput;
    },

    // Asked by the spine's loop guard: an 'all' being is beyond it.
    async accessLevel(being, ev) {
      return (await resolveConv(ev, being)).accessLevel;
    },

    // With its rung; boot asks before running a command heartbeat a being wrote, which runs boxed or not at all.
    async sandboxed(being, ev) {
      const { sandboxed: value, sandboxedRung: rung } = await resolveConv(ev, being);
      return { value, rung };
    },

    // Hands this message to the turn already streaming. false = nothing happened, queue it; else the pool's { ack },
    // which says later whether the MODEL took the line. Never goes through turn(): a first turn has no recorded
    // sessionId yet, so that would post the identity feed mid-turn and roll the live transcript.
    async steer(being, ev) {
      const k = lastKeyByConv.get(`${being}:${ev?.surface}:${ev?.chatId}`);
      if (!k) { onLog(`brainpool: steer FAILED ${being} ${ev?.surface}/${ev?.chatId} — no warm key was ever recorded for this conversation`); return false; }
      return (await pool.steer?.(k, ev?.line ?? ev?.body ?? '')) ?? false;
    },
    // The chats the running turns of this being at this scope answer; [] when none is known.
    runningChats(being, scope) {
      return (running.get(runKey(being, scope)) ?? []).flatMap((t) => [...t]).map((c) => { const i = c.indexOf('|'); return { surface: c.slice(0, i), chatId: c.slice(i + 1) }; });
    },
  };

  // Usage stats around every turn, answered or thrown (afterTurn fires on success only). Never breaks a turn.
  const turnOnce = api.turn;
  api.turn = async (being, ev, onPartial = () => {}) => {
    const t0 = Date.now();
    const meter = {};
    let error = false;
    try { return await turnOnce(being, ev, onPartial, meter); }
    catch (e) { error = !e?.interrupted; throw e; }
    finally {
      meter.release?.();
      try {
        const scope = meter.scope ?? ev ?? {};
        Promise.resolve(recordTurn(scope.surface, scope.chatId, being, {
          at: nowIsoString(), ms: Date.now() - t0, error, name: labelOf(being) || undefined,
          usage: meter.usage ?? null, model: meter.model ?? null, bgStarted: meter.bgStarted ?? 0, user: turnUser(ev),
        }, { io })).catch(() => {});
      } catch { /* stats never break a turn */ }
    }
  };
  return api;
}
