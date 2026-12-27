// config.js — Node settings (#/config): config.yaml of the node of this page, one option at a time (GET/PUT /app/config,
// an operator device's). Groups that fold, a search over names, keys and help, "advanced" behind its own fold; a change
// that waits for a restart is said once, with the node's restart.
import { api } from './api.js';
import { h, header, showError, clearError } from './dom.js';
import { t, lang, num } from './i18n.js';
import { fold } from './match.js';

const POLL_MS = 3000, GIVE_UP_MS = 5 * 60_000;
const said = (x) => x?.[lang()] ?? x?.en ?? '';
const NUMERIC = ['number', 'size', 'duration', 'ttl', 'frequency', 'timezone', 'text'];

// A map of plain values as lines of "name: value" ("name:" for none yet).
const pairLines = (v) => Object.entries(v ?? {}).map(([k, x]) => (x == null ? `${k}:` : `${k}: ${x}`)).join('\n');
const pairsOf = (text, nullable) => Object.fromEntries(text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
  const i = l.indexOf(': ');
  if (i > 0) return [l.slice(0, i).trim(), l.slice(i + 2).trim()];
  return l.endsWith(':') ? [l.slice(0, -1).trim(), nullable ? null : ''] : [l, ''];
}));
// 300000 ms → "5 min"
function span(ms) {
  if (!(ms >= 1000)) return '';
  const [n, unit] = ms >= 3_600_000 ? [ms / 3_600_000, 'h'] : ms >= 60_000 ? [ms / 60_000, 'min'] : [ms / 1000, 's'];
  return `${num(n, { maximumFractionDigits: 1 })} ${unit}`;
}

