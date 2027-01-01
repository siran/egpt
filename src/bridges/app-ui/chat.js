// chat.js — one chat: its messages, live over SSE, and the composer. A door is its real chat: what is done in it is
// done there. Work posts are not shown nor trusted: what runs comes from the node's registry (work.js chatWork).
import { api, newId, chatPath, fileUrl, folderFilePath, openInApp, readOnlySaid, whyNot, BASE } from './api.js';
import { audioReady } from './audio-ready.js';
import { queuedFor, isOffline, unanswered, savedCopy, WAIT_MS } from './offline.js';
import { h, header, hhmm, dayKey, dayLabel, size, showError, face, desktop, isAudio, toaster } from './dom.js';
import { stampOf } from './chats.js';
import { linkedNodes } from './nodes.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { readable, readerHref, remember } from './reader.js';
import { composer } from './composer.js';
import { asQuote, clip, selectionQuoter } from './quote.js';
import { imageViewer } from './viewer.js';
import { chatTabs } from './chat-tabs.js';
import { rowMenu } from './archive.js';
import { markIcon, chatWork, clocks, byRank, settled, stateWord } from './work.js';
import { icon } from './icons.js';
import { folderHref, fileHref, pathLinks } from './folder.js';
import { recorder, voiceSupported } from './voice.js';
import { netIcon } from './net.js';
import { markSeen } from './unread.js';
import { takeGoto, keepGoto, findHit, foundCard } from './find.js';
import { press } from './press.js';
import { saved, textOf, asHit, copyText } from './saved.js';
import { savedPanel } from './savedpanel.js';
import { photoQuality, shrinkable, howToSend } from './photo.js';
import * as uploads from './uploads.js';
import { selection } from './select.js';
import { sendTo, forwardLine } from './sendto.js';
import { plan, forward } from './forward.js';

const GROUP_MS = 5 * 60_000;
const NEAR_TOP = 600, HIT_CHARS = 200;   // px from the top that loads the page before; a message's words as the node is told them
const IMG_RETRIES = 3;          // retried after 1, 2, 4 s
const SIZES_KEY = 'egpt-img-sizes', SIZES_MAX = 500, THUMB_H = 320;   // THUMB_H: app.css's
// Image sizes seen on this phone, to hold their room while they load.
const sizes = () => { try { return JSON.parse(localStorage.getItem(SIZES_KEY)) ?? {}; } catch { return {}; } };
function keepSize(id, w, h) {
  if (!(w > 0) || !(h > 0)) return;
  const all = sizes(), k = Math.min(1, THUMB_H / h);
  all[id] = [Math.round(w * k), Math.round(h * k)];
  for (const old of Object.keys(all).slice(0, -SIZES_MAX)) delete all[old];
  try { localStorage.setItem(SIZES_KEY, JSON.stringify(all)); } catch { }
}
const isImage = (mime) => /^image\//.test(mime ?? '');
const isVideo = (mime) => /^video\//.test(mime ?? '');

