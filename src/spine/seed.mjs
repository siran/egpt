// seed.mjs — at boot, copy the repo's skeletons, brain defs and personalities into <EGPT_HOME>/config/, so the
// operator has them in their profile. Copy-if-missing only: an existing file is never touched.
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { EGPT_HOME } from '../egpt-home.mjs';

export const REPO_SKELETONS_DIR = fileURLToPath(new URL('../../config/skeletons/', import.meta.url));
export const PROFILE_SKELETONS_DIR = join(EGPT_HOME, 'config', 'skeletons');
export const PROFILE_AGENTS_DIR = join(EGPT_HOME, 'config', 'agents');
// Identity files are flat .md: config/agents/identities/<name>.md.
export const PROFILE_IDENTITIES_DIR = join(EGPT_HOME, 'config', 'agents', 'identities');

// Returns true iff it wrote.
export function copyIfMissing(dest, produce, { io = {}, onLog = () => {} } = {}) {
  try {
    if ((io.existsSync ?? existsSync)(dest)) return false;
    (io.mkdirSync ?? mkdirSync)(dirname(dest), { recursive: true });
    (io.writeFileSync ?? writeFileSync)(dest, produce());
    onLog(`seeded ${dest}`);
    return true;
  } catch (e) { onLog(`seed ${dest}: ${e?.message ?? e}`); return false; }
}

// Copies a tree as bytes, copy-if-missing. Returns how many files it wrote; an unreadable srcDir throws.
export function copyTreeIfMissing(srcDir, destDir, { io = {}, onLog = () => {} } = {}) {
  const readDir = io.readdirSync ?? readdirSync;
  const readFile = io.readFileSync ?? readFileSync;
  let wrote = 0;
  for (const ent of readDir(srcDir, { withFileTypes: true })) {
    const from = join(srcDir, ent.name), to = join(destDir, ent.name);
    if (ent.isDirectory()) {
      (io.mkdirSync ?? mkdirSync)(to, { recursive: true });
      wrote += copyTreeIfMissing(from, to, { io, onLog });
    } else if (ent.isFile() && copyIfMissing(to, () => readFile(from), { io, onLog })) wrote += 1;
  }
  return wrote;
}

export function seedSkeletons({
  repoDir = REPO_SKELETONS_DIR,
  profileSkeletonsDir = PROFILE_SKELETONS_DIR,
  agentsDir = PROFILE_AGENTS_DIR,
  identitiesDir = PROFILE_IDENTITIES_DIR,
  io = {},
  onLog = () => {},
} = {}) {
  const readDir = io.readdirSync ?? readdirSync;
  const readFile = io.readFileSync ?? readFileSync;
  const seed = (dest, produce) => copyIfMissing(dest, produce, { io, onLog });

  // Repo skeletons (files only) → skeletons/.
  let names = [];
  try { names = readDir(repoDir); } catch { names = []; }
  for (const name of names) {
    if (typeof name !== 'string' || !name.endsWith('.yaml') && !name.endsWith('.md')) continue;
    seed(join(profileSkeletonsDir, name), () => readFile(join(repoDir, name), 'utf8'));
  }

  // The room template: the shared identity/pointers/rules layers.
  let roomNames = [];
  try { roomNames = readDir(join(repoDir, 'room')); } catch { roomNames = []; }
  for (const name of roomNames) {
    if (typeof name !== 'string' || !name.endsWith('.md')) continue;
    seed(join(profileSkeletonsDir, 'room', name), () => readFile(join(repoDir, 'room', name), 'utf8'));
  }

  // Brain defs → config/agents/.
  let defNames = [];
  try { defNames = readDir(join(repoDir, 'agents')); } catch { defNames = []; }
  for (const name of defNames) {
    if (typeof name !== 'string' || !name.endsWith('.yaml')) continue;
    seed(join(agentsDir, name), () => readFile(join(repoDir, 'agents', name), 'utf8'));
  }

  // Personalities → config/agents/identities/.
  let idNames = [];
  try { idNames = readDir(join(repoDir, 'agents', 'identities')); } catch { idNames = []; }
  for (const name of idNames) {
    if (typeof name !== 'string' || !name.endsWith('.md')) continue;
    seed(join(identitiesDir, name), () => readFile(join(repoDir, 'agents', 'identities', name), 'utf8'));
  }

}
