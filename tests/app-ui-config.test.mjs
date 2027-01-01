// app-ui-config.test.mjs — the Node settings page (src/bridges/app-ui/config.js) on a small fake DOM over the real
// catalogue's answers: groups and advanced folds, the search, a save and its result, the confirm before what can cut the
// operator off, the pending restart, secrets never offered, and Spanish.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GROUPS, OPTIONS, LISTS } from '../config/config-catalog.mjs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '' });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  getAttribute(k) { return this[k] ?? null; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() {}
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

const view = (o, set, value) => {
  const { choices, default: def, fallback, when, ...rest } = o;
  const out = { ...rest, choices: typeof choices === 'function' ? [] : choices, restart: String(o.path).startsWith('transcription'), set };
  return o.secret || o.personal ? out : { ...out, default: def, value: set ? value : def };
};
const fields = (base, list, values = {}) => list.map((f) => view({ ...f, path: [...base, ...f.path.split('.')], choices: typeof f.choices === 'function' ? ['gpu', 'cli'] : f.choices }, f.path in values, values[f.path]));
const lists = () => {
  const [transcription, , agents] = LISTS;
  const profile = ['transcription_service', 'main'];
  return [
    { id: transcription.id, group: 'voice', path: transcription.path, title: transcription.title, add: true, items: [{ name: 'main', path: profile, change: true, options: fields(profile, transcription.fields, { fallback_order: ['gpu', 'cli'] }), lists: [{
      id: 'engines', path: profile, title: transcription.engines.title, add: true, types: Object.keys(transcription.engines.types),
      items: [{ name: 'gpu', path: [...profile, 'gpu'], change: true, type: 'whisper-server-remote', lists: [], options: fields([...profile, 'gpu'], transcription.engines.types['whisper-server-remote'], { endpoint: 'http://192.0.2.5:1' }) }],
    }] }] },
    { id: 'agents', group: 'agents', path: ['agents'], title: agents.title, add: false, items: [{ name: 'e', path: ['agents', 'e'], change: false, lists: [], options: fields(['agents', 'e'], agents.fields.filter((f) => !f.when || f.when({ configuration: {} }, 'e')), { name: 'E', 'conversation_defaults.allowed_users': ['1'] }) }] },
  ];
};
const IN_FILE = { 'dispatch.bot_quiet': false, 'transcription.server.token': true };
let store, puts, entries, restarts, pending, refuse, auto;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  store = new Map(); puts = []; entries = []; restarts = 0; pending = []; refuse = null; auto = false;
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '#/config', reload: vi.fn() });
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (url === '/app/node/restart') { restarts++; pending = []; return json({ restarting: true }, 202); }
    if (url === '/app/config' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body);
      puts.push(body);
      if (refuse) return json({ error: refuse.error }, refuse.status);
      if (Array.isArray(body.path)) return json({ option: { path: body.path, type: 'text', label: { en: 'x', es: 'x' }, help: { en: '', es: '' }, set: true, value: body.value }, pending, auto_restart: auto, applies: 'now' });
      const o = OPTIONS.find((x) => x.path === body.path);
      if (o.path.startsWith('transcription')) pending = ['transcription_service'];
      return json({ option: view(o, !body.unset, body.value), pending, auto_restart: auto, applies: pending.length ? 'restart' : 'now' });
    }
    const all = { node: 'n1', groups: GROUPS, options: OPTIONS.map((o) => view(o, o.path in IN_FILE, IN_FILE[o.path])), lists: lists(), pending, auto_restart: auto };
    if (url === '/app/config/entries') { entries.push({ method: opts.method, body: JSON.parse(opts.body) }); return refuse ? json({ error: refuse.error }, refuse.status) : json(all); }
    return json(all);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const open = async () => {
  const { configView } = await import('../src/bridges/app-ui/config.js');
  const v = configView();
  await flush();
  return v;
};
const row = (v, path) => v.el.all((e) => e.className === 'cfg-opt' && e.all((c) => c.tagName === 'code' && c.text() === path).length)[0];
const btn = (el, label) => el.all((e) => e.tagName === 'button' && e.text() === label)[0];
const tap = async (b) => { b.dispatchEvent(new Event('click')); await flush(); };
const submit = async (el) => { el.all((e) => e.tagName === 'form')[0].dispatchEvent(new Event('submit', { cancelable: true })); await flush(); };
const banner = (v) => v.el.all((e) => e.className === 'cfg-pending')[0];
const note = (el) => el.all((e) => e.className.startsWith('cfg-note'))[0].text();

