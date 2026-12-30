// diary.js — the diary: its month and the chosen day. The Diary view of Notes, and a section of #/today.
import { api, openInApp } from './api.js';
import { h, hhmm, showError, refreshing, tile, searchBox } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { savedCopy } from './offline.js';
import { openAt } from './find.js';
import { saved, isSaved, parseBody, asHit, elsewhere } from './saved.js';
import { notes, diaryId } from './notes-store.js';
import { noteHref, noteHtml, fileTaps } from './notes.js';
import { isoDay, hasWords } from './linklog.js';
import { netLabel } from './net.js';
import { calendar, dateOf, fullDay } from './calendar.js';

const POLL_MS = 60_000;
const tz = (day) => -dateOf(day).getTimezoneOffset();
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
// What was written for a day: its note without the `# <date>` heading; '' with none.
export function writtenOn(day) {
  const n = notes.get(diaryId(day));
  return !n || n.deleted ? '' : n.body.replace(new RegExp(`^\\s*# ${day}[ \\t]*(\\r?\\n|$)`), '').trim();
}

const AUTO = /^\d{8}-\d{6}-/, IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i, VIDEO = /\.(mp4|mov|mkv|webm|3gp|avi|m4v)$/i;
const isImage = (i) => i.kind === 'media' && (!!i.thumb_url || IMAGE.test(i.title ?? i.name ?? ''));
const typeOf = (i) => (i.kind === 'voice' ? 'voice' : isImage(i) ? 'photo' : VIDEO.test(i.title ?? i.name ?? '') ? 'video' : 'document');
const ICON = { link: 'link', note: 'file-text', voice: 'mic', photo: 'image', video: 'play', document: 'file' };
// As the phone's DiaryLabel.pick.
export function labelOf(i) {
  const title = i.title || i.name || '';
  if (i.kind !== 'media' && i.kind !== 'voice') return title;
  const said = i.caption?.split(/\r?\n/).find((l) => l.trim())?.trim();
  if (said) return said;
  if (title.trim() && !AUTO.test(title)) return title;
  const type = { photo: t('Photo'), voice: t('Voice note'), video: t('Video'), document: t('Document') }[typeOf(i)];
  return i.from?.trim() ? t('{type} from {name}', { type, name: i.from }) : type;
}
// Same-named chats are told apart by network.
export const chatKey = (i) => i.chat?.id || i.chat?.title || null;
export function chatsOf(items) {
  const seen = [...new Map([...items].sort((a, b) => a.ts - b.ts).filter((i) => i.chat?.title?.trim()).map((i) => [chatKey(i), i])).values()].sort((a, b) => b.ts - a.ts);
  const net = (id) => (id?.includes('/') ? netLabel(id.split('/')[0]) : 'App');
  return seen.map((i) => ({ key: chatKey(i), label: seen.some((o) => o !== i && o.chat.title === i.chat.title) ? `${i.chat.title} · ${net(i.chat.id)}` : i.chat.title }));
}
// The filter that is no chat: the day's notes alone.
const NOTES = '\u0001notes';
// The search over one row: its label, words, chat name and link address; a note's whole text.
export function rowMatches(i, noteText, query) {
  const title = i.title || i.name || '';
  const file = i.kind === 'media' || i.kind === 'voice';
  return hasWords([labelOf(i), file && AUTO.test(title) ? '' : title, i.caption, i.chat?.title, i.kind === 'link' ? i.url : '', noteText].filter(Boolean).join('\n'), query);
}
const safeUrl = (url) => (/^(https?:\/\/|\/app\/files\/)/i.test(url ?? '') ? url : null);

