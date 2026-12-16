// 0059 — conversation folders that never held a conversation are archived and pruned.
//
// WHY. A node makes a folder (and a conversations.yaml entry) for every chat that DELIVERS a
// message to it, and a replayed history counts: a node that joins an account, wakes from a long
// sleep, or sees a burst of never-seen chats records the old messages as backfill (backlog,
// src/bridges/beeper.mjs, src/flood-ban.mjs observeChat). So a node ends up with hundreds of
// folders of one to five lines - contacts it never talked to - beside the few it does. The
// operator: "en algún momento se crearon todos mis contactos por error; debería ser solo al llegar
// un mensaje ... podemos limpiar los otros nodos tb". This is that cleanup, once, per node.
//
// IT IS DESTRUCTIVE, SO IT IS ASKED (`approval`): each node's operator approves or declines
// (`/<handle> migrate approve 0059`, `node setup/migrate.mjs --approve 0059`), and plan() prints
// what would go - counts, the first names, what is kept and why - before anything is touched.
//
// A FOLDER IS PRUNED ONLY WHEN EVERY ONE OF THESE HOLDS (any failure keeps it, with the reason):
//   - at most 5 message lines in all of transcript*.md AND transcripts/** (older threads, side
//     transcripts, archives), and a small body (< 16 KiB) - a few huge messages are not "nothing";
//   - no user content: media/ files/ desktop/ scripts/ outbox/ handoffs/ secrets/ heartbeats/ .ssh/
//     hold no file at all (the empty tree the spine seeds is fine, and so is the seeded directives/);
//   - directives/ (and the older identity.d/) hold only seeded cards: byte-identical to the room
//     template (profile or shipped copy) or the spine's own config.readonly.<node>.yaml. A custom
//     40-rules.md, an edited card, a `.local` opt-out, anything else -> kept;
//   - nothing else in the folder (a renames log, a local/ dir, a stray file, a link) - kept;
//   - not named by config.yaml or rooms.yaml (log_to_group, admin_channel, sync.chats, rooms,
//     mouth targets ... searched as the folder name, its name without the -yymmddhhmm stamp, its
//     title and its chat id), not referred to by another conversations.yaml entry that stays
//     (aliasOf, mouth_chat, members ...), and not eGPT Admin / eGPT Logs / SI Logs*.
// Only the chat surfaces are looked at (not room/ agent/ app/ shell/ test/ http/): a room someone
// created on purpose is empty by design.
//
// WHAT IT DOES, in order: the folders are written to <EGPT_HOME>/_archive/deleted-conversations-
// <node>-<stamp>.tar.gz and the archive is read back and checked file by file against the disk
// (nothing is deleted if it differs); conversations.yaml is backed up beside itself; the folders
// are deleted; then each one's conversations.yaml entry is cut - ONLY an entry holding nothing but
// the keys the spine writes by itself (conversation_path, home_dir, transcript, aliasOf, automatic,
// mouth_chat, agents.<x>.{threadId, threadCreatedAt, identityInjectedAt, compactionWelcome,
// identityFeedHash}) and no comment. An entry with any other key (configuration, allowed_users,
// mode, accum, public_commands ...) stays and is listed. The cut is text, so comments and layout of
// everything else are untouched; the result is re-parsed and compared with the original minus those
// entries, and on any mismatch the backup is put back and the migration stops.
//
// SAFE WITH THE SPINE RUNNING. apply() looks again at each folder right before it acts and takes
// only those still qualifying (a message that arrived since the plan keeps its folder), reads
// conversations.yaml at the last moment, writes it through a temp file and a rename, and re-reads
// it first: a write by the spine in between makes it redo the cut on the fresh text. A spine that
// meets a pruned chat again simply makes its folder anew, when a message arrives.
//
// IDEMPOTENT: once pruned there is nothing left that qualifies, and plan() is satisfied.
import {
  existsSync, readFileSync, readdirSync, lstatSync, writeFileSync, mkdirSync, rmSync, renameSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import * as YAML from 'yaml';

export const elevated = false;
// Destructive and the operator's call, per node (setup/migrate.mjs --approve|--decline).
export const approval = true;
export const summary = 'near-empty conversation folders (contacts that never spoke, <= 5 message lines, nothing of the operator\'s in them) are archived to _archive/ and pruned, with their bare conversations.yaml entries';

const ID = '0059';
const MAX_LINES = 5;
const MAX_BODY_BYTES = 16 * 1024;
const NOT_CHAT_SURFACES = new Set(['_archive', 'archive', 'room', 'agent', 'app', 'shell', 'test', 'http']);
const PROTECTED_NAME = /^(eGPT Admin|eGPT Logs|SI Logs)/i;
const JUNK = new Set(['desktop.ini', 'thumbs.db', '.ds_store', '.gitkeep']);
const USER_DIRS = ['media', 'files', 'desktop', 'scripts', 'outbox', 'handoffs', 'secrets', 'heartbeats', '.ssh'];
const SEED_DIRS = ['directives', 'identity.d'];
const KNOWN_DIRS = new Set([...USER_DIRS, ...SEED_DIRS, 'transcripts']);
const AUTO_TOP = new Set(['conversation_path', 'home_dir', 'transcript', 'aliasOf', 'automatic', 'mouth_chat']);
const AUTO_AGENT = new Set(['threadId', 'threadCreatedAt', 'identityInjectedAt', 'compactionWelcome', 'identityFeedHash']);
// a message line: `Sender@[chat].surface (HH:MM) ...`, a being's `[@name (HH:MM)]: ...`, an edit `[ Sender ...`
const ENVELOPE = /^(?:.*@\[[^\]\n]*\]\.\w+ \(|\[@[^\]\n]* \(\d{2}:\d{2}\)\]|\[ )/;

const refuse = (why) => { throw new Error(`${ID} refuses: ${why}`); };
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripStamp = (n) => n.replace(/-\d{10}$/, '');
const stampOf = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

// ─── the conversations.yaml entries, located in the TEXT ────────────────────────────────────
// contacts: / <surface>: (2 spaces) / <chat id>: (4 spaces). A line scanner, not the parser's
// ranges: it is the same layout the spine writes, it is fast, and every cut is checked against the
// parse afterwards, so a layout it misreads can only make an entry "not found", never wrong.
function entryBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let inContacts = false;
  let surface = null;
  let cur = null;
  const close = (endLine) => {
    if (!cur) return;
    // trailing blank lines and comments at column <= 4 belong to what comes next
    let e = endLine;
    while (e > cur.line + 1) {
      const t = lines[e - 1].replace(/\r$/, '');
      if (t.trim() === '' || /^ {0,4}#/.test(t)) e--; else break;
    }
    cur.end = e;
    out.push(cur);
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/\r$/, '');
    if (l.trim() === '') continue;
    const indent = l.length - l.trimStart().length;
    if (l.trimStart().startsWith('#')) { if (indent <= 4) close(i); continue; }
    if (indent === 0) { close(i); inContacts = /^contacts:\s*(#.*)?$/.test(l); surface = null; continue; }
    if (!inContacts) continue;
    if (indent === 2) { close(i); const m = /^ {2}(.+?):\s*(#.*)?$/.exec(l); surface = m ? m[1].replace(/^["']|["']$/g, '') : null; continue; }
    if (indent === 4 && surface) {
      close(i);
      const m = /^ {4}(.+?):\s*(#.*)?$/.exec(l);
      if (m) cur = { surface, id: m[1].replace(/^["']|["']$/g, ''), line: i, end: i + 1 };
    }
  }
  close(lines.length);
  // a comment block directly above an entry, at its own column, goes with it
  for (const b of out) {
    let s = b.line;
    while (s > 0 && /^ {4}#/.test(lines[s - 1].replace(/\r$/, ''))) s--;
    b.start = s;
    b.commentAbove = s < b.line;
    b.body = lines.slice(b.line + 1, b.end).map((x) => x.replace(/\r$/, ''));
  }
  return { lines, blocks: out };
}

function autoOnly(entry, block) {
  if (!isMap(entry)) return 'not a mapping';
  if (block.commentAbove) return 'a comment above it';
  if (block.body.some((l) => l.trimStart().startsWith('#'))) return 'a comment inside it';
  const extra = [];
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'agents') {
      if (!isMap(v)) { extra.push('agents'); continue; }
      for (const [being, rec] of Object.entries(v)) {
        if (!isMap(rec)) { extra.push(`agents.${being}`); continue; }
        for (const f of Object.keys(rec)) if (!AUTO_AGENT.has(f)) extra.push(`agents.${being}.${f}`);
      }
    } else if (!AUTO_TOP.has(k)) extra.push(k);
  }
  return extra.length ? `keys: ${extra.join(', ')}` : null;
}

// ─── the folder survey ───────────────────────────────────────────────────────────────────────
function walk(dir) {
  const out = [];
  const go = (d, rel) => {
    let names;
    try { names = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const n of names) {
      const p = join(d, n.name);
      const r = rel ? `${rel}/${n.name}` : n.name;
      if (n.isSymbolicLink()) { out.push({ path: p, rel: r, kind: 'link' }); continue; }
      if (n.isDirectory()) { out.push({ path: p, rel: r, kind: 'dir' }); go(p, r); continue; }
      out.push({ path: p, rel: r, kind: n.isFile() ? 'file' : 'other' });
    }
  };
  go(dir, '');
  return out;
}

function seedCards(egptHome, repo) {
  const cards = new Map();   // file -> Set of accepted contents
  for (const dir of [join(egptHome, 'config', 'skeletons', 'room'), join(repo, 'config', 'skeletons', 'room')]) {
    let names = [];
    try { names = readdirSync(dir); } catch { names = []; }
    for (const n of names) {
      if (!/^\d+-.+\.md$/i.test(n)) continue;
      if (!cards.has(n)) cards.set(n, new Set());
      cards.get(n).add(readText(join(dir, n)));
    }
  }
  return cards;
}

// name: and chat_id: of a transcript's front matter, read as lines (a Matrix id starts with `!`, which a YAML parser reads as a tag)
function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = {};
  if (!m) return out;
  for (const l of m[1].split('\n')) {
    const kv = /^(name|chat_id):\s*(.*?)\s*$/.exec(l);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function surveyFolder(base, { cards }) {
  const reasons = [];
  let lines = 0;
  let bodyBytes = 0;
  const titles = new Set();
  let st;
  try { st = lstatSync(base); } catch { return { reasons: ['unreadable'], lines: 0, titles }; }
  if (st.isSymbolicLink()) return { reasons: ['the folder is a link'], lines: 0, titles };
  const items = walk(base);
  for (const it of items) if (it.kind === 'link' || it.kind === 'other') reasons.push(`contains a link or special file: ${it.rel}`);
  const top = readdirSync(base, { withFileTypes: true });
  for (const t of top) {
    const lower = t.name.toLowerCase();
    if (JUNK.has(lower)) continue;
    if (t.isDirectory()) { if (!KNOWN_DIRS.has(t.name)) reasons.push(`other directory: ${t.name}/`); continue; }
    if (/^transcript.*\.md$/i.test(t.name)) continue;
    reasons.push(`other file: ${t.name}`);
  }
  const count = (file, text) => {
    for (const l of text.split('\n')) if (ENVELOPE.test(l)) lines++;
    const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
    bodyBytes += Buffer.byteLength(fm ? text.slice(fm[0].length) : text);
    if (/^transcript[^/]*\.md$/i.test(file)) { const h = frontMatter(text); if (h.name) titles.add(String(h.name)); if (h.chat_id) titles.add(String(h.chat_id)); }
  };
  for (const it of items) {
    if (it.kind !== 'file') continue;
    const top1 = it.rel.split('/')[0];
    const lower = it.rel.split('/').pop().toLowerCase();
    if (JUNK.has(lower)) continue;
    if (it.rel.indexOf('/') < 0 && /^transcript.*\.md$/i.test(it.rel)) { count(it.rel, readText(it.path)); continue; }
    if (top1 === 'transcripts') {
      if (/\.md$/i.test(it.rel)) count(it.rel, readText(it.path));
      else reasons.push(`transcripts/ holds a non-transcript file: ${it.rel}`);
      continue;
    }
    if (USER_DIRS.includes(top1)) { reasons.push(`${top1}/ holds ${it.rel.slice(top1.length + 1)}`); continue; }
    if (SEED_DIRS.includes(top1)) {
      const sub = it.rel.slice(top1.length + 1);
      if (sub.includes('/')) { reasons.push(`${top1}/ holds ${sub}`); continue; }
      if (/^config\.readonly(\.[\w.-]+)?\.ya?ml$/i.test(sub)) continue;          // the spine's own being-config card
      if (sub === '00-identity.md') continue;                                    // the identity slot, never a user's file
      const accepted = cards.get(sub);
      if (!accepted || !accepted.has(readText(it.path))) reasons.push(`${top1}/${sub} is not the seeded card`);
      continue;
    }
  }
  if (lines > MAX_LINES) reasons.unshift(`${lines} message lines (more than ${MAX_LINES})`);
  if (bodyBytes > MAX_BODY_BYTES) reasons.push(`transcripts hold ${bodyBytes} bytes of body`);
  return { reasons, lines, titles };
}

function listCandidates(ctx) {
  const egptHome = ctx.egptHome;
  const repo = ctx.repo ?? join(dirname(fileURLToPath(import.meta.url)), '..');
  const convDir = join(egptHome, 'conversations');
  const cfgDir = join(egptHome, 'config');
  const result = { convDir, folders: [], kept: [], entryRemovals: [], entryKept: [], yaml: null };
  if (!existsSync(convDir)) return result;

  const yamlFile = join(cfgDir, 'conversations.yaml');
  const yamlText = existsSync(yamlFile) ? readText(yamlFile) : '';
  let data = {};
  if (yamlText) {
    const doc = YAML.parseDocument(yamlText);
    if (doc.errors.length) refuse(`${yamlFile} does not parse: ${doc.errors[0].message}`);
    data = doc.toJS() ?? {};
  }
  const { blocks } = yamlText ? entryBlocks(yamlText) : { blocks: [] };
  const blockOf = new Map(blocks.map((b) => [`${b.surface}\0${b.id}`, b]));
  // folder -> its entries
  const entriesOf = new Map();
  for (const [surface, m] of Object.entries(data.contacts ?? {})) {
    if (!isMap(m)) continue;
    for (const [id, e] of Object.entries(m)) {
      const p = isMap(e) && typeof e.conversation_path === 'string' ? e.conversation_path.replace(/\\/g, '/').replace(/^.*conversations\//, '') : null;
      if (!p) continue;
      if (!entriesOf.has(p)) entriesOf.set(p, []);
      entriesOf.get(p).push({ surface, id: String(id), entry: e, block: blockOf.get(`${surface}\0${id}`) ?? null });
    }
  }

  const cfgText = `${readText(join(cfgDir, 'config.yaml'))}\n${readText(join(cfgDir, 'rooms.yaml'))}`;
  const mentioned = (s) => {
    if (!s || s.length < 2) return false;
    return new RegExp(`(?<![\\w-])${esc(s)}(?![\\w-])`).test(cfgText);
  };
  const cards = seedCards(egptHome, repo);

  let surfaces = [];
  try { surfaces = readdirSync(convDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && !NOT_CHAT_SURFACES.has(d.name)); } catch { surfaces = []; }
  const found = [];
  for (const s of surfaces) {
    let names = [];
    try { names = readdirSync(join(convDir, s.name), { withFileTypes: true }); } catch { names = []; }
    for (const n of names) {
      if (!n.isDirectory() && !n.isSymbolicLink()) continue;
      if (n.name.startsWith('.')) continue;
      const folder = `${s.name}/${n.name}`;
      const sv = surveyFolder(join(convDir, s.name, n.name), { cards });
      const reasons = [...sv.reasons];
      if (PROTECTED_NAME.test(n.name)) reasons.push('eGPT Admin / eGPT Logs / SI Logs are never pruned');
      if (mentioned(n.name) || cfgText.includes(folder)) reasons.push('named in config.yaml or rooms.yaml');
      else if (mentioned(stripStamp(n.name))) reasons.push(`its name "${stripStamp(n.name)}" is in config.yaml or rooms.yaml`);
      else for (const t of sv.titles) if (mentioned(t)) { reasons.push(`its title or chat id "${t}" is in config.yaml or rooms.yaml`); break; }
      const ents = entriesOf.get(folder) ?? [];
      for (const e of ents) if (e.id.length >= 6 && cfgText.includes(e.id)) { reasons.push(`its chat id ${e.id} is in config.yaml or rooms.yaml`); break; }
      found.push({ folder, surface: s.name, name: n.name, lines: sv.lines, reasons, ents });
    }
  }

  // an entry another (staying) entry refers to is not cut, so neither is its folder: settle it.
  // What is searched is conversations.yaml minus the blocks about to be cut, and minus the key line
  // of each entry of a pruned folder (an entry that stays although its folder goes is not a
  // reference to it, but an aliasOf / mouth_chat / members line elsewhere is).
  let live = found.filter((f) => !f.reasons.length);
  const lines = yamlText ? yamlText.split('\n') : [];
  for (let again = true; again;) {
    again = false;
    const cutAt = new Set();
    for (const f of live) for (const e of f.ents) if (e.block) {
      const removable = !autoOnly(e.entry, e.block);
      for (let i = removable ? e.block.start : e.block.line; i < (removable ? e.block.end : e.block.line + 1); i++) cutAt.add(i);
    }
    const hay = lines.map((l, i) => (cutAt.has(i) ? '' : l)).join('\n');
    for (const f of live) {
      for (const e of f.ents) {
        if (e.id.length >= 4 && new RegExp(`(?<![\\w-])${esc(e.id)}(?![\\w-])`).test(hay)) { f.reasons.push(`conversations.yaml refers to its chat id ${e.id} from an entry that stays`); again = true; break; }
      }
    }
    live = live.filter((f) => !f.reasons.length);
  }

  for (const f of found) {
    if (f.reasons.length) { if (f.lines <= MAX_LINES) result.kept.push({ folder: f.folder, reasons: f.reasons }); continue; }
    result.folders.push(f);
    for (const e of f.ents) {
      const why = e.block ? autoOnly(e.entry, e.block) : 'its block could not be located in the text';
      if (why) result.entryKept.push({ surface: e.surface, id: e.id, folder: f.folder, why });
      else result.entryRemovals.push({ surface: e.surface, id: e.id, folder: f.folder });
    }
  }
  result.yaml = { file: yamlFile, text: yamlText, data };
  return result;
}

// ─── the archive: a plain tar (pax paths, so any name), gzipped, read back before anything goes ──
function header(name, size, type, mtime) {
  const b = Buffer.alloc(512);
  const put = (s, off, len) => b.write(s.length > len ? s.slice(0, len) : s, off, 'latin1');
  const octal = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
  put(Buffer.from(name, 'utf8').length <= 100 && /^[\x20-\x7e]*$/.test(name) ? name : name.replace(/[^\x20-\x7e]/g, '_').slice(-99), 0, 100);
  put(octal(type === '5' ? 0o755 : 0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(Math.floor(mtime / 1000), 12), 136, 12);
  put('        ', 148, 8);
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const x of b) sum += x;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return b;
}
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf8');
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);

function packTarGz(entries) {   // entries: [{ path, kind: 'file'|'dir', data?: Buffer, mtime }]
  const parts = [];
  for (const e of entries) {
    const name = e.kind === 'dir' ? `${e.path}/` : e.path;
    const pax = paxRecord('path', name);
    parts.push(header('PaxHeader', pax.length, 'x', e.mtime), pax, pad(pax.length));
    const data = e.kind === 'file' ? e.data : Buffer.alloc(0);
    parts.push(header(name, data.length, e.kind === 'dir' ? '5' : '0', e.mtime), data, pad(data.length));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

function readTarGz(buf) {
  const tar = gunzipSync(buf);
  const out = [];
  let off = 0;
  let paxPath = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(h.subarray(124, 135).toString('latin1').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156]);
    const data = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      paxPath = m ? m[1] : null;
      continue;
    }
    const name = (paxPath ?? h.subarray(0, 100).toString('latin1').replace(/\0.*$/, '')).replace(/\/$/, '');
    paxPath = null;
    out.push({ path: name, kind: type === '5' ? 'dir' : 'file', data: Buffer.from(data) });
  }
  return out;
}

function collect(convDir, folders) {
  const entries = [];
  for (const f of folders) {
    const base = join(convDir, f);
    const mt = lstatSync(base).mtimeMs;
    entries.push({ path: f, kind: 'dir', mtime: mt });
    for (const it of walk(base)) {
      const rel = `${f}/${it.rel}`;
      const st = lstatSync(it.path);
      if (it.kind === 'dir') entries.push({ path: rel, kind: 'dir', mtime: st.mtimeMs });
      else if (it.kind === 'file') entries.push({ path: rel, kind: 'file', data: readFileSync(it.path), mtime: st.mtimeMs });
      else throw new Error(`${rel} is not a plain file or directory`);
    }
  }
  return entries;
}

function writeArchive(file, convDir, folders) {
  const entries = collect(convDir, folders);
  const buf = packTarGz(entries);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buf);
  // read it back from the DISK and compare with what is on the disk now
  const back = readTarGz(readFileSync(file));
  const byPath = new Map(back.map((b) => [b.path, b]));
  const missing = [];
  for (const e of entries) {
    const b = byPath.get(e.path);
    if (!b || b.kind !== e.kind || (e.kind === 'file' && !b.data.equals(e.data))) missing.push(e.path);
  }
  if (missing.length || back.length !== entries.length) throw new Error(`the archive ${file} does not match the folders (${missing.length} differ, e.g. ${missing[0] ?? '-'}); nothing was deleted`);
  for (const f of folders) if (!byPath.has(f)) throw new Error(`the archive ${file} lacks ${f}; nothing was deleted`);
  return { files: entries.filter((e) => e.kind === 'file').length, bytes: buf.length };
}

// ─── conversations.yaml: cut the bare entries, atomically, verified ─────────────────────────
function cutEntries(text, removals) {
  const { lines, blocks } = entryBlocks(text);
  const want = new Set(removals.map((r) => `${r.surface}\0${r.id}`));
  const hit = blocks.filter((b) => want.has(`${b.surface}\0${b.id}`));
  const drop = new Set();
  for (const b of hit) for (let i = b.start; i < b.end; i++) drop.add(i);
  const next = lines.filter((_, i) => !drop.has(i)).join('\n');
  return { next, cut: hit.map((b) => `${b.surface}\0${b.id}`) };
}

function editYaml(file, removals, ctx) {
  if (!removals.length) return { removed: [], skipped: [] };
  const original = readFileSync(file);
  const backup = ctx.backup(file);
  ctx.log(`backup: ${backup}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = readFileSync(file);
    const text = before.toString('utf8');
    const { next, cut } = cutEntries(text, removals);
    let bad = null;
    try {
      const doc = YAML.parseDocument(next);
      const expected = YAML.parse(text);
      const gone = new Set(cut);
      for (const [surface, m] of Object.entries(expected.contacts ?? {})) {
        if (!isMap(m)) continue;
        for (const id of Object.keys(m)) if (gone.has(`${surface}\0${id}`)) delete m[id];
        if (!Object.keys(m).length) expected.contacts[surface] = null;
      }
      if (doc.errors.length) bad = doc.errors[0].message;
      else if (cut.length !== removals.length) bad = `cut ${cut.length} of ${removals.length}`;
      else if (!isDeepStrictEqual(doc.toJS(), expected)) bad = 'the result differs from the original minus those entries';
    } catch (e) { bad = e?.message ?? String(e); }
    if (bad) {
      // the cut is not exactly what was asked: put the file back as it was first read and stop
      writeFileSync(file, original);
      throw new Error(`${ID}: the conversations.yaml edit would not re-parse to the original minus ${removals.length} entries (${bad}); the file is as it was, backup ${backup}; restored from ${backup}`);
    }
    const tmp = `${file}.tmp-${ID}`;
    writeFileSync(tmp, next, 'utf8');
    ctx.beforeYamlSwap?.(attempt);   // a test seam: the moment the spine could write
    if (!readFileSync(file).equals(before)) { rmSync(tmp, { force: true }); continue; }   // the spine wrote meanwhile: redo on the fresh text
    renameSync(tmp, file);
    const after = YAML.parseDocument(readFileSync(file, 'utf8'));
    if (after.errors.length) { writeFileSync(file, original); throw new Error(`${ID}: conversations.yaml does not parse after the edit; restored from ${backup}`); }
    return { removed: cut, skipped: [] };
  }
  throw new Error(`${ID}: conversations.yaml kept changing under the edit; left as it was (backup ${backup})`);
}

// ─── plan / apply ────────────────────────────────────────────────────────────────────────────
function nodeName(egptHome) {
  try { const c = YAML.parse(readText(join(egptHome, 'config', 'config.yaml'))); if (c?.node_name) return String(c.node_name).replace(/[^\w.-]/g, '_'); } catch { /* fall through */ }
  return hostname().replace(/[^\w.-]/g, '_');
}

function describe(s) {
  const lines = [];
  const FIRST = 25;
  lines.push(`${s.folders.length} conversation folders to prune: at most ${MAX_LINES} message lines, nothing of the operator's in them`);
  for (const f of s.folders.slice(0, FIRST)) lines.push(`  - ${f.folder}  (${f.lines} line${f.lines === 1 ? '' : 's'})`);
  if (s.folders.length > FIRST) lines.push(`  ... and ${s.folders.length - FIRST} more`);
  lines.push(`conversations.yaml: ${s.entryRemovals.length} bare entries removed${s.entryKept.length ? `; ${s.entryKept.length} kept because they hold more than the spine's own keys:` : ''}`);
  for (const e of s.entryKept.slice(0, 10)) lines.push(`  - ${e.surface}/${e.id} (${e.folder}): ${e.why}`);
  if (s.entryKept.length > 10) lines.push(`  ... and ${s.entryKept.length - 10} more`);
  if (s.kept.length) {
    const byReason = new Map();
    const category = (r) => r
      .replace(/^([\w.]+\/) holds .*/, '$1 holds files')
      .replace(/^(other (?:file|directory)):.*/, '$1')
      .replace(/^(identity\.d|directives)\/.* is not the seeded card/, '$1 card is not the seed')
      .replace(/^its (?:name|title or chat id) .*|^named in .*|^its chat id .*/, 'named in config.yaml or rooms.yaml')
      .replace(/^\d+ message lines.*/, 'more than 5 message lines')
      .replace(/^transcripts hold .*/, 'large transcript body')
      .replace(/^conversations\.yaml refers .*/, 'referred to by a staying entry');
    for (const k of s.kept) for (const r of k.reasons) { const key = category(r); byReason.set(key, (byReason.get(key) ?? 0) + 1); }
    lines.push(`kept although near-empty: ${s.kept.length} folders (by reason: ${[...byReason].map(([r, n]) => `${r} x${n}`).join('; ')})`);
    for (const k of s.kept.slice(0, 10)) lines.push(`  - ${k.folder}: ${k.reasons[0]}`);
    if (s.kept.length > 10) lines.push(`  ... and ${s.kept.length - 10} more`);
  }
  lines.push(`first, all of them are archived to ${'<EGPT_HOME>'}/_archive/deleted-conversations-<node>-<stamp>.tar.gz (read back and verified), and conversations.yaml is backed up beside itself: conversations.yaml.bak-0059-<timestamp>`);
  return lines;
}

export async function plan(ctx) {
  const s = listCandidates(ctx);
  if (!s.folders.length) {
    return { satisfied: true, notes: [s.kept.length ? `no near-empty folder qualifies for pruning (${s.kept.length} are kept for a reason)` : 'no near-empty conversation folders'] };
  }
  const planned = new Set(s.folders.map((f) => f.folder));
  return {
    satisfied: false,
    changes: describe(s),
    apply: async () => {
      const now = ctx.now ? ctx.now() : new Date();
      const again = listCandidates(ctx);
      const final = again.folders.filter((f) => planned.has(f.folder));
      if (!final.length) { ctx.log('nothing qualifies any more (a message arrived, or a file was added)'); return; }
      const names = final.map((f) => f.folder);
      const archive = join(ctx.egptHome, '_archive', `deleted-conversations-${nodeName(ctx.egptHome)}-${stampOf(now)}.tar.gz`);
      const a = writeArchive(archive, again.convDir, names);
      ctx.log(`archived ${names.length} folders (${a.files} files) to ${archive}, verified`);
      const deleted = [];
      const failed = [];
      for (const f of final) {
        try { rmSync(join(again.convDir, f.folder), { recursive: true, force: false }); deleted.push(f.folder); }
        catch (e) { failed.push(`${f.folder}: ${e?.message ?? e}`); }
      }
      ctx.log(`deleted ${deleted.length} folders${failed.length ? `; ${failed.length} could not be deleted` : ''}`);
      const gone = new Set(deleted);
      const removals = again.entryRemovals.filter((r) => gone.has(r.folder));
      if (removals.length && again.yaml.text) {
        const r = editYaml(again.yaml.file, removals, ctx);
        ctx.log(`conversations.yaml: ${r.removed.length} entries removed, ${again.entryKept.filter((k) => gone.has(k.folder)).length} kept (more than the spine's own keys)`);
      }
      for (const k of again.entryKept.filter((k) => gone.has(k.folder))) ctx.log(`entry kept: ${k.surface}/${k.id} (${k.folder}): ${k.why}`);
      if (failed.length) throw new Error(`${ID}: ${failed.length} folders could not be deleted (they stay archived too): ${failed.slice(0, 3).join(' | ')}`);
    },
  };
}
