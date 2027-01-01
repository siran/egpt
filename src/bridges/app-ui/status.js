// status.js — the node's status (GET /app/status): node, version, head, uptime, health, beings, background work.
import { api } from './api.js';
import { h, header, hhmm, uptime, size, whenShort, showError, clearError, refreshing, inAndroid } from './dom.js';
import { t, lang, setLang, num } from './i18n.js';
import { theme, setTheme, MODES, LOOKS } from './theme.js';
import { photoQuality, setPhotoQuality } from './photo.js';
import { withKeys, sendKey, setSendKey } from './composer.js';
import { voiceButtonsCard } from './voicebuttons.js';

function appVersion() {
  try { return window.egptNative?.version?.() ?? null; } catch { return null; }
}

const card = (title, ...kids) => h('div', { class: 'card' }, h('h2', {}, title), ...kids);
// In the Android app its own Settings decide language and theme (egptNative.lang / .theme win), so those rows only show in a plain browser.
const native = (k) => { try { return typeof window.egptNative?.[k] === 'function'; } catch { return false; } };
const langRow = () => [h('dt', {}, t('Language')), h('dd', { class: 'langs' }, [['es', 'Español'], ['en', 'English']].map(([l, name]) => h('button', { type: 'button', class: lang() === l ? 'btn primary' : 'btn', 'aria-pressed': String(lang() === l), onclick: () => setLang(l) }, name)))];
// One of names ({ value: its name }), as buttons.
function choiceRow(title, names, get, set, data) {
  const box = h('dd', { class: 'wide photoq' });
  const draw = () => box.replaceChildren(...Object.entries(names).map(([v, name]) => h('button', { type: 'button', class: get() === v ? 'btn primary' : 'btn', [data]: v, 'aria-pressed': String(get() === v), onclick: () => { set(v); draw(); } }, name)));
  draw();
  return [h('dt', { class: 'wide' }, title), box];
}
const photoRow = () => choiceRow(t('Photo quality'), { standard: t('Standard'), hd: 'HD', original: t('Original') }, photoQuality, setPhotoQuality, 'data-quality');
const sendRow = () => choiceRow(t('Send with'), { enter: 'Enter', ctrl: 'Ctrl+Enter' }, sendKey, setSendKey, 'data-send');
const themeRow = () => [h('dt', { class: 'wide' }, t('Theme')), h('dd', { class: 'wide' }, themeBox())];
const facts = (pairs) => h('dl', { class: 'facts' }, pairs.filter(([, v]) => v != null && v !== '').map(([k, v]) => [h('dt', {}, k), h('dd', {}, String(v))]),
  native('lang') ? null : langRow(), native('theme') ? null : themeRow(), native('photoQuality') ? null : photoRow(), withKeys() ? sendRow() : null);

