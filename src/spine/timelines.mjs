// timelines.mjs — the operator's timelines (operator 2026-12-16: "everything I write, in any group, gets logged into my
// timeline, and a model orchestrates my ideas and work").
//
// OFF BY DEFAULT. `timelines_enabled: true` (config; `/timelines on|off` for every node, `/<handle> timelines on|off` for one) turns
// it on, and the default timeline then exists with no further config:
//     name = the operator's name lowercased (limbs.app.operator_name, else `operator`) · who: [operator] · chats: all · nothing excluded
// An explicit `timelines:` block overrides that entry (same name) or adds others:
//   timelines:
//     an: { who: [operator], chats: all, agent: e, group: "eGPT Timelines", configuration: opus-xhigh, names: [An] }
//
// WHERE IT LIVES (operator 2026-12-16: "timelines should be a conversation folder"). In the conversation folder of its `group`
// chat: <conversation folder>/timeline/ — a subfolder, so the day files stay out of the being's transcript*.md naming. The group's
// name is resolved ONCE to a chat id (injected `locate`: the registry's resolveTarget, then the entry's Room), the id is stored
// (chat.<node>.json beside the fallback, and in state.<node>.json), and every later use finds the folder by that id — a renamed group
// breaks nothing. Until the group exists the folder is <home>/timelines/<name>/; when it appears the fallback's files are moved into
// the group folder once, and the log says so. As a conversation folder it is covered by `sync.chats` like any other.
//
// CAPTURE (structural, no model). The spine's one ingestion point (spine.mjs handleFast, beside transcript.log) hands every
// recorded line here, whatever its surface. A line whose sender a timeline's `who` names, in a chat its `chats` admits, is appended to
// <timeline folder>/<YYYY-MM-DD>.<node>.md:  `HH:MM · <network>/<chat> · #<msg id> · <text>`. The operator is the existing
// operator logic (router.isOwner, injected). A failing write is logged once and never reaches ingestion.
//
// BACKFILL. The first time a timeline is on, a background pass reads this node's transcripts (every conversation folder's
// transcript*.md and transcripts/*.md) and adds each past line of `who` to the day file of its original date and time, skipping lines
// already there. Transcripts carry display names, not ids, so `operator` is recognised by the timeline's name, operator_name and
// `names`. GENTLE: one file at a time, a pause between files, never parallel. RESUMABLE: state.<node>.json keeps the files done.
//
// ORCHESTRATOR. A turn of `agent` reads the lines added since this node's cursor (state.<node>.json: a byte offset per day file,
// every node's day files) and this node's map.<node>.md, replies with the rewritten map and a short digest; the service writes the
// map and posts the digest to `group`. Each node keeps its own map and cursor. The turn and the post are boot's (injected). The
// schedule is the heartbeat loader's: beats() hands it one `call` beat per timeline (every 3h, while timelines are on), which runs
// the same update and fails loudly (the loader's onFailed → eGPT Logs). The prompt is config/skeletons/timeline-orchestrator.md.
import { appendFile as fsAppend, mkdir as fsMkdir, readFile as fsRead, readdir as fsReaddir, writeFile as fsWrite, rename as fsRename, stat as fsStat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hhmm } from '../dispatch-line.mjs';
import { transcriptEntries } from '../transcript-log.mjs';
import { parseFrontMatter } from '../transcript-meta.mjs';
import { hasNodeSignature } from '../node-signature.mjs';