describe('Node settings', () => {
  it('names the node, shows every option once in its group, advanced ones behind a fold with a warning', async () => {
    const v = await open();
    expect(v.el.text()).toContain('Node settings · n1');
    const named = lists().flatMap((l) => l.items.flatMap((i) => [...i.options, ...i.lists.flatMap((x) => x.items.flatMap((y) => y.options))]));
    expect(v.el.all((e) => e.className === 'cfg-opt')).toHaveLength(OPTIONS.length + named.length);
    expect(v.el.all((e) => e.className === 'cfg-group card')).toHaveLength(GROUPS.length);
    const fold = v.el.all((e) => e.className === 'cfg-adv' && e.all((x) => x === row(v, 'dispatch.auto_paused')).length)[0];
    expect(fold.text()).toContain('can stop the node or cut you off');
    expect(row(v, 'dispatch.thinking_frame_ms').text()).toContain('default');
    expect(row(v, 'dispatch.bot_quiet').text()).toContain('Use the default (On)');
    expect(banner(v).hidden).toBe(true);
    v.dispose();
  });

  it('a secret or personal option is replaced, never shown: an empty field, Replace, and Clear when set', async () => {
    const v = await open();
    const secret = row(v, 'transcription.server.token');
    expect(secret.text()).toContain('Set (not shown)');
    const input = secret.all((e) => e.tagName === 'input')[0];
    expect([input.type, input.value]).toEqual(['password', '']);
    await submit(secret);
    expect(puts).toEqual([]);
    secret.all((e) => e.tagName === 'input')[0].value = 'FAKE-new';
    await submit(secret);
    expect(puts.at(-1)).toEqual({ path: 'transcription.server.token', value: 'FAKE-new', was: true });
    expect(row(v, 'transcription.server.token').all((e) => e.tagName === 'input')[0].value).toBe('');
    expect(row(v, 'user_name').text()).toContain('Not set');
    expect(btn(row(v, 'user_name'), 'Clear')).toBeUndefined();
    v.dispose();
  });

  it('search reads labels, keys and help, and opens what matches', async () => {
    const v = await open();
    const box = v.el.all((e) => e.tagName === 'input' && e.type === 'search')[0];
    const shown = () => v.el.all((e) => e.className === 'cfg-opt' && !e.hidden).length;
    const type = (q) => { box.value = q; box.dispatchEvent(new Event('input')); };
    type('loop_guard.inbound');
    expect(shown()).toBe(2);
    const groups = v.el.all((e) => e.className === 'cfg-group card' && !e.hidden);
    expect(groups.map((g) => g.open)).toEqual([true]);
    type('zzzz');
    expect(shown()).toBe(0);
    expect(v.el.text()).toContain('No setting matches.');
    type('gpu');
    expect(v.el.all((e) => e.className === 'cfg-entry' && !e.hidden).length).toBeGreaterThan(0);
    type('');
    expect(shown()).toBeGreaterThan(OPTIONS.length);
    v.dispose();
  });

  it('a switch, a number and a list save one option each, with what was there, and say it applies', async () => {
    const v = await open();
    await tap(btn(row(v, 'dispatch.bot_quiet'), 'On'));
    expect(puts.at(-1)).toEqual({ path: 'dispatch.bot_quiet', value: true, was: false });
    expect(note(row(v, 'dispatch.bot_quiet'))).toBe('Saved. It applies now.');
    const n = row(v, 'dispatch.thinking_frame_ms');
    n.all((e) => e.tagName === 'input')[0].value = '3000';
    await submit(n);
    expect(puts.at(-1)).toEqual({ path: 'dispatch.thinking_frame_ms', value: 3000, was: null });
    const l = row(v, 'dispatch.thinking_frames');
    l.all((e) => e.tagName === 'textarea')[0].value = ' 🤔 \n\n👀';
    await submit(l);
    expect(puts.at(-1)).toEqual({ path: 'dispatch.thinking_frames', value: ['🤔', '👀'], was: null });
    await tap(btn(row(v, 'dispatch.bot_quiet'), 'Use the default (On)'));
    expect(puts.at(-1)).toEqual({ path: 'dispatch.bot_quiet', unset: true, was: true });
    v.dispose();
  });

  it('what can cut the operator off asks first: Cancel sends nothing', async () => {
    const v = await open();
    const r = row(v, 'dispatch.auto_paused');
    await tap(btn(r, 'On'));
    expect(r.text()).toContain('This can cut you off');
    expect(puts).toEqual([]);
    await tap(btn(r, 'Cancel'));
    await tap(btn(r, 'On'));
    await tap(btn(r, 'Change it'));
    expect(puts).toEqual([{ path: 'dispatch.auto_paused', value: true, was: null }]);
    v.dispose();
  });

  it('a refusal stays on its option; a 409 reloads and says so', async () => {
    const v = await open();
    refuse = { status: 400, error: 'echo takes true or false' };
    await tap(btn(row(v, 'echo'), 'Off'));
    expect(note(row(v, 'echo'))).toContain('echo takes true or false');
    refuse = { status: 409, error: 'changed' };
    await tap(btn(row(v, 'echo'), 'Off'));
    expect(note(row(v, 'echo'))).toContain('changed on the node');
    v.dispose();
  });

  it('changes that wait for a restart are said once, with the node\'s restart, confirmed; gone when it is back', async () => {
    const v = await open();
    expect(banner(v).parentNode).toBe(v.el);   // outside the scrolling list
    await tap(btn(row(v, 'transcription_service.posts_back'), 'On'));
    await tap(btn(row(v, 'transcription_service.enabled'), 'Off'));
    expect(banner(v).hidden).toBe(false);
    expect(banner(v).text()).toContain('1 change waits for a restart.');
    expect(banner(v).all((e) => e.tagName === 'button')).toHaveLength(1);
    await tap(btn(banner(v), 'Restart'));
    expect(restarts).toBe(0);
    await tap(btn(banner(v), 'Restart'));
    expect(restarts).toBe(1);
    expect(banner(v).text()).toContain('Restarting');
    await vi.advanceTimersByTimeAsync(3000);
    await flush();
    expect(banner(v).hidden).toBe(true);
    v.dispose();
  });

  it('with auto restart on the node, no button: it says the node restarts by itself', async () => {
    auto = true;
    pending = ['shell'];
    const v = await open();
    expect(banner(v).text()).toContain('restarts by itself');
    expect(banner(v).all((e) => e.tagName === 'button')).toEqual([]);
    expect(v.el.all((e) => e.className === 'cfg-warn' && !e.hidden && e.text().includes('restarts it at once'))).toHaveLength(1);
    expect(row(v, 'transcription_service.enabled').text()).toContain('restarts the node');
    v.dispose();
  });

  it('Spanish: the page, the labels and the help', async () => {
    store.set('egpt-lang', 'es');
    const v = await open();
    expect(v.el.text()).toContain('Ajustes del nodo · n1');
    expect(row(v, 'dispatch.bot_quiet').text()).toContain('Turnos silenciosos para mensajes de bots');
    expect(row(v, 'dispatch.bot_quiet').text()).toContain('Usar el valor por defecto (Sí)');
    v.dispose();
  });
});

