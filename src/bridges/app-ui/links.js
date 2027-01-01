// links.js — #/links: every link of the daily links notes (linklog.js).
import { h, header, showError, tabbed, chipRow, whenList, timeCards, tile, searchBox } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { notes } from './notes-store.js';
import * as log from './linklog.js';
import { sendTo } from './sendto.js';
import { rowMenu } from './archive.js';

const NOTE_DRAFT = 'egpt-linknote:';
const isWeb = (url) => /^https?:\/\//i.test(url);
const readDraft = (url) => { try { return localStorage.getItem(NOTE_DRAFT + url); } catch { return null; } };
const writeDraft = (url, v) => { try { if (v == null) localStorage.removeItem(NOTE_DRAFT + url); else localStorage.setItem(NOTE_DRAFT + url, v); } catch (e) { showError(e); } };
const linkNotes = () => notes.all().filter((n) => log.isLinksNote(n.id));

export function saveLinks(text, when = new Date()) {
  const found = log.prepare(text).urls;
  if (!found.length) return null;
  const day = log.isoDay(when), time = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
  return notes.apply(log.noteId(day), (body) => log.appendAll(body, day, time, found));
}
export async function setLinkNote(url, text) {
  const at = log.noteTarget(linkNotes(), url);
  if (!at) return;
  for (const id of at.ids) await notes.apply(id, (body) => (body == null ? null : log.setNote(body, at.time, at.url, text)));
}

let query = '', only = null;   // the list as it was left

