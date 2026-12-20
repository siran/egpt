// status.js — the node's status (GET /app/status): node, version, head, uptime, health, beings, background work.
import { api } from './api.js';
import { h, header, hhmm, uptime, showError, refreshing } from './dom.js';
import { t, lang, setLang } from './i18n.js';

function appVersion() {
  try { return window.egptNative?.version?.() ?? null; } catch { return null; }
}

const card = (title, ...kids) => h('div', { class: 'card' }, h('h2', {}, title), ...kids);
const facts = (pairs) => h('dl', { class: 'facts' }, pairs.filter(([, v]) => v != null && v !== '').map(([k, v]) => [h('dt', {}, k), h('dd', {}, String(v))]),
  h('dt', {}, t('Language')), h('dd', { class: 'langs' }, [['es', 'Español'], ['en', 'English']].map(([l, name]) => h('button', { type: 'button', class: lang() === l ? 'btn primary' : 'btn', 'aria-pressed': String(lang() === l), onclick: () => setLang(l) }, name))));

function draw(s) {
  const health = Object.entries(s.health ?? {});
  const beings = s.beings ?? [], background = s.background ?? [];
  return [
    card(t('Node'), facts([[t('Name'), s.node], [t('Version'), s.version], [t('Head'), s.head], [t('Uptime'), Number.isFinite(s.uptime_s) ? uptime(s.uptime_s) : null], [t('App'), appVersion()],
      [t('You'), s.you ? `${s.you.name ?? '?'} (${s.you.role})` : null], [t('Operator'), s.operator?.name]])),
    // a guest's status (v1.0) has no health or background work
    s.health && card(t('Health'), h('div', { class: 'chips' }, health.map(([k, v]) => h('span', { class: `chip ${v === 'ok' ? 'ok' : 'bad'}` }, `${k}: ${v}`)))),
    card(t('Beings ({n})', { n: beings.length }), beings.map((b) => h('div', { class: 'row flat' },
      h('span', { class: 'avatar' }, b.emoji || '•'),
      h('span', { class: 'grow' }, h('span', { class: 'title' }, b.name || b.handle), h('span', { class: 'sub' }, b.handle))))),
    s.background && card(t('Background work'), background.length
      ? background.map((x) => h('div', { class: 'row flat' }, h('span', { class: 'grow' }, h('span', { class: 'title' }, x.title || t('(untitled)')), h('span', { class: 'sub' }, x.being)), h('span', { class: 'time' }, t('{n} min', { n: x.minutes }))))
      : h('p', { class: 'muted' }, t('Nothing running.'))),
  ].filter(Boolean);
}

export function statusView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const stamp = h('p', { class: 'muted pad small' });
  let gone = false;
  async function load() {
    try {
      const s = await api('status');
      if (gone) return;
      body.replaceChildren(...draw(s));
      stamp.textContent = t('Updated {time}', { time: hhmm(Date.now()) });
    } catch (e) { if (!gone) showError(e); }
  }
  const el = h('section', { class: 'view' },
    header(t('Status'), { back: '#/', actions: [h('button', { type: 'button', class: 'btn', onclick: load }, t('Refresh'))] }),
    h('div', { class: 'scroll' }, body, stamp));
  const stop = refreshing(30_000, load);
  return { el, dispose() { gone = true; stop(); } };
}
