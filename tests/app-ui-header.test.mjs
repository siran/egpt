// app-ui-header.test.mjs — the node selector in the chats list's own header (src/bridges/app-ui/chats.js), on a small fake
// DOM: with the app's egptNative (pickNode, nodeName, nodeCount) the header starts with the node's name — a button for the
// node list when there are several, the bare name with one — and tells the app once per page load (headerHasNode(true));
// without them (a browser, an older app, a document window) it says "Chats" and tells nothing.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tagName: tag, kids: [], style: {}, value: '', hidden: false, className: '', innerHTML: '', scrollTop: 0 });
    this.classList = { contains: (c) => this.className.split(' ').includes(c), add() {}, remove() {}, toggle() {} };
  }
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
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function show() {
  const { chatsView } = await import('../src/bridges/app-ui/chats.js');
  const v = chatsView();
  await flush();
  return { v, title: v.el.find((e) => e.tagName === 'h1'), pick: v.el.find((e) => e.className === 'node') };
}

describe('the chats list header and the app\'s node selector', () => {
  it('several nodes: the name with an arrow, a button; a tap opens the node list; the app is told once', async () => {
    const { v, title, pick } = await show();
    expect(title.text()).toBe('kg[chevron-down]');
    expect(title.text()).not.toContain('Chats');
    pick.dispatchEvent(new Event('click'));
    expect(native.pickNode).toHaveBeenCalledTimes(1);
    expect(native.headerHasNode.mock.calls).toEqual([[true]]);
    v.dispose();
  });

  it('one node: the bare name, no arrow, no button; the app is told all the same', async () => {
    native.nodeCount = () => 1;
    const { v, title, pick } = await show();
    expect(title.text()).toBe('kg');
    expect(pick).toBeNull();
    expect(native.headerHasNode.mock.calls).toEqual([[true]]);
    v.dispose();
  });

  it('headerHasNode once per page load: the list built again (back from a chat) tells nothing more', async () => {
    const { chatsView } = await import('../src/bridges/app-ui/chats.js');
    for (let i = 0; i < 3; i++) { chatsView().dispose(); await flush(); }
    expect(native.headerHasNode).toHaveBeenCalledTimes(1);
  });

  it('a fresh page load tells again', async () => {
    (await show()).v.dispose();
    vi.resetModules();
    (await show()).v.dispose();
    expect(native.headerHasNode).toHaveBeenCalledTimes(2);
  });

  it('told again once the page has loaded: an app that forgot it at the page\'s start shows no second selector', async () => {
    const { v } = await show();
    let shown = true;   // the app's own row, back on at the page's start
    native.headerHasNode.mockImplementation((on) => { shown = !on; });
    win.dispatchEvent(new Event('load'));
    expect(shown).toBe(false);
    v.dispose();
  });

  it('no egptNative (a browser): "Chats", no selector, nothing told', async () => {
    win.egptNative = undefined;
    const { v, title, pick } = await show();
    expect(title.text()).toBe('Chats');
    expect(pick).toBeNull();
    v.dispose();
  });

  it('an older app (no pickNode): "Chats", headerHasNode never called', async () => {
    delete native.pickNode; delete native.nodeName; delete native.nodeCount;
    const { v, title } = await show();
    expect(title.text()).toBe('Chats');
    expect(native.headerHasNode).not.toHaveBeenCalled();
    v.dispose();
  });

  it('a document window (no node count, or none): "Chats", nothing told', async () => {
    for (const count of [() => 0, undefined]) {
      vi.resetModules();
      native.nodeCount = count;
      const { v, title } = await show();
      expect(title.text()).toBe('Chats');
      v.dispose();
    }
    expect(native.headerHasNode).not.toHaveBeenCalled();
  });

  it('the other views keep their own header: no selector, nothing told', async () => {
    const { header } = await import('../src/bridges/app-ui/dom.js');
    expect(header('Status').find((e) => e.tagName === 'h1').text()).toBe('Status');
    expect(native.headerHasNode).not.toHaveBeenCalled();
  });
});
