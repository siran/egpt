// boot.mjs — assembles every dependency and starts the loop. Services receive explicit
// dependencies and never reach into each other; every external edge is an injection seam.
import { createTaskChats } from './task-chats.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile, writeFile, mkdir, unlink, readdir, rename, stat, open } from 'node:fs/promises';
import { join, basename, dirname, extname, isAbsolute } from 'node:path';
import { spawnSync, spawn, execFile } from 'node:child_process';

import { createSpine } from './spine.mjs';
import { LIVENESS_EVERY_MS, LIVENESS_BACKGROUND_EVERY_MS, LIVENESS_BACKGROUND_CHANGE_MS, workOf } from './liveness.mjs';
import { createLagProbe, intakeCap } from './lag-probe.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';
import { createBeeperBridgePort } from '../bridges/beeper-port.mjs';
import { createShellPort, shellPortFrom } from '../bridges/shell-port.mjs';
import { startTelegramBridge, readTelegramToken, isTelegramChatId, topicGroupOf } from '../bridges/telegram.mjs';
import { startHttpBridge, isHttpChatId, httpClientOf, renderTopicTitle, chatboxesOf, identityModeOf, json as httpJson, readBody as httpReadBody } from '../bridges/http.mjs';
import { AYDE_USERS_FILE } from '../bridges/http-ayde.mjs';
import { createScreenHub } from '../bridges/browser-screen.mjs';
import { createSecretSessions, createSecretsPage, createSecretsDoor, createSecretLink, secretScreens } from '../bridges/http-secrets.mjs';
import { startAppBridge, isAppChatId, appChatOf, guestChatId } from '../bridges/app.mjs';
import { createAppConfig } from './app-config.mjs';
import { createConfigReturn } from './config-return.mjs';
import { createAppPeople } from './app-people.mjs';
import { createAppPics, beeperMediaRoots } from './app-pics.mjs';
import { createChatMap, beeperDatabases, CHAT_MAP_FILE } from './chat-map.mjs';
import { startMcpBridge, isMcpChatId, isOpenConnector, isSignedInConnector, connectorsOf } from '../bridges/mcp.mjs';
import { createAppDevices } from '../bridges/app-devices.mjs';
import { createAppPhone } from '../bridges/app-phone.mjs';
import { createAppLinks } from '../bridges/app-links.mjs';
import { shellTokenFrom } from '../shell/auth.mjs';
import { readSecret, SHELL_TOKEN_FILE, appPluginTokenFile } from '../secrets.mjs';
// The mouth link: the peer spine that holds the other Beeper account.
import { peerSpineFrom, createMouthReceiver, speakThroughPeer, startPeerStream, reactThroughPeer, findChatByKey, findChatByLastMessage, findMessageByKey } from '../shell/peer-mouth.mjs';
import { crossAccountChatKey, LISTENING_REACTION, _msgTimestampMs } from '../bridges/beeper.mjs';
import { createBeeperUpdate, createBeeperRepair, holdLine } from '../tools/beeper-update.mjs';
import { createEgptUpdate } from '../tools/egpt-update.mjs';
import { createSandboxPinReleaser } from './sandbox-pins.mjs';
import { createLateTranscripts } from './late-transcripts.mjs';
import { VOICE_MARK } from '../incoming-media.mjs';
import { createTranscribeAnswerer } from './transcribe-requests.mjs';
import { htmlToMarkdown } from '../html-to-markdown.mjs';
import { mergeAudit } from './audit-merge.mjs';
import { createWarmPool } from '../warm-sessions.mjs';
import { createBrainSession } from '../brain-session.mjs';
import { createSandboxCliSession, spawnBoxedCommand } from '../sandbox-cli-session.mjs';
import { connectCliHost } from '../cli-host.mjs';
import { defaultIsAlive, heldExclusive } from '../daemon-singleton.mjs';
import { raiseSelfToNormal } from '../process-priority.mjs';
import { readConfigSync, configContentHashSync, beeperBlockOf, spliceYamlKey, CONFIG_YAML_PATH } from '../tools/config-io.mjs';
import { restartKeysChanged, changedKeys } from './config-swap.mjs';
import { createClosedChats } from './closed-chats.mjs';
import { reapPort } from '../tools/reap-port.mjs';
// Never write a second probe: what a 401 means is decided in one place.
import { probe as probeBeeperEndpoint } from '../tools/beeper-whoami.mjs';
import { entityOfFolder } from './box-as.mjs';
import { Room, CONVERSATIONS_ROOT, ROOMS_ROOT, AGENTS_ROOT, HEARTBEATS_DIR, CHAT_MEMBER_KINDS, setRoomNode, archiveOf, syncModeOf, namesModeOf, syncNamesOf, nodeFile, cleanNodeName } from '../room-core.mjs';
import { reconcileRoomFiles, markPlainBeats } from '../room-files-reconcile.mjs';
import { loadAdapterModule } from '../adapters/registry.mjs';
import {
  CONV_YAML_PATH, readState as readConvState, writeState as writeConvState, slugDir, getContact, defaultBeingOf, residentsOf, answersIn, resolveTarget, resolveChoose, choiceLines, choiceRefusal, surfaceQualifier, targetLabel, MSG_SKIP_SURFACES, conversationPathOf, LOBBY_SLUG, fixedSlugFor,
  aliasMouthInfo, setAliasMouthChat, mutateState, moveChatId, isForkEntry, aliasContact, getBeing, recentContacts, sanitizeSlug, statsSettled,
  folderChatIds, FOLDER_MOVES_DIR, chatMembers,
} from '../conversations-state.mjs';
import { createStopGuard, STOP_FILE, stopFilePresent, writeStopFile, anyChannel, pauseNotice, normalizeLine } from '../stop-guard.mjs';
import { createFloodBan } from '../flood-ban.mjs';
import { createBanLimb } from './ban-limb.mjs';
import { createSendGuard, loopGuardConfig, inboundOverrideOf, legacyEntryCount } from '../loop-guard.mjs';
import { CLEAN_EXIT_CODE, UPGRADE_EXIT_CODE, UPGRADE_FULL_EXIT_CODE, respawnsOf, runMigrationsChild } from '../daemon-runtime.mjs';

import { createIdentity, surfaceOf, SHELL_SURFACE } from './identity.mjs';
import { echoRank } from './echo-priority.mjs';
import { shortChatId } from '../bridges/chat-id.mjs';
import { createContacts } from './contacts.mjs';
import { createAccumReader } from './accum.mjs';
import { createGating, resolveMode } from './gating.mjs';
import { createRouter, wakeTokens, voiceWakeTokens, fallbackWake, strangerAgentFor, addressableTokens, agentsInChat, STRANGER_SEED, GUEST_SEED, configWarnings, isLocalAgent, addressed, ownersOf, adminChatIdsOf, isOwner, mayWake } from './router.mjs';
import { createTranscript } from './transcript.mjs';
import { createSender, makeOutbound } from './sender.mjs';
import { createBrainPool, isSandboxContradiction, globalReadPathsOf, sandboxOauthTokenOf, parseIdleTtl } from './brainpool.mjs';
import { createRoomRelay } from './room-relay.mjs';
import { createIdentityScope, scopePinOf } from './identity-scope.mjs';
import { createPeerLiveness, tcpProbe } from './peer-liveness.mjs';
import { fanoutInbound } from './bridge-fanout.mjs';
import { createOwnChats, NOT_IN_CHAT } from './own-chats.mjs';
import { fromOtherNode, isRelayChannelChat, ownNodeNamesOf, knownNodeNames } from './node-names.mjs';
import { createServerStats } from '../server-stats.mjs';
import { createIngest, lifecycleExit, lifecycleForce, isShellConnectMarker, toLine, createIngestAsks, INGEST_ASK, INGEST_EXPIRED, mentionAsk, mentionExpired, mentionQuote, askTtlMs, minutesLeft, withCountdown, withDeadline, answerOf, numberOf } from './ingest.mjs';
import { savedEntry, withMediaLines } from '../bridges/limb-intake.mjs';
import { MIME_BY_EXT, mediaKind } from '../media-kind.mjs';
import { reactionEmoji } from '../dispatch-line.mjs';
import { createCommands, loginProfilePathOf } from './commands.mjs';
import { createLoginLimb } from './login.mjs';
import { readChromeCredential } from '../tools/chrome-creds.mjs';
import { createBeingLink, readRemoteBeings } from './being-link.mjs';
import { createReplyActions, confinedFile } from './reply-actions.mjs';
import { createMsgIdMap } from '../msg-id.mjs';
import { createEmail } from './email.mjs';
import { createBookLimb } from './book.mjs';
import { createAdvice } from './advice.mjs';
import { createMedia } from './media.mjs';
import { createTranscription } from './transcription.mjs';
import { createBackgroundRegistry } from './background.mjs';
import { createVoiceSynthesis } from './synthesis.mjs';
import { uploadNote, radioNoteFilename, pickSpeaker } from '../radio-relay.mjs';
import { extFromMeta } from '../media-save.mjs';
import { createTranscriptorWorker } from './transcriptor-worker.mjs';
import { startWhisperServer, STRAY_WHISPER_REAP } from '../tools/whisper-server.mjs';
import { startTranscriptorServer } from '../tools/transcriptor.mjs';
import { createSynthesizerWorker } from './synthesizer-worker.mjs';
import { startSynthesizerServer, transcodeToOpus } from '../tools/synthesizer.mjs';
import { createBrains } from './brains.mjs';
import { createMeshService } from './mesh.mjs';
// One turns instance for both the mesh service and the spine: a relayed turn and a local turn
// in one conversation share a key and must meet on the same queue.
import { createBatches } from './batches.mjs';
import { createTurns, THINKING_FRAMES, THINKING_FRAME_MS } from './turns.mjs';
import { adoptedSignal } from './turn-signal.mjs';
import { createCompaction } from './compaction.mjs';
// The room outbox; unrelated to ~/.egpt/state/outbox (src/tools/outbox-send.mjs).
import { createOutboxDrain } from '../room-outbox.mjs';
import { createHeartbeats } from './heartbeats.mjs';
import { createTimelines, parseTimelines } from './timelines.mjs';
import { createHeartbeatLoader, parseFrequency, resolveTimeZone } from './heartbeat-loader.mjs';
import { createScriptStore } from './script-store.mjs';
import { createConfigResolver, readHeartbeatFiles } from './config-resolver.mjs';
import { seedSkeletons, copyTreeIfMissing } from './seed.mjs';
import { readRoomConfig, readRoomsFile, roomsFilePath, agentsFilePath } from '../rooms-file.mjs';
import { RACY_MS } from '../stat-cache.mjs';
import { isSilenceReply, mentionStatus } from '../auto-mode.mjs';
import { isBrainFailureResult } from '../brain-errors.mjs';
import { createBrowserScreens } from '../tools/browser-screens.mjs';
import { createScreenTunnel } from '../tools/screen-tunnel.mjs';
import { createSshTunnel } from '../tools/ssh-tunnel.mjs';
import { createFrontDoor, frontDoorOf, upstreamOf, appPublicUrl } from '../tools/front-door.mjs';
import { createSyncthing, sharedChats } from '../tools/syncthing.mjs';
import { createKnowledge } from './knowledge.mjs';
import { createAddressed } from './addressed.mjs';
import { logLine, languagePack, fill } from '../tools/template.mjs';

// At boot, a resident whisper-server this node should not be running is reaped: it would keep
// its port and several GB. When in doubt, leave it: killing a live worker's server is worse.
const WHISPER_DEFAULT_PORT = 8089;   // mirrors src/tools/whisper-server.mjs (port = 8089)
const EGPT_VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '?'; } catch { return '?'; } })();

function activeTxProfile(cfg) {
  const txSvc = cfg?.transcription_service;
  const profile = txSvc?.[txSvc?.use_config];
  return (profile && typeof profile === 'object') ? profile : {};
}

// Only an engine listed in fallback_order gets spawned.
function hasActiveLocalWhisper(cfg) {
  const profile = activeTxProfile(cfg);
  const order = Array.isArray(profile.fallback_order) ? profile.fallback_order : [];
  return order.some((name) => profile?.[name]?.type === 'whisper-server-local');
}

// False for a worker box (any resident-server or transcriptor flag) or a node whose chain has a local engine.
export function shouldReapStrayWhisper(cfg) {
  if (cfg?.whatsapp?.media?.audio_transcribe?.server?.enabled === true) return false;
  if (cfg?.transcriptor?.server?.enabled === true) return false;
  if (cfg?.transcriptor?.enabled === true) return false;
  if (hasActiveLocalWhisper(cfg)) return false;
  return true;
}

// config.yaml shell.token, else secrets/shell.token. Also the being link's.
export function shellTokenOf(cfg, home = EGPT_HOME) {
  return shellTokenFrom(cfg) || (readSecret(home, SHELL_TOKEN_FILE).token ?? '');
}

// warm.idle_ttl_by_class, empty by default. An unparseable value is logged and left out. A chatbox
// takes the conversation TTL unless it names its own.
export function warmTtlByClass(cfg, onLog = () => {}) {
  const raw = cfg?.warm?.idle_ttl_by_class ?? {};
  const t = {};
  for (const [klass, v] of Object.entries(raw)) {
    const ms = parseIdleTtl(v);
    if (ms != null) t[klass] = ms;
    else if (v != null) onLog(`warm.idle_ttl_by_class.${klass}: ${JSON.stringify(v)} is not a TTL (ms, "15m", "2h", 0 or -1) — that class takes idle_ttl_ms`);
  }
  return { chatbox: t.conversation, ...t };
}

// The one boot line for a config that still carries split.tunnel (read by nothing), else null.
export function retiredSplitTunnelNote(cfg, state) {
  let entries = 0;
  for (const bucket of Object.values(state?.contacts ?? {})) {
    for (const entry of Object.values(bucket ?? {})) if (entry?.split?.tunnel !== undefined) entries++;
  }
  const carried = [...(cfg?.split?.tunnel !== undefined ? ['config.yaml split.tunnel'] : []), ...(entries ? [`split: { tunnel } on ${entries} conversations.yaml entr${entries === 1 ? 'y' : 'ies'}`] : [])];
  return carried.length ? `split.tunnel is gone (2026-11-20): a split's replies stay in the split, its parent's in the parent. Ignored, safe to delete: ${carried.join(' and ')}` : null;
}

export function whisperPortOf(cfg) {
  const profile = activeTxProfile(cfg);
  for (const [name, eng] of Object.entries(profile)) {
    if (name === 'fallback_order') continue;
    if (eng && typeof eng === 'object' && eng.type === 'whisper-server-local' && eng.port != null) return Number(eng.port);
  }
  const tport = cfg?.transcriptor?.server?.port ?? cfg?.whatsapp?.media?.audio_transcribe?.server?.port;
  if (tport != null) return Number(tport);
  return WHISPER_DEFAULT_PORT;
}

// A plain message typed at the shell while a room is joined dispatches into that room.
// Slash commands stay on the console's seat (else `/rooms leave` runs on the room and the shell
// is stuck in it). The lobby, or no room, leaves the message as it is. `claim` makes the shell
// own the room's chatId, so the reply goes back over the socket and not to Beeper.
export function redirectShellToRoom(msg, { currentRoomOf, claim } = {}) {
  if (String(msg?.body ?? '').trim().startsWith('/')) return msg;
  const room = currentRoomOf?.(SHELL_SURFACE);
  if (!room || room === LOBBY_SLUG) return msg;
  claim?.(room);
  return { ...msg, from: { ...(msg?.from ?? {}), network: 'room', chatId: room } };
}

// A chat a limb owns (`owns(chatId)`: shell seats, telegram's tg: chats) goes to that limb, all
// others to the bridge. A new chat-keyed port method must be listed here or in the facade test's
// not-chat-keyed list.
export const LIMB_ROUTED_METHODS = [
  'send', 'startStream', 'postStatus', 'editStatus', 'react', 'unreact', 'ownReactions', 'sendMedia',
  'editOwn', 'editMessage', 'wasSentByUs', 'sendFailure', 'postAsOperator', 'chatHasParticipant', 'getChatName',
  'postVerbatim', 'startStreamVerbatim', 'chatRaw', 'listMessagesRaw', 'recentMessages', 'awaitMessage',
  'archiveChat', 'resolveChatId', 'createGroup', 'setChatInfo',
];
export function makeLimbAwareBridge(bridge, ...limbs) {
  if (!limbs.length) return bridge;
  const routed = { ...bridge };
  for (const m of LIMB_ROUTED_METHODS) {
    if (!limbs.some((l) => typeof l?.[m] === 'function')) continue;
    routed[m] = (c, ...rest) => {
      const limb = limbs.find((l) => typeof l?.[m] === 'function' && l.owns?.(c));
      return limb ? limb[m](c, ...rest) : bridge[m](c, ...rest);
    };
  }
  // A limb's chat is reacted in only as the limb's own account, never a Beeper mouth.
  // undefined for the bridge's chats: the mouth decides (sender.mjs makeOutbound `reacts`).
  routed.reactsAsBeing = (c) => {
    const limb = limbs.find((l) => l?.owns?.(c));
    return limb ? (limb.reactsAsBeing?.(c) ?? limb.beingAccount === true) : bridge.reactsAsBeing?.(c);
  };
  return routed;
}

// Which mouth says a reply; createSender makes the decision with this object.
// - A mouth on this node is tried first, then the peer spine. A mouth that is in the chat is
//   always preferred; the connection holding the chat is the fallback, and every fallback is logged.
// - One real chat is a different Matrix room on each account, so the mouth's room is found (by
//   members, then by last message), never guessed. A wrong room is worse than the wrong mouth.
// - Unknown membership posts locally. A chat a limb owns (`owns`) is never routed.
// - The roster and the payload are both read from the connection that holds the chat.
// - The peer account is whichever `peer_spine.accounts` entry is in this account's roster; an
//   account's own roster entry has no phone number, so this node never matches.
const COPY_WAIT_MS = 1000;   // how long the mouth's copy of a message may trail the ear's; = sender.mjs QUOTE_WAIT_MS
export function makePeerMouth({ peer, bridge, bridgeOf = null, owns = () => false, reactWithoutMouth = () => 'ear', localMouth = null, speak = speakThroughPeer, stream = startPeerStream, reactor = reactThroughPeer, mouthRoomFor = null, rememberMouthRoom = null, onLog = () => {} } = {}) {
  if (!peer && !localMouth) return null;   // no mouth: createSender is handed none
  const outbound = makeOutbound({ bridge, bridgeOf });
  const toldAboutIdentity = new Set();
  const homeOf = new Map();   // the mouth's room id -> the chat route() was asked about
  // Each line is logged once per chat until it changes: every streamed frame routes again.
  const said = new Map();     // short chat id -> the last such line
  const once = (short, line) => { if (said.get(short) !== line) { said.set(short, line); onLog(line); } };

  // The mouth's own room for this chat, or null: the connection holding the chat says the reply.
  const routeLocally = async (chatId, being, on) => {
    const here = localMouth?.(being, chatId) ?? null;
    if (!here) return null;                   // one connection, one account, or an unplaceable chat
    const short = shortChatId(chatId);
    // A stored `mouth_chat` wins: deriving it fails after a restart until a message lands in the room.
    let aliasInfo = null;
    if (mouthRoomFor) { try { aliasInfo = await mouthRoomFor(short); } catch (e) { onLog(`could not read the stored mouth room for ${short} — deriving it live: ${e?.message ?? e}`); } }
    if (aliasInfo?.mouthChat) {
      once(short, `${short} is ${shortChatId(aliasInfo.mouthChat)} on '${here.name}' — the mouth says this reply, in its STORED room`);
      return { connection: here.name, home: here.home, bridge: here.bridge, chatId: aliasInfo.mouthChat };
    }
    // The mouth's identity as its install reports it, not as configured.
    let mine = [];
    try { mine = (await here.bridge?.selfIdentities?.()) ?? []; }
    catch (e) { onLog(`'${here.name}' could not say which account it is — '${here.home}' says this reply: ${e?.message ?? e}`); return null; }
    if (!mine.length) {
      if (!toldAboutIdentity.has(here.name)) {
        toldAboutIdentity.add(here.name);
        onLog(`'${here.name}' reports no identity of its own — not a phone, not a Beeper id, not an email — so it can be neither found in a chat nor keyed across one; every reply will go out on the connection that holds the chat`);
      }
      return null;
    }
    let present = null;
    for (const id of mine) {
      try { present = await on?.chatHasParticipant?.(chatId, id); }
      catch (e) { onLog(`could not read the roster of ${short} — '${here.home}' says this reply: ${e?.message ?? e}`); return null; }
      if (present === true) break;
    }
    if (present !== true) {
      once(short, `'${here.name}' is not a member of ${short}${present == null ? ' (its roster could not be read, which is treated the same way)' : ''} — there is no room on that account to translate to, so '${here.home}' says this reply`);
      return null;
    }
    let raw = null;
    try { raw = await on?.chatRaw?.(chatId); }
    catch (e) { onLog(`'${here.name}' is in ${short} but its payload could not be read — '${here.home}' says this reply: ${e?.message ?? e}`); return null; }
    if (!raw) { onLog(`'${here.name}' is in ${short} but its payload came back empty — '${here.home}' says this reply`); return null; }
    // Both accounts must be excluded or the two views do not key alike.
    let theirs = [];
    try { theirs = (await on?.selfIdentities?.()) ?? []; }
    catch { /* the mouth's own identity is the load-bearing half; a missing holder identity only narrows the match */ }
    const exclude = [...new Set([...mine, ...theirs])];
    // Two tiers, each refusing rather than picking: the members (or title) key, then the last
    // message. The second reaches the 1:1 and unnamed two-account groups. It compares the /v1/chats
    // `preview` on both sides: /messages renders the same message differently.
    const tried = [];
    let found = null;
    try {
      const key = crossAccountChatKey(raw, exclude);
      if (!key) tried.push('participants: no cross-account key for this chat (no roster, or too few phone identities left after the exclusions)');
      else {
        // Page one first, the whole account only on a miss: the chat replied in is recently active.
        found = findChatByKey(await here.bridge.listChatsRaw(), key, exclude);
        if (found.reason === 'no-match') found = findChatByKey(await here.bridge.listChatsRaw({ full: true }), key, exclude);
        if (!found.ok) tried.push(`participants: ${found.reason} (${found.detail})`);
      }
      if (!found?.ok) {
        // The single-chat GET has no `preview`, so the chat is found in the list.
        const mineHere = ((await on?.listChatsRaw?.()) ?? []).find((c) => shortChatId(c?.id ?? '') === short);
        found = findChatByLastMessage(await here.bridge.listChatsRaw(), mineHere?.preview);
        if (!found.ok) tried.push(`last message: ${found.reason} (${found.detail})`);
      }
    } catch (e) { onLog(`could not read what '${here.name}' holds — '${here.home}' says this reply: ${e?.message ?? e}`); return null; }
    if (!found.ok) { onLog(`MOUTH UNREACHABLE: '${here.name}' IS in ${short} but none of the ways to find its own room worked — ${tried.join('; ')} — '${here.home}' says this reply`); return null; }
    // Store the derived room on the alias so it survives a restart.
    if (aliasInfo?.isAlias && rememberMouthRoom) { try { await rememberMouthRoom(short, found.chatId); } catch (e) { onLog(`could not persist the mouth room for ${short}: ${e?.message ?? e}`); } }
    once(short, `${short} on '${here.home}' is ${shortChatId(found.chatId)} on '${here.name}' — the mouth says this reply, in its own room`);
    return { connection: here.name, home: here.home, bridge: here.bridge, chatId: found.chatId };
  };

  // The mouth's own copy of a message, named only by its arrival, never by a search. `wait`: how
  // long the copy may trail.
  const ownCopy = async ({ bridge: on, chatId }, { msgKey, timestamp = 0 } = {}, wait = COPY_WAIT_MS) => {
    const want = String(msgKey ?? '').trim();
    if (!want) return { ok: false, reason: 'no-key', detail: 'the message carries no cross-account key' };
    const seen = findMessageByKey(on?.recentMessages?.(chatId) ?? [], want, timestamp);
    if (seen.reason !== 'no-match' || !on?.awaitMessage || !wait) return seen;   // found, or twins no wait can tell apart
    const m = await Promise.resolve(on.awaitMessage(chatId, (x) => findMessageByKey([x], want, timestamp).ok, wait)).catch(() => null);
    return m?.id != null ? { ok: true, msgId: String(m.id) } : { ...seen, detail: `${seen.detail}, nor did it arrive within ${wait}ms` };
  };
  const reactLocally = async (chat, { msgKey, timestamp = 0, emoji, remove = false, wait }) => {
    const { bridge: on, chatId, connection } = chat;
    const key = String(emoji ?? '');
    if (!key) return { ok: false, reason: 'no-text', detail: 'nothing to react with' };
    if (!(remove ? on?.unreact : on?.react)) return { ok: false, reason: 'no-react', detail: `'${connection}' cannot ${remove ? 'remove a reaction' : 'react'}` };
    const hit = await ownCopy(chat, { msgKey, timestamp }, wait);
    if (!hit.ok) return hit;   // no-key / no-match / ambiguous: no reaction anywhere
    try {
      const r = await (remove ? on.unreact(chatId, hit.msgId, key) : on.react(chatId, hit.msgId, key));
      if (r === false || r == null) return { ok: false, reason: 'send-failed', detail: `the reaction ${remove ? 'removal ' : ''}on ${chatId}/${hit.msgId} was not accepted` };
    } catch (e) { return { ok: false, reason: 'send-failed', detail: e?.message ?? String(e) }; }
    return { ok: true, chatId };
  };

  return {
    // False also when the mouth is the holder; route() returns null for both. A temporary mark may
    // be placed from the holder only when this is false.
    mouthIsElsewhere(chatId, being = null) { return !owns(chatId) && localMouth?.(being, chatId) != null; },
    // dispatch.react_without_mouth ('ear' | 'none'), read live.
    reactWithoutMouth: () => (String(reactWithoutMouth?.() ?? 'ear').toLowerCase() === 'none' ? 'none' : 'ear'),
    // The send guard counts a local mouth room and its chat as one.
    homeChatOf(mouthChatId) { return homeOf.get(mouthChatId) ?? null; },
    // null: the holding connection says it. { bridge, chatId, … }: a local mouth and its own room.
    // A raw chat payload (no `.bridge`): the peer spine, which computes the key from it.
    async route(chatId, being = null) {
      if (owns(chatId)) return null;
      const on = outbound(null, chatId).bridge;
      const local = await routeLocally(chatId, being, on);
      if (local) { homeOf.set(local.chatId, chatId); return local; }
      if (!peer) return null;
      for (const account of peer.accounts) {
        let present = null;
        try { present = await on?.chatHasParticipant?.(chatId, account); }
        catch (e) { onLog(`could not read the roster of ${chatId} — this node will say the reply itself: ${e?.message ?? e}`); return null; }
        if (present !== true) continue;
        let raw = null;
        try { raw = await on?.chatRaw?.(chatId); }
        catch (e) { onLog(`the peer's account is in ${chatId} but its chat payload could not be read — this node will say the reply itself: ${e?.message ?? e}`); return null; }
        if (!raw) { onLog(`the peer's account is in ${chatId} but its chat payload came back empty — this node will say the reply itself`); return null; }
        return raw;
      }
      return null;
    },
    // Peer only; a local mouth's stream is made by the sender, which knows the being. `fallback` is
    // the sender's local stream factory and `render` its persona wrap for the wire.
    startStream(chat, init, { fallback = null, render } = {}) { return stream({ peer, chat, init, render, fallback, say: speak, onLog }); },
    // A reaction through the mouth. The message is named by cross-account key and timestamp; no id
    // crosses the link. No fallback: a read mark from the account that is not answering is wrong.
    // The link cannot remove a reaction, so a peer refuses `remove`.
    react(chat, { msgKey, timestamp = 0, emoji, remove = false, wait } = {}) {
      if (chat?.bridge) return reactLocally(chat, { msgKey, timestamp, emoji, remove, wait });
      if (!peer) return Promise.resolve({ ok: false, reason: 'no-peer', detail: 'no peer spine configured' });
      if (remove) return Promise.resolve({ ok: false, reason: 'no-verb', detail: 'the mouth link has no verb that takes a reaction back' });
      return reactor({ peer, chat, msgKey, timestamp, emoji, onLog });
    },
    // The mouth's reactions on its own copy; null when unknown. Local mouth only.
    async ownReactions(chat, { msgKey, timestamp = 0 } = {}) {
      if (typeof chat?.bridge?.ownReactions !== 'function') return null;
      const hit = await ownCopy(chat, { msgKey, timestamp });
      return hit.ok ? chat.bridge.ownReactions(chat.chatId, hit.msgId) : null;
    },
    // The mouth's own id for a message, so its reply quotes its own copy. Local mouth only.
    quote(chat, { msgKey, timestamp = 0, wait } = {}) {
      if (chat?.bridge) return ownCopy(chat, { msgKey, timestamp }, wait);
      return Promise.resolve({ ok: false, reason: 'no-verb', detail: 'the mouth link has no verb that quotes a message' });
    },
  };
}

// Command replies are recorded in the transcript as `system`. Wraps the one `send` commands.mjs
// is built with, so no handler can forget. A handler only has a chatId, so `wrapRun` keeps the
// event by chat id while the command runs.
export function wrapCommandsForTranscript({ send, transcript, being = 'system', onLog = () => {} }) {
  const pendingEv = new Map();   // chatId -> the event of the running command
  const wrappedSend = async (chatId, text) => {
    const result = await send(chatId, text);
    const ev = pendingEv.get(chatId);
    if (ev) await transcript.log(ev, { text, being }).catch((e) => onLog(`command reply ${chatId}: ${e?.message ?? e}`));
    return result;
  };
  const wrapRun = (run) => async (ev) => {
    pendingEv.set(ev.chatId, ev);
    try { await run(ev); } finally { pendingEv.delete(ev.chatId); }
  };
  return { send: wrappedSend, wrapRun };
}

// A heartbeat entity's `<surface>/<slug>` back to { surface, chatId }, or null. A fixed-slug
// surface (rooms) resolves without being registered.
export function chatIdForEntity(state, ns) {
  const i = String(ns ?? '').indexOf('/');
  if (i < 0) return null;
  const surface = String(ns).slice(0, i);
  const slug = String(ns).slice(i + 1);
  if (!surface || !slug) return null;
  for (const [jid, entry] of Object.entries(state?.contacts?.[surface] ?? {})) {
    if (!entry || entry.aliasOf || isForkEntry(entry) || entry.slug !== slug) continue;   // a fork's folder is its parent's
    return { surface, chatId: jid };
  }
  if (fixedSlugFor(surface, slug) === slug) return { surface, chatId: slug };
  // A folder no entry names (renamed by sync): the chat its transcript names.
  let ids = { own: null, others: [] };
  try { ids = folderChatIds(slugDir(surface, slug)); } catch { /*  // an unsafe surface */ }
  const hit = [ids.own, ...ids.others].map((id) => id && getContact(state, surface, id)).find(Boolean);
  return hit ? { surface, chatId: hit.jid } : null;
}

// A command a being wrote runs boxed or not at all. A command names no being, so every being
// resident in the conversation (any could have written the file) must resolve boxed, and there
// must be at least one. Returns the conversation's address; throws the refusal.
export async function boxedConversationFor(state, ns, sandboxedOf) {
  const target = chatIdForEntity(state, ns);
  if (!target) throw new Error(`no conversation for ${ns} — not registered in conversations.yaml`);
  const refused = 'a command a being wrote runs in its box or not at all; declare the beat in the operator\'s config (config/conversations.yaml, config/rooms.yaml)';
  const residents = residentsOf(getContact(state, target.surface, target.chatId)?.entry);
  if (!residents.length) throw new Error(`refused — no being has run in ${ns}, so none resolves boxed there; ${refused}`);
  for (const being of residents) {
    const { value, rung } = await sandboxedOf(being, target);
    if (value !== true) throw new Error(`refused — ${being} would run UNBOXED in ${ns} (sandboxed: ${JSON.stringify(value)}, from the ${rung} rung); ${refused}`);
  }
  return target;
}

// The loader's `spawnBoxed` for a being's own command beat: runs it in the conversation's box
// with the node's read mounts. A command too long for the launcher's 1024-character line is
// written beside the beat as heartbeats/<name>.command.sh. Every boxed beat gets
// sandbox_oauth_token as a turn does; a `script_path:` beat is refused without it, because it
// opens its own Claude session. Never log the token. `platform`/`gitBashCandidates` are test seams.
export function createHeartbeatBoxRunner({ loadState, sandboxedOf, getConfig, spawn, beingLink = null, onLog = () => {}, platform, gitBashCandidates }) {
  return async ({ ns, name, cwd, command, scriptPath }) => {
    const { surface } = await boxedConversationFor(await loadState(), ns, sandboxedOf);
    const say = (m) => onLog(`${name}: ${m}`);
    const sandboxOauthToken = sandboxOauthTokenOf(getConfig());
    if (scriptPath && !sandboxOauthToken) throw new Error('refused — a script_path: beat runs textecute\'s own Claude session in the box, and config.yaml\'s `sandbox_oauth_token` is unset or blank: it is the only credential a boxed session ever gets (see sandbox-cli-session.mjs, OAUTH_REMEDY)');
    return spawnBoxedCommand({
      targetFolder: cwd, command,
      commandFile: join(HEARTBEATS_DIR, nodeFile(name.slice(ns.length + 1), 'command.sh')),
      readMounts: globalReadPathsOf(getConfig()?.global_read_paths, say),
      sandboxOauthToken, spawn, platform, gitBashCandidates, onLog: say,
      beingLink: beingLink?.forBeing({ being: name, surface, slug: ns.slice(surface.length + 1), boxed: true }),
    });
  };
}

// The launch parameters for the conversation folder a being's box_as names. It must be a
// registered conversation whose resident beings all resolve boxed; grants are their union,
// writable winning over read-only. Throws the reason.
export async function boxAsTargetFor({ folder, loadState, brain, getConfig, onLog = () => {} }) {
  const ns = entityOfFolder(folder, { conversationsRoot: CONVERSATIONS_ROOT, roomsRoot: ROOMS_ROOT, agentsRoot: AGENTS_ROOT });
  if (!ns) throw new Error('that path is not a conversation folder of this node');
  const state = await loadState();
  const target = await boxedConversationFor(state, ns, (being, ev) => brain.sandboxed(being, ev));
  const slug = ns.slice(target.surface.length + 1);
  if (slugDir(target.surface, slug) !== folder) throw new Error('that path is not a conversation folder of this node');
  const writable = new Set(), readOnly = new Set();
  for (const being of residentsOf(getContact(state, target.surface, target.chatId)?.entry)) {
    const g = await brain.boxGrantsOf(being, target);
    for (const p of g.writable ?? []) writable.add(p);
    for (const p of g.readOnly ?? []) readOnly.add(p);
  }
  return { folder, writable: [...writable], readOnly: [...readOnly].filter((p) => !writable.has(p)), readMounts: globalReadPathsOf(getConfig()?.global_read_paths, onLog) };
}

