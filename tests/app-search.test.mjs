// app-search.test.mjs — message search over transcripts (src/bridges/app-search.mjs): the query (words, "phrases", case and
// accents folded), the marks, newest first with a limit and `more`, the exact early stop, the live transcript and its
// archives, entries cut by a chunk (and a character cut by it), the time limit (partial), cancelling, and yielding between chunks.
import { describe, it, expect } from 'vitest';
import { createSearch, parseQuery, marksOf, matcher, fold } from '../src/bridges/app-search.mjs';
import { transcriptEntries } from '../src/transcript-log.mjs';

const DAY = Date.UTC(2026, 11, 4);   // the day every fake file was last written on
const visible = (text, at) => transcriptEntries(text, { at }).filter((e) => !e.stage && !e.tag)
  .map((e) => ({ ts: e.ts, ...(e.id ? { wid: e.id } : {}), who: e.sender, ...(e.sender === 'Yo' ? { mine: true } : {}), text: e.body }));
const line = (who, hh, mm, id, text) => `${who}@[Fam].wa (${hh}:${mm}) #${id}: ${text}`;

// Files by path: { text, mtimeMs }; every read is recorded.
function disk(files, archives = {}) {
  const reads = [];
  return {
    reads,
    stat: async (p) => (files[p] ? { size: Buffer.byteLength(files[p].text), mtimeMs: files[p].mtimeMs } : null),
    bytes: async (p, from, length) => { reads.push(p); const b = Buffer.from(files[p].text).subarray(from); return length == null ? b : b.subarray(0, length); },
    archives: async (p) => archives[p] ?? [],
  };
}
const conv = (n, path, last_ts) => ({ conversation: `whatsapp/c${n}`, title: `Chat ${n}`, surface: 'whatsapp', transcript: path, last_ts });
const file = (lines, mtimeMs = DAY + 20 * 3600_000) => ({ text: `---\nname: x\n---\n\n[ 2026-12-04 ]\n\n${lines.join('\n\n')}\n\n`, mtimeMs });
const make = (t, extra = {}) => createSearch({ transcripts: t, visible, yieldFn: async () => {}, ...extra });
const texts = (r) => r.results.map((x) => x.text);

describe('the query', () => {
  it('words and "phrases", folded; none under 3 characters', () => {
    expect(parseQuery('Página  "Hola Mundo"')).toEqual(['pagina', 'hola mundo']);
    expect(parseQuery('ab')).toBeNull();
    expect(parseQuery('a b')).toBeNull();
    expect(parseQuery('   ')).toBeNull();
    expect(parseQuery('""')).toBeNull();
    expect(parseQuery('abc abc')).toEqual(['abc']);
    expect(parseQuery(Array.from({ length: 20 }, (_, i) => `w${i}x`).join(' '))).toHaveLength(6);
  });
  it('fold: case and accents', () => { expect(fold('PÁGINA Ñandú')).toBe('pagina nandu'); });
  it('marks, in the text as it is written: accents and case do not move them; touching ones join', () => {
    const t = 'La Página y la pagina: página';
    expect(marksOf(t, ['pagina']).map(([s, e]) => t.slice(s, e))).toEqual(['Página', 'pagina', 'página']);
    expect(marksOf('abcd', ['ab', 'bc']).map(([s, e]) => [s, e])).toEqual([[0, 3]]);
    expect(marksOf('x'.repeat(100), ['x']).length).toBeLessThanOrEqual(20);
  });
});

describe('the quick test of raw text (never a no for text that holds the terms)', () => {
  it('accents (composed or not), case, spacing', () => {
    const m = matcher(['pagina', 'hola mundo']);
    expect(m('La PÁGINA dice hola   mundo')).toBe(true);
    expect(m('la pa\u0301gina: hola\nmundo')).toBe(true);
    expect(m('la página dice hola')).toBe(false);
    expect(m('la pagin dice hola mundo')).toBe(false);
    expect(matcher(['nandu'])('Ñandú')).toBe(true);
    expect(matcher(['a.b'])('axb')).toBe(false);
  });
});

