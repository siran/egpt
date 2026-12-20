// script-store.mjs — a conversation's textecutables (<conversation folder>/scripts/*.x.md, run by src/tools/textecute.mjs)
// for the operator's app (Work -> Scripts): list, read, edit, delete, new from a suggestion. Plain files read fresh on each
// run, so nothing is reloaded and nothing is validated here: the `.x.md` consent rule is textecute's (isTextecutable).
// An id is base64url(`<ns>\n<file stem>`); the conversations are the config resolver's snapshot, as the heartbeat loader's create().
import { readFile as fsReadFile, writeFile as fsWriteFile, mkdir as fsMkdir, readdir as fsReaddir, rename as fsRename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as YAML from 'yaml';
import { SCRIPTS_DIR, nodeFile } from '../room-core.mjs';
import { isTextecutable } from '../tools/textecute.mjs';

const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;      // a NEW script's name
const STEM_RE = /^[a-z0-9][a-z0-9_.-]*$/;     // an existing one's file stem (a node-named copy has a dot: timeline.mer)
const EXT = '.x.md';
const refused = (m) => Object.assign(new Error(m), { refused: true });

export function createScriptStore({ resolver, now = Date.now, skeletons = fileURLToPath(new URL('../../config/skeletons/', import.meta.url)), io = {} } = {}) {
  const readFile = io.readFile ?? fsReadFile, writeFile = io.writeFile ?? fsWriteFile, mkdir = io.mkdir ?? fsMkdir;
  const readdir = io.readdir ?? fsReaddir, rename = io.rename ?? fsRename;
  const entities = () => [...(resolver.snapshot?.()?.entities.values() ?? [])];
  const idOf = (ns, stem) => Buffer.from(`${ns}\n${stem}`).toString('base64url');
  // id → { ns, stem, file }, or null: not an id, a path trick, or a conversation the resolver does not know.
  function locate(id) {
    const [ns, stem, ...rest] = Buffer.from(String(id), 'base64url').toString('utf8').split('\n');
    const entity = rest.length || !STEM_RE.test(stem ?? '') ? null : entities().find((x) => x.ns === ns);
    return entity ? { ns, stem, file: join(entity.dir, SCRIPTS_DIR, stem + EXT) } : null;
  }
  const _missing = (err) => { if (err.code === 'ENOENT') return null; throw err; };
  const exists = (file) => readFile(file, 'utf8').then(() => true, (err) => _missing(err) ?? false);

  // Every script, by conversation: [{ id, name, ns }]
  async function list() {
    const out = [];
    for (const { ns, dir } of entities()) {
      const found = await readdir(join(dir, SCRIPTS_DIR), { withFileTypes: true }).catch((err) => _missing(err) ?? []);
      for (const d of found) {
        const stem = d.name.slice(0, -EXT.length);
        if (d.isFile() && isTextecutable(d.name) && STEM_RE.test(stem)) out.push({ id: idOf(ns, stem), name: stem, ns });
      }
    }
    return out;
  }
  async function source(id) {
    const at = locate(id);
    return at && readFile(at.file, 'utf8').then((text) => ({ text }), _missing);
  }
  // Only a script that exists: a new one is create()'s.
  async function save(id, text) {
    const at = locate(id);
    if (!at || !await exists(at.file)) return null;
    await writeFile(at.file, text, 'utf8');
    return { id, name: at.stem, ns: at.ns };
  }
  // Never destroyed: scripts/.deleted/<stem>.<ISO>.x.md
  async function remove(id) {
    const at = locate(id);
    if (!at || !await exists(at.file)) return null;
    const dest = join(at.file, '..', '.deleted', `${at.stem}.${new Date(now()).toISOString().replace(/[:.]/g, '-')}${EXT}`);
    await mkdir(join(dest, '..'), { recursive: true });
    await rename(at.file, dest);
    return { id, deleted: true };
  }
  // A new script in conversation `ns`; null: no such conversation. Exclusive: an existing file is never overwritten.
  async function create({ ns, name, text }) {
    const entity = entities().find((x) => x.ns === ns);
    if (!entity) return null;
    if (!NAME_RE.test(String(name))) throw refused('name: lowercase letters, digits, - and _');
    const file = nodeFile(name, 'x.md');
    await mkdir(join(entity.dir, SCRIPTS_DIR), { recursive: true });
    await writeFile(join(entity.dir, SCRIPTS_DIR, file), text, { encoding: 'utf8', flag: 'wx' })
      .catch((err) => { throw err.code === 'EEXIST' ? refused(`${file} already exists in ${ns}`) : err; });
    const stem = file.slice(0, -EXT.length);
    return { id: idOf(ns, stem), name: stem, ns };
  }
  // The shipped starting points (config/skeletons/script-suggestions.yaml) and the conversations a script can go in.
  async function suggestions() {
    const doc = YAML.parse(await fsReadFile(join(skeletons, 'script-suggestions.yaml'), 'utf8')) ?? {};
    return { templates: Object.entries(doc).map(([key, v]) => ({ key, title: v.title, text: v.text })), namespaces: entities().map((x) => x.ns) };
  }
  return { list, source, save, remove, create, suggestions };
}
