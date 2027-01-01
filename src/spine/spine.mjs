// spine.mjs — the spine's loop. boot.mjs builds the ports and services and injects them into createSpine, which takes
// each inbound line (stop words, transcript, commands, mesh, gating and routing, each addressed being's turn, the reply)
// and ticks the heartbeats on a timer. The loop makes every cross-service call; no service reaches into another, so
// tests run it against a fake bridge and brain. The per-conversation turn queue and steering are in turns.mjs.
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createBatches } from './batches.mjs';
import { createTurns } from './turns.mjs';
import { createTurnSignals } from './turn-signal.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';
import { INTAKE_LANES } from './lag-probe.mjs';
import { createLiveness, workOf } from './liveness.mjs';
import { logLine as logLineOf } from '../tools/template.mjs';
// makeOutbound is the one place that picks which connection an outbound goes out on.
import { makeOutbound, elapsed } from './sender.mjs';
import { isBrainFailureResult } from '../brain-errors.mjs';
import { replyLine, contextSinceLastTurn, readMarks, contextNotGiven, promptWithRecentContext, bodyForMessageId, promptWithQuotedMessage, RECENT_CONTEXT_MAX_CHARS } from '../transcript-log.mjs';
import { isHumanTurn, turnKind, parseStopWord, pauseNotice, isStopPhrase, STOP_PHRASE } from '../stop-guard.mjs';
import { SHELL_SURFACE } from './identity.mjs';
import { mentionHits, withoutAddress, isDeliberateSilence } from '../auto-mode.mjs';
import { lifecycleExit } from './ingest.mjs';
import { isLiveStreamFrame } from '../dispatch-line.mjs';
import { cleanForSpeech } from '../speech-clean.mjs';
import { SPINE_VOICE } from '../bridges/limb-panel.mjs';

// Ports — the interfaces the loop depends on (injected, never global).
/**
 * @typedef {object} Bridge   A chat surface (WhatsApp/Telegram via Beeper, shell, ext).
 * @property {(cb: (msg: any) => void) => void} onMessage  register inbound handler
 * @property {(chat: string, text: string) => void} send   one-shot outbound
 * @property {() => void} [stop]
 *
 * @typedef {object} Brain   A warm/cold being turn. The warm pool hides behind this.
 * @property {(being: string, ev: InboundEvent, onPartial?: Function, ctx?: object) => Promise<{text: string, sessionId?: string}>} turn
 * @property {(being: string, ev: InboundEvent) => Promise<'none'|'same_sender'|'any'>} [allowNewInput]  this conversation's steer policy; absent ⇒ never steer
 * @property {(being: string, ev: InboundEvent) => Promise<false|{ack: Promise<{ok: boolean, reason?: string}>}>} [steer]  hand this message to the turn already streaming. false = nothing happened; `ack` says later whether the model took it (turns.mjs)
 * @property {(being: string, ev: InboundEvent) => Promise<{surface: string, chatId: string, pinned?: boolean}>} [scopeOf]  the conversation this being's instance lives in (identity-scope.mjs): the turn FIFO keys on it. `pinned`: pinned node-wide, which suppresses the cycle prepend. Absent ⇒ the event's own address
 * @property {(being: string, ev: InboundEvent) => Promise<string>} [accessLevel]  the access_level this agent's turn runs at; 'all' is beyond the loop guard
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

// The message envelope, built once by `identity.build`.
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
 * @property {{id: string, kind: string}|null} fromMember  the roster member this turn was re-entered from by the room relay; null on a genuine inbound
 * @property {string|null} fromNode   which node's spine committed this text: null = unsigned (a human); '' = signed by a node we cannot name. A signed line wakes only a being it explicitly addresses
 * @property {{surface: string, chatId: string, chatName?: string}|null} origin  where the message actually arrived when the room relay re-addressed it: the address above is its identity, this is read only by router.mjs's surface pin and fallback_handle check
 * @property {string|null} via   'ingest' when the ingest box's `/to` typed it; else null
 * @property {boolean} recorded  already on the record (a limb's stand-in for an echo its surface never delivers, e.g. Telegram): ingestion skips it
 * @property {string} [line]    the formatted dispatch line every brain sees, built once here (C7.6e)
 * @property {any}    raw       the bridge's original `from` payload
 */

// Services — domain logic the loop orchestrates (wired at boot).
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

// The agent a routed target is gated as. A mesh (relay) target has `being: null`; the relay agent's name is on t.mesh.
const gateAs = (t, fallback) => t?.being ?? t?.mesh?.being ?? fallback;

/**
 * Build the spine. Nothing starts until start(). All deps are injected so the
 * pipe is exercisable end-to-end against fakes.
 *
 * @param {{ bridge: Bridge, brain: Brain, store?: Store, clock?: Clock, log?: Log,
 *           tickMs?: number, setInterval?: Function, clearInterval?: Function } & Services} deps
 */
