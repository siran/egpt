// tests/syncthing.test.mjs — config sync's Syncthing (src/tools/syncthing.mjs): a pinned release fetched and checked, the
// .stignore from sync.chats, the REST config set on every start, the process kept running with backoff and stopped with
// the spine. Hermetic: fake fetch (download and REST), spawn, timers and pids; a temp EGPT_HOME.
import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { gzipSync, deflateRawSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  SYNCTHING_VERSION, SYNCTHING_ASSETS, GUI_ADDRESS, FOLDER_ID, OPTIONS, createSyncthing, stignoreOf, peersOf, firstConfigOf,
} from '../src/tools/syncthing.mjs';
import { RESTART_MAX_MS } from '../src/tools/front-door.mjs';
import { KNOWLEDGE_FOLDER_ID, knowledgeStignore } from '../src/spine/knowledge.mjs';
import { NOTES_FOLDER_ID, notesStignore } from '../src/bridges/app-notes.mjs';
import { SECRETS_FOLDER_ID, secretsStignore } from '../src/secrets.mjs';

const homes = [];
afterEach(() => { while (homes.length) rmSync(homes.pop(), { recursive: true, force: true }); });

const tarGz = (files) => {
  const parts = [];
  for (const [name, body] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h[156] = 0x30;
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
};
const zip = (files) => {
  const locals = [], centrals = [];
  let off = 0;
  for (const [name, body] of Object.entries(files)) {
    const n = Buffer.from(name), data = deflateRawSync(body);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(body.length, 24);
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data); centrals.push(ch, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
};
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const SYNCTHING = Buffer.from('not really syncthing');
const KG = 'MFZWI3D-BONSGYC-YLTMRWG-C43ENR5-QXGZDMM-FZWI3DP-BONSGYY-LTMRWAD';
const NU = 'P56IOI7-MZJNU2Y-IQGDREY-DM2MGTI-MGL3BXN-PQ6W5BM-TBBZ4TJ-XZWICQ2';
const DO = 'AIR6LPZ-7K4PTTV-UXQSMUU-CPQ5YWH-OEDFIIQ-JUG777G-2YQXXR5-YD6AWQR';

const HASH = '$2a$10$abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz0';
// rest: what each REST path answers ({ status, body }), or a function of the call; down: REST calls refused first;
// generate: what `syncthing generate` does with config.xml (ok: hashes the password in, nopassword, fail: exits 1).
function world({ platform = 'linux', arch = 'x64', archive = null, installed = true, nodes = { kg: null, nu: NU, do: DO }, addresses = {}, chats = ['whatsapp/eGPT Admin'], rest = {}, down = 0, generate = 'ok' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'egpt-syncthing-'));
  homes.push(home);
  const root = join(home, 'conversations');
  const urls = [], calls = [], spawns = [], generates = [], kills = [], logs = [], timers = [], exits = [];
  const procs = new Map();
  let pid = 900, refused = down;
  const answers = {
    'GET /rest/system/status': { body: { myID: KG } },
    'GET /rest/config/restart-required': { body: { requiresRestart: false } },
    'GET /rest/config/gui': { body: { user: '', password: '' } },
    ...rest,
  };
  const opts = {
    egptHome: home, root, node: 'kg', nodes, addresses, chats, platform, arch,
    log: (m) => logs.push(m),
    fetch: async (u, o = {}) => {
      if (!u.startsWith(`http://${GUI_ADDRESS}/`)) { urls.push(u); return { ok: true, status: 200, arrayBuffer: async () => archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) }; }
      const path = u.slice(`http://${GUI_ADDRESS}`.length), method = o.method ?? 'GET';
      if (refused > 0) { refused--; throw new TypeError('fetch failed'); }
      calls.push({ method, path, key: o.headers?.['X-API-Key'], body: o.body === undefined ? undefined : JSON.parse(o.body) });
      const a = answers[`${method} ${path}`];
      const { status = 200, body = null } = typeof a === 'function' ? a() : a ?? {};
      return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
    },
    spawn: (bin, args, opts) => {
      const c = Object.assign(new EventEmitter(), { pid: ++pid, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end: (s) => { c.input = s; } } });
      if (args[0] === 'generate') {
        const file = join(args[2], 'config.xml'), written = readFileSync(file, 'utf8');
        generates.push({ bin, args, opts, c, written });
        queueMicrotask(() => {
          if (generate === 'ok') writeFileSync(file, written.replace('</gui>', `<password>${HASH}</password></gui>`));
          c.emit('exit', generate === 'fail' ? 1 : 0, null);
        });
        return c;
      }
      procs.set(c.pid, [bin, ...args]);
      spawns.push({ bin, args, opts, c });
      return c;
    },
    argvOf: (p) => procs.get(p) ?? [],
    kill: (p) => { kills.push(p); procs.delete(p); },
    onExit: (fn) => exits.push(fn),
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  };
  const st = createSyncthing(opts);
  if (installed) { mkdirSync(join(home, 'bin'), { recursive: true }); writeFileSync(st.bin, SYNCTHING); }
  const fire = (ms) => { const t = timers.find((x) => x.ms === ms); timers.splice(timers.indexOf(t), 1); return t.fn(); };
  const key = () => readFileSync(join(home, 'state', 'syncthing', 'apikey'), 'utf8');
  return { home, root, st, opts, urls, calls, spawns, generates, kills, logs, timers, exits, procs, fire, key };
}

