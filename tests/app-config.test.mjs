// app-config.test.mjs — GET/PUT /app/config (src/spine/app-config.mjs behind the app limb): a real loopback server over a
// config.yaml in a temp folder. Secrets and personal values never leave the node, a stale write is refused, the file is
// replaced whole with a backup, its comments kept; an operator device's alone.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createAppConfig } from '../src/spine/app-config.mjs';
import { createConfigReturn } from '../src/spine/config-return.mjs';
import { assertConfig } from '../src/spine/boot.mjs';
import { configTextWith, configTextWithout } from '../src/tools/config-io.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const SECRETS = ['FAKE-tx-secret-1', 'FAKE-oauth-2', 'Fakename Person', 'FAKE-sender-3', 'FAKE-voice-4'];
const YAML_TEXT = `# my node
node_name: kg            # who I am
user_name: "${SECRETS[2]}"
agents:
  egpt: { configuration: egpt }
# the thinking marks
dispatch:
  # which marks
  thinking_train: emoji   # or bubble
  bot_quiet: false
transcription:
  server:
    token: ${SECRETS[0]}
sandbox_oauth_token: ${SECRETS[1]}
media_flood:
  never_ban:
    - ${SECRETS[3]}
synthesizer: { server: { token: ${SECRETS[4]} } }
public_commands:
  # anyone
  - send   # files
  - end
`;

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

