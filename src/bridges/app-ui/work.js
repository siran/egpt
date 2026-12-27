// work.js — background work. #/work: the node's (v0.7, GET /app/node/work), every task grouped by chat across surfaces,
// running first, live over /app/events?node_work=1 ({node_work}); its Heartbeats tab, #/heartbeats (GET
// /app/node/heartbeats): next run, last result, Pause/Resume, Run now, Edit/Delete of a beat's own file, New from a suggestion; its Pending tab, #/pending (GET /app/pending): the open yes / no questions, answered by buttons (POST /app/pending/<chat>/<id>); its Scripts tab, #/scripts (GET /app/node/scripts): the same for a chat's scripts/*.x.md. #/work/<chat id>: that chat's queue, what runs for
// it now (chatWork, also the chat's badge and footer), then its work messages (GET /app/work) as posted: history.
import { api, BASE } from './api.js';
import { h, header, hhmm, dayKey, dayLabel, showError, refreshing, inSettings } from './dom.js';
import { t, num } from './i18n.js';
import { icon } from './icons.js';
import { nodeTitle, nodeSwitch } from './chats.js';

// A task state's mark: the icon's name; markIcon(state) draws it (one the page does not know: a dot).
export const MARK = { running: 'settings', done: 'check', failed: 'x', stopped: 'square', ended: 'circle' };
export const markIcon = (state) => icon(MARK[state] ?? 'circle');
// A task's state as a word the page's language says; one the page does not know is shown as it came.
export const stateWord = (s) => ({ running: () => t('running'), done: () => t('done'), failed: () => t('failed'), stopped: () => t('stopped'), ended: () => t('ended') })[s]?.() ?? s;
const JUST_MS = 10 * 60_000;    // finished work keeps its mark this long
const LONG_MS = 15 * 60_000;    // a running task older than this is marked amber
const STALE_MS = 15 * 60_000;   // a running post with nothing newer: liveness posts again every 10 min while work runs
const when = (ts) => (dayKey(ts) === dayKey(Date.now()) ? hhmm(ts) : `${dayLabel(ts)} ${hhmm(ts)}`);
const chatHref = (id) => `#/chat/${encodeURIComponent(id)}`;
const tabs = (on) => inSettings() ? null : h('nav', { class: 'tabs' },
  h('a', { class: on === 'work' ? 'tab on' : 'tab', href: '#/work' }, t('Work')),
  h('a', { class: on === 'heartbeats' ? 'tab on' : 'tab', href: '#/heartbeats' }, t('Heartbeats|tab')),
  h('a', { class: on === 'scripts' ? 'tab on' : 'tab', href: '#/scripts' }, t('Scripts')),
  h('a', { class: on === 'pending' ? 'tab on' : 'tab', href: '#/pending' }, t('Pending')));
// A chat card's title: the chat (an app chat links to it) and its surface.
const chatTitle = (chat) => [chat.surface === 'app' && chat.id ? h('a', { href: chatHref(chat.id) }, chat.title ?? chat.id) : (chat.title ?? chat.id ?? '?'), ' ', h('span', { class: 'surface' }, chat.surface ?? '?')];

// A list read from path() and kept live over /app/events (events: its query), the stream opened first, so what comes while
// the list is read comes over it (take: each event; put: the list); a stream the browser gave up on: read again later.
// refused: the read answered 403 or 404 — stopped, and told. Returns its stop.
export function liveList(path, take, put, events = '', refused = null) {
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
      es?.close();
      es = null;
      if (refused && (e.status === 403 || e.status === 404)) { stop(); return refused(); }
      showError(e);
      if (e.status !== 401) later();
    }
  }
  const onShow = () => { if (!document.hidden && !es && !gone) { clearTimeout(retry); load(); } };
  const onBack = () => { clearTimeout(retry); load(); };
  function stop() { gone = true; clearTimeout(retry); es?.close(); es = null; document.removeEventListener('visibilitychange', onShow); window.removeEventListener('egpt-back', onBack); }
  document.addEventListener('visibilitychange', onShow);
  window.addEventListener('egpt-back', onBack);
  load();
  return stop;
}

// A task's minutes: a running one's as of t.
export const minutesOf = (x, t = Date.now()) => (x.state === 'running' && x.started_ts ? Math.floor((t - x.started_ts) / 60_000) : x.minutes ?? 0);
// Running first (newest first), then finished (latest first).
const rank = (x) => (x.state === 'running' ? [0, -(x.started_ts ?? 0)] : [1, -(x.ended_ts ?? 0)]);
export const byRank = (a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1];
// Finished work as one word: done if all of it was, failed if any failed, else ended.
export const settled = (list) => (list.every((x) => x.state === 'done') ? 'done' : list.some((x) => x.state === 'failed') ? 'failed' : 'ended');
// A registry task is a chat's when it is its being's and there (the chat, or a door's conversation); a pinned being's (one
// instance everywhere, scope:) wherever it was last addressed.
export const ofChat = (x, chat) => !!chat?.being && x.being === chat.being
  && (!!x.pinned || x.chat?.id === chat.id || (!!chat.conversation && `${x.chat?.surface}/${x.chat?.id}` === chat.conversation));

