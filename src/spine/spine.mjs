// spine.mjs — the true spine (rewrite). One legible loop with explicitly-wired
// layers, replacing the ~7,000-line `startSpineRuntime()` god-closure.
//
//   > egpt is a simple loop that executes heartbeats and receives/sends
//   > messages through a brain.
//
// The whole heart is below: boot wires PORTS (injected interfaces the loop
// depends on) and SERVICES (domain logic), then the loop drains an inbound queue
// and ticks on a timer. See SPINE-REWRITE-PLAN.md §2.
//
// The single discipline that prevents re-drift into a god-closure: every
// dependency is INJECTED via createSpine({...}); the loop wires every
// cross-service call. No service reaches into another through a shared closure.
// That injection is also what makes the whole pipe unit-testable with a fake
// Bridge + fake Brain — no network, no Claude process (tests/spine-pipe.test.mjs).
//
// Phase 1 scope (SPINE-REWRITE-PLAN.md §4, §6): the receive → gate → brain →
// reply → send pipe, proven against fakes. Mesh forwarding, voice/media, and the
// shell/slash console are layered in after v1, each behind its service seam.
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTurns } from './turns.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';
import { INTAKE_LANES } from './lag-probe.mjs';
import { createLiveness, workOf } from './liveness.mjs';
import { logLine as logLineOf } from '../tools/template.mjs';
// WHICH CONNECTION AN OUTBOUND GOES OUT ON — the ONE resolver (sender.mjs makeOutbound), not a
// fourth local copy of `bridgeOf(being) ?? bridge`.
import { makeOutbound, elapsed } from './sender.mjs';
import { isBrainFailureResult } from '../brain-errors.mjs';
import { replyLine, contextSinceLastTurn, contextNotGiven, promptWithRecentContext, bodyForMessageId, promptWithQuotedMessage, RECENT_CONTEXT_MAX_CHARS } from '../transcript-log.mjs';
import { isHumanTurn, turnKind, parseStopWord, pauseNotice, isStopPhrase, STOP_PHRASE } from '../stop-guard.mjs';
import { SHELL_SURFACE } from './identity.mjs';
import { mentionHits, withoutAddress, isDeliberateSilence, isSilenceReply } from '../auto-mode.mjs';
import { lifecycleExit } from './ingest.mjs';
import { isLiveStreamFrame } from '../dispatch-line.mjs';
import { cleanForSpeech } from '../speech-clean.mjs';
import { SPINE_VOICE } from '../bridges/limb-panel.mjs';

// ---------------------------------------------------------------------------
// Ports — the interfaces the loop depends on (injected, never global). §2b.
// ---------------------------------------------------------------------------
/**
 * @typedef {object} Bridge   A chat surface (WhatsApp/Telegram via Beeper, shell, ext).
 * @property {(cb: (msg: any) => void) => void} onMessage  register inbound handler
 * @property {(chat: string, text: string) => void} send   one-shot outbound
 * @property {() => void} [stop]
 *
 * @typedef {object} Brain   A warm/cold being turn. The warm pool hides behind this.
 * @property {(being: string, ev: InboundEvent, onPartial?: Function, ctx?: object) => Promise<{text: string, sessionId?: string}>} turn
 * @property {(being: string, ev: InboundEvent) => Promise<'none'|'same_sender'|'any'>} [allowNewInput]  this conversation's resolved steer policy (operator 2026-08-30). OPTIONAL — absent ⇒ never steer
 * @property {(being: string, ev: InboundEvent) => Promise<false|{ack: Promise<{ok: boolean, reason?: string}>}>} [steer]  hand this message to the turn already streaming. FALSE = nothing happened (queue as usual); otherwise `{ack}`, the session's later word on whether the MODEL took it — the only thing the 👀 may be placed on (operator 2026-09-09; see src/spine/turns.mjs). OPTIONAL — absent ⇒ never steer
 * @property {(being: string, ev: InboundEvent) => Promise<{surface: string, chatId: string, pinned?: boolean}>} [scopeOf]  WHICH conversation this being's INSTANCE lives in — its thread, warm process and run config (src/spine/identity-scope.mjs, operator 2026-08-31). The address the per-conversation turn FIFO must key on, since that FIFO is what keeps one warm entry to one turn. `pinned` marks a being PINNED node-wide, as opposed to one whose chats share a scope by membership — only the pin suppresses the cycle prepend (2026-09-01, runReplyTurn). OPTIONAL — absent ⇒ the event's own address, i.e. every conversation is its own instance
 * @property {(being: string, ev: InboundEvent) => Promise<string>} [accessLevel]  this conversation's RESOLVED access_level for this agent — the level its turn runs at. The per-chat loop guard only compares it to 'all': a META ENGINEER is beyond that guard (operator 2026-09-16, isMetaEngineer). OPTIONAL — absent ⇒ no meta engineers, the guard is unchanged
 *
 * @typedef {object} Store   contact ops + thread/state persistence (conversations-state).
 * @property {(rec: {ev: InboundEvent, reply: any, being: string}) => void} [recordThread]
 *
 * @typedef {object} Clock   { now() } — injected for testability.
 * @property {() => number} now
 *
 * @typedef {object} Log     { line, file } — boot/diagnostic output sink.
 * @property {(s: string) => void} [line]
 */

// ---------------------------------------------------------------------------
// The message envelope — the carrier of every spine contract. §3. Built ONCE by
// the identity service (`identity.build`), consumed by all paths (C7.6e).
// ---------------------------------------------------------------------------
/**
 * @typedef {object} InboundEvent
 * @property {'whatsapp'|'telegram'|'shell'|'signal'} surface  the conversation SURFACE (the slugDir bucket), mapped from the bridge's origin network
 * @property {string} node      entry point the message arrived through — a TRANSPORT tag, never a node name ('wa'|'tg'|'sig'|'sh')
 * @property {string} chatId    stable chat/room id (gating + delivery key — never a display name)
 * @property {string} chatName  the chat's display title (rendering only)
 * @property {string} senderId  stable sender id
 * @property {string|null} senderName  the sender's display name; null when the bridge has none
 * @property {string|null} msgId    stable, addressable message id (#id); null when the surface has none
 * @property {string|null} replyToId  the QUOTED message's id (rendered `re #<id>`); null when this is not a reply
 * @property {number} ts        epoch ms
 * @property {string} body      the message text, node signature already RENDERED to a legible `<node>` (no raw tag bytes reach any downstream reader)
 * @property {'text'|'reaction'|'edit'} kind   an utterance, or a stage-direction (reaction/edit: bracket-wrapped, references its own target in the body)
 * @property {{atEStart: boolean, atEAnywhere: boolean, replyToBot: boolean}} mention  mention status the bridge already computed — the gating service's input
 * @property {boolean} backlog  older than bridge start (a woken node's replay): transcript-logged as backfill, NEVER dispatched
 * @property {string|null} lineMode  the mode THIS line is gated by when it is not its conversation's (a chatbox's support line: 'accum'); gating.decide reads it, null on every other inbound
 * @property {boolean} authorized  sender is an allowed_user on this surface — on a shared account every own-account send reads true, so this is NOT a provenance test
 * @property {boolean} isSender    arrived on OUR OWN account (the operator, a peer node, or our own echo)
 * @property {boolean} isVoice     the body is a voice-note transcription
 * @property {{id: string, kind: string}|null} fromMember  the ROSTER MEMBER this turn was re-entered from by the room relay — a brain member whose reply this is, or the invited group whose message this is, tunnelled into the room it joined; null on every genuine inbound
 * @property {string|null} fromNode   WHICH NODE's spine committed this text. null = UNSIGNED (a human, the ordinary case); '' = SIGNED BY A NODE WE CANNOT NAME; otherwise the node name. Read by the guard (isHumanTurn: OUR OWN output is not a human turn) and by the room relay. A signed line wakes only a being it explicitly addresses (@mention or a quote of its post), never by fall-through or mode (handleFast, operator 2026-10-18)
 * @property {{surface: string, chatId: string, chatName?: string}|null} origin  WHERE this message ACTUALLY ARRIVED, when a synthetic re-addressed it elsewhere (the room relay's wa-group tunnel). The address above is its IDENTITY (thread/warm process/queue/access_level); this is its PROVENANCE, read ONLY by the gates that ask "where did this arrive" (router.mjs's surface pin + fallback_handle roster question). null on every genuine inbound ⇒ those gates read ev itself
 * @property {string|null} via   'ingest' when the ingest box's `/to` typed it (the line's entry point renders as `.ingest`); null on every other inbound
 * @property {boolean} recorded  ALREADY ON THE RECORD: a limb's stand-in for the echo its surface never delivers (Telegram: a bot never receives its own posts). The being's reply line is the record, so the ingestion point skips it; everything else runs as for any echo. false on every genuine inbound
 * @property {string} [line]    the formatted dispatch line every brain sees, built once here (C7.6e)
 * @property {any}    raw       the bridge's original `from` payload
 */

// ---------------------------------------------------------------------------
// Services — domain logic the loop orchestrates (DI-wired at boot). §2c.
// ---------------------------------------------------------------------------
/**
 * @typedef {object} Services
 * @property {{ build: (msg: any) => InboundEvent }} identity            classify + build the dispatch line
 * @property {{ resolve: (ev: InboundEvent) => { being: string, mention?: object } }} router   @being → { local being target, mention ride-along } (a sibling routed by its own @name rides a synthetic mention for its gate)
 * @property {{ decide: (being: string, ev: InboundEvent, mention?: object, opts?: { denied?: boolean }) => Promise<{mode: string, receives: boolean, mayReply: boolean}>,
 *             surfaces: (decision: object, replyText: string) => boolean }} gating   per-conversation mode → run/surface decisions
 * @property {{ open: (chatId: string) => { update: (partial: any) => void, finish: (reply: any) => Promise<void>, fail?: (e: any) => void } }} sender   live-stream delivery (open → update* → finish)
 * @property {{ log: (ev: InboundEvent, reply?: any) => void }} transcript   "file is the conversation"
 * @property {{ runDue: (now: number) => void }} heartbeats               due-heartbeat scan + accum flush
 */

// The agent a routed target is GATED as. A LOCAL target is its own being; a MESH (relay) target
// routes with `being: null` — the being it dispatches to is nobody local — but the router carries
// the relay AGENT's name on the mesh descriptor, so THAT is whose mode governs it (operator
// 2026-07-25: `@don` gets its own mode instead of borrowing another being's).
const gateAs = (t, fallback) => t?.being ?? t?.mesh?.being ?? fallback;

// An ambient 'on' turn still running this long opens its ⏳ train (operator 2026-10-18).
const AMBIENT_OPEN_MS = 10_000;
// A turn that never opens its ⏳ and posts its reply whole at finish: a quiet one, and every one with
// the emoji train (dispatch.thinking_train, operator 2026-11-03).
const whole = (d) => !!(d.quiet || d.emoji);
// Such a turn opens on its first real text only, under the final reply's gate (operator 2026-11-11): no tool use, timer
// or steer opens it, the train on the line is the liveness (operator 2026-12-04, reversing 2026-11-04).
// Text that is still only a polite silence, or the start of one ('.', '..'), opens nothing: a silence stays unseen.
const silentSoFar = (t) => isSilenceReply(t) || isSilenceReply(`${String(t ?? '').trim()}...`);

/**
 * Build the spine. Nothing starts until start(). All deps are injected so the
 * pipe is exercisable end-to-end against fakes.
 *
 * @param {{ bridge: Bridge, brain: Brain, store?: Store, clock?: Clock, log?: Log,
 *           tickMs?: number, setInterval?: Function, clearInterval?: Function } & Services} deps
 */
