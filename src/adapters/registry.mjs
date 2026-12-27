// adapters/registry.mjs — the registry of web-brain adapters (config/brains/*-cdp.mjs), the per-site
// drivers of a Chrome tab. A tab can be a `brain` member only if an adapter's urlMatch matches its URL.
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

// the repo's config/brains/
export const ADAPTERS_DIR = fileURLToPath(new URL('../../config/brains/', import.meta.url));

// Every adapter's { name, urlMatch, homeUrl }; a broken one is skipped, a missing dir gives [].
export async function loadAdapters({ dir = ADAPTERS_DIR } = {}) {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('-cdp.mjs')); }
  catch { return []; }
  const out = [];
  for (const f of files.sort()) {
    try {
      const mod = await import(pathToFileURL(join(dir, f)).href);
      if (mod?.name && mod?.urlMatch) out.push({ name: mod.name, urlMatch: mod.urlMatch, homeUrl: mod.homeUrl ?? null });
    } catch { /* a broken adapter never blocks the rest */ }
  }
  return out;
}

// The full module of the adapter named `name`, or null if absent or broken.
export async function loadAdapterModule(name, { dir = ADAPTERS_DIR } = {}) {
  if (!name) return null;
  try { return await import(pathToFileURL(join(dir, `${name}.mjs`)).href); }
  catch { return null; }
}

// First adapter whose urlMatch matches `url`, or null.
export function matchAdapter(url, adapters = []) {
  const u = String(url ?? '');
  for (const a of adapters) {
    try { if (a?.urlMatch && a.urlMatch.test(u)) return a; } catch { /* a bad regex never throws the match */ }
  }
  return null;
}
