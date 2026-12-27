// The loop guard's send rules (config loop_guard.outbound) and the reader of the loop_guard:
// block. The turn rules (loop_guard.inbound) are stop-guard.mjs createStopGuard. Only sends are
// counted, never anything inbound.
//
// Node-wide ceiling: it STOPS the node rather than throttling, because sustained flooding means a
// bug. onTrip is the STOP safe word's own switch, so only a human restarts the node.
//
// Two separate counters, and the asymmetry is deliberate:
//   messages  a new line in a chat (send, stream placeholder, status, media). Tight: many new
//             lines is the harm to a person.
//   edits     a PUT into a message already counted (stream frames and finish, editStatus,
//             editOwn). Loose: only a backstop against an endless API loop. Edits are counted
//             above the limb's debounce, once per token delta, so one long reply is hundreds.
// Reactions carry no text and count as neither.
//
// `{ bypassLoopGuard: true }` skips the gate, even after a trip: the stop path must get out past
// the flood. The trip is written to EGPT_HOME/state/loop-guard.json; no IO otherwise.
//
// Per chat (once boot calls bindChats), the same messages have three rules, each off at <= 0:
//   similar    chatSimilarCount near-identical lines within chatSimilarWindowMs
//   burst      chatBurstCount messages of any content within chatBurstWindowMs
//   sustained  chatMessages in each of the last two chatWindowMs windows
// A trip PAUSES that chat instead of stopping the node; new lines are dropped but answered as
// sent, so no caller re-routes them through another account. bypassLoopGuard and systemLine
// sends are never counted or held.
import { normalizeTokens, similarity } from './text-similarity.mjs';

const DEFAULTS = {
  messages: 18, windowMs: 10_000, edits: 4_000,
  chatMessages: 5, chatWindowMs: 3_000,
  chatSimilarCount: 5, chatSimilarWindowMs: 2_000, chatSimilarRatio: 0.85,
  chatBurstCount: 10, chatBurstWindowMs: 2_000,
};

// Older top-level block names, still read; remove with this constant.
export const LEGACY_BLOCKS = { inbound: 'guard', outbound: 'lasso' };

const isMap = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/**
 * config.yaml's loop_guard: block as { inbound, outbound } (each {} when unset). A half missing
 * there falls back to its legacy block, reported through onDeprecated.
 */
export function loopGuardConfig(cfg, { onDeprecated = () => {} } = {}) {
  const lg = isMap(cfg?.loop_guard) ? cfg.loop_guard : {};
  const out = {};
  const old = [];
  for (const [half, legacy] of Object.entries(LEGACY_BLOCKS)) {
    const has = isMap(cfg?.[legacy]);
    if (isMap(lg[half])) { out[half] = lg[half]; if (has) old.push(`${legacy}: ignored, loop_guard.${half} is set`); }
    else if (has) { out[half] = cfg[legacy]; old.push(`${legacy}: read as loop_guard.${half}`); }
    else out[half] = {};
  }
  if (old.length) onDeprecated(`deprecated config.yaml key(s) — ${old.join('; ')}. Migration 0044 moves them under loop_guard:`);
  return out;
}

/** A registry entry's override of the inbound half: loop_guard.inbound, else its legacy block. */
export function inboundOverrideOf(entry) {
  if (isMap(entry?.loop_guard?.inbound)) return entry.loop_guard.inbound;
  const old = entry?.[LEGACY_BLOCKS.inbound];
  return isMap(old) ? old : null;
}

/** How many registry entries (state.contacts) still carry the legacy block. */
export function legacyEntryCount(state) {
  let n = 0;
  for (const bucket of Object.values(state?.contacts ?? {})) {
    for (const entry of Object.values(isMap(bucket) ? bucket : {})) if (isMap(entry?.[LEGACY_BLOCKS.inbound])) n++;
  }
  return n;
}

