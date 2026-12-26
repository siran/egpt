// app-people.mjs — the app's New chat with a person (app.mjs: GET /app/people, POST /app/chats {contact}): the
// operator's contacts on every network of the primary Beeper account, and their 1:1 registered by its chat id.
import { shortChatId } from '../bridges/chat-id.mjs';
import { getContact } from '../conversations-state.mjs';
import { surfaceOf } from './identity.mjs';

export const PEOPLE_TIMEOUT_MS = 5000;
// The ref the page hands back: all of it, so a restart keeps it good.
const refOf = (account, { id, phoneNumber, username, fullName }) => Buffer.from(JSON.stringify([account, { id, phoneNumber, username, fullName }])).toString('base64url');
const readRef = (ref) => { try { const [account, user] = JSON.parse(Buffer.from(String(ref), 'base64url')); return account && user?.id ? { account, user } : null; } catch { return null; } };

export function createAppPeople({
  bridge,            // () → the primary connection's port (listAccounts, searchContacts, startChat, listChatsRaw)
  reaches,           // (surface) → can a door there post and hear
  loadState, resolve, // the registry's read, and contacts.resolve
  seed = () => null, // () → what a new conversation is seeded with
  timeoutMs = PEOPLE_TIMEOUT_MS, timers = { set: setTimeout, clear: clearTimeout }, log = () => {},
}) {
  const within = (p) => {
    let timer;
    return Promise.race([p, new Promise((_, no) => { timer = timers.set(() => no(new Error('timed out')), timeoutMs); })]).finally(() => timers.clear(timer));
  };
  const accounts = async () => (await within(bridge().listAccounts())).filter((a) => a?.accountID && reaches(surfaceOf(a.accountID)));

  // The chat id of the 1:1 the account already has with them, else null.
  const chatWith = (chats, account, u) => chats.find((c) => c.accountID === account && c.type === 'single'
    && (c.participants?.items ?? []).some((p) => !p.isSelf && (p.id === u.id || (!!u.phoneNumber && p.phoneNumber === u.phoneNumber))));

  return {
    // → { people: [{ contact, name, network, phone?, username?, conversation? }], unanswered: [network] }
    async search(q) {
      const found = [], unanswered = new Set();
      await Promise.all((await accounts()).map(async ({ accountID }, at) => {
        try { found[at] = { accountID, users: await within(bridge().searchContacts(accountID, q)) }; }
        catch (e) { unanswered.add(surfaceOf(accountID)); log(`people: ${surfaceOf(accountID)} did not answer — ${e?.status ?? e?.message}`); }
      }));
      const some = found.some((f) => f?.users.length);
      const chats = some ? await within(bridge().listChatsRaw({ full: true })).catch(() => []) : [];
      const state = some ? await loadState() : null;
      const people = found.filter(Boolean).flatMap(({ accountID, users }) => users.flatMap((u) => {
        const name = u?.fullName || u?.phoneNumber || u?.username;
        if (!u?.id || u.isSelf || !name) return [];
        const network = surfaceOf(accountID), chat = chatWith(chats, accountID, u);
        const known = chat && getContact(state, network, shortChatId(chat.id));
        return [{ contact: refOf(accountID, u), name, network, ...(u.phoneNumber ? { phone: u.phoneNumber } : {}), ...(u.username ? { username: u.username } : {}), ...(known ? { conversation: `${network}/${known.jid}` } : {}) }];
      }));
      return { people, unanswered: [...unanswered] };
    },

    // The contact's 1:1, started or reused (no message sent), registered → its conversation; null: no such contact here.
    async start(ref) {
      const at = readRef(ref);
      if (!at || !(await accounts()).some((a) => a.accountID === at.account)) return null;
      const chat = await bridge().startChat(at.account, at.user);
      const chatId = shortChatId(chat?.chatID ?? chat?.id ?? '');
      if (!chatId) throw new Error('Beeper gave no chat');
      const surface = surfaceOf(at.account);
      const slug = await resolve(surface, chatId, { chatName: chat.title || at.user.fullName || at.user.phoneNumber || at.user.username, seed: seed(), ownChat: true });
      const after = slug && getContact(await loadState(), surface, chatId);
      if (!after) throw new Error('no conversation folder');
      return `${surface}/${after.jid}`;
    },
  };
}
