// turn-signal.mjs — what a person sees between their line and the answer: marks on the line, or the ⏳ bubble, and the
// app doors' working row. The choice is made here; sender.mjs draws the bubble and turns.mjs places the reactions.
import { isSilenceReply } from '../auto-mode.mjs';

// An ambient 'on' turn still running this long opens its ⏳.
const AMBIENT_OPEN_MS = 10_000;
// Text that is still a polite silence, or the start of one ('.', '..').
export const silentSoFar = (t) => isSilenceReply(t) || isSilenceReply(`${String(t ?? '').trim()}...`);

// Marks on the line (the emoji train) rather than the bubble? gating.decide puts the answer on the decision as `emoji`.
// reacts: () => Promise<boolean>, whether the chat can carry a mark; asked only when a reply may follow.
export async function chooseMarks({ train, silent, mayReply, reacts }) {
  if (silent || train === 'bubble' || !mayReply || !reacts) return false;
  try { return (await reacts()) === true; } catch { return false; }
}

// A turn that opens no ⏳ before it has words, and posts its reply whole.
export const whole = (d) => !!(d.quiet || d.emoji);

// A turn taken over after a restart: the doors' row, only where its line can carry no mark. say(state).
export function adoptedSignal({ turns, transcript, conv, id, train }) {
  const marked = conv && train !== 'bubble' && turns.canMarkNow(conv.being, conv);
  return (state) => { if (conv && !marked) void transcript.turn(conv, { being: conv.being, id, state }); };
}

/**
 * createTurnSignals(deps) -> { reactsOn(to, ev), signalOf(to, ev, d, { marks }) }
 *   turns      the node's createTurns (train, receipt, canMark, silenceAck)
 *   transcript turn(ev, …) feeds the doors' working row
 *   humanTurn  (ev) => is this line a person's
 */
export function createTurnSignals({ turns, transcript, humanTurn, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn }) {
  let turnIds = 0;
  const reactsOn = (to, ev) => () => (turns.canMarkNow ?? turns.canMark)?.(to, ev) ?? false;

  // One line's signal under decision `d`. marks: the ones already on the lines this turn answers (a dwell's burst);
  // absent, the turn marks its own line.
  function signalOf(to, ev, d, { marks = null } = {}) {
    const human = humanTurn(ev);
    let placed = marks ?? [];
    let out = null, row = null, opening = null, working = false, ahead = 0, running = false, replied = false;
    // A turn whose stimulus carries no mark (a background wake, some reactions, a person's unaddressed line that
    // refused it): the ⏳ stands in once the model uses a tool or has run AMBIENT_OPEN_MS. Not at once: a posted
    // bubble cannot be taken back, and the turn may end silent.
    let standIn = false;
    const reaction = ev.kind === 'reaction';
    // A reaction's msgId is its target. Only a being's own message is marked: a mark on anyone else's can reach another
    // node as a person's reaction, wake it there and be answered with a mark.
    const markable = !reaction || !!ev.mention?.replyToBot;
    const openLater = () => { opening ??= setTimeoutFn(() => out.begin?.(), AMBIENT_OPEN_MS); };
    function stand() {
      standIn = true;
      out.allowBubble?.();
      openRow();
      if (running) openLater();
    }

    // No door row for a turn that opens no ⏳.
    function openRow() {
      if (d.silent || (whole(d) && !standIn)) return;
      const id = ++turnIds;
      row = (state) => { void transcript.turn?.(ev, { being: to, id, state, ahead }); };
      row(ahead > 0 && !running ? 'queued' : 'working');
    }

    // The mark did not go on: a person's addressed line gets the ⏳ and is from here a bubble line, like the chat's next ones.
    function refused() {
      if (replied || working || !out?.allowBubble) return;
      if (reaction || (human && d.unaddressed)) return stand();
      if (d.quiet || !out.allowBubble()) return;
      d.emoji = false;
      out.begin();
      openRow();
    }

    // The emoji train on a human's line, else ✍️ on a human's unaddressed 'on' line. None in a side group.
    function arrived() {
      if (d.replyChatId != null || !markable) return placed;
      const m = !d.emoji ? (d.unaddressed && !reaction ? turns.receipt?.(to, ev) : null)
        : (human || ev.relay?.kind === 'friend') && ev.msgId != null ? turns.train?.(to, ev) : null;
      if (m) {
        placed = [m];
        if (m.refused) m.refused.then(refused);
        else m.landed?.then((ok) => { if (!ok) refused(); });
      }
      return placed;
    }

    return {
      arrived,
      // The line's turn joins the queue, `ahead` turns in front. open(style) makes the sender's handle.
      queued(open, inFront) {
        ahead = inFront;
        out = open({ queued: ahead > 0, queuedAhead: ahead, ambient: whole(d) || (d.mode === 'on' && !human), whole: !!d.emoji, hideSilence: d.mode === 'on' });
        if (!marks) arrived();
        else for (const m of marks) m.refused?.then(refused);
        const bare = reaction ? !(d.emoji && markable) && !d.silent : !!d.emoji && !d.quiet && ev.msgId == null;
        if (bare && d.replyChatId == null) stand(); else openRow();
        return out;
      },
      // The turn has the conversation: the queued ⏳ and row go live.
      started(queued) {
        running = true;
        out.activate?.();
        if (queued) row?.('working');
        if (standIn || (d.mode === 'on' && !human && !whole(d))) openLater();
      },
      // The line goes to the model.
      working() { for (const m of placed) m.started(); },
      // The model is done: nothing is opened after this.
      replied() { replied = true; },
      toolUse() { if (!whole(d) || standIn) out.begin?.(); },
      // Streamed text. The first words of a whole turn take the marks off (for every turn on the line) and open the
      // bubble. prose: hides action lines.
      text(partial, raw, prose) {
        if (whole(d) && !working) {
          if (silentSoFar(prose(raw))) return;
          working = true;
          for (const m of placed) m.off(true);
        }
        if (!d.silent) out.update(prose(partial));
      },
      // How a line steered into the live turn is signalled: ✍️/👍, and whether it opens that turn's bubble.
      // A person's line is acked addressed or not; a silent being never shows it took one.
      steering: { human: human && !whole(d), ack: !d.silent && ((human && !reaction) || !d.quiet) },
      // The answer is out, the limbs not yet run: the marks come off, a polite silence leaving its ack. Awaited only
      // for limbs (one reaction per account per message): a mark waiting for the mouth's copy must not hold the turn.
      async answered({ turnKey, limbs, silence }) {
        const ack = d.emoji && !limbs && silence ? turns.silenceAck?.() ?? null : null;
        // No ack left on a reaction's target: it would read as the being liking that message.
        const off = Promise.all(placed.map((m) => m.off(limbs, reaction ? null : ack)));
        if (ack && placed.length) await turns.answerSilence?.(turnKey, to, ack);
        if (limbs) await off;
      },
      // The turn threw. The brain failing: the failure line; a delivery fault after its reply: ❌.
      async failed(e, answered) {
        replied = true;
        if (d.silent) return;
        const why = e?.message ?? String(e);
        try { await (answered ? out.fail?.(e) : out.finish({ text: '', failed: true, error: why, failReason: why })); } catch { /* best effort */ }
      },
      // Every exit.
      done() {
        replied = true;
        if (opening) clearTimeoutFn(opening);
        for (const m of placed) m.off();
        row?.('done');
      },
    };
  }

  return { reactsOn, signalOf };
}
