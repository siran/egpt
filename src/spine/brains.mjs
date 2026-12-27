// brains.mjs — the registry of brain defs (agent types): { type, model, effort, verbose_thinking, personality,
// allowed_tools }, written as <name>.yaml or inline under `configuration:`. Resolved fresh on every turn, so
// repointing an agent's `configuration` reaches every conversation on its next turn.
// Layers, later wins: src/brains/ (shipped), <EGPT_HOME>/config/agents/ (the profile's), <slug>/brains/ (one
// conversation; model/effort only, because a being can write it).
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { EGPT_HOME } from '../egpt-home.mjs';
import { preferNewer } from '../prefer-newer.mjs';

export const BUILTIN_BRAINS_DIR = fileURLToPath(new URL('../brains/', import.meta.url));
export const PROFILE_AGENTS_DIR = join(EGPT_HOME, 'config', 'agents');
const ROOM_LAYER_KEYS = ['model', 'effort'];

export function createBrains({
  builtinDir = BUILTIN_BRAINS_DIR,
  agentsDir = PROFILE_AGENTS_DIR,
  exists = existsSync,
  readFile = readFileSync,
  parse = YAML.parse,
  onLog = () => {},
} = {}) {
  function loadFrom(p, name) {
    try { if (!exists(p)) return null; const def = parse(readFile(p, 'utf8')); return (def && typeof def === 'object') ? def : null; }
    catch (e) { onLog(`brain ${name} @ ${p}: ${e?.message ?? e}`); return null; }
  }
  return {
    // → { name, ...def }, or null when no layer defines the name or none is declared (a relay).
    // Of the shipped file and the profile's copy, the newer merges last (preferNewer), so an upgraded built-in reaches
    // a profile seeded long ago. An inline map is the whole def, merged with nothing. An unusable value throws, naming
    // the agent and `source` (the file it was written in), rather than falling back to a bare def.
    resolve(configuration, { convDir = null, agent = null, source = 'config.yaml' } = {}) {
      const who = agent ? `agent '${agent}'` : 'an agent';
      const bad = (why) => new Error(
        `brains: ${who} has an unusable \`configuration\` in ${source} — ${why}. `
        + `Write it as an inline map (type/model/effort/verbose_thinking/personality) or as the bare name of a config/agents/<name>.yaml file.`);
      if (configuration === null || configuration === undefined) return null;   // none declared
      if (typeof configuration === 'object') {
        if (Array.isArray(configuration)) throw bad('it is a list, not a map or a name');
        if (Object.keys(configuration).length === 0) throw bad('it is an empty map, which defines no engine');
        return { name: null, ...configuration };   // the inline def, unmerged
      }
      if (typeof configuration !== 'string') throw bad(`it is a ${typeof configuration}, not a map or a name`);
      const name = configuration.trim();
      // A name, never a path: a separator would walk out of the layer folders.
      if (!name) throw bad('it is an empty string');
      if (name === '.' || name === '..' || /[\\/]/.test(name)) throw bad(`'${name}' looks like a path — a string configuration is a bare type NAME (config/agents/<name>.yaml)`);
      const builtinPath = join(builtinDir, `${name}.yaml`);
      const profilePath = join(agentsDir, `${name}.yaml`);
      const seeded = preferNewer(profilePath, builtinPath, { exists });
      const basePaths = seeded === builtinPath ? [profilePath, builtinPath] : [builtinPath, profilePath];
      let def = null;
      for (const p of basePaths) { const layer = loadFrom(p, name); if (layer) def = { ...(def ?? {}), ...layer }; }
      // The Room is being-writable, so its layer may only tune, never widen: ROOM_LAYER_KEYS only, never cwd,
      // allowed_paths, allowed_tools or permissions.
      const convPath = convDir && join(convDir, 'brains', `${name}.yaml`);
      const room = convPath ? loadFrom(convPath, name) : null;
      if (room) {
        const ignored = Object.keys(room).filter((k) => !ROOM_LAYER_KEYS.includes(k));
        if (ignored.length) onLog(`brain ${name} @ ${convPath}: ignored ${ignored.join(', ')} — a Room layer sets only ${ROOM_LAYER_KEYS.join('/')}`);
        def = { ...(def ?? {}), ...Object.fromEntries(Object.entries(room).filter(([k]) => ROOM_LAYER_KEYS.includes(k))) };
      }
      if (!def) return null;
      return { name, ...def };
    },
  };
}
