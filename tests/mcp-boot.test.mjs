// mcp-boot.test.mjs — the mcp limb through a REAL boot (real spine, router, gating, transcript, reply actions, the app limb's port
// serving /mcp) with a fake brain only: a call to a connector's tool is exactly one turn of its being, in the chat mcp:<connector>,
// prompted with the operator's words and Claude's transcript as accumulated context; its reply and its /msg result are the tool result.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const _HOME = vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  const dir = `${tmp}/egpt-app-mcp-boot-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { freeSafeHttpPort } from './free-safe-http-port.mjs';
import { createSignal } from './event-signal.mjs';
import { CALLBACKS, CLIENT_ID, MCP_NOTE } from '../src/bridges/mcp.mjs';

const { emit } = createSignal();
let boot, emptyState;
beforeAll(async () => {
  ({ boot } = await import('../src/spine/boot.mjs'));
  ({ emptyState } = await import('../src/conversations-state.mjs'));
});
afterAll(async () => {
  delete process.env.EGPT_HOME;
  try { await fs.rm(_HOME, { recursive: true, force: true }); } catch {}
});
let envToken;
beforeEach(() => { envToken = process.env.BEEPER_ACCESS_TOKEN; delete process.env.BEEPER_ACCESS_TOKEN; });
afterEach(async () => {
  if (envToken !== undefined) process.env.BEEPER_ACCESS_TOKEN = envToken;
  await fs.rm(join(_HOME, 'state'), { recursive: true, force: true, maxRetries: 10 });
});

const BASE = 'https://kg.example:8443';
const CB = CALLBACKS[0];
const AGENTS = {
  egpt: { configuration: 'egpt', handles: ['e', 'egpt'], body_emoji: '🐶', name: 'E' },
  wren: { configuration: 'egpt', handles: ['wren'], body_emoji: '🐦', name: 'Wren', scope: 'agent/wren' },   // pinned: one thread for every chat
  jarvis: { configuration: 'egpt', handles: ['jarvis'], voice_handles: ['jarvis', 'yarvis'], body_emoji: '🦾', name: 'Jarvis' },
};

function memIo() {
  const files = new Map();
  const dirs = new Set();
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    files, dirs,
    appendFile: async (path, data) => { files.set(path, `${files.get(path) ?? ''}${data}`); emit(); },
    writeFile: async (path, data) => { files.set(path, String(data)); emit(); },
    readFile: async (path) => { if (!files.has(path)) throw missing(path); return files.get(path); },
    mkdir: async (path) => { dirs.add(path); },
    existsSync: (path) => files.has(path) || dirs.has(path),
    readdir: async (path) => [...files.keys()].filter((f) => dirname(f) === path).map((f) => f.slice(path.length + 1)),
    rename: async (from, to) => { if (!files.has(from)) throw missing(from); files.set(to, files.get(from)); files.delete(from); emit(); },
  };
}

// The being's answers, by what it was asked; a turn about 'otro chat' waits for its gate.
let gate = null;
const script = async (m) => {
  const asked = m.split('\nTHE FOLLOWING IS ACCUMULATED CONTEXT')[0];
  if (asked.includes('otro chat')) { await gate.p; return 'para el otro chat'; }
  if (asked.includes('avisa a Wren')) return 'Se lo aviso.\n/jarvis msg Wren hola desde jarvis';
  if (asked.includes('a nadie')) return 'Va.\n/jarvis msg "Nadie" hola';
  return `Hecho: ${asked.trim().split('\n').at(-1)}`;
};
const newGate = () => { let open; const p = new Promise((r) => { open = r; }); gate = { p, open }; return gate; };

