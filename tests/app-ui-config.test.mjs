// app-ui-config.test.mjs — the Node settings page (src/bridges/app-ui/config.js) on a small fake DOM over the real
// catalogue's answers: groups and advanced folds, the search, a save and its result, the confirm before what can cut the
// operator off, the pending restart, secrets never offered, and Spanish.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GROUPS, OPTIONS } from '../config/config-catalog.mjs';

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
  const { choices, default: def, fallback, ...rest } = o;
  const out = { ...rest, choices: typeof choices === 'function' ? [] : choices, restart: o.path.startsWith('transcription'), set };
  return o.secret || o.personal ? out : { ...out, default: def, value: set ? value : def };
};
const IN_FILE = { 'dispatch.bot_quiet': false, 'transcription.server.token': true };
let store, puts, restarts, pending, refuse, auto;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  store = new Map(); puts = []; restarts = 0; pending = []; refuse = null; auto = false;
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '#/config', reload: vi.fn() });
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (url === '/app/node/restart') { restarts++; pending = []; return json({ restarting: true }, 202); }
    if (opts.method === 'PUT') {
      const body = JSON.parse(opts.body);
      puts.push(body);
      if (refuse) return json({ error: refuse.error }, refuse.status);
      const o = OPTIONS.find((x) => x.path === body.path);
      if (o.path.startsWith('transcription')) pending = ['transcription_service'];
      return json({ option: view(o, !body.unset, body.value), pending, auto_restart: auto, applies: pending.length ? 'restart' : 'now' });
    }
    return json({ node: 'n1', groups: GROUPS, options: OPTIONS.map((o) => view(o, o.path in IN_FILE, IN_FILE[o.path])), pending, auto_restart: auto });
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
    expect(v.el.all((e) => e.className === 'cfg-opt')).toHaveLength(OPTIONS.length);
    expect(v.el.all((e) => e.className === 'cfg-group card')).toHaveLength(GROUPS.length);
    const fold = v.el.all((e) => e.className === 'cfg-adv' && e.all((x) => x === row(v, 'dispatch.auto_paused')).length)[0];
    expect(fold.text()).toContain('can stop the node or cut you off');
    expect(row(v, 'dispatch.thinking_frame_ms').text()).toContain('default');
    expect(row(v, 'dispatch.bot_quiet').text()).toContain('Use the default (On)');
    expect(banner(v).hidden).toBe(true);
    v.dispose();
  });

  it('a secret or personal option only says set or not: no field', async () => {
    const v = await open();
    expect(row(v, 'transcription.server.token').text()).toContain('Set (not shown)');
    expect(row(v, 'user_name').text()).toContain('Not set');
    for (const p of ['transcription.server.token', 'user_name']) expect(row(v, p).all((e) => ['input', 'textarea', 'button', 'select'].includes(e.tagName)), p).toEqual([]);
    expect(row(v, 'node_name').all((e) => e.tagName === 'input')).toEqual([]);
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
    type('');
    expect(shown()).toBe(OPTIONS.length);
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
