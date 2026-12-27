// Which chat each background task was spawned in, kept in EGPT_HOME/state/task-chats.json: a pinned being has one
// warm key for every chat, so "where the key last ran" is not where the task came from. A task is anchored once.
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
    // A sub-agent's task (parentTaskId) goes where its parent was anchored.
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
    // The first anchored chat of these tasks, else where the key last ran.
    convFor(key, taskIds = []) {
      for (const id of taskIds) if (rec[key]?.[id]) return rec[key][id];
      return convOfKey(key);
    },
    done(key, taskIds = []) {
      if (!rec[key]) return;
      let changed = false;
      for (const id of taskIds) if (id in rec[key]) { delete rec[key][id]; changed = true; }
      if (!Object.keys(rec[key]).length) { delete rec[key]; changed = true; }
      if (changed) save();
    },
  };
}
