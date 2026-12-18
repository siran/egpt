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
import { createContacts, RENAME_RETRY_MS, ADOPT_HOLD_MS } from '../src/spine/contacts.mjs';
import { emptyState, ensureContact, recordThread, slugDir, claudeProjects, getContact, conversationPathOf, FOLDER_MOVES_DIR, moveChatId, findChatFolder, parse, serialize, chatIdsOf } from '../src/conversations-state.mjs';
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

  it('merges: a file only the source has moves over, a path in both keeps one copy, nothing is mixed, the source is gone', async () => {
    both();
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');

    expect(existsSync(dir('fam'))).toBe(false);
    expect(readFileSync(join(dir('crew'), 'transcript.md'), 'utf8')).toMatch(/NEW SIDE\n$/);
    expect(readFileSync(join(dir('crew'), 'files', 'only-old.txt'), 'utf8')).toBe('O');
    expect(readdirSync(dir('crew')).filter((n) => n.includes('.old'))).toEqual([]);
    const [entry] = await listFolderMoves();
    expect(entry.kind).toBe('merge');
    expect(entry.files.moved).toEqual([expect.objectContaining({ src: join(dir('fam'), 'files', 'only-old.txt') })]);
    expect(entry.files.dropped.map((x) => x.src).sort()).toEqual([join(dir('fam'), 'files', 'same.txt'), join(dir('fam'), 'transcript.md')].sort());
  });

  // The same path in both folders, with set ages: one copy keeps the name, the other goes to the journal dir.
  const clash = ({ sourceAge, targetAge }) => {
    const [src, dst] = [join(dir('fam'), 'transcript.kg.md'), join(dir('crew'), 'transcript.kg.md')];
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    put(join(dir('crew'), 'transcript.md'), transcriptOf(CHAT));
    put(src, 'SOURCE\n');
    put(dst, 'TARGET\n');
    utimesSync(src, new Date(1e12 - sourceAge), new Date(1e12 - sourceAge));
    utimesSync(dst, new Date(1e12 - targetAge), new Date(1e12 - targetAge));
    return { src, dst, named: () => readFileSync(dst, 'utf8') };
  };
  const SHA = (t) => createHash('sha256').update(t).digest('hex');
  const noOld = () => expect(readdirSync(dir('crew')).filter((n) => n.includes('.old'))).toEqual([]);

  it('a clash: the newer source keeps the name; the target\'s copy goes to the journal dir, with its sha256', async () => {
    const c = clash({ sourceAge: 0, targetAge: 3600_000 });
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect(c.named()).toBe('SOURCE\n');
    noOld();
    const [entry] = await listFolderMoves();
    const { displaced } = entry.files.clashes.find((x) => x.dst === c.dst);
    expect(displaced.to.startsWith(join(FOLDER_MOVES_DIR, entry.id))).toBe(true);
    expect([readFileSync(displaced.to, 'utf8'), displaced.sha256]).toEqual(['TARGET\n', SHA('TARGET\n')]);
  });

  it('…the newer target keeps the name; the source\'s copy stays in the stage, with its sha256', async () => {
    const c = clash({ sourceAge: 3600_000, targetAge: 0 });
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect(c.named()).toBe('TARGET\n');
    noOld();
    const [entry] = await listFolderMoves();
    const lost = entry.files.dropped.find((x) => x.src === c.src);
    expect(lost.copy.startsWith(join(FOLDER_MOVES_DIR, entry.id, 'dropped'))).toBe(true);
    expect([readFileSync(lost.copy, 'utf8'), lost.sha256]).toEqual(['SOURCE\n', SHA('SOURCE\n')]);
  });

  it('…a tie keeps the target\'s', async () => {
    const c = clash({ sourceAge: 1000, targetAge: 1000 });
    await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
    expect(c.named()).toBe('TARGET\n');
  });

  it('…undone byte-exact, both ways, the journal dir emptied', async () => {
    for (const ages of [{ sourceAge: 0, targetAge: 3600_000 }, { sourceAge: 3600_000, targetAge: 0 }]) {
      rmSync(_HOME, { recursive: true, force: true });
      state = recordThread(ensureContact(emptyState(), SURFACE, CHAT, { pushedName: 'fam' }).state, SURFACE, CHAT, TID, undefined, 'egpt');
      clash(ages);
      const before = tree(CONVS);
      await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' });
      expect((await undo((await listFolderMoves())[0])).refused).toEqual([]);
      const { 'crew/renames.log': log, ...now } = tree(CONVS);
      expect(now).toEqual(before);
      expect(readdirSync(FOLDER_MOVES_DIR).filter((n) => !n.endsWith('.json'))).toEqual([]);
    }
  });

  it('refused when another chat\'s transcript lands in the target after the name was chosen: both folders untouched, held', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const warm = { keyOf: (being, ev) => `${being}:claude:${ev.surface}:fam`, busy: () => false, evict: async () => put(join(dir('crew'), 'transcript.md'), transcriptOf(OTHER)) };
    expect(await contacts({ warm }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(readFileSync(join(dir('fam'), 'transcript.md'), 'utf8')).toBe(transcriptOf(CHAT));
    expect(readdirSync(dir('crew'))).toEqual(['transcript.md']);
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
    const io = { rename: async (a, b) => { if (++n === 2) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return fsRename(a, b); } };
    expect(await contacts({ io }).resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('fam');
    expect(tree(CONVS)).toEqual(before);
    expect(readdirSync(FOLDER_MOVES_DIR)).toEqual([]);
  });
});

