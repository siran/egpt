// app-limb-reply.test.mjs — POST /app/chats/<id>/messages {reply_to}: the line reaches the spine as a WhatsApp reply does
// (replyToId, rendered `[re #<id>]` by the identity; replyToBot/replyToBeing for a being's message), and the panel quotes it.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAppBridge } from '../src/bridges/app.mjs';
import { createAppDevices } from '../src/bridges/app-devices.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const live = [];
afterEach(async () => { while (live.length) await live.pop()(); });

const BEINGS = { egpt: { key: 'egpt', handle: 'e', name: 'E', emoji: '🐶' } };

async function limb() {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-app-reply-'));
  const devices = createAppDevices({ path: join(dir, 'app-devices.json') });
  const got = [];
  const port = await freeSafeHttpPort();
  const b = await startAppBridge({
    port, stateDir: dir, devices,
    node: () => ({ name: 'kg', version: '0.2.0' }), status: async () => ({ node: 'kg', beings: [] }),
    beingOf: (w) => BEINGS[w] ?? BEINGS.egpt, onChat: async () => {}, beingsFor: async () => Object.values(BEINGS),
    onIncoming: (text, from) => got.push({ text, from }), onLog: () => {},
  });
  live.push(async () => { await b.stop(); await devices.flush(); await rm(dir, { recursive: true, force: true }); });
  return { b, devices, got, port };
}

async function open() {
  const L = await limb();
  const base = `http://127.0.0.1:${L.port}/app/`;
  const paired = await (await fetch(`${base}pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: L.devices.issue('pixel').code, device: 'Pixel' }) })).json();
  const call = (method, path, body) => fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paired.token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const { id } = await (await call('POST', 'chats', { being: 'e' })).json();
  return { ...L, call, id };
}
const quiet = () => new Promise((r) => setTimeout(r, 50));

describe('a person\'s reply, POST /app/chats/<id>/messages {reply_to}', () => {
  it('to a being\'s message: replyToId, replyToBot, replyToBeing; the identity renders [re #id]; the panel quotes it', async () => {
    const L = await open();
    await L.b.send('listo, ¿sigo?\nsegunda línea', { chatId: L.id });
    const target = (await (await L.call('GET', `chats/${encodeURIComponent(L.id)}/messages?since=0`)).json()).messages[0];
    const r = await L.call('POST', `chats/${encodeURIComponent(L.id)}/messages`, { text: 'sí', reply_to: target.id });
    expect(r.status).toBe(200);
    expect((await r.json()).message.reply_to).toEqual({ id: target.id, from: 'e', text: 'listo, ¿sigo?' });
    await quiet();
    expect(L.got).toHaveLength(1);
    expect(L.got[0].text).toBe('sí');
    expect(L.got[0].from).toMatchObject({ replyToId: target.id, replyToBot: true, replyToBeing: 'egpt', authorized: true });
    const ev = createIdentity().build({ body: L.got[0].text, from: L.got[0].from });
    expect(ev).toMatchObject({ replyToId: target.id, replyToBeing: 'egpt', mention: { replyToBot: true } });
    expect(ev.line).toContain(`: [re #${target.id}] sí`);
    const again = (await (await L.call('GET', `chats/${encodeURIComponent(L.id)}/messages?since=0`)).json()).messages.at(-1);
    expect(again.reply_to.id).toBe(target.id);
  });

  it('to the operator\'s own line: the reply id rides, no being is named; a plain line has none; an unknown id is 404, nothing delivered', async () => {
    const L = await open();
    const post = (body) => L.call('POST', `chats/${encodeURIComponent(L.id)}/messages`, body);
    const own = (await (await post({ text: 'uno' })).json()).message;
    await post({ text: 'dos', reply_to: own.id });
    expect((await post({ text: 'tres', reply_to: 'nope' })).status).toBe(404);
    await quiet();
    expect(L.got.map((g) => g.text)).toEqual(['uno', 'dos']);
    expect(L.got[0].from.replyToId).toBeUndefined();
    expect(L.got[1].from.replyToId).toBe(own.id);
  });
});
