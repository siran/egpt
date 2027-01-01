// linklog.js — links are daily notes, links-YYYY-MM-DD, in the phone app's format (egpt-android links/*.kt). The phone
// reads the same notes: change both or neither.
const PREFIX = 'links-';
const LINE_RE = /^- (\d{2}):(\d{2}) (\S+?)(?: \(via (.*)\))?\s*$/;
const DETAIL_RE = /^ {2,}- ([A-Za-z][\w-]*):[ \t]*(.*?)\s*$/;
const NOTE_LINE_RE = /^ {2,}- note:/;
const BREAKS = /[\r\n\u0085\u2028\u2029]+/g;
const ONE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/g;
const SEP = ' \u00b7 ';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
export const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const lines = (s) => String(s).split(/\r\n|\n|\r/);

const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const BARE_RE = /(?<![\w/.@:%#=&?-])(?:www\.[\w-]+\.|youtu\.be\/)[^\s<>"']+/gi;
const ALWAYS = new Set(['fbclid', 'gclid', 'dclid', 'msclkid', 'igsh', 'igshid', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'yclid', 'ref_src']);
const SI_HOSTS = ['youtube.com', 'youtu.be', 'spotify.com', 'spotify.link'];
const REF_HOSTS = ['amazon', 'twitter.com', 'x.com', 'medium.com', 'producthunt.com', 'substack.com'];

const count = (s, c) => s.split(c).length - 1;
function trimEnd(u) {
  let s = u;
  while (s) {
    const c = s.at(-1);
    if (!('.,;:!?\'"'.includes(c) || (c === ')' && count(s, '(') < count(s, ')')) || (c === ']' && count(s, '[') < count(s, ']')))) break;
    s = s.slice(0, -1);
  }
  return s;
}
export const urls = (text) => [...String(text).matchAll(URL_RE)].map((m) => trimEnd(m[0])).filter((u) => u.length > 8);
export const addSchemes = (text) => String(text).replace(BARE_RE, (u) => `https://${u}`);
export const cleanText = (text) => String(text).replace(URL_RE, (raw) => { const u = trimEnd(raw); return clean(u) + raw.slice(u.length); });
export function prepare(text) {
  const cleaned = cleanText(addSchemes(text));
  return { text: cleaned, urls: urls(cleaned) };
}

function split(url) {
  const scheme = url.indexOf('://');
  if (scheme < 0) return null;
  let rest = url, fragment = null, query = null;
  let i = rest.indexOf('#');
  if (i >= 0) { fragment = rest.slice(i + 1); rest = rest.slice(0, i); }
  i = rest.indexOf('?');
  if (i >= 0) { query = rest.slice(i + 1); rest = rest.slice(0, i); }
  const after = rest.slice(scheme + 3), slash = after.indexOf('/');
  const authority = slash < 0 ? after : after.slice(0, slash);
  const host = authority.slice(authority.lastIndexOf('@') + 1).split(':')[0].toLowerCase().replace(/^www\./, '');
  return { base: rest, query, fragment, host, path: slash < 0 ? '' : after.slice(slash) };
}
const hostIs = (host, name) => host === name || host.endsWith(`.${name}`);
function param(query, ...names) {
  for (const p of (query ?? '').split('&')) {
    const i = p.indexOf('=');
    if (i >= 0 && names.includes(p.slice(0, i))) return p.slice(i + 1);
  }
  return null;
}
// The target of a redirect wrapper, or null. t.co is left: unwrapping it needs the network.
function unwrap(url) {
  const p = split(url);
  if (!p) return null;
  const target = (p.host === 'l.facebook.com' || p.host === 'lm.facebook.com') && p.path === '/l.php' ? param(p.query, 'u')
    : p.host === 'google.com' && p.path === '/url' ? param(p.query, 'q', 'url') : null;
  if (target == null) return null;
  let d;
  try { d = decodeURIComponent(target); } catch { return null; }
  return /^https?:\/\//i.test(d) ? d : null;
}
function isTracking(name, host) {
  const k = name.toLowerCase();
  if (k.startsWith('utm_') || ALWAYS.has(k)) return true;
  if (k === 'si') return SI_HOSTS.some((h) => hostIs(host, h));
  if (k === 'is') return hostIs(host, 'youtube.com') || hostIs(host, 'youtu.be');
  if (k === 'ref') return REF_HOSTS.some((h) => (h === 'amazon' ? host.includes('amazon.') : hostIs(host, h)));
  return false;
}
function strip(url) {
  const p = split(url);
  if (!p || p.query == null) return url;
  const parts = p.query.split('&'), kept = parts.filter((x) => !x || !isTracking(x.split('=')[0], p.host));
  if (kept.length === parts.length) return url;
  return p.base + (kept.length ? `?${kept.join('&')}` : '') + (p.fragment != null ? `#${p.fragment}` : '');
}
export function clean(url) {
  let cur = url;
  for (let i = 0; i < 3; i++) {
    const next = unwrap(cur);
    if (next == null) break;
    cur = next;
  }
  return strip(cur);
}

export const noteId = (day) => `${PREFIX}${day}`;
// Also of a conflict copy (links-2026-12-17-conflict-…).
export function dayOfId(id) {
  const m = /^links-(\d{4})-(\d{2})-(\d{2})/.exec(String(id));
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]], at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCMonth() === mo - 1 && at.getUTCDate() === d ? String(id).slice(PREFIX.length, PREFIX.length + 10) : null;
}
export const isLinksNote = (id) => dayOfId(id) != null;

