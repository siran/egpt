// The ReAct loop for a local model: call it with the allowed tool schemas, run each tool call
// through the permission-gated registry, feed results back, until a plain reply or the iteration
// cap. The cap and the gate are the safety bounds.
import { chatWithTools } from '../../config/brains/llama.mjs';
import { agentToolSchemas, runAgentTool } from './agent-tools.mjs';

export async function runAgentLoop({
  systemPrompt, userText, toolsCfg, sandboxRoot, sendMessage, confirm,
  url, model, maxIters = 8, onLog = () => {},
}) {
  const tools = agentToolSchemas(toolsCfg);
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: String(userText ?? '') });

  let lastText = '';
  for (let i = 0; i < maxIters; i++) {
    const { content, toolCalls } = await chatWithTools({ messages, tools }, { url, model, onLog });
    if (!toolCalls.length) return content || lastText;
    lastText = content || lastText;
    messages.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });
    for (const tc of toolCalls) {
      const name = tc?.function?.name;
      let args = {};
      try { if (tc?.function?.arguments) args = JSON.parse(tc.function.arguments); } catch { args = {}; }
      onLog(`agent: ${name}(${JSON.stringify(args).slice(0, 120)})`);
      const { result } = await runAgentTool(name, args, { toolsCfg, sandboxRoot, sendMessage, confirm });
      messages.push({
        role: 'tool',
        tool_call_id: tc.id ?? name,
        name,
        content: String(result).slice(0, 8000),
      });
    }
  }
  onLog(`agent: hit maxIters=${maxIters}`);
  return lastText || '… (tool loop reached its step limit)';
}
