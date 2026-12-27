// Which files of the checkout the daemon process loads, from the relative import graph of
// egpt-daemon.mjs, the setup/ scripts those files name, and whether any imports a package.
// egpt-update.mjs uses it to decide between `/upgrade full` and a spine-only upgrade.
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"\n]+)\1/g;
const SCRIPT = /['"`]([\w.-]+\.(?:ps1|vbs|cmd))['"`]/g;
export const PACKAGE_FILES = ['package.json', 'package-lock.json'];

// → { files: Set<repo-relative, forward-slash paths>, packages: boolean }
export async function daemonGraph(root, { entry = 'egpt-daemon.mjs', read = (p) => readFile(join(root, p), 'utf8') } = {}) {
  const files = new Set(), todo = [entry];
  let packages = false;
  while (todo.length) {
    const file = todo.pop();
    if (files.has(file)) continue;
    let src;
    try { src = String(await read(file)); } catch (e) { if (file === entry) throw e; continue; }   // a specifier that is no file (a template, a directory): not part of the graph
    files.add(file);
    for (const [, , spec] of src.matchAll(SPECIFIER)) {
      if (spec.startsWith('.')) todo.push(posix.normalize(posix.join(posix.dirname(file), spec)));
      else if (!spec.startsWith('node:')) packages = true;
    }
    for (const [, name] of src.matchAll(SCRIPT)) {
      const script = `setup/${name}`;
      if (files.has(script)) continue;
      try { await read(script); files.add(script); } catch { /* named in a comment, not a script */ }
    }
  }
  return { files, packages };
}

// the changed paths (git diff --name-only) that force the daemon to be renewed
export const daemonChanges = (changed, { files, packages }) => changed.filter((f) => files.has(f) || (packages && PACKAGE_FILES.includes(f)));
