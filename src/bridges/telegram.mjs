// telegram.mjs — the Telegram limb: one bot on the Bot API, over HTTPS with plain fetch.
// Long polling (getUpdates): the node dials out, no inbound port, no webhook.
// It is the "real" bridge behind the port adapter (beeper-port.mjs createBeeperBridgePort with
// `start` injected), so it keeps startBeeperBridge's contract and the wrap/stream/status logic
// stays in one place. Media is downloaded (getFile) and goes through the same intake as Beeper's
// (limb-intake.mjs: voice note, 👂, readback; the host's onMedia saves it).
// Inside the spine a chat id is `tg:<chat id>`; the prefix is dropped only at the API call.
// A forum topic is a chat of its own, `tg:<chat id>/<thread id>` (message_thread_id at the API); General
// is the chat itself. /split makes a topic (createGroup), /end closes one (archiveChat).
// No invisible characters go out (visibleOnly; Telegram reads hidden text as spam, 2026-10-24): the
// port's wrap adds no structural frame, and send/edit/caption strip what is left. So the bot's own
// message is known by its sender, and the being who wrote it by its visible stamp (stampedBeing).
// A bot never receives its own posts: the operator's line from an app door is posted as "<name>: <text>" and taken as his own
// message (postAsOperator); a being's settled line that names a handle is handed in as the
// echo Beeper would deliver (echo, below), so the spine wakes the being it addresses.
// A being's Markdown goes out as Telegram HTML (md-to-tg-html.mjs); text Telegram cannot parse goes
// once more as plain text.
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { secretPath, readSecret } from '../secrets.mjs';
import { mentionStatus } from '../auto-mode.mjs';
import { stripNodeSignature } from '../node-signature.mjs';
import { stripInvisible } from '../invisible.mjs';
import { mdToTgHtml } from '../md-to-tg-html.mjs';
import { reactionAction, editAction, isLiveStreamFrame } from '../dispatch-line.mjs';
import { mediaKind, MIME_BY_EXT } from '../media-kind.mjs';
import { shouldDownload } from '../media-save.mjs';
import { POSTS_BACK_DELAY_MS } from '../incoming-media.mjs';
import { transcribeAudioFile } from '../tools/transcribe.mjs';
import { makeWrapPersona, stampedBeing, BEING_STAMP } from './persona-wrap.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';
import { peerOf, friendOf, friendPostKey, relayEvidence, operatorHeadOf } from './peer-relay.mjs';
import { shortChatId } from './chat-id.mjs';
import { startVoiceNote, readBack, savedEntry, withMediaLines, VOICE_NOTE_PLACEHOLDER } from './limb-intake.mjs';

export const TG_PREFIX = 'tg:';
export const isTelegramChatId = (id) => String(id ?? '').startsWith(TG_PREFIX);
const apiChatId = (id) => (isTelegramChatId(id) ? String(id).slice(TG_PREFIX.length).split('/')[0] : null);
const threadOf = (id) => { const t = String(id ?? '').split('/')[1]; return t ? Number(t) : null; };
const inThread = (id) => (threadOf(id) != null ? { message_thread_id: threadOf(id) } : {});
// A topic's group (its General chat), `tg:<chat id>`; null for anything that is not a topic.
export const topicGroupOf = (id) => (isTelegramChatId(id) && threadOf(id) != null ? TG_PREFIX + apiChatId(id) : null);
// Opens a supergroup's topic for anyone in the group.
const topicLink = (chat, thread) => `https://t.me/c/${String(chat).replace(/^-100/, '')}/${thread}`;
// What a chat needs before the bot can make a topic in it (createGroup's reason).
export const TOPICS_NEEDED = 'turn on Topics in this group and make me an admin with "Manage topics"';

// The bot token lives in a file, never in config.yaml: $EGPT_HOME/secrets/telegram-<connection>.token
export const telegramTokenPath = (home, connection) => secretPath(home, `telegram-${connection}.token`);
export const secretTag = (s) => `${s.length} chars, sha256 ${createHash('sha256').update(s).digest('hex').slice(0, 12)}`;

// { token, path, warn } or { token: null, path, problem }.
export const readTelegramToken = (home, connection, opts) => readSecret(home, `telegram-${connection}.token`, opts);

const API_BASE = 'https://api.telegram.org';
const POLL_TIMEOUT_S = 25;
const POLL_ABORT_MS = (POLL_TIMEOUT_S + 15) * 1000;   // a silently dropped connection must not hang the poll
const TEXT_MAX = 4000;                                // under the 4096 limit, room for the signature
const EDIT_MIN_MS = 1000;                             // Telegram rate-limits edits; one a second per stream
const RETRY_MIN_MS = 3_000, RETRY_MAX_MS = 60_000;
const CONFLICT_MIN_MS = 60_000, CONFLICT_MAX_MS = 15 * 60_000;
const RETRY_AFTER_MAX_S = 30;
const NET_RETRY_MS = [1_000, 3_000, 9_000];
// A repeat changes nothing (at worst refused "not modified"); any other method makes something.
const IDEMPOTENT = new Set(['editMessageText', 'setMessageReaction', 'getFile', 'getChat', 'getChatMember', 'closeForumTopic', 'setChatTitle', 'setChatDescription']);
// Retry rule: any method if the request never left (getaddrinfo, syscall 'connect' incl. net's happy-eyeballs AggregateError = EDW's ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT); after it may have (read ECONNRESET/ETIMEDOUT, UND_ERR_SOCKET) only IDEMPOTENT.
const unsent = (c) => c?.code === 'UND_ERR_CONNECT_TIMEOUT' || c?.syscall === 'connect' || c?.syscall === 'getaddrinfo'
  || (Array.isArray(c?.errors) && c.errors.length > 0 && c.errors.every(unsent));
const WAKE_WINDOW_MS = 15 * 60_000;                   // older than this before start (or wake) = backlog, as on Beeper
const SENT_MAX = 2000;
// Where an owner is present (require_owner_present): how long a group's answer stands, and when a failed check is tried again.
const PRESENT_TTL_MS = 10 * 60_000, ABSENT_TTL_MS = 60_000, PRESENCE_RETRY_MS = 30_000;
const isMember = (r) => ['creator', 'administrator', 'member'].includes(r?.status) || (r?.status === 'restricted' && r.is_member === true);
const DOWNLOAD_MAX = 20 * 1024 * 1024;                // the Bot API serves files up to 20 MB
const CAPTION_MAX = 1000;                             // under the 1024 limit
const MEDIA_SEND = {
  image: { method: 'sendPhoto', field: 'photo' }, video: { method: 'sendVideo', field: 'video' },
  voice: { method: 'sendVoice', field: 'voice' }, audio: { method: 'sendAudio', field: 'audio' },
  document: { method: 'sendDocument', field: 'document' },
};

