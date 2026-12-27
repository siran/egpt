// The editor's WebSocket client to the spine, which serves the console port (shell-port.mjs);
// pure transport. Frames are JSON lines `{ text, chatId }` both ways.
// On start it drops a `/shell-connect` marker in EGPT_HOME/state/ingest, so a spine that failed to
// bind retries at once.
import { WebSocket as WS } from 'ws';
import { mkdir as fsMkdir, writeFile as fsWriteFile, rename as fsRename } from 'node:fs/promises';
import { join } from 'node:path';
import { EGPT_HOME } from '../egpt-home.mjs';
import { parseAuthFrame, responseFrame, SHELL_TOKEN_HELP } from './auth.mjs';

// Must equal shell-port's SHELL_WS_PORT (outside Beeper Desktop's scan from 23373).
export const SHELL_WS_PORT = 23475;

const SHELL_CONNECT_MARKER = '/shell-connect';
// Reconnect backoff, so a down spine does not spin the dial.
const RECONNECT_MIN_MS = 3_000;
const RECONNECT_MAX_MS = 60_000;

/**
 * @param {object} opts
 * @param {number} [opts.port]                  the spine's console port (default 23475)
 * @param {string} [opts.url]                   the spine's ws endpoint (default ws://127.0.0.1:<port>) — tests point it at an ephemeral port
 * @param {string} [opts.token]                 cfg.shell.token; unset: the challenge goes unanswered and the spine refuses
 * @param {typeof WS} [opts.WebSocket]          INJECTION SEAM — the `ws` client constructor (default the real import)
 * @param {(m: string) => void} [opts.onLog]
 * @param {object} [opts.io]                    fs seam for the ingest announce ({mkdir,writeFile,rename}); real fs by default — tests inject fakes so no real ~/.egpt write happens
 * @param {typeof globalThis.setTimeout} [opts.setTimeout]     reconnect-timer seam (tests inject a fake clock so no real wait blocks)
 * @param {typeof globalThis.clearTimeout} [opts.clearTimeout]
 */
export function createSpineLink({
  port = SHELL_WS_PORT,
  url = `ws://127.0.0.1:${port}`,
  token = '',
  WebSocket = WS,
  onLog = () => {},
  io = {},
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  const mkdir = io.mkdir ?? fsMkdir;
  const writeFile = io.writeFile ?? fsWriteFile;
  const rename = io.rename ?? fsRename;
  let sock = null;
  let onMsg = null;
  let stopped = false;  // set before closing the socket, so 'close' sees a deliberate stop
  // True once the challenge is answered: the spine discards earlier frames, so send() refuses too.
  let answered = false;
  let reconnectTimer = null;
  let reconnectMs = RECONNECT_MIN_MS;

  // The spine pushes its header ~10 ms after the dial, before the app registers a handler: hold
  // early frames and flush them on registration.
  let pending = [];
  const PENDING_MAX = 32;

  // Temp name then rename: the ingest sweep skips *.tmp. Never throws.
  async function announce() {
    try {
      const dir = join(EGPT_HOME, 'state', 'ingest');
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, 'shell-connect.tmp');
      await writeFile(tmp, SHELL_CONNECT_MARKER, 'utf8');
      await rename(tmp, join(dir, 'shell-connect'));
      onLog('shell-editor: announced via ingest');
    } catch (e) { onLog(`shell-editor: announce failed — ${e?.message ?? e}`); }
  }

  // Spine frame → { text, chatId, streaming[, header] }; a non-JSON line is a final bare text. A
  // header-only frame has empty text.
  function parse(raw) {
    const s = (typeof raw === 'string') ? raw : (raw?.toString?.() ?? String(raw));
    try {
      const j = JSON.parse(s);
      if (j && typeof j === 'object' && typeof j.text === 'string') {
        const m = { text: j.text, chatId: j.chatId ? String(j.chatId) : 'main', streaming: !!j.streaming };
        if (j.header != null) m.header = String(j.header);
        return m;
      }
    } catch { /* not JSON → treat the whole line as the message text */ }
    return { text: s, chatId: 'main', streaming: false };
  }

  // Answer the nonce; with no token say nothing. The message says FAIL so egpt.mjs's fault filter
  // shows it.
  function answerChallenge(ws, frame) {
    if (frame.auth !== 'challenge' || !frame.nonce) return;
    if (!token) {
      onLog(`shell-editor: auth handshake will FAIL — no shell token configured, so the spine cannot verify this editor and will refuse it. To fix, ${SHELL_TOKEN_HELP}.`);
      return;
    }
    try { ws.send(responseFrame(token, frame.nonce)); answered = true; onLog('shell-editor: answered the spine auth challenge'); }
    catch (e) { onLog(`shell-editor: auth response send failed — ${e?.message ?? e}`); }
  }

  function connect() {
    if (stopped) return;
    answered = false;
    // Queued frames belong to the lost socket.
    pending = [];
    try { sock = new WebSocket(url); }
    catch (e) { sock = null; onLog(`shell-editor: dial threw — ${e?.message ?? e}`); scheduleReconnect(); return; }
    const ws = sock;
    ws.on('open', () => { reconnectMs = RECONNECT_MIN_MS; onLog('shell-editor: connected to the spine — awaiting its auth challenge'); });
    // Auth frames are transport: handle them before parse().
    ws.on('message', (buf) => {
      const auth = parseAuthFrame(buf);
      if (auth) { answerChallenge(ws, auth); return; }
      const m = parse(buf);
      if (!(m.text || m.header != null)) return;
      if (onMsg) { onMsg(m); return; }
      pending.push(m);  // not registered yet: hold
      if (pending.length > PENDING_MAX) pending.shift();
    });
    ws.on('close', () => {
      if (sock === ws) { sock = null; answered = false; }
      if (stopped) return;
      onLog(`shell-editor: spine link closed — reconnecting in ${Math.round(reconnectMs / 1000)}s`);
      scheduleReconnect();
    });
    ws.on('error', (e) => onLog(`shell-editor: socket error — ${e?.message ?? e}`));
    return ws;
  }

  // Exponential backoff; a successful 'open' resets it.
  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeoutFn(() => { reconnectTimer = null; connect(); }, reconnectMs);
    reconnectMs = Math.min(reconnectMs * 2, RECONNECT_MAX_MS);
  }

  return {
    // Returns the socket. Never throws: an absent spine is retried.
    start() { announce(); return connect(); },
    // Registers the inbound handler and flushes, in order, what arrived earlier.
    onSpineMessage(cb) { onMsg = cb; for (const m of pending.splice(0)) cb(m); },
    // Returns false, never throws, when not connected and authenticated.
    send(text, chatId) {
      if (!sock || !answered || sock.readyState !== 1) return false;
      try { sock.send(JSON.stringify(chatId ? { text: String(text), chatId } : { text: String(text) })); return true; }
      catch (e) { onLog(`shell-editor: send failed — ${e?.message ?? e}`); return false; }
    },
    get isConnected() { return !!sock && answered && sock.readyState === 1; },
    stop() {
      stopped = true;
      if (reconnectTimer) { clearTimeoutFn(reconnectTimer); reconnectTimer = null; }
      try { sock?.close?.(); } catch { /* closing */ }
      sock = null; answered = false;
      pending = [];
    },
  };
}
