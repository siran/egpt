// beeper.mjs — the multi-network chat limb over the Beeper Desktop API (REST + WebSocket,
// http://127.0.0.1:23373). Beeper's WhatsApp bridge is a reverse-engineered client, so it
// carries a ban risk.
//
// Limb contract: { send, startStreamMessage, isAlive, stop, chatId }. No Beeper/Matrix anatomy
// leaks past this file; `from.chatId` is an opaque id, used only to send back.
//
// Beeper schema facts this file relies on:
//   - chatID is a Matrix room id ('!xxx:beeper.local'). Everything past the WS/REST boundary
//     uses the short form (chat-id.mjs); only the api() calls re-expand it.
//   - message.timestamp is an ISO string.
//   - message.id is a small per-chat sequence number, so dedup keys are chat-qualified.
//   - subscriptions.set does not replay history (live events only).
import WebSocket from 'ws';
import { transcribeAudioFile } from '../tools/transcribe.mjs';
import { POSTS_BACK_DELAY_MS } from '../incoming-media.mjs';
import { startVoiceNote, readBack, savedEntry, withMediaLines, VOICE_NOTE_PLACEHOLDER } from './limb-intake.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';
import { htmlToMarkdown } from '../html-to-markdown.mjs';
import { normalizeTokens, similarity } from '../text-similarity.mjs';
import { makeWrapPersona } from './persona-wrap.mjs';
import { stripNodeSignature, decodeNodeSignature, decodeBeingSignature } from '../node-signature.mjs';
import { reactionAction, editAction, deletionAction, isLiveStreamFrame } from '../dispatch-line.mjs';
import { mentionStatus, mentionHits } from '../auto-mode.mjs';
import { mediaKind } from '../media-kind.mjs';
import { sha256Hex } from '../tools/decode-once.mjs';
import { shouldDownload } from '../media-save.mjs';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, basename } from 'node:path';
import { EGPT_HOME } from '../egpt-home.mjs';
import { shortChatId, fullChatId, isChatId } from './chat-id.mjs';
import { createOwnPlacements } from './own-placements.mjs';
import { createEarProbe, injectViaTelegram } from '../ear-probe.mjs';

// Profile-aware: EGPT_HOME keeps two nodes on one box from interleaving the same log.
export const _BEEPER_LOG = join(EGPT_HOME, 'config', 'logs', 'beeper.log');
const SEEN_PROCESSED_CAP = 3000;
const SEEN_SENT_CAP = 500;
const SEEN_COMPACT_EVERY = 1000;   // appends between jsonl compactions
const RECONNECT_MIN_MS = 3_000;
const RECONNECT_MAX_MS = 60_000;
// How long dispatch waits for an in-flight send to confirm its id; bites only on a wedged REST call.
const SEND_GATE_MAX_MS = 15_000;
// Group create is asynchronous: POST /v1/chats can answer 404 "Chat not found: <id>" on success,
// and a GET of that id answers once the group has synced. createGroup polls it this often.
const CREATE_GROUP_POLL_ATTEMPTS = 5;
const CREATE_GROUP_POLL_MS = 500;
// How far before a resume the backlog cutoff lands: messages sent during a shorter sleep or
// restart are answered, older ones are only backfilled.
const WAKE_ANSWER_WINDOW_MS = 15 * 60_000;
const JOIN_GRACE_MS = 30_000;   // a new group's first message may be this old when it reaches us and still run; anything older is its history
// Shared with the Telegram limb.
export { LISTENING_REACTION, transcriptionForNoteId } from './limb-intake.mjs';

// Normalises a body so our own send can be found again in the chat's message list, only to learn
// its confirmed id. Never judges an inbound. Beeper stores the send as HTML and WhatsApp rewrites
// list markers ("1)" comes back as "- "), so HTML, entities and leading markers are removed.
// The invisible node signature is removed too, so the compare does not need a byte-exact transport.
export function normEchoText(t) {
  return stripNodeSignature(String(t ?? ''))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&#39;/g, "'").replace(/&quot;/gi, '"')
    .replace(/^[ \t]*(?:[-*•‣◦]|\d+[.)])[ \t]+/gm, '')   // WhatsApp swaps "N)" for "- " on echo
    .replace(/\s+/g, ' ').trim();
}

// The newer of two Beeper message ids. Ids are per-chat sequence numbers, so compare numerically
// when possible ("10" is newer than "9"); ties keep `a`.
export function newerMsgId(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return nb > na ? b : a;
  return String(b) > String(a) ? b : a;
}


