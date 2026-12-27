// transcribe-requests.mjs — one node asks another to transcribe a note, through the knowledge folder Syncthing shares:
//   knowledge/_transcribe/<to>/<from>.<sha256>.req.json   { sha, size, ext, until, audio: base64 }
//   knowledge/_transcribe/<to>/<from>.<sha256>.ans.json   { transcript, durationSec } | { error }
// `_` cannot start a node name. The request carries its audio, so there is one file to arrive and no path to follow.
// The asker (the `synced` rung with ask: true, late-transcripts) writes a request and removes both files; the named node
// (answer_with in its profile) only writes the answer. Temp names are KNOWLEDGE_IGNORE's, then renamed.
import { mkdir, readdir, readFile, writeFile, rename, rm, lstat, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { sha256Hex } from '../tools/decode-once.mjs';

export const REQUESTS_DIR = '_transcribe';
export const MAX_AUDIO = 50 * 1024 * 1024;
export const LONG_AUDIO = 512 * 1024;   // larger is a long recording: answered beside the short notes, not ahead of them
export const RETRY_MS = [60_000, 300_000, 1_800_000];   // a decode that gave no text is tried again; after the last, the answer is its failure
const NODE = '[a-z0-9]+(?:-[a-z0-9]+)*';
const FILE = new RegExp(`^(${NODE})\\.([0-9a-f]{64})\\.(req|ans)\\.json$`);

const exists = (p) => access(p).then(() => true, () => false);
const readJson = (p) => readFile(p, 'utf8').then(JSON.parse).catch(() => null);
async function put(dir, name, doc) {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.egpt-tmp-${name}`);
  await writeFile(tmp, JSON.stringify(doc), 'utf8');
  await rename(tmp, join(dir, name));
}

export function createTranscribeRequests({ root, node, now = Date.now }) {
  const dirOf = (to) => join(root, REQUESTS_DIR, to);
  const fileOf = (to, sha, kind) => join(dirOf(to), `${node}.${sha}.${kind}.json`);
  const drop = (to, sha) => Promise.all(['req', 'ans'].map((k) => rm(fileOf(to, sha, k), { force: true })));
  return {
    drop,
    // Written once: a note asked again (a restart) finds its request, or its answer, already there.
    async ask(to, { sha, audioPath, keepMs }) {
      if (await exists(fileOf(to, sha, 'req')) || await exists(fileOf(to, sha, 'ans'))) return;
      const bytes = await readFile(audioPath);
      if (bytes.length > MAX_AUDIO) throw new Error(`${bytes.length} bytes is over the ${MAX_AUDIO} a request carries`);
      await put(dirOf(to), `${node}.${sha}.req.json`, { sha, size: bytes.length, ext: extname(audioPath), until: now() + keepMs, audio: bytes.toString('base64') });
    },
    answer: (to, sha) => readJson(fileOf(to, sha, 'ans')),
    // This node's requests past their time, answered or not.
    async expire(to) {
      for (const name of await readdir(dirOf(to)).catch(() => [])) {
        const m = FILE.exec(name);
        if (m?.[1] !== node || m[3] !== 'req') continue;
        if (!((await readJson(join(dirOf(to), name)))?.until > now())) await drop(to, m[2]);
      }
    },
  };
}

// The named node's side: a poll of its own request dir, oldest request first, one short and one long at a time (the
// whisper queue behind `transcribe` decodes one piece at a time).
export function createTranscribeAnswerer({
  root, node,
  transcribe,            // async (audioPath, meta) -> transcript | null: this node's own chain, its answer_with rungs
  workDir,               // where the audio is while it decodes
  intervalMs = 1000,
  now = Date.now,
  onLog = () => {},
}) {
  const dir = join(root, REQUESTS_DIR, node);
  const tried = new Map();   // request name -> { n, at }
  let timer = null;
  const runs = [null, null];   // short, long

  async function answer(name, from, sha) {
    const path = join(dir, name), ans = `${from}.${sha}.ans.json`;
    const st = await lstat(path).catch(() => null);
    if (!st?.isFile()) return false;
    const req = st.size <= MAX_AUDIO * 1.5 ? await readJson(path) : null;
    const bytes = typeof req?.audio === 'string' ? Buffer.from(req.audio, 'base64') : null;
    if (!bytes || bytes.length !== req.size || sha256Hex(bytes) !== sha || !(req.until > now())) {
      onLog(`${from} ${sha.slice(0, 8)}: ${req?.until <= now() ? 'expired' : 'not a whole request'} — removed`);
      await rm(path, { force: true });
      return false;
    }
    const audio = join(workDir, `${sha}${/^\.[a-z0-9]{1,5}$/i.test(req.ext) ? req.ext : '.ogg'}`);
    const meta = {};
    let text = null;
    try {
      await mkdir(workDir, { recursive: true });
      await writeFile(audio, bytes);
      text = await transcribe(audio, meta);
    } catch (e) { meta.error = e?.message ?? String(e); }
    finally { await rm(audio, { force: true }); }
    const n = (tried.get(name)?.n ?? 0) + 1;
    if (!text && n <= RETRY_MS.length) {
      tried.set(name, { n, at: now() + RETRY_MS[n - 1] });
      onLog(`${from} ${sha.slice(0, 8)}: no text (${meta.error ?? 'no transcript'}) — again in ${RETRY_MS[n - 1] / 60_000} min`);
      return true;
    }
    tried.delete(name);
    if (!(await exists(path))) return true;   // the asker no longer wants it
    await put(dir, ans, text ? { transcript: text, durationSec: meta.durationSec } : { error: meta.error ?? 'no transcript' });
    onLog(`${from} ${sha.slice(0, 8)}: ${text ? 'transcribed' : 'given up'}`);
    return true;
  }

  async function pass(long) {
    const names = new Set(await readdir(dir).catch(() => []));
    const waiting = [];
    for (const name of names) {
      const m = FILE.exec(name);
      if (!m) continue;
      const [, from, sha, kind] = m, other = `${from}.${sha}.${kind === 'req' ? 'ans' : 'req'}.json`;
      if (kind === 'ans') { if (!names.has(other)) await rm(join(dir, name), { force: true }); continue; }
      if (names.has(other) || tried.get(name)?.at > now()) continue;
      const st = await lstat(join(dir, name)).catch(() => null);
      if (st && (st.size > LONG_AUDIO * 4 / 3) === long) waiting.push({ name, from, sha, at: st.mtimeMs });
    }
    for (const w of waiting.sort((a, b) => a.at - b.at)) if (await answer(w.name, w.from, w.sha)) return;
  }

  function sweep() {
    return Promise.all([false, true].map((long, i) => (
      runs[i] ??= pass(long).catch((e) => onLog(`sweep failed: ${e?.message ?? e}`)).finally(() => { runs[i] = null; })
    )));
  }

  return {
    sweep,
    async start() {
      await mkdir(dir, { recursive: true });
      timer = setInterval(sweep, intervalMs);
      timer.unref?.();
      return sweep();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
