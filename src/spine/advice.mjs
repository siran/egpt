// advice.mjs — the `mode: auto` consult channel: the one cross-chat path an auto conversation has. The /ask limb
// (ask) posts a question to the `advice_channel` chat; a quote-reply to it (isAnswer) is routed back into the origin
// conversation as private guidance (routeAnswer). Pending asks are in memory: after a restart a reply just falls
// through to normal gating. The spine binds its dispatch late (useDispatch).

import { makeOutbound } from './sender.mjs';

// The ask goes out on the same connection resolver as every outbound (sender.mjs makeOutbound), with no being.
// This matters: the answer is matched on the post's id, so the ask must use a connection this node hears, or no reply
// can ever match.
export function createAdvice({ bridge, bridgeOf = null, getConfig = () => ({}), onLog = () => {} } = {}) {
  if (!bridge) throw new Error('createAdvice: bridge is required');
  const cfg = () => getConfig() ?? {};
  // A chat name or a raw room id; empty: not configured.
  const channel = () => { const c = cfg().advice_channel; const s = c == null ? '' : String(c).trim(); return s || null; };
  // Resolved per post: advice_channel may change on a config reload.
  const outbound = makeOutbound({ bridge, bridgeOf });
  const bridgeFor = (to) => outbound(null, to).bridge;

  let _dispatch = null;   // spine.handleInbound, bound late

  // ask message id → origin conversation; the oldest is evicted past the cap.
  const pending = new Map();
  const PENDING_CAP = 500;
  function remember(id, origin) {
    if (id == null) return;
    pending.set(String(id), origin);
    if (pending.size > PENDING_CAP) pending.delete(pending.keys().next().value);
  }

  return {
    useDispatch(fn) { _dispatch = typeof fn === 'function' ? fn : null; },

    // → true iff delivered and remembered. No advice_channel: log and false.
    async ask({ ev, question } = {}) {
      const to = channel();
      const q = String(question ?? '').trim();
      if (!to) { onLog(`ask: advice_channel not configured — question dropped (fail-closed): ${JSON.stringify(q.slice(0, 120))}`); return false; }
      if (!q) { onLog('ask: empty question — dropped'); return false; }
      const originName = ev?.chatName ?? ev?.chatId ?? 'a conversation';
      const surface = ev?.surface ?? 'whatsapp';
      const text = `❓ eGPT needs advice — «${originName}» (${surface}):\n${q}\n\n↩ reply to this message to answer.`;
      // postStatus returns the confirmed id, the one a quote-reply will carry.
      let id = null;
      try { id = await bridgeFor(to).postStatus(to, text); } catch (e) { onLog(`ask: post to advice channel failed — ${e?.message ?? e}`); return false; }
      if (id == null) { onLog(`ask: advice channel post returned no id (chat ${JSON.stringify(to)}) — not routable`); return false; }
      remember(id, { surface, chatId: ev?.chatId, chatName: ev?.chatName ?? ev?.chatId });
      onLog(`ask: posted from «${originName}» → advice channel (#${id})`);
      return true;
    },

    // The id alone is enough: ask ids are only ever posted into the advice channel.
    isAnswer(ev) { return !!(ev?.replyToId && pending.has(String(ev.replyToId))); },

    // Not awaited, so the spine pump isn't blocked on the origin turn.
    async routeAnswer(ev) {
      const key = String(ev?.replyToId ?? '');
      const origin = pending.get(key);
      if (!origin) return false;
      pending.delete(key);                          // one answer per ask
      if (!_dispatch) { onLog('advice: dispatch not bound — answer not routed'); return false; }
      const answer = String(ev?.body ?? '').trim();
      if (!answer) { onLog('advice: empty answer — not routed'); return false; }
      const body = `[operator guidance for this chat, relayed privately from the advice channel — the people here did not see this]: ${answer}`;
      // No msgKey, so nothing is quoted.
      const from = {
        network: origin.surface, chatId: origin.chatId, chatName: origin.chatName,
        userId: ev?.senderId ?? null, senderName: 'operator',
        authorized: true, isSender: !!ev?.isSender, msgKey: null,
      };
      onLog(`advice: routing operator answer → «${origin.chatName ?? origin.chatId}»`);
      Promise.resolve(_dispatch({ body, from })).catch((e) => onLog(`advice: route failed — ${e?.message ?? e}`));
      return true;
    },
  };
}
