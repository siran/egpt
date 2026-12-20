// tests/app-links.test.mjs — the details under the links of the app's notes (src/bridges/app-links.mjs): the note's lines, the
// same-link rule, titles, the guarded fetch, who sent what, the race, the store's edit. Hermetic: temp dir, injected clock, timer, fetch.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppNotes } from '../src/bridges/app-notes.mjs';
import { normalizeLink, linksIn, titleOfPage, addDetails, linksOf, isPublicIp, createPageGetter, createTitleGetter, createAppLinks } from '../src/bridges/app-links.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

const T = Date.UTC(2026, 11, 19, 23, 25);   // 2026-12-19 23:25 UTC
const YT = 'https://youtube.com/watch?v=abcdefghijk';
const NOTE = 'links-2026-12-19';
const BODY = `# Links 2026-12-19\n- 23:22 ${YT} (via YouTube)\n`;

function rig({ body = BODY, getTitle = async () => 'A title', clock = T + 60_000 } = {}) {
  const at = { t: clock };
  const root = mkdtempSync(join(tmpdir(), 'egpt-links-'));
  dirs.push(root);
  let t = clock, changed = [];
  const timers = [];
  const heard = new Set();
  const store = createAppNotes({ dir: join(root, 'notes'), now: () => (t += 1000), onChange: (n) => { for (const f of heard) f(n); } });
  const notes = { list: store.list, edit: store.edit, onChange: (f) => { heard.add(f); return () => heard.delete(f); } };
  const logs = [];
  const links = createAppLinks({ notes, getTitle, now: () => at.t, timeZone: 'UTC', log: (m) => logs.push(m), timer: (fn, ms) => { const x = { fn, ms }; timers.push(x); return x; } });
  const read = async () => (await store.list(0)).notes.find((n) => n.id === NOTE);
  return { at, store, notes, links, timers, logs, read, put: (b, base = 0) => store.put(NOTE, { body: b, base }, 'phone'), seed: () => store.put(NOTE, { body, base: 0 }, 'phone') };
}
const msg = (o) => ({ kind: 'text', ts: T, body: YT, chatName: 'Dando', chatId: 'c1', senderName: 'Dando', surface: 'whatsapp', isSender: false, raw: { network: 'whatsapp', chatType: 'private' }, ...o });
const mine = (o) => msg({ isSender: true, senderName: 'Op', ...o });

describe('normalizeLink', () => {
  it.each([
    ['https://www.example.com/a/b/?utm_source=x&fbclid=1&id=5#frag', 'example.com/a/b?id=5'],
    ['http://example.com/a/b', 'example.com/a/b'],
    ['https://example.com/?b=2&a=1&gclid=z&igsh=q&igshid=w&si=e&ref_src=t', 'example.com?a=1&b=2'],
    ['https://youtu.be/abcdefghijk?si=xyz', 'yt:abcdefghijk'],
    ['https://www.youtube.com/watch?v=abcdefghijk&is=zz&t=5', 'yt:abcdefghijk'],
    ['https://m.youtube.com/shorts/abcdefghijk', 'yt:abcdefghijk'],
    ['ftp://example.com/a', null],
    ['not a url', null],
  ])('%s', (u, key) => expect(normalizeLink(u)).toBe(key));
  it('finds links in a message, without the punctuation around them', () => {
    expect(linksIn('look (https://a.com/x). and https://b.com/y_(z)!')).toEqual(['https://a.com/x', 'https://b.com/y_(z)']);
  });
});

describe('titleOfPage', () => {
  it('og:title first, entities decoded, one line, cut', () => {
    expect(titleOfPage('<head><title>no</title><meta property="og:title" content="Tom &amp; Jerry &#8212; &#x41;\n  more"></head>')).toBe('Tom & Jerry — A more');
    expect(titleOfPage('<meta name=og:title content=\'x\'>')).toBe('x');
    expect(titleOfPage(`<title>${'é'.repeat(300)}</title>`)).toHaveLength(150);
  });
  it('<title> otherwise; control characters out; none → null', () => {
    expect(titleOfPage('<title>\n a\u0007\u202eb \n</title>')).toBe('a b');
    expect(titleOfPage('<p>hi</p>')).toBeNull();
  });
});

