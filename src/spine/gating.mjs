// gating.mjs — the §2c gating service: resolve a being's per-CONVERSATION policy
// (its mode, read from conversations.yaml — the per-conversation home, operator
// 2026-06-30) and turn it into the loop's decisions. The
// mode→decision LOGIC is the kept, test-locked auto-mode.mjs; this service only
// resolves WHICH mode/policy applies and packages the per-message decision:
//
//   decide(being, ev, mention?, { denied?, bot? }) -> { mode, receives, mayReply, quiet? }   (ONE conv-state read)
//   surfaces(decision, replyText, { failed? })-> boolean    POST-brain: mayReply + the 'on'/quiet '...' silence cosmetic; a failure always surfaces
//
// `mode` resolves down ONE chain, most specific first (operator 2026-07-25):
//   config.yaml         closed_chats.<surface>.<id>   'off' for every being (closed-chats.mjs)
//   conversations.yaml  <conv>.agents.<name>.mode   per-conversation override (an alias room's own first)
//   conversations.yaml  <conv>.<name>.mode          per-conversation block    (getBeing reads both)
//   config.yaml         agents.<name>.mode          the AGENT's own default
//   config.yaml         dispatch.auto_default_mode  node-wide, every being (legacy whatsapp.auto_e_default)
//   built-in            'mention'
// `send_to_egpt: always` (a context turn that never replies) is RETIRED (operator 2026-10-23):
// a being runs only when it may reply; `accum` hands it the context instead. The
// absolute kill is dispatch.auto_paused (legacy whatsapp.auto_e_paused). The routing globals
// moved OUT of the whatsapp transport block into `dispatch:` (operator 2026-06-25 —
// E is a sibling, not a network); the whatsapp.* reads stay as back-compat fallbacks
// so an un-migrated config is a no-op. The old config.auto_modes route is GONE —
// modes live in the agents registry + conversations.yaml.
import { getBeing } from '../conversations-state.mjs';
import { receives, replyAllowed, mayEmitChat, isSilenceReply, isAutoMode, DEFAULT_AUTO_MODE } from '../auto-mode.mjs';
import { beeperBlockOf } from '../tools/config-io.mjs';
import { closedChat } from './closed-chats.mjs';

// The mode an agent takes when its conversation says nothing. PER-AGENT FIRST (operator
// 2026-07-25: "better to have in config.yaml the configuration per agent on its mode"): an
// agent may declare its own default as `agents.<name>.mode` in the SAME registry entry that
// already carries its configuration/handles/relay_channel — that is what lets @don be
// mention-direct while @e is mention in the very same chat. Keyed lowercase, boot's own
// convention for that map. Below it (phase 2, operator 2026-08-14: "remove the concept of
// siblings" — every being's un-configured default gate resolves the SAME way now, no more
// being === defaultKey branch): the node's dispatch.auto_default_mode (legacy
// whatsapp.auto_e_default), falling back to DEFAULT_AUTO_MODE ('mention') when that's also
// unset — which is today's ultimate fallback for every being anyway, so this is a no-op for
// a node that never configured auto_default_mode.
//
// THE MODE A BEING RUNS UNDER, and which tier set it: the conversation's own mode when it names a
// real one, else that ladder. Exported (operator 2026-09-24) so the room's config.readonly.yaml
// states the mode decide() uses, and where it came from, without a second copy of this order.
// `bv` is getBeing's view of the conversation (`.mode`, and `.surface`/`.chatId` for closed_chats), null for "none".
export function resolveMode(bv, being, c = {}) {
  if (closedChat(c, bv?.surface, bv?.chatId)) return { mode: 'off', source: 'closed' };
  if (isAutoMode(bv?.mode)) return { mode: bv.mode, source: 'conversation' };
  const own = c.agents?.[String(being ?? '').toLowerCase()]?.mode;
  if (isAutoMode(own)) return { mode: own, source: 'agent' };
  const def = c.dispatch?.auto_default_mode ?? c.whatsapp?.auto_e_default;
  return isAutoMode(def) ? { mode: def, source: 'node' } : { mode: DEFAULT_AUTO_MODE, source: 'default' };
}

// Is side group `chatId` still read by a human? true | false (DEFINITE: the GET 404'd, or the roster
// holds only our mouth accounts) | null (unknown — keep using it). The operator counts as a human; a
// mouth is any config.beeper phone other than the primary's. Shared by /join and the automatic group.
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

