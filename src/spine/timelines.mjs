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
// chat: the conversation folder itself, the data files named timeline-<day>.<node>.md, timeline-map.<node>.md, timeline-cursor.<node>.json,
// timeline-state.<node>.json — the prefix keeps them grouped and apart from the being's transcript*.md. The group's
// name is resolved ONCE to a chat id (injected `locate`: the registry's resolveTarget, then the entry's Room), the id is stored
// (chat.<node>.json beside the fallback, and in timeline-state.<node>.json), and every later use finds the folder by that id — a renamed group
// breaks nothing. Until the group exists the folder is <home>/timelines/<name>/; when it appears the fallback's files are moved into
// the group folder once, and the log says so. As a conversation folder it is covered by `sync.chats` like any other.
//
// CAPTURE (structural, no model). The spine's one ingestion point (spine.mjs handleFast, beside transcript.log) hands every
// recorded line here, whatever its surface. A line whose sender a timeline's `who` names, in a chat its `chats` admits, is appended to
// <group folder>/timeline-<YYYY-MM-DD>.<node>.md:  `HH:MM · <network>/<chat> · #<msg id> · <text>`. The operator is the existing
// operator logic (router.isOwner, injected). A failing write is logged once and never reaches ingestion.
//
// BACKFILL. The first time a timeline is on, a background pass reads this node's transcripts (every conversation folder's
// transcript*.md and transcripts/*.md) and adds each past line of `who` to the day file of its original date and time, skipping lines
// already there. Transcripts carry display names, not ids, so `operator` is recognised by the timeline's name, operator_name and
// `names`. GENTLE: one file at a time, a pause between files, never parallel. RESUMABLE: timeline-state.<node>.json keeps the files done.
//
// ORCHESTRATION is the being's, not the spine's (operator 2026-12-16: "the spine wakes what the heartbeat tells it"). `/timelines on`
// seeds, in the group's conversation folder, a normal agent beat — heartbeats/timeline.<node>.yaml, every 3h, the timeline's agent
// (else the group's default being) — and the textecutable scripts/timeline.<node>.x.md it follows: read the day files since the being's
// own cursor (timeline-cursor.<node>.json), rewrite timeline-map.<node>.md, reply with a short digest (or …), which the heartbeat
// path posts in the group. Each node seeds its own file, so each node orchestrates separately. Seeds are never overwritten; `off`
// removes the beat only while it is still byte-for-byte what was seeded. `update` fires that beat now (the loader's runNow).
import { appendFile as fsAppend, mkdir as fsMkdir, readFile as fsRead, readdir as fsReaddir, writeFile as fsWrite, rename as fsRename, stat as fsStat, unlink as fsUnlink, rmdir as fsRmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hhmm } from '../dispatch-line.mjs';
import { transcriptEntries } from '../transcript-log.mjs';
import { parseFrontMatter } from '../transcript-meta.mjs';
import { hasNodeSignature } from '../node-signature.mjs';

