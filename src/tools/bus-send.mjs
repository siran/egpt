// Post events to the egpt bus from anywhere with CDP access, for sibling subprocesses that need
// the daemon's bridges without their own client. A one-shot writer on the bus tab.
//
//   import { busSend, waSend } from './tools/bus-send.mjs';
//   await waSend({ jid: '34...@lid', body: 'hi' });
//   node tools/bus-send.mjs --wa-to-self "wren-via-bus 👋"

import * as bus from './bus.mjs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EGPT_HOME } from '../egpt-home.mjs';   // profile-aware: EGPT_HOME selects the node

const DEFAULT_FROM = 'sibling-subproc';

async function readEgptConfig() {
  const p = path.join(EGPT_HOME, 'config.json');
  return JSON.parse(await fs.readFile(p, 'utf8'));
}

/**
 * Post an event: load the signing key, find the running bus tab (never open one, the daemon owns
 * Chrome), sign, post, resolve on ack. Throws if there is no bus tab.
 * @param {object} event at minimum { type }
 */
export async function busSend(event, { from = DEFAULT_FROM } = {}) {
  if (!event || typeof event !== 'object' || !event.type) {
    throw new Error('busSend: event must be an object with a type');
  }
  const key = await bus.loadOrCreateBusKey();
  bus.setBusKey(key);
  const tab = await bus.findOrOpenBusTab({ open: false });
  if (!tab) throw new Error('busSend: no bus tab — is the daemon Chrome running?');
  const payload = { from, ts: Date.now(), ...event };
  await bus.postEvent(tab.targetId, payload);
  return { targetId: tab.targetId, posted: payload };
}

/** Send WA text to a JID via the daemon. */
export async function waSend({ jid, body, toNode = null, from = DEFAULT_FROM }) {
  if (!jid || !body) throw new Error('waSend: jid and body required');
  const ev = { type: 'wa-send', jid, body };
  if (toNode) ev.to_node = toNode;
  return busSend(ev, { from });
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
    const res = await busSend(ev, { from });
    console.log(JSON.stringify(res, null, 2));
  } catch (e) {
    console.error('bus-send: ' + e.message);
    process.exit(1);
  }
}
