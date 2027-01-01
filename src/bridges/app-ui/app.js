// app.js — the app's Chats and Status tabs, served by the node (app.mjs, GET /app/ui/). Routes by hash:
// #/ chats · #/new pick a being · #/new/<handle> its own chat or a door · #/chat/<id> · #/view/<chat id>/<file id>
// a chat's file in the reader · #/status · #/voice-buttons which beings have a button · #/work the node's background work · #/heartbeats its heartbeats · #/scripts its scripts · #/devices its paired phones · #/config its settings · #/config/advanced its files as text · #/pending its open questions · #/today what waits, what is new and what the beings did · #/work/<chat id>
// that chat's work queue · #/notes the notes, #/notes/saved the saved messages, #/notes/diary[/<day>] the diary · #/note/<id> one note · #/links the links · #/folder/<conversation>/<path> a conversation's folder · #/file/<conversation>/<path> a file of it
// in the reader · #/goto/<chat id>/<hit> a search result of another node (find.js hitJson): kept for the chat, replaced by it
// One view at a time; on a wide screen (wide.js) two: the list stays on the left, the hash names the one on the right.
import { chatsView, newChatView, chatHref, openedChat } from './chats.js';
import { keepGoto } from './find.js';
import { chatView } from './chat.js';
import { readerView } from './reader.js';
import { folderView, folderFileView } from './folder.js';
import { statusView } from './status.js';
import { voiceButtonsView } from './voicebuttons.js';
import { devicesView } from './devices.js';
import { configView } from './config.js';
import { configFilesView } from './config-files.js';
import { todayView } from './today.js';
import { notesView, noteView } from './notes.js';
import { linksView } from './links.js';
import { workView, nodeWorkView, heartbeatsView, scriptsView, pendingView } from './work.js';
import { h, clearError, clearLost, showError, inSettings, desktop, tabbed } from './dom.js';
import { WIDE, isWide, splitter, deskInput, opened } from './wide.js';
import { t, lang } from './i18n.js';
import { applyTheme } from './theme.js';
import { register } from './offline.js';
import { start as resumeUploads } from './uploads.js';

// Replaced in the history, so Back does not return here.
function redirect(to) {
  location.replace(to);
  return { el: document.createElement('section'), dispose() {} };
}

// A hit that does not read: the chat alone.
function gotoView(chatId, raw) {
  try {
    const hit = JSON.parse(decodeURIComponent(raw));
    if (typeof hit?.text === 'string' && Array.isArray(hit.marks)) keepGoto(chatId, hit);
  } catch { /* malformed */ }
  return redirect(chatHref(chatId));
}

