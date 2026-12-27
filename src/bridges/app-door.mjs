// app-door.mjs — a door's panel as the chat it opens (operator 2026-12-04, "the app as a client of the chat"): its
// conversation's own transcript read back (transcript-log.transcriptEntries) as app messages, the newest LOG_MAX at the
// door's start (seed), then each entry as the transcript service records it (entry) and a being's stream as it is written.
//   - a person's line: from its name, name: its name; the operator's (limbs.app.operator_name): from 'operator'. Its media
//     line, "(<kind> <name>) [saved: <path>]": its file.
//   - a being's line (its label, labelOf): from 'being', being: its key; what the chat got of it (parseReplyActions' prose),
//     then a message per /reply or /question text and per /media file it sent
//   - this node's own output coming back (its frame, rendered <node>, last): not shown — the being's own line is
//   - `posted #<id> "…"` (or this node's post coming back): that being's message has that id
//   - `reacted <emoji> to #<id>`: on that message, one per sender; `edited #<id>`: its text now, edited
//   - a voice note: its saved audio (media/…-audio-<id>.<ext>), its transcription (transcript: true) or why there is none
//     on the same message once that line comes
//   - a stream: one being message, written as it streams (partialProse), settled by that being's line
//   - a turn (working): a row per being at work (working: true, not a message), which its stream writes into and its line
//     settles; gone when the turn ends with neither
//   - any other stage direction, a withheld reply, a stream block read back: not shown
// …and the spine's own reactions as it places and takes them off (reacted), one per account, never recorded: the emoji
// train, the steer ack. One placed on the holder's account comes back through the ear as the operator's: not shown so.
// m.wid: the chat's own id of a message (its line's #<id>), which reactions and edits name; m.replyWid: the one it answers
// ([re #<id>], a being's /reply), m.quote: that message, when it is older than the panel.
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { transcriptEntries } from '../transcript-log.mjs';
import { parseReplyActions, partialProse } from '../spine/reply-actions.mjs';
import { stripInvisible } from '../invisible.mjs';
import { VOICE_MARK, VOICE_FACTS, VOICE_ARRIVAL_MARK, VOICE_FAILED_MARK } from '../incoming-media.mjs';
import { slugPart, mediaIndexName } from '../media-save.mjs';
import { roomSync } from '../room-core.mjs';
import { LOG_MAX } from './limb-panel.mjs';
import { stripMarkdown } from '../speech-clean.mjs';
import { mediaKind } from '../media-kind.mjs';
import { BEING_STAMP } from './persona-wrap.mjs';
import { operatorHeadOf } from './peer-relay.mjs';
import { THINKING, QUEUED, POSTED } from '../dispatch-line.mjs';

const SEED_ENTRIES = LOG_MAX * 3;   // a being's line is there twice (its own and its post coming back), and streams, stage directions
const PLACED_MAX = 1000;            // the holder's-account marks remembered per door, to know their echoes
const MEDIA_LINE = /^\((\w+)(?: (.+?))?\) \[saved: ([^\]\n]+)\]$/;
const FRAME = /\s*<([^<>\s]+)>\s*$/;
const REACTED = /^reacted (\S+) to #(\S+)/;
const EDITED = /^edited #(\S+)\n/;
const ECHO_MS = 15 * 60_000;   // a being's line and its post coming back are at most this far apart
const flat = (s) => stripInvisible(String(s ?? '')).replace(/\s+/g, ' ').trim();
const hash = (s) => createHash('sha256').update(s).digest('base64url').slice(0, 16);
const bare = (g) => String(g).replaceAll(String.fromCharCode(0xfe0f), '');   // U+FE0F: an emoji with or without it is one reaction

const LAST_MAX = 120;
// A line as a list's second line: { who, mine?, text, kind? }, its text plain, on one line, LAST_MAX at most. A file:
// kind image | audio | video | file (a file's text is its name when it has no words; a voice note's, its length, "0:21").
// null: nothing to show.
export function previewOf({ who, mine = false, text = '', path = null, kind = null, seconds = 0 }) {
  if (path && !kind) { const k = mediaKind(null, path.slice(path.lastIndexOf('.') + 1)); kind = k === 'document' ? 'file' : k; }
  let t = kind === 'audio' ? (seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '')
    : stripMarkdown(stripInvisible(String(text ?? '').slice(0, LAST_MAX * 4))).replace(/\s+/g, ' ').trim();
  if (!t && kind === 'file' && path) t = basename(path);
  if (!t && !kind) return null;
  if (t.length > LAST_MAX) t = `${t.slice(0, LAST_MAX - 1).trimEnd()}…`;
  return { who, ...(mine ? { mine: true } : {}), text: t, ...(kind ? { kind } : {}) };
}