// The registry's tasks by id. A finished one is never taken back to running by a list read before it ended; a running one
// a later read lacks is gone, unless an event told it after that read began.
export function taskStore() {
  const items = new Map();
  let told = new Set();
  const put = (x) => { const had = items.get(x.id); if (!(had && had.state !== 'running' && x.state === 'running')) items.set(x.id, x); };
  return {
    items,
    reading() { told = new Set(); },
    tell(x) { told.add(x.id); put(x); },
    read(list) {
      const ids = new Set(list.map((x) => x.id));
      for (const [id, x] of items) if (x.state === 'running' && !ids.has(id) && !told.has(id)) items.delete(id);
      list.forEach(put);
    },
  };
}

// A task as a Work row: its mark and title; being, kind, how it finished, minutes. node: the node page's, the being a chip and
// the row accented (failed red, running long amber, just finished green); the chat's queue keeps the plain one.
export const taskRow = (x, node = false) => {
  const rest = [x.kind, x.state === 'running' ? null : `${stateWord(x.state)}${x.ended_ts ? ` ${when(x.ended_ts)}` : ''}`, t('{n} min', { n: minutesOf(x) })].filter(Boolean).join(' · ');
  const now = Date.now(), mark = !node ? '' : x.state === 'failed' ? ' bad' : x.state === 'running' ? (now - (x.started_ts ?? now) > LONG_MS ? ' slow' : '') : now - (x.ended_ts ?? 0) < JUST_MS ? ' fresh' : '';
  return h('div', { class: `work${mark}` },
    h('div', { class: 'worktext' }, markIcon(x.state), ` ${x.title}`),
    h('div', { class: 'meta' }, node ? [x.being ? [h('b', { class: 'tag being' }, x.being), ' · '] : null, rest] : [x.being, rest].filter(Boolean).join(' · ')));
};

// What a chat's badge, footer and queue say of its work, kept live; changed() on each change. now(): { known, all, running,
// recent } (recent: finished in the last JUST_MS; known: false until a first read). An operator's device: the node's
// registry, the chat's tasks (ofChat). Else (GET /app/node/work refused): the work posts of every chat (GET /app/work), the
// chat's newest one's running items believed until STALE_MS, or until a newer post of its being has the item finished.
// history: the chat's posts kept either way, newest first. chatOf: () → the chat's card ({ id, being, conversation? }).
export function chatWork(chatOf, changed, { history = false } = {}) {
  const tasks = taskStore();
  const posts = new Map();   // chat id + message id → message
  let from = null, seq = 0, stopPosts = null;   // from: 'registry' or 'posts', once known
  const saw = ({ chat, message }) => {
    if (message?.kind !== 'work') return false;
    posts.set(`${chat.id}\n${message.id}`, { chat: chat.id, ...message });
    seq = Math.max(seq, message.seq);
    return true;
  };
  const watchPosts = () => { stopPosts ??= liveList(() => `work?since=${seq}`, (ev) => { if (saw(ev)) changed(); }, (list) => { list.forEach(saw); changed(); }); };
  const stopTasks = liveList(() => { tasks.reading(); return 'node/work'; }, (ev) => { if (ev.node_work) { tasks.tell(ev.node_work); changed(); } },
    (list) => { from = 'registry'; tasks.read(list); changed(); }, '?node_work=1', () => { from = 'posts'; watchPosts(); changed(); });
  if (history) watchPosts();
  const mine = () => [...posts.values()].filter((m) => m.chat === chatOf()?.id).sort((a, b) => b.seq - a.seq);

  function fromPosts(t) {
    const last = mine()[0];
    if (!last) return [];
    const ended = (title) => [...posts.values()].some((m) => m.seq > last.seq && m.from === last.from && (m.work?.items ?? []).some((i) => i.title === title && i.state !== 'running'));
    return (last.work?.items ?? [])
      .map((i) => ({ ...i, being: last.from, ...(i.state === 'running' ? { started_ts: last.ts - (i.minutes ?? 0) * 60_000 } : { ended_ts: last.ts }) }))
      .filter((x) => (x.state === 'running' ? t - last.ts < STALE_MS && !ended(x.title) : t - last.ts < JUST_MS));
  }
  function now(t = Date.now()) {
    const all = from === 'registry' ? [...tasks.items.values()].filter((x) => ofChat(x, chatOf())).sort(byRank) : from === 'posts' ? fromPosts(t) : [];
    return { known: !!from, all, running: all.filter((x) => x.state === 'running'), recent: all.filter((x) => x.state !== 'running' && x.kind !== 'turn' && t - (x.ended_ts ?? 0) < JUST_MS) };   // a turn that ended is its reply, above
  }
  // The phone's copy of the registry, until it is read.
  const seed = (list) => { if (!from && Array.isArray(list)) { tasks.read(list); from = 'registry'; changed(); } };
  return { now, seed, history: mine, stop() { stopTasks(); stopPosts?.(); } };
}

