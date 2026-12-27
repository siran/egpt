// room-relay.mjs — a room's fan-out: delivers a received message to the room's members (web-brain tabs, invited chat groups),
// and re-enters a brain member's finished reply as a synthetic inbound, so it reaches the other brains and the persona, each per
// its own mode.
//
// A chat member (wa-group, tg-group) gets a plain send to its own chat id; a line arriving in such a group is re-entered into
// the room as a turn of its own, so it can wake the room's agents. A chatbox's team topic is a view, not a conversation: its
// line goes only into that conversation.
//
// This service never counts and never logs the transcript: the re-entry does both, once, at the spine's chokepoint.
// Loop safety, besides the guard that only bounds a runaway: a turn is never handed back to its author; our own sends are
// dropped by the bridge's echo check; an already re-entered turn is never tunnelled onward.
import { foldName } from '../bridges/app-devices.mjs';
import { CHAT_MEMBER_KINDS } from '../room-core.mjs';

export function createRoomRelay({
  resolveMembers,
  adapterOf,
  streamFromTab,  // CDP engine; ev picks the room's browser group
  openStream,  // member-stamped sender (asBeing: the being's own stamp)
  placeChat = async () => {},  // which account holds a member chat nothing has arrived in since boot
  activateTarget = async () => {},  // best-effort tab focus before inject
  showsMembers = () => false,  // does this conversation's own chat show its chat members' lines (a chatbox's widget)
  onLog = () => {},
  operatorOf = () => null,  // () => { name, verified(ev) } | null: "🤖 <name>:" is a peer's proof of the operator
  parentWaitMs = 5000,  // how long a reply waits for the post it answers to be placed
} = {}) {
  if (typeof resolveMembers !== 'function') throw new Error('createRoomRelay: resolveMembers is required');
  if (typeof adapterOf !== 'function') throw new Error('createRoomRelay: adapterOf is required');
  if (typeof streamFromTab !== 'function') throw new Error('createRoomRelay: streamFromTab is required');
  if (typeof openStream !== 'function') throw new Error('createRoomRelay: openStream is required');

  // A public connector's group: the being's reply is posted as a reply to the visitor's post, so a peer node hearing the group
  // can read whose turn it was. It waits (bounded) for that post's id and goes unlinked without one.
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

  // One reply in flight per tab: a second send while the first is being written could press the page's Stop. Post and re-entry
  // stay outside the chain, or a two-brain room would wait on itself.
  const inFlight = new Map();  // targetId → the capture holding that tab (never rejects)

  // The text to relay, or null when the member's mode doesn't admit the message; mention strips the addressing @<id>.
  function admits(m, ev) {
    const body = String(ev.body ?? '');
    if (m.state === 'active') return body;
    if (m.state === 'mention') {
      const at = new RegExp('@' + esc(m.id) + '\\b', 'i');
      if (!at.test(body)) return null;
      return body.replace(new RegExp('@' + esc(m.id) + '\\b', 'ig'), '').replace(/\s{2,}/g, ' ').trim();
    }
    return null;
  }

  // The label the receiving chat sees: the origin speaker's, never the receiving group's id.
  const speakerOf = (ev) => {
    const name = String(ev.senderName || ev.chatName || ev.chatId || '');
    const op = operatorOf();
    return op?.name && foldName(name) === foldName(op.name) && !op.verified(ev) ? `${name} (visitor)` : name;
  };

  // A member's reply as an inbound. from.network = the origin surface, so it resolves to the same room; msgKey null = not
  // addressable. fromMember.id stops the relay feeding a turn back; fromMember.kind tells the guard a brain reply is non-human.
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

  const isView = (to) => to.surface === 'http' || to.surface === 'mcp';  // the conversation's team topic / group is a view of it

  // An invited group's line, re-addressed to the conversation `to`. authorized/isSender stay false, or a `/status` typed in the
  // group would run again in the room; a view has no conversation of its own, so there they are carried. Facts that cannot be
  // re-derived from the new address ride along.
  const tunnelOf = (to, ev) => ({
    body: ev.body,
    from: {
      network: to.surface, chatId: to.chatId, chatName: to.chatName,
      userId: ev.senderId, senderName: ev.senderName,
      authorized: isView(to) && !!ev.authorized, isSender: isView(to) && !!ev.isSender, msgKey: null,
      // A person talking: the guard keeps counting it human.
      fromMember: { id: ev.chatId, kind: to.member.kind },
      fromNode: ev.fromNode,
      // Without isVoice a voice note would reach the room as plain text: no voice_handles wake, no voice answer.
      isTranscriptFromVoice: ev.isVoice,
      // Where it actually arrived. Only the gates that ask that read it (router.mjs: peer presence, `surface:` pins); identity,
      // keys and files follow the re-addressed room.
      origin: { surface: ev.surface, chatId: ev.chatId, chatName: ev.chatName },
      // Which connection delivered it, so two accounts in one group don't wake the room twice.
      connection: ev.connection,
    },
  });

  // Re-enter `ev` into each of `rooms` as a turn of its own.
  async function tunnel(ev, rooms, { blocked = () => false, reenter }) {
    for (const to of rooms) {
      if (blocked()) break;
      // A chatbox's widget shows the line, in the member's name, before the turn can answer it.
      if (showsMembers(to.chatId)) {
        try { await openStream(to.member.title || speakerOf(ev), to.chatId, {}).finish({ text: ev.body }); }
        catch (e) { onLog(`show in '${to.chatId}': ${e?.message ?? e}`); }
      }
      try { await reenter(tunnelOf(to, ev)); }
      catch (e) { onLog(`tunnel '${to.chatId}': ${e?.message ?? e}`); }
    }
  }

  return {
    // The rooms this chat is a view of ([] when none). Membership wins over any old entry the chat has.
    async viewOf(ev) {
      if (ev.fromMember) return [];
      try {
        // The reverse lookup alone when available: resolving the chat's own roster would register it.
        const rooms = resolveMembers.tunnelsOf ? await resolveMembers.tunnelsOf(ev.surface, ev.chatId) : (await resolveMembers(ev.surface, ev.chatId))?.tunnelRooms;
        return (rooms ?? []).filter(isView);
      }
      catch (e) { onLog(`resolveMembers ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`); return []; }
    },
    // Resolves when the rooms' turns are done.
    view: (ev, rooms, { reenter, blocked } = {}) => tunnel(ev, rooms, { reenter, blocked }),
    // Delivers to each admitting member. `blocked()` (the guard's stop) cuts the loop mid-way; `reenter` is the spine's
    // handleInbound. Never throws.
    async fanOut(ev, { blocked = () => false, reenter } = {}) {
      if (ev.lineMode === 'mute') return;  // recorded only (a connector's transcript line): relayed nowhere
      let members;
      try { members = await resolveMembers(ev.surface, ev.chatId); }
      catch (e) { onLog(`resolveMembers ${ev.surface}/${ev.chatId}: ${e?.message ?? e}`); return; }
      // Tunnel first: once per room, whatever the members' modes. `!ev.fromMember` = one hop only, which keeps the chain finite
      // here rather than relying on the resolver.
      if (!ev.fromMember && typeof reenter === 'function' && Array.isArray(members?.tunnelRooms)) await tunnel(ev, members.tunnelRooms, { blocked, reenter });
      for (const m of (Array.isArray(members) ? members : [])) {
        if (blocked()) break;  // guard tripped
        // Never hand a turn back to its author: the member is this chat, or this turn is that member's own line re-entered.
        if (m.id === ev.chatId) continue;
        if (ev.fromMember && ev.fromMember.id === m.id) continue;
        // A chat member is sent to its own chat id.
        if (CHAT_MEMBER_KINDS.includes(m.kind)) {
          const text = admits(m, ev);
          const slot = linkable(ev) ? postOf(ev, m.id) : null;
          if (text == null) { slot?.set(null); continue; }
          await placeChat(m.id);
          const out = openStream(speakerOf(ev), m.id, {});  // no replyTo: ev.msgId belongs to another chat
          try { await out.finish({ text }); }
          catch (e) { onLog(`send '${m.id}': ${e?.message ?? e}`); }
          slot?.set(out.confirmedId ?? null);
          continue;
        }
        if (m.kind !== 'brain' || !m.targetId) continue;  // no open tab
        const text = admits(m, ev);
        if (text == null) continue;
        const adapter = await adapterOf(m.adapter);
        if (!adapter?.injectScript || !adapter?.pollScript) { onLog(`no adapter '${m.adapter}' for member '${m.id}'`); continue; }
        const out = openStream(m.id, ev.chatId, { replyTo: ev.msgId ?? null });
        const capture = async () => {
          // Chrome throttles background tabs, so focus first. Best-effort.
          try { await activateTarget(m.targetId, ev); } catch {}
          return streamFromTab({
            targetId: m.targetId,
            injectScript: adapter.injectScript(text),
            pollScript: adapter.pollScript,
            // The page's own copy action gives the reply's source; without it, the rendered text.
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
        // Re-entered as a non-human turn.
        try { if (typeof reenter === 'function') await reenter(syntheticOf(m, ev, finalText)); }
        catch (e) { onLog(`reenter '${m.id}': ${e?.message ?? e}`); }
      }
    },

    // A being's reply, in its own voice, to each chat member seated with `replies: true` whose mode admits it. Never throws.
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
