// Per-node room file names are ALWAYS ON (operator 2026-12-16; they were opt-in with `sync` on 2026-12-13): every file a node writes for itself in a conversation folder carries its node_name, so two nodes never write one file.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import * as core from '../src/room-core.mjs';
import { Room } from '../src/room-core.mjs';
import { rollTranscript, renameLogLine } from '../src/conversations-state.mjs';
import { writeConfigCard } from '../src/spine/being-config-card.mjs';
import { createMedia } from '../src/spine/media.mjs';
import { createConfigResolver, readHeartbeatFiles } from '../src/spine/config-resolver.mjs';
import { mediaFileName, mediaIndexLine } from '../src/media-save.mjs';
import { readBack } from '../src/bridges/limb-intake.mjs';
import { compactedNotice } from '../src/spine/compaction.mjs';
import { knownNodeNames, ownNodeNamesOf } from '../src/spine/node-names.mjs';
import { restartKeysChanged, isRestartKey } from '../src/spine/config-swap.mjs';

const legacy = (name = 'kg') => core.setRoomNode(name, null);                       // what boot does with no sync key
const synced = (name = 'kg', zone = null) => core.setRoomNode(name, zone, { sync: true });
beforeEach(() => synced('kg'));
afterAll(() => core.setRoomNode(null));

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
const head = (id) => ['---', 'name: Roll', `thread_id: ${id}`, '---', '', ''].join('\n');
const AT = Date.parse('2026-12-12T03:30:00Z');        // 22:30 the day before in New York

describe('the switch: syncModeOf (config sync)', () => {
  const cfg = (sync, node_name = 'kg') => ({ node_name, sync });
  const ID = 'MFZWI3D-BONSGYC-YLTMRWG-C43ENR5-QXGZDMM-FZWI3DP-BONSGYY-LTMRWAD';
  const ID2 = 'P56IOI7-MZJNU2Y-IQGDREY-DM2MGTI-MGL3BXN-PQ6W5BM-TBBZ4TJ-XZWICQ2';

  it('no sync key, or enabled not true: off, and nothing to say', () => {
    for (const s of [undefined, null, {}, { enabled: false, nodes: { kg: null } }, { enabled: 'yes', nodes: { kg: null } }]) expect(core.syncModeOf(cfg(s))).toEqual({ on: false, why: null });
  });

  it('enabled, node_name a key, device ids null or Syncthing ids: on', () => {
    expect(core.syncModeOf(cfg({ enabled: true, nodes: { kg: null, nu: null } }))).toEqual({ on: true, why: null });
    expect(core.syncModeOf(cfg({ enabled: true, nodes: { kg: ID, 'do': ID2.toLowerCase(), nu: null } }))).toEqual({ on: true, why: null });
  });

  it('a name that could collide keeps it off and says why', () => {
    const why = (s, n) => core.syncModeOf(cfg(s, n)).why;
    // names are CLEANED before they are compared (operator 2026-12-16): a node_name or key with other characters is not refused
    expect(why({ enabled: true, nodes: { kg: null } }, 'k.g')).toBe('node_name "k-g" is not in sync.nodes');
    expect(why({ enabled: true, nodes: { nu: null } })).toBe('node_name "kg" is not in sync.nodes');
    expect(core.syncModeOf(cfg({ enabled: true, nodes: { KG: null } }))).toEqual({ on: true, why: null });          // KG cleans to kg: the same node
    expect(core.syncModeOf(cfg({ enabled: true, nodes: { kg: null, 'n.u': null } }))).toEqual({ on: true, why: null });   // n.u -> n-u
    // two keys that clean to one name would write the same files: the case twin check, now on the cleaned names
    expect(why({ enabled: true, nodes: { kg: null, nu: null, NU: null } })).toMatch(/sync\.nodes "nu" and "NU" are the same node name once cleaned \("nu"\)/);
    expect(why({ enabled: true, nodes: { kg: null, EDW: null, edw: null } })).toMatch(/"EDW" and "edw" are the same node name once cleaned/);
    expect(why({ enabled: true, nodes: { kg: null, 'n.u': null, 'n u': null } })).toMatch(/same node name once cleaned \("n-u"\)/);
    expect(why({ enabled: true, nodes: { kg: 'not-a-device' } })).toMatch(/sync\.nodes\.kg: "not-a-device" is not a Syncthing device id/);
    expect(why({ enabled: true, nodes: { kg: ID, nu: ID } })).toMatch(/name the same device/);
    expect(why({ enabled: true, nodes: ['kg'] })).toMatch(/sync\.nodes is not a map/);
    expect(why({ enabled: true })).toMatch(/sync\.nodes is not a map/);
  });

  it('syncNamesOf: Syncthing is given the cleaned node, nodes and addresses', () => {
    expect(core.syncNamesOf({ node_name: 'Leo Mac', sync: { nodes: { 'Leo Mac': ID, KG: null }, addresses: { KG: 'tcp://a:1' } } }))
      .toEqual({ node: 'leo-mac', nodes: { 'leo-mac': ID, kg: null }, addresses: { kg: 'tcp://a:1' } });
  });

  it('sync.enabled and sync.nodes are restart keys: the mode is set once, at boot', () => {
    expect(isRestartKey('sync.enabled')).toBe(true);
    expect(isRestartKey('sync.nodes.nu')).toBe(true);
    expect(restartKeysChanged({ node_name: 'kg' }, { node_name: 'kg', sync: { enabled: true, nodes: { kg: null } } })).toEqual(['sync']);
    expect(restartKeysChanged({ sync: { enabled: true, nodes: { kg: null } } }, { sync: { enabled: true, nodes: { kg: null, nu: null } } })).toEqual(['sync']);
  });

  it('sync.nodes are known node names (the peer list: own ∪ peer_nodes ∪ routes ∪ sync.nodes)', () => {
    expect([...knownNodeNames({ node_name: 'kg', peer_nodes: ['kg', 'do'], sync: { enabled: false, nodes: { nu: null } } })].sort()).toEqual(['do', 'kg', 'nu']);
    expect([...knownNodeNames({ node_name: 'kg', sync: { nodes: ['x'] } })]).toEqual(['kg']);
  });
});

