// Shared CDP plumbing for browser-driven brains and tools. The ops are the same CDP methods
// over either of two transports:
//   - port (createPortTransport, the default): HTTP /json/* for discovery and one WebSocket per
//     session, to Chrome's debugging port. No token or TLS: the port is bound to 127.0.0.1.
//   - channel (createChannelTransport): one connection addressed through the Target domain,
//     such as the pipe of a Chrome launched with --remote-debugging-pipe.
// createCdpClient(transport) binds the ops to a transport; the named exports use the port one.
// Also bundled by the extension, which sets its own host with setCdpHostGetter.

let _hostGetter = null;

const _isNode = typeof process !== 'undefined' && !!process.versions?.node;
if (_isNode) {
  _hostGetter = () => process.env.EGPT_CDP_HOST || 'localhost:9221';
}

/** Override the host getter; it may return a string or Promise<string>. */
export function setCdpHostGetter(fn) { _hostGetter = fn; }

/** The CDP host, resolved on every call. */
export async function cdpHost() {
  return _hostGetter ? await _hostGetter() : 'localhost:9221';
}

/** The fetch + WebSocket every CDP call here dials with. In a being's session ($EGPT_CDP,
 *  src/tools/being-cdp.mjs) they reach the chat's group Chrome through the spine. */
export const cdpWire = async () => (_isNode && process.env.EGPT_CDP ? import(process.env.EGPT_CDP) : globalThis);

// A live Chrome answers /json in milliseconds. A dead Chrome whose port is still held accepts
// the connect and never answers, and fetch has no default timeout.
const FETCH_TIMEOUT_MS = 3000;

async function fetchJson(path) {
  const host = await cdpHost();
  const { fetch } = await cdpWire();
  // Not AbortSignal.timeout: setTimeout works with fake timers, and `aborted` tells our deadline
  // from another fetch failure.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  let res;
  try { res = await fetch(`http://${host}${path}`, { signal: ac.signal }); }
  catch (e) {
    // Connected but no answer is a zombie Chrome: its remedy differs from "nothing listening".
    if (ac.signal.aborted) {
      throw new Error(
        `Chrome at ${host} accepted the connection but didn't answer within ${FETCH_TIMEOUT_MS}ms — ` +
        `likely a zombie Chrome (process died, port still held). Close it and run /chrome to relaunch.`
      );
    }
    throw new Error(`Cannot reach Chrome at ${host}.`);
  }
  finally { clearTimeout(timer); }
  if (!res.ok) throw new Error(`Chrome ${path} returned ${res.status}`);
  return res.json();
}

const delay = (ms) => new Promise(r => setTimeout(r, ms));

function withDeadline(promise, ms, message = 'CDP timeout') {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// A "session" is what the ops drive, whatever the transport:
//   send(method, params) -> Promise<result> (rejects on a CDP error)
//   onEvent(cb)   cb(method, params) for unsolicited events
//   onClose(cb)   cb(err) when the channel drops, at most once
//   close()       release the session

/** Open a WebSocket and resolve a session handle once it is open. */
async function openWsSession(url) {
  const { WebSocket } = await cdpWire();
  const ws = new WebSocket(url);
  let msgId = 0;
  const pending = new Map();
  let eventCb = null;
  let closeCb = null;
  let closed = false;
  let closeErr = null;
  const drop = (err) => {
    if (closed) return;
    closed = true; closeErr = err;
    for (const { rej } of pending.values()) rej(err);
    pending.clear();
    if (closeCb) closeCb(err);
  };
  ws.addEventListener('message', e => {
    let data;
    try { data = JSON.parse(e.data.toString()); } catch { return; }
    if (data.id && pending.has(data.id)) {
      const { res, rej } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) rej(new Error(data.error.message)); else res(data.result);
    } else if (data.method && eventCb) {
      eventCb(data.method, data.params);
    }
  });
  ws.addEventListener('error', () => drop(new Error('CDP WebSocket error')));
  const handle = {
    send(method, params = {}) {
      const id = ++msgId;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((res, rej) => pending.set(id, { res, rej }));
    },
    onEvent(cb) { eventCb = cb; },
    onClose(cb) { if (closed) cb(closeErr); else closeCb = cb; },
    close() { try { ws.close(); } catch {} },
  };
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(handle));
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket error')));
  });
}

