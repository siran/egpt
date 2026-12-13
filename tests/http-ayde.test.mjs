// http-ayde.test.mjs — /ayde: the Contoso team's read-only browser of EGPT_HOME on the chatbox limb
// (limbs.http.ayde). HTTP Basic against secrets/ayde.users, each user with a level: team < devs < admin
// < root. Below root a user reads only the scope's conversations (limbs.http.ayde.scope: chat ids, their
// folders by conversations.yaml); a path above the user's level, or outside the scope, is 401 in that
// level's realm; nothing outside EGPT_HOME, nothing written but the audit.
import { describe, it, expect, afterEach, beforeEach, beforeAll } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink, utimes, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHttpBridge } from '../src/bridges/http.mjs';
import { userLine, LEVELS, levelOf } from '../src/bridges/http-ayde.mjs';
import { readState } from '../src/conversations-state.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { setRoomNode } from '../src/room-core.mjs';
setRoomNode('kg');   // this node's file names (boot sets it from node_name)

const USERS = { tina: 'team', dev: 'devs', ada: 'admin', rob: 'root' };
const pw = (user) => `${user}-password-1`;
const basic = (user, pass = pw(user)) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const realm = (level) => `Basic realm="ayde ${level}", charset="UTF-8"`;
const rank = (level) => LEVELS.indexOf(level);
let USERS_TEXT;
beforeAll(async () => { USERS_TEXT = (await Promise.all(Object.entries(USERS).map(([u, l]) => userLine(u, l, pw(u))))).join('\n'); });

const SECRETS = ['dummy-beeper-token-AAAA1111', 'dummy-shell-token-BBBB2222', 'dummy-flow-token-CCCC3333', 'dummy-quoted-token-DDDD4444',
  'dummy-block-token-EEEE5555', 'second-line-FFFF6666', 'dummy-list-key-GGGG7777', 'dummy-list-key-HHHH8888', 'dummy-anchored-IIII9999',
  'dummy-commented-JJJJ0000', 'dummy-json-key-KKKK1111', 'dummy-json-hash-LLLL2222', 'dummy-readonly-token-MMMM3333'];
const CONFIG = `# eGPT node config
node_name: EDW            # the node
beeper_token: "dummy-beeper-token-AAAA1111"
shell:
  token: dummy-shell-token-BBBB2222
limbs:
  beeper:
    main: { account: x@example.com, token: "dummy-flow-token-CCCC3333" }
transcription_service:
  server: { token: 'dummy-quoted-token-DDDD4444' }
sandbox_oauth_token: |
  dummy-block-token-EEEE5555
  second-line-FFFF6666
api_keys:
  - dummy-list-key-GGGG7777
  - dummy-list-key-HHHH8888
anchored: &tok dummy-anchored-IIII9999
password: *tok
# old_token: dummy-commented-JJJJ0000
user_name: John
`;
const TELEGRAM = '123456789:dummy-telegram-token-not-a-secret';

const A = 'acme-00000000000000a1', B = 'acme-00000000000000b2', C = 'acme-00000000000000c3', D = 'zeta-00000000000000d4';
// Telegram: the Contoso group (its /split fork in its folder), a topic in a folder of its own, and an
// unscoped group whose folder is only named like Contoso's.
const TG = 'tg:-1000000000101', OTHER = 'tg:-1009999999999';
const G = 'contoso-2610010101', T = 'contoso-soporte-2610020202', U = 'contoso-marketer-2610030303';
const SCOPE = ['http:acme-', TG];
const httpRows = [A, B, C, D].map((id) => `    "http:${id}":
      conversation_path: .egpt/conversations/http/${id}`).join('\n');
const registry = ({ g = G } = {}) => `contacts:
  http:
${httpRows}
  telegram:
    "${TG}": # Contoso
      conversation_path: .egpt/conversations/telegram/${g}
    "${TG}/42": # SI+Contoso-an
      conversation_path: .egpt/conversations/telegram/${g}
      parent_chat: "${TG}"
      transcript: SI+Contoso-an
    "${TG}/7": # Soporte
      conversation_path: .egpt/conversations/telegram/${T}
    "${OTHER}": # Marketer?
      conversation_path: .egpt/conversations/telegram/${U}
  whatsapp:
    "58000@s.whatsapp.net": # Familia
      conversation_path: .egpt/conversations/whatsapp/familia
`;
let home, outside;
const at = (...p) => join(home, ...p);
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'egpt-ayde-'));
  outside = await mkdtemp(join(tmpdir(), 'egpt-ayde-outside-'));
  await writeFile(join(outside, 'secret.txt'), 'outside EGPT_HOME', 'utf8');
  const put = async (path, text) => { await mkdir(join(at(path), '..'), { recursive: true }); await writeFile(at(path), text); };
  await put('config/config.yaml', CONFIG);
  await put('config/agents/ed.json', JSON.stringify({ name: 'ed', apiKey: 'dummy-json-key-KKKK1111', nested: { hash: 'dummy-json-hash-LLLL2222' }, model: 'opus' }, null, 2));
  await put('config.readonly.yaml', 'beeper_token: dummy-readonly-token-MMMM3333\n');
  await put('state/alive.txt', 'alive\n');
  await put('secrets/telegram-main.token', `${TELEGRAM}\n`);
  await put('chrome/profiles/brain/Default/Cookies', 'sqlite');
  const conv = async (id, card, files, t) => {
    const dir = `conversations/http/${id}`;
    if (card) {
      await put(`${dir}/desktop/user.json`, JSON.stringify(card));
      await utimes(at(dir, 'desktop', 'user.json'), new Date(t), new Date(t));
    }
    for (const [f, text] of Object.entries(files)) await put(`${dir}/${f}`, text);
    await put(`${dir}/transcript.kg.md`, `transcript of ${id}\n`);
    await utimes(at(dir, 'transcript.kg.md'), new Date(t), new Date(t));
  };
  await conv(A, { abrin: 'IEV', user_type: 'R', short_name: 'María López', username: 'mlopez' },
    { 'gavetas/notas.md': 'notas de María\n', 'gavetas/foto.bin': Buffer.from([0x89, 0x50, 0, 1, 2, 0]), '.secrets/db.env': 'PGUSER=dummy\n', '.ssh/id_rsa': 'dummy private key\n', '.tools/run.sh': 'echo dev tool\n' }, '2026-10-26T10:00:00Z');
  await conv(B, { abrin: 'IEV', user_type: 'R', short_name: 'María López', username: 'mlopez' }, {}, '2026-10-20T10:00:00Z');
  await conv(C, { abrin: 'CSJ', user_type: 'P', short_name: 'Juan Pérez', username: 'jperez' }, {}, '2026-10-25T10:00:00Z');
  await conv(D, null, {}, '2026-10-24T10:00:00Z');
  await put('conversations/whatsapp/familia/transcript.kg.md', 'familia\n');
  await put('conversations/whatsapp/familia/.notes.md', 'hidden notes\n');
  await put(`conversations/telegram/${G}/transcript.kg.md`, 'Contoso\n');
  await put(`conversations/telegram/${G}/transcript-SI+Contoso-an.kg.md`, 'the fork\n');
  await put(`conversations/telegram/${G}/.notes.md`, 'hidden notes\n');
  await put(`conversations/telegram/${T}/transcript.kg.md`, 'Soporte\n');
  await put(`conversations/telegram/${U}/transcript.kg.md`, 'not Contoso\n');
  await put('config/conversations.yaml', registry());
});

