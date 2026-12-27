// Input routing for the browser extension (extension/src/tab/App.jsx); the node does not use it. Pure: decides
// what the caller should do with a parsed input, given the room's local and peer sessions.
//
//   { kind: 'command', cmd, rest }                            a slash command
//   { kind: 'turn', recipients, payload, broadcast }          run a turn for each recipient
//   { kind: 'auto-open', brainName, payload, originalToken }  @-mention of a non-CDP brain with no session yet
//   { kind: 'peer-mention', target, toNode, body }            exactly one peer node has that session
//   { kind: 'mesh-foreign', target, name, node, body }        @name.node on another node
//   { kind: 'persona', name?, body }                          the node's default brain
//   { kind: 'meta', name?, body }                             any other being (silent, tool-driven)
//   { kind: 'error', message }
//   { kind: 'empty' }                                         plain text, no sessions
//   { kind: 'idle' }                                          plain text, no /use: no brain is called

import { parseMeshAddress, sameMeshNode } from './mesh/names.mjs';

/**
 * @typedef {object} LocalSession
 * @property {string} brainName  e.g. 'codex', 'chatgpt-cdp'
 *
 * @typedef {object} PeerSession
 * @property {string} name
 * @property {string} brain
 *
 * @typedef {object} Brain
 * @property {string} name
 * @property {RegExp} [urlMatch]  present iff a CDP brain
 *
 * @typedef {object} RoomCtx
 * @property {Map<string, LocalSession>} sessions
 * @property {Map<string, PeerSession[]>} peerSessions  by nodeId
 * @property {(name: string) => Brain | null | undefined} brainForName
 * @property {(name: string) => string} canonicalBrainName
 * @property {string[]} [activeSessions]  where plain text goes (/use)
 * @property {Map<string, SiblingEntry>} [siblings]  persona and sibling registry; without it egpt/e → persona, me/wren → meta
 *
 * @typedef {object} SiblingEntry
 * @property {'persona'|'sibling'} kind
 * @property {string[]} [aliases]
 */

// A being by name, then by alias. → { name, entry } or null.
function resolveSibling(lower, siblings) {
  if (!siblings || siblings.size === 0) return null;
  if (siblings.has(lower)) return { name: lower, entry: siblings.get(lower) };
  for (const [name, entry] of siblings) {
    if (entry.aliases?.some(a => String(a).toLowerCase() === lower)) {
      return { name, entry };
    }
  }
  return null;
}

/**
 * @param {{type: string, cmd?: string, rest?: string, target?: string, body?: string}} parsed
 * @param {string} fullText  the original input, the broadcast payload
 * @param {RoomCtx} ctx
 * @returns {object} a decision the caller acts on
 */
