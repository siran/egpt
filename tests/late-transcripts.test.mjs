// late-transcripts.test.mjs — a node with a `synced` rung: the other node's transcript found by chat id in a folder of
// another name, and the texts its wait missed recorded later as the note's outcome, waking nobody.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTranscriptsOf, emptyState, ensureContact, patchBeing } from '../src/conversations-state.mjs';
import { createLateTranscripts } from '../src/spine/late-transcripts.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { createGating } from '../src/spine/gating.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { createTranscript } from '../src/spine/transcript.mjs';
import { buildTranscriptionPipeline } from '../src/transcription-pipeline.mjs';
import { voiceArrivalBody, voiceFailedBody, voiceTranscriptBody, UNREACHABLE } from '../src/incoming-media.mjs';
import { transcriptAppend, untranscribedNotes, bodyForMessageId } from '../src/transcript-log.mjs';
import { formatDispatchLine } from '../src/dispatch-line.mjs';
import { mediaIndexLine } from '../src/media-save.mjs';
import { mediaIndexFile } from '../src/room-core.mjs';

const CHAT = '!fulano:beeper.local', SIDE = '!side:beeper.local';
const T0 = Date.UTC(2026, 11, 20, 10, 0), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const homes = [];
const home = () => { const d = mkdtempSync(join(tmpdir(), 'egpt-late-')); homes.push(d); return d; };
afterEach(() => { for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true }); });

const line = (body, o = {}) => formatDispatchLine({ senderName: 'Fulano', chatName: 'Fulano', node: 'wa', body, ts: T0, ...o });
const doc = (chatId, ...lines) => lines.reduce((t, body, i) => t + transcriptAppend({ existing: i > 0, body, name: 'x', surface: 'whatsapp', slug: 'x', chatId }), '');
const put = (path, text, at = T0) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); utimesSync(path, at / 1000, at / 1000); return path; };
const theirText = (audio, text) => line(voiceTranscriptBody(text, { durationSec: 11, audioHash: sha(audio) }), { replyToId: 'n' });

describe('createTranscriptsOf — a chat\'s transcripts by chat id', () => {
  it('an older file with no chat_id: by the folder that node\'s own conversations.yaml gives the chat', async () => {
    const root = join(home(), 'whatsapp');
    const there = put(join(root, 'Fulano-aB3xYz', 'transcript.do.md'), line('hola'));
    put(join(root, 'Mengano', 'transcript.do.md'), line('hola'));
    const stateOf = async (node) => (node === 'do' ? { contacts: { whatsapp: { [CHAT]: { conversation_path: '.egpt/conversations/whatsapp/Fulano-aB3xYz' }, [SIDE]: { conversation_path: '.egpt/conversations/whatsapp/Fulano-aB3xYz', transcript: 'Side' } } } } : null);
    const of = createTranscriptsOf({ now: () => 0, stateOf });
    expect(await of(join(root, 'Fulano'), CHAT, 'do')).toEqual([there]);
    expect(await of(join(root, 'Fulano'), SIDE, 'do')).toEqual([]);
  });

  it('finds a folder of another name and a side group\'s file, never another chat\'s, another node\'s or an archived one', async () => {
    const root = home(), of = createTranscriptsOf({ now: () => 0 });
    const there = put(join(root, 'Fulano-aB3xYz', 'transcript.do.md'), doc(CHAT, line('hola')));
    const side = put(join(root, 'Fulano-aB3xYz', 'transcript-Side.do.md'), doc(SIDE, line('hola')));
    put(join(root, 'Fulano', 'transcript.kg.md'), doc(CHAT, line('hola')));
    put(join(root, 'Otro', 'transcript.do.md'), doc('!otro:beeper.local', line('hola')));
    put(join(root, 'Fulano-archived-2612010000', 'transcript.do.md'), doc(CHAT, line('hola')));
    expect(await of(join(root, 'Fulano'), CHAT, 'do')).toEqual([there]);
    expect(await of(join(root, 'Fulano'), SIDE, 'do')).toEqual([side]);
  });
  it('walks the folders once a minute, however often it is asked', async () => {
    const root = home(); let t = 0;
    const of = createTranscriptsOf({ now: () => t });
    mkdirSync(join(root, 'Fulano'));
    expect(await of(join(root, 'Fulano'), CHAT, 'do')).toEqual([]);
    const there = put(join(root, 'B', 'transcript.do.md'), doc(CHAT, line('hola')));
    t = 59_999;
    expect(await of(join(root, 'Fulano'), CHAT, 'do')).toEqual([]);
    t = 60_000;
    expect(await of(join(root, 'Fulano'), CHAT, 'do')).toEqual([there]);
  });
});

