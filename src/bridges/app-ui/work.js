// work.js — background work. #/work: the node's (v0.7, GET /app/node/work), every task grouped by chat across surfaces,
// running first, live over /app/events?node_work=1 ({node_work}); its Heartbeats tab, #/heartbeats (GET
// /app/node/heartbeats): next run, last result, Pause/Resume, Run now. #/work/<chat id>: that chat's queue (v0.6), its
// work messages (GET /app/work).
import { api, BASE } from './api.js';
import { h, header, hhmm, dayKey, dayLabel, showError, refreshing } from './dom.js';

export const MARK = { running: '⚙️', done: '✓', failed: '✗', stopped: '⏹', ended: '◦' };
const when = (ts) => (dayKey(ts) === dayKey(Date.now()) ? hhmm(ts) : `${dayLabel(ts)} ${hhmm(ts)}`);
const chatHref = (id) => `#/chat/${encodeURIComponent(id)}`;
const tabs = (on) => h('nav', { class: 'tabs' },
  h('a', { class: on === 'work' ? 'tab on' : 'tab', href: '#/work' }, 'Work'),
  h('a', { class: on === 'heartbeats' ? 'tab on' : 'tab', href: '#/heartbeats' }, 'Heartbeats'));
// A chat card's title: the chat (an app chat links to it) and its surface.
const chatTitle = (chat) => [chat.surface === 'app' && chat.id ? h('a', { href: chatHref(chat.id) }, chat.title ?? chat.id) : (chat.title ?? chat.id ?? '?'), ' ', h('span', { class: 'surface' }, chat.surface ?? '?')];

// A list read from path() and kept live over /app/events (events: its query), the stream opened first, so what comes while
// the list is read comes over it (take: each event; put: the list); a stream the browser gave up on: read again later.
// Returns its stop.
function liveList(path, take, put, events = '') {
  let es = null, retry = null, fails = 0, gone = false;
  function connect() {
    es?.close();
    es = new EventSource(`${BASE}events${events}`);
    es.onopen = () => { fails = 0; };
    es.onmessage = (e) => take(JSON.parse(e.data));
    es.onerror = () => {
      if (es?.readyState !== EventSource.CLOSED) return;
      es = null;
      later();
    };
  }
  const later = () => { if (!gone) retry = setTimeout(load, Math.min(30_000, 1000 * 2 ** fails++)); };
  async function load() {
    if (gone) return;
    connect();
    try {
      const list = await api(path());
      if (!gone) put(list);
    } catch (e) {
      showError(e);
      es?.close();
      es = null;
      if (e.status !== 401) later();
    }
  }
  const onShow = () => { if (!document.hidden && !es && !gone) { clearTimeout(retry); load(); } };
  document.addEventListener('visibilitychange', onShow);
  load();
  return () => { gone = true; clearTimeout(retry); es?.close(); es = null; document.removeEventListener('visibilitychange', onShow); };
}

// One chat's work messages, newest first.
export function workView(only) {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' }, header('Background work', { back: chatHref(only) }), h('div', { class: 'scroll' }, body));
  const known = new Map();   // message id → { chat, message }
  let seq = 0;

  const add = ({ chat, message }) => {
    if (message?.kind !== 'work' || chat.id !== only) return;
    known.set(message.id, { chat, message });
    seq = Math.max(seq, message.seq);
  };
  const entry = (m) => h('div', { class: 'work' },
    h('div', { class: 'meta' }, `${MARK[m.work?.state] ?? '◦'} ${m.work?.state ?? 'work'} · ${when(m.ts)}`),
    h('div', { class: 'worktext' }, m.text));
  function draw() {
    const list = [...known.values()].sort((a, b) => b.message.seq - a.message.seq);
    body.replaceChildren(...(list.length
      ? [h('div', { class: 'card' }, h('h2', {}, h('a', { href: chatHref(only) }, `${list[0].chat.emoji || '•'} ${list[0].chat.title}`)), list.map((x) => entry(x.message)))]
      : [h('p', { class: 'muted pad' }, 'No background work.')]));
  }
  const stop = liveList(() => `work?since=${seq}`, (ev) => { if (ev.message?.kind !== 'work') return; add(ev); draw(); }, (list) => { for (const x of list) add(x); draw(); });
  return { el, dispose: stop };
}

