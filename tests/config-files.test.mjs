// config-files.test.mjs — GET/PUT /app/config/file and /restore (app-config.mjs, config-secrets.mjs): the whole text of
// config.yaml and conversations.yaml over a real loopback server on files in a temp folder. Secrets leave as markers and
// come back byte for byte, a broken or stale text is not saved, the replaced one is kept, and no answer or log holds one.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createAppConfig } from '../src/spine/app-config.mjs';
import { createConfigReturn, textHash } from '../src/spine/config-return.mjs';
import { maskText, unmaskText } from '../src/spine/config-secrets.mjs';
import { assertConfig } from '../src/spine/boot.mjs';
import { readState, writeState, mutateState } from '../src/conversations-state.mjs';
import { OPTIONS } from '../config/config-catalog.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const S = {
  token: 'FAKE-beeper-token-001', oauth: 'FAKE-oauth-002', relay: 'FAKE-relay-003', commented: 'FAKE-commented-004',
  pw1: 'FAKE-pw-005', pw2: 'FAKE-pw-006', pem: 'FAKE-pemline-007', pem2: 'FAKE-pemline-008', url: 'FAKE-urlpw-009',
  listed: 'FAKE-listed-010', anchored: 'FAKE-anchor-011', chat: 'FAKE-chat-secret-012',
};
const noSecret = (...texts) => { for (const t of texts) for (const s of Object.values(S)) expect(String(t)).not.toContain(s); };

const CONFIG = `# my node
node_name: kg            # who I am
agents:
  egpt: { configuration: egpt }
user_name: "Fake Person"
beeper_token: ${S.token}   # keep
# sandbox_oauth_token: ${S.commented}
sandbox_oauth_token: '${S.oauth}'
radio:
  relay_password: ${S.relay}
accounts:
  - name: one
    password: ${S.pw1}
  - name: two
    password: ${S.pw2}
private_key: |
  ${S.pem}
  ${S.pem2}
mirror: https://user:${S.url}@example.org/x
api_keys: [ ${S.listed} ]
shared: &k ${S.anchored}
client_secret: *k
echo_priority: [kg]
`;
const CONVERSATIONS = `contacts:
  whatsapp:
    "!fake:example.org": # Fake Group
      conversation_path: .egpt/conversations/whatsapp/Fake Group
      home_dir: /c/Users/user
      webhook_secret: ${S.chat}
`;

const edit = (text, from, to) => { expect(text).toContain(from); return text.replace(from, to); };
const markerAfter = (text, before) => new RegExp(`${before}(<hidden [0-9a-f]{6}>)`).exec(text)[1];

