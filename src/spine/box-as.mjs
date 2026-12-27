// box-as.mjs — a boxed being takes on another conversation's identity for its whole session, set on its agent entry in
// conversations.yaml:  agents: { ed: { box_as: <conversation folder> } }
// Its box launches with the target's uid, folder (read-write, real path), allowed_paths grants and .ssh
// (docker/egpt-box -AsFolder); cwd, transcript, logs, media, directives and thread store stay the being's own. No
// command goes through the spine, so there is no per-command audit: one line at launch (boxAsAudit).
// The path always comes from config: one registered conversation folder, all residents boxed, not its own. Linux only.
// A refusal never falls back to anything wider.
import { relative, resolve, isAbsolute, sep, posix } from 'node:path';

// The allowed_paths key forms (msys /c/.. → C:/..). posix.normalize, never path.resolve: same answer on every OS.
export function normalizeBoxPath(p) {
  let s = String(p ?? '').trim();
  const m = s.match(/^\/([a-zA-Z])\/(.*)$/);
  if (m) s = `${m[1].toUpperCase()}:/${m[2]}`;
  s = s.replaceAll(String.fromCharCode(92), '/');
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) s = posix.normalize(s);
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

/** → `{ path }`, `{ reason }` when set but unusable, or null when off. */
export function parseBoxAs(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return { reason: 'box_as must be one conversation folder path, not a list or a map' };
  const path = normalizeBoxPath(value);
  if (!(path.startsWith('/') || /^[A-Za-z]:\//.test(path))) return { reason: `box_as ${JSON.stringify(value)} is not an absolute path` };
  if (path.split('/').includes('..')) return { reason: `box_as ${JSON.stringify(value)} contains ..` };
  return { path };
}

/** Folder → conversation address (`surface/slug`, `room/<slug>`, `agent/<name>`), or null. */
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
 * This launch's borrowed identity.
 * @param {object} o
 * @param {*} o.value  the being's box_as, raw
 * @param {string} o.selfFolder  its own conversation folder
 * @param {(folder: string) => Promise<{ folder: string, writable?: string[], readOnly?: string[], readMounts?: object[] }>} o.targetOf  the target's launch parameters; throws with the reason when it is no boxed conversation
 * @returns {Promise<{ folder: string, writable: string[], readOnly: string[], readMounts: object[] }|null>} null: runs as itself (the reason is logged)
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

// The audit line of a launch.
export const boxAsAudit = ({ being, surface, chatId, folder }) => `box_as: ${being} (${surface}/${chatId}) launches its box as ${folder}`;
