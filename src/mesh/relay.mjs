// Human-first mesh relay. The carrier is an ordinary, visible chat message: the body in base64, then a
// human-readable provenance tail, fenced, saying where it came from and who sent it.
//
//   ```
//   aGkgQGRvbg==
//
//   ---
//   from: HFM
//   by: An
//   to: don.do
//   enc: b64
//   ```
//
// - The body is the human's own message: it decodes as typed, except that the origin takes its own relay
//   handle off an addressed forward. The node that owns the @mentioned being runs it.
// - A message carrying a provenance block is relay traffic: consume it, never treat it as a new line (loop safety).
//   A node configured to relay that being onward forwards the envelope.
// - Asked means answered: the addressed node runs the being or says "no <being>.<node> here".
// - The reply echoes `re: <origin>`, so the relaying spine surfaces it home.
// - On relay the origin gets a placeholder ("🤔 thinking…"), edited in place as the reply streams back.

// The one address stripper, the same the origin's spine uses. Only for an open-channel body (see `prompt` below).
import { withoutAddress } from '../auto-mode.mjs';

// Provenance encode / parse. `done` marks the final frame. `via` is the hop trail (`via: [carol.kg, don.do]`),
// gathered on the way out and echoed home. It and `to`/`re` ride the tail, never the body, where a name like
// `don.do` would be linkified (`.do` is a TLD). The being's body_emoji is stamped into the body by the responder.
const PROV_KEYS = new Set(['from', 'by', 'to', 're', 'sig', 'done', 'enc', 'post_id', 'from_node', 'via']);
const MENTION_RE = /(?:^|\s)@([a-z0-9_-]+)\b/i;

