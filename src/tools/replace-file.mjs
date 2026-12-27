// replace-file.mjs — put a finished temp file in place of `to`. Windows refuses the rename while a reader has `to`
// open, so it is tried again for a moment.
import { rename } from 'node:fs/promises';

export async function replaceFile(from, to, { tries = 25, waitMs = 40 } = {}) {
  for (let n = 1; ; n++) {
    try { return await rename(from, to); }
    catch (e) {
      if (n >= tries || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}