describe('the synced rung, the folder named differently on the other node', () => {
  const rung = (root, onSleep = () => {}, asked = []) => {
    let clock = 0;
    const of = createTranscriptsOf({ now: () => clock });
    return { clock: () => clock, pipe: buildTranscriptionPipeline({
      profile: { fallback_order: ['do'], do: { type: 'synced', from: 'do', wait_s: 300, poll_ms: 2000 } }, ownNode: 'kg',
      now: () => clock, sleep: async (ms) => { clock += ms; onSleep(clock); },
      transcriptsOf: (...a) => { asked.push(a); return of(...a); },
    }) };
  };
  const ask = (root, r, chat = CHAT) => r.pipe.transcribe(put(join(root, 'a.ogg'), 'OGG'), { synced_dir: join(root, 'whatsapp', 'Fulano'), synced_chat: chat });

  it('REPRODUCE: reads the sibling folder\'s transcript of the same chat', async () => {
    const root = home();
    put(join(root, 'whatsapp', 'Fulano-aB3xYz', 'transcript.do.md'), doc(CHAT, theirText('OGG', 'hola')));
    expect(await ask(root, rung(root))).toBe('hola');
  });
  it('the folder may appear during the wait', async () => {
    const root = home();
    const r = rung(root, (t) => { if (t === 10_000) put(join(root, 'whatsapp', 'Fulano-aB3xYz', 'transcript.do.md'), doc(CHAT, theirText('OGG', 'hola'))); });
    expect(await ask(root, r)).toBe('hola');
    expect(r.clock()).toBe(60_000);
  });
  it('a side group is found beside its parent\'s file; this folder\'s own file of the chat needs no search', async () => {
    const root = home(), dir = join(root, 'whatsapp', 'Fulano'), asked = [];
    put(join(dir, 'transcript.do.md'), doc(CHAT, theirText('OGG', 'del padre').replace(sha('OGG').slice(0, 8), '00000000')));
    put(join(dir, 'transcript-Side.do.md'), doc(SIDE, theirText('OGG', 'del lado')));
    expect(await ask(root, rung(root, undefined, asked), SIDE)).toBe('del lado');
    asked.length = 0;
    expect(await ask(root, rung(root, undefined, asked))).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe('untranscribedNotes', () => {
  it('arrived and never settled, failed, backlog (with its file); never one with a text, nor its late text', () => {
    const t = doc(CHAT, line(voiceArrivalBody({ durationSec: 3 }), { msgId: 'a' }),
      line(voiceArrivalBody({}), { msgId: 'b' }), line(voiceFailedBody('no transcript'), { replyToId: 'b' }),
      line(`${voiceFailedBody('backlog')}\n(audio) [saved: media/c.ogg]`, { msgId: 'c' }),
      line(voiceArrivalBody({}), { msgId: 'd' }), line(voiceTranscriptBody('hola'), { replyToId: 'd' }),
      line(voiceFailedBody('backlog'), { msgId: 'e' }), line(voiceTranscriptBody('tarde'), { replyToId: 'e' }));
    expect(untranscribedNotes(t, { at: T0 }).map((n) => [n.id, n.sender, n.saved, n.ts])).toEqual([['a', 'Fulano', null, T0], ['b', 'Fulano', null, T0], ['c', 'Fulano', 'c.ogg', T0]]);
    expect(bodyForMessageId(t, 'e')).toBe('(voice transcription) tarde');   // the late text is what a reply to it quotes
  });
});

// This node (kg): its folder "Fulano" with two notes, one timed out and one backlog; do's folder has another name.
function node({ report = [], pending = () => false, at = T0 + HOUR } = {}) {
  const root = home(), dir = join(root, 'whatsapp', 'Fulano'), path = join(dir, 'transcript.kg.md');
  put(join(dir, 'media', 'x-1.ogg'), 'OGG1');
  put(join(dir, 'media', 'x-2.ogg'), 'OGG2');
  put(join(dir, 'media', mediaIndexFile()), mediaIndexLine({ ts: T0, senderName: 'Fulano', kind: 'audio', msgId: '101', savedName: 'x-1.ogg' }));
  put(path, doc(CHAT, line(voiceArrivalBody({ durationSec: 11 }), { msgId: '1220-100000' }), line(voiceFailedBody('no transcript'), { replyToId: '1220-100000' }),
    line(`${voiceFailedBody('backlog')}\n(audio) [saved: media/x-2.ogg]`, { msgId: '1220-100001' })));
  const clock = { at };
  const state = patchBeing(ensureContact(emptyState(), 'whatsapp', CHAT, { pushedName: 'Fulano' }).state, 'whatsapp', CHAT, 'e', { mode: 'on' });
  const said = [], turns = [];
  const spine = createSpine({
    bridge: { onMessage() {}, send: (...a) => said.push(a), stop() {} },
    brain: { async turn(being, ev) { turns.push(ev); return { text: 'ok', being }; } },
    identity: createIdentity({ now: () => clock.at }), router: { resolve: () => 'e' },
    gating: createGating({ getConfig: () => ({}), loadState: async () => state, defaultKey: 'e' }),
    sender: { open() { said.push('open'); return { activate() {}, update() {}, fail() {}, async finish() {} }; } },
    transcript: createTranscript({
      contacts: { resolve: async () => 'Fulano', transcriptTarget: async () => ({ slug: 'Fulano', room: { baseDir: () => dir }, path }) },
      now: () => new Date(clock.at), io: { appendFile, mkdir, existsSync },
    }),
    heartbeats: { runDue() {} }, clock: { now: () => clock.at }, turnTimeoutMs: 0,
  });
  const make = () => createLateTranscripts({
    nodes: ['do'], transcriptsOf: createTranscriptsOf({ now: () => clock.at }),
    chats: async () => [{ surface: 'whatsapp', chatId: CHAT, chatName: 'Fulano', path }, { surface: 'whatsapp', chatId: SIDE, chatName: 'none', path: null }],
    platformIdOf: (chatId, id) => (id === '1220-100000' ? '101' : null), pending,
    deliver: (body, from) => spine.handleInbound({ body, from }),
    report: async (r) => { report.push(r); }, statePath: join(root, 'state', 'late.json'), now: () => clock.at,
  });
  let late = make();
  return {
    root, path, said, turns, report, text: () => readFileSync(path, 'utf8'), restart: () => { late = make(); },
    after: async (ms) => { clock.at += ms; await late.tick(); },
    theirs: (...lines) => put(join(root, 'whatsapp', 'Fulano-aB3xYz', 'transcript.do.md'), doc(CHAT, ...lines), clock.at),
  };
}

describe('the sweep', () => {
  it('REPRODUCE: a text written after the wait is recorded as the note\'s outcome, backlog note included; no turn, nothing said', async () => {
    const n = node(), before = n.text();
    n.theirs(theirText('OGG1', 'uno'), theirText('OGG2', 'dos'));
    await n.after(5 * MIN - 1);
    expect(n.text()).toBe(before);
    await n.after(1);
    expect(n.text()).toBe(before
      + `Fulano@[Fulano].wa (11:05): [re #1220-100000] (voice transcription, 11s, audio ${sha('OGG1').slice(0, 8)}) uno\n\n`
      + `Fulano@[Fulano].wa (11:05): [re #1220-100001] (voice transcription, 11s, audio ${sha('OGG2').slice(0, 8)}) dos\n\n`);
    expect([n.turns, n.said, n.report]).toEqual([[], [], []]);
    const once = n.text();
    await n.after(HOUR);
    expect(n.text()).toBe(once);                       // recorded once
  });
  it('leaves alone a note whose outcome is still coming, and one older than the window', async () => {
    const n = node({ pending: (c, id) => id === '1220-100000' });
    n.theirs(theirText('OGG1', 'uno'));
    await n.after(5 * MIN);
    expect(n.text()).not.toContain('uno');
    const old = node({ at: T0 + 8 * DAY });
    old.theirs(theirText('OGG1', 'uno'));
    appendFileSync(old.path, `${line('hola', { ts: T0 + 8 * DAY, msgId: 'z' })}\n\n`);
    utimesSync(old.path, (T0 + 8 * DAY) / 1000, (T0 + 8 * DAY) / 1000);
    await old.after(5 * MIN);
    expect(old.text()).not.toContain('uno');
    expect(old.report).toEqual([]);
  });
  it('once a day, from 09:00, reports what is left: across a restart too, and nothing when none is left', async () => {
    const n = node({ at: T0 - 2 * HOUR });             // 08:00
    await n.after(5 * MIN);
    expect(n.report).toEqual([]);
    await n.after(HOUR);
    expect(n.report).toEqual([{ count: 2, chats: 'Fulano (2)' }]);
    n.restart();
    await n.after(HOUR);
    expect(n.report).toHaveLength(1);
    n.theirs(theirText('OGG1', 'uno'));
    await n.after(DAY);
    expect(n.report.slice(1)).toEqual([{ count: 1, chats: 'Fulano' }]);
    n.theirs(theirText('OGG1', 'uno'), theirText('OGG2', 'dos'));
    await n.after(DAY);
    expect(n.report).toHaveLength(2);
  });
});

describe('a note whose transcriber could not be reached', () => {
  const profile = { fallback_order: ['far'], far: { type: 'whisper-server-remote', endpoint: 'http://192.0.2.1:9', token: 'k', cooldown_ms: 1000 } };
  const failed = (body) => ({ chatId: CHAT, chatName: 'Fulano', network: 'whatsapp', senderName: 'Fulano', msgKey: '101', displayId: '1220-100000', msgTs: T0, voiceLine: 'outcome', isTranscriptFromVoice: true, body });

  // The worker: up, down (the probe fails) or deaf to the file (422). Its note's arrival and failure go through the spine.
  async function world() {
    const root = home(), dir = join(root, 'whatsapp', 'Fulano'), path = join(dir, 'transcript.kg.md'), statePath = join(root, 'state', 'late.json');
    put(join(dir, 'media', 'x-1.ogg'), 'OGG1');
    put(join(dir, 'media', mediaIndexFile()), mediaIndexLine({ ts: T0, senderName: 'Fulano', kind: 'audio', msgId: '101', savedName: 'x-1.ogg' }));
    const clock = { at: T0 }, worker = { up: false, status: null, tries: [] }, turns = [], said = [];
    const state = patchBeing(ensureContact(emptyState(), 'whatsapp', CHAT, { pushedName: 'Fulano' }).state, 'whatsapp', CHAT, 'e', { mode: 'mention' });
    let late;
    const spine = createSpine({
      bridge: { onMessage() {}, send: (...a) => said.push(a), stop() {} },
      brain: { async turn(being, ev) { turns.push(ev); return { text: 'ok', being }; } },
      identity: createIdentity({ now: () => clock.at }), router: { resolve: () => 'e' },
      gating: createGating({ getConfig: () => ({}), loadState: async () => state, defaultKey: 'e' }),
      sender: { open() { return { activate() {}, update() {}, fail() {}, async finish() {} }; } },
      transcript: createTranscript({ contacts: { resolve: async () => 'Fulano', transcriptTarget: async () => ({ slug: 'Fulano', room: { baseDir: () => dir }, path }) }, now: () => new Date(clock.at), io: { appendFile, mkdir, existsSync } }),
      heartbeats: { runDue() {} }, clock: { now: () => clock.at }, turnTimeoutMs: 0,
      lateTranscripts: { tick: () => late.tick(), noteVoice: (ev) => late.noteVoice(ev) },
    });
    const pipe = buildTranscriptionPipeline({
      profile, now: () => clock.at,
      reachable: async () => { worker.tries.push((clock.at - T0) / MIN); return worker.up; },
      transcribeViaEndpoint: async () => { if (worker.status) throw Object.assign(new Error('worker 422: no transcript'), { status: worker.status }); return 'hola tarde'; },
    });
    const make = () => createLateTranscripts({
      transcribe: pipe.transcribe, transcriptOf: async () => path, platformIdOf: () => '101',
      deliver: (body, from) => spine.handleInbound({ body, from }), statePath, now: () => clock.at,
    });
    late = make();
    const meta = {};
    await pipe.transcribe(join(dir, 'media', 'x-1.ogg'), {}, () => {}, meta);
    await spine.handleInbound({ body: voiceArrivalBody({ durationSec: 4 }), from: { ...failed(''), voiceLine: 'arrival', isTranscriptFromVoice: false } });
    const body = voiceFailedBody(meta.error ?? 'no transcript');
    await spine.handleInbound({ body, from: failed(body) });
    await new Promise((r) => setTimeout(r, 20));
    worker.tries.length = 0;
    return {
      worker, turns, said, statePath, error: meta.error, text: () => readFileSync(path, 'utf8'), restart: () => { late = make(); },
      until: async (min) => { while (clock.at < T0 + min * MIN) { clock.at += MIN; await late.tick(); } },
      queued: () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).retry.length : 0),
    };
  }

  it('is tried after 1, 5 and 30 minutes, then hourly; the text is recorded once it answers, waking nobody; kept across a restart', async () => {
    const w = await world();
    expect(w.error).toBe(UNREACHABLE);
    expect(w.queued()).toBe(1);
    const turns = w.turns.length;
    await w.until(100);
    expect(w.worker.tries).toEqual([1, 5, 30, 90]);
    w.restart();
    w.worker.up = true;
    await w.until(149);
    expect(w.text()).not.toContain('hola tarde');
    await w.until(150);
    expect(w.text()).toContain(`[re #1220-100000] (voice transcription, audio ${sha('OGG1').slice(0, 8)}) hola tarde`);
    expect([w.turns.length, w.said, w.queued()]).toEqual([turns, [], 0]);
  });

  it('is given up after a day', async () => {
    const w = await world();
    await w.until(30 * 60);
    expect([w.queued(), w.worker.tries.at(-1) <= 25.6 * 60, w.worker.tries.length > 20]).toEqual([0, true, true]);
  });

  it('a worker that answers it has no text for the file ends the retries', async () => {
    const w = await world();
    w.worker.up = true; w.worker.status = 422;
    await w.until(10);
    expect([w.worker.tries, w.queued()]).toEqual([[1], 0]);
  });
});

describe('which failures say unreachable', () => {
  const rung = (over) => ({ fallback_order: ['far'], far: { type: 'whisper-server-remote', endpoint: 'http://192.0.2.1:9', token: 'k' }, ...over });
  const said = async (fail, o = {}) => {
    const d = home(), meta = {};
    put(join(d, 'a.ogg'), `OGG ${Math.random()}`);
    const pipe = buildTranscriptionPipeline({ profile: rung(o.profile), transcribeViaEndpoint: async () => { throw fail; }, cli: async () => null, residentServing: () => null, ...(o.reachable ? { reachable: o.reachable } : {}) });
    await pipe.transcribe(join(d, 'a.ogg'), {}, () => {}, meta);
    const again = {};
    put(join(d, 'b.ogg'), 'OGG b');
    await pipe.transcribe(join(d, 'b.ogg'), {}, () => {}, again);   // in the cooldown
    return [meta.error ?? null, again.error ?? null];
  };
  it('a probe, a connection or a silence that fails; not a refusal of the file or an error the worker answered', async () => {
    const both = [UNREACHABLE, UNREACHABLE];
    expect(await said(new Error('x'), { reachable: async () => false })).toEqual(both);
    expect(await said(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }))).toEqual(both);
    expect(await said(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))).toEqual(both);
    expect(await said(Object.assign(new Error('connect'), { code: 'ECONNRESET' }), { profile: { fallback_order: ['far', 'cli'], cli: { type: 'whisper-cli' } } })).toEqual(both);
    expect(await said(Object.assign(new Error('worker 500'), { status: 500 }))).toEqual([null, null]);
    expect((await said(Object.assign(new Error('worker 422'), { status: 422 })))[0]).toBeNull();
    expect((await said(Object.assign(new Error('gone'), { code: 'ENOENT' })))[0]).toBeNull();
  });
});
