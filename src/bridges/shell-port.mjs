// shell-port.mjs — the operator-console limb: a WebSocket server the spine binds at boot and holds
// on 127.0.0.1:<shell.port> (default 23475). The editor dials in and must prove it holds the node's
// shell token; its text runs the same dispatch as Beeper messages. The spine serves (rather than
// dials) so the port is never unheld for a sandboxed account to squat (loopback is not per-user).
// The dial path picks the role: the console seat, a peer spine on MOUTH_PATH wanting a line posted,
// or a boxed being on BEING_PATH asking for the browser. Only the console takes the seat.
// Text in, text out, no command logic: the spine owns everything after the inbound event.
import { WebSocketServer as WSS } from 'ws';
import { mentionStatus } from '../auto-mode.mjs';
import { makeWrapPersona } from './persona-wrap.mjs';
import { reapPort, portHolders, isOwnSpine, OWN_SPINE_LABEL, PORT_LOOKUP_TOOL } from '../tools/reap-port.mjs';
import { newNonce, challengeFrame, parseAuthFrame, authMac, macMatches, SHELL_TOKEN_HELP } from '../shell/auth.mjs';
import { MOUTH_PATH, isMouthDial, parseMouthFrame, sayResultFrame, sayOpenedFrame } from '../shell/mouth.mjs';
import { BEING_PATH, isBeingDial, parseAskFrame, askResultFrame } from '../shell/being.mjs';

// Outside Beeper Desktop's port scan (23373 upward), so it cannot take this one first.
export const SHELL_WS_PORT = 23475;
// cfg.shell.port, else the default: a typo must not stop the console being served.
export function shellPortFrom(cfg) {
  const n = Number(cfg?.shell?.port);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : SHELL_WS_PORT;
}
// Loopback only: a local device, never a network service.
const SHELL_WS_HOST = '127.0.0.1';
// Backoff for re-listening when a bind fails or the listener dies (not when a client drops).
const RELISTEN_MIN_MS = 3_000;
const RELISTEN_MAX_MS = 60_000;
// The console's default chat id is its room name (rooms/lobby, config key room/lobby) on the
// `shell` network. `authorized` is earned by the auth handshake.
const SHELL_CHAT_ID = 'lobby';
const SHELL_USER = 'operator';
// A being this far behind on its CDP tunnel is closed, not buffered for.
const BEING_BACKLOG_MAX = 64 * 1024 * 1024;

/**
 * @param {object} opts
 * @param {number} [opts.port]                the port to serve (default 23475; tests pass 0 for an ephemeral port)
 * @param {typeof WSS} [opts.WebSocketServer] injection seam for tests
 * @param {string[]} [opts.wakeWords]         the node's wake set, as Beeper's; only for the mention flag
 * @param {boolean} [opts.addressWithoutAt]   dispatch.address_without_at, default true
 * @param {string} [opts.bridgeSignatureOpen]  the outer wrap layer, as Beeper's
 * @param {string} [opts.bridgeSignatureClose]
 * @param {string} [opts.token]               cfg.shell.token; unset: the limb does not serve at all (fail closed)
 * @param {string} [opts.nodeName]            cfg.node_name, encoded invisibly on every frame
 * @param {string} [opts.header]              status line pushed when an editor authenticates (see setHeader)
 * @param {{post?: Function, open?: Function, update?: Function, finish?: Function, react?: Function, gone?: Function}} [opts.onPeerSay]
 *   the mouth handler (peer-mouth.mjs createMouthReceiver): one entry per wire verb, listed in
 *   MOUTH_ANSWER, plus `gone` which the limb calls on close. Unset: a mouth dial is closed.
 * @param {{identify: Function, ask: Function}} [opts.onBeing]
 *   the being link (being-link.mjs): identify(mac, nonce) names who, ask(who, frame) answers one
 *   request. Unset: a /being dial is closed.
 * @param {(m: string) => void} [opts.onLog]
 * @param {typeof reapPort} [opts.reapPort]
 * @param {typeof portHolders} [opts.portHolders]   used only on a failed bind, to name the holder
 * @param {typeof globalThis.setTimeout} [opts.setTimeout]     re-listen timer seam
 * @param {typeof globalThis.clearTimeout} [opts.clearTimeout]
 */
