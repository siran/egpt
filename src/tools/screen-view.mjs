// src/tools/screen-view.mjs — ONE VIEWER of a group Chrome's active tab: its pixels out (CDP Page.startScreencast) and
// a phone's taps, drags and keys in (Input.dispatchMouseEvent / insertText / dispatchKeyEvent), over the spine's own
// connection to that Chrome (a transport on the group's channel, cdp.mjs createChannelTransport — the mechanism
// being-link's mux uses; no debugging port). The page itself and its auth are src/bridges/browser-screen.mjs.
//
// Coordinates: the page sends where it was touched as a FRACTION of the picture (fx, fy ∈ 0..1), so the picture's
// size on the phone, the jpeg's size (maxWidth, devicePixelRatio) and pinch-zoom never matter. A fraction becomes CSS
// pixels of the tab's viewport — what Input.dispatchMouseEvent takes — by the page's innerWidth/innerHeight (which follow browser zoom),
// else by the frame's own metadata (deviceWidth/deviceHeight in DIP, offsetTop).

export const FRAME_OPTS = { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1600, everyNthFrame: 1 };
const METRICS_TTL_MS = 1000;
const POLL_MS = 2000;
const STEP_MS = 4000;   // a CDP call's deadline

// Keys the page may press, by the name it sends: the DOM key, code and Windows virtual key code Chrome wants.
export const KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Backspace: { code: 'Backspace', vk: 8 },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  Delete: { code: 'Delete', vk: 46 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
};

// The Input.dispatchKeyEvent params of one key press: down then up. null: not a key the page may press.
export function keyEvents(key) {
  const k = Object.hasOwn(KEYS, key) ? KEYS[key] : null;
  if (!k) return null;
  const base = { key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  return [
    { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) },
    { type: 'keyUp', ...base },
  ];
}

const frac = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);

// A touch on the picture → CSS pixels of the viewport, or null (not a point). css: { w, h } the viewport in CSS px
// (innerWidth/innerHeight); meta: the frame's metadata, the fallback.
export function mapPoint(meta, fx, fy, css = null) {
  const x = frac(fx), y = frac(fy);
  if (x == null || y == null) return null;
  if (css?.w > 0 && css?.h > 0) return { x: Math.round(x * css.w * 10) / 10, y: Math.round(y * css.h * 10) / 10 };
  if (!(meta?.deviceWidth > 0 && meta?.deviceHeight > 0)) return null;
  return { x: Math.round(x * meta.deviceWidth * 10) / 10, y: Math.round((y * meta.deviceHeight - (meta.offsetTop || 0)) * 10) / 10 };
}

// What the address bar typed becomes: an http(s) address, a bare host (https), or a search; else null. Never javascript:, file:,
// data:, chrome: … — the link holder drives the browser, not the files of the PC.
export function navigableUrl(input) {
  const s = String(input ?? '').trim();
  if (!s || s.length > 2048) return null;
  if (/^about:blank$/i.test(s)) return s.toLowerCase();
  if (/^https?:\/\//i.test(s)) { try { return new URL(s).href; } catch { return null; } }
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(s)) return null;   // some other scheme (host:port is not one)
  if (!/\s/.test(s) && (/^[^\s/]+\.[^\s/]+/.test(s) || /^localhost(?::\d+)?(?:[/?#]|$)/i.test(s))) { try { return new URL(`https://${s}`).href; } catch { return null; } }
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

const withDeadline = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })]).finally(() => clearTimeout(t));
};

/**
 * @param {object} o
 * @param {object} o.transport   createChannelTransport(channel) of the group's Chrome
 * @param {(m: object) => void} o.emit             a JSON message to the page: {t:'frame', …meta}, {t:'tabs'}, {t:'status'}, {t:'error'}
 * @param {(buf: Buffer, done: () => void) => void} o.emitFrame   the jpeg that follows its {t:'frame'}; done() when the page has taken it (the next frame is acked then)
 * @param {() => void} [o.onGone]   Chrome (or its connection) went away
 */
