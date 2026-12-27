// app-ui-i18n.test.mjs — the web UI's language (src/bridges/app-ui/i18n.js): lang() (the app's egptNative.lang, else the page's own
// localStorage choice, else the phone's navigator.language, else English), t() with interpolation and the 1 / many plural, the
// dictionary that has an entry for every literal given to t() in the page's files, and one real view in both languages.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openMenu } from './app-ui-menu.helper.mjs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = fileURLToPath(new URL('../src/bridges/app-ui/', import.meta.url));

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0 });
    this.classList = { contains: (c) => this.className.split(' ').includes(c), add() {}, remove() {}, toggle() {} };
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  focus() {}
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() {}
  all(p, out = []) { for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); } return out; }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
}
const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

let store, native, nav, reload;
beforeEach(() => {
  vi.resetModules();
  store = new Map(); native = undefined; nav = 'en-US'; reload = vi.fn();
  const win = new EventTarget();
  Object.defineProperty(win, 'egptNative', { get: () => native });
  const ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload });
  vi.stubGlobal('navigator', { get language() { return nav; } });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url) => json(url === '/app/status' ? { you: { name: 'x', role: 'operator' } } : [])));
});
afterEach(() => { vi.unstubAllGlobals(); });

const lib = () => import('../src/bridges/app-ui/i18n.js');

describe('lang()', () => {
  it('English with nothing set and an English phone; Spanish when the phone is Spanish; English for any other', async () => {
    const { lang } = await lib();
    expect(lang()).toBe('en');
    nav = 'es-ES'; expect(lang()).toBe('es');
    nav = 'es'; expect(lang()).toBe('es');
    nav = 'fr-FR'; expect(lang()).toBe('en');
    nav = undefined; expect(lang()).toBe('en');
  });

  it('the app (egptNative.lang) wins over the page\'s own choice, which wins over the phone; anything but es / en is passed over', async () => {
    const { lang } = await lib();
    nav = 'es-ES';
    store.set('egpt-lang', 'en');
    expect(lang()).toBe('en');
    native = { lang: () => 'es' };
    expect(lang()).toBe('es');
    native = { lang: () => 'en' };
    store.set('egpt-lang', 'es');
    expect(lang()).toBe('en');
    native = { lang: () => 'fr' };
    expect(lang()).toBe('es');   // the page's choice
    native = { lang: () => { throw new Error('old app'); } };
    store.set('egpt-lang', 'de');
    expect(lang()).toBe('es');   // the phone
    native = {};
    expect(lang()).toBe('es');
  });

  it('a blocked localStorage falls to the phone; setLang writes the choice and reloads', async () => {
    const { lang, setLang } = await lib();
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    expect(lang()).toBe('en');
    vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) });
    setLang('es');
    expect(store.get('egpt-lang')).toBe('es');
    expect(reload).toHaveBeenCalledTimes(1);
    setLang('fr');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(lang()).toBe('es');
  });
});

describe('t()', () => {
  it('the English key itself in English and for an entry that is missing; Spanish from the dictionary', async () => {
    const { t } = await lib();
    expect(t('New chat')).toBe('New chat');
    store.set('egpt-lang', 'es');
    expect(t('New chat')).toBe('Nuevo chat');
    expect(t('Not in the dictionary')).toBe('Not in the dictionary');
  });

  it('{vars} are filled, numbers as the language writes them; an unknown {var} stays; the 1 / many plural of the Saved tile', async () => {
    const { t } = await lib();
    expect(t('{n} messages', { n: 1234 })).toBe('1,234 messages');
    expect(t('Updated {time}', { time: '10:00' })).toBe('Updated 10:00');
    expect(t('Updated {time}', {})).toBe('Updated {time}');
    store.set('egpt-lang', 'es');
    expect(t('{n} messages', { n: 3 })).toBe('3 mensajes');
    expect(t('1 message')).toBe('1 mensaje');
    expect(t('Updated {time}', { time: '10:00' })).toBe('Actualizado a las 10:00');
    const { savedTile } = await import('../src/bridges/app-ui/saved.js');
    const sub = (n) => savedTile(n).title;
    expect([sub(1), sub(2)]).toEqual(['1 mensaje', '2 mensajes']);
    store.set('egpt-lang', 'en');
    expect([sub(1), sub(2)]).toEqual(['1 message', '2 messages']);
  });

  it('dates follow the language: Hoy / Today, and the weekday and month of that language', async () => {
    const { dayLabel, whenShort } = await import('../src/bridges/app-ui/dom.js');
    expect(dayLabel(Date.now())).toBe('Today');
    const old = Date.UTC(2020, 2, 4, 12);
    expect(dayLabel(old)).toMatch(/Wed/);
    expect(whenShort(old)).toMatch(/Mar/);
    store.set('egpt-lang', 'es');
    expect(dayLabel(Date.now())).toBe('Hoy');
    expect(dayLabel(old)).toMatch(/mié/);
    expect(whenShort(old)).toMatch(/mar/);
  });
});

