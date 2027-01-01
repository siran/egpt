// config-files.js — the advanced page (#/config/advanced): config.yaml and conversations.yaml as text
// (GET/PUT /app/config/file, an operator device's). Passwords and tokens arrive as <hidden …> marks; the node checks a
// text before saving it and keeps the one it replaces. What is typed and not saved outlives the page, until a reload.
import { api } from './api.js';
import { h, header, showError, clearError, inSettings } from './dom.js';
import { t, locale } from './i18n.js';
import { restartBanner } from './restart.js';

const NAMES = ['config', 'conversations'];
const LINE_PX = 20;   // app.css .cfgf-code
const drafts = new Map();   // name -> { base, hash, text }: unsaved, kept across a visit elsewhere
const when = (at) => new Date(at).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'medium' });

export function configFilesView() {
  const files = new Map(NAMES.map((name) => [name, { name, data: null, base: '', hash: null, text: '', note: null, conflict: null, mine: null, ask: null, versions: false, viewing: null, busy: false }]));
  let gone = false, current = files.get(NAMES[0]), leaving = false;
  const dirty = (f) => f.text !== f.base;
  const anyDirty = () => [...files.values()].some(dirty);

  const button = (label, k, click, cls = 'btn') => h('button', { type: 'button', class: cls, 'data-k': k, onclick: click }, label);
  const tabs = h('div', { class: 'cfgf-tabs', role: 'tablist' });
  const help = h('p', { class: 'cfg-help' });
  const top = h('div', {});   // the node's return, a broken file
  const gutter = h('pre', { class: 'cfgf-nums', 'aria-hidden': 'true' });
  const area = h('textarea', { class: 'cfgf-text', wrap: 'off', spellcheck: 'false', autocapitalize: 'none', autocomplete: 'off', autocorrect: 'off' });
  const code = h('div', { class: 'cfgf-code' }, gutter, area);
  const note = h('p', { class: 'cfg-note', role: 'status' });
  const box = h('div', {});   // questions: a conflict, a restore, leaving
  const saveBtn = button(t('Save'), 'save', () => save(), 'btn primary');
  const versionsBtn = button(t('Previous versions'), 'versions', () => { current.versions = !current.versions; current.viewing = null; current.ask = null; draw(); });
  const reloadBtn = button(t('Reload from the node'), 'reload', () => { if (!dirty(current)) return load(current, true); current.ask = { kind: 'reload' }; draw(); });
  const versions = h('div', { class: 'cfgf-versions' });
  const banner = restartBanner({ done: () => { for (const f of files.values()) if (f.data) load(f, false); } });

  // ── drawing ──
  let lines = 0;
  function numbers() {
    const n = area.value.split('\n').length;
    if (n !== lines) gutter.textContent = Array.from({ length: (lines = n) }, (_, i) => i + 1).join('\n');
    gutter.scrollTop = area.scrollTop;
  }
  function marks() {
    tabs.replaceChildren(...[...files.values()].map((f) => h('button', { type: 'button', role: 'tab', class: f === current ? 'btn primary' : 'btn', 'aria-selected': String(f === current), 'data-k': f.name, onclick: () => { current = f; leaving = false; draw(); if (!f.data) load(f, false); } },
      `${f.name}.yaml${dirty(f) ? ' •' : ''}`, dirty(f) ? h('span', { class: 'sr-only' }, ` (${t('unsaved changes')})`) : null)));
    saveBtn.disabled = current.busy || !dirty(current) ? true : false;
  }
  const question = (text, ...buttons) => h('div', { class: 'cfg-confirm', role: 'alertdialog' }, h('p', {}, text), h('div', { class: 'row-btns' }, buttons));
  const readOnly = (label, text) => { const a = h('textarea', { class: 'cfgf-copy', readonly: true, wrap: 'off', spellcheck: 'false', 'aria-label': label }); a.value = text; return a; };

  function drawQuestions(f) {
    const parts = [];
    if (leaving) {
      parts.push(question(t('Leave without saving? The changes are lost.'), button(t('Leave'), 'leave', leave), button(t('Stay'), 'stay', () => { leaving = false; draw(); })));
    } else if (f.conflict) {
      parts.push(question(t('Not saved: the file changed on the node since you opened it. Your text is still here.'),
        button(t('Load the current file'), 'current', () => {
          f.mine = f.text;
          const now = f.conflict;
          f.conflict = null;
          f.hash = now.hash;
          f.base = f.text = now.text ?? '';
          f.data = { ...f.data, text: now.text, broken: now.broken };
          f.note = null;
          keep(f);
          draw();
        }), button(t('Keep editing'), 'keep', () => { f.conflict = null; draw(); })));
    } else if (f.ask?.kind === 'reload') {
      parts.push(question(t('Drop your unsaved changes and load the file again?'), button(t('Yes, do it'), 'yes', () => { f.ask = null; load(f, true); }), button(t('Cancel'), 'no', () => { f.ask = null; draw(); })));
    } else if (f.ask?.kind === 'restore') {
      const { v } = f.ask;
      parts.push(question(`${t('Restore the version of {when}? The present file is kept as a version, and older passwords and tokens come back with it.', { when: when(v.at) })}${dirty(f) ? ` ${t('Your unsaved changes are lost.')}` : ''}`,
        button(t('Restore'), 'yes', () => restore(f, v)), button(t('Cancel'), 'no', () => { f.ask = null; draw(); })));
    }
    if (f.mine != null) {
      parts.push(h('div', { class: 'cfgf-mine' }, h('p', {}, t('Your version, to copy what you need from it:')), readOnly(t('Your version'), f.mine), button(t('Close'), 'closemine', () => { f.mine = null; draw(); })));
    }
    box.replaceChildren(...parts);
  }

  function drawVersions(f) {
    versions.hidden = !f.versions;
    if (!f.versions) return versions.replaceChildren();
    const list = f.data?.backups ?? [];
    versions.replaceChildren(h('h2', {}, t('Previous versions')),
      list.length ? h('ul', {}, list.map((v) => h('li', {}, h('span', { class: 'grow' }, when(v.at)),
        button(t('View'), `view:${v.id}`, () => view(f, v)), button(t('Restore'), `restore:${v.id}`, () => { f.ask = { kind: 'restore', v }; leaving = false; draw(); })))) : h('p', { class: 'muted' }, t('No previous version yet.')),
      f.viewing ? h('div', {}, h('p', {}, t('Version of {when}', { when: when(f.viewing.at) })),
        f.viewing.text == null ? h('p', { class: 'cfg-note bad' }, f.viewing.broken?.error ?? '') : readOnly(t('Version of {when}', { when: when(f.viewing.at) }), f.viewing.text),
        button(t('Close'), 'closeview', () => { f.viewing = null; draw(); })) : '');
  }

  function draw() {
    const f = current, d = f.data;
    marks();
    help.textContent = [f.name === 'config' ? t('Some changes apply at once, others need a restart.') : t('The node rewrites this file while it runs: comments you add are not kept. Changes apply at once. The beings of rooms and agents are in rooms.yaml and agents.yaml, not here.'),
      t('Passwords and tokens show as <hidden …>: leave a mark to keep the value, or type over it to replace it.')].join(' ');
    top.replaceChildren(...[
      d?.returned ? h('p', { class: 'cfg-warn' }, t('The node did not start with the file saved here ({when}), so the earlier version is back. The saved one is kept on the node as {kept}.', { when: when(d.returned.at), kept: d.returned.kept })) : null,
      d?.broken ? h('p', { class: 'cfg-warn' }, t('The file on the node does not parse (line {n}): {error}. Restore a previous version.', { n: d.broken.line ?? '?', error: d.broken.error })) : null,
    ].filter(Boolean));
    code.hidden = !!d?.broken;
    if (area.value !== f.text) { area.value = f.text; lines = 0; }
    area.disabled = !d;
    area.setAttribute('aria-label', `${f.name}.yaml`);
    numbers();
    note.textContent = !d ? f.note?.[0] ?? t('Loading…') : f.note?.[0] ?? '';
    note.className = `cfg-note ${f.note?.[1] ?? ''}`;
    drawQuestions(f);
    drawVersions(f);
  }

  // ── the node ──
  const path = (name, version) => `config/file?name=${name}${version ? `&version=${encodeURIComponent(version)}` : ''}`;
  function keep(f) { if (dirty(f)) drafts.set(f.name, { base: f.base, hash: f.hash, text: f.text }); else drafts.delete(f.name); }
  // The node's answer as the file now; with `replace` the typed text goes.
  function take(f, r, replace) {
    f.data = r;
    if (replace || !dirty(f)) { f.base = f.text = r.text ?? ''; f.hash = r.hash; f.conflict = null; }
    keep(f);
    if (r.name === 'config') banner.set({ pending: r.pending ?? [], auto_restart: r.auto_restart });
    if (r.broken) f.versions = true;
  }
  async function load(f, replace) {
    try {
      const r = await api(path(f.name));
      if (gone) return;
      clearError();
      if (replace) f.note = null;
      take(f, r, replace);
    } catch (e) {
      if (gone) return;
      f.note = [t('The file could not be read.'), 'bad'];
      showError(e);
    }
    draw();
  }

  function selectLine(n) {
    const all = area.value.split('\n');
    const at = Math.max(1, Math.min(n, all.length));
    const from = all.slice(0, at - 1).reduce((sum, l) => sum + l.length + 1, 0);
    area.focus?.();
    area.setSelectionRange?.(from, from + all[at - 1].length);
    area.scrollTop = Math.max(0, (at - 4) * LINE_PX);
    area.scrollLeft = 0;
    numbers();
  }

  // A save or a restore: the same answers, the same refusals.
  async function send(f, call, said) {
    f.busy = true; f.ask = null; f.conflict = null; leaving = false;
    f.note = [t('Saving…'), 'muted'];
    draw();
    let line = null;
    try {
      const r = await call();
      if (gone) return;
      take(f, r, true);
      f.viewing = null;
      f.note = [r.unchanged ? t('Nothing changed.') : `${said} ${r.pending?.length ? t('It needs a restart.') : t('It applies now.')}`, 'ok'];
      if (!r.unchanged && r.auto_restart && r.pending?.length) banner.wait();
    } catch (e) {
      if (gone) return;
      const more = e.more ?? {};
      if (e.status === 409 && more.hash) { f.conflict = more; f.note = null; }
      else {
        line = more.line ?? null;
        const why = e.said ?? e.message;
        f.note = [line ? t('Not saved, line {n}: {error}', { n: line, error: why }) : t('Not saved: {error}', { error: why }), 'bad'];
      }
    } finally { f.busy = false; }
    draw();
    if (line && f === current) selectLine(line);
  }
  function save() {
    const f = current;
    if (f.busy || !f.data || !dirty(f)) return;
    const body = { name: f.name, text: f.text, hash: f.hash };
    return send(f, () => api('config/file', { method: 'PUT', body }), t('Saved.'));
  }
  const restore = (f, v) => send(f, () => api('config/file/restore', { method: 'POST', body: { name: f.name, id: v.id, hash: f.conflict?.hash ?? f.hash } }), t('Restored.'));
  async function view(f, v) {
    try {
      const r = await api(path(f.name, v.id));
      if (gone) return;
      f.viewing = { ...r, at: v.at };
    } catch (e) { if (gone) return; showError(e); }
    draw();
  }

  // ── leaving ──
  function leave() {
    drafts.clear();
    for (const f of files.values()) f.text = f.base;
    location.hash = '#/config';
  }
  function back() {
    if (leaving) { leaving = false; draw(); return true; }
    if (current.versions && !current.data?.broken) { current.versions = false; draw(); return true; }
    if (anyDirty()) { leaving = true; draw(); return true; }
    if (inSettings()) { location.hash = '#/config'; return true; }
    return false;
  }

  area.addEventListener('input', () => { current.text = area.value; if (current.note) { current.note = null; note.textContent = ''; } keep(current); marks(); numbers(); });
  area.addEventListener('scroll', () => { gutter.scrollTop = area.scrollTop; });
  // Tab is left to the browser: it moves on, it does not type.
  const onKey = (e) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 's') { e.preventDefault(); save(); } };
  const onUnload = (e) => { if (anyDirty()) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', onUnload);

  for (const f of files.values()) {
    const d = drafts.get(f.name);
    if (d) Object.assign(f, d, { note: [t('Your unsaved changes are back.'), 'muted'] });
  }
  const el = h('section', { class: 'view' },
    header(t('Advanced: edit the files'), { back: '#/config', onBack: (e) => { e.preventDefault(); if (anyDirty()) { leaving = true; draw(); } else location.hash = '#/config'; } }),
    banner.el,
    h('div', { class: 'scroll' }, h('div', { class: 'cfg cfgf' }, tabs, help, top, box,
      code, note, h('div', { class: 'row-btns cfgf-bar' }, saveBtn, versionsBtn, reloadBtn), versions)));
  draw();
  load(current, false);
  return {
    el,
    back,
    dispose() { gone = true; banner.dispose(); window.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onUnload); },
  };
}
