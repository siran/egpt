// email.mjs — the Amazon SES path (SES v2 SendEmail, SigV4 over node:crypto + fetch) and the /email limb;
// /book's invitation uses the same `ses`.
// Secret boundary: the AWS keys only sign the request and are never returned, logged or posted; outputs are
// 'sent' | 'not-configured' | 'failed'. Recipients, sender and subject prefix come from config only. The being
// supplies body text, which goes in a base64 MIME part, never a header; the spine attaches the transcript.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile as fsReadFile } from 'node:fs/promises';

const TIMEOUT_MS = 20_000;
const SES_PATH = '/v2/email/outbound-emails';
const ATTACH_MAX = 1024 * 1024;   // bytes; a longer transcript sends its tail

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

// AWS Signature Version 4 → the Authorization header value.
export function sigv4({ method, host, path = '/', query = '', headers = {}, body = '', region, service, accessKeyId, secretAccessKey, amzDate }) {
  const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host, 'x-amz-date': amzDate };
  const names = Object.keys(all).sort();
  const canonical = [method, path, query, names.map((k) => `${k}:${all[k]}\n`).join(''), names.join(';'), sha256(body)].join('\n');
  const scope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let k = hmac(`AWS4${secretAccessKey}`, amzDate.slice(0, 8));
  for (const part of [region, service, 'aws4_request']) k = hmac(k, part);
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', k).update(toSign).digest('hex')}`;
}

export const addressList = (v) => (Array.isArray(v) ? v : (v == null ? [] : [v])).map((x) => String(x ?? '').trim()).filter(Boolean);
// One header-safe line: no control characters, collapsed whitespace.
export const oneLine = (s, max = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const b64Lines = (s) => b64(s).replace(/.{76}/g, '$&\r\n');
/**
 * The raw MIME builder. Every part is base64, `from`/`to` come from config and the subject is an encoded word, so no
 * caller text can become a header. parts: [{ type, body, filename? }].
 */
export function mimeMessage({ from, to, subject, date, kind = 'mixed', parts = [] }) {
  const boundary = `egpt-${randomUUID()}`;
  return [
    `From: ${from}`, `To: ${addressList(to).join(', ')}`, `Subject: =?UTF-8?B?${b64(oneLine(subject))}?=`,
    `Date: ${new Date(date).toUTCString()}`, 'MIME-Version: 1.0', `Content-Type: multipart/${kind}; boundary="${boundary}"`, '',
    ...parts.flatMap((p) => [
      `--${boundary}`, `Content-Type: ${p.type}`, 'Content-Transfer-Encoding: base64',
      ...(p.filename ? [`Content-Disposition: attachment; filename="${p.filename}"`] : []), '', b64Lines(p.body),
    ]),
    `--${boundary}--`, '',
  ].join('\r\n');
}

// transcript-<chat>-<YYYY-MM-DD>.md, ASCII only.
const fileSafe = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'chat';
// The last ATTACH_MAX bytes, from the first whole line inside them.
function tail(text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= ATTACH_MAX) return text;
  let cut = bytes.subarray(bytes.length - ATTACH_MAX);
  const nl = cut.indexOf(0x0a);
  if (nl >= 0 && nl < cut.length - 1) cut = cut.subarray(nl + 1);
  return cut.toString('utf8');
}