// Theme row: mode, accent, second accent; redraws after each choice.
const SWATCHES = () => [['#2b67e8', t('Blue')], ['#4f46e5', t('Indigo')], ['#0b7a7d', t('Teal')], ['#23803f', t('Green')], ['#b36b00', t('Amber')], ['#d9611a', t('Orange')], ['#d6336c', t('Rose')], ['#7c3aed', t('Violet')]];
function themeBox() {
  const box = h('div', { class: 'themebox' });
  const draw = () => {
    const cur = theme();
    const modeName = { system: t('System'), light: t('Milk'), 'french-toast': t('French toast'), arabic: t('Arabic'), vienna: t('Vienna'), italian: t('Italian'), dark: t('Night') };
    const look = (m) => h('span', LOOKS[m] ? { class: 'look', style: `--look-bg:${LOOKS[m].panel};--look-a:${LOOKS[m].accent}`, 'aria-hidden': 'true' } : { class: 'look auto', 'aria-hidden': 'true' });
    const automatic = (key) => h('button', { type: 'button', class: 'swatch auto', 'data-color': 'auto', 'aria-pressed': String(cur[key] === ''), onclick: pick({ [key]: '' }) }, t('Automatic'));
    const pick = (patch) => () => { setTheme(patch); draw(); };
    const swatch = (key, color, name) => h('button', { type: 'button', class: 'swatch', style: `--sw:${color}`, 'aria-label': name, title: name, 'data-color': color, 'aria-pressed': String(cur[key] === color), onclick: pick({ [key]: color }) });
    box.replaceChildren(
      h('div', { class: 'modes' }, MODES.map((m) => h('button', { type: 'button', class: cur.mode === m ? 'btn primary' : 'btn', 'data-mode': m, 'aria-pressed': String(cur.mode === m), onclick: pick({ mode: m }) }, look(m), modeName[m]))),
      h('span', { class: 'lab' }, t('Accent color')),
      h('div', { class: 'swatches' }, SWATCHES().map(([c, name]) => swatch('accent', c, name)), automatic('accent')),
      h('span', { class: 'lab' }, t('Second color')),
      h('div', { class: 'swatches' }, SWATCHES().map(([c, name]) => swatch('accent2', c, name)), automatic('accent2')));
  };
  draw();
  return box;
}