export function linksView() {
  let gone = false, groups = [], open = null, editing = null, first = true, adding = false;
  const picking = sendTo(), which = rowMenu({ label: t('What to send'), pane: () => el });
  const list = h('div', { class: 'list cardlist' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const search = h('input', { type: 'search', class: 'search', placeholder: t('Search links'), 'aria-label': t('Search links'), oninput: () => { query = search.value; draw(true); } });
  search.value = query;
  const chips = h('div', { class: 'chips searchchips', role: 'group', 'aria-label': t('Filter by chat'), hidden: true });
  const paste = h('input', { type: 'text', class: 'search paste', placeholder: t('Paste a link'), 'aria-label': t('Paste a link'), onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } } });
  const said = h('p', { class: 'muted small pad', role: 'status', hidden: true });
  const say = (text) => { said.textContent = text; said.hidden = !text; };
  const el = h('section', { class: 'view linksv' }, header(t('Links'), { back: '#/' }),
    h('div', { class: 'findbar' }, paste, h('button', { type: 'button', class: 'btn primary', onclick: add }, t('Save'))),
    h('div', { class: 'findbar' }, searchBox(search)), chips, said, h('div', { class: 'scroll', onscroll: () => which.close() }, list), which.el, picking.el);

  async function add() {
    const text = paste.value;
    if (!text.trim() || adding) return;
    const saved = saveLinks(text);
    if (!saved) return say(t('No link found in that.'));
    adding = true;
    say(t('Saving…'));
    try {
      await saved;
      if (paste.value === text) paste.value = '';
      say('');
      draw();
    } catch (e) { say(''); showError(e); } finally { adding = false; }
  }
  const btn = (label, run) => h('button', { type: 'button', class: 'btn', onclick: run }, label);
  const copy = async (url) => { try { await navigator.clipboard.writeText(url); say(t('Copied.')); } catch (e) { showError(e); } };
  const openLink = (url) => h('a', { class: 'pin', href: url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': t('Open'), title: t('Open') }, icon('external-link'));

  function noteBox(g) {
    const area = h('textarea', { class: 'linknote', rows: 3, placeholder: t('Note (saved with the link)'), 'aria-label': t('Note (saved with the link)'), oninput: () => writeDraft(g.url, area.value) });
    area.value = readDraft(g.url) ?? log.noteTarget(linkNotes(), g.url)?.current ?? '';
    const done = () => { writeDraft(g.url, null); editing = null; draw(true); };
    const keep = async () => { try { await setLinkNote(g.url, area.value); if (!gone) done(); } catch (e) { showError(e); } };
    return h('div', { class: 'linkedit' }, area, h('div', { class: 'row-btns' }, h('button', { type: 'button', class: 'btn primary', onclick: keep }, t('Save')), btn(t('Cancel'), done)));
  }
  // A link with notes asks which one goes with it, or none.
  function send(g, from) {
    const go = (note) => () => picking.open(log.shared(g.url, note));
    if (!g.notes.length) return go(null)();
    which.open(null, [...new Set(g.notes)].map((n) => [t('Note: {text}', { text: n.length > 80 ? `${n.slice(0, 79)}…` : n }), go(n)]).concat([[t('Only the link'), go(null)]]), from);
  }
  function details(g) {
    return h('div', { class: 'linkmore' },
      h('p', { class: 'url' }, g.url),
      g.notes.map((n) => h('p', { class: 'linktext' }, t('Note: {text}', { text: n }))),
      log.shareLines(g).map((l) => h('p', { class: 'muted small' }, t('Shared: {what}', { what: l }))),
      log.sentLines(g).map((l) => h('p', { class: 'muted small' }, t('Sent to: {what}', { what: l }))),
      log.gotLines(g).map((l) => h('p', { class: 'muted small' }, t('Got from: {what}', { what: l }))),
      editing === g.url ? noteBox(g) : h('div', { class: 'row-btns' },
        isWeb(g.url) ? h('a', { class: 'btn', href: g.url, target: '_blank', rel: 'noopener noreferrer' }, t('Open')) : null,
        btn(t('Copy'), () => copy(g.url)),
        btn(t('Send to…'), (e) => send(g, e.currentTarget)),
        btn(g.notes.length ? t('Edit note') : t('Add note'), () => { editing = g.url; draw(true); })));
  }
  function row(g) {
    const unfolded = open === g.url;
    const toggle = () => { open = unfolded ? null : g.url; editing = null; draw(true); };
    return h('div', { class: unfolded ? 'linkrow on' : 'linkrow' },
      h('div', { class: 'item' }, h('button', { type: 'button', class: 'row', 'aria-expanded': String(unfolded), onclick: toggle },
        tile(log.isYouTube(g.url) ? icon('play') : log.initial(g.url)),
        h('span', { class: 'grow' }, h('span', { class: 'name' }, h('span', { class: 'title' }, log.label(g)), h('span', { class: 'time' }, whenList(g.ts, true))),
          !unfolded && g.notes.length ? h('span', { class: 'sub' }, g.notes[0]) : null,
          unfolded ? null : h('span', { class: 'sub' }, log.foldedLine(g)))),
      isWeb(g.url) ? openLink(g.url) : null),
      unfolded ? details(g) : null);
  }
  // force: the user's own act; a live change never redraws under a note being typed
  function draw(force = false) {
    if (!notes.loaded() || (editing && !force)) return;
    groups = log.groupLinks(log.allEntries(linkNotes()));
    if (first) {
      const left = groups.find((g) => readDraft(g.url) != null);
      if (left) open = editing = left.url;
      first = false;
    }
    chipRow(chips, log.chatsOf(groups), only, (c) => { only = c; draw(true); });
    const shown = groups.filter((g) => (!only || log.linkChats(g).some((c) => c.key === only.key)) && log.matches(g, search.value));
    if (editing && !shown.some((g) => g.url === editing)) editing = null;
    list.replaceChildren(...(shown.length ? timeCards(shown, (g) => g.ts, row)
      : [h('p', { class: 'muted pad' }, groups.length ? t('No link matches.') : t('No links yet. Paste one above, or share it to eGPT from the phone.'))]));
  }
  const stop = notes.watch(() => draw(), () => list.replaceChildren(h('p', { class: 'muted pad' }, t('Notes are not available here.'))));
  return tabbed({
    el,
    back: () => { if (!which.el.hidden) { which.close(); return true; } if (picking.back()) return true; if (editing) { editing = null; draw(true); return true; } return false; },
    dispose() { gone = true; stop(); which.close(); picking.dispose(); },
  });
}
