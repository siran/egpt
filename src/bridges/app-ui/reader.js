// reader.js — a file read in the app, with notes to the chat. HTML is shown in a frame sandboxed with nothing allowed.
import { api, request, sendText, newId, chatPath, openInApp, whyNot, BASE } from './api.js';
import { h, header, size, showError } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { composer } from './composer.js';
import { asQuote, selectionQuoter } from './quote.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

export const PREVIEW_MAX = 2 * 1024 * 1024;
const SENT_MS = 3000;
const TEXT_EXTS = 'txt text log csv tsv json jsonl ndjson yaml yml toml ini conf cfg xml srt vtt diff patch'.split(' ');
const BY_EXT = { md: 'md', markdown: 'md', html: 'html', htm: 'html', ...Object.fromEntries(TEXT_EXTS.map((e) => [e, 'text'])) };

// 'md' | 'text' | 'html', else null.
export function readable(f) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(f?.name ?? ''))?.[1].toLowerCase();
  if (Object.hasOwn(BY_EXT, ext ?? '')) return BY_EXT[ext];
  const mime = String(f?.mime ?? '').split(';')[0].trim().toLowerCase();
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'md';
  if (mime === 'text/html') return 'html';
  return /^text\/|^application\/(?:json|x-ndjson|(?:x-)?yaml|xml)$/.test(mime) ? 'text' : null;
}

export const readerHref = (chatId, fileId) => `#/view/${encodeURIComponent(chatId)}/${encodeURIComponent(fileId)}`;

const known = new Map();
export const remember = (f) => { known.set(f.id, f); };

// UTF-8 (BOM dropped), UTF-16 by its BOM, else read as Windows-1252.
export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

export { asQuote };

// An article's blocks are flat: a node's heading is the last one at or before its block.
function headingOf(article, node) {
  let b = node;
  while (b && b.parentNode !== article) b = b.parentNode;
  for (; b; b = b.previousElementSibling) if (/^h[1-6]$/i.test(b.tagName)) return b.textContent.replace(/\s+/g, ' ').trim() || null;
  return null;
}

export function readerView(chatId, fileId) {
  return reader({
    chatId, where: `${encodeURIComponent(chatId)}/${encodeURIComponent(fileId)}`, back: `#/chat/${encodeURIComponent(chatId)}`,
    file: known.get(fileId) ?? null, path: `files/${encodeURIComponent(fileId)}`, missing: t('This file is not in this chat.'),
    lookup: async () => {
      const { messages } = await api(`${chatPath(chatId)}/messages?since=0`);
      const f = messages.find((m) => m.file?.id === fileId)?.file ?? null;
      if (f) remember(f);
      return f;
    },
  });
}

