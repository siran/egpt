// transcript-play-script.test.mjs — every transcript is a play script (operator 2026-12-09): each utterance once,
// under the name of whoever said it. Modelled on kg's live eGPT Admin transcript and wren's room (2026-12-08/09).
import { describe, it, expect } from 'vitest';
import { basename, dirname } from 'node:path';
import { createSpine } from '../src/spine/spine.mjs';
import { createTranscript } from '../src/spine/transcript.mjs';
import { contextSinceLastTurn, joinTranscripts, transcriptEntries } from '../src/transcript-log.mjs';
import { wrapCommandsForTranscript } from '../src/spine/boot.mjs';

const ZONE = 'America/New_York';
const norm = (p) => String(p).split(String.fromCharCode(92)).join('/');
const fileOf = (files, suffix) => [...files.entries()].find(([p]) => norm(p).endsWith(suffix))?.[1] ?? '';
const blocks = (text) => String(text).split(/\n{2,}/).map((b) => b.trim()).filter((b) => b && !b.startsWith('---') && !/^(name|surface|slug|chat_id|thread_id):/m.test(b));
const ROOM = 'agents/wren/transcript.md';
const CHAT = 'slug-admin/transcript.md';

function memIo(files) {
  return {
    appendFile: async (p, d) => { files.set(p, (files.get(p) ?? '') + d); },
    mkdir: async () => {},
    existsSync: (p) => files.has(p),
    readFile: async (p) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
    stat: async (p) => { if (!files.has(p)) throw new Error('ENOENT'); return { size: files.get(p).length }; },
    // the stats writer (recordMemberStat, fire-and-forget) too: else it reaches the real fs and logs after the test
    writeFile: async (p, d) => { files.set(p, String(d)); },
    readdir: async (d) => [...files.keys()].filter((f) => dirname(f) === d).map((f) => basename(f)),
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
  };
}

// wren, scoped to its room (agent/wren), answering in eGPT Admin; boot's labelOf: an agent's name, '' for anything else.
function build({ turn = async (_b, ev) => ({ text: `answer to ${ev.body}`, being: 'wren' }), at = Date.UTC(2026, 11, 8, 21, 33) } = {}) {
  const files = new Map(), records = [];
  const clock = { t: at };
  const labelOf = (b) => ({ wren: 'wren', egpt: 'E' }[String(b ?? '').toLowerCase()] ?? '');
  const transcript = createTranscript({ contacts: { resolve: async (_s, c) => `slug-${c}` }, io: memIo(files), timeZone: ZONE, labelOf, now: () => new Date(clock.t), onRecord: (r) => records.push(r) });
  const prompts = [];
  let cb = null;
  const spine = createSpine({
    bridge: { onMessage(fn) { cb = fn; }, send() {}, stop() {} },
    brain: { turn: async (b, ev, onPartial) => { prompts.push(ev.line); return turn(b, ev, onPartial); }, scopeOf: async () => ({ surface: 'agent', chatId: 'wren', pinned: true }) },
    store: { recordThread() {} },
    identity: {
      build: (m) => ({ ...m, line: `${m.senderName}@[eGPT Admin].wa (${m.hhmm}) #${m.msgId}: ${m.body}` }),
      spineEvent: async (surface, chatId) => ({ surface, chatId, chatName: 'eGPT Admin', node: 'wa' }),
    },
    router: { resolve: () => 'wren' },
    gating: { async decide() { return { mode: 'accum', receives: true, mayReply: true, sendToEgpt: 'mode' }; }, surfaces: () => true },
    sender: { open() { return { update() {}, fail() {}, async finish() {}, confirmedId: Promise.resolve(null) }; } },
    transcript, heartbeats: { runDue() {} },
    readTranscript: async (chatId) => fileOf(files, `slug-${chatId}/transcript.md`) || null,
    clock: { now: () => clock.t }, timeZone: ZONE, labelOf,
  });
  spine.start();
  const emit = (body, { msgId, hhmm, senderName = 'anrodriguez' }) => cb({ surface: 'whatsapp', node: 'wa', chatId: 'admin', chatName: 'eGPT Admin', senderId: 'u-1', senderName, msgId, hhmm, ts: clock.t, body, kind: 'text', raw: {} });
  return { spine, files, records, prompts, clock, transcript, emit, room: () => fileOf(files, ROOM), chat: () => fileOf(files, CHAT) };
}

