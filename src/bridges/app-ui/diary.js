// diary.js — the Diary section of #/today, the phone app's diary screen: one day, its note (diary-YYYY-MM-DD) and the
// timeline the node builds from that day's files, links and notes (GET /app/diary/<day>).
import { api, openInApp } from './api.js';
import { h, hhmm, showError, refreshing } from './dom.js';
import { t, locale } from './i18n.js';
import { icon } from './icons.js';
import { savedCopy } from './offline.js';
import { openAt } from './find.js';
import { notes, diaryId } from './notes-store.js';
import { noteHref, noteHtml, fileTaps } from './notes.js';
import { isoDay } from './linklog.js';
import { netLabel } from './net.js';

const POLL_MS = 60_000;
const dateOf = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d); };
export const shift = (day, step) => { const d = dateOf(day); d.setDate(d.getDate() + step); return isoDay(d); };
const tz = (day) => -dateOf(day).getTimezoneOffset();

const AUTO = /^\d{8}-\d{6}-/, IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i, VIDEO = /\.(mp4|mov|mkv|webm|3gp|avi|m4v)$/i;
const isImage = (i) => i.kind === 'media' && (!!i.thumb_url || IMAGE.test(i.title ?? i.name ?? ''));
const typeOf = (i) => (i.kind === 'voice' ? 'voice' : isImage(i) ? 'photo' : VIDEO.test(i.title ?? i.name ?? '') ? 'video' : 'document');
const ICON = { link: 'external-link', note: 'file', voice: 'mic', photo: 'image', video: 'play', document: 'file' };
// DiaryLabel.pick: the message's own words, a real file name, or the kind of file and its sender.
export function labelOf(i) {
  const title = i.title || i.name || '';
  if (i.kind !== 'media' && i.kind !== 'voice') return title;
  const said = i.caption?.split(/\r?\n/).find((l) => l.trim())?.trim();
  if (said) return said;
  if (title.trim() && !AUTO.test(title)) return title;
  const type = { photo: t('Photo'), voice: t('Voice note'), video: t('Video'), document: t('Document') }[typeOf(i)];
  return i.from?.trim() ? t('{type} from {name}', { type, name: i.from }) : type;
}
// DiaryLogic.chatsOf: a day's chats, the one heard last first; two of the same name are told apart by their network.
export const chatKey = (i) => i.chat?.id || i.chat?.title || null;
export function chatsOf(items) {
  const seen = [...new Map([...items].sort((a, b) => a.ts - b.ts).filter((i) => i.chat?.title?.trim()).map((i) => [chatKey(i), i])).values()].sort((a, b) => b.ts - a.ts);
  const net = (id) => (id?.includes('/') ? netLabel(id.split('/')[0]) : 'App');
  return seen.map((i) => ({ key: chatKey(i), label: seen.some((o) => o !== i && o.chat.title === i.chat.title) ? `${i.chat.title} · ${net(i.chat.id)}` : i.chat.title }));
}
const safeUrl = (url) => (/^(https?:\/\/|\/app\/files\/)/i.test(url ?? '') ? url : null);