export function configView() {
  const title = h('span', { class: 'grow' }, t('Node settings'));
  const where = h('p', { class: 'cfg-node' });
  const atOnce = h('p', { class: 'cfg-warn', hidden: true }, t('This node restarts by itself: saving a setting marked “restarts the node” restarts it at once, after the running replies.'));
  const search = h('input', { type: 'search', class: 'search cfg-search', placeholder: t('Search settings'), 'aria-label': t('Search settings') });
  const banner = h('div', { class: 'cfg-pending', role: 'status', hidden: true });
  const list = h('div', { class: 'cfg-groups' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const none = h('p', { class: 'muted pad', hidden: true }, t('No setting matches.'));
  let gone = false, data = null, timer = null, restarting = 0, asking = false, stalled = false;
  const rows = new Map();     // path → { opt, el, note, asking }
  const folds = [];           // { el, rows, sub: [advanced folds] }
  const opened = new Set();   // folds the person opened, kept while searching and across a reload

  // ── the values ──
  const written = (v) => (typeof v === 'boolean' ? (v ? t('On') : t('Off')) : Array.isArray(v) ? v.join(', ') : String(v));
  const choiceName = (opt, v) => {
    const i = opt.choices.indexOf(v);
    return opt.choiceLabels?.[lang()]?.[i] ?? (typeof v === 'boolean' ? written(v) : String(v));
  };
  const defaultText = (opt) => {
    if (opt.default == null || opt.default === '' || (Array.isArray(opt.default) && !opt.default.length)) return t('none');
    const v = opt.choices ? choiceName(opt, opt.default) : written(opt.default);
    return v.length > 60 ? `${v.slice(0, 59)}…` : v;
  };

  // ── saving ──
  async function save(row, body) {
    const { opt } = row;
    row.asking = null;
    row.note = [t('Saving…'), 'muted'];
    draw(row);
    try {
      const r = await api('config', { method: 'PUT', body: { path: opt.path, ...body, was: opt.set ? opt.value : null } });
      if (gone) return;
      row.opt = r.option;
      data.pending = r.pending;
      const auto = data.auto_restart;
      data.auto_restart = r.auto_restart;
      if (auto !== r.auto_restart) redrawAll();
      row.note = [r.option.outside ? t('Saved.') : r.applies === 'restart' ? t('Saved. It needs a restart.') : t('Saved. It applies now.'), 'ok'];
      draw(row);
      drawBanner();
      if (data.auto_restart && data.pending.length) waitRestart();
    } catch (e) {
      if (gone) return;
      // a 409 reloads the page's rows: the word goes on the one now shown
      if (e.status === 409) await load();
      const shown = rows.get(opt.path) ?? row;
      shown.note = [e.status === 409 ? t('Not saved: it changed on the node. This is its value now.') : t('Not saved: {error}', { error: e.message }), 'bad'];
      draw(shown);
    }
  }
  // An option that can cut the operator off or stop the node is asked about first.
  function change(row, body) {
    if (!row.opt.confirm) return save(row, body);
    row.asking = body;
    row.note = null;
    draw(row);
  }

  // ── one option ──
  const button = (label, on, k, click, type = 'button') => h('button', { type, class: on ? 'btn primary' : 'btn', 'aria-pressed': on == null ? null : String(on), 'data-k': k, onclick: click }, label);

  function control(row) {
    const { opt } = row;
    const name = said(opt.label);
    if (opt.secret || opt.personal) return h('p', { class: 'cfg-value' }, opt.set ? t('Set (not shown)') : t('Not set'));
    if (opt.odd) return h('p', { class: 'cfg-value muted' }, t('A block in config.yaml: edit it by hand.'));
    if (opt.readonly) return h('p', { class: 'cfg-value' }, h('strong', {}, opt.value == null ? t('none') : written(opt.value)), ' ', h('span', { class: 'muted small' }, t('Changed only in config.yaml.')));
    if (opt.type === 'switch' || (opt.type === 'choice' && opt.choices.length <= 3 && opt.choices.length)) {
      const values = opt.type === 'switch' ? [true, false] : opt.choices;
      return h('div', { class: 'cfg-choices', role: 'group', 'aria-label': name }, values.map((v) => button(opt.type === 'switch' ? written(v) : choiceName(opt, v), opt.value === v, `v:${v}`, () => { if (opt.value !== v || !opt.set) change(row, { value: v }); })));
    }
    let input, read;
    if (opt.type === 'choice') {
      input = h('select', { 'aria-label': name, 'data-k': 'input' }, opt.value == null ? h('option', { value: '-1' }, t('none')) : null, opt.choices.map((v, i) => h('option', { value: String(i) }, choiceName(opt, v))));
      input.value = String(opt.choices.indexOf(opt.value));
      read = () => (opt.choices[Number(input.value)] === undefined ? undefined : { value: opt.choices[Number(input.value)] });
    } else if (opt.type === 'pairs') {
      input = h('textarea', { 'aria-label': name, 'data-k': 'input', rows: 3, spellcheck: 'false' });
      input.value = pairLines(opt.value);
      read = () => ({ value: pairsOf(input.value, opt.nullable) });
    } else if (opt.type === 'list' || opt.multiline) {
      input = h('textarea', { 'aria-label': name, 'data-k': 'input', rows: 3, spellcheck: 'false' });
      input.value = Array.isArray(opt.value) ? opt.value.join('\n') : String(opt.value ?? '');
      read = () => {
        if (opt.type !== 'list') return { value: input.value };
        const text = input.value.trim();
        return { value: opt.word && text === opt.word ? opt.word : text.split('\n').map((x) => x.trim()).filter(Boolean) };
      };
    } else if (NUMERIC.includes(opt.type)) {
      input = h('input', { type: 'text', inputmode: opt.type === 'number' ? 'decimal' : null, 'aria-label': name, 'data-k': 'input', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none' });
      input.value = String(opt.value ?? '');
      read = () => {
        const text = input.value.trim();
        if (opt.type === 'text') return { value: input.value };
        if (!text) return undefined;
        const n = Number(text.replace(',', '.'));
        // a size or a time may be a number or words ("2m", "20%"); the node says if it is neither
        return { value: Number.isFinite(n) ? n : text };
      };
    } else return h('p', { class: 'cfg-value muted' }, t('A block in config.yaml: edit it by hand.'));
    const submit = (e) => {
      e.preventDefault();
      const body = read();
      if (body) return change(row, body);
      row.note = [t('Type a value first.'), 'bad'];
      draw(row);
    };
    const unit = opt.unit ? h('span', { class: 'muted small' }, opt.unit === 'ms' && span(opt.value) ? `${opt.unit} (${span(opt.value)})` : opt.unit) : null;
    return h('form', { class: 'cfg-form', onsubmit: submit }, input, unit, button(t('Save'), null, 'save', null, 'submit'));
  }

  function draw(row) {
    const { opt, el } = row;
    const k = document.activeElement?.parentNode && el.contains?.(document.activeElement) ? document.activeElement.getAttribute('data-k') : null;
    el.replaceChildren(
      h('div', { class: 'cfg-head' }, h('h3', {}, said(opt.label)),
        !opt.set && !opt.secret && !opt.personal ? h('span', { class: 'cfg-tag' }, t('default')) : null,
        opt.restart ? h('span', { class: 'cfg-tag' }, data.auto_restart ? t('restarts the node') : t('restart')) : null),
      h('p', { class: 'cfg-help' }, said(opt.help)),
      control(row),
      h('div', { class: 'cfg-foot' }, h('code', {}, opt.path),
        opt.inherited ? h('span', { class: 'muted small' }, t('From {key}', { key: opt.inherited })) : null,
        opt.set && !opt.readonly && !opt.secret && !opt.personal
          ? button(t('Use the default ({value})', { value: defaultText(opt) }), null, 'unset', () => change(row, { unset: true })) : null),
      row.asking ? h('div', { class: 'cfg-confirm', role: 'alertdialog' },
        h('p', {}, t('This can cut you off from the node or stop it. Change it?')),
        h('div', { class: 'row-btns' }, button(t('Change it'), null, 'yes', () => save(row, row.asking)), button(t('Cancel'), null, 'no', () => { row.asking = null; draw(row); }))) : '',
      h('p', { class: `cfg-note ${row.note?.[1] ?? ''}`, role: 'status' }, row.note?.[0] ?? ''));
    if (k) el.querySelector?.(`[data-k="${CSS.escape(k)}"]`)?.focus();
  }

  function redrawAll() {
    atOnce.hidden = !data.auto_restart;
    for (const row of rows.values()) draw(row);
  }

  // ── what waits for a restart ──
  function drawBanner() {
    const n = data?.pending.length ?? 0;
    banner.hidden = !n && !restarting;
    const waiting = !!restarting && !stalled;
    banner.replaceChildren(
      h('p', {}, waiting ? t('Restarting… waiting for the node to come back.') : stalled ? t('The node has not answered yet. Look at eGPT Logs.')
        : n === 1 ? t('1 change waits for a restart.') : t('{n} changes wait for a restart.', { n })),
      n ? h('p', { class: 'small muted' }, data.pending.join(', ')) : '',
      waiting ? '' : stalled ? button(t('Check again'), null, 'again', () => { stalled = false; restarting = Date.now() - GIVE_UP_MS; poll(); drawBanner(); })
        : data.auto_restart ? h('p', { class: 'small' }, t('The node restarts by itself.'))
        : asking ? h('div', {}, h('p', {}, t('Restart the node? It waits for running replies, then comes back in about a minute.')),
          h('div', { class: 'row-btns' }, button(t('Restart'), null, 'go', restart), button(t('Cancel'), null, 'no', () => { asking = false; drawBanner(); })))
          : button(t('Restart'), null, 'ask', () => { asking = true; drawBanner(); }));
  }
  function waitRestart() {
    restarting = Date.now(); stalled = false;
    drawBanner();
    clearTimeout(timer);
    timer = setTimeout(poll, POLL_MS);
  }
  async function restart() {
    asking = false;
    try { await api('node/restart', { method: 'POST', body: { confirm: true } }); } catch (e) { drawBanner(); return showError(e); }
    if (!gone) waitRestart();
  }
  // Done once the node answers with nothing pending: until then it is draining, away, or coming up.
  async function poll() {
    clearTimeout(timer);
    try {
      const r = await api('config');
      if (gone) return;
      if (!r.pending.length) { restarting = 0; clearError(); return build(r); }
    } catch { if (gone) return; }
    if (Date.now() - restarting >= GIVE_UP_MS) { stalled = true; return drawBanner(); }
    timer = setTimeout(poll, POLL_MS);
  }

  // ── the page ──
  function fold_(id, cls, ...kids) {
    const el = h('details', { class: cls }, ...kids);
    el.open = opened.has(id);
    el.addEventListener('toggle', () => { if (!search.value.trim()) el.open ? opened.add(id) : opened.delete(id); });
    return { id, el };
  }
  function build(next) {
    data = next;
    title.textContent = data.node ? `${t('Node settings')} · ${data.node}` : t('Node settings');
    where.textContent = t('These are the settings of the node {node}, the one of this page.', { node: data.node ?? '?' });
    rows.clear(); folds.length = 0;
    for (const g of data.groups) {
      const made = data.options.filter((o) => o.group === g.id).map((opt) => {
        const row = { opt, el: h('div', { class: 'cfg-opt' }), note: null, asking: null };
        rows.set(opt.path, row);
        draw(row);
        return row;
      });
      if (!made.length) continue;
      const plain = made.filter((r) => !r.opt.advanced), adv = made.filter((r) => r.opt.advanced);
      const more = adv.length ? fold_(`${g.id}/advanced`, 'cfg-adv', h('summary', {}, t('Advanced ({n})', { n: adv.length })),
        h('p', { class: 'cfg-warn' }, t('A wrong value here can stop the node or cut you off from it.')), adv.map((r) => r.el)) : null;
      const group = fold_(g.id, 'cfg-group card', h('summary', {}, h('span', { class: 'grow' }, said(g.title)), h('span', { class: 'muted small' }, num(made.length))), plain.map((r) => r.el), more?.el);
      folds.push({ ...group, plain, adv, more });
    }
    list.replaceChildren(...folds.map((f) => f.el));
    atOnce.hidden = !data.auto_restart;
    filter();
    drawBanner();
  }
  function filter() {
    const words = fold(search.value).split(/\s+/).filter(Boolean);
    const hit = (r) => { const text = fold(`${said(r.opt.label)} ${r.opt.path} ${said(r.opt.help)}`); return words.every((w) => text.includes(w)); };
    let any = false;
    for (const f of folds) {
      const found = (part) => part.filter((r) => { const ok = hit(r); r.el.hidden = !ok; return ok; }).length;
      const plain = found(f.plain), adv = found(f.adv);
      f.el.hidden = !plain && !adv;
      any ||= !f.el.hidden;
      f.el.open = words.length ? !f.el.hidden : opened.has(f.id);
      if (f.more) { f.more.el.hidden = !adv; f.more.el.open = words.length ? !!adv : opened.has(f.more.id); }
    }
    none.hidden = any || !folds.length;
  }
  search.addEventListener('input', filter);

  async function load() {
    try {
      const r = await api('config');
      if (gone) return;
      clearError();
      build(r);
    } catch (e) {
      if (gone) return;
      if (!data) list.replaceChildren(h('p', { class: 'muted pad' }, t('Settings could not be read.')));
      showError(e);
    }
  }
  const el = h('section', { class: 'view' },
    header(title, { back: '#/status', actions: [h('button', { type: 'button', class: 'btn', onclick: load }, t('Refresh'))] }),
    banner,   // beside the list, not over it: it stays in sight and hides nothing
    h('div', { class: 'scroll' }, h('div', { class: 'cfg' }, where, atOnce, search, list, none)));
  load();
  return { el, dispose() { gone = true; clearTimeout(timer); } };
}
