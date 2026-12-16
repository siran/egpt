// 0059 — near-empty conversation folders are archived and pruned. A fake EGPT_HOME, every criterion
// once on each side, the archive read back, the conversations.yaml cut, idempotency, the ask.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as YAML from 'yaml';
import * as mig from '../migrations/0059-near-empty-conversation-folders-are-pruned.mjs';
import { runMigrations, listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

const plan = mig.plan;
const FILE = '0059-near-empty-conversation-folders-are-pruned';

let root, egptHome, repo;
const conv = (...p) => join(egptHome, 'conversations', ...p);
const cfg = (...p) => join(egptHome, 'config', ...p);
const put = (path, text = '') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

const CARD = { '10-actions.md': 'ACTIONS CARD\n', '30-pointers.md': 'POINTERS CARD\n', '40-rules.md': 'RULES CARD\n' };
const ctx = (over = {}) => ({
  id: '0059', egptHome, repo, platform: 'win32', dryRun: false, log: () => {},
  backup: (p) => { const b = `${p}.bak-0059-test`; writeFileSync(b, readFileSync(p)); return b; },
  now: () => new Date('2026-12-16T10:00:00Z'),
  ...over,
});

const msg = (chat, n, who = 'Some One') => `${who}@[${chat}].wa (10:0${n}) #${100 + n}: hello ${n}\n\n`;
const transcript = (chat, n, who) => `---\nname: ${chat}\nsurface: whatsapp\nslug: ${chat}\n---\n\n${Array.from({ length: n }, (_, i) => msg(chat, i, who)).join('')}`;

// a seeded, untouched conversation folder with `n` message lines
function folder(surface, name, { n = 2, who, seeded = true } = {}) {
  const base = conv(surface, name);
  put(join(base, 'transcript.kg.md'), transcript(name, n, who));
  for (const d of ['media', 'files', 'scripts', 'transcripts', 'desktop', 'outbox', 'heartbeats', '.ssh']) mkdirSync(join(base, d), { recursive: true });
  if (seeded) { for (const [f, t] of Object.entries(CARD)) put(join(base, 'directives', f), t); put(join(base, 'directives', 'config.readonly.kg.yaml'), 'a: 1\n'); }
  return base;
}

const entry = (name, extra = '') => `      conversation_path: .egpt/conversations/whatsapp/${name}\n      home_dir: /c/Users/an\n${extra}`;
const AGENTS = '      agents:\n        egpt:\n          threadId: abc\n          threadCreatedAt: 2026-09-01T00:00:00Z\n          identityInjectedAt: 2026-09-01T00:00:00Z\n';

function setup({ conversations, config = 'node_name: kg\n', rooms = 'rooms: {}\n' } = {}) {
  put(cfg('config.yaml'), config);
  put(cfg('rooms.yaml'), rooms);
  put(cfg('conversations.yaml'), conversations);
  for (const [f, t] of Object.entries(CARD)) put(join(repo, 'config', 'skeletons', 'room', f), t);
}
const yaml = () => YAML.parse(readFileSync(cfg('conversations.yaml'), 'utf8'));
const planned = async () => {
  const p = await plan(ctx());
  return p;
};
const names = (p) => p.changes.map((l) => /^ {2}- (.*) {2}\(\d+ lines?\)$/.exec(l)?.[1]).filter(Boolean);

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'egpt-0059-')); egptHome = join(root, '.egpt'); repo = join(root, 'repo'); mkdirSync(egptHome, { recursive: true }); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const BASE_YAML = `contacts:
  whatsapp:
    idEmpty: # Empty One
${entry('Empty One-2611050436')}    idTalk:
${entry('Talker')}${AGENTS}
`;

