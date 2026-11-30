// retry-team-topic.test.mjs — /<handle> retry typed in a chatbox's team topic (a view of the visitor's conversation):
// the visitor's last line, left without a reply (the service restarted mid-conversation), is answered again as the
// visitor, through the normal turn path. The line is not recorded twice, the visitor sees no command, system or team
// line, and the confirmation stays in the topic. A real boot, a real loopback chatbox, the Telegram limb over a fake Bot API.
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-retry-team-topic-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs, existsSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { dirname, join } from 'node:path';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { boot } from '../src/spine/boot.mjs';
import { startTelegramBridge } from '../src/bridges/telegram.mjs';
import { emptyState } from '../src/conversations-state.mjs';
import { ROOMS_FILE } from '../src/rooms-file.mjs';

// A test ends on its last reply; the chatbox limb's stop then settles once that is in state/http-messages.
let stopHttp = null;
afterEach(async () => {
  await stopHttp?.();
  stopHttp = null;
  await fs.rm(ROOMS_FILE, { force: true });
  await fs.rm(join(_HOME, 'state'), { recursive: true, force: true });
  await fs.rm(join(_HOME, 'conversations'), { recursive: true, force: true });   // a surviving folder is never re-written: each test starts on none
});
afterAll(async () => { try { await fs.rm(_HOME, { recursive: true, force: true }); } catch {} });

const TOKEN = '123456:FAKE-team-topic-token';
const ME = { id: 99, is_bot: true, username: 'edw_bot', can_read_all_group_messages: true };
const GROUP = -1001234;
const TOPIC = `tg:${GROUP}/77`;               // the first topic the fake makes
const CHAT = { id: GROUP, type: 'supergroup', title: 'Contoso Chatbox', is_forum: true };
const ANA = { id: 55, is_bot: false, first_name: 'Ana' };

function fakeApi() {
  const calls = [];
  const queue = [];
  let parked = null, nextId = 500, updateId = 1000, nextThread = 77;
  const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
  const err = (code, description) => ({ status: code, json: async () => ({ ok: false, error_code: code, description }) });
  const answers = {
    getMe: () => ok(ME),
    sendMessage: (b) => ok({ message_id: nextId++, chat: { id: Number(b.chat_id) }, text: b.text }),
    editMessageText: () => ok(true),
    deleteMessage: () => ok(true),
    setMessageReaction: () => ok(true),
    createForumTopic: (b) => ok({ message_thread_id: nextThread++, name: b.name, icon_color: 7322096 }),
  };
  const fetch = async (url, init) => {
    const method = url.split('/').pop();
    const call = { method, body: JSON.parse(init.body) };
    calls.push(call);
    if (method === 'getUpdates') {
      if (queue.length) return queue.shift();
      return new Promise((resolve, reject) => {
        parked = resolve;
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const res = await answers[method](call.body);
    call.out = await res.json();
    return res;
  };
  const push = (r) => { if (parked) { const p = parked; parked = null; p(r); } else queue.push(r); };
  return {
    fetch, calls, answers, err,
    updates: (...msgs) => push(ok(msgs.map((message) => ({ update_id: ++updateId, message })))),
    of: (method) => calls.filter((c) => c.method === method),
  };
}
let mid = 300;
const now = () => Math.floor(Date.now() / 1000);
const inTopic = (text, over = {}) => ({ message_id: ++mid, date: now(), chat: CHAT, from: ANA, text, is_topic_message: true, message_thread_id: 77, ...over });

function memIo() {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    files,
    appendFile: async (path, data) => files.set(path, `${files.get(path) ?? ''}${data}`),
    writeFile: async (path, data) => files.set(path, String(data)),
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); },
  };
}
// A resumed session keeps its id; a fresh one mints the next (sess-1, sess-2, …).
const hold = { p: null };   // a test's gate: a line with ESPERA waits on it
function brain(turns) {
  let minted = 0;
  return (opts) => {
    const id = opts.sessionId ?? `sess-${++minted}`;
    return {
      sessionId: id,
      async turn(m) {
        turns.push({ cwd: opts.cwd, m, session: id, resumed: opts.sessionId ?? null });
        if (m.includes('ESPERA') && hold.p) await hold.p;
        return { text: `respuesta a ${m.split('\n').at(-1)}`, sessionId: id };
      },
      close() {},
    };
  };
}

