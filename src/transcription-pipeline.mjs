// Per-note transcription fallback chain. A profile is { fallback_order: [<name>...],
// <name>: { type, ...cfg } }; each note walks the order from the top and takes the first
// transcript. Types:
//   whisper-server-remote  POST to an endpoint (HMAC token). timeout_ms is the decode budget;
//                          cooldown_ms skips a down remote for that long.
//   whisper-server-local   resident whisper.cpp server, spawned when first reached. While it warms
//                          the chain falls through, and if nothing below answers the walk waits
//                          for it: a note is never lost to a warm-up.
//   whisper-server-ecs     on-demand ECS service, woken by a note and slept after idle_stop_ms
//   synced                 another node's transcription of these bytes, from the shared folder:
//                          { from, wait_s: 120, poll_ms: 2000 }. ask: true also asks that node for
//                          the bytes (keep_h: 168), for a note it never hears.
//   whisper-cli            per-note binary, the floor; declines while a resident server serves here
//
// onTransition fires only when the winning engine changes. Side effects are injected.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { voiceTranscriptionForAudio } from './transcript-log.mjs';
import { UNREACHABLE } from './incoming-media.mjs';
import { parseFrontMatter } from './transcript-meta.mjs';
import { residentWhisperServer, createTurns } from './tools/whisper-server.mjs';
import { createDecodeOnce, sha256Hex } from './tools/decode-once.mjs';