describe('0059 — which folders qualify', () => {
  it('REPRODUCE: a contact that only ever delivered a line or two is a candidate; a real conversation is not', async () => {
    folder('whatsapp', 'Empty One-2611050436', { n: 1 });
    folder('whatsapp', 'Talker', { n: 40 });
    setup({ conversations: BASE_YAML });
    const p = await planned();
    expect(p.satisfied).toBe(false);
    expect(names(p)).toEqual(['whatsapp/Empty One-2611050436']);
    expect(p.changes[0]).toMatch(/^1 conversation folders to prune/);
  });

  it('counts lines whose sender has a space in the name (Beeper User@[x].matrix) and a being\'s [@name (HH:MM)] lines', async () => {
    const base = folder('whatsapp', 'Beeper Chat-2611050437', { n: 0 });
    put(join(base, 'transcript.kg.md'), `---\nname: x\n---\n\n${Array.from({ length: 6 }, (_, i) => `Beeper User@[Beeper Chat].matrix (23:3${i}) #${i}: hi\n\n`).join('')}`);
    const b2 = folder('whatsapp', 'Being Chat-2611050437', { n: 0 });
    put(join(b2, 'transcript.kg.md'), `---\nname: x\n---\n\n${Array.from({ length: 6 }, (_, i) => `[@egpt.kg (03:0${i})]: yes\n\n`).join('')}`);
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect((await plan(ctx())).satisfied).toBe(true);
  });

  it('five lines qualify, six do not; older threads under transcripts/ count', async () => {
    folder('whatsapp', 'Five-2611050436', { n: 5 });
    folder('whatsapp', 'Six-2611050436', { n: 6 });
    const split = folder('whatsapp', 'Split-2611050436', { n: 3 });
    put(join(split, 'transcripts', 'transcript.kg.2607300309.md'), transcript('Split', 3));
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect(names(await planned())).toEqual(['whatsapp/Five-2611050436']);
  });

  it.each([
    ['media/', (b) => put(join(b, 'media', 'photo.jpg'), 'x')],
    ['files/', (b) => put(join(b, 'files', 'notes.md'), 'x')],
    ['desktop/', (b) => put(join(b, 'desktop', 'todo.md'), 'x')],
    ['scripts/', (b) => put(join(b, 'scripts', 'job.sh'), 'x')],
    ['outbox/', (b) => put(join(b, 'outbox', 'draft.md'), 'x')],
    ['heartbeats/', (b) => put(join(b, 'heartbeats', 'beat.yaml'), 'a: 1\n')],
    ['.ssh/', (b) => put(join(b, '.ssh', 'id_ed25519'), 'KEY')],
    ['secrets/', (b) => put(join(b, 'secrets', 'token'), 'S')],
    ['handoffs/', (b) => put(join(b, 'handoffs', 'h.md'), 'x')],
  ])('user content in %s keeps the folder', async (dir, add) => {
    const b = folder('whatsapp', 'Keeper-2611050436', { n: 1 });
    add(b);
    folder('whatsapp', 'Plain-2611050436', { n: 1 });
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    const p = await planned();
    expect(names(p)).toEqual(['whatsapp/Plain-2611050436']);
    expect(p.changes.join('\n')).toContain(dir);
  });

  it('the seeded tree alone is not content: empty dirs, seeded cards, the spine\'s config card, an OS junk file', async () => {
    const b = folder('whatsapp', 'Seeded-2611050436', { n: 0 });
    put(join(b, 'media', 'desktop.ini'), '[.ShellClassInfo]');
    put(join(b, 'directives', '00-identity.md'), 'old persona text');
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect(names(await planned())).toEqual(['whatsapp/Seeded-2611050436']);
  });

  it('a profile template card counts as the seed too, and the legacy identity.d/ is read the same way', async () => {
    const a = folder('whatsapp', 'Legacy-2611050436', { n: 0, seeded: false });
    for (const [f, t] of Object.entries(CARD)) put(join(a, 'identity.d', f), t);
    const bb = folder('whatsapp', 'Profile-2611050436', { n: 0, seeded: false });
    put(join(bb, 'directives', '40-rules.md'), 'PROFILE RULES\n');
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    put(cfg('skeletons', 'room', '40-rules.md'), 'PROFILE RULES\n');
    expect(names(await planned()).sort()).toEqual(['whatsapp/Legacy-2611050436', 'whatsapp/Profile-2611050436']);
  });

  it.each([
    ['a custom 40-rules.md', (b) => put(join(b, 'directives', '40-rules.md'), 'my rules')],
    ['an edited card', (b) => put(join(b, 'directives', '10-actions.md'), `${CARD['10-actions.md']}+ my line`)],
    ['an added card', (b) => put(join(b, 'directives', '50-mine.md'), 'x')],
    ['a .local opt-out', (b) => put(join(b, 'directives', '40-rules.md.local'), '')],
    ['a card backup', (b) => put(join(b, 'directives', '.bak', '40-rules.md.2026'), 'old')],
    ['a stray file', (b) => put(join(b, 'notes.txt'), 'x')],
    ['a renames log', (b) => put(join(b, 'renames.kg.log'), 'x')],
    ['a local/ dir', (b) => mkdirSync(join(b, 'local'), { recursive: true })],
    ['a huge message', (b) => put(join(b, 'transcript.kg.md'), `---\nname: x\n---\n\n${msg('x', 1)}${'long body '.repeat(3000)}\n`)],
  ])('%s keeps the folder', async (_label, add) => {
    const b = folder('whatsapp', 'Keeper-2611050436', { n: 1 });
    add(b);
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect((await plan(ctx())).satisfied).toBe(true);
  });

  it('a link inside the folder keeps it (a delete must never follow one)', async () => {
    const b = folder('whatsapp', 'Linked-2611050436', { n: 1 });
    mkdirSync(join(root, 'elsewhere'), { recursive: true });
    try { symlinkSync(join(root, 'elsewhere'), join(b, 'files', 'link'), 'junction'); } catch { return; }   // no right to link here: nothing to prove
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect((await plan(ctx())).satisfied).toBe(true);
  });

  it('eGPT Admin, eGPT Logs and SI Logs* are never pruned, with or without a stamp', async () => {
    for (const n of ['eGPT Admin', 'eGPT Logs-2611050436', 'SI Logs - Family']) folder('whatsapp', n, { n: 0 });
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect((await plan(ctx())).satisfied).toBe(true);
  });

  it('a folder config.yaml / rooms.yaml names - log_to_group, admin_channel, sync.chats, a room, a mouth - stays, by name, by stamp-less name, by title and by chat id', async () => {
    folder('whatsapp', 'Logs Group-2611050436', { n: 0 });
    folder('whatsapp', 'Synced Chat', { n: 0 });
    folder('whatsapp', 'Radio Room-2611050436', { n: 0 });
    folder('whatsapp', 'By Id-2611050436', { n: 0 });
    const titled = folder('whatsapp', 'slugged-2611050436', { n: 0 });
    put(join(titled, 'transcript.kg.md'), `---\nname: The Real Title\nchat_id: zzz\n---\n\n`);
    folder('whatsapp', 'Free-2611050436', { n: 0 });
    setup({
      config: 'node_name: kg\nlog_to_group: Logs Group\nsync:\n  chats: [whatsapp/Synced Chat]\nmouth:\n  chat: IdOfTheMouthChat\nadvice_channel: The Real Title\n',
      rooms: 'rooms:\n  whatsapp/Radio Room-2611050436:\n    radio: {}\n',
      conversations: `contacts:\n  whatsapp:\n    IdOfTheMouthChat:\n${entry('By Id-2611050436')}`,
    });
    expect(names(await planned())).toEqual(['whatsapp/Free-2611050436']);
  });

  it('what another entry that stays refers to is kept: an alias and a mouth chat', async () => {
    folder('whatsapp', 'Target-2611050436', { n: 0 });
    folder('whatsapp', 'Mouthed-2611050436', { n: 0 });
    folder('whatsapp', 'Free-2611050436', { n: 0 });
    setup({
      conversations: `contacts:
  whatsapp:
    idTarget:
${entry('Target-2611050436')}    idAlias:
      conversation_path: .egpt/conversations/whatsapp/Long-Lived
      aliasOf: idTarget
    idMouthed:
${entry('Mouthed-2611050436')}    idLive:
      conversation_path: .egpt/conversations/whatsapp/Long-Lived
      mouth_chat: idMouthed
    idFree:
${entry('Free-2611050436')}`,
    });
    folder('whatsapp', 'Long-Lived', { n: 30 });
    expect(names(await planned())).toEqual(['whatsapp/Free-2611050436']);
  });

  it('only chat surfaces are looked at: rooms, agents, the shell and test folders are left alone', async () => {
    for (const s of ['room', 'agent', 'shell', 'app', 'test', '_archive', 'archive']) folder(s, 'x', { n: 0 });
    folder('local-gvoice_abc', '+1555-2608011524', { n: 0 });
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    expect(names(await planned())).toEqual(['local-gvoice_abc/+1555-2608011524']);
  });

  it('plan() reads nothing it could change: no file is created or altered', async () => {
    folder('whatsapp', 'Empty One-2611050436', { n: 0 });
    setup({ conversations: BASE_YAML });
    const before = readFileSync(cfg('conversations.yaml'), 'utf8');
    await plan(ctx());
    expect(readFileSync(cfg('conversations.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(egptHome, '_archive'))).toBe(false);
    expect(existsSync(conv('whatsapp', 'Empty One-2611050436'))).toBe(true);
  });

  it('says what it would do in words: counts, first names, kept and why', async () => {
    for (let i = 0; i < 30; i++) folder('whatsapp', `Gone ${i}-2611050436`, { n: 0 });
    put(join(folder('whatsapp', 'Has Photo-2611050436', { n: 1 }), 'media', 'p.jpg'), 'x');
    setup({ conversations: 'contacts:\n  whatsapp: {}\n' });
    const text = (await planned()).changes.join('\n');
    expect(text).toMatch(/^30 conversation folders to prune/);
    expect(text).toMatch(/\.\.\. and 5 more/);
    expect(text).toMatch(/kept although near-empty: 1 folders \(by reason: media\/ holds files x1\)/);
    expect(text).toMatch(/_archive\/deleted-conversations-<node>-<stamp>\.tar\.gz/);
  });
});

describe('0059 — apply', () => {
  const YAML_FULL = `# the registry, a comment to keep
contacts:
  whatsapp:
    idKeep: # a live one
${entry('Talker')}${AGENTS}
    idBare: # Empty One
${entry('Empty One-2611050436')}    idAgents:
${entry('Agents Only-2611050436')}${AGENTS}          compactionWelcome: true
    idAlias:
      conversation_path: .egpt/conversations/whatsapp/Alias Folder-2611050436
      aliasOf: idKeep
      automatic: true
    idConfigured:
${entry('Configured-2611050436', '      mode: on\n      public_commands: [ help ]\n')}    # about the next one
    idCommented:
${entry('Commented-2611050436')}    idInline:
${entry('Inline-2611050436', '      # keep this\n')}    idNoFolder:
${entry('Never Made-2611050436')}  telegram:
    tg1:
      conversation_path: .egpt/conversations/telegram/Tg One
      home_dir: /c/Users/an
`;
  const build = () => {
    folder('whatsapp', 'Talker', { n: 50 });
    for (const n of ['Empty One-2611050436', 'Agents Only-2611050436', 'Alias Folder-2611050436', 'Configured-2611050436', 'Commented-2611050436', 'Inline-2611050436', 'No Entry-2611050436']) folder('whatsapp', n, { n: 1 });
    folder('whatsapp', 'Café Ünï💤-2611050436', { n: 0 });
    folder('telegram', 'Tg One', { n: 2 });
    put(join(conv('whatsapp', 'Empty One-2611050436'), 'transcripts', 'transcript.kg.old.md'), transcript('Empty One', 1));
    setup({ conversations: YAML_FULL });
  };
  const GONE = ['Empty One-2611050436', 'Agents Only-2611050436', 'Alias Folder-2611050436', 'Configured-2611050436', 'Commented-2611050436', 'Inline-2611050436', 'No Entry-2611050436', 'Café Ünï💤-2611050436'];

  it('archives, deletes the folders, and cuts only the bare entries', async () => {
    build();
    const logs = [];
    const p = await plan(ctx({ log: (l) => logs.push(l) }));
    expect(names(p).length).toBe(9);
    await p.apply();
    for (const n of GONE) expect(existsSync(conv('whatsapp', n))).toBe(false);
    expect(existsSync(conv('telegram', 'Tg One'))).toBe(false);
    expect(existsSync(conv('whatsapp', 'Talker', 'transcript.kg.md'))).toBe(true);

    const y = yaml();
    expect(Object.keys(y.contacts.whatsapp).sort()).toEqual(['idCommented', 'idConfigured', 'idInline', 'idKeep', 'idNoFolder']);
    expect(y.contacts.telegram).toBeNull();
    expect(y.contacts.whatsapp.idConfigured.mode).toBe('on');
    const text = readFileSync(cfg('conversations.yaml'), 'utf8');
    expect(text).toMatch(/^# the registry, a comment to keep\n/);
    expect(text).toContain('    idKeep: # a live one\n');
    expect(text).toContain('    # about the next one\n');
    expect(text).toContain('      # keep this\n');
    expect(text).not.toContain('idBare');
    expect(logs.join('\n')).toMatch(/entry kept: whatsapp\/idConfigured .*keys: mode, public_commands/);
    expect(logs.join('\n')).toMatch(/entry kept: whatsapp\/idCommented .*comment above/);
    expect(logs.join('\n')).toMatch(/entry kept: whatsapp\/idInline .*comment inside/);
    expect(readdirSync(cfg()).filter((n) => n.startsWith('conversations.yaml.bak-0059'))).toHaveLength(1);
    expect(YAML.parse(readFileSync(cfg('conversations.yaml.bak-0059-test'), 'utf8')).contacts.whatsapp.idBare).toBeDefined();
  });

  it('the archive lists every folder and every file in it, byte for byte, names with accents and emoji included', async () => {
    build();
    await (await plan(ctx())).apply();
    const dir = join(egptHome, '_archive');
    const [file] = readdirSync(dir);
    expect(file).toBe('deleted-conversations-kg-20261216T100000.tar.gz');
    const tar = gunzipSync(readFileSync(join(dir, file)));
    const text = tar.toString('utf8');
    for (const n of GONE) expect(text).toContain(`whatsapp/${n}/transcript.kg.md`);
    expect(text).toContain('whatsapp/Café Ünï💤-2611050436/');
    expect(text).toContain('telegram/Tg One/directives/40-rules.md');
    expect(text).toContain('transcripts/transcript.kg.old.md');
    expect(text).toContain('hello 0');                                  // contents are in it
    expect(text).not.toContain('Talker');                               // and nothing of the kept ones
  });

  it('nothing is deleted when the archive cannot be written', async () => {
    build();
    put(join(egptHome, '_archive'), 'a file where the directory should be');
    await expect((await plan(ctx())).apply()).rejects.toThrow();
    expect(existsSync(conv('whatsapp', 'Empty One-2611050436'))).toBe(true);
    expect(yaml().contacts.whatsapp.idBare).toBeDefined();
  });

  it('is idempotent: satisfied once applied, and apply twice does nothing more', async () => {
    build();
    const p = await plan(ctx());
    await p.apply();
    expect((await plan(ctx())).satisfied).toBe(true);
    const before = readFileSync(cfg('conversations.yaml'), 'utf8');
    await p.apply();   // a stale plan run again: nothing qualifies any more
    expect(readFileSync(cfg('conversations.yaml'), 'utf8')).toBe(before);
    expect(readdirSync(join(egptHome, '_archive'))).toHaveLength(1);
  });

  it('looks again right before acting: a chat that got a message since the plan keeps its folder and its entry', async () => {
    build();
    const p = await plan(ctx());
    for (let i = 0; i < 8; i++) writeFileSync(join(conv('whatsapp', 'Empty One-2611050436'), 'transcript.kg.md'), transcript('Empty One', 10));
    await p.apply();
    expect(existsSync(conv('whatsapp', 'Empty One-2611050436', 'transcript.kg.md'))).toBe(true);
    expect(yaml().contacts.whatsapp.idBare).toBeDefined();
    expect(existsSync(conv('whatsapp', 'Agents Only-2611050436'))).toBe(false);
  });

  it('keeps the file\'s line endings (CRLF) and everything it does not cut', async () => {
    build();
    const crlf = YAML_FULL.replace(/\n/g, '\r\n');
    put(cfg('conversations.yaml'), crlf);
    await (await plan(ctx())).apply();
    const text = readFileSync(cfg('conversations.yaml'), 'utf8');
    expect(text.split('\n').slice(0, -1).every((l) => l.endsWith('\r'))).toBe(true);
    expect(text).toContain('# the registry, a comment to keep');
  });

  it('refuses, naming the file, on a conversations.yaml that does not parse', async () => {
    build();
    put(cfg('conversations.yaml'), 'contacts: [unclosed\n');
    await expect(plan(ctx())).rejects.toThrow(/0059 refuses: .*conversations\.yaml does not parse/);
  });

  it('puts the file back and stops when the cut would not re-parse (an anchor defined in a cut entry and used by one that stays)', async () => {
    build();
    const text = YAML_FULL
      .replace('Empty One-2611050436\n      home_dir: /c/Users/an\n', 'Empty One-2611050436\n      home_dir: &h /c/Users/an\n')
      .replace('Never Made-2611050436\n      home_dir: /c/Users/an\n', 'Never Made-2611050436\n      home_dir: *h\n');
    expect(text).toContain('*h');
    put(cfg('conversations.yaml'), text);
    const bytes = readFileSync(cfg('conversations.yaml'));
    const p = await plan(ctx());
    await expect(p.apply()).rejects.toThrow(/restored from .*conversations\.yaml\.bak-0059-test/);
    expect(readFileSync(cfg('conversations.yaml')).equals(bytes)).toBe(true);
  });

  it('survives the spine writing conversations.yaml between the read and the rename: the cut is redone on the fresh text and the spine\'s entry is kept', async () => {
    build();
    let writes = 0;
    const beforeYamlSwap = () => {
      if (writes++) return;
      writeFileSync(cfg('conversations.yaml'), `${readFileSync(cfg('conversations.yaml'), 'utf8')}    idNew:\n      conversation_path: .egpt/conversations/whatsapp/Brand New\n      home_dir: /c/Users/an\n`);
    };
    await (await plan(ctx({ beforeYamlSwap }))).apply();
    expect(writes).toBe(2);   // once raced, once clean
    expect(Object.keys(yaml().contacts.telegram)).toEqual(['idNew']);   // appended last: under telegram, after tg1 which was cut
    expect(Object.keys(yaml().contacts.whatsapp)).not.toContain('idBare');
    expect(readdirSync(cfg()).filter((n) => n.includes('.tmp-0059'))).toEqual([]);
  });
});

describe('0059 — through the runner: it asks', () => {
  const seed = () => {
    folder('whatsapp', 'Empty One-2611050436', { n: 0 });
    setup({ conversations: BASE_YAML });
    mkdirSync(join(egptHome, 'state'), { recursive: true });
    const earlier = listMigrations(MIGRATIONS_DIR).filter(({ id }) => id < '0059');
    writeFileSync(join(egptHome, 'state', 'migrations-applied.json'),
      JSON.stringify(Object.fromEntries(earlier.map(({ id }) => [id, { outcome: 'applied', at: '2026-09-24T00:00:00Z' }]))));
  };
  const ledger = () => JSON.parse(readFileSync(join(egptHome, 'state', 'migrations-applied.json'), 'utf8'));
  const run = (opts) => runMigrations({ through: '0059', egptHome, elevated: false, platform: 'win32', log: () => {}, ctx: { repo }, ...opts });

  it('declares itself an approval migration', () => {
    expect(mig.approval).toBe(true);
    expect(mig.elevated).toBe(false);
    expect(listMigrations(MIGRATIONS_DIR).some(({ id }) => id.startsWith('0059'))).toBe(true);
  });

  it('is only proposed without --approve: nothing is deleted, nothing is recorded, the exit says it waits (3)', async () => {
    seed();
    const { exitCode } = await run({});
    expect(exitCode).toBe(3);
    expect(existsSync(conv('whatsapp', 'Empty One-2611050436'))).toBe(true);
    expect(ledger()[FILE]).toBeUndefined();
  });

  it('--approve archives, prunes and records it', async () => {
    seed();
    const { exitCode } = await run({ approve: ['0059'] });
    expect(exitCode).toBe(0);
    expect(existsSync(conv('whatsapp', 'Empty One-2611050436'))).toBe(false);
    expect(ledger()[FILE].outcome).toBe('applied');
    expect(readdirSync(join(egptHome, '_archive'))).toHaveLength(1);
  });

  it('--decline records it declined and touches nothing', async () => {
    seed();
    const { exitCode } = await run({ decline: ['0059'] });
    expect(exitCode).toBe(0);
    expect(ledger()[FILE].outcome).toBe('declined');
    expect(existsSync(conv('whatsapp', 'Empty One-2611050436'))).toBe(true);
    expect(existsSync(join(egptHome, '_archive'))).toBe(false);
    expect(yaml().contacts.whatsapp.idEmpty).toBeDefined();
  });

  it('a node with nothing near-empty records it as already satisfied', async () => {
    folder('whatsapp', 'Talker', { n: 50 });
    setup({ conversations: BASE_YAML });
    mkdirSync(join(egptHome, 'state'), { recursive: true });
    const earlier = listMigrations(MIGRATIONS_DIR).filter(({ id }) => id < '0059');
    writeFileSync(join(egptHome, 'state', 'migrations-applied.json'),
      JSON.stringify(Object.fromEntries(earlier.map(({ id }) => [id, { outcome: 'applied', at: '2026-09-24T00:00:00Z' }]))));
    const { exitCode } = await run({});
    expect(exitCode).toBe(0);
    expect(existsSync(join(egptHome, '_archive'))).toBe(false);
  });
});
