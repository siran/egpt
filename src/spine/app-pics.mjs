// app-pics.mjs — the pictures of the app's conversations and of the people in them (app.mjs: `pic` in the lists,
// GET /app/avatar). From Beeper (primary account first), or the Bot API for a Telegram bot chat (tg:…). info() answers
// from an on-disk index that refresh() fills and no list waits for; bytes are fetched when asked for. Nothing of a
// request becomes a path or a URL: it is only looked up in the index. A name two people share has no picture.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shortChatId } from '../bridges/chat-id.mjs';
import { surfaceOf } from './identity.mjs';
import { replaceFile } from '../tools/replace-file.mjs';

export const PIC_MAX_BYTES = 1024 * 1024;   // served as Beeper has it (no resizing): a larger one is not
const PIC_FILES_MAX = 600;
const AGAIN_MS = 5 * 60_000, FAILED_AGAIN_MS = 30_000, BOT_AGAIN_MS = 24 * 3600_000;
const ACCOUNTS = ['primary', 'secondary'];
const BOT = /^telegram\/(tg:.+)$/;
const MEMBERS_MAX = 100;   // of a bot chat, asked for their photo

// Beeper Desktop's profile folders: the default one, the docker image's further accounts beside it (BeeperTexts-<name>,
// docker/entrypoint.sh), and each setup/ profile under EGPT_HOME/state (<name>-beeper).
export function beeperProfileDirs(egptHome, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  const data = platform === 'win32' ? env.APPDATA ?? join(home, 'AppData', 'Roaming') : platform === 'darwin' ? join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME ?? join(home, '.config');
  const state = join(egptHome, 'state');
  const named = existsSync(data) ? readdirSync(data).filter((n) => n.startsWith('BeeperTexts-')) : [];
  const own = existsSync(state) ? readdirSync(state).filter((n) => n.endsWith('-beeper')) : [];
  return [...['BeeperTexts', ...named].map((n) => join(data, n)), ...own.flatMap((n) => [join(state, n), join(state, n, 'userdata')])];
}
export const beeperMediaRoots = (egptHome, o) => beeperProfileDirs(egptHome, o).map((dir) => join(dir, 'media'));

