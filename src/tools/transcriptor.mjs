// Transcription on a worker node over the LAN. The main spine uses it when config
// `transcription_endpoint` is set and falls back to local whisper on any failure or timeout.
// Audio bytes are POSTed, so the worker holds no conversation context. The worker binds
// 127.0.0.1 unless `transcriptor.bind` says otherwise; never expose it to the internet.
// Auth: HMAC-SHA256 over `${ts}.${sha256(body)}` with bus.key (copied to the worker); the key
// never travels and a signature is fresh for 60s.
//
// Protocol:
//   GET  /v1/health               200 { ok, role: 'transcriptor' }   (no auth)
//   GET  /v1/transcript/<sha256>  200 { ok, transcript, durationSec, ms } if decoded or being
//        decoded (waits for it); 404 { ok: false, error: 'unknown' }; 401. Signed over the sha.
//   POST /v1/transcribe <bytes>   200 { ok, transcript, ms }; headers x-egpt-ts (epoch ms) and
//        x-egpt-sig (base64url HMAC); 401, 413 too big, 422 nothing produced.
//   PUT  /v1/transcript/<sha256>  200 { ok, stored }: a sha decoded elsewhere. JSON body
//        { sha, transcript, durationSec? }, signed as a POST of it, the sha inside so neither
//        can be swapped. Idempotent. 400 sha mismatch or bad json, 401, 422 empty.

import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyFromString } from './bus-sign.mjs';
import { transcribeAudioFile } from './transcribe.mjs';
import { createTurns } from './whisper-server.mjs';
import { createDecodeOnce, fileStore, sha256Hex } from './decode-once.mjs';

export const TRANSCRIPTOR_DEFAULT_PORT = 23390;
const MAX_BODY_BYTES = 50 * 1024 * 1024;   // the largest file the app takes
const BEAT_MS = 10_000;
const SIG_MAX_AGE_MS = 60_000;
const CLIENT_TIMEOUT_MS = 45_000;          // the longest a worker may stay silent
const MEMORY_FILE = 'transcriptor-decoded.json';   // the worker's decoded transcripts, in the node's state/

export function signAudio(keyB64, tsMs, bodyBytes) {
  return _signSha(keyB64, tsMs, sha256Hex(bodyBytes));
}

// The one HMAC. A POST signs the audio it carries; a lookup signs the sha it asks about.
function _signSha(keyB64, tsMs, sha) {
  return createHmac('sha256', Buffer.from(keyFromString(keyB64)))
    .update(`${tsMs}.${sha}`)
    .digest('base64url');
}

function _sigOk(keyB64, tsMs, sha, sig) {
  if (!sig || !tsMs) return false;
  if (Math.abs(Date.now() - Number(tsMs)) > SIG_MAX_AGE_MS) return false;
  const expect = Buffer.from(_signSha(keyB64, tsMs, sha));
  const got = Buffer.from(String(sig));
  return expect.length === got.length && timingSafeEqual(expect, got);
}