export function createScreenView({ transport, emit, emitFrame, onGone = () => {}, log = () => {}, timer = setInterval, untimer = clearInterval }) {
  let session = null, targetId = null, meta = null, closed = false, metrics = null, metricsAt = 0, chain = Promise.resolve(), poll = null, lastTabs = '';
  // Input in the order it arrived, one at a time; a failed one is logged and does not stop the next.
  const queued = (fn) => (chain = chain.then(fn).catch((e) => { log(`screen input: ${e?.message ?? e}`); }));
  const send = (method, params = {}) => withDeadline(session.send(method, params), STEP_MS, method);

  async function pages() { return (await transport.listTargets()).filter((t) => t.type === 'page'); }
  async function tabsMessage() {
    const list = await pages();
    return { t: 'tabs', current: targetId, tabs: list.map((x) => ({ id: x.id, title: String(x.title ?? '').slice(0, 120), url: String(x.url ?? '').slice(0, 300) })) };
  }

  // The tab that is showing now (visibilityState), else the first.
  async function pick(list) {
    for (const t of list) {
      let s = null;
      try {
        s = await transport.openTargetSession(t.id);
        const r = await withDeadline(s.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }), 1500, 'visibility');
        if (r?.result?.value === 'visible') return t.id;
      } catch { /* try the next */ } finally { try { s?.close(); } catch { /* gone */ } }
    }
    return list[0]?.id ?? null;
  }

  async function detach() {
    const s = session;
    session = null; metrics = null; meta = null;
    if (!s) return;
    try { await withDeadline(s.send('Page.stopScreencast'), 1500, 'stopScreencast'); } catch { /* the tab or Chrome is gone */ }
    try { s.close(); } catch { /* gone */ }
  }

  async function attach(id) {
    await detach();
    const s = await transport.openTargetSession(id);
    session = s; targetId = id;
    s.onEvent((method, p) => {
      if (s !== session || closed || method !== 'Page.screencastFrame') return;
      meta = p.metadata ?? null;
      const ack = () => { if (s === session && !closed) s.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {}); };
      emit({ t: 'frame', ...(meta ?? {}) });
      emitFrame(Buffer.from(p.data, 'base64'), ack);
    });
    s.onClose(() => { if (s === session && !closed) { session = null; onGone(); } });
    await send('Page.startScreencast', FRAME_OPTS);
    emit({ t: 'tab', id });
  }

  async function refreshTabs(force = false) {
    if (closed) return;
    const msg = await tabsMessage();
    const key = JSON.stringify(msg);
    if (force || key !== lastTabs) { lastTabs = key; emit(msg); }
    if (!msg.tabs.some((x) => x.id === targetId)) {   // the tab was closed: the first one left
      const next = msg.tabs[0]?.id;
      if (next) await attach(next); else emit({ t: 'status', text: 'no tab is open in this browser' });
    }
  }

  // The tab's viewport in CSS px as the picture shows it: window.innerWidth/innerHeight (scrollbars and browser zoom included, which is what
  // the frame covers — Page.getLayoutMetrics' visual viewport leaves the scrollbar out, so a tap would land a scrollbar's width off). A page
  // that cannot answer (some chrome: pages): the layout metrics, then the frame's own metadata.
  async function cssViewport(force = false, now = Date.now()) {
    if (!force && metrics && now - metricsAt < METRICS_TTL_MS) return metrics;
    metrics = null;
    try {
      const r = await send('Runtime.evaluate', { expression: '({ w: innerWidth, h: innerHeight })', returnByValue: true });
      const v = r?.result?.value;
      if (v?.w > 0 && v?.h > 0) metrics = { w: v.w, h: v.h };
    } catch { /* below */ }
    if (!metrics) {
      try {
        const r = await send('Page.getLayoutMetrics');
        const v = r?.cssVisualViewport ?? r?.visualViewport;
        if (v?.clientWidth > 0 && v?.clientHeight > 0) metrics = { w: v.clientWidth, h: v.clientHeight };
      } catch { /* the frame's metadata */ }
    }
    metricsAt = now;
    return metrics;
  }

  const mouse = (type, p, more = {}) => send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'none', ...more });

  const handlers = {
    async tap(m) {
      const p = mapPoint(meta, m.fx, m.fy, await cssViewport(true));
      if (!p) return;
      await mouse('mouseMoved', p);
      await mouse('mousePressed', p, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', p, { button: 'left', buttons: 0, clickCount: 1 });
    },
    async wheel(m) {   // fdx, fdy: the drag as fractions of the picture; the page scrolls the way a finger drags it
      const css = await cssViewport();
      const p = mapPoint(meta, m.fx, m.fy, css);
      const dx = Number(m.fdx), dy = Number(m.fdy);
      if (!p || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
      const w = css?.w ?? meta?.deviceWidth ?? 0, h = css?.h ?? meta?.deviceHeight ?? 0;
      await mouse('mouseWheel', p, { deltaX: Math.round(dx * w), deltaY: Math.round(dy * h) });
    },
    async text(m) {
      const text = String(m.text ?? '').slice(0, 4000);
      if (text) await send('Input.insertText', { text });
    },
    async key(m) {
      const evs = keyEvents(m.key);
      if (!evs) return;
      for (const e of evs) await send('Input.dispatchKeyEvent', e);
    },
    async nav(m) {
      const url = navigableUrl(m.url);
      if (!url) { emit({ t: 'status', text: 'that is not an address I will open (http, https, a host name or a search)' }); return; }
      await send('Page.navigate', { url });
    },
    async back() { await history(-1); },
    async forward() { await history(1); },
    async reload() { await send('Page.reload'); },
    async tab(m) {
      const list = await pages();
      if (!list.some((x) => x.id === m.id)) { await refreshTabs(true); return; }
      const s = await transport.openBrowserSession();
      try { await withDeadline(s.send('Target.activateTarget', { targetId: m.id }), 2000, 'activateTarget'); } finally { s.close(); }
      await attach(m.id);
      await refreshTabs(true);
    },
    async newtab() {
      const s = await transport.openBrowserSession();
      let id;
      try { id = (await withDeadline(s.send('Target.createTarget', { url: 'about:blank' }), 4000, 'createTarget')).targetId; } finally { s.close(); }
      await attach(id);
      await refreshTabs(true);
    },
    async tabs() { await refreshTabs(true); },
  };
  async function history(delta) {
    const h = await send('Page.getNavigationHistory');
    const e = h?.entries?.[(h?.currentIndex ?? 0) + delta];
    if (e) await send('Page.navigateToHistoryEntry', { entryId: e.id });
  }

  return {
    get targetId() { return targetId; },
    get meta() { return meta; },
    async start() {
      const list = await pages();
      if (!list.length) { emit({ t: 'status', text: 'no tab is open in this browser' }); }
      else await attach(await pick(list));
      await refreshTabs(true).catch(() => {});
      poll = timer(() => { if (!closed) refreshTabs().catch(() => {}); }, POLL_MS);
      poll.unref?.();
    },
    // One message from the page. Resolves when it has been done (or has failed: logged, and the page told).
    input(m) {
      const fn = Object.hasOwn(handlers, m?.t) ? handlers[m.t] : null;
      if (!fn || closed || (!session && !['tabs', 'tab', 'newtab'].includes(m.t))) return Promise.resolve();
      return queued(async () => { try { await fn(m); } catch (e) { emit({ t: 'status', text: `${m.t}: ${e?.message ?? e}` }); throw e; } });
    },
    // Stops the screencast and lets go of the tab.
    async close() {
      if (closed) return;
      closed = true;
      if (poll) untimer(poll);
      await detach();
    },
  };
}