describe('matching', () => {
  const t = disk({ '/a': file([line('Maria', '09', '00', 'm1', 'Mira la página nueva'), line('Maria', '09', '01', 'm2', 'otra cosa'), line('Rodz', '09', '02', 'm3', 'la nueva casa, la pagina vieja')]) });
  const run = (q, o = {}) => make(t).run({ q, conversations: [conv(1, '/a', DAY)], limit: 20, ...o });

  it('accents and case do not matter; newest first; who, when, id and the marks come with it', async () => {
    const r = await run('PAGINA');
    expect(texts(r)).toEqual(['la nueva casa, la pagina vieja', 'Mira la página nueva']);
    expect(r.results[0]).toMatchObject({ conversation: 'whatsapp/c1', title: 'Chat 1', surface: 'whatsapp', who: 'Rodz', wid: 'm3', ts: DAY + 9 * 3600_000 + 2 * 60_000 });
    expect(r.results[1].marks.map(([s, e]) => r.results[1].text.slice(s, e))).toEqual(['página']);
    expect(r).toMatchObject({ more: false, partial: false, total: 1 });
  });
  it('several words: all of them in the one message', async () => {
    expect(texts(await run('casa pagina'))).toEqual(['la nueva casa, la pagina vieja']);
    expect(texts(await run('nueva pagina'))).toHaveLength(2);
    expect(texts(await run('nueva cosa'))).toEqual([]);
  });
  it('quotes: the exact phrase', async () => {
    expect(texts(await run('"la pagina vieja"'))).toEqual(['la nueva casa, la pagina vieja']);
    expect(texts(await run('"la pagina"'))).toHaveLength(2);
    expect(texts(await run('"pagina la"'))).toEqual([]);
  });
  it('a query that is too short is nothing to run', async () => { await expect(run('ab')).rejects.toThrow(/short/); });
});

describe('what is shown', () => {
  it('only what the visible lines give: no search in what the host leaves out', async () => {
    const t = disk({ '/a': file(['[ E@[Fam].wa (09:00): reacted 👍 to #m1 "secreto" ]', line('E', '09', '01', 'a', '(streaming) secreto'), line('E', '09', '02', 'b', '(not surfaced) secreto'), line('Maria', '09', '03', 'c', 'secreto a voces')]) });
    expect(texts(await make(t).run({ q: 'secreto', conversations: [conv(1, '/a', DAY)], limit: 5 }))).toEqual(['secreto a voces']);
  });
  it('a long message: the text is cut around the first match, and says so', async () => {
    const long = `${'a '.repeat(2000)}aguja${' b'.repeat(2000)}`;
    const t = disk({ '/a': file([line('Maria', '09', '00', 'l1', long)]) });
    const [hit] = (await make(t).run({ q: 'aguja', conversations: [conv(1, '/a', DAY)], limit: 5 })).results;
    expect(hit.trunc).toBe(true);
    expect(hit.text.length).toBeLessThanOrEqual(2000);
    expect(hit.marks.map(([s, e]) => hit.text.slice(s, e))).toEqual(['aguja']);
  });
});

describe('order, limit and the early stop', () => {
  const at = (n) => DAY + n * 3600_000;
  const files = {
    '/n': file([line('A', '10', '00', 'n1', 'zeta nuevo')], at(10)),
    '/m': file([line('A', '08', '00', 'm1', 'zeta medio'), line('A', '08', '30', 'm2', 'zeta medio2')], at(9)),
    '/o': file([line('A', '01', '00', 'o1', 'zeta viejo')], at(2)),
  };
  const convs = [conv(3, '/o', at(2)), conv(1, '/n', at(10)), conv(2, '/m', at(9))];   // not in order

  it('newest first across conversations; limit, then `more`', async () => {
    const t = disk(files);
    const r = await make(t).run({ q: 'zeta', conversations: convs, limit: 3 });
    expect(texts(r)).toEqual(['zeta nuevo', 'zeta medio2', 'zeta medio']);
    expect(r.more).toBe(true);
    expect((await make(disk(files)).run({ q: 'zeta', conversations: convs, limit: 4 })).more).toBe(false);
  });
  it('stops at once nothing older can enter the page: the older files are not read, and the result is not partial', async () => {
    const t = disk(files);
    const r = await make(t, { slackMs: 0 }).run({ q: 'zeta', conversations: convs, limit: 1 });
    expect(texts(r)).toEqual(['zeta nuevo']);
    expect(r.more).toBe(true);
    expect(r.partial).toBe(false);
    expect(new Set(t.reads)).toEqual(new Set(['/n', '/m']));   // /o, last written before every hit of the page, is never read
  });
  it('the archives of a conversation follow its live transcript, newest first', async () => {
    const f = { '/l': file([line('A', '12', '00', 'l1', 'zeta vivo')], at(20)), '/x1': file([line('A', '03', '00', 'x1', 'zeta archivo uno')], at(4)), '/x2': file([line('A', '05', '00', 'x2', 'zeta archivo dos')], at(6)) };
    const t = disk(f, { '/l': ['/x1', '/x2'] });
    const r = await make(t).run({ q: 'zeta', conversations: [conv(1, '/l', at(20))], limit: 10 });
    expect(texts(r)).toEqual(['zeta vivo', 'zeta archivo dos', 'zeta archivo uno']);
  });
  it('a conversation with no transcript, or a file that is gone, is passed over', async () => {
    const t = disk({ '/n': files['/n'] });
    const r = await make(t).run({ q: 'zeta', conversations: [{ ...conv(9, null, 5) }, conv(8, '/gone', at(11)), conv(1, '/n', at(10))], limit: 5 });
    expect(texts(r)).toEqual(['zeta nuevo']);
  });
});

