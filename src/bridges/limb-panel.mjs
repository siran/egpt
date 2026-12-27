// limb-panel.mjs — what a web limb (the chatbox, http.mjs; the app, app.mjs) shares: its node:http server,
// the JSON reply and body read, a POST's client-id retry, and its conversations as panels — each a message
// log (the last LOG_MAX, kept in <dir>/<key>.json) live to its SSE streams, with the port's outbound over them.
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { stripInvisible } from '../invisible.mjs';

export const LOG_MAX = 200;
export const PING_MS = 25_000;                 // SSE keep-alive, under common proxy idle timeouts
export const RETRY_MS = 10 * 60_000;           // a POST's id is remembered this long
export const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
export const readBody = (req, limit) => new Promise((resolve, reject) => {
  let size = 0, over = false;
  const parts = [];
  req.on('data', (b) => { size += b.length; if (size > limit) over = true; else parts.push(b); });
  req.on('end', () => resolve(over ? null : Buffer.concat(parts).toString('utf8')));
  req.on('error', reject);
});
// The cursor a read or a stream resumes after: Last-Event-ID, else ?since=.
export const sinceOf = (req, url) => Number(req.headers['last-event-id'] ?? url.searchParams.get('since')) || 0;
export const openStream = (res, headers = {}) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...headers });
  res.write('retry: 3000\n\n');
};

// serve(req, res) behind a 500 for what it throws; no port: inert. ready → whether it listens.
export function startServer({ bind, port, serve, log, listening }) {
  let alive = false;
  const server = createServer((req, res) => {
    serve(req, res).catch((e) => {
      log(`${req.method} ${req.url?.split('?')[0]} failed — ${e?.message ?? e}`);
      if (!res.headersSent) json(res, 500, { error: 'internal error' }); else res.end();
    });
  });
  const ready = !Number.isInteger(port)
    ? (log('no port — limb inert'), Promise.resolve(false))
    : new Promise((resolve) => {
      server.once('error', (e) => { log(`cannot listen on ${bind}:${port} — ${e?.message ?? e}; limb inert`); resolve(false); });
      server.listen(port, bind, () => {
        alive = true;
        server.on('error', (e) => log(`server error — ${e?.message ?? e}`));
        log(listening());
        resolve(true);
      });
    });
  return { server, ready, alive: () => alive };
}

// A rate window: the times (epoch ms, oldest first) still within `ms` of n, and the seconds until one more fits under max (0: now).
export const windowWait = (times, max, ms, n) => {
  const kept = times.filter((t) => n - t < ms);
  return { kept, wait: kept.length >= max ? Math.ceil((kept[0] + ms - n) / 1000) : 0 };
};

// A retried POST (same client id within RETRY_MS) gets the first one's answer; a failed one may be tried again.
export function createRetries() {
  const posted = new Map();
  return {
    get: (key) => posted.get(key)?.reply,
    keep(key, reply, at) { posted.set(key, { at, reply }); reply.catch(() => posted.delete(key)); },
    prune(n) { for (const [key, p] of posted) if (n - p.at >= RETRY_MS) posted.delete(key); },
  };
}

// A sendMedia option only the spine's voice-out sets: the file is the node's own synthesized audio, not a being's path.
// A Symbol, so nothing read from a being or a request can carry it.
export const SPINE_VOICE = Symbol('spine voice-out');

