// A pinned being has one thread for every chat; a background task's report goes to the chat that spawned it.
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskChats } from '../src/spine/task-chats.mjs';

const KEY = 'wren:ccode:agent:wren';
const ADMIN = { being: 'wren', surface: 'whatsapp', chatId: 'chat-admin' };
const SPLIT = { being: 'wren', surface: 'whatsapp', chatId: 'chat-split' };

describe('task-chats', () => {
  it('task A spawned in chat 1, task B in chat 2, a restart, then A completes: A reports to chat 1', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tc-')), 'state', 'task-chats.json');
    let last = ADMIN;   // brain.convOfKey: where the pinned key last ran
    const make = () => createTaskChats({ path, convOfKey: () => last });
    let tc = make();
    tc.started(KEY, [{ taskId: 'A' }]);
    last = SPLIT;
    tc.started(KEY, [{ taskId: 'B' }]);
    tc = make();   // the spine restarts
    expect(tc.convFor(KEY, ['A'])).toEqual(ADMIN);
    expect(tc.convFor(KEY, ['B'])).toEqual(SPLIT);
    tc.done(KEY, ['A']);
    expect(tc.convFor(KEY, ['B'])).toEqual(SPLIT);
  });
  it('a sub-agent task goes where its parent was spawned; an unrecorded task falls back to where the key last ran', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tc-')), 'task-chats.json');
    let last = ADMIN;
    const tc = createTaskChats({ path, convOfKey: () => last });
    tc.started(KEY, [{ taskId: 'A' }]);
    last = SPLIT;
    tc.started(KEY, [{ taskId: 'A2', parentTaskId: 'A' }]);
    expect(tc.convFor(KEY, ['A2'])).toEqual(ADMIN);
    expect(tc.convFor(KEY, ['zz'])).toEqual(SPLIT);
  });
  it('a task is anchored once: seeing it again from another chat does not move it', () => {
    const tc = createTaskChats({ path: join(mkdtempSync(join(tmpdir(), 'tc-')), 't.json'), convOfKey: () => last });
    let last = ADMIN;
    tc.started(KEY, [{ taskId: 'A' }]);
    last = SPLIT;
    tc.started(KEY, [{ taskId: 'A' }]);
    expect(tc.convFor(KEY, ['A'])).toEqual(ADMIN);
  });
});