describe('sync: the notes folder', () => {
  it('with notes: a third send-receive folder at the notes root, the same peers and minDiskFree, its own .stignore (no tmp, no conflict files)', async () => {
    const w = world();
    const notes = join(w.home, 'notes');
    const st = createSyncthing({ ...w.opts, knowledge: join(w.home, 'knowledge'), notes, minDiskFree: { value: 7, unit: 'GB' } });
    await st.start();
    const put = w.calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/rest/config/folders/'));
    expect(put.map((c) => c.path)).toEqual([FOLDER_ID, KNOWLEDGE_FOLDER_ID, NOTES_FOLDER_ID].map((id) => `/rest/config/folders/${id}`));
    expect(put[2].body).toMatchObject({ id: NOTES_FOLDER_ID, path: notes, type: 'sendreceive', fsWatcherEnabled: true, ignorePerms: true, minDiskFree: { value: 7, unit: 'GB' } });
    expect(put[2].body.devices).toEqual(put[0].body.devices);
    const ignore = readFileSync(join(notes, '.stignore'), 'utf8');
    expect(ignore).toBe(notesStignore());
    expect(ignore).toContain('*.sync-conflict-*');
    expect(ignore).toContain('*.tmp');
  });

  it('notesReplicas: the other nodes with a device id (the peers the folder is shared with); null without notes', () => {
    const w = world();
    expect(createSyncthing({ ...w.opts, notes: join(w.home, 'notes') }).notesReplicas()).toEqual(['nu', 'do']);
    expect(createSyncthing({ ...w.opts }).notesReplicas()).toBeNull();
    expect(createSyncthing({ ...world({ nodes: { kg: null, nu: null } }).opts, notes: join(w.home, 'notes') }).notesReplicas()).toEqual([]);
  });

  it('without notes: no such folder', async () => {
    const w = world();
    await createSyncthing({ ...w.opts }).start();
    expect(w.calls.some((c) => c.path.endsWith(NOTES_FOLDER_ID))).toBe(false);
  });
});

describe('sync: the knowledge folder', () => {
  it('only sync.nodes are peers: a node not listed (om, her) is on neither folder and no device', async () => {
    const w = world();
    const st = createSyncthing({ ...w.opts, knowledge: join(w.home, 'knowledge') });
    await st.start();
    const ids = [KG, NU, DO];
    const devices = w.calls.find((c) => c.path === '/rest/config/devices').body.map((d) => d.deviceID);
    expect(devices.sort()).toEqual([...ids].sort());
    for (const c of w.calls.filter((x) => x.path.startsWith('/rest/config/folders/'))) expect(c.body.devices.map((d) => d.deviceID).sort()).toEqual([...ids].sort());
    expect(w.calls.find((c) => c.path.endsWith(KNOWLEDGE_FOLDER_ID)).body.ignorePerms).toBe(true);
  });

  it('with knowledge: a second send-receive folder at the knowledge root, the same peers, and its own .stignore', async () => {
    const w = world();
    const knowledge = join(w.home, 'knowledge');
    const st = createSyncthing({ ...w.opts, knowledge });
    await st.start();
    const put = w.calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/rest/config/folders/'));
    expect(put.map((c) => c.path)).toEqual([`/rest/config/folders/${FOLDER_ID}`, `/rest/config/folders/${KNOWLEDGE_FOLDER_ID}`]);
    expect(put[1].body).toMatchObject({ id: KNOWLEDGE_FOLDER_ID, path: knowledge, type: 'sendreceive', fsWatcherEnabled: true, fsWatcherDelayS: 1 });
    expect(put[1].body.devices).toEqual(put[0].body.devices);
    expect(put.map((c) => c.body.minDiskFree)).toEqual([{ value: 5, unit: 'GB' }, { value: 5, unit: 'GB' }]);
    expect(readFileSync(join(knowledge, '.stignore'), 'utf8')).toBe(knowledgeStignore());
  });

  it('minDiskFree is the one passed in (sync.min_disk_free_gb), on both folders', async () => {
    const w = world();
    const st = createSyncthing({ ...w.opts, knowledge: join(w.home, 'knowledge'), minDiskFree: { value: 12, unit: 'GB' } });
    await st.start();
    const put = w.calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/rest/config/folders/'));
    expect(put.map((c) => c.body.minDiskFree)).toEqual([{ value: 12, unit: 'GB' }, { value: 12, unit: 'GB' }]);
  });
});