describe('facets and filters', () => {
  const at = (n) => DAY + n * 3600_000;
  const f = {
    '/a': file([line('Yo', '01', '00', 'y1', 'zeta mia'), line('Fulana', '02', '00', 'f1', 'zeta vieja'), line('Mengano', '10', '00', 'g1', 'zeta nueva'), line('Mengano', '11', '00', 'g2', 'zeta ultima')], at(11)),
    '/b': file([line('Zutana', '03', '00', 'z1', 'zeta otra'), line('Fulana', '04', '00', 'f2', 'zeta en b'), line('Perencejo', '04', '30', 'p1', 'nada')], at(5)),
  };
  const convs = [conv(1, '/a', at(11)), conv(2, '/b', at(5))];
  const run = (o) => make(disk(f)).run({ q: 'zeta', conversations: convs, limit: 1, ...o });
  const chatOf = (n) => ({ conversation: `whatsapp/c${n}`, title: `Chat ${n}`, surface: 'whatsapp' });

  it('the chats and speakers of every match seen, beyond the page, most recent first; the operator is one entry', async () => {
    const r = await run();
    expect(texts(r)).toEqual(['zeta ultima']);
    expect(r.facets.chats).toEqual([chatOf(1), chatOf(2)]);
    expect(r.facets.people).toEqual([{ who: 'Mengano' }, { who: 'Fulana' }, { who: 'Zutana' }, { who: 'Yo', mine: true }]);
  });
  it('each list is bounded', async () => {
    const many = file(Array.from({ length: 20 }, (_, i) => line(`Persona${i}`, '09', String(i).padStart(2, '0'), `i${i}`, 'zeta')));
    const r = await make(disk({ '/m': many })).run({ q: 'zeta', conversations: [conv(1, '/m', DAY)], limit: 1 });
    expect(r.facets.people).toHaveLength(12);
    expect(r.facets.people[0]).toEqual({ who: 'Persona19' });
  });
  it('within: that conversation alone, past what the first page held; an unknown one gives nothing', async () => {
    const t = disk(f);
    const r = await make(t).run({ q: 'zeta', conversations: convs, limit: 1, within: 'whatsapp/c2' });
    expect(texts(r)).toEqual(['zeta en b']);
    expect(r).toMatchObject({ more: true, total: 1 });
    expect(new Set(t.reads)).toEqual(new Set(['/b']));
    expect(await run({ within: 'whatsapp/none' })).toMatchObject({ results: [], more: false, partial: false, total: 0, facets: { chats: [], people: [] } });
  });
  it('who and mine: only that speaker\'s lines, applied before the limit', async () => {
    const r = await run({ who: 'Fulana' });
    expect(texts(r)).toEqual(['zeta en b']);
    expect(r.more).toBe(true);
    expect(texts(await run({ who: 'Fulana', within: 'whatsapp/c1' }))).toEqual(['zeta vieja']);
    expect(texts(await run({ mine: true }))).toEqual(['zeta mia']);
    expect(texts(await run({ who: 'Yo' }))).toEqual([]);   // the operator's lines are `mine`, not a name
  });
});