export const PROMPT_FILE = fileURLToPath(new URL('../../config/skeletons/timeline-orchestrator.md', import.meta.url));
export const DEFAULT_GROUP = 'eGPT Timelines';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LINE_RE = /^[0-9]{2}:[0-9]{2} · /;
const MAX_TEXT = 2000;
const MAX_PROMPT_LINES_BYTES = 400_000;
const BACKFILL_PAUSE_MS = 40;
export const TIMELINE_DIR = 'timeline';
export const BEAT_EVERY = '3h';
const FOLDER_TTL_MS = 60_000;
const BACKFILL_SKIP_DIRS = new Set(['_archive', 'archive', 'test']);
// A being speaking through the operator's own account: a node signature (rendered 🏰<node>) or its stamp (`🐶 egpt: …`).
const NOT_THE_OPERATOR = /^\p{Extended_Pictographic}\uFE0F?\s+[^\s:]+(?:\s[^\s:]+)?:\s|🏰<[^>]*>\s*$/u;

const strList = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);
const norm = (s) => String(s ?? '').trim().toLowerCase();

/** The operator's name, lowercased, as a timeline name: limbs.app.operator_name (or operator_name), else `operator`. */
export function operatorNameOf(cfg) {
  const raw = String(cfg?.operator_name ?? cfg?.limbs?.app?.operator_name ?? '').trim().toLowerCase();
  return NAME_RE.test(raw) ? raw : 'operator';
}

/**
 * config → { enabled, timelines: [...], problems: [string] }. Off (the default) → no timelines. On → the default timeline,
 * overridden or extended by the explicit `timelines:` block. A bad entry is skipped and named, never fatal.
 */
export function parseTimelines(cfg) {
  const enabled = cfg?.timelines_enabled === true;
  const problems = [], explicit = new Map();
  const block = cfg?.timelines;
  if (block != null && (typeof block !== 'object' || Array.isArray(block))) problems.push('timelines: must be a map of <name> → { who, chats, agent, group }');
  else for (const [name, t] of Object.entries(block ?? {})) {
    const bad = (why) => problems.push(`timelines.${name}: ${why} — skipped`);
    if (!NAME_RE.test(name)) { bad('the name must be letters, digits, . _ - (it names a folder)'); continue; }
    if (t != null && (typeof t !== 'object' || Array.isArray(t))) { bad('must be a map'); continue; }
    const e = t ?? {};
    if (e.who != null && (!(typeof e.who === 'string' || Array.isArray(e.who)) || !strList(e.who).length)) { bad('who: must be operator, or a list of sender names / ids'); continue; }
    let chats;
    if (e.chats != null && e.chats !== 'all') {
      if (Array.isArray(e.chats)) chats = { include: strList(e.chats) };
      else if (e.chats && typeof e.chats === 'object' && Array.isArray(e.chats.exclude)) chats = { exclude: strList(e.chats.exclude) };
      else { bad('chats: must be all, a list of chats, or { exclude: [...] }'); continue; }
    }
    if (e.agent != null && (typeof e.agent !== 'string' || !e.agent.trim())) { bad('agent: the handle of the being that orchestrates'); continue; }
    if (e.group != null && (typeof e.group !== 'string' || !e.group.trim())) { bad('group: the chat the digest goes to'); continue; }
    if (e.configuration != null && typeof e.configuration !== 'string') { bad('configuration: a configuration name'); continue; }
    explicit.set(name, { who: e.who == null ? undefined : strList(e.who), chats, agent: e.agent?.trim(), group: e.group?.trim(), configuration: e.configuration?.trim(), names: strList(e.names) });
  }
  if (!enabled) return { enabled, timelines: [], problems };
  const make = (name, e = {}) => ({ name, who: e.who ?? ['operator'], chats: e.chats ?? 'all', agent: e.agent ?? null, group: e.group ?? DEFAULT_GROUP, configuration: e.configuration ?? null, names: e.names ?? [] });
  const dflt = operatorNameOf(cfg);
  const timelines = [make(dflt, explicit.get(dflt))];
  for (const [name, e] of explicit) if (name !== dflt) timelines.push(make(name, e));
  return { enabled, timelines, problems };
}

