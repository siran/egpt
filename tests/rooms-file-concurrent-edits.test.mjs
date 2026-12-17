// Two edits of one registry file in flight together must both land (the read-modify-write is serialized per file).
import { describe, it, expect, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setRoomConfigBlock, readRoomsFile } from '../src/rooms-file.mjs';

const dir = join(tmpdir(), 'egpt-rooms-file-concurrent-edits');
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('concurrent edits of one rooms file', () => {
  it('a slow read does not let the second edit overwrite the first', async () => {
    const path = join(dir, 'rooms.yaml');
    const slowRead = async (...a) => { const t = await fs.readFile(...a); await new Promise((r) => setTimeout(r, 50)); return t; };
    const deps = { path, read: slowRead };
    await setRoomConfigBlock('room/a', 'seed', 1, { path });
    await Promise.all([
      setRoomConfigBlock('room/a', 'members', [{ id: 'tg:1' }], deps),
      setRoomConfigBlock('room/a', 'agents', { ed: { threadId: 't' } }, deps),
    ]);
    const row = (await readRoomsFile({ path, read: fs.readFile, cache: null }))['room/a'];
    expect(Object.keys(row).sort()).toEqual(['agents', 'members', 'seed']);
  });
});
