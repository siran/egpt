// router.mjs — resolve an InboundEvent to the beings that should answer. There is no default being.
//
// The `agents:` config block is the registry. Targets are every agent the message addressed by wake
// token (`addressed`), in text order, then every local being whose mode in this chat is on/auto,
// named or not; each being once. A local agent routes as a being; a relay agent routes to a mesh
// target through its relay_channel, the only way off this machine (`@don.do` finds relay agent
// `don`: the token match stops at the dot).
//
// resolve() returns { being, mesh?, mention, targets, receives, refused? }: the first target is
// mirrored at the top level, each target carries its own mention flags, and `refused` holds the
// addressed beings that allowed_users alone turned away.
import { agentPaths } from '../mesh/relay.mjs';
import { mentionHits } from '../auto-mode.mjs';
// The voice-note marker, taken off before the spoken-wake scan so "start" means the transcript's.
import { VOICE_MARK } from '../incoming-media.mjs';
import { editNewText } from '../dispatch-line.mjs';
import { BEING_STAMP } from '../bridges/persona-wrap.mjs';
import { stripInvisible } from '../invisible.mjs';
import { isHumanTurn } from '../stop-guard.mjs';
import { getBeing, getContact, allowedUsersPermits, defaultBeingOf } from '../conversations-state.mjs';
import { surfaceOf, SHELL_SURFACE } from './identity.mjs';
import { fromOtherNode } from './node-names.mjs';
import { resolveMode } from './gating.mjs';
import { scopePinOf } from './identity-scope.mjs';
import { isGuestId, GUEST_PREFIX } from '../bridges/app-devices.mjs';

// A local being: not a relay, not a `_` comment key.
export const isLocalAgent = (k, a) => !k.startsWith('_') && !!a && typeof a === 'object' && !Array.isArray(a)
  && !a.relay_channel && !Array.isArray(a.paths) && String(a.configuration ?? '').toLowerCase() !== 'relay';

// A local (non-relay) agent's map key, matched case-insensitively; null when there is none.
function localAgentKey(agents, name) {
  const want = String(name ?? '').trim().toLowerCase();
  if (!want) return null;
  const hit = Object.entries(agents ?? {}).find(([k, a]) => k.toLowerCase() === want && isLocalAgent(k, a));
  return hit ? hit[0] : null;
}

// Is this sender on any allowed_users list? "*" names nobody.
export function isKnownSender(senderId, config = {}) {
  const lists = [
    config.conversation_defaults?.allowed_users,
    ...Object.values(config.networks ?? {}).map((n) => n?.allowed_users),
    ...Object.values(config.agents ?? {}).map((a) => a?.conversation_defaults?.allowed_users),
  ].filter(Array.isArray).flat().filter((u) => u !== '*');
  return allowedUsersPermits(lists, senderId);
}

// Who may wake a being: allowed_users lists join by inheritance. The Operator (the root
// conversation_defaults list) is always allowed; lists below only add people. The node's lists on a
// surface keep the surface's own first, so an owner's [0] is that surface's id.
function nodeListsOf(config = {}, surface) {
  const block = surfaceBlockOf(config, surface);
  return [block.allowed_users, config?.conversation_defaults?.allowed_users].filter(Array.isArray).flat();
}
// networks.<surface>, else a top-level <surface>: block, else {}.
function surfaceBlockOf(config, surface) {
  const s = String(surface ?? '').toLowerCase();
  const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  return isMap(config?.networks?.[s]) ? config.networks[s] : isMap(config?.[s]) ? config[s] : {};
}

// The node's admin chats on a surface: they accept commands, and the first gets boot's lifecycle
// lines. admin_chat_ids, else `chat_ids`, else `chat_id`.
export function adminChatIdsOf(config = {}, surface) {
  const block = surfaceBlockOf(config, surface);
  if (Array.isArray(block.admin_chat_ids)) return block.admin_chat_ids;
  if (Array.isArray(block.chat_ids)) return block.chat_ids;
  return block.chat_id != null ? [block.chat_id] : [];
}

// The node's owners on a surface (who may command it). "*" opens beings, it does not make owners.
export function ownersOf(config = {}, surface) {
  return nodeListsOf(config, surface).filter((u) => u !== '*');
}

