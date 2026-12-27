// chat.js — one chat: its messages (GET …/messages), live over SSE (…/events, resumed from the last seq), edits in place
// by id; the composer sends text (POST …/messages) and files (POST …/files), each with a client id so a retry is safe.
// The header's name (avatar, title) opens the chat's dropdown: Call, Media, Links, Folder, Work, only what applies.
// Work messages (v0.6) are not shown, nor trusted: the dropdown's Work row says what runs for the chat now (chatWork, work.js:
// the node's registry) and opens the chat's work queue, a dot on the avatar while something runs; a footer under the being's last
// message says it too, its items on a tap.
// Images open in the viewer over the chat (viewer.js): the chat's, from a message; a staged one, from its chip.
// 📎 opens Gallery, Camera, File; how a photo goes is photo.js's. Sends are uploads.js's: they go on without this view, a photo shown from the phone's copy.
// An upload whose save failed (file.failed, v0.7): a tap sends it again from the File this view still holds, else opens
// the picker to choose it again.
// Text selected in a bubble shows Quote (quote.js). A hold on a bubble selects natively; the menu (⋯ in its meta line, or a
// hold that ends with nothing selected) offers the reactions, Reply, Forward (forward.js), Select (select.js), Quote message, Copy and Select text; held on a path of the folder, that file's menu first (folder.js). Reply shows a strip over the
// composer; the next text goes with reply_to, and the bubble quotes its message in a small header, a tap on it going there. In a door they are made on
// its real chat: your reaction there is shown under your name (status.you), a message with no id in the chat yet says so.
// A message's reactions (the emoji train, the steer ack, yours) are chips at its bubble's corner, redrawn as each edit comes;
// a bubble held offers a quick row of reactions (👍 👎 ❓ ❤️ 😂 🙏 and any other), yours again takes it off.
// 🎤 (voice.js) records a voice note and sends it as a file with X-Voice: 1: in a being's chat the node transcribes it for the being,
// in a door it is posted on the real chat as audio.
// Call (the app's, egptNative.startCall) opens the call screen: talk with the chat's being, in its own chat, hands-free (the app listens, sends what is said as a voice note, reads the answer aloud).
// Media and Links (chat-tabs.js): the chat's files and links, by node request, in the chat's place; a history entry, so Back returns
// to the messages where they were. Folder opens the chat's conversation folder (folder.js, an operator's, not in a DM); a path of it in a being's message is a link.
// Audio (a voice note) plays inline, one <audio> per file kept across redraws, its transcript open under it (a tap folds it).
// One ending starts the next below: its audio, else its text read aloud (Read aloud in the menu starts the chain from a text
// message; the phone's voice, egptNative.speak, else the browser's, speechSynthesis; neither: no item). The row read is marked and
// ⏹ stops it; a message neither playable nor readable is passed over; a failed voice (egptSpoken(token, false)) stops the chain.
// A door (v1.3) is its chat: a person's line says who (name); one that takes no line (read_only) says why instead of a composer.
// Opened, and with each line from another while it is shown, the chat is seen (unread.js): up to the newest line its card, in the chats
// list, names (`in`); a hidden page marks nothing, and does when shown again.
import { api, newId, chatPath, fileUrl, folderFilePath, openInApp, BASE } from './api.js';
import { queueSend, queuedFor, unqueue, isOffline, unanswered, savedCopy, WAIT_MS } from './offline.js';
import { h, header, hhmm, dayKey, dayLabel, size, showError, face, desktop, isAudio } from './dom.js';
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
import { markIcon, chatWork, minutesOf, settled, stateWord } from './work.js';
import { icon } from './icons.js';
import { folderHref, fileHref, pathLinks } from './folder.js';
import { recorder, voiceSupported } from './voice.js';
import { netIcon } from './net.js';
import { markSeen } from './unread.js';
import { takeGoto, findHit, foundCard } from './find.js';
import { press } from './press.js';
import { saved, textOf } from './saved.js';
import { photoQuality, shrinkable, howToSend } from './photo.js';
import * as uploads from './uploads.js';
import { selection } from './select.js';
import { sendTo, forwardLine } from './sendto.js';
import { plan, forward } from './forward.js';

const GROUP_MS = 5 * 60_000;   // a sender's messages this close share one avatar
const IMG_RETRIES = 3;          // a thumbnail that fails loads again after 1, 2, 4 s
const TOAST_MS = 6000;
const SIZES_KEY = 'egpt-img-sizes', SIZES_MAX = 500, THUMB_H = 320;   // THUMB_H: app.css's
// Each image's size as it was first seen on this phone, so its room is held while it loads: { file id: [width, height] }.
const sizes = () => { try { return JSON.parse(localStorage.getItem(SIZES_KEY)) ?? {}; } catch { return {}; } };
function keepSize(id, w, h) {
  if (!(w > 0) || !(h > 0)) return;
  const all = sizes(), k = Math.min(1, THUMB_H / h);
  all[id] = [Math.round(w * k), Math.round(h * k)];
  for (const old of Object.keys(all).slice(0, -SIZES_MAX)) delete all[old];
  try { localStorage.setItem(SIZES_KEY, JSON.stringify(all)); } catch { /* full or blocked */ }
}
const isImage = (mime) => /^image\//.test(mime ?? '');
const isVideo = (mime) => /^video\//.test(mime ?? '');