async function node({ text = YAML_TEXT, config = true, now } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-config-'));
  const file = join(dir, 'config.yaml');
  await writeFile(file, text, 'utf8');
  const running = YAML.parseDocument(text).errors.length ? {} : YAML.parse(text);
  const lines = [], audits = [];
  const port = await freeSafeHttpPort();
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const b = await startAppBridge({
    port, stateDir: dir, devices, node: () => ({ name: 'kg', version: '0' }), onIncoming: () => {}, onLog: (m) => lines.push(m),
    config: config ? createAppConfig({ path: file, running: () => running, check: assertConfig, audit: async (device, path) => audits.push([device, path]), log: (m) => lines.push(m), ...(now ? { now: () => now(file) } : {}) }) : null,
  });
  live.push(async () => { await b.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}/app/`;
  let token = null;
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const raw = await r.text();
    return { status: r.status, raw, body: raw ? JSON.parse(raw) : null, headers: r.headers };
  };
  const pair = async (code) => { token = (await call('POST', 'pair', { code, device: 'Pixel' })).body.token; };
  await pair(devices.issue('pixel').code);
  const on = () => readFile(file, 'utf8');
  const option = async (path) => (await call('GET', 'config')).body.options.find((o) => o.path === path);
  const put = (body) => call('PUT', 'config', body);
  return { dir, file, base, call, pair, devices, on, option, put, lines, audits, setToken: (t) => { token = t; } };
}
const noSecret = (...texts) => { for (const t of texts) for (const s of SECRETS) expect(t).not.toContain(s); };
const beside = async (n) => (await readdir(n.dir)).filter((f) => f.startsWith('config.yaml.'));

describe('GET /app/config', () => {
  it('groups and options with the value, the default and whether the file sets it; secrets and personal values only as set', async () => {
    const n = await node();
    const r = await n.call('GET', 'config');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ node: 'kg', pending: [], auto_restart: false });
    expect(r.body.groups.map((g) => g.id)).toContain('voice');
    const of = (p) => r.body.options.find((o) => o.path === p);
    expect(of('dispatch.bot_quiet')).toMatchObject({ set: true, value: false, default: true, restart: false, type: 'switch' });
    expect(of('dispatch.thinking_frame_ms')).toMatchObject({ set: false, value: 2000, default: 2000 });
    expect(of('transcription_service.listening_reaction')).toMatchObject({ choices: [false, true, 'operator'], value: false, restart: true });
    for (const p of ['transcription.server.token', 'sandbox_oauth_token', 'user_name', 'media_flood.never_ban', 'synthesizer.server.token']) {
      expect(of(p).set, p).toBe(true);
      expect(Object.keys(of(p)), p).not.toEqual(expect.arrayContaining(['value']));
      expect('default' in of(p), p).toBe(false);
    }
    noSecret(r.raw, n.lines.join('\n'));
  });

  it('a system message\'s default is the language pack\'s; a dispatch setting inherited from the older whatsapp block says so', async () => {
    const n = await node({ text: `${YAML_TEXT}language: es_VE\nwhatsapp: { auto_e_default: accum }\n` });
    const es = YAML.parse(await readFile(new URL('../config/locales/es_VE.yaml', import.meta.url), 'utf8')).system_messages;
    expect((await n.option('system_messages.started')).default).toBe(es.started);
    expect(await n.option('dispatch.auto_default_mode')).toMatchObject({ set: false, value: 'accum', inherited: 'whatsapp.auto_e_default' });
  });
});

describe('PUT /app/config', () => {
  it('writes one value: comments and every other byte kept, the old file kept as a backup, audited without the value', async () => {
    const n = await node();
    const r = await n.put({ path: 'dispatch.thinking_train', value: 'bubble', was: 'emoji' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ applies: 'now', pending: [], option: { value: 'bubble', set: true } });
    expect(await n.on()).toBe(YAML_TEXT.replace('thinking_train: emoji   # or bubble', 'thinking_train: bubble   # or bubble'));
    const [bak, ...more] = await beside(n);
    expect(more).toEqual([]);
    expect(bak).toMatch(/^config\.yaml\.bak-app-\d{8}T\d{6}$/);
    expect(await readFile(join(n.dir, bak), 'utf8')).toBe(YAML_TEXT);
    expect(n.audits).toEqual([['pixel', 'dispatch.thinking_train']]);
    expect(n.lines.filter((l) => l.startsWith('config:'))).toEqual(['config: set dispatch.thinking_train by pixel']);
  });

  it('the last ten backups are kept', async () => {
    let t = Date.UTC(2026, 11, 1);
    const n = await node({ now: () => (t += 1000) });
    for (let i = 0; i < 12; i++) expect((await n.put({ path: 'dispatch.thinking_train', value: i % 2 ? 'emoji' : 'bubble', was: i % 2 ? 'bubble' : 'emoji' })).status).toBe(200);
    expect(await beside(n)).toHaveLength(10);
  });

  it('a switch written as a word reads as what it means, and is changed as one', async () => {
    const n = await node({ text: `${YAML_TEXT}reply_in_side_group: on\n` });
    expect(await n.option('reply_in_side_group')).toMatchObject({ set: true, value: true });
    expect((await n.put({ path: 'reply_in_side_group', value: false, was: true })).body.option).toMatchObject({ value: false });
    const named = await node({ text: `${YAML_TEXT}reply_in_side_group: Club SI\n` });
    expect(await named.option('reply_in_side_group')).toMatchObject({ odd: true });
  });

  it('a key that waits for a restart says so, and stays pending for every later answer', async () => {
    const n = await node();
    const r = await n.put({ path: 'transcription_service.listening_reaction', value: 'operator', was: null });
    expect(r.body).toMatchObject({ applies: 'restart', pending: ['transcription_service'] });
    expect((await n.call('GET', 'config')).body.pending).toEqual(['transcription_service']);
    // the spine takes nothing in while one waits, so a live key waits too
    expect((await n.put({ path: 'dispatch.bot_quiet', value: true, was: false })).body.applies).toBe('restart');
    expect(YAML.parse(await n.on()).transcription_service).toEqual({ listening_reaction: 'operator' });
  });

  it('unset removes the key\'s own line: back to the default, the comments above it left', async () => {
    const n = await node();
    const r = await n.put({ path: 'dispatch.thinking_train', unset: true, was: 'emoji' });
    expect(r.body.option).toMatchObject({ set: false, value: 'emoji' });
    expect(await n.on()).toBe(YAML_TEXT.replace('  thinking_train: emoji   # or bubble\n', ''));
  });

  it('a list keeps the comment of each item that stays', async () => {
    const n = await node();
    expect((await n.put({ path: 'public_commands', value: ['send', 'side'], was: ['send', 'end'] })).status).toBe(200);
    expect(await n.on()).toContain('public_commands:\n  # anyone\n  - send   # files\n  - side\n');
  });

  it('a map of plain values keeps the comment of each entry that stays; sync.nodes may hold an id still unknown', async () => {
    const n = await node({ text: `${YAML_TEXT}sync:\n  nodes:\n    # here\n    kg: null   # me\n    old: null\n` });
    const r = await n.put({ path: 'sync.nodes', value: { kg: null, nu: null }, was: { kg: null, old: null } });
    expect(r.status).toBe(200);
    expect(await n.on()).toContain('  nodes:\n    # here\n    kg: null   # me\n    nu: null\n');
    expect((await n.put({ path: 'dispatch.stranger_agent', value: { secondary: '' }, was: null })).status).toBe(400);
  });

  it('a secret is replaced, write-only: was is whether it was set, and it is in no answer or log', async () => {
    const n = await node();
    const r = await n.put({ path: 'transcription.server.token', value: 'FAKE-new-secret', was: true });
    expect(r.status).toBe(200);
    expect(r.body.option).toMatchObject({ set: true });
    expect(YAML.parse(await n.on()).transcription.server.token).toBe('FAKE-new-secret');
    const bad = await n.put({ path: 'transcription.server.token', value: ['FAKE-new-secret'], was: true });
    expect(bad.status).toBe(400);
    const stale = await n.put({ path: 'transcription.server.token', value: 'x', was: false });
    expect(stale.status).toBe(409);
    for (const t of [r.raw, bad.raw, stale.raw, n.lines.join('\n'), JSON.stringify(n.audits)]) { expect(t).not.toContain('FAKE-new-secret'); noSecret(t); }
  });

  it('400 with a plain reason for what the catalogue does not allow, and the file is not touched', async () => {
    const n = await node();
    const cases = [
      [{ path: 'agents.egpt.model', value: 'x', was: null }, /unknown option/],
      [{ path: 'dispatch.bot_quiet', value: 'yes', was: false }, /takes true or false/],
      [{ path: 'dispatch.thinking_train', value: 'loud', was: 'emoji' }, /takes one of: emoji, bubble/],
      [{ path: 'echo_coverage_similarity', value: 2, was: null }, /1 or less/],
      [{ path: 'transcriptor.port', value: 1.5, was: null }, /whole number/],
      [{ path: 'compaction.cooling', value: 'soon', was: null }, /a time/],
      [{ path: 'compaction.ratio', value: 40, was: null }, /share/],
      [{ path: 'default_time_zone', value: 'Mars/Base', was: null }, /time zone/],
      [{ path: 'transcription_service.use_config', value: 'nope', was: null }, /none defined/],
      [{ path: 'public_commands', value: 'send', was: ['send', 'end'] }, /a list/],
      [{ path: 'dispatch.bot_quiet', value: true }, /was/],
      [{ path: 'dispatch.bot_quiet', was: false }, /value, or unset/],
    ];
    for (const [body, reason] of cases) {
      const r = await n.put(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error).toMatch(reason);
    }
    expect(await n.on()).toBe(YAML_TEXT);
    expect(await beside(n)).toEqual([]);
  });

  it('400 for a change the node would not boot with', async () => {
    const n = await node();
    const r = await n.put({ path: 'transcription_service.echo.peer_priority', value: ['other'], was: null });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('echo peer set');
    expect(await n.on()).toBe(YAML_TEXT);
  });

  it('409 when the file no longer holds what was read', async () => {
    const n = await node();
    await writeFile(n.file, YAML_TEXT.replace('bot_quiet: false', 'bot_quiet: true'), 'utf8');
    const r = await n.put({ path: 'dispatch.bot_quiet', value: true, was: false });
    expect(r.status).toBe(409);
    expect(await n.on()).toContain('bot_quiet: true');
    expect(await beside(n)).toEqual([]);
  });

  it('409 when the file changes while it is being saved: the other writer\'s text stays, no temp file left', async () => {
    const theirs = `${YAML_TEXT}theme: dark\n`;
    const n = await node({ now: (file) => { writeFileSync(file, theirs); return Date.UTC(2020, 0, 1); } });
    expect((await n.put({ path: 'dispatch.bot_quiet', value: true, was: false })).status).toBe(409);
    expect(await n.on()).toBe(theirs);
    expect((await beside(n)).filter((f) => f.includes('tmp'))).toEqual([]);
  });

  it('a file that does not parse is neither read out nor written over', async () => {
    const n = await node({ text: `node_name: kg\nsandbox_oauth_token: ${SECRETS[1]}: [\n` });
    const get = await n.call('GET', 'config'), put = await n.put({ path: 'echo', value: false, was: null });
    expect([get.status, put.status]).toEqual([409, 409]);
    noSecret(get.raw, put.raw, n.lines.join('\n'));
    expect(await beside(n)).toEqual([]);
  });

  it('two writes at once both land', async () => {
    const n = await node();
    const all = await Promise.all([n.put({ path: 'echo', value: false, was: null }), n.put({ path: 'liveness.every_ms', value: 9000, was: null })]);
    expect(all.map((r) => r.status)).toEqual([200, 200]);
    expect(YAML.parse(await n.on())).toMatchObject({ echo: false, liveness: { every_ms: 9000 } });
  });

  it('an operator device\'s alone; a cookie\'s write needs X-Egpt-App; 404 on a node that offers none', async () => {
    const n = await node();
    const cookie = /egpt_app=[^;]+/.exec((await n.call('POST', 'ui/session')).headers.get('set-cookie'))[0];
    n.setToken(null);
    expect((await n.call('GET', 'config')).status).toBe(401);
    expect((await n.call('PUT', 'config', { path: 'echo', value: false, was: null }, { Cookie: cookie })).status).toBe(403);
    await n.pair(n.devices.issue(null, { guest: 'Maria' }).code);
    expect((await n.call('GET', 'config')).status).toBe(403);
    expect((await n.put({ path: 'echo', value: false, was: null })).status).toBe(403);
    expect(await n.on()).toBe(YAML_TEXT);
    const none = await node({ config: false });
    expect((await none.call('GET', 'config')).status).toBe(404);
  });
});