describe('the note', () => {
  const wants = (extra = {}) => () => ({ title: 'T', lines: [{ key: 'sent|Dando|2026-12-19', text: 'sent: 2026-12-19 23:25 · Dando · whatsapp' }], ...extra });
  it('renders with details, parses back, and the old body stays byte for byte', () => {
    const body = `# Links\r\nhand note\n- 23:22 ${YT} (via YouTube)\n- 23:30 https://x.com/a\nafter\n`;
    const out = addDetails(body, wants());
    expect(out).toBe(`# Links\r\nhand note\n- 23:22 ${YT} (via YouTube)\n  - title: T\n  - sent: 2026-12-19 23:25 · Dando · whatsapp\n- 23:30 https://x.com/a\n  - title: T\n  - sent: 2026-12-19 23:25 · Dando · whatsapp\nafter\n`);
    expect(out.split('\n').filter((l) => !l.startsWith('  - ')).join('\n')).toBe(body);
    // the app's own parse ignores the added lines
    const app = /^- (\d{2}):(\d{2}) (\S+?)(?: \(via (.*)\))?\s*$/;
    expect(out.split('\n').filter((l) => app.test(l))).toHaveLength(2);
    expect(addDetails(out, wants())).toBe(out);
  });
  it('without wants: the body is unchanged; a hand edit among the details stays, nothing is doubled', () => {
    expect(addDetails(BODY, () => null)).toBe(BODY);
    const hand = `- 23:22 ${YT}\n  - title: mine\n  - my remark\n  - sent: 2026-12-19 09:00 · Dando · whatsapp\n`;
    expect(addDetails(hand, wants())).toBe(hand);
    expect(linksOf(hand)).toEqual([{ key: 'yt:abcdefghijk', url: YT, hasTitle: true }]);
  });
  it('caps the sent/got lines per link', () => {
    const lines = Array.from({ length: 15 }, (_, i) => ({ key: `sent|c${i}|d`, text: `sent: d · c${i} · n` }));
    expect(addDetails(`- 23:22 ${YT}\n`, () => ({ lines })).split('\n').filter((l) => l.includes('sent:'))).toHaveLength(10);
  });
});

describe('the store edit', () => {
  it('writes inside the queue: rev, no conflict copy; the same text writes nothing; unknown or deleted: null', async () => {
    const r = rig();
    await r.seed();
    const seen = [];
    r.notes.onChange((n) => seen.push(n));
    const a = await r.store.edit(NOTE, (b) => `${b}x\n`, 'links');
    expect(a.note.rev).toBe(2);
    expect((await r.store.edit(NOTE, (b) => b, 'links')).note.rev).toBe(2);
    expect((await r.store.edit(NOTE, () => null, 'links')).note.rev).toBe(2);
    expect(seen).toHaveLength(1);
    expect(await r.store.edit('nothing-here', (b) => b, 'links')).toBeNull();
    await r.store.remove(NOTE, 2, 'phone');
    expect(await r.store.edit(NOTE, (b) => `${b}y`, 'links')).toBeNull();
  });
  it('a phone append in the same turn is kept: the edit reads the note it writes over', async () => {
    const r = rig();
    await r.seed();
    const [e, p] = await Promise.all([
      r.store.edit(NOTE, (b) => `${b}  - sent: x\n`, 'links'),
      r.store.put(NOTE, { body: `${BODY}- 23:40 https://b.com/\n`, base: 1 }, 'phone'),
    ]);
    expect(e.note.rev).toBe(2);
    expect(p.conflict).toBe(true);   // today's answer for a stale phone; the edit itself lost nothing
    expect((await r.store.list(0)).notes.filter((n) => n.id.startsWith(NOTE)).length).toBe(2);
  });
});

