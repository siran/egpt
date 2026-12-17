// Which chat each background task was spawned in. A pinned being has ONE thread (one warm key) for every
// chat, so "where the key last ran" is wherever the latest turn was, not where the task came from. The
// chat is recorded when the task starts, kept in EGPT_HOME/state/task-chats.json across a restart, and a
// task's report goes there. A task is anchored once: a later turn elsewhere never moves it.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function createTaskChats({ path, convOfKey, onLog = () => {} }) {
  let rec = {};   // key -> { taskId: { being, surface, chatId } }
  try { rec = JSON.parse(readFileSync(path, 'utf8')) ?? {}; } catch { /* none yet */ }
  const save = () => {
    try { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(rec)); }
    catch (e) { onLog(`task-chats: could not write ${path} (${e?.message ?? e})`); }
  };
  return {
    // Tasks just started on `key`: each goes to the chat the key is running for now; a sub-agent's own task
    // (parentTaskId) goes where its parent was anchored.
    started(key, tasks) {
      const here = convOfKey(key);
      const mine = rec[key] ??= {};
      let changed = false;
      for (const { taskId, parentTaskId } of tasks) {
        if (mine[taskId]) continue;
        const conv = (parentTaskId && mine[parentTaskId]) || here;
        if (conv) { mine[taskId] = conv; changed = true; }
      }
      if (changed) save();
    },
    // The chat for a report on these tasks: the first one recorded, else where the key last ran.
    convFor(key, taskIds = []) {
      for (const id of taskIds) if (rec[key]?.[id]) return rec[key][id];
      return convOfKey(key);
    },
    // Reported: forget them (and a key with none left).
    done(key, taskIds = []) {
      if (!rec[key]) return;
      let changed = false;
      for (const id of taskIds) if (id in rec[key]) { delete rec[key][id]; changed = true; }
      if (!Object.keys(rec[key]).length) { delete rec[key]; changed = true; }
      if (changed) save();
    },
  };
}