// day: the one shown first. title: the section's heading. onDay(day): another day was chosen.
export function diarySection({ day: first = isoDay(new Date()), title = true, onDay = () => {} } = {}) {
  let only = null;   // the chat (or NOTES) narrowed to, kept from day to day, as the search is
  let searching = false;
  let day = first, items = null, stale = false, gone = false, failed = null;
  const months = new Map(), asking = new Set();   // month → the days where something happened
  const cal = calendar({ pick: (d) => { go(d); onDay(d); }, wrote: (d) => !!writtenOn(d), happened: (d) => !!months.get(d.slice(0, 7))?.has(d), onMonth: loadMonth });
  const taps = fileTaps(() => el);
  const note = h('div', { class: 'card diarynote', onclick: taps.onclick });
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': t('Filter by chat'), hidden: true });
  const rows = h('div', { class: 'card list2' }, h('p', { class: 'muted' }, t('Loading…')));
  const when = h('h3', { class: 'diaryday' });
  const act = (name, label, run) => h('button', { type: 'button', class: 'icon', 'aria-label': label, title: label, onclick: run }, icon(name));
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search the timeline'), 'aria-label': t('Search the timeline'),
    oninput: () => drawRows(), onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); setSearch(false); } } });
  const head = h('div', { class: 'diaryhead' }, h('h3', {}, t('Timeline')), act('search', t('Search the timeline'), () => setSearch(true)));
  const findbar = h('div', { class: 'diaryhead diaryfind', hidden: true }, searchBox(search), act('x', t('Close'), () => setSearch(false)));
  const el = h('div', { class: 'diary' }, title ? h('h2', {}, t('Diary')) : null, cal.el, when, note, head, findbar, chips, rows);
  function setSearch(on) {
    searching = on;
    head.hidden = on;
    findbar.hidden = !on;
    if (on) return search.focus();
    search.value = '';
    drawRows();
  }

  async function open(hit) {
    try { const id = await openAt(hit); if (!gone) location.assign(`#/chat/${encodeURIComponent(id)}`); } catch (e) { showError(e); }
  }
  const jump = (i) => open({ ...i.msg, marks: [], text: i.msg.text ?? '', title: i.chat.title, ...(i.chat.id.startsWith('app:') ? { chat: i.chat.id } : { conversation: i.chat.id }) });
  // A saved message's row goes to the message, as in Saved.
  async function jumpSaved({ ref, text }, note) {
    if (!ref.conversation) { await saved.load(); if (elsewhere(ref)) return location.assign(noteHref(note)); }
    open(asHit(ref, text));
  }
  function row(i) {
    const kept = i.kind === 'note' && i.note && notes.get(i.note);
    if (kept && isSaved(kept)) {
      return h('button', { type: 'button', class: 'row', onclick: () => jumpSaved(parseBody(kept.body), i.note) }, h('span', { class: 'pin' }, tile(icon('star'))),
        h('span', { class: 'grow' }, h('span', { class: 'title' }, labelOf(i).replace(/^★\s*/, '')), h('span', { class: 'sub' }, hhmm(i.ts))));
    }
    const url = safeUrl(i.url), thumb = /^\/app\//.test(i.thumb_url ?? '') ? i.thumb_url : null;
    const file = /^\/app\/files\/([^/?#]+)/.exec(url ?? '')?.[1];
    const own = i.kind === 'note' && i.note ? { href: noteHref(i.note) }
      : file ? { href: url, target: '_blank', rel: 'noopener', onclick: (e) => openInApp(e, { id: decodeURIComponent(file), name: i.name || i.title || '' }) } : url ? { href: url, target: '_blank', rel: 'noopener noreferrer' } : null;
    const mark = thumb ? h('img', { class: 'thumb', src: thumb, alt: '', loading: 'lazy' }) : tile(icon(ICON[i.kind] ?? ICON[typeOf(i)]));
    const words = h('span', { class: 'grow' }, h('span', { class: 'title' }, labelOf(i)), h('span', { class: 'sub' }, [hhmm(i.ts), i.chat?.title].filter(Boolean).join(' · ')));
    if (i.chat?.id && i.msg) {
      // Only a picture's thumbnail and a link's icon open the thing itself.
      if (own && (thumb || i.kind === 'link')) return h('div', { class: 'item' }, h('a', { class: 'pin', ...own, 'aria-label': t('Open') }, mark), h('button', { type: 'button', class: 'row', onclick: () => jump(i) }, words));
      return h('button', { type: 'button', class: 'row', onclick: () => jump(i) }, h('span', { class: 'pin' }, mark), words);
    }
    return h(own ? 'a' : 'div', { class: 'row', ...own }, h('span', { class: 'pin' }, mark), words);
  }
  function drawNote() {
    const body = writtenOn(day);
    const text = body ? h('div', { class: 'md', html: noteHtml(body) }) : h('p', { class: 'muted' }, t('Nothing written for this day.'));
    note.replaceChildren(text, h('a', { class: 'more', href: noteHref(diaryId(day)) }, body ? t('Edit') : t('Write a note')));
  }
  function drawChips() {
    const chats = chatsOf(items ?? []);
    if (only && only.key !== NOTES && !chats.some((c) => c.key === only.key)) chats.unshift(only);
    if (only?.key === NOTES || (items ?? []).some((i) => i.kind === 'note')) chats.unshift({ key: NOTES, label: t('Notes'), mark: 'file-text' });
    chips.hidden = chats.length < 2 && !only;
    chips.replaceChildren(...chats.map((c) => {
      const on = c.key === only?.key;
      return h('button', { type: 'button', class: on ? 'chip on' : 'chip', 'aria-pressed': String(on), onclick: () => { only = on ? null : c; drawRows(); } }, c.mark ? icon(c.mark) : null, h('span', { class: 'label' }, c.label));
    }));
  }
  function drawRows() {
    drawChips();
    if (!items) return rows.replaceChildren(h('p', { class: 'muted' }, failed ?? t('Loading…')));
    const narrowed = items.filter((i) => !only || (only.key === NOTES ? i.kind === 'note' : chatKey(i) === only.key)).sort((a, b) => b.ts - a.ts);
    const sorted = narrowed.filter((i) => rowMatches(i, i.kind === 'note' ? notes.get(i.note)?.body : '', search.value));
    const none = !items.length ? t('Nothing in this day\'s timeline.') : narrowed.length ? t('Nothing matches.')
      : only.key === NOTES ? t('No notes on this day.') : t('Nothing from this chat on this day.');
    rows.replaceChildren(...(stale ? [h('p', { class: 'muted small' }, t('No connection: this is the saved timeline.'))] : []),
      ...(sorted.length ? sorted.map(row) : [h('p', { class: 'muted' }, none)]));
  }
  async function load() {
    const at = day, path = `diary/${at}?tz=${tz(at)}`;
    if (!items) savedCopy(path).then((r) => { if (!gone && at === day && !items && Array.isArray(r)) { items = r; stale = true; drawRows(); } });
    try {
      const r = await api(path);
      if (gone || at !== day) return;
      items = r;
      stale = false;
    } catch (e) {
      if (gone || at !== day) return;
      failed = e.message;
      stale = !!items;
    }
    drawRows();
  }
  // As the day's: the saved copy first; unanswered, the dots stay as they were.
  async function loadMonth(month) {
    if (asking.has(month)) return;
    asking.add(month);
    const path = `diary/${month}?zone=${encodeURIComponent(zone())}`;
    const dots = (r) => { months.set(month, new Set(r.days)); cal.draw(); };
    if (!months.has(month)) savedCopy(path).then((r) => { if (!gone && !months.has(month) && r?.days) dots(r); });
    try {
      const r = await api(path);
      if (!gone) dots(r);
    } catch { /* said by the header's cloud */ } finally { asking.delete(month); }
  }
  function go(to) {
    day = to;
    items = null;
    failed = null;
    when.textContent = fullDay(day);
    cal.show(day);
    drawNote();
    drawRows();
    load();
  }
  const stopNotes = notes.watch(() => { cal.draw(); drawNote(); if (items) drawRows(); }, () => note.replaceChildren(h('p', { class: 'muted' }, t('Notes are not available here.'))));
  go(day);
  const stop = refreshing(POLL_MS, () => {
    const today = isoDay(new Date());
    if (day === today) load();
    if (cal.month() === today.slice(0, 7)) loadMonth(cal.month());
  });
  const back = () => taps.back() || (searching ? (setSearch(false), true) : false);
  return { el, back, dispose() { gone = true; stop(); stopNotes(); taps.dispose(); } };
}
