// chat-map.test.mjs — state/chat-map.json (src/spine/chat-map.mjs): what a row keeps, when it is written, what is logged.
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createChatMap, beeperDatabases, readNativeIds, START_MS, PASS_MS, RETRY_MS, SOON_MS } from '../src/spine/chat-map.mjs';

const GROUP = '!aaa:beeper.local', PERSON = '!bbb:beeper.local';
const G = '120000000000000001@g.us', P = '10000000000001@lid';
const me = { id: 'me', isSelf: true, fullName: 'Test Self', phoneNumber: '+15550000000' };
const test = { id: 'u1', fullName: 'Test Person', phoneNumber: '+15550000001' };
const other = { id: 'u2', fullName: 'Test Other', phoneNumber: '+15550000002' };
const group = (more = {}) => ({ id: GROUP, accountID: 'whatsapp', type: 'group', title: 'Test Group', participants: { items: [me, test, other] }, ...more });
const person = (more = {}) => ({ id: PERSON, accountID: 'whatsapp', type: 'single', title: 'Test Person', participants: { items: [me, test] }, ...more });

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'chat-map-')); dirs.push(d); return d; };

// Beeper's table, with obviously fake rows.
function indexDb(file, threads, table = 'CREATE TABLE threads (threadID TEXT PRIMARY KEY, accountID TEXT, thread TEXT)') {
  const db = new DatabaseSync(file);
  db.exec(table);
  for (const [id, native] of threads) db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(id, 'whatsapp', JSON.stringify(native ? { extra: { bridge: { channel: { id: native } } } } : {}));
  db.close();
  return file;
}

function fakePort(list) {
  const port = { list, error: null, walks: 0, asked: [] };
  port.listChatsRaw = async () => { port.walks++; if (port.error) throw port.error; return port.list; };
  port.chatRaw = async (id) => { port.asked.push(id); return port.list.find((c) => c.id.includes(id)) ?? null; };
  return port;
}

function fakeTimers() {
  const set = [];
  return { set: (fn, ms) => { const t = { fn, ms }; set.push(t); return t; }, clear: (t) => { const i = set.indexOf(t); if (i >= 0) set.splice(i, 1); }, all: set, fire: (ms) => { const t = set.find((x) => x.ms === ms); set.splice(set.indexOf(t), 1); return t.fn(); } };
}

function setup({ primary = [group(), person()], threads = [[GROUP, G], [PERSON, P]], state = {}, ...more } = {}) {
  const dir = temp(), path = join(dir, 'state', 'chat-map.json');
  const lines = [], timers = fakeTimers(), port = fakePort(primary);
  const ctx = { dir, path, lines, timers, port, natives: threads, broken: null, day: '2030-01-01', sources: [{ account: 'primary', port }] };
  ctx.map = createChatMap({
    enabled: true, path, timers,
    sources: () => ctx.sources,
    databases: () => ['index.db'],
    read: async () => { if (ctx.broken) throw ctx.broken; return ctx.natives.map(([id, n]) => [id.slice(1, -':beeper.local'.length), n]); },
    loadState: async () => state,
    now: () => Date.parse(`${ctx.day}T12:00:00Z`),
    log: (l) => lines.push(l),
    ...more,
  });
  ctx.rows = () => JSON.parse(readFileSync(path, 'utf8')).chats;
  ctx.row = (id, account = 'primary') => ctx.rows().find((r) => r.beeper_id === id && r.account === account);
  return ctx;
}

