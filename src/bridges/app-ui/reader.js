// reader.js — a chat's file read in the app (#/view/<chat id>/<file id>): markdown as an article, text in a <pre>, HTML
// in a frame sandboxed with nothing allowed (no script, no same-origin), from GET /app/files/<id>?view=1.
import { api, request, chatPath, fileUrl, openInApp } from './api.js';
import { h, header, size, showError } from './dom.js';
import { renderMarkdown } from './markdown.js';

export const PREVIEW_MAX = 2 * 1024 * 1024;
const TEXT_EXTS = 'txt text log csv tsv json jsonl ndjson yaml yml toml ini conf cfg xml srt vtt diff patch'.split(' ');
const BY_EXT = { md: 'md', markdown: 'md', html: 'html', htm: 'html', ...Object.fromEntries(TEXT_EXTS.map((e) => [e, 'text'])) };

// 'md' | 'text' | 'html' for a file the reader shows, else null: by its extension, else its type.
export function readable(f) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(f?.name ?? ''))?.[1].toLowerCase();
  if (Object.hasOwn(BY_EXT, ext ?? '')) return BY_EXT[ext];
  const mime = String(f?.mime ?? '').split(';')[0].trim().toLowerCase();
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'md';
  if (mime === 'text/html') return 'html';
  return /^text\/|^application\/(?:json|x-ndjson|(?:x-)?yaml|xml)$/.test(mime) ? 'text' : null;
}

export const readerHref = (chatId, fileId) => `#/view/${encodeURIComponent(chatId)}/${encodeURIComponent(fileId)}`;

// A file tapped in a chat: the reader has it at once; after a reload it is looked up in the chat's messages.
const known = new Map();
export const remember = (f) => { known.set(f.id, f); };

// UTF-8 (its BOM dropped), UTF-16 by its BOM; bytes that are not UTF-8 are read as Windows-1252.
export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

export function readerView(chatId, fileId) {
  let f = known.get(fileId) ?? null, gone = false, pre = null;
  const titleEl = h('span', { class: 'grow' }, f?.name ?? '…');
  const download = (cls) => h('a', { class: cls, href: fileUrl(fileId), download: f?.name ?? true, onclick: (e) => openInApp(e, f) }, 'Download');
  const dl = download('btn');
  const wrap = h('button', { type: 'button', class: 'btn', onclick: () => { wrap.textContent = pre.classList.toggle('nowrap') ? 'Wrap' : 'No wrap'; } }, 'No wrap');
  dl.hidden = !f;
  wrap.hidden = true;
  const body = h('div', { class: 'scroll reader' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const el = h('section', { class: 'view' }, header(titleEl, { back: `#/chat/${encodeURIComponent(chatId)}`, actions: [wrap, dl] }), body);
  const say = (text) => body.replaceChildren(h('div', { class: 'empty' }, h('p', {}, text), f ? download('btn primary') : null));
  const tooLarge = (n) => say(`Too large to preview (${size(n)}; up to ${size(PREVIEW_MAX)}). Download it to open it.`);

  (async () => {
    try {
      if (!f) {
        const { messages } = await api(`${chatPath(chatId)}/messages?since=0`);
        f = messages.find((m) => m.file?.id === fileId)?.file ?? null;
        if (f) remember(f);
      }
      if (gone) return;
      if (!f) { titleEl.textContent = 'File'; return say('This file is not in this chat.'); }
      titleEl.textContent = f.name;
      dl.setAttribute('download', f.name);
      dl.hidden = false;
      const kind = readable(f);
      if (!kind) return say(`No preview for ${f.name}.`);
      if (f.size > PREVIEW_MAX) return tooLarge(f.size);
      if (kind === 'html') {
        body.classList.add('framed');
        return body.replaceChildren(h('iframe', { sandbox: true, src: `${fileUrl(fileId)}?view=1`, title: f.name, referrerpolicy: 'no-referrer' }));
      }
      const r = await request(`files/${encodeURIComponent(fileId)}`);
      const declared = Number(r.headers.get('content-length'));
      if (declared > PREVIEW_MAX) { r.body?.cancel().catch(() => {}); return tooLarge(declared); }
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (gone) return;
      if (bytes.length > PREVIEW_MAX) return tooLarge(bytes.length);
      const text = decodeText(bytes);
      if (kind === 'md') return body.replaceChildren(h('article', { class: 'md doc', html: renderMarkdown(text, { doc: true }) }));
      pre = h('pre', { class: 'plain' }, text);
      body.replaceChildren(pre);
      wrap.hidden = false;
    } catch (e) { if (!gone) { showError(e); say(e.message); } }
  })();

  return { el, dispose() { gone = true; } };
}
