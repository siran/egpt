// Worker-spine text-to-speech: HMAC auth, voice whitelist (path-traversal guard), the
// piper/ffmpeg failure path, and the client round-trip / error contract. Mirrors
// tests/transcriptor.test.mjs's DI-injection shape — no real python/piper/ffmpeg process
// is spawned and no real port is exposed beyond an ephemeral loopback listener (freeSafeHttpPort).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  startSynthesizerServer, synthesizeViaEndpoint, transcodeToOpus,
} from '../src/tools/synthesizer.mjs';
import { signAudio } from '../src/tools/transcriptor.mjs';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';

const KEY = 'dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMDA';   // base64url, any 32ish bytes
const OTHER_KEY = 'b3RoZXIta2V5LW90aGVyLWtleS1vdGhlci0wMA';

let voicesDir, server, servers;
beforeEach(() => {
  voicesDir = mkdtempSync(join(tmpdir(), 'egpt-synth-voices-'));
  writeFileSync(join(voicesDir, 'es_MX-claude-high.onnx'), 'fake-model-bytes');
  servers = [];
});
afterEach(() => {
  for (const s of servers) s.close();
  rmSync(voicesDir, { recursive: true, force: true });
});

async function startServer(extra = {}) {
  const calls = [];
  const s = await startSynthesizerServer({
    port: await freeSafeHttpPort(), bind: '127.0.0.1', keyB64: KEY,
    pythonPath: 'C:\\fake\\python.exe', voicesDir,
    synthesize: async (text, opts) => { calls.push({ text, ...opts }); return Buffer.from('fake-ogg-bytes'); },
    ...extra,
  });
  servers.push(s);
  return { s, calls, endpoint: `http://127.0.0.1:${s.port}` };
}

