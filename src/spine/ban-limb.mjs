// ban-limb.mjs — /ban #<id> [minutes] [reason] (agents.<name>.actions: [ban]): mutes the sender of that line through
// floodBan, so /bans, /unban and state/bans.json cover it. Only lines in a bounded in-memory record of recent ones.
// Never an allowed user, the operator, a being, the mouth or this node's own accounts.
const SEP = '\u0000';
const digits = (v) => String(v ?? '').replace(/\D/g, '');

export function createBanLimb({ floodBan, wasSentByUs = () => false, ownAccounts = () => [], say = () => {}, max = 5000, now = () => Date.now() } = {}) {
  const seen = new Map();
  return {
    note(ev) {
      if (ev?.msgId == null || ev.kind === 'reaction') return;
      const k = `${ev.chatId}${SEP}${ev.msgId}`;
      seen.delete(k);
      seen.set(k, { surface: ev.surface, senderId: ev.senderId, senderName: ev.senderName, chatName: ev.chatName, authorized: !!ev.authorized, isSender: !!ev.isSender, fromNode: ev.fromNode ?? null });
      if (seen.size > max) seen.delete(seen.keys().next().value);
    },
    // Senders of recent lines in `chats` whose shown name (any case) or id is `who`.
    find(chats, who) {
      const want = String(who ?? '').trim().toLowerCase(), out = new Map();
      for (const [k, r] of seen) {
        const chatId = k.slice(0, k.indexOf(SEP));
        if (!chats.includes(chatId) || !r.senderId || (String(r.senderId).toLowerCase() !== want && String(r.senderName ?? '').toLowerCase() !== want)) continue;
        out.set(`${r.surface}${SEP}${chatId}${SEP}${r.senderId}`, { ...r, chatId });
      }
      return [...out.values()];
    },
    async ban(a, ev, being) {
      const rec = seen.get(`${ev.chatId}${SEP}${a.targetId}`);
      const refuse = (why) => { say(`ban refused (${being}, #${a.shownId ?? a.targetId}): ${why}`); return { outcome: 'refused', detail: why }; };
      if (!rec) return refuse('no recent line with that id in this chat');
      const who = rec.senderName || rec.senderId;
      if (rec.authorized || rec.isSender) return refuse(`${who} is the operator or an allowed user`);
      if (rec.fromNode != null || wasSentByUs(ev.chatId, a.targetId, being)) return refuse('that line is a being or the mouth');
      if (!rec.senderId) return refuse('the line has no sender id');
      if (digits(rec.senderId) && ownAccounts().map(digits).includes(digits(rec.senderId))) return refuse('that is one of this node own accounts');
      const chatName = rec.chatName ?? ev.chatName;
      const ok = floodBan.ban(rec.surface, ev.chatId, rec.senderId, { reason: a.reason ?? 'mod', senderName: rec.senderName, chatName, minutes: a.minutes, by: 'being' });
      if (!ok) return refuse(`${who} is on media_flood.never_ban`);
      const e = floodBan.list().find((b) => b.surface === rec.surface && b.chatId === ev.chatId && b.senderId === rec.senderId);
      const mins = e ? Math.max(1, Math.round((e.until - now()) / 60_000)) : (a.minutes ?? '?');
      say(`ban: ${who} in ${chatName ?? ev.chatId} muted ${mins}m by ${being} — ${a.reason ?? 'no reason'} (#${a.shownId ?? a.targetId})`);
      return { outcome: 'banned' };
    },
  };
}
