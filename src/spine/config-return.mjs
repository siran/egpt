// config-return.mjs — a text edit of config.yaml / conversations.yaml the node does not start with is taken back.
// state/config-edit.json: files.<name> = { backup, hash, tries } until a start with that text is healthy (boot done).
// A file goes back at the start that finds two starts with it unfinished, or at once when boot's own config check
// refuses it. One changed since (another hash) is left alone. Sync on purpose: it runs before the config is read.
import { readFileSync, writeFileSync, renameSync, copyFileSync, mkdirSync, unlinkSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';

export const TRIES = 2;
export const textHash = (text) => createHash('sha256').update(text).digest('hex');
const two = (n) => String(n).padStart(2, '0');
export const stamp = (d) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}T${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

export function createConfigReturn({
  stateFile,              // state/config-edit.json
  files,                  // { config: path, conversations: path }
  now = Date.now,
  log = () => {},
} = {}) {
  const load = () => {
    let s = null;
    try { s = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* none, or cut short */ }
    return { files: { ...s?.files }, returned: { ...s?.returned } };
  };
  const save = (s) => {
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(`${stateFile}.tmp`, JSON.stringify(s), 'utf8');
      renameSync(`${stateFile}.tmp`, stateFile);
    } catch (e) { log(`could not write ${basename(stateFile)}: ${e?.code ?? e?.message}`); }
  };
  const goodOf = (name) => `${files[name]}.good`;
  const started = new Map();   // name -> hash this start is trying
  const back = [];             // what this start took back
  let startText = null;

  function goBack(s, name) {
    const entry = s.files[name];
    let file = files[name];
    delete s.files[name];
    try {
      file = realpathSync(file);   // a linked file stays a link
      const kept = `${file}.rejected-${stamp(new Date(now()))}`;
      copyFileSync(file, kept);
      copyFileSync(entry.backup, `${file}.tmp-return`);
      renameSync(`${file}.tmp-return`, file);
      s.returned[name] = { at: new Date(now()).toISOString(), kept: basename(kept) };
      back.push({ file: basename(file), kept: basename(kept) });
      log(`the node did not start with the saved ${basename(file)}: the earlier version is back, the saved one is kept as ${basename(kept)}`);
      return true;
    } catch (e) {
      try { unlinkSync(`${file}.tmp-return`); } catch { /* none */ }
      log(`${basename(file)}: could not put the earlier version back (${e?.code ?? e?.message})`);
      return false;
    }
  }

  return {
    back,
    /** Each start, before the config is read. */
    start() {
      const s = load();
      const marked = Object.keys(s.files);
      for (const name of marked) {
        const entry = s.files[name], text = read(files[name]);
        if (text == null || textHash(text) !== entry.hash) { delete s.files[name]; continue; }
        if (entry.tries >= TRIES) { goBack(s, name); continue; }
        entry.tries += 1;
        started.set(name, entry.hash);
      }
      if (marked.length) save(s);
      startText = read(files.config);
    },
    trying: (name) => started.has(name),
    /** Boot refused the file it is trying: back in this same start. */
    refused(name) {
      const s = load();
      if (!started.has(name) || s.files[name]?.hash !== started.get(name)) return false;
      started.delete(name);
      const ok = goBack(s, name);
      save(s);
      if (ok) startText = read(files.config);
      return ok;
    },
    /** Boot is done: what it tried is good, and the config it started with is the last good one. */
    healthy() {
      if (started.size) {
        const s = load();
        for (const [name, hash] of started) if (s.files[name]?.hash === hash) delete s.files[name];
        save(s);
        started.clear();
      }
      if (startText == null) return;
      try { if (read(goodOf('config')) !== startText) writeFileSync(goodOf('config'), startText, 'utf8'); }
      catch (e) { log(`could not keep the started config: ${e?.code ?? e?.message}`); }
    },
    /** A text save, before the file is replaced. `proven`: the file being replaced is one the node runs well. → undo() */
    saving(name, { backup, hash, proven }) {
      const s = load(), before = structuredClone(s);
      const good = name === 'config' && !proven && read(goodOf(name)) != null ? goodOf(name) : null;
      s.files[name] = { backup: good ?? backup, hash, tries: 0 };
      delete s.returned[name];
      save(s);
      return () => save(before);
    },
    /** A settings-page write over a text not yet tried: the mark follows it. */
    followed(name, from, to) {
      const s = load();
      if (s.files[name]?.hash !== from) return;
      s.files[name].hash = to;
      save(s);
    },
    marked: () => Object.values(load().files).map((e) => e.backup),
    returned: (name) => load().returned[name] ?? null,
  };
}
