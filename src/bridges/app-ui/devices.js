// devices.js — the phones paired with this node (GET /app/devices, an operator device's): name, role, when last used; Revoke (DELETE /app/devices/<name>).
import { api } from './api.js';
import { h, header, whenShort, showError, refreshing } from './dom.js';
import { t } from './i18n.js';

const used = (d) => (Date.parse(d.last_seen) ? t('last used {when}', { when: whenShort(Date.parse(d.last_seen)) }) : t('never used'));

export function devicesView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const el = h('section', { class: 'view' }, header(t('Devices'), { back: '#/' }), h('div', { class: 'scroll' }, body));
  let gone = false, busy = false;
  async function revoke(d) {
    const name = d.person ?? d.device;
    if (busy || !window.confirm(d.this ? t('Revoke {name}? This is the phone you are using; it must pair again.', { name }) : t('Revoke {name}? It must pair again to be used.', { name }))) return;
    busy = true;
    try { await api(`devices/${encodeURIComponent(d.device)}`, { method: 'DELETE' }); await load(); } catch (e) { if (!gone) showError(e); }
    finally { busy = false; }
  }
  async function load() {
    try {
      const list = await api('devices');
      if (gone) return;
      body.replaceChildren(h('div', { class: 'card' }, list.length ? list.map((d) => h('div', { class: 'row flat' },
        h('span', { class: 'grow' },
          h('span', { class: 'title' }, d.person ?? d.device),
          h('span', { class: 'sub' }, [d.role === 'operator' ? null : d.role, used(d), d.this ? t('this phone') : null].filter(Boolean).join(' · '))),
        h('button', { type: 'button', class: 'btn', onclick: () => revoke(d) }, t('Revoke')))) : h('p', { class: 'muted' }, t('No paired devices.'))));
    } catch (e) { if (!gone) showError(e); }
  }
  const stop = refreshing(30_000, load);
  return { el, dispose() { gone = true; stop(); } };
}