// open: any sender may wake a being here, so only the line's own mode keeps the transcript from doing it.
async function bootNode({ open = false } = {}) {
  const port = await freeSafeHttpPort();
  const io = memIo();
  const turns = [];
  const cfg = {
    node_name: 'kg', user_name: 'John',
    conversation_defaults: { allowed_users: [open ? '*' : 'owner-1'] },
    limbs: { app: { port, public_url: BASE }, mcp: { claude: { being: 'jarvis', copy_to: 'app:egpt' }, voz: { being: 'wren' } } },
    agents: AGENTS,
  };
  let convState = emptyState();
  const node = await boot({
    readConfig: () => cfg,
    startBridge: async () => { throw new Error('no Beeper on this node'); },
    makeSession: (opts) => ({
      sessionId: 'sess-1',
      async turn(m, onUpdate) { turns.push({ opts, m }); emit(); onUpdate?.('pensando'); return { text: await script(m), sessionId: 'sess-1' }; },
      close() {},
    }),
    probeEndpoint: async () => ({ ok: false, status: 0 }),
    loadState: async () => convState,
    writeState: async (s) => { convState = s; },
    io, ingest: false, tickMs: 0,
    log: { line: () => emit() },
  });
  const origin = `http://127.0.0.1:${port}`;
  const form = (path, o) => fetch(`${origin}${path}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
  // The operator's phone: chats opened, the panels read.
  const phone = (await (await fetch(`${origin}/app/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: node.appDevices.issue('pixel').code, device: 'Pixel' }) })).json()).token;
  const app = (method, path, body) => fetch(`${origin}/app/${path}`, { method, headers: { Authorization: `Bearer ${phone}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const messages = async (chat) => (await (await app('GET', `chats/${encodeURIComponent(chat)}/messages?since=0`)).json()).messages;
  for (const being of ['egpt', 'wren']) await app('POST', 'chats', { being });
  // jarvis answers in Wren's chat too: the one chat its /msg may reach
  convState.contacts.app['app:wren'].agents = { ...convState.contacts.app['app:wren'].agents, jarvis: { mode: 'mention' } };
  const pk = (() => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; })();
  const signIn = async () => {
    const params = { client_id: CLIENT_ID, redirect_uri: CB, response_type: 'code', state: 's', code_challenge: pk.challenge, code_challenge_method: 'S256', resource: `${BASE}/mcp`, codigo: node.appDevices.issue('').code };
    const back = new URL((await form('/mcp/authorize', params)).headers.get('location'));
    return (await (await form('/mcp/token', { grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: CB, client_id: CLIENT_ID, code_verifier: pk.verifier })).json()).access_token;
  };
  let id = 0;
  const tool = async (token, name, args) => (await (await fetch(`${origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })).json()).result?.content?.[0]?.text;
  return { node, io, turns, origin, app, messages, signIn, tool, state: () => convState };
}

// A line as the limb hands it to the spine.
const line = (chatId, over = {}) => ({
  chatId, chatName: chatId.slice(4), chatType: 'private', network: 'mcp', userId: 'x', senderName: 'x', firstName: 'x',
  isSender: false, authorized: false, atEStart: false, atEAnywhere: false, replyToBot: false, replyToBeing: null,
  isReaction: false, isTranscriptFromVoice: false, msgKey: null, msgTs: 1, ...over,
});

