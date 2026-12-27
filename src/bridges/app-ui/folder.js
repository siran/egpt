// folder.js — a conversation's folder (GET /app/folder, an operator device's). #/folder/<conversation>/<path>: a directory
// under the conversation's name (<node>.<chat>.<being>), directories first; a directory opens in place, a file the reader
// reads in it (#/file/<conversation>/<path>), an image in the viewer, any other through the app. pathLinks: in a being's
// message, a path of its chat's folder that is there (the node says: folder/resolve) is a link to it.
import { api, BASE, folderPath, folderFilePath, openInApp } from './api.js';
import { h, header, size, whenShort, showError } from './dom.js';
import { renderMarkdown, escapeHtml } from './markdown.js';
import { reader, readable } from './reader.js';
import { imageViewer } from './viewer.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

const SORT_KEY = 'egpt-folder-sort';
const LIST_MS = 10_000;
const ASK_MAX = 40;   // paths asked of the node for one message
export const folderHref = (conv, path = '') => `#/folder/${encodeURIComponent(conv)}${path ? `/${encodeURIComponent(path)}` : ''}`;
export const fileHref = (conv, path) => `#/file/${encodeURIComponent(conv)}/${encodeURIComponent(path)}`;
const isImage = (e) => /^image\//.test(e.mime ?? '');
const inDir = (dir, name) => (dir ? `${dir}/${name}` : name);
const split = (path) => { const at = path.lastIndexOf('/'); return [at < 0 ? '' : path.slice(0, at), path.slice(at + 1)]; };

// The paths of a conversation's folder as a message spells them: names joined by '/', the last with an extension (and
// maybe :line[:col]), or a trailing '/'; or an absolute one (C:\..., /c/..., ~/..., /home/...). Never a piece of a URL.
const SEG = '[\\p{L}\\p{N}_][\\p{L}\\p{N}_.-]*';
const NOT_AFTER = '(?<![\\p{L}\\p{N}_./\\\\:~-])';
const REL = `(?:\\./)?(?<rel>(?:${SEG}/)+(?:${SEG}\\.[\\p{L}\\p{N}]{1,8}(?![\\p{L}\\p{N}_/-])(?::\\d+(?::\\d+)?(?!\\d))?|(?![\\p{L}\\p{N}_-])(?!\\.[\\p{L}\\p{N}_-])))`;
const ABS = '(?<abs>(?:[A-Za-z]:[\\\\/]|~[\\\\/]|/[A-Za-z]/|/(?:home|Users)/)[^\\s&|*?"\'<>]*)';
const PATHS = new RegExp(`${NOT_AFTER}(?:${ABS}|${REL})`, 'gu');
const TRAIL = /[.,;:!?)\]}]+$/;
const SPAN_MAX = 260;
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
// A whole inline code span that may be a path (spaces and all) or a file name: one with a '/' or '\', or an extension.
const spanPath = (s) => {
  const c = unescape(s).trim();
  return c && c.length <= SPAN_MAX && !/^[a-z][a-z0-9+.-]*:\/\//i.test(c) && (/[/\\]/.test(c) || /\.[\p{L}\p{N}]{1,8}(?::\d+(?::\d+)?)?$/u.test(c)) ? c : null;
};
const anchor = (inner, candidate, href) => `<a class="path" href="${escapeHtml(href)}" data-path="${escapeHtml(candidate)}" draggable="false">${inner}</a>`;

// Rendered HTML with each path hrefOf(candidate) knows a link, outside the links it has; a path in a code span links in it,
// a whole code span that is one links whole.
export function linkPaths(html, hrefOf) {
  const parts = html.split(/(<[^>]*>)/);
  let inLink = 0, inPre = 0;
  return parts.map((s, i) => {
    if (s.startsWith('<')) {
      if (/^<a[\s>]/i.test(s)) inLink++; else if (/^<\/a>/i.test(s)) inLink--; else if (/^<pre[\s>]/i.test(s)) inPre++; else if (/^<\/pre>/i.test(s)) inPre--;
      return s;
    }
    if (inLink) return s;
    if (!inPre && parts[i - 1] === '<code>' && parts[i + 1] === '</code>') {
      const c = spanPath(s), href = c && hrefOf(c);
      if (href) return anchor(s, c, href);
    }
    return s.replace(PATHS, (all, ...rest) => {
      const { abs, rel } = rest.at(-1);
      const p = abs ? abs.slice(0, TRAIL.exec(abs)?.index ?? abs.length) : rel, href = hrefOf(p);
      return href ? all.replace(p, anchor(p, p, href)) : all;
    });
  }).join('');
}
// The paths linkPaths would ask hrefOf about, in order.
export function candidatesIn(html) {
  const out = new Set();
  linkPaths(html, (c) => { out.add(c); return null; });
  return [...out];
}

