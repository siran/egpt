// transcriptor.mjs — worker-spine transcription over LAN (operator 2026-06-10).
//
// Topology: ONE main spine (owns all conversation context + every outbound
// send); other machines run the SAME egpt service in a worker role. The
// first worker role is `transcriptor`: a GPU-equipped box that accepts raw
// audio bytes over HTTP and returns whisper text. The main spine uses it
// when config `transcription_endpoint` is non-null, and falls back to its
// LOCAL whisper on any failure or timeout — a dead/asleep worker degrades
// speed, never function.
//
// KISS decisions (operator-confirmed):
//   - Audio BYTES are POSTed, not a Beeper message reference. A voice note
//     is <1MB; shipping it makes the worker stateless and source-agnostic
//     (works for any future bridge, no Beeper sync-timing races, no second
//     account question). The worker holds NO conversation context.
//   - Auth reuses ~/.egpt/bus.key (copy the file from the main spine to
//     the worker once). HMAC-SHA256 over `${ts}.${sha256(body)}` — the key
//     never travels; replays die at the 60s freshness window.
//   - Discovery is static config, not announce: the operator sets
//     `transcription_endpoint: "http://<worker-ip>:23390"` on the main
//     spine and `transcriptor: { enabled: true, bind: "<lan-ip>" }` on the
//     worker. Default bind is 127.0.0.1 — exposing to the LAN is an
//     explicit operator action; never the internet.
//
// Protocol:
//   GET  /v1/health                → 200 { ok, role: 'transcriptor' }   (no auth)
//   GET  /v1/transcript/<sha256>   → 200 { ok, transcript, durationSec, ms }: the worker decoded those
//        bytes, or is decoding them (the answer waits for that decode) · 404 { ok: false, error: 'unknown' }:
//        send the audio · 401 bad/missing/stale signature. Signed like the POST, over the sha it asks
//        about, so the audio never travels twice (operator 2026-09-17).
//   POST /v1/transcribe  <bytes>   → 200 { ok, transcript, ms }
//        headers: x-egpt-ts (epoch ms), x-egpt-sig (base64url HMAC)
//        401 bad/missing/stale signature · 413 too big · 422 transcription
//        produced nothing (caller falls back to local whisper)
//   PUT  /v1/transcript/<sha256>   → 200 { ok, stored }: "I decoded this sha elsewhere" (operator
//        2026-09-29). A node whose worker rung was unreachable decoded these bytes on its own
//        whisper-cli and hands the result here, so this worker records it (decode-once.put) and never
//        decodes those bytes again — dolly identifies them by hash. Body is JSON { sha, transcript,
//        durationSec? }; signed like a POST of that body (HMAC over `${ts}.${sha256(body)}`) with the
//        sha INSIDE the signed body, so neither sha nor transcript can be swapped in flight. Idempotent:
//        a sha already decoded or in flight is left as it is. 400 sha mismatch/bad json · 401 bad/stale
//        signature · 422 empty transcript.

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
const CLIENT_TIMEOUT_MS = 45_000;          // GPU whisper is seconds; the longest it may stay silent
const MEMORY_FILE = 'transcriptor-decoded.json';   // the worker's decoded transcripts, in the node's state/

// ── signing (shared by client + server; exported for tests) ──────────
export function signAudio(keyB64, tsMs, bodyBytes) {
  return _signSha(keyB64, tsMs, sha256Hex(bodyBytes));
}

// The one HMAC, over `${ts}.${sha256(audio)}`. A POST signs the audio it carries; the lookup carries no
// audio and signs the sha it asks about, which is the same signature.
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