const head = (time, url) => `- ${time} ${url.replace(BREAKS, '')}`;
const isHead = (line, h) => line === h || line.startsWith(`${h} (via `);
export function append(existing, day, time, url, source = null) {
  const base = existing?.trim() ? existing.replace(/\n+$/, '') : `# Links ${day}\n`;
  const src = source?.replace(BREAKS, ' ').trim();
  return `${base.replace(/\n+$/, '')}\n${head(time, url)}${src ? ` (via ${src})` : ''}\n`;
}
// A link already written for the same minute is not added again.
export function appendAll(existing, day, time, list, source = null) {
  let body = existing;
  for (const u of new Set(list)) if (!(body != null && lines(body).some((l) => isHead(l, head(time, u))))) body = append(body, day, time, u, source);
  return body ?? `# Links ${day}\n`;
}
const escapeNote = (n) => n.trim().replace(/\\/g, '\\\\').replace(ONE_BREAK, '\\n');
const unescapeNote = (v) => v.replace(/\\([n\\])/g, (_, c) => (c === 'n' ? '\n' : '\\'));

// Sets or replaces the note under the link written at `time` for `url`; blank removes it.
export function setNote(existing, time, url, note) {
  if (existing == null) return '';
  const h = head(time, url), all = existing.split('\n');
  const at = all.findIndex((l) => isHead(l, h));
  if (at < 0) return existing;
  let end = at + 1;
  while (end < all.length && all[end].startsWith(' ') && all[end].trim()) end++;
  let old = -1;
  for (let i = at + 1; i < end && old < 0; i++) if (NOTE_LINE_RE.test(all[i])) old = i;
  const escaped = escapeNote(note), line = escaped ? `  - note: ${escaped}` : null;
  if (old >= 0 && line) all[old] = line;
  else if (old >= 0) all.splice(old, 1);
  else if (line) all.splice(end, 0, line);
  return all.join('\n');
}

// Two texts of a day's note as one, the same from either side (app-notes.mjs: a Syncthing conflict). `a` or `b` itself
// when it holds the other (`a` first); null when they cannot be one without loss: a comment or title that differs, a line
// of no entry.
export function merge(a, b) {
  const x = blocksOf(a), y = blocksOf(b);
  if (!x || !y) return null;
  if (holdsAll(x, y)) return a;
  if (holdsAll(y, x)) return b;
  const head = [x.head, y.head].find((h) => [...x.head, ...y.head].every((l) => h.includes(l)));
  if (!head) return null;
  const out = [...head];
  for (const key of [...new Set([...x.blocks.keys(), ...y.blocks.keys()])].sort()) {   // by time, then link
    const e = joinBlock(x.blocks.get(key), y.blocks.get(key));
    if (!e) return null;
    out.push(e.line, ...e.details);
  }
  return `${out.join('\n')}\n`;
}
// The line with the source when only one has it; null: two different ones.
const lineOf = (p, q) => (p === q || p.startsWith(`${q} (via `) ? p : q.startsWith(`${p} (via `) ? q : null);
const holds = (e, f) => lineOf(e.line, f.line) === e.line && f.details.every((d) => e.details.includes(d));
const holdsAll = (p, q) => q.head.every((l) => p.head.includes(l)) && [...q.blocks].every(([key, f]) => p.blocks.has(key) && holds(p.blocks.get(key), f));
const RANK = (d) => (d.startsWith('  - title:') ? 0 : NOTE_LINE_RE.test(d) ? 2 : 1);
function joinBlock(e, f) {
  if (!e || !f) return e ?? f;
  const line = lineOf(e.line, f.line);
  if (line == null) return null;
  const has = (p, q) => q.details.every((d) => p.details.includes(d));
  const whole = [e, f].filter((p) => has(p, p === e ? f : e)).map((p) => p.details).sort((p, q) => (p.join('\n') < q.join('\n') ? -1 : 1))[0];
  const details = whole ?? [...new Set([...e.details, ...f.details])].sort((p, q) => RANK(p) - RANK(q) || (p < q ? -1 : 1));
  return [0, 2].some((rank) => details.filter((d) => RANK(d) === rank).length > 1) ? null : { line, details };
}
// → { head: the lines before the first entry, blocks: key → { line, details } }, or null.
function blocksOf(body) {
  const head = [], blocks = new Map();
  let cur = null;
  for (const l of lines(body).map((s) => s.trimEnd()).filter(Boolean)) {
    const m = LINE_RE.exec(l);
    if (m) {
      const key = `${m[1]}:${m[2]} ${m[3]}`, had = blocks.get(key), line = had ? lineOf(had.line, l) : l;
      if (line == null) return null;
      blocks.set(key, cur = { line, details: had?.details ?? [] });
    } else if (cur && l.startsWith(' ')) { if (!cur.details.includes(l)) cur.details.push(l); }
    else if (cur) return null;
    else head.push(l);
  }
  return { head, blocks };
}