describe('plain maps and settings of other programs', () => {
  it('a map is edited as lines of name: value', async () => {
    const v = await open();
    const r = row(v, 'sync.nodes');
    r.all((e) => e.tagName === 'textarea')[0].value = 'kg: ABC\nnu:\n';
    await submit(r);
    await tap(btn(r, 'Change it'));
    expect(puts.at(-1)).toEqual({ path: 'sync.nodes', value: { kg: 'ABC', nu: null }, was: null });
    v.dispose();
  });

  it('a setting another program reads is only said saved', async () => {
    const v = await open();
    await tap(btn(row(v, 'wake_up.enabled'), 'Off'));
    expect(note(row(v, 'wake_up.enabled'))).toBe('Saved.');
    v.dispose();
  });
});

describe('named maps on the page', () => {
  const entryOf = (v, name) => v.el.all((e) => e.className === 'cfg-entry' && e.all((x) => x.tagName === 'summary' && x.text().startsWith(name)).length).at(-1);
  const ops = (el) => el.all((e) => e.className === 'cfg-ops').at(-1);
  const send = async (el) => { el.all((e) => e.tagName === 'form').at(-1).dispatchEvent(new Event('submit', { cancelable: true })); await flush(); };

  it('a field of an entry is saved by its segments; what decides who commands an agent is advanced and asks', async () => {
    const v = await open();
    const name = row(v, 'agents.e.name');
    name.all((e) => e.tagName === 'input')[0].value = 'Eve';
    await submit(name);
    expect(puts.at(-1)).toEqual({ path: ['agents', 'e', 'name'], value: 'Eve', was: 'E' });
    const who = row(v, 'agents.e.conversation_defaults.allowed_users');
    expect(entryOf(v, 'e').all((e) => e.className === 'cfg-adv')[0].all((e) => e === who)).toHaveLength(1);
    who.all((e) => e.tagName === 'textarea')[0].value = '2\n3';
    await submit(who);
    expect(puts).toHaveLength(1);
    await tap(btn(who, 'Change it'));
    expect(puts.at(-1)).toEqual({ path: ['agents', 'e', 'conversation_defaults', 'allowed_users'], value: ['2', '3'], was: true });
    expect(entryOf(v, 'e').all((e) => e.className === 'cfg-ops')).toEqual([]);
    v.dispose();
  });

  it('an engine is added, renamed and removed, each after a yes; a refusal stays by its form', async () => {
    const v = await open();
    const profile = entryOf(v, 'main');
    const add = profile.all((e) => e.className === 'cfg-ops' && e.all((x) => x.tagName === 'select').length)[0];
    add.all((e) => e.tagName === 'input')[0].value = 'spare';
    add.all((e) => e.tagName === 'select')[0].value = 'whisper-cli';
    await send(add);
    expect(entries).toEqual([]);
    await tap(btn(add, 'Yes, do it'));
    expect(entries.at(-1)).toEqual({ method: 'POST', body: { list: ['transcription_service', 'main'], name: 'spare', type: 'whisper-cli' } });
    const gpu = () => ops(entryOf(v, 'gpu'));
    gpu().all((e) => e.tagName === 'input')[0].value = 'box';
    await send(gpu());
    await tap(btn(gpu(), 'Yes, do it'));
    expect(entries.at(-1)).toEqual({ method: 'PATCH', body: { path: ['transcription_service', 'main', 'gpu'], name: 'box', confirm: true } });
    refuse = { status: 409, error: 'gpu is still named in main.fallback_order' };
    await tap(btn(gpu(), 'Remove'));
    await tap(btn(gpu(), 'Yes, do it'));
    expect(entries.at(-1)).toEqual({ method: 'DELETE', body: { path: ['transcription_service', 'main', 'gpu'], confirm: true } });
    expect(gpu().text()).toContain('still named in main.fallback_order');
    v.dispose();
  });
});