export function buildTranscriptionPipeline({
  profile,
  transcribeViaEndpoint,          // (audioPath, {endpoint, keyB64, timeoutMs}, log, meta) -> transcript (throws)
  reachable,                      // async (url, timeoutMs) -> bool; omit to skip probing
  startWhisperServer,             // async ({command, model, host, port, language, extraArgs, antiRepetition, onLog}) -> {url, stop}
  makeWhisperServerTranscriber,   // ({url, ffmpeg, language, audio_ctx}) -> (audioPath, cfg, log, meta) -> transcript
  cli,                            // transcribeAudioFile(audioPath, cfg, log, meta) -> transcript
  residentServing = residentWhisperServer,   // () -> {url} of a whisper-server serving in this process, or null
  // (cfg) -> { at, endpoint } when a remote rung is this node's own transcriptor, else null.
  ownTranscriptor = null,
  // publishTranscript(endpoint, { keyB64, sha, transcript, durationSec }): hands a local fallback
  // decode to the worker that missed it, so it never decodes those bytes. null = off.
  publishTranscript = null,
  ownNode = null,                 // this node's name: a `synced` rung never reads its own transcript
  sleep = (ms) => sleepMs(ms),    // the `synced` poll wait
  statFile = (p) => stat(p),      // async (path) -> { mtimeMs, size } (throws when absent)
  readText = (p) => readFile(p, 'utf8'),
  transcriptsOf = async () => [],  // (dir, chatId, node) -> that node's transcripts of the chat, any sibling folder
  requests = null,                // asker side of spine/transcribe-requests.mjs, for `synced` ask: true
  makeEcsWaker = null,            // (eng) -> { acquire, release, boot, stop }; null skips the type
  now = () => Date.now(),
  onTransition = () => {},        // ({from, to, recovered}) -> void
  onLog = () => {},
} = {}) {
  const order = Array.isArray(profile?.fallback_order) ? profile.fallback_order : [];
  const engines = order.map((name) => ({ name, ...(profile?.[name] || {}) }));
  const idxOf = (name) => order.indexOf(name);

  const breaker = new Map();       // remote name -> downUntil (ms)
  const cutOff = new Set();        // remote names that could not be reached the last time
  const local = new Map();         // local name -> { server, transcribe, starting, error }
  const gpu = new Map();           // ecs name -> { waker, url, transcribe }
  const failReason = new Map();    // engine name -> last failure reason (surfaced to Self on fallback)
  const decodeOnce = createDecodeOnce({ now });
  const takeCli = createTurns();
  // Local decodes held for a worker that was down. Bounded; tryRemote flushes them.
  const pendingReconcile = new Map();     // `${endpoint}\0${sha}` -> { endpoint, keyB64, sha, transcript, durationSec }
  const RECONCILE_MAX = 256;
  let lastWinner = null;

  // Sends a local decode to a worker rung that did not decode it: now, or held while it is in
  // cooldown. Best effort; the worker is idempotent.
  function reconcile(worker, sha, transcript, durationSec) {
    if (!publishTranscript || !worker.endpoint || !worker.keyB64) return;
    const key = `${worker.endpoint}\u0000${sha}`;
    const item = { endpoint: worker.endpoint, keyB64: worker.keyB64, sha, transcript, durationSec };
    const downUntil = breaker.get(worker.name);
    if (downUntil && downUntil > now()) return hold(key, item);
    publishTranscript(item.endpoint, item).then((ok) => { if (!ok) hold(key, item); }, () => hold(key, item));
  }
  function hold(key, item) {
    pendingReconcile.set(key, item);
    while (pendingReconcile.size > RECONCILE_MAX) pendingReconcile.delete(pendingReconcile.keys().next().value);
  }
  // An entry drops only once the worker accepts it.
  function flushPending(endpoint) {
    if (!publishTranscript) return;
    for (const [key, item] of [...pendingReconcile]) {
      if (item.endpoint !== endpoint) continue;
      publishTranscript(item.endpoint, item).then((ok) => { if (ok) pendingReconcile.delete(key); }, () => {});
    }
  }

  // heard: what this walk learned: `unreached` a rung not reached, `refused` a reached one that had no text for the file.
  async function tryRemote(eng, audioPath, log, meta, decodingHere, heard) {
    const downUntil = breaker.get(eng.name);
    if (downUntil && downUntil > now()) { if (cutOff.has(eng.name)) heard.unreached = true; return null; }   // cooldown
    // Probe first: fail fast on a down endpoint, since timeout_ms must allow a long decode.
    if (reachable && !(await reachable(eng.endpoint, eng.connect_timeout_ms ?? 3000))) {
      breaker.set(eng.name, now() + (eng.cooldown_ms ?? 30_000));
      failReason.set(eng.name, 'unreachable');
      cutOff.add(eng.name); heard.unreached = true;
      onLog(`pipeline: remote "${eng.name}" unreachable — cooldown ${eng.cooldown_ms ?? 30_000}ms`);
      return null;
    }
    flushPending(eng.endpoint);
    if (ownTranscriptor && eng.endpoint === ownTranscriptor.endpoint) await decodingHere();
    try {
      const t = await transcribeViaEndpoint(
        audioPath, { endpoint: eng.endpoint, keyB64: eng.token, timeoutMs: eng.timeout_ms ?? 120_000 }, log, meta);
      breaker.delete(eng.name); failReason.delete(eng.name); cutOff.delete(eng.name);
      return t || null;
    } catch (e) {
      failReason.set(eng.name, e?.message ?? String(e));
      // 413 (too big) and 422 (no text) are about this file, not the worker: no cooldown.
      if (e?.status === 413 || e?.status === 422) {
        heard.refused = true;
        onLog(`pipeline: remote "${eng.name}" gave no text for this file (${e.message}) — next rung, no cooldown`);
        return null;
      }
      breaker.set(eng.name, now() + (eng.cooldown_ms ?? 30_000));
      if (e?.name === 'TimeoutError' || /^E(CONN|HOST|NET|TIMEDOUT|NOTFOUND|AI_|PIPE|ADDR)/.test(e?.code ?? '')) { cutOff.add(eng.name); heard.unreached = true; }
      else cutOff.delete(eng.name);
      onLog(`pipeline: remote "${eng.name}" failed (${e?.message ?? e}) — cooldown ${eng.cooldown_ms ?? 30_000}ms`);
      return null;
    }
  }

  // `later`: the walk's rung list on the first pass (a warming rung appends itself), else null.
  async function tryLocal(eng, audioPath, cfg, log, meta, decodingHere, later) {
    let h = local.get(eng.name);
    if (!h) {                                                    // spawn on first use
      h = { server: null, transcribe: null, starting: true, error: null };
      local.set(eng.name, h);
      h.started = Promise.resolve(startWhisperServer({
        command: eng.command, model: eng.model, host: eng.host, port: eng.port,
        language: eng.language, extraArgs: eng.extra_args, antiRepetition: eng.anti_repetition !== false, onLog,
      })).then((s) => {
        h.server = s; h.starting = false;
        // Pass the decode budget: the 120s default is too short for large models on CPU.
        h.transcribe = makeWhisperServerTranscriber({ url: s.url, ffmpeg: eng.ffmpeg_command, language: eng.language, audio_ctx: eng.audio_ctx, timeoutMs: eng.timeout_ms, restart: s.restart });
        onLog(`pipeline: local "${eng.name}" resident at ${s.url}`);
      }).catch((e) => { h.starting = false; h.error = e; onLog(`pipeline: local "${eng.name}" spawn failed: ${e?.message ?? e}`); });
    }
    if (h.starting) {
      // Fall through; if nothing below answers, the walk returns here and awaits the start.
      if (later) { later.push(eng); return null; }
      await h.started;
    }
    if (!h.transcribe) return null;
    return decodeOn(eng, h, `local "${eng.name}"`, audioPath, cfg, log, meta, decodingHere);
  }

  // One decode at a time per server: concurrent POSTs corrupt whisper-server's state.
  async function decodeOn(eng, h, what, audioPath, cfg, log, meta, decodingHere) {
    h.take ??= createTurns();
    const turn = h.take();
    try {
      await decodingHere();                                      // queued here counts as decoding here
      await turn.ready;
      // The transcriber returns null on error and only logs why: tap the log so the reason reaches
      // Self.
      let why = null;
      const tap = (m) => { const mm = /transcribe failed — (.+)$/.exec(String(m)); if (mm) why = mm[1]; log(m); };
      const t = (await h.transcribe(audioPath, cfg, tap, meta, turn.between)) || null;
      if (t) failReason.delete(eng.name);
      else failReason.set(eng.name, why ?? 'no transcript');
      return t;
    } catch (e) {
      failReason.set(eng.name, e?.message ?? String(e));
      onLog(`pipeline: ${what} transcribe failed: ${e?.message ?? e}`);
      return null;
    } finally {
      turn.release();
    }
  }

  function gpuOf(eng) {
    let g = gpu.get(eng.name);
    if (!g) { g = { waker: makeEcsWaker(eng), url: null, transcribe: null }; gpu.set(eng.name, g); }
    return g;
  }

  // The engine's `language` wins over the caller's cfg.
  async function tryEcs(eng, audioPath, cfg, log, meta, decodingHere) {
    if (!makeEcsWaker) { onLog(`pipeline: "${eng.name}" is whisper-server-ecs but this node has no ECS waker — skipping`); return null; }
    const g = gpuOf(eng);
    try {
      const { url, why } = await g.waker.acquire({ onWait: decodingHere });
      if (!url) { failReason.set(eng.name, why); return null; }
      if (g.url !== url) {
        g.url = url;
        g.transcribe = makeWhisperServerTranscriber({ url, ffmpeg: eng.ffmpeg_command, language: eng.language, audio_ctx: eng.audio_ctx, timeoutMs: eng.timeout_ms });
      }
      return await decodeOn(eng, g, `gpu "${eng.name}"`, audioPath, eng.language != null ? { ...cfg, language: eng.language } : cfg, log, meta, decodingHere);
    } finally {
      g.waker.release();
    }
  }

  // Another node's transcript.<from>.md, matched by audio hash; polls with one stat, reading only
  // on change. If this folder's copy is not of cfg.synced_chat, that chat's other folders are
  // searched.
  async function trySynced(eng, audioPath, cfg, sha, meta) {
    const fail = (why) => { failReason.set(eng.name, why); return null; };
    const ask = eng.ask === true && !!requests;
    if (!sha || (!cfg?.synced_dir && !ask)) return fail('no audio hash or conversation folder to look in');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(eng.from ?? ''))) return fail(`"from" is not a node name: ${eng.from}`);
    if (eng.from === ownNode) return fail('"from" is this node');
    const own = cfg.synced_dir ? join(cfg.synced_dir, `transcript.${eng.from}.md`) : null;
    const deadline = now() + (eng.wait_s ?? 120) * 1000, pollMs = eng.poll_ms ?? 2000;
    const seen = new Map();   // file -> its stamp when last read
    let ownChat = null;       // the chat id in this folder's file
    const look = async (file) => {
      const st = await statFile(file).catch(() => null);
      const stamp = st ? `${st.mtimeMs}:${st.size}` : null;
      if (!stamp || stamp === seen.get(file)) return null;
      seen.set(file, stamp);
      const text = await readText(file).catch(() => '');
      if (file === own) ownChat = parseFrontMatter(text).chat_id ?? null;
      return voiceTranscriptionForAudio(text, sha);
    };
    if (ask) await requests.ask(eng.from, { sha, audioPath, keepMs: (eng.keep_h ?? 168) * 3_600_000 })
      .catch((e) => onLog(`pipeline: "${eng.name}" could not ask ${eng.from} — ${e?.message ?? e}`));
    for (;;) {
      let hit = own ? await look(own) : null;
      if (!hit && own && cfg.synced_chat && ownChat !== cfg.synced_chat) {
        for (const file of await transcriptsOf(cfg.synced_dir, cfg.synced_chat, eng.from)) if (file !== own && (hit = await look(file))) break;
      }
      const answered = !hit && ask ? await requests.answer(eng.from, sha) : null;
      if (answered?.transcript) hit = { text: answered.transcript, durationSec: answered.durationSec };
      else if (answered) { await requests.drop(eng.from, sha); return fail(`${eng.from}: ${answered.error}`); }
      if (hit) {
        if (ask) await requests.drop(eng.from, sha);
        if (meta && hit.durationSec) meta.durationSec = hit.durationSec;
        failReason.delete(eng.name);
        return hit.text;
      }
      if (now() + pollMs > deadline) return fail(`no transcription from ${eng.from} within ${eng.wait_s ?? 120}s`);
      await sleep(pollMs);
    }
  }

  // Declines beside a resident server: a second loaded model exhausts memory.
  async function tryCli(eng, audioPath, log, meta, decodingHere) {
    const own = [...local.values()].find((h) => h.server?.isAlive?.());
    const resident = own ? { url: own.server.url } : residentServing();
    if (resident) {
      failReason.set(eng.name, `declined: a resident whisper-server is serving at ${resident.url}`);
      onLog(`!! pipeline: cli "${eng.name}" DECLINED — a resident whisper-server is serving at ${resident.url} on this node, and whisper-cli would load a second model beside it. This note stays untranscribed; the rung above it is what failed.`);
      return null;
    }
    await decodingHere();
    const turn = takeCli();                                      // one model loaded at a time
    try { await turn.ready; return (await cli(audioPath, eng, log, meta)) || null; }
    catch (e) { onLog(`pipeline: cli "${eng.name}" failed: ${e?.message ?? e}`); return null; }
    finally { turn.release(); }
  }

  // One decode per bytes: every connection and caller shares it and copies its meta. An unreadable
  // file has no key and walks the chain. onDecodeHere rides only with the walk this call starts.
  async function transcribe(audioPath, cfg = {}, log = () => {}, meta = null, onDecodeHere = null) {
    const once = await readFile(audioPath).then((bytes) => {
      const sha = sha256Hex(bytes);
      return { sha, ...decodeOnce(sha, () => {
        const decoded = {};
        return { result: walk(audioPath, cfg, log, decoded, onDecodeHere, sha).then((transcript) => ({ transcript, meta: decoded })) };
      }) };
    }, () => null);
    if (!once) return walk(audioPath, cfg, log, meta, onDecodeHere, null);
    const { served, job } = once;
    if (served) log(`transcribe: ${audioPath.split(/[\\/]/).pop()} served from an existing decode of the same bytes (${served})`);
    const { transcript, meta: decoded } = await job.result;
    if (meta) Object.assign(meta, decoded);
    return transcript;
  }

  async function walk(audioPath, cfg, log, meta, onDecodeHere = null, sha = null) {
    // onDecodeHere: called (and awaited) when the first decode on THIS node starts; the function it
    // returns runs when the walk ends. Neither may cost the transcript.
    let asked = false, end = null;
    const decodingHere = async () => {
      if (asked || !onDecodeHere) return;
      asked = true;
      try { end = await onDecodeHere(); }
      catch (e) { onLog(`pipeline: the decode-start hook threw — ${e?.message ?? e}`); }
    };
    const failedWorkers = [];   // remote rungs that did not answer this note
    const heard = { unreached: false, refused: false };
    // cfg.only_rungs: a decode for another node: those rungs, never a `synced` one.
    const rungs = cfg?.only_rungs ? engines.filter((e) => e.type !== 'synced' && cfg.only_rungs.includes(e.name)) : [...engines];   // a warming local rung is appended (tryLocal)
    const listed = rungs.length;
    try {
      for (const [i, eng] of rungs.entries()) {
        let t = null;
        if (eng.type === 'whisper-server-remote') {
          t = await tryRemote(eng, audioPath, log, meta, decodingHere, heard);
          if (!t && eng.endpoint) failedWorkers.push({ name: eng.name, endpoint: eng.endpoint, keyB64: eng.token });
        }
        else if (eng.type === 'whisper-server-local') t = await tryLocal(eng, audioPath, cfg, log, meta, decodingHere, i < listed ? rungs : null);
        else if (eng.type === 'whisper-server-ecs') t = await tryEcs(eng, audioPath, cfg, log, meta, decodingHere);
        else if (eng.type === 'synced') {
          // Another node's work: no reconcile, no transition notice.
          const synced = await trySynced(eng, audioPath, cfg, sha, meta);
          if (synced) return synced;
          continue;
        }
        else if (eng.type === 'whisper-cli') t = await tryCli(eng, audioPath, log, meta, decodingHere);
        else { onLog(`pipeline: "${eng.name}" has unknown type "${eng.type}" — skipping`); continue; }
        if (t) {
          if (sha && eng.type !== 'whisper-server-remote') for (const w of failedWorkers) reconcile(w, sha, t, meta?.durationSec);
          if (lastWinner && lastWinner !== eng.name) {
            const recovered = idxOf(eng.name) < idxOf(lastWinner);
            onTransition({ from: lastWinner, to: eng.name, recovered, reason: recovered ? null : (failReason.get(lastWinner) ?? null) });
          }
          lastWinner = eng.name;
          return t;
        }
      }
      if (meta && heard.unreached && !heard.refused) meta.error = UNREACHABLE;
      return null;
    } finally {
      if (typeof end === 'function') {
        try { await end(); }
        catch (e) { onLog(`pipeline: the decode-end hook threw — ${e?.message ?? e}`); }
      }
    }
  }

  // An ECS worker a previous run left awake gets its idle stop.
  function boot() {
    return Promise.all(engines.filter((e) => e.type === 'whisper-server-ecs' && makeEcsWaker).map((e) => gpuOf(e).waker.boot()));
  }

  function stop() {
    for (const h of local.values()) { try { h.server?.stop(); } catch { /* best effort */ } }
    for (const g of gpu.values()) g.waker.stop();
  }

  return { transcribe, stop, boot };
}