// A being's line is never a person's: every being posts through the operator's account (or the one
// Telegram bot), so neither its id nor its flags admit it; only '*' does.
const fromBeing = (ev) => ev?.fromBeing != null;

// An owner or console flag speaks for a person only on a human line. The backlog clause of
// isHumanTurn is about age, not authorship, so it is switched off.
const personLine = (ev) => isHumanTurn({ ...ev, backlog: false });

// An app-limb guest: sender id guest:<key>.
const fromGuest = (ev) => isGuestId(ev?.senderId);

// Is this sender the Operator on the surface the line arrived on? Never a being or a guest.
export function isOwner(ev, config = {}) {
  if (fromBeing(ev) || fromGuest(ev)) return false;
  if ((ev?.authorized === true || ev?.isSender === true) && personLine(ev)) return true;
  return allowedUsersPermits(ownersOf(config, (ev?.origin ?? ev)?.surface), ev?.senderId);
}

// The reachability test (router, mesh responder, /agents). Lists join (node, agent's
// conversation_defaults, the conversation's own, `seed` for a chat with no entry yet), except that
// a level with allowed_users_inheritance: false cuts off the levels above it. The Operator always
// passes. A being's line needs '*'. A guest needs its own id or guest:*, and never reaches a being
// pinned by `scope:`.
export function mayWake(being, agent, ev, { state = null, config = {}, surface = ev?.surface, chatId = ev?.chatId, seed = null } = {}) {
  let conv = null;
  if (state) { try { conv = getBeing(state, surface, chatId, being); } catch { conv = null; } }
  const cd = agent?.conversation_defaults;
  // Walk bottom up and stop at the first final level.
  const levels = [
    { list: nodeListsOf(config, (ev?.origin ?? ev)?.surface) },
    { list: cd?.allowed_users, final: cd?.allowed_users_inheritance === false },
    { list: conv?.allowedUsers, final: conv?.allowedUsersInheritance === false },
    { list: seed?.allowed_users, final: seed?.allowed_users_inheritance === false },
  ];
  const lists = [];
  for (const { list, final } of levels.reverse()) {
    if (Array.isArray(list)) lists.push(...list);
    if (final) break;
  }
  if (fromBeing(ev)) return lists.includes('*');
  if (fromGuest(ev)) {
    const id = String(ev.senderId).toLowerCase();
    return !scopePinOf(being, { agents: { [being]: agent } }) && lists.some((u) => [`${GUEST_PREFIX}*`, id].includes(String(u).toLowerCase()));
  }
  return isOwner(ev, config) || allowedUsersPermits(lists, ev?.senderId);
}

// A peer relay's post (ev.relay, Telegram only) wakes the one being it opens with (a friend's
// beings: any @handle), if the peer entry lists it in `wake:`. Independent of allowed_users.
export function relayWakes(name, agent, ev, { addressWithoutAt = true } = {}) {
  const r = ev?.relay, being = String(name).toLowerCase();
  if (!r || ev.surface !== 'telegram' || ev.fromNode == null || String(ev.fromNode) !== r.node || !Array.isArray(r.wake) || !r.wake.includes(being)) return false;
  const view = addressingView(ev);
  return addressed(ev.isVoice ? view.replace(VOICE_MARK, '') : view, { [name]: agent }, { addressWithoutAt }).some((h) => h.name === being && (h.atStart || r.kind === 'friend'));
}

// dispatch.stranger_agent maps a connection to the agent that answers a 1:1 from a sender on no
// allowed_users list. Whether the conversation is new is the caller's check.
export function strangerAgentFor(ev, config = {}) {
  const map = config?.dispatch?.stranger_agent;
  if (!map || typeof map !== 'object' || Array.isArray(map) || !ev?.connection) return null;
  if (ev.isSender || ev.raw?.chatType !== 'private') return null;
  const key = localAgentKey(config.agents, map[ev.connection]);
  return key && !isKnownSender(ev.senderId, config) ? key : null;
}
// The block a stranger's new conversation is seeded with for its agent.
export const STRANGER_SEED = Object.freeze({ default: true, mode: 'on' });
// A guest's conversation is held to its folder; sandboxed is the box once its level is raised.
export const GUEST_SEED = Object.freeze({ access_level: 'reader', sandboxed: true });