describe('chunks', () => {
  const lines = Array.from({ length: 60 }, (_, i) => line('A', '09', String(i).padStart(2, '0'), `i${i}`, `línea número ${i} con ñandú y\n\nsegundo párrafo ${i} rareza${i}`));
  const f = { '/a': file(lines) };
  it('every entry is found whatever the chunk size, one that spans a chunk and a multi-byte character cut by it included', async () => {
    for (const chunk of [7, 64, 200, 1000, 1 << 20]) {
      const r = await make(disk(f), { chunk }).run({ q: 'párrafo rareza', conversations: [conv(1, '/a', DAY)], limit: 100 });
      expect(r.results.length, `chunk ${chunk}`).toBe(60);
      expect(r.results[0].wid).toBe('i59');
      expect(r.results.at(-1).text).toBe('línea número 0 con ñandú y\n\nsegundo párrafo 0 rareza0');
    }
  });
  it('the day of an entry carries over a chunk: the last day marker before it', async () => {
    const two = { text: `[ 2026-12-02 ]\n\n${line('A', '23', '00', 'p', 'tarde')}\n\n[ 2026-12-03 ]\n\n${line('A', '08', '00', 'q', 'mañana')}\n\n${Array.from({ length: 40 }, (_, i) => line('A', '09', '00', `r${i}`, 'relleno')).join('\n\n')}\n\n${line('A', '10', '00', 'z', 'mañana otra')}\n\n`, mtimeMs: DAY };
    for (const chunk of [50, 300, 1 << 20]) {
      const r = await make(disk({ '/a': two }), { chunk }).run({ q: 'mañana', conversations: [conv(1, '/a', DAY)], limit: 5 });
      expect(r.results.map((x) => [x.wid, x.ts]), `chunk ${chunk}`).toEqual([['z', Date.UTC(2026, 11, 3, 10)], ['q', Date.UTC(2026, 11, 3, 8)]]);
    }
  });
  it('yields to the loop between chunks, and reads bounded pieces', async () => {
    let yields = 0;
    const t = disk(f);
    const sizes = [];
    const bytes = t.bytes;
    t.bytes = async (p, from, length) => { sizes.push(length); return bytes(p, from, length); };
    await createSearch({ transcripts: t, visible, chunk: 500, yieldFn: async () => { yields++; } }).run({ q: 'rareza', conversations: [conv(1, '/a', DAY)], limit: 5 });
    expect(yields).toBeGreaterThan(5);
    expect(sizes.every((n) => n === 500)).toBe(true);
  });
});

describe('time limit and cancelling', () => {
  const f = { '/a': file(Array.from({ length: 30 }, (_, i) => line('A', '09', String(i).padStart(2, '0'), `i${i}`, 'nada raro aquí'))), '/b': file([line('A', '08', '00', 'b1', 'raro raro')], DAY + 3600_000) };
  const convs = [conv(1, '/a', DAY + 20 * 3600_000), conv(2, '/b', DAY + 3600_000)];

  it('past the limit it stops and says partial, with how far it got', async () => {
    let t = 0;
    const r = await make(disk(f), { chunk: 200, budgetMs: 100, now: () => (t += 10) }).run({ q: 'raro', conversations: convs, limit: 100 });
    expect(r.partial).toBe(true);
    expect(r.scanned).toBeLessThan(r.total);
    expect(r.total).toBe(2);
  });
  it('a cancelled search stops reading and gives no result', async () => {
    const ctl = new AbortController();
    const t = disk(f);
    const bytes = t.bytes;
    let n = 0;
    t.bytes = async (...a) => { if (++n === 2) ctl.abort(); return bytes(...a); };
    const r = await make(t, { chunk: 200 }).run({ q: 'raro', conversations: convs, limit: 100, signal: ctl.signal });
    expect(r).toEqual({ cancelled: true });
    expect(n).toBe(2);
  });
  it('one that is cancelled before it starts reads nothing', async () => {
    const t = disk(f);
    expect(await make(t).run({ q: 'raro', conversations: convs, limit: 5, signal: AbortSignal.abort() })).toEqual({ cancelled: true });
    expect(t.reads).toEqual([]);
  });
  it('a file that cannot be read makes the result partial, the rest still searched', async () => {
    const t = disk(f);
    const bytes = t.bytes;
    t.bytes = async (p, ...a) => { if (p === '/a') throw new Error('disk gone'); return bytes(p, ...a); };
    const r = await make(t).run({ q: 'raro', conversations: convs, limit: 5 });
    expect(texts(r)).toEqual(['raro raro']);
    expect(r.partial).toBe(true);
  });
});
