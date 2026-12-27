// posted-id.test.mjs — a being's post has its id (operator 2026-12-27: "how can a message appear and have no id?"): the
// `posted #<id> "…"` line the transcript gets once it is delivered, never prompted, read back by the app's doors.
import { describe, it, expect } from 'vitest';
import { postedAction, isPostedEntry, formatDispatchLine } from '../src/dispatch-line.mjs';
import { contextSinceLastTurn, contextNotGiven } from '../src/transcript-log.mjs';
import { createDoorMirror } from '../src/bridges/app-door.mjs';

const AT = Date.UTC(2026, 11, 4, 14, 5);
const line = (senderName, body, more = {}) => formatDispatchLine({ senderName, chatName: 'Familia', surface: 'whatsapp', ts: AT, body, ...more });
const posted = (being, id, text) => line(being, postedAction({ id, text }), { stageDirection: true });
const BEINGS = { e: { key: 'egpt', name: 'E' }, wren: { key: 'wren', name: 'Wren' } };
const door = () => {
  const chat = { chatId: 'app:egpt.0', log: [], key: 'k' };
  const panels = { append: (c, from, text, done, more) => { const m = { from, text, ...more }; c.log.push(m); return m; }, changed: () => {}, drop: () => {} };
  const mirror = createDoorMirror({ panels, beingOf: (w) => BEINGS[w.toLowerCase()] ?? null, operator: 'An', node: () => ({ name: 'kg' }), fileAt: async (c, p) => ({ abs: `/x/${p}`, rel: p, size: 1 }), mimeOf: () => 'text/plain', now: () => AT });
  return { chat, mirror, ids: () => chat.log.map((m) => [m.being ?? m.from, m.text, m.wid ?? null]) };
};

describe('the posted line', () => {
  it('is one stage direction: the id and the first words, on one line', () => {
    const l = posted('Wren', '1204-090501', 'una\n\ndos ] "tres" ' + 'x'.repeat(80));
    expect(isPostedEntry(l)).toBe(true);
    expect(l).toMatch(/^\[ Wren@\[Familia\]\.whatsapp \(14:05\): posted #1204-090501 "una dos \] "tres" x+" \]$/);
    expect(isPostedEntry(line('Maria', 'posted #5 "x"'))).toBe(false);
  });

  it('is never part of a prompt: not in the accumulated context, nor in what a steered line brings', () => {
    const text = [line('Wren', 'ya'), posted('Wren', '1', 'ya'), line('Maria', 'gracias'), posted('E', '2', 'no')].join('\n\n');
    expect(contextSinceLastTurn(text, { being: ['Wren'] }).blocks).toEqual([line('Maria', 'gracias')]);
    expect(contextNotGiven(text, '', { being: ['E'] }).blocks).toEqual([line('Wren', 'ya'), line('Maria', 'gracias')]);
  });
});

describe('a door reads a being\'s ids', () => {
  const REPLY = line('Wren', 'mira\n/reply #5 sí\n/reply #5 sí\n/media nota.txt');
  const TEXT = [line('Wren', 'de antes'), REPLY, posted('Wren', 'a', 'mira'), posted('Wren', 'b', 'sí'), posted('Wren', 'c', 'sí'), posted('Wren', 'd', 'nota.txt')].join('\n\n');

  it('seeded or one record at a time: each message of a turn its own, an older one none', async () => {
    const want = [['wren', 'de antes', null], ['wren', 'mira', 'a'], ['wren', 'sí', 'b'], ['wren', 'sí', 'c'], ['wren', '', 'd']];
    const a = door();
    await a.mirror.seed(a.chat, TEXT);
    expect(a.ids()).toEqual(want);
    const b = door();
    for (const entry of TEXT.split('\n\n').flatMap((x) => (x.startsWith('/') ? [] : [x]))) await b.mirror.entry(b.chat, entry === line('Wren', 'mira') ? REPLY : entry);
    expect(b.ids()).toEqual(want);
  });

  it('another being with the same words is not taken for it', async () => {
    const d = door();
    await d.mirror.seed(d.chat, [line('E', 'ok'), line('Wren', 'ok'), posted('E', 'x', 'ok')].join('\n\n'));
    expect(d.ids()).toEqual([['egpt', 'ok', 'x'], ['wren', 'ok', null]]);
  });

  it('a post that came back as a placeholder and then its edit says the id too', async () => {
    const d = door();
    const back = line('Rodz', '🐦 Wren: ⏳ Thinking… <kg>', { msgId: 'p1' });
    const edit = line('Rodz', 'edited #p1\n    - 🐦 Wren: ⏳ Thinking… <kg>\n    + 🐦 Wren: listo <kg>', { stageDirection: true });
    await d.mirror.seed(d.chat, [line('Wren', 'listo'), back, edit].join('\n\n'));
    expect(d.ids()).toEqual([['wren', 'listo', 'p1']]);
  });

  it('a search result carries it', () => {
    const d = door();
    expect(d.mirror.visible(TEXT, AT).map((x) => [x.text.split('\n')[0], x.wid ?? null])).toEqual([['de antes', null], ['mira', 'a']]);
  });
});