describe('the config.yaml writer', () => {
  const cases = [
    ['a: { x: 1 }\n', 'a.y', true, 'a: { x: 1, y: true }\n'],
    ['a: {}\n', 'a.b.c', 1, 'a: { b: { c: 1 } }\n'],
    ['k:\nz: 1\n', 'k', 'v', 'k: v\nz: 1\n'],
    ['a:\n# next\nd: 2\n', 'a.b', 1, 'a:\n  b: 1\n# next\nd: 2\n'],
    ['a: 1\r\n', 'b.c', 2, 'a: 1\r\nb:\r\n  c: 2\r\n'],
    ['t: |\n  x\nz: 1\n', 't', 'p\nq', 't: "p\\nq"\nz: 1\n'],
  ];
  it('sets into flow maps, empty blocks, CRLF files and over a block scalar', () => {
    for (const [from, key, value, to] of cases) expect(configTextWith(from, key, value), from).toBe(to);
    // a new key goes under its block's last line, not below the comments that follow the block
    const nested = 'a:\n  b:\n    c:\n      d: [ x ] # own\n      # inside\n  # e off\n  # e:\n  #   f: 1\nz: 1\n';
    expect(configTextWith(nested, 'a.b.g', 'v')).toBe(nested.replace('# inside\n', '# inside\n    g: v\n'));
  });
  it('removes one key, flow or block; an absent one changes nothing', () => {
    expect(configTextWithout('a: { x: 1, y: 2 }\n', 'a.x')).toBe('a: { y: 2 }\n');
    expect(configTextWithout('a: { x: 1, y: 2 }\n', 'a.y')).toBe('a: { x: 1 }\n');
    expect(configTextWithout('a:\n  b: 1\nd: 2\n', 'a.b')).toBe('a:\nd: 2\n');
    expect(configTextWithout('a: 1\n', 'b.c')).toBe('a: 1\n');
  });
});

