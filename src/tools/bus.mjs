// Node-side helpers for the CDP control-plane bus: one tab in the brain Chrome serving bus.html.
// Both surfaces (shell and extension) attach to it, read events from Runtime.consoleAPICalled
// ('egpt-bus') and write with window.bus.post(ev). It carries short control events only; long
// content stays in conversation.md and Telegram.

import * as cdp from './cdp.mjs';
import { signEvent, verifyEvent, generateKey, keyFromString } from './bus-sign.mjs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { EGPT_HOME } from '../egpt-home.mjs';   // profile-aware: EGPT_HOME selects the node

export const BUS_PATH = '/bus.html';

// With a key set (setBusKey), outgoing events are HMAC-signed and incoming ones with an invalid
// signature are dropped; unsigned events pass.
let _busKeyBytes = null;
let _onInvalidSig = null;       // override hook for tests/diagnostics
export function setBusKey(b64OrNull) {
  _busKeyBytes = b64OrNull ? keyFromString(b64OrNull) : null;
}
export function getBusKey() { return _busKeyBytes; }
export function setBusInvalidSigHandler(fn) { _onInvalidSig = fn; }

// The shell-side key file, outside the source tree.
export const DEFAULT_KEY_PATH = path.join(EGPT_HOME, 'config', 'bus.key');

// The bus key, from $EGPT_BUS_KEY, else keyPath, else generated and written there. Returns
// base64url; the caller still calls setBusKey().
export async function loadOrCreateBusKey({ keyPath = DEFAULT_KEY_PATH } = {}) {
  const envKey = (process.env?.EGPT_BUS_KEY ?? '').trim();
  if (envKey) return envKey;
  try {
    const raw = await fs.readFile(keyPath, 'utf8');
    const trimmed = raw.trim();
    if (trimmed) return trimmed;
  } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); /* missing — fall through to generate */ }
  const fresh = await generateKey();
  try {
    await fs.mkdir(path.dirname(keyPath), { recursive: true });
    await fs.writeFile(keyPath, fresh + '\n', { mode: 0o600 });
  } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); /* persist best-effort; in-memory still works */ }
  return fresh;
}

// Set the key in the extension's chrome.storage.local from the bus tab (an extension page).
// Returns 'set' | 'replaced' | 'unchanged'. Needs CDP access, the same trust boundary signing
// defends, so this pairing adds no attack.
export async function pairBusKeyToExtension(targetId, busKeyString) {
  if (!busKeyString) throw new Error('pairBusKeyToExtension: empty key');
  const safe = JSON.stringify(String(busKeyString));
  const expr = `(async () => {
    try {
      if (!globalThis.chrome?.storage?.local) return { state: 'no-storage' };
      const got = await chrome.storage.local.get('bus_key');
      const current = got?.bus_key ?? null;
      if (current === ${safe}) return { state: 'unchanged' };
      await chrome.storage.local.set({ bus_key: ${safe} });
      return { state: current ? 'replaced' : 'set' };
    } catch (e) {
      return { state: 'error', error: e && e.message ? e.message : String(e) };
    }
  })()`;
  const tab = await cdp.findTab(targetId);
  if (!tab) throw new Error(`pairBusKeyToExtension: bus tab ${(targetId ?? '?').slice(0, 8)}… not found`);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    const tmo = setTimeout(() => { try { ws.close(); } catch {} ; reject(new Error('pair timeout')); }, 5000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate',
        params: { expression: expr, returnByValue: true, awaitPromise: true },
      }));
    });
    ws.addEventListener('message', (e) => {
      let data;
      try { data = JSON.parse(e.data.toString()); } catch { return; }
      if (data.id === 1) {
        clearTimeout(tmo);
        try { ws.close(); } catch {}
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result?.result?.value ?? { state: 'unknown' });
      }
    });
    ws.addEventListener('error', () => { clearTimeout(tmo); reject(new Error('pair WS error')); });
  });
}
function _logInvalid(ev, where) {
  if (_onInvalidSig) {
    try { _onInvalidSig(ev, where); } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); }
  } else {
    try { console.warn(`[bus-sign] dropped event with invalid signature (${where}): ${(ev?.type ?? '?')}`); } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); }
  }
}

// cdp-proxy serves the bus page unauthenticated (auth is at CDP attach), so strip any token
// suffix from cdpHost() and both surfaces get the same URL.
export async function busUrl() {
  const host = (await cdp.cdpHost()).split('/')[0];
  return `http://${host}${BUS_PATH}`;
}

// Match the bus tab without depending on the querystring.
function isBusUrl(url) {
  if (!url) return false;
  return url.endsWith(BUS_PATH) || url.includes(`${BUS_PATH}?`) || url.includes(`${BUS_PATH}#`);
}

// Find a bus tab, opening one if none. Returns { targetId, url, opened }. The extension passes
// openUrl (its own bus.html); the shell uses the proxy's.
export async function findOrOpenBusTab({ open = true, openUrl = null } = {}) {
  const tabs = await cdp.listTabs();
  const found = tabs.find(t => isBusUrl(t.url));
  if (found) return { targetId: found.id, url: found.url, opened: false };
  if (!open) return null;
  const url = openUrl ?? await busUrl();
  const targetId = await cdp.openTab(url);
  return { targetId, url, opened: true };
}

