// app.mjs — the app limb (limbs.app): egpt-android's door to this node, API v0.1. Plain HTTP on bind:port under
// /app/ (HTTPS in front at deploy). A paired device (app-devices.mjs, /pair) is the operator: its lines enter
// authorized. One conversation per being, chat id app:<being key>, its folder under conversations/app/. The real
// bridge behind the port adapter (beeper-port.mjs), as http.mjs is, so replies leave through the one sender path.
//   POST /app/pair {code, device}                    → {token, node: {name, version}}; every other call: Authorization: Bearer <token>
//   GET  /app/status                                 → status()
//   GET  /app/chats                                  → [{id, title, being, emoji, last_ts}]
//   POST /app/chats {being}                          → {id, title, being, emoji}: get-or-create
//   GET  /app/chats/<id>/messages?since=<seq>        → {seq, messages: [{seq, id, from, text, ts, edited, done, note?}]}
//   GET  /app/chats/<id>/events?since=<seq>          SSE: each message as it is posted, edited, settled
//   POST /app/chats/<id>/messages {text, id?, note?} → {message}; a repeated id (a retry) gets the first answer
// from: the being's handle, or "operator"; ts, last_ts: epoch ms. A being's text is its core alone: the app shows who speaks.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { mentionStatus } from '../auto-mode.mjs';
import { stripInvisible } from '../invisible.mjs';
import { json, readBody, sinceOf, startServer, createRetries, createPanels, ID_RE, PING_MS } from './limb-panel.mjs';

export const APP_PREFIX = 'app:';
export const isAppChatId = (id) => String(id ?? '').startsWith(APP_PREFIX);
export const APP_NOTE = '(a note, sent from the app\'s notes screen)';
const KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_CHARS = 20_000;
const MESSAGES_DIR = 'app-messages';
const OPERATOR = 'operator';