describe('the guarded fetch', () => {
  it.each(['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::5', '::ffff:127.0.0.1', '::ffff:7f00:1'])('%s is refused', (ip) => expect(isPublicIp(ip)).toBe(false));
  it.each(['93.184.216.34', '8.8.8.8', '2606:4700::1111'])('%s is public', (ip) => expect(isPublicIp(ip)).toBe(true));

  const pages = (map, seen = []) => createPageGetter({
    lookup: async (h) => map[h] ?? [{ address: '93.184.216.34', family: 4 }],
    request: async (u, o) => { seen.push([u.href, o.address]); return map[u.href] ?? { status: 200, type: 'text/html', text: '<title>ok</title>' }; },
  });
  it('a public page is fetched at the address that was checked', async () => {
    const seen = [];
    expect((await pages({}, seen)('https://example.org/a')).text).toContain('ok');
    expect(seen).toEqual([['https://example.org/a', '93.184.216.34']]);
  });
  it('refuses a private literal, a name that resolves to a private address, other schemes and credentials: nothing is requested', async () => {
    const seen = [];
    const get = pages({ 'evil.example': [{ address: '10.0.0.5', family: 4 }, { address: '93.184.216.34', family: 4 }] }, seen);
    for (const u of ['http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'https://evil.example/', 'file:///etc/passwd', 'https://u:p@example.org/']) await expect(get(u)).rejects.toThrow();
    expect(seen).toEqual([]);
  });
  it('a redirect to a private address is refused; a public redirect is followed, a loop is cut', async () => {
    const seen = [];
    const get = pages({
      'https://a.example/': { status: 302, location: 'http://169.254.169.254/' },
      'https://b.example/': { status: 301, location: '/next' },
      'https://b.example/next': { status: 200, type: 'text/html', text: '<title>next</title>' },
      'https://c.example/': { status: 302, location: 'https://c.example/' },
    }, seen);
    await expect(get('https://a.example/')).rejects.toThrow('public');
    expect((await get('https://b.example/')).text).toContain('next');
    await expect(get('https://c.example/')).rejects.toThrow('redirects');
  });
  it('titles: YouTube by oEmbed, og:title, <title>, and a failure', async () => {
    const urls = [];
    const get = async (u) => {
      urls.push(u);
      if (u.includes('oembed')) return { type: 'application/json', text: JSON.stringify({ title: 'Name of the video', author_name: 'Channel' }) };
      if (u.includes('og.example')) return { type: 'text/html', text: '<meta property="og:title" content="OG &amp; co"><title>t</title>' };
      if (u.includes('plain.example')) return { type: 'text/html; charset=utf-8', text: '<title> Plain </title>' };
      if (u.includes('pdf.example')) return { type: 'application/pdf', text: '%PDF' };
      throw new Error('status 404');
    };
    const title = createTitleGetter({ get });
    expect(await title(YT, 'yt:abcdefghijk')).toBe('Name of the video · Channel');
    expect(urls[0]).toContain('oembed');
    expect(await title('https://og.example/x', 'og.example/x')).toBe('OG & co');
    expect(await title('https://plain.example/x', 'plain.example/x')).toBe('Plain');
    await expect(title('https://pdf.example/x', 'k')).rejects.toThrow();
    await expect(title('https://gone.example/x', 'k')).rejects.toThrow('404');
  });
});

describe('the feature', () => {
  it('off by default: nothing is built, nothing fetched (boot builds it only for links.details)', async () => {
    const r = rig();
    await r.seed();
    let fetched = 0;
    createAppLinks({ notes: r.notes, getTitle: async () => { fetched++; return 'x'; } });   // never started
    expect(fetched).toBe(0);
    expect(r.timers).toHaveLength(0);
  });

  it('title, then sent and got from messages, one write for a batch', async () => {
    const r = rig();
    await r.seed();
    r.links.start();
    await r.links.flush();
    r.links.observe(mine({ chatName: 'Dando', chatId: 'a' }), { human: true });
    r.links.observe(msg({ senderName: 'Ana', chatName: 'HFM', chatId: 'g', ts: T - 86_400_000 + 5000, raw: { network: 'telegram', chatType: 'group' } }), { human: true });
    r.links.observe(mine({ body: `${YT}&utm_source=x`, chatName: 'HFM', chatId: 'g', raw: { network: 'whatsapp', chatType: 'group' } }), { human: true });
    const before = (await r.read()).rev;
    await r.links.flush();
    const n = await r.read();
    expect(n.rev).toBe(before + 1);
    expect(n.body).toBe(`${BODY}  - title: A title\n  - got: 2026-12-18 23:25 · Ana · HFM · telegram\n  - sent: 2026-12-19 23:25 · Dando · whatsapp\n  - sent: 2026-12-19 23:25 · HFM · whatsapp\n`);
    await r.links.flush();
    expect((await r.read()).rev).toBe(n.rev);   // nothing more to add: no write, no loop
  });

  it('a 1:1 got line has no chat; a being\'s line and the node\'s own post are ignored; reactions too', async () => {
    const r = rig();
    await r.seed();
    r.links.start();
    r.links.observe(msg({ senderName: 'Ana', chatName: 'Ana' }), { human: true });
    r.links.observe(mine({ chatName: 'Eve' }), { human: false });          // a being's reply or the node's post echoing back
    r.links.observe(msg({ kind: 'reaction' }), { human: true });
    r.links.observe(msg({ body: 'no link here' }), { human: true });
    await r.links.flush();
    expect((await r.read()).body).toBe(`${BODY}  - title: A title\n  - got: 2026-12-19 23:25 · Ana · whatsapp\n`);
  });

  it('on Telegram a bot hears him: his line is authorized, not isSender, and counts as sent', async () => {
    const w = rig({ getTitle: async () => { throw new Error('none'); } });
    await w.seed();
    w.links.start();
    w.links.observe(msg({ authorized: true, senderName: 'Op', chatName: 'HFM', surface: 'telegram', raw: { network: 'telegram', chatType: 'group' } }), { human: true });
    await w.links.flush();
    const b = (await w.read()).body;
    expect(b).toMatch(/  - sent: \S+ \S+ · HFM · telegram/);
    expect(b).not.toContain('got:');
  });
  it('the race, both orders: the message first (looked back at), the note first', async () => {
    const a = rig();
    a.links.start();
    a.links.observe(mine(), { human: true });          // the message is heard before the note reaches the node
    await a.seed();
    await a.links.flush();
    expect((await a.read()).body).toContain('sent: 2026-12-19 23:25 · Dando · whatsapp');
    const b = rig();
    await b.seed();
    b.links.start();
    await b.links.flush();
    b.links.observe(mine(), { human: true });          // the note is there, the message comes after
    await b.links.flush();
    expect((await b.read()).body).toBe((await a.read()).body);
  });

  it('one line per kind, chat and day, however many times the link is pasted', async () => {
    const r = rig();
    await r.seed();
    r.links.start();
    for (const ts of [T, T + 60_000, T + 120_000]) r.links.observe(mine({ ts }), { human: true });
    r.links.observe(mine({ ts: T + 86_400_000 }), { human: true });   // the next day: a new line
    await r.links.flush();
    expect((await r.read()).body.match(/sent:/g)).toHaveLength(2);
  });

  it('a phone append between the read and the write is kept, with no conflict copy', async () => {
    let release;
    const gate = new Promise((res) => { release = res; });
    const r = rig({ getTitle: async () => { await gate; return 'Slow'; } });
    await r.seed();
    r.links.start();
    const pass = r.links.flush();                     // reading done, waiting for the title
    await r.store.edit(NOTE, (b) => `${b}- 23:50 https://phone.example/added (via Chrome)\n`, 'phone');   // the phone's append lands meanwhile
    release();
    await pass;
    const all = (await r.store.list(0)).notes.filter((n) => n.id.startsWith('links-'));
    expect(all).toHaveLength(1);
    expect(all[0].body).toContain('- 23:50 https://phone.example/added (via Chrome)');
    expect(all[0].body).toContain('  - title: Slow');
  });

  it('a title failure leaves no line, is tried once more later, then never again', async () => {
    let calls = 0;
    const r = rig({ getTitle: async () => { calls++; if (calls < 3) throw new Error('boom'); return 'late'; } });
    await r.seed();
    r.links.start();
    await r.links.flush();
    expect([calls, (await r.read()).body]).toEqual([1, BODY]);
    await r.links.flush();                              // too soon: not tried
    expect(calls).toBe(1);
    r.at.t += 10 * 60_000;
    r.timers.find((x) => x.ms === 10 * 60_000).fn();     // the retry timer
    await r.links.flush();
    expect([calls, (await r.read()).body]).toEqual([2, BODY]);
    r.at.t += 60 * 60_000;
    r.links.observe(mine(), { human: true });
    await r.links.flush();
    expect(calls).toBe(2);                              // twice, then no more
    expect((await r.read()).body).not.toContain('title:');
  });

  it('titles and links are text: a hostile title is one plain line', async () => {
    const r = rig({ getTitle: async () => 'x' });
    await r.seed();
    r.links.start();
    r.links.observe(msg({ senderName: 'Eve\n- 00:00 https://evil.example\u0007', chatName: 'G · x', raw: { network: 'whatsapp', chatType: 'group' } }), { human: true });
    await r.links.flush();
    const body = (await r.read()).body;
    expect(body.split('\n').filter((l) => /^- \d\d:\d\d /.test(l))).toHaveLength(1);
    expect(body).toContain('got: 2026-12-19 23:25 · Eve - 00:00 https://evil.example · G x · whatsapp');
  });
});