async function evaluateOnTab(targetId, expression) {
  const tab = await cdp.findTab(targetId);
  if (!tab) throw new Error(`bus tab ${(targetId ?? '?').slice(0, 8)}… not found`);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    const tmo = setTimeout(() => { try { ws.close(); } catch {} ; reject(new Error('bus post timeout')); }, 5000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    ws.addEventListener('message', e => {
      let data;
      try { data = JSON.parse(e.data.toString()); } catch { return; }
      if (data.id === 1) {
        clearTimeout(tmo);
        try { ws.close(); } catch {}
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result?.result?.value);
      }
    });
    ws.addEventListener('error', () => { clearTimeout(tmo); reject(new Error('bus post WS error')); });
  });
}

/** Post a control event to the bus tab. Resolves when the page acknowledges. */
export async function postEvent(targetId, event) {
  // Signed when a key is set.
  const toSend = _busKeyBytes ? await signEvent(event ?? {}, _busKeyBytes) : (event ?? {});
  const safe = JSON.stringify(toSend);
  // Retry in-page until bus.html has created window.bus.
  const expr = `(function(ev){
    if (window.bus && window.bus.post) return window.bus.post(ev);
    var attempts = 0;
    var iv = setInterval(function(){
      if (window.bus && window.bus.post) { clearInterval(iv); window.bus.post(ev); }
      else if (++attempts > 20) clearInterval(iv);
    }, 100);
    return null;
  })(${safe})`;
  return evaluateOnTab(targetId, expr);
}

/**
 * Subscribe to events posted to the bus tab, seen through Runtime.consoleAPICalled. Returns
 * { stop }. Unless `replay: false`, events of the last `replaySinceMs` (default 5 min) are read
 * from window.bus.getEvents and dispatched before the promise resolves.
 */
export async function subscribeBusEvents(targetId, onEvent, opts = {}) {
  const { replay = true, replaySinceMs = 5 * 60 * 1000, onClose = null } = opts;
  const tab = await cdp.findTab(targetId);
  if (!tab) throw new Error(`bus tab ${(targetId ?? '?').slice(0, 8)}… not found`);
  // Runtime.enable replays the page's console buffer, so drop events older than the subscribe
  // time (less 1s grace). The opt-in replay uses Runtime.evaluate, which this does not filter.
  const subscribedAt = Date.now() - 1000;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    let nextId = 0;
    let stopped = false;
    let resolved = false;
    const ENABLE_ID = 1;
    const REPLAY_ID = 2;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      try { ws.close(); } catch {}
    };

    const finishSubscribe = () => {
      if (resolved) return;
      resolved = true;
      resolve({ stop });
    };

    ws.addEventListener('open', () => {
      nextId = ENABLE_ID;
      ws.send(JSON.stringify({ id: ENABLE_ID, method: 'Runtime.enable' }));
    });

    ws.addEventListener('message', e => {
      let data;
      try { data = JSON.parse(e.data.toString()); } catch { return; }

      // Runtime.enable ack: request replay, or finish.
      if (data.id === ENABLE_ID) {
        if (!replay) { finishSubscribe(); return; }
        const since = Date.now() - replaySinceMs;
        nextId = REPLAY_ID;
        ws.send(JSON.stringify({
          id: REPLAY_ID,
          method: 'Runtime.evaluate',
          params: {
            expression: `JSON.stringify(window.bus?.getEvents?.(${since}) || [])`,
            returnByValue: true,
          },
        }));
        return;
      }

      // Replay response: dispatched in order before the subscribe completes.
      if (data.id === REPLAY_ID) {
        (async () => {
          try {
            const json = data.result?.result?.value;
            const past = JSON.parse(json ?? '[]');
            for (const ev of past) {
              if (!ev || typeof ev !== 'object') continue;
              if (_busKeyBytes) {
                const result = await verifyEvent(ev, _busKeyBytes);
                if (result === 'invalid') { _logInvalid(ev, 'replay'); continue; }
                // 'missing' is permissive — pass through (peers may not yet sign)
              }
              try { onEvent({ ...ev, _replayed: true }); }
              catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); /* per-event errors don't abort replay */ }
            }
          } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); /* malformed replay payload — give up on replay */ }
          finishSubscribe();
        })();
        return;
      }

      // Live events.
      if (data.method !== 'Runtime.consoleAPICalled') return;
      const cdpTs = data.params?.timestamp;
      if (typeof cdpTs === 'number' && cdpTs < subscribedAt) return;
      const args = data.params?.args ?? [];
      if (args[0]?.value !== 'egpt-bus') return;
      const raw = args[1]?.value;
      if (typeof raw !== 'string') return;
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (e) { console.error(`!! bus.mjs JSON.parse: ${e?.message ?? e}`); return; /* malformed event; ignore */ }
      if (_busKeyBytes) {
        // Verify without blocking, preserving order with a serial chain.
        (async () => {
          const result = await verifyEvent(parsed, _busKeyBytes);
          if (result === 'invalid') { _logInvalid(parsed, 'live'); return; }
          try { onEvent(parsed); } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); }
        })();
      } else {
        try { onEvent(parsed); } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); }
      }
    });

    ws.addEventListener('error', () => {
      if (!resolved) { resolved = true; reject(new Error('bus subscribe WS error')); }
      stop();
    });
    ws.addEventListener('close', () => {
      // Tell the host, so it can reconnect to a new bus tab; otherwise it believes it is still
      // attached.
      const wasAttached = !stopped;
      stopped = true;
      if (wasAttached && typeof onClose === 'function') {
        try { onClose(); } catch (e) { console.error(`!! bus.mjs:[catch] ${e?.message ?? e}`); }
      }
    });

    // Resolve even if the enable reply is reordered or the replay hangs.
    setTimeout(finishSubscribe, 1500);
  });
}
