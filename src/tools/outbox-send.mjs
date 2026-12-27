// Drop an event into the egpt outbox for the daemon to dispatch, for sibling subprocesses without
// their own client. The daemon watches it (with a sweep, as Windows fs.watch misses renames),
// dispatches by type and unlinks. bus-send.mjs is the CDP alternative.
//
//   import { outboxSend, waSend } from './tools/outbox-send.mjs';
//   await waSend({ jid: '34...@lid', body: 'hi' });
//   node tools/outbox-send.mjs --wa-to-self "jay-via-outbox 👋"

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { EGPT_HOME } from '../egpt-home.mjs';   // profile-aware: EGPT_HOME selects the node

const DEFAULT_FROM = 'sibling-subproc';
export const OUTBOX_DIR = path.join(EGPT_HOME, 'state', 'outbox');

async function readEgptConfig() {
  const p = path.join(EGPT_HOME, 'config.json');
  return JSON.parse(await fs.readFile(p, 'utf8'));
}

/**
 * Drop a JSON event into the outbox, written to a temp dotfile then renamed, so the watcher never
 * sees a partial file.
 * @param {object} event at minimum { type }
 * @returns {Promise<{filename: string, posted: object}>}
 */
export async function outboxSend(event, { from = DEFAULT_FROM } = {}) {
  if (!event || typeof event !== 'object' || !event.type) {
    throw new Error('outboxSend: event must be an object with a type');
  }
  await fs.mkdir(OUTBOX_DIR, { recursive: true });
  const ts = Date.now();
  const id = randomUUID();
  const finalName = `${ts}-${id}.json`;
  const tmpName = `.tmp-${id}.json`;
  const tmpPath = path.join(OUTBOX_DIR, tmpName);
  const finalPath = path.join(OUTBOX_DIR, finalName);
  const payload = { from, ts, ...event };
  await fs.writeFile(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpPath, finalPath);
  return { filename: finalName, posted: payload };
}

/** Send WA text to a JID via the daemon. */
export async function waSend({ jid, body, from = DEFAULT_FROM }) {
  if (!jid || !body) throw new Error('waSend: jid and body required');
  return outboxSend({ type: 'wa-send', jid, body }, { from });
}

// CLI
const _invokedDirectly = process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (_invokedDirectly) {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  try {
    let jid = get('--jid');
    const waToSelf = get('--wa-to-self');
    const body = get('--body') ?? waToSelf;
    if (waToSelf && !jid) {
      const cfg = await readEgptConfig();
      jid = cfg.whatsapp?.chat_id ?? null;
      if (!jid) throw new Error('--wa-to-self: whatsapp.chat_id missing in ~/.egpt/config.json');
    }
    const type = get('--type') ?? 'wa-send';
    if (!body) throw new Error('--body (or --wa-to-self "msg") required');
    if (type === 'wa-send' && !jid) throw new Error('--jid required for wa-send');
    const from = get('--from') ?? DEFAULT_FROM;
    const ev = type === 'wa-send' ? { type: 'wa-send', jid, body } : { type, body };
    const res = await outboxSend(ev, { from });
    console.log(JSON.stringify(res, null, 2));
  } catch (e) {
    console.error('outbox-send: ' + e.message);
    process.exit(1);
  }
}
