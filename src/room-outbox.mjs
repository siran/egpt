// The spine moves the files a being leaves in its room's outbox/ to a destination a sandboxed
// being cannot reach itself.
//
// The being chooses WHAT, never WHERE: no destination, or fragment of one, is ever read from a
// message, filename or file the being wrote. So:
//   - one level, files only; links and junctions are never followed
//   - never overwrite: a name collision leaves the file in the outbox
//   - a destination that is missing or unwritable refuses the whole drain; never create it
//   - move, not copy, so the outbox shows what is still pending
//   - never throw into the turn
//
// Copy + unlink, not rename: rename fails across volumes (EXDEV), and COPYFILE_EXCL also refuses
// to clobber.
//
// A target `rclone:<remote>:<path>` goes through rclone instead (config `rclone.bin` and
// `rclone.config`). Its never-overwrite is weaker: it checks a listing taken at the start of the
// drain, so a same-named file created meanwhile can be overwritten.
//
// Nothing here posts: the caller says the result.
import { readdir, lstat, stat, access, copyFile, unlink, constants } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { Room } from './room-core.mjs';
import { getBeing, residentsOf } from './conversations-state.mjs';

// The target's name comes from the room's `outbox_to`; paths live only in config's
// `outbox_targets`. The key is a lookup, never part of a path, so whoever can write the
// conversation record can only pick among approved destinations.
//
// Returns:
//   null                        nothing names a target: the feature is off (never default one)
//   { key, to, unknown: null }  plus `rclone: { bin, config }` for an rclone target
//   { key, to: null, unknown }  the map has no usable value: the refusal to report
export function resolveOutboxTarget(being_block, being, config) {
  const named = being_block?.outboxTo ?? config?.agents?.[being]?.conversation_defaults?.outbox_to ?? null;
  const key = typeof named === 'string' ? named.trim() : '';
  if (!key) return null;
  const map = (config?.outbox_targets && typeof config.outbox_targets === 'object' && !Array.isArray(config.outbox_targets))
    ? new Map(Object.entries(config.outbox_targets))
    : new Map();
  const raw = map.get(key);
  const to = (typeof raw === 'string' && raw.trim()) ? raw.trim() : null;
  if (to) return { key, to, unknown: null, ...(rcloneSpecOf(to) && { rclone: { bin: config?.rclone?.bin, config: config?.rclone?.config } }) };
  const known = [...map.keys()];
  return {
    key,
    to: null,
    unknown: map.has(key)
      ? `\`outbox_to: ${key}\` names a target in \`outbox_targets\` whose value is not a path — nothing was moved`
      : `\`outbox_to: ${key}\` names no target in \`outbox_targets\`${known.length ? ` (this node has: ${known.join(', ')})` : ' (this node declares none)'} — nothing was moved`,
  };
}

// `rclone:<remote>:<path>` → `<remote>:<path>`, else null. The second colon is required, or
// rclone would take the value as a local path.
function rcloneSpecOf(to) {
  return /^rclone:([^:]+:.*)$/.exec(to ?? '')?.[1] ?? null;
}

// Chat-bound strings name the target KEY, never the path: a room can hold people other than the
// operator. Paths and full errors go to the log only. fs errors carry the path in their message,
// so only the code reaches a chat.
const codeOf = (e) => (typeof e?.code === 'string' && e.code) ? e.code : typeof e?.code === 'number' ? `exit ${e.code}` : 'failed';
const execFileP = promisify(execFile);

// Returns a chat-safe refusal, or null when usable. access(W_OK) is weak on Windows (it misses
// ACLs); the per-file copy reports those.
async function checkDestination(dest, key, { statFn, accessFn, onLog }) {
  let st = null;
  try { st = await statFn(dest); }
  catch (e) {
    onLog(`\`${key}\` → ${dest}: ${e?.message ?? e} — nothing was moved, and nothing was created: the operator names a real folder or the drain does not run`);
    return `\`${key}\`: the destination is not there (${codeOf(e)}) — nothing was moved`;
  }
  if (!st.isDirectory()) {
    onLog(`\`${key}\` → ${dest}: not a directory`);
    return `\`${key}\`: the destination is not a folder — nothing was moved`;
  }
  try { await accessFn(dest, constants.W_OK); }
  catch (e) {
    onLog(`\`${key}\` → ${dest}: not writable — ${e?.message ?? e}`);
    return `\`${key}\`: the destination cannot be written to (${codeOf(e)}) — nothing was moved`;
  }
  return null;
}