const POLL_MS = 3000, GIVE_UP_MS = 5 * 60_000;
const rows = (pairs) => h('dl', { class: 'facts' }, pairs.filter(([, v]) => v != null).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
const used = (u) => (Number.isFinite(u?.total_bytes) && Number.isFinite(u?.free_bytes) && u.total_bytes > 0 ? Math.min(u.total_bytes, Math.max(0, u.total_bytes - u.free_bytes)) : null);
// "used of total" and a thin bar of it
const meter = (u) => {
  const n = used(u);
  if (n == null) return null;
  const pct = Math.round((n / u.total_bytes) * 1000) / 10;
  return [t('{used} of {total}', { used: size(n), total: size(u.total_bytes) }),
    h('div', { class: 'meter', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, h('div', { class: 'meter-fill', style: `width:${pct}%` }))];
};

// The operator's Server card: what the node reports (every field optional), and Restart (asks first, then waits).
// ui: { phase: 'idle' | 'asking' | 'restarting' | 'stalled', set(phase), go(), again() }
function serverCard(sv, ui) {
  const p = sv.process, up = sv.last_upgrade, when = Date.parse(up?.at);
  const waiting = sv.update?.waiting ? (sv.update.behind == null ? t('Update waiting') : sv.update.behind === 1 ? t('Update waiting: 1 commit') : t('Update waiting: {n} commits', { n: sv.update.behind })) : null;
  return h('div', { class: 'card server' }, h('h2', {}, t('Resources')),
    rows([
      [t('Disk'), meter(sv.disk)],
      [t('Memory'), meter(sv.memory)],
      [t('Node memory'), Number.isFinite(p?.rss_bytes) && Number.isFinite(p?.heap_used_bytes) ? t('{rss} (heap {heap})', { rss: size(p.rss_bytes), heap: size(p.heap_used_bytes) }) : null],
      [t('Load'), Array.isArray(sv.load) && sv.load.length ? sv.load.map((x) => num(x, { minimumFractionDigits: 2, maximumFractionDigits: 2 })).join(' · ') : null],
      [t('Last upgrade'), up ? `${Number.isFinite(when) ? whenShort(when) : up.at} · ${up.from} → ${up.to}` : null],
    ]),
    waiting && h('p', { class: 'small' }, waiting),
    h('div', { class: 'server-actions' },
      ui.phase === 'restarting' ? h('p', { class: 'muted' }, t('Restarting… waiting for the node to come back.'))
        : ui.phase === 'stalled' ? [h('p', {}, t('The node has not answered yet. Look at eGPT Logs.')), h('button', { type: 'button', class: 'btn', onclick: ui.again }, t('Check again'))]
        : ui.phase === 'asking' ? [h('p', {}, t('Restart the node? It waits for running replies, then comes back in about a minute.')),
          h('div', { class: 'row-btns' }, h('button', { type: 'button', class: 'btn primary', onclick: ui.go }, t('Restart')), h('button', { type: 'button', class: 'btn', onclick: () => ui.set('idle') }, t('Cancel')))]
          : h('button', { type: 'button', class: 'btn', onclick: () => ui.set('asking') }, t('Restart'))));
}

function draw(s, ui) {
  const health = Object.entries(s.health ?? {});
  const beings = s.beings ?? [], background = s.background ?? [];
  return [
    card(t('Node'), facts([[t('Name'), s.node], [t('Version'), s.version], [t('Head'), s.head], [t('Uptime'), Number.isFinite(s.uptime_s) ? uptime(s.uptime_s) : null], [t('App'), appVersion()],
      [t('You'), s.you ? `${s.you.name ?? '?'} (${s.you.role})` : null], [t('Operator'), s.operator?.name]])),
    beings.length > 0 && voiceButtonsCard(beings),
    // a guest's status (v1.0) has no health or background work
    s.health && card(t('Health'), h('div', { class: 'chips' }, health.map(([k, v]) => h('span', { class: `chip ${v === 'ok' ? 'ok' : 'bad'}` }, `${k}: ${v}`)))),
    s.server && s.you?.role !== 'guest' && serverCard(s.server, ui),
    // the Android app has its own way there, in Settings
    s.you?.role === 'operator' && !inAndroid() && h('div', { class: 'card' }, h('a', { class: 'btn', href: '#/devices' }, t('Devices'))),
    // no page of the Android app's own for these, so shown there too
    s.you?.role === 'operator' && h('div', { class: 'card' }, h('a', { class: 'btn', href: '#/config' }, t('Node settings'))),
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
  let gone = false, last = null, poll = null, before = null, sawDown = false, since = 0, once = false;
  const ui = {
    phase: 'idle',
    set(phase) { ui.phase = phase; if (last) body.replaceChildren(...draw(last, ui)); },
    // The node answers 202 and leaves after its turns end; from then a lost connection is expected, not an error.
    async go() {
      try { await api('node/restart', { method: 'POST', body: { confirm: true } }); } catch (e) { ui.set('idle'); if (!gone) showError(e); return; }
      before = last?.uptime_s ?? null; sawDown = false; since = Date.now(); once = false;
      ui.set('restarting');
      poll = setTimeout(load, POLL_MS);
    },
    // One more look after the wait ended: if the node is still silent, back to "not answered".
    again() { once = true; ui.set('restarting'); load(); },
  };
  const waiting = () => ui.phase === 'restarting' || ui.phase === 'stalled';
  // Not back yet: poll again, until GIVE_UP_MS from the restart (or the one look of again()).
  function wait() {
    if (ui.phase === 'stalled') return;
    if (once || Date.now() - since >= GIVE_UP_MS) { once = false; ui.set('stalled'); } else poll = setTimeout(load, POLL_MS);
  }
  async function load() {
    clearTimeout(poll);
    try {
      const s = await api('status');
      if (gone) return;
      // back: it was seen down, or its uptime started over
      if (waiting() && !sawDown && !(s.uptime_s < before)) return wait();
      ui.phase = 'idle'; last = s; clearError();
      body.replaceChildren(...draw(s, ui));
      stamp.textContent = t('Updated {time}', { time: hhmm(Date.now()) });
    } catch (e) {
      if (gone) return;
      if (!waiting()) return showError(e);
      sawDown = true;
      wait();
    }
  }
  const el = h('section', { class: 'view' },
    header(t('Status'), { back: '#/', actions: [h('button', { type: 'button', class: 'btn', onclick: load }, t('Refresh'))] }),
    h('div', { class: 'scroll' }, body, stamp));
  const stop = refreshing(30_000, load);
  return { el, dispose() { gone = true; clearTimeout(poll); stop(); } };
}
