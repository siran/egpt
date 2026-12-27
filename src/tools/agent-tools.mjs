// Tools for a local model (read and communicate: read_file, list_dir, web_fetch, send_message),
// each an OpenAI-style schema plus an executor. The host gates each by permission (allow / ask /
// deny) since a local model will not refuse a destructive call itself. File tools are confined to
// a sandbox root.

import { readFile, readdir } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

const MODES = ['allow', 'ask', 'deny'];

// The tool's permission: explicit entry, else the default, else 'ask'.
export function toolMode(toolsCfg, name) {
  const c = toolsCfg && typeof toolsCfg === 'object' ? toolsCfg : {};
  const m = c[name] ?? c.default ?? 'ask';
  return MODES.includes(m) ? m : 'ask';
}

// Confine a path to the sandbox root, or throw. String resolve only: symlinks are not followed.
export function confinePath(root, p) {
  const base = resolve(root);
  const full = resolve(base, p == null || p === '' ? '.' : String(p));
  if (full !== base && !full.startsWith(base + sep)) {
    throw new Error(`path escapes sandbox: ${p}`);
  }
  return full;
}

const CAP = 8000;
const _cap = (s) => (s.length > CAP ? s.slice(0, CAP) + '\n…[truncated]' : s);

// Each: { schema (OpenAI function), run(args, ctx) -> string }.
export const AGENT_TOOLS = {
  read_file: {
    schema: { type: 'function', function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the sandbox.',
      parameters: { type: 'object', properties: {
        path: { type: 'string', description: 'path relative to the sandbox root' },
      }, required: ['path'] } } },
    async run({ path }, ctx) {
      return _cap(await readFile(confinePath(ctx.sandboxRoot, path), 'utf8'));
    },
  },
  list_dir: {
    schema: { type: 'function', function: {
      name: 'list_dir',
      description: 'List entries in a directory inside the sandbox.',
      parameters: { type: 'object', properties: {
        path: { type: 'string', description: 'directory relative to the sandbox root (default ".")' },
      }, required: [] } } },
    async run({ path }, ctx) {
      const entries = await readdir(confinePath(ctx.sandboxRoot, path ?? '.'), { withFileTypes: true });
      return entries.map(d => (d.isDirectory() ? `${d.name}/` : d.name)).join('\n') || '(empty)';
    },
  },
  web_fetch: {
    schema: { type: 'function', function: {
      name: 'web_fetch',
      description: 'Fetch an http(s) URL and return its text (read-only).',
      parameters: { type: 'object', properties: {
        url: { type: 'string' },
      }, required: ['url'] } } },
    async run({ url }) {
      if (!/^https?:\/\//i.test(String(url))) throw new Error('url must be http(s)');
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      return `HTTP ${res.status}\n${_cap(await res.text())}`;
    },
  },
  send_message: {
    schema: { type: 'function', function: {
      name: 'send_message',
      description: 'Send a WhatsApp message to a chat (by jid).',
      parameters: { type: 'object', properties: {
        chat: { type: 'string', description: 'destination chat jid' },
        text: { type: 'string' },
      }, required: ['chat', 'text'] } } },
    async run({ chat, text }, ctx) {
      if (typeof ctx.sendMessage !== 'function') throw new Error('send_message not wired');
      await ctx.sendMessage(chat, String(text ?? ''));
      return `sent to ${chat}`;
    },
  },
};

// Schemas the model sees: denied tools are hidden.
export function agentToolSchemas(toolsCfg) {
  return Object.entries(AGENT_TOOLS)
    .filter(([name]) => toolMode(toolsCfg, name) !== 'deny')
    .map(([, t]) => t.schema);
}

// Run one tool call with permission gating. ctx: { toolsCfg, sandboxRoot, sendMessage?,
// confirm?(name, args) -> Promise<bool> }. Returns { ok, result }, result always a string.
export async function runAgentTool(name, args, ctx = {}) {
  const tool = AGENT_TOOLS[name];
  if (!tool) return { ok: false, result: `!! unknown tool: ${name}` };
  const mode = toolMode(ctx.toolsCfg, name);
  if (mode === 'deny') return { ok: false, result: `!! tool "${name}" is denied by operator policy` };
  if (mode === 'ask') {
    const approved = typeof ctx.confirm === 'function' ? await ctx.confirm(name, args) : false;
    if (!approved) return { ok: false, result: `!! tool "${name}" not approved by operator` };
  }
  try {
    return { ok: true, result: String(await tool.run(args ?? {}, ctx) ?? '') };
  } catch (e) {
    return { ok: false, result: `!! ${name} failed: ${e?.message ?? e}` };
  }
}