export function typeOf(b) {
  const at = (from, to) => b.subarray(from, to).toString('latin1');
  if (at(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (at(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WEBP') return 'image/webp';
  if (at(0, 6) === 'GIF87a' || at(0, 6) === 'GIF89a') return 'image/gif';
  return null;
}

const versionOf = (s) => createHash('sha256').update(s).digest('base64url').slice(0, 12);
const pictureOf = (c) => c.imgURL || (c.type === 'single' ? (c.participants?.items ?? []).find((p) => !p.isSelf)?.imgURL : null) || null;
const usable = (url) => typeof url === 'string' && (/^(file|mxc|localmxc):/.test(url) || isAbsolute(url));

export function createAppPics({
  dir,                       // the index and the bytes
  sources,                   // () → [{ account: 'primary'|'secondary', port }] (listChatsRaw, assetBytes)
  telegram = () => null,     // () → the bot's port (chatPhoto, userPhoto, fileBytes), or null
  members = async () => [],  // (conversation) → [[sender id, name]] of those who wrote there, from disk
  roots,                     // () → the folders a picture may be read from
  now = () => Date.now(), log = () => {},
}) {
  const index = join(dir, 'index.json');
  let chats = new Map(), bot = new Map();   // account → Map(conversation → [url|null, group, [[id, name, url|null]]]); conversation or user:<id> → { group, key?, fileId?, at }
  const known = new Map();   // conversation → { at, list: members() }
  try {
    const kept = JSON.parse(readFileSync(index, 'utf8'));
    chats = new Map(kept.chats.map(([account, list]) => [account, new Map(list)]));
    bot = new Map(kept.bot);
  } catch (e) { if (e?.code !== 'ENOENT') log(`pics: the index is not read — ${e?.message ?? e}`); }

  // → { version, from: url | fileId, account? }, group
  const find = (conversation) => {
    let group = false, at = null;
    for (const account of ACCOUNTS) {
      const [url, many] = chats.get(account)?.get(conversation) ?? [];
      group ||= !!many;
      if (url && !at) at = { version: versionOf(url), url, account };
    }
    const b = bot.get(conversation);
    group ||= !!b?.group;
    if (b?.key && !at) at = { version: versionOf(b.key), fileId: b.fileId };
    return { group, at };
  };
  // → { pic?: version key, group?: true }
  const info = (conversation) => {
    const { group, at } = find(conversation);
    return { ...(at ? { pic: at.version } : {}), ...(group ? { group: true } : {}) };
  };

  // → { version, url | fileId, account? } of a person there, or null.
  const findPerson = (conversation, name) => {
    const ids = (known.get(conversation)?.list ?? []).filter(([, n]) => n === name).map(([id]) => String(id));
    let at = null;
    for (const account of ACCOUNTS) {
      const got = (chats.get(account)?.get(conversation)?.[2] ?? []).filter(([id, n]) => (ids.length ? ids.includes(id) : n === name));
      if (got.length > 1) return null;
      const url = got[0]?.[2];
      if (url && !at) at = { version: versionOf(url), url, account };
    }
    const b = !at && BOT.test(conversation) && ids.length === 1 ? bot.get(`user:${ids[0]}`) : null;
    return b?.key ? { version: versionOf(b.key), fileId: b.fileId } : at;
  };
  const person = (conversation, name) => { const at = findPerson(conversation, name); return at ? { pic: at.version } : {}; };
  // Members are re-read at most every AGAIN_MS; the refresh is not waited for.
  async function people(conversation) {
    if (now() - (known.get(conversation)?.at ?? -Infinity) >= AGAIN_MS) {
      const list = await members(conversation).catch((e) => { log(`pics: members not read — ${e?.code ?? 'error'}`); return []; });
      known.set(conversation, { at: now(), list });
    }
    refresh([conversation]);
  }

  const listeners = new Set();
  const signature = () => JSON.stringify([ACCOUNTS.map((a) => [...(chats.get(a) ?? [])]), [...bot].map(([k, b]) => [k, b.key, b.group])]);
  async function save() {
    await mkdir(dir, { recursive: true });
    await writeFile(`${index}.tmp`, JSON.stringify({ chats: [...chats].map(([account, list]) => [account, [...list]]), bot: [...bot] }), 'utf8');
    await replaceFile(`${index}.tmp`, index);
  }

  let walking = null, next = 0;
  async function walk() {
    let ok = true;
    const ports = new Set();
    for (const { account, port } of sources()) {
      if (ports.has(port)) continue;   // two names, one Beeper
      ports.add(port);
      try {
        const list = await port.listChatsRaw({ full: true });
        if (!list.length) { ok = false; continue; }   // what was known stays
        chats.set(account, new Map(list.filter((c) => c?.id && c.accountID).map((c) => {
          const url = pictureOf(c);
          const others = (c.participants?.items ?? []).filter((p) => !p.isSelf && p.id).map((p) => [p.id, p.fullName ?? null, usable(p.imgURL) ? p.imgURL : null]);
          return [`${surfaceOf(c.accountID)}/${shortChatId(c.id)}`, [usable(url) ? url : null, c.type === 'group' ? 1 : 0, others]];
        })));
      } catch (e) { ok = false; log(`pics: ${account}'s chats not listed — ${e?.status ?? e?.message ?? e}`); }
    }
    return ok;
  }
  // The chats are listed at most every AGAIN_MS; a bot chat's photos once a day.
  function refresh(conversations = []) {
    walking ??= (async () => {
      const was = signature();
      let asked = false;
      if (now() >= next) { asked = true; next = now() + ((await walk()) ? AGAIN_MS : FAILED_AGAIN_MS); }
      for (const conversation of conversations) {
        const id = BOT.exec(conversation)?.[1], port = id && telegram();
        if (!port) continue;
        const users = (known.get(conversation)?.list ?? []).map(([user]) => String(user)).filter((user) => /^\d+$/.test(user)).slice(0, MEMBERS_MAX);
        for (const [key, ask] of [[conversation, () => port.chatPhoto(id)], ...users.map((user) => [`user:${user}`, () => port.userPhoto(user)])]) {
          if (now() - (bot.get(key)?.at ?? -Infinity) < BOT_AGAIN_MS) continue;
          const said = await ask();
          asked = true;
          bot.set(key, said ? { ...said, at: now() } : { ...bot.get(key), at: now() });
        }
      }
      const changed = signature() !== was;
      if (asked) await save();
      if (changed) for (const fn of listeners) fn();
    })().catch((e) => log(`pics: ${e?.message ?? e}`)).finally(() => { walking = null; });
    return walking;
  }

  // Reads only inside Beeper's own media folders, by real path.
  async function fromDisk(url) {
    const file = await realpath(url.startsWith('file:') ? fileURLToPath(url) : url);
    for (const root of roots()) {
      const real = await realpath(root).catch(() => null);
      const rel = real && relative(real, file);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      return (await stat(file)).size <= PIC_MAX_BYTES ? readFile(file) : null;
    }
    log('pics: a picture outside Beeper\'s media folders is not read');
    return null;
  }
  async function trim() {
    const names = (await readdir(dir)).filter((n) => n.endsWith('.pic'));
    if (names.length <= PIC_FILES_MAX) return;
    const aged = await Promise.all(names.map(async (n) => [(await stat(join(dir, n)).catch(() => null))?.mtimeMs ?? 0, n]));
    for (const [, n] of aged.sort((a, b) => a[0] - b[0]).slice(0, names.length - PIC_FILES_MAX)) await unlink(join(dir, n)).catch(() => {});
  }
  async function fetched({ version, url, fileId, account }) {
    const file = join(dir, `${version}.pic`);
    const kept = await readFile(file).catch(() => null);
    if (kept) return kept;
    const bytes = fileId ? await telegram()?.fileBytes(fileId, PIC_MAX_BYTES)
      : /^(mxc|localmxc):/.test(url) ? await sources().find((s) => s.account === account)?.port.assetBytes(url, PIC_MAX_BYTES)
        : await fromDisk(url);
    if (!bytes || !typeOf(bytes)) return null;
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.hrtime.bigint()}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, file).catch(() => unlink(tmp));   // already there: asked twice at once
    await trim();
    return bytes;
  }
  // → { bytes, type, version } of the conversation's picture (with a name: that person's in it), or null.
  async function read(conversation, name = null) {
    // Only a conversation the index holds is looked up on disk.
    if (name != null && !known.has(conversation) && (ACCOUNTS.some((a) => chats.get(a)?.has(conversation)) || bot.has(conversation))) await people(conversation);
    const at = name == null ? find(conversation).at : findPerson(conversation, name);
    if (!at) return null;
    try {
      const bytes = await fetched(at);
      const type = bytes && typeOf(bytes);
      return type ? { bytes, type, version: at.version } : null;
    } catch (e) { log(`pics: a picture was not read — ${e?.code ?? e?.status ?? 'error'}`); return null; }
  }

  return { info, person, people, read, refresh, onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
}
