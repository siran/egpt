// app-people.mjs — the app's New chat with a person (app.mjs: GET /app/people, POST /app/chats {contact}): the
// operator's contacts on every network of the primary Beeper account, their 1:1 registered by its chat id; and the
// account's chats of that title (groups, with a being or not), opened by theirs.
import { shortChatId } from '../bridges/chat-id.mjs';
import { getContact } from '../conversations-state.mjs';
import { surfaceOf } from './identity.mjs';
import { fold, parseQuery } from '../bridges/app-ui/match.js';

export const PEOPLE_TIMEOUT_MS = 5000;
const CHATS_MAX = 20;
// The ref the page hands back: all of it, so a restart keeps it good.
// `to`: a contact { id, phoneNumber, username, fullName }, or a chat of the account { chat, title }.
const refOf = (account, to) => Buffer.from(JSON.stringify([account, to])).toString('base64url');
const readRef = (ref) => { try { const [account, to] = JSON.parse(Buffer.from(String(ref), 'base64url')); return account && (to?.id || to?.chat) ? { account, to } : null; } catch { return null; } };

export function createAppPeople({
  bridge,            // () → the primary connection's port (listAccounts, searchContacts, startChat, listChatsRaw)
  reaches,           // (surface) → can a door there post and hear
  loadState, resolve, // the registry's read, and contacts.resolve
  seed = () => null, // () → what a new conversation is seeded with
  picture = () => ({}), // (conversation) → { pic?, group? } (app-pics.mjs info)
  timeoutMs = PEOPLE_TIMEOUT_MS, timers = { set: setTimeout, clear: clearTimeout }, log = () => {},
}) {
  const within = (p) => {
    let timer;
    return Promise.race([p, new Promise((_, no) => { timer = timers.set(() => no(new Error('timed out')), timeoutMs); })]).finally(() => timers.clear(timer));
  };
  const accounts = async () => (await within(bridge().listAccounts())).filter((a) => a?.accountID && reaches(surfaceOf(a.accountID)));
  // Every chat of the account (the port keeps a walk 60 s). One walk at a time; past the time limit, the last one finished.
  let walking = null, walked = [];
  const allChats = () => {
    walking ??= bridge().listChatsRaw({ full: true }).then((list) => (walked = list)).finally(() => { walking = null; });
    return within(walking).catch(() => walked);
  };

  // Its chat's picture, and the conversation it is asked by (`of`).
  const faceOf = (network, chat) => {
    const of = chat && `${network}/${shortChatId(chat.id)}`, { pic } = of ? picture(of) : {};
    return pic ? { pic, of } : {};
  };

  // The chat id of the 1:1 the account already has with them, else null.
  const chatWith = (chats, account, u) => chats.find((c) => c.accountID === account && c.type === 'single'
    && (c.participants?.items ?? []).some((p) => !p.isSelf && (p.id === u.id || (!!u.phoneNumber && p.phoneNumber === u.phoneNumber))));

  return {
    // → { people: [{ contact, name, network, phone?, username?, kind?: 'group', conversation? }], unanswered: [network] }:
    // the chats of that title, newest activity first, the archived after; then the contacts (hundreds, for two letters).
    async search(q) {
      const found = [], unanswered = new Set();
      const reached = await accounts(), listing = allChats();
      await Promise.all(reached.map(async ({ accountID }, at) => {
        try { found[at] = { accountID, users: await within(bridge().searchContacts(accountID, q)) }; }
        catch (e) { unanswered.add(surfaceOf(accountID)); log(`people: ${surfaceOf(accountID)} did not answer — ${e?.status ?? e?.message}`); }
      }));
      const chats = await listing;
      const terms = parseQuery(q) ?? [fold(q)];   // parseQuery: none under 3 characters
      const titled = chats.filter((c) => reached.some((r) => r.accountID === c.accountID) && c.title && terms.every((t) => fold(c.title).includes(t)));
      const state = titled.length || found.some((f) => f?.users.length) ? await loadState() : null;
      const known = (network, chat) => { const c = chat && getContact(state, network, shortChatId(chat.id)); return c ? { conversation: `${network}/${c.jid}` } : {}; };
      const listed = new Set();   // the 1:1s the contacts stand for
      const people = found.filter(Boolean).flatMap(({ accountID, users }) => users.flatMap((u) => {
        const name = u?.fullName || u?.phoneNumber || u?.username;
        if (!u?.id || u.isSelf || !name) return [];
        const network = surfaceOf(accountID), chat = chatWith(chats, accountID, u);
        if (chat) listed.add(chat.id);
        const { id, phoneNumber, username, fullName } = u;
        return [{ contact: refOf(accountID, { id, phoneNumber, username, fullName }), name, network, ...(phoneNumber ? { phone: phoneNumber } : {}), ...(username ? { username } : {}), ...known(network, chat), ...faceOf(network, chat) }];
      }));
      const newest = (a, b) => !!a.isArchived - !!b.isArchived || String(b.lastActivity ?? '').localeCompare(String(a.lastActivity ?? ''));
      const byTitle = titled.filter((c) => !listed.has(c.id)).sort(newest).slice(0, CHATS_MAX).map((c) => {
        const network = surfaceOf(c.accountID);
        return { contact: refOf(c.accountID, { chat: shortChatId(c.id), title: c.title }), name: c.title, network, ...(c.type === 'group' ? { kind: 'group' } : {}), ...known(network, c), ...faceOf(network, c) };
      });
      return { people: [...byTitle, ...people], unanswered: [...unanswered] };
    },

    // The contact's 1:1, started or reused (no message sent), or the chat the ref names, registered → its conversation;
    // null: no such contact here.
    async start(ref) {
      const at = readRef(ref);
      if (!at || !(await accounts()).some((a) => a.accountID === at.account)) return null;
      const chat = at.to.chat ? { id: at.to.chat, title: at.to.title } : await bridge().startChat(at.account, at.to);
      const chatId = shortChatId(chat?.chatID ?? chat?.id ?? '');
      if (!chatId) throw new Error('Beeper gave no chat');
      const surface = surfaceOf(at.account);
      const slug = await resolve(surface, chatId, { chatName: chat.title || at.to.fullName || at.to.phoneNumber || at.to.username, seed: seed(), ownChat: true });
      const after = slug && getContact(await loadState(), surface, chatId);
      if (!after) throw new Error('no conversation folder');
      return `${surface}/${after.jid}`;
    },
  };
}