function chatAdmitted(chats, ev) {
  if (chats === 'all') return true;
  const keys = [ev.chatName, ev.chatId, `${ev.surface}/${ev.chatName}`].filter((x) => x != null).map(norm);
  const hit = (list) => list.some((c) => keys.includes(norm(c)));
  return chats.include ? hit(chats.include) : !hit(chats.exclude);
}

function dayKey(ts, timeZone) {
  const d = new Date(ts);
  if (timeZone) {
    try {
      const p = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      const at = (t) => p.find((x) => x.type === t)?.value;
      if (at('year') && at('month') && at('day')) return `${at('year')}-${at('month')}-${at('day')}`;
    } catch { /* invalid zone → UTC */ }
  }
  return d.toISOString().slice(0, 10);
}

// The network a line came from, so the orchestrator can tell surfaces apart: the bridge's own network name
// (whatsapp, telegram, instagram, app, http …), else the surface.
const networkOf = (ev) => norm(ev.raw?.network ?? ev.surface) || 'unknown';

function formatLine({ ts, network, chat, id, text, timeZone }) {
  let t = String(text ?? '').replace(/\s*\r?\n\s*/g, ' ⏎ ').trim();
  if (!t) return null;
  if (t.length > MAX_TEXT) t = `${t.slice(0, MAX_TEXT)}…`;
  const c = String(chat ?? '?').replace(/\s*\r?\n\s*/g, ' ').trim();
  return `${hhmm(ts ?? Date.now(), timeZone)} · ${network}/${c} · ${id != null ? `#${id}` : '#?'} · ${t}`;
}

export function timelineLine(ev, timeZone) {
  const text = String(ev.body ?? '').trim() || ev.raw?.caption || ev.raw?.fileName || '';
  return formatLine({ ts: ev.ts, network: networkOf(ev), chat: ev.chatName ?? ev.chatId, id: ev.displayId ?? ev.msgId, text, timeZone });
}

// A line's identity inside one day file: its time, id and text (the chat's display name may differ between a live event and a transcript).
const lineKey = (line) => { const [hm, , id, ...text] = line.split(' · '); return `${hm}\0${id}\0${text.join(' · ')}`; };

/**
 * @param {object} o
 * @param {() => object} o.getConfig
 * @param {string} o.dir            <profile>/timelines — the fallback, until the group exists
 * @param {(q:{chatId?:string|null, group?:string}) => Promise<{chatId:string, dir:string, ns?:string}|null>} [o.locate]   boot: the conversation of a chat id (or, once, of a group name) — its chat id, folder and entity ns; null = no such chat
 * @param {() => any} [o.reloadBeats]   boot: the heartbeat loader's forced reload, after on/off
 * @param {string} [o.conversationsDir]  <profile>/conversations — the backfill's source
 * @param {string} o.node           the node's file name (cleaned node_name)
 * @param {(ev) => boolean} o.isOperator   router.isOwner bound to the config
 * @param {string|null} [o.timeZone]
 * @param {() => number} [o.now]
 * @param {(ctx:{name:string, agent:string|null, configuration:string|null, group:string, chatId:string|null, prompt:string}) => Promise<{text?:string}>} [o.turn]  boot: the orchestrator's turn
 * @param {(ctx:{name:string, group:string, chatId:string|null, text:string}) => Promise<boolean|void>} [o.post]   boot: the digest into `group` (false = no such chat)
 * @param {(text:string) => Promise<void>} [o.notify]   boot: one line to the admin chat (the backfill's end)
 */
