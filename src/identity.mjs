// identity.mjs — one canonical user key for any surface's sender id (canonicalUserId): the digits left once the scheme,
// @server, :deviceId and _N suffix are dropped. A lid and a phone number stay two different keys.
// deviceId, isAuthorizedUser and sameUser have no caller in the node; who may address or command it is decided in
// src/spine/router.mjs and commands.mjs.

/**
 * Canonicalize any surface identity to a stable, device- and group-independent
 * user key (digits only). Returns null for an unusable input.
 *
 * Strips, in order: a `wa:`/`tg:` scheme prefix, the `@server` part, the
 * `:deviceId` segment, and the group-participant `_N` suffix.
 *
 *   '10000000000012:45@lid'        -> '10000000000012'
 *   '10000000000012_1'             -> '10000000000012'   (group sender-key form)
 *   'wa:15550100001@s.whatsapp.net'-> '15550100001'
 *   '15550100001:42@s.whatsapp.net'-> '15550100001'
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

/**
 * The device/source segment — informational only (never a permission input).
 * Primary device is '0' (no explicit segment).
 *
 *   '10000000000012:45@lid' -> '45'
 *   '10000000000012@lid'    -> '0'
 */
export function deviceId(jid) {
  if (jid == null) return '0';
  const user = String(jid).replace(/^(wa|tg|xmpp):/i, '').split('@')[0];
  return user.includes(':') ? user.split(':')[1] : '0';
}

/**
 * Layer B check: may this sender run COMMANDS?
 *
 * True iff the sender's canonical id matches the canonical id of any entry in
 * allowedUsers. Canonicalizing both sides means the allowlist can hold lid or
 * phone form, with or without device/suffix decoration, and any device of the
 * same user is recognised.
 *
 * @param {string} jid                  the sender's native id (any surface form)
 * @param {string[]} allowedUsers       allow-list (canonical ids; lid and/or phone)
 * @returns {boolean}
 */
export function isAuthorizedUser(jid, allowedUsers = []) {
  const me = canonicalUserId(jid);
  if (!me) return false;
  const list = Array.isArray(allowedUsers) ? allowedUsers : [];
  for (const u of list) {
    if (canonicalUserId(u) === me) return true;
  }
  return false;
}

/**
 * Whether two identities are the SAME human, regardless of group, device, or
 * lid-vs-phone *form* — true only when both canonicalize to the same number.
 * (Cross-form equivalence — a user's lid vs their phone — is NOT inferred here;
 * that needs the lid↔phone mapping and is the resolver's job, not this pure
 * comparison.)
 */
export function sameUser(a, b) {
  const ca = canonicalUserId(a);
  return !!ca && ca === canonicalUserId(b);
}