// One chat's work: what runs for it now and what finished (chatWork), then its work posts as they were posted, newest first.
export function workView(only) {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const el = h('section', { class: 'view' }, header(t('Background work'), { back: chatHref(only) }), h('div', { class: 'scroll' }, body));
  let chat = { id: only }, gone = false;
  const posted = (m) => h('div', { class: 'work' }, h('div', { class: 'meta' }, t('posted {when}', { when: when(m.ts) })), h('div', { class: 'worktext' }, m.text));
  function draw() {
    const { known, all } = jobs.now(), past = jobs.history();
    body.replaceChildren(
      h('div', { class: 'card' }, h('h2', {}, h('a', { href: chatHref(only) }, `${chat.emoji || '•'} ${chat.title ?? only}`)),
        all.length ? all.map((x) => taskRow(x)) : h('p', { class: 'muted' }, known ? t('Nothing running.') : t('Loading…'))),
      ...(past.length ? [h('div', { class: 'card' }, h('h2', {}, t('Posted')), past.map(posted))] : []));
  }
  const jobs = chatWork(() => chat, draw, { history: true });
  const readChat = () => api('chats').then((list) => { if (gone) return; chat = list.find((c) => c.id === only) ?? chat; draw(); }).catch((e) => { if (!gone) showError(e); });
  readChat();
  window.addEventListener('egpt-back', readChat);
  const timer = setInterval(draw, 30_000);   // running minutes
  return { el, dispose() { gone = true; jobs.stop(); clearInterval(timer); window.removeEventListener('egpt-back', readChat); } };
}

// The node's work: grouped by chat, the chat with running work first. A chip row picks what shows (Running, the default: the
// running tasks, the finished folded under Done; Done; Failed; All), kept in localStorage. Finished: failed first, at most
// 5 until Show all; consecutive voice transcriptions are one row. The node's selector (chats.js) is the title, when the app has one.
const FILTERS = [['running', () => t('Running')], ['done', () => t('Done')], ['failed', () => t('Failed')], ['all', () => t('All')]], FILTER_KEY = 'egpt-work-filter', SHOWN = 5;
export function nodeWorkView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const count = h('span', { class: 'tag' }), bar = h('div', { class: 'chips workbar' });
  const el = h('section', { class: 'view' }, header([nodeTitle() ?? t('Work'), ' ', count], { back: '#/' }), tabs('work'), bar, h('div', { class: 'scroll' }, body));
  const tasks = taskStore(), opened = new Set(), more = new Set();   // opened: cards whose Done is unfolded; more: whose Show all was tapped
  let filter = 'running';
  try { const f = localStorage.getItem(FILTER_KEY); if (FILTERS.some(([k]) => k === f)) filter = f; } catch (e) { showError(e); }
  const pick = (k) => { filter = k; try { localStorage.setItem(FILTER_KEY, k); } catch (e) { showError(e); } draw(); };
  const flip = (set, k) => { set.has(k) ? set.delete(k) : set.add(k); draw(); };
  // Finished tasks as rows, a run of voice transcriptions (not failed) as one.
  const finRows = (list) => {
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      let j = i;
      const voice = (x) => x.kind === 'transcription' && x.state !== 'failed';
      while (voice(list[i]) && j + 1 < list.length && voice(list[j + 1])) j++;
      rows.push(j > i ? h('div', { class: 'work' }, h('div', { class: 'worktext' }, markIcon('done'), ` ${t('{n} voice notes', { n: j - i + 1 })}`), h('div', { class: 'meta' }, t('{n} min', { n: list.slice(i, j + 1).reduce((s, x) => s + minutesOf(x), 0) }))) : taskRow(list[i], true));
      i = j;
    }
    return rows;
  };
  function chips() {
    bar.replaceChildren(...FILTERS.map(([k, label]) => h('button', { type: 'button', class: k === filter ? 'chip on' : 'chip', 'aria-pressed': k === filter, onclick: () => pick(k) }, label())));
  }
  function draw() {
    chips();
    const groups = new Map();
    for (const x of [...tasks.items.values()].sort(byRank)) {
      const k = `${x.chat?.surface}\n${x.chat?.id}`;
      if (!groups.has(k)) groups.set(k, { chat: x.chat ?? {}, list: [] });
      groups.get(k).list.push(x);
    }
    count.replaceChildren(t('{n} running', { n: [...tasks.items.values()].filter((x) => x.state === 'running').length }));
    const cards = [...groups].map(([k, { chat, list }]) => {
      const failedFirst = (a, b) => (b.state === 'failed') - (a.state === 'failed');
      const fin = list.filter((x) => x.state !== 'running').sort(failedFirst).filter((x) => filter === 'running' || filter === 'all' || (filter === 'failed') === (x.state === 'failed'));
      const run = filter === 'running' || filter === 'all' ? list.filter((x) => x.state === 'running') : [];
      if (!run.length && !fin.length) return null;
      const folded = filter === 'running' && !opened.has(k), rows = folded ? [] : finRows(fin), cut = more.has(k) ? rows : rows.slice(0, SHOWN);
      return h('div', { class: 'card' }, h('h2', {}, chatTitle(chat)), run.map((x) => taskRow(x, true)),
        filter === 'running' && fin.length ? h('button', { type: 'button', class: 'btn fold', 'aria-expanded': !folded, onclick: () => flip(opened, k) }, icon(folded ? 'chevron-right' : 'chevron-down'), ` ${t('Done')} (${fin.length})`) : null,
        cut, rows.length > cut.length ? h('button', { type: 'button', class: 'btn', onclick: () => flip(more, k) }, t('Show all')) : null);
    }).filter(Boolean);
    body.replaceChildren(...(cards.length ? cards : [h('p', { class: 'muted pad' }, groups.size ? t('Nothing to show.') : t('No background work.'))]));
  }
  const stop = liveList(() => { tasks.reading(); return 'node/work'; }, (ev) => { if (!ev.node_work) return; tasks.tell(ev.node_work); draw(); }, (list) => { tasks.read(list); draw(); }, '?node_work=1');
  chips();
  const timer = setInterval(draw, 30_000);   // running minutes
  return { el, dispose() { stop(); clearInterval(timer); } };
}

