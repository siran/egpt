// accum.mjs — what mode:accum reads for a chat with a side group (reply_in_side_group): both are one conversation with
// a log each, so a turn in either gets the lines of both, in time order. Null for any other chat (a /split or a /join
// room keeps its own log): the caller reads the one transcript.
import { joinTranscripts } from '../transcript-log.mjs';

export function createAccumReader({
  contacts,   // accumTargets(surface, chatId, { chatName }) → the files, or null
  surfaceOf = (network) => network,   // network → surface
  readFile,                                  // (path, 'utf8') → text; rejects when there is no file yet
  stat = null,   // → { mtimeMs }, which dates a file's last line; null → today
  now = () => Date.now(),
  timeZone = null,   // the zone the transcripts' HH:MM are in
} = {}) {
  /**
   * @param {{chatName?: string, network?: string, being?: string|string[]}} [opts]  being: the labels of the being the
   *        turn is for (its reply wins a same-minute tie)
   * @returns {Promise<string|null>}
   */
  return async function readAccum(chatId, { chatName, network, being = null } = {}) {
    const targets = await contacts.accumTargets(surfaceOf(network), chatId, { chatName });
    if (!targets) return null;
    const sources = await Promise.all(targets.map(async ({ path }) => ({
      text: await readFile(path, 'utf8').catch(() => null),
      at: await Promise.resolve(stat?.(path)).then((s) => s?.mtimeMs, () => undefined),
    })));
    return joinTranscripts(sources, { being, now: now(), timeZone });
  };
}