// ── worker side ───────────────────────────────────────────────────────
// Starts the transcriptor HTTP server. `audioCfg` is the worker's OWN
// whatsapp.media.audio_transcribe block (its whisper binary/model — on the
// GPU box this is what makes it fast). Returns { port, close }.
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

  // ONE DECODE AT A TIME (operator 2026-09-16). This endpoint is the machine's chokepoint: on
  // 2026-09-14 dolly ran three whisper-cli at once and paged until none finished, and a resident
  // whisper-server corrupts its state when two decodes overlap. Signed requests queue FIFO for
  // a turn (createTurns: a long recording gives it up between pieces); `waiting` counts the ones in
  // flight or queued (a request's arrival position). A caller that gives up while queued loses its
  // turn: its decode never starts.
  //
  // ONE DECODE PER BYTES (src/tools/decode-once.mjs). The same note arrives from both nodes, and from
  // each node once per connection whose account is in the chat. A request whose bytes are already
  // queued or decoding takes no turn of its own: it waits for that decode. Bytes decoded a moment ago
  // are answered from that result. A queued decode is skipped only once EVERY request waiting for it
  // has given up.
  //
  // THAT MEMORY OUTLIVES THE WORKER (operator 2026-09-17). With the node's state/ folder it is kept in
  // one file there (decode-once.mjs owns its bounds), so a node catching up after sleep or a restart is
  // answered without a decode, and a lookup (GET /v1/transcript/<sha256>) answers without the audio.
  const take = createTurns();
  let waiting = 0;
  const decodeOnce = createDecodeOnce({ store: stateDir ? fileStore(join(stateDir, MEMORY_FILE), (m) => onLog(`transcriptor: ${m}`)) : null });

  // One body's decode, queued for its turn. job.waiters counts the requests waiting for it; when the
  // last of them leaves before its turn, job.cancel() settles it empty, so nothing joins it any more.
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
        // Extension is irrelevant — ffmpeg sniffs the container from content.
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

    // Answers a request with the decode it is served by. While that decode is still queued the request
    // holds a claim on it; when the last claim leaves before its turn, the decode never runs.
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
      // "Still on it": an interim 102 while the caller waits, so a long decode is not taken for a dead worker.
      const beat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.writeProcessing(); }, beatMs);
      let decoded;
      try { decoded = await job.result; } catch (e) { return json(500, { ok: false, error: String(e?.message ?? e) }); }
      finally { clearInterval(beat); }
      if (!decoded) return;                                      // every request for it left before its turn
      const ms = Date.now() - t0;
      if (!decoded.transcript) return json(422, { ok: false, error: 'transcription produced nothing', ms });
      // durationSec rides back so the main spine can mark the voice note (#3).
      return json(200, { ok: true, transcript: decoded.transcript, durationSec: decoded.meta.durationSec, ms });
    };

    if (req.method === 'GET' && req.url === '/v1/health') {
      return json(200, { ok: true, role: 'transcriptor' });
    }
    // THE HANDSHAKE (operator 2026-09-17): "do you have this sha?" A sha this worker has decoded, or is
    // decoding, is answered with that transcript and no audio travels; an unknown one is answered 404,
    // and the caller POSTs the audio. decode-once decides which.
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
    // "I DECODED THIS SHA ELSEWHERE" (operator 2026-09-29). A node that decoded these bytes on its own
    // whisper-cli while this worker was unreachable PUTs the {sha -> transcript} here so this worker
    // learns the sha is done and never decodes it again (the lookup/POST of those bytes is then a hit).
    // The claimed sha rides inside the signed body, so the signature (over sha256(body), exactly a POST
    // of this JSON) covers both the sha and the transcript. decode-once.put is idempotent: a sha already
    // decoded or in flight is left untouched, so a re-publish, or a publish of what this worker already
    // has, changes nothing.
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
      // Over the cap: answer 413 now and drain the rest unread. Destroying the request instead reset
      // the connection before the 413 was written, so the caller saw a transport failure - a worker
      // that looked down - rather than one file that is too big.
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

// ── main-spine side ───────────────────────────────────────────────────
// POST one audio file to a worker. Returns the transcript string.
// Throws on transport/auth/server errors and on empty transcription —
// every throw is the wrapper's signal to fall back to local whisper.
//
// `timeoutMs` is the longest the worker may stay SILENT: a worker still on it says so (102), and the wait goes on.
// (node:http, not fetch(): fetch() gives up on any response after 300s.)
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

// HANDSHAKE FIRST (operator 2026-09-17): "the initial request is handshake of 'do you have this sha?': if
// no then 'sending audio', if yes then 'response is transcript'". A lookup that is not a transcript (the
// worker's 404 unknown, an older worker's 404 not found, any failure but a timeout) reads as unknown and the audio is
// POSTed as before, so a lookup never costs the transcript.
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
  if (meta && Number.isFinite(j.durationSec)) meta.durationSec = j.durationSec;   // duration from the worker's WAV (#3)
  log(`transcribe: remote worker → ${j.transcript.length}ch in ${j.ms ?? '?'}ms${known ? ' (it knew these bytes: nothing uploaded)' : ''}`);
  return j.transcript;
}

// PUBLISH a transcript this node decoded locally to a worker (operator 2026-09-29). The worker records
// {sha -> transcript} so it never decodes those bytes again — the reconcile that closes the "decoded on
// kg while dolly was down, decoded again on dolly later" gap. Best-effort and idempotent: returns true
// only on the worker's 200; any failure (worker down, an OLD worker with no publish route, a refusal)
// returns false WITHOUT throwing, so the caller keeps the result pending and tries again when the worker
// is next reachable. Signed exactly like a POST of the JSON body, with the sha inside that signed body.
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

// Drop-in replacement for transcribeAudioFile with remote-first behavior:
// worker when `endpoint` is set and healthy, LOCAL whisper on any failure.
// `getKey` is lazy (async) so callers don't need the bus key at wire-up
// time. Same (path, cfg, log) signature the bridges already use.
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