const at = (day, time) => { const [y, m, d] = day.split('-').map(Number), [h, mi] = time.split(':').map(Number); return new Date(y, m - 1, d, h, mi).getTime(); };
function mark(value) {
  const cut = value.indexOf(SEP), rest = cut < 0 ? '' : value.slice(cut + SEP.length);
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec((cut < 0 ? value : value.slice(0, cut)).trim());
  if (!rest.trim() || !m || !dayOfId(noteId(m[1])) || +m[2].slice(0, 2) > 23 || +m[2].slice(3) > 59) return null;
  return { at: at(m[1], m[2]), rest: rest.trim() };
}
// → [{ url, ts, time, source, title, note, sent, got }].
export function parse(id, body) {
  const day = dayOfId(id);
  if (!day) return [];
  const out = [];
  let cur = null;
  const done = () => { if (cur) out.push(cur); cur = null; };
  for (const l of lines(body)) {
    const m = LINE_RE.exec(l);
    if (m) {
      done();
      const [, h, mi, url, src] = m;
      if (+h > 23 || +mi > 59) continue;
      const time = `${h}:${mi}`;
      cur = { url, ts: at(day, time), time, source: src?.trim() ? src : null, title: null, note: null, sent: [], got: [] };
      continue;
    }
    if (!cur) continue;
    const d = DETAIL_RE.exec(l);
    if (!d) { if (l.trim() && !l.startsWith(' ')) done(); continue; }
    const [, key, value] = d;
    switch (key.toLowerCase()) {
      case 'title': if (value.trim()) cur.title ??= value; break;
      case 'note': if (value.trim()) cur.note ??= unescapeNote(value); break;
      case 'sent': case 'got': { const k = mark(value); if (k) cur[key.toLowerCase()].push(k); break; }
    }
  }
  done();
  return out;
}

const hasDetails = (e) => e.title != null || e.note != null || e.sent.length > 0 || e.got.length > 0;
// Newest first, one per (url, time); a copy with details wins.
export function allEntries(notes) {
  const all = notes.flatMap((n) => parse(n.id, n.body)).sort((a, b) => hasDetails(b) - hasDetails(a));
  const seen = new Set();
  return all.filter((e) => { const k = `${e.url}\n${e.ts}`; return !seen.has(k) && seen.add(k); }).sort((a, b) => b.ts - a.ts);
}

const distinct = (list, key = (x) => x) => [...new Map(list.map((x) => [key(x), x])).values()];
export function groupLinks(entries) {
  const by = new Map();
  for (const e of entries) { const k = clean(e.url); if (!by.has(k)) by.set(k, []); by.get(k).push(e); }
  return [...by].map(([url, all]) => {
    const es = [...all].sort((a, b) => b.ts - a.ts);
    const shares = distinct(es, (e) => e.ts).map((e) => ({ ts: e.ts, source: es.find((x) => x.ts === e.ts && x.source != null)?.source ?? null }));
    const marks = (k) => distinct(es.flatMap((e) => e[k]), (m) => `${m.at}\n${m.rest}`).sort((a, b) => b.at - a.at);
    return { url, ts: es[0].ts, titles: distinct(es.map((e) => e.title).filter((x) => x != null)), shares, sent: marks('sent'), got: marks('got'), notes: distinct(es.map((e) => e.note).filter((x) => x != null)) };
  }).sort((a, b) => b.ts - a.ts);
}