// Every heartbeat, grouped by chat (the node's own first): its being, kind, schedule, next run, last result; Pause or
// Resume; Run now and Delete after a confirm; Edit (the beat's yaml in a box) and New (a suggested yaml, any chat, created
// paused) for a beat that is a file of its own, the rest say where they are declared.
export function heartbeatsView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const newBtn = h('button', { type: 'button', class: 'btn', onclick: () => openNew() }, t('New'));
  const el = h('section', { class: 'view' }, header(t('Heartbeats'), { back: '#/', actions: [newBtn] }), tabs('heartbeats'), h('div', { class: 'scroll' }, body));
  let beats = [], gone = false, busy = false, editing = null;   // editing: { beat?, text, error, sugg?, ns?, name? } while the box is open (the refresh leaves the screen alone)
  const took = (ms) => (ms < 1000 ? `${num(ms)} ms` : `${num(ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} s`);

  async function act(b, action) {
    if (busy || (action === 'run' && !window.confirm(t('Run {name} now?', { name: b.name })))) return;
    busy = true;
    try {
      const next = await api(`node/heartbeats/${encodeURIComponent(b.id)}/${action}`, { method: 'POST' });
      if (!gone) { beats = beats.map((x) => (x.id === next.id ? next : x)); draw(); }
    } catch (e) { if (!gone) showError(e); }
    finally { busy = false; }
  }
  const done = (next) => { editing = null; if (!gone) { if (next) beats = beats.some((x) => x.id === next.id) ? beats.map((x) => (x.id === next.id ? next : x)) : [...beats, next]; draw(); } };
  async function openEdit(b) {
    try {
      const text = (await api(`node/heartbeats/${encodeURIComponent(b.id)}/yaml`)).yaml;
      const chat = b.chat && (await api('node/heartbeats/suggestions')).chats.find((c) => c.surface === b.chat.surface && (b.chat.id ? c.id === b.chat.id : c.title === b.chat.title));
      editing = { beat: b, text, beings: chat?.beings ?? [], error: null }; draw();
    } catch (e) { showError(e); }
  }
  async function openNew() {
    try { const sugg = await api('node/heartbeats/suggestions'); editing = { sugg, text: sugg.templates[0]?.yaml ?? '', ns: sugg.chats[0]?.ns, name: sugg.templates[0]?.key ?? '', error: null }; useChatBeing(); draw(); } catch (e) { showError(e); }
  }
  async function save() {
    if (busy) return;
    busy = true;
    const e = editing;
    try {
      done(e.beat
        ? await api(`node/heartbeats/${encodeURIComponent(e.beat.id)}/yaml`, { method: 'PUT', body: { yaml: e.text } })
        : await api('node/heartbeats/new', { method: 'POST', body: { ns: e.ns, name: e.name, yaml: e.text } }));
    } catch (err) { e.error = err.message; if (!gone) draw(); }
    finally { busy = false; }
  }
  async function remove(b) {
    if (busy || !window.confirm(t('Delete {name}? Its file is kept in heartbeats/.deleted/.', { name: b.name }))) return;
    busy = true;
    try { await api(`node/heartbeats/${encodeURIComponent(b.id)}`, { method: 'DELETE' }); if (!gone) { beats = beats.filter((x) => x.id !== b.id); draw(); } } catch (e) { if (!gone) showError(e); }
    finally { busy = false; }
  }
  const pick = (opts, value, onchange) => h('select', { onchange: (ev) => onchange(ev.target.value) }, opts.map(([v, label]) => h('option', { value: v, ...(v === value ? { selected: true } : {}) }, label)));
  // The fields and the yaml are one text (editing.text): a field rewrites its key's line, the yaml box is the text itself.
  // A double-quoted value is what yset wrote (JSON.stringify): read it back with JSON.parse, so quotes and newlines round-trip.
  const yget = (text, key) => {
    const m = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(text), v = m ? m[1].trim() : '';
    if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { /* not JSON: shown as written */ } }
    return v.replace(/^'(.*)'$/, '$1');
  };
  const yset = (text, key, value, quote) => {
    const line = `${key}: ${quote ? JSON.stringify(value) : value}`, re = new RegExp(`^${key}:.*$`, 'm');
    return re.test(text) ? text.replace(re, () => line) : `${text.replace(/\n*$/, '\n')}${line}\n`;
  };
  // daily: is one time or a flow list of them; the field shows them comma-separated and writes a list only when there are several.
  // A list over several lines (a block list) has no inline value: the field leaves it alone.
  const dailyBlock = (text) => /^daily:[ \t]*(#.*)?$/m.test(text);
  const whenOf = (text) => {
    const d = yget(text, 'daily');
    return /^\[.*\]$/.test(d) ? d.slice(1, -1).split(',').map((x) => x.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean).join(', ') : d || yget(text, 'frequency');
  };
  const setDaily = (text, v) => {
    const times = v.split(',').map((x) => x.trim()).filter(Boolean);
    return times.length > 1 ? yset(text, 'daily', `[${times.map((x) => JSON.stringify(x)).join(', ')}]`) : yset(text, 'daily', times[0] ?? '', true);
  };
  const ydrop = (text, key) => text.replace(new RegExp(`^${key}:.*\\n?`, 'm'), '');
  // The beings that can do a beat here: the picked chat's (a new beat) or the beat's own chat's (an edit).
  const beingsOf = () => editing.beings ?? editing.sugg?.chats.find((c) => c.ns === editing.ns)?.beings ?? [];
  // An agent that is not one of the chat's beings (HANDLE, or the previous chat's) becomes its default, else its first.
  const useChatBeing = () => {
    const list = beingsOf(), was = yget(editing.text, 'agent'), want = editing.sugg?.chats.find((c) => c.ns === editing.ns)?.being || list[0];
    if (list.length && !list.includes(was)) editing.text = yset(editing.text, 'agent', want);
  };
  function editor() {
    const e = editing, ref = {};
    const kind = () => (yget(e.text, 'daily') || dailyBlock(e.text) ? 'daily' : 'frequency');
    const whenProps = () => (dailyBlock(e.text) ? { disabled: true, title: t('a list over several lines: edit it in Advanced') } : { disabled: false, title: '' });
    const sync = () => { if (ref.kind) { ref.kind.value = kind(); ref.when.value = dailyBlock(e.text) ? '' : whenOf(e.text); Object.assign(ref.kind, { disabled: dailyBlock(e.text) }); Object.assign(ref.when, whenProps()); fillBeings(); ref.prompt.value = yget(e.text, 'prompt'); ref.yaml.value = e.text; } shown(); };
    const edit = (fn) => (ev) => { fn(ev.target.value); sync(); };
    const setWhen = (k, v) => { const t = ydrop(e.text, k === 'daily' ? 'frequency' : 'daily'); e.text = k === 'daily' ? setDaily(t, v) : yset(t, k, v); };
    ref.kind = pick([['daily', t('Every day at')], ['frequency', t('Every')]], kind(), (k) => { setWhen(k, ref.when.value || (k === 'daily' ? '09:00' : '1h')); ref.yaml.value = e.text; });
    ref.when = h('input', { type: 'text', value: dailyBlock(e.text) ? '' : whenOf(e.text), 'aria-label': t('Schedule'), placeholder: t('09:00 or 2h'), ...(dailyBlock(e.text) ? whenProps() : {}), oninput: (ev) => { setWhen(kind(), ev.target.value); ref.yaml.value = e.text; } });
    ref.kind.disabled = dailyBlock(e.text);
    // Being: a select of the chat's beings (a free-text box only when it has none); both write the agent: line.
    const setAgent = (v) => { e.text = yset(e.text, 'agent', v); ref.yaml.value = e.text; };
    ref.agent = h('select', { 'aria-label': t('Being'), onchange: (ev) => setAgent(ev.target.value) });
    ref.agentText = h('input', { type: 'text', 'aria-label': t('Being'), oninput: (ev) => setAgent(ev.target.value) });
    function fillBeings() {
      const list = beingsOf(), now = yget(e.text, 'agent'), opts = list.includes(now) || !now ? list : [...list, now];
      ref.agent.replaceChildren(...opts.map((b) => h('option', { value: b, ...(b === now ? { selected: true } : {}) }, b)));
      ref.agent.value = now; ref.agentText.value = now;
      ref.agent.className = opts.length ? '' : 'hidden'; ref.agentText.className = opts.length ? 'hidden' : '';
    }
    const block = /^[|>]/.test(yget(e.text, 'prompt'));
    ref.prompt = h('textarea', { rows: 4, 'aria-label': t('Prompt'), ...(block ? { disabled: true, title: t('a multi-line prompt: edit it in Advanced') } : {}), oninput: (ev) => { e.text = yset(e.text, 'prompt', ev.target.value, true); ref.yaml.value = e.text; } }, block ? '' : yget(e.text, 'prompt'));
    ref.yaml = h('textarea', { rows: 12, 'aria-label': t('Heartbeat yaml'), class: e.advanced ? '' : 'hidden', oninput: edit((v) => { e.text = v; }) }, e.text);
    const field = (label, ...input) => h('label', { class: 'field' }, h('span', { class: 'lab' }, label), input);
    // A command: beat has no being and no prompt: those fields go.
    const aiFields = [field(t('Being'), ref.agent, ref.agentText), field(t('Prompt'), ref.prompt)];
    function shown() { for (const f of aiFields) f.className = /^command:/m.test(e.text) ? 'field hidden' : 'field'; }
    fillBeings(); shown();
    const card = h('div', { class: 'card editor' },
      h('h2', {}, e.beat ? t('Edit {name}', { name: e.beat.name }) : t('New heartbeat (starts paused)')),
      e.sugg ? [
        field(t('Suggestion'), pick(e.sugg.templates.map((x) => [x.key, x.title]), e.name, (k) => { e.name = k; e.text = e.sugg.templates.find((x) => x.key === k).yaml; useChatBeing(); draw(); })),
        field(t('Chat'), pick(e.sugg.chats.map((c) => [c.ns, c.title ?? c.ns]), e.ns, (v) => { e.ns = v; useChatBeing(); sync(); })),
        field(t('Name'), h('input', { type: 'text', value: e.name, 'aria-label': t('Name'), oninput: (ev) => { e.name = ev.target.value; } })),
      ] : null,
      field(t('Schedule'), h('div', { class: 'row2' }, ref.kind, ref.when)),
      aiFields,
      h('button', { type: 'button', class: 'btn', onclick: () => { e.advanced = !e.advanced; ref.yaml.className = e.advanced ? '' : 'hidden'; } }, t('Advanced')),
      ref.yaml,
      e.error ? h('p', { class: 'muted pad' }, e.error) : null,
      h('div', { class: 'acts' },
        h('button', { type: 'button', class: 'btn', onclick: save }, e.beat ? t('Save') : t('Create')),
        h('button', { type: 'button', class: 'btn', onclick: () => done() }, t('Cancel'))));
    e.card = card;
    return card;
  }
  const row = (b) => h('div', { class: 'work beat' },
    h('div', { class: 'worktext' }, b.name, b.paused ? h('span', { class: 'tag' }, t('paused')) : null, b.silent ? h('span', { class: 'tag' }, t('silent')) : null, b.running ? h('span', { class: 'tag' }, t('running')) : null),
    h('div', { class: 'meta' }, [b.being, b.kind, b.schedule].filter(Boolean).join(' · ')),
    h('div', { class: 'meta' }, t('next: {when}', { when: b.paused ? t('paused') : b.next_ts ? when(b.next_ts) : t('none') })),
    h('div', { class: 'meta' }, b.last ? t('last: {result} {when} · {took}', { result: b.last.ok ? '✓' : '✗', when: when(b.last.ts), took: took(b.last.ms) }) + (b.last.summary ? ` · ${b.last.summary}` : '') : t('last: not run yet')),
    h('div', { class: 'acts' },
      h('button', { type: 'button', class: 'btn', onclick: () => act(b, b.paused ? 'resume' : 'pause') }, b.paused ? t('Resume') : t('Pause')),
      h('button', { type: 'button', class: 'btn', onclick: () => act(b, 'run') }, t('Run now')),
      b.editable ? [h('button', { type: 'button', class: 'btn', onclick: () => openEdit(b) }, t('Edit')), h('button', { type: 'button', class: 'btn', onclick: () => remove(b) }, t('Delete'))] : null),
    b.editable === false && b.read_only ? h('div', { class: 'meta' }, b.read_only) : null);
  function draw() {
    const groups = new Map([['node', { chat: null, list: [] }]]);
    for (const b of [...beats].sort((x, y) => x.name.localeCompare(y.name))) {
      const k = b.chat ? `${b.chat.surface}\n${b.chat.id ?? b.chat.title}` : 'node';
      if (!groups.has(k)) groups.set(k, { chat: b.chat, list: [] });
      groups.get(k).list.push(b);
    }
    const shown = [...groups.values()].filter((g) => g.list.length);
    body.replaceChildren(...[editing ? editor() : null, ...(shown.length
      ? shown.map(({ chat, list }) => h('div', { class: 'card' }, h('h2', {}, chat ? chatTitle(chat) : t('Node')), list.map(row)))
      : [h('p', { class: 'muted pad' }, t('No heartbeats.'))])].filter(Boolean));   // a null child would be written as the text "null"
    editing?.card.scrollIntoView?.({ block: 'start' });
  }
  const stop = refreshing(15_000, async () => {
    try {
      const list = await api('node/heartbeats');
      if (!gone) { beats = list; if (!editing) draw(); }
    } catch (e) { if (!gone) showError(e); }
  });
  return { el, dispose() { gone = true; stop(); } };
}