// view(m, panel): a message as the client reads it. A panel is { key, log, subs, ...own }.
// onSettled(panel, m): once per message settles(panel, m) names (default: a being's), when it is first done; m.settled
// (kept in the log) is the seq it settled at.
export function createPanels({ dir = null, now = () => Date.now(), log = () => {}, view, onSettled = null, settles = (chat, m) => m.from === 'being' }) {
  const file = (key) => join(dir, `${key}.json`);
  // Every state write goes through one chain. A change rewrites its panel's file; changes made
  // before that write starts ride along in it.
  let saving = Promise.resolve();
  const chain = (fn, onError) => (saving = saving.then(fn).catch(onError));
  // One clock for ids and cursors: increasing, and past every value from before a restart.
  let tick = 0;
  const nextTick = () => (tick = Math.max(tick + 1, now()));
  const open = (key, msgs = [], own = {}) => {
    for (const m of msgs) tick = Math.max(tick, m.seq);
    return { ...own, key, log: msgs, subs: new Set() };
  };
  // A reply cut by the restart is settled as it stood. No file: null.
  const readLog = async (key) => {
    try { return JSON.parse(await readFile(file(key), 'utf8')).filter((m) => !m.working).slice(-LOG_MAX).map((m) => ({ ...m, done: true })); }
    catch (e) { if (e?.code === 'ENOENT') return null; log(`${file(key)} unreadable (${e?.message ?? e}) — that conversation starts with no history`); return []; }
  };
  const saveLog = (chat) => {
    if (!dir || chat.dirty) return;
    chat.dirty = true;
    const path = file(chat.key);
    chain(async () => {
      chat.dirty = false;
      await mkdir(dir, { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify(chat.log), 'utf8');
      await rename(`${path}.tmp`, path);
    }, (e) => log(`could not save ${path} — ${e?.message ?? e}`));
  };
  const removeLog = (key) => {
    if (dir) chain(() => unlink(file(key)), (e) => { if (e?.code !== 'ENOENT') log(`could not remove ${file(key)} — ${e?.message ?? e}`); });
  };
  const put = (res, chunk) => { if (!res.writableEnded) res.write(chunk); };
  const frame = (m, chat) => `id: ${m.seq}\ndata: ${JSON.stringify(view(m, chat))}\n\n`;
  // Each frame goes to every open stream of the panel.
  const changed = (chat, m) => {
    if (m.ended) return;   // cleared off its panel: a reply still streaming stays out of the fresh one
    m.seq = nextTick();
    m.id ??= String(m.seq);
    for (const res of chat.subs) put(res, frame(m, chat));
    if (onSettled && m.done && m.settled == null && settles(chat, m)) { m.settled = m.seq; onSettled(chat, m); }
    saveLog(chat);
  };
  const append = (chat, from, text, done, own = {}) => {
    const m = { id: null, from, text, done, seq: 0, ts: now(), ...own };
    changed(chat, m);
    chat.log.push(m);
    if (chat.log.length > LOG_MAX) chat.log.splice(0, chat.log.length - LOG_MAX);
    return m;
  };
  // A row that is not a message (m.working: a being's turn in progress) is said again to every read and stream, whatever its
  // cursor, and leaves with { id, gone: true }.
  const drop = (chat, m) => {
    const i = chat.log.indexOf(m);
    if (i < 0) return;
    chat.log.splice(i, 1);
    const seq = nextTick();
    for (const res of chat.subs) put(res, `id: ${seq}\ndata: ${JSON.stringify({ seq, id: m.id, gone: true })}\n\n`);
    saveLog(chat);
  };
  const due = (m, after) => m.seq > after || !!m.working;
  const since = (chat, after) => ({ seq: Math.max(after, ...chat.log.map((m) => m.seq)), messages: chat.log.filter((m) => due(m, after)).map((m) => view(m, chat)) });
  const stream = (res, chat, after, headers = {}) => {
    openStream(res, headers);
    for (const m of chat.log) if (due(m, after)) res.write(frame(m, chat));
    chat.subs.add(res);
    res.on('close', () => chat.subs.delete(res));
  };
  const ping = (chats) => { for (const chat of chats) for (const res of chat.subs) put(res, ': ping\n\n'); };

  // The port's outbound (the real-bridge side of beeper-port.mjs, as telegram.mjs): chatOf(chatId) → its panel or null;
  // missing: why a send to no panel fails. fileOf (a limb that serves files): (panel, path, opts) → { file, own?: the message's other fields } or { why }.
  // A send's persona (the being key the port is handed) is kept on its message as `being`; a background status's
  // `work` (sender.post) as kind: 'work' with it.
  function outbound(chatOf, missing, { fileOf = null } = {}) {
    const failures = new Map();
    const whose = (persona) => (persona ? { being: persona } : {});
    // The visitor lines a being message answers: the ones its turn ran for (replyTo) and the steered ones the model took
    // (answers), as the panel holds them. Not a support line, not a status. None: no `answers` (an older client's rule).
    const answering = (chat, ...ids) => {
      const said = [...new Set(ids.flat().filter((id) => id != null).map(String))].filter((id) => chat.log.some((l) => l.id === id && l.from === 'visitor'));
      return said.length ? { answers: said } : {};
    };
    const ownMessage = (chat, msgId) => chat?.log.find((m) => m.id === String(msgId) && m.from === 'being') ?? null;
    async function send(text, { chatId, persona = null, work = null, replyToMessageID = null, answers = [] } = {}) {
      const chat = chatOf(chatId);
      if (!chat) { failures.set(chatId, missing); log(`send refused — ${chatId}: ${missing}`); return null; }
      text = stripInvisible(text);
      if (!text.trim()) return null;
      const m = append(chat, 'being', text, true, { ...whose(persona), ...(work ? { kind: 'work', work } : answering(chat, replyToMessageID, answers)) });
      failures.delete(chatId);
      return { messageId: m.id, confirmedId: m.id };
    }
    function editMessage(chatId, msgId, text) {
      const chat = chatOf(chatId);
      const m = ownMessage(chat, msgId);
      if (!m) return false;
      m.text = stripInvisible(text);
      m.edited = true;
      changed(chat, m);
      return true;
    }
    // The placeholder at once, each update an edit, the final text in the same message (done).
    function startStreamMessage(initialText, { chatId, persona = null, existingMsgId = null, replyToMessageID = null, answers = [] } = {}) {
      const chat = chatOf(chatId);
      let m = existingMsgId != null ? ownMessage(chat, existingMsgId) : null;
      let finished = false;
      const h = { delivered: false, lastError: null, get confirmedId() { return m ? m.id : null; } };
      if (!chat) h.lastError = missing;
      else if (m) { m.text = stripInvisible(initialText); m.done = false; changed(chat, m); }
      else m = append(chat, 'being', stripInvisible(initialText), false, { ...whose(persona), ...answering(chat, replyToMessageID, answers) });
      // A steered line the model took, after the message is up: the same edit as any, its seq bumped.
      h.answers = (ids) => {
        if (!m || !chat) return;
        const now = answering(chat, m.answers ?? [], ids).answers;
        if (!now || now.length === (m.answers?.length ?? 0)) return;
        m.answers = now;
        changed(chat, m);
      };
      h.update = (t) => { if (finished || !t || !m) return; m.text = stripInvisible(t); changed(chat, m); };
      h.finish = async (t) => {
        if (finished) return;
        finished = true;
        if (!m) return;
        if (t) m.text = stripInvisible(t);
        m.done = true;
        changed(chat, m);
        h.delivered = true;
      };
      h.fail = (e) => { finished = true; h.lastError = e?.message ?? String(e); log(`stream fail — ${h.lastError}`); };
      return h;
    }
    // A file on a message of its own, the caption as its text.
    async function sendMedia(chatId, filePath, opts = {}) {
      const { caption = null, persona = null } = opts;
      const chat = chatOf(chatId);
      const f = chat ? await fileOf(chat, filePath, opts) : { why: missing };
      if (!f.file) { failures.set(chatId, f.why); log(`media refused — ${chatId}: ${f.why}`); return null; }
      const m = append(chat, 'being', stripInvisible(caption ?? ''), true, { file: f.file, ...whose(persona), ...f.own });
      failures.delete(chatId);
      return { messageId: m.id, confirmedId: m.id };
    }
    return {
      send,
      async sendAndGetId(text, { chatId } = {}) { return (await send(text, { chatId }))?.messageId ?? null; },
      editMessage,
      startStreamMessage,
      wasSentByUs: (chatId, msgId) => !!ownMessage(chatOf(chatId), msgId),
      sendFailure: (chatId) => failures.get(chatId) ?? null,
      ...(fileOf ? { sendMedia } : {}),
    };
  }

  return { open, readLog, saveLog, removeLog, chain, saved: () => saving, nextTick, changed, append, drop, since, stream, put, ping, outbound };
}