describe('sync off (the default): exactly the legacy names', () => {
  for (const [label, set] of [['no node set (a tool, a test)', () => core.setRoomNode(null)], ['boot with no sync key', () => legacy('kg')]]) {
    describe(label, () => {
      beforeEach(set);

      it('transcript.md, transcript-<key>.md; no local/ in the tree; stores beside the archives; backups in directives/.bak', () => {
        const room = Room.forChat('whatsapp', 'x');
        expect(room.transcriptPath).toBe(join(room.baseDir(), 'transcript.md'));
        expect(room.transcriptPathFor('SI+x')).toBe(join(room.baseDir(), 'transcript-SI+x.md'));
        expect(room.treeDirs()).not.toContain(join(room.baseDir(), 'local'));
        expect(room.cliStoresDir).toBe(room.transcriptsDir);
        expect(core.cliStoreName('T1')).toBe('T1.cli');
        expect(room.directivesBakDir).toBe(join(room.directivesDir, '.bak'));
        expect(room.configCardPath).toBe(join(room.directivesDir, 'config.readonly.yaml'));
        expect(room.renamesLogPath).toBe(join(room.baseDir(), 'renames.log'));
        expect(room.mediaIndexPath).toBe(join(room.mediaDir, 'index.md'));
        expect(core.nodeFile('admin-access', 'log')).toBe('admin-access.log');
      });

      it('a roll archives as transcripts/<thread_id>.md, a side room as <thread_id>--<key>.md; any transcript-<key>.md rides along', async () => {
        const room = Room.forChat('whatsapp', 'roll-legacy');
        const fs = fakeFs({ [room.transcriptPath]: `${head('T-A')}hola\n`, [room.transcriptPathFor('SI+x')]: 'side\n' });
        expect(await rollTranscript('whatsapp', 'roll-legacy', { io: fs.io, now: () => AT })).toBe(join(room.transcriptsDir, 'T-A.md'));
        expect(fs.files[join(room.transcriptsDir, 'T-A--SI+x.md')]).toBe('side\n');
        fs.files[room.transcriptPath] = `${head('T-A')}otra\n`;
        expect(await rollTranscript('whatsapp', 'roll-legacy', { io: fs.io })).toBe(join(room.transcriptsDir, 'T-A-2.md'));
        fs.files[room.transcriptPathFor('fork1')] = `${head('T-F')}f\n`;
        expect(await rollTranscript('whatsapp', 'roll-legacy', { io: fs.io, key: 'fork1' })).toBe(join(room.transcriptsDir, 'T-F--fork1.md'));
      });

      it('media named by the message id; the index line has no #id', async () => {
        const copies = [], appended = [];
        const media = createMedia({
          contacts: { resolve: async () => 'm' },
          io: { copyFile: async (_, to) => { copies.push(basename(to)); }, mkdir: async () => {}, chmod: async () => {}, appendFile: async (p, l) => { appended.push([p, l]); } },
        });
        // localPath does not exist: nothing reads the bytes when sync is off
        await media.save({ chatID: 'c1', localPath: join(tmpdir(), 'egpt-no-such-file.jpg'), kind: 'image', mime: 'image/jpeg', ts: Date.UTC(2026, 11, 9, 14, 33, 3), senderName: 'An', msgId: '117886' });
        expect(copies).toEqual(['20261209-143303-an-image-117886.jpg']);
        expect(appended).toEqual([[join(Room.forChat('whatsapp', 'm').mediaDir, 'index.md'), '- 2026-12-09 14:33 · An · image · [20261209-143303-an-image-117886.jpg](20261209-143303-an-image-117886.jpg)\n']]);
      });

      it('the config card, the renames log', async () => {
        const room = tmpRoom();
        expect(await writeConfigCard(room, 'e', 'e:\n  model: opus\n')).toBe(true);
        expect(existsSync(join(room.directivesDir, 'config.readonly.yaml'))).toBe(true);
        appendFileSync(room.renamesLogPath, renameLogLine('old', 'new', 'name changed'), 'utf8');
        expect(readFileSync(join(room.baseDir(), 'renames.log'), 'utf8')).toContain('old  →  new');
      });

      it('the notices name transcript.md', async () => {
        expect(compactedNotice({ node: 'kg', label: 'E', chat: 'acim' })).toBe('🗜️ kg · E in acim compacted its context. The full history stays in its transcript.md.');
        const logs = [];
        const doc = 'Bea@[F].wa (10:00) #v1: (voice note, 3s — being transcribed…)\n\nBea@[F].wa (10:01): [re #v1] (voice transcription, 3s) hola\n\n';
        await readBack({ text: 'e', replyToId: 'v1', ownerSent: () => true, replyWake: ['e'], readTranscript: async () => doc, chatId: 'c', title: 'F', network: 'whatsapp', msgId: 'm9', send: async () => ({ confirmedId: 'x' }), onLog: (m) => logs.push(m) });
        expect(logs).toEqual([expect.stringContaining('(reused from transcript.md; trigger #m9 untouched)')]);
      });
    });
  }
});