// What boot logs (and verify-install warns) about a config: one line per finding.
export function configWarnings(config = {}) {
  const out = [];
  for (const [name, a] of Object.entries(config.agents ?? {})) {
    if (a && typeof a === 'object' && Object.hasOwn(a, 'default')) out.push(`agents.${name}.default is ignored — there is no default agent (2026-10-22). Remove the line.`);
    if (isLocalAgent(name, a) && a.silent !== true && (a.mode === 'on' || a.mode === 'auto')) out.push(`WARNING agents.${name}.mode: ${a.mode} — ${name} answers EVERY line in EVERY chat this node hears. Set the mode per conversation instead.`);
  }
  const node = resolveMode(null, '', { dispatch: config.dispatch, whatsapp: config.whatsapp }).mode;
  if (node === 'on' || node === 'auto') out.push(`WARNING dispatch.auto_default_mode: ${node} — EVERY being without a mode of its own answers every line in every chat this node hears.`);
  const strangers = config.dispatch?.stranger_agent;
  for (const [conn, name] of Object.entries(strangers && typeof strangers === 'object' && !Array.isArray(strangers) ? strangers : {})) {
    const key = localAgentKey(config.agents, name);
    const open = key && [config.agents[key]?.conversation_defaults?.allowed_users, config.conversation_defaults?.allowed_users].some((l) => Array.isArray(l) && l.includes('*')); // lists join: '*' on either opens it
    if (key && !open) out.push(`WARNING dispatch.stranger_agent.${conn}: ${key} does not allow ['*'], so a stranger reaches nobody. Set agents.${key}.conversation_defaults.allowed_users: ['*'].`);
  }
  return out;
}

// Which @tokens address an agent, lowercased. Declared `handles:` is the complete list and the map
// key is then not a token (else an agent keyed `egpt` but named otherwise would answer `@egpt`);
// with no `handles:` the key is the handle. `handles: []` means nothing addresses it. The key stays
// the being id that runs: it keys sessions and per-conversation blocks.
export function wakeTokens(name, agent) {
  const hs = Array.isArray(agent?.handles) ? agent.handles : [name];
  return hs.map((h) => String(h ?? '').toLowerCase()).filter(Boolean);
}

// The agents registry as one chat sees it: a being whose conversation block sets `handles:` answers
// there to that list only (no fallback_handle). No override → the same map object.
export function agentsInChat(agents, state, surface, chatId) {
  let out = agents;
  if (!state) return out;
  for (const [name, agent] of Object.entries(agents ?? {})) {
    if (!agent || typeof agent !== 'object' || name.startsWith('_')) continue;
    const hs = getBeing(state, surface, chatId, name)?.handles;
    if (!Array.isArray(hs)) continue;
    const { fallback_handle: _dropped, ...rest } = agent;
    if (out === agents) out = { ...agents };
    out[name] = { ...rest, handles: hs };
  }
  return out;
}

// Every token the agents block answers to, for refusal messages.
export function addressableTokens(agents) {
  return [...new Set(Object.entries(agents ?? {})
    .filter(([n, a]) => a && typeof a === 'object' && !n.startsWith('_'))
    .flatMap(([n, a]) => wakeTokens(n, a)))];
}

// voice_handles: spoken names, matched as a bare token at the start of a transcript. Opt-in, with
// no map-key fallback.
export function voiceWakeTokens(agent) {
  const hs = Array.isArray(agent?.voice_handles) ? agent.voice_handles : [];
  return hs.map((h) => String(h ?? '').toLowerCase()).filter(Boolean);
}