// A chat's folder paths in its messages: the node says which are there (POST folder/resolve, one request per message, its
// misses asked again after a while: a file may be written since); one found is a link.
export function pathLinks(chatId) {
  const seen = new Map();   // a candidate → { at, hit (the node's: conversation, path, type, id, name, mime, size), wait }
  const stale = (e) => !e || (!e.hit && Date.now() - e.at >= LIST_MS);
  return {
    html: (text) => linkPaths(renderMarkdown(text), (c) => {
      const hit = seen.get(c)?.hit;
      return hit && (hit.type === 'dir' ? folderHref : fileHref)(hit.conversation, hit.path);
    }),
    hit: (candidate) => seen.get(candidate)?.hit ?? null,
    // Its paths not known yet, asked: true once one more is a link.
    look: async (text) => {
      const cs = candidatesIn(renderMarkdown(text)).slice(0, ASK_MAX);
      const asking = cs.filter((c) => stale(seen.get(c)));
      if (asking.length) {
        const asked = api('folder/resolve', { method: 'POST', body: { chat: chatId, candidates: asking } }).then((r) => r.found ?? {}, () => ({}));
        for (const c of asking) { const e = { at: Date.now(), hit: null }; e.wait = asked.then((found) => { e.hit = found[c] ?? null; }); seen.set(c, e); }
      }
      const had = new Set(cs.filter((c) => seen.get(c).hit));
      await Promise.all(cs.map((c) => seen.get(c).wait));
      return cs.some((c) => seen.get(c).hit && !had.has(c));
    },
  };
}

export function folderView(conv, path = '') {
  let gone = false, entries = [], viewer = null, order = 'name';
  try { order = localStorage.getItem(SORT_KEY) === 'newest' ? 'newest' : 'name'; } catch (e) { showError(e); }
  const nameEl = h('span', {}, split(path)[1] || '…');
  const titleEl = h('span', { class: 'grow' }, icon('folder'), ' ', nameEl);
  const crumbs = h('nav', { class: 'crumbs' });
  const list = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const sort = h('button', { type: 'button', class: 'btn', 'aria-label': t('Sort'), onclick: () => {
    order = order === 'newest' ? 'name' : 'newest';
    try { localStorage.setItem(SORT_KEY, order); } catch (e) { showError(e); }
    load();
  } });
  const back = path ? folderHref(conv, split(path)[0]) : `#/chat/${encodeURIComponent(conv)}`;
  const el = h('section', { class: 'view' }, header(titleEl, { back, actions: [sort] }), crumbs, h('div', { class: 'scroll' }, list));

  // The conversation's name, then each directory down to this one.
  function drawCrumbs(title) {
    const names = path ? path.split('/') : [];
    if (!path) nameEl.textContent = title;
    crumbs.replaceChildren(names.length ? h('a', { href: folderHref(conv) }, title) : h('span', {}, title),
      ...names.flatMap((n, i) => [' / ', i < names.length - 1 ? h('a', { href: folderHref(conv, names.slice(0, i + 1).join('/')) }, n) : h('span', {}, n)]));
  }
  const fileOf = (e) => BASE + folderFilePath(conv, inDir(path, e.name));
  function row(e) {
    const kids = [
      h('span', { class: 'avatar' }, icon(e.type === 'dir' ? 'folder' : isImage(e) ? 'image' : readable(e) ? 'file' : 'paperclip')),
      h('span', { class: 'grow' }, h('span', { class: e.name.startsWith('.') ? 'title dot' : 'title' }, e.name), h('span', { class: 'sub' }, e.type === 'dir' ? whenShort(e.mtime) : `${size(e.size)} · ${whenShort(e.mtime)}`)),
    ];
    if (e.type === 'dir') return h('a', { class: 'row', href: folderHref(conv, inDir(path, e.name)) }, ...kids);
    if (isImage(e)) return h('button', { type: 'button', class: 'row', onclick: () => viewImages(e) }, ...kids);
    if (readable(e)) return h('a', { class: 'row', href: fileHref(conv, inDir(path, e.name)) }, ...kids);
    return h('a', { class: 'row', href: fileOf(e), download: e.name, onclick: (ev) => openInApp(ev, e) }, ...kids);
  }
  // This directory's images, from the one tapped, each with Download.
  function viewImages(e) {
    if (viewer) return;
    const pics = entries.filter((x) => x.type === 'file' && isImage(x));
    viewer = imageViewer(pics.map((x) => ({ src: fileOf(x), name: x.name,
      actions: () => [h('a', { class: 'btn', href: fileOf(x), download: x.name, onclick: (ev) => openInApp(ev, x) }, t('Download'))] })),
    pics.indexOf(e), () => { viewer = null; });
    el.append(viewer.el);
  }
  async function load() {
    sort.textContent = order === 'newest' ? t('Newest') : t('A–Z');
    try {
      const r = await api(`${folderPath(conv, path)}${order === 'newest' ? '&sort=newest' : ''}`);
      if (gone) return;
      entries = r.entries;
      drawCrumbs(r.title);
      list.replaceChildren(...(entries.length ? entries.map(row) : [h('p', { class: 'muted pad' }, t('Nothing here.'))]));
    } catch (e) { if (!gone) { showError(e); list.replaceChildren(h('p', { class: 'muted pad' }, e.message)); } }
  }
  load();
  window.addEventListener('egpt-back', load);
  return { el, back: () => { if (!viewer) return false; viewer.back(); return true; }, dispose() { gone = true; viewer?.dispose(); window.removeEventListener('egpt-back', load); } };
}

// A file of a conversation's folder in the reader: its directory's listing names it; notes on it go to that chat.
export function folderFileView(conv, path) {
  const [dir, name] = split(path);
  return reader({
    chatId: conv, where: `${encodeURIComponent(conv)}/~${encodeURIComponent(path)}`, back: folderHref(conv, dir),
    file: null, path: folderFilePath(conv, path), missing: t('This file is not in this folder.'), named: () => path,
    lookup: async () => (await api(folderPath(conv, dir))).entries.find((e) => e.name === name && e.type === 'file') ?? null,
  });
}
