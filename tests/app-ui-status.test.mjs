// app-ui-status.test.mjs — the Status page's Server card (src/bridges/app-ui/status.js) on a small fake DOM: an operator's
// disk / memory / node memory / load / last upgrade / waiting update (missing fields not shown, none: no card, a guest: no card),
// and Restart: confirmed in the page, POST /app/node/restart {confirm: true}, "restarting" until /app/status answers again.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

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
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const GB = 2 ** 30;

const SERVER = {
  disk: { free_bytes: 40 * GB, total_bytes: 100 * GB },
  memory: { free_bytes: 3 * GB, total_bytes: 8 * GB },
  process: { rss_bytes: 200 * 2 ** 20, heap_used_bytes: 50 * 2 ** 20 },
  load: [0.5, 0.25, 0.125],
  last_upgrade: { at: '2020-03-04T12:00:00.000Z', from: 'aaaa111', to: 'bbbb222', kind: 'upgrade' },
  update: { waiting: true, behind: 3, to: 'cccc333' },
};
let store, status, posts, ids, down, refuse;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  store = new Map(); posts = []; down = false; refuse = false;
  status = { node: 'n1', uptime_s: 1000, you: { name: 'x', role: 'operator' }, server: SERVER };
  ids = { error: new El('div'), disconnected: new El('button') };
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload: vi.fn() });
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (opts.method === 'POST') { posts.push({ url, opts }); return refuse ? json({ error: 'confirm needed' }, 400) : json({ restarting: true }, 202); }
    if (down) throw new TypeError('fetch failed');
    return json(status);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const open = async () => {
  const { statusView } = await import('../src/bridges/app-ui/status.js');
  const v = statusView();
  await flush();
  return v;
};
const serverCard = (v) => v.el.all((e) => e.className === 'card server' && e.all((x) => x.tagName === 'h2').some((h) => ['Resources', 'Recursos'].includes(h.text())))[0];
const btn = (v, label) => v.el.all((e) => e.tagName === 'button' && e.text() === label)[0];
const rows = (card) => Object.fromEntries(card.all((e) => e.tagName === 'dt').map((dt) => [dt.text(), dt.parentNode.kids[dt.parentNode.kids.indexOf(dt) + 1].text()]));
const tap = async (b) => { b.dispatchEvent(new Event('click')); await flush(); };

describe('the Server card', () => {
  it('an operator sees disk and memory as used of total with a bar, node memory, load, the last upgrade and the waiting update', async () => {
    const v = await open();
    const card = serverCard(v);
    expect(rows(card)).toMatchObject({
      Disk: '60 GB of 100 GB', Memory: '5.0 GB of 8.0 GB', 'Node memory': '200 MB (heap 50 MB)', Load: '0.50 · 0.25 · 0.13',
    });
    expect(rows(card)['Last upgrade']).toMatch(/^.+ · aaaa111 → bbbb222$/);
    expect(card.text()).toContain('Update waiting: 3 commits');
    const fills = card.all((e) => e.className === 'meter-fill').map((e) => e.style.cssText);
    expect(fills).toEqual(['width:60%', 'width:62.5%']);
    v.dispose();
  });

  it('one commit is singular; waiting without a count just says so; update.waiting false says nothing', async () => {
    status.server = { ...SERVER, update: { waiting: true, behind: 1 } };
    let v = await open();
    expect(serverCard(v).text()).toContain('Update waiting: 1 commit');
    expect(serverCard(v).text()).not.toContain('commits');
    v.dispose();
    status.server = { ...SERVER, update: { waiting: true } };
    v = await open();
    expect(serverCard(v).text()).toContain('Update waiting');
    expect(serverCard(v).text()).not.toContain(':');
    v.dispose();
    status.server = { ...SERVER, update: { waiting: false } };
    v = await open();
    expect(serverCard(v).text()).not.toContain('Update waiting');
    v.dispose();
  });

  it('a field the node left out is not shown, and no card without server or for a guest', async () => {
    status.server = { memory: SERVER.memory };
    let v = await open();
    expect(Object.keys(rows(serverCard(v)))).toEqual(expect.arrayContaining(['Memory']));
    expect(Object.keys(rows(serverCard(v)))).not.toEqual(expect.arrayContaining(['Disk', 'Load', 'Last upgrade', 'Node memory']));
    v.dispose();
    delete status.server;
    v = await open();
    expect(serverCard(v)).toBeUndefined();
    expect(btn(v, 'Restart')).toBeUndefined();
    v.dispose();
    status.server = SERVER; status.you.role = 'guest';
    v = await open();
    expect(serverCard(v)).toBeUndefined();
    v.dispose();
  });

  it('Spanish: the words, the numbers (5,0 GB) and the plural', async () => {
    store.set('egpt-lang', 'es');
    const v = await open();
    const r = rows(serverCard(v));
    expect(r).toMatchObject({ Disco: '60 GB de 100 GB', Memoria: '5,0 GB de 8,0 GB', 'Memoria del nodo': '200 MB (heap 50 MB)', Carga: '0,50 · 0,25 · 0,13' });
    expect(Object.keys(r)).toContain('Última actualización');
    expect(serverCard(v).text()).toContain('Actualización pendiente: 3 commits');
    expect(btn(v, 'Reiniciar')).toBeDefined();
    v.dispose();
  });

  it('touch targets: the card\'s buttons are at least 44px tall, the bar is thin', async () => {
    const css = await readFile(fileURLToPath(new URL('../src/bridges/app-ui/app.css', import.meta.url)), 'utf8');
    expect(css).toMatch(/\.server \.btn\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.meter\s*\{[^}]*height:\s*\d+px/);
  });
});

