// app-links.mjs — details under the links the phone logs (notes links-YYYY-MM-DD, app-notes.mjs), on a node with
// limbs.app.links.details. Under each link line, indented lines the app ignores:
//   - 23:22 https://youtube.com/watch?v=abc (via YouTube)
//     - title: Name of the video · Channel
//     - sent: 2026-12-19 23:25 · Dando · whatsapp          (the operator's own line: the person, or the group)
//     - got: 2026-12-18 10:02 · Ana · HFM · telegram       (someone else's: sender · group (none in a 1:1) · network)
// Messages come from the spine's `ingested` observer (spine.mjs), notes through the app limb's { list, edit, onChange }. Every
// pass is idempotent: it adds what is missing and writes nothing when nothing is, so a note read twice, or by two passes, gets
// no line twice. The title is the page's own text, fetched once and once more later, only from public addresses.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, BlockList } from 'node:net';

export const NOTE_RE = /^links-(\d{4}-\d{2}-\d{2})$/;
const LINK_RE = /^- (\d{2}):(\d{2}) (\S+?)(?: \(via (.*)\))?\s*$/;   // the app's own
const DETAIL_RE = /^[ \t]+- (title|sent|got): (.*?)\s*$/;
const INDENTED_RE = /^[ \t]+\S/;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30, MAX_SIGHTINGS = 300, MAX_LINES = 10, MAX_TITLE = 150;
const UA = 'Mozilla/5.0 (compatible; link-preview)';

// ── the same link ──
const DROP = /^(utm_.*|fbclid|gclid|igsh|igshid|si|ref_src|ref_url|mc_cid|mc_eid|yclid|msclkid|_hsenc|_hsmi)$/i;
// A link as one comparable key, or null: no scheme, fragment, www., trailing slash or tracking parameters; YouTube by its video id.
export function normalizeLink(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const yt = host === 'youtu.be' ? u.pathname.split('/')[1]
    : /^(m\.|music\.)?youtube(-nocookie)?\.com$/.test(host) ? (u.searchParams.get('v') ?? /^\/(?:shorts|embed|live)\/([^/]+)/.exec(u.pathname)?.[1]) : null;
  if (yt && /^[\w-]{11}$/.test(yt)) return `yt:${yt}`;
  const q = [...u.searchParams].filter(([k]) => !DROP.test(k)).map(([k, v]) => `${k}=${v}`).sort().join('&');
  return `${host}${u.port ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '')}${q ? `?${q}` : ''}`;
}

// The links in a message's text, as written.
export function linksIn(text) {
  return (String(text ?? '').match(/https?:\/\/[^\s<>"]+/gi) ?? []).map((u) => {
    u = u.replace(/[.,;:!?'"»\]]+$/, '');
    return !u.includes('(') ? u.replace(/\)+$/, '') : u;
  });
}

// ── one line of text ──
const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;
const oneLine = (s, max = 60) => {
  const t = [...String(s ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim()];
  return t.length > max ? `${t.slice(0, max - 1).join('')}…` : t.join('');
};
const name = (s) => oneLine(String(s ?? '').replace(/\s*·\s*/g, ' ')) || 'unknown';

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const c = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' ';
});

// The page's own title: og:title, else <title>; one line, MAX_TITLE long at most; null when it has none.
export function titleOfPage(html) {
  const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4]]));
  let t = null;
  for (const tag of String(html).match(/<meta\b[^>]*>/gi) ?? []) {
    const a = attrs(tag);
    if ((a.property ?? a.name)?.toLowerCase() === 'og:title' && a.content) { t = a.content; break; }
  }
  t ??= /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return t == null ? null : oneLine(decode(t), MAX_TITLE) || null;
}

// ── fetching a page: text from outside ──
const blocked = new BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96], ['2002::', 16]]) blocked.addSubnet(a, n, 'ipv6');
// Whether a page may be fetched from this address: not loopback, private, link-local (the cloud metadata address included), nor reserved.
export const isPublicIp = (ip) => { const f = isIP(ip); return f !== 0 && !blocked.check(ip, f === 4 ? 'ipv4' : 'ipv6'); };

// GET `u` from the address already checked (the connection is pinned to it, so a second DNS answer cannot change it); no cookies;
// { status, location, type, text }, the body cut at maxBytes.
function nodeRequest(u, { address, family, maxBytes, timeoutMs, accept }) {
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method: 'GET', agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept, 'accept-encoding': 'identity' },
      lookup: (_h, o, cb) => (o?.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
    }, (res) => {
      const chunks = []; let n = 0;
      const done = () => resolve({ status: res.statusCode, location: res.headers.location, type: String(res.headers['content-type'] ?? ''), text: Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8') });
      res.on('data', (c) => { chunks.push(c); n += c.length; if (n >= maxBytes) res.destroy(); });
      res.on('end', done);
      res.on('close', done);
      res.on('error', () => {});
    });
    req.on('error', reject);
    req.end();
  });
}

