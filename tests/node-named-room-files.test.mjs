// Conversation folders are synced between nodes (operator 2026-12-12): every file a node writes for
// itself there carries its node_name, so two nodes never write one file.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import * as core from '../src/room-core.mjs';
import { Room } from '../src/room-core.mjs';
import { rollTranscript, appendRenameLog } from '../src/conversations-state.mjs';
import { writeConfigCard } from '../src/spine/being-config-card.mjs';
import { createMedia } from '../src/spine/media.mjs';
import { createConfigResolver, readHeartbeatFiles } from '../src/spine/config-resolver.mjs';
import { mediaFileName, mediaIndexLine } from '../src/media-save.mjs';
import { readBack } from '../src/bridges/limb-intake.mjs';
import { compactedNotice } from '../src/spine/compaction.mjs';

const setNode = (name, zone = null) => core.setRoomNode?.(name, zone);
beforeEach(() => setNode('kg'));
afterAll(() => setNode(null));

const tmpRoom = () => {
  const dir = mkdtempSync(join(tmpdir(), 'egpt-nodefiles-'));
  return new (class extends Room { baseDir() { return dir; } })();
};

// path → text; rename MOVES, readdir lists one level.
const fakeFs = (files) => ({ files, io: {
  mkdir: async () => {},
  readFile: async (p) => { if (!(p in files)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return files[p]; },
  writeFile: async (p, d) => { files[p] = d; },
  rename: async (a, b) => { files[b] = files[a]; delete files[a]; },
  readdir: async (dir) => {
    const nd = (p) => p.replace(/\\/g, '/');
    const prefix = nd(dir).replace(/\/$/, '') + '/';
    const out = new Set();
    for (const k of Object.keys(files)) { const nk = nd(k); if (nk.startsWith(prefix)) { const rest = nk.slice(prefix.length); if (rest && !rest.includes('/')) out.add(rest); } }
    return [...out];
  },
} });

describe('ruling 1 — the live transcript is this node\'s', () => {
  it('transcript.<node>.md; a side room\'s transcript-<key>.<node>.md', () => {
    const room = Room.forChat('whatsapp', 'x');
    expect(room.transcriptPath).toBe(join(room.baseDir(), 'transcript.kg.md'));
    expect(room.transcriptPathFor('SI+x')).toBe(join(room.baseDir(), 'transcript-SI+x.kg.md'));
    expect(room.transcriptPathFor(null)).toBe(room.transcriptPath);
  });

  it('no node set: a path is refused, never guessed', () => {
    setNode(null);
    expect(() => Room.forChat('whatsapp', 'x').transcriptPath).toThrow(/node/);
  });
});

describe('ruling 1 — a rolled transcript is archived as transcript.<node>.<yymmddhhmm>.md, in the node\'s zone', () => {
  const SURFACE = 'whatsapp', SLUG = 'roll-node';
  const room = () => Room.forChat(SURFACE, SLUG);
  const head = (id) => ['---', 'name: Roll', `thread_id: ${id}`, '---', '', ''].join('\n');
  const AT = Date.parse('2026-12-12T03:30:00Z');        // 22:30 the day before in New York
  const arch = (name) => join(room().transcriptsDir, name);

  it('stamp in default_time_zone; front matter keeps thread_id; a taken name takes -2', async () => {
    setNode('kg', 'America/New_York');
    const fs = fakeFs({ [room().transcriptPath]: `${head('T-A')}hola\n` });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now: () => AT })).toBe(arch('transcript.kg.2612112230.md'));
    expect(fs.files[arch('transcript.kg.2612112230.md')]).toBe(`${head('T-A')}hola\n`);
    fs.files[room().transcriptPath] = `${head('T-B')}otra\n`;
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now: () => AT })).toBe(arch('transcript.kg.2612112230-2.md'));
  });

  it('UTC when the node has no zone', async () => {
    const fs = fakeFs({ [room().transcriptPath]: `${head('T-A')}x\n` });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now: () => AT })).toBe(arch('transcript.kg.2612120330.md'));
  });

  it('side rooms ride along as transcript-<key>.<node>.<stamp>.md; another node\'s files are not touched', async () => {
    const r = room();
    const other = { [join(r.baseDir(), 'transcript.nu.md')]: `${head('T-A')}nu\n`, [join(r.baseDir(), 'transcript-SI+x.nu.md')]: 'nu side\n' };
    const fs = fakeFs({ [r.transcriptPath]: `${head('T-A')}main\n`, [r.transcriptPathFor('SI+x')]: 'side\n', ...other });
    await rollTranscript(SURFACE, SLUG, { io: fs.io, now: () => AT });
    expect(fs.files[arch('transcript-SI+x.kg.2612120330.md')]).toBe('side\n');
    for (const [p, text] of Object.entries(other)) expect(fs.files[p]).toBe(text);
  });

  it('a fork\'s own key rolls alone to transcript-<key>.<node>.<stamp>.md', async () => {
    const r = room();
    const fs = fakeFs({ [r.transcriptPathFor('fork1')]: `${head('T-F')}f\n` });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now: () => AT, key: 'fork1' })).toBe(arch('transcript-fork1.kg.2612120330.md'));
  });
});

