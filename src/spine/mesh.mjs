// mesh.mjs — cross-node being relay: addressing a relay agent in a chat reaches a being on
// another machine, and the reply streams back into the origin chat as a living mirror (a
// placeholder edited as the remote being answers).
//
// The engine and wire format are src/mesh/relay.mjs (createMeshRelay); this service supplies its
// host callbacks from the Bridge port, the Brain port and config. Loop safety is the bridge's: a
// node never re-sees its own posts and dedups a re-delivery by message id.
//
// Spine entry points: isEnvelope(ev), handle(ev) (a request at the responder, a reply at the
// origin), forward(ev, target), onEdit(edit).
//
// The chat that carries an envelope is the relay agent's own `relay_channel`. A node with no
// relay agents originates nothing; it can still answer what reaches it.
import { createMeshRelay, encodeMesh, parseMesh, agentPaths, ANON_SENDER } from '../mesh/relay.mjs';
import { personaStamp, makeWrapPersona } from '../bridges/persona-wrap.mjs';
import { addressed, mayWake } from './router.mjs';
import { makeOutbound } from './sender.mjs';
const PLACEHOLDER = '🤔 thinking…';
// A relayed turn queued behind another on the same key says so.
const QUEUED = (ahead) => `🤔 waiting behind ${ahead}…`;
const textOf = (v) => (typeof v === 'string' ? v : v?.text ?? '');