describe('sync: the secrets folder', () => {
  const REST_FOLDERS = (w) => w.calls.filter((c) => c.path.startsWith('/rest/config/folders/'));

  it('without it (sync off for secrets: sync.knowledge false, or sync off): no secrets folder is configured, no ignore file written, none asked of Syncthing', async () => {
    const w = world();
    await w.st.start();
    expect(REST_FOLDERS(w).map((c) => c.path)).toEqual([`/rest/config/folders/${FOLDER_ID}`]);
    expect(existsSync(join(w.home, 'secrets'))).toBe(false);
  });

  it('with it: one more send-receive folder at secrets/, shared with exactly sync.nodes (devices replaced, no introducer, no auto-accept), its .stignore the node names', async () => {
    const w = world({ nodes: { kg: null, nu: NU, do: DO } });
    const secrets = join(w.home, 'secrets');
    const st = createSyncthing({ ...w.opts, knowledge: join(w.home, 'knowledge'), secrets });
    await st.start();
    const put = REST_FOLDERS(w).find((c) => c.path.endsWith(SECRETS_FOLDER_ID));
    expect(put.method).toBe('PUT');
    expect(put.body).toMatchObject({ id: SECRETS_FOLDER_ID, path: secrets, type: 'sendreceive', ignorePerms: true, fsWatcherEnabled: true });
    expect(put.body.devices.map((d) => d.deviceID).sort()).toEqual([KG, NU, DO].sort());
    const devices = w.calls.find((c) => c.path === '/rest/config/devices');
    expect(devices.method).toBe('PUT');   // the whole list replaced: a device that is not in sync.nodes does not survive
    expect(devices.body.map((d) => d.deviceID).sort()).toEqual([KG, NU, DO].sort());
    for (const d of devices.body) expect(Object.keys(d).sort()).toEqual(d.addresses ? ['addresses', 'deviceID', 'name'] : ['deviceID', 'name']);
    expect(JSON.stringify(w.calls)).not.toMatch(/introducer|autoAccept/i);
    expect(readFileSync(join(secrets, '.stignore'), 'utf8')).toBe(secretsStignore(['kg', 'nu', 'do']));
  });

  it('a node that is not in sync.nodes (om, her, edw...) is neither a device nor on the folder, whatever else knows it', async () => {
    const w = world({ nodes: { kg: null, nu: NU } });
    await createSyncthing({ ...w.opts, secrets: join(w.home, 'secrets') }).start();
    const put = REST_FOLDERS(w).find((c) => c.path.endsWith(SECRETS_FOLDER_ID));
    expect(put.body.devices.map((d) => d.deviceID).sort()).toEqual([KG, NU].sort());
    expect(readFileSync(join(w.home, 'secrets', '.stignore'), 'utf8')).not.toMatch(/\bdo\b|om|her/);
  });

  it('switched off again: a folder an earlier start left in Syncthing\'s config is removed; one never there asks for nothing', async () => {
    const w = world();
    mkdirSync(join(w.home, 'state', 'syncthing'), { recursive: true });
    writeFileSync(join(w.home, 'state', 'syncthing', 'config.xml'), `<configuration version="52"><folder id="${SECRETS_FOLDER_ID}"></folder></configuration>\n`);
    await w.st.start();
    expect(w.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/rest/config/folders/${SECRETS_FOLDER_ID}`]);
  });
});

describe('sync: the .stignore at the conversations root', () => {
  it('content text: every chat\'s media/ stays on its node, ahead of the shared chats; all (the default, or an unknown value) syncs it', () => {
    const shared = stignoreOf(['whatsapp/x'], [], [], 'text').split('\n');
    expect(shared).toContain('/*/*/media');
    expect(shared.indexOf('/*/*/media')).toBeLessThan(shared.indexOf('!/whatsapp/x'));
    expect(stignoreOf('all', [], [], 'text').split('\n')).toContain('/*/*/media');
    for (const c of [undefined, 'all', 'nope']) expect(stignoreOf(['whatsapp/x'], [], [], c)).toBe(stignoreOf(['whatsapp/x']));
    expect(stignoreOf(['whatsapp/x'])).not.toContain('media');
  });

  it('content transcripts: only transcript.*.md of each shared chat (a chat, a surface, or every chat); no beat, outbox or node lines', () => {
    const head = ['// egpt writes this file from sync.chats; edits are overwritten', '#escape=\\'];
    expect(stignoreOf(['whatsapp/Clients'], [], [], 'transcripts')).toBe([...head,
      '!/whatsapp/Clients/transcript.*.md', '/whatsapp/Clients/*', '!/whatsapp/Clients', '*', ''].join('\n'));
    expect(stignoreOf(['telegram', 'whatsapp/a[1]'], ['kg'], ['kg', 'nu'], 'transcripts')).toBe([...head,
      '!/telegram/*/transcript.*.md', '/telegram/*/*', '!/telegram/*',
      '!/whatsapp/a\\[1\\]/transcript.*.md', '/whatsapp/a\\[1\\]/*', '!/whatsapp/a\\[1\\]', '*', ''].join('\n'));
    expect(stignoreOf('all', [], [], 'transcripts')).toBe([...head, '!/*/*/transcript.*.md', '/*/*/*', '!/*/*', '*', ''].join('\n'));
  });

  it('an unknown sync.content is reported once and written as all', async () => {
    const w = world();
    const lines = [];
    await createSyncthing({ ...w.opts, content: 'media', log: (l) => lines.push(l) }).start();
    expect(lines.filter((l) => l.includes('sync.content')).length).toBe(1);
    expect(readFileSync(join(w.root, '.stignore'), 'utf8')).toBe(stignoreOf(['whatsapp/eGPT Admin'], [], ['kg', 'nu', 'do']));
  });

  it('only a node-suffixed beat travels: the node globs come before the plain ones, both before the shared chats', () => {
    const lines = stignoreOf(['whatsapp/x'], [], ['kg', 'nu']).split('\n');
    const at = (l) => lines.indexOf(l);
    expect(lines.slice(at('!/*/*/heartbeats/*.kg.yaml'), at('!/whatsapp/x'))).toEqual([
      '!/*/*/heartbeats/*.kg.yaml', '!/*/*/heartbeats/*.kg.yaml.pausado', '!/*/*/heartbeats/*.nu.yaml', '!/*/*/heartbeats/*.nu.yaml.pausado',
      '/*/*/heartbeats/*.yaml', '/*/*/heartbeats/*.yaml.pausado']);
    expect(at('/*/*/pi-sessions')).toBeLessThan(at('!/*/*/heartbeats/*.kg.yaml'));
    expect(stignoreOf('all', [], ['kg']).split('\n').slice(-4)).toEqual(['!/*/*/heartbeats/*.kg.yaml.pausado', '/*/*/heartbeats/*.yaml', '/*/*/heartbeats/*.yaml.pausado', '']);
    expect(stignoreOf('all')).not.toContain('heartbeats');
  });


  it('a chat list: the per-chat node-only dirs first, then each chat, then everything else', () => {
    expect(stignoreOf(['whatsapp/eGPT Admin'])).toBe([
      '// egpt writes this file from sync.chats; edits are overwritten',
      '#escape=\\',
      '/*/*/local',
      '/*/*/.tools',
      '/*/*/outbox',
      '/*/*/directives',
      '/*/*/.ssh',
      '/*/*/.credentials',
      '/*/*/pi-sessions',
      '!/whatsapp/eGPT Admin',
      '*',
      '',
    ].join('\n'));
  });

  it('`all` (a word or in the list) shares every chat but the node-only dirs; none shares nothing', () => {
    const all = ['// egpt writes this file from sync.chats; edits are overwritten', '#escape=\\', '/*/*/local', '/*/*/.tools', '/*/*/outbox', '/*/*/directives', '/*/*/.ssh', '/*/*/.credentials', '/*/*/pi-sessions', ''].join('\n');
    expect(stignoreOf('all')).toBe(all);
    expect(stignoreOf(['whatsapp/x', 'all'])).toBe(all);
    expect(stignoreOf(undefined).split('\n').slice(-3)).toEqual(['/*/*/pi-sessions', '*', '']);
    expect(stignoreOf([]).split('\n').slice(-3)).toEqual(['/*/*/pi-sessions', '*', '']);
  });

  it('glob characters in a folder name are escaped; what is not <surface> or <surface>/<folder> is left out', () => {
    expect(stignoreOf(['telegram/Fam [2] {x}', ' app/egpt ', 'a/b/c', 'a\\b', 'x/']).split('\n').slice(9, -1))
      .toEqual(['!/telegram/Fam \\[2\\] \\{x\\}', '!/app/egpt', '*']);
  });

  it('a surface shares every chat of it, after the node-only dirs; no surface is left out by name', () => {
    expect(stignoreOf(['whatsapp'])).toBe([
      '// egpt writes this file from sync.chats; edits are overwritten',
      '#escape=\\',
      '/*/*/local',
      '/*/*/.tools',
      '/*/*/outbox',
      '/*/*/directives',
      '/*/*/.ssh',
      '/*/*/.credentials',
      '/*/*/pi-sessions',
      '!/whatsapp',
      '*',
      '',
    ].join('\n'));
    expect(stignoreOf(['whatsapp', 'telegram/Fam', 'matrix']).split('\n').slice(9, -1)).toEqual(['!/whatsapp', '!/telegram/Fam', '!/matrix', '*']);
  });

  it('start writes it, rewrites it when it differs, and says which chats it left out', async () => {
    const w = world({ chats: ['whatsapp/eGPT Admin', 'a/b/c'] });
    mkdirSync(w.root, { recursive: true });
    writeFileSync(join(w.root, '.stignore'), 'hand edit\n');
    await w.st.start();
    expect(readFileSync(join(w.root, '.stignore'), 'utf8')).toBe(stignoreOf(['whatsapp/eGPT Admin'], [], ['kg', 'nu', 'do']));
    expect(w.logs[0]).toBe('sync.chats: "a/b/c" is not <surface>, <surface>/<folder> or all; not shared');
  });
  // Live on kg 2026-12-14: Syncthing hides .stignore on Windows, and writeFileSync's truncating open of a hidden file is EPERM.
  it.runIf(process.platform === 'win32')('rewrites it when Syncthing has hidden it (Windows)', async () => {
    const w = world({ chats: ['test/sync-pilot', 'whatsapp/eGPT sync test'] });
    mkdirSync(w.root, { recursive: true });
    writeFileSync(join(w.root, '.stignore'), stignoreOf(['test/sync-pilot']));
    execFileSync('attrib', ['+h', join(w.root, '.stignore')]);
    await w.st.start();
    expect(readFileSync(join(w.root, '.stignore'), 'utf8')).toBe(stignoreOf(['test/sync-pilot', 'whatsapp/eGPT sync test'], [], ['kg', 'nu', 'do']));
  });
});

describe('sync: the peers', () => {
  it('every node in sync.nodes with a device id but this one; its address from sync.addresses, else dynamic', () => {
    expect(peersOf({ node: 'kg', nodes: { kg: KG, nu: NU.toLowerCase(), do: DO, leo: null }, addresses: { nu: 'tcp://nu.example.org:22000', do: ['tcp://10.0.0.5:22000', 'dynamic'] } })).toEqual([
      { deviceID: NU, name: 'nu', addresses: ['tcp://nu.example.org:22000'] },
      { deviceID: DO, name: 'do', addresses: ['tcp://10.0.0.5:22000', 'dynamic'] },
    ]);
    expect(peersOf({ node: 'kg', nodes: { kg: null } })).toEqual([]);
  });
});

describe('sync: the pinned Syncthing', () => {
  it('pins 2.2.0, one SHA-256 per platform from the release\'s sha256sum.txt.asc', () => {
    expect(SYNCTHING_VERSION).toBe('2.2.0');
    expect(SYNCTHING_ASSETS).toEqual({
      'linux-x64': { file: 'syncthing-linux-amd64-v2.2.0.tar.gz', exe: 'syncthing', sha256: '7482a95771c7ac7adf1b59dd1c471ca11ab54387c35557a209d09a7b363dcda4' },
      'linux-arm64': { file: 'syncthing-linux-arm64-v2.2.0.tar.gz', exe: 'syncthing', sha256: 'b318c3e4952685cc339587a5039a704e5f6c74fe39dd734b5623306f83ae4a36' },
      'darwin-x64': { file: 'syncthing-macos-amd64-v2.2.0.zip', exe: 'syncthing', sha256: 'dbeed9ad6030fa4c1fbc8dd4871dd212711846346193e3ba8ff639575f60962f' },
      'darwin-arm64': { file: 'syncthing-macos-arm64-v2.2.0.zip', exe: 'syncthing', sha256: '03b1a6e64ee32d953d3f4739e6e5134eb8ad6595045a55c1961427e47f3b73c4' },
      'win32-x64': { file: 'syncthing-windows-amd64-v2.2.0.zip', exe: 'syncthing.exe', sha256: 'b1d231de3656f3f0160f0cac88c6652da8e568827971a7b418b2c07de3184315' },
    });
  });

  for (const [platform, arch, archive] of [
    ['linux', 'x64', tarGz({ 'syncthing-linux-amd64-v2.2.0/README.txt': Buffer.from('r'), 'syncthing-linux-amd64-v2.2.0/syncthing': SYNCTHING })],
    ['darwin', 'arm64', zip({ 'syncthing-macos-arm64-v2.2.0/syncthing': SYNCTHING })],
    ['win32', 'x64', zip({ 'syncthing-windows-amd64-v2.2.0/README.txt': Buffer.from('r'), 'syncthing-windows-amd64-v2.2.0/syncthing.exe': SYNCTHING })],
  ]) {
    const key = `${platform}-${arch}`;
    it(`${key}: fetches the pinned asset, installs its ${SYNCTHING_ASSETS[key].exe} only when the hash matches, serves its home hidden`, async () => {
      const saved = SYNCTHING_ASSETS[key].sha256;
      SYNCTHING_ASSETS[key].sha256 = sha256(archive);
      try {
        const w = world({ platform, arch, archive, installed: false });
        await w.st.start();
        expect(w.urls).toEqual([`https://github.com/syncthing/syncthing/releases/download/v2.2.0/${SYNCTHING_ASSETS[key].file}`]);
        expect(w.st.bin).toBe(join(w.home, 'bin', platform === 'win32' ? 'syncthing-2.2.0.exe' : 'syncthing-2.2.0'));
        expect(readFileSync(w.st.bin)).toEqual(SYNCTHING);
        expect(w.spawns.map((s) => [s.bin, s.args])).toEqual([[w.st.bin, ['serve', '--no-browser', '--home', join(w.home, 'state', 'syncthing')]]]);
        expect(w.spawns[0].opts).toMatchObject({ windowsHide: true, env: { STGUIADDRESS: '127.0.0.1:8384', STGUIAPIKEY: w.key(), STNOUPGRADE: '1', STMONITORED: 'yes' } });
        expect(readFileSync(join(w.home, 'state', 'syncthing', 'syncthing.pid'), 'utf8')).toBe(String(w.spawns[0].c.pid));
        expect(w.st.isRunning()).toBe(true);
      } finally { SYNCTHING_ASSETS[key].sha256 = saved; }
    });
  }

  it('a download that is not the pinned hash installs nothing, runs nothing, and is tried again with backoff', async () => {
    const w = world({ archive: tarGz({ syncthing: SYNCTHING }), installed: false });
    await w.st.start();
    expect(existsSync(w.st.bin)).toBe(false);
    expect(w.spawns).toEqual([]);
    expect(w.logs.at(-1)).toMatch(/^not installed: syncthing-linux-amd64-v2\.2\.0\.tar\.gz: SHA-256 [0-9a-f]+ is not the pinned 7482a9[0-9a-f]+; not installed; again in 1s$/);
    expect(w.timers.map((t) => t.ms)).toEqual([1000]);
  });

  it('a platform with no release is said, not guessed', async () => {
    const w = world({ platform: 'freebsd', installed: false });
    await w.st.start();
    expect(w.urls).toEqual([]);
    expect(w.logs.at(-1)).toMatch(/^not installed: no Syncthing release for freebsd-x64 \(linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64\): put one at .*syncthing-2\.2\.0; again in 1s$/);
  });
});