// ── cross-account chat identity ──
// Identity key: `participants.items[].phoneNumber` is the one identifier both accounts see alike.
// Phone-shaped values compare on digits only; anything else by shortChatId. The country code is
// never guessed, or one identity could match another country's number.
const idKey = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  const digits = s.replace(/\D/g, '');
  return (/^\+?[\d\s().-]+$/.test(s) && digits.length >= 7) ? `#${digits}` : shortChatId(s);
};
// A matrix.to mention anchor as htmlToMarkdown renders it: `[<text>](https://matrix.to/#/<id>)`.
const MENTION_ANCHOR_G = /\[([^\]]*)\]\(https:\/\/matrix\.to\/#\/([^)\s]+)\)/g;
// The roster's entries in either payload shape; null when there is no roster.
function participantItems(c) {
  return Array.isArray(c?.participants?.items) ? c.participants.items
    : Array.isArray(c?.participants) ? c.participants : null;
}
// Is the Telegram bot `bot` ({ id, username }) a member of this chat payload? Rooms name members
// `@telegram_<userId>:…` and carry `username` on bots. null = unknown (no or partial roster).
function rosterHasTelegramBot(c, bot) {
  const items = participantItems(c);
  if (!items || !bot || c?.participants?.hasMore === true) return null;
  const uname = String(bot.username ?? '').toLowerCase();
  return items.some((p) => (bot.id != null && String(p?.id ?? '').match(/^@telegram_(\d+):/)?.[1] === String(bot.id))
    || (!!uname && String(p?.username ?? '').toLowerCase() === uname));
}
function participantKeys(c) {
  const items = participantItems(c);
  if (!items) return null;                        // shape absent: unknown, not empty
  const out = new Set();
  for (const p of items) for (const v of [p?.phoneNumber, p?.id]) { const k = idKey(v); if (k) out.add(k); }
  return [...out];
}

// The deterministic slug of a chat title: lowercase, diacritics stripped, other runs become dashes.
function chatSlug(title) {
  return String(title ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// One real chat seen by two Beeper accounts has a different room id in each. The people are the
// same, so crossAccountChatKey keys a chat on its type plus the sorted member phone numbers
// (matrix ids are per account). An account's own roster entry has no phone number, so it drops
// out by itself; the caller passes the other accounts it holds in `exclude`, which makes both
// views produce the same key. A key that is not evidence must be null, or unrelated chats would
// match: no roster, or too few phones.
//
// `type` keeps a group apart from the 1:1 inside it, so a group needs one identity and a 1:1 two.
//
// A named group whose phone members are all excluded (only our own accounts) is keyed on its
// title, which both accounts see alike. The trigger is "emptied by the exclusions", never just
// "empty". Not for `single`: its title is the other party's name, different on each side. An
// unnamed such group gets a different synthesised title per account, so it does not match.
//
// Limit: two groups with the same membership key alike; the receiving side refuses when two of
// its own chats do (shell/peer-mouth.mjs).
const MIN_KEY_IDENTITIES = 2;
const MIN_GROUP_KEY_IDENTITIES = 1;
// idKey's mark for a phone-shaped value.
const PHONE_KEY_RE = /^#\d+$/;
// The namespace of title keys; cannot collide with the '#' of phone keys.
const TITLE_KEY_PREFIX = 'title:';
/**
 * @param {object} chat  a Beeper chat payload (/v1/chats shape).
 * @param {string|string[]} [exclude]  the accounts the caller holds, in any phone form.
 * @returns {string|null} `<type>,<phone>,…`, or `<type>,title:<slug>` for a group the
 *   exclusions emptied, or null when it refuses.
 */
export function crossAccountChatKey(chat, exclude = []) {
  const keys = participantKeys(chat);
  if (!keys) return null;                                   // no roster: unknown, never "nobody"
  const skip = new Set((Array.isArray(exclude) ? exclude : [exclude]).map(idKey).filter(Boolean));
  const allPhones = keys.filter((k) => PHONE_KEY_RE.test(k));   // before the exclusions, see below
  const phones = allPhones.filter((k) => !skip.has(k)).sort();
  const type = String(chat?.type ?? '').trim().toLowerCase();
  const floor = type === 'group' ? MIN_GROUP_KEY_IDENTITIES : MIN_KEY_IDENTITIES;
  if (phones.length >= floor) return [type, ...phones].join(',');
  // A group of only our own accounts: fall back to a non-blank title.
  const slug = type === 'group' && allPhones.length && !phones.length ? chatSlug(chat?.title) : '';
  return slug ? [type, `${TITLE_KEY_PREFIX}${slug}`].join(',') : null;
}

// One real message is two Matrix events, one per account: id, chat and sender differ; body and
// timestamp agree. So the key hashes content, never msg.id. It hashes the body, not the dispatch
// text (a voice transcript can differ between whisper engines). With no body it hashes the message
// type plus each attachment's mimeType and fileSize (mxc id and srcURL are account-local); the
// timestamp tells equal keys apart (shell/peer-mouth.mjs findMessageByKey).
// Not `from.msgKey`, this node's local id: in the process this one is `msgHash`, and only the wire
// frame calls it `msgKey` (shell/mouth.mjs).
/**
 * @param {object} msg  a raw Beeper message (WS upsert or /messages item); `text` is HTML.
 * @returns {string|null} sha256 hex, or null when there is nothing to key on.
 */
export function crossAccountMsgKey(msg) {
  const body = htmlToMarkdown(msg?.text).trim();
  let content = body;
  if (!body) {
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    if (!atts.length || !atts.every((a) => Number.isFinite(a?.fileSize))) return null;
    // NUL-separated, so no typed body can hash like an attachment's description
    content = ['\0attachment', String(msg?.type ?? ''), ...atts.map((a) => `${a.mimeType ?? ''}\0${a.fileSize}`)].join('\0');
  }
  try { return createHash('sha256').update(content, 'utf8').digest('hex'); }
  catch { return null; }
}

// Message timestamp in ms from an ISO string or epoch ms/s in `timestamp`/`ts`/`date`; null = unknown.
export function _msgTimestampMs(msg) {
  const v = msg?.timestamp ?? msg?.ts ?? msg?.date ?? null;
  if (v == null) return null;
  if (typeof v === 'number') {
    if (v > 1e12) return v;            // epoch ms
    if (v > 1e9) return v * 1000;      // epoch seconds
    return null;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export async function startBeeperBridge(opts = {}) {
  let {   // the redial re-points baseUrl/wsUrl when the install has moved
    onIncoming,
    // An incoming edit, offered to the mesh router before it surfaces as an editAction:
    // async (chatId, msgId, newText, oldText) => truthy if consumed.
    onMessageEdit = null,
    // Every attachment is downloaded (media.download); onMedia copies the file into the chat's
    // media/ folder.
    onMedia,
    onLog: _onLog = () => {},
    media = {},
    beeperToken,
    baseUrl = 'http://127.0.0.1:23373',
    wsUrl = 'ws://127.0.0.1:23373/v1/ws',
    // () => Promise<{ baseUrl, wsUrl } | null>, asked on every redial for a connection whose port
    // was discovered rather than pinned.
    rediscover = null,
    telegramFriendPost = null,   // (post) => hands a friend bot's post to the Telegram limb instead of dropping it
    telegramBot = null,   // () => { id, username } | null: this node's bot; a chat it is in is the bot's to hear, so copies here are dropped
    // The install answers its API but has refused the websocket for deafAfterMs, with an empty chat
    // list or a 404: ({ since, status, hold }) on each such refusal; hold = setBeeperRestart.
    onDeaf = null,
    onHeard = () => {},   // the websocket is ready
    deafAfterMs = 3 * 60_000,
    networks = [],   // empty = every network Beeper bridges
    // async (chatId) => { enabled, postsBack } for this chat's transcription (transcription-service.mjs).
    // Default: transcribe but never post, so a bridge with no host never announces itself.
    resolveTranscriptionService = async () => ({ enabled: true, postsBack: false }),
    // Debounce of the 👂 echo per chat; the model gets the transcript at once.
    postsBackDelayMs = POSTS_BACK_DELAY_MS,
    // Per-node wrap layers around the 👂 echo: bridge_signature_* (which spine posted) outside,
    // transcription_* inside.
    bridgeSignatureOpen = '',
    bridgeSignatureClose = '',
    // cfg.node_name, tag-encoded invisibly onto every frame this limb posts.
    nodeName = '',
    transcriptionOpen = '',
    transcriptionClose = '',
    // The node's wake set (every agent's handles and fallback tokens): sets this limb's mention
    // flag and keeps an @handle an address in the picker guard. Who takes a line is the router's call.
    wakeWords = [],
    // Spoken aliases (voice_handles), matched at the start of a transcript.
    voiceWakeWords = [],
    // The bare-reply gate's words (wake + fallback + voice). Separate from wakeWords so the mention
    // flag does not claim a peer account's handle. Null/empty = wakeWords.
    replyWakeWords = null,
    // async (network, chatID) => { wakeWords, voiceWakeWords, replyWakeWords } | null: a chat's
    // conversations.yaml override of a being's handles.
    wakeWordsIn = async () => null,
    // TTS for reading back a text quoted by a bare @wakeword reply:
    // (text, voice, log) => Promise<Buffer|null>. Null = that branch does nothing.
    synthesize = null,
    voice = null,
    // dispatch.address_without_at: may a bare leading handle address a being ("d hola")? Boot hands
    // the same value to the shell limb and the router.
    addressWithoutAt = true,
    // Identities of the accounts this node's beings post through (async () => string[]): decides
    // whether an @-mention names the mouth and whether a reaction is our own output.
    speakingIdentities = async () => [],
    // The operator's own account(s): their reactions stay a person's even when a being also speaks
    // through them. Default = this connection's own.
    earIdentities = async () => { await _startupReady; return _selfIdentities; },
    // (noteId) => { rank, winner }: this node's failover rank for a note's 👂. Rank 1 posts now,
    // rank > 1 waits (rank-1)*echoTimeoutMs for a higher rank's echo, rank 0 never posts. Every
    // node still hears and logs.
    echoPlan = () => ({ rank: 1, winner: true }),
    // Long enough that a slow rank 1 is not taken for a down one (double 👂).
    echoTimeoutMs = 20_000,
    // Word-set overlap at which an existing reply already counts as the note's transcript, so this
    // node stands down.
    coverageThreshold = 0.6,
    // Timer seam for tests (👂 debounce and promotion); undefined = setTimeout.
    scheduler = undefined,
    mediaRetryDelaysMs = [3000, 15000],   // re-read and retry a refused mxc download: [awaited, background]
    // Delay between createGroup's polls; tests inject a no-op.
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    // A resync can replay old voice notes, so the 👂 posts only if the note itself is this recent.
    // 0 = no bound; no timestamp = echoed.
    echoMaxAgeMs = 3_600_000,
    // The node's rate limiter (loop-guard.mjs). The 👂 is the one message this limb posts on its
    // own, so it goes through here: gate(fn) runs fn when a slot is free, null when the queue is full.
    echoGate = (fn) => fn(),
    // Deaf-bridge probe (ear-probe.mjs), sent out of band through Telegram:
    // { token, chatId, apiBase? } with a bot token and a chat this account bridges; missing = off.
    earProbeTelegram = null,
    // Kept rare: it is outbound traffic forever, on an account that has had a flood incident. 0 = off.
    earProbeEveryMs = 30 * 60_000,
    // How long the probe may take to arrive before the ear is called deaf; a false alarm costs one redial.
    earProbeTimeoutMs = 45_000,
    // (senderId, network) => is this sender an operator there. Ids are per-network. Keyed on the
    // delivered senderID, never a display name or isSender alone (Beeper does not reliably tag the
    // owner's own sends). Default deny.
    isAllowedUser = () => false,
    // Name for the account owner's own messages: Beeper gives the self participant none.
    userName = null,
    // Messages older than bridge start minus this are backlog: seen, never dispatched.
    holdGraceMs = 5_000,
    // () => ms | null: when the process last resumed from suspend; moves the backlog cutoff up.
    resumedAt = () => null,
    // Roster cache lifetime (chatHasParticipant).
    participantsTtlMs = 15 * 60_000,
    // dispatch.own_reaction_ttl_ms / own_reaction_cap; undefined = own-placements.mjs defaults.
    ownReactionTtlMs = undefined,
    ownReactionCap = undefined,
    msgIds = null,   // src/msg-id.mjs map: mints the `#mmdd-hhmmss` display id; null = platform ids shown as before
    stateDir = join(EGPT_HOME, 'state'),
    // async (chatID, { chatName, network }) => the chat's transcript.md text | null (live file only),
    // to reuse a note's transcription and look up quoted messages. Injected by the host because only
    // it can map a chat to its folder, and ids are per chat.
    readTranscript = async () => null,
    roomDirOf = null,   // async (chatID, { chatName, network }) => conversation folder | null, for the `synced` transcription rung
    transcribe = transcribeAudioFile,
    // (chatId) => the outbound object (spine/sender.mjs) that places the 🎧 from the mouth on its
    // own copy. Null = no mark.
    outboundFor = null,
    // Whisper config (transcription.whisper).
    transcribeCfg = null,
    // Media-flood auto-ban (flood-ban.mjs): a muted sender's messages are dropped before media is
    // saved or anything is dispatched. An ear's also has observeChat (new-chat burst).
    floodBan = null,
  } = opts;
  const token = beeperToken || process.env.BEEPER_ACCESS_TOKEN;
  const replyWake = (Array.isArray(replyWakeWords) && replyWakeWords.length) ? replyWakeWords : wakeWords;
  const audioCfg = transcribeCfg ?? media.audio_transcribe ?? {};
  const mediaDownloadPolicy = media.download ?? 'all';   // 'all' | 'images_docs' | 'off'
  // The 👂 goes through the same wrap as every other send.
  const wrapEcho = makeWrapPersona({ bridgeSignatureOpen, bridgeSignatureClose, nodeName });
  const echoTag = { agentSigOpen: transcriptionOpen, agentSigClose: transcriptionClose };
  const onLog = (m) => {
    try { appendFileSync(_BEEPER_LOG, `${new Date().toISOString()} ${m}\n`); } catch { /* ignore */ }
    try { _onLog(m); } catch { /* ignore */ }
  };
  if (!token) { onLog('startBeeperBridge: NO TOKEN (set whatsapp.beeper_token / beeper_token / BEEPER_ACCESS_TOKEN) — bridge inert'); }
  onLog(`startBeeperBridge: ENTRY (${baseUrl})`);
  // Backlog cutoff: bridge start, moved up on resume (the gate below). A restart is not an outage:
  // if the last alive beat (state/alive.txt mtime) is within the wake window, the cutoff is that
  // beat, so messages sent during the restart are answered; dedup covers the rest.
  let backlogCutoffMs = Date.now();
  try {
    const beat = statSync(join(stateDir, 'alive.txt')).mtimeMs;
    const gap = backlogCutoffMs - beat;
    if (gap > 0 && gap <= WAKE_ANSWER_WINDOW_MS) {
      backlogCutoffMs = beat;
      onLog(`beeper: backlog cutoff = the last alive beat ${new Date(beat).toISOString()}, ${Math.round(gap / 1000)}s before bridge start — what was said during the restart is answered`);
    }
  } catch (e) { if (e?.code !== 'ENOENT') onLog(`beeper: alive.txt unreadable, backlog cutoff stays bridge start — ${e?.message ?? e}`); }

  // While /update beeper restarts Beeper (tools/beeper-update.mjs): REST calls wait here so nothing
  // is reported lost, the socket is not redialled and the ear probe gives no verdict.
  let _beeperRestart = null;   // { over: Promise, end } while set
  const beeperRestartOver = () => _beeperRestart?.over;

  // --- REST ---
  async function api(method, path, body) {
    await beeperRestartOver();
    const res = await fetch(baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const err = Object.assign(new Error(`${method} ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`), { status: res.status });
      // A chat this account no longer has: its kept roster goes, so the next ask says so.
      if (res.status === 404 && /Chat not found/.test(err.message)) _chatCache.delete(shortChatId(decodeURIComponent(path.split(/[/?]/)[3] ?? '')));
      throw err;
    }
    const t = await res.text();
    return t ? JSON.parse(t) : null;
  }

  // The bytes of an asset this account's payloads name (mxc://…); null over `max`.
  async function assetBytes(url, max) {
    await beeperRestartOver();
    const res = await fetch(`${baseUrl}/v1/assets/serve?url=${encodeURIComponent(url)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw Object.assign(new Error(`GET /v1/assets/serve → ${res.status}`), { status: res.status });
    if (Number(res.headers.get('content-length')) > max) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length <= max ? bytes : null;
  }

  // Each account's own user.fullName from GET /v1/accounts: the owner name, the same on every
  // node. Loaded once without blocking start; `startupReady` settles when done and never rejects.
  const _ownerNameByAccount = new Map();   // lowercased accountID -> owner's fullName
  // Every identity this install answers to (phone, id, email of each self user), used for roster
  // membership and key exclusion. Not fullName: anyone can set theirs to it and make this node
  // speak as the wrong account.
  const _selfIdentities = [];
  const _startupReady = (async () => {
    try {
      const accounts = await api('GET', '/v1/accounts');
      for (const a of Array.isArray(accounts) ? accounts : []) {
        const name = a?.user?.fullName;
        if (a?.accountID && name) _ownerNameByAccount.set(String(a.accountID).toLowerCase(), name);
        if (!a?.user?.isSelf) continue;
        for (const v of [a.user.phoneNumber, a.user.id, a.user.email]) {
          const id = String(v ?? '').trim();
          if (id && !_selfIdentities.some((held) => idKey(held) === idKey(id))) _selfIdentities.push(id);
        }
      }
      onLog(`beeper: owner names loaded for ${_ownerNameByAccount.size} account(s)${_selfIdentities.length ? `; this install answers as ${_selfIdentities.join(', ')}` : ''}`);
    } catch (e) {
      onLog(`beeper: /v1/accounts fetch failed — ${e?.message ?? e}`);
    }
  })();

  // chatID -> { title, type, isMuted, accountID } (cached; refreshed lazily)
  const _chatCache = new Map();
  // Short ids already confirmed as real rooms, so resolving one again needs no listChats.
  const _knownChatIds = new Set();
  // `refresh` re-GETs despite a cache hit: title and type never change, the roster does.
  async function chatInfo(chatID, { refresh = false } = {}) {
    chatID = shortChatId(chatID);   // createGroup polls the full id; the cache is keyed short
    if (!refresh && _chatCache.has(chatID)) return _chatCache.get(chatID);
    // `participants: null` is unknown, never "empty": a failed fetch must not read as "nobody".
    let info = { title: chatID, type: 'single', isMuted: false, accountID: null, participants: null, raw: null, at: Date.now() };
    try { const c = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}`); info = { title: c.title || chatID, type: c.type || 'single', isMuted: !!c.isMuted, accountID: c.accountID || null, participants: participantKeys(c), raw: c, at: Date.now() }; }
    catch (e) { info.gone = e?.status === 404; onLog(`beeper: chatInfo(${chatID}) failed — ${e?.message ?? e}`); }
    _chatCache.set(chatID, info);
    _knownChatIds.add(chatID);
    return info;
  }

  const PARTICIPANTS_TTL_MS = participantsTtlMs;
  // Is <identity> in this chat, by this account's roster (router.mjs fallbackWake)?
  // true | false | null (unknown; the caller decides).
  async function chatHasParticipant(chatID, identity) {
    const want = idKey(identity);
    if (!want) return null;
    const id = shortChatId(chatID);
    let info = _chatCache.get(id);
    // A 1:1 roster never changes (adding someone makes a new chat), so it never expires.
    const fresh = info?.participants && (info.type === 'single' || Date.now() - (info.at ?? 0) < PARTICIPANTS_TTL_MS);
    if (!fresh) info = await chatInfo(id, { refresh: true });
    if (!info?.participants) { onLog(`beeper: chatHasParticipant(${id}) — no roster in the chat payload; membership UNKNOWN`); return null; }
    return info.participants.includes(want);
  }

  // The raw payload from the same GET and cache as chatInfo (participantKeys cannot read the
  // reduced keys back). null = unknown, never "nobody in it"; false = 404, no such chat here.
  async function chatRaw(chatID) {
    const id = shortChatId(chatID);
    let info = _chatCache.get(id);
    const fresh = info?.raw && (info.type === 'single' || Date.now() - (info.at ?? 0) < PARTICIPANTS_TTL_MS);
    if (!fresh) info = await chatInfo(id, { refresh: true });
    return info?.raw ?? (info?.gone ? false : null);
  }

  // Picking the mouth from WhatsApp's @-picker yields `[@Name](https://matrix.to/#/<id>)`, which no
  // wake matcher sees. Only an anchor that is in msg.mentions and is one of speakingIdentities
  // (by id or by its roster phone) becomes `@Name`. Other anchors stay: a mention of a person must
  // not wake a being with the same name.
  async function mouthMentionsAsAddresses(text, msg) {
    const mentioned = new Set((Array.isArray(msg?.mentions) ? msg.mentions : []).map(idKey).filter(Boolean));
    const anchors = mentioned.size ? [...text.matchAll(MENTION_ANCHOR_G)].filter((m) => mentioned.has(idKey(m[2]))) : [];
    if (!anchors.length) return text;
    let ids = [];
    try { ids = (await speakingIdentities()) ?? []; }
    catch (e) { onLog(`beeper: could not read which accounts this node speaks through — picker mentions left as anchors: ${e?.message ?? e}`); }
    const mouth = new Set(ids.map(idKey).filter(Boolean));
    if (!mouth.size) return text;
    const ours = new Set();
    for (const key of new Set(anchors.map((m) => idKey(m[2])))) if (await isOneOf(msg.chatID, key, mouth)) ours.add(key);
    return text.replace(MENTION_ANCHOR_G, (whole, name, id) => (ours.has(idKey(id)) ? `@${name.replace(/^@+/, '')}` : whole));
  }
  // Is participant `key` one of `ids` (idKeys), by id or by its roster phone in this chat?
  async function isOneOf(chatID, key, ids) {
    if (ids.has(key)) return true;
    const p = (participantItems(await chatRaw(chatID)) ?? []).find((q) => idKey(q?.id) === key);
    return !!p && ids.has(idKey(p.phoneNumber));
  }

  // The outbound twin: posting `[Name](https://matrix.to/#/<id>)` as plain text is a real mention.
  // A being writes `@Name`; it is resolved against this account's roster of that chat, since ids
  // differ per account. Never guess a person: only a unique match converts (an exact full name
  // beats a first word), and a handle this node wakes on stays plain.
  const _nameKey = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  async function rosterNamesAsMentions(text, chatID) {
    const s = String(text);
    // No `@name`, no roster read.
    if (!/(^|\s)@\p{L}/u.test(s)) return s;
    const items = participantItems(await chatRaw(chatID));
    if (!items) { onLog(`beeper: an '@name' in this send stays plain text [${chatID}] — no roster in the chat payload, so a mention cannot be resolved`); return s; }
    const exact = new Map(), first = new Map();   // name -> Set(participant id as this account sees it)
    for (const p of items) {
      const name = _nameKey(p?.fullName);
      const id = String(p?.id ?? '').trim();
      if (!name || !id) continue;
      for (const [m, k] of [[exact, name], [first, name.split(' ')[0]]]) {
        if (m === first && k === name) continue;   // single-word name: the first word IS the name
        if (!m.has(k)) m.set(k, new Set());
        m.get(k).add(id);
      }
    }
    if (!exact.size) return s;
    const handles = new Set([...wakeWords, ...replyWake, ...voiceWakeWords].map(_nameKey));
    const ids = new Map();   // the token as mentionHits lowercased it -> the one id it names
    for (const { token } of mentionHits(s, [...exact.keys(), ...first.keys()], { addressWithoutAt: false })) {
      if (ids.has(token)) continue;
      const hit = exact.get(token) ?? first.get(token);
      if (!hit) continue;
      if (handles.has(token)) { onLog(`beeper: "@${token}" stays plain text [${chatID}] — this node wakes on that handle, so it addresses a being, not the member of this chat who is also called that`); continue; }
      if (hit.size > 1) { onLog(`beeper: "@${token}" stays plain text [${chatID}] — ${hit.size} members of this chat answer to that name; a mention must not guess which`); continue; }
      ids.set(token, [...hit][0]);
    }
    if (!ids.size) return s;
    const alt = [...ids.keys()].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return s.replace(new RegExp(`(^|\\s)@(${alt})(?![\\p{L}\\p{N}_-])`, 'giu'), (whole, lead, name) => {
      const id = ids.get(_nameKey(name));
      return id ? `${lead}[${name}](https://matrix.to/#/${id})` : whole;
    });
  }

  // GET /v1/chats is cursor-paginated: 25 chats a page by recent activity, `limit` is ignored.
  // `full` walks every page, guarded against a cursor that stops advancing and by a page cap.
  const CHAT_PAGE_CAP = 200;
  async function fetchChatPages(full) {
    const out = [];
    const seen = new Set();
    let cursor = null;
    for (let page = 0; page < CHAT_PAGE_CAP; page++) {
      const j = await api('GET', `/v1/chats${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      const items = j?.items ?? (Array.isArray(j) ? j : []);
      if (!items.length) break;
      let added = 0;
      for (const c of items) { if (!seen.has(c.id)) { seen.add(c.id); out.push(c); added += 1; } }
      if (!full || !j?.hasMore || !added || !j?.oldestCursor) break;
      cursor = j.oldestCursor;
      if (page === CHAT_PAGE_CAP - 1) onLog(`beeper: chat page walk hit the ${CHAT_PAGE_CAP}-page cap (${out.length} chats) — list may be truncated`);
    }
    return out;
  }

  // Raw payloads of that walk (with participants), cached 60s. A cached first page must never
  // satisfy a `full` request.
  let _chatRawList = null, _chatRawAt = 0, _chatRawFull = false;
  async function listChatsRaw({ full = false } = {}) {
    if (_chatRawList && Date.now() - _chatRawAt < 60_000 && (!full || _chatRawFull)) return _chatRawList;
    _chatRawList = await fetchChatPages(full);
    _chatRawAt = Date.now();
    _chatRawFull = full;
    for (const c of _chatRawList) { const id = shortChatId(c?.id ?? ''); if (id) _knownChatIds.add(id); }
    return _chatRawList;
  }

  // WhatsApp group create refuses a `+phone` participant; it wants the person's Beeper user id,
  // which rosters carry beside the phone. `accountID` scopes the search, since ids differ per
  // account. null = in no roster here.
  async function resolveUserIdByPhone(phoneDigits, { accountID = null } = {}) {
    const want = String(phoneDigits ?? '').replace(/\D/g, '');
    if (!want) return null;
    for (const c of await listChatsRaw({ full: true })) {
      if (accountID && String(c?.accountID ?? '') !== String(accountID)) continue;
      for (const p of participantItems(c) ?? []) {
        if (p?.id && String(p.phoneNumber ?? '').replace(/\D/g, '') === want) return p.id;
      }
    }
    return null;
  }

  // All chats, normalised and cached 60s.
  let _chatList = null, _chatListAt = 0, _chatListFull = false;
  async function listChats({ full = false } = {}) {
    if (_chatList && Date.now() - _chatListAt < 60_000 && (!full || _chatListFull)) return _chatList;
    const items = await listChatsRaw({ full });
    _chatList = items.map(c => {
      const id = shortChatId(c.id);
      return {
        id,
        // jid is the chat-id key the resolution layer reads (assignWaIndex, resolveChatTarget).
        jid: id,
        name: c.title ?? c.id,
        slug: chatSlug(c.title ?? c.id),
        isGroup: c.type === 'group',
        isMuted: !!c.isMuted,
        network: c.network ?? c.accountID ?? null,
        unread: c.unreadCount ?? 0,
      };
    });
    _chatListAt = Date.now();
    _chatListFull = full;
    for (const c of _chatList) {
      if (!_chatCache.has(c.id)) _chatCache.set(c.id, { title: c.name, type: c.isGroup ? 'group' : 'single', isMuted: c.isMuted, accountID: c.network });
      _knownChatIds.add(c.id);
    }
    return _chatList;
  }

  // nameOrId → chatID. A raw id passes through; otherwise an exact title or slug, optionally
  // pinned to one network (the same name can exist on several). Ambiguity takes the first and
  // logs. Never throws: unresolvable is null.
  async function resolveChatId(nameOrId, { network = null } = {}) {
    const s = String(nameOrId ?? '');
    if (!s) return null;
    // A chat id is used as is: the chat list omits a new group until it has a message.
    if (isChatId(s)) { const id = shortChatId(s); _knownChatIds.add(id); return id; }
    // Already-known id: no lookup.
    if (_knownChatIds.has(s)) return s;
    const net = network ? String(network).toLowerCase() : null;
    const want = chatSlug(s);
    let matches = [];
    // `c.id === s`: an unseen short id typed by hand is not a name, so no network pin.
    const matchesIn = (list) => list.filter(c =>
      c.id === s ||
      ((c.name === s || c.slug === want) && (!net || String(c.network ?? '').toLowerCase() === net)));
    try {
      matches = matchesIn(await listChats());
      // A real but idle chat is not on page 1; without the walk the send is silently dropped.
      if (!matches.length) matches = matchesIn(await listChats({ full: true }));
    }
    catch (e) { onLog(`beeper: resolveChatId(${JSON.stringify(s)}) — chat list unavailable: ${e?.message ?? e}`); return null; }
    if (!matches.length) { onLog(`beeper: resolveChatId(${JSON.stringify(s)}${net ? ` net=${net}` : ''}) — no chat matches (searched ALL chat pages)`); return null; }
    if (matches.length > 1) onLog(`beeper: resolveChatId(${JSON.stringify(s)}) ambiguous (${matches.length} chats) — using "${matches[0].name}" (${matches[0].id})`);
    _knownChatIds.add(matches[0].id);
    return matches[0].id;
  }

  // --- seen-id persistence (state/beeper-seen.jsonl) ---
  // Both dedup sets reload after a restart, or a replay would re-answer old messages. Keys are
  // `${chatID}|${id}` because ids are only unique per chat.
  const msgKeyOf = (chatID, id) => `${chatID}|${id}`;
  // What a being sees for a message: its display id, else the platform id (a message from before the map).
  const shownId = (chatID, id) => msgIds?.displayOf(chatID, id) ?? id;
  const _sentIds = new Set();
  const _processedIds = new Set();   // incoming ids already handled (message.upserted re-fires on receipts/edits)
  const _seenPath = join(stateDir, 'beeper-seen.jsonl');
  let _seenAppends = 0;
  {
    let lines = [];
    try { lines = readFileSync(_seenPath, 'utf8').split('\n').filter(Boolean); } catch { /* fresh */ }
    for (const l of lines.slice(-(SEEN_PROCESSED_CAP + SEEN_SENT_CAP))) {
      try {
        const o = JSON.parse(l);
        if (o.k === 'p') _processedIds.add(o.id);
        else if (o.k === 's') _sentIds.add(o.id);
      } catch { /* skip torn line */ }
    }
    if (lines.length) onLog(`beeper: seen-state loaded (${_processedIds.size} processed, ${_sentIds.size} sent)`);
  }
  function _capSet(set, cap) { while (set.size > cap) set.delete(set.values().next().value); }
  function _persistSeen(k, id) {
    if (!id) return;
    try {
      mkdirSync(stateDir, { recursive: true });
      appendFileSync(_seenPath, JSON.stringify({ k, id, ts: Date.now() }) + '\n');
      if (++_seenAppends % SEEN_COMPACT_EVERY === 0) {
        const out = [
          ...[..._processedIds].map(i => JSON.stringify({ k: 'p', id: i })),
          ...[..._sentIds].map(i => JSON.stringify({ k: 's', id: i })),
        ].join('\n') + '\n';
        writeFileSync(_seenPath, out);
      }
    } catch (e) { onLog(`beeper: seen-state persist failed — ${e?.message ?? e}`); }
  }
  function markProcessed(chatID, id) {
    if (!id) return;
    const key = msgKeyOf(chatID, id);
    _processedIds.add(key); _capSet(_processedIds, SEEN_PROCESSED_CAP);
    _persistSeen('p', key);
  }

  // Own-send suppression is by identity only: the account is shared with the operator and peer
  // nodes, so isSender cannot tell our sends apart. Never match by text: a human pasting our
  // text, or a peer's similar envelope, would vanish.
  // Ids of our own streaming placeholders, so their live edits are not surfaced as incoming edits.
  const _ourStreamIds = new Set();
  const _normEcho = normEchoText;
  // Idempotent: a stream calls this on every edit, and duplicate lines would crowd other ids
  // out of the reload window.
  function rememberSent(id, chatID) {
    if (!id) return;
    const key = msgKeyOf(chatID, id);
    if (_sentIds.has(key)) return;
    _sentIds.add(key); _capSet(_sentIds, SEEN_SENT_CAP); _persistSeen('s', key);
  }

  // A send's echo can arrive before its confirmed id is known, so dispatch waits for the chat's
  // in-flight sends. Armed before the POST goes out.
  const _inflightSends = new Map();   // chatID -> Set<Promise>
  function _armSend(chatID) {
    let settle;
    const gate = new Promise((res) => { settle = res; });
    let set = _inflightSends.get(chatID);
    if (!set) { set = new Set(); _inflightSends.set(chatID, set); }
    set.add(gate);
    gate.then(() => { set.delete(gate); if (!set.size) _inflightSends.delete(chatID); });
    return settle;
  }
  // Bounded because api() has no timeout; past it the message is dispatched rather than dropped.
  async function _awaitSends(chatID) {
    const set = _inflightSends.get(chatID);
    if (!set?.size) return;
    let timer;
    const timedOut = await Promise.race([
      Promise.all([...set]).then(() => false),   // gates always settle, never reject
      new Promise((res) => { timer = setTimeout(() => res(true), SEND_GATE_MAX_MS); }),
    ]);
    clearTimeout(timer);
    if (timedOut) onLog(`beeper: send gate TIMED OUT after ${SEND_GATE_MAX_MS}ms [${chatID}] — a send never confirmed its id; judging this message without it (its echo may re-enter dispatch)`);
  }
  // Did this bridge send (chatID, messageID)? Drops self-loops, allows /edit and /delete, and
  // marks a reply to E. Ids older than the capped set read false (fail closed).
  function wasSentByUs(chatID, messageID) {
    if (!chatID || messageID == null) return false;
    return _sentIds.has(msgKeyOf(shortChatId(chatID), messageID));
  }

  let _warnedNoTimestamp = false;

  function fileUrlToPath(u) { try { return fileURLToPath(u); } catch { return u.replace(/^file:\/\/\/?/, ''); } }

  // mxc:// / localmxc:// / file:// attachment → local file path (assets/download gives file://).
  async function attachmentToLocalPath(att) {
    const src = att?.srcURL || '';
    if (src.startsWith('file://')) return fileUrlToPath(src);
    if (src.startsWith('mxc://') || src.startsWith('localmxc://')) {
      try {
        const r = await api('POST', '/v1/assets/download', { url: src });
        if (r?.srcURL?.startsWith('file://')) return fileUrlToPath(r.srcURL);
        if (r?.srcURL) return r.srcURL;
        if (r?.error) onLog(`beeper: assets/download refused (${att.id}) — ${String(r.error).replace(/\s+/g, ' ').slice(0, 160)}`);
      } catch (e) { onLog(`beeper: assets/download failed (${att.id}) — ${e?.message ?? e}`); }
      return null;
    }
    return src || null;
  }

  // The arrival event can carry a provisional media id that assets/download rejects; the same message
  // re-read a moment later carries the final one. Re-read it and return the matching attachment.
  async function refreshAttachment(msg, att, idx) {
    try {
      const r = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(msg.chatID))}/messages?limit=25`);
      const m = (Array.isArray(r?.items) ? r.items : []).find((x) => String(x?.id) === String(msg.id));
      const atts = Array.isArray(m?.attachments) ? m.attachments : [];
      return atts.find((a) => att?.id != null && a?.id === att.id) ?? atts[idx] ?? null;
    } catch (e) { onLog(`beeper: media re-read failed (${att?.id}) — ${e?.message ?? e}`); return null; }
  }

  // Failed download of an mxc attachment: re-read the message and retry after each delay of
  // mediaRetryDelaysMs. The first retry is awaited (the turn waits); later ones are returned as `later`.
  async function downloadWithRefresh(msg, att, idx, delays) {
    for (let i = 0; i < delays.length; i++) {
      await sleep(delays[i]);
      const fresh = await refreshAttachment(msg, att, idx);
      const p = fresh ? await attachmentToLocalPath(fresh) : null;
      if (p) return p;
    }
    return null;
  }

  // A friend post's attachments for the Telegram limb: descriptors, fetched when asked.
  const friendFiles = (msg) => (Array.isArray(msg.attachments) ? msg.attachments : []).map((att, idx) => ({
    type: msg.type, fileName: att?.fileName ?? null, mimeType: att?.mimeType ?? '', fileSize: att?.fileSize ?? null, isVoiceNote: !!att?.isVoiceNote,
    fetch: async () => (await attachmentToLocalPath(att)) ?? (/^(local)?mxc:\/\//.test(att?.srcURL || '') && mediaRetryDelaysMs.length ? downloadWithRefresh(msg, att, idx, mediaRetryDelaysMs.slice(0, 1)) : null),
  }));

  // What onMedia gets for one attachment; null when the download policy skips its kind.
  function mediaMeta(msg, info, att, localPath, caption, backlog = false) {
    const mime = att?.mimeType || att?.mimetype || att?.mime || '';
    const extHint = String(att?.fileName || '').split('.').pop();
    const kind = mediaKind(mime, extHint);
    if (!shouldDownload(mediaDownloadPolicy, kind)) return null;
    return {
      chatID: msg.chatID,
      chatName: info.title,
      chatType: info.type === 'group' ? 'group' : 'private',

      // Same derivation as `from.network`, so the file lands on the transcript's surface.
      network: msg.accountID || info.accountID || 'whatsapp',
      msgId: msg.id ?? null,
      senderName: senderDisplay(msg),   // never the saved contact label: media index.md is model-readable
      isSender: !!msg.isSender,
      ts: _msgTimestampMs(msg) ?? Date.now(), kind, mime,
      fileName: att?.fileName ?? null,
      localPath,
      caption,
      isVoiceNote: !!att?.isVoiceNote,
      backlog,   // media.save gives a backlog video no keyframes or transcript
    };
  }

  // Gives each attachment to onMedia (media/ folder), reusing a downloaded voice path. A failed
  // download is logged and never blocks dispatch. Returns the saved descriptors so non-voice media
  // can be announced to the model by path.
  async function persistMedia(msg, info, { voiceAtt = null, voicePath = null, voiceCaption = null, backlog = false } = {}) {
    const saved = [];
    if (typeof onMedia !== 'function') return saved;
    if (mediaDownloadPolicy === 'off') return saved;
    const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (!atts.length) return saved;
    for (const [idx, att] of atts.entries()) {
      const meta = mediaMeta(msg, info, att, null, (att === voiceAtt) ? voiceCaption : (htmlToMarkdown(att?.caption) || htmlToMarkdown(msg.text) || null), backlog);
      if (!meta) continue;
      let localPath = (att === voiceAtt && voicePath) ? voicePath : await attachmentToLocalPath(att);
      const isMxc = /^(local)?mxc:\/\//.test(att?.srcURL || '');
      const [soon, ...rest] = mediaRetryDelaysMs;
      if (!localPath && isMxc && soon != null) localPath = await downloadWithRefresh(msg, att, idx, [soon]);
      if (!localPath) {
        onLog(`beeper: media download failed [${info.title}] att=${att?.id ?? '?'}`);
        if (isMxc && rest.length) {   // not awaited: saved when it lands, never announced to the turn
          downloadWithRefresh(msg, att, idx, rest).then(async (p) => {
            if (!p) { onLog(`beeper: media download gave up [${info.title}] att=${att?.id ?? '?'}`); return; }
            try { await onMedia({ ...meta, localPath: p }); onLog(`beeper: media saved late [${info.title}] att=${att?.id ?? '?'}`); }
            catch (e) { onLog(`beeper: onMedia threw — ${e?.message ?? e}`); }
          }).catch(() => {});
        }
        continue;
      }
      const { kind } = meta;
      try {
        // inText: already in `text` as a transcript, so its path is not announced too.
        saved.push(savedEntry(await onMedia({ ...meta, localPath }), { kind, localPath, fileName: att?.fileName ?? null, inText: att === voiceAtt && !backlog }));
      } catch (e) { onLog(`beeper: onMedia threw — ${e?.message ?? e}`); }
    }
    return saved;
  }

  // --- send (efferent) ---
  // POSTs a message and resolves its confirmed id (null if it can't): the POST answers only with a
  // pendingMessageID, which the message never carries. `matchText` re-finds it in the list. The
  // in-flight gate is armed before the POST because the echo can beat the response.
  // own: false (an app door's line) = not remembered as ours, so the ear reads it as the operator's.
  async function postAndConfirm(chatID, body, matchText, { matchFileName = null, own = true } = {}) {
    const settle = _armSend(chatID);
    const hasMatch = !!matchText || !!matchFileName;
    try {
      // Newest id before the POST, so an older identical message is never taken for this one.
      const floor = hasMatch ? await newestChatMsgId(chatID) : null;
      const r = await api('POST', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages`, body);
      if (!hasMatch) { settle(null); return { r, confirmedId: Promise.resolve(null) }; }
      const confirmedId = resolveSentMessageId(chatID, matchText ? String(matchText) : null, { afterId: floor, matchFileName }).then(
        (id) => {
          if (id) { if (own) rememberSent(id, chatID); }
          // No confirmed id: the echo may re-enter dispatch and a reply to it won't wake E.
          else onLog(`beeper: SEND ID UNCONFIRMED [${chatID}] — cannot recognize this send as ours (echo may re-enter dispatch; a reply to it won't wake E): ${matchFileName ?? JSON.stringify(String(matchText).slice(0, 60))}`);
          settle(id);
          return id;
        },
        (e) => { onLog(`beeper: send id resolve failed [${chatID}] — ${e?.message ?? e}`); settle(null); return null; },
      );
      return { r, confirmedId };
    } catch (e) { settle(null); throw e; }
  }
  // Why the last send to a chat failed, until one lands (sendFailure()).
  const _sendFailures = new Map();
  const noteSendFailure = (chat, why) => { _sendFailures.set(shortChatId(chat), why); _capMap(_sendFailures, 500); };
  // chatID may be a room id, title or slug.
  async function sendMessage(chatIdOrName, text, { replyToMessageID, own = true } = {}) {
    const chatID = await resolveChatId(chatIdOrName);
    if (!chatID || !text) {
      onLog(`beeper: send DROPPED — chat=${JSON.stringify(chatIdOrName)} resolved=${chatID} textLen=${(text || '').length}`);
      noteSendFailure(chatIdOrName, !chatID ? `no chat named ${JSON.stringify(String(chatIdOrName ?? ''))}` : 'empty text');
      return null;
    }
    try {
      // Matching uses the converted text: the match key collapses `[t](url)` to `t`, so the
      // unconverted text would never find our own send.
      const body = { text: await rosterNamesAsMentions(text, chatID) };
      if (replyToMessageID) body.replyToMessageID = String(replyToMessageID);
      const { r, confirmedId } = await postAndConfirm(chatID, body, body.text, { own });
      _sendFailures.delete(chatID);
      return { ok: true, chatId: chatID, pendingMessageID: r?.pendingMessageID, confirmedId };
    } catch (e) { onLog(`beeper: send failed [${chatID}] — ${e?.message ?? e}`); noteSendFailure(chatID, e?.message ?? String(e)); return null; }
  }

  // --- edit: PUT by the confirmed id ---
  async function editMessage(chatID, messageID, text) {
    if (!chatID || !messageID || !text) return false;
    // Same mention conversion, or a streamed reply would lose it in its final frame.
    try { await api('PUT', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages/${encodeURIComponent(messageID)}`, { text: await rosterNamesAsMentions(text, chatID) }); return true; }
    catch (e) { onLog(`beeper: edit failed [${chatID}/${messageID}] — ${e?.message ?? e}`); return false; }
  }

  // --- create a group / archive a chat ---
  // type "group" forces a group even for one participant. Resolves to the body with chatID.
  async function createGroup({ accountID, participantIDs, type = 'group', title, messageText } = {}) {
    if (!accountID || !Array.isArray(participantIDs) || !participantIDs.length) return null;
    return postChat('/v1/chats', { accountID, participantIDs, type, title, messageText }, `createGroup [${accountID}]`);
  }
  // A POST that creates a chat. The asynchronous 404 "Chat not found: <id>" counts as success
  // once <id> syncs. Failure: logged, null.
  async function postChat(path, body, what) {
    await beeperRestartOver();
    try {
      const res = await fetch(baseUrl + path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.ok) return text ? JSON.parse(text) : null;
      let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
      const asyncId = (res.status === 404 && parsed?.code === 'NOT_FOUND')
        ? (/Chat not found:\s*(\S+)/.exec(String(parsed.message ?? ''))?.[1] ?? null)
        : null;
      if (!asyncId) { onLog(`beeper: ${what} failed — ${res.status} ${text.slice(0, 200)}`); return null; }
      // The chat is created; wait for it to sync.
      for (let i = 1; i <= CREATE_GROUP_POLL_ATTEMPTS; i++) {
        const info = await chatInfo(asyncId, { refresh: true });   // raw non-null means the GET succeeded
        if (info?.raw) { onLog(`beeper: ${what} async-created — ${asyncId} synced after ${i} GET(s)`); return { success: true, chatID: asyncId }; }
        if (i < CREATE_GROUP_POLL_ATTEMPTS) await sleep(CREATE_GROUP_POLL_MS);
      }
      onLog(`beeper: ${what} — POST 404 NOT_FOUND ${asyncId} but it never synced after ${CREATE_GROUP_POLL_ATTEMPTS} GETs`);
      return null;
    }
    catch (e) { onLog(`beeper: ${what} failed — ${e?.message ?? e}`); return null; }
  }
  // The app's New chat: accounts, a contact search, and a 1:1 reused or made with no message. The reads throw.
  const listAccounts = async () => { const a = await api('GET', '/v1/accounts'); return Array.isArray(a) ? a : []; };
  const searchContacts = async (accountID, query) => (await api('GET', `/v1/accounts/${encodeURIComponent(accountID)}/contacts?query=${encodeURIComponent(query)}`))?.items ?? [];
  const startChat = (accountID, user) => postChat('/v1/chats/start', { accountID, user }, `startChat [${String(accountID).split('.')[0]}]`);
  // Archives by default (used by /end).
  async function archiveChat(chatID, { archived = true } = {}) {
    if (!chatID) return false;
    try { await api('POST', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/archive`, { archived }); return true; }
    catch (e) { onLog(`beeper: archive failed [${chatID}] — ${e?.message ?? e}`); return false; }
  }

  // --- reactions / media send ---
  // Noted before the call: the echo can land before the POST returns. An echo of these is own output.
  const _placed = createOwnPlacements({ ttlMs: ownReactionTtlMs, cap: ownReactionCap });
  // own: false = the operator's own mark, heard back as theirs.
  async function sendReaction(chatIDOrName, messageID, reactionKey, { own = true } = {}) {
    const chatID = await resolveChatId(chatIDOrName);
    if (!chatID || !messageID || !reactionKey) { onLog(`beeper: reaction DROPPED — chat=${JSON.stringify(chatIDOrName)} resolved=${chatID} msg=${messageID} key=${JSON.stringify(reactionKey)}`); return false; }
    if (own) _placed.note(chatID, messageID, reactionKey);
    try { await api('POST', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages/${encodeURIComponent(messageID)}/reactions`, { reactionKey: String(reactionKey) }); return true; }
    catch (e) { if (own) _placed.forget(chatID, messageID, reactionKey); onLog(`beeper: reaction failed [${chatID}/${messageID}] — ${e?.message ?? e}`); return false; }
  }
  // Removes the 🎧 mark (via the port's `unreact`; no model can delete). Failure is false, never a throw.
  async function removeReaction(chatIDOrName, messageID, reactionKey, { own = true } = {}) {
    const chatID = await resolveChatId(chatIDOrName);
    if (!chatID || !messageID || !reactionKey) { onLog(`beeper: un-reaction DROPPED — chat=${JSON.stringify(chatIDOrName)} resolved=${chatID} msg=${messageID} key=${JSON.stringify(reactionKey)}`); return false; }
    if (own) _placed.note(chatID, messageID, reactionKey, true);
    try { await api('DELETE', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages/${encodeURIComponent(messageID)}/reactions/${encodeURIComponent(reactionKey)}`); return true; }
    catch (e) { if (own) _placed.forget(chatID, messageID, reactionKey, true); onLog(`beeper: un-reaction failed [${chatID}/${messageID}] — ${e?.message ?? e}`); return false; }
  }
  // The keys of this install's own reactions on a message; null when it cannot be told.
  async function ownReactions(chatID, messageID) {
    if (!isChatId(chatID) || !messageID) return null;
    await _startupReady;
    const ids = new Set(_selfIdentities.map(idKey).filter(Boolean));
    if (!ids.size) return null;
    try {
      const m = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages/${encodeURIComponent(messageID)}`);
      const keys = [];
      for (const r of Array.isArray(m?.reactions) ? m.reactions : []) {
        if (r?.reactionKey && await isOneOf(chatID, idKey(r.participantID), ids)) keys.push(String(r.reactionKey));
      }
      return keys;
    } catch (e) { onLog(`beeper: could not read the reactions on [${chatID}/${messageID}] — ${e?.message ?? e}`); return null; }
  }
  // Beeper's attachment `type`, from the mimeType.
  function attachmentType(mime) {
    const m = String(mime ?? '').toLowerCase();
    if (m === 'image/gif') return 'gif';
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    return 'file';
  }
  // The upload needs a Content-Type: an untyped Blob arrives as a generic file, so a voice reply
  // would not be playable.
  const EXT_MIME = {
    '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  };
  function mimeTypeFor(filePath) {
    const ext = String(filePath).slice(String(filePath).lastIndexOf('.')).toLowerCase();
    return EXT_MIME[ext] || 'application/octet-stream';
  }
  // Multipart upload of a local file → { uploadID, … }. Not api(), which is JSON only. Throws on non-2xx.
  async function uploadAsset(filePath) {
    const buf = await readFile(filePath);
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mimeTypeFor(filePath) }), basename(filePath));
    await beeperRestartOver();
    const res = await fetch(baseUrl + '/v1/assets/upload', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    if (!res.ok) throw new Error(`POST /v1/assets/upload → ${res.status} ${(await res.text()).slice(0, 200)}`);
    const t = await res.text();
    return t ? JSON.parse(t) : null;
  }
  async function sendMedia(chatIDOrName, filePath, { caption = null, replyTo = null, own = true, document = false } = {}) {
    const chatID = await resolveChatId(chatIDOrName);
    if (!chatID || !filePath) {
      onLog(`beeper: media DROPPED — chat=${JSON.stringify(chatIDOrName)} resolved=${chatID} file=${JSON.stringify(filePath)}`);
      noteSendFailure(chatIDOrName, !chatID ? `no chat named ${JSON.stringify(String(chatIDOrName ?? ''))}` : 'no file');
      return false;
    }
    try {
      const up = await uploadAsset(filePath);
      if (!up?.uploadID) { onLog(`beeper: media upload returned no uploadID [${filePath}]`); noteSendFailure(chatID, 'the upload returned no uploadID'); return false; }
      // Captions get the same mention conversion, for body and match text alike.
      const captionText = caption ? await rosterNamesAsMentions(caption, chatID) : null;
      const body = { attachment: { uploadID: up.uploadID, type: document ? 'file' : attachmentType(up.mimeType), ...(up.mimeType ? { mimeType: up.mimeType } : {}), ...(up.fileName ? { fileName: up.fileName } : {}) } };
      if (captionText) body.text = captionText;
      if (replyTo) body.replyToMessageID = String(replyTo);
      // Matched by caption, else by file name: without a confirmed id our own echo re-enters
      // dispatch as a new message.
      const { r, confirmedId } = await postAndConfirm(chatID, body, captionText, { matchFileName: caption ? null : up.fileName, own });
      onLog(`beeper: media sent [${chatID}] ${basename(filePath)} (${up.mimeType || 'unknown'})`);
      // An audio echo can come back with another id and no node frame, so its bytes' hash is
      // remembered too.
      if (own && mimeTypeFor(filePath).startsWith('audio/')) {
        try { rememberSent(sha256Hex(await readFile(filePath)), chatID); }
        catch (e) { onLog(`beeper: could not key own voice send for echo suppression [${chatID}/${filePath}] — ${e?.message ?? e}`); }
      }
      _sendFailures.delete(chatID);
      return { ok: true, chatId: chatID, pendingMessageID: r?.pendingMessageID, confirmedId };
    } catch (e) { onLog(`beeper: media send failed [${chatID}/${filePath}] — ${e?.message ?? e}`); noteSendFailure(chatID, e?.message ?? String(e)); return false; }
  }
  // The confirmed id of a message we just sent: poll the recent list and take the newest match
  // (isSender not false). Beeper round-trips text lossily (code fences, auto-linked domains), so
  // both sides are normalised. `afterId` is the pre-send floor: without it a poll that races the
  // upsert returns an older identical message.
  const _matchKey = (s) => _normEcho(
    String(s ?? '').replace(/`+/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'),
  );
  async function resolveSentMessageId(chatID, text, { tries = 6, delayMs = 500, afterId = null, matchFileName = null } = {}) {
    // Captionless media is matched by the upload's fileName.
    const want = matchFileName ? null : _matchKey(text);
    if (!chatID || (!want && !matchFileName)) return null;
    for (let i = 0; i < tries; i++) {
      try {
        const r = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages?limit=25`);
        const items = Array.isArray(r?.items) ? r.items : [];
        let best = null;
        for (const m of items) {
          if (!m?.id) continue;
          if (m.isSender === false) continue;   // not our send (absent is tolerated)
          // At or below the floor it predates our send (ids are per-chat sequence numbers).
          if (afterId != null && newerMsgId(afterId, m.id) === afterId) continue;
          if (matchFileName) {
            if (!Array.isArray(m.attachments) || !m.attachments.some((a) => a?.fileName === matchFileName)) continue;
          } else if (_matchKey(htmlToMarkdown(m.text) || m.text || '') !== want) continue;
          best = newerMsgId(best, m.id);
        }
        if (best != null) return best;
      } catch { /* retry */ }
      await new Promise((res) => setTimeout(res, delayMs));
    }
    return null;
  }
  // A chat's recent messages, raw: the mouth link re-keys them to find its copy.
  async function listMessagesRaw(chatIDOrName, { limit = 50 } = {}) {
    const chatID = await resolveChatId(chatIDOrName);
    if (!chatID) return [];
    try {
      const r = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages?limit=${Number(limit) || 50}`);
      return Array.isArray(r?.items) ? r.items : [];
    } catch (e) { onLog(`beeper: could not list the messages of ${chatID} — ${e?.message ?? e}`); return []; }
  }

  // Recent raw arrivals per chat, so a mouth can name its copy of a message the ear just heard
  // (boot ownCopy) without listing the chat, or wait for it. Fed by the WS before dispatch.
  const ARRIVALS_PER_CHAT = 30, ARRIVAL_CHATS = 300;
  const _arrivals = new Map();         // chatID -> raw entries, oldest first
  const _arrivalWaiters = new Set();   // { chatID, test, done }
  function noteArrival(msg) {
    const chatID = msg?.chatID;
    if (!chatID || msg.id == null || msg.type === 'REACTION') return;
    const list = (_arrivals.get(chatID) ?? []).filter((m) => String(m.id) !== String(msg.id));
    list.push(msg);
    if (list.length > ARRIVALS_PER_CHAT) list.shift();
    _arrivals.delete(chatID);
    _arrivals.set(chatID, list);
    _capMap(_arrivals, ARRIVAL_CHATS);
    for (const w of [..._arrivalWaiters]) if ((w.chatID == null || w.chatID === chatID) && w.test(msg)) w.done(msg);
  }
  // The next arrival in `chatId` (null: in any chat) that passes `test`, or null after `ms`.
  function awaitMessage(chatId, test, ms) {
    return new Promise((resolve) => {
      let timer = null;
      const w = { chatID: chatId == null ? null : shortChatId(chatId), test, done: (m) => { clearTimeout(timer); _arrivalWaiters.delete(w); resolve(m); } };
      _arrivalWaiters.add(w);
      timer = setTimeout(() => w.done(null), ms);
      timer.unref?.();
    });
  }

  // The newest id in the chat, the floor for resolveSentMessageId; null = no floor.
  async function newestChatMsgId(chatID) {
    try {
      const r = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages?limit=25`);
      let newest = null;
      for (const m of (Array.isArray(r?.items) ? r.items : [])) if (m?.id != null) newest = newerMsgId(newest, m.id);
      return newest;
    } catch { return null; }
  }

  // Does a reply to this note already carry a matching transcript (word-set overlap)? Asked before
  // posting the 👂 and again when a held one fires. Errors count as not covered: a rare double 👂
  // beats a missed one.
  async function noteCovered(chatID, noteId, myTranscript) {
    try {
      const r = await api('GET', `/v1/chats/${encodeURIComponent(fullChatId(chatID))}/messages?limit=50`);
      const items = Array.isArray(r?.items) ? r.items : [];
      const mine = normalizeTokens(myTranscript);
      for (const m of items) {
        const rid = m?.linkedMessageID ?? m?.replyToMessageID ?? m?.quotedMessageID ?? null;
        if (rid == null || String(rid) !== String(noteId)) continue;
        if (similarity(normalizeTokens(htmlToMarkdown(m.text) || ''), mine) >= coverageThreshold) return true;
      }
      return false;
    } catch (e) {
      onLog(`beeper: noteCovered(${noteId}) failed — ${e?.message ?? e} (fail-open → not covered)`);
      return false;
    }
  }

  // --- reactions ---
  // A reaction arrives as a bare type:'REACTION' event with no emoji, and as a re-upsert of the
  // target carrying reactions[]; we read the latter. A message's first sighting only records a
  // baseline, so a reconnect re-sync replays nothing.
  const _idToName = new Map();         // senderID -> last-seen senderName (reactor naming)
  const _seenReactions = new Map();    // msgId -> Set of `${reactor}\u0000${emoji}`
  const _seenText = new Map();         // msgId -> last cleaned text (edit detection, baseline-on-first-sight)
  const REACTION_CAP = 4000;
  function _capMap(m, cap) { while (m.size > cap) m.delete(m.keys().next().value); }

  // The sender's display name, never the operator's saved contact label (senderName for a saved
  // contact), which would leak private notes into transcripts and replies. In order: the owner's
  // account fullName (own messages only, not node config), the pushed name, a phone number or
  // Matrix localpart from the id, the raw id. The chat title keeps the saved label.
  function fallbackSenderId(msg) {
    const id = String(msg?.senderID ?? '');
    const wa = /^@whatsapp_(\d{6,15}):/i.exec(id);
    if (wa) return `+${wa[1]}`;
    const mx = /^@([^:]+):[^:]+$/.exec(id);
    if (mx) return mx[1];
    return id || null;
  }
  // A `@whatsapp_lid-` sender is unsaved, so its senderName is the person's own push name.
  function lidPushName(msg) {
    return /^@whatsapp_lid-/i.test(String(msg?.senderID ?? '')) ? (msg?.senderName || null) : null;
  }
  function ownerName(accountID) { return _ownerNameByAccount.get(String(accountID ?? '').toLowerCase()) || null; }
  function senderDisplay(msg) {
    return (msg?.isSender && ownerName(msg?.accountID))
      || msg?.senderPushName || msg?.pushName || lidPushName(msg) || fallbackSenderId(msg);
  }

  function _reactorName(id, network) {
    if (!id) return 'someone';
    if (isAllowedUser(id, network) && userName) return userName;   // the owner → configured name
    return _idToName.get(id) || id;
  }
  // The reactions added since the message was last seen (none on first sight).
  function _freshReactions(msg) {
    if (msg.type === 'REACTION') return [];   // bare event carries no emoji — skip
    if (!msg.id) return [];
    const msgId = msgKeyOf(msg.chatID, msg.id);   // chat-qualified: Beeper ids are per-chat
    const list = Array.isArray(msg.reactions) ? msg.reactions : [];
    const cur = new Set();
    for (const r of list) {
      const reactor = r?.participantID || r?.id;
      const emoji = (typeof r?.reactionKey === 'string' && r.reactionKey) || null;
      if (reactor && emoji) cur.add(`${reactor}\u0000${emoji}`);
    }
    const first = !_seenReactions.has(msgId);
    const prev = _seenReactions.get(msgId) || new Set();
    _seenReactions.set(msgId, cur);
    _capMap(_seenReactions, REACTION_CAP);
    if (first) return [];   // baseline — record, never surface (don't replay)
    for (const key of prev) if (!cur.has(key)) _placed.take(msg.chatID, msg.id, key.split('\u0000')[1], true);   // a removal we placed: its echo is spent
    const fresh = [];
    for (const key of cur) if (!prev.has(key)) { const [reactor, emoji] = key.split('\u0000'); fresh.push({ reactor, emoji }); }
    return fresh;
  }
  // Each new reaction by a person goes to onIncoming with isReaction: true.
  async function _maybeEmitReactions(msg) {
    const fresh = _freshReactions(msg);
    if (!fresh.length) return;
    const info = await chatInfo(msg.chatID);
    const network = msg.accountID || info.accountID || 'whatsapp';   // origin network (Beeper accountID); default 'whatsapp'
    const target = htmlToMarkdown(msg.text) || '';
    // The frame on the target names its author, not the reactor.
    const snippet = stripNodeSignature(target);
    const replyToNode = decodeNodeSignature(target);
    const replyToBeing = replyToNode === String(nodeName).trim() ? decodeBeingSignature(target) : null;
    const replyToBot = wasSentByUs(msg.chatID, msg.id) || !!replyToBeing;
    // Ours = an account a being speaks through, the ear's excepted; its reactions are output,
    // never input.
    const ear = new Set((await earIdentities()).map(idKey));
    const ours = new Set(((await speakingIdentities()) ?? []).map(idKey).filter((k) => k && !ear.has(k)));
    for (const { reactor, emoji } of fresh) {
      const name = _reactorName(reactor, network);
      if (_placed.take(msg.chatID, msg.id, emoji)) {
        onLog(`beeper: reaction ${emoji} by ${name} → #${msg.id} [${info.title}] — placed by this node — dropped`);
        continue;
      }
      if (ours.size > 0 && await isOneOf(msg.chatID, idKey(reactor), ours)) {
        onLog(`beeper: reaction ${emoji} by ${name} → #${msg.id} [${info.title}] — a mouth's own — dropped`);
        continue;
      }
      const body = reactionAction({ emoji, targetId: shownId(msg.chatID, msg.id), snippet });
      onLog(`beeper: reaction ${emoji} by ${name} → #${msg.id} [${info.title}]`);
      const from = {
        chatId: msg.chatID, chatName: info.title,
        chatType: info.type === 'group' ? 'group' : 'private',
        network,
        userId: reactor, username: undefined, firstName: name, senderName: name,
        isSender: false, authorized: isAllowedUser(reactor, network),
        atEStart: false, atEAnywhere: false, replyToBot, replyToBeing, replyToNode,
        isReaction: true, isTranscriptFromVoice: false,
        msgKey: msg.id || null,   // the reacted-to message id
      };
      try { await onIncoming?.(body, from); }
      catch (e) { onLog(`beeper: reaction onIncoming threw — ${e?.message ?? e}`); }
    }
  }

  // An edit re-upserts the message with new text: emit a stage direction, keeping the original.
  // First sight is only a baseline.
  async function _maybeEmitEdits(msg) {
    if (!msg?.id || msg.type === 'REACTION' || msg.isDeleted === true) return;   // deletions are _maybeEmitDeletion's
    const key = msgKeyOf(msg.chatID, msg.id);
    const cur = htmlToMarkdown(msg.text) || '';
    // Our own stream edits advance the baseline but are never surfaced.
    if (_ourStreamIds.has(key)) { _seenText.set(key, cur); return; }
    if (!_seenText.has(key)) { _seenText.set(key, cur); _capMap(_seenText, REACTION_CAP); return; }
    const prev = _seenText.get(key);
    const body = editAction({ targetId: shownId(msg.chatID, msg.id), oldText: prev, newText: cur });
    // A peer node's stream frame is transient: the baseline stays at the last settled text, so
    // the settle frame diffs against that.
    if (!isLiveStreamFrame(body)) { _seenText.set(key, cur); _capMap(_seenText, REACTION_CAP); }
    if (!cur || prev === cur) return;   // empty / unchanged → not an edit
    // The mesh router may consume an edit of a relayed reply.
    if (onMessageEdit) {
      try { if (await onMessageEdit(msg.chatID, msg.id, cur, prev)) return; }
      catch (e) { onLog(`beeper: onMessageEdit threw — ${e?.message ?? e}`); }
    }
    // A live stream frame is not a message (it would wake turns and count against the loop
    // guard). Suppressed below the mesh hook, which still streams the frames home.
    if (isLiveStreamFrame(body)) return;
    const info = await chatInfo(msg.chatID);
    const network = msg.accountID || info.accountID || 'whatsapp';
    const editor = senderDisplay(msg) || _idToName.get(msg.senderID) || 'someone';
    onLog(`beeper: edit #${msg.id} by ${editor} [${info.title}]: ${JSON.stringify(prev.slice(0, 40))} → ${JSON.stringify(cur.slice(0, 40))}`);
    const from = {
      chatId: msg.chatID, chatName: info.title,
      chatType: info.type === 'group' ? 'group' : 'private',
      network,
      userId: msg.senderID || msg.chatID, username: editor,   // never the saved contact label
      firstName: editor, senderName: editor,
      isSender: !!msg.isSender, authorized: !!msg.isSender || isAllowedUser(msg.senderID, network),
      atEStart: false, atEAnywhere: false, replyToBot: false,
      isReaction: false, isStageDirection: true, isTranscriptFromVoice: false,
      msgKey: msg.id || null,
    };
    try { await onIncoming?.(body, from); }
    catch (e) { onLog(`beeper: edit onIncoming threw — ${e?.message ?? e}`); }
  }

  // "Delete for everyone" re-upserts the same id with isDeleted and no text (message.deleted only
  // means removal from Beeper's local store). Said once per message ever, marked before any await.
  // A message never recorded here is skipped. The quote is the last text seen, gone after restart.
  async function _maybeEmitDeletion(msg) {
    if (!msg?.id || msg.type === 'REACTION' || msg.isDeleted !== true) return;
    const key = msgKeyOf(msg.chatID, msg.id);
    const deleted = `${msg.id}|deleted`;
    if (_processedIds.has(msgKeyOf(msg.chatID, deleted))) return;
    markProcessed(msg.chatID, deleted);
    if (!_seenText.has(key) && !_processedIds.has(key)) return;
    const info = await chatInfo(msg.chatID);
    const network = msg.accountID || info.accountID || 'whatsapp';
    const author = senderDisplay(msg) || _idToName.get(msg.senderID) || 'someone';
    onLog(`beeper: deletion #${msg.id} by ${author} [${info.title}]`);
    const from = {
      chatId: msg.chatID, chatName: info.title,
      chatType: info.type === 'group' ? 'group' : 'private',
      network,
      userId: msg.senderID || msg.chatID, username: author,   // never the saved contact label
      firstName: author, senderName: author,
      isSender: !!msg.isSender, authorized: !!msg.isSender || isAllowedUser(msg.senderID, network),
      atEStart: false, atEAnywhere: false, replyToBot: false,
      isReaction: false, isStageDirection: true, isTranscriptFromVoice: false,
      msgKey: msg.id || null,
    };
    try { await onIncoming?.(deletionAction({ targetId: shownId(msg.chatID, msg.id), snippet: stripNodeSignature(_seenText.get(key) ?? '') }), from); }
    catch (e) { onLog(`beeper: deletion onIncoming threw — ${e?.message ?? e}`); }
  }

  // Transcriptions are serialised on one key (whisper has a single slot), off the dispatch path,
  // so no other message waits; a text can therefore overtake an earlier voice note.
  const _transcribing = makeSerialByKey();

  const _botDeferred = new Set();   // chats already logged as deferring to the bot
  // --- dispatch one incoming message ---
  async function dispatchMessage(msg) {
    const chatID = msg.chatID;
    // Fail closed: with a network scope, an unknown accountID is dropped. Prefix match covers
    // account-instance ids ('whatsappgo_2'). First, so reactions and edits are dropped too.
    if (networks && networks.length) {
      const scoped = msg.accountID || (await chatInfo(chatID)).accountID;
      if (!scoped) { onLog(`beeper: DROP [${chatID}] — accountID unknown with network scope ${JSON.stringify(networks)} active (fail-closed)`); return; }
      if (!networks.some(n => String(scoped).toLowerCase().startsWith(String(n).toLowerCase()))) return;
    }
    // The same Telegram message arrives through the bot limb too; that copy wins. Bot or roster
    // unknown: hear it.
    if (telegramBot) {
      const bot = telegramBot();
      const acct = bot && (msg.accountID || (await chatInfo(chatID)).accountID);
      if (acct && /^telegram/i.test(acct)) {
        let info = await chatInfo(chatID);
        if (info.type !== 'single' && Date.now() - (info.at ?? 0) >= PARTICIPANTS_TTL_MS) info = await chatInfo(chatID, { refresh: true });
        if (rosterHasTelegramBot(info.raw, bot) === true) {
          const botId = String(msg.senderID ?? '').match(/^@telegram_(\d+):/)?.[1];
          const ms = _msgTimestampMs(msg);   // a friend's bot may be heard only here (limbs.telegram.<c>.friends), so the limb decides whose post this is
          if (botId && ms != null && !msg.isDeleted) telegramFriendPost?.({ botId, chat: chatID, id: msg.id, name: senderDisplay(msg), title: info.title, dateS: Math.floor(ms / 1000), text: htmlToMarkdown(msg.text).trim(), files: friendFiles(msg) });
          if (!_botDeferred.has(chatID)) { _botDeferred.add(chatID); onLog(`beeper: Telegram chat [${info.title}] has this node's bot @${bot.username} — its copy via the bot limb is the one heard; Beeper's is dropped (once per chat)`); }
          return;
        }
      }
    }
    // Reactor names (reactions carry only an id), stored in the leak-safe form.
    { const sn = senderDisplay(msg); if (msg.senderID && sn) _idToName.set(msg.senderID, sn); }
    msgIds?.assign(chatID, msg.id, _msgTimestampMs(msg));   // first: reactions and edits below name it by its display id
    // Before dedup: these ride a re-upsert of a message that may be our own or already processed.
    await _maybeEmitReactions(msg);
    await _maybeEmitEdits(msg);
    await _maybeEmitDeletion(msg);
    if (msg.type === 'REACTION') return;   // bare reaction event, no body
    // Wait for in-flight sends here to confirm their ids, so the check below is exact.
    await _awaitSends(chatID);
    // Own output (sent by a mouth identity, the ear excepted, or an id we sent) is not dropped,
    // which would block a same-node sibling's @mention: it is stamped `fromNode` so only the
    // author is not woken.
    const _ear = new Set((await earIdentities()).map(idKey));
    const _ours = new Set(((await speakingIdentities()) ?? []).map(idKey).filter((k) => k && !_ear.has(k)));
    const senderIsOurs = _ours.size > 0 && !!msg.senderID && await isOneOf(chatID, idKey(msg.senderID), _ours);
    const ownOutput = senderIsOurs || wasSentByUs(chatID, msg.id);
    // Beeper delivers HTML.
    let text = htmlToMarkdown(msg.text) || null, isVoice = false;
    // message.upserted re-fires on receipts and reactions: process each id once.
    if (msg.id) { if (_processedIds.has(msgKeyOf(chatID, msg.id))) return; markProcessed(chatID, msg.id); }
    // Before anything reads the body.
    if (text) text = await mouthMentionsAsAddresses(text, msg);

    const info = await chatInfo(chatID);
    const acct = msg.accountID || info.accountID;

    // Backlog (older than the cutoff) is transcript-logged, never dispatched; its voice notes are
    // saved, not transcribed. A resume from suspend moves the cutoff up (forward only) to the
    // resume less the wake window. Asked on arrival, as messages can beat the spine's tick.
    const resumed = resumedAt();
    if (resumed != null && resumed - WAKE_ANSWER_WINDOW_MS > backlogCutoffMs) {
      backlogCutoffMs = resumed - WAKE_ANSWER_WINDOW_MS;
      onLog(`beeper: backlog cutoff advanced to ${new Date(backlogCutoffMs).toISOString()} (woke ${new Date(resumed).toISOString()}, less the ${WAKE_ANSWER_WINDOW_MS / 60_000}-min wake window) — older messages are backfilled, never dispatched`);
    }
    const tsMs = _msgTimestampMs(msg);
    let isBacklog = false;
    if (tsMs == null) {
      if (!_warnedNoTimestamp) { _warnedNoTimestamp = true; onLog('beeper: message payload has no parseable timestamp — backlog gate INACTIVE (verify schema with tests-manual/beeper-ws-capture.mjs)'); }
    } else if (tsMs < backlogCutoffMs - holdGraceMs) {
      isBacklog = true;
      onLog(`beeper: backlog message [${info.title}] (${new Date(tsMs).toISOString()} < cutoff ${new Date(backlogCutoffMs).toISOString()}) — backfilled to transcript, not dispatched`);
    }
    // Also backlog: a chat first seen in a new-chat burst (flood-ban observeChat), and a group's
    // history from before this connection joined it. A 1:1 has no history to join.
    const entered = floodBan?.observeChat ? await floodBan.observeChat(acct || 'whatsapp', chatID, { chatName: info.title }) : null;
    if (entered?.held) {
      if (!isBacklog) onLog(`beeper: held [${info.title}] — first seen in a new-chat burst, backfilled to transcript, not dispatched`);
      isBacklog = true;
    } else if (!isBacklog && info.type === 'group' && entered?.since != null && tsMs != null && tsMs < entered.since - JOIN_GRACE_MS) {
      onLog(`beeper: backlog message [${info.title}] (${new Date(tsMs).toISOString()} is before this connection entered the chat) — backfilled to transcript, not dispatched`);
      isBacklog = true;
    }

    // Flood ban: a banned sender's media and text are dropped before anything is saved, as is the
    // message that trips it. Own output and backlog are exempt.
    if (floodBan && !isBacklog && !ownOutput && !isAllowedUser(msg.senderID || chatID, acct)) {   // allowed_users are never flood-banned
      const senderId = msg.senderID || chatID;
      if (floodBan.isBanned(acct, chatID, senderId)) return;   // muted: no save, no dispatch
      const isMediaMsg = Array.isArray(msg.attachments) && msg.attachments.length > 0
        && !(msg.type === 'VOICE' || msg.type === 'AUDIO');   // voice notes are transcribed, not counted as media
      const { justBanned } = floodBan.observe(acct, chatID, senderId, { isMedia: isMediaMsg, senderName: senderDisplay(msg), chatName: info.title });
      if (justBanned) return;   // this message tripped the ban
    }

    let _voiceAtt = null, _voicePath = null, _voicePending = null, _voiceListening = false;
    if ((msg.type === 'VOICE' || msg.type === 'AUDIO') && Array.isArray(msg.attachments) && msg.attachments.length) {
      // Audio from a mouth identity is a being's own reply coming back: drop before transcribing.
      if (senderIsOurs) { onLog(`beeper: own voice output re-entered [${info.title}] — dropped before transcription (source)`); return; }
      isVoice = true;
      const att = msg.attachments.find(a => a.isVoiceNote || a.type === 'audio') || msg.attachments[0];
      const path = await attachmentToLocalPath(att);
      _voiceAtt = att; _voicePath = path;
      if (path) {
        // The transcript reaches the model whenever the service is enabled; postsBack only gates the 👂.
        const svc = await resolveTranscriptionService(chatID);
        // The note's intake (🎧, transcription, 👂, its lines) is limb-intake.mjs.
        ({ text, pending: _voicePending, listening: _voiceListening } = await startVoiceNote({
          path, chatId: chatID, title: info.title, msgId: msg.id, tsMs, durationSec: att?.duration, backlog: isBacklog,
          author: senderDisplay(msg), muted: info.isMuted, operatorSent: () => !!msg.isSender || isAllowedUser(msg.senderID, acct),
          svc, echoPlan, echoMaxAgeMs, echoTimeoutMs, postsBackDelayMs, audioCfg, roomDirOf: roomDirOf && ((id, o) => roomDirOf(id, { ...o, network: acct })), transcribe, outboundFor, scheduler,
          // Same bytes sendMedia recorded (the echo can have a new id).
          ownEcho: (audioHash) => {
            if (!msg.id || !wasSentByUs(chatID, audioHash)) return false;
            onLog(`beeper: own voice reply re-entered [${info.title}] — recorded, prompts nobody`);
            rememberSent(msg.id, chatID);
            return true;
          },
          // The echo spends from the same rate budget as a reply.
          reply: (t) => echoGate(() => sendMessage(chatID, wrapEcho(echoTag, t), { replyToMessageID: msg.id })),
          // Stand down if a reply to this note already carries the transcript.
          checkCovered: (t) => noteCovered(chatID, msg.id, t),
          serial: _transcribing,
          onLog: (m) => onLog(`beeper: ${m}`),
        }));
      } else { text = VOICE_NOTE_PLACEHOLDER; }
    }

    // Every attachment is saved before the no-text return below. A note still being transcribed is
    // saved at the end, with its outcome as caption.
    const withMedia = async (body, voiceCaption) => {
      const saved = await persistMedia(msg, info, { voiceAtt: _voiceAtt, voicePath: _voicePath, voiceCaption, backlog: isBacklog });
      return withMediaLines(body, saved);
    };
    if (!_voicePending) text = await withMedia(text, null);

    if (text == null) return;   // nothing to route — no text, no announceable media

    // voiceWake: spoken aliases count only at the start of a voice transcript. The word sets are
    // this chat's, if its entry overrides them.
    const wake = (await wakeWordsIn(acct, chatID)) ?? { wakeWords, voiceWakeWords, replyWakeWords: replyWake };
    const st = mentionStatus(text || '', wake.wakeWords, { addressWithoutAt, voiceWake: isVoice ? wake.voiceWakeWords : undefined });
    // The quoted message is only an id. replyToBeing comes from the invisible node/being frame on
    // the quoted text, never its prose: beings speak through the mouth account and ids differ per
    // account, so we may not know the id as ours. Only this node's frame names one of our beings.
    // Looked up for backlog too: the spine asks whether it would have reached a being.
    const replyToId = msg.linkedMessageID ?? msg.replyToMessageID ?? msg.quotedMessageID ?? null;
    let replyToBeing = null;
    let replyToNode = null;   // the quoted frame's node, any node: the router addresses another node's post there
    if (replyToId) {
      const quoted = _seenText.get(msgKeyOf(chatID, replyToId))
        ?? (await listMessagesRaw(chatID)).find((m) => m?.id != null && String(m.id) === String(replyToId))?.text;
      replyToNode = decodeNodeSignature(quoted);
      if (replyToNode === String(nodeName).trim()) replyToBeing = decodeBeingSignature(quoted);
    }
    const replyToBot = !!(replyToId && wasSentByUs(chatID, replyToId)) || !!replyToBeing;

    // A bare name replying to a message: 👂 transcript / 🔊 reading / 👁 describe (limb-intake.mjs
    // readBack). Beeper's isSender alone is unreliable, hence isAllowedUser.
    {
      const r = await readBack({
        text, replyToId, replyToDisplayId: shownId(chatID, replyToId), ownerSent: () => !!msg.isSender || isAllowedUser(msg.senderID, acct), replyWake: wake.replyWakeWords,
        readTranscript, chatId: chatID, title: info.title, network: acct, msgId: msg.id,
        quoted: () => _seenText.get(msgKeyOf(chatID, replyToId)),
        send: sendMessage, sendMedia, editMessage, synthesize, voice,
        onLog: (m) => onLog(`beeper: ${m}`),
      });
      if (r.done) return;   // substitution replaces the @e→E routing for this message
      text = r.text;
    }
    const from = {
      chatId: chatID,                       // opaque Beeper room id (for send-back)
      // Unsigned own output carries no frame: stamp this node so it wakes nobody.
      ...(ownOutput ? { fromNode: nodeName, ownOutput: true } : {}),
      chatName: info.title,
      chatType: info.type === 'group' ? 'group' : 'private',
      network: acct || 'whatsapp',
      userId: msg.senderID || chatID,
      // All three through senderDisplay: the saved contact label must never leak.
      username: senderDisplay(msg) || undefined,
      firstName: senderDisplay(msg) || undefined,
      senderName: senderDisplay(msg),
      isSender: !!msg.isSender,
      // Operator authorisation (slash and lifecycle commands). The allowlist too, as Beeper's
      // isSender is unreliable. Never hardcode true.
      authorized: !!msg.isSender || isAllowedUser(msg.senderID, acct),
      atEStart: st.atEStart,
      atEAnywhere: st.atEAnywhere,
      backlog: isBacklog,                   // transcript only, never dispatched
      replyToBot,                           // a reply to a message we sent (wakes without @e)
      replyToId,                            // quoted message id (`↩#<id>`); null when not a reply
      replyToBeing,                         // this node's being from the quoted frame; the router addresses it
      replyToNode,                          // node in the quoted frame; null when unsigned
      isReaction: false,
      // a voice note's arrival has no transcript yet; its outcome line does
      isTranscriptFromVoice: isVoice && !_voicePending,
      // …and what a restart resumes it from (spine/background.mjs).
      ...(_voicePending ? { voiceLine: 'arrival', voicePath: _voicePath, voiceMedia: typeof onMedia === 'function' ? mediaMeta(msg, info, _voiceAtt, _voicePath, null) : null, voiceListening: _voiceListening } : {}),
      msgKey: msg.id || null,
      displayId: shownId(chatID, msg.id),   // the envelope's `#id`; msgKey stays the platform id for sends and reactions
      replyToDisplayId: replyToId ? shownId(chatID, replyToId) : null,
      // Identity across accounts: content hash plus the payload timestamp (not `from.ts`, this
      // node's receive clock).
      msgHash: crossAccountMsgKey(msg),
      msgTs: tsMs,
    };
    onLog(`beeper: incoming [${info.title}] ${msg.senderName}: ${JSON.stringify((text || '').slice(0, 60))} (atE=${st.atEAnywhere}${replyToBot ? ' replyToBot' : ''}${replyToBeing ? ` replyToBeing=${replyToBeing}` : ''}${replyToNode && !replyToBeing ? ` replyToNode=${replyToNode}` : ''}${replyToId ? ` ↩${replyToId}` : ''}${isVoice ? ' voice' : ''})`);
    // Not awaited: the spine owns per-conversation ordering, and awaiting the turn would hold up
    // every conversation behind it.
    const deliver = (body, f) => {
      try { Promise.resolve(onIncoming?.(body, f)).catch((e) => onLog(`beeper: onIncoming threw — ${e?.message ?? e}`)); }
      catch (e) { onLog(`beeper: onIncoming threw — ${e?.message ?? e}`); }
    };
    deliver(text, from);
    if (!_voicePending) return;
    // The note's second line, its transcription or why there is none, is the one that prompts.
    const { body, caption } = await _voicePending;
    const heard = await withMedia(body, caption);
    const vst = mentionStatus(heard, wake.wakeWords, { addressWithoutAt, voiceWake: wake.voiceWakeWords });
    onLog(`beeper: incoming [${info.title}] ${msg.senderName}: ${JSON.stringify(heard.slice(0, 60))} (atE=${vst.atEAnywhere} voice ↩#${msg.id ?? '?'})`);
    deliver(heard, { ...from, isTranscriptFromVoice: true, voiceLine: 'outcome', atEStart: vst.atEStart, atEAnywhere: vst.atEAnywhere });
  }

  // --- WebSocket afferent (subscribe '*', handle message.upserted) ---
  let ws = null, _stopped = false, _wsReady = false, _reconnectTimer = null;
  let _reconnectMs = RECONNECT_MIN_MS;   // backs off to RECONNECT_MAX_MS while Beeper is down
  let _refusedSince = null;

  async function judgeRefusal(status) {
    const since = (_refusedSince ??= Date.now());
    if (!onDeaf || _beeperRestart || Date.now() - since < deafAfterMs) return;
    if (status !== 404) {
      try { const j = await api('GET', '/v1/chats'); if ((j?.items ?? j ?? []).length) return; }
      catch { return; }   // the API does not answer either: another fault
    }
    if (_stopped || _refusedSince !== since) return;
    try { await onDeaf({ since, status, hold: setBeeperRestart }); }
    catch (e) { onLog(`beeper: onDeaf threw — ${e?.message ?? e}`); }
  }

  // --- ear probe (ear-probe.mjs): this limb feeds it inbound text and restarts by dropping the
  // socket, which the 'close' handler redials.
  const _timers = scheduler ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h) };
  const _earProbe = createEarProbe({
    everyMs: earProbeEveryMs,
    timeoutMs: earProbeTimeoutMs,
    scheduler: _timers,
    // Beeper delivers HTML; same normaliser as our own sends.
    normalize: (s) => normEchoText(htmlToMarkdown(s) || s || '').trim(),
    inject: (earProbeTelegram?.token && earProbeTelegram?.chatId)
      ? (text) => injectViaTelegram({ ...earProbeTelegram, text })
      : null,
    restart: () => { try { if (ws?.terminate) ws.terminate(); else ws?.close?.(); } catch { /* already gone */ } },
    paused: () => !!_beeperRestart,
    onLog: (m) => onLog(`beeper: ${m}`),
  });

  function connect() {
    if (_stopped || !token) return;
    ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    ws.on('open', () => onLog('beeper: WS open'));
    ws.on('message', (buf) => {
      let ev; try { ev = JSON.parse(buf.toString()); } catch { return; }
      if (ev.type === 'ready') {
        _wsReady = true;
        _refusedSince = null;
        _reconnectMs = RECONNECT_MIN_MS;
        onHeard();
        try { ws.send(JSON.stringify({ type: 'subscriptions.set', requestID: 'egpt', chatIDs: ['*'] })); onLog('beeper: subscribed to all chats'); }
        catch (e) { onLog(`beeper: subscribe failed — ${e?.message ?? e}`); }
        return;
      }
      if (ev.type === 'message.upserted' && Array.isArray(ev.entries)) {
        for (const entry of ev.entries) {
          if (!entry?.id) continue;
          // Short chatID from the moment it enters; entry.chatID wins over ev.chatID.
          const msg = { ...entry, chatID: shortChatId(entry.chatID ?? ev.chatID) };
          _earProbe.heard(msg.text);
          noteArrival(msg);
          // Never behind another message's transcription.
          dispatchMessage(msg).catch(e => onLog(`beeper: dispatch error — ${e?.message ?? e}`));
        }
      }
      // chat.upserted refreshes the cache. Keep the known accountID: the payload may omit it and
      // the network scope fails closed without one.
      if (ev.type === 'chat.upserted' && Array.isArray(ev.entries)) {
        for (const c of ev.entries) {
          if (!c?.id) continue;
          const id = shortChatId(c.id);
          const prev = _chatCache.get(id);
          // Keep the known roster when the upsert omits it, else membership turns unknown.
          const roster = participantKeys(c);
          _chatCache.set(id, {
            title: c.title || id, type: c.type || 'single', isMuted: !!c.isMuted, accountID: c.accountID ?? prev?.accountID ?? null,
            participants: roster ?? prev?.participants ?? null,
            at: roster ? Date.now() : (prev?.at ?? 0),
          });
          _knownChatIds.add(id);
        }
      }
      if (ev.type === 'error') onLog(`beeper: WS error event — ${JSON.stringify(ev).slice(0, 200)}`);
    });
    ws.on('close', () => {
      _wsReady = false;
      if (_stopped) return;
      if (_beeperRestart) { onLog('beeper: WS closed — Beeper is restarting for an update; redialling when it is back'); return; }
      onLog(`beeper: WS closed — reconnecting in ${Math.round(_reconnectMs / 1000)}s`);
      _reconnectTimer = setTimeout(redial, _reconnectMs);
      _reconnectMs = Math.min(_reconnectMs * 2, RECONNECT_MAX_MS);
    });
    ws.on('error', (e) => {
      onLog(`beeper: WS error — ${e?.message ?? e}`);
      const status = Number(/Unexpected server response: (\d+)/.exec(e?.message ?? '')?.[1]);
      if (status) void judgeRefusal(status);
      else if (e?.code === 'ECONNREFUSED') _refusedSince = null;
    });
  }
  // Beeper takes the first free port from 23373, so a restarted Desktop can move: look the
  // install up before dialling. Neither failure may stop the reconnect loop.
  async function rediscoverInstall() {
    try {
      const found = await rediscover?.();
      if (found?.baseUrl && found.baseUrl !== baseUrl) {
        onLog(`beeper: install moved — ${baseUrl} → ${found.baseUrl}`);
        baseUrl = found.baseUrl;
        wsUrl = found.wsUrl ?? wsUrl;
      }
    } catch (e) { onLog(`beeper: rediscovery failed (${e?.message ?? e}) — redialling the address we have`); }
  }
  async function redial() {
    if (_stopped) return;
    await rediscoverInstall();
    try { connect(); } catch (e) { onLog(`beeper: redial failed — ${e?.message ?? e}`); }
  }
  // Set around the update tool's Beeper restart (_beeperRestart above).
  async function setBeeperRestart(on) {
    if (on) {
      if (_beeperRestart) return;
      let end;
      _beeperRestart = { over: new Promise((r) => { end = r; }), end };
      if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
      _refusedSince = null;
      onLog('beeper: Beeper restarting for update — calls wait, no redial, no ear verdict');
      return;
    }
    const r = _beeperRestart;
    if (!r) return;
    if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
    _reconnectMs = RECONNECT_MIN_MS;
    await rediscoverInstall();   // before the waiting calls go: the port may have moved
    _beeperRestart = null;
    r.end();
    onLog('beeper: Beeper restart for update over — redialling now');
    if (!_wsReady && !_stopped) { try { connect(); } catch (e) { onLog(`beeper: redial failed — ${e?.message ?? e}`); } }
  }
  connect();

  return {
    chatId: null,
    // Settles when the startup /v1/accounts fetch has; never rejects or blocks start.
    startupReady: _startupReady,
    async send(text, { chatId, chatName, replyToMessageID = null, own = true } = {}) {
      return await sendMessage(chatId ?? chatName, text, { replyToMessageID, own });
    },
    // Posts a message and resolves its confirmed id (for a later edit). Null on failure.
    async sendAndGetId(text, { chatId, chatName } = {}) {
      const chatID = await resolveChatId(chatId ?? chatName);
      if (!chatID || !text) return null;
      const r = await sendMessage(chatID, text, {});   // resolves the confirmed id itself (pre-send floor included)
      if (!r) return null;
      return await r.confirmedId ?? null;
    },
    editMessage:   (chatId, messageId, text) => editMessage(chatId, messageId, text),
    createGroup:   (opts)                    => createGroup(opts),
    listAccounts, searchContacts, startChat,
    archiveChat:   (chatId, opts)            => archiveChat(chatId, opts),
    sendReaction:  (chatId, messageId, key)  => sendReaction(chatId, messageId, key),
    removeReaction: (chatId, messageId, key) => removeReaction(chatId, messageId, key),
    ownReactions:  (chatId, messageId)       => ownReactions(chatId, messageId),
    sendMedia:     (chatId, filePath, opts)  => sendMedia(chatId, filePath, opts),
    sendFailure:   (chatId)                  => _sendFailures.get(shortChatId(chatId)) ?? null,   // why the last send there failed; null once one lands
    wasSentByUs:   (chatId, messageId)       => wasSentByUs(chatId, messageId),
    listChats,
    // Raw payloads, for crossAccountChatKey.
    listChatsRaw,
    assetBytes,
    chatRaw: (chatId) => chatRaw(chatId),
    resolveUserIdByPhone: (phoneDigits, opts) => resolveUserIdByPhone(phoneDigits, opts),
    // A chat's messages, uncached, so the list cannot predate the message sought. [] on failure.
    listMessagesRaw: (chatId, opts) => listMessagesRaw(chatId, opts),
    // Arrivals seen here, with no GET; null = every chat.
    recentMessages: (chatId) => (chatId == null ? [..._arrivals.values()].flat() : [...(_arrivals.get(shortChatId(chatId)) ?? [])]),
    awaitMessage: (chatId, test, ms) => awaitMessage(chatId, test, ms),
    // true | false | null (unknown).
    chatHasParticipant: (chatId, identity) => chatHasParticipant(chatId, identity),
    // Every identifier this install answers to. [] when unknown: callers refuse rather than guess.
    selfIdentities: async () => { await _startupReady; return [..._selfIdentities]; },
    getChatName: (id) => _chatCache.get(shortChatId(id))?.title ?? null,
    getChatSlug: (id) => { const t = _chatCache.get(shortChatId(id))?.title; return t ? chatSlug(t) : null; },
    resolveChatId,
    // Stubs for transport features Beeper lacks.
    myJid: null,
    listEgptPinned: () => [],
    setEgptPin: (..._a) => { onLog('beeper: setEgptPin not supported on this transport (yet)'); return null; },
    // Posts a placeholder and edits it in place as the turn streams. Writes exactly the frame it is
    // handed (beeper-port adds the progress marker). The host skips its fallback send only when
    // `delivered`, so the handle exposes delivered and lastError.
    startStreamMessage(initialText, { chatId, chatName, persona, existingMsgId = null, replyToMessageID = null } = {}) {
      let latest = initialText, finished = false, cid = null, realId = null;
      let lastEditAt = 0, editTimer = null, pendingText = null, chain = Promise.resolve();
      const EDIT_MIN_MS = 400;   // debounce of live edits
      // confirmedId: a getter, as the id settles once `ready` resolves; callers thread replies to it.
      const handle = { delivered: false, lastError: null, get confirmedId() { return realId; } };
      const serial = (fn) => (chain = chain.then(fn, fn));   // never overlap PUTs (final edit wins)

      // Post and resolve `initialText`, not `latest`: update() overwrites `latest` before this
      // resolves, so the placeholder would never be found.
      const placeholder = initialText;
      const ready = (async () => {
        try {
          cid = await resolveChatId(chatId ?? chatName);
          if (!cid) { handle.lastError = 'no chat'; return; }
          if (existingMsgId) {
            // The caller already posted the placeholder.
            realId = existingMsgId;
            _ourStreamIds.add(msgKeyOf(cid, realId)); _capSet(_ourStreamIds, 200);
            return;
          }
          const r = await sendMessage(cid, placeholder, { replyToMessageID });
          if (!r) { handle.lastError = 'placeholder send failed'; return; }
          realId = await r.confirmedId;
          if (realId) {
            _ourStreamIds.add(msgKeyOf(cid, realId)); _capSet(_ourStreamIds, 200);
          } else { handle.lastError = 'could not resolve placeholder id'; onLog(`beeper: stream could not resolve placeholder id in ${cid} — edits will no-op (placeholder: ${JSON.stringify(String(placeholder).slice(0, 40))})`); }
        } catch (e) { handle.lastError = e?.message ?? String(e); }
      })();

      const applyEdit = (text) => serial(async () => {
        await ready;
        if (!cid || !realId) return false;
        rememberSent(realId, cid);   // our edit re-upserts this: keep it out of dispatch
        return editMessage(cid, realId, text);
      });

      handle.update = (t) => {
        if (finished || !t) return;
        latest = t; pendingText = t;
        const now = Date.now();
        if (now - lastEditAt >= EDIT_MIN_MS) { lastEditAt = now; applyEdit(t); }
        else if (!editTimer) {
          editTimer = setTimeout(() => { editTimer = null; lastEditAt = Date.now(); if (pendingText != null) applyEdit(pendingText); }, EDIT_MIN_MS - (now - lastEditAt));
        }
      };
      handle.finish = async (t) => {
        if (finished) return; finished = true;
        if (editTimer) { clearTimeout(editTimer); editTimer = null; }
        if (t) latest = t;
        await ready;
        if (cid && realId) {
          const ok = await applyEdit(latest);
          if (ok) handle.delivered = true; else handle.lastError = handle.lastError || 'final edit failed';
        }
        // Never delete: say so in place and leave `delivered` false so the spine sends afresh.
        if (!handle.delivered && cid && realId) {
          await applyEdit(`⚠️ could not deliver this reply${handle.lastError ? ` — ${handle.lastError}` : ''}`).catch(() => {});
        }
      };
      handle.fail = (e) => { finished = true; handle.lastError = e?.message ?? String(e); onLog(`beeper: stream fail — ${e?.message ?? e}`); };
      return handle;
    },
    isAlive: () => _wsReady,
    setBeeperRestart,
    stop: () => {
      _stopped = true;
      if (_reconnectTimer) clearTimeout(_reconnectTimer);
      _earProbe.stop();
      try { ws?.close(); } catch { /* closing */ }
    },
  };
}

// CLI smoke test: BEEPER_ACCESS_TOKEN=... node src/bridges/beeper.mjs
if (process.argv[1]?.endsWith('beeper.mjs')) {
  let media = {}, token = process.env.BEEPER_ACCESS_TOKEN;
  let transcribeCfg = null;
  try { const cfg = (await import('../tools/config-io.mjs')).readConfigSync(); media = cfg?.whatsapp?.media || {}; transcribeCfg = cfg?.transcription?.cli ?? cfg?.transcription?.whisper ?? cfg?.whatsapp?.media?.audio_transcribe ?? null; token = token || cfg?.beeper_token || cfg?.whatsapp?.beeper_token; } catch { /* ignore */ }
  startBeeperBridge({
    beeperToken: token,
    media,
    transcribeCfg,
    onLog: (m) => console.log('[beeper]', m),
    onIncoming: (text, from) => console.log('  INCOMING', JSON.stringify({ chat: from.chatName, sender: from.senderName, atE: from.atEAnywhere, voice: from.isTranscriptFromVoice, text: (text || '').slice(0, 80) })),
  }).then(() => console.log('beeper bridge running (Ctrl-C to stop) — send a WhatsApp message / voice note'));
}