// get(url, accept): the page at a public http(s) address, redirects (few) followed and each one checked again, after DNS resolution; throws otherwise.
export function createPageGetter({ lookup = (h) => dns.lookup(h, { all: true }), request = nodeRequest, maxRedirects = 3, maxBytes = 256 * 1024, timeoutMs = 8000 } = {}) {
  return async (url, accept = '*/*') => {
    let u = new URL(url);
    for (let hop = 0; ; hop++) {
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not an http(s) address');
      if (u.username || u.password) throw new Error('an address with credentials');
      const host = u.hostname.replace(/^\[|\]$/g, '');
      const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host);
      if (!addrs?.length || !addrs.every((a) => isPublicIp(a.address))) throw new Error('not a public address');
      const r = await request(u, { address: addrs[0].address, family: addrs[0].family, maxBytes, timeoutMs, accept });
      if (r.status >= 300 && r.status < 400 && r.location) {
        if (hop >= maxRedirects) throw new Error('too many redirects');
        u = new URL(r.location, u);
        continue;
      }
      if (r.status !== 200) throw new Error(`status ${r.status}`);
      return r;
    }
  };
}

// getTitle(url, key): "Name of the video · Channel" from YouTube's oEmbed, else the page's own title; throws when there is none.
export function createTitleGetter({ get = createPageGetter() } = {}) {
  return async (url, key) => {
    if (key.startsWith('yt:')) {
      const r = await get(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${key.slice(3)}`)}`, 'application/json');
      const j = JSON.parse(r.text);
      const t = oneLine([j.title, j.author_name].map((x) => oneLine(x, MAX_TITLE)).filter(Boolean).join(' · '), MAX_TITLE);
      if (!t) throw new Error('no title');
      return t;
    }
    const r = await get(url, 'text/html,application/xhtml+xml');
    if (!/html|xml/i.test(r.type)) throw new Error('not a page');
    const t = titleOfPage(r.text);
    if (!t) throw new Error('no title');
    return t;
  };
}

// ── the note ──
// The end of the lines under a link line: the indented ones that follow it.
const blockEnd = (lines, i) => { let j = i + 1; while (j < lines.length && INDENTED_RE.test(lines[j])) j++; return j; };
// One line per (kind, chat, day): the key of a sent: / got: line as written (a got: has its chat third, or the sender second in a 1:1).
const keyOf = (kind, rest) => {
  const p = rest.split(' · ');
  return `${kind}|${kind === 'got' && p.length >= 4 ? p[2] : p[1]}|${p[0].slice(0, 10)}`;
};

// The links of a note: [{ key, url, hasTitle }].
export function linksOf(body) {
  const lines = String(body).split('\n'), out = [];
  lines.forEach((l, i) => {
    const m = LINK_RE.exec(l), key = m && normalizeLink(m[3]);
    if (key) out.push({ key, url: m[3], hasTitle: lines.slice(i + 1, blockEnd(lines, i)).some((d) => DETAIL_RE.exec(d)?.[1] === 'title') });
  });
  return out;
}

// The body with what wants(key) → { title, lines: [{ key, text }] } holds and the note lacks, under each link line. Every other
// byte stays; a title already there stays; a (kind, chat, day) already there is not added again; MAX_LINES sent/got at most.
export function addDetails(body, wants) {
  const lines = String(body).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = LINK_RE.exec(lines[i]), key = m && normalizeLink(m[3]), w = key && wants(key);
    if (!w) continue;
    const end = blockEnd(lines, i), cr = lines[i].endsWith('\r') ? '\r' : '';
    const have = lines.slice(i + 1, end).map((l) => DETAIL_RE.exec(l)).filter(Boolean);
    const seen = new Set(have.filter((d) => d[1] !== 'title').map((d) => keyOf(d[1], d[2])));
    let count = seen.size;
    const add = [];
    for (const l of w.lines ?? []) if (count < MAX_LINES && !seen.has(l.key)) { seen.add(l.key); count++; add.push(`  - ${l.text}${cr}`); }
    lines.splice(end, 0, ...add);
    if (w.title && !have.some((d) => d[1] === 'title')) lines.splice(i + 1, 0, `  - title: ${w.title}${cr}`);
  }
  return lines.join('\n');
}