const routes = [
  [/^#\/goto\/([^/]+)(?:\/(.*))?$/, (m) => gotoView(decodeURIComponent(m[1]), m[2])],
  [/^#\/chat\/(.+)$/, (m) => chatView(decodeURIComponent(m[1]))],
  [/^#\/today$/, () => todayView()],
  [/^#\/today\/diary$/, () => redirect('#/notes/diary')],
  [/^#\/notes$/, () => notesView()],
  [/^#\/notes\/saved$/, () => notesView('saved')],
  [/^#\/notes\/diary(?:\/(\d{4}-\d\d-\d\d))?$/, (m) => notesView('diary', m[1])],
  [/^#\/note\/([^/]+)$/, (m) => noteView(decodeURIComponent(m[1]))],
  [/^#\/links$/, () => linksView()],
  [/^#\/work\/(.+)$/, (m) => workView(decodeURIComponent(m[1]))],
  [/^#\/work$/, () => nodeWorkView()],
  [/^#\/heartbeats$/, () => heartbeatsView()],
  [/^#\/scripts$/, () => scriptsView()],
  [/^#\/pending$/, () => pendingView()],
  [/^#\/view\/([^/]+)\/([^/]+)$/, (m) => readerView(decodeURIComponent(m[1]), decodeURIComponent(m[2]))],
  [/^#\/folder\/([^/]+)(?:\/([^/]+))?$/, (m) => folderView(decodeURIComponent(m[1]), decodeURIComponent(m[2] ?? ''))],
  [/^#\/file\/([^/]+)\/([^/]+)$/, (m) => folderFileView(decodeURIComponent(m[1]), decodeURIComponent(m[2]))],
  [/^#\/new\/(.+)$/, (m) => newChatView(decodeURIComponent(m[1]))],
  [/^#\/new$/, () => newChatView(null)],
  [/^#\/status$/, () => tabbed(statusView())],
  [/^#\/voice-buttons$/, () => voiceButtonsView()],
  [/^#\/devices$/, () => devicesView()],
  [/^#\/config$/, () => configView()],
  [/^#\/config\/advanced$/, () => configFilesView()],
  [/^#\/saved$/, () => redirect('#/notes/saved')],
];

let current = null;   // the routed view; narrow, the only one
let list = null;      // the chats list beside it, while wide
let edge = null;      // the list's draggable edge
const view = () => document.getElementById('view');
// The chat on screen, for the app (egptNative.viewing: it holds back that chat's notifications); null on any other view
// (the reader too) or a hidden page.
const tellViewing = () => window.egptNative?.viewing?.((!document.hidden && current?.chatId) || null);

// Wide, from chat to chat the history entry is replaced: Back from any of them leaves it, as from the list.
function listView() {
  const v = chatsView();
  v.el.addEventListener('click', (e) => {
    const row = list && e.target?.closest?.('a.row');
    if (!row || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || !location.hash.startsWith('#/chat/')) return;
    e.preventDefault();
    location.replace(row.getAttribute('href'));
  });
  v.isList = true;
  return v;
}
const choose = () => ({ el: h('section', { class: 'view choose' }, h('p', { class: 'empty' }, t('Choose a chat'))), isEmpty: true, dispose() {} });
const fallback = () => (list ? choose() : listView());

// The list's open row: the chat the hash is about. Its lines are seen only while its messages are the view.
function markOpen() {
  const at = /^#\/(chat|work|view|folder|file)\/([^/]+)/.exec(location.hash);
  list?.select?.(at ? decodeURIComponent(at[2]) : null, at?.[1] === 'chat');
}
// Wide with a mouse, a chat opened takes the typing; a phone's keyboard is never raised.
function focusBox() {
  if (list && current.chatId && desktop()) current.el.querySelector?.('.composer textarea')?.focus({ preventScroll: true });
}

// Across the limit (a resize, a turn) the routed view stays where it is in the page: it is neither rebuilt nor moved.
function arrange() {
  const wide = isWide();
  if (wide === !!list) return;
  const root = view();
  root.classList.toggle('wide', wide);
  if (wide) {
    edge ??= splitter(root);
    edge.restore();
    if (current.isList) {
      list = current;
      current = choose();
      root.append(edge.el, current.el);
    } else {
      list = listView();
      root.prepend(list.el, edge.el);
    }
  } else {
    edge.el.remove();
    if (current.isEmpty) {
      current.el.remove();
      current = list;
    } else {
      list.dispose();
      list.el.remove();
    }
    list = null;
  }
  markOpen();
  current.onResize?.();
}

function route() {
  const old = current;
  old?.dispose?.();
  clearError();
  const hit = routes.find(([re]) => re.test(location.hash));
  try { current = hit ? hit[1](hit[0].exec(location.hash)) : fallback(); }
  catch (e) { showError(e); current = fallback(); }
  if (list) old.el.replaceWith(current.el);
  else view().replaceChildren(current.el);
  if (current.chatId) { opened(current.chatId); openedChat(current.chatId); }
  markOpen();
  tellViewing();
  focusBox();
}

// Android's Back, asked by the app: true once the page handled it. The view first (current.back: a menu, the viewer, a
// pane), then the list's beside it, then a page under the list or a chat goes where it came from; false on a chat's messages
// and on the list, and with nothing under it in the history (another node's page opened on it: the app goes to the list).
window.egptBack = () => {
  if (current?.back?.() || list?.back()) return true;
  const under = window.navigation?.canGoBack ?? history.length > 1;
  if (!/^#\/./.test(location.hash) || location.hash.startsWith('#/chat/') || inSettings() || !under) return false;
  history.back();
  return true;
};

// The keyboard: the view is as tall as what is visible, so the composer stays above it.
const vv = window.visualViewport;
const fit = () => {
  if (Math.abs(vv.scale - 1) > 0.01) return;
  document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
  window.scrollTo(0, 0);
  current?.onResize?.();
};
vv?.addEventListener('resize', fit);

applyTheme();
if (document.documentElement) document.documentElement.lang = lang();
document.getElementById('disconnected').textContent = t('Disconnected, tap to reconnect');
document.getElementById('error').addEventListener('click', clearError);
// A reload only on a tap, the view disposed first (a chat saves its draft).
const reload = () => { current?.dispose?.(); list?.dispose(); location.reload(); };
// The session not renewed (api.js).
document.getElementById('disconnected').addEventListener('click', reload);
// The node serves a newer UI (offline.js).
const update = document.getElementById('update');
if (update) {
  update.textContent = t('New version, tap to update');
  update.addEventListener('click', reload);
}
window.addEventListener('unhandledrejection', (e) => showError(e.reason));
window.addEventListener('egpt-back', clearLost);
window.addEventListener('hashchange', route);
document.addEventListener('visibilitychange', tellViewing);
window.addEventListener('egpt-shown', tellViewing);   // the app comes back to the page: said again, in case one was missed
route();
arrange();
focusBox();
window.addEventListener('resize', arrange);
window.matchMedia?.(WIDE).addEventListener?.('change', arrange);
deskInput(() => (list ? { list, current } : null));
if (vv) fit();
register();
resumeUploads();   // what a page that closed left unsent
