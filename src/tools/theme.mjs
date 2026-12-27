// Terminal color themes: themes/<name>.json, overridden by ~/.egpt/themes/<name>.json, chosen by
// "theme" in ~/.egpt/config.json. Missing keys fall back to DEFAULTS.

import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EGPT_HOME } from '../egpt-home.mjs';   // profile-aware: EGPT_HOME selects the node

export const THEMES_DIR      = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'themes');
export const USER_THEMES_DIR = join(EGPT_HOME, 'themes');

export const DEFAULTS = {
  authorYou:       'cyanBright',
  authorSystem:    'magentaBright',
  authorBrain:     'greenBright',
  meta:            'cyanBright',      // timestamps, (thinking…), ╌╌╌ separator
  systemBody:      'cyan',            // egpt system message body text
  helpSeparator:   'cyanBright',      // ── ROOM ── dividers
  helpCommand:     'yellowBright',    // /command names
  helpDash:        'cyanBright',      // ' — ' between command and description
  helpDescription: 'white',           // description text
  helpIndent:      'blueBright',      // indented continuation lines
  statusBrand:     'cyanBright',      // '🧠 egpt' in status bar
  statusFile:      'blueBright',      // filename in status bar
  statusSessions:  'cyanBright',      // session list in status bar
  streamingStats:  'blueBright',      // char count / elapsed / hidden lines
  spinnerLabel:    'yellowBright',    // spinner label + browser-waiting header
  spinnerElapsed:  'cyanBright',      // elapsed time next to spinner
  hint:            'blueBright',      // subtle hints (input bar, /continue)
  error:           'red',

  // /recap and welcome-back: a section's color covers its header and chat column; the other
  // columns keep fixed colors.
  recapHeader:        'cyanBright',     // "welcome back —" + "recap — last N msgs…" titles
  recapHint:          'blueBright',     // (DMs hidden) · reply with @<id> · 📎 files · 💥 reactions
  recapTimestamp:     'gray',           // HH:MM column
  recapId:            'blue',           // wa-XXXXXXXX column (subtle so the id doesn't shout)
  recapAuthor:        'cyan',           // author column
  recapBody:          'white',          // body column (the actual message text)
  recapColorPinned:   'yellowBright',   // chat column + section header for Pinned section
  recapColorGroup:    'greenBright',    // chat column + section header for Groups section
  recapColorStatus:   'magentaBright',  // chat column + section header for Status feed section
  recapColorDm:       'cyan',           // chat column + section header for DMs section
  // Section emojis, per theme.
  recapEmojiPinned:   '📌',
  recapEmojiGroup:    '👥',
  recapEmojiStatus:   '📡',
  recapEmojiDm:       '💬',

  // Generic list rendering, for commands with _themed on sysOut: lines are classified by pattern.
  // Separate from the recap keys, which have their own typed rows.
  listHeader:   'cyanBright',    // top header line ("chats (top 10…):")
  listSection:  'magentaBright', // ── divider headings ──
  listItem:     'white',         // primary list rows
  listAccent:   'yellowBright',  // pin markers, default-op asterisks, highlights
  listSub:      'cyan',          // sub-rows (preview/bio/detail under an item)
  listMuted:    'gray',          // "(no rooms)" / "(none)" placeholders
  listHint:     'blueBright',    // footer hints ("/rooms join <name> to enter…")
};

// Load a theme by name. Returns merged theme object (always complete).
export function loadTheme(name = 'default') {
  const userPath = join(USER_THEMES_DIR, `${name}.json`);
  const appPath  = join(THEMES_DIR, `${name}.json`);
  for (const p of [userPath, appPath]) {
    try {
      return { ...DEFAULTS, ...JSON.parse(readFileSync(p, 'utf8')) };
    } catch {}
  }
  return { ...DEFAULTS };
}

// List all available theme names (shipped + user), sorted.
export async function listThemes() {
  const [app, user] = await Promise.all([
    readdir(THEMES_DIR).catch(() => []),
    readdir(USER_THEMES_DIR).catch(() => []),
  ]);
  return [...new Set([...app, ...user])]
    .filter(f => f.endsWith('.json'))
    .map(f => f.slice(0, -5))
    .sort();
}