const NAMED = `node_name: kg
transcription_service:
  use_config: main   # the one in use
  main:
    # first the big one
    fallback_order: [gpu, cli]
    gpu:   # the GPU box
      type: whisper-server-remote
      endpoint: http://192.0.2.5:23390
      token: FAKE-engine-secret
    cli:
      type: whisper-cli
      model_path: /models/small.bin
    odd: { type: mystery }
agents:
  e:
    name: E            # label
    configuration: { type: ccode, model: opus }
    conversation_defaults: { allowed_users: ["15550001111"], sandboxed: false, access_level: regular }
  "w.x":
    configuration: sonnet-high
  far:
    relay_channel: Somewhere
`;
const sec = (s) => { expect(s).not.toContain('FAKE-engine-secret'); expect(s).not.toContain('15550001111'); };
const ENGINE = (name, key) => ['transcription_service', 'main', name, key];

describe('named maps', () => {
  const load = async () => {
    const n = await node({ text: NAMED });
    const get = await n.call('GET', 'config');
    const list = (id) => get.body.lists.find((l) => l.id === id);
    return { ...n, get, list, entry: (method, body) => n.call(method, 'config/entries', body) };
  };
  const of = (item, key) => item.options.find((o) => o.path.join('.').endsWith(key));

  it('GET: profiles, their engines with the fields of their type, agents with those that apply; secrets and ids only as set', async () => {
    const n = await load();
    const [profile] = n.list('transcription_profiles').items;
    expect(profile).toMatchObject({ name: 'main', change: true });
    expect(of(profile, 'fallback_order')).toMatchObject({ value: ['gpu', 'cli'], choices: ['gpu', 'cli', 'odd'], restart: true });
    const [gpu, cli, odd] = profile.lists[0].items;
    expect(of(gpu, 'endpoint').value).toBe('http://192.0.2.5:23390');
    expect(of(gpu, 'token')).toMatchObject({ set: true, secret: true });
    expect('value' in of(gpu, 'token')).toBe(false);
    expect(of(cli, 'model_path').value).toBe('/models/small.bin');
    expect(odd).toMatchObject({ type: 'mystery', options: [] });
    const [e, wx, far] = n.list('agents').items;
    expect(of(e, 'configuration.model')).toMatchObject({ value: 'opus', restart: false });
    expect(of(e, 'access_level')).toMatchObject({ value: 'regular', advanced: true, confirm: true });
    expect(of(e, 'allowed_users')).toMatchObject({ set: true, personal: true });
    expect(wx.options.find((o) => o.path.at(-1) === 'configuration').value).toBe('sonnet-high');
    expect(wx.options.some((o) => o.path.slice(2).join('.') === 'configuration.model')).toBe(false);
    expect(far.options.map((o) => o.path.slice(2).join('.'))).toEqual(['mode', 'relay_channel', 'to']);   // a mode gates a relay too
    expect(n.list('agents').add).toBe(false);
    sec(n.get.raw);
  });

  it('PUT by segments writes a field of an entry, a name with a dot included; comments kept', async () => {
    const n = await load();
    expect((await n.put({ path: ['agents', 'e', 'name'], value: 'Eve', was: 'E' })).body).toMatchObject({ applies: 'now', option: { value: 'Eve' } });
    expect((await n.put({ path: ['agents', 'w.x', 'body_emoji'], value: '🐦', was: null })).status).toBe(200);
    expect(await n.on()).toBe(NAMED.replace('name: E            # label', 'name: Eve            # label').replace('  "w.x":\n    configuration: sonnet-high\n', '  "w.x":\n    configuration: sonnet-high\n    body_emoji: 🐦\n'));
    expect(n.audits.at(-1)).toEqual(['pixel', 'agents.w.x.body_emoji']);
  });

  it('a secret of an engine and an agent\'s ids are replaced, never answered', async () => {
    const n = await load();
    const a = await n.put({ path: ENGINE('gpu', 'token'), value: 'FAKE-next-secret', was: true });
    const b = await n.put({ path: ['agents', 'e', 'conversation_defaults', 'allowed_users'], value: ['15550002222'], was: true });
    expect([a.status, b.status]).toEqual([200, 200]);
    for (const t of [a.raw, b.raw, n.lines.join('\n')]) { sec(t); expect(t).not.toContain('FAKE-next-secret'); expect(t).not.toContain('15550002222'); }
    expect(YAML.parse(await n.on()).agents.e.conversation_defaults.allowed_users).toEqual(['15550002222']);
  });

  it('refused: a path that is no option, a field that does not apply, a wrong value, what boot would not take', async () => {
    const n = await load();
    for (const path of [['agents', 'nobody', 'name'], ['agents', 'far', 'name'], ['agents', 'w.x', 'configuration', 'model'], ['agents', 'e', 'configuration.model'], ['agents', '__proto__', 'name'], ENGINE('odd', 'endpoint'), ['transcription_service', 'echo', 'voice']]) {
      expect((await n.put({ path, value: 'x', was: null })).status, path.join('/')).toBe(400);
    }
    expect((await n.put({ path: ENGINE('gpu', 'timeout_ms'), value: 'soon', was: null })).status).toBe(400);
    expect((await n.put({ path: ['transcription_service', 'main', 'fallback_order'], value: ['nope'], was: ['gpu', 'cli'] })).status).toBe(400);
    expect((await n.put({ path: ['agents', 'w.x', 'configuration'], value: '../x', was: 'sonnet-high' })).status).toBe(400);
    const boot = await n.put({ path: ['agents', 'e', 'conversation_defaults', 'access_level'], value: 'sandbox', was: 'regular' });
    expect([boot.status, boot.body.error]).toEqual([400, expect.stringContaining('dead config')]);
    expect(await n.on()).toBe(NAMED);
  });

  it('an engine is added with its type, renamed with the lists that name it, and removed once nothing does', async () => {
    const n = await load();
    const added = await n.entry('POST', { list: ['transcription_service', 'main'], name: 'spare', type: 'whisper-cli' });
    expect(added.status).toBe(200);
    expect(YAML.parse(await n.on()).transcription_service.main.spare).toEqual({ type: 'whisper-cli' });
    sec(added.raw);
    const renamed = await n.entry('PATCH', { path: ['transcription_service', 'main', 'gpu'], name: 'box', confirm: true });
    expect(renamed.status).toBe(200);
    const after = await n.on();
    expect(after).toContain('    fallback_order: [box, cli]');
    expect(after).toContain('    box:   # the GPU box\n');
    const used = await n.entry('DELETE', { path: ['transcription_service', 'main', 'box'], confirm: true });
    expect([used.status, used.body.error]).toEqual([409, expect.stringContaining('main.fallback_order')]);
    expect((await n.entry('DELETE', { path: ['transcription_service', 'main', 'spare'], confirm: true })).status).toBe(200);
    expect(await n.on()).toBe(after.replace(/    spare:\n      type: whisper-cli\n/, ''));
    expect(n.audits.map((a) => a[1])).toEqual(['add transcription_service.main.spare', 'rename transcription_service.main.gpu → box', 'remove transcription_service.main.spare']);
  });

  it('a profile likewise: renamed with use_config, the one in use not removed; a new voice profile makes its block', async () => {
    const n = await load();
    expect((await n.entry('DELETE', { path: ['transcription_service', 'main'], confirm: true })).status).toBe(409);
    expect((await n.entry('PATCH', { path: ['transcription_service', 'main'], name: 'home', confirm: true })).status).toBe(200);
    expect(await n.on()).toContain('  use_config: home   # the one in use\n  home:\n    # first the big one\n');
    expect((await n.entry('POST', { list: ['voice_service'], name: 'here' })).status).toBe(200);
    expect(YAML.parse(await n.on()).voice_service).toEqual({ here: { fallback_order: [] } });
  });

  it('agents are not added, renamed or removed here; names and confirms are asked for', async () => {
    const n = await load();
    const cases = [
      ['POST', { list: ['agents'], name: 'x' }, 400], ['DELETE', { path: ['agents', 'e'], confirm: true }, 400], ['PATCH', { path: ['agents', 'e'], name: 'x', confirm: true }, 400],
      ['DELETE', { path: ['transcription_service', 'main', 'cli'] }, 400], ['POST', { list: ['transcription_service', 'main'], name: 'a b', type: 'whisper-cli' }, 400],
      ['POST', { list: ['transcription_service', 'main'], name: 'true', type: 'whisper-cli' }, 400], ['POST', { list: ['transcription_service', 'main'], name: 'answer_with', type: 'whisper-cli' }, 400],
      ['POST', { list: ['transcription_service'], name: 'echo' }, 400], ['POST', { list: ['transcription_service', 'main'], name: 'gpu', type: 'whisper-cli' }, 409],
      ['POST', { list: ['transcription_service', 'main'], name: 'new', type: 'nope' }, 400], ['DELETE', { path: ['transcription_service', 'main', 'gone'], confirm: true }, 409],
    ];
    for (const [method, body, status] of cases) expect((await n.entry(method, body)).status, `${method} ${JSON.stringify(body)}`).toBe(status);
    expect((await n.call('GET', 'config/entries')).status).toBe(405);
    await n.pair(n.devices.issue(null, { guest: 'Maria' }).code);
    expect((await n.entry('POST', { list: ['voice_service'], name: 'x' })).status).toBe(403);
    expect(await n.on()).toBe(NAMED);
  });
});

