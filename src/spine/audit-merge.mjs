// audit-merge.mjs — one audit message per command across two co-account nodes (cfg.node_role). The primary posts at
// once, without reading; the secondary waits, looks for the marker in log_to_group's recent messages and appends its
// line to that message, else posts its own. The marker comes from ev.msgHash, the same on both nodes (msgId is not).
// Best-effort: a failed read or edit degrades to a plain post and never throws; a tight race may leave two lines.

export const AUDIT_STAGGER_MS = 1500;   // the secondary's read-back delay

// null without a key: the caller posts plainly. ⟦…⟧ survives the post → htmlToMarkdown read-back.
export function auditMarker(key) {
  const h = String(key ?? '').trim();
  return h ? `⟦${h.slice(0, 10)}⟧` : null;
}

// Anything else is a single-node deployment.
function roleOf(role) {
  const r = String(role ?? '').trim().toLowerCase();
  return r === 'primary' || r === 'secondary' ? r : null;
}

/**
 * Post or edit the audit line.
 * @param {object}   o
 * @param {string}   o.role        cfg.node_role: 'primary' | 'secondary' | anything else
 * @param {string}   o.nodeLabel   cfg.node_name
 * @param {string}   o.text        the audit line, metadata only
 * @param {string}   o.key         ev.msgHash
 * @param {(t:string)=>Promise} o.post        a single post, truthy when it landed
 * @param {()=>Promise<{id,text}[]>} [o.readRecent]  log_to_group's recent messages, as markdown
 * @param {(id:string,t:string)=>Promise<boolean>} [o.edit]
 * @param {(ms:number)=>Promise} [o.delay]
 * @returns the post/edit result
 */
export async function mergeAudit({
  role, nodeLabel, text, key,
  post, readRecent = null, edit = null,
  delay = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const r = roleOf(role);
  const marker = auditMarker(key);
  // Single node or no shared key: no label, no marker.
  if (!r || !marker) return post(text);

  const seg = `${nodeLabel}: ${text}`;
  const line = `${seg} ${marker}`;
  if (r === 'primary') return post(line);

  if (typeof readRecent !== 'function' || typeof edit !== 'function') return post(line);
  try {
    await delay(AUDIT_STAGGER_MS);
    const recent = await readRecent();
    const hit = (Array.isArray(recent) ? recent : []).find(
      (m) => m && m.id != null && typeof m.text === 'string' && m.text.includes(marker),
    );
    if (hit) {
      if (await edit(hit.id, `${hit.text}\n${seg}`)) return true;
      // A refused edit falls through to a plain post.
    }
  } catch { /* best-effort: a failed read/edit never loses the audit and never throws */ }
  return post(line);
}
