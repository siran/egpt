// tests/browser-fresh.test.mjs — /<handle> browser fresh [group]: close the group's browser, move its chats to
// <group>-<YYMMDD-HHMM> in browsers.yaml, delete the old profile folder. Fake chrome host, temp EGPT_HOME.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { fakePipeChrome } from './fake-pipe-chrome.mjs';

const MB = 1024 * 1024;
const conv = (slug) => ({ slug, conversation_path: `.egpt/conversations/whatsapp/${slug}` });
const STATE = { contacts: { whatsapp: {
  '!admin': conv('eGPT Admin-2609121344'),
  '!fam': conv('Fam chat-2610200000'),
  '!fam2': conv('Fam two-2610200001'),
  '!free': conv('Unlisted-2601010000'),
} } };
const NAMES = { '!admin': 'eGPT Admin', '!fam': 'Fam chat', '!fam2': 'Fam two', '!free': 'Unlisted' };
const FAM = { key: 'Fam chat-2610200000', name: 'Fam chat', group: 'fam' };
const NOW = new Date(2026, 11, 17, 9, 5).getTime();   // local 2026-12-17 09:05
const TS = 'fam-261217-0905';

let home, createCommands, oldEnv;
beforeAll(async () => {
  oldEnv = process.env.EGPT_HOME;
  home = mkdtempSync(join(tmpdir(), 'egpt-fresh-'));
  process.env.EGPT_HOME = home;
  vi.resetModules();
  ({ createCommands } = await import('../src/spine/commands.mjs'));
});
afterAll(() => {
  if (oldEnv === undefined) delete process.env.EGPT_HOME; else process.env.EGPT_HOME = oldEnv;
  rmSync(home, { recursive: true, force: true });
});

let yamlFile, famDir;
beforeEach(() => {
  yamlFile = join(home, 'browsers.yaml');
  writeFileSync(yamlFile, YAML.stringify({ groups: { fam: ['Fam chat', 'Fam two'], other: ['Elsewhere'] } }));
  famDir = join(home, 'chrome', 'profiles', 'fam');
  mkdirSync(famDir, { recursive: true });
  writeFileSync(join(famDir, 'Cookies'), 'x');
});
const groupsNow = () => YAML.parse(readFileSync(yamlFile, 'utf8')).groups;

async function build({ removeDir, holder = () => null } = {}) {
  const { renameBrowserGroup, readBrowserGroups } = await import('../src/rooms-file.mjs');
  const fake = fakePipeChrome({ listTabs: async () => [] });
  const order = [], sent = [];
  const io = { path: yamlFile };
  const cmds = createCommands({
    getConfig: () => ({ node_name: 'kg', agents: { e: {} }, whatsapp: { chat_id: '!admin' }, chrome: { bin: 'C:/x/chrome.exe' } }),
    chromeHost: { ...fake.chromeHost, kill: (g) => { order.push(`close:${g}`); return fake.chromeHost.kill(g); } },
    profileHolder: holder, freeMem: () => 8192 * MB, rssOf: () => null, now: () => NOW,
    browserGroups: () => readBrowserGroups(io),
    renameGroup: (a, b) => renameBrowserGroup(a, b, io),
    removeDir: removeDir ?? (async (p) => { order.push('delete'); const { rm } = await import('node:fs/promises'); await rm(p, { recursive: true, force: true }); }),
    profileFolders: () => ['fam', 'other'],
    loadState: async () => STATE, writeState: async () => {},
    send: async (chatId, text) => sent.push({ chatId, text }),
    brains: { resolve: (name) => ({ name, type: 'ccode' }) },
  });
  const run = (chatId, body, extra = {}) => cmds.run({ chatId, chatName: NAMES[chatId], surface: 'whatsapp', authorized: true, commandHandle: 'e', body, ...extra });
  return { cmds, run, sent, order, ...fake };
}
const last = (w) => w.sent.at(-1).text;

describe('/browser fresh', () => {
  it('closes first, moves the chats to <group>-<ts>, drops the old group, deletes the folder', async () => {
    const w = await build();
    await w.cmds.startBrowser(FAM);
    await w.run('!admin', '/browser fresh fam');
    expect(w.order).toEqual(['close:fam', 'delete']);
    expect(groupsNow()).toEqual({ [TS]: ['Fam chat', 'Fam two'], other: ['Elsewhere'] });
    expect(existsSync(famDir)).toBe(false);
    expect(last(w)).toBe(`fam → ${TS} (Fam chat, Fam two): profile deleted`);
  });

  it('no group means this chat\'s group', async () => {
    const w = await build();
    await w.run('!fam', '/browser fresh');
    expect(groupsNow()[TS]).toEqual(['Fam chat', 'Fam two']);
    expect(groupsNow().fam).toBeUndefined();
    expect(existsSync(famDir)).toBe(false);
  });

  it('refuses brain and shared, one line each, changing nothing', async () => {
    const w = await build();
    await w.run('!admin', '/browser fresh brain');
    expect(last(w)).toMatch(/^browser fresh: the "brain" group is fixed/);
    await w.run('!free', '/browser fresh');
    expect(last(w)).toMatch(/^browser fresh: "shared" is the default/);
    await w.run('!free', '/browser fresh shared');
    expect(last(w)).toMatch(/^browser fresh: "shared" is the default/);
    expect(last(w).split('\n')).toHaveLength(1);
    expect(w.order).toEqual([]);
    expect(groupsNow().fam).toEqual(['Fam chat', 'Fam two']);
    expect(existsSync(famDir)).toBe(true);
  });

  it('a locked delete is reported, the folder stays, the yaml still moves', async () => {
    const w = await build({ removeDir: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
    await w.run('!admin', '/browser fresh fam');
    expect(last(w)).toContain(`fam → ${TS}`);
    expect(last(w)).toMatch(/profile NOT deleted \(EBUSY\)/);
    expect(groupsNow()[TS]).toEqual(['Fam chat', 'Fam two']);
    expect(groupsNow().fam).toBeUndefined();
    expect(existsSync(famDir)).toBe(true);
  });

  it('a Chrome that never lets go of the profile changes nothing', async () => {
    const w = await build({ holder: () => 'pid 7' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const p = w.run('!admin', '/browser fresh fam');
      let done = false;
      p.then(() => { done = true; });
      for (let i = 0; i < 200 && !done; i++) { await vi.advanceTimersByTimeAsync(250); await new Promise((r) => setImmediate(r)); }
      await p;
      expect(last(w)).toMatch(/has not exited \(pid 7\) — nothing changed/);
      expect(groupsNow().fam).toBeDefined();
      expect(existsSync(famDir)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('a non-operator is refused', async () => {
    const w = await build();
    await w.run('!fam', '/browser fresh', { authorized: false, isSender: false, senderId: '@x:y' });
    expect(w.sent.some((s) => /fresh/.test(s.text) && /→/.test(s.text))).toBe(false);
    expect(groupsNow().fam).toBeDefined();
    expect(existsSync(famDir)).toBe(true);
    expect(w.order).toEqual([]);
  });
});
