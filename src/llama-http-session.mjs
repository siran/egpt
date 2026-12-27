// llama-http-session.mjs — a session over the local llama-server's OpenAI-compatible HTTP endpoint (@l).
// There is no server-side thread (sessionId is always null): the session object holds the history and
// replays it each turn, and dies with it. llama-server's prefix cache is what keeps a turn warm, so the
// history must stay stable and append-only; `historyChars` bounds it to fit the context window.
// The current turn goes INTO the history: the brain drops `message` once history holds a user turn.
// Interface for warm-sessions.mjs: turn(message, onUpdate) → { text, sessionId }, close().
import { stream as llamaStream } from '../config/brains/llama.mjs';
import { runAgentLoop } from './tools/agent-loop.mjs';

export function createLlamaHttpSession(options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  const stream = options.stream || llamaStream;   // injectable for tests
  const agentLoop = options.agentLoop || runAgentLoop;   // injectable for tests
  // config local_llm.agentic: run eGPT's ReAct tool loop. Off by default, because a local model will not
  // self-refuse a destructive call. The loop does not stream, so onUpdate never fires.
  const agentic = options.agentic === true;
  const historyChars = Number.isFinite(options.historyChars) ? options.historyChars : 30000;
  const history = options.history ? [...options.history] : [];
  let closed = false;
  let inFlight = false;

  // Drop the oldest turns until the tail fits, never the newest.
  function trimmed(turns) {
    const out = [...turns];
    let total = out.reduce((n, m) => n + String(m.content ?? '').length, 0);
    while (out.length > 1 && total > historyChars) {
      total -= String(out.shift().content ?? '').length;
    }
    return out;
  }

  return {
    async turn(message, onUpdate = () => {}) {
      if (closed) throw new Error('llama-http: session closed');
      if (inFlight) throw new Error('llama-http: a turn is already in flight (the pool must serialize per key)');
      inFlight = true;
      try {
        const msg = String(message ?? '');
        const turns = trimmed([...history, { role: 'user', content: msg }]);
        if (agentic) {
          const text = await agentLoop({
            systemPrompt: options.appendSystemPrompt,
            userText: msg,
            history: turns,
            toolsCfg: options.toolsCfg,
            sandboxRoot: options.sandboxRoot,
            sendMessage: options.sendMessage,
            confirm: options.confirm,
            url: options.url,
            model: options.model,
            maxIters: options.agenticMaxIters,
            onLog,
          });
          const out = String(text ?? '');
          history.push({ role: 'user', content: msg }, { role: 'assistant', content: out });
          history.splice(0, history.length, ...trimmed(history));
          return { text: out, sessionId: null };
        }
        // the brain resolves { text, optionsPatch }, not a string
        const result = await stream(
          // history must be the turns or undefined, never []: the brain's `history ?? message` would send ''.
          { history: turns, message: msg },
          onUpdate,
          {
            url: options.url,
            model: options.model,
            appendSystemPrompt: options.appendSystemPrompt,
            onLog,
          },
        );
        const out = String(result?.text ?? '');
        // recorded only on success, so no half exchange stays
        history.push({ role: 'user', content: msg }, { role: 'assistant', content: out });
        history.splice(0, history.length, ...trimmed(history));
        return { text: out, sessionId: null };
      } finally {
        inFlight = false;   // release even when the brain throws
      }
    },
    close() {
      closed = true;
    },
    get sessionId() { return null; },
  };
}
