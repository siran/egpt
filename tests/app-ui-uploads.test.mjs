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

  // The app's side of a share: each file's bytes by chunks, and one claim.
  function app(files, { claim = true } = {}) {
    const left = new Map(Object.entries(files).map(([k, parts]) => [k, parts.map((p) => btoa(p))]));
    const native = { photoQuality: () => 'original', sharedChunk: vi.fn((k) => left.get(k)?.shift() ?? ''), sharedClaim: vi.fn(() => claim && kept.size > 0), sharedRefused: vi.fn() };
    win.egptNative = native;
    return native;
  }
  const share = { id: 'S', items: [
    { id: 'A', key: 'k1', name: 'a.jpg', type: 'image/jpeg', size: 4, text: '@ana mira', batch: { id: 'B', count: 2, index: 0 } },
    { id: 'C', key: 'k2', name: 'b.pdf', type: 'application/pdf', size: 1, text: '', batch: { id: 'B', count: 2, index: 1 } },
  ] };

  it('a shared batch: read by chunks, stored before the claim, then sent as the page\'s own, the gallery\'s quality rules', async () => {
    const { uploads } = await page();
    const native = app({ k1: ['jp', 'eg'], k2: ['p'] });
    await win.egptShared('c', share);
    await flush();
    expect(native.sharedClaim).toHaveBeenCalledWith('S');
    expect(native.sharedRefused).not.toHaveBeenCalled();
    expect(await xhrs[0].body.text()).toBe('jpeg');
    expect(xhrs[0].headers).toMatchObject({ 'X-Id': 'A', 'X-Caption': encodeURIComponent('@ana mira'), 'X-Document': '1', 'X-Batch': 'B', 'X-Batch-Index': '0' });
    expect(uploads.outbox('c')[0].url).toBe('blob:1');   // shown from the phone's copy
    expect([...kept.keys()]).toEqual(['A', 'C']);
    xhrs[0].answer('m1');
    await flush();
    expect(xhrs[1].headers).toMatchObject({ 'X-Id': 'C', 'X-Batch-Index': '1' });
    expect(xhrs[1].headers).not.toHaveProperty('X-Document');
  });

  it('a note alone goes the same way; a claim the app refuses or a short file leaves nothing behind and nothing sent', async () => {
    const { uploads } = await page();
    app({});
    await win.egptShared('c', { id: 'S', items: [{ id: 'T', text: 'hola' }] });
    await flush();
    expect(sent).toEqual([['messages', 'T']]);
    sent.length = 0;
    for (const native of [() => app({ k1: ['jpeg'], k2: ['p'] }, { claim: false }), () => app({ k1: ['jp'], k2: ['p'] })]) {
      const n = native();
      await win.egptShared('c', share);
      await flush();
      expect(n.sharedRefused).toHaveBeenCalledWith('S');
      expect([sent.length, kept.size, uploads.outbox('c').length]).toEqual([0, 0, 0]);
    }
  });
});
