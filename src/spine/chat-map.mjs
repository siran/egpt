// chat-map.mjs — state/chat-map.json (limbs.beeper.chat_map): each Beeper chat id beside the network's own (WhatsApp
// …@g.us, …@lid), which the Desktop API does not give and Beeper's index.db does. For the day Beeper's ids mean nothing.
// A row is only added to or updated, never dropped. Logs carry counts only: the file holds names and phones.
import { statSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { shortChatId } from '../bridges/chat-id.mjs';
import { getContact } from '../conversations-state.mjs';
import { replaceFile } from '../tools/replace-file.mjs';
import { beeperProfileDirs } from './app-pics.mjs';
import { surfaceOf } from './identity.mjs';

export const CHAT_MAP_FILE = 'chat-map.json';
export const START_MS = 60_000, PASS_MS = 3600_000, RETRY_MS = 5 * 60_000;
// Past listChatsRaw's and chatRaw's 60 s cache, so a new chat is not answered from before it.
export const SOON_MS = 65_000;

// Each profile's database, the last written first: its word wins over a stale profile's.
export function beeperDatabases(egptHome, o) {
  const at = (file) => { try { return statSync(file).mtimeMs; } catch { return 0; } };
  return beeperProfileDirs(egptHome, o).map((dir) => join(dir, 'index.db'))
    .map((file) => [file, at(file) && Math.max(at(file), at(`${file}-wal`))]).filter(([, t]) => t)
    .sort((a, b) => b[1] - a[1]).map(([file]) => file);
}

// → [[short chat id, native id | null]]. Beeper's own live database: read-only, one query, closed. account.db is never opened.
export async function readNativeIds(file, { busyMs = 200 } = {}) {
  const { DatabaseSync } = await import('node:sqlite');   // lazy: it warns that it is experimental
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${Number(busyMs)}`);
    return db.prepare("SELECT threadID AS id, CASE WHEN json_valid(thread) THEN json_extract(thread, '$.extra.bridge.channel.id') END AS native FROM threads")
      .all().map((r) => [shortChatId(r.id), r.native == null || r.native === '' ? null : String(r.native)]);
  } finally { db.close(); }
}

const keyOf = (account, id) => `${account} ${shortChatId(id)}`;
const personKey = (m) => m.phone ?? m.name;

// The row after this sighting of the chat. What Beeper no longer says stays as it was.
export function mergeRow(old, { account, chat, native, folder, day }) {
  const network = surfaceOf(chat.accountID), type = chat.type ?? old?.type ?? null;
  const items = chat.participants?.items ?? [];
  const others = items.filter((p) => !p.isSelf);
  const listed = type === 'group' ? others.map((p) => ({ name: p.fullName || null, phone: p.phoneNumber || null })).filter(personKey) : [];
  // a cut-off roster (hasMore) adds to what was known
  const members = !listed.length ? old?.members
    : chat.participants.hasMore ? [...new Map([...(old?.members ?? []), ...listed].map((m) => [personKey(m), m])).values()] : listed;
  const former = [...new Set([...(old?.former_native_ids ?? []), ...(native && old?.native_id ? [old.native_id] : [])])].filter((n) => n !== (native ?? old?.native_id));
  const phone = (type === 'single' && others[0]?.phoneNumber) || old?.phone;
  return {
    account, beeper_id: chat.id, network,
    native_id: native ?? old?.native_id ?? null,
    ...(former.length ? { former_native_ids: former } : {}),
    type,
    title: chat.title || old?.title || null,
    ...(phone ? { phone } : {}),
    ...(members ? { members } : {}),
    folder: folder ?? old?.folder ?? null,
    first_seen: old?.first_seen ?? day,
    last_seen: day,   // a day, so an unchanged map is written at most once a day
  };
}

export function createChatMap({
  enabled = false,
  path,                     // the file
  sources,                  // () → [{ account, port }] (listChatsRaw, chatRaw)
  databases,                // () → Beeper's index.db files (beeperDatabases)
  loadState,                // the conversation registry
  read = readNativeIds,
  now = () => Date.now(), log = () => {},
  timers = { set: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clear: clearTimeout },
}) {
  if (!enabled) return { start() {}, stop() {}, heard() {}, hearing: (port) => port, pass: async () => {}, idle: async () => {} };

  let rows = null, written = null, healthy = null, stopped = false, timer = null, soon = null;
  let known = new Set();          // short chat ids the map holds
  const pending = new Map();      // short chat id → the connection it was heard on

  async function load() {
    if (rows) return;
    let kept = [];
    try { kept = JSON.parse(await readFile(path, 'utf8')).chats; }
    catch (e) { if (e?.code !== 'ENOENT') throw Object.assign(new Error(), { why: `the file is not readable (${e?.code ?? 'not JSON'}); left as it is` }); }
    rows = new Map(kept.map((r) => [keyOf(r.account, r.beeper_id), r]));
    known = new Set(kept.map((r) => shortChatId(r.beeper_id)));
    written = kept.length ? JSON.stringify(kept) : null;
  }

  async function nativeIds() {
    const ids = new Map();
    let failed = null, threads = 0;
    const files = databases();
    for (const file of files) {
      try {
        for (const [id, native] of await read(file)) { threads++; if (native && !ids.has(id)) ids.set(id, native); }
      } catch (e) { failed = e?.errcode ?? e?.code ?? 'error'; }   // never the message: it may hold a path
    }
    const why = !files.length ? "Beeper's database was not found" : failed != null ? `Beeper's database was not read (${failed})`
      : threads && !ids.size ? "Beeper's database holds no network ids where they were" : null;
    return { ids, why };
  }

  async function take(found) {   // [[account, chat]] → { added, changed }
    const { ids } = found, day = new Date(now()).toISOString().slice(0, 10);
    const state = await loadState();
    let added = 0, changed = 0;
    for (const [account, chat] of found.chats) {
      if (!chat?.id || !chat.accountID) continue;
      const key = keyOf(account, chat.id), old = rows.get(key), short = shortChatId(chat.id);
      const c = getContact(state, surfaceOf(chat.accountID), short);
      const row = mergeRow(old, { account, chat, day, native: ids.get(short) ?? null, folder: c?.slug ? `${c.surface}/${c.slug}` : null });
      if (!old) added++;
      else if (old.native_id && old.native_id !== row.native_id) changed++;
      rows.set(key, row);
      known.add(short);
    }
    if (changed) log(`chat map: ${changed} chat(s) changed their network id, the old one is kept`);
    return { added, changed };
  }

  async function save() {
    const list = [...rows.values()], next = JSON.stringify(list);
    if (!list.length || next === written) return;
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ chats: list }, null, 1)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await replaceFile(tmp, path);
    written = next;
  }

  async function full() {
    await load();
    const chats = [], ports = new Set();
    let why = null;
    for (const { account, port } of sources()) {
      if (ports.has(port)) continue;
      ports.add(port);
      try {
        const list = await port.listChatsRaw({ full: true });
        if (!list.length) why = 'Beeper listed no chats';
        for (const chat of list) chats.push([account, chat]);
      } catch (e) { why = `Beeper did not list its chats (${e?.status ?? e?.code ?? 'error'})`; }
    }
    if (!ports.size) why = 'no Beeper connection';
    const db = await nativeIds();
    const { added } = await take({ chats, ids: db.ids });
    await save();
    return { why: why ?? db.why, added };
  }

  // The chats heard and not in the map, one GET each: no walk.
  async function fresh() {
    await load();
    const asked = [...pending].filter(([id]) => !known.has(id));
    pending.clear();
    if (!asked.length) return;
    const all = sources(), chats = [];
    for (const [id, connection] of asked) {
      const source = all.find((s) => s.account === connection) ?? all[0];
      const chat = await source?.port.chatRaw(id);
      if (chat) chats.push([source.account, chat]);
    }
    if (!chats.length) return;
    await take({ chats, ids: (await nativeIds()).ids });
    await save();
  }

  let queue = Promise.resolve();   // one at a time: both write the file
  const inTurn = (work) => (queue = queue.then(() => (stopped ? undefined : work())));
  function health(ok, line) {
    if (ok !== healthy) log(`chat map: ${line}`);
    healthy = ok;
  }
  const pass = () => inTurn(async () => {
    try {
      const { why, added } = await full();
      const list = [...rows.values()];
      health(!why, why ? `not up to date: ${why}` : `${list.length} chats, ${list.filter((r) => r.native_id).length} with their network id, ${added} new`);
    } catch (e) { health(false, `not up to date: ${e?.why ?? e?.code ?? 'error'}`); }
  });

  function schedule(ms) {
    if (stopped) return;
    timer = timers.set(() => pass().then(() => schedule(healthy ? PASS_MS : RETRY_MS)), ms);
  }
  function heard(chatId, connection = null) {
    const id = shortChatId(chatId ?? '');
    if (stopped || !id || known.has(id)) return;
    pending.set(id, connection);
    soon ??= timers.set(() => {
      soon = null;
      inTurn(() => fresh().catch((e) => health(false, `not up to date: ${e?.why ?? e?.code ?? 'error'}`)));
    }, SOON_MS);
  }

  return {
    start: () => schedule(START_MS),
    stop() { stopped = true; timers.clear(timer); timers.clear(soon); },
    pass, heard,
    // A Beeper port whose arrivals are noted on their way to the spine.
    hearing: (port, connection) => new Proxy(port, {
      get: (t, k) => (k === 'onMessage'
        ? (cb) => t.onMessage((msg) => { heard(msg?.from?.chatId, connection); return cb(msg); })
        : Reflect.get(t, k, t)),
    }),
    idle: () => queue,
  };
}