// Another node's folder with a different chat, arrived by sync, is never a name to take: the chat gets the id-tail suffix.
describe('a folder on disk holding another chat holds its name', () => {
  const NEW = '!newchat:beeper.com';
  const theirs = (file = 'transcript.nu.md') => put(join(dir('crew'), file), transcriptOf(OTHER));

  it('a new chat titled like it: the suffixed name; the folder untouched', async () => {
    for (const file of ['transcript.nu.md', 'transcript.md']) {
      rmSync(CONVS, { recursive: true, force: true });
      theirs(file);
      const before = tree(dir('crew'));
      expect(await contacts().resolve(SURFACE, NEW, { chatName: 'crew' })).toBe('crew-ewchat');
      expect(tree(dir('crew'))).toEqual(before);
    }
  });

  it('a folder of the same chat (its transcript names it) is not held', async () => {
    put(join(dir('crew'), 'transcript.nu.md'), transcriptOf(NEW));
    expect(await contacts().resolve(SURFACE, NEW, { chatName: 'crew' })).toBe('crew');
  });

  it('a known chat renamed onto it: the suffixed name, a plain rename; the folder untouched', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    theirs();
    const before = tree(dir('crew'));
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew-enamed');
    expect(existsSync(dir('fam'))).toBe(false);
    expect(readFileSync(join(dir('crew-enamed'), 'transcript.md'), 'utf8')).toBe(transcriptOf(CHAT));
    expect(tree(dir('crew'))).toEqual(before);
  });

  it('read once per RENAME_RETRY_MS while it holds the name; the name is taken once it is free', async () => {
    let t = 0;
    const c = contacts({ now: () => t });
    theirs();
    expect(await c.resolve(SURFACE, NEW, { chatName: 'crew' })).toBe('crew-ewchat');
    rmSync(dir('crew'), { recursive: true });
    expect(await c.resolve(SURFACE, NEW, { chatName: 'crew' })).toBe('crew-ewchat');
    t = RENAME_RETRY_MS;
    expect(await c.resolve(SURFACE, NEW, { chatName: 'crew' })).toBe('crew');
  });

  it('regression: a title another registered chat holds is suffixed as before; a free one is taken bare', async () => {
    state = ensureContact(state, SURFACE, OTHER, { pushedName: 'crew' }).state;
    expect(await contacts().resolve(SURFACE, NEW, { chatName: 'crew' })).toBe('crew-ewchat');
    expect(await contacts().resolve(SURFACE, CHAT, { chatName: 'free' })).toBe('free');
  });
});

