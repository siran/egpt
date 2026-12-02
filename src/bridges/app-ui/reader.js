// reader.js — a chat's file read in the app (#/view/<chat id>/<file id>): markdown as an article, text in a <pre>, HTML
// in a frame sandboxed with nothing allowed (no script, no same-origin), from GET /app/files/<id>?view=1. Under it, notes:
// each a message to the same chat, its first line "📄 <file> › <section>"; a passage selected in the text can be quoted.
import { api, request, sendText, newId, chatPath, fileUrl, openInApp } from './api.js';
import { h, header, size, showError } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { composer } from './composer.js';

export const PREVIEW_MAX = 2 * 1024 * 1024;
const SENT_MS = 3000;
const QUOTE_LINGER_MS = 400;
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

// A passage as a markdown quote, blank lines inside it one.
export const asQuote = (s) => s.replace(/\r\n?/g, '\n').trim().replace(/\n\s*\n/g, '\n\n').split('\n').map((l) => (l.trim() ? `> ${l.trimEnd()}` : '>')).join('\n');

// The heading a node is under: an article's blocks are flat, so the last heading at or before the block holding it.
function headingOf(article, node) {
  let b = node;
  while (b && b.parentNode !== article) b = b.parentNode;
  for (; b; b = b.previousElementSibling) if (/^h[1-6]$/i.test(b.tagName)) return b.textContent.replace(/\s+/g, ' ').trim() || null;
  return null;
}

export function readerView(chatId, fileId) {
  let f = known.get(fileId) ?? null, gone = false, pre = null, content = null, picked = null, hiding = null, queue = Promise.resolve();
  const titleEl = h('span', { class: 'grow' }, f?.name ?? '…');
  const download = (cls) => h('a', { class: cls, href: fileUrl(fileId), download: f?.name ?? true, onclick: (e) => openInApp(e, f) }, 'Download');
  const dl = download('btn');
  const wrap = h('button', { type: 'button', class: 'btn', onclick: () => { wrap.textContent = pre.classList.toggle('nowrap') ? 'Wrap' : 'No wrap'; } }, 'No wrap');
  dl.hidden = !f;
  wrap.hidden = true;
  // A window of its own (the app's, beside the chat in split screen); a browser's new tab. An app without it: none.
  const app = window.egptNative;
  const ownWindow = !app || typeof app.openWindow === 'function'
    ? h('button', { type: 'button', class: 'icon', 'aria-label': 'Open in new window', title: 'Open in new window', onclick: () => (app ? app.openWindow(location.href) : window.open(location.href, '_blank', 'noopener')) }, '↗')
    : null;
  const body = h('div', { class: 'scroll reader' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const quoteBtn = h('button', { type: 'button', class: 'quote', hidden: true, onpointerdown: (e) => { e.preventDefault(); clearTimeout(hiding); }, onclick: quote }, 'Quote');

  // The note's first line names the file, and the section of the last passage quoted (× drops it), kept with the draft.
  const where = `${encodeURIComponent(chatId)}/${encodeURIComponent(fileId)}`;
  const refText = h('span', { class: 'grow' });
  const drop = h('button', { type: 'button', class: 'x', 'aria-label': 'Without the section', onclick: () => setSection(null) }, '×');
  const notes = h('div', { class: 'notes' });
  const box = composer({ key: `egpt-note:${where}`, label: 'A note on this file', onSend: send, above: [notes, h('div', { class: 'ref' }, refText, drop)] });
  const atKey = `egpt-note-at:${where}`;
  let section = null;
  try { section = localStorage.getItem(atKey); } catch (e) { showError(e); }
  const ref = () => `📄 ${f?.name ?? ''}${section ? ` › ${section}` : ''}`;
  const drawRef = () => { refText.textContent = ref(); drop.hidden = !section; box.el.hidden = !f; };
  function setSection(s) {
    section = s || null;
    try { if (section) localStorage.setItem(atKey, section); else localStorage.removeItem(atKey); } catch (e) { showError(e); }
    drawRef();
  }
  drawRef();

  const el = h('section', { class: 'view' }, header(titleEl, { back: `#/chat/${encodeURIComponent(chatId)}`, actions: [wrap, dl, ownWindow] }),
    h('div', { class: 'reader-pane' }, body, quoteBtn), box.el);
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
      drawRef();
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
      if (kind === 'md') return body.replaceChildren(content = h('article', { class: 'md doc', html: renderMarkdown(text, { doc: true }) }));
      content = pre = h('pre', { class: 'plain' }, text);
      body.replaceChildren(pre);
      wrap.hidden = false;
    } catch (e) { if (!gone) { showError(e); say(e.message); } }
  })();

  function send() {
    if (!f || !box.input.value.trim()) return;
    const at = section, head = ref();
    const note = box.take();
    setSection(null);
    deliver({ note, at, text: `${head}\n${note}`, id: newId() });
  }

  // Sent in order: sending…, then "sent ✓" a moment; refused, the node's answer, Retry (the same client id) or Edit.
  function deliver(p) {
    const status = h('span', {}, 'sending…');
    const acts = h('span', { class: 'acts' });
    const row = h('div', { class: 'note' }, status, acts);
    notes.append(row);
    const attempt = async () => {
      row.className = 'note';
      status.textContent = 'sending…';
      acts.replaceChildren();
      try {
        await sendText(chatId, p.text, p.id);
        box.settled(p.note);
        row.className = 'note sent';
        status.textContent = 'sent ✓';
        setTimeout(() => row.remove(), SENT_MS);
      } catch (e) {
        row.className = 'note failed';
        status.textContent = `Not sent: ${e.message}`;
        acts.replaceChildren(
          h('button', { type: 'button', class: 'link', onclick: () => { queue = queue.then(attempt); } }, 'Retry'),
          h('button', { type: 'button', class: 'link', onclick: () => { row.remove(); box.settled(p.note); box.add(p.note); if (p.at) setSection(p.at); } }, 'Edit'));
      }
    };
    queue = queue.then(attempt);
  }

  // A selection in the text (on Android by touch: selectionchange, not mouseup) shows Quote; it stays a moment after the
  // selection goes, as a tap on it may clear the selection before its click.
  function onSelect() {
    const sel = document.getSelection();
    const r = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    const text = r && content?.contains(r.commonAncestorContainer) ? sel.toString() : '';
    clearTimeout(hiding);
    if (text.trim()) {
      picked = { text, at: content === pre ? null : headingOf(content, r.startContainer) };
      quoteBtn.hidden = false;
    } else if (picked) hiding = setTimeout(() => { picked = null; quoteBtn.hidden = true; }, QUOTE_LINGER_MS);
  }
  document.addEventListener('selectionchange', onSelect);
  function quote() {
    if (!picked) return;
    const { text, at } = picked;
    picked = null;
    clearTimeout(hiding);
    quoteBtn.hidden = true;
    document.getSelection()?.removeAllRanges();
    box.add(`${asQuote(text)}\n\n`);
    setSection(at);
  }

  return {
    el,
    dispose() { gone = true; clearTimeout(hiding); document.removeEventListener('selectionchange', onSelect); box.dispose(); },
  };
}
