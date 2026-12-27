// app-pics.test.mjs — the pictures of the app's conversations (src/spine/app-pics.mjs): which picture, from where it may be
// read, its version key, the index kept on disk and how often Beeper is asked; on temp folders and fake ports.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAppPics, beeperMediaRoots, PIC_MAX_BYTES } from '../src/spine/app-pics.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000', 'hex');
const JPG = Buffer.from('ffd8ffe000104a464946', 'hex');
let dir, media, t, walks, lists, served;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'egpt-pics-'));
  media = join(dir, 'BeeperTexts', 'media');
  await mkdir(media, { recursive: true });
  for (const [name, bytes] of [['group.png', PNG], ['ada.jpg', JPG], ['two.png', PNG], ['notes.png', Buffer.from('<svg/>')], ['big.png', Buffer.concat([PNG, Buffer.alloc(PIC_MAX_BYTES)])]]) await writeFile(join(media, name), bytes);
  await writeFile(join(dir, 'outside.png'), PNG);
  t = 0; walks = 0; served = [];
  lists = { primary: [], secondary: [] };
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const at = (name) => pathToFileURL(join(media, name)).href;
const chat = (id, type, more = {}) => ({ id: `!${id}:beeper.local`, type, accountID: 'whatsapp.test', ...more });
const other = (imgURL) => ({ participants: { items: [{ isSelf: true, imgURL: at('two.png') }, { isSelf: false, imgURL }] } });
const port = (account) => ({ listChatsRaw: async () => { walks++; return lists[account]; }, assetBytes: async (url) => { served.push([account, url]); return PNG; } });
const make = (more = {}) => {
  const ports = { primary: port('primary'), secondary: port('secondary') };
  return createAppPics({ dir: join(dir, 'state'), sources: () => Object.entries(ports).map(([account, p]) => ({ account, port: p })), roots: () => [media], now: () => t, ...more });
};