const ID_KEY = 'dummy-chatbox-key-not-a-secret';
const signed = (who, s = 3600) => {
  const body = Buffer.from(JSON.stringify({ ...who, exp: Math.floor(Date.now() / 1000) + s })).toString('base64url');
  return `${body}.${createHmac('sha256', ID_KEY).update(body).digest('base64url')}`;
};
const JP = { abrin: 'IEV', user_type: 'P', short_name: 'Juan Pérez', username: 'jperez' };
const ML = { abrin: 'IEV', user_type: 'R', short_name: 'María López', username: 'mlopez' };
const CONTOSO_TITLE = '{abrin} {user_type} {short_name} ({username})';

const AGENTS = { edu: { configuration: 'egpt', name: 'Edu', handles: ['edu'], body_emoji: '🦉' } };
// realFs: transcripts on disk (under _HOME), where /agents rethread's roll reads them.
// block: the client as a top-level block named by limbs.http.chatboxes, not under clients:.
async function bootTeam(client = { team_group: GROUP, team_name: 'Equipo Contoso' }, { state = emptyState(), realFs = false, now, block = false } = {}) {
  await fs.mkdir(join(_HOME, 'secrets'), { recursive: true });
  await fs.writeFile(join(_HOME, 'secrets', 'telegram-main.token'), `${TOKEN}\n`);
  await fs.writeFile(join(_HOME, 'secrets', 'chatbox-contoso.key'), `${ID_KEY}\n`);
  const port = await freeSafeHttpPort();
  const api = fakeApi();
  const io = memIo();
  const turns = [];
  const lines = [];
  let st = state;
  const app = await boot({
    readConfig: () => ({
      node_name: 'EDW', user_name: 'John',
      conversation_defaults: { allowed_users: ['owner-1'] },
      ...(block
        ? { limbs: { telegram: { main: { account: 'edw_bot' } }, http: { port, chatboxes: ['contoso_marketer'] } }, contoso_marketer: { client_name: 'contoso', being: 'edu', title: 'Contoso', ...client } }
        : { limbs: { telegram: { main: { account: 'edw_bot' } }, http: { port, clients: { contoso: { being: 'edu', title: 'Contoso', ...client } } } } }),
      agents: AGENTS,
    }),
    startTelegram: (opts) => startTelegramBridge({ ...opts, fetch: api.fetch }),
    makeSession: brain(turns),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => st,
    writeState: async (s) => { st = s; },
    ...(realFs ? {} : { io }), ...(now ? { now } : {}), ingest: false, tickMs: 0,
    log: { line: (s) => lines.push(s) },
  });
  stopHttp = () => app.httpPort.stop();
  await vi.waitFor(() => expect(api.of('getUpdates').length).toBeGreaterThan(0));
  const url = `http://127.0.0.1:${port}/chat/contoso/`;
  const post = (body) => fetch(`${url}messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const messages = async (session, identity) => (await fetch(`${url}messages?session=${encodeURIComponent(session)}${identity ? `&identity=${encodeURIComponent(identity)}` : ''}`).then((r) => r.json())).messages;
  const slugOf = (turn) => turn.cwd.split(/[\\/]/).at(-1);
  const transcript = (slug) => io.files.get(join(_HOME, 'conversations', 'http', slug, 'transcript.md')) ?? '';
  // Each message posted in the topic, as its last edit left it: { id, text }.
  const inThread = () => api.of('sendMessage').filter((c) => c.body.chat_id === String(GROUP) && c.body.message_thread_id === 77).map((c) => {
    const id = c.out.result.message_id;
    return { id, text: api.of('editMessageText').filter((e) => e.body.message_id === id).at(-1)?.body.text ?? c.body.text };
  });
  return { app, api, io, turns, lines, url, post, messages, slugOf, transcript, inThread, state: () => st };
}
const answered = (msgs, n = 1) => msgs.filter((m) => m.from === 'being' && m.done && /respuesta a/.test(m.text)).length >= n;
const settle = () => new Promise((r) => setTimeout(r, 300));


// A conversation cut off mid-line: the visitor's line is on the record and nothing answers it, as a restart leaves it.
// (The line goes into transcript.md as the limb's ingestion writes it; no turn runs for it.)
const cutOff = (n, slug, text, time = '13:10') => {
  const file = join(_HOME, 'conversations', 'http', slug, 'transcript.md');
  const head = /^visitor@\[[^\]]*\]\.http/m.exec(n.io.files.get(file))[0];
  n.io.files.set(file, `${n.io.files.get(file)}${head} (${time}): ${text}\n\n`);
};
const visitorLines = (n, slug, text) => n.transcript(slug).split('\n').filter((l) => /^visitor@/.test(l) && l.endsWith(text)).length;
const replyLines = (n, slug, text) => n.transcript(slug).split('\n').filter((l) => /^edu@/i.test(l) && l.endsWith(text)).length;
const SEEN = (text) => (m) => new RegExp(text).test(m.text);

describe('/edu retry in a chatbox team topic', () => {
  it('answers the visitor\'s unanswered line as the visitor: one turn in the visitor\'s folder, the reply in the widget and the topic, the line recorded once, nothing else shown to the visitor', async () => {
    const n = await bootTeam({ identity: 'required', team_group: GROUP, team_name: 'Equipo Contoso' });
    const identity = signed(JP);
    const a = await n.post({ text: 'hola', identity });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session, identity))).toBe(true), { timeout: 5000 });
    await vi.waitFor(() => expect(n.inThread().length).toBeGreaterThan(0), { timeout: 5000 });
    const slug = n.slugOf(n.turns[0]);
    cutOff(n, slug, 'sigue ahí?');
    const before = (await n.messages(a.session, identity)).length;
    n.api.updates(inTopic('/edu retry'));
    await vi.waitFor(() => expect(n.turns).toHaveLength(2), { timeout: 5000 });
    await vi.waitFor(async () => expect((await n.messages(a.session, identity)).filter(SEEN('respuesta a .*sigue ahí\\?$'))).toHaveLength(1), { timeout: 5000 });
    await settle();
    // as the visitor: the visitor's own folder and thread, the visitor's line as its prompt
    expect(n.turns[1].cwd).toBe(n.turns[0].cwd);
    expect(n.turns[1].session).toBe(n.turns[0].session);
    expect(n.turns[1].m).toMatch(/visitor@\[[^\]]*\]\.http \(\d\d:\d\d\): sigue ahí\?$/);
    expect(n.turns).toHaveLength(2);
    // the widget: one new line, the being's answer; no command, no confirmation, no team line
    const seen = await n.messages(a.session, identity);
    expect(seen).toHaveLength(before + 1);
    expect(seen.some(SEEN('retry|retrying|Equipo Contoso'))).toBe(false);
    // the topic: the confirmation (only there) and the answer
    const topic = n.inThread().map((m) => m.text);
    expect(topic).toContain('retrying the line from 13:10');
    expect(topic).toContainEqual(expect.stringMatching(/^🦉 Edu: respuesta a .*sigue ahí\?$/));
    // the record: the line once, its reply once
    expect(visitorLines(n, slug, 'sigue ahí?')).toBe(1);
    expect(replyLines(n, slug, 'sigue ahí?')).toBe(1);
    n.app.stop();
  });

  it('the last line was answered: nothing to retry, said in the topic only, no turn', async () => {
    const n = await bootTeam();
    const a = await n.post({ text: 'hola' });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session))).toBe(true), { timeout: 5000 });
    await vi.waitFor(() => expect(n.inThread().length).toBeGreaterThan(0), { timeout: 5000 });
    const before = (await n.messages(a.session)).length;
    n.api.updates(inTopic('/edu retry'));
    await vi.waitFor(() => expect(n.inThread().map((m) => m.text)).toContain('nothing to retry: the last line was answered'), { timeout: 5000 });
    await settle();
    expect(n.turns).toHaveLength(1);
    expect((await n.messages(a.session)).length).toBe(before);
    n.app.stop();
  });

  it('a team line after the unanswered one does not hide it', async () => {
    const n = await bootTeam();
    const a = await n.post({ text: 'hola' });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session))).toBe(true), { timeout: 5000 });
    const slug = n.slugOf(n.turns[0]);
    cutOff(n, slug, 'alguien?');
    n.api.updates(inTopic('Un momento, ya lo vemos'));
    await vi.waitFor(() => expect(n.transcript(slug)).toContain('Un momento, ya lo vemos'), { timeout: 5000 });
    n.api.updates(inTopic('/edu retry'));
    await vi.waitFor(() => expect(n.turns).toHaveLength(2), { timeout: 5000 });
    expect(n.turns[1].m).toMatch(/alguien\?$/);
    n.app.stop();
  });

  it('someone who may not wake the being is refused, nothing runs and nothing reaches the visitor', async () => {
    const n = await bootTeam({ team_group: GROUP, allowed_users: ['owner-1'] });
    const a = await n.post({ text: 'hola' });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session))).toBe(true), { timeout: 5000 });
    const slug = n.slugOf(n.turns[0]);
    cutOff(n, slug, 'sigue ahí?');
    // the conversation answers only its own list here (a chatbox's seed admits everyone; this node's one does not)
    const st = n.state();
    for (const entry of Object.values(st.contacts.http)) entry.agents = { edu: { ...entry.agents?.edu, allowed_users: ['owner-1'] } };
    const before = (await n.messages(a.session)).length;
    n.api.updates(inTopic('/edu retry'));
    await vi.waitFor(() => expect(n.inThread().map((m) => m.text).some((t) => /you may not wake edu here/.test(t))).toBe(true), { timeout: 5000 });
    await settle();
    expect(n.turns).toHaveLength(1);
    expect((await n.messages(a.session)).length).toBe(before);
    n.app.stop();
  });

  it('typed by the visitor in the chatbox: never a retry (the chatbox lists no public command; where one lists it, it is refused), the cut-off line stays unanswered', async () => {
    const n = await bootTeam();
    const a = await n.post({ text: 'hola' });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session))).toBe(true), { timeout: 5000 });
    const slug = n.slugOf(n.turns[0]);
    cutOff(n, slug, 'sigue ahí?');
    // the chatbox's own list is empty: the visitor's words are an ordinary line, answered as such, and retry runs nothing
    await n.post({ session: a.session, text: '/edu retry' });
    await vi.waitFor(() => expect(n.turns).toHaveLength(2), { timeout: 5000 });
    expect(n.turns[1].m).toMatch(/: \/edu retry$/);
    await settle();
    expect(n.turns).toHaveLength(2);
    expect(replyLines(n, slug, 'sigue ahí?')).toBe(0);
    // a chatbox that does list it: refused where it was typed, still no retry
    for (const entry of Object.values(n.state().contacts.http)) entry.public_commands = ['retry'];
    await n.post({ session: a.session, text: '/edu retry' });
    await vi.waitFor(async () => expect((await n.messages(a.session)).some(SEEN('retry: not from a chatbox'))).toBe(true), { timeout: 5000 });
    await settle();
    expect(n.turns).toHaveLength(2);
    expect(replyLines(n, slug, 'sigue ahí?')).toBe(0);
    n.app.stop();
  });
});

describe('/edu retry on a chatbox with before_line', () => {
  const FAIL = 'Sorry, I cannot read right now.';
  const dirs = [];
  afterAll(async () => { for (const d of dirs) await fs.rm(d, { recursive: true, force: true }); });
  // The hook records each run (folder arg, stdin) and does what the mode file says: ok | fail.
  async function hooked() {
    const dir = await fs.mkdtemp(join(process.env.TMPDIR || '/tmp', 'egpt-retry-hook-'));
    dirs.push(dir);
    const out = join(dir, 'seen.json'), modeFile = join(dir, 'mode');
    await fs.writeFile(modeFile, 'ok');
    const script = join(dir, 'hook.mjs');
    await fs.writeFile(script, `import { writeFileSync, readFileSync } from 'node:fs';
const [out, modeFile, folder] = process.argv.slice(2);
const seen = (() => { try { return JSON.parse(readFileSync(out, 'utf8')); } catch { return []; } })();
seen.push({ folder, stdin: readFileSync(0, 'utf8') });
writeFileSync(out, JSON.stringify(seen));
if (readFileSync(modeFile, 'utf8') === 'fail') { console.error('no access'); process.exit(1); }
`);
    const n = await bootTeam({ identity: 'required', team_group: GROUP, team_name: 'Equipo Contoso', before_line: { command: [process.execPath, script, out, modeFile, '{folder}'], fail_text: FAIL } });
    const seen = async () => { try { return JSON.parse(await fs.readFile(out, 'utf8')); } catch { return []; } };
    return { n, seen, mode: (m) => fs.writeFile(modeFile, m) };
  }

  it('runs the hook once for the retry, with the conversation\'s folder, chat_id, client and claims, then answers', async () => {
    const { n, seen } = await hooked();
    const identity = signed(JP);
    const a = await n.post({ text: 'hola', identity });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session, identity))).toBe(true), { timeout: 5000 });
    const slug = n.slugOf(n.turns[0]);
    expect(await seen()).toHaveLength(1);
    cutOff(n, slug, 'sigue ahí?');
    n.api.updates(inTopic('/edu retry'));
    await vi.waitFor(() => expect(n.turns).toHaveLength(2), { timeout: 5000 });
    await settle();
    const runs = await seen();
    expect(runs).toHaveLength(2);
    const stdin = JSON.parse(runs[1].stdin);
    expect(runs[1].folder).toBe(n.turns[0].cwd);
    expect(stdin).toMatchObject({ folder: n.turns[0].cwd, client: 'contoso', claims: expect.objectContaining(JP) });
    expect(stdin.chat_id).toMatch(/^http:contoso-/);
    expect(Object.keys(stdin).sort()).toEqual(['chat_id', 'claims', 'client', 'folder']);
    expect(replyLines(n, slug, 'sigue ahí?')).toBe(1);
    n.app.stop();
  });

  it('a failing hook: no turn, fail_text said once to the visitor and in the topic, the line not recorded again', async () => {
    const { n, mode } = await hooked();
    const identity = signed(JP);
    const a = await n.post({ text: 'hola', identity });
    await vi.waitFor(async () => expect(answered(await n.messages(a.session, identity))).toBe(true), { timeout: 5000 });
    const slug = n.slugOf(n.turns[0]);
    cutOff(n, slug, 'sigue ahí?');
    await mode('fail');
    n.api.updates(inTopic('/edu retry'));
    await vi.waitFor(async () => expect((await n.messages(a.session, identity)).filter((m) => m.from === 'being' && m.text.includes(FAIL))).toHaveLength(1), { timeout: 5000 });
    await settle();
    expect(n.turns).toHaveLength(1);
    expect(n.inThread().map((m) => m.text).filter((t) => t.includes(FAIL))).toHaveLength(1);
    expect(n.inThread().map((m) => m.text)).not.toContain('retrying the line from 13:10');
    expect(visitorLines(n, slug, 'sigue ahí?')).toBe(1);
    expect(replyLines(n, slug, 'sigue ahí?')).toBe(0);
    n.app.stop();
  });
});