// ── the sightings ──
function stamp(ts, timeZone) {
  const f = (tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ts);
  let p;
  try { p = f(timeZone || undefined); } catch { p = f(undefined); }
  const at = (t) => p.find((x) => x.type === t).value;
  return { date: `${at('year')}-${at('month')}-${at('day')}`, time: `${at('hour')}:${at('minute')}` };
}
const lineOf = (s, timeZone) => {
  const { date, time } = stamp(s.ts, timeZone);
  return s.kind === 'sent'
    ? { key: `sent|${s.label}|${date}`, text: `sent: ${date} ${time} · ${s.label} · ${s.network}` }
    : { key: `got|${s.chat ?? s.sender}|${date}`, text: `got: ${date} ${time} · ${s.sender} · ${s.chat ? `${s.chat} · ` : ''}${s.network}` };
};

// The feature. observe(ev, { human }) is the spine's `ingested`; start() listens to the notes.
//   notes: the app limb's { list, edit, onChange }.   getTitle(url, key): see createTitleGetter.
//   timer(fn, ms): setTimeout; the batch (one write for additions close together) and the one later retry run on it.
export function createAppLinks({ notes, getTitle = createTitleGetter(), now = Date.now, timeZone = null, log = () => {}, batchMs = 1500, retryMs = 10 * 60_000,
  timer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; } }) {
  const sightings = [];          // the last MAX_SIGHTINGS links heard in messages, newest last: what a link new to the node looks back at
  const index = new Map();       // note id → its body as last read
  const dirty = new Set();       // note ids to look at again
  const titles = new Map();      // key → title
  const tries = new Map();       // key → { n, at }: a title looked for n times (twice at most), last at `at`
  let cursor = 0, batch = null, retry = null, running = Promise.resolve(), stopListening = null;

  const inWindow = (id) => id.slice(6) >= new Date(now() - WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);

  function observe(ev, { human } = {}) {
    if (!human || (ev.kind && ev.kind !== 'text')) return;
    const keys = new Set(linksIn(ev.body).map(normalizeLink).filter(Boolean));
    if (!keys.size) return;
    const network = name(ev.raw?.network ?? ev.surface), group = ev.raw?.chatType === 'group', ts = ev.ts ?? now();
    for (const key of keys) {
      sightings.push(ev.isSender === true || ev.authorized === true   // his own account, or his id where a bot hears him (Telegram)
        ? { key, ts, kind: 'sent', label: name(ev.chatName ?? ev.chatId), network }
        : { key, ts, kind: 'got', sender: name(ev.senderName ?? ev.senderId), chat: group ? name(ev.chatName ?? ev.chatId) : null, network });
      for (const [id, body] of index) if (linksOf(body).some((l) => l.key === key)) dirty.add(id);
    }
    if (sightings.length > MAX_SIGHTINGS) sightings.splice(0, sightings.length - MAX_SIGHTINGS);
    schedule();
  }

  function schedule() { if (!batch) batch = timer(() => { batch = null; run(); }, batchMs); }
  // A pass: the notes read, the titles looked for, the additions written; resolves when it is done.
  function run() {
    running = running.then(pass).catch((e) => log(`${e?.message ?? e}`));
    return running;
  }

  async function titleFor(key, url) {
    if (titles.has(key)) return;
    const t = tries.get(key) ?? { n: 0, at: 0 };
    if (t.n >= 2 || (t.n === 1 && now() - t.at < retryMs)) return;
    tries.set(key, { n: t.n + 1, at: now() });
    try { titles.set(key, await getTitle(url, key)); }
    catch (e) {
      log(`no title for ${key} (${e?.message ?? e})`);
      if (t.n === 0 && !retry) retry = timer(() => { retry = null; for (const id of index.keys()) dirty.add(id); schedule(); }, retryMs);
    }
  }

  async function pass() {
    const r = await notes.list(cursor);
    cursor = r.now;
    for (const n of r.notes) {
      if (!NOTE_RE.test(n.id)) continue;
      if (n.deleted) index.delete(n.id); else { index.set(n.id, n.body); dirty.add(n.id); }
    }
    for (const id of [...index.keys()]) if (!inWindow(id)) { index.delete(id); dirty.delete(id); }
    const ids = [...dirty].filter((id) => index.has(id));
    dirty.clear();
    const since = now() - WINDOW_DAYS * DAY_MS;
    const wants = (key) => ({
      title: titles.get(key),
      lines: sightings.filter((s) => s.key === key && s.ts >= since).sort((a, b) => a.ts - b.ts).map((s) => lineOf(s, timeZone)),
    });
    for (const id of ids) {
      for (const l of linksOf(index.get(id))) if (!l.hasTitle) await titleFor(l.key, l.url);
      try {
        const w = await notes.edit(id, (body) => addDetails(body, wants), 'links');
        if (w?.note) index.set(id, w.note.body);
      } catch (e) { log(`${id} not written (${e?.message ?? e})`); }
    }
  }

  function stop() { stopListening?.(); stopListening = null; }
  function start() {
    stopListening ??= notes.onChange(() => schedule());
    schedule();
    return stop;
  }

  return { observe, start, stop, flush: run };
}