describe('which picture', () => {
  it('the chat\'s own, else the other person\'s of a 1:1; the primary\'s chat first, else the secondary\'s; a group is said to be one', async () => {
    lists.primary = [chat('g', 'group', { imgURL: join(media, 'group.png') }), chat('one', 'single', other(at('ada.jpg'))), chat('bare', 'group', other(at('ada.jpg'))), chat('shared', 'single')];
    lists.secondary = [chat('shared', 'single', { imgURL: 'mxc://beeper.local/abc' }), chat('one', 'single', { imgURL: at('two.png') })];
    const pics = make();
    expect(pics.info('whatsapp/g')).toEqual({});
    await pics.refresh();
    expect(pics.info('whatsapp/g')).toEqual({ pic: expect.stringMatching(/^[\w-]{12}$/), group: true });
    expect(pics.info('whatsapp/bare')).toEqual({ group: true });
    expect(await pics.read('whatsapp/g')).toMatchObject({ type: 'image/png', bytes: PNG });
    expect(await pics.read('whatsapp/one')).toMatchObject({ type: 'image/jpeg', bytes: JPG });
    expect(await pics.read('whatsapp/shared')).toMatchObject({ type: 'image/png' });
    expect(served).toEqual([['secondary', 'mxc://beeper.local/abc']]);
    expect(await pics.read('whatsapp/bare')).toBeNull();
    for (const nothing of ['', 'whatsapp/no', '__proto__', '../outside.png']) expect(await pics.read(nothing)).toBeNull();
  });

  it('only from Beeper\'s media folders, only an image, only up to the cap', async () => {
    lists.primary = [chat('out', 'group', { imgURL: join(dir, 'outside.png') }), chat('climb', 'group', { imgURL: `${at('group.png').replace('group.png', '')}../../outside.png` }),
      chat('svg', 'group', { imgURL: at('notes.png') }), chat('big', 'group', { imgURL: at('big.png') }), chat('web', 'group', { imgURL: 'https://example.test/a.png' })];
    const pics = make();
    await pics.refresh();
    for (const id of ['out', 'climb', 'svg', 'big', 'web']) expect(await pics.read(`whatsapp/${id}`), id).toBeNull();
    expect(pics.info('whatsapp/web')).toEqual({ group: true });
  });

  it('kept on disk: a restart has it with no walk; Beeper asked again only after a while; a new URL, a new version', async () => {
    lists.primary = [chat('g', 'group', { imgURL: at('group.png') })];
    const pics = make();
    let told = 0;
    pics.onChange(() => told++);
    await pics.refresh();
    const first = await pics.read('whatsapp/g');
    expect([walks, told]).toEqual([2, 1]);
    const again = make();
    expect(again.info('whatsapp/g')).toEqual({ pic: first.version, group: true });
    expect((await readdir(join(dir, 'state'))).filter((n) => n.endsWith('.pic'))).toEqual([`${first.version}.pic`]);
    lists.primary = [chat('g', 'group', { imgURL: at('two.png') })];
    lists.secondary = [chat('x', 'single')];
    await pics.refresh();
    expect(walks).toBe(2);
    t += 5 * 60_000;
    await pics.refresh();
    expect([walks, told]).toEqual([4, 2]);
    expect(pics.info('whatsapp/g').pic).not.toBe(first.version);
  });

  it('a Beeper that does not answer loses nothing', async () => {
    lists.primary = [chat('g', 'group', { imgURL: at('group.png') })];
    const pics = make();
    await pics.refresh();
    const was = pics.info('whatsapp/g');
    lists.primary = [];
    t += 5 * 60_000;
    await pics.refresh();
    expect(pics.info('whatsapp/g')).toEqual(was);
  });

  it('a Telegram bot chat: the Bot API\'s photo, asked once a day, only for the chats listed', async () => {
    const asked = [];
    const bot = { chatPhoto: async (id) => { asked.push(id); return id === 'tg:-5' ? { group: true, key: 'u1', fileId: 'f1' } : null; }, fileBytes: async () => JPG };
    const pics = make({ telegram: () => bot });
    await pics.refresh(['telegram/tg:-5', 'telegram/tg:6', 'whatsapp/g']);
    await pics.refresh(['telegram/tg:-5', 'telegram/tg:6']);
    expect(asked).toEqual(['tg:-5', 'tg:6']);
    expect(pics.info('telegram/tg:-5')).toEqual({ pic: expect.any(String), group: true });
    expect(await pics.read('telegram/tg:-5')).toMatchObject({ type: 'image/jpeg' });
    expect(pics.info('telegram/tg:6')).toEqual({});
  });

  it('a person in a conversation: by the id the chat\'s stats give the name, else the name; a name that is two people\'s has none', async () => {
    const p = (id, fullName, img, more = {}) => ({ id, fullName, ...(img ? { imgURL: at(img) } : {}), ...more });
    lists.primary = [chat('g', 'group', { participants: { items: [p('@me', 'Zed', 'two.png', { isSelf: true }), p('@ada', 'Saved As Ada', 'ada.jpg'), p('@bo', 'Bo', 'group.png'),
      p('@s1', 'Sam', 'two.png'), p('@s2', 'Sam', 'group.png'), p('@cy', 'Cy', null)] } })];
    const asked = [];
    const pics = make({ members: async (c) => { asked.push(c); return [['@ada', 'Ada']]; } });
    await pics.refresh();
    expect(pics.person('whatsapp/g', 'Ada')).toEqual({});
    await pics.people('whatsapp/g');
    expect(await pics.read('whatsapp/g', 'Ada')).toMatchObject({ type: 'image/jpeg', bytes: JPG, version: pics.person('whatsapp/g', 'Ada').pic });
    expect(await pics.read('whatsapp/g', 'Bo')).toMatchObject({ bytes: PNG });
    for (const name of ['Sam', 'Cy', 'Zed', 'Nobody', '']) expect(pics.person('whatsapp/g', name), name).toEqual({});
    expect(await pics.read('whatsapp/../x', 'Ada')).toBeNull();
    expect(asked).toEqual(['whatsapp/g']);
  });

  it('a person in a Telegram bot chat: the Bot API\'s profile photo of their id, asked once a day', async () => {
    const asked = [];
    const bot = { chatPhoto: async () => ({ group: true }), userPhoto: async (id) => { asked.push(id); return id === '11' ? { key: 'k11', fileId: 'f11' } : {}; }, fileBytes: async () => JPG };
    const pics = make({ telegram: () => bot, members: async () => [['11', 'Ada'], ['12', 'Bo']] });
    await pics.people('telegram/tg:-5');
    await pics.refresh();
    await pics.refresh(['telegram/tg:-5']);
    expect(asked).toEqual(['11', '12']);
    expect(await pics.read('telegram/tg:-5', 'Ada')).toMatchObject({ type: 'image/jpeg' });
    expect(pics.person('telegram/tg:-5', 'Bo')).toEqual({});
  });

  it('the media folders: the default profile and the profiles under the node\'s state', async () => {
    await mkdir(join(dir, 'state', 'x-beeper'), { recursive: true });
    await mkdir(join(dir, 'state', 'other'), { recursive: true });
    expect(beeperMediaRoots(dir, { platform: 'win32', env: { APPDATA: join(dir, 'ad') } }))
      .toEqual([join(dir, 'ad', 'BeeperTexts', 'media'), join(dir, 'state', 'x-beeper', 'media'), join(dir, 'state', 'x-beeper', 'userdata', 'media')]);
  });
});
