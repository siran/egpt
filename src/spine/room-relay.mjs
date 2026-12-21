// room-relay.mjs — the §Phase-4 room brain-member fan-out (design B: re-entry).
//
// A room (a conversation) holds members[] (src/room-core.mjs); a `brain` member is a
// Chrome tab driven by a web-brain adapter (config/brains/*-cdp.mjs). This service
// delivers a RECEIVED room message to each brain member whose MODE admits it, relays
// the message through the member's adapter + streamFromTab, streams the reply into the
// room, and — the crux of design B — RE-ENTERS that finalized reply as a synthetic
// inbound event so it naturally reaches the OTHER brain members AND the persona E (each
// per its own mode). The synthetic carries `from.fromMember` = { id, kind } of the producing
// member, which (a) classifies a BRAIN member's reply NON-human to the guard so it is counted
// EXACTLY ONCE at the spine's chokepoint (never here), and (b) stops the relay feeding a turn
// back to its own author.
//
// The loop is bounded by the ONE guard: each re-entered brain reply is a non-human turn, so a
// two-brain room answering itself trips loop_guard.inbound.turns and `blocked()` short-circuits the
// fan-out. This service NEVER counts and NEVER logs the transcript — the re-entry does both
// once, at the chokepoint (spine.mjs), which is what keeps "count/log exactly once" honest.
//
// A CHAT MEMBER (operator 2026-08-29: *"implement wa-group membership … a room works as a
// communication tunnel between groups, since whatever is said in the room is fanned out to
// members, this also includes under the same open umbrella members like chatgpt tabs"*). A
// `wa-group` member is a WhatsApp group INVITED into the room (`/members add group <chatId>`);
// several groups may join one room. It is fanned out to by the same loop, gated by the same
// admits(), from the same roster — only the DELIVERY differs: a plain send to that group's OWN
// chat id (m.id) instead of an injection into a CDP tab.
//
// AND THE TUNNEL RUNS THROUGH THE ROOM (operator 2026-08-31: *"if there is nobody connected in
// the shell to a room, fanning out is to write on their transcript. an advanced feature is what
// it does now, that is shows the messages that arrived to the group/room while you were absent.
// a delivery IS a turn then, so that the group can trigger the room's agents. i want precisely
// for the group to trigger acim's E, which has been doing good work."*). A message arriving in an
// invited group used to be delivered from the GROUP's own fan-out (the reverse lookup handed this
// service the room's members) and merely LOGGED into the room, so the room's own agents were
// never woken by it — the tunnel was one-directional in effect. It is RE-ENTERED into the room
// now, addressed at `room/<name>`, through the SAME `reenter` a brain member's reply already
// travels. The room becomes an ordinary turn, and everything follows from that:
//   · the ingestion chokepoint writes the room's ONE transcript record (so this service is back
//     to never logging — the logRoomTranscript seam and its second writer are gone);
//   · the room's AGENTS run per their own mode, exactly as for any other message in the room —
//     which is the whole ask;
//   · the room's own fan-out — this same loop, one level down — delivers to the OTHER groups and
//     the brain tabs. Delivery happens ONCE, from the room, never twice from both ends (which is
//     why the reverse lookup no longer concatenates the room's members into the GROUP's roster:
//     boot.mjs createMemberResolver).
//
// A chatbox's TEAM TOPIC (a tg-group member of an `http` conversation) is a VIEW, not an invited group with a
// conversation of its own: spine.mjs asks `viewOf` before anything registers or records the chat, and its line
// goes through this same tunnel into that conversation only (one record, the widget, its being per its mode).
//
// LOOP SAFETY — four locks, none of which is the guard (the guard BOUNDS a runaway; it does not
// make the design correct):
//   1. SELF-ECHO. The origin is skipped by IDENTITY, read two ways: `m.id === ev.chatId` when the
//      member IS this conversation, and `ev.fromMember.id === m.id` when this turn is that
//      member's line re-addressed into the room. A group never gets its own line handed back.
//   2. TWO GROUPS PING-PONGING. B's copy is one of OUR OWN sends, and the bridge drops its echo
//      by exact (chat, id) after waiting out the in-flight confirm (beeper.mjs wasSentByUs /
//      _awaitSends) — it never becomes an inbound at all, so there is no second turn to fan back.
//      Should one ever escape that gate it carries this node's structural signature, and the
//      synthetic carries `fromNode` across the re-addressing (identity has already RENDERED the
//      invisible frame away, so the fact cannot be re-read from the body) — non-human all the way
//      through the tunnel, counted rather than resetting, and the guard bounds it.
//   3. ONE HOP. A turn this service already re-entered is never tunnelled onward (`!ev.fromMember`
//      below) — so the chain is finite in the module that takes the hop. The reverse lookup ALSO
//      declines to run for surface `room` (boot.mjs createMemberResolver), because a tunnel starts
//      at a surface chat and ends in a room; two rooms listing each other therefore cannot chain
//      even before this lock is reached.
//   4. AN AGENT'S OWN REPLY re-triggering itself — `ev.fromMember.id === m.id`, the pre-existing
//      skip, unchanged.
//
// Everything external is injected so the whole fan-out is exercisable against fakes (no live
// Chrome, no socket): resolveMembers (the room roster), adapterOf (the driver module),
// streamFromTab (the CDP relay engine), openStream (the member-stamped sender).
import { foldName } from '../bridges/app-devices.mjs';
import { CHAT_MEMBER_KINDS } from '../room-core.mjs';