// Two chats already in one folder (e.g. both nodes had it before sync): said once, nothing moved or deleted for it.
describe('a chat\'s folder found holding another chat', () => {
  it('on an adoption by chat id: logged, one line to the admin channel; a later move of the same pair says nothing', async () => {
    syncedRename();
    put(join(dir('crew'), 'transcript.nu.md'), transcriptOf(OTHER));
    const said = [];
    const c = contacts({ onMixedFolder: (m) => said.push(m) });
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    expect(readFileSync(join(dir('crew'), 'transcript.nu.md'), 'utf8')).toBe(transcriptOf(OTHER));
    expect(said).toEqual([{ surface: SURFACE, slug: 'crew', chatId: CHAT, other: OTHER }]);
    expect(logs.filter((l) => /two chats in one folder "whatsapp\/crew"/.test(l))).toHaveLength(1);
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'crew2' })).toBe('crew2');
    expect(said).toHaveLength(1);
  });

  it('a steady chat is not checked: no adoption, no rename, nothing said', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    put(join(dir('fam'), 'transcript.nu.md'), transcriptOf(OTHER));
    const said = [];
    expect(await contacts({ onMixedFolder: (m) => said.push(m) }).resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('fam');
    expect(said).toEqual([]);
  });
});

// This node's Beeper may still show the old title after another node's rename was adopted by chat id.
describe('no renaming back for ADOPT_HOLD_MS after an adoption by chat id', () => {
  it('a title rename back to the old name is held, logged once; after the hold it is allowed', async () => {
    syncedRename();
    let t = 0;
    const c = contacts({ now: () => t });
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('crew');
    t = ADOPT_HOLD_MS - 1;
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('crew');
    expect(existsSync(dir('fam'))).toBe(false);
    expect(getContact(state, SURFACE, CHAT).slug).toBe('crew');
    expect(logs.filter((l) => /not renamed back/.test(l))).toHaveLength(1);
    t = ADOPT_HOLD_MS;
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('fam');
    expect(existsSync(dir('crew'))).toBe(false);
  });

  it('within the hold: another name is taken, and the other node\'s rename back (found by chat id) is adopted', async () => {
    syncedRename();
    const c = contacts({ now: () => 0 });
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    await fsRename(dir('crew'), dir('fam'));
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('fam');
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'third' })).toBe('third');
  });

  it('regression: without an adoption a title rename back is immediate', async () => {
    put(join(dir('fam'), 'transcript.md'), transcriptOf(CHAT));
    const c = contacts({ now: () => 0 });
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'crew' })).toBe('crew');
    expect(await c.resolve(SURFACE, CHAT, { chatName: 'fam' })).toBe('fam');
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

  it('case B held by a busy session: the registry takes the found folder at once, the leftovers merge on the retry; both steps undo', async () => {
    syncedRename();
    const was = { convs: tree(CONVS), state: structuredClone(state) };
    let t = 1000;
    const warm = warmOf({ busy: true });
    const c = contacts({ warm, now: () => t });

    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    expect((await c.transcriptTarget(SURFACE, CHAT)).path).toBe(join(dir('crew'), 'transcript.md'));
    expect(getContact(state, SURFACE, CHAT).entry).toMatchObject({ slug: 'crew', leftovers_from: 'fam' });
    expect(readFileSync(join(dir('fam'), 'local', 'clone.txt'), 'utf8')).toBe('node-only\n');
    expect(warm.released).toEqual([]);

    warm.busy = () => false;
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');   // within the hold: the leftovers still wait
    expect(existsSync(dir('fam'))).toBe(true);
    t += RENAME_RETRY_MS;
    expect(await c.resolve(SURFACE, CHAT)).toBe('crew');
    expect(existsSync(dir('fam'))).toBe(false);
    expect(readFileSync(join(dir('crew'), 'local', 'clone.txt'), 'utf8')).toBe('node-only\n');
    expect(getContact(state, SURFACE, CHAT).entry).not.toHaveProperty('leftovers_from');

    const moves = await listFolderMoves();
    expect(moves.map((m) => [m.kind, m.leftovers, m.files.kind])).toEqual([['adopt-by-id', 'deferred', 'none'], ['merge', 'merged', 'merge']]);
    for (const m of [...moves].reverse()) expect((await undo(m)).refused).toEqual([]);
    const { 'crew/renames.log': log, ...now } = tree(CONVS);
    expect(now).toEqual(was.convs);
    expect(state).toEqual(was.state);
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

// A chat that carries on under a new id (a Telegram group turned supergroup): its transcripts still name the old id.
describe('a moved chat keeps its former id', () => {
  const TG = 'telegram';
  const OLD = 'tg:-5000000101', NEW = 'tg:-1005000000101';
  const tgDir = (slug) => slugDir(TG, slug);
  const movedState = (ids = [OLD]) => {
    let s = ensureContact(emptyState(), TG, ids[0], { pushedName: 'Admin' }).state;
    for (const [a, b] of ids.slice(1).map((x, i) => [ids[i], x])) s = moveChatId(s, TG, a, b);
    return s;
  };
  const folderOf = (chatId) => transcriptOf(chatId).replace(/slug: .*/, `slug: Admin`);
  const seedFolder = (slug, ...chats) => { for (const [file, id] of chats) put(join(tgDir(slug), file), folderOf(id)); };
  const mixedLogs = () => logs.filter((l) => /two chats in one folder/.test(l));

  it('moving it, then renaming it: no mixed-folder report, now or after a restart', async () => {
    state = ensureContact(emptyState(), TG, OLD, { pushedName: 'Admin' }).state;
    const said = [];
    const c = contacts({ onMixedFolder: (m) => said.push(m) });
    expect(await c.resolve(TG, OLD, { chatName: 'Admin' })).toBe('Admin');
    seedFolder('Admin', ['transcript.md', OLD], ['transcript.nu.md', OLD]);
    state = moveChatId(state, TG, OLD, NEW);
    expect(await c.resolve(TG, NEW, { chatName: 'Admin 2' })).toBe('Admin 2');
    expect(await contacts({ onMixedFolder: (m) => said.push(m) }).resolve(TG, NEW, { chatName: 'Admin 3' })).toBe('Admin 3');
    expect(said).toEqual([]);
    expect(mixedLogs()).toEqual([]);
  });

  it('a folder that really holds another chat is still reported, for a moved chat too', async () => {
    state = movedState([OLD, NEW]);
    seedFolder('Admin', ['transcript.md', OLD], ['transcript.nu.md', 'tg:-42']);
    const said = [];
    await contacts({ onMixedFolder: (m) => said.push(m) }).resolve(TG, NEW, { chatName: 'Admin 2' });
    expect(said).toEqual([expect.objectContaining({ chatId: NEW, other: 'tg:-42' })]);
  });

  it('findChatFolder finds the moved chat\'s folder by a transcript naming the old id', async () => {
    state = movedState([OLD, NEW]);
    seedFolder('Admin', ['transcript.nu.md', OLD]);
    expect(await findChatFolder({ dir: join(_HOME, 'conversations', TG), ids: chatIdsOf(state, TG, NEW) })).toBe('Admin');
  });

  it('every former id survives a round trip, a second move, and covers its aliases', () => {
    const NEWER = 'tg:-1005000000999', SIDE = 'tg:-77';
    let s = movedState([OLD, NEW]);
    s = { ...s, contacts: { ...s.contacts, [TG]: { ...s.contacts[TG], [SIDE]: { aliasOf: NEW } } } };
    s = moveChatId(s, TG, NEW, NEWER);
    const back = parse(serialize(s));
    expect(back.contacts[TG][NEWER].moved_from).toEqual([OLD, NEW]);
    expect([...chatIdsOf(back, TG, NEWER)].sort()).toEqual([OLD, NEW, NEWER, SIDE].sort());
  });
});
