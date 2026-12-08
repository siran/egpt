// src/spine/box-as.mjs — BOX AS (operator 2026-12-08, replaces box sudo, builds on #130 by Leo): a boxed being B
// takes on ANOTHER conversation A's identity for its whole session. Config, on B's agent entry in
// conversations.yaml:
//
//     agents: { ed: { box_as: /home/egpt/.egpt/conversations/telegram/team-room } }
//
// B's box then launches with A's uid, A's folder mounted read-write at its real path, A's own allowed_paths grants
// and A's .ssh usable (docker/egpt-box -AsFolder). B's conversation stays B's: the cwd, transcript, logs, media,
// directives and its thread store are B's own folders, mounted in the same box. No command goes through the
// spine, so there is no per-command audit and no limit: one line when the box launches (boxAsAudit).
//
// THE PATH ALWAYS COMES FROM CONFIG. It must be ONE path (not a list), a registered conversation folder whose
// residents all resolve boxed (boot.mjs boxAsTargetFor), and not B's own folder. Linux only; elsewhere the
// setting is ignored with a log line and the being runs as itself. A refusal never falls back to anything wider.
import { relative, resolve, isAbsolute, sep, posix } from 'node:path';

// The allowed_paths key forms: msys `/c/..` -> `C:/..`, trimmed, forward slashes, no trailing separator. posix.normalize,
// never path.resolve, so the answer is the same on every OS.
export function normalizeBoxPath(p) {
  let s = String(p ?? '').trim();
  const m = s.match(/^\/([a-zA-Z])\/(.*)$/);
  if (m) s = `${m[1].toUpperCase()}:/${m[2]}`;
  s = s.replaceAll(String.fromCharCode(92), '/');
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) s = posix.normalize(s);
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

/** The configured box_as value as a normalised path: `{ path }`, `{ reason }` when it is set but unusable, or null when off. */
export function parseBoxAs(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return { reason: 'box_as must be one conversation folder path, not a list or a map' };
  const path = normalizeBoxPath(value);
  if (!(path.startsWith('/') || /^[A-Za-z]:\//.test(path))) return { reason: `box_as ${JSON.stringify(value)} is not an absolute path` };
  if (path.split('/').includes('..')) return { reason: `box_as ${JSON.stringify(value)} contains ..` };
  return { path };
}

/** Folder -> conversation address (`surface/slug`, `room/<slug>`, `agent/<name>`) by the three roots slugDir/Room use; null if outside them. */
export function entityOfFolder(folder, { conversationsRoot, roomsRoot, agentsRoot }) {
  const under = (root) => {
    const rel = relative(resolve(root), resolve(folder));
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep) : null;
  };
  let parts = under(conversationsRoot);
  if (parts?.length === 2) return `${parts[0]}/${parts[1]}`;
  parts = under(roomsRoot);
  if (parts?.length === 1) return `room/${parts[0]}`;
  parts = under(agentsRoot);
  if (parts?.length === 1) return `agent/${parts[0]}`;
  return null;
}

/**
 * Decide this launch's borrowed identity.
 * @param {object} o
 * @param {*} o.value  the being's box_as, raw from conversations.yaml
 * @param {string} o.selfFolder  B's own conversation folder
 * @param {(folder: string) => Promise<{ folder: string, writable?: string[], readOnly?: string[], readMounts?: object[] }>} o.targetOf  A's launch parameters (boot.mjs boxAsTargetFor); THROWS with the reason when A is no boxed conversation
 * @param {string} [o.platform]
 * @param {(line: string) => void} [o.onLog]
 * @returns {Promise<{ folder: string, writable: string[], readOnly: string[], readMounts: object[] }|null>} null: runs as itself (off, refused or ignored; the reason is logged)
 */
export async function resolveBoxAs({ value, selfFolder, targetOf, platform = process.platform, onLog = () => {} }) {
  const parsed = parseBoxAs(value);
  if (!parsed) return null;
  const refuse = (why) => { onLog(`box_as: REFUSED (${why}); the being runs as itself`); return null; };
  if (platform !== 'linux') { onLog(`box_as: ignored - Linux only (platform=${platform})`); return null; }
  if (parsed.reason) return refuse(parsed.reason);
  if (parsed.path === normalizeBoxPath(selfFolder)) return refuse('box_as names the being\'s own conversation');
  let t;
  try { t = await targetOf(parsed.path); } catch (e) { return refuse(String(e?.message ?? e)); }
  if (normalizeBoxPath(t.folder) !== parsed.path) return refuse('the target folder does not match the configured path');
  return { folder: parsed.path, writable: t.writable ?? [], readOnly: t.readOnly ?? [], readMounts: t.readMounts ?? [] };
}

// The one audit line of a launch: who, where, as whom. No command exists to name.
export const boxAsAudit = ({ being, surface, chatId, folder }) => `box_as: ${being} (${surface}/${chatId}) launches its box as ${folder}`;