// Folds case, whitespace, Matrix ids and every token carrying a digit, so a loop that only bumps
// a counter or timestamp is still one line.
const foldLine = (text) => String(text ?? '').toLowerCase()
  .replace(/[!$@][\w-]+:[\w.-]+/g, '#')
  .replace(/[\p{L}\p{N}_-]+/gu, (w) => (/\p{N}/u.test(w) ? '#' : w))
  .replace(/#(?:[\s:.,/]*#)+/g, '#')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * @param {object} o
 * @param {number} [o.messages]   committed messages allowed per window (<= 0 disables the send rules entirely)
 * @param {number} [o.windowMs]   the sliding window, ms
 * @param {number} [o.edits]      edits allowed per window (<= 0 disables the edit counter only)
 * @param {number} [o.chatMessages]  per-chat messages per window, sustained over two windows, that pause the chat (<= 0 off)
 * @param {number} [o.chatWindowMs]  the per-chat window, ms
 * @param {number} [o.chatSimilarCount]     near-identical messages per chatSimilarWindowMs that pause the chat (<= 0 off)
 * @param {number} [o.chatSimilarWindowMs]
 * @param {number} [o.chatSimilarRatio]     token overlap that counts as near-identical (<= 0: the fold alone)
 * @param {number} [o.chatBurstCount]       messages of any content per chatBurstWindowMs that pause the chat (<= 0 off)
 * @param {number} [o.chatBurstWindowMs]
 * @param {() => number} [o.now]  clock seam (tests drive it — no real waiting)
 * @param {(m: string) => void} [o.onLog]
 * @param {(s: object) => void} [o.writeState]  best-effort publisher for state/loop-guard.json (async, fire-and-forget)
 * @param {(t: object) => void} [o.onTrip]      the halt — boot routes it into the STOP file + clean exit
 */
export function createSendGuard({
  messages = DEFAULTS.messages,
  windowMs = DEFAULTS.windowMs,
  edits = DEFAULTS.edits,
  chatMessages = DEFAULTS.chatMessages,
  chatWindowMs = DEFAULTS.chatWindowMs,
  chatSimilarCount = DEFAULTS.chatSimilarCount,
  chatSimilarWindowMs = DEFAULTS.chatSimilarWindowMs,
  chatSimilarRatio = DEFAULTS.chatSimilarRatio,
  chatBurstCount = DEFAULTS.chatBurstCount,
  chatBurstWindowMs = DEFAULTS.chatBurstWindowMs,
  now = Date.now,
  onLog = () => {},
  writeState = null,
  onTrip = () => {},
} = {}) {
  const on = messages > 0 && windowMs > 0;
  const msgs = [];      // ms timestamps of the messages still inside the window
  const eds = [];       // same, for edits
  let tripped = null;   // the trip record, set once
  const perChat = new Map();   // chat key -> [{ t, fold, tokens }] inside the longest rule window
  let chats = null;            // bindChats: { keyOf, lineOf?, isPaused, onTrip }
  const live = (n, ms) => n > 0 && ms > 0;
  const similarOn = live(chatSimilarCount, chatSimilarWindowMs);
  const burstOn = live(chatBurstCount, chatBurstWindowMs);
  const sustainedOn = live(chatMessages, chatWindowMs);
  const keepMs = Math.max(similarOn ? chatSimilarWindowMs : 0, burstOn ? chatBurstWindowMs : 0, sustainedOn ? 2 * chatWindowMs : 0);
  const near = (a, b) => a.fold === b.fold || (chatSimilarRatio > 0 && similarity(a.tokens, b.tokens) >= chatSimilarRatio);

  // The rule this message completes, as [rule, the messages that make it], or null.
  function chatRule(w, me) {
    const within = (ms) => w.filter((e) => me.t - e.t < ms);
    if (similarOn && me.fold) {
      const same = within(chatSimilarWindowMs).filter((e) => e.fold && near(e, me));
      if (same.length >= chatSimilarCount) return ['similar', same];
    }
    if (burstOn) {
      const all = within(chatBurstWindowMs);
      if (all.length >= chatBurstCount) return ['burst', all];
    }
    if (sustainedOn) {
      const two = within(2 * chatWindowMs);
      const recent = two.filter((e) => me.t - e.t < chatWindowMs).length;
      if (recent >= chatMessages && two.length - recent >= chatMessages) return ['sustained', two];
    }
    return null;
  }

  // false = drop it: the chat is paused, or this send just paused it.
  function admitChat(chat, text, opts, port) {
    if (!chats || !(keepMs > 0) || opts?.systemLine) return true;
    const key = chats.keyOf(chat);
    if (key == null) return true;
    if (chats.isPaused(key)) { onLog(`dropped a send → ${chat} — the chat is paused`); return false; }
    const t = now();
    const fold = foldLine(chats.lineOf ? chats.lineOf(text) : text);
    const me = { t, fold, tokens: similarOn && chatSimilarRatio > 0 ? normalizeTokens(fold) : null };
    const w = (perChat.get(key) ?? []).filter((e) => t - e.t < keepMs);
    w.push(me);
    const hit = chatRule(w, me);
    if (!hit) { perChat.set(key, w); return true; }
    perChat.delete(key);
    const [rule, run] = hit;
    const spanMs = t - run[0].t;
    const why = `${rule}: ${run.length} ${rule === 'similar' ? 'near-identical ' : ''}messages in ${(spanMs / 1000).toFixed(1)}s`;
    let name = null;
    try { name = port.getChatName?.(chat) || null; } catch { /* the id names it */ }
    onLog(`send-rate TRIPPED on ${chat} — ${why} — pausing the chat`);
    try { chats.onTrip(key, { chat, name, rule, count: run.length, spanMs, why }); } catch (e) { onLog(`chat onTrip threw: ${e?.message ?? e}`); }
    return false;
  }

  // false = the node is stopping. Synchronous: nothing waits.
  function admit(kind) {
    if (!on) return true;
    if (tripped) return false;
    const isEdit = kind === 'edit';
    const cap = isEdit ? edits : messages;
    if (!(cap > 0)) return true;                       // edits: 0 → that counter is off
    const w = isEdit ? eds : msgs;
    const t = now();
    while (w.length && t - w[0] >= windowMs) w.shift();
    if (w.length < cap) { w.push(t); return true; }
    trip(kind, cap, w.length + 1, t);
    return false;
  }

  function trip(kind, cap, count, t) {
    const reason = `outbound ${kind} flood — ${count} ${kind}s in ${windowMs}ms (ceiling ${cap})`;
    tripped = { kind, count, limit: cap, window_ms: windowMs, at: new Date(t).toISOString(), reason };
    onLog(`TRIPPED: ${reason} — stopping the node`);
    if (writeState) {
      try {
        writeState({
          at: tripped.at,
          state: 'tripped',
          limit: { messages, edits, window_ms: windowMs },
          messages_in_window: msgs.length,
          edits_in_window: eds.length,
          tripped,
        });
      } catch { /* visibility must never break the stop path */ }
    }
    try { onTrip(tripped); } catch (e) { onLog(`onTrip threw (${e?.message ?? e}) — stopping anyway`); }
  }

  // Runs `fn` behind the ceiling, for an emit that is not a port method (the 👂 echo, posted
  // inside the beeper limb).
  async function gate(fn) {
    if (admit('message')) return fn();
    onLog('refused an in-limb emit — the node is stopping');
    return null;
  }

  const refuse = (what, chat) => { onLog(`refused ${what} → ${chat} — the node is stopping`); };

  // A dead handle, not null: the sender writes frames into it without checking.
  const deadStream = () => ({
    update() {}, fail() {},
    async finish() {},
    delivered: false,
    lastError: 'loop guard: outbound ceiling tripped — egpt is stopping',
  });

  // Frames edit a message already counted, so they spend the edit budget. A Proxy, not a spread:
  // `delivered` and `lastError` are getters that must stay live.
  function gateFrames(h) {
    if (!h) return h;
    const framed = {
      update: (v) => { if (admit('edit')) h.update?.(v); },
      finish: async (v, o) => (admit('edit') ? h.finish?.(v, o) : undefined),
      fail: (e) => { if (admit('edit')) h.fail?.(e); },
    };
    return new Proxy(h, { get: (t, k) => (Object.hasOwn(framed, k) ? framed[k] : Reflect.get(t, k, t)) });
  }

  // Wraps a limb port (beeper and shell share one guard, so the count is node-wide). A Proxy, not
  // a spread: the shell port's `isConnected` is a getter. react/unreact pass through.
  function wrap(port) {
    const ok = (chat, text, opts) => admitChat(chat, text, opts, port);
    const droppedStream = () => ({ ...deadStream(), delivered: true, lastError: null });
    const gated = {
      send: async (chat, text, opts = {}) =>
        opts?.bypassLoopGuard ? port.send(chat, text, opts)
          : !ok(chat, text, opts) ? { dropped: true }
          : admit('message') ? port.send(chat, text, opts) : (refuse('send', chat), null),
      postStatus: async (chat, text) =>
        !ok(chat, text) ? null : admit('message') ? port.postStatus(chat, text) : (refuse('postStatus', chat), null),
      // Verbatim posts are a peer spine's line said on this account: gated like send and
      // startStream, but with no bypass, since nothing arriving over the link is a stop.
      postVerbatim: port.postVerbatim && (async (chat, text) =>
        !ok(chat, text) ? { dropped: true } : admit('message') ? port.postVerbatim(chat, text) : (refuse('postVerbatim', chat), null)),
      startStreamVerbatim: port.startStreamVerbatim && ((chat, init) =>
        !ok(chat, init) ? droppedStream() : admit('message') ? gateFrames(port.startStreamVerbatim(chat, init)) : (refuse('startStreamVerbatim', chat), deadStream())),
      sendMedia: port.sendMedia && (async (chat, filePath, opts = {}) =>
        !ok(chat, opts?.caption, opts) ? true : admit('message') ? port.sendMedia(chat, filePath, opts) : (refuse('sendMedia', chat), false)),
      startStream: port.startStream && ((chat, init, opts = {}) =>
        !ok(chat, init, opts) ? droppedStream() : admit('message') ? gateFrames(port.startStream(chat, init, opts)) : (refuse('startStream', chat), deadStream())),
      editStatus: port.editStatus && ((chat, msgId, text) =>
        admit('edit') ? port.editStatus(chat, msgId, text) : (refuse('editStatus', chat), null)),
      editOwn: port.editOwn && ((chat, msgId, text, opts = {}) =>
        admit('edit') ? port.editOwn(chat, msgId, text, opts) : (refuse('editOwn', chat), null)),
    };
    return new Proxy(port, {
      get: (t, k) => (Object.hasOwn(gated, k) && gated[k] ? gated[k] : Reflect.get(t, k, t)),
    });
  }

  return {
    wrap,
    gate,
    // The per-chat pause owner. keyOf(chat) → the chat's key, null = not counted; lineOf(text) →
    // what was said; isPaused(key); onTrip(key, { chat, name, rule, count, spanMs, why }).
    bindChats(b) { chats = b; },
    enabled: on,
    stats: () => ({ messages: msgs.length, edits: eds.length, tripped: tripped ? { ...tripped } : null }),
  };
}