// A channel is one CDP connection as message objects: send, onMessage (every listener sees
// every message), onClose, nextId (the connection's one id space, shared by all senders),
// close, closed.
function makeChannel(write, end, id = 0) {
  const subs = new Set(), closeCbs = new Set();
  let closed = false, err = null;
  const channel = {
    send: (m) => { if (!closed) write(m); },
    onMessage: (cb) => { subs.add(cb); },
    onClose: (cb) => { if (closed) cb(err); else closeCbs.add(cb); },
    nextId: () => ++id,
    close: () => end(),
    get closed() { return closed; },
  };
  const emit = (m) => { for (const cb of [...subs]) cb(m); };
  const emitText = (text) => { let m; try { m = JSON.parse(text); } catch { return; } emit(m); };
  const fail = (e) => { if (closed) return; closed = true; err = e; for (const cb of closeCbs) cb(e); };
  return { channel, emit, emitText, fail };
}

/** --remote-debugging-pipe framing: JSON + \0 each way. Writes wait for 'drain'. */
export function createPipeChannel({ writable, readable }) {
  const queue = [];
  let blocked = false;
  const write = (text) => {
    if (blocked) { queue.push(text); return; }
    if (!writable.write(text + '\0')) { blocked = true; writable.once('drain', () => { blocked = false; while (queue.length && !blocked) write(queue.shift()); }); }
  };
  const { channel, emitText, fail } = makeChannel((m) => write(JSON.stringify(m)), () => { try { writable.end(); } catch {} });
  let buf = Buffer.alloc(0);
  readable.on('data', (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    let i;
    while ((i = buf.indexOf(0)) !== -1) {
      const frame = buf.subarray(0, i);
      buf = buf.subarray(i + 1);
      if (frame.length) emitText(frame.toString('utf8'));
    }
  });
  readable.on('end', () => fail(new Error('CDP pipe closed (Chrome exited)')));
  readable.on('close', () => fail(new Error('CDP pipe closed (Chrome exited)')));
  readable.on('error', (e) => fail(new Error(`CDP pipe error: ${e?.message ?? e}`)));
  return channel;
}

/** One OPEN WebSocket (a browser endpoint, or a being's /being link) as a channel. */
export function createWsChannel(ws) {
  const { channel, emitText, fail } = makeChannel((m) => ws.send(JSON.stringify(m)), () => { try { ws.close(); } catch {} });
  ws.addEventListener('message', (e) => emitText(String(e.data)));
  ws.addEventListener('close', () => fail(new Error('CDP WebSocket closed')));
  ws.addEventListener('error', () => fail(new Error('CDP WebSocket error')));
  return channel;
}

/** The default transport. Stateless: the host is resolved on each call. */
export function createPortTransport() {
  return {
    isRunning: async () => {
      try { await fetchJson('/json/version'); return true; } catch { return false; }
    },
    listTargets: async () => fetchJson('/json'),
    openBrowserSession: async () => {
      const v = await fetchJson('/json/version');
      return openWsSession(v.webSocketDebuggerUrl);
    },
    openTargetSession: async (targetId) => {
      const tab = (await fetchJson('/json'))
        .filter(t => t.type === 'page')
        .find(t => t.id === targetId);
      if (!tab) throw new Error(`No tab with targetId "${targetId}" — opened then closed?`);
      return openWsSession(tab.webSocketDebuggerUrl);
    },
  };
}

// Pipe mode: JSON followed by \0 each way, over the fds 3 (to Chrome) and 4 (from Chrome). No
// /json HTTP: targets are found and addressed through the Target domain (flat sessionIds).
// The S1 daemon (src/chrome-host.mjs) holds each group Chrome's fds; the spine reaches them
// through createHostChannel.

/** A group Chrome's connection held by the daemon, over the spine's IPC. Ids start from a
 *  time base so a restarted spine does not reuse one the last still has in flight there. */
export function createHostChannel(write) {
  return makeChannel(write, () => {}, Date.now() % 2 ** 30);
}