describe('a being\'s own line is spoken by the being (defect 2)', () => {
  it('the CLI\'s own answer to a finished task is recorded as wren, never someone@ — in the chat and in its room', async () => {
    // live: `someone@[eGPT Admin].wa (16:33): Listo, `mod` ya está configurado en kg. …`
    const h = build();
    await h.spine.wakeOnBackground({ being: 'wren', surface: 'whatsapp', chatId: 'admin', summaries: ['Build Haiku moderator being with /ban'], reply: 'Listo, `mod` ya está configurado en kg.' });
    expect(h.chat()).toContain('wren@[eGPT Admin].wa (16:33): Listo, `mod` ya está configurado en kg.');
    expect(h.room()).toContain('wren@[eGPT Admin].wa (16:33): Listo, `mod` ya está configurado en kg.');
    expect(h.chat() + h.room()).not.toContain('someone@');
  });

  it('…so it is wren\'s accum boundary: the next turn is not handed what it already answered', async () => {
    const h = build();
    await h.emit('w qué le pasa a E en An-physics?', { msgId: '118424', hhmm: '12:01' });
    await h.spine.wakeOnBackground({ being: 'wren', surface: 'whatsapp', chatId: 'admin', summaries: ["Diagnose E's stuck An-physics thread — completed"], reply: 'E ya respondió en An-physics.' });
    expect(contextSinceLastTurn(h.chat(), { being: ['wren'] }).blocks).toEqual([]);
  });
});

describe('the node\'s own lines are spoken by system (defect 2, operator ruling 2026-12-09)', () => {
  // boot's labelOf: an agent's name, '' for anything else — so 'system' rendered someone@
  const bootLabel = (b) => ({ egpt: 'E', wren: 'wren' }[String(b ?? '').toLowerCase()] ?? '');
  const ev = { surface: 'whatsapp', chatId: 'admin', chatName: 'eGPT Admin', node: 'wa', ts: Date.UTC(2026, 11, 8, 21, 48), body: '/e pair', line: 'An@[eGPT Admin].wa (16:48) #116506: /e pair', kind: 'text' };

  it('a command reply is system@, not someone@', async () => {
    // live: `someone@[eGPT Admin].wa (16:48): pairing code: 93527024`
    const files = new Map();
    const transcript = createTranscript({ contacts: { resolve: async () => 'slug-admin' }, io: memIo(files), timeZone: ZONE, labelOf: bootLabel, now: () => new Date(Date.UTC(2026, 11, 8, 21, 48)) });
    const { send, wrapRun } = wrapCommandsForTranscript({ send: async () => ({ ok: true }), transcript });
    await transcript.log(ev);
    await wrapRun(async (e) => { await send(e.chatId, 'pairing code: 93527024'); })(ev);
    expect(fileOf(files, CHAT)).toContain('system@[eGPT Admin].wa (16:48): pairing code: 93527024');
    expect(fileOf(files, CHAT)).not.toContain('someone@');
  });

  it('a system@ line is never a being\'s accum boundary, whatever the being is called', () => {
    const text = [
      'E@[eGPT Admin].wa (16:40): listo',
      'An@[eGPT Admin].wa (16:48) #116506: /e pair',
      'system@[eGPT Admin].wa (16:48): pairing code: 93527024',
    ].join('\n\n');
    expect(contextSinceLastTurn(text, { being: ['E', 'egpt'] }).blocks).toEqual(text.split('\n\n').slice(1));
    expect(contextSinceLastTurn(text, { being: ['system'] }).blocks).toEqual(text.split('\n\n'));
    expect(contextSinceLastTurn(text, { being: ['E', 'system'] }).blocks).toEqual(text.split('\n\n').slice(1));
    expect(joinTranscripts([{ text }], { being: ['system'], now: Date.UTC(2026, 11, 8, 21, 50), timeZone: ZONE })).toBe(text);
  });
});