// Every entity folder, as { dir, ns }: conversations/<surface>/<slug>, rooms/<slug>,
// agents/<name>. This is the only such walk (the config resolver's); do not add another.
// `ns` keys config/rooms.yaml. Missing directories are tolerated.
export async function listEntityDirs() {
  const out = [];
  // Surfaces come from disk: any network Beeper bridges is its own surface.
  let surfaces = [];
  try { surfaces = await readdir(CONVERSATIONS_ROOT, { withFileTypes: true }); } catch { surfaces = []; }
  for (const surfaceEnt of surfaces) {
    if (!surfaceEnt.isDirectory()) continue;
    const surface = surfaceEnt.name;
    let ents = [];
    try { ents = await readdir(join(CONVERSATIONS_ROOT, surface), { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) if (ent.isDirectory()) out.push({ dir: join(CONVERSATIONS_ROOT, surface, ent.name), ns: `${surface}/${ent.name}` });
  }
  let rooms = [];
  try { rooms = await readdir(ROOMS_ROOT, { withFileTypes: true }); } catch { rooms = []; }
  for (const ent of rooms) if (ent.isDirectory()) out.push({ dir: join(ROOMS_ROOT, ent.name), ns: `room/${ent.name}` });
  let agents = [];
  try { agents = await readdir(AGENTS_ROOT, { withFileTypes: true }); } catch { agents = []; }
  for (const ent of agents) if (ent.isDirectory()) out.push({ dir: join(AGENTS_ROOT, ent.name), ns: `agent/${ent.name}` });
  return out;
}

// A fingerprint of every file the resolver's walk reads, to skip a reload with nothing changed.
// A file touched within RACY_MS reads as changed (a same-tick rewrite keeps its stat).
export async function configInputsStamp({ files = [], listDirs = listEntityDirs, now = Date.now } = {}) {
  const st = async (p) => {
    try { const s = await stat(p); return now() - s.mtimeMs <= RACY_MS ? `racy ${now()}` : `${s.mtimeMs}:${s.size}:${s.ino}`; }
    catch { return '-'; }
  };
  const dirs = await listDirs();
  const beats = await Promise.all(dirs.map(async ({ dir, ns }) => {
    const folder = join(dir, HEARTBEATS_DIR);
    let names;
    try { names = (await readdir(folder)).filter((n) => n.endsWith('.yaml')).sort(); } catch { names = []; }
    return names.length ? `${ns} ${(await Promise.all(names.map(async (n) => `${n}@${await st(join(folder, n))}`))).join(' ')}` : ns;
  }));
  return [...(await Promise.all(files.map(st))), ...beats].join('\n');
}

// The node an agent routes to: the part after the last dot of `to:`, or of the first `paths:`
// entry's `to:`; else this node.
function shellHeaderGroupOf(agent, nodeName) {
  if (typeof agent.to === 'string' && agent.to) return agent.to.split('.').pop();
  if (Array.isArray(agent.paths) && agent.paths.length) {
    const wrapper = agent.paths[0];
    const entry = (wrapper && typeof wrapper === 'object') ? Object.values(wrapper)[0] : null;
    if (entry && typeof entry === 'object' && typeof entry.to === 'string' && entry.to) return entry.to.split('.').pop();
  }
  return nodeName;
}

// The shell's fixed status line, derived here because clients never read config.yaml: the
// joined room plus this node's own `agents:` grouped by where each routes.
// Short handle = the shortest of the agent's `handles:`, else its map key.
export function computeShellHeader({ nodeName, agents, currentRoom } = {}) {
  const room = String(currentRoom ?? '').trim();
  const roomLabel = (room && room !== LOBBY_SLUG) ? room : LOBBY_SLUG;
  const base = `🟢 room: ${roomLabel} — ? for help · ctrl-d = send`;
  const map = (agents && typeof agents === 'object' && !Array.isArray(agents)) ? agents : {};
  const groups = new Map();   // groupKey → [ '@handle', ... ], insertion order = first agent encountered
  for (const [key, a] of Object.entries(map)) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
    const handles = (Array.isArray(a.handles) && a.handles.length) ? a.handles : [key];
    const shortest = handles.reduce((s, h) => (String(h).length < String(s).length ? h : s), handles[0]);
    const groupKey = shellHeaderGroupOf(a, nodeName);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(`@${shortest}`);
  }
  if (groups.size === 0) return base;
  const seg = [...groups.entries()].map(([g, hs]) => `${g}: ${hs.join(' ')}`).join(' · ');
  return `${base} — ${seg}`;
}

// Airs a voice note on the radio station its room is joined to. The note's bytes arrive on
// bridge.onMedia (`noteMedia`) and its sender and human/backlog verdict on the spine's event
// (`relay`); the two meet by `${chatId}:${msgId}`. There is no dedupe by id: the spine only calls
// relay() for a live human note, never for backlog. The upload is an outbound message, so it goes
// through the node's send guard (`gate`), with no throttle of its own.
export function createRadioNoteRelay({
  resolveConvRoom,   // (surface, chatId) -> Room|null
  getConfig = () => ({}),   // radio_service map at .radio_service
  uploadNote: uploadNoteFn = uploadNote,
  readFile: readFileFn = readFile,
  // boot passes sendGuard.gate
  gate: gateFn = (fn) => fn(),
  cacheMax = 200,   // bounds notes never relayed (e.g. audio not downloaded)
  onLog = () => {},
} = {}) {
  const audioCache = new Map();

  return {
    // bridge.onMedia's meta; only downloaded audio is kept.
    noteMedia(meta) {
      if (!meta || meta.kind !== 'audio' || !meta.localPath || !meta.chatID || meta.msgId == null) return;
      const key = `${meta.chatID}:${meta.msgId}`;
      if (!audioCache.has(key) && audioCache.size >= cacheMax) audioCache.delete(audioCache.keys().next().value);
      audioCache.set(key, { localPath: meta.localPath, mime: meta.mime, fileName: meta.fileName });
    },

    // Never throws; every early return is a no-op.
    async relay(ev) {
      const key = `${ev.chatId}:${ev.msgId}`;
      const audio = audioCache.get(key);
      if (!audio) { onLog(`no cached audio for ${key} — download policy may exclude audio, or this wasn't the voice attachment`); return; }
      audioCache.delete(key);   // one-shot
      const room = await resolveConvRoom(ev.surface, ev.chatId);
      if (!room) return;
      const doc = await room.loadConfig();
      const radioName = doc.radio?.join;
      if (!radioName) return;
      const cfg = getConfig() ?? {};
      const radio = cfg.radio_service?.[radioName];
      if (!radio || radio.enabled !== true) return;
      const blocked = Array.isArray(cfg.radio_blocked_senders) ? cfg.radio_blocked_senders : [];
      if (blocked.includes(ev.senderId)) { onLog(`radio relay blocked sender ${ev.senderId}`); return; }
      const speaker = pickSpeaker(doc.radio?.hosts, ev.senderId, radio.default_speaker);
      if (!speaker) { onLog(`no speaker for ${ev.senderId} on ${radioName} — no default_speaker configured either`); return; }
      const ext = extFromMeta({ fileName: audio.fileName, mime: audio.mime, kind: 'audio' });
      const filename = radioNoteFilename(ev.ts, ext);
      let bytes;
      try { bytes = await readFileFn(audio.localPath); }
      catch (e) { onLog(`could not read ${audio.localPath}: ${e?.message ?? e}`); return; }
      // gate() returns null when the send ceiling has tripped; the STOP file explains it.
      const result = await gateFn(() => uploadNoteFn({ radio, speaker, filename, bytes, onLog }));
      if (result == null) return;
      onLog(result.ok ? `aired [${radioName}/${speaker}] ${filename}` : `upload FAILED [${radioName}/${speaker}] ${filename}`);
    },
  };
}

// The room-relay's `resolveMembers` seam: the conversation room's members[], never throws.
// `roster.tunnelRooms` adds the rooms that list this chat as a member (a chat member's id is a
// chat id, so config/rooms.yaml is scanned for it): the message re-enters each as its own turn,
// and that room's fan-out reaches its members, so they are not concatenated here. No reverse
// lookup on surface `room`: that one-hop lock stops two rooms re-entering each other forever.
// Each entry is { surface, chatId, chatName, member }.
export function createMemberResolver({ resolveConvRoom, readRooms = readRoomsFile, loadState = async () => null } = {}) {
  // Registers nothing: resolving a team topic's own room would create an entry for it.
  const tunnelsOf = async (surface, chatId) => {
    const tunnelRooms = [];
    if (surface === SHELL_SURFACE) return tunnelRooms;
    let state;
    for (const [ns, row] of Object.entries(await readRooms())) {
      const member = (Array.isArray(row?.members) ? row.members : []).find((m) => m && CHAT_MEMBER_KINDS.includes(m.kind) && String(m.id) === String(chatId));
      if (!member) continue;
      // The row key is `<surface>/<slug>`; one that resolves to no conversation is skipped. A re-entry
      // never renames: the name is the fixed slug, else the stored title.
      state ??= (await loadState()) ?? {};
      const to = chatIdForEntity(state, ns);
      if (!to) continue;
      const slug = String(ns).slice(String(ns).indexOf('/') + 1);
      tunnelRooms.push({ ...to, chatName: fixedSlugFor(to.surface, to.chatId) && to.surface !== 'mcp' ? slug : (state.contacts?.[to.surface]?.[to.chatId]?.pushedName || slug), member });
    }
    return tunnelRooms;
  };
  const resolve = async (surface, chatId) => {
    try {
      const tunnelRooms = await tunnelsOf(surface, chatId);
      const own = await resolveConvRoom(surface, chatId);
      const roster = own ? await own.members() : [];
      // Non-enumerable: the roster still deep-equals a plain array.
      Object.defineProperty(roster, 'tunnelRooms', { value: tunnelRooms, enumerable: false });
      return roster;
    } catch { return []; }
  };
  resolve.tunnelsOf = tunnelsOf;
  return resolve;
}

// Stamps every stderr line, in local time with the UTC offset (date included: the log spans
// days and service restarts). Uses the wall clock, never boot's `now`, which tests freeze.
const pad2 = (n) => String(n).padStart(2, '0');
export function logStamp(d = new Date()) {
  const off = -d.getTimezoneOffset();   // minutes east of UTC
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
       + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
       + `${off < 0 ? '-' : '+'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}
// Exported for tests. The catch is empty because this is the reporting channel.
export function stderrLine(s) { try { console.error(`${logStamp()} ${s}`); } catch { /* stderr is gone */ } }

const CONFIG_FILE = 'config/config.yaml';   // named in fatal messages

// The 👂 echo candidate set, lowercased.
const echoPeersOf = (cfg, nodeName) => (
  Array.isArray(cfg.transcription_service?.echo?.peer_priority) ? cfg.transcription_service.echo.peer_priority
  : Array.isArray(cfg.echo_priority) ? cfg.echo_priority
  : Array.isArray(cfg.peer_nodes) ? cfg.peer_nodes
  : [nodeName]
).map((p) => String(p).toLowerCase());

// Fatal at boot, and a changed config.yaml must pass it before it replaces the running one.
export function assertConfig(cfg) {
  if (cfg.language != null) languagePack(cfg.language);   // an unknown language pack throws
  if (!cfg.agents || typeof cfg.agents !== 'object' || Array.isArray(cfg.agents)) {
    throw new Error(`boot: config.agents must be a map of the node's agents — no agents block is a fatal misconfiguration (${CONFIG_FILE}). See config/skeletons/config.yaml.`);
  }

  // access_level 'sandbox' forces the OS box on, so `sandboxed: false` beside it is dead config
  // that reads as if it turned the box off: refused.
  for (const [name, a] of Object.entries(cfg.agents)) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
    const cd = a.conversation_defaults;
    if (!cd || typeof cd !== 'object' || Array.isArray(cd)) continue;
    if (!isSandboxContradiction(cd.access_level, cd.sandboxed)) continue;
    throw new Error(`boot: agent "${name}" declares access_level: sandbox together with sandboxed: ${JSON.stringify(cd.sandboxed)} in conversation_defaults — 'sandbox' means "all's capability, but only inside the OS box", so it forces the sandbox ON and that \`sandboxed\` line is dead config, not an override (${CONFIG_FILE}). Remove the \`sandboxed\` line to keep the OS box, or set \`access_level: all\` (with allowed_users) / \`access_level: regular\` if this agent is really meant to run unboxed.`);
  }

  // node_name is required: every outbound frame carries it as an invisible signature
  // (src/node-signature.mjs), and nodes share accounts. The visible signatures are optional.
  const nodeName = String(cfg.node_name ?? '').trim();
  if (!nodeName) {
    throw new Error(`boot: no node_name — every frame a spine commits to a surface carries an invisible structural signature encoded from it, and a node that cannot identify itself must not post (${CONFIG_FILE}). Set \`node_name: <short node id>\` (e.g. \`node_name: kg\`). See config/skeletons/config.yaml.`);
  }

  // A node_name unfit for file names never refuses the config; namesModeOf cleans it.

  // A node that echoes must be in its own candidate set, or it silently never posts an echo.
  const echoPeers = echoPeersOf(cfg, nodeName);
  if (cfg.echo !== false && echoRank(nodeName, echoPeers, '') === 0) {
    throw new Error(`boot: node_name "${nodeName}" is not in the 👂 echo peer set [${echoPeers.join(', ')}] — a node that echoes must appear in transcription_service.echo.peer_priority (or the legacy echo_priority / peer_nodes), else it would never echo (${CONFIG_FILE}). Add "${nodeName}" to the list, or set echo:false to opt out.`);
  }
}