// The node's work: grouped by chat, the chat with running work first; in each, running (newest first), then finished (latest first).
export function nodeWorkView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' }, header('Work', { back: '#/' }), tabs('work'), h('div', { class: 'scroll' }, body));
  const items = new Map();   // id → item
  // An item as known; a finished one is never taken back to running by a list read before it ended.
  const put = (x) => { const had = items.get(x.id); if (!(had && had.state !== 'running' && x.state === 'running')) items.set(x.id, x); };
  const order = (x) => (x.state === 'running' ? [0, -(x.started_ts ?? 0)] : [1, -(x.ended_ts ?? 0)]);
  const minutes = (x) => (x.state === 'running' && x.started_ts ? Math.floor((Date.now() - x.started_ts) / 60_000) : x.minutes ?? 0);
  const row = (x) => h('div', { class: 'work' },
    h('div', { class: 'worktext' }, `${MARK[x.state] ?? '◦'} ${x.title}`),
    h('div', { class: 'meta' }, [x.being, x.kind, x.state === 'running' ? null : `${x.state}${x.ended_ts ? ` ${when(x.ended_ts)}` : ''}`, `${minutes(x)} min`].filter(Boolean).join(' · ')));
  function draw() {
    const groups = new Map();
    for (const x of [...items.values()].sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1])) {
      const k = `${x.chat?.surface}\n${x.chat?.id}`;
      if (!groups.has(k)) groups.set(k, { chat: x.chat ?? {}, list: [] });
      groups.get(k).list.push(x);
    }
    body.replaceChildren(...(groups.size
      ? [...groups.values()].map(({ chat, list }) => h('div', { class: 'card' }, h('h2', {}, chatTitle(chat)), list.map(row)))
      : [h('p', { class: 'muted pad' }, 'No background work.')]));
  }
  const stop = liveList(() => 'node/work', (ev) => { if (!ev.node_work) return; put(ev.node_work); draw(); }, (list) => { list.forEach(put); draw(); }, '?node_work=1');
  const timer = setInterval(draw, 30_000);   // running minutes
  return { el, dispose() { stop(); clearInterval(timer); } };
}

// Every heartbeat, grouped by chat (the node's own first): its being, kind, schedule, next run, last result; Pause or
// Resume; Run now after a confirm.
export function heartbeatsView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' }, header('Heartbeats', { back: '#/' }), tabs('heartbeats'), h('div', { class: 'scroll' }, body));
  let beats = [], gone = false, busy = false;
  const took = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

  async function act(b, action) {
    if (busy || (action === 'run' && !window.confirm(`Run ${b.name} now?`))) return;
    busy = true;
    try {
      const next = await api(`node/heartbeats/${encodeURIComponent(b.id)}/${action}`, { method: 'POST' });
      if (!gone) { beats = beats.map((x) => (x.id === next.id ? next : x)); draw(); }
    } catch (e) { if (!gone) showError(e); }
    finally { busy = false; }
  }
  const row = (b) => h('div', { class: 'work beat' },
    h('div', { class: 'worktext' }, b.name, b.paused ? h('span', { class: 'tag' }, 'paused') : null, b.silent ? h('span', { class: 'tag' }, 'silent') : null, b.running ? h('span', { class: 'tag' }, 'running') : null),
    h('div', { class: 'meta' }, [b.being, b.kind, b.schedule].filter(Boolean).join(' · ')),
    h('div', { class: 'meta' }, `next: ${b.paused ? 'paused' : b.next_ts ? when(b.next_ts) : 'none'}`),
    h('div', { class: 'meta' }, b.last ? `last: ${b.last.ok ? '✓' : '✗'} ${when(b.last.ts)} · ${took(b.last.ms)}${b.last.summary ? ` · ${b.last.summary}` : ''}` : 'last: not run yet'),
    h('div', { class: 'acts' },
      h('button', { type: 'button', class: 'btn', onclick: () => act(b, b.paused ? 'resume' : 'pause') }, b.paused ? 'Resume' : 'Pause'),
      h('button', { type: 'button', class: 'btn', onclick: () => act(b, 'run') }, 'Run now')));
  function draw() {
    const groups = new Map([['node', { chat: null, list: [] }]]);
    for (const b of [...beats].sort((x, y) => x.name.localeCompare(y.name))) {
      const k = b.chat ? `${b.chat.surface}\n${b.chat.id ?? b.chat.title}` : 'node';
      if (!groups.has(k)) groups.set(k, { chat: b.chat, list: [] });
      groups.get(k).list.push(b);
    }
    const shown = [...groups.values()].filter((g) => g.list.length);
    body.replaceChildren(...(shown.length
      ? shown.map(({ chat, list }) => h('div', { class: 'card' }, h('h2', {}, chat ? chatTitle(chat) : 'Node'), list.map(row)))
      : [h('p', { class: 'muted pad' }, 'No heartbeats.')]));
  }
  const stop = refreshing(15_000, async () => {
    try {
      const list = await api('node/heartbeats');
      if (!gone) { beats = list; draw(); }
    } catch (e) { if (!gone) showError(e); }
  });
  return { el, dispose() { gone = true; stop(); } };
}
