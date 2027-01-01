// restart.js — what waits for a restart, said once with the restart button, and the wait until the node is back
// (GET /app/config: nothing pending). The settings page and the file editor share it.
import { api } from './api.js';
import { h, showError, clearError } from './dom.js';
import { t } from './i18n.js';

const POLL_MS = 3000, GIVE_UP_MS = 5 * 60_000;

export function restartBanner({ done }) {
  const el = h('div', { class: 'cfg-pending', role: 'status', hidden: true });
  let gone = false, data = null, timer = null, restarting = 0, asking = false, stalled = false;
  const button = (label, k, click) => h('button', { type: 'button', class: 'btn', 'data-k': k, onclick: click }, label);
  function draw() {
    const n = data?.pending?.length ?? 0;
    el.hidden = !n && !restarting;
    const waiting = !!restarting && !stalled;
    el.replaceChildren(
      h('p', {}, waiting ? t('Restarting… waiting for the node to come back.') : stalled ? t('The node has not answered yet. Look at eGPT Logs.')
        : n === 1 ? t('1 change waits for a restart.') : t('{n} changes wait for a restart.', { n })),
      n ? h('p', { class: 'small muted' }, data.pending.join(', ')) : '',
      waiting ? '' : stalled ? button(t('Check again'), 'again', () => { stalled = false; restarting = Date.now() - GIVE_UP_MS; poll(); draw(); })
        : data.auto_restart ? h('p', { class: 'small' }, t('The node restarts by itself.'))
        : asking ? h('div', {}, h('p', {}, t('Restart the node? It waits for running replies, then comes back in about a minute.')),
          h('div', { class: 'row-btns' }, button(t('Restart'), 'go', restart), button(t('Cancel'), 'no', () => { asking = false; draw(); })))
          : button(t('Restart'), 'ask', () => { asking = true; draw(); }));
  }
  function wait() {
    restarting = Date.now(); stalled = false;
    draw();
    clearTimeout(timer);
    timer = setTimeout(poll, POLL_MS);
  }
  async function restart() {
    asking = false;
    try { await api('node/restart', { method: 'POST', body: { confirm: true } }); } catch (e) { draw(); return showError(e); }
    if (!gone) wait();
  }
  // Done once the node answers with nothing pending: until then it is draining, away, or coming up.
  async function poll() {
    clearTimeout(timer);
    try {
      const r = await api('config');
      if (gone) return;
      if (!r.pending.length) { restarting = 0; clearError(); return done(r); }
    } catch { if (gone) return; }
    if (Date.now() - restarting >= GIVE_UP_MS) { stalled = true; return draw(); }
    timer = setTimeout(poll, POLL_MS);
  }
  return { el, wait, set(next) { data = next; draw(); }, dispose() { gone = true; clearTimeout(timer); } };
}