describe('the dictionary', () => {
  it('every literal given to t() in the page\'s files has a Spanish entry, and every entry is used', async () => {
    const { ES } = await lib();
    const used = new Set(), where = new Map();
    for (const f of (await readdir(UI)).filter((n) => n.endsWith('.js') && n !== 'i18n.js')) {
      const src = await readFile(join(UI, f), 'utf8');
      for (const m of src.matchAll(/(?<![\w$.])t\(\s*'((?:[^'\\\n]|\\.)*)'/g)) {
        const key = m[1].replace(/\\(.)/g, '$1');
        used.add(key);
        where.set(key, f);
      }
    }
    expect(used.size).toBeGreaterThan(150);   // the scan finds them
    expect([...used].filter((k) => !Object.hasOwn(ES, k)).map((k) => `${where.get(k)}: ${k}`)).toEqual([]);
    expect(Object.keys(ES).filter((k) => !used.has(k))).toEqual([]);
    // a {var} of the key is in its Spanish text too, and no other
    const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    expect(Object.entries(ES).filter(([k, v]) => vars(k) !== vars(v)).map(([k]) => k)).toEqual([]);
  });
});

describe('a real view in both languages', () => {
  it('the chats list: Buscar / Nuevo chat / Servidores / Trabajos in Spanish, the English words in English', async () => {
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    const words = async (lang) => {
      store.set('egpt-lang', lang);
      const v = chatsView();
      await flush();
      const out = { buttons: openMenu(v).map((b) => b.kids[0].text()), fab: v.el.all((e) => e.className === 'fab')[0]['aria-label'], placeholder: v.el.all((e) => e.tagName === 'input')[0].placeholder, empty: v.el.text() };
      v.dispose();
      return out;
    };
    const es = await words('es'), en = await words('en');
    expect([...es.buttons, es.fab]).toEqual(expect.arrayContaining(['Trabajos', 'Servidores', 'Nuevo chat']));
    expect(es.placeholder).toBe('Buscar');
    expect(es.empty).toContain('Aún no hay chats.');
    expect([...en.buttons, en.fab]).toEqual(expect.arrayContaining(['Work', 'Nodes', 'New chat']));
    expect(en.placeholder).toBe('Search chats');
    expect(en.empty).toContain('No chats yet.');
  });

  it('the status page has the language row, Español / English, and a tap sets it', async () => {
    store.set('egpt-lang', 'es');
    const { statusView } = await import('../src/bridges/app-ui/status.js');
    const v = statusView();
    await flush();
    const dt = v.el.all((e) => e.tagName === 'dt').map((e) => e.text());
    expect(dt).toContain('Idioma');
    const btns = v.el.all((e) => e.tagName === 'button' && ['Español', 'English'].includes(e.text()));
    expect(btns.map((b) => b['aria-pressed'])).toEqual(['true', 'false']);
    btns[1].dispatchEvent(new Event('click'));
    expect(store.get('egpt-lang')).toBe('en');
    expect(reload).toHaveBeenCalled();
    v.dispose();
  });
});