// Every shape a file may hold that no option or list covers.
const SHAPES_YAML = `node_name: kg
agents:
  egpt: { configuration: egpt, nickname: eg }   # an undocumented key of a being
echo: perhaps
dispatch:
  send_to_egpt: true      # retired
split: { tunnel: false }
my_tool:
  # a comment that stays
  on: true
  level: 3
  label: plain
  zip: "007"
  word: "true"
  nothing:
  names:
    - ann     # the first
    - bob
  ids: [11, 22]
  steps:
    - run: one
      every: 5
    - run: two
      deeper: { a: { b: false } }
  empty_map: {}
  empty_list: []
  mixed: [1, { k: v }]
  api_key: FAKE-key-000111
  hooks: https://user:FAKEpw@example.org/x
  passwords:
    - FAKE-pass-1
    - FAKE-pass-2
  huge: 99999999999999999999
  note: |
    first
    second
  odd.key: 1
keyed:
  https://u:FAKEkey@example.org: 1
`;
const HIDDEN = ['FAKE-key-000111', 'FAKEpw', 'FAKE-pass-1', 'FAKE-pass-2', 'FAKEkey'];

describe('what the file holds that no option covers', () => {
  const find = (nodes, path) => {
    for (const n of nodes) {
      if (JSON.stringify(n.path) === JSON.stringify(path)) return n;
      const inner = n.kids && find(n.kids, path);
      if (inner) return inner;
    }
    return null;
  };
  const flat = (nodes, out = []) => { for (const n of nodes) { if (n.kids) flat(n.kids, out); else out.push(n); } return out; };

  it('is a node per value, typed by it, and never a secret', async () => {
    const n = await node({ text: SHAPES_YAML });
    const r = await n.call('GET', 'config');
    expect(r.status).toBe(200);
    for (const s of HIDDEN) expect(r.raw).not.toContain(s);
    const of = (...path) => find(r.body.other, path);
    const types = Object.fromEntries(flat(r.body.other).map((x) => [x.path.join('/'), x.type]));
    expect(types).toEqual({
      'agents/egpt/nickname': 'text', echo: 'text', 'dispatch/send_to_egpt': 'switch', 'split/tunnel': 'switch',
      'my_tool/on': 'switch', 'my_tool/level': 'number', 'my_tool/label': 'text', 'my_tool/zip': 'text', 'my_tool/word': 'text',
      'my_tool/nothing': 'nothing', 'my_tool/names': 'list', 'my_tool/ids': 'list',
      'my_tool/steps/0/run': 'text', 'my_tool/steps/0/every': 'number', 'my_tool/steps/1/run': 'text', 'my_tool/steps/1/deeper/a/b': 'switch',
      'my_tool/empty_map': 'pairs', 'my_tool/empty_list': 'list', 'my_tool/mixed/0': 'number', 'my_tool/mixed/1/k': 'text',
      'my_tool/api_key': 'text', 'my_tool/hooks': 'text', 'my_tool/passwords': 'list', 'my_tool/huge': 'byhand', 'my_tool/note': 'text', 'my_tool/odd.key': 'number',
      keyed: 'byhand',
    });
    for (const path of [['my_tool', 'api_key'], ['my_tool', 'hooks'], ['my_tool', 'passwords']]) {
      expect(of(...path)).toMatchObject({ secret: true, set: true, confirm: true, warn: 'token' });
      expect('value' in of(...path)).toBe(false);
    }
    expect(of('my_tool', 'note')).toMatchObject({ value: 'first\nsecond\n', multiline: true });
    // catalogued ones are not repeated
    expect(of('node_name')).toBe(null);
    expect(of('agents', 'egpt', 'configuration')).toBe(null);
  });

  it('is written through the same path: the type kept, one value changed, comments and order as they were', async () => {
    const n = await node({ text: SHAPES_YAML });
    const get = async () => (await n.call('GET', 'config')).body;
    const set = async (path, value) => {
      const node_ = find((await get()).other, path);
      const r = await n.put({ path, value, was: node_.secret ? node_.set : node_.value ?? null, ...(node_.item ? { item: node_.item } : {}) });
      expect(r.status, `${path}: ${r.raw}`).toBe(200);
      for (const s of HIDDEN) expect(r.raw).not.toContain(s);
      return r.body;
    };
    await set(['my_tool', 'on'], false);
    await set(['my_tool', 'level'], 4);
    await set(['my_tool', 'zip'], '008');
    await set(['my_tool', 'word'], '12');
    await set(['my_tool', 'nothing'], '5');
    await set(['my_tool', 'names'], ['ann', 'cy']);
    await set(['my_tool', 'ids'], ['11', '33']);
    await set(['my_tool', 'steps', 1, 'run'], 'three');
    await set(['my_tool', 'steps', 1, 'deeper', 'a', 'b'], true);
    await set(['my_tool', 'mixed', 0], 2);
    await set(['my_tool', 'empty_map'], { x: 'yes', y: '3' });
    await set(['my_tool', 'api_key'], 'FAKE-new-key');
    await set(['my_tool', 'odd.key'], 2);
    await set(['echo'], 'off');
    const text = await n.on();
    const got = YAML.parse(text).my_tool;
    expect(got).toMatchObject({
      on: false, level: 4, zip: '008', word: '12', nothing: 5, names: ['ann', 'cy'], ids: [11, 33],
      steps: [{ run: 'one', every: 5 }, { run: 'three', deeper: { a: { b: true } } }], mixed: [2, { k: 'v' }],
      empty_map: { x: 'yes', y: 3 }, api_key: 'FAKE-new-key', 'odd.key': 2,
    });
    expect(text).toContain('  # a comment that stays\n  on: false');
    expect(text).toContain('- ann     # the first');
    expect(text).toContain('ids: [ 11, 33 ]');
    expect(text.split('\n').filter((l) => !SHAPES_YAML.includes(l)).length).toBeLessThanOrEqual(14);
    expect(n.audits.map((a) => a[1])).toContain('my_tool.steps.1.run');
    expect(n.lines.join('\n')).not.toContain('FAKE-new-key');
  });

  it('refused: a wrong type, a stale value or list item, a block, a key the file has not', async () => {
    const n = await node({ text: SHAPES_YAML });
    const step = find((await n.call('GET', 'config')).body.other, ['my_tool', 'steps', 0, 'run']);
    for (const [body, status] of [
      [{ path: ['my_tool', 'level'], value: '4', was: 3 }, 400],
      [{ path: ['my_tool', 'on'], value: 'no', was: true }, 400],
      [{ path: ['my_tool', 'level'], value: 4, was: 2 }, 409],
      [{ path: ['my_tool', 'level'], unset: true, was: 3 }, 400],
      [{ path: ['my_tool', 'steps', 0, 'run'], value: 'x', was: 'one', item: 'other' }, 409],
      [{ path: ['my_tool', 'steps'], value: 'x', was: null }, 400],
      [{ path: ['my_tool', 'new'], value: 'x', was: null }, 400],
      [{ path: ['keyed'], value: 'x', was: null }, 400],
    ]) expect((await n.put(body)).status, JSON.stringify(body)).toBe(status);
    expect(await n.on()).toBe(SHAPES_YAML);
    await writeFile(n.file, SHAPES_YAML.replace('every: 5', 'every: 6'), 'utf8');
    expect((await n.put({ path: step.path, value: 'x', was: 'one', item: step.item })).status).toBe(409);
  });

  it('the shipped skeleton has nothing left over', async () => {
    const text = await readFile(new URL('../config/skeletons/config.yaml', import.meta.url), 'utf8');
    const n = await node({ text: text.replace(/\r\n/g, '\n') });
    const r = await n.call('GET', 'config');
    expect(flat(r.body.other).map((x) => x.path.join('.'))).toEqual([]);
  });
});