export function resolveRoute(parsed, fullText, ctx) {
  if (parsed.type === 'command') {
    return { kind: 'command', cmd: parsed.cmd, rest: parsed.rest ?? '' };
  }

  // forceTarget sends the raw message to a named being: no @-text is injected, and each being decides itself
  // whether to answer.
  if (ctx?.forceTarget) {
    const t = String(ctx.forceTarget).toLowerCase();
    const personaName = String(ctx.personaName ?? '').toLowerCase();
    const body = fullText || '?';
    return t === personaName
      ? { kind: 'persona', body }
      : { kind: 'meta', name: ctx.forceTarget, body };
  }

  if (parsed.type === 'mention') {
    const token = parsed.target;
    const body = parsed.body || '?';

    // Persona and sibling routing. A target qualified with another node's name leaves; with our own it is local.
    const rawLower = token.toLowerCase();
    const meshAddress = parseMeshAddress(rawLower);
    const localQualifiedTarget = !!(meshAddress?.qualified && ctx?.nodeName &&
      sameMeshNode(meshAddress.node, ctx.nodeName));
    if (meshAddress?.qualified && ctx?.nodeName && !localQualifiedTarget) {
      return {
        kind: 'mesh-foreign',
        target: meshAddress.fqid,
        name: meshAddress.name,
        node: meshAddress.node,
        body,
      };
    }
    const routeToken = localQualifiedTarget ? meshAddress.name : token;
    const routeLower = localQualifiedTarget ? meshAddress.name : rawLower;
    // @me is a pronoun for ctx.mainEngineer, resolved before the registry lookup.
    const lower = (routeLower === 'me' && ctx.mainEngineer)
      ? String(ctx.mainEngineer).toLowerCase()
      : routeLower;
    const sib = resolveSibling(lower, ctx.siblings);
    if (sib) {
      // Only the being ctx.personaName names is the persona; the rest are meta. No implicit 'e' when it is unset,
      // which would anoint the wrong being on a node whose persona key differs.
      const personaName = String(ctx.personaName ?? '').toLowerCase();
      const kind = sib.name.toLowerCase() === personaName ? 'persona' : 'meta';
      return { kind, body, name: sib.name };
    }
    if (!ctx.siblings || ctx.siblings.size === 0) {
      if (lower === 'egpt' || lower === 'e') return { kind: 'persona', body };
      if (lower === 'me' || lower === 'wren') return { kind: 'meta', body };
    }

    // 1. A local session name.
    if (ctx.sessions.has(routeToken)) {
      return { kind: 'turn', recipients: [routeToken], payload: body, broadcast: false };
    }

    // 2. A brain alias.
    const brain = ctx.brainForName(routeToken);
    if (brain) {
      const brainCanonical = ctx.canonicalBrainName(routeToken);

      if (!brain.urlMatch) {
        // Not CDP: open a fresh session.
        return {
          kind: 'auto-open', brainName: brainCanonical, payload: body,
          originalToken: routeToken,
        };
      }

      // CDP: needs an existing session.
      const matches = [];
      for (const [name, s] of ctx.sessions) {
        if (ctx.canonicalBrainName(s.brainName) === brainCanonical) matches.push(name);
      }
      if (matches.length === 1) {
        return { kind: 'turn', recipients: [matches[0]], payload: body, broadcast: false };
      }
      if (matches.length > 1) {
        return {
          kind: 'error',
          message: `@${routeToken} is ambiguous; address one of: ${matches.join(', ')}`,
        };
      }
      return {
        kind: 'error',
        message: `no ${routeToken} session; /open ${routeToken} [name]`,
      };
    }

    // A bare @name that is a being on exactly one other known node is relayed there.
    if (meshAddress && !meshAddress.qualified && ctx?.meshNodes) {
      const peers = [];
      for (const [peerNode, info] of Object.entries(ctx.meshNodes)) {
        if (ctx.nodeName && sameMeshNode(peerNode, ctx.nodeName)) continue;
        if ((info?.beings ?? []).some(b => String(b).toLowerCase() === meshAddress.name)) {
          peers.push(String(peerNode).toLowerCase());
        }
      }
      if (peers.length === 1) {
        return { kind: 'mesh-foreign', target: `${meshAddress.name}.${peers[0]}`, name: meshAddress.name, node: peers[0], body };
      }
      if (peers.length > 1) {
        return { kind: 'error', message: `@${meshAddress.name} is on multiple nodes (${peers.join(', ')}) — qualify it, e.g. @${meshAddress.name}.${peers[0]}` };
      }
    }

    if (localQualifiedTarget) {
      return {
        kind: 'error',
        message: `@${meshAddress.fqid} targets this node, but no local participant @${routeToken} has joined the room - /sessions to see who's here`,
      };
    }

    // 3. A peer's session.
    const peerMatches = [];
    for (const [nodeId, sessions] of ctx.peerSessions) {
      if (sessions.some(s => s.name === routeToken)) peerMatches.push(nodeId);
    }
    if (peerMatches.length === 1) {
      return { kind: 'peer-mention', target: routeToken, toNode: peerMatches[0], body };
    }
    if (peerMatches.length > 1) {
      return {
        kind: 'error',
        message: `@${routeToken} is ambiguous across peers: ${peerMatches.join(', ')}`,
      };
    }

    // 4. No match. No /open hint: the user may have misremembered a session name.
    return {
      kind: 'error',
      message: `no participant @${routeToken} has joined the room — /sessions to see who's here`,
    };
  }

  if (ctx.sessions.size === 0) return { kind: 'empty' };
  // Plain text reaches a brain only after /use.
  const active = (ctx.activeSessions ?? [])
    .filter(name => ctx.sessions.has(name));
  if (active.length > 0) {
    return {
      kind: 'turn',
      recipients: active,
      payload: fullText,
      broadcast: active.length > 1,
    };
  }
  return { kind: 'idle' };
}

/**
 * The one-hop mirrors of a broadcast's replies: between CDP brains only, never to the author.
 *
 * @param {Array<{author: string, text: string}>} replies
 * @param {string[]} recipients
 * @param {Map<string, LocalSession>} sessions
 * @param {(name: string) => Brain | null | undefined} brainForName
 * @returns {Array<{to: string, message: string}>}
 */
export function planMirrors(replies, recipients, sessions, brainForName) {
  const cdpRecipients = recipients.filter(
    r => brainForName(sessions.get(r)?.brainName)?.urlMatch,
  );
  if (cdpRecipients.length <= 1 || replies.length === 0) return [];

  const out = [];
  for (const { author, text } of replies) {
    if (!brainForName(sessions.get(author)?.brainName)?.urlMatch) continue;
    for (const other of cdpRecipients) {
      if (other === author) continue;
      out.push({ to: other, message: `[${author}]: ${text}` });
    }
  }
  return out;
}