// Events route by sessionId; one with none is browser-scope.
export function createChannelTransport(channel) {
  const pending = new Map();          // id → { resolve, reject }
  const sessions = new Map();         // sessionId → target-session internals
  const browserCloseCbs = new Set();  // browser-session onClose callbacks
  const browserEventCbs = new Set();  // browser-scope event callbacks
  let closeErr = null;

  channel.onClose((err) => {
    closeErr = err;
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
    for (const s of sessions.values()) s.drop(err);
    for (const cb of browserCloseCbs) cb(err);
  });

  channel.onMessage((msg) => {
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      return;
    }
    if (msg.method) {
      if (msg.sessionId) sessions.get(msg.sessionId)?.emit(msg.method, msg.params);
      else for (const cb of browserEventCbs) cb(msg.method, msg.params);
    }
  });

  const rawSend = (message) => {
    if (channel.closed) return Promise.reject(closeErr ?? new Error('CDP pipe closed'));
    const id = channel.nextId();
    // Register before writing: an in-memory peer answers synchronously.
    const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    channel.send({ ...message, id });
    return p;
  };

  return {
    channel: async () => channel,
    // Live until the pipe ends; no round-trip needed.
    isRunning: async () => !channel.closed,
    listTargets: async () => {
      const r = await rawSend({ method: 'Target.getTargets' });
      // Same shape as the port path's /json entries.
      return (r?.targetInfos ?? []).map(t => ({ id: t.targetId, type: t.type, url: t.url, title: t.title }));
    },
    openBrowserSession: async () => {
      let eventCb = null;
      let closeCb = null;
      const browserCb = (err) => { if (closeCb) closeCb(err); };
      return {
        send: (method, params = {}) => rawSend({ method, params }),
        onEvent(cb) { if (eventCb) browserEventCbs.delete(eventCb); eventCb = cb; browserEventCbs.add(cb); },
        onClose(cb) { if (channel.closed) { cb(closeErr); return; } closeCb = cb; browserCloseCbs.add(browserCb); },
        close() { if (eventCb) browserEventCbs.delete(eventCb); browserCloseCbs.delete(browserCb); },
      };
    },
    openTargetSession: async (targetId) => {
      const r = await rawSend({ method: 'Target.attachToTarget', params: { targetId, flatten: true } });
      const sessionId = r.sessionId;
      let eventCb = null;
      let closeCb = null;
      const internals = {
        emit: (m, p) => { if (eventCb) eventCb(m, p); },
        drop: (err) => { if (closeCb) closeCb(err); },
      };
      sessions.set(sessionId, internals);
      return {
        send: (method, params = {}) => rawSend({ sessionId, method, params }),
        onEvent(cb) { eventCb = cb; },
        onClose(cb) { if (channel.closed) cb(closeErr); else closeCb = cb; },
        close() {
          sessions.delete(sessionId);
          if (!channel.closed) rawSend({ method: 'Target.detachFromTarget', params: { sessionId } }).catch(() => {});
        },
      };
    },
  };
}

// A being's link to its own chat's group Chrome, through the spine (src/spine/being-link.mjs).
// Node-only: the import is computed so the extension bundle does not follow it.
export async function createLinkTransport(env = process.env) {
  const { dialSpine } = await import(new URL('./ask-spine.mjs', import.meta.url).href);
  const r = await dialSpine({ env, ask: 'browser', action: 'cdp' });
  if (!r.result?.ok) throw new Error(r.line || `browser cdp REFUSED (${r.result.reason}) — ${r.result.detail}`);
  return createChannelTransport(createWsChannel(r.ws));
}

