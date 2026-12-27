// identity.mjs — one canonical user key for any surface's sender id: the digits left once scheme, @server,
// :deviceId and _N suffix are dropped. A lid and a phone number stay two different keys.
// deviceId, isAuthorizedUser and sameUser have no caller in the node: who may address or command it is
// decided in src/spine/router.mjs and commands.mjs.

/**
 * Device- and group-independent user key (digits only), or null.
 *   '10000000000012:45@lid' -> '10000000000012'    'wa:15550100001@s.whatsapp.net' -> '15550100001'
 */
export function canonicalUserId(jid) {
  if (jid == null) return null;
  let s = String(jid).trim();
  if (!s) return null;
  s = s.replace(/^(wa|tg|xmpp):/i, '');   // optional surface scheme
  s = s.split('@')[0];                    // drop @server
  s = s.split(':')[0];                    // drop :deviceId
  s = s.split('_')[0];                    // drop group-participant _N suffix
  const digits = s.replace(/[^0-9]/g, '');
  return digits || null;
}

// The device segment of a sender id; the primary device is '0'. Informational, never a permission input.
export function deviceId(jid) {
  if (jid == null) return '0';
  const user = String(jid).replace(/^(wa|tg|xmpp):/i, '').split('@')[0];
  return user.includes(':') ? user.split(':')[1] : '0';
}

// Does the sender's canonical id match any entry of allowedUsers (any lid or phone form)?
export function isAuthorizedUser(jid, allowedUsers = []) {
  const me = canonicalUserId(jid);
  if (!me) return false;
  const list = Array.isArray(allowedUsers) ? allowedUsers : [];
  for (const u of list) {
    if (canonicalUserId(u) === me) return true;
  }
  return false;
}

// Both canonicalize to the same number. A user's lid and phone are not equated (that needs a mapping).
export function sameUser(a, b) {
  const ca = canonicalUserId(a);
  return !!ca && ca === canonicalUserId(b);
}