describe('Restart', () => {
  it('a tap only asks (the node waits for running replies, back in about a minute); Cancel puts it away; nothing is sent', async () => {
    const v = await open();
    await tap(btn(v, 'Restart'));
    expect(serverCard(v).text()).toContain('waits for running replies');
    expect(serverCard(v).text()).toContain('about a minute');
    await tap(btn(v, 'Cancel'));
    expect(serverCard(v).text()).not.toContain('waits for running replies');
    expect(btn(v, 'Restart')).toBeDefined();
    expect(posts).toEqual([]);
    v.dispose();
  });

  it('confirming POSTs {confirm: true}, says restarting, polls quietly while the node is down, and refreshes when it is back', async () => {
    const v = await open();
    await tap(btn(v, 'Restart'));
    await tap(btn(v, 'Restart'));   // the confirm button
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/app/node/restart');
    expect(JSON.parse(posts[0].opts.body)).toEqual({ confirm: true });
    expect(posts[0].opts.headers['X-Egpt-App']).toBe('1');
    expect(serverCard(v).text()).toContain('Restarting');
    expect(btn(v, 'Restart')).toBeUndefined();

    // still up, same run: still restarting
    await vi.advanceTimersByTimeAsync(3000); await flush();
    expect(serverCard(v).text()).toContain('Restarting');
    // down: lost connection is expected, no error shown
    down = true;
    await vi.advanceTimersByTimeAsync(3000); await flush();
    expect(ids.error.textContent).toBe('');
    expect(serverCard(v).text()).toContain('Restarting');
    // back
    down = false; status = { ...status, uptime_s: 5 };
    await vi.advanceTimersByTimeAsync(3000); await flush();
    expect(serverCard(v).text()).not.toContain('Restarting');
    expect(btn(v, 'Restart')).toBeDefined();
    expect(ids.error.textContent).toBe('');
    v.dispose();
  });

  it('a node that came back before the page saw it down is told by its uptime starting over', async () => {
    const v = await open();
    await tap(btn(v, 'Restart'));
    await tap(btn(v, 'Restart'));
    status = { ...status, uptime_s: 3 };
    await vi.advanceTimersByTimeAsync(3000); await flush();
    expect(serverCard(v).text()).not.toContain('Restarting');
    v.dispose();
  });

  it('a 4xx shows the error and the button comes back', async () => {
    refuse = true;
    const v = await open();
    await tap(btn(v, 'Restart'));
    await tap(btn(v, 'Restart'));
    expect(ids.error.textContent).toMatch(/400/);
    expect(serverCard(v).text()).not.toContain('Restarting');
    expect(btn(v, 'Restart')).toBeDefined();
    v.dispose();
  });

  it('after 5 minutes without an answer it stops polling and says so; Check again looks once more, then stops again', async () => {
    const v = await open();
    await tap(btn(v, 'Restart'));
    await tap(btn(v, 'Restart'));
    down = true;
    await vi.advanceTimersByTimeAsync(4 * 60_000); await flush();
    expect(serverCard(v).text()).toContain('Restarting');
    await vi.advanceTimersByTimeAsync(61_000); await flush();
    expect(serverCard(v).text()).toContain('has not answered yet');
    expect(serverCard(v).text()).toContain('eGPT Logs');
    expect(ids.error.textContent).toBe('');
    const calls = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000); await flush();
    expect(fetch.mock.calls.length - calls).toBeLessThanOrEqual(2);   // only the page's 30 s refresh, not the 3 s polling
    // one more look: still silent → stalled again, one request only
    const before = fetch.mock.calls.length;
    await tap(btn(v, 'Check again'));
    expect(fetch.mock.calls.length).toBe(before + 1);
    expect(serverCard(v).text()).toContain('has not answered yet');
    await vi.advanceTimersByTimeAsync(60_000); await flush();
    expect(fetch.mock.calls.length - before).toBeLessThanOrEqual(3);
    // back: Check again finds it
    down = false; status = { ...status, uptime_s: 5 };
    await tap(btn(v, 'Check again'));
    expect(serverCard(v).text()).not.toContain('has not answered');
    expect(btn(v, 'Restart')).toBeDefined();
    v.dispose();
  });

  it('Spanish: the stalled text and button', async () => {
    store.set('egpt-lang', 'es');
    const v = await open();
    await tap(btn(v, 'Reiniciar'));
    await tap(btn(v, 'Reiniciar'));
    down = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 3000); await flush();
    expect(serverCard(v).text()).toContain('El nodo aún no ha respondido');
    expect(btn(v, 'Comprobar de nuevo')).toBeDefined();
    v.dispose();
  });

  it('leaving the page stops the polling', async () => {
    const v = await open();
    await tap(btn(v, 'Restart'));
    await tap(btn(v, 'Restart'));
    v.dispose();
    const calls = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000); await flush();
    expect(fetch.mock.calls.length).toBe(calls);
  });
});