export async function startAppBridge({
  bind = '127.0.0.1',
  port,
  stateDir = null,
  devices,                    // createAppDevices (app-devices.mjs)
  node = () => ({}),          // () → { name, version }
  status = async () => ({}),  // () → GET /app/status's body
  beingOf = () => null,       // (handle or key) → { key, handle, name, emoji } of a being on this node, or null
  onChat = async () => {},    // ({ chatId, chatName, being }), awaited by POST /app/chats: the conversation, that being resident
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
  const view = (m, chat) => ({
    seq: m.seq, id: m.id, from: m.from === 'being' ? handleOf(chat.key) : m.from, text: m.text, ts: m.ts, edited: !!m.edited, done: m.done,
    ...(m.note ? { note: true } : {}),
  });
  const messagesDir = stateDir ? join(stateDir, MESSAGES_DIR) : null;
  const panels = createPanels({ dir: messagesDir, now, log, view });
  const chats = new Map();   // being key → its panel
  const chatOf = (chatId) => chats.get(keyOf(chatId)) ?? null;
  for (const f of messagesDir ? await readdir(messagesDir).catch(() => []) : []) {
    const key = f.replace(/\.json$/, '');
    if (key === f || !KEY_RE.test(key)) continue;
    const said = await panels.readLog(key);
    if (said) chats.set(key, panels.open(key, said, { chatId: `${APP_PREFIX}${key}` }));
  }
  const posted = createRetries();
  const streams = new Map();   // device → its open SSE responses: a revoke ends them
  devices.onRevoke((device) => { for (const res of streams.get(device) ?? []) res.end(); streams.delete(device); });
  const deliver = (body, from) => {
    try { return Promise.resolve(onIncoming?.(body, from)).catch((e) => log(`onIncoming threw — ${e?.message ?? e}`)); }
    catch (e) { log(`onIncoming threw — ${e?.message ?? e}`); }
  };
  const bodyOf = async (req, res, limit) => {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) { json(res, 415, { error: 'send application/json' }); return null; }
    const raw = await readBody(req, limit);
    if (raw == null) { json(res, 413, { error: 'too long', max_chars: MAX_CHARS }); return null; }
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
    const chatId = `${APP_PREFIX}${b.key}`;
    await onChat({ chatId, chatName: titleOf(b.key), being: b.key });
    if (!chats.has(b.key)) {
      const chat = panels.open(b.key, [], { chatId });
      chats.set(b.key, chat);
      panels.saveLog(chat);
      log(`new chat ${chatId}`);
    }
    return json(res, 200, { id: chatId, title: titleOf(b.key), being: b.handle, emoji: b.emoji ?? '' });
  }

  // The operator's line: on the panel, delivered to the chat's being. A note reaches the being marked as one.
  async function post(chat, device, req, res) {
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
    const st = mentionStatus(text, wakeWords, { addressWithoutAt });
    log(`incoming [${chat.chatId}] ${device}${note ? ' (note)' : ''}: ${JSON.stringify(text.slice(0, 60))}`);
    deliver(note ? `${APP_NOTE} ${text}` : text, {
      chatId: chat.chatId, chatName: titleOf(chat.key), chatType: 'private', network: 'app',
      userId: OPERATOR, senderName: OPERATOR, firstName: OPERATOR,
      isSender: false, authorized: true,   // earned: the bearer token of a paired device
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      replyToBot: true, replyToBeing: chat.key, isReaction: false, isTranscriptFromVoice: false,
      msgKey: m.id, msgTs: n,
    });
    const reply = Promise.resolve({ message: view(m, chat) });
    if (key) posted.keep(key, reply, n);
    return json(res, 200, await reply);
  }

  function events(chat, device, req, res, url) {
    panels.stream(res, chat, sinceOf(req, url));
    const own = streams.get(device) ?? new Set();
    streams.set(device, own.add(res));
    res.on('close', () => own.delete(res));
  }

  async function serve(req, res) {
    const url = new URL(req.url, 'http://app');
    if (!url.pathname.startsWith('/app/')) return json(res, 404, { error: 'not found' });
    const [what, id, action, ...more] = url.pathname.slice(5).split('/');
    const route = `${req.method} ${what}`;
    if (what === 'pair') return route === 'POST pair' ? pair(req, res) : json(res, 405, { error: 'method not allowed' });
    const device = devices.auth(/^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]);
    if (!device) return json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    if (what === 'status' && id == null) return route === 'GET status' ? json(res, 200, await status()) : json(res, 405, { error: 'method not allowed' });
    if (what !== 'chats' || more.length) return json(res, 404, { error: 'not found' });
    if (id == null || id === '') {
      if (route === 'GET chats') return json(res, 200, [...chats.values()].map((c) => ({ id: c.chatId, title: titleOf(c.key), being: handleOf(c.key), emoji: emojiOf(c.key), last_ts: c.log.at(-1)?.ts ?? 0 })));
      if (route === 'POST chats') return newChat(req, res);
      return json(res, 405, { error: 'method not allowed' });
    }
    let chatId;
    try { chatId = decodeURIComponent(id); } catch { return json(res, 404, { error: 'unknown chat' }); }
    const chat = chatOf(chatId);
    if (!chat) return json(res, 404, { error: 'unknown chat' });
    const call = `${req.method} ${action}`;
    if (call === 'POST messages') return post(chat, device, req, res);
    if (call === 'GET messages') return json(res, 200, panels.since(chat, sinceOf(req, url)));
    if (call === 'GET events') return events(chat, device, req, res, url);
    const known = ['messages', 'events'].includes(action);
    return json(res, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' });
  }

  let stopped = false;
  const { server, ready: startupReady, alive } = startServer({ bind, port, serve, log, listening: () => `listening on http://${bind}:${port}/app/ — ${chats.size} chat(s)` });
  await startupReady;
  const ping = setInterval(() => { panels.ping(chats.values()); posted.prune(now()); }, PING_MS);
  ping.unref?.();

  return {
    startupReady,
    visibleOnly: true,   // read by the port (beeper-port.mjs): the app gets no invisible frame
    bare: true,          // …nor a stamp or signature layers: the app shows the being itself
    ...panels.outbound(chatOf, 'no such app chat'),
    getChatName: (chatId) => (chatOf(chatId) ? titleOf(keyOf(chatId)) : null),
    isAlive: () => alive() && !stopped,
    // Settles once the message logs are written.
    stop: () => {
      if (stopped) return panels.saved();
      stopped = true;
      clearInterval(ping);
      for (const chat of chats.values()) { for (const res of chat.subs) res.end(); chat.subs.clear(); }
      server.close();
      server.closeAllConnections?.();
      return panels.saved();
    },
  };
}