// Many clients on one group connection (spine side). Each client gets its own
// Target.attachToBrowserTarget session: a message with no sessionId is stamped with it (and
// stripped on the way back), ids are remapped, and a client may use only sessions it attached.
// guard(msg, url) sees every message, url being the page its session is on; a returned reason
// refuses the message, and it may rewrite msg.params in place. Closing a client detaches all
// its sessions.
export function createCdpMux(channel) {
  const calls = new Map();      // connection id → { resolve, reject } | { client, id, targetId }
  const owners = new Map();     // sessionId → client
  const targetOf = new Map();   // sessionId → targetId
  const urls = new Map();       // targetId → url
  let watch = null;
  const rpc = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = channel.nextId();
    calls.set(id, { resolve, reject });
    channel.send({ id, method, params, ...(sessionId ? { sessionId } : {}) });
  });
  const seen = (t) => { if (t?.targetId) urls.set(t.targetId, t.url ?? ''); };
  const detach = (sessionId, via) => channel.send({ id: channel.nextId(), method: 'Target.detachFromTarget', params: { sessionId }, ...(via ? { sessionId: via } : {}) });
  channel.onMessage((m) => {
    const call = m.id != null ? calls.get(m.id) : null;
    if (call) {
      calls.delete(m.id);
      if (call.resolve) return m.error ? call.reject(new Error(m.error.message)) : call.resolve(m.result);
      const sid = m.result?.sessionId;
      if (sid && call.client.closed) return detach(sid);
      if (sid) call.client.own(sid, call.targetId);
      return call.client.deliver({ ...m, id: call.id });
    }
    if (m.sessionId && m.sessionId === watch) {
      if (m.method === 'Target.targetDestroyed') urls.delete(m.params?.targetId); else seen(m.params?.targetInfo);
      return;
    }
    const client = owners.get(m.sessionId);
    if (!client) return;
    if (m.method === 'Target.attachedToTarget') { seen(m.params?.targetInfo); client.own(m.params?.sessionId, m.params?.targetInfo?.targetId); }
    if (m.method === 'Target.detachedFromTarget') { client.sessions.delete(m.params?.sessionId); owners.delete(m.params?.sessionId); targetOf.delete(m.params?.sessionId); }
    client.deliver(m);
  });
  channel.onClose((err) => {
    for (const c of calls.values()) c.reject?.(err);
    for (const c of new Set(owners.values())) c.close();
  });
  const ready = rpc('Target.attachToBrowserTarget')
    .then((r) => { watch = r.sessionId; return rpc('Target.setDiscoverTargets', { discover: true }, watch); });
  ready.catch(() => {});

  async function attach(sink, guard = null) {
    await ready;
    const { sessionId: root } = await rpc('Target.attachToBrowserTarget');
    const client = {
      sessions: new Set(),
      closed: false,
      own(sid, targetId) { if (!sid) return; client.sessions.add(sid); owners.set(sid, client); if (targetId) targetOf.set(sid, targetId); },
      deliver(m) {
        if (client.closed) return;
        if (m.sessionId === root) { m = { ...m }; delete m.sessionId; }
        sink.send(JSON.stringify(m));
      },
      close() {
        if (client.closed) return;
        client.closed = true;
        for (const s of client.sessions) { owners.delete(s); targetOf.delete(s); if (s !== root) detach(s, root); }
        detach(root);
        sink.end?.();
      },
    };
    client.own(root, '');
    return {
      send(text) {
        if (client.closed) return;
        let m = null;
        try { m = JSON.parse(text); } catch { /* refused below */ }
        const refuse = (why) => client.deliver({ id: m?.id ?? null, ...(m?.sessionId ? { sessionId: m.sessionId } : {}), error: { code: -32000, message: `refused by eGPT: ${why}` } });
        if (!m || typeof m.method !== 'string' || !Number.isInteger(m.id)) return refuse('not a CDP command');
        const sessionId = m.sessionId ?? root;
        if (!client.sessions.has(sessionId)) return refuse(`session ${sessionId} is not this client's`);
        const why = guard?.({ ...m, sessionId }, urls.get(targetOf.get(sessionId)) ?? '');
        if (why) return refuse(why);
        const id = channel.nextId();
        calls.set(id, { client, id: m.id, targetId: m.method === 'Target.attachToTarget' ? m.params?.targetId : undefined });
        channel.send({ ...m, id, sessionId });
      },
      close: () => client.close(),
    };
  }
  return { attach };
}

// The ops, whatever the transport.

/** Run `fn(send)` on a per-target session, then close it; `send(method, params)` resolves
 *  that command's result. */
