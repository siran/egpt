// A conversation folder renamed under eGPT (Syncthing applying another node's rename as delete + create) is found
// by chat id and adopted; a rename onto an existing folder merges; every move is journaled and undoable
// (src/tools/folder-moves-undo.mjs). Real fs under a private profile; the CLI roots are fixture dirs.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-rename-safety-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, lstatSync, utimesSync } from 'node:fs';
import { join, relative } from 'node:path';
import { rename as fsRename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as YAML from 'yaml';
import { createContacts, RENAME_RETRY_MS } from '../src/spine/contacts.mjs';
import { emptyState, ensureContact, recordThread, slugDir, claudeProjects, getContact, conversationPathOf, FOLDER_MOVES_DIR } from '../src/conversations-state.mjs';
import { renderFrontMatter } from '../src/transcript-meta.mjs';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';
import { chatIdForEntity } from '../src/spine/boot.mjs';
import { listFolderMoves, undoFolderMove } from '../src/tools/folder-moves-undo.mjs';

const SURFACE = 'whatsapp';
const CHAT = '!renamed:beeper.com';
const OTHER = '!other:beeper.com';
const TID = '8d876900-0000-4000-8000-0000000000b1';
const STORES = join(_HOME, 'jsonl');
const CLAUDE = join(_HOME, 'claude-projects');
const CONVS = join(_HOME, 'conversations', SURFACE);
const ROOMS = join(_HOME, 'config', 'rooms.yaml');
const LEDGER = join(_HOME, 'state', 'heartbeats-daily.json');
const PAUSED = join(_HOME, 'state', 'heartbeats-paused.json');
const dir = (slug) => slugDir(SURFACE, slug);
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
const transcriptOf = (chatId, body = 'HISTORY\n') => renderFrontMatter({ name: 'fam', surface: SURFACE, slug: 'fam', chat_id: chatId }) + body;
const storeMem = (cwd) => join(STORES, TID, 'projects', claudeProjects().nameOf(cwd), 'memory');
const json = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {});
const rows = () => (existsSync(ROOMS) ? YAML.parse(readFileSync(ROOMS, 'utf8'))?.rooms ?? {} : {});
// every entry under `root`: a file by its content hash, a dir, a link
const tree = (root) => {
  const out = {};
  const walk = (d) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n), s = lstatSync(p), k = relative(root, p).split('\\').join('/');
      if (s.isSymbolicLink()) out[k] = 'link';
      else if (s.isDirectory()) { out[k] = 'dir'; walk(p); }
      else out[k] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  if (existsSync(root)) walk(root);
  return out;
};

let state, logs;
const contacts = (extra = {}) => createContacts({ loadState: async () => state, writeState: async (s) => { state = s; }, onLog: (l) => logs.push(l), jsonlStoreRoot: STORES, claudeProjectsRoot: CLAUDE, movesDir: FOLDER_MOVES_DIR, ...extra });
const undo = (entry, o = {}) => undoFolderMove(entry, { dryRun: false, loadState: async () => state, writeState: async (s) => { state = s; }, egptHome: _HOME, ...o });

beforeEach(() => {
  rmSync(_HOME, { recursive: true, force: true });
  logs = [];
  state = recordThread(ensureContact(emptyState(), SURFACE, CHAT, { pushedName: 'fam' }).state, SURFACE, CHAT, TID, undefined, 'egpt');
});
afterAll(() => { delete process.env.EGPT_HOME; rmSync(_HOME, { recursive: true, force: true }); });

// Syncthing applied crew/ from another node; fam/ survives only with what each node keeps to itself.
const syncedRename = () => {
  put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT));
  put(join(dir('fam'), 'local', 'clone.txt'), 'node-only\n');
  put(join(dir('fam'), 'outbox', 'pending.txt'), 'to deliver\n');
};