export function createRoomRelay({
  resolveMembers,   // (surface, chatId) => Promise<member[]> — the room's members[] (room-core)
  adapterOf,        // (adapterName) => Promise<{ injectScript, pollScript }|null> — the web-brain driver
  streamFromTab,    // ({ targetId, injectScript, pollScript, onUpdate }, ev) => Promise<text> — CDP engine (fake in tests); ev picks the room's browser group
  openStream,       // (memberId, chatId, { replyTo, asBeing }) => { update, finish, fail } — member-stamped sender (asBeing: the being's own stamp)
  placeChat = async () => {},   // (chatId): which account holds a member chat nothing has arrived in since boot (boot placeChat)
  activateTarget = async () => {},  // (targetId, ev) => Promise<void> — best-effort tab focus before inject (CDP, fake in tests)
  showsMembers = () => false,       // (chatId) => does this conversation's own chat show its chat members' lines (a chatbox's widget)
  onLog = () => {},
  operatorOf = () => null,          // () => { name, verified(ev) } | null: the operator's name, and whether a line really is his (the label "🤖 <name>:" is a peer's proof of him)
  parentWaitMs = 5000,              // how long a reply waits for the post it answers to be placed (an open connector's group; below)
} = {}) {
  if (typeof resolveMembers !== 'function') throw new Error('createRoomRelay: resolveMembers is required');
  if (typeof adapterOf !== 'function') throw new Error('createRoomRelay: adapterOf is required');
  if (typeof streamFromTab !== 'function') throw new Error('createRoomRelay: streamFromTab is required');
  if (typeof openStream !== 'function') throw new Error('createRoomRelay: openStream is required');

  // AN OPEN CONNECTOR'S GROUP: the being's reply is posted as a Telegram reply to the visitor's post it answers, so a peer node hearing
  // the group can read whose turn it was (bridges/peer-relay.mjs). The post's id is known once fanOut placed it; the reply waits for it
  // (bounded) and goes unlinked when there is none. A chatbox's team topic is left as it was.
  const POSTS_MAX = 500;
  const posts = new Map();   // `${chatId}#${msgId}@${member}` → { done: Promise<id|null>, set(id) }
  const linkable = (ev) => ev?.surface === 'mcp' && ev.msgId != null;
  const postOf = (ev, memberId) => {
    const key = `${ev.chatId}#${ev.msgId}@${memberId}`;
    let slot = posts.get(key);
    if (!slot) {
      slot = {}; slot.done = new Promise((r) => { slot.set = r; });
      posts.set(key, slot);
      if (posts.size > POSTS_MAX) posts.delete(posts.keys().next().value);
    }
    return slot;
  };

  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // ONE REPLY IN FLIGHT PER TAB (operator 2026-09-25: "just make sure no text is lost on
  // replies"). Every room message starts its own fanOut, so two quick ones used to drive one tab
  // at once: the second was typed in while the first reply was still being written, and its send
  // could press the page's Stop. A tab's focus + send + capture now waits for the one before it
  // on that tab, in arrival order; a failed capture releases the tab like a finished one. The
  // post and the re-entry stay OUTSIDE this chain: a re-entered reply fans out to the other
  // members, and a two-brain room would otherwise wait on itself.
  const inFlight = new Map();   // targetId -> the capture holding that tab (settles, never rejects)

  // Does member m's MODE admit event ev? Returns the TEXT to relay, or null when the mode
  // doesn't admit it. muted → never; active → the whole body; mention → only when @<id>
  // addresses it, with the addressing @<id> stripped (so `@chatgpt hello` relays `hello`).
  function admits(m, ev) {
    const body = String(ev.body ?? '');
    if (m.state === 'active') return body;
    if (m.state === 'mention') {
      const at = new RegExp('@' + esc(m.id) + '\\b', 'i');
      if (!at.test(body)) return null;
      return body.replace(new RegExp('@' + esc(m.id) + '\\b', 'ig'), '').replace(/\s{2,}/g, ' ').trim();
    }
    return null;   // muted / off / accum / unknown → nothing reaches it
  }

  // WHO IS SPEAKING, for a delivery into another chat. openStream's first argument is the
  // member-stamped sender's `being` — the label the receiving chat sees beside the 🤖 glyph —
  // so a line tunnelled into another group must carry the ORIGIN's voice, never the receiving
  // group's own chat id. A person's name for a human turn; for a brain member's re-entered
  // reply syntheticOf already set senderName = the member id, so it lands stamped `chatgpt`.
  const speakerOf = (ev) => {
    const name = String(ev.senderName || ev.chatName || ev.chatId || '');
    const op = operatorOf();
    return op?.name && foldName(name) === foldName(op.name) && !op.verified(ev) ? `${name} (visitor)` : name;
  };

  // A synthetic inbound payload ({ body, from }) for a member's reply. from.network = the
  // origin surface (a surface name is a recognized network prefix, so identity.build re-derives
  // the SAME surface + chatId → the same room). msgKey:null → not addressable (like an advice
  // relay). from.fromMember = { id, kind } of the producing member — the ONE provenance the guard
  // and this relay both read, each asking its own question of it: the relay reads the ID (never
  // feed a turn back to its own author), the guard reads the KIND (only a `brain` member's reply
  // is OUR OWN output, hence non-human — see stop-guard.isHumanTurn).
  function syntheticOf(m, ev, body) {
    return {
      body,
      from: {
        network: ev.surface, chatId: ev.chatId, chatName: ev.chatName,
        userId: `brain:${m.id}`, senderName: m.id,
        authorized: false, isSender: false, msgKey: null,
        fromMember: { id: m.id, kind: m.kind },
      },
    };
  }

  const isView = (to) => to.surface === 'http' || to.surface === 'mcp';   // a chatbox's or a public connector's conversation: its team topic / group is a view of it

  // The synthetic that carries an invited group's message INTO the conversation it joined, addressed
  // at that conversation's OWN address `to` ({ surface, chatId, chatName }, boot.mjs
  // createMemberResolver) — for a room `{ network: 'room', chatId: <room name> }`, byte-for-byte the
  // re-addressing boot.mjs's redirectShellToRoom already applies when the console fans prose into
  // the room it has joined, and the very address the retired logRoomTranscript wrote its record
  // to (so the room's transcript.md is the same file it always was); for a chatbox its http: chat.
  // Everything else is the ORIGIN's: the body, and who said it.
  //
  // `authorized`/`isSender` stay FALSE, as they do for a brain reply: a tunnelled line is not the
  // operator commanding THIS node. Otherwise commands.isOperator would read a `/status` typed in
  // the group as an operator command in the room too, and run it a second time.
  //
  // `fromNode` rides along because it CANNOT be re-derived: identity renders the invisible node
  // frame into a legible `<node>` when it first builds the event, so by the time this service
  // holds ev.body the structural signature is gone. Without carrying it, one of our own sends
  // that escaped the bridge's echo gate would read HUMAN inside the room and reset the very
  // counter that has to bound it (lock 2 in the header).
  //
  // A VIEW (a chatbox's team topic, `to.surface === 'http'`) is the exception: the topic has no
  // conversation of its own, so a command an allowed user types there runs ONCE, in the visitor's
  // conversation it tunnels into — nothing runs twice, so the operator's standing is carried.
  const tunnelOf = (to, ev) => ({
    body: ev.body,
    from: {
      network: to.surface, chatId: to.chatId, chatName: to.chatName,
      userId: ev.senderId, senderName: ev.senderName,
      authorized: isView(to) && !!ev.authorized, isSender: isView(to) && !!ev.isSender, msgKey: null,
      // kind is a CHAT member's BY CONSTRUCTION: the reverse lookup that produced tunnelRooms
      // matches only those (boot.mjs createMemberResolver). A person talking, so the guard
      // keeps counting it human — six group messages must not auto-STOP the room they were
      // invited to wake.
      fromMember: { id: ev.chatId, kind: to.member.kind },
      fromNode: ev.fromNode,
      // …AND WHETHER IT WAS SPOKEN (operator 2026-09-12), carried for exactly the reason `fromNode`
      // above and `origin`/`connection` below are: this payload is rebuilt from scratch, so a fact
      // only the BRIDGE could know is destroyed unless it rides across. It is the SAME field, not a
      // second one — identity.build stamps ev.isVoice from `from.isTranscriptFromVoice`, so handing
      // the flag back under its payload name is the re-addressing writing the one key it already
      // read. Re-deriving it downstream from the `(voice transcription, Ns)` marker on the body
      // would be a second source of truth for something the bridge decided at arrival.
      // WITHOUT IT a voice note in an invited wa-group reaches the room as ordinary text: the
      // room's agents' `voice_handles` can never wake there (router.mjs only scans the spoken
      // vocabulary when ev.isVoice), and the room's turn neither airs on the radio nor answers in
      // voice (spine.mjs's two readings of the same flag).
      isTranscriptFromVoice: ev.isVoice,
      // WHERE IT ACTUALLY ARRIVED (operator 2026-08-31). The re-addressing above is right for
      // IDENTITY — the turn runs on the ROOM's thread, warm process, queue and access_level,
      // which is a569ada's whole point and does not change. It is WRONG for GATING, and one
      // live message proved it: `@e` in "perrito traducciones" is Rodz's to answer, so kg's
      // fallback_handle guard sees the peer account present in that GROUP and correctly stays
      // quiet — but the tunnelled copy presents as a room event, a room has no roster, and the
      // guard re-read that as "peer absent" and woke kg's E anyway. ONE message, TWO turns.
      // Same shape for the surface pin: a `surface: shell` agent must not match a message that
      // arrived on WhatsApp just because the tunnel re-addressed it onto surface `room`.
      //
      // It rides the payload for the same reason fromNode does — by the time this service holds
      // ev, the origin address has been replaced, so it cannot be re-derived downstream. It is
      // READ ONLY by the gates that ask "where did this arrive" (src/spine/router.mjs); nothing
      // dispatches, keys or files on it, so identity stays exactly what a569ada made it.
      origin: { surface: ev.surface, chatId: ev.chatId, chatName: ev.chatName },
      // …and WHICH CONNECTION delivered it (operator 2026-09-08), carried for exactly the reason
      // `origin` and `fromNode` above are: the re-addressing has already thrown the fact away and
      // nothing downstream can recover it. Without it a group both accounts are in would tunnel
      // TWICE into the same room with no way to tell the two copies apart — the very double wake
      // the connection gate (src/spine/router.mjs) exists to stop, arriving by the one path that
      // rebuilds the payload. Null on a one-connection node, as everywhere else.
      connection: ev.connection,
    },
  });

  // Re-enter `ev` into each room of `rooms` as a turn of its own (see THE TUNNEL in fanOut).
  async function tunnel(ev, rooms, { blocked = () => false, reenter }) {
    for (const to of rooms) {
      if (blocked()) break;                               // guard tripped — stop tunnelling
      // A chatbox's own chat (the visitor's widget) shows the line too, in the member's name
      // (its roster title, e.g. the team), before the turn it starts can answer it.
      if (showsMembers(to.chatId)) {
        try { await openStream(to.member.title || speakerOf(ev), to.chatId, {}).finish({ text: ev.body }); }
        catch (e) { onLog(`show in '${to.chatId}': ${e?.message ?? e}`); }
      }
      try { await reenter(tunnelOf(to, ev)); }
      catch (e) { onLog(`tunnel '${to.chatId}': ${e?.message ?? e}`); }
    }
  }

  return {
    // A TEAM TOPIC IS A VIEW (operator 2026-11-22): a chat that is a member of a chatbox room (http) is
    // not a conversation. Its line goes into that room ONLY (tunnel, above): the room's one transcript,
    // its widget, its being per its mode — no entry, no folder, no transcript, no turn of the topic's own.
    // Returns the rooms it views (membership wins over any old entry the chat has), [] when it is none.
    async viewOf(ev) {
      if (ev.fromMember) return [];
      try {
        // The reverse lookup ALONE when the resolver has one: resolving the chat's own roster would register it.
        const rooms = resolveMembers.tunnelsOf ? await resolveMembers.tunnelsOf(ev.surface, ev.chatId) : (await resolveMembers(ev.surface, ev.chatId))?.tunnelRooms;
        return (rooms ?? []).filter(isView);
      }
      catch (e) { onLog(`resolveMembers ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`); return []; }
    },
    // Tunnel a view's line into `rooms` (viewOf's). Resolves when the rooms' turns are done.
    view: (ev, rooms, { reenter, blocked } = {}) => tunnel(ev, rooms, { reenter, blocked }),
    // Deliver a received room message to each admitting brain member. `blocked()` (the guard's
    // per-channel stop) short-circuits a channel the counter tripped mid-fan-out — so a runaway
    // multi-brain room halts at loop_guard.inbound.turns. `reenter` = the spine's handleInbound: a member's
    // finalized reply re-enters the pipe (counted once, reaching the others + E). Never throws.
    async fanOut(ev, { blocked = () => false, reenter } = {}) {
      if (ev.lineMode === 'mute') return;   // recorded for the record alone (a connector's transcript line): relayed nowhere
      let members;
      try { members = await resolveMembers(ev.surface, ev.chatId); }
      catch (e) { onLog(`resolveMembers ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`); return; }
      // THE TUNNEL, first: every room this chat was INVITED into hears the message as a turn of
      // its own (see the header). ONE re-entry per room this event tunnels into — not per member
      // delivered to, and independent of any member's admit()/mode, because the room hearing it
      // is about what happened at the origin, not about who received it. The room's ONE transcript
      // record and its agents' wake-up both come out of that turn, at the ingestion chokepoint
      // every other message goes through. A plain roster with no `tunnelRooms` (every non-tunnel
      // case, every existing caller/test) skips this entirely — byte-identical to before it existed.
      //
      // ONE HOP, ENFORCED HERE (`!ev.fromMember`): a turn this service already re-entered is never
      // tunnelled onward. THIS is what makes the chain finite, in the module that takes the hop,
      // rather than trusting the resolver never to hand back a tunnel for a room turn (it does not
      // — boot.mjs skips the reverse lookup on surface `room` — but a fan-out that recurses only
      // because its roster source is well-behaved is not a design). It is also what keeps
      // tunnelOf's `kind` honest: only a GENUINE inbound is ever tunnelled, so the member it comes
      // from is always the chat member the reverse lookup matched.
      if (!ev.fromMember && typeof reenter === 'function' && Array.isArray(members?.tunnelRooms)) await tunnel(ev, members.tunnelRooms, { blocked, reenter });
      for (const m of (Array.isArray(members) ? members : [])) {
        if (blocked()) break;                                 // guard tripped — stop fanning
        // NEVER HAND A TURN BACK TO ITS AUTHOR — the ONE skip, read two ways because a member
        // reaches this loop two ways. `m.id === ev.chatId`: the member IS this conversation (a
        // wa-group member's id is a chat id, so the group a message arrived in is exactly "its own
        // author"). `ev.fromMember.id === m.id`: this turn is that member's own output re-entered
        // — a brain member's finalized reply, or an invited group's line re-addressed into the
        // room, where the chatId is the room's and no longer the group's.
        if (m.id === ev.chatId) continue;
        if (ev.fromMember && ev.fromMember.id === m.id) continue;
        // A CHAT member (a WhatsApp group or a Telegram topic invited into this room): the room is
        // the tunnel, so the message is SENT to that chat's own id — not injected into ev.chatId
        // the way a brain member's tab is driven.
        if (CHAT_MEMBER_KINDS.includes(m.kind)) {
          const text = admits(m, ev);
          const slot = linkable(ev) ? postOf(ev, m.id) : null;
          if (text == null) { slot?.set(null); continue; }    // this member's mode doesn't admit the message
          await placeChat(m.id);
          const out = openStream(speakerOf(ev), m.id, {});    // replyTo omitted: ev.msgId belongs to ANOTHER chat
          try { await out.finish({ text }); }
          catch (e) { onLog(`send '${m.id}': ${e?.message ?? e}`); }
          slot?.set(out.confirmedId ?? null);
          continue;
        }
        if (m.kind !== 'brain' || !m.targetId) continue;      // not a live web-brain member (no open tab)
        const text = admits(m, ev);
        if (text == null) continue;                           // this member's mode doesn't admit the message
        const adapter = await adapterOf(m.adapter);
        if (!adapter?.injectScript || !adapter?.pollScript) { onLog(`no adapter '${m.adapter}' for member '${m.id}'`); continue; }
        const out = openStream(m.id, ev.chatId, { replyTo: ev.msgId ?? null });
        const capture = async () => {
          // Focus the tab before injecting: Chrome throttles background tabs, so a backgrounded
          // brain can miss the send or never stream a reply. Best-effort — never blocks the send.
          try { await activateTarget(m.targetId, ev); } catch {}
          return streamFromTab({
            targetId: m.targetId,
            injectScript: adapter.injectScript(text),
            pollScript: adapter.pollScript,
            // The reply's source through the page's own copy action, when the adapter has one
            // (chatgpt-cdp); the relay posts it verbatim. Absent (claude-cdp), the rendered text.
            copyScript: adapter.copyScript ?? null,
            onUpdate: (p) => { try { out.update(p); } catch {} },
            onLog: (msg) => onLog(`relay '${m.id}': ${msg}`),
          }, ev);
        };
        const turn = (inFlight.get(m.targetId) ?? Promise.resolve()).then(capture);
        const held = turn.then(() => {}, () => {});
        inFlight.set(m.targetId, held);
        held.then(() => { if (inFlight.get(m.targetId) === held) inFlight.delete(m.targetId); });
        let reply = '';
        try {
          reply = await turn;
        } catch (e) { onLog(`relay '${m.id}': ${e?.message ?? e}`); try { await out.fail?.(e); } catch {} continue; }
        const finalText = String(reply ?? '').trim();
        if (!finalText) { try { await out.finish({ text: '' }, { surface: false }); } catch {} continue; }  // brain said nothing → post nothing
        try { await out.finish({ text: finalText }); } catch (e) { onLog(`post '${m.id}': ${e?.message ?? e}`); }
        // Re-enter the reply as a synthetic NON-human turn: the guard counts it ONCE at the
        // chokepoint, it reaches the other brains (this same fanOut, minus the author) and E.
        try { if (typeof reenter === 'function') await reenter(syntheticOf(m, ev, finalText)); }
        catch (e) { onLog(`reenter '${m.id}': ${e?.message ?? e}`); }
      }
    },

    // A being's finished reply in this conversation, said in the being's own voice to each chat
    // member seated with `replies: true` whose mode admits it (a chatbox's team topic). A member
    // without the field gets the room's received lines only, as before. Never throws.
    async fanOutReply(ev, being, text) {
      let members;
      try { members = await resolveMembers(ev.surface, ev.chatId); }
      catch (e) { onLog(`resolveMembers ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`); return; }
      for (const m of (Array.isArray(members) ? members : [])) {
        if (m.replies !== true || !CHAT_MEMBER_KINDS.includes(m.kind)) continue;
        const said = admits(m, { body: text });
        if (said == null) continue;
        let replyTo = null;
        if (linkable(ev)) {
          let timer;
          replyTo = await Promise.race([postOf(ev, m.id).done, new Promise((r) => { timer = setTimeout(() => r(null), parentWaitMs); })]);
          clearTimeout(timer);
        }
        try { await placeChat(m.id); await openStream(being, m.id, { asBeing: true, replyTo }).finish({ text: said }); }
        catch (e) { onLog(`reply to '${m.id}': ${e?.message ?? e}`); }
      }
    },
  };
}