// fallback_handle: { handle: e | [d, don], unless_present: "+15550100002", unless_peer_alive: <port> }
// Extra wake tokens borrowed from another account's agent, used only where its owner cannot hear
// them: `unless_present` = that identity is not in the chat (membership, not liveness);
// `unless_peer_alive` = the peer spine on this machine is not serving that port. With both, both
// must permit: silence is cheap, two spines answering one mention is not. Needs a handle and at
// least one guard, else null: an unguarded extra token belongs in `handles:`.
export function fallbackWake(agent) {
  const fb = agent?.fallback_handle;
  if (!fb || typeof fb !== 'object' || Array.isArray(fb)) return null;
  const handles = [...new Set((Array.isArray(fb.handle) ? fb.handle : [fb.handle])
    .map((h) => String(h ?? '').trim().toLowerCase()).filter(Boolean))];
  const unlessPresent = String(fb.unless_present ?? '').trim();
  // A malformed port disarms the fallback rather than arming it against a port nobody serves.
  const peerPort = Number(fb.unless_peer_alive);
  const unlessPeerAlive = Number.isInteger(peerPort) && peerPort > 0 && peerPort < 65536 ? peerPort : null;
  if (!handles.length || (!unlessPresent && unlessPeerAlive == null)) return null;
  // A guard's key is present only when declared.
  // exactly the object it always did — an unconfigured predicate adds no field to compare.
  return {
    handles,
    ...(unlessPresent ? { unlessPresent } : {}),
    ...(unlessPeerAlive != null ? { unlessPeerAlive } : {}),
  };
}

// Who does this message address? Runs every agent's wake tokens through the one mention matcher
// (auto-mode.mentionHits). Returns every addressed agent in text order, deduped:
// { name, agent, token, atStart, anywhere }. `token` is the handle that hit, which the spine takes
// off the prompt when it opens the message.
//   addressWithoutAt  dispatch.address_without_at: also match the bare form
//   isVoice           also match voice_handles, at the start of the transcript only (a spoken name
//                     mid-sentence, like "rey" or "perro", is no address)
//   withFallback      admit fallback_handle tokens; such a hit carries its guards, which the caller
//                     must answer. Off for callers with no chat in hand
//   replyToBeing      the being whose post is quoted (ev.replyToBeing): one more hit, `reply: true`
export function addressed(text, agents, { addressWithoutAt = true, isVoice = false, withFallback = false, replyToBeing = null } = {}) {
  const byToken = new Map(); // wake token → { name, agent }; the first agent wins a shared handle
  const byVoiceToken = new Map(); // voice token → { name, agent }
  const guardOf = new Map(); // fallback token → its guards
  for (const [name, agent] of Object.entries(agents ?? {})) {
    if (!agent || typeof agent !== 'object' || name.startsWith('_')) continue;
    const hit = { name: name.toLowerCase(), agent };
    for (const id of wakeTokens(name, agent)) if (!byToken.has(id)) byToken.set(id, hit);
    if (isVoice) for (const id of voiceWakeTokens(agent)) if (!byVoiceToken.has(id)) byVoiceToken.set(id, hit);
  }
  // A second pass: a declared handle always beats another agent's fallback for the same token.
  if (withFallback) {
    for (const [name, agent] of Object.entries(agents ?? {})) {
      if (!agent || typeof agent !== 'object' || name.startsWith('_')) continue;
      const fb = fallbackWake(agent);
      if (!fb) continue;
      // Per token, so one alias owned by another agent does not disarm the rest.
      for (const handle of fb.handles) {
        if (byToken.has(handle)) continue;
        byToken.set(handle, { name: name.toLowerCase(), agent });
        guardOf.set(handle, {
          ...(fb.unlessPresent != null ? { unlessPresent: fb.unlessPresent } : {}),
          ...(fb.unlessPeerAlive != null ? { unlessPeerAlive: fb.unlessPeerAlive } : {}),
        });
      }
    }
  }
  const out = [];
  const seen = new Set();
  for (const { token, atStart } of mentionHits(text, [...byToken.keys()], { addressWithoutAt })) {
    const hit = byToken.get(token);
    if (!hit || seen.has(hit.name)) continue;
    seen.add(hit.name);
    // Guards are only carried: answering them needs the chat's roster, and this function is pure.
    out.push({ name: hit.name, agent: hit.agent, token, atStart, anywhere: true, ...(guardOf.has(token) ? guardOf.get(token) : {}) });
  }
  if (isVoice) {
    // The transcript with its marker off; start hits only.
    const spoken = String(text ?? '').replace(VOICE_MARK, '');
    for (const { token, atStart } of mentionHits(spoken, [...byVoiceToken.keys()], { addressWithoutAt })) {
      if (!atStart) continue;
      const hit = byVoiceToken.get(token);
      if (!hit || seen.has(hit.name)) continue;
      seen.add(hit.name);
      out.push({ name: hit.name, agent: hit.agent, token, atStart: true, anywhere: true });
    }
  }
  if (replyToBeing != null) {
    const want = String(replyToBeing).toLowerCase();
    const named = out.find((h) => h.name === want);
    const entry = Object.entries(agents ?? {}).find(([name, agent]) => agent && typeof agent === 'object' && !name.startsWith('_') && name.toLowerCase() === want);
    if (named) named.reply = true;
    else if (entry) out.push({ name: want, agent: entry[1], token: null, atStart: false, anywhere: false, reply: true });
  }
  return out;
}

