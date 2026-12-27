// permission-levels.mjs — parses config/permissions/<level>.md, the file a being's `access_level` points at (set by
// /agents <handle>|all access_level <level>). Read on every turn, so an edit applies at once.
// Format: the first non-blank line is exactly `dangerously_skip_permissions: true|false`; every `- ToolName` bullet
// after it is a tool grant; anything else is ignored.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const PERMISSIONS_DIR = fileURLToPath(new URL('../../config/permissions/', import.meta.url));

// The level names. The order shows in /agents usage text. A new level is a file in config/permissions/ and a name here.
export const ACCESS_LEVELS = Object.freeze(['regular', 'all', 'sandbox', 'reader']);

export function isAccessLevel(level) { return ACCESS_LEVELS.includes(level); }

// 'reader' is held to its own conversation folder; brainpool applies what reader.md cannot say.
export function isDeskOnly(level) { return level === 'reader'; }

// → { dangerouslySkipPermissions, allowedTools }, or null without the required first line.
export function parsePermissionsDoc(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let dangerouslySkipPermissions = null;
  const allowedTools = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (dangerouslySkipPermissions === null) {
      const m = /^dangerously_skip_permissions:\s*(true|false)\s*$/i.exec(line);
      if (!m) return null;
      dangerouslySkipPermissions = m[1].toLowerCase() === 'true';
      continue;
    }
    const bullet = /^-\s*(\S+)/.exec(line);
    if (bullet) allowedTools.push(bullet[1]);
  }
  if (dangerouslySkipPermissions === null) return null;
  return { dangerouslySkipPermissions, allowedTools };
}

// Null for an unknown level or a missing or unparseable file.
export function loadPermissionLevel(level, { dir = PERMISSIONS_DIR, exists = existsSync, readFile = readFileSync } = {}) {
  // 'sandbox' grants what 'all' does; brainpool forces `sandboxed: true` for it.
  if (!isAccessLevel(level)) return null;
  const p = join(dir, `${level}.md`);
  if (!exists(p)) return null;
  let text;
  try { text = readFile(p, 'utf8'); } catch { return null; }
  return parsePermissionsDoc(text);
}