// The body is base64 so the transport cannot mangle it: Beeper renders ``` as <pre><code>, and a reply holding
// code collides with the fence ("Failed to edit").
const b64encode = (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64');
const b64decode = (s) => Buffer.from(String(s ?? ''), 'base64').toString('utf8');

// Node's base64 decoder silently skips non-alphabet characters, so a mangled body decodes to garbage. Decode only
// clean base64, after stripping junk (glued fences, HTML remnants) off the edges; else keep the raw string.
const B64_ONLY = /^[A-Za-z0-9+/]+={0,2}$/;
function decodeB64Body(raw) {
  let s = String(raw ?? '');
  if (!B64_ONLY.test(s)) {
    const edges = s.replace(/^[^A-Za-z0-9+/]+/, '').replace(/[^A-Za-z0-9+/=]+$/, '');
    if (!B64_ONLY.test(edges)) return s;   // not base64: leave raw
    s = edges;
  }
  return b64decode(s);
}

// `to` names the answering node, so only it speaks and the others stay quiet.
export function encodeMesh({ by = '', body = '', from = '', from_node = '', to = '', re = '', post_id = '', via = '', done = false } = {}) {
  const lines = [];   // empty keys are omitted: an empty "from:" leaks into the surfaced body
  if (from) lines.push(`from: ${from}`);
  // `from_node` lets the responder build a node-qualified return address, `re: <from>.<from_node>`.
  if (from_node) lines.push(`from_node: ${from_node}`);
  if (by) lines.push(`by: ${by}`);
  if (to) lines.push(`to: ${to}`);
  if (re) lines.push(`re: ${re}`);
  // `post_id`: the message id of the origin's placeholder, echoed in every reply frame so the origin edits that one.
  const _pid = typeof post_id === 'string' ? post_id : '';
  if (_pid) lines.push(`post_id: ${_pid}`);
  // The hops are a comma string internally, a YAML flow list on the wire.
  if (via) lines.push(`via: [${String(via).split(',').map((s) => s.trim()).filter(Boolean).join(', ')}]`);
  // `done` only marks the turn complete; every frame before it flows onto the mirror too.
  if (done) lines.push(`done: true`);
  // `enc: b64` tells parseMesh to decode; an untagged body is raw.
  lines.push('enc: b64');
  // The fence keeps the structure (the --- divider) verbatim.
  return '```\n' + `${b64encode(String(body).trim())}\n\n---\n${lines.join('\n')}` + '\n```';
}

// A bridge may deliver our own echo rendered as HTML; unrecognised, it would be relayed again forever.
function stripRender(s) {
  return String(s ?? '')
    .replace(/<\s*(?:br|hr|p|div)\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&')
    // Beeper linkifies `don.do` into a markdown link, which would mangle `to:`/`re:`: keep the link text.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
}

// Both wire forms: the flow list `[a.b, c.d]` and the bare `a.b,c.d`; the result is bare-comma.
function normalizeVia(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.replace(/^\[/, '').replace(/\]$/, '').split(',').map((x) => x.trim()).filter(Boolean).join(',');
}

// Tolerates bridge damage (HTML, mangled or missing fences and divider): the provenance is the trailing run of
// `key: value` lines, scanned from the end, so our own relayed message is always recognised.
export function parseMesh(text) {
  const lines = stripRender(text).split(/\r?\n/);
  const prov = {};
  let i = lines.length - 1;
  let provStart = lines.length;
  while (i >= 0) {
    const line = lines[i];
    // Peels bridge junk off the key and a glued closing fence off the value (telegram: "enc: b64``"), which would
    // otherwise skip the decode.
    const kv = line.match(/^[ \t>*_~`-]*([a-zA-Z][a-zA-Z_]*)[ \t]*:[ \t]*(.+?)[ \t`]*$/);
    if (kv && PROV_KEYS.has(kv[1].toLowerCase())) { prov[kv[1].toLowerCase()] = kv[2]; provStart = i; i--; continue; }
    if (line.trim() === '' || /^-{3,}$/.test(line.trim()) || /^`+$/.test(line.trim())) { i--; continue; }
    break;
  }
  if (Object.keys(prov).length === 0) return null;
  // body = everything above the provenance, minus the outer fence / divider edges.
  const bodyLines = lines.slice(0, provStart);
  // edge = fence / divider / blank / a stray EMPTY provenance key ("from:") — none
  // of which belong in the surfaced body.
  const edge = (l) => /^(?:`+|-{3,}|\s*|(?:from|by|to|re|sig|done|enc)\s*:\s*)$/i.test(String(l).trim());
  while (bodyLines.length && edge(bodyLines[0])) bodyLines.shift();
  while (bodyLines.length && edge(bodyLines[bodyLines.length - 1])) bodyLines.pop();
  // Telegram glues the opening fence onto the body's first line: peel backticks off the first and last lines.
  if (bodyLines.length) {
    bodyLines[0] = bodyLines[0].replace(/^`+/, '');
    bodyLines[bodyLines.length - 1] = bodyLines[bodyLines.length - 1].replace(/`+$/, '');
  }
  let body = bodyLines.join('\n').trim();
  if (prov.enc === 'b64') {
    body = decodeB64Body(body);
  } else if (prov.by) {   // an un-encoded body: peel a leading "by:" (or "An: An:")
    const esc = prov.by.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    body = body.replace(new RegExp('^(?:' + esc + '[ \\t]*:[ \\t]*)+', 'i'), '').trim();
  }
  return { body, from: prov.from || '', from_node: prov.from_node || '', by: prov.by || '', to: prov.to || '', re: prov.re || '', sig: prov.sig || '', done: prov.done === 'true', enc: prov.enc || '', post_id: prov.post_id || '', via: normalizeVia(prov.via) };
}

// Finds, never strips: an open-channel envelope (no `to:`) names its being only in the body.
export function mentionedBeing(text) {
  const m = MENTION_RE.exec(String(text ?? ''));
  return m ? m[1].toLowerCase() : null;
}

// The relay paths an agent posts through, every message through every path. Shared by the router, the mesh
// service and node-names, so this is the one definition.
//   `paths:` a list: one path per element, each a single-key map { <label>: { relay_channel, network, to } };
//     other elements are skipped.
//   no `paths:`: one unlabeled path from the agent's own { relay_channel, network, to }.
// An agent is always a map: test `Array.isArray(agent.paths)`, never `Array.isArray(agent)`.
export function agentPaths(agent) {
  if (!agent || typeof agent !== 'object') return [];
  if (!Array.isArray(agent.paths)) {
    return [{ label: '', relay_channel: agent.relay_channel, network: agent.network, to: agent.to }];
  }
  return agent.paths.map((el) => {
    if (!el || typeof el !== 'object' || Array.isArray(el)) return null;
    const label = Object.keys(el)[0];
    if (!label) return null;
    const cfg = el[label] ?? {};
    return { label, relay_channel: cfg.relay_channel, network: cfg.network, to: cfg.to };
  }).filter(Boolean);
}

// Adds this hop to the `via` trail.
const appendVia = (existing, hop) => { const e = String(existing ?? '').trim(); return e ? `${e},${hop}` : String(hop); };

// The `by:` for a sender with no name. A placeholder, not an identity: two envelopes carrying it are not
// "the same person" (spine/mesh.mjs tests for it).
export const ANON_SENDER = 'someone';
export const THINKING_STATUS = '🤔 thinking…';
const STRUCTURAL_STATUS = '🔗 relaying…';
// A shell origin has no editable message id; a synthetic `noid:N` key keeps two of its relays from sharing
// one `awaiting` slot.
const LOCAL_KEY_PREFIX = 'noid:';   // must not collide with a real bridge message id

export function createMeshRelay({
  node,                              // this spine's node_name (e.g. "kg", "do")
  send,                              // (route, text) => Promise — post into the relay channel
  surface = async () => {},          // (returnTo, text) => Promise — deliver to an origin chat
  ack = null,                        // (origin, text) => Promise — status on the origin msg; defaults to surface
  // ackWithPostId: like ack, but returns the placeholder's message id, sent as `post_id` so that the origin edits
  // it as the reply streams. Null: one-shot surfacing only.
  ackWithPostId = null,              // (origin, text) => Promise<string|null>
  runBeing = async () => '',         // (being, prompt, ctx) => Promise<string>
  beingEmoji = () => '',             // (being) => body_emoji — stamps the relayed reply (contract)
  // Whether a node name is one of ours (node_name or node_alias): a request to any of them is handled here, never
  // forwarded, and the reply is stamped with the name it was addressed as.
  isSelfNode = (n) => String(n).toLowerCase() === String(node).toLowerCase(),
  isLocalBeing = () => false,        // (being) => bool
  // The being to run for an addressed name (a handle resolves to its being). The reply is still stamped with the
  // addressed name.
  resolveLocalBeing = (name) => name,
  resolveBeingRelay = () => null,    // (being) => {being,node}|null — relay-record: re-resolve to another node
  // Streaming: a relayed reply is a live mirror, through the bridges' own edit streaming.
  //   RESPONDER: relayDispatch({being, prompt, route, from, sender, re, post_id, by, via}) edit-streams one message
  //     in the relay room, wrapped in the mesh tail. `from`: the origin chat's name, so the turn runs in that
  //     conversation, not in the transport channel; `sender`: the origin human's name, for allow_new_input's
  //     same_sender tier. Null: one-shot runBeing.
  //   ORIGIN: openOriginStream(returnTo, {by, msgId, structural}) → {update, finish}; msgId is the placeholder to
  //     edit in place; structural (a command) finishes without "✅ Done". Null: one-shot.
  relayDispatch = null,
  openOriginStream = null,
  log = () => {},
} = {}) {
  const awaiting = new Map();   // post_id or origin name → { origin, structural }, so a reply finds its way home
  let seq = 0;   // counter for synthetic post_ids
  // Origin side: relay message id → the mirror of a reply in flight; capped, cleared by the `done` frame.
  const streamingIn = new Map();
  const STREAM_CAP = 50;
  // A mirror is keyed by the reply message's own id: its opening post and every edit share it.
  const seen = new Set();       // tiny replay guard (content keys already acted on)
  const SEEN_CAP = 500;
  const mark = (k) => { seen.add(k); if (seen.size > SEEN_CAP) seen.delete(seen.values().next().value); };
  // Finalized replies, keyed like streamingIn, so a late re-delivery is inert.
  const repliesDone = new Set();
  const REPLIES_DONE_CAP = 500;
  const markReplyDone = (k) => { repliesDone.add(k); if (repliesDone.size > REPLIES_DONE_CAP) repliesDone.delete(repliesDone.values().next().value); };
  const notify = ack || surface;

  // No bound on sends here: the turn counter (stop-guard.mjs) counts every relay envelope observed as a
  // non-human turn, even one posted as the operator, and stops a runaway channel.
  async function guardedSend(route, text) {
    await send(route, text);
    return true;
  }

  // ORIGIN: relay a human's line into a relay agent's channel. The caller supplies the route (a relay agent's
  // relay_channel). `to: <being>.<node>` names the next hop; without it the channel is open: only the owner of the
  // being answers. structural: the line is a /command, not a being's prompt.
  // quiet: the conversation already has a turn in flight, so no placeholder or ack. A synthetic post_id is still
  // made: if the reply comes back on its own, it posts fresh (openOriginStream never edits a synthetic id) and it
  // cannot overwrite another relay's return route.
  async function relayOut({ being, route = null, to: explicitTo = '', body = '', origin = null, sender = '', paths = null, structural = false, quiet = false } = {}) {
    // Multipath: one placeholder, one envelope per path with the same body, return address and post_id. A failing
    // path is logged and skipped; only all failing is surfaced. The first reply home wins.
    if (Array.isArray(paths)) {
      const fromName = (origin && origin.name) || '';
      let postId = null;
      let ackSettled = false;                 // ackWithPostId ran without throwing
      const statusText = structural ? STRUCTURAL_STATUS : THINKING_STATUS;
      if (quiet) { ackSettled = true; }        // no placeholder, but the id below is still made
      else if (ackWithPostId) {
        try { const _raw = await ackWithPostId(origin, statusText); postId = typeof _raw === 'string' ? _raw : null; ackSettled = true; }
        catch { /* best-effort */ }
      } else {
        await notify(origin, statusText);
      }
      const synthPostId = postId || (ackSettled ? `${LOCAL_KEY_PREFIX}${++seq}` : '');
      const viaSeed = `${being}.${node}`;
      let anyOk = false;
      for (const p of paths) {
        if (!p?.route) continue;
        const to = String(p?.to ?? '').trim();
        try {
          const ok = await guardedSend(p.route, encodeMesh({ by: sender || ANON_SENDER, body, from: fromName, from_node: String(node), to, post_id: synthPostId, via: viaSeed }));
          if (ok) anyOk = true;
          else log(`mesh: multipath ${being} path ${p.label ?? '?'} — send paused (loop guard)`);
        } catch (e) { log(`mesh: multipath ${being} path ${p.label ?? '?'} failed: ${e?.message ?? e}`); }
      }
      if (!anyOk) { await surface(origin, `!! mesh: all paths to ${being} failed`); return false; }
      const awaitKey = synthPostId || fromName;
      if (awaitKey && origin) { origin.waitKey = awaitKey; awaiting.set(awaitKey, { origin, structural }); }
      return true;
    }
    const tgt = explicitTo || being;
    if (!route) { await surface(origin, `!! mesh: no route to ${tgt}`); return false; }
    const fromName = (origin && origin.name) || '';
    // The placeholder comes first, to get its id as post_id. It carries text: a bare emoji renders jumbo on WhatsApp.
    let postId = null;
    let ackSettled = false;                 // ackWithPostId ran without throwing
    const statusText = structural ? STRUCTURAL_STATUS : THINKING_STATUS;
    if (quiet) { ackSettled = true; }        // no placeholder, but the id below is still made
    else if (ackWithPostId) {
      try { const _raw = await ackWithPostId(origin, statusText); postId = typeof _raw === 'string' ? _raw : null; ackSettled = true; }
      catch { /* best-effort */ }
    } else {
      await notify(origin, statusText);
    }
    const synthPostId = postId || (ackSettled ? `${LOCAL_KEY_PREFIX}${++seq}` : '');
    try {
      const to = explicitTo || '';
      // `via` starts with this node's own relay agent.
      const viaSeed = `${being}.${node}`;
      const ok = await guardedSend(route, encodeMesh({ by: sender || ANON_SENDER, body, from: fromName, from_node: String(node), to, post_id: synthPostId, via: viaSeed }));
      if (!ok) { await surface(origin, `!! mesh: too many sends to ${tgt}'s channel — paused (loop guard)`); return false; }
    }
    catch (e) { await surface(origin, `!! mesh relay to ${tgt} failed: ${e?.message ?? e}`); return false; }
    // `awaiting` is keyed by post_id, so concurrent relays from one chat keep separate routes; the origin name when
    // there is none.
    const awaitKey = synthPostId || fromName;
    if (awaitKey && origin) { origin.waitKey = awaitKey; awaiting.set(awaitKey, { origin, structural }); }
    return true;
  }

  // INBOUND: any observed message. True: it was mesh traffic, consumed here.
  async function onRoomMessage({ route, text, msgId = null } = {}) {
    const prov = parseMesh(text);
    if (!prov) return false;                       // ordinary message — not ours

    // A reply (`re:`): mirrored at the origin onto the placeholder, found by the return address and `awaiting`.
    // Limitation: it arrives only if the origin node sees the room the reply lands in; replies are not forwarded
    // back along a chain.
    if (prov.re) {
      const dotIdx = prov.re.lastIndexOf('.');
      const reChatId = dotIdx >= 0 ? prov.re.slice(0, dotIdx) : prov.re;
      // By post_id first (unique per request), else by return address; delete only the entry that matched.
      const backKey = (prov.post_id && awaiting.has(prov.post_id)) ? prov.post_id
        : awaiting.has(reChatId) ? reChatId
        : awaiting.has(prov.re) ? prov.re : null;
      const entry = backKey != null ? awaiting.get(backKey) : undefined;
      const back = entry?.origin;
      const key = msgId != null ? `x:${String(msgId)}` : null;
      log(`mesh: reply re:${prov.re} msgId:${msgId ?? '-'} back:${back ? 'yes' : 'NO'} tracked:${key != null && streamingIn.has(key) ? 'yes' : 'no'}`);

      if (key != null) {
        if (repliesDone.has(key)) return true;       // finalized: a late re-delivery is inert
        let s = streamingIn.get(key);
        if (!s && back && openOriginStream) {
          // A synthetic post_id is no real message id: pass null, so no bridge edits an id that does not exist.
          const isSynthPost = typeof prov.post_id === 'string' && prov.post_id.startsWith(LOCAL_KEY_PREFIX);
          const handle = openOriginStream(back, { by: prov.by, msgId: isSynthPost ? null : (prov.post_id || null), structural: !!entry?.structural });
          if (handle) {
            s = { handle }; awaiting.delete(backKey);
            streamingIn.set(key, s);
            if (streamingIn.size > STREAM_CAP) { const k = streamingIn.keys().next().value; streamingIn.delete(k); }
          }
        }
        if (s) {
          if (prov.done) { streamingIn.delete(key); markReplyDone(key); await s.handle.finish?.(prov.body); }
          else await s.handle.update?.(prov.body);
          return true;
        }
      }

      // No stream primitive / no mirror could open: the ORIGIN surfaces once (done frame).
      if (back) { awaiting.delete(backKey); await surface(back, prov.body, { by: prov.by }); return true; }
      log(`mesh: reply re:${prov.re} not awaited here`);
      return true;                                   // consume either way: never re-relay
    }

    // A request. `to` decides who answers:
    //   "being.node": this node, if the node is ours and the being is local or relayed onward
    //   "node": this node, if ours; the being from the @mention
    //   absent: open channel, only the being's owner answers
    // The return address is built first, so "no being here" carries it.
    const reAddress = prov.from && prov.from_node ? `${prov.from}.${prov.from_node}` : prov.from;
    const toParts = (prov.to || '').split('.');
    // addressedInBody: the being was read from the body, the only case where this node takes a handle off the prompt.
    let being, target, addressedInBody = false;
    if (prov.to && toParts.length >= 2) {
      being = toParts[0].toLowerCase();
      target = toParts[toParts.length - 1].toLowerCase();
    } else {
      being = mentionedBeing(prov.body);
      addressedInBody = true;
      target = (prov.to || '').toLowerCase();
    }
    if (!being) {
      // No node can answer an envelope naming nobody: consumed and logged, not posted, since every node in the channel
      // would post the same complaint.
      log(`mesh: envelope from ${prov.from || '?'}${prov.from_node ? `.${prov.from_node}` : ''} names no being (to:${JSON.stringify(prov.to || '')}) — no node can answer it; dropped`);
      return true;
    }
    // The name we were addressed as (ours, per the check below; else node_name): the reply is stamped with it.
    const asNode = target || String(node).toLowerCase();
    if (target) {
      // A node that is not ours: consumed. An envelope travels only through a relay agent's channel, hop by hop.
      if (!isSelfNode(target)) return true;
      // `being` configured here as a relay to another node: re-address and forward into its own channel. Each hop
      // forwards one step, so chains can be any length.
      const _rec = await resolveBeingRelay(being);
      if (_rec) {
        // A multipath record is a list: forward into every one.
        const recs = (Array.isArray(_rec) ? _rec : [_rec]).filter(Boolean);
        for (const rec of recs) {
          const dest = rec.route;                            // the relay agent's own channel
          if (dest) {
            log(`mesh: relay-record ${being}.${node} → ${rec.being}.${rec.node}`);
            await guardedSend(dest, encodeMesh({ from: prov.from, from_node: prov.from_node, by: prov.by, to: `${rec.being}.${rec.node}`, re: prov.re, post_id: prov.post_id, body: prov.body, via: appendVia(prov.via, `${being}.${asNode}`) }));
          }
        }
        return true;
      }
      if (!isLocalBeing(being)) {
        await guardedSend(route, encodeMesh({ by: `${being}.${asNode}`, body: `no ${being}.${asNode} here`, re: reAddress, via: prov.via }));
        return true;
      }
    } else if (!isLocalBeing(being)) {
      return true;
    }

    const key = `${being}${prov.from}${prov.body}`;
    if (seen.has(key)) { log(`mesh: replay dropped for ${being}`); return true; }
    mark(key);

    const runB = resolveLocalBeing(being);
    // The body is not rewritten: the origin takes its own handle off before sending, and a mention mid-sentence is
    // content. The exception is an open channel (or `to: <node>`): there the handle is the only routing, so the
    // origin keeps it and this node takes off the exact token it matched, with the same anchored stripper.
    const prompt = (addressedInBody ? withoutAddress(prov.body, being) : prov.body).trim();
    // Edit-stream the reply into the relay room as one message in the mesh tail; the bridge hides our own edits here,
    // and the origin mirrors them. Not awaited: the turn runs on its own.
    if (relayDispatch) {
      // `from` and `sender` come off the tail unchanged at every hop. `sender` matters because the turn's synthetic
      // event has no senderId, and same_sender would otherwise take every relayed line as one person's.
      relayDispatch({ being: runB, prompt, route, from: prov.from, sender: prov.by, re: reAddress, post_id: prov.post_id, by: `${being}.${asNode}`, via: prov.via })
        .catch((e) => log(`mesh: relayDispatch ${runB} failed: ${e?.message ?? e}`));
      return true;
    }
    // No relayDispatch: one-shot.
    let reply;
    try { reply = await runBeing(runB, prompt, { from: prov.from, by: prov.by }); }
    catch (e) { reply = `(${runB}.${node} error: ${e?.message ?? e})`; }
    if (reply == null || String(reply).trim() === '') reply = '…';
    const _stamp = beingEmoji(runB);
    const _fbBody = String(reply).trim() || '…';
    await guardedSend(route, encodeMesh({ by: `${being}.${asNode}`, body: _stamp ? `${_stamp} ${_fbBody}` : _fbBody, re: reAddress, post_id: prov.post_id, via: prov.via, done: true }));
    return true;
  }

  // ORIGIN: an edit of a tracked reply, mirrored onto the placeholder; `done` finalizes it. True: tracked, so the
  // caller skips its normal edit handling. The responder never sees its own streaming edits (the bridge drops them).
  async function onRoomMessageEdit({ msgId, text } = {}) {
    const key = msgId != null ? `x:${String(msgId)}` : null;
    const s = key != null ? streamingIn.get(key) : null;
    if (!s) return false;                          // not a tracked relay reply
    const prov = parseMesh(text);
    if (!prov) return true;                        // tracked but unparseable: consume, do not mirror garbage
    if (prov.done) { streamingIn.delete(key); markReplyDone(key); await s.handle.finish?.(prov.body); }
    else await s.handle.update?.(prov.body);
    return true;
  }

  return { relayOut, onRoomMessage, onRoomMessageEdit, awaiting };
}