export function createMeshService({
  bridge,                              // the Bridge port (send, startStream, postStatus, onEdit)
  // (being, chatId) => the connection a line goes out on (boot's outboundConnectionFor): the mouth
  // if it can reach the chat, else the ear. A chat is a different Matrix room per Beeper account,
  // so a send on the wrong one is silently dropped. `being`: the relay being on the origin side,
  // the answering being on the responder side, null for notices and transport. Absent → `bridge`.
  bridgeOf = null,
  brain,                               // the Brain port (turn) — runs the local being for the responder
  getConfig = () => ({}),
  bodyEmojiOf = () => '',              // (being) => body_emoji — stamps the relayed reply
  labelOf = (b) => b,                  // (being) => display name, the one a local reply is stamped with
  getSelfChatId = () => null,          // () => this node's Self chat id — the fallback transport when a relay channel doesn't resolve
  loadState = null,                    // () => conversation state, for per-conversation allowed_users
  // The spine's own turn machinery (turns.mjs), the same instance createSpine gets: a relayed turn
  // shares the per-conversation FIFO, queued placeholder and allow_new_input steer with local
  // ones. null → no queue, no steer.
  turns = null,
  // Timer seams (injected so the origin-wait timeout is testable without real time).
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t?.unref) t.unref(); return t; },
  clearTimer = (t) => { if (t != null) clearTimeout(t); },
  onLog = () => {},
} = {}) {
  if (!bridge) throw new Error('createMeshService: bridge is required');
  // No peerMouth: route() is a question about a reply, not about transport.
  const outbound = makeOutbound({ bridge, bridgeOf });
  const bridgeFor = (being, chatId) => outbound(being, chatId).bridge;
  const cfg = () => getConfig() ?? {};
  const node = String(cfg().node_name ?? 'node').toLowerCase(); // this spine's node (boot-stable)
  // node_name ∪ node_alias: the names this one process answers to. An envelope for any of them is
  // handled locally.
  const selfNodes = new Set([node, ...(Array.isArray(cfg().node_alias) ? cfg().node_alias : [])
    .map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean)]);
  const isSelfNode = (n) => selfNodes.has(String(n ?? '').toLowerCase());
  const agents = () => cfg().agents ?? {};                         // the unified registry (new-config-only)
  // The responder renders its reply (same stamp and wrap as a local one) before encodeMesh: stamp
  // and signature travel inside the payload. Added at send time they would land outside the fence
  // and parseMesh would reject the envelope. The origin's re-wrap replaces markers, not stacks them.
  const renderReply = (being, text) => makeWrapPersona({ bridgeSignatureOpen: cfg().bridge_signature_open ?? '', bridgeSignatureClose: cfg().bridge_signature_close ?? '', nodeName: cfg().node_name ?? '' })({ bodyEmoji: bodyEmojiOf(being), label: labelOf(being) }, text);
  const timeoutMs = () => Number(cfg().mesh?.timeout_ms ?? 60_000) || 60_000;

  // Non-comment agent whose wake token is `token` → { name, agent } (name = lowercased key, the
  // being that runs), or null. Uses the router's matcher, so `<being>.<node>` and a typed @token
  // agree: with `handles:` declared, the map key is not a token. Both the wake gate and relay
  // routing resolve through here.
  const findAgentByToken = (token) => {
    const hit = addressed(String(token ?? ''), agents(), { addressWithoutAt: true })[0];
    return hit ? { name: hit.name, agent: hit.agent } : null;
  };
  // Responder-side allowed_users gate, judged on the real requester (route.ev) with the router's
  // mayWake: null = proceed, else the refusal to send back. Unlike the router's silent drop it
  // answers, because the peer that asked is a trusted node.
  const allowedUsersDenial = async (being, route, surface, chatId) => {
    const state = loadState ? await loadState().catch(() => null) : null;
    if (!mayWake(being, agents()[being], route?.ev, { state, config: getConfig() ?? {}, surface, chatId })) return `not authorized to reach ${being}.${node}`;
    return null;
  };
  const chatOf = (route) => {
    const c = route?.room_id ?? route?.chat ?? route;
    return c == null ? null : String(c);
  };
  // A relay_channel the bridge cannot resolve would drop the envelope silently, so relay through
  // the Self chat (both nodes hear it: one Beeper account) and say so once per channel. No Self
  // chat configured → null.
  const noticedChannels = new Set();
  const selfRoute = async (route, chat) => {
    const self = String(getSelfChatId() ?? '').trim();
    if (!self) return null;
    if (!noticedChannels.has(chat)) {
      noticedChannels.add(chat);
      onLog(`relay channel ${JSON.stringify(chat)} did not resolve — relaying through Self`);
      // A node-level notice: `null` being.
      try { await bridgeFor(null, self).send(self, `⚠️ relay channel "${chat}" is unreachable (did not resolve) — create group ${chat} for relay. Relaying through this chat meanwhile.`); } catch {}
    }
    return { ...route, room_id: self };
  };
  // Can the connection that would carry the send reach this chat? Ask that one: a raw id minted on
  // the ear cannot be resolved by the mouth. No resolver, or a throw → treat as reachable.
  const chatResolves = async (chat, network) => {
    const b = bridgeFor(null, chat);
    if (!b.resolveChatId) return true;
    try { return !!(await b.resolveChatId(chat, network ? { network } : undefined)); }
    catch { return true; }
  };
  // Resolve a route's room (a relay_channel name) to the chat id the bridge delivers under, so the
  // next hop is heard there. `network:` pins the name to one network.
  const canonRoute = async (route) => {
    if (!route) return route;
    const c = chatOf(route);
    if (c == null) return route;
    const network = route.network ? String(route.network).toLowerCase() : null;
    // Same connection chatResolves asks.
    const b = bridgeFor(null, c);
    try {
      if (!b.resolveChatId) return route;
      const id = await b.resolveChatId(c, network ? { network } : undefined);
      if (id) return { ...route, room_id: id };
      return (await selfRoute(route, c)) ?? route;              // unresolved → Self transport (+ one-time notice)
    }
    catch { return route; }
  };

  // Origin wait: no reply streaming back within timeout_ms surfaces "<target> did not answer".
  const pending = new Map();   // waitKey -> timer handle
  // Keyed by the relay's waitKey (chatId when absent), so two relays from one chat keep two timers.
  function armTimeout(waitKey, chatId, targetLabel, surface = null, being = null) {
    const key = String(waitKey ?? chatId);
    clearTimeoutFor(key);
    const t = setTimer(() => {
      pending.delete(key);
      inFlight.delete(inFlightKey(surface, chatId, being));   // gave up waiting — nothing is in flight to weave into
      // The origin chat, on the relay being's connection.
      Promise.resolve(bridgeFor(being, String(chatId)).send(String(chatId), `⏱️ ${targetLabel} did not answer`)).catch(() => {});
    }, timeoutMs());
    pending.set(key, t);
  }
  function clearTimeoutFor(key) {
    const t = pending.get(String(key));
    if (t !== undefined) { clearTimer(t); pending.delete(String(key)); }
  }

  // Relays in flight: how the origin knows, without asking the responder, that a turn is running
  // over there and whose line started it (for allow_new_input). Opened by forward(), closed only
  // at a terminal frame (mirror finish, one-shot surface, or the timeout): the pending timers and
  // relay.mjs's `awaiting` clear as soon as the reply starts, which is too early. A record that
  // outlives its turn only makes the next line's answer post fresh. Structural (command) relays
  // are not turns and are left out. Keyed by being too, like turns.keyOf: two beings in one chat
  // are two relays. The being rides on the local origin object (relayBeing), never on the wire.
  const inFlight = new Map();   // `${surface}:${chatId}:${being}` -> { senderId, chatId } of the line that started it
  const inFlightKey = (surface, chatId, being) => `${String(surface ?? '')}:${String(chatId ?? '')}:${String(being ?? '')}`;
  const noteInFlight = (ev, being) => { inFlight.set(inFlightKey(ev?.surface, ev?.chatId, being), { senderId: ev?.senderId ?? null, chatId: ev?.chatId ?? null }); };
  const clearInFlight = (returnTo) => {
    const chat = returnTo?.chat_id ?? returnTo?.chatId ?? (typeof returnTo === 'string' ? returnTo : null);
    if (chat != null) inFlight.delete(inFlightKey(returnTo?.surface, chat, returnTo?.relayBeing));
  };

  // The origin chat's name → { chatId, name } on this node, or null. Chat ids differ per Beeper
  // account, so only the title crosses (`from:`). An id-shaped `from:` is refused: resolveChatId
  // would pass it through, keying this node's thread and access_level on another account's id.
  // Not network-pinned: the route's pin describes the transport, not the origin. Uses `bridge`,
  // not bridgeFor: the answer is a conversation identity, not a send. When ear and mouth are
  // different accounts the title resolves in the mouth's list, so a relayed turn may key a
  // different id than a local message in the same group.
  const originConv = async (name) => {
    const n = String(name ?? '').trim();
    if (!n || !bridge.resolveChatId) return null;              // no name / no resolver (test fakes, raw-id configs) — unchanged
    if (n.startsWith('!')) { onLog(`mesh: origin ${JSON.stringify(n)} is a chat id, not a name — ids do not cross accounts, so answering in the relay channel`); return null; }
    let id = null;
    try { id = await bridge.resolveChatId(n); } catch { id = null; }
    if (!id) { onLog(`mesh: origin chat ${JSON.stringify(n)} does not resolve on ${node} — answering in the relay channel`); return null; }
    return { chatId: String(id), name: n };
  };

  // The synthetic InboundEvent for the responder's brain.turn. The turn runs in the origin
  // conversation (`from`), so thread, warm process, scope and access_level are that chat's and not
  // the relay channel's. `from` missing or unresolvable → the relay channel.
  async function meshEv(route, prompt, from = null) {
    const surface = route?.limb ?? route?.surface ?? 'whatsapp';
    const conv = await originConv(from);
    const chat = conv?.chatId ?? chatOf(route);
    return { surface, node, chatId: chat, chatName: conv?.name ?? chat, senderId: null, senderName: null, msgId: null, ts: Date.now(), body: prompt, line: prompt, kind: 'text', raw: null, cause: 'relay' };
  }

  let askerSeq = 0; // unique id for each unnameable asker

  const relay = createMeshRelay({
    node,
    isSelfNode, // node_name ∪ node_alias
    log: onLog,
    // A local being is an agent matched by key or handle that does not forward. Anything else gets
    // the engine's "no <being>.<node> here".
    isLocalBeing: (name) => {
      const found = findAgentByToken(name);
      if (!found) return false;
      const a = found.agent;
      // A relay agent (paths, relay_channel, to, or configuration: relay) forwards; it is not local.
      const isRelay = Array.isArray(a.paths) || !!a.relay_channel || !!a.to || String(a.configuration ?? '').toLowerCase() === 'relay';
      return !isRelay;
    },
    // A handle resolves to the agent's key, which is the being that runs; the reply is still
    // stamped as addressed.
    resolveLocalBeing: (name) => {
      const found = findAgentByToken(name);
      return found ? found.name : String(name ?? '').toLowerCase();
    },
    // A relay agent with `to: <being>.<node>` re-addresses an arriving request onward: returns
    // { being, node, route } (an array for `paths:`), route = its own relay_channel. No `to` or no
    // relay_channel → null. `being` is a wake token, so it resolves by handle, not by key.
    resolveBeingRelay: async (being) => {
      const a = findAgentByToken(being)?.agent;
      if (!a) return null;
      // One path → next-hop record, or null.
      const recordOf = async (p) => {
        const to = String(p.to ?? '').trim();
        if (!to || !p.relay_channel) return null;
        const parts = to.split('.');
        const b = parts[0].toLowerCase();
        const n = (parts.length >= 2 ? parts[parts.length - 1] : '').toLowerCase();
        const raw = { room_id: String(p.relay_channel), ...(p.network ? { network: String(p.network).toLowerCase() } : {}) };
        return { being: b, node: n, route: await canonRoute(raw) }; // relay_channel name → chat id
      };
      // `paths:` forwards through every path.
      if (Array.isArray(a.paths)) {
        const recs = (await Promise.all(agentPaths(a).map(recordOf))).filter(Boolean);
        return recs.length ? recs : null;
      }
      return recordOf(a);
    },
    // An envelope passes verbatim: transport is never signed (persona-wrap isMeshEnvelope), or
    // parseMesh would not recognise it.
    send: async (route, text) => {
      const chat = chatOf(route);
      if (chat == null) throw new Error('mesh: route has no chat');
      // `null` being: the chat decides the connection.
      await bridgeFor(null, chat).send(chat, text);
    },
    // One-shot reply, error or status home. It arrives already stamped and signed: post it as is.
    surface: async (returnTo, text) => {
      const chat = returnTo?.chat_id ?? returnTo?.chatId ?? (typeof returnTo === 'string' ? returnTo : null);
      if (chat != null) clearTimeoutFor(returnTo?.waitKey ?? chat);
      clearInFlight(returnTo); // nothing is running over there now
      // A bare-string returnTo has no relayBeing.
      if (chat != null) await bridgeFor(returnTo?.relayBeing ?? null, String(chat)).send(String(chat), text);
    },
    // Post the origin's "🤔 thinking…" and return its id: it rides the request as post_id, so the
    // reply frames edit the right message.
    ackWithPostId: async (origin, text) => {
      const chat = origin?.chat_id ?? origin?.chatId ?? (typeof origin === 'string' ? origin : null);
      if (chat == null) return null;
      try { return await bridgeFor(origin?.relayBeing ?? null, String(chat)).postStatus(String(chat), text); } catch { return null; }
    },
    // Responder: run the local being and edit-stream its reply into the relay channel as one
    // message in the mesh tail. The responder stamps body_emoji; the final frame has done:true.
    relayDispatch: async ({ being, prompt, route, from, sender, re, post_id, by, via }) => {
      const chat = chatOf(route);
      if (chat == null) return;
      const surface = route?.limb ?? route?.surface ?? 'whatsapp';   // same derivation as meshEv
      const wrap = (body, done = false, ahead = 0) => {
        const b = String(body ?? '').trim();
        // Live frames carry the bare stamp, the final the full wrap, as for a local reply. An idle
        // frame of a queued turn (`ahead`) says how many are ahead.
        const out = (!b || b === PLACEHOLDER || b === '🤔') ? (ahead > 0 ? QUEUED(ahead) : PLACEHOLDER)
          : done ? renderReply(being, b) : personaStamp(bodyEmojiOf(being), labelOf(being), b);
        // `via` goes home so the origin can show the path.
        return encodeMesh({ by, body: out, re, post_id, via, done });
      };
      let final = '';
      let stream = null;
      try {
        // allowed_users first, before any placeholder or turn. It judges reachability through this
        // transport, so it is keyed on the relay channel, not on the origin conversation.
        const denial = await allowedUsersDenial(being, route, surface, chat);
        if (denial) final = denial;
        else {
          // The turn runs in the origin conversation; the reply still goes back to `chat`.
          const ev = await meshEv(route, prompt, from);
          // The same key a local message in that chat gets, so the two queue on one another.
          // Unwired → null and every `turns?.` below is inert.
          const turnKey = (await turns?.keyOf(being, ev))?.key ?? null;
          // The asker is the origin's display name (`by:`), namespaced `mesh:` so it never equals
          // a surface id. An unnameable asker gets a unique id, so two are never one person. A
          // copy of ev, because the allowed_users gate reads the real requester.
          const asker = String(sender ?? '').trim();
          const who = asker && asker !== ANON_SENDER ? `mesh:${asker}` : `mesh:#${++askerSeq}`;
          const asked = { ...ev, senderId: who };
          // Steer before any placeholder: a woven line produces nothing new. No ack: the message
          // to react to lives on the origin's account.
          if (turnKey && await turns.steerLiveTurn({ to: being, ev: asked, turnKey, ack: false })) return;
          // Placeholder at arrival (queued if a turn runs on this key), then wait on the FIFO.
          const ahead = turns?.bump(turnKey) ?? 0;
          stream = bridgeFor(being, chat).startStream(chat, wrap('', false, ahead), {});
          const runTurn = async () => {
            // Claim the live slot only now: a queued turn must not take it from the one streaming.
            turns?.setLive(turnKey, { senderId: who, chatId: ev.chatId ?? null });
            if (ahead > 0) { try { stream?.update?.(wrap('')); } catch {} } // queued → live
            try {
              const r = await brain.turn(being, ev, (partial, use) => { if (use?.tool) return; try { stream?.update?.(wrap(textOf(partial))); } catch {} });
              return textOf(r);
            } finally { turns?.drop(turnKey); turns?.clearLive(turnKey); }
          };
          final = turnKey ? await turns.serial(turnKey, runTurn) : await runTurn();
        }
      } catch (e) { final = `(${being}.${node} error: ${e?.message ?? e})`; }
      final = String(final ?? '').trim() || '…';
      if (stream) await stream.finish(wrap(final, true));
      // The answering being, into the chat the envelope arrived in.
      else await bridgeFor(being, chat).send(chat, wrap(final, true));
    },
    // Origin mirror: edit the placeholder (post_id) as the reply streams home, verbatim. A
    // structural (command) reply finishes without the "✅ Done".
    openOriginStream: (returnTo, info = {}) => {
      const chat = returnTo?.chat_id ?? returnTo?.chatId ?? (typeof returnTo === 'string' ? returnTo : null);
      if (chat == null) return null;
      clearTimeoutFor(returnTo?.waitKey ?? chat); // the reply is streaming: the wait is over
      const render = (body) => { const b = String(body ?? '').trim(); return b || PLACEHOLDER; };
      const stream = bridgeFor(returnTo?.relayBeing ?? null, String(chat)).startStream(String(chat), '', { existingMsgId: info.msgId || null, showThink: !info.structural });
      if (!stream) return null;
      return {
        update: (body) => stream.update(render(body)),
        // Only finish clears in-flight: the turn runs for the whole stream.
        finish: async (body) => { clearInFlight(returnTo); await stream.finish(render(body)); },
      };
    },
  });

  const api = {
    // A provenance tail marks relay traffic, not chat.
    isEnvelope(ev) { return parseMesh(ev?.body ?? '') != null; },

    // { senderId } of the line whose relay from this conversation is unanswered, or null (fed to
    // turns.steerRelayedTurn).
    relayInFlight(ev, being) { return inFlight.get(inFlightKey(ev?.surface, ev?.chatId, being)) ?? null; },

    // An inbound envelope, either direction. The route is the chat it arrived on; msgId
    // correlates a streamed reply's frames.
    async handle(ev) {
      const prov = parseMesh(ev?.body ?? '');
      if (!prov) return false;
      // The event rides on the route for the responder's allowed_users gate.
      const route = { limb: ev.surface, room_id: ev.chatId, ev };
      return relay.onRoomMessage({ route, text: ev.body, msgId: ev.msgId });
    },

    // Origin: relay a line onward; arms the wait timer. Targets:
    //   { being, route, to? }  — a relay agent's channel; `to: <being>.<node>` names the next hop,
    //                            without it whoever owns `being` at the other end answers
    //   { being, paths: […] }  — every path at once, one placeholder, first reply home wins
    // `structural`: a `/command` forward (no caller sets it). `quiet`: a relay from this conversation is already
    // unanswered and the policy admits this line, so no placeholder and no timer; if the responder
    // does not weave it in, its reply posts fresh.
    async forward(ev, target, { structural = false, quiet = false } = {}) {
      const being = target?.being;
      // Each path's relay_channel is resolved with its own network pin.
      if (Array.isArray(target?.paths)) {
        if (!being || !target.paths.length) { onLog(`forward: bad multipath target ${JSON.stringify(target)}`); return false; }
        const paths = [];
        for (const p of target.paths) paths.push({ route: await canonRoute(p.route), to: p.to, label: p.label });
        const origin = { surface: ev.surface, chat_id: ev.chatId, name: ev.chatName ?? ev.chatId, relayBeing: being };
        const sender = ev.senderName ?? ANON_SENDER;
        const ok = await relay.relayOut({ being, paths, body: ev.body, origin, sender, structural, quiet });
        if (ok && !quiet) armTimeout(origin.waitKey, ev.chatId, `${being} (${paths.length} paths)`, ev.surface, being);
        if (ok && !quiet && !structural) noteInFlight(ev, being);
        return ok;
      }
      let route = target?.route;
      const to = String(target?.to ?? '').trim(); // next hop
      if (!being || !route) { onLog(`forward: bad target ${JSON.stringify(target)}`); return false; }
      // An unresolvable channel would drop the envelope silently: fall back to Self.
      const chat = chatOf(route);
      if (chat != null && !(await chatResolves(chat, route.network ? String(route.network).toLowerCase() : null))) {
        route = (await selfRoute(route, chat)) ?? route;
      }
      const origin = { surface: ev.surface, chat_id: ev.chatId, name: ev.chatName ?? ev.chatId, relayBeing: being };
      const sender = ev.senderName ?? ANON_SENDER;
      const label = to || `${being} (${chatOf(route)})`;
      const ok = await relay.relayOut({ being, route, to, body: ev.body, origin, sender, structural, quiet });
      if (ok && !quiet) armTimeout(origin.waitKey, ev.chatId, label, ev.surface, being); // relayOut surfaces its own failures
      if (ok && !quiet && !structural) noteInFlight(ev, being);
      return ok;
    },

    // Edits in a relay chat mirror onward. Truthy if consumed (the bridge's onMessageEdit contract).
    async onEdit({ msgId, newText } = {}) {
      return relay.onRoomMessageEdit({ msgId, text: newText });
    },
  };
  return api;
}