describe('ruling 2 — the other per-node files carry the node name', () => {
  it('directives/config.readonly.<node>.yaml', async () => {
    const room = tmpRoom();
    expect(await writeConfigCard(room, 'e', 'e:\n  model: opus\n')).toBe(true);
    expect(existsSync(join(room.directivesDir, 'config.readonly.kg.yaml'))).toBe(true);
    expect(existsSync(join(room.directivesDir, 'config.readonly.yaml'))).toBe(false);
  });

  it('renames.<node>.log', async () => {
    const room = tmpRoom();
    await appendRenameLog(room, 'old', 'new', 'name changed');
    expect(readFileSync(join(room.baseDir(), 'renames.kg.log'), 'utf8')).toContain('old  →  new');
  });

  it('media/index.<node>.md', async () => {
    const appended = [];
    const media = createMedia({
      contacts: { resolve: async () => 'm' },
      io: { copyFile: async () => {}, mkdir: async () => {}, chmod: async () => {}, appendFile: async (p) => { appended.push(p); } },
    });
    const src = join(mkdtempSync(join(tmpdir(), 'egpt-nodefiles-')), 'x.jpg');
    writeFileSync(src, 'jpg');
    await media.save({ chatID: 'c1', localPath: src, kind: 'image', ts: 0, senderName: 'An', msgId: '7' });
    expect(appended).toEqual([join(Room.forChat('whatsapp', 'm').mediaDir, 'index.kg.md')]);
  });
});

describe('ruling 4 — heartbeats/<name>.<node>.yaml runs only on that node', () => {
  const nodes = { own: new Set(['kg']), known: new Set(['kg', 'do', 'nu']) };
  const entity = () => {
    const home = mkdtempSync(join(tmpdir(), 'egpt-nodebeats-'));
    const dir = join(home, 'conversations', 'whatsapp', 'b');
    mkdirSync(join(dir, 'heartbeats'), { recursive: true });
    const put = (name, text) => writeFileSync(join(dir, 'heartbeats', name), text);
    return { home, dir, put };
  };

  it('own node\'s beats load under their name; another node\'s do not; an unsuffixed (legacy) one runs as today; a non-node dot is part of the name', async () => {
    const e = entity();
    e.put('mine.kg.yaml', 'frequency: 1h\ncommand: a\n');
    e.put('theirs.nu.yaml', 'frequency: 1h\ncommand: b\n');
    e.put('legacy.yaml', 'frequency: 1h\ncommand: c\n');
    e.put('morning.v2.yaml', 'frequency: 1h\ncommand: d\n');
    const beats = await readHeartbeatFiles(e.dir, nodes);
    expect(Object.keys(beats).sort()).toEqual(['legacy', 'mine', 'morning.v2']);
    expect(beats.mine).toEqual({ body: { frequency: '1h', command: 'a' }, file: 'mine.kg.yaml' });
  });

  it('a node-directed file wins over a legacy one of the same name', async () => {
    const e = entity();
    e.put('dojo.yaml', 'frequency: 1h\ncommand: legacy\n');
    e.put('dojo.kg.yaml', 'frequency: 1h\ncommand: kg\n');
    expect(await readHeartbeatFiles(e.dir, nodes)).toEqual({ dojo: { body: { frequency: '1h', command: 'kg' }, file: 'dojo.kg.yaml' } });
  });

  it('the resolver sources a node-directed beat to its real file', async () => {
    const e = entity();
    e.put('mine.kg.yaml', 'frequency: 1h\ncommand: a\n');
    const set = await createConfigResolver({
      getConfig: () => ({}), loadRegistry: async () => ({}),
      listEntityDirs: async () => [{ dir: e.dir, ns: 'whatsapp/b' }], readEntityConfig: async () => ({}),
      readEntityBeats: (dir, o) => readHeartbeatFiles(dir, { ...o, ...nodes }),
      egptHome: e.home, io: { writeFile: async () => {}, mkdir: async () => {} },
    }).collect();
    const ent = set.entities.get(e.dir);
    expect(ent.heartbeats.mine).toEqual({ frequency: '1h', command: 'a' });
    expect(ent.heartbeatSource.mine).toBe('conversations/whatsapp/b/heartbeats/mine.kg.yaml');
  });
});