export function createTimelines({ getConfig, dir, locate = null, reloadBeats = null, conversationsDir = null, node, isOperator, timeZone = null, now = Date.now, io = {}, turn = null, post = null, notify = null, promptFile = PROMPT_FILE, onLog = () => {} } = {}) {
  const appendFile = io.appendFile ?? fsAppend, mkdir = io.mkdir ?? fsMkdir, readFile = io.readFile ?? fsRead;
  const readdir = io.readdir ?? fsReaddir, writeFile = io.writeFile ?? fsWrite, rename = io.rename ?? fsRename, stat = io.stat ?? fsStat;
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const seen = new Set();
  let chain = Promise.resolve();
  let warned = false;
  const states = new Map();   // name → state, loaded once
  const running = new Set(), backfilling = new Set();
  let halt = false;

  const parsed = () => parseTimelines(getConfig?.() ?? {});
  const list = () => parsed().timelines;
  const groupOf = (name) => list().find((x) => x.name === name)?.group ?? DEFAULT_GROUP;
  const fallbackDir = (name) => join(dir, name);
  const pointerFile = (name) => join(fallbackDir(name), `chat.${node}.json`);
  const folders = new Map(), resolving = new Map();   // name → { at, path }

  // The timeline's folder, at use time: by the stored chat id, else the group's name resolved once; the fallback until it exists.
  async function resolveFolder(name) {
    let path = fallbackDir(name);
    if (locate) {
      try {
        let chatId = null;
        try { chatId = JSON.parse(await readFile(pointerFile(name), 'utf8')).chatId ?? null; } catch { /* not stored yet */ }
        const at = await locate(chatId ? { chatId } : { group: groupOf(name) });
        if (at?.dir) {
          if (!chatId) { await mkdir(fallbackDir(name), { recursive: true }); await writeFile(pointerFile(name), JSON.stringify({ chatId: at.chatId }), 'utf8'); const st = states.get(name); if (st) st.chatId = at.chatId; }
          path = join(at.dir, TIMELINE_DIR);
          await migrate(name, path);
        }
      } catch (e) { onLog(`timelines ${name}: folder lookup failed, using ${path} — ${e?.message ?? e}`); }
    }
    folders.set(name, { at: now(), path });
    return path;
  }
  function folder(name) {
    const hit = folders.get(name);
    if (hit && now() - hit.at < FOLDER_TTL_MS) return Promise.resolve(hit.path);
    if (!resolving.has(name)) resolving.set(name, resolveFolder(name).finally(() => resolving.delete(name)));
    return resolving.get(name);
  }
  // The fallback's files into the group folder, once: what is already there stays, and the log says what moved.
  async function migrate(name, target) {
    const from = fallbackDir(name);
    let names = [];
    try { names = (await readdir(from)).filter((f) => f !== basename(pointerFile(name))); } catch { return; }
    const moves = [];
    for (const f of names) { try { if ((await stat(join(from, f))).isFile()) moves.push(f); } catch { /* gone */ } }
    if (!moves.length) return;
    await mkdir(target, { recursive: true });
    let moved = 0;
    for (const f of moves) {
      try { await stat(join(target, f)); onLog(`timelines ${name}: ${f} is in both ${from} and ${target} — left in place`); continue; } catch { /* free */ }
      await rename(join(from, f), join(target, f)); moved++;
    }
    onLog(`timelines ${name}: the group exists now — moved ${moved} files from ${from} to ${target}`);
  }
  const stateFile = async (name) => join(await folder(name), `state.${node}.json`);
  const mapFile = async (name) => join(await folder(name), `map.${node}.md`);

  // ── capture ──
  const operatorNames = (t) => new Set([t.name, operatorNameOf(getConfig?.() ?? {}), ...t.names].map(norm));
  function matches(t, ev, human) {
    if (!human) return false;
    const operator = isOperator(ev);
    return t.who.some((w) => norm(w) === 'operator' ? operator : (norm(ev.senderName) === norm(w) || (ev.senderId != null && String(ev.senderId) === w)));
  }
  function capture(ev, { human = true } = {}) {
    try {
      const ts = ev.ts ?? now();
      const hit = list().filter((t) => matches(t, ev, human) && chatAdmitted(t.chats, ev));
      if (!hit.length) return Promise.resolve(0);
      const line = timelineLine(ev, timeZone);
      if (!line) return Promise.resolve(0);
      const key = `${ev.kind}\0${ev.msgHash ?? `${ev.surface}\0${ev.chatId}\0${ev.msgId ?? ev.displayId ?? line}`}`;
      if (seen.has(key)) return Promise.resolve(0);
      seen.add(key);
      if (seen.size > 5000) seen.delete(seen.values().next().value);
      const file = `${dayKey(ts, timeZone)}.${node}.md`;
      const job = chain.then(async () => {
        for (const t of hit) {
          try { const d = await folder(t.name); await mkdir(d, { recursive: true }); await appendFile(join(d, file), `${line}\n`, 'utf8'); }
          catch (e) { if (!warned) { warned = true; onLog(`timelines: write to ${t.name} failed (logged once, ingestion unaffected): ${e?.message ?? e}`); } }
        }
        return hit.length;
      });
      chain = job.catch(() => {});
      return job;
    } catch (e) {
      if (!warned) { warned = true; onLog(`timelines: capture failed (logged once, ingestion unaffected): ${e?.message ?? e}`); }
      return Promise.resolve(0);
    }
  }
  const flush = () => chain;

  // ── state ──
  async function stateOf(name) {
    if (states.has(name)) return states.get(name);
    let s = { cursors: {}, lastRunAt: null, lastLines: 0, lastError: null, backfill: null };
    try { s = { ...s, ...JSON.parse(await readFile(await stateFile(name), 'utf8')) }; } catch { /* none yet */ }
    try { s.chatId = JSON.parse(await readFile(pointerFile(name), 'utf8')).chatId ?? s.chatId ?? null; } catch { /* no group yet */ }
    states.set(name, s);
    return s;
  }
  async function saveState(name, s) {
    const file = await stateFile(name);
    await mkdir(await folder(name), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(s, null, 2), 'utf8');
    await rename(`${file}.tmp`, file);
  }

  async function dayFiles(name) {
    try { return (await readdir(await folder(name))).filter((f) => /^\d{4}-\d\d-\d\d\..+\.md$/.test(f)).sort(); } catch { return []; }
  }
  // The lines added since the cursor, across every node's day files (each node writes its own), in time order.
  async function newLines(name, cursors) {
    const lines = [], next = { ...cursors }, d = await folder(name);
    for (const f of await dayFiles(name)) {
      let size = 0;
      try { size = (await stat(join(d, f))).size; } catch { continue; }
      const from = Math.min(cursors[f] ?? 0, size);
      if (size <= from) continue;
      const buf = Buffer.from(await readFile(join(d, f)));
      const text = buf.subarray(from, size).toString('utf8');
      const cut = text.lastIndexOf('\n');
      if (cut < 0) continue;                       // a half-written line waits for the next run
      for (const l of text.slice(0, cut).split('\n')) if (LINE_RE.test(l)) lines.push(`${f.slice(0, 10)} ${l}`);
      next[f] = from + Buffer.byteLength(text.slice(0, cut + 1));
    }
    return { lines: lines.sort(), next };         // stable: a backfill appends old days late, the prompt reads them in order
  }
  async function linesToday(name) {
    const f = join(await folder(name), `${dayKey(now(), timeZone)}.${node}.md`);
    try { return String(await readFile(f, 'utf8')).split('\n').filter((l) => LINE_RE.test(l)).length; } catch { return 0; }
  }

  // ── backfill ──
  // Every transcript file of every conversation folder, in a fixed order.
  async function transcriptFiles() {
    const out = [];
    if (!conversationsDir) return out;
    const dirs = async (p) => { try { return (await readdir(p, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; } };
    const files = async (p) => { try { return (await readdir(p)).filter((f) => /^transcript.*\.md$/.test(f)).sort(); } catch { return []; } };
    for (const surface of await dirs(conversationsDir)) {
      if (BACKFILL_SKIP_DIRS.has(surface) || surface.startsWith('.')) continue;
      for (const slug of await dirs(join(conversationsDir, surface))) {
        const base = join(conversationsDir, surface, slug);
        for (const f of await files(base)) out.push({ surface, slug, rel: `${surface}/${slug}/${f}`, abs: join(base, f) });
        for (const f of await files(join(base, 'transcripts'))) out.push({ surface, slug, rel: `${surface}/${slug}/transcripts/${f}`, abs: join(base, 'transcripts', f) });
      }
    }
    return out;
  }

  // One transcript's lines of `t`, appended to their original day files, minus what is already there. Returns the count added.
  async function backfillFile(t, f, mtimeMs) {
    const text = String(await readFile(f.abs, 'utf8'));
    const chat = parseFrontMatter(text).name ?? f.slug;
    const names = operatorNames(t);
    const byDay = new Map();
    for (const e of transcriptEntries(text, { at: mtimeMs, timeZone })) {
      if (e.stage || e.tag || !e.body?.trim() || NOT_THE_OPERATOR.test(e.body.trim()) || hasNodeSignature(e.body)) continue;
      const mine = t.who.some((w) => norm(w) === 'operator' ? names.has(norm(e.sender)) : norm(e.sender) === norm(w));
      if (!mine || !chatAdmitted(t.chats, { chatName: chat, surface: f.surface })) continue;
      const line = formatLine({ ts: e.ts, network: norm(f.surface), chat, id: e.id, text: e.body, timeZone });
      if (!line) continue;
      const day = dayKey(e.ts, timeZone);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(line);
    }
    let added = 0;
    for (const [day, lines] of byDay) {
      const path = join(await folder(t.name), `${day}.${node}.md`);
      const job = chain.then(async () => {
        let have = '';
        try { have = String(await readFile(path, 'utf8')); } catch { /* new day */ }
        const keys = new Set(have.split('\n').filter((l) => LINE_RE.test(l)).map(lineKey));
        const fresh = lines.filter((l) => !keys.has(lineKey(l)) && keys.add(lineKey(l)));
        if (!fresh.length) return 0;
        await mkdir(await folder(t.name), { recursive: true });
        await appendFile(path, `${fresh.join('\n')}\n`, 'utf8');
        return fresh.length;
      });
      chain = job.catch(() => {});
      added += await job;
    }
    return added;
  }

  /** Backfill one timeline once, in the background: sequential, a pause per file, resumable. Resolves with its end state. */
  async function backfill(t) {
    if (backfilling.has(t.name)) return { skip: 'already running' };
    const s = await stateOf(t.name);
    if (s.backfill?.done) return { skip: 'done' };
    backfilling.add(t.name);
    const bf = s.backfill ??= { done: false, startedAt: now(), files: {}, lines: 0 };
    try {
      let sinceSave = 0;
      for (const f of await transcriptFiles()) {
        if (halt || !list().some((x) => x.name === t.name)) { await saveState(t.name, s).catch(() => {}); return { interrupted: true }; }
        let st; try { st = await stat(f.abs); } catch { continue; }
        if (bf.files[f.rel] === st.size) continue;     // done before an interruption
        try { bf.lines += await backfillFile(t, f, st.mtimeMs); }
        catch (e) { onLog(`timelines ${t.name}: backfill skipped ${f.rel} — ${e?.message ?? e}`); }
        bf.files[f.rel] = st.size;
        if (++sinceSave >= 10) { sinceSave = 0; await saveState(t.name, s).catch(() => {}); }
        await sleep(BACKFILL_PAUSE_MS);
      }
      const n = Object.keys(bf.files).length;
      s.backfill = { done: true, doneAt: now(), files: n, lines: bf.lines };
      await saveState(t.name, s);
      try { await notify?.(`timelines · ${node}: backfill of "${t.name}" done — ${bf.lines} past lines from ${n} transcripts`); } catch (e) { onLog(`timelines ${t.name}: backfill notice failed — ${e?.message ?? e}`); }
      return { done: true, lines: bf.lines };
    } catch (e) {
      onLog(`timelines ${t.name}: backfill stopped — ${e?.message ?? e}`);
      await saveState(t.name, s).catch(() => {});
      return { error: String(e?.message ?? e) };
    } finally { backfilling.delete(t.name); }
  }
  /** Start (or resume) every pending backfill, one timeline after the other. Not awaited by callers. */
  function startBackfills() {
    halt = false;
    return (async () => { for (const t of list()) await backfill(t); })().catch((e) => onLog(`timelines: backfill ${e?.message ?? e}`));
  }
  const stopBackfills = () => { halt = true; };

  // ── orchestrator ──
  const buildPrompt = (t, map, lines) => String(readFileSync(promptFile, 'utf8'))
    .replaceAll('{name}', t.name).replaceAll('{node}', node).replaceAll('{now}', new Date(now()).toISOString()).replaceAll('{to}', t.group)
    .replaceAll('{map}', map.trim() || '(no map yet — this is the first run)').replaceAll('{lines}', lines.join('\n'));

  const tag = (text, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(text); return m ? m[1].trim() : null; };

  // Decide whether a run has anything to do; returns { skip } or { run, lines } (the work, not yet started).
  async function prepare(t) {
    if (running.has(t.name)) return { skip: 'already running' };
    const s = await stateOf(t.name);
    const { lines, next } = await newLines(t.name, s.cursors);
    if (!lines.length) return { skip: 'no new lines since the last run' };
    running.add(t.name);
    const run = async () => {
      try {
        if (typeof turn !== 'function') throw new Error('no turn runner wired');
        let map = ''; try { map = await readFile(await mapFile(t.name), 'utf8'); } catch { /* first run */ }
        let used = lines, over = 0;
        while (used.join('\n').length > MAX_PROMPT_LINES_BYTES && used.length > 1) { used = used.slice(Math.ceil(used.length / 4)); over = lines.length - used.length; }
        const res = await turn({ name: t.name, agent: t.agent, configuration: t.configuration, group: t.group, chatId: s.chatId ?? null, prompt: buildPrompt(t, map, over ? [`(… ${over} older lines omitted — too many for one run)`, ...used] : used) });
        const reply = String(res?.text ?? '');
        const newMap = tag(reply, 'map');
        if (!newMap) throw new Error('the reply had no <map>…</map> — nothing written, cursor not moved');
        await mkdir(await folder(t.name), { recursive: true });
        const mapPath = await mapFile(t.name);
        await writeFile(`${mapPath}.tmp`, `${newMap}\n`, 'utf8');
        await rename(`${mapPath}.tmp`, mapPath);
        s.cursors = next; s.lastRunAt = now(); s.lastLines = lines.length; s.lastError = null;
        await saveState(t.name, s);
        const digest = tag(reply, 'digest');
        if (digest && digest !== '…') {
          try { if ((await post?.({ name: t.name, group: t.group, chatId: s.chatId ?? null, text: digest })) === false) onLog(`timelines ${t.name}: chat "${t.group}" not found — digest not posted`); }
          catch (e) { onLog(`timelines ${t.name}: digest not posted — ${e?.message ?? e}`); }
        }
        return { ok: true, lines: lines.length };
      } catch (e) {
        s.lastError = String(e?.message ?? e).slice(0, 200);
        onLog(`timelines ${t.name}: run failed — ${s.lastError}`);
        await saveState(t.name, s).catch(() => {});
        return { ok: false, error: s.lastError };
      } finally { running.delete(t.name); }
    };
    return { run, lines: lines.length };
  }

  const hm = (ms) => hhmm(ms, timeZone);
  const what = (t) => `${t.who.join(', ')} · ${t.chats === 'all' ? 'all chats' : t.chats.include ? t.chats.include.join(', ') : `all but ${t.chats.exclude.join(', ')}`}`;
  const filtered = (name) => (name ? list().filter((t) => norm(t.name) === norm(name)) : list());
  const backfillNote = (s) => (s.backfill?.done ? `backfill done (${s.backfill.lines} lines)` : s.backfill ? `backfill running (${Object.keys(s.backfill.files).length} files so far)` : 'backfill pending');

  /** This node's answer to /timelines [name]. null = nothing to say (a name this node lacks). */
  async function describe({ name = null, always = false } = {}) {
    const { enabled, problems } = parsed();
    const ts = filtered(name);
    const tail = problems.length ? `\n${problems.join('\n')}` : '';
    if (!enabled) return name && !always ? null : `timelines · ${node}: off${tail}`;
    if (!ts.length) return name && !always ? null : `timelines · ${node}: on, no timeline "${name}"${tail}`;
    const rows = [];
    for (const t of ts) {
      const s = await stateOf(t.name);
      const last = s.lastRunAt ? `${new Date(s.lastRunAt).toISOString().slice(0, 10)} ${hm(s.lastRunAt)} (${s.lastLines} lines)` : 'never';
      rows.push(`• ${t.name} — ${what(t)} · today ${await linesToday(t.name)} lines · last orchestration ${last}${s.lastError ? ` (last run failed: ${s.lastError})` : ''} · group ${t.group} · ${backfillNote(s)}`);
    }
    return `timelines · ${node}: on\n${rows.join('\n')}${tail}`;
  }

  /** /timelines [name] update: run the orchestrators now. Returns the reply (null: this node has no such timeline). */
  async function update({ name = null, always = false } = {}) {
    if (!parsed().enabled) return name && !always ? null : `timelines · ${node}: off`;
    const ts = filtered(name);
    if (!ts.length) return name && !always ? null : `timelines · ${node}: no timeline "${name}"`;
    const rows = [];
    for (const t of ts) {
      const p = await prepare(t);
      if (p.skip) { rows.push(`• ${t.name}: ${p.skip}`); continue; }
      p.run();   // the turn takes minutes; the digest lands in the group when it is done
      rows.push(`• ${t.name}: updating from ${p.lines} new lines — the digest goes to ${t.group}`);
    }
    return `timelines · ${node}:\n${rows.join('\n')}`;
  }

  // The heartbeat loader's extraBeats: one `call` beat per timeline while timelines are on, in the group's entity when it exists.
  // The run is the update the command does, awaited; a failed run throws, so the loader reports it (and never retries).
  async function beats() {
    if (!parsed().enabled) return [];
    const out = [];
    for (const t of list()) {
      const chatId = (await stateOf(t.name)).chatId ?? null;
      let at = null;
      try { at = locate ? await locate(chatId ? { chatId } : { group: t.group }) : null; } catch { /* no entity: a node-level beat */ }
      out.push({ name: `timeline-${t.name}`, frequency: BEAT_EVERY, ...(at?.ns ? { ns: at.ns } : {}), run: async () => {
        const p = await prepare(t);
        if (p.skip) return p.skip;
        const r = await p.run();
        if (!r.ok) throw new Error(r.error);
        return `${r.lines} lines`;
      } });
    }
    return out;
  }

  /** After the toggle was written to config: on starts the backfill, off halts it; the beats follow. Returns the reply line. */
  function toggled(on) {
    Promise.resolve(reloadBeats?.()).catch((e) => onLog(`timelines: beat reload failed — ${e?.message ?? e}`));
    if (!on) { stopBackfills(); return `timelines · ${node}: off — nothing is captured now; the files stay`; }
    startBackfills();
    return `timelines · ${node}: on — ${list().map((t) => `"${t.name}" (${what(t)})`).join('; ')}; the past is being added in the background, one line here when done`;
  }

  return { capture, flush, describe, update, prepare, list, stateOf, backfill, startBackfills, stopBackfills, toggled, beats, folder };
}
