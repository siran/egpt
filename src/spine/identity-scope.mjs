// identity-scope.mjs — which conversation a being's instance lives in. Its thread, warm process, turn queue and run
// config are all keyed by (being, surface, chatId), so the address is widened here, before any of the four is derived:
// they must agree, or two `claude --resume` processes append to one session file. Resolves to null (the conversation
// is its own instance) by default; a shared scope has one record, nothing copied into the member chat.
import { surfaceOf } from './identity.mjs';

// `agents.<being>.scope` as an address, or null (unset, or not <surface>/<chatId>).
export function scopePinOf(being, config) {
  const pin = config?.agents?.[being]?.scope;
  const cut = typeof pin === 'string' ? pin.indexOf('/') : -1;
  return cut > 0 && cut < pin.length - 1 ? { surface: surfaceOf(pin.slice(0, cut)), chatId: pin.slice(cut + 1), pinned: true } : null;
}

/**
 * @param {object} deps
 * @param {(surface: string, chatId: string) => Promise<any>} deps.resolveMembers  the same member lookup room-relay
 *   uses (roster.tunnelRooms), so the tunnel and the identity cannot disagree
 * @param {(being: string, surface: string, chatId: string) => Promise<boolean>} [deps.forkedHere]  true when this chat
 *   runs the pinned being on its own forked thread (metasplit)
 * @returns {(being: string, surface: string, chatId: string) => Promise<{surface: string, chatId: string, pinned?: true}|null>}
 *   null when the conversation is its own scope; `pinned` marks a pin
 */
export function createIdentityScope({ resolveMembers, getConfig = () => ({}), onLog = () => {}, forkedHere = null } = {}) {
  if (typeof resolveMembers !== 'function') throw new Error('createIdentityScope: resolveMembers is required');
  return async function resolveScope(being, surface, chatId) {
    // The pin, `agents.<being>.scope` (flat on the agent: a conversation may not override it), wins over membership,
    // which is not even looked up.
    const pin = getConfig()?.agents?.[being]?.scope;
    if (pin !== undefined && pin !== null && pin !== '') {
      // scopePinOf maps the network through surfaceOf, so `shell/x` and `room/x` are one address. `pinned` tells the
      // spine to prompt with the arriving message only, never the key's accumulated cycle.
      const at = scopePinOf(being, getConfig());
      if (at) {
        // A metasplit chat is its own scope.
        try { if (await forkedHere?.(being, surface, chatId)) return null; } catch { /* the pin stands */ }
        return at;
      }
      // Half an address is never guessed at.
      onLog(`agents.${being}.scope is not <surface>/<chatId> (${JSON.stringify(pin)}) — ignored, ${being} keeps its own instance in ${surface}/${chatId}`);
    }
    let roster;
    try { roster = await resolveMembers(surface, chatId); }
    catch { return null; }
    const rooms = Array.isArray(roster?.tunnelRooms) ? roster.tunnelRooms : [];
    // Exactly one room, or none: with two there is no single instance to join.
    if (rooms.length !== 1) {
      if (rooms.length > 1) onLog(`${surface}/${chatId} is a chat member of ${rooms.length} rooms (${rooms.map((r) => r.chatId).join(', ')}) — no single instance to join, so it keeps its own`);
      return null;
    }
    // Same address room-relay's tunnelOf re-enters the message at: one thread, process and queue for both turns.
    return { surface: rooms[0].surface, chatId: rooms[0].chatId };
  };
}
