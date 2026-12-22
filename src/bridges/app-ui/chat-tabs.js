// chat-tabs.js — a chat's Media and Links tabs (GET /app/chats/<id>/media and /links), beside the chat itself.
// Media: a grid of thumbnails for images (a tap opens the viewer), a row for any other file (a tap opens it, as in the chat);
// Links: host, url and date, a tap opens it outside. Each list is read when its tab is shown, a page at a time.
import { api, chatPath, openInApp } from './api.js';
import { h, size, whenShort, showError } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

const PAGE = 60, RETRIES = 3;
const isImage = (it) => /^image\//.test(it.mime ?? '');
const isVideo = (it) => /^video\//.test(it.mime ?? '');
const inGallery = (it) => isImage(it) || isVideo(it);   // audio and documents are not in the viewer
const isAudio = (it) => /^audio\//.test(it.mime ?? '');
const AUTO = /^\d{8}-\d{6}-/;   // a name the node gave a saved file: nothing to read
const typeOf = (it) => (isImage(it) ? t('Photo') : isAudio(it) ? t('Voice note') : /^video\//.test(it.mime ?? '') ? t('Video') : /\/pdf$/.test(it.mime ?? '') ? 'PDF' : t('Document'));
const label = (it) => (AUTO.test(it.name) ? it.caption || it.from || typeOf(it) : it.name);
const caption = (it) => [it.from, it.caption].filter(Boolean).join(' — ') || label(it);
const fileOf = (it) => ({ id: decodeURIComponent(it.url.split('/').pop()), name: it.name, mime: it.mime });
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };

// view(items, at, more): the chat's gallery viewer; more: { has(), load() } for the pages the Media tab has not read yet. onTab(name): the chat's own panes show or hide.
export function chatTabs(chatId, { view, onTab }) {
  const tab = { chat: null, media: null, links: null };
  const mediaPane = h('div', { class: 'tabpane', hidden: true });
  const linksPane = h('div', { class: 'tabpane', hidden: true });
  const pages = {};   // name → { has(), load() } of its paged list
  const panes = { media: mediaPane, links: linksPane };
  const bar = h('nav', { class: 'chat-tabs' });
  let current = 'chat', gone = false;

  // A paged list in `pane`: load(before) → the next items; draw(items, list) adds them.
  function paged(pane, name, draw, emptyText) {
    const list = h('div', { class: name === 'media' ? 'mediagrid' : 'linklist' });
    const more = h('button', { type: 'button', class: 'btn', hidden: true }, t('Load more'));
    const empty = h('div', { class: 'sub tabempty', hidden: true }, emptyText);
    pane.replaceChildren(list, empty, more);
    let before = null, busy = false;
    const all = [];
    const next = async () => {
      if (busy) return;
      busy = true;
      try {
        const items = await api(`${chatPath(chatId)}/${name}?limit=${PAGE}${before ? `&before=${before}` : ''}`);
        if (gone) return;
        all.push(...items);
        draw(items, list, all);
        if (items.length) before = items[items.length - 1].ts;
        more.hidden = items.length < PAGE;
        empty.hidden = all.length > 0;
      } catch (e) { showError(e); } finally { busy = false; }
    };
    more.addEventListener('click', next);
    pages[name] = { has: () => !more.hidden, load: async () => { await next(); }, count: () => all.length };
    return next();
  }

  // The gallery as the viewer takes it: the list's images and videos, in the grid's order, and the pages after them.
  const galleryItem = (i) => ({ src: i.url, name: caption(i), video: isVideo(i),
    actions: () => [h('a', { class: 'btn', href: i.url, download: i.name, onclick: (ev) => openInApp(ev, fileOf(i)) }, t('Download'))] });
  const openGallery = (all, it) => {
    const list = () => all.filter(inGallery);
    const more = { has: () => pages.media.has(),
      async load() {
        const seen = new Set(list());
        while (pages.media.has()) {
          await pages.media.load();
          const fresh = list().filter((x) => !seen.has(x));
          if (fresh.length) return fresh.map(galleryItem);
        }
        return [];
      } };
    view(list().map(galleryItem), list().indexOf(it), more);
  };
  const drawMedia = (items, list, all) => {
    for (const it of items) {
      if (isImage(it)) {
        const src = it.thumb_url ?? it.url;
        let tries = 0;
        const img = h('img', { src, alt: label(it), loading: 'lazy',
          onerror: () => { if (tries < RETRIES) setTimeout(() => { img.src = `${src}?try=${++tries}`; }, 1000 * 2 ** tries); } });
        list.append(h('a', { class: 'mediacell', href: it.url, title: caption(it), onclick: (e) => { e.preventDefault(); openGallery(all, it); } }, img));
      } else if (isVideo(it)) {
        list.append(h('a', { class: 'filecard mediarow', href: it.url, download: it.name, onclick: (e) => { e.preventDefault(); openGallery(all, it); } },
          h('span', { class: 'fileicon' }, icon('file')),
          h('span', { class: 'grow' }, h('span', { class: 'fname' }, label(it)), h('span', { class: 'sub' }, [typeOf(it), it.size != null ? size(it.size) : null, whenShort(it.ts)].filter(Boolean).join(' · ')))));
      } else if (isAudio(it)) {
        list.append(h('div', { class: 'filecard mediarow' },
          h('span', { class: 'fileicon' }, icon('file')),
          h('span', { class: 'grow' }, h('span', { class: 'fname' }, label(it)), h('span', { class: 'sub' }, whenShort(it.ts)),
            h('audio', { controls: true, preload: 'none', src: it.url }))));
      } else {
        const pdf = it.mime === 'application/pdf', web = !window.egptNative?.download;
        list.append(h('a', { class: 'filecard mediarow', href: pdf && web ? `${it.url}?view=1` : it.url, ...(pdf && web ? { target: '_blank', rel: 'noopener' } : { download: it.name }), onclick: (e) => openInApp(e, fileOf(it)) },
          h('span', { class: 'fileicon' }, icon('file')),
          h('span', { class: 'grow' }, h('span', { class: 'fname' }, label(it)), h('span', { class: 'sub' }, [typeOf(it), it.size != null ? size(it.size) : null, whenShort(it.ts)].filter(Boolean).join(' · ')))));
      }
    }
  };
  const drawLinks = (items, list) => {
    for (const it of items) {
      list.append(h('a', { class: 'filecard linkrow', href: it.url, target: '_blank', rel: 'noopener noreferrer' },
        h('span', { class: 'fileicon' }, icon('external-link')),
        h('span', { class: 'grow' }, h('span', { class: 'fname' }, hostOf(it.url)), h('span', { class: 'sub linkurl' }, it.url), h('span', { class: 'sub' }, whenShort(it.ts)))));
    }
  };
  const loaders = {
    media: () => paged(mediaPane, 'media', drawMedia, t('No media in this chat yet')),
    links: () => paged(linksPane, 'links', drawLinks, t('No links in this chat yet')),
  };

  const labels = { chat: t('Chat'), media: t('Media'), links: t('Links') };
  for (const name of Object.keys(labels)) {
    tab[name] = h('button', { type: 'button', class: name === current ? 'on' : '', onclick: () => show(name) }, labels[name]);
    bar.append(tab[name]);
  }
  function show(name) {
    current = name;
    for (const [n, b] of Object.entries(tab)) b.className = n === name ? 'on' : '';
    for (const [n, p] of Object.entries(panes)) p.hidden = n !== name;
    onTab(name);
    if (loaders[name]) loaders[name]().catch(showError);
  }
  return { bar, panes: [mediaPane, linksPane], show, dispose() { gone = true; } };
}
