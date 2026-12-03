// app.mjs — the app limb (limbs.app): egpt-android's door to this node, API v0.1. Plain HTTP on bind:port under
// /app/ (HTTPS in front at deploy). A paired device (app-devices.mjs, /pair) is the operator: its lines enter
// authorized. One conversation per being, chat id app:<being key>, its folder under conversations/app/. A door (v0.3),
// app:<being key>.<12 hex>, is an alias of one of this node's conversations, held in that conversation's own surface
// bucket by the host (onDoor, doorOf): its lines enter as that surface's, so the alias gives them its folder and the
// being's thread; replies come back here by chat id. The real bridge behind the port adapter (beeper-port.mjs), as
// http.mjs is, so replies leave through the one sender path.
//   POST /app/pair {code, device}                    → {token, node: {name, version}}; every other call: Authorization: Bearer <token>
//   GET  /app/status                                 → status()
//   GET  /app/chats                                  → [{id, title, being, emoji, last_ts, conversation}]; conversation: null but in a door
//   POST /app/chats {being}                          → {id, title, being, emoji}: get-or-create
//   POST /app/chats {being, conversation}            → {id, title, being, emoji, conversation}: get-or-create that door
//   GET  /app/conversations?being=<handle>           → [{conversation, title, surface}]: where the being is resident, newest first
//   GET  /app/chats/<id>/messages?since=<seq>        → {seq, messages: [{seq, id, from, emoji?, text, ts, edited, done, note?, kind?, work?, reactions?}]}
//   GET  /app/chats/<id>/events?since=<seq>          SSE: each message as it is posted, edited, settled, reacted to
//   GET  /app/events?since=<cursor>&node_work=1      SSE across every chat (v0.5): {cursor, chat: {id, title, being, emoji}, message, work_done?}
//                                                    once per being message, as it settles; the last EVENTS_MAX missed first;
//                                                    no cursor: live only; X-Egpt-Cursor: the highest cursor at open
//   GET  /app/work?since=<seq>                       → [{chat: {id, title, being, emoji}, message}]: every chat's work messages, newest first
//   GET  /app/node/work                              → the node's background work (v0.7), every chat and surface: nodeWork.list();
//                                                    pinned: true on a task of a being pinned to one instance (scope:)
//   GET  /app/node/heartbeats                        → every heartbeat the node runs: heartbeats.list()
//   POST /app/node/heartbeats/<id>/pause|resume|run  → that beat after it: heartbeats.act(); 404 no such beat; 409 refused
//                                                    /app/node/* is an operator device's alone (devices.roleOf), else 403;
//                                                    /app/events?node_work=1 gives it {node_work: item} as each task starts or ends;
//                                                    without the flag the stream is v0.5/v0.6's alone (installed apps read every event so)
//   POST /app/chats/<id>/messages {text, id?, note?} → {message}; a repeated id (a retry) gets the first answer
//   POST /app/chats/<id>/files  raw body; Content-Type, X-Filename, X-Caption?, X-Id? (percent-encoded) → {message}; ≤ 50 MB
//                                                    X-Batch, X-Batch-Count, X-Batch-Index: one Send of n files, one line to the being
//   GET  /app/files/<file id>                        → the bytes of a message's file, or of the offered APK
//   GET  /app/files/<file id>?view=1                 → an HTML file inline, for the reader's sandboxed frame
//   GET  /app/update?channel=stable|candidate        → {versionName, versionCode, size, file_id} of that channel in apk_dir/latest.json
//                                                    (flat {versionName, versionCode, file}: stable; or {stable, candidate}); no
//                                                    channel: stable; 404: none
//   POST /app/ui/session (bearer only)               → 204, Set-Cookie egpt_app: a session (app-devices.mjs) of that device
//   GET  /app/ui/, /app/ui/<file>                    → the web UI, files of app-ui/ (v0.4: the app's Chats and Status tabs)
//   GET  /app/notes?since=<now>                      → {notes: [{id, created, updated, rev, deleted, title, body, outbox?}], now} (v0.9,
//                                                    app-notes.mjs): the notes this node took in after since
//   PUT  /app/notes/<id> {body, base_rev, outbox?}   → {note}; base_rev not its rev: {note: <id>-conflict-<device>-<ts>, conflict: true}
//   DELETE /app/notes/<id> {base_rev}                → {note}, a tombstone; base_rev not its rev: {note, conflict: true}, not deleted
//                                                    /app/notes is an operator device's alone, else 403; /app/events?notes=1 gives
//                                                    it {notes_changed: now} on each change
// The cookie authenticates every /app/* call as its device's bearer does; a write by cookie needs X-Egpt-App: 1 (CSRF).
// from: the handle of the being that said it (emoji: its emoji), or "operator"; ts, last_ts: epoch ms. A being's text is
// its core alone: the app shows who speaks.
// A message's file {id, name, size, mime, ready, failed?}: a file of that chat's conversation folder, kept as its path there
// (never shown); ready: false until an upload is saved there, then the message again as an edit; failed: true, again, if
// its save failed (or a restart cut it).
// kind: "work" (v0.6), a background-work status, with work: {state: running|done|ended, items: [{title, state, minutes}]};
// its event says work_done: true once an item of it finished.
// reactions: [{emoji, by}] (by: a being's handle), once a message has had one ([] when taken off): the emoji train and
// the steer ack, placed as on Beeper — one per sender, replaced on change. A change is no /app/events notification.
import { readdir, readFile, stat, mkdir, unlink, open } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join, basename, extname, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { mentionStatus } from '../auto-mode.mjs';
import { stripInvisible } from '../invisible.mjs';
import { MIME_BY_EXT, mediaKind } from '../media-kind.mjs';
import { confinedFile } from '../spine/reply-actions.mjs';
import { savedEntry, withMediaLines } from './limb-intake.mjs';
import { json, readBody, sinceOf, openStream, startServer, createRetries, createPanels, ID_RE, PING_MS } from './limb-panel.mjs';
import { SESSION_MS } from './app-devices.mjs';
import { createAppNotes, NOTE_ID_RE, MAX_NOTE_BYTES, outboxOf } from './app-notes.mjs';

