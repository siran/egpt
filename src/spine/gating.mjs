// gating.mjs — a being's per-conversation policy: which mode it runs under in a chat, and what
// that means for one message.
//   decide(being, ev, mention?, opts?)      -> { mode, receives, mayReply, quiet?, … }
//   surfaces(decision, replyText, opts?)    -> boolean, after the brain: is the reply posted?
// The mode → decision rules live in auto-mode.mjs. Mode resolves most specific first:
//   config.yaml         closed_chats.<surface>.<id>   'off' for every being
//   conversations.yaml  <conv>.agents.<name>.mode     (an alias room's own first)
//   conversations.yaml  <conv>.<name>.mode
//   config.yaml         agents.<name>.mode
//   config.yaml         dispatch.auto_default_mode    (fallback whatsapp.auto_e_default)
//   built-in            'mention'
// dispatch.auto_paused (fallback whatsapp.auto_e_paused) stops all replies.
import { getBeing } from '../conversations-state.mjs';
import { receives, replyAllowed, mayEmitChat, isSilenceReply, isAutoMode, DEFAULT_AUTO_MODE } from '../auto-mode.mjs';
import { beeperBlockOf } from '../tools/config-io.mjs';
import { closedChat } from './closed-chats.mjs';

// The mode a being runs under in a conversation, and which tier set it. `bv` is getBeing's view
// of the conversation (`.mode`, and `.surface`/`.chatId` for closed_chats), or null.
export function resolveMode(bv, being, c = {}) {
  if (closedChat(c, bv?.surface, bv?.chatId)) return { mode: 'off', source: 'closed' };
  if (isAutoMode(bv?.mode)) return { mode: bv.mode, source: 'conversation' };
  const own = c.agents?.[String(being ?? '').toLowerCase()]?.mode;
  if (isAutoMode(own)) return { mode: own, source: 'agent' };
  const def = c.dispatch?.auto_default_mode ?? c.whatsapp?.auto_e_default;
  return isAutoMode(def) ? { mode: def, source: 'node' } : { mode: DEFAULT_AUTO_MODE, source: 'default' };
}

// Is side group `chatId` still read by a human? false only when certain (the GET 404'd, or the
// roster holds only our mouth accounts); null = unknown, keep using it. The operator counts as a
// human; a mouth is any config.beeper phone other than the primary's.
export async function superChannelAlive(chatId, { chatRaw, config = {} }) {
  const raw = await chatRaw(chatId);
  if (raw === false) return false;
  const items = raw?.participants?.items;
  if (!Array.isArray(items)) return null;
  const digits = (v) => String(v ?? '').replace(/\D/g, '');
  const beeper = beeperBlockOf(config);
  const operator = digits(beeper?.primary?.phone);
  const mouths = new Set(Object.values(beeper ?? {}).map((a) => digits(a?.phone)).filter((d) => d && d !== operator));
  return items.some((p) => !mouths.has(digits(p?.phoneNumber)));
}

// sideGroupFor(ev, opts) → the chat a reply here goes to instead (a chat id, or a function that
// makes it, for sender.open to call), false = withhold it, null = in place. Absent → in place.
// seedOf(ev) → { agents: { <being>: block }, … } a brand-new conversation is seeded with, or null.
export function createGating({ getConfig = () => ({}), loadState = null, seedOf = null, sideGroupFor = null } = {}) {
  const cfg = () => getConfig() ?? {};

  // `mention` is the routed being's own mention. `opts`:
  //   denied     the sender is not in allowed_users: recorded, but no turn in any mode
  //   bot        the line is not a human's: with dispatch.bot_quiet (default on) the turn is
  //              `quiet` (no ⏳ train, posted once whole, '…' never shown). So is a human's 'on'
  //              line that does not address the being (`unaddressed`)
  //   side       this one turn replies in the chat's side group (/side)
  //   reacts     () => Promise<boolean>: can the chat's mouth mark a line? Then, unless
  //              dispatch.thinking_train is 'bubble', the turn is `emoji`: the line carries
  //              reactions instead of a ⏳. `addressed` is set when a human's line names the being
  async function decide(being, ev, mention = ev.mention, { denied = false, bot = false, reacts = null, side = false } = {}) {
    const c = cfg();
    let state = null;
    if (loadState) { try { state = await loadState(); } catch { state = null; } }
    let bv = null;
    if (state) { try { bv = getBeing(state, ev.surface, ev.chatId, being); } catch { bv = null; } }
    if (!bv) bv = seedOf?.(ev)?.agents?.[being] ?? null;   // no entry yet: the block its seed will write
    let { mode } = resolveMode(bv, being, c);
    // A line may bring its own mode (ev.lineMode); it never opens what the conversation closes (off, mute).
    if (ev.lineMode && isAutoMode(ev.lineMode) && mode !== 'off' && mode !== 'mute') mode = ev.lineMode;
    const paused = !!(c.dispatch?.auto_paused ?? c.whatsapp?.auto_e_paused);
    // A reaction never addresses a being, whoever's post it is on.
    const gate = ev.kind === 'reaction' ? {} : (mention ?? {});
    const allowed = replyAllowed(mode, gate);
    const addressed = replyAllowed('mention', gate);
    // A silent being (agents.<name>.silent) wakes only on a stranger's line.
    const silent = c.agents?.[String(being ?? '').toLowerCase()]?.silent === true;
    const skipLine = silent && (bot || ev.authorized || ev.isSender || ev.kind === 'reaction');
    let mayReply = !denied && !skipLine && mayEmitChat({ paused, mode, replyAllowed: allowed, isReaction: ev.kind === 'reaction' });
    // Not asked for a backlog read or the operator's own line in an auto chat: no reply follows either.
    let replyChatId = null;
    if (mayReply && !silent && sideGroupFor && !ev.backlog && !(mode === 'auto' && ev.isSender)) {
      let at = null;
      // An addressed reply makes the group now; an unaddressed one (on/auto) once it has something to post.
      try { at = await sideGroupFor(ev, { create: addressed, once: side }); } catch { at = false; }
      if (at === false) mayReply = false;
      else if (at) replyChatId = at;
    }
    const unaddressed = !silent && !bot && mode === 'on' && !addressed;
    const quiet = silent || (bot ? c.dispatch?.bot_quiet !== false : unaddressed);
    let emoji = !silent && c.dispatch?.thinking_train !== 'bubble' && mayReply && !!reacts;
    if (emoji) { try { emoji = (await reacts()) === true; } catch { emoji = false; } }
    const direct = emoji && !bot && addressed && ev.msgId != null;
    return { mode, receives: receives(mode), mayReply, ...(replyChatId ? { replyChatId } : {}), ...(silent ? { silent } : {}), ...(quiet ? { quiet } : {}), ...(unaddressed ? { unaddressed } : {}), ...(emoji ? { emoji } : {}), ...(direct ? { addressed: true } : {}) };
  }

  // After the brain: does the reply get posted? A '…' in on/auto mode, or in a quiet or emoji
  // turn, is recorded but not posted. A failed turn (flag, or no text) always surfaces: a
  // failure has to be loud.
  function surfaces(decision, replyText, { failed = false } = {}) {
    if (!decision?.mayReply) return false;
    if (decision.silent) return !failed && !!String(replyText ?? '').trim();   // its limbs may run; the spine never posts its words
    if (failed || !String(replyText ?? '').trim()) return true;
    // 'auto' gates like 'on'.
    return !((decision.mode === 'on' || decision.mode === 'auto' || decision.quiet || decision.emoji) && isSilenceReply(replyText));
  }

  return { decide, surfaces };
}