const SKELETONS = fileURLToPath(new URL('../../config/skeletons/', import.meta.url));
export const BEAT_SKELETON = 'timeline-beat.yaml', ORCHESTRATE_SKELETON = 'timeline-orchestrate.x.md', LEGACY_ORCHESTRATE = 'orchestrate.x.md';
export const DEFAULT_GROUP = 'eGPT Timelines';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LINE_RE = /^[0-9]{2}:[0-9]{2} · /;
const MAX_TEXT = 2000;
const BACKFILL_PAUSE_MS = 40;
export const TIMELINE_DIR = 'timeline';   // the retired subfolder, migrated away
// Pre-flat names → timeline-*; null for anything that is not a timeline data file.
const flatName = (f) => /^timeline-/.test(f) ? f : /^\d{4}-\d\d-\d\d\..+\.md$/.test(f) || /^(map|cursor|state)\./.test(f) ? `timeline-${f}` : null;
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
 * @param {(q:{agent:string|null, chatId:string}) => string|null} [o.beingOf]   boot: the handle of the being that orchestrates (the given one, else the group's default); null = none on this node
 * @param {() => any} [o.reloadBeats]   boot: the heartbeat loader's reload, after a beat file is written or removed
 * @param {(q:{ns:string, node:string}) => Promise<'fired'|'running'|null>} [o.runBeat]   boot: fire the group's timeline beat now (the loader's runNow); null = no such beat
 * @param {string} [o.conversationsDir]  <profile>/conversations — the backfill's source
 * @param {string} o.node           the node's file name (cleaned node_name)
 * @param {(ev) => boolean} o.isOperator   router.isOwner bound to the config
 * @param {string|null} [o.timeZone]
 * @param {() => number} [o.now]
 * @param {(text:string) => Promise<void>} [o.notify]   boot: one line to the admin chat (the backfill's end)
 */
export function createTimelines({ getConfig, dir, locate = null, reloadBeats = null, conversationsDir = null, node, isOperator, timeZone = null, now = Date.now, io = {}, notify = null, beingOf = null, runBeat = null, skeletons = SKELETONS, onLog = () => {} } = {}) {
  const appendFile = io.appendFile ?? fsAppend, mkdir = io.mkdir ?? fsMkdir, readFile = io.readFile ?? fsRead;
  const rmdir = io.rmdir ?? fsRmdir, readdir = io.readdir ?? fsReaddir, writeFile = io.writeFile ?? fsWrite, rename = io.rename ?? fsRename, stat = io.stat ?? fsStat, unlink = io.unlink ?? fsUnlink;
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const seen = new Set();
  let chain = Promise.resolve();
  let warned = false;
  const states = new Map();   // name → state, loaded once
  const backfilling = new Set();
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
          path = at.dir;
          await migrate(name, fallbackDir(name), path, basename(pointerFile(name)));
          await migrate(name, join(path, TIMELINE_DIR), path);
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
  // Timeline files from `from` (the fallback, or the retired timeline/ subfolder) into the group folder under their flat names, once:
  // what is already there stays, the log says what moved, and an emptied timeline/ is removed.
  async function migrate(name, from, target, skip = null) {
    let names = [];
    try { names = (await readdir(from)).filter((f) => f !== skip); } catch { return; }
    const moves = [];
    for (const f of names) { try { if (flatName(f) && (await stat(join(from, f))).isFile()) moves.push(f); } catch { /* gone */ } }
    if (!moves.length) return;
    await mkdir(target, { recursive: true });
    let moved = 0;
    for (const f of moves) {
      const to = flatName(f);
      try { await stat(join(target, to)); onLog(`timelines ${name}: ${f} is in both ${from} and ${target} — left in place`); continue; } catch { /* free */ }
      await rename(join(from, f), join(target, to)); moved++;
    }
    onLog(`timelines ${name}: moved ${moved} files from ${from} to ${target}`);
    if (basename(from) === TIMELINE_DIR) await rmdir(from).catch(() => {});
  }
  const stateFile = async (name) => join(await folder(name), `timeline-state.${node}.json`);
  const mapFile = async (name) => join(await folder(name), `timeline-map.${node}.md`);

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
      const file = `timeline-${dayKey(ts, timeZone)}.${node}.md`;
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
    let s = { backfill: null, beat: null };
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

  async function linesToday(name) {
    const f = join(await folder(name), `timeline-${dayKey(now(), timeZone)}.${node}.md`);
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
      const path = join(await folder(t.name), `timeline-${day}.${node}.md`);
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
      rows.push(`• ${t.name} — ${what(t)} · today ${await linesToday(t.name)} lines · group ${t.group} · ${await beatNote(t)} · ${backfillNote(s)}`);
    }
    return `timelines · ${node}: on\n${rows.join('\n')}${tail}`;
  }

  // ── the orchestration beat (the being's work, not the spine's) ──
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const exists = async (p) => { try { await stat(p); return true; } catch { return false; } };
  const fill = (text, t) => text.replaceAll('{agent}', t.agent ?? '').replaceAll('{node}', node).replaceAll('{name}', t.name).replaceAll('{group}', t.group);
  async function groupAt(t) {
    if (!locate) return null;
    const chatId = (await stateOf(t.name)).chatId ?? null;
    return locate(chatId ? { chatId } : { group: t.group });
  }
  const beatPath = (at) => join(at.dir, 'heartbeats', `timeline.${node}.yaml`);

  /** Seed the beat and its textecutable into the group's conversation folder, whichever is missing; never overwrites. Returns a line. */
  async function ensureBeat(t) {
    try {
      const at = await groupAt(t);
      if (!at?.dir) return `${t.name}: no group "${t.group}" yet — run /timelines update once it exists to seed its beat`;
      const agent = beingOf ? await beingOf({ agent: t.agent, chatId: at.chatId }) : null;
      if (!agent) return `${t.name}: no being on this node to orchestrate${t.agent ? ` ("${t.agent}" is none here)` : ''} — no beat`;
      const scriptName = `timeline.${node}.x.md`, x = join(at.dir, 'scripts', scriptName), beat = beatPath(at);
      const made = [], old = join(at.dir, TIMELINE_DIR, LEGACY_ORCHESTRATE);
      if (!(await exists(x))) {
        await mkdir(join(x, '..'), { recursive: true });
        if (await exists(old)) { await rename(old, x); made.push(`moved ${LEGACY_ORCHESTRATE} to scripts/${scriptName}`); }
        else { await writeFile(x, fill(String(await readFile(join(skeletons, ORCHESTRATE_SKELETON), 'utf8')), t), 'utf8'); made.push(`scripts/${scriptName}`); }
      }
      if (!(await exists(beat))) {
        const body = fill(String(await readFile(join(skeletons, BEAT_SKELETON), 'utf8')), { ...t, agent });
        await mkdir(join(beat, '..'), { recursive: true });
        await writeFile(beat, body, 'utf8');
        const s = await stateOf(t.name); s.beat = { file: beat, sha: sha(body) }; await saveState(t.name, s);
        made.push(`heartbeats/timeline.${node}.yaml`);
        await Promise.resolve(reloadBeats?.()).catch((e) => onLog(`timelines: beat reload failed — ${e?.message ?? e}`));
      }
      return `${t.name}: ${made.length ? `seeded ${made.join(', ')} (agent ${agent}, every 3h)` : 'beat already there'}`;
    } catch (e) { onLog(`timelines ${t.name}: seeding the beat failed — ${e?.message ?? e}`); return `${t.name}: could not seed the beat — ${e?.message ?? e}`; }
  }

  /** Remove the beat this node seeded, only while it is unedited. Returns a line. */
  async function removeBeat(t) {
    try {
      const s = await stateOf(t.name);
      const at = await groupAt(t);
      const file = s.beat?.file ?? (at?.dir ? beatPath(at) : null);
      if (!file || !(await exists(file))) { if (s.beat) { s.beat = null; await saveState(t.name, s); } return `${t.name}: no beat to remove`; }
      if (!s.beat || sha(String(await readFile(file, 'utf8'))) !== s.beat.sha) return `${t.name}: the beat ${file} was edited or is not this node's seed — left in place`;
      await unlink(file);
      s.beat = null; await saveState(t.name, s);
      await Promise.resolve(reloadBeats?.()).catch((e) => onLog(`timelines: beat reload failed — ${e?.message ?? e}`));
      return `${t.name}: beat removed`;
    } catch (e) { onLog(`timelines ${t.name}: removing the beat failed — ${e?.message ?? e}`); return `${t.name}: could not remove the beat — ${e?.message ?? e}`; }
  }
  async function beatNote(t) {
    try {
      const at = await groupAt(t);
      return at?.dir && (await exists(beatPath(at))) ? `beat timeline.${node}.yaml` : 'no beat';
    } catch { return 'no beat'; }
  }

  /** /timelines [name] update: fire the orchestration beat now. Returns the reply (null: this node has no such timeline). */
  async function update({ name = null, always = false } = {}) {
    if (!parsed().enabled) return name && !always ? null : `timelines · ${node}: off`;
    const ts = filtered(name);
    if (!ts.length) return name && !always ? null : `timelines · ${node}: no timeline "${name}"`;
    const rows = [];
    for (const t of ts) {
      try {
        const at = await groupAt(t);
        if (!at?.ns) { rows.push(`• ${t.name}: no group "${t.group}" yet — no beat to fire`); continue; }
        const seeded = await ensureBeat(t);
        const r = await runBeat?.({ ns: at.ns, node });
        rows.push(r === 'fired' ? `• ${t.name}: beat fired — its digest goes to ${t.group}` : r === 'running' ? `• ${t.name}: the beat is still running` : `• ${seeded.replace(/^[^:]+: /, '')} — nothing to fire`);
      } catch (e) { rows.push(`• ${t.name}: could not fire the beat — ${e?.message ?? e}`); }
    }
    return `timelines · ${node}:\n${rows.join('\n')}`;
  }

  /** After the toggle was written to config: on seeds the beats and starts the backfill, off removes the beats and halts it. Returns the reply. */
  async function toggled(on) {
    if (!on) {
      stopBackfills();
      const lines = [];
      for (const t of parseTimelines({ ...(getConfig?.() ?? {}), timelines_enabled: true }).timelines) lines.push(await removeBeat(t));
      return `timelines · ${node}: off — nothing is captured now; the files stay${lines.length ? `\n${lines.join('\n')}` : ''}`;
    }
    startBackfills();
    const lines = [];
    for (const t of list()) lines.push(await ensureBeat(t));
    return `timelines · ${node}: on — ${list().map((t) => `"${t.name}" (${what(t)})`).join('; ')}; the past is being added in the background, one line here when done\n${lines.join('\n')}`;
  }

  return { capture, flush, describe, update, list, stateOf, backfill, startBackfills, stopBackfills, toggled, ensureBeat, removeBeat, folder };
}
