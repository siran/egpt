// app-ui-uploads.test.mjs — what is being sent (src/bridges/app-ui/uploads.js): it goes on without a view, in the order
// sent, is kept in IndexedDB until the node has it, resumes under the same id, and waits while the node does not answer.
// Over a fake XMLHttpRequest and a fake IndexedDB.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const json = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
let kept, sent, xhrs, up, win, revoked;

// Enough of IndexedDB for one store: requests resolve, then the transaction completes.
const indexedDB = {
  open() {
    const req = {};
    const store = { put: (v) => { kept.set(v.id, v); return {}; }, delete: (id) => { kept.delete(id); return {}; }, getAll: () => ({ result: [...kept.values()] }) };
    req.result = { createObjectStore() {}, transaction: () => { const tx = { objectStore: () => store }; setImmediate(() => tx.oncomplete()); return tx; } };
    setImmediate(() => req.onsuccess());
    return req;
  },
};
class XHR {
  upload = {};
  headers = {};
  open(method, url) { this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  getAllResponseHeaders() { return 'content-type: application/json\r\n'; }
  send(body) { this.body = body; xhrs.push(this); sent.push([this.headers['X-Filename'], this.headers['X-Id']]); if (!up) setImmediate(() => this.onerror()); }
  answer(id) { this.status = 200; this.responseText = JSON.stringify({ message: { id, file: { id: `F${id}`, name: this.body.name, size: this.body.size } } }); this.onload(); }
}
const photo = (name) => new File(['jpg'], name, { type: 'image/jpeg' });
// A page: the module anew, over what the phone kept.
async function page() {
  vi.resetModules();
  const uploads = await import('../src/bridges/app-ui/uploads.js');
  const seen = [];
  uploads.watch('c', (kind, item) => seen.push([kind, item.state, item.progress]));
  await flush();
  return { uploads, seen };
}

beforeEach(() => {
  kept = new Map();
  sent = [];
  xhrs = [];
  revoked = [];
  up = true;
  win = new EventTarget();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { getElementById: () => ({}) });
  vi.stubGlobal('indexedDB', indexedDB);
  vi.stubGlobal('XMLHttpRequest', XHR);
  vi.stubGlobal('fetch', vi.fn(async (url, init) => { sent.push([url.split('/').pop(), JSON.parse(init.body).id]); return json({ message: { id: 'mt' } }); }));
  let n = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++n}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => revoked.push(u));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('uploads.js', () => {
  it('sent in order with progress; a line behind a file waits for it; kept until the node has each, then the phone\'s copy stands for it', async () => {
    const { uploads, seen } = await page();
    const settle = vi.fn();
    uploads.add('c', { file: photo('a.jpg'), text: '', id: 'A' });
    uploads.add('c', { text: 'después', id: 'T', settle });
    await flush();
    expect(sent).toEqual([['a.jpg', 'A']]);
    expect([...kept.keys()]).toEqual(['A', 'T']);
    expect(settle).toHaveBeenCalled();   // the draft lets go once it is kept
    xhrs[0].upload.onprogress({ lengthComputable: true, loaded: 1, total: 4 });
    expect(seen.at(-1)).toEqual(['progress', 'going', 0.25]);
    xhrs[0].answer('m1');
    await flush();
    expect(sent).toEqual([['a.jpg', 'A'], ['messages', 'T']]);
    expect(kept.size).toBe(0);
    expect(uploads.local('c', 'm1')).toMatchObject({ url: 'blob:1' });
    expect(uploads.outbox('c')).toEqual([]);
  });

  it('no answer: it waits, holds back what follows, and goes when the node is back, under the same id', async () => {
    up = false;
    const { uploads } = await page();
    uploads.add('c', { file: photo('a.jpg'), text: '', id: 'A' });
    uploads.add('c', { text: 'después', id: 'T' });
    await flush();
    expect(uploads.outbox('c').map((x) => x.state)).toEqual(['waiting', 'ready']);
    expect(sent).toEqual([['a.jpg', 'A']]);
    up = true;
    win.dispatchEvent(new Event('egpt-back'));
    await flush();
    xhrs[1].answer('m1');
    await flush();
    expect(sent).toEqual([['a.jpg', 'A'], ['a.jpg', 'A'], ['messages', 'T']]);
  });

  it('a page that died midway: the next one sends what was kept, once, same ids; Discard forgets it', async () => {
    const first = await page();
    first.uploads.add('c', { file: photo('a.jpg'), text: 'mira', id: 'A', document: true });
    await flush();
    xhrs.length = 0; sent.length = 0;   // the page is gone, its request with it
    const { uploads } = await page();
    expect(sent).toEqual([['a.jpg', 'A']]);
    expect(xhrs[0].headers).toMatchObject({ 'X-Caption': 'mira', 'X-Document': '1' });
    up = false;
    xhrs[0].onerror();
    await flush();
    uploads.discard(uploads.outbox('c')[0]);
    await flush();
    expect([kept.size, uploads.outbox('c').length, revoked.length]).toEqual([0, 0, 1]);
  });
});
