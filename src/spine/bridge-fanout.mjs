// bridge-fanout.mjs — one spine listening on every Beeper connection it holds as an ear, so an agent's reply can go
// out on the connection its `use:` names, which may be another account on another Beeper Desktop.
// No deduplication: each account has its own room (its own chatId) for one real group, so each is a separate
// conversation, and addressing (`fallback_handle`) decides who answers.
// Which connections are ears is boot's rule: it wraps the others (outbound-only, or ear only for chats the node's
// ear is not in), so registering on every bridge respects it.

// Registrations that go to every connection.
const FANOUT_REGISTER = new Set(['onMessage', 'onEdit', 'onMedia']);

/**
 * @param {object} primary  the default connection's bridge; every call not listed here lands on it
 * @param {object[]} all    every bridge this node holds, including the primary
 * @param {Map<object,string>} [connectionNameOf]  bridge → connection name; absent ⇒ arrivals are not stamped
 * @returns {object} a bridge-shaped facade
 */
export function fanoutInbound(primary, all = [], connectionNameOf = null) {
  const bridges = (Array.isArray(all) ? all : []).filter(Boolean);
  // With one connection, hand back the bridge itself.
  if (bridges.length <= 1) return primary;

  return new Proxy(primary, {
    get(target, key, receiver) {
      if (FANOUT_REGISTER.has(key)) {
        // onMessage arrivals are stamped with the connection that delivered them: only this point knows it, and the
        // router's connection gate needs it. A copy: the payload belongs to its bridge.
        return (cb) => {
          for (const b of bridges) {
            const conn = key === 'onMessage' ? (connectionNameOf?.get?.(b) ?? null) : null;
            b?.[key]?.(conn ? (msg) => cb({ ...msg, from: { ...msg?.from, connection: conn } }) : cb);
          }
        };
      }

      // Echo gate: "did we post this?" is per account, so ask every connection and take any yes. Otherwise a reply
      // sent on one account comes back on another as inbound: an echo loop.
      if (key === 'wasSentByUs') {
        return (...args) => bridges.some((b) => !!b?.wasSentByUs?.(...args));
      }

      // Chat ids are per account, so only the connection that has the chat knows its roster. true | false | null:
      // any true, else any false, else unknown (not .some(): unknown must stay null, the router fails closed on it).
      // A throw counts as that connection's null. A connection without the chat costs one failed GET each time.
      if (key === 'chatHasParticipant') {
        return async (...args) => {
          const answers = await Promise.all(bridges.map(async (b) => {
            try { return await b?.chatHasParticipant?.(...args); } catch { return null; }
          }));
          if (answers.some((a) => a === true)) return true;
          if (answers.some((a) => a === false)) return false;
          return null;
        };
      }

      // stop() reaches every connection, else a socket outlives shutdown.
      if (key === 'stop') {
        return (...args) => Promise.all(bridges.map((b) => b?.stop?.(...args)));   // settles once each one has
      }

      return Reflect.get(target, key, receiver);
    },
  });
}