describe('the hidden values', () => {
  it('none is left in the text, and unchanged markers give the file back byte for byte', () => {
    const m = maskText(CONFIG);
    noSecret(m.text);
    expect(unmaskText(m.text, CONFIG).text).toBe(CONFIG);
    for (const kept of ['# my node', 'node_name: kg            # who I am', 'user_name: "Fake Person"', '- name: two', 'client_secret: *k', '# keep']) expect(m.text).toContain(kept);
    expect(m.text).toMatch(/# sandbox_oauth_token: <hidden [0-9a-f]{6}>/);
    expect(m.text).toMatch(/private_key: <hidden [0-9a-f]{6}>\necho|private_key: <hidden [0-9a-f]{6}>\nmirror/);
  });

  it('a file with none is untouched; sizes, switches and system message texts are not taken for secrets', () => {
    const text = 'node_name: kg\nagents: {}\ncompaction: { warn_tokens: "100k", tokens: 0.2 }\nsystem_messages:\n  secret_opened: "{node} opened"\npublic_commands: [secret]\nidentity_token: false\n';
    expect(maskText(text).text).toBe(text);
    expect(maskText(text).items.size).toBe(0);
  });

  it('a chat id or a box of tools that reads like a secret name is shown', () => {
    const text = 'contacts:\n  demo:\n    fake-key-1:\n      conversation_path: demo/fake\n      agents: { e: { sandbox_pin: { /fake: { allowed_tools: [Read, Grep] } } } }\n';
    expect(maskText(text, 'conversations').text).toBe(text);
  });

  it('what is hidden in comments: a commented key, the lines under one, and anything shaped like a token', () => {
    const text = 'a: 1\n# token: "FAKE quoted 1"\n# tokens:\n#   - FAKEitem2\n#   home: FAKEitem3\n# old sk-FAKEFAKEFAKE4444\n# Token: Beeper Desktop > Settings\nurl: "x # token: notacomment"\n';
    const m = maskText(text);
    for (const s of ['FAKE quoted 1', 'FAKEitem2', 'FAKEitem3', 'sk-FAKEFAKEFAKE4444']) expect(m.text).not.toContain(s);
    expect(m.text).toContain('# Token: Beeper Desktop > Settings');
    expect(m.text).toContain('url: "x # token: notacomment"');
    expect(unmaskText(m.text, text).text).toBe(text);
  });

  it('every secret option of the catalogue is hidden', () => {
    for (const o of OPTIONS.filter((x) => x.secret)) {
      const text = YAML.stringify(o.path.split('.').reduceRight((v, k) => ({ [k]: v }), 'FAKE-catalog-value'));
      expect(maskText(text).text, o.path).not.toContain('FAKE-catalog-value');
    }
  });

  it('a new value typed over a marker is kept as typed, a removed line is removed, and the others keep theirs', () => {
    const m = maskText(CONFIG).text;
    const next = edit(edit(m, `beeper_token: ${markerAfter(m, 'beeper_token: ')}`, 'beeper_token: FAKE-typed'), `  relay_password: ${markerAfter(m, 'relay_password: ')}\n`, '');
    expect(unmaskText(next, CONFIG).text).toBe(edit(edit(CONFIG, S.token, 'FAKE-typed'), `  relay_password: ${S.relay}\n`, ''));
  });

  it('a marker moved to another key, into a comment or out of one, used twice or invented is refused with its line', () => {
    const m = maskText(CONFIG).text;
    const beeper = markerAfter(m, '\nbeeper_token: '), relay = markerAfter(m, 'relay_password: '), commented = markerAfter(m, '# sandbox_oauth_token: ');
    const lineOf = (text, s) => text.split('\n').findIndex((l) => l.includes(s)) + 1;
    const cases = [
      [edit(m, 'user_name: "Fake Person"', `user_name: ${relay}`).replace(`relay_password: ${relay}`, 'relay_password: x'), 'user_name:'],
      [edit(m, relay, beeper), `relay_password: ${beeper}`],
      [edit(m, 'echo_priority: [kg]', 'echo_priority: [kg, <hidden 000000>]'), '000000'],
      [edit(m, `# sandbox_oauth_token: ${commented}`, `other_token: ${commented}`), 'other_token'],
      [edit(m, `beeper_token: ${beeper}`, `beeper_token: x\n# beeper_token: ${beeper}`), '# beeper_token'],
      [edit(m, `relay_password: ${relay}`, `relay_password: pre${relay}`), 'pre<hidden'],
    ];
    for (const [text, where] of cases) {
      let caught = null;
      try { unmaskText(text, CONFIG); } catch (e) { caught = e; }
      expect(caught?.status, where).toBe(400);
      expect(caught.line, where).toBe(lineOf(text, where));
      noSecret(caught.message);
    }
  });

  it('a list of maps is placed by name: a new entry above keeps each password, swapped names are refused', () => {
    const m = maskText(CONFIG).text;
    const added = edit(m, 'accounts:\n', 'accounts:\n  - name: zero\n    password: FAKE-zero\n');
    expect(unmaskText(added, CONFIG).text).toBe(edit(CONFIG, 'accounts:\n', 'accounts:\n  - name: zero\n    password: FAKE-zero\n'));
    const swapped = edit(edit(edit(m, '- name: one', '- name: tmp'), '- name: two', '- name: one'), '- name: tmp', '- name: two');
    expect(() => unmaskText(swapped, CONFIG)).toThrow(/not where it was/);
  });
});

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

async function node({ config = CONFIG, conversations = CONVERSATIONS, now } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-config-files-'));
  const files = { config: join(dir, 'config.yaml'), conversations: join(dir, 'conversations.yaml') };
  await writeFile(files.config, config, 'utf8');
  await writeFile(files.conversations, conversations, 'utf8');
  const running = YAML.parse(config.replace(/\r/g, ''));
  const lines = [], audits = [], seen = [];
  const edits = createConfigReturn({ files, stateFile: join(dir, 'state', 'config-edit.json'), log: (m) => lines.push(m) });
  const write = (s) => writeState(files.conversations, s);
  const port = await freeSafeHttpPort();
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const b = await startAppBridge({
    port, stateDir: dir, devices, node: () => ({ name: 'kg', version: '0' }), onIncoming: () => {}, onLog: (m) => lines.push(m),
    config: createAppConfig({ path: files.config, conversationsPath: files.conversations, writeState: write, edits, running: () => running, check: assertConfig, audit: async (d, p) => audits.push(p), log: (m) => lines.push(m), ...(now ? { now: () => now(files) } : {}) }),
  });
  live.push(async () => { await b.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
  let token = null;
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/app/${path}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const raw = await r.text();
    seen.push(raw);
    return { status: r.status, raw, body: raw ? JSON.parse(raw) : null, headers: r.headers };
  };
  const pair = async (code) => { token = (await call('POST', 'pair', { code, device: 'Pixel' })).body.token; };
  await pair(devices.issue('pixel').code);
  const get = async (name = 'config') => (await call('GET', `config/file?name=${name}`)).body;
  const put = (name, text, hash) => call('PUT', 'config/file', { name, text, hash });
  const on = (name = 'config') => readFile(files[name], 'utf8');
  const kept = async (name = 'config') => (await readdir(dir)).filter((f) => f.startsWith(`${name}.yaml.`)).sort();
  const clean = () => noSecret(...seen, lines.join('\n'), audits.join('\n'));
  return { dir, files, call, pair, devices, get, put, on, kept, clean, edits, write, lines, audits, setToken: (t) => { token = t; } };
}

describe('GET and PUT /app/config/file', () => {
  it('the whole file with markers; a save changes what was edited and nothing else, keeps the old, marks it for the start', async () => {
    const n = await node();
    const got = await n.get();
    expect(got).toMatchObject({ name: 'config', backups: [], pending: [], returned: null });
    noSecret(got.text);
    const r = await n.put('config', edit(got.text, 'who I am', 'me'), got.hash);
    expect(r.status).toBe(200);
    expect(await n.on()).toBe(edit(CONFIG, 'who I am', 'me'));
    expect(r.body.backups).toHaveLength(1);
    const [backup] = await n.kept();
    expect(await readFile(join(n.dir, backup), 'utf8')).toBe(CONFIG);
    const mark = JSON.parse(await readFile(join(n.dir, 'state', 'config-edit.json'), 'utf8')).files.config;
    expect(mark).toMatchObject({ hash: textHash(await n.on()), tries: 0, backup: join(n.dir, backup) });
    expect(n.audits).toEqual(['config.yaml saved']);
    n.clean();
  });

  it('CRLF stays CRLF, and a BOM stays', async () => {
    const crlf = `\uFEFF${CONFIG.replace(/\n/g, '\r\n')}`;
    const n = await node({ config: crlf });
    const got = await n.get();
    expect(got.text).not.toContain('\r');
    expect((await n.put('config', edit(got.text, 'who I am', 'me'), got.hash)).status).toBe(200);
    expect(await n.on()).toBe(edit(crlf, 'who I am', 'me'));
    n.clean();
  });

  it('a change that waits for a restart is said', async () => {
    const n = await node();
    const got = await n.get();
    const r = await n.put('config', edit(got.text, 'node_name: kg', 'node_name: nu').replace('echo_priority: [kg]', 'echo_priority: [nu]'), got.hash);
    expect(r.body.pending).toEqual(expect.arrayContaining(['node_name']));
  });

  it('a broken text is not saved: what and on which line', async () => {
    const n = await node();
    const got = await n.get();
    const lineOf = (text, s) => text.split('\n').findIndex((l) => l.includes(s)) + 1;
    const cases = [
      [`${got.text}node_name: again\n`, /same key twice/, 'node_name: again'],
      [edit(got.text, 'echo_priority: [kg]', 'echo_priority: [kg'), /not closed/, 'echo_priority'],
      [edit(got.text, '  egpt: { configuration: egpt }', '  egpt: { configuration: egpt, conversation_defaults: { access_level: sandbox, sandboxed: false } }'), /sandbox/, '  egpt: {'],
      [edit(got.text, 'node_name: kg', 'node_name: ""'), /no node_name/, 'node_name: ""'],
    ];
    for (const [text, why, at] of cases) {
      const r = await n.put('config', text, got.hash);
      expect(r.status, String(why)).toBe(400);
      expect(r.body.error).toMatch(why);
      if (at) expect(r.body.line).toBe(lineOf(text, at));
      else expect(r.body.line).toBeGreaterThan(0);
    }
    expect(await n.on()).toBe(CONFIG);
    expect(await n.kept()).toEqual([]);
    n.clean();
  });

  it('409 with the file of now when it changed since it was read; nothing is written', async () => {
    const n = await node();
    const got = await n.get();
    await writeFile(n.files.config, `${CONFIG}theme: dark\n`, 'utf8');
    const r = await n.put('config', edit(got.text, 'who I am', 'me'), got.hash);
    expect(r.status).toBe(409);
    expect(r.body.text).toContain('theme: dark');
    expect(r.body.hash).toBe(textHash(await n.on()));
    expect(await n.on()).toBe(`${CONFIG}theme: dark\n`);
    n.clean();
  });

  it('a write between the check and the replace wins, and the earlier mark stands', async () => {
    const theirs = `${CONFIG}theme: dark\n`;
    const n = await node({ now: (files) => { writeFileSync(files.config, theirs); return Date.UTC(2020, 0, 1); } });
    const got = await n.get();
    expect((await n.put('config', edit(got.text, 'who I am', 'me'), got.hash)).status).toBe(409);
    expect(await n.on()).toBe(theirs);
    expect((await n.kept()).filter((f) => f.includes('tmp'))).toEqual([]);
    expect(n.edits.marked()).toEqual([]);
    n.clean();
  });

  it('a save of conversations.yaml takes its turn with the spine\'s writes: theirs is not lost, ours is refused', async () => {
    const n = await node();
    const got = await n.get('conversations');
    noSecret(got.text);
    let release;
    const held = new Promise((r) => { release = r; });
    const theirs = mutateState(n.write, async () => {
      const state = await readState(n.files.conversations);
      await held;
      state.contacts.whatsapp['!fake:example.org'].public_commands = ['send'];
      await n.write(state);
    });
    const ours = n.put('conversations', edit(got.text, 'home_dir: /c/Users/user', 'home_dir: /c/Users/other'), got.hash);
    release();
    await theirs;
    const r = await ours;
    expect(r.status).toBe(409);
    expect(await n.on('conversations')).toContain('public_commands');
    const again = await n.put('conversations', edit(r.body.text, 'home_dir: /c/Users/user', 'home_dir: /c/Users/other'), r.body.hash);
    expect(again.status).toBe(200);
    const text = await n.on('conversations');
    expect(text).toContain('home_dir: /c/Users/other');
    expect(text).toContain(S.chat);
    expect((await readState(n.files.conversations)).contacts.whatsapp['!fake:example.org'].home_dir).toBe('/c/Users/other');
    n.clean();
  });

  it('a conversations.yaml the spine could not work with is refused, by line', async () => {
    const n = await node();
    const got = await n.get('conversations');
    const cases = [
      ['', /contacts/],
      ['contacts: 3\n', /contacts/],
      [edit(got.text, '      conversation_path: .egpt/conversations/whatsapp/Fake Group\n', ''), /conversation_path/],
      ['contacts:\n  "a/b": {}\n', /surface/],
      [`${got.text}    "!x:example.org": 3\n`, /block of settings/],
    ];
    for (const [text, why] of cases) {
      const r = await n.put('conversations', text, got.hash);
      expect(r.status, String(why)).toBe(400);
      expect(r.body.error).toMatch(why);
      expect(r.body.line).toBeGreaterThan(0);
    }
    expect(await n.on('conversations')).toBe(CONVERSATIONS);
    n.clean();
  });

  it('the versions are listed, viewed with markers and restored, the present one kept; only fixed names and ids', async () => {
    let t = Date.UTC(2020, 0, 1);
    const n = await node({ now: () => (t += 1000) });
    let got = await n.get();
    await n.put('config', edit(got.text, 'who I am', 'me'), got.hash);
    got = await n.get();
    const [{ id, at }] = got.backups;
    expect(at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);   // the node's local time
    const old = (await n.call('GET', `config/file?name=config&version=${id}`)).body;
    expect(old.text).toContain('who I am');
    const r = await n.call('POST', 'config/file/restore', { name: 'config', id, hash: got.hash });
    expect(r.status).toBe(200);
    expect(await n.on()).toBe(CONFIG);
    expect(r.body.backups).toHaveLength(2);
    expect((await n.call('POST', 'config/file/restore', { name: 'config', id, hash: got.hash })).status).toBe(409);
    for (const bad of ['name=../config', 'name=/etc/passwd', 'name=toString', 'name=config&version=..%2F..', 'name=config&version=19990101T000000']) expect((await n.call('GET', `config/file?${bad}`)).status, bad).toBe(404);
    expect((await n.call('POST', 'config/file/restore', { name: 'config', id: '../x', hash: r.body.hash })).status).toBe(400);
    n.clean();
  });

  it('only ten versions stay, and the one a pending edit would go back to is among them', async () => {
    let t = Date.UTC(2020, 0, 1);
    const n = await node({ now: () => (t += 1000) });
    for (let i = 0; i < 12; i++) {
      const got = await n.get();
      expect((await n.put('config', `${got.text}k${i}: 1\n`, got.hash)).status).toBe(200);
    }
    expect((await n.kept()).length).toBe(10);
    n.clean();
  });

  it('a file on the node that does not parse: no text leaves, its line is said, and a version can be restored', async () => {
    const n = await node();
    let got = await n.get();
    await n.put('config', edit(got.text, 'who I am', 'me'), got.hash);
    await writeFile(n.files.config, `node_name: kg\nbeeper_token: ${S.token}: [\n`, 'utf8');
    got = await n.get();
    expect(got).toMatchObject({ text: null, broken: { line: 2 } });
    expect((await n.put('config', 'node_name: kg\n', got.hash)).status).toBe(400);
    const r = await n.call('POST', 'config/file/restore', { name: 'config', id: got.backups[0].id, hash: got.hash });
    expect(r.status).toBe(200);
    expect(await n.on()).toBe(CONFIG);
    n.clean();
  });

  it('a settings-page write carries the mark of a text not yet tried', async () => {
    const n = await node();
    const got = await n.get();
    await n.put('config', edit(got.text, 'who I am', 'me'), got.hash);
    expect((await n.call('PUT', 'config', { path: 'echo', value: false, was: null })).status).toBe(200);
    const mark = JSON.parse(await readFile(join(n.dir, 'state', 'config-edit.json'), 'utf8')).files.config;
    expect(mark.hash).toBe(textHash(await n.on()));
  });

  it('an operator device\'s alone, and a write by cookie needs the header', async () => {
    const n = await node();
    const got = await n.get();
    const s = await n.call('POST', 'ui/session');
    const cookie = s.headers.get('set-cookie').split(';')[0];
    n.setToken(null);
    expect((await n.call('GET', 'config/file?name=config')).status).toBe(401);
    expect((await n.call('PUT', 'config/file', { name: 'config', text: got.text, hash: got.hash }, { Cookie: cookie })).status).toBe(403);
    expect((await n.call('POST', 'config/file/restore', { name: 'config', id: 'x', hash: got.hash }, { Cookie: cookie })).status).toBe(403);
    await n.pair(n.devices.issue(null, { guest: 'Maria' }).code);
    expect((await n.call('GET', 'config/file?name=config')).status).toBe(403);
    expect((await n.put('config', got.text, got.hash)).status).toBe(403);
    expect((await n.call('POST', 'config/file/restore', { name: 'config', id: 'x', hash: got.hash })).status).toBe(403);
    expect(await n.on()).toBe(CONFIG);
  });
});