// rclone's `check` and `put`. `put` throws EEXIST for a listed name. Exec errors carry paths:
// log only.
function rcloneDestination(spec, key, { rclone, execFn, onLog }) {
  const bin = rclone?.bin || 'rclone';
  const argv = (args) => (rclone?.config ? [...args, '--config', rclone.config] : args);
  const listed = new Set();
  return {
    async check() {
      try {
        const { stdout } = await execFn(bin, argv(['lsf', '--max-depth', '1', spec]));
        for (const name of String(stdout).split(/\r?\n/)) if (name) listed.add(name);
      } catch (e) {
        onLog(`\`${key}\` → ${spec}: rclone lsf: ${e?.message ?? e} — nothing was moved, and nothing was created: the operator names a real folder or the drain does not run`);
        return `\`${key}\`: the destination is not there or cannot be listed (${codeOf(e)}) — nothing was moved`;
      }
      return null;
    },
    async put(src, name) {
      if (listed.has(name)) throw Object.assign(new Error(`${name} is already listed at ${spec}`), { code: 'EEXIST' });
      await execFn(bin, argv(['copyto', src, `${spec}/${name}`]));
    },
  };
}

/**
 * Drains one room's outbox into one resolved destination.
 *
 * @param target  what resolveOutboxTarget returned.
 * @returns null when there is nothing to say (no target, no outbox or an empty one), else
 *          { key, to, moved: [name], skipped: [{name, why}], refused }.
 */
export async function drainOutbox({ room, target, node = null, io = {}, onLog = () => {} } = {}) {
  const readdirFn = io.readdir  ?? readdir;
  const lstatFn   = io.lstat    ?? lstat;
  const statFn    = io.stat     ?? stat;
  const accessFn  = io.access   ?? access;
  const copyFn    = io.copyFile ?? copyFile;
  const unlinkFn  = io.unlink   ?? unlink;
  const execFn    = io.exec     ?? execFileP;

  const key = target?.key ?? null;
  const dest = target?.to ?? null;
  if (!room || !key) return null;                      // UNSET ⇒ OFF: not a stat, not a mkdir, nothing.

  try {
    // Read the outbox before checking the destination: an empty one must cost no stat of a
    // network path and raise no refusal. With `node`, outbox/<node>/ is drained too; another
    // node's is not read.
    let names = [];
    let own = [];
    try { names = await readdirFn(room.outboxDir); }
    catch { return null; }                             // no outbox folder: never created here
    if (node) { try { own = await readdirFn(join(room.outboxDir, node)); } catch { own = []; } }
    const dirOf = new Map();   // a name in both: the root's goes now, the node's waits for the next drain
    for (const n of own) if (!names.includes(n)) { dirOf.set(n, join(room.outboxDir, node)); names = [...names, n]; }
    names = [...names].sort();
    if (!names.length) return null;

    // Reported only once a file is waiting.
    if (!dest) return { key, to: null, moved: [], skipped: [], refused: target?.unknown ?? `\`outbox_to: ${key}\` resolved to no destination — nothing was moved` };

    const spec = rcloneSpecOf(dest);
    const rc = spec ? rcloneDestination(spec, key, { rclone: target.rclone, execFn, onLog }) : null;
    const refused = await (rc ? rc.check() : checkDestination(dest, key, { statFn, accessFn, onLog }));
    if (refused) return { key, to: dest, moved: [], skipped: [], refused };

    const moved = [];
    const skipped = [];
    for (const name of names) {
      const src = join(dirOf.get(name) ?? room.outboxDir, name);
      let st = null;
      try { st = await lstatFn(src); }
      catch (e) { onLog(`\`${key}\` ${src}: ${e?.message ?? e}`); skipped.push({ name, why: `could not be read (${codeOf(e)})` }); continue; }
      // lstat shows a link as a link, Windows junctions included.
      if (st.isSymbolicLink()) { skipped.push({ name, why: 'a link — the drain never follows one' }); continue; }
      if (st.isDirectory())    { skipped.push({ name, why: 'a folder — the outbox is files only, one level deep' }); continue; }
      if (!st.isFile())        { skipped.push({ name, why: 'not a regular file' }); continue; }
      try {
        await (rc ? rc.put(src, name) : copyFn(src, join(dest, name), constants.COPYFILE_EXCL));
      } catch (e) {
        onLog(`\`${key}\` ${name} → ${join(dest, name)}: ${e?.message ?? e}`);
        if (e?.code === 'EEXIST') skipped.push({ name, why: 'a file of that name is already at the destination — it was left alone and this one stays in the outbox' });
        else skipped.push({ name, why: `could not be copied to the destination (${codeOf(e)})` });
        continue;
      }
      // A copy whose unlink failed is not counted as moved.
      try { await unlinkFn(src); }
      catch (e) { onLog(`\`${key}\` ${src}: copied to ${join(dest, name)} but not removed — ${e?.message ?? e}`); skipped.push({ name, why: `copied to the destination, but could not be taken out of the outbox (${codeOf(e)})` }); continue; }
      moved.push(name);
    }
    return { key, to: dest, moved, skipped, refused: null };
  } catch (e) {
    // The message may carry the path: log it, chat gets the code.
    onLog(`\`${key}\` → ${dest}: ${e?.message ?? e}`);
    return { key, to: dest, moved: [], skipped: [], refused: `\`${key}\`: the drain failed (${codeOf(e)}) — nothing can be assumed delivered` };
  }
}