// sideGroupFor(ev, { create }) → the chat a reply here goes to instead (a chat id, or a function that
// makes it, for sender.open to call), false = withhold it, null = in place (commands.autoSideGroup:
// reply_in_side_group, operator 2026-10-18). Absent → always in place. A /split takes no reply of its
// parent's: it is another thread (operator 2026-11-20; the 2026-10-31 tunnel is gone).
// seedOf(ev) → { agents: { <being>: block }, … } a brand-new conversation is seeded with (boot: the stranger rule), or null.
export function createGating({ getConfig = () => ({}), loadState = null, seedOf = null, sideGroupFor = null } = {}) {
  const cfg = () => getConfig() ?? {};

  // The single per-target decision. ONE conversations.yaml read resolves the being's mode here. `mention` is passed
  // explicitly by the loop (it's the ROUTED being's mention — a sibling routed by its own @name
  // is mentioned for ITS gate, not @e's); default to ev.mention for direct callers.
  // `side`: this one turn replies in the chat's side group (/side), whatever reply_in_side_group says.
  // `denied` is the router's allowed_users answer for this target (router.resolve): a denied
  // sender is recorded but runs no turn, in any mode. A human reaction to a being's post follows the mode (operator 2026-12-04, reversing 2026-11-01).
  // `bot`: the line is not a human's (the spine's isHumanTurn). With dispatch.bot_quiet (default on) its
  // turn is `quiet`: no ⏳ train, posted once whole, its '…' never shown, in any mode (operator 2026-10-31).
  // So is a human's 'on' line that does not address the being (operator 2026-11-02): `unaddressed`.
  // `emoji`: dispatch.thinking_train is not 'bubble' AND the chat's mouth can mark a line here
  // (operator 2026-11-03): no ⏳ in any mode, the line carries 👾/🤔 instead. Else the turn is bubble's.
  // `reacts`: () => Promise<boolean>, the spine's answer for this chat (turns.canMark), asked only then.
  // `addressed`, with it: a human's line addresses the being (a wake is no line).
  async function decide(being, ev, mention = ev.mention, { denied = false, bot = false, reacts = null, side = false } = {}) {
    const c = cfg();
    let state = null;
    if (loadState) { try { state = await loadState(); } catch { state = null; } }
    let bv = null;
    if (state) { try { bv = getBeing(state, ev.surface, ev.chatId, being); } catch { bv = null; } }
    if (!bv) bv = seedOf?.(ev)?.agents?.[being] ?? null;   // no entry yet: the block its seed will write
    let { mode } = resolveMode(bv, being, c);
    // A line may bring its own mode (ev.lineMode: a chatbox's support line is accum while the visitor's lines stay as the
    // conversation has them). The same modes and gates: it never opens what the conversation closes (off, mute).
    if (ev.lineMode && isAutoMode(ev.lineMode) && mode !== 'off' && mode !== 'mute') mode = ev.lineMode;
    const paused = !!(c.dispatch?.auto_paused ?? c.whatsapp?.auto_e_paused);
    // A reaction is passive: it never addresses a being, whoever's post it is on (operator 2026-12-04).
    const gate = ev.kind === 'reaction' ? {} : (mention ?? {});
    const allowed = replyAllowed(mode, gate);
    const addressed = replyAllowed('mention', gate);
    // SILENT being (agents.<name>.silent, the moderator): wakes only on a stranger's line — never the owner's, a being's, the mouth's or a reaction.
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

  // POST-brain surfacing: the reply surfaces when mayReply held AND it isn't an
  // 'on'-mode '...' silence (E free to post but declining to add noise — recorded,
  // not surfaced). Every other mode is already fully decided by mayReply.
  // With the emoji train a silence is never posted, addressed or not (operator 2026-12-04, reversing 2026-11-03):
  // the reaction train on the line already showed the turn ran.
  // A FAILED turn always surfaces, in every mode (operator 2026-11-04: "if there's a failure it has to be loud"):
  // the engine's flag, or no text at all. Only a '…' is a silence.
  function surfaces(decision, replyText, { failed = false } = {}) {
    if (!decision?.mayReply) return false;
    if (decision.silent) return !failed && !!String(replyText ?? '').trim();   // its limbs may run; its words are never posted (spine)
    if (failed || !String(replyText ?? '').trim()) return true;
    // 'auto' gates like 'on' — its free-post silence ('…') is likewise recorded, not surfaced. So is a quiet turn's, in any mode.
    return !((decision.mode === 'on' || decision.mode === 'auto' || decision.quiet || decision.emoji) && isSilenceReply(replyText));
  }

  return { decide, surfaces };
}