export function diarySection() {
  let only = null;   // the chat the timeline is narrowed to ({ key, label }); kept from day to day
  let day = isoDay(new Date()), items = null, stale = false, gone = false, failed = null;
  const title = h('h2', {}, t('Diary'));
  const taps = fileTaps(() => el);
  const note = h('div', { class: 'card diarynote', onclick: taps.onclick });
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': t('Filter by chat'), hidden: true });
  const rows = h('div', { class: 'card list2' }, h('p', { class: 'muted' }, t('Loading…')));
  const nav = (name, label, step) => h('button', { type: 'button', class: 'icon', 'aria-label': label, title: label, onclick: () => go(shift(day, step)) }, icon(name));
  const when = h('span', { class: 'diaryday' });
  const el = h('div', { class: 'diary' }, title,
    h('div', { class: 'diarynav' }, nav('chevron-left', t('Previous day'), -1), when, nav('chevron-right', t('Next day'), 1)), note, h('h3', {}, t('Timeline')), chips, rows);

  async function jump(i) {
    const hit = { ...i.msg, marks: [], text: i.msg.text ?? '', title: i.chat.title, ...(i.chat.id.startsWith('app:') ? { chat: i.chat.id } : { conversation: i.chat.id }) };
    try { const id = await openAt(hit); if (!gone) location.assign(`#/chat/${encodeURIComponent(id)}`); } catch (e) { showError(e); }
  }
  function row(i) {
    const url = safeUrl(i.url), thumb = /^\/app\//.test(i.thumb_url ?? '') ? i.thumb_url : null;
    const file = /^\/app\/files\/([^/?#]+)/.exec(url ?? '')?.[1];
    const own = i.kind === 'note' && i.note ? { href: noteHref(i.note) }
      : file ? { href: url, target: '_blank', rel: 'noopener', onclick: (e) => openInApp(e, { id: decodeURIComponent(file), name: i.name || i.title || '' }) } : url ? { href: url, target: '_blank', rel: 'noopener noreferrer' } : null;
    const mark = thumb ? h('img', { class: 'thumb', src: thumb, alt: '', loading: 'lazy' }) : icon(ICON[i.kind] ?? ICON[typeOf(i)]);
    const words = h('span', { class: 'grow' }, h('span', { class: 'title' }, labelOf(i)), h('span', { class: 'sub' }, [hhmm(i.ts), i.chat?.title].filter(Boolean).join(' · ')));
    // The row goes to the message; its picture or icon opens the thing itself.
    if (i.chat?.id && i.msg) {
      return h('div', { class: 'item' }, own ? h('a', { class: 'pin', ...own, 'aria-label': t('Open') }, mark) : h('span', { class: 'pin' }, mark),
        h('button', { type: 'button', class: 'row', onclick: () => jump(i) }, words));
    }
    return h(own ? 'a' : 'div', { class: 'row', ...own }, h('span', { class: 'pin' }, mark), words);
  }
  function drawNote() {
    const n = notes.get(diaryId(day)), body = n && !n.deleted ? n.body : '';
    const text = body ? h('div', { class: 'md', html: noteHtml(body) }) : h('p', { class: 'muted' }, t('Nothing written for this day.'));
    note.replaceChildren(text, h('a', { class: 'more', href: noteHref(diaryId(day)) }, body ? t('Edit') : t('Write a note')));
  }
  function drawChips() {
    const chats = chatsOf(items ?? []);
    if (only && !chats.some((c) => c.key === only.key)) chats.unshift(only);
    chips.hidden = chats.length < 2 && !only;
    chips.replaceChildren(...chats.map((c) => {
      const on = c.key === only?.key;
      return h('button', { type: 'button', class: on ? 'chip on' : 'chip', 'aria-pressed': String(on), onclick: () => { only = on ? null : c; drawRows(); } }, h('span', { class: 'label' }, c.label));
    }));
  }
  function drawRows() {
    drawChips();
    if (!items) return rows.replaceChildren(h('p', { class: 'muted' }, failed ?? t('Loading…')));
    const sorted = items.filter((i) => !only || chatKey(i) === only.key).sort((a, b) => b.ts - a.ts);
    rows.replaceChildren(...(stale ? [h('p', { class: 'muted small' }, t('No connection: this is the saved timeline.'))] : []),
      ...(sorted.length ? sorted.map(row) : [h('p', { class: 'muted' }, only && items.length ? t('Nothing from this chat on this day.') : t('Nothing in this day\'s timeline.'))]));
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
  function go(to) {
    day = to;
    items = null;
    failed = null;
    when.textContent = dateOf(day).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    drawNote();
    drawRows();
    load();
  }
  const stopNotes = notes.watch(drawNote, () => note.replaceChildren(h('p', { class: 'muted' }, t('Notes are not available here.'))));
  go(day);
  const stop = refreshing(POLL_MS, () => { if (day === isoDay(new Date())) load(); });
  return { el, back: taps.back, dispose() { gone = true; stop(); stopNotes(); taps.dispose(); } };
}