// The worker's HTTP server. `audioCfg` is the worker's own audio_transcribe block.
// Returns { port, close }.
export async function startTranscriptorServer({
  port = TRANSCRIPTOR_DEFAULT_PORT,
  bind = '127.0.0.1',
  keyB64,
  audioCfg = {},
  transcribe = transcribeAudioFile,
  stateDir = null,                          // the node's state/ folder: where the memory of decoded transcripts lives
  beatMs = BEAT_MS,
  onLog = () => {},
} = {}) {
  if (!keyB64) throw new Error('startTranscriptorServer: keyB64 (bus.key) is required');

  // One decode at a time: concurrent decodes page the box out, and whisper-server corrupts its
  // state. Requests queue FIFO (createTurns); `waiting` counts those in flight or queued. A
  // caller that gives up while queued loses its turn.
  // One decode per bytes (decode-once.mjs): the same note arrives from several nodes and
  // connections, so a duplicate waits for the first and recent results are reused. A queued
  // decode is skipped only when every waiter has left. With stateDir the memory persists, so
  // lookups after a restart need no decode.
  const take = createTurns();
  let waiting = 0;
  const decodeOnce = createDecodeOnce({ store: stateDir ? fileStore(join(stateDir, MEMORY_FILE), (m) => onLog(`transcriptor: ${m}`)) : null });

  // job.waiters counts the requests waiting; if all leave before its turn, job.cancel() settles
  // it empty so nothing joins it.
  function enqueue(body, from, t0) {
    const job = { waiters: 0, started: false, cancelled: false };
    const position = waiting;
    waiting += 1;
    if (position > 0) onLog(`transcriptor: ${body.length}b from ${from} waits — queue position ${position}`);
    const turn = take();
    job.result = new Promise((resolve, reject) => {
      job.cancel = () => { job.cancelled = true; resolve(null); };
      (async () => {
        await turn.ready;
        if (job.cancelled) { turn.release(); return null; }
        job.started = true;
        const waited = Date.now() - t0;
        // No extension needed: ffmpeg sniffs the container.
        const tmp = join(tmpdir(), `egpt-transcriptor-${randomBytes(8).toString('hex')}.audio`);
        const t1 = Date.now();
        try {
          await writeFile(tmp, body);
          const vmeta = {};
          const transcript = await transcribe(tmp, audioCfg, onLog, vmeta, turn.between);
          if (!transcript) onLog(`transcriptor: transcription EMPTY (${body.length}b, waited ${waited}ms, decoded in ${Date.now() - t1}ms) — caller will fall back`);
          else onLog(`transcriptor: ${body.length}b → ${transcript.length}ch for ${from} (waited ${waited}ms, decoded in ${Date.now() - t1}ms)`);
          return { transcript, meta: vmeta };
        } catch (e) {
          onLog(`transcriptor: ERROR — ${e?.message ?? e}`);
          throw e;
        } finally {
          waiting -= 1;
          turn.release();
          unlink(tmp).catch(() => { /* tmp cleanup is best-effort */ });
        }
      })().then(resolve, reject);
    });
    return job;
  }

  const server = createServer((req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const from = req.socket.remoteAddress;

    // While the decode is queued the request holds a claim on it.
    const answer = async (served, job, t0) => {
      if (served !== 'recent') {
        job.waiters += 1;
        res.on('close', () => {
          if (job.started || res.writableFinished) return;
          job.waiters -= 1;
          if (job.waiters > 0) return onLog(`transcriptor: ${from} left after ${Date.now() - t0}ms queued — ${job.waiters} other request(s) still wait for the same bytes`);
          job.cancel();
          waiting -= 1;
          onLog(`transcriptor: ${from} left after ${Date.now() - t0}ms queued — its decode will not run`);
        });
      }
      // 102 while the caller waits, so a long decode is not taken for a dead worker.
      const beat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.writeProcessing(); }, beatMs);
      let decoded;
      try { decoded = await job.result; } catch (e) { return json(500, { ok: false, error: String(e?.message ?? e) }); }
      finally { clearInterval(beat); }
      if (!decoded) return;                                      // every request for it left before its turn
      const ms = Date.now() - t0;
      if (!decoded.transcript) return json(422, { ok: false, error: 'transcription produced nothing', ms });
      // durationSec lets the main spine mark the voice note.
      return json(200, { ok: true, transcript: decoded.transcript, durationSec: decoded.meta.durationSec, ms });
    };

    if (req.method === 'GET' && req.url === '/v1/health') {
      return json(200, { ok: true, role: 'transcriptor' });
    }
    // Lookup by sha: a decoded or in-flight sha is answered with no audio sent; else 404 and the
    // caller POSTs.
    const lookup = req.method === 'GET' ? /^\/v1\/transcript\/([0-9a-f]{64})$/.exec(req.url) : null;
    if (lookup) {
      const sha = lookup[1];
      if (!_sigOk(keyB64, req.headers['x-egpt-ts'], sha, req.headers['x-egpt-sig'])) {
        onLog(`transcriptor: REJECTED unsigned/stale lookup from ${from}`);
        return json(401, { ok: false, error: 'bad signature' });
      }
      const { served, job } = decodeOnce(sha);
      if (!served) {
        onLog(`transcriptor: lookup ${sha.slice(0, 12)} from ${from} unknown — the audio follows`);
        return json(404, { ok: false, error: 'unknown' });
      }
      onLog(`transcriptor: lookup ${sha.slice(0, 12)} from ${from} served from an existing decode (${served === 'recent' ? 'a recent result' : 'already queued or decoding'}) — nothing uploaded`);
      return answer(served, job, Date.now());
    }
    // A transcript decoded elsewhere, so these bytes are never decoded here. The sha is inside
    // the signed body; decode-once.put leaves a known or in-flight sha as it is.
    const publish = req.method === 'PUT' ? /^\/v1\/transcript\/([0-9a-f]{64})$/.exec(req.url) : null;
    if (publish) {
      const urlSha = publish[1];
      const chunks = [];
      let size = 0, overflow = false;
      req.on('data', (c) => { size += c.length; if (size > MAX_BODY_BYTES) { if (!overflow) json(413, { ok: false, error: 'body too large' }); overflow = true; return; } chunks.push(c); });
      req.on('error', () => { /* client drop */ });
      req.on('end', () => {
        if (overflow) return;
        const body = Buffer.concat(chunks);
        if (!_sigOk(keyB64, req.headers['x-egpt-ts'], sha256Hex(body), req.headers['x-egpt-sig'])) {
          onLog(`transcriptor: REJECTED unsigned/stale publish from ${from}`);
          return json(401, { ok: false, error: 'bad signature' });
        }
        let payload;
        try { payload = JSON.parse(body.toString('utf8')); } catch { return json(400, { ok: false, error: 'bad json' }); }
        if (payload?.sha !== urlSha) return json(400, { ok: false, error: 'sha mismatch' });   // the URL sha must be the one signed in the body
        if (typeof payload.transcript !== 'string' || !payload.transcript) return json(422, { ok: false, error: 'empty transcript' });
        const meta = Number.isFinite(payload.durationSec) ? { durationSec: payload.durationSec } : {};
        const stored = decodeOnce.put(urlSha, { transcript: payload.transcript, meta });
        onLog(`transcriptor: publish ${urlSha.slice(0, 12)} from ${from} (${payload.transcript.length}ch) — ${stored === 'stored' ? 'recorded' : `already known (${stored})`}`);
        return json(200, { ok: true, stored });
      });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/transcribe') {
      return json(404, { ok: false, error: 'not found' });
    }

    const chunks = [];
    let size = 0, overflow = false;
    req.on('data', (c) => {
      size += c.length;
      // Over the cap: answer 413 now and drain the rest. Destroying the request resets the
      // connection before the 413 is written, and the worker looks down.
      if (size > MAX_BODY_BYTES) { if (!overflow) json(413, { ok: false, error: 'body too large' }); overflow = true; return; }
      chunks.push(c);
    });
    req.on('error', () => { /* client drop — response below or never */ });
    req.on('end', async () => {
      if (overflow) return;                                      // answered 413 when it crossed the cap
      const body = Buffer.concat(chunks);
      const sha = sha256Hex(body);
      const ts = req.headers['x-egpt-ts'];
      const sig = req.headers['x-egpt-sig'];
      if (!_sigOk(keyB64, ts, sha, sig)) {
        onLog(`transcriptor: REJECTED unsigned/stale request from ${req.socket.remoteAddress} (${body.length}b)`);
        return json(401, { ok: false, error: 'bad signature' });
      }
      const t0 = Date.now();
      const { served, job } = decodeOnce(sha, () => enqueue(body, from, t0));
      if (served) onLog(`transcriptor: ${body.length}b from ${from} served from an existing decode (${served === 'recent' ? 'a recent result' : 'already queued or decoding'})`);
      return answer(served, job, t0);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bind, resolve);
  });
  const actualPort = server.address().port;
  onLog(`transcriptor: listening on ${bind}:${actualPort}`);
  return {
    port: actualPort,
    close: () => { try { server.closeAllConnections?.(); } catch { /* node <18.2 */ } server.close(); },
  };
}

