// app-door.mjs — a door's panel as the chat it opens (operator 2026-12-04, "the app as a client of the chat"): its
// conversation's own transcript read back (transcript-log.transcriptEntries) as app messages, the newest LOG_MAX at the
// door's start (seed), then each entry as the transcript service records it (entry) and a being's stream as it is written.
//   - a person's line: from its name, name: its name; the operator's (limbs.app.operator_name): from 'operator'. Its media
//     line, "(<kind> <name>) [saved: <path>]": its file.
//   - a being's line (its label, labelOf): from 'being', being: its key; what the chat got of it (parseReplyActions' prose),
//     then a message per /media file it sent
//   - this node's own output coming back (its frame, rendered <node>, last): not shown — the being's own line is
//   - `reacted <emoji> to #<id>`: on that message, one per sender; `edited #<id>`: its text now, edited
//   - a stream: one being message, written as it streams (partialProse), settled by that being's line
//   - any other stage direction, a withheld reply, a stream block read back: not shown
// m.wid: the chat's own id of a message (its line's #<id>), which reactions and edits name.
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { transcriptEntries } from '../transcript-log.mjs';
import { parseReplyActions, partialProse } from '../spine/reply-actions.mjs';
import { stripInvisible } from '../invisible.mjs';
import { LOG_MAX } from './limb-panel.mjs';

const SEED_ENTRIES = LOG_MAX * 3;   // a being's line is there twice (its own and its post coming back), and streams, stage directions
const MEDIA_LINE = /^\((\w+)(?: (.+?))?\) \[saved: ([^\]\n]+)\]$/;
const FRAME = /\s*<([^<>\s]+)>\s*$/;
const REACTED = /^reacted (\S+) to #(\S+)/;
const EDITED = /^edited #(\S+)\n/;
const hash = (s) => createHash('sha256').update(s).digest('base64url').slice(0, 16);

// beingOf: the limb's (handle or key → { key, name }); fileAt(chat, path): { abs, rel, size } or { why } in the door's folder.
export function createDoorMirror({ panels, beingOf, operator, node, mimeOf, fileAt, timeZone = null, now = () => Date.now() }) {
  const keyOf = (label) => { const b = beingOf(label) ?? beingOf(label.toLowerCase()); return b && b.name === label ? b.key : null; };
  const isOperator = (name) => name.toLowerCase() === operator.toLowerCase();
  const unique = (chat, base) => { let id = base; for (let k = 2; chat.log.some((m) => m.id === id); k++) id = `${base}.${k}`; return id; };
  const fileOf = async (chat, path, name = null) => {
    const f = await fileAt(chat, path);
    return f.why ? null : { id: hash(`${chat.key}\n${f.rel}`), name: name || basename(f.abs), size: f.size, mime: mimeOf(f.abs), path: f.rel };
  };

  // A line as the messages it shows: [] for none.
  async function messagesOf(chat, e) {
    const frame = FRAME.exec(e.body);
    if (frame && frame[1].toLowerCase() === String(node().name ?? '').toLowerCase()) return [];
    const body = frame ? e.body.slice(0, frame.index) : e.body;
    const at = { ts: e.ts, ...(e.id ? { wid: e.id } : {}) };
    const being = keyOf(e.sender);
    if (being) {
      const { prose, run } = parseReplyActions(body, { chatId: chat.chatId });
      const out = prose.trim() ? [{ from: 'being', being, text: stripInvisible(prose.trim()), ...at }] : [];
      for (const a of run) {
        const file = a.type === 'media' ? await fileOf(chat, a.path) : null;
        if (file) out.push({ from: 'being', being, text: stripInvisible(a.caption ?? ''), file, ...at });
      }
      return out;
    }
    let media = null;
    const text = body.split('\n').filter((l) => { const f = !media && MEDIA_LINE.exec(l.trim()); if (f) media = f; return !f; }).join('\n').trim();
    const file = media ? await fileOf(chat, media[3], media[2]) : null;
    if (!text && !file) return [];
    return [{ ...(isOperator(e.sender) ? { from: 'operator' } : { from: e.sender, name: e.sender }), text: stripInvisible(text), ...(file ? { file } : {}), ...at }];
  }

  // A reaction or an edit on the message find(#<id>) names: that message, changed; null.
  function staged(find, e) {
    const r = REACTED.exec(e.body);
    const ed = !r && EDITED.exec(e.body);
    const m = r ? find(r[2]) : ed ? find(ed[1]) : null;
    if (!m) return null;
    const by = keyOf(e.sender) ?? e.sender;
    if (r) { m.reactions = [...(m.reactions ?? []).filter((x) => x.by !== by), { emoji: r[1], by }]; return m; }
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

  return {
    // The panel anew from the transcript's text: no notification for what it holds.
    async seed(chat, text) {
      const list = [];
      for (const e of transcriptEntries(text ?? '', { at: now(), timeZone, last: SEED_ENTRIES })) {
        if (e.stage) staged(finder(list), e);
        else if (!e.tag) list.push(...await messagesOf(chat, e));
      }
      chat.log.length = 0;
      chat.streams = new Map();
      for (const m of list.slice(-LOG_MAX)) add(chat, { ...m, settled: 0 });
    },
    // One recorded entry.
    async entry(chat, text) {
      const [e] = transcriptEntries(text, { at: now(), timeZone });
      if (!e) return;
      if (e.stage) { const m = staged(finder(chat.log), e); if (m) panels.changed(chat, m); return; }
      const being = keyOf(e.sender);
      if (!e.tag) {
        for (const m of await messagesOf(chat, e)) {
          const was = already(chat, m);
          if (!was) { add(chat, m); continue; }
          if (m.from === 'being') chat.streams.delete(m.being);
          Object.assign(was, { text: m.text, done: true, ...(m.wid ? { wid: m.wid } : {}), ...(m.file ? { file: m.file } : {}) });
          panels.changed(chat, was);
        }
      }
      const s = being && chat.streams?.get(being);   // a reply withheld, or nothing the chat got
      if (s) { chat.streams.delete(being); settle(chat, s); }
    },
    // A being's reply as it streams (its label, its text so far).
    stream(chat, label, text) {
      const being = keyOf(label), t = stripInvisible(partialProse(String(text ?? ''), { chatId: chat.chatId })).trim();
      if (!being || !t) return;
      chat.streams ??= new Map();
      const m = chat.streams.get(being);
      if (!m) { chat.streams.set(being, panels.append(chat, 'being', t, false, { being })); return; }
      m.text = t;
      panels.changed(chat, m);
    },
  };
}
