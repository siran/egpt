// notes.js — #/notes (the Notes, Saved and Diary views) and #/note/<id>. A note changed elsewhere while edited keeps
// both versions; unsaved text is a draft in localStorage.
import { api, MAX_FILE_BYTES } from './api.js';
import { h, header, whenList, showError, size, tabbed, timeCards, tile, searchBox } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { renderMarkdown } from './markdown.js';
import { notes, newNoteId, titleOf, isConflict, isPinsNote, diaryDay, noteFile } from './notes-store.js';
import { hasWords, isLinksNote } from './linklog.js';
import { sendTo } from './sendto.js';
import { imageViewer } from './viewer.js';
import { unmarked } from './find.js';
import { isSaved, savedSection } from './saved.js';
import { diarySection } from './diary.js';
import { fullDay } from './calendar.js';
import { pasteNames, isPicture } from './pastename.js';

const SAVE_DELAY_MS = 800;
const DRAFT = 'egpt-mynote:';
export const noteHref = (id) => `#/note/${encodeURIComponent(id)}`;
export const diaryHref = (day) => `#/notes/diary${day ? `/${day}` : ''}`;
// Where a note's Back and Delete go.
const listHref = (id) => (diaryDay(id) ? diaryHref(diaryDay(id)) : '#/notes');
export const noteHtml = (body) => renderMarkdown(body, { files: noteFile });

// The desktop app's new window is the browser, with no session, so files open or download from here.
export function fileTaps(host) {
  let viewer = null;
  const onclick = (e) => {
    const a = e.target.closest?.('a[href^="/app/"]'), img = a?.querySelector('img');
    if (!a) return;
    if (!img) { a.download = ''; return; }
    e.preventDefault();
    if (viewer) return;
    viewer = imageViewer([{ src: a.getAttribute('href'), name: img.alt, actions: () => [] }], 0, () => { viewer = null; });
    host().append(viewer.el);
  };
  return { onclick, back: () => (viewer ? (viewer.back(), true) : false), dispose: () => viewer?.dispose() };
}

const readDraft = (id) => { try { const d = JSON.parse(localStorage.getItem(DRAFT + id)); return typeof d?.text === 'string' ? d : null; } catch { return null; } };
const writeDraft = (id, d) => { try { if (d) localStorage.setItem(DRAFT + id, JSON.stringify(d)); else localStorage.removeItem(DRAFT + id); } catch (e) { showError(e); } };
const draftIds = () => { try { return Object.keys(localStorage).filter((k) => k.startsWith(DRAFT)).map((k) => k.slice(DRAFT.length)); } catch { return []; } };
const fresh = new Set();
const saving = new Map();   // a view opened during a save reads the draft after it
const newBody = (id) => (diaryDay(id) ? `# ${diaryDay(id)}\n` : '');

const TABS = [['own', '#/notes'], ['saved', '#/notes/saved'], ['diary', '#/notes/diary']];
let query = '', tabFocus = false;   // the search as it was left; a tab chosen keeps the focus on the next view

// The Notes view lists what has no view of its own, and every conflict copy and unsaved draft.
const listed = (n) => isConflict(n.id) || !!readDraft(n.id) || !(isLinksNote(n.id) || diaryDay(n.id) || isSaved(n));
// The lines under the title, without their marks.
const preview = (body) => unmarked(String(body).split(/\r\n|\n|\r/).filter((l) => l.trim()).slice(1, 4).join(' '), []).text.trim();

const gone403 = (box) => () => box.replaceChildren(h('p', { class: 'muted pad' }, t('Notes are not available here.')));

function tabList(on) {
  const names = { own: t('Notes'), saved: t('Saved'), diary: t('Diary') };
  const open = (i) => { const [, href] = TABS[(i + TABS.length) % TABS.length]; tabFocus = true; location.assign(href); };
  const tabs = TABS.map(([key, href], i) => h('a', { role: 'tab', id: `notestab-${key}`, href, 'aria-selected': String(key === on), 'aria-controls': 'notespanel', tabindex: key === on ? '0' : '-1',
    onclick: () => { tabFocus = true; },
    onkeydown: (e) => {
      const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: TABS.length - 1, ' ': i }[e.key];
      if (to == null) return;
      e.preventDefault();
      open(to);
    } }, names[key]));
  if (tabFocus) { tabFocus = false; queueMicrotask(() => tabs[TABS.findIndex(([key]) => key === on)].focus()); }
  return h('div', { class: 'seg', role: 'tablist', 'aria-label': t('Notes views') }, tabs);
}

