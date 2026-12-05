// folder.js — a conversation's folder (GET /app/folder, an operator device's). #/folder/<conversation>/<path>: a directory
// under the conversation's name (<node>.<chat>.<being>), directories first; a directory opens in place, a file the reader
// reads in it (#/file/<conversation>/<path>), an image in the viewer, any other through the app. pathLinks: in a being's
// message, a path of its chat's folder that is there is a link to it.
import { api, BASE, folderPath, folderFilePath, openInApp } from './api.js';
import { h, header, size, whenShort, showError } from './dom.js';
import { renderMarkdown, escapeHtml } from './markdown.js';
import { reader, readable } from './reader.js';
import { imageViewer } from './viewer.js';

const SORT_KEY = 'egpt-folder-sort';
const LIST_MS = 10_000;
export const folderHref = (conv, path = '') => `#/folder/${encodeURIComponent(conv)}${path ? `/${encodeURIComponent(path)}` : ''}`;
export const fileHref = (conv, path) => `#/file/${encodeURIComponent(conv)}/${encodeURIComponent(path)}`;
const isImage = (e) => /^image\//.test(e.mime ?? '');
const inDir = (dir, name) => (dir ? `${dir}/${name}` : name);
const split = (path) => { const at = path.lastIndexOf('/'); return [at < 0 ? '' : path.slice(0, at), path.slice(at + 1)]; };

// A path of a conversation's folder as a being writes it: names joined by '/', the last with an extension, or a trailing
// '/'; never a piece of a URL or of an absolute path.
const SEG = '[\\p{L}\\p{N}_][\\p{L}\\p{N}_.-]*';
const PATH_RE = new RegExp(`(?<![\\p{L}\\p{N}_./\\\\:~-])(?:\\./)?((?:${SEG}/)+(?:${SEG}\\.[\\p{L}\\p{N}]{1,8}(?![\\p{L}\\p{N}_/-])|(?![\\p{L}\\p{N}_.-])))`, 'gu');
export const pathsIn = (text) => [...new Set([...String(text ?? '').matchAll(PATH_RE)].map((m) => m[1]))];

// Rendered HTML with each path hrefOf knows a link, outside the links it has.
export function linkPaths(html, hrefOf) {
  let inLink = 0;
  return html.split(/(<[^>]*>)/).map((s) => {
    if (s.startsWith('<')) { if (/^<a[\s>]/i.test(s)) inLink++; else if (/^<\/a>/i.test(s)) inLink--; return s; }
    return inLink ? s : s.replace(PATH_RE, (all, p) => { const href = hrefOf(p); return href ? all.replace(p, `<a class="path" href="${escapeHtml(href)}">${p}</a>`) : all; });
  }).join('');
}

// A chat's folder paths in its being's lines: a directory listed once a while (a file written since shows up); a path
// found there is a link.
export function pathLinks(conv) {
  const dirs = new Map(), hrefs = new Map();   // a directory → { at, entries (null: none) }; a path → its href
  const listing = (dir) => {
    const had = dirs.get(dir);
    if (had && Date.now() - had.at < LIST_MS) return had.entries;
    const entries = api(folderPath(conv, dir)).then((r) => r.entries, () => null);
    dirs.set(dir, { at: Date.now(), entries });
    return entries;
  };
  async function look(p) {
    const [dir, name] = split(p.replace(/\/$/, ''));
    const e = (await listing(dir))?.find((x) => x.name === name);
    if (e) hrefs.set(p, (e.type === 'dir' ? folderHref : fileHref)(conv, inDir(dir, name)));
  }
  return {
    html: (text) => linkPaths(renderMarkdown(text), (p) => hrefs.get(p)),
    // Its paths not links yet, looked up: true once one more is.
    look: async (text) => {
      const ps = pathsIn(text).filter((p) => !hrefs.has(p));
      await Promise.all(ps.map(look));
      return ps.some((p) => hrefs.has(p));
    },
  };
}

export function folderView(conv, path = '') {
  let gone = false, entries = [], viewer = null, order = 'name';
  try { order = localStorage.getItem(SORT_KEY) === 'newest' ? 'newest' : 'name'; } catch (e) { showError(e); }
  const titleEl = h('span', { class: 'grow' }, `📁 ${split(path)[1] || '…'}`);
  const crumbs = h('nav', { class: 'crumbs' });
  const list = h('div', { class: 'list' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const sort = h('button', { type: 'button', class: 'btn', 'aria-label': 'Sort', onclick: () => {
    order = order === 'newest' ? 'name' : 'newest';
    try { localStorage.setItem(SORT_KEY, order); } catch (e) { showError(e); }
    load();
  } });
  const back = path ? folderHref(conv, split(path)[0]) : `#/chat/${encodeURIComponent(conv)}`;
  const el = h('section', { class: 'view' }, header(titleEl, { back, actions: [sort] }), crumbs, h('div', { class: 'scroll' }, list));

  // The conversation's name, then each directory down to this one.
  function drawCrumbs(title) {
    const names = path ? path.split('/') : [];
    if (!path) titleEl.textContent = `📁 ${title}`;
    crumbs.replaceChildren(names.length ? h('a', { href: folderHref(conv) }, title) : h('span', {}, title),
      ...names.flatMap((n, i) => [' / ', i < names.length - 1 ? h('a', { href: folderHref(conv, names.slice(0, i + 1).join('/')) }, n) : h('span', {}, n)]));
  }
  const fileOf = (e) => BASE + folderFilePath(conv, inDir(path, e.name));
  function row(e) {
    const kids = [
      h('span', { class: 'avatar' }, e.type === 'dir' ? '📁' : isImage(e) ? '🖼️' : readable(e) ? '📄' : '📎'),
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
      actions: () => [h('a', { class: 'btn', href: fileOf(x), download: x.name, onclick: (ev) => openInApp(ev, x) }, 'Download')] })),
    pics.indexOf(e), () => { viewer = null; });
    el.append(viewer.el);
  }
  async function load() {
    sort.textContent = order === 'newest' ? 'Newest' : 'A–Z';
    try {
      const r = await api(`${folderPath(conv, path)}${order === 'newest' ? '&sort=newest' : ''}`);
      if (gone) return;
      entries = r.entries;
      drawCrumbs(r.title);
      list.replaceChildren(...(entries.length ? entries.map(row) : [h('p', { class: 'muted pad' }, 'Nothing here.')]));
    } catch (e) { if (!gone) { showError(e); list.replaceChildren(h('p', { class: 'muted pad' }, e.message)); } }
  }
  load();
  return { el, dispose() { gone = true; viewer?.dispose(); } };
}

// A file of a conversation's folder in the reader: its directory's listing names it; notes on it go to that chat.
export function folderFileView(conv, path) {
  const [dir, name] = split(path);
  return reader({
    chatId: conv, where: `${encodeURIComponent(conv)}/~${encodeURIComponent(path)}`, back: folderHref(conv, dir),
    file: null, path: folderFilePath(conv, path), missing: 'This file is not in this folder.', named: () => path,
    lookup: async () => (await api(folderPath(conv, dir))).entries.find((e) => e.name === name && e.type === 'file') ?? null,
  });
}