describe('(B) the folder was renamed underneath eGPT', () => {
  it('is found by chat id and adopted: the writers land in the renamed folder, the leftovers follow, the name holds', async () => {
    syncedRename();
    put(join(storeMem(dir('fam')), 'MEMORY.md'), 'remembered\n');
    const c = contacts();

    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    expect((await c.transcriptTarget(SURFACE, CHAT)).path).toBe(join(dir('crew'), 'transcript.md'));
    expect(getContact(state, SURFACE, CHAT).entry).toMatchObject({ slug: 'crew', conversation_path: conversationPathOf(SURFACE, 'crew') });
    expect(existsSync(dir('fam'))).toBe(false);
    expect(readFileSync(join(dir('crew'), 'local', 'clone.txt'), 'utf8')).toBe('node-only\n');
    expect(readFileSync(join(dir('crew'), 'outbox', 'pending.txt'), 'utf8')).toBe('to deliver\n');
    expect(readFileSync(join(storeMem(dir('crew')), 'MEMORY.md'), 'utf8')).toBe('remembered\n');
    expect(readFileSync(join(dir('crew'), 'renames.log'), 'utf8')).toMatch(/fam {2}→ {2}crew {2}\(found by chat id\)/);
    // a sighting without a title does not name the old folder back
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    expect(existsSync(dir('fam'))).toBe(false);
    const [entry] = await listFolderMoves();
    expect(entry).toMatchObject({ kind: 'adopt-by-id', surface: SURFACE, chat_id: CHAT, from: 'fam', to: 'crew', files: { kind: 'merge' } });
  });

  it('the old folder gone entirely: adopted all the same, nothing to move', async () => {
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT));
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('crew');
    const [entry] = await listFolderMoves();
    expect(entry).toMatchObject({ kind: 'adopt-by-id', files: { kind: 'none' } });
  });

  it('another node\'s transcript naming the chat is found too; this node\'s own wins over it', async () => {
    put(join(dir('other-node'), 'transcript.kg.md'), transcriptOf(CHAT));
    put(join(dir('own'), 'transcript.md'), transcriptOf(CHAT));
    expect(await contacts().resolve(SURFACE, CHAT)).toBe('own');
    rmSync(dir('own'), { recursive: true });
    state = recordThread(ensureContact(emptyState(), SURFACE, CHAT, { pushedName: 'fam' }).state, SURFACE, CHAT, TID, undefined, 'egpt');
    expect(await contacts().resolve(SURFACE, CHAT)).toBe('other-node');
  });

  it('a reset\'s archived copy, another chat\'s registered folder, or no folder naming the chat: today\'s behaviour', async () => {
    put(join(dir('fam-archived-2612140000'), 'transcript.md'), transcriptOf(CHAT));
    put(join(_HOME, 'conversations', 'archive', 'fam-archived-2612140001', 'transcript.md'), transcriptOf(CHAT));
    state = ensureContact(state, SURFACE, OTHER, { pushedName: 'theirs' }).state;
    put(join(dir('theirs'), 'transcript.md'), transcriptOf(CHAT));
    const c = contacts();
    expect(await c.resolve(SURFACE, CHAT)).toBe('fam');
    expect((await c.transcriptTarget(SURFACE, CHAT)).path).toBe(join(dir('fam'), 'transcript.md'));
    expect(await listFolderMoves()).toEqual([]);
  });

  it('a miss is not looked for again for RENAME_RETRY_MS', async () => {
    let t = 0;
    const c = contacts({ now: () => t });
    expect(await c.resolve(SURFACE, CHAT)).toBe('fam');
    syncedRename();
    expect(await c.resolve(SURFACE, CHAT)).toBe('fam');
    t = RENAME_RETRY_MS;
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
  });
});