// Main-spine side.
// POST one audio file to a worker -> the transcript. Every failure, empty included, throws, and
// the caller falls back to local whisper. `timeoutMs` is the longest the worker may stay silent
// (it sends 102 while working). node:http, because fetch() gives up on a response after 300s.
function send(url, { method = 'GET', headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let timer;
    const fail = (e) => { clearTimeout(timer); reject(e); };
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => { arm(); chunks.push(c); });
      res.on('error', fail);
      res.on('end', () => {
        clearTimeout(timer);
        let json = {};
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not ours: judged by status */ }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json });
      });
    });
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => req.destroy(Object.assign(new Error(`timeout: no word from the worker in ${timeoutMs}ms`), { name: 'TimeoutError' })), timeoutMs);
    };
    req.on('information', arm);
    req.on('error', fail);
    arm();
    req.end(body);
  });
}

// Looks the sha up first. Any answer but a transcript (404, or a failure other than a timeout)
// reads as unknown and the audio is POSTed, so a lookup never costs the transcript.
export async function transcribeViaEndpoint(audioPath, { endpoint, keyB64, timeoutMs = CLIENT_TIMEOUT_MS }, log = () => {}, meta = null) {
  const body = await readFile(audioPath);
  const sha = sha256Hex(body);
  const url = endpoint.replace(/\/+$/, '');
  const signed = () => { const ts = Date.now(); return { 'x-egpt-ts': String(ts), 'x-egpt-sig': _signSha(keyB64, ts, sha) }; };
  const known = await send(`${url}/v1/transcript/${sha}`, { headers: signed(), timeoutMs })
    .then((r) => (r.ok && r.json.ok && r.json.transcript ? r.json : null))
    .catch((e) => { if (e.name === 'TimeoutError') throw e; return null; });
  let j = known;
  if (!j) {
    const res = await send(`${url}/v1/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...signed(),
      },
      body,
      timeoutMs,
    });
    j = res.json;
    if (!res.ok || !j.ok || !j.transcript) {
      // status rides on the error so the pipeline can tell a refused FILE (413) from a failing worker.
      throw Object.assign(new Error(`worker ${res.status}: ${j.error ?? 'no transcript'}`), { status: res.status });
    }
  }
  if (meta && Number.isFinite(j.durationSec)) meta.durationSec = j.durationSec;
  log(`transcribe: remote worker → ${j.transcript.length}ch in ${j.ms ?? '?'}ms${known ? ' (it knew these bytes: nothing uploaded)' : ''}`);
  return j.transcript;
}

// Send a transcript this node decoded itself to a worker, so it never decodes those bytes.
// Best-effort and idempotent: true only on 200, false without throwing otherwise, so the caller
// keeps it pending and retries.
export async function publishTranscript(endpoint, { keyB64, sha, transcript, durationSec, timeoutMs = CLIENT_TIMEOUT_MS } = {}) {
  if (!endpoint || !keyB64 || !sha || !transcript) return false;
  const url = endpoint.replace(/\/+$/, '');
  const body = Buffer.from(JSON.stringify({ sha, transcript, ...(Number.isFinite(durationSec) ? { durationSec } : {}) }));
  const ts = Date.now();
  try {
    const res = await fetch(`${url}/v1/transcript/${sha}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-egpt-ts': String(ts), 'x-egpt-sig': _signSha(keyB64, ts, sha256Hex(body)) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;   // worker unreachable or no publish route — the caller re-tries on the next reachable contact
  }
}

// transcribeAudioFile's signature, remote first: the worker when `endpoint` is set, local whisper
// on any failure. getKey is lazy so callers need no bus key at wire-up.
export function makeRemoteFirstTranscriber({ endpoint, getKey, timeoutMs = CLIENT_TIMEOUT_MS, local = transcribeAudioFile } = {}) {
  return async function transcribe(audioPath, cfg = {}, log = () => {}, meta = null) {
    if (endpoint) {
      try {
        const keyB64 = await getKey();
        return await transcribeViaEndpoint(audioPath, { endpoint, keyB64, timeoutMs }, log, meta);
      } catch (e) {
        log(`transcribe: remote worker failed (${e?.message ?? e}) — falling back to local whisper`);
      }
    }
    return local(audioPath, cfg, log, meta);
  };
}