// src: { chatId: where notes go, where: their drafts' key, back, file: if known, else lookup(); path: its bytes under
// /app/; missing: said when there is none; named?: f → its 📄 name }.
export function reader({ chatId, where, back, file, lookup, path, missing, named = (x) => x.name }) {
  let f = file, gone = false, failed = false, pre = null, content = null, queue = Promise.resolve();
  const url = BASE + path;
  const titleEl = h('span', { class: 'grow' }, f?.name ?? '…');
  const download = (cls) => h('a', { class: cls, href: url, download: f?.name ?? true, onclick: (e) => openInApp(e, f) }, t('Download'));
  const dl = download('btn');
  const wrap = h('button', { type: 'button', class: 'btn', onclick: () => { wrap.textContent = pre.classList.toggle('nowrap') ? t('Wrap') : t('No wrap'); } }, t('No wrap'));
  dl.hidden = !f;
  wrap.hidden = true;
  const app = window.egptNative;
  const ownWindow = !app || typeof app.openWindow === 'function'
    ? h('button', { type: 'button', class: 'icon', 'aria-label': t('Open in new window'), title: t('Open in new window'), onclick: () => (app ? app.openWindow(location.href) : window.open(location.href, '_blank', 'noopener')) }, icon('external-link'))
    : null;
  const body = h('div', { class: 'scroll reader' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const quoter = selectionQuoter({
    within: (r) => (content?.contains(r.commonAncestorContainer) ? { at: content === pre ? null : headingOf(content, r.startContainer) } : null),
    onQuote: (text, { at }) => { box.add(`${asQuote(text)}\n\n`); setSection(at); },
  });

  const refText = h('span', { class: 'grow' });
  const drop = h('button', { type: 'button', class: 'x', 'aria-label': t('Without the section'), onclick: () => setSection(null) }, icon('x'));
  const notes = h('div', { class: 'notes' });
  const box = composer({ key: `egpt-note:${where}`, label: t('A note on this file'), onSend: send, above: [notes, h('div', { class: 'ref' }, refText, drop)] });
  const atKey = `egpt-note-at:${where}`;
  let section = null;
  try { section = localStorage.getItem(atKey); } catch (e) { showError(e); }
  const ref = () => `📄 ${f ? named(f) : ''}${section ? ` › ${section}` : ''}`;
  const drawRef = () => { refText.textContent = ref(); drop.hidden = !section; box.el.hidden = !f; };
  function setSection(s) {
    section = s || null;
    try { if (section) localStorage.setItem(atKey, section); else localStorage.removeItem(atKey); } catch (e) { showError(e); }
    drawRef();
  }
  drawRef();

  const el = h('section', { class: 'view' }, header(titleEl, { back, actions: [wrap, dl, ownWindow] }),
    h('div', { class: 'reader-pane' }, body, quoter.button), box.el);
  const say = (text) => body.replaceChildren(h('div', { class: 'empty' }, h('p', {}, text), f ? download('btn primary') : null));
  const tooLarge = (n) => say(t('Too large to preview ({size}; up to {max}). Download it to open it.', { size: size(n), max: size(PREVIEW_MAX) }));

  async function load() {
    failed = false;
    try {
      if (!f) f = await lookup();
      if (gone) return;
      if (!f) { titleEl.textContent = t('File'); return say(missing); }
      titleEl.textContent = f.name;
      dl.setAttribute('download', f.name);
      dl.hidden = false;
      drawRef();
      if (/^image\//.test(f.mime ?? '')) return body.replaceChildren(h('img', { class: 'readimg', src: url, alt: f.name }));
      const kind = readable(f);
      if (!kind) return say(t('No preview for {name}.', { name: f.name }));
      if (f.size > PREVIEW_MAX) return tooLarge(f.size);
      if (kind === 'html') {
        body.classList.add('framed');
        return body.replaceChildren(h('iframe', { sandbox: true, src: `${url}${url.includes('?') ? '&' : '?'}view=1`, title: f.name, referrerpolicy: 'no-referrer' }));
      }
      const r = await request(path);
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
    } catch (e) { if (!gone) { failed = true; showError(e); say(e.message); } }
  }
  load();
  const onBack = () => { if (failed) load(); };   // what was read stays
  window.addEventListener('egpt-back', onBack);

  function send() {
    if (!f || !box.input.value.trim()) return;
    const at = section, head = ref();
    const note = box.take();
    setSection(null);
    deliver({ note, at, text: `${head}\n${note}`, id: newId() });
  }

  function deliver(p) {
    const status = h('span', {}, t('sending…'));
    const acts = h('span', { class: 'acts' });
    const row = h('div', { class: 'note' }, status, acts);
    notes.append(row);
    const attempt = async () => {
      row.className = 'note';
      status.textContent = t('sending…');
      acts.replaceChildren();
      try {
        await sendText(chatId, p.text, p.id);
        box.settled(p.note);
        row.className = 'note sent';
        status.textContent = t('sent ✓');
        setTimeout(() => row.remove(), SENT_MS);
      } catch (e) {
        row.className = 'note failed';
        status.textContent = t('Not sent: {error}', { error: whyNot(e, t('The message was not sent.')) });
        acts.replaceChildren(
          h('button', { type: 'button', class: 'link', onclick: () => { queue = queue.then(attempt); } }, t('Retry')),
          h('button', { type: 'button', class: 'link', onclick: () => { row.remove(); box.settled(p.note); box.add(p.note); if (p.at) setSection(p.at); } }, t('Edit')));
      }
    };
    queue = queue.then(attempt);
  }

  return {
    el,
    dispose() { gone = true; quoter.dispose(); box.dispose(); window.removeEventListener('egpt-back', onBack); },
  };
}
