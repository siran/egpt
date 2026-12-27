// app-ui-header.test.mjs — the app's node selector in the web UI, on a small fake DOM: the chats list's top row is the search
// and ⋮, with no node name or title; the page tells the app once per load (headerHasNode(true)) that it has the selector; an
// app that cannot merge the nodes' lists keeps its way to another node in ⋮; Work, Pending and Today keep the node's name.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { menuItem, openMenu, said } from './app-ui-menu.helper.mjs';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0 });
    this.classList = { contains: (c) => this.className.split(' ').includes(c), add() {}, remove() {}, toggle() {} };
  }
  focus() {}
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  append(...k) { for (const x of k) if (x instanceof El) x.parentNode = this; this.kids.push(...k); }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); }
  all(p, out = []) {
    for (const k of this.kids) if (k instanceof El) { if (p(k)) out.push(k); k.all(p, out); }
    return out;
  }
  find(p) { return this.all(p)[0] ?? null; }
  text() { if (this.tagName === 'svg') return `[${this['data-icon']}]`; return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
}

const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
let win, native;
const node = vi.fn(async (url) => json(url === '/app/status' ? { you: { name: 'x', role: 'operator' } } : []));

beforeEach(() => {
  vi.resetModules();
  native = { pickNode: vi.fn(), headerHasNode: vi.fn(), nodeName: () => 'kg', nodeCount: () => 2 };
  const ids = { error: new El('div'), disconnected: new El('button') };
  win = Object.assign(new EventTarget(), { egptNative: native });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), getElementById: (id) => ids[id] }));
  vi.stubGlobal('location', { hash: '', reload: vi.fn(), assign: vi.fn() });
  vi.stubGlobal('fetch', node);
  vi.stubGlobal('EventSource', class { close() {} });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function show() {
  const { chatsView } = await import('../src/bridges/app-ui/chats.js');
  const v = chatsView();
  await flush();
  const bar = v.el.find((e) => e.tagName === 'header');
  const labels = () => openMenu(v).map((b) => b.kids[0].text());
  return { v, bar, labels };
}

describe('the chats list\'s top row and the app\'s node selector', () => {
  it('the search and ⋮ alone: no node name, no title, no other button; the app is told once that the page has the selector', async () => {
    const { v, bar } = await show();
    expect(bar.find((e) => e.tagName === 'h1')).toBeNull();
    expect(bar.text()).not.toContain('kg');
    expect(bar.all((e) => e.tagName === 'a')).toEqual([]);
    expect(native.headerHasNode.mock.calls).toEqual([[true]]);
    v.dispose();
  });

  it('an app that cannot merge the lists (no nodeRead): ⋮ keeps the way to another node; Nodes names this one', async () => {
    const { v, labels } = await show();
    expect(labels()).toContain('Switch node');
    expect(said(menuItem(v, 'Nodes'))).toBe('kg');
    menuItem(v, 'Switch node').dispatchEvent(new Event('click'));
    expect(native.pickNode).toHaveBeenCalledTimes(1);
    v.dispose();
  });

  it.each([
    ['one node', () => { native.nodeCount = () => 1; }],
    ['no node count', () => { delete native.nodeCount; }],
    ['an app that merges them', () => { native.nodeRead = vi.fn(); native.openChat = vi.fn(); }],
    ['a browser', () => { win.egptNative = undefined; }],
  ])('%s: no Switch node', async (_, set) => {
    set();
    const { v, labels } = await show();
    expect(labels()).toContain('Nodes');
    expect(labels()).not.toContain('Switch node');
    v.dispose();
  });

  it('headerHasNode once per page load: the list built again (back from a chat) tells nothing more; a fresh page tells again', async () => {
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    for (let i = 0; i < 3; i++) { chatsView().dispose(); await flush(); }
    expect(native.headerHasNode).toHaveBeenCalledTimes(1);
    vi.resetModules();
    (await show()).v.dispose();
    expect(native.headerHasNode).toHaveBeenCalledTimes(2);
  });

  it('told again once the page has loaded: an app that forgot it at the page\'s start shows no second selector', async () => {
    const { v } = await show();
    let shown = true;
    native.headerHasNode.mockImplementation((on) => { shown = !on; });
    win.dispatchEvent(new Event('load'));
    expect(shown).toBe(false);
    v.dispose();
  });

  it('an older app (no pickNode): headerHasNode never called', async () => {
    delete native.pickNode;
    (await show()).v.dispose();
    expect(native.headerHasNode).not.toHaveBeenCalled();
  });

  it.each([['Pending', 'work.js', 'pendingView'], ['Today', 'today.js', 'todayView'], ['Work', 'work.js', 'nodeWorkView']])('%s keeps the node\'s name as its title, a button for the node list', async (_, file, view) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const v = (await import(`../src/bridges/app-ui/${file}`))[view]();
    const pick = v.el.find((e) => e.tagName === 'h1').find((e) => e.className === 'node');
    pick.dispatchEvent(new Event('click'));
    expect(native.pickNode).toHaveBeenCalledTimes(1);
    v.dispose();
    vi.useRealTimers();
  });
});
