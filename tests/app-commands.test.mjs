// app-commands.test.mjs — /<handle> pair [device] and /<handle> devices [revoke <device>] (src/spine/commands.mjs):
// operator-only, over the app limb's pairing store (app-devices.mjs).
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCommands } from '../src/spine/commands.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';

const dirs = [];
afterEach(async () => { while (dirs.length) { const [dir, d] = dirs.pop(); await d.flush(); await rm(dir, { recursive: true, force: true }); } });

async function harness({ wired = true, publicUrl = 'https://kg.example/app', frontDoor = null, operatorName = null, mcp = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-commands-'));
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  dirs.push([dir, devices]);
  const sent = [];
  const cmds = createCommands({
    getConfig: () => ({ agents: { e: {} }, limbs: { ...(mcp ? { mcp } : {}), app: { port: 1, ...(publicUrl ? { public_url: publicUrl } : {}), ...(frontDoor ? { front_door: frontDoor } : {}), ...(operatorName ? { operator_name: operatorName } : {}) } } }),
    send: async (chatId, text) => sent.push({ chatId, text }),
    exit: () => {},
    appDevices: wired ? devices : null,
    dueFor: () => ({ due: false }),
  });
  const run = async (body, ev = { authorized: true }) => {
    const typed = cmds.commandOf({ body, chatId: '!admin', surface: 'whatsapp', ...ev });
    if (!(await cmds.isCommand(typed))) return false;
    await cmds.run(typed);
    return true;
  };
  return { cmds, devices, sent, run };
}

describe('/<handle> pair', () => {
  it('the operator gets a one-time 8-digit code and the node URL; the code pairs that device name', async () => {
    const { run, sent, devices } = await harness();
    expect(await run('/e pair tablet')).toBe(true);
    expect(sent).toHaveLength(1);
    const code = /pairing code for "tablet": (\d{8})\n/.exec(sent[0].text)?.[1];
    expect(code).toBeTruthy();
    expect(sent[0].text).toMatch(/valid once, until \d\d:\d\d UTC \(10 minutes\)/);
    expect(sent[0].text).toContain('node URL: https://kg.example/app');
    expect(devices.pair({ code, device: 'Pixel' }).device).toBe('tablet');
  });

  it('no public_url: the reply says so', async () => {
    const { run, sent } = await harness({ publicUrl: null });
    await run('/e pair');
    expect(sent[0].text).toMatch(/^pairing code: \d{8}\n/);
    expect(sent[0].text).toContain('limbs.app.public_url is not set');
  });

  it('no public_url but a front door: names https://<domain>, with the port when it is not 443', async () => {
    const a = await harness({ publicUrl: null, frontDoor: { caddy: { domain: 'nu.example.org' } } });
    await a.run('/e pair');
    expect(a.sent[0].text).toMatch(/node URL: https:\/\/nu\.example\.org$/m);
    const b = await harness({ publicUrl: null, frontDoor: { caddy: { domain: 'nu.example.org', port: 8443 } } });
    await b.run('/e pair');
    expect(b.sent[0].text).toMatch(/node URL: https:\/\/nu\.example\.org:8443$/m);
  });

  it('revoke all: every device, guests too, named; says so when none, and when it is the typing device', async () => {
    const { run, sent, devices } = await harness();
    await run('/e devices revoke all');
    expect(sent.at(-1).text).toBe('no paired devices');
    const a = devices.pair({ code: devices.issue('pixel').code });
    const g = devices.pair({ code: devices.issue(null, { guest: 'Maria' }).code });
    await run('/e devices revoke all');
    expect(sent.at(-1).text).toBe('revoked 2: pixel, guest:maria');
    expect(devices.auth(a.token)).toBeNull();
    expect(devices.auth(g.token)).toBeNull();
    expect(devices.list()).toEqual([]);
    devices.pair({ code: devices.issue('tablet').code });
    await run('/e devices revoke all', { authorized: true, appDevice: 'Tablet' });
    expect(sent.at(-1).text).toBe('revoked 1: tablet — including this device (Tablet); it must pair again');
  });

  it('is not a command for someone who is not the operator', async () => {
    const { run, sent } = await harness();
    expect(await run('/e pair', { authorized: false, isSender: false })).toBe(false);
    expect(sent).toEqual([]);
  });

  it('no app limb: says so', async () => {
    const { run, sent } = await harness({ wired: false });
    await run('/e pair');
    expect(sent[0].text).toMatch(/app limb is not wired/);
  });
});

describe('/<handle> pair guest <name> (v1.0)', () => {
  it('a guest code: the person, its id and role in the reply; the code pairs a guest device for that person', async () => {
    const { run, sent, devices } = await harness();
    expect(await run('/e pair guest Maria')).toBe(true);
    const code = /^pairing code for guest Maria \(guest:maria, role guest\): (\d{8})\n/.exec(sent[0].text)?.[1];
    expect(code).toBeTruthy();
    expect(sent[0].text).toContain('node URL: https://kg.example/app');
    expect(sent[0].text).toContain('allowed_users names guest:maria or guest:*');
    expect(devices.pair({ code, device: 'Pixel 7' })).toMatchObject({ device: 'guest:maria', role: 'guest', person: 'Maria' });
  });

  it('no name, a name with no letters, or the operator\'s own name: usage, no code', async () => {
    const { run, sent } = await harness({ operatorName: 'An' });
    for (const line of ['/e pair guest', '/e pair guest ¿?', '/e pair guest an']) {
      await run(line);
      expect(sent.at(-1).text, line).toMatch(/^usage: \/e pair guest <name>/);
    }
    expect(sent.some((m) => /\d{8}/.test(m.text))).toBe(false);
  });

  it('is not a command for a guest (authorized: false)', async () => {
    const { run, sent } = await harness();
    expect(await run('/e pair guest Juan', { authorized: false, isSender: false, senderId: 'guest:maria' })).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('/<handle> pair name <name>', () => {
  it('a one-time code for the name: it claims that name, pairs no device, and says where it goes', async () => {
    const { run, sent, devices } = await harness();
    expect(await run('/e pair name An')).toBe(true);
    const code = /^code for the name An: (\d{8})\nvalid once, until \d\d:\d\d UTC \(10 minutes\)\nits owner types it on the open connector's sign-in page with the name and a new password; it pairs no device$/.exec(sent[0].text)?.[1];
    expect(code).toBeTruthy();
    expect(devices.pair({ code, device: 'x' })).toBeNull();
    expect(await devices.claimName({ name: 'an', password: 'una clave larga', code })).toMatchObject({ ok: true, key: 'an' });
  });

  it('no name: usage, no code; a stranger is not heard', async () => {
    const { run, sent } = await harness();
    await run('/e pair name');
    await run('/e pair name ¿?');
    expect(sent.map((m) => m.text)).toEqual([expect.stringMatching(/^usage: \/e pair name <name>/), expect.stringMatching(/^usage: \/e pair name <name>/)]);
    expect(await run('/e pair name An', { authorized: false, isSender: false })).toBe(false);
  });

  it('typed in an open connector\'s conversation: no code, ask in a private chat', async () => {
    const { run, sent } = await harness({ mcp: { public: { being: 'e', open: true, group: 'tg:-1' } } });
    await run('/e pair name An', { authorized: true, chatId: 'mcp:public' });
    expect(sent).toEqual([{ chatId: 'mcp:public', text: 'not here: this chat is public and would show the code. Ask for it in a private chat' }]);
  });
});

describe('/<handle> devices', () => {
  it('lists the paired devices, revokes one, says when there is none', async () => {
    const { run, sent, devices } = await harness();
    await run('/e devices');
    expect(sent.at(-1).text).toBe('no paired devices — /e pair [device]');
    const a = devices.pair({ code: devices.issue('pixel').code });
    devices.pair({ code: devices.issue('tablet').code });
    await run('/e devices');
    expect(sent.at(-1).text).toMatch(/^paired devices:\n· pixel — operator, paired .+ UTC, last seen .+ UTC\n· tablet — operator, /);
    devices.pair({ code: devices.issue(null, { guest: 'Maria' }).code });
    await run('/e devices');
    expect(sent.at(-1).text).toMatch(/\n· guest:maria — guest Maria, paired .+ UTC, last seen .+ UTC$/);
    expect(sent.at(-1).text).not.toContain(a.token);
    await run('/e devices revoke pixel');
    expect(sent.at(-1).text).toBe('device "pixel" revoked');
    expect(devices.auth(a.token)).toBeNull();
    await run('/e devices revoke pixel');
    expect(sent.at(-1).text).toBe('no paired device "pixel"');
    await run('/e devices revoke');
    expect(sent.at(-1).text).toMatch(/^usage: /);
  });

  it('is not a command for someone who is not the operator', async () => {
    const { run, sent } = await harness();
    expect(await run('/e devices', { authorized: false })).toBe(false);
    expect(sent).toEqual([]);
  });
});