describe('streams stay in the file (operator ruling 2026-12-09)', () => {
  it('the train is in the file above the settled reply, and reaches the app through onRecord', async () => {
    // live: `wren@[eGPT Admin].wa (14:14): (streaming) kg's spine isn't lagging. …` above the same reply, settled
    const h = build({
      at: Date.UTC(2026, 11, 9, 19, 14),
      turn: async (_b, _ev, onPartial) => {
        onPartial("kg's spine isn't lagging.");
        onPartial("kg's spine isn't lagging. The alert came from do.");
        return { text: "kg's spine isn't lagging. The alert came from do.", being: 'wren' };
      },
    });
    await h.emit('w why is the spine on kg lagging?', { msgId: '118921', hhmm: '14:14' });
    await new Promise((r) => setTimeout(r, 0));
    expect(blocks(h.chat())).toEqual([
      'anrodriguez@[eGPT Admin].wa (14:14) #118921: w why is the spine on kg lagging?',
      "wren@[eGPT Admin].wa (14:14): (streaming) kg's spine isn't lagging. The alert came from do.",
      "wren@[eGPT Admin].wa (14:14): kg's spine isn't lagging. The alert came from do.",
    ]);
    const path = [...h.files.keys()].find((p) => norm(p).endsWith(CHAT));
    expect(h.records.filter((r) => r.streaming != null)).toEqual([
      { path, being: 'wren', streaming: "kg's spine isn't lagging." },
      { path, being: 'wren', streaming: "kg's spine isn't lagging. The alert came from do." },
    ]);
    expect(h.records.filter((r) => !r.turn).at(-1)).toEqual({ path, entry: "wren@[eGPT Admin].wa (14:14): kg's spine isn't lagging. The alert came from do." });
  });

  it('a withheld reply stays written — it is the being\'s accum boundary', async () => {
    const files = new Map();
    const t = createTranscript({ contacts: { resolve: async () => 'slug-admin' }, io: memIo(files), timeZone: ZONE, labelOf: (b) => ({ egpt: 'E' }[b] ?? ''), now: () => new Date(Date.UTC(2026, 11, 9, 19, 18)) });
    const ev = { surface: 'whatsapp', chatId: 'admin', chatName: 'eGPT Admin', node: 'wa', ts: Date.UTC(2026, 11, 9, 19, 18), body: 'typing "e" beginning the message', line: 'anrodriguez@[eGPT Admin].wa (14:18) #118937: typing "e" beginning the message', kind: 'text' };
    await t.log(ev);
    await t.logStream(ev, '', '…', { being: 'egpt' });
    await t.log(ev, { text: '…', being: 'egpt', surfaced: false });
    const text = fileOf(files, CHAT);
    expect(text).toContain('E@[eGPT Admin].wa (14:18): (not surfaced) …');
    expect(contextSinceLastTurn(text, { being: ['E', 'egpt'] }).blocks).toEqual([]);
  });
});

describe('a system notice handed to a being is a line spoken by egpt (defect 3)', () => {
  it('the background-task notice is egpt@[chat] in the prompt and in the room, never a bare [egpt] block', async () => {
    // live room: `[egpt] A background task you started has finished: Diagnose E's stuck An-physics thread — completed.`
    const h = build({ at: Date.UTC(2026, 11, 9, 17, 6) });
    await h.spine.wakeOnBackground({ being: 'wren', surface: 'whatsapp', chatId: 'admin', summaries: ["Diagnose E's stuck An-physics thread — completed"] });
    const notice = "egpt@[eGPT Admin].wa (12:06): A background task you started has finished: Diagnose E's stuck An-physics thread — completed. Verify its result and report to the chat.";
    expect(h.prompts).toEqual([notice]);
    expect(blocks(h.room())).toContain(notice);
    expect(blocks(h.room()).filter((b) => b.startsWith('[egpt]'))).toEqual([]);
  });
});

