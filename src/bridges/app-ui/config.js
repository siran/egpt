// config.js — Node settings (#/config): config.yaml of the node of this page, one option at a time (GET/PUT /app/config,
// an operator device's). Groups that fold, a search over names, keys and help, "advanced" behind its own fold; named maps
// (beings, accounts, profiles…) as entries that fold, added, renamed and removed (/app/config/entries); what the file
// holds that none of these covers last, a control per value; secrets and personal values are replaced, never shown; a change that waits for a restart is said once, with the restart
// (restart.js). The files as text are their own page (config-files.js).
import { api } from './api.js';
import { h, header, showError, clearError } from './dom.js';
import { restartBanner } from './restart.js';
import { t, lang, num } from './i18n.js';
import { fold } from './match.js';

const said = (x) => x?.[lang()] ?? x?.en ?? '';
const shownPath = (path) => (Array.isArray(path) ? path.join('.') : path);
const keyOf = (path) => JSON.stringify(path);
const NUMERIC = ['number', 'size', 'duration', 'ttl', 'frequency', 'timezone', 'text', 'nothing'];
// A row's name on the page; one of `other` is apart from the catalogue's.
const rowKey = (opt) => `${opt.other ? 'other:' : ''}${keyOf(opt.path)}`;
const leaves = (nodes, out = []) => { for (const n of nodes ?? []) { if (n.kids) leaves(n.kids, out); else out.push(n); } return out; };
const otherKeys = (nodes) => leaves(nodes).map((n) => `${keyOf(n.path)}${n.type}`).join();
// The question before a write that can cost something, by what it would cost.
const warning = (kind) => ({
  app: t('This can cut this app off from the node. Change it?'),
  account: t('The node can lose this account: no messages in or out. Change it?'),
  shell: t('The console and the beings’ links to this node can stop working. Change it?'),
  name: t('Other settings and other nodes depend on this name. Change it?'),
  token: t('A wrong secret disconnects whatever uses it. Change it?'),
}[kind] ?? t('This can cut you off from the node or stop it. Change it?'));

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
  const flow = restartBanner({ done: (r) => build(r) });
  const list = h('div', { class: 'cfg-groups' }, h('p', { class: 'muted pad' }, t('Loading…')));
  const none = h('p', { class: 'muted pad', hidden: true }, t('No setting matches.'));
  let gone = false, data = null;
  const files = h('a', { class: 'card cfg-files', href: '#/config/advanced' }, h('strong', {}, t('Advanced: edit the files')), h('span', { class: 'muted small' }, t('config.yaml and conversations.yaml as text')));
  const rows = new Map();     // rowKey(opt) → { opt, el, note, asking }
  const folds = [];           // one per group: { el, plain, adv, more, kids: [entries], tools: [add forms] }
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
      const was = opt.secret || opt.personal ? opt.set : opt.set ? opt.value : null;
      const r = await api('config', { method: 'PUT', body: { path: opt.path, ...body, was, ...(opt.item ? { item: opt.item } : {}) } });
      if (gone) return;
      // a value of `other` may change what else the file holds there: the other rows take their new state
      const reload = r.other && otherKeys(r.other) !== otherKeys(data.other);
      if (r.other) {
        data.other = r.other;
        for (const node of leaves(r.other)) { const x = rows.get(rowKey(node)); if (x) x.opt = node; }
      }
      row.opt = r.option ?? row.opt;
      data.pending = r.pending;
      const auto = data.auto_restart;
      data.auto_restart = r.auto_restart;
      if (auto !== r.auto_restart) redrawAll();
      row.note = [r.option.outside ? t('Saved.') : r.applies === 'restart' ? t('Saved. It needs a restart.') : t('Saved. It applies now.'), 'ok'];
      draw(row);
      flow.set(data);
      if (data.auto_restart && data.pending.length) flow.wait();
      if (reload) await load();
    } catch (e) {
      if (gone) return;
      // a 409 reloads the page's rows: the word goes on the one now shown
      if (e.status === 409) await load();
      const shown = rows.get(rowKey(opt)) ?? row;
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

  const lines = (name, value) => {
    const input = h('textarea', { 'aria-label': name, 'data-k': 'input', rows: 3, spellcheck: 'false' });
    input.value = value;
    return input;
  };
  // The field of a typed value and how it is read: { input, read() → { value } | undefined (nothing typed) }.
  function field(opt, name, value) {
    if (opt.type === 'mounts') {
      const input = lines(name, pairLines(Object.assign({}, ...(value ?? []))));
      return { input, read: () => ({ value: Object.entries(pairsOf(input.value)).map(([k, v]) => ({ [k]: v })) }) };
    }
    if (opt.type === 'pairs') {
      const input = lines(name, pairLines(value));
      return { input, read: () => ({ value: pairsOf(input.value, opt.nullable) }) };
    }
    if (opt.type === 'list' || opt.type === 'picks' || opt.multiline) {
      const input = lines(name, Array.isArray(value) ? value.join('\n') : String(value ?? ''));
      return { input, read: () => {
        if (opt.multiline) return { value: input.value };
        const text = input.value.trim();
        return { value: opt.word && text === opt.word ? opt.word : text.split('\n').map((x) => x.trim()).filter(Boolean) };
      } };
    }
    const input = h('input', { type: opt.secret ? 'password' : 'text', inputmode: opt.type === 'number' ? 'decimal' : null, 'aria-label': name, 'data-k': 'input', autocomplete: opt.secret ? 'new-password' : 'off', spellcheck: 'false', autocapitalize: 'none' });
    input.value = String(value ?? '');
    return { input, read: () => {
      const text = input.value.trim();
      if (opt.type === 'text') return { value: input.value };
      if (!text) return undefined;
      if (opt.type === 'nothing') return { value: text };
      const n = Number(text.replace(',', '.'));
      // a size or a time may be a number or words ("2m", "20%"); the node says if it is neither
      return { value: Number.isFinite(n) ? n : text };
    } };
  }
  const form = (row, { input, read }, extra, label) => h('form', { class: 'cfg-form', onsubmit: (e) => {
    e.preventDefault();
    const body = read();
    if (body) return change(row, body);
    row.note = [t('Type a value first.'), 'bad'];
    draw(row);
  } }, input, extra, button(label, null, 'save', null, 'submit'));

  function control(row) {
    const { opt } = row;
    const name = said(opt.label);
    if (opt.secret || opt.personal) {   // write-only: what is there is never sent here
      const typed = field(opt, name, null);
      const read = () => { const body = typed.read(); return body && !['', '[]', '{}'].includes(JSON.stringify(body.value).replace(/^""$/, '')) ? body : undefined; };
      return h('div', {}, h('p', { class: 'cfg-value' }, opt.set ? t('Set (not shown)') : t('Not set')),
        form(row, { input: typed.input, read }, null, t('Replace')),
        opt.set && !opt.other ? button(t('Clear'), null, 'unset', () => change(row, { unset: true })) : '');
    }
    if (opt.odd) return h('p', { class: 'cfg-value muted' }, t('The file holds a block here: see “Other options in the file”.'));
    if (opt.type === 'byhand') return h('p', { class: 'cfg-value muted' }, t('Edit it in the file.'));
    if (opt.readonly) return h('p', { class: 'cfg-value' }, h('strong', {}, opt.value == null ? t('none') : written(opt.value)), ' ', h('span', { class: 'muted small' }, t('Changed only in config.yaml.')));
    if (opt.type === 'switch' || (opt.type === 'choice' && opt.choices.length <= 3 && opt.choices.length)) {
      const values = opt.type === 'switch' ? [true, false] : opt.choices;
      return h('div', { class: 'cfg-choices', role: 'group', 'aria-label': name }, values.map((v) => button(opt.type === 'switch' ? written(v) : choiceName(opt, v), opt.value === v, `v:${v}`, () => { if (opt.value !== v || !opt.set) change(row, { value: v }); })));
    }
    if (opt.type === 'choice') {
      const input = h('select', { 'aria-label': name, 'data-k': 'input' }, opt.value == null ? h('option', { value: '-1' }, t('none')) : null, opt.choices.map((v, i) => h('option', { value: String(i) }, choiceName(opt, v))));
      input.value = String(opt.choices.indexOf(opt.value));
      return form(row, { input, read: () => (opt.choices[Number(input.value)] === undefined ? undefined : { value: opt.choices[Number(input.value)] }) }, null, t('Save'));
    }
    if (!['list', 'picks', 'pairs', 'mounts', ...NUMERIC].includes(opt.type)) return h('p', { class: 'cfg-value muted' }, t('Edit it in the file.'));
    const unit = opt.unit ? h('span', { class: 'muted small' }, opt.unit === 'ms' && span(opt.value) ? `${opt.unit} (${span(opt.value)})` : opt.unit) : null;
    const available = opt.type === 'picks' && opt.choices.length ? h('span', { class: 'muted small' }, t('Available: {list}', { list: opt.choices.join(', ') })) : null;
    return form(row, field(opt, name, opt.value), available ?? unit, t('Save'));
  }

  function draw(row) {
    const { opt, el } = row;
    const k = document.activeElement?.parentNode && el.contains?.(document.activeElement) ? document.activeElement.getAttribute('data-k') : null;
    el.replaceChildren(
      h('div', { class: 'cfg-head' }, h('h3', {}, said(opt.label)),
        !opt.set && !opt.secret && !opt.personal && !opt.other ? h('span', { class: 'cfg-tag' }, t('default')) : null,
        opt.restart ? h('span', { class: 'cfg-tag' }, data.auto_restart ? t('restarts the node') : t('restart')) : null),
      said(opt.help) ? h('p', { class: 'cfg-help' }, said(opt.help)) : '',
      control(row),
      h('div', { class: 'cfg-foot' }, h('code', {}, shownPath(opt.path)),
        opt.inherited ? h('span', { class: 'muted small' }, t('From {key}', { key: opt.inherited })) : null,
        opt.set && !opt.readonly && !opt.secret && !opt.personal && !opt.other
          ? button(t('Use the default ({value})', { value: defaultText(opt) }), null, 'unset', () => change(row, { unset: true })) : null),
      row.asking ? h('div', { class: 'cfg-confirm', role: 'alertdialog' },
        h('p', {}, warning(opt.warn)),
        h('div', { class: 'row-btns' }, button(t('Change it'), null, 'yes', () => save(row, row.asking)), button(t('Cancel'), null, 'no', () => { row.asking = null; draw(row); }))) : '',
      h('p', { class: `cfg-note ${row.note?.[1] ?? ''}`, role: 'status' }, row.note?.[0] ?? ''));
    if (k) el.querySelector?.(`[data-k="${CSS.escape(k)}"]`)?.focus();
  }

  function redrawAll() {
    atOnce.hidden = !data.auto_restart;
    for (const row of rows.values()) draw(row);
  }

  // ── adding, renaming and removing an engine or a profile ──
  // A small form that asks before it sends: form(ask) builds it, ask(question, method, body) shows the question.
  function operation(id, build_) {
    const asks = h('div', {});   // under the form, which stays as typed
    let note = '';
    const show = (asked) => asks.replaceChildren(...[
      asked ? h('div', { class: 'cfg-confirm', role: 'alertdialog' }, h('p', {}, asked.question),
        h('div', { class: 'row-btns' }, button(t('Yes, do it'), null, 'yes', () => send(asked)), button(t('Cancel'), null, 'no', () => show(null)))) : null,
      note ? h('p', { class: 'cfg-note bad', role: 'status' }, note) : null,
    ].filter(Boolean));
    const box = h('div', { class: 'cfg-ops' }, build_((question, method, body) => { note = ''; show({ question, method, body }); }), asks);
    async function send({ method, body }) {
      show(null);
      try {
        const r = await api('config/entries', { method, body });
        if (gone) return;
        if (body.name) opened.add(keyOf([...(body.list ?? body.path.slice(0, -1)), body.name]));
        build(r);
        if (r.auto_restart && r.pending.length) flow.wait();
      } catch (e) {
        if (gone) return;
        note = t('Not saved: {error}', { error: e.message });
        show(null);
      }
    }
    return box;
  }
  const nameBox = (label, value) => { const input = h('input', { type: 'text', 'aria-label': label, placeholder: label, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none' }); input.value = value; return input; };
  // Adding, renaming or removing under these is asked with what it may cost.
  const costs = (path) => (['beeper', 'limbs'].includes(path[0]) ? ` ${warning(path[1] === 'app' || path[1] === 'mcp' ? 'app' : 'account')}` : '');
  const addForm = (list) => operation(`${keyOf(list.path)}/add`, (ask) => {
    const name = nameBox(t('New name'), '');
    const type = list.types ? h('select', { 'aria-label': t('Type') }, list.types.map((x) => h('option', { value: x }, x))) : null;
    if (type) type.value = list.types[0];
    return h('form', { class: 'cfg-form', onsubmit: (e) => {
      e.preventDefault();
      const n = name.value.trim();
      if (n) ask(`${t('Add {name} to config.yaml?', { name: n })}${costs(list.path)}`, 'POST', { list: list.path, name: n, ...(type ? { type: type.value } : {}) });
    } }, name, type, button(t('Add'), null, 'add', null, 'submit'));
  });
  const changeForm = (item) => operation(`${keyOf(item.path)}/change`, (ask) => {
    const name = nameBox(t('New name'), item.name);
    return h('form', { class: 'cfg-form', onsubmit: (e) => {
      e.preventDefault();
      const n = name.value.trim();
      if (n && n !== item.name) ask(`${t('Rename {name} to {to}?', { name: item.name, to: n })}${costs(item.path)}`, 'PATCH', { path: item.path, name: n, confirm: true });
    } }, name, button(t('Rename'), null, 'rename', null, 'submit'),
    button(t('Remove'), null, 'remove', () => ask(`${t('Remove {name} and its settings?', { name: item.name })}${costs(item.path)}`, 'DELETE', { path: item.path, confirm: true })));
  });

  // ── the page ──
  function fold_(id, cls, ...kids) {
    const el = h('details', { class: cls }, ...kids);
    el.open = opened.has(id);
    el.addEventListener('toggle', () => { if (!search.value.trim()) el.open ? opened.add(id) : opened.delete(id); });
    return { id, el };
  }
  // The rows of some options, the advanced ones behind their fold: { plain, adv, more }.
  function section(id, options) {
    const made = options.map((opt) => {
      const row = { opt, el: h('div', { class: 'cfg-opt' }), note: null, asking: null };
      rows.set(rowKey(opt), row);
      draw(row);
      return row;
    });
    const plain = made.filter((r) => !r.opt.advanced), adv = made.filter((r) => r.opt.advanced);
    const more = adv.length ? fold_(`${id}/advanced`, 'cfg-adv', h('summary', {}, t('Advanced ({n})', { n: adv.length })),
      h('p', { class: 'cfg-warn' }, t('A wrong value here can stop the node or cut you off from it.')), adv.map((r) => r.el)) : null;
    return { plain, adv, more };
  }
  // A named map: its title, its entries, and the form that adds one.
  function listed(list) {
    const kids = list.items.map(entry);
    const add = list.add ? addForm(list) : null;
    return { el: h('div', { class: 'cfg-list' }, h('h4', {}, said(list.title)), kids.map((k) => k.el), add), kids, tools: add ? [add] : [] };
  }
  function entry(item) {
    const id = keyOf(item.path);
    const own = section(id, item.options), lists = item.lists.map(listed);
    const change = item.change ? changeForm(item) : null;
    const made = fold_(id, 'cfg-entry', h('summary', {}, h('span', { class: 'grow' }, item.name), item.type ? h('span', { class: 'cfg-tag' }, item.type) : null),
      item.type && !item.options.length ? h('p', { class: 'muted small' }, t('Unknown type: edit it in config.yaml.')) : null,
      own.plain.map((r) => r.el), own.more?.el, lists.map((l) => l.el), change);
    return { ...made, ...own, name: item.name, kids: lists.flatMap((l) => l.kids), tools: [...lists.flatMap((l) => l.tools), ...(change ? [change] : [])] };
  }
  // What the file holds that nothing above covers: values as rows, blocks as folds, to any depth.
  function tree(id, nodes) {
    const own = section(id, nodes.filter((n) => !n.kids));
    const kids = nodes.filter((n) => n.kids).map((n) => {
      const here = `other:${keyOf(n.path)}`, inner = tree(here, n.kids);
      const made = fold_(here, 'cfg-entry', h('summary', {}, h('span', { class: 'grow' }, n.key)), inner.els);
      return { ...made, ...inner, name: n.key };
    });
    return { plain: own.plain, adv: [], more: null, kids, tools: [], els: [...own.plain.map((r) => r.el), ...kids.map((k) => k.el)] };
  }
  function build(next) {
    data = next;
    title.textContent = data.node ? `${t('Node settings')} · ${data.node}` : t('Node settings');
    where.textContent = t('These are the settings of the node {node}, the one of this page.', { node: data.node ?? '?' });
    rows.clear(); folds.length = 0;
    for (const g of data.groups) {
      const own = section(g.id, data.options.filter((o) => o.group === g.id));
      const lists = (data.lists ?? []).filter((l) => l.group === g.id).map(listed);
      const count = own.plain.length + own.adv.length || lists.reduce((n, l) => n + l.kids.length, 0);
      if (!count && !lists.length) continue;
      const group = fold_(g.id, 'cfg-group card', h('summary', {}, h('span', { class: 'grow' }, said(g.title)), h('span', { class: 'muted small' }, num(count))), own.plain.map((r) => r.el), own.more?.el, lists.map((l) => l.el));
      folds.push({ ...group, ...own, kids: lists.flatMap((l) => l.kids), tools: lists.flatMap((l) => l.tools) });
    }
    if (data.other?.length) {
      const inner = tree('other', data.other);
      const group = fold_('other', 'cfg-group card', h('summary', {}, h('span', { class: 'grow' }, t('Other options in the file')), h('span', { class: 'muted small' }, num(leaves(data.other).length))),
        h('p', { class: 'cfg-help' }, t('The node has no description for these.')), inner.els);
      folds.push({ ...group, ...inner });
    }
    list.replaceChildren(...folds.map((f) => f.el));
    atOnce.hidden = !data.auto_restart;
    filter();
    flow.set(data);
  }
  function filter() {
    const words = fold(search.value).split(/\s+/).filter(Boolean);
    const has = (text) => words.every((w) => fold(text).includes(w));
    const hit = (r) => has(`${said(r.opt.label)} ${shownPath(r.opt.path)} ${said(r.opt.help)}`);
    // → whether anything of this fold matches; a fold with a match opens
    const look = (f) => {
      const found = (part) => part.filter((r) => { const ok = hit(r); r.el.hidden = !ok; return ok; }).length;
      const plain = found(f.plain), adv = found(f.adv), kids = f.kids.map(look).filter(Boolean).length;
      const any = !!(plain || adv || kids || (words.length && f.name && has(f.name)));
      f.el.hidden = !!words.length && !any;
      f.el.open = words.length ? any : opened.has(f.id);
      if (f.more) { f.more.el.hidden = !adv; f.more.el.open = words.length ? !!adv : opened.has(f.more.id); }
      for (const x of f.tools) x.hidden = !!words.length;
      return any;
    };
    const found = folds.map(look).filter(Boolean).length;
    none.hidden = !words.length || !!found;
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
    flow.el,   // beside the list, not over it: it stays in sight and hides nothing
    h('div', { class: 'scroll' }, h('div', { class: 'cfg' }, where, atOnce, files, search, list, none)));
  load();
  return { el, dispose() { gone = true; flow.dispose(); } };
}