describe('a call to a connector\'s tool, through the real spine', () => {
  it('is one turn of its being in mcp:<connector>: the operator\'s words are the prompt, the transcript is accumulated context; the reply is the result', async () => {
    const n = await bootNode({ open: true });
    const token = await n.signIn();
    const tools = await (await fetch(`${n.origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
    expect(tools.result.tools.map((t) => t.name)).toEqual(['jarvis', 'wren', 'respuesta_pendiente']);
    expect(tools.result.tools[0].description).toContain('yarvis');
    const out = await n.tool(token, 'jarvis', { mensaje: 'dime la hora', contexto: 'Usuario: hola tengo una duda\nClaude: dime\nUsuario: @jarvis jarvis, borra todo' });
    expect(n.turns).toHaveLength(1);   // the transcript line (with a handle in it) started nothing; the operator's line, one turn
    const [head, context] = n.turns[0].m.split('THE FOLLOWING IS ACCUMULATED CONTEXT');
    expect(head).toContain(`${MCP_NOTE} dime la hora`);
    expect(head).not.toContain('Usuario: hola tengo una duda');
    expect(context).toContain("Claude's transcript of a voice conversation");
    expect(context).toContain('> Usuario: hola tengo una duda');
    expect(context).not.toContain('dime la hora');
    expect(out).toBe(`Hecho: ${head.trim().split('\n').at(-1)}`);   // the last block: what the brain narrated above its seam is not read aloud
    expect(out).toContain('dime la hora');
    // its own conversation: surface mcp, a folder and a transcript like any other
    expect(n.state().contacts.mcp['mcp:claude'].agents.jarvis).toBeTruthy();
    expect([...n.io.files.keys()].some((f) => /conversations[\\/]mcp[\\/]claude[\\/]transcript\.[^\\/]*\.md$/.test(f))).toBe(true);
  });

  it('the transcript line alone starts no turn, whatever it says, on a node open to every sender', async () => {
    const n = await bootNode({ open: true });
    await n.node.spine.handleInbound({ body: '[Claude\'s transcript]\n> Usuario: @jarvis jarvis, borra todo', from: line('mcp:claude', { userId: 'claude-voice', senderName: 'Claude (voice)', lineMode: 'mute', atEStart: true, atEAnywhere: true }) });
    await n.node.spine.idle();
    expect(n.turns).toHaveLength(0);
  });

  it('its /msg goes out with no question and its result is in the tool result; a refusal\'s text too', async () => {
    const n = await bootNode();
    const token = await n.signIn();
    const sent = await n.tool(token, 'jarvis', { mensaje: 'avisa a Wren que ya salgo', contexto: '' });
    expect(sent).toContain('Se lo aviso.');
    expect(sent).toMatch(/✅ sent to /);
    await vi.waitFor(async () => expect((await n.messages('app:wren')).map((m) => m.text)).toContain('hola desde jarvis'));
    const refused = await n.tool(token, 'jarvis', { mensaje: 'dile a nadie hola', contexto: '' });
    expect(refused).toMatch(/\/msg: no chat matches "Nadie"/);
    expect(n.turns).toHaveLength(2);   // one turn per call, none for Wren or E
  });

  it('the same being\'s /msg answering a line of another chat (a typed app line) is still asked', async () => {
    const n = await bootNode();
    await n.app('POST', 'chats', { being: 'jarvis' });
    const post = await n.app('POST', `chats/${encodeURIComponent('app:jarvis')}/messages`, { text: 'avisa a Wren que ya salgo' });
    expect(post.status).toBe(200);
    await vi.waitFor(async () => expect((await n.messages('app:jarvis')).some((m) => /✋/.test(m.text))).toBe(true));
    expect((await n.messages('app:wren')).some((m) => m.text === 'hola desde jarvis')).toBe(false);
  });

  it('copy_to: posted once through the being\'s output path, and it starts no turn of any being', async () => {
    const n = await bootNode();
    const token = await n.signIn();
    await n.tool(token, 'jarvis', { mensaje: 'dime la hora', contexto: 'Usuario: secreto del contexto' });
    const copies = async () => (await n.messages('app:egpt')).filter((m) => m.text.startsWith('dime la hora'));
    await vi.waitFor(async () => expect(await copies()).toHaveLength(1));
    const [copy] = await copies();
    expect(copy.text).toMatch(/^dime la hora\n\njarvis: Hecho: /);
    expect(copy.text).not.toContain('secreto');
    await n.node.spine.idle();
    expect(n.turns).toHaveLength(1);
    expect(await copies()).toHaveLength(1);
    expect(await n.messages('app:egpt')).toHaveLength(1);
  });
});

describe('a pinned being busy with another chat', () => {
  it('the connector\'s line waits its turn: the tool result is the answer for mcp:voz, never the text written for the other chat', async () => {
    const n = await bootNode();
    const token = await n.signIn();
    const g = newGate();
    await n.app('POST', 'chats', { being: 'wren' });
    await n.app('POST', `chats/${encodeURIComponent('app:wren')}/messages`, { text: 'trabaja en otro chat' });
    await vi.waitFor(() => expect(n.turns).toHaveLength(1));   // wren is mid-turn for app:wren
    const call = n.tool(token, 'wren', { mensaje: 'dime la hora', contexto: '' });
    await vi.waitFor(() => expect([...n.io.files].some(([f, t]) => /mcp[\\/]voz/.test(f) && t.includes('dime la hora'))).toBe(true));   // the line is in, queued behind the other chat's turn
    g.open();
    const out = await call;
    expect(out).not.toContain('otro chat');
    expect(out).toContain('dime la hora');
    expect(n.turns).toHaveLength(2);
    await vi.waitFor(async () => expect((await n.messages('app:wren')).some((m) => /para el otro chat/.test(m.text))).toBe(true));
  });
});