export const APP_PREFIX = 'app:';
export const isAppChatId = (id) => String(id ?? '').startsWith(APP_PREFIX);
export const APP_NOTE = '(a note, sent from the app\'s notes screen)';
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const EVENTS_MAX = 200;
export const BATCH_IDLE_MS = 15_000;
const KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const DOOR_RE = /^[a-z0-9][a-z0-9_-]*\.[0-9a-f]{12}$/;   // a door's key: <being key>.<12 hex of its conversation>
const FILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BEAT_ACTIONS = ['pause', 'resume', 'run'];
const CHANNELS = ['stable', 'candidate'];
const MAX_CHARS = 20_000;
const MESSAGES_DIR = 'app-messages';
const OPERATOR = 'operator';
const COOKIE = 'egpt_app';
const COOKIE_RE = /(?:^|;\s*)egpt_app=([^;\s]+)/;
const UI_DIR = fileURLToPath(new URL('./app-ui/', import.meta.url));
const UI_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const UI_TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png' };
const UI_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const FILE_CSP = "default-src 'none'; sandbox";
// The reader's frame: still no script and no request; the page's own styles and data: images, framed by the UI alone.
const VIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self'";

const mimeOf = (name) => MIME_BY_EXT[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
const disposition = (name, how = 'attachment') => `${how}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
// A header's percent-encoded text ('+' a space, as URLEncoder writes it): '' when absent, null when it does not decode.
const headerText = (req, k) => { try { return stripInvisible(decodeURIComponent(String(req.headers[k] ?? '').replace(/\+/g, ' '))); } catch { return null; } };
const refusal = (status, error, more = {}) => Object.assign(new Error(error), { status, more });
// X-Batch, X-Batch-Count, X-Batch-Index: { id, count, index }; none: null; malformed: false.
function batchHeaders(req) {
  const id = req.headers['x-batch'];
  if (id == null) return null;
  const count = Number(req.headers['x-batch-count']), index = Number(req.headers['x-batch-index']);
  return typeof id === 'string' && ID_RE.test(id) && Number.isInteger(count) && Number.isInteger(index) && index >= 0 && index < count ? { id, count, index } : false;
}

// `path` inside `dir` (confinedFile: no escape, links followed), a regular file: { abs, rel, size, mtimeMs } or { why }.
async function inDir(dir, path) {
  const f = confinedFile(dir, path);
  if (!f.ok) return { why: f.reason };
  const st = await stat(f.path).catch(() => null);
  return st?.isFile() ? { abs: f.path, rel: relative(dir, f.path), size: st.size, mtimeMs: st.mtimeMs } : { why: `${basename(f.path)} is not a file` };
}

// The first `n` bytes of a file.
async function head(path, n) {
  const fh = await open(path);
  try { const { buffer, bytesRead } = await fh.read(Buffer.alloc(n), 0, n, 0); return buffer.subarray(0, bytesRead); }
  finally { await fh.close(); }
}

// The request body into `path`: its size, or null over `max` (declared or streamed), the rest read off and dropped.
const bodyToFile = (req, path, max) => new Promise((resolve, reject) => {
  let size = 0, over = Number(req.headers['content-length']) > max, failed = null;
  const out = over ? null : createWriteStream(path);
  out?.on('error', (e) => { failed ??= e; req.resume(); });
  req.on('data', (b) => {
    if (over || failed) return;
    size += b.length;
    if (size > max) { over = true; out.destroy(); return; }
    if (!out.write(b)) { req.pause(); out.once('drain', () => req.resume()); }
  });
  req.on('end', () => {
    if (over || failed) { out?.destroy(); return failed ? reject(failed) : resolve(null); }
    out.end();
    out.once('close', () => (failed ? reject(failed) : resolve(size)));
  });
  req.on('error', (e) => { out?.destroy(); reject(e); });
  req.on('close', () => { if (!req.complete) { out?.destroy(); reject(new Error('upload cut short')); } });
});

export async function startAppBridge({
  bind = '127.0.0.1',
  port,
  stateDir = null,
  devices,                    // createAppDevices (app-devices.mjs)
  node = () => ({}),          // () → { name, version }
  status = async () => ({}),  // () → GET /app/status's body
  beingOf = () => null,       // (handle or key) → { key, handle, name, emoji } of a being on this node, or null
  onChat = async () => {},    // ({ chatId, chatName, being }), awaited by POST /app/chats: the conversation, that being resident
  conversations = async () => [],   // (being key) → [{ conversation, title, surface }] a door may open, newest first
  onDoor = async () => null,  // ({ chatId, being, conversation }) → the door, made if new: { surface, conversation, title }; null: no such conversation
  doorOf = async () => null,  // (chatId) → that door's { surface, conversation, title } now, or null: its alias is gone
  folderOf = async () => null,   // (chatId) → its conversation folder (absolute), or null
  nodeWork = null,            // { list: async () → [item], onChange: (fn(item)) }: the node's background work (v0.7)
  heartbeats = null,          // { list: async () → [beat], act: async (id, pause|resume|run, device) → beat or null; throws { refused } }
  apkDir = null,              // limbs.app.apk_dir: latest.json beside the APK it names
  notesDir = null,            // EGPT_HOME/notes: the operator's notes (app-notes.mjs); null: /app/notes 404
  operatorName = OPERATOR,    // limbs.app.operator_name: the sender name the operator's lines enter under
  uiDir = UI_DIR,             // the web UI's files
  onMedia = null,             // the host's save of an incoming file (media.mjs), as every limb's: meta → the saved path
  mediaDir = join(tmpdir(), 'egpt-app'),   // an upload until it is saved
  batchIdleMs = BATCH_IDLE_MS,   // a batch's wait for its next file
  wakeWords,
  addressWithoutAt = true,
  onIncoming,
  onLog: log = () => {},
  now = () => Date.now(),
} = {}) {
  const keyOf = (chatId) => (isAppChatId(chatId) ? String(chatId).slice(APP_PREFIX.length) : null);
  const handleOf = (key) => beingOf(key)?.handle ?? key;
  const titleOf = (key) => beingOf(key)?.name || handleOf(key);
  const emojiOf = (key) => beingOf(key)?.emoji ?? '';
  // A chat's name: a door's `<being handle>.<its conversation's name>`, else the being's.
  const nameOf = (chat, door) => (door ? `${handleOf(chat.being)}.${door.title}` : titleOf(chat.being));
  const operator = String(operatorName ?? '').trim() || OPERATOR;
  // A being's message: the being that said it (the persona its send named), else the chat's.
  const view = (m, chat) => {
    const by = m.from === 'being' ? (m.being ?? chat.being) : null;
    return {
      seq: m.seq, id: m.id, from: by ? handleOf(by) : m.from, ...(by ? { emoji: emojiOf(by) } : {}), text: m.text, ts: m.ts, edited: !!m.edited, done: m.done,
      ...(m.note ? { note: true } : {}),
      ...(m.file ? { file: { id: m.file.id, name: m.file.name, size: m.file.size, mime: m.file.mime, ready: m.file.path != null, ...(m.file.failed ? { failed: true } : {}) } } : {}),
      ...(m.kind === 'work' ? { kind: 'work', work: m.work } : {}),
      ...(m.reactions ? { reactions: m.reactions.map((r) => ({ emoji: r.emoji, by: handleOf(r.by) })) } : {}),
    };
  };
  const newFileId = () => randomBytes(16).toString('base64url');
  const inChat = async (chat, path) => inDir(await folderOf(chat.chatId), path);
  const messagesDir = stateDir ? join(stateDir, MESSAGES_DIR) : null;
  const panels = createPanels({ dir: messagesDir, now, log, view, onSettled: settled });
  const chats = new Map();   // being key, or a door's key → its panel
  const chatOf = (chatId) => chats.get(keyOf(chatId)) ?? null;
  const openChat = (key, said) => panels.open(key, said, { chatId: `${APP_PREFIX}${key}`, being: key.split('.')[0], door: DOOR_RE.test(key) });
  for (const f of messagesDir ? await readdir(messagesDir).catch(() => []) : []) {
    const key = f.replace(/\.json$/, '');
    if (key === f || !(KEY_RE.test(key) || DOOR_RE.test(key))) continue;
    const said = await panels.readLog(key);
    for (const m of said ?? []) if (m.file && m.file.path == null && m.from === OPERATOR) m.file.failed = true;   // its save was cut
    if (said) chats.set(key, openChat(key, said));
  }
  // A door's conversation now (and its name, kept for getChatName), or null: gone. A being's own chat: null.
  const doorNow = async (chat) => {
    if (!chat.door) return null;
    const door = await doorOf(chat.chatId);
    if (door) chat.title = nameOf(chat, door);
    return door;
  };
  const operatorOnly = (device) => devices.roleOf(device) === 'operator';
  const posted = createRetries();
  const streams = new Map();   // device → its open SSE responses: a revoke ends them
  devices.onRevoke((device) => { for (const res of streams.get(device) ?? []) res.end(); streams.delete(device); });
  const hold = (device, res) => {
    const own = streams.get(device) ?? new Set();
    streams.set(device, own.add(res));
    res.on('close', () => own.delete(res));
  };
  // GET /app/events: a stream { res, last } takes only an event past its last cursor, and its backlog and the live
  // events go through one queue, so none repeats or comes out of order.
  const feeds = new Set();
  let feeding = Promise.resolve();
  const inFeed = (fn) => { feeding = feeding.then(fn).catch((e) => log(`events: ${e?.message ?? e}`)); };
  // The chat as an event names it, or null: a door whose alias is gone.
  const cardOf = async (chat) => {
    const door = await doorNow(chat);
    return chat.door && !door ? null : { id: chat.chatId, title: nameOf(chat, door), being: handleOf(chat.being), emoji: emojiOf(chat.being) };
  };
  const workDone = (m) => m.kind === 'work' && (m.work?.state !== 'running' || (m.work.items ?? []).some((x) => x.state !== 'running'));
  const feed = (s, cursor, chat, message) => {
    if (cursor <= s.last) return;
    s.last = cursor;
    s.sent++;
    panels.put(s.res, `id: ${cursor}\ndata: ${JSON.stringify({ cursor, chat, message, ...(workDone(message) ? { work_done: true } : {}) })}\n\n`);
  };
  // A node work item (v0.7): to an operator's streams opened with ?node_work=1, in the one queue; no id, so a resume stays
  // on the messages' cursor.
  nodeWork?.onChange((item) => inFeed(() => {
    for (const s of feeds) if (s.nodeWork) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ node_work: item })}\n\n`); }
  }));
  // A notes change (v0.9): {notes_changed: now} to an operator's streams opened with ?notes=1, likewise with no id.
  const notes = notesDir ? createAppNotes({
    dir: notesDir, indexPath: stateDir ? join(stateDir, 'app-notes.json') : null, now, log: (m) => log(`notes: ${m}`),
    onChange: (n) => inFeed(() => { for (const s of feeds) if (s.notes) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ notes_changed: n })}\n\n`); } }),
  }) : null;
  await notes?.load().catch((e) => log(`notes: not loaded — ${e?.message ?? e}`));
  function settled(chat, m) {
    const cursor = m.settled, message = view(m, chat);
    inFeed(async () => {
      if (!feeds.size) return;
      const card = await cardOf(chat);
      if (card) for (const s of feeds) feed(s, cursor, card, message);
    });
  }
  const deliver = (body, from) => {
    try { return Promise.resolve(onIncoming?.(body, from)).catch((e) => log(`onIncoming threw — ${e?.message ?? e}`)); }
    catch (e) { log(`onIncoming threw — ${e?.message ?? e}`); }
  };
  // A chat's lines reach the spine in the order they came: a file's once it is saved.
  const inOrder = (chat, fn) => { chat.intake = (chat.intake ?? Promise.resolve()).then(fn).catch((e) => log(`${chat.chatId}: ${e?.message ?? e}`)); };
  // The operator's line as it enters the spine (m: its panel message). A door's enters as its conversation's surface
  // (the alias there is its folder and thread), arrived in the app (origin), and addresses the door's being alone: the
  // conversation's other beings take it only when named (lineMode). A line a handle opens is addressed as in the group.
  // via: its transcript line says .app, where it was typed.
  const fromOperator = (chat, door, text, m) => {
    const st = mentionStatus(text, wakeWords, { addressWithoutAt });
    const chatName = nameOf(chat, door);
    return {
      chatId: chat.chatId, chatName, chatType: 'private', network: door?.surface ?? 'app',
      userId: OPERATOR, senderName: operator, firstName: operator,
      isSender: false, authorized: true,   // earned: the bearer token of a paired device
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      replyToBot: true, replyToBeing: chat.being, isReaction: false, isTranscriptFromVoice: false,
      msgKey: m.id, msgTs: m.ts,
      ...(door ? { origin: { surface: 'app', chatId: chat.chatId, chatName }, via: 'app', lineMode: 'mention', ...(st.atEStart ? { replyToBot: false, replyToBeing: null } : {}) } : {}),
    };
  };
  const bodyOf = async (req, res, limit, max = { max_chars: MAX_CHARS }) => {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) { json(res, 415, { error: 'send application/json' }); return null; }
    const raw = await readBody(req, limit);
    if (raw == null) { json(res, 413, { error: 'too long', ...max }); return null; }
    try { return JSON.parse(raw) ?? {}; } catch { json(res, 400, { error: 'not JSON' }); return null; }
  };

  async function pair(req, res) {
    const body = await bodyOf(req, res, 4096);
    if (!body) return;
    const r = devices.pair({ code: body.code, device: body.device });
    if (!r) { log('a pairing code refused'); return json(res, 401, { error: 'invalid or expired code' }); }
    return json(res, 200, { token: r.token, node: node() });
  }

  async function newChat(req, res) {
    const body = await bodyOf(req, res, 4096);
    if (!body) return;
    const b = beingOf(String(body.being ?? '').trim());
    if (!b) return json(res, 404, { error: 'no such being on this node' });
    if (!KEY_RE.test(b.key)) return json(res, 400, { error: `being '${b.key}' cannot have an app chat` });
    if (body.conversation != null) return newDoor(res, b, String(body.conversation));
    const chatId = `${APP_PREFIX}${b.key}`;
    await onChat({ chatId, chatName: titleOf(b.key), being: b.key });
    if (!chats.has(b.key)) {
      const chat = openChat(b.key, []);
      chats.set(b.key, chat);
      panels.saveLog(chat);
      log(`new chat ${chatId}`);
    }
    return json(res, 200, { id: chatId, title: titleOf(b.key), being: b.handle, emoji: b.emoji ?? '' });
  }

  // A door: its id fixed by the being and the conversation, so asking again gets the same one.
  async function newDoor(res, b, conversation) {
    const key = `${b.key}.${createHash('sha256').update(conversation).digest('hex').slice(0, 12)}`;
    const chatId = `${APP_PREFIX}${key}`;
    const door = await onDoor({ chatId, being: b.key, conversation });
    if (!door) return json(res, 404, { error: `no such conversation for ${b.handle} on this node` });
    let chat = chats.get(key);
    if (!chat) {
      chat = openChat(key, []);
      chats.set(key, chat);
      panels.saveLog(chat);
      log(`new door ${chatId} → ${door.conversation}`);
    }
    chat.title = nameOf(chat, door);
    return json(res, 200, { id: chatId, title: chat.title, being: b.handle, emoji: b.emoji ?? '', conversation: door.conversation });
  }

  async function listChats(res) {
    const out = [];
    for (const c of chats.values()) {
      const door = await doorNow(c);
      if (c.door && !door) continue;
      out.push({ id: c.chatId, title: nameOf(c, door), being: handleOf(c.being), emoji: emojiOf(c.being), last_ts: c.log.at(-1)?.ts ?? 0, conversation: door?.conversation ?? null });
    }
    return json(res, 200, out);
  }

  async function listWork(res, after) {
    const out = [];
    for (const chat of chats.values()) {
      const work = chat.log.filter((m) => m.kind === 'work' && m.seq > after);
      const card = work.length ? await cardOf(chat) : null;
      if (card) for (const m of work) out.push({ chat: card, message: view(m, chat) });
    }
    return json(res, 200, out.sort((a, b) => b.message.seq - a.message.seq));
  }

  // The operator's line: on the panel, delivered to the chat's being. A note reaches the being marked as one.
  async function post(chat, door, device, req, res) {
    const body = await bodyOf(req, res, MAX_CHARS * 4 + 1024);
    if (!body) return;
    const text = stripInvisible(String(body.text ?? ''));
    if (!text.trim()) return json(res, 400, { error: 'empty message' });
    if ([...text].length > MAX_CHARS) return json(res, 413, { error: 'too long', max_chars: MAX_CHARS });
    const key = typeof body.id === 'string' && ID_RE.test(body.id) ? `${chat.key} ${body.id}` : null;
    const again = key && posted.get(key);
    if (again) return json(res, 200, await again);
    const n = now(), note = body.note === true;
    const m = panels.append(chat, OPERATOR, text, true, note ? { note: true } : {});
    log(`incoming [${chat.chatId}] ${device}${note ? ' (note)' : ''}: ${JSON.stringify(text.slice(0, 60))}`);
    inOrder(chat, () => { deliver(note ? `${APP_NOTE} ${text}` : text, fromOperator(chat, door, text, m)); });
    const reply = Promise.resolve({ message: view(m, chat) });
    if (key) posted.keep(key, reply, n);
    return json(res, 200, await reply);
  }

  // The operator's file: on disk, on the panel, answered. Then saved under media/ by the host's onMedia, as every limb's,
  // and delivered as its media line after the caption.
  async function upload(chat, door, device, req, res) {
    const name = headerText(req, 'x-filename')?.split(/[\\/]/).pop().trim();
    if (!name || name === '.' || name === '..') return json(res, 400, { error: 'X-Filename: the percent-encoded file name' });
    const caption = headerText(req, 'x-caption');
    if (caption == null) return json(res, 400, { error: 'X-Caption: percent-encoded text' });
    if ([...caption].length > MAX_CHARS) return json(res, 413, { error: 'caption too long', max_chars: MAX_CHARS });
    const batch = batchHeaders(req);
    if (batch === false) return json(res, 400, { error: 'X-Batch: a client id, X-Batch-Count: n, X-Batch-Index: 0 to n-1' });
    const xid = req.headers['x-id'];
    const key = typeof xid === 'string' && ID_RE.test(xid) ? `${chat.key} ${xid}` : null;
    const again = key && posted.get(key);
    if (again) { req.resume(); return json(res, 200, await again); }
    const reply = receive(chat, door, device, req, name, caption, batch);
    if (key) posted.keep(key, reply, now());
    try { return json(res, 200, await reply); }
    catch (e) { if (!e.status) throw e; return json(res, e.status, { error: e.message, ...e.more }); }
  }

  // One Send of several files: held, then one line to the being, their captions and media lines in index order, once
  // all n are saved, or once none has been on its way for batchIdleMs. busy: its files arriving or being saved.
  const batches = new Map();   // `<chat key> <X-Batch>` → { count, busy, got: index → { m, door, caption, saved }, timer }
  function batchOf(chat, { id, count }) {
    const k = `${chat.key} ${id}`;
    let b = batches.get(k);
    if (b) return b;
    b = { count, busy: 0, got: new Map(), timer: null };
    batches.set(k, b);
    const flush = () => {
      if (batches.get(k) !== b || b.busy) return;
      batches.delete(k);
      clearTimeout(b.timer);
      const got = [...b.got].sort(([x], [y]) => x - y).map(([, g]) => g);
      const saved = got.filter((g) => g.saved);
      if (got.length < b.count) log(`${chat.chatId}: batch ${id}: ${got.length} of ${b.count} file(s) came — the being is told of those`);
      if (!saved.length) return;
      const caption = got.map((g) => g.caption).filter((c) => c.trim()).join('\n\n');
      deliver(withMediaLines(caption, saved.map((g) => g.saved)), fromOperator(chat, saved[0].door, caption, saved[0].m));
    };
    b.start = () => { b.busy++; clearTimeout(b.timer); };
    b.settle = (index, g) => {
      b.busy--;
      if (g) b.got.set(index, g);
      if (b.got.size >= b.count) return flush();
      if (b.busy) return;
      b.timer = setTimeout(() => inOrder(chat, flush), batchIdleMs);
      b.timer.unref?.();
    };
    b.stop = () => clearTimeout(b.timer);
    return b;
  }

  async function receive(chat, door, device, req, name, caption, batch) {
    const tmp = join(mediaDir, `${now()}-${randomBytes(6).toString('hex')}`);
    const drop = () => unlink(tmp).catch(() => {});
    const b = batch ? batchOf(chat, batch) : null;
    b?.start();
    let size;
    try {
      await mkdir(mediaDir, { recursive: true });
      size = await bodyToFile(req, tmp, MAX_FILE_BYTES);
      if (size == null) throw refusal(413, 'file too large', { max_bytes: MAX_FILE_BYTES });
    } catch (e) { await drop(); b?.settle(); throw e; }
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || mimeOf(name);
    const kind = mediaKind(mime, extname(name).slice(1));
    const m = panels.append(chat, OPERATOR, caption, true, { file: { id: newFileId(), name, size, mime, path: null } });
    log(`incoming [${chat.chatId}] ${device}: file ${JSON.stringify(name)} (${size} bytes)${batch ? ` ${batch.index + 1}/${batch.count} of batch ${batch.id}` : ''}`);
    inOrder(chat, async () => {
      let saved = null;
      try {
        const r = await onMedia?.({
          chatID: chat.chatId, chatName: nameOf(chat, door), chatType: 'private', network: door?.surface ?? 'app', msgId: m.id, senderName: operator,
          isSender: false, ts: m.ts, kind, mime, fileName: name, caption: caption.trim() ? caption : null, isVoiceNote: false, backlog: false, localPath: tmp,
        });
        const entry = r ? savedEntry(r, { kind, localPath: tmp, fileName: name }) : null;
        const f = entry ? await inChat(chat, entry.savedPath) : { why: 'the host saved nothing' };
        if (f.why) { log(`${chat.chatId}: ${name} not saved (${f.why}) — the being is not told`); return; }
        m.file.path = f.rel;
        panels.changed(chat, m);
        saved = entry;
        if (!b) deliver(withMediaLines(caption, [saved]), fromOperator(chat, door, caption, m));
      } finally {
        await drop();
        if (!saved) { m.file.failed = true; panels.changed(chat, m); }
        b?.settle(batch.index, { m, door, caption, saved });
      }
    });
    return { message: view(m, chat) };
  }

  // A message's file, in its chat's folder now; else the offered APK. { abs, size, name, mime } or null.
  async function fileById(id) {
    for (const chat of chats.values()) {
      const file = chat.log.find((m) => m.file?.id === id)?.file;
      if (!file) continue;
      const f = file.path != null ? await inChat(chat, file.path) : { why: 'not saved' };
      if (f.why) { log(`file ${id}: ${f.why}`); return null; }
      return { ...f, name: file.name, mime: file.mime };
    }
    for (const channel of CHANNELS) {
      const u = await offered(channel);
      if (u?.file_id === id) return u;
    }
    return null;
  }

  // ?view=1 on an HTML file: inline, as UTF-8 unless its first 1024 bytes declare a charset. Any other: an attachment.
  async function sendFile(id, res, view) {
    const f = FILE_ID_RE.test(id) ? await fileById(id) : null;
    if (!f) return json(res, 404, { error: 'no such file' });
    const html = view && (/\.html?$/i.test(f.name) || /^text\/html\b/i.test(f.mime));
    const type = html ? (/<meta[^>]+charset/i.test((await head(f.abs, 1024)).toString('latin1')) ? 'text/html' : 'text/html; charset=utf-8') : f.mime;
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': f.size, 'Content-Disposition': disposition(f.name, html ? 'inline' : 'attachment'), 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': html ? VIEW_CSP : FILE_CSP });
    await pipeline(createReadStream(f.abs), res).catch((e) => { if (e?.code !== 'ERR_STREAM_PREMATURE_CLOSE') log(`file ${id}: ${e?.message ?? e}`); });
  }

  // A channel of apk_dir/latest.json, {versionName, versionCode, file} (flat: stable; or under stable / candidate): the APK
  // it names beside it, its id fixed by path, size and time; or null.
  async function offered(channel) {
    if (!apkDir) return null;
    const at = join(apkDir, 'latest.json');
    let doc;
    try { doc = JSON.parse(await readFile(at, 'utf8')); }
    catch (e) { if (e?.code !== 'ENOENT') log(`${at} unreadable — ${e?.message ?? e}`); return null; }
    const j = doc && typeof doc === 'object' && ('stable' in doc || 'candidate' in doc) ? doc[channel] : channel === 'stable' ? doc : null;
    if (j == null) return null;
    const file = typeof j?.file === 'string' ? j.file : '';
    const f = file && !isAbsolute(file) ? await inDir(apkDir, file) : { why: 'its file must name the APK beside it' };
    const why = f.why ?? (!Number.isInteger(j.versionCode) || typeof j.versionName !== 'string' ? 'versionName (text) and versionCode (an integer) are required' : null);
    if (why) { log(`${at}: ${channel}: ${why} — no update offered`); return null; }
    const fileId = createHash('sha256').update(`${f.abs}\n${f.size}\n${f.mtimeMs}`).digest('base64url').slice(0, 22);
    return { ...f, name: basename(f.abs), mime: mimeOf(f.abs), versionName: j.versionName, versionCode: j.versionCode, file_id: fileId };
  }

  async function update(res, channel) {
    if (!CHANNELS.includes(channel)) return json(res, 400, { error: `channel: ${CHANNELS.join(' or ')}` });
    const u = await offered(channel);
    if (!u) return json(res, 404, { error: 'no update offered' });
    return json(res, 200, { versionName: u.versionName, versionCode: u.versionCode, size: u.size, file_id: u.file_id });
  }

  // A being's file (/media): one of its chat's folder, under a new id.
  async function fileOf(chat, path) {
    const f = await inChat(chat, path);
    if (f.why) { log(`media for ${chat.chatId}: ${f.why}`); return { why: `${basename(String(path))}: not a file of this conversation's folder` }; }
    return { file: { id: newFileId(), name: basename(f.abs), size: f.size, mime: mimeOf(f.abs), path: f.rel } };
  }

  // The port's react/unreact/ownReactions: the chat's being is the sender. Each change is the message again, as an edit.
  const messageOf = (chatId, msgId) => { const chat = chatOf(chatId); const m = chat?.log.find((x) => x.id === String(msgId)); return m ? { chat, m } : null; };
  function setReaction(chatId, msgId, emoji, on) {
    const at = messageOf(chatId, msgId), key = String(emoji ?? '');
    if (!at || !key) return false;
    const { chat, m } = at;
    const was = m.reactions?.find((r) => r.by === chat.being)?.emoji;
    if (on ? was === key : was !== key) return true;
    m.reactions = [...(m.reactions ?? []).filter((r) => r.by !== chat.being), ...(on ? [{ emoji: key, by: chat.being }] : [])];
    panels.changed(chat, m);
    return true;
  }

  // POST ui/session by bearer: the device's cookie. GET ui/ and ui/<file>: app-ui/'s files, revalidated each time (ETag).
  async function ui(req, res, device, byBearer, name, deeper) {
    if (name === 'session' && !deeper) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      if (!byBearer) return json(res, 401, { error: 'a session is opened with the bearer token' }, { 'WWW-Authenticate': 'Bearer' });
      res.writeHead(204, { 'Set-Cookie': `${COOKIE}=${devices.openSession(device)}; Path=/app; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`, 'Cache-Control': 'no-store' });
      log(`device "${device}" opened a UI session`);
      return res.end();
    }
    if (name == null) { res.writeHead(308, { Location: 'ui/' }); return res.end(); }
    if (deeper) return json(res, 404, { error: 'not found' });
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
    const file = name || 'index.html';
    const type = UI_TYPES[extname(file).slice(1)];
    const f = type && UI_FILE_RE.test(file) ? await inDir(uiDir, file) : null;
    if (!f || f.why) return json(res, 404, { error: 'not found' });
    const body = await readFile(f.abs);
    const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
    const headers = { ETag: etag, 'Cache-Control': 'no-cache', 'Content-Security-Policy': UI_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (String(req.headers['if-none-match'] ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length });
    res.end(body);
  }

  function events(chat, device, req, res, url) {
    panels.stream(res, chat, sinceOf(req, url));
    hold(device, res);
  }

  // Every chat's settled being messages past the cursor (the last EVENTS_MAX), then each as it settles.
  // No cursor: live only. X-Egpt-Cursor: the highest cursor at open, for an app that has none yet.
  function allEvents(device, req, res, url) {
    let top = 0;
    for (const chat of chats.values()) for (const m of chat.log) if (m.settled > top) top = m.settled;
    const resume = req.headers['last-event-id'] != null || url.searchParams.has('since');
    const op = operatorOnly(device);
    const after = resume ? sinceOf(req, url) : top, opened = now();
    const s = { res, last: after, sent: 0, nodeWork: op && url.searchParams.get('node_work') === '1', notes: op && url.searchParams.get('notes') === '1' };
    let open = true;
    openStream(res, { 'X-Egpt-Cursor': String(top) });
    hold(device, res);
    log(`events: ${device} opened (cursor ${after}, resume ${resume ? 'yes' : 'no'})`);
    res.on('close', () => {
      open = false;
      feeds.delete(s);
      log(`events: ${device} closed after ${Math.round((now() - opened) / 1000)}s, ${s.sent} sent`);
    });
    inFeed(async () => {
      const missed = [...chats.values()].flatMap((chat) => chat.log.filter((m) => m.settled > after).map((m) => ({ chat, m })))
        .sort((a, b) => a.m.settled - b.m.settled).slice(-EVENTS_MAX);
      const cards = new Map();
      for (const { chat } of missed) if (!cards.has(chat)) cards.set(chat, await cardOf(chat));
      for (const { chat, m } of missed) if (cards.get(chat)) feed(s, m.settled, cards.get(chat), view(m, chat));
      if (open && !res.writableEnded) feeds.add(s);
    });
  }

  // /app/node/*: the node's own work and heartbeats (v0.7). serve() lets only an operator device in.
  async function nodeCall(req, res, device, [what, id, action, ...more]) {
    const one = id == null;
    if (what === 'work' && one) return req.method === 'GET' ? json(res, 200, await nodeWork?.list() ?? []) : json(res, 405, { error: 'method not allowed' });
    if (what === 'heartbeats' && one) return req.method === 'GET' ? json(res, 200, await heartbeats?.list() ?? []) : json(res, 405, { error: 'method not allowed' });
    if (what !== 'heartbeats' || !id || !BEAT_ACTIONS.includes(action) || more.length) return json(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    try {
      const beat = await heartbeats?.act(id, action, device);
      return beat ? json(res, 200, beat) : json(res, 404, { error: 'no such heartbeat' });
    } catch (e) {
      if (!e?.refused) throw e;
      return json(res, 409, { error: e.message });
    }
  }

  // /app/notes (v0.9): the store's (app-notes.mjs). serve() lets only an operator device in.
  async function notesCall(req, res, device, url, id, more) {
    if (!notes || more) return json(res, 404, { error: 'not found' });
    if (!id) return req.method === 'GET' ? json(res, 200, await notes.list(Number(url.searchParams.get('since')) || 0)) : json(res, 405, { error: 'method not allowed' });
    if (!NOTE_ID_RE.test(id)) return json(res, 400, { error: 'a note id: 8 to 64 of A-Z a-z 0-9 _ -' });
    if (req.method !== 'PUT' && req.method !== 'DELETE') return json(res, 405, { error: 'method not allowed' });
    const body = await bodyOf(req, res, MAX_NOTE_BYTES * 6 + 4096, { max_bytes: MAX_NOTE_BYTES });
    if (!body) return;
    const base = body.base_rev ?? 0;
    if (!Number.isInteger(base) || base < 0) return json(res, 400, { error: 'base_rev: the rev the change was made on (0: a new note)' });
    if (req.method === 'DELETE') {
      const r = await notes.remove(id, base, device);
      return r ? json(res, 200, r) : json(res, 404, { error: 'no such note' });
    }
    if (typeof body.body !== 'string') return json(res, 400, { error: 'body: the note\'s markdown' });
    if (Buffer.byteLength(body.body) > MAX_NOTE_BYTES) return json(res, 413, { error: 'note too large', max_bytes: MAX_NOTE_BYTES });
    if (body.outbox != null && !outboxOf(body.outbox)) return json(res, 400, { error: 'outbox: {node, chat, sent_ts}' });
    return json(res, 200, await notes.put(id, { body: body.body, base, outbox: body.outbox === undefined ? undefined : outboxOf(body.outbox) }, device));
  }

  async function serve(req, res) {
    const url = new URL(req.url, 'http://app');
    if (!url.pathname.startsWith('/app/')) return json(res, 404, { error: 'not found' });
    const [what, id, action, ...more] = url.pathname.slice(5).split('/');
    const route = `${req.method} ${what}`;
    if (what === 'pair') return route === 'POST pair' ? pair(req, res) : json(res, 405, { error: 'method not allowed' });
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const cookie = bearer == null ? COOKIE_RE.exec(String(req.headers.cookie ?? ''))?.[1] : null;
    const device = bearer != null ? devices.auth(bearer) : devices.session(cookie);
    if (!device) return json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    if (cookie && req.method !== 'GET' && req.headers['x-egpt-app'] !== '1') return json(res, 403, { error: 'a write with the cookie needs the header X-Egpt-App: 1' });
    if (what === 'ui') return ui(req, res, device, bearer != null, id, action != null);
    if (what === 'node') return operatorOnly(device) ? nodeCall(req, res, device, [id, action, ...more]) : json(res, 403, { error: 'operator devices only' });
    if (what === 'notes') return operatorOnly(device) ? notesCall(req, res, device, url, id, action != null) : json(res, 403, { error: 'operator devices only' });
    if (what === 'status' && id == null) return route === 'GET status' ? json(res, 200, await status()) : json(res, 405, { error: 'method not allowed' });
    if (what === 'update' && id == null) return route === 'GET update' ? update(res, url.searchParams.get('channel') ?? 'stable') : json(res, 405, { error: 'method not allowed' });
    if (what === 'events' && id == null) return route === 'GET events' ? allEvents(device, req, res, url) : json(res, 405, { error: 'method not allowed' });
    if (what === 'work' && id == null) return route === 'GET work' ? listWork(res, sinceOf(req, url)) : json(res, 405, { error: 'method not allowed' });
    if (what === 'files' && id && action == null) return route === 'GET files' ? sendFile(id, res, url.searchParams.get('view') === '1') : json(res, 405, { error: 'method not allowed' });
    if (what === 'conversations' && id == null) {
      if (route !== 'GET conversations') return json(res, 405, { error: 'method not allowed' });
      const b = beingOf(String(url.searchParams.get('being') ?? '').trim());
      return b ? json(res, 200, await conversations(b.key)) : json(res, 404, { error: 'no such being on this node' });
    }
    if (what !== 'chats' || more.length) return json(res, 404, { error: 'not found' });
    if (id == null || id === '') {
      if (route === 'GET chats') return listChats(res);
      if (route === 'POST chats') return newChat(req, res);
      return json(res, 405, { error: 'method not allowed' });
    }
    let chatId;
    try { chatId = decodeURIComponent(id); } catch { return json(res, 404, { error: 'unknown chat' }); }
    const chat = chatOf(chatId);
    const door = chat && await doorNow(chat);
    if (!chat || (chat.door && !door)) return json(res, 404, { error: 'unknown chat' });
    const call = `${req.method} ${action}`;
    if (call === 'POST messages') return post(chat, door, device, req, res);
    if (call === 'GET messages') return json(res, 200, panels.since(chat, sinceOf(req, url)));
    if (call === 'GET events') return events(chat, device, req, res, url);
    if (call === 'POST files') return upload(chat, door, device, req, res);
    const known = ['messages', 'events', 'files'].includes(action);
    return json(res, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' });
  }

  let stopped = false;
  const { server, ready: startupReady, alive } = startServer({ bind, port, serve, log, listening: () => `listening on http://${bind}:${port}/app/ — ${chats.size} chat(s)` });
  await startupReady;
  const ping = setInterval(() => {
    panels.ping(chats.values());
    for (const s of feeds) panels.put(s.res, ': ping\n\n');
    posted.prune(now());
  }, PING_MS);
  ping.unref?.();

  return {
    startupReady,
    visibleOnly: true,   // read by the port (beeper-port.mjs): the app gets no invisible frame
    bare: true,          // …nor a stamp or signature layers: the app shows the being itself
    ...panels.outbound(chatOf, 'no such app chat', { fileOf }),
    getChatName: (chatId) => { const c = chatOf(chatId); return !c ? null : c.door ? (c.title ?? null) : titleOf(c.being); },
    sendReaction: (chatId, msgId, emoji) => setReaction(chatId, msgId, emoji, true),
    removeReaction: (chatId, msgId, emoji) => setReaction(chatId, msgId, emoji, false),
    ownReactions: (chatId, msgId) => { const at = messageOf(chatId, msgId); return at ? (at.m.reactions ?? []).filter((r) => r.by === at.chat.being).map((r) => r.emoji) : null; },
    isAlive: () => alive() && !stopped,
    // Settles once the message logs are written.
    stop: () => {
      if (stopped) return panels.saved();
      stopped = true;
      clearInterval(ping);
      for (const b of batches.values()) b.stop();
      for (const chat of chats.values()) { for (const res of chat.subs) res.end(); chat.subs.clear(); }
      for (const s of feeds) s.res.end();
      feeds.clear();
      server.close();
      server.closeAllConnections?.();
      return panels.saved();
    },
  };
}
