// turns.mjs — the turn machinery: the per-conversation FIFO, the in-flight/queued count, whose message the live turn is
// answering, steering (allow_new_input) and the reactions on a turn's line.
// boot.mjs builds ONE instance for both createMeshService and createSpine: two queues keyed alike would run two turns at once.
import { makeSerialByKey } from '../serial-by-key.mjs';
// makeOutbound decides which connection an outbound goes out on, so a reaction agrees with the reply's account.
import { makeOutbound } from './sender.mjs';

// ✍️ = this node accepted the message for a live turn (placed on arrival). 👍 = the model took it, on evidence from the
// CLI only, never because a write to its pipe succeeded. So ✍️ with no 👍 shows a line that was never ingested.
// Only messages admitted into a live turn get them. Both are in Telegram's bot reaction set.
const RECEIPT_EMOJI = '✍️';
const STEER_ACK_EMOJI = '👍';
// Telegram's standard reaction set (Bot API ReactionTypeEmoji), fully qualified; the Telegram bridge strips U+FE0F.
export const TELEGRAM_REACTIONS = ['❤️', '👍', '👎', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌', '🕊️', '🤡', '🥱', '🥴', '😍', '🐳', '❤️‍🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆', '💔', '🤨', '😐', '🍓', '🍾', '💋', '🖕', '😈', '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇', '😨', '🤝', '✍️', '🤗', '🫡', '🎅', '🎄', '☃️', '💅', '🤪', '🗿', '🆒', '💘', '🙉', '🦄', '😘', '💊', '🙊', '😎', '👾', '🤷‍♂️', '🤷', '🤷‍♀️', '😡'];
// The emoji train on a turn's own line: 👾 at arrival, 🤔 when the turn starts. WAIT: for the mouth's copy of the line.
const TRAIN_EMOJI = ['👾', '🤔'];
const TRAIN_COPY_WAIT_MS = 6000;
// The started phase's frames, one per THINKING_FRAME_MS (dispatch.thinking_frames / thinking_frame_ms override, read
// live). 'random': 🤔, then any of TELEGRAM_REACTIONS but the one showing. A list steps through in order.
export const THINKING_FRAMES = 'random';
// Never drawn at random: rude, sad or alarming ones, and the train and steer glyphs (a train must not clear a steer's).
const RANDOM_SKIP = new Set(['👎', '🤬', '😢', '🤮', '💩', '🤡', '🥴', '💔', '💋', '🖕', '😈', '😭', '😱', '😨', '😡', '🍌', '🌭', '💊', '✍️', '👾', '👍']);
export const THINKING_FRAME_MS = 2000;

/**
 * @param {{ brain: object, bridge?: object, bridgeOf?: Function, log?: {line?: Function} }} deps
 *        brain — the Brain port (turn, and optionally scopeOf/allowNewInput/steer; without them nothing steers or re-scopes).
 *        bridge/bridgeOf/peerMouth — where reactions go (sender.mjs makeOutbound).
 *        thinkingFrames / thinkingFrameMs — () => the train's frames ('random' or a list) / their interval.
 *        onReacted — makeOutbound's: each mark and ack as it lands or comes off.
 *        rng — the random frame's pick.
 *        verdictStore — { load() => {chatId: bool}, save(obj) }: the per-chat can-mark verdicts, kept across restarts.
 */
export function createTurns({ brain, bridge = null, bridgeOf = null, peerMouth = null, onReacted = null, log = null, thinkingFrames = () => THINKING_FRAMES, thinkingFrameMs = () => THINKING_FRAME_MS, silenceAck = () => null, rng = Math.random, verdictStore = null, setTimeout: setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: clearTimeoutFn = (t) => globalThis.clearTimeout(t) } = {}) {
  const note = (s) => { try { log?.line?.(s); } catch {} };
  const outbound = makeOutbound({ bridge, bridgeOf, peerMouth, onReacted, onLog: note });

  const turnBy = makeSerialByKey();           // one turn at a time per conversation key
  const trains = new Map();                    // convKey -> in-flight+queued turn count (drives the queued placeholder)
  function bumpTrain(key) { const ahead = trains.get(key) ?? 0; trains.set(key, ahead + 1); return ahead; }
  const liveEnds = new Map();                  // convKey -> the resolvers of whenLiveEnds waiters
  const idleWaiters = [];                      // seam: whenIdle() callers, released when the last train drops
  function dropTrain(key) { const n = (trains.get(key) ?? 1) - 1; if (n <= 0) trains.delete(key); else trains.set(key, n); if (!trains.size) for (const release of idleWaiters.splice(0)) release(); }
  // liveTurnBy holds whose message the STREAMING turn answers (`trains` is only a count). Set by the turn body and
  // cleared in its `finally`; a queued or context turn is absent, so nothing is steered into it. The chat is recorded
  // too, because a shared scope puts several chats on one key.
  // steerLedger: lines handed to a live turn and not yet taken by the model. The CLI answers one in a turn of its own,
  // and steeredIds turns that turn's texts back into message ids.
  const steerLedger = [];
  const STEER_LEDGER_MAX = 200;
  const liveTurnBy = new Map();                // convKey -> { senderId, chatId, out? } of the message the LIVE turn is answering (out: its reply)

  // Turn key = the routed being + the conversation its instance lives in, matching the warm-pool key. brain.scopeOf may
  // map a chat onto a room's thread: they must then share one queue (head-of-line blocking accepted), or two
  // `claude --resume <id>` processes write one session file.
  // pinned: the pin's address { surface, chatId } (where the being's room transcript lives), or false. It comes from the
  // same scopeOf call as the key, so the two cannot disagree.
  async function keyOf(being, ev) {
    const scope = (await brain.scopeOf?.(being, ev)) ?? ev;
    // pinned: the pin's address { surface, chatId } (truthy) — where the being's room transcript lives — or false.
    return { key: `${being}:${scope.surface}:${scope.chatId}`, pinned: scope.pinned === true ? { surface: scope.surface, chatId: scope.chatId } : false };
  }

  // The one allow_new_input verdict: the policy string when `ev` is admitted into the turn `live` answers, else false.
  async function admitsNewInput(to, ev, live) {
    if (!live) return false;                          // nothing streaming on this key to steer
    if (typeof brain.allowNewInput !== 'function') return false;
    let allow;
    try { allow = await brain.allowNewInput(to, ev); }
    catch (e) { note(`allow_new_input ${to}/${ev.chatId}: ${e?.message ?? e}`); return false; }
    // 'none' and unknown values mean queue (an allowlist, not a denylist).
    // The chat must match in both tiers: with a shared scope, a line woven from another chat would be answered in the
    // live turn's chat, where its sender cannot read it. A missing chat fails closed (queue).
    const sameChat = (ev.chatId ?? null) === (live.chatId ?? null);
    const admits = sameChat && (allow === 'any' || (allow === 'same_sender' && (ev.senderId ?? null) === live.senderId));
    return admits ? allow : false;
  }

  // What names a line on another account. A reaction event carries only its target's id, so its key is read off this
  // chat's connection, once.
  const targetKeys = new WeakMap();
  function keyFor(to, ev) {
    if (ev.kind !== 'reaction') return () => ({ msgKey: ev.msgHash, timestamp: ev.msgTs });
    return () => {
      if (!targetKeys.has(ev)) targetKeys.set(ev, outbound(to, ev.chatId).keyOf(ev.msgId, 'train')());
      return targetKeys.get(ev);
    };
  }

  // Places one reaction on the inbound message, from whichever account says the reply (sender.mjs makeOutbound `react`).
  // If the mouth cannot place it, there is NO reaction anywhere: one from the wrong account shows who is listening.
  // Never throws.
  async function placeReaction(to, ev, emoji, { what = 'steer-ack', ...opts } = {}) {
    try { return await outbound(to, ev.chatId).react(ev.msgId, emoji, keyFor(to, ev), what, opts); }
    catch (e) { note(`${what} ${to}/${ev.chatId}: ${e?.message ?? e}`); return false; }
  }

  // The mark on a turn's own line: `glyphs[0]` at arrival, never awaited; `started()` changes it (to `frames` if given);
  // `off()` removes whatever landed, once, and nothing is placed after it. Steps run in order.
  // `handover`: placed at once by the account holding the line (`here`), moved to the mouth once it has its own copy.
  // One mark per (chatId, msgId), shared by every turn on it (WhatsApp and a Telegram bot hold one reaction per account
  // per message): `off()` lets go, the last one removes it; `off(true)` removes it for all.
  // Removal takes only this mark's own glyphs where the account's reactions can be read: another one stays.
  const lines = new Map();                     // `${chatId} ${msgId}` -> the mark on that line, while a turn holds it
  const lineOf = (ev) => (ev.msgId != null ? `${ev.chatId} ${ev.msgId}` : null);
  function receipt(to, ev, glyphs = [RECEIPT_EMOJI], opts = {}) {
    const k = lineOf(ev);
    const m = (k != null && lines.get(k)) || mark(to, ev, glyphs, opts);
    if (k != null) lines.set(k, m);
    m.refs++;
    let held = true;
    return {
      started: m.started,
      landed: m.landed,
      off(all = false, ack = null) {
        if (held) { held = false; if (--m.refs === 0) lines.delete(k); }
        return all || !m.refs ? m.off(ack) : m.settled();
      },
    };
  }
  function mark(to, ev, glyphs, { what = 'arrival-ack', wait, handover = false, frames = null }) {
    const on = { here: null, mouth: null };    // what this mark placed and still holds, per account
    const mine = { here: new Set(), mouth: new Set() };   // every glyph it placed, per account
    let at = handover ? 'here' : 'mouth', done = false, begun = false, busy = 0, timer = null, n = 0, ended;
    const gone = new Promise((r) => { ended = r; });
    const place = (emoji, acct, opts) => placeReaction(to, ev, emoji, { what, here: acct === 'here', ...opts });
    const put = async (acct, g, opts) => { const ok = await place(g, acct, { temporary: true, ...opts }); if (ok) { on[acct] = g; mine[acct].add(g); } return ok; };
    const take = async (acct, g = on[acct]) => {
      if (!g) return;
      const ok = await place(g, acct, { remove: true });
      if (ok && on[acct] === g) on[acct] = null;
      if (acct === 'here') note(`${what} ${to}/${ev.chatId}: ${ok ? 'took' : 'could NOT take'} the ${g} off #${ev.msgId}, on the account holding the line`);
    };
    const key = keyFor(to, ev);
    const bare = (g) => String(g).replace(/\uFE0F/g, '');
    const clear = async (acct) => {
      if (!mine[acct].size) return;
      const shown = await outbound(to, ev.chatId).ownReactions(ev.msgId, key, { here: acct === 'here' }).catch(() => null);
      if (!Array.isArray(shown)) return take(acct);
      const showing = new Set(shown.map(bare)), ours = new Set([...mine[acct]].map(bare));
      const foreign = [...showing].some((g) => !ours.has(g));
      // The last glyph comes off unless another's shows: a read that misses ours must leave nothing.
      for (const g of mine[acct]) if (showing.has(bare(g)) || (g === on[acct] && !foreign)) await take(acct, g);
      on[acct] = null;
    };
    const hereP = put(at, glyphs[0], handover || !wait ? {} : { wait });
    let chain = hereP, leaving = null, first = null;   // first: the mouth's own placing of glyphs[0]
    // When the mouth already has its copy it places the first mark itself, not behind the holder's slower API.
    const held = handover ? Promise.resolve(outbound(to, ev.chatId).mouthHas(key, 0, what, true)).catch(() => false) : null;
    if (handover) {
      const viaMouth = held.then((has) => {
        if (!has || done || at !== 'here' || on.here) return new Promise(() => {});
        at = 'mouth';
        leaving = hereP.then(() => take('here'));
        return (first = put('mouth', glyphs[0]));
      });
      chain = Promise.race([hereP, viaMouth]);
    }
    const step = (fn) => { busy++; chain = chain.then(fn).finally(() => { busy--; }); return chain; };
    const show = (g) => step(async () => { if (!done && g !== on[at]) await put(at, g); });
    if (handover) {
      held.then((now) => now || outbound(to, ev.chatId).mouthHas(key, wait, what)).then((has) => has && step(async () => {
        if (done || at !== 'here' || !on.here || !(await put('mouth', on.here))) return;
        at = 'mouth';
        await take('here');
      }), () => {});
    }
    const list = () => { const f = frames?.(); return f === 'random' ? f : Array.isArray(f) ? f.filter((g) => typeof g === 'string' && g) : []; };
    const any = () => { const pool = TELEGRAM_REACTIONS.filter((g) => g !== on[at] && !RANDOM_SKIP.has(g)); return pool[Math.floor(rng() * pool.length)]; };
    const every = () => { const ms = Number(thinkingFrameMs()); return ms > 0 ? ms : THINKING_FRAME_MS; };
    const arm = () => { timer = setTimeoutFn(frame, every()); timer?.unref?.(); };
    function frame() {
      if (done) return;
      const f = list();
      if (!busy && (f === 'random' || f.length > 1)) show(f === 'random' ? any() : f[++n % f.length]);
      arm();
    }
    return {
      refs: 0,
      gone,                                    // settles once the mark is off
      landed: hereP.then(async (ok) => ok || (!!held && await held && (await first) === true)),   // did glyphs[0] go on?
      settled: () => chain,
      started() {
        const f = list();
        const first = (f === 'random' ? null : f[0]) ?? glyphs[1];
        if (first && !done && !begun) { begun = true; show(first); if (frames) arm(); }
        return chain;
      },
      off(ack = null) {
        if (!done) {
          done = true; if (timer) clearTimeoutFn(timer);
          step(async () => {
            await leaving; await clear('here'); await clear('mouth');
            if (ack) await placeReaction(to, ev, ack, { what: 'silence-ack', here: at === 'here' });  // the train's end, as one reaction left on the line
          }).then(ended, ended);
        }
        return chain;
      },
    };
  }
  // The mouth never gates dispatch: canMark reads the mouth's room, so callers use the last verdict per chat (else "a
  // mouth exists"); the probe runs in the background and corrects the next line.
  const verdicts = new Map(), probes = new Map();
  try { for (const [k, v] of Object.entries(verdictStore?.load?.() ?? {})) if (typeof v === 'boolean') verdicts.set(k, v); } catch {}
  const markKey = (to, ev) => String(ev.chatId);   // the mouth's room is a fact of the chat, not of the being
  function probeMark(to, ev) {
    const k = markKey(to, ev);
    if (!probes.has(k)) probes.set(k, canMark(to, ev).then((v) => { if (verdicts.get(k) !== v) { verdicts.set(k, v); try { verdictStore?.save?.(Object.fromEntries(verdicts)); } catch {} } return v; }).finally(() => probes.delete(k)));
    return probes.get(k);
  }
  function canMarkNow(to, ev) {
    probeMark(to, ev);
    const k = markKey(to, ev);
    return verdicts.has(k) ? verdicts.get(k) : outbound(to, ev.chatId).reacts() === true;
  }
  // `refused` resolves only if the line cannot carry the train (the probe says so, or placing it failed); it is off by then.
  function train(to, ev) {
    // A reaction's target gets its mark from the mouth alone: from the holding account it would replace the reaction that
    // account's person just made.
    const r = receipt(to, ev, TRAIN_EMOJI, { what: 'train', wait: TRAIN_COPY_WAIT_MS, handover: ev.kind !== 'reaction', frames: thinkingFrames });
    r.refused = new Promise((resolve) => {
      const refuse = (ok) => { if (!ok) { r.off(true); resolve(); } };
      probeMark(to, ev).then(refuse);
      r.landed.then(refuse);
    });
    return r;
  }
  // May the train go on this chat's lines (makeOutbound canMark)? gating.decide takes it for `emoji`.
  async function canMark(to, ev) {
    try { return (await outbound(to, ev.chatId).canMark()) === true; }
    catch (e) { note(`train ${to}/${ev.chatId}: could not tell whether a mark can be placed here — ${e?.message ?? e}`); return false; }
  }

  // Weaves a message into the turn streaming on this key, so one reply answers both. Only ccode exports `steer`'s
  // inject; other brains queue. TRUE: handed over; the caller must open no placeholder or reply. FALSE: nothing
  // happened, queue it. The pool's `steer` never runs a turn as a fallback.
  // A handed line the turn ends without taking is not lost: the CLI runs it as a turn of its own
  // (spine.wakeOnBackground posts it).
  // TRUE does not mean taken: handed.ack says that, maybe only at the turn's end, and this runs on the node-wide inbound
  // pump, so it is not awaited.
  // ack:false for a relayed turn: its event has no msgId to react on. human: the line opens an ambient turn's train.
  const took = (line) => { const i = steerLedger.indexOf(line); if (i >= 0) steerLedger.splice(i, 1); };
  // Consumes from the ledger the ids of the lines `texts` are; a text with no line there is skipped.
  function steeredIds(to, chatId, texts) {
    const ids = [];
    for (const text of texts) {
      const i = steerLedger.findLastIndex((l) => l.to === to && l.chatId === chatId && l.text.trim() === String(text).trim());  // newest first: a stale entry must not take a later identical line's id
      if (i >= 0) ids.push(steerLedger.splice(i, 1)[0].id);
    }
    return ids;
  }
  async function steerLiveTurn({ to, ev, turnKey, ack = true, human = false }) {
    const live = liveTurnBy.get(turnKey);
    if (!live) return false;                          // nothing streaming on this key to steer
    if (typeof brain.steer !== 'function' || typeof brain.allowNewInput !== 'function') return false;
    const allow = await admitsNewInput(to, ev, live);
    if (!allow) return false;

    // ✍️ before the steer is attempted. Never awaited (the lookup may wait for the mouth's copy; this is the chat's
    // lane); the 👍 awaits it, to land second. A line already marked gets no ✍️ over that mark.
    const receipt = ack && !lines.has(lineOf(ev)) ? placeReaction(to, ev, RECEIPT_EMOJI) : null;

    const who = ev.senderName ?? ev.senderId ?? '?';
    let handed = false;
    try { handed = await brain.steer(to, ev); }
    catch (e) {
      note(`steer FAILED ${to}/${ev.chatId}: the brain threw handing ${who}'s message to the live turn — ${e?.message ?? e}; queueing it instead`);
      return false;
    }
    // Nothing handed over: the caller queues.
    if (!handed) { note(`steer FAILED ${to}/${ev.chatId}: nothing was handed to the live turn for ${who}'s message — queueing it instead`); return false; }
    // Handed over, not yet ingested.
    note(`steer ${to}/${ev.chatId}: handed ${who}'s message to the live turn (allow_new_input=${allow})`);
    if (human) live.out?.begin?.();
    const handedLine = ev.msgId != null ? { to, chatId: ev.chatId, text: ev.line ?? ev.body ?? '', id: ev.msgId } : null;
    if (handedLine) { steerLedger.push(handedLine); if (steerLedger.length > STEER_LEDGER_MAX) steerLedger.shift(); }

    // 👍 only on the CLI's own evidence: handed.ack settles from CLI events, never a clock. Not awaited (see above).
    // A `steer` that answers a bare true carries no evidence, so no 👍.
    const steer = { ev, settled: false };   // a steered line a silent turn answered gets the ack too (answerSilence)
    const evidence = handed?.ack;
    if (typeof evidence?.then === 'function' && !ack) evidence.then((r) => { if (r?.ok) took(handedLine); }, () => {});
    if (ack && typeof evidence?.then === 'function') {
      evidence.then(async (r) => {
        if (r?.ok) {
          took(handedLine);
          if (handedLine) live.out?.answers?.([handedLine.id]);
          (live.steered ??= []).push(steer);  // the reply being written answers this line too
          note(`steer ${to}/${ev.chatId}: the model took the steered message — placing the ${STEER_ACK_EMOJI}`);
          await receipt;
          await lines.get(lineOf(ev))?.gone;
          await placeReaction(to, ev, STEER_ACK_EMOJI);
          if (steer) { steer.settled = true; if (live.silenceAck) await placeReaction(to, ev, live.silenceAck, { what: 'silence-ack' }); }
        } else {
          note(`steer NEVER INGESTED ${to}/${ev.chatId}: ${who}'s message was handed to the live turn and the model never took it (${r?.reason ?? 'no reason given'}) — the ${RECEIPT_EMOJI} stands alone; there is no ${STEER_ACK_EMOJI} to place`);
        }
      }).catch((e) => note(`steer-ack ${to}/${ev.chatId}: ${e?.message ?? e}`));
    }
    return true;
  }

  // The same rule for a `@being.node` target on another node: the origin knows a relay is in flight (mesh.mjs), so no
  // new wire frame is needed. TRUE: forward the line, open no second placeholder and no 👍. Safe if the responder
  // queues instead: its reply posts fresh in the origin chat.
  async function steerRelayedTurn({ to, ev, live }) {
    const allow = await admitsNewInput(to, ev, live);
    if (!allow) return false;
    note(`steer ${to}/${ev.chatId}: forwarded ${ev.senderName ?? ev.senderId ?? '?'}'s message into the relay already in flight — no second placeholder (allow_new_input=${allow})`);
    return true;
  }

  return {
    // serial(key, fn): the FIFO itself
    serial: turnBy,
    // returns how many turns were already on this key: the queued placeholder's "N ahead"
    bump: bumpTrain,
    drop: dropTrain,
    // [[convKey, in-flight+queued], …] for the restart drain (spine.mjs). Queued turns count: their placeholder is open.
    busy: () => [...trains],
    whenIdle: () => (trains.size ? new Promise((resolve) => idleWaiters.push(resolve)) : Promise.resolve()),   // resolves once no turn is in flight or queued
    keyOf,
    // the live-turn register: set as the turn body's first act, cleared in the same `finally` that drops the train
    setLive: (key, live) => { liveTurnBy.set(key, live); },
    liveOf: (key) => liveTurnBy.get(key),
    clearLive: (key) => { liveTurnBy.delete(key); for (const resolve of liveEnds.get(key) ?? []) resolve(); liveEnds.delete(key); },
    // Resolves when the turn live on this key ends (at once when none is): what a line steered into it waits for.
    whenLiveEnds: (key) => (liveTurnBy.has(key) ? new Promise((resolve) => liveEnds.set(key, [...(liveEnds.get(key) ?? []), resolve])) : Promise.resolve()),
    // The ack a silent turn leaves (dispatch.silence_ack): null = off. Its steered lines get it once their own 👍 is down.
    silenceAck: () => { const e = silenceAck(); return typeof e === 'string' && e.trim() && e.trim().toLowerCase() !== 'off' ? e.trim() : null; },
    answerSilence: async (key, to, emoji) => {
      const live = liveTurnBy.get(key);
      if (!live) return;
      live.silenceAck = emoji;
      await Promise.all((live.steered ?? []).filter((s) => s.settled).map((s) => placeReaction(to, s.ev, emoji, { what: 'silence-ack' })));
    },
    steerLiveTurn,
    steeredIds,
    steerRelayedTurn,
    receipt,
    train,
    canMark,
    canMarkNow,
  };
}