describe('a row', () => {
  it('holds both ids, the phone or the members, the folder and the days; the log has counts only', async () => {
    const state = { contacts: { whatsapp: { aaa: { slug: 'test-group' } } } };
    const t = setup({ state });
    await t.map.pass();
    expect(t.row(GROUP)).toEqual({
      account: 'primary', beeper_id: GROUP, network: 'whatsapp', native_id: G, type: 'group', title: 'Test Group',
      members: [{ name: 'Test Person', phone: '+15550000001' }, { name: 'Test Other', phone: '+15550000002' }],
      folder: 'whatsapp/test-group', first_seen: '2030-01-01', last_seen: '2030-01-01',
    });
    expect(t.row(PERSON)).toMatchObject({ native_id: P, phone: '+15550000001', folder: null });
    expect(t.row(PERSON).members).toBeUndefined();
    expect(t.lines).toEqual(['chat map: 2 chats, 2 with their network id, 2 new']);
  });

  it('is written only when something changed', async () => {
    const t = setup();
    await t.map.pass();
    const old = new Date('2001-01-01T00:00:00Z');
    utimesSync(t.path, old, old);
    await t.map.pass();
    expect(statSync(t.path).mtime).toEqual(old);
    t.port.list = [group({ title: 'Test Group Renamed' }), person()];
    await t.map.pass();
    expect(t.row(GROUP).title).toBe('Test Group Renamed');
    expect(statSync(t.path).mtime).not.toEqual(old);
  });

  it('stays when its chat leaves Beeper, the listing is empty, Beeper is down or the database cannot be read', async () => {
    const t = setup();
    await t.map.pass();
    const before = t.rows();
    t.day = '2030-01-02';
    t.port.list = [];
    await t.map.pass();
    t.port.error = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    await t.map.pass();
    expect(t.rows()).toEqual(before);
    t.port.error = null;
    t.port.list = [person()];
    t.broken = Object.assign(new Error('C:/Users/test/index.db is locked'), { errcode: 5 });
    await t.map.pass();
    expect(t.row(GROUP)).toEqual(before[0]);
    expect(t.row(PERSON)).toMatchObject({ native_id: P, first_seen: '2030-01-01', last_seen: '2030-01-02' });
    t.broken = null;
    t.natives = [];
    await t.map.pass();
    expect(t.row(PERSON).native_id).toBe(P);
  });

  it('keeps the old native id beside a new one, and says so without naming it', async () => {
    const t = setup();
    await t.map.pass();
    t.natives = [[GROUP, '120000000000000002@g.us'], [PERSON, P]];
    await t.map.pass();
    await t.map.pass();
    expect(t.row(GROUP)).toMatchObject({ native_id: '120000000000000002@g.us', former_native_ids: [G] });
    expect(t.lines.slice(1)).toEqual(['chat map: 1 chat(s) changed their network id, the old one is kept']);
  });

  it('a cut-off roster adds members, a whole one replaces them, an empty one leaves them', async () => {
    const t = setup();
    await t.map.pass();
    const third = { id: 'u3', fullName: 'Test Third', phoneNumber: '+15550000003' };
    t.port.list = [group({ participants: { items: [me, third], hasMore: true } })];
    await t.map.pass();
    expect(t.row(GROUP).members.map((m) => m.name)).toEqual(['Test Person', 'Test Other', 'Test Third']);
    t.port.list = [group({ participants: { items: [me, third] } })];
    await t.map.pass();
    expect(t.row(GROUP).members.map((m) => m.name)).toEqual(['Test Third']);
    t.port.list = [group({ title: '', participants: { items: [] } })];
    await t.map.pass();
    expect(t.row(GROUP)).toMatchObject({ title: 'Test Group', members: [{ name: 'Test Third', phone: '+15550000003' }] });
  });

  it('one per account and chat; one Beeper under two names is listed once', async () => {
    const t = setup();
    const second = fakePort([group({ id: '!ccc:beeper.local' })]);
    t.sources = [{ account: 'primary', port: t.port }, { account: 'secondary', port: second }, { account: 'main', port: second }];
    t.natives = [[GROUP, G], ['!ccc:beeper.local', G], [PERSON, P]];
    await t.map.pass();
    expect(t.rows().map((r) => [r.account, r.beeper_id, r.native_id])).toEqual([['primary', GROUP, G], ['primary', PERSON, P], ['secondary', '!ccc:beeper.local', G]]);
    expect(second.walks).toBe(1);
  });

  it('a file that does not parse is left as it is', async () => {
    const t = setup();
    mkdirSync(join(t.dir, 'state'));
    writeFileSync(t.path, '{ cut');
    await t.map.pass();
    await t.map.pass();
    expect(readFileSync(t.path, 'utf8')).toBe('{ cut');
    expect(t.lines).toEqual(['chat map: not up to date: the file is not readable (not JSON); left as it is']);
  });

  it('logs a failure once and the recovery once, with no path in it', async () => {
    const t = setup();
    t.broken = Object.assign(new Error('C:/Users/test/index.db'), { errcode: 5 });
    await t.map.pass();
    await t.map.pass();
    t.broken = null;
    await t.map.pass();
    await t.map.pass();
    expect(t.lines).toEqual(["chat map: not up to date: Beeper's database was not read (5)", 'chat map: 2 chats, 2 with their network id, 0 new']);
  });
});

