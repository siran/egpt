// Selects the session primitive an agent type's `engine` names; default ccode.
import { createWarmCliSession } from './warm-cli-session.mjs';
import { createCodexCliSession } from './codex-cli-session.mjs';
import { createLlamaHttpSession } from './llama-http-session.mjs';
import { createPiCliSession } from './pi-cli-session.mjs';

export function createBrainSession(options = {}) {
  const engine = String(options.engine ?? 'ccode').toLowerCase();
  if (engine === 'ccode' || engine === 'claude-code') return createWarmCliSession(options);
  if (engine === 'codex') return createCodexCliSession(options);
  // local llama-server over HTTP, sessionless
  if (engine === 'llama') return createLlamaHttpSession(options);
  // Pi: a full coding harness driving the same local model
  if (engine === 'pi') return createPiCliSession(options);
  throw new Error(`unsupported local brain engine: ${engine}`);
}
