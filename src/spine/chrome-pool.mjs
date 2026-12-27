// chrome-pool.mjs — launch admission for the per-profile Chrome pool and the browser-group lookup. Pure (no fs, net,
// clock or OS): the caller measures and passes numbers in.

import { basename } from 'node:path';
import { sanitizeSlug } from '../sanitize.mjs';

export const MB = 1024 * 1024;

// The largest working set of the running managed Chromes, else the floor. Unreadable samples are dropped.
export function estimateChromeBytes({ runningRssBytes = [], floorBytes = 0 } = {}) {
  const measured = runningRssBytes.filter((n) => Number.isFinite(n) && n > 0);
  return measured.length ? Math.max(...measured) : floorBytes;
}

// One more Chrome: 'launch' if the margin stays free (>=), else 'evict' the idlest (caller retries), else 'decline'
// (the caller launches anyway: a browser is never denied). The brain Chrome is not in the managed set.
export function admitLaunch({ availableBytes, estimateBytes, marginBytes, canEvict = false } = {}) {
  const projectedFree = Number(availableBytes) - Number(estimateBytes);
  const margin = Number(marginBytes);
  const toMb = (b) => Math.round(Number(b) / MB);
  if (projectedFree >= margin) {
    return { ok: true, action: 'launch', reason: `fits: ~${toMb(projectedFree)} MB would remain free, >= the ${toMb(margin)} MB margin` };
  }
  if (canEvict) {
    return { ok: false, action: 'evict', reason: `only ~${toMb(projectedFree)} MB would remain (< ${toMb(margin)} MB margin) — evict the idlest managed Chrome and retry` };
  }
  return { ok: false, action: 'decline', reason: `only ~${toMb(projectedFree)} MB would remain (< ${toMb(margin)} MB margin) and no idle managed Chrome to evict` };
}

// Group name = profile dir name; an unlisted chat is `shared`.
export const BRAIN_GROUP = 'brain';
export const SHARED_GROUP = 'shared';

// One safe path segment.
export const isSafeGroupName = (g) => typeof g === 'string' && g !== '' && sanitizeSlug(g) === g;

// A conversation's registry entry + config/browsers.yaml `groups:` → { key, name, group } for ensureChrome.
//   key: basename of conversation_path, else slug. name: key minus a `-yymmddhhmm` stamp some slugs carry.
//   group: the one listing the name, else the parent's (a /split), else `shared`. Listed twice, or an unsafe group
//   name → group null plus `why`: never a silent pick.
export function chromeConversationOf(entry = {}, groups = {}, parentOf = () => null, hops = 8) {
  const path = String(entry?.conversation_path ?? '').replace(/\\/g, '/');
  const key = (path ? basename(path) : '') || entry?.slug || '';
  const name = key.replace(/-\d{10}$/, '');
  const hits = Object.entries(groups ?? {})
    .filter(([, members]) => name && [].concat(members ?? []).some((m) => sanitizeSlug(m) === name))
    .map(([g]) => g);
  if (hits.length > 1) return { key, name, group: null, why: `"${name}" is listed in browser groups ${hits.join(', ')}` };
  const parent = !hits.length && hops > 0 ? parentOf(entry) : null;
  if (parent) return { ...chromeConversationOf(parent, groups, parentOf, hops - 1), key, name };
  const group = hits[0] ?? SHARED_GROUP;
  if (!isSafeGroupName(group)) return { key, name, group: null, why: `browser group "${group}" is not a safe profile dir name` };
  return { key, name, group };
}