describe('more named maps', () => {
  const TEXT = `node_name: kg
agents:
  egpt: { configuration: egpt, use: spare }
limbs:
  beeper:
    main: { account: fake-a@example.org, token: FAKE-beeper-a }
    spare: { account: fake-b@example.org, token: FAKE-beeper-b }
  telegram:
    bot:
      account: fake_bot
      peers:
        - { bot: "123", node: nu, chat: "tg:-100", wake: [egpt] }
  app: { port: 8123 }
networks:
  telegram: { allowed_users: [1000001] }
`;

  it('accounts, bots, their peers and closed chats have their fields; ids and tokens only as set', async () => {
    const n = await node({ text: TEXT });
    const r = await n.call('GET', 'config');
    for (const s of ['FAKE-beeper-a', 'fake-a@example.org', '1000001']) expect(r.raw).not.toContain(s);
    const list = (id) => r.body.lists.find((l) => l.id === id);
    expect(list('beeper').items.map((i) => i.name)).toEqual(['main', 'spare']);
    expect(list('beeper').items[0].options.find((o) => o.path.at(-1) === 'token')).toMatchObject({ set: true, secret: true, warn: 'account' });
    expect(list('telegram_bots').items[0].lists[0].items[0].name).toBe('1 · nu');
    expect(r.body.options.find((o) => o.path === 'limbs.app.port')).toMatchObject({ value: 8123, confirm: true, warn: 'app', restart: true });
    expect(r.body.other).toEqual([]);
  });

  it('a peer\'s field is written in place; a list of ids stays numbers; an account that is named is not removed, and is renamed with who names it', async () => {
    const n = await node({ text: TEXT });
    expect((await n.put({ path: ['limbs', 'telegram', 'bot', 'peers', 0, 'wake'], value: ['egpt', 'two'], was: ['egpt'] })).status).toBe(200);
    expect(await n.on()).toContain('wake: [ egpt, two ]');
    expect((await n.put({ path: ['networks', 'telegram', 'allowed_users'], value: ['1000001', '1000002'], was: true })).status).toBe(200);
    expect(YAML.parse(await n.on()).networks.telegram.allowed_users).toEqual([1000001, 1000002]);
    const del = await n.call('DELETE', 'config/entries', { path: ['limbs', 'beeper', 'spare'], confirm: true });
    expect([del.status, del.body.error]).toEqual([409, expect.stringContaining('agents.egpt.use')]);
    expect((await n.call('PATCH', 'config/entries', { path: ['limbs', 'beeper', 'spare'], name: 'second', confirm: true })).status).toBe(200);
    expect(YAML.parse(await n.on()).agents.egpt.use).toBe('second');
  });

  it('closed chats: a network, then a chat by its id, which may be a number', async () => {
    const n = await node({ text: TEXT });
    expect((await n.call('POST', 'config/entries', { list: ['closed_chats'], name: 'telegram' })).status).toBe(200);
    const r = await n.call('POST', 'config/entries', { list: ['closed_chats', 'telegram'], name: '-100200' });
    expect(r.status).toBe(200);
    expect(YAML.parse(await n.on()).closed_chats).toEqual({ telegram: { '-100200': {} } });
    expect((await n.put({ path: ['closed_chats', 'telegram', '-100200', 'message'], value: 'moved', was: null })).status).toBe(200);
    expect(YAML.parse(await n.on()).closed_chats.telegram['-100200']).toEqual({ message: 'moved' });
  });
});

describe('a write that waits for a restart', () => {
  it('is marked as a text save is, and the node goes back if it does not start with it; one that applies now is not', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'egpt-app-config-mark-'));
    live.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'config.yaml'), stateFile = join(dir, 'config-edit.json');
    await writeFile(file, YAML_TEXT, 'utf8');
    const edits = createConfigReturn({ stateFile, files: { config: file } });
    const running = YAML.parse(YAML_TEXT);
    const app = createAppConfig({ path: file, running: () => running, edits });
    await app.write({ path: 'dispatch.bot_quiet', value: true, was: false }, 'x');
    expect(edits.marked()).toEqual([]);
    const before = await readFile(file, 'utf8');
    await app.write({ path: 'shell.port', value: 23999, was: null }, 'x');
    const [kept] = edits.marked();
    expect(await readFile(kept, 'utf8')).toBe(before);
    // a later write that applies now keeps the mark on the text it made
    await app.write({ path: 'dispatch.bot_quiet', value: false, was: true }, 'x');
    expect(edits.marked()).toEqual([kept]);
    for (let start = 0; start < 3; start++) createConfigReturn({ stateFile, files: { config: file } }).start();
    expect(await readFile(file, 'utf8')).toBe(before);
  });
});