// Split into pieces of at most TEXT_MAX, at the last blank line in the window, else the last line break,
// else the last whitespace; only a window with none of these (one giant word or URL) is cut by code point,
// never inside a surrogate pair. Lossless: the separator stays at the END of the piece before the cut (Telegram
// trims trailing whitespace), so the pieces rejoin to the original. A cut never leaves a blank piece.
// The text is plain markdown here (each piece goes through mdToTgHtml on its own), not HTML.
// Stable while a stream grows: once the text passes TEXT_MAX the first window is fixed, so the first piece
// never moves again (before that the text is one piece).
function chunks(text) {
  const s = String(text ?? '');
  const out = [];
  let pos = 0;
  while (s.length - pos > TEXT_MAX) {
    let end = pos + TEXT_MAX;
    const c = s.charCodeAt(end);
    if (c >= 0xDC00 && c <= 0xDFFF) end--;                  // end would split a surrogate pair
    const win = s.slice(pos, end + 1);                      // one past the cut, so a separator AT end counts
    const at = (i) => (win.slice(0, i).trim() ? Math.min(pos + i, end) : -1);
    let cut = -1;
    for (const m of win.matchAll(/\n[ \t]*\n\s*/g)) cut = Math.max(cut, at(m.index + m[0].length));
    if (cut < 0) { const i = win.lastIndexOf('\n'); if (i >= 0) cut = at(i + 1); }
    if (cut < 0) { const m = [...win.matchAll(/\s/g)].pop(); if (m) cut = at(m.index + 1); }
    if (cut <= pos) cut = end;
    out.push(s.slice(pos, cut));
    pos = cut;
  }
  out.push(s.slice(pos));
  return out;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The one attachment a Telegram message carries: { file, kind, mime, fileName, voice, isVoiceNote, duration }.
// A voice note and an audio file are both transcribed, as on Beeper (VOICE / AUDIO).
export function pickMedia(m) {
  const of = (file, mime, extra = {}) => ({ file, mime, kind: mediaKind(mime, String(file?.file_name ?? '').split('.').pop()), fileName: file?.file_name ?? null, ...extra });
  if (Array.isArray(m.photo) && m.photo.length) return of(m.photo.at(-1), 'image/jpeg');
  if (m.voice) return of(m.voice, m.voice.mime_type || 'audio/ogg', { voice: true, isVoiceNote: true, duration: m.voice.duration });
  if (m.audio) return of(m.audio, m.audio.mime_type || 'audio/mpeg', { voice: true, duration: m.audio.duration });
  if (m.video_note) return of(m.video_note, 'video/mp4');
  if (m.video) return of(m.video, m.video.mime_type || 'video/mp4');
  if (m.animation) return of(m.animation, m.animation.mime_type || 'video/mp4');
  if (m.document) return of(m.document, m.document.mime_type || '');
  if (m.sticker) return of(m.sticker, m.sticker.is_video ? 'video/webm' : m.sticker.is_animated ? 'application/x-tgsticker' : 'image/webp');
  return null;
}

export function startTelegramBridge({
  telegramToken,
  connection = 'main',
  isAllowedUser = () => false,
  wakeWords,
  wakeWordsIn = async () => null,   // (network, chatId) => that chat's sets when it overrides a being's handles (boot)
  addressWithoutAt = true,
  nodeName = '',
  msgIds = null,             // src/msg-id.mjs: the `#mmdd-hhmmss` display ids; null = platform ids shown
  personaStamps = () => [],  // [{ being, bodyEmoji, label }]: reads a being off its stamp (stampedBeing)
  friends = () => [],        // limbs.telegram.<connection>.friends (peer-relay.mjs): another person's node's bot, whose beings speak for themselves in one group
  peers = () => [],          // limbs.telegram.<connection>.peers (peer-relay.mjs): a peer node's bot, and the operator's turns it relays in one group
  resumedAt = () => null,
  presence = () => null,     // () => the owners' user ids, read live, when the bot answers only where an owner is (limbs.telegram.<c>.require_owner_present); null = everywhere
  onIncoming,
  onMessageEdit = null,      // the raw edit hook (the mesh mirror), as on Beeper
  onChatMoved = null,        // (fromChatId, toChatId): a group turned supergroup carries on under a new id
  // The node-level media + voice options boot hands every limb (sharedBridgeOpts), as Beeper takes them.
  onMedia = null,
  media = {},
  transcribe = transcribeAudioFile,
  transcribeCfg = null,
  resolveTranscriptionService = async () => ({ enabled: true, postsBack: false }),
  postsBackDelayMs = POSTS_BACK_DELAY_MS,
  bridgeSignatureOpen = '',
  bridgeSignatureClose = '',
  transcriptionOpen = '',
  transcriptionClose = '',
  voiceWakeWords = [],
  replyWakeWords = null,
  synthesize = null,
  voice = null,
  echoPlan = () => ({ rank: 1, winner: true }),
  echoTimeoutMs = 20_000,
  echoMaxAgeMs = 3_600_000,
  echoGate = (fn) => fn(),
  readTranscript = async () => null,
  outboundFor = null,
  scheduler = undefined,
  mediaDir = join(tmpdir(), 'egpt-telegram'),
  onLog: log = () => {},   // boot tags each line [telegram]
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
  now = () => Date.now(),
} = {}) {
  const token = String(telegramToken ?? '');
  const scrub = (s) => (token ? String(s).split(token).join('<token>') : String(s));
  const startedAt = now();
  const ac = new AbortController();
  const timers = new Map();        // pending waits: timer -> resolve, so stop() ends every loop
  const sent = new Set();          // `${chatId}#${msgId}` of everything this bot posted
  const titles = new Map();
  const failures = new Map();
  const refused = new Set(), refusedLogged = new Set();   // reactions Telegram would not take
  const movedTo = new Map();       // old id → new id (said on both sides, or by a refused send)
  let stopped = false, alive = false, me = null, offset = 0, privacyNoted = false;
  // Anything addressed to an old id goes to the chat it became.
  const current = (chatId) => {
    const [chat, thread] = String(chatId ?? '').split('/');
    const to = movedTo.get(chat);
    return to ? to + (thread ? `/${thread}` : '') : chatId;
  };
  // Handed over once, not awaited, so the conversation has moved before the new id's first message.
  const handOver = (from, to) => {
    if (movedTo.has(from)) return;
    movedTo.set(from, to);
    log(`${from} is now ${to} (a supergroup)`);
    try { Promise.resolve(onChatMoved?.(from, to)).catch((e) => log(`onChatMoved threw — ${e?.message ?? e}`)); }
    catch (e) { log(`onChatMoved threw — ${e?.message ?? e}`); }
  };
  const replyWake = (Array.isArray(replyWakeWords) && replyWakeWords.length) ? replyWakeWords : (wakeWords ?? []);
  const audioCfg = transcribeCfg ?? media.audio_transcribe ?? {};
  const wrapEcho = makeWrapPersona({ bridgeSignatureOpen, bridgeSignatureClose, nodeName, visibleOnly: true });
  const echoTag = { agentSigOpen: transcriptionOpen, agentSigClose: transcriptionClose };
  const transcribing = makeSerialByKey();

  const wait = (ms) => new Promise((resolve) => {
    if (stopped) { resolve(); return; }
    const t = setTimeoutFn(() => { timers.delete(t); resolve(); }, ms);
    timers.set(t, resolve);
  });

  // A FormData body is a multipart upload (media); anything else goes as JSON.
  async function api(method, body = {}, { signal } = {}) {
    const form = body instanceof FormData;
    let res;
    try {
      res = await fetchFn(`${API_BASE}/bot${token}/${method}`, {
        method: 'POST', ...(form ? {} : { headers: { 'Content-Type': 'application/json' } }), body: form ? body : JSON.stringify(body), signal,
      });
    } catch (e) {
      const err = new Error(scrub(`${e?.message ?? e}${e?.cause?.code ? ` (${e.cause.code})` : ''}`));
      if (e?.cause?.code) { err.network = true; err.unsent = unsent(e.cause); }   // no HTTP answer
      throw err;
    }
    const j = await res.json().catch(() => null);
    if (j?.ok) return j.result;
    const err = new Error(scrub(j?.description ?? `HTTP ${res.status}`));
    err.status = j?.error_code ?? res.status;
    err.retryAfter = j?.parameters?.retry_after ?? null;
    err.migrateTo = j?.parameters?.migrate_to_chat_id ?? null;
    throw err;
  }
  // No HTTP answer: tried again per the retry rule. getUpdates/getMe call api(): their loops back off on their own.
  async function attempt(method, body) {
    for (let i = 0; ; i++) {
      try { return await api(method, body); }
      catch (e) {
        if (!e.network || stopped || i === NET_RETRY_MS.length || !(e.unsent || IDEMPOTENT.has(method))) throw e;
        log(`${method} got no answer — ${e.message}; retry ${i + 1}/${NET_RETRY_MS.length} in ${NET_RETRY_MS[i] / 1000}s`);
        await wait(NET_RETRY_MS[i]);
        if (stopped) throw e;
      }
    }
  }
  // One retry on 429, after the wait Telegram names (when it is short). A chat that became a
  // supergroup is refused with its new id: handed over, and said once more there.
  async function call(method, body) {
    try { return await attempt(method, body); }
    catch (e) {
      if (e.migrateTo != null) {
        const form = body instanceof FormData;
        handOver(TG_PREFIX + (form ? body.get('chat_id') : body.chat_id), TG_PREFIX + e.migrateTo);
        if (form) body.set('chat_id', String(e.migrateTo)); else body = { ...body, chat_id: String(e.migrateTo) };
        return attempt(method, body);
      }
      if (e.status !== 429 || !(e.retryAfter <= RETRY_AFTER_MAX_S) || stopped) throw e;
      await wait(e.retryAfter * 1000);
      return attempt(method, body);
    }
  }
  // body(t) builds the request around the text t: first as HTML, then as written if Telegram cannot parse it.
  async function callHtml(method, text, body) {
    const html = body(stripInvisible(mdToTgHtml(text)));
    if (html instanceof FormData) html.set('parse_mode', 'HTML'); else html.parse_mode = 'HTML';
    try { return await call(method, html); }
    catch (e) {
      if (e.status !== 400 || !/can't parse|is empty/i.test(e.message)) throw e;
      log(`${method}: Telegram could not parse the HTML (${e.message}) — sent once more as plain text`);
      return call(method, body(text));
    }
  }

  const noteSent = (chatId, id) => {
    sent.add(`${chatId}#${id}`);
    if (sent.size > SENT_MAX) sent.delete(sent.values().next().value);
  };
  const wasSentByUs = (chatId, msgId) => msgId != null && sent.has(`${current(chatId)}#${msgId}`);
  // A message of ours is this node's; its being is the one whose stamp it carries.
  const authorOf = (ours, text) => (ours ? { replyToNode: String(nodeName).trim() || null, replyToBeing: stampedBeing(text, personaStamps()) } : { replyToNode: null, replyToBeing: null });
  // The text of every message seen or sent: a reaction names its target's text, an edit its old text.
  const seenText = new Map();
  const topicOfMsg = new Map();   // `tg:<chat>#<id>` → its topic: a reaction names no topic
  // Lines said while no owner was here: his joining later does not make them his to run, so their edits and reactions stay recorded-only too.
  const saidAbsent = new Set();
  const remember = (chatId, id, text) => {
    if (id == null) return;
    seenText.set(`${chatId}#${id}`, String(text ?? ''));
    if (seenText.size > SENT_MAX) seenText.delete(seenText.keys().next().value);
    if (threadOf(chatId) == null) return;
    topicOfMsg.set(`${TG_PREFIX}${apiChatId(chatId)}#${id}`, chatId);
    if (topicOfMsg.size > SENT_MAX) topicOfMsg.delete(topicOfMsg.keys().next().value);
  };
  // A topic message is its topic's. A topic's name rides its creation message, which every message
  // there quotes unless it quotes another; never seen → null (no rename off a guess).
  const chatOf = (chat, m = null) => {
    const thread = m?.is_topic_message && m.message_thread_id != null ? m.message_thread_id : null;
    const chatId = TG_PREFIX + chat.id + (thread != null ? `/${thread}` : '');
    if (thread != null) {
      const named = (m.forum_topic_created ?? m.forum_topic_edited ?? m.reply_to_message?.forum_topic_created)?.name;
      if (named) titles.set(chatId, named);
    } else titles.set(chatId, chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || (chat.username ? `@${chat.username}` : chatId)));
    return { chatId, thread, title: titles.get(chatId) ?? null, chatType: chat.type === 'group' || chat.type === 'supergroup' ? 'group' : 'private' };
  };
  const nameOf = (u, fallback) => [u?.first_name, u?.last_name].filter(Boolean).join(' ') || (u?.username ? `@${u.username}` : fallback);
  const stale = (dateS) => (Number(dateS) || 0) * 1000 < Math.max(startedAt, resumedAt?.() ?? 0) - WAKE_WINDOW_MS;
  const handling = new Set();   // seam (idle): the updates being handled, and the hand-offs to onIncoming they started
  const track = (p) => { handling.add(p); p.then(() => handling.delete(p), () => handling.delete(p)); return p; };
  const hand = (body, from, what) => track(Promise.resolve().then(() => onIncoming?.(body, from)).catch((e) => log(`${what} onIncoming threw — ${e?.message ?? e}`)));

  // A PEER'S POST THAT IS THE OPERATOR'S TURN (peer-relay.mjs): signed with the peer's node, carrying the evidence for the router
  // (mayWake's relay clause). Once per post: the stream's later edits of it prove nothing more. null for every other line.
  const relayDone = new Set();
  const relayOf = (chatId, msgKey, userId, text, quoted, dateS, file = null) => {
    const peer = peerOf(typeof peers === 'function' ? peers() : peers, userId, chatId) ?? friendOf(friendList(), userId, chatId);
    const key = msgKey != null ? `${chatId}#${msgKey}` : peer?.friend ? friendPostKey(chatId, userId, dateS, text, file) : null;   // a post heard through Beeper has no Telegram id
    if (!peer || key == null || relayDone.has(key)) return null;
    const rel = relayEvidence(peer, text, quoted ? { fromId: String(quoted.from?.id ?? ''), text: String(quoted.text ?? quoted.caption ?? '') } : null);
    if (!rel) return null;
    if (rel.kind === 'friend' && !mentionStatus(String(text).trimStart().replace(BEING_STAMP, ''), wakeWords, { addressWithoutAt }).atEAnywhere) return rel;   // names nobody yet: a later edit may
    relayDone.add(key);
    if (relayDone.size > SENT_MAX) relayDone.delete(relayDone.values().next().value);
    return rel;
  };

  // A FRIEND'S POST HAS TWO COPIES when its entry names beeper_chat: the Bot API's (when the bot is let hear it) and the Beeper account's
  // (beeper.mjs hands it over). The first to arrive owns the post (friendPostKey); the other is dropped, so it is recorded and wakes once.
  const friendList = () => (typeof friends === 'function' ? friends() : friends);
  const postOwner = new Map();
  const claim = (by, chatId, userId, dateS, text, file = null) => {
    if (!friendOf(friendList(), userId, chatId)?.beeper_chat) return true;
    const k = friendPostKey(chatId, userId, dateS, text, file);
    const own = postOwner.get(k);
    if (own && own !== by) return false;
    postOwner.set(k, by);
    if (postOwner.size > SENT_MAX) postOwner.delete(postOwner.keys().next().value);
    return true;
  };
  // The settled post of a friend's bot, heard by the Beeper account in the group the entry's beeper_chat names (beeper.mjs, where it
  // drops this node's bot's own groups): handed on as that bot's own message, without a Telegram message id (nothing quotes or reacts to it).
  const viaBeeper = new Set();
  // `files`: the post's attachments as lazy descriptors { type, fileName, mimeType, fileSize, isVoiceNote, fetch }: each is handled as a
  // file of that bot's own (the caption on the first), and fetch() runs only when handle() decides to download it.
  const fileOf = (x) => ({ file_name: x.fileName, file_size: x.fileSize, mime_type: x.mimeType, fetch: x.fetch });
  const attachmentOf = (x) => x.type === 'VOICE' || x.isVoiceNote ? { voice: fileOf(x) } : x.type === 'AUDIO' ? { audio: fileOf(x) } : x.type === 'VIDEO' ? { video: fileOf(x) } : { document: fileOf(x) };
  function hearFriend({ botId, chat, id, name, title, dateS, text, files }) {
    const e = friendList()?.find?.((x) => x && String(x.bot) === String(botId) && x.beeper_chat && shortChatId(x.beeper_chat) === shortChatId(chat));
    const f = e && friendOf([e], botId, e.chat);
    const done = `${chat}#${id}`;
    const parts = files?.length ? files : [null];
    if (!f || (!text && !files?.length) || (text && isLiveStreamFrame(text)) || viaBeeper.has(done)) return false;
    const heard = parts.filter((x) => claim('beeper', f.chat, String(botId), dateS, text, x && { name: x.fileName, size: x.fileSize }));
    if (!heard.length) return false;
    viaBeeper.add(done);
    if (viaBeeper.size > SENT_MAX) viaBeeper.delete(viaBeeper.values().next().value);
    heard.forEach((x, i) => track(handle({ message: { via: 'beeper', date: dateS, ...(x ? { caption: i ? '' : text, ...attachmentOf(x) } : { text }), from: { id: Number(botId), is_bot: true, first_name: name }, chat: { id: apiChatId(f.chat), type: 'supergroup', title } } })
      .catch((e) => log(`a friend's post heard through Beeper could not be handled — ${e?.message ?? e}`))));
    return true;
  }

  // IS AN OWNER HERE? (require_owner_present) A private chat: its other person is an owner. A group, topics included: an owner
  // is a member, asked of the Bot API per owner and kept per group (a line an owner wrote there is proof by itself; a
  // service message of a join or a leave settles or voids it). A failed check keeps the last answer; with none, absent, said once.
  const memberOf = new Map();      // group api id → { present, until }
  const checking = new Map();      // group api id → the check in flight
  const unknownLogged = new Set();
  async function checkGroup(key, owners) {
    let err = null;
    for (const id of owners.filter((o) => /^\d+$/.test(o))) {
      try { if (isMember(await call('getChatMember', { chat_id: key, user_id: id }))) return { present: true, until: now() + PRESENT_TTL_MS }; }
      catch (e) { err = e; }
    }
    const last = memberOf.get(key);
    if (!err) return { present: false, until: now() + ABSENT_TTL_MS };
    if (!last && !unknownLogged.has(key)) { unknownLogged.add(key); log(`${key}: could not tell whether an owner is a member (${scrub(err.message)}) — treated as absent until it can`); }
    return { present: last?.present ?? false, until: now() + PRESENCE_RETRY_MS };
  }
  async function ownerHere(chat, from) {
    const owners = presence?.();
    if (!owners) return true;
    const ids = owners.map(String);
    if (chat.type === 'private') return ids.includes(String(chat.id));
    const key = String(chat.id);
    if (from?.id != null && ids.includes(String(from.id))) { memberOf.set(key, { present: true, until: now() + PRESENT_TTL_MS }); return true; }
    const known = memberOf.get(key);
    if (known && now() < known.until) return known.present;
    if (!checking.has(key)) checking.set(key, checkGroup(key, ids).then((r) => { memberOf.set(key, r); return r; }).finally(() => checking.delete(key)));
    return (await checking.get(key)).present;
  }
  // A join or a leave: an owner joining is the answer; anyone else changes only what a leave may have emptied, or the bot's own join.
  function membershipChanged(m) {
    const owners = presence?.();
    if (!owners || m.chat?.type === 'private') return;
    const ids = owners.map(String), key = String(m.chat.id);
    const joined = (m.new_chat_members ?? []).map((u) => String(u.id));
    if (joined.some((id) => ids.includes(id))) memberOf.set(key, { present: true, until: now() + PRESENT_TTL_MS });
    else if (m.left_chat_member || joined.includes(String(me?.id))) memberOf.delete(key);
  }

  // OUR OWN POST, AS BEEPER'S ECHO WOULD BRING IT BACK (the Bot API never does): a being's settled line
  // that names a handle (read past its stamp, as the router reads it), signed with this node and that
  // being. The spine decides the rest — only a being it addresses wakes, never its author or a being on
  // by mode, and the wake counts toward the loop guard. `recorded`: the being's reply line is already
  // the record. A line naming nobody (a status, a ✓) and a line no being stamped are never handed.
  // What a being sees for a message: its display id (minted from `tsMs` when given), else the platform id.
  const shownId = (chatId, id, tsMs = null) => (id == null ? id : tsMs != null ? msgIds?.assign(chatId, id, tsMs) : msgIds?.displayOf(chatId, id)) ?? id;
  async function echo(chatId, msgKey, text) {
    const fromBeing = stampedBeing(text, personaStamps());
    if (!fromBeing || msgKey == null) return;
    const words = (await wakeWordsIn('telegram', chatId))?.wakeWords ?? wakeWords;
    const st = mentionStatus(String(text).trimStart().replace(BEING_STAMP, ''), words, { addressWithoutAt });
    if (!st.atEAnywhere) return;
    log(`echo [${titles.get(chatId) ?? chatId}] ${fromBeing}: ${JSON.stringify(String(text).slice(0, 60))}`);
    hand(text, {
      chatId, chatName: titles.get(chatId) ?? null, chatType: apiChatId(chatId).startsWith('-') ? 'group' : 'private', network: 'telegram',
      userId: String(me?.id ?? ''), username: me?.username, firstName: me?.first_name, senderName: nameOf(me, String(nodeName)),
      isSender: true, authorized: true,   // the bot is this node's own account, as Beeper's echo arrives on it
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      isReaction: false, isTranscriptFromVoice: false,
      msgKey, msgTs: now(),
      fromNode: String(nodeName).trim(), fromBeing, recorded: true,
    }, 'echo');
  }

  // A HUMAN REACTION is input, as on Beeper (dispatch-line reactionAction; the chat's mode decides).
  // Telegram never reports the bot's own reactions, and in groups reports them only to an admin bot.
  async function reacted(r) {
    if (!r?.chat || r.chat.type === 'channel') return;
    const msgKey = String(r.message_id);
    const { chatId: mainId, chatType } = chatOf(r.chat);
    const chatId = topicOfMsg.get(`${mainId}#${msgKey}`) ?? mainId;
    const title = titles.get(chatId) ?? null;
    const before = new Set((r.old_reaction ?? []).filter((x) => x.type === 'emoji').map((x) => x.emoji));
    const fresh = (r.new_reaction ?? []).filter((x) => x.type === 'emoji' && !before.has(x.emoji)).map((x) => x.emoji);
    if (!fresh.length) return;
    const userId = String(r.user?.id ?? r.actor_chat?.id ?? '');
    const absent = !(await ownerHere(r.chat, r.user)) || saidAbsent.has(`${chatId}#${msgKey}`);
    const name = nameOf(r.user, r.actor_chat?.title ?? userId);
    if (stale(r.date)) { log(`reaction by ${name} → #${msgKey} [${title}] is from before the wake window — not replayed`); return; }
    const target = seenText.get(`${chatId}#${msgKey}`) ?? '';
    const ours = wasSentByUs(chatId, msgKey);
    const { replyToNode, replyToBeing } = authorOf(ours, target);
    for (const emoji of fresh) {
      log(`reaction ${emoji} by ${name} → #${msgKey} [${title}]`);
      hand(reactionAction({ emoji, targetId: shownId(chatId, msgKey), snippet: stripNodeSignature(target) }), {
        chatId, chatName: title, chatType, network: 'telegram',
        userId, username: r.user?.username, firstName: name, senderName: name,
        isSender: false, authorized: !!userId && !!isAllowedUser(userId, 'telegram'),
        atEStart: false, atEAnywhere: false, replyToBot: ours, replyToBeing, replyToNode,
        isReaction: true, isTranscriptFromVoice: false,
        msgKey, ...(absent ? { absent } : {}),
      }, 'reaction');
    }
  }

  // AN EDIT is an append-only stage direction, as on Beeper (dispatch-line editAction). A message
  // never seen before (sent before this start) has no old text: recorded, not surfaced.
  async function edited(m) {
    if (!m?.chat || m.chat.type === 'channel') return;
    const { chatId, title, chatType } = chatOf(m.chat, m);
    const msgKey = String(m.message_id);
    const cur = String(m.text ?? m.caption ?? '');
    if (!claim('bot', chatId, String(m.from?.id ?? ''), m.date, cur)) return;
    const prev = seenText.get(`${chatId}#${msgKey}`);
    remember(chatId, msgKey, cur);
    if (prev == null || !cur || prev === cur) return;
    if (stale(m.edit_date ?? m.date)) return;
    const absent = !(await ownerHere(m.chat, m.from)) || saidAbsent.has(`${chatId}#${msgKey}`);
    if (onMessageEdit && !absent) {
      try { if (await onMessageEdit(chatId, msgKey, cur, prev)) return; }
      catch (e) { log(`onMessageEdit threw — ${e?.message ?? e}`); }
    }
    const body = editAction({ targetId: msgIds?.assign(chatId, msgKey, (Number(m.date) || 0) * 1000 || now()) ?? msgKey, oldText: prev, newText: cur });
    if (isLiveStreamFrame(body)) return;
    const userId = String(m.from?.id ?? '');
    const editor = nameOf(m.from, userId) || 'someone';
    const rel = relayOf(chatId, msgKey, userId, cur, m.reply_to_message, m.date);
    log(`edit #${msgKey} by ${editor} [${title}]: ${JSON.stringify(prev.slice(0, 40))} → ${JSON.stringify(cur.slice(0, 40))}`);
    hand(body, {
      chatId, chatName: title, chatType, network: 'telegram',
      userId, username: editor, firstName: editor, senderName: editor,
      isSender: false, authorized: !!userId && !!isAllowedUser(userId, 'telegram'),
      atEStart: false, atEAnywhere: false, replyToBot: false,
      isReaction: false, isStageDirection: true, isTranscriptFromVoice: false,
      msgKey, ...(absent ? { absent } : {}),
      ...(rel ? { fromNode: rel.node, relay: rel } : {}),
    }, 'edit');
  }

  // getFile, then the file URL (it carries the token: never logged): its response, ok.
  async function fileResponse(fileId) {
    const f = await call('getFile', { file_id: fileId });
    if (!f?.file_path) throw new Error('getFile returned no file_path');
    const res = await fetchFn(`${API_BASE}/file/bot${token}/${f.file_path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { res, path: f.file_path };
  }
  // The app's pictures (app-pics.mjs). A chat's photo, small (160 px): { group, key?, fileId? }; null: not answered.
  async function chatPhoto(chatId) {
    try {
      const c = await call('getChat', { chat_id: apiChatId(current(chatId)) });
      return { group: c?.type !== 'private', ...(c?.photo ? { key: c.photo.small_file_unique_id, fileId: c.photo.small_file_id } : {}) };
    } catch (e) { log(`chat photo not asked — ${scrub(e?.message ?? e)}`); return null; }
  }
  // A person's photo, its smallest size: { key?, fileId? }; null: not answered.
  async function userPhoto(userId) {
    try {
      const p = (await call('getUserProfilePhotos', { user_id: Number(userId), limit: 1 }))?.photos?.[0]?.[0];
      return p ? { key: p.file_unique_id, fileId: p.file_id } : {};
    } catch (e) { log(`user photo not asked — ${scrub(e?.message ?? e)}`); return null; }
  }
  async function fileBytes(fileId, max) {
    try {
      const bytes = Buffer.from(await (await fileResponse(fileId)).res.arrayBuffer());
      return bytes.length <= max ? bytes : null;
    } catch (e) { log(`file not read — ${scrub(e?.message ?? e)}`); return null; }
  }

  // getFile, then the file URL (it carries the token: never logged). { path } or null, said why.
  async function download(md, title) {
    const size = Number(md.file?.file_size) || 0;
    if (size > DOWNLOAD_MAX) { log(`[${title}] ${md.kind} of ${Math.round(size / 1048576)} MB not downloaded — over the Bot API's 20 MB`); return null; }
    try {
      if (md.file.fetch) return await md.file.fetch() ?? Promise.reject(new Error('no local file'));   // a friend's file heard through Beeper: its local copy
      const { res, path } = await fileResponse(md.file.file_id);
      await mkdir(mediaDir, { recursive: true });
      const dest = join(mediaDir, `${now()}-${String(md.file.file_unique_id ?? md.file.file_id).replace(/[^\w-]/g, '')}-${basename(md.fileName || path).replace(/[^\w.-]+/g, '_')}`);
      await writeFile(dest, Buffer.from(await res.arrayBuffer()));
      return dest;
    } catch (e) { log(`[${title}] ${md.kind} download failed — ${scrub(e?.message ?? e)}`); return null; }
  }

  // --- inbound ---
  // As beeper.mjs dispatchMessage: a plain text goes straight through; media is downloaded, a voice
  // note is the shared intake's (two lines), the rest saved through onMedia and announced.
  async function handle(update, { viaApp = false } = {}) {
    const m = update?.message;
    if (!m) return;
    const chat = m.chat ?? {};
    if (chat.type === 'channel') return;
    const { chatId, thread, title, chatType } = chatOf(chat, m);
    const group = chatType === 'group';
    const md = pickMedia(m);
    let text = String(m.text ?? m.caption ?? '');
    const fileKey = md && { name: md.fileName, size: md.file?.file_size };
    if (!claim(m.via ?? 'bot', chatId, String(m.from?.id ?? ''), m.date, text, fileKey)) return;
    remember(chatId, m.message_id, text);
    // A group turned supergroup (Topics on) says so on both sides, before any later update.
    const moved = m.migrate_to_chat_id != null ? [chat.id, m.migrate_to_chat_id] : m.migrate_from_chat_id != null ? [m.migrate_from_chat_id, chat.id] : null;
    if (moved) { handOver(...moved.map((id) => TG_PREFIX + id)); return; }
    membershipChanged(m);   // a join or leave service message has no text: settled before the drop below
    if (!text.trim() && !md) return;
    const absent = !(await ownerHere(chat, m.from));   // no owner here: the line is recorded and nothing else happens
    if (absent && m.message_id != null) { saidAbsent.add(`${chatId}#${m.message_id}`); if (saidAbsent.size > SENT_MAX) saidAbsent.delete(saidAbsent.values().next().value); }
    if (group && me && me.can_read_all_group_messages === false && !privacyNoted) {
      privacyNoted = true;
      log(`first group message (${title}): @${me.username} has privacy mode ON, so in groups it receives only /commands, replies to it and @${me.username} mentions`);
    }
    // A group command addressed to this bot (/status@bot) is the command itself.
    if (me?.username) text = text.replace(new RegExp(`^(/\\S+?)@${escapeRe(me.username)}\\b`, 'i'), '$1');
    const userId = String(m.from?.id ?? '');
    const senderName = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || (m.from?.username ? `@${m.from.username}` : userId);
    const tsMs = (Number(m.date) || 0) * 1000 || now();
    const msgKey = m.message_id != null ? String(m.message_id) : null;
    const displayId = shownId(chatId, msgKey, tsMs);
    const authorized = !!userId && !!isAllowedUser(userId, 'telegram');
    // In a topic, quoting the topic's creation message is quoting nothing.
    const quoted = m.reply_to_message && !(thread != null && m.reply_to_message.message_id === thread) ? m.reply_to_message : null;
    const replyToId = quoted?.message_id != null ? String(quoted.message_id) : null;
    const quotedText = String(quoted?.text ?? quoted?.caption ?? '');
    const replyToBot = !!quoted && ((me?.id != null && quoted.from?.id === me.id) || wasSentByUs(chatId, replyToId));
    const { replyToNode, replyToBeing } = authorOf(replyToBot, quotedText);
    const backlog = tsMs < Math.max(startedAt, resumedAt?.() ?? 0) - WAKE_WINDOW_MS;

    // MEDIA: a voice/audio note is always fetched (it is transcribed); the rest per whatsapp.media.download.
    const policy = media.download ?? 'all';
    const caption = text.trim() ? text : null;
    // The operator's app post (peers entry, head "🤖 <name>"): a voice note's head is read now, before the transcript replaces the text.
    const opPeer = peerOf(typeof peers === 'function' ? peers() : peers, userId, chatId);
    const voiceAsOp = !!md?.voice && !!opPeer && operatorHeadOf(opPeer, caption) != null;
    let path = null, isVoice = false, pending = null, listening = false;
    if (md && (md.voice ? !absent : shouldDownload(policy, md.kind))) path = await download(md, title);
    const meta = md && shouldDownload(policy, md.kind) && typeof onMedia === 'function'
      ? { chatID: chatId, chatName: title, chatType, network: 'telegram', msgId: msgKey, senderName, isSender: false, ts: tsMs, kind: md.kind, mime: md.mime, fileName: md.fileName, isVoiceNote: !!md.isVoiceNote, backlog }
      : null;
    if (md?.voice) {
      isVoice = !absent;
      if (path) {
        const svc = await resolveTranscriptionService(chatId);
        ({ text, pending, listening } = await startVoiceNote({
          path, chatId, title, msgId: msgKey, tsMs, durationSec: md.duration, author: senderName,
          operatorSent: () => authorized, backlog,
          svc, echoPlan, echoMaxAgeMs, echoTimeoutMs, postsBackDelayMs, audioCfg, transcribe, outboundFor, scheduler,
          reply: (t) => echoGate(() => send(wrapEcho(echoTag, t), { chatId, replyToMessageID: msgKey })),
          serial: transcribing,
          onLog: log,
        }));
      } else text = VOICE_NOTE_PLACEHOLDER;
      const said = voiceAsOp ? operatorHeadOf(opPeer, caption) : caption;
      if (said) text = `${text}\n${said}`;
    }
    // Saved through the host's onMedia and announced (a transcribed voice note's own line already says it).
    const withMedia = async (body, voiceCaption) => {
      if (!meta || !path) return body;
      let saved = [];
      try { saved = [savedEntry(await onMedia({ ...meta, localPath: path, caption: isVoice ? voiceCaption : caption }), { kind: md.kind, localPath: path, fileName: md.fileName, inText: isVoice && !backlog })]; }
      catch (e) { log(`onMedia threw — ${e?.message ?? e}`); }
      return withMediaLines(body, saved);
    };
    const done = () => { if (path && !md.file.fetch) unlink(path).catch(() => {}); };
    if (!pending && md) { text = await withMedia(text, null); done(); }
    if (!text) return;

    const st = mentionStatus(text, wakeWords, { addressWithoutAt, voiceWake: isVoice ? voiceWakeWords : undefined });
    // BARE NAME REPLY (contract 8.4) — the shared readback; Telegram inlines the quoted text.
    if (replyToId && !absent) {
      const r = await readBack({
        text, replyToId, replyToDisplayId: shownId(chatId, replyToId), ownerSent: () => authorized, replyWake, readTranscript, chatId, title, network: 'telegram', msgId: msgKey,
        quoted: () => quotedText || null,
        send: (c, t, o) => send(t, { chatId: c, ...o }), sendMedia, editMessage, synthesize, voice,
        onLog: log,
      });
      if (r.done) return;
      text = r.text;
    }
    const from = {
      chatId, chatName: title, chatType, network: 'telegram',
      userId, username: m.from?.username, firstName: m.from?.first_name, senderName,
      isSender: false,
      authorized,
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      backlog, replyToBot, replyToId, replyToBeing, replyToNode,
      isReaction: false,
      ...(viaApp ? { viaApp: true } : {}),
      isTranscriptFromVoice: isVoice && !pending,
      // what a restart resumes a pending note from (spine/background.mjs)
      ...(pending ? { voiceLine: 'arrival', voicePath: path, voiceMedia: meta ? { ...meta, localPath: path } : null, voiceListening: listening } : {}),
      msgKey, displayId, replyToDisplayId: replyToId ? shownId(chatId, replyToId) : null,
      msgTs: tsMs,
      ...(absent ? { absent } : {}),
    };
    const rel = relayOf(chatId, msgKey, userId, voiceAsOp ? `🤖 ${opPeer.operator_name}: ${text}` : text, quoted, m.date, fileKey);
    if (rel) Object.assign(from, { fromNode: rel.node, relay: rel });
    // His own turn, as his own line from the app: his name, the mark, his words (a voice note's are the transcript's, which follows).
    if (rel?.kind === 'operator') { from.senderName = opPeer.operator_name; from.viaApp = true; if (!voiceAsOp) text = rel.words; }
    log(`incoming [${title}] ${senderName}: ${JSON.stringify(text.slice(0, 60))} (atE=${st.atEAnywhere}${replyToBot ? ' replyToBot' : ''}${replyToId ? ` ↩${replyToId}` : ''}${backlog ? ' backlog' : ''}${isVoice ? ' voice' : ''}${absent ? ' no owner here' : ''})`);
    // Not awaited: the spine owns per-chat ordering (enqueue), as with Beeper.
    const deliver = (body, f) => {
      try { track(Promise.resolve(onIncoming?.(body, f)).catch((e) => log(`onIncoming threw — ${e?.message ?? e}`))); }
      catch (e) { log(`onIncoming threw — ${e?.message ?? e}`); }
    };
    deliver(text, from);
    if (!pending) return;
    // …and the voice note's second line: its transcription (or why there is none).
    try {
      const { body, caption: heardCaption } = await pending;
      const heard = await withMedia(body, heardCaption);
      const vst = mentionStatus(heard, wakeWords, { addressWithoutAt, voiceWake: voiceWakeWords });
      log(`incoming [${title}] ${senderName}: ${JSON.stringify(heard.slice(0, 60))} (atE=${vst.atEAnywhere} voice ↩#${msgKey ?? '?'})`);
      deliver(heard, { ...from, isTranscriptFromVoice: true, voiceLine: 'outcome', atEStart: vst.atEStart, atEAnywhere: vst.atEAnywhere });
    } finally { done(); }
  }

  async function poll() {
    let retryMs = RETRY_MIN_MS, conflictMs = CONFLICT_MIN_MS;
    while (!stopped) {
      try {
        const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(POLL_ABORT_MS)]);
        const updates = await api('getUpdates', { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message', 'edited_message', 'message_reaction'] }, { signal });
        if (!alive) log('polling');
        alive = true; retryMs = RETRY_MIN_MS; conflictMs = CONFLICT_MIN_MS;
        for (const u of updates ?? []) {
          offset = Math.max(offset, Number(u.update_id) + 1);
          const done = u.message ? handle(u) : u.edited_message ? edited(u.edited_message) : Promise.resolve(reacted(u.message_reaction));
          track(done.catch((e) => log(`an update could not be handled — ${e?.message ?? e}`)));
        }
      } catch (e) {
        if (stopped) return;
        alive = false;
        if (e.status === 409) {
          log(`409 Conflict (${e.message}) — only one poller per bot token; backing off ${Math.round(conflictMs / 1000)}s, not fighting it`);
          await wait(conflictMs);
          conflictMs = Math.min(conflictMs * 2, CONFLICT_MAX_MS);
        } else if (e.status === 401 || e.status === 404) {
          log(`the Bot API rejected the token (${e.status}) — this limb is deaf until the token file is fixed and the spine restarts`);
          return;
        } else {
          log(`poll failed — ${e.message}; retrying in ${Math.round(retryMs / 1000)}s`);
          await wait(retryMs);
          retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
        }
      }
    }
  }

  let pollEnded = Promise.resolve();   // seam: settles when the poll loop has exited (after stop())
  // getMe first: it proves the token and names the bot. Never the token itself in a line.
  const startupReady = (async () => {
    if (!token) { log(`'${connection}': no token — limb inert`); return; }
    let retryMs = RETRY_MIN_MS;
    while (!stopped && !me) {
      try { me = await api('getMe'); }
      catch (e) {
        if (stopped) return;
        if (e.status === 401 || e.status === 404) { log(`'${connection}': the Bot API rejected the token (${secretTag(token)}) — limb inert until it is replaced (setup/telegram-token.mjs) and the spine restarts`); return; }
        log(`'${connection}': getMe failed — ${e.message}; retrying in ${Math.round(retryMs / 1000)}s`);
        await wait(retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }
    }
    if (stopped) return;
    log(`'${connection}' is @${me.username} (id ${me.id})`);
    if (me.can_read_all_group_messages === false) {
      log(`@${me.username} has privacy mode ON: in groups it hears only /commands, replies to it and @${me.username} mentions. To hear every message: @BotFather → /setprivacy → Disable (then re-add the bot to each group), or make it a group admin.`);
    }
    pollEnded = poll();
  })();

  // --- outbound ---
  async function send(text, { chatId, replyToMessageID = null } = {}) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null) { log(`send refused — ${chatId} is not a telegram chat`); return null; }
    text = stripInvisible(text);
    if (!text.trim()) return null;
    let first = null, firstMsg = null;
    try {
      for (const [i, part] of chunks(text).entries()) {
        const to = i === 0 ? replyToMessageID : first;   // a continuation answers its own head: it is never a post that starts like one (peer-relay.mjs)
        const reply = to != null ? { reply_parameters: { message_id: Number(to), allow_sending_without_reply: true } } : {};
        const m = await callHtml('sendMessage', part, (t) => ({ chat_id: chat, ...inThread(chatId), text: t, ...reply }));
        noteSent(chatId, m.message_id);
        remember(chatId, m.message_id, part);
        first ??= String(m.message_id);
        firstMsg ??= m;
      }
      failures.delete(chatId);
      return { messageId: first, confirmedId: first, message: firstMsg };
    } catch (e) {
      failures.set(chatId, e.message);
      log(`send to ${chatId} failed — ${e.message}`);
      return first ? { messageId: first, confirmedId: first, message: firstMsg } : null;
    }
  }

  async function editMessage(chatId, msgId, text) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null || msgId == null) return false;
    const head = chunks(stripInvisible(text))[0];
    try { await callHtml('editMessageText', head, (t) => ({ chat_id: chat, message_id: Number(msgId), text: t })); remember(chatId, msgId, head); return true; }
    catch (e) {
      if (/not modified/i.test(e.message)) return true;
      log(`edit #${msgId} in ${chatId} failed — ${e.message}`);
      return false;
    }
  }

  // A bot holds at most one reaction per message: setting replaces it, [] takes it off.
  // Bots may only use Telegram's fixed reaction set (and a group's allowed list): a refused emoji
  // is logged once, then skipped in that chat. Never text instead.
  async function setReaction(chatId, msgId, reaction) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null || msgId == null) return false;
    const emoji = reaction[0]?.emoji;
    if (emoji && refused.has(`${chatId}|${emoji}`)) return false;
    try { return !!(await call('setMessageReaction', { chat_id: chat, message_id: Number(msgId), reaction })); }
    catch (e) {
      if (emoji && /REACTION_INVALID/i.test(e.message)) {
        refused.add(`${chatId}|${emoji}`);
        if (!refusedLogged.has(emoji)) { refusedLogged.add(emoji); log(`Telegram refuses ${emoji} as a bot reaction (${e.message}) — not placed, skipped from now on`); }
        return false;
      }
      log(`reaction on #${msgId} in ${chatId} failed — ${e.message}`);
      return false;
    }
  }

  // A side room is a topic of the chat it is made from: { success, chatID, link }, or { success: false, reason }.
  async function createGroup({ title } = {}, { chatId } = {}) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null) return null;
    try {
      const t = await call('createForumTopic', { chat_id: chat, name: String(title ?? '').slice(0, 128) });
      const id = `${TG_PREFIX}${chat}/${t.message_thread_id}`;
      titles.set(id, t.name);
      log(`topic "${t.name}" made in ${chatId}: ${id}`);
      return { success: true, chatID: id, link: topicLink(chat, t.message_thread_id) };
    } catch (e) {
      log(`createForumTopic in ${chatId} failed — ${e.message}`);
      return { success: false, reason: e.status === 400 || e.status === 403 ? TOPICS_NEEDED : `Telegram did not make the topic (${e.message})` };
    }
  }

  // /end closes a topic; a whole chat is never closed.
  async function archiveChat(chatId) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null || threadOf(chatId) == null) return false;
    try { return !!(await call('closeForumTopic', { chat_id: chat, ...inThread(chatId) })); }
    catch (e) { log(`closeForumTopic ${chatId} failed — ${e.message}`); return false; }
  }

  // /group (2026-10-26): ONE of photo (a file path, uploaded like sendMedia), title, description.
  // A topic's are its group's: apiChatId drops the thread. { ok: true } or { ok: false, reason }.
  async function setChatInfo(chatId, { photo = null, title = null, description = null } = {}) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null) return { ok: false, reason: `${chatId} is not a telegram chat` };
    const what = photo != null ? 'photo' : title != null ? 'title' : 'description';
    try {
      if (photo != null) {
        const { mime } = mediaMethod(photo);
        const f = new FormData();
        f.append('chat_id', chat);
        f.append('photo', new Blob([await readFile(photo)], mime ? { type: mime } : {}), basename(String(photo)));
        await call('setChatPhoto', f);
      } else if (title != null) await call('setChatTitle', { chat_id: chat, title: String(title) });
      else await call('setChatDescription', { chat_id: chat, description: String(description ?? '') });
      log(`${what} set in ${chatId}`);
      return { ok: true };
    } catch (e) {
      log(`setting the ${what} of ${chatId} failed — ${e.message}`);
      return { ok: false, reason: e.message };
    }
  }

  // .ogg/.opus is a voice note; Telegram's audio player takes only mp3/m4a, so any other audio is a document.
  function mediaMethod(filePath, document = false) {
    const ext = extname(String(filePath)).slice(1).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? null;
    let kind = mediaKind(mime, ext);
    if (kind === 'audio') kind = ['ogg', 'opus'].includes(ext) ? 'voice' : ['mp3', 'm4a'].includes(ext) ? 'audio' : 'document';
    return { mime, ...MEDIA_SEND[document ? 'document' : kind] };
  }

  // A caption over Telegram's limit goes out as a text reply to the media instead.
  async function sendMedia(chatId, filePath, { caption = null, replyTo = null, document = false } = {}) {
    chatId = current(chatId);
    const chat = apiChatId(chatId);
    if (chat == null || !filePath) { log(`media refused — ${chatId} is not a telegram chat or there is no file`); return false; }
    const { method, field, mime } = mediaMethod(filePath, document);
    if (caption != null) caption = stripInvisible(caption);
    const long = !!caption && [...caption].length > CAPTION_MAX;
    try {
      const file = new Blob([await readFile(filePath)], mime ? { type: mime } : {});
      const form = (cap) => {
        const f = new FormData();
        f.append('chat_id', chat);
        if (threadOf(chatId) != null) f.append('message_thread_id', String(threadOf(chatId)));
        if (cap) f.append('caption', cap);
        if (replyTo != null) f.append('reply_parameters', JSON.stringify({ message_id: Number(replyTo), allow_sending_without_reply: true }));
        f.append(field, file, basename(String(filePath)));
        return f;
      };
      const m = caption && !long ? await callHtml(method, caption, form) : await call(method, form(null));
      const id = String(m.message_id);
      noteSent(chatId, id);
      failures.delete(chatId);
      log(`media sent to ${chatId}: ${basename(String(filePath))} (${method})`);
      if (long) await send(caption, { chatId, replyToMessageID: id });
      return { ok: true, chatId, messageId: id, confirmedId: id, message: m };
    } catch (e) {
      failures.set(chatId, e.message);
      log(`media to ${chatId} failed (${method}) — ${scrub(e.message)}`);
      return false;
    }
  }

  // A line the operator wrote in the app (a door), posted by the bot as "🤖 <name>: <text>" (the head a peer node reads, peer-relay.mjs; Telegram shows the bot as sender), then
  // taken through handle() as his own message, as if he had typed it there: a bot is never sent its own posts. The text is his
  // alone (no prefix); the message is the posted one (real id, reply, file). Not awaited: a voice note's transcription follows.
  async function postAsOperator(chatId, { text = '', file = null, document = false, replyTo = null, name, userId }) {
    chatId = current(chatId);
    const said = text.trim() ? `🤖 ${name}: ${text}` : `🤖 ${name}`;
    const r = file ? await sendMedia(chatId, file, { caption: said, replyTo, document }) : await send(said, { chatId, replyToMessageID: replyTo });
    if (!r?.message) return null;
    sent.delete(`${chatId}#${r.messageId}`);   // not this node's output: his line, which the spine must not take for an echo
    const { text: _t, caption: _c, ...rest } = r.message;
    const own = { ...rest, from: { id: userId, first_name: name }, ...(r.message.text !== undefined ? { text } : text.trim() ? { caption: text } : {}) };
    track(handle({ message: own }, { viaApp: true }).catch((e) => log(`operator's line threw — ${e?.message ?? e}`)));
    return { messageId: r.messageId, confirmedId: r.confirmedId, displayId: shownId(chatId, r.messageId, (Number(r.message.date) || 0) * 1000 || now()) };   // the id its record will carry
  }

  // Placeholder now, in-place edits (at most one a second), the final text in the same message.
  function startStreamMessage(initialText, { chatId, replyToMessageID = null, existingMsgId = null } = {}) {
    chatId = current(chatId);
    let realId = existingMsgId ?? null, finished = false, latest = initialText;
    let lastEditAt = 0, timer = null, pending = null, chain = Promise.resolve();
    const handle = { delivered: false, lastError: null, get confirmedId() { return realId; } };
    const serial = (fn) => (chain = chain.then(fn, fn));
    const ready = existingMsgId ? Promise.resolve() : (async () => {
      const r = await send(initialText, { chatId, replyToMessageID });
      if (r) realId = r.messageId;
      else handle.lastError = failures.get(chatId) ?? 'placeholder send failed';
    })();
    // A frame overtaken while an edit was retrying is skipped: only the newest goes out (the final always is).
    let edits = 0;
    const applyEdit = (t) => { const n = ++edits; return serial(async () => { await ready; if (n !== edits) return true; return realId ? editMessage(chatId, realId, t) : false; }); };
    handle.update = (t) => {
      if (finished || !t) return;
      latest = t; pending = t;
      const n = now();
      if (n - lastEditAt >= EDIT_MIN_MS) { lastEditAt = n; pending = null; applyEdit(t); }
      else if (!timer) {
        timer = setTimeoutFn(() => {
          timer = null; lastEditAt = now();
          if (pending != null) { const p = pending; pending = null; applyEdit(p); }
        }, EDIT_MIN_MS - (n - lastEditAt));
      }
    };
    handle.finish = async (t) => {
      if (finished) return;
      finished = true;
      if (timer) { clearTimeoutFn(timer); timer = null; }
      if (t) latest = t;
      await ready;
      if (!realId) return;
      const [head, ...rest] = chunks(latest);
      if (await applyEdit(head)) {
        handle.delivered = true;
        for (const part of rest) await send(part, { chatId, replyToMessageID: realId });
        echo(chatId, realId, latest).catch((e) => log(`echo threw — ${e?.message ?? e}`));
        return;
      }
      handle.lastError = handle.lastError || 'final edit failed';
      await applyEdit(`⚠️ could not deliver this reply — ${handle.lastError}`);
    };
    handle.fail = (e) => { finished = true; handle.lastError = e?.message ?? String(e); log(`stream fail — ${handle.lastError}`); };
    return handle;
  }

  return {
    startupReady,
    pollEnded: () => pollEnded,
    idle: async () => { while (handling.size) await Promise.allSettled([...handling]); },   // seam: resolves once every update taken from the poll has been handled and handed on
    visibleOnly: true,   // read by the port (beeper-port.mjs): its wrap adds no invisible frame here
    send,
    async sendAndGetId(text, { chatId } = {}) { return (await send(text, { chatId }))?.messageId ?? null; },
    editMessage,
    // Telegram's set spells emoji without the U+FE0F presentation selector (❤, not ❤️).
    sendReaction: (chatId, msgId, emoji) => setReaction(chatId, msgId, [{ type: 'emoji', emoji: String(emoji ?? '').replace(/\uFE0F/g, '') }]),
    removeReaction: (chatId, msgId) => setReaction(chatId, msgId, []),
    sendMedia,
    postAsOperator,
    startStreamMessage,
    createGroup,
    archiveChat,
    setChatInfo,
    wasSentByUs,
    sendFailure: (chatId) => failures.get(current(chatId)) ?? null,
    getChatName: (chatId) => titles.get(chatId) ?? null,
    // A config-named channel (admin_channel, log_to_group) given as a tg: id is that chat, a topic included (boot
    // resolveConfiguredChat; nu's admin channel is a topic, 2026-11-02). A bot cannot list its chats: a name is none.
    resolveChatId: (id) => (isTelegramChatId(id) ? current(String(id)) : null),
    isAlive: () => alive,
    hearFriend,
    chatPhoto,
    userPhoto,
    fileBytes,
    botIdentity: () => (me ? { id: me.id, username: me.username, ...(me.first_name ? { name: [me.first_name, me.last_name].filter(Boolean).join(' ') } : {}) } : null),   // null until getMe answers
    stop: () => {
      stopped = true;
      ac.abort();
      for (const [t, resolve] of timers) { clearTimeoutFn(t); resolve(); }
      timers.clear();
    },
  };
}
