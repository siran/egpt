// boot.mjs — wire the ports + services and start the loop (plans/2606291226-SPINE-REWRITE-PLAN.md
// §2a boot()). This is the ONE place dependencies are assembled; the loop and
// every service stay ignorant of how they were constructed. The discipline holds
// here too: boot wires each service with an explicit dependency list and hands
// the bundle to createSpine — no service reaches into another.
//
// Every external edge is an injection seam (readConfig, the bridge transport,
// the claude session factory, conv-state IO), so boot() itself is testable
// end-to-end against fakes — the real services + real warm pool, fakes only at
// the transport + process boundary (tests/spine-boot.test.mjs).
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
import { createAppPeople } from './app-people.mjs';
import { createAppPics, beeperMediaRoots } from './app-pics.mjs';
import { startMcpBridge, isMcpChatId, isOpenConnector, isSignedInConnector, connectorsOf } from '../bridges/mcp.mjs';
import { createAppDevices } from '../bridges/app-devices.mjs';
import { createAppPhone } from '../bridges/app-phone.mjs';
import { createAppLinks } from '../bridges/app-links.mjs';
import { shellTokenFrom } from '../shell/auth.mjs';
import { readSecret, SHELL_TOKEN_FILE, appPluginTokenFile } from '../secrets.mjs';
// THE MOUTH LINK (operator 2026-09-05): the peer spine holding the OTHER Beeper account, the
// receiving half this node offers on its own console, and the speaking half the reply path uses.
import { peerSpineFrom, createMouthReceiver, speakThroughPeer, startPeerStream, reactThroughPeer, findChatByKey, findChatByLastMessage, findMessageByKey } from '../shell/peer-mouth.mjs';
// The cross-account chat key itself — minted in the bridge, beside the payloads it reads. The
// LOCAL mouth below keys with the same primitive the peer link keys with; there is one definition
// of "which of MY chats is that ONE real chat" and both transports ask it.
import { crossAccountChatKey, LISTENING_REACTION, _msgTimestampMs } from '../bridges/beeper.mjs';
import { createBeeperUpdate, holdLine } from '../tools/beeper-update.mjs';
import { createEgptUpdate } from '../tools/egpt-update.mjs';
import { createSandboxPinReleaser } from './sandbox-pins.mjs';
import { createLateTranscripts } from './late-transcripts.mjs';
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
// THE liveness question for a Beeper install, already written and already tested
// (tests/beeper-whoami.test.mjs): GET /v1/accounts with a candidate's OWN token. Imported, never
// re-implemented — a second probe here would be a second thing to get wrong about what a 401 means.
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
// createRouter + THE wake vocabulary. wakeTokens is the ONE rule for "which @tokens address this
// agent" (declared `handles:`, else the map key) — imported, not re-implemented, so the persona
// wake set boot hands the ports and the router's own @token scan can never disagree again.
import { createRouter, wakeTokens, voiceWakeTokens, fallbackWake, strangerAgentFor, addressableTokens, agentsInChat, STRANGER_SEED, GUEST_SEED, configWarnings, isLocalAgent, addressed, ownersOf, adminChatIdsOf, isOwner, mayWake } from './router.mjs';
import { createTranscript } from './transcript.mjs';
// createSender: the reply path. makeOutbound: the ONE answer to "which connection does this
// outbound go out on" (sender.mjs's header), asked by makePeerMouth below rather than copied.
import { createSender, makeOutbound } from './sender.mjs';
import { createBrainPool, isSandboxContradiction, globalReadPathsOf, sandboxOauthTokenOf, parseIdleTtl } from './brainpool.mjs';
import { createRoomRelay } from './room-relay.mjs';
import { createIdentityScope, scopePinOf } from './identity-scope.mjs';
import { createPeerLiveness, tcpProbe } from './peer-liveness.mjs';
import { fanoutInbound } from './bridge-fanout.mjs';
// THE routing table's own two readings (operator 2026-08-31): which chats are TRANSIT (a
// relay_channel, so not a conversation at all) and whether a frame was committed by ANOTHER
// node's spine. Both derive from the SAME agents block / node identity every other gate reads.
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
// THE TURN MACHINERY (operator 2026-08-31) — built ONCE below and injected into BOTH the mesh
// service and the spine. It used to be private to createSpine, which is why a RELAYED turn got
// no FIFO, no queued placeholder and no allow_new_input steer; two instances would be worse than
// none, because a relayed turn and a local turn in one conversation derive the SAME key and must
// meet on the SAME queue.
import { createTurns, THINKING_FRAMES, THINKING_FRAME_MS } from './turns.mjs';
import { createCompaction } from './compaction.mjs';
// The room OUTBOX drain — the other rider on brainpool's ONE post-turn hook (see where the two
// are composed below). Unrelated to src/tools/outbox-send.mjs's ~/.egpt/state/outbox, which is
// the daemon's JSON event drop and only shares the word.
import { createOutboxDrain } from '../room-outbox.mjs';
import { createHeartbeats } from './heartbeats.mjs';
import { createTimelines, parseTimelines } from './timelines.mjs';
import { createHeartbeatLoader, parseFrequency, resolveTimeZone } from './heartbeat-loader.mjs';
import { createScriptStore } from './script-store.mjs';
import { createConfigResolver, parseEntityConfig, readHeartbeatFiles } from './config-resolver.mjs';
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

// STRAY WHISPER-SERVER REAP (operator 2026-07-10): dropping `local` from a
// transcription profile's fallback_order (e.g. → [remote, cli] so this node leans on
// another node's GPU worker) ORPHANS the resident whisper-server the old chain spawned
// (~3.4GB with large-v3). The pipeline only reapPorts on the NEXT local spawn
// (src/tools/whisper-server.mjs), which now never happens — so the stray lingers holding
// the port + RAM. On boot we reap it, but ONLY when THIS node does not legitimately run a
// resident whisper-server. FAIL-SAFE: err toward NOT reaping — a lingering stray is far less
// bad than killing a live worker's server. Configs that legitimately run one, and MUST be
// left alone (operator 2026-07-10, DOLLY-shape correction):
//   1. the WORKER (GPU box e.g. DOLLY) runs a resident whisper-server under
//      whatsapp.media.audio_transcribe.server.enabled (the definitive DOLLY flag), and/or
//      the newer transcriptor.server.enabled; transcriptor.enabled (worker role) also implies
//      a worker box that runs one — treat any of these as "keep it";
//   2. a spine whose ACTIVE transcription profile still lists a whisper-server-local engine
//      in fallback_order — that engine lazily spawns + supervises its own.
const WHISPER_DEFAULT_PORT = 8089;   // mirrors src/tools/whisper-server.mjs (port = 8089)
const EGPT_VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '?'; } catch { return '?'; } })();

// The active transcription_service profile (transcription_service[use_config]) — the same
// resolution src/spine/transcription.mjs uses; {} when unset.
function activeTxProfile(cfg) {
  const txSvc = cfg?.transcription_service;
  const profile = txSvc?.[txSvc?.use_config];
  return (profile && typeof profile === 'object') ? profile : {};
}

// Only an engine that is actually IN fallback_order gets spawned + supervised, so the
// DECISION reads fallback_order (a merely-defined-but-dropped engine does NOT count).
function hasActiveLocalWhisper(cfg) {
  const profile = activeTxProfile(cfg);
  const order = Array.isArray(profile.fallback_order) ? profile.fallback_order : [];
  return order.some((name) => profile?.[name]?.type === 'whisper-server-local');
}

// This node legitimately runs a resident whisper-server iff it is a WORKER box (DOLLY's
// audio_transcribe.server, the newer transcriptor.server, or the transcriptor worker role)
// or its active transcription chain owns a local one → reap ONLY when NONE hold (fail-safe).
export function shouldReapStrayWhisper(cfg) {
  if (cfg?.whatsapp?.media?.audio_transcribe?.server?.enabled === true) return false;   // DOLLY's resident server (the definitive worker flag)
  if (cfg?.transcriptor?.server?.enabled === true) return false;                        // newer worker resident-server shape
  if (cfg?.transcriptor?.enabled === true) return false;                                // worker role → conservatively assume it runs one
  if (hasActiveLocalWhisper(cfg)) return false;
  return true;
}

// The port a stray whisper-server would hold: prefer a whisper-server-local engine's
// configured port — a DROPPED engine's definition (removed from fallback_order but still in
// the profile) still carries the port of the orphan we must kill — else the worker
// resident-server port (transcriptor.server.port, then DOLLY's audio_transcribe.server.port),
// else the whisper-server default.
// The shell / being-link token: config.yaml's shell.token, else $EGPT_HOME/secrets/shell.token (tokens live in a folder).
export function shellTokenOf(cfg, home = EGPT_HOME) {
  return shellTokenFrom(cfg) || (readSecret(home, SHELL_TOKEN_FILE).token ?? '');
}

// warm.idle_ttl_by_class (none by default: every class takes idle_ttl_ms), each value in the idle_ttl
// grammar (parseIdleTtl); an unparseable one is logged and left out. A chatbox is a conversation unless it names its own TTL.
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

// split.tunnel (2026-10-31) is gone (operator 2026-11-20: a /split is another thread, so nothing of its parent's is
// posted in it). config.yaml split.tunnel and a conversations.yaml entry's split: { tunnel } still load: read by
// nothing. The one boot line that says so, or null when nothing carries the key.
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

// Redirect a shell inbound event to its CURRENT joined room, if any — "entering a
// room is like typing in another chat" (operator): once `/rooms join acim` sets the shell's
// current room, a plain or `@e`-addressed message typed at the shell must dispatch as
// chatId 'acim' rather than the console's own seat, so it reaches the SAME
// (surface, chatId)-keyed resolution/confinement a room-native message already gets (the
// room refactor's own principle — room-core.mjs). currentRoomOf is commands.mjs's ONE reader
// onto its ONE currentRoom map (written only by roomJoin/roomLeave) — no second map here.
// The shell IS surface `room` now (identity.SHELL_SURFACE), so the map key on both sides is
// that one surface: nothing here re-decides it.
// The LOBBY (or no room joined) means the console's own home conversation — rooms/lobby/,
// a room like any other — so the event is left untouched and files there, same as before
// this redirect existed. /rooms lobby join is therefore "go home", not a redirect into a
// second folder.
// A reply goes out to ev.chatId (spine.mjs's sender.open), which is now the room slug — so
// the redirect also `claim`s it on shellPort (the SAME ownership signal `owns()` already
// keys outbound routing on for the console seat), or the reply would be handed to the beeper
// bridge instead of pushed back over this socket. Pure aside from that one registration call,
// so the redirect decision itself is testable directly (mirrors makeLimbAwareBridge below).
export function redirectShellToRoom(msg, { currentRoomOf, claim } = {}) {
  // Commands (anything slash-prefixed) are never part of the room fan-out — this feature is
  // "prose fan-out to the current room", not "commands run against the room". Without this
  // guard, `/rooms leave acim` itself got redirected before commands.mjs ever saw it, so it
  // dispatched on the room instead of the console's own seat and the shell got wedged in the
  // room permanently (confirmed live, 2026-08-09). This is the same primitive signal
  // commands.mjs's isCommand() checks first (body.startsWith('/')) — the full check also
  // needs a built `ev` (identity.build), which doesn't exist yet at this point in the pipeline.
  if (String(msg?.body ?? '').trim().startsWith('/')) return msg;
  const room = currentRoomOf?.(SHELL_SURFACE);
  if (!room || room === LOBBY_SLUG) return msg;
  claim?.(room);
  return { ...msg, from: { ...(msg?.from ?? {}), network: 'room', chatId: room } };
}

// THE LIMB-AWARE FACADE. A chat a limb owns (`owns(chatId)`: the shell's seats, telegram's tg:
// chats) is that limb's; Beeper is the default. Every chat-keyed bridge method below that some
// limb implements goes to the first owning limb, else to the bridge; everything else is the
// bridge's own (spread first). With the shell alone this is exactly the old shell-aware facade:
// the shell has only send/startStream/postStatus (its postStatus returns null, so a mesh
// placeholder edit there is a no-op). A new port method must be listed here or in the facade
// test's not-chat-keyed list.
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
  // WHO MAY REACT IN THIS CHAT, by its owner (2026-11-03): a limb's chat only as the limb's own account
  // (the Telegram bot, `beingAccount`) or not at all (the chatbox, the console); never a Beeper mouth.
  // undefined for the bridge's own chats: the mouth decides (sender.mjs makeOutbound `reacts`).
  routed.reactsAsBeing = (c) => {
    const limb = limbs.find((l) => l?.owns?.(c));
    return limb ? (limb.reactsAsBeing?.(c) ?? limb.beingAccount === true) : bridge.reactsAsBeing?.(c);
  };
  return routed;
}

// ── WHICH MOUTH SAYS A REPLY (operator 2026-09-05, the peer-spine mouth link) ──────────────────
// The SPEAKING half's two questions, in one object, handed to createSender — which is where the
// decision is actually made (src/spine/sender.mjs header). Split out here for the same reason
// makeLimbAwareBridge and redirectShellToRoom are: it is the routing rule, it is pure but for
// the injected bridge reads, and it is worth testing directly rather than through a whole boot.
//
// `route(chatId)` answers "should the PEER say this reply?" and, when it should, hands back the
// RAW chat payload the cross-account key is computed from (never a chatId: the two accounts see
// one real group as two different Matrix rooms and nothing in the payloads is shared).
// `startStream(chat, init, { fallback })` then opens the reply there — the placeholder, its
// in-place edits and its settled text, all on the other account (src/shell/peer-mouth.mjs).
//
// WHICH OF THE TWO IDENTITIES IS THE PEER'S is not configured and does not need to be: it is
// whichever one is IN THIS ACCOUNT'S OWN ROSTER. An account's own entry in its own roster carries
// no phone number at all (measured — see beeper.crossAccountChatKey), so this node's own identity
// can never match here, and the one that does is the co-account's. `peer_spine.accounts` names
// both symmetrically on both nodes, which is exactly what makes that work without a third key.
//
// UNKNOWN MEMBERSHIP POSTS LOCALLY. chatHasParticipant answers true | false | null, and null means
// the roster could not be read. Routing on a guess would risk handing the line to a peer that is
// not in the chat, which then finds no match and costs a round trip before falling back anyway;
// posting locally is guaranteed to arrive. So null is treated exactly like false — no dial at all.
// This is NOT the router's "UNKNOWN MEANS SILENT" trade inverted: silence there protects against
// two spines answering one @handle, while here the reply is going out either way and the only
// question is out of which mouth.
//
// THE CONSOLE IS NEVER ROUTED. A shell/room chat id is not a Beeper chat, so asking Beeper about
// its roster is a wasted (and failing) GET on every reply typed at the editor. `owns` is the SAME
// ownership signal the shell-aware bridge already routes outbound on — no second rule.
//
// …AND BOTH READS ASK THE CONNECTION THAT HOLDS THE CHAT (operator 2026-09-11). *"self doesn't
// have mouth. if mouth is available always use mouth."* This object held ONE frozen bridge — the
// fan-out facade, which delegates everything but its three inbound registrations to the node's
// DEFAULT MOUTH. The facade fans `chatHasParticipant` (per-account, bridge-fanout.mjs) and does
// NOT fan `chatRaw`, so on a two-account node the two reads answered about two different
// accounts: the membership came from the connection that HAS the chat, and the payload was then
// demanded of one that does not. chatRaw came back empty, route() gave up, and the peer link was
// dead for every chat heard on the ear — quietly, because "the payload came back empty" reads
// like a Beeper hiccup rather than a question asked of the wrong install.
//
// `bridgeOf(being, chatId)` is the SAME per-chat resolver the reply path already asks
// (outboundConnectionFor, below): the mouth wherever the mouth can reach the chat, the connection
// the chat lives on where it cannot. ONE bridge is resolved per route() and BOTH reads go to it,
// because they are two halves of one question about one room. No being — routing is a question
// about a CHAT, not about who is speaking — so `null` is passed, as every node-level send does.
//
// NOTHING IS LOST BY UN-FANNING chatHasParticipant here. Where the resolver has no answer (a chat
// this node never heard) it hands back the mouth, which is the bridge the facade delegated
// chatRaw to anyway — so the fan could see one connection further than the very next line could
// act on, and route() refused either way. Where it does have an answer, asking the one connection
// that holds the room is strictly more precise than a vote (bridge-fanout's own words: "at most
// one connection ever holds a definite answer").
//
// SPEAKING GOES WHEREVER THE MOUTH IS. Through a PEER SPINE it is the peer console and never a
// bridge on this node (startPeerStream / reactThroughPeer) — that is the whole point of that link.
// Through a LOCAL mouth (below) it is that connection's own bridge and never a socket. One
// decision, two transports; the caller cannot tell them apart and does not have to.
//
// ── THE MOUTH IS USUALLY ON THIS VERY NODE (operator 2026-09-12) ──────────────────────────
// *"whatever it is, if secondary is present it should be used as mouth. all agents have different
// wake words, but they all use secondary to speak, when present."*
//
// 32aa5c1 answered "can the mouth reach this chat?" by COMPARING THE `account:` STRINGS of two
// connections, and dolly proved that wrong on 2026-09-12: node `do` holds `primary` = anaprueba42 as
// its ear and `secondary` = mouth.acct as its mouth, a message arrived on the ear in a group BOTH
// accounts are in, and D answered from the operator's own number. Every clause of the log line it
// printed was true — the chat id really is primary's, secondary really is another account, that
// id really does not exist there — and the conclusion was still wrong, because ONE REAL CHAT IS
// TWO MATRIX ROOMS, one per account, and secondary has its own id for it and is a member of it.
//
// So the question is not a string comparison, it is: DOES THE MOUTH'S ACCOUNT ACTUALLY HAVE THIS
// CHAT? — resolved, never inferred. And that is precisely what the peer link has been doing
// across a socket since 2026-09-05: crossAccountChatKey to name the chat by its people, then
// findChatByKey to find the other account's own room with that name. The only reason it lived
// behind a socket is that the other account used to belong to another SPINE. Here it belongs to
// this one, so the same two primitives run in-process, against the mouth connection's own bridge.
// No second matcher, no second sender: `localMouth` below is the same resolution with the wire
// taken out.
//
// THE ORDER IS LOCAL FIRST, PEER SECOND, and a local refusal does NOT skip the peer: a node that
// declares both keeps every path it had. A local mouth that resolves is strictly better than a
// peer that would — same account, no dial, no second process — so it wins when it can answer.
//
// AND A FAILED TRANSLATION FALLS BACK TO THE EAR, LOUDLY. Never a post into a room resolved by
// guess, never a dropped reply: every refusal below names the connection, the reason, and which
// connection is going to speak instead. The Self-DM is the honest, permanent case — Rodz is not a
// participant, there is no room on that account to translate to, and the ear answers forever.
const COPY_WAIT_MS = 1000;   // ownCopy: how long the mouth's own copy of a message may trail the ear's (= sender QUOTE_WAIT_MS)
export function makePeerMouth({ peer, bridge, bridgeOf = null, owns = () => false, reactWithoutMouth = () => 'ear', localMouth = null, speak = speakThroughPeer, stream = startPeerStream, reactor = reactThroughPeer, mouthRoomFor = null, rememberMouthRoom = null, onLog = () => {} } = {}) {
  if (!peer && !localMouth) return null;      // no peer_spine and no second account ⇒ no mouth ⇒ createSender is handed none ⇒ nothing changes
  // THE ONE RESOLVER (sender.mjs makeOutbound), built once. No peerMouth is handed to it, so its
  // own route thunk is inert — this IS the peer mouth, and all that is wanted here is which of
  // THIS node's connections holds the room. Absent bridgeOf (a one-connection node, and every
  // unit test) ⇒ the injected bridge, byte-identical to before.
  const outbound = makeOutbound({ bridge, bridgeOf });
  // A connection that reports no identity of its own can never be keyed against, and saying so
  // once is the difference between an operator finding out and an operator reading it per reply.
  const toldAboutIdentity = new Set();
  const homeOf = new Map();   // the mouth's room id -> the chat route() was asked about
  // A chat's standing answer (its room, or no room) is said when it first comes or changes, not on every send: the train
  // routes each frame (kg 2026-12-04: 226 lines in 7 min).
  const said = new Map();     // short chat id -> the last such line
  const once = (short, line) => { if (said.get(short) !== line) { said.set(short, line); onLog(line); } };

  // THE LOCAL TRANSLATION, whole. Returns the mouth's OWN room for this chat, or null — and null
  // always means "the connection holding the chat says this reply", which is what the caller then
  // does. Every exit logs; none of them guesses.
  const routeLocally = async (chatId, being, on) => {
    const here = localMouth?.(being, chatId) ?? null;
    if (!here) return null;                   // one connection, one account, or an unplaceable chat
    const short = shortChatId(chatId);
    // THE STORED MOUTH ROOM, PREFERRED — no live guessing (operator 2026-10-12). A super/side-room's
    // main↔second mapping is derived below from the mouth's roster/chat-list; a COLD derivation (after
    // a restart, before a message has landed in the room) misses and the reply drops. If the alias
    // carries `mouth_chat`, deliver straight to it — every roster/key read below is skipped. Absent,
    // the live derivation runs AND self-heals the alias (persist, further down). `aliasInfo.isAlias`
    // is read once here and reused there, so a non-alias chat pays no extra state write.
    let aliasInfo = null;
    if (mouthRoomFor) { try { aliasInfo = await mouthRoomFor(short); } catch (e) { onLog(`could not read the stored mouth room for ${short} — deriving it live: ${e?.message ?? e}`); } }
    if (aliasInfo?.mouthChat) {
      once(short, `${short} is ${shortChatId(aliasInfo.mouthChat)} on '${here.name}' — the mouth says this reply, in its STORED room`);
      return { connection: here.name, home: here.home, bridge: here.bridge, chatId: aliasInfo.mouthChat };
    }
    // WHO THE MOUTH IS, MEASURED, not declared: the phone identity its install reports for itself
    // (/v1/accounts — src/bridges/beeper.mjs selfIdentities). This is the field `peer_spine.accounts`
    // has been naming by hand, and a node holding both connections in one spine has no reason to
    // declare it.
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
    // IS THE MOUTH IN THIS CHAT — asked of the connection that HOLDS it, which is the only one
    // that has this room. UNKNOWN (null) reads exactly like ABSENT, for the reason in the header.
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
    // BOTH ACCOUNTS ARE EXCLUDED OR THE TWO VIEWS CANNOT KEY ALIKE (crossAccountChatKey's header):
    // each account sees the OTHER as an ordinary member WITH a phone number and itself as the
    // phone-less self entry, so dropping self is automatic and dropping the co-account is not.
    let theirs = [];
    try { theirs = (await on?.selfIdentities?.()) ?? []; }
    catch { /* the mouth's own identity is the load-bearing half; a missing holder identity only narrows the match */ }
    const exclude = [...new Set([...mine, ...theirs])];
    // ── THE WAYS TO REACH THE MOUTH'S OWN ROOM, TRIED IN ORDER (operator 2026-09-12) ──────────
    // *"dont over complicate, if there's Rodz, use it, always... primary is last and surest
    // fallback"*. PRESENCE IS THE RULE — the mouth is in this chat, so the mouth says the reply —
    // and everything below is only HOW that is carried out. A translation that fails is therefore
    // not permission to answer on the ear; it is a reason to try the next way. That is the bug
    // the operator named: membership and translation are different questions, and failing the
    // second was silently answering the first.
    //
    // THE TRANSLATION ITSELF DOES NOT GO AWAY, and it cannot. Beeper is Matrix: the two accounts
    // hold DIFFERENT room ids for one real chat and the payloads share nothing addressable
    // (checked field by field against both live endpoints — beeper.crossAccountChatKey's header).
    // To post AS the mouth you need the mouth's own room id. So the answer is not to delete the
    // resolution, it is to stop giving up after one attempt:
    //
    //   1. WHO IS IN IT — crossAccountChatKey. The ordinary group, and (1de2298) the NAMED group
    //      whose only members are the two accounts, keyed by its title.
    //   2. WHAT WAS LAST SAID IN IT — findChatByLastMessage. The tier that reaches what the key
    //      refuses ON PURPOSE: the 1:1 between the two accounts, and the unnamed two-account
    //      group. Both sides of it are the `preview` every /v1/chats item carries, so it adds no
    //      request the two accounts' own chat pages have not already paid for — and it must be
    //      that field on BOTH sides, because the same message renders differently through
    //      /messages than through the chat page (findChatByLastMessage's header measures it).
    //
    // BOUNDED, in that order, for the same reason the two-step below is: page one is where a chat
    // that has just had a message in it lives. Tier 2 reads whatever page tier 1 already put in
    // the bridge's 60s cache — page one alone when there was no key to walk for, the full account
    // when tier 1 had already paid for the walk — and never asks for more than that.
    //
    // BOTH TIERS REFUSE RATHER THAN PICK. no-match and ambiguous alike fall to the ear: a reply
    // in the wrong room is worse than a reply in the right room from the wrong mouth.
    const tried = [];
    let found = null;
    try {
      const key = crossAccountChatKey(raw, exclude);
      if (!key) tried.push('participants: no cross-account key for this chat (no roster, or too few phone identities left after the exclusions)');
      else {
        // PAGE ONE FIRST, THE WHOLE ACCOUNT ONLY ON A MISS — the same two-step the peer's receiver
        // makes (peer-mouth.mjs whichChat) and for the same reason: /v1/chats is paginated by
        // RECENT ACTIVITY and the chat being replied in has just had a message in it. Both pages
        // sit behind the bridge's own 60s cache, so a burst of replies pays the walk once.
        found = findChatByKey(await here.bridge.listChatsRaw(), key, exclude);
        if (found.reason === 'no-match') found = findChatByKey(await here.bridge.listChatsRaw({ full: true }), key, exclude);
        if (!found.ok) tried.push(`participants: ${found.reason} (${found.detail})`);
      }
      if (!found?.ok) {
        // The ASKING account's own page, for the one field that is comparable — the single-chat
        // GET the payload above came from does not carry `preview` (measured), so the chat has to
        // be found in the list. Its own bridge caches that page for 60s like the mouth's does.
        const mineHere = ((await on?.listChatsRaw?.()) ?? []).find((c) => shortChatId(c?.id ?? '') === short);
        found = findChatByLastMessage(await here.bridge.listChatsRaw(), mineHere?.preview);
        if (!found.ok) tried.push(`last message: ${found.reason} (${found.detail})`);
      }
    } catch (e) { onLog(`could not read what '${here.name}' holds — '${here.home}' says this reply: ${e?.message ?? e}`); return null; }
    // THE MOUTH WAS PRESENT AND STILL COULD NOT BE REACHED. Under the rule above this is no longer
    // the routine outcome it used to read as — it is the one thing this whole path exists to
    // prevent — so it says so, names every way that was tried, and names who is speaking instead.
    if (!found.ok) { onLog(`MOUTH UNREACHABLE: '${here.name}' IS in ${short} but none of the ways to find its own room worked — ${tried.join('; ')} — '${here.home}' says this reply`); return null; }
    // SELF-HEAL: persist the derived second-account room onto the alias (only when this chat IS an
    // alias that lacked it) so the next reply — and every one after a restart — takes the STORED path
    // above instead of re-deriving. The write is best-effort and no-ops when unchanged.
    if (aliasInfo?.isAlias && rememberMouthRoom) { try { await rememberMouthRoom(short, found.chatId); } catch (e) { onLog(`could not persist the mouth room for ${short}: ${e?.message ?? e}`); } }
    once(short, `${short} on '${here.home}' is ${shortChatId(found.chatId)} on '${here.name}' — the mouth says this reply, in its own room`);
    return { connection: here.name, home: here.home, bridge: here.bridge, chatId: found.chatId };
  };

  // THE 👀 ON A LOCAL MOUTH — the same question one level down, answered with the same primitive
  // the peer's receiver answers it with (findMessageByKey). It is here rather than in the sender
  // because a reaction needs nothing the sender holds: an emoji and a message. A STREAM does —
  // the being's persona tag — which is why that one is minted by the sender instead (see
  // startStream below).
  //
  // THE LOOKUP ITSELF is shared with the /reply limb's quote (2026-09-16, `quote` below): which of
  // the mouth's OWN messages a cross-account key names. One lookup, two things done with the id.
  // ITS OWN ARRIVAL names the copy, and nothing else does — no search (operator 2026-10-18): the
  // bridge's in-memory record (noted before any gate), else the copy itself if it lands within
  // COPY_WAIT_MS. Both through findMessageByKey, so one rule decides.
  // `wait`: how long a copy may trail (the emoji train's 👾 waits longer, 2026-11-03).
  const ownCopy = async ({ bridge: on, chatId }, { msgKey, timestamp = 0 } = {}, wait = COPY_WAIT_MS) => {
    const want = String(msgKey ?? '').trim();
    if (!want) return { ok: false, reason: 'no-key', detail: 'the message carries no cross-account key' };
    const seen = findMessageByKey(on?.recentMessages?.(chatId) ?? [], want, timestamp);
    if (seen.reason !== 'no-match' || !on?.awaitMessage || !wait) return seen;   // found, or twins no wait can tell apart
    const m = await Promise.resolve(on.awaitMessage(chatId, (x) => findMessageByKey([x], want, timestamp).ok, wait)).catch(() => null);
    return m?.id != null ? { ok: true, msgId: String(m.id) } : { ...seen, detail: `${seen.detail}, nor did it arrive within ${wait}ms` };
  };
  // `remove` takes a reaction back OFF the mouth's own copy, found the same way (the 🎧 listening
  // mark, 2026-09-16 — sender.mjs makeOutbound `react`).
  const reactLocally = async (chat, { msgKey, timestamp = 0, emoji, remove = false, wait }) => {
    const { bridge: on, chatId, connection } = chat;
    const key = String(emoji ?? '');
    if (!key) return { ok: false, reason: 'no-text', detail: 'nothing to react with' };
    if (!(remove ? on?.unreact : on?.react)) return { ok: false, reason: 'no-react', detail: `'${connection}' cannot ${remove ? 'remove a reaction' : 'react'}` };
    const hit = await ownCopy(chat, { msgKey, timestamp }, wait);
    if (!hit.ok) return hit;                  // no-key / no-match / ambiguous → NO reaction anywhere, as on the link
    try {
      const r = await (remove ? on.unreact(chatId, hit.msgId, key) : on.react(chatId, hit.msgId, key));
      if (r === false || r == null) return { ok: false, reason: 'send-failed', detail: `the reaction ${remove ? 'removal ' : ''}on ${chatId}/${hit.msgId} was not accepted` };
    } catch (e) { return { ok: false, reason: 'send-failed', detail: e?.message ?? String(e) }; }
    return { ok: true, chatId };
  };

  return {
    // IS THE MOUTH A DIFFERENT ACCOUNT FROM THE ONE HOLDING THIS CHAT — localMouth's own answer, the
    // one definition of "the mouth is elsewhere". route() below answers null both when the holder IS
    // the mouth and when the mouth is elsewhere but has no room here; a temporary mark (the 🎧) must
    // tell those apart, because only the first may be placed from the holder (sender.mjs `react`).
    mouthIsElsewhere(chatId, being = null) { return !owns(chatId) && localMouth?.(being, chatId) != null; },
    // dispatch.react_without_mouth, read live: where a /react goes when the mouth has no room in the chat ('ear' | 'none').
    reactWithoutMouth: () => (String(reactWithoutMouth?.() ?? 'ear').toLowerCase() === 'none' ? 'none' : 'ear'),
    // The chat a LOCAL mouth room was routed from — the send guard counts and pauses the two as one.
    homeChatOf(mouthChatId) { return homeOf.get(mouthChatId) ?? null; },
    // WHICH MOUTH SAYS THIS REPLY, and where. Three answers:
    //   null                       — nobody but the connection holding the chat; it says it.
    //   { bridge, chatId, … }      — a LOCAL connection on the other account, and ITS OWN room id.
    //   a RAW chat payload         — the PEER SPINE; the key is computed from it on the wire.
    // The two non-null answers are told apart by `.bridge`, which only the local one has.
    async route(chatId, being = null) {
      if (owns(chatId)) return null;
      // The connection this chat lives on, asked ONCE and read by every step below (header).
      const on = outbound(null, chatId).bridge;
      const local = await routeLocally(chatId, being, on);
      if (local) { homeOf.set(local.chatId, chatId); return local; }
      if (!peer) return null;
      for (const account of peer.accounts) {
        let present = null;
        try { present = await on?.chatHasParticipant?.(chatId, account); }
        catch (e) { onLog(`could not read the roster of ${chatId} — this node will say the reply itself: ${e?.message ?? e}`); return null; }
        if (present !== true) continue;       // false = the peer is not here; null = UNKNOWN → local (above)
        let raw = null;
        try { raw = await on?.chatRaw?.(chatId); }
        catch (e) { onLog(`the peer's account is in ${chatId} but its chat payload could not be read — this node will say the reply itself: ${e?.message ?? e}`); return null; }
        if (!raw) { onLog(`the peer's account is in ${chatId} but its chat payload came back empty — this node will say the reply itself`); return null; }
        return raw;
      }
      return null;
    },
    // THE REPLY THROUGH THE PEER, and the only way to make one: a stream object with the SAME
    // surface a local one has, so the sender's whole decision is which factory to call
    // (src/spine/sender.mjs). `fallback` is the sender's own local stream factory — the last of
    // the three tiers startPeerStream walks — handed in rather than built here because only the
    // sender knows the chat, the tag and the placeholder text. `speak` is the SECOND tier, the
    // finished-line path this file used to expose separately as say(): it is not a different
    // feature, it is what a reply train degrades INTO, so it is injected here and nowhere else.
    //
    // `render` is the sender's too, and for the same reason: it is the BRAIN's persona wrap bound
    // to the being being replied as, and only the sender knows which being that is. Passed
    // straight through — this object decides nothing about it. Absent (undefined) ⇒ startPeerStream's
    // identity default ⇒ the frames cross the wire raw, which is what they did before it existed.
    //
    // A LOCAL MOUTH NEVER REACHES HERE. Its stream is minted by the sender, from the sender's own
    // local-stream factory with the mouth's bridge and the mouth's room id — because a stream
    // carries the being's persona tag and only the sender knows which being is replying. That is
    // also why the wrap is not applied twice: the local factory hands the RAW text to the port,
    // which wraps for itself, exactly as an ordinary reply does. `render` exists only for the
    // wire, where there is no port on the far side to do it.
    startStream(chat, init, { fallback = null, render } = {}) { return stream({ peer, chat, init, render, fallback, say: speak, onLog }); },
    // THE 👀 THROUGH THE PEER (operator 2026-09-07), and it takes the SAME `chat` payload route()
    // handed back — the one this object's other method already takes — because a reaction is
    // keyed to a chat exactly like a reply and then to a message inside it. The message is named
    // by the cross-account key the bridge minted on the inbound (`ev.msgHash`) plus its own
    // timestamp; no id crosses, here as everywhere else on this link.
    //
    // NO FALLBACK, unlike startStream's three tiers. A reply must arrive somewhere; a read receipt
    // from the account that is NOT answering is the fault this exists to fix, so a refusal means
    // no reaction at all and the caller says so in the log (src/spine/turns.mjs).
    //
    // A LOCAL MOUTH *DOES* reach here, and takes the branch above (reactLocally): same refusal
    // vocabulary, same "no reaction anywhere" floor, no socket.
    //
    // `remove` (2026-09-16): a LOCAL mouth takes the reaction off its own copy. The link has no verb
    // for that and none is added, so a peer refuses it — never by placing one instead.
    react(chat, { msgKey, timestamp = 0, emoji, remove = false, wait } = {}) {
      if (chat?.bridge) return reactLocally(chat, { msgKey, timestamp, emoji, remove, wait });
      if (!peer) return Promise.resolve({ ok: false, reason: 'no-peer', detail: 'no peer spine configured' });
      if (remove) return Promise.resolve({ ok: false, reason: 'no-verb', detail: 'the mouth link has no verb that takes a reaction back' });
      return reactor({ peer, chat, msgKey, timestamp, emoji, onLog });
    },
    // The mouth's own reactions on its own copy (the train's end, 2026-11-25); null when unknown. A LOCAL mouth only.
    async ownReactions(chat, { msgKey, timestamp = 0 } = {}) {
      if (typeof chat?.bridge?.ownReactions !== 'function') return null;
      const hit = await ownCopy(chat, { msgKey, timestamp });
      return hit.ok ? chat.bridge.ownReactions(chat.chatId, hit.msgId) : null;
    },
    // THE /reply LIMB'S QUOTE (2026-09-16): the mouth's OWN id for the message a key names, so the
    // reply it says in its own room quotes its own copy (sender.mjs makeOutbound `say`). A LOCAL
    // mouth only — the link has no verb that names a message to quote (mouth.mjs), so a peer answers
    // `no-verb` and the text goes out unquoted rather than from the wrong account.
    // `wait`: how long the copy may trail (the train's handover, 2026-11-04).
    quote(chat, { msgKey, timestamp = 0, wait } = {}) {
      if (chat?.bridge) return ownCopy(chat, { msgKey, timestamp }, wait);
      return Promise.resolve({ ok: false, reason: 'no-verb', detail: 'the mouth link has no verb that quotes a message' });
    },
  };
}

// COMMAND REPLIES BELONG IN THE TRANSCRIPT TOO (operator 2026-08-05, live: "transcript.md is not
// being updated with the command and error back messages from it" — an operator's two typos got
// usage/error replies and neither left a trace). Every command handler in src/spine/commands.mjs
// replies with `send?.(ev.chatId, text)`, and commands.mjs's OWN internal chokepoint funnels
// every one of those (the no-self-parsing guard) through the single `send` function THIS module
// injects at construction — so wrapping that one function, here, records every command reply by
// construction. No per-handler change, and no future command added to commands.mjs can forget.
// This mirrors what spine.mjs already does for a being's turn (transcript.log(ev, {...reply})) —
// commands just have no `reply` value to hand back, only the side-effecting send() calls.
//
// THE MISSING PIECE IS `ev`: a handler only ever has `send?.(ev.chatId, text)` — the chatId, not
// the InboundEvent transcript.log needs (ev.surface, ev.chatName for the slug resolve). `run`
// below wraps createCommands's own `run(ev)` to remember ev BY CHAT ID for exactly the span of
// that call — one in-flight command per chat — so `send` can read it back.
//
// LABEL: 'system' — a command reply is the NODE speaking, not a persona (src/shell/app.mjs
// already uses author 'system' for this identical class of message: spine-generated, not a
// being's turn). Named like any other reply — createTranscript renders labelOf('system'), which
// matches no agent and so stays 'system' — so the record shows `system@[fam].wa (18:07): …`.
//
// Pure/DI'd so it's testable directly (mirrors the other top-level boot helpers): `send` and
// `transcript.log` are both injected, nothing here touches fs or config.
export function wrapCommandsForTranscript({ send, transcript, being = 'system', onLog = () => {} }) {
  const pendingEv = new Map();   // chatId -> the ev commands.run(ev) is currently processing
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

// A heartbeat entity's NAMESPACE (`<surface>/<slug>` — what the config resolver's walk hands
// the loader) → the (surface, chatId) a turn dispatches on, which is what brainpool.turn and
// every gate under it are keyed by. The registry is JID-keyed and the walk is SLUG-keyed, so
// this is the one reverse lookup: find the surface's non-alias entry whose slug matches.
// A fixed-slug surface needs no registry at all — a room's chatId IS its name (fixedSlugFor,
// 2026-08-09), so a room folder the registry has not seen yet still resolves, and
// contacts.resolve registers it on the turn. Unknown → null (the beat logs and fires nothing).
// Pure so the mapping is testable directly (mirrors the other top-level boot helpers).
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
  // a folder no entry names (renamed underneath, e.g. by sync): the chat its transcript names
  let ids = { own: null, others: [] };
  try { ids = folderChatIds(slugDir(surface, slug)); } catch { /* an unsafe surface */ }
  const hit = [ids.own, ...ids.others].map((id) => id && getContact(state, surface, id)).find(Boolean);
  return hit ? { surface, chatId: hit.jid } : null;
}

// A HEARTBEAT COMMAND A BEING WROTE RUNS BOXED OR NOT AT ALL (operator 2026-09-27: "a heartbeat of a
// sandboxed being must also run sandboxed"; 2026-09-28: "being are allowed any command, since they are
// sandboxed and the command runs under their unprivileged account"). A turn from <entity>/heartbeats/
// names its being and brainpool.turn refuses it unless THAT being resolves boxed. A command names no
// being — so the answer is asked of every being RESIDENT in the conversation (residentsOf: every
// `agents.<being>` block, i.e. every being that has run there and so could have written the file),
// and ALL of them must resolve boxed. One unboxed resident, or none at all, and the conversation is
// not a boxed one: the command is refused, loudly, naming who and which rung. `sandboxedOf` is
// brainpool's `sandboxed` — the same resolution that picks a turn's OS session. Returns the
// conversation's address; the runner itself is sandbox-cli-session.mjs's spawnBoxedCommand.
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

// A BEING'S OWN COMMAND BEAT (<entity>/heartbeats/, operator 2026-09-28) RUNS IN ITS BOX — the loader's
// injected `spawnBoxed`. Refused unless every being resident in the conversation resolves boxed
// (boxedConversationFor above); otherwise the launcher runs it as the pool account it leases for the
// conversation's folder, in that folder, with the node's read mounts (sandbox-cli-session.mjs
// spawnBoxedCommand — the launch a boxed turn makes, a bash where the CLI would be). A command too long
// for the launcher's 1024-character command line is written beside the beat, as
// heartbeats/<name>.command.sh (sync on: <name>.<node>.command.sh), and run from there. The loader treats the child like any other.
// EVERY boxed beat is handed sandbox_oauth_token exactly as a boxed turn is (brainpool.mjs
// sandboxOauthTokenOf — the one reading of it), when config.yaml has one — operator 2026-09-28: "a
// sandboxed being is running claude from sandbox credentials and thus executes any command with those
// privileges", so a command run in the same box holds nothing its turns do not. A `script_path:` beat
// (the loader passes its scriptPath) runs textecute, which opens its own Claude session and cannot
// work without it, so with none it is REFUSED, like a turn: otherwise the session dies at the API with
// a message naming neither the key nor the fix. A plain `command:` beat with none just runs without
// the entry. Never logs the value. `platform` / `gitBashCandidates` are test seams.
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

// BOX AS'S TARGET (operator 2026-12-08, src/spine/box-as.mjs): the launch parameters of the conversation whose folder
// a being's box_as names. The folder must BE a registered conversation folder whose resident beings all resolve boxed
// (boxedConversationFor, the heartbeat rule); its grants are the union of those beings' own allowed_paths
// (brain.boxGrantsOf - what a turn there hands the launcher), a writable grant winning over a read-only one. THROWS
// with the reason, which is logged as the refusal.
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

// Enumerate the entity folders: conversations/<surface>/<slug>/, rooms/<slug>/ and
// agents/<name>/.
// An operator-named room is not a second KIND — it is a conversation on surface `room`
// (2026-08-09, chatId and all) — but conversations/ is the BEEPER tree, and a room does not
// arrive through Beeper, so its folder sits at EGPT_HOME/rooms/<slug>/ (operator 2026-08-28).
// An agent's own conversation is the same story on surface `agent`, rooted at
// EGPT_HOME/agents/<name>/ (operator 2026-09-01).
// Hence ONE walk over THREE roots, all from room-core's surface→root map, and the ns it emits
// is still `room/<slug>` / `agent/<name>` — byte-identical to ConversationRoom.ns(), which is
// what keys config/rooms.yaml. Missing dirs are tolerated (a fresh profile has none).
//
// THIS IS THE WALK — the only one. It feeds the config RESOLVER, which layers the three rungs
// and serves EVERY per-entity reader (heartbeats, warm, transcription); adding a second
// enumeration anywhere is the bug this replaced. Module-scope + exported so it is testable
// directly (tests/list-entity-dirs.test.mjs) — it closes over nothing.
export async function listEntityDirs() {
  const out = [];
  // Surfaces are OPEN (operator ruling: any network Beeper bridges is its own
  // surface) — driven by real disk contents, not a fixed list, so a new surface's
  // folder is walked with zero code change.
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

// THE WALK'S FINGERPRINT (the resolver's `stamp`): the stats of every file the walk reads — the
// registries, the entity set, each entity's heartbeats/*.yaml — so a reload with nothing changed is
// skipped. A file touched within RACY_MS reads as changed (a same-tick rewrite keeps its stat).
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

// Where does this agent ROUTE? No `to:` anywhere → LOCAL, keyed by this node's own nodeName.
// A top-level `to: <being>.<node>` → the part after the last dot. carol-shaped agents carry
// their route inside a `paths:` LIST instead (each entry a single-key wrapper object
// `{ path1: { relay_channel, network, to } }`) — read the FIRST entry's `to:` the same way.
// No special-casing an agent whose paths point to two different nodes (documented
// simplification): only the first path entry is ever consulted.
function shellHeaderGroupOf(agent, nodeName) {
  if (typeof agent.to === 'string' && agent.to) return agent.to.split('.').pop();
  if (Array.isArray(agent.paths) && agent.paths.length) {
    const wrapper = agent.paths[0];
    const entry = (wrapper && typeof wrapper === 'object') ? Object.values(wrapper)[0] : null;
    if (entry && typeof entry === 'object' && typeof entry.to === 'string' && entry.to) return entry.to.split('.').pop();
  }
  return nodeName;
}

// THE PERMANENT SHELL HEADER (operator 2026-07-27): the operator's terminal editor needs a
// fixed status line — a `room:` segment + a roster of this node's OWN `agents:`, grouped by
// where each one routes — and a FUTURE browser-extension surface will need the identical
// string but cannot read config.yaml at all. So the derivation lives HERE, spine-side, pure
// (mirrors shouldReapStrayWhisper), and boot hands the computed STRING to the shell limb over the
// frame the two already share (src/bridges/shell-port.mjs `header`) — the editor never reads
// config. Never a peer node's roster: only this node's own `agents:` map, grouped by route.
//   No standalone persona label (operator 2026-08-17, dropped): the default persona is already
//   IN the groups segment below (its own shortest handle, e.g. `@e`) — reachability is a
//   per-conversation property (config.yaml + conversations.yaml overrides), not one being with
//   special billing, so singling it out up front was redundant and implied a status it doesn't
//   have.
//   nodeName    = cfg.node_name — the LOCAL group's key when an agent has no `to:`/`paths:`.
//   agents      = cfg.agents — absent/empty tolerated (no throw; just no trailing groups segment).
//   currentRoom = commands.mjs's currentRoomOf(SHELL_SURFACE) (operator 2026-08-16: live status-line
//                 join reflection; operator 2026-08-17: rendered as `room: <slug>`, not a
//                 `lobby → X` arrow — the shell's fixed home conversation is LOBBY_SLUG itself,
//                 so with nothing joined the segment reads `room: lobby` (honest, not "→ nothing"),
//                 and with a room joined it reads `room: <that room>`).
// Groups render in agents-map insertion order (JS object order already preserves it); handles
// render within a group in agent-declaration order. SHORT HANDLE = the shortest string in the
// agent's `handles:` array, else its map key.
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

// RADIO RELAY — the hook that makes radio_service + /radio join|leave (617148a, 48a6ee8) do
// something: air a WhatsApp voice note on the internet radio station a room is joined to.
// src/radio-relay.mjs is the uploader (uploadNote/radioNoteFilename/pickSpeaker); this is the
// orchestration around it.
//
// REUSES THE EXISTING AUDIO PATH, no second download: the transcription service already
// receives every voice note's downloaded bytes via bridge.onMedia (wired below, `noteMedia`).
// That callback has the bytes but NOT the raw WhatsApp sender id (only a display name) and NOT
// the human/node-provenance signals isHumanTurn decides on; the spine's ev (built moments later
// from the SAME message) has both of THOSE but never the bytes. The two are correlated by
// `${chatId}:${msgId}` — the SAME per-note key beeper.mjs's own 👂 debounce already uses — in a
// small bounded (FIFO-evicting) in-memory cache. `noteMedia` fires for every persisted
// attachment; `relay(ev)` fires once per genuine inbound voice note (spine.mjs gates
// ev.isVoice + humanTurn(ev) BEFORE calling — this function does not re-derive that notion, it
// is handed only what already passed it).
//
// NO DEDUPE-BY-MESSAGE-ID (operator ruling 2026-08-08, reversing an earlier draft of this
// module that kept one): "it must not relay backlogs, by design." Only the joined node relays,
// and it relays a genuine human turn once — a replay/edit/backfill of an OLD note arrives with
// ev.backlog true, which humanTurn(ev) already reads as non-human (stop-guard.mjs), so
// spine.mjs's gate never calls relay() for it. Refusing the backlog IS the guard against airing
// an old note twice; a second bookkeeping Set here would be a second, unnecessary path doing
// the same job.
//
// THE UPLOAD IS AN OUTBOUND MESSAGE (operator ruling 2026-08-08): "the event of a note going out
// MUST BE the same as any message ... it must increase the output counter as any message
// currently does." So it is routed through `gate` — boot always hands in the SAME node-wide
// send guard (src/loop-guard.mjs) every limb's send already goes through (the exact precedent: the
// shell port and the 👂 echo are both wrapped by the SAME one, never a second one). Never a
// radio-specific throttle on top: one ceiling, node-wide. A busy room can trip it — the node
// stops, which is the guard working, not a bug.
export function createRadioNoteRelay({
  resolveConvRoom,             // (surface, chatId) -> Room|null — the ONE conversation-room resolver
  getConfig = () => ({}),       // the live config — radio_service map lives at .radio_service
  uploadNote: uploadNoteFn = uploadNote,
  readFile: readFileFn = readFile,
  // THE OUTBOUND CEILING (src/loop-guard.mjs) — boot always passes sendGuard.gate, the SAME seam
  // the 👂 echo (an in-limb emit that also isn't a port method) uses. Default is a bare passthrough
  // so a caller that isn't testing the send-guard integration is unaffected — never a second ceiling.
  gate: gateFn = (fn) => fn(),
  cacheMax = 200,               // bounded — an unmatched cache entry (e.g. download policy excludes audio) self-evicts, never grows unbounded
  onLog = () => {},
} = {}) {
  const audioCache = new Map();   // `${chatId}:${msgId}` -> { localPath, mime, fileName }

  return {
    // bridge.onMedia's meta (beeper.mjs persistMedia) — stash only the audio attachment's
    // already-downloaded local path; every other kind is irrelevant here.
    noteMedia(meta) {
      if (!meta || meta.kind !== 'audio' || !meta.localPath || !meta.chatID || meta.msgId == null) return;
      const key = `${meta.chatID}:${meta.msgId}`;
      if (!audioCache.has(key) && audioCache.size >= cacheMax) audioCache.delete(audioCache.keys().next().value);
      audioCache.set(key, { localPath: meta.localPath, mime: meta.mime, fileName: meta.fileName });
    },

    // The hook itself. Every early return is a silent no-op — side effect only, never
    // throws; the caller (spine.mjs) also wraps this in .catch as the belt.
    async relay(ev) {
      const key = `${ev.chatId}:${ev.msgId}`;
      const audio = audioCache.get(key);
      if (!audio) { onLog(`no cached audio for ${key} — download policy may exclude audio, or this wasn't the voice attachment`); return; }
      audioCache.delete(key);   // one-shot: the ONE call this note will ever get (no replay — see the header)
      const room = await resolveConvRoom(ev.surface, ev.chatId);
      if (!room) return;
      const doc = await room.loadConfig();
      const radioName = doc.radio?.join;
      if (!radioName) return;                              // room not joined to a radio
      const cfg = getConfig() ?? {};
      const radio = cfg.radio_service?.[radioName];
      if (!radio || radio.enabled !== true) return;         // not configured on THIS node, or disabled
      const blocked = Array.isArray(cfg.radio_blocked_senders) ? cfg.radio_blocked_senders : [];
      if (blocked.includes(ev.senderId)) { onLog(`radio relay blocked sender ${ev.senderId}`); return; }
      const speaker = pickSpeaker(doc.radio?.hosts, ev.senderId, radio.default_speaker);
      if (!speaker) { onLog(`no speaker for ${ev.senderId} on ${radioName} — no default_speaker configured either`); return; }
      const ext = extFromMeta({ fileName: audio.fileName, mime: audio.mime, kind: 'audio' });
      const filename = radioNoteFilename(ev.ts, ext);
      let bytes;
      try { bytes = await readFileFn(audio.localPath); }
      catch (e) { onLog(`could not read ${audio.localPath}: ${e?.message ?? e}`); return; }
      // gate() returns null when the ceiling has ALREADY tripped (or trips on this very call) —
      // that is not a failure to report here: the node is on its way down and explains itself
      // via the STOP file, exactly as it would for a refused send.
      const result = await gateFn(() => uploadNoteFn({ radio, speaker, filename, bytes, onLog }));
      if (result == null) return;
      onLog(result.ok ? `aired [${radioName}/${speaker}] ${filename}` : `upload FAILED [${radioName}/${speaker}] ${filename}`);
    },
  };
}

// THE ROSTER a fan-out resolves for one conversation — the room-relay's `resolveMembers` seam.
// A conversation IS a Room, and its members[] is what /members writes through resolveConvRoom:
// that own-room lookup is the whole roster, exactly as in the original phase-4 wiring. Never
// throws — a fan-out with no roster is a no-op.
//
// `roster.tunnelRooms` — WHICH ROOMS INVITED THIS CHAT IN, by the REVERSE lookup: `/members add
// group <chatId>` stores a `wa-group` member whose id IS a chat id, so scanning config/rooms.yaml
// for this chatId finds every room this conversation tunnels into (operator 2026-08-29: "many and
// different groups to join a room … a room works as a communication tunnel between groups").
// room-relay.mjs's fanOut re-enters the message into each of those rooms as a TURN of its own, so
// the room records it, wakes its agents, and fans out to the other groups + brains from THERE
// (operator 2026-08-31 — see that module's header). A plain array with no property is a valid
// roster shape too (every existing caller/test), so this stays additive.
//
// THOSE ROOMS' MEMBERS ARE NOT CONCATENATED IN (2026-08-31, a net deletion). They used to be: the
// group's own fan-out delivered to the room's members directly, and the room itself only got a
// transcript line. With the message re-entered into the room, the room's own fan-out reaches them
// — so concatenating here would deliver every line TWICE, once from each end.
//
// AND THE REVERSE LOOKUP DOES NOT RUN FOR SURFACE `room` — the ONE-HOP lock. A tunnel starts at a
// surface chat and ends in a room: a wa-group member names a chat on a messaging surface, while a
// room's own conversation lives on surface `room`, so a room turn has nothing it could match. That
// is structural rather than a counter — without it, two rooms each listing the other's name would
// re-enter into each other forever.
//
// Each entry is the inviting conversation's address { surface, chatId, chatName } plus the
// `member` record that names this chat there (kind, title).
export function createMemberResolver({ resolveConvRoom, readRooms = readRoomsFile, loadState = async () => null } = {}) {
  // THE REVERSE LOOKUP ALONE: touches no conversation (a chat with no entry stays without one). A team
  // topic is looked up here first (room-relay viewOf) because resolving ITS OWN room would register it.
  const tunnelsOf = async (surface, chatId) => {
    const tunnelRooms = [];
    if (surface === SHELL_SURFACE) return tunnelRooms;
    let state;
    for (const [ns, row] of Object.entries(await readRooms())) {
      const member = (Array.isArray(row?.members) ? row.members : []).find((m) => m && CHAT_MEMBER_KINDS.includes(m.kind) && String(m.id) === String(chatId));
      if (!member) continue;
      // The row KEY is the conversation's ns — `<surface>/<slug>`, the same string Room.ns()
      // emits — resolved to its chat id the way every ns is (a room's chatId IS its name). A key
      // that resolves to no conversation is not an address; skip it. Named by its slug where the
      // slug is fixed (a room, a chatbox), else by its stored title (a re-entry never renames it).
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
      // Non-enumerable: an existing caller that deep-equals the roster against a plain array
      // (every test today, e.g. `toEqual([])`) must see no difference — only a reader that
      // knows to ask for `.tunnelRooms` by name (room-relay.mjs fanOut) ever sees it.
      Object.defineProperty(roster, 'tunnelRooms', { value: tunnelRooms, enumerable: false });
      return roster;
    } catch { return []; }
  };
  resolve.tunnelsOf = tunnelsOf;
  return resolve;
}

// EVERY EMITTED LINE CARRIES THE CLOCK (operator 2026-09-11) ────────────────────────────────
//
// config/logs/service-stderr.log had NO timestamp on any line — 112,000 lines of `[heartbeat]
// alive: ok in 18ms` and `[bridge] beeper: incoming …` that could not be placed on a clock. So
// "E stops responding when the screensaver is on" could not be investigated AT ALL: not one line
// in the file could be lined up against a Windows wake timer, an event-log entry, or the
// operator's own recollection of when he wrote.
//
// THIS IS THE ONE PLACE. boot builds ONE `log` object and threads `log.line` into every service's
// onLog (bridge, heartbeat, warm, mouth, transcribe, brain, actions, loop_guard, mesh, spine…), so
// every line in that file arrives here. Nothing stamps at a call site, and there is no second
// logger: a caller that injects its own `log` (every test, the shell) still gets exactly what it
// asked for, unstamped.
//
// THE SHAPE — `2026-09-11 13:25:07-04:00 ` then the line, unchanged:
//   · LOCAL time, because it is read beside Windows Event Viewer and Task Scheduler, which are
//     local, and beside the operator's memory of his own evening.
//   · WITH THE UTC OFFSET (6 chars). Local alone is ambiguous for one hour every autumn — the
//     hour repeats and `sort` misorders it — and says nothing about which machine's zone wrote
//     it. It also buys the correlation across the two files: egpt-daemon.mjs stamps
//     service-stdout.log in UTC (`[egpt-daemon <ISO>]`), so pairing a respawn with the spine
//     lines around it needs the offset in the file rather than in someone's head.
//   · WITH THE DATE, because the file is append-only across service restarts and NSSM rotations
//     (10 MB) and spans days; a time-only stamp repeats every midnight, which is precisely the
//     part of the night this was added to investigate.
//   · FIRST, fixed width, one space: `sort` orders the file, the eye reads a column, and
//     `grep '^2026-09-11 03:'` selects an hour.
// `Date.parse()` reads it back as written.
//
// THE WALL CLOCK, not boot's `now` seam: this records when the line was WRITTEN. A caller that
// freezes `now` to replay a fixture day must never make a live log claim that day.
const pad2 = (n) => String(n).padStart(2, '0');
export function logStamp(d = new Date()) {
  const off = -d.getTimezoneOffset();                      // minutes EAST of UTC
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
       + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
       + `${off < 0 ? '-' : '+'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}
// THE SINK. Exported so a test can drive the real one rather than a copy of it. The catch is the
// pre-existing one and stays empty on purpose: this IS the reporting channel, so a console that
// throws leaves nowhere to report it to.
export function stderrLine(s) { try { console.error(`${logStamp()} ${s}`); } catch { /* stderr is gone */ } }

const CONFIG_FILE = 'config/config.yaml';   // named in the fatal message so the operator knows where to fix it

// The 👂 echo candidate set (see echoPlan in boot): peer_priority, else the legacy echo_priority,
// else peer_nodes, else [self]; lowercased.
const echoPeersOf = (cfg, nodeName) => (
  Array.isArray(cfg.transcription_service?.echo?.peer_priority) ? cfg.transcription_service.echo.peer_priority
  : Array.isArray(cfg.echo_priority) ? cfg.echo_priority
  : Array.isArray(cfg.peer_nodes) ? cfg.peer_nodes
  : [nodeName]
).map((p) => String(p).toLowerCase());

// BOOT'S CONFIG ASSERTIONS — fatal at boot, and the same check a changed config.yaml must pass
// before it is swapped in or restarted onto (step B): an invalid file never replaces a running one.
export function assertConfig(cfg) {
  if (cfg.language != null) languagePack(cfg.language);   // an unknown language pack throws: the config is refused
  if (!cfg.agents || typeof cfg.agents !== 'object' || Array.isArray(cfg.agents)) {
    throw new Error(`boot: config.agents must be a map of the node's agents — no agents block is a fatal misconfiguration (${CONFIG_FILE}). See config/skeletons/config.yaml.`);
  }

  // BOOT ASSERTION (operator 2026-09-13): access_level 'sandbox' FORCES the OS sandbox on
  // (brainpool.mjs resolveSandboxed, rung 1), so a `sandboxed: false` sitting beside it in the
  // SAME conversation_defaults block is DEAD config — unreachable, not an override — while
  // reading exactly as though it turned the box off. That is not hypothetical: it is how a live
  // agent's config was explained wrongly, twice, in one session. Fail loudly so the operator fixes the config —
  // this makes the silent-dead-line class impossible, the same way the echo peer-set assertion
  // below kills the silent-divergence one. (The per-conversation tier of the same field lives in
  // conversations.yaml, is hand-edited and is NOT fixed at boot; brainpool logs that one on every
  // turn instead — same predicate, so the two can never disagree about what a contradiction is.)
  for (const [name, a] of Object.entries(cfg.agents)) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
    const cd = a.conversation_defaults;
    if (!cd || typeof cd !== 'object' || Array.isArray(cd)) continue;
    if (!isSandboxContradiction(cd.access_level, cd.sandboxed)) continue;
    throw new Error(`boot: agent "${name}" declares access_level: sandbox together with sandboxed: ${JSON.stringify(cd.sandboxed)} in conversation_defaults — 'sandbox' means "all's capability, but only inside the OS box", so it forces the sandbox ON and that \`sandboxed\` line is dead config, not an override (${CONFIG_FILE}). Remove the \`sandboxed\` line to keep the OS box, or set \`access_level: all\` (with allowed_users) / \`access_level: regular\` if this agent is really meant to run unboxed.`);
  }

  // === THE STRUCTURAL NODE SIGNATURE (operator 2026-07-26) ==============================
  // "spine doesn't boot without the invisible ones. the visible one are prescindable, there are
  // only for human purviews." The invisible, machine-readable layer every outbound frame carries
  // is `node_name` TAG-ENCODED (src/node-signature.mjs) — so requiring the marker and requiring
  // the name are ONE requirement, not two. A separate `node_signature:` key could only ever hold
  // a redundant copy of node_name and a second chance to get it wrong; this is that ruling made
  // executable. Same shape as the agents-block throw above: a node that cannot say WHICH node it
  // is has no business posting to an account two spines share.
  // The VISIBLE bridge_signature_open/close stay optional and are NOT checked here — empty is a
  // legitimate configuration and must never block boot.
  const nodeName = String(cfg.node_name ?? '').trim();
  if (!nodeName) {
    throw new Error(`boot: no node_name — every frame a spine commits to a surface carries an invisible structural signature encoded from it, and a node that cannot identify itself must not post (${CONFIG_FILE}). Set \`node_name: <short node id>\` (e.g. \`node_name: kg\`). See config/skeletons/config.yaml.`);
  }

  // node_name is URL-like for FILE NAMES (operator 2026-12-16), but a name that is not never refuses the config
  // ("no puedes dejar un nodo caido"): namesModeOf cleans it (cleanNodeName) and says so at boot.

  // BOOT ASSERTION (operator 2026-07-11, adapted 2026-07-24): a node that echoes MUST appear in its own
  // candidate set. echoRank returns the rank-0 never-post sentinel (note-independent) when node_name
  // isn't in the set, so this node would SILENTLY never echo (and if the peer is likewise misconfigured,
  // no node echoes — or both do). Fail loudly so the operator fixes the config — this makes the
  // silent-divergence class impossible. echo:false opts out entirely, so the check is skipped there.
  const echoPeers = echoPeersOf(cfg, nodeName);
  if (cfg.echo !== false && echoRank(nodeName, echoPeers, '') === 0) {
    throw new Error(`boot: node_name "${nodeName}" is not in the 👂 echo peer set [${echoPeers.join(', ')}] — a node that echoes must appear in transcription_service.echo.peer_priority (or the legacy echo_priority / peer_nodes), else it would never echo (${CONFIG_FILE}). Add "${nodeName}" to the list, or set echo:false to opt out.`);
  }
}

export async function boot({
  readConfig = readConfigSync,
  scryptCost = undefined,   // the app limb's name-claim password hash cost ({ N, r, p }): a test's cheap one; unset: the real one
  readConfigHash = configContentHashSync,   // () => config.yaml content hash, null while absent/malformed — the change detector's seam
  startBridge = null,                 // createBeeperBridgePort's `start` seam (null = real beeper)
  startTelegram = null,               // the Telegram limb's `start` seam (null = real Bot API transport)
  makeSession = (opts) => (opts.sandboxed ? createSandboxCliSession(opts) : createBrainSession(opts)),   // engine-dispatching session factory (ccode remains default); sandboxed:true wraps the ccode session in setup/sandbox-logon-launcher.ps1's OS-level isolation
  warmMemory,                         // the warm pool's memory signal (warm-sessions.mjs memoryNow); unset = the host's
  loadState = null, writeState = null,// conv-state IO (null = real CONV_YAML_PATH)
  io = {},                            // fs seam for transcript + brainpool + contacts ({appendFile,mkdir,existsSync,rename}); real fs by default. Tests inject in-memory so they never touch the profile.
  log = { line: stderrLine },         // THE stderr sink — it STAMPS every line (see stderrLine above). A caller that injects its own log is untouched.
  now = () => Date.now(),
  // The tick is the loop's PULSE now — every registered heartbeat's cadence rides
  // on it, so tickMs must be finer than the finest cadence. 30s lets the 60s alive
  // beat be honored (a 5-min tick never could).
  tickMs = 30_000,
  aliveMs = 0,                        // >0: register the alive-file writer as a heartbeat so the daemon's wedge check sees liveness
  setPriority,                        // os.setPriority seam for the boot-time raise to NORMAL; tests inject a fake
  spawn: spawnFn = spawn,             // child_process.spawn seam — heartbeat command beats (incl. the alive script) spawn through here; tests inject a fake to observe the beat WITHOUT a real process
  reapPort: reapPortFn = reapPort,    // port-killer seam — the boot-time stray-whisper reap goes through here; tests inject a fake so the real netstat/taskkill NEVER runs against a live server
  // Beeper endpoint-liveness seam — the ONLY network call boot makes before the bridge exists.
  // It is how a connection carrying just account+token finds WHICH port its install is on (the
  // discovery pass below), and it still resolves the deprecated `endpoints:` list too. Tests
  // inject a fake so resolution is observable without a real Desktop on a real port.
  probeEndpoint: probeEndpointFn = probeBeeperEndpoint,
  // transcriptor WORKER-role process-boundary seams — the resident whisper-server + the :23390
  // endpoint spawn through here. Default to the real spawners; tests inject fakes so a boot with
  // transcriptor.enabled NEVER spawns a real whisper-server or binds a real port (see below).
  startWhisperServer: startWhisperServerFn = startWhisperServer,
  startTranscriptorServer: startTranscriptorServerFn = startTranscriptorServer,
  // synthesizer WORKER-role process-boundary seam — the :23391 endpoint (piper/ffmpeg spawn
  // per-request inside it) binds through here. Defaults to the real spawner; tests inject a
  // fake so a boot with synthesizer.enabled NEVER binds a real port (see below).
  startSynthesizerServer: startSynthesizerServerFn = startSynthesizerServer,
  createFrontDoor: createFrontDoorFn = createFrontDoor,   // limbs.app.front_door's Caddy; tests inject a fake so nothing is fetched or spawned

  ingest = true,                      // watch EGPT_HOME/state/ingest for /restart, /upgrade, /rewind (tests pass false)
  reconcileRooms = ingest ? reconcileRoomFiles : null,   // room file names follow the sync switch (src/room-files-reconcile.mjs); real node only unless a test injects it
  createKnowledge: createKnowledgeFn = ingest ? createKnowledge : null,   // handoffs + memory mirrored for sync.knowledge (spine/knowledge.mjs)
  createSyncthing: createSyncthingFn = ingest ? createSyncthing : null,   // config sync's Syncthing (src/tools/syncthing.mjs); real node only unless a test injects it
  exit = (code) => process.exit(code),// how a lifecycle command leaves (the daemon respawns on 42/43/44)
  setInterval: setIntervalFn = globalThis.setInterval,       // the spine tick-timer seam; injected so a test can observe the effective cadence
  clearInterval: clearIntervalFn = globalThis.clearInterval,
  setTimeout: setTimeoutFn = globalThis.setTimeout,          // the KILL SWITCH warning's cap seam (below); injected so a test can drive the 3s timer instead of waiting for it
  fetch: fetchFn = (...a) => globalThis.fetch(...a),         // the /book calendar feed + SES seam; tests inject a fake so no request leaves
  cliHost = connectCliHost(),         // the daemon holding every claude session (src/cli-host.mjs); null = this spine spawns them
  session1 = String(process.env.EGPT_SESSION1 ?? '').trim() === '1',   // this spine runs under the Session 1 daemon (setup/session1-daemon-launcher.vbs)
  successorWaiting = () => heldExclusive(join(EGPT_HOME, 'state', 's1.claim')),   // the Session 1 daemon waits for this profile (src/daemon-runtime.mjs)
  backgroundFile = null,              // state/background.json's path when ingest is off (tests); ingest on → EGPT_HOME/state/background.json
  lagProbe: lagProbeIn = null,        // the lag probe (src/spine/lag-probe.mjs); a bench injects one to read the step timings
} = {}) {
  // === THE KILL SWITCH (operator 2026-07-25) — THE FIRST THING boot DOES ===============
  // "if a file named STOP exists in .egpt it *also* stops". Checked before the config is
  // even read, so it wins over a broken config too, and long before the bridge dials
  // Beeper, before spine.pid is written, before a heartbeat can beat — nothing can emit.
  // Leaves through the SAME `exit` seam every lifecycle command uses, with CLEAN_EXIT_CODE:
  // src/daemon-runtime.mjs reads 0 as "clean exit — egpt-daemon stopping (user wanted out)"
  // and does NOT respawn (unlike 43/42/44), so the whole SERVICE stays down. That is also
  // why the daemon needs no STOP check of its own: it spawns the spine once, the spine
  // refuses, and the daemon stops — a respawn loop is impossible, and a second copy of the
  // switch would be a second thing to get wrong.
  if (stopFilePresent(STOP_FILE)) {
    log.line?.(`[boot] ${STOP_FILE} exists — egpt refuses to start. Delete the file to start again:  rm ${STOP_FILE}`);
    exit(CLEAN_EXIT_CODE);
    return null;
  }
  raiseSelfToNormal({ setPriority, onLog: (m) => log.line?.(`[boot] ${m}`) });   // being processes run BELOW_NORMAL
  // The switch itself, handed to the spine: ONE object, two call sites (its tick, for an
  // operator `touch`ing the file from a terminal, and the chat safe word in classify).
  // Writing is best-effort — a write we cannot do must never PREVENT the stop — but it is
  // never silent: the failure is logged and the node stops regardless.
  //
  // ONCE-ONLY: the warning post below is awaited, and the spine's own tick can fire during
  // that window — without this latch a tick that sees the freshly-written file would pull a
  // second time (a duplicate warning and a second exit).
  let stopping = false;
  const stopSwitch = {
    present: () => stopFilePresent(STOP_FILE),
    pull: async (why = {}) => {
      if (stopping) return;
      stopping = true;
      // WARN IN THE CHAT IT CAME FROM (operator 2026-07-26: "STOP on any chat created the
      // file and emits warning in the chat that action was taken") — the operator must SEE
      // that it landed instead of wondering whether it registered. Routed through
      // shellAwareBridgeOf so a STOP typed at the operator console is answered on the console,
      // not posted to Beeper. Declared far below but only READ here at call time (post-boot,
      // from the spine) — the same call-time-safe forward reference as readTranscript's
      // resolveConvDir.
      //
      // …and it asks WHICH CONNECTION REACHES THIS CHAT (outboundConnectionFor, operator
      // 2026-09-11) rather than riding the default mouth: STOP is typed in a chat this node
      // HEARD, and on a node whose mouth is another Beeper account that chat id does not exist
      // there. `null` for the being because there is none — the resolver then reads this node's
      // default mouth, which is exactly what `shellAwareBridge` was.
      //
      // ⚠ CAPPED, exactly like announceAndExit's going-down line: the send races a 3s timer,
      // so a slow or wedged POST can never wedge the stop. If it fails or times out the node
      // still stops — the FILE is the durable record, this line is only courtesy.
      //
      // ⚠ bypassLoopGuard: the outbound rate regulator (src/loop-guard.mjs) must NEVER hold the stop.
      // A kill switch that queues behind the very flood it exists to end is not a kill switch,
      // so this one send skips the gate outright (operator 2026-07-26).
      if (why.chatId) {
        try {
          await Promise.race([
            // Said through the one placement (sayOnce, declared below — read at call time).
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

  // THE LIVE CONFIG (step B, 2026-10-16): swapped by applyConfig (below) when config.yaml changes and
  // no restart-only key moved — so every reader goes through getConfig() or reads `cfg` at use time.
  let cfg = readConfig() ?? {};
  const configBootHash = readConfigHash();
  const getConfig = () => cfg;
  // Every line the node posts to its log channel is config.yaml `system_messages.<kind>` (src/tools/template.mjs):
  // unset = the built-in text, blank = null (not posted).
  const nodeName = () => getConfig()?.node_name ?? '?';
  const logMsg = (kind, vars = {}) => logLine(getConfig(), kind, { node: nodeName(), ...vars });

  // THE TRANSCRIPT CLOCK'S ZONE (operator 2026-07-26: "timestamps should be rendered as per
  // the configuration key"). ONE zone mechanism for the whole node: the same config key and
  // the same resolver the heartbeat loader already uses — no second lookup, no new dep. Only
  // resolved when the key is actually set, so a node without it keeps rendering UTC exactly
  // as before (resolveTimeZone's own fallback is the MACHINE's zone, which is not what an
  // absent key should mean for a record that was UTC yesterday).
  const transcriptTimeZone = cfg.default_time_zone
    ? resolveTimeZone(cfg.default_time_zone, { onLog: (m) => log.line?.(`[boot] ${m}`) })
    : null;

  // Identity vs liveness are SEPARATE files now (operator 2026-07-02): state/
  // spine.pid holds the long-lived spine pid — written ONCE here because it never
  // changes; the second-daemon guard (src/daemon-singleton.mjs) reads it. Liveness
  // is a different file, state/alive.txt, whose MTIME the alive heartbeat beats
  // every tick. The pid needs no heartbeat.
  try {
    await mkdir(join(EGPT_HOME, 'state'), { recursive: true });
    await writeFile(join(EGPT_HOME, 'state', 'spine.pid'), String(process.pid), 'utf8');
  } catch (e) { log.line?.(`[boot] spine.pid write failed: ${e?.message ?? e}`); }
  // THE RESTART DRAIN'S SIGNAL (operator 2026-09-28, "yes, restart should wait for turns in
  // progress"): state/draining.json exists exactly while an /upgrade or /restart waits for turns in
  // flight — { since, busy: [convKey…], turns, cap } — so setup/upgrade.ps1 can tell a spine that
  // is finishing turns from one that failed to bounce. The spine's drain publishes it (announceAndExit
  // below) and goDown removes it on the way out. A spine that is only now booting is draining
  // nothing, so one left behind by a STOP or a crash mid-drain goes here, before anyone reads it.
  const drainingFile = join(EGPT_HOME, 'state', 'draining.json');
  try { await unlink(drainingFile); } catch { /* none — the usual case */ }

  // Seed the profile's paste-ready templates (config/skeletons/*) + a commented example
  // agent-type file (config/agents/sonnet-high.yaml) — COPY-IF-MISSING, so operator edits
  // are never touched. Real-node only (ingest-gated, like the other boot side effects) so
  // tests don't write into a profile. Never fatal.
  if (ingest) { try { seedSkeletons({ onLog: (m) => log.line?.(`[seed] ${m}`) }); } catch (e) { log.line?.(`[boot] seed failed: ${e?.message ?? e}`); } }

  // Fatal on a bad config (assertConfig, above boot) — the same check a hot reload runs.
  assertConfig(cfg);
  const agents = () => cfg.agents ?? {};
  for (const line of configWarnings(cfg)) log.line?.(`[boot] ${line}`);
  for (const line of parseTimelines(cfg).problems) log.line?.(`[boot] ${line}`);
  const node_name = String(cfg.node_name ?? '').trim();   // asserted non-empty: the structural node signature
  // THE NAMES SWITCH (operator 2026-12-16): node-named room files are independent of Syncthing and on by default
  // (namesModeOf); `sync` only decides whether Syncthing shares the folders (syncModeOf: off unless sync.enabled and
  // node_name is a valid sync.nodes key, and it says why). Before any room I/O, room files are renamed when the
  // names mode changed (state/room-files-mode.json).
  const namesMode = namesModeOf(cfg);
  const syncMode = syncModeOf(cfg);
  const fileNode = namesMode.node ?? node_name;   // the cleaned node_name: what names this node's files and Syncthing devices
  setRoomNode(fileNode, transcriptTimeZone, { sync: namesMode.on });
  if (namesMode.note) log.line?.(`[room-files] ${namesMode.note}`);
  if (namesMode.why) log.line?.(`[room-files] names stay legacy: ${namesMode.why}`);
  if (syncMode.why) log.line?.(`[sync] stays off: ${syncMode.why}`);
  if (reconcileRooms) {
    try { reconcileRooms({ egptHome: EGPT_HOME, node: fileNode, sync: namesMode.on, known: knownNodeNames(cfg), timeZone: transcriptTimeZone, log: (m) => log.line?.(`[room-files] ${m}`) }); }
    catch (e) { log.line?.(`[room-files] ${e?.message ?? e}`); }
  }

  // A being's body_emoji + display label, resolved purely from the agents registry BY KEY
  // (the being IS the key now — no e/egpt special case). body_emoji falls back to the dog;
  // name falls back to the key.
  const bodyEmojiOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.body_emoji) ? a.body_emoji : '🐶';
  };
  // THE DISPLAY NAME COMES FROM `name:`, NEVER FROM THE MAP KEY (operator 2026-09-01: "please
  // don't use the yaml array key as name... that is why agents have name"). The key is an
  // IDENTIFIER -- it keys warm sessions, threads and transcripts -- and conflating the two is
  // exactly how do's persona, KEYED `egpt` and NAMED `don`, stamped `🤝 egpt:` on a relayed
  // reply while stamping `don:` on a local one. Falling back to the key made that wrong answer
  // look like a right one.
  //
  // An agent with no `name` therefore renders EMPTY rather than leaking its key. That is a
  // visible gap, and the boot check below names it once at startup so it is fixed in config
  // rather than papered over here. Every agent that runs turns declares one today; the three
  // that do not (carol, cara, don on kg) are relays, which never stamp anything.
  const labelOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.name) ? String(a.name) : '';
  };
  // agents.<name>.public (2026-10-15): the lead sees only this being's reply text (sender + persona-wrap).
  const isPublicAgent = (being) => agents()[String(being ?? '').toLowerCase()]?.public === true;
  // Named once at boot, not per turn: an agent that can take a turn (it names a `configuration`)
  // but declares no `name` will stamp blank, and silence about that is what let the key stand in.
  for (const [k, a] of Object.entries(agents())) {
    if (a && typeof a === 'object' && a.configuration && !a.name) {
      log.line?.(`[boot] agent '${k}' runs turns but declares no name: -- its replies will stamp blank. Add name: to config.yaml.`);
    }
  }
  // Per-AGENT signature WRAP (operator 2026-07-12): agent_signature_open/close bracket a persona/being
  // reply as the INNER concentric layer (bridge_signature_* is the outer, per-node layer — resolved at
  // the bridge). These fall back agent → node → ''. The sender resolves them per-being and hands them to
  // the port, which does the wrap. Default '' → nothing added (a reply renders with NO end-marker).
  // agent_signature_close is the SOLE agent close now — the historical inline signature end-marker
  // was removed 2026-07-12.
  const agentSignatureOpenOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.agent_signature_open != null) ? a.agent_signature_open : (cfg.agent_signature_open ?? '');
  };
  const agentSignatureCloseOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    return (a && typeof a === 'object' && a.agent_signature_close != null) ? a.agent_signature_close : (cfg.agent_signature_close ?? '');
  };
  // Read once: limbs.beeper (or the pre-0049 top-level beeper:) is restart-only, so no swap moves it.
  const beeperBlock = beeperBlockOf(cfg, { onDeprecated: (m) => log.line?.(`[bridge] ${m}`) });
  // Every CONNECTION declared under `beeper:`, in declaration order — the keys whose value is a
  // BLOCK, so the `use:` selector (a bare string) is never one of them. Same predicate
  // connectionBlock (below) uses to look one up, so any name this list yields is guaranteed to
  // resolve to a block there.
  const declaredConnections = (() => {
    const b = beeperBlock;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return [];
    return Object.keys(b).filter((k) => k !== 'auto_update' && b[k] && typeof b[k] === 'object');   // auto_update: Beeper's own updates, not a connection
  })();
  // THE NODE'S DEFAULT OUTBOUND CONNECTION — which connection an agent that names none of its own
  // SPEAKS on. THE CONNECTION NAMES CARRY THE MEANING NOW (operator 2026-09-10): *"we dropped the
  // `use:`, defaulting to primary for ingest and secondary for output when available"*, which
  // encodes his older standing rule, *"primary doesn't speak if secondary is present. simple
  // rule."* Until then this was `cfg.beeper?.use ?? null` and nothing else, so a `beeper:` block
  // that declared connections but named none of them with `use:` resolved to NOTHING and fell
  // through to the legacy beeper_token/env path — on a profile that sets neither (both live ones
  // do not) that is a bridge with no token: deaf and mute, with only the limb's own generic "NO
  // TOKEN" line to say why. Precedence, highest first:
  //
  //   (2) `beeper.use`  — BACK-COMPAT and returned VERBATIM, so a node that ships it (~/.egpt-secondary,
  //       node kg2) is byte-identical to before, right down to a `use:` naming a block that does
  //       not exist still landing on the legacy path. An explicit operator statement also has to
  //       beat an inferred default, or the inference could never be overridden.
  //   (3) `secondary` — the mouth when it exists.
  //   (4) `primary`   — which therefore speaks only when there is no secondary.
  //   (5) the ONE connection, if exactly one is declared, WHATEVER it is named. Not a
  //       convenience: INTENT.md requires a fresh clone to work on one account with no ceremony,
  //       so a lone connection is unambiguous and must need neither a selector nor a blessed name.
  //   (6) null ⇒ the legacy beeper_token / BEEPER_ACCESS_TOKEN path, unchanged.
  //
  // (1) is the per-agent pin below, which still beats all of this. Computed ONCE: the `beeper:`
  // block cannot change while the process runs (a change to it restarts — config-swap.mjs), and this is asked
  // once per being on the bridge-construction path.
  // Split out of defaultConnection so the `use:`-less answer can be NAMED — the boot line beside
  // inboundConnections below tells the operator what removing an explicit `use:` would do, and it
  // can only do that if the inferred answer is computable separately.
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
  // ── THE MOUTH, PER AGENT ──────────────────────────────────────────────────────────────────
  // Per-agent Beeper CONNECTION selection (operator 2026-08-30): names which connection (a key
  // under beeper:, resolved below by tokenFor) this agent's own outbound sends ride. Same
  // resolver shape as bodyEmojiOf/labelOf/agentSignature*Of above. ABSENT ⇒ this node's default
  // connection, resolved just above.
  //
  // SPELLED `use:` NOW (operator 2026-09-10): *"agent could `use:` a configuration for it's
  // output"*. `beeper_connection` is the older spelling of the identical thing, it is in both live
  // configs and in the tests, and it stays an ALIAS — but `use:` is the name going forward, so it
  // WINS when an agent carries both: a newer explicit statement must not be overruled by a legacy
  // one it was written to replace.
  //
  // OUTPUT ONLY. This is HALF of what used to be one `connectionOf` — see inboundConnections
  // below for the other half and for why the two had to come apart. NOTHING an agent declares
  // here can move this node's ear; that is the whole point of the split.
  const outboundOf = (being) => {
    const a = agents()[String(being ?? '').toLowerCase()];
    if (!a || typeof a !== 'object') return defaultConnection;
    return a.use || a.beeper_connection || defaultConnection;
  };

  // conv-state YAML IO — default to the real file, missing = empty state.
  // Routed through conversations-state's OWN readState/writeState (was an inline
  // parse/serialize pair here): those are where the surface routing lives — a `room`'s
  // per-being `agents:` block is backed by config/rooms.yaml, every other surface by
  // config/conversations.yaml (operator 2026-08-26). This is the ONE pair every service
  // below is handed, so the decision is made once, here, and nowhere else.
  const _loadState = loadState ?? (() => readConvState(CONV_YAML_PATH));
  const _writeState = writeState ?? ((s) => writeConvState(CONV_YAML_PATH, s));

  // An entity's WHOLE config.yaml doc — the resolver picks the blocks apart, so this
  // reads the file ONCE for every concern that used to open it separately (heartbeats,
  // warm, transcription). Tolerant: absent / unreadable / malformed → {}.
  // The ROOM RUNG lives in config/rooms.yaml keyed by `<surface>/<slug>`, not in
  // the room's own folder (operator 2026-08-24). The resolver hands us the ns it
  // already computed; same one-read-per-entity contract as before.
  const readEntityConfig = async (_dir, ns) => {
    try { return (await readRoomConfig(ns)) ?? {}; } catch { return {}; }
  };

  // THE config resolver — ONE namespace, THREE rungs, nearest the room wins
  // (config/config.yaml < config/conversations.yaml < <entity>/config.yaml). It owns the
  // walk above and holds the resolved set in memory; warm (brainpool), transcription and
  // the heartbeat loader all read IT instead of each opening <entity>/config.yaml. Wired
  // here, before the loader, because the loader's collect() drives its scan.
  const configResolver = createConfigResolver({
    getConfig, loadRegistry: _loadState, listEntityDirs, readEntityConfig,
    // <entity>/heartbeats/*.yaml — a being's own beats, run boxed or not at all; <name>.<node>.yaml only on <node>
    // Synced in place, a plain <name>.yaml would run on every node: with sync on, the spine marks a being's plain beat with this node's name first.
    readEntityBeats: (dir, o) => {
      const cfgNow = getConfig();
      if (syncModeOf(cfgNow).on) markPlainBeats(join(dir, HEARTBEATS_DIR), cleanNodeName(cfgNow.node_name), knownNodeNames(cfgNow), o.onLog);
      return readHeartbeatFiles(dir, { ...o, own: ownNodeNamesOf(cfgNow), known: knownNodeNames(cfgNow) });
    },
    // An injected registry is not on disk, so its changes have no stat: walk every time.
    stamp: (loadState || writeState) ? null : () => configInputsStamp({ files: [CONV_YAML_PATH, roomsFilePath(), agentsFilePath()] }),
    egptHome: EGPT_HOME, io: { writeFile, mkdir },
    onLog: (m) => log.line?.(`[config] ${m}`),
  });


  // The ONE shared contact-resolver: every service that needs a chat's slug goes
  // through here, so the pushedName refresh + rename self-heal (move the slug dir
  // old→new + write renames.log) run for KNOWN chats too, not just new ones.
  const contacts = createContacts({ loadState: _loadState, writeState: _writeState, io, onLog: (m) => log.line?.(`[contacts] ${m}`),
    movesDir: FOLDER_MOVES_DIR, rekeyBeats: (from, to) => heartbeatLoader.rekey(from, to),
    // two chats found in one folder: once to admin_channel, like sync_refused
    onMixedFolder: ({ surface, slug, chatId, other }) => {
      const line = logMsg('folder_mixed', { folder: `${surface}/${slug}`, chat: chatId, other });
      if (line) Promise.resolve().then(() => noticeToChannel({ configKey: 'admin_channel', text: line, what: 'sync', tag: 'contacts' })).catch((e) => log.line?.(`[contacts] ${e?.message ?? e}`));
    },
    // a turn in flight or queued, or background work, keeps the folder: never evicted mid-turn
    warm: { keyOf: (being, ev) => brain.warmKey(being, ev), busy: (key) => pool.pending(key) > 0 || pool.background(key).length > 0, evict: (being, ev) => brain.evict(being, ev) },
    // a chatbox's unique_title (its config block): a chat_title another chat holds refuses a new chat instead of suffixing it
    uniqueTitleOf: (surface, chatId) => surface === 'http' && chatboxesOf(getConfig())[httpClientOf(chatId)]?.unique_title === true });

  // The ONE conversation-room resolver (bug fix 2026-07-23): contacts.resolve (the shared,
  // self-healing slug lookup) → the conversation's Room. BOTH the phase-4 relay's resolveMembers
  // (READ the roster) and the /members command family (WRITE the roster, via createCommands) go
  // through this SAME function, so a member added by /members lands in the EXACT
  // conversations/<surface>/<slug>/config.yaml the relay reads → an @<brain> on that conversation
  // fires the relay. One resolver = write-here and read-there can never diverge (was two: /members
  // wrote a NamedRoom, the relay read the ConversationRoom, so @chatgpt silently no-op'd).
  // An operator-named room resolves through this SAME function — surface `room`, chatId =
  // the name — and needs nothing added for it: fixedSlugFor makes a room's slug a pure
  // function of its name, so ensureContact derives it without a title (2026-08-09).
  const resolveConvRoom = async (surface, chatId) => {
    const slug = await contacts.resolve(surface, chatId);
    return slug ? Room.forChat(surface, slug) : null;
  };

  // THE roster resolver — the ONE reverse lookup over config/rooms.yaml (createMemberResolver,
  // above). TWO readers now, and deliberately the same instance of it: room-relay's fan-out asks
  // WHICH ROOMS this message tunnels into, and the identity scope below asks WHOSE INSTANCE this
  // conversation is. Both answers come off the same `roster.tunnelRooms`, so the tunnel and the
  // identity can never disagree about a membership — a group whose message re-enters room/acim is
  // by construction the same group whose turn runs on room/acim's thread (operator 2026-08-31).
  // Hoisted here, above the brainpool, only because the brainpool is constructed first; the relay
  // further down takes this same value instead of building a second one.
  const memberResolver = createMemberResolver({ resolveConvRoom, loadState: _loadState });

  // Voice/video transcription: the fallback CHAIN (remote node → local whisper-
  // server → cli), driven by config.transcription_service. One transcriber feeds
  // the bridge (voice notes) and the media service (a video's audio).
  const tx = createTranscription({ getConfig, resolveConfig: configResolver.configFor, onLog: (m) => log.line?.(`[transcribe] ${m}`) });
  const vx = createVoiceSynthesis({ getConfig, onLog: (m) => log.line?.(`[synthesize] ${m}`) });

  // Reap a stray resident whisper-server this node no longer runs (operator 2026-07-10):
  // when `local` was dropped from the active profile's fallback_order, the old chain's
  // whisper-server is orphaned — reap it (see shouldReapStrayWhisper). Real-node only
  // (ingest-gated) so tests never invoke the real killer; best-effort (reapPort never throws).
  //
  // GUARDED (dolly, 2026-09-16): only a stray no service owns — STRAY_WHISPER_REAP. This reap
  // targeted the WhisperServer service's process on every boot and logged `killed 1` while it
  // served on. What it leaves serving is still a loaded model on this node, so boot WATCHES the
  // port (adopt-only, never a spawn): a server that answers there reaches the resident registry
  // the transcription pipeline's cli rung asks before loading a second model.
  let whisperWatch = null;
  if (ingest) {
    tx.boot();   // an ECS whisper worker left awake gets its idle stop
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

  // WORKER ROLE: transcriptor (operator 2026-06-10, ported from v1 egpt-spine.mjs to v2 boot
  // 2026-07-10). A node whose config declares `transcriptor.enabled: true` (e.g. DOLLY, the GPU
  // box) serves the signed POST /v1/transcribe endpoint for the MAIN spine's voice notes, and —
  // when transcriptor.server (legacy: whatsapp.media.audio_transcribe.server) is enabled — runs a
  // resident whisper-server so it answers in ~encode+decode time. INGEST-GATED like the other
  // real-node side effects (whisper-reap, seedSkeletons): start() spawns/binds only on a real node
  // (tests pass ingest:false → never called → no real port). FIRE-AND-FORGET (not awaited): the
  // resident whisper-server's model-load readiness wait (up to 120s) must NOT stall the spine's
  // tick + alive heartbeat. Reconciles with the whisper-reap above: a transcriptor.enabled node
  // makes shouldReapStrayWhisper() false, so boot never reaps the very port the worker is about to
  // bind (whisper-server.mjs reaps its OWN orphan just-in-time before its spawn).
  const transcriptorWorker = createTranscriptorWorker({
    getConfig,
    startWhisperServer: startWhisperServerFn,
    startTranscriptorServer: startTranscriptorServerFn,
    stateDir: join(EGPT_HOME, 'state'),
    onLog: (m) => log.line?.(`[transcriptor] ${m}`),
  });
  if (ingest) transcriptorWorker.start();

  // WORKER ROLE: synthesizer (operator 2026-08-09) — the TTS counterpart to transcriptor
  // above. A node whose config declares `synthesizer.enabled: true` (e.g. DOLLY) serves the
  // signed POST /v1/synthesize endpoint for the main spine's voice replies: piper renders
  // the text, ffmpeg transcodes to Opus/ogg. INGEST-GATED and FIRE-AND-FORGET for the same
  // reasons as transcriptorWorker above.
  const synthesizerWorker = createSynthesizerWorker({
    getConfig,
    startSynthesizerServer: startSynthesizerServerFn,
    onLog: (m) => log.line?.(`[synthesizer] ${m}`),
  });
  if (ingest) synthesizerWorker.start();

  // THE NODE'S WAKE SET (operator 2026-10-22/23: no default being) — every agent's tokens through
  // the ONE rule (router.mjs wakeTokens / voiceWakeTokens / fallbackWake), handed to the limbs. It
  // feeds only the limbs' own mention flag (atE: stats + the incoming log line) and the picker
  // guard (an @handle stays an address, never a member mention). WHO takes a line is the router's.
  // The map KEY is not a token when handles are declared (operator 2026-07-26, wakeTokens' header).
  const wakeWords = [];
  const voiceWakeWords = [];   // the spoken aliases (voice_handles), matched at the START of a transcript
  // THE BARE-REPLY GATE'S LIST (operator 2026-10-23: the readback stays): a reply that is ONLY a
  // LOCAL being's name — wake, fallback or voice token — to a voice note reads it back (👂) and
  // wakes nobody (src/bridges/beeper.mjs). Anything more is a normal wake.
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
  // Filled IN PLACE, and refilled on a config swap: both limbs hold these arrays.
  const fillWakeWords = () => {
    const s = wakeSetsOf(agents());
    wakeWords.splice(0, Infinity, ...s.wakeWords);
    voiceWakeWords.splice(0, Infinity, ...s.voiceWakeWords);
    replyWakeWords.splice(0, Infinity, ...s.replyWakeWords);
  };
  fillWakeWords();
  // ONE CHAT's sets, where its conversations.yaml entry overrides a being's handles (router.mjs
  // agentsInChat); null = no override there, the node's sets above apply.
  const wakeWordsIn = async (network, chatId) => {
    const base = agents();
    const here = agentsInChat(base, await _loadState(), surfaceOf(network), chatId);
    return here === base ? null : wakeSetsOf(here);
  };
  // THE BARE-HANDLE SWITCH (operator 2026-07-27: "this addressing without the '@' must be an
  // option, easy to turn on/off globally") — dispatch.address_without_at, DEFAULT true, so a node
  // that configures nothing keeps the live behaviour. Read ONCE here and handed by the SAME route
  // the wake list travels, to all THREE call sites of the ONE matcher: the beeper limb and the
  // shell limb (which pass it to mentionStatus beside `wakeWords`, below) and the router (which
  // passes it to `addressed` beside the agents registry). One value, one rung — the limbs
  // and the agent registry can never disagree about whether `d hola` is an address.
  const addressWithoutAt = cfg.dispatch?.address_without_at !== false;
  // 👂 ECHO AGE BOUND (operator 2026-07-09, Zurikar incident; renamed from transcribe_ack_max_age_ms):
  // never echo a note whose OWN timestamp is older than this — a Beeper resync's ancient backlog
  // notes are still transcribed + logged, just never echoed into the live chat. Default 1h.
  const echoMaxAgeMs = Number.isFinite(cfg.echo_max_age_ms) ? cfg.echo_max_age_ms : 3_600_000;
  // peer_nodes (operator 2026-07-09): node identities sharing THIS Beeper account (incl self).
  // Still carried for the boot return; the 👂 echo priority reads echo_priority (below), falling
  // back to peer_nodes.
  const peerNodes = Array.isArray(cfg.peer_nodes) ? cfg.peer_nodes : [];

  // 👂 ECHO — REAL HRW ON A NODE-STABLE AUDIO HASH + ORDERED FAILOVER (operator 2026-07-24; revives
  // HRW over the static-priority stopgap; plans/2607101713-HRW-ECHO-PLAN.md). NOT dedup. Two co-account
  // spines (REVE `kg`, DOLLY `do`) both see each voice note; without a pick BOTH would post its 👂 →
  // double. HRW picks the poster PER NOTE by rendezvous-hashing the co-account peer set for the note's
  // key. The key is the sha256 of the DOWNLOADED AUDIO BYTES (computed in the bridge, passed to
  // echoPlan) — byte-identical on both nodes, so both compute the SAME ordering and AGREE on the
  // winner. This is why the revival is safe where the deleted HRW was not: the old one hashed the
  // note's Beeper message id, which is NODE-LOCAL, so the nodes diverged (~1/4 double-👂). rank 1 posts
  // now; a lower rank promotes only if the higher ranks are OFFLINE/silent (the bridge posts at rank 1,
  // ARMS a promotion at (rank-1)*echoTimeoutMs for rank>1, and stands down when it OBSERVES the note's
  // 👂 from a higher rank — echo-priority.mjs + incoming-media.mjs). HARD OPT-OUT preserved: echo:false
  // → { rank: 0 }, which the bridge treats as never post / never promote — the note is still
  // transcribed + logged.
  // (`node_name` is bound + asserted non-empty at the fatal check above — it is the structural
  // node signature now, so it can no longer be null here.)
  // WINNER-SELECTION config, relocated under transcription_service.echo (operator 2026-07-24):
  //   echo: { method: hrw, participants, peer_priority: [do, kg], timeout_ms: 20000 }
  // BACK-COMPAT read-fallbacks keep a not-yet-migrated live config booting through the deploy→migrate
  // window: the HRW candidate set (also the hash-collision tiebreak order) is echoCfg.peer_priority,
  // else the legacy top-level echo_priority, else peer_nodes, else [self] (a solo node is always
  // rank 1); all lowercased so config casing never splits the order.
  const echoCfg = cfg.transcription_service?.echo ?? {};
  const echoPeers = echoPeersOf(cfg, node_name);
  // `method`/`participants` are descriptive for now (no behavior branches on them): assert the method,
  // if present, is the one we implement, else warn — never hard-fail, so a config naming a future
  // method still boots on HRW.
  if (echoCfg.method != null && String(echoCfg.method).toLowerCase() !== 'hrw') {
    log.line?.(`[echo] transcription_service.echo.method "${echoCfg.method}" not recognized — using hrw`);
  }
  // Per-rank promotion step (operator 2026-07-11). GENEROUS default (20s) ON PURPOSE: a waiter can't
  // tell "rank-1 DOWN" from "rank-1 SLOW", so too-short pre-empts a merely-slow winner → DOUBLE 👂
  // (the one real hazard); too-long = slow failover. Tunable via transcription_service.echo.timeout_ms
  // (back-compat: the legacy top-level echo_timeout_ms).
  const echoTimeoutMs = Number.isFinite(echoCfg.timeout_ms) ? echoCfg.timeout_ms
    : Number.isFinite(cfg.echo_timeout_ms) ? cfg.echo_timeout_ms : 20_000;
  // 👂 COVERAGE THRESHOLD (operator 2026-07-12): word-token overlap fraction above which a reply to a
  // note counts as already-covering it, so this node stands down instead of double-echoing (the bridge's
  // noteCovered query; replaced the observed-set + arrival-lag scaffold). Default 0.6.
  const coverageThreshold = Number.isFinite(cfg.echo_coverage_similarity) ? cfg.echo_coverage_similarity : 0.6;
  // (A node that echoes is in its own candidate set — assertConfig.)
  // Per-note HRW plan: rendezvous-hash the peer set for the note's key (the audio-hash the bridge feeds)
  // and read off this node's rank. echo:false is the hard opt-out (rank 0, never post/promote).
  const echoPlan = cfg.echo === false
    ? () => ({ rank: 0, winner: false })
    : (noteKey) => { const rank = echoRank(node_name, echoPeers, noteKey); return { rank, winner: rank === 1 }; };

  // Per-surface config resolver (operator 2026-07-09): the NEW shape wraps the per-surface
  // blocks under `networks:` and lists command channels as `admin_chat_ids` (2026-11-03; before
  // that `chat_ids`); the OLD shape has top-level whatsapp:/telegram:/signal: blocks with a
  // singular `chat_id`. ONE resolver reads them all (router.mjs adminChatIdsOf), PREFERS
  // `networks:`, and always yields an `admin_chat_ids` LIST so every reader below is shape-agnostic.
  const surfaceCfg = (surface) => {
    const raw = (cfg.networks?.[surface] && typeof cfg.networks[surface] === 'object') ? cfg.networks[surface]
              : (cfg[surface] && typeof cfg[surface] === 'object') ? cfg[surface]
              : {};
    const admin_chat_ids = adminChatIdsOf(cfg, surface);
    const allowed_users = ownersOf(cfg, surface);   // networks.<surface> joined with conversation_defaults
    return { ...raw, admin_chat_ids, allowed_users };
  };
  // === THE SELF CHAT — ONE definition, three readers ===================================
  // The operator's own command channel: networks.whatsapp.admin_chat_ids[0] (the live config
  // annotates that entry "Self-DM = operator command channel"). It was already THE Self
  // notion in two places — announceAndExit's restart-announce target and the mesh's
  // fallback transport — spelled out inline in both. The KILL SWITCH now needs the same
  // answer (below), so it is named ONCE here rather than copied a third time: three
  // copies of "which chat is Self" is three chances to drift.
  const selfChatId = () => surfaceCfg('whatsapp').admin_chat_ids[0] ?? null;
  // WHERE THE LIFECYCLE LINES LAND (↻ going down, ✅ back up / started; operator 2026-11-03 — nu has
  // no whatsapp admin chat, its command channel is a Telegram topic): the first admin chat of
  // whatsapp (= Self), else of telegram, else of any other surface. Only the announce widens: every
  // other reader of Self (the safe word, the ear's claim, alerts, the outbox, the mesh) keeps selfChatId.
  // A tg: id is the Telegram limb's: sayOnce reaches it through makeLimbAwareBridge, as a command reply does.
  const announceChatId = () => {
    for (const s of new Set(['whatsapp', 'telegram', ...Object.keys(cfg.networks ?? {})])) {
      const id = surfaceCfg(s).admin_chat_ids[0];
      if (id != null) return id;
    }
    return null;
  };
  // Is THIS message in Self? The ONLY place the "stop" safe word is honoured since
  // 2026-07-26 ("is must be a single word message in Self"). Two conditions:
  //   - the SURFACE is whatsapp — the surface Self is defined on. Ids are per-surface
  //     namespaces, and without this a SHELL frame (which sets its own chatId, and is
  //     hardcoded authorized:true) could name the Self room and pull the switch.
  //   - the CHAT ID matches, compared in SHORT space (shortChatId is a no-op on an id
  //     that is already short) so a full-form config entry matches the short id the
  //     bridge delivers — the same normalization isAllowedUser and commands.mjs use.
  // No Self chat configured → false: the chat safe word is simply unavailable, and
  // `touch EGPT_HOME/STOP` (or setup/stop-egpt.cmd) is the way out. Fail-closed is the
  // right direction for a word that takes the service down.
  const isSelfChat = (ev) => {
    const self = selfChatId();
    if (!self || ev?.surface !== 'whatsapp') return false;
    return shortChatId(ev?.chatId) === shortChatId(self);
  };
  // Beeper token resolution — GENERALIZED (operator 2026-08-30) from the old single-connection
  // lookup (operator 2026-07-09, `beeper[beeper.use].token`) into a per-CONNECTION-NAME one, so
  // more than one Beeper account can be wired into this node — outboundOf (above) picks the name
  // per agent for OUTPUT and inboundConnections (below) picks the node's EARS; `name` may be null
  // (no beeper: block / no per-agent field / no `use`), which falls straight through to
  // back-compat. BYTE-IDENTICAL to the old resolution when called as tokenFor(cfg.beeper?.use ??
  // null).
  // A connection's ENDPOINT — its token, WHERE that Beeper Desktop is, and WHO wakes on it.
  // GENERALIZED from the token-only lookup (operator 2026-09-02) because a node now hosts TWO
  // Beeper Desktops at once: the agent's, in Session 0 under its own Windows account, and the
  // operator's, in Session 1. Beeper takes the NEXT free port when one is held, so the second
  // Desktop answers on 23374 while the first has 23373 — measured, not assumed. A connection
  // carrying only a token can therefore address exactly ONE of them. `base_url` names the
  // Desktop; `ws_url` is DERIVED from it unless given outright, so the operator sets one field.
  //
  // `owner_node` is the WAKE half of the same split, and it exists because the presence test
  // stops working: `fallback_handle`'s `unless_present` asks whether the account is IN the chat,
  // which distinguished the nodes only while ONE of them held that account. With the same
  // account live in Session 0 on BOTH nodes it is true for both, and both answer — the exact
  // double-answer the account split was built to end. A connection names its owner; every other
  // node still SENDS on it and never WAKES on it. ABSENT ⇒ every node wakes, today's behaviour,
  // so a node that declares no owner anywhere is byte-identical to before.
  const wsFromBase = (base) => {
    if (!base) return undefined;
    // Same host/port, ws(s) scheme, the bridge's own /v1/ws path — the one place that mapping
    // is written, so base_url alone is a complete answer. Unparseable ⇒ undefined, which falls
    // through to startBeeperBridge's default rather than inventing a wrong URL.
    try { const u = new URL(base); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; u.pathname = '/v1/ws'; u.search = ''; u.hash = ''; return u.toString(); }
    catch { return undefined; }
  };
  // ── THE PORT IS NOT AN IDENTITY (operator 2026-09-07, after a 90-minute deaf window) ──────
  // Beeper Desktop's local API binds the FIRST FREE PORT starting at 23373, so which install
  // holds which port follows START ORDER, not identity. On a machine running several installs
  // (three Session 0 services plus the Session 1 GUI here) the numbering RESHUFFLES whenever
  // they come back in a different order — measured three times in one evening, with 23373
  // moving from one install to another inside the hour. A pinned base_url is therefore a guess
  // with a shelf life: on 2026-09-06 it named the wrong install, every request 401'd, the bridge
  // redialled every 60s, and this node was DEAF FOR ~90 MINUTES with nothing in the log naming
  // the cause — a 401 is indistinguishable from "you are talking to the wrong install".
  //
  // A TOKEN, THOUGH, BELONGS TO AN INSTALL, not to an account: only the install a token was
  // minted on answers 200, and every other install answers 401. So the token already IS the
  // address, and the port can simply be LOOKED UP — probe the range with the token and the 401s
  // do the work. That is what makes ACCOUNT + TOKEN a complete connection, with no port in the
  // config at all:
  //
  //   main:
  //     account: you@example.com
  //     token: bdapi_…
  //
  // `base_url` stays an OPTIONAL OVERRIDE for a Desktop on a non-default host or port, and
  // setting it SKIPS discovery entirely — a connection that pins one behaves exactly as before.
  //
  // DEPRECATED, still read: `endpoints:` — several (base_url, token) candidates for ONE
  // connection, tried IN ORDER, first 200 wins (operator 2026-09-03, for the Session 0 Desktop
  // that FLIPS IDENTITY at logon). Discovery answers that case without a port list at all, and
  // both live profiles' lists repeat ONE token across four ports, so each collapses to plain
  // account+token — but they still carry `endpoints:` today, so this branch stays until they
  // are migrated. `owner_node` is NOT per-candidate: a connection has ONE owner regardless of
  // which install answers, so it sits on the connection beside `account`.
  const candidatesOf = (acct) => (Array.isArray(acct?.endpoints) && acct.endpoints.length ? acct.endpoints : null);
  const connectionBlock = (name) => {
    const b = beeperBlock;
    return name && b && typeof b === 'object' && b[name] && typeof b[name] === 'object' ? b[name] : null;
  };
  // One candidate (or the connection block itself, which is the SAME shape minus `endpoints`)
  // read as an endpoint. `owner_node` and `networks` are taken from the CONNECTION, never from the candidate.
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
  // Filled by the resolution pass immediately below, BEFORE anything asks for an endpoint. It
  // stays EMPTY on every node that declares no `endpoints:`, which is every node today — so
  // endpointFor remains the pure, synchronous, network-free lookup it has always been and every
  // consumer downstream (endpointKey, wakesOn, bridgeForEndpoint, rawBridgeOf, the shell-aware
  // map) keeps calling it unchanged. That is also why this is a resolve-once cache rather than an
  // async endpointFor: those consumers are synchronous per-being lookups on the hot path.
  const resolvedByConnection = new Map();
  const endpointFor = (name) => {
    if (resolvedByConnection.has(name)) return resolvedByConnection.get(name);
    const acct = connectionBlock(name);
    // Candidates not yet resolved (or none declared) ⇒ the FIRST candidate, so this is never
    // endpoint-less and a plain base_url/token connection is byte-identical to before.
    return endpointOf(candidatesOf(acct)?.[0] ?? acct, acct);
  };
  // The token ALONE, for callers that only need the identity and not the address.
  const tokenFor = (name) => endpointFor(name).token;

  // ── THE EAR, PER NODE (operator 2026-09-10) ───────────────────────────────────────────────
  // *"do not use `use:`, instead `primary` is the one to 'use' and `secondary` is the one to use
  // as output"*. INGEST and OUTPUT are two different answers, and until now ONE binding gave
  // both: boot dialled a bridge per connection an agent SPEAKS on, and router.mjs's connection
  // gate compared an arrival against that same speaking binding. So the moment the default output
  // became `secondary` (60ff004 — the connection names carry the meaning), this node stopped
  // dialling `primary` at all and went DEAF on the operator's own account, the Self-DM command
  // channel included. The live config has been carrying a hand-added `use: primary`, marked
  // TEMPORARY, for no reason other than to hold that ear open.
  //
  // TWO MEASURED FACTS this rule is shaped around, both on the operator's own machine:
  //   · `primary` and `primary_gui` are the SAME ACCOUNT (anaprueba42) on two different Beeper
  //     installs, so they carry two DIFFERENT tokens and nothing downstream collapses them.
  //     Dialling both as ears would ingest every message on that account TWICE.
  //   · `~/.egpt`'s `secondary` token is BYTE-IDENTICAL to `~/.egpt-secondary`'s `main` token — one
  //     install, held by two nodes. If kg both heard and spoke there, kg and kg2 would both wake
  //     on it and double-answer wherever An's number is absent.
  //
  // PRECEDENCE, highest first. This is a NODE-level answer and no agent can move it (an agent's
  // `use:` is its MOUTH, above) — which is exactly what makes the two directions independent.
  //
  //   (1) every connection whose `owner_node` names THIS node — the EXPLICIT claim, made with
  //       the key that already asks this question ("which node WAKES on this connection"; every
  //       other node still SENDS on it). SEVERAL may be claimed: that is how a node deliberately
  //       holds two ears, and holding two has to be SAID rather than inferred, because the cost
  //       of inferring it wrongly is one typed line answered twice from two visible numbers.
  //   (2) `primary` — the operator's rule, and the reason this split exists at all.
  //   (3) the ONE connection, if exactly one is declared, whatever it is named. INTENT.md's
  //       baseline: a fresh clone on one account needs no naming convention and no selector.
  //   (4) the node's DEFAULT OUTPUT connection — BACK-COMPAT, and the old coupling in its last
  //       honest form: before this split the ear always followed the mouth, so where the names
  //       give no answer it still does and a node that worked yesterday works today. This is the
  //       branch that carries `beeper: { use: main, main: …, alt: … }`.
  //   (5) nothing — said OUT LOUD below, because a node that hears nothing looks exactly like a
  //       quiet day from the outside.
  //
  // EXCLUDED FROM EVERY BRANCH:
  //   · `primary_gui`, BY NAME. It is the operator's own Beeper WINDOW — a second install of an
  //     account another connection already is. A node ingesting through the operator's GUI is
  //     never what was meant, and a config that does want that install as the ear can call it
  //     `primary`. The general form of this rule is the account/token dedup below; the name rule
  //     exists because the two installs carry different TOKENS, so the dedup alone cannot see
  //     that they are one account when `account:` is absent.
  //   · a connection whose `owner_node` names ANOTHER node. Already true at bridge construction
  //     (wakesOn, below, wraps such a bridge outbound-only); applied HERE too so the ear list
  //     never claims something the bridge will refuse to listen on, and so "this node has no ear"
  //     is computable before a single bridge exists.
  //   · a connection whose ACCOUNT, or whose TOKEN, already belongs to a claimed ear.
  //     Declaration order decides, matching the bridge map's own first-name-wins collapse.
  const INGEST_NEVER_BY_NAME = new Set(['primary_gui']);
  const isOwnNode = (owner) => !owner || ownNodeNamesOf(cfg).has(String(owner).trim().toLowerCase());
  // The Beeper ACCOUNT a connection declares, normalized — the one fact that says two connection
  // names are two installs of ONE account (the same rooms, under the same ids). Declared here
  // beside the ear rules because the per-chat ear below is its first reader; outboundConnectionFor
  // reads the SAME helper further down for the mirror-image question ("can the mouth reach this
  // chat"), rather than keeping a second copy of what an account is.
  const accountOf = (name) => String(connectionBlock(name)?.account ?? '').trim().toLowerCase();
  const inboundConnections = (() => {
    // No `beeper:` connections at all ⇒ the ONE unnamed legacy bridge (beeper_token /
    // BEEPER_ACCESS_TOKEN) is the ear, exactly as it always was. `null` is the same name every
    // other resolver in this file already uses for it, so nothing downstream learns a special case.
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
        // Never silent: a config that put this connection in the pool asked for something it is
        // not going to get, and the remedy is one word.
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
  // HALF-ALIVE IS WORSE THAN DOWN (INTENT.md). A node with no ear hears NOTHING and looks from
  // the outside exactly like a node nobody happened to address. It BOOTS anyway — for the same
  // reason the dead-endpoint fallback below does: refusing to start would take the node down over
  // a config the operator can fix while it is running — but it says so, once, naming what it
  // looked for and the two ways to answer it.
  if (declaredConnections.length && !inboundConnections.length) {
    log.line?.(`[bridge] beeper: declares ${declaredConnections.map((n) => `'${n}'`).join(', ')} but this node resolves no INGEST connection — nothing survives the ear rules (owner_node naming this node, then 'primary', then a lone connection, then the default output connection). THIS NODE HEARS NOTHING: every bridge it opens is outbound-only. Name one connection 'primary', or put owner_node: ${node_name || '<this node>'} on the one this node should wake on.`);
  }
  // ── …AND THE SAME QUESTION, ASKED PER CHAT (operator 2026-09-13) ─────────────────────────────
  // *"secondary only hears if primary is not present."* The rule above resolves the ear ONCE, at
  // boot, for the whole node — and that is the wrong granularity for the sentence. WHICH ACCOUNT
  // IS THE EAR IS A PER-CHAT FACT. In a chat the ear's account is a member of, the ear's own
  // arrival is the one that dispatches and every other connection must stay silent. In a chat the
  // ear is NOT in — someone DMs the second account directly — there is no other arrival anywhere,
  // and a connection that cannot wake there simply LOSES the message. That was live: the bridge
  // received the DM, transcribed the voice note, and the outbound-only wrapper dropped it.
  //
  // EXACTLY ONE CONNECTION WAKES PER CHAT, which is why nothing deduplicates and nothing may: the
  // two ears are made MUTUALLY EXCLUSIVE (theEarIsAbsentFrom, below, at the ONE place ear-ness is
  // decided), so the same human message is never dispatched twice and there is nothing to compare.
  //
  // THESE ARE THE CONNECTIONS ALLOWED TO ASK IT. Everything else this node holds stays
  // outbound-only, exactly as before:
  //   · NO EAR AT ALL ⇒ nobody is conditional. "THIS NODE HEARS NOTHING" (the line above) stays
  //     literally true; a node must not acquire an ear by having none.
  //   · a connection whose `owner_node` names ANOTHER node — that node IS its ear, and ITS arrival
  //     is the one that dispatches. The same exclusion wakesOn already makes at the bridge.
  //   · `primary_gui` BY NAME (INGEST_NEVER_BY_NAME, above) and, generally, ANY connection
  //     declaring an ACCOUNT an ear already holds. A second install of one account sees the SAME
  //     rooms under the SAME ids, so an arrival there is the ear's own arrival a second time — and
  //     the membership question cannot see that: an account's own entry in its own roster carries
  //     no phone number (measured — beeper.crossAccountChatKey), so asking "is the ear in this
  //     chat" of that install's own copy answers a definite NO and would wake on EVERY message.
  //     The token needs no test of its own — one token is one endpoint is one bridge, and that
  //     bridge already IS the ear's. Two installs of one account with no `account:` declared stay
  //     invisible here, the same limit the account/token dedup above documents and the whole
  //     reason the name rule exists.
  const perChatEars = new Set(!inboundConnections.length ? [] : declaredConnections.filter((n) => (
    !inboundConnections.includes(n)
    && !INGEST_NEVER_BY_NAME.has(n)
    && isOwnNode(connectionBlock(n)?.owner_node)
    && !(accountOf(n) && inboundConnections.some((ear) => accountOf(ear) === accountOf(n)))
  )));
  // `beeper.use` IS NOW A THIRD OF WHAT IT WAS. (2026-09-10) it stopped deciding the ear, which is
  // resolved above and which no `use:` — node-level or per-agent — can move. (2026-09-11) it
  // stopped deciding where an outbound actually goes: it names this node's DEFAULT MOUTH, and the
  // mouth speaks only where it can REACH the chat (outboundConnectionFor, below); a chat on
  // another Beeper account is answered on the connection that holds it, node-level announces
  // included. What is left is an OPTIONAL override of the name-derived default, and it stays
  // supported precisely as an override (~/.egpt-secondary carries `use: primary`).
  //
  // Said out loud ONLY when it is actually overriding the name-derived answer, because that is the
  // only case where removing the key would change anything at all — and the line has to be honest
  // about how little that now is, or an operator reads it as "removing this moves my traffic to a
  // Desktop that has never seen these chats", which was true yesterday and is not true today.
  // Silent on a lone-connection node, which resolves to the same answer with the key or without it.
  if (beeperBlock?.use != null && nameDerivedConnection && nameDerivedConnection !== beeperBlock.use) {
    log.line?.(`[bridge] beeper.use names '${beeperBlock.use}' — it selects this node's DEFAULT MOUTH and nothing else: ingest (${inboundConnections.map((n) => `'${n}'`).join(', ') || 'NOTHING'}) is decided without it, and so is any chat that mouth cannot reach. Remove it and the default mouth becomes '${nameDerivedConnection}', this node hears on exactly the same connection it hears on now, and every chat only ${inboundConnections.map((n) => `'${n}'`).join(' / ') || 'the ear'} can reach — the Self-DM included — is still answered there.`);
  }
  // The per-agent half of the ear, and the ONLY thing the router's connection gate asks. An agent
  // does not CHOOSE its ear — the node does — but on a node holding SEVERAL ears the gate still
  // has to decide which arrival wakes it, or one line typed into a chat both accounts are in
  // wakes it twice, from two visibly different numbers (the live bug tests/multi-connection-wake
  // exists for). The rule is the OLD coupling, kept precisely where it is still the only answer
  // available: if the agent's MOUTH is itself one of this node's ears, that is its ear; otherwise
  // the node's first ear. On a one-ear node — every node the operator runs — it is that one ear
  // for everybody, and the gate is inert anyway (the fan-out stamps no connection).
  //
  // …AND ITS PER-CHAT HALF (2026-09-13). `arrivedOn` is the connection the message actually came
  // in on. A PER-CHAT ear (perChatEars, above) only ever delivers a message the node's ear is
  // ABSENT from — the bridge gate drops everything else before the spine sees it — so that
  // arrival is the ONLY one this node will ever get for that message. There is no second arrival
  // to arbitrate against, and answering anything else here would withhold the only wake there is.
  // Absent (every caller with no arrival in hand) ⇒ the node-level answer, unchanged.
  const inboundOf = (being, arrivedOn = null) => {
    if (arrivedOn && perChatEars.has(arrivedOn)) return arrivedOn;
    const mouth = outboundOf(being);
    return inboundConnections.includes(mouth) ? mouth : (inboundConnections[0] ?? null);
  };

  // THE RANGE. 23373 is Beeper's documented base and it walks UP to the first free port, so the
  // highest an install can be pushed to is that base plus however many listeners already squat
  // the range — six on this machine (four Beeper installs, plus the egpt shell/console on 23375
  // and 23377, which answer HTTP 426 and are simply not a match). Ten leaves that much headroom
  // again and costs nothing to widen: the scan is CONCURRENT, so the whole range is ONE timeout,
  // and a full sweep of these ten measured 48ms live (three 401s, two 426s, five ECONNREFUSED —
  // a loopback refusal comes back in ~10ms).
  const DISCOVERY_PORTS = Array.from({ length: 10 }, (_, i) => 23373 + i);
  // ~15x the slowest answer measured (46ms), so a Desktop under load still answers in time, and
  // it bounds the WHOLE scan rather than each port, because they run together. Boot never
  // stalls: a black-holed port costs 750ms once, not 750ms per port.
  const DISCOVERY_TIMEOUT_MS = 750;

  // WHERE IS THE INSTALL THIS TOKEN WAS MINTED ON? Every port at once, then the LOWEST that
  // answered 200 — deterministic, where "whichever replied first" would not be. 401, HTTP 426
  // and ECONNREFUSED are all the same answer here (not a match), which is why a non-Beeper
  // listener inside the range is not an error. Returns a base_url or null; it never throws, and
  // it never logs a token VALUE — length only, because a token in a log is a token in a paste.
  // AN INSTALL THAT STAYS GONE IS SAID, not discovered as silence (a stopped Beeper service, or one
  // that can no longer log on after a password change): ONE line to log_to_group once a connection
  // has answered on no port for INSTALL_GONE_MS, and one when it answers again.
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
  const discoverBaseUrl = async (name, token) => {
    const urls = DISCOVERY_PORTS.map((p) => `http://127.0.0.1:${p}`);
    const results = await Promise.all(urls.map(async (url) => {
      try { return { url, r: await probeEndpointFn(url, token, { timeoutMs: DISCOVERY_TIMEOUT_MS }) }; }
      catch (e) { return { url, r: { ok: false, status: 0, error: e?.message ?? String(e) } }; }
    }));
    const hits = results.filter(({ r }) => r?.ok);   // Promise.all preserves ORDER ⇒ hits[0] is the lowest port
    noteInstall(name, hits[0]?.url ?? null);
    if (!hits.length) {
      log.line?.(`[bridge] connection '${name}': NO install on 127.0.0.1:${DISCOVERY_PORTS[0]}-${DISCOVERY_PORTS[DISCOVERY_PORTS.length - 1]} answers this connection's token (${String(token).length} chars) — the install it was minted on is not running, or the token was revoked. Falling back to the bridge default; every reconnect asks again.`);
      return null;
    }
    // Cannot happen while a token belongs to exactly ONE install — so if it does, the assumption
    // this whole mechanism rests on is wrong and the operator has to SEE that, not catch an
    // exception. Take the lowest and say out loud that it happened.
    if (hits.length > 1) log.line?.(`[bridge] connection '${name}': ${hits.length} installs answered 200 to the SAME token (${hits.map((h) => h.url).join(', ')}) — a token is supposed to belong to exactly one install; taking the lowest port`);
    log.line?.(`[bridge] connection '${name}' → ${hits[0].url} — 200, this install answers to this connection's token`);
    return hits[0].url;
  };

  // NOTHING RESOLVED, SAID OUT LOUD. A `beeper:` block that declares connections but selects none
  // of them leaves this node on the legacy beeper_token / BEEPER_ACCESS_TOKEN path — which the
  // live profiles do not set, so the bridge comes up INERT: it hears nothing, says nothing, and
  // the only word about it is the limb's own "NO TOKEN" line, which names env vars rather than the
  // config that actually decided it. Half-alive is worse than down (INTENT.md), so the reason is
  // named here, once, before the first bridge is built. It BOOTS anyway, for the same reason the
  // dead-endpoint fallback below does: refusing to start would take the node down over a config
  // the operator can fix while it is running.
  if ((declaredConnections.length || beeperBlock?.use != null) && !connectionBlock(defaultConnection)) {
    log.line?.(beeperBlock?.use != null
      ? `[bridge] beeper.use names '${beeperBlock.use}' but there is no '${beeperBlock.use}:' block under beeper: — NO connection resolved, so this node has no outbound of its own; falling back to beeper_token / BEEPER_ACCESS_TOKEN, and the bridge is inert if neither is set`
      : `[bridge] beeper: declares ${declaredConnections.map((n) => `'${n}'`).join(', ')} but none is named 'secondary' or 'primary' and no 'use:' picks one — NO connection resolved, so this node has no outbound of its own; falling back to beeper_token / BEEPER_ACCESS_TOKEN, and the bridge is inert if neither is set`);
  }

  // THE OBSERVATION. Runs ONCE per connection an agent actually rides, here, before any endpoint
  // is asked for.
  //
  // 401 IS A POSITIVE RESULT, not an error: a token belongs to one install, so a 401 PROVES a
  // different install is serving that port — exactly the reading src/tools/beeper-whoami.mjs was
  // written for. The winning port is logged because that line is the operator's proof of which
  // install this node is bound to; without it he has to run a tool to find out.
  //
  // NOTHING alive ⇒ the endpoint we already had, loudly. Booting against a dead endpoint is
  // already what a misconfigured node does; refusing to boot would take the whole node down
  // because Beeper was merely slow to start.
  // EARS FIRST, then every connection an agent SPEAKS on — the same union the bridge loop below
  // dials, so every endpoint this node will hold is probed exactly once and none is probed that
  // it will not hold. Before the ingest/output split this was the speaking set alone, which is
  // why a `primary` nobody spoke on was never even looked for.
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
    // DISCOVERY, for the shape the skeleton ships. Only a NAMED connection block discovers: the
    // legacy top-level beeper_token / BEEPER_ACCESS_TOKEN fallback has always meant "the bridge
    // default" and keeps meaning exactly that.
    if (!acct) continue;
    const ep = endpointOf(acct, acct);
    if (ep.baseUrl || !ep.token) continue;   // pinned ⇒ no discovery, byte-identical to before; tokenless ⇒ nothing to ask with
    // THE SAME LOOKUP, HANDED TO THE BRIDGE. The install can move while this node is running —
    // that IS the failure — and the moment it moves is the moment the socket drops, so the
    // bridge's existing redial (src/bridges/beeper.mjs, the WS 'close' handler backing off
    // 3s→60s) asks this again before it dials. No second reconnect path, and a pinned connection
    // hands over no rediscover at all, so its redial is unchanged.
    const rediscover = async () => {
      const url = await discoverBaseUrl(name, ep.token);
      return url ? { baseUrl: url, wsUrl: ep.wsUrl ?? wsFromBase(url) } : null;
    };
    const found = await discoverBaseUrl(name, ep.token);
    resolvedByConnection.set(name, { ...ep, ...(found ? { baseUrl: found, wsUrl: ep.wsUrl ?? wsFromBase(found) } : {}), rediscover });
  }

  // (The old pre-👂 OPEN vs observe-cancel warning was removed 2026-07-12: co-account de-dup is now the
  // on-demand coverage query (src/bridges/beeper.mjs noteCovered), which matches on normalized WORD TOKENS
  // — position- and marker-independent — so a bridge_signature_open / transcription_open that lifts the 👂
  // off the leading edge no longer breaks dedup. The opens are safe on a multi-peer node.)

  // --- ports ---
  // THE LOOP GUARD's SEND rules (config loop_guard.outbound; operator 2026-07-26): "a major loop
  // that counts how many messages in a time window has been sent out to any limb ..." / "under no
  // reason must the bridge exceed a normal sending rate". ONE ceiling for the whole node,
  // built HERE — before any port exists — because every limb is wrapped by it below, so the
  // budget is node-wide and no limb has its own. See src/loop-guard.mjs for the two counters
  // (messages vs edits) and what counts as each. Config-controlled so the operator can
  // loosen it without a deploy.
  //
  // OVER THE CEILING ⇒ THE NODE STOPS (operator 2026-07-26: "by throttle i did actually mean
  // stop. there is probably a bug if there is flooding"), through the SAME stopSwitch the
  // STOP safe word pulls — the STOP file explains itself with the guard's reason, the daemon
  // does not respawn, and only a human restart clears it. Never a second halt mechanism.
  // The trip is fire-and-forget from the send path: pull() is already once-only (`stopping`)
  // and never throws, and a send must not wait on the stop it just caused.
  // 18/10000ms, not 20/5000ms (operator 2026-07-26): a mesh reply-mirror over-bills as a
  // message, and the fix is headroom, not a classification branch — see src/loop-guard.mjs for the
  // full reasoning (it is a LOWER sustained rate, not a loosening).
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
  // THE EAR PROBE (operator 2026-07-07, redesigned 2026-07-26; ROADMAP §3) — the DEAF-BRIDGE
  // detector. It injects a message with TELEGRAM'S OWN API (out of band, sharing no machinery
  // with Beeper) and requires it to come back through the Beeper WS; it does not arrive → drop
  // the socket and let the existing reconnect dial a fresh session. FAIL CLOSED: no bot token
  // or no chat id → the probe is simply OFF, never a boot error and never a fallback to some
  // other transport. Cadence/timeout are parsed HERE with the SAME parseFrequency the heartbeats
  // use ("30m" / "45s" / a number of ms), so the limb takes plain ms like every other time
  // option it has. Full rationale + the noise/latency tradeoff: CONFIG_SCHEMA.ear_probe.
  const earRaw = cfg.ear_probe;
  const earCfg = (earRaw && typeof earRaw === 'object') ? earRaw : {};
  const earOff = earRaw === false || earCfg.every === false || earCfg.every === 0;
  const earTg = (earCfg.telegram && typeof earCfg.telegram === 'object') ? earCfg.telegram : {};

  // TRANSCRIPT READ SEAM (operator 2026-07-20, voice notes; extended 2026-07-26, mode:accum).
  // ONE reader for every consumer that needs a conversation's transcript.md back:
  //   - the beeper bridge: a bare @e reply to a voice note REUSES the note's already-made
  //     arrival transcription (unbounded lookback, ZERO re-transcription);
  //   - the spine: `mode: accum` prompts a turn with everything said since the being's own
  //     last reply (src/transcript-log.mjs contextSinceLastTurn).
  // Neither can resolve chatID → its transcript file itself, and BOTH must land on the SAME file
  // the writer did, so this goes through contacts.transcriptTarget — the ONE helper the transcript
  // writer (src/spine/transcript.mjs) files through — never a duplicated/guessed path, which could
  // pull a DIFFERENT chat's file (and, for a /join side-room, the shared transcript.md instead of
  // the side-room's own transcript-<key>.md).
  // io.readFile ?? readFile keeps it on the same fs seam as the transcript writer (tests
  // intercept via memIo).
  const readTranscript = async (chatID, { chatName, network } = {}) => {
    // PER-SURFACE (operator 2026-10-03): a /join side-room reads its OWN transcript-<key>.md, not the
    // shared transcript.md — so mode:accum gap-fill and the voice-note reuse see the side-room's log,
    // never the original's lines. contacts.transcriptTarget is the SAME write==read helper the
    // transcript writer files through, so reader and writer can never land on different files.
    const t = await contacts.transcriptTarget(surfaceOf(network), chatID, { chatName });
    if (!t) return null;
    return await (io.readFile ?? readFile)(t.path, 'utf8').catch(() => null);
  };
  const roomDirOf = (chatID, { chatName, network } = {}) => contacts.folderOf(surfaceOf(network), chatID, { chatName });
  // …EXCEPT THE SI+ SIDE GROUP (operator 2026-11-20): it is the SAME conversation replying in another group
  // (reply_in_side_group), so mode:accum there and in its original reads both transcripts, joined in time
  // order (src/spine/accum.mjs). A /split (another thread) and a /join room keep the per-surface rule above:
  // for them, and for a chat with no side group, this answers null and the spine reads readTranscript's text.
  const readAccum = createAccumReader({
    contacts, surfaceOf, readFile: io.readFile ?? readFile, stat: io.stat ?? (io.readFile ? null : stat),
    now, timeZone: transcriptTimeZone,
  });

  // Bridge construction — one instance per DISTINCT RESOLVED TOKEN, not per connection NAME
  // (operator 2026-08-30): dedup by the token VALUE is what collapses "no second connection
  // declared anywhere" to exactly one instance, byte-identical to before, with no special-casing
  // for the back-compat shape (beeper_token/env, or a beeper: block with no per-agent field).
  // Every option below is NODE-LEVEL and shared across every connection — ONLY beeperToken
  // legitimately varies per instance (userName, media, transcribe*, wakeWords, … are one node's
  // settings, not one account's).
  // THE SPINE, LATE-BOUND, for the two readers built before it (2026-09-27, node do): every
  // connection's backlog gate reads its resume observation (resumedAt), and /recap reads its wake
  // backlog (backlogOf) — see src/spine/spine.mjs. The bridges are dialled and the commands built
  // BEFORE the spine exists, so until it does they meet "no resume, no backlog" (the cutoff stays
  // bridge start), never a reference to a spine that is not there yet. Bound right after createSpine.
  let spineLate = null;
  // MEDIA-FLOOD auto-ban (src/flood-ban.mjs) — ONE instance, shared by every bridge connection
  // and by /unban + /bans. The bridge keys bans on the RAW account id it holds; the facade folds
  // it to the canonical surface (surfaceOf, the SAME fold isAllowedUser uses below) so a ban the
  // ear created is clearable by /unban on the spine's folded ev.surface. In-memory: a restart
  // re-arms the media counts, same as the loop guard; the BANS themselves persist in state/bans.json.
  const floodBan = createFloodBan({
    file: join(EGPT_HOME, 'state', 'bans.json'),
    count: Number.isFinite(cfg.media_flood?.count) ? cfg.media_flood.count : 5,
    windowMs: Number.isFinite(cfg.media_flood?.window_ms) ? cfg.media_flood.window_ms : 20_000,
    cooldownMs: Number.isFinite(cfg.media_flood?.cooldown_ms) ? cfg.media_flood.cooldown_ms : 600_000,
    neverBan: Array.isArray(cfg.media_flood?.never_ban) ? cfg.media_flood.never_ban : [],
    onLog: (m) => log.line?.(`[media-flood] ${m}`),
  });
  // /ban's memory of who said each recent line, and the limb itself (src/spine/ban-limb.mjs); say/own accounts resolve late (logToGroup is below).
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
  // An EAR's new-chat burst check, per connection: "never seen" = no conversations.yaml entry. The
  // burst's START is the node's own line in log_to_group, as "kg · spine recovered…" is (forward ref).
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
    ownReactionTtlMs: () => getConfig()?.dispatch?.own_reaction_ttl_ms,   // live; unset = the default in own-placements.mjs
    ownReactionCap: () => getConfig()?.dispatch?.own_reaction_cap,
    userName: cfg.whatsapp?.user_name ?? cfg.user_name ?? null,
    // Per-surface authorization (operator 2026-07-02): ids are per-surface
    // NAMESPACES — a WhatsApp jid authorizes nothing on Telegram — so the sender
    // is checked against the origin network's OWN allowed_users, joined with the root's
    // conversation_defaults (2026-11-07; surfaceOf maps the network →
    // whatsapp|telegram|signal block). Empty list = deny (fail-closed).
    // isSender (the account owner) still authorizes globally — that
    // flag is orthogonal, set by the bridge, not here. BACK-COMPAT: a whatsapp
    // message resolves to cfg.whatsapp.allowed_users exactly as before; other
    // surfaces move from borrowing whatsapp's list to fail-closed deny, the
    // operator-intended tightening. allowed_users entries are USUALLY sender
    // ids (a network jid / phone number / '@user:beeper.com') but the schema
    // also allows a Beeper ROOM id there; normalize BOTH sides through
    // shortChatId (a no-op on anything that isn't a '!...:beeper.local' room
    // id — sender ids/phone numbers pass through untouched) so a short OR
    // legacy full-form entry compares equal to the delivered id either way.
    isAllowedUser: (id, network) => surfaceCfg(surfaceOf(network)).allowed_users.map(shortChatId).includes(shortChatId(id)),
    media: cfg.whatsapp?.media ?? {},
    transcribe: tx.transcribe,                                  // the fallback-chain transcriber
    transcribeCfg: tx.cliCfg,
    resolveTranscriptionService: tx.resolveTranscriptionService,// { enabled, postsBack } per chat
    postsBackDelayMs: tx.postsBackDelayMs,                      // how fast the 👂 transcript echoes back
    // Per-NODE infra WRAP layers (operator 2026-07-12): bridge_signature_open/close bracket persona
    // replies + 👂 echoes (which SPINE posted: REVE kg vs DOLLY do); transcription_open/close is the
    // 👂 echo's own inner frame. All default '' → nothing added (byte-identical to today). The port
    // uses bridge_* for persona replies + forwards bridge_* + transcription_* to the 👂 echo. Agent
    // layers are per-being (agentSignature*Of), resolved in the sender, not here. ⚠️ *_open lifts the
    // 👂 off the leading edge → breaks observe-cancel on a >1-peer node (warned above).
    bridgeSignatureOpen: cfg.bridge_signature_open ?? '',
    bridgeSignatureClose: cfg.bridge_signature_close ?? '',
    nodeName: node_name,                  // the STRUCTURAL layer — invisible, mandatory, asserted above
    plainOf: isPublicAgent,               // agents.<name>.public: that being's sends carry no stamp or visible layer
    transcriptionOpen: cfg.transcription_open ?? '',
    transcriptionClose: cfg.transcription_close ?? '',
    wakeWords,                            // every agent's handles (+ fallback tokens): the limb's own mention flag + picker guard only — routing is the router's
    voiceWakeWords,                       // every agent's voice_handles, matched at the start of a transcript (same use)
    replyWakeWords,                       // every LOCAL being's wake + fallback + voice tokens — the BARE-REPLY readback gate's vocabulary ONLY (see the computation above)
    wakeWordsIn,                          // (network, chatId) => that chat's three sets when it overrides a being's handles, else null
    synthesize: vx.synthesize,            // TTS for the bare-name-reply-to-TEXT mirror (operator 2026-08-10); null on a node with no voice_service, where that branch no-ops.
    voice: vx.voice,                      // the voice name, paired with synthesize above.
    addressWithoutAt,                     // dispatch.address_without_at (default true): may a BARE leading handle address, or is '@' required? Same value the shell limb + the router get.
    // WHO THIS NODE SPEAKS AS (operator 2026-09-16): what each being's OUTBOUND connection reports
    // for itself (selfIdentities, measured off /v1/accounts). A picker @-mention of one of those
    // accounts is an address (beeper.mjs mouthMentionsAsAddresses) — and it arrives on the EAR,
    // which holds only its own identities. Read at call time: the bridges it asks are dialled below.
    speakingIdentities: async () => {
      const mouths = new Set(Object.keys(agents()).map((being) => bridgeByEndpoint.get(endpointKey(endpointFor(outboundOf(being))))));
      const ids = [];
      for (const b of mouths) ids.push(...((await b?.selfIdentities?.()) ?? []));
      return ids;
    },
    echoPlan,                             // 👂 echo PLAN: (audioHash) => { rank, winner } — PER-NOTE HRW over the co-account peer set, keyed on the note's node-stable audio hash (operator 2026-07-24; revives HRW). rank 1 posts now; rank>1 arms a promotion at (rank-1)*echoTimeoutMs that re-checks coverage at fire; rank 0 (echo:false opt-out) never posts/promotes.
    echoTimeoutMs,                        // 👂 per-rank promotion step (ms); GENEROUS default so a SLOW rank-1 isn't mistaken for a DOWN one (double-👂 hazard).
    coverageThreshold,                    // 👂 word-token overlap fraction for the on-demand noteCovered query (operator 2026-07-12) — replaced the observed-set + arrival-lag/reconnect scaffold
    roomDirOf,                            // chat → its conversation folder (the `synced` transcription rung)
    readTranscript,                       // the ONE transcript reader (hoisted above) — the readback's voice-note reuse here, mode:accum in the spine
    echoMaxAgeMs,                         // 👂 only echoes a note within this age of its own timestamp (operator 2026-07-09)
    resumedAt: () => spineLate?.resumedAt() ?? null,   // when this process last woke from a suspend — the backlog cutoff moves up to it (above)
    stateDir: join(EGPT_HOME, 'state'),   // beeper-seen.jsonl etc. → this profile's state
    // THE ONE EMIT BELOW THE PORT (the 👂 echo, src/bridges/beeper.mjs): the transcript ack is
    // posted by the LIMB itself, from inside the voice-note path, so wrapping the port here
    // would miss it — a regulator with a hole exactly where a burst of notes lands. Hand the
    // limb the SAME send guard so the echo spends from the SAME node-wide budget. Forwarded
    // verbatim through beeper-port's `rest`.
    echoGate: sendGuard.gate,
    // THE EAR PROBE (above). Both telegram fields are required; either missing → the limb
    // builds no injector and the probe never runs.
    earProbeTelegram: (earTg.token && earTg.chat_id != null) ? { token: earTg.token, chatId: earTg.chat_id } : null,
    earProbeEveryMs: earOff ? 0 : (parseFrequency(earCfg.every) ?? 30 * 60_000),
    earProbeTimeoutMs: parseFrequency(earCfg.timeout) ?? 45_000,
    onLog: (m) => log.line?.(`[bridge] ${m}`),
  };
  // A chat that carries on under a new id (Telegram: a group turned supergroup): its conversation moves
  // (moveChatId), and a closed_chats rule naming it is renamed in config.yaml (one key, the splice).
  const moveChat = (surface, from, to) => mutateState(_writeState, async () => {
    const state = await _loadState();
    const next = moveChatId(state, surface, from, to);
    if (next !== state) await _writeState(next);
    // a turn still running on the old id files under the new one, never a fresh entry (unless both hold one)
    if (next !== state || !state.contacts?.[surface]?.[from]) contacts.moved(surface, from, to);
    log.line?.(`[conversations] ${surface} ${from} → ${to}: ${next !== state ? 'its conversation moved with it' : state.contacts?.[surface]?.[to] ? `${to} already has a conversation — nothing moved, merge by hand` : `no conversation for ${from} — nothing to move`}`);
  }).then(async () => {
    if (!Object.hasOwn(getConfig()?.closed_chats?.[surface] ?? {}, from)) return;
    try {
      await writeFile(CONFIG_YAML_PATH, spliceYamlKey(await readFile(CONFIG_YAML_PATH, 'utf8'), ['closed_chats', surface], { from, to }), 'utf8');
      log.line?.(`[conversations] closed_chats.${surface}: ${from} renamed ${to} in config.yaml`);
    } catch (e) { log.line?.(`[conversations] closed_chats.${surface} names ${from}, not renamed ${to} (${e?.message ?? e}) — edit config.yaml`); }
  });
  // THE TELEGRAM LIMB (limbs.telegram.<connection>: { account }): one bot, owner of every tg: chat.
  // Its token is a file, $EGPT_HOME/secrets/telegram-<connection>.token, never config. Same port
  // adapter as Beeper (the transport is injected), same send guard. Absent ⇒ null: nothing changes.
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
    // The node-level options every limb takes (media, transcription, 👂, readback); the 🎧 rides
    // the one placement, as a Beeper connection's does (`outbound`, built below, read at call time).
    const port = await createBeeperBridgePort({
      ...sharedBridgeOpts,
      telegramToken: t.token, connection,
      // No invisible frame on Telegram: a quoted being is read off the stamp the sender wrote.
      personaStamps: () => Object.keys(agents()).map((being) => ({ being, bodyEmoji: bodyEmojiOf(being), label: labelOf(being) })),
      peers: () => getConfig().limbs?.telegram?.[connection]?.peers ?? [],
      friends: () => getConfig().limbs?.telegram?.[connection]?.friends ?? [],
      presence: () => (getConfig().limbs?.telegram?.[connection]?.require_owner_present === true ? ownersOf(getConfig(), 'telegram') : null),   // read live, per line
      outboundFor: (chatId) => outbound(null, chatId),
      onChatMoved: (from, to) => moveChat('telegram', from, to),
      onLog: tlog,
    }, { start: startTelegram ?? startTelegramBridge });
    // beingAccount: the bot is the being's own account, never the operator's, so it may react (sender.mjs makeOutbound).
    return sendGuard.wrap({ ...port, owns: isTelegramChatId, beingAccount: true });
  })();
  // THE CHATBOX LIMB (limbs.http: bind, port, path, its chatboxes by chatboxesOf): a website's visitors,
  // one conversation per session, or per signed identity (conversation_by: identity) (src/bridges/http.mjs).
  // Same port adapter and send guard. Absent ⇒ null.
  // The secrets page's sessions (/<handle> secret opens one): one store for the http limb's mount, the tunnel's door and the command.
  // A confirmed session and every save post a line to log_to_group: the name, never the value.
  const onSecret = (a) => { const line = logMsg(a.action === 'opened' ? 'secret_opened' : 'secret_changed', a); if (line) Promise.resolve(logToGroup(line)).catch(() => {}); };
  const secretLinkEnds = (s, n) => secretLink.ended(s, n);   // secretLink is made below, once the limb is
  // A chat's group folder for its secrets: the folder a turn of that chat runs in (the contact's slug; a Telegram topic, a /split and a
  // /join room share their group's slug), read from the registry on each request so a folder rename is followed. Never creates one.
  const secretChatFolder = async ({ surface, chatId }) => { const c = getContact(await _loadState(), surface, chatId); return c?.slug ? slugDir(surface, c.slug) : null; };
  const secretLog = (m) => log.line?.(`[secrets] ${m}`);
  const secretSessions = createSecretSessions({ now, onOpened: (s) => onSecret({ action: 'opened', who: s.who }), onEnd: secretLinkEnds });
  // One page (base '/', routes /secret/<token>/…) for the tunnel's door and the app limb's server; the http limb mounts its own, under ayde.path.
  const secretPage = createSecretsPage({ home: EGPT_HOME, sessions: secretSessions, chatFolder: secretChatFolder, base: '/', json: httpJson, readBody: httpReadBody, audit: onSecret, now, log: secretLog });
  // The app limb serves it only while limbs.app.public_url is set (read live), the same condition /secret uses to give that link.
  const secretOnApp = Object.assign((...a) => secretPage(...a), { enabled: () => !!String(getConfig().limbs?.app?.public_url ?? '').trim() });
  // A desktop node's browser screen (/<handle> browser with limbs.app.public_url): the app limb serves /screen/<token>/… (src/bridges/browser-screen.mjs); commands attaches the group Chromes.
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
    // With a `team_group`, the conversation's topic there, a chat member of it (room-relay.mjs). Made in
    // the background when none is seated: from a session's first line, and from a later line until one
    // is, not within TOPIC_COOLDOWN_MS of a failed try. One attempt at a time per chat. Lines said before
    // it is seated reach it as a recap.
    const TOPIC_COOLDOWN_MS = 2 * 60_000;
    const seating = new Map(), failedAt = new Map();
    // A chatbox conversation's folder: what its contacts entry says, through the same resolver as every limb's chat
    // (the name the limb delivers, chat_title for a signed visitor, names it and renames it). Without a name, the stored one stays.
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
        // The topic is a VIEW of this conversation, not one: no entry, folder or transcript of its own. A line typed
        // there tunnels into it (room-relay viewOf); its being answers the visitor, and the reply reaches the topic.
        await room.setMember({ kind: 'tg-group', id: made.chatID, state: 'active', replies: true, title: c.team_name || c.title || client });
        hlog(`${chatId}: team topic "${title}" is ${made.chatID}`);
        const said = recap({ header: !isNew });   // a new session's topic just starts; a late one says what came before
        if (said) await sayOnce({ chatId: made.chatID, text: said, what: 'chatbox recap' });
      })().catch((e) => fail(e?.message ?? e)).finally(() => seating.delete(chatId)));
    };
    // A new conversation's folder starts with its verified user (desktop/user.json, desktop/user.md: the
    // desk's start, never the token) and a copy of its client's `seed` folder (relative: under EGPT_HOME).
    // The line never waits on Telegram; an init (the widget's page load) seats no team topic.
    // card_claims: [<claim>, …] (per chatbox): claims of the token kept on the card beside the standard fields
    // (e.g. every account of the person, signed by the site). They can change between page loads, so the card is
    // rewritten whenever a verified line or init brings other values — not only for a new conversation.
    const cardSeen = new Map();   // chatId → the card claims as last written or read
    const beforeLine = async ({ client, chatId, chatName, isNew, init, recap, identity, title, subtitle }) => {
      // A chat the registry cannot place (its chat_title is another chat's folder; contacts.resolve logged why) is refused:
      // the limb fails the line (500) rather than carry it on without a folder.
      const has = (p) => stat(p).then(() => true, () => false);
      const entry = getContact(await _loadState(), 'http', chatId);   // before httpSlug creates it
      const hadFolder = !!entry?.slug && (io.existsSync ?? existsSync)(slugDir('http', entry.slug));
      if (!await httpSlug(chatId, chatName)) throw Object.assign(new Error('no conversation folder for this chat'), { refused: true });
      // New for the desk is the CONVERSATION's folder, not the limb's memory of the visitor: no entry, or an entry
      // whose folder is gone (a cleaned-up one starts over). A surviving folder is never overwritten (copy-if-missing).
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
          // title, subtitle: the chat's name in /ayde's lists (http.mjs chat_title, chat_subtitle)
          await writeFile(file, `${JSON.stringify({ ...fields, ...picked, ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}), verified_at: new Date(now()).toISOString() }, null, 2)}
`, 'utf8');
          hlog(`${chatId}: its user is on the desk (desktop/user.json)`);
        } else if (extra.length && cardSeen.get(chatId) !== sig) {
          // The card mirrors the token's card_claims, which can change between page loads: refresh only those keys,
          // keeping every other field of a card the operator may have edited.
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
      // before_line (per chatbox): a command run before each visitor line (a typed one, the opening phrase), awaited. Exit 0:
      // the line goes on. Anything else (nonzero, a spawn error, the timeout: killed): the being is not invoked; the limb
      // records the line only and calls say(), the chatbox's being saying fail_text in this conversation (heartbeatSay).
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
            // say(line): the visitor's line, then fail_text, as a line takes: to the team topic once seated (roomRelay fanOut,
            // fanOutReply), and recorded + posted by heartbeatSay as the being (the transcript, the widget).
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
    // A visitor's "end conversation": a fresh thread in the same conversation (/agents rethread's
    // own path), and the `ended` line to its chat members seated for replies (the team topic).
    const onEnd = async ({ chatId, ended }) => {
      const slug = await httpSlug(chatId);   // no name: the conversation's own stays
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
      home: EGPT_HOME,   // a chatbox's relative ui: folders (its UI: the chatboxes-egpt plugin, a skin over it)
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
  // THE APP LIMB (limbs.app: bind, port, public_url, apk_dir, front_door): egpt-android (src/bridges/app.mjs). A device paired by /pair
  // (app-devices.mjs) is the operator; one conversation per being, app:<being>, seeded with it (strangerSeedOf).
  // Same port adapter and send guard. Absent ⇒ null.
  const appBlock = cfg.limbs?.app && typeof cfg.limbs.app === 'object' && !Array.isArray(cfg.limbs.app) ? cfg.limbs.app : null;
  const alog = (m) => log.line?.(`[app] ${m}`);
  if (appBlock && !Number.isInteger(appBlock.port)) alog('limbs.app has no port — not wired');
  const appDevices = appBlock && Number.isInteger(appBlock.port) ? createAppDevices({ path: join(EGPT_HOME, 'state', 'app-devices.json'), now, log: alog, ...(scryptCost ? { scrypt: scryptCost } : {}) }) : null;
  await appDevices?.load();
  // A being on this node by key, else by handle: { key, handle, name, emoji }, or null.
  const appBeingOf = (word) => {
    const w = String(word ?? '').toLowerCase();
    const local = Object.entries(agents()).filter(([k, a]) => isLocalAgent(k, a));
    const [key, a] = local.find(([k]) => k.toLowerCase() === w) ?? local.find(([k, x]) => wakeTokens(k, x).includes(w)) ?? [];
    if (!key) return null;
    const handle = wakeTokens(key, a)[0] ?? key;
    return { key, handle, name: labelOf(key) || handle, emoji: bodyEmojiOf(key) };
  };
  // A DOOR (API v0.3): an app chat that is an alias of one of this node's conversations (a /join room's shape), held in
  // that conversation's own bucket: its folder. Since v1.3 (operator 2026-12-04, option B) the app is a client of that chat:
  // the door shows its transcript, and the operator's lines there are posted in it as his (doorSend, below).
  // A door's { surface, to (the chat), conversation, title } now, or null.
  const appDoorOf = (state, chatId) => {
    for (const [surface, bucket] of Object.entries(state?.contacts ?? {})) {
      const to = bucket?.[chatId]?.aliasOf;
      if (to && bucket[to]) return { surface, to, conversation: `${surface}/${to}`, title: bucket[to].pushedName || bucket[to].slug };
    }
    return null;
  };
  // Why a door takes no line, or null. The operator posts through his own Beeper account (/send's path), so not into a chat
  // a limb holds — a chatbox's: no account of his is in it — nor where the ear does not hear what it posts. A Telegram bot's
  // chat is posted through the bot (doorSend), if this node has one and an owner id for it (operator 2026-12-20, replacing
  // 2026-12-04's "avoid the telegram bot": Beeper's Telegram chats carry no Telegram chat id to match by).
  const tgOperator = () => ({ name: String(getConfig().limbs?.app?.operator_name ?? '').trim() || 'operator', userId: ownersOf(getConfig(), 'telegram')[0] ?? null });
  const appDoorReadOnly = ({ surface, to }) => {
    if (isTelegramChatId(to)) {
      if (!telegramPort) return 'a Telegram bot chat: this node has no Telegram bot wired, so the app cannot post here';
      return tgOperator().userId ? null : 'a Telegram bot chat: no Telegram owner id is configured (allowed_users), so the app cannot say who you are there';
    }
    if (isHttpChatId(to)) return 'a chatbox visitor\'s chat: no account of yours is in it';
    const heard = endpointFor(inboundConnections[0] ?? null).networks;
    if (heard && !heard.some((n) => surface.startsWith(n.toLowerCase()))) return `this node's Beeper does not listen to ${surface} (its connection's networks:), so what you post here would not come back`;
    return null;
  };
  // The operator's line (or file) posted in the chat `at.to` of `at.surface` as his: a door's (doorSend), and the answer to a being's /question
  // from the Pending tab (answerPending). Throws why it cannot.
  const postAsOperator = async (at, { text, file, document, replyTo, unquoted = null }) => {
    const why = appDoorReadOnly(at);
    if (why) throw new Error(why);
    const answers = replyTo != null ? msgIds.resolve(at.to, replyTo) : null;
    // `unquoted`: the same answer as a line of its own that quotes the text, for a message with no id to reply to.
    if (replyTo != null && !answers && unquoted == null) throw new Error('that message is not known in this chat');
    const asText = !answers && unquoted != null ? { text: unquoted } : {};
    if (!answers && unquoted != null) text = unquoted;
    if (isTelegramChatId(at.to)) {   // the bot posts it ("<name>: <text>") and the limb takes it as his own line; nothing comes back
      const r = await telegramPort.postAsOperator(at.to, { text: text || '', file: file || null, document, replyTo: answers, ...tgOperator() });
      if (!r) throw new Error(telegramPort.sendFailure?.(at.to) ?? 'the send failed');
      return { id: r.displayId ?? r.confirmedId ?? null, ...asText };
    }
    const on = postBridgeFor('primary');
    const opts = { skipSignature: true, own: false, ...(answers ? { replyTo: answers } : {}) };
    const r = file ? await on.sendMedia(at.to, file, { ...opts, caption: text || null, ...(document ? { document: true } : {}) }) : await on.send(at.to, text, opts);
    if (!r) throw new Error(on.sendFailure?.(at.to) ?? 'the send failed');
    const platformId = (await r.confirmedId) ?? null;   // the display id its record will carry, as the Telegram branch answers
    return { id: platformId == null ? null : msgIds.assign(at.to, platformId, Date.now()), ...asText };
  };
  const appDoorNow = async (chatId) => {
    const at = appDoorOf(await _loadState(), chatId);
    return at && { ...at, transcript: await contacts.transcriptPathOf(at.surface, at.to), readOnly: appDoorReadOnly(at) };
  };
  let appRecorded = () => {}, appReacted = () => {}, appAskFiled = () => {};
  // What a door may open: for a being, the conversations it is resident in (any, for a being pinned to one instance by
  // scope:, which its handle wakes anywhere) and not off; with none, every conversation with a being of this node on it
  // (resident, so a pinned one only where its entry names it), the default first. Newest transcript first. Not the
  // app's own chats, the console's rooms or a pinned being's own conversation. A /split is its own row, by its own transcript.
  const appTranscriptOf = (surface, slug, entry) => Room.forChat(surface, slug).transcriptPathFor(isForkEntry(entry) ? entry.transcript : null);
  const appConversations = (state, being = null) => recentContacts(state, { limit: Infinity, recencyOf: (surface, slug, entry) => statSync(appTranscriptOf(surface, slug, entry), { throwIfNoEntry: false })?.mtimeMs ?? 0 })
    .filter((r) => !['app', 'room', 'agent', 'mcp'].includes(r.surface))
    .map((r) => ({ r, on: (being ? [being] : residentsOf(r.entry)).filter((b) => appBeingOf(b) && (answersIn(r.entry, b) || !!scopePinOf(b, getConfig()))
      && resolveMode(getBeing(state, r.surface, r.jid, b), b, getConfig()).mode !== 'off') }))
    .filter(({ on }) => on.length)
    .map(({ r, on }) => ({ conversation: `${r.surface}/${r.jid}`, title: r.pushedName, surface: r.surface,
      beings: on.sort((a, b) => (b === defaultBeingOf(r.entry)) - (a === defaultBeingOf(r.entry))).map((b) => { const { handle, emoji } = appBeingOf(b); return { handle, emoji }; }), last_ts: Math.round(r.recency),
      transcript: appTranscriptOf(r.surface, r.slug, r.entry) }));
  let appHead = null;
  const appHealth = () => {
    const limbs = { beeper: [...bridgeByEndpoint.values()], telegram: [telegramPort].filter(Boolean), http: [httpPort].filter(Boolean), mcp: [mcpPort].filter(Boolean) };
    return { spine: 'ok', ...Object.fromEntries(Object.entries(limbs).filter(([, ps]) => ps.length).map(([k, ps]) => [k, ps.every((p) => p.isAlive?.() !== false) ? 'ok' : 'down'])) };
  };
  let appNotesReplicas = () => null;   // syncthing.notesReplicas, once that exists (below)
  let appUpdatePending = () => null;   // egptUpdate.pending, once that exists (below)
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
  // The node's background work and heartbeats for an operator's app (API v0.7): the registry's (background.mjs) and the
  // heartbeat loader's, each chat named from the contacts registry, each being by its handle. pinned: the being is one
  // instance everywhere (scope:), so its task's chat is only where it was last addressed; every chat of it has the task.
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
  // The operator's phone (API v1.1): its notifications enter app:phone; a being in limbs.app.phone.beings (live config, by key
  // or handle) may ask it through the being link.
  const appPhoneKey = (w) => appBeingOf(w)?.key ?? String(w ?? '').toLowerCase();
  const appPhone = appDevices ? createAppPhone({
    auditPath: join(EGPT_HOME, 'state', 'phone-audit.jsonl'), now, log: (m) => alog(`phone: ${m}`),
    allowed: (being) => { const list = getConfig().limbs?.app?.phone?.beings; return Array.isArray(list) && list.some((w) => appPhoneKey(w) === appPhoneKey(being)); },
    allowedControl: (being) => { const list = getConfig().limbs?.app?.phone?.control; return Array.isArray(list) && list.some((w) => appPhoneKey(w) === appPhoneKey(being)); },
  }) : null;
  // THE MCP LIMB (limbs.mcp: one entry per connector, { being, copy_to }): the Claude app's voice mode (src/bridges/mcp.mjs). It has no
  // listener: the app limb's port serves its paths (mcpPage, below), so it needs limbs.app (port, public_url). Chat id mcp:<connector>.
  const mlog = (m) => log.line?.(`[mcp] ${m}`);
  let mcpDoor = null, mcpSeatAll = () => {}, peerHandlesOf = async () => [];   // the last: the peers' handles, once sync.addressed reads them (below)
  const mcpPort = await (async () => {
    if (!Object.keys(connectorsOf(cfg, mlog)).length) return null;
    if (!appDevices) { mlog('limbs.mcp needs limbs.app (a port, and public_url: the address the Claude app calls) — not wired'); return null; }
    if (!appPublicUrl(appBlock)) mlog('limbs.app.public_url is not set — /mcp answers 404 until it is');
    for (const [name, c] of Object.entries(connectorsOf(cfg))) if (!appBeingOf(c.being)) mlog(`limbs.mcp.${name}: being '${c.being}' is not a local agent here — its tool is not offered`);
    const mcpChat = async ({ chatId, chatName }) => {
      const connector = chatId.slice('mcp:'.length);
      const slug = await contacts.resolve('mcp', chatId, { chatName, seed: strangerSeedOf({ surface: 'mcp', chatId }) });
      if (!slug) throw new Error(`${chatId}: no conversation folder`);
      // An open connector's group is a VIEW of its conversation, as a chatbox's team topic is (room-relay viewOf): its typed lines go into
      // it, the visitors' words and the being's replies come out there. No entry, folder or transcript of the group's own.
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
      // An open connector's group, by the name the node knows it by now: its bridge's title, a stored one, or the account that holds it asked; unknown → null.
      chatNameOf: async (name) => {
        const c = connectorsOf(getConfig())[name], id = c?.group && String(c.group);
        if (!id) return null;
        const state = await _loadState(), stored = Object.keys(state.contacts ?? {}).map((s) => getContact(state, s, id)?.entry?.pushedName).find(Boolean);
        let seen = rawBridgeOf(appBeingOf(c.being)?.key, id)?.getChatName?.(id) || stored;
        for (const on of seen ? [] : connectionOfBridge.keys()) { try { seen ||= (await on.chatRaw?.(id))?.title; } catch { /* not this account's chat */ } }   // a quiet group: no line from it since boot
        const title = String(seen || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        return title && title !== id ? title : null;
      },
      // What a visitor of an open connector may not call itself: the operator, and this node's beings (names, handles, voice names).
      reserved: async () => [...await peerHandlesOf(), getConfig().limbs?.app?.operator_name, getConfig().user_name, 'operator', ...Object.entries(agents()).flatMap(([k, a]) => [k, labelOf(k), ...wakeTokens(k, a), ...voiceWakeTokens(a)])].filter(Boolean),
      // A copy of a line and its reply, through the being's own output path (it wakes nobody: a being's own post).
      copy: async ({ being, chatId, text }) => { if (!(await sayOnce({ being, chatId, text, what: 'mcp copy' }))) throw new Error('not posted'); },
      onLog: mlog,
    }, { start: async (o) => (mcpDoor = await startMcpBridge(o)) });
    // An open connector's group joins its conversation once the spine runs, so what is typed there before anyone calls is already that conversation's.
    mcpSeatAll = () => { for (const [name, c] of Object.entries(connectorsOf(getConfig()))) if (c.open === true) mcpChat({ chatId: `mcp:${name}` }).catch((e) => mlog(`${name}: its group is not seated yet — ${e?.message ?? e}`)); };
    return sendGuard.wrap({ ...port, owns: isMcpChatId });
  })();
  const appPort = appDevices && await (async () => {
    // The pictures of the app's conversations: each account's chats, and the bot's own.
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
      // POST /app/node/restart: the /restart command's own exit (announceAndExit 43, the same drain and lines), audited as the command is.
      restart: async (device) => { await commands.audit({ chatName: 'app', senderName: device }, 'restart'); await announceAndExit(43); },
      // GET/PUT /app/config: config.yaml's options, a change audited as /config.
      config: createAppConfig({ path: CONFIG_YAML_PATH, running: () => cfg, check: assertConfig, audit: (device, path) => commands.audit({ chatName: 'app', senderName: device }, `config ${path}`), log: alog }),
      beingOf: appBeingOf,
      signsOf: (being) => [cfg.bridge_signature_close ?? '', agentSignatureCloseOf(being)],
      // Every being here; for a guest, those that take it (router.mayWake: its id or guest:* named, never '*'), asked as
      // its line in its own chat with that being would be.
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
      // The door's alias, written as a side room's is (createAliasedSideGroup): under the registry's lock, its own log beside the chat's.
      onDoor: async ({ chatId, being, conversation }) => {
        // No being: the operator's chat with a person, any conversation the registry has.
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
      // New chat with a person (app-people.mjs): the primary account's contacts, over the connection a door posts with.
      people: (declaredConnections.length || tokenFor(null)) && createAppPeople({
        bridge: () => postBridgeFor('primary'),
        reaches: (surface) => !appDoorReadOnly({ surface, to: '' }),
        loadState: _loadState,
        resolve: (surface, chatId, opts) => contacts.resolve(surface, chatId, opts),
        picture: appPics.info,
        // No being answers there unless named: one whose default mode takes every line starts as mention.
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
        bytes: async (path, from, length = Infinity) => {   // the file from a byte, to its end or length bytes: the app's `in` reads what was added, its search a piece at a time
          const f = await open(path, 'r').catch(() => null);
          if (!f) return null;
          try { const buf = Buffer.alloc(Math.min(length, Math.max(0, (await f.stat()).size - from))); await f.read(buf, 0, buf.length, from); return buf; } finally { await f.close(); }
        },
        archives: async (path) => {   // the finished threads made from this transcript (room-core archiveOf)
          const dir = join(dirname(path), 'transcripts');
          return (await readdir(dir).catch(() => [])).filter((n) => archiveOf(basename(path), n)).map((n) => join(dir, n));
        },
      },
      onAskFiled: (fn) => { appAskFiled = fn; },   // each ask the store takes, so a door's event can wait for its question
      onReacted: (fn) => { appReacted = fn; },   // the spine's marks and acks (turns, /react), on a door's lines
      // A door's line or file: posted in its chat as the operator — /send's own path (commands sendToOriginal: the primary
      // connection's send, unsigned), not kept as this node's own (own: false): the ear takes it as his line, as if he had
      // typed it there (operator 2026-12-04). A Telegram bot chat: through the bot, which the limb then takes as his line (2026-12-20).
      // replyTo: the chat's id of the message it answers (a display id or the platform's), as /react and /send name one.
      doorSend: async ({ chatId, text, file, document, replyTo, unquoted }) => {
        const at = appDoorOf(await _loadState(), chatId);
        if (!at) throw new Error('no such door');
        return postAsOperator(at, { text, file, document, replyTo, unquoted });
      },
      // A door's reaction: the operator's own on the real chat, through the same connection and guard as doorSend; heard back as his (own: false).
      doorReact: async ({ chatId, msgId, emoji, on }) => {
        const at = appDoorOf(await _loadState(), chatId);
        const why = at ? appDoorReadOnly(at) : 'no such door';
        if (why) throw new Error(why);
        if (isTelegramChatId(at.to)) throw new Error('a bot holds one reaction per message and the beings use it, so the app cannot react in a Telegram bot chat');
        const id = msgIds.resolve(at.to, msgId);
        if (!id) throw new Error('that message is not known in this chat');
        const bridge = postBridgeFor('primary');
        if (!await (on ? bridge.react(at.to, id, emoji, { own: false }) : bridge.unreact(at.to, id, emoji, { own: false }))) throw new Error('the reaction was not made');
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
      // A conversation as /app/conversations names it, <surface>/<chat id>: its folder and name, if the registry has it.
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
      // A conversation's textecutables (script-store.mjs): plain files, each shown with its chat as a beat is.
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
      outboundFor: (chatId) => outbound(null, chatId),   // the 🎧, read at call time (built below)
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
    // beingAccount: the app shows the being itself, so a reaction there is the being's (the emoji train, the steer ack).
    return sendGuard.wrap({ ...port, owns: isAppChatId, beingAccount: true });
  })();
  // limbs.app.links.details: the details under the links the phone logs (app-links.mjs); off unless set, then it is the only subscriber of `ingested`.
  const appLinks = appPort?.notes && appBlock.links?.details === true
    ? createAppLinks({ notes: appPort.notes, now, timeZone: transcriptTimeZone, log: (m) => alog(`links: ${m}`) }) : null;
  appLinks?.start();
  // limbs.app.front_door: the limb's HTTPS door, a Caddy the spine keeps running. Not awaited: a first start fetches it.
  const frontDoorCfg = appPort ? frontDoorOf(appBlock) : null;
  if (frontDoorCfg?.error) log.line?.(`[caddy] limbs.app.front_door: ${frontDoorCfg.error} — not started`);
  const frontDoor = frontDoorCfg && !frontDoorCfg.error
    ? createFrontDoorFn({ egptHome: EGPT_HOME, ...frontDoorCfg, upstream: upstreamOf(appBlock.bind, appBlock.port), log: (m) => log.line?.(`[caddy] ${m}`) })
    : null;
  frontDoor?.start().catch((e) => log.line?.(`[caddy] not started: ${e?.message ?? e}`));
  // config sync: a Syncthing shares the conversation folders while sync is on and sync.chats names one. Not awaited: a first start fetches it.
  const syncChats = sharedChats(cfg.sync?.chats);
  const syncShares = syncChats === null || syncChats.length > 0;
  const syncKnowledge = syncMode.on && cfg.sync?.knowledge !== false;
  // sync limits (config.yaml sync.*, read once here at boot with the rest of sync): a positive number, else undefined = the module's default.
  const syncNum = (key, scale) => { const n = Number(cfg.sync?.[key]); return Number.isFinite(n) && n > 0 ? n * scale : undefined; };
  const syncMinDiskGb = syncNum('min_disk_free_gb', 1);
  const syncAddressed = syncKnowledge && cfg.sync?.addressed === true;   // sync.addressed: outbox/<node>/ and ingest/<node|@handle>/ synced; off unless true   // sync.knowledge: handoffs + memory, on with sync
  const syncNotes = syncMode.on && cfg.sync?.notes !== false;   // sync.notes: the app's notes (EGPT_HOME/notes), two-way between the nodes; on with sync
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
  // Other nodes' transcription requests (the profile's answer_with), through the knowledge folder. Real node only.
  const answerer = ingest && tx.answerWith.length ? createTranscribeAnswerer({
    root: knowledgeRoot, node: syncNamesOf(cfg).node, workDir: join(EGPT_HOME, 'state', 'transcribe-requests'),
    transcribe: (path, meta) => tx.transcribe(path, { ...tx.cliCfg, only_rungs: tx.answerWith }, (m) => log.line?.(`[transcribe] ${m}`), meta),
    onLog: (m) => log.line?.(`[transcribe-requests] ${m}`),
  }) : null;
  if ((answerer || tx.asked) && !syncKnowledge) log.line?.('[transcribe-requests] sync.knowledge is off: requests and answers do not travel');
  answerer?.start().catch((e) => log.line?.(`[transcribe-requests] not started: ${e?.message ?? e}`));
  // /<handle> secret: with limbs.app.public_url the app limb serves the page, else with limbs.http.public_url the http limb; else, the last resort, a localhost.run tunnel over ssh
  // (tools/ssh-tunnel.mjs, its own state dir) to THE DOOR, a loopback listener that serves nothing but /secret/…
  const secretDoor = createSecretsDoor({ page: secretPage, json: httpJson });
  const secretLink = createSecretLink({
    sessions: secretSessions, door: secretDoor, httpLimb: () => !!httpPort, appLimb: () => !!appPort,
    tunnel: createSshTunnel({ egptHome: EGPT_HOME, stateDir: 'secret-link', screens: secretScreens({ door: secretDoor, sessions: secretSessions }), graceMs: 10_000, idleMs: 60_000, log: secretLog }),
  });
  const limbPorts = [telegramPort, httpPort, appPort, mcpPort].filter(Boolean);
  // Bridge instances, keyed by ENDPOINT — the (base_url, token) pair, not the token alone
  // (operator 2026-09-02). The token was a sufficient key only while every connection reached
  // the SAME Beeper Desktop; two Desktops on one node are two different addresses, and keying
  // by token would collapse them into one bridge pointed at whichever was built first. A node
  // that declares no base_url anywhere keys on ('' , token) and still collapses to exactly one
  // instance, byte-identical to before.
  const bridgeByEndpoint = new Map();
  // …of which THESE are the ones this node WAKES on. An outbound-only connection cannot deliver a
  // message here at all, so it can never be half of a double answer — which is why the warning
  // below counts this set and not bridgeByEndpoint.
  const inboundOwned = new Set();
  // JSON, not a delimiter character. The obvious separator (NUL) puts a literal 0x00 in this
  // file, which makes ripgrep treat the whole thing as binary and silently truncate every
  // future audit of it — tests/integrity.test.mjs exists for exactly that failure. A two-
  // element array is unambiguous and needs no such reasoning.
  const endpointKey = (ep) => JSON.stringify([ep.baseUrl ?? '', ep.token ?? '']);
  // OWNERSHIP, decided HERE and nowhere else, so no call site downstream has to remember it.
  // A connection this node does not own is OUTBOUND-ONLY: it still sends, and its three inbound
  // registrations become no-ops, so nothing this node can do will wake on it. Same Proxy shape
  // sendGuard.wrap uses — the bridge's whole surface passes through untouched except those three.
  const wakesOn = (ep) => !ep.ownerNode || ownNodeNamesOf(cfg).has(String(ep.ownerNode).trim().toLowerCase());
  // A registration taken away is made as a no-op on the port, or the port holds what arrives for ever.
  const deaf = (port, keys) => {
    for (const k of keys) port[k](() => {});
    return new Proxy(port, { get: (t, k) => (keys.includes(k) ? (() => {}) : Reflect.get(t, k, t)) });
  };
  const outboundOnly = (port) => deaf(port, ['onMessage', 'onEdit', 'onMedia']);
  // ── AN EAR REMEMBERS WHAT IT HEARD (operator 2026-09-11) ──────────────────────────────────
  // *"inter-spine messaging chat-group matching is first done by name and members. if rodz is not
  // in, reply flows back from primary."* A reply the peer mouth cannot place must go back out on
  // the connection the message ARRIVED on — and that is a hard requirement, not a preference about
  // voices: one real chat is a DIFFERENT Matrix room per Beeper account (beeper.crossAccountChatKey's
  // header, measured live), so a chatId heard on `primary` names a room the `secondary` install is
  // not in. Posting it there is a room that does not exist, and it is exactly what removing kg's
  // TEMPORARY `beeper: { use: primary }` exposes: the names alone resolve OUTPUT to `secondary`
  // while INGEST stays on `primary`.
  //
  // WHERE THE FACT IS TAKEN, and why it is not re-derived. bridge-fanout already stamps
  // `from.connection` on every arrival — the one registration that still has the delivering bridge
  // in hand — but that stamp lives on the EVENT, and the reply path is handed a chatId and nothing
  // else (sender.open). So the SAME stamp is read here and kept per CHAT, which is the granularity
  // the reply actually needs: a chatId belongs to exactly one account, permanently.
  //
  // BOUNDED, FIFO, NEVER PERSISTED, and honest about all three: an evicted or never-heard chat
  // reads as UNKNOWN and the being's own outbound connection answers, which is precisely today's
  // behaviour. A fresh boot knows nothing until the first arrival — and a reply always follows one.
  const ARRIVAL_MAX = 500;
  const arrivalConnection = new Map();   // chatId -> the CONNECTION NAME the arrival was stamped with
  const rememberArrival = (chatId, name) => {
    const c = String(chatId ?? '');
    if (!c || !name) return;
    if (arrivalConnection.has(c)) arrivalConnection.delete(c);                                          // …re-insert so the busiest chats are the last evicted
    else if (arrivalConnection.size >= ARRIVAL_MAX) arrivalConnection.delete(arrivalConnection.keys().next().value);
    arrivalConnection.set(c, name);
  };
  // The recorder itself, over the FAN-OUT FACADE and never over a bare bridge — which is what
  // keeps a single-connection node not merely equivalent but IDENTICAL (bridge-fanout's own
  // promise, locked in tests/single-account-node.test.mjs). It is applied below only where the
  // facade actually exists, i.e. only where there is more than one connection to choose between;
  // with one, there is nothing to remember and nothing is wrapped. Same Proxy shape outboundOnly
  // uses, and its mirror image: that one takes the three inbound registrations AWAY, this one lets
  // onMessage through and notes what came past it.
  const remembering = (facade) => new Proxy(facade, {
    get: (t, k) => (k === 'onMessage'
      ? (cb) => Reflect.get(t, k, t)((msg) => { rememberArrival(msg?.from?.chatId, msg?.from?.connection); return cb(msg); })
      : Reflect.get(t, k, t)),
  });
  // ── IS THE EAR IN THIS CHAT? (operator 2026-09-13) ────────────────────────────────────────────
  // THE GATE ITSELF, asked once per message arriving on a PER-CHAT ear (perChatEars, above) and
  // nowhere else — the boot-time ear never asks it, pays nothing for it, and behaves exactly as it
  // did. It is the MIRROR IMAGE of the question makePeerMouth/routeLocally already asks about the
  // mouth, made of the same two primitives and no new ones: `selfIdentities()` on the EAR's bridge
  // says who the ear's account is (measured off the startup /v1/accounts payload, never declared),
  // and `chatHasParticipant` on the RECEIVING connection's own bridge — the only install that has
  // this room — says whether that account is in it. Both are cached, TTL'd, and free for a 1:1.
  //
  // UNKNOWN FAILS CLOSED, AND CLOSED HERE IS THE OPPOSITE OF THE MOUTH'S. `chatHasParticipant`
  // answers true | false | null(UNKNOWN). For the MOUTH, null reads as "not a member" so the ear
  // speaks — safe there, because the reply is going out either way and only the voice is at stake.
  // HERE null must read as "the ear IS present", i.e. DO NOT WAKE. The asymmetry is deliberate and
  // will look like a bug: waking on a guess risks the same human message being dispatched TWICE,
  // which is the single failure this whole rule exists to prevent, while the cost of the opposite
  // mistake is one message this node stays quiet in — recoverable, and visible in the log below.
  // An ear that cannot say who it is (no identities, or a read that threw) is the same UNKNOWN.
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
      if (present === true) return false;                     // the ear is here — ITS arrival of this same message is the one that dispatches
      if (present !== false) unknown = true;
    }
    if (unknown) {
      gateSays(`[bridge] '${name}' cannot read the roster of ${shortChatId(chat)}, so it cannot tell whether this node's ear is in it — and an unreadable roster is treated as PRESENT, because waking on a guess is how one message gets answered twice. '${name}' stays silent there.`, `unk:${name}:${chat}`);
      return false;
    }
    gateSays(`[bridge] ${shortChatId(chat)} is a chat this node's ear is NOT in, so '${name}' is the ear THERE and wakes on it — the only arrival of that message this node will ever get.`, `ear:${name}:${chat}`);
    return true;
  };
  // …AND THE WRAPPER THAT ASKS IT. outboundOnly's sibling, and deliberately not a second ingest
  // path: the connection RECEIVES exactly as an ear does and the arrival is dropped per message,
  // one decision at one place, rather than a parallel route into the spine that would have to be
  // kept in step with this one. onEdit/onMedia stay no-ops, as they are on any mouth: the wake is
  // decided on onMessage alone (bridge-fanout says the same, at the registration that stamps it),
  // an edit carries no `from` to decide anything about, and onMedia is a SAVE hook — letting it
  // through would persist attachments for every chat this gate then drops. The cost is named:
  // an attachment DM'd straight to this connection wakes with its voice TRANSCRIPT (that happens
  // inside the bridge, with or without a media gate) but its file is not copied into the chat's
  // folder.
  //
  // IN ARRIVAL ORDER, and that is not incidental. The gate is async where an ear's registration is
  // synchronous, and its two reads are cached — so a second message in a chat already asked about
  // resolves in microtasks while the first still waits on a roster GET, and the spine would enqueue
  // them backwards. Chaining the DECISIONS (never the turns: `cb` is called off the chain, so a
  // slow reply never delays the next arrival's gate) restores the order the port promises.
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
  // `ear` (operator 2026-09-10) is the INGEST half of the binding, decided by inboundConnections
  // above and passed in rather than re-derived: a bridge is cached by ENDPOINT, so this decision
  // is made ONCE per endpoint and the dial loop below is what guarantees the ear asks first.
  // Everything else this node holds is a MOUTH — it sends, and it wakes on nothing at all unless
  // it is a PER-CHAT ear, in which case it wakes only where this node's ear is absent (above).
  const bridgeForEndpoint = async (ep, { ear = false, name = null } = {}) => {
    const key = endpointKey(ep);
    if (!bridgeByEndpoint.has(key)) {
      const owned = ear && wakesOn(ep);
      // baseUrl/wsUrl are spread in ONLY when set: absent must leave startBeeperBridge's own
      // defaults standing, never an explicit undefined that would override them.
      const opts = { ...sharedBridgeOpts, beeperToken: ep.token, ...(ep.baseUrl ? { baseUrl: ep.baseUrl } : {}), ...(ep.wsUrl ? { wsUrl: ep.wsUrl } : {}), ...(ep.rediscover ? { rediscover: ep.rediscover } : {}),
        ...(ep.networks?.length ? { networks: ep.networks } : {}),
        ...(telegramPort ? { telegramBot: () => telegramPort.botIdentity?.() ?? null, telegramFriendPost: (p) => telegramPort.hearFriend?.(p) } : {}),
        ...(owned ? { floodBan: floodBanForEar(name ?? 'default') } : {}),   // a mouth ingests nothing: no new-chat burst check
        // THE 🎧 LISTENING MARK goes through the one placement boot's own lines use (`outbound`,
        // below — makeOutbound with the mouth), as a node line (`being` null), so it comes from the
        // mouth on its own copy (operator 2026-09-16). Read at call time, as speakingIdentities is:
        // `outbound` is built after the bridges, and a decode that starts before it exists gets no
        // mark (the chain logs why). Per connection, because the mark is placed while the note is
        // still being DECODED — before its arrival is stamped (`remembering`, above) — so after a
        // restart the chat would be unknown and the mouth could not find its room. The connection
        // that received the note holds that room, so it is recorded here first, into the same
        // record an arrival writes, as placeHeartbeatChat does for a send with no arrival.
        outboundFor: (chatId) => { rememberArrival(chatId, name); return outbound(null, chatId); },
        // The two-account voice echo is now dropped by SOURCE (sender ∈ mouth identities) before
        // whisper — the cross-bridge audio-hash fan it replaced is gone (beeper.mjs, 2026-10-13).
        earIdentities };   // the operator's account: excepted from "a reaction by a mouth is ours" (beeper.mjs _maybeEmitReactions)
      const port = sendGuard.wrap(await createBeeperBridgePort(opts, startBridge ? { start: startBridge } : {}));
      if (ep.networks?.length) log.line?.(`[bridge] connection ${name ? `'${name}' ` : ''}hears only accounts starting ${JSON.stringify(ep.networks)} (networks:) — every other network on it is dropped on arrival; sending is unaffected`);
      // A PER-CHAT ear: not one of the node's ears, but a connection allowed to be the ear of the
      // chats that ear is not in (perChatEars, above). Decided by NAME because that is what the
      // rules there are written in, and `owned` still wins — an endpoint that is already an ear
      // is never also a conditional one.
      const conditional = !owned && wakesOn(ep) && !!name && perChatEars.has(name);
      // Named at the ONE moment it is decided. Silent on a single-connection node, because there
      // the sole connection is the ear and this branch is never taken. The owner_node wording is
      // the line that has always been printed for that case and is left exactly as it was — it
      // says something more specific than "not an ear": another node IS the ear.
      if (!owned) log.line?.(!wakesOn(ep)
        ? `[bridge] connection is owned by node '${ep.ownerNode}' — this node sends on it, never wakes on it`
        : conditional
        ? `[bridge] connection '${name}' is a MOUTH on this node, and the EAR of every chat ${inboundConnections.map((n) => `'${n}'`).join(' / ')} is not in — a message arriving on it wakes something only where the ear's account is absent, so one message is never answered twice`
        : `[bridge] connection ${name ? `'${name}' ` : ''}is a MOUTH on this node, not an ear — it sends, and nothing arriving on it can wake anything`);
      // NOT counted as an ear (the double-answer warning below counts this set): a per-chat ear
      // cannot be half of a double answer — being silent wherever the ear is present is the whole
      // of what it is.
      if (owned) inboundOwned.add(key);
      // A tg:/http: chat asked of any Beeper connection is its limb's (no limb ⇒ the port itself).
      bridgeByEndpoint.set(key, makeLimbAwareBridge(owned ? port : conditional ? earWhereTheEarIsAbsent(port, name) : outboundOnly(port), ...limbPorts));
    }
    return bridgeByEndpoint.get(key);
  };
  // Construct exactly one bridge per ENDPOINT this node actually holds — the EARS it wakes on,
  // and every connection an agent SPEAKS on. On a node where no agent names a `use:` and the ear
  // is the mouth (every single-account node, and kg while it still carries `use: primary`) all of
  // these resolve to the SAME endpoint, so this constructs exactly one bridge, exactly as before.
  // …and remember WHICH CONNECTION each bridge was dialled for (operator 2026-09-08). The bridge
  // map is keyed by ENDPOINT (base_url + TOKEN) precisely so two connection names pointing at one
  // Desktop collapse to one instance — which also means the endpoint key cannot serve as the
  // connection's name downstream, and it carries a token, which must never reach an event or a
  // log. FIRST name wins, matching the collapse: two names on one endpoint are one ear.
  const connectionOfBridge = new Map();   // bridge instance -> the CONNECTION NAME it was dialled for
  // EARS FIRST, and the ordering is load-bearing twice over: bridgeForEndpoint decides
  // outbound-only ONCE per endpoint, and connectionOfBridge's first-name-wins must stamp an
  // arrival with the EAR's name rather than an outbound alias that happens to share the endpoint.
  // This loop is also the whole reason a declared `primary` no agent speaks on is now DIALLED —
  // before the split, an unspoken-on connection was never opened and therefore never heard.
  // NO BEEPER AT ALL (no limbs.beeper connection, no legacy token) but a Telegram or chatbox limb: the
  // limbs are this node's bridge and no Beeper bridge is built. Every other node builds what it always did.
  const beeperless = !!limbPorts.length && !declaredConnections.length && !tokenFor(null);
  for (const name of beeperless ? [] : inboundConnections) {
    const b = await bridgeForEndpoint(endpointFor(name), { ear: true, name });
    if (!connectionOfBridge.has(b)) connectionOfBridge.set(b, name);
  }
  // …then the MOUTHS — every agent's, and the node's own default mouth (node-level sends ride it
  // even when no agent does). Each adds a bridge only if its endpoint is not already open.
  for (const name of beeperless ? [] : new Set([...Object.keys(agents()).map((being) => outboundOf(being)), defaultConnection])) {
    const b = await bridgeForEndpoint(endpointFor(name), { ear: false, name });
    if (!connectionOfBridge.has(b)) connectionOfBridge.set(b, name);
  }
  const defaultBridge = beeperless ? makeLimbAwareBridge(limbPorts[0], ...limbPorts.slice(1)) : bridgeByEndpoint.get(endpointKey(endpointFor(defaultConnection)));   // this node's DEFAULT MOUTH (the connection, not any being's), and what outboundConnectionFor(null, …) resolves to whenever that mouth can reach the chat
  // INBOUND ON EVERY CONNECTION (operator 2026-09-02), closing the gap the multi-connection work
  // left open: outbound has been per-connection since 2026-08-30, but the spine registered
  // onMessage/onEdit/onMedia on the DEFAULT bridge alone, so a message arriving on any other
  // connection woke nothing. With two Beeper Desktops on one machine that is the difference
  // between "E hears on Rodz and replies as Rodz, locally" and a cross-node relay round trip.
  //
  // Outbound is untouched — the facade delegates everything that is not an inbound registration
  // to defaultBridge — and a node with ONE connection gets that bridge back identically, not a
  // wrapper. See bridge-fanout.mjs for why wasSentByUs must ask every connection (it is the echo
  // gate, and it is per-ACCOUNT) and why nothing here deduplicates.
  // …and WHICH CONNECTION HEARD WHICH CHAT is read off that same stamp (rememberArrival, above),
  // so a reply the peer mouth cannot place goes back out the ear it came in on. Only where there
  // is a choice: with one connection the facade IS the bridge and nothing wraps it.
  // A limb (Telegram, the chatbox) is an ear like any connection: its arrivals take the same intake
  // (spine enqueue). Unnamed in connectionOfBridge, so they carry no connection stamp.
  const fanned = fanoutInbound(defaultBridge, [...bridgeByEndpoint.values(), ...limbPorts], connectionOfBridge);
  const bridge = bridgeByEndpoint.size > 1 ? remembering(fanned) : fanned;
  // ── WHICH CONNECTION AN OUTBOUND INTO *THIS CHAT* RIDES (operator 2026-09-11) ─────────────
  // *"self doesn't have mouth. if mouth is available always use mouth."* ONE rule for every
  // outbound this node places, with no exception for the node's own announces: the being's mouth
  // (outboundOf) speaks whenever it CAN REACH the chat; when it cannot, the connection the chat
  // actually LIVES ON does. The reachability test is not a guess: a chatId is a Matrix room on an
  // ACCOUNT, so two connection names declaring the same `account:` see the same rooms under the
  // same ids (the operator's `primary` and `primary_gui` — one account, two Desktop installs —
  // which is exactly why the ear dedup above refuses to claim both), while a DIFFERENT account
  // cannot address the chat at all: posting there is not the wrong voice, it is a room that does
  // not exist.
  //
  // FAIL TOWARD THE CHAT'S OWN CONNECTION. Not provably the same account (either side undeclared)
  // ⇒ the chat's connection wins, because that one is guaranteed to reach it and the mouth is not.
  //
  // A NODE-LEVEL SEND ASKS THE SAME QUESTION and gets it the same way — it carries no being, so
  // outboundOf hands back this node's DEFAULT mouth and the rest of the rule runs unchanged. There
  // is no second path and no special case for it; see goDown / the boot announce / the STOP
  // confirmation below, which pass `null` where a reply passes a being.
  //
  // AND THE MOUTH IS STILL THE MOUTH. An agent's `use:` still names it, still decides which
  // bridges are dialled, and is still what the peer mouth is offered against — the peer link is
  // how a reply reaches the OTHER account's view of a chat (by name and members,
  // src/shell/peer-mouth.mjs), and it is untouched by this.
  // accountOf is declared with the ear rules above — the same declared-account fact answers this
  // direction and the ear's, so there is one definition of what an account is, not two.
  const reachesTheSameChats = (a, b) => a === b || (!!accountOf(a) && accountOf(a) === accountOf(b));
  // WHICH CONNECTION A CHAT LIVES ON — THREE SOURCES FOR ONE FACT, none of them a guess:
  //   · the ARRIVAL stamp (rememberArrival, above): a chat this node HEARD is a room on the
  //     connection that heard it, permanently — a chatId belongs to exactly one account.
  //   · THE SELF CHAT (selfChatId, above — `networks.whatsapp.admin_chat_ids[0]`), declared in this
  //     node's OWN config as the operator command channel. A command channel is by definition a
  //     chat this node HEARS, so that id was minted by the install this node's EAR is: it is a
  //     room on the ear whether or not anything has arrived yet.
  //   · THE ADVICE CHANNEL (`advice_channel`, config/config-schema.mjs), declared in this node's
  //     own config as the chat E's /ask posts to AND the operator answers in (operator
  //     2026-09-11). The same kind of fact as the Self chat, and true for a sharper reason:
  //     src/spine/advice.mjs routes the answer home by matching the operator's quote-reply
  //     against the message id postStatus handed back, and an inbound only ever arrives on an EAR
  //     (every other connection boot opens is outbound-only, or a PER-CHAT ear that hears only
  //     what the node's ear is absent from — and the advice channel is a chat the ear is in, by
  //     the same argument the Self chat is). An ask posted anywhere else is unanswerable by
  //     construction — the ids belong to another account,
  //     in another Matrix room. It is matched AS CONFIGURED, because the schema allows a chat
  //     NAME as well as a raw room id and a name is not something the arrival map could ever
  //     hold: the declaration is the only thing that can answer for that form.
  // The second source is what makes the BOOT ANNOUNCE resolvable. It fires before the first
  // message of the process, so the arrival map is necessarily empty and no fallback that waits for
  // an arrival could ever fire for it — but reachability is answered from the account a connection
  // DECLARES, not from history, so nothing has to have happened yet.
  // Several ears ⇒ the first, the same tie-break inboundOf makes. A legacy node whose one ear is
  // the unnamed `null` connection reads as UNKNOWN here and answers with its mouth, which is that
  // same single bridge.
  //
  // ANYTHING ELSE IS UNKNOWN and the mouth answers, exactly as before: a synthesized turn, a
  // heartbeat, the shell surface, a chat only the mouth's account is in and nothing has arrived in
  // (a mouth is deaf to it, so it never reaches the arrival map and must not be dragged onto the
  // ear). A chat a PER-CHAT ear really HEARD is not that case: it is stamped like any arrival, and
  // the connection that heard it is the only one that has the room — which is the right answer.

  // The declared advice channel, read the SAME way src/spine/advice.mjs reads it (getConfig() →
  // `advice_channel`, trimmed, empty ⇒ unset) so the two can never disagree about what the
  // channel IS while agreeing about where it lives.
  const adviceChannelDeclared = () => { const c = getConfig()?.advice_channel; const s = c == null ? '' : String(c).trim(); return s || null; };
  // …and it hands back the PROVENANCE with the name, because the log line below has to say which
  // of the three facts answered — one is measured and two are read off the config, and an
  // operator chasing a line that came out of an unpinned account needs to know which.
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
    // Never silent: an operator reading a line that came out of an account they did not pin has
    // to be able to find out why — and WHICH of the three facts above answered it, because one is
    // measured and the other two are read off the config. Once per chat: this fires on every
    // frame otherwise.
    const told = `${chatId}→${mouth}`;
    if (!toldAboutHome.has(told)) {
      if (toldAboutHome.size >= ARRIVAL_MAX) toldAboutHome.clear();
      toldAboutHome.add(told);
      log.line?.(`[bridge] ${shortChatId(chatId)} is a chat on '${home}' (${holder.why}) and '${mouth}' is a different Beeper account — THIS id names a room only '${home}' has, so anything addressed by it goes out on '${home}'. A reply is not addressed by it: the mouth resolves its OWN room for this chat first (the [mouth] lines say whether it could), and this is where it lands when it cannot.`);
    }
    return home;
  };
  // ── …AND WHICH CONNECTION IS THE MOUTH WHEN IT IS A DIFFERENT ACCOUNT (operator 2026-09-12) ──
  // *"whatever it is, if secondary is present it should be used as mouth."* The line above is the
  // FALLBACK answer — correct for anything addressed by the arrival's own chat id, and wrong as a
  // final word on a REPLY, because the mouth's account has its own id for the same real chat when
  // it is in it. This names the connection that has to be asked, and makePeerMouth does the
  // asking (its header carries the measurement and the failure modes).
  //
  // IT IS EXACTLY THE BRANCH ABOVE. Same mouth, same holder, same reachability test — so there is
  // one definition of "the mouth is elsewhere" and two things done with it: fall back here,
  // translate there. A chat this node cannot place, a one-connection node, and two connections on
  // ONE account all answer null, because for all three the mouth already speaks with the id it
  // was handed and there is nothing to translate.
  const localMouthFor = (being, chatId) => {
    const mouth = outboundOf(being);
    const home = connectionHolding(chatId)?.name ?? null;
    if (home == null || reachesTheSameChats(home, mouth)) return null;
    const b = bridgeByEndpoint.get(endpointKey(endpointFor(mouth)));
    return b ? { name: mouth, home, bridge: b } : null;
  };
  // rawBridgeOf(being, chatId): the RAW (non-shell-aware) bridge that outbound rides. The second
  // argument arrives from sender.mjs's makeOutbound, the ONE outbound resolver. A caller with no
  // chat in hand passes none and gets the being's own connection — but "no chat in hand" turned out
  // to name nobody: the limbs (reply-actions) and the media attach (spine) were listed here as such
  // and BOTH hold `ev`, so both were handing back the mouth for a room only the ear has and their
  // sends were dropped (2026-09-12 → 2026-09-14). Every remaining caller that passes none genuinely
  // has no chat — a node-level announce before the first arrival, a heartbeat, the console.
  // Fallback to the default `bridge` is defensive only — every being in agents() was already
  // enumerated above, so this should never miss.
  const rawBridgeOf = (being, chatId = null) => bridgeByEndpoint.get(endpointKey(endpointFor(outboundConnectionFor(being, chatId)))) ?? defaultBridge;

  // ── ONE MENTION, TWO ANSWERS (operator 2026-09-07) ────────────────────────────────────────
  // A node that wakes on more than one connection hears a chat BOTH its accounts are in twice —
  // one real group is a different room per account, and nothing deduplicates them (deliberately;
  // see bridge-fanout.mjs). A DECLARED handle is unconditional, so both arrivals resolve to the
  // same agent and the chat gets two answers from two visibly different numbers. That is the same
  // live bug wakeTokens' header records across two SPINES, now reachable inside one.
  //
  // `fallback_handle`'s `unless_present` is what makes exactly one arrival answer, and it does NOT
  // cover an agent's declared handles: a token in `handles:` beats a fallback for the same token
  // (router.mjs's second pass), which is precisely what a naive merge of two nodes' configs
  // produces — the guarded handle becomes an unconditional one and the guard goes quiet.
  //
  // A WARNING, NEVER A REFUSAL. Two accounts that never share a chat is a legitimate node and this
  // must not stop it booting; nor can boot know which chats they share. It names the agent and its
  // handles so the line is actionable without opening the config. No token value is logged —
  // connection COUNT only, never a token, and the remedy names a phone number the operator already
  // has rather than any secret.
  if (inboundOwned.size > 1) {
    for (const [name, agent] of Object.entries(agents())) {
      if (!agent || typeof agent !== 'object' || name.startsWith('_')) continue;
      // The agent's UNCONDITIONAL vocabulary, through THE one rule. `handles: []` yields nothing —
      // an agent addressable by nothing cannot double-answer — and a purely guarded agent (every
      // token under fallback_handle) never appears here either, which is the shape being advised.
      const unconditional = wakeTokens(name, agent);
      if (!unconditional.length) continue;
      log.line?.(`[router] '${name}' wakes on ${unconditional.map((h) => `@${h}`).join(' ')} unconditionally and this node wakes on ${inboundOwned.size} connections — in any chat two of its accounts are both in, ONE mention wakes it TWICE and the chat gets two answers. To make exactly one answer, move those handles into fallback_handle: { handle: [...], unless_present: <one of this node's own account numbers> } — the account whose number you name is the one that answers, and the other stays silent wherever the two share a chat.`);
    }
  }

  // Persist incoming attachments into the chat's media/ folder + surface them to E.
  // For a video: keyframes (ffmpeg) + audio transcript (via the same chain) — Route A.
  const media = createMedia({ contacts, io, transcribe: tx.transcribe, resolveTranscriptionService: tx.resolveTranscriptionService, transcribeCfg: tx.cliCfg, onLog: (m) => log.line?.(`[media] ${m}`) });
  // radio relay (createRadioNoteRelay, above) piggybacks on the SAME onMedia callback to stash
  // a voice note's already-downloaded local path — see that function's header for why it needs
  // both this AND the spine's ev, and how the two are correlated. gate: sendGuard.gate — the SAME
  // node-wide outbound ceiling the echo (echoGate, above) and every port send already go
  // through; a note reaching the station counts as an outbound message, never a second budget.
  const radioRelay = createRadioNoteRelay({ resolveConvRoom, getConfig, gate: sendGuard.gate, onLog: (m) => log.line?.(`[radio] ${m}`) });
  // A topic's first file is saved where its first line runs (commands.forkTopic).
  const onMediaSaved = async (m) => {   // a resumed voice note's audio too (background resume)
    radioRelay.noteMedia(m);
    try { await commands.forkTopic({ surface: surfaceOf(m?.network), chatId: m?.chatID, chatName: m?.chatName }); } catch { /* commands not built yet */ }
    return media.save(m);
  };
  bridge.onMedia(onMediaSaved);

  // The operator-console LIMB (plans/2607191835-SHELL-LIMB-S1-PLAN.md Phase 1, direction
  // inverted 2026-08-26): a second SURFACE, SERVING ws://127.0.0.1:23375 and holding it from
  // boot, into which the external editor dials as a client. Its inbound feeds the SAME pipeline
  // (wired below, after the spine exists) and its command replies route back over the seated
  // editor's socket (see the routed `send` handed to createCommands). A dumb pipe — no command
  // logic here.
  // The SAME per-NODE bridge-signature layers the beeper bridge received (above) — so a persona
  // reply rendered to the operator console is wrapped byte-identically to one rendered to Beeper
  // (ONE path, operator 2026-07-25). Default '' → nothing added, exactly like the beeper side.
  // Wrapped by the SAME send guard as the beeper limb (never a second one): a shell-owned chat
  // routes to this port and would otherwise leave the node unregulated — "any limb", operator
  // 2026-07-26. The wrap is a Proxy precisely so this port's `isConnected` GETTER stays live.
  // THE PERMANENT SHELL HEADER (operator 2026-07-27, computeShellHeader above): computed HERE,
  // the ONE place config is read for this feature — the editor never touches config.yaml.
  const shellHeaderAt = (currentRoom) => computeShellHeader({ nodeName: node_name, agents: cfg.agents, currentRoom });
  const shellHeader = shellHeaderAt();
  // The watchers, built before the router that consults them. Ports come from the agents block
  // and nowhere else, so a node declaring no unless_peer_alive builds none and probes nothing.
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

  // THE MOUTH LINK (operator 2026-09-05), read ONCE, here, like every other config-fed option —
  // the limb and the sender never read config themselves. ABSENT (every ordinary single-account
  // node) ⇒ null ⇒ no receiver is constructed, a /peer dial to this node's console is refused on
  // the spot, and the reply path is handed no mouth at all: not one line of this feature runs.
  const mouthLog = (m) => log.line?.(`[mouth] ${m}`);
  const peerSpine = peerSpineFrom(cfg, mouthLog);
  // THE RECEIVING HALF: the handler the console limb calls for a `say: post` frame off an
  // AUTHENTICATED peer connection. It resolves the cross-account chat key against THIS account's
  // own chats and posts the text VERBATIM — postVerbatim, not send, because the line arrived from
  // the other spine already wrapped and signed by the brain that wrote it (beeper-port.mjs).
  const mouthReceiver = peerSpine ? createMouthReceiver({
    listChats: (o) => bridge.listChatsRaw(o),
    post: (chatId, text) => bridge.postVerbatim(chatId, text),
    // THE REPLY TRAIN's target on this account: the UNWRAPPED stream, for exactly the reason
    // postVerbatim above is unwrapped — every frame of it was written and signed by the peer.
    // Send-guarded like any other stream this node opens (one 'message' for the placeholder, the
    // edits on the 'edit' budget), because `bridge` here is the wrapped port.
    startStream: (chatId, init) => bridge.startStreamVerbatim(chatId, init),
    // THE REACTION VERB's two reads on this account (operator 2026-09-07): its own copies of the
    // chat's recent messages — the peer names one by CONTENT, because no id crosses the link — and
    // the same `react` primitive the /react limb and the steer ack already use. Ungated by the
    // send guard on purpose, exactly as every other reaction is (src/loop-guard.mjs: a reaction carries no
    // text and is not a line in a chat).
    listMessages: (chatId) => bridge.listMessagesRaw(chatId),
    react: (chatId, msgId, emoji) => bridge.react(chatId, msgId, emoji),
    accounts: peerSpine.accounts,
    onLog: mouthLog,
  }) : null;
  if (peerSpine) mouthLog(`offering the mouth link on this node's console — a peer spine on :${peerSpine.consolePort} may speak through it, and replies in chats its account is in will be said by it`);

  // THE BEING LINK (operator 2026-09-26: "granting a sandbox being to execute any arbitrary
  // command through the spine (operator's account) defeats the purpose of the sandbox. so it seems
  // for now only the browser"). ONE instance, handed to the two places that must agree on it: the
  // brain, which mints a per-session secret for every BOXED session it opens, and the console limb
  // below, which accepts exactly those secrets on /being. The one request it serves is /chrome's
  // own launch path (commands.startBrowser) — read at call time, because `commands` is built
  // further down and no being can dial before shellPort.start(), at the very end of boot.
  const beingLink = createBeingLink({
    port: shellPortFrom(cfg),
    startBrowser: (conversation) => commands.startBrowser(conversation),
    chromeClientFor: (conversation) => commands.chromeClientFor(conversation),
    conversationOf: async (who) => commands.browserConversationOf(who.surface, chatIdForEntity(await _loadState(), `${who.surface}/${who.slug}`)?.chatId ?? who.slug),
    // browser login → the SAME auto-login limb /login calls (requestLogin, defined below); read at
    // call time, like startBrowser above, since no being can dial before boot finishes.
    requestLogin: (site, o) => requestLogin(site, o),
    resolveConfig: configResolver.configFor,   // privileged_browser, per conversation
    nativeWebSocket: cfg.shell?.being_native_websocket !== false,
    send: (who, args) => beingSend({ who, args }),   // send <chat>: the recorded send API (beingSend, below)
    remotes: () => readRemoteBeings(getConfig()),   // remote_beings: beings on other nodes, over ssh
    phone: appPhone && ((who, cap, args) => appPhone.ask({ being: who.being, cap, args })),   // phone <cap>: limbs.app.phone.beings
    onLog: (m) => log.line?.(`[being] ${m}`),
  });

  const shellPort = sendGuard.wrap(createShellPort({
    wakeWords,
    addressWithoutAt,                     // same switch, same route — the shell gate and the beeper gate move together
    bridgeSignatureOpen: cfg.bridge_signature_open ?? '',
    bridgeSignatureClose: cfg.bridge_signature_close ?? '',
    nodeName: node_name,                  // same structural layer — a shell frame is a surface send too
    // The SHELL TOKEN (config `shell.token`), read HERE like every other config-fed option and
    // handed in — the limb never reads config itself. Without it the limb refuses to SERVE at
    // all: an unauthenticated 127.0.0.1:23375 is dialable by any local account (the sandboxed
    // CLI accounts included) and a frame from it would be dispatched as the AUTHORIZED operator
    // — `/upgrade` and all (src/shell/auth.mjs). Fail closed, never auto-generate.
    token: shellTokenOf(cfg),
    // The console PORT (config `shell.port`), read here for the same reason the token is:
    // the limb never reads config. Absent ⇒ shell-port's SHELL_WS_PORT (23475 since 2026-09-11,
    // when 23375 turned out to sit inside the range Beeper takes its next free port from).
    // It exists so a SECOND spine can run on this machine — Session 0 and Session 1 cannot
    // both bind one port, and that collision was the only thing making two spines impossible.
    port: shellPortFrom(cfg),
    header: shellHeader,
    // THE MOUTH HANDLER (above). Null on every node with no peer_spine, which is what makes the
    // limb refuse a /peer dial outright — exactly as it did before this feature existed.
    onPeerSay: mouthReceiver,
    // THE BEING LINK (above). Always handed: a /being dial is answered only for a secret this
    // spine minted, and a node with no boxed session has none live, so every dial is refused.
    onBeing: beingLink,
    onLog: (m) => log.line?.(`[shell] ${m}`),
  }));
  // A chat the console or a limb (tg:, http:, app:) owns: never a Beeper connection's.
  const limbOwns = (c) => shellPort.owns(c) || limbPorts.some((l) => l.owns(c));

  // THE SPEAKING HALF, built after the limb because it asks the limb which chat ids are the
  // console's (a shell/room id is not a Beeper chat and is never routed). Handed to createSender
  // below — the ONE place the mouth decision is made.
  // rawBridgeOf, not the frozen `bridge` (operator 2026-09-11): route()'s two roster reads are
  // about ONE room, and a room lives on one account (see makePeerMouth's header). The RAW
  // resolver, not the shell-aware one, because these are reads and the shell-aware facade only
  // wraps send/startStream/postStatus — and route() refuses a console-owned chat before it asks
  // anything at all.
  //
  // …and `localMouth` (operator 2026-09-12) is the OTHER transport the same mouth can use: a
  // connection THIS node holds, on the other account. Handed over only when this node actually
  // holds two accounts — otherwise it could never answer, and a mouth that can never answer must
  // read as ABSENT (a one-connection node still gets `peerMouth === null`, which is what turns
  // the whole feature off for it).
  const localMouthAvailable = [...connectionOfBridge.values()].some((a, i, all) => all.some((b, j) => j !== i && !reachesTheSameChats(a, b)));
  // mouthRoomFor/rememberMouthRoom (operator 2026-10-12): the super/side-room main↔second mapping,
  // read from and healed onto the SAME conversations-state the router/gating share (no second store).
  // The read is one load per routed reply; the write only when a cold alias just got its first id
  // (setAliasMouthChat returns the same state otherwise, so writeState is skipped).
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

  // Shell-aware bridge facade (makeLimbAwareBridge with the shell, top of file; the tg: routing is
  // already inside each bridge, from bridgeForEndpoint): the STREAMING senders
  // (E's persona sender + the brain-member relay sender) render through their injected
  // `bridge`, which was the raw beeper bridge — so a streamed @e / @member reply on a
  // shell-owned chat streamed to Beeper and never reached the editor. Handed as `bridge` to
  // BOTH createSender calls below; the beeper path for non-shell chats is untouched.
  // ONE facade per distinct bridge (operator 2026-08-30): a being on ANY connection must still
  // redirect to a shell-owned chat, not just the default one. shellAwareBridge (the default
  // connection's facade — the same object mesh/memberSender rode before this change) is this
  // map's default-mouth entry; shellAwareBridgeOf mirrors rawBridgeOf's per-being lookup.
  const shellAwareBridgeByEndpoint = new Map([...bridgeByEndpoint].map(([key, b]) => [key, makeLimbAwareBridge(b, shellPort)]));
  const shellAwareBridge = beeperless ? makeLimbAwareBridge(defaultBridge, shellPort) : shellAwareBridgeByEndpoint.get(endpointKey(endpointFor(defaultConnection)));
  // …and it asks the SAME question rawBridgeOf does (outboundConnectionFor, operator 2026-09-11):
  // the reply path asks this one, so this is the resolver that actually puts a locally placed
  // reply back out the connection the chat lives on. The STOP confirmation (stopSwitch.pull, far
  // above) asks it too, with `null` for the being — it is a node-level send and there is no second
  // rule for those. A shell-owned chat is neither in the arrival map nor the Self chat (the
  // console does not arrive on a Beeper connection), so it resolves UNKNOWN, rides the default
  // mouth's facade, and is redirected to the console by that facade exactly as before.
  const shellAwareBridgeOf = (being, chatId = null) => shellAwareBridgeByEndpoint.get(endpointKey(endpointFor(outboundConnectionFor(being, chatId)))) ?? shellAwareBridge;

  // ── BOOT'S OWN LINES GO THROUGH THE ONE PLACEMENT (operator 2026-09-16) ─────────────────────
  // *"every output of the spine comes through the mouth."* A command reply, the lifecycle lines
  // (↻ going down, ✅ back up / started), the STOP confirmation and the Self alert rode
  // `rawBridgeOf`/`shellAwareBridgeOf` — the connection HOLDING the chat, which is the ear for every
  // chat the ear heard. Right for the Self-DM (the mouth is not in it), wrong in any chat the mouth
  // IS in: the operator's own account answered his command. Each is now ONE send said through
  // makeOutbound `say` — the mouth's own room where it can reach the chat, else this chat's own
  // connection, and a mouth that cannot say it falls back here loudly — the placement /reply takes,
  // and the one a heartbeat's post already took (heartbeatSay, below, which shares this helper).
  // `being` is null for a node line (the default mouth), the being for a heartbeat turn's reply.
  // Shell-owned chats: the shell-aware resolver, and route() refuses them before asking anything.
  // The bridges' 🎧 listening mark reacts through it too (`outboundFor`, bridgeForEndpoint above).
  const outbound = makeOutbound({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, peerMouth, onReacted: (r) => appReacted(r), onLog: mouthLog });
  // A chat nothing has arrived in since boot is placed first (placeChat: a no-op once known, on one connection, or for a bot id).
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

  // --- lifecycle announce: "restarting…" to Self before exit, "back up! <commit>"
  //     on the next boot. The bounce is otherwise invisible to the operator. ---
  const sidecar = join(EGPT_HOME, 'state', 'restart-announce.json');
  // Where each daemon-held session last ran, for the next spine's adoption (the meta the daemon holds says where it started).
  const heldFile = join(EGPT_HOME, 'state', 'cli-held.json');
  const KIND_OF = { 43: '/restart', 42: '/upgrade', 44: '/rewind', 45: '/standdown', 46: '/upgrade full' };
  const gitOut = (args) => { try { return spawnSync('git', args, { cwd: process.cwd() }).stdout?.toString().trim() || ''; } catch { return ''; } };
  const shortSha = () => gitOut(['rev-parse', '--short', 'HEAD']) || '?';
  // A lifecycle line goes to the announce chat (announceChatId, above) AND to log_to_group when that is
  // set (operator 2026-11-03: "can you fix so that it shows in the log channel?"), once when they are the
  // same chat. Either may be absent. The log copy rides noticeToChannel, the audit's own resolve + post.
  const sayLifecycle = async (chatId, text) => {
    if (!text) return;   // blanked in system_messages: the line is not posted, to either place
    const group = declaredChannel('log_to_group') ? await resolveConfiguredChat(declaredChannel('log_to_group')) : null;
    await Promise.all([
      chatId ? sayOnce({ chatId, text, what: 'announce' }) : null,
      group && !(chatId && group.chatId === chatId) ? noticeToChannel({ configKey: 'log_to_group', text, what: 'announce', tag: 'announce' }) : null,
    ]);
  };
  // The going-down half, unchanged: the sidecar the NEXT boot reads back, the capped "↻ …" line,
  // then the exit itself.
  async function goDown(code, { drained = false } = {}) {
    const selfDm = announceChatId();   // the lifecycle announce target (above): Self, else the first admin chat
    try { await mkdir(join(EGPT_HOME, 'state'), { recursive: true }); await writeFile(sidecar, JSON.stringify({ chatId: selfDm, origin: originChat, kind: KIND_OF[code] ?? '?', preSha: shortSha(), pid: process.pid })); } catch {}
    // best-effort going-down — names the PID going down (capped so a slow POST can't wedge the
    // exit). Said through the one placement (sayOnce, above, 2026-09-16): the mouth, in its own room,
    // where the Self chat is one it is in; otherwise the connection holding it — never the default
    // `bridge`, because the Self-DM is a room on this node's EAR and where the mouth is another
    // Beeper account that id does not exist there (operator 2026-09-11).
    // The failure is SAID rather than swallowed: a restart line that never landed leaves the
    // operator watching a silent chat, and this is the last thing the process does.
    // 42/43 leave the daemon's sessions running: the line names the background work that carries on.
    const kept = cliHost && (code === UPGRADE_EXIT_CODE || code === 43);
    const carryOn = kept ? liveBackground().filter((t) => !t.ambient && !t.parentTaskId) : [];
    const details = carryOn.length ? ` · background work carries on: ${workOf(carryOn, null, labelOf).join('; ')}` : '';
    try { await Promise.race([sayLifecycle(selfDm, logMsg('going_down', { kind: KIND_OF[code] ?? 'restart', pid: process.pid, details })), new Promise((r) => setTimeout(r, 3000))]); }
    catch (e) { log.line?.(`[announce] could not post the going-down line (${e?.message ?? e}) — leaving anyway`); }
    // Lines were still taken while that was said: their turns end before the process does.
    if (drained && !restartForced) await new Promise((done) => { spine.drainForRestart(done, { onWait: publishDraining, background: false, lines: true, purpose: 'leaving' }); });
    try { await unlink(drainingFile); } catch { /* no drain was published — the usual case */ }
    if (kept) {
      try { await writeFile(heldFile, JSON.stringify(Object.fromEntries(pool.stats().keys.map((k) => [k, brain.convOfKey(k)])))); }
      catch (e) { log.line?.(`[cli-host] could not write ${heldFile} (${e?.message ?? e}) — adopted sessions wake where they started`); }
    }
    exit(code);
  }
  // ONE BRANCH, HERE, because this is where BOTH ways a lifecycle command arrives converge: the
  // ingest box below, and a command typed in Self (commands.mjs dispatches on the same
  // lifecycleExit and leaves through this same injected `exit` seam).
  //
  // 43/42 WAIT (operator 2026-09-28, verbatim: "yes, restart should wait for turns in
  // progress" — after a deploy killed being Ken's live turn on kg): the spine's restart drain
  // (spine.mjs drainForRestart) keeps SERVING while it waits, calls back at the first moment no
  // turn is in flight — at once when none is; `force` skips the wait — and goDown then runs unchanged. What it publishes while waiting goes to state/draining.json
  // for setup/upgrade.ps1. A second /restart or /upgrade during the drain starts no second one, but
  // an /upgrade arriving during a /restart's drain makes it leave as the /upgrade (42 outranks 43):
  // otherwise the pull that deploy is waiting for would silently never happen. 44 still leaves on
  // the spot: /rewind is the way back FROM bad code, and waiting on a turn that code is writing
  // would defeat it.
  //
  // 45 (/standdown, operator 2026-10-22) drains the same way, and only while the Session 1 daemon
  // waits for this profile (state/s1.claim): turns in flight finish (force: not even those),
  // background work is never waited for — it ends with this daemon's sessions. 42 outranks 45 (the
  // pull must still happen; the daemon holds off after it), 45 outranks 43.
  let restartCode = null;   // the code a pending restart drain leaves with
  let restartForced = false;
  // temp → rename, the ingest box's own rule for its writers: upgrade.ps1 never reads half a file.
  const publishDraining = async (rec) => { await writeFile(`${drainingFile}.tmp`, JSON.stringify(rec), 'utf8'); await rename(`${drainingFile}.tmp`, drainingFile); };
  let originChat = null;    // chat a lifecycle command was typed in (null: ingest); persisted in the sidecar for the result line
  let beeperUpdate = null;  // /update beeper (created below, real node only)
  const OUTRANKS = { 46: 4, 42: 3, 45: 2, 43: 1 };
  // One-line ack in the chat that issued the command; the lifecycle lines stay where they land.
  const ackIssuer = (chatId, text) => chatId ? sayOnce({ chatId, text, what: 'announce' }).catch((e) => log.line?.(`[announce] ack: ${e?.message ?? e}`)) : null;
  async function announceAndExit(code, { force = false, chatId = null } = {}) {
    if (chatId != null && OUTRANKS[code]) originChat = chatId;
    const kind = KIND_OF[code] ?? 'restart';
    if (code === 45 && session1) { log.line?.('[standdown] this spine runs in Session 1 — nothing to hand over to; ignored'); return; }
    if (code === 45 && !successorWaiting()) { log.line?.('[standdown] no Session 1 daemon waits for this profile (state/s1.claim is free) — ignored'); return; }
    // A Beeper update in progress finishes first: its tool runs as this spine's child.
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
        force,                         // /restart force: wait for nothing
        background: code !== 45,       // /standdown: background work is not waited for
      });
      try { await Promise.race([ackIssuer(chatId, `↻ ${nodeName()}: ${kind} — ${waiting ? `waiting for ${waiting} to finish, then restarting` : 'restarting now'}`), new Promise((r) => setTimeout(r, 3000))]); } finally { acked(); }
      return;
    }
    await goDown(code);
  }
  // Leaving while Session 1 waits: the Session 0 daemon holds off and ends every session it holds, so
  // each being whose background work ends says so first (capped, like the going-down line). A
  // /standdown whose successor let go while it drained stays.
  async function leave(code) {
    const handingOver = !session1 && successorWaiting();
    if (code === 45 && !handingOver) { restartCode = null; log.line?.('[standdown] Session 1 let go of the profile while this spine drained — staying'); return; }
    if (handingOver) await Promise.race([spine.noteStoppedBackground(), new Promise((r) => { setTimeout(r, 5_000).unref?.(); })]);
    await goDown(code, { drained: true });
  }

  // THE DAEMON HOLDS EVERY CLAUDE SESSION when it can (src/cli-host.mjs): spawned through it, held by
  // it across a spine restart, adopted back below. `meta` is what the next spine adopts it with — the
  // pool's own facts, where it last ran, and the being-link secret its environment already carries.
  // codex/pi/llama are not held: they end with the spine and resume by id, as before.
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
    // Eviction is memory-based (operator 2026-11-08), built into the pool. Optional: warm.max (a
    // backstop), warm.idle_ttl_ms / idle_ttl_by_class (timers, -1 = off by default); a conversation's
    // own `warm: { idle_ttl }` beats the class TTL (brainpool, per run).
    max: cfg.warm?.max ?? Infinity,
    memory: warmMemory,
    idleTtlMs: parseIdleTtl(cfg.warm?.idle_ttl_ms) ?? -1,   // fallback for any unlisted class ("30m" parses like a class TTL)
    idleTtlByClass: warmTtlByClass(cfg, (m) => log.line?.(`[warm] ${m}`)),
    // A background task a being started finished with no turn in flight: wake it where that key last ran.
    onBackgroundDone: async (key, info) => {
      const conv = taskChats.convFor(key, info?.taskIds);   // the chat the task was spawned in
      if (!conv) { log.line?.(`[warm] ${key}: background task finished, but no conversation ran on that key — nobody to wake`); return; }
      taskChats.done(key, info?.taskIds);
      if (spineLate) await placeChat(conv.chatId, `[wake] ${conv.being}`);   // nothing may have arrived in it since boot
      return spineLate?.wakeOnBackground({ ...conv, ...info });
    },
    onTaskStart: (key, tasks) => taskChats.started(key, tasks),
    keepWarm: (key) => brain.keepsWarm(key),
    onLog: (m) => log.line?.(`[warm] ${m}`),
  });

  // A stranger's new 1:1 is created with its stranger agent as the conversation's owner, on: the
  // ONE seed, read by the transcript (which writes it) and the router and gate (a line earlier).
  // A chatbox session's is its client's being, which any visitor may wake there (allowed_users), and
  // no public commands (commands read it, a line earlier too). With a team topic it is `mention`: the
  // visitor's every line addresses it (http.mjs replyToBeing), the team's only when they name it.
  // An app chat's (app:<being>) is its being, on. A guest's (API v1.0) too, held to its folder (reader, sandboxed: the
  // box once its level is raised), no public commands; a DM's: every being so held, none its owner.
  const strangerSeedOf = (ev) => {
    if (ev?.surface === 'app') {
      const at = appChatOf(ev.chatId);
      if (at?.dm) return { agents: Object.fromEntries(Object.keys(agents()).filter((k) => isLocalAgent(k, agents()[k])).map((k) => [k, { ...GUEST_SEED }])), public_commands: [] };
      const b = at && !at.door ? appBeingOf(at.being) : null;
      if (!b) return null;
      return at.guest ? { agents: { [b.key]: { ...STRANGER_SEED, ...GUEST_SEED } }, public_commands: [] } : { agents: { [b.key]: { ...STRANGER_SEED } } };
    }
    if (ev?.surface === 'mcp') {   // a connector's chat: its being, on
      const c = connectorsOf(getConfig())[String(ev.chatId).slice('mcp:'.length)], b = appBeingOf(c?.being);
      return b ? { agents: { [b.key]: { ...STRANGER_SEED, ...(c.open === true ? { allowed_users: ['*'] } : {}) } }, public_commands: [] } : null;   // an open one: anyone may wake it here, and no one may run a command
    }
    const client = ev?.surface === 'http' ? chatboxesOf(getConfig())[httpClientOf(ev.chatId)] : null;
    const chatbox = client?.being;
    if (chatbox) return { agents: { [chatbox]: { ...STRANGER_SEED, ...(client.team_group != null ? { mode: 'mention' } : {}), allowed_users: ['*'] } }, public_commands: [] };
    const b = strangerAgentFor(ev, getConfig()); return b ? { agents: { [b]: { ...STRANGER_SEED } } } : null;
  };
  // --- services (each DI-wired; none closes over another) ---
  const services = {
    identity: (() => { const id = createIdentity({ now, timeZone: transcriptTimeZone, loadState: _loadState }); return { ...id, build: (m) => { const ev = id.build(m); banLimb.note(ev); return ev; } }; })(),
    // sideGroupFor: a reply in a reply_in_side_group chat goes to its SI+ group (commands, below; decide runs once the spine exists).
    gating: createGating({ getConfig, loadState: _loadState, seedOf: strangerSeedOf, sideGroupFor: (ev, o) => commands.autoSideGroup?.(ev, o) }),
    // Router resolves an @token against the unified `agents:` block (operator 2026-07-02) —
    // the ONE registry, and since 2026-07-25 the ONLY source of off-node reach (a relay agent's
    // relay_channel). No default being (operator 2026-10-22/23): a line goes to every named being
    // and every being on/auto in that chat.
    // loadState (operator 2026-08-15, allowed_users): the SAME conversations-state reader
    // gating.mjs's createGating takes (`_loadState`, declared above) — resolve()'s per-
    // conversation allowed_users override reads through it, one state load per resolve() call.
    // isPresent (operator 2026-08-31, fallback_handle): THE membership question — "is this identity
    // a participant of this chat?" — answered by the node's OWN Beeper account (the persona
    // connection's `bridge`), which is the right vantage precisely because the question is "should
    // THIS node answer here". Cached, TTL'd, and free for a 1:1 inside the bridge; null = UNKNOWN,
    // and the router stays silent on null. A room/shell conversation never gets this far — it has
    // no Beeper chat and no roster, so resolve() decides absence itself (see its comment).
    // PEER LIVENESS (operator 2026-09-02) — one watcher per DISTINCT port any agent's
    // `fallback_handle.unless_peer_alive` names. Two spines fit on one machine now (Session 0
    // holds the agent's Beeper, Session 1 the operator's) and on a forced restart only S0
    // exists, because S1 needs a login. A spine whose peer is absent assumes the peer's handle.
    //
    // Nothing is negotiated: the watcher OBSERVES the peer's console port. Deduped by port so
    // several agents naming one peer share a single probe, and empty on a node that declares
    // none — in which case isPeerAlive is never consulted and resolution is unchanged.
    router: createRouter({
      getAgents: () => cfg.agents ?? {}, getConfig, addressWithoutAt, loadState: _loadState,
      isPresent: (identity, ev) => bridge.chatHasParticipant?.(ev?.chatId, identity) ?? null,
      // true | false | null(unknown). A port with no watcher returns null rather than a
      // guess, and the router reads anything but a definite false as "stay silent".
      isPeerAlive: (port) => peerLiveness.get(Number(port))?.isAlive() ?? null,
      // WHICH CONNECTION AN AGENT WAKES ON (operator 2026-09-08; split from output 2026-09-10) —
      // inboundOf, above. It is the INGEST half of the one resolver that also decides which
      // bridges boot opens as ears, so the router asks it and does not learn a second rule. It is
      // deliberately NOT the output half: an agent's `use:` moves its mouth and must never move
      // what it can hear, which is the entire point of the split.
      inboundOf,
      seedOf: strangerSeedOf,
      onLog: (m) => log.line?.(`[router] ${m}`),
    }),
    // currentRoomOf: a lazy thunk, not `commands.currentRoomOf` directly — `commands` (below)
    // isn't constructed until after `services` (it takes `services.transcript` itself as one of
    // its own options, via commandTranscript below), so a direct reference would be undefined
    // here. Safe forward reference: this callback only ever fires later, on an actual write,
    // by which time `commands` is assigned (mirrors createSpine's own construction site further
    // down, which passes commands.currentRoomOf directly because by THAT point commands exists).
    transcript: createTranscript({ contacts, labelOf, timeZone: transcriptTimeZone, io, currentRoomOf: (surface) => commands.currentRoomOf(surface),
      seedOf: strangerSeedOf,
      onRecord: (r) => appRecorded(r),   // the app's doors (limbs.app)
      onLog: (m) => log.line?.(`[transcript] ${m}`) }),
    // peerMouth (operator 2026-09-05): THE reply path, so THE place the mouth decision is made —
    // null on a node with no peer_spine, and the sender is then byte-identical to before.
    // onUndeliverable (operator 2026-10-12; any lost reply since 2026-10-19): a reply that lands
    // nowhere is no longer dropped silently — it surfaces on log_to_group through reportUndelivered,
    // over the EXISTING audit poster (forward ref, like currentRoomOf above: only fires at reply
    // time). log_to_group unset ⇒ logToGroup is a no-op post and the daemon line (sender's onLog) is
    // all there is — no crash, no second channel.
    // publicOf / noticeAdmin (2026-10-15): a public being's lead sees only its reply; its errors go
    // to the log channel (logChannelKey: log_to_group, else admin_channel; 2026-11-20) through
    // noticeToChannel (forward ref, like logToGroup: fires at reply time).
    sender: createSender({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, bodyEmojiOf, labelOf, agentSignatureOpenOf, agentSignatureCloseOf, peerMouth,
      publicOf: isPublicAgent,
      noticeAdmin: ({ being, chatId, text }) => { const line = logMsg('public_error', { being, chat: chatId, text }); return line ? noticeToChannel({ configKey: logChannelKey(), text: line, what: 'public-error', tag: 'public' }) : false; },
      onUndeliverable: ({ being, chatId, what, reason }) => reportUndelivered({ what, chatId, being, why: reason }),
      onLog: mouthLog, now }),
    // The real cadence registry the spine's tick() drives. The heartbeat LOADER
    // (below) collects every declarative heartbeat and registers it here, so each
    // beat rides the loop's own tick instead of a side timer (operator 2026-07-01).
    // Boot then hands this same registry to the loader (wrapRegistry) so its reload()
    // — driven by refreshConfig on message arrival, see below — can register/clear onto it.
    heartbeats: createHeartbeats({ onLog: (m) => log.line?.(`[heartbeat] ${m}`) }),
  };
  // Brain registry: resolves the agent-type file (YAML defs in src/brains ← ~/.egpt-secondary/config
  // /agents ← <slug>/brains) a fresh conversation is instanced from, named by the persona
  // agent's `configuration`.
  const brains = createBrains({ onLog: (m) => log.line?.(`[brains] ${m}`) });

  // Auto-compaction: keep each conversation's warm session thin (native /compact a
  // cooling period after the last reply, once it's over ratio of the window).
  const compaction = createCompaction({ pool, getConfig, onLog: (m) => log.line?.(`[compact] ${m}`) });
  // resolveScope (operator 2026-08-31): WHICH conversation a being's instance lives in, resolved
  // before the thread / warm key / conv dir / run config are derived from it. A chat invited into
  // exactly one room as a `wa-group` member resolves to THAT ROOM — so room/acim's E and the
  // "perrito traducciones" group's E are one being: one thread, one warm CLI, one queue, one
  // access_level. Every other conversation resolves to itself and is unchanged.
  // labelOf rides along (operator 2026-09-01): the kickoff feed hands the card THIS being's own
  // display name as {{agent_name}}, so one shipped 00-identity template reads correctly for every
  // agent on every node. Same resolver the sender/transcript/mesh already take — one definition.
  // THE ALERT CHANNEL for the recoveries that used to be silent (operator 2026-09-14: "no error
  // can go silent"). brainpool's overflow and dead-session backstops both answer from a blank
  // thread; the chat cannot tell, so the operator is told here instead. The Self chat, reached
  // exactly the way goDown's restart line reaches it -- sayOnce, NOT the default bridge, because
  // the Self-DM is a room on this node's EAR and that id does not exist on another account's mouth.
  //
  // FIRE AND FORGET, AND ALWAYS LOGGED FIRST: the log line is the record that does not depend on
  // a network, and a send that fails must never take down the turn it is reporting on -- the
  // being has already recovered by the time this runs.
  const alertOperator = (text) => {
    log.line?.(`[alert] ${text}`);
    const selfDm = selfChatId();
    if (!selfDm) return;
    try { sayOnce({ chatId: selfDm, text, opts: { systemLine: true }, what: 'alert' }).catch((e) => log.line?.(`[alert] could not reach the Self chat: ${e?.message ?? e}`)); }
    catch (e) { log.line?.(`[alert] could not reach the Self chat: ${e?.message ?? e}`); }
  };
  // THE ROOM OUTBOX DRAIN (operator 2026-09-22). A sandboxed being cannot reach the operator's
  // Google Drive folder — no ACL to grant on a FAT32 volume, and no `G:` in a pool account's
  // session at all — so it hands files out through its room's own outbox/ and the SPINE, which
  // already runs as the operator, carries them the last step. The being chooses WHAT; the
  // destination comes from config/rooms.yaml, which it cannot write (src/room-outbox.mjs).
  //
  // IT SAYS WHAT IT DID THROUGH sayOnce — the ONE placement (sender.mjs makeOutbound) every
  // reaction, reply and node line already takes. The drain itself posts nothing; it returns a
  // result and this caller says it, in the chat the turn's reply went to.
  //
  // AND WHAT IT SAYS THERE IS THE TARGET KEY, NEVER THE PATH. That chat can hold people who are
  // not the operator — room/acim's invited group does — so the resolved folder goes to THIS log
  // sink and nowhere else (src/room-outbox.mjs carries the ruling and the case).
  const outboxDrain = createOutboxDrain({
    node: syncAddressed ? syncNamesOf(cfg).node : null,
    say: (chatId, text) => sayOnce({ chatId, text, what: 'outbox' }),
    loadState: _loadState, getConfig, onLog: (m) => log.line?.(`[outbox] ${m}`),
  });
  // ONE post-turn hook, two riders — NOT a second mechanism. brainpool fires `afterTurn` exactly
  // once per turn and wraps the call in its own try/catch; composing here is what keeps that
  // single shape. The drain goes FIRST because it cannot throw (createOutboxDrain guarantees it),
  // so compaction's behaviour on this hook is byte-for-byte what it was.
  const afterEveryTurn = (t) => { outboxDrain.afterTurn(t); compaction.afterTurn(t); };
  // THE COMPACTION NOTICE (operator 2026-09-24: "can the bridge emit notice of this when it
  // happens?", then "make it's posted on admin channel, eGPT Admin. BTW the 'admin channel' must be
  // defined in config.yaml"). compaction.mjs calls brainpool's closure after a compact that
  // SUCCEEDED; this is how the line reaches config.yaml's `admin_channel` - declared and read
  // exactly like `advice_channel` (config/config-schema.mjs; trimmed, empty => unset) and said
  // through sayOnce, the ONE placement, from the being's own mouth.
  //
  // A configured NAME becomes its room HERE, by the bridge's own resolveChatId - the resolver its
  // send already runs - because the mouth decides whether it can say a line by reading that ROOM's
  // roster, and a name has none: left a name, every notice would fall back to the ear. Logged
  // first, like the alert above: the log does not need a network. Unset => the log is all there
  // is (fail-closed, like the advice channel).
  // declaredChannel — the trimmed NAME a config key declares (empty/unset => null). THE ONE reader
  // every config-named channel shares: admin_channel (the browser control link + silent heartbeat) and
  // log_to_group (the per-command audit), read identically so neither grows its own copy.
  const declaredChannel = (key) => { const c = getConfig()?.[key]; const s = c == null ? '' : String(c).trim(); return s || null; };
  // logChannelKey — the config key a LOG-type notice (the compaction notice, a public being's error)
  // goes to (operator An, 2026-11-20: "please put eGPT Logs in its channel, so eGPT Admin stays clean"
  // … "configure log_channel it's in config.yaml"; the key is log_to_group): log_to_group when set,
  // else admin_channel, so a node with no log channel loses nothing.
  const logChannelKey = () => (declaredChannel('log_to_group') ? 'log_to_group' : 'admin_channel');
  const adminChannelDeclared = () => declaredChannel('admin_channel');
  // eGPT Admin (config.yaml `admin_channel`), resolved to a concrete chat id — the ONE resolveChatId
  // call /browser's control link AND a `silent:` heartbeat share, never a second copy (the operator's
  // 2026-09-30 ruling routes a silent beat's whole output here). A configured NAME becomes its room by
  // the bridge's own resolveChatId, the resolver the send already runs. Returns { chatId } on success,
  // else { reason } — 'unset' | 'no-chat' | 'unresolvable' (with `to`/`error`) — so each caller FAILS
  // CLOSED in its own words: the notice stays in the log, a silent beat posts nothing. GENERALIZED
  // 2026-10-08 to resolve ANY channel NAME (resolveConfiguredChat), so the per-command audit resolves
  // log_to_group through the EXACT same lookup; resolveAdminChat is just that call bound to admin_channel.
  // A config chat reference is `<network>:<name>` / `<network>:<chat id>` (the /msg qualifier, one parser: surfaceQualifier via
  // resolveTarget), or a bare name on default_network (default whatsapp) — that network's chats first, else as it always resolved.
  const defaultNetwork = async (fallback = 'whatsapp') => {
    const dn = String(getConfig()?.default_network ?? '').trim();
    return (dn && surfaceQualifier(await _loadState(), `${dn}:x`)?.surface) || fallback;
  };
  // Config names (config.yaml `config_chat`, read live on each resolution). Defaults: EXACT (never a fuzzy single hit); with
  // default_network unset, tried in network_order - Telegram via Beeper (Beeper ids), WhatsApp, Telegram via the bot (`tg:` ids).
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
    } catch { /* the bridge's own lookup below */ }
    const on = outbound(null, to).bridge;
    if (typeof on?.resolveChatId !== 'function') return { chatId: to, to };
    try {
      const chatId = await on.resolveChatId(to);
      if (!chatId) return { reason: 'no-chat', to };
      return { chatId, to };
    } catch (e) { return { reason: 'unresolvable', to, error: e?.message ?? String(e) }; }
  };
  const resolveAdminChat = () => resolveConfiguredChat(adminChannelDeclared());
  // noticeToChannel — resolve the channel a config KEY names and say `text` there through sayOnce, the
  // ONE placement, FAIL CLOSED (unset/no-chat/unresolvable → logs why under [tag], posts nothing). The
  // compaction notice (noticeToAdmin) and the per-command audit (log_to_group) are the two callers;
  // neither copies the resolver or the poster. The log text names the KEY, so each caller's fail-closed
  // line reads about its own config key.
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
  // compaction.notice: chat — `chatId` says it in that conversation through the same sayOnce; one that has no poster
  // (an app or mcp chat) or cannot be posted in falls back to the log channel, so the notice is never lost.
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
  // THE PER-COMMAND AUDIT SINK (operator 2026-10-08): config.log_to_group, resolved + posted by the
  // SAME noticeToChannel as the compaction notice — never a second subsystem. Unset/empty → OFF,
  // silently (no post, no log line). Fail-closed and non-throwing, so a command's own reply is never
  // affected by whether its audit landed. Wired into createCommands below; exposed on the app for
  // assertability, exactly like noticeToAdmin.
  //
  // TWO-NODE CONVERGENCE (operator 2026-10-08, the follow-up): when BOTH co-account nodes audit the
  // same command EVENT they post TWO lines here (since 2026-10-19 a command runs on its being's
  // node only, so this is rare). audit-merge.mjs
  // converges them onto ONE message keyed by ev.msgHash (the `key`, carried identically on both
  // nodes): the PRIMARY posts read-free with a marker; the SECONDARY staggers, reads THIS chat's
  // recent messages for that marker and EDITS the primary's line (appending its own segment) — or
  // posts its own line when it is the sole auditor. `post` is the unchanged single post; the reader
  // (listMessagesRaw, the one ownCopy/reactLocally read through) and editor (editMessage, the one the
  // streaming relay edits co-account copies with) are the SAME bridge the post lands on, routed in —
  // no second channel. Everything is best-effort: a resolve/read/edit miss degrades to a plain post.
  // log_to_group's recent messages ({ id, text, ts }) and an editor, on the bridge the post lands on
  // (outbound's bridge, resolveConfiguredChat), the read-back HTML mapped to markdown so a marker
  // matches and an edit re-sends plain text. null when unset or unreadable. The audit merge and
  // /update beeper read through it.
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
    if (!declaredChannel('log_to_group')) return false;   // OFF, silently — unchanged
    const post = (full) => noticeToChannel({ configKey: 'log_to_group', text: full, what: 'audit', tag: 'audit' });
    const role = getConfig()?.node_role;
    // Only the SECONDARY reads + edits; the PRIMARY (and a single-node deployment) never touch the chat.
    let readRecent = null, edit = null;
    if (String(role ?? '').trim().toLowerCase() === 'secondary') {
      try { ({ readRecent = null, edit = null } = (await logGroupIo()) ?? {}); }
      catch { /* leave readRecent/edit null → mergeAudit degrades to a plain post */ }
    }
    return mergeAudit({ role, nodeLabel: getConfig()?.node_name ?? '?', text, key, post, readRecent, edit });
  };
  // A LOST OPENER / REPLY / LIMB (operator 2026-10-19: "why is the error not bubbling up?"): ONE line
  // to log_to_group naming the chat (title and id), what was lost and why. Title and reason come from
  // the connection holding the chat.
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

  // ── THE AUTO-LOGIN LIMB (plan plans/2610082200-EGPT-LOGIN-PLAN.md, approach (2)) ──────────────
  // Driven over the SAME CDP driver (src/tools/cdp.mjs) /chrome, /tabs, the web-brains and bus.mjs
  // already drive — NOT a second client. The seam composes the driver's generic Runtime.evaluate
  // (cdp.evaluate), its trusted Input click (cdp.dispatchClick) and its Page.captureScreenshot into
  // the operations login.mjs needs; the username, password and OTP enter through `fill` ALONE and
  // nowhere else, with the expression (which holds them) kept out of any error message. The
  // credential is Chrome's OWN saved login, read for the chat's group profile via chrome-creds.mjs (the
  // DPAPI master key + AES-256-GCM) — a LOCAL that login.mjs types and nulls, never returned,
  // logged, or posted (chrome-creds logs nothing). The profile is the one that group's Chrome uses
  // (loginProfilePathOf → chromeProfileOf, the SAME source commands.mjs launches into).
  // The admin post goes through boot's EXISTING noticeToChannel — never a second posting path.
  // `cdp` here is the chat's group client (commands.chatChromeOf).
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
  // The credential is read from the conversation's GROUP profile (loginProfilePathOf).
  const requestLogin = (domain, { conversation = null, client } = {}) => createLoginLimb({
    cdp: loginCdpOf(client), bridge: { noticeToChannel }, getConfig, log: (m) => log.line?.(m),
    readCredential: (d) => readChromeCredential({ profilePath: loginProfilePathOf(getConfig(), conversation), domain: d }),
  }).requestLogin(domain);

  // ONE turn machinery for the whole node (see the import note). Built here because it needs
  // `brain` (its scopeOf/allowNewInput/steer seams) and the bridge pair the steer-ack rides —
  // all three exist by now — and because BOTH consumers below take this same instance.
  // …and the MOUTH, for the same reason (operator 2026-09-07): the steer 👀 is an outbound like
  // any other, so it resolves through the ONE resolver the reply does (sender.mjs makeOutbound).
  // Without it the ack went out on this account while the reply came out of the peer's.
  // shellAwareBridgeOf: its reactions route as rawBridgeOf's do, and it also knows the console's chats (reactsAsBeing).
  // The emoji train's frames, read live (dispatch.thinking_frames / thinking_frame_ms, 2026-11-04).
  const markVerdictFile = join(EGPT_HOME, 'state', 'mark-verdicts.json');
  const verdictStore = {
    load: () => { try { return JSON.parse(readFileSync(markVerdictFile, 'utf8')); } catch { return {}; } },
    save: (o) => { const tmp = `${markVerdictFile}.${process.pid}.tmp`; mkdir(join(EGPT_HOME, 'state'), { recursive: true }).then(() => writeFile(tmp, JSON.stringify(o), 'utf8')).then(() => rename(tmp, markVerdictFile)).catch(() => {}); },
  };
  const turns = createTurns({ brain, bridge, bridgeOf: shellAwareBridgeOf, peerMouth, verdictStore, onReacted: (r) => appReacted(r), log, thinkingFrames: () => getConfig()?.dispatch?.thinking_frames ?? THINKING_FRAMES, thinkingFrameMs: () => getConfig()?.dispatch?.thinking_frame_ms ?? THINKING_FRAME_MS, silenceAck: () => getConfig()?.dispatch?.silence_ack ?? '👍' });

  // operator slash commands (Self DM / authorized) — lifecycle wired now; reuses
  // the same exit codes the daemon respawns on.
  // COMMAND REPLIES → transcript.md too (see wrapCommandsForTranscript above): the send below
  // is wrapped so every command reply is recorded under the 'system' label, node-qualified like
  // any other line, and `commands.run` is wrapped right after construction so `send` can find the
  // ev it doesn't otherwise receive.
  const commandTranscript = wrapCommandsForTranscript({
    // Surface-routed reply: a command that arrived on the shell surface answers back over
    // the shell socket (shellPort.owns the chat id it saw inbound); everything else is a
    // beeper chat and rides the beeper bridge. This is the one seam that lets `/status`,
    // `/chrome kg`, … round-trip on the shell with ZERO duplicated dispatch — the same
    // commands service, two surfaces.
    //
    // WHICH beeper bridge is the SAME question every other outbound asks (outboundConnectionFor,
    // operator 2026-09-11) and it is asked here for the same reason: a command reply lands in the
    // chat the command was TYPED in — overwhelmingly the Self-DM — and on a node whose default
    // mouth is another Beeper account that chat id does not exist there, so `/status` would answer
    // into a room that is not real. No being: a command reply is the NODE speaking, so the
    // resolver reads the default mouth, which is exactly what plain `bridge` was.
    // …and it is SAID through the one placement (sayOnce, above, 2026-09-16): in a chat the mouth is
    // in, `/status` is answered by the mouth, in its own room; in the Self-DM, by the ear.
    send: (chatId, text) => (shellPort.owns(chatId) ? shellPort.send(chatId, text) : sayOnce({ chatId, text, opts: { systemLine: true }, what: 'command' })),
    transcript: services.transcript,
    onLog: (m) => log.line?.(`[transcript] ${m}`),
  });
  // WHICH ACCOUNT A TYPED CHAT NAME MEANS (operator 2026-09-11): THE EAR. `/members add group
  // <name>` takes a name the OPERATOR typed, so the chat it names is one the operator can see,
  // and the operator's account is the one this node HEARS on. Not outboundConnectionFor's
  // question -- there is no chatId yet to ask reachability about, and no config declaration to
  // lean on. `bridge` is the fan-out facade and delegates both reads to the DEFAULT MOUTH, which
  // on kg (ear 'primary', mouth 'secondary') resolved names in mouth.acct's chat list and wrote
  // an id the group's own arrivals -- which come in on the EAR -- can never match. The ear is
  // inboundConnections[0] (decided by connection, never by a being); `?? bridge` keeps a node with no ear exactly as it was.
  const earBridge = bridgeByEndpoint.get(endpointKey(endpointFor(inboundConnections[0] ?? null))) ?? bridge;
  // /send's posting account (forkBridge.postReply's `via`): resolve a connection NAME to its
  // already-dialled bridge, or the ear bridge when unset/unresolvable (today's path, and the single-
  // account collapse). endpointFor is total (never endpoint-less), so the try/catch is belt-and-braces.
  const postBridgeFor = (via) => {
    if (via === 'primary' || via === 'secondary') {
      try { const b = bridgeByEndpoint.get(endpointKey(endpointFor(via))); if (b) return b; } catch { /* fall through */ }
    }
    return earBridge;
  };
  // A side group is a room on the account that made it or answers for it — recorded as an arrival is
  // (rememberArrival), since an automatic group's reply goes there with nothing arrived in it
  // (2026-10-19: it went out on Rodz's account, addressed by the primary's room id).
  const holds = (b, chatId) => rememberArrival(shortChatId(chatId), connectionOfBridge.get(b));
  // A side group lives on the account that made it (commands.sideGroupPlan): read the ear first, then
  // the mouth. A room neither account has is gone only when both say so.
  const sideChatRaw = async (chatId) => {
    const r = await earBridge.chatRaw(chatId);
    const mouth = postBridgeFor('secondary');
    if (r) holds(earBridge, chatId);
    if (r || mouth === earBridge) return r;
    const m = await mouth.chatRaw(chatId);
    if (m) holds(mouth, chatId);
    return m || (r === false && m === false ? false : null);
  };
  // Every warm session's live background tasks, with the conversation each would wake in.
  const convOfWarm = (k) => brain.convOfKey(k) ?? { being: '?', chatId: k };
  const liveBackground = () => pool.stats().keys.flatMap((k) => pool.background(k).map((t) => ({ ...convOfWarm(k), ...t })));
  // …and how a finished one ended, as its session's CLI said it (operator 2026-10-31) — read from that conversation's keys.
  const backgroundOutcome = ({ being, chatId, taskId }) => pool.stats().keys.filter((k) => convOfWarm(k).being === being && convOfWarm(k).chatId === chatId).map((k) => pool.outcome(k, taskId)).find(Boolean) ?? null;
  // What this node is handling, in state/background.json (src/spine/background.mjs). Real-node only (tests: backgroundFile).
  // A task starting or ending reaches the operator's app (limbs.app, /app/events) as it does.
  const appWork = appPort ? (x) => { _loadState().then((state) => appWorkChanged(appWorkItem(state, x))).catch((e) => log.line?.(`[app] node work: ${e?.message ?? e}`)); } : undefined;
  const background = (ingest || backgroundFile) ? createBackgroundRegistry({ path: backgroundFile ?? join(EGPT_HOME, 'state', 'background.json'), node: node_name, liveAgents: liveBackground, outcomeOf: backgroundOutcome, onWork: appWork, now, onLog: (m) => log.line?.(`[background] ${m}`) }) : null;
  await background?.load();
  // EGPT_SELF_UPDATE=off: neither update service exists — the test suite sets it (tests/setup-egpt-home.mjs),
  // or every ingest boot would probe the real Beeper, fetch the real checkout, and could restart them.
  const selfUpdate = process.env.EGPT_SELF_UPDATE !== 'off';
  // /update beeper + the 6-hourly Beeper check (src/tools/beeper-update.mjs). Real node only: it reads
  // the local Beeper installs and the update feed. Drains like /restart; the spine stays up.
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
  // The 6-hourly look at this checkout's upstream (src/tools/egpt-update.mjs): the notice, and under
  // auto_update.egpt: auto-full / auto the SAME `/upgrade [full]` the command runs (the drain waits for turns; no
  // force). Real node only, beeperless or not: it reads the checkout, not Beeper.
  const egptUpdate = (ingest && selfUpdate) ? createEgptUpdate({
    getConfig,
    home: EGPT_HOME,
    upgrade: (full) => announceAndExit(full ? UPGRADE_FULL_EXIT_CODE : UPGRADE_EXIT_CODE),
    restartPending: () => restartCode != null,
    supervised: () => process.env.EGPT_SUPERVISED === '1',
    daemonRespawns: () => respawnsOf(process.env, process.platform),   // the daemon's own check: only then may auto-full end it
    logToGroup: (text) => logToGroup(text),
    hint: (cmd) => commands.hintOf(cmd),   // this node's own handle: /e upgrade full, /don upgrade
    beeperPending: async () => (await beeperUpdate?.pending?.()) ?? null,   // not on every node, not in every version
    onLog: (m) => log.line?.(`[egpt-update] ${m}`),
  }) : null;
  if (egptUpdate) appUpdatePending = egptUpdate.pending;
  const browserScreens = createBrowserScreens({ egptHome: EGPT_HOME, log: (m) => log.line?.(`[chrome] ${m}`) });
  // THE OPERATOR'S TIMELINES (src/spine/timelines.mjs). Capture is fed by the spine's ingestion point (any surface; the operator is
  // router.isOwner, which every bridge's authorized/isSender flags feed). The orchestration is a normal agent beat in the group's
  // conversation folder, so the heartbeat loader wakes the being; this only locates the group, names the being, and fires the beat.
  const timelineChat = async (to, chatId = null) => {
    const state = await _loadState();
    const surfaceOf = chatId ? Object.keys(state.contacts ?? {}).find((s) => getContact(state, s, chatId)) : null;   // the stored id, not the title
    if (surfaceOf) return { surface: surfaceOf, chatId, name: getContact(state, surfaceOf, chatId).slug, state };
    const hit = resolveTarget(state, to, await defaultNetwork(), { skip: MSG_SKIP_SURFACES });
    return hit.error ? null : { surface: hit.surface, chatId: hit.jid, name: hit.name, state };
  };
  // The group's conversation: by its stored chat id, else by name (the one time it is resolved). Its folder and entity.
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
    seedOf: strangerSeedOf,                           // a new chat's public_commands, before its entry exists
    beeperUpdate,                                     // /update beeper
    migrate: (args) => runMigrationsChild({ egptHome: EGPT_HOME, args, log: (m) => log.line?.(`[migrate] ${m}`) }),   // /migrate: the runner, through the daemon's own child helper
    secretLink,                                       // /<handle> secret [name | confirm <code>]: the secrets page's link (public_url or a tunnel) and its chat confirmation
    appDevices,                                       // /<handle> pair [device], /<handle> devices [revoke <device>]: the app limb's paired devices
    floodBan,                                         // /unban + /bans — the SAME in-memory instance the bridges observe into
    banFind: (chats, who) => banLimb.find(chats, who),   // /ban <name>: the recent senders it may mean
    background,                                       // the operator's bare /agents lists it
    send: commandTranscript.send,
    msgAsk: (r) => msgRequest(r),                     // /<handle> msg in a BEING's line: the operator's yes first (msg_approval), below
    exit: announceAndExit,
    writeRewindTarget: (ref) => writeFile(join(EGPT_HOME, 'rewind-target.txt'), ref, 'utf8'),
    loadState: _loadState, writeState: _writeState,   // /agents … auto/reset/access_level persist into conversations.yaml
    logTranscript: (ev, reply) => services.transcript.log(ev, reply),   // THE reply writer — the same service commandTranscript wraps above; /agents rethread's accum boundary rides it instead of assembling a line of its own
    resolveConvRoom,                                  // (surface, chatId) → the conversation's Room — the SAME resolver the phase-4 relay reads members from, so /members writes where the relay reads (bug fix 2026-07-23)
    transcriptTarget: contacts.transcriptTarget,      // (surface, chatId) → { slug, room, path } — the per-surface transcript FILE helper; /send + /read read the side-room's own transcript-<key>.md, the SAME file the writer files through
    // `/members add group <chat name>` — THE bridge's name→id resolver, the same one
    // mesh.mjs's canonRoute takes off this bridge (`bridge.resolveChatId`), so a chat NAME
    // resolves to the id the relay actually delivers under. LIVE since c84deac, which forwards
    // it through the §2b port (src/bridges/beeper-port.mjs) — the note that used to stand here
    // said this was `null` and the verb inert, and that stopped being true on 2026-08-31. Same
    // degrade convention as canonRoute: no resolver → the name is refused, never guessed at.
    resolveChatId: earBridge.resolveChatId ? ((nameOrId, opts) => earBridge.resolveChatId(nameOrId, opts)) : null,
    // The chat LIST off the same bridge — MESSAGES only (see the seam in commands.mjs).
    // /members' two dead-end errors read it: "no chat named" offers near-misses off the very
    // list resolveChatId just walked, and "no member" names a wa-group member beside its id
    // (operator 2026-08-31, after a one-letter group-name typo cost four attempts).
    listChats: earBridge.listChats ? ((opts) => earBridge.listChats(opts)) : null,
    brains,                                           // /agents' status + access_level resolve a being's agent type through the registry
    // THE BRAIN'S OWN TWO SEAMS, the SAME instance createTurns takes above — so /agents writes
    // and evicts WHERE THE BEING ACTUALLY LIVES. scopeOf answers the address (an invited
    // wa-group resolves to the room it joined); evict drops the warm entry by looking up the
    // last key that being+conversation actually ran, never by rebuilding a key string here.
    scopeOf: (being, ev) => brain.scopeOf(being, ev),
    evictWarm: (being, ev) => brain.evict(being, ev),
    // /agents compact|stop: the compaction service's own fire() and the pool's interrupt, both on
    // the warm key this being last ran here (brain's lookup, never a rebuilt key).
    compactBeing: (being, ev, opts) => {
      const key = brain.warmKey(being, ev);
      return key ? compaction.compactNow(key, opts) : { ok: false, reason: 'no turn has run here since this node started' };
    },
    stopBeing: (being, ev) => brain.stop(being, ev),
    warmStats: () => pool.stats(),                    // /status `warm:` field — { size, max, keys }
    shellConnected: () => shellPort.isConnected,       // /status `shell:` field — is the operator's editor dialed in
    gate: sendGuard.gate,                              // /radio say's upload — the SAME node-wide send guard instance the beeper bridge, echo and shell port already spend from (never a second one)
    listEntityDirs,                                    // bare /radio's joined-rooms report + /radio leave all|<slug> — THE walk (above), never a second entity enumeration
    // Live status-line room reflection (operator 2026-08-16): /rooms join|leave (or any other
    // currentRoom clear) on the shell surface recomputes the SAME computeShellHeader (above)
    // with the new currentRoom and pushes it down the shell-port limb — the ONE other caller
    // of computeShellHeader besides this file's own initial boot-time push (shellHeader,
    // above). Every other surface is a no-op: only the shell has a status line to update.
    onRoomChange: (surface, slug) => {
      if (surface !== SHELL_SURFACE) return;
      shellPort.setHeader(shellHeaderAt(slug));
    },
    backlogOf: (ev) => spineLate?.backlogOf(ev) ?? [],   // /recap — the spine's wake backlog for this chat (spineLate, above)
    timeZone: transcriptTimeZone,                        // …read out on the transcript's own clock
    commandTurn: async (o) => spineLate?.commandTurn(o) ?? null,   // /super — the spine's turn for the command's line
    // /fork + /send + /end (operator 2026-10-01) — the beeper ops the three verbs need, ALL off the
    // ear's PORT (the account chat C lives on; resolveChatId/listChats above already come off it).
    // editMessage/createGroup/archiveChat/getChatName are forwarded by the port to the raw beeper
    // bridge where they are defined (src/bridges/beeper-port.mjs) — the earlier wiring called them
    // on the port before it forwarded them, which is why /fork threw `editMessage is not a function`
    // on the live node. postReply is the port's own send (chat, text, { replyTo }), which signs it
    // like every other outbound. chatAccountId reads the chat's account off its raw record (for the
    // group create); chatTitle its display name.
    forkBridge: {
      editMessage:   (chatId, msgId, text)            => earBridge.editMessage(chatId, msgId, text),
      // `via`: the account that makes the group — the primary, which has every contact (2026-10-18).
      // `origin`: the chat it is made from; a Telegram chat's room is a topic in it (its limb's).
      createGroup:   async (opts, { via = null, origin = null } = {}) => {
        const on = postBridgeFor(via);
        const created = await on.createGroup(origin, opts);
        const id = created?.chatID ?? created?.chatId;
        if (id) holds(on, id);
        return created;
      },
      // /send's post_back_from (operator 2026-10-03): 'primary' posts via the operator's OWN account,
      // 'secondary' via the mouth. Resolve the NAMED connection to its already-dialled bridge (the
      // SAME bridgeByEndpoint/endpointFor map every other outbound uses), falling back to the ear
      // bridge when the name is unset/unresolvable (single-account nodes collapse to one bridge). No
      // new bridge capability — `.send` exists on every connection; this only chooses which one.
      // `unsigned` (operator 2026-10-04, /send) threads straight into the SAME send as skipSignature:
      // the relay posts back AS THE OPERATOR with no node signature (no visible 🏰, no invisible tag),
      // while still flowing through .send so its sent id is tracked for echo-dedup like any other post.
      // 'secondary' is said through the one placement (sayOnce): the mouth in its OWN room for the chat
      // (the stored mouth_chat, else routeLocally), else the connection holding it; not said → the
      // primary. Never found by title. `canary`: a side group's opener names the group (persona-wrap).
      // `being` (/msg): said by that being's account, recorded in the chat's transcript as its line — through
      // heartbeatSay, the placement a being's own post takes (the connection holding the chat, or the mouth) — but the
      // text exactly as written: the tag carries no stamp and no layers, only skipSignature (/send's, above), so a bot
      // that answers lines starting with its own name reads it first. Still the same .send, so echo-dedup knows it.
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
      chatRaw:       (chatId)                         => sideChatRaw(chatId),   // the side-group liveness check
      chatTitle:     (chatId)                         => earBridge.getChatName(chatId),
      roomsInside:   (chatId)                         => !!telegramPort?.owns(chatId),   // a topic: everyone in the chat is in it
      topicParentOf: (chatId)                         => (telegramPort ? topicGroupOf(chatId) : null),
      listMessagesRaw: (chatId, opts = {})            => postBridgeFor(opts.via).listMessagesRaw(chatId, opts),   // /send reads the replied-to message's live text
      // RODZ'S BEEPER USER ID (operator 2026-10-03) — the create needs `@whatsapp_lid-…`, not a
      // +phone (the API rejects it). Resolved from config.beeper.secondary.phone by scanning this
      // account's rosters (phoneNumber+id ride together on every participant).
      resolveUserIdByPhone: (phoneDigits, opts) => earBridge.resolveUserIdByPhone(phoneDigits, opts),
      // Rodz's raw arrival in ANY chat that passes `test` — already arrived, else the next (bridge awaitMessage):
      // its copy of a side group's opener names Rodz's own room for the group (commands.postOpener,
      // linkSideGroup — on the other node it may beat the primary's copy). null with no mouth of its own.
      awaitMouthMessage: (test, ms) => {
        const mouth = postBridgeFor('secondary');
        if (mouth === earBridge) return Promise.resolve(null);
        const seen = (mouth.recentMessages?.(null) ?? []).find(test);
        return seen ? Promise.resolve(seen) : (mouth.awaitMessage?.(null, test, ms) ?? Promise.resolve(null));
      },
    },
    logToGroup,                                          // per-command audit → config.log_to_group (fail-closed, see above); the dispatch chokepoint emits ONE metadata-only line per command
    reportUndelivered,                                   // a side group's lost opener → one log_to_group line (above)
    requestLogin,                                        // /login <site> → the auto-login limb (src/spine/login.mjs); returns an outcome token, never a credential
    onChromeLog: (m) => log.line?.(`[chrome] ${m}`),    // group Chrome launches / refusals ("no browser for …")
    // A screen per browser group + its link (plans/2611022204-BROWSER-SCREENS.md); /browser's control link goes to
    // admin_channel through the SAME resolver the compaction notice uses (resolveAdminChat, above).
    browserScreens, screenTunnel: createScreenTunnel({ egptHome: EGPT_HOME, screens: browserScreens, log: (m) => log.line?.(`[chrome] ${m}`) }),
    desktopScreen: screenHub,   // a desktop node's browser screen (browser-screen.mjs): the link /<handle> browser gives when limbs.app.public_url is set
    adminChat: resolveAdminChat,
    onLog: (m) => log.line?.(`[command] ${m}`),
  });
  commands.run = commandTranscript.wrapRun(commands.run);

  // Cross-node being relay (Phase 4b). Supplies the mesh engine's host callbacks from
  // v2 services: bridge (send/postStatus/startStream), brain (the responder's turn),
  // config (node_name/agents relay_channel routes). onEdit is registered here (its ONE
  // consumer) so a responder's in-place stream edits mirror to the origin placeholder.
  // SHELL-AWARE bridge (operator 2026-07-25): a relay whose ORIGIN is the shell (`@don` typed
  // in the operator console — origin chat_id 'main') must stream its placeholder + living-mirror
  // reply back to the EDITOR, not to Beeper (where the shell can't see it). The raw bridge dropped
  // it; the shell-aware facade routes the origin-side send/startStream/postStatus to shellPort for
  // shell-owned chats. The relay-channel envelope (a Beeper chat) is not shell-owned → still Beeper.
  // getSelfChatId: the Self chat (same first command channel announceAndExit posts to) — the mesh
  // relays through it when a relay_channel doesn't resolve, so a missing group degrades to a
  // working link + a notice instead of a silently dropped envelope.
  // commands: a node-addressed command arriving as an envelope is EXECUTED on this node through
  // the command service above, instead of being handed to a being (operator 2026-07-26).
  // loadState: the SAME conversations-state IO the router/gating DI already share (operator
  // 2026-08-15, allowed_users) — one reference, threaded to every call site that needs a
  // per-conversation override, never re-derived.
  // bridgeOf (operator 2026-09-11) — the LAST constructor in this file holding one frozen bridge.
  // Every line the mesh places asks the same question every other outbound asks
  // (outboundConnectionFor): the mouth wherever the mouth can reach the chat, the connection the
  // chat lives on when it cannot. It matters most for the two chats the mesh cannot choose — the
  // ORIGIN chat a human typed in, and the room an envelope ARRIVED in — both of which are rooms
  // on this node's EAR, and neither of which exists on the mouth's account when the two are
  // different Beeper accounts. shellAwareBridgeOf, not rawBridgeOf, to match the `bridge` above:
  // a mesh reply into a shell-owned chat must still reach the console.
  const mesh = createMeshService({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, brain, getConfig, bodyEmojiOf, labelOf, getSelfChatId: selfChatId, loadState: _loadState, turns, onLog: (m) => log.line?.(`[mesh] ${m}`) });
  bridge.onEdit((e) => mesh.onEdit({ msgId: e.msgId, newText: e.newText }));

  // Conversation-E LIMBS (ROADMAP §3): a reply may carry own-line action commands
  // (react/reply/media/edit/delete) which the spine strips from the surfaced prose and
  // executes AFTER recording, confined to the reply's OWN conversation. /media paths
  // resolve against the conversation's own folder (E's confined cwd) — the SAME slug
  // resolver the transcript/brain use, so a file E created in its cwd is reachable and
  // nothing outside it is.
  const resolveConvDir = async (ev) => {
    try { const slug = await contacts.resolve(ev.surface, ev.chatId, { chatName: ev.chatName }); return slug ? slugDir(ev.surface, slug) : null; }
    catch { return null; }
  };

  // Advice channel (mode: auto): the ONE sanctioned cross-chat path. E's /ask limb posts
  // to config.advice_channel through this service, which also routes the operator's
  // quote-reply answer back into the origin conversation (dispatch bound after the spine
  // exists). Fail-closed when advice_channel is unset.
  // bridgeOf (operator 2026-09-11), the last outbound in this file that held one frozen bridge:
  // the ask rode the default mouth, and the advice channel MUST be a channel this node HEARS or
  // the operator's answer can never be matched back to it (src/spine/advice.mjs's header, and
  // connectionHolding's third source above, which is what makes a NAMED channel resolvable).
  const advice = createAdvice({ bridge, bridgeOf: rawBridgeOf, getConfig, onLog: (m) => log.line?.(`[advice] ${m}`) });
  // /email + /book (2026-10-15): spine-executed, enabled per agent (agents.<name>.actions); the
  // outcome returns to the being through the background wake (spine.wakeOnBackground).
  const mail = createEmail({ getConfig, fetch: fetchFn, readTranscript: (ev) => readTranscript(ev.chatId, { chatName: ev.chatName, network: ev.surface }), now, log: (m) => log.line?.(`[email] ${m}`) });
  const bookLimb = createBookLimb({ getConfig, fetch: fetchFn, ses: mail.ses, missingMail: mail.missing, now, log: (m) => log.line?.(`[book] ${m}`) });
  // /group (2026-10-26): ev.chatId's own photo/title/description, on the bridge that holds the chat. The
  // photo passes the /media containment check; a bridge without setChatInfo (Beeper) answers null.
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
  // A BEING'S POST ON THE RECORD (the app's doors reply to it, react, quote it): its display id once delivered, as a stage
  // line (transcript.logPosted). `via`: the room it was said in when not the chat's own connection (a local mouth's), where
  // the id is that account's, so the chat's own copy is found by its key. Never awaited by a turn.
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

  // Heartbeats are DECLARATIVE now (operator 2026-07-01): the loader collects
  // them from the node config.heartbeats block + every conversation/room entity's
  // own heartbeats: block, materializes heartbeats.readonly.yaml,
  // and registers each onto services.heartbeats. The alive-file writer is no
  // longer special-cased here — it is the loader's default `alive` command
  // (echo beat > state/alive.txt), visible in the readonly view like any other.
  //
  // The default alive beat is a shell one-liner, visible in config and in
  // heartbeats.readonly.yaml: `echo beat > state/alive.txt`. Liveness is the
  // file's MTIME (any command that writes it is a valid beat; the "beat" content
  // is freeform, for humans), so the old parsed-line contract + the 82-line script
  // are gone. The loader runs it with cwd = EGPT_HOME so the relative state/ lands
  // in the profile. Verified on Windows cmd + POSIX sh (spawn shell:true).
  const aliveCommand = 'echo beat > state/alive.txt';

  // A `silent:` beat's destination (operator 2026-09-30): eGPT Admin, or null with a fail-closed
  // warning — post NOTHING, never the beat's own chat (that would defeat "silent"). Mirrors the
  // compaction notice's fail-closed behavior and shares its resolveAdminChat (the ONE admin lookup).
  const silentBeatAdminChat = async (ns) => {
    const r = await resolveAdminChat();
    if (r.chatId) return r.chatId;
    const why = r.reason === 'unset' ? 'not set in config.yaml'
      : r.reason === 'no-chat' ? `set but names no chat on this node (${JSON.stringify(r.to)})`
      : `unresolvable (${JSON.stringify(r.to)}: ${r.error})`;
    log.line?.(`[heartbeat] ${ns}: silent beat, but admin_channel is ${why} — nothing posted`);
    return null;
  };

  // AN `agent:` HEARTBEAT RUNS AS A BEING (operator 2026-08-22). A bare `script_path:` spawns
  // textecute.mjs, whose own CLI session sits OUTSIDE the being system — no persona, no
  // transcript, and no access_level / allowed_users / sandboxed, so a scheduled agent ran
  // unconfined however config.yaml confined it. An entry that names `agent: <being-id>`
  // dispatches through THE turn path instead — brainpool.turn, the same one an inbound
  // message runs — so every one of those gates applies unchanged. The loader hands over the
  // being, the entity ns and the framed prompt; this closure does the ns → conversation
  // lookup, the turn, and the post of its reply. Deliberately NOT routed through spine.handleInbound: a beat is
  // not an inbound message, and gating.mjs (mode: mention et al) decides who may answer
  // MESSAGES — a scheduled turn has no sender to be addressed by and never touches it.
  // THE REPLY IS POSTED (2026-09-16 — it used to be only logged, so nobody saw a scheduled turn's
  // result): said into the chat as THAT being — its own stamp and agent signature layers, the tag
  // the reply train hands the port — through the same one-shot placement a `post:` beat uses
  // (heartbeatSay below), recorded under the being. An empty or "…" reply is the being declining:
  // nothing posted. A failed turn (isBrainFailureResult, the spine's own test) is not a
  // reply: it throws, so nothing is posted and the beat's outcome line says FAILED. The LOADER still
  // logs the run's one outcome line from the returned result.
  //
  // SILENT (operator 2026-09-30): a `silent:` beat's reply posts to eGPT Admin, nothing to its own
  // chat. The turn STILL RUNS in the entity's conversation (its context is where the being lives) —
  // only the reply's destination swaps to the admin chat, through the SAME sayOnce the entity path
  // uses. Fail-closed like the compaction notice: admin unset/unresolvable → the reply is not posted,
  // never falling back to the own chat (silentBeatAdminChat logs the warning). There is no placeholder
  // to redirect (this path posts the final reply, not a live stream), so swapping the chat is enough.
  const dispatchHeartbeatTurn = async ({ being, ns, prompt, beingWritten, silent, to }) => {
    const target = chatIdForEntity(await _loadState(), ns);
    if (!target) throw new Error(`no conversation for ${ns} — not registered in conversations.yaml`);
    const ev = await services.identity.spineEvent(target.surface, target.chatId);
    const dest = silent ? null : await heartbeatDest({ ns, being, to });   // a `to:` that cannot be said into fails BEFORE the turn is spent
    // beingWritten: the beat came from <entity>/heartbeats/ — brainpool.turn refuses it for an 'all' being or one that would run unboxed
    const tag = { bodyEmoji: bodyEmojiOf(being), label: labelOf(being), agentSigOpen: agentSignatureOpenOf(being), agentSigClose: agentSignatureCloseOf(being), persona: being };
    // The reply's one delivery, for the final and for text written before a tool use (operator 2026-11-11).
    const say = async (text) => {
      if (!silent) return heartbeatOut({ being, ns, dest, text, tag, recordAs: being, what: 'turn' });
      const chatId = await silentBeatAdminChat(ns);
      if (!chatId) return;   // fail-closed: not posted, never the own chat
      if (!(await sayOnce({ being, chatId, text, opts: tag, tag, what: 'turn' }))) throw new Error('not delivered to eGPT Admin');
    };
    // Text the model wrote before a tool use is said at once (the partial is the whole train so far). `told`: how much of it has been said.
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

  // A `post:` HEARTBEAT (2026-09-16): a command's stdout — AND every beat's firing announcement
  // (2026-09-30) — said into the chat the beat was declared in, in the NODE's own voice: no tag — no
  // body emoji, no label — so the port adds only the node signature. Recorded under 'system', the
  // label a command reply is recorded under (wrapCommandsForTranscript).
  //
  // SILENT (operator 2026-09-30): a `silent:` beat posts to eGPT Admin instead, nothing to its own
  // chat — the SAME sayOnce send, destination swapped, no transcript record in the entity (the message
  // never went there; the compaction notice logs none either). Fail-closed: admin unset/unresolvable →
  // nothing posted, never the own chat (silentBeatAdminChat logs the warning).
  const dispatchHeartbeatPost = async ({ ns, text, silent, to }) => {
    if (silent) {
      const chatId = await silentBeatAdminChat(ns);
      if (!chatId) return false;   // fail-closed: nothing posted, never the own chat
      return sayOnce({ being: null, chatId, text, opts: {}, tag: {}, what: 'post' });
    }
    await heartbeatOut({ being: null, ns, dest: await heartbeatDest({ ns, being: null, to }), text, tag: {}, recordAs: 'system', what: 'post' });
  };

  // WHERE A BEAT SAYS ITS OUTPUT. Its own chat — or, with `to:`, the chat the SAME resolver /msg uses
  // (resolveTarget, never a chatbox or a being's own conversation) finds NOW: ambiguous / unknown / refused → throws, the
  // outcome line says FAILED, nothing is posted. The gate: a beat run AS a being only where that being answers (answersIn,
  // /msg's own check); a structural beat only into its own conversation's folder (same conversation_path: its topics and forks).
  // `ownEv` stays the beat's own chat: whose folder a /media file must sit in.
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

  // A BEAT'S OUTPUT, said as text — and its own-line /media through THE action executor (actions: parse, then execute →
  // runMedia, confinedFile), to the beat's destination, the file confined to the BEAT's own folder (confineEv). Text goes out as
  // before. Any other limb (/reply /react /edit /ask …) has no message to act on: its line is stripped from the post, logged,
  // never run. A /media that did not land makes the beat FAILED (its prose, if any, was already said).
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

  // WHAT BOTH SAY THROUGH: ONE send via THE outbound resolver's `say` (sayOnce, above — every line
  // boot places itself) — the placement the /reply limb uses: the mouth says it in its own room,
  // else the connection holding the chat. NOT the reply train: its eager "⏳ Thinking…" placeholder
  // resolves its id by matching text, so one posted while a being streams in the same chat could
  // bind to that being's message. Recorded first: the record does not depend on the network. Not
  // said → throws, and the beat's outcome line says FAILED.
  const heartbeatSay = async ({ being, ns, ev, text, tag, recordAs, what }) => {
    await services.transcript.log(ev, { text, being: recordAs });
    const onSent = (sent) => notePosted?.({ being: recordAs, ev, text, ...sent });
    if (!(await sayOnce({ being, chatId: ev.chatId, text, opts: tag, tag, what, onSent }))) throw new Error(`not delivered to ${ns}`);
  };

  // WHICH CONNECTION HOLDS A HEARTBEAT'S CHAT, recorded BEFORE it is needed (2026-09-16). Every
  // outbound decision reads connectionHolding (above), which knows a chat once something has
  // ARRIVED in it — and a scheduled send has no arrival: after a restart the chat is unknown, the
  // mouth is chosen, and the post goes out on the mouth's account addressed by the ear's room id,
  // a room that does not exist there. The resolution chain is synchronous, so it is not resolved
  // inline: the loader calls this once per entity when it registers a beat that sends into it, and
  // the answer goes into the SAME record an arrival writes (rememberArrival). The question asked
  // of each connection is the read the mouth itself makes of a chat (chatRaw): null = not a chat
  // this account holds. Ears first, as connectionOfBridge is ordered. Only where there is a choice:
  // one connection holds everything this node can say. Nobody holds it → the record is left alone
  // and the log says so, loudly; the send then fails as it would have.
  // `what`: the log prefix — '[heartbeat] <beat>' or '[closed]' (a closed chat's message, said before anything arrives).
  const placeChat = async (chatId, what) => {
    if (connectionOfBridge.size < 2) return;
    if (!chatId || limbOwns(chatId) || connectionHolding(chatId)) return;
    for (const [b, connection] of connectionOfBridge) {
      let raw = null;
      try { raw = await b.chatRaw?.(chatId); } catch { /* unreadable on this connection — ask the next */ }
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
    // A `to:` beat says everything in the TARGET (a /split, a /join room …), whose id no arrival has recorded.
    const hit = own ? resolveTarget(state, to, own.surface, { skip: MSG_SKIP_SURFACES }) : null;
    if (hit && !hit.error) await placeChat(hit.jid, `[heartbeat] ${name} to ${hit.name}`);
  };

  // closed_chats: the notice at boot and on every live swap, the reminder from spine classify.
  const closedChats = createClosedChats({
    getConfig, loadState: _loadState, writeState: _writeState, now,
    say: async (chatId, text) => { await placeChat(chatId, '[closed]'); return sayOnce({ chatId, text, opts: { systemLine: true }, what: 'closed' }); },
    onLog: (m) => log.line?.(`[closed] ${m}`),
  });
  const announceClosed = () => Promise.resolve().then(closedChats.announce).catch((e) => log.line?.(`[closed] notice failed: ${e?.message ?? e}`));

  // A BEING'S OWN COMMAND BEAT RUNS IN ITS BOX — see createHeartbeatBoxRunner. brainpool answers
  // "boxed?" with the same resolution a turn's OS session is picked by.
  const spawnHeartbeatBoxed = createHeartbeatBoxRunner({
    loadState: _loadState, sandboxedOf: (being, ev) => brain.sandboxed(being, ev), getConfig,
    spawn: spawnFn, beingLink, onLog: (m) => log.line?.(`[heartbeat] ${m}`),
  });

  const heartbeatLoader = createHeartbeatLoader({
    resolver: configResolver, aliveMs, aliveCommand, now, dispatchTurn: dispatchHeartbeatTurn, dispatchPost: dispatchHeartbeatPost, placeChat: placeHeartbeatChat,
    spawnBoxed: spawnHeartbeatBoxed, beingLink,
    // `browser: true` beats start the browser through /chrome's own launch path first — the one the
    // being link's `browser start` takes (commands.startBrowser).
    startBrowser: async (ns) => { const t = chatIdForEntity(await _loadState(), ns); return t ? commands.startBrowser(await commands.browserConversationOf(t.surface, t.chatId)) : { ok: false, detail: `no conversation for ${ns}` }; },
    // Command beats inherit process.env + EGPT_HOME + the queue-stats vars (the
    // loader adds those). The spine pid is no longer an env var — identity lives in
    // state/spine.pid now, and liveness is the alive.txt mtime, so a custom beat
    // needs neither to arm the deadman.
    spawn: spawnFn, env: process.env, egptHome: EGPT_HOME, procCwd: process.cwd(),
    io: { writeFile, mkdir, readFile },   // readFile: an `agent:` beat reads its own *.x.md fresh on each run
    onLog: (m) => log.line?.(`[heartbeat] ${m}`),
    onFailed: ({ name, reason }) => logToGroup(`⚠️ ${getConfig()?.node_name ?? '?'} · beat ${name} failed — ${reason.split('\n')[0].trim().slice(0, 120)}`),
  });

  // Hand the loader the real registry the spine ticks, so its reload() (called via
  // refreshConfig below, from spine.mjs's handleFast on every inbound message) can
  // register/clear beats onto it. No decoration of runDue any more — the reload TRIGGER
  // is message arrival now, not the tick (2026-08, replacing the 2026-07-02 tick-based
  // hot reload). services.heartbeats keeps the exact same shape.
  services.heartbeats = heartbeatLoader.wrapRegistry(services.heartbeats);

  // PHASE 1 — collect + parse BEFORE createSpine so the tick can be sized to the
  // finest cadence. The tick is the loop's pulse; every cadence rides it, so a
  // cadence finer than the tick can't be honored. Tighten tickMs down to finestMs
  // (floored at 500ms — the registry can't beat finer than the tick anyway).
  // tickMs<=0 (tests drive tick() by hand) stays 0 = no auto-timer.
  // The liveness pulse (config liveness.every_ms) rides the tick too.
  const { finestMs } = await heartbeatLoader.collect();
  const livenessEveryMs = () => (cfg.liveness?.every_ms > 0 ? cfg.liveness.every_ms : LIVENESS_EVERY_MS);   // read each liveness tick; the tick itself is sized at boot
  const livenessBackgroundEveryMs = () => (cfg.liveness?.background_every_ms > 0 ? cfg.liveness.background_every_ms : LIVENESS_BACKGROUND_EVERY_MS);   // a chat's unchanged background status, posted again; read each liveness tick
  const livenessBackgroundChangeMs = () => (cfg.liveness?.background_change_ms > 0 ? cfg.liveness.background_change_ms : LIVENESS_BACKGROUND_CHANGE_MS);   // a change to it waits this long after the last status; read each liveness tick
  const effectiveTickMs = tickMs > 0 ? Math.max(500, Math.min(tickMs, finestMs ?? tickMs, livenessEveryMs())) : tickMs;

  // The SINGLE guard (C7.7, plans/260722-COMMAND-SURFACE-ROADMAP.md phase 3), ONE guard with TWO
  // TRIGGERS since 2026-09-20: a RATE (`turns` non-human turns inside `window` MINUTES) and
  // REPETITION (the same line said again — "pause on repetition, not chatter"). A genuine human
  // message resets both; provenance decides who is human, not the display name (a mesh envelope
  // posted AS the operator counts). Replaces the flood-guard + mesh breaker. Config
  // `loop_guard.inbound: { turns, window }` (turns -1 = the whole guard off, window minutes -1 = pure
  // consecutive count). guardOverride reads the conversation's own `loop_guard.inbound` block
  // (conversations.yaml) so a busy relay room can loosen/disable it — else the node defaults apply.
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
  } catch { /* the registry's own readers report a broken file */ }
  try {
    const note = retiredSplitTunnelNote(cfg, await _loadState());
    if (note) log.line?.(`[boot] ${note}`);
  } catch { /* the registry's own readers report a broken file */ }
  // OUR OWN FRAME, told apart from a peer's — the guard's third bucket (stop-guard turnKind
  // 'echo'). THE EXISTING definition of "who are we": node-names.mjs fromOtherNode over
  // ownNodeNamesOf, read through getConfig() so a hot reload moves it like everything else. The
  // `!= null` is the unsigned case (a person): fromOtherNode is false for those too, and they are
  // not our echo.
  const fromThisNode = (ev) => ev?.fromNode != null && !fromOtherNode(getConfig(), ev);
  // THE SEND-RATE PAUSE (operator 2026-10-18; src/loop-guard.mjs bindChats): a chat whose Beeper sends
  // trip a per-chat rule (similar / burst / sustained) is paused HERE — the pause RESUME clears —
  // said in the chat, and logged ONCE to log_to_group. A mouth room counts as its home chat; the
  // shell is not Beeper. A line is compared as the loop guard reads it (normalizeLine).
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

  // PHASE 4 — room brain-member relay (design B: re-entry). Deliver a received room message to
  // each brain member (config.yaml members[]) whose mode admits it; each reply streams into the
  // room and re-enters the pipe as a synthetic non-human turn. chatgpt ONLY for now — adapterOf
  // dynamic-imports config/brains/<adapter>.mjs (memoized). A member reply is NOT an agent, so it
  // is stamped with the member id + a robot glyph via a dedicated member-scoped sender. The CDP
  // engine is the real cdp.streamFromTab (tests inject a fake). resolveMembers reads the room's
  // roster through resolveConvRoom — the SAME resolver /members WRITES through (createCommands
  // above), so the roster the relay reads is exactly the one the operator edited on this
  // conversation (bug fix 2026-07-23: previously the two resolved to different config.yaml files)
  // — plus, on `.tunnelRooms`, the name of any room that INVITED this chat in as a `wa-group`
  // member, which the relay re-enters the message into as a turn (see createMemberResolver's
  // header and room-relay.mjs's).
  // bridgeOf, like the persona sender's (32aa5c1). Without it this sender held ONE bridge --
  // the node's default mouth -- so a @member reply into a chat heard on the ear posted on the
  // mouth, naming a room that account does not have. The persona sender got the per-chat
  // resolver; this one was missed, and the defect stayed live for members only.
  // …and peerMouth, like the persona sender's (operator 2026-09-16, "every output of the spine comes
  // through the mouth"): without it a member's reply in a chat the mouth is in still came from the
  // operator's own account while E's reply beside it came from the mouth.
  const memberSender = createSender({ bridge: shellAwareBridge, bridgeOf: shellAwareBridgeOf, bodyEmojiOf: () => '🤖', labelOf: (id) => id, peerMouth, onLog: mouthLog });
  const _adapterMods = new Map();
  const roomRelay = createRoomRelay({
    resolveMembers: memberResolver,
    adapterOf: async (name) => {
      if (!name) return null;
      if (!_adapterMods.has(name)) _adapterMods.set(name, await loadAdapterModule(name));
      return _adapterMods.get(name);
    },
    // A member's tab lives in its ROOM's browser-group Chrome (the one resolver); refused → no browser.
    streamFromTab: async (o, ev) => { const { client } = await commands.chatChromeOf(ev?.surface, ev?.chatId); if (!client) throw new Error('no browser for this room'); return client.streamFromTab(o); },
    activateTarget: async (id, ev) => (await commands.chatChromeOf(ev?.surface, ev?.chatId)).client?.activateTarget(id),
    openStream: (memberId, chatId, opts = {}) => (opts.asBeing ? services.sender : memberSender).open(chatId, { being: memberId, replyTo: opts.replyTo ?? null }),
    placeChat: (chatId) => placeChat(chatId, '[relay]'),
    operatorOf: () => ({ name: getConfig().limbs?.app?.operator_name, verified: (ev) => ev.surface === 'mcp' || isOwner(ev, getConfig()) }),   // mcp reserves the operator's name; elsewhere only his own line
    showsMembers: (chatId) => !!httpPort?.owns(chatId),   // a chatbox's widget shows its team's lines
    // NO logRoomTranscript SEAM ANY MORE (operator 2026-08-31, a net deletion): a wa-group message
    // is RE-ENTERED into the room it tunnels into now, so the room's own ingestion writes its ONE
    // transcript record at the same chokepoint every other message goes through — and wakes the
    // room's agents while it is there. A second writer here would double that record.
    onLog: (m) => log.line?.(`[relay] ${m}`),
  });

  // The two provenance seams (operator 2026-08-31), both read through getConfig() so a hot
  // config reload changes them the same message it changes everything else: a chat that is some
  // agent's relay_channel is TRANSIT (no record, no chat dispatch — the messages live in Beeper),
  // and a frame carrying ANOTHER node's signature wakes nobody here. Own-node frames are
  // untouched: the room relay's tunnel carries this node's own fromNode across deliberately.
  // Per-turn timeout, opt-in (config turn_timeout_ms): absent/≤0 = none (operator 2026-10-26).
  const turnTimeoutMs = Number.isFinite(cfg.turn_timeout_ms) ? cfg.turn_timeout_ms : 0;
  // CONFIG WITHOUT RESTART (step B, 2026-10-16): the spine hands a changed config.yaml here (its tick,
  // and every message arrival). Same reader, same assertions as boot. Only restart-only keys
  // (config-swap.mjs RESTART_KEYS) leave the running config in place for the drained /restart,
  // gated by the NEW file's auto_restart_on_config_change; anything else is swapped in now, and what
  // boot built from it is rebuilt: the node's wake words, the shell header, the heartbeat set.
  let saidNameNote = namesMode.note;   // the cleaning line, once per distinct note (boot said its own)
  const applyConfig = () => {
    const next = readConfig() ?? {};
    try { assertConfig(next); } catch (e) { return { error: e?.message ?? String(e) }; }
    // A node_name that is not URL-like never refuses a reload: it is cleaned (namesModeOf), said once per change.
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
  // THE LAG PROBE (src/spine/lag-probe.mjs): the loop's delay + the queues, to log_to_group while it lags.
  const lagProbe = lagProbeIn ?? createLagProbe({
    config: () => getConfig()?.lag_probe, now,
    report: (text) => { const line = logMsg('lag_probe', { details: text }); return line ? logToGroup(line) : false; },
    note: (m) => log.line?.(`[lag] ${m}`),
    backlog: () => ({ fast: spine.stats(), turns: turns.busy() }),
  });
  // backgroundWork: what a restart drain waits for. Held by the daemon, it survives a spine restart, so
  // there is nothing to wait for; spawned by this spine (no daemon host), it dies with it.
  // allBackground: all of it, whoever holds it — what a /standdown ends (the daemon ends its sessions).
  // backgroundOutcome: how a finished task ended — what the chat's status marks it (✓ ✗ ⏹, ◦ not known).
  // The ingest box's open questions (ingest.auto false), kept across restarts (ingestTo, below).
  const ingestAsks = createIngestAsks({ path: join(EGPT_HOME, 'state', 'ingest-asks.json'), io, onLog: (m) => log.line?.(`[ingest] ${m}`), now, ttlMs: () => askTtlMs(cfg), onAdd: (a) => appAskFiled(a) });
  await ingestAsks.load();
  const askNoEdit = new WeakSet();   // open questions whose post would not take an edit: left alone, and a fresh line says the end
  let asking = null;                  // the tick's pass over them, while it runs (declared here: the spine's first tick is below)
  // Pins whose conversations.yaml sandbox_pin is gone are released on the tick (src/spine/sandbox-pins.mjs). Real node only.
  const sandboxPins = ingest ? createSandboxPinReleaser({ loadState: _loadState, evictWarm: (being, ev) => brain.evict(being, ev), onLog: (m) => log.line?.(`[sandbox-pins] ${m}`) }) : null;
  // Only where the transcription profile has a `synced` rung: the voice notes its wait missed, and the daily line about those left.
  const lateTranscripts = tx.syncedFrom.length ? createLateTranscripts({
    nodes: tx.syncedFrom, transcriptsOf: tx.transcriptsOf, asked: tx.asked, now, timeZone: transcriptTimeZone,
    statePath: join(EGPT_HOME, 'state', 'late-transcripts.json'),
    chats: async () => {
      const state = await _loadState();
      const all = Object.entries(state.contacts ?? {}).flatMap(([surface, m]) => Object.entries(m ?? {}).map(([chatId, e]) => ({ surface, chatId, chatName: e?.pushedName || chatId })));
      return Promise.all(all.map(async (c) => ({ ...c, path: await contacts.transcriptPathOf(c.surface, c.chatId, state) })));
    },
    platformIdOf: (chatId, id) => msgIds.resolve(chatId, id),
    pending: (chatId, id) => (background?.transcribing() ?? []).some((t) => t.chatId === chatId && (msgIds.displayOf(chatId, t.msgId) ?? String(t.msgId)) === id),
    deliver: (body, from) => spineLate.handleInbound({ body, from }),
    report: async (r) => { const line = logMsg('untranscribed_notes', r); if (line) { log.line?.(`[late-transcripts] ${line}`); await logToGroup(line); } },
    onLog: (m) => log.line?.(`[late-transcripts] ${m}`),
  }) : null;
  const spine = createSpine({ notePosted, lateTranscripts, timelines, ingested: appLinks?.observe, bridge, bridgeOf: rawBridgeOf, peerMouth, brain, turns, ...services, commands, mesh, actions, turnWork: appWork, backgroundWork: () => (cliHost ? [] : liveBackground()), allBackground: liveBackground, backgroundOutcome, background, beeperUpdate, egptUpdate, sandboxPins, warmPool: pool, advice, ingestAsk: { isAnswer: ingestConsumes, answer: answerIngest, ask: askMention, tick: asksTick }, guard, guardOverride, fromThisNode, say: sayOnce, logToGroup: (text) => logToGroup(text), logLine: logMsg, stopSwitch, isSelfChat, isTransit: (ev) => isRelayChannelChat(getConfig(), ev), remindClosed: closedChats.remind, roomRelay, readTranscript, readAccum, refreshConfig: heartbeatLoader.reload, applyConfig, configBootHash, readConfigHash, requestRestart: () => announceAndExit(43), radioRelay: radioRelay.relay, synthesize: vx.synthesize, voice: vx.voice, labelOf, timeZone: transcriptTimeZone, clock: { now }, log, turnTimeoutMs, livenessEveryMs, livenessBackgroundEveryMs, livenessBackgroundChangeMs, tickMs: effectiveTickMs, setInterval: setIntervalFn, clearInterval: clearIntervalFn, probe: lagProbe, intakeCap: () => intakeCap(lagProbe.load?.()), stopPhrase: () => getConfig()?.stop_phrase });
  appLiveTurns = spine.liveTurns;
  // Bind the advice service's answer-routing dispatch now that the spine exists: an
  // operator answer in the advice channel re-enters the pipe as a turn in the origin chat.
  advice.useDispatch(spine.handleInbound);
  spineLate = spine;   // …and the backlog gates' resume observation + /recap's wake backlog (see spineLate above)

  // PHASE 2 — bind each command action + register every heartbeat onto the
  // registry the spine ticks + write the readonly.yaml. The alive beat is a
  // spawned command now (echo beat > state/alive.txt), not an in-process closure.
  // Liveness is the alive.txt MTIME, so respawn is never coupled to turn duration
  // (a legit long brain turn must never get the node guillotined). Pump depth/age
  // still ride every command beat's env (spine.stats() → EGPT_QUEUE_*) for custom
  // beats that want them.
  await heartbeatLoader.activate({ stats: spine.stats, tickMs: effectiveTickMs });

  // Lines wait in their limbs until the held sessions are adopted: a turn must not open a key adoption is about to fill.
  let adoptionDone = null;
  const adopted = cliHost ? new Promise((r) => { adoptionDone = r; }) : null;
  spine.start({ after: adopted });
  mcpSeatAll();
  setTimeout(() => timelines.startBackfills(), 60_000).unref?.();   // a pending timeline backfill resumes a minute after boot, gently
  lagProbe.start();
  spine.tick();   // fire the first beat immediately so alive.txt exists at once
  announceClosed();

  // After adoption (a resumed note's turn must not open a key adoption is about to fill): reconcile the list,
  // then end each voice note the last spine left pending as a live one would (src/spine/background.mjs).
  // Audio only where that connection saves media (a per-chat ear does not); 🎧 off through the one placement.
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
  // ADOPT what the daemon held across the restart (src/cli-host.mjs): each session goes back into the
  // warm pool as it was — same process, background agents and all; what it emitted meanwhile is
  // replayed into it, so a finished task or reply wakes the being through the usual path. After the
  // spine exists, because that replay can wake it. Anything not adoptable is ended.
  if (cliHost) (async () => {
    const held = await readFile(heldFile, 'utf8').then(JSON.parse).catch(() => null) ?? {};   // none after a crash: where each started
    await unlink(heldFile).catch(() => {});
    for (const h of await cliHost.list()) {
      const m = h.meta ?? {};
      const [being, , surface, slug] = String(h.key ?? '').split(':');   // a fork's key adds :<fork>
      if (h.held) continue;   // this spine's own spawn, opened while the listing was in flight: nothing to adopt
      if (!m.opened || pool.has(h.key)) { log.line?.(`[cli-host] ending held ${h.key} pid ${h.pid} — ${m.opened ? 'the key is already open' : 'nothing to adopt it with'}`); cliHost.kill(h.hid); continue; }
      if (!defaultIsAlive(h.pid)) { log.line?.(`[cli-host] dropping held ${h.key} pid ${h.pid} — its process is gone`); cliHost.kill(h.hid); continue; }
      try {
        const a = await cliHost.adopt(h.hid);
        const link = m.link && beingLink.forBeing({ being, surface, slug, boxed: m.opened.sandboxed === true });
        brain.adoptKey(h.key, held[h.key] ?? m.conv);
        // A turn still running is shown at work again (the app's doors) until it ends.
        const conv = a.orphan ? brain.convOfKey(h.key) : null, marked = conv && turns.canMarkNow(conv.being, conv);
        const say = (state) => { if (conv && !marked) void services.transcript.turn(conv, { being: conv.being, id: `adopted:${h.key}`, state }); };
        say('working');
        pool.adopt(h.key, { onTurnEnd: () => say('done'), brainOptions: { ...m.opened, sessionId: a.sessionId ?? m.sessionId ?? null, adopt: a, ...(link ? { beingLink: { mint: () => link.mint(m.link) } } : {}) }, klass: m.klass, idleTtlMs: m.idleTtlMs, opened: m.opened, launch: m.launch ?? undefined });
        log.line?.(`[cli-host] adopted ${h.key} pid ${a.pid}${a.background?.length ? ` (${a.background.length} background task(s))` : ''}${a.orphan ? ' — a turn still running' : ''}`);
      } catch (e) { log.line?.(`[cli-host] could not adopt ${h.key}, ending it: ${e?.message ?? e}`); cliHost.kill(h.hid); }
    }
  })().catch((e) => log.line?.(`[cli-host] adoption failed: ${e?.message ?? e}`)).finally(() => { adoptionDone(); afterAdoption(); });
  else afterAdoption();

  // Feed the shell surface into the SAME dispatch (handleInbound is the spine's documented
  // direct-caller seam — the identical path bridge.onMessage/enqueue runs). Registered
  // before start() so an editor that dials in immediately is caught. start() BINDS the console
  // port (and holds it, which is the whole point — an unbound 23375 is squattable); it is
  // gated on the real-node flag like every other real-node side effect (whisper-reap,
  // transcriptor, ingest) so a test's boot() never binds a real port — an absent editor just
  // means the listener sits with no client, never crashing the boot path.
  shellPort.onMessage((msg) => spine.handleInbound(redirectShellToRoom(msg, { currentRoomOf: commands.currentRoomOf, claim: shellPort.claim })));
  if (ingest) shellPort.start();

  // Back-up announce: if we respawned from a lifecycle command (or a crash/wedge the daemon
  // caught — src/daemon-runtime.mjs writes the same fallback sidecar for those), tell Self (else
  // the first admin chat: announceChatId, above) with the commit we came up on. A cold boot with
  // NO sidecar at all (first-ever start, or either gap the fallback couldn't resolve a chat id
  // for either) still gets a plain "started" line below — the operator must never be silently
  // in the dark about a restart.
  // Gated on the real-node flag so tests don't read/send through it.
  //
  // BOTH LINES ARE SAID THROUGH sayOnce, NOT THE DEFAULT `bridge` (operator 2026-09-11; the
  // placement since 2026-09-16). This is the
  // earliest outbound of the process — nothing has arrived yet — but it does not need an arrival:
  // the target is this node's Self chat, declared in its own config, therefore a room on its EAR
  // (outboundConnectionFor / connectionHolding, above). Where the mouth is a different Beeper
  // account, "back up!" posted on the mouth WITH THAT ID is a room that does not exist — so the
  // mouth speaks only in its own room for the chat, when it is in it. No being to pass, so the
  // resolver reads this node's default mouth — byte-identical wherever the mouth can reach.
  if (ingest) (async () => {
    let sc; try { sc = JSON.parse(await readFile(sidecar, 'utf8')); } catch { sc = null; }
    if (sc) {
      try { await unlink(sidecar); } catch {}
      const nowSha = shortSha();
      const head = (sc.preSha && sc.preSha !== nowSha) ? `${sc.preSha} → ${nowSha}` : nowSha;
      const pids = (sc.pid && sc.pid !== process.pid) ? `pid ${sc.pid} → ${process.pid}` : `pid ${process.pid}`;
      const subject = gitOut(['log', '-1', '--format=%s']);
      // The app's server panel reads this: when, and from which commit to which (state/last-upgrade.json).
      if (/^\/upgrade/.test(sc.kind ?? '') && sc.preSha && sc.preSha !== nowSha) await writeFile(join(EGPT_HOME, 'state', 'last-upgrade.json'), JSON.stringify({ at: new Date(now()).toISOString(), from: sc.preSha, to: nowSha, kind: sc.kind })).catch((e) => log.line?.(`[announce] last-upgrade: ${e?.message ?? e}`));
      // `note` (daemon-runtime.mjs's boot-failure ladder, operator 2026-08-30) is the only
      // way the recovery reaches a human: it names what the daemon did on its own and, for a
      // dirty-tree rescue, which rescue/<ts> branch the operator's uncommitted work is on.
      // Absent on every other sidecar, which therefore renders byte-for-byte as before.
      // `outcome` (daemon-runtime.mjs addOutcome, 2026-11-03): what /upgrade or /rewind did.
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
    // ask_on_boot (src/tools/egpt-update.mjs): what is pending (eGPT commits, a Beeper update), as ONE
    // follow-up line to the same chat(s), after the line above — which never waits for the fetch.
    .then(async (chatId) => { const ask = await egptUpdate?.askOnBoot(); if (ask) await sayLifecycle(chatId, ask); })
    .catch((e) => log.line?.(`[announce] ${e?.message ?? e}`));
  // The sync switch stayed off (syncModeOf, above): why, once, to the admin chat.
  if (syncMode.why) {
    const line = logMsg('sync_refused', { why: syncMode.why });
    if (line) Promise.resolve().then(() => noticeToChannel({ configKey: 'admin_channel', text: line, what: 'sync', tag: 'sync' })).catch((e) => log.line?.(`[sync] ${e?.message ?? e}`));
  }

  // ONCE AT BOOT — the second of the drain's two moments (the other is after every turn). What a
  // being handed out while the spine was down would otherwise sit in its outbox until it happened
  // to take another turn, and a destination that was unreachable last time gets its retry here.
  // Gated on `ingest` like the announce above so a test's boot() never sweeps, fire-and-forget so
  // it cannot hold up the boot, and it says what it did in the Self chat — where every other boot
  // line already lands — through the same one placement.
  if (ingest) Promise.resolve().then(() => outboxDrain.atBoot({ chatId: selfChatId() })).catch((e) => log.line?.(`[outbox] boot sweep: ${e?.message ?? e}`));

  // `/to <chatId>` (2026-10-26): the text enters that chat as the owner's line, through the limbs'
  // own entry. Only a chat conversations.yaml already holds — the box never creates one.
  // ingest.show posts it there first; ingest.auto false holds it until an owner answers the post.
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
      // saved where a limb saves an inbound attachment (media.save), announced the way it announces one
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
  // One post through the one placement. Its id as the chat's own connection holds it, since that is
  // the copy an owner replies to: a local mouth's post is found there by its cross-account key.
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
    // not awaited, as the shell limb: the turn must not hold the box (a /restart behind it)
    spine.handleInbound({ body, from: {
      chatId, chatName: state.contacts[surface][chatId].pushedName ?? null,
      network: ingestNetwork(surface),
      userId: ownersOf(cfg, surface)[0] ?? null, senderName: cfg.user_name ?? null,
      authorized: true, via: 'ingest', msgKey: null, atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
    } }).catch((e) => log.line?.(`[ingest] /to ${chatId}: ${e?.message ?? e}`));
  }
  // A BEING'S MENTION allowed_users TURNED AWAY (operator 2026-11-07; spine classify hands it over after the record):
  // one question per being in the chat the line was said in, in the same store as the ingest box's. Whoever may wake
  // that being (the Operator, or its allowed_users lists) answers it (ingestAnswerOf); yes hands the line to the spine for that being alone.
  async function askMention(ev, asked) {
    const sender = ev.fromBeing;
    const kept = JSON.parse(JSON.stringify(ev));
    for (const { being, target } of asked) {
      // The question quotes the sentence that names the being, and answers under the being's own post (operator 2026-11-20).
      // That post's id (ev.msgId) is the chat's own connection's, so a local mouth's copy is not replied to by it.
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
  // ── /msg AS A REPLY ACTION, AND ITS ASK (operator 2026-11-27) ──────────────────────────────────────────────────
  // A being's "/<handle> msg <chat> <text>" is model-generated, like an order to a being: the spine parses it out of the
  // reply (reply-actions parseOne 'msg'), and executing it only ASKS. The question goes up in the chat the being wrote it
  // in, in the same store as the ingest box's, with the same countdown; an owner's yes (a reply or a reaction) sends it
  // through the heartbeat's own path (heartbeatDest + heartbeatOut: the text as written, its own-line /media files from
  // the being's OWN folder), a no drops it, the deadline expires it. config msg_approval: false sends at once. The same
  // ask serves a being's node-signed "/<handle> msg" line (commands msgTo); the operator's own typed line is not asked.
  // An approval covers exactly what the owner saw: the question shows the whole text, so a text longer than MSG_ASK_SHOWN
  // (the senders expose no per-surface limit to size it by) is refused, never cut. At most MSG_ASK_PENDING open per being per chat.
  const MSG_ASK_SHOWN = 600;
  const MSG_ASK_PENDING = 3;
  // The glyph leads so the being's name never opens the line as an address.
  const msgQuestion = (being, name, text) => `✋ ${labelOf(being)} → ${name}:\n${text}\n\nsend it? reply yes / no`;
  const msgExpired = (being, name, text) => `⌛ ${labelOf(being)} → ${name}:${text ? `\n${text}\n` : ''}\nexpired, not sent`;
  // The same, when several chats fit: the text (a being's only), then the numbered chats.
  const msgWhich = (being, msg, text, lines) => `✋ ${labelOf(being)} → ${msg.label}:${text ? `\n${text}\n` : ''}\n¿which chat? reply with the number, or no\n${lines.join('\n')}`;
  // A system line in the chat the being wrote it in; `ev` given = recorded in its transcript too.
  async function msgSay(chatId, text, ev = null) {
    try {
      if (ev) await services.transcript.log(ev, { text, being: 'system' });
      await sayOnce({ chatId, text, opts: { systemLine: true }, what: 'msg' });
    } catch (e) { log.line?.(`[msg] ${chatId}: ${e?.message ?? e}`); }
  }
  // The target, the way /msg and a heartbeat's to: find it: resolveTarget (never a chatbox or a being's own conversation),
  // a chat the being answers in, not this one. { hit } or { error }. The source is the chat itself (its ev, not a slug):
  // a topic or a fork has no slug of its own, and its folder — where a /media file must sit — is what its ev resolves to.
  // `scope` = the being's conversation ({ surface, chatId }, its own agent conversation when scoped); `origins` = the chats the line answered
  // comes from, besides the turns running at that scope (brain.runningChats). The being's reach beyond the chats it answers in is the
  // operator's own only when EVERY one of them is a signed-in connector's; an open connector among them, or the being's own conversation
  // being one, refuses; no turn known = answersIn as ever. The decision (`anywhere`) travels with the plan to msgDeliver.
  function originReach({ being, scope, origins = [] }) {
    const cfg = getConfig();
    const chats = [...origins, ...brain.runningChats(being, scope).map((c) => c.chatId)];
    if ([scope.chatId, ...chats].some((c) => isOpenConnector(cfg, c))) return { open: true, anywhere: false };
    return { open: false, anywhere: chats.length > 0 && chats.every((c) => isSignedInConnector(cfg, c)) };
  }
  async function msgPlan({ ev, being, term, scope = { surface: ev.surface ?? surfaceOf(ev.network), chatId: ev.chatId }, origins = [ev.chatId], operator = false }) {
    const reach = originReach({ being, scope, origins });
    if (reach.open) return { error: '/msg is not available in a public conversation' };   // anyone with the address speaks there: nobody asks, nothing is sent
    if (getConfig()?.msg === false) return { error: 'off on this node (msg: false)' };
    const surface = ev.surface ?? surfaceOf(ev.network);
    if (surface === 'http') return { error: 'not from a chatbox' };
    if (!being) return { error: 'it does not answer there' };
    const state = await _loadState();
    const anywhere = operator || reach.anywhere;
    // Exact name, slug or id. Offered and matched: only chats the being may reach, so a name it could not address is never shown.
    const hit = resolveChoose(state, term, { skip: MSG_SKIP_SURFACES, not: ev.chatId, accept: anywhere ? null : (_jid, entry) => answersIn(entry, being) });
    if (hit.choices) return { ...hit, error: choiceRefusal(state, hit), anywhere };
    if (hit.error) return { error: hit.error };
    if (hit.jid === ev.chatId) return { error: 'that is this chat' };
    if (!(anywhere || answersIn(getContact(state, hit.surface, hit.jid)?.entry, being))) return { error: `${being} does not answer in ${hit.name}` };
    if (!getContact(state, surface, ev.chatId)) return { error: 'this chat has no conversation on this node to send from' };
    return { hit, label: targetLabel(hit, surface), from: { surface, chatId: ev.chatId }, anywhere };
  }
  // The delivery, once approved: to the chat the plan found (by id, never the name again), the being still answering
  // there; the text through a beat's own output path (heartbeatOut), its /media files confined to the SOURCE chat's
  // folder. The destination's name, or throws (the reason is what the chat is told).
  async function msgDeliver({ being, from, to, text, anywhere = false }) {
    const state = await _loadState();
    if (!(anywhere || answersIn(getContact(state, to.surface, to.jid)?.entry, being))) throw new Error(`${being} does not answer in ${to.name} any more`);
    await placeChat(to.jid, '[msg]');   // nothing may have arrived in it since boot
    const dest = { ev: await services.identity.spineEvent(to.surface, to.jid), ownEv: await services.identity.spineEvent(from.surface, from.chatId), name: to.name };
    await heartbeatOut({ being, ns: from.chatId, dest, text, tag: { skipSignature: true }, recordAs: being, what: 'msg' });
    return dest.name;
  }
  // THE SEND API (`node "$EGPT_ASK_SPINE" send <target> [--file <rel>] [-- <text>]`, being-link `send chat`): a being says
  // something into another chat it already answers in, WITHOUT the operator's yes — and it is always recorded: the same
  // delivery /msg uses after approval (msgDeliver → heartbeatOut: transcript line as the being, then the chat's own limb).
  // A bot never hears its own Telegram messages, so this is the one way a bot send reaches a transcript. Only an unboxed
  // being at access_level regular|all (never sandbox, reader, a remote being); the target is /msg's own (msgPlan:
  // surface qualifier, ids, "answers in"). One audit line each: who, from, to, length — never the text.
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
  // { error } = refused (the caller says it); otherwise asked, or (msg_approval: false) already sent.
  // Several chats fit the target (plan.choices): the question lists them and the number answers it, the same store and the
  // same ways as yes / no. A line of the mcp limb has nobody to tap an answer: it is refused with the list and each target.
  // `operator`: the operator's own typed /msg: its question needs no approval of the text, and shows none.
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
  // The reply action's limb (reply-actions runOne 'msg'): a refusal is said in the chat, recorded; true = asked or sent.
  async function msgLimb(a, ev, being) {
    const r = await msgRequest({ ev, being, term: a.target, text: a.text });
    if (!r.error) return true;
    log.line?.(`[msg] ${being} → ${a.target}: refused — ${r.error}`);
    await msgSay(ev.chatId, `/msg: ${r.error}`, ev);
    return false;
  }

  // ── /question AS A REPLY ACTION (operator 2026-12-21) ─────────────────────────────────────────────────────────
  // A being's "/question #<id> <text>": posted in the chat, as the being, a quote-reply to #<id>, and filed in the SAME store as the
  // asks above (same deadline and countdown), so the app's Pending tab lists it. Its numbered lines at the end ("1. …", "2. …") are the
  // choices; none = yes / no. The answer is the operator's own line in the chat (a reply, a number, a reaction: ingestConsumes) or the
  // Pending tab's, which answerIngest posts for him; either way the being reads it as any chat line, replying to the question.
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
  // The surface that holds a chat (its bucket in the state), or undefined.
  const surfaceOfChat = (state, chatId) => Object.keys(state.contacts ?? {}).find((surface) => state.contacts[surface]?.[chatId]);

  // The yes / no to an open question: a reply to one of its posts, or a reaction on one. An owner answers the
  // ingest box's; a refused mention's is answered by whoever may wake its being (mayWake: the Operator, always, then
  // the being's allowed_users lists, which join), so an owner answers it whatever those lists say, even [].
  async function ingestAnswerOf(ev) {
    const ask = ingestAsks.find(ev.chatId, ev.kind === 'reaction' ? ev.msgId : ev.kind === 'text' ? ev.replyToId : null);
    const agent = ask?.being && Object.entries(cfg.agents ?? {}).find(([k]) => k.toLowerCase() === ask.being)?.[1];
    const may = ask && (ask.being ? mayWake(ask.being, agent, ev, { state: await _loadState(), config: cfg, chatId: ask.chatId }) : isOwner(ev, cfg));
    const said = ev.kind === 'reaction' ? reactionEmoji(ev.body) : ev.body;
    // A question that lists chats is answered by a number (or no); yes picks nothing.
    const choices = ask?.msg?.choices ?? ask?.question?.choices;
    const pick = may && choices ? numberOf(said, choices.length) : null;
    // A being's /question is answered by any reply or reaction of an owner; a number only picks one of its choices.
    const yes = !may ? null : ask.question ? true : ask.msg?.choices ? (pick != null ? true : answerOf(said) === false ? false : null) : answerOf(said);
    return yes == null ? null : { ask, yes, pick };
  }
  // Does the spine consume this line as the answer to an open question (and route it to no being)? A /question's answer in the chat
  // is the exception: it takes the ask and goes on as ordinary chat, so the being reads it (no await between has and take).
  async function ingestConsumes(ev) {
    const a = await ingestAnswerOf(ev);
    if (a?.ask.question) { if (ingestAsks.has(a.ask)) await ingestAsks.take(a.ask); return false; }
    return a != null;
  }
  // ── AN OPEN QUESTION RUNS OUT (operator 2026-11-07) ─────────────────────────────────────────────
  // Every question carries a deadline (ingest.ttl_ms). Its post says the minutes left and is edited as they
  // go (once a minute: the shown value is the whole minutes, rounded up); at the deadline the entry leaves the
  // store, the post is edited to say it expired and a line is logged. It rides the spine's tick (ingestAsk.tick),
  // no timer of its own. A connection that cannot edit gets the clock time it closes at instead of a countdown.
  function canEditPost(chatId) { return typeof (shellPort.owns(chatId) ? shellPort : outbound(null, chatId).bridge)?.editStatus === 'function'; }   // the console has no edit verb
  function askShown(text, expiresAt, chatId) {
    if (expiresAt == null) return { text, minutes: null };
    if (!canEditPost(chatId)) return { text: withDeadline(text, expiresAt, transcriptTimeZone), minutes: null };
    return { text: withCountdown(text, expiresAt - now()), minutes: minutesLeft(expiresAt - now()) };
  }
  // What an entry keeps to run its clock: nothing at all when the question never expires.
  function askClock(expiresAt, shown, id, text, expired) { return expiresAt == null ? {} : { expiresAt, shown, post: { id: id == null ? null : String(id), text, expired } }; }
  // The one outbound edit path (/edit's: makeOutbound say, the target named to a local mouth by its key) on the
  // post's own id. editStatus, the port's edit of a signed system line, not editOwn: its sent-by-us guard reads a
  // memory Telegram loses at a restart, and this id is one this store took from our own post. Never throws.
  async function editAskPost(chatId, id, text) {
    if (id == null) return false;
    try {
      const out = outbound(null, chatId);
      return !!(await out.say(async (on, room, own) => own != null && !!(await on.editStatus?.(room, own, text)), { msgId: id, keyOf: out.keyOf(id, 'edit'), what: 'ingest edit' }));
    } catch (e) { log.line?.(`[ingest] ${chatId}: could not edit #${id} — ${e?.message ?? e}`); return false; }
  }
  // An entry with no `post` was asked before expiry existed (or with ttl 0): its post never showed a countdown, so
  // it ends in the log alone, no edit and no line in the chat. One with a post whose edit fails is said as a new line.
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
    await ingestAsks.mark(ask, { shown: minutes });   // before the edit: a failed one is not tried again within the minute
    if (!(await editAskPost(ask.chatId, p.id, withCountdown(p.text, ask.expiresAt - at)))) {
      askNoEdit.add(ask);
      log.line?.(`[ingest] ${ask.msg ? '/msg' : ask.question ? '/question' : ask.being ? `@${ask.being}` : '/to'} ${ask.chatId}: the post #${p.id} would not take an edit — its countdown stays as posted`);
    }
  }
  function asksTick(at) {
    if (asking || !ingestAsks.list().length) return asking;
    asking = (async () => {
      for (const ask of ingestAsks.list()) {
        if (!ingestAsks.has(ask) || !Number.isFinite(ask.expiresAt)) continue;   // answered meanwhile / never expires
        try { await (ask.expiresAt <= at ? expireAsk(ask) : countdownAsk(ask, at)); }
        catch (e) { log.line?.(`[ingest] ${ask.chatId}: ${e?.message ?? e}`); }
      }
    })().catch((e) => log.line?.(`[ingest] open questions: ${e?.message ?? e}`)).finally(() => { asking = null; });
    return asking;
  }
  // Resolves once no pass over the open questions is running. The tick starts one and does not wait for it, so a
  // test that pulses the spine awaits this (exposed below) instead of sleeping.
  async function asksIdle() { while (asking) await asking; }
  const answeredBy = new WeakMap();   // ask → the ev whose answerIngest took it: who won a race (answerPending)
  // The app's Pending tab (app.mjs /app/pending): the live questions, shaped; and an answer as the operator's text reply to one.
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
    if (ask.question && ['app', undefined].includes(surfaceOfChat(await _loadState(), chatId))) return 'bad';   // an app chat's own lines do not go through a door: answered there
    const ev = { kind: 'text', chatId: ask.chatId, replyToId: String(id), body: String(answer), network: 'app', authorized: true, isSender: false, userId: 'operator', senderName: String(cfg.limbs?.app?.operator_name ?? '').trim() || 'operator' };
    if (!await ingestAnswerOf(ev)) return ingestAsks.has(ask) ? 'bad' : 'gone';
    await answerIngest(ev);
    return answeredBy.get(ask) === ev ? 'ok' : 'gone';
  }
  async function answerIngest(ev) {
    const a = await ingestAnswerOf(ev);
    if (!a || !ingestAsks.has(a.ask)) return;   // has + take with no await between: of two answers at once, one takes it
    answeredBy.set(a.ask, ev);
    await ingestAsks.take(a.ask);
    const { chatId } = a.ask;
    if (a.ask.question) {   // only the Pending tab's answer gets here (an answer in the chat is ordinary chat, ingestConsumes): post it as the operator's reply to the question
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
    return a.ask.being ? spine.dispatchApproved(a.ask) : await dispatchIngest(chatId, a.ask.body);   // `{ turn }`, as a command's
  }

  // Command ingest: drop /restart, /upgrade or /rewind <ref> into
  // EGPT_HOME/state/ingest (operator 2026-07-03: the ingest box lives under state/ now).
  const ingestLine = async (line) => {
    // The shell editor's self-announce — poke the shell-port limb. Normally a no-op (the
    // limb has held the console port since boot); it matters when the BIND failed and the
    // limb is backing off, where this makes it re-listen NOW so the editor has something
    // to dial. Not a lifecycle command.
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
    if (syncAddressed) {   // the same reader and handler over the synced, addressed dirs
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

  return {
    spine, bridge, shellPort, pool, peerNodes,           // shellPort: the second LIMB — exposed so its regulation is assertable, like bridge's
    telegramPort,                                        // null unless limbs.telegram is wired
    httpPort,                                            // null unless limbs.http is wired
    appPort, appDevices, appPhone,                              // null unless limbs.app is wired
    get cfg() { return cfg; },                           // the LIVE config (swapped by applyConfig)
    peerMouth,                                           // null on a node with no peer_spine — exposed for the same reason: "absent means absent" is assertable
    noticeToAdmin,                                       // the notice compaction says (log_to_group, else admin_channel) — exposed so it is assertable without a cooling timer
    timelines,                                           // the operator's timelines — exposed so the group's resolution is assertable
    logToGroup,                                          // the per-command audit sink (config.log_to_group) — exposed for the same reason: the generalized resolve+post is assertable without running the whole dispatch
    requestLogin,                                        // the spine's being-facing auto-login entry ("egpt can request to log in") — exposed so its outcome is assertable without a live Chrome
    dispatchHeartbeatPost, dispatchHeartbeatTurn,        // the heartbeat send paths — exposed so silent-vs-own-chat routing is assertable (like noticeToAdmin), no spine tick needed
    ingestLine,                                          // the ingest box's handler — exposed so a dropped file is assertable without the watcher
    turnsIdle: () => turns.busy().length === 0,          // no turn in flight — exposed so a test ends after its last reply is written, not before
    beingLink,                                           // the being-link (identify/ask) — exposed so a being's send request is assertable without a socket
    asksIdle,                                            // the open questions' tick pass, awaitable — exposed so a pulse of the spine is assertable without sleeping

    stop: () => {
      // No alive-timer teardown: the beat is a heartbeat now, riding the spine's
      // tick timer, which spine.stop() clears.
      ingestWatcher?.stop();
      for (const w of addressedWatchers) w.stop();
      compaction.stop();
      transcriptorWorker.stop();   // stops BOTH the resident whisper-server + the :23390 endpoint
      whisperWatch?.then((h) => h?.stop());   // stops watching :8089 (never stops the server it watched)
      synthesizerWorker.stop();    // stops the :23391 endpoint
      shellPort.stop();            // close the console listener + the seated editor's socket
      for (const w of peerLiveness.values()) w.stop();   // stop probing the peer spines
      lagProbe.stop();
      screenHub.stop();
      frontDoor?.stop();
      syncthing?.stop();
      knowledgeMirror?.stop();
      answerer?.stop();
      const bridgesStopped = spine.stop();
      return Promise.all([background?.flush(), statsSettled(), bridgesStopped]);   // the last state/background.json and state/stats writes: await them before removing the profile
    },
  };
}