describe('when it runs', () => {
  it('a while after start, then hourly, sooner again after a failure', async () => {
    const t = setup();
    t.map.start();
    expect(t.port.walks).toBe(0);
    t.port.error = new Error('down');
    t.timers.fire(START_MS);
    await t.map.idle();
    expect(t.timers.all.map((x) => x.ms)).toEqual([RETRY_MS]);
    t.port.error = null;
    t.timers.fire(RETRY_MS);
    await t.map.idle();
    expect(t.timers.all.map((x) => x.ms)).toEqual([PASS_MS]);
    t.map.stop();
    expect(t.timers.all).toEqual([]);
  });

  it('a burst from chats not in the map arms one timer, which asks each once, with no walk', async () => {
    const t = setup({ primary: [group(), person()] });
    for (const chatId of [GROUP, GROUP, PERSON, GROUP]) t.map.heard(chatId, 'primary');
    expect(t.timers.all.map((x) => x.ms)).toEqual([SOON_MS]);
    t.timers.fire(SOON_MS);
    await t.map.idle();
    expect(t.port.asked).toEqual(['aaa', 'bbb']);
    expect(t.port.walks).toBe(0);
    expect(t.row(GROUP).native_id).toBe(G);
    t.map.heard(GROUP, 'primary');
    expect(t.timers.all).toEqual([]);
  });

  it('a Beeper port\'s arrivals are noted and passed on', async () => {
    const t = setup();
    let deliver;
    const port = t.map.hearing({ onMessage: (cb) => { deliver = cb; }, other: 1 }, 'primary');
    const got = [];
    port.onMessage((m) => got.push(m));
    deliver({ body: 'x', from: { chatId: GROUP } });
    expect(got).toHaveLength(1);
    expect(port.other).toBe(1);
    expect(t.timers.all.map((x) => x.ms)).toEqual([SOON_MS]);
  });

  it('off: no file, no database, no timer, the port as it was', async () => {
    let opened = 0;
    const t = setup({ enabled: false, databases: () => { opened++; return []; } });
    const port = {};
    t.map.start();
    t.map.heard(GROUP);
    await t.map.pass();
    expect(t.map.hearing(port, 'primary')).toBe(port);
    expect([opened, t.port.walks, t.timers.all.length, existsSync(t.path)]).toEqual([0, 0, 0, false]);
  });
});

describe("Beeper's database", () => {
  it('gives the short chat id and the native one, read-only', async () => {
    const file = indexDb(join(temp(), 'index.db'), [[GROUP, G], [PERSON, null]]);
    const before = readFileSync(file);
    expect(await readNativeIds(file)).toEqual([['aaa', G], ['bbb', null]]);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('missing, locked or another shape: an error, and nothing is created', async () => {
    const dir = temp();
    await expect(readNativeIds(join(dir, 'none.db'))).rejects.toThrow();
    expect(existsSync(join(dir, 'none.db'))).toBe(false);
    await expect(readNativeIds(indexDb(join(dir, 'shape.db'), [], 'CREATE TABLE threads (a TEXT, b TEXT, c TEXT)'))).rejects.toThrow();
    const locked = indexDb(join(dir, 'locked.db'), [[GROUP, G]]);
    const writer = new DatabaseSync(locked);
    writer.exec('BEGIN EXCLUSIVE');
    try { await expect(readNativeIds(locked, { busyMs: 0 })).rejects.toThrow(/lock/); }
    finally { writer.close(); }
  });

  it('is looked for in each profile, the last written first; a backup folder is not one', () => {
    const dir = temp(), env = { APPDATA: join(dir, 'ad') }, egptHome = join(dir, 'home');
    const make = (at, day) => {
      mkdirSync(at, { recursive: true });
      const file = join(at, 'index.db');
      writeFileSync(file, '');
      utimesSync(file, new Date(day), new Date(day));
      return file;
    };
    const main = make(join(env.APPDATA, 'BeeperTexts'), '2030-01-02');
    const named = make(join(env.APPDATA, 'BeeperTexts-secondary'), '2030-01-01');
    const setUp = make(join(egptHome, 'state', 'test-beeper', 'userdata'), '2030-01-03');
    make(join(env.APPDATA, 'BeeperTexts.backup-1'), '2030-01-04');
    expect(beeperDatabases(egptHome, { platform: 'win32', env })).toEqual([setUp, main, named]);
  });
});