describe('sync: the config, set over REST on every start', () => {
  it('discovery and relays off but the LAN, tcp 22000, no reporting, the peers, ONE send-receive folder at the root with a watcher; a GUI login', async () => {
    const w = world({ addresses: { nu: 'tcp://nu.example.org:22000' } });
    await w.st.start();
    const key = w.key();
    expect(key).toMatch(/^[\w-]{32}$/);
    expect(w.calls.every((c) => c.key === key)).toBe(true);
    expect(w.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /rest/system/status', 'PATCH /rest/config/options', 'PUT /rest/config/devices', `PUT /rest/config/folders/${FOLDER_ID}`,
      'GET /rest/config/restart-required', 'GET /rest/config/gui', 'PATCH /rest/config/gui',
    ]);
    expect(w.calls[1].body).toEqual({ listenAddresses: ['tcp://0.0.0.0:22000'], globalAnnounceEnabled: false, localAnnounceEnabled: true, relaysEnabled: false, natEnabled: false, urAccepted: -1, crashReportingEnabled: false });
    expect(w.calls[1].body).toEqual(OPTIONS);
    expect(w.calls[2].body).toEqual([
      { deviceID: KG, name: 'kg' },
      { deviceID: NU, name: 'nu', addresses: ['tcp://nu.example.org:22000'] },
      { deviceID: DO, name: 'do', addresses: ['dynamic'] },
    ]);
    expect(w.calls[3].body).toEqual({
      id: 'egpt-conversations', label: 'eGPT conversations', path: w.root, type: 'sendreceive',
      devices: [{ deviceID: KG }, { deviceID: NU }, { deviceID: DO }], fsWatcherEnabled: true, versioning: { type: '' }, minDiskFree: { value: 5, unit: 'GB' },
    });
    expect(w.calls[6].body).toEqual({ user: 'egpt', password: key });
    expect(w.logs).toContain(`this node's Syncthing id: ${KG}`);
    expect(w.logs.join('\n')).not.toContain(key);
    expect(w.spawns[0].args.join(' ')).not.toContain(key);
  });

  it('a restart sets it all again but the GUI login already there, and says the id only once', async () => {
    const w = world({ rest: { 'GET /rest/config/gui': { body: { user: 'egpt', password: '$2a$10$hash' } } } });
    await w.st.start();
    const key = w.key();
    w.spawns[0].c.emit('exit', 1, null);
    await w.fire(1000);
    expect(w.key()).toBe(key);
    expect(w.spawns[1].opts.env.STGUIAPIKEY).toBe(key);
    expect(w.calls.filter((c) => c.path === '/rest/config/options')).toHaveLength(2);
    expect(w.calls.filter((c) => c.method === 'PATCH' && c.path === '/rest/config/gui')).toEqual([]);
    expect(w.logs.filter((l) => l.startsWith("this node's Syncthing id"))).toHaveLength(1);
  });

  it('a device id in sync.nodes for this node that is not its own is said beside it', async () => {
    const w = world({ nodes: { kg: NU, do: DO } });
    await w.st.start();
    expect(w.logs).toContain(`this node's Syncthing id: ${KG} (sync.nodes.kg says ${NU})`);
  });

  it('waits a second at a time for the REST API to answer', async () => {
    const w = world({ down: 2 });
    const started = w.st.start();
    await new Promise((r) => setImmediate(r));
    expect(w.timers.map((t) => t.ms).filter((ms) => ms === 1000)).toHaveLength(1);
    w.fire(1000);
    await new Promise((r) => setImmediate(r));
    w.fire(1000);
    await started;
    expect(w.calls[0].path).toBe('/rest/system/status');
    expect(w.calls).toHaveLength(7);
  });

  it('a change Syncthing applies only on restart restarts it (its exit restarts it here); a refused call is said', async () => {
    const w = world({ rest: { 'GET /rest/config/restart-required': { body: { requiresRestart: true } } } });
    await w.st.start();
    expect(w.calls.map((c) => `${c.method} ${c.path}`).slice(-2)).toEqual(['GET /rest/config/restart-required', 'POST /rest/system/restart']);
    expect(w.logs).toContain('restarting it for its new config');
    const v = world({ rest: { 'PUT /rest/config/devices': { status: 500, body: 'bad device' } } });
    await v.st.start();
    expect(v.logs.at(-1)).toBe('not configured: PUT /rest/config/devices: 500 "bad device"');
  });
});