export function chatView(chatId) {
  let chat = { id: chatId, emoji: '' };
  let me = null;   // the operator's name: what a reaction of yours in a door is shown under
  let beings = [];   // this node's and every linked node's: a line one of them posted through an account shows its emoji
  // The viewer's own line: the operator's; a guest's (v1.0), whose chats are its own. In a DM, the side the other is not.
  const isGuest = (from) => String(from ?? '').startsWith('guest:');
  const mine = (m) => (chat.kind === 'dm' ? (isGuest(chat.person?.id) ? m.from === 'operator' : isGuest(m.from)) : m.from === 'operator' || isGuest(m.from));
  const live = h('span', { class: 'live', title: t('live') });
  const titleEl = h('span', { class: 'chatttl' }, '…');
  const paneEl = h('span', { class: 'sub', hidden: true });   // which pane is open
  const avatarEl = h('span', { class: 'avatar sm face' });
  let faced = null;
  const workDot = h('span', { class: 'workdot', hidden: true });
  const netEl = h('span');
  let shownPane = 'chat', left = null;   // chat | media | links; the messages' place while a pane is over them (null: the bottom)
  let canCall = false, hasFolder = false;
  const nameBtn = h('button', { type: 'button', class: 'chatname', 'aria-haspopup': 'true', 'aria-expanded': 'false',
    onclick: () => (dropdown.el.hidden ? openDropdown() : dropdown.close()) },
  h('span', { class: 'avatarbox' }, avatarEl, workDot), netEl, h('span', { class: 'chatlines' }, titleEl, paneEl), icon('chevron-down'));
  const dropdown = rowMenu({ cls: 'dropdown', toggle: nameBtn, onClose: () => nameBtn.setAttribute('aria-expanded', 'false') });
  const workRow = h('span', { class: 'worksaid' });   // the Work row's words, redrawn in place while the dropdown is open
  // A call with the chat's being: only in an app that has egptNative.startCall (the call screen is the app's), never in a DM or a guest's chat. A door's opens the being's own chat and calls there: nothing said is posted on the real chat.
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
      ...(work.running.length || work.recent.length ? [[workRow, () => { location.hash = `#/work/${encodeURIComponent(chatId)}`; }]] : []),
    ], nameBtn);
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
  let replying = null;   // the message the next text answers
  const voice = voiceSupported() ? recorder({ onVoice: (file) => deliver({ file, text: '', id: newId(), voice: true }) }) : null;
  const replyStrip = h('div', { class: 'ref replystrip', hidden: true });
  // A tap opens the gallery; a hold, the sheet with the camera and the files too. A desktop's click: the file picker.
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
    within: (r) => (bubbleOf(r.commonAncestorContainer) ? {} : null),
    onQuote: (text) => box.add(`${asQuote(text)}\n\n`),
  });
  const menu = rowMenu({ cls: '', label: t('Message options'), pane: () => pane });
  const newCount = h('span', { class: 'unread n', hidden: true });
  const down = h('button', { type: 'button', class: 'godown', hidden: true, 'aria-label': t('Go to the latest message'), title: t('Go to the latest message'), onclick: () => { follow = null; toBottom(); } }, icon('chevron-down'), newCount);
  const stopBtn = h('button', { type: 'button', class: 'stopspeech', hidden: true, 'aria-label': t('Stop reading'), title: t('Stop reading'), onclick: () => stopSpeech() }, icon('square'));
  const toast = h('div', { class: 'toast', role: 'status', hidden: true });
  const pane = h('div', { class: 'reader-pane' }, scroller, quoter.button, down, stopBtn, toast, menu.el, attach.el);
  const found = h('div', { class: 'foundbox', hidden: true });   // a search result older than the list, in full
  const tabs = chatTabs(chatId, { view, onTab });
  const head = header([nameBtn, live], { back: '#/', onBack: (e) => { if (shownPane !== 'chat') { e.preventDefault(); history.back(); } } });
  head.append(dropdown.el);
  const picking = sendTo();
  const picks = selection({ list, head, rows: () => [...shown.values()].filter(({ m }) => !m.working), onCopy: copySelected, onForward: startForward, onSave: saveSelected });
  const el = h('section', { class: 'view chat' }, head, picks.bar, ...tabs.panes, found, pane, box.el, picking.el);

  const shown = new Map();   // message id → { m, el }
  let placed = false;        // the first messages are in, and the list stands where it should
  let seq = 0, last = null, es = null, retry = null, fails = 0, dropped = false, gone = false, stick = true, follow = null, auto = 0, ready = false;
  // Seen, in the list's own key, up to what the node's card of this chat says now (read again: its `in` is the node's word).
  const seeing = (card) => { if (!document.hidden && !gone) markSeen(card?.conversation ?? chatId, card?.in); };
  const seeAgain = () => api('chats').then((cs) => seeing(cs.find((c) => c.id === chatId))).catch(showError);
  let work = null, tick = null;   // what the Work row says (chatWork's now()); its redraw while shown
  const foot = h('div', { class: 'workfoot', hidden: true });
  let footAt = null, footOpen = false;   // the being's last row; the items listed
  const staged = [];         // files picked, sent with the next Send
  const thumbs = new Map();  // a staged image → its object URL
  const dims = new WeakMap();   // … → its size, so its room is held once sent
  const asFile = new WeakSet();   // staged through File: sent as it is, whatever the photo setting
  let hdNow = null;   // the HD mark's choice for this Send; null: the setting's
  const isHd = () => hdNow ?? photoQuality() === 'hd';
  const resent = new Set();     // file ids sent again
  const pictures = new Map();   // image file id → its thumbnail, reused by each redraw (a reaction, an edit): it does not load again
  const audios = new Map();     // audio file id → its <audio>, reused by each redraw so playback goes on
  const folded = new Set();     // message ids whose transcript is folded (open by default)
  let viewer = null, links = null;   // links: the chat's folder paths (pathLinks), an operator's
  const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  let below = 0;   // messages come in since the reader left the bottom
  const drawDown = () => {   // ↓, while the list is not at its end
    if (stick) below = 0;
    down.hidden = stick;
    newCount.hidden = !below;
    newCount.textContent = String(below);
  };
  const setTop = (v) => { scroller.scrollTop = v; auto = scroller.scrollTop; stick = atBottom(); drawDown(); };
  const toBottom = () => setTop(scroller.scrollHeight);
  const keep = () => { if (stick) toBottom(); };
  // A new being's message is followed down until its top reaches the viewport's top; then the reader reads on from its start.
  const topOf = (row) => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  function followStep() {
    const to = Math.min(scroller.scrollHeight - scroller.clientHeight, topOf(follow));
    if (to > scroller.scrollTop) setTop(to);
    if (topOf(follow) <= scroller.scrollTop) follow = null;
  }
  scroller.addEventListener('scroll', () => {
    stick = atBottom();
    drawDown();
    if (!stick && scroller.scrollTop < auto - 1) follow = null;   // the reader moved it up, not us
    auto = scroller.scrollTop;
  });

  // Tap a file: an image opens in the viewer; markdown, text and HTML in the reader; any other the app downloads with its
  // token and opens; a browser follows the link (the cookie). Not saved yet (ready: false): processing…, until its edit.
  // Its save failed: failed — tap to retry (redraw: its message again).
  const media = new Map();   // message id → the element of a sent photo or video, moved from row to row (no reload, no blink)
  // A photo or video shown from the phone's copy, its room held once its size is known; open: what its tap does.
  function thumbOf({ url, mime }, name, dim) {
    const k = dim ? Math.min(1, THUMB_H / dim[1]) : 0;
    const what = isVideo(mime) ? h('video', { src: url, muted: true, playsinline: true, preload: 'metadata' })
      : h('img', { src: url, alt: name, width: k ? Math.round(dim[0] * k) : null, height: k ? Math.round(dim[1] * k) : null, onload: () => keep() });
    const a = h('a', { class: 'thumb', href: url, download: name, onclick: (e) => { e.preventDefault(); a.open?.(); } }, what);
    return a;
  }
  function fileView(f, redraw, msgId) {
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
    if (isAudio(f)) return h('div', { class: 'voice' }, player(f));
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

  function player(f) {
    let a = audios.get(f.id);
    if (a) return a;
    a = h('audio', { controls: true, preload: 'none', src: fileUrl(f.id) });
    a.addEventListener('play', () => { stopSpeech(); for (const o of audios.values()) if (o !== a && !o.paused) o.pause(); });
    a.addEventListener('ended', () => playAfter((x) => x.file?.id === f.id));
    audios.set(f.id, a);
    return a;
  }

  // The chain: the message below the one `is` finds plays (its audio, else its text read aloud), else it stops.
  function playAfter(is) {
    const ms = [...shown.values()].map((x) => x.m);
    const at = ms.findIndex(is);
    if (at < 0) return;   // gone from the list: stop
    for (const n of ms.slice(at + 1)) {   // what is neither played nor read (image, only code, a work notice) is passed over
      const f = n.file;
      if (f && f.ready !== false && !f.failed && isAudio(f)) return void player(f).play()?.catch(showError);
      if (speakable(n)) return speak(n);
    }
  }
  // Read aloud: the phone's voice (egptNative.speak, ends with egptSpoken(token)) else the browser's. A voice note's transcript is not spoken.
  const native = () => (typeof window.egptNative?.speak === 'function' ? window.egptNative : null);
  const canSpeak = () => !!native() || !!window.speechSynthesis;
  const speakable = (m) => canSpeak() && m.kind !== 'work' && !!m.text && !m.transcript && m.done !== false && !!plainText(m.text);
  const plainText = (t) => t.replace(/```[\s\S]*?```/g, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '').replace(/[*_`~#>|]/g, '').replace(/\s+/g, ' ').trim();
  let speaking = null, tokens = 0;   // { token, id }: the utterance now spoken; only its end continues the chain
  const mark = (id) => {   // the row being read: a `reading` class, and ⏹ shown meanwhile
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
  window.egptSpoken = (token, ok) => {   // the app's voice (or the browser's) ended; ok === false: it failed
    if (token !== speaking?.token) return;
    const { id } = speaking;
    speaking = null;
    mark(null);
    if (ok === false) return showError(new Error(t('Read aloud failed')));
    playAfter((x) => x.id === id);
  };

  // A tap on a quote: its message, scrolled to and marked until another is. Not among these: what the node said of it, as a
  // search result older than the list is shown; with nothing said of it, a line.
  let marked = null;
  function markFound(row) {
    marked?.classList.remove('found');
    marked = row;
    marked.classList.add('found');
  }
  function jump(q) {
    const at = shown.get(q.id) ?? (q.wid == null ? null : [...shown.values()].find((x) => x.m.wid === q.wid));
    if (!at) {
      if (!q.text) return showError(new Error(t('The quoted message is not in this chat.')));
      found.replaceChildren(foundCard({ ts: q.ts, who: q.from, mine: mine(q), text: q.text, marks: [] }, () => { found.hidden = true; }));
      found.hidden = false;
      return;
    }
    const top = Math.max(0, topOf(at.el) - scroller.clientHeight / 3);
    follow = null;
    stick = scroller.scrollHeight - top - scroller.clientHeight < 80;
    scroller.scrollTo({ top, behavior: 'smooth' });
    markFound(at.el);
  }

  // Beside another's line: the emoji of the being that said it, else the person's picture, else their letter. A row keeps
  // its element while that is the same, so a redraw loads nothing again.
  const avatars = new WeakMap();   // row → [what it shows, element]
  function avatarOf(row, m, person) {
    const emoji = m.emoji ?? (person ? stampOf(m.text, beings)?.emoji : null);
    const pic = emoji == null && person ? m.pic : null;
    const letter = (emoji ?? (person ? person.slice(0, 1).toUpperCase() : chat.emoji)) || '•';
    const key = JSON.stringify([letter, person, pic]);
    let had = avatars.get(row);
    if (had?.[0] !== key) avatars.set(row, had = [key, pic ? face({ of: chat.conversation, person, pic, letter }, h('span', { class: 'avatar face' })) : h('span', { class: 'avatar' }, letter)]);
    return had[1];
  }

  // A hold on a bubble is the WebView's: it selects the word. Only a hold that ends with nothing selected opens the menu
  // (the timer alone would race the native selection, and its menu covers the Quote button). The tap that ends it is not
  // a click on what is under it.
  const { hold, stop: stopPress } = press();
  const closeMenu = () => menu.close();
  const mores = new WeakMap();   // row → its … button
  // Reactions: your own again takes it off; one per person, so another replaces it.
  const QUICK = ['👍', '👎', '❓', '❤️', '😂', '🙏'];
  const mineBy = (by) => mine({ from: by }) || (!!chat.conversation && by === me);
  const mineOn = (m) => (m.reactions ?? []).filter((r) => mineBy(r.by)).map((r) => r.emoji);
  const reactTo = (m, emoji, on) => api(`${chatPath(chatId)}/messages/${encodeURIComponent(m.id)}/reactions`, { method: 'POST', body: { emoji, on } }).then((r) => upsert(r.message)).catch(showError);
  const nameOf = (from) => (mine({ from }) ? t('You') : from);
  const reply = (m) => {
    replying = m;
    const first = String(m.text ?? '').trim().split('\n')[0];
    replyStrip.replaceChildren(h('span', { class: 'grow' }, icon('reply'), ` ${nameOf(m.from)}: ${first || (m.file ? m.file.name : '')}`),
      h('button', { type: 'button', class: 'x', 'aria-label': t('Cancel reply'), onclick: () => { replying = null; replyStrip.hidden = true; } }, icon('x')));
    replyStrip.hidden = false;
    box.input.focus();
  };
  // The link to a path (a.path) at or above `n` in `bubble`, or null.
  const linkOf = (n, bubble) => { for (let x = n; x && x !== bubble; x = x.parentNode) if (x.classList?.contains('path') && /^a$/i.test(x.tagName)) return x; return null; };
  const copy = (text) => (navigator.clipboard ? navigator.clipboard.writeText(text).then(() => true, showError) : showError(new Error(t('Copy is not available here'))));
  let toastFor = null, toasts = 0;
  const hideToast = () => { clearTimeout(toastFor); toast.hidden = true; };
  // A short line over the messages; open: a chat it leads to; stay: until tapped.
  function say(text, { open = null, stay = false } = {}) {
    hideToast();
    toast.replaceChildren(h('button', { type: 'button', class: 'said grow', onclick: hideToast }, text),
      ...(open ? [h('button', { type: 'button', class: 'link', onclick: () => { hideToast(); location.assign(`#/chat/${encodeURIComponent(open)}`); } }, t('Open'))] : []));
    toast.hidden = false;
    if (!stay) toastFor = setTimeout(hideToast, TOAST_MS);
  }
  async function copySelected(ms) {
    const text = ms.map((m) => m.text).filter(Boolean).join('\n\n');
    picks.end();
    if (await copy(text)) say(t('Copied.'));
  }
  async function saveSelected(ms) {
    picks.end();
    const kept = ms.filter(textOf);
    for (const m of kept) if (!saved.has(chat, m)) await saved.toggle(chat, m, mine(m));
    if (!gone && kept.every((m) => saved.has(chat, m))) say(t('Saved.'));
  }
  // The picker; nothing goes before its Send.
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
  // The message's text selected, so the native handles show.
  function selectText(bubble) {
    const md = bubble?.querySelector('.md'), sel = document.getSelection();
    if (!md || !sel) return;
    const r = document.createRange();
    r.selectNodeContents(md);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  // The menu of a message, beside `at` (its …, or where it was held); held on a path of the folder, also that file's: its name on top, Open, Go to folder, Download, Copy path.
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
        item('copy', t('Copy path'), () => copy(hit.path)), ...(select ? [select] : [])] : []),
      reactions,
      item('reply', t('Reply'), () => reply(m)),
      item('forward', t('Forward'), () => startForward([shown.get(m.id)?.m ?? m])),   // as it is now
      item('circle-check', t('Select'), () => { dropdown.close(); attach.close(); picks.start(m.id); }),
      ...(speakable(m) ? [item('volume-2', t('Read aloud'), () => speak(m))] : []),
      ...(m.text ? [item('quote', t('Quote message'), () => box.add(`${asQuote(clip(m.text))}\n\n`)),
        item('copy', t('Copy'), () => copy(m.text)), ...(hit ? [] : [select])] : []),
      ...(saved.can && textOf(m) ? [item('star', saved.has(chat, m) ? t('Unsave') : t('Save'), () => saved.toggle(chat, m, mine(m)))] : [])],
    { focus: () => mores.get(row)?.focus() }, at);
  }
  scroller.addEventListener('wheel', closeMenu, { passive: true });   // a finger or the scrollbar: the tap outside
  scroller.addEventListener('scroll', stopPress);
  // A hold on a path: press.js opens this menu on the contextmenu the WebView sends for it.
  function holdable(bubble, m) {
    hold(bubble, { native: (e) => !!linkOf(e.target, bubble) || !!e.target?.closest?.('.quoted'), open: (e) => offer(m, bubble, linkOf(e.target, bubble), e.clientX || e.clientY ? e : bubble) });
  }

  // A bubble with text selected in it is not redrawn (an edit, a link found) until the selection goes: it would lose it.
  const deferred = new Map();   // row → its message id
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
  function fill(el, m) {
    if (selectedIn(el)) { deferred.set(el, m.id); return; }
    const own = mine(m);
    const person = chat.conversation && !own && m.name ? m.name : null;
    const reacted = !!m.reactions?.length;
    el.classList.toggle('streaming', m.done === false);
    el.classList.toggle('reacted', reacted);
    const q = m.reply_to;
    // Its pointerdown is held: a keyboard that is up stays up, and the menu beside it stays beside it.
    const more = h('button', { type: 'button', class: 'more', 'aria-label': t('Message options'), 'aria-haspopup': 'true', onpointerdown: (e) => e.preventDefault(), onclick: (e) => offer(m, bubbleOf(e.currentTarget), null, e.currentTarget) }, icon('ellipsis'));
    mores.set(el, more);
    const bubble = h('div', { class: 'bubble' },
      person ? h('div', { class: 'who' }, person) : null,
      q ? h('button', { type: 'button', class: 'quoted', title: t('Go to the quoted message'), onclick: () => jump(q) }, q.from ? h('span', { class: 'qwho' }, nameOf(q.from)) : null, q.text ?? '') : null,
      m.file ? fileView(m.file, () => fill(el, m), m.id) : null,
      m.transcript && m.text ? h('button', { type: 'button', class: 'transcript', 'aria-expanded': String(!folded.has(m.id)),
        onclick: () => { if (!folded.delete(m.id)) folded.add(m.id); fill(el, m); keep(); } }, t('transcript'), ' ', icon(folded.has(m.id) ? 'chevron-right' : 'chevron-down')) : null,
      m.text && (!m.transcript || !folded.has(m.id)) ? h('div', { class: 'md', html: links && !own ? links.html(m.text) : renderMarkdown(m.text) }) : null,
      h('div', { class: 'meta' }, m.note ? h('span', { class: 'tag' }, t('note')) : null, m.edited ? t('edited · ') : null, hhmm(m.ts), m.done === false ? h('span', { class: 'dots' }, ' …') : null,
        m.working ? null : more),
      el === footAt ? foot : null,
      reacted ? h('div', { class: 'reactions' }, m.reactions.map((r) => h('span', { class: `reaction${mineBy(r.by) ? ' mine' : ''}`, title: r.by, ...(mineBy(r.by) ? { onclick: () => reactTo(m, r.emoji, false) } : {}) }, r.emoji))) : null);
    if (!m.working) holdable(bubble, m);
    el.replaceChildren(...(own ? [] : [avatarOf(el, m, person)]), bubble);
    if (links && !own && m.text && m.done !== false) {
      links.look(m.text).then((more) => { const at = shown.get(m.id); if (more && !gone && at?.el === el) fill(el, at.m); });
    }
  }

  // The Work row: a gear, n running and the longest's minutes, or what finished (a tick, done) for JUST_MS. The avatar's dot while
  // something runs. Redrawn every 30 s while there is any: minutes, expiry.
  function drawBadge() {
    clearTimeout(tick);
    work = jobs.now();
    const { running, recent } = work, s = settled(recent);
    workRow.replaceChildren(markIcon(running.length ? 'running' : s), h('span', {}, t('Work'), h('span', { class: 'sub' }, running.length ? runningSaid() : stateWord(s))));
    workDot.hidden = !running.length;
    if (running.length || recent.length) tick = setTimeout(drawBadge, 30_000);
    labelName();
    drawFoot();
  }
  const runningSaid = () => `${t('{n} running', { n: work.running.length })} · ${t('{n} min', { n: Math.max(...work.running.map((x) => minutesOf(x))) })}`;
  // As the Work row: n running · the longest's minutes, or done: the titles; a tap lists them, running first.
  function drawFoot() {
    const { running, recent } = work, now = Date.now(), s = settled(recent);
    foot.hidden = !running.length && !recent.length;
    if (foot.hidden) return;
    const said = running.length
      ? [markIcon('running'), ` ${runningSaid()}`]
      : [markIcon(s), ` ${stateWord(s)}: ${recent.map((x) => x.title).join(', ')}`];
    foot.replaceChildren(h('button', { type: 'button', class: 'worksum', 'aria-expanded': String(footOpen), onclick: () => { footOpen = !footOpen; drawFoot(); keep(); } }, said),
      ...(footOpen ? [h('ul', { class: 'workitems' }, [...running, ...recent].map((x) => h('li', {}, markIcon(x.state), ` ${x.title} · ${stateWord(x.state)} · ${t('{n} min', { n: minutesOf(x, now) })}`)))] : []));
  }
  const jobs = chatWork(() => chat, drawBadge);
  drawBadge();

  // A message new (appended, under its day) or known (redrawn in place: an edit, a stream's update, its settling).
  // A row that is not a message (m.working, a being's turn in progress) leaves: its day, left empty, with it.
  function removeRow(id) {
    const at = shown.get(id);
    if (!at) return;
    const day = at.el.previousElementSibling, next = at.el.nextElementSibling;
    at.el.remove();
    if (day?.className === 'day' && (!next || next.className === 'day')) day.remove();
    shown.delete(id);
    last = [...shown.values()].at(-1)?.m ?? null;
    if (picks.active()) picks.redraw();
  }
  function upsert(m, reuse = null) {
    if (m.kind === 'work') return;
    if (m.gone) return removeRow(m.id);
    const had = shown.get(m.id);
    if (!had && !reuse && m.file && mine(m)) reuse = taken(uploads.claim(chatId, m), m.id);
    if (had && m.seq < had.m.seq) return;   // an older copy (a POST's answer after its edit came)
    if (had) {
      const settled = ready && m.done && !had.m.done && !mine(m) && !document.hidden;   // a stream's line is in a door's transcript when it settles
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
    let cont = false;
    if (!last || dayKey(last.ts) !== dayKey(m.ts)) list.append(h('div', { class: 'day' }, h('span', {}, dayLabel(m.ts))));
    else cont = last.from === m.from && stampOf(last.text, beings) === stampOf(m.text, beings) && m.ts - last.ts < GROUP_MS;
    const row = reuse ?? h('div', {});
    row.className = `msg ${mine(m) ? 'mine' : 'theirs'}${cont ? ' cont' : ''}`;
    if (!m.working) picks.row(row, m.id);
    if (!mine(m) && !m.working) { footAt = row; if (ready && !document.hidden) seeAgain(); }
    fill(row, m);
    list.append(row);
    shown.set(m.id, { m, el: row });
    last = m;
    if (picks.active()) picks.redraw();
    if (!placed) return;   // the first ones: lay() stands the list once they are all in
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
      for (const [id, at] of [...shown]) if (at.m.working) removeRow(id);   // the stream says again what is at work now
      if (dropped && !document.hidden) seeAgain();   // the node may have restarted: a read says which UI it serves now
      dropped = false;
    };
    es.onmessage = (e) => { const m = JSON.parse(e.data); seq = Math.max(seq, m.seq); upsert(m); };
    es.onerror = () => {
      live.classList.remove('on');
      dropped = true;
      if (es?.readyState !== EventSource.CLOSED) return;   // the browser reconnects by itself, from the last id
      es = null;
      later();
    };
  }
  const later = () => { if (!gone) retry = setTimeout(catchUp, Math.min(30_000, 1000 * 2 ** fails++)); };
  // A stream the browser gave up on: the read says why (a 401 renews the session, api.js); what was missed, then a new stream.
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

  // An image's chip: its thumbnail, a tap previews it.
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
  // Dropped or pasted (wide.js): as through File. The messages come back first, where the chips are.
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
  // The chat's images and videos, from the one tapped, each with Download (the app's, or the link). A sent one: the phone's copy.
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

  // Text alone is a message; with files, each file is one, the text the first one's caption.
  function send() {
    if (!box.input.value.trim() && !staged.length) return;
    const files = staged.splice(0);
    const urls = files.map((f) => thumbs.get(f));   // the rows' now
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

  const rows = new Map();   // an item being sent (uploads.js) → its row here
  // Shown at once; sent in order, by the page and not by this view; on failure the node's answer, Retry and Discard.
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
    if (item.msgId && item.state === 'going') return;   // its message is here already
    const { el: row, status, acts, bar, pic } = rowOf(item);
    const waits = item.state === 'held' || item.state === 'waiting', failed = item.state === 'failed';
    row.classList[failed ? 'add' : 'remove']('failed');
    row.classList[waits ? 'add' : 'remove']('queued');
    if (bar) { bar.hidden = item.state !== 'going'; bar.value = item.progress ?? 0; }
    status.textContent = failed ? item.error : waits ? t('queued, sends when back online') : pic ? '' : item.file ? t('uploading…') : t('sending…');
    const button = (text, run) => h('button', { type: 'button', class: 'link', onclick: run }, text);
    acts.replaceChildren(...(failed || item.state === 'waiting' ? [
      ...(item.status === 413 ? [] : [button(t('Retry'), () => uploads.retry(item))]),
      button(t('Discard'), () => uploads.discard(item))] : []));
  }
  // The row an item had, taken for its message.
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
    if (kind !== 'sent') { draw(item); return keep(); }
    const row = taken(item, message.id);
    if (message.file && item.dims) keepSize(message.file.id, ...item.dims);
    upsert(message, row);
    const had = shown.get(message.id);
    if (had?.m.file) fill(had.el, had.m);   // the phone's copy; and a failure that came before this answer can be retried
    keep();
  }
  const unwatch = uploads.watch(chatId, onUpload);
  uploads.outbox(chatId).forEach(draw);

  // Off to the reader scrolled up: back here, the same place (sessionStorage, read once).
  const scrollKey = `egpt-scroll:${chatId}`;
  function scrolled() {
    try { const v = sessionStorage.getItem(scrollKey); sessionStorage.removeItem(scrollKey); return v == null ? null : Number(v); } catch (e) { showError(e); return null; }
  }
  function keepScroll() {
    try { if (!stick && /^#\/(?:view|folder|file)\//.test(location.hash)) sessionStorage.setItem(scrollKey, String(scroller.scrollTop)); } catch (e) { showError(e); }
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
  // From the messages a pane is a new history entry, from the other pane the same one: Back returns to the messages.
  function openPane(name) {
    history[shownPane === 'chat' ? 'pushState' : 'replaceState']({ pane: name, chat: chatId }, '');
    tabs.show(name);
  }
  const paneOfEntry = () => (globalThis.history?.state?.chat === chatId ? history.state.pane : 'chat');
  const onPop = () => { dropdown.close(); const name = paneOfEntry(); if (name !== shownPane) tabs.show(name); };
  window.addEventListener('popstate', onPop);

  // The chat's header, from its card in the chats list and the node's status.
  function describe(chats, status) {
    chat = chats.find((c) => c.id === chatId) ?? chat;
    me = status?.you?.name ?? null;
    if (status?.beings) beings = [...status.beings, ...linkedNodes().flatMap((n) => n.beings)];
    if (chat.kind !== 'dm' && status?.you?.role !== 'guest') { hasFolder = true; links ??= pathLinks(chatId); }
    canCall = typeof window.egptNative?.startCall === 'function' && chat.kind !== 'dm' && status?.you?.role !== 'guest' && !!chat.being;
    titleEl.textContent = chat.title ?? chatId;
    if (!chat.conversation) avatarEl.textContent = chat.emoji || '•';
    else {   // a conversation's: its picture, redrawn only when it changes
      const now = JSON.stringify([chat.conversation, chat.pic, chat.group]);
      if (now !== faced) face({ of: chat.conversation, pic: chat.pic, group: chat.group }, avatarEl);
      faced = now;
    }
    netEl.replaceChildren(netIcon(chat.surface ?? 'app'));
    if (chat.read_only) box.el.replaceChildren(h('div', { class: 'readonly' }, t('Read-only: {reason}', { reason: chat.read_only })));
    drawBadge();
  }
  // The messages (the copy's, then the node's: only what differs is redrawn), and on the first ones where to stand.
  function lay(first) {
    none.remove();
    for (const m of first.messages) if (JSON.stringify(shown.get(m.id)?.m) !== JSON.stringify(m)) upsert(m);
    seq = first.seq;
    if (placed) return;
    placed = true;
    follow = null;
    const back = scrolled(), goto = takeGoto(chatId), at = goto && shown.get(findHit([...shown.values()].map(({ m }) => m), goto)?.id);
    if (at) { setTop(Math.max(0, topOf(at.el) - scroller.clientHeight / 3)); markFound(at.el); }   // a search result: that message
    else if (back == null) toBottom();
    else setTop(back);
    if (paneOfEntry() !== 'chat') tabs.show(paneOfEntry());   // back here from the folder or the work queue, opened over a pane
    if (goto && !at) { found.replaceChildren(foundCard(goto, () => { found.hidden = true; })); found.hidden = false; }
  }
  // No copy of it and no answer: said, until the node's messages come.
  const none = h('p', { class: 'muted pad' }, t('This chat has not been saved on this phone.'));
  const unsaved = () => { if (!gone && !placed) list.replaceChildren(none); };
  let waited = null;

  let answered = false;
  // The node's answer: on open, and again when it is back (egpt-back; the draft, the place and the menus stay).
  async function load() {
    try {
      saved.load().then(() => { if (!gone && picks.active()) picks.redraw(); });   // Save / Unsave in the menu, once it knows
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
    }
  }
  // The phone's queued lines, under their ids: one with no row gets one, one that waits is sent again.
  function sendQueued() {
    for (const q of queuedFor(chatId)) {
      const item = uploads.outbox(chatId).find((x) => x.id === q.id);
      if (!item) deliver({ text: q.text, id: q.id, queued: q });
      else if (item.state === 'held') uploads.retry(item);
    }
    for (const item of uploads.outbox(chatId)) if (item.state === 'waiting') uploads.retry(item);
  }
  (() => {
    // The header from the Chats list this phone kept, in the first frame.
    try {
      const c = JSON.parse(localStorage.getItem('egpt-chats-cache'));
      if (c?.chats?.some((x) => x.id === chatId)) describe(c.chats, { you: { role: c.guest ? 'guest' : 'operator' } });
    } catch { /* blocked or not a list: the copy below */ }
    // What the phone has, at once: a node that does not answer is not waited for.
    Promise.all(['chats', `${chatPath(chatId)}/messages?since=0`, 'status', 'node/work'].map(savedCopy)).then(([chats, first, status, work]) => {
      if (gone || answered) return;
      jobs.seed(work);
      if (chats) describe(chats, status);
      if (first) { lay({ ...first, messages: first.messages.filter((m) => !m.working) }); sendQueued(); }
      else if (isOffline()) unsaved();
      else waited = setTimeout(unsaved, WAIT_MS);
    });
  })();
  load();
  window.addEventListener('egpt-back', load);

  // Android's Back (app.js): what is open over the messages closes, a pane returns to them; else the app's.
  function back() {
    if (viewer) viewer.back();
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

  // Escape ends what back() would close of these two; a menu's own comes first.
  const onKey = (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && menu.el.hidden && (picking.back() || picks.end())) e.preventDefault();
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
      gone = true; window.removeEventListener('egpt-back', load); window.removeEventListener('popstate', onPop); dropdown.close(); attach.close(); clearTimeout(retry); clearTimeout(tick); clearTimeout(waited); jobs.stop(); es?.close(); es = null; document.removeEventListener('visibilitychange', onShow);
      document.removeEventListener('keydown', onKey); hideToast(); picking.dispose();
      stopSpeech(); delete window.egptSpoken; stopPress(); attachHold.stop(); closeMenu(); quoter.dispose(); document.removeEventListener('selectionchange', redrawDeferred);
      box.dispose();
      voice?.dispose();
      viewer?.dispose();
      tabs.dispose();
      staged.forEach(release);
      unwatch();
    },
  };
}
