// app-ui-links.test.mjs — the links notes' format in the web UI (app-ui/linklog.js): the same lines, grouping, display and
// note editing as the phone app's, with the examples of its unit tests (egpt-android links/*Test.kt), in UTC as they are.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as log from '../src/bridges/app-ui/linklog.js';

const zone = process.env.TZ;
beforeAll(() => { process.env.TZ = 'UTC'; });
afterAll(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

const d = '2026-12-17', id = `links-${d}`;
const h = '# Links 2026-12-17\n', a = '- 09:05 https://a.com/ (via Chrome)\n', b = '- 10:00 https://b.com/\n';
const at = (day, hh, mm) => Date.UTC(2026, 11, day, hh, mm);

it('a link leaves with its notes, each once; alone without any', () => {
  expect(log.shared({ url: 'https://a.com/', notes: [] })).toBe('https://a.com/');
  expect(log.shared({ url: 'https://a.com/', notes: ['fake soup', 'for lunch', 'fake soup'] })).toBe('fake soup\nfor lunch\nhttps://a.com/');
});

describe('LinksLog', () => {
  it('append makes the header, then adds lines; parse reads them back', () => {
    const one = log.append(null, d, '09:05', 'https://a.com/', 'Chrome');
    expect(one).toBe('# Links 2026-12-17\n- 09:05 https://a.com/ (via Chrome)\n');
    const two = log.append(one, d, '14:30', 'https://b.com/x');
    expect(two).toBe(`${one}- 14:30 https://b.com/x\n`);
    const e = log.parse(id, two);
    expect(e.map((x) => x.url)).toEqual(['https://a.com/', 'https://b.com/x']);
    expect(e.map((x) => x.source)).toEqual(['Chrome', null]);
    expect(e[0].ts).toBe(1797498300000);
  });

  it('awkward URLs and sources, and line separators, cannot break a line', () => {
    const urls = ['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://a.com/x?q=(1)&r=2', 'https://b.com/('];
    const sources = ['Chrome (beta)', 'A)B', '(via x)', null];
    let body = null, n = 0;
    for (const u of urls) for (const s of sources) body = log.append(body, d, `09:0${n++ % 10}`, u, s);
    const e = log.parse(id, body);
    expect(e.map((x) => x.url)).toEqual(urls.flatMap((u) => sources.map(() => u)));
    expect(e.map((x) => x.source)).toEqual(urls.flatMap(() => sources));
    const odd = log.parse(id, log.append(null, d, '09:05', 'https://a.com/x\u2028y', 'Fo\u0085o\nbar'));
    expect(odd).toHaveLength(1);
    expect(odd[0]).toMatchObject({ url: 'https://a.com/xy', source: 'Fo o bar' });
  });

  it('appendAll adds each link once; the same share in the same minute is not added again', () => {
    const once = log.appendAll(null, d, '09:05', ['https://a.com/', 'https://b.com/', 'https://a.com/'], 'Chrome');
    expect(once).toBe('# Links 2026-12-17\n- 09:05 https://a.com/ (via Chrome)\n- 09:05 https://b.com/ (via Chrome)\n');
    expect(log.appendAll(once, d, '09:05', ['https://a.com/', 'https://b.com/'], 'Chrome')).toBe(once);
    expect(log.appendAll(once, d, '09:06', ['https://a.com/'])).toBe(`${once}- 09:06 https://a.com/\n`);
  });

  it('ids: a day\'s note and its conflict copy; allEntries newest first, one per link and time', () => {
    expect(log.noteId(d)).toBe(id);
    expect(log.isLinksNote(`${id}-conflict-dev-9`)).toBe(true);
    expect(log.dayOfId('links-notadate')).toBeNull();
    expect(log.isLinksNote('5f0c2d1e-aaaa')).toBe(false);
    const one = log.append(null, d, '09:05', 'https://a.com/'), two = log.append(null, '2026-12-18', '08:00', 'https://b.com/');
    expect(log.allEntries([{ id, body: one }, { id: `${id}-conflict-x-1`, body: one }, { id: 'links-2026-12-18', body: two }]).map((x) => x.url))
      .toEqual(['https://b.com/', 'https://a.com/']);
  });

  it('setNote sets, replaces and removes the note line, other details kept; newlines and backslashes round-trip', () => {
    const body = `${h}${a}  - title: T\n${b}`;
    const set = log.setNote(body, '09:05', 'https://a.com/', 'one\ntwo \\n');
    expect(set).toBe(`${h}${a}  - title: T\n  - note: one\\ntwo \\\\n\n${b}`);
    expect(log.parse(id, set)[0]).toMatchObject({ note: 'one\ntwo \\n', title: 'T' });
    expect(log.setNote(set, '09:05', 'https://a.com/', 'new')).toBe(`${h}${a}  - title: T\n  - note: new\n${b}`);
    expect(log.setNote(`${h}- 09:05 https://a.com/\n  - note: gone\n  - title: T\n`, '09:05', 'https://a.com/', '  ')).toBe(`${h}- 09:05 https://a.com/\n  - title: T\n`);
    expect(log.setNote(body, '11:11', 'https://a.com/', 'x')).toBe(body);
  });
});

const day19 = `# Links 2026-12-19
- 23:22 https://youtube.com/watch?v=abc (via YouTube)
  - sent: 2026-12-19 23:25 · Dario · whatsapp.1234
- 23:37 https://youtube.com/watch?v=abc&is=xyz (via Chrome)
  - title: Video · Channel
  - sent: 2026-12-19 23:25 · Dario · whatsapp.1234
  - got: 2026-12-19 23:40 · Ada · Cora · telegram
`;
const day20 = `# Links 2026-12-20
- 00:10 https://youtube.com/watch?v=abc (via YouTube)
  - sent: 2026-12-20 00:10 · Cora · whatsapp.1234
- 00:20 https://other.com/page
`;
const groups = () => log.groupLinks(log.allEntries([{ id: 'links-2026-12-19', body: day19 }, { id: 'links-2026-12-20', body: day20 }]));
const group = ({ shares = [{ ts: at(20, 0, 10), source: 'YouTube' }], sent = [], got = [], url = 'https://www.example.com/x?y=1' } = {}) =>
  ({ url, ts: shares[0].ts, titles: [], notes: [], shares, sent: sent.map((rest) => ({ at: 1, rest })), got: got.map((rest) => ({ at: 1, rest })) });
const folded = (g) => log.foldedLine(g);

describe('LinkGroup and LinkDisplay', () => {
  it('three shares of one link are one row, newest first; an older title; marks united', () => {
    const g = groups();
    expect(g.map((x) => x.url)).toEqual(['https://other.com/page', 'https://youtube.com/watch?v=abc']);
    const v = g[1];
    expect(v.ts).toBe(at(20, 0, 10));
    expect(v.shares).toEqual([{ ts: at(20, 0, 10), source: 'YouTube' }, { ts: at(19, 23, 37), source: 'Chrome' }, { ts: at(19, 23, 22), source: 'YouTube' }]);
    expect(log.label(v)).toBe('Video · Channel');
    expect(v.sent.map((m) => m.rest)).toEqual(['Cora · whatsapp.1234', 'Dario · whatsapp.1234']);
    expect(v.got.map((m) => m.rest)).toEqual(['Ada · Cora · telegram']);
    expect(log.shareLines(v)).toEqual(['Dec 20, 00:10 · YouTube', 'Dec 19, 23:37 · Chrome', 'Dec 19, 23:22 · YouTube']);
    expect(log.sentLines(v)).toEqual(['Cora (WhatsApp, Dec 20, 00:10)', 'Dario (WhatsApp, Dec 19, 23:25)']);
    expect(log.gotLines(v)).toEqual(['Ada in Cora (Telegram, Dec 19, 23:40)']);
  });

  it('the tile shows the site: a play glyph for YouTube, else its first letter', () => {
    expect(['https://m.youtube.com/watch?v=x', 'https://youtu.be/x', 'https://notyoutube.com/x'].map(log.isYouTube)).toEqual([true, true, false]);
    expect([log.initial('https://www.example.com/x'), log.initial('')]).toEqual(['E', '?']);
  });

  it('the folded line', () => {
    expect(folded(group())).toBe('YouTube');
    expect(folded(group({ shares: [{ ts: at(20, 0, 10), source: null }] }))).toBe('example.com');
    expect(folded(group({ sent: ['Dario · whatsapp.1'], got: ['Ada · Cora · telegram'] }))).toBe('YouTube · → Dario · ← Ada');
    expect(folded(group({ sent: ['Dario · whatsapp.1', 'Cora · whatsapp.1', 'Other · signal', 'Dario · whatsapp.1'] }))).toBe('YouTube · → Dario +2');
    expect(folded(group({ got: ['Ada · A · telegram', 'Bo · A · telegram'] }))).toBe('YouTube · ← Ada +1');
    expect(log.label(group({ url: 'https://youtube.com/other' }))).toBe('youtube.com/other');
    expect(['whatsapp.5551234', 'telegram.abc', 'matrix'].map(log.network)).toEqual(['WhatsApp', 'Telegram', 'Matrix']);
  });

  it('search finds a group by any share: titles, URL, names; not by network', () => {
    const v = groups()[1];
    for (const q of ['channel', 'dario', 'ada cora', 'youtube.com', '']) expect(log.matches(v, q), q).toBe(true);
    for (const q of ['whatsapp', 'zzz']) expect(log.matches(v, q), q).toBe(false);
  });
});

describe('a link\'s chats', () => {
  const g = (got = [], sent = []) => ({ got: got.map((rest, i) => ({ at: at(20, 1, i), rest })), sent: sent.map((rest, i) => ({ at: at(20, 2, i), rest })) });

  it('the group of a got, its sender in a 1:1, the destination of a sent; each once', () => {
    expect(log.linkChats(g(['Ada · Garden · whatsapp.1', 'Bo · telegram'], ['Garden · whatsapp.2'])).map((c) => c.name)).toEqual(['Garden', 'Bo']);
    expect(log.chatsOf([g(['Ada · Garden · whatsapp.1'], ['Garden · whatsapp.2'])]).map((c) => c.label)).toEqual(['Garden']);
    expect(log.linkChats(g())).toEqual([]);
  });

  it('the one heard last first; the same name on two networks is told apart', () => {
    const chats = log.chatsOf([g(['Ada · Garden · telegram']), g([], ['Garden · whatsapp.1', 'Bo · signal'])]);
    expect(chats.map((c) => c.label)).toEqual(['Bo', 'Garden · WhatsApp', 'Garden · Telegram']);
  });
});

describe('LinkNoteEdit', () => {
  const url = 'https://example.com/page';
  const d1 = 'links-2026-12-17', d2 = 'links-2026-12-18';
  const target = (...notes) => log.noteTarget(notes.map(([i, body]) => ({ id: i, body })), url);

  it('none without the link, or outside a links note', () => {
    expect(target([d1, `${h}- 09:05 https://other.example/\n`])).toBeNull();
    expect(target(['not-links', `- 09:05 ${url}\n`])).toBeNull();
  });

  it('the newest entry with a note, else the newest; conflict copies of the day are written too', () => {
    expect(target([d1, `${h}- 09:05 ${url} (via Chrome)\n`])).toMatchObject({ ids: [d1], time: '09:05', url, current: null });
    expect(target([d2, `- 11:30 ${url}\n`], [d1, `- 09:05 ${url}\n  - note: older note\n`])).toMatchObject({ ids: [d1], current: 'older note' });
    expect(target([d1, `- 09:05 ${url}\n`], [d2, `- 11:30 ${url}\n`])).toMatchObject({ ids: [d2], time: '11:30' });
    expect(target([d1, `- 09:05 ${url}\n  - note: one\n`], [d2, `- 11:30 ${url}\n  - note: two\n`]).current).toBe('two');
    const copy = `${d1}-conflict-phone-1766400000000`;
    expect(target([d1, `- 09:05 ${url}\n`], [copy, `- 09:05 ${url}\n  - note: from the copy\n`])).toMatchObject({ ids: [d1, copy], current: 'from the copy' });
  });
});

describe('LinkCleaner and ShareText', () => {
  it('tracking parameters and redirect wrappers go, bare links get a scheme', () => {
    expect(log.clean('https://youtu.be/abc?si=xyz&t=10')).toBe('https://youtu.be/abc?t=10');
    expect(log.clean('https://example.com/a?utm_source=x&id=1#top')).toBe('https://example.com/a?id=1#top');
    expect(log.clean('https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com%2Fb%3Ffbclid%3D1')).toBe('https://example.com/b');
    expect(log.clean('https://example.com/?si=keep&ref=keep')).toBe('https://example.com/?si=keep&ref=keep');
    expect(log.prepare('see www.example.com/x?gclid=1, then (https://example.com/y).').urls).toEqual(['https://www.example.com/x', 'https://example.com/y']);
    expect(log.prepare('javascript:alert(1) and no link').urls).toEqual([]);
  });
});