describe('sync on — the live transcript is this node\'s', () => {
  it('transcript.<node>.md; a side room\'s transcript-<key>.<node>.md', () => {
    const room = Room.forChat('whatsapp', 'x');
    expect(room.transcriptPath).toBe(join(room.baseDir(), 'transcript.kg.md'));
    expect(room.transcriptPathFor('SI+x')).toBe(join(room.baseDir(), 'transcript-SI+x.kg.md'));
    expect(room.transcriptPathFor(null)).toBe(room.transcriptPath);
  });

  it('sync asked for with no node name: legacy names, never a guessed node', () => {
    core.setRoomNode(null, null, { sync: true });
    expect(core.roomSync()).toBe(false);
    expect(Room.forChat('whatsapp', 'x').transcriptPath).toMatch(/[\\/]transcript\.md$/);
  });
});

describe('sync on — a rolled transcript is archived as transcript.<node>.<yymmddhhmm>.md, in the node\'s zone', () => {
  const SURFACE = 'whatsapp', SLUG = 'roll-node';
  const room = () => Room.forChat(SURFACE, SLUG);
  const arch = (name) => join(room().transcriptsDir, name);

  it('stamp in default_time_zone; front matter keeps thread_id; a taken name takes -2', async () => {
    synced('kg', 'America/New_York');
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

describe('sync on — the other per-node files carry the node name', () => {
  it('directives/config.readonly.<node>.yaml', async () => {
    const room = tmpRoom();
    expect(await writeConfigCard(room, 'e', 'e:\n  model: opus\n')).toBe(true);
    expect(existsSync(join(room.directivesDir, 'config.readonly.kg.yaml'))).toBe(true);
    expect(existsSync(join(room.directivesDir, 'config.readonly.yaml'))).toBe(false);
  });

  it('renames.<node>.log', async () => {
    const room = tmpRoom();
    appendFileSync(room.renamesLogPath, renameLogLine('old', 'new', 'name changed'), 'utf8');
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

describe('node-directed beats: heartbeats/<name>.<node>.yaml runs only on that node, in both modes', () => {
  const nodes = { own: new Set(['kg']), known: new Set(['kg', 'do', 'nu']) };
  const entity = () => {
    const home = mkdtempSync(join(tmpdir(), 'egpt-nodebeats-'));
    const dir = join(home, 'conversations', 'whatsapp', 'b');
    mkdirSync(join(dir, 'heartbeats'), { recursive: true });
    const put = (name, text) => writeFileSync(join(dir, 'heartbeats', name), text);
    return { home, dir, put };
  };

  for (const [mode, set] of [['sync off', () => legacy('kg')], ['sync on', () => synced('kg')]]) {
    it(`${mode}: own node's beats load under their name; another node's do not; an unsuffixed one runs as today; a non-node dot is part of the name`, async () => {
      set();
      const e = entity();
      e.put('mine.kg.yaml', 'frequency: 1h\ncommand: a\n');
      e.put('theirs.nu.yaml', 'frequency: 1h\ncommand: b\n');
      e.put('legacy.yaml', 'frequency: 1h\ncommand: c\n');
      e.put('morning.v2.yaml', 'frequency: 1h\ncommand: d\n');
      const beats = await readHeartbeatFiles(e.dir, nodes);
      expect(Object.keys(beats).sort()).toEqual(['legacy', 'mine', 'morning.v2']);
      expect(beats.mine).toEqual({ body: { frequency: '1h', command: 'a' }, file: 'mine.kg.yaml' });
      expect(beats.legacy).toEqual({ body: { frequency: '1h', command: 'c' }, file: 'legacy.yaml' });
    });
  }

  it('a node-directed file wins over a legacy one of the same name', async () => {
    const e = entity();
    e.put('dojo.yaml', 'frequency: 1h\ncommand: legacy\n');
    e.put('dojo.kg.yaml', 'frequency: 1h\ncommand: kg\n');
    expect(await readHeartbeatFiles(e.dir, nodes)).toEqual({ dojo: { body: { frequency: '1h', command: 'kg' }, file: 'dojo.kg.yaml' } });
  });

  it('a Syncthing conflict copy or temp file is no beat: a shared beat runs once, a node-directed one only on its node', async () => {
    const e = entity();
    e.put('dojo.yaml', 'frequency: 1h\ncommand: a\n');
    e.put('dojo.sync-conflict-20261213-101500-NUNODE7.yaml', 'frequency: 1h\ncommand: b\n');
    e.put('mine.kg.sync-conflict-20261213-101500-NUNODE7.yaml', 'frequency: 1h\ncommand: c\n');
    e.put('theirs.nu.sync-conflict-20261213-101500-KGNODE7.yaml', 'frequency: 1h\ncommand: d\n');
    e.put('~syncthing~next.yaml.tmp', 'frequency: 1h\ncommand: e\n');
    e.put('.syncthing.next.yaml.tmp', 'frequency: 1h\ncommand: f\n');
    expect(await readHeartbeatFiles(e.dir, nodes)).toEqual({ dojo: { body: { frequency: '1h', command: 'a' }, file: 'dojo.yaml' } });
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

// Operator 2026-12-16: the node name is URL-like; one that is not is CLEANED, never fatal ("no puedes dejar un nodo caido").
describe('cleanNodeName / namesModeOf: a node_name that is not URL-like is cleaned', () => {
  it('cleans: lowercase, other characters to -, repeats collapsed, edges trimmed, cut to 32, empty = node', () => {
    const cases = { EDW: 'edw', 'Leo Mac': 'leo-mac', 'kg.1': 'kg-1', kg_1: 'kg-1', '--': 'node', '': 'node', '   ': 'node', '-kg-': 'kg', 'kg---1': 'kg-1', 'Ünï': 'n', 'a/b\\c': 'a-b-c', kg: 'kg', 'leo-mac': 'leo-mac' };
    for (const [raw, want] of Object.entries(cases)) expect(core.cleanNodeName(raw)).toBe(want);
    expect(core.cleanNodeName(null)).toBe('node');
    const long = core.cleanNodeName('x'.repeat(40));
    expect(long).toBe('x'.repeat(32));
    expect(core.cleanNodeName(`${'x'.repeat(31)}-yyyy`)).toBe('x'.repeat(31));   // the cut lands on a hyphen: trimmed again
    for (const raw of Object.keys(cases)) expect(core.NODE_NAME_RE.test(core.cleanNodeName(raw))).toBe(true);
  });

  it('namesModeOf: on, with the cleaned name and one note when cleaning changed it; no node_name: off', () => {
    expect(core.namesModeOf({ node_name: 'kg' })).toEqual({ on: true, node: 'kg', note: null, why: null });
    expect(core.namesModeOf({ node_name: 'Leo Mac' })).toEqual({ on: true, node: 'leo-mac', note: 'node_name "Leo Mac" is not URL-like; using "leo-mac"', why: null });
    expect(core.namesModeOf({ node_name: '--' }).node).toBe('node');
    expect(core.namesModeOf({}).on).toBe(false);
    // a sync that is not enabled does not matter, and neither does a sync that fails for another reason: names stay on
    expect(core.namesModeOf({ node_name: 'kg', sync: { enabled: false, nodes: { a: null, A: null } } }).on).toBe(true);
    expect(core.namesModeOf({ node_name: 'kg', sync: { enabled: true, nodes: { nu: null } } }).on).toBe(true);
  });

  it('namesModeOf: two sync.nodes entries that clean to one name keep the LEGACY names (the "names stay legacy" branch)', () => {
    for (const nodes of [{ EDW: null, edw: null, kg: null }, { 'Leo Mac': null, 'Leo-Mac': null }]) {
      const m = core.namesModeOf({ node_name: 'kg', sync: { enabled: true, nodes } });
      expect(m.on).toBe(false);
      expect(m.node).toBe('kg');
      expect(m.why).toMatch(/same node name once cleaned.*legacy/);
      expect(core.syncModeOf({ node_name: 'kg', sync: { enabled: true, nodes } }).on).toBe(false);
    }
  });

  it('knownNodeNames / ownNodeNamesOf carry the cleaned names, so beat files x.leo-mac.yaml are this node\'s', () => {
    const cfg = { node_name: 'Leo Mac', sync: { nodes: { 'Leo Mac': null, 'Nu.2': null } } };
    expect([...knownNodeNames(cfg)].sort()).toEqual(['leo mac', 'leo-mac', 'nu-2', 'nu.2']);
    expect(ownNodeNamesOf(cfg).has('leo-mac')).toBe(true);
  });
});

describe('a node_name with a hyphen ("leo-mac", what "Leo Mac" cleans to)', () => {
  const cfg = (nodes, node_name = 'leo-mac') => ({ node_name, sync: { enabled: true, nodes } });

  it('is a sync node name; uppercase, spaces, dots, slashes, _, doubled or edge hyphens and 33+ characters are cleaned into one', () => {
    expect(core.syncModeOf(cfg({ 'leo-mac': null, kg: null }))).toEqual({ on: true, why: null });
    // PR #166 refused each of these; they are cleaned now: the same node as its cleaned key, and as itself
    for (const bad of ['Leo Mac', 'Leo.Mac', 'Leo/Mac', 'Leo_Mac', 'LeoMac', 'leo--mac', '-leo-', 'a'.repeat(33)]) {
      expect(core.syncModeOf(cfg({ [bad]: null }, bad))).toEqual({ on: true, why: null });
      expect(core.syncModeOf(cfg({ [bad]: null, nu: null }, core.cleanNodeName(bad)))).toEqual({ on: true, why: null });
    }
    // "Leo Mac" and "Leo-Mac" were two names before; they clean to one, so they would write the same files
    expect(core.syncModeOf(cfg({ 'Leo Mac': null, 'Leo-Mac': null }, 'Leo Mac')).why).toMatch(/"Leo Mac" and "Leo-Mac" are the same node name once cleaned \("leo-mac"\)/);
    expect(core.syncModeOf(cfg({ 'Leo Mac': null, 'leo mac': null }, 'Leo Mac')).why).toMatch(/same node name once cleaned/);
  });

  it('the transcript, its archive stem, the side rooms, the media index and the other per-node files carry it as is', () => {
    synced('leo-mac', 'America/New_York');
    const room = Room.forChat('whatsapp', 'x');
    expect(room.transcriptPath).toBe(join(room.baseDir(), 'transcript.leo-mac.md'));
    expect(room.transcriptPathFor('SI+x')).toBe(join(room.baseDir(), 'transcript-SI+x.leo-mac.md'));
    expect(core.transcriptArchiveStem(null, AT)).toBe('transcript.leo-mac.2612112230');
    expect(core.transcriptArchiveStem('SI+x', AT)).toBe('transcript-SI+x.leo-mac.2612112230');
    expect(room.mediaIndexPath).toBe(join(room.mediaDir, 'index.leo-mac.md'));
    expect(room.configCardPath).toBe(join(room.directivesDir, 'config.readonly.leo-mac.yaml'));
    expect(room.renamesLogPath).toBe(join(room.baseDir(), 'renames.leo-mac.log'));
    expect(core.nodeFile('admin-access', 'log')).toBe('admin-access.leo-mac.log');
    expect(core.sideTranscriptKey('transcript-SI+x.leo-mac.md')).toBe('SI+x');
    expect(core.sideTranscriptKey('transcript-SI+x.kg.md')).toBeNull();
    expect(core.splitNodeSuffix('morning.leo-mac', new Set(['leo-mac']))).toEqual({ base: 'morning', node: 'leo-mac' });
  });

  it('a roll archives transcript.leo-mac.<stamp>.md, its side room rides along; kg\'s files are not touched', async () => {
    synced('leo-mac', 'America/New_York');
    const r = Room.forChat('whatsapp', 'roll-space');
    const kg = { [join(r.baseDir(), 'transcript.kg.md')]: `${head('T-A')}kg\n`, [join(r.baseDir(), 'transcript-SI+x.kg.md')]: 'kg side\n' };
    const fs = fakeFs({ [r.transcriptPath]: `${head('T-A')}main\n`, [r.transcriptPathFor('SI+x')]: 'side\n', ...kg });
    expect(await rollTranscript('whatsapp', 'roll-space', { io: fs.io, now: () => AT })).toBe(join(r.transcriptsDir, 'transcript.leo-mac.2612112230.md'));
    expect(fs.files[join(r.transcriptsDir, 'transcript-SI+x.leo-mac.2612112230.md')]).toBe('side\n');
    for (const [p, text] of Object.entries(kg)) expect(fs.files[p]).toBe(text);
  });

  it('a beat x.leo-mac.yaml runs on "leo-mac" and is skipped on kg', async () => {
    const home = mkdtempSync(join(tmpdir(), 'egpt-nodebeats-'));
    const dir = join(home, 'conversations', 'whatsapp', 'b');
    mkdirSync(join(dir, 'heartbeats'), { recursive: true });
    writeFileSync(join(dir, 'heartbeats', 'x.leo-mac.yaml'), 'frequency: 1h\ncommand: a\n');
    const known = new Set(['leo-mac', 'kg']);
    expect(await readHeartbeatFiles(dir, { own: new Set(['leo-mac']), known })).toEqual({ x: { body: { frequency: '1h', command: 'a' }, file: 'x.leo-mac.yaml' } });
    expect(await readHeartbeatFiles(dir, { own: new Set(['kg']), known })).toEqual({});
  });
});

describe('sync on — local/ is in every room', () => {
  it('the Room tree has local/; CLI stores and directives backups live there', () => {
    const room = Room.forChat('whatsapp', 'x');
    expect(room.treeDirs()).toContain(join(room.baseDir(), 'local'));
    expect(room.cliStoresDir).toBe(join(room.baseDir(), 'local', 'cli-stores'));
    expect(core.cliStoreName('T1')).toBe('T1');
    expect(room.directivesBakDir).toBe(join(room.baseDir(), 'local', 'directives.bak'));
  });
});

describe('sync on — the same bytes get the same media name on every node', () => {
  const BYTES = 'the same photo, heard by kg and by NU';
  const SHA8 = createHash('sha256').update(BYTES).digest('hex').slice(0, 8);
  const TS = Date.UTC(2026, 11, 9, 14, 33, 3);

  it('mediaFileName: the 8-hex fingerprint where the per-node message counter was', () => {
    expect(mediaFileName({ ts: TS, senderName: 'An', kind: 'image', mime: 'image/jpeg', fingerprint: SHA8, msgId: '7' })).toBe(`20261209-143303-an-image-${SHA8}.jpg`);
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

describe('sync on — the notices name this node\'s transcript', () => {
  it('the compaction notice', () => {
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
});