export function createSpine({
  bridge, brain, store,
  // (being) => Bridge: the spine's own direct sends (steer-ack react, voice attach) use that being's connection;
  // absent or nullish ⇒ `bridge`.
  bridgeOf = null,
  // The mouth account (boot's makePeerMouth); null on a one-number node.
  peerMouth = null,
  // turns.mjs. boot passes the SAME instance the mesh service got, or a relayed and a local turn in one
  // conversation run at once. Absent ⇒ a private one.
  turns: injectedTurns = null,
  identity, router, gating, sender, transcript, heartbeats,
  timelines = null,  // capture(ev, { human }), the operator's timelines, fed at ingestion
  ingested = null,                     // observer (ev, { human }) => void of every ingested line; never touches routing
  commands,                            // operator slash commands
  mesh,                                // cross-node relay
  actions,                             // reply-actions: the limbs emitted in a reply
  advice,                              // mode: auto — /ask and the operator's answer
  ingestAsk = null,                    // { isAnswer(ev), answer(ev), ask(ev, [{ being, target }]), tick(now) } — open yes/no questions; tick expires them
  guard = null,                        // the per-channel loop-breaker (createStopGuard); null = unguarded
  stopSwitch = null,                   // kill switch: { present(): does EGPT_HOME/STOP exist, pull(why): warn in why.chatId, write the file, stop the service }
  stopPhrase = () => STOP_PHRASE,      // the kill phrase (config stop_phrase; unset → STOP_PHRASE, '' → off)
  isSelfChat = () => false,            // (ev) => is this the operator's self chat, the ONLY chat the kill phrase is honoured in. false = fail closed
  // (ev) => is this a relay channel (node-names.mjs isRelayChannelChat)? A relay channel is transit: not recorded
  // (no slug, transcript or stats) and no ordinary dispatch.
  isTransit = () => false,
  guardOverride = null,                // (surface, chatId) => { turns?, window? } | null — per-conversation guard override
  fromThisNode = () => false,          // (ev) => did this node's spine commit this text? The guard neither counts nor resets on our own echo
  logLine = (kind, vars) => logLineOf({}, kind, { node: '?', ...vars }),  // the text for a system_messages kind, or null when blanked
  logToGroup = null,                   // (text) => Promise — the log_to_group poster, for liveness reports
  backgroundWork = null,               // () => [{ being, chatId, description, since }] — warm sessions' live background tasks; the restart drain waits for them
  allBackground = null,                // same shape, whoever holds the process; what /standdown ends
  backgroundOutcome = null,            // ({ being, chatId, taskId }) => { status, message } | null — how a finished task ended; null = not known (◦)
  background = null,                   // background.mjs: pending voice notes and mirrored agents
  beeperUpdate = null,                 // its 6-hourly check rides the tick (tools/beeper-update.mjs)
  egptUpdate = null,                   // its 6-hourly check rides the tick (tools/egpt-update.mjs)
  lateTranscripts = null,              // late voice transcriptions; rides the tick
  sandboxPins = null,                  // releases pins whose conversations.yaml sandbox_pin is gone; rides the tick
  warmPool = null,                     // memory-pressure eviction rides the tick
  remindClosed = null,                 // (ev) => Promise — closed_chats' reminder
  say = null,                          // ({ chatId, text, what }) => Promise<boolean> — boot's sayOnce; the spine uses it for the loop guard's pause notice
  // (chatId, {chatName, network}) => Promise<string|null> — the conversation's transcript.md, the same function the
  // bridge uses for voice-note reuse. Null = no recent context.
  readTranscript = null,
  // (chatId, {chatName, network, being}) => Promise<string|null> — mode:accum's text when the chat has a SI+ side
  // group (accum.mjs: both transcripts in time order); null = use readTranscript.
  readAccum = null,
  // () => Promise — awaited at the top of every inbound (config re-scan + heartbeat reload) so this message sees
  // fresh config.
  refreshConfig = null,
  // Config change: see maybeApplyConfigChange + tick. null = off.
  applyConfig = null,                  // () => { changed } | { restart, autoRestart } | { error } — swaps in a changed config.yaml
  configBootHash = null,               // the hash of the config boot read
  readConfigHash = null,               // () => string|null — live config hash; null = absent or malformed (wait)
  requestRestart = null,               // () => void — the ingest /restart's own path
  roomRelay = null,                    // delivers a room message to each brain member and re-enters replies as non-human turns
  radioRelay = null,                   // (ev) => Promise — airs a human voice note on its room's radio station; never touches the message path
  synthesize = null,                   // (text, voice, log) => Promise<Buffer|null> — voice-reply TTS; null = text only
  voice = null,                        // the persona's voice name; null = text only
  notePosted = null,                   // ({ being, ev, text, id, via }) once a reply is delivered
  labelOf = (being) => String(being ?? ''),   // a being's display name (boot labelOf): a reply line's speaker, which the accum boundary reads
  timeZone = null,                     // default_time_zone, as the transcript uses it; null → UTC
  batches: injectedBatches = null,     // batches.mjs: one Send's files; boot passes the instance the app limb announces to
  readStore = null,                    // { load(), save(obj) }: what each accum turn last read, kept across restarts
  clock = { now: () => Date.now() },
  log = {},
  tickMs = 0,
  livenessEveryMs,                     // () => ms — live messages' pulse (liveness.every_ms); undefined → liveness.mjs default
  livenessBackgroundEveryMs,           // () => ms — an unchanged background status, posted again (liveness.background_every_ms)
  turnWork = null,                     // (item) => void — each turn's start and end as a Work item
  livenessBackgroundChangeMs,          // () => ms — a status change waits this long (liveness.background_change_ms)
  // Per-turn timeout (turn_timeout_ms); ≤0 = none. On expiry the turn fails visibly and its warm entry is evicted.
  turnTimeoutMs = 0,
  setInterval: setIntervalFn = globalThis.setInterval,
  clearInterval: clearIntervalFn = globalThis.clearInterval,
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  rng = Math.random,                   // auto mode's dwell and typing time
  probe = null,                        // lag probe: times the fast-phase steps and the tick
  intakeCap = () => INTAKE_LANES,      // () => how many chats' fast phases may run at once
} = {}) {
  for (const [name, dep] of Object.entries({ bridge, brain, identity, router, gating, sender, transcript, heartbeats })) {
    if (!dep) throw new Error(`createSpine: missing required dependency '${name}'`);
  }
  const note = (s) => { try { log.line?.(s); } catch {} };
  const timed = probe?.time ?? ((name, ev, fn) => fn());
  // Always asked with the chat: the being's mouth may not have this chat's room.
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onLog: note });
  const batches = injectedBatches ?? createBatches({ setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn });
  // Same bridge/bridgeOf pair as `outbound`: the steer-ack react must use the being's connection.
  const turns = injectedTurns ?? createTurns({ brain, bridge, bridgeOf, peerMouth, log });
  // Commands run one at a time across chats: a handler rewrites conversations.yaml / rooms.yaml without the lock.
  const inCommandOrder = makeSerialByKey();
  const ordered = (fn) => (...a) => inCommandOrder('commands', () => fn(...a));
  if (commands) commands = new Proxy(commands, { get: (t, k) => (k === 'run' && typeof t[k] === 'function' ? ordered(t[k].bind(t)) : Reflect.get(t, k)) });
  // Running turns and background work stay visibly alive in the chat (liveness.mjs).
  const liveness = createLiveness({ sender, allBackground, outcomeOf: backgroundOutcome, now: () => clock.now(), everyMs: livenessEveryMs, backgroundEveryMs: livenessBackgroundEveryMs, backgroundChangeMs: livenessBackgroundChangeMs, stopped: () => !!stopSwitch?.present(), timeZone, labelOf, note, ask: (o) => wakeOnBackground(o), report: logToGroup, format: logLine, onTurn: turnWork ?? undefined });

  // Loop guard: the per-channel breaker and STOP/RESUME, checked in handleFast. "Human" is decided by provenance
  // (isHumanTurn): a mesh envelope posted as the operator is non-human, so it counts instead of resetting.
  const guardChannel = (ev) => `${ev.surface}:${ev.chatId}`;
  // The envelope predicate (mesh.mjs owns the wire format).
  const isEnvelope = (ev) => !!mesh?.isEnvelope?.(ev);
  // A reaction's msgId is its target, not the sender's; no being's reaction reaches the spine, so each is a person's.
  const wasSentByUs = (e) => e.kind !== 'reaction' && !!bridge.wasSentByUs?.(e.chatId, e.msgId);
  const humanTurn = (ev) => isHumanTurn(ev, { isEnvelope, wasSentByUs });
  // What a person sees while a turn is coming (turn-signal.mjs).
  const { reactsOn, signalOf } = createTurnSignals({ turns, transcript, humanTurn, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn });
  // Three-way for the loop guard: 'human' resets, 'being' counts, 'echo' (our own output re-entering) does neither.
  const kindOf = (ev) => turnKind(ev, { isEnvelope, wasSentByUs, fromThisNode });
  // Lifecycle commands (/restart, /upgrade, /rewind) are the recovery path, exempt from the guard.
  const isLifecycle = (ev) => lifecycleExit(String(ev?.body ?? '').trim()) != null;
  // A meta engineer (access_level 'all') is beyond the loop guard. Unreadable level ⇒ guarded.
  async function isMetaEngineer(t, ev) {
    if (typeof brain.accessLevel !== 'function') return false;
    const agent = gateAs(t, null);
    try { return (await brain.accessLevel(agent, ev)) === 'all'; }
    catch (e) { note(`guard: access level of ${agent} unreadable — guarded as usual: ${e?.message ?? e}`); return false; }
  }
  // Counts a non-human turn and auto-STOPs the channel on rate or repetition; the tripping turn still runs, the next
  // one is blocked.
  async function guardCountNonHuman(ev, channel, crossBeingWake = false) {
    // No channel (an envelope), no count.
    if (channel == null) return;
    // Our own echo does not count, except a same-node cross-being wake (E→E+), or that loop never stops.
    if (kindOf(ev) === 'echo' && !crossBeingWake) return;
    const override = guardOverride ? await Promise.resolve(guardOverride(ev.surface, ev.chatId)).catch(() => null) : null;
    const action = guard.noteBeing(channel, override, { body: ev.body, author: ev.senderId ?? ev.senderName ?? '' });
    if (action === 'stop') {
      guard.stopChannel(channel);
      const why = guard.reasonOf(channel);
      note(`guard: ${channel} auto-STOP — ${why}`);
      // Say so in the chat, with the way out. It bypasses the outbound ceiling (it announces a flood) and waits at
      // most 3s, so the lane is not held by a slow send.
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

  // --- inbound lanes: bridge callbacks push; each chat's lane runs the FAST phase (identity → command/mesh → route →
  // gate → placeholder → dispatch) one message at a time, in order. At most intakeCap() lanes run at once, and a lane
  // that ran one message goes to the back of the line. The lane key needs no lookup: asking anything (brain.scopeOf)
  // before ingestion would create the conversation before it is seeded. The brain turn runs on the per-conversation
  // FIFO (turnBy), so lanes never wait for a model.
  const lanes = new Map();        // lane key -> entries in arrival order; [0] runs while the key is in `running`
  const ready = [];               // lane keys waiting for a slot
  const running = new Set();
  const waiting = new Set();      // entries not started yet (insertion = arrival order)
  const turnBy = turns.serial;                 // one turn at a time per conversation key
  const bumpTrain = turns.bump;                // convKey -> in-flight+queued turn count
  const dropTrain = turns.drop;
  const steerLiveTurn = turns.steerLiveTurn;

  // --- Per-conversation cycle: lines that arrive while a turn is in flight (ambient chatter and delivered replies).
  // A queued turn drains them and prompts with the whole cycle ending in its mention; an immediate turn discards
  // them. Kept in memory, not re-read from transcript.md, which would race the turn's own writes. ---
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

  // --- mode accum: what each being's last turn in each chat was given (marks, newest saved last), so a line written
  // while it ran is in the next one. Stored, or a restart would leave such a line above the reply for good. ---
  const readBy = new Map(Object.entries(readStore?.load?.() ?? {}));
  const keepRead = (key, marks) => {
    if (!marks && !readBy.has(key)) return;
    readBy.delete(key);
    if (marks?.length) readBy.set(key, marks);
    try { readStore?.save?.(Object.fromEntries(readBy)); } catch (e) { note(`accum: what was read was not saved — ${e?.message ?? e}`); }
  };
  // Lines that opened a turn not started yet: each is that turn's prompt, never another's context.
  const queuedBy = new Map();   // convKey -> lines
  const queuedOf = (key) => queuedBy.get(key) ?? [];
  const unqueue = (key, line) => { const a = queuedOf(key), i = a.indexOf(line); if (i >= 0) a.splice(i, 1); if (!a.length) queuedBy.delete(key); };

  // --- auto mode takes time to answer, like a person (auto chats only, outside the turn timeout): a random DWELL
  // before the turn, re-armed by each new message and capped from the first one, then one turn answering the whole
  // burst; and a typing delay before the send. Pending dwells are lost on restart. ---
  const DWELL_MIN_MS = 45_000;
  const DWELL_MAX_MS = 240_000;      // top of the common uniform window
  const DWELL_TAIL_MS = 480_000;     // ceiling of the occasional long tail
  const DWELL_TAIL_P = 0.15;         // how often the long tail is drawn
  const DWELL_CAP_MS = 600_000;      // cap on the total dwell from the first message
  function dwellDuration() {
    const base = DWELL_MIN_MS + rng() * (DWELL_MAX_MS - DWELL_MIN_MS);
    const tail = rng() < DWELL_TAIL_P ? rng() * (DWELL_TAIL_MS - DWELL_MAX_MS) : 0;
    return base + tail;
  }
  // About 50 wpm, jittered ±30%, between 2s and 90s.
  const TYPING_MS_PER_CHAR = 210;
  const TYPING_JITTER = 0.3;
  const TYPING_MIN_MS = 2_000;
  const TYPING_CAP_MS = 90_000;
  function typingDelay(text) {
    const base = String(text ?? '').length * TYPING_MS_PER_CHAR;
    const jitter = 1 + (rng() * 2 - 1) * TYPING_JITTER;
    return Math.min(TYPING_CAP_MS, Math.max(TYPING_MIN_MS, base * jitter));
  }
  async function sleepTyping(text) {
    const ms = typingDelay(text);
    if (!(ms > 0)) return;
    await new Promise((resolve) => { const t = setTimeoutFn(resolve, ms); t?.unref?.(); });
  }

  // Pending dwells by turnKey: the latest triggering ev and the first message's time (for the cap). The burst itself
  // is in the cycle. `marks`: each burst line's emoji train.
  const dwellBy = new Map();
  function armDwell(turnKey, { marks = [], ...ctx }) {
    const existing = dwellBy.get(turnKey);
    const firstAt = existing?.firstAt ?? clock.now();
    if (existing?.timer) clearTimeoutFn(existing.timer);
    const remaining = Math.max(0, DWELL_CAP_MS - (clock.now() - firstAt));
    const wait = Math.min(dwellDuration(), remaining);
    const timer = setTimeoutFn(() => { fireDwell(turnKey).catch((e) => note(`dwell ${turnKey}: ${e?.message ?? e}`)); }, wait);
    timer?.unref?.();
    dwellBy.set(turnKey, { ...ctx, marks: [...(existing?.marks ?? []), ...marks], timer, firstAt });
  }
  // A message mid-dwell re-arms the timer. `trigger` (the handle-stripped dispatch line) belongs to its ev, so it
  // is carried over.
  function extendDwell(turnKey) {
    const cur = dwellBy.get(turnKey);
    if (cur) armDwell(turnKey, { to: cur.to, ev: cur.ev, mention: cur.mention, pinned: cur.pinned, trigger: cur.trigger });
  }
  // The dwell expired: re-read the gate (a flip away from auto mid-dwell drops it) and, still auto, run one turn on
  // the FIFO over the drained burst.
  async function fireDwell(turnKey) {
    const entry = dwellBy.get(turnKey);
    if (!entry) return;
    dwellBy.delete(turnKey);
    const { to, ev, mention, pinned, trigger = null, marks = [] } = entry;
    let d;
    const drop = () => { for (const m of marks) m.off(); };
    try { d = await gating.decide(to, ev, mention, { reacts: reactsOn(to, ev) }); }
    catch (e) { drop(); note(`dwell ${turnKey}: re-decide failed — ${e?.message ?? e}`); return; }
    if (d.mode !== 'auto' || !d.mayReply) { drop(); note(`dwell ${turnKey}: mode ${d.mode} — dwell dropped (no auto reply)`); return; }
    const at = d.replyChatId ?? null;  // the chat's automatic SI+ group (see openAndRunReply)
    const replyTo = at ? null : (ev.msgId ?? null);  // quote in every mode, auto included
    const ahead = bumpTrain(turnKey);
    const signal = signalOf(to, ev, d, { marks });
    const out = signal.queued((style) => sender.open(at ?? ev.chatId, { being: to, replyTo, auto: true, origin: at ? null : ev.chatId, ...style }), ahead);
    // `trigger` is the prompt base only when the drained cycle is empty.
    turnBy(turnKey, () => runReplyTurn({ to, ev, d, out, replyTo, turnKey, queued: ahead > 0, burst: true, pinned, trigger, signal }));
  }

  // enqueue resolves when this message's turn (if any) completes, so a caller can await a message end to end.
  const intake = new Set();  // seam (idle): messages enqueued and not yet settled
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
    // a message that runs no turn settles now
    Promise.resolve(r?.turn).then((v) => entry.settle(r?.joined ? { joined: r.joined } : v), entry.settle);
    lane.shift();
    running.delete(key);
    if (lane.length) ready.push(key); else lanes.delete(key);
    drain();
  }
  // Messages whose fast phase has not started, and the oldest one's wait.
  function stats() {
    const oldest = waiting.values().next().value;
    return { queueDepth: waiting.size, oldestMs: oldest ? clock.now() - oldest.at : 0 };
  }

  // For direct callers (tests, the mesh seam).
  async function handleInbound(msg) {
    const r = await handleFast(msg);
    if (r?.turn) await r.turn;
  }

  // --- the restart drain: /restart and /upgrade wait for turns in progress. The spine keeps serving meanwhile (a
  //     message held back would return as backlog, which is never dispatched). It ends at the first 1s poll with
  //     nothing in flight; with nothing in flight at the start, `done` runs synchronously.
  //
  //     In flight = turns.busy() (the instance shared with the mesh, so relayed turns and fired dwells count). Not
  //     seen: a heartbeat `agent:` turn, a room-relay brain capture, a message still in its fast phase. No cap: the
  //     logging group is told every RESTART_DRAIN_NOTICE_MS, and /restart force skips the wait. Only exits 42/43
  //     come here: /rewind (the way back from bad code) and STOP never wait.
  const RESTART_DRAIN_NOTICE_MS = 30 * 60_000;
  const RESTART_DRAIN_POLL_MS = 1_000;
  const RESTART_DRAIN_LOG_MS = 30_000;
  const RESTART_DRAIN_BG_SETTLE_MS = 10_000;  // quiet after background work ends: its wake turn takes a few seconds to start
  let restartDrain = null;   // { since, lastLog, timer, done, onWait, background, purpose, noticeAt, bgSeenAt } while an /upgrade or /restart waits
  function inFlightTurns(lines = false) {
    const busy = turns.busy();
    if (lines && !busy.length && intake.size) busy.push(['a line just taken', intake.size]);
    return { busy, n: busy.reduce((sum, [, c]) => sum + c, 0), list: busy.map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(', ') };
  }
  // Background work: a restart kills the warm `claude`s this spine holds, with their background agents, so the drain
  // waits for them too (`background: false`: not). `force` waits for nothing.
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
  // What the drain publishes (boot writes state/draining.json for setup/upgrade.ps1), at the start and every 30 s.
  function publishDrain(d, t, bg) {
    const background = bg.map((b) => ({ being: b.being, chatId: b.chatId, description: b.description, since: new Date(b.since).toISOString(), running: b.running, duringDrain: b.duringDrain }));
    const rec = { since: new Date(d.since).toISOString(), busy: t.busy.map(([k]) => k), turns: t.n, background };
    Promise.resolve().then(() => d.onWait?.(rec)).catch((e) => note(`drain: could not publish the drain state — ${e?.message ?? e}`));
  }
  // `purpose` names what waits in the logs: /update beeper drains the same way without exiting.
  function drainForRestart(done, { onWait = null, force = false, background = true, purpose = 'restarting', lines = false } = {}) {
    if (restartDrain) {
      if (!force) { note('drain: already waiting for turns in flight — no second drain'); return 'the drain already under way'; }
      const d = restartDrain;  // force reaches the drain already waiting
      skipInFlight(d.since, d.background);
      endRestartDrain(`drain: force — ${d.purpose} after ${Math.round((clock.now() - d.since) / 1000)}s`);
      return '';
    }
    const since = clock.now();
    if (force) { skipInFlight(since, background); done(); return ''; }
    const t = inFlightTurns(lines);
    const bg = background ? liveBackground(since) : [];
    if (!t.n && !bg.length) { done(); return ''; }
    // NOT unref'd: this timer keeps the process alive to exit with 42/43.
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

  // /standdown: background work ends with this node's daemon; each chat whose work ends is told once.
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

  // --- the single ingestion path: handleFast classifies the message, records the inbound line ONCE, then runs what
  //     the classification decided. Nothing downstream appends an inbound line (a turn appends its reply), so no
  //     early return can lose one, and the record is in arrival order. 'off' is not recorded (classify returns null).
  //     Returns `{ turn }`, wrapped so the lane does not await it, or undefined when no turn runs. ---
  async function handleFast(msg, built = null) {
    // Not awaited: neither the ack nor the turn waits on the config folder walk; a turn awaits its own
    // conversation's config (brainpool readyConfig).
    timed('config', null, () => maybeApplyConfigChange({ mayRestart: false }));
    Promise.resolve(timed('refresh', null, () => refreshConfig?.())).catch((e) => note(`config refresh failed — ${e?.message ?? e}`));
    const ev = built ?? identity.build(msg);  // built at arrival, to find the message's lane
    // A team topic is a view: a chat that is a member of a chatbox's room goes into that room ONLY, before anything
    // records or routes it as its own conversation. Only a person's line goes in.
    const views = roomRelay?.viewOf && !ev.absent ? await timed('view', ev, () => roomRelay.viewOf(ev)) : [];
    if (views.length) {
      if (ev.recorded || ev.fromNode != null || ev.isReaction || kindOf(ev) === 'echo') { note(`view: ${guardChannel(ev)} — ${ev.isReaction ? 'a reaction' : 'a node\'s own line'} in a team topic; not tunnelled, prompts nobody`); return; }
      return { turn: roomRelay.view(ev, views, { reenter: handleInbound }) };
    }
    // Link a side group (from its opener's canary) or fork a Telegram topic before the message is routed.
    if (!ev.absent) await timed('link', ev, async () => { await commands?.linkSideGroup?.(ev); await commands?.forkTopic?.(ev); });
    // The guard channel is the conversation. An envelope has NONE: it is never a human turn, so a relay channel's
    // count would only climb to a permanent stop. Ask about the MESSAGE, not the chat (isTransit cannot recognise a
    // wire whose name is not learned yet). A human line in a relay channel keeps its channel, so resume works there.
    // The relayed turn is guarded in its origin conversation.
    const channel = (guard && !isEnvelope(ev)) ? guardChannel(ev) : null;
    const act = await timed('classify', ev, () => classify(ev, channel));
    const outcome = ev.voiceLine === 'outcome';
    if (!act) { if (outcome) releaseVoice(ev); return; }   // 'off' — not received (C4): not recorded, not processed
    // Not recorded: relay-channel traffic (beeper is its log) and any envelope in ANY chat (mesh may post them into
    // the self chat, and a recorded frame is read back as recent context). Both tests are needed: the name test
    // catches human lines and placeholders on a wire. Routing is unaffected. A limb's stand-in echo (ev.recorded) is
    // already on the record.
    if (!isTransit(ev) && !isEnvelope(ev) && !ev.recorded) await timed('transcript', ev, () => transcript.log(ev));   // THE INGESTION POINT, the only one
    if (!isTransit(ev) && !isEnvelope(ev) && !ev.recorded && !ev.backlog && ev.kind !== 'reaction' && ev.kind !== 'edit') batches.add(ev);
    // The operator's timelines take the same lines; fire and forget.
    if (timelines && !isTransit(ev) && !isEnvelope(ev) && !ev.recorded) {
      try { Promise.resolve(timelines.capture(ev, { human: humanTurn(ev) })).catch((e) => note(`timelines: ${e?.message ?? e}`)); }
      catch (e) { note(`timelines: ${e?.message ?? e}`); }
    }
    if (ingested && !isTransit(ev) && !isEnvelope(ev) && !ev.recorded) {
      try { Promise.resolve(ingested(ev, { human: humanTurn(ev) })).catch((e) => note(`ingested: ${e?.message ?? e}`)); }
      catch (e) { note(`ingested: ${e?.message ?? e}`); }
    }
    background?.noteVoice(ev);
    lateTranscripts?.noteVoice?.(ev);
    // A human voice note in a room joined to a radio airs on the station (createRadioNoteRelay gates the rest).
    // Never awaited, never affects dispatch.
    if (radioRelay && ev.isVoice && !ev.absent && humanTurn(ev)) {
      radioRelay(ev).catch((e) => note(`radio relay ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`));
    }
    if (!outcome) return timed('act', ev, act);
    try { return await timed('act', ev, act); } finally { releaseVoice(ev); }
  }

  // Who takes the line (the router's targets) and what each target's gate says. Reads only.
  async function routeOf(ev) {
    const routed = await router.resolve(ev);
    const targets = Array.isArray(routed?.targets) ? routed.targets
      : [typeof routed === 'string' ? { being: routed } : { being: routed?.being, mesh: routed?.mesh ?? null, mention: routed?.mention }];
    return { targets, receives: routed?.receives, refused: routed?.refused ?? [] };
  }
  async function gateOf(target, ev) {
    const to = gateAs(target, null);
    const mention = target.mention ?? ev.mention;
    return { target, meshTarget: target.mesh ?? null, to, mention, d: await gating.decide(to, ev, mention, { denied: !!target.denied, bot: !humanTurn(ev), reacts: target.mesh ? null : reactsOn(to, ev) }) };
  }
  // A voice note is answered only once transcribed. A being that would answer it whatever it says marks it at
  // arrival; the transcribed line's turn shares that mark, and this hold is let go once it has been dispatched.
  const voiceMarks = new Map();   // `${chatId} ${msgId}` -> the marks held for that note
  async function markVoice(ev, gated) {   // gated: the arrival's read-only gates
    const can = (g) => !g.meshTarget && g.d.emoji && reaches(ev)(g);
    // Gated again as a live line, which knows of a side group: only for the ones that may take a mark.
    const gates = await Promise.all(gated.filter(can).map((g) => gateOf(g.target, ev)));
    const marks = gates.filter(can).flatMap((g) => signalOf(g.to, ev, g.d).arrived());
    if (marks.length) voiceMarks.set(`${ev.chatId} ${ev.msgId}`, marks);
  }
  function releaseVoice(ev) {
    const k = `${ev.chatId} ${ev.msgId}`;
    for (const m of voiceMarks.get(k) ?? []) m.off();
    voiceMarks.delete(k);
  }
  // Would this gate let its being run on the line? (the operator's own line in an auto chat runs none)
  const reaches = (ev) => ({ d }) => d.mayReply && !(d.mode === 'auto' && ev.isSender);
  // The targets whose gate receives the line, and whether the line is received at all ('off' for all → not recorded).
  async function gatesOf(targets, ev, receives) {
    const gated = (await Promise.all(targets.map((t) => gateOf(t, ev)))).filter((g) => g.d.receives);
    return { gated, received: receives === true || gated.length > 0 };
  }

  // Would this message have reached a being, had it been live? For the wake notice: classify's decision without
  // dispatching; the guard is not consulted.
  async function wouldReachABeing(ev) {
    // A command, this node's or another's, reaches no being.
    const cmd = commands?.commandOf?.(ev, await router.agentsIn?.(ev)) ?? ev;
    if (cmd.commandElsewhere || await commands?.isCommand?.(cmd) || isEnvelope(ev) || isTransit(ev) || advice?.isAnswer?.(ev)) return false;
    const { gated } = await gatesOf((await routeOf(ev)).targets, ev);
    return gated.some(reaches(ev));
  }

  // The kill switch, pulled from a chat.
  async function pullStop(ev, reason) {
    note(`STOP from ${ev.senderName ?? ev.senderId ?? '?'} @ ${guardChannel(ev)} — writing the STOP file and stopping the service`);
    // Awaited, so the turn stays open until the node has left.
    await stopSwitch.pull({
      reason,
      who: `${ev.senderName ?? 'unknown'} <${ev.senderId ?? '?'}>`,
      where: `${ev.surface} / ${ev.chatName ?? '?'} (${ev.chatId})`,
      // surface/chatId: where boot posts the warning.
      surface: ev.surface, chatId: ev.chatId,
    });
  }

  // Classifies the message. Writes nothing to the transcript; returns the action to run once it is recorded, or null
  // when it is not received ('off').
  async function classify(ev, channel) {
    // No owner present: recorded, nothing else. The first branch, so no later one can answer it.
    if (ev.absent) {
      const route = await routeOf(ev);
      if (!(await gatesOf(route.targets, { ...ev, backlog: true }, route.receives)).received) return null;
      return () => { note(`absent: ${guardChannel(ev)} — no owner is here; recorded, nothing else`); };
    }
    // A voice note's arrival is only a record (its transcription follows as the real message); an 'off' gate records
    // neither. The gate is read as backlog, which creates nothing.
    if (ev.voiceLine === 'arrival') {
      const route = ev.backlog ? null : await routeOf(ev);
      const gates = route && await gatesOf(route.targets, { ...ev, backlog: true }, route.receives);
      if (gates && !gates.received) return null;
      return async () => {
        note(`voice: ${guardChannel(ev)} #${ev.msgId ?? '?'} arrived — recorded, being transcribed`);
        if (gates) await markVoice(ev, gates.gated);
      };
    }

    // Backlog (older than bridge start): recorded, never dispatched; counted for the wake notice.
    if (ev.backlog) return () => noteWakeBacklog(ev);

    // Safe words come first of all dispatch branches: they are the operator's recovery path and must never be
    // swallowed by a command handler.
    // The kill phrase works in any chat, for an authorized human turn, never on the shell console.
    if (stopSwitch && isStopPhrase(ev.body, stopPhrase())) {
      if (ev.authorized && humanTurn(ev) && ev.surface !== SHELL_SURFACE) return () => pullStop(ev, `stop phrase "${String(ev.body ?? '').trim()}"`);
      note(`stop phrase from ${ev.senderName ?? ev.senderId ?? '?'} @ ${guardChannel(ev)} — not an allowed user's human turn, ignored`);
    }
    if (ev.authorized) {
      const word = parseStopWord(ev.body);
      // The `stop` safe word kills the SERVICE (writes EGPT_HOME/STOP; only deleting it recovers). It needs a human
      // (on a shared account our own output is "authorized" too) AND the self chat; anywhere else it is ordinary text.
      if (stopSwitch && word === 'stop' && humanTurn(ev) && isSelfChat(ev)) {
        return () => pullStop(ev, `chat safe word "${String(ev.body ?? '').trim()}"`);
      }
      // RESUME / RESUME ALL clear a channel the loop counter stopped.
      if (guard && (word === 'resume' || word === 'resume_all')) return () => { guard.applyControl(word, channel); note(`guard: '${word}' @ ${channel}`); };
    }

    // The yes/no to an open question: consumed here, routed to no being.
    if (humanTurn(ev) && await ingestAsk?.isAnswer?.(ev)) return () => ingestAsk.answer(ev);

    // Operator slash commands run here and never reach the brain; before gating, so /restart works in a muted chat.
    // `/<handle> <command>` names its being: another node's handle prompts nobody here. The record keeps the words
    // as said (ev, not cmd).
    const cmd = commands?.commandOf?.(ev, await router.agentsIn?.(ev)) ?? ev;
    if (cmd.commandElsewhere) return () => { note(`command: ${guardChannel(ev)} '/${cmd.commandElsewhere} …' names no being on this node — recorded, prompts nobody`); };
    if (await commands?.isCommand?.(cmd)) {
      if (cmd.alias) note(`alias: ${guardChannel(ev)} '${cmd.alias}' → ${cmd.body}`);
      // Lifecycle commands are never blocked or counted: the way back out of a broken node.
      if (isLifecycle(cmd)) return async () => { await commands.run(cmd); };
      // Every other command is guarded like a turn, or a command loop is unbounded. A human's command still runs in
      // a stopped channel (it does not lift the stop). A signed line running a command counts as a cross-being wake.
      if (guard) {
        if (guard.blocked(channel) && !humanTurn(ev)) return () => { note(`guard: ${channel} stopped — command suppressed`); };
        if (humanTurn(ev)) guard.noteHuman(channel);
        else await guardCountNonHuman(ev, channel, ev.fromNode != null);
      }
      return () => commands.run(cmd);  // a command's own turn (/super) comes back as { turn }
    }

    // Mesh envelope (provenance tail): relay traffic, handled and done. Before gating, since it is addressed. Never
    // recorded. It counts toward the loop cap, and a stopped channel suppresses it.
    if (mesh?.isEnvelope?.(ev)) {
      // Our own envelope echoing back is skipped: mesh.handle has no self-guard.
      if (kindOf(ev) === 'echo') return null;
      if (guard) {
        if (guard.blocked(channel)) return () => { note(`guard: ${channel} stopped — mesh turn suppressed`); };
        await guardCountNonHuman(ev, channel);
      }
      return async () => { await mesh.handle(ev); };
    }

    // Transit is not a conversation: whatever is left on a relay channel after the envelope branch addresses no being
    // here. This must stay below that branch, or mesh routing dies.
    if (isTransit(ev)) return null;

    // Advice answer (mode: auto): a quote-reply to an /ask in the advice channel goes to the origin conversation.
    if (advice?.isAnswer?.(ev)) return async () => { await advice.routeAnswer(ev); };

    // Every addressed being with the mention its gate should see, then every being on/auto here.
    let { targets, receives, refused } = await routeOf(ev);

    // A being's line naming a being that allowed_users turned away is asked about (one question per being), only for
    // what would have run. Only our own authored output; a person not on the list stays ignored.
    const asking = (act) => !(refused.length && ingestAsk?.ask) ? act : async () => {
      const work = Promise.resolve().then(async () => {
        if (guard?.blocked(channel)) return;
        const asked = (await gatesOf(refused, ev, receives)).gated.filter(reaches(ev));
        if (asked.length) await ingestAsk.ask(ev, asked.map((g) => ({ being: g.to, target: g.target })));
      }).catch((e) => note(`ask: ${guardChannel(ev)} — ${e?.message ?? e}`));
      askWork.add(work); work.then(() => askWork.delete(work));
      return act();
    };

    // A signed line (our own output, or any node's) wakes ONLY a being it explicitly addresses, never one taken by
    // its mode. Our own frame never wakes its author; authorless, only a being addressed at the start. A wake counts
    // toward the loop guard.
    let crossBeingWake = false;
    const echo = kindOf(ev) === 'echo';
    if (echo || ev.fromNode != null) {
      const author = echo && fromThisNode(ev) && ev.fromBeing ? String(ev.fromBeing).toLowerCase() : null;
      // A streaming partial addresses nobody: only the settled text wakes or asks.
      const live = isLiveStreamFrame(ev.body);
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

    // Meta engineers are beyond the guard: a stopped channel runs only its meta engineers, and a non-human turn whose
    // targets are all meta engineers is not counted. Two of them trading turns have no automatic brake (accepted).
    let beyondGuard = false;
    if (guard && (guard.blocked(channel) || !humanTurn(ev))) {
      const meta = await Promise.all(targets.map((t) => isMetaEngineer(t, ev)));
      if (guard.blocked(channel) && meta.some(Boolean)) {
        if (!meta.every(Boolean)) note(`guard: ${channel} stopped — prompt suppressed except for its meta engineer(s)`);
        targets = targets.filter((_, i) => meta[i]);
      }
      beyondGuard = guard.blocked(channel) ? meta.some(Boolean) : meta.every(Boolean);
    }

    // Each target's own gate (a relay target is gated as its agent).
    const { gated, received } = await gatesOf(targets, ev, receives);

    // 'off' for every being here → not received. A human naming a being in a closed chat gets the reminder.
    if (!received) {
      if (remindClosed && humanTurn(ev) && targets.some((t) => !t.fallthrough)) {
        Promise.resolve().then(() => remindClosed(ev)).catch((e) => note(`closed: ${guardChannel(ev)} — reminder failed: ${e?.message ?? e}`));
      }
      return null;
    }

    // Every received message resets (human) or counts (non-human) exactly once; a stopped channel records, never prompts.
    if (guard) {
      if (guard.blocked(channel) && !beyondGuard) return () => { note(`guard: ${channel} stopped — prompt suppressed`); };
      if (humanTurn(ev)) guard.noteHuman(channel);
      else if (!beyondGuard) await guardCountNonHuman(ev, channel, crossBeingWake);
    }

    return asking(() => dispatchChat({ ev, gated, channel }));
  }

  // Ordinary chat, already recorded: every gated target takes dispatchTarget concurrently, beside the room relay.
  async function dispatchChat({ ev, gated, channel }) {
    // Room brain-member fan-out, concurrent with the targets' turns. Replies re-enter handleFast as non-human turns
    // (counted there, not here); an invited group's messages use the same `reenter`. A stopped channel halts it.
    const relayTurn = (roomRelay && !(guard && guard.blocked(channel)))
      ? roomRelay.fanOut(ev, { blocked: () => !!(guard && guard.blocked(channel)), reenter: handleInbound })
      : null;
    // The other targets each run on their own queue; one failing does not break the rest.
    const [first, ...rest] = gated;
    const extrasTurn = rest.length ? Promise.all(rest.map(async (g) => {
      try { await (await dispatchTarget(ev, g))?.turn; } catch (e) { note(`fan-out ${g.to}/${ev.chatId}: ${e?.message ?? e}`); }
    })).then(() => {}) : null;
    // What this message resolves on: the reply turn and any side work.
    const sideTurn = (relayTurn && extrasTurn) ? Promise.all([relayTurn, extrasTurn]).then(() => {}) : (relayTurn ?? extrasTurn);
    const done = first ? await dispatchTarget(ev, first) : undefined, turn = done?.turn;
    if (!sideTurn) return turn === undefined && !done?.joined ? undefined : { turn, joined: done?.joined };
    return { turn: turn ? Promise.all([turn, sideTurn]).then(() => {}) : sideTurn, joined: done?.joined };
  }

  // A being's line approved for one refused being (boot answerIngest): already recorded and routed, so only its gate,
  // the loop guard (counted as a cross-being wake) and dispatchTarget run.
  async function dispatchApproved({ ev, target }) {
    const channel = guard ? guardChannel(ev) : null;
    if (guard) {
      if (guard.blocked(channel)) { note(`guard: ${channel} stopped — approved line suppressed`); return null; }
      await guardCountNonHuman(ev, channel, true);
    }
    const [g] = (await gatesOf([target], ev, true)).gated;
    return g ? dispatchTarget(ev, g) : null;
  }

  // One target's path. Returns `{ turn }` when a turn was opened, wrapped so awaiting this never awaits the turn.
  async function dispatchTarget(ev, { d, to, mention, meshTarget, target }) {
    // keyOf: the turn FIFO and cycle key, plus `pinned`.
    const { key: turnKey, pinned } = await turns.keyOf(to, ev);

    // The addressing handle comes off HERE, once, for every way out (cycle, mesh forward, steer, reply). null =
    // nothing taken off, so the line stays as it is. The record keeps the raw text.
    const trigger = triggerFor(ev, target);
    const cycleLine = trigger ?? (ev.line ?? ev.body);

    // mode:auto replies to others AS the operator, so the operator's own messages never prompt: they join the cycle.
    if (d.mode === 'auto' && ev.isSender) { pushCycle(turnKey, cycleLine); extendDwell(turnKey); return; }

    // Not allowed to reply: recorded only, and added to the cycle so a queued mention sees it.
    if (!d.mayReply) { pushCycle(turnKey, cycleLine); return; }

    // An @being.node target lives on another node: forward the line. The same allow_new_input rule decides first:
    // admitted ⇒ quiet (no placeholder or timer), betting the responder weaves it in; if it queues, its reply posts
    // fresh.
    if (meshTarget && mesh && d.mayReply) {
      const relayBeing = gateAs(target, to);  // the relay agent whose mode governs this forward
      const quiet = await turns.steerRelayedTurn({ to: relayBeing, ev, live: mesh.relayInFlight?.(ev, relayBeing) ?? null });
      // The handle comes off at the origin: the responder runs no router on a relayed body, and only this node knows
      // the token. An open channel keeps it (see meshBody).
      const body = meshBody(ev, target);
      await mesh.forward(body == null ? ev : { ...ev, body }, meshTarget, { quiet });
      return;
    }

    // Auto dwell: accumulate into the cycle and arm/extend the delay; one turn answers the burst (fireDwell).
    if (d.mayReply && d.mode === 'auto') {
      pushCycle(turnKey, cycleLine);
      armDwell(turnKey, { to, ev, mention, pinned, trigger, marks: signalOf(to, ev, d).arrived() });
      return;
    }

    if (d.mayReply) {
      // One Send, one turn: a line of a batch this being's turn already waits on is in that turn's prompt.
      const batch = ev.batch ?? null;
      if (batch?.held.has(turnKey)) return;
      batch?.held.add(turnKey);
      // Steer BEFORE openAndRunReply posts a placeholder: a steered message gets no reply of its own, so its
      // placeholder would be orphaned. It does not join the cycle, being already in the live prompt.
      // With no trigger pass `ev` itself: { line: null } would drop the dispatch head and keep the handle.
      const own = trigger == null ? ev : { ...ev, line: trigger };
      const missed = batch ? null : await withMissed(to, ev, d, turnKey, own.line ?? own.body);
      if (!batch && await steerLiveTurn({ to, ev: missed ? { ...own, line: missed.line } : own, turnKey, ...signalOf(to, ev, d).steering })) {
        missed?.taken();
        return { joined: turns.whenLiveEnds(turnKey) };  // `joined` (the settled value) ends with the live turn it joined
      }
      // Open this message's own placeholder on arrival; behind a turn in flight it opens queued.
      return { turn: openAndRunReply({ to, ev, d, turnKey, pinned, trigger, batch }) };
    }
  }

  // Races the turn against turnTimeoutMs (0 = off); on expiry evicts the wedged warm entry, so the queue drains.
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

  // The dispatch line (or body) with its addressing handle (target.address, from the router) off, so `e e` reaches the
  // model as `e`. null = nothing to take off. The head of the line is spliced, not re-formatted; a line that does not
  // end with the body (a reaction or edit) is left alone. The transcript keeps the raw text.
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

  // --- the one forward whose body is also its routing: a relay agent with no `to:` is an OPEN CHANNEL, resolved from
  // the handle in the text, so the handle stays on for that hop and the responder takes it off. With mixed `paths:`
  // the open one wins: an addressed path with the handle on is degraded, an open one without it is undeliverable.
  const openChannel = (m) => (Array.isArray(m?.paths)
    ? m.paths.some((p) => !String(p?.to ?? '').trim())
    : !String(m?.to ?? '').trim());
  // The body a mesh forward puts on the wire; null = leave the event as it is.
  function meshBody(ev, target) {
    return openChannel(target?.mesh) ? null : addressedBody(ev, target);
  }

  // Where a turn's later outputs (voice, limbs) go: where its reply went. null = the side group could not be made.
  const replyChatOf = async (d, ev) => (typeof d.replyChatId === 'function' ? (await d.replyChatId()) || null : (d.replyChatId ?? ev.chatId));

  // Opens this mention's placeholder (always quoting the triggering message, every mode) and queues its turn.
  // Returns the turn's completion promise.
  function openAndRunReply({ to, ev, d, turnKey, pinned = false, trigger = null, answer = null, answers = [], batch = null }) {
    // d.replyChatId: the chat's side group (a function when made only once there is something to post): the reply
    // goes there, unquoted, never back to ev's chat.
    const at = d.replyChatId ?? null;
    const replyTo = at ? null : (ev.msgId ?? null);
    const ahead = bumpTrain(turnKey);
    // replyIn null: replyTo is this chat's own id.
    const signal = signalOf(to, ev, d);
    const out = signal.queued((style) => sender.open(at ?? ev.chatId, { being: to, replyTo, replyIn: null, replyKey: { msgKey: ev.msgHash, timestamp: ev.msgTs }, auto: d.mode === 'auto', origin: at ? null : ev.chatId, answers, ...style }), ahead);
    queuedBy.set(turnKey, [...queuedOf(turnKey), ev.line ?? ev.body]);
    return turnBy(turnKey, () => runReplyTurn({ to, ev, d, out, replyTo, turnKey, queued: ahead > 0, pinned, trigger, answer, signal, batch }));
  }

  // A background task the being started finished with no turn in flight (boot: warm onBackgroundDone). Gated like
  // any turn (STOP, loop guard, gate) and queued. false = not woken; else the turn, true when it answered.
  // `line`: liveness asking whether the work is still needed. `reply`: an answer that never reached the chat
  // (a restart, or the CLI's own turn on a finished task). `lost`/`why`: a turn whose process ended unanswered.
  // `steered`: lines handed to a live turn that never took them; each is answered exactly once.
  async function wakeOnBackground({ being, surface, chatId, summaries = [], reply = null, lost = null, why = null, line = null, steered = [] }) {
    const own = summaries.length || steered.length;     // the CLI's own turn answered it (or should have)
    const restarted = reply != null && !own;
    const aSteer = 'a message sent while you were answering';
    const what = steered.length && !summaries.length ? aSteer : restarted ? 'a reply written across a restart' : lost != null ? 'a turn cut off across a restart' : summaries.length ? summaries.join('; ') : 'a background task';
    // A polite silence from the CLI itself: nothing to send, no turn spent.
    if (own && reply != null && isDeliberateSilence(reply)) { note(`wake ${being}/${chatId}: ${what} — its own turn answered it with silence — not woken`); return true; }
    // The CLI's own answer is delivered as it is (`answer`); the re-prompt is the fallback.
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
    // The notice is egpt's line, in the transcript's own shape.
    const at = await identity.spineEvent(surface, chatId);
    const said = (body) => ({ body, line: replyLine({ being: 'egpt', body, now: new Date(clock.now()), timeZone, chatName: at.chatName, node: at.node, surface: at.surface }) });
    const ev = { ...at, ...said(line), cause: 'background' };  // cause: agent stats' system bucket
    const where = `${being}/${chatId}`;
    if (stopSwitch?.present()) { note(`wake ${where}: STOP file present — not woken`); return false; }
    const channel = guard ? guardChannel(ev) : null;
    if (guard?.blocked(channel)) { note(`guard: ${channel} stopped — background wake suppressed`); return false; }
    const d = await gating.decide(being, ev, WAKE_MENTION, { reacts: reactsOn(being, ev) });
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
  // Gated as a reply to the being, so mute/off/paused still hold.
  const WAKE_MENTION = { replyToBot: true };

  // A command's turn (/<handle> super): the being answers the command's line through the reply path.
  // `trigger`: prompt with this instead (/side). `side`: reply in the chat's side group.
  async function commandTurn({ being, ev, trigger = null, side = false }) {
    const d = await gating.decide(being, ev, COMMAND_MENTION, { bot: !humanTurn(ev), reacts: reactsOn(being, ev), side });
    if (!d.mayReply) { note(`command ${being}/${ev.chatId}: mode ${d.mode} — no turn`); return null; }
    const { key: turnKey, pinned } = await turns.keyOf(being, ev);
    return { turn: openAndRunReply({ to: being, ev, d, turnKey, pinned, trigger }) };
  }
  const COMMAND_MENTION = { atEStart: true, atEAnywhere: true };

  // A chat and its SI+ side group are one conversation: accum reads both transcripts.
  async function accumText(to, ev, labels, text) {
    if (!readAccum) return text;
    try { return (await readAccum(ev.chatId, { chatName: ev.chatName, network: ev.surface, being: labels })) ?? text; }
    catch (e) { note(`accum ${to}/${ev.chatId}: ${e?.message ?? e}`); return text; }  // unreadable: this chat's own
  }

  // A line steered in mode accum brings what was recorded since the live turn read its prompt:
  // { line, taken() — call once handed over }, or null.
  async function withMissed(to, ev, d, turnKey, line) {
    const live = turns.liveOf?.(turnKey);
    if (d.mode !== 'accum' || !live?.read || live.chatId !== (ev.chatId ?? null)) return null;
    const raw = ev.line ?? ev.body;
    let got, seen;
    try {
      const labels = [labelOf(to), to];
      const text = await readTranscript(ev.chatId, { chatName: ev.chatName, network: ev.surface });
      seen = await accumText(to, ev, labels, text);
      got = contextNotGiven(seen, live.read, { being: labels, exclude: raw, ownNode: (fromNode) => fromThisNode({ fromNode }) });
    } catch (e) { note(`prompt-context ${to}/${ev.chatId}: ${e?.message ?? e}`); return null; }
    const taken = () => { live.read = seen; };
    return { line: promptWithRecentContext(line, got), taken };
  }

  // The reply turn's body. Once the placeholder is open, EVERY exit resolves it visibly: the reply, the no-reply
  // marker or a failure. The reply is recorded before delivery, so a delivery fault cannot lose it.
  // `burst`: the dwell fired; prompt with the drained cycle. `answer`: the reply is already written, no model call.
  // `signal`: the turn's signs (turn-signal.mjs).
  async function runReplyTurn({ to, ev, d, out, replyTo = null, turnKey, queued, burst = false, pinned = false, trigger = null, answer = null, signal, batch = null }) {
    let live = null, answered = false;
    try {
      // The other files of this Send. Before the turn goes live, so nothing is steered into one still waiting.
      if (batch) await batch.ready;
      const files = batch ? batch.lines : [];
      const own = ev.line ?? ev.body;
      const sent = files.map((l) => l.line ?? l.body);
      unqueue(turnKey, own);
      const readKey = `${to} ${ev.chatId}`;
      if (d.mode !== 'accum') keepRead(readKey, null);
      // Claim the live slot (sender and chat, for steering). Here, not at arrival: a queued turn must not take it
      // from the one streaming.
      const claim = { senderId: ev.senderId ?? null, chatId: ev.chatId ?? null, out };
      turns.setLive(turnKey, claim);
      signal.started(queued);
      live = liveness.turnStarted({ out, being: to, ev, chat: d.replyChatId ?? ev.chatId, auto: d.mode === 'auto' });
      // Drain the accumulated cycle, which also moves the next turn's baseline.
      const pending = drainCycle(turnKey);
      // A queued turn prompts with the cycle, an immediate one discards it, except mode:auto (the operator's own
      // lines accumulate without a turn). burst: ev's line is already in `pending`.
      // mode accum: everything recorded since this being's last turn, read from transcript.md; it replaces the
      // cycle prepend (the cycle is a subset of it).
      // A quoted message arrives as an id only, so its text is looked up in the same transcript (accum's window may
      // not reach it).
      let recent = null, quoted = null;
      if (readTranscript && (d.mode === 'accum' || ev.replyToId != null)) {
        try {
          const text = await readTranscript(ev.chatId, { chatName: ev.chatName, network: ev.surface });
          // Both labels: transcript.md holds lines under the being's name and under its key.
          const labels = [labelOf(to), to];
          const said = d.mode === 'accum' ? await accumText(to, ev, labels, text) : text;
          if (said && d.mode === 'accum') {
            claim.read = said;   // what a steered line need not bring (withMissed)
            const reads = [...readBy].reverse().filter(([k]) => k.startsWith(`${to} `)).map(([, marks]) => marks);
            const got = contextSinceLastTurn(said, { being: labels, maxChars: RECENT_CONTEXT_MAX_CHARS, exclude: [own, ...sent, ...queuedOf(turnKey)], reads });
            if (got.blocks.length) recent = got;
          }
          if (text && ev.replyToId != null) {
            const body = bodyForMessageId(text, [ev.replyToDisplayId, ev.replyToId]);
            if (body) quoted = { id: ev.replyToDisplayId ?? ev.replyToId, body };
          }
        } catch (e) { note(`prompt-context ${to}/${ev.chatId}: ${e?.message ?? e}`); }
      }
      // A PINNED being never prepends: one key covers every chat it is addressed in, so the cycle is other chats'
      // lines. The test is the pin, not a shared key: a group joined to a room keeps accumulating.
      // accum read the record itself: nothing of the cycle is missing from it.
      const prepend = !pinned && !claim.read && (burst || ((queued || d.mode === 'auto') && pending.length));
      // `exclude` above stays the raw line: that is what is on the record.
      const head = trigger ?? own;
      const base = files.length > 1 ? files.map((l) => (l === ev ? head : l.line ?? l.body)).join('\n\n') : head;
      let line = recent
        ? promptWithRecentContext(base, recent)
        : prepend
          ? (burst && pending.length ? pending : [...pending.filter((l) => !sent.includes(l)), base]).join('\n\n')
          : base;
      // No duplicate: skip the quoted message when the prompt already holds that id. Keep this last.
      if (quoted && bodyForMessageId(line, quoted.id) == null) line = promptWithQuotedMessage(line, quoted);
      // Compare with the event's own line, not `base`, or the stripped handle would come back.
      const promptEv = line === (ev.line ?? ev.body) ? ev : { ...ev, line };
      // A pinned being's room records what this turn is handed.
      if (pinned) await transcript.logRoom?.(ev, pinned, { lines: [...(recent?.blocks ?? []), ...(sent.length ? sent : [own])] });
      // The chat gets the PROSE only: partialProse hides action lines (and a half-typed one) just as the final parse
      // will, with the same quotedId. The record gets every raw byte the model emits (logStream), which later frames
      // would overwrite. Not awaited: a token delta must not wait on fs.
      let streamed = '';
      const prose = (partial) => (actions?.partialProse ? actions.partialProse(partial, ev, { quotedId: replyTo, being: to }) : partial);
      const onPartial = (partial, use) => {
        if (use?.tool) return signal.toolUse();
        const raw = typeof partial === 'string' ? partial : (partial?.text ?? '');
        transcript.logStream?.(ev, streamed, raw, { being: to });
        streamed = raw;
        signal.text(partial, raw, prose);
      };
      signal.working();
      const reply = answer != null ? { text: answer, being: to } : await runTurnWithTimeout(to, ev, promptEv, onPartial);   // `answer`: already written (a CLI's own turn on a finished task) — delivered, no model call
      answered = true;
      signal.replied();
      // A model took the prompt: the next turn reads from here (a steered line moved it, see withMissed).
      if (claim.read && answer == null && !isBrainFailureResult(reply)) keepRead(readKey, readMarks(claim.read, { skip: queuedOf(turnKey) }));
      const rawText = reply?.text ?? '';
      const surfaced = gating.surfaces(d, rawText, { failed: isBrainFailureResult(reply) });
      // A turn the engine reports failed (the flag, never the text) is not delivered: the no-reply marker, and the
      // raw failure recorded unsurfaced.
      const turnFailed = !d.silent && surfaced && isBrainFailureResult(reply);
      // Limbs: parsed only from a reply that would surface and did not fail. The stripped prose is delivered, the raw
      // reply recorded. `quotedId` lets parse drop a redundant /reply.
      const parsed = (actions?.parse && surfaced && !turnFailed) ? actions.parse(rawText, ev, { quotedId: replyTo, being: to }) : null;
      if (d.silent && parsed) { const bans = parsed.run.filter((x) => x.type === 'ban'); for (const x of parsed.run) if (x.type !== 'ban') note(`silent ${to}/${ev.chatId}: /${x.type} refused — a silent being only bans`); parsed.run = bans; }
      const proseText = d.silent ? '' : parsed ? parsed.prose : rawText;  // a silent being's words go nowhere; only its limbs act
      const hadActions = !!parsed && (parsed.run.length + parsed.stripped.length) > 0;
      // Action-only: nothing but action lines and at least one RUNS (`run`, not `hadActions`: a lone malformed line
      // runs nothing, so it gets the visible no-reply marker).
      const actionOnly = surfaced && !turnFailed && !!parsed && parsed.run.length > 0 && !proseText.trim();
      const deliverable = surfaced && !!proseText.trim() && !turnFailed;
      const responded = deliverable || actionOnly;  // answered with prose and/or a limb
      // Meant to surface but nothing to deliver: note why.
      if (d.silent && isBrainFailureResult(reply)) note(`silent ${to}/${ev.chatId}: turn failed (${reply.failReason ?? 'no reason'}) — nothing posted`);
      else if (surfaced && !responded && !d.silent) note(`brain ${to}/${ev.chatId}: no deliverable text (${turnFailed ? `failed, ${reply.failReason ?? 'no reason'}: ${rawText.slice(0, 80)}` : 'empty'}) — placeholder resolved with no-reply marker`);
      // Record first (durable): the raw reply, one line per answering being.
      await transcript.log(ev, { ...reply, surfaced: responded });
      if (pinned) await transcript.logRoom?.(ev, pinned, { reply: { ...reply, surfaced: responded } });
      // Formatted as the record formats it, so bodyForMessageId finds its head in a composed prompt.
      if (responded) pushCycle(turnKey, replyLine({ being: to, body: rawText, surfaced: true, now: new Date(), timeZone, chatName: ev.chatName, node: ev.node, surface: ev.surface }));
      await store?.recordThread?.({ ev, reply, being: to });
      // Auto only, and only prose: typing time.
      if (d.mode === 'auto' && deliverable) await sleepTyping(proseText);
      // Deliver the stripped prose. Action-only: surface false with `commands`, so the placeholder says they are being
      // processed. Nothing is deleted.
      await out.finish(turnFailed ? { text: '', failed: true, error: rawText, failReason: reply.failReason } : { ...reply, text: proseText }, {
        surface: d.silent || actionOnly ? false : surfaced,
        commands: actionOnly ? parsed.run.map((a) => a.type) : null,
        // ON: the legible "processing (/react)" record; OFF: a quiet reaction-only resolution.
        verbose: reply?.verbose === true,
      });
      if (deliverable && d.replyChatId == null) notePosted?.({ being: to, ev, text: proseText, id: out.confirmedId, via: out.confirmedIn });
      await signal.answered({ turnKey, limbs: !!parsed?.run.length, silence: !turnFailed && isDeliberateSilence(proseText) });
      // …and to the chat members seated for its replies.
      if (deliverable && !isDeliberateSilence(proseText)) await roomRelay?.fanOutReply?.(ev, to, proseText);
      // Voice-out, in addition to the text: a voice-note trigger or an explicit `@ev` attaches audio as a reply to
      // the delivered text. Any failure leaves text only.
      const evOverride = deliverable && mentionHits(ev.body, ['ev'], { addressWithoutAt: false }).length > 0;
      // A deliberate silence is never spoken, in any mode.
      const wantsVoice = deliverable && !isDeliberateSilence(proseText) && (evOverride || ev.isVoice);
      if (wantsVoice && synthesize && voice) {
        const textId = await out.confirmedId;
        if (!textId) {
          note(`voice-out ${to}/${ev.chatId}: no confirmedId for the delivered text — skipping voice attach`);
        } else {
          let audio = null;
          // Cleaned for speech; the delivered text stays raw.
          const speechText = cleanForSpeech(proseText);
          try { audio = await synthesize(speechText, voice, note); } catch (e) { note(`synthesize ${to}/${ev.chatId}: ${e?.message ?? e}`); audio = null; }
          if (audio) {
            const tmpPath = join(tmpdir(), `egpt-voice-reply-${randomBytes(8).toString('hex')}.ogg`);
            try {
              await writeFile(tmpPath, audio);
              // Said like /media, replying to the text: the key is read off the connection that holds its id.
              const o = outbound(to, await replyChatOf(d, ev));  // the chat the text went to
              const heldBy = out.confirmedIn ?? null;
              try { await o.say((on, room, replyTo) => on.sendMedia(room, tmpPath, { replyTo, persona: to, [SPINE_VOICE]: true }), { msgId: heldBy ? null : textId, keyOf: o.keyOf(textId, 'voice', heldBy), what: 'voice' }); }
              catch (e) { note(`voice-send ${to}/${ev.chatId}: ${e?.message ?? e}`); }
            } finally { try { await unlink(tmpPath); } catch {} }
          }
        }
      }
      // Limbs run after the reply is recorded and delivered, confined to this chat (or the side group the reply went
      // to); each one that landed is recorded.
      if (parsed && hadActions) {
        try {
          // No side group: no limb acts in the origin instead.
          const at = await replyChatOf(d, ev);
          if (!at) throw new Error('its side group could not be made — no limb run');
          const limbEv = at === ev.chatId ? ev : { ...ev, chatId: at };
          const { ran = [] } = (await actions.execute(parsed.run, parsed.stripped, limbEv, { being: to })) ?? {};
          for (const a of ran) await transcript.logAction?.(ev, a, { being: to });
        } catch (e) { note(`actions ${to}/${ev.chatId}: ${e?.message ?? e}`); }
      }
      return responded;
    } catch (e) {
      // Resolve the placeholder visibly. The message is already recorded.
      await signal.failed(e, answered);
      note(`turn ${to}/${ev.chatId}: ${e?.message ?? e}`);
      return false;
    } finally { dropTrain(turnKey); turns.clearLive(turnKey); liveness.turnEnded(live); signal.done(); }
  }

  // --- the time-driven half. The STOP file is checked first, so an operator's `touch EGPT_HOME/STOP` stops a running
  //     node; pull() does not rewrite an existing file. ---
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

  // Config without restart, on the tick and on each message. A content-hash change is applied once: hot keys are
  // swapped in; a restart-only key restarts (tick only, if auto_restart_on_config_change); an invalid file is
  // refused and the running config stays.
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

  // --- resume detection: after a sleep the process is suspended, not restarted, so backlog would arrive as live.
  // Timers do not fire in a suspend while the clock runs, so a gap of 3 ticks (at least 90s) is a resume. The Beeper
  // gate also asks on each arrival (messages can beat the overdue tick). Returns the last resume (ms) or null;
  // `wake.sleptAt` tells this wake's backlog from older traffic. tickMs <= 0: never reported.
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

  // --- the wake's backlog, per chat: backlog is never dispatched, so after a wake each chat whose backlog would have
  // reached a being is told ONCE, after it settles, and /recap lists it. Only lines written while the node slept
  // count. In memory, replaced at the next wake. ---
  const BACKLOG_SETTLE_MS = 5_000;
  const backlogBy = new Map();   // conversation (guardChannel) -> { chatId, messages: [{ sender, ts, body }], reaches, told, timer }
  async function noteWakeBacklog(ev) {
    if (!wake || ev.msgTs == null || ev.msgTs < wake.sleptAt || ev.msgTs > wake.at) return;  // a held new chat from after the wake is not its news
    const key = guardChannel(ev);
    let b = backlogBy.get(key);
    if (!b) backlogBy.set(key, (b = { chatId: ev.chatId, messages: [], reaches: false, told: false, timer: null }));
    b.messages.push({ sender: ev.senderName ?? ev.senderId ?? 'someone', ts: ev.msgTs, body: String(ev.body ?? '') });
    if (!b.reaches) b.reaches = await wouldReachABeing(ev);
    if (b.told || !say || backlogBy.get(key) !== b) return;  // or a newer wake / a stop replaced it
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
  // /recap: this chat's backlog from the last wake.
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
    clearBacklog();
    batches.stop();
    const stopped = bridge.stop?.();   // may settle later: boot.stop awaits it
    note('spine: stopped');
    return stopped;
  }

  // Resolves once nothing is queued or in flight and no refused-mention question is being asked.
  async function idle() {
    while (intake.size || askWork.size || turns.busy().length) await Promise.all([...intake, ...askWork, turns.whenIdle()]);
  }
  return { start, stop, tick, liveTurns: liveness.liveTurns, handleInbound, stats, idle, drainForRestart, noteStoppedBackground, resumedAt, backlogOf, wakeOnBackground, commandTurn, dispatchApproved };
}