export async function boot({
  readConfig = readConfigSync,
  scryptCost = undefined,   // the app limb's password hash cost ({ N, r, p }); unset = the real one
  readConfigHash = configContentHashSync,   // config.yaml content hash, null while absent or malformed
  startBridge = null,   // createBeeperBridgePort's `start` seam (null = real Beeper)
  startTelegram = null,   // the Telegram limb's `start` seam (null = real Bot API)
  makeSession = (opts) => (opts.sandboxed ? createSandboxCliSession(opts) : createBrainSession(opts)),   // session factory; sandboxed runs the ccode session through setup/sandbox-logon-launcher.ps1
  warmMemory,   // warm-sessions.mjs memoryNow; unset = the host's
  loadState = null, writeState = null,// conv-state IO (null = real CONV_YAML_PATH)
  io = {},   // fs seam {appendFile,mkdir,existsSync,rename}; tests stay off the profile
  log = { line: stderrLine },   // stderr sink
  now = () => Date.now(),
  // Every heartbeat cadence rides on the tick, so tickMs must be finer than the finest one.
  tickMs = 30_000,
  aliveMs = 0,   // >0: beat the alive file the daemon's wedge check reads
  setPriority,   // os.setPriority seam
  spawn: spawnFn = spawn,   // spawn seam for command beats
  reapPort: reapPortFn = reapPort,   // port-killer seam: a test must never reach a live server
  // The only network call boot makes before the bridge exists: finds which port an install is on.
  probeEndpoint: probeEndpointFn = probeBeeperEndpoint,
  // Worker-role seams: tests must not spawn servers or bind ports.
  startWhisperServer: startWhisperServerFn = startWhisperServer,
  startTranscriptorServer: startTranscriptorServerFn = startTranscriptorServer,
  startSynthesizerServer: startSynthesizerServerFn = startSynthesizerServer,
  createFrontDoor: createFrontDoorFn = createFrontDoor,   // limbs.app.front_door's Caddy

  ingest = true,   // watch EGPT_HOME/state/ingest for /restart, /upgrade, /rewind
  reconcileRooms = ingest ? reconcileRoomFiles : null,   // room file names follow the sync switch
  createKnowledge: createKnowledgeFn = ingest ? createKnowledge : null,   // handoffs and memory mirrored for sync.knowledge
  createSyncthing: createSyncthingFn = ingest ? createSyncthing : null,   // config sync's Syncthing
  exit = (code) => process.exit(code),// how a lifecycle command leaves (the daemon respawns on 42/43/44)
  setInterval: setIntervalFn = globalThis.setInterval,   // tick-timer seam
  clearInterval: clearIntervalFn = globalThis.clearInterval,
  setTimeout: setTimeoutFn = globalThis.setTimeout,   // timer seam for the STOP warning's cap
  fetch: fetchFn = (...a) => globalThis.fetch(...a),   // /book calendar feed and SES seam
  cliHost = connectCliHost(),   // the daemon holding claude sessions; null = this spine spawns them
  session1 = String(process.env.EGPT_SESSION1 ?? '').trim() === '1',   // running under the Session 1 daemon (setup/session1-daemon-launcher.vbs)
  successorWaiting = () => heldExclusive(join(EGPT_HOME, 'state', 's1.claim')),   // the Session 1 daemon waits for this profile
  backgroundFile = null,   // state/background.json when ingest is off (tests)
  lagProbe: lagProbeIn = null,   // a bench injects one to read step timings
} = {}) {
  // Kill switch, checked before the config is read so it wins over a broken one. Exit code 0:
  // the daemon does not respawn (src/daemon-runtime.mjs), so the service stays down.
  if (stopFilePresent(STOP_FILE)) {
    log.line?.(`[boot] ${STOP_FILE} exists — egpt refuses to start. Delete the file to start again:  rm ${STOP_FILE}`);
    exit(CLEAN_EXIT_CODE);
    return null;
  }
  raiseSelfToNormal({ setPriority, onLog: (m) => log.line?.(`[boot] ${m}`) });
  // One stop switch for the spine's tick and the chat safe word. A failed write never prevents
  // the stop. `stopping` latches it: the tick can fire while the warning is being posted.
  let stopping = false;
  const stopSwitch = {
    present: () => stopFilePresent(STOP_FILE),
    pull: async (why = {}) => {
      if (stopping) return;
      stopping = true;
      // Warn in the chat STOP came from, over the connection that reaches it. Capped at 3s so a
      // wedged POST cannot hold the stop, and it skips the send guard: the stop never queues behind
      // the flood it ends. sayOnce is declared below and read at call time.
      if (why.chatId) {
        try {
          await Promise.race([
            sayOnce({ chatId: why.chatId, text: `🛑 STOP received — egpt is stopping (the service will not respawn).\nTo start it again:  rm ${STOP_FILE}`, opts: { bypassLoopGuard: true }, what: 'stop' }),
            new Promise((r) => setTimeoutFn(r, 3000)),
          ]);
        } catch (e) { log.line?.(`[stop] could not post the warning (${e?.message ?? e}) — stopping anyway`); }
      }
      try { writeStopFile({ ...why, at: new Date(now()).toISOString() }, STOP_FILE); }
      catch (e) { log.line?.(`[stop] could NOT write ${STOP_FILE} (${e?.message ?? e}) — stopping anyway, but this node will start again`); }
      log.line?.(`[stop] egpt stopping — ${STOP_FILE}. Delete the file to start again:  rm ${STOP_FILE}`);
      exit(CLEAN_EXIT_CODE);
    },
  };

  // Swapped by applyConfig when no restart-only key changed: read through getConfig() or `cfg`
  // at use time.
  // A text saved from the app's advanced page that the node did not start with is taken back before it is read.
  const edits = createConfigReturn({ files: { config: CONFIG_YAML_PATH, conversations: CONV_YAML_PATH }, stateFile: join(EGPT_HOME, 'state', 'config-edit.json'), now, log: (m) => log.line?.(`[config-return] ${m}`) });
  edits.start();
  let cfg = readConfig() ?? {};
  if (edits.trying('config')) {
    try { assertConfig(cfg); } catch { if (edits.refused('config')) cfg = readConfig() ?? {}; }
  }
  const configBootHash = readConfigHash();
  const getConfig = () => cfg;
  // Log-channel lines are config.yaml `system_messages.<kind>`: unset = built-in text, blank = null.
  const nodeName = () => getConfig()?.node_name ?? '?';
  const logMsg = (kind, vars = {}) => logLine(getConfig(), kind, { node: nodeName(), ...vars });

  // Unset default_time_zone keeps transcripts in UTC (resolveTimeZone would pick the machine's).
  const transcriptTimeZone = cfg.default_time_zone
    ? resolveTimeZone(cfg.default_time_zone, { onLog: (m) => log.line?.(`[boot] ${m}`) })
    : null;

  // state/spine.pid is identity, written once (read by src/daemon-singleton.mjs); liveness is the
  // mtime of state/alive.txt.
  try {
    await mkdir(join(EGPT_HOME, 'state'), { recursive: true });
    await writeFile(join(EGPT_HOME, 'state', 'spine.pid'), String(process.pid), 'utf8');
  } catch (e) { log.line?.(`[boot] spine.pid write failed: ${e?.message ?? e}`); }
  // state/draining.json exists exactly while /upgrade or /restart waits for turns in flight
  // (setup/upgrade.ps1 reads it). One left by a crash is removed here.
  const drainingFile = join(EGPT_HOME, 'state', 'draining.json');
  try { await unlink(drainingFile); } catch {  }

  // Seeds profile templates, copy-if-missing. Real node only (ingest), never fatal.
  if (ingest) { try { seedSkeletons({ onLog: (m) => log.line?.(`[seed] ${m}`) }); } catch (e) { log.line?.(`[boot] seed failed: ${e?.message ?? e}`); } }

  assertConfig(cfg);
  const agents = () => cfg.agents ?? {};
  for (const line of configWarnings(cfg)) log.line?.(`[boot] ${line}`);
  for (const line of parseTimelines(cfg).problems) log.line?.(`[boot] ${line}`);
  const node_name = String(cfg.node_name ?? '').trim();   // asserted non-empty
  // Node-named room files (namesModeOf) are independent of Syncthing; `sync` only decides whether
  // the folders are shared. Files are renamed before any room I/O.
  const namesMode = namesModeOf(cfg);
  const syncMode = syncModeOf(cfg);
  const fileNode = namesMode.node ?? node_name;   // names this node's files and Syncthing devices
  setRoomNode(fileNode, transcriptTimeZone, { sync: namesMode.on });
  if (namesMode.note) log.line?.(`[room-files] ${namesMode.note}`);
  if (namesMode.why) log.line?.(`[room-files] names stay legacy: ${namesMode.why}`);
  if (syncMode.why) log.line?.(`[sync] stays off: ${syncMode.why}`);
  if (reconcileRooms) {
    try { reconcileRooms({ egptHome: EGPT_HOME, node: fileNode, sync: namesMode.on, known: knownNodeNames(cfg), timeZone: transcriptTimeZone, log: (m) => log.line?.(`[room-files] ${m}`) }); }
    catch (e) { log.line?.(`[room-files] ${e?.message ?? e}`); }
  }

  // body_emoji and display name come from the agents registry, keyed by the being.
  const bodyEmojiOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.body_emoji) ? a.body_emoji : '🐶';
  };
  // The display name is `name:`, never the map key: the key identifies sessions, threads and
  // transcripts. With no `name` it renders empty (boot warns below).
  const labelOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.name) ? String(a.name) : '';
  };
  // agents.<name>.public: the lead sees only the being's reply text.
  const isPublicAgent = (being) => agents()[String(being ?? '').toLowerCase()]?.public === true;
  for (const [k, a] of Object.entries(agents())) {
    if (a && typeof a === 'object' && a.configuration && !a.name) {
      log.line?.(`[boot] agent '${k}' runs turns but declares no name: -- its replies will stamp blank. Add name: to config.yaml.`);
    }
  }
  // The inner signature wrap of a being's reply (the bridge's is the outer): agent, else node, else ''.
  const agentSignatureOpenOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.agent_signature_open != null) ? a.agent_signature_open : (cfg.agent_signature_open ?? '');
  };
  const agentSignatureCloseOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.agent_signature_close != null) ? a.agent_signature_close : (cfg.agent_signature_close ?? '');
  };
  // Restart-only: no config swap moves it.
  const beeperBlock = beeperBlockOf(cfg, { onDeprecated: (m) => log.line?.(`[bridge] ${m}`) });
  // The connections under `beeper:`: every key whose value is a block.
  const declaredConnections = (() => {
    const b = beeperBlock;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return [];
    return Object.keys(b).filter((k) => k !== 'auto_update' && b[k] && typeof b[k] === 'object');   // auto_update is Beeper's own updates, not a connection
  })();
  // The connection an agent that names none speaks on: `beeper.use`, verbatim; else `secondary`
  // (so the primary does not speak when a secondary exists); else `primary`; else the only one
  // declared; else null = beeper_token / BEEPER_ACCESS_TOKEN. A fresh one-account clone needs no
  // selector.
  const nameDerivedConnection = (() => {
    if (declaredConnections.includes('secondary')) return 'secondary';
    if (declaredConnections.includes('primary')) return 'primary';
    if (declaredConnections.length === 1) return declaredConnections[0];
    return null;
  })();
  const defaultConnection = (() => {
    const b = beeperBlock;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
    if (b.use != null) return b.use;
    return nameDerivedConnection;
  })();
  // Output only: the connection this agent's sends ride (`use:`, else the alias
  // `beeper_connection:`, else the default). Nothing here moves the node's ear.
  const outboundOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    if (!a || typeof a !== 'object') return defaultConnection;
    return a.use || a.beeper_connection || defaultConnection;
  };

  // The one conv-state pair every service gets: a room's `agents:` live in config/rooms.yaml, other
  // surfaces' in config/conversations.yaml (conversations-state routes it).
  const _loadState = loadState ?? (() => readConvState(CONV_YAML_PATH));
  const _writeState = writeState ?? ((s) => writeConvState(CONV_YAML_PATH, s));

  // The room rung of an entity's config, from config/rooms.yaml by `<surface>/<slug>`; {} if unreadable.
  const readEntityConfig = async (_dir, ns) => {
    try { return (await readRoomConfig(ns)) ?? {}; } catch { return {}; }
  };

  // The one config resolver (config.yaml < conversations.yaml < the entity's, nearest wins);
  // brainpool, transcription and the heartbeat loader read it.
  const configResolver = createConfigResolver({
    getConfig, loadRegistry: _loadState, listEntityDirs, readEntityConfig,
    // <entity>/heartbeats/*.yaml, a being's own beats; <name>.<node>.yaml runs only on <node>. With
    // sync on, a plain beat is first marked with this node's name, or it would run on every node.
    readEntityBeats: (dir, o) => {
      const cfgNow = getConfig();
      if (syncModeOf(cfgNow).on) markPlainBeats(join(dir, HEARTBEATS_DIR), cleanNodeName(cfgNow.node_name), knownNodeNames(cfgNow), o.onLog);
      return readHeartbeatFiles(dir, { ...o, own: ownNodeNamesOf(cfgNow), known: knownNodeNames(cfgNow) });
    },
    stamp: (loadState || writeState) ? null : () => configInputsStamp({ files: [CONV_YAML_PATH, roomsFilePath(), agentsFilePath()] }),
    egptHome: EGPT_HOME, io: { writeFile, mkdir },
    onLog: (m) => log.line?.(`[config] ${m}`),
  });

  // The one contact resolver, so rename self-heal runs for every chat lookup.
  // Two chats found in one folder are reported to admin_channel.
  const contacts = createContacts({ loadState: _loadState, writeState: _writeState, io, onLog: (m) => log.line?.(`[contacts] ${m}`),
    movesDir: FOLDER_MOVES_DIR, rekeyBeats: (from, to) => heartbeatLoader.rekey(from, to),
    // two chats found in one folder: once to admin_channel, like sync_refused
    onMixedFolder: ({ surface, slug, chatId, other }) => {
      const line = logMsg('folder_mixed', { folder: `${surface}/${slug}`, chat: chatId, other });
      if (line) Promise.resolve().then(() => noticeToChannel({ configKey: 'admin_channel', text: line, what: 'sync', tag: 'contacts' })).catch((e) => log.line?.(`[contacts] ${e?.message ?? e}`));
    },
    // Never rename a folder mid-turn: a turn in flight or queued, or background work, keeps it.
    warm: { keyOf: (being, ev) => brain.warmKey(being, ev), busy: (key) => pool.pending(key) > 0 || pool.background(key).length > 0, evict: (being, ev) => brain.evict(being, ev) },
    // A chatbox with unique_title refuses a new chat whose title another chat holds.
    uniqueTitleOf: (surface, chatId) => surface === 'http' && chatboxesOf(getConfig())[httpClientOf(chatId)]?.unique_title === true });

  // The one conversation-room resolver: /members writes and the relay reads through it, so they
  // cannot diverge. It also resolves rooms (surface `room`, chatId = the name).
  const resolveConvRoom = async (surface, chatId) => {
    const slug = await contacts.resolve(surface, chatId);
    return slug ? Room.forChat(surface, slug) : null;
  };

  // Shared by the relay's fan-out and the identity scope, so tunnel and identity cannot disagree
  // about a membership.
  const memberResolver = createMemberResolver({ resolveConvRoom, loadState: _loadState });

  // Voice and video transcription: config.transcription_service's fallback chain.
  const tx = createTranscription({ getConfig, resolveConfig: configResolver.configFor, onLog: (m) => log.line?.(`[transcribe] ${m}`) });
  const vx = createVoiceSynthesis({ getConfig, onLog: (m) => log.line?.(`[synthesize] ${m}`) });

  // Reap an orphaned resident whisper-server (real node only). STRAY_WHISPER_REAP spares one a
  // service owns; what keeps serving is watched (adopt only), so the cli rung does not load a
  // second model.
  let whisperWatch = null;
  if (ingest) {
    tx.boot();
    const wport = whisperPortOf(cfg);
    if (shouldReapStrayWhisper(cfg)) {
      const killed = reapPortFn(wport, (m) => log.line?.(`[whisper-reap] ${m}`), STRAY_WHISPER_REAP);
      log.line?.(`[whisper-reap] no resident whisper-server configured on this node — reaped strays on :${wport} (killed ${killed})`);
      whisperWatch = Promise.resolve()
        .then(() => startWhisperServerFn({ adoptOnly: true, host: '127.0.0.1', port: wport, onLog: (m) => log.line?.(`[whisper-watch] ${m}`) }))
        .catch((e) => { log.line?.(`[whisper-watch] could not watch :${wport}: ${e?.message ?? e}`); return null; });
    } else {
      log.line?.(`[whisper-reap] this node runs a resident whisper-server — leaving :${wport} untouched`);
    }
  }

  // Transcriptor worker role (transcriptor.enabled): serves the signed POST /v1/transcribe, with a
  // resident whisper-server if configured. Not awaited: model load can take 120s and must not
  // stall the tick.
  const transcriptorWorker = createTranscriptorWorker({
    getConfig,
    startWhisperServer: startWhisperServerFn,
    startTranscriptorServer: startTranscriptorServerFn,
    stateDir: join(EGPT_HOME, 'state'),
    onLog: (m) => log.line?.(`[transcriptor] ${m}`),
  });
  if (ingest) transcriptorWorker.start();

  // Synthesizer worker role (synthesizer.enabled): the signed POST /v1/synthesize (piper, ffmpeg).
  const synthesizerWorker = createSynthesizerWorker({
    getConfig,
    startSynthesizerServer: startSynthesizerServerFn,
    onLog: (m) => log.line?.(`[synthesizer] ${m}`),
  });
  if (ingest) synthesizerWorker.start();

  // The node's wake words, for the limbs' own mention flag and picker guard. Which being takes a
  // line is the router's decision.
  const wakeWords = [];
  const voiceWakeWords = [];   // voice_handles, matched at the start of a transcript
  // A reply to a voice note that is only a local being's name reads the note back and wakes nobody.
  const replyWakeWords = [];
  const wakeSetsOf = (map) => {
    const all = Object.entries(map).filter(([n, a]) => a && typeof a === 'object' && !n.startsWith('_'));
    const local = all.filter(([n, a]) => isLocalAgent(n, a));
    return {
      wakeWords: [...new Set([...addressableTokens(map), ...all.flatMap(([, a]) => fallbackWake(a)?.handles ?? [])])],
      voiceWakeWords: [...new Set(all.flatMap(([, a]) => voiceWakeTokens(a)))],
      replyWakeWords: [...new Set(local.flatMap(([n, a]) => [...wakeTokens(n, a), ...(fallbackWake(a)?.handles ?? []), ...voiceWakeTokens(a)]))],
    };
  };
  // Refilled in place on a config swap: the limbs hold these arrays.
  const fillWakeWords = () => {
    const s = wakeSetsOf(agents());
    wakeWords.splice(0, Infinity, ...s.wakeWords);
    voiceWakeWords.splice(0, Infinity, ...s.voiceWakeWords);
    replyWakeWords.splice(0, Infinity, ...s.replyWakeWords);
  };
  fillWakeWords();
  // One chat's sets when its entry overrides handles; null = the node's.
  const wakeWordsIn = async (network, chatId) => {
    const base = agents();
    const here = agentsInChat(base, await _loadState(), surfaceOf(network), chatId);
    return here === base ? null : wakeSetsOf(here);
  };
  // dispatch.address_without_at (default true). One value for both limbs and the router, so they
  // agree on whether `d hola` is an address.
  const addressWithoutAt = cfg.dispatch?.address_without_at !== false;
  // A note older than this is transcribed and logged, never echoed (resync backlog).
  const echoMaxAgeMs = Number.isFinite(cfg.echo_max_age_ms) ? cfg.echo_max_age_ms : 3_600_000;
  const peerNodes = Array.isArray(cfg.peer_nodes) ? cfg.peer_nodes : [];

  // 👂 echo: nodes sharing an account all hear a note; rendezvous hashing over the sha256 of its
  // audio bytes picks who posts (a Beeper message id is node-local and would diverge). Lower ranks
  // take over only if higher ones stay silent. echo:false = rank 0, never post.
  const echoCfg = cfg.transcription_service?.echo ?? {};
  const echoPeers = echoPeersOf(cfg, node_name);
  // `method` only warns: an unknown one still boots on HRW.
  if (echoCfg.method != null && String(echoCfg.method).toLowerCase() !== 'hrw') {
    log.line?.(`[echo] transcription_service.echo.method "${echoCfg.method}" not recognized — using hrw`);
  }
  // Failover step per rank. Generous on purpose: a slow winner looks like a dead one, and taking
  // over early posts a double 👂.
  const echoTimeoutMs = Number.isFinite(echoCfg.timeout_ms) ? echoCfg.timeout_ms
    : Number.isFinite(cfg.echo_timeout_ms) ? cfg.echo_timeout_ms : 20_000;
  // Word overlap above which an existing reply covers a note, so this node does not echo it.
  const coverageThreshold = Number.isFinite(cfg.echo_coverage_similarity) ? cfg.echo_coverage_similarity : 0.6;
  const echoPlan = cfg.echo === false
    ? () => ({ rank: 0, winner: false })
    : (noteKey) => { const rank = echoRank(node_name, echoPeers, noteKey); return { rank, winner: rank === 1 }; };

  // Per-surface config, from `networks.<surface>` or a top-level block; admin_chat_ids is a list.
  const surfaceCfg = (surface) => {
    const raw = (cfg.networks?.[surface] && typeof cfg.networks[surface] === 'object') ? cfg.networks[surface]
              : (cfg[surface] && typeof cfg[surface] === 'object') ? cfg[surface]
              : {};
    const admin_chat_ids = adminChatIdsOf(cfg, surface);
    const allowed_users = ownersOf(cfg, surface);
    return { ...raw, admin_chat_ids, allowed_users };
  };
  // Self: the operator's command channel, the first whatsapp admin chat.
  const selfChatId = () => surfaceCfg('whatsapp').admin_chat_ids[0] ?? null;
  // Where the lifecycle announce lands: the first admin chat of whatsapp, telegram, then any
  // surface. Only the announce widens; everything else uses selfChatId.
  const announceChatId = () => {
    for (const s of new Set(['whatsapp', 'telegram', ...Object.keys(cfg.networks ?? {})])) {
      const id = surfaceCfg(s).admin_chat_ids[0];
      if (id != null) return id;
    }
    return null;
  };
  // The "stop" safe word is honoured only here. The surface check matters: a shell frame sets its
  // own chatId and is authorized. No Self configured: false (use the STOP file).
  const isSelfChat = (ev) => {
    const self = selfChatId();
    if (!self || ev?.surface !== 'whatsapp') return false;
    return shortChatId(ev?.chatId) === shortChatId(self);
  };
  // A connection's endpoint: token, Desktop URL, and owner_node. Only the owner node wakes on a
  // connection; every node may send on it; no owner = every node wakes.
  const wsFromBase = (base) => {
    if (!base) return undefined;
    // ws_url from base_url. Unparseable: undefined, the bridge's default.
    try { const u = new URL(base); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; u.pathname = '/v1/ws'; u.search = ''; u.hash = ''; return u.toString(); }
    catch { return undefined; }
  };
  // Beeper Desktop binds the first free port from 23373, so ports follow start order. A token
  // belongs to one install (others answer 401), so account + token is enough and the port is
  // probed for; `base_url` pins one and skips the probe. A wrong pin only shows as 401s.
  // `endpoints:` is deprecated but read: (base_url, token) candidates, first 200 wins.
  const candidatesOf = (acct) => (Array.isArray(acct?.endpoints) && acct.endpoints.length ? acct.endpoints : null);
  const connectionBlock = (name) => {
    const b = beeperBlock;
    return name && b && typeof b === 'object' && b[name] && typeof b[name] === 'object' ? b[name] : null;
  };
  // owner_node and networks belong to the connection, never to a candidate.
  const endpointOf = (src, acct) => {
    const baseUrl = src?.base_url ?? undefined;
    return {
      token: src?.token ?? cfg.beeper_token ?? process.env.BEEPER_ACCESS_TOKEN,
      baseUrl,
      wsUrl: src?.ws_url ?? wsFromBase(baseUrl),
      ownerNode: acct?.owner_node ?? null,
      networks: acct?.networks == null ? null : [acct.networks].flat().map(String),   // the bridge's `networks` scope; null = every network
    };
  };
  // Filled by the resolution pass below, so endpointFor stays synchronous for the hot path.
  const resolvedByConnection = new Map();
  const endpointFor = (name) => {
    if (resolvedByConnection.has(name)) return resolvedByConnection.get(name);
    const acct = connectionBlock(name);
    // Unresolved: the first candidate.
    return endpointOf(candidatesOf(acct)?.[0] ?? acct, acct);
  };
  const tokenFor = (name) => endpointFor(name).token;

  // Which connections this node listens on. Ingest and output are separate answers, and no
  // agent's `use:` moves the ear. In order:
  //   1. every connection whose owner_node names this node (several ears must be declared, or one
  //      line gets answered twice)
  //   2. `primary`
  //   3. the only connection declared
  //   4. the default output connection
  // Never an ear: `primary_gui` (the operator's own Beeper window, a second install of an account),
  // a connection owned by another node, or one whose account or token an ear already holds.
  const INGEST_NEVER_BY_NAME = new Set(['primary_gui']);
  const isOwnNode = (owner) => !owner || ownNodeNamesOf(cfg).has(String(owner).trim().toLowerCase());
  // Two connections with one `account:` are two installs of it: same rooms, same ids.
  const accountOf = (name) => String(connectionBlock(name)?.account ?? '').trim().toLowerCase();
  const inboundConnections = (() => {
    // No connections declared: the one unnamed bridge (beeper_token) is the ear.
    if (!declaredConnections.length) return [null];
    const claimed = declaredConnections.filter((n) => connectionBlock(n)?.owner_node && isOwnNode(connectionBlock(n).owner_node));
    const pool = claimed.length ? claimed
      : declaredConnections.includes('primary') ? ['primary']
      : declaredConnections.length === 1 ? declaredConnections
      : connectionBlock(defaultConnection) ? [defaultConnection]
      : [];
    const seenAccount = new Set();
    const seenToken = new Set();
    const ears = [];
    for (const n of pool) {
      const acct = connectionBlock(n);
      if (INGEST_NEVER_BY_NAME.has(n)) {
        log.line?.(`[bridge] connection '${n}' is NEVER an ear — that name means the operator's own Beeper window, a second install of an account another connection already is, and ingesting there would hear every message twice. It is still dialled if an agent speaks on it. To make this install the ear, name it 'primary'.`);
        continue;
      }
      if (!isOwnNode(acct?.owner_node)) continue;
      const account = String(acct?.account ?? '').trim().toLowerCase();
      const token = String(endpointFor(n).token ?? '');
      if ((account && seenAccount.has(account)) || (token && seenToken.has(token))) {
        log.line?.(`[bridge] connection '${n}' is the same Beeper account as an ear this node already claimed — dialling it as a second ear would hear every message twice, so it is held for outbound only`);
        continue;
      }
      if (account) seenAccount.add(account);
      if (token) seenToken.add(token);
      ears.push(n);
    }
    return ears;
  })();
  // A node with no ear still boots (the config can be fixed live), but says so.
  if (declaredConnections.length && !inboundConnections.length) {
    log.line?.(`[bridge] beeper: declares ${declaredConnections.map((n) => `'${n}'`).join(', ')} but this node resolves no INGEST connection — nothing survives the ear rules (owner_node naming this node, then 'primary', then a lone connection, then the default output connection). THIS NODE HEARS NOTHING: every bridge it opens is outbound-only. Name one connection 'primary', or put owner_node: ${node_name || '<this node>'} on the one this node should wake on.`);
  }
  // Which account is the ear is a per-chat fact: a connection the node's ear is absent from must
  // wake, or a DM to the second account is lost. The two are made mutually exclusive at the
  // bridge, so nothing is dispatched twice and nothing deduplicates. Excluded: a node with no
  // ear, another node's connection, `primary_gui`, and a second install of an ear's account (its
  // roster entry for itself has no phone, so "is the ear here?" would answer no every time).
  const perChatEars = new Set(!inboundConnections.length ? [] : declaredConnections.filter((n) => (
    !inboundConnections.includes(n)
    && !INGEST_NEVER_BY_NAME.has(n)
    && isOwnNode(connectionBlock(n)?.owner_node)
    && !(accountOf(n) && inboundConnections.some((ear) => accountOf(ear) === accountOf(n)))
  )));
  // `beeper.use` only selects the default mouth. Said when it overrides the name-derived one.
  if (beeperBlock?.use != null && nameDerivedConnection && nameDerivedConnection !== beeperBlock.use) {
    log.line?.(`[bridge] beeper.use names '${beeperBlock.use}' — it selects this node's DEFAULT MOUTH and nothing else: ingest (${inboundConnections.map((n) => `'${n}'`).join(', ') || 'NOTHING'}) is decided without it, and so is any chat that mouth cannot reach. Remove it and the default mouth becomes '${nameDerivedConnection}', this node hears on exactly the same connection it hears on now, and every chat only ${inboundConnections.map((n) => `'${n}'`).join(' / ') || 'the ear'} can reach — the Self-DM included — is still answered there.`);
  }
  // The ear that wakes an agent, for the router's connection gate: its mouth if that is one of the
  // node's ears, else the first ear, or one line in a chat two ears share wakes it twice. An
  // arrival on a per-chat ear is the only one there will be, so it wins.
  const inboundOf = (being, arrivedOn = null) => {
    if (arrivedOn && perChatEars.has(arrivedOn)) return arrivedOn;
    const mouth = outboundOf(being);
    return inboundConnections.includes(mouth) ? mouth : (inboundConnections[0] ?? null);
  };

  // Beeper takes the first free port from 23373; ten leaves headroom. The scan is concurrent.
  const DISCOVERY_PORTS = Array.from({ length: 10 }, (_, i) => 23373 + i);
  // Bounds the whole scan.
  const DISCOVERY_TIMEOUT_MS = 750;

  // An install that has answered on no port for INSTALL_GONE_MS gets one line in log_to_group,
  // and one when it is back.
  const INSTALL_GONE_MS = 5 * 60_000;
  const installGone = new Map();   // connection → { since, said }
  const noteInstall = (name, url) => {
    const g = installGone.get(name);
    const say = (kind, vars) => { const text = logMsg(kind, vars); if (text) Promise.resolve(logToGroup(text)).catch(() => {}); };
    if (url) {
      if (g?.said) say('beeper_connection_back', { connection: name, url });
      installGone.delete(name);
    } else if (!g) installGone.set(name, { since: now(), said: false });
    else if (!g.said && now() - g.since >= INSTALL_GONE_MS) {
      g.said = true;
      say('beeper_connection_gone', { connection: name, minutes: Math.round((now() - g.since) / 60_000) });
    }
  };
  // The base_url of the install the token was minted on (the lowest port answering 200), or null.
  // Never throws; never log the token, only its length.
  const discoverBaseUrl = async (name, token) => {
    const urls = DISCOVERY_PORTS.map((p) => `http://127.0.0.1:${p}`);
    const results = await Promise.all(urls.map(async (url) => {
      try { return { url, r: await probeEndpointFn(url, token, { timeoutMs: DISCOVERY_TIMEOUT_MS }) }; }
      catch (e) { return { url, r: { ok: false, status: 0, error: e?.message ?? String(e) } }; }
    }));
    const hits = results.filter(({ r }) => r?.ok);   // results keep port order
    noteInstall(name, hits[0]?.url ?? null);
    if (!hits.length) {
      log.line?.(`[bridge] connection '${name}': NO install on 127.0.0.1:${DISCOVERY_PORTS[0]}-${DISCOVERY_PORTS[DISCOVERY_PORTS.length - 1]} answers this connection's token (${String(token).length} chars) — the install it was minted on is not running, or the token was revoked. Falling back to the bridge default; every reconnect asks again.`);
      return null;
    }
    if (hits.length > 1) log.line?.(`[bridge] connection '${name}': ${hits.length} installs answered 200 to the SAME token (${hits.map((h) => h.url).join(', ')}) — a token is supposed to belong to exactly one install; taking the lowest port`);
    log.line?.(`[bridge] connection '${name}' → ${hits[0].url} — 200, this install answers to this connection's token`);
    return hits[0].url;
  };

  // Connections declared but none selected would leave the bridge inert: say why, and boot.
  if ((declaredConnections.length || beeperBlock?.use != null) && !connectionBlock(defaultConnection)) {
    log.line?.(beeperBlock?.use != null
      ? `[bridge] beeper.use names '${beeperBlock.use}' but there is no '${beeperBlock.use}:' block under beeper: — NO connection resolved, so this node has no outbound of its own; falling back to beeper_token / BEEPER_ACCESS_TOKEN, and the bridge is inert if neither is set`
      : `[bridge] beeper: declares ${declaredConnections.map((n) => `'${n}'`).join(', ')} but none is named 'secondary' or 'primary' and no 'use:' picks one — NO connection resolved, so this node has no outbound of its own; falling back to beeper_token / BEEPER_ACCESS_TOKEN, and the bridge is inert if neither is set`);
  }

  // Resolve each connection once, before any endpoint is asked for: the ears and every one an
  // agent speaks on. A 401 means a different install serves that port. Nothing alive: keep the
  // configured endpoint, never refuse to boot (Beeper may just be slow to start).
  for (const name of new Set([...inboundConnections, ...Object.keys(agents()).map((being) => outboundOf(being))])) {
    const acct = connectionBlock(name);
    const candidates = candidatesOf(acct);
    if (candidates) {
      log.line?.(`[bridge] connection '${name}' declares endpoints: — DEPRECATED, replace the whole list with the account + token it repeats and the port is discovered`);
      let won = null;
      for (const c of candidates) {
        const ep = endpointOf(c, acct);
        const r = await probeEndpointFn(ep.baseUrl, ep.token, { timeoutMs: 2000 });
        if (r?.ok) {
          log.line?.(`[bridge] connection '${name}' → ${ep.baseUrl} — 200, this install answers to this candidate's token`);
          won = ep;
          break;
        }
        if (r?.status === 401) log.line?.(`[bridge] connection '${name}': ${ep.baseUrl} answered 401 — a DIFFERENT install is serving that port, trying the next candidate`);
        else log.line?.(`[bridge] connection '${name}': ${ep.baseUrl} did not answer (${r?.status || r?.error || 'nothing there'}) — trying the next candidate`);
      }
      if (!won) {
        won = endpointOf(candidates[0], acct);
        log.line?.(`[bridge] no live endpoint for connection '${name}' — falling back to ${won.baseUrl}`);
      }
      resolvedByConnection.set(name, won);
      continue;
    }
    // Only a named block is discovered; the legacy token keeps meaning the bridge default.
    if (!acct) continue;
    const ep = endpointOf(acct, acct);
    if (ep.baseUrl || !ep.token) continue;   // pinned: no discovery; tokenless: nothing to ask with
    // An install can change port while running; the bridge calls this before each redial.
    const rediscover = async () => {
      const url = await discoverBaseUrl(name, ep.token);
      return url ? { baseUrl: url, wsUrl: ep.wsUrl ?? wsFromBase(url) } : null;
    };
    const found = await discoverBaseUrl(name, ep.token);
    resolvedByConnection.set(name, { ...ep, ...(found ? { baseUrl: found, wsUrl: ep.wsUrl ?? wsFromBase(found) } : {}), rediscover });
  }

  // One outbound ceiling for the whole node, built before any port so every limb is wrapped by it
  // (src/loop-guard.mjs). Over it the node stops, through the same stopSwitch; fire-and-forget,
  // since a send must not wait on the stop it caused. 18 per 10s leaves room for a mesh
  // reply-mirror, which bills as a message.
  const loopGuard = loopGuardConfig(cfg, { onDeprecated: (m) => log.line?.(`[loop_guard] ${m}`) });
  const sends = loopGuard.outbound;
  const sendGuard = createSendGuard({
    messages: Number.isFinite(sends.messages) ? sends.messages : 18,
    windowMs: Number.isFinite(sends.window_ms) ? sends.window_ms : 10_000,
    edits: Number.isFinite(sends.edits) ? sends.edits : 4_000,
    chatMessages: Number.isFinite(sends.chat_messages) ? sends.chat_messages : 5,
    chatWindowMs: Number.isFinite(sends.chat_window_ms) ? sends.chat_window_ms : 3_000,
    chatSimilarCount: Number.isFinite(sends.chat_similar_count) ? sends.chat_similar_count : 5,
    chatSimilarWindowMs: Number.isFinite(sends.chat_similar_window_ms) ? sends.chat_similar_window_ms : 2_000,
    chatSimilarRatio: Number.isFinite(sends.chat_similar_ratio) ? sends.chat_similar_ratio : 0.85,
    chatBurstCount: Number.isFinite(sends.chat_burst_count) ? sends.chat_burst_count : 10,
    chatBurstWindowMs: Number.isFinite(sends.chat_burst_window_ms) ? sends.chat_burst_window_ms : 2_000,
    onLog: (m) => log.line?.(`[loop_guard] ${m}`),
    writeState: (s) => { writeFile(join(EGPT_HOME, 'state', 'loop-guard.json'), `${JSON.stringify(s, null, 2)}\n`, 'utf8').catch(() => {}); },
    onTrip: (t) => { Promise.resolve(stopSwitch.pull({ reason: `loop_guard: ${t.reason}`, who: 'loop_guard', where: 'outbound' })).catch(() => {}); },
  });
  // The deaf-bridge detector: a message sent with Telegram's own API must come back over the
  // Beeper socket, else the socket is redialled. Off without a bot token and chat id.
  // Details: CONFIG_SCHEMA.ear_probe.
  const earRaw = cfg.ear_probe;
  const earCfg = (earRaw && typeof earRaw === 'object') ? earRaw : {};
  const earOff = earRaw === false || earCfg.every === false || earCfg.every === 0;
  const earTg = (earCfg.telegram && typeof earCfg.telegram === 'object') ? earCfg.telegram : {};

  // The one transcript reader (voice-note reuse, mode:accum). It resolves the file through
  // contacts.transcriptTarget, as the writer does, so a /join side-room reads its own
  // transcript-<key>.md and never the original's.
  const readTranscript = async (chatID, { chatName, network } = {}) => {
    const t = await contacts.transcriptTarget(surfaceOf(network), chatID, { chatName });
    if (!t) return null;
    return await (io.readFile ?? readFile)(t.path, 'utf8').catch(() => null);
  };
  const roomDirOf = (chatID, { chatName, network } = {}) => contacts.folderOf(surfaceOf(network), chatID, { chatName });
  // The reply_in_side_group pair is one conversation, so mode:accum joins both transcripts in time
  // order; null otherwise, and the spine uses readTranscript's text.
  const readAccum = createAccumReader({
    contacts, surfaceOf, readFile: io.readFile ?? readFile, stat: io.stat ?? (io.readFile ? null : stat),
    now, timeZone: transcriptTimeZone,
  });

  // One bridge per distinct token. Every option is node-level; only the token varies.
  // The bridges and commands are built before the spine exists, so they read it late: until it is
  // bound there is no resume and no backlog.
  let spineLate = null;
  // Media-flood auto-ban: one instance for every connection and /unban, /bans. The facade folds
  // the network through surfaceOf so /unban can clear what the ear banned.
  const floodBan = createFloodBan({
    file: join(EGPT_HOME, 'state', 'bans.json'),
    count: Number.isFinite(cfg.media_flood?.count) ? cfg.media_flood.count : 5,
    windowMs: Number.isFinite(cfg.media_flood?.window_ms) ? cfg.media_flood.window_ms : 20_000,
    cooldownMs: Number.isFinite(cfg.media_flood?.cooldown_ms) ? cfg.media_flood.cooldown_ms : 600_000,
    neverBan: Array.isArray(cfg.media_flood?.never_ban) ? cfg.media_flood.never_ban : [],
    onLog: (m) => log.line?.(`[media-flood] ${m}`),
  });
  // /ban; `say` and own accounts resolve late (logToGroup is below).
  const banLimb = createBanLimb({
    floodBan,
    wasSentByUs: (chatId, msgId, being) => !!rawBridgeOf(being, chatId)?.wasSentByUs?.(chatId, msgId),
    ownAccounts: () => Object.values(beeperBlockOf(getConfig()) ?? {}).flatMap((x) => [x?.phone, x?.account]).filter(Boolean),
    say: (text) => { log.line?.(`[ban] ${text}`); Promise.resolve().then(() => logToGroup(text)).catch(() => {}); },
  });
  const floodBanForBridge = {
    isBanned: (network, chatId, senderId) => floodBan.isBanned(surfaceOf(network), chatId, senderId),
    observe: (network, chatId, senderId, meta) => floodBan.observe(surfaceOf(network), chatId, senderId, meta),
  };
  // An ear also checks for a burst of new chats ("new" = no conversations.yaml entry).
  const floodBanForEar = (connection) => ({
    ...floodBanForBridge,
    observeChat: async (network, chatId, meta) => {
      const r = floodBan.observeChat(connection, chatId, { ...meta, isNew: !getContact(await _loadState(), surfaceOf(network), chatId) });
      const floodLine = r.notice ? logMsg('media_flood', { details: r.notice }) : null;
      if (floodLine) Promise.resolve().then(() => logToGroup(floodLine)).catch((e) => log.line?.(`[media-flood] burst notice not posted: ${e?.message ?? e}`));
      return r;
    },
  });
  const msgIds = createMsgIdMap({ file: join(EGPT_HOME, 'state', 'msg-ids.jsonl'), timeZone: transcriptTimeZone, onLog: (m) => log.line?.(`[bridge] ${m}`) });
  const sharedBridgeOpts = {
    msgIds,
    floodBan: floodBanForBridge,
    ownReactionTtlMs: () => getConfig()?.dispatch?.own_reaction_ttl_ms,   // live; unset = own-placements.mjs default
    ownReactionCap: () => getConfig()?.dispatch?.own_reaction_cap,
    userName: cfg.whatsapp?.user_name ?? cfg.user_name ?? null,
    // A sender is checked against its own network's allowed_users (ids are per-surface). Empty =
    // deny. Entries may be room ids, so both sides are compared in short form.
    isAllowedUser: (id, network) => surfaceCfg(surfaceOf(network)).allowed_users.map(shortChatId).includes(shortChatId(id)),
    media: cfg.whatsapp?.media ?? {},
    transcribe: tx.transcribe,
    transcribeCfg: tx.cliCfg,
    resolveTranscriptionService: tx.resolveTranscriptionService,// { enabled, postsBack } per chat
    postsBackDelayMs: tx.postsBackDelayMs,
    // Node-level wraps: bridge_signature_* around persona replies and 👂 echoes, transcription_*
    // around the echo. All default ''.
    bridgeSignatureOpen: cfg.bridge_signature_open ?? '',
    bridgeSignatureClose: cfg.bridge_signature_close ?? '',
    nodeName: node_name,   // the invisible, mandatory signature
    plainOf: isPublicAgent,   // agents.<name>.public: no stamp or visible layer
    transcriptionOpen: cfg.transcription_open ?? '',
    transcriptionClose: cfg.transcription_close ?? '',
    wakeWords,   // for the limb's mention flag and picker guard; routing is the router's
    voiceWakeWords,   // matched at the start of a transcript
    replyWakeWords,   // only for the bare-reply readback
    wakeWordsIn,   // (network, chatId) => that chat's sets, or null
    synthesize: vx.synthesize,   // TTS for a bare-name reply to text; null without voice_service
    voice: vx.voice,
    addressWithoutAt,   // dispatch.address_without_at
    // The identities each being's outbound connection reports: an @-mention of one is an address,
    // and it arrives on the ear. Read at call time (the bridges are dialled below).
    speakingIdentities: async () => {
      const mouths = new Set(Object.keys(agents()).map((being) => bridgeByEndpoint.get(endpointKey(endpointFor(outboundOf(being))))));
      const ids = [];
      for (const b of mouths) ids.push(...((await b?.selfIdentities?.()) ?? []));
      return ids;
    },
    echoPlan,   // (audioHash) => { rank, winner }
    echoTimeoutMs,   // failover step per rank (ms)
    coverageThreshold,   // word-token overlap for noteCovered
    roomDirOf,   // chat → its conversation folder
    readTranscript,
    echoMaxAgeMs,   // never echo a note older than this
    resumedAt: () => spineLate?.resumedAt() ?? null,   // last wake from suspend: the backlog cutoff moves up to it
    stateDir: join(EGPT_HOME, 'state'),   // beeper-seen.jsonl etc.
    // The 👂 echo is posted by the limb, below the port, so the limb gets the send guard too.
    echoGate: sendGuard.gate,
    // Both telegram fields are required, else the probe never runs.
    earProbeTelegram: (earTg.token && earTg.chat_id != null) ? { token: earTg.token, chatId: earTg.chat_id } : null,
    earProbeEveryMs: earOff ? 0 : (parseFrequency(earCfg.every) ?? 30 * 60_000),
    earProbeTimeoutMs: parseFrequency(earCfg.timeout) ?? 45_000,
    onLog: (m) => log.line?.(`[bridge] ${m}`),
  };
  // A chat that carries on under a new id (Telegram supergroup): its conversation moves, and a
  // closed_chats rule naming it is renamed in config.yaml.
  const moveChat = (surface, from, to) => mutateState(_writeState, async () => {
    const state = await _loadState();
    const next = moveChatId(state, surface, from, to);
    if (next !== state) await _writeState(next);
    // a turn still running on the old id files under the new one
    if (next !== state || !state.contacts?.[surface]?.[from]) contacts.moved(surface, from, to);
    log.line?.(`[conversations] ${surface} ${from} → ${to}: ${next !== state ? 'its conversation moved with it' : state.contacts?.[surface]?.[to] ? `${to} already has a conversation — nothing moved, merge by hand` : `no conversation for ${from} — nothing to move`}`);
  }).then(async () => {
    if (!Object.hasOwn(getConfig()?.closed_chats?.[surface] ?? {}, from)) return;
    try {
      await writeFile(CONFIG_YAML_PATH, spliceYamlKey(await readFile(CONFIG_YAML_PATH, 'utf8'), ['closed_chats', surface], { from, to }), 'utf8');
      log.line?.(`[conversations] closed_chats.${surface}: ${from} renamed ${to} in config.yaml`);
    } catch (e) { log.line?.(`[conversations] closed_chats.${surface} names ${from}, not renamed ${to} (${e?.message ?? e}) — edit config.yaml`); }
  });
  // The Telegram limb (limbs.telegram.<connection>): one bot, owner of every tg: chat. The token
  // is a file under secrets/, never config. Absent: null.
  const telegramPort = await (async () => {
    const block = cfg.limbs?.telegram;
    const names = block && typeof block === 'object' && !Array.isArray(block) ? Object.keys(block).filter((k) => block[k] && typeof block[k] === 'object') : [];
    if (!names.length) return null;
    const tlog = (m) => log.line?.(`[telegram] ${m}`);
    const connection = names[0];
    if (names.length > 1) tlog(`limbs.telegram declares ${names.join(', ')} — one bot per node for now, using '${connection}'`);
    const t = readTelegramToken(EGPT_HOME, connection);
    if (!t.token) { tlog(`limbs.telegram.${connection} is declared but ${t.path} is ${t.problem} — not wired. Write it with: node setup/telegram-token.mjs ${connection}`); return null; }
    if (t.warn) tlog(`${t.path}: ${t.warn}`);
    // Takes every node-level option; `outbound` is built below and read at call time.
    const port = await createBeeperBridgePort({
      ...sharedBridgeOpts,
      telegramToken: t.token, connection,
      // Telegram has no invisible frame: a quoted being is read off its stamp.
      personaStamps: () => Object.keys(agents()).map((being) => ({ being, bodyEmoji: bodyEmojiOf(being), label: labelOf(being) })),
      peers: () => getConfig().limbs?.telegram?.[connection]?.peers ?? [],
      friends: () => getConfig().limbs?.telegram?.[connection]?.friends ?? [],
      presence: () => (getConfig().limbs?.telegram?.[connection]?.require_owner_present === true ? ownersOf(getConfig(), 'telegram') : null),   // read live
      outboundFor: (chatId) => outbound(null, chatId),
      onChatMoved: (from, to) => moveChat('telegram', from, to),
      onLog: tlog,
    }, { start: startTelegram ?? startTelegramBridge });
    // the bot is the being's own account, so it may react
    return sendGuard.wrap({ ...port, owns: isTelegramChatId, beingAccount: true });
  })();
  // The chatbox limb (limbs.http): a website's visitors, one conversation per session or signed
  // identity (src/bridges/http.mjs). Absent: null.
  // One secrets-page session store for the limb's mount, the tunnel's door and /<handle> secret.
  // Each open and save is logged to log_to_group: the name, never the value.
  const onSecret = (a) => { const line = logMsg(a.action === 'opened' ? 'secret_opened' : 'secret_changed', a); if (line) Promise.resolve(logToGroup(line)).catch(() => {}); };
  const secretLinkEnds = (s, n) => secretLink.ended(s, n);   // secretLink is made below
  // A chat's secrets live in the folder its turns run in (the contact's slug), read per request so
  // a rename is followed. Never creates one.
  const secretChatFolder = async ({ surface, chatId }) => { const c = getContact(await _loadState(), surface, chatId); return c?.slug ? slugDir(surface, c.slug) : null; };
  const secretLog = (m) => log.line?.(`[secrets] ${m}`);
  const secretSessions = createSecretSessions({ now, onOpened: (s) => onSecret({ action: 'opened', who: s.who }), onEnd: secretLinkEnds });
  // base '/' for the tunnel's door and the app limb; the http limb mounts its own under ayde.path.
  const secretPage = createSecretsPage({ home: EGPT_HOME, sessions: secretSessions, chatFolder: secretChatFolder, base: '/', json: httpJson, readBody: httpReadBody, audit: onSecret, now, log: secretLog });
  // Served only while limbs.app.public_url is set, as /secret requires.
  const secretOnApp = Object.assign((...a) => secretPage(...a), { enabled: () => !!String(getConfig().limbs?.app?.public_url ?? '').trim() });
  // A desktop node's browser screen, served by the app limb under /screen/<token>/.
  const screenHub = createScreenHub({
    now, json: httpJson, log: (m) => log.line?.(`[screen] ${m}`), appLimb: () => !!appPort,
    idleMinutes: () => { const v = getConfig().chrome?.idle_minutes; return v == null ? 30 : String(v).toLowerCase() === 'keep' ? 0 : Number(v) >= 0 ? Number(v) : 30; },
    audit: (a) => log.line?.(`[screen] audit: ${a.action} group=${a.group} by=${a.who}${a.reason ? ` (${a.reason})` : ''}`),
  });
  screenHub.enabled = () => !!String(getConfig().limbs?.app?.public_url ?? '').trim();
  const httpPort = await (async () => {
    const block = cfg.limbs?.http;
    if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
    const hlog = (m) => log.line?.(`[http] ${m}`);
    if (!Number.isInteger(block.port)) { hlog('limbs.http has no port — not wired'); return null; }
    const chatboxKeyFile = (client) => `chatbox-${client}.key`;
    if (block.ayde?.on === true || block.ayde?.on === 'on') {
      const u = readSecret(EGPT_HOME, AYDE_USERS_FILE);
      if (!u.token) hlog(`limbs.http.ayde is on but ${u.path} is ${u.problem} — /ayde answers 404 (node setup/ayde-user.mjs add <user> <level>)`);
      else if (u.warn) hlog(`${u.path}: ${u.warn}`);
    }
    const clients = chatboxesOf(cfg, hlog);
    for (const [name, c] of Object.entries(clients)) {
      const being = String(c?.being ?? '');
      if (!isLocalAgent(being, agents()[being])) hlog(`chatbox ${name}: being '${being}' is not a local agent here — its visitors reach nobody`);
      if (c?.team_group != null && !telegramPort) hlog(`chatbox ${name}: team_group is set but this node has no Telegram limb — no team topics`);
      const mode = identityModeOf(c?.identity);
      if (['optional', 'required'].includes(mode)) {
        const k = readSecret(EGPT_HOME, chatboxKeyFile(name));
        if (!k.token) hlog(`chatbox ${name}: identity is ${mode} but ${k.path} is ${k.problem} — signed visitors are refused`);
        else if (k.warn) hlog(`${k.path}: ${k.warn}`);
      }
    }
    // With `team_group`, each conversation gets a topic there, seated in the background (retried
    // after TOPIC_COOLDOWN_MS, one attempt per chat). Earlier lines reach it as a recap.
    const TOPIC_COOLDOWN_MS = 2 * 60_000;
    const seating = new Map(), failedAt = new Map();
    // The name the limb delivers names and renames the folder; without one the stored name stays.
    const httpSlug = (chatId, chatName) => contacts.resolve('http', chatId, { chatName, seed: strangerSeedOf({ surface: 'http', chatId }) });
    const seatTeamTopic = (client, chatId, { isNew, recap, identity, chatName }) => {
      const c = clients[client] ?? {};
      if (c.team_group == null || !telegramPort || seating.has(chatId)) return;
      if (now() - (failedAt.get(chatId) ?? -Infinity) < TOPIC_COOLDOWN_MS) return;
      const fail = (why) => { failedAt.set(chatId, now()); hlog(`${chatId}: no team topic — ${why}`); };
      seating.set(chatId, (async () => {
        const slug = await httpSlug(chatId, chatName);
        if (!slug) return fail('no conversation folder');
        const room = Room.forChat('http', slug);
        if ((await room.members()).some((m) => m.kind === 'tg-group')) return;
        if (!isNew) hlog(`${chatId}: no team topic yet — trying again`);
        const title = renderTopicTitle(c.topic_title, { ...identity?.claims, title: c.title || client, sid: chatId.slice(`http:${client}-`.length).slice(0, 6) });
        const made = await telegramPort.createGroup(`tg:${c.team_group}`, { title });
        if (!made?.success) return fail(made?.reason ?? 'the Telegram limb made none');
        failedAt.delete(chatId);
        // The topic is a view of this conversation: no entry or folder of its own.
        await room.setMember({ kind: 'tg-group', id: made.chatID, state: 'active', replies: true, title: c.team_name || c.title || client });
        hlog(`${chatId}: team topic "${title}" is ${made.chatID}`);
        const said = recap({ header: !isNew });   // a new session's topic just starts; a late one says what came before
        if (said) await sayOnce({ chatId: made.chatID, text: said, what: 'chatbox recap' });
      })().catch((e) => fail(e?.message ?? e)).finally(() => seating.delete(chatId)));
    };
    // Before each line: a new conversation's desk gets its verified user (desktop/user.json and
    // user.md, never the token) and a copy of its client's `seed` folder. card_claims: token claims
    // kept on the card too; they can change between page loads, so the card is refreshed. The line
    // never waits on Telegram, and an init (page load) seats no topic.
    const cardSeen = new Map();   // chatId → card claims last written
    const beforeLine = async ({ client, chatId, chatName, isNew, init, recap, identity, title, subtitle }) => {
      // A chat the registry cannot place is refused (500), not carried on without a folder.
      const has = (p) => stat(p).then(() => true, () => false);
      const entry = getContact(await _loadState(), 'http', chatId);   // before httpSlug creates it
      const hadFolder = !!entry?.slug && (io.existsSync ?? existsSync)(slugDir('http', entry.slug));
      if (!await httpSlug(chatId, chatName)) throw Object.assign(new Error('no conversation folder for this chat'), { refused: true });
      // New means the conversation's folder is new: no entry, or its folder is gone. A surviving
      // folder is never overwritten.
      const fresh = isNew || !hadFolder;
      const c = clients[client] ?? {};
      const extra = (Array.isArray(c.card_claims) ? c.card_claims.map(String) : []).filter((k) => k && k !== 'exp' && k !== 'iat');
      if (identity) {
        const picked = {};
        for (const k of extra) { const v = identity.claims?.[k] ?? identity.data?.[k]; if (v !== undefined) picked[k] = v; }
        const sig = JSON.stringify(picked);
        const dir = slugDir('http', await httpSlug(chatId, chatName));
        const file = join(dir, 'desktop', 'user.json');
        const mdFile = join(dir, 'desktop', 'user.md');
        if (!await has(file)) {
          await mkdir(join(dir, 'desktop'), { recursive: true });
          const { claims, data, ...fields } = identity;
          // title, subtitle: the chat's name in /ayde's lists
          await writeFile(file, `${JSON.stringify({ ...fields, ...picked, ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}), verified_at: new Date(now()).toISOString() }, null, 2)}
`, 'utf8');
          hlog(`${chatId}: its user is on the desk (desktop/user.json)`);
        } else if (extra.length && cardSeen.get(chatId) !== sig) {
          // Refresh only the card_claims keys; other fields may have been edited.
          try {
            const old = JSON.parse(await readFile(file, 'utf8'));
            const next = { ...old };
            for (const k of extra) { if (k in picked) next[k] = picked[k]; else delete next[k]; }
            if (JSON.stringify(next) !== JSON.stringify(old)) {
              await writeFile(file, `${JSON.stringify(next, null, 2)}
`, 'utf8');
              hlog(`${chatId}: its user is on the desk (desktop/user.json), card claims updated`);
            }
          } catch (e) { hlog(`${chatId}: desktop/user.json left as is (${e?.message ?? e})`); }
        }
        if (!await has(mdFile)) {
          const parts = [`${identity.short_name} (${identity.username})`.trim(), identity.user_type && `type ${identity.user_type}`, `school ${identity.abrin}`, identity.user_id && `id ${identity.user_id}`];
          const more = Object.entries(picked).map(([k, v]) => `${k}: ${JSON.stringify(v)}
`).join('');
          await mkdir(join(dir, 'desktop'), { recursive: true });
          await writeFile(mdFile, `Verified by the site: ${parts.filter(Boolean).join(', ')}.
${more}`, 'utf8');
        }
        cardSeen.set(chatId, sig);
      }
      if (fresh && c.seed) {
        const from = isAbsolute(String(c.seed)) ? String(c.seed) : join(EGPT_HOME, String(c.seed));
        const n = copyTreeIfMissing(from, slugDir('http', await httpSlug(chatId, chatName)));
        hlog(`${chatId}: its desk is seeded from ${from} (${n} files)`);
      }
      if (!init) seatTeamTopic(client, chatId, { isNew: fresh, recap, identity, chatName });
      // before_line: a command awaited before each visitor line. Exit 0 lets it on; anything else
      // (timeout included) means the being is not invoked and it says fail_text instead.
      const hook = c.before_line;
      const argv = typeof hook?.command === 'string' ? [hook.command] : hook?.command;
      if (!init && Array.isArray(argv) && argv.length) {
        const folder = slugDir('http', await httpSlug(chatId, chatName));
        const vars = { folder, chat_id: chatId, client };
        const timeout = Number(hook.timeout_ms) > 0 ? Number(hook.timeout_ms) : 8000;
        const [cmd, ...args] = argv.map((a) => fill(String(a), vars));
        const why = await new Promise((done) => {
          const child = execFile(cmd, args, { timeout, killSignal: 'SIGKILL' }, (err, _out, stderr) => {
            if (!err) return done(null);
            const how = err.killed ? 'timeout' : typeof err.code === 'number' ? `exit ${err.code}` : String(err.code);
            done(`${how}${stderr ? `: ${String(stderr).slice(0, 200)}` : ''}`);
          });
          child.stdin?.on('error', () => {});
          child.stdin?.end(JSON.stringify({ folder, chat_id: chatId, client, claims: identity?.claims ?? null, identity_token: identity?.token ?? null }));
        });
        if (why) {
          const being = c.being;
          const text = hook.fail_text;
          throw Object.assign(new Error(`before_line: ${why}`), {
            blocked: true,
            // The visitor's line, then fail_text said as the being, each fanned out to the team topic.
            say: async (line) => {
              await seating.get(chatId)?.catch(() => {});
              const ev = { ...(await services.identity.spineEvent('http', chatId)), body: line, senderName: 'visitor' };
              await roomRelay.fanOut(ev);
              if (!being || !text) return;
              await heartbeatSay({
                being, ns: chatId, ev, text, recordAs: being, what: 'before_line',
                tag: { bodyEmoji: bodyEmojiOf(being), label: labelOf(being), agentSigOpen: agentSignatureOpenOf(being), agentSigClose: agentSignatureCloseOf(being), persona: being },
              });
              await roomRelay.fanOutReply(ev, being, text);
            },
          });
        }
      }
    };
    // A visitor's "end conversation": a fresh thread in the same conversation.
    const onEnd = async ({ chatId, ended }) => {
      const slug = await httpSlug(chatId);   // no name: keeps its own
      const beings = await commands.endConversation({ surface: 'http', chatId, chatName: getContact(await _loadState(), 'http', chatId)?.entry?.pushedName });
      hlog(`${chatId}: ended by the visitor — ${beings.length ? `${beings.join(', ')} rethreaded` : 'no being had a thread'}`);
      for (const m of await Room.forChat('http', slug).members()) {
        if (m.replies === true && CHAT_MEMBER_KINDS.includes(m.kind)) await sayOnce({ chatId: m.id, text: ended, what: 'chatbox end' });
      }
    };
    const port = await createBeeperBridgePort({
      ...sharedBridgeOpts,
      bind: block.bind, port: block.port, path: block.path, clients, trustProxy: block.trust_proxy === true, now,
      identityKey: (client) => readSecret(EGPT_HOME, chatboxKeyFile(client)).token,
      home: EGPT_HOME,   // base of a chatbox's relative ui: folders
      ayde: block.ayde, aydeRoot: EGPT_HOME, timeZone: transcriptTimeZone,
      aydeUsers: () => readSecret(EGPT_HOME, AYDE_USERS_FILE).token,
      aydeRegistry: _loadState,
      secretSessions,
      secretChatFolder,
      onSecret,
      beforeLine,
      onEnd,
      onLog: hlog,
    }, { start: startHttpBridge });
    return sendGuard.wrap({ ...port, owns: isHttpChatId });
  })();
  // The app limb (limbs.app, src/bridges/app.mjs). A paired device is the operator; one
  // conversation per being, app:<being>. Absent: null.
  const appBlock = cfg.limbs?.app && typeof cfg.limbs.app === 'object' && !Array.isArray(cfg.limbs.app) ? cfg.limbs.app : null;
  const alog = (m) => log.line?.(`[app] ${m}`);
  if (appBlock && !Number.isInteger(appBlock.port)) alog('limbs.app has no port — not wired');
  const appDevices = appBlock && Number.isInteger(appBlock.port) ? createAppDevices({ path: join(EGPT_HOME, 'state', 'app-devices.json'), now, log: alog, ...(scryptCost ? { scrypt: scryptCost } : {}) }) : null;
  await appDevices?.load();
  // A local being by key, else by handle: { key, handle, name, emoji } or null.
  const appBeingOf = (word) => {
    const w = String(word ?? '').toLowerCase();
    const local = Object.entries(agents()).filter(([k, a]) => isLocalAgent(k, a));
    const [key, a] = local.find(([k]) => k.toLowerCase() === w) ?? local.find(([k, x]) => wakeTokens(k, x).includes(w)) ?? [];
    if (!key) return null;
    const handle = wakeTokens(key, a)[0] ?? key;
    return { key, handle, name: labelOf(key) || handle, emoji: bodyEmojiOf(key) };
  };
  // A door: an app chat that is an alias of one of this node's conversations. It shows that
  // chat's transcript, and the operator's lines there are posted in it.
  // Returns { surface, to, conversation, title } or null.
  const appDoorOf = (state, chatId) => {
    for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
      const to = bucket?.[chatId]?.aliasOf;
      if (to && bucket[to]) return { surface, to, conversation: `${surface}/${to}`, title: bucket[to].pushedName || bucket[to].slug };
    }
    return null;
  };
  // The operator's own connection, where the node holds another account's too; set once the bridges are dialled.
  let ownBridge = null;
  const ownChats = createOwnChats({ ask: (chatId) => ownBridge?.chatRaw?.(chatId), now });
  const askOwn = async (to) => { if (ownBridge && !isTelegramChatId(to) && !isHttpChatId(to)) await ownChats.check(to); };
  const shut = (why) => Object.assign(new Error(why), { readOnly: true });
  // A send or reaction that failed: asked again, in case that account is not in the chat.
  const refused = async (to, why) => {
    if (ownBridge) await ownChats.again(to);
    return ownChats.absent(to) ? shut(NOT_IN_CHAT) : new Error(why);
  };
  // Why a door takes no line, or null. The line goes out through the operator's own account, so
  // not into a chat it is not in, a chatbox, nor where the ear would not hear it. A Telegram bot
  // chat goes through the bot, which needs an owner id.
  const tgOperator = () => ({ name: String(getConfig().limbs?.app?.operator_name ?? '').trim() || 'operator', emoji: String(getConfig().limbs?.app?.operator_emoji ?? '').trim() || null, userId: ownersOf(getConfig(), 'telegram')[0] ?? null });
  const appDoorReadOnly = ({ surface, to }) => {
    if (isTelegramChatId(to)) {
      if (!telegramPort) return 'a Telegram bot chat: this node has no Telegram bot wired, so the app cannot post here';
      return tgOperator().userId ? null : 'a Telegram bot chat: no Telegram owner id is configured (allowed_users), so the app cannot say who you are there';
    }
    if (isHttpChatId(to)) return 'a chatbox visitor\'s chat: no account of yours is in it';
    const heard = endpointFor(inboundConnections[0] ?? null).networks;
    if (heard && !heard.some((n) => surface.startsWith(n.toLowerCase()))) return `this node's Beeper does not listen to ${surface} (its connection's networks:), so what you post here would not come back`;
    return ownChats.absent(to) ? NOT_IN_CHAT : null;
  };
  // Posts a line or file as the operator in `at.to` (doorSend, answerPending); throws why it cannot.
  const postAsOperator = async (at, { text, file, document, replyTo, unquoted = null }) => {
    await askOwn(at.to);
    const why = appDoorReadOnly(at);
    if (why) throw shut(why);
    const answers = replyTo != null ? msgIds.resolve(at.to, replyTo) : null;
    // `unquoted` is sent instead when there is no message id to reply to.
    if (replyTo != null && !answers && unquoted == null) throw new Error('that message is not known in this chat');
    const asText = !answers && unquoted != null ? { text: unquoted } : {};
    if (!answers && unquoted != null) text = unquoted;
    if (isTelegramChatId(at.to)) {   // the bot posts "<name>: <text>" and takes it as his line
      const r = await telegramPort.postAsOperator(at.to, { text: text || '', file: file || null, document, replyTo: answers, ...tgOperator() });
      if (!r) throw new Error(telegramPort.sendFailure?.(at.to) ?? 'the send failed');
      return { id: r.displayId ?? r.confirmedId ?? null, ...asText };
    }
    const on = postBridgeFor('primary');
    const opts = { skipSignature: true, own: false, ...(answers ? { replyTo: answers } : {}) };
    const r = file ? await on.sendMedia(at.to, file, { ...opts, caption: text || null, ...(document ? { document: true } : {}) }) : await on.send(at.to, text, opts);
    if (!r) throw await refused(at.to, on.sendFailure?.(at.to) ?? 'the send failed');
    const platformId = (await r.confirmedId) ?? null;   // the display id its record will carry
    return { id: platformId == null ? null : msgIds.assign(at.to, platformId, Date.now()), ...asText };
  };
  const appDoorNow = async (chatId) => {
    const at = appDoorOf(await _loadState(), chatId);
    if (at) await askOwn(at.to);
    return at && { ...at, transcript: await contacts.transcriptPathOf(at.surface, at.to), readOnly: appDoorReadOnly(at) };
  };
  let appRecorded = () => {}, appReacted = () => {}, appAskFiled = () => {};
  // The ingest box's open questions survive restarts. Here, as the app lists them while the node still starts.
  const ingestAsks = createIngestAsks({ path: join(EGPT_HOME, 'state', 'ingest-asks.json'), io, onLog: (m) => log.line?.(`[ingest] ${m}`), now, ttlMs: () => askTtlMs(cfg), onAdd: (a) => appAskFiled(a) });
  await ingestAsks.load();
  // What a door may open: for a being, the chats it is resident in (any if pinned by scope:) and
  // not off; for none, every chat with a local being, the default first. Newest first. Not app
  // chats, rooms or agent conversations; a /split is its own row.
  const appTranscriptOf = (surface, slug, entry) => Room.forChat(surface, slug).transcriptPathFor(isForkEntry(entry) ? entry.transcript : null);
  const appConversations = (state, being = null) => recentContacts(state, { limit: Infinity, recencyOf: (surface, slug, entry) => statSync(appTranscriptOf(surface, slug, entry), { throwIfNoEntry: false })?.mtimeMs ?? 0 })
    .filter((r) => !['app', 'room', 'agent', 'mcp'].includes(r.surface))
    .map((r) => ({ r, on: (being ? [being] : residentsOf(r.entry)).filter((b) => appBeingOf(b) && (answersIn(r.entry, b) || !!scopePinOf(b, getConfig()))
      && resolveMode(getBeing(state, r.surface, r.jid, b), b, getConfig()).mode !== 'off') }))
    .filter(({ on }) => on.length)
    .map(({ r, on }) => ({ conversation: `${r.surface}/${r.jid}`, title: r.pushedName, surface: r.surface,
      beings: on.sort((a, b) => (b === defaultBeingOf(r.entry)) - (a === defaultBeingOf(r.entry))).map((b) => { const { handle, emoji } = appBeingOf(b); return { handle, emoji }; }), last_ts: Math.round(r.recency),
      transcript: appTranscriptOf(r.surface, r.slug, r.entry), dir: slugDir(r.surface, r.slug) }));
  let appHead = null;
  const appHealth = () => {
    const limbs = { beeper: [...bridgeByEndpoint.values()], telegram: [telegramPort].filter(Boolean), http: [httpPort].filter(Boolean), mcp: [mcpPort].filter(Boolean) };
    return { spine: 'ok', ...Object.fromEntries(Object.entries(limbs).filter(([, ps]) => ps.length).map(([k, ps]) => [k, ps.every((p) => p.isAlive?.() !== false) ? 'ok' : 'down'])) };
  };
  let appNotesReplicas = () => null;   // set below
  let appUpdatePending = () => null;   // set below
  const serverStats = createServerStats({ home: EGPT_HOME, now, updatePending: () => appUpdatePending() });
  const appStatus = async () => {
    const health = appHealth();
    return {
      node: node_name, version: EGPT_VERSION, head: (appHead ??= shortSha()), uptime_s: Math.round(process.uptime()),
      beings: Object.entries(agents()).filter(([k, a]) => isLocalAgent(k, a)).map(([k]) => appBeingOf(k)).map(({ handle, emoji, name }) => ({ handle, emoji, name })),
      background: liveBackground().map((t) => ({ being: t.being, title: t.description, minutes: Math.floor((now() - t.since) / 60_000) })),
      health,
      server: await serverStats(),
    };
  };
  // Background tasks and heartbeats for the operator's app. pinned: the being is one instance
  // everywhere (scope:), so a task's chat is only where it was last addressed.
  const appHandle = (key) => (key ? appBeingOf(key)?.handle ?? key : null);
  const appWorkItem = (state, x) => ({ ...x, being: appHandle(x.being), chat: { ...x.chat, title: x.chat.title ?? getContact(state, x.chat.surface, x.chat.id)?.entry?.pushedName ?? null }, ...(x.being && scopePinOf(x.being, getConfig()) ? { pinned: true } : {}) });
  const appBeat = (state, { ns, being, ...b }) => {
    const at = ns ? chatIdForEntity(state, ns) : null, slug = ns?.slice(ns.indexOf('/') + 1);
    const chat = !ns ? null : at ? { surface: at.surface, id: at.chatId, title: getContact(state, at.surface, at.chatId)?.entry?.pushedName ?? slug } : { surface: ns.slice(0, ns.indexOf('/')), id: null, title: slug };
    return { ...b, chat, being: appHandle(being) };
  };
  const appChat = (state, ns) => appBeat(state, { ns }).chat;
  const withChat = (state, { ns, ...s }) => ({ ...s, chat: appChat(state, ns) });
  const scriptStore = createScriptStore({ resolver: configResolver, now });
  let appWorkChanged = () => {};
  let appLiveTurns = () => [];   // the spine's turns in flight, once it exists
  // The operator's phone: beings listed in limbs.app.phone.beings (live) may ask it.
  const appPhoneKey = (w) => appBeingOf(w)?.key ?? String(w ?? '').toLowerCase();
  const appPhone = appDevices ? createAppPhone({
    auditPath: join(EGPT_HOME, 'state', 'phone-audit.jsonl'), now, log: (m) => alog(`phone: ${m}`),
    allowed: (being) => { const list = getConfig().limbs?.app?.phone?.beings; return Array.isArray(list) && list.some((w) => appPhoneKey(w) === appPhoneKey(being)); },
    allowedControl: (being) => { const list = getConfig().limbs?.app?.phone?.control; return Array.isArray(list) && list.some((w) => appPhoneKey(w) === appPhoneKey(being)); },
  }) : null;
  // The MCP limb (limbs.mcp): the Claude app's voice mode. No listener of its own: the app limb's
  // port serves it, so it needs limbs.app. Chat id mcp:<connector>.
  const mlog = (m) => log.line?.(`[mcp] ${m}`);
  let mcpDoor = null, mcpSeatAll = () => {}, peerHandlesOf = async () => [];   // the last: the peers' handles, once sync.addressed reads them
  const mcpPort = await (async () => {
    if (!Object.keys(connectorsOf(cfg, mlog)).length) return null;
    if (!appDevices) { mlog('limbs.mcp needs limbs.app (a port, and public_url: the address the Claude app calls) — not wired'); return null; }
    if (!appPublicUrl(appBlock)) mlog('limbs.app.public_url is not set — /mcp answers 404 until it is');
    for (const [name, c] of Object.entries(connectorsOf(cfg))) if (!appBeingOf(c.being)) mlog(`limbs.mcp.${name}: being '${c.being}' is not a local agent here — its tool is not offered`);
    const mcpChat = async ({ chatId, chatName }) => {
      const connector = chatId.slice('mcp:'.length);
      const slug = await contacts.resolve('mcp', chatId, { chatName, seed: strangerSeedOf({ surface: 'mcp', chatId }) });
      if (!slug) throw new Error(`${chatId}: no conversation folder`);
      // An open connector's group is a view of its conversation: no entry or folder of its own.
      const group = connectorsOf(getConfig())[connector]?.group;
      const room = group && Room.forChat('mcp', slug);
      if (room && !(await room.members()).some((m) => String(m.id) === group)) await room.setMember({ kind: group.startsWith('tg:') ? 'tg-group' : 'wa-group', id: group, state: 'active', replies: true, title: connector });
    };
    const port = await createBeeperBridgePort({
      ...sharedBridgeOpts,
      devices: appDevices, now,
      connectors: () => connectorsOf(getConfig()),
      beingOf: (word) => { const b = appBeingOf(word); return b && { ...b, voice: voiceWakeTokens(agents()[b.key]) }; },
      publicUrl: () => appPublicUrl(getConfig().limbs?.app),
      operatorName: appBlock.operator_name,
      onChat: mcpChat,
      // An open connector's group by its current name; null if unknown.
      chatNameOf: async (name) => {
        const c = connectorsOf(getConfig())[name], id = c?.group && String(c.group);
        if (!id) return null;
        const state = await _loadState(), stored = Object.keys(state.contacts ?? {}).map((s) => getContact(state, s, id)?.entry?.pushedName).find(Boolean);
        let seen = rawBridgeOf(appBeingOf(c.being)?.key, id)?.getChatName?.(id) || stored;
        for (const on of seen ? [] : connectionOfBridge.keys()) { try { seen ||= (await on.chatRaw?.(id))?.title; } catch { /* not this account's chat */ } }   // a quiet group: no line since boot
        const title = String(seen || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        return title && title !== id ? title : null;
      },
      // Names a visitor may not take: the operator and this node's beings.
      reserved: async () => [...await peerHandlesOf(), getConfig().limbs?.app?.operator_name, getConfig().user_name, 'operator', ...Object.entries(agents()).flatMap(([k, a]) => [k, labelOf(k), ...wakeTokens(k, a), ...voiceWakeTokens(a)])].filter(Boolean),
      // A copy of a line and its reply through the being's own output (it wakes nobody).
      copy: async ({ being, chatId, text }) => { if (!(await sayOnce({ being, chatId, text, what: 'mcp copy' }))) throw new Error('not posted'); },
      onLog: mlog,
    }, { start: async (o) => (mcpDoor = await startMcpBridge(o)) });
    // Seated once the spine runs, so lines typed before the first call land in the conversation.
    mcpSeatAll = () => { for (const [name, c] of Object.entries(connectorsOf(getConfig()))) if (c.open === true) mcpChat({ chatId: `mcp:${name}` }).catch((e) => mlog(`${name}: its group is not seated yet — ${e?.message ?? e}`)); };
    return sendGuard.wrap({ ...port, owns: isMcpChatId });
  })();
  const appPort = appDevices && await (async () => {
    // Pictures of the app's conversations.
    const appPics = createAppPics({
      dir: join(EGPT_HOME, 'state', 'app-pics'),
      sources: () => (declaredConnections.length ? declaredConnections : tokenFor(null) ? ['primary'] : [])
        .filter((account) => account === 'primary' || account === 'secondary').map((account) => ({ account, port: postBridgeFor(account) })),
      telegram: () => telegramPort,
      members: (conversation) => chatMembers(conversation.slice(0, conversation.indexOf('/')), conversation.slice(conversation.indexOf('/') + 1)),
      roots: () => beeperMediaRoots(EGPT_HOME),
      log: alog,
    });
    const port = await createBeeperBridgePort({
      ...sharedBridgeOpts,
      bind: appBlock.bind, port: appBlock.port, devices: appDevices, now,
      node: () => ({ name: node_name, version: EGPT_VERSION }),
      status: appStatus,
      health: appHealth,
      // Same exit and drain as /restart, audited.
      restart: async (device) => { await commands.audit({ chatName: 'app', senderName: device }, 'restart'); await announceAndExit(43); },
      // GET/PUT /app/config, audited as /config.
      config: createAppConfig({ path: CONFIG_YAML_PATH, conversationsPath: CONV_YAML_PATH, writeState: _writeState, edits, running: () => cfg, check: assertConfig, audit: (device, path) => commands.audit({ chatName: 'app', senderName: device }, `config ${path}`), log: alog }),
      beingOf: appBeingOf,
      signsOf: (being) => [cfg.bridge_signature_close ?? '', agentSignatureCloseOf(being)],
      // Every local being; for a guest, those that admit it by id or guest:* (never '*').
      beingsFor: async (guest) => {
        const local = Object.entries(agents()).filter(([k, a]) => isLocalAgent(k, a));
        if (guest == null) return local.map(([k]) => appBeingOf(k));
        const state = await _loadState(), config = getConfig();
        return local.filter(([k, a]) => {
          const chatId = guestChatId(guest, k);
          return mayWake(k, a, { surface: 'app', chatId, senderId: guest }, { state, config, seed: strangerSeedOf({ surface: 'app', chatId })?.agents?.[k] ?? null });
        }).map(([k]) => appBeingOf(k));
      },
      onChat: async ({ chatId, chatName }) => {
        if (!await contacts.resolve('app', chatId, { chatName, seed: strangerSeedOf({ surface: 'app', chatId }) })) throw new Error(`${chatId}: no conversation folder`);
      },
      conversations: async (being) => appConversations(await _loadState(), being),
      ownTranscript: (chatId) => contacts.transcriptPathOf('app', chatId),
      pending: async () => pendingList(),
      answerPending,
      // The door's alias is written like a side room's: under the registry lock, with its own log.
      onDoor: async ({ chatId, being, conversation }) => {
        // No being: the operator's chat with a person.
        const known = being == null && getContact(await _loadState(), conversation.slice(0, conversation.indexOf('/')), conversation.slice(conversation.indexOf('/') + 1));
        const at = being == null ? known && { surface: known.surface, title: known.entry.pushedName || known.slug } : appConversations(await _loadState(), being).find((c) => c.conversation === conversation);
        if (!at) return null;
        const to = conversation.slice(at.surface.length + 1);
        await mutateState(_writeState, async () => {
          const state = await _loadState();
          if (state.contacts?.[at.surface]?.[chatId]?.aliasOf === to) return;
          await _writeState(aliasContact(state, at.surface, chatId, to, { transcript: sanitizeSlug(`${being == null ? 'app' : appBeingOf(being).handle}.${at.title}`) }));
          alog(`door ${chatId}: an alias of ${conversation}`);
        });
        return appDoorNow(chatId);
      },
      doorOf: appDoorNow,
      // New chat with a person: the primary account's contacts.
      people: (declaredConnections.length || tokenFor(null)) && createAppPeople({
        bridge: () => postBridgeFor('primary'),
        reaches: (surface) => !appDoorReadOnly({ surface, to: '' }),
        loadState: _loadState,
        resolve: (surface, chatId, opts) => contacts.resolve(surface, chatId, opts),
        picture: appPics.info,
        // No being answers there unless named: a take-every-line default starts as mention.
        seed: () => {
          const config = getConfig();
          const every = Object.entries(agents()).filter(([k, a]) => isLocalAgent(k, a) && ['on', 'auto'].includes(resolveMode(null, k, config).mode));
          return every.length ? { agents: Object.fromEntries(every.map(([k]) => [k, { mode: 'mention' }])) } : null;
        },
        log: alog,
      }) || null,
      pics: appPics,
      botName: () => telegramPort?.botIdentity?.()?.name ?? null,
      transcripts: {
        read: (path) => (io.readFile ?? readFile)(path, 'utf8').catch(() => null), onRecord: (fn) => { appRecorded = fn; },
        stat: (path) => stat(path).then((s) => ({ size: s.size, mtimeMs: s.mtimeMs }), () => null),
        bytes: async (path, from, length = Infinity) => {   // from a byte, to the end or `length` bytes
          const f = await open(path, 'r').catch(() => null);
          if (!f) return null;
          try { const buf = Buffer.alloc(Math.min(length, Math.max(0, (await f.stat()).size - from))); await f.read(buf, 0, buf.length, from); return buf; } finally { await f.close(); }
        },
        archives: async (path) => {   // finished threads of this transcript (room-core archiveOf)
          const dir = join(dirname(path), 'transcripts');
          return (await readdir(dir).catch(() => [])).filter((n) => archiveOf(basename(path), n)).map((n) => join(dir, n));
        },
      },
      onAskFiled: (fn) => { appAskFiled = fn; },   // so a door's event can wait for its question
      onReacted: (fn) => { appReacted = fn; },   // the spine's marks and acks on a door's lines
      // A door's line, posted as the operator and not kept as the node's own (own: false), so the ear
      // takes it as typed by him. A Telegram bot chat goes through the bot.
      doorBatch: async (chatId, batch) => {
        const at = appDoorOf(await _loadState(), chatId);
        return at ? batches.expect(at.to, batch) : null;
      },
      doorSend: async ({ chatId, text, file, document, replyTo, unquoted }) => {
        const at = appDoorOf(await _loadState(), chatId);
        if (!at) throw new Error('no such door');
        return postAsOperator(at, { text, file, document, replyTo, unquoted });
      },
      // The operator's own reaction on the real chat, heard back as his.
      doorReact: async ({ chatId, msgId, emoji, on }) => {
        const at = appDoorOf(await _loadState(), chatId);
        const why = at ? appDoorReadOnly(at) : 'no such door';
        if (why) throw new Error(why);
        if (isTelegramChatId(at.to)) throw new Error('a bot holds one reaction per message and the beings use it, so the app cannot react in a Telegram bot chat');
        const id = msgIds.resolve(at.to, msgId);
        if (!id) throw new Error('that message is not known in this chat');
        const bridge = postBridgeFor('primary');
        if (!await (on ? bridge.react(at.to, id, emoji, { own: false }) : bridge.unreact(at.to, id, emoji, { own: false }))) throw await refused(at.to, 'the reaction was not made');
      },
      toOgg: (input, output) => transcodeToOpus(tx.cliCfg.ffmpeg_command || 'ffmpeg', input, output, { bitrate: '24k', voip: true }),
      timeZone: transcriptTimeZone,
      roomOf: async (chat) => {
        const at = scopePinOf(chat.being, getConfig());
        if (!at || !['agent', 'room'].includes(at.surface)) return null;
        return { surface: at.surface, slug: at.chatId, dir: Room.forChat(at.surface, at.chatId).baseDir() };
      },
      folderOf: async (chatId) => {
        const surface = appDoorOf(await _loadState(), chatId)?.surface ?? 'app';
        const slug = await contacts.resolve(surface, chatId);
        return slug ? slugDir(surface, slug) : null;
      },
      // <surface>/<chat id> → its folder and name, if registered.
      conversationFolder: async (conversation) => {
        const at = String(conversation).indexOf('/');
        const c = at > 0 ? getContact(await _loadState(), conversation.slice(0, at), conversation.slice(at + 1)) : null;
        return c?.slug ? { dir: slugDir(c.surface, c.slug), title: c.entry.pushedName || c.slug } : null;
      },
      nodeWork: {
        list: async () => { const state = await _loadState(); return [...(background?.work() ?? []), ...appLiveTurns()].map((x) => appWorkItem(state, x)); },
        onChange: (fn) => { appWorkChanged = fn; },
      },
      heartbeats: {
        list: async () => { const state = await _loadState(); return heartbeatLoader.beats().map((b) => appBeat(state, b)); },
        act: async (id, action, device) => {
          const b = action === 'run' ? heartbeatLoader.runNow(id, device) : await heartbeatLoader.pause(id, action === 'pause', device);
          return b && appBeat(await _loadState(), b);
        },
        source: (id) => heartbeatLoader.source(id),
        save: async (id, yaml, device) => { const b = await heartbeatLoader.save(id, yaml, device); return b && appBeat(await _loadState(), b); },
        remove: (id, device) => heartbeatLoader.remove(id, device),
        suggestions: async () => {
          const { templates, namespaces } = await heartbeatLoader.suggestions(), state = await _loadState();
          return { templates, chats: namespaces.map((ns) => { const at = chatIdForEntity(state, ns), entry = at ? getContact(state, at.surface, at.chatId)?.entry : null; return { ns, ...appBeat(state, { ns }).chat, being: appHandle(defaultBeingOf(entry)), beings: [...new Set(residentsOf(entry).map(appHandle))] }; }) };
        },
        create: async (spec, device) => { const b = await heartbeatLoader.create(spec, device); return b && appBeat(await _loadState(), b); },
      },
      // A conversation's textecutables (script-store.mjs).
      scripts: {
        list: async () => { const state = await _loadState(); return (await scriptStore.list()).map((s) => withChat(state, s)); },
        source: (id) => scriptStore.source(id),
        save: async (id, text) => { const s = await scriptStore.save(id, text); return s && withChat(await _loadState(), s); },
        remove: (id) => scriptStore.remove(id),
        suggestions: async () => {
          const { templates, namespaces } = await scriptStore.suggestions(), state = await _loadState();
          return { templates, chats: namespaces.map((ns) => ({ ns, ...appChat(state, ns) })) };
        },
        create: async (spec) => { const s = await scriptStore.create(spec); return s && withChat(await _loadState(), s); },
      },
      outboundFor: (chatId) => outbound(null, chatId),   // the 🎧, built below
      apkDir: appBlock.apk_dir ? (isAbsolute(String(appBlock.apk_dir)) ? String(appBlock.apk_dir) : join(EGPT_HOME, String(appBlock.apk_dir))) : null,
      notesDir: join(EGPT_HOME, 'notes'),
      notesReplicas: () => appNotesReplicas(),
      plugins: Object.fromEntries(Object.entries(appBlock.plugins ?? {}).map(([name, p]) => [name, { ...p, token: () => readSecret(EGPT_HOME, appPluginTokenFile(name)).token }])),
      phone: appPhone,
      operatorName: appBlock.operator_name,
      secretsPage: secretOnApp,
      mcpPage: mcpDoor,
      screenPage: screenHub,
      rate: appBlock.rate,
      onLog: alog,
    }, { start: startAppBridge });
    // The app shows the being itself, so a reaction there is the being's.
    return sendGuard.wrap({ ...port, owns: isAppChatId, beingAccount: true });
  })();
  // limbs.app.links.details, off by default.
  const appLinks = appPort?.notes && appBlock.links?.details === true
    ? createAppLinks({ notes: appPort.notes, now, timeZone: transcriptTimeZone, log: (m) => alog(`links: ${m}`) }) : null;
  appLinks?.start();
  // limbs.app.front_door: a Caddy the spine keeps running. Not awaited: a first start fetches it.
  const frontDoorCfg = appPort ? frontDoorOf(appBlock) : null;
  if (frontDoorCfg?.error) log.line?.(`[caddy] limbs.app.front_door: ${frontDoorCfg.error} — not started`);
  const frontDoor = frontDoorCfg && !frontDoorCfg.error
    ? createFrontDoorFn({ egptHome: EGPT_HOME, ...frontDoorCfg, upstream: upstreamOf(appBlock.bind, appBlock.port), log: (m) => log.line?.(`[caddy] ${m}`) })
    : null;
  frontDoor?.start().catch((e) => log.line?.(`[caddy] not started: ${e?.message ?? e}`));
  // Config sync: Syncthing shares what sync.* names. Not awaited: a first start fetches it.
  const syncChats = sharedChats(cfg.sync?.chats);
  const syncShares = syncChats === null || syncChats.length > 0;
  const syncKnowledge = syncMode.on && cfg.sync?.knowledge !== false;
  // sync.* limits: a positive number, else the module's default.
  const syncNum = (key, scale) => { const n = Number(cfg.sync?.[key]); return Number.isFinite(n) && n > 0 ? n * scale : undefined; };
  const syncMinDiskGb = syncNum('min_disk_free_gb', 1);
  const syncAddressed = syncKnowledge && cfg.sync?.addressed === true;   // synced outbox/<node>/ and ingest/; off unless true
  const syncNotes = syncMode.on && cfg.sync?.notes !== false;   // the app's notes, two-way; on with sync
  if (syncMode.on && !syncShares && !syncKnowledge && !syncNotes) log.line?.('[sync] Syncthing not started: sync.chats lists no chat');
  const knowledgeRoot = join(EGPT_HOME, 'knowledge');
  const syncthing = syncMode.on && (syncShares || syncKnowledge || syncNotes) && createSyncthingFn
    ? createSyncthingFn({ egptHome: EGPT_HOME, root: CONVERSATIONS_ROOT, ...syncNamesOf(cfg), chats: cfg.sync.chats, knowledge: syncKnowledge ? knowledgeRoot : null, secrets: syncKnowledge ? join(EGPT_HOME, 'secrets') : null, notes: syncNotes ? join(EGPT_HOME, 'notes') : null, addressed: syncAddressed, content: cfg.sync?.content ?? 'all', ...(syncMinDiskGb ? { minDiskFree: { value: syncMinDiskGb, unit: 'GB' } } : {}), log: (m) => log.line?.(`[sync] ${m}`) })
    : null;
  if (syncthing) appNotesReplicas = () => syncthing.notesReplicas?.() ?? null;
  syncthing?.start().catch((e) => log.line?.(`[sync] Syncthing not started: ${e?.message ?? e}`));
  const knowledgeMirror = syncKnowledge && createKnowledgeFn
    ? createKnowledgeFn({ root: knowledgeRoot, egptHome: EGPT_HOME, node: syncNamesOf(cfg).node, loadState: _loadState, intervalMs: syncNum('knowledge_interval_min', 60_000), maxFile: syncNum('knowledge_max_file_mb', 1024 * 1024), log: (m) => log.line?.(`[knowledge] ${m}`) })
    : null;
  knowledgeMirror?.start().catch((e) => log.line?.(`[knowledge] not started: ${e?.message ?? e}`));
  // Answers other nodes' transcription requests (answer_with) through the knowledge folder.
  const answerer = ingest && tx.answerWith.length ? createTranscribeAnswerer({
    root: knowledgeRoot, node: syncNamesOf(cfg).node, workDir: join(EGPT_HOME, 'state', 'transcribe-requests'),
    transcribe: (path, meta) => tx.transcribe(path, { ...tx.cliCfg, only_rungs: tx.answerWith }, (m) => log.line?.(`[transcribe] ${m}`), meta),
    onLog: (m) => log.line?.(`[transcribe-requests] ${m}`),
  }) : null;
  if ((answerer || tx.asked) && !syncKnowledge) log.line?.('[transcribe-requests] sync.knowledge is off: requests and answers do not travel');
  answerer?.start().catch((e) => log.line?.(`[transcribe-requests] not started: ${e?.message ?? e}`));
  // /<handle> secret is served by the app limb, else the http limb (each needs public_url), else
  // an ssh tunnel to a loopback listener that serves only /secret/.
  const secretDoor = createSecretsDoor({ page: secretPage, json: httpJson });
  const secretLink = createSecretLink({
    sessions: secretSessions, door: secretDoor, httpLimb: () => !!httpPort, appLimb: () => !!appPort,
    tunnel: createSshTunnel({ egptHome: EGPT_HOME, stateDir: 'secret-link', screens: secretScreens({ door: secretDoor, sessions: secretSessions }), graceMs: 10_000, idleMs: 60_000, log: secretLog }),
  });
  const limbPorts = [telegramPort, httpPort, appPort, mcpPort].filter(Boolean);
  // Keyed by endpoint (base_url, token): two Desktops are two addresses.
  const bridgeByEndpoint = new Map();
  // Those this node wakes on; the double-answer warning counts only these.
  const inboundOwned = new Set();
  // JSON, not a NUL separator: a 0x00 in this file makes ripgrep treat it as binary
  // (tests/integrity.test.mjs).
  const endpointKey = (ep) => JSON.stringify([ep.baseUrl ?? '', ep.token ?? '']);
  // A connection another node owns is outbound-only: it sends, and nothing on it wakes this node.
  const wakesOn = (ep) => !ep.ownerNode || ownNodeNamesOf(cfg).has(String(ep.ownerNode).trim().toLowerCase());
  // A removed registration is still made on the port, as a no-op, or the port queues forever.
  const deaf = (port, keys) => {
    for (const k of keys) port[k](() => {});
    return new Proxy(port, { get: (t, k) => (keys.includes(k) ? (() => {}) : Reflect.get(t, k, t)) });
  };
  const outboundOnly = (port) => deaf(port, ['onMessage', 'onEdit', 'onMedia']);
  // Which connection each chat was heard on. A chatId is a room on one account only, so a reply
  // the peer mouth cannot place must go back out on that connection. Bounded FIFO, not persisted;
  // unknown means the being's own outbound connection answers.
  const ARRIVAL_MAX = 500;
  const arrivalConnection = new Map();   // chatId -> connection name
  const rememberArrival = (chatId, name) => {
    const c = String(chatId ?? '');
    if (!c || !name) return;
    if (arrivalConnection.has(c)) arrivalConnection.delete(c);   // re-insert: the busiest chats are evicted last
    else if (arrivalConnection.size >= ARRIVAL_MAX) arrivalConnection.delete(arrivalConnection.keys().next().value);
    arrivalConnection.set(c, name);
  };
  // Wraps the fan-out facade only, so a one-connection node is left untouched.
  const remembering = (facade) => new Proxy(facade, {
    get: (t, k) => (k === 'onMessage'
      ? (cb) => Reflect.get(t, k, t)((msg) => { rememberArrival(msg?.from?.chatId, msg?.from?.connection); return cb(msg); })
      : Reflect.get(t, k, t)),
  });
  // The gate of a per-chat ear: is the node's ear absent from this chat? Unknown (roster
  // unreadable, or an ear with no identity) counts as PRESENT, so nothing wakes: waking on a guess
  // dispatches one message twice. This is the opposite of the mouth's rule, on purpose.
  const earPorts = () => inboundConnections.map((n) => bridgeByEndpoint.get(endpointKey(endpointFor(n)))).filter(Boolean);
  const earIdentities = async () => { const ids = []; for (const ear of earPorts()) ids.push(...((await ear.selfIdentities?.()) ?? [])); return ids; };
  const gateTold = new Set();
  const gateSays = (line, once) => { if (gateTold.has(once)) return; if (gateTold.size >= ARRIVAL_MAX) gateTold.clear(); gateTold.add(once); log.line?.(line); };
  const theEarIsAbsentFrom = async (chatId, on, name) => {
    const chat = String(chatId ?? '');
    if (!chat) return false;
    let earIds = [];
    try { earIds = await earIdentities(); }
    catch (e) { gateSays(`[bridge] '${name}' could not ask which account this node's ear is, so it cannot know whether the ear is in ${shortChatId(chat)} — it stays silent there: ${e?.message ?? e}`, `who:${name}`); return false; }
    if (!earIds.length) {
      gateSays(`[bridge] this node's ear (${inboundConnections.map((n) => `'${n}'`).join(', ')}) reports no identity of its own — not a phone, not a Beeper id, not an email — so it cannot be looked for in a chat, and '${name}' can never know it is alone in one. '${name}' hears nothing until the ear can say who it is.`, `who:${name}`);
      return false;
    }
    let unknown = false;
    for (const id of earIds) {
      let present = null;
      try { present = await on?.chatHasParticipant?.(chat, id); }
      catch { present = null; }
      if (present === true) return false;   // the ear's own arrival dispatches
      if (present !== false) unknown = true;
    }
    if (unknown) {
      gateSays(`[bridge] '${name}' cannot read the roster of ${shortChatId(chat)}, so it cannot tell whether this node's ear is in it — and an unreadable roster is treated as PRESENT, because waking on a guess is how one message gets answered twice. '${name}' stays silent there.`, `unk:${name}:${chat}`);
      return false;
    }
    gateSays(`[bridge] ${shortChatId(chat)} is a chat this node's ear is NOT in, so '${name}' is the ear THERE and wakes on it — the only arrival of that message this node will ever get.`, `ear:${name}:${chat}`);
    return true;
  };
  // A per-chat ear: receives as an ear does and drops, per message, what the ear also hears.
  // onEdit/onMedia stay no-ops (so an attachment's file is not saved). The gate is async, so
  // decisions are chained to keep arrival order; turns are not.
  const earWhereTheEarIsAbsent = (port, name) => {
    let inOrder = Promise.resolve();
    return new Proxy(deaf(port, ['onEdit', 'onMedia']), {
      get: (t, k) => (k === 'onMessage'
        ? (cb) => Reflect.get(t, k, t)((msg) => {
          const decided = inOrder.then(() => theEarIsAbsentFrom(msg?.from?.chatId, port, name));
          inOrder = decided.catch(() => false);
          return decided.then((wake) => (wake ? cb(msg) : undefined));
        })
        : Reflect.get(t, k, t)),
    });
  };
  // A Beeper that is up without its chats (beeper.mjs onDeaf): beeperUpdate restarts that install.
  const beeperRepair = createBeeperRepair({
    node: () => getConfig()?.node_name ?? '?',
    restart: async (name, hold) => (await beeperUpdate?.restartInstall(name, hold)) ?? { available: false, why: null },
    say: (text) => { log.line?.(`[beeper-repair] ${text}`); return Promise.resolve(logToGroup(text)).catch(() => {}); },
    now,
  });
  // Beeper chat id ↔ the network's own, kept on this node (chat-map.mjs).
  const chatMap = createChatMap({
    enabled: beeperBlock?.chat_map === true,
    path: join(EGPT_HOME, 'state', CHAT_MAP_FILE),
    // primary_gui is a second install of an account another connection already is
    sources: () => [...connectionOfBridge].filter(([, name]) => name !== 'primary_gui').map(([port, name]) => ({ account: name ?? 'primary', port })),
    databases: () => beeperDatabases(EGPT_HOME),
    loadState: () => _loadState(),
    now, log: (m) => log.line?.(m),
  });
  // `ear` comes from inboundConnections. A bridge is cached by endpoint, so ears are dialled
  // first; everything else is a mouth, unless it is a per-chat ear.
  const bridgeForEndpoint = async (ep, { ear = false, name = null } = {}) => {
    const key = endpointKey(ep);
    if (!bridgeByEndpoint.has(key)) {
      const owned = ear && wakesOn(ep);
      // Set only when present: an explicit undefined would override the bridge's defaults.
      const opts = { ...sharedBridgeOpts, beeperToken: ep.token, ...(ep.baseUrl ? { baseUrl: ep.baseUrl } : {}), ...(ep.wsUrl ? { wsUrl: ep.wsUrl } : {}), ...(ep.rediscover ? { rediscover: ep.rediscover } : {}),
        ...(ep.networks?.length ? { networks: ep.networks } : {}),
        ...(telegramPort ? { telegramBot: () => telegramPort.botIdentity?.() ?? null, telegramFriendPost: (p) => telegramPort.hearFriend?.(p) } : {}),
        ...(owned ? { floodBan: floodBanForEar(name ?? 'default') } : {}),   // a mouth ingests nothing
        // The 🎧 mark is a node line placed by `outbound` (built later, read at call time). The chat is
        // recorded here because the mark precedes the note's arrival stamp.
        outboundFor: (chatId) => { rememberArrival(chatId, name); return outbound(null, chatId); },
        onDeaf: (e) => beeperRepair.deaf(name ?? 'default', e),
        onHeard: () => beeperRepair.heard(name ?? 'default'),
        earIdentities };   // exempt from "a reaction by a mouth is ours"
      const port = chatMap.hearing(sendGuard.wrap(await createBeeperBridgePort(opts, startBridge ? { start: startBridge } : {})), name);
      if (ep.networks?.length) log.line?.(`[bridge] connection ${name ? `'${name}' ` : ''}hears only accounts starting ${JSON.stringify(ep.networks)} (networks:) — every other network on it is dropped on arrival; sending is unaffected`);
      const conditional = !owned && wakesOn(ep) && !!name && perChatEars.has(name);
      if (!owned) log.line?.(!wakesOn(ep)
        ? `[bridge] connection is owned by node '${ep.ownerNode}' — this node sends on it, never wakes on it`
        : conditional
        ? `[bridge] connection '${name}' is a MOUTH on this node, and the EAR of every chat ${inboundConnections.map((n) => `'${n}'`).join(' / ')} is not in — a message arriving on it wakes something only where the ear's account is absent, so one message is never answered twice`
        : `[bridge] connection ${name ? `'${name}' ` : ''}is a MOUTH on this node, not an ear — it sends, and nothing arriving on it can wake anything`);
      // A per-chat ear cannot double answer, so it is not counted.
      if (owned) inboundOwned.add(key);
      // A tg:/http: chat asked of a Beeper connection goes to its limb.
      bridgeByEndpoint.set(key, makeLimbAwareBridge(owned ? port : conditional ? earWhereTheEarIsAbsent(port, name) : outboundOnly(port), ...limbPorts));
    }
    return bridgeByEndpoint.get(key);
  };
  // One bridge per endpoint. The connection name is remembered per bridge (first name wins): the
  // endpoint key carries the token, which must never reach an event or a log.
  const connectionOfBridge = new Map();   // bridge instance -> the CONNECTION NAME it was dialled for
  // Ears first: outbound-only is decided once per endpoint and the first name stamps arrivals.
  // A node with no Beeper at all but a Telegram or chatbox limb builds no Beeper bridge.
  const beeperless = !!limbPorts.length && !declaredConnections.length && !tokenFor(null);
  for (const name of beeperless ? [] : inboundConnections) {
    const b = await bridgeForEndpoint(endpointFor(name), { ear: true, name });
    if (!connectionOfBridge.has(b)) connectionOfBridge.set(b, name);
  }
  // Then the mouths, including the default one for node-level sends.
  for (const name of beeperless ? [] : new Set([...Object.keys(agents()).map((being) => outboundOf(being)), defaultConnection])) {
    const b = await bridgeForEndpoint(endpointFor(name), { ear: false, name });
    if (!connectionOfBridge.has(b)) connectionOfBridge.set(b, name);
  }
  const defaultBridge = beeperless ? makeLimbAwareBridge(limbPorts[0], ...limbPorts.slice(1)) : bridgeByEndpoint.get(endpointKey(endpointFor(defaultConnection)));   // the node's default mouth
  // Inbound from every connection and limb; everything else goes to defaultBridge
  // (bridge-fanout.mjs). Arrivals are remembered only when there is a choice of connection.
  const fanned = fanoutInbound(defaultBridge, [...bridgeByEndpoint.values(), ...limbPorts], connectionOfBridge);
  const bridge = bridgeByEndpoint.size > 1 ? remembering(fanned) : fanned;
  // Which connection a send into this chat rides, for replies and node lines alike: the being's
  // mouth whenever it can reach the chat (same declared account), else the connection the chat
  // lives on, since another account has no such room.
  const reachesTheSameChats = (a, b) => a === b || (!!accountOf(a) && accountOf(a) === accountOf(b));
  // The connection a chat lives on, or null:
  //   - where it arrived;
  //   - the Self chat and the advice channel (matched as configured, which may be a chat name):
  //     both are chats the ear hears, so their ids are the ear's. This resolves them before
  //     anything has arrived, e.g. for the boot announce.
  // Read as src/spine/advice.mjs reads `advice_channel`.
  const adviceChannelDeclared = () => { const c = getConfig()?.advice_channel; const s = c == null ? '' : String(c).trim(); return s || null; };
  // `why` goes into the log line.
  const connectionHolding = (chatId) => {
    const c = String(chatId ?? '');
    if (!c) return null;
    const heard = arrivalConnection.get(c);
    if (heard != null) return { name: heard, why: 'it arrived there' };
    const ear = inboundConnections[0] ?? null;
    const self = selfChatId();
    if (self && shortChatId(c) === shortChatId(self)) return { name: ear, why: `it is this node's Self chat, declared in config, and '${ear}' is the ear` };
    const advice = adviceChannelDeclared();
    if (advice && shortChatId(c) === shortChatId(advice)) return { name: ear, why: `it is this node's advice channel, declared in config, and '${ear}' is the ear` };
    return null;
  };
  const toldAboutHome = new Set();
  const outboundConnectionFor = (being, chatId) => {
    const mouth = outboundOf(being);
    const holder = connectionHolding(chatId);
    const home = holder?.name ?? null;
    if (home == null || reachesTheSameChats(home, mouth)) return mouth;
    // Logged once per chat.
    const told = `${chatId}→${mouth}`;
    if (!toldAboutHome.has(told)) {
      if (toldAboutHome.size >= ARRIVAL_MAX) toldAboutHome.clear();
      toldAboutHome.add(told);
      log.line?.(`[bridge] ${shortChatId(chatId)} is a chat on '${home}' (${holder.why}) and '${mouth}' is a different Beeper account — THIS id names a room only '${home}' has, so anything addressed by it goes out on '${home}'. A reply is not addressed by it: the mouth resolves its OWN room for this chat first (the [mouth] lines say whether it could), and this is where it lands when it cannot.`);
    }
    return home;
  };
  // The local connection to ask for its own room of this chat, when the mouth is another account;
  // null when the mouth already speaks with the id it was handed.
  const localMouthFor = (being, chatId) => {
    const mouth = outboundOf(being);
    const home = connectionHolding(chatId)?.name ?? null;
    if (home == null || reachesTheSameChats(home, mouth)) return null;
    const b = bridgeByEndpoint.get(endpointKey(endpointFor(mouth)));
    return b ? { name: mouth, home, bridge: b } : null;
  };
  // The unwrapped bridge an outbound rides for this being and chat; without a chat, the being's own.
  const rawBridgeOf = (being, chatId = null) => bridgeByEndpoint.get(endpointKey(endpointFor(outboundConnectionFor(being, chatId)))) ?? defaultBridge;

  // With several wake connections, a chat two accounts are in delivers a line twice, and a handle
  // declared in `handles:` answers both (only fallback_handle is guarded). Warn, never refuse;
  // never log a token.
  if (inboundOwned.size > 1) {
    for (const [name, agent] of Object.entries(agents())) {
      if (!agent || typeof agent !== 'object' || name.startsWith('_')) continue;
      const unconditional = wakeTokens(name, agent);
      if (!unconditional.length) continue;
      log.line?.(`[router] '${name}' wakes on ${unconditional.map((h) => `@${h}`).join(' ')} unconditionally and this node wakes on ${inboundOwned.size} connections — in any chat two of its accounts are both in, ONE mention wakes it TWICE and the chat gets two answers. To make exactly one answer, move those handles into fallback_handle: { handle: [...], unless_present: <one of this node's own account numbers> } — the account whose number you name is the one that answers, and the other stays silent wherever the two share a chat.`);
    }
  }

  // Attachments are saved into the chat's media/; a video gets keyframes and an audio transcript.
  const media = createMedia({ contacts, io, transcribe: tx.transcribe, resolveTranscriptionService: tx.resolveTranscriptionService, transcribeCfg: tx.cliCfg, onLog: (m) => log.line?.(`[media] ${m}`) });
  // The radio relay shares onMedia; an airing counts against the node's send ceiling.
  const radioRelay = createRadioNoteRelay({ resolveConvRoom, getConfig, gate: sendGuard.gate, onLog: (m) => log.line?.(`[radio] ${m}`) });
  // A topic's first file is saved where its first line runs (commands.forkTopic).
  const onMediaSaved = async (m) => {   // a resumed voice note's audio too
    radioRelay.noteMedia(m);
    try { await commands.forkTopic({ surface: surfaceOf(m?.network), chatId: m?.chatID, chatName: m?.chatName }); } catch { /* commands not built yet */ }
    return media.save(m);
  };
  bridge.onMedia(onMediaSaved);

  // The console limb: serves a websocket (port from shell.port) that the external editor dials.
  // Same signature layers and send guard as Beeper (the guard is a Proxy, so the `isConnected`
  // getter stays live). The header is computed here: the editor never reads config.
  const shellHeaderAt = (currentRoom) => computeShellHeader({ nodeName: node_name, agents: cfg.agents, currentRoom });
  const shellHeader = shellHeaderAt();
  // Ports come from the agents block only: no unless_peer_alive, no probe.
  const peerLiveness = new Map();
  for (const agent of Object.values(cfg.agents ?? {})) {
    const raw = Number(agent?.fallback_handle?.unless_peer_alive);
    if (!Number.isInteger(raw) || raw <= 0 || raw >= 65536 || peerLiveness.has(raw)) continue;
    const watcher = createPeerLiveness({
      probe: tcpProbe({ port: raw }),
      onLog: (m) => log.line?.(`[peer] :${raw} ${m}`),
    });
    watcher.start();
    peerLiveness.set(raw, watcher);
    log.line?.(`[peer] watching the peer spine on :${raw} — its fallback handle is assumed only while it is absent`);
  }

  // The mouth link; null without peer_spine, and then nothing of it runs.
  const mouthLog = (m) => log.line?.(`[mouth] ${m}`);
  const peerSpine = peerSpineFrom(cfg, mouthLog);
  // The receiving half, for `say: post` frames from an authenticated peer. It posts VERBATIM: the
  // text arrives already wrapped and signed.
  const mouthReceiver = peerSpine ? createMouthReceiver({
    listChats: (o) => bridge.listChatsRaw(o),
    post: (chatId, text) => bridge.postVerbatim(chatId, text),
    // Unwrapped too; send-guarded like any stream.
    startStream: (chatId, init) => bridge.startStreamVerbatim(chatId, init),
    // The peer names a message by content (no id crosses). Reactions are not send-guarded.
    listMessages: (chatId) => bridge.listMessagesRaw(chatId),
    react: (chatId, msgId, emoji) => bridge.react(chatId, msgId, emoji),
    accounts: peerSpine.accounts,
    onLog: mouthLog,
  }) : null;
  if (peerSpine) mouthLog(`offering the mouth link on this node's console — a peer spine on :${peerSpine.consolePort} may speak through it, and replies in chats its account is in will be said by it`);

  // The being link: the brain mints a secret per boxed session and the console accepts only those
  // on /being, so a boxed being gets only these requests, never a command of its choosing.
  // `commands` is read at call time.
  const beingLink = createBeingLink({
    port: shellPortFrom(cfg),
    startBrowser: (conversation) => commands.startBrowser(conversation),
    chromeClientFor: (conversation) => commands.chromeClientFor(conversation),
    conversationOf: async (who) => commands.browserConversationOf(who.surface, chatIdForEntity(await _loadState(), `${who.surface}/${who.slug}`)?.chatId ?? who.slug),
    // read at call time
    requestLogin: (site, o) => requestLogin(site, o),
    resolveConfig: configResolver.configFor,   // privileged_browser, per conversation
    nativeWebSocket: cfg.shell?.being_native_websocket !== false,
    send: (who, args) => beingSend({ who, args }),   // send <chat> (beingSend, below)
    remotes: () => readRemoteBeings(getConfig()),   // beings on other nodes, over ssh
    phone: appPhone && ((who, cap, args) => appPhone.ask({ being: who.being, cap, args })),
    onLog: (m) => log.line?.(`[being] ${m}`),
  });

  const shellPort = sendGuard.wrap(createShellPort({
    wakeWords,
    addressWithoutAt,
    bridgeSignatureOpen: cfg.bridge_signature_open ?? '',
    bridgeSignatureClose: cfg.bridge_signature_close ?? '',
    nodeName: node_name,
    // Without a token the limb refuses to serve: any local account, sandboxed ones included, could
    // otherwise dial in as the authorized operator. Never auto-generate one.
    token: shellTokenOf(cfg),
    // Configurable so two spines can run on one machine.
    port: shellPortFrom(cfg),
    header: shellHeader,
    // null without peer_spine: a /peer dial is refused.
    onPeerSay: mouthReceiver,
    // A /being dial is answered only for a secret this spine minted.
    onBeing: beingLink,
    onLog: (m) => log.line?.(`[shell] ${m}`),
  }));
  // A chat the console or a limb owns is never a Beeper connection's.
  const limbOwns = (c) => shellPort.owns(c) || limbPorts.some((l) => l.owns(c));

  // The speaking half. It gets the per-chat resolver (a room lives on one account) and, only when
  // this node holds two accounts, a local mouth: otherwise peerMouth stays null.
  const localMouthAvailable = [...connectionOfBridge.values()].some((a, i, all) => all.some((b, j) => j !== i && !reachesTheSameChats(a, b)));
  // The stored mouth room of a side room lives in conversations state.
  const peerMouth = makePeerMouth({
    peer: peerSpine, bridge, bridgeOf: rawBridgeOf, owns: limbOwns,
    reactWithoutMouth: () => getConfig()?.dispatch?.react_without_mouth,
    localMouth: localMouthAvailable ? localMouthFor : null,
    mouthRoomFor: async (chatId) => aliasMouthInfo(await _loadState(), chatId),
    rememberMouthRoom: async (chatId, mouthChatId) => {
      const s = await _loadState();
      const next = setAliasMouthChat(s, chatId, mouthChatId);
      if (next !== s) { await _writeState(next); mouthLog(`stored mouth room for ${chatId} → ${shortChatId(mouthChatId)}`); }
    },
    onLog: mouthLog,
  });

  // The senders render through a shell-aware facade, or a streamed reply to a shell chat goes to
  // Beeper. One facade per bridge.
  const shellAwareBridgeByEndpoint = new Map([...bridgeByEndpoint].map(([key, b]) => [key, makeLimbAwareBridge(b, shellPort)]));
  const shellAwareBridge = beeperless ? makeLimbAwareBridge(defaultBridge, shellPort) : shellAwareBridgeByEndpoint.get(endpointKey(endpointFor(defaultConnection)));
  // The per-chat resolver the reply path asks; a shell chat resolves to the default facade, which
  // redirects it to the console.
  const shellAwareBridgeOf = (being, chatId = null) => shellAwareBridgeByEndpoint.get(endpointKey(endpointFor(outboundConnectionFor(being, chatId)))) ?? shellAwareBridge;

  // Every line boot says (command replies, lifecycle, STOP, alerts, beats) goes through this one
  // placement: the mouth's own room where it can reach the chat, else the chat's own connection.
  // `being` null = a node line.
  const outbound = makeOutbound({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, peerMouth, onReacted: (r) => appReacted(r), onLog: mouthLog });
  // A chat nothing has arrived in since boot is placed first.
  const sayOnce = async ({ being = null, chatId, text, opts, tag = {}, what, onSent = null }) => {
    if (!isBotChat(chatId)) await placeChat(chatId, `[${what}]`);
    const out = outbound(being, chatId);
    return out.say(
      async (on, room) => {
        const r = await on.send?.(room, text, opts);
        const landed = !(r?.blocked || r == null);
        if (landed) onSent?.({ id: r.confirmedId, via: on === out.bridge && room === chatId ? null : { bridge: on, chatId: room } });
        return landed;
      },
      { text, tag, what },
    );
  };

  // --- lifecycle announce: "restarting…" before exit, "back up" on the next boot ---
  const sidecar = join(EGPT_HOME, 'state', 'restart-announce.json');
  // Where each daemon-held session last ran, for the next spine's adoption.
  const heldFile = join(EGPT_HOME, 'state', 'cli-held.json');
  const KIND_OF = { 43: '/restart', 42: '/upgrade', 44: '/rewind', 45: '/standdown', 46: '/upgrade full' };
  const gitOut = (args) => { try { return spawnSync('git', args, { cwd: process.cwd() }).stdout?.toString().trim() || ''; } catch { return ''; } };
  const shortSha = () => gitOut(['rev-parse', '--short', 'HEAD']) || '?';
  // A lifecycle line goes to the announce chat and to log_to_group, once if they are the same.
  const sayLifecycle = async (chatId, text) => {
    if (!text) return;   // blanked in system_messages: not posted
    const group = declaredChannel('log_to_group') ? await resolveConfiguredChat(declaredChannel('log_to_group')) : null;
    await Promise.all([
      chatId ? sayOnce({ chatId, text, what: 'announce' }) : null,
      group && !(chatId && group.chatId === chatId) ? noticeToChannel({ configKey: 'log_to_group', text, what: 'announce', tag: 'announce' }) : null,
    ]);
  };
  // Writes the sidecar the next boot reads, says the going-down line, exits.
  async function goDown(code, { drained = false } = {}) {
    const selfDm = announceChatId();
    try { await mkdir(join(EGPT_HOME, 'state'), { recursive: true }); await writeFile(sidecar, JSON.stringify({ chatId: selfDm, origin: originChat, kind: KIND_OF[code] ?? '?', preSha: shortSha(), pid: process.pid })); } catch {}
    // Capped so a slow POST cannot hold the exit; a failure is logged.
    // 42/43 leave the daemon's sessions running, so the line names the background work that carries on.
    const kept = cliHost && (code === UPGRADE_EXIT_CODE || code === 43);
    const carryOn = kept ? liveBackground().filter((t) => !t.ambient && !t.parentTaskId) : [];
    const details = carryOn.length ? ` · background work carries on: ${workOf(carryOn, null, labelOf).join('; ')}` : '';
    try { await Promise.race([sayLifecycle(selfDm, logMsg('going_down', { kind: KIND_OF[code] ?? 'restart', pid: process.pid, details })), new Promise((r) => setTimeout(r, 3000))]); }
    catch (e) { log.line?.(`[announce] could not post the going-down line (${e?.message ?? e}) — leaving anyway`); }
    // Lines taken meanwhile finish their turns too.
    if (drained && !restartForced) await new Promise((done) => { spine.drainForRestart(done, { onWait: publishDraining, background: false, lines: true, purpose: 'leaving' }); });
    try { await unlink(drainingFile); } catch { /* no drain was published — the usual case */ }
    if (kept) {
      try { await writeFile(heldFile, JSON.stringify(Object.fromEntries(pool.stats().keys.map((k) => [k, brain.convOfKey(k)])))); }
      catch (e) { log.line?.(`[cli-host] could not write ${heldFile} (${e?.message ?? e}) — adopted sessions wake where they started`); }
    }
    exit(code);
  }
  // Both ways a lifecycle command arrives (ingest, or typed in chat) end here.
  // - 43/42 wait for turns in flight (spine drainForRestart), still serving, unless forced. A later
  //   /upgrade during a /restart's drain wins (42 over 43), or its pull would never happen.
  // - 44 (/rewind) leaves at once: it is the way back from bad code.
  // - 45 (/standdown) drains only while the Session 1 daemon waits (state/s1.claim), ignoring
  //   background work. 42 over 45 over 43.
  let restartCode = null;   // the code a pending drain leaves with
  let restartForced = false;
  // temp then rename: upgrade.ps1 never reads half a file.
  const publishDraining = async (rec) => { await writeFile(`${drainingFile}.tmp`, JSON.stringify(rec), 'utf8'); await rename(`${drainingFile}.tmp`, drainingFile); };
  let originChat = null;   // where the command was typed (null: ingest)
  let beeperUpdate = null;   // /update beeper (real node only)
  const OUTRANKS = { 46: 4, 42: 3, 45: 2, 43: 1 };
  // One-line ack in the chat that issued the command.
  const ackIssuer = (chatId, text) => chatId ? sayOnce({ chatId, text, what: 'announce' }).catch((e) => log.line?.(`[announce] ack: ${e?.message ?? e}`)) : null;
  async function announceAndExit(code, { force = false, chatId = null } = {}) {
    if (chatId != null && OUTRANKS[code]) originChat = chatId;
    const kind = KIND_OF[code] ?? 'restart';
    if (code === 45 && session1) { log.line?.('[standdown] this spine runs in Session 1 — nothing to hand over to; ignored'); return; }
    if (code === 45 && !successorWaiting()) { log.line?.('[standdown] no Session 1 daemon waits for this profile (state/s1.claim is free) — ignored'); return; }
    // A Beeper update's tool is this spine's child: it finishes first.
    if (OUTRANKS[code] && beeperUpdate?.busy()) {
      log.line?.(`[drain] ${KIND_OF[code]} waits for the Beeper update or handover in progress`);
      await ackIssuer(chatId, `↻ ${nodeName()}: ${kind} — waiting for the Beeper update to finish, then restarting`);
      beeperUpdate.idle().then(() => announceAndExit(code, { force, chatId })).catch((e) => log.line?.(`[drain] ${e?.message ?? e}`));
      return;
    }
    if (code === 45 && force) { restartForced = true; await leave(45); return; }
    if (OUTRANKS[code]) {
      restartForced ||= force;
      restartCode = OUTRANKS[code] > (OUTRANKS[restartCode] ?? 0) ? code : restartCode;
      let acked; const ackSent = new Promise((r) => { acked = r; });   // goDown must not outrun the ack
      const waiting = spine.drainForRestart(() => { ackSent.then(() => leave(restartCode)).catch((e) => log.line?.(`[drain] ${e?.message ?? e}`)); }, {
        onWait: publishDraining,
        force,
        background: code !== 45,
      });
      try { await Promise.race([ackIssuer(chatId, `↻ ${nodeName()}: ${kind} — ${waiting ? `waiting for ${waiting} to finish, then restarting` : 'restarting now'}`), new Promise((r) => setTimeout(r, 3000))]); } finally { acked(); }
      return;
    }
    await goDown(code);
  }
  // While Session 1 waits, the daemon ends every session it holds, so beings whose background work
  // ends are told first. A /standdown whose successor let go stays.
  async function leave(code) {
    const handingOver = !session1 && successorWaiting();
    if (code === 45 && !handingOver) { restartCode = null; log.line?.('[standdown] Session 1 let go of the profile while this spine drained — staying'); return; }
    if (handingOver) await Promise.race([spine.noteStoppedBackground(), new Promise((r) => { setTimeout(r, 5_000).unref?.(); })]);
    await goDown(code, { drained: true });
  }

  // The daemon holds claude sessions when it can (src/cli-host.mjs), so they survive a spine
  // restart and are adopted back with `meta`. Other engines end with the spine and resume by id.
  const hosted = (opts) => {
    const engine = String(opts.engine ?? 'ccode').toLowerCase();
    if (!cliHost || !opts.pool || (engine !== 'ccode' && engine !== 'claude-code')) return makeSession(opts);
    const meta = { ...opts.pool, conv: brain.convOfKey(opts.pool.key), sessionId: opts.sessionId ?? null, link: null };
    const beingLinkOf = opts.beingLink && { mint: (secret) => { const l = opts.beingLink.mint(secret); meta.link = l?.secret ?? null; return l; } };
    return makeSession({ ...opts, ...(beingLinkOf ? { beingLink: beingLinkOf } : {}), spawn: cliHost.spawner(opts.pool.key, meta) });
  };
  const taskChats = createTaskChats({ path: join(EGPT_HOME, 'state', 'task-chats.json'), convOfKey: (k) => brain.convOfKey(k), onLog: (m) => log.line?.(`[warm] ${m}`) });
  const pool = createWarmPool({
    makeSession: hosted,
    // Eviction is memory-based. warm.max and the idle TTLs are optional; a conversation's own
    // warm.idle_ttl beats its class TTL.
    max: cfg.warm?.max ?? Infinity,
    memory: warmMemory,
    idleTtlMs: parseIdleTtl(cfg.warm?.idle_ttl_ms) ?? -1,   // any unlisted class
    idleTtlByClass: warmTtlByClass(cfg, (m) => log.line?.(`[warm] ${m}`)),
    // A background task finished with no turn in flight: wake its being where it was spawned.
    onBackgroundDone: async (key, info) => {
      const conv = taskChats.convFor(key, info?.taskIds);
      if (!conv) { log.line?.(`[warm] ${key}: background task finished, but no conversation ran on that key — nobody to wake`); return; }
      taskChats.done(key, info?.taskIds);
      if (spineLate) await placeChat(conv.chatId, `[wake] ${conv.being}`);   // nothing may have arrived there since boot
      return spineLate?.wakeOnBackground({ ...conv, ...info });
    },
    onTaskStart: (key, tasks) => taskChats.started(key, tasks),
    keepWarm: (key) => brain.keepsWarm(key),
    onLog: (m) => log.line?.(`[warm] ${m}`),
  });

  // What a new conversation is seeded with: the transcript writes it, the router and gate read it a
  // line earlier. A stranger's DM: its stranger agent, on. A chatbox: its client's being, wakeable
  // by anyone, no public commands (`mention` with a team topic). An app chat: its being; a guest's
  // is held to its folder (GUEST_SEED), and a guest DM seeds every being so.
  const strangerSeedOf = (ev) => {
    if (ev?.surface === 'app') {
      const at = appChatOf(ev.chatId);
      if (at?.dm) return { agents: Object.fromEntries(Object.keys(agents()).filter((k) => isLocalAgent(k, agents()[k])).map((k) => [k, { ...GUEST_SEED }])), public_commands: [] };
      const b = at && !at.door ? appBeingOf(at.being) : null;
      if (!b) return null;
      return at.guest ? { agents: { [b.key]: { ...STRANGER_SEED, ...GUEST_SEED } }, public_commands: [] } : { agents: { [b.key]: { ...STRANGER_SEED } } };
    }
    if (ev?.surface === 'mcp') {
      const c = connectorsOf(getConfig())[String(ev.chatId).slice('mcp:'.length)], b = appBeingOf(c?.being);
      return b ? { agents: { [b.key]: { ...STRANGER_SEED, ...(c.open === true ? { allowed_users: ['*'] } : {}) } }, public_commands: [] } : null;   // open: anyone may wake it, no one may run a command
    }
    const client = ev?.surface === 'http' ? chatboxesOf(getConfig())[httpClientOf(ev.chatId)] : null;
    const chatbox = client?.being;
    if (chatbox) return { agents: { [chatbox]: { ...STRANGER_SEED, ...(client.team_group != null ? { mode: 'mention' } : {}), allowed_users: ['*'] } }, public_commands: [] };
    const b = strangerAgentFor(ev, getConfig()); return b ? { agents: { [b]: { ...STRANGER_SEED } } } : null;
  };
  const services = {
    identity: (() => { const id = createIdentity({ now, timeZone: transcriptTimeZone, loadState: _loadState }); return { ...id, build: (m) => { const ev = id.build(m); banLimb.note(ev); return ev; } }; })(),
    // A reply in a reply_in_side_group chat goes to its SI+ group (commands, built below).
    gating: createGating({ getConfig, loadState: _loadState, seedOf: strangerSeedOf, sideGroupFor: (ev, o) => commands.autoSideGroup?.(ev, o) }),
    // The router resolves @tokens against the `agents:` block, the only source of off-node reach.
    // isPresent asks this node's own account, since the question is whether this node should answer.
    // Unknown (null) keeps it silent, for isPresent and isPeerAlive alike.
    router: createRouter({
      getAgents: () => cfg.agents ?? {}, getConfig, addressWithoutAt, loadState: _loadState,
      isPresent: (identity, ev) => bridge.chatHasParticipant?.(ev?.chatId, identity) ?? null,
      isPeerAlive: (port) => peerLiveness.get(Number(port))?.isAlive() ?? null,
      // What an agent hears is inboundOf, never its `use:`.
      inboundOf,
      seedOf: strangerSeedOf,
      onLog: (m) => log.line?.(`[router] ${m}`),
    }),
    // currentRoomOf is a thunk: `commands` is built below and only read on a write.
    transcript: createTranscript({ contacts, labelOf, timeZone: transcriptTimeZone, io, currentRoomOf: (surface) => commands.currentRoomOf(surface),
      seedOf: strangerSeedOf,
      onRecord: (r) => appRecorded(r),   // the app's doors
      onLog: (m) => log.line?.(`[transcript] ${m}`) }),
    // The one reply path. onUndeliverable surfaces a lost reply on log_to_group; noticeAdmin sends a
    // public being's errors to the log channel. Both are forward refs, read at reply time.
    sender: createSender({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, bodyEmojiOf, labelOf, agentSignatureOpenOf, agentSignatureCloseOf, peerMouth,
      publicOf: isPublicAgent,
      noticeAdmin: ({ being, chatId, text }) => { const line = logMsg('public_error', { being, chat: chatId, text }); return line ? noticeToChannel({ configKey: logChannelKey(), text: line, what: 'public-error', tag: 'public' }) : false; },
      onUndeliverable: ({ being, chatId, what, reason }) => reportUndelivered({ what, chatId, being, why: reason }),
      onLog: mouthLog, now }),
    // The cadence registry the spine's tick drives; the heartbeat loader registers into it.
    heartbeats: createHeartbeats({ onLog: (m) => log.line?.(`[heartbeat] ${m}`) }),
  };
  // Resolves the agent-type file a fresh conversation is instanced from (`configuration`).
  const brains = createBrains({ onLog: (m) => log.line?.(`[brains] ${m}`) });

  // Compacts a warm session a cooling period after its last reply, once over its window ratio.
  const compaction = createCompaction({ pool, getConfig, onLog: (m) => log.line?.(`[compact] ${m}`) });
  // Tells the operator in Self about recoveries the chat cannot see (a turn answered from a blank
  // thread). Logged first; fire and forget.
  const alertOperator = (text) => {
    log.line?.(`[alert] ${text}`);
    const selfDm = selfChatId();
    if (!selfDm) return;
    try { sayOnce({ chatId: selfDm, text, opts: { systemLine: true }, what: 'alert' }).catch((e) => log.line?.(`[alert] could not reach the Self chat: ${e?.message ?? e}`)); }
    catch (e) { log.line?.(`[alert] could not reach the Self chat: ${e?.message ?? e}`); }
  };
  // A sandboxed being hands files to the operator's Drive through its room's outbox/ and the
  // spine carries them (src/room-outbox.mjs); the destination comes from config/rooms.yaml, which
  // the being cannot write. The chat is told the target key, never the path: others may be in it.
  const outboxDrain = createOutboxDrain({
    node: syncAddressed ? syncNamesOf(cfg).node : null,
    say: (chatId, text) => sayOnce({ chatId, text, what: 'outbox' }),
    loadState: _loadState, getConfig, onLog: (m) => log.line?.(`[outbox] ${m}`),
  });
  // The one post-turn hook. The drain goes first: it cannot throw.
  const afterEveryTurn = (t) => { outboxDrain.afterTurn(t); compaction.afterTurn(t); };
  // Config-named channels (admin_channel, log_to_group): the trimmed name, or null.
  const declaredChannel = (key) => { const c = getConfig()?.[key]; const s = c == null ? '' : String(c).trim(); return s || null; };
  // LOG-type notices go to log_to_group, else admin_channel.
  const logChannelKey = () => (declaredChannel('log_to_group') ? 'log_to_group' : 'admin_channel');
  const adminChannelDeclared = () => declaredChannel('admin_channel');
  // A config chat reference: `<network>:<name or id>`, or a bare name tried on default_network.
  // Returns { chatId, to } or { reason: 'unset' | 'no-chat' | 'unresolvable' }, so callers fail
  // closed. A name must become a room id, or the mouth cannot say anything there.
  const defaultNetwork = async (fallback = 'whatsapp') => {
    const dn = String(getConfig()?.default_network ?? '').trim();
    return (dn && surfaceQualifier(await _loadState(), `${dn}:x`)?.surface) || fallback;
  };
  // config_chat (read live): exact matches by default; without default_network, network_order.
  // Two hits on one step: logged, nothing.
  const isBotChat = isTelegramChatId;
  const CONFIG_CHAT_NETWORKS = {
    telegram: (n) => [`telegram:${n}`, (j) => !isBotChat(j)],
    whatsapp: (n) => [`whatsapp:${n}`, null],
    'telegram-bot': (n) => [`telegram:${n}`, isBotChat],
  };
  const DEFAULT_NETWORK_ORDER = ['telegram', 'whatsapp', 'telegram-bot'];
  const warnedNetworks = new Set();
  const networkOrder = () => {
    const raw = getConfig()?.config_chat?.network_order;
    if (raw == null) return DEFAULT_NETWORK_ORDER;
    const names = (Array.isArray(raw) ? raw : [raw]).map((n) => String(n).trim().toLowerCase()).filter(Boolean);
    const known = names.filter((n) => Object.hasOwn(CONFIG_CHAT_NETWORKS, n));
    for (const n of names) if (!known.includes(n) && !warnedNetworks.has(n)) { warnedNetworks.add(n); log.line?.(`[config-chat] config_chat.network_order: unknown network ${JSON.stringify(n)} skipped (known: ${DEFAULT_NETWORK_ORDER.join(', ')})`); }
    return known.length ? [...new Set(known)] : DEFAULT_NETWORK_ORDER;
  };
  const resolveConfiguredChat = async (to) => {
    if (!to) return { reason: 'unset' };
    try {
      const state = await _loadState();
      const dn = await defaultNetwork(null);
      const chatCfg = getConfig()?.config_chat ?? {};
      const order = networkOrder();
      const exact = chatCfg.exact !== false;
      const tries = surfaceQualifier(state, to) ? [[to, null]]
        : /[@!]|:beeper/.test(to) ? []
        : dn ? [[`${dn}:${to}`, null]]
        : order.map((net) => CONFIG_CHAT_NETWORKS[net](to));
      for (const [term, accept] of tries) {
        const hit = resolveTarget(state, term, dn ?? 'whatsapp', { skip: MSG_SKIP_SURFACES, exact, accept });
        if (!hit.error) return { chatId: hit.jid, to };
        if (hit.ambiguous) { log.line?.(`[config-chat] ${JSON.stringify(to)} is ambiguous: ${hit.error}`); return { reason: 'no-chat', to }; }
      }
    } catch { /*  // the bridge's own lookup below */ }
    const on = outbound(null, to).bridge;
    if (typeof on?.resolveChatId !== 'function') return { chatId: to, to };
    try {
      const chatId = await on.resolveChatId(to);
      if (!chatId) return { reason: 'no-chat', to };
      return { chatId, to };
    } catch (e) { return { reason: 'unresolvable', to, error: e?.message ?? String(e) }; }
  };
  const resolveAdminChat = () => resolveConfiguredChat(adminChannelDeclared());
  // Says `text` in the channel a config key names; unset or unresolvable is logged, nothing posted.
  const noticeToChannel = async ({ configKey, text, being = null, what, tag = 'notice' }) => {
    log.line?.(`[${tag}] ${text}`);
    const r = await resolveConfiguredChat(declaredChannel(configKey));
    if (r.reason === 'unset') { log.line?.(`[${tag}] ${configKey} is not set in config.yaml - the notice stays in this log`); return false; }
    if (r.reason === 'no-chat') { log.line?.(`[${tag}] ${configKey} ${JSON.stringify(r.to)} names no chat on this node - notice not sent`); return false; }
    if (r.reason === 'unresolvable') { log.line?.(`[${tag}] ${configKey} ${JSON.stringify(r.to)} could not be resolved - notice not sent: ${r.error}`); return false; }
    const said = await sayOnce({ being, chatId: r.chatId, text, opts: { systemLine: true }, what });
    if (!said) log.line?.(`[${tag}] ${configKey} ${JSON.stringify(r.to)} - notice not delivered`);
    return said;
  };
  // compaction.notice: chat. A chat with no poster (app, mcp) or a failed post goes to the log
  // channel.
  const noticeToAdmin = async (text, being, chatId = null) => {
    const toLog = () => noticeToChannel({ configKey: logChannelKey(), text, being, what: 'compaction', tag: 'compact' });
    if (!chatId) return toLog();
    if (isAppChatId(chatId) || String(chatId).startsWith('mcp:')) { log.line?.(`[compact] ${chatId} has no poster - notice goes to the log channel`); return toLog(); }
    let posted = false, why = 'not delivered';
    try { posted = await sayOnce({ being, chatId, text, opts: { systemLine: true }, what: 'compaction' }); } catch (e) { why = e?.message ?? String(e); }
    if (posted) return true;
    log.line?.(`[compact] could not be said in ${chatId} (${why}) - notice goes to the log channel`);
    return toLog();
  };
  // log_to_group's recent messages (HTML mapped back to markdown, so a merge marker matches) and
  // an editor, on the bridge the post lands on; null when unset or unreadable.
  const logGroupIo = async () => {
    const name = declaredChannel('log_to_group');
    if (!name) return null;
    const r = await resolveConfiguredChat(name);
    const on = outbound(null, name).bridge;
    if (!r.chatId || typeof on?.listMessagesRaw !== 'function' || typeof on?.editMessage !== 'function') return null;
    return {
      readRecent: async () => (await on.listMessagesRaw(r.chatId)).map((m) => ({ id: m?.id ?? null, text: htmlToMarkdown(m?.text) || '', ts: _msgTimestampMs(m) })),
      edit: (id, full) => on.editMessage(r.chatId, id, full),
    };
  };
  const logToGroup = async (text, { key = null } = {}) => {
    if (!declaredChannel('log_to_group')) return false;   // off, silently
    const post = (full) => noticeToChannel({ configKey: 'log_to_group', text: full, what: 'audit', tag: 'audit' });
    const role = getConfig()?.node_role;
    // The per-command audit (log_to_group). When both nodes audit one event, audit-merge.mjs folds
    // them into one message: only the secondary reads and edits.
    let readRecent = null, edit = null;
    if (String(role ?? '').trim().toLowerCase() === 'secondary') {
      try { ({ readRecent = null, edit = null } = (await logGroupIo()) ?? {}); }
      catch { /*  // mergeAudit then posts plainly */ }
    }
    return mergeAudit({ role, nodeLabel: getConfig()?.node_name ?? '?', text, key, post, readRecent, edit });
  };
  // One log_to_group line for a lost reply, opener or limb: chat, what, why.
  const reportUndelivered = async ({ what, chatId, being = null, why = null }) => {
    const id = shortChatId(chatId);
    const on = rawBridgeOf(being, id);
    const title = on?.getChatName?.(id);
    const reason = why ?? on?.sendFailure?.(id) ?? 'the bridge gave no reason';
    const line = logMsg('undelivered', { what, being: being ? ` (${being})` : '', title: title && title !== id ? `"${title}" ` : '', chat: id, reason });
    if (!line) return false;
    try { return await logToGroup(line); }
    catch { return false; }
  };
  const brain = createBrainPool({ boxAsOf: (folder) => boxAsTargetFor({ folder, loadState: _loadState, brain, getConfig, onLog: (m) => log.line?.(`[box-as] ${m}`) }), onBoxAs: (line) => { log.line?.(`[box-as] ${line}`); try { Promise.resolve(logToGroup(line)).catch(() => {}); } catch { /* best effort */ } }, pool, getConfig, contacts, loadState: _loadState, writeState: _writeState, brains, labelOf, afterTurn: afterEveryTurn, onAlert: alertOperator, noticeTo: noticeToAdmin, readyConfig: configResolver.reread, resolveConfig: configResolver.configFor, resolveScope: createIdentityScope({ resolveMembers: memberResolver, getConfig, forkedHere: async (being, surface, chatId) => getBeing(await _loadState(), surface, chatId, being)?.metasplit === true, onLog: (m) => log.line?.(`[scope] ${m}`) }), io, beingLink, onLog: (m) => log.line?.(`[brain] ${m}`) });

  // The auto-login limb (login.mjs) over src/tools/cdp.mjs; `cdp` is the chat group's client.
  // Credentials enter the page only through `fill`, and its expression must never reach an error
  // message. They are Chrome's saved login for that group's profile, never returned or logged.
  const loginCdpOf = (cdp) => ({
    openOrFocus: async (url) => {
      let origin = null; try { origin = new URL(url).origin; } catch {}
      let targetId = null;
      if (origin) {
        try { const tabs = await cdp.listTabs(); const hit = tabs.find((t) => { try { return new URL(t.url).origin === origin; } catch { return false; } }); if (hit) targetId = hit.id; } catch {}
      }
      if (!targetId) targetId = await cdp.openTab(url);
      try { await cdp.activateTarget(targetId); } catch {}
      return { targetId };
    },
    evaluate: (targetId, expr) => cdp.evaluate(targetId, expr),
    click: (targetId, x, y) => cdp.dispatchClick(targetId, x, y),
    fill: async (targetId, selector, value) => {
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set; if (set) set.call(el, ${JSON.stringify(value)}); else el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
      try { return await cdp.evaluate(targetId, expr); } catch { throw new Error('fill failed'); }
    },
    screenshot: (targetId) => cdp.captureScreenshot(targetId),
  });
  // The credential comes from the conversation's group profile.
  const requestLogin = (domain, { conversation = null, client } = {}) => createLoginLimb({
    cdp: loginCdpOf(client), bridge: { noticeToChannel }, getConfig, log: (m) => log.line?.(m),
    readCredential: (d) => readChromeCredential({ profilePath: loginProfilePathOf(getConfig(), conversation), domain: d }),
  }).requestLogin(domain);

  // One turns instance for the node. The steer ack goes out through the same outbound resolver as
  // the reply. The emoji train's settings are read live.
  const markVerdictFile = join(EGPT_HOME, 'state', 'mark-verdicts.json');
  const jsonStore = (file) => ({
    load: () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } },
    save: (o) => { const tmp = `${file}.${process.pid}.tmp`; mkdir(join(EGPT_HOME, 'state'), { recursive: true }).then(() => writeFile(tmp, JSON.stringify(o), 'utf8')).then(() => rename(tmp, file)).catch(() => {}); },
  });
  const verdictStore = jsonStore(markVerdictFile);
  const batches = createBatches();
  const readStore = jsonStore(join(EGPT_HOME, 'state', 'accum-read.json'));
  const turns = createTurns({ brain, bridge, bridgeOf: shellAwareBridgeOf, peerMouth, verdictStore, onReacted: (r) => appReacted(r), log, thinkingFrames: () => getConfig()?.dispatch?.thinking_frames ?? THINKING_FRAMES, thinkingFrameMs: () => getConfig()?.dispatch?.thinking_frame_ms ?? THINKING_FRAME_MS, silenceAck: () => getConfig()?.dispatch?.silence_ack ?? '👍' });

  // Operator slash commands. Replies are recorded in the transcript (wrapCommandsForTranscript).
  const commandTranscript = wrapCommandsForTranscript({
    // A shell command answers over the shell socket; everything else is a node line (sayOnce).
    send: (chatId, text) => (shellPort.owns(chatId) ? shellPort.send(chatId, text) : sayOnce({ chatId, text, opts: { systemLine: true }, what: 'command' })),
    transcript: services.transcript,
    onLog: (m) => log.line?.(`[transcript] ${m}`),
  });
  // A typed chat name is looked up on the ear: it is a chat the operator sees, and ids from the
  // mouth's account never match the group's arrivals.
  const earBridge = bridgeByEndpoint.get(endpointKey(endpointFor(inboundConnections[0] ?? null))) ?? bridge;
  // A connection name's bridge, else the ear's.
  const postBridgeFor = (via) => {
    if (via === 'primary' || via === 'secondary') {
      try { const b = bridgeByEndpoint.get(endpointKey(endpointFor(via))); if (b) return b; } catch { /* fall through */ }
    }
    return earBridge;
  };
  if (bridgeByEndpoint.size > 1) ownBridge = postBridgeFor('primary');
  // A group made on an account is recorded like an arrival: nothing may arrive in it before a
  // reply goes there.
  const holds = (b, chatId) => rememberArrival(shortChatId(chatId), connectionOfBridge.get(b));
  // A side group lives on the account that made it: ear first, then mouth. false (gone) only when
  // both say so.
  const sideChatRaw = async (chatId) => {
    const r = await earBridge.chatRaw(chatId);
    const mouth = postBridgeFor('secondary');
    if (r) holds(earBridge, chatId);
    if (r || mouth === earBridge) return r;
    const m = await mouth.chatRaw(chatId);
    if (m) holds(mouth, chatId);
    return m || (r === false && m === false ? false : null);
  };
  // Live background tasks, with the conversation each would wake in.
  const convOfWarm = (k) => brain.convOfKey(k) ?? { being: '?', chatId: k };
  const liveBackground = () => pool.stats().keys.flatMap((k) => pool.background(k).map((t) => ({ ...convOfWarm(k), ...t })));
  // How a finished task ended, as its session's CLI said it.
  const backgroundOutcome = ({ being, chatId, taskId }) => pool.stats().keys.filter((k) => convOfWarm(k).being === being && convOfWarm(k).chatId === chatId).map((k) => pool.outcome(k, taskId)).find(Boolean) ?? null;
  // state/background.json (background.mjs); changes reach the operator's app.
  const appWork = appPort ? (x) => { _loadState().then((state) => appWorkChanged(appWorkItem(state, x))).catch((e) => log.line?.(`[app] node work: ${e?.message ?? e}`)); } : undefined;
  const background = (ingest || backgroundFile) ? createBackgroundRegistry({ path: backgroundFile ?? join(EGPT_HOME, 'state', 'background.json'), node: node_name, liveAgents: liveBackground, outcomeOf: backgroundOutcome, onWork: appWork, now, onLog: (m) => log.line?.(`[background] ${m}`) }) : null;
  await background?.load();
  // EGPT_SELF_UPDATE=off (the test suite): no update service, or a test boot could restart the
  // real Beeper or checkout.
  const selfUpdate = process.env.EGPT_SELF_UPDATE !== 'off';
  // /update beeper and the 6-hourly check (src/tools/beeper-update.mjs); drains, spine stays up.
  beeperUpdate = (ingest && !beeperless && selfUpdate) ? createBeeperUpdate({
    getConfig,
    home: EGPT_HOME,
    drain: (fn) => spine.drainForRestart(fn, { purpose: 'restarting Beeper for the update' }),
    restartPending: () => restartCode != null,
    beeperRestart: async (on) => {
      for (const b of new Set(bridgeByEndpoint.values())) {
        try { await b.setBeeperRestart?.(on); } catch (e) { log.line?.(`[beeper-update] a bridge refused the restart state (${on}): ${e?.message ?? e}`); }
      }
    },
    logToGroup: (text) => logToGroup(text),
    readLog: async () => (await logGroupIo())?.readRecent() ?? [],
    editLog: async (id, text) => (await logGroupIo())?.edit(id, text) ?? false,
    hint: () => commands.hintOf('update beeper'),   // this node's own handle: /e update beeper, /don update beeper
    onLog: (m) => log.line?.(`[beeper-update] ${m}`),
  }) : null;
  // The 6-hourly look at this checkout's upstream (src/tools/egpt-update.mjs): a notice, or with
  // auto_update.egpt the same /upgrade the command runs.
  const egptUpdate = (ingest && selfUpdate) ? createEgptUpdate({
    getConfig,
    home: EGPT_HOME,
    upgrade: (full) => announceAndExit(full ? UPGRADE_FULL_EXIT_CODE : UPGRADE_EXIT_CODE),
    restartPending: () => restartCode != null,
    supervised: () => process.env.EGPT_SUPERVISED === '1',
    daemonRespawns: () => respawnsOf(process.env, process.platform),   // only then may auto-full end it
    logToGroup: (text) => logToGroup(text),
    hint: (cmd) => commands.hintOf(cmd),   // this node's own handle: /e upgrade full, /don upgrade
    beeperPending: async () => (await beeperUpdate?.pending?.()) ?? null,
    onLog: (m) => log.line?.(`[egpt-update] ${m}`),
  }) : null;
  if (egptUpdate) appUpdatePending = egptUpdate.pending;
  const browserScreens = createBrowserScreens({ egptHome: EGPT_HOME, log: (m) => log.line?.(`[chrome] ${m}`) });
  // Timelines: the orchestration is a normal agent beat in the group's folder; this only locates
  // the group, names the being and fires the beat.
  const timelineChat = async (to, chatId = null) => {
    const state = await _loadState();
    const surfaceOf = chatId ? Object.keys(state.contacts ?? {}).find((s) => getContact(state, s, chatId)) : null;   // by stored id, not title
    if (surfaceOf) return { surface: surfaceOf, chatId, name: getContact(state, surfaceOf, chatId).slug, state };
    const hit = resolveTarget(state, to, await defaultNetwork(), { skip: MSG_SKIP_SURFACES });
    return hit.error ? null : { surface: hit.surface, chatId: hit.jid, name: hit.name, state };
  };
  // The group's conversation (by stored id, else name once), its folder and entity.
  const timelineLocate = async ({ chatId = null, group }) => {
    const chat = await timelineChat(group, chatId);
    const slug = chat ? getContact(chat.state, chat.surface, chat.chatId)?.slug : null;
    return slug ? { chatId: chat.chatId, dir: Room.forChat(chat.surface, slug).baseDir(), ns: `${chat.surface}/${slug}` } : null;
  };
  const timelineBeing = (agent, chat) => {
    const agents = getConfig()?.agents ?? {};
    const hit = agent ? addressed(agent, agents, { addressWithoutAt: true })[0] : null;
    if (hit) return isLocalAgent(hit.name, hit.agent) ? hit.name : null;
    const own = chat ? defaultBeingOf(getContact(chat.state, chat.surface, chat.chatId)?.entry) : null;
    return own ?? Object.keys(agents).find((k) => isLocalAgent(k, agents[k])) ?? null;
  };
  const timelineBeatOf = async ({ ns, node }) => {
    await heartbeatLoader.reload();
    const b = heartbeatLoader.beats().find((x) => x.ns === ns && (x.name === 'timeline' || x.name === `timeline.${node}`));
    if (!b) return null;
    try { heartbeatLoader.runNow(b.id, 'timelines update'); return 'fired'; }
    catch (e) { if (e?.refused) return 'running'; throw e; }
  };
  const timelines = createTimelines({
    getConfig, dir: join(EGPT_HOME, 'timelines'), locate: timelineLocate, reloadBeats: () => heartbeatLoader.reload(), runBeat: timelineBeatOf,
    beingOf: async ({ agent, chatId }) => timelineBeing(agent, await timelineChat(null, chatId)), conversationsDir: CONVERSATIONS_ROOT, node: fileNode, timeZone: transcriptTimeZone, now,
    isOperator: (ev) => isOwner(ev, getConfig()),
    onLog: (m) => log.line?.(`[timelines] ${m}`),
    notify: async (text) => {
      const admin = await resolveAdminChat();
      if (!admin.chatId) return;
      await sayOnce({ being: null, chatId: admin.chatId, text, opts: { systemLine: true }, what: 'timelines' });
    },
  });
  const commands = createCommands({ timelines,
    getConfig,
    seedOf: strangerSeedOf,   // seeds public_commands before a new chat's entry exists
    beeperUpdate,   // /update beeper
    migrate: (args) => runMigrationsChild({ egptHome: EGPT_HOME, args, log: (m) => log.line?.(`[migrate] ${m}`) }),   // /migrate
    secretLink,   // /<handle> secret
    appDevices,   // /<handle> pair, devices
    floodBan,   // /unban, /bans
    banFind: (chats, who) => banLimb.find(chats, who),   // /ban <name>
    background,   // bare /agents lists it
    send: commandTranscript.send,
    msgAsk: (r) => msgRequest(r),   // /<handle> msg in a being's line: needs the operator's yes (msg_approval)
    exit: announceAndExit,
    writeRewindTarget: (ref) => writeFile(join(EGPT_HOME, 'rewind-target.txt'), ref, 'utf8'),
    loadState: _loadState, writeState: _writeState,   // /agents persists into conversations.yaml
    logTranscript: (ev, reply) => services.transcript.log(ev, reply),   // the one reply writer
    resolveConvRoom,   // the same resolver the relay reads
    transcriptTarget: contacts.transcriptTarget,   // /send and /read use the side room's own transcript file
    // A typed chat name → id, as the relay delivers it. No resolver: the name is refused.
    resolveChatId: earBridge.resolveChatId ? ((nameOrId, opts) => earBridge.resolveChatId(nameOrId, opts)) : null,
    // For /members' error messages.
    listChats: earBridge.listChats ? ((opts) => earBridge.listChats(opts)) : null,
    brains,   // /agents status
    // The brain's own seams, so /agents writes and evicts where the being lives.
    scopeOf: (being, ev) => brain.scopeOf(being, ev),
    evictWarm: (being, ev) => brain.evict(being, ev),
    // /agents compact|stop, on the warm key this being last ran here.
    compactBeing: (being, ev, opts) => {
      const key = brain.warmKey(being, ev);
      return key ? compaction.compactNow(key, opts) : { ok: false, reason: 'no turn has run here since this node started' };
    },
    stopBeing: (being, ev) => brain.stop(being, ev),
    warmStats: () => pool.stats(),   // /status
    shellConnected: () => shellPort.isConnected,   // /status
    gate: sendGuard.gate,   // /radio say's upload
    listEntityDirs,   // /radio
    // Only the shell has a status line to update.
    onRoomChange: (surface, slug) => {
      if (surface !== SHELL_SURFACE) return;
      shellPort.setHeader(shellHeaderAt(slug));
    },
    backlogOf: (ev) => spineLate?.backlogOf(ev) ?? [],   // /recap
    timeZone: transcriptTimeZone,
    commandTurn: async (o) => spineLate?.commandTurn(o) ?? null,   // /super
    // The Beeper operations of /fork, /send and /end, on the ear's port (where chat C lives).
    forkBridge: {
      editMessage:   (chatId, msgId, text)            => earBridge.editMessage(chatId, msgId, text),
      // `via`: the account that makes the group. `origin`: the chat it is made from.
      createGroup:   async (opts, { via = null, origin = null } = {}) => {
        const on = postBridgeFor(via);
        const created = await on.createGroup(origin, opts);
        const id = created?.chatID ?? created?.chatId;
        if (id) holds(on, id);
        return created;
      },
      // via 'primary' posts from the operator's account, 'secondary' through the mouth (else primary).
      // `unsigned` (/send): no node signature, still tracked for echo dedup. `being` (/msg): said by
      // that being's account and recorded as its line, with no stamp or layers, so a bot that answers
      // lines starting with its name reads it first.
      postReply:     async (chatId, text, replyToMessageID, { via = null, unsigned = false, canary = null, being = null, surface = null } = {}) => {
        if (being) {
          try { await heartbeatSay({ being, ns: chatId, ev: await services.identity.spineEvent(surface, chatId), text, tag: { skipSignature: true }, recordAs: being, what: 'msg' }); return true; }
          catch (e) { log.line?.(`[command] /msg: not delivered to ${chatId} — ${e?.message ?? e}`); return false; }
        }
        const opts = { replyTo: replyToMessageID, skipSignature: unsigned, canary };
        if (via === 'secondary' && await sayOnce({ chatId, text, opts, what: '/send' })) return true;
        return postBridgeFor(via === 'secondary' ? 'primary' : via).send(chatId, text, opts);
      },
      archiveChat:   (chatId, { via = null } = {})    => postBridgeFor(via).archiveChat(chatId),   // via: the connection /end arrived on
      chatAccountId: async (chatId) => { try { return (await sideChatRaw(chatId))?.accountID ?? null; } catch { return null; } },
      chatRaw:       (chatId)                         => sideChatRaw(chatId),   // side-group liveness
      chatTitle:     (chatId)                         => earBridge.getChatName(chatId),
      roomsInside:   (chatId)                         => !!telegramPort?.owns(chatId),   // a topic: everyone in the chat is in it
      topicParentOf: (chatId)                         => (telegramPort ? topicGroupOf(chatId) : null),
      listMessagesRaw: (chatId, opts = {})            => postBridgeFor(opts.via).listMessagesRaw(chatId, opts),   // /send reads the replied-to text
      // A group create needs the user id (`@whatsapp_lid-…`), not a phone: found in this account's rosters.
      resolveUserIdByPhone: (phoneDigits, opts) => earBridge.resolveUserIdByPhone(phoneDigits, opts),
      // The mouth account's arrival that passes `test`, seen or next: its copy of a side group's
      // opener names its own room. null without a mouth of its own.
      awaitMouthMessage: (test, ms) => {
        const mouth = postBridgeFor('secondary');
        if (mouth === earBridge) return Promise.resolve(null);
        const seen = (mouth.recentMessages?.(null) ?? []).find(test);
        return seen ? Promise.resolve(seen) : (mouth.awaitMessage?.(null, test, ms) ?? Promise.resolve(null));
      },
    },
    logToGroup,   // one metadata-only line per command
    reportUndelivered,
    requestLogin,   // returns an outcome token, never a credential
    onChromeLog: (m) => log.line?.(`[chrome] ${m}`),
    // A screen per browser group; /browser's control link goes to admin_channel.
    browserScreens, screenTunnel: createScreenTunnel({ egptHome: EGPT_HOME, screens: browserScreens, log: (m) => log.line?.(`[chrome] ${m}`) }),
    desktopScreen: screenHub,   // used when limbs.app.public_url is set
    adminChat: resolveAdminChat,
    onLog: (m) => log.line?.(`[command] ${m}`),
  });
  commands.run = commandTranscript.wrapRun(commands.run);

  // Cross-node being relay. Shell-aware bridge: a relay whose origin is the console must stream
  // back to the editor. getSelfChatId is the fallback when a relay_channel does not resolve; a
  // node-addressed command in an envelope runs on this node.
  // The mesh takes the per-chat resolver too: the origin chat and an envelope's room are on the
  // ear, not on another account's mouth. Shell-aware, so a reply reaches the console.
  const mesh = createMeshService({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, brain, getConfig, bodyEmojiOf, labelOf, getSelfChatId: selfChatId, loadState: _loadState, turns, onLog: (m) => log.line?.(`[mesh] ${m}`) });
  bridge.onEdit((e) => mesh.onEdit({ msgId: e.msgId, newText: e.newText }));

  // Limbs: a reply's own-line actions are stripped and executed after recording, confined to the
  // reply's own conversation; /media paths resolve against its folder.
  const resolveConvDir = async (ev) => {
    try { const slug = await contacts.resolve(ev.surface, ev.chatId, { chatName: ev.chatName }); return slug ? slugDir(ev.surface, slug) : null; }
    catch { return null; }
  };

  // Advice channel (mode: auto), the one cross-chat path: /ask posts to advice_channel and the
  // operator's quote-reply routes back. It must be a chat this node hears.
  const advice = createAdvice({ bridge, bridgeOf: rawBridgeOf, getConfig, onLog: (m) => log.line?.(`[advice] ${m}`) });
  // /email and /book: per agent (actions:); the outcome wakes the being.
  const mail = createEmail({ getConfig, fetch: fetchFn, readTranscript: (ev) => readTranscript(ev.chatId, { chatName: ev.chatName, network: ev.surface }), now, log: (m) => log.line?.(`[email] ${m}`) });
  const bookLimb = createBookLimb({ getConfig, fetch: fetchFn, ses: mail.ses, missingMail: mail.missing, now, log: (m) => log.line?.(`[book] ${m}`) });
  // /group: this chat's photo, title or description. The photo passes the /media containment check.
  const groupLimb = async (a, ev, being) => {
    let info = { [a.what]: a.value };
    if (a.what === 'photo') {
      const f = confinedFile(await resolveConvDir(ev), a.value);
      if (!f.ok) return { outcome: 'failed', detail: f.reason };
      info = { photo: f.path };
    }
    const r = await rawBridgeOf(being, ev.chatId).setChatInfo?.(ev.chatId, info);
    if (r == null) return { outcome: 'not-supported', detail: `this chat's bridge cannot change a group's ${a.what} (Telegram groups only)` };
    return r.ok ? { outcome: 'set' } : { outcome: 'failed', detail: r.reason };
  };
  // Records a being's post with its display id (the app's doors reply to and quote it). `via`: a
  // local mouth's room, so the chat's own copy is found by key. Never awaited by a turn.
  const notePosted = appDevices ? async ({ being = null, ev, text, id, via = null }) => {
    try {
      if (!ev?.chatId || ['app', 'room', 'agent', 'mcp', 'http'].includes(ev.surface)) return;
      let pid = (await id) ?? null;
      if (pid == null) return;
      const own = outbound(null, ev.chatId);
      if (via?.bridge && (via.bridge !== own.bridge || via.chatId !== ev.chatId)) {
        const hit = await peerMouth?.quote?.({ bridge: own.bridge, chatId: ev.chatId }, await own.keyOf(pid, 'posted', via)());
        if (!hit?.ok) { log.line?.(`[app] ${being} ${ev.chatId}: post #${pid} not found on the chat's own connection (${hit?.reason ?? 'no answer'}) — no id on the record`); return; }
        pid = hit.msgId;
      }
      await services.transcript.logPosted(ev, { being, id: msgIds.assign(ev.chatId, pid, now()), text });
    } catch (e) { log.line?.(`[app] ${being} ${ev?.chatId}: the post's id is not on the record — ${e?.message ?? e}`); }
  } : null;
  const actions = createReplyActions({ onPosted: notePosted, bridge, bridgeOf: rawBridgeOf, resolveMsgId: (chatId, id) => msgIds.resolve(chatId, id), peerMouth, onReacted: (r) => appReacted(r), bodyEmojiOf, labelOf, resolveConvDir, askAdvice: (a) => advice.ask(a), limbs: { ban: banLimb.ban, book: bookLimb.book, email: mail.email, group: groupLimb, msg: (a, ev, being) => msgLimb(a, ev, being), question: (a, ev, being) => questionLimb(a, ev, being) }, actionsOf: (being) => getConfig()?.agents?.[being]?.actions, handlesOf: (being) => { const agent = getConfig()?.agents?.[being]; return agent && typeof agent === 'object' ? [...wakeTokens(being, agent), String(being).toLowerCase()] : null; }, wake: async (r) => { if (spineLate) await placeChat(r.chatId, `[wake] ${r.being}`); return spineLate?.wakeOnBackground(r); }, onUndeliverable: ({ being, chatId, what, reason }) => reportUndelivered({ what, chatId, being, why: reason }), ffmpegCommand: tx.cliCfg.ffmpeg_command, onLog: (m) => log.line?.(`[actions] ${m}`) });

  // Heartbeats are declarative; the default `alive` command is visible in the readonly view like
  // any other. Liveness is the file's mtime; cwd is EGPT_HOME.
  const aliveCommand = 'echo beat > state/alive.txt';

  // A `silent:` beat goes to admin_channel; if unavailable, nowhere, never its own chat.
  const silentBeatAdminChat = async (ns) => {
    const r = await resolveAdminChat();
    if (r.chatId) return r.chatId;
    const why = r.reason === 'unset' ? 'not set in config.yaml'
      : r.reason === 'no-chat' ? `set but names no chat on this node (${JSON.stringify(r.to)})`
      : `unresolvable (${JSON.stringify(r.to)}: ${r.error})`;
    log.line?.(`[heartbeat] ${ns}: silent beat, but admin_channel is ${why} — nothing posted`);
    return null;
  };

  // An `agent:` heartbeat is a turn through brainpool.turn, so every access gate applies (a bare
  // script_path: runs outside them). Not handleInbound: gating decides about messages, and a beat
  // has no sender. The reply is said as that being; empty or "…" posts nothing; a failed turn
  // throws. `silent:` sends the reply to admin_channel instead.
  const dispatchHeartbeatTurn = async ({ being, ns, prompt, beingWritten, silent, to }) => {
    const target = chatIdForEntity(await _loadState(), ns);
    if (!target) throw new Error(`no conversation for ${ns} — not registered in conversations.yaml`);
    const ev = await services.identity.spineEvent(target.surface, target.chatId);
    const dest = silent ? null : await heartbeatDest({ ns, being, to });   // a bad `to:` fails before the turn is spent
    // beingWritten: from <entity>/heartbeats/; brain.turn refuses it for an 'all' or unboxed being
    const tag = { bodyEmoji: bodyEmojiOf(being), label: labelOf(being), agentSigOpen: agentSignatureOpenOf(being), agentSigClose: agentSignatureCloseOf(being), persona: being };
    const say = async (text) => {
      if (!silent) return heartbeatOut({ being, ns, dest, text, tag, recordAs: being, what: 'turn' });
      const chatId = await silentBeatAdminChat(ns);
      if (!chatId) return;   // fail-closed
      if (!(await sayOnce({ being, chatId, text, opts: tag, tag, what: 'turn' }))) throw new Error('not delivered to eGPT Admin');
    };
    // Text written before a tool use is said at once; `told`: how much has been.
    let told = 0, said = Promise.resolve(), notSaid = null;
    const onPartial = (partial, use) => {
      const train = typeof partial === 'string' ? partial : (partial?.text ?? '');
      if (!use?.tool || train.length <= told) return;
      const segment = train.slice(told).trim();
      told = train.length;
      if (!segment || isSilenceReply(segment)) return;
      said = said.then(() => say(segment)).catch((e) => { notSaid ??= e; log.line?.(`[heartbeat] ${ns}: mid-turn text not delivered — ${e?.message ?? e}`); });
    };
    const res = await brain.turn(being, { ...ev, line: prompt, body: prompt, beingWritten, cause: 'heartbeat' }, onPartial);
    await said;
    if (notSaid) throw notSaid;
    const text = String(res?.text ?? '').trim();
    if (isBrainFailureResult(res)) throw new Error(`the turn failed: ${text.slice(0, 200)}`);
    if (isSilenceReply(text)) return res;
    await say(text);
    return res;
  };

  // A `post:` beat (and a firing announcement): said in the node's own voice, recorded as
  // 'system'. `silent:`: to admin_channel, unrecorded.
  const dispatchHeartbeatPost = async ({ ns, text, silent, to }) => {
    if (silent) {
      const chatId = await silentBeatAdminChat(ns);
      if (!chatId) return false;
      return sayOnce({ being: null, chatId, text, opts: {}, tag: {}, what: 'post' });
    }
    await heartbeatOut({ being: null, ns, dest: await heartbeatDest({ ns, being: null, to }), text, tag: {}, recordAs: 'system', what: 'post' });
  };

  // The beat's own chat, or `to:` resolved as /msg does; throws if it cannot be said there. A
  // being's beat only where that being answers; a structural one only within its own
  // conversation_path. `ownEv` stays the beat's own chat (where /media files must be).
  const heartbeatDest = async ({ ns, being, to }) => {
    const state = await _loadState();
    const own = chatIdForEntity(state, ns);
    if (!own) throw new Error(`no conversation for ${ns} — not registered in conversations.yaml`);
    const ownEv = await services.identity.spineEvent(own.surface, own.chatId);
    if (!to) return { ev: ownEv, ownEv, name: ns };
    const hit = resolveTarget(state, to, await defaultNetwork(own.surface), { skip: MSG_SKIP_SURFACES });
    if (hit.error) throw new Error(`to: ${hit.error}`);
    const entry = getContact(state, hit.surface, hit.jid)?.entry;
    const allowed = being
      ? answersIn(entry, being)
      : !!entry?.slug && conversationPathOf(hit.surface, entry.slug) === conversationPathOf(own.surface, String(ns).slice(own.surface.length + 1));
    if (!allowed) throw new Error(`to: ${being ? `${being} does not answer in ${hit.name}` : `${hit.name} is not in this conversation's own folder`}`);
    return { ev: await services.identity.spineEvent(hit.surface, hit.jid), ownEv, name: hit.name };
  };

  // A beat's output: text, plus /media confined to the beat's own folder. Other actions have no
  // message to act on and are dropped. A /media that did not land fails the beat.
  const heartbeatOut = async ({ being, ns, dest, text, tag, recordAs, what }) => {
    const { prose, run, stripped } = actions.parse(text, dest.ev);
    const acted = run.length > 0 || stripped.length > 0;
    const say = acted ? prose : text;
    if (say) await heartbeatSay({ being, ns: dest.name, ev: dest.ev, text: say, tag, recordAs, what });
    for (const a of run) if (a.type !== 'media') log.line?.(`[heartbeat] ${ns}: /${a.type} dropped — a beat has no message to act on`);
    const media = run.filter((a) => a.type === 'media');
    const refused = stripped.filter((x) => /^\/media\b/i.test(x.raw)).map((x) => `${x.raw.slice(0, 80)} (${x.reason})`);
    const { ran } = media.length ? await actions.execute(media, stripped, dest.ev, { being, confineEv: dest.ownEv }) : { ran: [] };
    const lost = [...refused, ...media.filter((a) => !ran.includes(a)).map((a) => a.path)];
    if (lost.length) throw new Error(`/media not sent: ${lost.join(', ')}`);
  };

  // Recorded first, then one send (not the reply train: its placeholder is matched by text and
  // could bind to a message another turn is streaming). Not said: throws.
  const heartbeatSay = async ({ being, ns, ev, text, tag, recordAs, what }) => {
    await services.transcript.log(ev, { text, being: recordAs });
    const onSent = (sent) => notePosted?.({ being: recordAs, ev, text, ...sent });
    if (!(await sayOnce({ being, chatId: ev.chatId, text, opts: tag, tag, what, onSent }))) throw new Error(`not delivered to ${ns}`);
  };

  // Records which connection holds a chat nothing has arrived in yet, before a scheduled send:
  // else the mouth is chosen and may not have that room. Each connection is asked for the chat,
  // ears first. `what` is the log prefix.
  const placeChat = async (chatId, what) => {
    if (connectionOfBridge.size < 2) return;
    if (!chatId || limbOwns(chatId) || connectionHolding(chatId)) return;
    for (const [b, connection] of connectionOfBridge) {
      let raw = null;
      try { raw = await b.chatRaw?.(chatId); } catch { /*  // unreadable here: ask the next */ }
      if (!raw) continue;
      rememberArrival(chatId, connection);
      log.line?.(`${what}: ${chatId} is a chat on '${connection}' — recorded, so its sends start there`);
      return;
    }
    log.line?.(`${what}: NO CONNECTION HOLDS ${chatId} — asked ${[...connectionOfBridge.values()].map((c) => `'${c}'`).join(', ')}; its sends will fail until the chat is reachable`);
  };
  const placeHeartbeatChat = async ({ ns, name, to }) => {
    if (connectionOfBridge.size < 2) return;
    const state = await _loadState();
    const own = chatIdForEntity(state, ns);
    if (!to) { if (own) await placeChat(own.chatId, `[heartbeat] ${name}`); return; }
    // A `to:` beat says everything in the target.
    const hit = own ? resolveTarget(state, to, own.surface, { skip: MSG_SKIP_SURFACES }) : null;
    if (hit && !hit.error) await placeChat(hit.jid, `[heartbeat] ${name} to ${hit.name}`);
  };

  // closed_chats: the notice at boot and on each swap; the reminder is in spine classify.
  const closedChats = createClosedChats({
    getConfig, loadState: _loadState, writeState: _writeState, now,
    say: async (chatId, text) => { await placeChat(chatId, '[closed]'); return sayOnce({ chatId, text, opts: { systemLine: true }, what: 'closed' }); },
    onLog: (m) => log.line?.(`[closed] ${m}`),
  });
  const announceClosed = () => Promise.resolve().then(closedChats.announce).catch((e) => log.line?.(`[closed] notice failed: ${e?.message ?? e}`));

  // A being's command beat runs boxed (createHeartbeatBoxRunner).
  const spawnHeartbeatBoxed = createHeartbeatBoxRunner({
    loadState: _loadState, sandboxedOf: (being, ev) => brain.sandboxed(being, ev), getConfig,
    spawn: spawnFn, beingLink, onLog: (m) => log.line?.(`[heartbeat] ${m}`),
  });

  const heartbeatLoader = createHeartbeatLoader({
    resolver: configResolver, aliveMs, aliveCommand, now, dispatchTurn: dispatchHeartbeatTurn, dispatchPost: dispatchHeartbeatPost, placeChat: placeHeartbeatChat,
    spawnBoxed: spawnHeartbeatBoxed, beingLink,
    // `browser: true` beats start the browser first.
    startBrowser: async (ns) => { const t = chatIdForEntity(await _loadState(), ns); return t ? commands.startBrowser(await commands.browserConversationOf(t.surface, t.chatId)) : { ok: false, detail: `no conversation for ${ns}` }; },
    // Command beats get process.env plus what the loader adds.
    spawn: spawnFn, env: process.env, egptHome: EGPT_HOME, procCwd: process.cwd(),
    io: { writeFile, mkdir, readFile },   // an `agent:` beat reads its *.x.md fresh each run
    onLog: (m) => log.line?.(`[heartbeat] ${m}`),
    onFailed: ({ name, reason }) => logToGroup(`⚠️ ${getConfig()?.node_name ?? '?'} · beat ${name} failed — ${reason.split('\n')[0].trim().slice(0, 120)}`),
  });

  // The loader registers into the registry the spine ticks; it reloads on message arrival.
  services.heartbeats = heartbeatLoader.wrapRegistry(services.heartbeats);

  // Phase 1: collect before createSpine, because the tick must be at most the finest cadence
  // (floor 500ms; tickMs <= 0 = no timer).
  const { finestMs } = await heartbeatLoader.collect();
  const livenessEveryMs = () => (cfg.liveness?.every_ms > 0 ? cfg.liveness.every_ms : LIVENESS_EVERY_MS);   // read each liveness tick
  const livenessBackgroundEveryMs = () => (cfg.liveness?.background_every_ms > 0 ? cfg.liveness.background_every_ms : LIVENESS_BACKGROUND_EVERY_MS);   // an unchanged background status, reposted
  const livenessBackgroundChangeMs = () => (cfg.liveness?.background_change_ms > 0 ? cfg.liveness.background_change_ms : LIVENESS_BACKGROUND_CHANGE_MS);   // minimum wait before a changed one
  const effectiveTickMs = tickMs > 0 ? Math.max(500, Math.min(tickMs, finestMs ?? tickMs, livenessEveryMs())) : tickMs;

  // The loop guard (loop_guard.inbound { turns, window in minutes }): pauses a chat on a rate of
  // non-human turns or on repetition; a human message resets it. turns -1 = off, window -1 = count
  // consecutive only. A conversation's own block overrides.
  const guard = createStopGuard({
    turns: Number.isFinite(loopGuard.inbound.turns) ? loopGuard.inbound.turns : 6,
    window: Number.isFinite(loopGuard.inbound.window) ? loopGuard.inbound.window : 2,
    onLog: (m) => log.line?.(`[guard] ${m}`),
  });
  const guardOverride = async (surface, chatId) => {
    try { return inboundOverrideOf(getContact(await _loadState(), surface, chatId)?.entry); }
    catch { return null; }
  };
  try {
    const n = legacyEntryCount(await _loadState());
    if (n) log.line?.(`[loop_guard] deprecated per-conversation guard: on ${n} conversations.yaml entr${n === 1 ? 'y' : 'ies'} — read as loop_guard.inbound for one release; migration 0044 moves them`);
  } catch { /*  // the registry's readers report a broken file */ }
  try {
    const note = retiredSplitTunnelNote(cfg, await _loadState());
    if (note) log.line?.(`[boot] ${note}`);
  } catch {  }
  // Our own frame (turn kind 'echo'). Unsigned (a person) is not ours.
  const fromThisNode = (ev) => ev?.fromNode != null && !fromOtherNode(getConfig(), ev);
  // A chat that trips a per-chat send-rate rule is paused (cleared by RESUME), told so, and logged
  // once. A mouth room counts as its home chat; the shell is not counted.
  sendGuard.bindChats({
    keyOf: (chat) => (shellPort.owns(chat) ? null : shortChatId(peerMouth?.homeChatOf?.(chat) ?? chat)),
    lineOf: normalizeLine,
    isPaused: (key) => guard.blocked(anyChannel(key)),
    onTrip: (key, { chat, name, why }) => {
      guard.stopChannel(anyChannel(key));
      const home = peerMouth?.homeChatOf?.(chat) ?? chat;
      Promise.resolve(sayOnce({ chatId: home, text: pauseNotice(`send-rate guard, ${why}`), opts: { bypassLoopGuard: true }, what: 'guard' })).catch((e) => log.line?.(`[guard] could not announce the pause in ${home}: ${e?.message ?? e}`));
      const guardLine = logMsg('send_rate_guard', { chat: name ?? home, why });
      if (guardLine) Promise.resolve(logToGroup(guardLine)).catch(() => {});
    },
  });

  // Room brain-member relay: a room message goes to each member, whose reply streams into the room
  // and re-enters as a non-human turn, stamped with the member id. Members are read through
  // resolveConvRoom, which /members writes through. This sender takes the same per-chat resolver
  // and mouth as the persona's.
  const memberSender = createSender({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, bodyEmojiOf: () => '🤖', labelOf: (id) => id, peerMouth, onLog: mouthLog });
  const _adapterMods = new Map();
  const roomRelay = createRoomRelay({
    resolveMembers: memberResolver,
    adapterOf: async (name) => {
      if (!name) return null;
      if (!_adapterMods.has(name)) _adapterMods.set(name, await loadAdapterModule(name));
      return _adapterMods.get(name);
    },
    // A member's tab lives in its room's browser-group Chrome.
    streamFromTab: async (o, ev) => { const { client } = await commands.chatChromeOf(ev?.surface, ev?.chatId); if (!client) throw new Error('no browser for this room'); return client.streamFromTab(o); },
    activateTarget: async (id, ev) => (await commands.chatChromeOf(ev?.surface, ev?.chatId)).client?.activateTarget(id),
    openStream: (memberId, chatId, opts = {}) => (opts.asBeing ? services.sender : memberSender).open(chatId, { being: memberId, replyTo: opts.replyTo ?? null }),
    placeChat: (chatId) => placeChat(chatId, '[relay]'),
    operatorOf: () => ({ name: getConfig().limbs?.app?.operator_name, verified: (ev) => ev.surface === 'mcp' || isOwner(ev, getConfig()) }),   // mcp reserves the operator's name
    showsMembers: (chatId) => !!httpPort?.owns(chatId),   // a chatbox widget shows its team's lines
    // No transcript seam: a tunnelled message is recorded by the room's own ingestion.
    onLog: (m) => log.line?.(`[relay] ${m}`),
  });

  // A relay_channel chat is transit (no record, no dispatch); another node's signature wakes
  // nobody. Opt-in: turn_timeout_ms absent or <= 0 = none.
  const turnTimeoutMs = Number.isFinite(cfg.turn_timeout_ms) ? cfg.turn_timeout_ms : 0;
  // A changed config.yaml is applied here: validated, then swapped in live, unless a restart-only
  // key moved (config-swap.mjs RESTART_KEYS), which leaves the running config for /restart.
  let saidNameNote = namesMode.note;   // log each cleaning note once
  const applyConfig = () => {
    const next = readConfig() ?? {};
    try { assertConfig(next); } catch (e) { return { error: e?.message ?? String(e) }; }
    // An unfit node_name is cleaned, never refused.
    { const note = namesModeOf(next).note; if (note && note !== saidNameNote) log.line?.(`[room-files] ${note} (restart to apply)`); saidNameNote = note; }
    const restart = restartKeysChanged(cfg, next);
    if (restart.length) return { restart, autoRestart: next.auto_restart_on_config_change === true };
    const changed = changedKeys(cfg, next);
    cfg = next;
    fillWakeWords();
    shellPort.setHeader(shellHeaderAt(commands.currentRoomOf(SHELL_SURFACE)));
    Promise.resolve(heartbeatLoader.reload()).catch((e) => log.line?.(`[config] heartbeat reload after the swap: ${e?.message ?? e}`));
    announceClosed();
    return { changed };
  };
  // The lag probe: loop delay and queues, to log_to_group while lagging.
  const lagProbe = lagProbeIn ?? createLagProbe({
    config: () => getConfig()?.lag_probe, now,
    report: (text) => { const line = logMsg('lag_probe', { details: text }); return line ? logToGroup(line) : false; },
    note: (m) => log.line?.(`[lag] ${m}`),
    backlog: () => ({ fast: spine.stats(), turns: turns.busy() }),
  });
  // backgroundWork is what a restart drain waits for: nothing when the daemon holds the sessions.
  // allBackground is what a /standdown ends.
  const askNoEdit = new WeakSet();   // posts that refused an edit
  let asking = null;   // the tick's pass, while it runs
  // Releases sandbox pins removed from conversations.yaml (real node only).
  const sandboxPins = ingest ? createSandboxPinReleaser({ loadState: _loadState, evictWarm: (being, ev) => brain.evict(being, ev), onLog: (m) => log.line?.(`[sandbox-pins] ${m}`) }) : null;
  // Texts that come late: a note whose transcriber was unreachable, and what a `synced` rung's wait missed.
  const lateTranscripts = createLateTranscripts({
    transcribe: tx.transcribe, audioCfg: tx.cliCfg,
    transcriptOf: (surface, chatId) => contacts.transcriptPathOf(surface, chatId),
    nodes: tx.syncedFrom, transcriptsOf: tx.transcriptsOf, asked: tx.asked, now, timeZone: transcriptTimeZone,
    statePath: join(EGPT_HOME, 'state', 'late-transcripts.json'),
    chats: async () => {
      const state = await _loadState();
      const all = Object.entries(state.contacts ?? {}).flatMap(([surface, m]) => Object.entries(m ?? {}).map(([chatId, e]) => ({ surface, chatId, chatName: e?.pushedName || chatId })));
      return Promise.all(all.map(async (c) => ({ ...c, path: await contacts.transcriptPathOf(c.surface, c.chatId, state) })));
    },
    platformIdOf: (chatId, id) => msgIds.resolve(chatId, id),
    pending: (chatId, id) => (background?.transcribing() ?? []).some((t) => t.chatId === chatId && (msgIds.displayOf(chatId, t.msgId) ?? String(t.msgId)) === id),
    deliver: async (body, from) => {
      await spineLate.handleInbound({ body, from });
      if (from.network === 'app') appPort?.lateText(from.chatId, from.msgKey, body.replace(VOICE_MARK, ''));
    },
    report: async (r) => { const line = logMsg('untranscribed_notes', r); if (line) { log.line?.(`[late-transcripts] ${line}`); await logToGroup(line); } },
    onLog: (m) => log.line?.(`[late-transcripts] ${m}`),
  });
  const spine = createSpine({ batches, readStore, notePosted, lateTranscripts, timelines, ingested: appLinks?.observe, bridge, bridgeOf: rawBridgeOf, peerMouth, brain, turns, ...services, commands, mesh, actions, turnWork: appWork, backgroundWork: () => (cliHost ? [] : liveBackground()), allBackground: liveBackground, backgroundOutcome, background, beeperUpdate, egptUpdate, sandboxPins, warmPool: pool, advice, ingestAsk: { isAnswer: ingestConsumes, answer: answerIngest, ask: askMention, tick: asksTick }, guard, guardOverride, fromThisNode, say: sayOnce, logToGroup: (text) => logToGroup(text), logLine: logMsg, stopSwitch, isSelfChat, isTransit: (ev) => isRelayChannelChat(getConfig(), ev), remindClosed: closedChats.remind, roomRelay, readTranscript, readAccum, refreshConfig: heartbeatLoader.reload, applyConfig, configBootHash, readConfigHash, requestRestart: () => announceAndExit(43), radioRelay: radioRelay.relay, synthesize: vx.synthesize, voice: vx.voice, labelOf, timeZone: transcriptTimeZone, clock: { now }, log, turnTimeoutMs, livenessEveryMs, livenessBackgroundEveryMs, livenessBackgroundChangeMs, tickMs: effectiveTickMs, setInterval: setIntervalFn, clearInterval: clearIntervalFn, probe: lagProbe, intakeCap: () => intakeCap(lagProbe.load?.()), stopPhrase: () => getConfig()?.stop_phrase });
  appLiveTurns = spine.liveTurns;
  // An operator answer in the advice channel re-enters as a turn in the origin chat.
  advice.useDispatch(spine.handleInbound);
  spineLate = spine;

  // Phase 2: register every heartbeat on the spine's registry. The alive beat is a command, so a
  // long brain turn never looks like a wedge.
  await heartbeatLoader.activate({ stats: spine.stats, tickMs: effectiveTickMs });

  // Lines wait until held sessions are adopted: a turn must not open a key adoption will fill.
  let adoptionDone = null;
  const adopted = cliHost ? new Promise((r) => { adoptionDone = r; }) : null;
  spine.start({ after: adopted });
  mcpSeatAll();
  setTimeout(() => timelines.startBackfills(), 60_000).unref?.();   // pending timeline backfills resume
  lagProbe.start();
  chatMap.start();
  spine.tick();   // so alive.txt exists at once
  announceClosed();

  // After adoption: reconcile background work and finish voice notes the last spine left pending.
  const afterAdoption = () => {
    if (!background) return;
    background.reconcile();
    background.resume({
      transcribe: tx.transcribe, audioCfg: tx.cliCfg, roomDirOf,
      wake: { wakeWords, voiceWakeWords, addressWithoutAt },
      deliver: (body, from) => spine.handleInbound({ body, from }),
      saveAudio: (m, from) => ((from.connection ?? null) === null || inboundConnections.includes(from.connection) ? onMediaSaved(m) : null),
      unlisten: (from) => {
        rememberArrival(from.chatId, from.connection);
        const out = outbound(null, from.chatId);
        return out.react(from.msgKey, LISTENING_REACTION, out.keyOf(from.msgKey, 'listening'), 'listening', { remove: true });
      },
    }).catch((e) => log.line?.(`[background] resume failed: ${e?.message ?? e}`));
  };
  // Adopt the daemon's held sessions into the warm pool; what they emitted meanwhile is replayed,
  // which can wake them, hence after the spine exists. What cannot be adopted is ended.
  if (cliHost) (async () => {
    const held = await readFile(heldFile, 'utf8').then(JSON.parse).catch(() => null) ?? {};   // none after a crash
    await unlink(heldFile).catch(() => {});
    for (const h of await cliHost.list()) {
      const m = h.meta ?? {};
      const [being, , surface, slug] = String(h.key ?? '').split(':');   // a fork's key adds :<fork>
      if (h.held) continue;   // this spine's own spawn
      if (!m.opened || pool.has(h.key)) { log.line?.(`[cli-host] ending held ${h.key} pid ${h.pid} — ${m.opened ? 'the key is already open' : 'nothing to adopt it with'}`); cliHost.kill(h.hid); continue; }
      if (!defaultIsAlive(h.pid)) { log.line?.(`[cli-host] dropping held ${h.key} pid ${h.pid} — its process is gone`); cliHost.kill(h.hid); continue; }
      try {
        const a = await cliHost.adopt(h.hid);
        const link = m.link && beingLink.forBeing({ being, surface, slug, boxed: m.opened.sandboxed === true });
        brain.adoptKey(h.key, held[h.key] ?? m.conv);
        // A turn still running is shown as working until it ends.
        const say = adoptedSignal({ turns, transcript: services.transcript, conv: a.orphan ? brain.convOfKey(h.key) : null, id: `adopted:${h.key}`, train: getConfig()?.dispatch?.thinking_train });
        say('working');
        pool.adopt(h.key, { onTurnEnd: () => say('done'), brainOptions: { ...m.opened, sessionId: a.sessionId ?? m.sessionId ?? null, adopt: a, ...(link ? { beingLink: { mint: () => link.mint(m.link) } } : {}) }, klass: m.klass, idleTtlMs: m.idleTtlMs, opened: m.opened, launch: m.launch ?? undefined });
        log.line?.(`[cli-host] adopted ${h.key} pid ${a.pid}${a.background?.length ? ` (${a.background.length} background task(s))` : ''}${a.orphan ? ' — a turn still running' : ''}`);
      } catch (e) { log.line?.(`[cli-host] could not adopt ${h.key}, ending it: ${e?.message ?? e}`); cliHost.kill(h.hid); }
    }
  })().catch((e) => log.line?.(`[cli-host] adoption failed: ${e?.message ?? e}`)).finally(() => { adoptionDone(); afterAdoption(); });
  else afterAdoption();

  // The console feeds the same dispatch. start() binds and holds the port (an unbound one could
  // be squatted), real node only.
  shellPort.onMessage((msg) => spine.handleInbound(redirectShellToRoom(msg, { currentRoomOf: commands.currentRoomOf, claim: shellPort.claim })));
  if (ingest) shellPort.start();

  // Back-up announce after a lifecycle command or a daemon-caught crash (the sidecar), else
  // "started". Real node only. Said through sayOnce: the Self chat is a room on the ear, which
  // the mouth's account may not have.
  if (ingest) (async () => {
    let sc; try { sc = JSON.parse(await readFile(sidecar, 'utf8')); } catch { sc = null; }
    if (sc) {
      try { await unlink(sidecar); } catch {}
      const nowSha = shortSha();
      const head = (sc.preSha && sc.preSha !== nowSha) ? `${sc.preSha} → ${nowSha}` : nowSha;
      const pids = (sc.pid && sc.pid !== process.pid) ? `pid ${sc.pid} → ${process.pid}` : `pid ${process.pid}`;
      const subject = gitOut(['log', '-1', '--format=%s']);
      // state/last-upgrade.json feeds the app's server panel.
      if (/^\/upgrade/.test(sc.kind ?? '') && sc.preSha && sc.preSha !== nowSha) await writeFile(join(EGPT_HOME, 'state', 'last-upgrade.json'), JSON.stringify({ at: new Date(now()).toISOString(), from: sc.preSha, to: nowSha, kind: sc.kind })).catch((e) => log.line?.(`[announce] last-upgrade: ${e?.message ?? e}`));
      // sc.note / sc.outcome come from daemon-runtime.mjs: what the daemon did on its own.
      if (sc.origin != null) {
        const did = sc.outcome ? `${sc.kind}: ${sc.outcome}` : sc.kind;
        await ackIssuer(sc.origin, `✅ ${nodeName()} back up (${head})${did ? ` — ${did}` : ''}${sc.note ? `\n⚠️ ${sc.note}` : ''}`);
      }
      try { await sayLifecycle(sc.chatId, logMsg('back_up', { head, pids, kind: sc.kind ?? '', outcome: sc.outcome ?? '', note: sc.note ?? '', subject, details: `${sc.outcome ? ` — ${sc.kind}: ${sc.outcome}` : ''}${sc.note ? `\n\n⚠️ ${sc.note}` : ''}${subject ? `\n\n${subject}` : ''}` })); }
      catch (e) { log.line?.(`[announce] ${e?.message ?? e}`); }
      return sc.chatId;
    }
    const nowSha = shortSha();
    const subject = gitOut(['log', '-1', '--format=%s']);
    try { await sayLifecycle(announceChatId(), logMsg('started', { sha: nowSha, pid: process.pid, subject, details: subject ? `\n\n${subject}` : '' })); }
    catch (e) { log.line?.(`[announce] ${e?.message ?? e}`); }
    return announceChatId();
  })()
    // ask_on_boot: one follow-up line, so the line above never waits for the fetch.
    .then(async (chatId) => { const ask = await egptUpdate?.askOnBoot(); if (ask) await sayLifecycle(chatId, ask); })
    .catch((e) => log.line?.(`[announce] ${e?.message ?? e}`));
  // Why the sync switch stayed off, once, to the admin chat.
  if (syncMode.why) {
    const line = logMsg('sync_refused', { why: syncMode.why });
    if (line) Promise.resolve().then(() => noticeToChannel({ configKey: 'admin_channel', text: line, what: 'sync', tag: 'sync' })).catch((e) => log.line?.(`[sync] ${e?.message ?? e}`));
  }

  // What this start took back, once, to the admin chat.
  for (const { file, kept } of edits.back) {
    const line = logMsg('config_returned', { file, kept });
    if (line) Promise.resolve().then(() => noticeToChannel({ configKey: 'admin_channel', text: line, what: 'sync', tag: 'config-return' })).catch((e) => log.line?.(`[config-return] ${e?.message ?? e}`));
  }

  // Drain the outboxes once at boot, for what was left while the spine was down.
  if (ingest) Promise.resolve().then(() => outboxDrain.atBoot({ chatId: selfChatId() })).catch((e) => log.line?.(`[outbox] boot sweep: ${e?.message ?? e}`));

  // `/to <chatId>`: the text enters a registered chat as the owner's line. ingest.show posts it
  // first; unless ingest.auto, it waits for an owner's yes.
  const ingestSurface = (state, chatId) => Object.keys(state?.contacts ?? {}).find((s) => state.contacts[s]?.[chatId]);
  const ingestNetwork = (surface) => (surface === SHELL_SURFACE ? 'shell' : surface);
  async function ingestTo({ chatId, text, files = [] }) {
    const state = await _loadState();
    const surface = ingestSurface(state, chatId);
    if (!surface || !(text || files.length)) { log.line?.(`[ingest] /to ${chatId} ignored: ${surface ? 'no text' : 'no conversation with that id'}`); return; }
    await placeChat(chatId, '[ingest]');   // nothing may have arrived in it since boot
    const saved = [], lost = [];
    for (const [i, p] of files.entries()) {
      const ext = extname(p).slice(1).toLowerCase();
      const kind = mediaKind(MIME_BY_EXT[ext], ext);
      // saved and announced as a limb does an inbound attachment
      const r = await media.save({ chatID: chatId, chatName: state.contacts[surface][chatId].pushedName ?? null, network: ingestNetwork(surface), senderName: cfg.user_name ?? null, ts: now(), msgId: `ingest${i + 1}`, kind, mime: MIME_BY_EXT[ext] ?? null, fileName: basename(p), localPath: p });
      if (r) saved.push(savedEntry(r, { kind, localPath: p, fileName: basename(p) }));
      else { lost.push(p); log.line?.(`[ingest] /to ${chatId}: /file ${p} not attached — missing or unreadable`); }
    }
    const body = withMediaLines(text, saved);
    const show = cfg.ingest?.show !== false;
    const auto = cfg.ingest?.auto === true;
    const ask = auto ? null : (String(cfg.ingest?.ask ?? '').trim() || INGEST_ASK);
    const who = `📥 ${cfg.user_name ?? 'owner'} (ingest)`;
    const ids = [];
    if (show) for (const m of saved) ids.push(await ingestPost(chatId, (on, room) => on.sendMedia?.(room, m.savedPath, { caption: who })));
    const head = [show && `${who}: ${text}`.trim(), ...lost.map((p) => `⚠️ /file ${p}: missing or unreadable`)].filter(Boolean).join('\n');
    const question = [head, ask].filter(Boolean).join('\n\n');
    const expiresAt = auto ? null : ingestAsks.deadline();
    const shown = askShown(question, expiresAt, chatId);
    let postId = null;
    if (show || ask) { postId = await ingestPost(chatId, (on, room) => on.send?.(room, shown.text, { systemLine: true })); ids.push(postId); }
    if (auto) { await dispatchIngest(chatId, body); return; }
    const posted = ids.filter((id) => id != null).map(String);
    if (!posted.length) { log.line?.(`[ingest] /to ${chatId}: the question has no posted message an owner can answer — not dispatched`); return; }
    await ingestAsks.add({ chatId, ids: posted, body, ...askClock(expiresAt, shown.minutes, postId, question, [head, INGEST_EXPIRED].filter(Boolean).join('\n\n')) });
    log.line?.(`[ingest] /to ${chatId}: asked (#${posted.join(' #')}) — waiting for an owner's yes / no${expiresAt != null ? `, ${minutesLeft(expiresAt - now())} min` : ''}`);
  }
  // One post, returning its id as the chat's own connection holds it (the copy an owner replies to).
  async function ingestPost(chatId, act) {
    const out = outbound(null, chatId);
    let id = null;
    await out.say(async (on, room) => {
      const r = await act(on, room, on === out.bridge);
      if (!r || r.blocked) return false;
      id = (await r.confirmedId) ?? null;
      if (id != null && on !== out.bridge) {
        const hit = await peerMouth?.quote?.({ bridge: out.bridge, chatId }, await out.keyOf(id, 'ingest', { bridge: on, chatId: room })());
        if (!hit?.ok) log.line?.(`[ingest] /to ${chatId}: post #${id} not found on the chat's own connection (${hit?.reason ?? 'no answer'}) — an answer to it cannot be matched`);
        id = hit?.ok ? hit.msgId : null;
      }
      return true;
    }, { what: 'ingest' });
    return id;
  }
  async function dispatchIngest(chatId, body) {
    const state = await _loadState();
    const surface = ingestSurface(state, chatId);
    if (!surface) { log.line?.(`[ingest] /to ${chatId} ignored: no conversation with that id`); return; }
    const st = mentionStatus(body, wakeWords, { addressWithoutAt });
    // not awaited: the turn must not hold the box
    spine.handleInbound({ body, from: {
      chatId, chatName: state.contacts[surface][chatId].pushedName ?? null,
      network: ingestNetwork(surface),
      userId: ownersOf(cfg, surface)[0] ?? null, senderName: cfg.user_name ?? null,
      authorized: true, via: 'ingest', msgKey: null, atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
    } }).catch((e) => log.line?.(`[ingest] /to ${chatId}: ${e?.message ?? e}`));
  }
  // A mention allowed_users turned away: one question per being. Whoever may wake it answers; yes
  // passes the line to that being alone.
  async function askMention(ev, asked) {
    const sender = ev.fromBeing;
    const kept = JSON.parse(JSON.stringify(ev));
    for (const { being, target } of asked) {
      // Quotes the sentence naming the being, under the being's own post (its id is the chat
      // connection's, so a local mouth's post does not reply to it).
      const agent = Object.entries(cfg.agents ?? {}).find(([k]) => k.toLowerCase() === being)?.[1];
      const quote = mentionQuote(ev.body, [being, ...(agent?.handles ?? [])]);
      const question = mentionAsk(sender, being, quote);
      const expiresAt = ingestAsks.deadline();
      const shown = askShown(question, expiresAt, ev.chatId);
      const id = await ingestPost(ev.chatId, (on, room, own) => on.send?.(room, shown.text, { systemLine: true, ...(own && ev.msgId != null ? { replyTo: String(ev.msgId) } : {}) }));
      if (id == null) { log.line?.(`[ingest] @${being} ${ev.chatId}: the question has no posted message an allowed user can answer — not asked`); continue; }
      await ingestAsks.add({ chatId: ev.chatId, ids: [String(id)], being, ev: kept, target, ...askClock(expiresAt, shown.minutes, id, question, mentionExpired(sender, being, quote)) });
      log.line?.(`[ingest] @${being} ${ev.chatId}: asked (#${id}) — ${sender}'s line waits for a yes / no from whoever may wake it (the Operator or its allowed_users lists)${expiresAt != null ? `, ${minutesLeft(expiresAt - now())} min` : ''}`);
    }
  }
  // /msg from a being only asks: an owner's yes sends it, config msg_approval: false sends at
  // once, the operator's own typed line is not asked. The question shows the whole text, so a
  // longer one is refused, never cut.
  const MSG_ASK_SHOWN = 600;
  const MSG_ASK_PENDING = 3;
  // The glyph leads so the being's name never opens the line as an address.
  const msgQuestion = (being, name, text) => `✋ ${labelOf(being)} → ${name}:\n${text}\n\nsend it? reply yes / no`;
  const msgExpired = (being, name, text) => `⌛ ${labelOf(being)} → ${name}:${text ? `\n${text}\n` : ''}\nexpired, not sent`;
  // Several chats fit: the text, then the numbered chats.
  const msgWhich = (being, msg, text, lines) => `✋ ${labelOf(being)} → ${msg.label}:${text ? `\n${text}\n` : ''}\n¿which chat? reply with the number, or no\n${lines.join('\n')}`;
  // A system line; with `ev` it is recorded too.
  async function msgSay(chatId, text, ev = null) {
    try {
      if (ev) await services.transcript.log(ev, { text, being: 'system' });
      await sayOnce({ chatId, text, opts: { systemLine: true }, what: 'msg' });
    } catch (e) { log.line?.(`[msg] ${chatId}: ${e?.message ?? e}`); }
  }
  // The plan: { hit, label, from, anywhere } or { error }. A being reaches only chats it answers
  // in, unless every chat this line comes from is a signed-in connector's; an open connector
  // among them refuses. `scope` is the being's conversation, `origins` the chats being answered.
  // The source is the chat itself, since a topic or fork has no slug of its own.
  function originReach({ being, scope, origins = [] }) {
    const cfg = getConfig();
    const chats = [...origins, ...brain.runningChats(being, scope).map((c) => c.chatId)];
    if ([scope.chatId, ...chats].some((c) => isOpenConnector(cfg, c))) return { open: true, anywhere: false };
    return { open: false, anywhere: chats.length > 0 && chats.every((c) => isSignedInConnector(cfg, c)) };
  }
  async function msgPlan({ ev, being, term, scope = { surface: ev.surface ?? surfaceOf(ev.network), chatId: ev.chatId }, origins = [ev.chatId], operator = false }) {
    const reach = originReach({ being, scope, origins });
    if (reach.open) return { error: '/msg is not available in a public conversation' };  // anyone with the address speaks there
    if (getConfig()?.msg === false) return { error: 'off on this node (msg: false)' };
    const surface = ev.surface ?? surfaceOf(ev.network);
    if (surface === 'http') return { error: 'not from a chatbox' };
    if (!being) return { error: 'it does not answer there' };
    const state = await _loadState();
    const anywhere = operator || reach.anywhere;
    // Only chats the being may reach are offered or matched.
    const hit = resolveChoose(state, term, { skip: MSG_SKIP_SURFACES, not: ev.chatId, accept: anywhere ? null : (_jid, entry) => answersIn(entry, being) });
    if (hit.choices) return { ...hit, error: choiceRefusal(state, hit), anywhere };
    if (hit.error) return { error: hit.error };
    if (hit.jid === ev.chatId) return { error: 'that is this chat' };
    if (!(anywhere || answersIn(getContact(state, hit.surface, hit.jid)?.entry, being))) return { error: `${being} does not answer in ${hit.name}` };
    if (!getContact(state, surface, ev.chatId)) return { error: 'this chat has no conversation on this node to send from' };
    return { hit, label: targetLabel(hit, surface), from: { surface, chatId: ev.chatId }, anywhere };
  }
  // The approved delivery, by chat id; /media files are confined to the source chat's folder.
  // Returns the destination's name or throws what the chat is told.
  async function msgDeliver({ being, from, to, text, anywhere = false }) {
    const state = await _loadState();
    if (!(anywhere || answersIn(getContact(state, to.surface, to.jid)?.entry, being))) throw new Error(`${being} does not answer in ${to.name} any more`);
    await placeChat(to.jid, '[msg]');   // nothing may have arrived in it since boot
    const dest = { ev: await services.identity.spineEvent(to.surface, to.jid), ownEv: await services.identity.spineEvent(from.surface, from.chatId), name: to.name };
    await heartbeatOut({ being, ns: from.chatId, dest, text, tag: { skipSignature: true }, recordAs: being, what: 'msg' });
    return dest.name;
  }
  // The send API (`send <target> [--file <rel>] [-- <text>]`): a being says something in a chat
  // it answers in without the operator's yes, always recorded. Only an unboxed regular|all being.
  // The audit line never carries the text.
  async function beingSend({ who, args }) {
    const being = String(who?.being ?? '');
    const flat = (v) => String(v ?? '').replace(/\s+/g, ' ').slice(0, 120);
    const refuse = (reason, detail) => { log.line?.(`[send] ${flat(being)} (${flat(who?.surface)}/${flat(who?.slug)}) → ${flat(args?.target)}: REFUSED (${reason}): ${flat(detail)}`); return { ok: false, reason, detail }; };
    const term = typeof args?.target === 'string' ? args.target.trim() : '';
    const body = typeof args?.text === 'string' ? args.text : '';
    const file = typeof args?.file === 'string' ? args.file.trim() : '';
    if (!term || (!body.trim() && !file)) return refuse('bad-request', 'say where and what: send <chat> [--file <path>] [-- <text>]');
    if (/[\r\n]/.test(file)) return refuse('bad-request', 'a file path is one line');
    if (body.length > 20000) return refuse('bad-request', 'text too long (at most 20000 characters)');
    if (who?.boxed || who?.remote) return refuse('boxed', 'a boxed being cannot send (use /msg, which asks the operator)');
    const state = await _loadState();
    const level = getBeing(state, who.surface, chatIdForEntity(state, `${who.surface}/${who.slug}`)?.chatId, being)?.accessLevel ?? getConfig()?.agents?.[being]?.conversation_defaults?.access_level ?? 'sandbox';
    if (level !== 'regular' && level !== 'all') return refuse('access', `access_level ${level}: send is for regular or all (use /msg, which asks the operator)`);
    const own = chatIdForEntity(state, `${who.surface}/${who.slug}`);
    if (!own) return refuse('unknown', 'this being has no conversation here to send from');
    const plan = await msgPlan({ ev: { chatId: own.chatId, surface: who.surface }, being, term, origins: [] });
    if (plan.error) return refuse('refused', plan.error);
    const text = [body.trim(), file ? `/media ${file}` : ''].filter(Boolean).join('\n');
    try {
      await msgDeliver({ being, from: plan.from, to: { surface: plan.hit.surface, jid: plan.hit.jid, name: plan.hit.name }, text, anywhere: plan.anywhere });
    } catch (e) { return refuse('not-delivered', `${plan.label}: ${e?.message ?? e}`); }
    log.line?.(`[send] ${flat(being)}: ${flat(own.chatId)} → ${flat(plan.hit.jid)} (${flat(plan.label)}): ${body.length} chars${file ? ' + 1 file' : ''}`);
    return { ok: true, detail: plan.label, send: true };
  }
  async function msgSend(chatId, msg) {
    try { const name = await msgDeliver(msg); await msgSay(chatId, `✅ sent to ${name}`); log.line?.(`[msg] ${msg.being} → ${name}: sent`); }
    catch (e) { await msgSay(chatId, `⚠️ /msg not delivered to ${msg.name}: ${e?.message ?? e}`); log.line?.(`[msg] ${msg.being} → ${msg.name}: not delivered — ${e?.message ?? e}`); }
  }
  // { error } = refused; else asked or sent. Several chats: the number answers. A line of the mcp
  // limb has nobody to tap an answer. `operator`: their own typed /msg needs no approval.
  async function msgRequest({ ev, being, term, text, replyTo = null, operator = false }) {
    const plan = await msgPlan({ ev, being, term, scope: await brain.scopeOf(being, ev), operator });
    if (plan.error && !plan.choices) return plan;
    if (plan.choices && isMcpChatId(ev.chatId)) return { error: plan.error };
    const msg = plan.choices
      ? { being, from: { surface: ev.surface ?? surfaceOf(ev.network), chatId: ev.chatId }, to: null, name: `"${term}"`, label: `"${term}"`, text, anywhere: plan.anywhere, choices: plan.choices.map(({ jid, name, surface, slug }) => ({ jid, name, surface, slug })), more: plan.more }
      : { being, from: plan.from, to: { surface: plan.hit.surface, jid: plan.hit.jid, name: plan.hit.name }, name: plan.hit.name, label: plan.label, text, anywhere: plan.anywhere };
    if (!msg.choices && (operator || getConfig()?.msg_approval === false || isMcpChatId(ev.chatId))) { await msgSend(ev.chatId, msg); return { sent: true, name: msg.name, label: msg.label }; }   // a line of the mcp limb (the operator's voice, through a signed-in connector) is not asked about
    if (!operator && text.length > MSG_ASK_SHOWN) return { error: `too long to ask approval for (${text.length} characters, at most ${MSG_ASK_SHOWN}): an owner must see all of it to approve it. Shorten it and send it again` };
    if (ingestAsks.list().filter((a) => a.msg?.being === being && a.chatId === ev.chatId).length >= MSG_ASK_PENDING) return { error: `${MSG_ASK_PENDING} /msg questions from ${being} are already waiting for an answer in this chat; wait for them` };
    const question = msg.choices ? msgWhich(being, msg, operator ? null : text, choiceLines(await _loadState(), msg.choices, { more: msg.more })) : msgQuestion(being, msg.label, text);
    const expiresAt = ingestAsks.deadline();
    const shown = askShown(question, expiresAt, ev.chatId);
    const id = await ingestPost(ev.chatId, (on, room, own) => on.send?.(room, shown.text, { systemLine: true, ...(own && replyTo != null ? { replyTo: String(replyTo) } : {}) }));
    if (id == null) return { error: 'could not post the question, so nothing was sent' };
    await ingestAsks.add({ chatId: ev.chatId, ids: [String(id)], msg, ...askClock(expiresAt, shown.minutes, id, question, msgExpired(being, msg.label, operator ? '' : text)) });
    log.line?.(`[msg] ${being} → ${msg.name}: asked (#${id}) — waiting for an owner's ${msg.choices ? 'number' : 'yes / no'}${expiresAt != null ? `, ${minutesLeft(expiresAt - now())} min` : ''}`);
    return { asked: true, name: msg.name, label: msg.label };
  }
  // The reply action's limb: a refusal is said in the chat; true = asked or sent.
  async function msgLimb(a, ev, being) {
    const r = await msgRequest({ ev, being, term: a.target, text: a.text });
    if (!r.error) return true;
    log.line?.(`[msg] ${being} → ${a.target}: refused — ${r.error}`);
    await msgSay(ev.chatId, `/msg: ${r.error}`, ev);
    return false;
  }

  // A being's "/question #<id> <text>": posted as the being quoting #<id> and filed with the other
  // asks (the app's Pending tab). Numbered lines at the end are the choices, else yes / no. A
  // chat answer stays ordinary chat, so the being reads it.
  async function questionLimb(a, ev, being) {
    const tail = [];
    for (const row of a.text.split('\n').reverse()) { const m = /^\s*(\d+)[.)]\s+(\S.*)$/.exec(row); if (!m) break; tail.unshift(m); }
    const choices = tail.length >= 2 && tail.every((m, i) => Number(m[1]) === i + 1) ? tail.map((m) => m[2].trim()) : null;
    const expiresAt = ingestAsks.deadline();
    const shown = askShown(a.text, expiresAt, ev.chatId);
    const tag = { bodyEmoji: bodyEmojiOf(being), label: labelOf(being), persona: being };
    const id = await ingestPost(ev.chatId, (on, room, own) => on.send?.(room, shown.text, { ...tag, ...(own ? { replyTo: String(a.targetId) } : {}) }));
    if (id == null) return false;
    notePosted?.({ being, ev, text: a.text, id });
    await ingestAsks.add({ chatId: ev.chatId, ids: [String(id)], question: { being, ...(choices ? { choices } : {}) }, ...askClock(expiresAt, shown.minutes, id, a.text, `${a.text}\n\n⌛ expired, no answer`) });
    log.line?.(`[question] ${being} ${ev.chatId}: asked (#${id}) — waiting for the operator's ${choices ? 'number' : 'yes / no'}${expiresAt != null ? `, ${minutesLeft(expiresAt - now())} min` : ''}`);
    return true;
  }
  // The surface that holds a chat, or undefined.
  const surfaceOfChat = (state, chatId) => Object.keys(state.contacts ?? {}).find((surface) => state.contacts[surface]?.[chatId]);

  // The yes / no to an open question: a reply or reaction on one of its posts. An owner answers;
  // a refused mention's is answered by whoever may wake its being.
  async function ingestAnswerOf(ev) {
    const ask = ingestAsks.find(ev.chatId, ev.kind === 'reaction' ? ev.msgId : ev.kind === 'text' ? ev.replyToId : null);
    const agent = ask?.being && Object.entries(cfg.agents ?? {}).find(([k]) => k.toLowerCase() === ask.being)?.[1];
    const may = ask && (ask.being ? mayWake(ask.being, agent, ev, { state: await _loadState(), config: cfg, chatId: ask.chatId }) : isOwner(ev, cfg));
    const said = ev.kind === 'reaction' ? reactionEmoji(ev.body) : ev.body;
    // A question that lists chats takes a number or no.
    const choices = ask?.msg?.choices ?? ask?.question?.choices;
    const pick = may && choices ? numberOf(said, choices.length) : null;
    // Any owner reply or reaction answers a /question.
    const yes = !may ? null : ask.question ? true : ask.msg?.choices ? (pick != null ? true : answerOf(said) === false ? false : null) : answerOf(said);
    return yes == null ? null : { ask, yes, pick };
  }
  // Does the spine consume this line as an answer (and route it nowhere)? A /question's answer
  // takes the ask and stays ordinary chat; no await between has and take.
  async function ingestConsumes(ev) {
    const a = await ingestAnswerOf(ev);
    if (a?.ask.question) { if (ingestAsks.has(a.ask)) await ingestAsks.take(a.ask); return false; }
    return a != null;
  }
  // Every question has a deadline (ingest.ttl_ms): its post counts down, edited once a minute, on
  // the spine's tick; at the end it is dropped and said expired. A connection that cannot edit
  // shows the closing time instead.
  function canEditPost(chatId) { return typeof (shellPort.owns(chatId) ? shellPort : outbound(null, chatId).bridge)?.editStatus === 'function'; }   // the console has no edit verb
  function askShown(text, expiresAt, chatId) {
    if (expiresAt == null) return { text, minutes: null };
    if (!canEditPost(chatId)) return { text: withDeadline(text, expiresAt, transcriptTimeZone), minutes: null };
    return { text: withCountdown(text, expiresAt - now()), minutes: minutesLeft(expiresAt - now()) };
  }
  // What an entry keeps to run its clock; {} when it never expires.
  function askClock(expiresAt, shown, id, text, expired) { return expiresAt == null ? {} : { expiresAt, shown, post: { id: id == null ? null : String(id), text, expired } }; }
  // editStatus, not editOwn: editOwn's sent-by-us guard reads a memory Telegram loses on
  // restart. Never throws.
  async function editAskPost(chatId, id, text) {
    if (id == null) return false;
    try {
      const out = outbound(null, chatId);
      return !!(await out.say(async (on, room, own) => own != null && !!(await on.editStatus?.(room, own, text)), { msgId: id, keyOf: out.keyOf(id, 'edit'), what: 'ingest edit' }));
    } catch (e) { log.line?.(`[ingest] ${chatId}: could not edit #${id} — ${e?.message ?? e}`); return false; }
  }
  // No `post` (ttl 0): ends in the log alone. A failed edit is said as a new line.
  async function expireAsk(ask) {
    await ingestAsks.take(ask);   // first: from here an answer is ordinary chat
    const what = ask.msg ? '/msg' : ask.question ? '/question' : ask.being ? `@${ask.being}` : '/to';
    const post = ask.post?.id != null ? ask.post : null;
    const edited = !!post && !askNoEdit.has(ask) && await editAskPost(ask.chatId, post.id, post.expired);
    log.line?.(`[ingest] ${what} ${ask.chatId}: expired (#${ask.ids.join(' #')}) — ${ask.msg ? `${ask.msg.being}'s message` : ask.question ? `${ask.question.being}'s question` : ask.being ? `${ask.ev?.fromBeing ?? '?'}'s line` : 'the line'} ${ask.question ? 'unanswered' : `not ${ask.msg ? 'sent' : ask.being ? 'passed on' : 'dispatched'}`}${edited ? '' : post ? ' (said as a new line: the post could not be edited)' : ' (asked before expiry existed: nothing said in the chat)'}`);
    if (edited || !post) return;
    try { await sayOnce({ chatId: ask.chatId, text: post.expired, opts: { systemLine: true }, what: 'ingest' }); }
    catch (e) { log.line?.(`[ingest] ${what} ${ask.chatId}: ${e?.message ?? e}`); }
  }
  async function countdownAsk(ask, at) {
    const p = ask.post;
    const minutes = minutesLeft(ask.expiresAt - at);
    if (p?.id == null || askNoEdit.has(ask) || minutes === ask.shown || !canEditPost(ask.chatId)) return;
    await ingestAsks.mark(ask, { shown: minutes });   // before the edit: a failed one is not retried within the minute
    if (!(await editAskPost(ask.chatId, p.id, withCountdown(p.text, ask.expiresAt - at)))) {
      askNoEdit.add(ask);
      log.line?.(`[ingest] ${ask.msg ? '/msg' : ask.question ? '/question' : ask.being ? `@${ask.being}` : '/to'} ${ask.chatId}: the post #${p.id} would not take an edit — its countdown stays as posted`);
    }
  }
  function asksTick(at) {
    if (asking || !ingestAsks.list().length) return asking;
    asking = (async () => {
      for (const ask of ingestAsks.list()) {
        if (!ingestAsks.has(ask) || !Number.isFinite(ask.expiresAt)) continue;   // answered meanwhile, or never expires
        try { await (ask.expiresAt <= at ? expireAsk(ask) : countdownAsk(ask, at)); }
        catch (e) { log.line?.(`[ingest] ${ask.chatId}: ${e?.message ?? e}`); }
      }
    })().catch((e) => log.line?.(`[ingest] open questions: ${e?.message ?? e}`)).finally(() => { asking = null; });
    return asking;
  }
  // Resolves when no pass is running (for tests).
  async function asksIdle() { while (asking) await asking; }
  const answeredBy = new WeakMap();   // ask → the ev whose answerIngest took it
  // The app's Pending tab: the live questions, and an answer as the operator's reply to one.
  function pendingList() {
    return ingestAsks.list().filter((a) => ingestAsks.find(a.chatId, a.ids[0]) === a).map((a) => ({
      chatId: a.chatId, id: a.ids[0], what: a.msg ? '/msg' : a.question ? '/question' : a.being ? `@${a.being}` : '/to',
      title: a.ev?.chatName ?? null,
      text: a.post?.text ?? (a.msg ? `${a.msg.being} → ${a.msg.label ?? a.msg.name}: ${a.msg.text ?? ''}` : a.body ?? a.ev?.body ?? ''),
      ...(a.msg?.choices ? { choices: a.msg.choices.map((c) => c.name) } : a.question?.choices ? { choices: a.question.choices } : {}),
      expiresAt: Number.isFinite(a.expiresAt) ? a.expiresAt : null,
    }));
  }
  async function answerPending(chatId, id, answer) {
    const ask = ingestAsks.find(chatId, id);
    if (!ask || ask.chatId !== chatId) return 'gone';
    if (ask.question && ['app', undefined].includes(surfaceOfChat(await _loadState(), chatId))) return 'bad';   // an app chat's lines do not go through a door
    const ev = { kind: 'text', chatId: ask.chatId, replyToId: String(id), body: String(answer), network: 'app', authorized: true, isSender: false, userId: 'operator', senderName: String(cfg.limbs?.app?.operator_name ?? '').trim() || 'operator' };
    if (!await ingestAnswerOf(ev)) return ingestAsks.has(ask) ? 'bad' : 'gone';
    await answerIngest(ev);
    return answeredBy.get(ask) === ev ? 'ok' : 'gone';
  }
  async function answerIngest(ev) {
    const a = await ingestAnswerOf(ev);
    if (!a || !ingestAsks.has(a.ask)) return;   // no await between has and take
    answeredBy.set(a.ask, ev);
    await ingestAsks.take(a.ask);
    const { chatId } = a.ask;
    if (a.ask.question) {   // only the Pending tab gets here: post it as the operator's reply
      const { choices } = a.ask.question;
      const text = choices && a.pick != null ? `${a.pick}. ${choices[a.pick - 1]}` : String(ev.body);
      log.line?.(`[question] ${a.ask.question.being} ${chatId}: answered from ${ev.network} by ${ev.senderName ?? '?'}`);
      try { await postAsOperator({ surface: surfaceOfChat(await _loadState(), chatId), to: chatId }, { text, replyTo: a.ask.ids[0] }); }
      catch (e) { log.line?.(`[question] ${chatId}: answer not posted — ${e?.message ?? e}`); await msgSay(chatId, `⚠️ answer not posted: ${e?.message ?? e}`); }
      return;
    }
    if (a.ask.msg) {
      log.line?.(`[msg] ${a.ask.msg.being} → ${a.ask.msg.name}: ${a.yes ? 'approved' : 'dropped'} by ${ev.senderName ?? ev.senderId ?? '?'}`);
      if (!a.yes) return void await msgSay(chatId, '🚫 dropped');
      const { choices, more: _m, ...msg } = a.ask.msg;
      if (!choices) return void await msgSend(chatId, msg);
      const c = choices[a.pick - 1];
      return void await msgSend(chatId, { ...msg, to: { surface: c.surface, jid: c.jid, name: c.name }, name: c.name, label: c.name });
    }
    const what = a.ask.being ? `@${a.ask.being}` : '/to';
    log.line?.(`[ingest] ${what} ${chatId}: ${a.yes ? 'dispatched' : 'dropped'} by ${ev.senderName ?? ev.senderId ?? '?'}`);
    try { await sayOnce({ chatId, text: a.yes ? '✅ dispatched' : '🚫 dropped', opts: { systemLine: true }, what: 'ingest' }); }
    catch (e) { log.line?.(`[ingest] ${what} ${chatId}: ${e?.message ?? e}`); }
    if (!a.yes) return;
    return a.ask.being ? spine.dispatchApproved(a.ask) : await dispatchIngest(chatId, a.ask.body);
  }

  // Command ingest: /restart, /upgrade or /rewind <ref> dropped into EGPT_HOME/state/ingest.
  const ingestLine = async (line) => {
    // The shell editor's self-announce: makes a shell port whose bind failed retry now.
    if (isShellConnectMarker(line)) { shellPort.poke(); return; }
    const to = toLine(line);
    if (to) { await ingestTo(to); return; }
    const hold = holdLine(line);   // Beeper handover (setup/beeper-window.ps1)
    if (hold != null) {
      const ok = await beeperUpdate?.hold(hold);
      log.line?.(`[ingest] ${line} -> ${ok ? (hold ? 'held' : 'released') : 'refused'}`);
      return;
    }
    const code = lifecycleExit(line, {
      writeRewindTarget: (ref) => writeFile(join(EGPT_HOME, 'rewind-target.txt'), ref, 'utf8'),
    });
    if (code != null) { log.line?.(`[ingest] ${line} -> exit ${code}`); await announceAndExit(code, { force: lifecycleForce(line) }); }
    else log.line?.(`[ingest] ignored: ${JSON.stringify(line)}`);
  };
  let ingestWatcher = null;
  const addressedWatchers = [];
  if (ingest) {
    ingestWatcher = createIngest({
      dir: join(EGPT_HOME, 'state', 'ingest'),
      io,
      onLog: (m) => log.line?.(`[ingest] ${m}`),
      handle: ingestLine,
    });
    await ingestWatcher.start();
    if (syncAddressed) {   // the same handler over the synced, addressed dirs
      const names = syncNamesOf(cfg), addr = createAddressed({ root: knowledgeRoot, node: names.node, peers: Object.keys(names.nodes), getConfig: () => cfg });
      peerHandlesOf = () => addr.peerHandles();
      const watch = (dir, when) => createIngest({ dir, io, when, onLog: (m) => log.line?.(`[ingest ${dir.slice(knowledgeRoot.length + 1)}] ${m}`), handle: ingestLine });
      addressedWatchers.push(watch(addr.nodeDir, null));
      const seen = new Set();
      const hook = () => { for (const h of addr.handles()) if (!seen.has(h)) { seen.add(h); const w = watch(addr.handleDir(h), () => addr.owns(h)); addressedWatchers.push(w); w.start(); } };
      hook();
      await addressedWatchers[0].start();
    }
  }

  edits.healthy();   // boot is done: a saved text this start tried is good

  return {
    spine, bridge, shellPort, pool, peerNodes,   // shellPort exposed for tests
    telegramPort,   // null unless limbs.telegram is wired
    chatMap,   // does nothing unless limbs.beeper.chat_map
    httpPort,   // null unless limbs.http is wired
    appPort, appDevices, appPhone,   // null unless limbs.app is wired
    get cfg() { return cfg; },   // swapped by applyConfig
    peerMouth,   // null without peer_spine
    noticeToAdmin,   // the members below are exposed for tests
    timelines,
    logToGroup,
    requestLogin,
    dispatchHeartbeatPost, dispatchHeartbeatTurn,
    ingestLine,
    turnsIdle: () => turns.busy().length === 0,   // no turn in flight
    beingLink,
    asksIdle,

    stop: () => {
      ingestWatcher?.stop();
      for (const w of addressedWatchers) w.stop();
      compaction.stop();
      transcriptorWorker.stop();   // whisper-server and the :23390 endpoint
      whisperWatch?.then((h) => h?.stop());   // stops watching only, never the server
      synthesizerWorker.stop();   // the :23391 endpoint
      shellPort.stop();
      for (const w of peerLiveness.values()) w.stop();
      lagProbe.stop();
      chatMap.stop();
      screenHub.stop();
      frontDoor?.stop();
      syncthing?.stop();
      knowledgeMirror?.stop();
      answerer?.stop();
      const bridgesStopped = spine.stop();
      return Promise.all([background?.flush(), statsSettled(), bridgesStopped, chatMap.idle()]);   // await the last state writes before removing the profile
    },
  };
}
