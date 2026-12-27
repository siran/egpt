// pi-cli-session.mjs — a resident Pi session: a real coding harness (read/bash/edit/write) driving the
// local model. `pi --mode rpc` speaks JSONL over stdio.
// Two traps: the terminal event is `agent_settled`, not `agent_end` (retry or compaction may follow), and
// framing is LF-only, so no readline (it also splits on U+2028/U+2029, legal inside JSON strings).
// Interface for warm-sessions.mjs: turn(message, onUpdate) → { text, sessionId }, close().
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lowerChild } from './process-priority.mjs';

// The bridge writes a saved attachment into the message body as `[saved: media/…]`, relative to the
// conversation folder (this session's cwd).
const SAVED_MEDIA = /\[saved:\s*([^\]]+)\]/g;
const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
// Pi's built-in tool names (not Claude's).
const PI_TOOLS = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
const MAX_IMAGES = 3;   // per turn
const MAX_IMAGE_BYTES = 6_000_000;

export function imagesFromMessage(message, cwd, { read = readFileSync, log = () => {} } = {}) {
  if (!cwd) return [];
  const out = [];
  for (const m of String(message ?? '').matchAll(SAVED_MEDIA)) {
    if (out.length >= MAX_IMAGES) break;
    const rel = m[1].trim();
    const dot = rel.lastIndexOf('.');
    const mimeType = dot < 0 ? null : IMAGE_EXT[rel.slice(dot).toLowerCase()];
    if (!mimeType) continue;                                  // video/audio/docs: not for the vision head
    try {
      const buf = read(join(cwd, rel));
      if (buf.length > MAX_IMAGE_BYTES) { log(`pi-cli: image too large, skipped: ${rel}`); continue; }
      out.push({ type: 'image', data: buf.toString('base64'), mimeType });
    } catch (e) { log(`pi-cli: image unreadable, skipped: ${rel} — ${e?.message ?? e}`); }
  }
  return out;
}

const PI_PKG = ['@earendil-works', 'pi-coding-agent', 'dist', 'cli.js'];
// Under the sandbox the leased account may not lstat() the path's ancestors, which Node's resolution does:
// both flags are needed (CJS entry and ESM loader).
const NODE_FLAGS = ['--preserve-symlinks', '--preserve-symlinks-main'];
function resolvePiCommand(explicit) {
  if (explicit) return { bin: explicit, prefix: [] };
  if (process.env.EGPT_PI_BIN) return { bin: process.env.EGPT_PI_BIN, prefix: [] };
  if (process.platform === 'win32' && process.env.APPDATA) {
    const js = join(process.env.APPDATA, 'npm', 'node_modules', ...PI_PKG);
    try { if (existsSync(js)) return { bin: process.execPath, prefix: [...NODE_FLAGS, js] }; } catch { /* PATH fallback */ }
  }
  const unixJs = join(homedir(), '.npm-global', 'lib', 'node_modules', ...PI_PKG);
  try { if (existsSync(unixJs)) return { bin: process.execPath, prefix: [...NODE_FLAGS, unixJs] }; } catch { /* PATH fallback */ }
  return { bin: 'pi', prefix: [] };
}