async function withTabSession(transport, targetId, fn, timeoutMs = 5000) {
  const session = await transport.openTargetSession(targetId);
  return new Promise((resolve, reject) => {
    let settled = false;
    const tmo = setTimeout(() => finish(reject, new Error('CDP session timeout')), timeoutMs);
    function finish(cb, arg) { if (settled) return; settled = true; clearTimeout(tmo); session.close(); cb(arg); }
    session.onClose(() => finish(reject, new Error('CDP WebSocket error')));
    (async () => {
      try { const out = await fn(session.send); finish(resolve, out); }
      catch (err) { finish(reject, err); }
    })();
  });
}

/**
 * Inject text into a tab, submit, and poll the DOM until the streamed reply stabilizes.
 * The brain-specific knowledge is in the two scripts.
 */
function _streamFromTab(transport, {
  targetId,
  injectScript,
  pollScript,
  onUpdate,
  timeoutMs = 180000,
  // A reply whose message is on the page (still reasoning or still writing) is waited for,
  // timeoutMs at a time, up to this cap; then the text so far is kept and logged. A send that
  // never produced a message fails at timeoutMs.
  reasoningCapMs = 900000,
  // Fallbacks for a page that reports a "finished" marker (`copyShown`, chatgpt-cdp) but never
  // shows it. Minutes, because ChatGPT pauses mid-answer for tens of seconds to search or run
  // code. Quiet = no text change and nothing streaming; stuck = no text change while the stop
  // signal still shows.
  quietFallbackMs = 120000,
  stuckFallbackMs = 300000,
  // (replyId) => a page expression resolving { text } with the reply's source (chatgpt-cdp.mjs
  // copyScript). Run once when the reply is done; failing that, the rendered text is the reply.
  copyScript = null,
  onLog = () => {},
}) {
  return new Promise((resolve, reject) => {
    let session = null;
    let pollHandle = null, timeoutHandle = null;
    let settled = false;

    const cleanup = () => {
      if (pollHandle) clearInterval(pollHandle);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      try { session?.close(); } catch {}
    };
    const fail = err => { if (!settled) { settled = true; cleanup(); reject(err); } };
    const done = text => { if (!settled) { settled = true; cleanup(); resolve(text); } };

    (async () => {
      try { session = await transport.openTargetSession(targetId); }
      catch (e) { return reject(e); }
      session.onClose(() => fail(new Error('CDP WebSocket error')));
      const cdp = (method, params = {}) => session.send(method, params);

      try {
        const initial = await cdp('Runtime.evaluate', { expression: pollScript, returnByValue: true });
        const initialId = initial?.result?.value?.id ?? null;
        // No message already on the page before the send is the reply: the previous answer can
        // be the last one again for a moment. A poll that reports `ids` names them all.
        const before = new Set([...(initial?.result?.value?.ids ?? []), ...(initialId ? [initialId] : [])]);

        const sent = await cdp('Runtime.evaluate', { expression: injectScript, returnByValue: true });
        if (!sent?.result?.value) {
          return fail(new Error('Inject script returned falsy — the composer was not found, or the tab is still answering (its Stop control is showing), so nothing was sent.'));
        }

        let lastText = '';
        let lastChangeAt = Date.now();
        let textStable = 0;
        let noStreamingCount = 0;
        let sawNew = false;
        let replyId = null;
        let pollErrs = 0;
        let finishing = false;
        const pollStartMs = Date.now();
        // The poll reads the rendering; copyScript reads the reply's source, so the reply is
        // verbatim. Polling stops first so no tick lands mid-copy; if the copy fails, the
        // rendered text is kept and the log says why.
        const finish = async (rendered) => {
          if (finishing || settled) return;
          finishing = true;
          if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
          let text = rendered;
          if (typeof copyScript === 'function' && replyId) {
            try {
              const r = await Promise.race([
                cdp('Runtime.evaluate', { expression: copyScript(replyId), awaitPromise: true, returnByValue: true, userGesture: true }),
                new Promise((_, rej) => setTimeout(() => rej(new Error('no answer within 2.5s')), 2500)),
              ]);
              const v = r?.result?.value;
              if (typeof v?.text === 'string' && v.text.trim()) text = v.text;
              else onLog(`reply ${replyId}: not verbatim, kept the rendered text - ${v?.error ?? 'the copy gave nothing'}`);
            } catch (e) {
              onLog(`reply ${replyId}: not verbatim, kept the rendered text - ${e?.message ?? e}`);
            }
          }
          done(text);
        };
        // Text held ~1s. With no finished marker (claude-cdp) this plus no-streaming is the
        // rule; it rides out pauses while latex or code renders.
        const STABLE_TICKS = 4;
        // No finished marker only: finalize if text is stable 5s after at least 10s of polling,
        // because a broken stop-button selector (unknown locale, overmatch) would hang forever.
        const TEXT_STALE_FALLBACK_TICKS = 20; // 5s at 250ms/tick
        const MIN_POLL_MS = 10000;

        pollHandle = setInterval(async () => {
          try {
            const r = await cdp('Runtime.evaluate', { expression: pollScript, returnByValue: true });
            pollErrs = 0;
            const v = r?.result?.value;
            if (!v || finishing) return;
            // Only a message not on the page before the send can be the reply; a tick without
            // one moves no counter. The newest new message wins (reasoning block, then answer).
            if (!v.id || before.has(v.id)) return;
            sawNew = true;
            replyId = v.id;
            if (v.text !== lastText) {
              lastText = v.text;
              lastChangeAt = Date.now();
              onUpdate(lastText);
              textStable = 0;
            } else if (lastText) {
              textStable++;
            }
            if (!v.streaming) noStreamingCount++;
            else noStreamingCount = 0;
            // With a finished marker (chatgpt-cdp `copyShown`), done when it shows and the text
            // has held ~1s (it can show before the last words land). Pauses and the stop button
            // end nothing; a page that never shows it ends on the minute-scale fallbacks.
            if ('copyShown' in v) {
              if (v.copyShown && textStable >= STABLE_TICKS && lastText) { finish(lastText); return; }
              const still = Date.now() - lastChangeAt;
              if (lastText && !v.streaming && still >= quietFallbackMs) {
                onLog(`reply ${replyId}: done without its finished marker - no change and nothing streaming for ${Math.round(still / 1000)}s`);
                finish(lastText);
              } else if (lastText && still >= stuckFallbackMs) {
                onLog(`reply ${replyId}: done without its finished marker - no change for ${Math.round(still / 1000)}s while the stop signal still showed`);
                finish(lastText);
              }
              return;
            }
            // No marker (claude-cdp): the two signals.
            if (noStreamingCount >= STABLE_TICKS && textStable >= STABLE_TICKS && lastText) {
              finish(lastText);
              return;
            }
            // Stable a long time despite the streaming flag: the selector is misbehaving.
            if (textStable >= TEXT_STALE_FALLBACK_TICKS &&
                lastText &&
                (Date.now() - pollStartMs) >= MIN_POLL_MS) {
              finish(lastText);
            }
          } catch {
            pollErrs++;
            if (pollErrs > 5) fail(new Error('Repeated poll failures'));
          }
        }, 250);

        const onTimeout = () => {
          if (finishing || settled) return;
          const left = reasoningCapMs - (Date.now() - pollStartMs);
          if (sawNew && left > 0) { timeoutHandle = setTimeout(onTimeout, Math.min(timeoutMs, left)); return; }
          if (lastText) {
            onLog(`reply ${replyId}: not finished after ${Math.round((Date.now() - pollStartMs) / 1000)}s - kept the text so far, which may be incomplete`);
            return finish(lastText);
          }
          fail(new Error(sawNew
            ? `Timed out waiting for response: the reply was still reasoning after ${Math.round((Date.now() - pollStartMs) / 1000)}s`
            : `Timed out waiting for response (${timeoutMs}ms)`));
        };
        timeoutHandle = setTimeout(onTimeout, timeoutMs);
      } catch (e) {
        fail(e);
      }
    })();
  });
}

