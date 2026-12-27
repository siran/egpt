// The same bytes are decoded once. A voice note or video arrives at transcription several times
// (each node, each connection) with identical bytes, so a decode is keyed on their sha256, never
// a path or message id: one already running or queued is joined; a recent successful result is
// answered as is; an empty, null or failed decode is not remembered.
// With a `store` ({ load() -> [[key, { at, value }], ...] oldest first, save(entries) }) results
// outlive the process and last longer (DURABLE_MAX, DURABLE_TTL_MS), for a node catching up after
// sleep or a restart.
// Callers: the pipeline's transcribe() (in memory) and the transcriptor worker (durable), whose
// lookup asks without a `start`. `start()` begins the decode and returns a job whose `result`
// resolves to { transcript, meta }; joiners get the same job, so it can carry the worker's queue
// turn.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const RECENT_MAX = 32;
export const RECENT_TTL_MS = 10 * 60_000;
export const DURABLE_MAX = 512;
export const DURABLE_TTL_MS = 7 * 24 * 60 * 60_000;

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createDecodeOnce({ now = () => Date.now(), store = null } = {}) {
  const max = store ? DURABLE_MAX : RECENT_MAX;
  const ttlMs = store ? DURABLE_TTL_MS : RECENT_TTL_MS;
  const running = new Map();                      // sha256 -> job
  const recent = new Map(store?.load() ?? []);    // sha256 -> { at, value }, oldest first
  while (recent.size > max) recent.delete(recent.keys().next().value);

  // -> { served, job }. served: null (this call started the decode, or, with no `start`, nothing is
  // known and job is null), 'running', or 'recent'.
  const decodeOnce = function decodeOnce(key, start = null) {
    for (const [k, r] of recent) { if (now() - r.at <= ttlMs) break; recent.delete(k); }
    const hit = recent.get(key);
    if (hit) return { served: 'recent', job: { result: Promise.resolve(hit.value) } };
    if (running.has(key)) return { served: 'running', job: running.get(key) };
    if (!start) return { served: null, job: null };
    const job = start();
    running.set(key, job);
    job.result.then((value) => {
      if (!value?.transcript) return;
      recent.set(key, { at: now(), value });
      if (recent.size > max) recent.delete(recent.keys().next().value);
      store?.save([...recent]);
    }, () => {}).finally(() => running.delete(key));
    return { served: null, job };
  };

  // Record a result decoded elsewhere (a node's own whisper-cli while the worker was down). Never
  // replaces a known or in-flight sha; an empty transcript is not stored. Returns 'recent' |
  // 'running' | 'stored' | null.
  decodeOnce.put = function put(key, value) {
    for (const [k, r] of recent) { if (now() - r.at <= ttlMs) break; recent.delete(k); }
    if (recent.has(key)) return 'recent';
    if (running.has(key)) return 'running';
    if (!value?.transcript) return null;
    recent.set(key, { at: now(), value });
    if (recent.size > max) recent.delete(recent.keys().next().value);
    store?.save([...recent]);
    return 'stored';
  };

  return decodeOnce;
}

// The durable memory as one JSON file, rewritten whole (tmp + rename) synchronously, so it is on
// disk before the request is answered. Missing or unreadable: starts empty and says so.
export function fileStore(path, onLog = () => {}) {
  const valid = (e) => Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]?.at) && typeof e[1]?.value?.transcript === 'string';
  return {
    load() {
      try {
        const entries = JSON.parse(readFileSync(path, 'utf8'));
        if (!Array.isArray(entries) || !entries.every(valid)) throw new Error('not a list of [sha256, { at, value }]');
        return entries;
      } catch (e) {
        onLog(e?.code === 'ENOENT'
          ? `no memory of decoded transcripts at ${path} yet — starting empty`
          : `the memory of decoded transcripts at ${path} is UNREADABLE (${e?.message ?? e}) — starting empty`);
        return [];
      }
    },
    save(entries) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(`${path}.tmp`, JSON.stringify(entries));
        renameSync(`${path}.tmp`, path);
      } catch (e) {
        onLog(`could NOT save the memory of decoded transcripts to ${path} — ${e?.message ?? e}`);
      }
    },
  };
}