describe('ruling 5 — local/ is in every room, and the card says so', () => {
  it('the Room tree has local/', () => {
    const room = Room.forChat('whatsapp', 'x');
    expect(room.treeDirs()).toContain(join(room.baseDir(), 'local'));
  });
  it('the pointers card names ./local/ and this node\'s transcript', () => {
    const card = readFileSync(new URL('../config/skeletons/room/30-pointers.md', import.meta.url), 'utf8');
    expect(card).toMatch(/^ {2}\.\/local\/ +node-only and rebuildable things go here/m);
    expect(card).toMatch(/^ {2}\.\/transcript\.\{\{node_name\}\}\.md +this thread/m);
  });
});

describe('ruling 3 — the same bytes get the same media name on every node', () => {
  const BYTES = 'the same photo, heard by kg and by NU';
  const SHA8 = createHash('sha256').update(BYTES).digest('hex').slice(0, 8);
  const TS = Date.UTC(2026, 11, 9, 14, 33, 3);

  it('mediaFileName: the 8-hex fingerprint where the per-node message counter was', () => {
    expect(mediaFileName({ ts: TS, senderName: 'An', kind: 'image', mime: 'image/jpeg', fingerprint: SHA8 })).toBe(`20261209-143303-an-image-${SHA8}.jpg`);
  });

  it('identical bytes, different message counters (kg 117886, NU 74341): one name; each index line keeps its own message id', async () => {
    const src = join(mkdtempSync(join(tmpdir(), 'egpt-nodefiles-')), 'in.jpg');
    writeFileSync(src, BYTES);
    const copies = [], lines = [];
    const media = createMedia({
      contacts: { resolve: async () => 'm' },
      io: { copyFile: async (_, to) => { copies.push(basename(to)); }, mkdir: async () => {}, chmod: async () => {}, appendFile: async (_, l) => { lines.push(l); } },
    });
    const meta = { chatID: 'c1', localPath: src, kind: 'image', mime: 'image/jpeg', ts: TS, senderName: 'An' };
    await media.save({ ...meta, msgId: '117886' });
    await media.save({ ...meta, msgId: '74341' });
    const name = `20261209-143303-an-image-${SHA8}.jpg`;
    expect(copies).toEqual([name, name]);
    expect(lines).toEqual([`- 2026-12-09 14:33 · An · image · #117886 · [${name}](${name})\n`, `- 2026-12-09 14:33 · An · image · #74341 · [${name}](${name})\n`]);
  });

  it('an index line without a message id keeps the old shape', () => {
    expect(mediaIndexLine({ ts: TS, senderName: 'An', kind: 'audio', savedName: 'a.ogg' })).toBe('- 2026-12-09 14:33 · An · audio · [a.ogg](a.ogg)\n');
  });
});

describe('leftovers — everything else a node writes for itself', () => {
  it('node-only things live under local/: CLI stores and directives backups', () => {
    const room = Room.forChat('whatsapp', 'x');
    expect(room.cliStoresDir).toBe(join(room.baseDir(), 'local', 'cli-stores'));
    expect(room.directivesBakDir).toBe(join(room.baseDir(), 'local', 'directives.bak'));
  });

  it('the compaction notice names this node\'s transcript', () => {
    expect(compactedNotice({ node: 'kg', label: 'E', chat: 'acim' })).toBe('🗜️ kg · E in acim compacted its context. The full history stays in its transcript.kg.md.');
    expect(compactedNotice({ label: 'E', transcript: 'transcript-fork1.kg.md' })).toBe('🗜️ E compacted its context. The full history stays in its transcript-fork1.kg.md.');
  });

  it('a voice note\'s transcript, reused: the log names this node\'s transcript', async () => {
    const logs = [];
    const doc = 'Bea@[F].wa (10:00) #v1: (voice note, 3s — being transcribed…)\n\nBea@[F].wa (10:01): [re #v1] (voice transcription, 3s) hola\n\n';
    const r = await readBack({
      text: 'e', replyToId: 'v1', ownerSent: () => true, replyWake: ['e'], readTranscript: async () => doc, chatId: 'c', title: 'F', network: 'whatsapp', msgId: 'm9',
      send: async () => ({ confirmedId: 'x' }), onLog: (m) => logs.push(m),
    });
    expect(r).toEqual({ done: true });
    expect(logs).toEqual([expect.stringContaining('(reused from transcript.kg.md; trigger #m9 untouched)')]);
  });

  it('the pointers card tells beings to name a beat for this node', () => {
    const card = readFileSync(new URL('../config/skeletons/room/30-pointers.md', import.meta.url), 'utf8');
    expect(card).toContain('one <name>.{{node_name}}.yaml per beat, run');
    expect(card).toContain('only on this node (a plain <name>.yaml runs on every node);');
  });
});
