// The id a being sees for a message: `#mmdd-hhmmss`, from the message's OWN timestamp in the
// node's default_time_zone (UTC when unset). Same for the ear's and the mouth's copy, because the
// origin timestamp is the field both accounts read identically. Platform ids (Beeper's numeric
// sort ids, Telegram's message_id, the app's ids) stay what every platform call uses; this map is
// the one place a display id is turned back into one.
//
// Per chat: display id <-> platform id, persisted as JSONL so a restart keeps both the mapping and
// the collision suffixes (two messages in one second: `#1214-141835`, `…b`, `…c`).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const PER_CHAT_CAP = 5000;
const COMPACT_EVERY = 2000;
const DISPLAY_RE = /^\d{4}-\d{6}(?:[b-z]|z\d+)?$/;

export const isDisplayId = (s) => DISPLAY_RE.test(String(s ?? ''));

export function stampOf(ts, timeZone = null) {
  const d = new Date(ts ?? Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour12: false, hourCycle: 'h23', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d);
      const at = (t) => parts.find((p) => p.type === t)?.value ?? '';
      return `${at('month')}${at('day')}-${at('hour')}${at('minute')}${at('second')}`;
    } catch { /* invalid zone: UTC below */ }
  }
  return `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

// 1 -> b … 24 -> z, then z2, z3…
const suffixOf = (n) => (n <= 24 ? String.fromCharCode(97 + n) : `z${n - 23}`);

export function createMsgIdMap({ file = null, timeZone = null, onLog = () => {} } = {}) {
  const chats = new Map();   // chatId -> { byPlatform: Map(platform -> display), byDisplay: Map(display -> platform) }
  const chatOf = (c) => {
    let s = chats.get(c);
    if (!s) { s = { byPlatform: new Map(), byDisplay: new Map() }; chats.set(c, s); }
    return s;
  };
  const put = (c, p, d) => { const s = chatOf(c); s.byPlatform.set(p, d); s.byDisplay.set(d, p); };
  let appends = 0;

  if (file) {
    try {
      for (const l of readFileSync(file, 'utf8').split('\n')) {
        if (!l) continue;
        try { const o = JSON.parse(l); if (o.c != null && o.p != null && o.d) put(String(o.c), String(o.p), String(o.d)); } catch { /* torn line */ }
      }
    } catch { /* fresh */ }
  }

  const persist = (c, p, d) => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify({ c, p, d }) + '\n');
      if (++appends % COMPACT_EVERY === 0) {
        const out = [];
        for (const [chat, s] of chats) {
          const keep = [...s.byPlatform].slice(-PER_CHAT_CAP);
          s.byPlatform = new Map(keep); s.byDisplay = new Map(keep.map(([pp, dd]) => [dd, pp]));
          for (const [pp, dd] of keep) out.push(JSON.stringify({ c: chat, p: pp, d: dd }));
        }
        writeFileSync(file, out.join('\n') + '\n');
      }
    } catch (e) { onLog(`msg-id: persist failed — ${e?.message ?? e}`); }
  };

  return {
    // The display id of (chat, platform id), minted on first sight from `tsMs`. Idempotent.
    assign(chatId, platformId, tsMs = null) {
      if (chatId == null || platformId == null || platformId === '') return null;
      const c = String(chatId), p = String(platformId), s = chatOf(c);
      const had = s.byPlatform.get(p);
      if (had) return had;
      const base = stampOf(tsMs ?? Date.now(), timeZone);
      let d = base;
      for (let n = 1; s.byDisplay.has(d); n++) d = base + suffixOf(n);
      put(c, p, d);
      persist(c, p, d);
      return d;
    },
    // The display id of a known message, else null (a message from before this map existed).
    displayOf(chatId, platformId) {
      if (chatId == null || platformId == null) return null;
      return chats.get(String(chatId))?.byPlatform.get(String(platformId)) ?? null;
    },
    // What a being typed -> the platform id. A display id maps through the chat's table (null when
    // unknown); anything else is a legacy numeric id and passes through untouched.
    resolve(chatId, id) {
      const t = String(id ?? '').trim().replace(/^#/, '');
      if (!t) return null;
      if (!isDisplayId(t)) return t;
      return chats.get(String(chatId))?.byDisplay.get(t) ?? null;
    },
  };
}
