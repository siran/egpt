// The "while you were away" report and the curated /recap. Reads from disk only, so no live
// bridge is needed.
//
// Sources, under EGPT_HOME:
//   wa-chats.json                     per-chat messageCount, broadcastsByAuthor, recent[]
//   reaction-counts.json              msgId -> reaction tally
//   media/<chat>/.media-index.json    files saved per chat
//   last-logon.json                   { ts }, the anchor for "since when"
//
// The caller then resets the counters and stamps a new last-logon.

import { promises as fs, existsSync, writeFileSync, readFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { assignWaIndex, waListToStableCache } from './wa-bindings.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';

// EGPT_HOME, so a test node never touches production state.
const HOME = EGPT_HOME;
// Bridge state is under state/bridge/. Old paths are moved here too because this tool can run
// without the daemon.
const BRIDGE_STATE_DIR = join(HOME, 'state', 'bridge');
function _migratePathOnce(oldPath, newPath) {
  try {
    if (existsSync(oldPath) && !existsSync(newPath)) {
      mkdirSync(dirname(newPath), { recursive: true });
      renameSync(oldPath, newPath);
    }
  } catch (e) { /* best effort */ }
}
const CHATS_PATH       = join(BRIDGE_STATE_DIR, 'wa-chats.json');
const REACTIONS_PATH   = join(BRIDGE_STATE_DIR, 'reaction-counts.json');
const LAST_LOGON_PATH  = join(BRIDGE_STATE_DIR, 'last-logon.json');
_migratePathOnce(join(HOME, 'wa-chats.json'), CHATS_PATH);
_migratePathOnce(join(HOME, 'reaction-counts.json'), REACTIONS_PATH);
_migratePathOnce(join(HOME, 'last-logon.json'), LAST_LOGON_PATH);
const MEDIA_DIR        = join(HOME, 'media');

// Previews shown per selected chat (/recap N).
const DEFAULT_PREVIEWS_PER_CHAT = 3;
// Unpinned chats shown per section; pinned chats always show in full.
const DEFAULT_CHATS_PER_SECTION = 5;

// Returns { text, entries }; the caller registers each entry as a reply target, so
// '@wa-<id> body' reaches that conversation. Files and reactions filter by the last logon;
// recap rows do not, so the report is not empty while there is activity.
export async function buildWelcomeBack({
  maxRecapLines = DEFAULT_PREVIEWS_PER_CHAT,
  includeDms = false,
  emojis = null,
} = {}) {
  const since = _readLastLogonTs();
  const ago   = since ? _formatAgo(Date.now() - since) : null;

  const chats     = await _readChats();
  const reactions = await _readReactions();
  const files     = await _walkMediaFiles(since);

  const recap = await buildRecap({ max: maxRecapLines, includeDms, emojis, since });

  const filesByKind = files.reduce((acc, f) => {
    acc[f.kind] = (acc[f.kind] || 0) + 1;
    return acc;
  }, {});
  const filesTotalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);

  // Highest count wins; ties go to the most recent.
  const reactionEntries = Object.entries(reactions ?? {})
    .filter(([, r]) => (r?.count || 0) > 0)
    .sort((a, b) => {
      const dc = (b[1].count || 0) - (a[1].count || 0);
      if (dc !== 0) return dc;
      return (b[1].lastTs || 0) - (a[1].lastTs || 0);
    });
  const topReaction = reactionEntries[0]?.[1] ?? null;

  const empty = !recap && files.length === 0 && !topReaction;
  if (empty) return null;

  const titleText = ago
    ? `welcome back — since ${ago}.`
    : `welcome back — first logon since the engine started.`;

  // rows: for the Ink _recap renderer; lines: the flat log fallback.
  const rows = [{ type: 'title', text: titleText }];
  const lines = [titleText];

  if (recap) {
    rows.push({ type: 'blank' });
    lines.push('');
    // Recap rows bring their own title, section headers and hint footer.
    for (const row of recap.rows) rows.push(row);
    for (const l of recap.text.split('\n')) lines.push('  ' + l);
  }

  if (files.length > 0) {
    const kindBits = Object.entries(filesByKind)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`);
    const t = `📎 ${files.length} file${files.length === 1 ? '' : 's'} saved (${kindBits.join(' · ')}) → ${_formatSize(filesTotalBytes)}`;
    rows.push({ type: 'hint', text: t });
    lines.push('  ' + t);
  }

  if (topReaction) {
    const emojiList = Object.entries(topReaction.emojis ?? {})
      .sort((a, b) => b[1] - a[1])
      .map(([e, n]) => `${n} ${e}`)
      .join(', ');
    const preview = topReaction.preview
      ? `"${topReaction.preview}"`
      : '(unknown message)';
    const inChat = topReaction.chatJid
      ? chats.find(c => c.jid === topReaction.chatJid)
      : null;
    const where = inChat ? ` in ${_chatDisplayLabel(inChat)}` : '';
    const t = `💥 most-reacted: ${preview}${where}  [${emojiList}]`;
    rows.push({ type: 'hint', text: t });
    lines.push('  ' + t);
  }

  rows.push({ type: 'blank' });
  rows.push({ type: 'hint', text: '/last 50  ·  /channels 20 5  ·  /recap [N] [--all]  chronological recap' });
  rows.push({ type: 'hint', text: '/wa-pending  ·  /tg-pending  for held messages awaiting review' });
  lines.push('');
  lines.push('  /last 50  ·  /channels 20 5  ·  /recap [N] [--all]  chronological recap');
  lines.push('  /wa-pending  ·  /tg-pending  for held messages awaiting review');

  return { text: lines.join('\n'), entries: recap?.entries ?? [], rows, chatList: recap?.chatList ?? [] };
}

// Reset the counters the summary consumed. Idempotent.
export function resetCountersOnDisk() {
  try {
    if (existsSync(CHATS_PATH)) {
      const raw = readFileSync(CHATS_PATH, 'utf8');
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const c of arr) {
          if (!c || typeof c !== 'object') continue;
          c.messageCount = 0;
          if (c.jid === 'status@broadcast') c.broadcastsByAuthor = {};
        }
        writeFileSync(CHATS_PATH, JSON.stringify(arr, null, 2), { mode: 0o600 });
      }
    }
  } catch (e) { console.error(`!! logon-summary.mjs:[catch] ${e?.message ?? e}`); }
  try {
    if (existsSync(REACTIONS_PATH)) writeFileSync(REACTIONS_PATH, '{}', { mode: 0o600 });
  } catch (e) { console.error(`!! logon-summary.mjs:[catch] ${e?.message ?? e}`); }
}

export function writeLastLogonNow() {
  try {
    writeFileSync(LAST_LOGON_PATH, JSON.stringify({ ts: Date.now() }), { mode: 0o600 });
  } catch (e) { console.error(`!! logon-summary.mjs:[catch] ${e?.message ?? e}`); }
}

// The /recap chat list: pinned chats (all), unreplied DMs (all), top groups and status by
// last activity, and other DMs with includeDms; each with its last `max` recent[] previews.
// Returns { text, entries, rows, chatList }: entries register reply targets (recent[] rows are
// not otherwise registered), chatList is what '@waN' resolves against. null if nothing to show.
export async function buildRecap({
  max = DEFAULT_PREVIEWS_PER_CHAT,
  chatsPerSection = DEFAULT_CHATS_PER_SECTION,
  since = null,
  includeDms = false,
  emojis = null,
} = {}) {
  const chats = await _readChats();
  const mediaIndex = await _loadMediaIndex();
  const emo = { ...DEFAULT_EMOJI, ...(emojis || {}) };

  const isPinned = (c) => (c.pinned || 0) > 0 || (c.egptPinned || 0) > 0;
  const isStatus = (c) => c.jid === 'status@broadcast';
  const isGroup  = (c) => !!c.isGroup && !isStatus(c);
  const isDm     = (c) => !c.isGroup && !isStatus(c);
  const recencyDesc = (a, b) => (b.lastActivityTs || 0) - (a.lastActivityTs || 0);

  // Unreplied: the latest recent[] entry is from someone other than the operator.
  const isUnreplied = (c) => {
    const recent = Array.isArray(c.recent) ? c.recent : [];
    if (!recent.length) return false;
    const last = recent[recent.length - 1];
    return last.author && last.author !== 'You';
  };

  const pinnedChats   = chats.filter(isPinned).sort(recencyDesc);
  const unrepliedDms  = chats.filter(c => isDm(c) && !isPinned(c) && isUnreplied(c)).sort(recencyDesc);
  const groupsTop     = chats.filter(c => isGroup(c)  && !isPinned(c)).sort(recencyDesc).slice(0, chatsPerSection);
  const statusTop     = chats.filter(c => isStatus(c) && !isPinned(c)).sort(recencyDesc).slice(0, chatsPerSection);
  const otherDmsTop   = includeDms
    ? chats.filter(c => isDm(c) && !isPinned(c) && !isUnreplied(c)).sort(recencyDesc).slice(0, chatsPerSection)
    : [];

  const sections = [
    { kind: 'pinned',     chats: pinnedChats,   capped: false },
    { kind: 'unrepliedDm',chats: unrepliedDms,  capped: false, label: 'Unreplied DMs' },
    { kind: 'group',      chats: groupsTop,     capped: groupsTop.length === chatsPerSection },
    { kind: 'status',     chats: statusTop,     capped: false },
    { kind: 'dm',         chats: otherDmsTop,   capped: otherDmsTop.length === chatsPerSection, label: 'Other DMs' },
  ];

  if (!sections.some(s => s.chats.length)) return null;

  // Display order. '@waN' labels come from assignWaIndex, not from this list's position.
  const chatList = [];
  for (const s of sections) for (const c of s.chats) chatList.push(c);

  // Each summary fragment adds a count and label to the title line.
  const summaries = [];

  const unrepliedDmCount = chats.filter(c => isDm(c) && !isPinned(c) && isUnreplied(c)).length;
  if (unrepliedDmCount) summaries.push(`${unrepliedDmCount} unreplied DM${unrepliedDmCount === 1 ? '' : 's'}`);
  const unrepliedGroupCount = chats.filter(c => isGroup(c) && !isPinned(c) && isUnreplied(c)).length;
  if (unrepliedGroupCount) summaries.push(`${unrepliedGroupCount} active group${unrepliedGroupCount === 1 ? '' : 's'}`);

  // Status posts since the cutoff, or all stored ones.
  const statusChat = chats.find(c => isStatus(c));
  const statusCount = statusChat && Array.isArray(statusChat.recent)
    ? (since ? statusChat.recent.filter(r => r.ts >= since).length : statusChat.recent.length)
    : 0;
  if (statusCount) summaries.push(`${statusCount} status post${statusCount === 1 ? '' : 's'}`);

  // _formatAgo already appends ' ago'.
  const sinceClause = since ? ` since ${_formatAgo(Date.now() - since)}` : '';
  const summaryClause = summaries.length
    ? ' · ' + summaries.join(' · ')
    : (since ? ' · caught up' : '');
  const dmsClause = includeDms ? '' : ' (DMs hidden — --all)';
  const titleText = `recap${summaryClause}${sinceClause}${dmsClause}`;

  const rows = [{ type: 'title', text: titleText }];
  const lines = [titleText];
  const entries = [];

  for (const section of sections) {
    if (!section.chats.length) continue;
    const emoji = emo[section.kind] ?? emo.dm ?? '';
    const label = section.label ?? SECTION_LABEL_TEXT[section.kind] ?? section.kind;
    const more = section.capped ? ` (top ${chatsPerSection})` : '';
    rows.push({ type: 'blank' });
    rows.push({ type: 'section', section: section.kind, emoji, label: label + more });
    lines.push('');
    lines.push(`  ${emoji} ${label}${more}`);

    for (const c of section.chats) {
      // @waN stays with the chat that first claimed it for the session.
      const waIdx = assignWaIndex(c.jid);
      const kindTag = isStatus(c) ? 'status' : (isGroup(c) ? 'group' : '1:1');
      const displayName = (c.name && c.name.trim() ? c.name.trim() : (c.jid?.split('@')[0] ?? '?'))
        .replace(/\s+\(group\)$/, '')
        .replace(/^DM with\s+/, '');
      // _formatAgo already appends "ago".
      const ageText = c.lastActivityTs > 0
        ? _formatAgo(Date.now() - c.lastActivityTs)
        : (c.creationTs > 0 ? 'dormant' : 'never');
      rows.push({
        type: 'chat-header',
        section: section.kind,
        waIdx,
        pinned: isPinned(c),
        kindTag,
        chatLabel: displayName,
        age: ageText,
      });
      const pin = isPinned(c) ? '📌 ' : '';
      lines.push(`    ${pin}@wa${waIdx}  [${kindTag}]  ${displayName}  (${ageText})`);

      // The last `max` non-empty previews, each registered as a reply target.
      const recent = Array.isArray(c.recent) ? c.recent : [];
      const slice = recent.filter(r => r && typeof r.text === 'string' && r.text.trim() && r.ts).slice(-max);
      for (const r of slice) {
        let stableId = null, replyTarget = null;
        if (r.key?.id) {
          stableId = `wa-${r.key.id}`;
          replyTarget = {
            kind: 'wa',
            chatId: c.jid,
            key: { id: r.key.id, fromMe: !!r.key.fromMe, remoteJid: c.jid },
            raw: { conversation: r.text },
          };
          entries.push({ stableId, replyTarget });
        }
        const enriched = _enrichStoredReaction(r.text, chats);
        let mediaPath = null;
        if (mediaIndex && r.key?.id) {
          const m = mediaIndex.get(r.key.id);
          if (m?.path) mediaPath = m.path;
        }
        rows.push({
          type: 'preview',
          section: section.kind,
          author: r.author ?? '?',
          body: enriched,
          stableId,
          ts: r.ts,
          mediaPath,
        });
        // Flat fallback carries the id and HH:MM so they can be copied from logs.
        const d = r.ts ? new Date(r.ts) : null;
        const hhmm = d ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
        const idDisp = stableId ? stableId.replace(/^([a-z]+)-/, '$1_').slice(0, 11) : '';
        lines.push(`       ${r.author ?? '?'}: ${enriched.replace(/\s+/g, ' ').trim()}  ${idDisp}  ${hhmm}`);
      }
    }
  }

  rows.push({ type: 'blank' });
  rows.push({ type: 'hint', text: '@waN to address a chat · @<id> <body> to reply · /recap N for more previews · /recap --all for DMs' });
  lines.push('');
  lines.push('  @waN to address a chat · @<id> <body> to reply · /recap N for more previews · /recap --all for DMs');

  // chatList is dense, in display order; callers wrap it with waListToStableCache.
  return { text: lines.join('\n'), entries, rows, chatList };
}

// Pinned chats float above all kinds; then groups, status, DMs.
const SECTION_ORDER = ['pinned', 'group', 'status', 'dm'];
const SECTION_LABEL_TEXT = {
  pinned: 'Pinned',
  group:  'Groups',
  status: 'Status feed',
  dm:     'DMs',
};
// Defaults, overridable per theme through `emojis`.
const DEFAULT_EMOJI = {
  pinned: '📌',
  group:  '👥',
  status: '📡',
  dm:     '💬',
};

function _sectionForChat(c) {
  // `pinned` is WhatsApp's own pin, `egptPinned` the eGPT overlay.
  if ((c.pinned || 0) > 0 || (c.egptPinned || 0) > 0) return 'pinned';
  if (c.jid === 'status@broadcast') return 'status';
  if (c.isGroup) return 'group';
  return 'dm';
}

// Stored '[reaction <emoji> (msg <8-char prefix>)]' placeholders get their parent's text from
// the msg-body cache on disk, then from each chat's recent[]; first prefix match wins.
const _MSG_BODY_CACHE_PATH = join(HOME, 'msg-body-cache.json');
let _msgBodyCache = null;
function _loadMsgBodyCache() {
  if (_msgBodyCache) return _msgBodyCache;
  _msgBodyCache = new Map();
  try {
    if (existsSync(_MSG_BODY_CACHE_PATH)) {
      const raw = readFileSync(_MSG_BODY_CACHE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [keyId, preview] of Object.entries(parsed)) {
          if (typeof keyId === 'string' && typeof preview === 'string') {
            _msgBodyCache.set(keyId, preview);
          }
        }
      }
    }
  } catch (e) { console.error(`!! logon-summary.mjs:[catch] ${e?.message ?? e}`); /* corrupt file — keep an empty map */ }
  return _msgBodyCache;
}
function _findByKeyPrefix(chats, prefix) {
  if (!prefix) return null;
  const cache = _loadMsgBodyCache();
  // Cache keys are full stanza ids, so scan for the prefix.
  for (const [keyId, preview] of cache.entries()) {
    if (keyId.startsWith(prefix) && preview) return preview;
  }
  for (const c of chats) {
    if (!Array.isArray(c.recent)) continue;
    for (const r of c.recent) {
      if (r?.key?.id?.startsWith(prefix) && r?.text) return r.text;
    }
  }
  return null;
}

const _REACTION_PLACEHOLDER_RE = /^\[reaction\s+(\S+)\s+\(msg\s+([A-Za-z0-9]+)\)\]$/;
const _REACTION_REMOVED_RE     = /^\[reaction\s+removed\s+\(msg\s+([A-Za-z0-9]+)\)\]$/;
function _enrichStoredReaction(text, chats) {
  if (typeof text !== 'string') return text;
  let m = text.match(_REACTION_PLACEHOLDER_RE);
  if (m) {
    const parent = _findByKeyPrefix(chats, m[2]);
    if (!parent) return text;
    const oneLine = parent.replace(/\s+/g, ' ').trim();
    const snippet = oneLine.length > 60 ? oneLine.slice(0, 59) + '…' : oneLine;
    return `[reaction ${m[1]} to "${snippet}"]`;
  }
  m = text.match(_REACTION_REMOVED_RE);
  if (m) {
    const parent = _findByKeyPrefix(chats, m[1]);
    if (!parent) return text;
    const oneLine = parent.replace(/\s+/g, ' ').trim();
    const snippet = oneLine.length > 60 ? oneLine.slice(0, 59) + '…' : oneLine;
    return `[reaction removed from "${snippet}"]`;
  }
  return text;
}

function _collectRecent(chats, since, max, { includeDms = true, mediaIndex = null } = {}) {
  const all = [];
  for (const c of chats) {
    if (!Array.isArray(c.recent)) continue;
    const section = _sectionForChat(c);
    // Pinned chats show even without includeDms.
    if (!includeDms && section === 'dm') continue;
    const label = _chatDisplayLabel(c);
    for (const r of c.recent) {
      if (!r || typeof r.text !== 'string' || !r.text.trim()) continue;
      if (!r.ts) continue;
      if (since && r.ts < since) continue;
      // The full key id is stored; the display truncates it and replies prefix-match.
      let stableId = null, replyTarget = null;
      if (r.key && typeof r.key.id === 'string' && r.key.id) {
        stableId = `wa-${r.key.id}`;
        // `raw` carries the body so a reply quotes real content; without it the quote renders
        // as '(unsupported message)'.
        const quotedBody = (typeof r.text === 'string' && r.text.trim()) ? r.text : '';
        replyTarget = {
          kind: 'wa',
          chatId: c.jid,
          key: { id: r.key.id, fromMe: !!r.key.fromMe, remoteJid: c.jid },
          raw: { conversation: quotedBody },
        };
      }
      // Saved media path, so the renderer can make the body an OSC 8 hyperlink.
      let mediaPath = null;
      if (mediaIndex && r.key?.id) {
        const m = mediaIndex.get(r.key.id);
        if (m?.path) mediaPath = m.path;
      }
      all.push({
        ts: r.ts,
        author: r.author ?? '?',
        // Resolve reaction placeholders; unchanged if the parent is gone.
        text: _enrichStoredReaction(r.text, chats),
        chatLabel: label,
        section,
        stableId,
        replyTarget,
        mediaPath,
        chat: c,
      });
    }
  }
  // Trim to `max`, pinned first, then newest; the re-sort below restores grouping.
  all.sort((a, b) => {
    const ap = a.section === 'pinned' ? 0 : 1;
    const bp = b.section === 'pinned' ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return b.ts - a.ts;
  });
  const trimmed = all.slice(0, max);
  // Display: by section, then chat label, then oldest first within a chat.
  const sectionRank = (s) => {
    const i = SECTION_ORDER.indexOf(s);
    return i < 0 ? SECTION_ORDER.length : i;
  };
  trimmed.sort((a, b) => {
    const ds = sectionRank(a.section) - sectionRank(b.section);
    if (ds !== 0) return ds;
    const dc = a.chatLabel.localeCompare(b.chatLabel);
    if (dc !== 0) return dc;
    return a.ts - b.ts;
  });
  return trimmed;
}

// The id shows 'wa_…' instead of 'wa-…' so a double-click selects it whole. The @-reply handler
// accepts either; storage keeps the hyphen.
function _displayId(stableId) {
  if (!stableId) return '';
  return stableId.replace(/^([a-z]+)-/, '$1_');
}

// `cont`: same speaker as the previous row, so the author label is dropped and the row indented.
function _formatRecapLine(m, cont = false) {
  const d = new Date(m.ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const id = _displayId(m.stableId).slice(0, 11);
  // Newlines are flattened but the body is not truncated.
  const body = String(m.text ?? '').replace(/\s+/g, ' ').trim();
  if (cont) {
    return `  ${body}  ${id}  ${hh}:${mm}`;
  }
  const author = _short(m.author, 28);
  return `${author}: ${body}  ${id}  ${hh}:${mm}`;
}

function _short(s, maxLen) {
  if (!s) return '';
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + '…';
}

function _pad(s, width) {
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function _readLastLogonTs() {
  try {
    const raw = readFileSync(LAST_LOGON_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const ts = Number(parsed?.ts);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch { return null; }
}

async function _readChats() {
  try {
    if (!existsSync(CHATS_PATH)) return [];
    const raw = await fs.readFile(CHATS_PATH, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

async function _readReactions() {
  try {
    if (!existsSync(REACTIONS_PATH)) return {};
    const raw = await fs.readFile(REACTIONS_PATH, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch { return {}; }
}

// msgId -> { kind, path } from every media/<chat>/.media-index.json; empty if there is none.
async function _loadMediaIndex() {
  const out = new Map();
  let chatDirs = [];
  try { chatDirs = await fs.readdir(MEDIA_DIR); } catch { return out; }
  for (const chatDir of chatDirs) {
    const idxPath = join(MEDIA_DIR, chatDir, '.media-index.json');
    if (!existsSync(idxPath)) continue;
    let idx = {};
    try { idx = JSON.parse(await fs.readFile(idxPath, 'utf8')); } catch { continue; }
    for (const [msgId, entry] of Object.entries(idx ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.deleted) continue;
      if (entry.path) out.set(msgId, { kind: entry.kind || 'file', path: entry.path });
    }
  }
  return out;
}

async function _walkMediaFiles(since) {
  const out = [];
  let chatDirs = [];
  try { chatDirs = await fs.readdir(MEDIA_DIR); } catch { return out; }
  for (const chatDir of chatDirs) {
    const idxPath = join(MEDIA_DIR, chatDir, '.media-index.json');
    if (!existsSync(idxPath)) continue;
    let idx = {};
    try { idx = JSON.parse(await fs.readFile(idxPath, 'utf8')); } catch { continue; }
    for (const [msgId, entry] of Object.entries(idx ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.deleted) continue;
      const ts = Number(entry.ts) || 0;
      if (since && ts < since) continue;
      let size = 0;
      try { const st = await fs.stat(entry.path); size = st.size; } catch {}
      out.push({ msgId, kind: entry.kind || 'file', ts, size, path: entry.path });
    }
  }
  return out;
}

function _chatDisplayLabel(c) {
  if (c.jid === 'status@broadcast') return 'WA status feed';
  const isGroup = !!c.isGroup;
  const fallback = c.jid?.split('@')[0]?.split(':')[0] ?? '?';
  const name = (c.name && c.name.trim()) ? c.name.trim() : fallback;
  return isGroup ? `${name} (group)` : `DM with ${name}`;
}

function _snippet(text, max = 70) {
  if (!text) return '';
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return oneLine.slice(0, max - 1) + '…';
}

function _formatAgo(ms) {
  if (ms < 60_000)        return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000)     return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000)    return `${(ms / 3_600_000).toFixed(1)}h ago`;
  return `${(ms / 86_400_000).toFixed(1)}d ago`;
}

function _formatSize(bytes) {
  if (bytes < 1024)         return `${bytes}B`;
  if (bytes < 1024 * 1024)  return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 ** 3)    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)}GB`;
}