export function createSpine({
  bridge, brain, store,
  // bridgeOf (operator 2026-08-30, multi-connection Beeper): OPTIONAL (being) => Bridge. The
  // spine's OWN two direct bridge sends — the steer-ack react and the voice-out media attach,
  // both below, both keyed on the being `to` — bypass sender/actions (which already take a
  // per-being bridgeOf, boot-wired) and must ride the SAME being's connection, not always the
  // node's default one. Absent, or returning nullish for a given being, falls straight back to
  // `bridge` above — BYTE-IDENTICAL to before for every existing caller/test.
  bridgeOf = null,
  // boot's makePeerMouth — the mouth the sender and the limbs are handed (operator 2026-09-16:
  // "every output of the spine comes through the mouth"). The voice attach asks it through
  // makeOutbound `say`, as /media does. Null (every one-number node, every test) ⇒ never asked.
  peerMouth = null,
  // THE TURN MACHINERY (src/spine/turns.mjs, operator 2026-08-31): the per-conversation FIFO, the
  // in-flight/queued count, the live-turn identity, the key derivation and the allow_new_input
  // steer. OPTIONAL, and boot.mjs ALWAYS passes it — because it must be THE SAME INSTANCE the
  // mesh service got, or a relayed turn and a local turn in one conversation queue on two
  // different maps under the same key, which is precisely the concurrency the FIFO exists to
  // prevent. Absent (every test, every older caller) → this spine builds its own private one,
  // which is byte-for-byte the pre-extraction closure.
  turns: injectedTurns = null,
  identity, router, gating, sender, transcript, heartbeats,
  timelines = null,                    // optional (src/spine/timelines.mjs): { capture(ev, { human }) } — the operator's timelines: fed at the ingestion point (any surface)
  ingested = null,                     // optional observer (ev, { human }) => void: every line the ingestion point takes, any surface; fire and forget, never touches routing
  commands,                            // optional §2c command intercept (operator slash commands)
  mesh,                                // optional §2c mesh service (Phase 4b cross-node relay)
  actions,                             // optional §2c reply-actions service (E's limbs: react/reply/media/edit/delete emitted in a reply)
  advice,                              // optional §2c advice service (mode: auto — /ask + operator-answer routing)
  ingestAsk = null,                    // optional { isAnswer(ev), answer(ev), ask(ev, [{ being, target }]), tick(now) } — the open yes/no questions (boot): the ingest box's (an owner answers) and a refused mention's (its being's allowed_users, or an owner, answer); tick(now) counts their time down and expires them, on this pulse
  guard = null,                        // optional §2c stop-guard: the per-channel loop-breaker + RESUME (createStopGuard, boot-wired). Null = pipe runs unguarded (tests).
  stopSwitch = null,                   // optional §2c KILL SWITCH (boot-wired): { present(): does EGPT_HOME/STOP exist, async pull(why): warn in why.chatId (capped, best-effort) + write the file + take the SERVICE down }. Two call sites, both on paths that already exist — tick() (the operator touched the file; no chatId, so nothing to warn) and classify() (the chat safe word, which carries its chat). Null = no kill switch (tests).
  stopPhrase = () => STOP_PHRASE,      // () => the kill phrase (boot: config stop_phrase; unset → STOP_PHRASE, '' → off)
  isSelfChat = () => false,            // (ev) => is this message in THE SELF CHAT — the operator's own command channel (boot: networks.whatsapp.admin_chat_ids[0]). The ONLY chat the safe word is honoured in (operator 2026-07-26). Default false = FAIL-CLOSED: an un-wired spine has no chat kill switch at all, which is the safe direction for a switch that takes the service down.
  // A RELAY CHANNEL IS TRANSIT, NOT A CONVERSATION (operator 2026-08-31: "when a message arrived
  // to a 'egpt-mesh-*' channel, it must be treated as a transit message. the log if required is in
  // beeper itself"). OPTIONAL (ev) => boolean, boot-wired to src/spine/node-names.mjs's
  // isRelayChannelChat — the set of relay channels derived from THE routing table (agentRoutes),
  // never re-derived here. Two readings below, and they are different facts: handleFast skips the
  // RECORD (no slug, no transcript.md, no stats), classify skips the ordinary-chat DISPATCH (no
  // thread). Default false = a node with no relay channels is byte-identical to before.
  isTransit = () => false,
  // A BEING DOES NOT WAKE ON A FRAME ANOTHER NODE'S SPINE COMMITTED (operator 2026-08-31).
  guardOverride = null,                // optional (surface, chatId) => { turns?, window? } | null — the conversation's per-channel guard override (conversations.yaml). Null = node defaults only.
  fromThisNode = () => false,          // (ev) => did THIS node's own spine commit this text? boot: `ev.fromNode != null && !fromOtherNode(getConfig(), ev)` — the SAME ownNodeNamesOf set every other "who are we" question reads. The guard's third bucket (stop-guard turnKind 'echo'): our own ⏳ placeholder coming back through Beeper is bookkeeping, so it neither counts toward the loop cap nor resets it (kg 2026-09-20, "🌴FAMILIA MUESTRA🌴"). Default false = never our own frame, byte-identical to before.
  logLine = (kind, vars) => logLineOf({}, kind, { node: '?', ...vars }),   // (kind, vars) => the text for a system_messages kind, or null when blanked (boot: config.yaml system_messages)
  logToGroup = null,                   // optional (text) => Promise — boot's log_to_group poster (node-prefixed there). Liveness reports a being that did not answer whether its long background work is still needed. Null ⇒ the note is all there is.
  backgroundWork = null,               // optional () => [{ being, chatId, description, since }] — every warm session's live background tasks (boot: the pool's); the restart drain waits for them
  allBackground = null,                // optional, same shape — every live background task whoever holds the process (boot: the pool's); what a /standdown ends
  backgroundOutcome = null,            // optional ({ being, chatId, taskId }) => { status, message } | null — how a finished background task ended, as its session's CLI said it (boot: the pool's); the chat's status marks it. Null ⇒ not known (◦)
  background = null,                   // optional registry (src/spine/background.mjs): pending voice notes at the ingestion point, agents mirrored on the tick
  beeperUpdate = null,                 // optional (src/tools/beeper-update.mjs): its 6-hourly Beeper check rides the tick
  egptUpdate = null,                   // optional (src/tools/egpt-update.mjs): its 6-hourly look at the checkout's upstream rides the tick
  lateTranscripts = null,              // optional (src/spine/late-transcripts.mjs): the other node's late voice transcriptions, recorded here; rides the tick
  sandboxPins = null,                  // optional (src/spine/sandbox-pins.mjs): releasing pins whose conversations.yaml sandbox_pin is gone rides the tick
  warmPool = null,                     // optional (src/warm-sessions.mjs): its memory-pressure eviction rides the tick
  remindClosed = null,                 // optional (ev) => Promise — closed_chats' reminder (src/spine/closed-chats.mjs remind)
  say = null,                          // optional ({ chatId, text, what }) => Promise<boolean> — boot's sayOnce, i.e. THE outbound placement (sender.mjs makeOutbound `say`), the same one the STOP confirmation and the lifecycle lines go through. The ONE thing the spine says on its own account: the loop guard's pause notice (operator 2026-09-20: "if the bridge pauses, it must emit warning in the channel with instructions on how to recover, instead of leaving everybody hanging"). Null (tests, a bare pipe) ⇒ a pause is logged and nothing is posted.
  // RECENT CONTEXT read seam (operator 2026-07-26) — `(chatId, {chatName, network}) =>
  // Promise<string|null>`, the conversation's transcript.md. THE SAME function boot
  // already wires into the beeper bridge for the voice-note reuse path, handed here
  // rather than re-derived: one resolver, so this can never read a different chat's file.
  // Null (every existing pipe path) = the option cannot engage — byte-identical to before.
  readTranscript = null,
  // ONE ACCUM FROM A CHAT AND ITS SI+ SIDE GROUP (operator 2026-11-20) — `(chatId, {chatName, network, being}) =>
  // Promise<string|null>`: the text mode:accum reads when the chat has a side group (src/spine/accum.mjs; their
  // transcripts joined in time order), null when it has none. Null / absent = readTranscript's text, as before.
  readAccum = null,
  // CONFIG REFRESH ON MESSAGE ARRIVAL (2026-08, replacing the old tick-based hot reload):
  // optional () => Promise<void>, called at the top of handleFast for every inbound message —
  // boot.mjs wires it to re-scan the config resolver + reload the heartbeat set (see
  // heartbeat-loader.mjs's reload()). Awaited: config reads for THIS message (brainpool,
  // transcription) must see the fresh result, and the resolver's own scan is cheap (a handful
  // of small file reads) relative to the turn-dispatch machinery around it. Null (every
  // existing pipe path / test) = the option cannot engage — byte-identical to before.
  refreshConfig = null,
  // CONFIG CHANGE (step B, 2026-10-16): see maybeApplyConfigChange + tick. All injected; null = inert.
  applyConfig = null,                  // () => { changed } | { restart, autoRestart } | { error } — boot's swap of a changed config.yaml
  configBootHash = null,               // the hash of the config boot read
  readConfigHash = null,               // () => string|null — live config content hash; null = absent/malformed/partial (ignore, wait)
  requestRestart = null,               // () => void — boot wires announceAndExit(43), the ingest /restart's own path
  roomRelay = null,                    // optional §Phase-4 room brain-member fan-out (createRoomRelay, boot-wired): delivers a received room message to each brain member per mode, streams the reply back, and RE-ENTERS it as a non-human turn. Null = no web-brain members (byte-identical to before).
  radioRelay = null,                   // optional (ev) => Promise<void> — air a WhatsApp voice note on the internet radio station its room is joined to (createRadioNoteRelay, boot-wired). Called ONLY for ev.isVoice + humanTurn(ev) (below), fire-and-forget with its own catch — a side effect that must never touch the message path. Null = no radio relay (byte-identical to before).
  synthesize = null,                   // optional (text, voice, log) => Promise<Buffer|null> — voice-reply TTS (createVoiceSynthesis, boot-wired). Null = no voice pipeline wired (byte-identical to today: every reply is text).
  voice = null,                        // optional string — the persona's own voice name (voice_service's active profile.voice). Null = voice-out can never render even if synthesize is set (falls back to text).
  notePosted = null,                   // ({ being, ev, text, id, via }) once a reply is delivered (boot: its id on the record, for the app's doors)
  labelOf = (being) => String(being ?? ''),   // a being's DISPLAY NAME — THE resolver (boot.mjs labelOf: the agents-registry `name:`, else the map key), the same one the sender and the transcript service are handed. The accum boundary needs it because a reply line's speaker IS that name since 2026-08-28. Default identity (tests, an un-wired caller) = the key, which is what the record used to carry.
  timeZone = null,                     // the node's config default_time_zone (boot-resolved) — the zone the CYCLE's reply lines render in, the same clock identity/transcript use so the accumulated prompt never disagrees with the file. null → UTC, unchanged.
  clock = { now: () => Date.now() },
  log = {},
  tickMs = 0,
  livenessEveryMs,                     // () => ms — every live message's pulse (config liveness.every_ms, read each tick); undefined → liveness.mjs default
  livenessBackgroundEveryMs,           // () => ms — a chat's unchanged background status, posted again (config liveness.background_every_ms, read each tick); undefined → liveness.mjs default
  turnWork = null,                     // optional (item) => void — told each turn's start and end as a Work item (boot: the app's node work)
  livenessBackgroundChangeMs,          // () => ms — a change to it waits this long after the last status (config liveness.background_change_ms, read each tick); undefined → liveness.mjs default
  // Per-turn timeout, opt-in (config turn_timeout_ms). ≤0/absent = none (operator 2026-10-26).
  // On expiry the turn fails visibly and its warm entry is evicted.
  turnTimeoutMs = 0,
  setInterval: setIntervalFn = globalThis.setInterval,
  clearInterval: clearIntervalFn = globalThis.clearInterval,
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  // Randomness for the auto-mode humanization (dwell + typing time), injected so
  // tests are deterministic. Defaults to Math.random.
  rng = Math.random,
  probe = null,                        // optional lag probe (src/spine/lag-probe.mjs): times the fast-phase steps + the tick
  intakeCap = () => INTAKE_LANES,      // () => how many chats' fast phases may run at once (boot: lag-probe intakeCap over the last load sample)
} = {}) {
  for (const [name, dep] of Object.entries({ bridge, brain, identity, router, gating, sender, transcript, heartbeats })) {
    if (!dep) throw new Error(`createSpine: missing required dependency '${name}'`);
  }
  const note = (s) => { try { log.line?.(s); } catch {} };
  const timed = probe?.time ?? ((name, ev, fn) => fn());
  // The chat goes to the resolver too (operator 2026-09-11/09-12) — the same argument sender.mjs
  // and reply-actions.mjs pass. Asked about the being alone it answers with the being's MOUTH, so
  // on a node whose mouth is the second account the voice attach rode a connection that does not
  // have ev.chatId's room at all and the send was DROPPED. Its one caller holds `ev`.
  // …and the MOUTH is asked too (2026-09-16): the attach is said through makeOutbound `say`.
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onLog: note });
  // The shared turn machinery, or our own private one (see the option's note above). Built with
  // the SAME bridge/bridgeOf pair `outbound` uses, because the steer-ack react it owns is one of
  // the spine's own direct bridge sends and must ride the acked being's connection.
  const turns = injectedTurns ?? createTurns({ brain, bridge, bridgeOf, peerMouth, log });
  // COMMANDS KEEP THE NODE-WIDE ORDER the single pump gave them: a handler rewrites
  // conversations.yaml / rooms.yaml without the registry lock. Chats run at once now; commands do not.
  const inCommandOrder = makeSerialByKey();
  const ordered = (fn) => (...a) => inCommandOrder('commands', () => fn(...a));
  if (commands) commands = new Proxy(commands, { get: (t, k) => (k === 'run' && typeof t[k] === 'function' ? ordered(t[k].bind(t)) : Reflect.get(t, k)) });
  // LIVENESS (src/spine/liveness.mjs): a running turn and a chat's background work stay visibly
  // alive in the chat; long background work is asked about through the wake path below.
  const liveness = createLiveness({ sender, allBackground, outcomeOf: backgroundOutcome, now: () => clock.now(), everyMs: livenessEveryMs, backgroundEveryMs: livenessBackgroundEveryMs, backgroundChangeMs: livenessBackgroundChangeMs, stopped: () => !!stopSwitch?.present(), timeZone, labelOf, note, ask: (o) => wakeOnBackground(o), report: logToGroup, format: logLine, onTurn: turnWork ?? undefined });

  // --- GUARD (C7.7): the SINGLE per-channel loop-breaker + human STOP/RESUME, wired at
  //     THIS chokepoint (handleFast) through which every inbound turn flows. Injected, so
  //     a pipe built without it is byte-identical to before. The channel key is the
  //     conversation (surface + chatId). "human" is decided by PROVENANCE (isHumanTurn) —
  //     a mesh envelope posted AS the operator is NON-human, so it counts toward the cap
  //     instead of resetting it (the 2026-06-19 hole a name-based counter missed). ---
  const guardChannel = (ev) => `${ev.surface}:${ev.chatId}`;
  // THE envelope predicate — mesh.mjs owns the wire format, and this is the ONE way to ask.
  // Read TWICE and only twice: by isHumanTurn's provenance gate just below (an envelope is not a
  // human turn), and by handleFast's guard-channel derivation (an envelope carries no channel at
  // all). Hoisted rather than repeated, because those two answers must never be able to disagree.
  const isEnvelope = (ev) => !!mesh?.isEnvelope?.(ev);
  // A REACTION's msgId is its TARGET, so it says nothing about who reacted — and no being's reaction
  // reaches the spine (dropped at the bridge, or said as text). Every reaction here is a person's.
  const wasSentByUs = (e) => e.kind !== 'reaction' && !!bridge.wasSentByUs?.(e.chatId, e.msgId);
  const humanTurn = (ev) => isHumanTurn(ev, { isEnvelope, wasSentByUs });
  // …and the THREE-WAY reading the loop guard needs (stop-guard turnKind): 'human' resets,
  // 'being' counts, and 'echo' — THIS node's own output re-entering — does neither. Built from
  // the same two predicates humanTurn is, plus fromThisNode, so the two can never disagree.
  const kindOf = (ev) => turnKind(ev, { isEnvelope, wasSentByUs, fromThisNode });
  // Is this message a LIFECYCLE command (/restart, /upgrade, /rewind)? The operator's
  // recovery path, exempt from the guard (see classify). Reuses the ONE mapping the command
  // path itself dispatches on — no second list of "which commands are lifecycle" — and is
  // side-effect-free here (no writeRewindTarget passed, so /rewind writes nothing).
  const isLifecycle = (ev) => lifecycleExit(String(ev?.body ?? '').trim()) != null;
  // Is this routed target a META ENGINEER? (operator 2026-09-16: "meta engineers are beyond the
  // bridge" / "a meta engineer is an `access_level: all`, all-powerful agent" — GENOME I8, "E is
  // gated; meta-engineers are not".) The level is the one a TURN runs at, so it is asked of the
  // Brain — brainpool's resolveConv walks per-conversation → conversation_defaults → 'sandbox'
  // (the default since 2026-09-23; it was 'regular') —
  // and only compared here: no list of names, no flag. 'sandbox' is not 'all'. The agent asked
  // about is the one the target is GATED as (gateAs), so a relay target asks about its relay
  // agent. OPTIONAL seam: a Brain without it has no meta engineers and the guard is unchanged. An
  // unreadable level is not a meta engineer — the guard keeps applying.
  async function isMetaEngineer(t, ev) {
    if (typeof brain.accessLevel !== 'function') return false;
    const agent = gateAs(t, null);
    try { return (await brain.accessLevel(agent, ev)) === 'all'; }
    catch (e) { note(`guard: access level of ${agent} unreadable — guarded as usual: ${e?.message ?? e}`); return false; }
  }
  // Count a NON-HUMAN turn toward the loop guard (resolving any per-conversation override) and
  // auto-STOP the channel when either trigger — the RATE or REPETITION — trips. The tripping
  // turn still runs; the STOP pauses the NEXT one (blocked() is checked at the top of every
  // dispatch path).
  async function guardCountNonHuman(ev, channel, crossBeingWake = false) {
    // NO CHANNEL, NO COUNT — an ENVELOPE (see handleFast). Without this the count would pile up
    // under a literal `null` key shared by every relay channel on the node, and stopChannel(null)
    // refuses it, so it could only ever log a stop that never happened.
    if (channel == null) return;
    // OUR OWN ECHO IS NOT A TURN (operator 2026-09-20). E's ⏳ placeholders, posted through the
    // mouth account and re-entering on the ear, filled MUESTRA's cap in five seconds. Bookkeeping
    // neither counts nor resets. EXCEPT a same-node CROSS-BEING wake (E→E+): it IS real chatter and
    // must count exactly as a cross-node one does, or a runaway E↔E+ never auto-STOPs (2026-10-13).
    if (kindOf(ev) === 'echo' && !crossBeingWake) return;
    const override = guardOverride ? await Promise.resolve(guardOverride(ev.surface, ev.chatId)).catch(() => null) : null;
    const action = guard.noteBeing(channel, override, { body: ev.body, author: ev.senderId ?? ev.senderName ?? '' });
    if (action === 'stop') {
      guard.stopChannel(channel);
      const why = guard.reasonOf(channel);
      note(`guard: ${channel} auto-STOP — ${why}`);
      // …AND SAY SO WHERE IT HAPPENED, once, with the way out (operator 2026-09-20: "if the
      // bridge pauses, it must emit warning in the channel with instructions on how to recover,
      // instead of leaving everybody hanging"). Only the STOP, never the warn. Through the ONE
      // placement (boot's sayOnce); a channel nobody can speak to still has the log line above.
      // ⚠ bypassLoopGuard, and a 3s cap, for the same two reasons the STOP confirmation has both
      // (boot.mjs): the notice announces a flood, so it must not QUEUE behind that flood at the
      // outbound ceiling — an unseen pause notice is the hanging this ruling exists to end — and
      // the fast pump must not wait on a send that is slow to come back.
      if (say) {
        try {
          await Promise.race([
            say({ chatId: ev.chatId, text: pauseNotice(why), opts: { bypassLoopGuard: true }, what: 'guard' }),
            new Promise((r) => { const t = setTimeoutFn(r, 3000); t?.unref?.(); }),
          ]);
        } catch (e) { note(`guard: could not announce the pause in ${channel}: ${e?.message ?? e}`); }
      }
    } else if (action === 'warn') note(`guard: ${channel} nearing the loop cap (${guard.countOf(channel)})`);
  }

  // --- the inbound LANES (event-driven half; operator 2026-10-18: "same channel is linear,
  //     different channels in parallel, memory-cpu aware so no starvation"). Bridge callbacks push;
  //     each lane runs the FAST phase — identity → command/mesh → route → gate → open THIS mention's
  //     placeholder → dispatch its turn — one message at a time, in arrival order. A lane is the
  //     chat the message arrived in (surface + chatId), found with no lookup: anything asked before
  //     the ingestion point (the turn scope: brain.scopeOf → contacts.resolve) would create the
  //     conversation before ingestion seeds it. Chats that share a turn scope still share its turn
  //     FIFO. Different lanes run at once, at most intakeCap() of them; a lane that ran one message
  //     goes to the back of the line, so a busy chat never starves another.
  //     The brain turn is not run inline: it goes onto the PER-CONVERSATION FIFO (turnBy), so a
  //     second mention while a train is in flight QUEUES behind it, and a different conversation's
  //     turn runs concurrently. Each entry carries its enqueue time so stats() can report the
  //     oldest pending message's age. ---
  const lanes = new Map();        // lane key -> entries in arrival order; [0] runs while the key is in `running`
  const ready = [];               // lane keys waiting for a slot
  const running = new Set();
  const waiting = new Set();      // entries not started yet (insertion = arrival order)
  // THE MACHINERY ITSELF LIVES IN src/spine/turns.mjs NOW (operator 2026-08-31). It was
  // closure-private here, which is why src/spine/mesh.mjs's relayDispatch — the RESPONDER of a
  // cross-node relay — could not reach any of it and called brain.turn bare: a relayed turn got
  // no FIFO, no queued placeholder, no steer and no scopeOf, and a second message in the same
  // conversation opened a second bare "🤔 thinking…". boot.mjs builds ONE instance and injects it
  // into BOTH services, so a relayed turn and a local turn in the same conversation queue on the
  // same key (they already derive the same one — f70edce). These aliases keep every call site
  // below spelled exactly as it was; the move is otherwise behaviourally empty.
  const turnBy = turns.serial;                 // per-conversation turn FIFO (the §7 "one turn at a time per key")
  const bumpTrain = turns.bump;                // convKey -> in-flight+queued turn count (drives the queued placeholder)
  const dropTrain = turns.drop;
  const steerLiveTurn = turns.steerLiveTurn;   // the allow_new_input weave (see turns.mjs for the ruling + the measurement)

  // --- Per-conversation CYCLE accumulation (operator 2026-07-04: "when addressing the
  //     queued messages … it should accumulate messages, even E's own past replies in
  //     the cycle"). While a turn is in flight, ambient lines pile up per conversation:
  //     non-mention chatter (the logged-only branch) AND E's OWN delivered replies. When
  //     a QUEUED turn finally starts it drains that buffer and prompts with the whole
  //     accumulated cycle ENDING with its own mention line — the model sees one coherent
  //     timeline block, not just its lone mention. An IMMEDIATE turn (nothing was ahead)
  //     drains-and-discards it and keeps today's single-line prompt, so the drained
  //     buffer also marks the baseline the NEXT turn's cycle starts from.
  //
  //     Source = THIS in-memory buffer, not a transcript.md re-read: E's own reply is
  //     pushed at the exact turn-completion chokepoint (below), so the buffer CAN'T miss
  //     it (the operator's "can't miss E's own replies" bar), and there is no file
  //     offset/parse/ordering race — the mention's inbound line is itself only written to
  //     transcript.md at turn completion, so a re-read would race it. Bounded (CYCLE_CAP)
  //     so a chat that chatters without ever mentioning E can't grow it without limit.
  const CYCLE_CAP = 40;
  const cycleBy = new Map();                    // convKey -> string[] (ambient lines, arrival/delivery order)
  function pushCycle(key, line) {
    const s = String(line ?? '').trim();
    if (!s) return;
    const arr = cycleBy.get(key) ?? [];
    arr.push(s);
    while (arr.length > CYCLE_CAP) arr.shift();
    cycleBy.set(key, arr);
  }
  function drainCycle(key) { const arr = cycleBy.get(key) ?? []; cycleBy.delete(key); return arr; }

  // --- AUTO-MODE HUMANIZATION (operator 2026-07-05, "it should take time to answer …
  //     they wander off like a normal person"). AUTO CHATS ONLY — every other mode is
  //     byte-for-byte unchanged. Two timers, both PRE/POST the turn (never inside the
  //     turn-timeout budget), both randomized via the injected rng:
  //
  //     1) DWELL (pre-turn): a person messaging an auto chat does NOT get an instant
  //        reply. The message is logged + accumulated into the cycle, and a randomized
  //        dwell is armed; more messages RESET/extend it (a human reads the whole burst,
  //        then answers once). When the dwell expires ONE turn fires, draining the whole
  //        accumulated burst. Bounded by a hard CAP from the first message so a chatty
  //        burst can't starve the reply forever.
  //     2) TYPING TIME (pre-send, in runReplyTurn): the plain post-once send is delayed
  //        by a typing-speed function of the reply length, so the reply doesn't land the
  //        instant the model finishes.
  //
  //     Constants (why these): DWELL 45s floor (a person doesn't pounce) to a 4-min ceiling
  //     for the common uniform window, with a ~15% chance of a longer tail out to 8 min
  //     (the "wandered off" case) — the operator's suggested ~45s–4min "with occasional
  //     longer tails". CAP 10 min from the FIRST message: matches the turn-timeout budget
  //     (the node's "this long = act now" bound) and no human ignores an active chat much
  //     longer before answering the burst; a re-arming burst therefore can't push the reply
  //     past 10 min. Pending dwells are IN-MEMORY: a restart loses them (the next message
  //     re-arms — acceptable).
  const DWELL_MIN_MS = 45_000;
  const DWELL_MAX_MS = 240_000;      // 4 min — top of the common uniform window
  const DWELL_TAIL_MS = 480_000;     // 8 min — ceiling of the occasional long tail
  const DWELL_TAIL_P = 0.15;         // ~15% of arms draw the long tail
  const DWELL_CAP_MS = 600_000;      // 10 min hard cap on TOTAL dwell from the first message
  function dwellDuration() {
    const base = DWELL_MIN_MS + rng() * (DWELL_MAX_MS - DWELL_MIN_MS);            // 45s–4min uniform
    const tail = rng() < DWELL_TAIL_P ? rng() * (DWELL_TAIL_MS - DWELL_MAX_MS) : 0; // occasional +0–4min
    return base + tail;
  }
  // Typing time ≈ 50 wpm (~5.7 chars/word → ~210 ms/char), jittered ±30% (≈40–65 wpm),
  // a 2s floor for a one-liner and a 90s cap so a long reply can never wedge the send.
  const TYPING_MS_PER_CHAR = 210;
  const TYPING_JITTER = 0.3;
  const TYPING_MIN_MS = 2_000;
  const TYPING_CAP_MS = 90_000;
  function typingDelay(text) {
    const base = String(text ?? '').length * TYPING_MS_PER_CHAR;
    const jitter = 1 + (rng() * 2 - 1) * TYPING_JITTER;        // 0.7–1.3
    return Math.min(TYPING_CAP_MS, Math.max(TYPING_MIN_MS, base * jitter));
  }
  async function sleepTyping(text) {
    const ms = typingDelay(text);
    if (!(ms > 0)) return;
    await new Promise((resolve) => { const t = setTimeoutFn(resolve, ms); t?.unref?.(); });
  }

  // Pending dwells, keyed by turnKey. Each holds the LATEST triggering ev (what the fired
  // turn quotes/records) + firstAt (the CAP anchor). The burst content itself lives in the
  // cycle (cycleBy), so a fired dwell just drains it — no separate message buffer.
  // `marks`: each burst line's emoji train (markOf), carried to the one turn that answers them all.
  const dwellBy = new Map();
  function armDwell(turnKey, { marks = [], ...ctx }) {
    const existing = dwellBy.get(turnKey);
    const firstAt = existing?.firstAt ?? clock.now();
    if (existing?.timer) clearTimeoutFn(existing.timer);
    const remaining = Math.max(0, DWELL_CAP_MS - (clock.now() - firstAt));       // shrinks as the burst runs
    const wait = Math.min(dwellDuration(), remaining);
    const timer = setTimeoutFn(() => { fireDwell(turnKey).catch((e) => note(`dwell ${turnKey}: ${e?.message ?? e}`)); }, wait);
    timer?.unref?.();
    dwellBy.set(turnKey, { ...ctx, marks: [...(existing?.marks ?? []), ...marks], timer, firstAt });
  }
  // A message arriving mid-dwell (incl. the operator's own accumulated line) re-arms the
  // timer, keeping the SAME trigger — no-op when no dwell is pending. `trigger` rides with the
  // ev it belongs to (the handle-stripped dispatch line, 2026-09-11): it is a property of THAT
  // message, so re-arming must carry it or the fired burst falls back to the raw line.
  function extendDwell(turnKey) {
    const cur = dwellBy.get(turnKey);
    if (cur) armDwell(turnKey, { to: cur.to, ev: cur.ev, mention: cur.mention, pinned: cur.pinned, trigger: cur.trigger });
  }
  // The dwell expired: re-read the gate (a mid-dwell /agents auto flip AWAY from auto cancels the
  // pending dwell cleanly — the timer fires but dispatches NO turn; the accumulated cycle
  // stays for whenever a turn next runs). Robust to any mode change without cross-service
  // wiring. Still auto → dispatch ONE reply turn onto the per-conversation FIFO, draining
  // the whole accumulated burst (`burst`: prompt with the drained lines verbatim — each of
  // them is its own message and was recorded as one at arrival).
  async function fireDwell(turnKey) {
    const entry = dwellBy.get(turnKey);
    if (!entry) return;
    dwellBy.delete(turnKey);
    const { to, ev, mention, pinned, trigger = null, marks = [] } = entry;
    let d;
    const drop = () => { for (const m of marks) m.off(); };
    try { d = await gating.decide(to, ev, mention, { reacts: marksHere(to, ev) }); }
    catch (e) { drop(); note(`dwell ${turnKey}: re-decide failed — ${e?.message ?? e}`); return; }
    if (d.mode !== 'auto' || !d.mayReply) { drop(); note(`dwell ${turnKey}: mode ${d.mode} — dwell dropped (no auto reply)`); return; }
    const at = d.replyChatId ?? null;                 // the chat's automatic SI+ group (see openAndRunReply)
    const replyTo = at ? null : (ev.msgId ?? null);   // quote UNIFORMLY — including auto (see openAndRunReply)
    const ahead = bumpTrain(turnKey);
    const out = sender.open(at ?? ev.chatId, { being: to, replyTo, auto: true, origin: at ? null : ev.chatId });
    // `trigger` (operator 2026-09-11) — the handle-stripped dispatch line of the message that
    // armed this dwell. It is the BASE only when the drained cycle came back empty (a burst with
    // lines prompts with those verbatim), and each of those lines was already stripped on its way
    // into the cycle; this closes the one case that is not.
    const work = atWork(to, ev, d, ahead);
    turnBy(turnKey, () => runReplyTurn({ to, ev, d, out, replyTo, turnKey, queued: ahead > 0, burst: true, pinned, trigger, marks, work }));
  }

  // enqueue resolves when THIS message's turn (if any) completes, so a caller — and
  // the pipe tests — can await a message end-to-end even though the pump itself
  // returns as soon as the fast phase has dispatched the turn.
  const intake = new Set();                     // seam (idle): the messages enqueued and not yet settled
  const askWork = new Set();                    // seam (idle): the refused-mention questions being asked
  function enqueue(msg) {
    let settle; const done = new Promise((r) => { settle = r; });
    let ev = null;
    try { ev = identity.build(msg); } catch { /* handleFast builds it again and reports why */ }
    intake.add(done); done.then(() => intake.delete(done));
    const entry = { msg, at: clock.now(), settle, ev };
    const key = `${ev?.surface}\0${ev?.chatId}`;
    waiting.add(entry);
    const lane = lanes.get(key);
    if (lane) lane.push(entry);                   // waiting or running: it takes this one in order
    else { lanes.set(key, [entry]); ready.push(key); drain(); }
    return done;
  }
  function drain() {
    while (ready.length && running.size < Math.max(1, intakeCap() || 0)) {
      const key = ready.shift();
      running.add(key);
      runLane(key);
    }
  }
  async function runLane(key) {
    const lane = lanes.get(key);
    const entry = lane[0];
    waiting.delete(entry);
    let r;
    try { r = await handleFast(entry.msg, entry.ev); }
    catch (e) { note(`inbound: ${e?.message ?? e}`); }
    // settle the caller's promise when this message's turn (if any) finishes;
    // a message that runs no turn (logged-only / command / off) settles now.
    Promise.resolve(r?.turn).then((v) => entry.settle(r?.joined ? { joined: r.joined } : v), entry.settle);
    lane.shift();
    running.delete(key);
    if (lane.length) ready.push(key); else lanes.delete(key);
    drain();
  }
  // Intake observability: how many messages have not started their FAST phase and how long the
  // oldest has waited. 0/0 when empty. Bookkeeping, not machinery.
  function stats() {
    const oldest = waiting.values().next().value;
    return { queueDepth: waiting.size, oldestMs: oldest ? clock.now() - oldest.at : 0 };
  }

  // Process a message end-to-end (fast phase + its turn). Bridge inbound flows
  // through enqueue/pump; direct callers (tests, the mesh seam) use this.
  async function handleInbound(msg) {
    const r = await handleFast(msg);
    if (r?.turn) await r.turn;
  }

  // --- THE RESTART DRAIN (operator 2026-09-28, verbatim: "yes, restart should wait for turns in
  //     progress"). ---
  //
  //     THE INCIDENT. kg, 16:10 that day: a deploy (setup/upgrade.ps1 drops /upgrade into the ingest
  //     box) bounced the spine while being Ken had a live turn in chat user4 — the operator's
  //     steered message had just been taken (`[warm] … the model ACKNOWLEDGED the steered message`)
  //     and Ken was running a WebSearch. /upgrade left the moment it was read, the turn died with
  //     the process, and the operator's question was never answered.
  //
  //     SO /restart AND /upgrade WAIT NOW. A restart comes straight back, so this
  //     spine KEEPS SERVING while it waits: every new message is received, recorded and answered as
  //     before. Refusing or holding them would only widen the window in which a message lands on a
  //     spine about to die and comes back after the restart as backlog, which is never dispatched.
  //     The drain ends at the first poll (once a second) that finds nothing in flight, so a turn
  //     that starts DURING the drain extends it; nothing in flight at the start means no wait at
  //     all — `done` runs synchronously, exactly as fast as before.
  //
  //     "IN FLIGHT" IS turns.mjs's `trains` (turns.busy()). trains is the instance boot shares with
  //     the mesh, so it also sees a fired auto-mode dwell and a relayed turn this node is answering
  //     for another — and it NAMES the conversations, which is what the log and state/draining.json
  //     report.
  //     What this does NOT see, said here rather than tracked twice: a heartbeat `agent:` turn
  //     (boot calls brain.turn directly), a room-relay brain-member capture (room-relay.mjs keeps
  //     its own per-tab chain), and a message still in its fast phase — the restart window every
  //     exit already had. A pending (unfired) dwell is not a turn either, per the standing ruling
  //     above: a restart loses it and the next message re-arms.
  //
  //     NO CAP (operator 2026-10-26: "remove any 'safety limit'"): turns are waited for as long as
  //     they run, like background work. Every RESTART_DRAIN_NOTICE_MS the logging group is told;
  //     `force` (/restart force) leaves without waiting.
  //
  //     ONLY 42/43 COME HERE (boot's announceAndExit). /rewind is the way BACK from bad code and
  //     must not wait on a turn that code is writing; STOP never reaches announceAndExit (it is the
  //     kill switch — "point blank"); a daemon wedge-kill is a SIGTERM to a spine that cannot drain.
  const RESTART_DRAIN_NOTICE_MS = 30 * 60_000;   // a long wait is told to the logging group this often
  const RESTART_DRAIN_POLL_MS = 1_000;
  const RESTART_DRAIN_LOG_MS = 30_000;
  const RESTART_DRAIN_BG_SETTLE_MS = 10_000;   // quiet after background work ends: its wake turn starts once the CLI's own turn on it ends (warm-cli; 2-3 s measured 2026-10-30)
  let restartDrain = null;   // { since, lastLog, timer, done, onWait, background, purpose, noticeAt, bgSeenAt } while an /upgrade or /restart waits
  function inFlightTurns(lines = false) {
    const busy = turns.busy();
    if (lines && !busy.length && intake.size) busy.push(['a line just taken', intake.size]);
    return { busy, n: busy.reduce((sum, [, c]) => sum + c, 0), list: busy.map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(', ') };
  }
  // BACKGROUND WORK (step C, 2026-10-16): a restart kills each warm `claude` THIS spine holds (none
  // when the daemon holds them — boot's backgroundWork) and its background agents, so the drain waits
  // for them too (`background: false`, /standdown: not). `force` (/restart force) waits for nothing,
  // turns included. Work a turn starts mid-drain is not blocked, only marked.
  function liveBackground(since) {
    const now = clock.now();
    return (backgroundWork?.() ?? []).map((b) => ({ ...b, running: elapsed(now - b.since), duringDrain: b.since >= since }));
  }
  const bgLabel = (b) => `${b.being}/${b.chatId}: ${b.description} (${b.running}${b.duringDrain ? ', started during the drain' : ''})`;
  const whatOf = (t, bg) => [t.n && `${t.n} turn(s)`, bg.length && `${bg.length} background task(s)`].filter(Boolean).join(' and ');
  const whoOf = (t, bg) => [t.n && t.list, ...bg.map(bgLabel)].filter(Boolean).join('; ');
  function skipInFlight(since, background) {
    const t = inFlightTurns();
    const bg = background ? liveBackground(since) : [];
    if (t.n || bg.length) note(`drain: force — not waiting for ${whatOf(t, bg)}: ${whoOf(t, bg)}`);
  }
  // What the drain publishes (boot writes it to state/draining.json for setup/upgrade.ps1): at the
  // start and with every 30 s line, so the script always prints who the spine is waiting for now.
  // Fire-and-forget like every other side effect this file hands out, with its own catch.
  function publishDrain(d, t, bg) {
    const background = bg.map((b) => ({ being: b.being, chatId: b.chatId, description: b.description, since: new Date(b.since).toISOString(), running: b.running, duringDrain: b.duringDrain }));
    const rec = { since: new Date(d.since).toISOString(), busy: t.busy.map(([k]) => k), turns: t.n, background };
    Promise.resolve().then(() => d.onWait?.(rec)).catch((e) => note(`drain: could not publish the drain state — ${e?.message ?? e}`));
  }
  // `purpose` names what waits in the log lines: /update beeper drains the same way and does not exit.
  function drainForRestart(done, { onWait = null, force = false, background = true, purpose = 'restarting', lines = false } = {}) {
    if (restartDrain) {
      if (!force) { note('drain: already waiting for turns in flight — no second drain'); return 'the drain already under way'; }
      const d = restartDrain;   // the operator's override reaches the drain already waiting
      skipInFlight(d.since, d.background);
      endRestartDrain(`drain: force — ${d.purpose} after ${Math.round((clock.now() - d.since) / 1000)}s`);
      return '';
    }
    const since = clock.now();
    if (force) { skipInFlight(since, background); done(); return ''; }
    const t = inFlightTurns(lines);
    const bg = background ? liveBackground(since) : [];
    if (!t.n && !bg.length) { done(); return ''; }
    // NOT unref'd: while it waits, this timer is what keeps the process here to leave with 42/43.
    restartDrain = { since, lastLog: since, done, onWait, background, lines, purpose, noticeAt: since + RESTART_DRAIN_NOTICE_MS, bgSeenAt: bg.length ? since : null, timer: setIntervalFn(pollRestartDrain, RESTART_DRAIN_POLL_MS) };
    note(`drain: waiting for ${whatOf(t, bg)} before ${purpose} — ${whoOf(t, bg)} (no cap — /restart force skips the wait; new messages are still answered)`);
    publishDrain(restartDrain, t, bg);
    return whatOf(t, bg);
  }
  function pollRestartDrain() {
    const d = restartDrain;
    if (!d) return;
    const t = inFlightTurns(d.lines);
    const bg = d.background ? liveBackground(d.since) : [];
    const now = clock.now();
    const waited = now - d.since;
    if (!t.n && !bg.length) {
      if (d.bgSeenAt != null && now - d.bgSeenAt < RESTART_DRAIN_BG_SETTLE_MS) return;   // a finished task's wake may be on its way
      endRestartDrain(`drain: nothing in flight after ${Math.round(waited / 1000)}s — ${d.purpose}`); return;
    }
    if (bg.length) d.bgSeenAt = now;
    if (now >= d.noticeAt) {
      d.noticeAt = now + RESTART_DRAIN_NOTICE_MS;
      const waitingFor = [t.n && `${t.n} turn(s): ${t.list}`, bg.length && `background work: ${bg.map(bgLabel).join('; ')}`].filter(Boolean).join('; ');
      const line = `restart waiting ${elapsed(waited)} for ${waitingFor}. Send /restart force to proceed.`;
      note(`drain: ${line}`);
      const drainLine = logToGroup ? logLine('drain_waiting', { elapsed: elapsed(waited), details: waitingFor }) : null;
      if (drainLine) Promise.resolve(logToGroup(drainLine)).catch((e) => note(`drain: logging group refused the line — ${e?.message ?? e}`));
    }
    if (now - d.lastLog < RESTART_DRAIN_LOG_MS) return;
    d.lastLog = now;
    note(`drain: still waiting after ${Math.round(waited / 1000)}s — ${[t.n && `${t.n} turn(s): ${t.list}`, bg.length && `${bg.length} background task(s): ${bg.map(bgLabel).join('; ')}`].filter(Boolean).join('; ')}`);
    publishDrain(d, t, bg);
  }
  function endRestartDrain(line) {
    const d = restartDrain;
    restartDrain = null;
    clearIntervalFn(d.timer);
    note(line);
    d.done();
  }

  // /standdown (operator 2026-10-22): background work is not waited for; it ends with this node's
  // daemon. Each chat whose work ends says so once: the line is posted as its status was, or said for
  // the chat when it has none.
  async function noteStoppedBackground() {
    const byChat = new Map();
    for (const b of allBackground?.() ?? []) {
      if (!byChat.has(b.chatId)) byChat.set(b.chatId, []);
      byChat.get(b.chatId).push(b);
    }
    await Promise.all([...byChat.values()].map(async (tasks) => {
      const { being, chatId } = tasks[0];
      const text = `⏹ background work stopped: ${workOf(tasks, being, labelOf).join('; ')} — eGPT moved to the logged-in session. Ask again if you still need it.`;
      note(`standdown: ${being}/${chatId} — ${text}`);
      if (await liveness.endStatus(chatId, text)) return;
      try { await say?.({ being, chatId, text, what: 'standdown' }); }
      catch (e) { note(`standdown: could not tell ${being}/${chatId} — ${e?.message ?? e}`); }
    }));
  }

  // --- THE SINGLE INGESTION PATH (operator 2026-07-25: "an agent only replies when
  //     prompted. it is the bridge that adds each message to the transcript when the spine
  //     receives it, not when it prompts the model" / "there must only be one path for
  //     message ingestion, digestion and dispatching").
  //
  //     One message, one record, ONE call site. handleFast CLASSIFIES the message first
  //     (what IS it, and — for ordinary chat — what its gate says), records the inbound line
  //     EXACTLY ONCE right here, and only then runs whatever that classification decided.
  //     Nothing downstream ever appends an inbound line again — a turn appends its REPLY.
  //     That makes the record STRUCTURAL instead of remembered: a new early-return branch
  //     cannot silently lose a message, because no branch does the logging.
  //
  //     It also puts the record in ARRIVAL order. The inbound used to be written at REPLY
  //     time, so anything that answered fast — a second addressed agent, a room fan-out
  //     re-entering — could land its reply line ABOVE the message it was answering (and,
  //     writing the file first, rob transcript.md of its front matter).
  //
  //     The ONE message that is NOT recorded is 'off' — C4: 'off' is not RECEIVED at all,
  //     so there is nothing to record. classify() returns null for exactly that case.
  //
  //     Returns `{ turn }` — the dispatched turn's completion promise wrapped so the pump
  //     does NOT await it (a bare `return turnBy(...)` from this async fn would ADOPT the
  //     promise and re-serialize every turn globally) — or undefined when no turn runs. ---
  async function handleFast(msg, built = null) {
    // CONFIG REFRESH ON MESSAGE ARRIVAL: started before anything else, NOT awaited: neither the ack nor the turn waits on the
    // folder walk (kg 2026-12-18: 13 s). A turn awaits only its own conversation's config (brainpool readyConfig).
    timed('config', null, () => maybeApplyConfigChange({ mayRestart: false }));
    Promise.resolve(timed('refresh', null, () => refreshConfig?.())).catch((e) => note(`config refresh failed — ${e?.message ?? e}`));
    const ev = built ?? identity.build(msg);   // built at arrival, to find the message's lane
    // A TEAM TOPIC IS A VIEW, NOT A CONVERSATION (operator 2026-11-22): a chat that is a member of a chatbox's
    // room goes into that room ONLY, before anything can register, fork, record or route it as a conversation of
    // its own. Membership wins over any old entry it has. Only a person's line goes in: our own echo, a node's
    // signed line and a reaction are dropped here, they have no conversation to belong to.
    const views = roomRelay?.viewOf && !ev.absent ? await timed('view', ev, () => roomRelay.viewOf(ev)) : [];
    if (views.length) {
      if (ev.recorded || ev.fromNode != null || ev.isReaction || kindOf(ev) === 'echo') { note(`view: ${guardChannel(ev)} — ${ev.isReaction ? 'a reaction' : 'a node\'s own line'} in a team topic; not tunnelled, prompts nobody`); return; }
      return { turn: roomRelay.view(ev, views, { reenter: handleInbound }) };
    }
    // A side group's opener names it, its origin and its kind (ev.canary): a node that does not hold
    // that group yet links it before this message is routed (commands.linkSideGroup). No canary → no-op.
    // A Telegram topic made outside /split forks its General chat's conversation (commands.forkTopic).
    if (!ev.absent) await timed('link', ev, async () => { await commands?.linkSideGroup?.(ev); await commands?.forkTopic?.(ev); });
    // GUARD (C7.7): the channel is the CONVERSATION (surface + chatId). Resolved once here
    // for the safe-word + the loop counter inside classify; null when no guard is wired.
    //
    // AN ENVELOPE CARRIES NO GUARD CHANNEL (live outage 2026-09-01). The counter is a LOOP
    // detector resting on one assumption, written in stop-guard.mjs's own header: "a human turn
    // resets the count, so normal conversation never trips it". On a RELAY CHANNEL that
    // assumption is structurally false — every message there is an envelope, isHumanTurn
    // correctly says an envelope is not a human turn, so the count only ever climbs. It was not
    // a loop detector on the wire; it was a countdown to a permanent stop, and an unrecoverable
    // one, because clearing it needs a `resume` typed in a machine-to-machine channel nobody
    // watches. kg's egpt-mesh-do-kg auto-STOPped three times in one morning ("guard:
    // whatsapp:EWlUhmXiFZTYGiKdbfRP stopped — mesh turn suppressed") and E fell silent in
    // "perrito traduciones" — a chat the guard had never looked at. The guard was applied to the
    // TRANSPORT instead of to the conversation.
    //
    // AND IT ASKS ABOUT THE MESSAGE, NEVER ABOUT THE CHAT — the one thing not to "simplify" back.
    // `isTransit` (isRelayChannelChat, wired at boot) looks like the natural predicate here and is
    // the WEAKER one: it matches the configured relay_channel NAME against ev.chatName/ev.chatId,
    // so it can only recognise a wire whose name this node has already learned. When the second
    // mesh chat appeared in the 2026-08-31 account split its pushedName had never been recorded —
    // its conversations.yaml entry still carries the raw id as its comment — so isTransit answered
    // FALSE for it and the channel registered as a full conversation, transcript and thread
    // (30688631) and all. A chat-identity test fails exactly when a channel is NEW, which is
    // exactly when it must not. Relay traffic is recognisable in the FRAME, from the first one,
    // with nothing learned and nothing configured: that is what this keys on.
    //
    // NOTHING IS LEFT UNPROTECTED: since f70edce a relayed turn runs in the ORIGIN conversation,
    // not in the relay channel, so the conversation the turn actually happens in already has its
    // own guard channel, its own counter and real human turns that reset it. The transport's
    // counter was never a second layer of safety — it was this same layer on the wrong key.
    //
    // A HUMAN message in a relay channel KEEPS its channel, and that is load-bearing: it is how
    // the operator recovered that morning (he typed `resume` in egpt-mesh-do-kg), and RESUME /
    // RESUME ALL / the lifecycle commands must all still work there. Only ENVELOPES go unguarded,
    // and they go unguarded for free — a message-level test needs no exemption for the human
    // words, because a human typing `resume` is not an envelope.
    //
    // THE CONSEQUENCE, said out loud rather than discovered later: because envelopes never count,
    // a relay channel's counter is only ever touched by human messages — which are human turns,
    // which reset it — so that channel can no longer auto-stop at all. That is the intended
    // outcome, not a side effect.
    //
    // null then makes every guard use inert on this path: blocked(null) is false (stopChannel
    // refuses a null channel, so nothing is ever added under it) and guardCountNonHuman returns
    // early. `isEnvelope` is the SAME predicate humanTurn is built with, one derivation above —
    // never a second way to ask.
    const channel = (guard && !isEnvelope(ev)) ? guardChannel(ev) : null;
    const act = await timed('classify', ev, () => classify(ev, channel));
    if (!act) return;                  // 'off' — not received (C4): not recorded, not processed
    // TRANSIT IS NOT RECORDED (operator 2026-08-31: "the log if required is in beeper itself").
    // A relay channel carries envelopes between spines; a second copy here is not a log, it is a
    // conversation that does not exist — kg had grown conversations/whatsapp/egpt-mesh-do-kg-
    // 2608311419/transcript.md and a conversations.yaml entry with its own threadId. Skipping the
    // record is ALL this does: `act` was already decided above and still runs, so a mesh envelope
    // routes exactly as it always did (classify returns for it two branches earlier). The ONE
    // ingestion point stays the one ingestion point — this is which messages reach it, not a
    // second writer.
    //
    // AND AN ENVELOPE IS NEVER RECORDED, WHATEVER CHAT IT LANDS IN — the RECORD half of the ruling
    // f013bea made one derivation up for the guard channel: ask about the MESSAGE, never about the
    // chat. `isTransit` can only recognise a wire whose NAME this node has already learned, so when
    // the 2026-08-31 account split produced a SECOND egpt-mesh-do-kg whose pushedName was never
    // recorded it answered FALSE for it and every envelope on that channel was ingested — which is
    // the slug, the conversations.yaml entry and the transcript.md that channel should not have.
    // `isEnvelope` needs nothing learned and nothing configured. OR'd, never SWAPPED: the name test
    // still catches the traffic no frame can identify — a HUMAN line typed into a named wire, our
    // own 🤔 placeholder, a peer's mirror frame — and remains the only test that can.
    //
    // WHATEVER CHAT IT LANDS IN is deliberate, not collateral. mesh's SELF-FALLBACK posts envelopes
    // into the Self chat BY DESIGN when a relay channel does not resolve (mesh.mjs selfRoute,
    // "Relaying through this chat meanwhile"), so the chat an envelope arrives in is not reliably a
    // wire at all and no chat-identity test can ever cover that. Nothing is lost by not recording
    // it: since f70edce the relayed turn runs in the ORIGIN conversation and is recorded THERE, and
    // the frame itself is in Beeper. What is avoided is a machine frame in a human transcript — not
    // an audit trail, but a line read BACK into the next prompt as recent context (readTranscript).
    //
    // ONLY HERE, not at the transit check in classify: an envelope returns from classify TWO
    // branches ABOVE `if (isTransit(ev)) return null`, so it can never reach that line and OR-ing
    // isEnvelope into it would be unreachable — and hoisting the widened test above the envelope
    // branch would kill mesh routing outright. That ordering is what keeps "skipping the record"
    // from ever becoming "skipping the routing".
    //
    // …and a limb's stand-in echo (ev.recorded, the Telegram limb's) is not recorded twice: the
    // being's reply line written when it was said is its record.
    if (!isTransit(ev) && !isEnvelope(ev) && !ev.recorded) await timed('transcript', ev, () => transcript.log(ev));   // ←── THE INGESTION POINT (C1.2). The only one.
    // THE OPERATOR'S TIMELINES (src/spine/timelines.mjs): the same lines the transcript takes, whatever the surface. Fire and
    // forget: a timeline that cannot write never delays or fails the message.
    if (timelines && !isTransit(ev) && !isEnvelope(ev) && !ev.recorded) {
      try { Promise.resolve(timelines.capture(ev, { human: humanTurn(ev) })).catch((e) => note(`timelines: ${e?.message ?? e}`)); }
      catch (e) { note(`timelines: ${e?.message ?? e}`); }
    }
    if (ingested && !isTransit(ev) && !isEnvelope(ev) && !ev.recorded) {
      try { Promise.resolve(ingested(ev, { human: humanTurn(ev) })).catch((e) => note(`ingested: ${e?.message ?? e}`)); }
      catch (e) { note(`ingested: ${e?.message ?? e}`); }
    }
    background?.noteVoice(ev);
    // Radio relay: a genuine inbound voice note, in a room joined to a radio, airs on the
    // station (createRadioNoteRelay owns the rest of the gate — joined+enabled, sender→speaker,
    // dedupe). Fire-and-forget with its own catch, the SAME shape transcript.log uses for its
    // stats side-effect — never awaited, never allowed to affect this message's dispatch.
    // humanTurn(ev) is the identical provenance test the loop-counter/kill-switch use (never
    // re-derived here): NOT this node's own send, NOT a peer node's signed line.
    if (radioRelay && ev.isVoice && !ev.absent && humanTurn(ev)) {
      radioRelay(ev).catch((e) => note(`radio relay ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`));
    }
    return timed('act', ev, act);
  }

  // THE CHAT DECISION'S READS, shared by classify (below) and the wake notice's question — WHO
  // takes the line (the router's targets: every named being and every being on/auto here; a
  // bare-string or single `{ being, mention }` return from older/other fakes becomes a one-target
  // list) and WHAT EACH TARGET'S GATE SAYS. All reads: routing and gating write nothing. The guard
  // between them in classify is the part that does (it counts turns), and stays there.
  async function routeOf(ev) {
    const routed = await router.resolve(ev);
    const targets = Array.isArray(routed?.targets) ? routed.targets
      : [typeof routed === 'string' ? { being: routed } : { being: routed?.being, mesh: routed?.mesh ?? null, mention: routed?.mention }];
    return { targets, receives: routed?.receives, refused: routed?.refused ?? [] };
  }
  async function gateOf(target, ev) {
    const to = gateAs(target, null);
    const mention = target.mention ?? ev.mention;
    return { target, meshTarget: target.mesh ?? null, to, mention, d: await gating.decide(to, ev, mention, { denied: !!target.denied, bot: !humanTurn(ev), reacts: target.mesh ? null : marksHere(to, ev) }) };
  }
  // Would this gate let its being run on the line? (the operator's own line in an auto chat runs none)
  const reaches = (ev) => ({ d }) => d.mayReply && !(d.mode === 'auto' && ev.isSender);
  // The targets whose gate receives the line, and whether the line is RECORDED at all: the router's
  // answer for the beings here, or any target receiving it ('off' for all → not received, C4).
  async function gatesOf(targets, ev, receives) {
    const gated = (await Promise.all(targets.map((t) => gateOf(t, ev)))).filter((g) => g.d.receives);
    return { gated, received: receives === true || gated.length > 0 };
  }

  // WOULD THIS MESSAGE HAVE REACHED A BEING, HAD IT BEEN LIVE? — the wake notice's question
  // (noteWakeBacklog, operator 2026-09-27), answered by classify's OWN decision without dispatching
  // anything: the branches classify takes before the chat decision wake nobody (a command, a relay
  // envelope, transit, an advice answer); past them the router picks the targets and their gates
  // decide, exactly as for a live message; the guard is not consulted. "Reached" is the reply
  // decision dispatchChat takes — a gate lets a being reply, and it is not the operator's own line
  // in an auto chat.
  async function wouldReachABeing(ev) {
    // A command (commands.commandOf, as classify reads it) — this node's or another's — reaches no being.
    const cmd = commands?.commandOf?.(ev, await router.agentsIn?.(ev)) ?? ev;
    if (cmd.commandElsewhere || await commands?.isCommand?.(cmd) || isEnvelope(ev) || isTransit(ev) || advice?.isAnswer?.(ev)) return false;
    const { gated } = await gatesOf((await routeOf(ev)).targets, ev);
    return gated.some(reaches(ev));
  }

  // THE KILL SWITCH, pulled from a chat (the STOP safe word, the kill phrase).
  async function pullStop(ev, reason) {
    note(`STOP from ${ev.senderName ?? ev.senderId ?? '?'} @ ${guardChannel(ev)} — writing the STOP file and stopping the service`);
    // AWAITED: pull warns in this chat before it exits (boot caps that post so it can
    // never wedge the stop). Awaiting keeps the message's turn open until the node
    // has actually left, so a test — and the pump — see the whole sequence.
    await stopSwitch.pull({
      reason,
      who: `${ev.senderName ?? 'unknown'} <${ev.senderId ?? '?'}>`,
      where: `${ev.surface} / ${ev.chatName ?? '?'} (${ev.chatId})`,
      // WHERE TO WARN — the chat the STOP came from, carried so boot can post there
      // (writeStopFile ignores these two; it only reads reason/who/where/at).
      surface: ev.surface, chatId: ev.chatId,
    });
  }

  // What IS this message, and what should happen to it? Classification only — plus the
  // readings classification itself needs (the gate, the guard's verdict). It writes NOTHING
  // to the transcript. Returns the action to run once the message is on the record, or null
  // when the message is not received at all ('off').
  async function classify(ev, channel) {
    // NO OWNER IS PRESENT (ev.absent, set by the limb): the line is recorded where its chat records it, and nothing follows — no
    // command (/split included), no being, no question, no reaction, no relay. The first branch, so no later one can answer it.
    if (ev.absent) {
      const route = await routeOf(ev);
      if (!(await gatesOf(route.targets, { ...ev, backlog: true }, route.receives)).received) return null;
      return () => { note(`absent: ${guardChannel(ev)} — no owner is here; recorded, nothing else`); };
    }
    // A VOICE NOTE'S ARRIVAL (operator 2026-10-16) is a RECORD: its transcription follows as its
    // own line and is the message every branch below sees. Counted nowhere, prompts nobody, and
    // recorded only where that line will be — an 'off' gate records neither. The gate is read as
    // backlog, which creates nothing (wouldReachABeing's read).
    if (ev.voiceLine === 'arrival') {
      const route = ev.backlog ? null : await routeOf(ev);
      if (route && !(await gatesOf(route.targets, { ...ev, backlog: true }, route.receives)).received) return null;
      return () => { note(`voice: ${guardChannel(ev)} #${ev.msgId ?? '?'} arrived — recorded, being transcribed`); };
    }

    // BACKLOG BACKFILL (operator 2026-07-08, S3 wake): a message older than bridge start —
    // the node slept and woke to a replay — is transcript-logged (the record stays complete)
    // but NEVER dispatched: no command, no mesh, no gate, no mode:on (the woken node backfills,
    // it does not re-answer stale traffic). After a wake it is COUNTED, though: the chat hears
    // once that it has a backlog (noteWakeBacklog, the wake notice — operator 2026-09-27).
    if (ev.backlog) return () => noteWakeBacklog(ev);

    // Operator safe-word from an AUTHORIZED sender. Before gating so it lands in any mode;
    // recorded like any inbound (the caller appends it the moment this returns), then NEVER
    // routed to a brain.
    //
    // FIRST of all the dispatch branches (moved above the command intercept 2026-07-25): the
    // safe-word is the operator's RECOVERY path and must always land. An armed `/e` wizard
    // used to make isCommand true for ANY operator line (a plain numbered answer), so a bare
    // STOP typed while a wizard happened to be armed was swallowed by the wizard — leaving
    // kill-the-service as the only way out of a flood. The wizard itself is retired
    // (2026-08-14), but STOP must still lead every other dispatch branch regardless of what
    // else might one day claim isCommand true for a plain line. STOP/RESUME are reserved
    // words, never swallowed by a command handler.
    //
    // THE KILL PHRASE (stop-guard isStopPhrase, config stop_phrase): the same switch, in ANY chat,
    // behind the safe word's own identity test (authorized + humanTurn); never the shell console.
    if (stopSwitch && isStopPhrase(ev.body, stopPhrase())) {
      if (ev.authorized && humanTurn(ev) && ev.surface !== SHELL_SURFACE) return () => pullStop(ev, `stop phrase "${String(ev.body ?? '').trim()}"`);
      note(`stop phrase from ${ev.senderName ?? ev.senderId ?? '?'} @ ${guardChannel(ev)} — not an allowed user's human turn, ignored`);
    }
    if (ev.authorized) {
      const word = parseStopWord(ev.body);
      // STOP — THE KILL SWITCH (operator 2026-07-25: "if i write 'stop' all activity,
      // whatever it is, must stop" / "stop, stops egpt service point blank"). Writes
      // EGPT_HOME/STOP with this message's provenance and takes the SERVICE down — it is
      // no longer a per-channel pause. Recoverable by `rm EGPT_HOME/STOP`, nothing else.
      // ("STOP ALL" is unwired since 2026-07-26 — parseStopWord no longer produces it.)
      //
      // AND IT MUST BE A HUMAN WHO SAID IT (operator 2026-07-26: "it is not anyone, only
      // allowed_users"). `authorized` alone is NOT that test on a shared Beeper account:
      // every send from the account arrives isSender:true, which beeper.mjs reads as
      // authorized — so our OWN output, a brain member's re-entered reply and relay traffic
      // all look "authorized" here. Route them out through the SAME provenance predicate
      // the loop counter uses (isHumanTurn): an agent must not be able to pull the kill
      // switch by saying the word. A non-human "stop" is not a control word at all — it
      // falls through and is handled like any other text.
      //
      // AND IT MUST BE SAID IN SELF (operator 2026-07-26: "the 'stop' safeword is super
      // fragile. i don't really like it. is must be a single word message in Self, 'stop',
      // case insensitive"). It used to fire from ANY chat on ANY surface — one stray "stop"
      // in a group, or anyone with the operator console, took the whole service down. Now
      // the word is scoped to the ONE chat that is the operator addressing his own node:
      // isSelfChat (boot: networks.whatsapp.admin_chat_ids[0], the same Self-DM the restart
      // announce posts to). ANYWHERE ELSE — another Beeper chat, a group, the shell console
      // (which hardcodes authorized:true, so scoping is what actually closes it) — "stop" is
      // ORDINARY TEXT and flows on to the normal dispatch.
      if (stopSwitch && word === 'stop' && humanTurn(ev) && isSelfChat(ev)) {
        return () => pullStop(ev, `chat safe word "${String(ev.body ?? '').trim()}"`);
      }
      // RESUME / RESUME ALL — unchanged: clear a channel the LOOP COUNTER auto-stopped
      // (the only per-channel pause left). Without these an auto-stopped channel could
      // only be cleared by a restart.
      if (guard && (word === 'resume' || word === 'resume_all')) return () => { guard.applyControl(word, channel); note(`guard: '${word}' @ ${channel}`); };
    }

    // The yes/no to an open question (the ingest box's, a refused mention's): recorded, consumed here, routed to no being.
    if (humanTurn(ev) && await ingestAsk?.isAnswer?.(ev)) return () => ingestAsk.answer(ev);

    // operator slash command (Self DM / authorized) → handled here, NEVER routed
    // to the brain. Recorded like any inbound, then executed (lifecycle exits the
    // process; the daemon respawns). Runs before gating: a /restart works even in
    // a muted/mention chat.
    //
    // A COMMAND NAMES ITS BEING (operator 2026-10-19): commands.commandOf reads `/<handle> <command>`
    // (typed, or an alias's expansion) into the command line its gates decide, the being attached. A
    // handle of another node's being: that node runs it; here it is recorded and prompts nobody. Not a
    // command (a bare `/join` included) or not admitted → the line flows on as said. The record keeps
    // the words as said (handleFast logs `ev`, never `cmd`).
    const cmd = commands?.commandOf?.(ev, await router.agentsIn?.(ev)) ?? ev;
    if (cmd.commandElsewhere) return () => { note(`command: ${guardChannel(ev)} '/${cmd.commandElsewhere} …' names no being on this node — recorded, prompts nobody`); };
    if (await commands?.isCommand?.(cmd)) {
      if (cmd.alias) note(`alias: ${guardChannel(ev)} '${cmd.alias}' → ${cmd.body}`);
      // ALWAYS-AVAILABLE (never blocked, never counted): the lifecycle commands. They are
      // the operator's way back out of a broken node, and a guard that can lock them out
      // turns a flood into an unrecoverable node. Same predicate the command path itself
      // dispatches on (ingest.mjs lifecycleExit), called side-effect-free here.
      if (isLifecycle(cmd)) return async () => { await commands.run(cmd); };
      // GUARDED (2026-07-25 incident): every OTHER command is a turn like any other. Command
      // turns used to return from classify BEFORE the guard block below, so a command loop was
      // entirely unbounded — a STOPped channel kept answering commands, which is how a flood of
      // command replies could only be ended by killing the service. Same three lines as the
      // chat path: a stopped channel suppresses it, and PROVENANCE decides reset-vs-count (an
      // operator who genuinely typed the command resets, our own output re-entering counts).
      //
      // …EXCEPT THE OPERATOR'S OWN (operator 2026-09-16: "all chats should accept commands from
      // the operator"). kg's admin group auto-STOPped on a heartbeat's posts and then swallowed
      // his `/agents wren refresh`. The lifecycle exemption above, widened to every command the
      // command path itself admits (isCommand — its own authority, so a group member still cannot
      // type one past the stop) when a HUMAN typed it: what the 2026-07-25 flood re-entered was
      // authorized-looking machine output, and that stays suppressed. It does NOT lift the stop —
      // only RESUME does; the command runs and the beings stay paused.
      // A signed line that runs a command (a being's /super) counts as a cross-being wake does.
      if (guard) {
        if (guard.blocked(channel) && !humanTurn(ev)) return () => { note(`guard: ${channel} stopped — command suppressed`); };
        if (humanTurn(ev)) guard.noteHuman(channel);
        else await guardCountNonHuman(ev, channel, ev.fromNode != null);
      }
      return () => commands.run(cmd);   // a command's own turn (/super) comes back as { turn }
    }

    // Inbound mesh envelope: a message carrying a provenance tail is relay traffic,
    // not chat — decode + act on it (a request at the responder, a reply/mirror-update
    // at the origin) and stop. Detected EARLY, before gating: an envelope is ADDRESSED
    // traffic, so it bypasses this chat's ambient reply modes (the responder's own
    // being-turn still respects that being's availability, inside mesh.handle). NEVER recorded,
    // in ANY chat — see the ingestion point above. A relay envelope is NON-human traffic (it may
    // DISPLAY as the operator — the 2026-06-19 loop), so it counts toward the loop cap;
    // a STOPPED channel suppresses the responder turn entirely.
    if (mesh?.isEnvelope?.(ev)) {
      // OUR OWN ENVELOPE ECHO (operator 2026-10-13): the bridge no longer drops own output
      // wholesale (per-being echo), so our just-posted envelope now reaches here. mesh.handle has
      // no self-guard (it relied on that drop), so skip it — dropped exactly as before. A PEER's
      // envelope is kindOf 'being', not 'echo', and is still handled.
      if (kindOf(ev) === 'echo') return null;
      if (guard) {
        if (guard.blocked(channel)) return () => { note(`guard: ${channel} stopped — mesh turn suppressed`); };
        await guardCountNonHuman(ev, channel);
      }
      return async () => { await mesh.handle(ev); };
    }

    // TRANSIT IS NOT A CONVERSATION (operator 2026-08-31) — and this is the DISPATCH half of
    // that, the record half being the skipped ingestion in handleFast above. Anything left on a
    // relay channel once the envelope branch has taken its own exit (directly above, which is
    // what makes "skipping the record must not skip the routing" structural rather than
    // remembered) is chatter in a pipe: our own 🤔 placeholder escaping the echo gate, a peer's
    // mirror frame, a human wandering into the channel. None of it addresses a being HERE, and
    // answering it is what minted `agents.egpt.threadId` on the channel's own conversation entry.
    // `null` — the SAME "not received" the 'off' mode returns (C4), so nothing is recorded and
    // nothing runs. The branches ABOVE keep their exits deliberately: an envelope routes, a
    // lifecycle command still rescues a wedged node, a backlog replay is still swallowed.
    if (isTransit(ev)) return null;

    // Advice answer (mode: auto): the operator quote-replied in the advice channel to one
    // of E's /ask questions — route that answer into the ORIGIN conversation instead of
    // treating it as a message in the advice channel. Detected EARLY, before gating, so
    // the operator's reply never triggers a normal E reply where the ask was posted.
    // Recorded like any received message (C1.2). routeAnswer is fire-and-forget.
    if (advice?.isAnswer?.(ev)) return async () => { await advice.routeAnswer(ev); };

    // Router picks EVERY addressed agent + the mention each one's gate should see (operator
    // 2026-07-25: one matcher over the node's whole addressable set — `@e and @don you here?`
    // addresses BOTH), then every being whose mode here is on/auto (operator 2026-10-22/23: no
    // default being). Every target takes the SAME per-target path (dispatchTarget).
    let { targets, receives, refused } = await routeOf(ev);

    // A BEING'S LINE THAT NAMES A BEING allowed_users TURNED AWAY IS ASKED ABOUT (operator 2026-11-07): the chat gets
    // one question per being (boot askMention), and whoever may wake that being (the Operator, or its lists) may let the line through
    // (dispatchApproved). Only this node's own output with its author set (the echo below): a person not on the
    // list stays ignored, as before. Only what would have run — a being taken by its mode is never in `refused`,
    // one whose gate ignores the line is no question, a stopped channel is not asked. After the record,
    // fire-and-forget as remindClosed is; the exits below that dispatch or record wrap their action in it.
    const asking = (act) => !(refused.length && ingestAsk?.ask) ? act : async () => {
      const work = Promise.resolve().then(async () => {
        if (guard?.blocked(channel)) return;
        const asked = (await gatesOf(refused, ev, receives)).gated.filter(reaches(ev));
        if (asked.length) await ingestAsk.ask(ev, asked.map((g) => ({ being: g.to, target: g.target })));
      }).catch((e) => note(`ask: ${guardChannel(ev)} — ${e?.message ?? e}`));
      askWork.add(work); work.then(() => askWork.delete(work));
      return act();
    };

    // A SIGNED LINE (our own output, or any node's frame) wakes ONLY a being it EXPLICITLY addresses
    // (@mention/quote of its post) — never a being taken by its mode (operator 2026-10-13 own output,
    // 2026-10-18 every node). Our own frame never wakes its AUTHOR; our framed output with no
    // author wakes only a being its words address at the start (operator 2026-11-21: a pasted
    // node line). A peer's frame has no author exclusion (another node's instance).
    // Unaddressed = record-only ('off' still not received); a wake counts toward the loop guard.
    let crossBeingWake = false;
    const echo = kindOf(ev) === 'echo';
    if (echo || ev.fromNode != null) {
      const author = echo && fromThisNode(ev) && ev.fromBeing ? String(ev.fromBeing).toLowerCase() : null;
      // A STREAMING PARTIAL ADDRESSES NOBODY (operator 2026-12-16): a signed line still carrying the live-frame mark is a
      // reply being written ("S ⏳" read as the handle `s`, 12-04 and 12-16). Only the settled text wakes or asks.
      const live = isLiveStreamFrame(ev.body);   // a peer's settled edit: its `-` side is the placeholder
      const wakes = (t) => !live && !t.fallthrough && String(gateAs(t, '')).toLowerCase() !== author
        && (author || !echo || (ev.fromNode != null && t.mention?.atEStart));
      const woke = targets.filter(wakes);
      refused = author ? refused.filter(wakes) : [];
      if (!woke.length) {
        if (!echo && !(await gatesOf(targets, { ...ev, backlog: true }, receives)).received) return null;
        return asking(() => { note(echo ? `echo: ${guardChannel(ev)} — this node's own output re-entered; recorded, prompts nobody` : `signed: ${guardChannel(ev)} — node <${ev.fromNode}>'s line addresses no being; recorded, prompts nobody`); });
      }
      targets = woke;
      crossBeingWake = true;
    } else refused = [];

    // META ENGINEERS ARE BEYOND THE GUARD (operator 2026-09-16; isMetaEngineer above). The routed
    // targets ARE the addressees, known here and nowhere earlier, so this is where it is decided —
    // before the gate, because in a stopped channel the targets that remain are the ones gated:
    //   · a STOPPED channel runs ONLY its meta engineers — "@e and @wren" still reaches wren, and
    //     e stays paused. No meta engineer addressed ⇒ nothing changes, suppressed below as before.
    //   · a NON-HUMAN turn whose every target is a meta engineer is that engineer's own turn and is
    //     not counted, so one working in a chat cannot stop it for the others. Any non-meta target
    //     makes it that being's turn too, and it counts. "Own" is the turn the engineer TAKES: the
    //     envelope names no authoring being (fromNode is a node, fromMember a roster member).
    // ACCEPTED (operator's decision): two meta engineers trading turns have no automatic brake
    // here — the operator is the brake (the kill switch still stops everyone). Asked only when the
    // answer can change something, so a human turn in a running channel reads no access level.
    let beyondGuard = false;
    if (guard && (guard.blocked(channel) || !humanTurn(ev))) {
      const meta = await Promise.all(targets.map((t) => isMetaEngineer(t, ev)));
      if (guard.blocked(channel) && meta.some(Boolean)) {
        if (!meta.every(Boolean)) note(`guard: ${channel} stopped — prompt suppressed except for its meta engineer(s)`);
        targets = targets.filter((_, i) => meta[i]);
      }
      beyondGuard = guard.blocked(channel) ? meta.some(Boolean) : meta.every(Boolean);
    }

    // EACH TARGET'S GATE: its own mode in this conversation, with the mention the router minted
    // for it; a RELAY target is gated as its OWN agent (gateAs). A target whose gate does not
    // receive the line ('off' for it) drops out.
    const { gated, received } = await gatesOf(targets, ev, receives);

    // 'off' for every being here → not received: not recorded, not processed (C4). Otherwise it IS
    // recorded at the ingestion point — a received message is never silently dropped (C1.2).
    // A human line that named a being here: a closed chat's message (closed_chats).
    if (!received) {
      if (remindClosed && humanTurn(ev) && targets.some((t) => !t.fallthrough)) {
        Promise.resolve().then(() => remindClosed(ev)).catch((e) => note(`closed: ${guardChannel(ev)} — reminder failed: ${e?.message ?? e}`));
      }
      return null;
    }

    // GUARD (C7.7): classify this received turn by PROVENANCE + gate a stopped channel. A
    // genuine human message RESETS the loop counter (so normal human↔bot talk never trips);
    // a non-human turn (a being's own room fan-out re-entering, later phases) counts toward
    // the cap. A STOPPED channel is recorded (C1.2) but never prompts — cleared only by RESUME,
    // never by a mere human turn. Runs before the reply/dwell/context branches so every
    // received message resets or counts exactly once.
    if (guard) {
      if (guard.blocked(channel) && !beyondGuard) return () => { note(`guard: ${channel} stopped — prompt suppressed`); };
      if (humanTurn(ev)) guard.noteHuman(channel);
      else if (!beyondGuard) await guardCountNonHuman(ev, channel, crossBeingWake);
    }

    // OUR OWN ECHO: classified PER-BEING above (right after routeOf), before the gate — a
    // same-being own-frame, or an authorless one not addressed at its start, is already returned
    // record-only there, and a cross-being wake rides on from here as a normal dispatch. The old wholesale `kindOf==='echo'` return lived
    // here; it is gone because it suppressed a DIFFERENT being's wake too (the same-node sibling).

    return asking(() => dispatchChat({ ev, gated, channel }));
  }

  // Ordinary chat, ALREADY on the record: every gated target takes the per-target path
  // (dispatchTarget), concurrently, beside the room relay. Runs strictly AFTER the ingestion
  // append, so every reply line it can produce lands below the inbound line it answers. No target
  // (nobody named, nobody on) → the room relay alone.
  async function dispatchChat({ ev, gated, channel }) {
    // PHASE 4 — brain-member fan-out (design B: re-entry). Kicked off HERE, concurrently with
    // E's own dispatch below (never blocking E's turn). It delivers this received room message
    // to each brain member whose mode admits it; each member's finalized reply is streamed into
    // the room AND re-enters handleFast as a synthetic NON-human turn (from.fromMember, kind
    // `brain`) — reaching the OTHER brains + E (per E's own mode) and counted EXACTLY ONCE by the
    // guardCountNonHuman above (on re-entry), never here. THE SAME `reenter` carries an INVITED
    // GROUP's message into the room it joined (operator 2026-08-31), which is how a group triggers
    // that room's agents: one re-entry mechanism, two kinds of member (see room-relay.mjs's
    // header). `blocked` short-circuits a channel the counter just tripped,
    // so a runaway multi-brain room halts at loop_guard.inbound.turns. Its completion promise folds into the
    // turn this message resolves on, so a caller awaits the fan-out too. Absent roomRelay
    // (every existing pipe path) → null → handleFast is byte-identical to before.
    const relayTurn = (roomRelay && !(guard && guard.blocked(channel)))
      ? roomRelay.fanOut(ev, { blocked: () => !!(guard && guard.blocked(channel)), reenter: handleInbound })
      : null;
    // FAN-OUT (operator 2026-07-25): every OTHER target takes the SAME per-target path from this ONE
    // message, on its own queue — a local being takes a turn, a relay agent posts an envelope and
    // waits. Independent and free: none sequences another, none touches the inbound line
    // (ingestion already wrote it). A failure is noted and never breaks the other targets.
    const [first, ...rest] = gated;
    const extrasTurn = rest.length ? Promise.all(rest.map(async (g) => {
      try { await (await dispatchTarget(ev, g))?.turn; } catch (e) { note(`fan-out ${g.to}/${ev.chatId}: ${e?.message ?? e}`); }
    })).then(() => {}) : null;
    // Fold the fan-out(s) into whatever this message resolves on: a reply turn (Promise.all),
    // a no-turn branch (the fan-out alone), or — no roomRelay, one target — the original value unchanged.
    const sideTurn = (relayTurn && extrasTurn) ? Promise.all([relayTurn, extrasTurn]).then(() => {}) : (relayTurn ?? extrasTurn);
    const done = first ? await dispatchTarget(ev, first) : undefined, turn = done?.turn;
    if (!sideTurn) return turn === undefined && !done?.joined ? undefined : { turn, joined: done?.joined };
    return { turn: turn ? Promise.all([turn, sideTurn]).then(() => {}) : sideTurn, joined: done?.joined };
  }

  // A BEING'S LINE AN allowed_users MEMBER APPROVED FOR ONE BEING (boot answerIngest): it was recorded when it
  // arrived and the chat was asked, so it is neither recorded nor routed again. The being's gate, the loop
  // guard (it counts as the cross-being wake it is) and its per-target path (dispatchTarget) run it as
  // classify's tail does. `target`: the router's refused target, kept with the question.
  async function dispatchApproved({ ev, target }) {
    const channel = guard ? guardChannel(ev) : null;
    if (guard) {
      if (guard.blocked(channel)) { note(`guard: ${channel} stopped — approved line suppressed`); return null; }
      await guardCountNonHuman(ev, channel, true);
    }
    const [g] = (await gatesOf([target], ev, true)).gated;
    return g ? dispatchTarget(ev, g) : null;
  }

  // ONE TARGET'S PATH (operator 2026-10-23: every target, primary or not, runs THIS — the auto +
  // isSender rule, the dwell, the steer, the cycle, the mesh forward, the reply). Returns
  // `{ turn }` when a turn was opened, else undefined (wrapped, so awaiting this never awaits the turn).
  async function dispatchTarget(ev, { d, to, mention, meshTarget, target }) {
    // Per-conversation turn key = the routed being + the conversation its INSTANCE lives in
    // (turns.keyOf — the ONE derivation, shared with the fan-out below and with the mesh
    // responder). It maps 1:1 to the warm-pool key at the granularity that matters, so
    // serializing on it is exactly "one turn at a time per warm key". Also the CYCLE key:
    // ambient lines accumulate under it so a later queued mention on the same conversation
    // drains exactly this chat's cycle. See turns.mjs for why scopeOf decides it.
    // `pinned` (operator 2026-09-01) comes out of that SAME resolve: a being pinned node-wide is
    // prompted with the message that arrived, never with this key's accumulated cycle, and asking
    // again inside the turn would be a second config read that could answer differently from the
    // key the turn is queued on. Threaded down to runReplyTurn from here and from the other two
    // dispatch sites; nothing else in the pipe reads it.
    const { key: turnKey, pinned } = await turns.keyOf(to, ev);

    // THE ADDRESSING HANDLE COMES OFF ONCE, HERE, FOR EVERY DOOR OUT OF THIS FUNCTION (operator
    // 2026-09-11). 6634a76/298750d closed two of them — the turn opener and the steer — by
    // computing this inside the `d.mayReply` branch. The branches ABOVE that branch are the rest
    // of the doors and they each fed the handle straight in:
    //   · THE CYCLE. An accumulated line is PROMPT MATERIAL the moment a burst or a queued turn
    //     drains it (runReplyTurn joins `pending` verbatim), so a raw addressed line in the
    //     cycle is the same defect one turn later. All three pushes take it.
    //   · THE MESH FORWARD — see its own branch below.
    // Hoisted rather than repeated: ONE triggerFor call, the same one the steer and the opener
    // already shared, so there is exactly one place that decides what a handle is.
    //
    // NULL IS THE UNTOUCHED VALUE, everywhere. `triggerFor` answers null when nothing was taken
    // off (no address, or a handle mid-sentence, which is content), so `cycleLine` is the raw
    // dispatch line and every branch below is byte-identical to before for an unaddressed
    // message. The RECORD is untouched on every one of these paths: ingestion wrote it before
    // dispatchChat ran, and runReplyTurn's accum `exclude` still names the RAW line.
    const trigger = triggerFor(ev, target);
    const cycleLine = trigger ?? (ev.line ?? ev.body);

    // mode:auto is an IMPERSONATION of the operator: E replies to OTHER people AS the
    // operator, and the operator's OWN messages (isSender) here NEVER prompt E. Accumulate
    // the line into this conversation's cycle so the NEXT other-person turn is prompted WITH
    // it (full context), and run no turn. Only the operator's genuinely-typed lines reach
    // here — E's own auto replies come back isSender too but are dropped upstream by the
    // bridge's sent-id guard (wasSentByUs), never re-entering the spine.
    if (d.mode === 'auto' && ev.isSender) { pushCycle(turnKey, cycleLine); extendDwell(turnKey); return; }

    // Does the being RUN on this message? Only when its reply could surface (mayReply; the
    // send_to_egpt: always context turn is retired, operator 2026-10-23). Otherwise the message is
    // recorded only — the being reads transcript.md for back-context if it later engages — AND
    // the line joins the conversation's cycle, so a queued mention arriving next sees
    // this ambient chatter in its accumulated prompt.
    if (!d.mayReply) { pushCycle(turnKey, cycleLine); return; }

    // mesh-target forwarding (Phase 4b): an @being.node that lives on ANOTHER node is
    // not a local brain. Once gating has decided this chat is received+replyable, relay
    // the message to the target's node (a visible envelope) and stop — the reply streams
    // back into this chat as a living mirror. A local-being target has meshTarget=null
    // and falls through to the brain below.
    //
    // THE STEER VERDICT IS TAKEN HERE TOO (operator 2026-08-31: "the mesh is only transport").
    // This branch returns ABOVE steerLiveTurn/openAndRunReply, so until now a mesh-target message
    // never reached the steer path at all: a second line while the remote turn was still streaming
    // opened a SECOND "🤔 thinking…" instead of being folded in — the live fault. The obvious fix
    // (ask the responder, then invent a wire frame for "folded in") was ruled out: the placeholder's
    // lifecycle belongs to the ORIGIN, not to the protocol. And the origin needs no protocol — it
    // sent envelope #1 and has not seen it finish (mesh.relayInFlight), which IS "a turn is in
    // flight over there", known locally.
    //
    // So the SAME allow_new_input rule decides, at the SAME point in the sequence it decides
    // locally: before anything opens a placeholder. Admitted ⇒ forward the line QUIET — no
    // placeholder, no origin-wait timer, and nothing new on the wire — betting the responder weaves
    // it into the turn already streaming into this chat's living mirror. When the bet loses (the
    // responder queues instead) its reply still comes home and posts FRESH; nothing strands either
    // way. A mesh service without the seam (older callers, fakes) reads null ⇒ never quiet ⇒
    // byte-identical to before.
    if (meshTarget && mesh && d.mayReply) {
      const relayBeing = gateAs(target, to);          // THE relay agent whose mode governs this forward
      const quiet = await turns.steerRelayedTurn({ to: relayBeing, ev, live: mesh.relayInFlight?.(ev, relayBeing) ?? null });
      // AND THE ENVELOPE LOSES THE ADDRESSING HANDLE TOO, AT THE ORIGIN (operator 2026-09-11).
      // The wire carries a BODY (relay.relayOut takes `body: ev.body`), and the far node's
      // relayDispatch makes its synthetic event out of that prompt — `{ body: prompt, line:
      // prompt }` — and hands it straight to brain.turn and to turns.steerLiveTurn. No router
      // runs on a relayed body at either end: the responder resolves WHICH being answers from
      // the envelope's own `to:` tail, never from the text. So `@don hola` arrived over there as
      // `@don hola`.
      //
      // THE ORIGIN IS ALSO THE ONLY NODE THAT CAN DO IT: the token is THIS node's relay-agent
      // handle, resolved by THE matcher here, and the far node has no vocabulary for it.
      // addressedBody, not triggerFor — a dispatch line never crosses — and the rewritten event
      // is the same `{ ...ev, body }` shape.
      //
      // meshBody, not addressedBody (operator 2026-09-11): the OPEN CHANNEL keeps its handle,
      // because there the handle IS the routing. See meshBody's header.
      const body = meshBody(ev, target);
      await mesh.forward(body == null ? ev : { ...ev, body }, meshTarget, { quiet });
      return;
    }

    // AUTO DWELL (auto chats only): a person messaging an auto chat doesn't get an instant
    // reply — a human reads the burst and wanders back. The message is already on the record
    // (ingestion, in arrival order); accumulate it into this conversation's cycle and
    // ARM/EXTEND a randomized pre-turn dwell; the turn fires ONCE when the dwell expires
    // (fireDwell), draining the whole accumulated burst. Pre-turn, so it's outside the
    // turn-timeout budget. Only auto+mayReply reaches here (isSender auto handled above; a
    // paused auto chat has mayReply=false and falls to the record-only/context branches —
    // no reply to delay).
    if (d.mayReply && d.mode === 'auto') {
      pushCycle(turnKey, cycleLine);
      armDwell(turnKey, { to, ev, mention, pinned, trigger, marks: markOf(to, d, ev) });
      return;
    }

    if (d.mayReply) {
      // STEER FIRST, AND THE ORDER IS THE POINT (operator 2026-08-30). openAndRunReply's
      // very FIRST act is sender.open — the placeholder is posted before anything knows
      // whether this message will run a turn at all. A steered message has no reply of its
      // own to put in one (the live turn's single result IS the combined answer), so a
      // placeholder opened ahead of the verdict is an orphan: nothing activates it, nothing
      // finishes it, and it sits in the chat on "⏳ Thinking…" forever — or, on the shape
      // where the turn is still dispatched, resolves to the no-reply marker and drops a
      // stray "…" under a message that WAS answered, inside the other reply. Deciding the
      // placeholder AFTER the steer verdict is what makes "no placeholder, no reply, no
      // train" structural rather than remembered. steerLiveTurn is true ONLY when the weave
      // actually landed, so the fallthrough below is the ordinary path, untouched.
      //
      // The steered message is NOT pushed into the cycle either: the cycle exists for lines
      // the model has NOT yet seen, and this one went straight into its live prompt.
      //
      // AND THE STEERED LINE LOSES THE ADDRESSING HANDLE TOO (operator 2026-09-11). 6634a76 took
      // it off the turn OPENER and named this path as the one it had left: turns.steerLiveTurn →
      // brain.steer → brainpool's `pool.steer(k, ev.line ?? ev.body)` writes straight into the
      // live CLI session, so `e también revisa X` woven into a running turn still reached the
      // model with `e` on the front. Same defect, same message, a second door.
      //
      // ONE trigger, computed ONCE and handed to BOTH doors — triggerFor is the same call
      // openAndRunReply's argument used to make inline. It moved up again on 2026-09-11, to the
      // top of the per-target path, because the branches ABOVE this one need the same answer (the
      // mesh forward, the cycle) and a second call here would be a second place
      // that decides what a handle is.
      //
      // NULL PASSES `ev` ITSELF, deliberately. `triggerFor` answers null when nothing was taken
      // off (no address, or a handle mid-sentence, which is content), and `{ ...ev, line: null }`
      // would NOT be a no-op: brainpool's `ev.line ?? ev.body` would then fall through to the bare
      // body, dropping the dispatch head (who/where/when/`#id`) AND leaving the handle on. The
      // fallback has to stay the untouched event.
      //
      // NOTHING ELSE DOWNSTREAM READS `line`: admitsNewInput reads chatId/senderId, the 📩/👀
      // reactions read chatId/msgId/msgHash/msgTs, the log lines read senderName/senderId/chatId —
      // the spread carries all of them unchanged. And the CLI's ingestion ack follows whatever was
      // written rather than the event: warm-cli-session.inject records `rec.text` as the exact
      // string it puts on stdin and matches the `--replay-user-messages` echo against THAT, so it
      // acks the stripped line without knowing anything changed.
      const own = trigger == null ? ev : { ...ev, line: trigger };
      const missed = await withMissed(to, ev, d, turnKey, own.line ?? own.body);
      if (await steerLiveTurn({ to, ev: missed ? { ...own, line: missed.line } : own, turnKey, human: humanTurn(ev) && !whole(d), ack: !d.quiet })) {
        missed?.taken();
        return { joined: turns.whenLiveEnds(turnKey) };   // the line is settled at once; `joined` (its settled value) ends with the live turn it joined
      }
      // Reply branch (the reply train). Open THIS message's OWN placeholder NOW, on
      // arrival — the per-message ack + streaming target, quoting the triggering message
      // (operator: "mentions should always be replied to the message" — now EVERY reply,
      // not just mentions; see openAndRunReply). If a train is already in flight for this
      // conversation, the placeholder opens in the QUEUED state and the turn WAITS its turn
      // on turnBy; when it reaches the front it activates and streams.
      return { turn: openAndRunReply({ to, ev, d, turnKey, pinned, trigger }) };
    }
  }

  // A brain turn under the per-turn TIMEOUT (DEFECT 2). Races the turn against the
  // bound; on expiry it evicts the wedged warm entry (so the queue drains onto a fresh
  // session) and rejects with a timeout Error the callers resolve VISIBLY. 0 disables.
  async function runTurnWithTimeout(to, ev, promptEv, onPartial) {
    const p = brain.turn(to, promptEv, onPartial);
    if (!(turnTimeoutMs > 0)) return p;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeoutFn(() => reject(new Error(`turn timeout after ${turnTimeoutMs}ms`)), turnTimeoutMs);
      timer?.unref?.();
    });
    try {
      return await Promise.race([p, timeout]);
    } catch (e) {
      if (String(e?.message ?? '').startsWith('turn timeout')) {
        try { await brain.evict?.(to, ev); } catch { /* best effort */ }
        note(`turn ${to}/${ev.chatId}: TIMEOUT after ${turnTimeoutMs}ms — evicted warm entry`);
      }
      throw e;
    } finally { clearTimeoutFn(timer); }
  }

  // (STEER THE LIVE TURN moved to src/spine/turns.mjs on 2026-08-31, along with the FIFO, the
  // train count and the live-turn identity it reads — the mesh responder needs the same weave,
  // and one steer means one place it can be decided. Aliased as `steerLiveTurn` above.)

  // THE TRIGGER, WITH THE ADDRESSING HANDLE OFF (operator 2026-09-11, measured live: he wrote
  // `e e` and the model was handed `…#4709: e e` under `THIS LINE IS THE PROMPT — answer THIS:`;
  // it replied `…` because that reads as a bare repetition of its own name. *"model should only
  // receive a Hi! … the log is correct, i wrote `e e`"*).
  //
  // `target.address` is the handle that OPENED the message, decided by THE mention matcher and
  // carried out here by the router (router.targetFor) — nothing re-scans the body. null (no
  // address, or a handle mid-sentence, which is content) ⇒ null ⇒ every caller falls back to the
  // dispatch line exactly as it always has.
  //
  // THE RECORD IS NOT TOUCHED, and that is the operator's ruling: transcript.md keeps the raw
  // text (ingestion wrote it before any of this ran), and runReplyTurn's accum `exclude` still
  // names the RAW line, so the trigger keeps matching its own recorded block and can never also
  // appear inside the accumulated context.
  //
  // SPLICED, NEVER RE-FORMATTED: ev.line was built ONCE at ingestion (identity.mjs, C7.6e) and
  // ends with ev.body, so the stripped body goes back on the SAME head — byte-identical sender,
  // chat, surface, clock, `#<id>` and `[re #<id>]`. A line that does NOT end with the body (a
  // reaction/edit stage-direction, which is bracket-wrapped) is left alone rather than guessed at.
  //
  // THE STRIP AND THE SPLICE ARE TWO FUNCTIONS because one door does not want the splice: a MESH
  // envelope carries a BODY, never a dispatch line (relay.relayOut takes `body: ev.body`), so
  // the forward needs the stripped body on its own. ONE call to withoutAddress either way —
  // addressedBody IS the strip and triggerFor is built on it, which is the opposite of a second
  // stripper. Both answer null for "nothing to take off", so every caller's fallback is the
  // untouched value it used before.
  function addressedBody(ev, target) {
    const address = target?.address;
    if (!address || typeof ev?.body !== 'string') return null;
    const body = withoutAddress(ev.body, address);
    return body === ev.body ? null : body;                               // nothing to take off
  }
  function triggerFor(ev, target) {
    const body = addressedBody(ev, target);
    if (body == null) return null;
    if (ev.line == null) return body;
    if (!ev.line.endsWith(ev.body)) return null;
    return ev.line.slice(0, ev.line.length - ev.body.length) + body;
  }

  // ── …EXCEPT THE ONE FORWARD WHOSE BODY IS ALSO ITS ROUTING (operator 2026-09-11) ────────────
  // A relay agent with a `relay_channel:` and NO `to:` is an OPEN CHANNEL: the envelope leaves
  // with an EMPTY `to:` tail and the far end self-selects on `mentionedBeing(body)` — the body is
  // the only address it has (src/mesh/relay.mjs's REQUEST comment, and mentionedBeing's header).
  //
  // SO 8edffe9 BROKE IT. Stripping the handle is right for the ADDRESSED path, where `to:
  // <being>.<node>` carries the routing and the handle is only how the message was addressed. On
  // an open channel it removes the routing itself: the envelope crossed, no node could resolve a
  // being from it, and relay.mjs's `if (!being) return true` consumed it without a word.
  //
  // THE HANDLE STAYS ON FOR THAT HOP, AND THE RESPONDER TAKES IT OFF — the only node that can,
  // because it is the one that just resolved the being FROM that token, in its own vocabulary. It
  // uses this same anchored `withoutAddress`, handed the token it matched.
  //
  // MULTIPATH mixes the two in principle: `paths:` is a list and each element carries its own
  // `to:`. ONE body goes to every path, so the tie breaks toward the OPEN one — an addressed path
  // that arrives with the handle still on is degraded, an open path without it is undeliverable.
  // No live config mixes them (kg's `carol` declares `to: don.do` on both of its paths).
  const openChannel = (m) => (Array.isArray(m?.paths)
    ? m.paths.some((p) => !String(p?.to ?? '').trim())
    : !String(m?.to ?? '').trim());
  // The body a MESH forward puts on the wire. `null` means "nothing to take off" — the same answer
  // addressedBody gives — so both forward sites keep the one `body == null ? ev : { ...ev, body }`
  // shape they already had, and an addressed forward is byte-identical to before.
  function meshBody(ev, target) {
    return openChannel(target?.mesh) ? null : addressedBody(ev, target);
  }

  // A turn's later outputs (voice, limbs) go where its reply went: the side group, made now if the reply
  // did not make it, else ev's chat. null = the side group could not be made.
  const replyChatOf = async (d, ev) => (typeof d.replyChatId === 'function' ? (await d.replyChatId()) || null : (d.replyChatId ?? ev.chatId));

  // Open THIS mention's placeholder + enqueue its reply turn on the per-conversation FIFO.
  // Returns the turn's completion promise.
  //
  // The placeholder ALWAYS quotes the message that triggered it (operator 2026-07-15) — every
  // mode, INCLUDING auto. It used to quote only when E was MENTIONED, so a mode:on/auto chat
  // got a PLAIN post and E could not quote what it was answering at all: its main reply was
  // unquoted AND its own /reply limb was discarded as "redundant" against a quote that did not
  // exist. Quoting from the START is also what removes the delete+repost churn for the common
  // case: E's /reply at the message it is answering is now GENUINELY redundant, so it strips
  // instead of tearing the placeholder down and posting a fresh quote in its place.
  function openAndRunReply({ to, ev, d, turnKey, pinned = false, trigger = null, answer = null, answers = [] }) {
    // d.replyChatId: the chat's side group (gating.decide; a function when it is made only once the reply
    // has something to post) — the reply goes there, unquoted, and never falls back to ev's chat. The
    // transcript stays keyed to ev.
    const at = d.replyChatId ?? null;
    const replyTo = at ? null : (ev.msgId ?? null);
    const ahead = bumpTrain(turnKey);
    // replyIn null: replyTo is this chat's own id — a local mouth quotes its own copy (sender quoteIn).
    // ambient: an 'on' turn on a non-human line opens no ⏳ — a silence then posts nothing. A human's
    // opens at arrival when it addresses the being, else it is quiet (operator 2026-11-02). A quiet turn (a bot's line, dispatch.bot_quiet) is
    // ambient in any mode and never opens before it ends: no timer, tool use or partial opens it (operator 2026-10-31).
    // So is every turn with the emoji train (2026-11-03).
    const ambient = whole(d) || (d.mode === 'on' && !humanTurn(ev));
    const out = sender.open(at ?? ev.chatId, { being: to, replyTo, replyIn: null, replyKey: { msgKey: ev.msgHash, timestamp: ev.msgTs }, queued: ahead > 0, queuedAhead: ahead, auto: d.mode === 'auto', ambient, whole: !!d.emoji, hideSilence: d.mode === 'on', origin: at ? null : ev.chatId, answers });
    const marks = markOf(to, d, ev);
    const work = atWork(to, ev, d, ahead);
    return turnBy(turnKey, () => runReplyTurn({ to, ev, d, out, replyTo, turnKey, queued: ahead > 0, pinned, trigger, ambient, marks, answer, work }));
  }

  // A turn that opens a ⏳ in ev's chat, for the app's doors (transcript.turn): said at once, then each state; 'done' ends it.
  // One with the emoji train opens none, there or here: its marks are what says it.
  let turnIds = 0;
  function atWork(to, ev, d, ahead) {
    if (d.silent || whole(d)) return null;
    const id = ++turnIds;
    const say = (state) => { void transcript.turn?.(ev, { being: to, id, state, ahead }); };
    say(ahead > 0 ? 'queued' : 'working');
    return say;
  }

  // THE MARK ON THE LINE A TURN ANSWERS, placed at arrival (turns.receipt). The emoji train (2026-11-03):
  // 👾 → 🤔 → off on a human's line. Else dd2c11b7's ✍️ on a human's unaddressed 'on' line. Not where the
  // reply goes elsewhere (side group), nor on a reaction: its msgId is the message reacted to.
  // …and whether this chat can carry it at all (turns.canMark: the mouth's room, or the being's own
  // account), the fact gating.decide sets `emoji` on. Not: the turn runs as bubble does.
  const marksHere = (to, ev) => () => (turns.canMarkNow ?? turns.canMark)?.(to, ev) ?? false;
  function markOf(to, d, ev) {
    if (d.replyChatId != null || ev.kind === 'reaction') return [];
    const m = !d.emoji ? (d.unaddressed ? turns.receipt?.(to, ev) : null)
      : (humanTurn(ev) || ev.relay?.kind === 'friend') && ev.msgId != null ? turns.train?.(to, ev) : null;
    return m ? [m] : [];
  }

  // A BACKGROUND TASK THE BEING STARTED HAS FINISHED with no turn in flight (operator 2026-10-15:
  // "the result of the bg agent must wake up E rather than being dropped"). Its warm session lets
  // the CLI's own turn on it run, and reports up (boot: warm onBackgroundDone → brain.convOfKey → here).
  // Woken as a turn like any other: STOP, the loop guard (where it counts) and the gate, then the
  // conversation's FIFO and the reply path. false = not woken; else the turn, true when it answered.
  // `line`: liveness's "are they still necessary?" ask rides this same path. A finished task's wake
  // posts its own placeholder at the bottom; the chat's status posts the change on its next pulse.
  // `reply`: a turn the daemon held across a spine restart finished after it (src/cli-host.mjs) — its
  // answer never reached the chat, so the being is handed it to send. `lost`: that turn's process
  // ended before it answered (`why`), so the being is handed the message to answer again.
  // `summaries` WITH a `reply` (ED, live 2026-10-30): that CLI's own turn on a finished task answered it,
  // and the answer reached no chat. It is no longer stopped — stopping it killed the being's other
  // background agents — so the being is handed its answer to send, as an adopted turn's is.
  // `steered` (2026-12-03): lines handed to a live turn that ended without taking them (steerLiveTurn handed them over and
  // does not queue them). The CLI answered them in a turn of its own (`reply`), or never ran them (no reply): either way
  // each is answered exactly once, through this same path.
  async function wakeOnBackground({ being, surface, chatId, summaries = [], reply = null, lost = null, why = null, line = null, steered = [] }) {
    const own = summaries.length || steered.length;     // the CLI's own turn answered it (or should have)
    const restarted = reply != null && !own;
    const aSteer = 'a message sent while you were answering';
    const what = steered.length && !summaries.length ? aSteer : restarted ? 'a reply written across a restart' : lost != null ? 'a turn cut off across a restart' : summaries.length ? summaries.join('; ') : 'a background task';
    // That CLI's own answer is a bare polite silence ('…', live 2026-10-30): there is nothing to send, so
    // no turn is spent sending it — answered, the status left to its pulse as after any finished wake.
    if (own && reply != null && isDeliberateSilence(reply)) { note(`wake ${being}/${chatId}: ${what} — its own turn answered it with silence — not woken`); return true; }
    // THE CLI'S OWN ANSWER IS SENT AS IT IS, through the reply path below (`answer`), to the chat the task
    // ran in — the being is not asked to type it again (live 2026-11-20, every time: the first answer was
    // discarded and only the re-prompt's resend reached the chat). The re-prompt stays as the fallback.
    const direct = own && reply != null && line == null;
    line ??= steered.length && reply == null
      ? `${aSteer[0].toUpperCase()}${aSteer.slice(1)} was never taken by the model (the turn ended first), so it is still unanswered:\n\n${steered.join('\n\n')}\n\nAnswer it now.`
      : restarted
      ? `Your last reply was written while the bridge restarted and never reached the chat. It was:\n\n${reply}\n\nSend it to the chat now.`
      : lost != null
        ? `The bridge restarted while you were answering, and that process ended before you replied (${why}) — nothing reached the chat. The message was:\n\n${lost}\n\nAnswer it now.`
        : reply != null
          ? `A background task you started has finished: ${what}. You answered its notification, but that answer never reached the chat. It was:\n\n${reply}\n\nSend it to the chat now.`
          : `A background task you started has finished: ${what}. Verify its result and report to the chat.`;
    // The notice is egpt's line in the chat, in the transcript's own shape (operator 2026-12-09: every line has a speaker).
    const at = await identity.spineEvent(surface, chatId);
    const said = (body) => ({ body, line: replyLine({ being: 'egpt', body, now: new Date(clock.now()), timeZone, chatName: at.chatName, node: at.node, surface: at.surface }) });
    const ev = { ...at, ...said(line), cause: 'background' };   // cause: agent stats' system bucket
    const where = `${being}/${chatId}`;
    if (stopSwitch?.present()) { note(`wake ${where}: STOP file present — not woken`); return false; }
    const channel = guard ? guardChannel(ev) : null;
    if (guard?.blocked(channel)) { note(`guard: ${channel} stopped — background wake suppressed`); return false; }
    const d = await gating.decide(being, ev, WAKE_MENTION, { reacts: marksHere(being, ev) });
    if (!d.mayReply) { note(`wake ${where}: mode ${d.mode} — not woken`); return false; }
    if (guard) await guardCountNonHuman(ev, channel, true);
    const { key: turnKey, pinned } = await turns.keyOf(being, ev);
    const answers = turns.steeredIds?.(being, chatId, steered) ?? [];   // the steered lines this answer is for, said to the chat's limb
    note(`wake ${where}: ${what}`);
    if (direct) {
      const notice = steered.length && !summaries.length ? `${aSteer[0].toUpperCase()}${aSteer.slice(1)} was answered on its own.` : `A background task you started has finished: ${what}.`;
      const sent = await openAndRunReply({ to: being, ev: { ...ev, ...said(notice) }, d, turnKey, pinned, answer: reply, answers });
      if (sent) return true;
      note(`wake ${where}: FALLBACK — the CLI's own answer to ${what} was not delivered (see the turn note above); the being is asked to send it`);
    }
    return openAndRunReply({ to: being, ev, d, turnKey, pinned, answers });
  }
  // The being's own thread continuing — gated as a reply to it, so mute/off/paused still hold.
  const WAKE_MENTION = { replyToBot: true };

  // A COMMAND'S TURN (/<handle> super, commands.mjs): the being answers the command's own line in its chat,
  // through the reply path. The command decided who may; classify counted it for the loop guard.
  // `trigger`: the line the being is prompted with, when it is not the command's own (/side: the prompt).
  // `side`: its reply goes to the chat's side group (gating.decide).
  async function commandTurn({ being, ev, trigger = null, side = false }) {
    const d = await gating.decide(being, ev, COMMAND_MENTION, { bot: !humanTurn(ev), reacts: marksHere(being, ev), side });
    if (!d.mayReply) { note(`command ${being}/${ev.chatId}: mode ${d.mode} — no turn`); return null; }
    const { key: turnKey, pinned } = await turns.keyOf(being, ev);
    return { turn: openAndRunReply({ to: being, ev, d, turnKey, pinned, trigger }) };
  }
  const COMMAND_MENTION = { atEStart: true, atEAnywhere: true };

  // A chat and its SI+ side group are one conversation in two groups (operator 2026-11-20: "E's
  // accum should grow from original group and the side group; it's a same thread but replying in
  // other group"): a turn woken in either reads both transcripts, so its boundary — its last
  // reply, logged in whichever group woke that turn — and everything said since are found in
  // the joined text. A /split or a /join room has none to join: its own file, as ever.
  async function accumText(to, ev, labels, text) {
    if (!readAccum) return text;
    try { return (await readAccum(ev.chatId, { chatName: ev.chatName, network: ev.surface, being: labels })) ?? text; }
    catch (e) { note(`accum ${to}/${ev.chatId}: ${e?.message ?? e}`); return text; }   // a file unreadable: this chat's own
  }

  // A STEERED LINE IN mode accum brings what was recorded since the live turn read its prompt, as a turn's prompt has it
  // (contextNotGiven): { line, taken() — counted as given, once handed over }, or null: nothing.
  async function withMissed(to, ev, d, turnKey, line) {
    const live = turns.liveOf?.(turnKey);
    if (d.mode !== 'accum' || !live?.read || live.chatId !== (ev.chatId ?? null)) return null;
    const raw = ev.line ?? ev.body;
    let got;
    try {
      const labels = [labelOf(to), to];
      const text = await readTranscript(ev.chatId, { chatName: ev.chatName, network: ev.surface });
      got = contextNotGiven(await accumText(to, ev, labels, text), live.read, { being: labels, exclude: raw, ownNode: (fromNode) => fromThisNode({ fromNode }) });
    } catch (e) { note(`prompt-context ${to}/${ev.chatId}: ${e?.message ?? e}`); return null; }
    const taken = () => { live.read += `\n\n${[...got.blocks, raw].join('\n\n')}`; };
    return { line: promptWithRecentContext(line, got), taken };
  }

  // The reply train's turn body (DEFECT 1 + accumulation FEATURE). Fully guarded: from
  // the moment the placeholder opened, EVERY exit resolves it VISIBLY — the reply, the
  // no-reply marker (surfaced-but-empty or a failed turn), or a failure marker
  // (brain throw / timeout / a fault in delivery). It can never resolve empty-and-silent
  // or stay stuck on "⏳ Thinking…". The reply is RECORDED before delivery (the transcript
  // is the durable record — it swallows its own errors and never throws — so the reply
  // survives even a bridge delivery fault), and E's own delivered reply becomes a cycle line
  // so the next queued turn accumulates it. The MESSAGE is not this function's business: it
  // was written at ingestion, before this turn was ever dispatched.
  //
  // `burst` (the auto-dwell fire): this turn answers a whole accumulated burst, so it prompts
  // with the drained cycle verbatim instead of appending its own trigger line. A PROMPT
  // concern only — it says nothing about the record.
  // `answer` (wakeOnBackground): the reply is already written, so it takes this same path — gate, FIFO, record, delivery — with no model call.
  // `marks` (markOf): 🤔 as the line goes to the model; off after the reply, before the limbs, and in the finally.
  async function runReplyTurn({ to, ev, d, out, replyTo = null, turnKey, queued, burst = false, pinned = false, trigger = null, ambient = false, marks = [], answer = null, work = null }) {
    let live = null, opening = null, answered = false;
    try {
      // THIS turn is now the live one on this key, and this is whose message it answers —
      // the identity the same_sender tier of allow_new_input compares against (2026-08-30) —
      // and IN WHICH CHAT, which the KEY no longer implies now that brain.scopeOf can put
      // several chats on one key (2026-09-01; admitsNewInput requires it for any steer).
      // Set here, not in openAndRunReply: openAndRunReply runs at ARRIVAL, so a queued turn
      // would claim the live slot from the turn actually streaming.
      const claim = { senderId: ev.senderId ?? null, chatId: ev.chatId ?? null, out };
      turns.setLive(turnKey, claim);
      out.activate?.();                                 // queued → live the moment its turn starts
      if (queued) work?.('working');
      live = liveness.turnStarted({ out, being: to, ev, chat: d.replyChatId ?? ev.chatId, auto: d.mode === 'auto' });
      if (ambient && !whole(d)) opening = setTimeoutFn(() => out.begin?.(), AMBIENT_OPEN_MS);   // the train opens if the turn runs this long
      // Drain the accumulated cycle. A QUEUED turn prompts with it (ending with its own
      // mention line); an IMMEDIATE turn discards it and keeps the single dispatch line —
      // draining either way advances the baseline the next turn's cycle starts from.
      const pending = drainCycle(turnKey);
      // A QUEUED turn prompts with the accumulated cycle (ending with its own line); an
      // IMMEDIATE turn discards it — EXCEPT mode:auto, where the operator's OWN messages
      // accumulated WITHOUT ever running a turn, so an auto turn (immediate OR queued)
      // ALWAYS prepends them: E replies with the full context the operator would have had.
      // burst (the auto DWELL fire): the whole burst — INCLUDING ev's own line — is already
      // in `pending` (each burst message accumulated at arrival), so prompt with it verbatim
      // and don't re-append ev.line.
      // MODE: ACCUM (operator 2026-07-26, the skin-cells incident): this being's mode in
      // this conversation is 'accum', so prompt with everything recorded SINCE ITS LAST
      // TURN — the messages it was never handed — clearly labelled
      // beside the triggering line. Read from transcript.md, which already IS that buffer;
      // there is no second store, and the boundary needs no state because the being's own
      // reply line is IN the file (transcript-log.contextSinceLastTurn). accum gates
      // replies exactly like 'mention' (auto-mode.mjs), so this changes only WHAT this
      // turn is prompted with — never WHEN a turn happens. The 8000-char cap is a
      // CONSTANT, not a knob: the mode is the only switch.
      //
      // It SUPERSEDES the in-memory cycle prepend below rather than adding to it: the
      // cycle is drained at every turn, so its lines are a SUBSET of the same gap, and
      // composing the two would simply duplicate them. The drain still runs (it advances
      // the baseline the next turn's cycle starts from). Anything that goes wrong —
      // no seam, unreadable file, nothing accumulated — falls through to exactly the
      // prompt this chat builds today.
      //
      // THE QUOTED MESSAGE (operator 2026-07-26): this inbound REPLIES to another message, and
      // the transport carries the quoted message's ID ONLY — never its text (src/bridges/
      // beeper.mjs ~L1335). So ` re #<id>` reached the model naked and E answered "No veo el
      // contenido de #177210". The content is on the SAME record this reads, one entry up
      // (transcript-log.bodyForMessageId), so it is resolved here and labelled below.
      // accum CANNOT cover this case: its window starts at the being's last turn, and
      // a reply to an OLD message is by definition outside it.
      let recent = null, quoted = null;
      if (readTranscript && (d.mode === 'accum' || ev.replyToId != null)) {
        try {
          const text = await readTranscript(ev.chatId, { chatName: ev.chatName, network: ev.surface });
          // BOTH of this being's labels: the NAME its lines carry since 2026-08-28 and the map
          // KEY every older line carries. transcript.md is append-only, so a live file holds
          // both and either one is a valid boundary (transcript-log.beingReplyRe).
          const labels = [labelOf(to), to];
          const said = d.mode === 'accum' ? await accumText(to, ev, labels, text) : text;
          if (said && d.mode === 'accum') {
            claim.read = said;   // what a steered line need not bring (withMissed)
            const got = contextSinceLastTurn(said, { being: labels, maxChars: RECENT_CONTEXT_MAX_CHARS, exclude: ev.line ?? ev.body });
            if (got.blocks.length) recent = got;
          }
          if (text && ev.replyToId != null) {
            const body = bodyForMessageId(text, [ev.replyToDisplayId, ev.replyToId]);
            if (body) quoted = { id: ev.replyToDisplayId ?? ev.replyToId, body };
          }
        } catch (e) { note(`prompt-context ${to}/${ev.chatId}: ${e?.message ?? e}`); }
      }
      // A PINNED BEING NEVER PREPENDS (operator 2026-09-01, said twice: *"when in a chat he is
      // mentioned, the model is prompted with that message, not with the accumulated"*). The pin
      // makes ONE key out of every chat the being is addressed in, so the cycle above stops being
      // this conversation's recent history: it is every pinned chat's chatter and every one of the
      // being's own replies in one bucket, and prepending it answers a mention in chat B with chat
      // A's last twenty lines. The prompt is the message; a pinned being FETCHES its context with
      // its own tools. THE CONDITION IS THE PIN, NOT THE SHARED KEY: a wa-group joined to a room
      // shares a key by MEMBERSHIP and keeps accumulating exactly as it does today (the operator
      // ruled it — "E remains independent per conversation, as always"), so `scoped` would be the
      // wrong test. drainCycle above still RAN either way: draining is what advances the baseline
      // the next turn's cycle starts from, and skipping it would be a different bug.
      const prepend = !pinned && (burst || ((queued || d.mode === 'auto') && pending.length));
      // THE TRIGGER (triggerFor, above): the dispatch line with THIS being's addressing handle
      // taken off, because a handle at the start is how it was addressed, not something said to
      // it. Absent — no address, a handle mid-sentence, the dwell/burst path — ⇒ the dispatch
      // line, unchanged. The `exclude` above deliberately stays the RAW line: that is what is on
      // the record, and it is what must be kept out of the accumulated context.
      const base = trigger ?? (ev.line ?? ev.body);
      let line = recent
        ? promptWithRecentContext(base, recent)
        : prepend
          ? (burst && pending.length ? pending : [...pending, base]).join('\n\n')
          : base;
      // NO DUPLICATE: the quoted message may ALREADY be in the prompt — inside the accum
      // gap, or in the drained cycle. Both are transcript lines, so the SAME walk answers it:
      // an entry carrying that id is already there → add nothing. Appending LAST is what makes
      // that one check enough (it sees everything the prompt already holds), and the block's
      // label names the id instead of a position for exactly that reason.
      if (quoted && bodyForMessageId(line, quoted.id) == null) line = promptWithQuotedMessage(line, quoted);
      // `ev` ITSELF only when the prompt is byte-for-byte the event's own dispatch line — the
      // identity check has to be against THAT, not against `base`: since 2026-09-11 `base` can
      // already be the addressing-handle-stripped trigger, and comparing to it would hand the
      // brain the untouched `ev` and put the handle straight back into the prompt.
      const promptEv = line === (ev.line ?? ev.body) ? ev : { ...ev, line };
      // A pinned being's room records what this turn is handed: the accumulated context, then the prompt line.
      if (pinned) await transcript.logRoom?.(ev, pinned, { lines: [...(recent?.blocks ?? []), ev.line ?? ev.body] });
      // STREAM THE PROSE ONLY (operator 2026-07-15). The raw partial used to go straight to
      // the chat, so E's action tokens RENDERED live — the operator watched `/reply #<id> …`
      // appear and then vanish once the completed text was parsed below. partialProse applies
      // the SAME pure split as the parse below (and withholds a trailing INCOMPLETE line that
      // could still become an action, so not even a half-typed "/repl" reaches the chat), which
      // keeps the stream showing exactly what finish() will deliver. With no actions service
      // wired nothing is stripped below either, so the raw partial streams — still a mirror.
      // It takes the SAME quotedId as the parse below: without it the stream would strip a
      // redundant /reply that finish() DEMOTES to prose, and the mirror would break.
      //
      // EVERY BYTE THE MODEL EMITS, IN ORDER (operator 2026-08-27: "no deletions in log …
      // whatever the model says, whatever it is, gets logged"). This is the EMITTING node —
      // it is running the CLI and holds the model's own token stream — so the raw `partial`
      // is logged BEFORE partialProse touches it: the record gets the reasoning train and the
      // action lines, the CHAT gets the prose. `streamed` is what has already gone to the
      // record, so the tail is derived per update (transcript.logStream). This is what
      // restores the interim text a later frame overwrites: the reply line written below
      // carries only the FINAL answer (warm-cli resolves with `result`, codex replaces
      // `text` on item/completed), so before this the earlier output was simply gone.
      // Fire-and-forget — a token delta must not wait on fs; logStream serializes.
      let streamed = '', working = false;
      const prose = (partial) => (actions?.partialProse ? actions.partialProse(partial, ev, { quotedId: replyTo, being: to }) : partial);
      const show = (partial) => { if (!d.silent) out.update(prose(partial)); };
      // The first text of a whole turn: the bubble, with the text so far, replaces the mark.
      const open = (partial) => {
        working = true;
        for (const m of marks) m.off(true);            // off for every turn on the line
        show(partial);
      };
      const onPartial = (partial, use) => {
        if (use?.tool) {
          if (!whole(d)) return out.begin?.();         // the being used a tool: an ambient turn opens its train
          return;
        }
        const raw = typeof partial === 'string' ? partial : (partial?.text ?? '');
        transcript.logStream?.(ev, streamed, raw, { being: to });
        streamed = raw;
        // A silence so far: recorded, not shown. Any other text opens the bubble, a bot's line too.
        if (whole(d) && !working) return silentSoFar(prose(raw)) ? undefined : open(partial);
        return show(partial);
      };
      for (const m of marks) m.started();              // 🤔: the line goes to the model now
      const reply = answer != null ? { text: answer, being: to } : await runTurnWithTimeout(to, ev, promptEv, onPartial);   // `answer`: already written (a CLI's own turn on a finished task) — delivered, no model call
      answered = true;
      const rawText = reply?.text ?? '';
      const surfaced = gating.surfaces(d, rawText, { failed: isBrainFailureResult(reply) });
      // A turn the ENGINE reported failed (isBrainFailureResult — the structural flag, never the
      // text; the brainpool self-heals only overflow/dead-session, not this): do NOT deliver it as
      // a reply. Blank it so the placeholder resolves to the no-reply marker, and record the raw
      // failure UNsurfaced (the record is never lost).
      const turnFailed = !d.silent && surfaced && isBrainFailureResult(reply);
      // Emitted actions (E's LIMBS, ROADMAP §3). Parse own-line action commands out of the
      // reply — but only a reply that WOULD surface acts (a withheld/context reply doesn't
      // emit limbs), and never a failed turn. The STRIPPED prose is delivered; the
      // RAW reply (action lines included) is recorded, so nothing E emitted is ever lost.
      // `quotedId`: the message THIS reply is itself posted as a quote of — the honest premise
      // for the /reply redundancy guard (a /reply at what we already quote is the rogue twin).
      const parsed = (actions?.parse && surfaced && !turnFailed) ? actions.parse(rawText, ev, { quotedId: replyTo, being: to }) : null;
      if (d.silent && parsed) { const bans = parsed.run.filter((x) => x.type === 'ban'); for (const x of parsed.run) if (x.type !== 'ban') note(`silent ${to}/${ev.chatId}: /${x.type} refused — a silent being only bans`); parsed.run = bans; }
      const proseText = d.silent ? '' : parsed ? parsed.prose : rawText;   // a silent being's words go nowhere; only its limbs act
      const hadActions = !!parsed && (parsed.run.length + parsed.stripped.length) > 0;
      // Action-only: the reply is nothing but action lines AND at least one of them RUNS.
      // The limb is then the response, and the sender says so (commandMark) instead of
      // resolving the placeholder with a silence.
      //
      // …WHICH IS WHY THE TEST IS `run`, NOT `hadActions` (live: "stripped malformed action
      // (reply: expected \"#<id> <text>\"): /reply #operator@[shell].room …"). A whole reply
      // that is ONE MALFORMED action line strips to nothing runnable and no prose: counting the
      // stripped line as "action-only" sent the sender an EMPTY verb list, `commandMark` is
      // guarded on `commands?.length`, and the placeholder fell through to BRIDGE_SILENCE —
      // the bridge telling the chat it had heard nothing from the model in the one case where
      // the model's entire answer was in that line. With no runnable limb the turn is what it
      // actually is — surfaced with nothing deliverable — so it takes the path that branch
      // already exists for: the `note` below, and a VISIBLE no-reply marker. `hadActions` still
      // gates execute, so the stripped line is still logged there.
      const actionOnly = surfaced && !turnFailed && !!parsed && parsed.run.length > 0 && !proseText.trim();
      const deliverable = surfaced && !!proseText.trim() && !turnFailed;
      const responded = deliverable || actionOnly;   // E answered — with prose and/or a limb
      // Observability (operator: "diagnose WHY it was empty"): a turn that was meant to
      // surface but has nothing to deliver (and did nothing) is noted — the silent swallow is loud.
      if (d.silent && isBrainFailureResult(reply)) note(`silent ${to}/${ev.chatId}: turn failed (${reply.failReason ?? 'no reason'}) — nothing posted`);
      else if (surfaced && !responded && !d.silent) note(`brain ${to}/${ev.chatId}: no deliverable text (${turnFailed ? `failed, ${reply.failReason ?? 'no reason'}: ${rawText.slice(0, 80)}` : 'empty'}) — placeholder resolved with no-reply marker`);
      // RECORD FIRST (durable) — reply.text is RAW (action lines kept). ALWAYS the reply
      // alone: the message itself went on the record at ingestion, so however many agents
      // answer it, each appends exactly one reply line under the one inbound line.
      await transcript.log(ev, { ...reply, surfaced: responded });
      if (pinned) await transcript.logRoom?.(ev, pinned, { reply: { ...reply, surfaced: responded } });
      // The cycle line renders through the SAME formatter the record does (replyLine →
      // formatDispatchLine), carrying ev's own chat + surface tag, so the accumulated prompt
      // reads as one timeline in one shape — and so bodyForMessageId, which runs over the
      // composed prompt below, still sees a real entry head here rather than a loose line.
      if (responded) pushCycle(turnKey, replyLine({ being: to, body: rawText, surfaced: true, now: new Date(), timeZone, chatName: ev.chatName, node: ev.node, surface: ev.surface }));
      await store?.recordThread?.({ ev, reply, being: to });
      // TYPING TIME (auto only): a human takes time to type. Delay the plain post-once send
      // by a typing-speed function of the reply length (capped 90s, outside the turn-timeout
      // budget). ONLY a deliverable prose reply is delayed — an action-only reply (e.g. /ask
      // consulting the operator) has no prose, so it stays undelayed (consulting fast is fine).
      if (d.mode === 'auto' && deliverable) await sleepTyping(proseText);
      // DELIVER the STRIPPED prose. Action-only → surface:false, which resolves the
      // placeholder to the silence mark '…' (operator 2026-08-24: nothing is ever deleted);
      // turnFailed → blanked → no-reply marker; else the prose (or no-reply marker if empty).
      // UNCONDITIONAL — the normal streaming path (placeholder → live edits → final text,
      // kept) runs exactly as it always did, whether or not voice-out follows below.
      // `commands` (operator 2026-09-01): an action-only turn is not silence. Without it the
      // sender resolved the placeholder with BRIDGE_SILENCE — "the bridge got nothing from the
      // model" — for a turn whose limbs were about to fire, and (the message being append-only)
      // it landed under a seam beneath prose the human had already read. The verbs go down, the
      // sender says it is processing them, and the transcript records what each one did below.
      await out.finish(turnFailed ? { text: '', failed: true, error: rawText, failReason: reply.failReason } : { ...reply, text: proseText }, {
        surface: d.silent || actionOnly ? false : surfaced,
        commands: actionOnly ? parsed.run.map((a) => a.type) : null,
        // verbose_thinking, resolved once by brainpool's resolveConv and carried out on the reply
        // (brainpool.mjs `verbose`). Gates the limb-only commandMark in the sender: ON → the legible
        // "processing (/react)" record; OFF (the system default) → the quiet reaction-only resolution.
        verbose: reply?.verbose === true,
      });
      if (deliverable && d.replyChatId == null) notePosted?.({ being: to, ev, text: proseText, id: out.confirmedId, via: out.confirmedIn });
      // Off before the limbs: one reaction per account per message (WhatsApp, a Telegram bot), so a /react
      // would replace the mark and the mark's removal would take the /react. Awaited only then: a 👾
      // still waiting for the mouth's copy must not hold the turn. With limbs, off for every turn on the line.
      const limbs = !!parsed?.run.length;
      // A polite silence leaves the train's end as one ack reaction (dispatch.silence_ack) on every line it answered.
      const ack = d.emoji && !limbs && !turnFailed && isDeliberateSilence(proseText) ? turns.silenceAck?.() ?? null : null;
      const off = Promise.all(marks.map((m) => m.off(limbs, ack)));
      if (ack && marks.length) await turns.answerSilence?.(turnKey, to, ack);
      if (limbs) await off;
      // …and to the conversation's chat members seated for its replies (room-relay.mjs fanOutReply).
      if (deliverable && !isDeliberateSilence(proseText)) await roomRelay?.fanOutReply?.(ev, to, proseText);
      // VOICE-OUT (chunk 2, operator 2026-08-09; redesigned operator 2026-08-10 — the
      // original delete-the-text-and-post-audio-only shape looked broken: a live-streamed
      // answer would appear, then vanish, replaced by audio alone). Text is now ALWAYS the
      // delivery above; a voice-triggered turn (ev.isVoice) or an explicit `@ev` override
      // (`@` required — bare "ev" false-positives on ordinary prose) ADDITIONALLY attaches
      // synthesized audio as a REPLY TO the text just delivered, once its id is known.
      // Every failure mode (no confirmedId, synthesis declines, the send itself fails)
      // degrades to "text only" — the text already went out above either way.
      const evOverride = deliverable && mentionHits(ev.body, ['ev'], { addressWithoutAt: false }).length > 0;
      // A DELIBERATE '…' is NEVER SPOKEN, in ANY mode (operator 2026-10-08) — even where it still
      // surfaces as TEXT (mention/accum). Gates ONLY voice-out: `deliverable` above is untouched, so
      // the text still delivers; isDeliberateSilence is the SAME ellipsis helper the sender resolves on.
      const wantsVoice = deliverable && !isDeliberateSilence(proseText) && (evOverride || ev.isVoice);
      if (wantsVoice && synthesize && voice) {
        const textId = await out.confirmedId;
        if (!textId) {
          note(`voice-out ${to}/${ev.chatId}: no confirmedId for the delivered text — skipping voice attach`);
        } else {
          let audio = null;
          // Spoken text is CLEANED (markdown stripped, trailing Sources section dropped,
          // emoji stripped) — proseText itself stays raw in the text already delivered above.
          const speechText = cleanForSpeech(proseText);
          try { audio = await synthesize(speechText, voice, note); } catch (e) { note(`synthesize ${to}/${ev.chatId}: ${e?.message ?? e}`); audio = null; }
          if (audio) {
            const tmpPath = join(tmpdir(), `egpt-voice-reply-${randomBytes(8).toString('hex')}.ogg`);
            try {
              await writeFile(tmpPath, audio);
              // Said like /media (makeOutbound `say`), replying to the text. That text's id lives
              // where the sender put it (`confirmedIn`: a local mouth's room, else this chat's own
              // connection), so its key is read off that copy and the id itself is handed on only there.
              const o = outbound(to, await replyChatOf(d, ev));   // the chat the text went to
              const heldBy = out.confirmedIn ?? null;
              try { await o.say((on, room, replyTo) => on.sendMedia(room, tmpPath, { replyTo, persona: to, [SPINE_VOICE]: true }), { msgId: heldBy ? null : textId, keyOf: o.keyOf(textId, 'voice', heldBy), what: 'voice' }); }
              catch (e) { note(`voice-send ${to}/${ev.chatId}: ${e?.message ?? e}`); }
            } finally { try { await unlink(tmpPath); } catch {} }
          }
        }
      }
      // EXECUTE the limbs AFTER the reply is recorded + delivered: confined to ev.chatId,
      // errors logged, never crash the turn (the record above already captured everything).
      // …and then the RECORD SAYS SO (operator 2026-09-01: "we need to put in transcript its
      // reaction … so that there is legible record of what happened"). One stage-direction per
      // limb that LANDED, in the same shape the bridge writes for everyone else's reactions —
      // which is also what makes the per-account message id a non-problem: the event is recorded
      // in THIS node's transcript, carrying THIS node's ids, the ones the model reads and emits.
      // Optional-chained: a transcript service without the method (older fakes) just records less.
      if (parsed && hadActions) {
        try {
          // A reply routed to the side group takes its limbs there too: none acts in the origin.
          const at = await replyChatOf(d, ev);
          if (!at) throw new Error('its side group could not be made — no limb run');
          const limbEv = at === ev.chatId ? ev : { ...ev, chatId: at };
          const { ran = [] } = (await actions.execute(parsed.run, parsed.stripped, limbEv, { being: to })) ?? {};
          for (const a of ran) await transcript.logAction?.(ev, a, { being: to });
        } catch (e) { note(`actions ${to}/${ev.chatId}: ${e?.message ?? e}`); }
      }
      return responded;
    } catch (e) {
      // Any failure once the placeholder is open (brain throw, per-turn timeout, or a
      // delivery fault) → resolve the placeholder VISIBLY. The MESSAGE needs no rescue
      // append here: it was recorded at ingestion, so C1.2 already holds whatever this
      // turn does (that rescue used to double-record the auto-dwell burst, which had
      // been logged at arrival but was invisible to the flag this branch checked).
      // The brain threw or timed out: the one failure line, naming it (operator 2026-11-04). A fault delivering the reply: ❌.
      const why = e?.message ?? String(e);
      if (!d.silent) { try { await (answered ? out.fail?.(e) : out.finish({ text: '', failed: true, error: why, failReason: why })); } catch { /* best effort */ } }
      note(`turn ${to}/${ev.chatId}: ${e?.message ?? e}`);
      return false;
    } finally { if (opening) clearTimeoutFn(opening); for (const m of marks) m.off(); dropTrain(turnKey); turns.clearLive(turnKey); liveness.turnEnded(live); work?.('done'); }
  }

  // --- the time-driven half: due heartbeats + accum flush. ---
  // THE KILL SWITCH rides this pulse (operator 2026-07-25): the operator may
  // `touch EGPT_HOME/STOP` from a terminal, and a RUNNING node must notice. Checked HERE —
  // the loop's own tick, which already exists and which every heartbeat rides — so there is
  // no watcher and no second timer. FIRST, and it returns: a node on its way out fires no
  // further beats. pull() does NOT rewrite a file that is already there, so the reason the
  // operator wrote by hand survives.
  function tick() {
    if (stopSwitch?.present()) { note('STOP file present — stopping the service'); stopSwitch.pull({ reason: 'EGPT_HOME/STOP appeared' }); return; }
    maybeApplyConfigChange();
    resumedAt();
    liveness.tick();
    background?.sync();
    beeperUpdate?.tick(clock.now());
    egptUpdate?.tick(clock.now());
    sandboxPins?.tick(clock.now());
    lateTranscripts?.tick();
    ingestAsk?.tick?.(clock.now());
    warmPool?.tick();
    heartbeats.runDue(clock.now());
  }

  // CONFIG WITHOUT RESTART (step B, 2026-10-16): rides THIS pulse like the STOP check, and every
  // message arrival. A content-hash change (no-op save → nothing; null = mid-write, wait) hands the
  // file to boot's applyConfig, once per content: hot keys are swapped in; a restart-only key takes
  // the SAME exit-43 drain the ingest /restart does (requestRestart), only from the tick and only
  // when the new file's auto_restart_on_config_change is on; an invalid file is refused, the
  // running config stays, and the logging group is told.
  let configHash = configBootHash;
  let configRestartRequested = false;
  function maybeApplyConfigChange({ mayRestart = true } = {}) {
    if (!applyConfig || !readConfigHash || configHash == null || configRestartRequested) return;
    let h; try { h = readConfigHash(); } catch { return; }
    if (h == null || h === configHash) return;
    let r; try { r = applyConfig() ?? {}; } catch (e) { r = { error: e?.message ?? String(e) }; }
    if (r.restart?.length && !mayRestart) return;   // the tick decides it
    configHash = h;
    if (r.error) {
      note(`config.yaml change REFUSED — the running config stays: ${r.error}`);
      const refusedLine = logToGroup ? logLine('config_refused', { error: r.error }) : null;
      if (refusedLine) Promise.resolve(logToGroup(refusedLine)).catch((e) => note(`config: logging group refused the line — ${e?.message ?? e}`));
      return;
    }
    if (!r.restart?.length) { note(`config.yaml applied without a restart${r.changed?.length ? `: ${r.changed.join(', ')}` : ''}`); return; }
    if (!r.autoRestart || !requestRestart) { note(`config.yaml changed restart-only key(s) ${r.restart.join(', ')} — auto_restart_on_config_change is off; /restart applies them`); return; }
    configRestartRequested = true;
    note(`config.yaml changed restart-only key(s) ${r.restart.join(', ')} — triggering /restart to apply it`);
    try { requestRestart(); } catch (e) { note(`config-change restart: ${e?.message ?? e}`); }
  }

  // --- THE RESUME OBSERVATION (2026-09-27, node do) — the same pulse, read as a clock. ---
  // dolly lost AC power at 2026-09-25 22:40 and slept until 2026-09-27 10:00:24 with this process
  // SUSPENDED, not restarted. The Beeper backlog gate's cutoff was bridge start (09-20), so on waking
  // every message from the 35-hour sleep arrived as live traffic and was answered, one after another.
  // The gate only ever covered a wake BY ACCIDENT: until 2026-09-03 the daemon killed the spine on
  // every resume, which reset bridge start, and "SLEEP IS NOT A WEDGE" (daemon-runtime.mjs) stopped
  // that — correctly. The daemon still SEES the resume, but it is another process and tells nobody.
  //
  // So this process measures it itself, exactly as the daemon does: timers do not fire in a suspend
  // while the wall clock runs on, so a gap between two observations far beyond the tick interval is
  // a resume. The measurement rides THIS tick — the loop's pulse, always armed in production
  // (effectiveTickMs, 500ms..30s) — rather than a second timer. Threshold: three intervals, floored
  // at the daemon's own 90s, so it is 90s on every production cadence. Conservative on purpose: load
  // must never read as sleep. The gate's wake window keeps the last 15 minutes live whatever this
  // says, so a false resume costs less than it would — but it still backfills anything older that
  // happens to be delivered late, and it replaces the wake's backlog (below).
  //
  // TWO CALLERS, because the tick alone loses a race. On waking, the night's messages are the I/O
  // that wakes the loop, and the loop services I/O before its timers — on Windows 8+ a wait's timeout
  // does not even count time asleep, so the overdue tick can trail by up to one interval. So the
  // Beeper gate asks too, on every arrival (boot wires this as the bridge's `resumedAt`), and whichever
  // sees the gap first reports it; the other finds it already reported. An arrival is an observation
  // like a tick: it proves the process is running NOW. Returns the last resume (ms) or null; the gate
  // moves its one cutoff up to it, less its wake window. `wake` also keeps the last observation
  // BEFORE the gap — when the node went to sleep — which is what tells the wake's backlog apart from
  // older traffic. tickMs <= 0 (tests driving tick() by hand) has no interval to measure against,
  // so nothing is ever reported.
  const resumeGapMs = Math.max(tickMs * 3, 90_000);
  let lastAwakeAt = null, wake = null;   // wake: { sleptAt, at } of the last resume
  function resumedAt() {
    if (!(tickMs > 0)) return null;
    const at = clock.now();
    if (lastAwakeAt != null && at - lastAwakeAt > resumeGapMs) {
      note(`spine: resumed after ~${Math.round((at - lastAwakeAt) / 1000)}s without a tick (the machine slept) — woke at ${new Date(at).toISOString()}`);
      clearBacklog();
      wake = { sleptAt: lastAwakeAt, at };
    }
    lastAwakeAt = at;
    return wake?.at ?? null;
  }

  // --- THE WAKE'S BACKLOG, PER CHAT (operator 2026-09-27, verbatim: "after a wake we can say 'N
  //     messages in the backlog. type /recap to list them'"). ---
  // A backlog message is backfilled and never dispatched (classify's first branch), so after a long
  // sleep a chat can have been talking to a being all night and hear nothing back. After a wake the
  // node says so, ONCE, in each chat whose backlog WOULD HAVE REACHED A BEING had it been live
  // (wouldReachABeing, above) — never in a chat whose backlog was chatter nobody was going to answer.
  // Only what was written WHILE the node slept counts (stamped between `wake.sleptAt` and the wake): a restart's
  // replay of older traffic is backlog too, but it is not this wake's news. The line waits until the
  // chat's backlog has SETTLED — BACKLOG_SETTLE_MS after its last arrival; Beeper hands a night over
  // within seconds, but not in one frame — and goes out through `say`, the placement the loop guard's
  // pause notice takes: the node speaking on its own account, signed, and our own echo if it comes
  // back, so it never counts as a turn. N is the chat's WHOLE backlog, i.e. the list /recap reads out
  // (backlogOf, the command's one seam). Kept in memory, REPLACED at the next wake; the transcript
  // stays the durable record.
  const BACKLOG_SETTLE_MS = 5_000;
  const backlogBy = new Map();   // conversation (guardChannel) -> { chatId, messages: [{ sender, ts, body }], reaches, told, timer }
  async function noteWakeBacklog(ev) {
    if (!wake || ev.msgTs == null || ev.msgTs < wake.sleptAt || ev.msgTs > wake.at) return;   // after the wake: a held new chat (bridge new-chat burst), not this wake's news
    const key = guardChannel(ev);
    let b = backlogBy.get(key);
    if (!b) backlogBy.set(key, (b = { chatId: ev.chatId, messages: [], reaches: false, told: false, timer: null }));
    b.messages.push({ sender: ev.senderName ?? ev.senderId ?? 'someone', ts: ev.msgTs, body: String(ev.body ?? '') });
    if (!b.reaches) b.reaches = await wouldReachABeing(ev);
    if (b.told || !say || backlogBy.get(key) !== b) return;   // …or a newer wake / a stop replaced it meanwhile
    if (b.timer) clearTimeoutFn(b.timer);
    b.timer = setTimeoutFn(() => { b.timer = null; tellBacklog(b); }, BACKLOG_SETTLE_MS);
    b.timer?.unref?.();
  }
  async function tellBacklog(b) {
    if (!b.reaches || b.told) return;
    b.told = true;
    const n = b.messages.length;
    try { await say({ chatId: b.chatId, text: `${n} message${n === 1 ? '' : 's'} in the backlog. type ${commands?.hintOf?.('recap') ?? '/recap'} to list them`, what: 'backlog' }); }
    catch (e) { note(`backlog: could not tell ${b.chatId} — ${e?.message ?? e}`); }
  }
  function clearBacklog() {
    for (const b of backlogBy.values()) if (b.timer) clearTimeoutFn(b.timer);
    backlogBy.clear();
  }
  // /recap's read: THIS chat's backlog from the last wake — [] when it has none.
  function backlogOf(ev) { return [...(backlogBy.get(guardChannel(ev))?.messages ?? [])]; }

  let timer = null;
  // `after` (boot): what the first line waits for; until then it stays in its limb.
  function start({ after = null } = {}) {
    if (after) after.then(() => bridge.onMessage(enqueue));
    else bridge.onMessage(enqueue);
    if (tickMs > 0) timer = setIntervalFn(() => timed('tick', null, tick), tickMs);
    note(`spine: started (tick ${tickMs}ms)`);
  }
  function stop() {
    if (timer) { clearIntervalFn(timer); timer = null; }
    clearBacklog();   // a stopped spine tells nobody anything
    const stopped = bridge.stop?.();   // may settle later: boot.stop awaits it
    note('spine: stopped');
    return stopped;
  }

  // Resolves once nothing is queued, no turn is in flight or queued, and no refused-mention question is being asked.
  async function idle() {
    while (intake.size || askWork.size || turns.busy().length) await Promise.all([...intake, ...askWork, turns.whenIdle()]);
  }
  return { start, stop, tick, liveTurns: liveness.liveTurns, handleInbound, stats, idle, drainForRestart, noteStoppedBackground, resumedAt, backlogOf, wakeOnBackground, commandTurn, dispatchApproved };
}
