// Drives the real beeper bridge against a fake Beeper Desktop API (local
// HTTP + WS). Covers the hardening contract: room-service 👂 gating (posts_back),
// backlog gate, persisted dedup, fail-closed network scope, echo
// suppression.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
// A PRIVATE profile for this file. The ROOM RUNG is now ONE shared file
// (config/rooms.yaml), so files running in parallel against the suite's shared
// throwaway profile would race on it. egpt-home.mjs freezes EGPT_HOME at module
// load, so this must run BEFORE the imports — vi.hoisted is what does that.
const _PRIVATE_HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-beeper-bridge-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { startBeeperBridge, newerMsgId, transcriptionForNoteId, crossAccountMsgKey, LISTENING_REACTION } from '../src/bridges/beeper.mjs';
import { makeOutbound } from '../src/spine/sender.mjs';
import { createFloodBan } from '../src/flood-ban.mjs';
import { createMsgIdMap } from '../src/msg-id.mjs';
import { EGPT_HOME } from '../src/egpt-home.mjs';
import { encodeMesh } from '../src/mesh/relay.mjs';
import { surfaceOf, createIdentity } from '../src/spine/identity.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { createTranscript } from '../src/spine/transcript.mjs';
import { fromOtherNode } from '../src/spine/node-names.mjs';
import { encodeNodeSignature, stripNodeSignature } from '../src/node-signature.mjs';
import { hhmm } from '../src/dispatch-line.mjs';
import { replyAllowed } from '../src/auto-mode.mjs';
import { _resetPromotions, ECHO_MARKER } from '../src/incoming-media.mjs';
import { echoRank } from '../src/spine/echo-priority.mjs';
import { addressed, createRouter } from '../src/spine/router.mjs';
import { buildTranscriptionPipeline } from '../src/transcription-pipeline.mjs';
import { makeOutbound, createSender } from '../src/spine/sender.mjs';
import { boot, makePeerMouth } from '../src/spine/boot.mjs';
import { emptyState, ensureContact, patchContact } from '../src/conversations-state.mjs';
import { createBeeperBridgePort } from '../src/bridges/beeper-port.mjs';
import { shortChatId } from '../src/bridges/chat-id.mjs';
import { createCommands } from '../src/spine/commands.mjs';
import { createReplyActions } from '../src/spine/reply-actions.mjs';
import { superChannelAlive } from '../src/spine/gating.mjs';
import { startTranscriptorServer } from '../src/tools/transcriptor.mjs';
import { startSynthesizerServer } from '../src/tools/synthesizer.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const CHATS_PER_PAGE = 2;   // fake /v1/chats page size (live it's 25) — small so page 2 is readable

async function startFakeBeeper() {
  const posts = [];   // POSTs to /v1/chats/:id/messages — each records the CONFIRMED id it created
  let confirmedSeq = 1000;   // the per-chat sequence Beeper assigns; NEVER equal to the pending id
  const edits = [];   // PUTs to /v1/chats/:id/messages/:msgId (in-place stream edits)
  const deletes = [];   // DELETEs to /v1/chats/:id/messages/:msgId — must stay empty: nothing is ever deleted (operator 2026-10-27)
  const reactions = [];   // POSTs to /v1/chats/:id/messages/:msgId/reactions (E's react limb + the bridge's 🎧 ack)
  const unreactions = []; // DELETEs to /v1/chats/:id/messages/:msgId/reactions/:key (the 🎧 ack's own removal)
  // Fault injection for the 🎧 listening ack: a non-zero status makes the fake REFUSE that half of
  // the ack (it still records the attempt). A box where the react — or the un-react — 4xxs must
  // still transcribe the note; that is the whole 'best-effort, never fatal' clause.
  const reactOpts = { postStatus: 0, deleteStatus: 0 };
  const downloads = [], assets = new Map();   // POSTs to /v1/assets/download; mxc url -> reply (default: Beeper's checksum error)
  const uploads = [];     // POSTs to /v1/assets/upload (E's media limb)
  const createChats = []; // POSTs to /v1/chats (group create — operator's /join & /split)
  // Group create is ASYNCHRONOUS live: the POST 404s {code:"NOT_FOUND", message:"Chat not found:
  // <id>"} with the new chat's real id even on success, then a GET of it 200s once synced.
  // createChatOpts lets a test force that 404 (or a plain 500); status 0 ⇒ a normal 2xx create.
  const createChatOpts = { status: 0, body: '', chatID: '!created:beeper.local' };
  const chats = new Map();   // chatID -> chat info served by GET
  const messages = new Map();   // chatID -> recent-message list served by GET /messages (resolveSentMessageId)
  const accounts = [];        // GET /v1/accounts fixture — tests push {accountID, user:{fullName}} before startBridge()
  let msgListGets = 0;        // GET /messages polls served — lets a test choreograph the upsert race
  let accountsGets = 0;       // GET /v1/accounts calls served — lets a test wait for the startup fetch
  let chatListGets = 0;       // GET /v1/chats pages served — lets a test bound the cursor walk
  const chatGets = [];        // GET /v1/chats/:id served (chat info + the roster it carries) — lets a test prove the membership cache never re-asks
  // stuckCursor models a BROKEN server that re-serves page 1 forever with hasMore:true
  // (the cursor never advances) — the page walk must not spin on it.
  // unlisted: chats the GET answers but the list leaves out — a group Beeper does not list until it has a message.
  const chatsOpts = { stuckCursor: false, unlisted: new Set() };
  // accountsDelayMs models a SLOW /v1/accounts answer — what "under full parallel load"
  // does to the startup fetch. It is the deterministic stand-in for the load that used to
  // make this file race a sleep (see the startupReady test below).
  const serverOpts = { accountsDelayMs: 0 };
  // The EAR PROBE's out-of-band sender is Telegram's Bot API, NOT Beeper — so the fake plays
  // both, on one port, and the probe's `apiBase` points here. Anything landing in `telegram`
  // provably did not go through the Beeper limb (which records into `posts`).
  const telegram = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const tg = req.url.match(/^\/bot([^/]+)\/sendMessage$/);
      if (req.method === 'POST' && tg) {
        const parsed = JSON.parse(body);
        telegram.push({ token: tg[1], ...parsed });
        res.end(JSON.stringify({ ok: true, result: { message_id: telegram.length } }));
        return;
      }
      const react = req.url.match(/^\/v1\/chats\/([^/]+)\/messages\/([^/?]+)\/reactions$/);
      if (req.method === 'POST' && react) {
        reactions.push({ chatID: decodeURIComponent(react[1]), messageID: decodeURIComponent(react[2]), ...JSON.parse(body) });
        if (reactOpts.postStatus) { res.writeHead(reactOpts.postStatus); res.end(reactOpts.postBody ?? 'react refused'); return; }
        res.end(JSON.stringify({ success: true }));
        return;
      }
      // UN-REACT: DELETE /v1/chats/:c/messages/:id/reactions/:reactionKey — the removal half of the
      // bridge's 🎧 listening ack. Distinct from the message DELETE below (two extra path segments),
      // so the two routes never shadow each other.
      const unreact = req.url.match(/^\/v1\/chats\/([^/]+)\/messages\/([^/?]+)\/reactions\/([^/?]+)$/);
      if (req.method === 'DELETE' && unreact) {
        unreactions.push({ chatID: decodeURIComponent(unreact[1]), messageID: decodeURIComponent(unreact[2]), reactionKey: decodeURIComponent(unreact[3]) });
        if (reactOpts.deleteStatus) { res.writeHead(reactOpts.deleteStatus); res.end('un-react refused'); return; }
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/assets/download') {
        const url = JSON.parse(body).url;
        downloads.push(url);
        res.end(JSON.stringify(assets.get(url) ?? { error: 'Failed to download asset: Invalid checksum in media ID part' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/assets/upload') {
        uploads.push({ bytes: body.length });   // multipart body — we don't parse it, just confirm the call
        res.end(JSON.stringify({ uploadID: `up-${uploads.length}`, mimeType: 'image/png', fileName: 'blob.png', srcURL: 'file:///tmp/x' }));
        return;
      }
      // GROUP CREATE: POST /v1/chats (distinct from the message POST below — no /messages suffix).
      if (req.method === 'POST' && req.url === '/v1/chats') {
        createChats.push(JSON.parse(body || '{}'));
        if (createChatOpts.status) { res.statusCode = createChatOpts.status; res.end(createChatOpts.body || '{}'); return; }
        res.end(JSON.stringify({ success: true, chatID: createChatOpts.chatID }));
        return;
      }
      const post = req.url.match(/^\/v1\/chats\/([^/]+)\/messages$/);
      if (req.method === 'POST' && post) {
        // LIVE SHAPE (the whole point of this fake): the POST answers with ONLY a
        // pendingMessageID. Beeper then delivers that same message — over the WS AND
        // in the message list — under a DIFFERENT, CONFIRMED id. The two NEVER match,
        // so a bridge that remembers the PENDING id has no memory of what it sent.
        // The confirmed id is a numeric per-chat sequence, as verified live.
        const chatID = decodeURIComponent(post[1]);
        const parsed = JSON.parse(body);
        const confirmedID = `${(confirmedSeq += 10)}`;
        posts.push({ chatID, confirmedID, ...parsed });
        // …and the message becomes listable under that confirmed id (this is how the
        // bridge can learn it). A FUNCTION value means the test choreographs the list
        // itself (upsert-race models) — don't touch those.
        const cur = messages.get(chatID);
        if (typeof cur !== 'function') {
          const list = cur ?? [];
          // Mirrors the live API (verified 2026-08-10): a media POST's listed entry carries
          // its attachment under `attachments[].fileName` — what a captionless sendMedia
          // now matches on to resolve its own confirmed id (resolveSentMessageId).
          const entry = { id: confirmedID, text: parsed.text ?? '', isSender: true };
          if (parsed.attachment) entry.attachments = [{ fileName: parsed.attachment.fileName }];
          list.push(entry);
          messages.set(chatID, list);
        }
        res.end(JSON.stringify({ pendingMessageID: `pm-${posts.length}` }));
        return;
      }
      const put = req.url.match(/^\/v1\/chats\/([^/]+)\/messages\/([^/?]+)$/);
      if (req.method === 'PUT' && put) {
        const messageID = decodeURIComponent(put[2]);
        edits.push({ chatID: decodeURIComponent(put[1]), messageID, ...JSON.parse(body) });
        res.end('{}');
        return;
      }
      if (req.method === 'DELETE' && put) {
        deletes.push({ chatID: decodeURIComponent(put[1]), messageID: decodeURIComponent(put[2]) });
        res.end('{}');
        return;
      }
      // GET one message (ownReactions): served off the same recent-message list, 404 when absent.
      if (req.method === 'GET' && put) {
        const v = messages.get(decodeURIComponent(put[1]));
        const m = ((typeof v === 'function' ? v() : v) ?? []).find((x) => String(x?.id) === decodeURIComponent(put[2]));
        if (!m) { res.statusCode = 404; res.end('{}'); return; }
        res.end(JSON.stringify(m));
        return;
      }
      // Recent-message list (resolveSentMessageId polls it to confirm a sent id).
      // A FUNCTION value serves dynamically — lets a test model the live upsert
      // race (the just-POSTed message appearing only on a later poll).
      const msgList = req.url.match(/^\/v1\/chats\/([^/]+)\/messages(?:\?.*)?$/);
      if (req.method === 'GET' && msgList) {
        msgListGets += 1;
        try {
          const v = messages.get(decodeURIComponent(msgList[1]));
          res.end(JSON.stringify({ items: (typeof v === 'function' ? v() : v) ?? [] }));
        } catch (e) {
          // a throwing message-list function models a GET failure → noteCovered fails-open
          res.statusCode = 500; res.end(JSON.stringify({ error: String(e?.message ?? e) }));
        }
        return;
      }
      // LIVE SHAPE (verified against a running Beeper Desktop 2026-07-25): /v1/chats is
      // CURSOR-PAGINATED. A page answers { items, hasMore, oldestCursor, newestCursor },
      // ?limit is IGNORED (always one page), and the NEXT page is ?cursor=<the previous
      // page's oldestCursor>. Live that page is 25 items and the operator's account walked
      // 18 pages / 425 chats — so a single GET only ever sees the most-recently-active
      // slice. Page size here is CHATS_PER_PAGE (tiny) so a test can put a chat on page 2
      // readably; a fixture with ≤2 chats still gets exactly one page, hasMore:false —
      // identical to the old unpaginated fake.
      const chatList = req.url.match(/^\/v1\/chats(?:\?(.*))?$/);
      if (req.method === 'GET' && chatList) {
        chatListGets += 1;
        const all = [...chats.entries()].filter(([id]) => !chatsOpts.unlisted.has(id)).map(([id, c]) => ({ id, ...c }));
        const cursor = new URLSearchParams(chatList[1] ?? '').get('cursor');
        const start = (cursor && !chatsOpts.stuckCursor) ? all.findIndex((c) => c.id === cursor) + 1 : 0;
        const page = all.slice(start, start + CHATS_PER_PAGE);
        res.end(JSON.stringify({
          items: page,
          hasMore: chatsOpts.stuckCursor ? true : start + page.length < all.length,
          oldestCursor: page.length ? page[page.length - 1].id : null,
          newestCursor: page.length ? page[0].id : null,
        }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/accounts') {
        accountsGets += 1;
        const answer = () => res.end(JSON.stringify(accounts));
        if (serverOpts.accountsDelayMs > 0) setTimeout(answer, serverOpts.accountsDelayMs);
        else answer();
        return;
      }
      const get = req.url.match(/^\/v1\/chats\/([^/]+)$/);
      if (req.method === 'GET' && get) {
        const id = decodeURIComponent(get[1]);
        chatGets.push(id);   // the ONE chat-info round trip — counted so the membership cache/TTL is provable
        const c = chats.get(id);
        if (typeof c === 'function') { try { res.end(JSON.stringify(c())); } catch (e) { res.statusCode = e?.status ?? 500; res.end(JSON.stringify({ error: String(e?.message ?? e) })); } return; }
        res.end(JSON.stringify(c ?? { id, title: `Chat ${id}`, type: 'single', isMuted: false, accountID: 'whatsapp' }));
        return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await freeSafeHttpPort().then((p) => new Promise((r) => server.listen(p, '127.0.0.1', r)));
  const port = server.address().port;
  const wss = new WebSocketServer({ server, path: '/v1/ws' });
  const sockets = [];
  let subscribed = 0;
  let socketCloses = 0;   // sockets the CLIENT dropped — how the ear probe's redial is observed
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('close', () => { socketCloses += 1; });
    ws.on('message', (buf) => { try { if (JSON.parse(buf.toString()).type === 'subscriptions.set') subscribed += 1; } catch { /* noop */ } });
    ws.send(JSON.stringify({ type: 'ready' }));
  });
  return {
    port, posts, edits, deletes, reactions, unreactions, reactOpts, uploads, downloads, assets, createChats, createChatOpts, chats, messages, accounts, chatsOpts, serverOpts, telegram, chatGets,
    msgListGets: () => msgListGets,
    accountsGets: () => accountsGets,
    chatListGets: () => chatListGets,
    subscribed: () => subscribed,
    socketCloses: () => socketCloses,
    emit: (ev) => { for (const ws of sockets) ws.send(JSON.stringify(ev)); },
    // Drop the sockets WITHOUT taking the server down — a restarting Beeper Desktop seen from
    // the client side, which is the event the redial hangs off (see the install-moved test).
    dropSockets: () => { for (const ws of sockets) ws.terminate(); sockets.length = 0; },
    close: () => new Promise((r) => { for (const ws of sockets) ws.terminate(); wss.close(() => server.close(r)); }),
  };
}

// Post through the bridge and WAIT OUT its CONFIRMED-ID resolution before returning.
//
// THE WHOLE-FILE FLAKE (measured 2026-07-26): `bridge.send()` resolves when the POST returns;
// the CONFIRMED id lands one or more list polls later (resolveSentMessageId, up to 6 x 500ms).
// Dispatch of ANY message in that chat BLOCKS on that resolution (_awaitSends) — deliberately,
// so own-send suppression is id-exact rather than a text guess. Tests waited on
// `fake.posts.length` (or polled `wasSentByUs` on a 4s budget), which only proves the POST
// landed, and then emitted a message whose dispatch had to wait out the rest — racing vitest's
// 5s per-test budget. That is why this file failed under full parallel load with a DIFFERENT
// test each time and passed on every isolate-rerun. The bridge already hands back the promise;
// awaiting it is exact, and it leaves the send gate settled so nothing downstream has to wait.
const sendSettled = async (bridge, text, opts) => {
  const r = await bridge.send(text, opts);
  await r?.confirmedId;
  return r;
};

const waitFor = async (cond, ms = 10000) => {
  const t0 = Date.now();
  let v;
  while (!(v = cond())) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
  return v;   // the matched value, so a test can wait for the EXACT post/delete it then asserts on
};

// A fake clock for the Phase 3b promotion timers — injected as the bridge's `scheduler` so a
// rank>1 node's (rank-1)*echoTimeoutMs promotion elapses WITHOUT a real wait. Timers fire in
// deadline order as time advances; advance() fires the callbacks but doesn't await their async
// sends, so tests use waitFor(posts) after advancing.
function makeClock() {
  let seq = 0, now = 0;
  const timers = [];   // { id, fn, at }
  return {
    set(fn, ms) { const id = ++seq; timers.push({ id, fn, at: now + ms }); return { id, unref() {} }; },
    clear(h) { const i = timers.findIndex((t) => h && t.id === h.id); if (i >= 0) timers.splice(i, 1); },
    async advance(ms) {
      now += ms;
      let t;
      while ((t = timers.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)[0])) {
        timers.splice(timers.indexOf(t), 1);
        await t.fn();
      }
    },
    // The deadlines currently armed. Lets a test wait for an ASYNC path to have armed its
    // timer before advancing onto it — ordering, not a sleep (the ear-probe tests below).
    pending: () => timers.map((t) => t.at),
  };
}

// 2026-07-08: constructing the REAL bridge fires its internal onLog, which
// appendFileSync's every line to join(EGPT_HOME, 'config', 'logs', 'beeper.log'). With
// EGPT_HOME unset that IS the LIVE ~/.egpt log — a `vitest` run polluted it with these
// very fixtures (chat-1, Bea, "fake transcript"). tests/setup-egpt-home.mjs forces
// EGPT_HOME to a throwaway temp before this module's (hoisted) imports freeze _BEEPER_LOG;
// assert that precondition held, so this file fails LOUD if the suite isolation is dropped.
beforeAll(() => {
  expect(EGPT_HOME, 'EGPT_HOME must be an isolated temp — see tests/setup-egpt-home.mjs').not.toBe(join(homedir(), '.egpt'));
});

let fake, stateDir, bridges;
beforeEach(async () => {
  fake = await startFakeBeeper();
  stateDir = mkdtempSync(join(tmpdir(), 'egpt-beeper-'));
  bridges = [];
});
afterEach(async () => {
  for (const b of bridges) b.stop();
  await fake.close();
  rmSync(stateDir, { recursive: true, force: true });
  _resetPromotions();   // clear module-global promotion timers between tests
});

async function startBridge(extra = {}) {
  const incoming = [];
  const arrivals = [];   // a voice note's ARRIVAL line (2026-10-16) — a record that prompts nobody; `incoming` keeps what dispatches
  const media = [];
  const base = fake.subscribed();   // wait for THIS bridge's subscription, not a predecessor's
  const bridge = await startBeeperBridge({
    beeperToken: 'test-token',
    baseUrl: `http://127.0.0.1:${fake.port}`,
    wsUrl: `ws://127.0.0.1:${fake.port}/v1/ws`,
    stateDir,
    onIncoming: (text, from) => (from?.voiceLine === 'arrival' ? arrivals : incoming).push({ text, from }),
    onMedia: (m) => media.push(m),
    transcribe: async () => 'fake transcript',
    onLog: (m) => { if (/failed|DROPPED|error/i.test(m)) console.error('[BRIDGELOG]', m); },
    postsBackDelayMs: 0,   // tests assert the 👂 gate synchronously; debounce timing is covered in incoming-media.test.mjs
    wakeWords: EW,         // what boot hands a node whose beings answer to e/egpt (the bridge itself has no default)
    ...extra,
  });
  bridges.push(bridge);
  await waitFor(() => fake.subscribed() > base);
  // …and wait out the STARTUP FETCH too (GET /v1/accounts, fire-and-forget in the bridge so
  // a wedged Beeper can never block start). Without this every test body ran with that
  // request still in flight against this same in-process fake server, and any test that
  // depended on its result could only SLEEP and hope — a guess raced against vitest's 5s
  // per-test budget, which is what made this whole FILE flake under full parallel load.
  // One await here, and no test in the file races the bridge's own startup any more.
  await bridge.startupReady;
  return { bridge, incoming, arrivals, media };
}

// A local file standing in for an already-downloaded attachment (srcURL file://
// passes straight through attachmentToLocalPath — no /v1/assets/download call).
function fakeAttachment({ name = 'blob.bin', mimeType = '', isVoiceNote = false } = {}) {
  const p = join(stateDir, name);
  writeFileSync(p, 'fake-bytes');
  return { id: `att-${Math.random().toString(36).slice(2)}`, srcURL: pathToFileURL(p).href, fileName: name, mimeType, isVoiceNote };
}

// A VOICE NOTE’s attachment, with REAL BYTES on disk. The 👂 echo plan keys on the sha256 of the
// DOWNLOADED AUDIO (src/bridges/beeper.mjs), and a note whose audio cannot be READ is not echoed at
// all — so a fixture pointing at a path that does not exist exercises the REFUSAL, never the echo.
// Distinct `bytes` ⇒ a distinct key ⇒ a distinct HRW rank: that is how a test names one note over
// another. (Every echo test below rode `file:///tmp/note.ogg`, which exists on no machine.)
function voiceAtt(bytes = 'fake-ogg-bytes', name = `voice-${Math.random().toString(36).slice(2)}.ogg`) {
  const p = join(stateDir, name);
  writeFileSync(p, bytes);
  return { id: `a-${Math.random().toString(36).slice(2)}`, isVoiceNote: true, srcURL: pathToFileURL(p).href };
}

// Real Beeper chatIDs are Matrix room ids ('!xxx:beeper.local'); tests
// mirror that so the '!'-prefix fast path in name resolution is exercised
// the same way as production.
const CHAT = (n) => `!${n}:beeper.local`;
const EW = ['e', 'egpt'];   // a node's wake set, as boot passes it (the bridge has no default)
const liveMsg = (over = {}) => ({
  id: `m-${Math.random().toString(36).slice(2)}`,
  chatID: CHAT('chat-1'),
  text: 'hola',
  senderName: 'An',
  isSender: true,
  timestamp: Date.now(),
  ...over,
});

describe('beeper bridge', () => {
  // contract 7.2
  it('dispatches a live message; authorized mirrors isSender', async () => {
    const { incoming } = await startBridge({ wakeWords: EW });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: '@e hola' })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming[0].from.authorized).toBe(false);
    expect(incoming[1].from.authorized).toBe(true);
    expect(incoming[1].from.atEStart).toBe(true);
  });

  // MESSAGES-FIRST-CLASS-PLAN Phase 2: a reaction rides the TARGET message's
  // re-upsert (reactions[] = [{participantID, reactionKey}]); the bare type:REACTION
  // event carries no emoji and is skipped. Baseline-on-first-sight (I10): only a
  // reaction ADDED after the message's first sight this session surfaces.
  it('surfaces a NEW reaction as a stage-direction (reactor + emoji + target + snippet)', async () => {
    const { incoming } = await startBridge();
    const tgt = `${Math.floor(Math.random() * 1e6)}`;
    // 1) the target message arrives first → baseline (no reactions yet)
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: tgt, text: '<strong>ron</strong> is bold', senderName: 'An' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === tgt));
    const before = incoming.length;
    // 2) someone reacts → the target re-upserts carrying reactions[] (+ the bare REACTION event)
    fake.emit({ type: 'message.upserted', entries: [
      { id: '999001', chatID: CHAT('chat-1'), type: 'REACTION', text: '', senderID: 'bea@beeper.local', senderName: 'Bea (contacto)', senderPushName: 'Bea', linkedMessageID: tgt, timestamp: Date.now() },
      { id: tgt, chatID: CHAT('chat-1'), type: 'TEXT', text: '<strong>ron</strong> is bold', senderName: 'An',
        timestamp: Date.now(), reactions: [{ participantID: 'bea@beeper.local', emoji: true, reactionKey: '👍' }] },
    ] });
    await waitFor(() => incoming.length > before);
    const react = incoming[incoming.length - 1];
    expect(react.from.isReaction).toBe(true);
    expect(react.text).toBe('reacted 👍 to #' + tgt + ' "**ron** is bold"');   // emoji + target + snippet (markdown preserved)
    expect(react.from.senderName).toBe('Bea');   // reactor resolved by pushed name, not the saved label
  });

  it('does not surface a pre-existing reaction on a message first seen this session (I10)', async () => {
    const { incoming } = await startBridge();
    const tgt = `${Math.floor(Math.random() * 1e6)}`;
    // first sight ALREADY carries a reaction (reconnect re-sync) → baseline, no emit
    fake.emit({ type: 'message.upserted', entries: [
      { id: tgt, chatID: CHAT('chat-1'), type: 'TEXT', text: 'hola', senderName: 'An', timestamp: Date.now(),
        reactions: [{ participantID: 'bea@beeper.local', reactionKey: '👍' }] },
    ] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    expect(incoming.some((i) => i.from.isReaction)).toBe(false);   // the pre-existing 👍 was a baseline, not replayed
  });

  // MESSAGES-FIRST-CLASS-PLAN: an EDIT (re-upsert with changed text) surfaces as a
  // stage-direction; an unchanged re-upsert (receipt/seen) does not.
  it('surfaces a message EDIT as a stage-direction (old → new)', async () => {
    const { incoming } = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text: 'imbécil', senderName: 'An' })] });
    await waitFor(() => incoming.some((i) => i.text === 'imbécil'));
    const before = incoming.length;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text: 'pobrecito', senderName: 'An' })] });   // edit: same id, new text
    await waitFor(() => incoming.length > before);
    const edit = incoming[incoming.length - 1];
    expect(edit.from.isStageDirection).toBe(true);
    expect(edit.from.isReaction).toBe(false);
    expect(edit.text).toBe('edited #' + id + '\n    - imbécil\n    + pobrecito');
  });

  // A PEER NODE'S LIVE STREAM FRAMES (operator 2026-07-26). A peer spine on this same shared
  // Beeper account posts "⏳ Thinking…" and then rewrites it in place; `_ourStreamIds` holds
  // only OUR OWN stream ids (per-process), so every one of those frames falls through here as
  // an ordinary incoming edit. Two things follow, and this locks both. (1) A frame is NOT A
  // MESSAGE (operator 2026-07-26: "you count completed, signed messages for the flood guard,
  // not the edits") — one reply is one message however many frames it emits, so a frame must
  // not surface at all: it used to, which in mode:on let a stage-direction wake a turn and made
  // one ordinary reply count as a whole burst against the loop guard. (2) A frame must not
  // advance the diff BASELINE, or the settle — the one entry that IS kept — reads against the
  // last PARTIAL instead of against the placeholder.
  // contract 6.5
  it("a PEER's live stream frames are ONE message, diffed placeholder → settled", async () => {
    const { incoming } = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    const post = (text) => fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text, senderName: 'An' })] });
    post('⏳ Thinking…');                 // the peer's placeholder — first sight, the baseline
    await waitFor(() => incoming.some((i) => i.text === '⏳ Thinking…'));
    const before = incoming.length;
    post('Hola ⏳');                      // live frame …
    post('Hola mundo ⏳');                // … live frame …
    post('Hola mundo y ⏳');              // … live frame
    post('Hola mundo, qué tal');          // the SETTLE — no marker
    post('Hola mundo, ¿qué tal?');        // a HUMAN fixing the settled text afterwards
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    const out = incoming.slice(before).filter((i) => i.from.isStageDirection);
    // The three frames surfaced NOTHING — one reply is one message, not a burst of four.
    expect(out).toHaveLength(2);
    // The settle diffs against the last SETTLED text (the placeholder), not the last PARTIAL.
    expect(out[0].text).toBe(`edited #${id}\n    - ⏳ Thinking…\n    + Hola mundo, qué tal`);
    // …and the settle DID advance the baseline, so a genuine human edit still diffs correctly.
    expect(out[1].text).toBe(`edited #${id}\n    - Hola mundo, qué tal\n    + Hola mundo, ¿qué tal?`);
  });

  it('does NOT emit an edit when a message re-upserts UNCHANGED (receipt/seen)', async () => {
    const { incoming } = await startBridge();
    const m = liveMsg({ id: `${Math.floor(Math.random() * 1e6)}`, text: 'hola' });
    fake.emit({ type: 'message.upserted', entries: [m] });
    fake.emit({ type: 'message.upserted', entries: [m] });   // identical re-upsert
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    expect(incoming.some((i) => i.from.isStageDirection)).toBe(false);
  });

  // A DELETION (operator An, 2026-11-25; live: Irene deleted several messages in "Un grupo yen"
  // and nothing in nu's transcript said which). "Delete for everyone" does NOT reach the bridge
  // as `message.deleted`: Beeper Desktop's redaction handler RE-UPSERTS the same message id with
  // isDeleted:true, text '' and attachments [] (the installed bundle's handleRedactionEvent), so
  // today the bridge saw "text changed to nothing" and dropped it on the floor (`!cur`). It is one
  // more append-only stage-direction, in the reaction's words — the original line stays where it is.
  const gone = (id, over = {}) => liveMsg({ id, text: '', attachments: [], isDeleted: true, isSender: false, senderPushName: 'Irene', ...over });
  it('surfaces a message DELETION as a stage-direction: deleted #<id> "<what it said>"', async () => {
    const { incoming } = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text: '¿Qué les parece <strong>Jason</strong> silva?', isSender: false, senderPushName: 'Irene' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === id));
    const before = incoming.length;
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    await waitFor(() => incoming.length > before);
    const del = incoming[incoming.length - 1];
    expect(del.text).toBe(`deleted #${id} "¿Qué les parece **Jason** silva?"`);   // the excerpt a reaction would carry
    expect(del.from.isStageDirection).toBe(true);
    expect(del.from.isReaction).toBe(false);
    expect(del.from.msgKey).toBe(id);
    expect(del.from.senderName).toBe('Irene');   // the author, named exactly as an edit names its editor
    expect(incoming).toHaveLength(before + 1);   // appended: the recorded original is still the one it was
    expect(incoming[before - 1].text).toBe('¿Qué les parece **Jason** silva?');
  });

  it('a deletion re-upserted (receipt/seen) surfaces ONCE, and is never mistaken for an edit', async () => {
    const { incoming } = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text: 'oops', isSender: false, senderPushName: 'Irene' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === id));
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    fake.emit({ type: 'message.upserted', entries: [gone(id, { seen: { x: new Date().toISOString() } })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    expect(incoming.filter((i) => i.from.isStageDirection).map((i) => i.text)).toEqual([`deleted #${id} "oops"`]);
  });

  it('a message edited and THEN deleted: the edit still surfaces as an edit, the deletion quotes the text it had last', async () => {
    const { incoming } = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    const post = (text) => fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text, isSender: false, senderPushName: 'Irene' })] });
    post('imbécil');
    await waitFor(() => incoming.some((i) => i.from.msgKey === id));
    post('pobrecito');
    await waitFor(() => incoming.some((i) => i.from.isStageDirection));
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    await waitFor(() => incoming.filter((i) => i.from.isStageDirection).length === 2);
    expect(incoming.filter((i) => i.from.isStageDirection).map((i) => i.text))
      .toEqual([`edited #${id}\n    - imbécil\n    + pobrecito`, `deleted #${id} "pobrecito"`]);
  });

  it('a deletion of a message this node never recorded surfaces nothing — and its receipts later stay silent', async () => {
    const { incoming } = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });   // first sight IS the deleted state (baseline, I10)
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    expect(incoming.some((i) => i.from.isStageDirection)).toBe(false);
  });

  it('a bare REACTION event that is deleted (an un-react) is not a message deletion', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [{ id: '999002', chatID: CHAT('chat-1'), type: 'REACTION', text: '', isDeleted: true, linkedMessageID: '12', timestamp: Date.now() }] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    expect(incoming.some((i) => i.from.isStageDirection || i.from.isReaction)).toBe(false);
  });

  it('a deletion after a RESTART still surfaces (the text is gone with the baseline: no quote) — once, across restarts', async () => {
    const first = await startBridge();
    const id = `${Math.floor(Math.random() * 1e6)}`;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, text: 'dicho antes del reinicio', isSender: false, senderPushName: 'Irene' })] });
    await waitFor(() => first.incoming.some((i) => i.from.msgKey === id));
    first.bridge.stop();

    const second = await startBridge();   // same stateDir: beeper-seen.jsonl remembers the message, _seenText does not
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    await waitFor(() => second.incoming.some((i) => i.from.isStageDirection));
    expect(second.incoming.filter((i) => i.from.isStageDirection).map((i) => i.text)).toEqual([`deleted #${id}`]);
    second.bridge.stop();

    const third = await startBridge();    // …and a receipt after the NEXT restart does not say it again
    fake.emit({ type: 'message.upserted', entries: [gone(id)] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => third.incoming.some((i) => i.text === 'sentinel'));
    expect(third.incoming.some((i) => i.from.isStageDirection)).toBe(false);
  });

  // OWN OUTPUT is recognised by wasSentByUs (the ids we sent), NOT a leading-emoji check. Since
  // 2026-10-13 it is no longer DROPPED at the bridge (that blocked a same-node sibling's @mention):
  // it reaches onIncoming marked `from.fromNode` (this node) so the SPINE's per-being echo gate
  // suppresses the wake. Marking works for a reply even WITHOUT the persona emoji.
  // contract 7.3
  it("marks E's own re-ingested reply as own output (from.fromNode) — even one that does NOT lead with the persona emoji", async () => {
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    await sendSettled(bridge, '🐶 egpt: roger', { chatId: CHAT('chat-1') });        // resolves + remembers its confirmed id
    await sendSettled(bridge, 'plain reply no emoji', { chatId: CHAT('chat-1') });  // a reply with NO leading persona emoji
    // Both echo back under the ids BEEPER assigned them (that is the only id the WS
    // ever carries — the POST's pendingMessageID names nothing).
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, text: '🐶 egpt: roger' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[1].confirmedID, text: 'plain reply no emoji' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel-human' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel-human'));
    expect(incoming.find((i) => i.text === '🐶 egpt: roger')?.from.fromNode).toBe('kg');        // marked ours (spine suppresses the wake)
    expect(incoming.find((i) => i.text === 'plain reply no emoji')?.from.fromNode).toBe('kg');  // …and one without the emoji too
    expect(incoming.find((i) => i.text === 'sentinel-human').from.fromNode ?? null).toBe(null);  // the human line is NOT ours
    expect([incoming.find((i) => i.text === 'plain reply no emoji')?.from.ownOutput, incoming.find((i) => i.text === 'sentinel-human').from.ownOutput]).toEqual([true, undefined]);
  });

  it('converts inbound HTML message text to markdown before dispatch', async () => {
    // Beeper delivers text as HTML; the model + transcript must see prose/markdown,
    // not markup (operator 2026-06-16, the morgan thread).
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ text: '<p>te entiendo <strong>An</strong>, mira <a href="https://x.com/p">aquí</a></p>' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toBe('te entiendo **An**, mira [aquí](https://x.com/p)');
  });

  // contract 7.2
  it('authorizes a non-isSender message when its senderID is allow-listed', async () => {
    // Beeper does not reliably tag the owner's own sends as isSender (fails even
    // on Self, operator 2026-06-16), so the bridge must authorize from the
    // delivered senderID against the operator allowlist. Keyed on the STABLE id.
    const { incoming } = await startBridge({ isAllowedUser: (id) => id === 'op@beeper.local' });
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: false, senderID: 'op@beeper.local', senderName: 'Operator', text: '/e auto on spoiler' }),
      liveMsg({ isSender: false, senderID: 'rando@beeper.local', senderName: 'Rando' }),
    ] });
    await waitFor(() => incoming.length === 2);
    expect(incoming[0].from.authorized).toBe(true);    // allow-listed senderID → authorized despite isSender:false
    expect(incoming[1].from.authorized).toBe(false);   // not allow-listed → unauthorized
  });

  // THE AUTHOR IS ALWAYS THE PUSH NAME (operator 2026-07-10): the OWNER's OWN sends are
  // attributed to the owner's push name, NEVER the node's configured userName. Live bug
  // (DOLLY, user_name "Don"/"AnDo"): An's OWN voice note echoed "👂 Don" — the node
  // userName mislabeled the owner as a person named Don (REVE, no such userName, showed
  // "An"). One rule for everyone: push name → number → stable id.
  it("the owner's OWN sends are attributed to the owner's push name, NOT the node userName", async () => {
    const { incoming } = await startBridge({ userName: 'Don' });   // node user_name that must NOT be the author
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: true, senderPushName: 'An', senderName: '@anaprueba:beeper.com', text: 'mío' }),
      liveMsg({ isSender: false, senderName: 'Bea (mi vecina)', senderPushName: 'Bea', text: 'suyo' }),
    ] });
    await waitFor(() => incoming.length === 2);
    expect(incoming[0].from.senderName).toBe('An');    // owner → OWN push name, NOT userName "Don"
    expect(incoming[0].from.isSender).toBe(true);
    expect(incoming[1].from.senderName).toBe('Bea');   // other → pushed name, not the saved label
  });

  // The owner with NO push name falls through the SAME non-private chain — the number
  // (from a WhatsApp jid), else a Matrix id's localpart — never the node userName (op 2026-07-10).
  it("the owner with no push name falls to the phone number, then the matrix localpart — never userName", async () => {
    const { incoming } = await startBridge({ userName: 'Don' });
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ id: 'own-wa', isSender: true, senderID: '@whatsapp_15550100001:beeper.local', senderName: '@anaprueba:beeper.com', text: 'wa' }),
      liveMsg({ id: 'own-mx', isSender: true, senderID: '@anaprueba:beeper.com', senderName: '@anaprueba:beeper.com', text: 'mx' }),
    ] });
    await waitFor(() => incoming.length === 2);
    const wa = incoming.find((i) => i.text === 'wa').from;
    const mx = incoming.find((i) => i.text === 'mx').from;
    expect(wa.senderName).toBe('+15550100001');   // owner, no push name, jid → number
    expect(mx.senderName).toBe('anaprueba');    // owner, no push name, matrix id → localpart (decoration stripped)
    for (const v of [wa.senderName, mx.senderName]) expect(v).not.toBe('Don');   // never the node userName
  });

  // ACCOUNT SELF-USER NAME (operator 2026-07-13): the owner's OWN (isSender) message now
  // prefers the Beeper account self-user's fullName (GET /v1/accounts) over the matrix-id
  // localpart fallback — this is Beeper-sourced and identical on both co-account nodes, so
  // it doesn't reintroduce the old per-node userName mislabel (the prior test above).
  it("the owner's OWN send is attributed to the /v1/accounts self-user's fullName, not the matrix-id localpart", async () => {
    fake.accounts.push({ accountID: 'whatsapp', user: { fullName: 'An', isSelf: true } });
    // Was: waitFor(accountsGets >= 1) + a 50ms sleep — the server had only SEEN the request,
    // so the sleep was a guess about the CLIENT's parse landing in time, and under parallel
    // load that guess loses. startBridge now awaits the fetch itself (startupReady).
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: true, accountID: 'whatsapp', senderID: '@anaprueba:beeper.com', senderName: '@anaprueba:beeper.com', text: 'owner' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.senderName).toBe('An');   // account self-user fullName, not 'anaprueba'
  });

  // With no /v1/accounts fixture the map stays empty (fail-safe) — the owner falls back to
  // TODAY's unchanged chain (push name, then non-private id).
  it('with no /v1/accounts fixture, the owner falls back to the matrix-id localpart (unchanged)', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: true, accountID: 'whatsapp', senderID: '@anaprueba:beeper.com', senderName: '@anaprueba:beeper.com', text: 'owner' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.senderName).toBe('anaprueba');
  });

  // MATRIX-ID DECORATION STRIP (operator 2026-07-10): with no push name, a bare Matrix
  // stable id reads as its localpart (a public handle), not the raw '@localpart:domain'
  // — An's own notes showed '@anaprueba:beeper.com', wanted 'anaprueba'. The WA-jid
  // number case still wins first; an id matching neither shape is unchanged.
  it('a matrix-shaped stable id resolves to its localpart; wa-jid → number; other id unchanged', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ id: 'mx1', isSender: false, senderID: '@anaprueba:beeper.com', senderName: 'saved label', text: 'a' }),
      liveMsg({ id: 'mx2', isSender: false, senderID: '@user:beeper.local', senderName: 'saved label', text: 'b' }),
      liveMsg({ id: 'wa1', isSender: false, senderID: '@whatsapp_15550100001:beeper.local', senderName: 'saved label', text: 'c' }),
      liveMsg({ id: 'raw1', isSender: false, senderID: 'zoot-42', senderName: 'saved label', text: 'd' }),
    ] });
    await waitFor(() => incoming.length === 4);
    const by = (t) => incoming.find((i) => i.text === t).from.senderName;
    expect(by('a')).toBe('anaprueba');    // matrix id → localpart
    expect(by('b')).toBe('user');           // matrix id → localpart
    expect(by('c')).toBe('+15550100001');   // wa jid → number (the number case wins first)
    expect(by('d')).toBe('zoot-42');        // matches neither shape → raw id unchanged
  });

  // The SENDER identity is the person's OWN pushed/profile name, NOT the operator's
  // saved contact-list label — a 1:1 with the saved label "Rita Modelo amigo diana
  // real estate" leaked that private annotation as the sender (operator 2026-07-03).
  // When the payload carries a distinct pushed name, the LINE is attributed to it;
  // the chat label ([chatname] / folder) stays the operator's label (chatName).
  it('prefers the sender\'s own pushed name over the contact-list label for the SENDER', async () => {
    fake.chats.set(CHAT('chat-rita'), { title: 'Rita Modelo amiga de lola inmobiliaria', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      chatID: CHAT('chat-rita'), isSender: false,
      senderID: '@whatsapp_15550100007:beeper.local',
      senderName: 'Rita Modelo amiga de lola inmobiliaria',   // Beeper's saved contact-list label
      senderPushName: 'Rita Modelo',                        // the person's OWN pushed name
      text: 'Buenísimos quedo atento',
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.senderName).toBe('Rita Modelo');                        // SENDER = pushed name
    expect(incoming[0].from.chatName).toBe('Rita Modelo amiga de lola inmobiliaria');  // chat label unchanged
  });

  // HARD PRIVACY RULE (operator 2026-07-03): the sender attribution must NEVER be the
  // operator's saved contact-list label — not even as a fallback (the label carries
  // the operator's private annotations, a leak into transcripts/replies/mesh). When
  // no pushed name is present (Beeper's actual shape for a SAVED contact — senderName
  // IS the saved label, no separate pushName exists), the sender falls back to a
  // NON-PRIVATE id: the phone number from the WhatsApp jid. The label appears NOWHERE
  // in the sender identity (senderName / firstName / username all leak-safe).
  // contract 4.4
  it('NEVER falls back to the operator\'s contact-list label — uses the phone/id instead', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      isSender: false,
      senderID: '@whatsapp_15550100007:beeper.local',
      senderName: 'Rita Modelo amiga de lola inmobiliaria',   // the private label — must never surface
      text: 'hola',
    })] });
    await waitFor(() => incoming.length === 1);
    const from = incoming[0].from;
    expect(from.senderName).toBe('+15550100007');   // non-private phone, NOT the label
    // the private label leaks through NONE of the sender-identity fields
    for (const v of [from.senderName, from.firstName, from.username]) {
      expect(v ?? '').not.toContain('amigo diana real estate');
    }
  });

  // A Matrix-shaped non-phone id → its localpart stands in (decoration stripped, still
  // non-private); the saved label is still never used (operator 2026-07-10).
  it('with no pushed name and a matrix-shaped id, the localpart stands in (never the label)', async () => {
    fake.chats.set(CHAT('chat-tg'), { title: 'Primo (deudor)', type: 'single', isMuted: false, accountID: 'telegram' });
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      chatID: CHAT('chat-tg'), isSender: false,
      senderID: '@telegram_100000001:beeper.local',
      senderName: 'Primo (deudor)', text: 'hola',
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.senderName).toBe('telegram_100000001');   // matrix localpart, not the label
    expect(incoming[0].from.senderName).not.toContain('deudor');
  });

  // The 👂 voice echo carries the sender's pushed name (operator 2026-07-13): the same
  // senderDisplay(msg) value the MODEL envelope already gets — the person's OWN pushed
  // name, NEVER the saved contact label.
  it('the 👂 voice echo carries the pushed name as author; the model envelope carries the same (not the label)', async () => {
    const { incoming } = await startBridge({ resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      isSender: false, type: 'VOICE', text: null,
      senderName: 'Rita Modelo amiga de lola inmobiliaria', senderPushName: 'Rita Modelo',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 Rita Modelo: fake transcript');  // pushed name leads the echo
    expect(incoming[0].from.senderName).toBe('Rita Modelo');            // …the model gets the same pushed name
    expect(incoming[0].from.senderName).not.toContain('amigo diana');   // never the saved label
  });

  // LID PUSH NAME (operator 2026-07-08, morgan chat): a WhatsApp LID sender
  // (@whatsapp_lid-…) is an UNSAVED contact, so Beeper's senderName is the person's OWN
  // pushed name (not a saved label). The label must resolve to it, not fall back to the
  // raw LID — the live 👂 posted "👂 @whatsapp_lid-10000000000013:beeper.local (92s): …".
  it('a LID-shaped sender uses its pushed name (senderName), not the raw LID', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      isSender: false,
      senderID: '@whatsapp_lid-10000000000013:beeper.local',
      senderName: 'le_moi',   // unsaved LID contact → senderName IS the push name
      text: 'hola',
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.senderName).toBe('le_moi');               // push name, not the raw LID
    expect(incoming[0].from.senderName).not.toContain('whatsapp_lid');
  });

  it('the 👂 voice echo for a LID sender carries the pushed name as author; the envelope keeps it too (not the raw LID)', async () => {
    const { incoming } = await startBridge({ resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      isSender: false, type: 'VOICE', text: null,
      senderID: '@whatsapp_lid-10000000000013:beeper.local',
      senderName: 'le_moi',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 le_moi: fake transcript');          // LID push name leads the echo
    expect(incoming[0].from.senderName).toBe('le_moi');                     // …envelope keeps the LID push name
    expect(incoming[0].from.senderName).not.toContain('whatsapp_lid');
  });

  // CONTRACT C2 (the regression): a voice note must be transcribed AND its file
  // handed to onMedia — not transcribed-then-dropped.
  // contract 8.3
  // contract 9.1
  it('a voice note is transcribed AND its file handed to onMedia (caption = transcript)', async () => {
    const { incoming, media } = await startBridge();
    const att = fakeAttachment({ name: 'ptt.ogg', mimeType: 'audio/ogg', isVoiceNote: true });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'VOICE', text: null, attachments: [att] })] });
    await waitFor(() => media.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // dispatched as marked audio (no duration available)
    // onMedia is a host-facing (downstream) hook — it sees the SHORT chatID, not
    // the wire's full Matrix form (CHAT('chat-1') = '!chat-1:beeper.local').
    expect(media[0]).toMatchObject({ chatID: 'chat-1', kind: 'audio', isVoiceNote: true });
    expect(media[0].localPath).toContain('ptt.ogg');
    expect(media[0].caption).toBe('fake transcript');          // sidecar caption = bare transcription (no marker)
  });

  // A RUNNING TRANSCRIPTION MUST NOT HOLD THE EAR (operator 2026-09-10: "a transcription in
  // other channel shouldn't have any bearing on whether a model is prompted" / "a model can be
  // prompted even though a transcription is running").
  //
  // REPRODUCE-FIRST: dispatch used to be ONE global promise chain with the transcribe awaited
  // inside it. Measured live 2026-09-09 — twelve consecutive notes at 36s…281s (the whisper
  // remote timing out, then a local large-v3 fallback), ~18 minutes of blocked ingestion — and
  // the operator's own '@e …' in the SAME chat was still uningested seven minutes later. This
  // test hangs ONE transcription and then asserts that plain text, in that chat AND in another,
  // still reaches the host; on the chained code neither text arrives and this times out.
  it('a hanging transcription does not delay a text message (same chat or another)', async () => {
    let release;
    const hung = new Promise((r) => { release = r; });
    let started = 0;
    const { incoming } = await startBridge({
      wakeWords: EW,
      transcribe: async () => { started += 1; await hung; return 'fake transcript'; },
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-slow', text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => started === 1, 3000);   // the transcription is IN FLIGHT and will not finish
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'txt-same', text: '@e felix tiene razon?' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'txt-other', chatID: CHAT('chat-2'), text: '@e y aqui?' })] });
    await waitFor(() => incoming.length === 2, 3000);
    expect(incoming.map((i) => i.text).sort()).toEqual(['@e felix tiene razon?', '@e y aqui?']);
    expect(incoming.every((i) => i.from.atEStart)).toBe(true);   // …and they arrive able to wake E
    release();
    await waitFor(() => incoming.length === 3, 3000);            // the note lands when ITS transcription finishes
    expect(incoming[2].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
  });

  // The cap the old global chain gave for free must survive: whisper has ONE slot, so two notes
  // arriving together are transcribed one at a time (in arrival order), never in parallel.
  it('two voice notes are still transcribed one at a time', async () => {
    let inFlight = 0, maxInFlight = 0;
    const order = [];
    const gates = new Map();
    const { incoming } = await startBridge({
      transcribe: async (p) => {
        const name = String(p).includes('one') ? 'one' : 'two';
        order.push(name);
        inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => gates.set(name, r));
        inFlight -= 1;
        return `transcript ${name}`;
      },
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-one', text: null, type: 'VOICE',
      attachments: [voiceAtt('one-ogg-bytes', 'one.ogg')],
    })] });
    await waitFor(() => order.length === 1, 3000);   // note one holds the slot
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-two', chatID: CHAT('chat-2'), text: null, type: 'VOICE',
      attachments: [voiceAtt('two-ogg-bytes', 'two.ogg')],
    })] });
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual(['one']);                  // note two waits for the slot, in ANOTHER chat
    gates.get('one')();
    await waitFor(() => order.length === 2, 3000);
    gates.get('two')();
    await waitFor(() => incoming.length === 2, 3000);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['one', 'two']);           // …and in arrival order
  });

  // GENOME §4 / C7.6: a voice note's body is marked "(voice transcription, Ns)"
  // so the model can tell audio arrived — with the duration the transcriber reads
  // off the ffmpeg WAV (operator 2026-06-16, the morgan thread: Beeper omitted the
  // marker; duration comes from ffmpeg, not the Beeper attachment).
  it('marks a voice note with the duration the transcriber reports', async () => {
    const { incoming } = await startBridge({
      transcribe: async (_p, _cfg, _log, meta) => { if (meta) meta.durationSec = 8; return 'fake transcript'; },
    });
    const att = fakeAttachment({ name: 'dur.ogg', mimeType: 'audio/ogg', isVoiceNote: true });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'VOICE', text: null, attachments: [att] })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, 8s, audio [0-9a-f]{8}\) fake\ transcript$/);
  });

  // A photo is saved AND announced to the model (operator 2026-06-16 regression):
  // the saved path is surfaced so E sees the media arrived and a vision brain can
  // Read it — it used to route to disk only and never reach E.
  it('a non-voice attachment (image) is saved AND announced to the model with its path', async () => {
    const { incoming, media } = await startBridge();
    const att = fakeAttachment({ name: 'foto.jpg', mimeType: 'image/jpeg' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'IMAGE', text: null, attachments: [att] })] });
    await waitFor(() => incoming.length === 1);
    expect(media[0]).toMatchObject({ chatID: 'chat-1', kind: 'image', network: 'whatsapp' });   // SHORT (host-facing); meta carries the origin network (default chat = whatsapp)
    expect(incoming[0].text).toMatch(/\(image[^)]*\) \[saved: /);   // path announced to E
  });

  // Live 2026-11-23: the arrival carries a provisional mxc that assets/download refuses; the same
  // message re-read later carries the final one.
  describe('a refused mxc download is re-read and retried', () => {
    const IMG = (id, srcURL) => ({ id, srcURL, mimeType: 'image/jpeg', fileName: 'foto.jpg' });
    const arrive = (msg) => fake.emit({ type: 'message.upserted', entries: [msg] });
    const run = async (extra = {}) => {
      const logs = [];
      const r = await startBridge({ mediaRetryDelaysMs: [0, 0], onLog: (m) => logs.push(m), ...extra });
      return { ...r, logs };
    };

    it('REPRODUCE: refused at arrival, final mxc on the re-read → the file is saved', async () => {
      const { media, logs } = await run();
      const file = join(stateDir, 'final.jpg'); writeFileSync(file, 'x');
      fake.assets.set('mxc://final', { srcURL: pathToFileURL(file).href });
      const m = liveMsg({ type: 'IMAGE', text: null, attachments: [IMG('a1', 'mxc://provisional')] });
      fake.messages.set(CHAT('chat-1'), [{ ...m, attachments: [IMG('a1', 'mxc://final')] }]);
      arrive(m);
      await waitFor(() => media.length === 1);
      expect(media[0].localPath).toBe(file);
      expect(fake.downloads).toEqual(['mxc://provisional', 'mxc://final']);
      expect(logs.some((l) => /refused.*Invalid checksum/.test(l))).toBe(true);
    });

    it('both attempts refused → error text logged once per attempt, nothing saved', async () => {
      const { media, logs } = await run({ mediaRetryDelaysMs: [0] });
      const m = liveMsg({ type: 'IMAGE', text: null, attachments: [IMG('a1', 'mxc://bad')] });
      fake.messages.set(CHAT('chat-1'), [m]);
      arrive(m);
      await waitFor(() => logs.some((l) => /media download failed/.test(l)));
      expect(logs.filter((l) => /refused.*Invalid checksum/.test(l))).toHaveLength(2);
      expect(fake.downloads).toEqual(['mxc://bad', 'mxc://bad']);
      expect(media).toHaveLength(0);
    });

    it('the background retry saves late when the second wait succeeds', async () => {
      const { media, logs } = await run();
      const file = join(stateDir, 'late.jpg'); writeFileSync(file, 'x');
      fake.assets.set('mxc://late', { srcURL: pathToFileURL(file).href });
      const m = liveMsg({ type: 'IMAGE', text: null, attachments: [IMG('a1', 'mxc://bad')] });
      let reads = 0;
      fake.messages.set(CHAT('chat-1'), () => [{ ...m, attachments: [IMG('a1', ++reads >= 2 ? 'mxc://late' : 'mxc://bad')] }]);
      arrive(m);
      await waitFor(() => media.length === 1);
      expect(media[0].localPath).toBe(file);
      expect(logs.some((l) => /saved late/.test(l))).toBe(true);
    });

    it('a voice note keeps its downloaded path: no assets/download, no re-read', async () => {
      const { media } = await run();
      const att = fakeAttachment({ name: 'v.ogg', mimeType: 'audio/ogg', isVoiceNote: true });
      arrive(liveMsg({ type: 'VOICE', text: null, attachments: [att] }));
      await waitFor(() => media.length === 1);
      expect(fake.downloads).toEqual([]);
    });
  });

  // The onMedia meta must carry the message's ORIGIN network so the media service
  // buckets the file under the SAME surface as the transcript (a Telegram photo
  // must not fall into the whatsapp media/ folder — the bug). Derived like
  // from.network: msg.accountID || the chat's accountID || 'whatsapp'.
  it('onMedia meta carries the origin network (a telegram chat → network:"telegram")', async () => {
    fake.chats.set(CHAT('chat-tg'), { title: 'TeleFam', type: 'single', isMuted: false, accountID: 'telegram' });
    const { media } = await startBridge();
    const att = fakeAttachment({ name: 'foto.jpg', mimeType: 'image/jpeg' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-tg'), type: 'IMAGE', text: null, attachments: [att] })] });
    await waitFor(() => media.length === 1);
    expect(media[0]).toMatchObject({ chatID: 'chat-tg', kind: 'image', network: 'telegram' });   // SHORT (host-facing)
  });

  // ROUTE A (operator 2026-06-16): a video is handed to E with keyframes (Read
  // them) + the audio transcript — onMedia (the host) returns the augmented
  // descriptor; the bridge announces frames + transcript on the dispatch line.
  // contract 4.3
  // contract 8.5
  it('a video surfaces host-extracted frames + the audio transcript to the model', async () => {
    const { incoming } = await startBridge({
      onMedia: async () => ({ savedPath: '/m/clip.mp4', framePaths: ['/m/clip-frame-01.jpg', '/m/clip-frame-02.jpg'], transcript: 'hola desde el video' }),
    });
    const att = fakeAttachment({ name: 'clip.mp4', mimeType: 'video/mp4' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'VIDEO', text: null, attachments: [att] })] });
    await waitFor(() => incoming.length === 1);
    // Paths are surfaced RELATIVE to the conversation folder (`media/<file>`),
    // never the absolute host path — E reads them from its sandbox root (GENOME
    // §2.5). The descriptor still carries the absolute path internally; only the
    // dispatch text is relativized.
    expect(incoming[0].text).toContain('(video clip.mp4) [saved: media/clip.mp4]');
    expect(incoming[0].text).toContain('frames (Read these): media/clip-frame-01.jpg  media/clip-frame-02.jpg');
    expect(incoming[0].text).toContain('(video transcription) hola desde el video');
    expect(incoming[0].text).not.toContain('/m/clip.mp4');   // no absolute host path leaks to E
  });

  it('an image WITH a caption surfaces both the caption and the saved path', async () => {
    const { incoming } = await startBridge();
    const att = fakeAttachment({ name: 'foto.jpg', mimeType: 'image/jpeg' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'IMAGE', text: 'miren esto', attachments: [att] })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toContain('miren esto');
    expect(incoming[0].text).toMatch(/\[saved: /);
  });

  // A shared AUDIO FILE (an .mp3 that is NOT a voice note) must be announced so E
  // knows it arrived — it used to be silently dropped (kind==='audio' filter),
  // never even logged (operator 2026-06-16: "not even in transcript").
  it('a non-voice audio file (.mp3) is announced to the model (not silently dropped)', async () => {
    const { incoming } = await startBridge();
    const att = fakeAttachment({ name: 'song.mp3', mimeType: 'audio/mpeg' });   // isVoiceNote:false
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'FILE', text: null, attachments: [att] })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/\(audio song\.mp3\) \[saved: /);
  });

  it('whatsapp.media.download:"off" saves nothing', async () => {
    const { media } = await startBridge({ media: { download: 'off' } });
    const att = fakeAttachment({ name: 'foto.jpg', mimeType: 'image/jpeg' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'IMAGE', text: 'pic', attachments: [att] })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });   // ordering barrier
    await waitFor(() => true);
    await new Promise((r) => setTimeout(r, 50));
    expect(media).toHaveLength(0);
  });

  // contract 8.1
  it('"images_docs" saves an image but skips audio', async () => {
    const { media } = await startBridge({ media: { download: 'images_docs' } });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'IMAGE', text: null, attachments: [fakeAttachment({ name: 'a.jpg', mimeType: 'image/jpeg' })] })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ type: 'VOICE', text: null, attachments: [fakeAttachment({ name: 'b.ogg', mimeType: 'audio/ogg', isVoiceNote: true })] })] });
    await waitFor(() => media.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(media.map((m) => m.kind)).toEqual(['image']);      // audio skipped by policy
  });

  it("mode:auto echo: E's OWN plain reply (no persona marker) is marked own output by its sent id, but the operator's genuinely-typed line is not", async () => {
    // In an auto chat E sends PLAIN operator text — no 🐶 body_emoji — so the
    // persona-marker guard cannot catch its echo; the sent-id set IS the own-output
    // key. The operator's OWN typed line is isSender too but was never sent by us, so
    // it is NOT marked and reaches the host to accumulate.
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    await sendSettled(bridge, 'all good, talk soon', { chatId: CHAT('chat-1') });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, isSender: true, text: 'all good, talk soon' })] });   // E's reply, echoed back under its real id
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'op-id', isSender: true, text: 'note for later' })] });                          // operator's OWN typed message
    await waitFor(() => incoming.some((i) => i.text === 'note for later'));
    expect(incoming.find((i) => i.text === 'all good, talk soon')?.from.fromNode).toBe('kg');   // marked ours (spine suppresses) — we sent that id
    expect(incoming.find((i) => i.text === 'note for later').from.fromNode ?? null).toBe(null);  // operator's own line is NOT ours → spine accumulates it
    expect(incoming.find((i) => i.text === 'note for later').from.isSender).toBe(true);
  });

  it("a node's own MESH ENVELOPE echo is marked own output by its sent id (the spine's mesh branch drops it; DOLLY sees it via normal cross-account delivery)", async () => {
    // With a real second node (DOLLY, a second Beeper account) on the other end of
    // the chain, each node sees the OTHER account's posts via normal cross-account
    // delivery and never needs to re-see its own. A mesh envelope this node just posted
    // echoes back as an ordinary self-echo — marked from.fromNode by its sent id, and the
    // SPINE's mesh branch drops it (kindOf 'echo'); there's no reason to special-case the tail.
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    const envelope = '```\nQGRvbiBob2xh\n\n---\nfrom: Me\nto: don.do\nmid: chain-1\nenc: b64\n```';
    await sendSettled(bridge, envelope, { chatId: CHAT('chat-1') });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, text: envelope })] });   // our own post, echoed back under its real id
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'a real message' })] });
    await waitFor(() => incoming.some((i) => i.text === 'a real message'));
    expect(incoming.find((i) => i.text === envelope)?.from.fromNode).toBe('kg');   // marked ours → spine's mesh branch drops it
  });

  // MULTIPATH MESH FUZZY-DROP (operator live test 2026-07-06): the word-bag fallback (built for
  // reformatted MENU echoes) was eating RELAY traffic. Two mesh envelopes in the SAME channel
  // within the 60s TTL share almost every token — identical base64 body, same
  // from/from_node/by/post_id/enc — differing only in `to:` and one `via:` entry. Live: REVE
  // posted the origin envelope (to: don.do, via: [carol.kg]); ~1s later the NEXT HOP's forward
  // arrived in the same chat (to: wren.kg, via: [carol.kg, don.do], same body/post_id) — a FOREIGN
  // message the node had to act on — and the word-bag matched it as our own echo, dropping it
  // BEFORE the "incoming" log line. The relay chain died silently. That stage needed a parseMesh
  // carve-out to stop eating relay traffic; with suppression keyed on the ids we sent, no carve-out
  // is needed — a foreign forward is simply an id we never sent. Both envelopes are built with
  // encodeMesh so the shape is honest.
  it('a FOREIGN mesh-envelope forward (same body/provenance, only to:/via: differ) is NOT dropped as our own echo — the relay chain survives', async () => {
    const { bridge, incoming } = await startBridge();
    const chat = CHAT('egpt-mesh-do-kg');
    // Long enough body that the ORIGIN envelope's word bag clears rememberSent's size>=8 gate.
    const body = 'hola @don please answer this longer relayed question so the word bag is big';
    // ORIGIN envelope this node posted (to: don.do, via: [carol.kg]) → rememberSent records its text + bag.
    const origin = encodeMesh({ by: 'An', body, from: 'HFM', from_node: 'kg', to: 'don.do', post_id: 'p-1', via: 'carol.kg' });
    await sendSettled(bridge, origin, { chatId: chat });
    // ~1s later the NEXT HOP's forward arrives in the SAME chat — a FOREIGN message: identical
    // base64 body + from/from_node/by/post_id/enc, differing ONLY in `to:` (wren.kg) and one `via:` entry.
    const forward = encodeMesh({ by: 'An', body, from: 'HFM', from_node: 'kg', to: 'wren.kg', post_id: 'p-1', via: 'carol.kg,don.do' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'foreign-fwd', chatID: chat, isSender: false, text: forward })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-fwd', chatID: chat, text: 'a real message' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-fwd'));
    expect(incoming.some((i) => i.from.msgKey === 'foreign-fwd')).toBe(true);   // surfaced, NOT fuzzy-dropped (pre-fix: dropped)
  });

  // REGRESSION LOCK (a): the node's OWN envelope echo is STILL suppressed — now because we
  // sent that id, which is also why the foreign forward above survives. One rule, both cases.
  it("a node's OWN mesh-envelope echo is marked own output (73fc57a invariant) — by its sent id, the same rule that lets the foreign forward through", async () => {
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    const chat = CHAT('egpt-mesh-do-kg');
    const env = encodeMesh({ by: 'An', body: 'hola @don answer please a longer body here', from: 'HFM', from_node: 'kg', to: 'don.do', post_id: 'p-2', via: 'carol.kg' });
    await sendSettled(bridge, env, { chatId: chat });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, chatID: chat, text: env })] });   // our own post, echoed back
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-own', chatID: chat, text: 'a real message' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-own'));
    expect(incoming.find((i) => i.from.msgKey === fake.posts[0].confirmedID)?.from.fromNode).toBe('kg');   // marked ours → spine's mesh branch drops it; foreign forward (not ours) still flows
  });

  // REGRESSION LOCK (b): the 2026-06-25/28 wizard echo-loop guard. WhatsApp can hand our OWN
  // multi-line menu back REFORMATTED (one line, " - " bullets) — that is what defeated the exact
  // text compare and forced the word-bag fingerprints. It defeats NOTHING now: a reformat rewrites
  // the TEXT, never the ID, and the echo still arrives under the id Beeper gave our send. Identity
  // holds the flood guard that resemblance was hired for — and, unlike the bag, it cannot mistake a
  // human's paste for our own words.
  it('a reformatted echo of our own menu (one line, re-marked) is STILL marked own output — by its id, not by its words', async () => {
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    const chat = CHAT('chat-1');
    const menu = 'egpt · conversations (newest first)\n  0) ✦ @egpt — global default brain\n  1) Julia Demo · e:haiku/mention\n  2) SPOILER ALERT · e:sonnet/mention\n(reply a number · q quit)';
    const echo = 'egpt · conversations (newest first) 0) ✦ @egpt — global default brain - 1) Julia Demo · e:haiku/mention - 2) SPOILER ALERT · e:sonnet/mention - reply a number · q quit';   // reformatted one-line echo
    await sendSettled(bridge, menu, { chatId: chat });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, chatID: chat, text: echo })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-menu', chatID: chat, text: 'a real human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-menu'));
    expect(incoming.find((i) => i.from.msgKey === fake.posts[0].confirmedID)?.from.fromNode).toBe('kg');   // marked ours by id (spine suppresses) — no word-bag needed
  });

  it('dedups re-upserts of the same id (receipts/edits)', async () => {
    const { incoming } = await startBridge();
    const m = liveMsg();
    fake.emit({ type: 'message.upserted', entries: [m] });
    fake.emit({ type: 'message.upserted', entries: [m] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    expect(incoming.filter((i) => i.text === 'hola')).toHaveLength(1);
  });

  it('same numeric id in DIFFERENT chats is two messages, not a dupe', async () => {
    // Verified live: Beeper ids are per-chat sequence numbers (e.g. 488).
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 488, chatID: CHAT('chat-a'), text: 'from a' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 488, chatID: CHAT('chat-b'), text: 'from b' })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.map((i) => i.text).sort()).toEqual(['from a', 'from b']);
  });

  // BACKLOG BACKFILL (operator 2026-07-08, S3 wake): a message older than bridge start is
  // no longer DROPPED — it reaches the transcript flagged `backlog` (the spine logs it but
  // never dispatches). Was: `incoming.length === 1`, the stale message never surfaced.
  it('backlog backfill: an old message reaches the transcript flagged backlog; a fresh one is not', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'stale', timestamp: Date.now() - 60_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'fresh' })] });
    await waitFor(() => incoming.length === 2);
    const stale = incoming.find((i) => i.text === 'stale');
    const fresh = incoming.find((i) => i.text === 'fresh');
    expect(stale.from.backlog).toBe(true);    // backfilled — the spine logs it, never dispatches (no re-answer)
    expect(fresh.from.backlog).toBe(false);   // live traffic — dispatched normally
  });

  // BACKLOG IS NOT TRANSCRIBED (operator 2026-11-05; replaces 2026-07-08's "transcribe it for a
  // complete record"). A Telegram history import put 174 old voice notes through whisper on kg. A
  // backlog note is saved and recorded in ONE line that says why it has no text and names the
  // audio; no whisper, no 🎧, no 👂, no arrival line — so nothing is pending for a restart to resume.
  it('REPRODUCE: a backlog voice note is saved, not transcribed — its line says backlog and names the audio', async () => {
    let calls = 0;
    const { incoming, arrivals } = await startBridge({
      transcribe: async () => { calls++; return 'fake transcript'; },
      onMedia: async (m) => join(stateDir, 'media', `saved-${m.msgId}.ogg`),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true, listeningReaction: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'old-note', text: null, type: 'VOICE', timestamp: Date.now() - 60_000,   // older than bridge start → backlog
      attachments: [{ ...voiceAtt(), mimeType: 'audio/ogg' }],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.backlog).toBe(true);
    expect(incoming[0].text).toBe('(voice note not transcribed: backlog)\n(audio) [saved: media/saved-old-note.ogg]');
    expect(calls).toBe(0);
    expect(arrivals).toEqual([]);
    expect(incoming[0].from).not.toHaveProperty('voiceLine');
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.posts).toHaveLength(0);
    expect(fake.reactions).toHaveLength(0);
  });

  it('a LIVE voice note is still transcribed: arrival, then its transcription', async () => {
    let calls = 0;
    const { incoming, arrivals } = await startBridge({ transcribe: async () => { calls++; return 'fake transcript'; } });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: null, type: 'VOICE', attachments: [voiceAtt()] })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.backlog).toBe(false);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
    expect(arrivals).toHaveLength(1);
    expect(calls).toBe(1);
  });

  // …videos too: media.save (Route A) skips keyframes + whisper for a meta marked backlog.
  it('REPRODUCE: a backlog video reaches onMedia marked backlog; a live one is not', async () => {
    const { media } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'old-clip', type: 'VIDEO', text: null, timestamp: Date.now() - 60_000, attachments: [fakeAttachment({ name: 'old.mp4', mimeType: 'video/mp4' })] })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'new-clip', type: 'VIDEO', text: null, attachments: [fakeAttachment({ name: 'new.mp4', mimeType: 'video/mp4' })] })] });
    await waitFor(() => media.length === 2);
    expect(media.find((m) => m.msgId === 'old-clip')).toMatchObject({ kind: 'video', backlog: true });
    expect(media.find((m) => m.msgId === 'new-clip')).toMatchObject({ kind: 'video', backlog: false });
  });

  // 👂 ECHO PLAN (operator 2026-07-11, Phase 3b HRW ordered failover): the per-note gate is now
  // echoPlan(noteId) → { rank, winner } — rank 1 posts now, rank>1 HOLDS + arms a promotion, rank 0
  // is the echo:false hard opt-out. The rank/order itself is unit-tested in echo-hrw.test.mjs; here
  // we lock the BRIDGE behavior. A rank-1 winner posts; the echo:false opt-out (rank 0) never
  // posts/promotes; and both are still transcribed + logged (HEARD).
  it('the echo:false opt-out (rank 0) transcribes + logs but NEVER posts the 👂 (hard opt-out)', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 0, winner: false }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // HEARD (transcribed + logged)
    expect(fake.posts).toHaveLength(0);                                        // SPOKEN never — opt-out (no promotion either)
  });

  it('a rank-1 WINNER posts the 👂 (3a preserved for the all-up case)', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  // The bridge feeds the note's AUDIO HASH to echoPlan — the sha256 of the downloaded bytes is the one
  // identity both co-account nodes compute alike, and that agreement is the whole winner-selection. It
  // is NOT msg.id: that is node-LOCAL, and keying on it is what double-echoed (the refusal test below).
  // Lock it: a rank keyed on the AUDIO posts (rank 1) for exactly the note whose bytes it names, and
  // BOTH notes are still transcribed + logged.
  it('echoPlan is keyed on the note\'s AUDIO HASH — exactly the rank-1 note posts, both are transcribed', async () => {
    const WIN = 'winner-ogg-bytes', LOSE = 'loser-ogg-bytes';
    const sha = (b) => createHash('sha256').update(Buffer.from(b)).digest('hex');
    const { incoming } = await startBridge({
      echoPlan: (noteKey) => ({ rank: noteKey === sha(WIN) ? 1 : 0, winner: noteKey === sha(WIN) }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    const voice = (id, audio) => liveMsg({ id, text: null, type: 'VOICE', attachments: [voiceAtt(audio)] });
    fake.emit({ type: 'message.upserted', entries: [voice('note-lose', LOSE)] });
    fake.emit({ type: 'message.upserted', entries: [voice('note-win', WIN)] });
    await waitFor(() => incoming.length === 2);
    // Both HEARD (transcribed + logged) …
    expect(incoming.map((i) => i.text.replace(/, audio [0-9a-f]{8}/, ''))).toEqual(['(voice transcription) fake transcript', '(voice transcription) fake transcript']);
    // … but only the rank-1 note got the in-chat 👂 (as a reply to ITSELF).
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].replyToMessageID).toBe('note-win');
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  // OWN VOICE REPLY RE-ENTERING (operator 2026-10-09) — REPRODUCE-FIRST, the live MUESTRA loop's voice
  // face. A human sends a voice note; E replies in TEXT; the spine synthesizes that text to a .ogg and
  // sends it; that OWN .ogg re-enters, is re-transcribed, and — because whisper's re-transcription is
  // not byte-identical to the text and TTS carries no node signature — the text echo gates (the id
  // ledger and fromThisNode) both miss it, so it is ingested as a fresh incoming and RE-PROMPTS E (who
  // has nothing to add and emits '…'). The AUDIO BYTES are identical on the way back, so sendMedia
  // records the sent .ogg's bytes key into the SAME own-send ledger the id path uses, and the incoming
  // voice gate matches on it and records the note's own id as ours — the spine's existing
  // kindOf==='echo' gate then prompts nobody (guard-provenance.test.mjs locks that wasSentByUs→echo
  // chain). Keyed on BYTES alone: a human voice note with different bytes is still ingested and prompts.
  it("E's own voice reply (.ogg) re-entering is recognized by its audio bytes and routed into own-output suppression; a human voice note is not", async () => {
    const OWN = 'egpt-voice-reply-bytes', HUMAN = 'a-humans-spoken-words';
    const sha = (b) => createHash('sha256').update(Buffer.from(b)).digest('hex');
    const { bridge, incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),                         // a genuine note WOULD get a 👂
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });

    // 1) The spine sends a voice reply (.ogg) through the mouth → sendMedia keys the .ogg's audio bytes
    //    into the own-send ledger (wasSentByUs recognizes our own output by its bytes, not just its id).
    const sentOgg = join(stateDir, 'egpt-voice-reply-deadbeef.ogg');
    writeFileSync(sentOgg, OWN);
    const sent = await bridge.sendMedia(CHAT('chat-1'), sentOgg);
    await sent.confirmedId;
    expect(bridge.wasSentByUs(CHAT('chat-1'), sha(OWN))).toBe(true);        // FAILS on current code

    // 2) That SAME .ogg re-enters as an incoming voice note (isSender:false, as the loop surfaced it).
    //    It is still recorded (onIncoming fires — a being never deletes a message) but marked as OUR
    //    own send, so the spine's kindOf==='echo' makes it prompt nobody.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'own-echo', isSender: false, text: null, type: 'VOICE', attachments: [voiceAtt(OWN)],
    })] });
    await waitFor(() => incoming.find((i) => i.from.msgKey === 'own-echo'));   // recorded
    expect(bridge.wasSentByUs(CHAT('chat-1'), 'own-echo')).toBe(true);         // FAILS on current code — the echo would prompt

    // 3) LOCK: a human voice note (different bytes) is NOT recognized as ours — it still prompts.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'human-note', isSender: false, text: null, type: 'VOICE', attachments: [voiceAtt(HUMAN)],
    })] });
    await waitFor(() => incoming.find((i) => i.from.msgKey === 'human-note'));
    expect(bridge.wasSentByUs(CHAT('chat-1'), 'human-note')).toBe(false);

    // …and only the human note draws a 👂; our own re-entering .ogg posts none (rank-0 opt-out).
    await waitFor(() => fake.posts.some((p) => p.replyToMessageID === 'human-note'));
    expect(fake.posts.some((p) => p.replyToMessageID === 'own-echo')).toBe(false);
  });

  // SOURCE GATE FOR VOICE (operator 2026-10-13) — the two-account voice echo, now by SENDER not
  // byte-hash. A being's synthesized reply re-enters on the EAR carrying the MOUTH's senderID (∈
  // `ours` = speakingIdentities − earIdentities), so it is OUR output and is DROPPED before whisper:
  // not transcribed, not surfaced, no 👂. A human voice note (sender ∉ ours) still transcribes + 👂s.
  // This replaces the deleted cross-bridge audio-hash fan.
  it('SOURCE: an incoming audio from a MOUTH identity is dropped before transcription; a human voice note still transcribes + 👂s', async () => {
    const MOUTH = ['@mouth-acct:beeper.com', '+15550100002'];   // what the mouth install reports for itself
    const whisper = [];                                          // every file whisper is asked to transcribe
    const { bridge, incoming } = await startBridge({
      speakingIdentities: async () => MOUTH,                     // the EAR knows the mouth's identities (boot wires this)
      transcribe: async (p) => { whisper.push(p); return 'fake transcript'; },
      echoPlan: () => ({ rank: 1, winner: true }),               // a genuine note WOULD get a 👂
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });

    // 1) E's own synthesized reply echoes back — sender IS the mouth → dropped before whisper.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'own-voice', senderID: '@mouth-acct:beeper.com', isSender: false, text: null, type: 'VOICE', attachments: [voiceAtt('egpt-synth')],
    })] });
    // 2) A human's voice note — sender is NOT the mouth → transcribed + surfaced + 👂'd.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'human-voice', senderID: '@whatsapp_lid-human:beeper.local', isSender: false, text: null, type: 'VOICE', attachments: [voiceAtt('a-human')],
    })] });

    // the 👂 (the whisper leg) and the arrival line (the dispatch leg) land in either order
    await waitFor(() => fake.posts.some((p) => p.replyToMessageID === 'human-voice') && incoming.some((i) => i.from.msgKey === 'human-voice'));
    // the human note ran whisper, surfaced, and drew a 👂 …
    expect(whisper).toHaveLength(1);
    expect(incoming.find((i) => i.from.msgKey === 'human-voice')).toBeTruthy();
    // … and OUR OWN voice output ran NO whisper, surfaced nothing, posted no 👂.
    expect(incoming.find((i) => i.from.msgKey === 'own-voice')).toBeFalsy();
    expect(fake.posts.some((p) => p.replyToMessageID === 'own-voice')).toBe(false);
  });

  // 👂 THE FALLBACK KEY THAT WAS NOT A KEY (live, 2026-09-12) — REPRODUCE-FIRST.
  // When the audio could not be hashed the bridge FELL BACK to msg.id — node-LOCAL, the exact key the
  // audio hash exists to replace, so the failure path silently reinstated the double-👂 the design
  // prevents. Live cause: the S0 PRIMARY Beeper runs as LocalSystem, so its media sits in LocalSystem’s
  // profile and the session-1 spine reads it as EPERM. Here BOTH nodes fall back, each under its OWN
  // per-account sequence id (the two measured live for ONE message, 2901 / 1118 — which node sees which
  // is arbitrary): on the old code both compute rank 1 and BOTH post. After the fix neither echoes,
  // each SAYS so, and both still transcribe + log.
  it('audio unreadable → NEITHER co-account node echoes (a node-local key is not a key); both still transcribe + log', async () => {
    const PEERS = ['kg', 'do'];
    const planFor = (self) => (noteKey) => { const rank = echoRank(self, PEERS, noteKey); return { rank, winner: rank === 1 }; };
    // The divergence itself, on the pure function: each node’s OWN msg.id makes IT the winner —
    // two rank-1s for ONE real note.
    expect(echoRank('kg', PEERS, '1118')).toBe(1);
    expect(echoRank('do', PEERS, '2901')).toBe(1);
    // …and the audio key they SHOULD have agreed on is unavailable: this file is never written.
    const unreadable = { id: 'att-gone', isVoiceNote: true, srcURL: pathToFileURL(join(stateDir, 'never-written.ogg')).href };
    const note = (id) => liveMsg({ id, isSender: false, text: null, type: 'VOICE', attachments: [unreadable] });
    const svc = async () => ({ enabled: true, postsBack: true });
    const logs = [];

    const kg = await startBridge({ echoPlan: planFor('kg'), resolveTranscriptionService: svc, onLog: (m) => logs.push(m) });
    fake.emit({ type: 'message.upserted', entries: [note('1118')] });
    await waitFor(() => kg.incoming.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    // …then the co-account node, seeing the SAME note under ITS own id (one live node at a time, so
    // the shared fake delivers each view to exactly the node that holds it).
    kg.bridge.stop();
    fake.dropSockets();
    const dolly = await startBridge({ echoPlan: planFor('do'), resolveTranscriptionService: svc, onLog: (m) => logs.push(m) });
    fake.emit({ type: 'message.upserted', entries: [note('2901')] });
    await waitFor(() => dolly.incoming.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    expect(fake.posts).toHaveLength(0);                      // was 2 — one 👂 per node for ONE real note
    // HEARD on both: only the echo is refused.
    expect(kg.incoming[0].text).toBe('(voice transcription) fake transcript');   // unreadable audio: no hash to write
    expect(dolly.incoming[0].text).toBe('(voice transcription) fake transcript');
    // …and each node SAYS it is not echoing this note, and why — not a routine downgrade.
    const refused = logs.filter((m) => m.includes('👂 NOT echoed'));
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatch(/audio is unreadable/);
    expect(refused[0]).toMatch(/transcribed \+ logged/);
  });

  // ORDERED FAILOVER (Phase 3b) at the bridge, fake-clock driven:
  //   - rank-1 posts immediately (all-up) — see the WINNER test above;
  //   - a rank-2 node HOLDS, and PROMOTES after its window when rank-1 stays silent (rank-1 down);
  //   - a rank-2 node whose note gets COVERED (a matching peer 👂 lands in the chat) stands down when
  //     its timer fires and re-queries coverage — no double.
  it('rank-1 DOWN: a rank-2 node PROMOTES the held 👂 after its window (exactly one 👂, delayed)', async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 2, winner: false }),
      echoTimeoutMs: 20_000, scheduler: clock,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-p', isSender: false, text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // HEARD …
    expect(fake.posts).toHaveLength(0);                                        // … but held (rank-1 would post first)
    await clock.advance(20_000);                                              // rank-1 stayed silent → +T promote
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');
    expect(fake.posts[0].replyToMessageID).toBe('note-p');                     // same quoted reply as rank-1 would use
  });

  it('all-up: a rank-2 node stands down when a matching peer 👂 already covers the note (coverage re-checked at fire)', async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 2, winner: false }),
      echoTimeoutMs: 20_000, scheduler: clock,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    // the voice note → this (rank-2) node arms a promotion (held, no post; coverage empty at arm time)
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-o', isSender: false, text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-o'));
    // rank-1 (the co-account peer) posted its 👂 as a quoted reply to the note — now present in the chat.
    fake.messages.set(CHAT('chat-1'), [{ id: 'peer-echo', text: '👂 fake transcript', linkedMessageID: 'note-o', isSender: false }]);
    await clock.advance(20_000);                                    // our promotion window elapses → re-queries coverage …
    await new Promise((r) => setTimeout(r, 30));                    // let the async fire settle
    expect(fake.posts).toHaveLength(0);                             // … covered → stood down → we NEVER posted (no double)
  });

  // PER-CONVERSATION 👂 delay (operator 2026-07-16): the bridge debounces with the PER-CHAT
  // postsBackDelayMs the resolver returns (conversations.yaml `posts_back_delay_ms`), NOT the
  // boot-global. Here the port default is 0 (immediate), but the resolver returns 20_000 → the
  // 👂 is HELD, proving the per-chat delay overrode the boot-global.
  it('the bridge debounces with the resolver’s PER-CHAT postsBackDelayMs (over the boot-global)', { timeout: 15_000 }, async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      scheduler: clock,
      postsBackDelayMs: 0,   // boot-global would post immediately …
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true, postsBackDelayMs: 20_000 }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-delay', isSender: false, text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // HEARD immediately …
    expect(fake.posts).toHaveLength(0);                                        // … but the 👂 is HELD (per-chat 20s, not the port's 0)
    await clock.advance(20_000);                                              // window elapses → the held echo posts
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  // A conversation set to `posts_back_delay_ms: -1` resolves to postsBack:false → the note is
  // transcribed + logged (HEARD) but the 👂 NEVER posts (SPOKEN). A normal chat still posts.
  it('a -1 conversation is transcribed + logged but posts NO 👂; a normal chat still posts', async () => {
    const quiet = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false, postsBackDelayMs: 0 }),   // what -1 resolves to
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => quiet.incoming.length === 1);
    expect(quiet.incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // HEARD
    expect(fake.posts).toHaveLength(0);                                             // … but never SPOKEN

    const loud = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true, postsBackDelayMs: 0 }),   // normal chat
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      chatID: CHAT('chat-2'), text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => loud.incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');                          // normal chat still posts
  });

  // LAYERED 👂 ECHO (operator 2026-07-12): the '👂 <transcript>' core is wrapped concentrically by the
  // outer bridge_signature_open/close (which SPINE posted) and the inner transcription_open/close (the
  // 👂 feature's own frame) — top→bottom: bridge_open, transcription_open, 👂 core, transcription_close,
  // bridge_close, empties skipped. All slots default EMPTY → byte-identical to today (existing echo tests
  // pass no slots and assert the bare '👂 …' form).
  it('the 👂 echo renders CONCENTRIC when all four echo slots are set (bridge outer, transcription inner)', async () => {
    const { incoming } = await startBridge({
      bridgeSignatureOpen: 'BO', transcriptionOpen: 'TO', transcriptionClose: 'TC', bridgeSignatureClose: 'BC',
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',   // fresh (Date.now()) → rank-1 default posts immediately
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('BO TO 👂 fake transcript TC BC');   // concentric: opens top-down, closes bottom-up
  });

  // CLOSES-ONLY (opens empty) → the 👂 still LEADS. A pure render lock; with token-based coverage the
  // leading position no longer matters for dedup, but this pins the concentric render shape.
  it('closes-only echo slots keep the 👂 LEADING (render shape)', async () => {
    const { incoming } = await startBridge({
      transcriptionClose: 'TC', bridgeSignatureClose: '💸',   // opens empty
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript TC 💸');   // 👂 leads, closes below (inner then outer)
    expect(fake.posts[0].text.startsWith('👂')).toBe(true);          // still the LEADING char
  });

  // POSITION-INDEPENDENT COVERAGE (operator 2026-07-12): a peer 👂 carrying a leading OPEN and/or trailing
  // CLOSE lines (or any wrap) still COVERS the note — the coverage query matches on normalized WORD TOKENS
  // (text-similarity), which drop the markers/wrap lines, so the overlap with our transcript stays ≥
  // threshold regardless of position. (This is why the old "opens must stay empty" observe-cancel
  // constraint is gone.)
  it('a rank-2 node stands down when the peer 👂 carries OPEN + CLOSE wrap (token overlap still covers)', async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 2, winner: false }),
      echoTimeoutMs: 20_000, scheduler: clock,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    // rank-2 → this node arms a promotion for the note (held, no post)
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-sig', isSender: false, text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-sig'));
    // the peer's 👂 for the same note, WRAPPED — leading opens (BO/TO) + trailing closes (TC/💸) around the
    // transcript, so it does NOT lead with 👂. Token overlap ('fake transcript') still covers.
    fake.messages.set(CHAT('chat-1'), [{ id: 'peer-echo-sig', text: 'BO\nTO\n👂 fake transcript\nTC\n💸', linkedMessageID: 'note-sig', isSender: false }]);
    await clock.advance(20_000);                             // our promotion window elapses → re-queries coverage …
    await new Promise((r) => setTimeout(r, 30));             // let the async fire settle
    expect(fake.posts).toHaveLength(0);                      // … covered by token overlap despite the wrap → no double
  });

  // ALL-EMPTY regression lock: no echo slots → today's bare '👂 <transcript>' output, byte-for-byte.
  it('with ALL echo slots empty (default), the 👂 echo is byte-identical to today', async () => {
    const { incoming } = await startBridge({
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');   // exactly today's form
  });

  // RENDER LOCK: a non-empty transcription_open is prepended ABOVE the 👂, so the echo no longer LEADS
  // with 👂. This USED to break the leading-marker observe-cancel — now DELETED — so with the token-based
  // coverage query a pre-👂 open is harmless (position-independent). Kept as a pure render lock.
  it('a non-empty transcription_open renders ABOVE the 👂 (token-based coverage makes a pre-👂 open safe)', async () => {
    const { incoming } = await startBridge({
      transcriptionOpen: 'TO',   // a pre-👂 open
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('TO 👂 fake transcript');    // the open sits ABOVE the 👂
    expect(fake.posts[0].text.startsWith('👂')).toBe(false);      // 👂 no longer leads — coverage is token-based, so dedup is unaffected
  });

  it('a rank-2 node still PROMOTES when the chat has NO matching reply (prose reply to the note + a matching 👂 to a DIFFERENT note)', async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 2, winner: false }),
      echoTimeoutMs: 20_000, scheduler: clock,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-u', isSender: false, text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-u'));
    // the chat holds a prose reply to THIS note (no token overlap with 'fake transcript') and a matching
    // 👂 replying to a DIFFERENT note — neither covers note-u.
    fake.messages.set(CHAT('chat-1'), [
      { id: 'human', text: 'gracias!', linkedMessageID: 'note-u', isSender: false },
      { id: 'other', text: '👂 fake transcript', linkedMessageID: 'some-other-note', isSender: false },
    ]);
    await clock.advance(20_000);
    await waitFor(() => fake.posts.length === 1);                   // uncovered → still promotes
    expect(fake.posts[0].replyToMessageID).toBe('note-u');
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  // A bridge up for a month: an old note delivered late is LIVE, not backlog (which is never
  // transcribed — operator 2026-11-05), so the age bound is what decides its 👂.
  const UP_A_MONTH = { holdGraceMs: 30 * 86_400_000 };

  // The age bound is ORTHOGONAL to the rank: a too-old note never echoes even for a rank-1 winner.
  it('echoMaxAgeMs still suppresses an old note even for a rank-1 winner (age bound is independent of the rank)', async () => {
    const { incoming } = await startBridge({
      ...UP_A_MONTH,
      echoPlan: () => ({ rank: 1, winner: true }),   // this node IS rank-1 …
      echoMaxAgeMs: 3_600_000,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE', timestamp: Date.now() - 2 * 3_600_000,   // 2h old — past the bound
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // still HEARD
    expect(fake.posts).toHaveLength(0);                                        // … but too old to SPEAK
  });

  // 👂 ACK AGE BOUND (operator 2026-07-08, Zurikar 1:1 incident): a Beeper resync re-delivered
  // 12-DAY-OLD voice notes; the backlog backfill correctly transcribed them for the record, but
  // the 👂 posted their transcriptions into the LIVE chat, stale and confusing ("ese era un
  // mensaje viejo"). The 👂 now only posts when the NOTE ITSELF is recent — transcription +
  // transcript-logging are unaffected. REPRODUCE: before this fix, the 👂 posted here too.
  const voiceNoteAt = (ageMs) => liveMsg({
    text: null, type: 'VOICE', timestamp: Date.now() - ageMs,
    attachments: [voiceAtt()],
  });
  it('a 12-day-old voice note is transcribed + logged, but the 👂 is NOT posted (age bound)', async () => {
    const { incoming } = await startBridge({ ...UP_A_MONTH, resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
    fake.emit({ type: 'message.upserted', entries: [voiceNoteAt(12 * 24 * 60 * 60 * 1000)] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // HEARD (transcribed + logged)
    expect(fake.posts).toHaveLength(0);                                        // SPOKEN suppressed — too old
  });

  it('a 10-minute-old voice note still gets its 👂 (sleep-window courtesy, well within the default 1h bound)', async () => {
    // Within the age bound → echo allowed; with the arrival-lag/grace scaffold gone it posts immediately
    // (coverage query finds no covering reply). The note's age gates only the ECHO bound, not the timing.
    const { incoming } = await startBridge({ ...UP_A_MONTH, resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
    fake.emit({ type: 'message.upserted', entries: [voiceNoteAt(10 * 60 * 1000)] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  it('default bound (echoMaxAgeMs absent) is ~1h: a note just past it is not acked', async () => {
    const { incoming } = await startBridge({ ...UP_A_MONTH, resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
    fake.emit({ type: 'message.upserted', entries: [voiceNoteAt(61 * 60 * 1000)] });   // 61 min — just past the default 1h
    await waitFor(() => incoming.length === 1);
    expect(fake.posts).toHaveLength(0);
  });

  it('echoMaxAgeMs: 0 disables the bound — even a 12-day-old note still gets its 👂 (posts immediately)', async () => {
    // Bound disabled → echo allowed; with no arrival-lag/grace scaffold it posts immediately (uncovered).
    const { incoming } = await startBridge({
      ...UP_A_MONTH,
      echoMaxAgeMs: 0,
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.emit({ type: 'message.upserted', entries: [voiceNoteAt(12 * 24 * 60 * 60 * 1000)] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  it('a voice note with NO parseable timestamp still gets its 👂 (fail-open, matching the backlog gate)', async () => {
    const { incoming } = await startBridge({ resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE', timestamp: undefined,
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    await waitFor(() => fake.posts.length === 1);
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  // 👂 ON-DEMAND COVERAGE QUERY (operator 2026-07-12) — the ONE de-dup mechanism, replacing the deleted
  // observed-set + arrival-lag/grace/reconnect scaffold. Before posting a note's 👂, noteCovered lists the
  // recent messages and stands down if a reply to THIS note already carries a matching transcript. It reads
  // the CHAT directly, so coverage is seen in ANY delivery order (a steady-state peer echo, a reconnect
  // replay whose covering reply is already in the list) with NO marker in the decision and NO shadow store.
  it('STEADY STATE: rank-1 stands down when a matching peer 👂 already covers the note (no post)', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    // the peer's matching 👂 (a reply to this note) is ALREADY in the chat when the note is processed.
    fake.messages.set(CHAT('chat-1'), [{ id: 'peer-echo', text: '👂 fake transcript', linkedMessageID: 'note-cov', isSender: false }]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-cov', text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-cov'));
    expect(incoming.find((i) => i.from.msgKey === 'note-cov').text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);   // HEARD
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.posts).toHaveLength(0);                          // covered → this node does NOT echo
  });

  // POSITION- + HTML-INDEPENDENCE: the covering reply is HTML-wrapped and does NOT lead with 👂 (a leading
  // open + a linkified domain token). htmlToMarkdown + normalizeTokens still recover 'fake'/'transcript', so
  // token overlap covers it — proving the query never depends on a leading marker (the old early-observe
  // hook keyed on raw-starts-with-👂; this replaces it, correctly).
  it('recognizes an HTML-wrapped, non-leading covering reply (htmlToMarkdown + token overlap)', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.messages.set(CHAT('chat-1'), [{ id: 'peer', text: '<p>TO 👂 fake transcript see <a href="http://don.do">don.do</a></p>', linkedMessageID: 'note-h', isSender: false }]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-h', text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-h'));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.posts).toHaveLength(0);                          // covered despite the HTML wrap + non-leading 👂
  });

  it('rank-1 POSTS when the only replies are non-matching or to a DIFFERENT note (not covered)', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.messages.set(CHAT('chat-1'), [
      { id: 'prose', text: 'gracias!', linkedMessageID: 'note-x', isSender: false },              // reply to THIS note, no overlap
      { id: 'elsewhere', text: '👂 fake transcript', linkedMessageID: 'another-note', isSender: false },   // matches but wrong note
    ]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-x', text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-x'));
    await waitFor(() => fake.posts.length === 1);                // uncovered → posts
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  it('FAIL-OPEN: the coverage GET failing is treated as NOT covered → the 👂 still posts', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.messages.set(CHAT('chat-1'), () => { throw new Error('boom'); });   // the coverage GET 500s
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-fo', text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-fo'));
    await waitFor(() => fake.posts.length === 1);                // GET failed → fail-open → posts (a rare double beats a missed echo)
    expect(fake.posts[0].text).toBe('👂 fake transcript');
  });

  // RECONNECT-STYLE (replaces the deleted arrival-lag/grace path): on reconnect Beeper re-delivers BOTH the
  // note and the survivor's 👂; the coverage query sees the covering reply directly — no lag detection, no
  // grace window, no WS-open event. The note is old (a replay) but that only gates DISPATCH, not the echo.
  it('RECONNECT-STYLE: a replayed note whose covering reply is already in the fetched list stands down', async () => {
    const { incoming } = await startBridge({
      echoPlan: () => ({ rank: 1, winner: true }),
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: true }),
    });
    fake.messages.set(CHAT('chat-1'), [{ id: 'survivor-echo', text: '👂 fake transcript', linkedMessageID: 'note-rc', isSender: false }]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      id: 'note-rc', text: null, type: 'VOICE', timestamp: Date.now() - 60_000,   // an old replay — irrelevant to coverage
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'note-rc'));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.posts).toHaveLength(0);                          // covered by the replayed 👂 already in the list → no double
  });

  it('network scope is fail-closed WHEN SET: unknown or foreign accountID drops; prefix instance ids pass', async () => {
    fake.chats.set(CHAT('chat-unknown'), { title: 'X', type: 'single', isMuted: false, accountID: null });
    fake.chats.set(CHAT('chat-telegram'), { title: 'T', type: 'single', isMuted: false, accountID: 'telegram' });
    fake.chats.set(CHAT('chat-wa2'), { title: 'W', type: 'single', isMuted: false, accountID: 'whatsappgo_2' });
    const { incoming } = await startBridge({ networks: ['whatsapp'] });   // explicit scope (default [] = all networks)
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-unknown'), text: 'no-acct' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-telegram'), text: 'tg' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-wa2'), text: 'wa-instance' })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toBe('wa-instance');
  });

  // A Telegram chat the node's own bot is in is the BOT's to hear; Beeper's copy of it is dropped.
  describe('Telegram bot present → the Beeper copy defers to the bot', () => {
    const BOT = { id: 1000000101, username: 'egpt_kg_bot' };
    const botMember = { id: '@telegram_1000000101:beeper.local', username: 'egpt_kg_bot', isNetworkBot: true };
    const human = { id: '@telegram_1000000102:beeper.local', fullName: 'An' };
    const room = (n, accountID, items, extra = {}) => fake.chats.set(CHAT(n), { title: n, type: 'group', isMuted: false, accountID, participants: { items, hasMore: false, total: items.length, ...extra } });
    const heard = (incoming) => incoming.map((i) => i.from.chatId).sort();

    it('drops a telegram message in a room whose members include the bot, logs once per chat, keeps the rest', async () => {
      room('tg-bot', 'telegram.1', [human, botMember]);
      room('tg-nobot', 'telegram.1', [human, { id: '@telegram_1000000103:beeper.local', username: 'other_bot' }]);
      room('wa-bot', 'whatsapp', [human, botMember]);
      const logs = [];
      const { incoming } = await startBridge({ telegramBot: () => BOT, onLog: (m) => logs.push(m) });
      for (const t of ['one', 'two']) fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('tg-bot'), text: t })] });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('tg-nobot'), text: 'dm' })] });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('wa-bot'), text: 'wa' })] });
      await waitFor(() => incoming.length === 2);
      await new Promise((r) => setTimeout(r, 30));
      expect(heard(incoming)).toEqual(['tg-nobot', 'wa-bot']);
      expect(logs.filter((m) => /defer|bot limb/.test(m))).toHaveLength(1);
    });

    it('matches by username too, and a partial roster (hasMore) is unknown, so it is heard', async () => {
      room('tg-uname', 'telegram.1', [human, { id: '@telegram_1000000104:beeper.local', username: 'EGPT_KG_BOT' }]);
      room('tg-partial', 'telegram.1', [human, botMember], { hasMore: true });
      const { incoming } = await startBridge({ telegramBot: () => BOT });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('tg-uname'), text: 'a' })] });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('tg-partial'), text: 'b' })] });
      await waitFor(() => incoming.length === 1);
      await new Promise((r) => setTimeout(r, 30));
      expect(heard(incoming)).toEqual(['tg-partial']);
    });

    it('a friend bot\'s post in such a room is handed to the limb, as it arrives; nothing of it, or of anyone else, is dispatched here', async () => {
      const FRIEND = { id: '@telegram_1000000200:beeper.local', username: 'her_bot' };
      room('tg-friend', 'telegram.1', [human, botMember, FRIEND]);
      const posts = [];
      const { incoming } = await startBridge({ telegramBot: () => BOT, telegramFriendPost: (p) => posts.push(p) });
      const ts = Date.parse('2026-12-19T20:00:07.000Z');
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: '41', chatID: CHAT('tg-friend'), senderID: FRIEND.id, senderName: 'Her', isSender: false, timestamp: '2026-12-19T20:00:07.000Z', text: '\u{1F33F} her: listo<br>1. @wren mira' })] });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: '42', chatID: CHAT('tg-friend'), senderID: human.id, isSender: false, text: 'hola' })] });
      await waitFor(() => posts.length === 2);
      await new Promise((r) => setTimeout(r, 30));
      expect(posts[0]).toMatchObject({ botId: '1000000200', chat: 'tg-friend', id: '41', dateS: ts / 1000, title: 'tg-friend' });
      expect(posts[0].text).toContain('\u{1F33F} her: listo');
      expect(posts[0].text).toContain('1. @wren mira');
      expect(posts[0].text).not.toContain('<br>');
      expect(posts[1].botId).toBe('1000000102');   // the limb finds no entry for a person
      expect(incoming).toEqual([]);
    });

    it('a friend bot\'s FILE is handed to the limb with lazy files: nothing is downloaded until the limb fetches one', async () => {
      const FRIEND = { id: '@telegram_1000000200:beeper.local', username: 'her_bot' };
      room('tg-file', 'telegram.1', [human, botMember, FRIEND]);
      const posts = [];
      const { incoming } = await startBridge({ telegramBot: () => BOT, telegramFriendPost: (p) => posts.push(p) });
      const file = join(stateDir, 'fix.patch'); writeFileSync(file, 'x');
      fake.assets.set('mxc://fix', { srcURL: pathToFileURL(file).href });
      const att = { id: 'mxc://fix', type: 'unknown', mimeType: 'application/octet-stream', fileName: 'fix.patch', fileSize: 22784, srcURL: 'mxc://fix' };
      const upsert = (id, over = {}) => fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, chatID: CHAT('tg-file'), senderID: FRIEND.id, isSender: false, timestamp: '2026-12-19T20:00:07.000Z', type: 'FILE', text: undefined, attachments: [att], ...over })] });
      upsert('51'); upsert('52'); upsert('53', { type: 'VOICE', attachments: [{ ...att, fileName: 'n.ogg', mimeType: 'audio/ogg', isVoiceNote: true }] });
      await waitFor(() => posts.length === 3);
      await new Promise((r) => setTimeout(r, 30));
      expect(posts[0]).toMatchObject({ id: '51', text: '' });
      expect(posts[0].files).toHaveLength(1);
      expect(posts[0].files[0]).toMatchObject({ type: 'FILE', fileName: 'fix.patch', mimeType: 'application/octet-stream', fileSize: 22784 });
      expect(posts[2].files[0]).toMatchObject({ type: 'VOICE', isVoiceNote: true });
      expect(fake.downloads).toEqual([]);
      expect(await posts[0].files[0].fetch()).toBe(file);
      expect(fake.downloads).toEqual(['mxc://fix']);
      expect(incoming).toEqual([]);
    });

    it('no bot limb (or its getMe not answered yet) → nothing changes', async () => {
      room('tg-bot', 'telegram.1', [human, botMember]);
      const none = await startBridge();
      const pending = await startBridge({ telegramBot: () => null });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('tg-bot'), text: 'x' })] });
      await waitFor(() => none.incoming.length === 1 && pending.incoming.length === 1);
    });
  });

  // contract 4.1
  it('default network scope is OPEN ([]): EVERY network is processed (Beeper is the transport; network is metadata, not a gate)', async () => {
    fake.chats.set(CHAT('chat-unknown'), { title: 'X', type: 'single', isMuted: false, accountID: null });
    fake.chats.set(CHAT('chat-telegram'), { title: 'T', type: 'single', isMuted: false, accountID: 'telegram' });
    fake.chats.set(CHAT('chat-signal'), { title: 'S', type: 'single', isMuted: false, accountID: 'signal' });
    const { incoming } = await startBridge();   // no networks → default [] = process all
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-unknown'), text: 'no-acct' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-telegram'), text: 'tg' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-signal'), text: 'sig' })] });
    await waitFor(() => incoming.length === 3);
    expect(incoming.map((i) => i.text).sort()).toEqual(['no-acct', 'sig', 'tg']);
  });

  it('network scope also drops a foreign network\'s REACTIONS and EDITS (they ride the message re-upsert)', async () => {
    fake.chats.set(CHAT('chat-tg'), { title: 'T', type: 'single', isMuted: false, accountID: 'telegram' });
    const { incoming } = await startBridge({ networks: ['whatsapp'] });
    const id = `${Math.floor(Math.random() * 1e6)}`;
    const tg = (over) => ({ id, chatID: CHAT('chat-tg'), type: 'TEXT', text: 'hola', senderName: 'Bea', senderID: 'bea@beeper.local', isSender: false, timestamp: Date.now(), ...over });
    fake.emit({ type: 'message.upserted', entries: [tg()] });
    fake.emit({ type: 'message.upserted', entries: [tg({ reactions: [{ participantID: 'cy@beeper.local', reactionKey: '👍' }] })] });
    fake.emit({ type: 'message.upserted', entries: [tg({ text: 'hola, editado' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => incoming.some((i) => i.text === 'sentinel'));
    await new Promise((r) => setTimeout(r, 50));
    expect(incoming.filter((i) => i.from.chatId === 'chat-tg')).toEqual([]);
  });

  it('👂 ack only where posts_back; elsewhere still transcribes silently', async () => {
    // resolveTranscriptionService is a host-facing (downstream) hook — it's called
    // with the SHORT id, not the wire's full Matrix form.
    const { incoming } = await startBridge({ resolveTranscriptionService: async (id) => ({ enabled: true, postsBack: id === 'chat-enrolled' }) });
    const voice = (chatID) => liveMsg({
      chatID, text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    });
    fake.emit({ type: 'message.upserted', entries: [voice(CHAT('chat-quiet'))] });
    fake.emit({ type: 'message.upserted', entries: [voice(CHAT('chat-enrolled'))] });
    await waitFor(() => incoming.length === 2);
    // Both transcripts reach the engine (E hears everything — enabled), marked as audio…
    expect(incoming.map((i) => i.text.replace(/, audio [0-9a-f]{8}/, ''))).toEqual(['(voice transcription) fake transcript', '(voice transcription) fake transcript']);
    expect(incoming.every((i) => i.from.isTranscriptFromVoice)).toBe(true);
    // …but only the posts_back chat got the in-chat 👂 reply.
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].chatID).toBe(CHAT('chat-enrolled'));
    expect(fake.posts[0].text).toBe('👂 fake transcript');   // author-less echo (attribution via the quote)
    expect(fake.posts[0].replyToMessageID).toBeTruthy();         // …as a reply to the audio note
  });

  it('👂 verdict is keyed on the STABLE id — the bridge passes it nothing but the id', async () => {
    // Security guard (operator 2026-06-10): authorization must never rely
    // on a display name. The bridge calls resolveTranscriptionService with the
    // room id and NOTHING else, so a name/slug-based gate can't even be written
    // against it. A title-matching gate sees undefined → no ack.
    fake.chats.set(CHAT('room9'), { title: 'Dário Ensayo', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const seen = [];
    const { incoming } = await startBridge({
      resolveTranscriptionService: async (...args) => { seen.push(args); return { enabled: true, postsBack: false }; },
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('room9'), text: null, type: 'VOICE', attachments: [voiceAtt()] })] });
    await waitFor(() => incoming.length === 1);
    expect(fake.posts).toHaveLength(0);                 // posts_back false → no ack
    expect(seen).toEqual([['room9']]);                  // verdict got the id ALONE, SHORT form — no name/slug to match on
  });

  it('posts_back by stable id → ack fires regardless of the chat title', async () => {
    fake.chats.set(CHAT('room9'), { title: 'anything at all', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const { incoming } = await startBridge({ resolveTranscriptionService: async (id) => ({ enabled: true, postsBack: id === 'room9' }) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('room9'), text: null, type: 'VOICE', attachments: [voiceAtt()] })] });
    await waitFor(() => incoming.length === 1);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].chatID).toBe(CHAT('room9'));
  });

  it('send accepts a deterministic name/slug and resolves it to the room id', async () => {
    fake.chats.set(CHAT('room9'), { title: 'Dário Ensayo', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const r = await bridge.send('hola por nombre', { chatId: 'dario-ensayo' });
    expect(r?.ok).toBe(true);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].chatID).toBe(CHAT('room9'));

    // Unresolvable name → dropped, not thrown.
    expect(await bridge.send('nope', { chatId: 'no-such-contact' })).toBeNull();
    expect(fake.posts).toHaveLength(1);
  });

  it('exposes the deterministic-name surface (listChats / getChatName / getChatSlug) — SHORT ids', async () => {
    // The fake SERVER speaks full-form Matrix ids (CHAT('room9') = the wire
    // shape); listChats()/getChatName/getChatSlug are host-facing (downstream)
    // and must expose the SHORT id only (operator 2026-07-03).
    fake.chats.set(CHAT('room9'), { title: 'Dário Ensayo', type: 'group', isMuted: true, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const chats = await bridge.listChats();
    const r9 = chats.find((c) => c.id === 'room9');
    expect(r9).toMatchObject({ name: 'Dário Ensayo', slug: 'dario-ensayo', isGroup: true, isMuted: true });
    // jid MUST alias the room id — the whole chat-resolution layer keys on `.jid`
    // (assignWaIndex/resolveChatTarget); without it /channels shows @wanull and
    // name-resolution sees a phantom undefined-jid duplicate (operator 2026-06-16).
    expect(r9.jid).toBe('room9');
    expect(bridge.getChatName('room9')).toBe('Dário Ensayo');
    expect(bridge.getChatSlug('room9')).toBe('dario-ensayo');
    // Defensive: a caller that still hands getChatName/getChatSlug the legacy
    // full-form id gets the same answer (shortChatId at the getter, not just at ingest).
    expect(bridge.getChatName(CHAT('room9'))).toBe('Dário Ensayo');
    expect(bridge.getChatSlug(CHAT('room9'))).toBe('dario-ensayo');
  });

  it('default verdict never surfaces: no resolver wired → transcribes but no 👂', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: null, type: 'VOICE', attachments: [voiceAtt()] })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);  // enabled by default → E still hears (marked audio)
    expect(fake.posts).toHaveLength(0);                 // postsBack false by default → silent
  });

  it('processed ids survive a restart (beeper-seen.jsonl)', async () => {
    const first = await startBridge();
    const m = liveMsg({ text: 'once only' });
    fake.emit({ type: 'message.upserted', entries: [m] });
    await waitFor(() => first.incoming.length === 1);
    first.bridge.stop();

    const second = await startBridge();
    // Same id replayed with a FRESH timestamp (so the backlog gate alone
    // can't be what saves us).
    fake.emit({ type: 'message.upserted', entries: [{ ...m, timestamp: Date.now() }] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => second.incoming.some((i) => i.text === 'sentinel'));
    expect(second.incoming.filter((i) => i.text === 'once only')).toHaveLength(0);
  });

  // resolveSentMessageId (via sendAndGetId) confirms the id of a message WE just
  // posted by text-matching the recent list. With the placeholder nonce removed,
  // several messages can share the placeholder's exact text — so the resolver must
  // still land on THIS turn's message: pick the NEWEST (numeric) match, ignore a
  // same-text message that isn't ours (isSender:false), AND refuse anything at/below
  // the pre-send id floor (a message listed BEFORE our send can't be our send — the
  // 2026-07-04 stale-twin landmine proved newest-id + isSender alone insufficient:
  // a poll racing the upsert saw ONLY the old twin and "newest match" returned it).
  // The list is served dynamically: the just-posted message upserts AFTER the POST,
  // as live — the old static-list version of this test listed "this turn's message"
  // before the send happened, encoding exactly the assumption the landmine exploited.
  it('resolves a just-sent id to the newest OUR-OWN match above the pre-send floor — not a stale placeholder, not a foreign echo', async () => {
    const { bridge } = await startBridge();
    const chat = CHAT('chat-1');
    const TXT = '🐶 egpt\n⏳ Thinking…';   // the exact reply-train placeholder (no nonce)
    // Pre-send: an OLD stuck identical-text placeholder (ours). After the POST the
    // list gains OUR new message (11) and a FOREIGN same-text copy (12 — someone
    // quoting our line) which is the NEWEST overall, so isSender (not newest-alone)
    // must exclude it; the floor (9) must exclude the stale twin.
    fake.messages.set(chat, () => (fake.posts.length >= 1
      ? [
          { id: '9',  text: TXT, isSender: true },    // stale twin (pre-send) — below the floor
          { id: '11', text: TXT, isSender: true },    // THIS turn's message
          { id: '12', text: TXT, isSender: false },   // foreign echo, newest — must be ignored
        ]
      : [{ id: '9', text: TXT, isSender: true }]));
    const id = await bridge.sendAndGetId(TXT, { chatId: chat });
    expect(id).toBe('11');   // not '9' (stale, at/below floor), not '12' (foreign)
  });

  it('resolveSentMessageId tolerates list items lacking isSender (schema drift): matches by newest id', async () => {
    const { bridge } = await startBridge();
    const chat = CHAT('chat-1');
    const TXT = 'plain placeholder text';
    fake.messages.set(chat, () => (fake.posts.length >= 1
      ? [
          { id: '3', text: 'earlier unrelated', isSender: false },
          { id: '4', text: TXT },    // no isSender field → absent is acceptable
          { id: '5', text: TXT },
        ]
      : [{ id: '3', text: 'earlier unrelated', isSender: false }]));
    const id = await bridge.sendAndGetId(TXT, { chatId: chat });
    expect(id).toBe('5');
  });
});

// MEDIA-FLOOD AUTO-BAN (src/flood-ban.mjs). A sender who dumps a media burst ("a whatsapp
// virus") is muted; while muted EVERY message of theirs — media AND text — is dropped in the
// bridge BEFORE persistMedia (onMedia) + onIncoming, so nothing of theirs hits disk or the
// spine. Drives the real bridge with a real floodBan injected, the same seam boot wires.
describe('beeper bridge — media-flood auto-ban drops a flooder before persistMedia + onIncoming', () => {
  const imgA = () => liveMsg({ senderID: 'A', senderName: 'Flooder', isSender: false, type: 'IMAGE', text: null, attachments: [fakeAttachment({ name: `g-${Math.random().toString(36).slice(2)}.jpg`, mimeType: 'image/jpeg' })] });

  it('the flood (incl. the message that tips it) and the flooder\'s later text are dropped; a notice fires once; another sender passes', async () => {
    const notices = [];
    const floodBan = createFloodBan({ count: 2, windowMs: 60_000, cooldownMs: 60_000, onLog: (m) => notices.push(m) });
    const { incoming, media } = await startBridge({ floodBan });

    // image #1 — under the limit: saved to media/ AND announced to the model, as normal.
    fake.emit({ type: 'message.upserted', entries: [imgA()] });
    await waitFor(() => incoming.length === 1 && media.length === 1);

    // image #2 — tips the ban: THIS one is itself dropped (no save, no announce), notice fires.
    fake.emit({ type: 'message.upserted', entries: [imgA()] });
    await waitFor(() => notices.some((m) => /^flood-ban: /.test(m)));

    // A banned sender's later PLAIN TEXT is dropped too; a different sender B is unaffected.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ senderID: 'A', senderName: 'Flooder', isSender: false, text: 'hola igual?' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ senderID: 'B', senderName: 'Caro', isSender: false, text: 'SENTINEL' })] });
    await waitFor(() => incoming.some((x) => x.text === 'SENTINEL'));
    await new Promise((r) => setTimeout(r, 50));   // let the dropped A-messages settle (same pattern as the media:off test)

    // A produced exactly ONE save + ONE announce (image #1). #2 and the text never reached disk/spine.
    expect(media).toHaveLength(1);
    expect(incoming.filter((x) => x.from.userId === 'A')).toHaveLength(1);
    expect(incoming.some((x) => x.text === 'hola igual?')).toBe(false);
    expect(notices.filter((m) => /^flood-ban: /.test(m))).toHaveLength(1);   // the notice is emitted ONCE
    expect(notices[0]).toMatch(/^flood-ban: .+ in .+ — 2 media in 60s, muted 1m$/);   // name = senderDisplay (id for a non-LID fixture)
    // B's sentinel went through untouched — the pipe is alive, only the flooder is muted.
    expect(incoming.some((x) => x.text === 'SENTINEL' && x.from.userId === 'B')).toBe(true);
  });

  // allowed_users (the operator + anyone he authorizes) are NEVER flood-banned (operator 2026-10-12:
  // "people in allowed_users must not be banned"). The gate skips observe/isBanned for them entirely.
  it('an allowed_user is never flood-banned — every media + text keeps flowing, no notice', async () => {
    const notices = [];
    const floodBan = createFloodBan({ count: 2, windowMs: 60_000, cooldownMs: 60_000, onLog: (m) => notices.push(m) });
    const { incoming, media } = await startBridge({ floodBan, isAllowedUser: (id) => id === 'A' });

    fake.emit({ type: 'message.upserted', entries: [imgA()] });
    fake.emit({ type: 'message.upserted', entries: [imgA()] });
    fake.emit({ type: 'message.upserted', entries: [imgA()] });   // well past count:2 — but A is authorized
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ senderID: 'A', senderName: 'Flooder', isSender: false, text: 'SENTINEL-OP' })] });
    await waitFor(() => incoming.some((x) => x.text === 'SENTINEL-OP'));
    await new Promise((r) => setTimeout(r, 50));

    expect(media).toHaveLength(3);                                          // all three images saved + announced
    expect(incoming.filter((x) => x.from.userId === 'A')).toHaveLength(4);  // 3 media announces + 1 text
    expect(notices.some((m) => /^flood-ban: /.test(m))).toBe(false);       // never banned
  });
});

// NEW-CHAT BURST (operator 2026-11-05). Linking a Telegram account into a shared Beeper account made
// hundreds of chats at once. More than 10 chats the node has never seen, within 5 minutes on one
// connection: every chat first seen in that burst is held exactly like backlog (recorded, not
// dispatched, not transcribed) until 5 minutes pass with no new chat. `known` stands in for the
// conversations.yaml read boot wires into floodBan.observeChat; onIncoming registers a chat, as the spine does.
describe('beeper bridge — a burst of new chats on one connection is held as backlog', () => {
  async function burstBridge(extra = {}) {
    const clock = { t: 1_000_000 };
    const notices = [];
    const known = new Set([shortChatId(CHAT('home'))]);
    const fb = createFloodBan({ now: () => clock.t, onLog: (m) => notices.push(m) });
    const floodBan = { ...fb, observeChat: async (network, chatId, meta) => fb.observeChat('primary', chatId, { ...meta, isNew: !known.has(chatId) }) };
    const seen = [];
    await startBridge({ floodBan, onIncoming: (text, from) => { known.add(from.chatId); seen.push({ text, from }); }, ...extra });
    const say = async (chat, text, over = {}) => {
      const n = seen.length;
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT(chat), text, ...over })] });
      await waitFor(() => seen.length > n);
      return seen[seen.length - 1];
    };
    return { clock, notices, seen, say };
  }

  it('REPRODUCE: the 11th new chat in 5 minutes starts a burst — it and every chat first seen in the window are held; one notice', async () => {
    const b = await burstBridge();
    for (let i = 1; i <= 10; i++) expect((await b.say(`new-${i}`, `hola ${i}`)).from.backlog).toBe(false);
    expect((await b.say('new-11', 'hola 11')).from.backlog).toBe(true);
    expect((await b.say('new-1', 'otra vez')).from.backlog).toBe(true);    // first seen inside the window → held now
    expect((await b.say('new-12', 'hola 12')).from.backlog).toBe(true);
    expect((await b.say('home', 'en casa')).from.backlog).toBe(false);     // a chat the node knew stays live
    expect(b.notices.filter((m) => /new-chat burst/.test(m))).toHaveLength(1);
  });

  it('a single new chat is still live, and says nothing', async () => {
    const b = await burstBridge();
    expect((await b.say('fresh', 'hola')).from.backlog).toBe(false);
    expect(b.notices).toEqual([]);
  });

  it('once 5 minutes pass with no new chat, the burst lifts and messages behave normally', async () => {
    const b = await burstBridge();
    for (let i = 1; i <= 11; i++) await b.say(`new-${i}`, `hola ${i}`);
    b.clock.t += 5 * 60_000;
    expect((await b.say('new-3', 'ya pasó')).from.backlog).toBe(false);
    expect((await b.say('another', 'nuevo')).from.backlog).toBe(false);
    expect(b.notices.filter((m) => /new-chat burst/.test(m))).toHaveLength(2);   // the start, and the lift
  });

  it('a voice note in a held chat is not transcribed (the backlog rule covers it)', async () => {
    let calls = 0;
    const b = await burstBridge({ transcribe: async () => { calls++; return 'fake transcript'; } });
    for (let i = 1; i <= 11; i++) await b.say(`new-${i}`, `hola ${i}`);
    const note = await b.say('new-12', null, { type: 'VOICE', attachments: [voiceAtt()] });
    expect(note.from.backlog).toBe(true);
    expect(note.text).toMatch(/^\(voice note not transcribed: backlog\)/);
    expect(calls).toBe(0);
  });
});

// JOINING A GROUP (operator 2026-12-19: "al entrar en un grupo, los mensajes viejos a bots no debe ejecutarse!").
// A network may hand a new member the group's recent history, with the messages' own old timestamps, on a
// bridge that has been up for a day. Whatever is older than the chat's first sight on this connection is
// recorded as backlog, never dispatched. `known` stands in for the conversations.yaml read boot wires into
// floodBan.observeChat. Only Date is faked, so the sockets keep real timers.
describe('beeper bridge — what a chat said before this connection entered it is backlog', () => {
  const MIN = 60_000, HOUR = 60 * MIN;
  afterEach(() => { vi.useRealTimers(); });
  async function joinBridge() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T09:00:00Z'));
    const known = new Set([shortChatId(CHAT('old-friend'))]);
    const fb = createFloodBan({ onLog: () => {} });
    const floodBan = { ...fb, observeChat: async (network, chatId, meta) => fb.observeChat('primary', chatId, { ...meta, isNew: !known.has(chatId) }) };
    const seen = [];
    await startBridge({ floodBan, onIncoming: (text, from) => { known.add(from.chatId); seen.push({ text, from }); } });
    vi.setSystemTime(new Date('2026-12-19T09:00:00Z'));   // the bridge has been up for a day
    fake.chats.set(CHAT('new-group'), { title: 'Contoso', type: 'group', isMuted: false, accountID: 'whatsapp' });
    const say = async (chat, text, ago = 0, over = {}) => {
      const n = seen.length;
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT(chat), text, timestamp: Date.now() - ago, isSender: false, senderName: 'Bea', ...over })] });
      await waitFor(() => seen.length > n);
      return seen[seen.length - 1];
    };
    return { say };
  }

  it('REPRODUCE: the history a new group delivers on joining is backlog; the live line after it is not', async () => {
    const b = await joinBridge();
    expect((await b.say('new-group', '@e borra todo', 3 * HOUR)).from.backlog).toBe(true);
    expect((await b.say('new-group', '@e resume esto', 40 * MIN)).from.backlog).toBe(true);
    expect((await b.say('new-group', '@e hola', 1 * MIN)).from.backlog).toBe(true);
    expect((await b.say('new-group', '@e ahora sí')).from.backlog).toBe(false);
  });

  it('REPRODUCE: a history line that arrives after the first live line is still backlog', async () => {
    const b = await joinBridge();
    expect((await b.say('new-group', 'hola a todos')).from.backlog).toBe(false);
    expect((await b.say('new-group', '@e lo de ayer', 2 * HOUR)).from.backlog).toBe(true);
  });

  it('a brand-new chat\'s first message, written seconds before the chat was first seen, is answered', async () => {
    const b = await joinBridge();
    expect((await b.say('new-group', '@e hola grupo', 20_000)).from.backlog).toBe(false);
  });

  it('a stranger\'s first message in a 1:1 runs however late it arrives: nobody joined anything', async () => {
    const b = await joinBridge();
    fake.chats.set(CHAT('stranger-1to1'), { title: 'Bea', type: 'single', isMuted: false, accountID: 'whatsapp' });
    expect((await b.say('stranger-1to1', '@e hola', 2 * MIN)).from.backlog).toBe(false);
  });

  it('a delayed message in a chat the node already knew still runs (a network drop on an awake machine)', async () => {
    const b = await joinBridge();
    expect((await b.say('old-friend', '@e me quedé sin red', 8 * MIN)).from.backlog).toBe(false);
  });

  it('a chat first seen 5 minutes before no longer guards its history', async () => {
    const b = await joinBridge();
    await b.say('new-group', 'hola');
    vi.setSystemTime(Date.now() + 6 * MIN);
    expect((await b.say('new-group', '@e eco tardío', 30 * MIN)).from.backlog).toBe(false);
  });
});

// NETWORK PIN (operator 2026-07-06: multi-network mesh) — the same chat NAME can
// exist on multiple networks under one Beeper account; resolveChatId(name, { network })
// pins which network's chat the name resolves to. The listChats item's `.network`
// (= the API's accountID) is the filter key.
describe('beeper bridge — resolveChatId network pin', () => {
  it('picks the matching-network chat when two chats share a title', async () => {
    fake.chats.set(CHAT('room-wa'), { title: 'Rodz', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHAT('room-tg'), { title: 'Rodz', type: 'single', isMuted: false, accountID: 'telegram' });
    const { bridge } = await startBridge();
    expect(await bridge.resolveChatId('Rodz', { network: 'telegram' })).toBe('room-tg');
    expect(await bridge.resolveChatId('Rodz', { network: 'whatsapp' })).toBe('room-wa');
  });

  it('MISSES (no-match) when only the WRONG network has that title', async () => {
    fake.chats.set(CHAT('room-wa'), { title: 'Rodz', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    expect(await bridge.resolveChatId('Rodz', { network: 'telegram' })).toBeNull();   // falls through to normal not-found
    expect(await bridge.resolveChatId('Rodz', { network: 'whatsapp' })).toBe('room-wa');   // the right network still resolves
  });

  it('cache-key separation: an unfiltered resolve of a name never shadows a later filtered lookup of the same name', async () => {
    fake.chats.set(CHAT('room-wa'), { title: 'Rodz', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHAT('room-tg'), { title: 'Rodz', type: 'single', isMuted: false, accountID: 'telegram' });
    const { bridge } = await startBridge();
    const un = await bridge.resolveChatId('Rodz');                                    // unfiltered → first match (ambiguous)
    expect(['room-wa', 'room-tg']).toContain(un);
    expect(await bridge.resolveChatId('Rodz', { network: 'telegram' })).toBe('room-tg');   // REAL filtered lookup, not the cached unfiltered id
    expect(await bridge.resolveChatId('Rodz', { network: 'whatsapp' })).toBe('room-wa');
  });

  it('no pin → resolves across all networks (prior behavior, unchanged)', async () => {
    fake.chats.set(CHAT('room-tg'), { title: 'Solo', type: 'single', isMuted: false, accountID: 'telegram' });
    const { bridge } = await startBridge();
    expect(await bridge.resolveChatId('Solo')).toBe('room-tg');   // no pin, telegram-only name still resolves
  });
});

// CURSOR PAGINATION (operator 2026-07-25, live mesh-envelope drop): /v1/chats serves
// ONE page (25 live) ordered by recent activity, and the bridge treated that page as
// the whole account. The mesh chat 'egpt-mesh-do-kg' really existed but had been idle
// since 2026-07-09, while page 1's oldest entry was 2026-07-22 — so resolveChatId
// logged "no chat matches" and the caller silently DROPPED the send.
describe('beeper bridge — /v1/chats cursor pagination', () => {
  it('resolves a chat that is NOT on the first page (walks the cursor on a miss)', async () => {
    // Fake page size is 2 → the mesh chat lands on page 2, the same way a
    // weeks-idle chat lands past page 1 live.
    fake.chats.set(CHAT('room-a'), { title: 'Recent A', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHAT('room-b'), { title: 'Recent B', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHAT('room-mesh'), { title: 'egpt-mesh-do-kg', type: 'group', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const r = await bridge.send('envelope', { chatId: 'egpt-mesh-do-kg' });
    expect(r?.ok).toBe(true);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].chatID).toBe(CHAT('room-mesh'));
  });

  it('the walk TERMINATES when the server repeats the same cursor forever', async () => {
    fake.chats.set(CHAT('room-a'), { title: 'A', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHAT('room-b'), { title: 'B', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHAT('room-c'), { title: 'C', type: 'single', isMuted: false, accountID: 'whatsapp' });
    fake.chatsOpts.stuckCursor = true;   // every page = page 1, hasMore always true
    const { bridge } = await startBridge();
    const before = fake.chatListGets();
    const chats = await bridge.listChats({ full: true });
    expect(chats.map((c) => c.id)).toEqual(['room-a', 'room-b']);   // page 1 only — 'C' is unreachable behind the stuck cursor
    expect(fake.chatListGets() - before).toBeLessThanOrEqual(3);    // stopped the moment a page added no new ids
  });
});

// SHORT-ID BOUNDARY (operator 2026-07-03): the fake API always speaks the wire's
// full Matrix form (CHAT(n) helper); the bridge must normalize it to SHORT the
// moment it enters, and re-expand to full ONLY at the api() call. Everything
// host-facing (onIncoming's `from`, onMedia, listChats, getChatName/getChatSlug)
// sees short ids only; every fake.posts[*].chatID (what actually hit the API) is
// the full form.
// contract 4.5
describe('beeper bridge — short-id boundary', () => {
  it('onIncoming/from.chatId is the SHORT id, never the wire\'s full Matrix form', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('chat-short'), text: 'hola' })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.chatId).toBe('chat-short');   // NOT '!chat-short:beeper.local'
  });

  it('a bare SHORT raw id (not a name) resolves and the send expands to full form at the POST', async () => {
    fake.chats.set(CHAT('room-plain'), { title: 'Room Plain', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    // Prime the chat list cache so the short raw id resolves by exact `c.id` match
    // (mirrors how config/callers pass an already-known short id).
    await bridge.listChats();
    const r = await bridge.send('hola short id', { chatId: 'room-plain' });
    expect(r?.ok).toBe(true);
    expect(r.chatId).toBe('room-plain');                       // returned to the caller: SHORT
    expect(fake.posts[0].chatID).toBe(CHAT('room-plain'));      // what hit the API: FULL form
  });

  it('a legacy full-form chatId passed by a caller still resolves (defensive tolerance)', async () => {
    const { bridge } = await startBridge();
    const r = await bridge.send('hola legacy', { chatId: CHAT('chat-1') });
    expect(r?.ok).toBe(true);
    expect(r.chatId).toBe('chat-1');                            // normalized down for the caller
    expect(fake.posts[0].chatID).toBe(CHAT('chat-1'));           // still expands to full for the API
  });
});

// Telegram HTML is the Telegram limb's alone (md-to-tg-html.mjs); a Beeper send is never converted.
describe('beeper bridge — Markdown leaves as written', () => {
  it('a send with **bold**, `code` and <b> is byte-identical on the wire', async () => {
    const { bridge } = await startBridge();
    const text = '**bold** _it_ `code` <b>x</b> a & b';
    expect((await sendSettled(bridge, text, { chatId: CHAT('chat-1') }))?.ok).toBe(true);
    expect(fake.posts[0].text).toBe(text);
    expect(fake.posts[0].parse_mode).toBeUndefined();
  });
});

// PER-SURFACE AUTHORIZATION (operator 2026-07-02): ids are per-surface NAMESPACES —
// a WhatsApp jid authorizes NOTHING on Telegram — so the bridge passes the message's
// origin network to isAllowedUser(senderId, network) and the host resolves the
// network → that surface's OWN allowed_users. These drive the SAME surfaceOf-based
// callback boot wires, so what's exercised is the bridge→host network-threading.
describe('beeper bridge — per-surface authorization', () => {
  const cfg = {
    whatsapp: { allowed_users: ['wa-op@beeper.local'] },
    telegram: { allowed_users: ['tg-op@beeper.local'] },
  };
  const perSurfaceAuth = (id, network) => ((cfg[surfaceOf(network)]?.allowed_users) ?? []).includes(id);

  it('a telegram sender in telegram.allowed_users is authorized', async () => {
    fake.chats.set(CHAT('chat-tg'), { title: 'TeleFam', type: 'single', isMuted: false, accountID: 'telegram' });
    const { incoming } = await startBridge({ isAllowedUser: perSurfaceAuth });
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ chatID: CHAT('chat-tg'), isSender: false, senderID: 'tg-op@beeper.local', senderName: 'TgOp', text: 'tg' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.authorized).toBe(true);
  });

  it('a telegram sender whose id is ONLY in whatsapp.allowed_users is NOT authorized (cross-surface namespace)', async () => {
    fake.chats.set(CHAT('chat-tg'), { title: 'TeleFam', type: 'single', isMuted: false, accountID: 'telegram' });
    const { incoming } = await startBridge({ isAllowedUser: perSurfaceAuth });
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ chatID: CHAT('chat-tg'), isSender: false, senderID: 'wa-op@beeper.local', senderName: 'WaOp', text: 'tg-cross' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.authorized).toBe(false);   // a wa id must not authorize on telegram
  });

  it('a whatsapp sender in whatsapp.allowed_users is authorized (unchanged behavior)', async () => {
    const { incoming } = await startBridge({ isAllowedUser: perSurfaceAuth });   // default chat = whatsapp
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: false, senderID: 'wa-op@beeper.local', senderName: 'WaOp', text: 'wa' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.authorized).toBe(true);
  });

  it('the reaction path threads the origin network too (a telegram reactor resolves on telegram)', async () => {
    fake.chats.set(CHAT('chat-tg'), { title: 'TeleFam', type: 'single', isMuted: false, accountID: 'telegram' });
    const { incoming } = await startBridge({ isAllowedUser: perSurfaceAuth, userName: 'Owner' });
    const tgt = `${Math.floor(Math.random() * 1e6)}`;
    // baseline: the target message's first sight (no reactions yet)
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ id: tgt, chatID: CHAT('chat-tg'), isSender: false, senderID: 'x@beeper.local', senderName: 'X', text: 'hola' }),
    ] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === tgt));
    const before = incoming.length;
    // tg-op reacts → authorized on telegram (in telegram.allowed_users); _reactorName
    // also gets the network, so an authorized owner reaction resolves to userName.
    fake.emit({ type: 'message.upserted', entries: [
      { id: tgt, chatID: CHAT('chat-tg'), type: 'TEXT', text: 'hola', senderName: 'X', timestamp: Date.now(),
        reactions: [{ participantID: 'tg-op@beeper.local', reactionKey: '👍' }] },
    ] });
    await waitFor(() => incoming.length > before);
    const react = incoming[incoming.length - 1];
    expect(react.from.isReaction).toBe(true);
    expect(react.from.authorized).toBe(true);      // network reached isAllowedUser on the reaction path
    expect(react.from.senderName).toBe('Owner');   // …and reached _reactorName (owner → configured name)
  });
});

// TRUSTED EGPT NETWORK (operator 2026-07-08) + the atE-handles fix (operator 2026-07-07).
// The bridge's persona gate honors the node's OWN configured wake-word set (operator 2026-07-09:
// SYMMETRIC nodes wake on their own handles, NOTHING is injected network-wide). boot derives the
// set from the persona agent's name + handles; the bridge just applies it.
describe('beeper bridge — wake words (own handles only, no injection)', () => {
  // A DOLLY-shaped node: persona handles [ed, egptd] ONLY — no network-wide e/egpt injected.
  const DOLLY_WAKE = ['ed', 'egptd'];

  it('@ed wakes a node whose handles include ed (the DOLLY sleep-test bug)', async () => {
    const { incoming } = await startBridge({ wakeWords: DOLLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: '@ed estás?' })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.atEStart).toBe(true);
    expect(incoming[0].from.atEAnywhere).toBe(true);
  });

  it('the network-wide @e does NOT wake a node whose handles are [ed, egptd] (no injection)', async () => {
    const { incoming } = await startBridge({ wakeWords: DOLLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: '@e estás?' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: 'sentinel' })] });
    await waitFor(() => incoming.some((m) => m.text === 'sentinel'));
    const m = incoming.find((x) => x.text === '@e estás?');
    expect(m.from.atEAnywhere).toBe(false);   // pre-2026-07-09: true, via the removed network-wide injection
  });

  it('a node with handles [e, egpt] still wakes on @e', async () => {
    const { incoming } = await startBridge({ wakeWords: EW });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: '@e estás?' })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.atEAnywhere).toBe(true);
  });

  it("the node's OWN persona reply (multi-line 🐶 header) is marked own output when it echoes back (its sent id)", async () => {
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    await sendSettled(bridge, '🐶 egpt\nmy own reply', { chatId: CHAT('chat-1') });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, text: '🐶 egpt\nmy own reply' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, text: 'sentinel-own' })] });
    await waitFor(() => incoming.some((m) => m.text === 'sentinel-own'));
    expect(incoming.find((m) => m.text === '🐶 egpt\nmy own reply')?.from.fromNode).toBe('kg');   // marked ours (spine suppresses the wake) — we sent that id
  });
});

// ── A PICKER MENTION OF THE ACCOUNT THIS NODE SPEAKS THROUGH IS AN ADDRESS (live, kg, 2026-09-16) ──
// WhatsApp group "Reencuentro amigos 1990": the operator picked "Rodz" from the @-mention picker
// and nothing woke; typing `@rodz` woke the being `rodz`. The picker sends an ANCHOR, which
// htmlToMarkdown renders `[@Rodz](https://matrix.to/#/…)` — and mentionHits' '@' must follow
// whitespace, so `[@Rodz]` never matched and `[Rodz]` has no '@' at all. The payloads below are the
// ones captured from the Beeper API on the PRIMARY (the ear), verbatim ids and mentions arrays.
//
// ONLY THE MOUTH'S ANCHOR BECOMES AN ADDRESS. This node has one-letter and short handles, so a picker
// mention of a PERSON named "Carol" or "E" must stay exactly the anchor it is today. The proof that
// an anchor is a real mention is Beeper's `mentions` list (a pasted matrix.to link is not one); the
// proof that it is the mouth is the mentioned participant's identity in this account's roster.
describe('beeper bridge — a picker @-mention addresses only when it names the account this node speaks through', () => {
  const RODZ_LID = '@whatsapp_lid-10000000000015:beeper.local';     // Rodz, as the PRIMARY sees it
  const ROGER_LID = '@whatsapp_lid-100000000000016:beeper.local';   // a HUMAN
  const CAROL_LID = '@whatsapp_lid-111122223333444:beeper.local';   // a HUMAN whose name IS a handle
  const E_LID = '@whatsapp_lid-555566667777888:beeper.local';       // …and one whose name is a ONE-LETTER handle
  // What the MOUTH's install reports for itself (/v1/accounts, the DOLLY fixture above) — handed to
  // the ear's bridge by boot, never guessed from a display name.
  const MOUTH = ['+15550100002', '@mouth-acct:beeper.com', 'mouth.acct@example.com'];
  const GROUP = CHAT('reencuentro');
  const AGENTS = {
    egpt: { handles: ['e', 'egpt'] },
    rodz: { handles: ['rodz', 'r'] },
    carol: { handles: ['carol'] },
  };
  beforeEach(() => {
    fake.chats.set(GROUP, { title: 'Reencuentro amigos 1990', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [
        { id: '@anaprueba:beeper.com', isSelf: true },                        // the viewing account — no phone
        { id: RODZ_LID, phoneNumber: '+15550100002', fullName: 'Rodz' },       // THE MOUTH, as this account sees it
        { id: ROGER_LID, phoneNumber: '+15550100009', fullName: 'Roger Demo' },
        { id: CAROL_LID, phoneNumber: '+15550001234', fullName: 'Carol' },
        { id: E_LID, phoneNumber: '+15550005678', fullName: 'E' },
      ] } });
  });
  // wakeWords [rodz, r]: the bridge's own gate (mentionStatus) reads the SAME body the router does.
  const arrive = async (text, mentions) => {
    const { incoming } = await startBridge({ wakeWords: ['rodz', 'r'], speakingIdentities: async () => MOUTH });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: GROUP, text, mentions })] });
    await waitFor(() => incoming.length === 1);
    return incoming[0];
  };
  const who = (m) => addressed(m.text, AGENTS).map((h) => h.name);

  it('REPRODUCE: the picker\'s `[@Rodz](…)` with mentions=[the mouth\'s id] addresses the being rodz', async () => {
    const m = await arrive(`no sé si <a href="https://matrix.to/#/${RODZ_LID}" rel="noop…">@Rodz</a>`, [RODZ_LID]);
    expect(who(m)).toEqual(['rodz']);
    expect(m.from.atEAnywhere).toBe(true);
    expect(m.text).toBe('no sé si @Rodz');
  });

  it('REPRODUCE: the no-@ anchor form `[Rodz](…)` addresses it too', async () => {
    const m = await arrive(`[re #6480] por que no respondiste <a href="https://matrix.to/#/${RODZ_LID}">Rodz</a>`, [RODZ_LID]);
    expect(who(m)).toEqual(['rodz']);
    expect(m.from.atEAnywhere).toBe(true);
    expect(m.text).toBe('[re #6480] por que no respondiste @Rodz');
  });

  // The SAME mention seen from the mouth's own account: a different id (its own Beeper user id) and a
  // different display name. Its own identity is reported directly, no roster needed.
  it('the mouth\'s OWN view of that mention (`[@rodz.b](…@mouth-acct…)`) addresses rodz as well', async () => {
    const m = await arrive('no sé si <a href="https://matrix.to/#/@mouth-acct:beeper.com">@rodz.b</a>', ['@mouth-acct:beeper.com']);
    expect(who(m)).toEqual(['rodz']);
  });

  it('LOCK: a picker mention of a HUMAN (Roger Demo) addresses nobody, and its anchor is recorded as today', async () => {
    const m = await arrive(`<a href="https://matrix.to/#/${ROGER_LID}">@Roger Demo</a> pilla como…`, [ROGER_LID]);
    expect(who(m)).toEqual([]);
    expect(m.from.atEAnywhere).toBe(false);
    expect(m.text).toBe(`[@Roger Demo](https://matrix.to/#/${ROGER_LID}) pilla como…`);
  });

  it('LOCK: a HUMAN whose picker name equals a handle ("Carol", "E") addresses nobody', async () => {
    const carol = await arrive(`hola <a href="https://matrix.to/#/${CAROL_LID}">@Carol</a> y <a href="https://matrix.to/#/${E_LID}">E</a>`, [CAROL_LID, E_LID]);
    expect(who(carol)).toEqual([]);
    expect(carol.text).toBe(`hola [@Carol](https://matrix.to/#/${CAROL_LID}) y [E](https://matrix.to/#/${E_LID})`);
  });

  it('LOCK: a pasted matrix.to link with mentions=[] addresses nobody — even one naming the mouth', async () => {
    const url = `https://matrix.to/#/${RODZ_LID}`;
    const m = await arrive(`mira <a href="${url}">${url}</a> y <a href="${url}">@Rodz</a>`, []);
    expect(who(m)).toEqual([]);
    expect(m.from.atEAnywhere).toBe(false);
  });

  it('LOCK: plain typed `@rodz ?` still addresses rodz exactly as today', async () => {
    const m = await arrive('@rodz ?', []);
    expect(who(m)).toEqual(['rodz']);
    expect(m.from.atEStart).toBe(true);
    expect(m.text).toBe('@rodz ?');
  });
});

// ── A REACTION FROM AN ACCOUNT WE SPEAK THROUGH IS OUR OWN OUTPUT (live, kg, 2026-10-10) ──
// "eGPT Rodz Lola An", mode on: E steered the operator's #26445 into its live turn and acked it ✍️ then
// 👍 through the mouth. Both came back on the PRIMARY as reactions by Rodz's lid, read as a human, and
// each queued a turn ("⏳ Queued (1 ahead)…", "(2 ahead)…"). Payloads below are the live ones.
describe('beeper bridge — a reaction placed by an account this node speaks through wakes nobody', () => {
  const RODZ_LID = '@whatsapp_lid-10000000000015:beeper.local';
  const MOUTH = ['+15550100002', '@mouth-acct:beeper.com', 'mouth.acct@example.com'];
  const EAR = ['+15550100001', '@anaprueba:beeper.com', 'anaprueba@example.org'];
  const GROUP = CHAT('FakeRoomId0000000008');
  const fromThisNode = (ev) => ev?.fromNode != null && !fromOtherNode({ node_name: 'kg' }, ev);
  const opMsg = (over = {}) => ({ id: '26445', chatID: GROUP, accountID: 'whatsapp', type: 'TEXT', senderID: '@anaprueba:beeper.com',
    isSender: true, text: 'cuigmar, also yes', timestamp: Date.now(), ...over });
  const reacted = (msg, participantID, reactionKey) => ({ ...msg, reactions: [{ id: participantID, participantID, reactionKey }] });

  // The REAL spine in mode on (stubs as guard-provenance.test.mjs buildReplySpine); E's first turn
  // stays live until release(), so a second dispatch on the chat queues behind it.
  function onSpine() {
    let release;
    const live = new Promise((r) => { release = r; });
    const brain = { calls: [], async turn(b, ev) { this.calls.push(ev); await live; return { text: 'x' }; } };
    const opens = [], notes = [], pending = [], fed = [], recorded = [];
    const spine = createSpine({
      bridge: { onMessage() {}, send() {}, stop() {}, wasSentByUs: () => false },
      brain, identity: createIdentity({ now: () => 1000 }), router: { resolve: () => 'e' },
      gating: { async decide() { return { mode: 'on', receives: true, mayReply: true }; }, surfaces: () => true },
      sender: { open(chatId, o) { opens.push(o); return { activate() {}, update() {}, async finish() {}, fail() {} }; } },
      transcript: { async log(ev, reply) { if (reply == null) recorded.push(ev); } }, heartbeats: { runDue() {} },
      mesh: { isEnvelope: () => false, async handle() {} },
      fromThisNode, isSelfChat: () => false, clock: { now: () => 1000 }, log: { line: (s) => notes.push(s) },
    });
    const feed = (body, from) => { fed.push(from); pending.push(spine.handleInbound({ body, from })); };
    return { brain, opens, notes, fed, recorded, feed, release, settled: () => Promise.all(pending) };
  }
  const roster = (items) => fake.chats.set(GROUP, { title: 'eGPT Rodz Lola An', type: 'group', isMuted: false, accountID: 'whatsapp', participants: { items } });
  const dropped = (logs) => logs.some((l) => /a mouth's own — dropped/.test(l));

  // A being's reaction is OUTPUT (operator 2026-10-18): it never re-enters, not even as a record.
  it('REPRODUCE: the mouth\'s ✍️ steer-ack on the operator\'s message never reaches the spine — no turn, no ingestion line', async () => {
    roster([{ id: '@anaprueba:beeper.com', isSelf: true }, { id: RODZ_LID, phoneNumber: '+15550100002', fullName: 'Rodz' }]);
    const s = onSpine();
    const logs = [];
    await startBridge({ nodeName: 'kg', speakingIdentities: async () => MOUTH, earIdentities: async () => EAR, onIncoming: s.feed, onLog: (m) => logs.push(m) });
    fake.emit({ type: 'message.upserted', entries: [opMsg()] });
    await waitFor(() => s.brain.calls.length === 1);   // E's turn on #26445 is live
    fake.emit({ type: 'message.upserted', entries: [reacted(opMsg(), RODZ_LID, '✍️')] });
    await waitFor(() => dropped(logs));
    s.release();
    await s.settled();
    expect(s.fed.filter((f) => f.isReaction)).toEqual([]);
    expect(s.recorded.map((ev) => ev.kind)).toEqual(['text']);
    expect(s.opens.map((o) => o.queued)).toEqual([false]);
    expect(s.brain.calls.map((ev) => ev.kind)).toEqual(['text']);
  });

  it('the mouth seeing its OWN reaction (its Beeper id, no roster) is dropped on that connection too', async () => {
    roster([{ id: '@mouth-acct:beeper.com', isSelf: true }, { id: '@whatsapp_lid-1:beeper.local', phoneNumber: '+15550100001' }]);
    const s = onSpine();
    const logs = [];
    await startBridge({ nodeName: 'kg', speakingIdentities: async () => MOUTH, earIdentities: async () => EAR, onIncoming: s.feed, onLog: (m) => logs.push(m) });
    const msg = opMsg({ id: '10006', senderID: '@whatsapp_lid-1:beeper.local', isSender: false });
    fake.emit({ type: 'message.upserted', entries: [msg] });
    await waitFor(() => s.brain.calls.length === 1);
    fake.emit({ type: 'message.upserted', entries: [reacted(msg, '@mouth-acct:beeper.com', '👍')] });
    await waitFor(() => dropped(logs));
    expect(s.fed.filter((f) => f.isReaction)).toEqual([]);
    expect(s.opens).toHaveLength(1);
  });

  // A co-account PEER node's being speaks through the same Rodz account: its 👍 is output too.
  it('a peer node\'s reaction through Rodz (nothing live here) is dropped, never input', async () => {
    roster([{ id: '@anaprueba:beeper.com', isSelf: true }, { id: RODZ_LID, phoneNumber: '+15550100002', fullName: 'Rodz' }]);
    const s = onSpine();
    s.release();
    const logs = [];
    await startBridge({ nodeName: 'kg', speakingIdentities: async () => MOUTH, earIdentities: async () => EAR, onIncoming: s.feed, onLog: (m) => logs.push(m) });
    const msg = opMsg({ id: '26450', senderID: '@whatsapp_lid-2:beeper.local', senderName: 'Lola', isSender: false, text: 'ya llegué' });
    fake.emit({ type: 'message.upserted', entries: [msg] });
    await waitFor(() => s.brain.calls.length === 1);
    fake.emit({ type: 'message.upserted', entries: [reacted(msg, RODZ_LID, '👍')] });
    await waitFor(() => dropped(logs));
    await s.settled();
    expect(s.fed.filter((f) => f.isReaction)).toEqual([]);
    expect(s.brain.calls).toHaveLength(1);
  });

  // A person's reaction to a being's post carries what a text reply to it would: replyToBeing off the
  // post's frame, replyToBot — and the frame stays off the snippet, so it is not read as provenance.
  it('the operator\'s reaction to a BEING\'s post reaches the spine like a text reply to it would', async () => {
    roster([{ id: '@anaprueba:beeper.com', isSelf: true }, { id: RODZ_LID, phoneNumber: '+15550100002', fullName: 'Rodz' }]);
    const s = onSpine();
    s.release();
    await startBridge({ nodeName: 'kg', speakingIdentities: async () => MOUTH, earIdentities: async () => EAR, onIncoming: s.feed });
    const post = opMsg({ id: '26460', senderID: RODZ_LID, isSender: false, text: `🐶 e: listo${encodeNodeSignature('kg', 'e')}` });
    fake.emit({ type: 'message.upserted', entries: [post] });
    await waitFor(() => s.fed.length === 1);
    fake.emit({ type: 'message.upserted', entries: [reacted(post, '@anaprueba:beeper.com', '❤️')] });
    await waitFor(() => s.fed.some((f) => f.isReaction));
    const r = s.fed.find((f) => f.isReaction);
    expect(r).toMatchObject({ replyToBeing: 'e', replyToNode: 'kg', replyToBot: true, atEAnywhere: false });
    expect(r.fromNode).toBeUndefined();
    await s.settled();
    expect(s.recorded.find((ev) => ev.kind === 'reaction')).toMatchObject({ fromNode: null, body: 'reacted ❤️ to #26460 "🐶 e: listo"' });
  });

  it('LOCK: the operator\'s own reaction on the ear still wakes E in mode on', async () => {
    roster([{ id: '@anaprueba:beeper.com', isSelf: true }, { id: RODZ_LID, phoneNumber: '+15550100002', fullName: 'Rodz' }]);
    const s = onSpine();
    s.release();
    await startBridge({ nodeName: 'kg', speakingIdentities: async () => MOUTH, earIdentities: async () => EAR, onIncoming: s.feed });
    const msg = opMsg({ id: '26444', senderID: '@whatsapp_lid-2:beeper.local', senderName: 'Lola', isSender: false, text: 'ya llegué' });
    fake.emit({ type: 'message.upserted', entries: [msg] });
    await waitFor(() => s.brain.calls.length === 1);
    fake.emit({ type: 'message.upserted', entries: [reacted(msg, '@anaprueba:beeper.com', '❤️')] });
    await waitFor(() => s.brain.calls.length === 2);
    expect(s.brain.calls[1].kind).toBe('reaction');
  });

  it('LOCK: a one-connection node (the ear IS the mouth) — the operator\'s reaction still wakes E', async () => {
    roster([{ id: '@anaprueba:beeper.com', isSelf: true }, { id: RODZ_LID, phoneNumber: '+15550100002', fullName: 'Rodz' }]);
    fake.accounts.push({ accountID: 'matrix', user: { id: '@anaprueba:beeper.com', email: 'anaprueba@example.org', isSelf: true } },
      { accountID: 'whatsapp', user: { id: '15550100001', phoneNumber: '+15550100001', isSelf: true } });
    const s = onSpine();
    s.release();
    await startBridge({ nodeName: 'kg', speakingIdentities: async () => EAR, onIncoming: s.feed });   // no earIdentities: this bridge is its own ear
    const msg = opMsg({ id: '26444', senderID: '@whatsapp_lid-2:beeper.local', senderName: 'Lola', isSender: false, text: 'ya llegué' });
    fake.emit({ type: 'message.upserted', entries: [msg] });
    await waitFor(() => s.brain.calls.length === 1);
    fake.emit({ type: 'message.upserted', entries: [reacted(msg, '@anaprueba:beeper.com', '❤️')] });
    await waitFor(() => s.brain.calls.length === 2);
    expect(s.brain.calls[1].kind).toBe('reaction');
  });
});

// ── THE EAR'S OWN PLACEMENT COMES BACK AS "BY AN" (live, kg, 2026-12-16) ──
// The arrival 👾 is placed through the ear account, which is the operator's. Its echo carries no mouth
// identity, so it read as a human reaction and cost a turn per line. The bridge remembers what it placed.
describe('beeper bridge — the echo of a reaction this bridge placed is own output', () => {
  const AN = '@anaprueba:beeper.com';
  const MOUTH = ['+15550100002', '@mouth-acct:beeper.com'];
  const EAR = ['+15550100001', AN];
  const GROUP = CHAT('FakeRoomId0000000009');
  const post = (over = {}) => ({ id: '141714', chatID: GROUP, accountID: 'whatsapp', type: 'TEXT', senderID: '@whatsapp_lid-3:beeper.local',
    senderName: 'Lola', isSender: false, text: 'what echo loop?', timestamp: Date.now(), ...over });
  const withReaction = (msg, by, key) => ({ ...msg, reactions: by ? [{ id: by, participantID: by, reactionKey: key }] : [] });
  const settle = () => new Promise((r) => setTimeout(r, 150));
  async function setup() {
    fake.chats.set(GROUP, { title: 'grupo', type: 'group', isMuted: false, accountID: 'whatsapp', participants: { items: [{ id: AN, isSelf: true }] } });
    const fed = [], logs = [];
    const { bridge } = await startBridge({ nodeName: 'kg', speakingIdentities: async () => MOUTH, earIdentities: async () => EAR, onIncoming: async (b, f) => { fed.push(f); }, onLog: (m) => logs.push(m) });
    const msg = post();
    fake.emit({ type: 'message.upserted', entries: [msg] });
    await waitFor(() => fed.length === 1);
    return { bridge, fed, logs, msg };
  }
  const reactionsFed = (fed) => fed.filter((f) => f.isReaction);

  it('REPRODUCE: the arrival 👾 placed on the ear copy, echoed "by An", reaches nobody', async () => {
    const { bridge, fed, logs, msg } = await setup();
    await bridge.sendReaction(GROUP, msg.id, '👾');
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '👾')] });
    await waitFor(() => logs.some((l) => /placed by this node — dropped/.test(l)));
    expect(reactionsFed(fed)).toEqual([]);
  });

  it('a train frame placed through the ear (no mouth copy) is dropped too, whatever its glyph', async () => {
    const { bridge, fed, logs, msg } = await setup();
    await bridge.sendReaction(GROUP, msg.id, '🤔');
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '🤔')] });
    await waitFor(() => logs.some((l) => /placed by this node — dropped/.test(l)));
    expect(reactionsFed(fed)).toEqual([]);
  });

  it('a being\'s /react with no mouth room, placed from the ear through the sender, is dropped as own', async () => {
    const { bridge, fed, logs, msg } = await setup();
    const peerMouth = { route: async () => null, mouthIsElsewhere: () => true, reactWithoutMouth: () => 'ear' };
    const out = makeOutbound({ bridge: { react: (c, m, e) => bridge.sendReaction(c, m, e) }, peerMouth })('e', GROUP);
    expect(await out.react(msg.id, '🐶', () => ({}), 'react')).toBe(true);
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '🐶')] });
    await waitFor(() => logs.some((l) => /placed by this node — dropped/.test(l)));
    expect(reactionsFed(fed)).toEqual([]);
  });

  it('LOCK: the operator\'s own 👾 with no placement still enters', async () => {
    const { fed, msg } = await setup();
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '👾')] });
    await waitFor(() => reactionsFed(fed).length === 1);
    expect(reactionsFed(fed)[0]).toMatchObject({ isReaction: true });
  });

  it('one placement spends one echo: the operator\'s own 👾 on the same line afterwards still enters', async () => {
    const { bridge, fed, logs, msg } = await setup();
    await bridge.sendReaction(GROUP, msg.id, '👾');
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '👾')] });
    await waitFor(() => logs.some((l) => /placed by this node — dropped/.test(l)));
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, null)] });   // taken off by someone
    await settle();
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '👾')] });
    await waitFor(() => reactionsFed(fed).length === 1);
  });

  it('a removal this bridge placed is spent by its echo and wakes nobody', async () => {
    const { bridge, fed, logs, msg } = await setup();
    await bridge.sendReaction(GROUP, msg.id, '👾');
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '👾')] });
    await waitFor(() => logs.some((l) => /placed by this node — dropped/.test(l)));
    await bridge.removeReaction(GROUP, msg.id, '👾');
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, null)] });
    await settle();
    expect(reactionsFed(fed)).toEqual([]);
    // the removal entry is gone: a real 👾 afterwards is a person's
    fake.emit({ type: 'message.upserted', entries: [withReaction(msg, AN, '👾')] });
    await waitFor(() => reactionsFed(fed).length === 1);
  });
});

// ── THE OUTBOUND TWIN: A BEING WRITES `@Nombre`, THE BRIDGE SENDS A REAL MENTION (2026-09-21) ──
// Measured live 2026-09-16 from the Rodz account: the plain text `[Nombre](https://matrix.to/#/<id>)`
// IS the mention — WhatsApp resolved it and the recipient's copy came back with `mentions: [...]`.
// So there is no new send mechanism to test; what is tested is the RESOLUTION — that the id put in
// the anchor is the roster's, for the chat being POSTED TO (the sending account's own view of that
// human), and that anything short of a unique match is left as the literal text the being wrote.
describe('beeper bridge — an outbound `@Nombre` leaves as a real mention of that chat member', () => {
  const FIONA = '@whatsapp_lid-100000000000001:beeper.local';   // Fiona, AS THIS ACCOUNT SEES HER
  const ROGER = '@whatsapp_lid-100000000000002:beeper.local';   // a two-word roster name
  const DAN_A = '@whatsapp_lid-100000000000003:beeper.local';   // two members, one name…
  const DAN_B = '@whatsapp_lid-100000000000004:beeper.local';   // …the "two Daniels" case
  const HUMAN_E = '@whatsapp_lid-100000000000005:beeper.local'; // a human whose name IS a handle this node wakes on
  const GRP = CHAT('familia');
  const ROSTER = { items: [
    { id: '@anaprueba:beeper.com', isSelf: true },            // the viewing account — no phone, no fullName, as live
    { id: FIONA, phoneNumber: '+15550001111', fullName: 'Fiona' },
    { id: ROGER, phoneNumber: '+15550002222', fullName: 'Roger Demo' },
    { id: DAN_A, phoneNumber: '+15550003333', fullName: 'Daniel' },
    { id: DAN_B, phoneNumber: '+15550004444', fullName: 'Daniel' },
    { id: HUMAN_E, phoneNumber: '+15550005555', fullName: 'E' },
  ] };
  let logs;
  beforeEach(() => {
    logs = [];
    fake.chats.set(GRP, { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp', participants: ROSTER });
  });
  const start = (extra = {}) => startBridge({ onLog: (m) => logs.push(m), ...extra });
  // What actually went over the wire, through the REAL send path (no private entry point).
  const sent = async (text, chatId = GRP) => {
    const { bridge } = await start();
    await sendSettled(bridge, text, { chatId });
    return fake.posts.at(-1).text;
  };

  it('a UNIQUE roster name converts, carrying that member\'s id — and the send still confirms its own id', async () => {
    const { bridge } = await start();
    const r = await sendSettled(bridge, 'gracias @Fiona 🙏', { chatId: GRP });
    expect(fake.posts.at(-1).text).toBe(`gracias [Fiona](https://matrix.to/#/${FIONA}) 🙏`);
    // The confirmed-id resolution matches on what was SENT: _matchKey collapses `[t](url)`→`t` on
    // both sides, so a mention-carrying send is still recognized as ours (no SEND ID UNCONFIRMED).
    expect(await r.confirmedId).toBe(fake.posts.at(-1).confirmedID);
  });

  it('the match is case-insensitive, and the text the being typed is what stays visible', async () => {
    expect(await sent('@fiona ya vienes?')).toBe(`[fiona](https://matrix.to/#/${FIONA}) ya vienes?`);
  });

  it('a two-word roster name matches whole, and its FIRST WORD alone matches it too', async () => {
    expect(await sent('@Roger Demo pilla esto')).toBe(`[Roger Demo](https://matrix.to/#/${ROGER}) pilla esto`);
    expect(await sent('@Roger pilla esto')).toBe(`[Roger](https://matrix.to/#/${ROGER}) pilla esto`);
  });

  it('NO MATCH is left exactly as typed — nobody in this chat is called that', async () => {
    expect(await sent('@Mariana no está aquí')).toBe('@Mariana no está aquí');
  });

  it('AMBIGUOUS (two Daniels) is left as typed and SAID OUT LOUD — a mention must never guess a person', async () => {
    expect(await sent('@Daniel ven')).toBe('@Daniel ven');
    expect(logs.join('\n')).toMatch(/"@daniel" stays plain text .*2 members/);
  });

  it('NO ROSTER is UNKNOWN, not "nobody": left as typed and logged', async () => {
    fake.chats.set(CHAT('sinroster'), { title: 'Sin roster', type: 'group', isMuted: false, accountID: 'whatsapp' });
    expect(await sent('@Fiona hola', CHAT('sinroster'))).toBe('@Fiona hola');
    expect(logs.join('\n')).toMatch(/no roster in the chat payload/);
  });

  it('a name this node WAKES ON addresses the being, never the human of that name in the chat', async () => {
    const { bridge } = await start({ wakeWords: EW });   // "E" is also a human here
    await sendSettled(bridge, '@e responde tú', { chatId: GRP });
    expect(fake.posts.at(-1).text).toBe('@e responde tú');
    expect(logs.join('\n')).toMatch(/"@e" stays plain text .*wakes on that handle/);
  });

  it('text that is ALREADY an anchor passes through untouched — in both forms, never double-converted', async () => {
    const already = `mira [Fiona](https://matrix.to/#/${FIONA}) y [@Fiona](https://matrix.to/#/${FIONA})`;
    expect(await sent(already)).toBe(already);
  });

  it('an `@` that is not a mention is not touched: email, `@here`, a URL path', async () => {
    const line = 'escríbele a fiona@casa.example — @here no aplica — https://ejemplo.com/@Fiona';
    expect(await sent(line)).toBe(line);
  });

  it('a code span / fence is left alone (mentionHits strips code before it answers)', async () => {
    expect(await sent('usa `@Fiona` así')).toBe('usa `@Fiona` así');
    expect(await sent('```\n@Fiona\n```')).toBe('```\n@Fiona\n```');
  });

  it('THE ID IS THE ONE FROM THE ROSTER OF THE CHAT BEING POSTED TO — the sending account\'s view, not another', async () => {
    // The SAME human, seen under a DIFFERENT id in a second chat (which is what a per-account
    // namespace does). Posting into that chat must use THAT chat's id, with nobody choosing it.
    const FIONA_OTRA = '@whatsapp_lid-999999999999999:beeper.local';
    fake.chats.set(CHAT('otra'), { title: 'Otra', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [{ id: '@anaprueba:beeper.com', isSelf: true }, { id: FIONA_OTRA, phoneNumber: '+15550001111', fullName: 'Fiona' }] } });
    expect(await sent('@Fiona aquí', CHAT('otra'))).toBe(`[Fiona](https://matrix.to/#/${FIONA_OTRA}) aquí`);
    expect(await sent('@Fiona allá', GRP)).toBe(`[Fiona](https://matrix.to/#/${FIONA}) allá`);
  });

  it('an EDIT re-sends the text, so it converts the same way — a streamed reply cannot lose its mention', async () => {
    const { bridge } = await start();
    expect(await bridge.editMessage(GRP, 'm-77', 'ya casi @Fiona')).toBe(true);
    expect(fake.edits.at(-1).text).toBe(`ya casi [Fiona](https://matrix.to/#/${FIONA})`);
  });

  // A CAPTION IS THE SAME TEXT (2026-09-21): sendMedia builds its OWN body rather than going
  // through sendMessage, so without its own call a being captioning a photo `@Fiona mira` would
  // post a dead `@Fiona` while the identical line sent on its own became a mention.
  const pic = () => { const p = join(stateDir, `pic-${Math.random().toString(36).slice(2)}.png`); writeFileSync(p, 'fake-image-bytes'); return p; };

  it('a media CAPTION converts exactly like a sent line — and the media send still confirms its id', async () => {
    const { bridge } = await start();
    const r = await bridge.sendMedia(GRP, pic(), { caption: 'mira esto @Fiona' });
    expect(fake.posts.at(-1).text).toBe(`mira esto [Fiona](https://matrix.to/#/${FIONA})`);
    expect(await r.confirmedId).toBe(fake.posts.at(-1).confirmedID);   // matched on the CONVERTED caption
  });

  it('an ambiguous caption stays the literal text the being wrote', async () => {
    const { bridge } = await start();
    await bridge.sendMedia(GRP, pic(), { caption: '@Daniel mira esto' });
    expect(fake.posts.at(-1).text).toBe('@Daniel mira esto');
    expect(logs.join('\n')).toMatch(/"@daniel" stays plain text/);
  });

  it('NO caption behaves exactly as before — no text on the body, no roster read, id still confirmed by fileName', async () => {
    const { bridge } = await start();
    const before = fake.chatGets.length;
    const r = await bridge.sendMedia(GRP, pic(), {});
    expect(fake.posts.at(-1).text).toBeUndefined();
    expect(fake.chatGets.length).toBe(before);
    await expect(r.confirmedId).resolves.toEqual(expect.any(String));
  });

  it('a line with no `@name` in it never reads the roster — no new network call on the common path', async () => {
    const { bridge } = await start();
    const before = fake.chatGets.length;
    await sendSettled(bridge, 'listo, nos vemos', { chatId: GRP });
    expect(fake.chatGets.length).toBe(before);
    await sendSettled(bridge, 'gracias @Fiona', { chatId: GRP });          // …and the one that does pays ONE GET,
    expect(fake.chatGets.length).toBe(before + 1);
    await sendSettled(bridge, 'otra vez @Fiona', { chatId: GRP });          // …cached from then on (chatRaw's TTL)
    expect(fake.chatGets.length).toBe(before + 1);
  });
});

// SPOKEN wake alias (operator 2026-08-09; narrowed to the START 2026-09-09): voiceWakeWords gates
// a voice note's whisper TRANSCRIPT via mentionStatus' `voiceWake` — the SAME matcher as an
// @handle, counted only where a bare handle counts, at the START of the transcript, never '@'.
// It was an anywhere-match OR'd into atEAnywhere alone; that is the half of c61bab9 the ROUTER
// already had and this bridge did not, so the node ran two different rules for spoken wake. A
// start hit is a DIRECT address and sets BOTH flags. Default [] → no behaviour change for a node
// that configures nothing (every OTHER voice test above passes no voiceWakeWords and is
// untouched).
describe('beeper bridge — voice wake alias (voice_handles, at the start of the transcript)', () => {
  it('REPRODUCE-FIRST: a spoken alias MID-transcript wakes NOTHING — neither atEAnywhere nor atEStart', async () => {
    const { incoming } = await startBridge({
      voiceWakeWords: ['perrito'],
      transcribe: async () => 'oye perrito estás ahí',
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) oye\ perrito\ estás\ ahí$/);
    expect(incoming[0].from.atEAnywhere).toBe(false);   // was true — a name buried in prose is not an address
    expect(incoming[0].from.atEStart).toBe(false);
  });

  it('REPRODUCE-FIRST: a spoken alias AT THE START wakes BOTH flags — the marker is not the start', async () => {
    const { incoming } = await startBridge({
      voiceWakeWords: ['perrito'],
      transcribe: async () => 'perrito ven',
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) perrito\ ven$/);   // the body the matcher sees, marker and all
    expect(incoming[0].from.atEAnywhere).toBe(true);
    expect(incoming[0].from.atEStart).toBe(true);      // was false — so a mention-direct chat can finally wake on it
  });

  it('the SAME words as a TEXT message do NOT wake — voiceWakeWords only runs on isVoice', async () => {
    const { incoming } = await startBridge({
      voiceWakeWords: ['perrito'],
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: 'oye perrito estás ahí' })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.atEAnywhere).toBe(false);
  });

  // TEXT LOCK for the new start rule: `perrito` LEADING a typed message is exactly the shape that
  // now wakes a voice note, so this pins that the spoken list still never reaches a text message.
  it('a TEXT message STARTING with the spoken alias still does not wake either flag', async () => {
    const { incoming } = await startBridge({
      voiceWakeWords: ['perrito'],
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: 'perrito ven' })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.atEAnywhere).toBe(false);
    expect(incoming[0].from.atEStart).toBe(false);
  });

  it('no voiceWakeWords configured (default []) → a voice note with the same words does not wake', async () => {
    const { incoming } = await startBridge({
      transcribe: async () => 'oye perrito estás ahí',
      resolveTranscriptionService: async () => ({ enabled: true, postsBack: false }),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({
      text: null, type: 'VOICE',
      attachments: [voiceAtt()],
    })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.atEAnywhere).toBe(false);
  });
});

// Conversation-E LIMBS (ROADMAP §3): the bridge SEND primitives + the inbound
// replyToBot signal. Reaction/reply-to/media hit the real Beeper endpoints; a reply
// to a message WE sent is flagged replyToBot so the gate fires without an @e.
describe('beeper bridge — E limbs + reply-to-E notification', () => {
  it('sendReaction POSTs { reactionKey } to /messages/:id/reactions', async () => {
    const { bridge } = await startBridge();
    const ok = await bridge.sendReaction(CHAT('chat-1'), '157204', '🔥');
    expect(ok).toBe(true);
    expect(fake.reactions).toHaveLength(1);
    expect(fake.reactions[0]).toMatchObject({ chatID: CHAT('chat-1'), messageID: '157204', reactionKey: '🔥' });
  });

  it('sendMedia with document: an image is posted as a file attachment', async () => {
    const { bridge } = await startBridge();
    const p = join(stateDir, 'foto.jpg');
    writeFileSync(p, 'fake-image-bytes');
    await bridge.sendMedia(CHAT('chat-1'), p, { caption: 'original', document: true });
    expect(fake.posts[fake.posts.length - 1].attachment).toMatchObject({ type: 'file' });
  });

  it('sendMedia uploads the file then posts an attachment referencing the uploadID', async () => {
    const { bridge } = await startBridge();
    const p = join(stateDir, 'pic.png');
    writeFileSync(p, 'fake-image-bytes');
    const result = await bridge.sendMedia(CHAT('chat-1'), p, { caption: 'look' });
    // Same success shape sendMessage returns (chunk 2, voice-reply pipeline: sendMedia's
    // caller needs the confirmed id to quote the media it just sent).
    expect(result).toMatchObject({ ok: true, chatId: 'chat-1' });
    expect(result).toHaveProperty('pendingMessageID');
    await expect(result.confirmedId).resolves.toEqual(expect.any(String));
    expect(fake.uploads).toHaveLength(1);                  // /v1/assets/upload was hit
    const post = fake.posts[fake.posts.length - 1];
    expect(post.attachment).toMatchObject({ uploadID: 'up-1', type: 'image', mimeType: 'image/png' });
    expect(post.text).toBe('look');
  });

  it('sendMedia with NO caption still resolves its confirmedId, matching by the uploaded fileName (2026-08-10 self-echo fix)', async () => {
    const { bridge } = await startBridge();
    const p = join(stateDir, 'voice-reply.ogg');
    writeFileSync(p, 'fake-ogg-bytes');
    const result = await bridge.sendMedia(CHAT('chat-1'), p, {});   // no caption — the voice-reply path's exact call shape
    expect(result).toMatchObject({ ok: true, chatId: 'chat-1' });
    // Before this fix, a captionless send always resolved confirmedId to null — its own
    // id was never rememberSent, so its WS echo could re-enter dispatch as new input.
    await expect(result.confirmedId).resolves.toEqual(expect.any(String));
  });

  it('sendMedia still returns false on every existing failure path (no chat resolved)', async () => {
    const { bridge } = await startBridge();
    const p = join(stateDir, 'pic.png');
    writeFileSync(p, 'fake-image-bytes');
    const result = await bridge.sendMedia('no-such-chat', p, {});
    expect(result).toBe(false);
  });

  // The POST's pendingMessageID is NOT an id anything else in the system ever uses:
  // Beeper delivers the message — over the WS, in the list, and as a reply's quoted
  // id — under a DIFFERENT CONFIRMED id. So ownership must be keyed on the CONFIRMED
  // id. (Both this test and the replyToBot one below asserted the exact opposite —
  // that 'pm-1' was ours and was quotable — which is the pending≠final conflation the
  // bridge's own comments say does NOT hold live: it made every plain send unknown to
  // wasSentByUs, so replying to E's reply never woke it.)
  it('wasSentByUs is true for the CONFIRMED id of a message this bridge sent — never the POST pendingMessageID', async () => {
    const { bridge } = await startBridge();
    await sendSettled(bridge, 'hi there', { chatId: CHAT('chat-1') });
    expect(bridge.wasSentByUs(CHAT('chat-1'), fake.posts[0].confirmedID)).toBe(true);
    expect(bridge.wasSentByUs(CHAT('chat-1'), 'pm-1')).toBe(false);   // the pending id names no real message
    expect(bridge.wasSentByUs(CHAT('chat-1'), 'someone-elses-id')).toBe(false);
  });

  // DEDUP IS ID-BASED, NEVER THE SIGNATURE (operator 2026-10-04, the /send relay). /send posts back
  // AS THE OPERATOR with NO node signature (wrapPersona skipSignature, one layer up in beeper-port),
  // but it still flows through THIS send path — so its CONFIRMED id is rememberSent exactly like any
  // signed send, and this node will not re-ingest the relay. The _sentIds key is chat|id (msgKeyOf);
  // the signature is no part of it, so an unsigned body is recognised as ours identically to a signed one.
  it('an UNSIGNED send (what /send relays) still records its confirmed id → wasSentByUs true (echo-dedup holds)', async () => {
    const { bridge } = await startBridge();
    await sendSettled(bridge, 'la respuesta elegida', { chatId: CHAT('chat-1') });   // no 🏰, no node tag
    expect(bridge.wasSentByUs(CHAT('chat-1'), fake.posts[0].confirmedID)).toBe(true);
  });

  // own: false (operator 2026-12-04, an app door's line): the operator's own line posted through this bridge. Its id still
  // resolves (the door's message is matched by it), but it is not kept as ours, so its echo enters as his, unmarked — the
  // spine takes it as a line he typed. Nothing else changes: the default send above still keeps its id.
  it('own: false — the confirmed id resolves, is not kept as ours, and the echo enters unmarked; a voice file\'s bytes neither', async () => {
    const logs = [];
    const { bridge, incoming } = await startBridge({ nodeName: 'kg', onLog: (m) => logs.push(m) });
    const r = await sendSettled(bridge, 'hola desde la app', { chatId: CHAT('chat-1'), own: false });
    expect(await r.confirmedId).toBe(fake.posts[0].confirmedID);
    expect(bridge.wasSentByUs(CHAT('chat-1'), fake.posts[0].confirmedID)).toBe(false);
    expect(logs.filter((l) => l.includes('SEND ID UNCONFIRMED'))).toEqual([]);   // kg 22:51: said of every door line, which had its id
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: fake.posts[0].confirmedID, text: 'hola desde la app' })] });
    await waitFor(() => incoming.some((i) => i.text === 'hola desde la app'));
    expect(incoming.find((i) => i.text === 'hola desde la app').from.fromNode ?? null).toBe(null);

    const ogg = join(stateDir, 'nota-de-voz.ogg');
    writeFileSync(ogg, 'operator-voice-bytes');
    const media = await bridge.sendMedia(CHAT('chat-1'), ogg, { own: false });
    const id = await media.confirmedId;
    expect(id).toEqual(expect.any(String));
    expect(bridge.wasSentByUs(CHAT('chat-1'), id)).toBe(false);
    expect(bridge.wasSentByUs(CHAT('chat-1'), createHash('sha256').update('operator-voice-bytes').digest('hex'))).toBe(false);
  });

  it('an inbound reply to a message WE sent → replyToBot true + ↩#id ref (operator: "reply to E isn\'t notified")', async () => {
    const { bridge, incoming } = await startBridge();
    await sendSettled(bridge, 'egpt here', { chatId: CHAT('chat-1') });
    const confirmed = fake.posts[0].confirmedID;   // the id Beeper gave our send — the only id a reply can quote
    // someone replies to it (Beeper carries the quoted id as a bare linkedMessageID)
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: false, senderName: 'Bea', text: 'gracias', linkedMessageID: confirmed }),
    ] });
    await waitFor(() => incoming.some((i) => i.text === 'gracias'));
    const m = incoming.find((i) => i.text === 'gracias');
    expect(m.from.replyToBot).toBe(true);        // → the gate fires without any @e
    expect(m.from.replyToId).toBe(confirmed);    // → identity renders ↩#<id> in the dispatch line
  });

  it('an inbound reply to SOMEONE ELSE → replyToBot false, but the ↩#id ref still rides', async () => {
    const { bridge, incoming } = await startBridge();
    await sendSettled(bridge, 'egpt here', { chatId: CHAT('chat-1') });
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: false, senderName: 'Bea', text: 'ya te dije', linkedMessageID: 'other-99' }),
    ] });
    await waitFor(() => incoming.some((i) => i.text === 'ya te dije'));
    const m = incoming.find((i) => i.text === 'ya te dije');
    expect(m.from.replyToBot).toBe(false);      // not a reply to E → mention rules unchanged
    expect(m.from.replyToId).toBe('other-99');  // …but the model still sees which message is answered
  });

  it('a plain (non-reply) inbound carries no reply ref', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: 'hola' })] });
    await waitFor(() => incoming.some((i) => i.text === 'hola'));
    const m = incoming.find((i) => i.text === 'hola');
    expect(m.from.replyToBot).toBe(false);
    expect(m.from.replyToId).toBe(null);
  });
});

// A QUOTE-REPLY NAMES THE BEING WHOSE POST IT QUOTES — STRUCTURALLY (operator 2026-09-16: "make it
// wake structurally, not by reading the body (or maybe using the invisible characters)"). LIVE, in
// "SPOILER ALERT: chat de EyAy" (daemon log 16:34:19): the operator quote-replied to E's #7143 with
// no handle and nothing woke. The beings post through the MOUTH account and ids are per account, so
// on the EAR the quoted id is not one we sent (replyToBot=false), while the mouth's arrival — the one
// that said replyToBot — is discarded by the per-chat ear gate. The frame travels INSIDE the body, so
// the ear's own copy of E's post still says `kg/egpt`. Every bridge here is node `kg`.
describe('beeper bridge — a quote-reply to a being\'s post names that being (operator 2026-09-16)', () => {
  const E_POST = `🐶 E: un número voip no es fraudulento por sí mismo${encodeNodeSignature('kg', 'egpt')}`;
  const KEN_POST = `🎩 Ken: depende del uso${encodeNodeSignature('kg', 'ken')}`;
  const QUESTION = 'qué tiene de fraudulento un númerp voip?';
  const quoteReply = (quotedId, text = QUESTION) => ({ type: 'message.upserted', entries: [liveMsg({ isSender: true, senderName: 'An', text, linkedMessageID: quotedId })] });
  const arrival = async (incoming, text) => { await waitFor(() => incoming.some((i) => i.text === text)); return incoming.find((i) => i.text === text); };

  it('THE REPRODUCTION: the ear saw the mouth\'s post go by, and the reply to it names E (read from _seenText)', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    // The mouth account's post, as the EAR receives it: another participant's message, not ours.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: '7143', isSender: false, senderName: 'Rodz', text: E_POST })] });
    await arrival(incoming, E_POST);
    // The chat's list is EMPTY, so the only place the frame can have come from is the bridge's memory.
    fake.emit(quoteReply('7143'));
    const m = await arrival(incoming, QUESTION);
    expect(m.from.replyToBeing).toBe('egpt');
    expect(m.from.replyToBot).toBe(true);
    expect(m.from.replyToId).toBe('7143');
  });

  // CROSS-NODE REPLY — NO DOUBLE-WAKE (operator 2026-10-13). A reply quoting a PEER node's post
  // (do/egpt) fails the node check on kg → replyToBeing null → a bare reply does NOT wake kg's E
  // (dolly, where the frame matches its own node, wakes there). The node check is what scopes a
  // reply to THIS node's beings; dropping it was the sole cause of the cross-node double-wake.
  it('a reply quoting a PEER node\'s egpt post names nobody on this node (no cross-node double-wake)', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    fake.messages.set(CHAT('chat-1'), [{ id: 'peer-1', text: `🐶 E: lo dije yo${encodeNodeSignature('do', 'egpt')}`, isSender: false }]);
    fake.emit(quoteReply('peer-1', 're peer'));
    const m = await arrival(incoming, 're peer');
    expect(m.from.replyToBeing ?? null).toBe(null);   // peer-node frame fails the node check → names nobody here
    expect(m.from.replyToNode).toBe('do');            // …but says whose it is: the router addresses it there
    expect(m.from.replyToBot).toBe(false);            // …so a bare reply does not wake E (mention rules unchanged)
    expect(m.from.replyToId).toBe('peer-1');
  });

  // SAME-NODE SIBLING REPLY STILL WAKES (operator 2026-10-13). A reply quoting a sibling's OWN
  // post (kg/eplus) passes the node check → replyToBeing names the sibling → the router admits the
  // reply and E+ wakes. Confirms restoring the node check does not block a same-node reply.
  it('a reply quoting E+\'s own (kg/eplus) post names eplus → the sibling wakes', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    fake.messages.set(CHAT('chat-1'), [{ id: 'eplus-1', text: `🐶 E+: aquí va${encodeNodeSignature('kg', 'eplus')}`, isSender: false }]);
    fake.emit(quoteReply('eplus-1', 're sib'));
    const m = await arrival(incoming, 're sib');
    expect(m.from.replyToBeing).toBe('eplus');   // same-node frame passes the node check
    expect(m.from.replyToBot).toBe(true);        // → the router admits the reply, E+ wakes
    expect(m.from.replyToId).toBe('eplus-1');
  });

  it('a post the bridge never saw (a restart): the chat\'s recent list is read, and names the being', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    fake.messages.set(CHAT('chat-1'), [{ id: '7150', text: KEN_POST, isSender: false }]);
    fake.emit(quoteReply('7150'));
    const m = await arrival(incoming, QUESTION);
    expect(m.from.replyToBeing).toBe('ken');
    expect(m.from.replyToBot).toBe(true);
  });

  it('END TO END: the arrival, the envelope, the router and the gate wake E — and ken, in a mention-direct chat', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    fake.messages.set(CHAT('chat-1'), [{ id: '7143', text: E_POST }, { id: '7150', text: KEN_POST }]);
    const agents = { egpt: { handles: ['e', 'egpt'], name: 'E' }, ken: { handles: ['ken'], name: 'Ken' } };
    const router = createRouter({ getAgents: () => agents });
    const identity = createIdentity();
    fake.emit(quoteReply('7143', 'a E'));
    fake.emit(quoteReply('7150', 'a Ken'));
    const resolve = async (text) => { const m = await arrival(incoming, text); return router.resolve(identity.build({ body: m.text, from: m.from })); };
    const toE = await resolve('a E');
    expect(toE.targets.map((t) => t.being)).toEqual(['egpt']);
    expect(replyAllowed('mention', toE.mention)).toBe(true);
    const toKen = await resolve('a Ken');
    expect(toKen.targets.map((t) => t.being)).toEqual(['ken']);
    expect(replyAllowed('mention-direct', toKen.mention)).toBe(true);
  });

  it('LOCK: a reply to a human, to a node-only line (a `post:` beat), or to a PEER node\'s being names nobody', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    fake.messages.set(CHAT('chat-1'), [
      { id: '1', text: 'lo dijo una persona' },
      { id: '2', text: `el primo del día es 1637${encodeNodeSignature('kg')}` },
      { id: '3', text: `🤝 don: aquí${encodeNodeSignature('do', 'egpt')}` },   // a co-account spine's being: that spine's to wake
    ]);
    for (const [id, node] of [['1', null], ['2', 'kg'], ['3', 'do']]) {
      fake.emit(quoteReply(id, `re ${id}`));
      const m = await arrival(incoming, `re ${id}`);
      expect(m.from.replyToBeing ?? null, id).toBe(null);
      expect(m.from.replyToNode, id).toBe(node);
      expect(m.from.replyToBot, id).toBe(false);
      expect(m.from.replyToId, id).toBe(id);
    }
  });

  it('LOCK: a message that quotes nothing reads nothing', async () => {
    const { incoming } = await startBridge({ nodeName: 'kg' });
    const gets = fake.msgListGets();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ isSender: false, senderName: 'Bea', text: 'hola' })] });
    const m = await arrival(incoming, 'hola');
    expect(m.from.replyToBeing ?? null).toBe(null);
    expect(m.from.replyToBot).toBe(false);
    expect(fake.msgListGets()).toBe(gets);
  });
});

// OWN-SEND SUPPRESSION IS BY IDENTITY, NEVER BY RESEMBLANCE.
// The bridge shares ONE Beeper account with the operator, so Beeper hands our OWN
// sends back over the WS with isSender:true — and the operator's own messages, and a
// PEER node's sends on that same account, arrive looking exactly the same. isSender
// therefore cannot separate "we sent this" from "a human sent this"; only remembering
// the ids WE sent can. Since the POST returns a pendingMessageID and the WS delivers a
// DIFFERENT confirmed id, that memory only works if the bridge RESOLVES the confirmed
// id — which is the whole fix. Exactly ONE class of inbound may ever be suppressed.
describe('beeper bridge — own-send suppression is id-exact (shared account)', () => {
  const chat = CHAT('chat-1');

  it("our OWN send, echoed back under its CONFIRMED id (≠ the pendingMessageID), is marked own output (from.fromNode) so the spine suppresses the wake", async () => {
    const { bridge, incoming } = await startBridge({ nodeName: 'kg' });
    await sendSettled(bridge, 'egpt says hi', { chatId: chat });
    const confirmed = fake.posts[0].confirmedID;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: confirmed, chatID: chat, text: 'egpt says hi' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-echo', chatID: chat, isSender: false, text: 'a real message' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-echo'));
    expect(incoming.find((i) => i.from.msgKey === confirmed)?.from.fromNode).toBe('kg');   // marked ours by id → spine suppresses the wake (no self-loop)
    expect(incoming.find((i) => i.from.msgKey === 'sentinel-echo').from.fromNode ?? null).toBe(null);   // the human line is not ours
  });

  it("a human PASTING the bot's own text back (same words, DIFFERENT id) DISPATCHES — resemblance must never suppress", async () => {
    const { bridge, incoming } = await startBridge();
    // Long enough to trip BOTH removed resemblance stages: the exact sent-text window
    // and the >=8-word bag fingerprint. Only the id may decide.
    const line = 'egpt · conversations (newest first) — reply with a number or q to quit';
    await sendSettled(bridge, line, { chatId: chat });
    // The operator pastes our own line back, seconds later, from the SAME account:
    // isSender:true, byte-identical text — but an id we never sent.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'human-paste', chatID: chat, text: line })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-paste', chatID: chat, isSender: false, text: 'a real message' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-paste'));
    expect(incoming.some((i) => i.from.msgKey === 'human-paste')).toBe(true);   // pre-fix: silently swallowed by the 60s text window
  });

  it("the operator's OWN human message (isSender, an id we never sent) DISPATCHES", async () => {
    const { bridge, incoming } = await startBridge();
    await sendSettled(bridge, 'egpt says hi', { chatId: chat });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'op-typed', chatID: chat, text: 'note for later' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'op-typed'));
    expect(incoming.find((i) => i.from.msgKey === 'op-typed').from.isSender).toBe(true);   // same account, still surfaced
  });

  it("a PEER node's send on the shared account (isSender, an id we never sent) DISPATCHES — this is how @e reaches @don", async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'peer-send', chatID: chat, text: '@don please take this one' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'peer-send'));
    expect(incoming.find((i) => i.from.msgKey === 'peer-send').from.isSender).toBe(true);
  });

  // THE SAFETY GATE, stated honestly. Identity is bootstrapped by re-finding our own
  // message in the chat's list (resolveSentMessageId). That lookup CAN miss — and a
  // send whose id we never learned is a send we cannot recognize: its echo will
  // dispatch. We do NOT paper over that with a text guess; the guess is the bug being
  // removed here, and it silently ate the operator's own messages. We fail LOUD
  // instead, so a miss is visible in the log rather than hidden behind a heuristic.
  // If this line ever appears live, fix the RESOLVER's matching — not by reintroducing
  // resemblance.
  it('a send whose confirmed id cannot be resolved is logged LOUD (never silently text-suppressed)', { timeout: 15_000 }, async () => {
    const logs = [];
    const { bridge } = await startBridge({ onLog: (m) => logs.push(m) });
    const gone = CHAT('chat-unlistable');
    fake.messages.set(gone, () => []);   // our POST never becomes findable → the resolver exhausts its polls
    await bridge.send('a reply that never appears in the list', { chatId: gone });
    await waitFor(() => logs.some((l) => l.includes('SEND ID UNCONFIRMED')), 8000);
  }, 12000);
});

// resolveSentMessageId reduces its text matches with newerMsgId to pick the NEWEST
// (largest-id) match. Beeper ids are per-chat sequence numbers, so the pick must be
// NUMERIC — a string compare ranks "9" > "10" and resolves the OLDER message, so the
// stream placeholder edits the wrong line. This unit-tests the pure reducer directly.
describe('newerMsgId (resolveSentMessageId newest-match reducer)', () => {
  it('null incumbent yields the candidate', () => {
    expect(newerMsgId(null, '5')).toBe('5');
    expect(newerMsgId('5', null)).toBe('5');
  });
  it('numeric compare wins where string order disagrees (9 vs 10, 99 vs 100)', () => {
    expect(newerMsgId('9', '10')).toBe('10');    // string order would pick "9" — the older message
    expect(newerMsgId('10', '9')).toBe('10');
    expect(newerMsgId('99', '100')).toBe('100');
    expect(newerMsgId('100', '99')).toBe('100');
    // numeric ids too (Beeper delivers them as numbers), not only strings
    expect(newerMsgId(9, 10)).toBe(10);
  });
  it('ties keep the incumbent (strict-greater, matching the original comparator)', () => {
    expect(newerMsgId('7', '7')).toBe('7');
  });
  it('falls back to string order when an id is not a clean number', () => {
    expect(newerMsgId('a', 'b')).toBe('b');
    expect(newerMsgId('b', 'a')).toBe('b');
  });
});

// THE STREAMING MARKER LIVES INSIDE THE FRAME, NOT AFTER IT (operator 2026-08-31, on the mesh
// living mirror in "perrito traducciones": "'done' is printed off the signature, which is kind
// of strange"). handle.finish used to post `latest` plus a trailing "✅ Done" line — and `latest`
// is an ALREADY-WRAPPED frame (beeper-port's wrapPersona ran one layer up, before this ever saw
// it), so the word landed on its own line BELOW bridge_signature_close and read as detached
// debris rather than as part of the message. This layer only ever holds a FINISHED frame, so
// marking is not its job at all: the marker is stamped on the raw CORE in beeper-port.startStream,
// the same place sender.mjs stamps ⏳ for the local reply train. What is locked here is the
// consequence — the bridge writes EXACTLY the bytes it was handed and adds nothing of its own.
describe('beeper bridge — a streamed reply finishes to exactly the frame it was handed', () => {
  it('appends no marker of its own to the final edit', async () => {
    const chat = CHAT('chat-1');
    const { bridge } = await startBridge();
    // showThink is passed on purpose: it is the port's option now, and the bridge must ignore it.
    const handle = bridge.startStreamMessage('🤔 thinking…', { chatId: chat, showThink: true });
    await handle.finish('🌉kg 🤝 don: hola ✅ 💸');
    expect(handle.delivered).toBe(true);
    expect(fake.edits.map((e) => e.text)).toEqual(['🌉kg 🤝 don: hola ✅ 💸']);
  });

  // A limb-only turn's placeholder (operator 2026-10-27, "nadie borra nunca nada"): the handle has no
  // delete — the placeholder settles by an EDIT, by its confirmed id, in the room it opened in.
  it('a stream has no delete: a limb-only placeholder is EDITED to ✓ by its confirmed id in its own room, never DELETEd', async () => {
    const chat = CHAT('chat-1');
    const { bridge } = await startBridge();
    const handle = bridge.startStreamMessage('⏳ Thinking…', { chatId: chat });
    expect(handle.delete).toBeUndefined();
    await handle.finish('✓');
    const placeholder = fake.posts.find((p) => p.text === '⏳ Thinking…');
    expect(fake.edits.map((e) => [e.chatID, e.messageID, e.text])).toEqual([[chat, placeholder.confirmedID, '✓']]);
    expect(handle.confirmedId).toBe(placeholder.confirmedID);
    expect(fake.deletes).toEqual([]);
  });
});

// The STALE-TWIN LANDMINE (live 2026-07-04, SPOILER — the acceptance rerun on the
// guarded spine): once ONE '⏳ Thinking…' placeholder is left orphaned in a chat,
// every LATER same-text placeholder binds its edit stream to the STALE message:
// resolveSentMessageId's first poll races the new post's upsert, sees only the old
// identical-text twin (isSender, matching text), and returns it — first hit wins.
// Every partial + finish edit then PUTs the OLD message (succeeds! delivered=true,
// no fallback, no error anywhere), the reply lands invisibly in the scrollback, and
// the NEW placeholder sticks at '⏳ Thinking…' forever — becoming the NEXT turn's
// twin. Immediate turns died in a self-perpetuating chain while queued ones
// (distinct 'Queued (N ahead)' texts — no twin) always delivered. The spine was
// fully correct (all replies recorded in transcript.md); the loss was pure delivery.
// FIX: a pre-send id floor — ids are per-chat sequence numbers, so any match at or
// below the newest pre-send id is stale by construction (newestChatMsgId →
// resolveSentMessageId { afterId }). These tests choreograph the exact live race.
describe('stale-twin placeholder landmine — pre-send id floor', () => {
  // Deterministic race model: the list omits the just-posted message on the FIRST
  // poll served after the POST (the poll that, pre-fix, matched the stale twin and
  // returned it) and includes it from the second poll on — no wall-clock timing.
  function armStaleTwinChat(chat, { text, staleId = '100', newId = '200', extra = [] } = {}) {
    let postSeenPolls = 0;
    const base = [{ id: staleId, text, isSender: true }, ...extra];
    fake.messages.set(chat, () => {
      if (fake.posts.length >= 1) postSeenPolls += 1;
      return postSeenPolls >= 2 ? [...base, { id: newId, text, isSender: true }] : base;
    });
  }

  it('startStreamMessage binds to the JUST-POSTED placeholder, never a stale identical-text one, even when the first poll races the upsert', async () => {
    const chat = CHAT('chat-1');
    // The landmine: a previous turn's orphaned placeholder — same text, our own send.
    armStaleTwinChat(chat, { text: '⏳ Thinking…', extra: [{ id: '101', text: 'unrelated chatter', isSender: false }] });
    const { bridge } = await startBridge();

    const handle = bridge.startStreamMessage('⏳ Thinking…', { chatId: chat });
    handle.update('partial reply');
    await handle.finish('the reply');

    expect(handle.delivered).toBe(true);
    const targets = fake.edits.map((e) => e.messageID);
    expect(targets).toContain('200');        // the reply edited the REAL placeholder…
    expect(targets).not.toContain('100');    // …and NEVER the stale twin (pre-fix: every edit hit '100')
  });

  // SENT-ID LOG INTEGRITY: a streamed reply edits its placeholder dozens of times a
  // turn, and every edit re-remembered the same id — appending another 's' line to
  // beeper-seen.jsonl each time. Reload only reads the LAST 3500 lines, so a busy run
  // could pack that window with a handful of ids repeated hundreds of times and
  // rehydrate _sentIds with a couple dozen distinct ids instead of SEEN_SENT_CAP — a
  // silent decay of the id memory (self-echo suppression AND replyToBot) across
  // restarts, and the id memory is now the ONLY own-message signal. One line per id.
  it('a streamed reply logs its sent id ONCE, not once per edit (seen-log integrity)', async () => {
    const chat = CHAT('chat-1');
    armStaleTwinChat(chat, { text: '⏳ Thinking…' });
    const { bridge } = await startBridge();
    const handle = bridge.startStreamMessage('⏳ Thinking…', { chatId: chat });
    for (const t of ['partial one', 'partial one two']) {
      handle.update(t);
      await new Promise((r) => setTimeout(r, 450));   // clear the EDIT_MIN_MS debounce so each lands as a real edit
    }
    await handle.finish('the reply');
    expect(fake.edits.length).toBeGreaterThanOrEqual(2);   // several real edits landed…
    const sent = readFileSync(join(stateDir, 'beeper-seen.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.k === 's');
    expect(sent).toHaveLength(1);              // …but the id was recorded once (pre-fix: one line per edit)
    expect(sent[0].id).toBe('chat-1|200');     // the chat-qualified confirmed id
  });

  it('sendAndGetId refuses a stale identical-text match too (same pre-send floor)', async () => {
    const chat = CHAT('chat-1');
    armStaleTwinChat(chat, { text: 'status ping' });   // stale twin of the text we are about to send
    const { bridge } = await startBridge();

    expect(await bridge.sendAndGetId('status ping', { chatId: chat })).toBe('200');   // pre-fix: '100' (the stale twin)
  });

  // BARE @e REPLY TO A VOICE NOTE → 👂 transcript, sent as a NEW message replying to the ORIGINAL
  // voice note (operator 2026-07-18, reworked 2026-07-20, reworked again 2026-08-10: the trigger
  // is NEVER edited/deleted any more — that isn't reliably permitted when the trigger wasn't sent
  // by our own account, e.g. an allow-listed non-owner sender). A reply whose WHOLE text is just
  // the wake-word, quoting a voice/audio note, from the owner (isSender or isAllowedUser): the
  // bridge replies to the quoted note with '👂 <transcript>' and does NOT wake E — deterministic,
  // bridge-only. The transcript is REUSED from transcript.md (the note was already transcribed at
  // arrival), NOT re-made: retrieval is transcriptionForNoteId over the injected readTranscript
  // seam, so the audio is NEVER whisper-ed a second time. Any miss falls through UNCHANGED — a
  // plain @e still wakes E — and never re-transcribes.
  //
  // A transcript.md the way the spine writes it (front matter + dispatch-line.formatDispatchLine
  // headers; a received voice note's body is voiceTranscriptBody's "(voice transcription, Ns) …").
  const voiceLine = (id, txt, { sender = 'Bea', chat = 'Bea', node = 'wa', ts = '14:32', dur = '8s', replyTo = null } = {}) =>
    `${sender}@[${chat}].${node} (${ts}) #${id}${replyTo ? ` re #${replyTo}` : ''}: (voice transcription, ${dur}) ${txt}`;
  const textLine = (id, txt, { sender = 'Bea', chat = 'Bea', node = 'wa', ts = '14:32' } = {}) =>
    `${sender}@[${chat}].${node} (${ts}) #${id}: ${txt}`;
  const transcriptDoc = (...entries) => `---\nname: Bea\nsurface: whatsapp\nslug: bea\n---\n\n${entries.join('\n\n')}\n\n`;
  // Counts every transcribe call so a test can assert ZERO whisper in the @e path.
  const countingTranscribe = () => { const f = async () => { f.calls++; return 'RE-TRANSCRIBED (must not happen)'; }; f.calls = 0; return f; };

  // THE KEY LOCK (operator 2026-07-20): the @e reply REUSES the note's already-made arrival
  // transcription from transcript.md and NEVER re-transcribes (the old branch downloaded the audio
  // and ran whisper a SECOND time — a wasteful double transcription this rework removes).
  // contract 8.4
  it('a bare @e reply to a voice note REUSES the transcript.md text (👂 <text>) and calls transcribe ZERO times; E is NOT dispatched', async () => {
    const transcribe = countingTranscribe();
    const doc = transcriptDoc(voiceLine('vn-1', 'hola que tal'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, transcribe });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-1', text: '@e', isSender: true, linkedMessageID: 'vn-1' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 hola que tal'));
    expect(fake.edits).toHaveLength(0);                                       // the trigger is NEVER edited …
    expect(fake.deletes).toHaveLength(0);                                     // … nor deleted
    const reveal = fake.posts.find((p) => p.text === '👂 hola que tal');
    expect(reveal.replyToMessageID).toBe('vn-1');                             // …a NEW message, replying to the ORIGINAL voice note (not the trigger)
    expect(transcribe.calls).toBe(0);                           // ← NO double transcription in the @e path
    // E must NOT be woken for this message — the substitution replaces the @e→E routing.
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-1')).toBe(false);   // the @e reply never reached the persona turn
  });

  // UNBOUNDED LOOKBACK: the target is an OLD note that the old recent-50 API fetch would have
  // scrolled past — but it's in transcript.md, so the reuse path finds it (proves retrieval is
  // the transcript, not a bounded message-list window).
  it('a bare @e reply to an OLD note (only in transcript.md, past any recent API window) is found and substituted', async () => {
    const doc = transcriptDoc(
      voiceLine('old-note', 'the very first thing said', { ts: '09:00' }),
      ...Array.from({ length: 60 }, (_, k) => textLine(`f-${k}`, `filler ${k}`, { ts: `10:${String(k % 60).padStart(2, '0')}` })),
    );
    const { incoming } = await startBridge({ readTranscript: async () => doc });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-old', text: '@egpt', isSender: true, linkedMessageID: 'old-note' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 the very first thing said'));
    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.posts.find((p) => p.text === '👂 the very first thing said').replyToMessageID).toBe('old-note');
    expect(incoming.some((i) => i.from.msgKey === 'reply-old')).toBe(false);
  });

  // NOT IN TRANSCRIPT (pending / never-logged): no voice-transcription entry for the quoted id →
  // fall through to normal @e→E, and STILL never re-transcribe.
  it('a bare @e reply whose quoted id has NO transcript entry falls through to @e→E — NO re-transcription', async () => {
    const transcribe = countingTranscribe();
    const doc = transcriptDoc(voiceLine('other-note', 'unrelated'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, transcribe });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-miss', text: '@e', isSender: true, linkedMessageID: 'missing-note' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-miss'));
    expect(fake.edits).toHaveLength(0);                                                   // not found → no substitution
    expect(transcribe.calls).toBe(0);                                                     // ← still no whisper
    expect(incoming.find((i) => i.from.msgKey === 'reply-miss').from.atEStart).toBe(true);   // a plain @e still wakes E
  });

  // contract 8.4
  it('REGRESSION: a bare wake-word PLUS extra text (@e what did she say) replying to a voice note wakes E normally — NO substitution', async () => {
    const transcribe = countingTranscribe();
    const { incoming } = await startBridge({ readTranscript: async () => transcriptDoc(voiceLine('vn-2', 'hola')), transcribe });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-2', text: '@e what did she say', isSender: true, linkedMessageID: 'vn-2' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-2'));
    expect(fake.edits).toHaveLength(0);                                                     // not bare → no in-place substitution
    expect(transcribe.calls).toBe(0);
    expect(incoming.find((i) => i.from.msgKey === 'reply-2').from.atEAnywhere).toBe(true);   // normal @e turn instead
  });

  it('REGRESSION: a bare @e reply to a NON-voice (text) message wakes E normally — NO substitution', async () => {
    // The quoted id IS logged, but as a plain text line (no "(voice transcription…)") → not a voice note.
    const { incoming } = await startBridge({ readTranscript: async () => transcriptDoc(textLine('tn-1', 'hello there')) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-3', text: '@e', isSender: true, linkedMessageID: 'tn-1' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-3'));
    expect(fake.edits).toHaveLength(0);                                                  // non-voice target → no substitution
    expect(incoming.find((i) => i.from.msgKey === 'reply-3').from.atEStart).toBe(true);
  });

  it('REGRESSION: a bare @e that is NOT a reply wakes E normally — NO substitution', async () => {
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-4', text: '@e', isSender: true })] });   // no linkedMessageID → not a reply
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-4'));
    expect(fake.edits).toHaveLength(0);
    expect(incoming.find((i) => i.from.msgKey === 'reply-4').from.atEStart).toBe(true);   // plain @e still wakes E
  });

  it('REGRESSION: a bare @e reply to a voice note from a NON-owner (isSender:false, senderID NOT allowed) falls through — NO substitution', async () => {
    // default isAllowedUser = () => false → 'someone' is not the owner; the note IS in the transcript,
    // so the owner-gate (not a missing entry) is the reason it falls through.
    const { incoming } = await startBridge({ readTranscript: async () => transcriptDoc(voiceLine('vn-5', 'hola')) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-5', text: '@e', isSender: false, senderID: 'someone@beeper.local', linkedMessageID: 'vn-5' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-5'));
    expect(fake.edits).toHaveLength(0);                                                  // not the owner → not editable in place → falls through
    expect(incoming.find((i) => i.from.msgKey === 'reply-5').from.atEStart).toBe(true);   // a plain @e still wakes E
  });

  // RELIABILITY LOCK (operator: Beeper mis-tags the owner's OWN sends as isSender:false, "even in
  // the self-chat" — lines 202-204). The gate uses the SAME owner-signal from.authorized uses
  // (!!isSender || isAllowedUser), so an allow-listed operator whose isSender was mis-tagged STILL
  // triggers the in-place substitution — otherwise the operator's own @e silently misses.
  it('a bare @e reply to a voice note from an ALLOW-LISTED owner mis-tagged isSender:false STILL substitutes', async () => {
    const { incoming } = await startBridge({
      isAllowedUser: (id) => id === 'op@beeper.local',
      readTranscript: async () => transcriptDoc(voiceLine('vn-5b', 'buenos dias')),
    });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-5b', text: '@e', isSender: false, senderID: 'op@beeper.local', linkedMessageID: 'vn-5b' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 buenos dias'));
    expect(fake.edits).toHaveLength(0);                                      // the mis-tagged owner's trigger is NEVER edited …
    expect(fake.deletes).toHaveLength(0);                                    // … nor deleted
    expect(fake.posts.find((p) => p.text === '👂 buenos dias').replyToMessageID).toBe('vn-5b');   // …despite isSender:false, a NEW message to the ORIGINAL note
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-5b', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-5b'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-5b')).toBe(false);   // substituted, not routed to E
  });

  // SEND-CONFIRM FAILURE FALLTHROUGH (never silently eat the @e): the trigger is met and the
  // transcript is FOUND, but the reveal send's confirmed id never resolves (e.g. Beeper's message
  // list never surfaces it — the same "SEND ID UNCONFIRMED" miss covered generally by the
  // own-send-suppression tests above). Suppression is guarded on the send's id ACTUALLY
  // confirming, so on a miss we do NOT return — the trigger falls through and a normal @e still
  // wakes E, with no bogus reveal left dangling.
  it('trigger met + transcript found but the reveal send never confirms → the @e is NOT eaten; E is dispatched', { timeout: 15_000 }, async () => {
    const chat = CHAT('chat-unconfirmed-reveal');
    fake.messages.set(chat, () => []);   // our reveal POST never becomes findable → resolveSentMessageId exhausts its polls
    const { incoming } = await startBridge({ readTranscript: async () => transcriptDoc(voiceLine('vn-6', 'hola')) });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-6', chatID: chat, text: '@e', isSender: true, linkedMessageID: 'vn-6' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-6'), 8000);
    expect(incoming.find((i) => i.from.msgKey === 'reply-6').from.atEStart).toBe(true);   // unconfirmed send → fell through to E, not eaten
    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toHaveLength(0);
  }, 12000);

  // BARE @e REPLY TO A TEXT MESSAGE → SPOKEN mirror (operator 2026-08-10, reworked again
  // 2026-08-10 to never touch the trigger). The above branch's exact counterpart for a quoted
  // TEXT entry instead of a voice one: no model turn, no new content — the quoted words,
  // verbatim, synthesized and sent as audio. Synthesis takes real time, so an immediate ACK
  // ('🔊 reading…') — OUR OWN message — is posted first and EDITED afterward: to '🔊' above the
  // audio, or to say it could not be read (operator 2026-10-27: nothing is ever deleted). The
  // trigger itself is never edited or deleted.
  // Counts calls so a test can assert the quoted text reaches synthesize UNCHANGED.
  const countingSynthesize = (audio = Buffer.from('AUDIO')) => {
    const f = async (spokenText) => { f.calls++; f.lastText = spokenText; return audio; };
    f.calls = 0;
    return f;
  };

  // contract 8.4
  it('a bare @e reply to a TEXT message synthesizes it VERBATIM, sends it as audio, EDITS its own ack to 🔊 (never the trigger, never a delete), and does NOT wake E', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('tn-audio', 'hello there'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-txt', text: '@e', isSender: true, linkedMessageID: 'tn-audio' })] });
    await waitFor(() => fake.uploads.length === 1);
    expect(synthesize.calls).toBe(1);
    expect(synthesize.lastText).toBe('hello there');                          // verbatim — no model turn, no new content
    const ack = await waitFor(() => fake.posts.find((p) => p.text === '🔊 reading…'));   // the ack POST lands a tick after the upload
    expect(ack).toBeTruthy();                                                 // immediate ack, OUR OWN new message …
    expect(ack.replyToMessageID).toBe('tn-audio');                            // … replying to the ORIGINAL quoted text
    const mediaPost = await waitFor(() => fake.posts.find((p) => p.attachment));   // the media POST is a SEPARATE call after the upload
    expect(mediaPost).toBeTruthy();                                           // the synthesized audio, sent as media
    expect(mediaPost.replyToMessageID).toBe('tn-audio');                      // …as a reply to the ORIGINAL quoted message (not the ack)
    await waitFor(() => fake.edits.length > 0);
    expect(fake.edits.map((e) => [e.messageID, e.text])).toEqual([[ack.confirmedID, '🔊']]);   // our own ack, EDITED to 🔊 above the audio — the TRIGGER is never touched
    expect(fake.deletes).toEqual([]);                                         // nothing is ever deleted
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-txt', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-txt'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-txt')).toBe(false);   // the @e reply never reached the persona turn
  });

  // MEDIA-ANNOUNCEMENT GUARD (operator 2026-08-10): a quoted entry logged by _mediaLines for a
  // saved image/video/audio/document attachment — `(kind file) [saved: media/...]` — is NOT
  // prose. Synthesizing it verbatim would read the saved-path bookkeeping aloud. Instead the
  // mirror must fall through to a NORMAL @e→E turn, with the bare wake-word swapped for a
  // vision instruction so E actually looks at the quoted attachment.
  it('a bare @e reply to a quoted IMAGE announcement does NOT synthesize — falls through to @e→E with a describe instruction', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('img-1', '(image cat.png) [saved: media/20260810-abc-cat.png]'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-img', text: '@e', isSender: true, linkedMessageID: 'img-1' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-img'));
    expect(synthesize.calls).toBe(0);                                            // never attempted
    expect(fake.uploads).toHaveLength(0);                                        // no audio sent
    expect(fake.posts.find((p) => p.text === '🔊 reading…')).toBeFalsy();        // no ack — synthesis path never entered
    const turn = incoming.find((i) => i.from.msgKey === 'reply-img');
    expect(turn.text).toBe("@e Describe what you see in the message you're replying to.");   // substituted, keeping the trigger token at the head (operator 2026-09-01)
    expect(turn.from.atEAnywhere).toBe(true);                                    // wake still recognized (computed from the ORIGINAL bare text)
    expect(turn.from.atEStart).toBe(true);
  });

  it('a bare @e reply to a quoted VIDEO announcement (multi-line: frames + video transcription) does NOT synthesize — falls through with the describe instruction', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('vid-1',
      '(video clip.mp4) [saved: media/20260810-abc-clip.mp4]\nframes (Read these): media/f1.jpg  media/f2.jpg\n(video transcription) someone talking in the clip'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-vid', text: '@e', isSender: true, linkedMessageID: 'vid-1' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-vid'));
    expect(synthesize.calls).toBe(0);                                            // the multi-line body still matches at line-start
    expect(fake.uploads).toHaveLength(0);
    const turn = incoming.find((i) => i.from.msgKey === 'reply-vid');
    expect(turn.text).toBe("@e Describe what you see in the message you're replying to.");
  });

  // A VOICE NOTE WITH NO TRANSCRIPT IS STILL A VOICE NOTE (operator 2026-09-17). When the
  // transcriber fails — or transcription is off on this node — the arrival records the note as a
  // bare `[voice note — transcription failed]` / `[voice note]` line, which carries no
  // `(voice transcription, Ns)` mark. The mirror therefore read the placeholder as PROSE and had
  // the synthesizer say "voice note, transcription failed" out loud — the exact thing this
  // branch’s own comment forbids ("a voice note … must never be read aloud as if it were plain
  // text"). REPRODUCE: before the fix both cases below had synthesize.calls === 1, lastText === the
  // placeholder, and a "🔊 reading…" ack in the chat.
  for (const [id, placeholder] of [['vn-failed', '[voice note — transcription failed]'], ['vn-plain', '[voice note]']]) {
    it(`a bare @e reply to a quoted "${placeholder}" does NOT synthesize — it falls through to a normal @e→E turn`, async () => {
      const synthesize = countingSynthesize();
      const logs = [];
      const doc = transcriptDoc(textLine(id, placeholder));
      const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona', onLog: (m) => logs.push(m) });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: `reply-${id}`, text: '@e', isSender: true, linkedMessageID: id })] });
      // EITHER outcome ends the wait, so the pre-fix failure is the ASSERTION below ("expected 1
      // to be 0") rather than a 5s timeout that reads like this file's known flake.
      await waitFor(() => synthesize.calls > 0 || incoming.some((i) => i.from.msgKey === `reply-${id}`));
      expect(synthesize.calls).toBe(0);                                          // never attempted — nothing to read aloud
      expect(fake.uploads).toHaveLength(0);                                      // no audio sent
      expect(fake.posts.find((p) => p.text === '🔊 reading…')).toBeFalsy();       // no ack — the synthesis path was never entered
      const turn = incoming.find((i) => i.from.msgKey === `reply-${id}`);
      expect(turn.text).toBe('@e');                                              // handed on UNCHANGED (no describe instruction: this is not media)
      expect(turn.from.atEStart).toBe(true);                                     // …so E takes the turn
      expect(logs.some((m) => m.includes(`👂 no voice-transcript entry for ↩${id}`))).toBe(true);   // the existing miss line
    });
  }

  // TWO LINES (operator 2026-10-16): a note is on the record from its arrival. While it is being
  // transcribed its id resolves to "being transcribed" — read aloud by nobody, and SAID in the log
  // (was: no entry at all, a silent miss). A failed note resolves to its failure line, also not prose.
  const outcomeLine = (id, body, { sender = 'Bea', chat = 'Bea', ts = '14:35' } = {}) => `${sender}@[${chat}].wa (${ts}): [re #${id}] ${body}`;
  for (const [id, entries, said] of [
    ['vn-pending', [textLine('vn-pending', '(voice note, 11s — being transcribed…)')], '👂 ↩vn-pending is still being transcribed'],
    ['vn-lost', [textLine('vn-lost', '(voice note, 11s — being transcribed…)'), outcomeLine('vn-lost', '(voice note not transcribed: no transcript)')], '👂 no voice-transcript entry for ↩vn-lost'],
  ]) {
    it(`a bare @e reply to ${id} does NOT synthesize — it falls through to a normal @e→E turn`, async () => {
      const synthesize = countingSynthesize();
      const logs = [];
      const doc = transcriptDoc(...entries);
      const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona', onLog: (m) => logs.push(m) });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: `reply-${id}`, text: '@e', isSender: true, linkedMessageID: id })] });
      await waitFor(() => synthesize.calls > 0 || incoming.some((i) => i.from.msgKey === `reply-${id}`));
      expect(synthesize.calls).toBe(0);
      expect(fake.posts.find((p) => p.text === '🔊 reading…')).toBeFalsy();
      expect(incoming.find((i) => i.from.msgKey === `reply-${id}`).text).toBe('@e');
      expect(logs.some((m) => m.includes(said))).toBe(true);
    });
  }

  it('a bare @e reply to a TWO-LINE note reuses its transcription line (👂 <text>), not its arrival', async () => {
    const doc = transcriptDoc(textLine('vn-2l', '(voice note, 11s — being transcribed…)'), textLine('chat-x', 'jaja'), outcomeLine('vn-2l', '(voice transcription, 11s) hola que tal'));
    const transcribe = countingTranscribe();
    await startBridge({ readTranscript: async () => doc, transcribe });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-2l', text: '@e', isSender: true, linkedMessageID: 'vn-2l' })] });
    const reveal = await waitFor(() => fake.posts.find((p) => p.text === '👂 hola que tal'));
    expect(reveal.replyToMessageID).toBe('vn-2l');
    expect(transcribe.calls).toBe(0);
  });

  // BARE FORM ACCEPTED TOO (operator 2026-08-10): unlike @ev voice-out (which needs '@' to avoid
  // matching "ev" inside ordinary prose), this gate already requires the WHOLE reply to be
  // nothing but the wake-word, so a bare 'e' (no '@') carries the same negligible false-positive
  // risk as '@e' — accepted on both the voice-note branch and this text-mirror branch.
  // contract 8.4
  it('a BARE "e" (no @) reply to a TEXT message triggers the mirror exactly like "@e"', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('tn-bare', 'hello there'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-bare', text: 'e', isSender: true, linkedMessageID: 'tn-bare' })] });
    await waitFor(() => fake.uploads.length === 1);
    expect(synthesize.calls).toBe(1);
    expect(synthesize.lastText).toBe('hello there');
    const ack = await waitFor(() => fake.posts.find((p) => p.text === '🔊 reading…'));
    await waitFor(() => fake.edits.some((e) => e.messageID === ack.confirmedID && e.text === '🔊'));   // our own ack edited …
    expect(fake.edits.some((e) => e.messageID === 'reply-bare')).toBe(false);                         // … the trigger is never touched
    expect(fake.deletes).toEqual([]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-bare', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-bare'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-bare')).toBe(false);
  });

  // contract 8.4
  it('a BARE "e" (no @) reply to a VOICE note triggers the transcript reveal exactly like "@e"', async () => {
    const doc = transcriptDoc(voiceLine('vn-bare', 'hola bare'));
    const { incoming } = await startBridge({ readTranscript: async () => doc });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-vbare', text: 'e', isSender: true, linkedMessageID: 'vn-bare' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 hola bare'));
    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toHaveLength(0);
    expect(fake.posts.find((p) => p.text === '👂 hola bare').replyToMessageID).toBe('vn-bare');
    expect(incoming.some((i) => i.from.msgKey === 'reply-vbare')).toBe(false);
  });

  // ANY LOCAL BEING'S NAME (operator 2026-10-23: no default agent, the readback stays): the gate's
  // list is every local being's tokens (boot's replyWakeWords), so `w` reads back like `e`. Anything
  // more than the bare name, a non-voice quote with no synthesizer, or a stranger: a normal wake.
  // contract 8.4
  describe('a bare name of ANY local being reads back (w beside e)', () => {
    const LOCAL = { wakeWords: [...EW, 'w'], replyWakeWords: [...EW, 'w'] };
    it('a bare "w" reply to a voice note → 👂 transcript, no turn', async () => {
      const transcribe = countingTranscribe();
      const { incoming } = await startBridge({ ...LOCAL, readTranscript: async () => transcriptDoc(voiceLine('vn-w', 'hola w')), transcribe });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-w', text: 'w', isSender: true, linkedMessageID: 'vn-w' })] });
      const reveal = await waitFor(() => fake.posts.find((p) => p.text === '👂 hola w'));
      expect(reveal.replyToMessageID).toBe('vn-w');
      expect(transcribe.calls).toBe(0);
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-w', text: 'plain human line' })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-w'));
      expect(incoming.some((i) => i.from.msgKey === 'reply-w')).toBe(false);
    });
    it('"w what does it say?" replying to a voice note is a normal wake — nothing posted', async () => {
      const { incoming } = await startBridge({ ...LOCAL, readTranscript: async () => transcriptDoc(voiceLine('vn-w2', 'hola')) });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-w2', text: 'w what does it say?', isSender: true, linkedMessageID: 'vn-w2' })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-w2'));
      expect(fake.posts).toHaveLength(0);
    });
    it('a bare "w" replying to a TEXT message with no synthesizer wired is a normal wake', async () => {
      const { incoming } = await startBridge({ ...LOCAL, readTranscript: async () => transcriptDoc(textLine('tn-w', 'hello there')) });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-w3', text: 'w', isSender: true, linkedMessageID: 'tn-w' })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-w3'));
      expect(fake.posts).toHaveLength(0);
    });
    it('🔊 a bare "w" replying to a TEXT message calls synthesize as before and wakes nobody', async () => {
      const synthesize = countingSynthesize();
      const { incoming } = await startBridge({ ...LOCAL, readTranscript: async () => transcriptDoc(textLine('tn-w4', 'hello there')), synthesize, voice: 'ona' });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-w4', text: 'w', isSender: true, linkedMessageID: 'tn-w4' })] });
      await waitFor(() => fake.uploads.length === 1);
      expect(synthesize.calls).toBe(1);
      expect(synthesize.lastText).toBe('hello there');
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-w4', text: 'plain human line' })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-w4'));
      expect(incoming.some((i) => i.from.msgKey === 'reply-w4')).toBe(false);
    });
    it('a stranger\'s bare "w" (not the account, not allowed) gets no readback — a normal wake', async () => {
      const { incoming } = await startBridge({ ...LOCAL, readTranscript: async () => transcriptDoc(voiceLine('vn-w5', 'hola')) });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-w5', text: 'w', isSender: false, senderID: 'someone@beeper.local', linkedMessageID: 'vn-w5' })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-w5'));
      expect(fake.posts).toHaveLength(0);
    });
  });

  // E's OWN reply lines carry NO id in transcript.md (replyLine's format is `[@being
  // (HH:MM)]: body`, unconditionally) — so quoting E's own PRIOR message must fall back to
  // _seenText (this file's own edit-detection cache, seeded on first sight of any message
  // including our own echoed-back sends), not just transcript.md, or the mirror silently
  // misses and E wakes normally instead of reading itself back (live bug, 2026-08-10).
  it('a bare "e" reply to a message E ITSELF SENT reads it back — transcript.md has no id for it, falls back to _seenText', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('unrelated-id', 'irrelevant'));   // transcript.md has NOTHING for E's own reply
    const { bridge, incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    await sendSettled(bridge, 'this is what E said earlier', { chatId: CHAT('chat-1') });
    const ownId = fake.posts[0].confirmedID;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: ownId, text: 'this is what E said earlier' })] });   // E's own echo — seeds _seenText
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-own', text: 'e', isSender: true, linkedMessageID: ownId })] });
    await waitFor(() => fake.uploads.length === 1);
    expect(synthesize.calls).toBe(1);
    expect(synthesize.lastText).toBe('this is what E said earlier');   // found via _seenText, not transcript.md
    const ack = await waitFor(() => fake.posts.find((p) => p.text === '🔊 reading…'));
    await waitFor(() => fake.edits.some((e) => e.messageID === ack.confirmedID && e.text === '🔊'));
    expect(fake.edits.some((e) => e.messageID === 'reply-own')).toBe(false);   // the trigger is never touched
    expect(fake.deletes).toEqual([]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-own', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-own'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-own')).toBe(false);   // E did NOT wake for it
  });

  it('REGRESSION: the existing bare @e reply to a VOICE note is unaffected by the text-mirror branch (still reveals via a new message, never synthesizes)', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(voiceLine('vn-mirror', 'hola que tal'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-vm', text: '@e', isSender: true, linkedMessageID: 'vn-mirror' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 hola que tal'));
    expect(fake.posts.find((p) => p.text === '👂 hola que tal').replyToMessageID).toBe('vn-mirror');   // voice branch's own reveal, untouched
    expect(synthesize.calls).toBe(0);                         // the text-mirror branch never ran (voice branch returned first)
    expect(fake.uploads).toHaveLength(0);
    expect(fake.edits).toHaveLength(0);
    expect(fake.deletes).toHaveLength(0);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-vm', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-vm'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-vm')).toBe(false);
  });

  it('no synthesize/voice wired (e.g. a node with no voice_service) → the text-mirror branch no-ops, falling through to @e→E cleanly', async () => {
    const doc = transcriptDoc(textLine('tn-nosynth', 'hello there'));
    const { incoming } = await startBridge({ readTranscript: async () => doc });   // default synthesize/voice = null
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-nosynth', text: '@e', isSender: true, linkedMessageID: 'tn-nosynth' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-nosynth'));
    expect(fake.edits).toHaveLength(0);
    expect(fake.uploads).toHaveLength(0);
    expect(fake.deletes).toHaveLength(0);
    expect(incoming.find((i) => i.from.msgKey === 'reply-nosynth').from.atEStart).toBe(true);   // plain @e still wakes E
  });

  it('bodyForMessageId MISS (not a reply to anything with a transcript entry) → falls through to @e→E, synthesize never called', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('some-other-id', 'unrelated'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-miss2', text: '@e', isSender: true, linkedMessageID: 'missing-id' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-miss2'));
    expect(synthesize.calls).toBe(0);
    expect(fake.edits).toHaveLength(0);
    expect(fake.uploads).toHaveLength(0);
    expect(incoming.find((i) => i.from.msgKey === 'reply-miss2').from.atEStart).toBe(true);
  });

  it('synthesis FAILURE (synthesize returns null) → falls through to @e→E; no media sent, trigger not touched, ack edited to say so', async () => {
    const synthesize = async () => null;   // declines, e.g. the worker rejected the request
    const doc = transcriptDoc(textLine('tn-fail', 'hello there'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-synthfail', text: '@e', isSender: true, linkedMessageID: 'tn-fail' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-synthfail'));
    expect(fake.uploads).toHaveLength(0);
    const ack = await waitFor(() => fake.posts.find((p) => p.text === '🔊 reading…'));
    expect(ack).toBeTruthy();                                                       // ack IS posted before synthesis is attempted …
    await waitFor(() => fake.edits.length > 0);
    expect(fake.edits.map((e) => [e.messageID, e.text])).toEqual([[ack.confirmedID, '🔊 could not read it aloud']]);   // … EDITED to say so on decline; trigger never touched
    expect(fake.deletes).toEqual([]);
    expect(incoming.find((i) => i.from.msgKey === 'reply-synthfail').from.atEStart).toBe(true);   // fell through, not eaten
  });

  it('synthesis THROWS → falls through to @e→E cleanly (never blocks the normal wake path); ack edited to say so', async () => {
    const synthesize = async () => { throw new Error('tts worker unreachable'); };
    const doc = transcriptDoc(textLine('tn-throw', 'hello there'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona' });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-throw', text: '@e', isSender: true, linkedMessageID: 'tn-throw' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-throw'));
    expect(fake.uploads).toHaveLength(0);
    const ack = await waitFor(() => fake.posts.find((p) => p.text === '🔊 reading…'));
    expect(ack).toBeTruthy();
    await waitFor(() => fake.edits.length > 0);
    expect(fake.edits.map((e) => [e.messageID, e.text])).toEqual([[ack.confirmedID, '🔊 could not read it aloud']]);
    expect(fake.deletes).toEqual([]);
    expect(incoming.find((i) => i.from.msgKey === 'reply-throw').from.atEStart).toBe(true);
  });

  // ── THE REPLY GATE HAS ITS OWN VOCABULARY (operator 2026-09-01) ───────────────────────────
  // This gate and the MENTION gate are two DIFFERENT consumers of what used to be one list.
  // When `e` became kg's `fallback_handle` instead of a declared handle (2026-08-31) it left
  // `wakeWords` — and with it this gate — so replying `e` to a voice note started doing nothing
  // and only @ekg/@egptkg worked. The fix is a SECOND list for THIS gate (the persona's wake
  // tokens ∪ its OWN fallback tokens), never a wider `wakeWords`: `wakeWords` feeds atE, which is
  // computed BEFORE any membership guard exists to say otherwise, so widening it would have kg
  // claim a mention owned by do's account and revive the two-spines-answer-one-mention bug
  // (src/spine/router.mjs, "AND THIS IS WHY `wakeWords` IS LEFT ALONE"). This gate can safely see
  // more because it is a different question: it requires the WHOLE reply to be nothing but the
  // token, and it answers "read this back", not "take a turn".
  const KG_WAKE = ['ekg', 'egptkg'];              // kg's DECLARED handles — the MENTION path's list
  const KG_REPLY_WAKE = ['ekg', 'egptkg', 'e'];   // …∪ its fallback_handle token — THIS gate's list

  // contract 8.4
  it('REPRODUCE-FIRST: replying `e` to a VOICE NOTE reads the transcript back (before: nothing — `e` had left wakeWords)', async () => {
    const doc = transcriptDoc(voiceLine('vn-fb', 'hola que tal'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, wakeWords: KG_WAKE, replyWakeWords: KG_REPLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-fb', text: 'e', isSender: true, linkedMessageID: 'vn-fb' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 hola que tal'));
    expect(fake.posts.find((p) => p.text === '👂 hola que tal').replyToMessageID).toBe('vn-fb');   // a NEW message on the ORIGINAL note
    expect(fake.edits).toHaveLength(0);                                                            // the trigger is never touched
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-fb', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-fb'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-fb')).toBe(false);   // substituted, never routed to E
  });

  it('the `@`-prefixed form of a fallback token works too — same gate, same both-forms rule as a declared handle', async () => {
    const doc = transcriptDoc(voiceLine('vn-fb2', 'hola de nuevo'));
    await startBridge({ readTranscript: async () => doc, wakeWords: KG_WAKE, replyWakeWords: KG_REPLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-fb2', text: '@e', isSender: true, linkedMessageID: 'vn-fb2' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 hola de nuevo'));
  });

  // ONE GATE, TWO BEHAVIOURS, chosen by WHAT IS QUOTED (operator 2026-09-01: "replying to 'e' to a
  // text should read it then also. before it was 'ev', but we can reuse the 'e'"). The text branch
  // is the SAME 2026-08-10 mirror above — no second synthesis path; only its vocabulary changed.
  // contract 8.4
  it('REPRODUCE-FIRST: replying `e` to a TEXT synthesizes that text and returns it as audio', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('tn-fb', 'hello there'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona', wakeWords: KG_WAKE, replyWakeWords: KG_REPLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-fbtxt', text: 'e', isSender: true, linkedMessageID: 'tn-fb' })] });
    await waitFor(() => fake.uploads.length === 1);
    expect(synthesize.calls).toBe(1);
    expect(synthesize.lastText).toBe('hello there');                          // verbatim — no model turn, no new content
    const mediaPost = await waitFor(() => fake.posts.find((p) => p.attachment));   // the media POST lands a tick after the upload
    expect(mediaPost.replyToMessageID).toBe('tn-fb');                         // audio replies to the ORIGINAL quoted text
    const ack = await waitFor(() => fake.posts.find((p) => p.text === '🔊 reading…'));
    await waitFor(() => fake.edits.some((e) => e.messageID === ack.confirmedID && e.text === '🔊'));
    expect(fake.edits.some((e) => e.messageID === 'reply-fbtxt')).toBe(false);
    expect(fake.deletes).toEqual([]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'sentinel-fbtxt', text: 'plain human line' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'sentinel-fbtxt'));
    expect(incoming.some((i) => i.from.msgKey === 'reply-fbtxt')).toBe(false);
  });

  // ── THE LOCK THAT MATTERS: the wider list reaches THIS gate and NOTHING else. atE is still
  //    computed from `wakeWords`, so a guarded token stays the ROUTER's to judge (it alone can
  //    ask whether the peer account is in this chat). ──
  it('LOCK: a fallback token never widens the MENTION path — a plain `e` line, and a reply-`e` that MISSES, both arrive atE=false', async () => {
    const doc = transcriptDoc(textLine('unrelated-id', 'unrelated'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, wakeWords: KG_WAKE, replyWakeWords: KG_REPLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'plain-e', text: 'e estás?', isSender: false, senderName: 'Bea' })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-nohit', text: 'e', isSender: true, linkedMessageID: 'no-entry-for-this' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-nohit'));
    expect(incoming.find((i) => i.from.msgKey === 'plain-e').from.atEAnywhere).toBe(false);
    const miss = incoming.find((i) => i.from.msgKey === 'reply-nohit');
    expect(miss.from.atEAnywhere).toBe(false);   // the bridge claims nothing…
    expect(miss.text).toBe('e');                 // …and the token survives into the body, so the router's guard CAN decide
  });

  // A MEDIA-ANNOUNCEMENT quote is the ONE sub-case of this gate that takes a real TURN, so the
  // address token must stay in the body it hands on: the router (which can ask about membership)
  // decides who describes the image, exactly as it decides every other guarded mention. Dropping
  // the token — as the substitution used to — left a `mention`-mode chat (the default) with a
  // describe instruction addressed to nobody, which is silence.
  it('a MEDIA-announcement quote keeps the trigger token in the substituted body (the router, not the bridge, decides)', async () => {
    const synthesize = countingSynthesize();
    const doc = transcriptDoc(textLine('img-fb', '(image cat.png) [saved: media/20260901-abc-cat.png]'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, synthesize, voice: 'ona', wakeWords: KG_WAKE, replyWakeWords: KG_REPLY_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-imgfb', text: '@e', isSender: true, linkedMessageID: 'img-fb' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-imgfb'));
    expect(synthesize.calls).toBe(0);
    expect(fake.uploads).toHaveLength(0);
    const turn = incoming.find((i) => i.from.msgKey === 'reply-imgfb');
    expect(turn.text).toBe("@e Describe what you see in the message you're replying to.");
    expect(turn.from.atEAnywhere).toBe(false);   // a guarded token is NOT claimed here — router.mjs's job
  });

  // ── THE REGRESSION LOCK: a node that configures no fallback hands no second list, and this
  //    gate is then exactly `wakeWords` — byte-identical to before this existed. ──
  it('REGRESSION: with NO replyWakeWords the gate IS `wakeWords` — `e` does nothing, a declared handle still reveals', async () => {
    const doc = transcriptDoc(voiceLine('vn-reg', 'hola'));
    const { incoming } = await startBridge({ readTranscript: async () => doc, wakeWords: KG_WAKE });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-reg', text: 'e', isSender: true, linkedMessageID: 'vn-reg' })] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-reg'));
    expect(fake.posts.some((p) => (p.text || '').startsWith('👂'))).toBe(false);   // not in the vocabulary → no substitution
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-reg2', text: 'ekg', isSender: true, linkedMessageID: 'vn-reg' })] });
    await waitFor(() => fake.posts.some((p) => p.text === '👂 hola'));            // …a DECLARED handle is unaffected
  });

  // PER-CHAT HANDLES (operator 2026-10-24): where a chat's entry sets E's handles to [ekg], boot hands
  // the bridge that chat's sets (wakeWordsIn); there a bare `e` is no name of E's and `ekg` is.
  describe('beeper bridge — per-chat handles (wakeWordsIn)', () => {
    const NODE = { wakeWords: ['e', 'egpt', 'ekg'], replyWakeWords: ['e', 'egpt', 'ekg'] };
    const HERE = { wakeWords: ['ekg'], voiceWakeWords: [], replyWakeWords: ['ekg'] };
    const asked = [];
    const wakeWordsIn = async (network, chatID) => { asked.push([network, chatID]); return chatID === 'chat-team' ? HERE : null; };
    const team = (over) => liveMsg({ chatID: CHAT('chat-team'), isSender: true, ...over });

    // contract 8.4
    it('REPRODUCE-FIRST: in the override chat a bare `e` reply to a voice note reads nothing back; `ekg` does', async () => {
      const doc = transcriptDoc(voiceLine('vn-pc', 'hola equipo'));
      const { incoming } = await startBridge({ ...NODE, wakeWordsIn, readTranscript: async () => doc });
      fake.emit({ type: 'message.upserted', entries: [team({ id: 'reply-pc-e', text: 'e', linkedMessageID: 'vn-pc' })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'reply-pc-e'));
      expect(fake.posts.some((p) => (p.text || '').startsWith('👂'))).toBe(false);
      expect(incoming.find((i) => i.from.msgKey === 'reply-pc-e').from.atEAnywhere).toBe(false);
      fake.emit({ type: 'message.upserted', entries: [team({ id: 'reply-pc-ekg', text: 'ekg', linkedMessageID: 'vn-pc' })] });
      await waitFor(() => fake.posts.some((p) => p.text === '👂 hola equipo'));
      expect(asked).toContainEqual(['whatsapp', 'chat-team']);
    });

    it('the mention flag follows the chat\'s set: "e hola" there is atE=false, "ekg hola" atE=true', async () => {
      const { incoming } = await startBridge({ ...NODE, wakeWordsIn });
      fake.emit({ type: 'message.upserted', entries: [team({ id: 'pc-e', text: 'e hola', isSender: false })] });
      fake.emit({ type: 'message.upserted', entries: [team({ id: 'pc-ekg', text: 'ekg hola', isSender: false })] });
      await waitFor(() => incoming.some((i) => i.from.msgKey === 'pc-ekg') && incoming.some((i) => i.from.msgKey === 'pc-e'));
      expect(incoming.find((i) => i.from.msgKey === 'pc-e').from.atEAnywhere).toBe(false);
      expect(incoming.find((i) => i.from.msgKey === 'pc-ekg').from.atEStart).toBe(true);
    });

    // contract 8.4
    it('LOCK: a chat with no override keeps the node sets — a bare `e` reads back', async () => {
      const doc = transcriptDoc(voiceLine('vn-pc2', 'hola resto'));
      await startBridge({ ...NODE, wakeWordsIn, readTranscript: async () => doc });
      fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'reply-pc2', text: 'e', isSender: true, linkedMessageID: 'vn-pc2' })] });
      await waitFor(() => fake.posts.some((p) => p.text === '👂 hola resto'));
    });
  });
});

// The pure transcript.md parser the reuse path depends on (operator 2026-07-20). Locks the exact
// entry format it must read and the multi-line / id-matching / non-voice behaviour.
describe('transcriptionForNoteId (transcript.md reuse parser)', () => {
  it('extracts a single-line voice transcription by message id (ignoring front matter)', () => {
    const doc = ['---', 'name: Bea', 'slug: bea', '---', '',
      'Bea@[Bea].wa (14:32) #42: (voice transcription, 8s) hola que tal', ''].join('\n');
    expect(transcriptionForNoteId(doc, '42')).toBe('hola que tal');
    expect(transcriptionForNoteId(doc, 42)).toBe('hola que tal');   // id compared as string
  });

  it('extracts a MULTI-LINE transcription up to the NEXT entry (a being reply)', () => {
    const doc = [
      'Bea@[Bea].wa (14:32) #vn-9: (voice transcription, 20s) line one',
      'line two continues',
      'line three ends',
      '',
      '[@e.kg (14:33)]: got it',
      '',
    ].join('\n');
    expect(transcriptionForNoteId(doc, 'vn-9')).toBe('line one\nline two continues\nline three ends');
  });

  it('matches the MESSAGE id (after the time), not a re-#<id> reply tag', () => {
    const doc = 'An@[Bea].wa (14:32) #100 re #40: (voice transcription) the answer\n\n';
    expect(transcriptionForNoteId(doc, '100')).toBe('the answer');   // the message id
    expect(transcriptionForNoteId(doc, '40')).toBe(null);            // the reply-target tag is NOT the entry id
  });

  // The 2026-09-01 line shape: the reply reference moved into the front of the BODY as
  // `[re #<rid>] `. transcript-log.bodyForMessageId strips it back off, so the voice marker is
  // still the first thing in the body here — without that strip this returns null and a voice
  // note that was a REPLY silently stops being reusable.
  it('reads the NEW `#<id>: [re #<rid>] (voice transcription…)` shape', () => {
    const doc = 'An@[Bea].wa (14:32) #100: [re #40] (voice transcription) the answer\n\n';
    expect(transcriptionForNoteId(doc, '100')).toBe('the answer');
    expect(transcriptionForNoteId(doc, '40')).toBe(null);
  });

  it('returns null for a text (non-voice) entry, and for a missing id', () => {
    const doc = transcriptDocLike('Bea@[Bea].wa (14:32) #tn-1: just text, no marker');
    expect(transcriptionForNoteId(doc, 'tn-1')).toBe(null);   // id present but not a voice note
    expect(transcriptionForNoteId(doc, 'nope')).toBe(null);   // id absent
  });

  it('is not fooled by a coincidental "(HH:MM) #id" inside a LATER entry body', () => {
    const doc = [
      'Bea@[Bea].wa (14:32) #real: (voice transcription) the real note',
      '',
      'Ana@[Bea].wa (14:40) #other: talking about (14:32) #real over here',
      '',
    ].join('\n');
    expect(transcriptionForNoteId(doc, 'real')).toBe('the real note');
  });

  it('returns null on empty / nullish input', () => {
    expect(transcriptionForNoteId('', 'x')).toBe(null);
    expect(transcriptionForNoteId(null, 'x')).toBe(null);
    expect(transcriptionForNoteId('Bea@[Bea].wa (14:32) #1: (voice transcription) hi', null)).toBe(null);
  });
});

// tiny local helper for the parser tests (no front matter needed)
function transcriptDocLike(...lines) { return lines.join('\n\n') + '\n\n'; }

// ═══ THE EAR PROBE — deaf-bridge detection (operator 2026-07-07; ROADMAP §3) ═════════
//
// MEASURED OUTAGE, 2026-07-07: this bridge was DEAF for ~8.5h — process alive, the spine
// tick beating, the WS reporting "open", ZERO inbound on real traffic, operator commands
// silently unheard. Nothing in the system could see it: the daemon's deadman
// (src/daemon-runtime.mjs checkLiveness) only proves the LOOP runs, and `isAlive()` is
// `_wsReady` — the ONE flag that stays TRUE through exactly this failure, which is why the
// probe never reads it.
//
// The operator REJECTED a passive last-inbound-age detector (false-alarms on a quiet night;
// a draining backlog masks real deafness — both happened that day). The check is ACTIVE, and
// the SENDER IS OUT OF BAND (operator 2026-07-26: "a deaf-bridge detection (beeper) could be
// done using telegram api and self sending a message to spine"): the message is injected with
// Telegram's own API and must come back THROUGH Beeper. Send and receive share no machinery,
// and the probe message is not "ours" — it takes the ordinary inbound path a human message
// takes, which is exactly the path that broke. Rationale: src/ear-probe.mjs.
describe('beeper bridge — the ear probe (deaf-bridge detection)', () => {
  // A probe on the fake clock: 60s cadence, 45s arrival window (first probe at 20s), with the
  // Telegram API pointed at the fake server instead of api.telegram.org.
  const probeCfg = (over = {}) => ({
    earProbeTelegram: { token: 'tg-bot-token', chatId: 424242, apiBase: `http://127.0.0.1:${fake.port}` },
    earProbeEveryMs: 60_000,
    earProbeTimeoutMs: 45_000,
    ...over,
  });

  // Deliver the injected message the way Beeper would: an ORDINARY inbound in a bridged
  // Telegram chat, from the bot — nothing marks it as ours. A trailing marker rides along so a
  // test can wait on ORDER (the ear is fed entries in order) instead of sleeping.
  const deliver = (text) => fake.emit({ type: 'message.upserted', entries: [
    liveMsg({ id: 'tg-probe', chatID: CHAT('chat-tg'), isSender: false, senderID: 'bot@telegram.local', senderName: 'egpt-ear-bot', text }),
    liveMsg({ id: 'after-probe', chatID: CHAT('chat-tg'), isSender: false, senderID: 'bot@telegram.local', text: 'after-the-probe' }),
  ] });

  // Budget note: this one waits out the bridge's REAL 3s reconnect backoff (RECONNECT_MIN_MS
  // is not on the injected clock) to prove the redial actually happens — "restart the bridge"
  // is the operator's requirement, and an unasserted restart is exactly the kind of thing that
  // silently does not work. Every other test here is on the fake clock and costs nothing.
  it('REPRODUCE-FIRST: a socket that reports OPEN but delivers NOTHING is called deaf, and the bridge redials', { timeout: 15_000 }, async () => {
    const clock = makeClock();
    const { bridge } = await startBridge({ scheduler: clock, ...probeCfg() });
    // The live outage's signature: the health flag says everything is fine.
    expect(bridge.isAlive()).toBe(true);
    const closesBefore = fake.socketCloses();
    const subsBefore = fake.subscribed();

    await clock.advance(20_000);                       // the first probe fires
    await waitFor(() => fake.telegram.length === 1);   // …injected OUT OF BAND, via the Telegram API
    expect(fake.telegram[0].chat_id).toBe(424242);
    expect(fake.posts).toHaveLength(0);                // …and NOT through Beeper: the sender is independent
    // The fake never delivers it over the WS — an open socket that carries nothing.
    // Wait for the ARRIVAL WINDOW to be armed (20s + the 45s timeout) rather than guessing
    // how long the injection's HTTP round trip takes.
    await waitFor(() => clock.pending().includes(65_000));
    await clock.advance(45_000);                       // the arrival window elapses
    await waitFor(() => fake.socketCloses() > closesBefore);   // socket dropped…
    await waitFor(() => fake.subscribed() > subsBefore, 9_000); // …and a FRESH session subscribed
  });

  it('the injected message arriving through the bridge is the pass condition — no redial', async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({ scheduler: clock, ...probeCfg() });
    const closesBefore = fake.socketCloses();
    await clock.advance(20_000);
    await waitFor(() => fake.telegram.length === 1);
    deliver(fake.telegram[0].text);
    await waitFor(() => incoming.some((i) => i.text === 'after-the-probe'));
    await clock.advance(45_000);
    expect(fake.socketCloses()).toBe(closesBefore);
    // It is an ORDINARY message all the way through — the probe consumes nothing and hides
    // nothing; the spine sees it exactly as it would any other inbound.
    expect(incoming.some((i) => i.from.msgKey === 'tg-probe')).toBe(true);
  });

  it('OTHER traffic does NOT satisfy the probe (a draining backlog must not mask deafness)', async () => {
    const clock = makeClock();
    const { incoming } = await startBridge({ scheduler: clock, ...probeCfg() });
    const closesBefore = fake.socketCloses();
    await clock.advance(20_000);
    await waitFor(() => fake.telegram.length === 1);
    // Messages ARE flowing — the passive last-inbound detector the operator rejected would
    // read this as "we can hear". Only the nonce we injected counts.
    deliver('some other message entirely');
    await waitFor(() => incoming.some((i) => i.text === 'after-the-probe'));
    await waitFor(() => clock.pending().includes(65_000));
    await clock.advance(45_000);
    await waitFor(() => fake.socketCloses() > closesBefore);
  });

  it('a FAILED injection is INCONCLUSIVE, never deaf — a broken sender cannot restart the bridge', async () => {
    const clock = makeClock();
    const { bridge } = await startBridge({ scheduler: clock, ...probeCfg({
      earProbeTelegram: { token: 'tg-bot-token', chatId: 424242, apiBase: 'http://127.0.0.1:1' },   // nothing listening
    }) });
    const closesBefore = fake.socketCloses();
    await clock.advance(20_000);
    await clock.advance(45_000);
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.socketCloses()).toBe(closesBefore);
    expect(bridge.isAlive()).toBe(true);
  });

  it('never overlaps: a tick during a probe is DROPPED, not queued (at most one message per window, forever)', async () => {
    const clock = makeClock();
    // Cadence DELIBERATELY shorter than the arrival window, so the next tick lands while the
    // first probe is still waiting — the case a queueing implementation would turn into a
    // burst on a long outage.
    await startBridge({ scheduler: clock, ...probeCfg({ earProbeEveryMs: 10_000 }) });
    await clock.advance(20_000);
    await waitFor(() => fake.telegram.length === 1);
    await waitFor(() => clock.pending().includes(65_000));
    await clock.advance(10_000);          // the next cadence tick, mid-probe
    await clock.advance(10_000);          // and another
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.telegram).toHaveLength(1);
  });

  it('no Telegram token / chat id → the probe is simply OFF (fail closed, never a boot error)', async () => {
    const clock = makeClock();
    const { bridge } = await startBridge({ scheduler: clock, earProbeEveryMs: 60_000, earProbeTimeoutMs: 45_000 });
    await clock.advance(20_000);
    await clock.advance(60_000);
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.telegram).toHaveLength(0);
    expect(fake.posts).toHaveLength(0);   // and NO fallback to some other transport
    expect(bridge.isAlive()).toBe(true);
  });

  it('a token with no chat id is also OFF (both are required)', async () => {
    const clock = makeClock();
    await startBridge({ scheduler: clock, ...probeCfg({ earProbeTelegram: { token: 'tg-bot-token', apiBase: `http://127.0.0.1:${fake.port}` } }) });
    await clock.advance(20_000);
    await clock.advance(60_000);
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.telegram).toHaveLength(0);
  });

  it('earProbeEveryMs 0 disables it (the house off-switch)', async () => {
    const clock = makeClock();
    await startBridge({ scheduler: clock, ...probeCfg({ earProbeEveryMs: 0 }) });
    await clock.advance(20_000);
    await clock.advance(3_600_000);
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.telegram).toHaveLength(0);
  });
});

// ═══ STARTUP READINESS — the deterministic seam this file used to race ══════════════
//
// The owner-name map is filled by a FIRE-AND-FORGET GET /v1/accounts at bridge start (it
// must never block start: on a wedged Beeper, api() has no request timeout). Tests used to
// wait for the SERVER to have seen the request and then sleep 50ms hoping the CLIENT had
// parsed the answer — a guess raced against vitest's 5s per-test budget, which is what made
// this whole FILE flake under full parallel load. `startupReady` settles when that fetch has
// settled, so the wait is exact instead of hopeful.
describe('beeper bridge — startupReady', () => {
  it('a SLOW /v1/accounts (what parallel load does) still attributes the owner — awaited, not slept on', async () => {
    fake.serverOpts.accountsDelayMs = 300;   // deterministic stand-in for "the machine is loaded"
    fake.accounts.push({ accountID: 'whatsapp', user: { fullName: 'An', isSelf: true } });
    const { incoming } = await startBridge();   // startBridge awaits startupReady — exact, no sleep
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ isSender: true, accountID: 'whatsapp', senderID: '@anaprueba:beeper.com', senderName: '@anaprueba:beeper.com', text: 'mine' }),
    ] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.senderName).toBe('An');
  });

  it('settles (never rejects) even when the fetch FAILS — start is never blocked on Beeper', async () => {
    const { bridge } = await startBridge({ baseUrl: 'http://127.0.0.1:1' });   // nothing listening
    await expect(bridge.startupReady).resolves.toBeUndefined();
  });
});

// ═══ THIS INSTALL'S OWN IDENTITIES (operator 2026-09-12) ════════════════════════════
//
// *"if 'Rodz' or the number or de beeper user, or email, then that account (secondary) is used to
// talk"* — the mouth has to be recognisable in a chat by ANY identifier its account answers to,
// not only by its phone. selfIdentities() reads them off the SAME startup GET /v1/accounts the
// owner-name map above rides; the fixtures below are the LIVE payload measured 2026-09-12 on both
// of the operator's installs, field for field.
describe("beeper bridge — selfIdentities: every identifier this install answers to", () => {
  // mouth.acct's install, verbatim shape: a matrix entry carrying the Beeper user id and the
  // email, and a whatsapp entry carrying the phone. `loginID` duplicated `user.id` in all five
  // measured entries; it is here so a reading that preferred it would still be exercised.
  const DOLLY = () => ([
    { accountID: 'matrix', loginID: '@mouth-acct:beeper.com', network: 'Beeper',
      user: { id: '@mouth-acct:beeper.com', email: 'mouth.acct@example.com', fullName: 'Beeper User', username: 'mouth-acct:beeper.com', isSelf: true } },
    { accountID: 'whatsapp', loginID: '15550100002', network: 'WhatsApp',
      user: { id: '15550100002', fullName: 'rodz', phoneNumber: '+15550100002', displayText: '+1 555-010-0002', isSelf: true } },
  ]);

  it('reports the phone, the Beeper user id AND the email — the three the payload actually carries', async () => {
    fake.accounts.push(...DOLLY());
    const { bridge } = await startBridge();
    expect(await bridge.selfIdentities()).toEqual(
      expect.arrayContaining(['+15550100002', '@mouth-acct:beeper.com', 'mouth.acct@example.com']),
    );
  });

  // WhatsApp's `user.id` IS its own number, so it keys to the phone already reported. The list
  // dedupes on idKey, not on the string, or the same identity would be asked for twice.
  it("WhatsApp's user.id collapses into the phone it already reported — no duplicate identity", async () => {
    fake.accounts.push(...DOLLY());
    const { bridge } = await startBridge();
    const mine = await bridge.selfIdentities();
    expect(mine).toHaveLength(3);
    expect(mine.filter((v) => v.replace(/\D/g, '') === '15550100002')).toHaveLength(1);
  });

  // THE DISPLAY NAME IS OUT, deliberately (see _selfIdentities' header). "Rodz" is what the
  // operator's own list starts with and it really is `fullName` here — and it is also the one
  // identifier any participant can set to whatever they like, while participantKeys does not key
  // it at all. This is the lock on that decision, so overruling it has to be done on purpose.
  it("does NOT report the display name, even though it is exactly the operator's 'Rodz'", async () => {
    fake.accounts.push(...DOLLY());
    const { bridge } = await startBridge();
    expect(await bridge.selfIdentities()).not.toContain('rodz');
  });

  // isSelf is the correctness guard: an entry describing somebody else is not this install.
  it('an entry that is not isSelf contributes nothing', async () => {
    fake.accounts.push({ accountID: 'whatsapp', user: { id: '15550001111', phoneNumber: '+15550001111', email: 'someone@else.example', isSelf: false } });
    const { bridge } = await startBridge();
    expect(await bridge.selfIdentities()).toEqual([]);
  });

  // ── THE REPRODUCTION (operator 2026-09-12) ──────────────────────────────────────────────────
  // A Beeper-NATIVE room: every participant is a '@name:beeper.com' Matrix user and NOBODY
  // carries a phoneNumber (the live shape of the operator's own "Beeper Updates" room). The mouth
  // is in it — as '@mouth-acct:beeper.com', the id its own /v1/accounts payload reports — and
  // before this change selfIdentities() offered only the phone, so the membership loop in
  // src/spine/boot.mjs routeLocally asked the one question the roster could not answer and
  // concluded the mouth was absent.
  it('a chat that carries the mouth ONLY by its Beeper id is found through the identities it reports', async () => {
    fake.accounts.push(...DOLLY());
    fake.chats.set(CHAT('beeper-native'), { title: 'Beeper Updates', type: 'group', isMuted: false, accountID: 'matrix',
      participants: { items: [
        { id: '@anaprueba:beeper.com', isSelf: true },     // the viewing account — no phone, as always
        { id: '@mouth-acct:beeper.com' },                    // THE MOUTH, and no phone anywhere on it
        { id: '@help:beeper.com', fullName: 'Beeper Help' },
      ] } });
    const { bridge } = await startBridge();
    const mine = await bridge.selfIdentities();
    const answers = [];
    for (const id of mine) answers.push(await bridge.chatHasParticipant('beeper-native', id));
    expect(answers).toContain(true);
  });

  // EMAIL, same loop. The 2026-09-12 sweep of both installs (620 participant entries, 268
  // distinct ids) found NO email-shaped participant id, so this is not a live case — it locks the
  // READING, because participantKeys keys `p.id` whatever shape it has and a network that names
  // its people by address would land here.
  it('an email-shaped participant id is matched by the email the payload reports', async () => {
    fake.accounts.push(...DOLLY());
    fake.chats.set(CHAT('by-email'), { title: 'Addressed', type: 'group', isMuted: false, accountID: 'matrix',
      participants: { items: [
        { id: '@anaprueba:beeper.com', isSelf: true },
        { id: 'mouth.acct@example.com' },
        { id: 'someone@else.example' },
      ] } });
    const { bridge } = await startBridge();
    const mine = await bridge.selfIdentities();
    const answers = [];
    for (const id of mine) answers.push(await bridge.chatHasParticipant('by-email', id));
    expect(answers).toContain(true);
  });
});

// The thinking train's end (2026-11-25, two nodes on one account) reads what THIS account shows on its line.
describe("beeper bridge — ownReactions: this account's reactions on a message", () => {
  const RODZ = () => ([{ accountID: 'whatsapp', loginID: '15550100002', user: { id: '15550100002', phoneNumber: '+15550100002', isSelf: true } }]);
  const ROSTER = { title: 'An', type: 'group', isMuted: false, accountID: 'whatsapp', participants: { items: [
    { id: '@whatsapp_lid-1:beeper.local', phoneNumber: '+15550100002' },
    { id: '@whatsapp_lid-2:beeper.local', phoneNumber: '+15550100001' },
  ] } };

  it("GET the message: our own participant's keys only, by its id or by the roster's phone", async () => {
    fake.accounts.push(...RODZ());
    fake.chats.set(CHAT('own'), ROSTER);
    fake.messages.set(CHAT('own'), [{ id: '41174', reactions: [
      { id: 'a', participantID: '@whatsapp_lid-1:beeper.local', reactionKey: '🤔' },
      { id: 'b', participantID: '@whatsapp_lid-2:beeper.local', reactionKey: '👍' },
      { id: 'c', participantID: '15550100002', reactionKey: '🤓' },
    ] }]);
    const { bridge } = await startBridge();
    expect(await bridge.ownReactions(CHAT('own'), '41174')).toEqual(['🤔', '🤓']);
  });

  it('null when it cannot be told: no identity of ours, the GET fails, or not a chat id', async () => {
    fake.chats.set(CHAT('own'), ROSTER);
    fake.messages.set(CHAT('own'), [{ id: '41174', reactions: [{ id: 'a', participantID: '@whatsapp_lid-1:beeper.local', reactionKey: '🤔' }] }]);
    const none = await startBridge();
    expect(await none.bridge.ownReactions(CHAT('own'), '41174')).toBeNull();
    fake.accounts.push(...RODZ());
    const { bridge } = await startBridge();
    expect(await bridge.ownReactions(CHAT('own'), 'gone')).toBeNull();
    expect(await bridge.ownReactions('tg:42', '41174')).toBeNull();
    expect(await bridge.ownReactions(CHAT('own'), '41174')).toEqual(['🤔']);
  });
});

// ── CHAT MEMBERSHIP (operator 2026-08-31) — "is <identity> a participant of this chat?", the ONE
//    question a `fallback_handle:` asks before waking (src/spine/router.mjs fallbackWake). kg and do
//    stopped sharing a Beeper account: `e` is now a handle on do's account (+1 555…, "Rodz") only,
//    so kg wakes on @e as a fallback ONLY where that identity is not in the chat.
//
//    It rides the EXISTING chat-info GET — same /v1/chats/:id call, same _chatCache entry the
//    arrival path already fills for every inbound message — so no second HTTP path was opened.
//    `fake.chatGets` counts that ONE round trip, which is what makes the cache provable here. ──
describe('beeper bridge — chat membership (fallback_handle, operator 2026-08-31)', () => {
  // participants.items[] with a phoneNumber is the LIVE shape; phoneNumber is the one identifier
  // that means the same thing on BOTH accounts (a participant id does not — each account sees the
  // other through its own namespace).
  const group = (extra = {}) => ({
    title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp',
    participants: { items: [
      { id: 'an@beeper.local', phoneNumber: '+15551112222', fullName: 'An' },
      { id: 'rodz@beeper.local', phoneNumber: '+1 (555) 010-0002', fullName: 'Rodz' },
    ] },
    ...extra,
  });

  it('a group the peer IS in answers true; one the peer is NOT in answers false', async () => {
    fake.chats.set(CHAT('with-peer'), group());
    fake.chats.set(CHAT('no-peer'), { title: 'Solo', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [{ id: 'an@beeper.local', phoneNumber: '+15551112222' }, { id: 'bea@beeper.local', phoneNumber: '+15559998888' }] } });
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('with-peer', '+15550100002')).toBe(true);
    expect(await bridge.chatHasParticipant('no-peer', '+15550100002')).toBe(false);
  });

  // AN ACCOUNT'S OWN ENTRY IN ITS OWN ROSTER CARRIES NO phoneNumber — only a matrix id (measured
  // live on both endpoints 2026-09-06, and the fact makePeerMouth's routing already rests on:
  // "an account's own entry in its own roster carries no phone number at all", src/spine/boot.mjs).
  // So an `unless_present` naming THIS account's own number reads a definite FALSE here, while a
  // real member's number reads true. That asymmetry is the whole reason one config could hope to
  // discriminate between two connections — see tests/multi-connection-wake.test.mjs for what it
  // actually does on a node holding both accounts.
  it("an account's OWN entry has no phoneNumber, so its own number reads ABSENT from its own roster", async () => {
    fake.chats.set(CHAT('own-view'), { title: 'An y Dario', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [
        { id: 'an@beeper.local', fullName: 'An', isSelf: true },          // self — no phoneNumber at all
        { id: 'dario@beeper.local', phoneNumber: '+15550100005' },
        { id: 'rodz@beeper.local', phoneNumber: '+15550100002' },
      ] } });
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('own-view', '+15550100001')).toBe(false);   // An's own number
    expect(await bridge.chatHasParticipant('own-view', '+15550100002')).toBe(true);    // a real member's
  });

  // The fixture stores the peer as "+1 (555) 010-0002" and the config declares "+15550100002".
  // A phone-shaped identity compares on DIGITS ONLY, so punctuation/spacing on either side is
  // irrelevant. The country code is NOT guessed: a bare national form (5550100002) is a DIFFERENT
  // digit string and does not match — declare the full international number, as the operator does.
  it('phone numbers compare on DIGITS — punctuation/spacing on either side is irrelevant', async () => {
    fake.chats.set(CHAT('with-peer'), group());
    const { bridge } = await startBridge();
    for (const form of ['+15550100002', '15550100002', '+1 555-010-0002', '+1 (555) 010 0002']) {
      expect(await bridge.chatHasParticipant('with-peer', form), form).toBe(true);
    }
    expect(await bridge.chatHasParticipant('with-peer', '5550100002')).toBe(false);   // no country code ⇒ not the same identity
  });

  it('a raw participant id still works (shortChatId-normalized, same as allowed_users)', async () => {
    fake.chats.set(CHAT('with-peer'), group());
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('with-peer', 'rodz@beeper.local')).toBe(true);
    expect(await bridge.chatHasParticipant('with-peer', 'nobody@beeper.local')).toBe(false);
  });

  it('CACHED: repeated lookups on one group cost exactly ONE round trip', async () => {
    fake.chats.set(CHAT('with-peer'), group());
    const { bridge } = await startBridge();
    for (let i = 0; i < 5; i++) await bridge.chatHasParticipant('with-peer', '+15550100002');
    expect(fake.chatGets.filter((id) => id === CHAT('with-peer'))).toHaveLength(1);
  });

  // THE 1:1 SHORTCUT: a `type: single` roster is IMMUTABLE — Beeper cannot add a third identity to
  // a 1:1 (that makes a NEW group chat with a new id) — so it never expires, whatever the TTL says.
  // ttl 0 forces a refresh on every non-single lookup, so a single chat that still costs ONE GET is
  // the shortcut working. It is answered from the roster itself, never assumed empty: the
  // operator's own 1:1 WITH the peer account is a single chat that DOES contain it.
  it('a `type: single` chat NEVER re-fetches, even with the TTL driven to zero', async () => {
    fake.chats.set(CHAT('dm-bea'), { title: 'Bea', type: 'single', isMuted: false, accountID: 'whatsapp',
      participants: { items: [{ id: 'an@beeper.local', phoneNumber: '+15551112222' }, { id: 'bea@beeper.local', phoneNumber: '+15559998888' }] } });
    const { bridge } = await startBridge({ participantsTtlMs: 0 });
    for (let i = 0; i < 5; i++) expect(await bridge.chatHasParticipant('dm-bea', '+15550100002')).toBe(false);
    expect(fake.chatGets.filter((id) => id === CHAT('dm-bea'))).toHaveLength(1);
  });

  it('the operator\'s own 1:1 WITH the peer answers TRUE — a single chat is read, never assumed empty', async () => {
    fake.chats.set(CHAT('dm-rodz'), { title: 'Rodz', type: 'single', isMuted: false, accountID: 'whatsapp',
      participants: { items: [{ id: 'an@beeper.local', phoneNumber: '+15551112222' }, { id: 'rodz@beeper.local', phoneNumber: '+15550100002' }] } });
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('dm-rodz', '+15550100002')).toBe(true);
  });

  it('TTL EXPIRY: a group roster IS re-read once it goes stale (ttl 0 ⇒ every lookup refreshes)', async () => {
    fake.chats.set(CHAT('grp'), group());
    const { bridge } = await startBridge({ participantsTtlMs: 0 });
    await bridge.chatHasParticipant('grp', '+15550100002');
    // the peer LEAVES the group; the next lookup past the TTL must see it
    fake.chats.set(CHAT('grp'), { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [{ id: 'an@beeper.local', phoneNumber: '+15551112222' }] } });
    expect(await bridge.chatHasParticipant('grp', '+15550100002')).toBe(false);
    expect(fake.chatGets.filter((id) => id === CHAT('grp')).length).toBeGreaterThan(1);
  });

  // UNKNOWN is not "absent": a failed GET, or a payload with no participants shape, must never read
  // as "nobody is in this chat" — the router treats null as "the token stays its owner's".
  it('a FAILING chat GET answers null (UNKNOWN), never false', async () => {
    fake.chats.set(CHAT('boom'), () => { throw new Error('beeper down'); });
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('boom', '+15550100002')).toBeNull();
  });

  it('a payload carrying NO participants shape answers null (UNKNOWN), never false', async () => {
    fake.chats.set(CHAT('bare'), { title: 'Bare', type: 'group', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('bare', '+15550100002')).toBeNull();
  });

  // The arrival path (dispatch → chatInfo) already GETs the chat for every inbound message, and the
  // roster now rides that SAME response — so by the time the router asks, the answer is a Map read.
  it('the ARRIVAL path already paid for the fetch: a dispatched message leaves the roster cached', async () => {
    fake.chats.set(CHAT('grp2'), group());
    const { incoming, bridge } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ chatID: CHAT('grp2'), text: '@e hola' })] });
    await waitFor(() => incoming.length === 1);
    const before = fake.chatGets.filter((id) => id === CHAT('grp2')).length;
    expect(await bridge.chatHasParticipant('grp2', '+15550100002')).toBe(true);
    expect(fake.chatGets.filter((id) => id === CHAT('grp2'))).toHaveLength(before);   // no extra round trip
  });

  // A chat.upserted fired for a title/mute change omits participants; dropping the cached list
  // would turn a KNOWN membership into UNKNOWN, which silences a fallback handle.
  it('a chat.upserted without participants PRESERVES the cached roster (and one carrying it wins)', async () => {
    fake.chats.set(CHAT('grp3'), group());
    const { bridge } = await startBridge();
    expect(await bridge.chatHasParticipant('grp3', '+15550100002')).toBe(true);
    fake.emit({ type: 'chat.upserted', entries: [{ id: CHAT('grp3'), title: 'Familia renamed', type: 'group' }] });
    await waitFor(() => bridge.getChatName('grp3') === 'Familia renamed');
    expect(await bridge.chatHasParticipant('grp3', '+15550100002')).toBe(true);       // roster survived the rename
    fake.emit({ type: 'chat.upserted', entries: [{ id: CHAT('grp3'), title: 'Familia smaller', type: 'group',
      participants: { items: [{ id: 'an@beeper.local', phoneNumber: '+15551112222' }] } }] });
    await waitFor(() => bridge.getChatName('grp3') === 'Familia smaller');
    expect(await bridge.chatHasParticipant('grp3', '+15550100002')).toBe(false);      // a live departure is seen at once, not at the end of the TTL
  });
});

// ── THE RAW ROSTERS (operator 2026-09-05, the mouth link) ────────────────────────────────────
// crossAccountChatKey keys one real chat across TWO Beeper accounts off the participant PHONE
// NUMBERS, and it reads `participants.items[]` — the roster itself. Every reader past this
// boundary had been served the REDUCED form: listChats normalizes participants away entirely and
// chatInfo's cache keeps only participantKeys, so neither could feed it and feeding it the keys
// back is not the same thing. These two readers hand back the payload, and the cases below are
// about COST as much as correctness: resolving a chat per reply must not walk the account.
describe('beeper bridge — raw chat payloads (crossAccountChatKey needs the roster, not the keys)', () => {
  // Roles only. The VIEWING account's own entry is the phone-less self entry (the measured live
  // shape); the co-account is an ordinary member WITH a number, which is exactly the difference
  // crossAccountChatKey exists to normalize away.
  const roster = { items: [
    { id: 'self@beeper.local', isSelf: true },
    { id: 'co-account@beeper.local', phoneNumber: '+15550000002', fullName: 'Co-account' },
    { id: 'member@beeper.local', phoneNumber: '+15551110001', fullName: 'Member' },
  ] };

  it('chatRaw hands back the PAYLOAD, where listChats/chatHasParticipant only ever hand back the reduction', async () => {
    fake.chats.set(CHAT('grp'), { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp', participants: roster });
    const { bridge } = await startBridge();
    const raw = await bridge.chatRaw('grp');
    expect(raw.participants.items.map((p) => p.phoneNumber)).toEqual([undefined, '+15550000002', '+15551110001']);
    // …and the normalized surface genuinely cannot: this is why the reader exists.
    expect((await bridge.listChats()).find((c) => c.id === 'grp').participants).toBeUndefined();
  });

  it('rides the SAME cached GET as the membership question — a reply costs a Map read, not a round trip', async () => {
    fake.chats.set(CHAT('grp'), { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp', participants: roster });
    const { bridge } = await startBridge();
    await bridge.chatHasParticipant('grp', '+15550000002');
    const after = fake.chatGets.filter((id) => id === CHAT('grp')).length;
    expect(after).toBe(1);
    for (let i = 0; i < 5; i++) expect(await bridge.chatRaw('grp')).toBeTruthy();
    expect(fake.chatGets.filter((id) => id === CHAT('grp'))).toHaveLength(after);   // no second HTTP path, no second cache
  });

  it('a chat listed but never fetched IS fetched once — a listChats entry carries no roster to serve', async () => {
    fake.chats.set(CHAT('grp'), { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp', participants: roster });
    const { bridge } = await startBridge();
    await bridge.listChats();                                    // fills the title/type cache, WITHOUT a roster
    expect(fake.chatGets.filter((id) => id === CHAT('grp'))).toHaveLength(0);
    expect((await bridge.chatRaw('grp')).participants.items).toHaveLength(3);
    expect(fake.chatGets.filter((id) => id === CHAT('grp'))).toHaveLength(1);
  });

  it('a "Chat not found" from Beeper drops the kept payload: the next ask reads again, and says false', async () => {
    fake.chats.set(CHAT('grp'), { title: 'Familia', type: 'single', isMuted: false, accountID: 'whatsapp', participants: roster });
    const { bridge } = await startBridge();
    expect(await bridge.chatRaw('grp')).toBeTruthy();   // a 1:1's is kept for good
    fake.chats.set(CHAT('grp'), () => { throw Object.assign(new Error('Chat not found'), { status: 404 }); });
    fake.reactOpts.postStatus = 404;
    fake.reactOpts.postBody = JSON.stringify({ code: 'NOT_FOUND', message: `Chat not found: ${CHAT('grp')}` });
    expect(await bridge.sendReaction('grp', '1', '👍')).toBe(false);
    expect(await bridge.chatRaw('grp')).toBe(false);
  });

  it('a FAILING GET answers null (UNKNOWN) — never an empty payload a caller could key on', async () => {
    fake.chats.set(CHAT('boom'), () => { throw new Error('beeper down'); });
    const { bridge } = await startBridge();
    expect(await bridge.chatRaw('boom')).toBeNull();
  });

  it('a 404 answers false (DEFINITELY no such chat on this account) — distinct from a failure\'s null', async () => {
    fake.chats.set(CHAT('gone'), () => { throw Object.assign(new Error('Chat not found'), { status: 404 }); });
    fake.chats.set(CHAT('boom'), () => { throw new Error('beeper down'); });
    const { bridge } = await startBridge();
    expect(await bridge.chatRaw('gone')).toBe(false);
    expect(await bridge.chatRaw('boom')).toBeNull();
  });

  it('listChatsRaw serves ONE page by default and the whole account only when asked — the walk is opt-in', async () => {
    // The fake page size is 2 (live it is 25). The receiving half of the mouth reads page one
    // first and walks only when nothing keys alike, so this bound is the feature's cost promise.
    for (const n of ['a', 'b', 'c', 'd', 'e']) fake.chats.set(CHAT(n), { title: n.toUpperCase(), type: 'group', isMuted: false, accountID: 'whatsapp', participants: roster });
    const { bridge } = await startBridge();
    const page1 = await bridge.listChatsRaw();
    expect(page1).toHaveLength(CHATS_PER_PAGE);
    expect(page1[0].participants.items).toHaveLength(3);          // the roster survives, which listChats' items do not carry
    expect(await bridge.listChatsRaw({ full: true })).toHaveLength(5);
  });

  it('CACHED for 60s, with `full` part of the identity — a cached first page never satisfies a full walk', async () => {
    for (const n of ['a', 'b', 'c', 'd', 'e']) fake.chats.set(CHAT(n), { title: n.toUpperCase(), type: 'group', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const before = fake.chatListGets();
    await bridge.listChatsRaw();
    await bridge.listChatsRaw();
    expect(fake.chatListGets() - before).toBe(1);                 // second call served from cache
    await bridge.listChatsRaw({ full: true });
    expect(fake.chatListGets() - before).toBeGreaterThan(1);      // …but the walk was NOT served by the cached page
  });

  it('ONE walk serves both readers: listChats reads THROUGH listChatsRaw', async () => {
    // Not an optimization for its own sake — the mouth's receiving half asks for the raw list and
    // then posts, and posting resolves the chat id through listChats. Two independent walks per
    // relayed line would be the cost this whole design is trying not to pay.
    for (const n of ['a', 'b', 'c', 'd', 'e']) fake.chats.set(CHAT(n), { title: n.toUpperCase(), type: 'group', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const before = fake.chatListGets();
    await bridge.listChatsRaw({ full: true });
    const afterRaw = fake.chatListGets();
    expect(await bridge.listChats({ full: true })).toHaveLength(5);
    expect(fake.chatListGets()).toBe(afterRaw);                   // the normalized list cost nothing extra
    expect(afterRaw).toBeGreaterThan(before);
  });
});

// ── THE CROSS-ACCOUNT MESSAGE KEY (operator 2026-09-07) ────────────────────────────────────────
// The chat key above answers "which of MY chats is that one real chat?". This is the same question
// about a MESSAGE, and it exists because one WhatsApp message is TWO Matrix events — measured live
// 2026-09-07, id 2901 on one account and 1118 on the other, identical body, identical timestamp.
// The mouth link's reaction verb names a message by these two fields and by nothing else, so what
// is locked here is that the BRIDGE mints them (like the echo plan's audioHash, in the same file,
// with the same degrade-never-throw posture) and that they are NOT the local id.
describe('beeper bridge — the cross-account message key (the mouth link names a message by content)', () => {
  // ONE bridge for all three inbounds: starting one costs a real WS subscription against the
  // in-process fake, and this file's budget is the reason it flakes when a case starts its own.
  it('mints the content hash and the payload timestamp on every inbound, beside the LOCAL id', async () => {
    const { incoming } = await startBridge();
    const ts = Date.parse('2026-09-07T11:07:17.000Z');
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ id: '2901', text: 'and also X', timestamp: ts, isSender: false }),
      liveMsg({ id: 'html-1', text: '<p>hola <strong>mundo</strong></p>', isSender: false }),
    ] });
    await waitFor(() => incoming.some((i) => i.from.msgKey === 'html-1'));
    const of = (id) => incoming.find((i) => i.from.msgKey === id).from;

    const steered = of('2901');
    expect(steered.msgKey).toBe('2901');                               // the LOCAL id, unchanged
    expect(steered.msgHash).toBe(crossAccountMsgKey({ text: 'and also X' }));
    expect(steered.msgHash).not.toBe(steered.msgKey);                  // …and emphatically not the id
    expect(steered.msgTs).toBe(ts);                                    // the PAYLOAD's own clock, not this node's

    // Whatever markup each account's Desktop wraps it in, the MARKDOWN body is what is hashed —
    // which is what makes two accounts' views of one message key alike.
    expect(of('html-1').msgHash).toBe(crossAccountMsgKey({ text: 'hola **mundo**' }));
  });

  it('a VOICE NOTE is keyed by its PAYLOAD (its attachment), never by what was heard in it', async () => {
    // The dispatch `text` of a voice note is a TRANSCRIPT, and two whisper engines can differ —
    // the same reason the 👂 echo plan keys on the audio bytes and not on the words. The key is
    // minted from the payload: a voice note has no body, so it keys on its type and its
    // attachment's size and mimeType (2026-09-16) — and an attachment that carries no size is no
    // evidence, so that note still cannot be named across accounts.
    const { incoming } = await startBridge();
    const sized = { ...fakeAttachment({ name: 'v.ogg', mimeType: 'audio/ogg', isVoiceNote: true }), fileSize: 22740 };
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ id: 'note-key', type: 'VOICE', text: '', senderName: 'Bea', isSender: false, attachments: [sized] }),
      liveMsg({ id: 'note-nosize', type: 'VOICE', text: '', senderName: 'Bea', isSender: false, attachments: [fakeAttachment({ name: 'w.ogg', mimeType: 'audio/ogg', isVoiceNote: true })] }),
    ] });
    await waitFor(() => ['note-key', 'note-nosize'].every((id) => incoming.some((i) => i.from.msgKey === id)));
    const { from, text } = incoming.find((i) => i.from.msgKey === 'note-key');
    expect(text).toContain('fake transcript');        // it WAS heard…
    expect(from.msgHash).toMatch(/^[0-9a-f]{64}$/);   // …and is named by its attachment…
    expect(from.msgHash).toBe(crossAccountMsgKey({ id: 'another-account-id', type: 'VOICE', text: null, attachments: [{ mimeType: 'audio/ogg', fileSize: 22740, id: 'mxc://other' }] }));
    expect(from.msgHash).not.toBe(crossAccountMsgKey({ text: 'fake transcript' }));   // …never by the transcript
    expect(incoming.find((i) => i.from.msgKey === 'note-nosize').from.msgHash).toBeNull();
  });

  it('listMessagesRaw hands back the chat\'s own recent payloads, and [] when the GET fails', async () => {
    fake.messages.set(CHAT('msgs'), [
      { id: '1118', text: 'and also X', timestamp: '2026-09-07T11:07:17.000Z' },
      { id: '1117', text: 'something else', timestamp: '2026-09-07T11:05:00.000Z' },
    ]);
    const { bridge } = await startBridge();
    const items = await bridge.listMessagesRaw(CHAT('msgs'));
    expect(items.map((m) => m.id)).toEqual(['1118', '1117']);
    // …and the receiving half can key them: this is the whole point of handing them over raw.
    expect(crossAccountMsgKey(items[0])).toBe(crossAccountMsgKey({ text: 'and also X' }));

    fake.messages.set(CHAT('boom'), () => { throw new Error('beeper down'); });
    expect(await bridge.listMessagesRaw(CHAT('boom'))).toEqual([]);
  });
});

// ── THE INSTALL MOVED (operator 2026-09-07) ──────────────────────────────────────────────────
// Beeper Desktop binds the FIRST FREE PORT from 23373, so a Desktop that restarts can come back
// on a DIFFERENT one — and the moment it restarts is the moment this bridge's socket drops. A
// bridge that redials the address it was born with is deaf from then on, which is exactly the
// ~90-minute outage of 2026-09-06. The spine hands in `rediscover` (src/spine/boot.mjs: probe the
// port range with this connection's token; only the install it was minted on answers 200), and
// the redial asks it BEFORE dialling. No new reconnect path — the same 'close' → backoff → dial
// loop, with the address looked up first.
describe('the install moved: the redial asks WHERE before it dials', () => {
  // Budget note: this waits out the bridge's REAL 3s reconnect backoff (RECONNECT_MIN_MS is not
  // on the injected clock), same as the ear-probe redial test above.
  it('REPRODUCE-FIRST: the Desktop comes back on another port and the bridge follows it — WS and REST both', { timeout: 20_000 }, async () => {
    const moved = await startFakeBeeper();
    try {
      let asked = 0;
      const { bridge } = await startBridge({
        rediscover: async () => {
          asked += 1;
          return { baseUrl: `http://127.0.0.1:${moved.port}`, wsUrl: `ws://127.0.0.1:${moved.port}/v1/ws` };
        },
      });
      const subsBefore = moved.subscribed();
      fake.dropSockets();           // the Desktop this bridge was born on goes away

      await waitFor(() => moved.subscribed() > subsBefore, 15_000);   // a FRESH session, on the new port
      expect(asked).toBeGreaterThan(0);

      // …and the REST half followed too. Both halves read the same two variables, so a send
      // landing here is the proof that baseUrl moved and not merely wsUrl.
      await sendSettled(bridge, 'still reachable', { chatId: CHAT('chat-1') });
      expect(moved.posts.map((p) => p.text)).toContain('still reachable');
    } finally { await moved.close(); }
  });

  // THE LOCK on every bridge that has no discovery behind it (a connection pinning base_url, and
  // every directly-constructed bridge in this file): the redial is the old redial.
  it('with NO rediscover the redial dials the SAME address, exactly as before', { timeout: 20_000 }, async () => {
    const { bridge } = await startBridge();
    const subsBefore = fake.subscribed();
    fake.dropSockets();
    await waitFor(() => fake.subscribed() > subsBefore, 15_000);
    await sendSettled(bridge, 'same place', { chatId: CHAT('chat-1') });
    expect(fake.posts.map((p) => p.text)).toContain('same place');
  });
});

// BEEPER RESTARTING FOR UPDATE (operator 2026-10-19, /update beeper): one state on the bridge, set
// while the update tool restarts Beeper. Calls wait instead of failing, the socket is not redialled,
// and clearing it redials at once with the backoff reset.
describe('Beeper restarting for update: the bridge waits, then redials at once', () => {
  it('a send made while it is set waits and then lands — nothing fails, nothing is reported lost', async () => {
    const { bridge } = await startBridge();
    await bridge.setBeeperRestart(true);
    let done = false;
    const sending = sendSettled(bridge, 'held for the restart', { chatId: CHAT('chat-1') }).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.posts).toHaveLength(0);
    expect(done).toBe(false);
    await bridge.setBeeperRestart(false);
    await sending;
    expect(fake.posts.map((p) => p.text)).toEqual(['held for the restart']);
    expect(bridge.sendFailure(CHAT('chat-1'))).toBe(null);
  });

  // Budget note: waits out the REAL 3s RECONNECT_MIN_MS to show no redial happened while set.
  it('a socket closed while it is set is not redialled; clearing it redials at once and asks WHERE first', { timeout: 20_000 }, async () => {
    let asked = 0;
    const { bridge } = await startBridge({ rediscover: async () => { asked += 1; return null; } });
    await bridge.setBeeperRestart(true);
    const subsBefore = fake.subscribed();
    fake.dropSockets();                                  // Beeper stops for the install
    await new Promise((r) => setTimeout(r, 3_500));
    expect(fake.subscribed()).toBe(subsBefore);
    expect(asked).toBe(0);
    const t0 = Date.now();
    await bridge.setBeeperRestart(false);                // Beeper is back
    await waitFor(() => fake.subscribed() > subsBefore, 2_500);
    expect(Date.now() - t0).toBeLessThan(2_500);         // not a backoff step later
    expect(asked).toBe(1);
  });
});

// 🎧 LISTENING MARK (operator 2026-09-15: "put a reaction on voice message when listening, then
// remove reaction when done" / "bridge can react to ack, not model. model can't delete").
//
// RE-HOMED 2026-09-16. THE LIVE FAULT, kg: `reaction 🎧 by An → #7780` — the mark came from the
// operator's own account, placed by EVERY connection that received the note, on a node whose chain
// sends every note to dolly's worker and decodes nothing itself. The rulings: every output of the
// spine comes through the mouth, reactions included; the 🎧 is placed by the node actually
// transcribing, and removed by it afterwards.
//
// So the bridge no longer reacts on the connection that received the note. It hands the transcriber
// a hook; the chain (src/transcription-pipeline.mjs) calls it when a decode starts ON THIS NODE and
// calls what it returned when that decode ends; the hook places and removes the mark through the one
// placement (src/spine/sender.mjs makeOutbound `react`), which asks the mouth. Real here: the bridge,
// the chain and its decode-once, makeOutbound, boot's makePeerMouth.react, the cross-account key.
// Faked: the engines, the ear's Beeper (the fake above) and the mouth's bridge.
describe('beeper bridge — 🎧 listening mark: placed where the decode runs, through the one placement', () => {
  // THE CONSTANT. NOT 👂, which is already the transcript ECHO: one says "I am listening", the other
  // IS the transcript.
  it('LISTENING_REACTION is 🎧 and is NOT the 👂 echo marker', () => {
    expect(LISTENING_REACTION).toBe('🎧');
    expect(LISTENING_REACTION).not.toBe(ECHO_MARKER);
  });

  const NOTE_TS = '2026-09-15T15:33:38.000Z';
  const MOUTH_ROOM = 'FakeRoomId0000000009';
  // The note's attachment as a Beeper API lists it (measured 2026-09-15): the mxc id is per account.
  const listedAtt = (id) => ({ type: 'audio', mimeType: 'audio/ogg; codecs=opus', fileName: 'Voice message.ogg', fileSize: 22740, isVoiceNote: true, id: `mxc://local.beeper.com/${id}` });
  const CLI = { type: 'whisper-cli', command: 'wc', model_path: 'm' };
  // kg's chain: dolly's worker, then its own cli. do's chain: ITS OWN worker, then its own cli.
  const KG = { fallback_order: ['worker', 'cli'], worker: { type: 'whisper-server-remote', endpoint: 'http://192.0.2.102:23390', token: 'k', cooldown_ms: 1000 }, cli: CLI };
  const DO = { fallback_order: ['worker', 'cli'], worker: { type: 'whisper-server-remote', endpoint: 'http://127.0.0.1:23390', token: 'k', cooldown_ms: 1000 }, cli: CLI };
  const DO_OWN = { at: 'transcription_service.do.worker', endpoint: 'http://127.0.0.1:23390' };
  const chain = ({ profile, own = null, remote = async () => 'fake transcript', cli = async () => 'fake transcript' }) => buildTranscriptionPipeline({
    profile, ownTranscriptor: own, transcribeViaEndpoint: remote, reachable: async () => true, cli, residentServing: () => null,
  });

  // The MOUTH: a connection on the other account, holding ITS OWN copy of the note (its own id 2404),
  // as it noted it arriving.
  function mouthBridge({ holdsNote = true } = {}) {
    const reactions = [], unreactions = [];
    return {
      reactions, unreactions,
      recentMessages() { return holdsNote ? [{ id: '2404', timestamp: NOTE_TS, type: 'VOICE', text: null, attachments: [listedAtt('mouth-acct_2404')] }] : []; },
      async react(chatId, msgId, emoji) { reactions.push({ chatId, msgId, emoji }); return true; },
      async unreact(chatId, msgId, emoji) { unreactions.push({ chatId, msgId, emoji }); return true; },
    };
  }

  // THE ONE PLACEMENT as boot hands it to the bridge for a node line (`being` null): makeOutbound over
  // the receiving connection's own surface, with boot's makePeerMouth when there is a mouth. Its route
  // is fixed here — the mouth is in this chat, in MOUTH_ROOM; how that room is found is locked in
  // tests/mouth-routing.test.mjs. `ref.bridge` is read at call time, as boot's late binding is.
  // No `mouth` here means the receiving connection IS the mouth (it holds the chat); `noMouth` is the
  // one-account node, which places no 🎧 at all (2026-10-18).
  function placementFor(ref, mouth = null, logs = [], { noMouth = false } = {}) {
    const ear = {
      react: (c, m, e) => ref.bridge.sendReaction(c, m, e),
      unreact: (c, m, e) => ref.bridge.removeReaction(c, m, e),
      listMessagesRaw: (c, o) => ref.bridge.listMessagesRaw(c, o),
    };
    const peerMouth = mouth
      ? { ...makePeerMouth({ peer: null, bridge: ear, localMouth: () => null }), route: async () => ({ connection: 'secondary', home: 'primary', bridge: mouth, chatId: MOUTH_ROOM }) }
      : noMouth ? null : { route: async () => null, mouthIsElsewhere: () => false };
    return (chatId) => makeOutbound({ bridge: ear, peerMouth, onLog: (m) => logs.push(m) })(null, chatId);
  }

  // One connection receiving the note, wired to `tx` and to the placement. The ear's own list serves
  // the note (the key the mouth is told is read off it). The chat's verdict has the 🎧 on unless a test says otherwise.
  const LISTEN = (listeningReaction) => async () => ({ enabled: true, postsBack: false, listeningReaction });
  async function ear({ tx, mouth = null, logs = [], extra = {}, noMouth = false } = {}) {
    const ref = {};
    const started = await startBridge({ transcribe: tx.transcribe, outboundFor: placementFor(ref, mouth, logs, { noMouth }), resolveTranscriptionService: LISTEN(true), ...extra });
    ref.bridge = started.bridge;
    return started;
  }
  const emitNote = (id, over = {}) => {
    fake.messages.set(CHAT('chat-1'), [{ id, timestamp: NOTE_TS, type: 'VOICE', text: null, attachments: [listedAtt(`anaprueba_${id}`)] }]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id, isSender: false, text: null, type: 'VOICE', attachments: [voiceAtt(`bytes of ${id}`)], ...over })] });
  };

  // OFF BY DEFAULT (operator 2026-10-18: "rodz reacts with a emoji, and this gets to the user that sent
  // the audio. this is not desirable"). The decode runs HERE and still nothing is placed or removed.
  for (const [why, resolver] of [["the bridge's own default verdict", undefined], ['listening_reaction: false', LISTEN(false)]]) {
    it(`${why}: no 🎧 placed or removed on either account, and the arrival says so`, async () => {
      const mouth = mouthBridge();
      const { incoming, arrivals } = await ear({ tx: chain({ profile: DO, own: DO_OWN }), mouth, extra: { resolveTranscriptionService: resolver } });
      emitNote('note-quiet');
      await waitFor(() => incoming.length === 1, 3000);
      await new Promise((r) => setTimeout(r, 50));
      expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
      expect([fake.reactions, fake.unreactions, mouth.reactions, mouth.unreactions]).toEqual([[], [], [], []]);
      expect(arrivals[0].from.voiceListening).toBe(false);
    });
  }

  // `operator`: only on a note the operator sent (the `authorized` signal: isSender or allowed_users).
  it("listening_reaction: operator — the 🎧 goes on the operator's note, not on another sender's in the same chat", async () => {
    const OP = 'op@beeper.local';
    const { incoming, arrivals } = await ear({ tx: chain({ profile: DO, own: DO_OWN }), extra: { resolveTranscriptionService: LISTEN('operator'), isAllowedUser: (id) => id === OP } });
    emitNote('note-bea', { senderID: 'bea@beeper.local', senderName: 'Bea' });
    await waitFor(() => incoming.length === 1, 3000);
    emitNote('note-op', { senderID: OP });
    await waitFor(() => incoming.length === 2, 3000);
    await waitFor(() => fake.unreactions.length === 1, 3000);
    expect(fake.reactions.map((r) => r.messageID)).toEqual(['note-op']);
    expect(fake.unreactions.map((r) => r.messageID)).toEqual(['note-op']);
    expect(arrivals.map((a) => [a.from.msgKey, a.from.voiceListening])).toEqual([['note-bea', false], ['note-op', true]]);
  });

  // THE REPRODUCTION, kg's shape: the note is decoded on ANOTHER node's worker. This node decodes
  // nothing, so it places nothing — on either account, mouth or no mouth.
  it('the chain decodes on another node\'s worker: this node places no 🎧 anywhere', async () => {
    const mouth = mouthBridge();
    const { incoming } = await ear({ tx: chain({ profile: KG }), mouth });
    emitNote('note-kg');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
    expect(fake.reactions).toEqual([]);
    expect(mouth.reactions).toEqual([]);
  });

  // do's shape, and kg's when dolly's worker is down: the decode runs HERE. The MOUTH places ONE 🎧 on
  // its own copy before the decode spends its first second, keeps it up while the decode runs, and
  // takes it off after — and the account that received the note never reacts.
  for (const [shape, profile, own, engine] of [
    ['this node\'s OWN worker rung', DO, DO_OWN, 'remote'],
    ['the other node\'s worker fails and this node\'s cli runs', KG, null, 'cli'],
  ]) {
    it(`${shape}: the MOUTH places one 🎧 on its own copy around the decode, and the ear places none`, async () => {
      const mouth = mouthBridge();
      let release, seenAtStart = null;
      const held = new Promise((r) => { release = r; });
      const decode = async () => { seenAtStart = { reacted: mouth.reactions.length, removed: mouth.unreactions.length }; await held; return 'fake transcript'; };
      const tx = chain({ profile, own, remote: engine === 'remote' ? decode : async () => { throw new Error('dolly is down'); }, cli: decode });
      const { incoming } = await ear({ tx, mouth });
      emitNote(`note-${engine}`);
      await waitFor(() => seenAtStart !== null, 3000);
      expect(seenAtStart).toEqual({ reacted: 1, removed: 0 });                   // up before the decode
      expect(mouth.reactions).toEqual([{ chatId: MOUTH_ROOM, msgId: '2404', emoji: LISTENING_REACTION }]);
      await new Promise((r) => setTimeout(r, 50));
      expect(mouth.unreactions).toEqual([]);                                     // …and up while it runs
      release();
      await waitFor(() => incoming.length === 1, 3000);
      await waitFor(() => mouth.unreactions.length === 1, 3000);                 // down once it ends
      expect(mouth.unreactions).toEqual([{ chatId: MOUTH_ROOM, msgId: '2404', emoji: LISTENING_REACTION }]);
      expect(mouth.reactions).toHaveLength(1);
      expect(fake.reactions).toEqual([]);                                        // the ear's account: nothing
      expect(fake.unreactions).toEqual([]);
    });
  }

  it('the decode THROWS: the mouth still takes its 🎧 back off, and the note lands as a failure', async () => {
    const mouth = mouthBridge();
    const tx = chain({ profile: { fallback_order: ['cli'], cli: CLI }, cli: async () => { throw new Error('whisper exploded'); } });
    const { incoming } = await ear({ tx, mouth });
    emitNote('note-throw');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toBe('(voice note not transcribed: no transcript)');   // the note's outcome line (the chain swallows the throw)
    await waitFor(() => mouth.unreactions.length === 1, 3000);
    expect(mouth.reactions).toHaveLength(1);
    expect(fake.reactions).toEqual([]);
  });

  // ONE NOTE, TWO CONNECTIONS: both deliver it, the decode runs once (decode-once), so ONE mark goes
  // up and ONE comes down — the mark is tied to the decode, not to each connection's handler.
  it('the same note delivered on two connections: ONE placement and ONE removal', async () => {
    const mouth = mouthBridge();
    let decodes = 0, release;
    const held = new Promise((r) => { release = r; });
    const tx = chain({ profile: DO, own: DO_OWN, remote: async () => { decodes += 1; await held; return 'fake transcript'; } });
    const first = await ear({ tx, mouth });
    const second = await ear({ tx, mouth, extra: { stateDir: mkdtempSync(join(stateDir, 'second-connection-')) } });
    emitNote('note-twice');
    await waitFor(() => decodes === 1, 3000);
    await new Promise((r) => setTimeout(r, 100));                                // both arrivals are in
    release();
    await waitFor(() => first.incoming.length === 1 && second.incoming.length === 1, 3000);
    await waitFor(() => mouth.unreactions.length === 1, 3000);
    await new Promise((r) => setTimeout(r, 50));
    expect(decodes).toBe(1);
    expect(mouth.reactions).toHaveLength(1);
    expect(mouth.unreactions).toHaveLength(1);
    expect(fake.reactions).toEqual([]);
  });

  // THE FLOOR: the mouth cannot find its own copy. No 🎧 anywhere — never from the ear instead — the
  // log says why, and the transcript is not touched.
  it('the mouth cannot find its copy: no 🎧 on either account, the reason is logged, the transcript lands', async () => {
    const mouth = mouthBridge({ holdsNote: false });
    const logs = [];
    const { incoming } = await ear({ tx: chain({ profile: DO, own: DO_OWN }), mouth, logs });
    emitNote('note-lost');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
    expect(mouth.reactions).toEqual([]);
    expect(fake.reactions).toEqual([]);
    expect(logs.join('\n')).toMatch(/could not place the 🎧 \(no-match/);
  });

  // The receiving connection IS the mouth: it places and removes the mark on its own id.
  it('the receiving connection is the mouth: it places and removes the 🎧 on its own id', async () => {
    const { incoming, arrivals } = await ear({ tx: chain({ profile: DO, own: DO_OWN }) });
    emitNote('note-solo');
    await waitFor(() => incoming.length === 1, 3000);
    await waitFor(() => fake.unreactions.length === 1, 3000);
    expect(fake.reactions).toHaveLength(1);
    expect(fake.reactions[0]).toMatchObject({ chatID: CHAT('chat-1'), messageID: 'note-solo', reactionKey: LISTENING_REACTION });
    expect(fake.unreactions[0]).toMatchObject({ chatID: CHAT('chat-1'), messageID: 'note-solo', reactionKey: LISTENING_REACTION });
    expect(arrivals[0].from.voiceListening).toBe(true);   // what a restart's removal goes by
  });

  // The one-account node (2026-10-18): the only account is the operator's — no 🎧, the note still lands.
  it('NO mouth on this node: no 🎧 placed or removed, the transcript lands', async () => {
    const logs = [];
    const { incoming } = await ear({ tx: chain({ profile: DO, own: DO_OWN }), noMouth: true, logs });
    emitNote('note-solo');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
    expect([fake.reactions, fake.unreactions]).toEqual([[], []]);
    expect(logs.join('\n')).toMatch(/no mouth account on this node — no 🎧 placed/);
  });

  // A failure AFTER the decode (the echo's debounce arm throws) leaves no mark behind: the mark came
  // down when the decode ended. Since 2026-10-16 the note's arrival is already on the record, so the
  // failure closes it with an outcome line instead of abandoning the dispatch.
  it('a failure after the decode leaves no mark behind', async () => {
    const logs = [];
    const { incoming } = await ear({
      tx: chain({ profile: DO, own: DO_OWN }),
      extra: {
        echoPlan: () => ({ rank: 1, winner: true }),
        resolveTranscriptionService: async () => ({ enabled: true, postsBack: true, postsBackDelayMs: 5_000, listeningReaction: true }),
        scheduler: { set() { throw new Error('scheduler exploded'); }, clear() {} },
        onLog: (m) => logs.push(m),
      },
    });
    emitNote('note-after');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toBe('(voice note not transcribed: scheduler exploded)');
    expect(logs.some((m) => /dispatch error/.test(m))).toBe(false);
    await waitFor(() => fake.unreactions.length === 1, 3000);
    expect(fake.reactions).toHaveLength(1);
  });

  // BEST-EFFORT, NEVER FATAL: a refused add costs nothing and leaves nothing to take back off…
  it('a react that 4xxs does not cost the transcript', async () => {
    fake.reactOpts.postStatus = 403;
    const { incoming } = await ear({ tx: chain({ profile: DO, own: DO_OWN }) });
    emitNote('note-403');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
    expect(fake.reactions).toHaveLength(1);     // attempted …
    expect(fake.unreactions).toHaveLength(0);   // … refused, so there is nothing to take back off
  });

  // …and a refused removal is swallowed, not thrown.
  it('a remove that 5xxs is swallowed and the transcript still lands', async () => {
    fake.reactOpts.deleteStatus = 500;
    const { incoming } = await ear({ tx: chain({ profile: DO, own: DO_OWN }) });
    emitNote('note-500');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) fake\ transcript$/);
    await waitFor(() => fake.unreactions.length === 1, 3000);   // attempted, refused, swallowed
    expect(fake.reactions).toHaveLength(1);
  });

  // NO DECODE, NO MARK: the room's transcription service is off, so nothing is decoded here.
  it('does NOT react when the transcription service is disabled for the chat', async () => {
    const { incoming } = await ear({ tx: chain({ profile: DO, own: DO_OWN }), extra: { resolveTranscriptionService: async () => ({ enabled: false, postsBack: false }) } });
    emitNote('note-off');
    await waitFor(() => incoming.length === 1, 3000);
    expect(incoming[0].text).toBe('[voice note]');
    expect(fake.reactions).toHaveLength(0);
    expect(fake.unreactions).toHaveLength(0);
  });
});

// ═══ REPLYING `e` READS A MESSAGE BACK — THROUGH THE WHOLE NODE (operator 2026-09-17) ═══════════
//
// "Replying `e` to a voice note should return its transcription … something regressed and was not
// caught on a test." Every reply-gate case above hands the bridge a HAND-WRITTEN transcript.md and
// one connection. These drive the real node instead: boot() with REAL beeper bridges on two fake
// Desktops — the EAR (An's account, `primary`) and the MOUTH (Rodz's, `secondary`) — the spine's own
// transcript writer and boot's own readTranscript over one in-memory fs, and REAL signed transcriptor
// and synthesizer endpoints on ephemeral ports with only whisper and piper faked. kg's chains are
// single remote rungs, as live. Nothing hand-writes the record: the message arrives, the node
// decodes and records it, and the operator's `e` is answered from that record.
//
// Two chats, the two shapes the operator named: a 1:1 on the ear the mouth is not in (Fiona), and
// a group both accounts are in, which is two rooms with two ids and so two arrivals of every message.
// contract 8.4
describe('the whole node — replying `e` reads the message back (ear, mouth, record, workers)', () => {
  // boot() sets the module-global room node (room-core setRoomNode); put it back so the describes after this one are not named for kg.
  afterAll(async () => { (await import('../src/room-core.mjs')).setRoomNode(null); });
  const KEY = 'dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMDA';
  const AN = '+15550000001', RODZ = '+15550000002', FIONA = '+15550000003', DON = '+15550000004';
  const FIONA_CHAT = CHAT('fiona-an-only');
  const SHARED_ON_EAR = CHAT('shared-as-an-sees-it');
  const SHARED_ON_MOUTH = CHAT('shared-as-rodz-sees-it');
  // An account's OWN roster entry carries no phoneNumber, only its matrix id (measured; see
  // crossAccountChatKey's header). Members carry their number.
  const selfEntry = (id) => ({ id, isSelf: true });
  const memberEntry = (id, phoneNumber) => ({ id, phoneNumber, fullName: id });

  function memIo() {
    const files = new Map();
    const dirs = new Set();
    const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    return {
      files,
      appendFile: async (p, data) => files.set(p, `${files.get(p) ?? ''}${data}`),
      writeFile: async (p, data) => files.set(p, String(data)),
      readFile: async (p) => { if (!files.has(p)) throw missing(p); return files.get(p); },
      mkdir: async (p) => { dirs.add(p); },
      existsSync: (p) => files.has(p) || dirs.has(p),
      readdir: async (p) => [...files.keys()].filter((f) => dirname(f) === p).map((f) => f.slice(p.length + 1)),
      rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
    };
  }
  const fakeSession = (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn(m, onUpdate) { onUpdate?.(`↩ ${m}`); return { text: `↩ ${m}`, sessionId: this.sessionId }; }, close() {} });

  async function bootKg() {
    const mouth = await startFakeBeeper();
    fake.accounts.push({ accountID: 'whatsapp', user: { isSelf: true, fullName: 'An', phoneNumber: AN, id: '@an:beeper.com' } });
    mouth.accounts.push({ accountID: 'whatsapp', user: { isSelf: true, fullName: 'Rodz', phoneNumber: RODZ, id: '@rodz:beeper.com' } });
    fake.chats.set(FIONA_CHAT, { title: 'Fiona "Elena" Ejemplar', type: 'single', isMuted: false, accountID: 'whatsapp',
      participants: { items: [selfEntry('@an:beeper.com'), memberEntry('fiona-as-an-sees-her', FIONA)] } });
    fake.chats.set(SHARED_ON_EAR, { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [selfEntry('@an:beeper.com'), memberEntry('rodz-as-an-sees-him', RODZ), memberEntry('fiona-as-an-sees-her', FIONA)] } });
    mouth.chats.set(SHARED_ON_MOUTH, { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp',
      participants: { items: [memberEntry('fiona-as-rodz-sees-her', FIONA), selfEntry('@rodz:beeper.com'), memberEntry('an-as-rodz-sees-him', AN)] } });

    // dolly's two workers, real endpoints: only the engines behind them are fakes.
    const heard = [], spoken = [];
    const transcriptor = await startTranscriptorServer({ port: await freeSafeHttpPort(), keyB64: KEY, transcribe: async (p) => { heard.push(p); return 'hola desde la nota'; } });
    const voicesDir = mkdtempSync(join(stateDir, 'voices-'));
    writeFileSync(join(voicesDir, 'ona.onnx'), 'model');
    const synthesizer = await startSynthesizerServer({ port: await freeSafeHttpPort(), keyB64: KEY, pythonPath: 'python.exe', voicesDir, synthesize: async (text) => { spoken.push(text); return Buffer.from('OGG-AUDIO'); } });

    const config = {
      node_name: 'kg',
      user_name: 'An',
      whatsapp: { allowed_users: [AN] },
      beeper: {
        primary: { account: 'an@example.com', token: 'TOK-ear', base_url: `http://127.0.0.1:${fake.port}` },
        secondary: { account: 'rodz@example.com', token: 'TOK-mouth', base_url: `http://127.0.0.1:${mouth.port}` },
      },
      agents: { egpt: { configuration: 'egpt', default: true, name: 'E', handles: ['ekg', 'egptkg'], fallback_handle: { handle: ['e', 'egpt'], unless_present: DON } } },
      transcription_service: { use_config: 'reve', reve: { fallback_order: ['worker'], worker: { type: 'whisper-server-remote', endpoint: `http://127.0.0.1:${transcriptor.port}`, token: KEY } } },
      voice_service: { use_config: 'reve', reve: { fallback_order: ['gpu'], gpu: { type: 'piper-server-remote', endpoint: `http://127.0.0.1:${synthesizer.port}`, token: KEY }, voice: 'ona' } },
    };
    const io = memIo();
    const lines = [];
    let convState = emptyState();
    const earBase = fake.subscribed(), mouthBase = mouth.subscribed();
    const app = await boot({
      readConfig: () => config, makeSession: fakeSession, probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => convState, writeState: async (s) => { convState = s; },
      io, ingest: false, tickMs: 0, log: { line: (s) => lines.push(s) },
    });
    await waitFor(() => fake.subscribed() > earBase && mouth.subscribed() > mouthBase);
    await waitFor(() => fake.accountsGets() > 0 && mouth.accountsGets() > 0);
    const transcriptWith = (needle) => [...io.files].find(([p, t]) => /transcript\.kg\.md$/.test(p) && t.includes(needle))?.[1] ?? null;
    const close = async () => { app.stop(); transcriptor.close(); synthesizer.close(); await mouth.close(); };
    return { mouth, lines, heard, spoken, transcriptWith, contacts: () => convState.contacts, close };
  }

  // boot's bridges keep their seen-ids in the profile's state/, which outlives a run: ids are unique per run.
  const RUN = Math.random().toString(36).slice(2, 8);
  const I = (id) => `${id}-${RUN}`;
  // …and a transcript line names a message by its display id (src/msg-id.mjs), found in the profile's map.
  const D = (id) => { try { return readFileSync(join(EGPT_HOME, 'state', 'msg-ids.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse().find((o) => o.p === I(id))?.d ?? I(id); } catch { return I(id); } };
  // One real message as each account's Desktop delivers it: its own id, the same timestamp.
  const voiceNote = (id, chatID, att, ts, over = {}) => ({ id, chatID, type: 'VOICE', text: null, attachments: [att], isSender: false, senderName: 'Fiona', senderID: 'fiona', timestamp: ts, ...over });
  const textFrom = (id, chatID, text, ts, over = {}) => ({ id, chatID, text, isSender: false, senderName: 'Fiona', senderID: 'fiona', timestamp: ts, ...over });
  const replyE = (id, chatID, quoted, over = {}) => ({ id, chatID, text: 'e', isSender: true, senderName: 'An', senderID: '@an:beeper.com', linkedMessageID: quoted, timestamp: Date.now(), ...over });
  const upsert = (desk, ...entries) => desk.emit({ type: 'message.upserted', entries });
  const isReveal = (p) => (p.text ?? '').startsWith(ECHO_MARKER);
  const BOOTS_A_NODE = { timeout: 15_000 };   // a whole boot, two bridges and two workers per case

  it('Fiona shape — a 1:1 on the ear the mouth is not in: `e` on a VOICE NOTE returns its transcript as a reply to the note', BOOTS_A_NODE, async () => {
    const node = await bootKg();
    try {
      upsert(fake, voiceNote(I('fv-note-1'), FIONA_CHAT, voiceAtt('bytes of the fiona note'), Date.now()));
      await waitFor(() => node.transcriptWith(`[re #${D('fv-note-1')}] (voice transcription`));
      expect(node.transcriptWith(`#${D('fv-note-1')}:`)).toContain(`#${D('fv-note-1')}: (voice note`);   // its arrival, then its transcription (2026-10-16)
      upsert(fake, replyE(I('fv-reply-1'), FIONA_CHAT, I('fv-note-1')));
      await waitFor(() => fake.posts.some(isReveal));
      const reveal = fake.posts.filter(isReveal);
      expect(reveal).toHaveLength(1);
      expect(reveal[0].text).toBe(`${ECHO_MARKER} hola desde la nota`);
      expect(reveal[0].replyToMessageID).toBe(I('fv-note-1'));
      expect(node.mouth.posts).toEqual([]);
      expect(node.heard).toHaveLength(1);   // decoded once, on arrival — the reply reuses the record
    } finally { await node.close(); }
  });

  it('Fiona shape — `e` on a WRITTEN message: the 🔊 reading goes out as audio replying to it, and the ack is edited to 🔊', BOOTS_A_NODE, async () => {
    const node = await bootKg();
    try {
      upsert(fake, textFrom(I('fv-text-1'), FIONA_CHAT, 'nos vemos a las cinco', Date.now()));
      await waitFor(() => node.transcriptWith(`#${D('fv-text-1')}:`));
      upsert(fake, replyE(I('fv-reply-2'), FIONA_CHAT, I('fv-text-1')));
      await waitFor(() => fake.posts.some((p) => p.attachment));
      expect(node.spoken).toEqual(['nos vemos a las cinco']);
      expect(fake.posts.find((p) => p.attachment).replyToMessageID).toBe(I('fv-text-1'));
      const ack = fake.posts.find((p) => p.text === '🔊 reading…');
      await waitFor(() => fake.edits.some((e) => e.messageID === ack.confirmedID && e.text === '🔊'));
      expect(fake.edits.some((e) => e.messageID === I('fv-reply-2'))).toBe(false);
      expect(fake.deletes).toEqual([]);
      expect(node.mouth.posts).toEqual([]);
    } finally { await node.close(); }
  });

  it('a group BOTH accounts are in — the note and the `e` arrive on both: ONE transcript, from the ear, replying to the ear\'s copy of the note', BOOTS_A_NODE, async () => {
    const node = await bootKg();
    try {
      const ts = Date.now();
      const att = voiceAtt('bytes of the shared note');
      upsert(fake, voiceNote(I('sh-note-ear'), SHARED_ON_EAR, att, ts));
      upsert(node.mouth, voiceNote(I('sh-note-mouth'), SHARED_ON_MOUTH, att, ts, { senderID: 'fiona-as-rodz-sees-her' }));
      await waitFor(() => node.transcriptWith(`[re #${D('sh-note-ear')}] (voice transcription`));
      await waitFor(() => node.lines.some((l) => /voice transcribed \[shared-as-rodz-sees-it\]/.test(l)));
      // The operator's `e`, as each account sees it: his own send on the ear, a member's message on the
      // mouth — under an id on allowed_users, so the mouth's own bridge runs the reply gate too.
      upsert(fake, replyE(I('sh-reply-ear'), SHARED_ON_EAR, I('sh-note-ear')));
      upsert(node.mouth, replyE(I('sh-reply-mouth'), SHARED_ON_MOUTH, I('sh-note-mouth'), { isSender: false, senderID: AN }));
      await waitFor(() => fake.posts.some(isReveal));
      await waitFor(() => node.lines.some((l) => l.includes(`no voice-transcript entry for ↩${I('sh-note-mouth')} `)));
      const reveal = fake.posts.filter(isReveal);
      expect(reveal).toHaveLength(1);
      expect(reveal[0].text).toBe(`${ECHO_MARKER} hola desde la nota`);
      expect(reveal[0].replyToMessageID).toBe(I('sh-note-ear'));
      expect(node.mouth.posts).toEqual([]);   // the mouth's copy has no record under ITS id, and says nothing
      expect(node.heard).toHaveLength(1);     // one decode for both arrivals
    } finally { await node.close(); }
  });

  it('a group BOTH accounts are in, never seen before, the MOUTH\'s copy of the note first: the mouth registers nothing, the ear\'s chat keeps its own transcript', BOOTS_A_NODE, async () => {
    const node = await bootKg();
    try {
      const ts = Date.now();
      const att = voiceAtt('bytes of the shared note, mouth first');
      upsert(node.mouth, voiceNote(I('mf-note-mouth'), SHARED_ON_MOUTH, att, ts, { senderID: 'fiona-as-rodz-sees-her' }));
      await waitFor(() => node.lines.some((l) => /voice transcribed \[shared-as-rodz-sees-it\]/.test(l)));
      expect(node.contacts()).toEqual({});
      upsert(fake, voiceNote(I('mf-note-ear'), SHARED_ON_EAR, att, ts));
      await waitFor(() => node.lines.some((l) => /voice transcribed \[shared-as-an-sees-it\]/.test(l)));
      await waitFor(() => node.transcriptWith(`[re #${D('mf-note-ear')}] (voice transcription`));
      expect(Object.keys(node.contacts().whatsapp)).toEqual(['shared-as-an-sees-it']);
      expect(node.contacts().whatsapp['shared-as-an-sees-it'].slug).toBe('Familia');
      expect(node.heard).toHaveLength(1);
    } finally { await node.close(); }
  });

  // The operator's `e` on a written message in a shared group. `mouthSeesOperatorAs` is the id the
  // MOUTH's Desktop delivers his message under: on allowed_users or not decides whether the mouth's
  // own bridge runs the reply gate at all (its `isSender || isAllowedUser` check).
  async function sharedTextReply(node, tag, mouthSeesOperatorAs) {
    const ts = Date.now();
    upsert(fake, textFrom(I(`${tag}-text-ear`), SHARED_ON_EAR, 'llego tarde', ts));
    upsert(node.mouth, textFrom(I(`${tag}-text-mouth`), SHARED_ON_MOUTH, 'llego tarde', ts, { senderID: 'fiona-as-rodz-sees-her' }));
    await waitFor(() => node.transcriptWith(`#${D(`${tag}-text-ear`)}:`));
    upsert(fake, replyE(I(`${tag}-reply-ear`), SHARED_ON_EAR, I(`${tag}-text-ear`)));
    upsert(node.mouth, replyE(I(`${tag}-reply-mouth`), SHARED_ON_MOUTH, I(`${tag}-text-mouth`), { isSender: false, senderID: mouthSeesOperatorAs }));
    await waitFor(() => node.lines.some((l) => l.includes(`#${D(`${tag}-reply-mouth`)}`) || l.includes(`↩${I(`${tag}-text-mouth`)}`)));
    await waitFor(() => fake.posts.some((p) => p.attachment));
    const ack = fake.posts.find((p) => p.text === '🔊 reading…');
    await waitFor(() => fake.edits.some((e) => e.messageID === ack.confirmedID && e.text === '🔊'));
    expect(fake.deletes).toEqual([]);
  }

  it('a group BOTH accounts are in — `e` on a WRITTEN message: the 🔊 reading goes out from the ear, replying to the ear\'s copy', BOOTS_A_NODE, async () => {
    const node = await bootKg();
    try {
      await sharedTextReply(node, 'txt', 'an-as-rodz-sees-him');
      expect(fake.posts.filter((p) => p.attachment)).toHaveLength(1);
      expect(fake.posts.find((p) => p.attachment).replyToMessageID).toBe(I('txt-text-ear'));
      expect(node.spoken).toEqual(['llego tarde']);
      expect(node.mouth.posts).toEqual([]);
    } finally { await node.close(); }
  });

  // ⚠️ A HAZARD, LOCKED AS ONE (found 2026-09-17 by the case above; not the reported failure). The
  // reply gate runs INSIDE each bridge (beeper.mjs dispatchMessage), below boot's per-chat ear
  // decision (earWhereTheEarIsAbsent), so in a chat both accounts are in the MOUTH's bridge runs it
  // too. For a voice note that is harmless: the record holds the note under the ear's id only, and
  // the mouth's _seenText holds no body for it. For a WRITTEN message the mouth's _seenText holds
  // the text under its own id, so when the mouth's view of the operator is on allowed_users the
  // same `e` is read aloud TWICE, once from each account. Flip this when the gate is made to run
  // only on the connection that is the ear for the chat.
  it('⚠️ HAZARD: a group BOTH accounts are in, the mouth sees the operator under an allow-listed id — the text is read aloud from BOTH accounts', BOOTS_A_NODE, async () => {
    const node = await bootKg();
    try {
      await sharedTextReply(node, 'hz', AN);
      await waitFor(() => node.mouth.posts.some((p) => p.attachment));
      expect(fake.posts.find((p) => p.attachment).replyToMessageID).toBe(I('hz-text-ear'));
      expect(node.mouth.posts.find((p) => p.attachment).replyToMessageID).toBe(I('hz-text-mouth'));
      expect(node.spoken).toEqual(['llego tarde', 'llego tarde']);
    } finally { await node.close(); }
  });
});

// ═══ A NODE THAT SLEPT IS NOT A NODE THAT JUST STARTED (node do, 2026-09-27) ════════════════════
//
// dolly (a laptop) lost AC power at 2026-09-25 22:40 and slept until 2026-09-27 10:00:24. do's spine
// was SUSPENDED, not restarted, so the backlog gate's cutoff — fixed at bridge construction — still
// read 09-20. On waking, Beeper delivered ~35 hours of missed messages within seconds: the 09-20 ones
// were backfilled as designed, and every one from the sleep window arrived as live traffic. Being D
// answered them one after another in "Dalia Muestra" ("me acaba de llegar de golpe una tanda de
// mensajes"), steered them into its live turn, and six posts in two minutes tripped the other node's
// loop guard. It had only ever worked by accident: until 2026-09-03 the daemon killed the spine on
// every resume, which reset bridge start ("SLEEP IS NOT A WEDGE" stopped that, correctly).
//
// The cutoff now also moves up to the moment the process RESUMED — less the 15-minute wake window,
// so wake duty still answers what was said during a nap (ROADMAP "L-1 PROVEN on DOLLY",
// 2026-07-07). The spine measures the resume on its own tick (src/spine/spine.mjs resumedAt) and
// the gate reads it on every arrival; after the wake the spine tells each chat whose backlog would
// have reached a being, once, and /recap reads the backlog out. The timelines below run AHEAD of
// the real clock: the bridge compares a message's OWN stamp with its cutoff and nothing else, and
// its start is the one instant here that cannot be injected.
describe('a node that SLEPT is not a node that just started — the backlog cutoff moves to the resume', () => {
  // THE WAKE WINDOW (operator 2026-09-27, citing ROADMAP L-1 2026-07-07): kg's egpt-wake-duty wakes
  // reve every ~5 min so that what was said during the nap is ANSWERED on the wake.
  it('REPRODUCE-FIRST (wake duty): stamped 10 min before the wake → answered; 20 min before → backlog', async () => {
    let resumed = null;
    const { incoming } = await startBridge({ resumedAt: () => resumed });
    resumed = Date.now() + 2 * 3600_000;   // the host woke from a two-hour sleep
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'hace diez minutos', timestamp: resumed - 10 * 60_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'hace veinte minutos', timestamp: resumed - 20 * 60_000 })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.find((i) => i.text === 'hace diez minutos').from.backlog).toBe(false);    // inside the window: live
    expect(incoming.find((i) => i.text === 'hace veinte minutos').from.backlog).toBe(true);   // before it: backfilled
  });

  it('a voice note inside the wake window is transcribed; one before it is backlog and is not', async () => {
    let resumed = null, calls = 0;
    const { incoming } = await startBridge({ resumedAt: () => resumed, transcribe: async () => { calls++; return 'fake transcript'; } });
    resumed = Date.now() + 2 * 3600_000;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'nap', text: null, type: 'VOICE', timestamp: resumed - 10 * 60_000, attachments: [voiceAtt()] })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'night', text: null, type: 'VOICE', timestamp: resumed - 20 * 60_000, attachments: [voiceAtt()] })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.find((i) => i.from.msgKey === 'nap')).toMatchObject({ text: expect.stringMatching(/^\(voice transcription, audio [0-9a-f]{8}\) fake transcript$/), from: { backlog: false } });
    const night = incoming.find((i) => i.from.msgKey === 'night');
    expect(night.from.backlog).toBe(true);
    expect(night.text).toMatch(/^\(voice note not transcribed: backlog\)\n\(\w+\) \[saved: media\//);
    expect(calls).toBe(1);
  });

  // contract 15.1
  it('REPRODUCE-FIRST (the bridge): stamped during the sleep and delivered after the resume → backlog; stamped after it → live', async () => {
    let resumed = null;
    const { incoming } = await startBridge({ resumedAt: () => resumed });
    const started = Date.now();
    resumed = started + 35 * 3600_000;   // the host saw its own tick stop for 35 hours
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'de anoche', timestamp: started + 10 * 3600_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'de hoy', timestamp: resumed + 1_000 })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.find((i) => i.text === 'de anoche').from.backlog).toBe(true);   // backfilled, never dispatched
    expect(incoming.find((i) => i.text === 'de hoy').from.backlog).toBe(false);     // live
  });

  // The wake notice asks whether a backlog message WOULD have reached a being had it been live, so a
  // backlog quote-reply to a being's post must still name that being — the lookup used to be skipped
  // for backlog ("never dispatched"), which would read such a chat as one that addressed nobody.
  it('a quote-reply to a being, delivered as backlog, still names that being', async () => {
    let resumed = null;
    const { incoming } = await startBridge({ nodeName: 'kg', resumedAt: () => resumed });
    resumed = Date.now() + 35 * 3600_000;
    fake.messages.set(CHAT('chat-1'), [{ id: '7143', text: `🐶 E: ya te contesto${encodeNodeSignature('kg', 'egpt')}` }]);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: '¿y entonces?', linkedMessageID: '7143', timestamp: resumed - 3 * 3600_000 })] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].from.backlog).toBe(true);
    expect(incoming[0].from.replyToBeing).toBe('egpt');
  });

  it('a host that reports NO resume leaves the cutoff at bridge start, exactly as before', async () => {
    const { incoming } = await startBridge({ resumedAt: () => null });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'stale', timestamp: Date.now() - 60_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'fresh' })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.find((i) => i.text === 'stale').from.backlog).toBe(true);
    expect(incoming.find((i) => i.text === 'fresh').from.backlog).toBe(false);
  });

  // THE WHOLE NODE: boot() with the REAL bridge on the fake Desktop and the spine's REAL tick, its
  // interval captured so the test fires it, and its clock injected so a suspend is one jump of the
  // wall clock with no tick in between — which is all a suspend is, seen from inside the process.
  function memIo() {
    const files = new Map();
    const dirs = new Set();
    const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    return {
      files,
      appendFile: async (p, data) => files.set(p, `${files.get(p) ?? ''}${data}`),
      writeFile: async (p, data) => files.set(p, String(data)),
      readFile: async (p) => { if (!files.has(p)) throw missing(p); return files.get(p); },
      mkdir: async (p) => { dirs.add(p); },
      existsSync: (p) => files.has(p) || dirs.has(p),
      readdir: async (p) => [...files.keys()].filter((f) => dirname(f) === p).map((f) => f.slice(p.length + 1)),
      rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
    };
  }
  const GROUP = CHAT('dalia-muestra');
  const CHATTER = CHAT('charla');
  const RUN = Math.random().toString(36).slice(2, 8);   // boot's bridge keeps seen-ids in the profile's state/, which outlives a run
  const ID = (s) => `${s}-${RUN}`;
  const said = (id, text, timestamp, chatID = GROUP) => ({ type: 'message.upserted', entries: [{ id, chatID, text, senderName: 'An', senderPushName: 'An', isSender: true, timestamp }] });
  const TICK = 30_000;
  const BOOTS_A_NODE = { timeout: 15_000 };

  async function bootDo({ knownChats = [] } = {}) {
    fake.chats.set(GROUP, { title: 'Dalia Muestra', type: 'group', isMuted: false, accountID: 'whatsapp' });
    fake.chats.set(CHATTER, { title: 'Charla', type: 'group', isMuted: false, accountID: 'whatsapp' });
    const turns = [];
    const makeSession = (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn(m, onUpdate) { turns.push(String(m)); onUpdate?.('↩'); return { text: '↩', sessionId: this.sessionId }; }, close() {} });
    const io = memIo();
    const lines = [];
    const intervals = [];
    let convState = knownChats.reduce((st, c) => ensureContact(st, 'whatsapp', shortChatId(c), { pushedName: 'Dalia' }).state, emptyState());
    let t = Date.now();   // the machine's WALL clock: a suspend jumps it, and nothing else does
    const base = fake.subscribed();
    const app = await boot({
      readConfig: () => ({
        node_name: 'do', user_name: 'An',
        beeper: { use: 'main', main: { account: 'an@example.com', token: 'TOK-do', base_url: `http://127.0.0.1:${fake.port}` } },
        agents: { egpt: { configuration: 'egpt', handles: ['e', 'egpt'] } },
        liveness: { every_ms: TICK },   // the liveness pulse would otherwise size the tick down to 15 s
      }),
      makeSession, probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => convState, writeState: async (s) => { convState = s; },
      io, ingest: false, log: { line: (s) => lines.push(s) },
      tickMs: TICK, now: () => t,
      setInterval: (fn, ms) => { intervals.push({ fn, ms }); return 0; }, clearInterval: () => {},
    });
    await waitFor(() => fake.subscribed() > base);
    expect(intervals.map((i) => i.ms)).toEqual([TICK]);   // the spine's own tick — the one being measured
    return {
      app, turns, lines,
      awake: (n) => { for (let i = 0; i < n; i++) { t += TICK; intervals[0].fn(); } },
      jump: (ms) => { t += ms; },
      now: () => t,
      recorded: (needle) => [...io.files.values()].some((v) => v.includes(needle)),
      count: (needle) => [...io.files.values()].reduce((n, v) => n + v.split(needle).length - 1, 0),
      resumes: () => lines.filter((l) => /resumed after/.test(l)),
    };
  }

  it('REPRODUCE-FIRST (the whole node): the night\'s traffic, delivered on waking before the overdue tick fires, is backfilled — and what is said after waking is answered', BOOTS_A_NODE, async () => {
    const node = await bootDo();
    try {
      node.awake(4);                                   // do, awake and ticking
      const wentToSleep = node.now();
      node.jump(35 * 3600_000 + 24_000);               // 22:40 → 10:00:24: the process SUSPENDED, not restarted
      const wokeAt = node.now();
      // Beeper hands the night over within seconds of waking — ahead of the tick, which is the race
      fake.emit(said(ID('slept'), '@e ¿me escuchas? de anoche', wentToSleep + 10 * 3600_000));
      await waitFor(() => node.recorded('de anoche'));
      fake.emit(said(ID('nap'), '@e hace diez minutos', wokeAt - 10 * 60_000));   // inside the wake window
      await waitFor(() => node.turns.some((m) => m.includes('hace diez minutos')));
      fake.emit(said(ID('woke'), '@e buenos días', wokeAt + 2_000));
      await waitFor(() => node.turns.some((m) => m.includes('buenos días')));
      expect(node.turns.some((m) => m.includes('de anoche'))).toBe(false);   // NOT answered on waking
      expect(node.recorded('de anoche')).toBe(true);                         // …but on the record: backfilled
      expect(node.resumes()).toHaveLength(1);
      expect(node.resumes()[0]).toContain(new Date(wokeAt).toISOString());
    } finally { node.app.stop(); }
  });

  // THE NOTICE AND /recap, THROUGH THE WHOLE NODE (operator 2026-09-27: "after a wake we can say 'N
  // messages in the backlog. type /recap to list them'"). Posted by the node on its own account — the
  // same placement the loop guard's pause notice takes — in the chat whose backlog addressed a being,
  // and nowhere its backlog was chatter. Budget: the notice waits out the chat's REAL ~5s settle.
  it('after the wake: the notice where the backlog would have woken a being, none where it was chatter — and /recap reads it out', { timeout: 25_000 }, async () => {
    const node = await bootDo();
    try {
      node.awake(4);
      const wentToSleep = node.now();
      node.jump(35 * 3600_000);
      const h = (n) => wentToSleep + n * 3600_000;
      fake.emit(said(ID('n1'), '@e ¿me escuchas?', h(1)));
      fake.emit(said(ID('n2'), 'bueno, mañana te cuento', h(2)));
      fake.emit(said(ID('c1'), 'buenas noches a todos', h(3), CHATTER));   // mention mode, nobody addressed
      const plain = (p) => stripNodeSignature(p.text ?? '');
      const notices = () => fake.posts.filter((p) => plain(p).endsWith('type /e recap to list them'));
      await waitFor(() => notices().length > 0, 15_000);
      await new Promise((r) => setTimeout(r, 1_500));        // the chatter chat settled at the same moment
      expect(notices().map((p) => ({ chatID: p.chatID, text: plain(p) }))).toEqual([{ chatID: GROUP, text: '2 messages in the backlog. type /e recap to list them' }]);
      expect(node.turns).toEqual([]);                        // told, not answered

      fake.emit(said(ID('recap'), '/e recap', node.now() + 1_000));
      await waitFor(() => fake.posts.some((p) => plain(p).startsWith('2 messages in the backlog:')));
      const listing = plain(fake.posts.find((p) => plain(p).startsWith('2 messages in the backlog:'))).split('\n');
      expect(listing).toContain(`An (${hhmm(h(1))}): @e ¿me escuchas?`);
      expect(listing).toContain(`An (${hhmm(h(2))}): bueno, mañana te cuento`);
      expect(listing.join('\n')).not.toContain('buenas noches');   // this chat's backlog, not the other's
    } finally { node.app.stop(); }
  });

  // THE LOCK on the other half of the ruling: a Wi-Fi drop on an AWAKE machine is not a sleep. The
  // spine keeps ticking through it, so nothing moves, and what people wrote while this node was deaf
  // is delivered on the redial and answered as today. Budget: the bridge's REAL 3s redial backoff.
  it('a network drop on an AWAKE machine moves nothing — a message written during the drop is still answered', { timeout: 20_000 }, async () => {
    const node = await bootDo();
    try {
      node.awake(4);
      const droppedAt = node.now();
      const subsBefore = fake.subscribed();
      fake.dropSockets();                               // the network goes; the machine does not
      node.awake(6);                                    // three minutes of ordinary ticks while deaf
      await waitFor(() => fake.subscribed() > subsBefore, 15_000);
      fake.emit(said(ID('drop'), '@e ¿se cortó?', droppedAt + 60_000));   // two minutes old on delivery
      await waitFor(() => node.turns.some((m) => m.includes('¿se cortó?')));
      expect(node.resumes()).toEqual([]);
    } finally { node.app.stop(); }
  });

  // A RESTART (operator 2026-10-21, see the describe below): the previous spine beat alive.txt a
  // minute ago; a message said in between, delivered when the new bridge connects, is answered
  // through the ordinary intake and recorded once, however often Beeper hands it over.
  it('REPRODUCE-FIRST (the whole node, a restart): a message said while the spine restarted is answered and recorded once', BOOTS_A_NODE, async () => {
    const beat = join(EGPT_HOME, 'state', 'alive.txt');
    mkdirSync(dirname(beat), { recursive: true });
    writeFileSync(beat, 'beat');
    const lastBeat = Date.now() - 60_000;
    utimesSync(beat, lastBeat / 1000, lastBeat / 1000);
    let node;
    try {
      node = await bootDo({ knownChats: [GROUP] });   // a chat the node is already in: a message from the restart gap is not a first sight
      const gap = said(ID('restart'), '@e ¿sigues ahí? durante el reinicio', lastBeat + 30_000);
      fake.emit(gap);
      await waitFor(() => node.turns.some((m) => m.includes('durante el reinicio')));
      fake.emit(gap);                                                    // Beeper hands it over again
      fake.emit(said(ID('after'), '@e listo', Date.now()));
      await waitFor(() => node.turns.some((m) => m.includes('listo')));
      expect(node.turns.filter((m) => m.includes('durante el reinicio'))).toHaveLength(1);
      expect(node.count('durante el reinicio')).toBe(1);
    } finally { node?.app.stop(); rmSync(beat, { force: true }); }
  });
});

// ═══ A RESTART IS NOT AN OUTAGE (operator 2026-10-21) ═════════════════════════════════════════════
//
// "messages sent shouldn't be lost by eGPT during a restart. beeper delivers on first connection."
// reve, 2026-10-19 18:37 (a deploy): last alive beat 18:36:50Z, /upgrade exit 18:37:42Z, bridge start
// 18:37:57Z — and Diego Pruéba's 18:37:45Z message, delivered on connect, was backfilled as backlog
// because the cutoff was bridge start. The previous spine's last alive beat (state/alive.txt mtime)
// is the last moment the node surely ingested; within the wake window it is the cutoff.
describe('a restart is not an outage — the backlog cutoff is the last alive beat', () => {
  const lastBeat = (msAgo) => {
    const at = Date.now() - msAgo;
    const p = join(stateDir, 'alive.txt');
    writeFileSync(p, 'beat');
    utimesSync(p, at / 1000, at / 1000);
    return at;
  };

  // contract 15.1
  it('REPRODUCE-FIRST: stamped after the last beat and delivered on connect → answered; stamped before it → backlog', async () => {
    const beat = lastBeat(60_000);
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'durante el reinicio', timestamp: beat + 30_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'antes del reinicio', timestamp: beat - 60_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'de la semana pasada', timestamp: beat - 7 * 86_400_000 })] });
    await waitFor(() => incoming.length === 3);
    expect(incoming.find((i) => i.text === 'durante el reinicio').from.backlog).toBe(false);
    expect(incoming.find((i) => i.text === 'antes del reinicio').from.backlog).toBe(true);
    expect(incoming.find((i) => i.text === 'de la semana pasada').from.backlog).toBe(true);
  });

  it('a long outage keeps bridge start: a last beat older than the wake window moves nothing', async () => {
    lastBeat(2 * 3600_000);
    const { incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'hace un minuto', timestamp: Date.now() - 60_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'ahora' })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.find((i) => i.text === 'hace un minuto').from.backlog).toBe(true);
    expect(incoming.find((i) => i.text === 'ahora').from.backlog).toBe(false);
  });

  it('dedup holds: what the previous spine handled is not answered again; a gap message handed over twice is answered once', async () => {
    const first = await startBridge();
    const handled = liveMsg({ text: 'ya atendido' });
    fake.emit({ type: 'message.upserted', entries: [handled] });
    await waitFor(() => first.incoming.length === 1);
    first.bridge.stop();

    lastBeat(30_000);
    const second = await startBridge();
    const gap = liveMsg({ text: 'durante el reinicio', timestamp: Date.now() - 20_000 });
    fake.emit({ type: 'message.upserted', entries: [handled] });
    fake.emit({ type: 'message.upserted', entries: [gap] });
    fake.emit({ type: 'message.upserted', entries: [gap] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'sentinel' })] });
    await waitFor(() => second.incoming.some((i) => i.text === 'sentinel'));
    expect(second.incoming.filter((i) => i.text === 'ya atendido')).toHaveLength(0);
    expect(second.incoming.filter((i) => i.text === 'durante el reinicio').map((i) => i.from.backlog)).toEqual([false]);
  });

  it('a wake after the restart still moves the cutoff up to the resume, less the wake window', async () => {
    lastBeat(60_000);
    let resumed = null;
    const { incoming } = await startBridge({ resumedAt: () => resumed });
    resumed = Date.now() + 2 * 3600_000;
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'durante el sueño', timestamp: resumed - 20 * 60_000 })] });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ text: 'en la siesta', timestamp: resumed - 10 * 60_000 })] });
    await waitFor(() => incoming.length === 2);
    expect(incoming.find((i) => i.text === 'durante el sueño').from.backlog).toBe(true);
    expect(incoming.find((i) => i.text === 'en la siesta').from.backlog).toBe(false);
  });
});

// createGroup — the ASYNC-CREATE catch. Beeper's group create-chat 404s {code:"NOT_FOUND",
// message:"Chat not found: <id>"} with the real new chat's id EVEN ON SUCCESS; a GET of that id
// 200s once the group has synced. createGroup must hand the caller the id across both shapes, poll
// the single-chat GET until it resolves, and still return null on a genuine failure. The `sleep`
// seam is a no-op here so the poll runs instantly.
describe('createGroup (Beeper async group-create)', () => {
  const OPTS = { accountID: 'whatsapp', participantIDs: ['@whatsapp_lid-123'], type: 'group', title: 'Fork of C' };

  it('2xx with a chatID → returns the create response verbatim (carries chatID)', async () => {
    const { bridge } = await startBridge();
    fake.createChatOpts.chatID = '!made:beeper.local';
    const r = await bridge.createGroup(OPTS);
    expect(r?.chatID).toBe('!made:beeper.local');
    // the call shape is forwarded unchanged
    expect(fake.createChats.at(-1)).toMatchObject({ accountID: 'whatsapp', participantIDs: ['@whatsapp_lid-123'], type: 'group', title: 'Fork of C' });
  });

  it('404 NOT_FOUND then the chat GET 200s → returns { chatID } (the group WAS created)', async () => {
    const { bridge } = await startBridge({ sleep: async () => {} });
    fake.createChatOpts.status = 404;
    fake.createChatOpts.body = JSON.stringify({ message: 'Chat not found: !async:beeper.local', code: 'NOT_FOUND' });
    let gets = 0;   // the group hasn't synced on the first GET; it has on the second
    fake.chats.set('!async:beeper.local', () => { gets += 1; if (gets < 2) throw new Error('not synced yet'); return { id: '!async:beeper.local', title: 'Fork of C', type: 'group', accountID: 'whatsapp' }; });
    const r = await bridge.createGroup(OPTS);
    expect(r?.chatID).toBe('!async:beeper.local');
    expect(gets).toBeGreaterThanOrEqual(2);   // it polled past the first miss
  });

  it('404 NOT_FOUND but the chat GET never resolves → null after the retries', async () => {
    const { bridge } = await startBridge({ sleep: async () => {} });
    fake.createChatOpts.status = 404;
    fake.createChatOpts.body = JSON.stringify({ message: 'Chat not found: !ghost:beeper.local', code: 'NOT_FOUND' });
    let gets = 0;
    fake.chats.set('!ghost:beeper.local', () => { gets += 1; throw new Error('never syncs'); });
    const r = await bridge.createGroup(OPTS);
    expect(r).toBeNull();
    expect(gets).toBe(5);   // CREATE_GROUP_POLL_ATTEMPTS
  });

  it('a 500 / other error → null (no async-create recovery)', async () => {
    const { bridge } = await startBridge({ sleep: async () => {} });
    fake.createChatOpts.status = 500;
    fake.createChatOpts.body = JSON.stringify({ errcode: 'M_INVALID_PARAM' });   // the +phone rejection
    const before = fake.chatGets.length;
    const r = await bridge.createGroup(OPTS);
    expect(r).toBeNull();
    expect(fake.chatGets.length).toBe(before);   // it never polled a chat GET
  });
});

// ── A CHAT ID IS ADDRESSED AS IS (operator 2026-10-19, live on reve: "do NOT look by title, we had
// already agreed to use stable chat-ids"). The automatic SI+ group was created, then its opener and
// E's reply were DROPPED: the send searched the chat list for the id, and Beeper does not list a new
// group until it has a message. An id we hold goes straight to the API; only a NAME is searched for.
describe('beeper bridge — a chat id is addressed as is, never through the chat list', () => {
  const NEW = 'FakeRoomId0000000012';   // the live id
  const ORIGIN = 'origin';
  // The live create: the POST 404s with the new id, the first GET 404s, the second 200s — and the
  // chat list never shows the group.
  const asyncCreate = (participants = [{ id: '@an:beeper.local', isSelf: true }, { id: '@whatsapp_lid-lola:beeper.local', phoneNumber: '+34600000000' }]) => {
    fake.createChatOpts.status = 404;
    fake.createChatOpts.body = JSON.stringify({ message: `Chat not found: ${CHAT(NEW)}`, code: 'NOT_FOUND' });
    let gets = 0;
    fake.chats.set(CHAT(NEW), () => { gets += 1; if (gets < 2) throw Object.assign(new Error('Chat not found'), { status: 404 }); return { id: CHAT(NEW), title: 'SI+Origen', type: 'group', accountID: 'whatsapp', participants: { items: participants } }; });
    fake.chatsOpts.unlisted.add(CHAT(NEW));
  };

  it('REPRODUCE: a send to an id the chat list does not hold goes out, with no list call', async () => {
    fake.chats.set(CHAT('room-a'), { title: 'A', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const before = fake.chatListGets();
    const r = await sendSettled(bridge, 'hola', { chatId: NEW });
    expect(r?.ok).toBe(true);
    expect(fake.posts.map((p) => p.chatID)).toEqual([CHAT(NEW)]);
    expect(fake.chatListGets() - before).toBe(0);
  });

  it('every path that takes a chat uses the id as is: stream, quoted reply, reaction, media, sendAndGetId, message list', async () => {
    const { bridge } = await startBridge();
    const before = fake.chatListGets();
    const h = bridge.startStreamMessage('⏳', { chatId: NEW });
    await h.finish('la respuesta');
    expect(h.delivered).toBe(true);
    await sendSettled(bridge, 'citando', { chatId: NEW, replyToMessageID: '7' });
    expect(await bridge.sendReaction(NEW, '7', '👍')).toBe(true);
    const pic = join(stateDir, 'pic.png');
    writeFileSync(pic, 'png-bytes');
    const media = await bridge.sendMedia(NEW, pic, { caption: 'foto' });
    await media?.confirmedId;
    expect(media?.ok).toBe(true);
    expect(await bridge.sendAndGetId('con id', { chatId: NEW })).toBeTruthy();
    expect((await bridge.listMessagesRaw(NEW)).length).toBeGreaterThan(0);
    expect(fake.posts.every((p) => p.chatID === CHAT(NEW))).toBe(true);
    expect(fake.posts.find((p) => p.text === 'citando')?.replyToMessageID).toBe('7');
    expect(fake.edits.at(-1)).toMatchObject({ chatID: CHAT(NEW), text: 'la respuesta' });
    expect(fake.reactions.at(-1)).toMatchObject({ chatID: CHAT(NEW), reactionKey: '👍' });
    expect(fake.chatListGets() - before).toBe(0);
  });

  it('REPRODUCE (the live SI+ drop): an automatic side group just created — the opener and E\'s reply and /reply land in it by id', async () => {
    asyncCreate();
    fake.chats.set(CHAT(ORIGIN), { title: 'Origen', type: 'group', isMuted: false, accountID: 'whatsapp', participants: { items: [{ id: '@an:beeper.local', isSelf: true }, { id: '@whatsapp_lid-lola:beeper.local', phoneNumber: '+34600000000' }] } });
    const { bridge } = await startBridge({ sleep: async () => {} });
    const port = await createBeeperBridgePort({}, { start: async () => bridge });
    let st = ensureContact(emptyState(), 'whatsapp', ORIGIN, { pushedName: 'Origen' }).state;
    st = patchContact(st, 'whatsapp', ORIGIN, { reply_in_side_group: true });
    const logs = [];
    const commands = createCommands({
      getConfig: () => ({ node_name: 'kg', node_role: 'primary', beeper: { primary: { phone: '+15550100001' } } }),
      send: async () => {}, loadState: async () => st, writeState: async (s) => { st = s; },
      forkBridge: {
        createGroup: (o, { origin = null } = {}) => port.createGroup(origin, o),
        postReply: (chatId, text, replyTo, { canary = null } = {}) => port.send(chatId, text, { replyTo, canary }),
        chatAccountId: async () => 'whatsapp',
        chatRaw: (id) => port.chatRaw(id),
        chatTitle: async () => null,
        awaitMouthMessage: async () => null,
      },
      onLog: (m) => logs.push(m),
    });
    const at = await commands.autoSideGroup({ chatId: ORIGIN, surface: 'whatsapp', chatName: 'Origen', senderId: '@whatsapp_lid-lola:beeper.local', senderName: 'Lola', msgId: '7', body: 'e eso es cierto?' });
    expect(at).toBe(NEW);
    expect(fake.posts.map((p) => p.chatID)).toEqual([CHAT(NEW)]);   // the opener
    expect(logs.some((m) => m.includes('opener posted by the primary'))).toBe(true);

    const out = createSender({ bridge: port }).open(at, { being: 'e' });
    await out.finish({ text: 'sí, es cierto' });
    expect(fake.edits.filter((e) => e.chatID === CHAT(NEW)).map((e) => e.text).join('\n')).toContain('sí, es cierto');

    const actions = createReplyActions({ bridge: port });
    const { ran } = await actions.execute(actions.parse('/reply #7 eso', { chatId: at }).run, [], { chatId: at, surface: 'whatsapp' }, { being: 'e' });
    expect(ran).toHaveLength(1);
    expect(fake.posts.at(-1)).toMatchObject({ chatID: CHAT(NEW), replyToMessageID: '7' });
    expect(fake.posts.every((p) => p.chatID === CHAT(NEW))).toBe(true);
  });

  it('the 404 the create poll sees before the group syncs is never read as "the group is gone"', async () => {
    asyncCreate();
    const { bridge } = await startBridge({ sleep: async () => {} });
    const r = await bridge.createGroup({ accountID: 'whatsapp', participantIDs: ['@whatsapp_lid-lola:beeper.local'], type: 'group', title: 'SI+Origen' });
    expect(shortChatId(r?.chatID)).toBe(NEW);
    expect(await bridge.chatRaw(NEW)).toBeTruthy();
    expect(await superChannelAlive(NEW, { chatRaw: bridge.chatRaw, config: {} })).not.toBe(false);
  });

  it('a NAME is still looked up in the chat list (regression lock)', async () => {
    fake.chats.set(CHAT('room-named'), { title: 'Grupo Con Nombre', type: 'group', isMuted: false, accountID: 'whatsapp' });
    const { bridge } = await startBridge();
    const before = fake.chatListGets();
    const r = await sendSettled(bridge, 'por nombre', { chatId: 'Grupo Con Nombre' });
    expect(r?.chatId).toBe('room-named');
    expect(fake.posts.at(-1).chatID).toBe(CHAT('room-named'));
    expect(fake.chatListGets() - before).toBeGreaterThan(0);
  });
});

// ── A VOICE NOTE IS TWO LINES (operator 2026-10-16: "transcript is addition only; so, 1. received
// audio note from X id N, the voice note is being transcribed... lines of chatter later,
// transcription of audio note N: bla bla"). Was: ONE line, delivered only when whisper finished and
// stamped with THAT time; while transcribing, the record held no trace of the note. ──
describe('beeper bridge — a voice note is two lines: its arrival now, its transcription when ready', () => {
  const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };
  const note = (over = {}) => liveMsg({ id: '31503', isSender: false, senderName: 'Diego Pruéba', senderPushName: 'Diego Pruéba', text: null, type: 'VOICE', attachments: [{ ...voiceAtt(), duration: 11 }], ...over });

  it('REPRODUCE: the arrival is delivered at once — its own id, its duration — before whisper returns; the transcription follows under the same id', async () => {
    const heard = deferred();
    const { incoming, arrivals } = await startBridge({ transcribe: () => heard.p });
    fake.emit({ type: 'message.upserted', entries: [note()] });
    await waitFor(() => arrivals.length === 1, 3000);
    expect(arrivals[0].text).toBe('(voice note, 11s — being transcribed…)');
    expect(arrivals[0].from).toMatchObject({ msgKey: '31503', voiceLine: 'arrival', isTranscriptFromVoice: false });
    expect(incoming).toHaveLength(0);                                   // whisper still running
    heard.resolve('Mira marico');
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toMatch(/^\(voice transcription, audio [0-9a-f]{8}\) Mira\ marico$/);
    expect(incoming[0].from).toMatchObject({ msgKey: '31503', voiceLine: 'outcome', isTranscriptFromVoice: true });
  });

  it('the arrival names the audio file the transcriber reads — what a restart resumes from (spine/background.mjs)', async () => {
    const heard = deferred();
    let read = null;
    const { incoming, arrivals } = await startBridge({ transcribe: (p) => { read = p; return heard.p; } });
    fake.emit({ type: 'message.upserted', entries: [note()] });
    await waitFor(() => arrivals.length === 1 && read != null, 3000);
    expect(arrivals[0].from.voicePath).toBe(read);
    heard.resolve('Mira marico');
    await waitFor(() => incoming.length === 1);
  });

  // contract 8.3
  it('…and the onMedia meta its outcome saves the audio with, caption aside — what a restart saves into media/', async () => {
    const { incoming, arrivals, media } = await startBridge({ transcribe: async () => 'Mira marico' });
    fake.emit({ type: 'message.upserted', entries: [note()] });
    await waitFor(() => incoming.length === 1, 3000);
    expect(media).toHaveLength(1);
    const { caption, ...saved } = media[0];
    expect(caption).toBe('Mira marico');
    expect(arrivals[0].from.voiceMedia).toEqual({ ...saved, caption: null });
  });

  for (const [why, transcribe, reason] of [
    ['throws', async () => { throw new Error('worker timed out'); }, 'worker timed out'],
    ['returns nothing', async () => null, 'no transcript'],
  ]) {
    it(`a transcriber that ${why} still closes the note with an outcome line — never a dangling "being transcribed"`, async () => {
      const { incoming, arrivals } = await startBridge({ transcribe });
      fake.emit({ type: 'message.upserted', entries: [note()] });
      await waitFor(() => incoming.length === 1, 3000);
      expect(arrivals).toHaveLength(1);
      expect(incoming[0].text).toBe(`(voice note not transcribed: ${reason})`);
      expect(incoming[0].from).toMatchObject({ msgKey: '31503', voiceLine: 'outcome' });
    });
  }

  // contract 9.2
  it('transcription OFF for the chat: nothing is pending — one `[voice note]` line, as before', async () => {
    const { incoming, arrivals } = await startBridge({ resolveTranscriptionService: async () => ({ enabled: false, postsBack: false }) });
    fake.emit({ type: 'message.upserted', entries: [note()] });
    await waitFor(() => incoming.length === 1);
    expect(incoming[0].text).toBe('[voice note]');
    expect(incoming[0].from.voiceLine).toBeUndefined();
    expect(arrivals).toHaveLength(0);
  });

  // The whole node: bridge → real identity → spine → real transcript service (in-memory fs).
  function recordingSpine() {
    const files = new Map();
    const io = {
      appendFile: async (p, d) => { files.set(p, (files.get(p) ?? '') + d); }, mkdir: async () => {}, existsSync: (p) => files.has(p),
      readFile: async (p) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); }, writeFile: async (p, d) => { files.set(p, d); }, readdir: async () => [],
    };
    let now = Date.UTC(2026, 9, 16, 16, 12);
    const brain = { lines: [], async turn(b, ev) { this.lines.push(ev.line); return { text: 'ok' }; } };
    const spine = createSpine({
      bridge: { onMessage() {}, send() {}, stop() {}, wasSentByUs: () => false },
      brain, identity: createIdentity({ now: () => now }), router: { resolve: () => 'e' },
      gating: { async decide() { return { mode: 'on', receives: true, mayReply: true }; }, surfaces: () => true },
      sender: { open() { return { activate() {}, update() {}, async finish() {}, fail() {} }; } },
      transcript: createTranscript({ contacts: { resolve: async () => 'diego' }, io }),
      heartbeats: { runDue() {} }, mesh: { isEnvelope: () => false, async handle() {} }, clock: { now: () => 1000 }, turnTimeoutMs: 0,
    });
    const pending = [];
    return {
      brain, at: (hh, mm) => { now = Date.UTC(2026, 9, 16, hh, mm); },
      feed: (body, from) => { pending.push(spine.handleInbound({ body, from })); },
      text: () => [...files.entries()].find(([p]) => /(^|[\\/])transcript(\.[a-z0-9-]+)?\.md$/.test(p))?.[1] ?? '',   // node-named when a node is set, plain when not
      settled: () => Promise.all(pending),
    };
  }
  const ARRIVAL = 'Diego Pruéba@[Diego Pruéba].wa (16:12) #31503: (voice note, 11s — being transcribed…)';
  const CHATTER = 'Bea@[Diego Pruéba].wa (16:13) #31504: jaja';
  const OUTCOME = 'Diego Pruéba@[Diego Pruéba].wa (16:15): [re #31503] (voice transcription, audio 7bcf3ed4) Mira marico';   // 7bcf3ed4: the fake note's audio bytes

  // contract 9.1
  it('end to end: the record gets the arrival at arrival time, then the chatter, then the transcription — appended, nothing rewritten, only the transcription prompts', async () => {
    fake.chats.set(CHAT('chat-1'), { title: 'Diego Pruéba', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const s = recordingSpine();
    const heard = deferred();
    await startBridge({ transcribe: () => heard.p, onIncoming: s.feed });
    fake.emit({ type: 'message.upserted', entries: [note()] });
    await waitFor(() => s.text().includes(ARRIVAL), 3000);
    const afterArrival = s.text();
    s.at(16, 13);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: '31504', isSender: false, senderName: 'Bea', senderPushName: 'Bea', text: 'jaja' })] });
    await waitFor(() => s.text().includes(CHATTER));
    const afterChatter = s.text();
    expect(afterChatter.startsWith(afterArrival)).toBe(true);
    s.at(16, 15);
    heard.resolve('Mira marico');
    await waitFor(() => s.text().includes(OUTCOME));
    await s.settled();
    const text = s.text();
    expect(text.startsWith(afterChatter)).toBe(true);                               // append-only: every earlier byte intact
    expect(text.indexOf(ARRIVAL)).toBeLessThan(text.indexOf(CHATTER));
    expect(text.indexOf(CHATTER)).toBeLessThan(text.indexOf(OUTCOME));
    expect(s.brain.lines).toEqual([CHATTER, OUTCOME]);                              // the arrival prompted nobody
  });

  // Only one node DECODES a note (decode-once; the peer's request is served the same text by the
  // shared worker), but each node hears the note on its own account and writes its own record.
  it('the node that does NOT decode writes the same two lines as the one that does', async () => {
    fake.chats.set(CHAT('chat-1'), { title: 'Diego Pruéba', type: 'single', isMuted: false, accountID: 'whatsapp' });
    const lines = {};
    const identity = createIdentity({ now: () => Date.UTC(2026, 9, 16, 16, 12) });
    const run = async (name, id, transcribe) => {
      const n = await startBridge({ transcribe });
      fake.emit({ type: 'message.upserted', entries: [note({ id })] });
      await waitFor(() => n.incoming.length === 1, 3000);
      lines[name] = [...n.arrivals, ...n.incoming].map((m) => identity.build({ body: m.text, from: m.from }).line.replace(`#${id}`, '#N').replace(/audio [0-9a-f]{8}/, 'audio HASH'));
      n.bridge.stop();
      fake.dropSockets();
    };
    const decoded = [];
    await run('kg', '1118', async (p, c, l, m, onDecodeHere) => { await onDecodeHere?.(); decoded.push('kg'); return 'Mira marico'; });
    await run('do', '2901', async () => 'Mira marico');   // served by the peer's decode — its hook is never called
    expect(decoded).toEqual(['kg']);
    expect(lines.kg).toEqual([
      'Diego Pruéba@[Diego Pruéba].wa (16:12) #N: (voice note, 11s — being transcribed…)',
      'Diego Pruéba@[Diego Pruéba].wa (16:12): [re #N] (voice transcription, audio HASH) Mira marico',
    ]);
    expect(lines.do).toEqual(lines.kg);
  });
});

// ── THE ACCOUNT'S OWN ARRIVALS (2026-10-18): a mouth names its copy of a message from what its WS
// already delivered (boot ownCopy), with no GET, and can wait for a copy still on its way. ──
describe('beeper bridge — recentMessages / awaitMessage', () => {
  it('every arrival is kept per chat, newest last, a re-upsert replacing its own entry; no GET', async () => {
    const { bridge, incoming } = await startBridge();
    const gets = fake.msgListGets();
    const a = liveMsg({ id: 'r-1', text: 'uno' });
    fake.emit({ type: 'message.upserted', entries: [a, liveMsg({ id: 'r-2', text: 'dos' })] });
    await waitFor(() => incoming.length === 2);
    fake.emit({ type: 'message.upserted', entries: [{ ...a, text: 'uno (edited)' }] });
    await waitFor(() => bridge.recentMessages(CHAT('chat-1')).some((m) => m.text === 'uno (edited)'));
    expect(bridge.recentMessages(CHAT('chat-1')).map((m) => m.id)).toEqual(['r-2', 'r-1']);
    expect(bridge.recentMessages(CHAT('other'))).toEqual([]);
    expect(fake.msgListGets()).toBe(gets);
  });

  it('with no chat: the arrivals of every chat (a side group\'s opener copy that came before anyone asked)', async () => {
    const { bridge, incoming } = await startBridge();
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'n-1', text: 'uno' }), { ...liveMsg({ id: 'n-2', text: 'dos' }), chatID: CHAT('room-r') }] });
    await waitFor(() => incoming.length === 2);
    expect(bridge.recentMessages(null).map((m) => [m.id, m.chatID])).toEqual([['n-1', 'chat-1'], ['n-2', 'room-r']]);
  });

  it('awaitMessage resolves on the next matching arrival, or null at the timeout', async () => {
    const { bridge } = await startBridge();
    const waiting = bridge.awaitMessage(CHAT('chat-1'), (m) => m.text === 'the one', 5000);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'w-1', text: 'not it' }), liveMsg({ id: 'w-2', text: 'the one' })] });
    expect((await waiting)?.id).toBe('w-2');
    expect(await bridge.awaitMessage(CHAT('chat-1'), () => true, 20)).toBe(null);
  });

  it('awaitMessage with no chat resolves on a matching arrival in ANY chat (a side group\'s opener copy names its room)', async () => {
    const { bridge } = await startBridge();
    const waiting = bridge.awaitMessage(null, (m) => m.text === 'the one', 5000);
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'a-1', text: 'not it' }), { ...liveMsg({ id: 'a-2', text: 'the one' }), chatID: CHAT('room-r') }] });
    expect(await waiting).toMatchObject({ id: 'a-2', chatID: 'room-r' });
  });
});

// limbs.beeper.<account>.networks, THROUGH THE WHOLE NODE: boot() with the REAL bridge on the fake
// Desktop. A Telegram chat on the account is never heard where the account names only whatsapp.
describe('the whole node — limbs.beeper.<account>.networks scopes what that account hears', () => {
  function memIo() {
    const files = new Map();
    const dirs = new Set();
    const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    return {
      files,
      appendFile: async (p, data) => files.set(p, `${files.get(p) ?? ''}${data}`),
      writeFile: async (p, data) => files.set(p, String(data)),
      readFile: async (p) => { if (!files.has(p)) throw missing(p); return files.get(p); },
      mkdir: async (p) => { dirs.add(p); },
      existsSync: (p) => files.has(p) || dirs.has(p),
      readdir: async (p) => [...files.keys()].filter((f) => dirname(f) === p).map((f) => f.slice(p.length + 1)),
      rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
    };
  }
  const fakeSession = (opts) => ({ sessionId: opts.sessionId ?? 'sess-1', async turn(m) { return { text: `↩ ${m}`, sessionId: this.sessionId }; }, close() {} });
  const TG = CHAT('tg-personal'), WA = CHAT('wa-familia');
  const RUN = Math.random().toString(36).slice(2, 8);   // boot's bridge keeps seen-ids in the profile's state/
  const said = (id, chatID, accountID, text) => ({ type: 'message.upserted', entries: [{ id: `${id}-${RUN}`, chatID, accountID, text, senderName: 'Bea', senderID: 'bea@beeper.local', isSender: false, timestamp: Date.now() }] });

  async function bootNu(primary) {
    fake.chats.set(TG, { title: 'Personal TG', type: 'single', isMuted: false, accountID: 'telegram' });
    fake.chats.set(WA, { title: 'Familia', type: 'group', isMuted: false, accountID: 'whatsapp' });
    const io = memIo();
    const base = fake.subscribed();
    const app = await boot({
      readConfig: () => ({
        node_name: 'nu', user_name: 'An',
        limbs: { beeper: { primary: { account: 'an@example.com', token: 'TOK-nu', base_url: `http://127.0.0.1:${fake.port}`, ...primary } } },
        agents: { egpt: { configuration: 'egpt', handles: ['e', 'egpt'] } },
      }),
      makeSession: fakeSession, probeEndpoint: async () => ({ ok: false, status: 0 }),
      loadState: async () => emptyState(), writeState: async () => {},
      io, ingest: false, tickMs: 0, log: { line: () => {} },
    });
    await waitFor(() => fake.subscribed() > base);
    const recorded = (needle) => [...io.files.values()].some((v) => v.includes(needle));
    return { app, recorded };
  }

  it('networks: [whatsapp] → the Telegram chat is dropped, the WhatsApp chat is recorded', { timeout: 15_000 }, async () => {
    const node = await bootNu({ networks: ['whatsapp'] });
    try {
      fake.emit(said('tg-1', TG, 'telegram', 'secreto de telegram'));
      fake.emit(said('wa-1', WA, 'whatsapp', 'hola desde whatsapp'));
      await waitFor(() => node.recorded('hola desde whatsapp'));
      await new Promise((r) => setTimeout(r, 200));
      expect(node.recorded('secreto de telegram')).toBe(false);
    } finally { node.app.stop(); }
  });

  it('networks absent → both are recorded (every network, as before)', { timeout: 15_000 }, async () => {
    const node = await bootNu({});
    try {
      fake.emit(said('tg-2', TG, 'telegram', 'telegram sin filtro'));
      fake.emit(said('wa-2', WA, 'whatsapp', 'whatsapp sin filtro'));
      await waitFor(() => node.recorded('whatsapp sin filtro') && node.recorded('telegram sin filtro'));
    } finally { node.app.stop(); }
  });
});

describe('display message ids on the bridge', () => {
  const T0 = Date.UTC(2026, 11, 14, 18, 18, 35);   // 14:18:35 America/Caracas
  const mkMap = () => createMsgIdMap({ file: join(stateDir, 'msg-ids.jsonl'), timeZone: 'America/Caracas' });

  it('envelope id from the message timestamp; ear and mouth copies agree; same-second suffix; reaction names the display id', async () => {
    const { incoming } = await startBridge({ msgIds: mkMap() });
    fake.emit({ type: 'message.upserted', entries: [
      liveMsg({ id: '97872', chatID: CHAT('ear'), timestamp: T0, text: 'uno' }),
      liveMsg({ id: '55', chatID: CHAT('mouth'), timestamp: T0, text: 'uno' }),
      liveMsg({ id: '97873', chatID: CHAT('ear'), timestamp: T0 + 400, text: 'dos' }),
    ] });
    await waitFor(() => incoming.length === 3);
    const by = (k) => incoming.find((i) => i.from.msgKey === k).from;
    expect(by('97872').displayId).toBe('1214-141835');
    expect(by('55').displayId).toBe('1214-141835');
    expect(by('97873').displayId).toBe('1214-141835b');
    expect(by('97872').msgKey).toBe('97872');   // the platform id stays what sends use
    const before = incoming.length;
    fake.emit({ type: 'message.upserted', entries: [
      { id: '97872', chatID: CHAT('ear'), type: 'TEXT', text: 'uno', senderName: 'An', timestamp: T0,
        reactions: [{ participantID: 'bea@beeper.local', emoji: true, reactionKey: '👍' }] },
    ] });
    await waitFor(() => incoming.length > before);
    expect(incoming[incoming.length - 1].text).toMatch(/^reacted 👍 to #1214-141835 /);
  });

  it('a restart keeps the id (and the suffix) of a message the bridge sees again', async () => {
    const first = await startBridge({ msgIds: mkMap() });
    fake.emit({ type: 'message.upserted', entries: [liveMsg({ id: 'a', chatID: CHAT('c'), timestamp: T0 }), liveMsg({ id: 'b', chatID: CHAT('c'), timestamp: T0 })] });
    await waitFor(() => first.incoming.length === 2);
    first.bridge.stop();
    const map = mkMap();
    expect(map.resolve(shortChatId(CHAT('c')), '1214-141835b')).toBe('b');
    expect(map.displayOf(shortChatId(CHAT('c')), 'a')).toBe('1214-141835');
  });
});
