// app-ui-config-files.test.mjs — the file editor page (src/bridges/app-ui/config-files.js) on a small fake DOM: the two
// files, a save, an error by line, a changed file with the typed text kept, versions, leaving, and Spanish.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, disabled: false, className: '', textContent: '', innerHTML: '', scrollTop: 0, selected: null });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  getAttribute(k) { return this[k] ?? null; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() {}
  focus() {}
  setSelectionRange(a, b) { this.selected = [a, b]; }
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

const file = (name, text, more = {}) => ({ name, text, hash: 'h1', backups: [], returned: null, ...(name === 'config' ? { pending: [], auto_restart: false } : {}), ...more });
let files, puts, answer, nav;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  nav = 'en-US'; puts = []; answer = null;
  files = { config: file('config', 'node_name: kg\ntoken: <hidden abc123>\n'), conversations: file('conversations', 'contacts: {}\n') };
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '#/config/advanced' });
  vi.stubGlobal('navigator', { get language() { return nav; } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/app/config') return json({ pending: [] });
    if (opts.method === 'PUT' || opts.method === 'POST') {
      const body = JSON.parse(opts.body ?? '{}');
      puts.push({ path: u.pathname, ...body });
      if (answer) return json(...answer);
      return json((files[body.name] = file(body.name, body.text ?? 'restored: 1\n', { hash: 'h2' })));
    }
    const version = u.searchParams.get('version');
    return json(version ? { name: 'config', version, text: 'old: 1\n' } : files[u.searchParams.get('name')]);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const open = async () => {
  const { configFilesView } = await import('../src/bridges/app-ui/config-files.js');
  const v = configFilesView();
  await flush();
  return v;
};
const the = (v, p) => v.el.all(p)[0];
const area = (v) => the(v, (e) => e.className === 'cfgf-text');
const btn = (v, k) => the(v, (e) => e.tagName === 'button' && e['data-k'] === k);
const note = (v) => the(v, (e) => e.className.startsWith('cfg-note'));
const tap = async (b) => { b.dispatchEvent(new Event('click')); await flush(); };
const type = (v, text) => { area(v).value = text; area(v).dispatchEvent(new Event('input')); };
const ctrlS = async () => { const e = Object.assign(new Event('keydown', { cancelable: true }), { key: 's', ctrlKey: true }); window.dispatchEvent(e); await flush(); return e; };

describe('the file editor', () => {
  it('shows config.yaml with its line numbers, marks what is unsaved, and saves it with Ctrl+S', async () => {
    const v = await open();
    expect(area(v).value).toBe(files.config.text);
    expect(the(v, (e) => e.className === 'cfgf-nums').textContent).toBe('1\n2\n3');
    expect(btn(v, 'save').disabled).toBe(true);
    type(v, 'node_name: nu\n');
    expect(btn(v, 'config').text()).toContain('•');
    expect(btn(v, 'save').disabled).toBe(false);
    expect((await ctrlS()).defaultPrevented).toBe(true);
    expect(puts).toEqual([{ path: '/app/config/file', name: 'config', text: 'node_name: nu\n', hash: 'h1' }]);
    expect(note(v).text()).toBe('Saved. It applies now.');
    expect(btn(v, 'config').text()).not.toContain('•');
    v.dispose();
  });

  it('each tab keeps its own typed text', async () => {
    const v = await open();
    type(v, 'mine: 1\n');
    await tap(btn(v, 'conversations'));
    expect(area(v).value).toBe('contacts: {}\n');
    await tap(btn(v, 'config'));
    expect(area(v).value).toBe('mine: 1\n');
    v.dispose();
  });

  it('a refused text stays, says what and selects its line', async () => {
    const v = await open();
    type(v, 'a: 1\nb: [\nc: 3\n');
    answer = [{ error: 'YAML: it does not parse', line: 2 }, 400];
    await tap(btn(v, 'save'));
    expect(note(v).text()).toBe('Not saved, line 2: YAML: it does not parse');
    expect(area(v).selected).toEqual([5, 9]);
    expect(area(v).value).toBe('a: 1\nb: [\nc: 3\n');
    v.dispose();
  });

  it('a file changed on the node: the typed text is kept, and stays to copy after loading the current one', async () => {
    const v = await open();
    type(v, 'mine: 1\n');
    answer = [{ error: 'the file changed', text: 'theirs: 2\n', hash: 'h9' }, 409];
    await tap(btn(v, 'save'));
    expect(v.el.text()).toContain('the file changed on the node');
    expect(area(v).value).toBe('mine: 1\n');
    await tap(btn(v, 'current'));
    expect(area(v).value).toBe('theirs: 2\n');
    expect(the(v, (e) => e.className === 'cfgf-copy').value).toBe('mine: 1\n');
    answer = null;
    type(v, 'theirs: 3\n');
    await tap(btn(v, 'save'));
    expect(puts.at(-1)).toMatchObject({ text: 'theirs: 3\n', hash: 'h9' });
    v.dispose();
  });

  it('previous versions are listed, viewed and restored after a question', async () => {
    files.config.backups = [{ id: '20200101T101010', at: '2020-01-01T10:10:10' }];
    const v = await open();
    await tap(btn(v, 'versions'));
    await tap(btn(v, 'view:20200101T101010'));
    expect(the(v, (e) => e.className === 'cfgf-copy').value).toBe('old: 1\n');
    await tap(btn(v, 'restore:20200101T101010'));
    expect(puts).toEqual([]);
    expect(v.el.text()).toContain('Restore the version of');
    await tap(btn(v, 'yes'));
    expect(puts).toEqual([{ path: '/app/config/file/restore', name: 'config', id: '20200101T101010', hash: 'h1' }]);
    expect(area(v).value).toBe('restored: 1\n');
    expect(note(v).text()).toContain('Restored.');
    v.dispose();
  });

  it('a change that waits offers the restart; a return by the node is said', async () => {
    files.config.pending = ['node_name'];
    files.config.returned = { at: '2020-01-01T00:00:00Z', kept: 'config.yaml.rejected-1' };
    const v = await open();
    expect(the(v, (e) => e.className === 'cfg-pending').hidden).toBe(false);
    expect(btn(v, 'ask').text()).toBe('Restart');
    expect(v.el.text()).toContain('config.yaml.rejected-1');
    v.dispose();
  });

  it('a file that does not parse shows its line and the versions, no editor', async () => {
    files.config = file('config', null, { broken: { error: 'YAML: it does not parse', line: 7 }, backups: [{ id: '20200101T101010', at: '2020-01-01T10:10:10' }] });
    const v = await open();
    expect(v.el.text()).toContain('line 7');
    expect(the(v, (e) => e.className === 'cfgf-code').hidden).toBe(true);
    expect(btn(v, 'restore:20200101T101010')).toBeTruthy();
    v.dispose();
  });

  it('leaving with unsaved text asks first; the text outlives the page until it is dropped', async () => {
    let v = await open();
    expect(v.back()).toBe(false);
    type(v, 'mine: 1\n');
    expect(v.back()).toBe(true);
    expect(v.el.text()).toContain('Leave without saving?');
    await tap(btn(v, 'stay'));
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    v.dispose();
    const { configFilesView } = await import('../src/bridges/app-ui/config-files.js');
    v = configFilesView(); await flush();
    expect(area(v).value).toBe('mine: 1\n');
    v.back();
    await tap(btn(v, 'leave'));
    expect(location.hash).toBe('#/config');
    v.dispose();
    v = configFilesView(); await flush();
    expect(area(v).value).toBe(files.config.text);
    v.dispose();
  });

  it('in Spanish', async () => {
    nav = 'es';
    const v = await open();
    expect(v.el.text()).toContain('Avanzado: editar los archivos');
    expect(v.el.text()).toContain('Versiones anteriores');
    v.dispose();
  });
});
