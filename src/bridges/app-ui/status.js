// status.js — the node's status (GET /app/status): node, version, head, uptime, health, beings, background work.
import { api } from './api.js';
import { h, header, hhmm, uptime, showError, refreshing } from './dom.js';

function appVersion() {
  try { return window.egptNative?.version?.() ?? null; } catch { return null; }
}

const card = (title, ...kids) => h('div', { class: 'card' }, h('h2', {}, title), ...kids);
const facts = (pairs) => h('dl', { class: 'facts' }, pairs.filter(([, v]) => v != null && v !== '').map(([k, v]) => [h('dt', {}, k), h('dd', {}, String(v))]));

function draw(s) {
  const health = Object.entries(s.health ?? {});
  const beings = s.beings ?? [], background = s.background ?? [];
  return [
    card('Node', facts([['Name', s.node], ['Version', s.version], ['Head', s.head], ['Uptime', Number.isFinite(s.uptime_s) ? uptime(s.uptime_s) : null], ['App', appVersion()],
      ['You', s.you ? `${s.you.name ?? '?'} (${s.you.role})` : null], ['Operator', s.operator?.name]])),
    // a guest's status (v1.0) has no health or background work
    s.health && card('Health', h('div', { class: 'chips' }, health.map(([k, v]) => h('span', { class: `chip ${v === 'ok' ? 'ok' : 'bad'}` }, `${k}: ${v}`)))),
    card(`Beings (${beings.length})`, beings.map((b) => h('div', { class: 'row flat' },
      h('span', { class: 'avatar' }, b.emoji || '•'),
      h('span', { class: 'grow' }, h('span', { class: 'title' }, b.name || b.handle), h('span', { class: 'sub' }, b.handle))))),
    s.background && card('Background work', background.length
      ? background.map((t) => h('div', { class: 'row flat' }, h('span', { class: 'grow' }, h('span', { class: 'title' }, t.title || '(untitled)'), h('span', { class: 'sub' }, t.being)), h('span', { class: 'time' }, `${t.minutes} min`)))
      : h('p', { class: 'muted' }, 'Nothing running.')),
  ].filter(Boolean);
}

export function statusView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, 'Loading…'));
  const stamp = h('p', { class: 'muted pad small' });
  let gone = false;
  async function load() {
    try {
      const s = await api('status');
      if (gone) return;
      body.replaceChildren(...draw(s));
      stamp.textContent = `Updated ${hhmm(Date.now())}`;
    } catch (e) { if (!gone) showError(e); }
  }
  const el = h('section', { class: 'view' },
    header('Status', { back: '#/', actions: [h('button', { type: 'button', class: 'btn', onclick: load }, 'Refresh')] }),
    h('div', { class: 'scroll' }, body, stamp));
  const stop = refreshing(30_000, load);
  return { el, dispose() { gone = true; stop(); } };
}