export function createShellPort({
  port = SHELL_WS_PORT,
  WebSocketServer = WSS,
  wakeWords,
  addressWithoutAt = true,
  bridgeSignatureOpen = '',
  bridgeSignatureClose = '',
  token = '',
  nodeName = '',
  header = '',
  onPeerSay = null,
  onBeing = null,
  onLog = () => {},
  reapPort: reapPortFn = reapPort,
  portHolders: portHoldersFn = portHolders,
  setTimeout: setTimeoutFn = globalThis.setTimeout,
  clearTimeout: clearTimeoutFn = globalThis.clearTimeout,
} = {}) {
  const wrapPersona = makeWrapPersona({ bridgeSignatureOpen, bridgeSignatureClose, nodeName });
  // Pushed to every editor that takes the seat; setHeader() replaces it.
  let _header = header;
  // Registered after construction.
  let onMsg = null;
  const _token = String(token ?? '');
  // `sock` is the authenticated console seat, set only by verifyPeer.
  let wss = null, sock = null, _stopped = false, _listening = false, _relistenTimer = null;
  let _relistenMs = RELISTEN_MIN_MS;
  let _bindFailures = 0;
  // Dialed in but not yet authenticated; closed when one of them wins the seat.
  const _pending = new Set();
  // Authenticated peer spines: never the console seat. Tracked for stop().
  const _mouths = new Set();
  // Authenticated beings, tracked for stop().
  const _beings = new Set();
  // Chat ids seen, so boot can route shell replies back over this socket.
  const _chatIds = new Set();

  // Editor frame → { text, chatId }: JSON `{ text, chatId? }`, else the bare line is the text.
  function toInbound(raw) {
    const s = (typeof raw === 'string') ? raw : (raw?.toString?.() ?? String(raw));
    let text = s, chatId = SHELL_CHAT_ID;
    try { const j = JSON.parse(s); if (j && typeof j === 'object' && typeof j.text === 'string') { text = j.text; if (j.chatId) chatId = String(j.chatId); } }
    catch { /* not JSON → treat the whole line as the message text */ }
    return { text, chatId };
  }

  // Returns true once the peer proves it holds the token. Earlier frames are discarded, never
  // replayed; a wrong answer closes that connection and keeps the listener serving. A peer spine
  // (mouth) takes no seat, gets no header and does not evict other half-open clients.
  function verifyPeer(raw, nonce, ws, { mouth = false } = {}) {
    const f = parseAuthFrame(raw);
    if (!f || f.auth !== 'response') return false;  // pre-auth noise: dropped
    if (!macMatches(f.mac, authMac(_token, nonce))) {
      onLog(`shell: A CLIENT FAILED THE AUTH CHALLENGE${mouth ? ` (on ${MOUTH_PATH}, so it claimed to be a peer spine)` : ''} — refusing to trust whatever just dialed 127.0.0.1:${port}. `
        + 'Most likely an IMPOSTOR (a sandboxed account can dial loopback freely); otherwise the editor is '
        + 'running with a different shell.token. Dropping that connection; the console stays served.');
      dropPending(ws);
      return false;
    }
    if (mouth) {
      _pending.delete(ws);
      _mouths.add(ws);
      onLog('shell: a peer spine authenticated on the mouth link');
      return true;
    }
    // Nothing is sent to a peer before this point.
    _pending.delete(ws);
    for (const other of _pending) { try { other.close(); } catch { /* closing */ } }
    _pending.clear();
    sock = ws;
    onLog('shell: editor authenticated — console seat live');
    if (_header) pushFrame(SHELL_CHAT_ID, '', { header: _header });
    return true;
  }

  // Same challenge for /being, keyed by a session secret the spine minted: returns who, or null.
  // A wrong or revoked one closes that connection only.
  function verifyBeing(raw, nonce, ws) {
    const f = parseAuthFrame(raw);
    if (!f || f.auth !== 'response') return null;
    const who = onBeing.identify(f.mac, nonce) ?? null;
    if (!who) {
      onLog(`shell: a client on ${BEING_PATH} answered with a credential this spine did not mint, or has revoked (its session closed) — refusing it. The console seat is untouched.`);
      dropPending(ws);
      return null;
    }
    _pending.delete(ws);
    _beings.add(ws);
    return who;
  }

  // Close a connection that never earned the seat; never touches `sock`.
  function dropPending(ws) {
    _pending.delete(ws);
    try { ws?.close?.(); } catch { /* closing */ }
  }

  // Send to a non-console socket (mouth or being); never throws.
  function pushTo(ws, raw, what = 'mouth') {
    try { ws.send(raw); return true; }
    catch (e) { onLog(`shell: ${what} answer failed — ${e?.message ?? e}`); return false; }
  }

  // One request from an authenticated being; never reaches onMsg, and a throwing handler still
  // answers. The frame goes to the link parsed or null. If the answer carries a tunnel
  // (`browser cdp`), every later frame is one raw CDP message.
  function handleBeing(raw, ws, conn) {
    if (conn.tunnel) {
      try { conn.tunnel.send(String(raw)); } catch (e) { onLog(`shell: a being's CDP frame could not be carried — ${e?.message ?? e}; closing it`); try { ws.close(); } catch { /* closing */ } }
      return;
    }
    const sink = {
      send: (text) => {
        if (ws.bufferedAmount > BEING_BACKLOG_MAX) { onLog(`shell: a being's CDP tunnel is over ${BEING_BACKLOG_MAX / 1024 / 1024} MB behind — closing it`); sink.end(); return; }
        pushTo(ws, text, 'being');
      },
      end: () => { try { ws.close(); } catch { /* closing */ } },
    };
    const answer = (r) => pushTo(ws, askResultFrame(r && typeof r === 'object' ? r : { ok: false, reason: 'failed', detail: 'the being link answered nothing' }), 'being');
    const failed = (e) => answer({ ok: false, reason: 'failed', detail: e?.message ?? String(e) });
    const answered = (r) => {
      answer(r);
      if (r?.tunnel) { if (conn.gone) r.tunnel.close(); else conn.tunnel = r.tunnel; }
    };
    try { Promise.resolve(onBeing.ask(conn.who, parseAskFrame(raw), sink)).then(answered).catch(failed); }
    catch (e) { failed(e); }
  }

  // The verbs the mouth link serves and each one's answer frame; this is also the allowlist.
  // `update` is not answered.
  const MOUTH_ANSWER = { post: sayResultFrame, open: sayOpenedFrame, finish: sayResultFrame, update: null, react: sayResultFrame };

  // A peer's frame is posted or edited, never dispatched as a turn; a throwing handler still answers.
  // An unknown verb is refused with `bad-frame`, which newer peers degrade on.
  function handleMouth(raw, ws) {
    const f = parseMouthFrame(raw);
    const verb = f?.say ?? '';
    const answerFrame = Object.hasOwn(MOUTH_ANSWER, verb) ? MOUTH_ANSWER[verb] : undefined;
    const handler = answerFrame !== undefined ? onPeerSay?.[verb] : null;
    if (!handler) {
      onLog(`shell: a peer sent a frame the mouth link does not serve (${verb ? `say:${verb}` : 'not a mouth frame'}) — refusing`);
      pushTo(ws, sayResultFrame({ ok: false, reason: 'bad-frame', detail: `the mouth link does not serve ${verb ? `say:${verb}` : 'that frame'}` }));
      return;
    }
    const answer = (r) => { if (answerFrame) pushTo(ws, answerFrame(r && typeof r === 'object' ? r : { ok: false, reason: 'send-failed', detail: 'the mouth handler answered nothing' })); };
    // Catches sync throws too. `ws` is the connection key that lets a close settle its live streams.
    try {
      Promise.resolve(handler(f, ws))
        .then(answer)
        .catch((e) => { if (answerFrame) pushTo(ws, answerFrame({ ok: false, reason: 'send-failed', detail: e?.message ?? String(e) })); });
    } catch (e) { if (answerFrame) pushTo(ws, answerFrame({ ok: false, reason: 'send-failed', detail: e?.message ?? String(e) })); }
  }

  // A client is a stranger until it answers the challenge. The upgrade request's path is its role,
  // decided before any byte is exchanged.
  function onConnection(ws, req) {
    if (_stopped) { try { ws.close(); } catch { /* closing */ } return; }
    const mouth = isMouthDial(req);
    const being = isBeingDial(req);
    // Not answered: a stranger is told nothing, and never demoted to a console connection.
    if (mouth && !onPeerSay) {
      onLog(`shell: a client dialed ${MOUTH_PATH} but this node offers no mouth link (no peer configured) — refusing it`);
      try { ws.close(); } catch { /* closing */ }
      return;
    }
    if (being && !onBeing) {
      onLog(`shell: a client dialed ${BEING_PATH} but this node offers no being link — refusing it`);
      try { ws.close(); } catch { /* closing */ }
      return;
    }
    // Single seat, incumbent holds: a refused editor retries. Peers and beings want no seat.
    if (sock && !mouth && !being) {
      onLog('shell: a second client dialed in while the console seat is held — refusing it (the seated editor keeps the console)');
      try { ws.close(); } catch { /* closing */ }
      return;
    }
    // A fresh nonce per connection, so a recorded answer is useless.
    const nonce = newNonce();
    let authed = false;
    const conn = { who: null, tunnel: null, gone: false };  // a being's proven identity and CDP tunnel
    _pending.add(ws);
    onLog('shell: a client dialed in — challenging it');
    // Handlers first, challenge second.
    ws.on('message', (buf) => {
      if (!authed && being) { conn.who = verifyBeing(buf, nonce, ws); authed = !!conn.who; return; }
      if (!authed) { authed = verifyPeer(buf, nonce, ws, { mouth }); return; }
      if (mouth) { handleMouth(buf, ws); return; }
      if (being) { handleBeing(buf, ws, conn); return; }
      // Never dispatch a mouth frame on the console: it would run a turn on a finished reply.
      if (parseMouthFrame(buf)) { onLog(`shell: a mouth frame arrived on the CONSOLE connection (a peer must dial ${MOUTH_PATH}) — discarded, never dispatched`); return; }
      const { text, chatId } = toInbound(buf);
      if (!text) return;
      _chatIds.add(chatId);
      // authorized: proven by the handshake, so operator slash commands work.
      const st = mentionStatus(text, wakeWords, { addressWithoutAt });
      const from = { chatId, chatName: 'shell', network: 'shell', userId: SHELL_USER, senderName: SHELL_USER, authorized: true, msgKey: null, atEStart: st.atEStart, atEAnywhere: st.atEAnywhere };
      // Not awaited: a slow turn must not block the read loop.
      try { Promise.resolve(onMsg?.({ body: text, from })).catch((e) => onLog(`shell: onMessage threw — ${e?.message ?? e}`)); }
      catch (e) { onLog(`shell: onMessage threw — ${e?.message ?? e}`); }
    });
    ws.on('close', () => {
      _pending.delete(ws);
      _mouths.delete(ws);
      _beings.delete(ws);
      conn.gone = true;
      conn.tunnel?.close();
      // The mouth table settles any reply this connection left half-written.
      if (mouth) { try { onPeerSay?.gone?.(ws); } catch (e) { onLog(`shell: the mouth could not settle what a departing peer left open — ${e?.message ?? e}`); } }
      if (sock === ws) { sock = null; onLog('shell: editor disconnected — console seat free'); }
    });
    ws.on('error', (e) => onLog(`shell: socket error — ${e?.message ?? e}`));
    try { ws.send(challengeFrame(nonce)); }
    catch (e) { onLog(`shell: challenge send failed — ${e?.message ?? e}`); dropPending(ws); }
  }

  // The one place the listener is wired: first bind and every re-listen.
  function bind() {
    _listening = false;
    try { wss = new WebSocketServer({ host: SHELL_WS_HOST, port }); }
    catch (e) { wss = null; noteUnbound(`the bind threw — ${e?.message ?? e}`); return; }
    wss.on('listening', () => {
      _listening = true; _relistenMs = RELISTEN_MIN_MS;
      if (_bindFailures) onLog(`shell: CONSOLE BACK — bound ws://${SHELL_WS_HOST}:${port} after ${_bindFailures} failed attempt${_bindFailures === 1 ? '' : 's'}. The operator's editor can dial in again.`);
      _bindFailures = 0;
      onLog(`shell: serving ws://${SHELL_WS_HOST}:${port} — waiting for the operator's editor to dial in`);
    });
    wss.on('connection', onConnection);
    wss.on('error', (e) => {
      onLog(`shell: WS SERVER ERROR — ${e?.message ?? e}`);
      // Before 'listening' the bind itself failed, so retry; after it, only log.
      if (!_stopped && !_listening) noteUnbound(String(e?.message ?? e));
    });
    wss.on('close', () => {
      sock = null; _pending.clear(); _mouths.clear(); _beings.clear(); _listening = false;
      if (_stopped) return;  // our own stop()
      onLog(`shell: WS SERVER CLOSED UNEXPECTEDLY — the console port is UNHELD until it re-listens (retrying in ${Math.round(_relistenMs / 1000)}s)`);
      scheduleRelisten();
    });
    return wss;
  }

  // Exponential backoff; returns the delay armed, or null if an attempt is already pending.
  function scheduleRelisten() {
    if (_relistenTimer) return null;   // an attempt is already scheduled
    const armedMs = _relistenMs;
    _relistenTimer = setTimeoutFn(() => { _relistenTimer = null; bind(); }, armedMs);
    _relistenMs = Math.min(_relistenMs * 2, RELISTEN_MAX_MS);
    return armedMs;
  }

  // A failed bind names the port's holder and says the spine still serves: a retry loop that never
  // states its condition looks like a hang.
  function describeHolder() {
    let who = [];
    try { who = portHoldersFn(port) ?? []; }
    catch (e) { return `and looking up what holds it FAILED (${e?.message ?? e}), so it cannot be named here`; }
    if (!who.length) return `and I could not name what holds it — ${PORT_LOOKUP_TOOL} reported no LISTENING owner for :${port}, so look by hand`;
    return `held by ${who.map((h) => (h?.name ? `pid ${h.pid} (${h.name})` : `pid ${h?.pid}`)).join(', ')}`;
  }

  function noteUnbound(reason) {
    _bindFailures += 1;
    const armedMs = scheduleRelisten();
    const next = armedMs == null ? 'a retry is already pending' : `retrying in ${Math.round(armedMs / 1000)}s`;
    onLog(`shell: NO CONSOLE — could not bind ws://${SHELL_WS_HOST}:${port} (attempt ${_bindFailures}: ${reason}), ${describeHolder()}. THE SPINE IS STILL SERVING: messages, the heartbeat and the mouth link do not touch this port — only the operator's editor does. ${next}, and I will not stop.`);
  }

  // One frame to the seated editor; dropped, never thrown, with no editor. `streaming` frames are
  // replaced in place by the editor.
  function pushFrame(chatId, text, { streaming = false, header = null } = {}) {
    if (!sock) { onLog('shell: send dropped — editor not connected'); return false; }
    try {
      const frame = { text: String(text), chatId, streaming: !!streaming };
      if (header != null) frame.header = header;
      sock.send(JSON.stringify(frame));
      return true;
    }
    catch (e) { onLog(`shell: send failed — ${e?.message ?? e}`); return false; }
  }

  return {
    // Bind and hold the port. First reaps a stale spine of ours (Windows leaves it orphaned on the
    // port) and nothing else: Beeper may be the holder. No token: the limb does not serve (an
    // unauthenticated loopback socket is a sandbox escape). Returns the listener, or null.
    start() {
      if (!_token) { onLog(`shell: DISABLED — no shell token configured, so the operator console cannot be authenticated (an unauthenticated 127.0.0.1:${port} is dialable by any local account). To enable it, ${SHELL_TOKEN_HELP}.`); return null; }
      reapPortFn(port, onLog, { mine: isOwnSpine, mineLabel: OWN_SPINE_LABEL });
      return bind();
    },
    // The editor just announced itself: retry a failed bind now instead of waiting out the backoff.
    poke() {
      if (_stopped || _listening || !_token) return;  // no token: stays disabled
      if (_relistenTimer) { clearTimeoutFn(_relistenTimer); _relistenTimer = null; }
      _relistenMs = RELISTEN_MIN_MS;
      bind();
    },
    onMessage(cb) { onMsg = cb; },
    owns(chatId) { return _chatIds.has(chatId); },
    // Mark a chat id shell-owned before it arrives inbound (a shell turn redirected to a room).
    claim(chatId) { _chatIds.add(chatId); },
    // Push a new header line; later editors get it too.
    setHeader(newHeader) { _header = newHeader ?? ''; return pushFrame(SHELL_CHAT_ID, '', { header: _header }); },
    // An editor is dialed in and authenticated (/status).
    get isConnected() { return !!sock; },
    // Wrapped like every outbound message of a spine; dropped when no editor is connected.
    send(chatId, text, opts = {}) { return pushFrame(chatId, wrapPersona(opts, text)); },
    // The mesh's origin placeholder. The shell has no editable message id, so it goes as the live
    // line (the reply's stream replaces it) and returns null, which makes later edits no-ops.
    postStatus(chatId, text) { pushFrame(chatId, wrapPersona({}, String(text)), { streaming: true }); return null; },
    // The shape createSender consumes: every frame carries the full wrap, built from the raw text so
    // signatures never stack. delivered is true only once the final lands.
    startStream(chatId, initial = '', tag = {}) {
      const textOf = (v) => (typeof v === 'string' ? v : v?.text ?? '');
      const frame = (t) => wrapPersona(tag, t);
      let _delivered = false;
      let _lastError = null;
      pushFrame(chatId, frame(initial), { streaming: true });
      return {
        update(v) { const t = textOf(v); pushFrame(chatId, frame(t), { streaming: true }); },
        finish(reply, _opts = {}) {
          const ok = pushFrame(chatId, frame(textOf(reply)), { streaming: false });
          if (ok) _delivered = true; else _lastError = 'shell: editor not connected';
        },
        fail(err) { _lastError = err?.message ?? String(err ?? 'shell stream failed'); pushFrame(chatId, frame(`❌ ${_lastError}`), { streaming: false }); },
        get delivered() { return _delivered; },
        get lastError() { return _lastError; },
      };
    },
    isAlive: () => !!sock,
    // The current listener; it changes on every re-listen.
    get wss() { return wss; },
    stop: () => {
      _stopped = true;  // before closing wss, so its 'close' handler sees a deliberate stop
      if (_relistenTimer) { clearTimeoutFn(_relistenTimer); _relistenTimer = null; }
      try { sock?.close?.(); } catch { /* closing */ }
      for (const p of _pending) { try { p.close(); } catch { /* closing */ } }
      _pending.clear();
      for (const m of _mouths) { try { m.close(); } catch { /* closing */ } }
      _mouths.clear();
      for (const b of _beings) { try { b.close(); } catch { /* closing */ } }
      _beings.clear();
      try { wss?.close?.(); } catch { /* closing */ }
      sock = null; wss = null; _listening = false;
    },
  };
}
