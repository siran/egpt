// pastename.js — names for pasted pictures before a note takes them (notes.js): the suggestion and the dialog.
import { h } from './dom.js';
import { t } from './i18n.js';
import { titleOf } from './notes-store.js';

export const isPicture = (f) => /^image\//.test(f.type);

const GENERIC = /^image(\.\w+)?$/i;
const PICTURE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif)$/i;
const EXT = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };
// What the node replaces in a name (app-notes' files in app.mjs), and the slashes it would cut at.
const REPLACED = /[\\/<>:"|?*\x00-\x1f]/g;
const LONGEST = 80;

const realName = (f) => (f.name && !GENERIC.test(f.name) ? f.name : '');
const extOf = (f) => /\.([A-Za-z0-9]+)$/.exec(realName(f))?.[1] ?? EXT[f.type] ?? f.type.slice('image/'.length).split('+')[0];
const clean = (s) => [...s.replace(REPLACED, ' ').replace(/\s+/g, ' ').trim()].slice(0, LONGEST).join('').trim();
// No letters, hex, or a long run of mixed letters and numbers.
const meaningless = (s) => { const bare = s.replace(/[-_. ]/g, ''); return !/\p{L}/u.test(bare) || /^[0-9a-f]{8,}$/i.test(bare) || (/^[A-Za-z0-9=]{16,}$/.test(s) && /\d\D+\d/.test(s)); };

// The copied <img>'s alt, else its file name. Parsed apart from the page: nothing in it loads or runs.
function fromHtml(html, i) {
  const img = html ? new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img')[i] : null;
  if (!img) return '';
  const alt = clean(img.getAttribute('alt') ?? '').replace(PICTURE_EXT, '');
  if (alt && !GENERIC.test(alt)) return alt;
  const src = img.getAttribute('src') ?? '';
  if (/^data:/i.test(src)) return '';
  let last = src.split(/[?#]/)[0].split('/').pop();
  try { last = decodeURIComponent(last); } catch { /* as written */ }
  const name = clean(last.replace(/\.\w{1,5}$/, ''));
  return GENERIC.test(name) || meaningless(name) ? '' : name;
}

function fromNote(body, now) {
  const two = (n) => String(n).padStart(2, '0');
  const title = body.trim() ? clean(titleOf(body).replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')).replace(PICTURE_EXT, '') : '';
  return `${title || 'image'} ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
}

// i: which of the pasted pictures.
export const suggestName = (f, i, { html, body, now = new Date() }) => realName(f).replace(/\.[A-Za-z0-9]+$/, '') || fromHtml(html, i) || fromNote(body, now);

function named(f, typed, suggestion) {
  const ext = `.${extOf(f)}`;
  let name = typed.trim().replace(REPLACED, '_');
  if (name.toLowerCase().endsWith(ext.toLowerCase())) name = name.slice(0, -ext.length);
  return new File([f], `${name || suggestion}${ext}`, { type: f.type });
}

// Selected whole, its start in sight.
function selectAll(input) {
  input.select();
  input.scrollLeft = 0;
}

// ask(files, from, done): done gets the files, pictures renamed, or null if cancelled.
export function pasteNames() {
  let asked = null;   // { urls, done } while open
  const el = h('div', { class: 'savedscrim', hidden: true, onclick: (e) => { if (e.target === el) close(null); },
    onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); close(null); } } });
  function close(files) {
    if (!asked) return false;
    const { urls, done } = asked;
    asked = null;
    el.hidden = true;
    el.replaceChildren();
    urls.forEach((u) => URL.revokeObjectURL(u));
    done(files);
    return true;
  }
  function ask(files, from, done) {
    close(null);
    const pictures = files.filter(isPicture), several = pictures.length > 1, urls = [];
    const fields = pictures.map((f, i) => {
      const suggestion = suggestName(f, i, from);
      const input = h('input', { type: 'text', class: 'search', autocomplete: 'off', spellcheck: 'false', 'aria-label': several ? t('Name of picture {n}', { n: i + 1 }) : t('File name'), 'aria-describedby': `nameext-${i}`,
        onfocus: () => selectAll(input) });
      input.value = suggestion;
      urls.push(URL.createObjectURL(f));
      const row = h('div', { class: 'namerow' }, h('img', { src: urls[i], alt: t('Pasted picture') }),
        h('span', { class: 'namefield' }, input, h('span', { class: 'muted', id: `nameext-${i}` }, `.${extOf(f)}`)));
      return { f, input, suggestion, row };
    });
    const title = several ? t('Name the pictures') : t('Name the picture');
    const submit = (e) => {
      e.preventDefault();
      const renamed = new Map(fields.map((x) => [x.f, named(x.f, x.input.value, x.suggestion)]));
      close(files.map((f) => renamed.get(f) ?? f));
    };
    asked = { urls, done };
    el.replaceChildren(h('form', { class: 'savedpanel', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, onsubmit: submit },
      h('header', { class: 'bar' }, h('h2', {}, title)),
      h('div', { class: 'scroll namelist' }, fields.map((x) => x.row)),
      h('div', { class: 'namebtns' },
        h('button', { type: 'button', class: 'btn', onclick: () => close(null) }, t('Cancel')),
        h('button', { type: 'submit', class: 'btn primary' }, t('Add')))));
    el.hidden = false;
    fields[0].input.focus();
    selectAll(fields[0].input);
  }
  return { el, ask, back: () => close(null) };
}
