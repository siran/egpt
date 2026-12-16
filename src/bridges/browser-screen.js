// The browser screen's page (served by browser-screen.mjs; __PREFIX__ is /screen/<token>). One WebSocket: JSON text
// both ways, and a binary jpeg right after each {t:'frame'}. A tap or a drag is sent as a FRACTION of the picture
// (the PC turns it into the tab's CSS pixels), so the size of the picture on this phone does not matter.
(() => {
  const PREFIX = '__PREFIX__';
  const $ = (id) => document.getElementById(id);
  const canvas = $('view'), ctx = canvas.getContext('2d'), stage = $('stage'), statusEl = $('status');
  let ws = null, retry = 0, ended = false, pending = null, drawing = false, latest = null, statusTimer = null;

  const say = (text, ms = 0) => {
    statusEl.textContent = text; statusEl.style.display = text ? 'block' : 'none';
    clearTimeout(statusTimer);
    if (ms) statusTimer = setTimeout(() => say(''), ms);
  };
  const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  function connect() {
    if (ended) return;
    const url = new URL(`${PREFIX}/ws`, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { retry = 0; say('connected', 1500); };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') { latest = e.data; paint(); return; }
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'frame') pending = m;
      else if (m.t === 'tabs') showTabs(m);
      else if (m.t === 'tab') { $('tabs').classList.remove('on'); }
      else if (m.t === 'status') say(m.text, 6000);
      else if (m.t === 'ended') { ended = true; say(`closed: ${m.reason || 'ended'}`); }
      else if (m.t === 'hello') say(`${m.group} browser`, 1500);
    };
    ws.onclose = () => {
      if (ended) return;
      say('reconnecting…');
      setTimeout(connect, Math.min(5000, 500 * 2 ** retry++));
    };
  }

  // Frames arrive faster than they can be drawn: only the last one is.
  async function paint() {
    if (drawing || !latest) return;
    drawing = true;
    try {
      while (latest) {
        const buf = latest; latest = null;
        const bmp = await createImageBitmap(new Blob([buf], { type: 'image/jpeg' }));
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
        ctx.drawImage(bmp, 0, 0);
        bmp.close?.();
        if (statusEl.textContent === 'connected') say('');
      }
    } catch { /* a bad frame: the next one */ } finally { drawing = false; }
  }

  // A point of the picture as fractions of it.
  const fracOf = (e) => {
    const r = canvas.getBoundingClientRect();
    return { fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height };
  };

  // One finger: a tap clicks, a drag scrolls. Two fingers belong to the browser (pinch-zoom of the picture).
  const touches = new Map();
  let g = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.target !== canvas) return;
    touches.set(e.pointerId, e);
    if (touches.size > 1) { g = null; return; }
    g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), moved: false, sent: 0 };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.moved && Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > 10) g.moved = true;
    if (!g.moved) return;
    const now = performance.now();
    if (now - g.sent < 30) return;
    const r = canvas.getBoundingClientRect();
    const f = fracOf(e);
    // the finger drags the page: finger up → the page scrolls down
    send({ t: 'wheel', fx: f.fx, fy: f.fy, fdx: -dx / r.width, fdy: -dy / r.height });
    g.x = e.clientX; g.y = e.clientY; g.sent = now;
  });
  const lift = (e) => {
    touches.delete(e.pointerId);
    if (!g || e.pointerId !== g.id) return;
    const tap = !g.moved && performance.now() - g.t0 < 600 && e.type === 'pointerup';
    if (tap) { const f = fracOf(e); send({ t: 'tap', fx: f.fx, fy: f.fy }); }
    g = null;
  };
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);
  // a mouse wheel (testing from a PC)
  stage.addEventListener('wheel', (e) => {
    if (e.target !== canvas) return;
    e.preventDefault();
    const r = canvas.getBoundingClientRect(), f = fracOf(e);
    send({ t: 'wheel', fx: f.fx, fy: f.fy, fdx: e.deltaX / r.width, fdy: e.deltaY / r.height });
  }, { passive: false });

  $('back').onclick = () => send({ t: 'back' });
  $('fwd').onclick = () => send({ t: 'forward' });
  $('reload').onclick = () => send({ t: 'reload' });
  $('addr').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const v = e.target.value.trim();
    if (v) { send({ t: 'nav', url: v }); e.target.blur(); }
  });
  $('tabsbtn').onclick = () => { const on = $('tabs').classList.toggle('on'); if (on) send({ t: 'tabs' }); };
  $('kbbtn').onclick = () => { const on = $('keys').classList.toggle('on'); if (on) $('txt').focus(); };
  $('end').onclick = () => { if (confirm('Close this link? The browser stays open on the PC.')) { send({ t: 'close' }); ended = true; } };
  const sendText = () => { const el = $('txt'); if (el.value) { send({ t: 'text', text: el.value }); el.value = ''; } };
  $('send').onclick = sendText;
  $('txt').addEventListener('keydown', (e) => { if (e.key === 'Enter') { sendText(); send({ t: 'key', key: 'Enter' }); e.preventDefault(); } });
  document.querySelectorAll('[data-key]').forEach((b) => { b.onclick = () => send({ t: 'key', key: b.dataset.key }); });

  function showTabs(m) {
    const box = $('tabs');
    box.textContent = '';
    for (const t of m.tabs) {
      const b = document.createElement('button');
      b.className = `tab${t.id === m.current ? ' cur' : ''}`;
      const title = document.createElement('b'); title.textContent = t.title || t.url || '(untitled)';
      const url = document.createElement('small'); url.textContent = t.url;
      b.append(title, url);
      b.onclick = () => send({ t: 'tab', id: t.id });
      box.append(b);
    }
    const n = document.createElement('button');
    n.className = 'tab'; n.textContent = '+ new tab';
    n.onclick = () => send({ t: 'newtab' });
    box.append(n);
    const cur = m.tabs.find((t) => t.id === m.current);
    if (cur && document.activeElement !== $('addr')) $('addr').value = cur.url;
  }

  setInterval(() => send({ t: 'ping' }), 25000);
  connect();
})();