describe('sync: the first config, before the first serve', () => {
  it('firstConfigOf: the GUI on its address with the key and the egpt login, and OPTIONS, in Syncthing 2.2.0\'s config.xml', () => {
    expect(firstConfigOf({ key: 'K' })).toBe([
      '<configuration version="52">',
      '    <gui enabled="true" tls="false">',
      '        <address>127.0.0.1:8384</address>',
      '        <user>egpt</user>',
      '        <apikey>K</apikey>',
      '    </gui>',
      '    <options>',
      '        <listenAddress>tcp://0.0.0.0:22000</listenAddress>',
      '        <globalAnnounceEnabled>false</globalAnnounceEnabled>',
      '        <localAnnounceEnabled>true</localAnnounceEnabled>',
      '        <relaysEnabled>false</relaysEnabled>',
      '        <natEnabled>false</natEnabled>',
      '        <urAccepted>-1</urAccepted>',
      '        <crashReportingEnabled>false</crashReportingEnabled>',
      '    </options>',
      '</configuration>',
      '',
    ].join('\n'));
  });

  it('no config.xml: it is written, then `generate` (hidden, the key on stdin) hashes the login in, then serve; never again after', async () => {
    const w = world();
    await w.st.start();
    const home = join(w.home, 'state', 'syncthing');
    expect(w.generates).toHaveLength(1);
    const [g] = w.generates;
    expect([g.bin, g.args]).toEqual([w.st.bin, ['generate', '--home', home, '--gui-password', '-']]);
    expect(g.opts).toMatchObject({ windowsHide: true });
    expect(g.c.input).toBe(`${w.key()}\n`);
    expect(g.written).toBe(firstConfigOf({ key: w.key() }));
    expect(readFileSync(join(home, 'config.xml'), 'utf8')).toContain(`<password>${HASH}</password>`);
    expect(w.spawns.map((s) => s.args[0])).toEqual(['serve']);
    w.spawns[0].c.emit('exit', 1, null);
    await w.fire(1000);
    expect(w.generates).toHaveLength(1);
    expect(w.spawns).toHaveLength(2);
  });

  it('a config.xml already there is not touched', async () => {
    const w = world();
    mkdirSync(join(w.home, 'state', 'syncthing'), { recursive: true });
    writeFileSync(join(w.home, 'state', 'syncthing', 'config.xml'), '<configuration version="52"></configuration>\n');
    await w.st.start();
    expect(w.generates).toEqual([]);
    expect(readFileSync(join(w.home, 'state', 'syncthing', 'config.xml'), 'utf8')).toBe('<configuration version="52"></configuration>\n');
    expect(w.spawns).toHaveLength(1);
  });

  for (const [generate, why] of [['fail', 'syncthing generate exited 1'], ['nopassword', 'syncthing generate set no GUI password']]) {
    it(`a generate that ${generate === 'fail' ? 'fails' : 'sets no password'}: no serve, no config.xml left, tried again with backoff`, async () => {
      const w = world({ generate });
      await w.st.start();
      expect(w.spawns).toEqual([]);
      expect(existsSync(join(w.home, 'state', 'syncthing', 'config.xml'))).toBe(false);
      expect(w.logs.at(-1)).toBe(`no first config: ${why}; again in 1s`);
      expect(w.timers.map((t) => t.ms)).toEqual([1000]);
    });
  }
});