// Every script (a conversation's scripts/*.x.md), grouped by chat: Edit (its text in a box), Delete after a confirm (the file
// is kept in scripts/.deleted/), New (a suggested text, any chat). Plain files: nothing runs or reloads from here.
export function scriptsView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const newBtn = h('button', { type: 'button', class: 'btn', onclick: () => openNew() }, t('New'));
  const el = h('section', { class: 'view' }, header(t('Scripts'), { back: '#/', actions: [newBtn] }), tabs('scripts'), h('div', { class: 'scroll' }, body));
  let list = [], gone = false, busy = false, editing = null;   // editing: { item?, text, error, sugg?, ns?, name?, card? } while the box is open (the refresh leaves the screen alone)
  const done = (next) => { editing = null; if (!gone) { if (next) list = list.some((x) => x.id === next.id) ? list.map((x) => (x.id === next.id ? next : x)) : [...list, next]; draw(); } };
  async function openEdit(x) {
    try { editing = { item: x, text: (await api(`node/scripts/${encodeURIComponent(x.id)}/text`)).text, error: null }; draw(); } catch (e) { showError(e); }
  }
  async function openNew() {
    try { const sugg = await api('node/scripts/suggestions'); editing = { sugg, text: sugg.templates[0]?.text ?? '', ns: sugg.chats[0]?.ns, name: sugg.templates[0]?.key ?? '', error: null }; draw(); } catch (e) { showError(e); }
  }
  async function save() {
    if (busy) return;
    busy = true;
    const e = editing;
    try {
      done(e.item
        ? await api(`node/scripts/${encodeURIComponent(e.item.id)}/text`, { method: 'PUT', body: { text: e.text } })
        : await api('node/scripts/new', { method: 'POST', body: { ns: e.ns, name: e.name, text: e.text } }));
    } catch (err) { e.error = err.message; if (!gone) draw(); }
    finally { busy = false; }
  }
  async function remove(x) {
    if (busy || !window.confirm(t('Delete {name}? Its file is kept in scripts/.deleted/.', { name: x.name }))) return;
    busy = true;
    try { await api(`node/scripts/${encodeURIComponent(x.id)}`, { method: 'DELETE' }); if (!gone) { list = list.filter((y) => y.id !== x.id); draw(); } } catch (e) { if (!gone) showError(e); }
    finally { busy = false; }
  }
  const pick = (opts, value, onchange) => h('select', { onchange: (ev) => onchange(ev.target.value) }, opts.map(([v, label]) => h('option', { value: v, ...(v === value ? { selected: true } : {}) }, label)));
  const field = (label, input) => h('label', { class: 'field' }, h('span', { class: 'lab' }, label), input);
  function editor() {
    const e = editing;
    e.card = h('div', { class: 'card editor' },
      h('h2', {}, e.item ? t('Edit {name}', { name: e.item.name }) : t('New script')),
      e.sugg ? [
        field(t('Suggestion'), pick(e.sugg.templates.map((x) => [x.key, x.title]), e.name, (k) => { e.name = k; e.text = e.sugg.templates.find((x) => x.key === k).text; draw(); })),
        field(t('Chat'), pick(e.sugg.chats.map((c) => [c.ns, c.title ?? c.ns]), e.ns, (v) => { e.ns = v; })),
        field(t('Name'), h('input', { type: 'text', value: e.name, 'aria-label': t('Name'), oninput: (ev) => { e.name = ev.target.value; } })),
      ] : null,
      h('textarea', { rows: 12, 'aria-label': t('Script text'), oninput: (ev) => { e.text = ev.target.value; } }, e.text),
      e.error ? h('p', { class: 'muted pad' }, e.error) : null,
      h('div', { class: 'acts' },
        h('button', { type: 'button', class: 'btn', onclick: save }, e.item ? t('Save') : t('Create')),
        h('button', { type: 'button', class: 'btn', onclick: () => done() }, t('Cancel'))));
    return e.card;
  }
  const row = (x) => h('div', { class: 'work beat' },
    h('div', { class: 'worktext' }, x.name),
    h('div', { class: 'acts' },
      h('button', { type: 'button', class: 'btn', onclick: () => openEdit(x) }, t('Edit')),
      h('button', { type: 'button', class: 'btn', onclick: () => remove(x) }, t('Delete'))));
  function draw() {
    const groups = new Map();
    for (const x of [...list].sort((a, b) => a.name.localeCompare(b.name))) {
      const k = `${x.chat.surface}\n${x.chat.id ?? x.chat.title}`;
      if (!groups.has(k)) groups.set(k, { chat: x.chat, list: [] });
      groups.get(k).list.push(x);
    }
    body.replaceChildren(...[editing ? editor() : null, ...(groups.size
      ? [...groups.values()].map(({ chat, list: l }) => h('div', { class: 'card' }, h('h2', {}, chatTitle(chat)), l.map(row)))
      : [h('p', { class: 'muted pad' }, t('No scripts.'))])].filter(Boolean));   // a null child would be written as the text "null"
    editing?.card.scrollIntoView?.({ block: 'start' });
  }
  const stop = refreshing(15_000, async () => {
    try {
      const l = await api('node/scripts');
      if (!gone) { list = l; if (!editing) draw(); }
    } catch (e) { if (!gone) showError(e); }
  });
  return { el, dispose() { gone = true; stop(); } };
}

