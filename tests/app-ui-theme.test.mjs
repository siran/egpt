// app-ui-theme.test.mjs — the page's theme (src/bridges/app-ui/theme.js): where it is read from (the app, then localStorage, then
// the default), what is passed over, the text colour on an accent, system mode following the phone, setTheme and the app's
// egptThemeChanged applying live, and the Status row.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', textContent: '', innerHTML: '' });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() {}
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  text() { return [this.textContent, ...this.kids.map((k) => (k instanceof El ? k.text() : String(k)))].join(''); }
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

let store, native, root, dark, listeners;
beforeEach(() => {
  vi.resetModules();
  store = new Map(); native = undefined; dark = false; listeners = [];
  const vars = new Map();
  root = { dataset: {}, vars, style: { setProperty: (k, v) => vars.set(k, v), removeProperty: (k) => vars.delete(k) } };
  const win = new EventTarget();
  Object.defineProperty(win, 'egptNative', { get: () => native });
  win.matchMedia = () => ({ get matches() { return dark; }, addEventListener: (_, f) => listeners.push(f) });
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, documentElement: root, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload: vi.fn() });
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ node: 'n', you: { name: 'x', role: 'operator' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
});
afterEach(() => { vi.unstubAllGlobals(); });

const lib = () => import('../src/bridges/app-ui/theme.js');
const DEF = { mode: 'system', accent: '', accent2: '' };

describe('theme()', () => {
  it('the default with nothing set; the app wins over localStorage, which wins over the default', async () => {
    const { theme } = await lib();
    expect(theme()).toEqual(DEF);
    store.set('egpt-theme', JSON.stringify({ mode: 'dark', accent: '#0b7a7d' }));
    expect(theme()).toEqual({ ...DEF, mode: 'dark', accent: '#0b7a7d' });
    native = { theme: () => JSON.stringify({ mode: 'light', accent: '#D6336C', accent2: '#4f46e5' }) };
    expect(theme()).toEqual({ mode: 'light', accent: '#d6336c', accent2: '#4f46e5' });
    native = { theme: () => '' };   // the app has none set: the page's own
    expect(theme().mode).toBe('dark');
  });

  it('accents may be missing (the defaults); an invalid field is the default; no JSON object from a source falls to the next', async () => {
    const { theme } = await lib();
    native = { theme: () => '{"mode":"light"}' };
    expect(theme()).toEqual({ ...DEF, mode: 'light' });
    native = { theme: () => '{"accent":"#d6336c"}' };   // the app leaves out a system mode
    expect(theme()).toEqual({ ...DEF, accent: '#d6336c' });
    native = { theme: () => '{"mode":"neon","accent":"red","accent2":"#12345"}' };
    expect(theme()).toEqual(DEF);
    store.set('egpt-theme', '{"mode":"dark"}');
    native = { theme: () => 'not json' };
    expect(theme().mode).toBe('dark');
    native = { theme: () => '[1]' };
    expect(theme().mode).toBe('dark');
    native = { theme: () => { throw new Error('old app'); } };
    expect(theme().mode).toBe('dark');
    store.set('egpt-theme', '[1,2]');
    expect(theme()).toEqual(DEF);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    expect(theme()).toEqual(DEF);
  });

  it('"{}" from the app is a real all-default choice and does not fall to localStorage; "" with nothing said before and absent do', async () => {
    const { theme } = await lib();
    store.set('egpt-theme', '{"mode":"dark","accent":"#d6336c"}');
    native = { theme: () => '' };
    expect(theme()).toEqual({ ...DEF, mode: 'dark', accent: '#d6336c' });
    native = { theme: () => '{}' };
    expect(theme()).toEqual(DEF);
    native = { theme: () => '' };
    expect(theme(), 'what the app said last').toEqual(DEF);
    native = {};
    expect(theme().mode).toBe('dark');
    native = undefined;
    expect(theme().mode).toBe('dark');
  });
});