export function network(n) {
  const x = n.trim().split('.')[0];
  return { whatsapp: 'WhatsApp', telegram: 'Telegram', signal: 'Signal' }[x.toLowerCase()] ?? x.charAt(0).toUpperCase() + x.slice(1);
}
// The last field is the network, the ones before it are names.
function fields(rest) {
  const parts = rest.split(SEP).map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? [parts.slice(0, -1), parts.at(-1)] : [parts, null];
}
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const monthDay = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;
const whenIn = (ts, day) => { const d = new Date(ts); return isoDay(d) === day ? clock(d) : monthDay(d); };
const stamp = (ts) => { const d = new Date(ts); return `${monthDay(d)}, ${clock(d)}`; };
const tail = (net, w) => (net != null ? ` (${network(net)}, ${w})` : ` (${w})`);
const sentOf = (m, w) => { const [names, net] = fields(m.rest); return names.join(SEP) + tail(net, w); };
const gotOf = (m, w) => { const [names, net] = fields(m.rest); return (names.length >= 2 ? `${names[0]} in ${names.slice(1).join(SEP)}` : names.join(SEP)) + tail(net, w); };
export const shareLines = (g) => g.shares.map((s) => stamp(s.ts) + (s.source != null ? SEP + s.source : ''));
export const sentLines = (g) => g.sent.map((m) => sentOf(m, stamp(m.at)));
export const gotLines = (g) => g.got.map((m) => gotOf(m, stamp(m.at)));
export const bare = (url) => url.replace(/^https?:\/\//i, '');
// What leaves when a link is sent: the note picked (null: none), then the link.
export const shared = (url, note) => (note ? `${note}\n${url}` : url);
export const label = (g) => g.titles[0] ?? bare(g.url);
const hostOf = (url) => bare(url).split('/')[0].split('?')[0].split('#')[0].replace(/^www\./, '');
const firstPlus = (values) => { const d = distinct(values); return d.length ? d[0] + (d.length > 1 ? ` +${d.length - 1}` : '') : ''; };
export function foldedLine(g) {
  const parts = [g.shares[0]?.source ?? hostOf(g.url)];
  if (g.shares.length > 1) parts.push(`\u00d7${g.shares.length}`);
  if (g.sent.length) parts.push(`\u2192 ${firstPlus(g.sent.map((m) => fields(m.rest)[0].join(SEP)))}`);
  if (g.got.length) parts.push(`\u2190 ${firstPlus(g.got.map((m) => fields(m.rest)[0][0] ?? ''))}`);
  return parts.join(SEP);
}
const siteOf = (url) => hostOf(url).toLowerCase().replace(/^m\./, '');
export const isYouTube = (url) => /^(youtu\.be|(.+\.)?youtube\.com)$/.test(siteOf(url));
// The site's first letter, for the row's tile; nothing is fetched for it.
export const initial = (url) => siteOf(url).match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? '?';
export const fold = (s) => String(s).normalize('NFD').replace(/\p{Mn}+/gu, '').toLowerCase();
export const hasWords = (hay, query) => fold(query).split(' ').filter(Boolean).every((w) => fold(hay).includes(w));
export const matches = (g, query) => hasWords([...g.titles, g.url, ...g.notes, ...[...g.sent, ...g.got].map((m) => fields(m.rest)[0].join(SEP))].join('\n'), query);

// The chats a group's links came from or went to: a got: in a group is the group's, in a 1:1 the sender's.
export function linkChats(g) {
  const of = (m, got) => {
    const [names, net] = fields(m.rest), name = (got && names.length >= 2 ? names.slice(1) : names).join(SEP);
    const on = net ? network(net) : null;
    return { key: `${name}\n${on ?? ''}`, name, net: on, at: m.at };
  };
  const all = [...g.got.map((m) => of(m, true)), ...g.sent.map((m) => of(m, false))].filter((c) => c.name);
  return distinct(all, (c) => c.key);
}
// The one heard last first; two of the same name are told apart by their network.
export function chatsOf(groups) {
  const seen = distinct(groups.flatMap(linkChats).sort((a, b) => a.at - b.at), (c) => c.key).sort((a, b) => b.at - a.at);
  return seen.map((c) => ({ key: c.key, label: c.net && seen.some((o) => o !== c && o.name === c.name) ? `${c.name}${SEP}${c.net}` : c.name }));
}

// The newest entry with a note, else the newest.
export function noteTarget(notes, cleanUrl) {
  const found = notes.filter((n) => isLinksNote(n.id)).flatMap((n) => parse(n.id, n.body).filter((e) => clean(e.url) === cleanUrl).map((e) => ({ id: n.id, e })));
  if (!found.length) return null;
  const newest = [...found].sort((a, b) => b.e.ts - a.e.ts);
  const pick = (newest.find((x) => x.e.note != null) ?? newest[0]).e;
  return { ids: distinct(found.filter((x) => x.e.ts === pick.ts && x.e.url === pick.url).map((x) => x.id)), time: pick.time, url: pick.url, current: pick.note };
}
