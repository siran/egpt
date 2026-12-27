// markdown.js — text as HTML: escaped first, then a small markdown (bold, italic, strike, inline and fenced code,
// lists, quotes, headings, GFM tables, links). Only http(s) and mailto links; everything else stays text. No DOM.
// A message's lines break where written; a document's ({ doc: true }, the reader's) run on into paragraphs and list
// items, with real headings, rules and lists nested by indent.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

// An escaped URL fit for href, or null.
export const safeHref = (url) => (/^(https?:\/\/|mailto:)/i.test(url) ? url : null);
const link = (href, label) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;

const emphasis = (s) => s
  .replace(/\*\*(?=\S)(.*?\S)\*\*/g, '<strong>$1</strong>')
  .replace(/(^|\W)__(?=\S)(.*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
  .replace(/(^|[^\w*])\*([^\s*](?:[^*]*?[^\s*])?)\*(?![\w*])/g, '$1<em>$2</em>')
  .replace(/(^|\W)_([^\s_](?:[^_]*?[^\s_])?)_(?!\w)/g, '$1<em>$2</em>')
  .replace(/~~(?=\S)(.*?\S)~~/g, '<del>$1</del>');

// The resolver of a document's own files (renderMarkdown's files): their links and pictures. Set while it renders.
let fileOf = null;
const FILE_LINK_RE = /(!?)\[([^\]]*)\]\(((?:[^()\s\u0000]|\([^()\s\u0000]*\))+)\)/g;
const ownFiles = (s, hold) => s.replace(FILE_LINK_RE, (all, bang, label, url) => {
  const src = fileOf(url);
  if (src) return hold(bang ? `<a href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="${label}" loading="lazy"></a>` : link(src, label));
  return bang && safeHref(url) ? hold(link(url, label || url)) : all;
});

// One line: code spans, links and bare URLs are held aside while the rest gets its emphasis.
export function inline(raw) {
  const held = [];
  const hold = (html) => `\u0000${held.push(html) - 1}\u0000`;
  let s = escapeHtml(String(raw).replace(/\u0000/g, ''));
  s = s.replace(/(`+)(.+?)\1/g, (_, __, code) => hold(`<code>${code}</code>`));
  if (fileOf) s = ownFiles(s, hold);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (all, label, url) => (safeHref(url) ? hold(link(url, emphasis(label))) : all));
  s = s.replace(/\bhttps?:\/\/(?:[^\s\u0000&]|&amp;)+/g, (url) => {
    const [, u, tail] = /^(.*?)([.,;:!?)\]]*)$/.exec(url);
    return `${hold(link(u, u))}${tail}`;
  });
  s = emphasis(s);
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => held[n]);
  return s;
}

const ITEM_RE = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const FENCE_RE = /^\s*(```|~~~)/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const HEAD_RE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE_RE = /^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const DELIM_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const BREAK_RE = /(?: {2,}|\\)$/;

// A document's lines as one run of text: two trailing spaces or a backslash break the line.
const runOn = (ls) => inline(ls.map((l, i) => (i < ls.length - 1 && BREAK_RE.test(l) ? `${l.replace(BREAK_RE, '').trim()}\n` : `${l.trim()} `)).join('').trim()).replace(/\n/g, '<br>');

// A table row's cells: outer pipes dropped, split on the others; \| is a pipe in a cell.
function cells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}
const ALIGN = { ':-:': 'c', '-:': 'r', ':-': 'l' };
function table(head, delim, rows) {
  const align = delim.map((d) => ALIGN[d.replace(/-+/, '-')]);
  const row = (tag, cs) => `<tr>${align.map((a, i) => `<${tag}${a ? ` class="${a}"` : ''}>${inline(cs[i] ?? '')}</${tag}>`).join('')}</tr>`;
  return `<table><thead>${row('th', head)}</thead>${rows.length ? `<tbody>${rows.map((r) => row('td', r)).join('')}</tbody>` : ''}</table>`;
}

// Items [{ indent, ordered, start, lines }]: a deeper indent nests under the item before.
function list(items, doc) {
  const open = [];   // [{ tag, indent }]
  let html = '';
  for (const it of items) {
    const tag = it.ordered ? 'ol' : 'ul';
    while (open.length && open.at(-1).indent > it.indent) html += `</li></${open.pop().tag}>`;
    if (open.at(-1)?.indent === it.indent && open.at(-1).tag !== tag) html += `</li></${open.pop().tag}>`;
    if (open.at(-1)?.indent === it.indent) html += '</li>';
    else { open.push({ tag, indent: it.indent }); html += `<${tag}${it.ordered && it.start !== 1 ? ` start="${it.start}"` : ''}>`; }
    html += `<li>${doc ? runOn(it.lines) : inline(it.lines[0])}`;
  }
  while (open.length) html += `</li></${open.pop().tag}>`;
  return html;
}

// files(url): the path of a file the text names, or null.
export function renderMarkdown(text, { doc = false, files = null } = {}) {
  fileOf = files;
  try { return blocks(text, doc); } finally { fileOf = null; }
}

function blocks(text, doc) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let block = null;   // { kind: 'p' | 'quote', lines } | { kind: 'list', items }
  const flush = () => {
    if (!block) return;
    const { kind, lines: ls, items } = block;
    if (kind === 'list') out.push(list(items, doc));
    else out.push(`<${kind === 'p' ? 'p' : 'blockquote'}>${doc ? runOn(ls) : ls.map(inline).join('<br>')}</${kind === 'p' ? 'p' : 'blockquote'}>`);
    block = null;
  };
  const add = (kind, line) => {
    if (block?.kind !== kind) { flush(); block = { kind, lines: [] }; }
    block.lines.push(line);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flush();
      const code = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const head = HEAD_RE.exec(line);
    if (head) {
      flush();
      const n = head[1].length;
      out.push(doc ? `<h${n}>${inline(head[2])}</h${n}>` : `<p class="h"><strong>${inline(head[2])}</strong></p>`);
      continue;
    }
    if (doc && RULE_RE.test(line)) { flush(); out.push('<hr>'); continue; }
    if (line.includes('|') && lines[i + 1]?.includes('|') && DELIM_RE.test(lines[i + 1])) {
      const th = cells(line), delim = cells(lines[i + 1]);
      if (th.length === delim.length) {
        flush();
        const rows = [];
        for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
        i--;
        out.push(table(th, delim, rows));
        continue;
      }
    }
    const item = ITEM_RE.exec(line);
    if (item) {
      if (block?.kind !== 'list') { flush(); block = { kind: 'list', items: [] }; }
      block.items.push({ indent: doc ? item[1].replace(/\t/g, '    ').length : 0, ordered: !item[2], start: Number(item[3]), lines: [item[4]] });
      continue;
    }
    const quote = QUOTE_RE.exec(line);
    if (quote) { add('quote', quote[1]); continue; }
    if (doc && block?.kind === 'list') { block.items.at(-1).lines.push(line); continue; }
    add('p', line);
  }
  flush();
  return out.join('');
}