describe('the room transcript (defect 4)', () => {
  const scope = { surface: 'agent', chatId: 'wren' };
  const ev = { surface: 'whatsapp', chatId: 'admin', chatName: 'eGPT Admin', node: 'wa' };
  const make = (files, clock) => createTranscript({ contacts: { resolve: async (_s, c) => `slug-${c}` }, io: memIo(files), timeZone: ZONE, labelOf: (b) => b ?? '', now: () => new Date(clock.t) });
  const STATUS = "Rodz@[eGPT Admin].wa (12:04) #118520: [re #118518] 🐦 wren: ⚙️ background work (1):\n• running: Diagnose E's stuck An-physics thread · <1 min 🏰<kg>";

  it('a line already recorded there (same chat + id) is not written again — whatever was glued under it on disk', async () => {
    // live room, lines 134-137 and again 152: the old headless `[egpt] …` block made the first copy a different entry
    const files = new Map();
    const clock = { t: Date.UTC(2026, 11, 9, 19, 14) };
    const t = make(files, clock);
    await t.logRoom(ev, scope, { lines: ['anrodriguez@[eGPT Admin].wa (12:01) #118424: w qué le pasa a E en An-physics?'] });
    const room = [...files.keys()].find((p) => norm(p).endsWith(ROOM));
    files.set(room, files.get(room) + `${STATUS}\n\n[egpt] A background task you started has finished: Diagnose E's stuck An-physics thread — completed.\n\n`);
    const fresh = make(files, clock);   // a new process: the seen set comes from the file
    await fresh.logRoom(ev, scope, { lines: [STATUS, 'anrodriguez@[eGPT Admin].wa (14:14) #118921: w why is the spine on kg lagging?'] });
    expect(files.get(room).split('#118520').length - 1).toBe(1);
    expect(files.get(room)).toContain('#118921: w why is the spine on kg lagging?');
  });

  it('a day mark reflects when the line was said, not when it was handed over', async () => {
    // live room: `[ 2026-12-09 ]` above yesterday's 16:22 … 16:48 lines, handed at 09:13 with the prompt
    const files = new Map();
    const clock = { t: Date.UTC(2026, 11, 9, 1, 48) };            // 2026-12-08 20:48 in ZONE
    const t = make(files, clock);
    await t.logRoom({ ...ev, chatName: 'wren', node: 'app' }, scope, { lines: ['An@[wren].app (20:48) #1: merged?'], reply: { text: 'merged', being: 'wren' } });
    clock.t = Date.UTC(2026, 11, 9, 14, 13);                       // 2026-12-09 09:13
    await t.logRoom(ev, scope, { lines: [
      'Rodz@[eGPT Admin].wa (16:22) #116402: [re #116396] 🐦 wren: Hoy no se ⏳ 🏰<kg>',
      'An@[eGPT Admin].wa (16:48) #116506: /e pair',
      'An@[eGPT Admin].wa (09:13) #117819: w 3n SI+Un grupo yen, porfa use opus55 default para E',
    ] });
    const room = fileOf(files, ROOM);
    expect(room.indexOf('[ 2026-12-09 ]')).toBeGreaterThan(room.indexOf('#116506: /e pair'));
    expect(blocks(room).slice(-2)).toEqual(['[ 2026-12-09 ]', 'An@[eGPT Admin].wa (09:13) #117819: w 3n SI+Un grupo yen, porfa use opus55 default para E']);
  });

  it('a day the chat itself marked rides along with the lines it dates', async () => {
    const files = new Map();
    const clock = { t: Date.UTC(2026, 11, 9, 4, 50) };            // 2026-12-08 23:50
    const t = make(files, clock);
    await t.logRoom(ev, scope, { lines: ['An@[eGPT Admin].wa (23:50) #1: tarde'] });
    clock.t = Date.UTC(2026, 11, 9, 14, 0);                        // 2026-12-09 09:00
    await t.logRoom(ev, scope, { lines: ['An@[eGPT Admin].wa (23:55) #2: muy tarde', '[ 2026-12-09 ]', 'An@[eGPT Admin].wa (00:10) #3: ya es mañana', 'An@[eGPT Admin].wa (09:00) #4: buenos días'] });
    expect(blocks(fileOf(files, ROOM))).toEqual([
      'An@[eGPT Admin].wa (23:50) #1: tarde',
      'An@[eGPT Admin].wa (23:55) #2: muy tarde',
      '[ 2026-12-09 ]',
      'An@[eGPT Admin].wa (00:10) #3: ya es mañana',
      'An@[eGPT Admin].wa (09:00) #4: buenos días',
    ]);
  });
});

describe('old shapes on disk still read', () => {
  it('a (streaming) block and a headless [egpt] block written before this change parse as they always did', () => {
    const text = [
      'An@[eGPT Admin].wa (14:14) #118921: w why?',
      'wren@[eGPT Admin].wa (14:14): (streaming) pensando',
      'wren@[eGPT Admin].wa (14:14): listo',
      '[egpt] A background task you started has finished: x.',
      'E@[eGPT Admin].wa (14:18): (not surfaced) …',
    ].join('\n\n');
    const at = Date.UTC(2026, 11, 9, 19, 20);
    expect(transcriptEntries(text, { at, timeZone: ZONE }).map((e) => [e.sender, e.tag, e.body])).toEqual([
      ['An', null, 'w why?'],
      ['wren', 'streaming', 'pensando'],
      ['wren', null, 'listo\n\n[egpt] A background task you started has finished: x.'],
      ['E', 'withheld', '…'],
    ]);
    expect(contextSinceLastTurn(text, { being: ['wren'] }).blocks).toEqual(['E@[eGPT Admin].wa (14:18): (not surfaced) …']);
  });
});
