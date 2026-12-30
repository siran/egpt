// own-chats.mjs — whether the operator's own account is in a chat, asked of its Beeper and kept a short while. A door on a
// chat it is not in takes no line (boot.mjs appDoorReadOnly). ask(chatId): the chat, false (no such chat there) or null (unknown).

export const NOT_IN_CHAT = 'Your own account is not in this chat; only the agents\' is. You can read it here.';

export function createOwnChats({ ask, now, keepMs = 30_000, waitMs = 1000 }) {
  const chats = new Map();   // chatId → { held: true | false | null, undefined before the first answer; at; asking }
  let slow = false;   // a wait ran out: no more of them until Beeper answers
  const of = (id) => chats.get(id) ?? chats.set(id, { held: undefined, at: -Infinity, asking: null }).get(id);
  const again = (id) => {
    const chat = of(id);
    return (chat.asking ??= Promise.resolve().then(() => ask(id)).catch(() => null).then((raw) => {
      Object.assign(chat, { held: raw === false ? false : raw ? true : null, at: now(), asking: null });
      slow = false;
    }));
  };
  // Waited for, briefly, only before the first answer and to take back a "no"; else the kept answer serves meanwhile.
  async function check(id) {
    const chat = of(id);
    if (now() - chat.at < keepMs) return;
    const wait = !slow && (chat.held === undefined || chat.held === false), asked = again(id);
    if (!wait) return;
    let timer;
    await Promise.race([asked, new Promise((r) => { timer = setTimeout(() => { slow = true; r(); }, waitMs); })]);
    clearTimeout(timer);
  }
  return { check, again, absent: (id) => chats.get(id)?.held === false };
}
