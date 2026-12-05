// app-commands.test.mjs — /<handle> pair [device] and /<handle> devices [revoke <device>] (src/spine/commands.mjs):
// operator-only, over the app limb's pairing store (app-devices.mjs). /<handle> peers over the notes syncer (notes-peers.mjs).
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCommands } from '../src/spine/commands.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';

const dirs = [];
afterEach(async () => { while (dirs.length) { const [dir, d] = dirs.pop(); await d.flush(); await rm(dir, { recursive: true, force: true }); } });

async function harness({ wired = true, publicUrl = 'https://kg.example/app', frontDoor = null, operatorName = null, notesPeers = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-commands-'));
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  dirs.push([dir, devices]);
  const sent = [];
  const cmds = createCommands({
    getConfig: () => ({ agents: { e: {} }, limbs: { app: { port: 1, ...(publicUrl ? { public_url: publicUrl } : {}), ...(frontDoor ? { front_door: frontDoor } : {}), ...(operatorName ? { operator_name: operatorName } : {}) } } }),
    send: async (chatId, text) => sent.push({ chatId, text }),
    exit: () => {},
    appDevices: wired ? devices : null,
    notesPeers,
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

describe('/<handle> peers', () => {
  // The syncer's surface as the command sees it (notes-peers.mjs; end to end in notes-peers.test.mjs).
  const fakePeers = () => {
    const calls = [];
    let peers = [];
    return {
      calls,
      list: () => peers,
      add: async (url, code) => {
        calls.push(['add', url, code]);
        if (code !== '12345678') throw Object.assign(new Error('the code was refused there (wrong, used or expired): ask for a new one'), { status: 400 });
        peers = [{ name: 'nu', url, status: 'pending', last_sync: null, last_error: null }];
        return { peer: { name: 'nu', url, status: 'pending' } };
      },
      remove: async (name) => { calls.push(['remove', name]); const p = peers.find((x) => x.name === name); peers = peers.filter((x) => x !== p); return p?.name ?? null; },
      set: (list) => { peers = list; },
    };
  };

  it('lists the peers with last sync and last error; add trades the code; remove; usage otherwise', async () => {
    const notesPeers = fakePeers();
    const { run, sent } = await harness({ notesPeers });
    await run('/e peers');
    expect(sent.at(-1).text).toBe('no notes peers — usage: /e peers · /e peers add <url> <code> · /e peers remove <name>');
    await run('/e peers add https://nu.example.org 12345678');
    expect(notesPeers.calls.at(-1)).toEqual(['add', 'https://nu.example.org', '12345678']);
    expect(sent.at(-1).text).toBe('peer nu added (https://nu.example.org): notes sync with it from here');
    await run('/e peers add https://nu.example.org 00000000');
    expect(sent.at(-1).text).toBe('peers: the code was refused there (wrong, used or expired): ask for a new one');
    notesPeers.set([
      { name: 'nu', url: 'https://nu.example.org', status: 'ok', last_sync: Date.UTC(2026, 11, 4, 22, 30), last_error: null },
      { name: 'edw', url: 'https://edw.example.org', status: 'offline', last_sync: null, last_error: 'not reachable — ECONNREFUSED' },
    ]);
    await run('/e peers');
    expect(sent.at(-1).text).toBe('notes peers:\n· nu — https://nu.example.org, ok, last sync 2026-12-04 22:30 UTC\n· edw — https://edw.example.org, offline, last sync never, last error: not reachable — ECONNREFUSED');
    await run('/e peers remove edw');
    expect(sent.at(-1).text).toMatch(/^peer edw removed \(its token here is gone; on edw, \/e devices revoke <this node> ends it there\)$/);
    await run('/e peers remove edw');
    expect(sent.at(-1).text).toBe('no peer "edw"');
    await run('/e peers add https://nu.example.org');
    expect(sent.at(-1).text).toMatch(/^usage: \/e peers · /);
  });

  it('operator only; no app limb: says so', async () => {
    const notesPeers = fakePeers();
    const { run, sent } = await harness({ notesPeers });
    expect(await run('/e peers add https://nu.example.org 12345678', { authorized: false })).toBe(false);
    expect(notesPeers.calls).toEqual([]);
    expect(sent).toEqual([]);
    const bare = await harness();
    await bare.run('/e peers');
    expect(bare.sent[0].text).toMatch(/app limb is not wired/);
  });
});