describe('the looks', () => {
  it('the app sends a coffee look beside light or dark; a look this page does not know falls back to that', async () => {
    const { theme } = await lib();
    native = { theme: () => '{"mode":"light","look":"french-toast"}' };
    expect(theme()).toEqual({ ...DEF, mode: 'french-toast' });
    native = { theme: () => '{"mode":"dark","look":"a-later-one"}' };
    expect(theme().mode).toBe('dark');
    native = undefined;
    store.set('egpt-theme', '{"mode":"vienna","own":1}');
    expect(theme().mode).toBe('vienna');
  });

  it('what an older page saved (the default colours spelled out) is the look\'s own; a blue picked now is kept', async () => {
    const { applyTheme, setTheme, theme } = await lib();
    store.set('egpt-theme', '{"mode":"dark","accent":"#2b67e8","accent2":"#e8742b"}');
    expect(theme()).toEqual({ ...DEF, mode: 'dark' });
    setTheme({ mode: 'italian' });
    expect(root.dataset.theme).toBe('italian');
    expect([...root.vars.keys()]).toEqual([]);
    setTheme({ accent: '#2b67e8' });
    expect(theme().accent).toBe('#2b67e8');
    expect(root.vars.get('--accent')).toBeDefined();
    setTheme({ accent: '' });
    expect(theme().accent).toBe('');
    expect([...root.vars.keys()]).toEqual([]);
    applyTheme();
  });

  const COFFEE = ['french-toast', 'arabic', 'vienna', 'italian'];
  const css = readFileSync(new URL('../src/bridges/app-ui/app.css', import.meta.url), 'utf8');
  const block = (sel) => Object.fromEntries([...`\n${css}`.split(`\n${sel} {`)[1].split('}')[0].matchAll(/(--[\w-]+): (#[0-9a-f]+)/g)]
    .map(([, k, v]) => [k, v.length === 4 ? `#${[...v.slice(1)].map((c) => c + c).join('')}` : v]));
  const colours = (name) => {
    const light = block(':root'), own = name === 'light' ? {} : block(`:root[data-theme="${name}"]`);
    const c = { ...light, ...own };
    c['--link'] = own['--link'] ?? c['--accent'];
    c['--mine-text'] = own['--mine-text'] ?? c['--text'];
    c['--mine-muted'] = own['--mine-muted'] ?? c['--muted'];
    c['--mine-code'] = own['--mine-code'] ?? c['--code'];
    return c;
  };

  it('every coffee look sets the same variables, and its swatch and colour-scheme match the stylesheet', async () => {
    const { LOOKS } = await lib();
    const keys = Object.keys(block(':root[data-theme="vienna"]')).sort();
    expect(Object.keys(block(':root')).filter((k) => !keys.includes(k))).toEqual([]);
    for (const name of COFFEE) expect(Object.keys(block(`:root[data-theme="${name}"]`)).sort()).toEqual(keys);
    for (const [name, look] of Object.entries(LOOKS)) {
      const c = colours(name);
      expect([name, c['--panel'], c['--accent']]).toEqual([name, look.panel, look.accent]);
      if (look.coffee) expect(c['--theirs']).toBe(look.theirs);
      if (name !== 'light') expect(css.split(`\n:root[data-theme="${name}"] {`)[1].split('}')[0]).toContain(`color-scheme: ${look.dark ? 'dark' : 'light'};`);
    }
  });

  it('contrast in all six: 4.5:1 for text, 3:1 for muted text and icons', async () => {
    const { contrast, LOOKS } = await lib();
    const TEXT = [['--text', ['--bg', '--panel', '--theirs', '--code']], ['--link', ['--bg', '--panel', '--theirs']], ['--accent-text', ['--accent']],
      ['--accent-2-text', ['--accent-2']], ['--ok', ['--ok-bg', '--panel']], ['--bad', ['--bad-bg', '--panel']], ['--mine-text', ['--mine', '--mine-code']]];
    const SOFT = [['--muted', ['--bg', '--panel', '--theirs', '--code']], ['--mine-muted', ['--mine', '--mine-code']], ['--accent', ['--panel', '--bg', '--code']],
      ['--accent-2', ['--panel']], ['--wa', ['--panel']], ['--tg', ['--panel']]];
    const low = [];
    for (const name of Object.keys(LOOKS)) {
      const c = colours(name);
      // Milk's and Night's own bubble is a tint under the ordinary text
      const fg = (k) => (!LOOKS[name].coffee && k === '--mine-text' ? '--text' : !LOOKS[name].coffee && k === '--mine-muted' ? '--muted' : !LOOKS[name].coffee && k === '--mine-code' ? '--code' : k);
      for (const [pairs, min] of [[TEXT, 4.5], [SOFT, 3]]) {
        for (const [f, bgs] of pairs) for (const b of bgs) {
          const got = contrast(c[fg(f)], c[fg(b)]);
          if (got < min) low.push(`${name} ${f} on ${b}: ${got.toFixed(2)} < ${min}`);
        }
      }
      if (process.env.THEME_REPORT) console.log(name, ...[['--text', '--panel'], ['--muted', '--panel'], ['--link', '--theirs'], ['--mine-text', '--mine'], ['--accent', '--panel']].map(([f, b]) => `${f}/${b} ${contrast(c[fg(f)], c[fg(b)]).toFixed(2)}`));
    }
    expect(low).toEqual([]);
  });

  it('a picked accent wins in a coffee look, nudged until it reads there', async () => {
    const { applyTheme, contrast, LOOKS } = await lib();
    for (const name of COFFEE) {
      for (const accent of ['#2b67e8', '#4f46e5', '#0b7a7d', '#23803f', '#b36b00', '#d9611a', '#d6336c', '#7c3aed', '#ffd400', '#001f5b']) {
        native = { theme: () => JSON.stringify({ look: name, accent, accent2: accent }) };
        applyTheme();
        const v = (k) => root.vars.get(k);
        expect(contrast(v('--accent'), LOOKS[name].panel)).toBeGreaterThanOrEqual(3);
        expect(contrast(v('--accent-2'), LOOKS[name].panel)).toBeGreaterThanOrEqual(3);
        expect(contrast(v('--link'), LOOKS[name].theirs)).toBeGreaterThanOrEqual(4.5);
        expect(v('--mine')).toBe(v('--accent'));
        expect(contrast(v('--mine-text'), v('--mine'))).toBeGreaterThanOrEqual(4.5);
        expect(contrast(v('--mine-text'), v('--mine-code'))).toBeGreaterThanOrEqual(4.5);
        expect(contrast(v('--mine-muted'), v('--mine'))).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('applyTheme()', () => {
  it('the default sets data-theme and leaves the stylesheet\'s own colours', async () => {
    const { applyTheme } = await lib();
    applyTheme();
    expect(root.dataset.theme).toBe('light');
    expect([...root.vars.keys()]).toEqual([]);
  });

  it('--accent-text is black on yellow and white on navy', async () => {
    const { applyTheme, textOn } = await lib();
    expect(textOn('#ffd400')).toBe('#000000');
    expect(textOn('#001f5b')).toBe('#ffffff');
    native = { theme: () => '{"mode":"light","accent":"#ffd400","accent2":"#001f5b"}' };
    applyTheme();
    expect(root.vars.get('--accent')).toBe('#ffd400');
    expect(root.vars.get('--accent-text')).toBe('#000000');
    expect(root.vars.get('--accent-2')).toBe('#001f5b');
    expect(root.vars.get('--accent-2-text')).toBe('#ffffff');
  });

  it('--mine is the accent mixed toward the background, lighter in light mode and darker in dark mode', async () => {
    const { applyTheme, contrast } = await lib();
    native = { theme: () => '{"mode":"light","accent":"#d6336c"}' };
    applyTheme();
    const light = root.vars.get('--mine');
    expect(light).toMatch(/^#[0-9a-f]{6}$/);
    expect(contrast(light, '#14161a')).toBeGreaterThan(10);   // the text on it
    native = { theme: () => '{"mode":"dark","accent":"#d6336c"}' };
    applyTheme();
    const darker = root.vars.get('--mine');
    expect(contrast(darker, '#e7e9ed')).toBeGreaterThan(7);
    expect(contrast(light, '#ffffff')).toBeLessThan(contrast(darker, '#ffffff'));
    expect(root.vars.get('--accent')).not.toBe('#d6336c');   // dark: lightened toward white
  });

  it('system follows the phone, and its changes while the page is open; a chosen look ignores it', async () => {
    const { applyTheme } = await lib();
    dark = true;
    applyTheme();
    expect(root.dataset.theme).toBe('dark');
    dark = false; listeners.forEach((f) => f());
    expect(root.dataset.theme).toBe('light');
    dark = true; listeners.forEach((f) => f());
    expect(root.dataset.theme).toBe('dark');
    native = { theme: () => '{"mode":"light"}' };
    applyTheme();
    expect(root.dataset.theme).toBe('light');
    expect(listeners).toHaveLength(1);   // one listener however often it runs
    listeners.forEach((f) => f());
    expect(root.dataset.theme).toBe('light');
  });

  it('an app that does not answer yet: the look it gave last time, and asked again when the page is loaded and shown', async () => {
    const { applyTheme } = await lib();
    native = { theme: () => '{"mode":"light","look":"french-toast"}' };
    applyTheme();
    native = { theme: () => '' };
    applyTheme();
    expect(root.dataset.theme).toBe('french-toast');
    native = { theme: () => '{"mode":"dark","look":"vienna"}' };
    window.dispatchEvent(new Event('load'));
    expect(root.dataset.theme).toBe('vienna');
    native = { theme: () => '{"mode":"light","look":"arabic"}' };
    window.dispatchEvent(new Event('egpt-shown'));
    expect(root.dataset.theme).toBe('arabic');
  });

  it('window.egptThemeChanged() reads egptNative.theme() again and applies it, no reload', async () => {
    const { applyTheme } = await lib();
    native = { theme: () => '{"mode":"light","accent":"#0b7a7d"}' };
    applyTheme();
    expect(root.dataset.theme).toBe('light');
    expect(root.vars.get('--accent')).toBe('#0b7a7d');
    native = { theme: () => '{"mode":"dark","accent":"#d6336c","accent2":"#23803f"}' };
    window.egptThemeChanged();
    expect(root.dataset.theme).toBe('dark');
    expect(root.vars.get('--accent')).not.toBe('#0b7a7d');
    expect(root.vars.get('--accent-2')).toBeDefined();
    native = { theme: () => '{}' };
    window.egptThemeChanged();
    expect(root.dataset.theme).toBe('light');
    expect([...root.vars.keys()]).toEqual([]);
    expect(location.reload).not.toHaveBeenCalled();
  });
});

describe('setTheme()', () => {
  it('saves to localStorage and applies live; a part keeps the rest; invalid is ignored', async () => {
    const { applyTheme, setTheme } = await lib();
    applyTheme();
    setTheme({ mode: 'dark' });
    expect(root.dataset.theme).toBe('dark');
    expect(JSON.parse(store.get('egpt-theme'))).toEqual({ mode: 'dark', own: 1 });
    setTheme({ accent: '#7c3aed' });
    expect(JSON.parse(store.get('egpt-theme'))).toMatchObject({ mode: 'dark', accent: '#7c3aed' });
    expect(root.vars.get('--accent-text')).toBeDefined();
    setTheme({ mode: 'bogus', accent: 'blue' });
    setTheme('nope');
    expect(JSON.parse(store.get('egpt-theme'))).toMatchObject({ mode: 'dark', accent: '#7c3aed' });
    expect(location.reload).not.toHaveBeenCalled();
  });
});

describe('the Status row', () => {
  const open = async () => {
    const { statusView } = await import('../src/bridges/app-ui/status.js');
    const v = statusView();
    await flush();
    return v;
  };
  const modes = (v) => v.el.all((e) => e.tagName === 'button' && e['data-mode']);
  const swatches = (v, color) => v.el.all((e) => e.tagName === 'button' && e.className.startsWith('swatch') && (color ? e['data-color'] === color : true));

  const pressed = (v) => modes(v).filter((b) => b['aria-pressed'] === 'true').map((b) => b['data-mode']);

  it('shows System and the six looks, each with its swatch, and 8 + automatic for each accent; the current choice is pressed', async () => {
    const v = await open();
    expect(modes(v).map((b) => b.text())).toEqual(['System', 'Milk', 'French toast', 'Arabic', 'Vienna', 'Italian', 'Night']);
    expect(modes(v).map((b) => b.kids[0].className)).toEqual(['look auto', ...Array(6).fill('look')]);
    expect(pressed(v)).toEqual(['system']);
    expect(swatches(v)).toHaveLength(2 * (8 + 1));
    expect(swatches(v).filter((b) => b['aria-pressed'] === 'true').map((b) => b['data-color'])).toEqual(['auto', 'auto']);
    v.dispose();
  });

  it('a tap saves and applies live, and the row shows the new choice; Spanish words', async () => {
    const { applyTheme } = await lib();
    applyTheme();
    const v = await open();
    modes(v).find((b) => b['data-mode'] === 'dark').dispatchEvent(new Event('click'));
    expect(root.dataset.theme).toBe('dark');
    expect(pressed(v)).toEqual(['dark']);
    swatches(v, '#0b7a7d')[0].dispatchEvent(new Event('click'));   // the first is the accent row
    swatches(v, '#b36b00')[1].dispatchEvent(new Event('click'));   // the second row
    expect(JSON.parse(store.get('egpt-theme'))).toEqual({ mode: 'dark', accent: '#0b7a7d', accent2: '#b36b00', own: 1 });
    expect(swatches(v).filter((b) => b['aria-pressed'] === 'true').map((b) => b['data-color'])).toEqual(['#0b7a7d', '#b36b00']);
    swatches(v, 'auto')[1].dispatchEvent(new Event('click'));
    expect(JSON.parse(store.get('egpt-theme'))).toEqual({ mode: 'dark', accent: '#0b7a7d', own: 1 });
    v.dispose();
    store.set('egpt-lang', 'es');
    vi.resetModules();
    const w = await open();
    expect(modes(w).map((b) => b.text())).toEqual(['Sistema', 'Leche', 'Tostada francesa', 'Árabe', 'Viena', 'Italiano', 'Noche']);
    w.dispose();
  });

  const rowsOf = (v) => v.el.all((e) => e.tagName === 'dt').map((e) => e.text());

  it('in a plain browser both rows are there', async () => {
    const v = await open();
    expect(rowsOf(v)).toEqual(expect.arrayContaining(['Language', 'Theme']));
    v.dispose();
  });

  it('inside the app, egptNative.theme / .lang hide their own row', async () => {
    native = { theme: () => '', lang: () => 'en' };
    const v = await open();
    expect(rowsOf(v)).not.toContain('Language');
    expect(rowsOf(v)).not.toContain('Theme');
    expect(modes(v)).toHaveLength(0);
    v.dispose();
  });

  it('each row hides on its own function only', async () => {
    native = { theme: () => '' };
    const v = await open();
    expect(rowsOf(v)).toContain('Language');
    expect(rowsOf(v)).not.toContain('Theme');
    v.dispose();
    vi.resetModules();
    native = { lang: () => 'en' };
    const w = await open();
    expect(rowsOf(w)).not.toContain('Language');
    expect(rowsOf(w)).toContain('Theme');
    w.dispose();
  });
});
