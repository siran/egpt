// notes-store.js — the node's notes (GET/PUT/DELETE /app/notes) as this page holds them, and the phone app's rules for
// them (egpt-android NotesStore, PinsLogic, DiaryLogic, NoteImageUrl).
import { api } from './api.js';
import { savedCopy } from './offline.js';
import { liveList } from './work.js';
import { t } from './i18n.js';

// ---- PinsLogic: one note lists the pinned ids ----
export const PINS_ID = 'app-pins';
export const isPinsNote = (id) => id === PINS_ID || id.startsWith(`${PINS_ID}-`);
export const parsePins = (body) => [...new Set(String(body ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim()).filter(Boolean))];
export const renderPins = (ids) => `# Pinned notes\n\n${ids.map((id) => `- ${id}\n`).join('')}`;
export const togglePin = (ids, id) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

export const titleOf = (body) => String(body).split(/\r\n|\n|\r/).find((l) => l.trim())?.trim().replace(/^[# ]+/, '') ?? t('(empty)');
export const isConflict = (id) => id.includes('-conflict-');
export const diaryId = (day) => `diary-${day}`;
export const diaryDay = (id) => /^diary-(\d{4}-\d{2}-\d{2})$/.exec(id)?.[1] ?? null;

// A note's own file (or the node's), as a path of this node; else null.
export function noteFile(url) {
  const own = /^(?:\.\/)?([A-Za-z0-9_-]{8,64})\.files\/([^/\\?#]+)$/.exec(url);
  const path = own ? `/app/notes/${own[1]}/files/${own[2]}` : /^\/app\/(?:files\/[^/\\?#]+|notes\/[A-Za-z0-9_-]+\/files\/[^/\\?#]+)$/.test(url) ? url : null;
  return path && !path.split('/').some((s) => /^(?:\.|%2e){1,2}$/i.test(s)) ? path : null;
}

// A new note's id, a UUID as the phone's.
export function newNoteId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const notes = (() => {
  const known = new Map();   // id → note
  let since = 0, loaded = false, synced = false;
  const take = (n) => { if (!(known.get(n.id)?.rev > n.rev)) known.set(n.id, n); };
  function put(r, full) {
    if (full) known.clear();
    for (const n of r.notes) take(n);
    if (Number.isFinite(r.now)) since = r.now;
    loaded = synced = true;
  }
  const load = async () => { const full = !since; put(await api(`notes?since=${since}`), full); };
  const write = async (id, method, body) => {
    const r = await api(`notes/${id}`, { method, body });
    take(r.note);
    return r;
  };
  const save = (id, body, rev) => write(id, 'PUT', { body, base_rev: rev });
  const remove = (id, rev) => write(id, 'DELETE', { base_rev: rev });

  // change(body | null) → the new body: applied to the node's newest, again after a conflict; the copy a lost race left is then deleted.
  const chains = new Map();
  function apply(id, change) {
    const run = async () => {
      const copies = [];
      for (let i = 0; i < 3; i++) {
        await load();
        const cur = known.get(id), had = cur && !cur.deleted ? cur.body : null;
        const body = change(had);
        if (body == null || body === had) break;
        const r = await save(id, body, cur?.rev ?? 0);
        if (!r.conflict) break;
        copies.push(r.note);
        if (i === 2) throw new Error(t('The note keeps changing elsewhere. Your change was kept as a copy in Notes.'));
      }
      for (const c of copies) await remove(c.id, c.rev);
    };
    const p = (chains.get(id) ?? Promise.resolve()).then(run, run);
    chains.set(id, p);
    return p;
  }

  return {
    load, save, remove, apply, take,
    get: (id) => known.get(id) ?? null,
    all: () => [...known.values()].filter((n) => !n.deleted),
    // The Notes list: pinned first in their order, then newest; the pins note itself left out.
    list() {
      const shown = this.all().filter((n) => !isPinsNote(n.id)).sort((a, b) => b.updated - a.updated);
      const pins = this.pins(), pinned = pins.map((id) => shown.find((n) => n.id === id)).filter(Boolean);
      return [...pinned, ...shown.filter((n) => !pins.includes(n.id))];
    },
    pins: () => (known.get(PINS_ID)?.deleted ? [] : parsePins(known.get(PINS_ID)?.body)),
    pin: (id) => apply(PINS_ID, (body) => renderPins(togglePin(parsePins(body), id))),
    loaded: () => loaded,
    synced: () => synced,   // by the node, not only its saved copy
    // The saved copy first, then the node, live. changed() after each; refused() when this device has no notes. Returns stop.
    watch(changed, refused) {
      let gone = false, full = true;
      since = 0;
      synced = false;
      savedCopy('notes?since=0').then((r) => {
        if (gone || since || !r?.notes) return;
        for (const n of r.notes) take(n);
        loaded = true;
        changed();
      });
      const got = (r, all) => { if (gone) return; put(r, all); changed(); };
      const stop = liveList(() => { full = !since; return `notes?since=${since}`; },
        (ev) => { if (ev.notes_changed) { const all = !since; api(`notes?since=${since}`).then((r) => got(r, all), () => {}); } },
        (r) => got(r, full), '?notes=1', refused);
      return () => { gone = true; stop(); };
    },
  };
})();