describe('sync: the process', () => {
  it('an exit restarts it after 1s, 2s, 4s … capped at 5 min; a minute up resets the backoff', async () => {
    const w = world();
    await w.st.start();
    const delays = [];
    for (let i = 0; i < 12; i++) {
      w.spawns.at(-1).c.emit('exit', 1, null);
      expect(w.st.isRunning()).toBe(false);
      delays.push(w.timers.find((t) => t.ms !== 60_000).ms);
      await w.fire(delays.at(-1));
    }
    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300].map((s) => s * 1000));
    expect(RESTART_MAX_MS).toBe(300_000);
    expect(w.spawns).toHaveLength(13);
    w.fire(60_000);
    w.spawns.at(-1).c.emit('exit', 3, null);
    expect(w.logs.at(-1)).toBe('exited (3); again in 1s');
  });

  it('a spawn error is retried like an exit, once even when both arrive', async () => {
    const w = world();
    await w.st.start();
    w.spawns[0].c.emit('error', new Error('spawn EACCES'));
    w.spawns[0].c.emit('exit', -2, null);
    expect(w.timers.map((t) => t.ms)).toEqual([1000]);
    expect(w.logs.at(-1)).toMatch(/^could not run .*syncthing-2\.2\.0: spawn EACCES; again in 1s$/);
  });

  it('stop: kills it, its exit then restarts nothing, the pid file goes; the process exit is hooked to it', async () => {
    const w = world();
    await w.st.start();
    expect(w.exits).toEqual([w.st.stop]);
    const { c } = w.spawns[0];
    w.st.stop();
    expect(w.kills).toEqual([c.pid]);
    c.emit('exit', null, 'SIGTERM');
    expect(w.timers).toEqual([]);
    expect(existsSync(join(w.home, 'state', 'syncthing', 'syncthing.pid'))).toBe(false);
  });

  it('a syncthing a previous spine left running (its pid file) is stopped before the new one starts; another process on that pid is not', async () => {
    const a = world();
    mkdirSync(join(a.home, 'state', 'syncthing'), { recursive: true });
    writeFileSync(join(a.home, 'state', 'syncthing', 'syncthing.pid'), '4242');
    a.procs.set(4242, ['/home/egpt/.egpt/bin/syncthing-2.2.0', 'serve']);
    await a.st.start();
    expect(a.kills).toEqual([4242]);
    expect(a.logs[0]).toBe('stopped the syncthing (pid 4242) a previous spine left running');
    expect(a.spawns).toHaveLength(1);

    const b = world();
    mkdirSync(join(b.home, 'state', 'syncthing'), { recursive: true });
    writeFileSync(join(b.home, 'state', 'syncthing', 'syncthing.pid'), '4242');
    b.procs.set(4242, ['/usr/bin/node', 'egpt-spine.mjs']);
    await b.st.start();
    expect(b.kills).toEqual([]);
  });

  it('its lines reach the log without its timestamp', async () => {
    const w = world();
    await w.st.start();
    const n = w.logs.length;
    w.spawns[0].c.stdout.emit('data', Buffer.from('2026-12-13 19:00:00 INF Ready to synchronize (folder="eGPT conversations")\n\n'));
    expect(w.logs.slice(n)).toEqual(['INF Ready to synchronize (folder="eGPT conversations")']);
  });
});