// beingOf: the limb's (handle or key → { key, name }); fileAt(chat, path): { abs, rel, size } or { why } in the door's folder;
// mediaNames(chat): the names in its folder's media/; mediaIndex(chat): this node's media index there, '' when none;
// platformIdOf(chat, id): the platform's id of a message shown by its display id (msg-id.mjs), or null;
// signsOf(being key or name): the visible signs that close its posts, outermost first.
export function createDoorMirror({ panels, beingOf, operator, botName = () => null, node, mimeOf, fileAt, mediaNames = async () => [], mediaIndex = async () => '', platformIdOf = () => null, signsOf = () => [], timeZone = null, now = () => Date.now() }) {
  const keyOf = (label) => { const b = beingOf(label) ?? beingOf(label.toLowerCase()); return b && b.name === label ? b.key : null; };
  const isOperator = (name) => name.toLowerCase() === operator.toLowerCase();
  const unique = (chat, base) => { let id = base; for (let k = 2; chat.log.some((m) => m.id === id); k++) id = `${base}.${k}`; return id; };
  const fileOf = async (chat, path, name = null) => {
    const f = await fileAt(chat, path);
    return f.why ? null : { id: hash(`${chat.key}\n${f.rel}`), name: name || basename(f.abs), size: f.size, mime: mimeOf(f.abs), path: f.rel };
  };
  // A voice note's saved audio (media-save.mjs mediaFileName), or null: not saved yet. With sync on the name carries the
  // bytes' fingerprint, so it is found by its message id in this node's media index. The transcript names a message by its
  // display id, the index and the file names by the platform's (older ones too): both are looked up.
  const voiceOf = async (chat, id) => {
    const ids = [...new Set([String(id), platformIdOf(chat, id)].filter((x) => x != null))];
    const index = roomSync() ? await mediaIndex(chat) : null, names = index == null ? await mediaNames(chat) : [];
    let name = null;
    for (const i of ids) {
      const end = new RegExp(`-(?:audio|voice)-${slugPart(i, 'x')}\\.\\w+$`);
      name = index != null ? mediaIndexName(index, i, ['audio', 'voice']) : names.find((n) => end.test(n));
      if (name) break;
    }
    return name ? fileOf(chat, `media/${name}`) : null;
  };
  // The message's file, once saved: the saved one under the id the page already knows its upload by.
  const saved = (was, file) => (was?.file && was.file.path == null ? { ...file, id: was.file.id } : file);

  // A line's text without this node's own frame, or null: this node's own output coming back.
  const bodyOf = (e) => {
    const frame = FRAME.exec(e.body);
    if (!frame) return e.body;
    return frame[1].toLowerCase() === String(node().name ?? '').toLowerCase() ? null : e.body.slice(0, frame.index);
  };
  // A voice note's second line: its transcription, or why there is none, answering the note's line.
  const outcome = (e) => !e.id && !!e.replyTo && (VOICE_MARK.test(e.body) || VOICE_FAILED_MARK.test(e.body));

  // A line as the messages it shows: [] for none.
  async function messagesOf(chat, e) {
    const body = bodyOf(e);
    if (body == null) return [];
    const re = (id) => (id ? { replyWid: id } : {});
    const at = { ts: e.ts, ...(e.id ? { wid: e.id } : {}), ...re(e.replyTo) };
    const being = keyOf(e.sender);
    if (being) {
      const { prose, run } = parseReplyActions(body, { chatId: chat.chatId });
      const out = prose.trim() ? [{ from: 'being', being, text: stripInvisible(prose.trim()), ...at }] : [];
      for (const a of run) {
        if (a.type === 'reply' || a.type === 'question') { if (a.text?.trim()) out.push({ from: 'being', being, text: stripInvisible(a.text.trim()), ...(a.type === 'question' ? { question: true } : {}), ...at, ...re(a.targetId) }); continue; }
        const file = a.type === 'media' ? await fileOf(chat, a.path) : null;
        if (file) out.push({ from: 'being', being, text: stripInvisible(a.caption ?? ''), file, ...at });
      }
      return out;
    }
    const said = e.id && VOICE_MARK.exec(body);   // one line (before 2026-10-16): the note and its transcription
    const voice = e.id && (said || VOICE_ARRIVAL_MARK.test(body.trim())) ? await voiceOf(chat, e.id) : null;
    if (voice) return [{ ...personOf(e), text: said ? stripInvisible(body.slice(said[0].length)).trim() : '', ...(said ? { transcript: true } : {}), file: voice, ...at }];
    let media = null;
    const text = body.split('\n').filter((l) => { const f = !media && MEDIA_LINE.exec(l.trim()); if (f) media = f; return !f; }).join('\n').trim();
    const file = media ? await fileOf(chat, media[3], media[2]) : null;
    if (!text && !file) return [];
    return [{ ...personOf(e), text: stripInvisible(text), ...(file ? { file } : {}), ...at }];
  }
  const personOf = (e) => (isOperator(e.sender) ? { from: 'operator' } : { from: e.sender, name: e.sender });

  // A voice note's second line (its transcription, or why there is none) on the note's message, find(#<id>), with its
  // audio: { m, fresh: true } when the note is not shown (m is new). null: not such a line.
  async function heard(chat, find, e) {
    if (!outcome(e)) return null;
    const said = VOICE_MARK.exec(e.body);
    const was = find(e.replyTo);
    const m = was ?? { ...personOf(e), ts: e.ts, wid: e.replyTo };
    m.text = stripInvisible(said ? e.body.slice(said[0].length) : e.body).trim();
    if (said) m.transcript = true; else delete m.transcript;
    if (!m.file?.path) { const file = await voiceOf(chat, e.replyTo); if (file) m.file = saved(m, file); }
    return { m, fresh: !was };
  }

  // A post's id (#<id>) on the message it is, one with none yet: of those `of` and `says` take, the newest line's first.
  function identify(chat, list, id, of, says) {
    if (list.some((m) => m.wid === id && of(m))) return null;
    const hits = list.filter((m) => m.wid == null && !m.working && of(m) && says(m));
    const m = hits.find((x) => x.ts === hits.at(-1).ts);
    if (!m) return null;
    m.wid = id;
    early(chat, m);
    return m;
  }
  // The same from this node's post coming back (`words`, its frame on or off), recorded under an account's name: a line
  // from before posts were recorded with their id says it this way.
  function echoed(chat, list, e, id, words) {
    const said = spoken(e.sender, words.replace(FRAME, ''), true);
    const being = said && !said.mine && keyOf(beingOf(said.who.toLowerCase())?.name ?? said.who);
    if (!being) return null;
    const text = flat(unsigned(said.text, being));
    return identify(chat, list, id, (m) => m.from === 'being' && m.being === being, (m) => flat(m.text) === text && Math.abs(e.ts - m.ts) <= ECHO_MS);
  }
  const echo = (chat, list, e) => (e.id && !e.tag && bodyOf(e) == null ? echoed(chat, list, e, e.id, e.body) : null);

  // A reaction, an edit or a post's id on the message it names: that message, changed; null. The echo of a mark this node
  // placed on the holder's account (reacted) is not the operator's.
  function staged(chat, list, e) {
    const find = finder(list);
    const p = POSTED.exec(e.body);
    const words = p && flat(p[2]);
    if (p) return identify(chat, list, p[1], (m) => m.name === e.sender || (!!m.being && m.being === keyOf(e.sender)), (m) => !!words && (flat(m.text).startsWith(words) || m.file?.name === words));
    const r = REACTED.exec(e.body);
    if (r && isOperator(e.sender) && chat.placed?.has(`${r[2]} ${bare(r[1])}`)) return null;
    const ed = !r && EDITED.exec(e.body);
    const m = r ? find(r[2]) : ed ? find(ed[1]) : null;
    // an edit of this node's own post, its placeholder's id: the settled text says which message it is
    if (!m) return ed ? echoed(chat, list, e, ed[1], /^ {4}\+ (.*)$/m.exec(e.body)?.[1] ?? '') : null;
    const by = keyOf(e.sender) ?? e.sender;
    if (r) { m.reactions = [...(m.reactions ?? []).filter((x) => x.via || x.by !== by), { emoji: r[1], by }]; return m; }
    const plus = e.body.split('\n').find((l) => l.startsWith('    + '));
    if (plus == null) return null;
    m.text = plus.slice(6).trim();
    m.edited = true;
    return m;
  }
  const finder = (list) => (wid) => list.findLast((m) => m.wid === wid) ?? null;
  const add = (chat, m) => panels.append(chat, m.from, m.text, true, { ...m, id: unique(chat, m.wid ? `w${m.wid}` : `d${hash(`${m.ts}\n${m.from}\n${m.text}\n${m.file?.path ?? ''}`)}`) });
  // The message a recorded one already is: a being's settles its stream; the operator's is the line the door posted (by
  // its id, or one with no id yet that says the same); any other, the one with its id.
  const already = (chat, m) => {
    if (m.from === 'being') return m.file ? null : chat.streams?.get(m.being) ?? null;
    const sent = (x) => x.from === 'operator' && x.sent && (x.wid != null ? x.wid === m.wid : x.text.trim() === m.text && x.file?.name === m.file?.name);
    return (m.from === 'operator' && chat.log.findLast(sent)) || (m.wid ? finder(chat.log)(m.wid) : null);
  };
  const settle = (chat, s) => { s.done = true; s.settled ??= 0; panels.changed(chat, s); };
  // A being's row that ends with no line of its own: a turn's leaves, a stream's stays as it stood.
  const unsaid = (chat, being) => {
    const s = chat.streams?.get(being);
    if (!s) return;
    chat.streams.delete(being);
    if (s.working) panels.drop(chat, s); else settle(chat, s);
  };
  // A message's reactions with one of the spine's placed (its account's last replaced) or taken off.
  const marked = (list, { being, emoji, remove, account }) => (remove
    ? list.filter((x) => !(x.via === account && bare(x.emoji) === bare(emoji)))
    : [...list.filter((x) => x.via !== account), { emoji, by: being, via: account }]);
  const early = (chat, m) => {
    const e = m.wid != null && chat.early?.get(m.wid);
    if (!e) return;
    chat.early.delete(m.wid);
    m.reactions = [...(m.reactions ?? []), ...e];
  };

  // The times of the lines from someone else (see `read`).
  function heardTimes(entries) {
    const out = [];
    for (const e of entries) {
      const body = e.stage || e.tag || outcome(e) || isOperator(e.sender) ? null : bodyOf(e);
      if (body == null) continue;
      if (!keyOf(e.sender)) { if (body.trim()) out.push(e.ts); continue; }
      const { prose, run } = parseReplyActions(body, { chatId: null });
      if (prose.trim() || run.some((a) => a.type === 'media' || ((a.type === 'reply' || a.type === 'question') && a.text?.trim()))) out.push(e.ts);
    }
    return out;
  }

  // Who really said a line posted through an account: { who, mine?, text } when its head says it surely, else null. A being's
  // stamp, "<emoji> <name>: …", of a being here or on a line another node framed; the operator's head, "🤖 <name>: …", on a
  // line of this node's Telegram bot.
  function spoken(sender, text, framed) {
    const t = stripInvisible(text).trim();
    const words = sender === botName() ? operatorHeadOf({ operator_name: operator }, t) : null;
    if (words != null) return { who: operator, mine: true, text: words };
    const stamp = BEING_STAMP.exec(t)?.[0];
    const [, emoji, name] = /^\s*(\S+)\s+(.+?)\s*[:：]\s*$/u.exec(stamp ?? '') ?? [];
    const b = name && beingOf(name.toLowerCase());
    return name && (framed || (b?.name === name && b.emoji === emoji)) ? { who: name, text: t.slice(stamp.length) } : null;
  }
  // A being's text without the signs that close its posts.
  const unsigned = (text, being) => signsOf(being).reduce((t, sign) => {
    const s = stripInvisible(String(sign ?? '')).trim();
    return s && t.endsWith(s) ? t.slice(0, -s.length).trimEnd() : t;
  }, stripInvisible(text).trimEnd());
  // A posted line outside the panel (a media caption), worded as a list words it: { who, mine, being, text }.
  function worded(sender, line) {
    const body = String(line).replace(FRAME, '');
    const said = isOperator(sender) || keyOf(sender) ? null : spoken(sender, body, FRAME.test(line));
    const being = keyOf(sender) ?? (said && !said.mine ? said.who : null);
    const text = said?.text ?? body;
    return { who: said?.who ?? sender, mine: isOperator(sender) || !!said?.mine, being: !!being, text: being ? unsigned(text, being) : text };
  }
  // The newest line a person or a being said, the operator's too, as a list previews it (previewOf), or null.
  function lastLine(entries) {
    const lasted = new Map();   // a voice note's id → its seconds, as its transcription line says them
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      const body = e.stage || e.tag ? null : bodyOf(e);
      if (body == null) continue;
      if (outcome(e)) { const s = VOICE_FACTS.exec(body)?.[1]; if (s) lasted.set(e.replyTo, Number(s)); continue; }
      const who = { who: e.sender, ...(isOperator(e.sender) ? { mine: true } : {}) };
      let text = body, path = null;
      if (keyOf(e.sender)) {
        const { prose, run } = parseReplyActions(body, { chatId: null });
        const said = run.findLast((a) => a.type === 'media' || ((a.type === 'reply' || a.type === 'question') && a.text?.trim()));
        text = !said ? prose : said.type === 'media' ? said.caption ?? '' : said.text;
        path = said?.type === 'media' ? said.path : null;
      } else {
        const voice = e.id && (VOICE_MARK.test(body) || VOICE_ARRIVAL_MARK.test(body.trim()));
        if (voice) return previewOf({ ...who, kind: 'audio', seconds: Number(/(\d+)s/.exec(body.split('\n')[0])?.[1]) || lasted.get(e.id) });
        text = body.split('\n').filter((l) => { const f = !path && MEDIA_LINE.exec(l.trim()); if (f) path = f[3]; return !f; }).join('\n');
      }
      const said = !keyOf(e.sender) && !who.mine ? spoken(e.sender, text, FRAME.test(e.body)) : null;
      const being = keyOf(e.sender) ?? said?.who;
      const last = previewOf({ ...who, path, ...said, text: being ? unsigned(said?.text ?? text, being) : said?.text ?? text });
      if (last) return last;
    }
    return null;
  }

  return {
    worded,
    // What a list says of a transcript: { ts, last }. ts: the times of its lines that are a message from someone else, a
    // person or a being (not the operator's, this node's own, a stage direction, a stream or withheld block, a voice note's
    // second line, a reply of actions alone). last: lastLine.
    read(text, at) { const entries = transcriptEntries(text, { at, timeZone }); return { ts: heardTimes(entries), last: lastLine(entries) }; },
    // What a search may find (app-search.mjs): the text of each line the chat shows, as messagesOf gives it, with its time, who
    // said it and its id: [{ ts, wid?, who, mine?, text }]. Not a stage direction, a stream or withheld block, this node's own
    // output, a file's name; a voice note's transcription is on the note (wid: the note's id). want(body): the lines worth reading at all.
    visible(text, at, want = null) {
      const out = [];
      for (const e of transcriptEntries(text, { at, timeZone })) {
        const posted = e.stage && POSTED.exec(e.body);
        if (posted) { const x = out.findLast((o) => o.wid == null && o.who === e.sender && flat(o.text).includes(flat(posted[2]))); if (x) x.wid = posted[1]; }
        const body = e.stage || e.tag ? null : bodyOf(e);
        if (body == null || (want && !want(body))) continue;
        const said = VOICE_MARK.exec(body), mine = isOperator(e.sender);
        let t;
        if (outcome(e)) t = said ? body.slice(said[0].length) : '';
        else if (keyOf(e.sender)) { const r = parseReplyActions(body, { chatId: null }); t = [r.prose, ...r.run.filter((a) => a.type === 'reply' || a.type === 'question').map((a) => a.text)].filter((x) => x?.trim()).join('\n\n'); }
        else t = (said && e.id ? body.slice(said[0].length) : body).split('\n').filter((l) => !MEDIA_LINE.test(l.trim())).join('\n');
        t = stripInvisible(t).trim();
        if (t) out.push({ ts: e.ts, ...(outcome(e) ? { wid: e.replyTo } : e.id ? { wid: e.id } : {}), who: e.sender, ...(mine ? { mine } : {}), text: t });
      }
      return out;
    },
    // The panel anew from the transcript's text: no notification for what it holds.
    async seed(chat, text) {
      const list = [];
      for (const e of transcriptEntries(text ?? '', { at: now(), timeZone, last: SEED_ENTRIES })) {
        if (e.stage) { staged(chat, list, e); continue; }
        if (e.tag) continue;
        echo(chat, list, e);
        const h = await heard(chat, finder(list), e);
        if (!h) list.push(...await messagesOf(chat, e));
        else if (h.fresh) list.push(h.m);
      }
      const panel = list.slice(-LOG_MAX), held = new Set(panel.map((m) => m.wid));
      const older = panel.filter((m) => m.replyWid && !held.has(m.replyWid));
      if (older.length) {
        const wanted = new Set(older.map((m) => m.replyWid)), found = new Map();
        for (const e of transcriptEntries(text, { at: now(), timeZone })) if (!e.stage && !e.tag && wanted.has(e.id)) found.set(e.id, (await messagesOf(chat, e))[0]);
        for (const m of older) { const o = list.find((x) => x.wid === m.replyWid) ?? found.get(m.replyWid); if (o) m.quote = { from: o.from, being: o.being, text: o.text || o.file?.name || '', ts: o.ts }; }
      }
      chat.log.length = 0;
      chat.streams = new Map();
      for (const m of panel) add(chat, { ...m, settled: 0 });
    },
    // One recorded entry.
    async entry(chat, text) {
      const [e] = transcriptEntries(text, { at: now(), timeZone });
      if (!e) return;
      if (e.stage) { const m = staged(chat, chat.log, e); if (m) panels.changed(chat, m); return; }
      const being = keyOf(e.sender);
      const back = echo(chat, chat.log, e);
      if (back) panels.changed(chat, back);
      const h = !e.tag && await heard(chat, finder(chat.log), e);
      if (h) { if (h.fresh) add(chat, h.m); else panels.changed(chat, h.m); return; }
      if (!e.tag) {
        for (const m of await messagesOf(chat, e)) {
          const was = already(chat, m);
          if (!was) { early(chat, m); add(chat, m); continue; }
          if (m.from === 'being') chat.streams.delete(m.being);
          if (was.working) { delete was.working; delete was.queued; was.ts = m.ts; }
          Object.assign(was, { text: m.text, done: true, ...(m.replyWid && !was.reply ? { replyWid: m.replyWid } : {}), ...(m.question ? { question: true } : {}), ...(m.wid ? { wid: m.wid } : {}), ...(m.file ? { file: saved(was, m.file) } : {}) });
          early(chat, was);
          panels.changed(chat, was);
        }
      }
      if (being) unsaid(chat, being);   // a reply withheld, or nothing the chat got
    },
    // The turns open on this door's conversation now ([{ being (its label), state, ahead }]); ended: the one just over.
    working(chat, turns, ended = null) {
      chat.streams ??= new Map();
      const over = ended && keyOf(ended.being);
      if (over && chat.streams.get(over)?.working) unsaid(chat, over);
      const open = new Map();
      for (const x of turns) {
        const being = keyOf(x.being);
        if (being && (x.state === 'working' || !open.has(being))) open.set(being, x);
      }
      for (const [being, s] of chat.streams) if (s.working && !open.has(being)) unsaid(chat, being);
      for (const [being, x] of open) {
        const queued = x.state === 'queued', s = chat.streams.get(being);
        if (!s) chat.streams.set(being, panels.append(chat, 'being', queued ? QUEUED(x.ahead) : THINKING, false, { being, working: true, ...(queued ? { queued } : {}) }));
        else if (s.queued && !queued) { delete s.queued; s.text = THINKING; panels.changed(chat, s); }
      }
    },
    // A being's reply as it streams (its label, its text so far).
    stream(chat, label, text) {
      const being = keyOf(label), t = stripInvisible(partialProse(String(text ?? ''), { chatId: chat.chatId })).trim();
      if (!being || !t) return;
      chat.streams ??= new Map();
      const m = chat.streams.get(being);
      if (!m) { chat.streams.set(being, panels.append(chat, 'being', t, false, { being })); return; }
      m.text = t;
      delete m.queued;
      panels.changed(chat, m);
    },
    // A reaction the spine placed or took off (makeOutbound onReacted) on the line #msgId: one per account, as on WhatsApp.
    // A line not recorded yet (the train's 👾 goes on at its arrival) gets them when it is (early).
    reacted(chat, r) {
      const id = String(r.msgId);
      if (r.account === 'here' && !r.remove) {
        chat.placed ??= new Set();
        chat.placed.add(`${id} ${bare(r.emoji)}`);
        if (chat.placed.size > PLACED_MAX) chat.placed.delete(chat.placed.values().next().value);
      }
      const m = finder(chat.log)(id);
      if (!m) {
        chat.early ??= new Map();
        chat.early.set(id, marked(chat.early.get(id) ?? [], r));
        if (chat.early.size > PLACED_MAX) chat.early.delete(chat.early.keys().next().value);
        return;
      }
      const was = m.reactions ?? [];
      m.reactions = marked(was, r);
      if (m.reactions.length !== was.length || !r.remove) panels.changed(chat, m);
    },
  };
}