/**
 * The drain's result as a chat line, or null when there is nothing to say. Names the target key,
 * never the path.
 */
export function describeDrain(result) {
  if (!result) return null;
  if (result.refused) return `⚠️ ${result.refused}`;
  const { moved = [], skipped = [], key } = result;
  if (!moved.length && !skipped.length) return null;
  const lines = [];
  if (moved.length) lines.push(`📤 outbox → \`${key}\`: delivered ${moved.length} file${moved.length === 1 ? '' : 's'} — ${moved.join(', ')}`);
  for (const s of skipped) lines.push(`⚠️ ${s.name} is still in the outbox: ${s.why}`);
  return lines.join('\n');
}

/**
 * Runs the drain after each turn and once at boot. Not fs.watch: on Windows it misses some
 * renames under load.
 *
 * @param say  (chatId, text) posts a line.
 */
export function createOutboxDrain({
  drain = drainOutbox,
  roomFor = (surface, slug) => Room.forChat(surface, slug),
  say = null,
  node = null,                      // set to also drain outbox/<node>/
  loadState = null,                 // without it there is no boot sweep
  getConfig = () => ({}),
  io = {},
  onLog = () => {},
} = {}) {
  async function run({ surface, slug, being, target, chatId = null }) {
    const result = await drain({ room: roomFor(surface, slug), target, node, io, onLog });
    if (!result) return null;
    const where = `${surface}/${slug} (${being})`;
    if (result.refused) onLog(`${where} → \`${result.key}\` (${result.to ?? 'no destination — the key names none'}): REFUSED — ${result.refused}`);
    else onLog(`${where} → \`${result.key}\` (${result.to}): moved ${result.moved.length}, left ${result.skipped.length}`);
    const line = describeDrain(result);
    if (line && say && chatId != null) {
      try { await say(chatId, line); }
      catch (e) { onLog(`${where}: could not say what the drain did — ${e?.message ?? e}`); }
    }
    return result;
  }

  return {
    /**
     * After a turn, with the `outbox` descriptor brainpool resolved. Never throws or rejects.
     */
    afterTurn({ outbox } = {}) {
      // A key is enough, resolved or not: an unknown one must be reported.
      if (!outbox?.target?.key) return null;
      return run(outbox).catch((e) => { onLog(`afterTurn: ${e?.message ?? e}`); return null; });
    },

    /**
     * Once at boot: files left while the spine was down or the destination was away. Reports to
     * `chatId` when given, else only logs.
     */
    async atBoot({ chatId = null } = {}) {
      if (!loadState) return [];
      let state = null;
      try { state = await loadState(); }
      catch (e) { onLog(`boot sweep: could not read the registry — ${e?.message ?? e}`); return []; }
      let cfg = {};
      try { cfg = getConfig() ?? {}; } catch { cfg = {}; }
      const out = [];
      for (const surface of Object.keys(state?.contacts ?? {})) {
        if (surface.includes('@')) continue;            // an unmigrated JID-keyed state
        for (const [jid, entry] of Object.entries(state.contacts[surface] ?? {})) {
          if (!entry || entry.aliasOf || !entry.slug) continue;
          for (const being of residentsOf(entry)) {
            const target = resolveOutboxTarget(getBeing(state, surface, jid, being), being, cfg);
            if (!target) continue;
            try {
              const r = await run({ surface, slug: entry.slug, being, target, chatId });
              if (r) out.push({ surface, slug: entry.slug, being, ...r });
            } catch (e) { onLog(`boot sweep ${surface}/${entry.slug} (${being}): ${e?.message ?? e}`); }
          }
        }
      }
      return out;
    },
  };
}