export function chatView(chatId) {
  let chat = { id: chatId, emoji: '' };
  let me = null;   // what your reaction in a door is shown under
  let beings = [];   // every node's, for the emoji of a line posted through an account
  // In a DM, the viewer's side is the one the other is not.
  const isGuest = (from) => String(from ?? '').startsWith('guest:');
  const mine = (m) => (chat.kind === 'dm' ? (isGuest(chat.person?.id) ? m.from === 'operator' : isGuest(m.from)) : m.from === 'operator' || isGuest(m.from));
  const live = h('span', { class: 'live', title: t('live') });
  const titleEl = h('span', { class: 'chatttl' }, '…');
  const paneEl = h('span', { class: 'sub', hidden: true });
  const avatarEl = h('span', { class: 'avatar sm face' });
  let faced = null;
  const workDot = h('span', { class: 'workdot', hidden: true });
  const netEl = h('span');
  let shownPane = 'chat', left = null;   // left: the messages' place under a pane; null: the bottom
  let canCall = false, hasFolder = false;
  const nameBtn = h('button', { type: 'button', class: 'chatname', 'aria-haspopup': 'true', 'aria-expanded': 'false',
    onclick: () => (dropdown.el.hidden ? openDropdown() : dropdown.close()) },
  h('span', { class: 'avatarbox' }, avatarEl, workDot), netEl, h('span', { class: 'chatlines' }, titleEl, paneEl), icon('chevron-down'));
  const dropdown = rowMenu({ cls: 'dropdown', toggle: nameBtn, onClose: () => nameBtn.setAttribute('aria-expanded', 'false') });
  const workRow = h('span', { class: 'worksaid' });
  // A door calls in the being's own chat, so nothing said is posted on the real chat.
  async function callBeing() {
    try {
      const own = chat.conversation ? await api('chats', { method: 'POST', body: { being: chat.being } }) : chat;
      if (gone) return;
      if (own !== chat) location.assign(`#/chat/${encodeURIComponent(own.id)}`);
      window.egptNative.startCall(own.id, own.title ?? '', own.being ?? '', own.emoji ?? '', false);
    } catch (e) { showError(e); }
  }
  function openDropdown() {
    const row = (name, text, run, attrs) => [[icon(name), h('span', {}, text)], run, attrs];
    const paneRow = (name, mark, text) => (shownPane === name ? row('message-square', t('Messages'), () => history.back()) : row(mark, text, () => openPane(name)));
    nameBtn.setAttribute('aria-expanded', 'true');
    dropdown.open(null, [
      ...(canCall ? [row('phone', t('Call'), callBeing, chat.conversation ? { title: t('Call {name} in your own chat', { name: chat.being }) } : {})] : []),
      paneRow('media', 'image', t('Media')),
      paneRow('links', 'external-link', t('Links')),
      ...(hasFolder ? [row('folder', t('Folder'), () => { location.hash = folderHref(chatId); })] : []),
      ...savedRow(),
      ...(work.running.length || work.recent.length ? [[workRow, () => { location.hash = `#/work/${encodeURIComponent(chatId)}`; }]] : []),
    ], nameBtn);
  }
  function savedRow() {
    const n = saved.of(chat).length;
    return n ? [[[icon('star'), h('span', { class: 'grow' }, t('Saved messages')), h('span', { class: 'sub' }, String(n))], openSaved]] : [];
  }
  function labelName() {
    const running = work?.running.length;
    nameBtn.setAttribute('aria-label', [t('{name}: chat options', { name: titleEl.textContent }), shownPane === 'chat' ? null : paneEl.textContent,
      running ? t('{n} running', { n: running }) : null].filter(Boolean).join(', '));
  }
  const list = h('div', { class: 'messages' });
  const pendingBox = h('div', {});
  const scroller = h('div', { class: 'scroll chat-scroll' }, list, pendingBox);
  const input = (attrs) => h('input', { type: 'file', class: 'hidden', ...attrs });
  const picker = input({ multiple: true });
  const gallery = input({ accept: 'image/*,video/*', multiple: true });
  const camera = input({ accept: 'image/*', capture: 'environment' });
  const chips = h('div', { class: 'chips staged', hidden: true });
  let replying = null;
  const voice = voiceSupported() ? recorder({ onVoice: (file) => deliver({ file, text: '', id: newId(), voice: true }) }) : null;
  const replyStrip = h('div', { class: 'ref replystrip', hidden: true });
  // Tap: gallery; hold: camera and files too.
  const attachBtn = h('button', { type: 'button', class: 'icon', 'aria-label': t('Attach a file'), title: t('Attach a file'), 'aria-haspopup': 'true',
    onclick: () => (attach.el.hidden ? (desktop() ? picker : gallery).click() : attach.close()) }, icon('paperclip'));
  const attachHold = press();
  attachHold.hold(attachBtn, { open: () => openAttach() });
  const attach = rowMenu({ cls: 'attachmenu', toggle: attachBtn, label: t('Attach a file') });
  function openAttach() {
    const row = (name, text, from) => [[icon(name), h('span', {}, text)], () => from.click()];
    attach.open(null, [row('image', t('Gallery'), gallery), row('camera', t('Camera'), camera), row('file', t('File'), picker)], attachBtn);
  }
  const box = composer({ key: `egpt-draft:${chatId}`, label: t('Message'), onSend: send, above: [replyStrip, chips],
    lead: [attachBtn, gallery, camera, picker, voice?.el] });
  const bubbleOf = (n) => { for (let x = n; x && x !== list; x = x.parentNode) if (x.classList?.contains('bubble')) return x; return null; };
  const quoter = selectionQuoter({
    within: (r) => (!chat.read_only && bubbleOf(r.commonAncestorContainer) ? {} : null),
    onQuote: (text) => box.add(`${asQuote(text)}\n\n`),
  });
  const menu = rowMenu({ cls: '', label: t('Message options'), pane: () => pane });
  const newCount = h('span', { class: 'unread n', hidden: true });
  const down = h('button', { type: 'button', class: 'godown', hidden: true, 'aria-label': t('Go to the latest message'), title: t('Go to the latest message'), onclick: () => { follow = null; toBottom(); } }, icon('chevron-down'), newCount);
  const stopBtn = h('button', { type: 'button', class: 'stopspeech', hidden: true, 'aria-label': t('Stop reading'), title: t('Stop reading'), onclick: () => stopSpeech() }, icon('square'));
  const toast = toaster();
  const pane = h('div', { class: 'reader-pane' }, scroller, quoter.button, down, stopBtn, toast.el, menu.el, attach.el);
  const found = h('div', { class: 'foundbox', hidden: true });
  const tabs = chatTabs(chatId, { view, onTab });
  const head = header([nameBtn, live], { back: '#/', onBack: (e) => { if (shownPane !== 'chat') { e.preventDefault(); history.back(); } } });
  head.append(dropdown.el);
  const picking = sendTo();
  const picks = selection({ list, head, rows: () => [...shown.values()].filter(({ m }) => !m.working), onCopy: copySelected, onForward: startForward, onSave: saveSelected });
  const savedList = savedPanel({ chat: () => chat, onClose: () => closeSaved(), onGo: goSaved,
    textOf: (x) => loadedOf(x)?.m.text, copy: copyText });
  const el = h('section', { class: 'view chat' }, head, picks.bar, ...tabs.panes, found, pane, box.el, picking.el, savedList.el, savedList.toast);

  const shown = new Map();
  let placed = false;
  let seq = 0, last = null, es = null, retry = null, fails = 0, dropped = false, gone = false, stick = true, follow = null, auto = 0, ready = false;
  const seeing = (card) => { if (!document.hidden && !gone) markSeen(card?.conversation ?? chatId, card?.in); };
  const seeAgain = () => api('chats').then((cs) => {
    const card = cs.find((c) => c.id === chatId);
    if (card && !gone) { chat = { ...chat, read_only: card.read_only }; drawShut(); }
    seeing(card);
  }).catch(showError);
  let work = null, tick = null;
  const clock = clocks();
  const foot = h('div', { class: 'workfoot', hidden: true });
  let footAt = null, footOpen = false;
  const staged = [];
  const thumbs = new Map();
  const dims = new WeakMap();
  const asFile = new WeakSet();   // sent as it is, whatever the photo setting
  let hdNow = null;   // this Send's HD choice; null: the setting
  const isHd = () => hdNow ?? photoQuality() === 'hd';
  const resent = new Set();
  const pictures = new Map();   // reused by redraws, so no reload
  const audios = new Map();     // reused so playback goes on
  const fetched = audioReady({ root: scroller });
  const folded = new Set();
  let viewer = null, links = null;
  const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  let below = 0;
  const drawDown = () => {
    if (stick) below = 0;
    down.hidden = stick;
    newCount.hidden = !below;
    newCount.textContent = String(below);
  };
  const setTop = (v) => { scroller.scrollTop = v; auto = scroller.scrollTop; stick = atBottom(); drawDown(); };
  const toBottom = () => setTop(scroller.scrollHeight);
  const keep = () => { if (stick) toBottom(); };
  // A new being's message is followed down only until its top reaches the viewport's top.
  const topOf = (row) => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  function followStep() {
    const to = Math.min(scroller.scrollHeight - scroller.clientHeight, topOf(follow));
    if (to > scroller.scrollTop) setTop(to);
    if (topOf(follow) <= scroller.scrollTop) follow = null;
  }
  scroller.addEventListener('scroll', () => {
    stick = atBottom();
    drawDown();
    if (!stick && scroller.scrollTop < auto - 1) follow = null;
    auto = scroller.scrollTop;
    if (scroller.scrollTop >= NEAR_TOP) stuck = false;
    else if (ready) loadOlder();
  });

  const media = new Map();   // element moved from row to row: no reload, no blink
  function thumbOf({ url, mime }, name, dim) {
    const k = dim ? Math.min(1, THUMB_H / dim[1]) : 0;
    const what = isVideo(mime) ? h('video', { src: url, muted: true, playsinline: true, preload: 'metadata' })
      : h('img', { src: url, alt: name, width: k ? Math.round(dim[0] * k) : null, height: k ? Math.round(dim[1] * k) : null, onload: () => keep() });
    const a = h('a', { class: 'thumb', href: url, download: name, onclick: (e) => { e.preventDefault(); a.open?.(); } }, what);
    return a;
  }
  function fileView(f, redraw, msgId, ts) {
    const href = fileUrl(f.id);
    const open = (e) => openInApp(e, f);
    if (f.failed) {
      const retry = () => {
        const sent = uploads.sentFile(f.id);
        if (!sent) return picker.click();
        uploads.forgetSent(f.id);
        resent.add(f.id);
        deliver({ file: sent.file, text: sent.text, document: sent.document, id: newId() });
        redraw();
      };
      return h('button', { type: 'button', class: 'filecard failed', onclick: retry }, h('span', { class: 'fileicon' }, icon('alert-triangle')),
        h('span', { class: 'grow' }, h('span', { class: 'fname' }, f.name), h('span', { class: 'sub' }, resent.has(f.id) ? t('failed — sent again') : uploads.sentFile(f.id) ? t('failed — tap to retry') : t('failed — send again'))));
    }
    const mineNow = uploads.local(chatId, msgId);
    if (mineNow) {
      const a = media.get(msgId) ?? thumbOf(mineNow, f.name);
      media.set(msgId, a);
      a.open = () => viewImages(f.id);
      return a;
    }
    if (f.ready === false) {
      return h('div', { class: 'filecard' }, h('span', { class: 'fileicon' }, icon(isImage(f.mime) ? 'image' : 'file')),
        h('span', { class: 'grow' }, h('span', { class: 'fname' }, f.name), h('span', { class: 'sub' }, t('processing…'))));
    }
    if (isAudio(f)) return h('div', { class: 'voice' }, player(f, ts));
    if (isImage(f.mime)) {
      if (pictures.has(f.id)) return pictures.get(f.id);
      let tries = 0;
      const [width, height] = sizes()[f.id] ?? [];
      const img = h('img', { src: href, alt: f.name, width, height, loading: 'lazy', onload: () => { keepSize(f.id, img.naturalWidth, img.naturalHeight); keep(); },
        onerror: () => { if (tries < IMG_RETRIES) setTimeout(() => { if (!gone) img.src = `${href}?try=${++tries}`; }, 1000 * 2 ** tries); } });
      const a = h('a', { class: 'thumb', href, download: f.name, onclick: (e) => { e.preventDefault(); viewImages(f.id); } }, img);
      pictures.set(f.id, a);
      return a;
    }
    const card = readable(f) ? { href: readerHref(chatId, f.id), onclick: () => remember(f) }
      : isVideo(f.mime) ? { href, download: f.name, onclick: (e) => { e.preventDefault(); viewImages(f.id); } }
        : { href, download: f.name, onclick: open };
    return h('a', { class: 'filecard', ...card },
      h('span', { class: 'fileicon' }, icon('file')),
      h('span', { class: 'grow' }, h('span', { class: 'fname' }, f.name), h('span', { class: 'sub' }, `${size(f.size)} · ${f.mime}`)));
  }

  function player(f, ts) {
    let a = audios.get(f.id);
    if (a) return a;
    a = h('audio', { controls: true, preload: 'none', src: fileUrl(f.id) });
    a.addEventListener('play', () => { stopSpeech(); for (const o of audios.values()) if (o !== a && !o.paused) o.pause(); });
    a.addEventListener('ended', () => playAfter((x) => x.file?.id === f.id));
    // A tap with nothing to play yet says so until the sound starts.
    const loading = (on) => { a.classList.toggle('loading', on); a.setAttribute('aria-busy', String(on)); };
    a.addEventListener('play', () => { if (a.readyState < 3) loading(true); });
    a.addEventListener('waiting', () => loading(true));
    for (const type of ['playing', 'pause', 'error']) a.addEventListener(type, () => loading(false));
    fetched.watch(a, { url: fileUrl(f.id), size: f.size, order: ts });
    audios.set(f.id, a);
    return a;
  }

  // The engine wants a tap first, or something else was played meanwhile: the chain just stops.
  const UNPLAYED = new Set(['NotAllowedError', 'AbortError']);
  function playAfter(is) {
    const ms = [...shown.values()].map((x) => x.m);
    const at = ms.findIndex(is);
    if (at < 0) return;
    for (const n of ms.slice(at + 1)) {
      const f = n.file;
      if (f && f.ready !== false && !f.failed && isAudio(f)) return void player(f).play()?.catch((e) => { if (!UNPLAYED.has(e?.name)) showError(e); });
      if (speakable(n)) return speak(n);
    }
  }
  // Transcripts are not read aloud.
  const native = () => (typeof window.egptNative?.speak === 'function' ? window.egptNative : null);
  const canSpeak = () => !!native() || !!window.speechSynthesis;
  const speakable = (m) => canSpeak() && m.kind !== 'work' && !!m.text && !m.transcript && m.done !== false && !!plainText(m.text);
  const plainText = (t) => t.replace(/```[\s\S]*?```/g, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '').replace(/[*_`~#>|]/g, '').replace(/\s+/g, ' ').trim();
  let speaking = null, tokens = 0;   // only the current token's end continues the chain
  const mark = (id) => {
    for (const x of shown.values()) x.el.classList.toggle('reading', x.m.id === id);
    stopBtn.hidden = id == null;
  };
  function stopSpeech() {
    if (!speaking) return;
    speaking = null;
    mark(null);
    if (native()) window.egptNative.stopSpeaking?.(); else window.speechSynthesis.cancel();
  }
  function speak(m) {
    stopSpeech();
    for (const o of audios.values()) if (!o.paused) o.pause();
    const token = String(++tokens), words = plainText(m.text);
    speaking = { token, id: m.id };
    mark(m.id);
    if (native()) return window.egptNative.speak(words, token);
    const u = new SpeechSynthesisUtterance(words);
    u.onend = () => window.egptSpoken?.(token);
    u.onerror = () => window.egptSpoken?.(token, false);
    window.speechSynthesis.speak(u);
  }
  window.egptSpoken = (token, ok) => {
    if (token !== speaking?.token) return;
    const { id } = speaking;
    speaking = null;
    mark(null);
    if (ok === false) return showError(new Error(t('Read aloud failed')));
    playAfter((x) => x.id === id);
  };

  let marked = null;
  function markFound(row) {
    marked?.classList.remove('found');
    marked = row;
    marked.classList.add('found');
  }
  function jump(q) {
    const at = shown.get(q.id) ?? (q.wid == null ? null : [...shown.values()].find((x) => x.m.wid === q.wid));
    if (at) return show(at, 'smooth');
    const none = () => showError(new Error(t('The quoted message is not in this chat.')));
    if (!q.text && q.wid == null) return none();
    reach({ ...(q.wid != null ? { wid: q.wid } : {}), ...(q.id ? { id: q.id } : {}), ts: q.ts, who: q.from, mine: mine(q), text: q.text ?? '', trunc: true, marks: [] }, q.text ? undefined : none);
  }
  function show(at, behavior) {
    found.hidden = true;
    follow = null;
    const top = Math.max(0, topOf(at.el) - scroller.clientHeight / 3);
    if (behavior === 'auto') setTop(top);
    else { stick = scroller.scrollHeight - top - scroller.clientHeight < 80; scroller.scrollTo({ top, behavior }); }
    markFound(at.el);
  }

  // Older than the panel (GET history, read from the transcript). older: the cursor above the first row (null: none;
  // undefined: not asked). gap: the cursor a window far back goes on from, a break under it.
  let older, gap = null, paging = false, stuck = false;   // stuck: a page did not load; again after leaving the top
  let turn = 0;   // a jump's: a page asked before it is dropped
  const gapBtn = h('button', { type: 'button', class: 'link gapmore', onclick: () => loadNewer() }, t('Load newer messages'));
  const locator = (m) => {
    const text = String(m.text ?? '');
    return { id: m.id, ...(m.wid != null ? { wid: m.wid } : {}), ts: m.ts, mine: m.from === 'operator', text: text.slice(0, HIT_CHARS), ...(text.length > HIT_CHARS ? { trunc: true } : {}), ...(m.file ? { file: m.file.name } : {}) };
  };
  // The oldest row that runs on without a break to the latest.
  const heldTop = () => [...shown.values()].find((x) => !x.windowed && !x.m.working)?.m;
  const fetchPast = (q) => api(`${chatPath(chatId)}/history?${new URLSearchParams(Object.entries(q).filter(([, v]) => v != null).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]))}`);
  const quietly = (e) => {
    if (e.status === 403 || e.status === 404) return false;   // no history for this chat or viewer
    say(t('Older messages could not be loaded.'));
    return true;
  };
  const dayHead = (ts) => h('div', { class: 'day' }, h('span', {}, dayLabel(ts)));
  const follows = (a, b) => a.from === b.from && stampOf(a.text, beings) === stampOf(b.text, beings) && b.ts - a.ts < GROUP_MS;
  function makeRow(m, cont, row = h('div', {})) {
    row.className = `msg ${mine(m) ? 'mine' : 'theirs'}${cont ? ' cont' : ''}`;
    if (!m.working) picks.row(row, m.id);
    fill(row, m);
    return row;
  }
  // The day line and the grouping where two runs of rows meet. joined: no break between them.
  function seam(prev, next, joined) {
    if (!next) return;
    const same = joined && !!prev && dayKey(prev.m.ts) === dayKey(next.m.ts);
    if (same) { next.head?.remove(); next.head = null; }
    else if (!next.head) next.el.before(next.head = dayHead(next.m.ts));
    next.el.classList.toggle('cont', same && follows(prev.m, next.m));
  }
  // Rows of older messages, put in by put(nodes); after: the entry they go under (null: the top), then: the one above.
  function insert(messages, put, { after = null, joined = true, windowed = false }) {
    const fresh = messages.filter((m) => !shown.has(m.id)), nodes = [], added = [];
    let prev = after;
    for (const m of fresh) {
      const same = !!prev && dayKey(prev.m.ts) === dayKey(m.ts);
      const x = { m, el: makeRow(m, same && follows(prev.m, m)), head: same ? null : dayHead(m.ts), windowed };
      if (x.head) nodes.push(x.head);
      nodes.push(x.el);
      added.push([m.id, prev = x]);
    }
    const all = [...shown], at = after ? all.findIndex(([, x]) => x === after) + 1 : 0;
    put(nodes);
    all.splice(at, 0, ...added);
    shown.clear();
    for (const [id, x] of all) shown.set(id, x);
    seam(prev, all[at + added.length]?.[1], joined);
    last ??= all.at(-1)?.[1].m ?? null;
    if (picks.active()) picks.redraw();
  }
  async function loadOlder() {
    const first = [...shown.values()].find((x) => !x.m.working);
    if (paging || stuck || !placed || older === null || !first) return;
    paging = true;
    const asked = turn;
    try {
      const r = await fetchPast(older === undefined ? { upto: locator(first.m) } : { before: older });
      if (gone || asked !== turn) return;
      const was = topOf(first.el) - scroller.scrollTop;   // the reading place stays
      insert(r.messages, (nodes) => list.prepend(...nodes), { windowed: !!gap });
      older = r.before ?? null;
      setTop(topOf(first.el) - was);
    } catch (e) {
      if (gone || asked !== turn) return;
      if (quietly(e)) stuck = true; else older = null;
    } finally { if (asked === turn) paging = false; }
  }
  async function loadNewer() {
    if (paging || !gap) return;
    paging = true;
    const asked = turn;
    try {
      const r = await fetchPast({ after: gap.after, upto: locator(heldTop()) });
      if (gone || asked !== turn) return;
      const above = [...shown.values()].filter((x) => x.windowed).at(-1) ?? null;
      insert(r.messages, (nodes) => gapBtn.before(...nodes), { after: above, joined: false, windowed: true });
      gap = r.after ? { after: r.after } : null;
      if (!gap) join();
    } catch (e) {
      if (!gone && asked === turn) quietly(e);
    } finally { if (asked === turn) paging = false; }
  }
  // The window has reached what is held: one run of rows again.
  function join() {
    gapBtn.remove();
    const all = [...shown.values()], k = all.findIndex((x) => !x.windowed);
    for (const x of all) x.windowed = false;
    seam(all[k - 1], all[k], true);
  }
  function dropWindow() {
    for (const [id, x] of [...shown]) if (x.windowed) { x.head?.remove(); x.el.remove(); shown.delete(id); }
    gapBtn.remove();
    gap = null;
    older = undefined;
  }
  // To a message not loaded: the node brings it, with what is between or a window on it. Not on disk: the card.
  async function reach(goto, absent = () => { found.replaceChildren(foundCard(goto, () => { found.hidden = true; })); found.hidden = false; }) {
    found.hidden = true;
    follow = null;
    if (gap) dropWindow();
    const top = heldTop(), asked = ++turn;
    paging = true;
    try {
      const at = { id: goto.id, wid: goto.wid, ts: goto.ts, mine: !!goto.mine, text: String(goto.text ?? '').slice(0, HIT_CHARS), trunc: !!goto.trunc || String(goto.text ?? '').length > HIT_CHARS || undefined, file: goto.file };
      const r = await fetchPast({ at, upto: top && locator(top) });
      if (gone || asked !== turn) return;
      if (r.messages.length) {
        const far = !!r.after;
        insert(r.messages, (nodes) => list.prepend(...nodes, ...(far ? [gapBtn] : [])), { joined: !far, windowed: far });
        gap = far ? { after: r.after } : null;
        older = r.before ?? null;
      }
      const hit = r.target != null && shown.get(r.target);
      if (hit) show(hit, 'auto'); else absent();
    } catch (e) {
      if (!gone && asked === turn && !quietly(e)) absent();
    } finally { if (asked === turn) paging = false; }
  }

  // Kept while unchanged, so a redraw loads nothing again.
  const avatars = new WeakMap();
  function avatarOf(row, m, person) {
    const emoji = m.emoji ?? (person ? stampOf(m.text, beings)?.emoji : null);
    const pic = emoji == null && person ? m.pic : null;
    const letter = (emoji ?? (person ? person.slice(0, 1).toUpperCase() : chat.emoji)) || '•';
    const key = JSON.stringify([letter, person, pic]);
    let had = avatars.get(row);
    if (had?.[0] !== key) avatars.set(row, had = [key, pic ? face({ of: chat.conversation, person, pic, letter }, h('span', { class: 'avatar face' })) : h('span', { class: 'avatar' }, letter)]);
    return had[1];
  }

  // A hold is the WebView's and selects the word; only one that ends with nothing selected opens the menu (a timer alone
  // would race the selection, and the menu would cover Quote). The tap ending it is not a click.
  const { hold, stop: stopPress } = press();
  const closeMenu = () => menu.close();
  const mores = new WeakMap();
  // One reaction per person.
  const QUICK = ['👍', '👎', '❓', '❤️', '😂', '🙏'];
  const mineBy = (by) => mine({ from: by }) || (!!chat.conversation && by === me);
  const mineOn = (m) => (m.reactions ?? []).filter((r) => mineBy(r.by)).map((r) => r.emoji);
  function reactTo(m, emoji, on) {
    if (chat.read_only) return;
    return api(`${chatPath(chatId)}/messages/${encodeURIComponent(m.id)}/reactions`, { method: 'POST', body: { emoji, on } }).then((r) => upsert(r.message), (e) => {
      if (gone) return;
      if (e.shut) shutChat(e.shut);
      say(whyNot(e, t('The reaction was not made.')));
    }).catch(showError);
  }
  const nameOf = (from) => (mine({ from }) ? t('You') : from);
  const reply = (m) => {
    replying = m;
    const first = String(m.text ?? '').trim().split('\n')[0];
    replyStrip.replaceChildren(h('span', { class: 'grow' }, icon('reply'), ` ${nameOf(m.from)}: ${first || (m.file ? m.file.name : '')}`),
      h('button', { type: 'button', class: 'x', 'aria-label': t('Cancel reply'), onclick: () => { replying = null; replyStrip.hidden = true; } }, icon('x')));
    replyStrip.hidden = false;
    box.input.focus();
  };
  const linkOf = (n, bubble) => { for (let x = n; x && x !== bubble; x = x.parentNode) if (x.classList?.contains('path') && /^a$/i.test(x.tagName)) return x; return null; };
  let toasts = 0;
  const say = (text, { open = null, stay = false } = {}) => toast.say(text, { stay, action: open ? [t('Open'), () => location.assign(`#/chat/${encodeURIComponent(open)}`)] : null });
  async function copySelected(ms) {
    const text = ms.map((m) => m.text).filter(Boolean).join('\n\n');
    picks.end();
    if (await copyText(text)) say(t('Copied.'));
  }
  async function saveSelected(ms) {
    picks.end();
    const kept = ms.filter(textOf);
    for (const m of kept) if (!saved.has(chat, m)) await saved.toggle(chat, m, mine(m));
    if (!gone && kept.every((m) => saved.has(chat, m))) say(t('Saved.'));
  }
  function startForward(ms) {
    const { go, left } = plan(chatId, ms);
    picking.forward({ count: go.length, left, onSend: (chats) => sendOn(go, chats) });
  }
  async function sendOn(messages, chats) {
    picks.end();
    const toChat = chats.length === 1 ? chats[0].title ?? '' : null, to = toChat ?? chats.length;
    const run = ++toasts, what = forwardLine(messages.length, to);
    let open = null;
    const going = () => { if (!gone && run === toasts) say(t('Forwarding {what}…', { what }), { open, stay: true }); };
    going();
    const r = await forward({ from: chatId, messages, chats, opened: (ids) => { if (toChat != null) open = ids[0] ?? null; going(); } });
    const trouble = [
      ...(r.queued ? [t('{n} queued, sends when back online', { n: r.queued })] : []),
      ...(r.failed ? [t('{n} not sent', { n: r.failed })] : []),
      ...(r.unread.length ? [t('Could not be read, not forwarded: {names}', { names: r.unread.join(', ') })] : [])];
    const sent = !r.sent ? [] : !trouble.length ? [t('Forwarded {what}', { what })]
      : [toChat != null ? t('Forwarded {what}', { what: forwardLine(r.sent, toChat) }) : t('{n} sent', { n: r.sent })];
    if (gone) { if (trouble.length) showError(new Error(trouble.join(' · '))); return; }
    if (run === toasts) say([...sent, ...trouble].join(' · '), { open, stay: !!trouble.length });
  }
  function selectText(bubble) {
    const md = bubble?.querySelector('.md'), sel = document.getSelection();
    if (!md || !sel) return;
    const r = document.createRange();
    r.selectNodeContents(md);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  function offer(m, bubble, link, at) {
    const own = mineOn(m);
    const act = (f) => () => { closeMenu(); f(); };
    const pick = (e) => act(() => reactTo(m, e, !own.includes(e)));
    const other = h('input', { class: 'emojiin', placeholder: t('emoji'), maxlength: 16, 'aria-label': t('Other emoji'),
      onkeydown: (e) => { if (e.key === 'Enter' && other.value.trim()) pick(other.value.trim())(); } });
    const quick = [...QUICK.map((e) => h('button', { type: 'button', class: own.includes(e) ? 'on' : '', onclick: pick(e) }, e)), other];
    const reactions = { el: h('div', { class: 'reactrow' }, ...quick), stops: quick };
    const item = (name, label, run) => [[icon(name), h('span', {}, label)], run];
    const hit = link && links?.hit(link.dataset?.path);
    const select = m.text ? item('text-select', t('Select text'), () => selectText(bubble)) : null;
    const dirOf = hit && hit.path.slice(0, Math.max(0, hit.path.lastIndexOf('/')));
    const row = shown.get(m.id)?.el;
    menu.open(null, [
      ...(hit ? [h('div', { class: 'menutitle' }, hit.name),
        item('external-link', t('Open'), () => { location.hash = (hit.type === 'dir' ? folderHref : fileHref)(hit.conversation, hit.path); }),
        item('folder', t('Go to folder'), () => { location.hash = folderHref(hit.conversation, dirOf); }),
        ...(hit.type === 'file' ? [h('a', { href: BASE + folderFilePath(hit.conversation, hit.path), download: hit.name, onclick: (e) => { closeMenu(); openInApp(e, hit); } }, icon('download'), h('span', {}, t('Download')))] : []),
        item('copy', t('Copy path'), () => copyText(hit.path)), ...(select ? [select] : [])] : []),
      ...(chat.read_only ? [] : [reactions, item('reply', t('Reply'), () => reply(m))]),
      item('forward', t('Forward'), () => startForward([shown.get(m.id)?.m ?? m])),
      item('circle-check', t('Select'), () => { dropdown.close(); attach.close(); picks.start(m.id); }),
      ...(speakable(m) ? [item('volume-2', t('Read aloud'), () => speak(m))] : []),
      ...(m.text ? [...(chat.read_only ? [] : [item('quote', t('Quote message'), () => box.add(`${asQuote(clip(m.text))}\n\n`))]),
        item('copy', t('Copy'), () => copyText(m.text)), ...(hit ? [] : [select])] : []),
      ...(saved.can && textOf(m) ? [item('star', saved.has(chat, m) ? t('Unsave') : t('Save'), () => saved.toggle(chat, m, mine(m)))] : [])],
    { focus: () => mores.get(row)?.focus() }, at);
  }
  scroller.addEventListener('wheel', closeMenu, { passive: true });
  scroller.addEventListener('scroll', stopPress);
  // The WebView sends contextmenu for a hold on a path.
  function holdable(bubble, m) {
    hold(bubble, { native: (e) => !!linkOf(e.target, bubble) || !!e.target?.closest?.('.quoted'), open: (e) => offer(m, bubble, linkOf(e.target, bubble), e.clientX || e.clientY ? e : bubble) });
  }

  // A redraw would lose a bubble's selection, so it waits.
  const deferred = new Map();
  const selectedIn = (el) => {
    const sel = document.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    for (let x = sel.getRangeAt(0).commonAncestorContainer; x; x = x.parentNode) if (x === el) return true;
    return false;
  };
  const redrawDeferred = () => {
    if (!deferred.size || document.getSelection?.()?.toString().trim()) return;
    for (const [row, id] of [...deferred]) { deferred.delete(row); const at = shown.get(id); if (at?.el === row) fill(row, at.m); }
  };
  document.addEventListener('selectionchange', redrawDeferred);
  const markSaved = (el, m) => el.classList.toggle('saved', !m.working && !!textOf(m) && saved.has(chat, m));
  function drawSaved() {
    for (const { m, el } of shown.values()) markSaved(el, m);
    savedList.draw();
  }
  const unheard = saved.on(() => { if (!gone) drawSaved(); });
  function fill(el, m) {
    markSaved(el, m);
    if (selectedIn(el)) { deferred.set(el, m.id); return; }
    const own = mine(m);
    const person = chat.conversation && !own && m.name ? m.name : null;
    const reacted = !!m.reactions?.length;
    el.classList.toggle('streaming', m.done === false);
    el.classList.toggle('reacted', reacted);
    const q = m.reply_to;
    // Keeps an open keyboard up.
    const more = h('button', { type: 'button', class: 'more', 'aria-label': t('Message options'), 'aria-haspopup': 'true', onpointerdown: (e) => e.preventDefault(), onclick: (e) => offer(m, bubbleOf(e.currentTarget), null, e.currentTarget) }, icon('ellipsis'));
    mores.set(el, more);
    const bubble = h('div', { class: 'bubble' },
      person ? h('div', { class: 'who' }, person) : null,
      q ? h('button', { type: 'button', class: 'quoted', title: t('Go to the quoted message'), onclick: () => jump(q) }, q.from ? h('span', { class: 'qwho' }, nameOf(q.from)) : null, q.text ?? '') : null,
      m.file ? fileView(m.file, () => fill(el, m), m.id, m.ts) : null,
      m.transcript && m.text ? h('button', { type: 'button', class: 'transcript', 'aria-expanded': String(!folded.has(m.id)),
        onclick: () => { if (!folded.delete(m.id)) folded.add(m.id); fill(el, m); keep(); } }, t('transcript'), ' ', icon(folded.has(m.id) ? 'chevron-right' : 'chevron-down')) : null,
      m.text && (!m.transcript || !folded.has(m.id)) ? h('div', { class: 'md', html: links && !own ? links.html(m.text) : renderMarkdown(m.text) }) : null,
      h('div', { class: 'meta' }, m.note ? h('span', { class: 'tag' }, t('note')) : null, m.edited ? t('edited · ') : null,
        h('span', { class: 'savedmark', role: 'img', 'aria-label': t('Saved|mark'), title: t('Saved|mark') }, icon('star')), hhmm(m.ts), m.done === false ? h('span', { class: 'dots' }, ' …') : null,
        m.working ? null : more),
      el === footAt ? foot : null,
      reacted ? h('div', { class: 'reactions' }, m.reactions.map((r) => h('span', { class: `reaction${mineBy(r.by) ? ' mine' : ''}`, title: r.by, ...(mineBy(r.by) ? { onclick: () => reactTo(m, r.emoji, false) } : {}) }, r.emoji))) : null);
    if (!m.working) holdable(bubble, m);
    el.replaceChildren(...(own ? [] : [avatarOf(el, m, person)]), bubble);
    if (links && !own && m.text && m.done !== false) {
      links.look(m.text).then((more) => { const at = shown.get(m.id); if (more && !gone && at?.el === el) fill(el, at.m); });
    }
  }

  function drawBadge() {
    clearTimeout(tick);
    work = jobs.now();
    clock.clear();
    const { running, recent } = work, s = settled(recent);
    workRow.replaceChildren(markIcon(running.length ? 'running' : s), h('span', {}, t('Work'), h('span', { class: 'sub' }, running.length ? runningSaid() : stateWord(s))));
    workDot.hidden = !running.length;
    if (running.length || recent.length) tick = setTimeout(drawBadge, 30_000);
    labelName();
    drawFoot();
  }
  // With the time of the one running longest.
  const runningSaid = () => [`${t('{n} running', { n: work.running.length })} · `, clock.said([...work.running].sort(byRank).at(-1))];
  function drawFoot() {
    const { running, recent } = work, s = settled(recent);
    foot.hidden = !running.length && !recent.length;
    if (foot.hidden) return;
    const said = running.length
      ? [markIcon('running'), ' ', runningSaid()]
      : [markIcon(s), ` ${stateWord(s)}: ${recent.map((x) => x.title).join(', ')}`];
    foot.replaceChildren(h('button', { type: 'button', class: 'worksum', 'aria-expanded': String(footOpen), onclick: () => { footOpen = !footOpen; drawBadge(); keep(); } }, said),
      ...(footOpen ? [h('ul', { class: 'workitems' }, [...running, ...recent].map((x) => h('li', {}, markIcon(x.state), ` ${x.title} · ${stateWord(x.state)} · `, clock.said(x))))] : []));
  }
  const jobs = chatWork(() => chat, drawBadge, { notes: () => saved.refresh() });
  drawBadge();

  function removeRow(id) {
    const at = shown.get(id);
    if (!at) return;
    const day = at.el.previousElementSibling, next = at.el.nextElementSibling;
    at.el.remove();
    if (day?.className === 'day' && (!next || next.className === 'day')) { day.remove(); at.head = null; }
    shown.delete(id);
    last = [...shown.values()].at(-1)?.m ?? null;
    if (picks.active()) picks.redraw();
  }
  function upsert(m, reuse = null) {
    if (m.kind === 'work') return;
    if (m.gone) return removeRow(m.id);
    const had = shown.get(m.id);
    if (!had && !reuse && m.file && mine(m)) reuse = taken(uploads.claim(chatId, m), m.id);
    if (had && m.seq < had.m.seq) return;   // an older copy: a POST's answer after its edit
    if (had) {
      const settled = ready && m.done && !had.m.done && !mine(m) && !document.hidden;   // a stream's line is in a door's transcript once it settles
      const came = had.m.working && !m.working;   // the turn's row is its reply now: a message from here on
      if (came) { picks.row(had.el, m.id); footAt = had.el; }
      had.m = m; fill(had.el, m);
      if (came && !stick) { below++; drawDown(); }
      if (picks.active()) picks.redraw();
      if (settled) seeAgain();
      if (follow) followStep();
      else if (stick) toBottom();
      return;
    }
    let cont = false, head = null;
    if (!last || dayKey(last.ts) !== dayKey(m.ts)) list.append(head = dayHead(m.ts));
    else cont = follows(last, m);
    const row = reuse ?? h('div', {});
    if (!mine(m) && !m.working) { footAt = row; if (ready && !document.hidden) seeAgain(); }
    list.append(makeRow(m, cont, row));
    shown.set(m.id, { m, el: row, head });
    last = m;
    if (picks.active()) picks.redraw();
    if (!placed) return;
    if (mine(m)) { stick = true; follow = null; toBottom(); }
    else if (stick) { follow = row; followStep(); }
    else if (!m.working) { below++; drawDown(); }
  }

  function connect() {
    clearTimeout(retry);
    es?.close();
    es = new EventSource(`${BASE}${chatPath(chatId)}/events?since=${seq}`);
    es.onopen = () => {
      fails = 0; live.classList.add('on');
      for (const [id, at] of [...shown]) if (at.m.working) removeRow(id);
      if (dropped && !document.hidden) seeAgain();   // the node may have restarted with a new UI
      if (dropped) saved.refresh();
      dropped = false;
    };
    es.onmessage = (e) => { const m = JSON.parse(e.data); seq = Math.max(seq, m.seq); upsert(m); };
    es.onerror = () => {
      live.classList.remove('on');
      dropped = true;
      if (es?.readyState !== EventSource.CLOSED) return;   // otherwise the browser reconnects by itself
      es = null;
      later();
    };
  }
  const later = () => { if (!gone) retry = setTimeout(catchUp, Math.min(30_000, 1000 * 2 ** fails++)); };
  // The browser gave up: the read says why (a 401 renews the session).
  async function catchUp() {
    if (gone) return;
    try {
      const r = await api(`${chatPath(chatId)}/messages?since=${seq}`);
      if (gone) return;
      for (const m of r.messages) upsert(m);
      seq = Math.max(seq, r.seq);
      connect();
    } catch (e) {
      showError(e);
      if (e.status !== 401 && e.status !== 404) later();
    }
  }
  const onShow = () => {
    if (!document.hidden && ready) seeAgain();
    if (!document.hidden && !es && !gone) { clearTimeout(retry); catchUp(); }
  };
  document.addEventListener('visibilitychange', onShow);

  function hdMark() {
    if (photoQuality() === 'original' || !staged.some((f) => !asFile.has(f) && shrinkable(f.type))) return [];
    const label = isHd() ? t('Photo quality: HD') : t('Photo quality: Standard');
    return [h('button', { type: 'button', class: `chip hd${isHd() ? ' on' : ''}`, 'aria-pressed': String(isHd()), 'aria-label': label, title: label,
      onclick: () => { hdNow = !isHd(); drawChips(); } }, 'HD')];
  }
  function drawChips() {
    chips.replaceChildren(...hdMark(), ...staged.map((f) => {
      const label = `${f.name} · ${size(f.size)}`;
      const x = h('button', { type: 'button', class: 'x', 'aria-label': t('Remove {name}', { name: f.name }), onclick: () => unstage(f) }, icon('x'));
      return thumbs.has(f)
        ? h('span', { class: 'chip pic' }, h('button', { type: 'button', class: 'peek', 'aria-label': t('Preview {name}', { name: f.name }), onclick: () => previewStaged(f) }, h('img', { src: thumbs.get(f), alt: '', onload: (e) => dims.set(f, [e.target.naturalWidth, e.target.naturalHeight]) }), label), x)
        : h('span', { class: 'chip' }, icon('paperclip'), ` ${label}`, x);
    }));
    chips.hidden = !staged.length;
  }
  const release = (f) => { const u = thumbs.get(f); if (u) URL.revokeObjectURL(u); thumbs.delete(f); };
  function unstage(f) {
    const i = staged.indexOf(f);
    if (i >= 0) staged.splice(i, 1);
    release(f);
    drawChips();
  }
  function stage(files, asIs) {
    for (const f of files) { staged.push(f); if (asIs) asFile.add(f); if (isImage(f.type)) thumbs.set(f, URL.createObjectURL(f)); }
    drawChips();
    box.input.focus();
  }
  for (const from of [gallery, camera, picker]) from.addEventListener('change', () => { stage(from.files, from === picker); from.value = ''; });
  const stageDropped = (files) => {
    if (chat.read_only) return;
    if (shownPane !== 'chat') history.back();
    stage(files, true);
  };

  function view(items, at, more) {
    if (viewer || at < 0) return;
    viewer = imageViewer(items, at, () => { viewer = null; }, more);
    el.append(viewer.el);
  }
  function viewImages(fileId) {
    const all = [...shown.values()].map(({ m }) => ({ f: m.file, here: m.file && uploads.local(chatId, m.id) }))
      .filter(({ f, here }) => f && (here || (f.ready !== false && (isImage(f.mime) || isVideo(f.mime)))));
    view(all.map(({ f, here }) => ({ src: here?.url ?? fileUrl(f.id), name: f.name, video: isVideo(f.mime),
      actions: () => (f.ready === false ? [] : [h('a', { class: 'btn', href: fileUrl(f.id), download: f.name, onclick: (e) => openInApp(e, f) }, t('Download'))]) })),
    all.findIndex(({ f }) => f.id === fileId));
  }
  function previewStaged(file) {
    const files = staged.filter((f) => thumbs.has(f));
    view(files.map((f) => ({ src: thumbs.get(f), name: f.name,
      actions: () => [h('button', { type: 'button', class: 'btn', onclick: () => { unstage(f); viewer?.close(); } }, t('Remove'))] })),
    files.indexOf(file));
  }

  // With files, the text is the first one's caption.
  function send() {
    if (!box.input.value.trim() && !staged.length) return;
    const files = staged.splice(0);
    const urls = files.map((f) => thumbs.get(f));
    files.forEach((f) => thumbs.delete(f));
    const quality = photoQuality() === 'original' ? 'original' : isHd() ? 'hd' : 'standard';
    hdNow = null;
    const how = (f) => howToSend(f.type, quality, asFile.has(f));
    const text = box.take();
    drawChips();
    if (!files.length) {
      deliver({ text, id: newId(), reply: replying?.id });
      replying = null;
      replyStrip.hidden = true;
    }
    const batch = files.length > 1 ? newId() : null;
    files.forEach((file, i) => deliver({ file, ...how(file), url: urls[i], dims: dims.get(file), text: i === 0 && text.trim() ? text : '', id: newId(), batch: batch && { id: batch, count: files.length, index: i } }));
  }

  const rows = new Map();
  // Sends go on without this view.
  function deliver(p) {
    let settled = false;
    uploads.add(chatId, { ...p, settle: () => { if (!settled) { settled = true; box.settled(p.text); } } });
    stick = true;
    follow = null;
    toBottom();
  }
  function rowOf(item) {
    let r = rows.get(item);
    if (r) return r;
    const { file, text } = item;
    const status = h('span', {}), acts = h('span', { class: 'acts' });
    const bar = file ? h('progress', { class: 'upbar', max: 1 }) : null;
    let pic = null;
    if (file && item.url && uploads.isMedia(file.type)) {
      pic = thumbOf({ url: item.url, mime: file.type }, file.name, item.dims);
      pic.open = () => view([{ src: item.url, name: file.name, video: isVideo(file.type), actions: () => [] }], 0);
    }
    const el = h('div', { class: 'msg mine sending' }, h('div', { class: 'bubble' },
      !file ? null : pic ? h('div', { class: 'sentmedia' }, pic, bar)
        : h('div', { class: 'filecard' }, h('span', { class: 'fileicon' }, icon('paperclip')), h('span', { class: 'grow' }, h('span', { class: 'fname' }, file.name), h('span', { class: 'sub' }, size(file.size)), bar)),
      text ? h('div', { class: 'md', html: renderMarkdown(text) }) : null,
      h('div', { class: 'meta' }, status, acts)));
    rows.set(item, r = { el, status, acts, bar, pic });
    pendingBox.replaceChildren(...uploads.outbox(chatId).map((x) => rows.get(x)?.el).filter(Boolean));
    return r;
  }
  function draw(item) {
    if (item.msgId && item.state === 'going') return;
    const { el: row, status, acts, bar, pic } = rowOf(item);
    const waits = item.state === 'held' || item.state === 'waiting', failed = item.state === 'failed';
    row.classList[failed ? 'add' : 'remove']('failed');
    row.classList[waits ? 'add' : 'remove']('queued');
    if (bar) { bar.hidden = item.state !== 'going'; bar.value = item.progress ?? 0; }
    status.textContent = failed ? item.error : waits ? t('queued, sends when back online') : pic ? '' : item.file ? t('uploading…') : t('sending…');
    const button = (text, run) => h('button', { type: 'button', class: 'link', onclick: run }, text);
    acts.replaceChildren(...(failed || item.state === 'waiting' ? [
      ...(item.status === 413 || item.shut ? [] : [button(t('Retry'), () => uploads.retry(item))]),
      button(t('Discard'), () => uploads.discard(item))] : []));
  }
  function taken(item, msgId) {
    const r = item && rows.get(item);
    if (!r) return null;
    rows.delete(item);
    if (r.pic) media.set(msgId, r.pic);
    r.el.remove();
    return r.el;
  }
  function onUpload(kind, item, message) {
    if (kind === 'gone') { rows.get(item)?.el.remove(); rows.delete(item); return; }
    if (kind === 'progress') { const r = rows.get(item); if (r?.bar) r.bar.value = item.progress; return; }
    if (kind !== 'sent') { if (item.state === 'failed' && item.shut) shutChat(item.shut); draw(item); return keep(); }
    const row = taken(item, message.id);
    if (message.file && item.dims) keepSize(message.file.id, ...item.dims);
    upsert(message, row);
    const had = shown.get(message.id);
    if (had?.m.file) fill(had.el, had.m);   // so a failure that came before this answer can be retried
    keep();
  }
  const unwatch = uploads.watch(chatId, onUpload);
  uploads.outbox(chatId).forEach(draw);

  const scrollKey = `egpt-scroll:${chatId}`;
  function scrolled() {
    try { const v = sessionStorage.getItem(scrollKey); sessionStorage.removeItem(scrollKey); return v == null ? null : Number(v); } catch (e) { showError(e); return null; }
  }
  function keepScroll() {
    if (stick || !/^#\/(?:view|folder|file)\//.test(location.hash)) return;
    const past = older !== undefined && [...shown.values()].find((x) => topOf(x.el) >= scroller.scrollTop);
    if (past) return keepGoto(chatId, locator(past.m));
    try { sessionStorage.setItem(scrollKey, String(scroller.scrollTop)); } catch (e) { showError(e); }
  }

  function onTab(name) {
    const was = shownPane;
    if (was === 'chat' && name !== 'chat') { left = stick ? null : scroller.scrollTop; follow = null; closeMenu(); picks.end(); }
    shownPane = name;
    el.setAttribute('data-tab', name);
    paneEl.textContent = name === 'media' ? t('Media') : name === 'links' ? t('Links') : '';
    paneEl.hidden = name === 'chat';
    if (name === 'chat' && was !== 'chat') { if (left == null) toBottom(); else setTop(left); }
    labelName();
  }
  // So Back returns to the messages.
  function openPane(name) {
    history[shownPane === 'chat' ? 'pushState' : 'replaceState']({ pane: name, chat: chatId }, '');
    tabs.show(name);
  }
  const paneOfEntry = () => (globalThis.history?.state?.chat === chatId ? history.state.pane : 'chat');
  // An entry of its own, so Back closes it.
  const savedEntry = () => !!globalThis.history?.state?.saved;
  function openSaved() {
    closeMenu();
    history.pushState({ pane: shownPane, chat: chatId, saved: true }, '');
    savedList.open();
  }
  function closeSaved() {
    savedList.close();
    if (savedEntry()) history.back();
    nameBtn.focus();
  }
  const loadedOf = (x) => [...shown.values()].find(({ m }) => saved.is(chat, m, x.id));
  function goSaved(x) {
    savedList.close();
    const fromPane = shownPane !== 'chat';
    if (fromPane) tabs.show('chat');
    if (savedEntry()) history.go(fromPane ? -2 : -1);
    land(asHit(x.ref, x.text), loadedOf(x), 'smooth');
  }
  const onPop = () => { dropdown.close(); if (!savedEntry()) savedList.close(); const name = paneOfEntry(); if (name !== shownPane) tabs.show(name); };
  window.addEventListener('popstate', onPop);

  // To a message of a search result or a saved one.
  const loaded = (goto) => shown.get(findHit([...shown.values()].map(({ m }) => m), goto)?.id);
  function land(goto, at = loaded(goto), behavior = 'auto') {
    if (at) show(at, behavior); else reach(goto);
  }
  let sought = null;   // a message the saved copy lacks, sought once the node answers
  const seek = () => { const goto = sought; sought = null; if (goto) land(goto); };
  function describe(chats, status) {
    chat = chats.find((c) => c.id === chatId) ?? chat;
    me = status?.you?.name ?? null;
    if (status?.beings) beings = [...status.beings, ...linkedNodes().flatMap((n) => n.beings)];
    if (chat.kind !== 'dm' && status?.you?.role !== 'guest') { hasFolder = true; links ??= pathLinks(chatId); }
    canCall = typeof window.egptNative?.startCall === 'function' && chat.kind !== 'dm' && status?.you?.role !== 'guest' && !!chat.being;
    titleEl.textContent = chat.title ?? chatId;
    if (!chat.conversation) avatarEl.textContent = chat.emoji || '•';
    else {
      const now = JSON.stringify([chat.conversation, chat.pic, chat.group]);
      if (now !== faced) face({ of: chat.conversation, pic: chat.pic, group: chat.group }, avatarEl);
      faced = now;
    }
    netEl.replaceChildren(netIcon(chat.surface ?? 'app'));
    drawShut();
    drawBadge();
    drawSaved();
  }
  let shutFor = null;   // the reason drawn in the composer's place
  function drawShut() {
    const why = chat.read_only ?? null;
    if (why === shutFor) return;
    shutFor = why;
    box.shut(why && h('div', { class: 'readonly' }, readOnlySaid(why)));
    if (why) { replying = null; replyStrip.hidden = true; }
  }
  function shutChat(why) { chat = { ...chat, read_only: why }; closeMenu(); drawShut(); }
  function lay(first, live = true) {
    none.remove();
    for (const m of first.messages) if (JSON.stringify(shown.get(m.id)?.m) !== JSON.stringify(m)) upsert(m);
    seq = first.seq;
    if (placed) return void (live && seek());
    placed = true;
    follow = null;
    const back = scrolled(), goto = takeGoto(chatId);
    if (back == null) toBottom();
    else setTop(back);
    if (goto) { if (live || loaded(goto)) land(goto); else sought = goto; }
    if (paneOfEntry() !== 'chat') tabs.show(paneOfEntry());
  }
  const none = h('p', { class: 'muted pad' }, t('This chat has not been saved on this phone.'));
  const unsaved = () => { if (!gone && !placed) list.replaceChildren(none); };
  let waited = null;

  let answered = false;
  // Draft, place and menus stay.
  async function load() {
    try {
      saved.load().then(() => { if (!gone && picks.active()) picks.redraw(); });
      const [chats, first, status] = await Promise.all([api('chats'), api(`${chatPath(chatId)}/messages?since=0`), api('status').catch(() => null)]);
      answered = true;
      clearTimeout(waited);
      if (gone) return;
      describe(chats, status);
      lay(first);
      ready = true;
      sendQueued();
      seeing(chat);
      connect();
    } catch (e) {
      if (gone) return;
      showError(e);
      if (unanswered(e)) unsaved();
      titleEl.textContent = chat.title ?? chatId;
      labelName();
      seek();
    }
  }
  function sendQueued() {
    for (const q of queuedFor(chatId)) {
      const item = uploads.outbox(chatId).find((x) => x.id === q.id);
      if (!item) deliver({ text: q.text, id: q.id, queued: q });
      else if (item.state === 'held') uploads.retry(item);
    }
    for (const item of uploads.outbox(chatId)) if (item.state === 'waiting') uploads.retry(item);
  }
  (() => {
    try {
      const c = JSON.parse(localStorage.getItem('egpt-chats-cache'));
      if (c?.chats?.some((x) => x.id === chatId)) describe(c.chats, { you: { role: c.guest ? 'guest' : 'operator' } });
    } catch { }
    // A node that does not answer is not waited for.
    Promise.all(['chats', `${chatPath(chatId)}/messages?since=0`, 'status', 'node/work'].map(savedCopy)).then(([chats, first, status, work]) => {
      if (gone || answered) return;
      jobs.seed(work);
      if (chats) describe(chats, status);
      if (first) { lay({ ...first, messages: first.messages.filter((m) => !m.working) }, false); sendQueued(); }
      else if (isOffline()) unsaved();
      else waited = setTimeout(unsaved, WAIT_MS);
    });
  })();
  load();
  window.addEventListener('egpt-back', load);

  // Android's Back (app.js).
  function back() {
    if (viewer) viewer.back();
    else if (savedList.isOpen()) closeSaved();
    else if (!dropdown.el.hidden) dropdown.close();
    else if (!attach.el.hidden) attach.close();
    else if (!menu.el.hidden) closeMenu();
    else if (picking.back()) return true;
    else if (picks.end()) return true;
    else if (!found.hidden) found.hidden = true;
    else if (shownPane !== 'chat') { tabs.show('chat'); history.back(); }
    else return false;
    return true;
  }

  const onKey = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (savedList.isOpen()) { e.preventDefault(); closeSaved(); }
    else if (menu.el.hidden && (picking.back() || picks.end())) e.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  return {
    el,
    chatId,
    back,
    onResize: () => { keep(); menu.place(); },
    stage: stageDropped,
    dispose() {
      keepScroll();
      gone = true; window.removeEventListener('egpt-back', load); window.removeEventListener('popstate', onPop); dropdown.close(); attach.close(); clearTimeout(retry); clearTimeout(tick); clock.dispose(); clearTimeout(waited); jobs.stop(); es?.close(); es = null; document.removeEventListener('visibilitychange', onShow);
      document.removeEventListener('keydown', onKey); toast.hide(); picking.dispose(); savedList.dispose(); unheard();
      stopSpeech(); delete window.egptSpoken; stopPress(); attachHold.stop(); closeMenu(); quoter.dispose(); document.removeEventListener('selectionchange', redrawDeferred);
      box.dispose();
      voice?.dispose();
      viewer?.dispose();
      fetched.dispose();
      tabs.dispose();
      staged.forEach(release);
      unwatch();
    },
  };
}