describe('(A) eGPT renames onto a folder that already exists', () => {
  const both = () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT, 'OLD SIDE\n'));
    put(join(dir('fam'), 'files', 'same.txt'), 'S');
    put(join(dir('fam'), 'files', 'only-old.txt'), 'O');
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT, 'NEW SIDE\n'));
    put(join(dir('crew'), 'files', 'same.txt'), 'S');
  };

  it('merges: an identical file is dropped, a clash keeps both (the moved one as .old), the source is gone', async () => {
    both();
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');

    expect(existsSync(dir('fam'))).toBe(false);
    expect(readFileSync(join(dir('crew'), 'transcript.md'), 'utf8')).toMatch(/NEW SIDE\nOLD SIDE\n$/);
    expect(readFileSync(join(dir('crew'), 'transcript.old.md'), 'utf8')).toContain('OLD SIDE');
    expect(readFileSync(join(dir('crew'), 'files', 'same.txt'), 'utf8')).toBe('S');
    expect(readFileSync(join(dir('crew'), 'files', 'only-old.txt'), 'utf8')).toBe('O');
    const [entry] = await listFolderMoves();
    expect(entry.kind).toBe('merge');
    expect(entry.files.dropped).toEqual([expect.objectContaining({ src: join(dir('fam'), 'files', 'same.txt'), sha256: createHash('sha256').update('S').digest('hex') })]);
    expect(readFileSync(entry.files.dropped[0].copy, 'utf8')).toBe('S');   // kept under state/folder-moves/<id>/dropped/
    expect(entry.files.clashes).toEqual([expect.objectContaining({ src: join(dir('fam'), 'transcript.md'), dst: join(dir('crew'), 'transcript.old.md') })]);
  });

  // Node A renamed X → Y; sync delivered into Y an OLDER replica of this node's live file, which kept growing in X.
  const clash = (source, target, { sourceAge, targetAge }, name = 'transcript.do.md') => {
    const [src, dst] = [join(dir('fam'), name), join(dir('crew'), name)];
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT));
    put(src, source);
    put(dst, target);
    utimesSync(src, new Date(Date.now() - sourceAge), new Date(Date.now() - sourceAge));
    utimesSync(dst, new Date(Date.now() - targetAge), new Date(Date.now() - targetAge));
    return { src, named: () => readFileSync(dst, 'utf8'), old: () => readFileSync(join(dir('crew'), name.replace(/(\.\w+)$/, '.old$1')), 'utf8') };
  };
  const [REPLICA, LIVE] = ['line 1\nline 2\n', 'line 1\nline 2\nline 3\n'];

  it('a clash where one file is a prefix of the other (append-only): the longer keeps the name, whatever the mtimes', async () => {
    const c = clash(LIVE, REPLICA, { sourceAge: 3600_000, targetAge: 0 });   // the live one even looks older
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect([c.named(), c.old()]).toEqual([LIVE, REPLICA]);
    const [entry] = await listFolderMoves();
    expect(entry.files.clashes).toContainEqual(expect.objectContaining({ src: c.src, dst: join(dir('crew'), 'transcript.do.md'), displaced: expect.objectContaining({ from: join(dir('crew'), 'transcript.do.md'), to: join(dir('crew'), 'transcript.do.old.md') }) }));
  });

  it('…and the reverse: the longer one in the target keeps the name, the moved prefix is the .old', async () => {
    const c = clash(REPLICA, LIVE, { sourceAge: 0, targetAge: 3600_000 });
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect([c.named(), c.old()]).toEqual([LIVE, REPLICA]);
  });

  it('any other file, two different contents: the newer mtime keeps the name, whichever side; a tie keeps the target\'s', async () => {
    const newerSource = clash('mine\n', 'theirs\n', { sourceAge: 0, targetAge: 3600_000 }, 'notes.txt');
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect([newerSource.named(), newerSource.old()]).toEqual(['mine\n', 'theirs\n']);
    rmSync(_HOME, { recursive: true, force: true });
    state = recordThread(ensureContact(emptyState(), SURFACE, CHAT, { pushedName: 'fam' }).state, SURFACE, CHAT, TID, undefined, 'egpt');
    const newerTarget = clash('mine\n', 'theirs\n', { sourceAge: 3600_000, targetAge: 0 }, 'notes.txt');
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect([newerTarget.named(), newerTarget.old()]).toEqual(['theirs\n', 'mine\n']);
    rmSync(_HOME, { recursive: true, force: true });
    state = recordThread(ensureContact(emptyState(), SURFACE, CHAT, { pushedName: 'fam' }).state, SURFACE, CHAT, TID, undefined, 'egpt');
    const tie = clash('mine\n', 'theirs\n', { sourceAge: 1000, targetAge: 1000 }, 'notes.txt');
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect([tie.named(), tie.old()]).toEqual(['theirs\n', 'mine\n']);
  });

  // A rename held while the old folder got a fresh transcript (a writer recreated it): the history must stay the live file.
  const HEAD = transcriptOf(CHAT, ''), HISTORY = `${HEAD}msg 1\n\nmsg 2\n\nmsg 3\n\n`;
  const FRESH = renderFrontMatter({ name: 'crew', surface: SURFACE, slug: 'fam', chat_id: CHAT });
  const fragment = (body) => {
    put(join(dir('crew'), 'transcript.md'), HISTORY);
    put(join(dir('fam'), 'transcript.md'), FRESH + body);
    utimesSync(join(dir('crew'), 'transcript.md'), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
  };

  it('an append-only log: the target keeps the name and gets the source\'s lines after its own; the source kept as .old', async () => {
    fragment('msg 4\n\nmsg 5\n\n');
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(readFileSync(join(dir('crew'), 'transcript.md'), 'utf8')).toBe(`${HISTORY}msg 4\n\nmsg 5\n\n`);
    expect(readFileSync(join(dir('crew'), 'transcript.old.md'), 'utf8')).toBe(`${FRESH}msg 4\n\nmsg 5\n\n`);
  });

  it('…lines the target already has are not appended again', async () => {
    fragment('msg 3\n\nmsg 4\n\n');
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect(readFileSync(join(dir('crew'), 'transcript.md'), 'utf8')).toBe(`${HISTORY}msg 4\n\n`);
  });

  it('…undone byte-exact: the target cut back to its length, the source back in place; refused if the target grew since', async () => {
    fragment('msg 4\n\n');
    const before = tree(CONVS);
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    const [entry] = await listFolderMoves();
    const grown = join(dir('crew'), 'transcript.md');
    writeFileSync(grown, `${readFileSync(grown, 'utf8')}msg 6\n\n`);
    expect((await undo(entry)).refused).toEqual([expect.stringMatching(/transcript\.md changed since the move/)]);
    writeFileSync(grown, `${HISTORY}msg 4\n\n`);
    expect((await undo(entry)).refused).toEqual([]);
    const { 'crew/renames.log': log, ...now } = tree(CONVS);
    expect(now).toEqual(before);
  });

  it('a displaced target file undone: both back under their own names, the tree exact', async () => {
    clash(LIVE, REPLICA, { sourceAge: 0, targetAge: 3600_000 });
    const before = tree(CONVS);
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect((await undo((await listFolderMoves())[0])).refused).toEqual([]);
    const { 'crew/renames.log': log, ...now } = tree(CONVS);
    expect(now).toEqual(before);
  });

  it('refused when the target holds another chat\'s transcript: both folders untouched, held and retried', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    put(join(dir('crew'), 'transcript.md'), transcriptOf(OTHER));
    const before = tree(CONVS);
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(tree(CONVS)).toEqual(before);
    expect(getContact(state, SURFACE, CHAT).slug).toBe('fam');
    expect(logs.some((l) => /kept old folder/.test(l) && /another chat's transcript \(!other:beeper\.com\)/.test(l))).toBe(true);
    expect(await listFolderMoves()).toEqual([]);
  });

  it('a normal rename onto a free name is a plain rename, as today', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const before = tree(dir('fam'));
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(existsSync(dir('fam'))).toBe(false);
    expect(tree(dir('crew'))).toMatchObject(before);
    expect(readFileSync(join(dir('crew'), 'renames.log'), 'utf8')).toMatch(/fam {2}→ {2}crew {2}\(name changed\)/);
    expect((await listFolderMoves())[0]).toMatchObject({ kind: 'rename', files: { kind: 'rename' } });
  });

  it('no folder at all: the new name is adopted, no renames.log, as today', async () => {
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(existsSync(dir('crew'))).toBe(false);
    expect((await listFolderMoves())[0]).toMatchObject({ kind: 'rename', files: { kind: 'none' } });
  });

  it('a folder a process holds (EBUSY) moves nothing: held, the source intact', async () => {
    both();
    const before = tree(CONVS);
    const io = { rename: async () => { throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' }); } };
    expect(await contacts({ io }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(tree(CONVS)).toEqual(before);
    expect(existsSync(FOLDER_MOVES_DIR) ? readdirSync(FOLDER_MOVES_DIR) : []).toEqual([]);
  });

  it('a merge failing midway is put back: the tree as it was, held, no journal', async () => {
    both();
    const before = tree(CONVS);
    let n = 0;
    const io = { rename: async (a, b) => { if (++n === 3) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return fsRename(a, b); } };
    expect(await contacts({ io }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(tree(CONVS)).toEqual(before);
    expect(readdirSync(FOLDER_MOVES_DIR)).toEqual([]);
  });
});

describe('every adoption carries its side effects', () => {
  // brainpool's warm key for a being here (being:engine:surface:slug), or pinned elsewhere; evict resolves when the process exits
  const warmOf = ({ busy = false, at = (ev) => `${ev.surface}:fam`, exitMs = 20 } = {}) => {
    const w = { released: [], exited: false, keyOf: (being, ev) => `${being}:claude:${at(ev)}`, busy: () => busy };
    w.evict = (being, ev) => { w.released.push({ being, ...ev }); return new Promise((r) => setTimeout(() => { w.exited = true; r(); }, exitMs)); };
    return w;
  };
  const watchMove = (w) => { const seen = []; return { seen, io: { rename: async (a, b) => { seen.push(w.exited); return fsRename(a, b); } } }; };

  it('the chat\'s warm CLI session is released, and its exit awaited, before the folder moves', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const warm = warmOf(), m = watchMove(warm);
    expect(await contacts({ warm, io: m.io }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(warm.released).toEqual([{ being: 'egpt', surface: SURFACE, chatId: CHAT }]);
    expect(m.seen).toEqual([true]);
  });

  it('a session mid-turn: nothing released, the move held as today', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const before = tree(CONVS);
    const warm = warmOf({ busy: true });
    expect(await contacts({ warm }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(warm.released).toEqual([]);
    expect(tree(CONVS)).toEqual(before);
    expect(logs.some((l) => /kept old folder.*a turn is running in the folder/.test(l))).toBe(true);
  });

  it('a being pinned to another folder keeps its session', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const warm = warmOf({ at: () => 'room:lobby' });
    expect(await contacts({ warm }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(warm.released).toEqual([]);
  });

  it('a held rename releases nothing', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const warm = warmOf();
    const io = { rename: async () => { throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' }); } };
    const c = contacts({ io, warm });
    await c.resolve(SURFACE, CHAT, { chatName: 'crew' });
    warm.released.length = 0;
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(warm.released).toEqual([]);
  });

  const NS = { fam: `${SURFACE}/fam`, crew: `${SURFACE}/crew` };
  const T = Date.UTC(2026, 11, 14, 11, 0, 30);

  // A loader over a real resolver whose walk sees the folder under its current name; its state files in memory.
  async function beatLoader(clock) {
    const spawned = [], files = new Map();
    const io = {
      writeFile: async (p, c) => { files.set(p, String(c)); }, mkdir: async () => {},
      readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }); return files.get(p); },
    };
    let at = 'fam';
    const resolver = createConfigResolver({
      getConfig: () => ({ default_time_zone: 'UTC' }),
      listEntityDirs: async () => [{ dir: dir(at), ns: NS[at] }],
      readEntityConfig: async () => ({ heartbeats: { saludo: { daily: '11:00', time_zone: 'UTC', command: 'echo hola' }, dj: { frequency: '30m', command: 'echo dj' } } }),
      egptHome: _HOME, io,
    });
    const loader = createHeartbeatLoader({ resolver, egptHome: _HOME, procCwd: _HOME, platform: 'linux', now: () => clock.t, io, spawn: (cmd) => { spawned.push(cmd); return { stdout: { setEncoding() {}, on() {} }, on() { return this; } }; } });
    const registry = loader.wrapRegistry(createHeartbeats());
    await loader.collect();
    await loader.activate({ stats: () => ({}) });
    const tick = async () => { registry.runDue(clock.t); for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
    return { loader, spawned, tick, moveTo: (s) => { at = s; }, beat: (n) => loader.beats().find((b) => b.name === n), state: (p) => JSON.parse(files.get(p) ?? '{}') };
  }

  it('heartbeats: the ledger and pause rows follow, so a paused beat stays paused and a daily beat does not fire twice', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const clock = { t: T };
    const h = await beatLoader(clock);
    await h.loader.pause(h.beat('dj').id, true);
    await h.tick();
    expect(h.spawned).toEqual(['echo hola']);

    expect(await contacts({ rekeyBeats: h.loader.rekey }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(Object.keys(h.state(LEDGER))).toEqual([`${NS.crew}:saludo`]);
    expect(Object.keys(h.state(PAUSED))).toEqual([`${NS.crew}:dj`]);

    h.moveTo('crew');
    await h.loader.reload();
    clock.t += 60_000;
    await h.tick();
    expect(h.spawned).toEqual(['echo hola']);
    expect(h.beat('dj').paused).toBe(true);
    const [entry] = await listFolderMoves();
    expect(entry.heartbeats.ledger).toEqual({ before: { [`${NS.fam}:saludo`]: '2026-12-14', [`${NS.crew}:saludo`]: null }, after: { [`${NS.fam}:saludo`]: null, [`${NS.crew}:saludo`]: '2026-12-14' } });
  });

  it('rooms.yaml: the row is re-keyed, or merged into an existing one (its own blocks kept)', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    put(ROOMS, `rooms:\n  ${NS.fam}:\n    members: [ a ]\n    radio: { join: r1 }\n  ${NS.crew}:\n    radio: { join: r2 }\n`);
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect(rows()).toEqual({ [NS.crew]: { radio: { join: 'r2' }, members: ['a'] } });
  });
});

describe('a folder no registry entry names is still its chat\'s', () => {
  const beats = { contacts: { [SURFACE]: { [CHAT]: { slug: 'fam', heartbeats: { prime: { frequency: '1h', command: 'x' } } } } } };

  it('chatIdForEntity: by the transcript\'s chat_id', () => {
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT));
    expect(chatIdForEntity(beats, `${SURFACE}/crew`)).toEqual({ surface: SURFACE, chatId: CHAT });
    expect(chatIdForEntity(beats, `${SURFACE}/nobody`)).toBeNull();
  });

  it('the config resolver: the registry entry configures the renamed folder, unless its own folder is walked too', async () => {
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT));
    const walk = (names) => createConfigResolver({ loadRegistry: async () => beats, listEntityDirs: async () => names.map((n) => ({ dir: dir(n), ns: `${SURFACE}/${n}` })), egptHome: _HOME });
    const r = walk(['crew']);
    await r.collect();
    expect(Object.keys(r.entityFor(dir('crew')).heartbeats)).toEqual(['prime']);
    const both = walk(['fam', 'crew']);
    await both.collect();
    expect(Object.keys(both.entityFor(dir('fam')).heartbeats)).toEqual(['prime']);
    expect(Object.keys(both.entityFor(dir('crew')).heartbeats)).toEqual([]);
  });
});

describe('reversal: src/tools/folder-moves-undo.mjs', () => {
  it('apply then undo restores the exact tree, the registry, the rooms.yaml rows, the heartbeat rows and the memory', async () => {
    syncedRename();
    put(join(dir('fam'), 'files', 'same.txt'), 'S');
    put(join(dir('fam'), 'files', 'note.txt'), 'mine');
    mkdirSync(join(dir('fam'), 'desktop'), { recursive: true });
    put(join(dir('crew'), 'files', 'same.txt'), 'S');
    put(join(dir('crew'), 'files', 'note.txt'), 'theirs');
    put(join(storeMem(dir('fam')), 'MEMORY.md'), 'remembered\n');
    put(ROOMS, `rooms:\n  ${SURFACE}/fam:\n    members: [ a ]\n  ${SURFACE}/crew:\n    radio: { join: r }\n`);
    put(LEDGER, JSON.stringify({ [`${SURFACE}/fam:saludo`]: '2026-12-14', [`${SURFACE}/else:x`]: '2026-12-13' }));
    put(PAUSED, JSON.stringify({ [`${SURFACE}/fam:dj`]: { at: '2026-12-14T09:00:00.000Z' } }));
    const h = await createHeartbeatLoader({ resolver: { paths: { heartbeats: join(_HOME, 'hb.yaml') } }, egptHome: _HOME });
    const was = { convs: tree(CONVS), state: structuredClone(state), rows: rows(), ledger: json(LEDGER), paused: json(PAUSED), mem: tree(storeMem(dir('fam'))) };

    expect(await contacts({ rekeyBeats: h.rekey }).resolve(SURFACE, CHAT)).toBe('crew');
    expect(tree(CONVS)).not.toEqual(was.convs);
    const [entry] = await listFolderMoves();
    expect((await undo(entry, { dryRun: true })).refused).toEqual([]);
    expect(tree(CONVS)).not.toEqual(was.convs);   // a dry run touches nothing

    expect((await undo(entry)).refused).toEqual([]);

    const { 'crew/renames.log': log, ...now } = tree(CONVS);
    expect(now).toEqual(was.convs);   // the renames.log line stays: the folder's history
    expect(readFileSync(join(dir('crew'), 'renames.log'), 'utf8')).toMatch(/fam {2}→ {2}crew/);
    expect(state).toEqual(was.state);
    expect(rows()).toEqual(was.rows);
    expect(json(LEDGER)).toEqual(was.ledger);
    expect(json(PAUSED)).toEqual(was.paused);
    expect(lstatSync(storeMem(dir('fam'))).isSymbolicLink()).toBe(false);
    expect(tree(storeMem(dir('fam')))).toEqual(was.mem);
    expect(existsSync(storeMem(dir('crew')))).toBe(false);
    expect((await listFolderMoves())[0].undone_at).toEqual(expect.any(String));
    expect((await undo((await listFolderMoves())[0])).refused).toEqual([expect.stringMatching(/undone already/)]);
  });

  it('a plain rename undone: the folder back under its old name, with what it holds now', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    put(join(dir('crew'), 'later.txt'), 'written after the move');
    expect((await undo((await listFolderMoves())[0])).refused).toEqual([]);
    expect(existsSync(dir('crew'))).toBe(false);
    expect(readFileSync(join(dir('fam'), 'later.txt'), 'utf8')).toBe('written after the move');
    expect(getContact(state, SURFACE, CHAT).entry).toMatchObject({ slug: 'fam', pushedName: 'fam' });
  });

  it('refuses, touching nothing, when a moved file changed after the move or the registry moved on', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT, 'OLD SIDE\n'));
    put(join(dir('fam'), 'files', 'only-old.txt'), 'O');
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT, 'NEW SIDE\n'));
    put(join(dir('crew'), 'files', 'theirs.txt'), 'T');
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    const [entry] = await listFolderMoves();
    writeFileSync(join(dir('crew'), 'files', 'only-old.txt'), 'edited since');
    const after = { convs: tree(CONVS), state: structuredClone(state) };

    const { refused } = await undo(entry);
    expect(refused).toEqual([expect.stringMatching(/only-old\.txt changed since the move/)]);
    expect(tree(CONVS)).toEqual(after.convs);
    expect(state).toEqual(after.state);

    writeFileSync(join(dir('crew'), 'files', 'only-old.txt'), 'O');
    state = ensureContact(state, SURFACE, CHAT, { pushedName: 'crew2' }).state;
    const unchanged = tree(CONVS);
    const moved = (await undo(entry)).refused;
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.every((r) => /^registry !renamed:beeper\.com (slug|pushedName|conversation_path) is /.test(r))).toBe(true);
    expect(tree(CONVS)).toEqual(unchanged);
  });
});