describe('what no description covers', () => {
  const leaf = (path, type, value, more = {}) => ({ path, key: String(path.at(-1)), type, label: { en: String(path.at(-1)), es: String(path.at(-1)) }, help: { en: '', es: '' }, other: true, set: value != null, value, restart: false, ...more });
  const secret = (path) => { const { value, ...rest } = leaf(path, 'text', 'x', { secret: true, confirm: true, warn: 'token' }); return rest; };
  const tree = () => [{ path: ['my_tool'], key: 'my_tool', type: 'map', kids: [
    leaf(['my_tool', 'on'], 'switch', true), leaf(['my_tool', 'none'], 'nothing', null), secret(['my_tool', 'api_key']),
    { path: ['my_tool', 'steps'], key: 'steps', type: 'items', kids: [{ path: ['my_tool', 'steps', 0], key: '1 · alpha', type: 'map', kids: [leaf(['my_tool', 'steps', 0, 'every'], 'number', 5, { item: 'sig1' })] }] },
    { path: ['my_tool', 'odd'], key: 'odd', type: 'byhand' },
  ] }];
  const serve = () => {
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (opts.method === 'PUT') {
        const body = JSON.parse(opts.body);
        puts.push(body);
        return json({ option: leaf(body.path, 'switch', body.value), other: tree(), pending, auto_restart: auto, applies: 'now' });
      }
      const r = await (await base(url, opts)).json();
      return json({ ...r, other: tree() });
    }));
  };

  it('is a last group with a control per value, blocks folding to any depth, found by the search', async () => {
    serve();
    const v = await open();
    const groups = v.el.all((e) => e.className === 'cfg-group card');
    expect(groups.at(-1).text()).toContain('Other options in the file');
    expect(groups.at(-1).text()).toContain('no description');
    expect(btn(row(v, 'my_tool.on'), 'On')).toBeTruthy();
    expect(row(v, 'my_tool.odd').text()).toContain('Edit it in the file.');
    expect(row(v, 'my_tool.api_key').text()).toContain('Set (not shown)');
    expect(btn(row(v, 'my_tool.api_key'), 'Clear')).toBeUndefined();
    const box = v.el.all((e) => e.tagName === 'input' && e.type === 'search')[0];
    box.value = 'steps.0.every';
    box.dispatchEvent(new Event('input'));
    expect(v.el.all((e) => e.className === 'cfg-opt' && !e.hidden)).toHaveLength(1);
    const shown = v.el.all((e) => e.className === 'cfg-entry' && !e.hidden);
    expect(shown.map((e) => e.open)).toEqual([true, true, true]);
    v.dispose();
  });

  it('saves with the list item it was read in; a secret asks first, saying what may happen', async () => {
    serve();
    const v = await open();
    const every = row(v, 'my_tool.steps.0.every');
    every.all((e) => e.tagName === 'input')[0].value = '9';
    await submit(every);
    expect(puts.at(-1)).toEqual({ path: ['my_tool', 'steps', 0, 'every'], value: 9, was: 5, item: 'sig1' });
    const none = row(v, 'my_tool.none');
    none.all((e) => e.tagName === 'input')[0].value = ' 7 ';
    await submit(none);
    expect(puts.at(-1)).toEqual({ path: ['my_tool', 'none'], value: '7', was: null });
    const key = row(v, 'my_tool.api_key');
    key.all((e) => e.tagName === 'input')[0].value = 'FAKE-new';
    await submit(key);
    expect(key.text()).toContain('A wrong secret disconnects');
    expect(puts).toHaveLength(2);
    await tap(btn(key, 'Change it'));
    expect(puts.at(-1)).toEqual({ path: ['my_tool', 'api_key'], value: 'FAKE-new', was: true });
    v.dispose();
  });
});
