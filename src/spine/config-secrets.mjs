// config-secrets.mjs — the text of config.yaml / conversations.yaml as it leaves the node: each secret's own bytes
// replaced by a marker `<hidden 1a2b3c>`, and put back on save. Everything else stays byte for byte. Text is LF here.
import { createHash } from 'node:crypto';
import * as YAML from 'yaml';
import { OPTIONS, LISTS } from '../../config/config-catalog.mjs';

const CATALOG_PATHS = new Set(OPTIONS.filter((o) => o.secret).map((o) => o.path));
const CATALOG_KEYS = new Set(LISTS.flatMap((l) => [...(l.fields ?? []), ...Object.values(l.engines?.types ?? {}).flat()]).filter((f) => f.secret).map((f) => f.path.split('.').at(-1)));
const NAME = /token|secret|passw|passphrase|pwd|api[_-]?key|access[_-]?key|private[_-]?key|(^|[_-])keys?($|[_-])|_key|credential|recovery|cookie|signing|hmac|bearer|authorization|webhook|ics_url|pairing|(^|[_-])(auth|pass|pin|psk|otp|salt)($|[_-])/;
const NOT_SECRET = new Set(['sandbox_pin', 'otp_sources']);   // named like one, and none
const secretName = (key) => !NOT_SECRET.has(key) && NAME.test(String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
const SHAPES = /:\/\/[^/\s"']+@|[?&](token|key|secret|sig|signature|auth|password|access_token)=|\b(sk-[\w-]{8,}|gh[pousr]_\w{16,}|github_pat_\w{20,}|xox[abprs]-[\w-]{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+|\d{6,12}:[\w-]{30,}|private-[0-9a-f]{16,})|\bBearer\s+\S{8,}|hooks\.slack\.com\/|\/api\/webhooks\/|-----BEGIN [A-Z ]*PRIVATE KEY/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const opaque = (s, min) => s.length >= min && /^[\w+=-]+$/.test(s) && /[a-z]/i.test(s) && /\d/.test(s) && !UUID.test(s);
const SIZE = /^\d+(\.\d+)?\s*(%|k|m)?$/i;

const WHY = {
  DUPLICATE_KEY: 'the same key twice in one block', BAD_INDENT: 'wrong indentation', TAB_AS_INDENT: 'a tab used as indentation',
  MISSING_CHAR: 'something is missing (a quote, a colon, a space or a closing bracket)', UNEXPECTED_TOKEN: 'something unexpected here',
  BLOCK_AS_IMPLICIT_KEY: 'a block where a key was expected (check the indentation)', MULTILINE_IMPLICIT_KEY: 'a key over two lines (a missing colon?)',
  MULTIPLE_DOCS: 'a second document (---)',
};
export const lineAt = (text, i) => text.slice(0, i).split('\n').length;
export const refusedText = (error, line, status = 400) => Object.assign(new Error(error), { status, refused: true, ...(line ? { line } : {}) });

// The parsed document, or a refusal that quotes nothing of the file: the parser's own messages do.
export function parseText(text) {
  const doc = YAML.parseDocument(text);
  const e = doc.errors[0];
  if (e) {
    const why = /^Flow (sequence|map)/.test(e.message) ? 'a [ or { that is not closed' : WHY[e.code] ?? 'it does not parse';
    // an error found at the end of the file is on its last written line
    throw refusedText(`YAML: ${why}`, lineAt(text, Math.min(e.pos?.[0] ?? 0, Math.max(0, text.trimEnd().length - 1))));
  }
  try { doc.toJS(); } catch { throw refusedText('YAML: an alias (*name) that names nothing, or too many of them'); }
  return doc;
}

const keyText = (pair) => String(pair.key?.value ?? pair.key ?? '');
const LABELS = ['name', 'id', 'account', 'url', 'base_url', 'endpoint', 'type'];
// A list item is placed by what names it, else by its position.
function itemLabels(items) {
  const seen = new Map();
  return items.map((item, i) => {
    const pair = YAML.isMap(item) ? LABELS.map((l) => item.items.find((p) => keyText(p) === l && typeof p.value?.value === 'string' && !SHAPES.test(p.value.value))).find(Boolean) : null;
    if (!pair) return i;
    const label = `${keyText(pair)}=${pair.value.value}`, n = seen.get(label) ?? 0;
    seen.set(label, n + 1);
    return n ? `${label}#${n}` : label;
  });
}

// Every secret span of the text: [{ from, to, place }], plus the spans of all scalars (a # inside one is no comment).
function valueSpans(doc, text, kind) {
  const spans = [], scalars = [], aliased = new Set();
  const walk = (node, path, secret, mark) => {
    if (YAML.isAlias(node)) { if (secret) aliased.add(node.resolve(doc)); return; }
    const hide = secret || aliased.has(node);
    if (YAML.isMap(node)) {
      for (const pair of node.items) {
        const key = keyText(pair), at = [...path, key];
        if (pair.key?.range) scalars.push(pair.key.range);
        const chatId = kind === 'conversations' && path.length === 2 && path[0] === 'contacts';
        const named = path[0] !== 'system_messages' && !chatId && (secretName(key) || CATALOG_KEYS.has(key) || CATALOG_PATHS.has(at.join('.')))
          && !(/tokens$/i.test(key) && YAML.isScalar(pair.value) && SIZE.test(String(pair.value.value)));
        walk(pair.value, at, hide || named, mark);
      }
    } else if (YAML.isSeq(node)) {
      const labels = itemLabels(node.items);
      node.items.forEach((item, i) => walk(item, [...path, labels[i]], hide, mark));
    } else if (YAML.isScalar(node) && node.range) {
      if (mark) scalars.push(node.range);
      const v = node.value;
      if (v == null || v === '' || typeof v === 'boolean') return;
      const s = String(v);
      if (!hide && !SHAPES.test(s) && !(kind === 'config' && opaque(s, 32))) return;
      const from = node.range[0];
      const to = from + text.slice(from, node.range[1]).trimEnd().length;
      if (to > from && mark) spans.push({ from, to, place: JSON.stringify(path), value: s });
    }
  };
  walk(doc.contents, [], false, false);   // first: what secret aliases point at
  scalars.length = 0;
  walk(doc.contents, [], false, true);
  return { spans, scalars };
}

// Secrets in comments: `# token: x`, the lines under a commented `# tokens:`, and anything shaped like one.
function commentSpans(text, scalars) {
  const inScalar = new Uint8Array(text.length);
  for (const [a, b] of scalars) inScalar.fill(1, a, b);
  const spans = [];
  let from = 0, block = null;
  for (const line of text.split('\n')) {
    let hash = -1;
    for (let i = line.indexOf('#'); i >= 0; i = line.indexOf('#', i + 1)) {
      if (!inScalar[from + i] && (i === 0 || /\s/.test(line[i - 1]))) { hash = i; break; }
    }
    if (hash < 0) block = null;
    else {
      const body = line.slice(hash + 1), base = from + hash + 1;
      const add = (at, value, key) => { if (!/^(""|''|true|false|null|~|\[|\{|\||>|<hidden)/.test(value)) spans.push({ from: base + at, to: base + at + value.length, key, comment: true, value: value.replace(/^["']|["']$/g, '') }); };
      const indent = body.length - body.trimStart().length;
      if (block != null && line.slice(0, hash).trim() === '' && indent > block) {
        const m = /^(\s*(?:-\s+)?(?:[\w.-]+\s*:\s+)?)("[^"]*"|'[^']*'|[^\s,#{}[\]]+)/.exec(body);
        if (m) add(m[1].length, m[2], '');
      } else block = null;
      for (const m of body.matchAll(/([\w.-]+)["']?\s*[:=]\s*(?=("[^"]*"|'[^']*'|[^\s,#{}[\]]+))/g)) {
        if (!secretName(m[1]) || /\.(md|mjs)$|\{node\}/.test(m[2])) continue;   // a pointer to the docs, a message template
        const at = m.index + m[0].length, v = m[2], rest = body.slice(at + v.length);
        // a short plain word followed by more words is prose ("Token: Beeper Desktop > …")
        if (/^["']/.test(v) || /\d/.test(v) || v.length >= 8 || /^\s*($|[,#})])/.test(rest)) add(at, v, m[1]);
      }
      const open = /([\w.-]+)\s*:\s*$/.exec(body);
      if (open && secretName(open[1])) block = indent;
      for (const m of body.matchAll(/[^\s"',{}[\]]+/g)) if (SHAPES.test(m[0]) || opaque(m[0], 28)) add(m.index, m[0], '');
      const bearer = /\bBearer\s+(\S{8,})/.exec(body);
      if (bearer) add(bearer.index + bearer[0].length - bearer[1].length, bearer[1], '');
    }
    from += line.length + 1;
  }
  return spans;
}

/** → { text: the masked text, items: Map(marker → { original, check, value }) }. Throws refusedText when it does not parse. */
export function maskText(text, kind = 'config') {
  const { spans, scalars } = valueSpans(parseText(text), text, kind);
  spans.push(...commentSpans(text, scalars));
  // a long secret repeated anywhere else is hidden there too
  for (const value of new Set(spans.map((s) => s.value).filter((v) => v.length >= 12 && /\d/.test(v) && !v.includes('\n')))) {
    for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + value.length)) spans.push({ from: i, to: i + value.length, key: '', comment: true, value });
  }
  spans.sort((a, b) => a.from - b.from || b.to - a.to);
  const items = new Map(), counts = new Map();
  let out = '', done = 0;
  for (const s of spans) {
    if (s.from < done) continue;
    const original = text.slice(s.from, s.to);
    const place = s.comment ? `#${s.key}` : s.place;
    const nth = counts.get(place) ?? 0;
    counts.set(place, nth + 1);
    let marker;
    for (let n = 0; ; n++) {
      marker = `<hidden ${createHash('sha256').update(`${place}\0${nth}\0${n}`).digest('hex').slice(0, 6)}>`;
      if (!items.has(marker) && !text.includes(marker)) break;
    }
    items.set(marker, { original, check: `${place}\0${original}`, value: s.value });
    out += text.slice(done, s.from) + marker;
    done = s.to;
  }
  return { text: out + text.slice(done), items };
}

/** The submitted text with each marker's own secret back. A marker unknown, repeated or moved is refused by its line. */
export function unmaskText(submitted, current, kind = 'config') {
  const { items } = maskText(current, kind);
  parseText(submitted);   // the person's own YAML errors, at their lines
  const used = new Map();
  const text = submitted.replace(/(["']?)(<hidden [0-9a-f]{6}>)\1/g, (all, _q, marker, at) => {
    const item = items.get(marker);
    const line = lineAt(submitted, at);
    if (!item) { if (current.includes(marker)) return all; throw refusedText('a hidden marker that stands for nothing in the file: type the value itself', line); }
    if (used.has(marker)) throw refusedText('a hidden marker used twice: type the value in one of the two places', line);
    used.set(marker, { ...item, line });
    return item.original;
  });
  if (!used.size) return { text, items };
  const moved = (line) => refusedText('a hidden value is not where it was: put its marker back, or type the value', line);
  let after;
  try { after = maskText(text, kind); } catch { throw moved([...used.values()][0].line); }
  const have = new Map();
  for (const { check } of after.items.values()) have.set(check, (have.get(check) ?? 0) + 1);
  for (const { check, line } of used.values()) {
    if (!have.get(check)) throw moved(line);
    have.set(check, have.get(check) - 1);
  }
  return { text, items };
}

const MARKER = /<hidden [0-9a-f]{6}>/;
/** config.yaml's data as the text page would show it (LF text): every hidden value is its marker. For the settings page. */
export const hiddenData = (text) => parseText(maskText(text, 'config').text).toJS() ?? {};
/** Does a value of hiddenData hold anything hidden? */
export const isHidden = (v) => (typeof v === 'string' ? MARKER.test(v)
  : v != null && typeof v === 'object' && Object.entries(v).some(([k, x]) => MARKER.test(k) || isHidden(x)));
/** A key that looks like a secret itself: nothing under its map is shown. */
export const secretShaped = (s) => MARKER.test(s) || SHAPES.test(s) || opaque(s, 32);

/** A message with no hidden value of either text in it. */
export function scrub(message, ...itemMaps) {
  let out = String(message);
  for (const items of itemMaps) for (const { value } of items?.values() ?? []) if (value.length >= 4) out = out.split(value).join('…');
  return out;
}