// The open yes / no questions the node waits on (GET /app/pending), each with a Yes / No button, or one per numbered choice and
// No. The countdown runs in the page from expiresAt (one local 1-s timer, no request); the list is read again as the other
// tabs are. An answer takes the item off; 410 (answered in the chat meanwhile, or expired) says so and takes it off too.
export const left = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
// embed: { limit, onCount } — the list alone, without its header and tabs, for another page (Today): at most `limit` rows,
// onCount(n) told how many are open.
export function pendingView(embed = null) {
  const body = h('div', { class: embed ? '' : 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const el = embed ? body : h('section', { class: 'view' }, header(nodeSwitch() ?? t('Pending'), { back: '#/' }), tabs('pending'), h('div', { class: 'scroll' }, body));
  let list = [], gone = false, tick = null, note = null;
  const sending = new Set();   // keys being answered: a second tap is not a second answer
  const key = (q) => `${q.chatId}\n${q.id}`;
  const clocks = new Map();   // key → the element that shows its time left
  async function answer(q, a) {
    if (sending.has(key(q))) return;
    sending.add(key(q));
    try { await api(`pending/${encodeURIComponent(q.chatId)}/${encodeURIComponent(q.id)}`, { method: 'POST', body: { answer: a } }); note = null; }
    catch (e) {
      if (e.status !== 410) return void (gone || showError(e));
      note = t('Already answered or expired.');
    } finally { sending.delete(key(q)); }
    if (gone) return;
    list = list.filter((x) => key(x) !== key(q));
    draw();
  }
  const btn = (q, label, a) => h('button', { type: 'button', class: 'btn', onclick: () => answer(q, a) }, label);
  const row = (q) => {
    const clock = h('div', { class: 'meta' }, q.expiresAt ? t('{time} left', { time: left(q.expiresAt - Date.now()) }) : t('no deadline'));
    clocks.set(key(q), clock);
    return h('div', { class: 'work beat' },
      h('div', { class: 'worktext' }, q.title ?? q.chatId, h('span', { class: 'tag' }, q.what)),
      h('div', { class: 'worktext' }, q.text ?? ''),
      clock,
      h('div', { class: 'acts' }, q.choices?.length ? [...q.choices.map((c, i) => btn(q, `${i + 1}. ${c}`, i + 1)), btn(q, t('No'), 'no')] : [btn(q, t('Yes'), 'yes'), btn(q, t('No'), 'no')]));
  };
  function draw() {
    clocks.clear();
    embed?.onCount(list.length);
    body.replaceChildren(...[note ? h('p', { class: 'muted pad' }, note) : null,
      ...(list.length ? [h('div', { class: 'card' }, list.slice(0, embed?.limit ?? list.length).map(row))] : [h('p', { class: 'muted pad' }, t('Nothing pending.'))])].filter(Boolean));   // a null child would be written as the text "null"
  }
  function ticking() {
    clearTimeout(tick);
    tick = setTimeout(() => {
      const now = Date.now(), over = list.filter((q) => q.expiresAt && q.expiresAt <= now);
      if (over.length) { list = list.filter((q) => !over.includes(q)); draw(); }
      else for (const q of list) if (q.expiresAt) { const c = clocks.get(key(q)); if (c) c.replaceChildren(t('{time} left', { time: left(q.expiresAt - now) })); }
      if (!gone) ticking();
    }, 1000);
  }
  const stop = refreshing(15_000, async () => {
    try {
      const l = await api('pending');
      if (!gone) { list = l; draw(); ticking(); }
    } catch (e) { if (!gone) showError(e); }
  });
  return { el, dispose() { gone = true; clearTimeout(tick); stop(); } };
}
