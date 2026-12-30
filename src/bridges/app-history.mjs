// app-history.mjs — a conversation's transcripts (finished threads', then the live one) read as the door's messages
// (app-door.mjs), a part at a time, so a page older than the panel costs only its own bytes.
// A part is about PART entries. The bodies are laid end to end, front matter left out, so a thread stamp or roll moves
// nothing and appending only adds after. A position is { n: part, k: message in it }; its cursor `<part's offset>.<k>`.
import { transcriptEntries, isEntryHead } from '../transcript-log.mjs';
import { isDayBoundary, dayBoundary } from '../dispatch-line.mjs';
import { stripFrontMatter } from '../transcript-meta.mjs';
import { findHit } from './app-ui/match.js';

export const PAGE = 100;
export const JUMP_MAX = 400;   // a jump this far back comes with everything up to what the page holds
const PART = 50, CHUNK = 256 * 1024, HEAD_BYTES = 8192, SIGN_BYTES = 64, DAY_MS = 86_400_000, KEPT = 6;

export function createHistory({ transcripts, mirror, timeZone = null, yieldFn = () => new Promise((r) => setImmediate(r)) }) {
  const indexes = new Map();   // live path → index, the KEPT last read
  const reading = new Map();

  const bytes = async (path, from, length) => (await transcripts.bytes(path, from, length))?.subarray(0, length) ?? null;
  async function filesOf(path) {
    const stats = async (p) => { const st = await transcripts.stat(p); return st && { path: p, ...st }; };
    const old = (await Promise.all(((await transcripts.archives?.(path)) ?? []).map(stats))).filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
    const live = await stats(path);
    const out = [];
    for (const f of live ? [...old, live] : old) {
      const head = String((await bytes(f.path, 0, HEAD_BYTES)) ?? '');
      const skip = Buffer.byteLength(head) - Buffer.byteLength(stripFrontMatter(head));
      out.push({ ...f, skip, len: Math.max(0, f.size - skip) });
    }
    return out;
  }
  const sign = async (f, len) => String((await bytes(f.path, f.skip + Math.max(0, len - SIGN_BYTES), Math.min(SIGN_BYTES, len))) ?? '');
  const empty = () => ({ files: [], parts: [], wids: new Map(), changed: new Map(), sign: '' });

  // What was read is still there: finished files as they were, the last one only grown.
  async function extends_(index, files) {
    const n = index.files.length;
    if (files.length < n || index.files.some((f, i) => (i < n - 1 ? files[i].len !== f.len : files[i].len < f.len))) return false;
    return !n || await sign(files[n - 1], index.files[n - 1].len) === index.sign;
  }

  const entriesOf = (part, text, zone = timeZone) => transcriptEntries([part.prefix, text, part.suffix].filter(Boolean).join('\n\n'), { at: part.at, timeZone: zone });

  function add(index, part, text) {
    // The index's times are wall clock (asking the zone for every line takes seconds): within a day of the real ones.
    const marked = part.prefix || part.suffix || isDayBoundary(text.slice(0, text.indexOf('\n')));
    const entries = entriesOf(part, text, marked ? null : timeZone);
    if (!entries.length) return;
    const n = index.parts.length;
    Object.assign(part, { first: entries[0].ts, last: entries.at(-1).ts });
    for (const e of entries) {
      const { own, about } = mirror.marks(e);
      if (own && !index.wids.has(own)) index.wids.set(own, n);
      if (about) { const at = index.changed.get(about); if (!at) index.changed.set(about, [n]); else if (at.at(-1) !== n) at.push(n); }
    }
    index.parts.push(part);
  }

  // Reads file i from byte `from` of its body, cutting parts; a part never spans two files.
  async function scan(index, file, base, from) {
    let pos = from, rest = Buffer.alloc(0), blocks = [], heads = 0, start = from, marked = from > 0;
    const prev = () => index.parts.at(-1);
    const close = (end, suffix = null) => {
      if (heads) {
        const before = prev()?.file === base ? prev().last : null;
        add(index, { file: base, from: base + start, to: base + end, prefix: isDayBoundary(blocks[0].text) || before == null ? null : dayBoundary(before, null), suffix, at: file.mtimeMs }, blocks.map((b) => b.text).join('\n\n'));
      }
      blocks = []; heads = 0; start = end;
    };
    let offset = from;   // of rest's first byte
    while (pos < file.len || rest.length) {
      let buf = rest;
      if (pos < file.len) {
        const got = await bytes(file.path, file.skip + pos, Math.min(CHUNK, file.len - pos));
        if (!got?.length) break;
        pos += got.length;
        buf = Buffer.concat([rest, got]);
      }
      const end = pos >= file.len ? buf.length : buf.lastIndexOf('\n\n') + 2;
      if (end < 2 && pos < file.len) { rest = buf; continue; }
      const pieces = buf.toString('utf8', 0, end).split(/(\n{2,})/);
      for (let i = 0; i < pieces.length; i += 2) {
        const text = pieces[i].trim();
        if (text) {
          const day = isDayBoundary(text), head = !day && isEntryHead(text);
          // Before a file's first day mark the days count back from it: all one part, read with that mark.
          if (day && !marked) { close(offset, text); marked = true; }
          else if ((day || head) && marked && heads >= PART) close(offset);
          blocks.push({ text });
          if (head) heads++;
        }
        offset += Buffer.byteLength(pieces[i]) + (pieces[i + 1]?.length ?? 0);
      }
      rest = buf.subarray(end);
      await yieldFn();
    }
    close(file.len);
  }

  async function read(path) {
    const files = await filesOf(path);
    let index = indexes.get(path);
    if (!index || !await extends_(index, files)) index = empty();
    const had = index.files.length;
    const same = had === files.length && index.files.every((f, i) => f.len === files[i].len);
    if (!same) {
      // The last part of the last file read is still open: read again from its start.
      const open = index.parts.at(-1), reopen = open && open.file === index.base;
      if (reopen) index.parts.pop();
      let base = 0;
      for (let i = 0; i < files.length; i++) {
        if (i >= had - 1) {
          const from = i === had - 1 && reopen ? open.from - base : 0;
          await scan(index, files[i], base, from);
          index.base = base;
        }
        base += files[i].len;
      }
    }
    index.files = files;
    index.sign = files.length ? await sign(files.at(-1), files.at(-1).len) : '';
    indexes.delete(path);
    indexes.set(path, index);
    if (indexes.size > KEPT) indexes.delete(indexes.keys().next().value);
    return index;
  }
  // One read of a path at a time.
  const indexOf = (path) => {
    const p = (reading.get(path) ?? Promise.resolve()).catch(() => {}).then(() => read(path));
    reading.set(path, p);
    return p;
  };

  // One request's view of a conversation. chat: what the mirror needs of the door's.
  async function open(path, chat) {
    const index = await indexOf(path);
    const { parts } = index;
    const texts = new Map(), lists = new Map();
    async function entries(n) {
      let had = texts.get(n);
      if (had) return had;
      const part = parts[n];
      let base = 0;
      const file = index.files.find((f) => { if (base === part.file && f.len) return true; base += f.len; return false; });
      const buf = await bytes(file.path, file.skip + part.from - part.file, part.to - part.from);
      texts.set(n, had = entriesOf(part, String(buf ?? '').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).join('\n\n')));
      return had;
    }
    async function messages(n) {
      let list = lists.get(n);
      if (list) return list;
      list = [];
      const here = (wid) => index.wids.get(wid) < n;
      for (const e of await entries(n)) await mirror.play(chat, list, e, here);
      // Said later about them: the next part's echoes and marks, any later part's by id.
      if (n + 1 < parts.length) for (const e of await entries(n + 1)) await mirror.touch(chat, list, e);
      const later = new Map();   // part → the ids it says something about
      for (const m of list) for (const p of index.changed.get(m.wid) ?? []) if (p > n + 1) later.set(p, (later.get(p) ?? new Set()).add(m.wid));
      for (const [p, wids] of [...later].sort((a, b) => a[0] - b[0])) for (const e of await entries(p)) if (wids.has(mirror.marks(e).about)) await mirror.touch(chat, list, e);
      const ids = new Map();
      for (const m of list) {
        if (m.replyWid) {
          let of = list.find((x) => x.wid === m.replyWid);
          const p = of ? null : index.wids.get(m.replyWid);
          if (p != null) {
            const found = [];
            for (const e of await entries(p)) if (!e.stage && e.id === m.replyWid) await mirror.play(chat, found, e);
            of = found[0];
          }
          if (of) m.quote = mirror.quoteOf(of);
        }
        const id = mirror.idOf(m), k = (ids.get(id) ?? 0) + 1;
        ids.set(id, k);
        Object.assign(m, { id: k > 1 ? `${id}.${k}` : id, seq: 0, done: true });
      }
      lists.set(n, list);
      return list;
    }

    const end = { n: parts.length, k: 0 };
    const before = (a, b) => a.n < b.n || (a.n === b.n && a.k < b.k);
    const cursor = (p) => `${parts[p.n].from}.${p.k}`;
    const position = (c) => {
      const [off, k] = String(c).split('.').map(Number);
      const n = parts.findLastIndex((p) => p.from <= off);
      return n < 0 || !Number.isInteger(k) ? null : { n, k: parts[n].from === off ? k : 0 };
    };
    // Up to `want` messages before `to`, and the position of the first.
    async function back(to, want) {
      let out = [], first = to;
      for (let n = Math.min(to.n, parts.length - 1); n >= 0 && out.length < want; n--) {
        const list = await messages(n), upto = n === to.n ? Math.min(to.k, list.length) : list.length;
        const k = Math.max(0, upto - (want - out.length));
        if (k === upto) continue;
        out = [...list.slice(k, upto), ...out];
        first = { n, k };
      }
      return { list: out, first: first.n === 0 && first.k === 0 || !out.length ? null : first };
    }
    // Up to `want` messages from `from` to before `to`, and the position of the next; null: none is left.
    async function forward(from, to, want) {
      const out = [];
      for (let n = from.n; n < parts.length && n <= to.n; n++) {
        const list = await messages(n), upto = n === to.n ? Math.min(to.k, list.length) : list.length;
        for (let k = n === from.n ? from.k : 0; k < upto; k++) {
          if (out.length >= want) return { list: out, next: { n, k } };
          out.push(list[k]);
        }
      }
      return { list: out, next: null };
    }
    // The position of the message a hit means (match.js), by its id first.
    async function locate(g, saved) {
      const within = async (ns) => {
        const all = [];
        for (const n of ns) (await messages(n)).forEach((m, k) => all.push({ m, n, k }));
        const m = all.find((x) => x.m.id === g.id)?.m ?? findHit(all.map((x) => x.m), g, saved);
        return all.find((x) => x.m === m) ?? null;
      };
      const wid = g.wid ?? /^w(.+?)(\.\d+)?$/.exec(g.id ?? '')?.[1];
      const at = wid == null ? null : index.wids.get(String(wid));
      if (at != null) {
        const hit = await within([at - 1, at].filter((n) => n >= 0));
        if (hit) return { n: hit.n, k: hit.k };
      }
      if (!Number.isFinite(g.ts)) return null;
      const near = parts.map((p, n) => n).filter((n) => parts[n].last >= g.ts - 2 * DAY_MS && parts[n].first <= g.ts + 2 * DAY_MS);
      const hit = await within(near);
      return hit && { n: hit.n, k: hit.k };
    }
    // The first message no earlier than ts.
    async function since(ts) {
      for (let n = parts.findIndex((p) => p.last >= ts - DAY_MS); n >= 0 && n < parts.length; n++) {
        const k = (await messages(n)).findIndex((m) => m.ts >= ts);
        if (k >= 0) return { n, k };
      }
      return end;
    }

    return {
      // The page before the cursor, or before `upto` (the oldest message the asker holds; null: the end).
      async older({ cursor: c = null, upto = null, saved } = {}) {
        const to = c != null ? position(c) : upto ? await locate(upto, saved) ?? await since(upto.ts) : end;
        if (!to) return { messages: [], before: null };
        const { list, first } = await back(to, PAGE);
        return { messages: list, before: first && cursor(first) };
      },
      // From the cursor on, up to `upto`.
      async newer({ cursor: c, upto = null, saved }) {
        const from = position(c), to = upto ? await locate(upto, saved) ?? await since(upto.ts) : end;
        if (!from) return { messages: [], after: null };
        const { list, next } = await forward(from, to, PAGE);
        return { messages: list, after: next && cursor(next) };
      },
      // A window on a message: up to `upto` when near, else some around it and a cursor to go on. null: not on disk.
      async around({ at, upto = null, saved }) {
        const hit = await locate(at, saved);
        if (!hit) return null;
        const to = upto ? await locate(upto, saved) ?? await since(upto.ts) : end;
        const target = (await messages(hit.n))[hit.k];
        if (!before(hit, to)) return { target: target.id, messages: [], before: null, after: null };
        const lead = await back(hit, PAGE / 4);
        let tail = await forward(hit, to, JUMP_MAX);
        if (tail.next) tail = await forward(hit, to, PAGE / 2);
        return { target: target.id, messages: [...lead.list, ...tail.list], before: lead.first && cursor(lead.first), after: tail.next && cursor(tail.next) };
      },
      async byId(id) {
        const at = await locate({ id });
        return at && (await messages(at.n))[at.k];
      },
    };
  }

  return { open };
}