// The text resolve() matches: the line without invisible characters, a leading `<node>` frame and
// the persona stamp. commands.mjs reads a being's line through it too (/<handle> super).
export function addressingView(ev) {
  let t = stripInvisible(ev?.kind === 'edit' ? (editNewText(ev.body) ?? ev.body) : ev?.body).trimStart();
  // A frame on an unsigned line is a pasted one; its words still start after it.
  const frame = ev?.fromNode ? `<${ev.fromNode}>` : '';
  if (frame && t.startsWith(frame)) t = t.slice(frame.length);
  else if (ev?.fromNode == null) t = t.replace(/^<[a-z0-9][a-z0-9_-]*>/, '');
  return t.replace(BEING_STAMP, '');
}

// Seams:
//   loadState    () => conversation state, for per-conversation allowed_users, handles and modes
//   isPresent    async (identity, ev) => true | false | null (unknown): is that identity in the
//                chat? Absent → no fallback_handle is addressable
//   isPeerAlive  (port) => true | false | null, the same for unless_peer_alive
//   inboundOf    (being, connection) => the connection whose arrivals wake that being
//   seedOf       (ev, cfg) => what a chat with no entry yet will be created with
//   onLog        where a fallback's refusal to wake is said
const strangerSeed = (ev, cfg) => { const b = strangerAgentFor(ev, cfg); return b ? { agents: { [b]: { ...STRANGER_SEED } } } : null; };
export function createRouter({ getAgents = () => ({}), getConfig = () => ({}), addressWithoutAt = true, loadState = null, isPresent = null, isPeerAlive = null, inboundOf = null, seedOf = strangerSeed, onLog = () => {} } = {}) {
  // One addressed agent → its routing target.
  function targetFor({ name, agent, token, atStart, reply }) {
    // The gate's flags are the matcher's real findings, so mention and mention-direct differ.
    // replyToBot: the hit came from quoting this being's post.
    const mention = { atEStart: atStart, atEAnywhere: true, replyToBot: !!reply };
    // The handle that opened the message is how it was addressed, not something said: the spine
    // takes it off the prompt, and off the body it forwards over the mesh. null mid-sentence.
    const address = atStart ? (token ?? null) : null;
    // `paths:` = a multipath relay: one mesh target carrying every path.
    if (Array.isArray(agent.paths)) {
      const paths = agentPaths(agent).map((p) => ({
        route: { room_id: p.relay_channel, ...(p.network ? { network: String(p.network).toLowerCase() } : {}) },
        ...(String(p.to ?? '').trim() ? { to: String(p.to).trim() } : {}),
        label: p.label,
      }));
      return { being: null, mesh: { being: name, paths }, mention, address };
    }
    // A relay agent (relay_channel, or configuration: relay) forwards into its channel. `to:
    // <being>.<node>` names the next hop; without it whoever owns the being there answers.
    if (agent.relay_channel || String(agent.configuration ?? '').toLowerCase() === 'relay') {
      const to = String(agent.to ?? '').trim();
      // `network:` pins a chat name that exists on several networks.
      const mesh = { being: name, route: { room_id: agent.relay_channel, ...(agent.network ? { network: String(agent.network).toLowerCase() } : {}) }, ...(to ? { to } : {}) };
      return { being: null, mesh, mention, address };
    }
    // A local agent.
    return { being: name, mention, address };
  }

  return {
    // The registry as this event's arrival chat sees it, so commands resolve handles as resolve() does.
    async agentsIn(ev) {
      const state = loadState ? await loadState().catch(() => null) : null;
      const org = ev?.origin ?? ev;
      return agentsInChat(getAgents() ?? {}, state, org?.surface, org?.chatId);
    },
    /** @param {import('./spine.mjs').InboundEvent} ev
     *  @returns {Promise<{ being: string|null, mesh?: object, mention: object|undefined, targets: object[], receives: boolean }>}
     *  `targets` is every addressed agent in text order, then every being taken by its on/auto mode.
     *  Empty = nobody takes the line; `receives` false = no being here receives it (not recorded). */
    async resolve(ev) {
      const agents = getAgents() ?? {};
      const targets = [];
      const refused = []; // addressed, but refused by allowed_users
      // One state read per call. No loadState, or a failed read → global lists only.
      const state = loadState ? await loadState().catch(() => null) : null;
      // `org` is where the message arrived: a group tunnelled into a room is dispatched as surface
      // `room`, but the surface pin, roster, handles and owner lists must ask about the arrival
      // chat. allowed_users is read against the dispatch conversation.
      const org = ev?.origin ?? ev;
      // The conversation's own agent (`default: true`, or the seed's): a stranger in it reaches it
      // and nobody else.
      const cfg = { ...(getConfig() ?? {}), agents };
      const contact = state ? getContact(state, ev?.surface, ev?.chatId) : null;
      const seed = (!state || contact) ? null : seedOf(ev, cfg);
      const seedFor = (name) => Object.entries(seed?.agents ?? {}).find(([k]) => k.toLowerCase() === String(name).toLowerCase())?.[1] ?? null;
      const owner = !state ? null : localAgentKey(agents, defaultBeingOf(contact?.entry ?? seed));
      const ownerOnly = !!owner && !ev?.isSender && !isKnownSender(ev?.senderId, cfg);
      // allowed_users for one being here. No mode is above it.
      const permits = (name, agent) => mayWake(name, agent, ev, { state, config: cfg, seed: seedFor(name) }) || relayWakes(name, agent, ev, { addressWithoutAt });
      // One membership answer per identity per call, asked only for a guarded hit.
      const presence = new Map();                  // identity -> Promise<true|false|null>
      const presentInChat = (identity) => {
        if (!presence.has(identity)) presence.set(identity, (async () => {
          // A room or console is not a Beeper chat: a definite absence, asked of the arrival chat.
          if (String(org?.surface ?? '').toLowerCase() === SHELL_SURFACE) return false;
          try { const v = await isPresent(identity, org); return v == null ? null : !!v; }
          catch (e) { onLog(`fallback_handle: membership lookup for ${identity} in ${org?.surface}/${org?.chatId} threw — ${e?.message ?? e}`); return null; }
        })());
        return presence.get(identity);
      };
      // Filters after the match; false drops the being from this line (still recorded).
      // anyArrival: exempt from the connection gate. asked: the caller checks allowed_users itself.
      const admits = (name, agent, anyArrival = false, asked = false) => {
        if (ownerOnly && name.toLowerCase() !== owner.toLowerCase()) return false;
        // Surface pin: `surface: <name>` makes it an agent only on that arrival surface (two nodes
        // sharing a Beeper account must not both answer). Resolved through the network→surface map.
        if (agent.surface != null
            && surfaceOf(String(agent.surface).toLowerCase()) !== String(org?.surface ?? '').toLowerCase()) return false;
        // allowed_users: a refused hit falls through as if never matched (an addressed one is also
        // listed in `refused`).
        if (!asked && !permits(name, agent)) return false;
        // Connection gate: with two ears on one node, one typed line arrives once per account, and
        // only the arrival on the being's inbound connection wakes it. Ingest only (inboundOf): an
        // agent's `use:` says where it speaks, never what it hears. No ev.connection (one bridge) →
        // inert. A guarded fallback hit is exempt, since its guard asks about membership. The
        // arrival's connection goes to inboundOf so a per-chat ear (the only arrival there is) is
        // not dropped. Gap: an unconditional handle bound to a connection reaches nobody in a chat
        // only the other account is in.
        if (ev?.connection && typeof inboundOf === 'function'
            && !anyArrival) {
          const own = inboundOf(name, ev.connection);
          if (own && own !== ev.connection) return false;
        }
        return true;
      };
      if (agents && typeof agents === 'object') {
        // fallback tokens are admitted only when a guard can be evaluated. A reaction's body quotes
        // its target's words, so it addresses only by replyToBeing. Handles are the arrival chat's.
        // The handles are the ARRIVAL chat's (`org`): where the line was typed is whose names it uses.
        const here = agentsInChat(agents, state, org?.surface, org?.chatId);
        // reply_default: a quote-reply to this node's bot whose post names no being goes to that
        // being of the arrival conversation. Another node's post or a human's never takes it.
        const dflt = state ? getContact(state, org?.surface, org?.chatId)?.entry?.reply_default : null;
        const replyToBeing = ev?.replyToBeing ?? (dflt && ev?.mention?.replyToBot && !fromOtherNode(cfg, { fromNode: ev?.replyToNode ?? null }) ? dflt : null);
        for (const hit of addressed(ev?.kind === 'reaction' ? '' : addressingView(ev), here, { addressWithoutAt, isVoice: ev?.isVoice, withFallback: !!isPresent || !!isPeerAlive, replyToBeing })) {
          // allowed_users is read here, so a hit it alone refuses lands in `refused`; not for a
          // fallback token, which may be another account's.
          const permitted = permits(hit.name, hit.agent);
          const guarded = hit.unlessPresent != null || hit.unlessPeerAlive != null;
          if (!admits(hit.name, hit.agent, guarded, true) || (guarded && !permitted)) continue;
          // Fallback guards run last: the only lookups. Unknown means silent, since the token is
          // the other account's: waking on it could put two answers in a group, while a declared
          // handle always works. Said out loud, or it looks like a hung spine.
          if (hit.unlessPeerAlive != null) {
            if (typeof isPeerAlive !== 'function') {
              onLog(`fallback_handle: @${hit.name} NOT woken — unless_peer_alive is declared but this node wired no liveness seam`);
              continue;
            }
            let alive = null;
            try { alive = isPeerAlive(hit.unlessPeerAlive); }
            catch (e) { onLog(`fallback_handle: @${hit.name} liveness probe for port ${hit.unlessPeerAlive} threw — ${e?.message ?? e}`); alive = null; }
            if (alive !== false) {
              onLog(`fallback_handle: @${hit.name} NOT woken — the peer spine on port ${hit.unlessPeerAlive} is ${alive == null ? 'of unknown liveness' : 'alive'}, so the handle stays its owner's`);
              continue;
            }
          }
          if (hit.unlessPresent != null) {
            const present = await presentInChat(hit.unlessPresent);
            if (present == null) onLog(`fallback_handle: @${hit.name} NOT woken by its fallback handle in ${ev?.surface}/${ev?.chatId} — could not establish whether ${hit.unlessPresent} is in the chat (unknown ⇒ the token stays its owner's; use a declared handle)`);
            if (present !== false) continue;
          }
          (permitted ? targets : refused).push(targetFor(hit));
        }
      }
      // Every being whose mode here is on/auto takes the line too, once, through the same filters.
      // `fallthrough`: taken by mode, so the spine never wakes it on a being's own output. A reply
      // to another node's signed post is its signer's: recorded, nobody takes it by mode.
      // `receives`: false only when every local being is 'off' (not recorded).
      const elsewhere = fromOtherNode(cfg, { fromNode: ev?.replyToNode ?? null });
      if (elsewhere) onLog(`reply: ${ev?.surface}/${ev?.chatId} quotes node <${ev.replyToNode}>'s post — addressed there; recorded, prompts nobody by mode`);
      const local = Object.entries(agents).filter(([k, a]) => isLocalAgent(k, a));
      let receives = !local.length;
      for (const [key, agent] of local) {
        const name = key.toLowerCase();
        const bv = state ? (() => { try { return getBeing(state, ev.surface, ev.chatId, key); } catch { return null; } })() : null;
        const mode = resolveMode(bv ?? seedFor(key), key, cfg).mode;
        if (mode !== 'off') receives = true;
        if (elsewhere || (mode !== 'on' && mode !== 'auto')) continue;
        if (targets.some((t) => t.being === name) || !admits(key, agent, true)) continue;
        targets.push({ being: name, mention: {}, address: null, fallthrough: true });
      }
      const asked = refused.length ? { refused } : {};
      return targets.length ? { ...targets[0], targets, receives, ...asked } : { being: null, mention: undefined, targets, receives, ...asked };
    },
  };
}