describe('synthesizer server', () => {
  it('round-trips text+voice and returns audio bytes', async () => {
    const { calls, endpoint } = await startServer();
    const audio = await synthesizeViaEndpoint('hola mundo', 'es_MX-claude-high', { endpoint, keyB64: KEY });
    expect(Buffer.compare(audio, Buffer.from('fake-ogg-bytes'))).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toBe('hola mundo');
    expect(calls[0].modelPath).toBe(join(voicesDir, 'es_MX-claude-high.onnx'));
  });

  it('rejects missing, wrong-key, and stale signatures', async () => {
    const { endpoint } = await startServer();
    const body = Buffer.from(JSON.stringify({ text: 'hi', voice: 'es_MX-claude-high' }));
    const post = (headers) => fetch(`${endpoint}/v1/synthesize`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

    expect((await post({})).status).toBe(401);                                   // unsigned

    const ts = Date.now();
    expect((await post({ 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(OTHER_KEY, ts, body) })).status).toBe(401);   // wrong key

    const stale = Date.now() - 120_000;
    expect((await post({ 'x-egpt-ts': String(stale), 'x-egpt-sig': signAudio(KEY, stale, body) })).status).toBe(401);   // stale

    // tampered body: signed over different bytes
    expect((await post({ 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(KEY, ts, Buffer.from('other')) })).status).toBe(401);
  });

  it('rejects a voice not present in voicesDir → 400, never invokes synthesize', async () => {
    const { calls, endpoint } = await startServer();
    const audio = Buffer.from(JSON.stringify({ text: 'hi', voice: 'not-a-real-voice' }));
    const ts = Date.now();
    const res = await fetch(`${endpoint}/v1/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(KEY, ts, audio) },
      body: audio,
    });
    expect(res.status).toBe(400);
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('rejects a path-traversal-shaped voice value → 400, never invokes synthesize', async () => {
    const { calls, endpoint } = await startServer();
    const body = Buffer.from(JSON.stringify({ text: 'hi', voice: '../../../../etc/passwd' }));
    const ts = Date.now();
    const res = await fetch(`${endpoint}/v1/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(KEY, ts, body) },
      body,
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('a fake piper/ffmpeg failure → 500 with a JSON error body', async () => {
    const { endpoint } = await startServer({
      synthesize: async () => { throw new Error('piper produced no output file'); },
    });
    const body = Buffer.from(JSON.stringify({ text: 'hi', voice: 'es_MX-claude-high' }));
    const ts = Date.now();
    const res = await fetch(`${endpoint}/v1/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(KEY, ts, body) },
      body,
    });
    expect(res.status).toBe(500);
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(j.error).toMatch(/piper produced no output file/);
  });
});

describe('synthesizer engine selection', () => {
  const post = (endpoint) => fetch(`${endpoint}/v1/synthesize`, (() => {
    const body = Buffer.from(JSON.stringify({ text: 'hola', voice: 'es_MX-claude-high' }));
    const ts = Date.now();
    return { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-egpt-ts': String(ts), 'x-egpt-sig': signAudio(KEY, ts, body) }, body };
  })());
  const kokoro = { voice: 'ef_dora', lang: 'es', modelPath: 'k.onnx', voicesPath: 'v.bin' };

  it('defaults to piper; kokoro is never called', async () => {
    const kcalls = [];
    const { endpoint, calls } = await startServer({ synthesizeKokoro: async (t) => { kcalls.push(t); return Buffer.from('k'); } });
    const res = await post(endpoint);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('fake-ogg-bytes');
    expect(calls).toHaveLength(1);
    expect(kcalls).toHaveLength(0);
  });

  it('engine kokoro renders with the configured kokoro voice, piper untouched', async () => {
    const kcalls = [];
    const { endpoint, calls } = await startServer({
      engine: 'kokoro', kokoro,
      synthesizeKokoro: async (text, opts) => { kcalls.push({ text, ...opts }); return Buffer.from('kokoro-ogg'); },
    });
    const res = await post(endpoint);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('kokoro-ogg');
    expect(kcalls).toHaveLength(1);
    expect(kcalls[0]).toMatchObject({ text: 'hola', voice: 'ef_dora', lang: 'es', modelPath: 'k.onnx', voicesPath: 'v.bin' });
    expect(calls).toHaveLength(0);
  });

  it('kokoro failure falls back to piper for that request and logs one line', async () => {
    const logs = [];
    const { endpoint, calls } = await startServer({
      engine: 'kokoro', kokoro, onLog: (m) => logs.push(m),
      synthesizeKokoro: async () => { throw new Error('kokoro produced no output file'); },
    });
    const res = await post(endpoint);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('fake-ogg-bytes');
    expect(calls).toHaveLength(1);
    expect(logs.filter((m) => /falling back to piper/.test(m))).toHaveLength(1);
  });

  it('kokoro without Piper configured: renders; a kokoro failure is a plain 500, no fallback', async () => {
    const kcalls = [];
    const logs = [];
    const solo = { engine: 'kokoro', pythonPath: undefined, voicesDir: undefined, kokoro: { ...kokoro, pythonPath: '/fake/py' }, onLog: (m) => logs.push(m) };
    const ok = await startServer({ ...solo, synthesizeKokoro: async (t, o) => { kcalls.push(o); return Buffer.from('kokoro-ogg'); } });
    expect(Buffer.from(await (await post(ok.endpoint)).arrayBuffer()).toString()).toBe('kokoro-ogg');
    expect(kcalls[0].pythonPath).toBe('/fake/py');

    const bad = await startServer({ ...solo, synthesizeKokoro: async () => { throw new Error('boom'); } });
    const res = await post(bad.endpoint);
    expect(res.status).toBe(500);
    expect(bad.calls).toHaveLength(0);
    expect(logs.filter((m) => /falling back/.test(m))).toHaveLength(0);
  });

  it('piper engine without Piper configured refuses to start', async () => {
    await expect(startServer({ pythonPath: undefined })).rejects.toThrow(/required for engine piper/);
  });

  it('rejects an unknown engine at start', async () => {
    await expect(startServer({ engine: 'bark' })).rejects.toThrow(/unknown engine/);
  });
});

describe('synthesizeViaEndpoint (main-spine client side)', () => {
  it('throws with the server error message on a non-audio / failure response', async () => {
    const { endpoint } = await startServer({ synthesize: async () => { throw new Error('boom'); } });
    await expect(synthesizeViaEndpoint('hi', 'es_MX-claude-high', { endpoint, keyB64: KEY })).rejects.toThrow(/500/);
  });

  it('throws on a wrong signing key (server rejects, client sees 401)', async () => {
    const { endpoint } = await startServer();
    await expect(synthesizeViaEndpoint('hi', 'es_MX-claude-high', { endpoint, keyB64: OTHER_KEY })).rejects.toThrow(/401/);
  });

  it('throws on timeout against an unreachable endpoint', async () => {
    await expect(
      synthesizeViaEndpoint('hi', 'es_MX-claude-high', { endpoint: 'http://127.0.0.1:9', keyB64: KEY, timeoutMs: 500 })
    ).rejects.toThrow();
  });
});

describe('transcodeToOpus — the one ffmpeg → Opus/ogg call', () => {
  it('music by default (libopus 64k, no voip); the synthesizer asks for voip at 24k', async () => {
    const calls = [];
    const run = async (cmd, args) => { calls.push([cmd, args]); };
    await transcodeToOpus('/opt/ffmpeg', 'in.wav', 'out.ogg', { run });
    await transcodeToOpus('/opt/ffmpeg', 'in.wav', 'out.ogg', { bitrate: '24k', voip: true, run });
    const head = ['-hide_banner', '-loglevel', 'error', '-y', '-i', 'in.wav', '-af', 'asetpts=N/SR/TB', '-c:a', 'libopus', '-b:a'];
    expect(calls).toEqual([
      ['/opt/ffmpeg', [...head, '64k', 'out.ogg']],
      ['/opt/ffmpeg', [...head, '24k', '-application', 'voip', 'out.ogg']],
    ]);
  });
});