const live = [];
afterEach(async () => {
  while (live.length) await live.pop()();
  await rm(home, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

// user: one of USERS (its right password), a "Basic …" header, or null for none.
async function limb({ ayde = { on: true, scope: SCOPE }, users = () => USERS_TEXT, ...opts } = {}) {
  const port = await freeSafeHttpPort();
  const lines = [];
  const b = await startHttpBridge({
    port, clients: { acme: { being: 'ed' } }, ayde, aydeRoot: home, aydeUsers: () => users?.() ?? null,
    aydeRegistry: () => readState(at('config', 'conversations.yaml')), onLog: (m) => lines.push(m), ...opts,
  });
  live.push(() => b.stop());
  const root = `http://127.0.0.1:${port}`;
  const base = `${root}/ayde/`;
  const auth = (user) => (user ? { Authorization: user.startsWith('Basic ') ? user : basic(user) } : {});
  const api = (sub, params = {}, user = 'rob', init = {}) => fetch(`${base}${sub}?${new URLSearchParams(params)}`, { ...init, headers: { ...auth(user), ...init.headers } });
  const get = async (sub, params, user, init) => {
    const r = await api(sub, params, user, init);
    return { status: r.status, realm: r.headers.get('www-authenticate'), body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() };
  };
  const page = (user, init = {}) => fetch(base, { ...init, headers: { ...auth(user), ...init.headers } });
  return { root, base, api, get, page, lines };
}

describe('limbs.http.ayde — the levels', () => {
  it('levelOf: inside a scoped folder a .secrets segment is root, another dot segment (.ssh too) devs, the rest team; outside every scoped folder root', () => {
    const homes = [['conversations', 'http', A], ['conversations', 'telegram', G]];
    const of = (p) => levelOf(p.split('/').filter(Boolean), homes);
    expect(of(`conversations/http/${A}/.secrets/y`)).toBe('root');
    expect(of(`conversations/http/${A}/.secrets`)).toBe('root');
    expect(of(`conversations/http/${A}/secrets/wifi`)).toBe('root');   // the group's secrets (http-secrets.mjs) are served by the page only
    expect(of(`conversations/http/${A}/files/secrets`)).toBe('team');
    expect(of(`conversations/http/${A}/sub/.secrets`)).toBe('root');
    expect(of(`conversations/telegram/${G}/.ssh/id_ed25519`)).toBe('devs');
    expect(of(`conversations/http/${A}/.tools/a`)).toBe('devs');
    expect(of(`conversations/http/${A}/.secrets.bak/a`)).toBe('devs');
    expect(of(`conversations/telegram/${G}/.notes.md`)).toBe('devs');
    expect(of(`conversations/telegram/${G}/transcript.kg.md`)).toBe('team');
    expect(of(`conversations/http/${A}`)).toBe('team');
    expect(of(`conversations/http/${A}/gavetas/notas.md`)).toBe('team');
    for (const p of [`conversations/http/${D}/transcript.kg.md`, `conversations/http/${A}x`, 'conversations/http', 'conversations', '', 'config/x.yaml', 'state/x', 'secrets/x', 'chrome/x']) {
      expect(of(p), p).toBe('root');
    }
    expect(levelOf(['conversations', 'http', A], [])).toBe('root');
  });

  it('each level reads its paths and the lower levels\' paths; above it or outside the scope: 401 in the realm of the level it needs', async () => {
    const { get } = await limb();
    const cases = [
      ['tree', `conversations/http/${A}`, 'team'], ['file', `conversations/http/${A}/gavetas/notas.md`, 'team'],
      ['tree', `conversations/telegram/${G}`, 'team'], ['file', `conversations/telegram/${G}/transcript-SI+Contoso-an.kg.md`, 'team'],
      ['file', `conversations/telegram/${T}/transcript.kg.md`, 'team'],
      ['tree', `conversations/http/${A}/.tools`, 'devs'], ['file', `conversations/http/${A}/.tools/run.sh`, 'devs'],
      ['tree', `conversations/http/${A}/.ssh`, 'devs'], ['file', `conversations/http/${A}/.ssh/id_rsa`, 'devs'],
      ['file', `conversations/telegram/${G}/.notes.md`, 'devs'],
      ['tree', `conversations/http/${A}/.secrets`, 'root'], ['file', `conversations/http/${A}/.secrets/db.env`, 'root'],
      ['tree', `conversations/http/${D}`, 'root'], ['file', `conversations/http/${D}/transcript.kg.md`, 'root'],
      ['tree', `conversations/telegram/${U}`, 'root'], ['file', 'conversations/whatsapp/familia/transcript.kg.md', 'root'],
      ['tree', 'conversations', 'root'], ['tree', 'conversations/http', 'root'], ['tree', '', 'root'],
      ['tree', 'config', 'root'], ['file', 'config/config.yaml', 'root'], ['file', 'config.readonly.yaml', 'root'], ['file', 'state/alive.txt', 'root'],
      ['tree', 'secrets', 'root'], ['file', 'secrets/telegram-main.token', 'root'],
      ['tree', 'chrome', 'root'], ['file', 'chrome/profiles/brain/Default/Cookies', 'root'],
    ];
    for (const [user, level] of Object.entries(USERS)) {
      for (const [call, p, need] of cases) {
        const r = await get(call, { p }, user);
        const what = `${user} (${level}) ${call} ${p}`;
        if (rank(level) >= rank(need)) expect(r.status, what).toBe(200);
        else {
          expect(r.status, what).toBe(401);
          expect(r.realm, what).toBe(realm(need));
          expect(r.body.message, what).toMatch(new RegExp(`needs the ${need} level`));
        }
      }
    }
  }, 60_000);

  it('below root the top is the scope: each folder by name with the chat ids it serves (the fork in its parent\'s, every acme- session); never conversations/ nor an unscoped name', async () => {
    const { get, lines } = await limb();
    for (const user of ['tina', 'dev', 'ada']) {
      const r = await get('tree', {}, user);
      expect(r.body, user).toMatchObject({ user, level: USERS[user], path: '', scope: true });
      expect(r.body.entries.map((e) => [e.name, e.path, e.chats, e.dir, e.level]), user).toEqual([
        [A, `conversations/http/${A}`, [`http:${A}`], true, 'team'],
        [B, `conversations/http/${B}`, [`http:${B}`], true, 'team'],
        [C, `conversations/http/${C}`, [`http:${C}`], true, 'team'],
        [G, `conversations/telegram/${G}`, [TG, `${TG}/42`], true, 'team'],
        [T, `conversations/telegram/${T}`, [`${TG}/7`], true, 'team'],
      ]);
      const text = JSON.stringify(r.body);
      for (const hidden of [D, U, OTHER, 'familia', 'whatsapp']) expect(text, `${user} ${hidden}`).not.toContain(hidden);
      for (const p of ['conversations', 'conversations/http', 'conversations/telegram']) {
        const up = await get('tree', { p }, user);
        expect(up.realm, `${user} ${p}`).toBe(realm('root'));
        expect(JSON.stringify(up.body), `${user} ${p}`).not.toMatch(/zeta|marketer|familia/);
      }
    }
    expect(lines.some((l) => /scope is empty/.test(l))).toBe(false);
    const top = (await get('tree', {}, 'rob')).body;
    expect(top).toMatchObject({ path: '', level: 'root' });
    expect(top.scope).toBeUndefined();
    expect(top.entries.map((e) => e.name)).toEqual(expect.arrayContaining(['config', 'conversations', 'secrets', 'state']));
    expect((await get('tree', { p: 'conversations/telegram' }, 'rob')).body.entries.map((e) => e.name)).toEqual([G, U, T]);
  });

  it('team never sees a dot entry; devs and admin do; root lists EGPT_HOME', async () => {
    const { get } = await limb();
    const names = async (user, p) => (await get('tree', { p }, user)).body.entries.map((e) => e.name);
    expect(await names('tina', `conversations/http/${A}`)).toEqual(['admin-access.kg.log', 'desktop', 'gavetas', 'transcript.kg.md']);
    for (const user of ['dev', 'ada']) expect(await names(user, `conversations/http/${A}`), user).toEqual(['.secrets', '.ssh', '.tools', 'admin-access.kg.log', 'desktop', 'gavetas', 'transcript.kg.md']);
    expect(await names('tina', `conversations/telegram/${G}`)).toEqual(['admin-access.kg.log', 'transcript-SI+Contoso-an.kg.md', 'transcript.kg.md']);
    expect(await names('ada', `conversations/telegram/${G}`)).toEqual(['.notes.md', 'admin-access.kg.log', 'transcript-SI+Contoso-an.kg.md', 'transcript.kg.md']);
    const top = (await get('tree', { p: '' }, 'rob')).body;
    expect(top).toMatchObject({ user: 'rob', level: 'root', path: '' });
    expect(top.entries.find((e) => e.name === 'secrets')).toMatchObject({ dir: true, level: 'root' });
    expect(top.entries.find((e) => e.name === 'conversations')).toMatchObject({ dir: true, level: 'root' });
    const levels = Object.fromEntries((await get('tree', { p: 'conversations/http' }, 'rob')).body.entries.map((e) => [e.name, e.level]));
    expect(levels).toEqual({ [A]: 'team', [B]: 'team', [C]: 'team', [D]: 'root' });
  });

  it('a conversation\'s .secrets/ is root\'s: below root, 401 in the root realm by its path, by a link into it, or as a download; devs sees it listed as root', async () => {
    await symlink(at('conversations', 'http', A, '.secrets'), at('conversations', 'telegram', G, 'llaves'), 'junction');
    const { get, api } = await limb();
    const sec = `conversations/http/${A}/.secrets`, link = `conversations/telegram/${G}/llaves`;
    for (const user of ['tina', 'dev', 'ada']) {
      for (const [call, p] of [['tree', sec], ['file', `${sec}/db.env`], ['tree', link], ['file', `${link}/db.env`]]) {
        const r = await get(call, { p }, user);
        expect(r.status, `${user} ${call} ${p}`).toBe(401);
        expect(r.realm, `${user} ${call} ${p}`).toBe(realm('root'));
      }
      const dl = await api('file', { p: `${link}/db.env`, download: '1' }, user);
      expect(dl.status, user).toBe(401);
      expect(await dl.text(), user).not.toContain('PGUSER');
    }
    expect((await get('file', { p: `${link}/db.env` }, 'rob')).body).toMatchObject({ path: `${sec}/db.env`, text: 'PGUSER=dummy\n' });
    expect((await get('file', { p: `conversations/http/${A}/.ssh/id_rsa` }, 'dev')).body.text).toBe('dummy private key\n');
    const levels = Object.fromEntries((await get('tree', { p: `conversations/http/${A}` }, 'dev')).body.entries.map((e) => [e.name, e.level]));
    expect(levels).toMatchObject({ '.secrets': 'root', '.ssh': 'devs', '.tools': 'devs', gavetas: 'team', 'transcript.kg.md': 'team' });
  });

  it('a conversation\'s .credentials/ (the being\'s scoped temporary DB login) is devs\' and above; its .secrets/ stays root\'s', async () => {
    await mkdir(at('conversations', 'http', A, '.credentials'), { recursive: true });
    await writeFile(at('conversations', 'http', A, '.credentials', 'db.env'), 'PGUSER=scoped_tmp\n');
    const { get, api } = await limb();
    const cred = `conversations/http/${A}/.credentials`, sec = `conversations/http/${A}/.secrets`;
    expect(levelOf(`${cred}/db.env`.split('/'), [['conversations', 'http', A]])).toBe('devs');
    for (const [call, p] of [['tree', cred], ['file', `${cred}/db.env`]]) {
      const r = await get(call, { p }, 'tina');
      expect(r.status, `${call} ${p}`).toBe(401);
      expect(r.realm, `${call} ${p}`).toBe(realm('devs'));
      expect(JSON.stringify(r.body)).not.toContain('scoped_tmp');
    }
    const dl = await api('file', { p: `${cred}/db.env`, download: '1' }, 'tina');
    expect(dl.status).toBe(401);
    expect(await dl.text()).not.toContain('scoped_tmp');
    expect((await get('tree', { p: `conversations/http/${A}` }, 'tina')).body.entries.map((e) => e.name)).not.toContain('.credentials');
    for (const user of ['dev', 'ada', 'rob']) {
      expect((await get('tree', { p: `conversations/http/${A}` }, user)).body.entries.find((e) => e.name === '.credentials'), user).toMatchObject({ dir: true, level: 'devs' });
      expect((await get('tree', { p: cred }, user)).body.entries.map((e) => e.name), user).toEqual(['db.env']);
      expect((await get('file', { p: `${cred}/db.env` }, user)).body.text, user).toBe('PGUSER=scoped_tmp\n');
    }
    for (const user of ['tina', 'dev', 'ada']) {
      for (const [call, p] of [['tree', sec], ['file', `${sec}/db.env`]]) expect((await get(call, { p }, user)).realm, `${user} ${call} ${p}`).toBe(realm('root'));
    }
    expect((await get('file', { p: `${sec}/db.env` }, 'rob')).body.text).toBe('PGUSER=dummy\n');
  });

  it('config, state and the rest of EGPT_HOME are root\'s: below root 401 in the root realm, nothing of them in the answer or a download; root reads them as they are', async () => {
    const { get, api } = await limb();
    for (const user of ['tina', 'dev', 'ada']) {
      for (const p of ['config/config.yaml', 'config/agents/ed.json', 'config.readonly.yaml', 'state/alive.txt']) {
        const r = await get('file', { p }, user);
        expect(r.status, `${user} ${p}`).toBe(401);
        expect(r.realm, `${user} ${p}`).toBe(realm('root'));
        const dl = await api('file', { p, download: '1' }, user);
        expect(dl.status, `${user} ${p}`).toBe(401);
        const text = `${JSON.stringify(r.body)}${await dl.text()}`;
        for (const s of SECRETS) expect(text, `${user} ${p}`).not.toContain(s);
      }
    }
    expect((await get('file', { p: 'config/config.yaml' }, 'rob')).body).toEqual({ path: 'config/config.yaml', size: Buffer.byteLength(CONFIG), text: CONFIG, truncated: false });
    expect(JSON.parse((await get('file', { p: 'config/agents/ed.json' }, 'rob')).body.text).apiKey).toBe('dummy-json-key-KKKK1111');
    expect(await (await api('file', { p: 'config.readonly.yaml', download: '1' }, 'rob')).text()).toBe('beeper_token: dummy-readonly-token-MMMM3333\n');
  });

  it('root reads secrets/ as it is', async () => {
    const { get, api } = await limb();
    expect((await get('file', { p: 'secrets/telegram-main.token' }, 'rob')).body.text).toBe(`${TELEGRAM}\n`);
    expect(await (await api('file', { p: 'secrets/telegram-main.token', download: '1' }, 'rob')).text()).toBe(`${TELEGRAM}\n`);
    expect((await get('tree', { p: 'secrets' }, 'rob')).body.entries.map((e) => e.name)).toEqual(['telegram-main.token']);
  });
});

describe('limbs.http.ayde — the scope', () => {
  it('no scope (the default) or an empty one: a boot line; below root nothing, an empty list, every conversation root\'s; root reads all', async () => {
    for (const ayde of [{ on: true }, { on: true, scope: [] }]) {
      const { get, lines } = await limb({ ayde });
      expect(lines).toContain('ayde: limbs.http.ayde.scope is empty — below root, nobody sees a conversation');
      for (const user of ['tina', 'dev', 'ada']) {
        expect((await get('tree', {}, user)).body, user).toMatchObject({ path: '', scope: true, sections: [], entries: [] });
        for (const p of [`conversations/http/${A}`, `conversations/telegram/${G}`]) expect((await get('tree', { p }, user)).realm, `${user} ${p}`).toBe(realm('root'));
      }
      expect((await get('tree', { scope: '1' }, 'rob')).body).toMatchObject({ scope: true, sections: [], entries: [] });
      expect((await get('tree', { p: `conversations/http/${A}` }, 'rob')).status).toBe(200);
    }
  });

  it('a scope entry covers its chat id and that chat\'s topics (<id>/<n>); one ending in "-" is a prefix; anything else that id only', async () => {
    const { get } = await limb({ ayde: { on: true, scope: [`${TG}/7`, 'tg:-100000000010', `http:${C}`, 'http:zeta', 'http:acme-00000000000000b'] } });
    expect((await get('tree', {}, 'tina')).body.entries.map((e) => [e.name, e.chats])).toEqual([[C, [`http:${C}`]], [T, [`${TG}/7`]]]);
    expect((await get('tree', { p: `conversations/telegram/${G}` }, 'tina')).realm).toBe(realm('root'));
    expect((await get('tree', { p: `conversations/http/${B}` }, 'tina')).realm).toBe(realm('root'));
  });

  it('by chat id, never by folder name: a renamed folder keeps its access, a folder named like a scoped one has none', async () => {
    const { get } = await limb();
    expect((await get('file', { p: `conversations/telegram/${G}/transcript.kg.md` }, 'tina')).body.text).toBe('Contoso\n');
    const R = 'renamed-2610010101';
    await rename(at('conversations', 'telegram', G), at('conversations', 'telegram', R));
    await writeFile(at('config', 'conversations.yaml'), registry({ g: R }));
    const top = (await get('tree', {}, 'tina')).body.entries;
    expect(top.find((e) => e.name === R)).toMatchObject({ path: `conversations/telegram/${R}`, chats: [TG, `${TG}/42`] });
    expect(top.map((e) => e.name)).not.toContain(G);
    expect((await get('file', { p: `conversations/telegram/${R}/transcript.kg.md` }, 'tina')).body.text).toBe('Contoso\n');
    expect((await get('tree', { p: `conversations/telegram/${G}` }, 'tina')).realm).toBe(realm('root'));
    expect((await get('tree', { p: `conversations/telegram/${U}` }, 'tina')).realm).toBe(realm('root'));
  });
});

// The page's one list (tree?scope=1; below root also tree with no p): a section per chatbox client, then
// the Telegram groups, then the rest; each row a person or a group, not an id.
describe('limbs.http.ayde — the conversation list', () => {
  const E = 'acme-00000000000000e5';   // an anonymous acme session
  const withE = () => registry().replace('  telegram:\n', `    "http:${E}":\n      conversation_path: .egpt/conversations/http/${E}\n  telegram:\n`);
  const transcript = (id, ...lines) => `---\nname: ${id}\nsurface: http\nslug: ${id}\n---\n\n${lines.join('\n\n')}\n\n`;
  const said = (who, id, hhmm, n, text) => `${who}@[${id}].http (${hhmm}) #${n}: ${text}`;
  // a session's history (state/http-messages/<sid>.json), kept by the limb because http-sessions.json lists it
  const history = async (sessions, logs) => {
    await mkdir(at('state', 'http-messages'), { recursive: true });
    await writeFile(at('state', 'http-sessions.json'), JSON.stringify(Object.fromEntries(Object.entries(sessions).map(([sid, client]) => [sid, { client, lastAt: Date.now() }]))));
    for (const [sid, log] of Object.entries(logs)) await writeFile(at('state', 'http-messages', `${sid}.json`), JSON.stringify(log));
  };
  const visitor = (text, seq) => ({ id: String(seq), from: 'visitor', text, done: true, seq });
  const being = (text, seq) => ({ id: String(seq), from: 'being', text, done: true, seq });

  it('one section per kind in the scope, in order: each chatbox client (limbs.http.clients\' order), Telegram, Other; entries by path with section, label, kind, title, last', async () => {
    const clients = { zeta: { being: 'ed', label: 'Zeta — support' }, acme: { being: 'ed', title: 'Acme chat' }, beta: { being: 'ed' } };
    const { get } = await limb({ clients, ayde: { on: true, scope: ['http:acme-', 'http:zeta-', 'http:beta-', TG, '58000@s.whatsapp.net'] } });
    const b = (await get('tree', {}, 'tina')).body;
    expect(b).toMatchObject({ user: 'tina', level: 'team', path: '', scope: true });
    expect(b.sections).toEqual([
      { id: 'chatbox:zeta', kind: 'chatbox', label: 'Zeta — support' },
      { id: 'chatbox:acme', kind: 'chatbox', label: 'Acme chat' },
      { id: 'chatbox:beta', kind: 'chatbox', label: 'beta' },
      { id: 'telegram', kind: 'telegram', label: 'Team groups (Telegram)' },
      { id: 'other', kind: 'other', label: 'Other' },
    ]);
    expect(b.entries.map((e) => [e.path, e.section, e.label, e.kind, e.title])).toEqual([
      [`conversations/http/${A}`, 'chatbox:acme', 'Acme chat', 'chatbox', 'María López'],
      [`conversations/http/${B}`, 'chatbox:acme', 'Acme chat', 'chatbox', 'María López'],
      [`conversations/http/${C}`, 'chatbox:acme', 'Acme chat', 'chatbox', 'Juan Pérez'],
      [`conversations/http/${D}`, 'chatbox:zeta', 'Zeta — support', 'chatbox', 'Visitor'],
      [`conversations/telegram/${G}`, 'telegram', 'Team groups (Telegram)', 'telegram', 'Contoso'],
      [`conversations/telegram/${T}`, 'telegram', 'Team groups (Telegram)', 'telegram', 'Soporte'],
      ['conversations/whatsapp/familia', 'other', 'Other', 'other', 'Familia'],
    ]);
    expect(b.entries.find((e) => e.name === A).last).toBe(Date.parse('2026-10-26T10:00:00Z'));
    expect(b.entries.find((e) => e.name === G).chats).toEqual([TG, `${TG}/42`]);
  });

  it('a client section\'s label: its label, else its title, else its name; a client in the scope with no session yet: an empty section; a session of an unconfigured client: its name, last', async () => {
    const clients = { acme: { being: 'ed', title: 'Acme chat', label: 'Acme — website' }, beta: { being: 'ed', title: 'Beta', label: ' ' }, gamma: { being: 'ed' } };
    const { get } = await limb({ clients, ayde: { on: true, scope: ['http:zeta-', 'http:acme-', 'http:beta-', 'http:gamma-00000000000000ff', 'http:delta'] } });
    const b = (await get('tree', {}, 'ada')).body;
    expect(b.sections.map((s) => [s.id, s.label])).toEqual([['chatbox:acme', 'Acme — website'], ['chatbox:beta', 'Beta'], ['chatbox:gamma', 'gamma'], ['chatbox:zeta', 'zeta']]);
    expect(b.entries.filter((e) => e.section === 'chatbox:beta')).toEqual([]);
  });

  it('a Telegram row\'s title: its chat\'s name in conversations.yaml (never a /split fork\'s), else the folder\'s without its -<datestamp>', async () => {
    await writeFile(at('config', 'conversations.yaml'), registry().replace(' # Soporte', '').replace(' # Contoso\n', '\n'));
    const { get } = await limb();
    const titles = Object.fromEntries((await get('tree', {}, 'tina')).body.entries.filter((e) => e.kind === 'telegram').map((e) => [e.name, e.title]));
    expect(titles).toEqual({ [G]: 'contoso', [T]: 'contoso-soporte' });
  });

  it('a signed session\'s row: its desktop/user.json (short_name, username, school, user type), no preview', async () => {
    await writeFile(at('conversations', 'http', C, 'desktop', 'user.json'), JSON.stringify({ abrin: 'CSJ', user_type: 'P', short_name: '', username: 'jperez', verified_at: '2026-10-25T10:00:00Z', token: 'never' }));
    const { get } = await limb();
    const rows = Object.fromEntries((await get('tree', {}, 'tina')).body.entries.map((e) => [e.name, e]));
    expect(rows[A]).toMatchObject({ kind: 'chatbox', title: 'María López', card: { abrin: 'IEV', user_type: 'R', short_name: 'María López', username: 'mlopez' }, preview: null });
    expect(rows[C]).toMatchObject({ title: 'jperez', card: { abrin: 'CSJ', user_type: 'P', short_name: '', username: 'jperez' }, preview: null });
    expect(JSON.stringify(rows[C])).not.toMatch(/never|verified_at/);
  });

  it('an anonymous row: "Visitor" and its first visitor line, one line, clipped at 80, text as it is (the page shows it as text): from its history, else its transcript; never logged', async () => {
    await writeFile(at('config', 'conversations.yaml'), withE());
    await mkdir(at('conversations', 'http', E), { recursive: true });
    await writeFile(at('conversations', 'http', E, 'transcript.kg.md'), transcript(E,
      said('ed', E, '09:53', 1, '¡Hola! ¿En qué te ayudo?'),
      `${said('visitor', E, '09:54', 2, 'Hola <img src=x onerror=alert(1)> quiero\u0007 información​ sobre la plataforma para mi colegio, somos 300 alumnos y')}\nnecesitamos un demo`,
      said('visitor', E, '09:56', 3, 'otra cosa')));
    await writeFile(at('conversations', 'http', D, 'transcript.kg.md'), transcript(D, said('visitor', D, '10:00', 1, 'del transcript')));
    await history({ '00000000000000d4': 'zeta' }, { '00000000000000d4': [being('¡Hola!', 1), visitor('  desde el\nhistorial  ', 2), visitor('después', 3)] });
    const { get, lines } = await limb({ clients: { acme: { being: 'ed' }, zeta: { being: 'ed' } }, stateDir: at('state'), ayde: { on: true, scope: ['http:acme-', 'http:zeta-'] } });
    const rows = Object.fromEntries((await get('tree', {}, 'tina')).body.entries.map((e) => [e.name, e]));
    expect(rows[E]).toMatchObject({ kind: 'chatbox', section: 'chatbox:acme', title: 'Visitor', card: null, preview: 'Hola <img src=x onerror=alert(1)> quiero información sobre la plataforma para m…' });
    expect([...rows[E].preview]).toHaveLength(80);
    expect(rows[D]).toMatchObject({ title: 'Visitor', card: null, preview: 'desde el historial' });
    expect(lines.join('\n')).not.toMatch(/plataforma|historial|del transcript/);
    await writeFile(at('conversations', 'http', E, 'transcript.kg.md'), transcript(E, said('ed', E, '09:53', 1, '¡Hola!')));
    expect((await get('tree', {}, 'tina')).body.entries.find((e) => e.name === E).preview).toBeNull();
  });

  it('previews never come from outside the scope: not an unscoped session\'s, not through a link to one (transcript or history)', async () => {
    await writeFile(at('config', 'conversations.yaml'), withE());
    await writeFile(at('conversations', 'http', D, 'transcript.kg.md'), transcript(D, said('visitor', D, '10:00', 1, 'SECRETO-D del transcript')));
    await history({ '00000000000000d4': 'zeta', '00000000000000e5': 'acme' }, { '00000000000000d4': [visitor('SECRETO-D del historial', 1)] });
    await mkdir(at('conversations', 'http', E), { recursive: true });
    const linked = await symlink(at('conversations', 'http', D, 'transcript.kg.md'), at('conversations', 'http', E, 'transcript.kg.md'), 'file')
      .then(() => symlink(at('state', 'http-messages', '00000000000000d4.json'), at('state', 'http-messages', '00000000000000e5.json'), 'file')).then(() => true, () => false);
    const { get, lines } = await limb({ clients: { acme: { being: 'ed' }, zeta: { being: 'ed' } }, stateDir: at('state') });
    for (const user of Object.keys(USERS)) {
      const b = (await get('tree', { scope: '1' }, user)).body;
      expect(JSON.stringify(b), user).not.toContain('SECRETO');
      expect(b.entries.map((e) => e.name), user).not.toContain(D);
      expect(b.entries.find((e) => e.name === E), user).toMatchObject({ title: 'Visitor', preview: null });
    }
    expect(lines.join('\n')).not.toContain('SECRETO');
    if (!linked) console.warn('symlinks unavailable: the link half of this test did not run');
  });

  it('root: tree?scope=1 is the same list as admin\'s, logged the same; tree with no p (or p="") is still EGPT_HOME (the page\'s "Everything else"); below root scope=1 is the same as no p', async () => {
    const { get, lines } = await limb();
    const ada = (await get('tree', {}, 'ada')).body, rob = (await get('tree', { scope: '1' }, 'rob')).body;
    expect(rob).toMatchObject({ user: 'rob', level: 'root', path: '', scope: true, truncated: false });
    expect(rob.sections).toEqual(ada.sections);
    expect(rob.entries).toEqual(ada.entries);
    expect(lines).toContain('ayde: rob (root) listed the scope');
    for (const params of [{}, { p: '' }]) {
      const raw = (await get('tree', params, 'rob')).body;
      expect(raw.scope).toBeUndefined();
      expect(raw.entries.map((e) => e.name)).toEqual(expect.arrayContaining(['config', 'conversations', 'secrets', 'state']));
    }
    expect((await get('tree', { scope: '1' }, 'tina')).body).toEqual((await get('tree', {}, 'tina')).body);
    expect((await get('tree', { scope: '1', p: 'secrets' }, 'tina')).realm).toBe(realm('root'));
  });
});

describe('limbs.http.ayde — paths stay inside EGPT_HOME', () => {
  it('../, backslashes, a drive or stream colon, absolute, unknown: 404, even for root', async () => {
    const { get } = await limb();
    for (const p of ['..', '../x', 'conversations/../secrets', 'conversations\\..\\secrets', 'C:/Windows/win.ini', join(outside, 'secret.txt'),
      'config/config.yaml:stream', 'nope', `conversations/http/${A}/nope.md`]) {
      for (const call of ['tree', 'file']) expect((await get(call, { p }, 'rob')).status, `${call} ${p}`).toBe(404);
    }
    expect((await get('file', { p: 'config' }, 'rob')).status).toBe(404);
    expect((await get('tree', { p: 'config/config.yaml' }, 'rob')).status).toBe(404);
  });

  it('a link out of EGPT_HOME is refused for everyone; a link to a higher path, or out of the scope, needs that path\'s level', async () => {
    await symlink(outside, at('conversations', 'http', A, 'gavetas', 'fuera'), 'junction');
    await symlink(at('secrets'), at('conversations', 'http', A, 'gavetas', 'llaves'), 'junction');
    await symlink(at('conversations', 'http', D), at('conversations', 'http', A, 'gavetas', 'otra'), 'junction');
    await symlink(at('conversations', 'http', A, '.tools'), at('conversations', 'telegram', G, 'escondido'), 'junction');
    const { get } = await limb();
    for (const user of Object.keys(USERS)) {
      expect((await get('tree', { p: `conversations/http/${A}/gavetas/fuera` }, user)).status, user).toBe(404);
      expect((await get('file', { p: `conversations/http/${A}/gavetas/fuera/secret.txt` }, user)).status, user).toBe(404);
    }
    for (const user of ['tina', 'dev', 'ada']) {
      for (const p of [`conversations/http/${A}/gavetas/llaves/telegram-main.token`, `conversations/http/${A}/gavetas/otra/transcript.kg.md`]) {
        const r = await get('file', { p }, user);
        expect(r.status, `${user} ${p}`).toBe(401);
        expect(r.realm, `${user} ${p}`).toBe(realm('root'));
      }
    }
    expect((await get('file', { p: `conversations/http/${A}/gavetas/llaves/telegram-main.token` }, 'rob')).body).toMatchObject({ path: 'secrets/telegram-main.token', text: `${TELEGRAM}\n` });
    expect((await get('file', { p: `conversations/http/${A}/gavetas/otra/transcript.kg.md` }, 'rob')).body).toMatchObject({ path: `conversations/http/${D}/transcript.kg.md` });
    expect((await get('file', { p: `conversations/telegram/${G}/escondido/run.sh` }, 'tina')).realm).toBe(realm('devs'));
    expect((await get('file', { p: `conversations/telegram/${G}/escondido/run.sh` }, 'dev')).body.text).toBe('echo dev tool\n');
    const entries = (await get('tree', { p: `conversations/http/${A}/gavetas` }, 'tina')).body.entries;
    expect(entries.find((e) => e.name === 'llaves')).toMatchObject({ link: true, dir: true });
  });

  it('another spelling of secrets/ (case, on Windows) is still root\'s', async () => {
    const { get } = await limb();
    const r = await get('file', { p: 'SECRETS/telegram-main.token' }, 'ada');
    expect(r.status).not.toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('dummy-telegram-token');
    const c = await get('file', { p: `conversations/http/${A}/.SECRETS/db.env` }, 'ada');
    expect(c.status).not.toBe(200);
    expect(JSON.stringify(c.body)).not.toContain('PGUSER');
  });
});

describe('limbs.http.ayde — the login', () => {
  it('off (default), on with no users file, or a path that overlaps the chatbox: 404', async () => {
    for (const opts of [{ ayde: null }, { ayde: { on: false } }, { users: null }]) {
      const { base, api } = await limb(opts);
      expect((await fetch(base, { headers: { Authorization: basic('rob') } })).status).toBe(404);
      expect((await api('tree', {}, 'rob')).status).toBe(404);
    }
    const { root, lines } = await limb({ ayde: { on: 'on', path: '/chat' } });
    expect((await fetch(`${root}/chat/`, { headers: { Authorization: basic('rob') } })).status).toBe(404);
    expect(lines).toContain('ayde off — its path /chat/ overlaps the chatbox\'s /chat/');
  });

  it('the escritorio and admin routes are gone: 404', async () => {
    const { root } = await limb();
    for (const p of ['/chat/acme/escritorio/', '/chat/acme/escritorio/search?q=', '/chat/acme/admin', '/chat/acme/admin/search?q=']) {
      expect((await fetch(`${root}${p}`, { headers: { Authorization: basic('rob') } })).status, p).toBe(404);
    }
  });

  it('ayde without its slash: 308 to ayde/, the query kept; another path works too', async () => {
    const { root } = await limb();
    const r = await fetch(`${root}/ayde?x=1`, { redirect: 'manual' });
    expect(r.status).toBe(308);
    expect(r.headers.get('location')).toBe('ayde/?x=1');
    const other = await limb({ ayde: { on: true, path: '/contoso/ayde' } });
    expect((await fetch(`${other.root}/contoso/ayde/`, { headers: { Authorization: basic('tina') } })).status).toBe(200);
  });

  it('no login: 401 in the team realm, whatever the path (nothing about the scope before a login)', async () => {
    const { page, get } = await limb();
    const p = await page(null);
    expect(p.status).toBe(401);
    expect(p.headers.get('www-authenticate')).toBe(realm('team'));
    expect(await p.text()).toMatch(/Sign in with your ayde user/);
    for (const sub of ['search', 'tree']) expect((await get(sub, {}, null)).realm).toBe(realm('team'));
    for (const path of ['secrets/telegram-main.token', 'config', `conversations/http/${A}`, `conversations/http/${D}`]) {
      for (const call of ['tree', 'file']) expect((await get(call, { p: path }, null)).realm, `${call} ${path}`).toBe(realm('team'));
    }
  });

  it('a wrong password or unknown user is 401; the right one opens the page, in English, with its level', async () => {
    const { page, get, lines } = await limb();
    for (const t of [basic('tina', 'wrong-password-x'), basic('nadie'), basic('tina', ''), basic('', 'x'), 'Basic ###']) {
      const r = await page(t);
      expect(r.status, t).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe(realm('team'));
    }
    const r = await page('tina');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toMatch(/lang="en"/);
    expect(html).toContain('<nav id="menu"');
    expect((await get('tree', {}, 'tina')).body).toMatchObject({ user: 'tina', level: 'team' });
    expect(lines.join('\n')).not.toMatch(/password-1|wrong-password/);
  });

  it('the users file is read on each request: a user added, re-levelled or removed applies without a restart', async () => {
    let text = USERS_TEXT;
    const { get } = await limb({ users: () => text });
    const tools = `conversations/http/${A}/.tools`;
    expect((await get('tree', { p: tools }, 'tina')).status).toBe(401);
    text = `${await userLine('tina', 'devs', pw('tina'))}\n${await userLine('rob', 'root', pw('rob'))}`;
    expect((await get('tree', { p: tools }, 'tina')).body.level).toBe('devs');
    expect((await get('tree', {}, 'dev')).status).toBe(401);
  });

  it('10 failed logins from one address in 15 min: 429 for 15 min, the right password too; another address still gets in; no password in the log', async () => {
    let t = Date.now();
    const { get, lines } = await limb({ trustProxy: true, now: () => t });
    const from = (ip) => ({ headers: { 'X-Forwarded-For': ip } });
    const wrong = basic('tina', 'wrong-password-x');
    for (let i = 0; i < 10; i++) expect((await get('tree', {}, wrong, from('203.0.113.5'))).status, `try ${i + 1}`).toBe(401);
    const locked = await get('tree', {}, 'tina', from('203.0.113.5'));
    expect(locked.status).toBe(429);
    expect(locked.body).toMatchObject({ retry_after_s: 900, message: 'Too many failed logins. Wait 15 minutes.' });
    expect((await get('tree', {}, null, from('203.0.113.5'))).status).toBe(429);
    expect((await get('tree', {}, 'tina', from('203.0.113.6'))).status).toBe(200);
    t += 15 * 60_000;
    expect((await get('tree', {}, 'tina', from('203.0.113.5'))).status).toBe(200);
    expect(lines.filter((l) => /^ayde: login refused for "tina" from 203\.0\.113\.5/.test(l))).toHaveLength(10);
    expect(lines).toContain('ayde: 203.0.113.5 locked out for 15 min');
    expect(lines.join('\n')).not.toMatch(/password-1|wrong-password/);
  });

  it('tries sent in parallel count too: of 15 at once, at most 10 reach the password check', async () => {
    const { get, lines } = await limb();
    const all = await Promise.all(Array.from({ length: 15 }, () => get('tree', {}, basic('tina', 'wrong-password-x'))));
    expect(all.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(5);
    expect(lines.filter((l) => /login refused/.test(l)).length).toBeLessThanOrEqual(10);
  });

  it('a right login at a level too low is not a failed login', async () => {
    const { get } = await limb();
    for (let i = 0; i < 12; i++) expect((await get('file', { p: 'secrets/telegram-main.token' }, 'tina')).status).toBe(401);
    expect((await get('tree', {}, 'tina')).status).toBe(200);
  });
});

// Log out: a 401 with no challenge makes the browser drop the login it cached for <ayde path>/ and show
// the page instead of a prompt.
describe('limbs.http.ayde — log out', () => {
  const out = async (base, user, init = {}) => {
    const r = await fetch(`${base}logout`, { ...init, headers: { ...(user ? { Authorization: user.startsWith('Basic ') ? user : basic(user) } : {}), ...init.headers } });
    return { status: r.status, realm: r.headers.get('www-authenticate'), type: r.headers.get('content-type'), csp: r.headers.get('content-security-policy'), body: await r.text() };
  };

  const strip = (body) => body.replace(/ nonce="[^"]+"/g, '');
  // The realm-overwrite request (reserved 'logout' user + ?realm): the browser replaces the credential it
  // cached there. Any name may precede the colon; 'logout' is what the page sends.
  const over = (base, realm, user = 'logout') => fetch(`${base}logout?realm=${realm}`, { headers: { Authorization: basic(user, 'x') } });

  it('logout: 401 with the signed-out page (its overwrite script), no WWW-Authenticate, with or without a login; a line names the user, never the password', async () => {
    const { base, lines } = await limb();
    const none = await out(base, null);
    for (const r of [none, await out(base, 'tina'), await out(base, 'rob'), await out(base, basic('tina', 'wrong-password-x'))]) {
      expect(r.status).toBe(401);
      expect(r.realm).toBeNull();
      expect(r.type).toBe('text/html; charset=utf-8');
      expect(strip(r.body)).toBe(strip(none.body));
    }
    expect(none.body).toMatch(/lang="en"/);
    expect(none.body).toContain('<h1 id="h">Signed out</h1>');
    expect(none.body).toContain('<a href="./">Sign in again</a>');
    expect(none.body).toMatch(/sign in as another user/);
    // the overwrite script: one XHR per realm with the reserved user, then a check of the return path
    expect(none.body).toContain("'logout?realm=' + realm");
    expect(none.body).toContain("fetch('./'");
    expect(none.body).toContain(`<style nonce="${/'nonce-([^']+)'/.exec(none.csp)[1]}">`);
    expect(none.body).not.toMatch(/(src|href)=["']?(https?:)?\/\//);
    expect(lines.filter((l) => /signed out/.test(l))).toEqual(['ayde: tina signed out', 'ayde: rob signed out', 'ayde: tina signed out']);
    expect(lines.join('\n')).not.toMatch(/password-1|wrong-password/);
  });

  it('the overwrite (reserved logout user, ?realm): 401 in that realm so the browser replaces its cached login; grants nothing; an unknown realm is team; never counted or logged', async () => {
    const { base, get, lines } = await limb({ trustProxy: true });
    for (const level of LEVELS) {
      const r = await over(base, level);
      expect(r.status, level).toBe(401);
      expect(r.headers.get('www-authenticate'), level).toBe(realm(level));
      expect(await r.text(), level).not.toMatch(/dummy-|PGUSER|private key/);   // nothing from EGPT_HOME
    }
    expect((await over(base, 'god')).headers.get('www-authenticate')).toBe(realm('team'));
    const from = { headers: { 'X-Forwarded-For': '203.0.113.9' } };
    for (let i = 0; i < 15; i++) expect((await fetch(`${base}logout?realm=root`, { headers: { Authorization: basic('logout', 'x'), ...from.headers } })).status).toBe(401);
    expect((await get('tree', {}, 'tina', from)).status).toBe(200);   // no lockout
    expect(lines.filter((l) => /login refused|logout/.test(l))).toEqual([]);
  });

  it('the reserved logout user is never a real login: on any path 401 (the signed-out page), never granted, never counted', async () => {
    const { get, base } = await limb();
    for (const call of ['tree', 'file', 'search']) {
      const r = await get(call, { p: 'state/alive.txt' }, basic('logout', 'x'));
      expect(r.status, call).toBe(401);
      expect(String(r.body), call).toContain('Signed out');   // the page, not data
    }
    const { lines } = await limb();
    for (let i = 0; i < 15; i++) await fetch(`${base}tree`, { headers: { Authorization: basic('logout', 'x') } });
    expect((await get('tree', {}, 'tina')).status).toBe(200);
    expect(lines.filter((l) => /login refused/.test(l))).toEqual([]);
  });

  it('never a failed login: 15 logouts lock nobody out; a locked-out address still gets the page', async () => {
    const { base, get, lines } = await limb({ trustProxy: true });
    const from = (ip) => ({ headers: { 'X-Forwarded-For': ip } });
    for (let i = 0; i < 15; i++) expect((await out(base, basic('tina', 'wrong-password-x'), from('203.0.113.5'))).status).toBe(401);
    expect((await get('tree', {}, 'tina', from('203.0.113.5'))).status).toBe(200);
    expect(lines.filter((l) => /login refused/.test(l))).toEqual([]);
    for (let i = 0; i < 10; i++) await get('tree', {}, basic('tina', 'wrong-password-x'), from('203.0.113.6'));
    expect((await get('tree', {}, 'tina', from('203.0.113.6'))).status).toBe(429);
    const locked = await out(base, 'tina', from('203.0.113.6'));
    expect(locked.status).toBe(401);
    expect(locked.body).toContain('Signed out');
  });

  it('a right login keeps working after a logout (the server holds no session); logout/x is 404, POST 405, off 404, another path works', async () => {
    const { base, get, root } = await limb();
    await out(base, 'tina');
    expect((await get('tree', {}, 'tina')).status).toBe(200);
    expect((await fetch(`${base}logout/x`)).status).toBe(404);
    expect((await fetch(`${base}logout`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${root}/ayde/logout/`)).status).toBe(404);
    for (const opts of [{ ayde: null }, { users: null }]) expect((await out((await limb(opts)).base, 'rob')).status).toBe(404);
    const other = await limb({ ayde: { on: true, path: '/contoso/ayde' } });
    expect((await out(`${other.root}/contoso/ayde/`, 'tina')).status).toBe(401);
  });
});

// Through the site's proxy (it always adds X-Forwarded-For) a request is public: a right login above
// limbs.http.ayde.public_max_level (default team) is 403, not 401 (a 401 would re-prompt forever).
describe('limbs.http.ayde — the public path', () => {
  const via = (ip = '203.0.113.7') => ({ headers: { 'X-Forwarded-For': ip } });

  it('X-Forwarded-For or Forwarded: team gets in; a right login above team is 403 with a clear message and no prompt, logged; without either: as before', async () => {
    const { get, page, lines } = await limb({ trustProxy: true });
    expect((await get('tree', {}, 'tina', via())).body).toMatchObject({ user: 'tina', level: 'team' });
    expect((await page('tina', via())).status).toBe(200);
    expect((await get('file', { p: 'secrets/telegram-main.token' }, 'tina', via())).realm).toBe(realm('root'));
    for (const [user, level] of [['dev', 'devs'], ['ada', 'admin'], ['rob', 'root']]) {
      const r = await get('tree', {}, user, via());
      expect(r.status, user).toBe(403);
      expect(r.realm, user).toBeNull();
      expect(r.body.message, user).toBe(`The ${level} level opens only from the internal network.`);
      expect(lines, user).toContain(`ayde: ${user} (${level}) refused from 203.0.113.7 — the ${level} level opens only from the internal network (public_max_level: team)`);
    }
    const p = await page('rob', via());
    expect(p.status).toBe(403);
    expect(p.headers.get('www-authenticate')).toBeNull();
    expect(await p.text()).toContain('The root level opens only from the internal network.');
    expect((await get('file', { p: 'secrets/telegram-main.token' }, 'rob', { headers: { Forwarded: 'for=203.0.113.8' } })).status).toBe(403);
    expect(JSON.stringify(await get('file', { p: 'secrets/telegram-main.token' }, 'rob', via()))).not.toContain('dummy-telegram-token');
    expect((await get('file', { p: 'secrets/telegram-main.token' }, 'rob')).body.text).toBe(`${TELEGRAM}\n`);
    expect((await get('tree', {}, 'ada')).status).toBe(200);
    expect((await page('rob')).status).toBe(200);
  });

  it('a right login above the cap is not a failed login; a wrong password is 401 and counted as before, saying nothing of the user\'s level', async () => {
    const { get, lines } = await limb({ trustProxy: true });
    for (let i = 0; i < 12; i++) expect((await get('tree', {}, 'rob', via())).status, `try ${i + 1}`).toBe(403);
    expect((await get('tree', {}, 'tina', via())).status).toBe(200);
    const wrong = await get('tree', {}, basic('rob', 'wrong-password-x'), via('203.0.113.9'));
    expect(wrong.status).toBe(401);
    expect(wrong).toEqual(await get('tree', {}, basic('nadie', 'wrong-password-x'), via('203.0.113.9')));
    for (let i = 0; i < 8; i++) expect((await get('tree', {}, basic('rob', 'wrong-password-x'), via('203.0.113.9'))).status).toBe(401);
    expect((await get('tree', {}, 'rob', via('203.0.113.9'))).status).toBe(429);
    expect(lines).toContain('ayde: login refused for "rob" from 203.0.113.9 (1/10)');
    expect(lines).toContain('ayde: 203.0.113.9 locked out for 15 min');
    expect(lines.filter((l) => /refused from 203\.0\.113\.9/.test(l))).toEqual([]);
    expect(lines.join('\n')).not.toMatch(/password-1|wrong-password/);
  });

  it('public_max_level: devs lets devs in from the internet and not admin; an invalid value is logged and taken as team', async () => {
    const { get } = await limb({ ayde: { on: true, scope: SCOPE, public_max_level: 'devs' } });
    expect((await get('file', { p: `conversations/http/${A}/.tools/run.sh` }, 'dev', via())).body.text).toBe('echo dev tool\n');
    expect((await get('tree', {}, 'tina', via())).status).toBe(200);
    expect((await get('tree', {}, 'ada', via())).status).toBe(403);
    expect((await get('tree', {}, 'rob', via())).status).toBe(403);
    expect((await get('tree', {}, 'ada')).status).toBe(200);
    const bad = await limb({ ayde: { on: true, public_max_level: 'god' } });
    expect(bad.lines).toContain("ayde: public_max_level 'god' is not team | devs | admin | root — treated as team");
    expect((await bad.get('tree', {}, 'dev', via())).status).toBe(403);
    expect((await bad.get('tree', {}, 'tina', via())).status).toBe(200);
    expect((await bad.get('tree', {}, 'dev')).status).toBe(200);
  });
});

describe('limbs.http.ayde — the page and audit', () => {
  it('the page: one self-contained HTML, no external asset, a nonce CSP, no referrer', async () => {
    const { page } = await limb();
    const r = await page('tina');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = r.headers.get('content-security-policy');
    expect(csp).toMatch(/default-src 'none'/);
    const html = await r.text();
    expect(html).toContain(`<script nonce="${/'nonce-([^']+)'/.exec(csp)[1]}">`);
    expect(html).not.toMatch(/(src|href)=["']?(https?:)?\/\//);
  });

  it('the page: a Log out link to <ayde path>/logout beside the user', async () => {
    const { page } = await limb();
    expect(await (await page('tina')).text()).toContain('<span id="who"></span><span id="clock"></span><a href="logout">Log out</a>');
  });

  it('the page: the dashboard, a side menu, hash routes, the Files list from tree?scope=1; text only through textContent', async () => {
    const { page, get } = await limb();
    const html = await (await page('tina')).text();
    expect(html).toContain("call('home')");
    expect(html).toContain("call('tree', { scope: '1' })");
    for (const route of ["'chatbox'", "'conversations'", "'files'", "'file'"]) expect(html).toContain(route);
    expect(html).toContain('<template id="t-ws">');
    expect(html).toContain("['Today', ");
    expect(html).toContain("['Previous', ");
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(html).not.toMatch(/\sstyle=|second: |toLocaleString\(\)/);
    expect((await get('search', { q: '' }, 'tina')).status).toBe(404);
  });

  it('audit: every list, view and download in the log; inside a conversation also its admin-access.log; refusals logged; no contents', async () => {
    const { get, api, lines } = await limb();
    await get('tree', { p: `conversations/http/${A}` }, 'tina');
    await get('file', { p: `conversations/http/${A}/.tools/run.sh` }, 'dev');
    await api('file', { p: `conversations/http/${A}/gavetas/foto.bin`, download: '1' }, 'tina');
    await get('tree', { p: 'conversations/http' }, 'rob');
    await get('file', { p: 'config/config.yaml' }, 'rob');
    await get('file', { p: `conversations/http/${A}/.secrets/db.env` }, 'tina');
    await get('tree', {}, 'tina');
    await get('tree', { p: 'conversations/http' }, 'ada');
    const log = await readFile(at('conversations', 'http', A, 'admin-access.kg.log'), 'utf8');
    expect(log).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\S+ tina \\(team\\) listed conversations/http/${A}/$`, 'm'));
    expect(log).toMatch(new RegExp(`dev \\(devs\\) viewed conversations/http/${A}/\\.tools/run\\.sh$`, 'm'));
    expect(log).toMatch(new RegExp(`tina \\(team\\) downloaded conversations/http/${A}/gavetas/foto\\.bin$`, 'm'));
    expect(log.trim().split('\n')).toHaveLength(3);
    expect(lines).toContain('ayde: rob (root) listed conversations/http/');
    expect(lines).toContain('ayde: rob (root) viewed config/config.yaml');
    expect(lines).toContain(`ayde: tina (team) refused conversations/http/${A}/.secrets/db.env — needs root`);
    expect(lines).toContain('ayde: tina (team) listed the scope');
    expect(lines).toContain('ayde: ada (admin) refused conversations/http — needs root');
    expect(existsSync(at('conversations', 'http', 'admin-access.kg.log'))).toBe(false);
    expect(existsSync(at('config', 'admin-access.kg.log'))).toBe(false);
    expect(lines.join('\n')).not.toMatch(/PGUSER|dummy-beeper/);
  });

  it('read-only: POST, PUT, DELETE, PATCH on the page or any call are 405', async () => {
    const { base, api } = await limb();
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect((await fetch(base, { method, headers: { Authorization: basic('rob') } })).status, method).toBe(405);
      for (const sub of ['search', 'tree', 'file', 'home', 'chatbox', 'room', 'area']) expect((await api(sub, { p: 'state/alive.txt' }, 'rob', { method })).status, `${method} ${sub}`).toBe(405);
    }
    expect(await readFile(at('state', 'alive.txt'), 'utf8')).toBe('alive\n');
  });

  it('an unknown call is 404', async () => {
    const { get } = await limb();
    expect((await get('rename', { p: 'state' }, 'rob')).status).toBe(404);
    expect((await get('file/extra', { p: 'state' }, 'rob')).status).toBe(404);
  });

  it('a text file past the cap is cut and says so; a binary one is flagged', async () => {
    await writeFile(at('conversations', 'http', A, 'gavetas', 'big.txt'), 'x'.repeat(300 * 1024), 'utf8');
    const { get } = await limb();
    const r = await get('file', { p: `conversations/http/${A}/gavetas/big.txt` }, 'tina');
    expect(r.body).toMatchObject({ size: 300 * 1024, truncated: true });
    expect(r.body.text.length).toBe(256 * 1024);
    expect((await get('file', { p: `conversations/http/${A}/gavetas/foto.bin` }, 'tina')).body).toEqual({ path: `conversations/http/${A}/gavetas/foto.bin`, size: 6, binary: true });
  });
});

// The dashboard: home, a chatbox's chats, a room, the areas. 2026-10-26 12:00Z is 08:00 in Caracas.
describe('limbs.http.ayde — the dashboard', () => {
  const NOW = Date.parse('2026-10-26T12:00:00Z');
  const opts = (more = {}) => ({ now: () => NOW, timeZone: 'America/Caracas', clients: { acme: { being: 'ed', label: 'Acme — website', session_days: 2 } }, ...more });
  const said = (who, hhmm, text) => `${who}@[x].http (${hhmm}) #1: ${text}`;
  const transcript = (...blocks) => `---\nname: x\nsurface: http\n---\n\n${blocks.join('\n\n')}\n\n`;
  const put = async (path, text, t) => {
    await mkdir(join(at(path), '..'), { recursive: true });
    await writeFile(at(path), text);
    if (t) await utimes(at(path), new Date(t), new Date(t));
  };
  beforeEach(async () => {
    // A: signed, a streaming train, a stage direction and a support line; C: signed, titled by the limb
    await put(`conversations/http/${A}/transcript.kg.md`, transcript(
      '[ 2026-10-25 ]', said('visitor', '23:58', 'Hola, necesito\nayuda con mi nota'), said('ed', '23:58', '(streaming) Claro'), said('ed', '23:59', 'Claro, dime el curso.'),
      '[ 2026-10-26 ]', '[ ed@[x].http (00:01): reacted 👍 to #1 ]', said('support:tina', '00:02', 'Soy Tina, del equipo.'), said('visitor', '08:30', '4to A'),
    ), '2026-10-26T10:00:00Z');
    await put(`conversations/http/${C}/desktop/user.json`, JSON.stringify({ abrin: 'CSJ', user_type: 'P', short_name: 'Juan Pérez', username: 'jperez', title: 'CSJ · Juan Pérez', subtitle: 'Profesor' }));
    await put(`conversations/http/${C}/transcript.kg.md`, transcript(said('visitor', '10:00', 'Una pregunta'), said('ed', '10:01', 'Dime')), '2026-10-25T10:00:00Z');
  });

  it('home: user, level, zone and the clock; a menu of what the level reaches (credentials: devs and above; with no scope only what needs none); a tile per chatbox', async () => {
    const { get } = await limb(opts());
    const tina = (await get('home', {}, 'tina')).body;
    expect(tina).toMatchObject({ user: 'tina', level: 'team', zone: 'America/Caracas', now: NOW });
    expect(tina.menu.map((m) => m.id)).toEqual(['chatboxes', 'conversations', 'heartbeats', 'scripts', 'desktop', 'files']);
    expect((await get('home', {}, 'dev')).body.menu.map((m) => m.id)).toEqual(['chatboxes', 'conversations', 'heartbeats', 'scripts', 'desktop', 'credentials', 'files']);
    // 3 chats; A (2 h) and C (26 h) are inside the 2 days, B (6 days) is not; only A is today, in Caracas
    expect(tina.chatboxes).toEqual([{ client: 'acme', label: 'Acme — website', total: 3, active: 2, today: 1,
      last: { at: Date.parse('2026-10-26T10:00:00Z'), title: 'María López', text: '4to A', from: 'visitor' } }]);
    const none = await limb(opts({ ayde: { on: true, scope: [] } }));
    expect((await none.get('home', {}, 'tina')).body.menu.map((m) => m.id)).toEqual(['chatboxes', 'conversations', 'files']);
    expect((await none.get('home', {}, 'rob')).body.menu.map((m) => m.id)).toContain('credentials');
    expect((await none.get('home', {}, null)).status).toBe(401);
  });

  it('the zone: the one given, else UTC; "today" is a day in it', async () => {
    const utc = await limb(opts({ timeZone: null }));
    expect((await utc.get('home', {}, 'tina')).body).toMatchObject({ zone: 'UTC' });
    expect((await utc.get('home', {}, 'tina')).body.chatboxes[0].today).toBe(1);
    const late = await limb(opts({ now: () => Date.parse('2026-10-27T02:00:00Z') }));   // 22:00 the 26th in Caracas, the 27th in UTC
    expect((await late.get('home', {}, 'tina')).body.chatboxes[0].today).toBe(1);
    const later = await limb(opts({ now: () => Date.parse('2026-10-27T05:00:00Z'), timeZone: 'UTC' }));
    expect((await later.get('home', {}, 'tina')).body.chatboxes[0].today).toBe(0);
  });

  it('chatbox: its chats newest first with title, subtitle, user type, last update, message count, last line; active = inside session_days', async () => {
    const { get, lines } = await limb(opts());
    const r = (await get('chatbox', { c: 'acme' }, 'tina')).body;
    expect(r).toMatchObject({ client: 'acme', label: 'Acme — website', idleMs: 2 * 86400000, now: NOW });
    expect(r.chats.map((c) => [c.key, c.active])).toEqual([[A.slice(5), true], [C.slice(5), true], [B.slice(5), false]]);
    expect(r.chats[0]).toMatchObject({ path: `conversations/http/${A}`, title: 'María López', subtitle: 'mlopez', userType: 'R', last: Date.parse('2026-10-26T10:00:00Z'), count: 4, more: false, snippet: '4to A', from: 'visitor' });
    expect(r.chats[1]).toMatchObject({ title: 'CSJ · Juan Pérez', subtitle: 'Profesor', userType: 'P', count: 2, snippet: 'Dime', from: 'being' });
    expect(r.chats[2]).toMatchObject({ count: 0, snippet: null, from: null });
    expect(lines).toContain('ayde: tina (team) listed chatbox acme');
    expect((await get('chatbox', { c: 'nadie' }, 'tina')).status).toBe(404);
    expect((await get('chatbox', { c: 'zeta' }, 'tina')).status).toBe(404);
    expect((await get('chatbox', { c: 'acme' }, null)).status).toBe(401);
  });

  it('an anonymous chat is "Visitor"; a client with the default idle window (365 days) has every recent chat active', async () => {
    await put(`conversations/http/${D}/transcript.kg.md`, transcript(said('visitor', '10:00', 'hola')), '2026-10-24T10:00:00Z');
    const { get } = await limb(opts({ clients: { acme: { being: 'ed' }, zeta: { being: 'ed' } }, ayde: { on: true, scope: ['http:acme-', 'http:zeta-'] } }));
    const z = (await get('chatbox', { c: 'zeta' }, 'tina')).body.chats;
    expect(z).toHaveLength(1);
    expect(z[0]).toMatchObject({ title: 'Visitor', subtitle: '', userType: null, active: true, snippet: 'hola' });
  });

  it('room: the transcript as a conversation: day marks, times, sides; no streaming train or stage direction; a multi-line message; viewed in the admin-access.log', async () => {
    const { get, lines } = await limb(opts());
    const r = (await get('room', { p: `conversations/http/${A}` }, 'tina')).body;
    expect(r).toMatchObject({ path: `conversations/http/${A}`, title: 'María López', subtitle: 'mlopez', kind: 'chatbox', section: 'chatbox:acme', partial: false });
    expect(r.messages).toEqual([
      { who: 'visitor', side: 'visitor', date: '2026-10-25', time: '23:58', text: 'Hola, necesito\nayuda con mi nota' },
      { who: 'ed', side: 'other', date: '2026-10-25', time: '23:59', text: 'Claro, dime el curso.' },
      { who: 'support:tina', side: 'support', date: '2026-10-26', time: '00:02', text: 'Soy Tina, del equipo.' },
      { who: 'visitor', side: 'visitor', date: '2026-10-26', time: '08:30', text: '4to A' },
    ]);
    expect(lines).toContain(`ayde: tina (team) viewed conversations/http/${A}/transcript.kg.md`);
    expect(await readFile(at('conversations', 'http', A, 'admin-access.kg.log'), 'utf8')).toMatch(new RegExp(`tina \\(team\\) viewed conversations/http/${A}/transcript\\.kg\\.md$`, 'm'));
    expect(JSON.stringify(lines)).not.toMatch(/Soy Tina|ayuda con mi nota/);
  });

  it('room: a Telegram group is a room too, nobody is a visitor; an unscoped one, a missing transcript or a path out are refused', async () => {
    await put(`conversations/telegram/${G}/transcript.kg.md`, transcript('An@[g].tg (09:00) #5: ¿listo?', 'ED@[g].tg (09:01): /reply #5 Sí, listo.'));
    const { get } = await limb(opts());
    const r = (await get('room', { p: `conversations/telegram/${G}` }, 'tina')).body;
    expect(r).toMatchObject({ kind: 'telegram', title: 'Contoso' });
    expect(r.messages.map((m) => [m.who, m.side, m.text])).toEqual([['An', 'other', '¿listo?'], ['ED', 'other', 'Sí, listo.']]);
    expect((await get('room', { p: `conversations/http/${D}` }, 'tina')).realm).toBe(realm('root'));
    expect((await get('room', { p: `conversations/http/${D}` }, 'rob')).status).toBe(200);
    expect((await get('room', { p: `conversations/telegram/${T}` }, 'tina')).body.messages).toEqual([]);
    for (const p of ['', '../x', 'conversations/http/nada', `conversations/http/${B}/gavetas`]) expect((await get('room', { p }, 'rob')).status, p).toBe(404);
  });

  it('room: a transcript that is a link out of the scope shows nothing, to team or devs', async () => {
    await mkdir(at('conversations', 'http', B), { recursive: true });
    await rm(at('conversations', 'http', B, 'transcript.kg.md'), { force: true });
    const linked = await symlink(at('conversations', 'http', D, 'transcript.kg.md'), at('conversations', 'http', B, 'transcript.kg.md'), 'file').then(() => true, () => false);
    const { get } = await limb(opts());
    if (linked) for (const user of ['tina', 'dev']) expect((await get('room', { p: `conversations/http/${B}` }, user)).status, user).toBe(404);
  });

  it('a long transcript is cut to its tail, and says so; the list counts it with "more"', async () => {
    const many = Array.from({ length: 600 }, (_, i) => said('visitor', '10:00', `línea ${i}`));
    await put(`conversations/http/${B}/transcript.kg.md`, transcript(...many), '2026-10-26T11:00:00Z');
    const { get } = await limb(opts());
    const r = (await get('room', { p: `conversations/http/${B}` }, 'tina')).body;
    expect(r.messages).toHaveLength(500);
    expect(r.messages.at(-1).text).toBe('línea 599');
    expect(r.partial).toBe(true);
    expect((await get('chatbox', { c: 'acme' }, 'tina')).body.chats.find((c) => c.key === B.slice(5))).toMatchObject({ count: 600, snippet: 'línea 599' });
  });

  describe('the areas', () => {
    beforeEach(async () => {
      await put(`conversations/http/${A}/heartbeats/aviso.yaml`, 'daily: "07:45"\ntime_zone: America/Caracas\nagent: ed\nprompt: |\n  secret prompt text\n', '2026-10-20T00:00:00Z');
      await put(`conversations/http/${A}/heartbeats/vieja.yaml.pausado`, 'frequency: 1h\ncommand: echo hi\n', '2026-10-19T00:00:00Z');
      await put(`conversations/http/${A}/scripts/limpiar.x.md`, '1. hazlo\n', '2026-10-18T00:00:00Z');
      await put(`conversations/http/${A}/scripts/limpiar.x.md.log`, 'ok\n', '2026-10-21T00:00:00Z');
      await put(`conversations/http/${A}/scripts/notas.md`, 'not a script\n');
      await put(`conversations/http/${A}/desktop/plan.md`, '# plan\n', '2026-10-22T00:00:00Z');
      await put(`conversations/http/${A}/outbox/a.txt`, 'x');
      await put(`conversations/http/${A}/.credentials/db.md`, 'user: dummy\n');
      await put(`conversations/http/${B}/desktop/otro.md`, '# otro\n', '2026-10-10T00:00:00Z');
      await put(`conversations/telegram/${T}/desktop/mesa.md`, '# mesa\n', '2026-10-15T00:00:00Z');
      await put('state/heartbeats-daily.json', JSON.stringify({ [`http/${A}:aviso`]: '2026-10-26', [`http/${B}:aviso`]: '2026-01-01' }));
    });

    it('heartbeats: each file with when it fires, what it runs, when it last fired (the node\'s ledger for that conversation), paused; the prompt never leaves', async () => {
      const { get, lines } = await limb(opts());
      const r = (await get('area', { k: 'heartbeats' }, 'tina')).body;
      expect(r.kind).toBe('heartbeats');
      expect(r.groups.map((g) => g.path)).toEqual([`conversations/http/${A}`]);
      expect(r.groups[0].rows.map((x) => [x.name, x.path, x.info])).toEqual([
        ['aviso.yaml', `conversations/http/${A}/heartbeats/aviso.yaml`, 'daily 07:45 America/Caracas · agent ed · last fired 2026-10-26'],
        ['vieja.yaml.pausado', `conversations/http/${A}/heartbeats/vieja.yaml.pausado`, 'every 1h · command · paused'],
      ]);
      expect(JSON.stringify(r)).not.toContain('secret prompt');
      expect(lines).toContain('ayde: tina (team) listed heartbeats');
    });

    it('a node-directed beat (<name>.<node>.yaml): this node\'s shows its ledger row under <name>; another node\'s fires there, not here', async () => {
      await rm(at('conversations', 'http', A, 'heartbeats', 'aviso.yaml'));   // the legacy one beforeEach made
      await put(`conversations/http/${A}/heartbeats/aviso.kg.yaml`, 'daily: "07:45"\nagent: ed\nprompt: x\n', '2026-10-20T00:00:00Z');
      await put(`conversations/http/${A}/heartbeats/aviso.nu.yaml`, 'daily: "07:45"\nagent: ed\nprompt: x\n', '2026-10-19T12:00:00Z');
      const { get } = await limb(opts());
      const rows = (await get('area', { k: 'heartbeats' }, 'tina')).body.groups[0].rows;
      expect(rows.filter((x) => x.name.startsWith('aviso.')).map((x) => [x.name, x.info])).toEqual([
        ['aviso.kg.yaml', 'daily 07:45 · agent ed · last fired 2026-10-26'],
        ['aviso.nu.yaml', 'daily 07:45 · agent ed'],
      ]);
    });

    it('scripts: only *.x.md, with when its .log last changed; desktop and outbox: every entry; newest conversation first; p keeps one conversation', async () => {
      const { get } = await limb(opts());
      const sc = (await get('area', { k: 'scripts' }, 'tina')).body.groups[0].rows;
      expect(sc.map((x) => [x.name, x.ran])).toEqual([['limpiar.x.md', Date.parse('2026-10-21T00:00:00Z')]]);
      const dk = (await get('area', { k: 'desktop' }, 'tina')).body.groups;
      expect(dk.map((g) => [g.path, g.rows.map((x) => x.name)])).toEqual([
        [`conversations/http/${C}`, ['user.json']], [`conversations/http/${A}`, ['user.json', 'plan.md']],
        [`conversations/http/${B}`, ['user.json', 'otro.md']], [`conversations/telegram/${T}`, ['mesa.md']]]);
      expect((await get('area', { k: 'desktop', p: `conversations/http/${B}` }, 'tina')).body.groups.map((g) => g.path)).toEqual([`conversations/http/${B}`]);
      expect((await get('area', { k: 'outbox', p: `conversations/http/${A}` }, 'tina')).body.groups[0].rows.map((x) => x.name)).toEqual(['a.txt']);
      expect((await get('area', { k: 'desktop', p: `conversations/http/${D}` }, 'tina')).body.groups).toEqual([]);
    });

    it('credentials: devs and above (a team user: 401 in the devs realm), listing names only; logged', async () => {
      const { get, lines } = await limb(opts());
      const t = await get('area', { k: 'credentials' }, 'tina');
      expect(t.status).toBe(401);
      expect(t.realm).toBe(realm('devs'));
      expect(lines).toContain('ayde: tina (team) refused credentials — needs devs');
      const d = (await get('area', { k: 'credentials' }, 'dev')).body;
      expect(d.groups[0].rows.map((x) => x.name)).toEqual(['db.md']);
      expect(JSON.stringify(d)).not.toContain('dummy');
      expect(lines).toContain('ayde: dev (devs) listed credentials');
    });

    it('an unknown area is 404; nothing leaks from outside the scope or through a link', async () => {
      await mkdir(at('conversations', 'http', C), { recursive: true });
      const linked = await symlink(at('state'), at('conversations', 'http', C, 'desktop'), 'dir').then(() => true, () => false);
      const { get } = await limb(opts());
      expect((await get('area', { k: 'state' }, 'rob')).status).toBe(404);
      expect((await get('area', {}, 'rob')).status).toBe(404);
      const r = (await get('area', { k: 'desktop' }, 'tina')).body;
      expect(JSON.stringify(r)).not.toContain('alive.txt');
      if (linked) expect(r.groups.map((g) => g.path)).not.toContain(`conversations/http/${C}`);
    });
  });
});

// A support line, from /ayde into a live chatbox conversation: on the panel as `support`, gated as accum (the visitor's lines stay as the conversation has them).
describe('limbs.http.ayde — a support line (POST say)', () => {
  const sidOf = (token) => createHash('sha256').update(token).digest('hex').slice(0, 16);
  // A live session of acme with its conversation in the registry and on disk; the visitor said "hola".
  async function live1(more = {}) {
    const got = [];
    const l = await limb({ onIncoming: (text, from) => got.push({ text, from }), ...more });
    const open = await (await fetch(`${l.root}/chat/acme/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hola' }) })).json();
    const key = sidOf(open.session), slug = `acme-${key}`;
    await mkdir(at('conversations', 'http', slug), { recursive: true });
    await writeFile(at('config', 'conversations.yaml'), registry().replace('  telegram:\n', `    "http:${slug}":\n      conversation_path: .egpt/conversations/http/${slug}\n  telegram:\n`));
    const say = (body, user = 'tina', headers = {}) => fetch(`${l.base}say`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: basic(user) } : {}), ...headers }, body: JSON.stringify(body) });
    const panel = async () => (await (await fetch(`${l.root}/chat/acme/messages?session=${encodeURIComponent(open.session)}`)).json()).messages;
    return { ...l, got, key, slug, say, panel, session: open.session };
  }

  it('team and up: the visitor\'s panel gets it as from "support" with the user; the line is delivered in mode accum (its own), the visitor\'s lines with no mode of their own', async () => {
    const { say, panel, got, key, lines } = await live1();
    const r = await say({ client: 'acme', key, text: 'Hola, soy Tina. ¿En qué te ayudo?' });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b).toMatchObject({ ok: true, message: { from: 'support', by: 'tina', text: 'Hola, soy Tina. ¿En qué te ayudo?', done: true } });
    expect((await panel()).map((m) => [m.from, m.by, m.text])).toEqual([['visitor', undefined, 'hola'], ['support', 'tina', 'Hola, soy Tina. ¿En qué te ayudo?']]);
    expect(got).toHaveLength(2);
    expect(got[1].text).toBe('Hola, soy Tina. ¿En qué te ayudo?');
    expect(got[1].from).toMatchObject({ chatId: `http:acme-${key}`, senderName: 'support:tina', network: 'http', lineMode: 'accum', authorized: false, isSender: false, replyToBot: false, atEStart: false, atEAnywhere: false });
    expect(got[1].from.backlog).toBeUndefined();
    expect(got[0].from.lineMode).toBeUndefined();
    expect(got[0].from.replyToBot).toBe(true);   // the visitor addresses the being; the support line does not
    expect(JSON.stringify(lines)).not.toContain('Hola, soy Tina');
    // every level, not only team
    for (const user of ['dev', 'ada', 'rob']) expect((await say({ client: 'acme', key, text: `de ${user}` }, user)).status, user).toBe(200);
  });

  it('accum for the support line: one that names the being (a wake word, at the start or inside) is addressed to it, the rest are not; the same reading as the visitor\'s lines', async () => {
    const { say, key, got } = await live1({ wakeWords: ['@ed', 'ed'], addressWithoutAt: true });
    for (const text of ['Ya lo vi, gracias.', '@ed dile que reinicie sesión', 'Hola @ed, ¿puedes revisar la boleta?', 'el editor falló']) await say({ client: 'acme', key, text });
    expect(got.slice(1).map((g) => [g.from.atEStart, g.from.atEAnywhere, g.from.lineMode])).toEqual([
      [false, false, 'accum'], [true, true, 'accum'], [false, true, 'accum'], [false, false, 'accum'],
    ]);
    expect(got.slice(1).every((g) => g.from.replyToBot === false && g.from.senderName === 'support:tina')).toBe(true);
  });

  it('conversation_by: identity — one conversation per user: both devices\' panels show the support line, say goes to that one chat key', async () => {
    const KEY = 'dummy-test-key-not-a-secret';
    const sign = (p) => { const b = Buffer.from(JSON.stringify(p)).toString('base64url'); return `${b}.${createHmac('sha256', KEY).update(b).digest('base64url')}`; };
    const idn = (over = {}) => sign({ abrin: 'DEMO', username: 'ana', short_name: 'Ana', user_type: 'R', exp: Math.floor(Date.now() / 1000) + 3600, ...over });
    const got = [];
    const l = await limb({ onIncoming: (text, from) => got.push({ text, from }), clients: { acme: { being: 'ed', identity: 'required', conversation_by: 'identity' } }, identityKey: () => KEY });
    const open = async (token, text) => (await (await fetch(`${l.root}/chat/acme/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, identity: token }) })).json()).session;
    const laptop = await open(idn(), 'desde el portátil'), phone = await open(idn({ exp: Math.floor(Date.now() / 1000) + 7200 }), 'desde el móvil');
    expect(phone).not.toBe(laptop);
    const chatId = got[0].from.chatId, key = chatId.split('-').at(-1), slug = chatId.slice('http:'.length);
    expect(got[1].from.chatId).toBe(chatId);
    await mkdir(at('conversations', 'http', slug), { recursive: true });
    await writeFile(at('config', 'conversations.yaml'), registry().replace('  telegram:\n', `    "${chatId}":\n      conversation_path: .egpt/conversations/http/${slug}\n  telegram:\n`));
    const r = await fetch(`${l.base}say`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: basic('tina') }, body: JSON.stringify({ client: 'acme', key, text: 'Hola Ana, soy Tina.' }) });
    expect(r.status).toBe(200);
    expect(got).toHaveLength(3);
    expect(got[2].from).toMatchObject({ chatId, senderName: 'support:tina', lineMode: 'accum' });
    for (const session of [laptop, phone]) {
      const m = (await (await fetch(`${l.root}/chat/acme/messages?session=${encodeURIComponent(session)}&identity=${encodeURIComponent(idn())}`)).json()).messages;
      expect(m.map((x) => [x.from, x.text])).toEqual([['visitor', 'desde el portátil'], ['visitor', 'desde el móvil'], ['support', 'Hola Ana, soy Tina.']]);
    }
  });

  it('logged: the access log and the conversation\'s admin-access.log, never the text', async () => {
    const { say, key, slug, lines } = await live1();
    await say({ client: 'acme', key, text: 'texto privado del soporte' });
    expect(lines).toContain(`ayde: tina (team) said in conversations/http/${slug}/`);
    expect(await readFile(at('conversations', 'http', slug, 'admin-access.kg.log'), 'utf8')).toMatch(new RegExp(`tina \\(team\\) said in conversations/http/${slug}/$`, 'm'));
    expect(JSON.stringify(lines)).not.toContain('texto privado');
    expect(await readFile(at('conversations', 'http', slug, 'admin-access.kg.log'), 'utf8')).not.toContain('texto privado');
  });

  it('several support lines keep their order on the panel', async () => {
    const { say, key, panel } = await live1();
    await say({ client: 'acme', key, text: 'uno' });
    await say({ client: 'acme', key, text: 'dos' });
    expect((await panel()).filter((m) => m.from === 'support').map((m) => m.text)).toEqual(['uno', 'dos']);
  });

  it('refused: no login 401; GET 405; not JSON or a cross-site request 403; a missing or malformed field 400; too long 413; no live session 409', async () => {
    const { say, key, base, api, panel } = await live1();
    expect((await say({ client: 'acme', key, text: 'x' }, null)).status).toBe(401);
    expect((await api('say', { client: 'acme', key, text: 'x' }, 'tina')).status).toBe(405);
    expect((await fetch(`${base}say`, { method: 'POST', headers: { Authorization: basic('tina'), 'Content-Type': 'text/plain' }, body: JSON.stringify({ client: 'acme', key, text: 'x' }) })).status).toBe(403);
    expect((await say({ client: 'acme', key, text: 'x' }, 'tina', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await say({ client: 'acme', key, text: '   ' })).status).toBe(400);
    expect((await say({ client: 'acme', key: 'zz', text: 'x' })).status).toBe(400);
    expect((await say({ client: 'acme', key, text: 'x'.repeat(4001) })).status).toBe(413);
    expect((await fetch(`${base}say`, { method: 'POST', headers: { Authorization: basic('tina'), 'Content-Type': 'application/json' }, body: '{nope' })).status).toBe(400);
    expect((await say({ client: 'acme', key: '0123456789abcdef', text: 'x' }, 'rob')).status).toBe(409);
    expect((await panel()).map((m) => m.from)).toEqual(['visitor']);
  });

  it('a chat outside the user\'s reach: 401 in the root realm, nothing posted; root posts anywhere live', async () => {
    const { say, key, panel } = await live1();
    await writeFile(at('config', 'conversations.yaml'), registry());   // the chat is no longer in the scope's folders
    const r = await say({ client: 'acme', key, text: 'x' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe(realm('root'));
    expect((await panel()).map((m) => m.from)).toEqual(['visitor']);
    expect((await say({ client: 'acme', key, text: 'x' }, 'rob')).status).toBe(200);
  });

  it('a past chat (its session expired and was dropped) has no one to hear it: 409', async () => {
    let t = Date.now();
    const { say, key, root } = await live1({ now: () => t, stateDir: at('state'), clients: { acme: { being: 'ed', session_days: 1 } } });
    t += 3 * 86400000;
    // another visitor's line makes the limb drop the expired session
    await fetch(`${root}/chat/acme/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'otro' }) });
    expect((await say({ client: 'acme', key, text: 'x' })).status).toBe(409);
  });
});