function ownNotes() {
  const list = h('div', { class: 'list cardlist' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search notes'), 'aria-label': t('Search notes'), oninput: () => { query = search.value; draw(); } });
  search.value = query;
  const fab = h('button', { type: 'button', class: 'fab', 'aria-label': t('New note'), title: t('New note'), onclick: () => { const id = newNoteId(); fresh.add(id); location.assign(noteHref(id)); } }, icon('plus'));
  const el = h('div', { class: 'tabbody' }, h('div', { class: 'findbar' }, searchBox(search)), h('div', { class: 'scroll' }, list));
  function row(n, pins) {
    const pinned = pins.includes(n.id), draft = readDraft(n.id), conflict = isConflict(n.id), body = draft?.text ?? n.body;
    const said = [conflict ? t('Conflict copy: both versions were kept') : null, draft ? t('Not saved yet') : null].filter(Boolean).join(' · ') || preview(body);
    return h('div', { class: 'item' }, h('a', { class: 'row', href: noteHref(n.id) },
      conflict ? tile(icon('alert-triangle'), 'warn') : tile(icon('file-text')),
      h('span', { class: 'grow' }, h('span', { class: 'name' }, h('span', { class: 'title' }, titleOf(body)), h('span', { class: 'time' }, whenList(n.updated, !pinned))),
        said ? h('span', { class: 'sub' }, said) : null)),
    h('button', { type: 'button', class: pinned ? 'pin on' : 'pin', 'aria-label': pinned ? t('Unpin') : t('Pin'), title: pinned ? t('Unpin') : t('Pin'), 'aria-pressed': String(pinned),
      onclick: () => notes.pin(n.id).then(draw, showError) }, icon('pin')));
  }
  // A search also finds the diary's days, which have no search of their own over them all.
  function dayCards(all, q) {
    const days = q ? all.filter((n) => diaryDay(n.id) && !readDraft(n.id) && hasWords(n.body, q)).sort((a, b) => diaryDay(b.id).localeCompare(diaryDay(a.id))) : [];
    if (!days.length) return [];
    return [h('h2', { class: 'gtitle' }, t('Diary')), h('div', { class: 'card list2' }, days.map((n) => h('a', { class: 'row', href: diaryHref(diaryDay(n.id)) }, tile(icon('book')),
      h('span', { class: 'grow' }, h('span', { class: 'title' }, fullDay(diaryDay(n.id))), h('span', { class: 'sub' }, preview(n.body))))))];
  }
  function draw() {
    if (!notes.loaded()) return;
    const all = notes.list(), ids = new Set(all.map((n) => n.id)), pins = notes.pins(), q = search.value;
    const unsaved = draftIds().filter((id) => !ids.has(id) && !isPinsNote(id) && !notes.get(id)).map((id) => ({ id, body: readDraft(id)?.text ?? '' }));
    const shown = [...unsaved, ...all].filter((n) => listed(n) && hasWords(readDraft(n.id)?.text ?? n.body, q));
    const days = dayCards(all, q);
    list.replaceChildren(...timeCards(shown, (n) => n.updated || Date.now(), (n) => row(n, pins), (n) => pins.includes(n.id)), ...days,
      ...(shown.length || days.length ? [] : [h('p', { class: 'muted pad' }, q ? t('No note matches.') : t('No notes yet.'))]));
  }
  const stop = notes.watch(draw, gone403(list));
  return { el, fab, dispose: stop };
}

// day: the Diary view's, from the address.
export function notesView(tab = 'own', day = null) {
  const body = tab === 'saved' ? savedSection() : tab === 'diary'
    ? diarySection({ ...(day ? { day } : {}), title: false, onDay: (d) => history.replaceState(history.state, '', diaryHref(d)) }) : ownNotes();
  const panel = h('div', { class: 'tabbody', role: 'tabpanel', id: 'notespanel', 'aria-labelledby': `notestab-${tab}` },
    tab === 'diary' ? h('div', { class: 'scroll' }, h('div', { class: 'cards' }, body.el)) : body.el);
  const el = h('section', { class: 'view notesv' }, header(t('Notes'), { back: '#/' }), tabList(tab), panel, body.fab ?? null);
  return tabbed({ el, back: () => body.back?.() ?? false, dispose: () => body.dispose() });
}

export function noteView(id) {
  let noteId = id, rev = 0, base = newBody(id), mode = 'read', gone = false, ready = false, timer = null, busy = false;
  const area = h('textarea', { class: 'noteedit', placeholder: t('Write a note'), 'aria-label': t('Write a note'),
    oninput: () => { keepDraft(); say(t('Not saved yet')); clearTimeout(timer); timer = setTimeout(save, SAVE_DELAY_MS); },
    onkeydown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); } },
    onpaste: (e) => { const files = [...(e.clipboardData?.files ?? [])]; if (files.length && !e.clipboardData.types.includes('text/plain')) { e.preventDefault(); paste(files, e.clipboardData); } } });
  const picker = h('input', { type: 'file', class: 'hidden', multiple: true, onchange: () => { const files = [...picker.files]; picker.value = ''; attach(files); } });
  const taps = fileTaps(() => el);
  const read = h('article', { class: 'md doc', onclick: taps.onclick });
  const status = h('p', { class: 'muted small notestatus', role: 'status' });
  const banner = h('div', { class: 'notebanner', role: 'alert', hidden: true });
  const act = (name, label, run) => h('button', { type: 'button', class: 'icon', 'aria-label': label, title: label, onclick: run }, icon(name));
  const attachBtn = act('paperclip', t('Attach a file'), () => picker.click());
  const toggle = h('button', { type: 'button', class: 'btn', onclick: () => setMode(mode === 'read' ? 'edit' : 'read') });
  const pinBtn = act('pin', t('Pin'), () => notes.pin(noteId).then(draw, showError));
  const sendBtn = act('send-horizontal', t('Send to…'), () => picking.open(area.value.trim()));
  const delBtn = act('trash-2', t('Delete'), del);
  const picking = sendTo();
  const naming = pasteNames();
  const body = h('div', { class: 'scroll notebody' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const el = h('section', { class: 'view note' }, header(t('Note'), { back: listHref(id), actions: [toggle, attachBtn, pinBtn, sendBtn, delBtn] }), banner, body, status, picker, picking.el, naming.el);

  const say = (text) => { status.textContent = text; };
  const dirty = () => area.value !== base;
  const deleted = () => !!notes.get(noteId)?.deleted;
  function keepDraft(sent) {
    writeDraft(noteId, dirty() ? { text: area.value, base, rev, ...(sent != null ? { sent } : {}) } : null);
  }
  function draw() {
    if (!ready) return;
    toggle.textContent = mode === 'read' ? t('Edit') : t('Preview');
    attachBtn.hidden = mode !== 'edit';
    const pinned = notes.pins().includes(noteId);
    pinBtn.setAttribute('aria-pressed', String(pinned));
    pinBtn.setAttribute('title', pinned ? t('Unpin') : t('Pin'));
    pinBtn.setAttribute('aria-label', pinned ? t('Unpin') : t('Pin'));
    pinBtn.className = pinned ? 'icon on' : 'icon';
    if (mode === 'edit') { if (area.parentNode !== body) body.replaceChildren(area); return; }
    if (deleted() && !dirty()) return body.replaceChildren(h('p', { class: 'muted pad' }, t('This note was deleted.')));
    read.innerHTML = noteHtml(area.value);
    if (read.parentNode !== body) body.replaceChildren(read);
  }
  function setMode(m) {
    mode = m;
    draw();
    if (m === 'edit') area.focus();
    else save();
  }
  // Another version from the node is taken only when nothing typed is unsaved; the cursor stays with its text.
  function follow(n) {
    if (!n || busy || saving.has(noteId) || n.rev === rev || dirty()) return;
    rev = n.rev;
    base = n.body;
    if (area.value !== n.body) {
      const old = area.value, from = area.selectionStart ?? 0, to = area.selectionEnd ?? 0;
      area.value = n.body;
      area.setSelectionRange?.(carry(old, n.body, from), carry(old, n.body, to));
    }
  }

  function save() {
    clearTimeout(timer);
    if (saving.has(noteId)) return saving.get(noteId);
    const text = area.value, at = noteId;
    if (!ready || text === base || !text.trim()) return Promise.resolve();
    keepDraft(text);
    say(t('Saving…'));
    const p = notes.save(at, text, rev).then((r) => {
      rev = r.note.rev;
      base = text;
      writeDraft(at, null);
      if (r.conflict) moveTo(r.note.id, at);
      keepDraft();
      say(dirty() ? t('Not saved yet') : t('Saved.'));
      return true;
    }, (e) => { say(t('Not saved: {error}', { error: e.message })); return false; }).then((ok) => {
      saving.delete(at);
      if (ok && dirty() && area.value.trim()) return save();
      if (ok && !gone) draw();
    });
    saving.set(at, p);
    return p;
  }
  function moveTo(copy, from) {
    noteId = copy;
    if (gone) return;
    history.replaceState?.(history.state, '', noteHref(copy));
    banner.hidden = false;
    banner.replaceChildren(h('span', {}, t('This note changed elsewhere. What you typed is kept in this copy.')), h('a', { href: noteHref(from) }, t('Open the other version')));
  }

  function tooBig(files) {
    const big = files.find((f) => f.size > MAX_FILE_BYTES);
    if (big) showError(new Error(t('{name} is {size}; the server takes up to {max}', { name: big.name, size: size(big.size), max: size(MAX_FILE_BYTES) })));
    return !!big;
  }
  // Pictures are named first.
  function paste(files, data) {
    if (busy || tooBig(files)) return;
    if (!files.some(isPicture)) return attach(files);
    naming.ask(files, { html: data.getData('text/html'), body: area.value }, (named) => { area.focus(); if (named) attach(named); });
  }

  async function attach(files) {
    if (!files.length || busy || tooBig(files)) return;
    await save();
    busy = true;
    area.setAttribute('readonly', '');
    say(t('uploading…'));
    try {
      const n = notes.get(noteId);
      if (!n || n.deleted) { const r = await notes.save(noteId, area.value, n?.rev ?? 0); rev = r.note.rev; base = area.value; }
      for (const f of files) {
        const r = await api(`notes/${noteId}/files`, { method: 'POST', body: f, headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(f.name || 'image.png') } });
        notes.take(r.note);
        rev = r.note.rev;
        base = area.value = r.note.body;
      }
      writeDraft(noteId, null);
      say(t('Saved.'));
    } catch (e) { say(''); showError(e); } finally { busy = false; area.removeAttribute('readonly'); }
  }

  async function del() {
    if (!window.confirm(t('Delete this note?'))) return;
    clearTimeout(timer);
    await saving.get(noteId);
    const n = notes.get(noteId);
    try {
      if (n && !n.deleted) {
        const r = await notes.remove(noteId, rev);
        if (r.conflict) {
          banner.hidden = false;
          banner.replaceChildren(h('span', {}, t('This note changed elsewhere, so it was not deleted.')));
          follow(r.note);
          return draw();
        }
      }
      writeDraft(noteId, null);
      base = area.value;
      location.replace(listHref(noteId));
    } catch (e) { showError(e); }
  }

  function begin() {
    const n = notes.get(noteId), d = readDraft(noteId);
    if (n && !n.deleted) { rev = n.rev; base = n.body; } else { rev = n?.rev ?? 0; }
    area.value = base;
    if (d && !(n && d.text === n.body)) {
      area.value = d.text;
      // The node holds what was last sent: typing since is not a change from elsewhere.
      if (!(n && d.sent === n.body)) { base = d.base ?? base; rev = d.rev ?? rev; }
      mode = 'edit';
    } else {
      if (d) writeDraft(noteId, null);
      mode = !n || n.deleted ? (n ? 'read' : 'edit') : 'read';
    }
    ready = true;
    draw();
    if (d && dirty()) { say(t('Not saved yet')); save(); }
    if (!n && !d) area.focus();
  }

  let stop = () => {};
  (async () => {
    await saving.get(id);
    if (gone) return;
    stop = notes.watch(() => {
      if (gone) return;
      // The saved copy may lack the note: only the node can say it is new.
      if (!ready) { if (notes.get(noteId) || notes.synced()) begin(); return; }
      follow(notes.get(noteId));
      draw();
    }, gone403(body));
    if (!ready && (fresh.has(noteId) || readDraft(noteId))) begin();   // no wait for a node that may not answer
  })();
  const flush = () => { if (document.hidden) save(); };
  document.addEventListener('visibilitychange', flush);
  const onBack = () => save();
  window.addEventListener('egpt-back', onBack);
  return {
    el,
    back: () => naming.back() || taps.back() || picking.back(),
    dispose() { save(); gone = true; stop(); taps.dispose(); picking.dispose(); naming.back(); document.removeEventListener('visibilitychange', flush); window.removeEventListener('egpt-back', onBack); },
  };
}

// EditorLogic.carry: where a cursor at `pos` of `old` goes in `text`.
export function carry(old, text, pos) {
  let p = 0, q = 0;
  const max = Math.min(old.length, text.length);
  while (p < max && old[p] === text[p]) p++;
  while (q < max - p && old[old.length - 1 - q] === text[text.length - 1 - q]) q++;
  const to = pos <= p ? pos : pos >= old.length - q ? pos + text.length - old.length : text.length - q;
  return Math.min(text.length, Math.max(0, to));
}