// readTranscript(ev) → that conversation's transcript.md text, or null.
export function createEmail({ getConfig = () => ({}), fetch = (...a) => globalThis.fetch(...a), readFile = fsReadFile, readTranscript = async () => null, now = () => Date.now(), log = () => {} } = {}) {
  const cfg = () => getConfig()?.email || {};

  // Inline keys, else an AWS shared-credentials file (aws_access_key_id / aws_secret_access_key lines).
  async function credentials(c) {
    if (c.aws_access_key_id && c.aws_secret_access_key) return { id: String(c.aws_access_key_id), secret: String(c.aws_secret_access_key) };
    if (!c.credentials_file) return null;
    let text;
    try { text = await readFile(String(c.credentials_file), 'utf8'); } catch { return null; }
    const id = /^\s*aws_access_key_id\s*=\s*(\S+)/m.exec(text)?.[1];
    const secret = /^\s*aws_secret_access_key\s*=\s*(\S+)/m.exec(text)?.[1];
    return id && secret ? { id, secret } : null;
  }

  // `gaps` names what is missing, by key name only.
  async function ready(c) {
    const creds = await credentials(c);
    return { creds, gaps: [...(String(c.from ?? '').trim() ? [] : ['email.from']), ...(creds ? [] : ['email credentials'])] };
  }

  /**
   * SendEmail of a raw MIME message to `to`, which the caller takes from config. Never throws.
   */
  async function ses({ to, raw, what = 'ses' } = {}) {
    const c = cfg();
    const dest = addressList(to);
    const { creds, gaps } = await ready(c);
    if (!dest.length) gaps.push('recipients');
    if (gaps.length) { log(`${what} -> not-configured (missing ${gaps.join(', ')})`); return 'not-configured'; }
    const scrub = (s) => String(s ?? '').split(creds.secret).join('***').split(creds.id).join('***');
    try {
      const region = String(c.region || 'us-east-1');
      const host = `email.${region}.amazonaws.com`;
      const body = JSON.stringify({ FromEmailAddress: String(c.from).trim(), Destination: { ToAddresses: dest }, Content: { Raw: { Data: b64(raw) } } });
      const amzDate = new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
      const headers = { 'content-type': 'application/json' };
      const authorization = sigv4({ method: 'POST', host, path: SES_PATH, headers, body, region, service: 'ses', accessKeyId: creds.id, secretAccessKey: creds.secret, amzDate });
      const res = await fetch(`https://${host}${SES_PATH}`, { method: 'POST', headers: { ...headers, 'x-amz-date': amzDate, authorization }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) { log(`${what} -> sent (${dest.length} recipient${dest.length === 1 ? '' : 's'})`); return 'sent'; }
      let detail = '';
      try { detail = await res.text(); } catch { /* no body */ }
      log(`${what} -> failed (HTTP ${res.status} ${oneLine(scrub(detail), 160)})`);
      return 'failed';
    } catch (e) {
      log(`${what} -> failed (${oneLine(scrub(e?.name === 'TimeoutError' ? 'timeout' : e?.message), 120)})`);
      return 'failed';
    }
  }

  // The /email limb: fixed email.to and subject prefix, this conversation's transcript attached.
  async function email(a, ev = {}, being = '') {
    const c = cfg();
    const where = ev?.chatName ?? ev?.chatId ?? '?';
    let transcript = null;
    try { transcript = await readTranscript(ev); } catch (e) { log(`email: transcript unreadable (${oneLine(e?.message, 120)})`); }
    const attached = [];
    let note = 'No transcript was found for this conversation.';
    if (transcript) {
      const full = String(transcript);
      const att = tail(full);
      const filename = `transcript-${fileSafe(where)}-${new Date(now()).toISOString().slice(0, 10)}.md`;
      note = att === full ? `Transcript attached: ${filename}` : `The transcript is ${Buffer.byteLength(full)} bytes; attached are its last ${Buffer.byteLength(att)} bytes.`;
      attached.push({ type: `text/markdown; charset=UTF-8; name="${filename}"`, body: att, filename });
    }
    const text = `${String(a?.text ?? '')}\n\n--\n${where} · ${ev?.surface ?? '?'} · eGPT ${being}\n${note}`;
    const raw = mimeMessage({ from: String(c.from ?? '').trim(), to: c.to, subject: `${c.subject_prefix ?? '[eGPT]'} ${where}`, date: now(), parts: [{ type: 'text/plain; charset=UTF-8', body: text }, ...attached] });
    return { outcome: await ses({ to: c.to, raw, what: 'email' }) };
  }

  return { ses, email, missing: async () => (await ready(cfg())).gaps };
}