/** The CDP ops bound to a transport. */
export function createCdpClient(transport) {
  const client = {
    channel: () => transport.channel(),
    isRunning: () => transport.isRunning(),

    listTabs: async (filterRegex = null) => {
      const all = await transport.listTargets();
      return all
        .filter(t => t.type === 'page')
        .filter(t => !filterRegex || filterRegex.test(t.url));
    },

    findTab: async (targetId) => {
      const tabs = await client.listTabs();
      return tabs.find(t => t.id === targetId);
    },

    openTab: async (url) => {
      const s = await transport.openBrowserSession();
      try {
        const r = await withDeadline(s.send('Target.createTarget', { url }), 10000, 'Timed out opening tab');
        return r.targetId;
      } finally { s.close(); }
    },

    /** Close a tab by its CDP targetId. Best-effort. */
    closeTab: async (targetId) => {
      const s = await transport.openBrowserSession();
      try { await withDeadline(s.send('Target.closeTarget', { targetId }), 2000); } catch {} finally { s.close(); }
    },

    closeBrowser: async () => {
      if (!(await client.isRunning())) throw new Error('Brain is not running');
      const s = await transport.openBrowserSession();
      try { await withDeadline(s.send('Browser.close'), 3000); } catch {} finally { s.close(); }
      // wait until the browser stops answering
      for (let i = 0; i < 10; i++) {
        if (!(await client.isRunning())) return;
        await delay(250);
      }
    },

    /**
     * Focus a tab and its Chrome window. Two calls: Target.activateTarget selects the tab but
     * does not reliably raise the OS window, so Page.bringToFront follows. Best-effort: silent
     * if Chrome is unreachable or the target is gone.
     */
    activateTarget: async (targetId) => {
      if (!targetId) return;
      if (!(await client.isRunning())) return;
      // Selects the tab.
      try {
        const s = await transport.openBrowserSession();
        try { await withDeadline(s.send('Target.activateTarget', { targetId }), 1500); } catch {} finally { s.close(); }
      } catch {}
      // Raises the window.
      try {
        const s = await transport.openTargetSession(targetId);
        try { await withDeadline(s.send('Page.bringToFront'), 1500); } catch {} finally { s.close(); }
      } catch {}
    },

    /** Run pollScript once on a tab and return its .text (used by /refresh). */
    peekTab: (targetId, pollScript) =>
      withTabSession(transport, targetId, async (send) => {
        const r = await send('Runtime.evaluate', { expression: pollScript, returnByValue: true });
        return r?.result?.value?.text ?? '';
      }),

    /** Evaluate `expression` in a tab and return the whole value. */
    evaluate: (targetId, expression, { awaitPromise = false, userGesture = false } = {}) =>
      withTabSession(transport, targetId, async (send) => {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture });
        return r?.result?.value ?? null;
      }),

    /**
     * A trusted left click at viewport (x, y). A CDP Input event carries user activation, which
     * Chrome needs to commit an autofilled credential on the submit.
     */
    dispatchClick: (targetId, x, y) =>
      withTabSession(transport, targetId, async (send) => {
        const base = { x, y, button: 'left' };
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base, clickCount: 0 });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, clickCount: 1 });
        return true;
      }),

    /** Screenshot a tab as base64 data. */
    captureScreenshot: (targetId, { format = 'png' } = {}) =>
      withTabSession(transport, targetId, async (send) => {
        const r = await send('Page.captureScreenshot', { format });
        return r?.data ?? null;
      }),

    streamFromTab: (opts) => _streamFromTab(transport, opts),
  };
  return client;
}

// The named exports use one default client on the port transport.
const _default = createCdpClient(createPortTransport());

export const isRunning = (...a) => _default.isRunning(...a);
export const listTabs = (...a) => _default.listTabs(...a);
export const findTab = (...a) => _default.findTab(...a);
export const openTab = (...a) => _default.openTab(...a);
export const closeTab = (...a) => _default.closeTab(...a);
export const closeBrowser = (...a) => _default.closeBrowser(...a);
export const activateTarget = (...a) => _default.activateTarget(...a);
export const peekTab = (...a) => _default.peekTab(...a);
export const evaluate = (...a) => _default.evaluate(...a);
export const dispatchClick = (...a) => _default.dispatchClick(...a);
export const captureScreenshot = (...a) => _default.captureScreenshot(...a);
export const streamFromTab = (...a) => _default.streamFromTab(...a);