export function createPiCliSession(options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  const _spawn = options.spawn || nodeSpawn;   // injectable for tests
  const { bin, prefix } = resolvePiCommand(options.bin);
  // Pi never tells the client which session it minted, so pin an id here and report it: `--session-id`
  // resumes it or creates it. Without it every turn looks fresh and is seeded with identity again.
  const sessionId = options.sessionId ?? randomUUID();

  let proc = null;
  let stdoutBuf = '';
  let stderrBuf = '';
  let pending = null;   // { resolve, reject, onUpdate, acc }
  let closed = false;
  let nextId = 1;

  function failPending(err) {
    if (!pending) return;
    const { reject } = pending;
    pending = null;
    reject(err);
  }

  // Pi blocks on a dialog until answered and there is no human behind it, so answer automatically; the
  // gate is the OS sandbox plus access_level / allowed_users.
  function answerDialog(ev) {
    const id = ev?.id;
    if (id == null) return;
    const reply = ev.method === 'confirm'
      ? { type: 'extension_ui_response', id, confirmed: options.autoApprove !== false }
      : { type: 'extension_ui_response', id, cancelled: true };   // select/input/editor: no human to ask
    onLog(`pi-cli: dialog ${ev.method} -> ${JSON.stringify(reply)}`);
    try { proc?.stdin?.write(JSON.stringify(reply) + '\n'); } catch (e) { onLog(`pi-cli: dialog reply failed: ${e?.message ?? e}`); }
  }

  function handleEvent(ev) {
    if (ev.type === 'extension_ui_request') { answerDialog(ev); return; }
    if (!pending) return;
    if (ev.type === 'message_update') {
      const d = ev.assistantMessageEvent;
      if (d && d.type === 'text_delta' && typeof d.delta === 'string') {
        pending.acc += d.delta;
        try { pending.onUpdate(pending.acc); } catch (e) { onLog(`pi-cli: onUpdate threw: ${e?.message ?? e}`); }
      }
      return;
    }
    // the last assistant message decides (a retry replaces a failed one)
    if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
      pending.failed = ev.message.stopReason === 'error' ? (ev.message.errorMessage || 'error') : null;
      return;
    }
    // not agent_end
    if (ev.type === 'agent_settled') {
      const { resolve, acc, failed } = pending;
      pending = null;
      resolve({ text: acc, sessionId, ...(failed ? { failed: true, failReason: `stopReason error: ${failed}` } : {}) });
    }
  }

  function onStdout(chunk) {
    stdoutBuf += chunk.toString('utf8');
    let i;
    // LF only
    while ((i = stdoutBuf.indexOf('\n')) >= 0) {
      let line = stdoutBuf.slice(0, i);
      stdoutBuf = stdoutBuf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);   // tolerate CRLF
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { onLog(`pi-cli: unparsable line: ${line.slice(0, 120)}`); continue; }
      handleEvent(ev);
    }
  }

  function spawnProc() {
    // Sessions go in the conversation folder: a sandboxed turn cannot write pi's config dir.
    // -nc: no AGENTS.md / CLAUDE.md discovery; the brief arrives via --append-system-prompt.
    const args = [...prefix, '--mode', 'rpc', '--offline', '-nc'];
    const sessionDir = options.sessionDir || (options.cwd ? join(options.cwd, 'pi-sessions') : null);
    if (sessionDir) args.push('--session-dir', sessionDir);
    if (options.provider) args.push('--provider', options.provider);
    if (options.model) args.push('--model', options.model);
    args.push('--session-id', String(sessionId));
    if (options.thinking) args.push('--thinking', String(options.thinking));
    // All or nothing: a Claude tool list partly matches pi's names and would leave it read-only.
    const asked = (options.allowedTools ?? []).map((t) => String(t).toLowerCase());
    if (asked.length && asked.every((t) => PI_TOOLS.has(t))) args.push('--tools', asked.join(','));
    else if (asked.length) {
      onLog(`pi-cli: allowed_tools is not a pi tool list (${options.allowedTools.join(',')}) — leaving pi's defaults enabled`);
    }
    // eGPT's persona and action vocabulary (/media, /react, …). Passed as text: the flag does not read files.
    if (options.appendSystemPrompt) {
      args.push('--append-system-prompt', String(options.appendSystemPrompt));
    }
    onLog(`pi-cli: spawn ${bin} ${args.join(' ')}`);
    const p = _spawn(bin, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    lowerChild(p.pid, { onLog, setPriority: options.setPriority });
    p.stdout?.on('data', onStdout);
    p.stderr?.on('data', (c) => { stderrBuf = (stderrBuf + c.toString('utf8')).slice(-4000); });
    p.on('exit', (code) => {
      proc = null;
      failPending(new Error(`pi-cli: process exited (${code})${stderrBuf ? ` — ${stderrBuf.slice(-300)}` : ''}`));
    });
    p.on('error', (e) => { proc = null; failPending(new Error(`pi-cli: ${e?.message ?? e}`)); });
    return p;
  }

  return {
    turn(message, onUpdate = () => {}) {
      if (closed) return Promise.reject(new Error('pi-cli: session closed'));
      if (pending) return Promise.reject(new Error('pi-cli: a turn is already in flight (the pool must serialize per key)'));
      if (!proc) proc = spawnProc();
      return new Promise((resolve, reject) => {
        pending = { resolve, reject, onUpdate, acc: '' };
        try {
          // images ride on the same prompt command
          const cmd = { id: nextId++, type: 'prompt', message: String(message ?? '') };
          const imgs = Array.isArray(options.images) && options.images.length
            ? options.images
            : imagesFromMessage(message, options.cwd, { log: onLog });
          if (imgs.length) cmd.images = imgs;
          proc.stdin.write(JSON.stringify(cmd) + String.fromCharCode(10));
        } catch (e) {
          failPending(new Error(`pi-cli: write failed: ${e?.message ?? e}`));
        }
      });
    },
    close() {
      closed = true;
      failPending(new Error('pi-cli: session closed'));
      try { proc?.stdin?.end(); } catch { /* already closing */ }
      try { proc?.kill?.(); } catch { /* already closing */ }
      proc = null;
    },
    get sessionId() { return sessionId; },
  };
}
