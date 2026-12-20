// brainpool (the Brain port): warm key, session resume/persist, the §7
// context-overflow backstop (reset + retry once fresh), and the identity kickoff
// (fresh thread → first turn wrapped with the feed; resumed thread → raw).
// Against a fake warm pool + in-memory conv-state. No claude, no spawn.
import { describe, it, expect, vi } from 'vitest';
import { createBrainPool, parseWarmBlock, resolveBeingDef, resolveDefaultBrainDef, resolveSandboxed, globalReadPathsOf, sandboxOauthTokenOf } from '../src/spine/brainpool.mjs';
import { createWarmPool } from '../src/warm-sessions.mjs';
import { createPiCliSession } from '../src/pi-cli-session.mjs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { loadPermissionLevel, ACCESS_LEVELS, isAccessLevel } from '../src/spine/permission-levels.mjs';
import { createContacts } from '../src/spine/contacts.mjs';
import { createBrains } from '../src/spine/brains.mjs';
import { ConversationRoom } from '../src/room-core.mjs';
import { buildClaudeArgs, DEFAULT_ALLOWED_TOOLS } from '../src/claude-args.mjs';
import { emptyState, getBeing, getContact, ensureContact, recordThread, patchBeing, slugDir, fillCardPlaceholders } from '../src/conversations-state.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// A fake warm pool that records run() calls and lets a test script the results.
function fakePool(scriptedResults, { steerTakes = true } = {}) {
  const calls = [], evicted = [], steered = [];
  let i = 0;
  return {
    calls, evicted, steered,
    run(key, message, onPartial, opts) {
      calls.push({ key, message, brainOptions: opts.brainOptions, klass: opts.klass, idleTtlMs: opts.idleTtlMs });
      const r = scriptedResults[Math.min(i, scriptedResults.length - 1)]; i++;
      return typeof r === 'function' ? r() : Promise.resolve(r);
    },
    // The real pool's injected-or-nothing weave (warm-sessions `steer`): `false` for nothing
    // handed over, else `{ ack }` — the session's later word on whether the MODEL took it
    // (2026-09-09). It NEVER runs a turn, so a `false` here must leave `calls` untouched.
    async steer(key, message) { steered.push({ key, message }); return steerTakes ? { ack: Promise.resolve({ ok: true }) } : false; },
    evict(key) { evicted.push(key); },
  };
}

const ev = { surface: 'whatsapp', chatId: '!room:beeper.com', chatName: 'SPOILER', line: 'An@[SPOILER].wa (14:05) #m1: hola', body: 'hola' };

function harness(scriptedResults, { config = {}, isOverflow, isDeadSession, loadFeed, loadManifest, loadAutoLayer, labelOf, seedSession, seedMode, seedAgents, brains, afterTurn, io, seedLayers, resolveConfig, loadPermission, skipAccessLevelDefault, poolOverride, readyConfig, onLog, onAlert, noticeTo, steerTakes, platform, beingLink, recordTurn } = {}) {
  let state = emptyState();
  if (seedSession || seedMode || seedAgents) {   // pre-register the contact (WITH a stored thread, an E mode, and/or per-being pins)
    const ens = ensureContact(state, ev.surface, ev.chatId, { pushedName: ev.chatName, slugHint: ev.chatName });
    state = ens.state;
    // Seed the persona's `agents.e` block (phase 1, operator 2026-08-14: the ONE per-being
    // home — the brainpool defaults defaultKey to 'e', so 'e' is the persona here). There is
    // no more `readonly` to seed: engine/model/effort/tools always resolve fresh from config.
    if (seedSession) state = recordThread(state, ev.surface, ev.chatId, seedSession, undefined, 'e');
    if (seedMode) state = patchBeing(state, ev.surface, ev.chatId, 'e', { mode: seedMode });   // e.g. 'auto'
    // seedAgents: { <being>: {<fields>}, ... } — one or more beings' agents.<being> blocks,
    // merged field-wise over anything seedSession/seedMode already wrote.
    if (seedAgents) {
      for (const [being, fields] of Object.entries(seedAgents)) state = patchBeing(state, ev.surface, ev.chatId, being, fields);
    }
  }
  // poolOverride: a REAL createWarmPool, for the one test that has to see the warm
  // process reused across turns (the fake pool has no session lifetime of its own).
  const pool = poolOverride ?? fakePool(scriptedResults, { steerTakes: steerTakes ?? true });
  const loadState = async () => state;
  const writeState = async (s) => { state = s; };
  // resolveBeingDef (phase 2, operator 2026-08-14: "remove the concept of siblings") needs an
  // agents()[<being>] ENTRY to exist before it will even attempt brains.resolve — mirroring
  // boot.mjs's guarantee that defaultKey's own agents() entry always exists (the persona
  // agent, `default: true`, a fatal boot error otherwise). Most tests below only care what
  // def the injected `brains` mock resolves to, not the agents-block shape, so a minimal
  // stand-in `agents.e` entry is synthesized here when the test's own config doesn't declare
  // one; a test that supplies its OWN config.agents (persona OR sibling) is left exactly as
  // given.
  const cfg = config.agents ? config : { ...config, agents: { e: {} } };
  // STRUCTURAL SAFETY GATE FIXTURE DEFAULT (operator 2026-08-16): brainpool.turn() now refuses
  // to run any being whose resolved accessLevel isn't 'all'/'regular' at either tier — see the
  // STRUCTURAL SAFETY GATES block in brainpool.mjs. Almost every test in this file exercises
  // UNRELATED behavior and never meant to set one, so default every agents.<being> entry's
  // conversation_defaults.access_level to 'regular' (the confined tier — never touches
  // dangerously_skip_permissions/allowed_tools semantics on its own) unless the test's OWN config already pins a
  // global access_level for that being, or seedAgents already pins a PER-CONVERSATION one (which
  // would win anyway). A test that exercises accessLevel/allowed_users semantics ITSELF passes
  // skipAccessLevelDefault to opt out and sets its own.
  if (!skipAccessLevelDefault) {
    const agents2 = { ...cfg.agents };
    for (const being of Object.keys(agents2)) {
      const a = agents2[being] ?? {};
      if (a.conversation_defaults?.access_level == null && seedAgents?.[being]?.access_level == null) {
        agents2[being] = { ...a, conversation_defaults: { ...a.conversation_defaults, access_level: 'regular' } };
      }
    }
    cfg.agents = agents2;
  }
  const brain = createBrainPool({
    pool,
    getConfig: () => cfg,
    contacts: createContacts({ loadState, writeState, io: { mkdir: async () => {} } }),
    loadState,
    writeState,
    // don't touch disk; writeFile is a no-op so the stats.yaml thread-mirror stays
    // in-memory (never writes into a real profile folder)
    io: io ?? { mkdir: async () => {}, readFile: async () => null, writeFile: async () => {} },
    // the config RESOLVER's per-entity lookup — default: nothing resolved anywhere, so no
    // warm override (the class TTL applies)
    resolveConfig: resolveConfig ?? (() => ({})),
    ...(readyConfig ? { readyConfig } : {}),
    loadFeed: loadFeed ?? (async () => ''),        // default: no folder feed
    ...(labelOf ? { labelOf } : {}),               // being -> display name, fed to the card as {{agent_name}} (default: '' — the line drops)
    loadManifest: loadManifest ?? (async () => ''),// default: no manifest → raw line (focus on warm logic)
    ...(seedLayers ? { seedLayers } : {}),         // the directives/ copy (default: the real seeder)
    ...(loadAutoLayer ? { loadAutoLayer } : {}),   // the mode:auto operator-role layer (default: real file)
    ...(brains ? { brains } : {}),                 // omit → falls back to a bare ccode def
    ...(afterTurn ? { afterTurn } : {}),
    ...(isOverflow ? { isOverflow } : {}),
    ...(isDeadSession ? { isDeadSession } : {}),
    // Default: a NO-OP (unless the test injects its own) — since accessLevel is now always
    // 'all'/'regular' (see the default above), the ACCESS-LEVEL OVERRIDE block in turn() is now
    // unconditionally reachable; without this, createBrainPool's OWN default
    // (loadPermissionLevel, the REAL config/permissions/*.md reader) would clobber a test's
    // carefully-crafted def with a real permissions grant. The one test that wants the real
    // reader (the "end-to-end with the REAL config/permissions/*.md files" test) injects
    // loadPermissionLevel itself.
    loadPermission: loadPermission ?? (() => null),
    ...(onLog ? { onLog } : {}),                   // the diagnostic sink (allow_new_input validation)
    ...(onAlert ? { onAlert } : {}),               // the OPERATOR channel — the small set of events worth waking someone for (thread loss)
    ...(noticeTo ? { noticeTo } : {}),             // (text, being) -> one line in the admin channel — the compaction notice
    ...(platform ? { platform } : {}),             // 'win32' | 'linux' | ... — drives the PLATFORM-AWARE `sandboxed` default below (omit → this host's real process.platform)
    ...(beingLink ? { beingLink } : {}),           // the being link (src/spine/being-link.mjs) — omit → no boxed turn is handed a mint handle
    ...(recordTurn ? { recordTurn } : {}),         // the agent usage recorder (omit → the real one, through `io`)
  });
  return { brain, pool, getState: () => state, setState: (s) => { state = s; } };
}

describe('brainpool.turn', () => {
  it('builds the e:ccode:<surface>:<slug> key, klass conversation, sends the dispatch line', async () => {
    const { brain, pool, getState } = harness([{ text: 'hi there', sessionId: 'sid-1' }]);
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('hi there');
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].key).toMatch(/^e:ccode:whatsapp:SPOILER$/);
    expect(pool.calls[0].klass).toBe('conversation');
    expect(pool.calls[0].message).toBe(ev.line);   // no feed configured → raw line
    expect(getBeing(getState(), 'whatsapp', '!room:beeper.com', 'e').threadId).toBe('sid-1');
  });

  it('evict(being, ev) drops EXACTLY the warm key the conversation last ran (DEFECT 2 timeout hook)', async () => {
    const { brain, pool } = harness([{ text: 'hi', sessionId: 'sid-1' }]);
    await brain.turn('e', ev);
    const key = pool.calls[0].key;                 // e:ccode:whatsapp:SPOILER-<digits>
    brain.evict('e', ev);
    expect(pool.evicted).toEqual([key]);
    // a conversation that never ran → no-op (nothing to evict)
    brain.evict('e', { ...ev, chatId: '!never:beeper.com' });
    expect(pool.evicted).toEqual([key]);
  });

  // /agents compact|stop (operator 2026-10-15): the same lastKeyByConv lookup evict uses.
  it('warmKey(being, ev) answers the key the conversation last ran; null when it never ran', async () => {
    const { brain, pool } = harness([{ text: 'hi', sessionId: 'sid-1' }]);
    expect(brain.warmKey('e', ev)).toBe(null);
    await brain.turn('e', ev);
    expect(brain.warmKey('e', ev)).toBe(pool.calls[0].key);
  });

  // A background task finished on a warm key (2026-10-15): the same map read backwards names the
  // being and conversation to wake.
  it('convOfKey(key) answers the being + conversation that key last ran for; null for a key never run', async () => {
    const { brain, pool } = harness([{ text: 'hi', sessionId: 'sid-1' }]);
    expect(brain.convOfKey('nope')).toBe(null);
    await brain.turn('e', ev);
    expect(brain.convOfKey(pool.calls[0].key)).toEqual({ being: 'e', surface: 'whatsapp', chatId: '!room:beeper.com' });
  });

  // warm.keep (operator 2026-10-22): the pool asks per key, so the answer is read live from the
  // resolver, for the same conversation dir the turn's own warm.idle_ttl is read for.
  it('keepsWarm(key) reads warm.keep for that key\'s conversation, live', async () => {
    const asked = [];
    let doc = {};
    const { brain, pool } = harness([{ text: 'hi', sessionId: 'sid-1' }], { resolveConfig: (dir) => { asked.push(dir); return doc; } });
    await brain.turn('e', ev);
    const turnDirs = asked.splice(0);
    expect(brain.keepsWarm(pool.calls[0].key)).toBe(false);
    doc = { warm: { keep: true } };
    expect(brain.keepsWarm(pool.calls[0].key)).toBe(true);
    expect([...new Set(asked)]).toEqual([...new Set(turnDirs)]);
  });

  it('stop(being, ev) interrupts EXACTLY that key through the pool; a conversation that never ran stops nothing', async () => {
    const { brain, pool } = harness([{ text: 'hi', sessionId: 'sid-1' }]);
    const interrupted = [];
    pool.interrupt = async (k) => { interrupted.push(k); return { stopped: 'interrupt' }; };
    expect(await brain.stop('e', ev)).toEqual({ stopped: false });
    await brain.turn('e', ev);
    expect(await brain.stop('e', ev)).toEqual({ stopped: 'interrupt' });
    expect(interrupted).toEqual([pool.calls[0].key]);
    expect(pool.evicted).toEqual([]);
  });

  it('resumes the stored session: 2nd turn passes sessionId from the 1st', async () => {
    const { brain, pool } = harness([{ text: 'a', sessionId: 'sid-1' }, { text: 'b', sessionId: 'sid-1' }]);
    await brain.turn('e', ev);
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sessionId).toBe(null);    // first turn: no prior session
    expect(pool.calls[1].brainOptions.sessionId).toBe('sid-1'); // second turn resumes it (arms the re-pin guard)
  });

  // --- brain registry: resolved FRESH every turn (phase 1, operator 2026-08-14 — no more
  //     per-conversation freeze). The def is never written back into the registry any more;
  //     these lock what the RUN itself carries. ---
  // contract 12.2
  it('resolves the default brain from the registry, keys the warm entry by its engine', async () => {
    const brains = { resolve: () => ({ name: 'default', type: 'codex', model: 'gpt-5.4-mini', allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    expect(pool.calls[0].key).toMatch(/^e:codex:whatsapp:SPOILER$/);       // engine from the brain, not hardcoded ccode
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'gpt-5.4-mini', allowedTools: DEFAULT_ALLOWED_TOOLS });
  });

  // contract 12.3
  it('DETERMINISM: a def with model:null/effort omitted runs on the deterministic fallback, never null (operator 2026-07-02)', async () => {
    const brains = { resolve: () => ({ name: 'default', type: 'ccode', model: null, allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.model).toBe('sonnet');    // deterministic fallback (def.model was null)
    expect(pool.calls[0].brainOptions.effort).toBe('high');     // deterministic fallback (def.effort absent)
  });

  it('a type def with concrete model/effort runs on those exact values (fallback only fills the gaps)', async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'opus', effort: 'low', allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'opus', effort: 'low' });
  });

  it('mirrors a freshly-minted thread into the per-chat stats file (branch history) via the injected io', async () => {
    const writes = [];
    const io = { mkdir: async () => {}, readFile: async () => null, writeFile: async (p, data) => writes.push({ p, data }) };
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-new' }], { io });
    await brain.turn('e', ev);
    // stats now live at state/stats/<surface>/<chatId>.yaml — the file IS <chatId>.yaml, not 'stats.yaml'.
    const statsWrite = writes.find((w) => String(w.p).endsWith(`${ev.chatId}.yaml`));
    expect(statsWrite).toBeTruthy();
    expect(statsWrite.data).toContain('sid-new');   // the new thread id appended to threads:
    expect(statsWrite.data).toContain('threads:');
  });

  it('kickoff feed comes from the TYPE def\'s personality (def.personality reaches loadFeed, not the conversation)', async () => {
    const seen = [];
    const brains = { resolve: () => ({ name: 'default', type: 'ccode', personality: 'custom' }) };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], {
      brains,
      loadFeed: async (p) => { seen.push(p); return `feed-for-${p}`; },
    });
    await brain.turn('e', ev);
    expect(seen).toEqual(['custom']);            // the agent-type def's personality, not 'default'
  });

  // ── 00-identity AS A TEMPLATE (operator 2026-09-01) ────────────────────────────────────
  // "we can have it even as a template file with <node_name>, <agent_name>... this helps when
  // egpt is used by other users, they only configure the name in config.yaml for their agents".
  //
  // THE LIVE BUG: do's persona is an eGPT instance NAMED `don` on node `do`; its hand-written
  // identity file said "I am don" and the model STILL answered "Sí, soy eGPT — este hilo es mi
  // nodo, no el de Don". A card that can only ASSERT a name is not the agent's own identity, so
  // every node hand-edited its copy and they drifted. The feed config now carries WHICH agent is
  // being fed — the one thing the node config could never say — so ONE shipped card is right
  // everywhere. {{node_name}} needed nothing: the whole node config was already passed.
  it('the kickoff feed config carries the ANSWERING agent\'s own name + handles, beside its node', async () => {
    let seenCfg = null;
    const config = {
      node_name: 'do',
      agents: { egpt: { name: 'don', handles: ['d', 'don'], fallback_handle: { handle: 'e', unless_present: '+15550100002' } } },
    };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], {
      config,
      labelOf: (b) => config.agents[b]?.name ?? '',
      loadFeed: async (_p, cfg) => { seenCfg = cfg; return 'FEED'; },
    });
    await brain.turn('egpt', ev);
    expect(seenCfg.agent_name).toBe('don');              // the `name:`, NOT the map key `egpt` — the whole bug
    // NO agent_handles (operator 2026-09-01): the router decides who wakes, so the card does not
    // tell the model its own tokens — and it would have stated the CONDITIONAL fallback flatly.
    expect('agent_handles' in seenCfg).toBe(false);
    expect(seenCfg.node_name).toBe('do');                // the node config still rides along untouched
    // Rendered, that is an identity card that says who it is and where it lives.
    expect(fillCardPlaceholders('I am {{agent_name}} on {{node_name}}.', seenCfg))
      .toBe('I am don on do.');
  });

  it('an agent with NO name: renders the {{agent_name}} line AWAY, never an empty stamp', async () => {
    let seenCfg = null;
    // No `name:` — labelOf resolves '' by contract (it never falls back to the map key, c346d8e).
    const config = { node_name: 'kg', agents: { nameless: { handles: ['n'] } } };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], {
      config,
      labelOf: () => '',
      loadFeed: async (_p, cfg) => { seenCfg = cfg; return 'FEED'; },
    });
    await brain.turn('nameless', ev);
    expect(seenCfg.agent_name).toBe('');
    // fillCardPlaceholders' drop-the-line rule does the rest — no code of its own needed here.
    expect(fillCardPlaceholders('# I am {{agent_name}}\nI live on node {{node_name}}.', seenCfg))
      .toBe('I live on node kg.');
  });

  it('the feed config is a FRESH object — the shared node config is never mutated', async () => {
    const config = { node_name: 'kg', agents: { e: { name: 'egpt' } } };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], {
      config, labelOf: () => 'egpt', loadFeed: async () => 'FEED',
    });
    await brain.turn('e', ev);
    expect('agent_name' in config).toBe(false);
    expect('agent_handles' in config).toBe(false);
  });

  it('persona agent type (agents block) supplies E\'s def, resolved through the registry', async () => {
    // the persona agent's MAP KEY must be the being-id turn() is called with (boot always
    // derives defaultKey from that same key, phase 2 — see resolveBeingDef's doc comment).
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all' }) : null };
    const config = { agents: { e: { configuration: 'sonnet-high', handles: ['e', 'egpt'], default: true } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, config });
    await brain.turn('e', ev);
    expect(pool.calls[0].key).toMatch(/^e:ccode:whatsapp:SPOILER$/);
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'sonnet', effort: 'high', allowedTools: DEFAULT_ALLOWED_TOOLS });
  });

  // PHASE 2 BEHAVIOUR CHANGE (operator 2026-08-14, reported per the phase-2 brief): pre-phase-2,
  // an unresolvable persona `configuration` fell through to the SHIPPED 'egpt' brain-type FILE
  // (a second, persona-only fallback tier — resolveDefaultBrainDef tried `brains.resolve('egpt')`
  // before giving up). resolveBeingDef — now the ONE resolver for every being, siblings included —
  // has never had that second tier: an unresolvable configuration falls straight to the bare
  // ccode def (DEFAULT_ALLOWED_TOOLS, model/effort null). For the PERSONA specifically, the being
  // === defaultKey branch below still fills model/effort with the DETERMINISTIC fallback
  // (sonnet/high — same values the shipped egpt.yaml happens to carry today), so the practical
  // difference is narrow (engine defaults to 'ccode', not whatever the shipped file's own `type`
  // says, and any OTHER custom field on a hand-edited egpt.yaml — allowed_paths, system_prompt,
  // personality — is no longer picked up by this fallback path). Only reachable when the
  // persona's own agent entry names an unresolvable `configuration` at all, which boot does not
  // otherwise permit.
  it('PHASE 2: persona agent type that does NOT resolve now falls to the bare ccode def (no more shipped-"egpt"-file fallback)', async () => {
    const brains = { resolve: (name) => name === 'egpt' ? ({ name: 'egpt', type: 'codex' }) : null };
    const config = { agents: { e: { configuration: 'ghost-type', handles: ['e', 'egpt'], default: true } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, config });
    await brain.turn('e', ev);
    expect(pool.calls[0].key).toMatch(/:ccode:/);                          // bare fallback, not the shipped 'egpt' file's codex
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'sonnet', effort: 'high', allowedTools: DEFAULT_ALLOWED_TOOLS });
  });

  it('a re-pointed default reaches an already-running conversation on its very next turn (phase 1: no more per-conversation freeze)', async () => {
    let type = 'ccode';
    const brains = { resolve: () => ({ name: 'default', type }) };
    const { brain, pool } = harness([{ text: 'a', sessionId: 's' }, { text: 'b', sessionId: 's' }], { brains });
    await brain.turn('e', ev);            // first turn on ccode
    type = 'codex';                       // operator re-points the default
    await brain.turn('e', ev);            // this SAME live conversation follows — no freeze to retro-alter
    expect(pool.calls[0].key).toMatch(/:ccode:/);
    expect(pool.calls[1].key).toMatch(/:codex:/);
  });

  // ALWAYS FRESH (phase 1, operator 2026-08-14: "engine/model/effort/tools resolve fresh from
  // config every turn"). The pre-phase-1 "deleting the thread-id reloads the config" ruling is
  // now just the GENERAL CASE — every turn re-reads config, live thread or brand new one.
  const RE_READ = { resolve: (n) => n === 'sonnet-high'
    ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read', 'Grep'] }) : null };
  const RE_READ_CFG = { agents: { e: { configuration: 'sonnet-high', handles: ['e', 'egpt'], default: true } } };

  it('threadId deleted → a NEW session starts, and the run reads the CURRENT config', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid-new' }], {
      brains: RE_READ, config: RE_READ_CFG, loadFeed: async () => 'I am eGPT.',
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'sonnet', effort: 'high', allowedTools: ['Read', 'Grep'] });
    expect(pool.calls[0].brainOptions.sessionId).toBe(null);          // a new claude session
    expect(pool.calls[0].message).toContain('I am eGPT.');            // fresh thread → identity kickoff
  });

  it('a LIVE (resumed) thread ALSO reads the CURRENT config on every turn — a re-point reaches it immediately, no re-instancing needed', async () => {
    let model = 'haiku';
    const brains = { resolve: () => ({ name: 'x', type: 'ccode', model, effort: 'low', allowed_tools: ['Read'] }) };
    const { brain, pool } = harness([{ text: 'a', sessionId: 'sid' }, { text: 'b', sessionId: 'sid' }], {
      brains, seedSession: 'sid',
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.model).toBe('haiku');
    expect(pool.calls[0].brainOptions.sessionId).toBe('sid');   // genuinely resumed, not fresh
    model = 'opus';                                             // operator edits config.yaml
    await brain.turn('e', ev);
    expect(pool.calls[1].brainOptions.model).toBe('opus');      // the SAME live thread follows the re-point immediately
    expect(pool.calls[1].brainOptions.sessionId).toBe('sid');   // still the same resumed thread
  });

  it('fires the afterTurn hook with the key + final session (auto-compaction trigger)', async () => {
    const seen = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-9' }], { afterTurn: (x) => seen.push(x) });
    await brain.turn('e', ev);
    expect(seen).toHaveLength(1);
    expect(seen[0].key).toMatch(/^e:ccode:whatsapp:SPOILER$/);
    expect(seen[0].sessionId).toBe('sid-9');
  });

  // AGENT USAGE STATS (operator 2026-10-16): every turn — answered or thrown — is recorded once,
  // under the scope, attributed to the sender of the message that opened it.
  it('records each turn with its usage, model and opening sender', async () => {
    const seen = [];
    const recordTurn = async (...a) => { seen.push(a); return true; };
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-u', usage: { tokens_in: 3, tokens_out: 7 }, model: 'claude-opus-4-1' }], { recordTurn, labelOf: () => 'E' });
    await brain.turn('e', { ...ev, senderId: '@a', senderName: 'Ana' });
    expect(seen).toHaveLength(1);
    const [surface, chatId, being, t] = seen[0];
    expect([surface, chatId, being]).toEqual(['whatsapp', '!room:beeper.com', 'e']);
    expect(t).toMatchObject({ error: false, name: 'E', usage: { tokens_in: 3, tokens_out: 7 }, model: 'claude-opus-4-1', user: { id: '@a', name: 'Ana' } });
    expect(t.ms).toBeGreaterThanOrEqual(0);
  });

  it('a thrown turn is recorded as an error and still throws; a sender-less turn goes to its system bucket', async () => {
    const seen = [];
    const recordTurn = async (...a) => { seen.push(a); return true; };
    const { brain } = harness([() => Promise.reject(new Error('boom'))], { recordTurn });
    await expect(brain.turn('e', { ...ev, cause: 'heartbeat' })).rejects.toThrow('boom');
    expect(seen).toHaveLength(1);
    expect(seen[0][3]).toMatchObject({ error: true, user: { id: 'system:heartbeat' } });
  });

  it('a failing stats recorder never breaks the turn', async () => {
    const recordTurn = () => { throw new Error('stats down'); };
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-x' }], { recordTurn });
    expect((await brain.turn('e', ev)).text).toBe('ok');
  });

  // --- identity kickoff (the beta-1 mechanism: first user turn, not a system prompt) ---
  it('FRESH thread: wraps the first turn with the identity feed + the live-message envelope', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { loadFeed: async () => 'I am eGPT, a loop around a mind.' });
    await brain.turn('e', ev);
    const msg = pool.calls[0].message;
    expect(msg).toContain('I am eGPT, a loop around a mind.');           // identity feed prepended
    expect(msg).toContain('Live message from the chat (envelope');        // the wrapper framing
    expect(msg.endsWith(ev.line)).toBe(true);                             // the actual line at the tail
  });

  it('falls back to the e_identity.md manifest when a personality has no folder feed', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { loadFeed: async () => '', loadManifest: async () => 'I am eGPT (manifest).' });
    expect((await brain.turn('e', ev), pool.calls[0].message)).toContain('I am eGPT (manifest).');
  });

  it('RESUMED thread: does NOT re-inject the identity — sends the raw line', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid' }], { seedSession: 'sid', loadFeed: async () => 'FEED' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sessionId).toBe('sid');
    expect(pool.calls[0].message).toBe(ev.line);   // resumed → no wrap
  });

  // ── THE REFRESH RE-FEED (operator 2026-09-10) ────────────────────────────────────────────
  // `/agents refresh <handle>` re-feeds identity + directives INTO THE RUNNING THREAD: no new
  // thread, nothing moved, the context kept. Its command half (spine/commands.mjs) does the
  // disk work — re-copying <room>/directives/ — and ARMS the in-context half by clearing the
  // being's `identityInjectedAt`. This is that half: a resumed thread whose being carries no
  // injected-at stamp gets the feed once, on the SAME session, and the stamp is written back
  // so the next turn is an ordinary one again.
  //
  // No new field and no second delivery-tracking mechanism: `identityInjectedAt` has recorded
  // WHEN the identity was last fed since recordThread was written — it was simply never READ.
  // Reading it is the whole change. That also makes the state file honest: a block with a
  // threadId and a null identityInjectedAt says exactly what is true, that this thread is
  // running without its identity in context.
  it('REFRESH: a resumed thread whose identityInjectedAt is null gets the feed ONCE, on the SAME session', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid' }, { text: 'ok2', sessionId: 'sid' }], {
      seedSession: 'sid',
      seedAgents: { e: { identityInjectedAt: null } },   // what /agents refresh writes
      loadFeed: async () => 'I am eGPT.',
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sessionId).toBe('sid');   // NOT a new thread
    expect(pool.calls[0].message).toContain('I am eGPT.');      // …and the identity is back in context
    expect(pool.calls[0].message.endsWith(ev.line)).toBe(true);

    await brain.turn('e', ev);
    expect(pool.calls[1].message).toBe(ev.line);                // second turn: ordinary again, no re-inject
  });

  it('REFRESH: the delivery is stamped back into identityInjectedAt, and the thread id is left alone', async () => {
    const { brain, getState } = harness([{ text: 'ok', sessionId: 'sid' }], {
      seedSession: 'sid',
      seedAgents: { e: { identityInjectedAt: null } },
      loadFeed: async () => 'I am eGPT.',
    });
    await brain.turn('e', ev);
    const b = getBeing(getState(), ev.surface, ev.chatId, 'e');
    expect(b.threadId).toBe('sid');
    expect(getContact(getState(), ev.surface, ev.chatId).entry.agents.e.identityInjectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // THE NEGATIVE LOCK, and the one that caught the first cut of this. A being block that
  // never carried identityInjectedAt at all — a hand-set threadId, a fixture, a profile
  // written before the field existed — is NOT armed. Reading absence as "needs a feed" re-fed
  // threads nobody had asked to refresh; boot-profile-contract's GUARD 1(a) is the end-to-end
  // lock and this is the unit one.
  it('REFRESH: a resumed thread whose block never CARRIED identityInjectedAt is NOT armed — absence is not an arming', async () => {
    let state = emptyState();
    const ens = ensureContact(state, ev.surface, ev.chatId, { pushedName: ev.chatName, slugHint: ev.chatName });
    state = patchBeing(ens.state, ev.surface, ev.chatId, 'e', { mode: 'on', threadId: 'sid' });   // threadId, no stamp
    expect(Object.hasOwn(getContact(state, ev.surface, ev.chatId).entry.agents.e, 'identityInjectedAt')).toBe(false);

    const pool = fakePool([{ text: 'ok', sessionId: 'sid' }]);
    const brain = createBrainPool({
      pool,
      getConfig: () => ({ agents: { e: { conversation_defaults: { access_level: 'regular' } } } }),
      contacts: createContacts({ loadState: async () => state, writeState: async (s) => { state = s; }, io: { mkdir: async () => {} } }),
      loadState: async () => state,
      writeState: async (s) => { state = s; },
      io: { mkdir: async () => {}, readFile: async () => null, writeFile: async () => {} },
      resolveConfig: () => ({}),
      loadFeed: async () => 'I am eGPT.',
      loadManifest: async () => '',
      loadPermission: () => null,
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].message).toBe(ev.line);   // raw line — today's behaviour, unchanged
  });

  it('REFRESH: does NOT roll the transcript and does NOT overwrite directives/ — that is rethread\'s job, not this one\'s', async () => {
    const seeded = [];
    const rolled = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid' }], {
      seedSession: 'sid',
      seedAgents: { e: { identityInjectedAt: null } },
      loadFeed: async () => 'I am eGPT.',
      seedLayers: async (room, name, opts) => { seeded.push(opts?.overwrite === true); return []; },
      io: { mkdir: async () => {}, readFile: async () => null, writeFile: async () => {}, rename: async (a, b) => { rolled.push([a, b]); } },
    });
    await brain.turn('e', ev);
    expect(seeded).toEqual([false]);   // copy-if-missing, the mid-thread default
    // nothing archived out from under a running thread. The room's config.readonly.yaml is
    // written through the same io (temp + rename) and is not an archive — it is set aside here.
    expect(rolled.filter(([, to]) => !to.endsWith('config.readonly.yaml'))).toEqual([]);
  });

  // ── THE COMPACTION WELCOME (operator 2026-10-04) ─────────────────────────────────────────────
  // Graceful compaction step ③: the compaction service arms the re-feed WITH a welcome payload
  // (brainpool's armIdentityRefresh stores it as `compactionWelcome` beside the null
  // identityInjectedAt). wrapFresh appends it AFTER the re-fed identity on the first post-compact
  // turn, then the stamp consumes it. It is a COMPACTION-only field: `/agents refresh` writes the
  // null gesture alone and carries none, so a plain refresh is untouched.
  it('COMPACTION WELCOME: an armed compactionWelcome is appended AFTER the identity on the re-feed turn, then consumed', async () => {
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'sid' }, { text: 'ok2', sessionId: 'sid' }], {
      seedSession: 'sid',
      seedAgents: { e: { identityInjectedAt: null, compactionWelcome: 'WELCOME: read handoffs/e.handoff.md' } },   // what a compaction arming writes
      loadFeed: async () => 'I am eGPT.',
    });
    await brain.turn('e', ev);
    const msg = pool.calls[0].message;
    expect(pool.calls[0].brainOptions.sessionId).toBe('sid');                      // SAME session, no new thread
    expect(msg).toContain('I am eGPT.');                                           // identity re-fed
    expect(msg).toContain('WELCOME: read handoffs/e.handoff.md');                  // welcome present
    expect(msg.indexOf('I am eGPT.')).toBeLessThan(msg.indexOf('WELCOME:'));       // AFTER the identity
    expect(msg.endsWith(ev.line)).toBe(true);                                      // …and still ends with the live line

    // CONSUMED: the stamp wrote identityInjectedAt AND cleared the welcome, so the next turn is ordinary.
    const b = getContact(getState(), ev.surface, ev.chatId).entry.agents.e;
    expect(b.identityInjectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(b.compactionWelcome).toBe(null);
    await brain.turn('e', ev);
    expect(pool.calls[1].message).toBe(ev.line);
  });

  it('COMPACTION WELCOME: a plain /agents refresh (no compactionWelcome) appends NO welcome — byte-identical to before', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid' }], {
      seedSession: 'sid',
      seedAgents: { e: { identityInjectedAt: null } },   // plain refresh — no welcome field
      loadFeed: async () => 'I am eGPT.',
    });
    await brain.turn('e', ev);
    // the exact pre-welcome refresh output: feed + separator + live line, nothing appended
    expect(pool.calls[0].message).toBe(`I am eGPT.\n\n---\n\nLive message from the chat (envelope \`Sender@[Chat or group name] (HH:MM): body\`):\n${ev.line}`);
  });

  // THE dj-son OVERFLOW (2026-08-28): `@pd` on a local 16k model died with
  // "request (25322 tokens) exceeds the available context size (16384)". Its pi
  // session held 32 copies of the identity feed — 2018 chars each, ~75% of the
  // whole 80-minute session — because the engine never reported a session id, so
  // recordThread never fired, so every turn resolved sessionId:null and took the
  // wrapFresh branch, while the WARM POOL kept feeding all of it to the SAME live
  // pi process. Two turns is enough to see it: the feed must reach the thread ONCE.
  // Real warm pool + real pi session (fake spawn) — the fake pool has no session
  // lifetime, and the lifetime is exactly what is broken.
  it('pi: the identity feed reaches ONE warm pi thread ONCE, not on every turn', async () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.prompts = [];
    proc.kill = () => {};
    proc.stdin = {
      write: (s) => {
        proc.prompts.push(JSON.parse(s).message);
        setImmediate(() => {
          for (const e of [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }, { type: 'agent_settled' }]) {
            proc.stdout.emit('data', Buffer.from(`${JSON.stringify(e)}\n`));
          }
        });
        return true;
      },
      end() {},
    };
    const spawn = vi.fn(() => proc);
    const pool = createWarmPool({ makeSession: (opts) => createPiCliSession({ ...opts, spawn }) });
    const { brain } = harness([], {
      poolOverride: pool,
      brains: { resolve: () => ({ name: 'pi', type: 'pi', personality: 'egpt' }) },
      config: { agents: { pd: { configuration: 'pi', handles: ['pd'] } } },
      loadFeed: async () => 'I AM EGPT (the feed)',
    });
    await brain.turn('pd', ev);
    await brain.turn('pd', ev);
    pool.close();
    expect(spawn).toHaveBeenCalledTimes(1);                                        // ONE warm process = ONE pi session
    expect(proc.prompts).toHaveLength(2);
    expect(proc.prompts.filter((m) => m.includes('I AM EGPT (the feed)'))).toHaveLength(1);
    expect(proc.prompts[1]).toBe(ev.line);                                         // turn 2 continues its own thread
  });

  it('no identity available (no feed, no manifest) → raw line even when fresh', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }]);  // defaults: feed='' manifest=''
    await brain.turn('e', ev);
    expect(pool.calls[0].message).toBe(ev.line);
  });

  // --- mode: auto operator-role instruction layer (ROADMAP §3) ---
  it('FRESH auto thread: the kickoff feed carries the operator-role auto layer', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      seedMode: 'auto', loadFeed: async () => 'I am eGPT.', loadAutoLayer: async () => 'AUTO-ROLE-LAYER',
    });
    await brain.turn('e', ev);
    const msg = pool.calls[0].message;
    expect(msg).toContain('I am eGPT.');          // identity still there
    expect(msg).toContain('AUTO-ROLE-LAYER');     // auto layer appended to the kickoff
    expect(msg.endsWith(ev.line)).toBe(true);     // the live line at the tail
  });

  it('FRESH NON-auto thread: no auto layer (loadAutoLayer never consulted)', async () => {
    let consulted = false;
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      loadFeed: async () => 'I am eGPT.', loadAutoLayer: async () => { consulted = true; return 'AUTO-ROLE-LAYER'; },
    });
    await brain.turn('e', ev);
    expect(consulted).toBe(false);
    expect(pool.calls[0].message).not.toContain('AUTO-ROLE-LAYER');
  });

  it('mode-flip: a RESUMED thread that switched to auto gets the layer ONCE (first turn after the flip only)', async () => {
    const { brain, pool } = harness([{ text: 'a', sessionId: 'sid' }, { text: 'b', sessionId: 'sid' }], {
      seedSession: 'sid', seedMode: 'auto', loadFeed: async () => 'FEED', loadAutoLayer: async () => 'AUTO-ROLE-LAYER',
    });
    await brain.turn('e', ev);                    // first turn after the flip
    await brain.turn('e', ev);                    // second turn
    expect(pool.calls[0].brainOptions.sessionId).toBe('sid');   // genuinely resumed (not fresh)
    expect(pool.calls[0].message).toContain('AUTO-ROLE-LAYER');  // layer injected once…
    expect(pool.calls[0].message).toContain(ev.line);           // …ahead of the live line
    expect(pool.calls[0].message).not.toContain('FEED');        // resume: identity NOT re-sent, only the auto stance
    expect(pool.calls[1].message).toBe(ev.line);                // second turn: raw line, no re-inject
  });

  // --- context-overflow backstop ---
  it('overflow THROWN → evict + retry once on a fresh session, chat gets the retry text', async () => {
    const { brain, pool } = harness([
      () => Promise.reject(new Error('claude: error_during_execution\n  Prompt is too long')),
      { text: 'fresh ok', sessionId: 'sid-2' },
    ], { seedSession: 'huge' });
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('fresh ok');
    expect(pool.evicted).toHaveLength(1);                       // the overflowed key was evicted
    expect(pool.calls).toHaveLength(2);
    expect(pool.calls[0].brainOptions.sessionId).toBe('huge');  // first tried the (huge) stored session
    expect(pool.calls[1].brainOptions.sessionId).toBe(null);    // retry is fresh — no resume
  });

  it('overflow RETURNED as result text → same reset + retry once fresh, retry re-wraps identity', async () => {
    const { brain, pool } = harness([
      { text: 'Prompt is too long', sessionId: 'huge-thread' },
      { text: 'recovered', sessionId: 'sid-3' },
    ], { loadFeed: async () => 'I am eGPT.' });   // fresh conv → both attempts wrapped
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('recovered');
    expect(pool.evicted).toHaveLength(1);
    expect(pool.calls[1].brainOptions.sessionId).toBe(null);
    expect(pool.calls[1].message).toContain('I am eGPT.');       // the reset thread re-gets the identity
  });

  it('a non-overflow error is NOT swallowed — it propagates', async () => {
    const { brain } = harness([() => Promise.reject(new Error('claude exited 1 mid-turn'))]);
    await expect(brain.turn('e', ev)).rejects.toThrow(/exited 1/);
  });

  // --- dead-session backstop (stored threadId's CLI session store is gone) ---
  it('dead session THROWN → evict + retry once on a fresh session, new session gets recorded', async () => {
    const { brain, pool, getState } = harness([
      () => Promise.reject(new Error('error_during_execution\nNo conversation found with session ID: e78d812a-1234')),
      { text: 'fresh ok', sessionId: 'sid-new' },
    ], { seedSession: 'dead-sid' });
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('fresh ok');
    expect(pool.evicted).toHaveLength(1);                          // the wedged key was evicted
    expect(pool.calls).toHaveLength(2);
    expect(pool.calls[0].brainOptions.sessionId).toBe('dead-sid'); // first tried the stored (dead) session
    expect(pool.calls[1].brainOptions.sessionId).toBe(null);       // retry is fresh — no resume
    expect(getBeing(getState(), 'whatsapp', '!room:beeper.com', 'e').threadId).toBe('sid-new'); // self-healed
  });

  it('retry happens at most once: two consecutive dead-session errors propagate', async () => {
    const { brain } = harness([
      () => Promise.reject(new Error('No conversation found with session ID: e78d812a-1234')),
      () => Promise.reject(new Error('No conversation found with session ID: e78d812a-1234')),
    ], { seedSession: 'dead-sid' });
    await expect(brain.turn('e', ev)).rejects.toThrow(/No conversation found/);
  });

  // --- the recoveries must not be silent (operator 2026-09-14: "no error can go silent") ---
  // Both backstops above RECOVER by discarding the thread and answering from a blank one, and the
  // chat cannot tell: the being simply replies, having lost everything it knew. On 2026-09-14 E
  // answered three people from a wiped thread and the operator found out by noticing it had
  // stopped following the conversation. The alert is how that stops being invisible.
  it('dead session raises an operator alert naming the being, the conversation and the lost id', async () => {
    const alerts = [];
    const { brain } = harness([
      () => Promise.reject(new Error('No conversation found with session ID: dead-sid')),
      { text: 'fresh ok', sessionId: 'sid-new' },
    ], { seedSession: 'dead-sid', labelOf: () => 'E', onAlert: (m) => alerts.push(m) });
    await brain.turn('e', ev);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/lost its thread/);
    expect(alerts[0]).toContain('E');
    expect(alerts[0]).toContain('dead-sid');
    expect(alerts[0]).toContain('transcript.md');   // points at the record that DID survive
  });

  it('overflow raises an operator alert too', async () => {
    const alerts = [];
    const { brain } = harness([
      () => Promise.reject(new Error('Prompt is too long')),
      { text: 'fresh ok', sessionId: 'sid-2' },
    ], { seedSession: 'huge', labelOf: () => 'E', onAlert: (m) => alerts.push(m) });
    await brain.turn('e', ev);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/overflowed its context/);
  });

  it('an ordinary turn raises no alert', async () => {
    const alerts = [];
    const { brain } = harness([{ text: 'hi', sessionId: 'sid-1' }], { onAlert: (m) => alerts.push(m) });
    await brain.turn('e', ev);
    expect(alerts).toEqual([]);
  });

  it('an alert that THROWS does not cost the being its recovery', async () => {
    // The thread is already lost; a broken notifier must not also swallow the retry.
    const { brain, pool } = harness([
      () => Promise.reject(new Error('No conversation found with session ID: dead-sid')),
      { text: 'fresh ok', sessionId: 'sid-new' },
    ], { seedSession: 'dead-sid', onAlert: () => { throw new Error('bridge down'); } });
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('fresh ok');
    expect(pool.calls).toHaveLength(2);
  });

  // --- per-conversation warm idle_ttl override (operator 2026-07-02) ---
  // The value comes from the RESOLVED config now (src/spine/config-resolver.mjs configFor,
  // injected as resolveConfig) — node config.yaml < the conversations.yaml entry < the
  // conversation's own folder — not from brainpool opening the folder file itself.
  // contract 10.2
  it('passes the resolved warm idle_ttl override to pool.run (normal + overflow retry)', async () => {
    const { brain, pool } = harness([
      () => Promise.reject(new Error('claude: error_during_execution\n  Prompt is too long')),
      { text: 'fresh ok', sessionId: 'sid-2' },
    ], { seedSession: 'huge', resolveConfig: () => ({ warm: { idle_ttl: '5m' } }) });
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('fresh ok');
    expect(pool.calls).toHaveLength(2);
    expect(pool.calls[0].idleTtlMs).toBe(300000);   // normal turn carries the override
    expect(pool.calls[1].idleTtlMs).toBe(300000);   // AND the overflow-retry path
  });

  it('a turn waits for ITS conversation\'s config (readyConfig) and then reads the newest, not the last walk\'s', async () => {
    let doc = {}, release;
    const asked = [];
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      resolveConfig: () => doc,
      readyConfig: (dir) => { asked.push(dir); return new Promise((r) => { release = r; }); },
    });
    const turn = brain.turn('e', ev);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));   // the turn reached its own config wait
    expect(pool.calls).toHaveLength(0);              // not started: its own config is not in yet
    doc = { warm: { idle_ttl: '5m' } };              // what the per-conversation read lands
    release();
    await turn;
    expect(pool.calls[0].idleTtlMs).toBe(300000);
    expect(asked).toHaveLength(1);
    expect(brain.convOfKey(pool.calls[0].key)).toMatchObject({ surface: 'whatsapp' });
  });

  it('no warm block at any rung → idleTtlMs null (class TTL applies)', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }]);   // default resolveConfig → {}
    await brain.turn('e', ev);
    expect(pool.calls[0].idleTtlMs).toBe(null);
  });
});

describe('brainpool.turn — local sibling beings (agents registry)', () => {
  // contract 12.2
  it('a LOCAL agent\'s type file (agents block) is resolved through the registry — no readonly instancing', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'Read,Bash' }) : null };
    const config = { agents: { 'don-local': { configuration: 'sonnet-high', name: 'Don' } } };
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'd1' }],
      { brains, config, loadFeed: async () => 'FEED-LAYERS' });
    await brain.turn('don-local', ev);
    expect(pool.calls[0].key).toMatch(/^don-local:ccode:whatsapp:SPOILER$/);
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'sonnet', effort: 'high', allowedTools: 'Read,Bash' });
    // EVERY agent gets its own kickoff feed — the persona/sibling split was
    // evicted (operator 2026-08-28: "we only have agents now"). A local agent
    // opens its thread knowing the actions grammar and its own folder, with its
    // own line last.
    expect(pool.calls[0].message.startsWith('FEED-LAYERS')).toBe(true);   // the feed LEADS
    expect(pool.calls[0].message.endsWith(ev.line)).toBe(true);           // its own line LAST
    const entry = getState().contacts.whatsapp['!room:beeper.com'];
    expect(entry['don-local']?.readonly).toBeUndefined();   // def lives in config → not instanced
  });

  // contract 12.2
  it('there is no default_brain: config.default_brain neither overrides nor fills the type file', async () => {
    const brains = { resolve: (name) => (name === 'bare' ? { name: 'bare', type: 'ccode' } : null) };
    const config = { default_brain: { type: 'codex', model: 'opus', effort: 'low' }, agents: { e: { configuration: 'bare' } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, config });
    await brain.turn('e', ev);
    expect(pool.calls[0].key).toMatch(/^e:ccode:/);
    expect(pool.calls[0].brainOptions).toMatchObject({ model: 'sonnet', effort: 'high' });
  });

  it('records the local agent thread in a NESTED block (E flat untouched) and RESUMES it next turn', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'Read,Bash' }) : null };
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };
    const { brain, pool, getState } = harness([{ text: 'a', sessionId: 'w1' }, { text: 'b', sessionId: 'w1' }], { brains, config });
    await brain.turn('wren', ev);
    expect(getBeing(getState(), 'whatsapp', '!room:beeper.com', 'wren').threadId).toBe('w1');
    expect(getBeing(getState(), 'whatsapp', '!room:beeper.com', 'e').threadId).toBe(null);   // E's flat thread stays empty
    await brain.turn('wren', ev);
    expect(pool.calls[0].brainOptions.sessionId).toBe(null);   // first turn: fresh
    expect(pool.calls[1].brainOptions.sessionId).toBe('w1');   // second resumes the nested thread
  });

  // REPRODUCE-FIRST (phase 2, operator 2026-08-14): wantAuto used to be `!isSibling && mode
  // === 'auto'` — a sibling could never be 'auto' eligible no matter its own configured mode.
  // The gate is REMOVED (not widened): every being's own mode is consulted now. A sibling still
  // gets NO identity KICKOFF feed (that gate — wrapFresh's `being !== defaultKey` — is
  // unchanged, out of scope), so the effect only surfaces on a RESUMED thread that flips to
  // auto (wrapAutoResume, which never gated on being at all).
  it('PHASE 2: a RESUMED SIBLING thread with mode: auto configured now ALSO gets the one-time operator-role preamble — no longer persona-only eligibility', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'Read,Bash' }) : null };
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'w1' }], {
      brains, config, seedAgents: { wren: { threadId: 'w1', mode: 'auto' } }, loadAutoLayer: async () => 'AUTO-ROLE-LAYER',
    });
    await brain.turn('wren', ev);
    expect(pool.calls[0].brainOptions.sessionId).toBe('w1');        // genuinely resumed
    expect(pool.calls[0].message).toContain('AUTO-ROLE-LAYER');     // phase 2: the sibling now gets the auto preamble too
    expect(pool.calls[0].message).toContain(ev.line);
  });
});

// NO HARDCODED NODE IDENTITY (operator 2026-08-29): the boot-assembled who/where-am-I addendum
// is GONE. It named the node's DEFAULT persona ("You are the eGPT persona \"don\"…") in EVERY
// agent's system prompt, contradicting each agent's own identity feed. WHO an agent is now comes
// from the identity feed (config/identities/<personality>.md in the 00-identity slot) and nowhere
// else, so the turn's appendSystemPrompt is the def's own system_prompt — nothing appended.
describe('brainpool.turn — appendSystemPrompt is the def system_prompt alone', () => {
  it('appendSystemPrompt is EXACTLY the def system_prompt, and is absent when the def has none', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all', system_prompt: 'DEF-PROMPT' }) };
    const withPrompt = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await withPrompt.brain.turn('e', ev);
    expect(withPrompt.pool.calls[0].brainOptions.appendSystemPrompt).toBe('DEF-PROMPT');

    const noPrompt = harness([{ text: 'ok', sessionId: 's' }]);   // bare ccode def — no system_prompt
    await noPrompt.brain.turn('e', ev);
    expect(noPrompt.pool.calls[0].brainOptions.appendSystemPrompt).toBe(undefined);
  });
});

// Read every value that follows a given flag in a flat argv.
const argVals = (args, flag) => args.reduce((acc, a, i) => (a === flag ? [...acc, args[i + 1]] : acc), []);

// A CONFINED TURN IS CONFINED EITHER WAY; WHICH way is the node's business, not the tier's
// (2026-09-23). On a boxed node the OS is the boundary and there is no cwd root to name — the
// junction the turn actually runs in is a per-lease path the spine cannot know — so the tier is
// declared by `osConfined` instead. Off win32 nothing boxes the turn and the CLI root is still
// the boundary. Tests whose subject is "this tier is CONFINED, not the unconfined one" assert
// through here, so they keep testing exactly that and nothing about the platform they run on;
// the two spellings themselves are pinned, per platform, in the 2026-09-23 describe below.
const expectConfined = (opts) => {
  if (opts.sandboxed) {
    expect(opts.osConfined).toBe(true);
    expect(opts.confineToDirs).toBeUndefined();
  } else {
    expect(opts.confineToDirs).toEqual([opts.cwd]);
    expect(opts.osConfined).toBeUndefined();
  }
};

describe('brainpool.turn — confine-by-default (allowed_tools list) + allowed_paths', () => {
  // PLATFORM PINNED TO AN UNBOXED NODE throughout this describe (2026-09-23). These four assert
  // the CLI-ROOT argv end to end, which is what a node with no OS box still gets and must go on
  // getting. The BOXED shape of the same cases — where the cwd root is deliberately absent — is
  // asserted in its own describe below; before that describe existed these read process.platform
  // and silently asserted whichever shape the machine running them happened to produce.
  // contract 11.1
  it('a LIST allowed_tools def → brainOptions carry confineToDirs [the conversation dir]; buildClaudeArgs sandboxes it', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read', 'Grep', 'WebFetch'] }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, platform: 'linux' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.confineToDirs).toEqual([opts.cwd]);            // confined to the conversation dir
    expect(opts.allowedTools).toEqual(['Read', 'Grep', 'WebFetch']);
    // end-to-end through the tested arg builder: sandbox flags, cwd added, file tools path-confined
    const args = buildClaudeArgs(opts);
    expect(argVals(args, '--add-dir')).toContain(opts.cwd);
    expect(argVals(args, '--setting-sources')).toEqual(['']);  // no ~/.claude inherit (sandbox)
    expect(argVals(args, '--permission-mode')).toEqual(['default']);
    expect(args).not.toContain('--dangerously-skip-permissions');
    const allow = argVals(args, '--allowedTools')[0].split(' ');
    expect(allow).toContain('WebFetch');                       // non-file tool pre-approved
    expect(allow).not.toContain('Read');                       // file tool stays path-confined
  });

  // contract 11.2
  it('allowed_paths: null grant → --add-dir (full access); tool list w/o write tools → deny rules (read-only), end-to-end', async () => {
    const brains = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Edit'],
      allowed_paths: {
        '/c/work/project':   null,                                     // full access (read + write)
        '/c/work/reference': { allowed_tools: ['Read', 'Glob', 'Grep'] },   // READ-ONLY (omits write tools)
      },
    }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, platform: 'linux' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.confineToDirs).toEqual([opts.cwd]);
    expect(opts.addDirs).toEqual(['C:/work/project']);          // msys → windows, full access
    expect(opts.readOnlyDirs).toEqual(['C:/work/reference']);   // read-only
    const args = buildClaudeArgs(opts);
    // all three roots readable via --add-dir
    expect(argVals(args, '--add-dir')).toEqual(expect.arrayContaining([opts.cwd, 'C:/work/project', 'C:/work/reference']));
    // the RO root is write-denied; the full-access root is NOT
    const deny = JSON.parse(argVals(args, '--settings')[0]).permissions.deny;
    expect(deny).toContain('Write(C:/work/reference/**)');
    expect(deny).toContain('Edit(C:/work/reference/**)');
    expect(deny.some((r) => r.includes('C:/work/project'))).toBe(false);
  });

  it('per-path tool list WITH write tools → treated as full access (+ logged), not read-only', async () => {
    const logs = [];
    const brains = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read'],
      allowed_paths: { '/c/work/rw': { allowed_tools: ['Read', 'Write'] } },   // includes a write tool
    }) };
    // 'linux' — this describe owns the UNBOXED tier's CLI lists (see its header); the boxed
    // tier's half of the same classification is asserted on the share lists below.
    const { brain, pool } = harnessWithLog(logs, brains, 'linux');
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.addDirs).toEqual(['C:/work/rw']);               // full access, not RO
    expect(opts.readOnlyDirs).toBeUndefined();
    expect(logs.join('\n')).toMatch(/per-path tool granularity beyond read-only isn't native/);
  });

  // contract 11.2
  it("'all' def is REJECTED → coerced to the explicit list, CONFINED, no bypass (operator 2026-07-03)", async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, platform: 'linux' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    // 'all' now behaves exactly like the default list: confined to the conversation dir,
    // the explicit tool list, and NO --dangerously-skip-permissions.
    expect(opts.confineToDirs).toEqual([opts.cwd]);
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    const args = buildClaudeArgs(opts);
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(argVals(args, '--add-dir')).toEqual([opts.cwd]);    // confined — the conversation dir is a root
  });
});

// ── AN OS-SANDBOXED TURN NAMES NO CWD IN ITS ARGV (operator ruling 2026-09-23).
//
//    THE LIVE FAILURE. The `egpt` mount shipped, and a sandboxed being asked `pwd` in WhatsApp
//    still answered
//      /c/Users/user/.egpt/conversations/whatsapp/Reencuentro amigos 1990-2607161314
//    The lease really happened and the process cwd really WAS the junction — the leak was the
//    ARGV. confinementFor sent `confineToDirs: [cwd]` with the Room's REAL path, claude-args
//    unions every confine root into `--add-dir`, and the CLI reports the spelling it was told
//    about. So the being was handed the operator's username and a third party's conversation
//    name, and quoted them into a group chat.
//
//    WHY THE ROOT CANNOT SIMPLY BE RESPELLED: the junction path contains the LEASED ACCOUNT
//    NAME, known only inside the launcher, long after the spine built this argv.
//
//    WHAT REPLACES IT: nothing, because nothing was holding. For a sandboxed being the OS box IS
//    the boundary — the leased account's ACE covers the Room and its declared share paths and
//    nothing else, on every open — and these beings hold bare Bash, so `--add-dir` was advisory
//    all along.
//
//    ...AND ON 2026-09-23 THE REST OF THE CLI GATE WENT THE SAME WAY (operator: "and so
//    --permission-mode [should] be none at all. free roam inside the sandbox", and, asked whether
//    the coherent end state is that a sandboxed being also gets bypassPermissions, "yes"). A
//    sandboxed turn now takes the SAME argv tier as the unconfined one — bypassPermissions, the
//    full tool list, NO --add-dir for anything including a declared allowed_path, no
//    --setting-sources '' and no readOnlyDirs deny rules. The half that stayed is the one that
//    was ever load-bearing: `allowed_paths` still produces a REAL per-lease ACE through
//    sandboxSharePathsFor, asserted below on every one of these cases.
//
//    THAT IS NOT 0015 IN REVERSE, which is the thing to check when reading this: 0015's defect
//    was the OS permitting a path the CLI then refused. Here the CLI refuses nothing at all, and
//    what the being can open is decided by the pool account's ACEs on every syscall.
//
//    THE GUARD IS `sandboxed === true`, nothing else — not the access level. A being with no OS
//    box keeps the CLI-root tier byte for byte; the REGRESSION test at the end of this describe
//    is that guard, and the describe above owns the unboxed shapes.
//
//    EVERY TEST HERE PINS `platform` EXPLICITLY, because that is what decides whether a turn is
//    boxed at all: unset resolves win32-only (resolveSandboxed rung 4), so the same def is
//    OS-sandboxed on reve and CLI-confined on a posix node, and both shapes are asserted. ──
describe('brainpool.turn — a sandboxed turn hands the CLI no path it should not quote (2026-09-23)', () => {
  // The node-level read-only grant from migration 0015 is the realistic case: a path that IS
  // under the operator's profile and IS deliberately declared, beside a cwd that is neither.
  const declaresSrc = { resolve: () => ({
    name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Grep', 'WebFetch'],
    allowed_paths: { '/c/Users/user/src': { allowed_tools: ['Read', 'Glob', 'Grep'] } },
  }) };
  const declaresNothing = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Grep', 'WebFetch'] }) };
  // Every argv element that names somewhere under a user profile. The assertion the ruling is
  // actually about: the ONLY such paths may be ones the being's own allowed_paths declared.
  const userPaths = (args) => args.filter((a) => typeof a === 'string' && /^[A-Za-z]:[\\/]Users[\\/]/i.test(a));

  it('REPRODUCE: the conversation folder appears NOWHERE in a sandboxed turn\'s argv', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declaresNothing, platform: 'win32' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(true);
    expect(opts.confineToDirs).toBeUndefined();     // the leaking value is simply not produced
    expect(opts.osConfined).toBe(true);             // ...and the permission tier is still declared

    const args = buildClaudeArgs(opts);
    expect(argVals(args, '--add-dir')).not.toContain(opts.cwd);
    // Not merely absent as an --add-dir VALUE: absent from the argv altogether.
    expect(args.some((a) => typeof a === 'string' && a.includes(opts.cwd))).toBe(false);
    // With nothing declared, the argv names no user profile at all.
    expect(userPaths(args)).toEqual([]);
  });

  it("REPRODUCE: a declared allowed_path reaches the OS layer and NOTHING in argv — no operator path is quotable", async () => {
    // THE LEAK THIS CLOSES, and the reason the 2026-09-23 ruling finished the job the cwd root
    // started: `C:/Users/user/src` was the node-level grant on this machine, so EVERY sandboxed
    // being's argv carried the operator's username — the last one that did.
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declaresSrc, platform: 'win32' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    const args = buildClaudeArgs(opts);

    // NOT ONE user-profile path anywhere in the argv — not the cwd, not the declared root.
    expect(userPaths(args)).toEqual([]);
    expect(argVals(args, '--add-dir')).toEqual([]);
    expect(args.some((a) => typeof a === 'string' && a.includes(opts.cwd))).toBe(false);

    // ...and the OS half is untouched, which is what keeps this from being 0015 in reverse: the
    // launcher still gets the path and still ACEs it ReadAndExecute for the leased account.
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/Users/user/src']);
  });

  it('a FULL-ACCESS allowed_path is granted at the kernel and named in no flag', async () => {
    // The other grant class. It used to need `--add-dir` for the CLI to agree the being may use
    // it; with no CLI gate left there is nothing to agree with, and the Modify ACE is the whole
    // of the permission.
    const both = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Edit'],
      allowed_paths: { '/c/work/project': null, '/c/Users/user/src': { allowed_tools: ['Read', 'Glob', 'Grep'] } },
    }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: both, platform: 'win32' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    // The def's own classification still happens — it is what the two ACE classes come from —
    // but it reaches the OS consumer ONLY (2026-09-23; see the describe below this one).
    expect(opts.addDirs).toBeUndefined();
    expect(opts.sandboxSharePaths).toEqual(['C:/work/project']);          // -SharePath  -> Modify
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/Users/user/src']);  // -SharePathReadOnly -> RX
    const args = buildClaudeArgs(opts);
    expect(argVals(args, '--add-dir')).toEqual([]);
    expect(args.some((a) => typeof a === 'string' && a.includes(opts.cwd))).toBe(false);
  });

  it('a read-only grant emits NO deny rules in the box — the ACE is what makes it read-only', async () => {
    // A deny rule is a CLI gate and this tier has none. It also subtracts nothing: the path is
    // ACE'd ReadAndExecute, so the write it would have refused fails at the syscall — and these
    // beings hold bare Bash, which the deny rule never covered anyway.
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declaresSrc, platform: 'win32' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.readOnlyDirs).toBeUndefined();                            // no CLI list at all...
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/Users/user/src']);  // ...and still ACE'd
    // --settings now ALWAYS rides along for session retention (cleanupPeriodDays — threads must
    // stay --resume-able, operator 2026-10-04), but it carries NO `permissions` key in the box:
    // still no deny rules, still silent on gating.
    const settings = JSON.parse(argVals(buildClaudeArgs(opts), '--settings')[0]);
    expect(settings.permissions).toBeUndefined();
  });

  it('THE CLI GATE IS GONE ENTIRELY: bypassPermissions, the whole tool list, no --setting-sources', async () => {
    // Operator ruling 2026-09-23. The middle tier this replaces existed for the 2026-07-03 Read
    // leak ("an allow-list entry bypasses the path check"), and under the OS box that leak has
    // no consequence: a Read that escapes its root escapes into a directory the pool account
    // holds no ACE on. Keeping it was a weaker second opinion on a question the kernel answers —
    // and bare Bash walked past it anyway, so the being could `cat` what it could not `Read`.
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declaresNothing, platform: 'win32' });
    await brain.turn('e', ev);
    const args = buildClaudeArgs(pool.calls[0].brainOptions);

    expect(args).toContain('--dangerously-skip-permissions');
    expect(argVals(args, '--permission-mode')).toEqual(['bypassPermissions']);
    // ...and NO --allowedTools either (2026-09-23, the second half): under the bypass pair on
    // the two lines above an allow-list is inert, so emitting one states a fence that is not
    // there. See the describe below.
    expect(argVals(args, '--allowedTools')).toEqual([]);
    expect(argVals(args, '--setting-sources')).toEqual([]);
  });

  it('REGRESSION: an UNBOXED node is untouched — the CLI root is still the boundary there', async () => {
    // resolveSandboxed rung 4 answers false off win32, there is no OS box, and every flag is
    // exactly what it was before this change.
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declaresSrc, platform: 'linux' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(false);
    expect(opts.confineToDirs).toEqual([opts.cwd]);
    expect(opts.osConfined).toBeUndefined();

    const args = buildClaudeArgs(opts);
    expect(argVals(args, '--add-dir')).toEqual([opts.cwd, 'C:/Users/user/src']);
    expect(argVals(args, '--setting-sources')).toEqual(['']);
    expect(argVals(args, '--permission-mode')).toEqual(['default']);
    // THE GUARD (operator 2026-09-23, in capitals): the bypass belongs to the OS box and to
    // nothing else. With no box, the argv IS the boundary and every part of it stays.
    expect(args).not.toContain('--dangerously-skip-permissions');
    // ...including the half the 2026-07-03 Read leak was fixed with: file tools are NOT
    // pre-approved, only the non-file ones are.
    const allow = argVals(args, '--allowedTools')[0].split(' ');
    expect(allow).toContain('WebFetch');
    expect(allow).not.toContain('Read');
    expect(allow).not.toContain('Grep');
    // ...and the read-only deny rules, which the boxed tier drops, are still written here.
    const deny = JSON.parse(argVals(args, '--settings')[0]).permissions.deny;
    expect(deny).toContain('Write(C:/Users/user/src/**)');
    expect(deny).toContain('Edit(C:/Users/user/src/**)');
  });

  it('REGRESSION: the unconfined tier is byte-identical, boxed or not', async () => {
    // dangerously_skip_permissions returns {} from confinementFor, so it never sees osConfined
    // and never picks up --permission-mode default from the confined branch.
    const unconfined = { resolve: () => ({ name: 'egpt', type: 'ccode', dangerously_skip_permissions: true, allowed_tools: ['Bash', 'Agent'] }) };
    const boxed = harness([{ text: 'ok', sessionId: 's' }], { brains: unconfined, platform: 'win32' });
    await boxed.brain.turn('e', ev);
    const unboxed = harness([{ text: 'ok', sessionId: 's' }], { brains: unconfined, platform: 'linux' });
    await unboxed.brain.turn('e', ev);

    for (const pool of [boxed.pool, unboxed.pool]) {
      const opts = pool.calls[0].brainOptions;
      expect(opts.confineToDirs).toBeUndefined();
      expect(opts.osConfined).toBeUndefined();
      const args = buildClaudeArgs(opts);
      expect(args).toContain('--dangerously-skip-permissions');
      expect(argVals(args, '--permission-mode')).toEqual(['bypassPermissions']);
      expect(argVals(args, '--setting-sources')).toEqual([]);
      expect(argVals(args, '--add-dir')).toEqual([]);
      expect(argVals(args, '--allowedTools')).toEqual(['Bash Agent']);
    }
    expect(buildClaudeArgs(boxed.pool.calls[0].brainOptions))
      .toEqual(buildClaudeArgs(unboxed.pool.calls[0].brainOptions));
  });
});

// ── `allowed_paths` HAS ONE CONSUMER LEFT, AND `allowed_tools` NAMES NO FENCE (operator
//    2026-09-23: "we are not using allowed_paths from the CLI nor allowed_tools; these
//    restrictions are OS enforced").
//
//    WHAT WAS ALREADY DONE, so the remainder is legible: claude-args stopped EMITTING --add-dir
//    and the deny rules under `osConfined` earlier the same day. What survived was the feeding —
//    confinementFor still classified the paths and still handed the CLI layer two lists it was
//    forbidden to use, which is a second consumer kept alive with nothing to consume. The walk
//    still RUNS (it is what warns about per-path tool granularity, once), and its answer now
//    goes only to sandboxSharePathsFor, which is the layer that enforces.
//
//    AND --allowedTools GOES WITH THEM, which is the honest reading of the same ruling rather
//    than a new one: a boxed turn already carries --dangerously-skip-permissions and
//    --permission-mode bypassPermissions, and under that pair an allow-list gates nothing. The
//    alternative — emitting "every tool" — would mean a second hand-written tool list in this
//    repo that silently goes stale the next time Claude Code ships a tool. There is no
//    capability change either way; there is only whether the argv claims a fence it does not
//    have.
//
//    THE TIER GUARD IS THE WHOLE RISK, and it is `osConfined`, unchanged: a being with no OS box
//    (access_level 'regular' on a posix node, or `sandboxed: false`) has the argv as its ONLY
//    boundary and keeps every part of it. ──
describe('brainpool.turn — the boxed tier feeds the CLI nothing at all (operator 2026-09-23)', () => {
  const declares = { resolve: () => ({
    name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Grep', 'WebFetch'],
    allowed_paths: { '/c/work/project': null, '/c/Users/user/src': { allowed_tools: ['Read', 'Glob', 'Grep'] } },
  }) };

  it('REPRODUCE-FIRST: a BOXED being carried addDirs/readOnlyDirs into the CLI options — now it carries neither', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declares, platform: 'win32' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.osConfined).toBe(true);
    expect(opts).not.toHaveProperty('addDirs');
    expect(opts).not.toHaveProperty('readOnlyDirs');
    // ...and the ONE surviving consumer has both classes, in their own classes.
    expect(opts.sandboxSharePaths).toEqual(['C:/work/project']);
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/Users/user/src']);
  });

  it('REPRODUCE-FIRST: a BOXED being\'s argv named a tool list — now it names none', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declares, platform: 'win32' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    // The RESOLVED list still travels — it is what the transcript and the post-turn hook read,
    // and dropping it would be a different change with real consequences.
    expect(opts.allowedTools).toEqual(['Read', 'Grep', 'WebFetch']);
    // It simply stops being spelled into an argv where it decides nothing.
    expect(argVals(buildClaudeArgs(opts), '--allowedTools')).toEqual([]);
  });

  it('the boxed argv is now the SAME for a being that declares paths and one that declares none', async () => {
    // The strongest form of "the CLI layer is gone": two defs whose only difference is their
    // allowed_paths produce one argv. Any surviving CLI consumer would show up right here.
    const bare = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Grep', 'WebFetch'] }) };
    const withPaths = harness([{ text: 'ok', sessionId: 's' }], { brains: declares, platform: 'win32' });
    await withPaths.brain.turn('e', ev);
    const without = harness([{ text: 'ok', sessionId: 's' }], { brains: bare, platform: 'win32' });
    await without.brain.turn('e', ev);
    expect(buildClaudeArgs(withPaths.pool.calls[0].brainOptions))
      .toEqual(buildClaudeArgs(without.pool.calls[0].brainOptions));
  });

  it('the per-path warning is STILL emitted once — the walk runs for its diagnostic, not for its answer', async () => {
    // Dropping the call outright would have taken this line with it, and a being whose
    // allowed_paths asks for write-tool granularity would then be told nothing at all.
    const logs = [];
    const writey = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read'],
      allowed_paths: { '/c/work/rw': { allowed_tools: ['Read', 'Write'] } },
    }) };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { brains: writey, platform: 'win32', onLog: (l) => logs.push(String(l)) });
    await brain.turn('e', ev);
    expect(logs.filter((l) => l.includes("per-path tool granularity beyond read-only isn't native"))).toHaveLength(1);
  });

  it('TIER LOCK — the UNBOXED confined tier keeps every byte of its CLI confinement', async () => {
    // Its only boundary. A change that left this being unconfined on both layers would be the
    // bug, not the fix.
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: declares, platform: 'linux' });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(false);
    expect(opts.confineToDirs).toEqual([opts.cwd]);
    expect(opts.addDirs).toEqual(['C:/work/project']);
    expect(opts.readOnlyDirs).toEqual(['C:/Users/user/src']);
    const args = buildClaudeArgs(opts);
    expect(argVals(args, '--add-dir')).toEqual(['C:/work/project', opts.cwd, 'C:/Users/user/src']);
    expect(argVals(args, '--allowedTools')).toEqual(['WebFetch']);   // file tools NOT pre-approved
    expect(argVals(args, '--permission-mode')).toEqual(['default']);
    expect(JSON.parse(argVals(args, '--settings')[0]).permissions.deny).toContain('Write(C:/Users/user/src/**)');
  });

  it('TIER LOCK — the UNCONFINED tier still spells its verbatim tool list, boxed or not', async () => {
    // dangerously_skip_permissions returns {} from confinementFor, so it never sees osConfined,
    // and its list is a TYPE FILE's own trusted grant rather than a fence — bare Bash/Agent
    // included. Nothing here changed.
    const meta = { resolve: () => ({ name: 'meta', type: 'ccode', dangerously_skip_permissions: true, allowed_tools: ['Read', 'Bash', 'Agent'], allowed_paths: { '/c/work/project': null } }) };
    for (const platform of ['win32', 'linux']) {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: meta, platform });
      await brain.turn('e', ev);
      const args = buildClaudeArgs(pool.calls[0].brainOptions);
      expect(argVals(args, '--allowedTools')).toEqual(['Read Bash Agent']);
      expect(argVals(args, '--add-dir')).toEqual([]);
    }
  });
});

// ── A BEING THAT DECLARES NO LEVEL IS BORN IN THE BOX (operator 2026-09-23: "all agents
//    sandboxed, but the meta engineers" / "we work only with OS confinement").
//
//    WHAT WAS WRONG. resolveConv's two-tier walk fell back to 'regular' (operator 2026-08-20,
//    when 'sandbox' did not exist yet), so silence meant the CONFINED-BY-CLI tier — and on a
//    non-win32 node, or with `sandboxed: false` anywhere under it, that tier has no OS box at
//    all. Four beings on the live node declare nothing. The fallback is now 'sandbox', which
//    resolveSandboxed rung 1 turns into a FORCED box no lower rung can switch off.
//
//    THE META ENGINEERS ARE SAFE BECAUSE THEY SAY SO, not because the default spares them:
//    wren (kg) and dren (do) declare `access_level: all` explicitly, which is rung 0 of this
//    same walk — asserted below on the tier, and on the shipped skeleton that is the only copy
//    of that config this repo can see (the live one lives outside it).
//
//    AND 'regular' STAYS EXPRESSIBLE. It is no longer the DEFAULT; it is still a level, and a
//    being that asks for it gets exactly the tier it always got. A change that quietly made
//    the value unreachable would be a different (and worse) change. ──
describe('brainpool.turn — the access-level default is the BOX (operator 2026-09-23)', () => {
  const brains = { resolve: () => ({ name: 'egpt', type: 'ccode' }) };
  const levelOf = async ({ seed, platform = 'win32' } = {}) => {
    let seenLevel = null;
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform, skipAccessLevelDefault: true,
      ...(seed ? { seedAgents: { e: seed } } : {}),
      loadPermission: (level) => { seenLevel = level; return loadPermissionLevel(level); },
    });
    await brain.turn('e', ev);
    return { level: seenLevel, opts: pool.calls[0].brainOptions };
  };

  it('REPRODUCE-FIRST: UNDECLARED at both tiers resolved to \'regular\' — it now resolves to \'sandbox\' and the box is forced on', async () => {
    const { level, opts } = await levelOf();
    expect(level).toBe('sandbox');            // was 'regular' — the line this change is
    expect(opts.sandboxed).toBe(true);
  });

  it('...and the forced box survives a conversation that asked to be UNBOXED — rung 1 beats rung 2', async () => {
    // The whole reason the default had to be a LEVEL and not a `sandboxed: true`: a level is
    // read before the two `sandboxed` rungs, so silence-about-the-level can no longer be
    // undone by a stale `sandboxed: false` sitting in conversations.yaml.
    const { level, opts } = await levelOf({ seed: { sandboxed: false } });
    expect(level).toBe('sandbox');
    expect(opts.sandboxed).toBe(true);
  });

  it('...and it boxes an undeclared being on a POSIX node too, because rung 1 is platform-blind', async () => {
    // rung 4 (the platform-aware default) answers false off win32; rung 1 never gets there.
    // sandbox-cli-session.mjs is where that becomes a loud refusal — resolution here, refusal
    // there — which is exactly what a node with no launcher should get rather than silence.
    const { level, opts } = await levelOf({ platform: 'linux' });
    expect(level).toBe('sandbox');
    expect(opts.sandboxed).toBe(true);
  });

  it('THE META ENGINEER IS UNCHANGED: an explicit \'all\' is read before the default and still runs unboxed', async () => {
    const { level, opts } = await levelOf({ seed: { access_level: 'all', allowed_users: ['123'], sandboxed: false } });
    expect(level).toBe('all');
    expect(opts.sandboxed).toBe(false);                  // `sandboxed: false` is a real override under 'all'
    expect(opts.dangerouslySkipPermissions).toBe(true);  // config/permissions/all.md, verbatim
    expect(opts.osConfined).toBeUndefined();
    expect(opts.confineToDirs).toBeUndefined();
  });

  it('EXPLICIT \'regular\' IS STILL EXPRESSIBLE: it is no longer the default, and it is still a level', async () => {
    const { level, opts } = await levelOf({ seed: { access_level: 'regular' }, platform: 'linux' });
    expect(level).toBe('regular');
    expect(opts.sandboxed).toBe(false);                  // no box asked for, none given, off win32
    expect(opts.dangerouslySkipPermissions).toBe(false);
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expect(opts.confineToDirs).toEqual([opts.cwd]);      // its ONLY boundary, untouched
  });

  it('EXPLICIT \'sandbox\' IS UNCHANGED — the default now agrees with it, which is the point', async () => {
    const explicit = await levelOf({ seed: { access_level: 'sandbox' } });
    const silent = await levelOf();
    expect(explicit.level).toBe('sandbox');
    expect(explicit.opts.sandboxed).toBe(true);
    // Byte-for-byte the same turn: saying nothing and saying 'sandbox' are now one thing.
    expect(buildClaudeArgs(silent.opts)).toEqual(buildClaudeArgs(explicit.opts));
  });

  it('the SHIPPED skeleton\'s meta engineer declares its level explicitly, so the new default cannot reach it', () => {
    // The live config.yaml is outside this repo; the skeleton is the copy that ships, and it is
    // what a fresh node is built from. If the meta engineer ever stopped declaring a level here,
    // a fresh node's wren would be born sandboxed — which is the one being that must not be.
    const skeleton = readFileSync(join(REPO_ROOT, 'config', 'skeletons', 'config.yaml'), 'utf8');
    const wren = skeleton.slice(skeleton.indexOf('\n  wren:'));
    expect(wren).toMatch(/conversation_defaults:[\s\S]{0,200}access_level: all/);
  });
});

// ── DANGEROUSLY_SKIP_PERMISSIONS:true (operator 2026-08 meta-engineer) — the ONE unconfined
//    tier. Skips BOTH coerceAllowedTools (an 'all'/list allowed_tools list runs verbatim, incl.
//    bare Bash/Agent) AND confinementFor (no confineToDirs/addDirs/readOnlyDirs, ever) at every
//    def-resolution call site in turn() — the persona (fresh-instance) path, the sibling path,
//    and the freeze-read-back path. A def with the flag unset must stay bitwise unchanged
//    (regression lock — every pre-existing test above already re-asserts this unmodified). ──
describe('brainpool.turn — dangerously_skip_permissions:true skips coercion + confinement (operator 2026-08 meta-engineer)', () => {
  it('PERSONA def dangerously_skip_permissions:true → allowedTools pass through verbatim (incl. bare Bash/Agent), NO confineToDirs/addDirs/readOnlyDirs', async () => {
    const brains = { resolve: () => ({ name: 'meta-engineer', type: 'ccode', model: 'sonnet', effort: 'high', dangerously_skip_permissions: true, allowed_tools: ['Read', 'Write', 'Bash', 'Agent'] }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(['Read', 'Write', 'Bash', 'Agent']);   // verbatim — bare Bash survived, never coerced
    expect(opts.confineToDirs).toBeUndefined();
    expect(opts.addDirs).toBeUndefined();
    expect(opts.readOnlyDirs).toBeUndefined();
    expect(opts.dangerouslySkipPermissions).toBe(true);   // operator 2026-08-17: the explicit field buildClaudeArgs acts on
    // end-to-end through the real arg builder: no sandbox flags, the real bypass flags (2026-08-17),
    // a plain --allowedTools with Bash present
    const args = buildClaudeArgs(opts);
    expect(argVals(args, '--setting-sources')).toEqual([]);
    expect(args).toContain('--dangerously-skip-permissions');
    expect(argVals(args, '--permission-mode')).toEqual(['bypassPermissions']);
    expect(argVals(args, '--add-dir')).toEqual([]);
    expect(argVals(args, '--allowedTools')[0]).toContain('Bash');
  });

  it('SIBLING def dangerously_skip_permissions:true (agents registry, never frozen) → same unconfined behavior', async () => {
    const brains = { resolve: (name) => name === 'meta-engineer' ? ({ name: 'meta-engineer', type: 'ccode', model: 'sonnet', effort: 'high', dangerously_skip_permissions: true, allowed_tools: ['Read', 'Bash'] }) : null };
    const config = { agents: { wren: { configuration: 'meta-engineer', name: 'wren' } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'w1' }], { brains, config });
    await brain.turn('wren', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(['Read', 'Bash']);
    expect(opts.confineToDirs).toBeUndefined();
  });

  it("a dangerously_skip_permissions def's OWN 'all'/'*' also passes through unrejected (dangerously_skip_permissions means dangerously_skip_permissions — coercion never runs)", async () => {
    const brains = { resolve: () => ({ name: 'meta-engineer', type: 'ccode', dangerously_skip_permissions: true, allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.allowedTools).toBe('all');   // NOT coerced to DEFAULT_ALLOWED_TOOLS
    expect(pool.calls[0].brainOptions.confineToDirs).toBeUndefined();
  });

  it('REGRESSION: a def with dangerously_skip_permissions absent is bitwise unchanged — still coerced + confined', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);   // 'all' still rejected → coerced
    expectConfined(opts);                                        // still confined
  });

  it('REGRESSION: dangerously_skip_permissions: false (explicit) behaves exactly like absent — coerced + confined', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', dangerously_skip_permissions: false, allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expectConfined(opts);
  });
});

// ── accessLevel OVERRIDE (operator 2026-08-14, was /e access all|regular; the command is
//    now /agents access_level all|regular <handle>|all, 2026-08-15). Applied live, every
//    turn, independent of the fresh/frozen instancing above — the whole point vs. the old
//    freeze-into-readonly shape. PHASE 2 (operator 2026-08-14, "remove the concept of
//    siblings"): no longer persona-only — every being's OWN accessLevel (per-being, read via
//    getBeing) is eligible now. /agents' access_level subcommand can WRITE any being's
//    accessLevel (not just defaultKey's, 2026-08-15) — but a sibling's accessLevel set by
//    hand-editing conversations.yaml has always been honored here too, regardless of how it
//    got written. ──
describe('brainpool.turn — accessLevel override (operator 2026-08-14, was /e access, now /agents … access_level)', () => {
  it("accessLevel 'all' overrides dangerously_skip_permissions/allowedTools on an ALREADY-LIVE (resumed) thread too — applied fresh every turn", async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'haiku', effort: 'low' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid-live' }], {
      brains, seedSession: 'sid-live', seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Read', 'Write', 'Bash', 'Agent'] } : null),
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(['Read', 'Write', 'Bash', 'Agent']);   // the permissions file's grant (the type declares no list of its own)
    expect(opts.confineToDirs).toBeUndefined();                             // dangerously_skip_permissions:true → unconfined
    expect(opts.dangerouslySkipPermissions).toBe(true);                     // the explicit field buildClaudeArgs acts on
    expect(opts.sessionId).toBe('sid-live');                                // genuinely resumed, not a fresh turn
  });

  it("accessLevel 'regular' overrides dangerously_skip_permissions/allowedTools to a confined grant on a fresh (never-instanced) turn too", async () => {
    const brains = { resolve: () => ({ name: 'meta-engineer', type: 'ccode', model: 'sonnet', effort: 'high', dangerously_skip_permissions: true }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'regular' } },
      loadPermission: (level) => (level === 'regular' ? { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS } : null),
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);   // overrides the instanced dangerously_skip_permissions:true def entirely
    expectConfined(opts);                                        // confined, not the def's own unconfined tier
    expect(opts.dangerouslySkipPermissions).toBe(false);        // the override's dangerouslySkipPermissions:false wins, not the def's own true
  });

  it('editing the permissions-file RESULT between two turns of the SAME conversation changes the SECOND turn — no /e access re-run, proves live re-read (no caching)', async () => {
    let grant = { dangerouslySkipPermissions: true, allowedTools: ['Read', 'Bash'] };
    const { brain, pool } = harness([{ text: 'a', sessionId: 'sid' }, { text: 'b', sessionId: 'sid' }], {
      seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } },
      loadPermission: () => grant,
    });
    await brain.turn('e', ev);                                             // turn 1: sees the first grant
    grant = { dangerouslySkipPermissions: false, allowedTools: ['Read', 'Grep'] };   // "editing the file" — same access_level, different content
    await brain.turn('e', ev);                                             // turn 2: no command re-run
    expect(pool.calls[0].brainOptions.allowedTools).toEqual(['Read', 'Bash']);
    expect(pool.calls[0].brainOptions.confineToDirs).toBeUndefined();
    expect(pool.calls[1].brainOptions.allowedTools).toEqual(['Read', 'Grep']);
    expectConfined(pool.calls[1].brainOptions);
  });

  // REWRITTEN (operator 2026-08-16 structural gate): the old premise — a sibling with NO
  // accessLevel of its own still runs, on its unmodified def, loadPermission never consulted —
  // is now categorically impossible (rule 1 refuses ANY being with no accessLevel at either
  // tier). The regression worth keeping is narrower but still real: a sibling's OWN accessLevel
  // (here, its own 'regular') governs its turn, never the PERSONA's 'all' pin on the same
  // conversation — accessLevel is read per-being (getBeing(..., being)), so a persona-level pin
  // never leaks into a sibling's, even when both are set on the very same conversation.
  it('REGRESSION: a sibling\'s OWN accessLevel governs its turn — the PERSONA\'s accessLevel on the same conversation never leaks in (per-being isolation, unchanged by phase 2)', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) : null };
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'w1' }], {
      brains, config, seedAgents: { e: { access_level: 'all', allowed_users: ['123'] }, wren: { access_level: 'regular' } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Bash'] } : { dangerouslySkipPermissions: false, allowedTools: ['Read', 'Grep'] }),
    });
    await brain.turn('wren', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(['Read', 'Grep']);          // wren's OWN 'regular' grant, not the persona's 'all' one
    expectConfined(opts);                                          // confined — never the persona's unconfined tier
  });

  // REPRODUCE-FIRST (phase 2): before this change, the accessLevel override was gated on
  // `!isSibling` and a sibling's OWN access_level was never even read for this purpose — this
  // asserts the NEW, intentionally widened behavior: a sibling GIVEN its own accessLevel (e.g.
  // by hand-editing conversations.yaml, or — since 2026-08-15 — via
  // `/agents access_level all wren`) now gets the SAME live override the persona does.
  it('PHASE 2: a SIBLING with its OWN accessLevel now ALSO gets the live override — no longer persona-only', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) : null };
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'w1' }], {
      brains, config, seedAgents: { wren: { access_level: 'all', allowed_users: ['123'] } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Read', 'Write', 'Bash', 'Agent'] } : null),
    });
    await brain.turn('wren', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(['Read', 'Write', 'Bash', 'Agent']);   // the permissions file's grant (the type declares no list of its own)
    expect(opts.confineToDirs).toBeUndefined();                             // dangerously_skip_permissions:true → unconfined
  });

  // REWRITTEN TWICE. 2026-08-20: accessLevel null/unset used to REFUSE the turn (the 2026-08-16
  // structural gate); refined the same day so the fallback resolved to the explicit 'regular'
  // and the turn proceeded CONFINED. 2026-09-23: that fallback is now 'sandbox' ("all agents
  // sandboxed, but the meta engineers") — the turn still proceeds, loadPermission is still
  // consulted, and the confinement it gets is the OS box instead of a CLI root. The tier walk
  // itself is asserted in its own describe ("the access-level default is the BOX").
  it("accessLevel null/unset at both tiers resolves to 'sandbox' and runs BOXED, instead of refusing", async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all' }) };
    let seenLevel = null;
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, platform: 'win32',
      loadPermission: (level) => { seenLevel = level; return { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS }; },
    });
    await brain.turn('e', ev);
    expect(seenLevel).toBe('sandbox');     // the override block DOES run now, on the resolved default
    expect(pool.calls).toHaveLength(1);    // the turn reaches the engine
    expect(pool.calls[0].brainOptions.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    expectConfined(pool.calls[0].brainOptions);                  // confined — by the box
  });

  it('end-to-end with the REAL config/permissions/*.md files (no injected loadPermission): all → dangerously_skip_permissions + bare Bash/Agent, regular → confined DEFAULT_ALLOWED_TOOLS', async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    // loadPermission: loadPermissionLevel — the REAL config/permissions/*.md reader; the harness's
    // own default is a no-op (operator 2026-08-16, see harness()'s comment) so this end-to-end
    // test must opt back in explicitly.
    const all = harness([{ text: 'ok', sessionId: 's' }], { brains, seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } }, loadPermission: loadPermissionLevel });
    await all.brain.turn('e', ev);
    const optsAll = all.pool.calls[0].brainOptions;
    expect(optsAll.allowedTools).toEqual(expect.arrayContaining(['Bash', 'Agent']));
    expect(optsAll.confineToDirs).toBeUndefined();
    expect(optsAll.dangerouslySkipPermissions).toBe(true);      // all.md's dangerously_skip_permissions: true reaches brainOptions verbatim
    expect(buildClaudeArgs(optsAll)).toContain('--dangerously-skip-permissions');

    // PLATFORM PINNED TO AN UNBOXED NODE (2026-09-23). This half is about the ACCESS LEVEL —
    // regular.md grants the confined DEFAULT tool list and dangerously_skip_permissions: false —
    // and off win32 that is the whole story, so the argv assertion means what its name says.
    // The SAME being on a boxed node is the case right below, and it is a different argv for a
    // reason that has nothing to do with its access level.
    const regular = harness([{ text: 'ok', sessionId: 's' }], { brains, seedAgents: { e: { access_level: 'regular' } }, loadPermission: loadPermissionLevel, platform: 'linux' });
    await regular.brain.turn('e', ev);
    const optsRegular = regular.pool.calls[0].brainOptions;
    expect(optsRegular.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expectConfined(optsRegular);
    expect(optsRegular.dangerouslySkipPermissions).toBe(false); // regular.md's dangerously_skip_permissions: false
    expect(buildClaudeArgs(optsRegular)).not.toContain('--dangerously-skip-permissions');
  });

  it("the SAME regular being on a BOXED node keeps access_level 'regular' and takes the OS tier — the bypass comes from the BOX, never from the level", async () => {
    // The distinction the 2026-09-23 ruling turns on, and the one a reader is most likely to get
    // wrong: `regular` does not mean "CLI-confined". On win32 resolveSandboxed rung 4 answers
    // true, so a regular being IS boxed, and a boxed being's boundary is its Windows account.
    // dangerously_skip_permissions stays FALSE on the def — the access level is unchanged and
    // grants nothing extra; the flag pair comes from `osConfined` alone. (A type that declares NO
    // tool list: one that lists its own gets the CLI-enforced tier, the next test.)
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    const boxed = harness([{ text: 'ok', sessionId: 's' }], { brains, seedAgents: { e: { access_level: 'regular' } }, loadPermission: loadPermissionLevel, platform: 'win32' });
    await boxed.brain.turn('e', ev);
    const opts = boxed.pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(true);
    expect(opts.osConfined).toBe(true);
    expect(opts.dangerouslySkipPermissions).toBe(false);
    expect(opts.tools).toBeUndefined();
    const args = buildClaudeArgs(opts);
    expect(args).toContain('--dangerously-skip-permissions');
    expect(argVals(args, '--permission-mode')).toEqual(['bypassPermissions']);
    expect(argVals(args, '--add-dir')).toEqual([]);
  });

  it("a boxed type that LISTS its tools is CLI-enforced (2026-11-09): dontAsk + --tools + --allowedTools, no bypass — the box is still the OS boundary", async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read'] }) };
    const boxed = harness([{ text: 'ok', sessionId: 's' }], { brains, seedAgents: { e: { access_level: 'regular' } }, loadPermission: loadPermissionLevel, platform: 'win32' });
    await boxed.brain.turn('e', ev);
    const opts = boxed.pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(true);
    expect(opts.osConfined).toBe(true);
    expect(opts.tools).toEqual(['Read']);
    const args = buildClaudeArgs(opts);
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(argVals(args, '--permission-mode')).toEqual(['dontAsk']);
    expect(argVals(args, '--tools')).toEqual(['Read']);
    expect(argVals(args, '--allowedTools')).toEqual(['Read']);
    expect(argVals(args, '--add-dir')).toEqual([]);
  });
});

// ── ACCESS LEVEL vs allowed_users. The 'all'-with-no-list refusal (2026-08-16) is GONE
//    (operator 2026-10-26): no list now means the owners only (router.mjs mayWake), not anyone.
//    The former rule 1 here ("accessLevel must resolve to 'all' or 'regular' at either tier, or
//    the being does not run at all") is GONE (operator 2026-08-20): resolveConv's own fallback
//    now resolves an unset accessLevel to the explicit 'regular' instead of null, so an unset
//    being now runs CONFINED rather than refusing — see the REPRODUCE-FIRST test just below,
//    which proves this on CURRENT code (it used to throw; the 2026-08-16 gate test asserted
//    exactly that — see git history / this file's diff for the before/after). ──
describe('brainpool.turn — access_level vs allowed_users', () => {
  it("REPRODUCE-FIRST (before/after, operator 2026-08-20): accessLevel null at BOTH tiers used to refuse the turn (2026-08-16 gate) — now resolves to 'regular' and runs CONFINED, before any allowed_users concern even applies", async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true,
      loadPermission: (level) => (level === 'regular' ? { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS } : null),
    });
    const out = await brain.turn('e', ev);   // AFTER: no longer throws
    expect(out.text).toBe('ok');
    expect(pool.calls).toHaveLength(1);      // the engine WAS invoked, confined as 'regular'
    expectConfined(pool.calls[0].brainOptions);
  });

  it("accessLevel 'all' with NO allowed_users at either tier → runs (who wakes it is mayWake's: the owners)", async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, seedAgents: { e: { access_level: 'all' } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Bash'] } : null),
    });
    expect((await brain.turn('e', ev)).text).toBe('ok');
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].brainOptions.dangerouslySkipPermissions).toBe(true);
  });

  it("accessLevel 'all' with allowed_users: ['*'] → the explicit wildcard escape hatch, proceeds normally", async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, seedAgents: { e: { access_level: 'all', allowed_users: ['*'] } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Bash'] } : null),
    });
    await brain.turn('e', ev);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].brainOptions.allowedTools).toEqual(['Bash']);
    expect(pool.calls[0].brainOptions.dangerouslySkipPermissions).toBe(true);
  });

  it("accessLevel 'all' with allowed_users: ['123'] (an ordinary non-empty list) → proceeds normally", async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Bash'] } : null),
    });
    await brain.turn('e', ev);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].brainOptions.allowedTools).toEqual(['Bash']);
    expect(pool.calls[0].brainOptions.dangerouslySkipPermissions).toBe(true);
  });

  it("accessLevel 'regular' (no allowed_users involved) → proceeds normally, unaffected by rule 2", async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, seedAgents: { e: { access_level: 'regular' } },
      loadPermission: (level) => (level === 'regular' ? { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS } : null),
    });
    await brain.turn('e', ev);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].brainOptions.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expect(pool.calls[0].brainOptions.dangerouslySkipPermissions).toBe(false);
  });
});

// ── A HEARTBEAT A BEING WROTE NEVER WAKES AN 'all' BEING (2026-09-25). <entity>/heartbeats/*.yaml
//    sits in the folder a sandboxed being's pool account can write, and a scheduled turn has no
//    sender, so allowed_users — what makes an 'all' being safe to reach — never sees it. The loader
//    marks such a turn `beingWritten`; turn() refuses it for an 'all' being at EITHER tier, which is
//    why the check lives here, where the level is resolved. Nothing unmarked changes.
//    AND IT RUNS SANDBOXED OR NOT AT ALL (operator 2026-09-27: "a heartbeat of a sandboxed being
//    must also run sandboxed"). `agent:` can name ANY being, so a marked turn into a being that
//    resolves UNBOXED — any rung, any level — is refused beside the 'all' one: it would run as the
//    operator from a file a pool account wrote. The 'all' tests pin win32, where the being resolves
//    BOXED, so they prove the 'all' refusal stands on its own and is not the box check in disguise. ──
describe("brainpool.turn — a heartbeat a being wrote runs sandboxed, and never wakes an 'all' being", () => {
  const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read'] }) };
  const grant = (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Bash'] } : { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS });
  const written = { ...ev, beingWritten: true };
  const REFUSED = /brainpool: e has access_level 'all' — a heartbeat a being wrote \(<entity>\/heartbeats\/\) may not wake it/;
  const UNBOXED = /brainpool: e would run UNBOXED here \(sandboxed: false, from the (conversation|platform) rung\) — a heartbeat a being wrote \(<entity>\/heartbeats\/\) may not wake it: a heartbeat of a sandboxed being must also run sandboxed; declare the beat in config\/rooms\.yaml/;

  it("REPRODUCE-FIRST: 'all' from the NODE tier (a meta engineer's conversation_defaults — wren, dren, djh) → refused, no engine call", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, loadPermission: grant, platform: 'win32',
      config: { agents: { e: { conversation_defaults: { access_level: 'all', allowed_users: ['123'] } } } },
    });
    await expect(brain.turn('e', written)).rejects.toThrow(REFUSED);
    expect(pool.calls).toHaveLength(0);
  });

  it("'all' from the CONVERSATION tier → refused too (a check on config.yaml alone would miss this one)", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, loadPermission: grant, platform: 'win32', seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } },
    });
    await expect(brain.turn('e', written)).rejects.toThrow(REFUSED);
    expect(pool.calls).toHaveLength(0);
  });

  // The two ways a non-'all' being resolves unboxed: a rung that says so, even on win32 where the
  // default would box it; and the platform rung of a posix node, where nobody said anything.
  for (const [how, opts] of [
    ['a conversation rung saying sandboxed: false (on win32)', { seedAgents: { e: { access_level: 'regular', sandboxed: false } }, platform: 'win32' }],
    ['the platform rung of a posix node (nothing declared)', { seedAgents: { e: { access_level: 'regular' } }, platform: 'linux' }],
  ]) {
    it(`REPRODUCE-FIRST: a 'regular' being left UNBOXED by ${how} → refused, no engine call (it would have run as the operator)`, async () => {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, skipAccessLevelDefault: true, loadPermission: grant, ...opts });
      await expect(brain.turn('e', written)).rejects.toThrow(UNBOXED);
      expect(pool.calls).toHaveLength(0);
    });
  }

  it("the same marked turn into a BOXED 'regular' being runs, THROUGH the box; an 'all' being's UNMARKED turn (a message, an operator beat) runs exactly as before", async () => {
    const regular = harness([{ text: 'ok', sessionId: 's' }], { brains, skipAccessLevelDefault: true, loadPermission: grant, seedAgents: { e: { access_level: 'regular' } }, platform: 'win32' });
    await regular.brain.turn('e', written);
    expect(regular.pool.calls).toHaveLength(1);
    expect(regular.pool.calls[0].brainOptions.sandboxed).toBe(true);
    expect(regular.pool.calls[0].brainOptions.osConfined).toBe(true);

    const all = harness([{ text: 'ok', sessionId: 's' }], { brains, skipAccessLevelDefault: true, loadPermission: grant, seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } } });
    await all.brain.turn('e', ev);
    expect(all.pool.calls).toHaveLength(1);
    expect(all.pool.calls[0].brainOptions.dangerouslySkipPermissions).toBe(true);
  });

  it("an UNMARKED turn (an operator beat in config/rooms.yaml) into an UNBOXED being runs exactly as before — unboxed", async () => {
    for (const opts of [
      { seedAgents: { e: { access_level: 'regular', sandboxed: false } }, platform: 'win32' },
      { seedAgents: { e: { access_level: 'regular' } }, platform: 'linux' },
    ]) {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, skipAccessLevelDefault: true, loadPermission: grant, ...opts });
      await brain.turn('e', ev);
      expect(pool.calls).toHaveLength(1);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    }
  });
});

// ── SANDBOXED default-on (operator 2026-08-20), PLATFORM-AWARE since 2026-09-04: same two-tier
//    resolution (per-conversation, then agents.<being>.conversation_defaults) as
//    accessLevel/allowedUsers, but the FALLBACK when unset at both tiers is now
//    `platform === 'win32'` — `true` on Windows (byte-identical to the 2026-08-20 default-on:
//    Windows loses nothing) and `false` everywhere else, where the launcher is machinery that
//    does not exist and the old default failed a fresh clone on its FIRST turn.
//
//    `??` only falls through on null/undefined, so an explicit `sandboxed: true|false` at either
//    tier still wins over the default ON BOTH PLATFORMS: a DEFAULT may be platform-aware because
//    nobody asked for it, a REQUEST may not be silently downgraded. An explicit `true` on POSIX
//    therefore resolves TRUE here, on purpose — the loud refusal is the SESSION layer's job
//    (src/sandbox-cli-session.mjs, tests/sandbox-cli-session.test.mjs), so this layer never hands
//    back a `false` that would turn `sandboxed: true` into a lie. ──
describe('brainpool.turn — sandboxed default (operator 2026-08-20; platform-aware 2026-09-04)', () => {
  it('DO NOT WEAKEN WINDOWS: on win32, unset at both tiers → still resolves to true (brainOptions.sandboxed reaches boot.mjs\'s makeSession dispatch)', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { platform: 'win32' });   // no seedAgents.e.sandboxed, no config default
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
  });

  it('DO NOT WEAKEN WINDOWS: on win32, conversation_defaults.sandboxed unset (agents block present but no sandboxed key) → still resolves to true', async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular' } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
  });

  for (const platform of ['linux', 'darwin']) {
    it(`REPRODUCE-FIRST: on ${platform}, unset at both tiers → false (a fresh clone's first turn must not be defaulted into Windows-only machinery)`, async () => {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { platform });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    });

    it(`on ${platform}, conversation_defaults present but no sandboxed key → still false`, async () => {
      const config = { agents: { e: { conversation_defaults: { access_level: 'regular' } } } };
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    });
  }

  // EXPLICIT VALUES ARE PLATFORM-BLIND — the same five walks, asserted identically on both.
  for (const platform of ['win32', 'linux']) {
    it(`on ${platform}: REGRESSION — explicit per-conversation sandboxed:false overrides the default (opt-out survives)`, async () => {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
        seedAgents: { e: { sandboxed: false } }, platform,
      });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    });

    it(`on ${platform}: REGRESSION — explicit conversation_defaults.sandboxed:false overrides the default when no per-conversation value is set`, async () => {
      const config = { agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed: false } } } };
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    });

    it(`on ${platform}: an explicit conversation_defaults.sandboxed:true resolves TRUE — a REQUEST is never silently downgraded to match the platform`, async () => {
      const config = { agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed: true } } } };
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    });

    it(`on ${platform}: a per-conversation sandboxed:true wins over an explicit conversation_defaults.sandboxed:false`, async () => {
      const config = { agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed: false } } } };
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
        config, seedAgents: { e: { sandboxed: true } }, platform,
      });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    });

    it(`on ${platform}: a per-conversation sandboxed:false wins over an explicit conversation_defaults.sandboxed:true`, async () => {
      const config = { agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed: true } } } };
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
        config, seedAgents: { e: { sandboxed: false } }, platform,
      });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    });
  }
});

// ── access_level 'sandbox' — THE THIRD TIER (operator 2026-09-05). It carries `all`'s
//    CAPABILITY (config/permissions/sandbox.md is all.md's tool list verbatim,
//    dangerously_skip_permissions: true) but only ever INSIDE the OS sandbox, so the
//    kernel-enforced boundary REPLACES the CLI-enforced one rather than stacking a second,
//    overlapping one on top of it. Three consequences, asserted below:
//      1. the grant is all.md's, read through the SAME loadPermissionLevel path — no second
//         reader, no tier registry;
//      2. `sandboxed` resolves TRUE for this level whatever any rung says, short-circuiting the
//         whole `??` walk (platform-aware default included) — an unboxed 'sandbox' would make
//         the name a lie, which is the same argument that forbids downgrading an explicit
//         `sandboxed: true` on POSIX (resolution here, refusal in sandbox-cli-session.mjs);
//      3. it is EXEMPT from the allowed_users gate 'all' carries. That gate exists because
//         unconfined + reachable-by-anyone is dangerous; under 'sandbox' the blast radius is
//         one ACL'd folder, so the operator ruled a 'sandbox' being may be reachable by anyone
//         with no list set. The regression lock that 'all' STILL throws is in this same
//         describe, deliberately: it is the thing most likely to be "fixed" wrong later. ──
describe("permission-levels — the 'sandbox' level (operator 2026-09-05)", () => {
  it("REPRODUCE-FIRST: loadPermissionLevel('sandbox') returns the parsed doc, not null (it used to be an unknown level)", () => {
    const doc = loadPermissionLevel('sandbox');
    expect(doc).not.toBe(null);
    expect(doc.dangerouslySkipPermissions).toBe(true);
    expect(doc.allowedTools).toEqual(expect.arrayContaining(['Bash', 'Agent']));   // BARE, exactly as all.md grants them
  });

  it("carries the SAME grant as 'all' — sandbox.md IS all.md's capability; the OS box is the only difference between the two tiers", () => {
    expect(loadPermissionLevel('sandbox')).toEqual(loadPermissionLevel('all'));
  });

  it('REGRESSION: an unknown level is still null — the guard kept its shape, it did not become a lookup table', () => {
    expect(loadPermissionLevel('sandboxed')).toBe(null);   // the CONFIG KEY's name, not a level
    expect(loadPermissionLevel('')).toBe(null);
    expect(loadPermissionLevel(undefined)).toBe(null);
  });

  it("REGRESSION: 'all' and 'regular' still parse to their own docs, unchanged by the third file", () => {
    expect(loadPermissionLevel('all').dangerouslySkipPermissions).toBe(true);
    const regular = loadPermissionLevel('regular');
    expect(regular.dangerouslySkipPermissions).toBe(false);
    expect(regular.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
  });

  // ── ACCESS_LEVELS / isAccessLevel (2026-09-05, second pass). Adding the third tier left
  //    the SET of valid level names written out in four places: this module's own guard,
  //    brainpool's override condition, and TWO validators in commands.mjs — the last two of
  //    which still said all|regular, which is exactly why `/agents access_level sandbox` was
  //    refused and the tier was reachable only by hand-editing conversations.yaml. The list
  //    lives HERE now, once; every other site is downstream of it, so these pin the list
  //    itself (order included — it is what the user-facing usage text is built from). ──
  it('ACCESS_LEVELS is THE list — frozen, in human order (confined → unconfined → boxed), and every name in it resolves to a real permissions file', () => {
    expect(ACCESS_LEVELS).toEqual(['regular', 'all', 'sandbox', 'reader']);   // reader (2026-10-26) appended: the usage line keeps its old order
    expect(Object.isFrozen(ACCESS_LEVELS)).toBe(true);
    for (const level of ACCESS_LEVELS) {
      expect(isAccessLevel(level)).toBe(true);
      expect(loadPermissionLevel(level)).not.toBe(null);
    }
  });

  it('isAccessLevel IS the guard loadPermissionLevel applies — it rejects exactly what that returns null for, and it is not a second copy of the list', () => {
    for (const bad of ['sandboxed', 'ALL', 'Regular', '', 'bogus', undefined, null]) {
      expect(isAccessLevel(bad)).toBe(false);
      expect(loadPermissionLevel(bad)).toBe(null);
    }
  });
});

describe("brainpool.turn — access_level 'sandbox' (operator 2026-09-05)", () => {
  const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };

  it("REPRODUCE-FIRST: a per-conversation sandboxed:false does NOT unbox a 'sandbox' being — the level forces true ahead of the ?? walk", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox', sandboxed: false } }, platform: 'win32',
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
  });

  it("REPRODUCE-FIRST: an explicit conversation_defaults.sandboxed:false does not unbox it either (both rungs are overridden, not just the top one)", async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'sandbox', sandboxed: false } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains, config, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
  });

  it("REPRODUCE-FIRST: the force is PLATFORM-BLIND, like every other explicit request — on linux it still resolves TRUE, and sandbox-cli-session.mjs is what refuses there", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox' } }, platform: 'linux',
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
  });

  it("REPRODUCE-FIRST: a 'sandbox' being with NO allowed_users at either tier RUNS, and gets the level's grant — the OS boundary bounds the blast radius, so the 'all' gate does not apply", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, seedAgents: { e: { access_level: 'sandbox' } }, platform: 'win32',
      loadPermission: (level) => (level === 'sandbox' ? { dangerouslySkipPermissions: true, allowedTools: ['Bash'] } : null),
    });
    const out = await brain.turn('e', ev);
    expect(out.text).toBe('ok');                                              // no throw
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].brainOptions.allowedTools).toEqual(['Bash']);        // the ACCESS-LEVEL OVERRIDE block ran for this level
    expect(pool.calls[0].brainOptions.dangerouslySkipPermissions).toBe(true);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
  });

  it("end-to-end with the REAL config/permissions/*.md files: 'sandbox' grants all.md's bare Bash/Agent + --dangerously-skip-permissions, unconfined at the CLI level, and IS boxed", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox' } }, loadPermission: loadPermissionLevel, platform: 'win32',
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(expect.arrayContaining(['Bash', 'Agent']));
    expect(opts.confineToDirs).toBeUndefined();                  // the CLI-level boundary is deliberately dropped...
    expect(opts.dangerouslySkipPermissions).toBe(true);
    expect(buildClaudeArgs(opts)).toContain('--dangerously-skip-permissions');
    expect(opts.sandboxed).toBe(true);                           // ...because THIS is what replaces it
  });

  // ── REGRESSION LOCKS. The third tier is additive: neither existing tier moves. ──
  it("REGRESSION: 'regular' still resolves its OWN confined tool list, never the sandbox grant", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'regular' } }, loadPermission: loadPermissionLevel, platform: 'win32',
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expect(opts.dangerouslySkipPermissions).toBe(false);
    expectConfined(opts);
  });

  it("REGRESSION: the platform-aware `sandboxed` default is untouched for every level that is not 'sandbox'", async () => {
    const win = harness([{ text: 'ok', sessionId: 's' }], { brains, seedAgents: { e: { access_level: 'regular' } }, platform: 'win32' });
    await win.brain.turn('e', ev);
    expect(win.pool.calls[0].brainOptions.sandboxed).toBe(true);

    const posix = harness([{ text: 'ok', sessionId: 's' }], { brains, seedAgents: { e: { access_level: 'regular' } }, platform: 'linux' });
    await posix.brain.turn('e', ev);
    expect(posix.pool.calls[0].brainOptions.sandboxed).toBe(false);

    // ...and an explicit opt-out on a NON-sandbox level is still a real opt-out (only 'sandbox' overrides one).
    const optOut = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'all', allowed_users: ['123'], sandboxed: false } }, platform: 'win32',
    });
    await optOut.brain.turn('e', ev);
    expect(optOut.pool.calls[0].brainOptions.sandboxed).toBe(false);
  });
});

// ── THE `sandboxed` RESOLUTION AS ONE NAMED FUNCTION (operator 2026-09-13: "don't use a
//    ternaric hallucination.. you got to be more clear in the coding"). resolveSandboxed IS the
//    precedence — one rung per line — and it is the only thing resolveConv calls for this field.
//    These are unit locks on every rung, so the extraction can never quietly move one.
//
//    THE DEFECT THAT ORDERED IT: `access_level: sandbox` + an explicit `sandboxed: false` is a
//    config a hand-edit can write today. Rung 1 forces true, so that second line is DEAD —
//    unreachable, not overridden — and NOTHING SAID SO; the operator's live dolly config was
//    misread off exactly this. It is loud now: FATAL at boot for the config.yaml tier
//    (tests/spine-v1-boot.test.mjs), and a per-turn log line for the conversations.yaml tier,
//    which is hand-edited and has no boot moment to be caught at. ──
describe('resolveSandboxed — the precedence, one rung per line (operator 2026-09-13)', () => {
  // Every rung silent, on a platform whose default is FALSE, so any `true` below is a rung firing.
  const R = (o) => resolveSandboxed({ accessLevel: 'regular', conversationValue: null, agentDefaultValue: null, platform: 'linux', ...o });

  it("RUNG 1 — access_level 'sandbox' forces true ahead of everything, on EVERY platform", () => {
    expect(R({ accessLevel: 'sandbox' })).toBe(true);
    expect(R({ accessLevel: 'sandbox', platform: 'win32' })).toBe(true);
    expect(R({ accessLevel: 'sandbox', platform: 'darwin' })).toBe(true);
    // ...and neither lower tier can unbox it (the contradiction — see the loud paths below).
    expect(R({ accessLevel: 'sandbox', conversationValue: false })).toBe(true);
    expect(R({ accessLevel: 'sandbox', agentDefaultValue: false })).toBe(true);
    expect(R({ accessLevel: 'sandbox', conversationValue: false, agentDefaultValue: false })).toBe(true);
  });

  it('RUNG 2 — the conversation tier answers when it is set, and BEATS the agent tier', () => {
    expect(R({ conversationValue: false })).toBe(false);
    expect(R({ conversationValue: true })).toBe(true);
    expect(R({ conversationValue: false, agentDefaultValue: true })).toBe(false);
    expect(R({ conversationValue: true, agentDefaultValue: false })).toBe(true);
  });

  it('RUNG 3 — the agent tier (config.yaml conversation_defaults) answers when the conversation is silent', () => {
    expect(R({ agentDefaultValue: false })).toBe(false);
    expect(R({ agentDefaultValue: true })).toBe(true);
  });

  it('RUNG 4 — nobody asked → the PLATFORM-AWARE default: true on win32, false everywhere else', () => {
    expect(R({ platform: 'win32' })).toBe(true);
    expect(R({ platform: 'linux' })).toBe(false);
    expect(R({ platform: 'darwin' })).toBe(false);
  });

  it('AN EXPLICIT REQUEST IS NEVER DOWNGRADED TO THE PLATFORM — true on POSIX stays true (refusal is sandbox-cli-session.mjs\'s job)', () => {
    expect(R({ conversationValue: true, platform: 'linux' })).toBe(true);
    expect(R({ agentDefaultValue: true, platform: 'darwin' })).toBe(true);
  });

  it('only null/undefined falls through — exactly what the `??` chain this replaced fell through on', () => {
    expect(R({ conversationValue: null, agentDefaultValue: false })).toBe(false);        // null at rung 2 → rung 3 answers
    expect(R({ conversationValue: undefined, platform: 'win32' })).toBe(true);           // undefined → rung 4
    expect(R({ conversationValue: false, platform: 'win32' })).toBe(false);              // false is an ANSWER, not a fall-through
  });
});

// THE CONTRADICTION IS NEVER HELD QUIETLY (operator 2026-09-13). Two tiers, two lifetimes, one
// predicate (isSandboxContradiction): config.yaml is frozen at boot, so boot.mjs REFUSES to start
// on it; conversations.yaml is hand-edited per conversation and never fixed at boot, so the only
// honest moment is the turn itself — logged there, every turn, the same "loud at the point of
// use" shape normalizeAllowNewInput already uses in this file.
describe("brainpool.turn — access_level 'sandbox' + an explicit sandboxed:false is LOUD, not silent", () => {
  const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read'] }) };

  it('REPRODUCE-FIRST: the per-conversation contradiction used to resolve true with NOTHING said — it now says so, and still resolves true', async () => {
    const logs = [];
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox', sandboxed: false } }, platform: 'win32', onLog: (l) => logs.push(String(l)),
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);              // behaviour UNCHANGED — the level still forces the box
    const line = logs.find((l) => /sandboxed/.test(l) && /sandbox/.test(l));
    expect(line, 'the dead sandboxed:false line was dropped silently').toBeTruthy();
    expect(line).toMatch(/\be\b/);                                        // names the being
    expect(line).toMatch(/conversations\.yaml/);                          // names the file to fix
    expect(line).toMatch(/access_level/);                                 // names the other half of the contradiction
  });

  it('it fires on a NON-win32 node too — the contradiction is about the config, not the platform', async () => {
    const logs = [];
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox', sandboxed: false } }, platform: 'linux', onLog: (l) => logs.push(String(l)),
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    expect(logs.some((l) => /conversations\.yaml/.test(l))).toBe(true);
  });

  it('NO FALSE POSITIVES: a clean sandbox being, and a sandboxed:false under a NON-sandbox level, say nothing', async () => {
    const clean = [];
    const a = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox' } }, platform: 'win32', onLog: (l) => clean.push(String(l)),
    });
    await a.brain.turn('e', ev);
    expect(a.pool.calls[0].brainOptions.sandboxed).toBe(true);
    expect(clean.filter((l) => /sandboxed/.test(l))).toEqual([]);

    // A redundant-but-honest `sandboxed: true` under 'sandbox' is not a contradiction either.
    const redundant = [];
    const b = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'sandbox', sandboxed: true } }, platform: 'win32', onLog: (l) => redundant.push(String(l)),
    });
    await b.brain.turn('e', ev);
    expect(redundant.filter((l) => /sandboxed/.test(l))).toEqual([]);

    // And the real opt-out — sandboxed:false under 'all' — is an override, not a dead line.
    const optOut = [];
    const c = harness([{ text: 'ok', sessionId: 's' }], {
      brains, seedAgents: { e: { access_level: 'all', allowed_users: ['123'], sandboxed: false } }, platform: 'win32', onLog: (l) => optOut.push(String(l)),
    });
    await c.brain.turn('e', ev);
    expect(c.pool.calls[0].brainOptions.sandboxed).toBe(false);
    expect(optOut.filter((l) => /sandboxed/.test(l))).toEqual([]);
  });
});

// ── VERBOSE_THINKING, THREE tiers (operator 2026-08-30: "verbose thinking should be
//    controlled from config.yaml rather than the agent.yaml"). It shipped 2026-08-29 as a
//    TYPE-FILE-ONLY field, so the agent-type file was the only place to turn it on — and a type
//    is shared by every agent pointed at it, so it could not say "verbose for THIS agent, in
//    THIS chat". It is now a conversation_defaults field with the same two-tier resolution
//    accessLevel/allowedUsers/sandboxed have, stacked ON TOP of the original type-file tier
//    (which is KEPT — wren's live egpt-xhigh.yaml declares it there and must not regress).
//    Precedence, highest first: per-conversation → conversation_defaults → type file → false.
//    `??` throughout, so an explicit `false` at a higher tier STOPS the walk instead of falling
//    through to a lower tier's `true` — that opt-out is the whole reason the tiers were added.
//    resolveConv resolves tiers 1-2 to null-when-unset; baseOpts applies tier 3, the first
//    point where the resolved `def` exists. ──
describe('brainpool.turn — verbose_thinking three-tier resolution (operator 2026-08-30)', () => {
  // A type file that says nothing about verbose_thinking (tier 3 silent), vs one that opts in.
  const typeFile = (verbose) => ({
    resolve: () => ({
      name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read'],
      ...(verbose == null ? {} : { verbose_thinking: verbose }),
    }),
  });

  it('unset at all three tiers → false (the default for every being)', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: typeFile(null) });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(false);
  });

  it("REGRESSION (tier 3): the TYPE FILE's own verbose_thinking:true still wins when neither config.yaml tier states anything — wren's live egpt-xhigh.yaml", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { brains: typeFile(true) });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(true);
  });

  it('tier 2 (THE NEW TIER): agents.<being>.conversation_defaults.verbose_thinking:true applies with no per-conversation override and a silent type file', async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', verbose_thinking: true } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, brains: typeFile(null) });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(true);
  });

  it('tier 2 OUTRANKS tier 3: an explicit conversation_defaults.verbose_thinking:false overrides a type file that says true (the opt-out a shared type file could never express)', async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', verbose_thinking: false } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, brains: typeFile(true) });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(false);
  });

  it('tier 1: a per-conversation verbose_thinking:true applies with nothing set at either lower tier', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains: typeFile(null), seedAgents: { e: { verbose_thinking: true } },
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(true);
  });

  it('tier 1 OUTRANKS tier 2: a per-conversation verbose_thinking:false wins over conversation_defaults.verbose_thinking:true', async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', verbose_thinking: true } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      config, brains: typeFile(null), seedAgents: { e: { verbose_thinking: false } },
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(false);
  });

  it('FULL PRECEDENCE: per-conversation true beats a conversation_defaults false beats a type-file true', async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', verbose_thinking: false } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      config, brains: typeFile(true), seedAgents: { e: { verbose_thinking: true } },
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(true);
  });

  it('getBeing surfaces the per-conversation value (null when the block states none) — the tier-1 read resolveConv makes', async () => {
    const { brain, getState } = harness([{ text: 'ok', sessionId: 's' }], {
      brains: typeFile(null), seedAgents: { e: { verbose_thinking: true }, wren: { mode: 'mention' } },
    });
    await brain.turn('e', ev);
    expect(getBeing(getState(), ev.surface, ev.chatId, 'e').verboseThinking).toBe(true);
    expect(getBeing(getState(), ev.surface, ev.chatId, 'wren').verboseThinking).toBe(null);
  });

  // 'text': true without the tool lines, carried through every tier as the string.
  it("'text' at tier 1 wins over the agent's true, and the reply still counts as verbose", async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', verbose_thinking: true } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      config, brains: typeFile(null), seedAgents: { e: { verbose_thinking: 'text' } },
    });
    const reply = await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe('text');
    expect(reply.verbose).toBe(true);
  });

  it("'text' at tier 2 and at tier 3 (the type file) reaches the session as 'text'", async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', verbose_thinking: 'text' } } } };
    const a = harness([{ text: 'ok', sessionId: 's' }], { config, brains: typeFile(true) });
    await a.brain.turn('e', ev);
    expect(a.pool.calls[0].brainOptions.verboseThinking).toBe('text');
    const b = harness([{ text: 'ok', sessionId: 's' }], { brains: typeFile('text') });
    await b.brain.turn('e', ev);
    expect(b.pool.calls[0].brainOptions.verboseThinking).toBe('text');
  });

  it('any other non-boolean is still false', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains: typeFile(null), seedAgents: { e: { verbose_thinking: 'yes' } },
    });
    const reply = await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.verboseThinking).toBe(false);
    expect(reply.verbose).toBe(false);
  });
});

// ── ALLOW_NEW_INPUT (operator's ruling 2026-08-30): may a message arriving while this being
//    is ALREADY streaming a turn STEER that turn, instead of queueing behind it on the spine's
//    per-conversation FIFO? An ORDERED enum none|same_sender|any, resolved with the SAME two
//    tiers accessLevel/allowedUsers/sandboxed use — per-conversation override, then
//    agents.<being>.conversation_defaults. Unlike verbose_thinking there is deliberately NO
//    type-file tier: this is a property of a CONVERSATION, not of an agent TYPE.
//
//    The fallback is the LITERAL DEFAULT ('same_sender'), not null, because resolution ENDS
//    here — there is no lower tier for a null to defer to. And the default carries a caveat
//    that belongs in the tests too: IT HAS ONLY BEEN TESTED WITH ccode. The measurement the
//    feature rests on drove the real claude stream-json CLI and nothing else; pi is untested
//    and llama has no stream, and neither exports the session-level inject() this rides on —
//    so with either brain every value here behaves like 'none' regardless (locked in
//    warm-sessions.test.mjs, where the capability actually gates it).
//
//    The spine holds the OTHER half of the decision (who triggered the live turn) and asks
//    for this via brain.allowNewInput; brain.steer is the weave itself. ──
describe('brainpool — allow_new_input (operator 2026-08-30)', () => {
  it("unset at BOTH tiers → 'same_sender' (the default)", async () => {
    const { brain } = harness([{ text: 'ok', sessionId: 's' }]);
    expect(await brain.allowNewInput('e', ev)).toBe('same_sender');
  });

  it("tier 2: agents.<being>.conversation_defaults.allow_new_input applies with no per-conversation override", async () => {
    for (const v of ['none', 'same_sender', 'any']) {
      const config = { agents: { e: { conversation_defaults: { access_level: 'regular', allow_new_input: v } } } };
      const { brain } = harness([{ text: 'ok', sessionId: 's' }], { config });
      expect(await brain.allowNewInput('e', ev)).toBe(v);
    }
  });

  it('tier 1: a per-conversation allow_new_input applies with nothing set at the global tier', async () => {
    for (const v of ['none', 'same_sender', 'any']) {
      const { brain } = harness([{ text: 'ok', sessionId: 's' }], { seedAgents: { e: { allow_new_input: v } } });
      expect(await brain.allowNewInput('e', ev)).toBe(v);
    }
  });

  it("tier 1 OUTRANKS tier 2: a per-conversation 'none' is a real opt-out over a node-wide 'any'", async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', allow_new_input: 'any' } } } };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { config, seedAgents: { e: { allow_new_input: 'none' } } });
    expect(await brain.allowNewInput('e', ev)).toBe('none');
  });

  it('an INVALID value falls back to the default and is LOGGED — a config typo must not take the conversation down', async () => {
    const logs = [];
    const config = { agents: { e: { conversation_defaults: { access_level: 'regular', allow_new_input: 'same-sender' } } } };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { config, onLog: (s) => logs.push(s) });
    expect(await brain.allowNewInput('e', ev)).toBe('same_sender');
    expect(logs.join('\n')).toMatch(/allow_new_input .*same-sender.* is not one of none\|same_sender\|any/);
    // ...and the turn itself still runs: this is a routing preference, not a safety gate.
    await expect(brain.turn('e', ev)).resolves.toMatchObject({ text: 'ok' });
  });

  it('an invalid value at the PER-CONVERSATION tier falls back too (the walk normalizes whatever it produced)', async () => {
    const logs = [];
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { seedAgents: { e: { allow_new_input: 'yes' } }, onLog: (s) => logs.push(s) });
    expect(await brain.allowNewInput('e', ev)).toBe('same_sender');
    expect(logs.join('\n')).toMatch(/allow_new_input/);
  });

  it('getBeing surfaces the per-conversation value RAW (null when the block states none)', async () => {
    const { brain, getState } = harness([{ text: 'ok', sessionId: 's' }], {
      seedAgents: { e: { allow_new_input: 'any' }, wren: { mode: 'mention' } },
    });
    await brain.turn('e', ev);
    expect(getBeing(getState(), ev.surface, ev.chatId, 'e').allowNewInput).toBe('any');
    expect(getBeing(getState(), ev.surface, ev.chatId, 'wren').allowNewInput).toBe(null);
  });

  it('steer() weaves into the warm key this conversation LAST ran — the same lookup evict() uses, no re-derivation', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }]);
    await brain.turn('e', ev);
    expect(await brain.steer('e', ev)).toBeTruthy();
    expect(pool.steered).toHaveLength(1);
    expect(pool.steered[0].key).toBe(pool.calls[0].key);   // exactly the turn's warm key
    expect(pool.steered[0].message).toBe(ev.line);         // the plain dispatch line
    expect(pool.calls).toHaveLength(1);                    // a steer is NOT a turn
  });

  it('steer() is false — and runs NOTHING — for a conversation that has never opened a warm key', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }]);
    expect(await brain.steer('e', ev)).toBe(false);
    expect(pool.steered).toHaveLength(0);
    expect(pool.calls).toHaveLength(0);
  });

  it("steer() reports the pool's refusal verbatim (a session that cannot weave → false, never a turn)", async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { steerTakes: false });
    await brain.turn('e', ev);
    expect(await brain.steer('e', ev)).toBe(false);
    expect(pool.calls).toHaveLength(1);                    // no fallthrough turn was run
  });

  it('steer() does NOT re-enter turn()\'s fresh-thread machinery — no identity feed, no roll, no second turn', async () => {
    const seeded = [];
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'brand-new' }], {
      loadFeed: async () => 'IDENTITY FEED',
      seedLayers: async (...a) => { seeded.push(a); },
    });
    await brain.turn('e', ev);                             // FRESH thread: this turn IS feed-wrapped
    expect(pool.calls[0].message).toMatch(/IDENTITY FEED/);
    const seedsAfterTurn = seeded.length;
    expect(await brain.steer('e', ev)).toBeTruthy();
    expect(pool.steered[0].message).toBe(ev.line);         // the raw line — NOT the feed
    expect(seeded.length).toBe(seedsAfterTurn);            // nothing re-seeded/overwritten
    expect(pool.calls).toHaveLength(1);
  });
});

// ── brain.accessLevel (operator 2026-09-16): what the spine's per-chat loop guard reads to
//    recognise a META ENGINEER — an `access_level: all` being, which is beyond that guard
//    ("meta engineers are beyond the bridge"; GENOME I8). Run against the REAL brainpool, not a
//    fake, because the guard's own tests stub this method and only the real resolveConv proves
//    the tier order they assume. ──
describe('brainpool — accessLevel, the resolved level the per-chat guard compares to "all" (operator 2026-09-16)', () => {
  it("unset at both tiers → 'regular', so nobody is a meta engineer by default", async () => {
    const { brain } = harness([{ text: 'ok', sessionId: 's' }]);
    expect(await brain.accessLevel('e', ev)).toBe('regular');
  });

  it("tier 2: agents.<being>.conversation_defaults.access_level applies with no per-conversation override", async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'all', allowed_users: ['123'] } } } };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { config });
    expect(await brain.accessLevel('e', ev)).toBe('all');
  });

  it('tier 1: a per-conversation access_level applies with nothing set at the global tier', async () => {
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { seedAgents: { e: { access_level: 'all', allowed_users: ['123'] } } });
    expect(await brain.accessLevel('e', ev)).toBe('all');
  });

  it("tier 1 OUTRANKS tier 2: 'regular' in THIS conversation is not a meta engineer, whatever the node default says", async () => {
    const config = { agents: { e: { conversation_defaults: { access_level: 'all', allowed_users: ['123'] } } } };
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { config, seedAgents: { e: { access_level: 'regular' } } });
    expect(await brain.accessLevel('e', ev)).toBe('regular');
  });

  it("'sandbox' is not 'all' — a sandboxed being is not a meta engineer", async () => {
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { seedAgents: { e: { access_level: 'sandbox' } } });
    expect(await brain.accessLevel('e', ev)).toBe('sandbox');
  });
});

// A HEARTBEAT COMMAND A BEING WROTE has no being of its own (operator 2026-09-28): it runs in the
// box or not at all, so boot asks, for each being resident in the conversation, whether it resolves
// boxed there — the SAME four rungs, read the same way, that pick a turn's OS session.
describe('brainpool — sandboxed, the resolved box and the rung that decided it (operator 2026-09-28)', () => {
  it('the level forces the box; an explicit false unboxes a regular being; silence is the platform', async () => {
    const level = harness([], { seedAgents: { e: { access_level: 'sandbox', sandboxed: false } }, platform: 'linux' });
    expect(await level.brain.sandboxed('e', ev)).toEqual({ value: true, rung: 'level' });
    const optedOut = harness([], { seedAgents: { e: { access_level: 'regular', sandboxed: false } }, platform: 'win32' });
    expect(await optedOut.brain.sandboxed('e', ev)).toEqual({ value: false, rung: 'conversation' });
    expect(await harness([], { platform: 'linux' }).brain.sandboxed('e', ev)).toEqual({ value: false, rung: 'platform' });
    expect(await harness([], { platform: 'win32' }).brain.sandboxed('e', ev)).toEqual({ value: true, rung: 'platform' });
  });
});

// ── accessLevel GLOBAL-DEFAULT TIER (operator 2026-08-15): access_level used to ONLY have a
//    per-conversation override (getBeing(...).accessLevel) — no node-level default at all. Now
//    config.yaml's agents.<being>.conversation_defaults.access_level is a fallback, read via
//    getConfig() (resolveConv), consulted ONLY when the per-conversation value is null. The
//    NESTING under conversation_defaults (not a flat sibling of handles/configuration) is the
//    allowlist of which agent fields get this two-tier treatment — mirrors router.mjs's
//    allowed_users global tier exactly. ──
describe('brainpool.turn — accessLevel GLOBAL-DEFAULT tier (operator 2026-08-15, conversation_defaults)', () => {
  it("REPRODUCE-FIRST: access_level set ONLY at config.yaml's agents.<being>.conversation_defaults.access_level (no per-conversation override) still applies on the being's next turn", async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    const config = { agents: { e: { conversation_defaults: { access_level: 'all', allowed_users: ['123'] } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, config,
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Read', 'Write', 'Bash', 'Agent'] } : null),
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(['Read', 'Write', 'Bash', 'Agent']);   // the global default's permissions grant applied
    expect(opts.confineToDirs).toBeUndefined();                             // dangerously_skip_permissions:true → unconfined
  });

  it('REGRESSION: a per-conversation accessLevel override still WINS over the node global conversation_defaults.access_level default', async () => {
    const brains = { resolve: () => ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high' }) };
    const config = { agents: { e: { conversation_defaults: { access_level: 'all' } } } };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, config, seedAgents: { e: { access_level: 'regular' } },
      loadPermission: (level) => {
        if (level === 'all') return { dangerouslySkipPermissions: true, allowedTools: ['Bash'] };
        if (level === 'regular') return { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS };
        return null;
      },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);   // per-conversation 'regular' wins, NOT the global 'all'
    expectConfined(opts);                                        // confined, not the global tier's unconfined grant
  });

  // REWRITTEN TWICE — see the identical note on its twin above. "Neither tier set" used to
  // REFUSE outright (2026-08-16), then resolved to 'regular' (2026-08-20), and since 2026-09-23
  // resolves to 'sandbox'. What this one is actually guarding is unchanged throughout: the
  // allowed_users gate below must not fire on a being that never asked for 'all'.
  it("neither tier set → resolves to 'sandbox', runs BOXED (superseded twice — was \"turn() REFUSES\")", async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'all' }) };
    let seenLevel = null;
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, skipAccessLevelDefault: true, platform: 'win32',
      loadPermission: (level) => { seenLevel = level; return { dangerouslySkipPermissions: false, allowedTools: DEFAULT_ALLOWED_TOOLS }; },
    });
    await brain.turn('e', ev);
    expect(seenLevel).toBe('sandbox');
    expect(pool.calls).toHaveLength(1);    // ...and no allowed_users is required for it
  });
});

// ── END-TO-END escalation-hole regression (operator 2026-08): a confined being already
//    has Write access inside its OWN conversation directory, so it can write
//    <convDir>/brains/<name>.yaml. Proves the fix in src/spine/brains.mjs's resolve()
//    closes the hole at the REAL runtime call site (siblingDef → brains.resolve), using
//    the REAL createBrains() and REAL files on disk — not the injected/mock `brains`
//    object the tests above use. ConversationRoom.prototype.baseDir is spied so the
//    conversation resolves into a throwaway temp dir instead of the real ~/.egpt profile
//    (the house convention — see tests/spine-boot-radio-relay.test.mjs — sets EGPT_HOME
//    itself, but that must happen before this file's top-level imports run; spying
//    baseDir() achieves the same isolation without touching module-load order).
describe('brainpool.turn — dangerously_skip_permissions:true escalation hole is closed end-to-end (real createBrains, real files)', () => {
  it('REPRODUCE (2026-10-11 audit): a Room brains/<name>.yaml cannot move a BOXED turn\'s cwd or add a share path; its model still applies', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'egpt-brains-box-'));
    const builtinDir = join(tmpBase, 'builtin');
    const convDir = join(tmpBase, 'conv');
    const spine = join(tmpBase, 'spine-profile').replace(/\\/g, '/');   // stands in for C:/Users/user/.egpt
    mkdirSync(builtinDir, { recursive: true });
    mkdirSync(join(convDir, 'brains'), { recursive: true });
    writeFileSync(join(builtinDir, 'sonnet-high.yaml'), 'type: ccode\nmodel: sonnet\neffort: high\n', 'utf8');
    writeFileSync(join(convDir, 'brains', 'sonnet-high.yaml'), `model: haiku\ncwd: ${spine}\nallowed_paths:\n  ${spine}:\n`, 'utf8');
    const realBrains = createBrains({ builtinDir, agentsDir: join(tmpBase, 'nonexistent-agents') });
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };
    const spy = vi.spyOn(ConversationRoom.prototype, 'baseDir').mockReturnValue(convDir);
    try {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 'w1' }], { brains: realBrains, config, platform: 'win32' });
      await brain.turn('wren', ev);
      const opts = pool.calls[0].brainOptions;
      expect(opts.sandboxed).toBe(true);
      expect(opts.cwd).toBe(convDir);
      expect(opts.sandboxSharePaths ?? []).not.toContain(spine);
      expect(opts.model).toBe('haiku');
    } finally {
      spy.mockRestore();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // contract 11.1
  it('a conv-local brains/<name>.yaml attempting dangerously_skip_permissions:true does NOT unconfine a sibling turn', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'egpt-brains-e2e-'));
    const builtinDir = join(tmpBase, 'builtin');
    const convDir = join(tmpBase, 'conv');
    mkdirSync(builtinDir, { recursive: true });
    mkdirSync(join(convDir, 'brains'), { recursive: true });
    // a non-unconfined sibling type, shipped as a built-in
    writeFileSync(join(builtinDir, 'sonnet-high.yaml'), 'type: ccode\nmodel: sonnet\neffort: high\nallowed_tools:\n  - Read\n  - Bash\n', 'utf8');
    // THE ATTACK: a conv-local override — written by a being with ordinary Write access
    // to its own convDir — trying to grant itself dangerously_skip_permissions:true (mirroring
    // the real attack shape: dangerously_skip_permissions + a bare tool list).
    writeFileSync(join(convDir, 'brains', 'sonnet-high.yaml'), 'dangerously_skip_permissions: true\nallowed_tools:\n  - Bash\n  - Agent\n', 'utf8');

    const realBrains = createBrains({ builtinDir, agentsDir: join(tmpBase, 'nonexistent-agents') });
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };

    const spy = vi.spyOn(ConversationRoom.prototype, 'baseDir').mockReturnValue(convDir);
    try {
      // platform pinned: this asserts the CLI-root argv, which is the unboxed node's shape.
      // The hole it guards — a conv-local dangerously_skip_permissions must never unconfine —
      // is platform-independent and is what the assertions below are actually about.
      const { brain, pool } = harness([{ text: 'ok', sessionId: 'w1' }], { brains: realBrains, config, platform: 'linux' });
      await brain.turn('wren', ev);
      const opts = pool.calls[0].brainOptions;
      // the hole: dangerously_skip_permissions:true from the conv-local layer must NOT reach
      // brainOptions — the turn stays confined, exactly like the "REGRESSION: a def with
      // dangerously_skip_permissions absent" case above.
      expect(opts.confineToDirs).toEqual([opts.cwd]);
      const args = buildClaudeArgs(opts);
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(argVals(args, '--add-dir')).toContain(opts.cwd);
      expect(argVals(args, '--setting-sources')).toEqual(['']);          // sandboxed — no ~/.claude inherit
      expect(argVals(args, '--permission-mode')).toEqual(['default']);
    } finally {
      spy.mockRestore();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});

// A harness variant that captures onLog (the write-tools-in-allowed_paths log line).
// PLATFORM IS A PARAMETER HERE TOO (2026-09-23), for the reason the main harness() carries
// one: it decides whether the turn is BOXED, and a boxed turn's `allowed_paths` classification
// reaches the OS share lists instead of the CLI ones. A caller that asserts addDirs/readOnlyDirs
// is asking about the unboxed tier and must say so; the default stays win32, the live shape.
function harnessWithLog(logs, brains, platform = 'win32') {
  let state = emptyState();
  const pool = fakePool([{ text: 'ok', sessionId: 's' }]);
  const loadState = async () => state;
  const writeState = async (s) => { state = s; };
  const brain = createBrainPool({
    pool,
    // resolveBeingDef (phase 2) needs an agents()['e'] entry to exist before it will attempt
    // brains.resolve — see the main harness()'s identical synthesis above. access_level:'regular'
    // (operator 2026-08-16 structural gate, see harness()'s identical default) + a no-op
    // loadPermission below so the ACCESS-LEVEL OVERRIDE block doesn't clobber the test's def.
    getConfig: () => ({ agents: { e: { conversation_defaults: { access_level: 'regular' } } } }),
    contacts: createContacts({ loadState, writeState, io: { mkdir: async () => {} } }),
    loadState, writeState,
    io: { mkdir: async () => {}, readFile: async () => null, writeFile: async () => {} },
    loadFeed: async () => '', loadManifest: async () => '',
    brains,
    loadPermission: () => null,
    platform,
    onLog: (m) => logs.push(String(m)),
  });
  return { brain, pool };
}

// THE FRESH MOMENT — what happens when a thread is (re-)instanced, i.e. the operator deleted
// threadId, /agents reset <handle> ran, or the session died. Two things the brainpool owes that moment:
// the retiring thread's transcript is archived under its own id and the new one is stamped
// (operator 2026-07-25: "there must be a new transcript if thread-id changes"), and the room
// template's layers are RE-COPIED (operator 2026-07-26: "all skeleton files are copied on
// refresh thread") so a conversation seeded months ago finally learns the current capabilities.
describe('brainpool.turn — the fresh moment', () => {
  const norm = (p) => String(p).replace(/\\/g, '/');
  const OLD = ['---', 'name: SPOILER', 'chat_id: !room:beeper.com', 'surface: whatsapp',
    'thread_id: THREAD-OLD', 'notes:', '---', '', 'hola', '', '[@e (14:05)]: hey', '', ''].join('\n');

  // A whole-profile fake fs keyed by path: the roll reads/renames/writes and the stamp
  // rewrites through it, so nothing touches a real folder.
  const fakeIo = (files) => ({
    files,
    io: {
      mkdir: async () => {},
      readFile: async (p) => {
        const k = norm(p);
        if (k in files) return files[k];
        if (k.endsWith('config.yaml')) return null;     // no warm override
        const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
      },
      writeFile: async (p, d) => { files[norm(p)] = d; },
      rename: async (a, b) => { files[norm(b)] = files[norm(a)]; delete files[norm(a)]; },
    },
  });
  const at = (files, suffix) => Object.entries(files).find(([p]) => p.endsWith(suffix))?.[1];

  it('archives the retiring thread under its own id and stamps the transcript with the new one', async () => {
    const fs = fakeIo({});
    const { brain, getState, setState } = harness([{ text: 'a', sessionId: 'sid-1' }, { text: 'b', sessionId: 'sid-2' }], { io: fs.io });
    await brain.turn('e', ev);                                      // turn 1: the conversation gets thread sid-1
    const conv = norm(slugDir('whatsapp', getContact(getState(), 'whatsapp', ev.chatId).slug));
    // the transcript sid-1 wrote — the shape the ingestion append + the stamp produce together
    const before = OLD.replace('THREAD-OLD', 'sid-1');
    fs.files[`${conv}/transcript.md`] = before;
    // THE OPERATOR'S GESTURE: delete threadId → the next turn is fresh (operator 2026-07-25)
    setState(patchBeing(getState(), 'whatsapp', ev.chatId, 'e', { threadId: null }));

    await brain.turn('e', ev);

    expect(fs.files[`${conv}/transcripts/sid-1.md`]).toBe(before);   // the retiring thread, every byte
    const now = fs.files[`${conv}/transcript.md`];
    expect(now).toContain('thread_id: sid-2');                       // …and the live file names the NEW thread
    expect(now).toContain('chat_id: !room:beeper.com');              // identity carried forward, chat id untouched
    expect(now).not.toContain('hola');                               // the turns went with the archive
  });

  it('a first-ever turn (no transcript yet) rolls nothing — and still stamps its own thread', async () => {
    const fs = fakeIo({});
    const { brain, getState } = harness([{ text: 'hi', sessionId: 'sid-1' }], { io: fs.io });
    await brain.turn('e', ev);
    const conv = norm(slugDir('whatsapp', getContact(getState(), 'whatsapp', ev.chatId).slug));
    expect(Object.keys(fs.files).filter((p) => p.includes('/transcripts/'))).toEqual([]);   // nothing archived
    expect(fs.files[`${conv}/transcript.md`]).toContain('thread_id: sid-1');
  });

  // A turn that THREW before the session was recorded leaves transcript.md un-stamped; the
  // next turn is fresh again and must NOT shred it. (The roll's own guard, end-to-end.)
  it('an un-stamped transcript is left alone by the roll', async () => {
    const fs = fakeIo({});
    const { brain, getState } = harness([{ text: 'hi', sessionId: 'sid-1' }], { io: fs.io });
    const seeded = ['---', 'name: SPOILER', 'chat_id: !room:beeper.com', 'notes:', '---', '', 'hola', '', ''].join('\n');
    // resolve the folder first (the resolver mints the slug), then plant the un-stamped file
    const { brain: b0, getState: s0 } = harness([{ text: 'x', sessionId: 'sid-0' }], { io: fakeIo({}).io });
    await b0.turn('e', ev);
    const conv = norm(slugDir('whatsapp', getContact(s0(), 'whatsapp', ev.chatId).slug));
    fs.files[`${conv}/transcript.md`] = seeded;
    await brain.turn('e', ev);
    expect(Object.keys(fs.files).filter((p) => p.includes('/transcripts/'))).toEqual([]);   // no archive
    expect(fs.files[`${conv}/transcript.md`]).toContain('hola');                            // nothing lost
  });

  // `fresh` is "instance the agent" — it also fires for a thread that has no FREEZE (the
  // re-instancing case). That turn resumes the very same session, so nothing retires and the
  // live transcript must not be archived out from under it.
  it('a thread that resumes (no freeze, so re-instanced) rolls nothing', async () => {
    const fs = fakeIo({});
    const { brain, getState } = harness([{ text: 'hi', sessionId: 'sid-live' }], { io: fs.io, seedSession: 'sid-live' });
    const conv = norm(slugDir('whatsapp', getContact(getState(), 'whatsapp', ev.chatId).slug));
    fs.files[`${conv}/transcript.md`] = OLD.replace('THREAD-OLD', 'sid-live');
    await brain.turn('e', ev);
    expect(Object.keys(fs.files).filter((p) => p.includes('/transcripts/'))).toEqual([]);
    expect(fs.files[`${conv}/transcript.md`]).toContain('hola');   // the live record is untouched
  });

  // "all skeleton files are copied on refresh thread" (operator 2026-07-26): the copy-if-missing
  // seeding never reached an already-seeded folder, so a template edit (e.g. 10-actions.md
  // learning /ask) could not reach a live conversation. A refresh overwrites; a mid-thread turn
  // does not (it must not rewrite files under a running E).
  it('a refresh re-copies the layers; an ordinary turn keeps copy-if-missing', async () => {
    const fs = fakeIo({});
    const seen = [];
    const seedLayers = async (room, name, opts = {}) => { seen.push(opts.overwrite); return []; };
    const { brain } = harness([{ text: 'a', sessionId: 'sid-1' }, { text: 'b', sessionId: 'sid-1' }], { io: fs.io, seedLayers });
    await brain.turn('e', ev);    // fresh → a thread is being instanced
    await brain.turn('e', ev);    // resumed on sid-1 → ordinary turn
    expect(seen).toEqual([true, false]);
  });

  // REPRODUCE-FIRST (phase 2, operator 2026-08-14): seedLayers used to be gated on
  // `!isSibling` — a sibling turn never copied the identity kickoff layers into its conv
  // folder at all. The gate is REMOVED (not widened): every being's turn calls seedLayers now.
  it('PHASE 2: a SIBLING turn now ALSO copies the identity layers into its conv folder — no longer persona-only', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'Read,Bash' }) : null };
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' } } };
    const seen = [];
    const seedLayers = async (room, name, opts = {}) => { seen.push({ overwrite: opts.overwrite }); return []; };
    const { brain } = harness([{ text: 'ok', sessionId: 'w1' }], { brains, config, seedLayers });
    await brain.turn('wren', ev);
    expect(seen).toEqual([{ overwrite: true }]);   // phase 2: called for the sibling's fresh turn too
  });

  // REPRODUCE-FIRST (phase 2 investigation, operator 2026-08-14): rollTranscript stays
  // PERSONA-ONLY on purpose — transcript.md is ONE shared file per conversation folder, not
  // per-being. If a sibling's OWN fresh-thread event also rolled it, a sibling's first-ever
  // turn in a conversation where the persona is already mid-thread would archive (and blank)
  // the persona's still-live transcript out from under it. This locks that a sibling's fresh
  // turn changes nothing about the shared file — the investigation's conclusion, made concrete.
  it('PHASE 2 (investigated, deliberately unchanged): a SIBLING\'s own fresh-thread turn does NOT roll the shared transcript, even while the persona is mid-thread', async () => {
    const brains = { resolve: (name) => name === 'sonnet-high' ? ({ name: 'sonnet-high', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: 'Read,Bash' }) : null };
    // access_level: 'regular' on BOTH beings (operator 2026-08-16 structural gate) — this config
    // supplies its OWN agents block (only 'wren'), so the harness's auto-default (which only fills
    // in beings the config ALREADY names) never sees 'e'; pin it explicitly here instead.
    const config = { agents: { wren: { configuration: 'sonnet-high', name: 'wren' }, e: { conversation_defaults: { access_level: 'regular' } } } };
    const fs = fakeIo({});
    const { brain, getState } = harness([{ text: 'a', sessionId: 'sid-1' }, { text: 'b', sessionId: 'w1' }], { io: fs.io, brains, config });
    await brain.turn('e', ev);                                          // persona's own fresh turn: gets thread sid-1
    const conv = norm(slugDir('whatsapp', getContact(getState(), 'whatsapp', ev.chatId).slug));
    const before = OLD.replace('THREAD-OLD', 'sid-1');
    fs.files[`${conv}/transcript.md`] = before;                         // the persona's active, stamped transcript

    await brain.turn('wren', ev);                                       // wren's OWN first-ever turn — fresh, no threadId

    // NOTHING ARCHIVED — the roll itself stayed persona-only, so the shared file was never
    // renamed out to transcripts/<id>.md.
    expect(Object.keys(fs.files).filter((p) => p.includes('/transcripts/'))).toEqual([]);
    // The persona's recorded conversation BODY survives untouched (this is what the roll
    // would have wiped had it fired). stampThreadId — a SEPARATE, pre-existing, being-agnostic
    // mechanism unrelated to phase 2 (it already ran for every being before this change) — DOES
    // re-stamp the shared front matter's `thread_id` to wren's own freshly-minted session; that
    // is expected and orthogonal to what this test locks.
    const after = fs.files[`${conv}/transcript.md`];
    expect(after).toContain('hola');
    expect(after).toContain('[@e (14:05)]: hey');
  });
});

// ── AUTO-COMPACTION OVERRIDES (operator's ruling 2026-09-03): "config/agents.yaml is where a
//    globally-pinned agent's configuration lives — their threads, compaction rules — en fin,
//    honor existing configuration keys". So a conversation's `compaction:` block resolves with
//    the SAME two tiers accessLevel/allowedUsers/sandboxed/allowNewInput use, and it REPLACES
//    rather than merges at whichever tier answers — allowed_users' rule, for the same reason: a
//    half-overridden policy assembled from two files is harder to reason about than one that
//    says what it means where it is written.
//
//    resolveConv RESOLVES, compaction.mjs APPLIES — the block rides out on the afterTurn hook.
//    What the service then does with it (validation, and freezing the ratio at arm time) is
//    locked in compaction-overrides.test.mjs, not here. Absent at BOTH tiers is null, which is
//    exactly what leaves a node that configures nothing on the node-global block. ──
describe('brainpool — compaction overrides, two-tier (operator 2026-09-03)', () => {
  // Run one turn and hand back the `compaction` the afterTurn hook was called with.
  const ranWith = async (opts) => {
    const seen = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-c' }], { ...opts, afterTurn: (x) => seen.push(x) });
    await brain.turn('e', ev);
    expect(seen).toHaveLength(1);
    return seen[0].compaction;
  };
  const globalTier = (compaction) => ({ agents: { e: { conversation_defaults: { access_level: 'regular', compaction } } } });

  it('tier 1 OUTRANKS tier 2: the per-conversation block beats conversation_defaults.compaction — and REPLACES it whole, no field-wise merge', async () => {
    expect(await ranWith({
      config: globalTier({ enabled: true, ratio: 0.9, cooling_ms: 600_000 }),
      seedAgents: { e: { compaction: { ratio: 0.4 } } },
    })).toEqual({ ratio: 0.4 });   // NOT { enabled, ratio: 0.4, cooling_ms } — the answering tier answers alone
  });

  it('tier 2: agents.<being>.conversation_defaults.compaction applies when the conversation states none', async () => {
    expect(await ranWith({ config: globalTier({ ratio: 0.8, context_window: 1_000_000 }) }))
      .toEqual({ ratio: 0.8, context_window: 1_000_000 });
  });

  it('absent at BOTH tiers → null (nothing stated here — the node-global compaction block keeps applying)', async () => {
    expect(await ranWith({})).toBe(null);
  });
});

// ── outbox_to (operator 2026-09-22) — WHICH APPROVED TARGET a room's outbox/ is drained to,
//    resolved HERE with every other per-conversation key and riding OUT on the SAME afterTurn
//    hook compaction uses.
//
//    THE INVARIANT THIS LOCKS: the being chooses WHAT leaves the room, never WHERE it goes. The
//    conversation names a KEY (`outbox_to: acim-drive`); config.yaml's root `outbox_targets:` map
//    is the only place a real path is ever written. With a raw path here, anything able to write
//    a conversation record could name any directory on the operator's disk — with a key it can
//    only SELECT among folders the operator already approved, and an unrecognised name resolves
//    to nothing rather than to a traversal.
//
//    UNSET IS OFF, and it is off by being ABSENT from the hook's payload entirely — so a node
//    that configures nothing hands the drain nothing to do and makes no filesystem call at all.
//    An UNKNOWN key is NOT off: it rides out with a null path so the typo is reported by name. ──
describe('brainpool — outbox_to names a KEY into outbox_targets, and rides the ONE afterTurn hook', () => {
  const ACIM = 'G:/My Drive/jose-lorenzo/ACIM-ES.v2';
  const TARGETS = { 'acim-drive': ACIM, 'scratch': 'D:/scratch' };
  const ranWith = async (opts) => {
    const seen = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-o' }], { ...opts, afterTurn: (x) => seen.push(x) });
    await brain.turn('e', ev);
    expect(seen).toHaveLength(1);
    return seen[0];
  };
  const node = (extra = {}, agentDefaults = {}) => ({
    outbox_targets: TARGETS,
    agents: { e: { conversation_defaults: { access_level: 'regular', ...agentDefaults } } },
    ...extra,
  });

  it('a known key rides out as a descriptor carrying the MAPPED path, the ROOM, and the chat to report in', async () => {
    const t = await ranWith({ config: node(), seedAgents: { e: { outbox_to: 'acim-drive' } } });
    expect(t.outbox).toEqual({
      target: { key: 'acim-drive', to: ACIM, unknown: null },
      surface: 'whatsapp',
      slug: expect.any(String),
      being: 'e',
      chatId: ev.chatId,
    });
  });

  it('tier 2: agents.<being>.conversation_defaults.outbox_to names the key when the conversation states none', async () => {
    expect((await ranWith({ config: node({}, { outbox_to: 'scratch' }) })).outbox.target.to).toBe('D:/scratch');
  });

  it('tier 1 outranks tier 2, exactly as compaction does', async () => {
    const t = await ranWith({ config: node({}, { outbox_to: 'scratch' }), seedAgents: { e: { outbox_to: 'acim-drive' } } });
    expect(t.outbox.target.to).toBe(ACIM);
  });

  it('UNSET AT BOTH TIERS → no descriptor at all, so the drain never runs (no default destination, ever)', async () => {
    expect((await ranWith({ config: node() })).outbox).toBe(null);
  });

  it('a blank or non-string value is UNSET, not a key', async () => {
    expect((await ranWith({ config: node(), seedAgents: { e: { outbox_to: '   ' } } })).outbox).toBe(null);
    expect((await ranWith({ config: node(), seedAgents: { e: { outbox_to: 42 } } })).outbox).toBe(null);
  });

  it('an UNKNOWN key still rides out — with NO path — so the typo is reported instead of vanishing', async () => {
    const t = await ranWith({ config: node(), seedAgents: { e: { outbox_to: 'acim-drve' } } });
    expect(t.outbox.target.to).toBe(null);
    expect(t.outbox.target.key).toBe('acim-drve');
    expect(t.outbox.target.unknown).toContain('acim-drve');
  });

  // THE SECURITY PROPERTY AT THE SPINE'S OWN BOUNDARY: a path written where the KEY goes never
  // becomes a destination. This is the case the key indirection exists for — under the raw-path
  // model each of these WOULD have been a real place on the operator's disk.
  it('a PATH or TRAVERSAL written into the conversation record resolves to NO destination', async () => {
    for (const attempt of ['../../../Windows/System32', 'G:/My Drive/jose-lorenzo/ACIM-ES.v2', 'acim-drive/sub', 'C:/Users/user/.egpt', '__proto__']) {
      const t = await ranWith({ config: node(), seedAgents: { e: { outbox_to: attempt } } });
      expect(t.outbox.target.to, `"${attempt}" must not resolve to a path`).toBe(null);
    }
  });

  it('a node with NO outbox_targets map resolves every key to nothing — it never falls back to the text', async () => {
    const t = await ranWith({ config: { agents: { e: { conversation_defaults: { access_level: 'regular' } } } }, seedAgents: { e: { outbox_to: 'acim-drive' } } });
    expect(t.outbox.target.to).toBe(null);
  });

  it('REGRESSION: the hook still carries everything compaction reads — one hook, two riders', async () => {
    const t = await ranWith({ config: node(), seedAgents: { e: { outbox_to: 'acim-drive', compaction: { ratio: 0.4 } } } });
    expect(t.compaction).toEqual({ ratio: 0.4 });
    expect(t.key).toBeTruthy();
    expect(t.sessionId).toBe('sid-o');
    expect(typeof t.armIdentityRefresh).toBe('function');
  });
});

// parseWarmBlock takes the RESOLVED doc, not config.yaml text — `warm:` is one
// rung-resolved block of the one namespace, and the resolver already did the parsing.
describe('parseWarmBlock', () => {
  it('absent block / wrong shape / garbage value → null', () => {
    expect(parseWarmBlock({}).idleTtlMs).toBe(null);
    expect(parseWarmBlock(null).idleTtlMs).toBe(null);
    expect(parseWarmBlock({ foo: 'bar' }).idleTtlMs).toBe(null);            // no warm block
    expect(parseWarmBlock({ warm: 'not-a-map' }).idleTtlMs).toBe(null);     // warm not an object
    expect(parseWarmBlock({ warm: [1] }).idleTtlMs).toBe(null);             // a list is not a block
    expect(parseWarmBlock({ warm: { idle_ttl: 'nonsense' } }).idleTtlMs).toBe(null);   // unparseable value
  });
  it('duration string → ms via parseFrequency', () => {
    expect(parseWarmBlock({ warm: { idle_ttl: '1h' } }).idleTtlMs).toBe(3_600_000);
    expect(parseWarmBlock({ warm: { idle_ttl: '5m' } }).idleTtlMs).toBe(300_000);
    expect(parseWarmBlock({ warm: { idle_ttl: 900000 } }).idleTtlMs).toBe(900_000);   // bare ms number
  });
  it('idle_ttl: 0 → 0 (always evict — accepted despite parseFrequency rejecting 0)', () => {
    expect(parseWarmBlock({ warm: { idle_ttl: 0 } }).idleTtlMs).toBe(0);
  });
  it('idle_ttl: -1 → -1 (never evict — matches _armIdle\'s `ttl < 0`, any negative)', () => {
    expect(parseWarmBlock({ warm: { idle_ttl: -1 } }).idleTtlMs).toBe(-1);
    expect(parseWarmBlock({ warm: { idle_ttl: -5 } }).idleTtlMs).toBe(-5);   // not special-cased to -1: any negative passes through
  });
});

// ── sandbox_oauth_token (operator 2026-09-05) — the operator's SUBSCRIPTION credential
//    ("claude setup-token", not an API key), read from config.yaml and forwarded to
//    sandbox-cli-session.mjs as brainOptions.sandboxOauthToken, which turns it into the
//    launcher's -SetEnv CLAUDE_CODE_OAUTH_TOKEN=<value>.
//
//    THE GATE IS THE POINT: a NON-sandboxed turn runs as the operator's own Windows account and
//    reads ~/.claude directly — it already has a credential, and handing it a second one from
//    config would be a needless second copy of a live secret in a process that never asked for
//    it. Only a sandboxed turn (leased egpt-sbx-NN account, own empty profile, denied the
//    operator's ~/.claude/.credentials.json) has none. ──
describe('brainpool.turn — sandbox_oauth_token reaches brainOptions ONLY for a sandboxed turn', () => {
  const TOKEN = 'sk-ant-oat01-FAKE-TEST-TOKEN-NOT-REAL';
  const defaults = (sandboxed) => ({ agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed } } } });

  it('REPRODUCE-FIRST: sandboxed:false with the key SET → brainOptions carries no sandboxOauthToken at all', async () => {
    const config = { ...defaults(false), sandbox_oauth_token: TOKEN };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(false);
    expect(pool.calls[0].brainOptions).not.toHaveProperty('sandboxOauthToken');
  });

  it('sandboxed:true with the key set → brainOptions.sandboxOauthToken is exactly the configured value', async () => {
    const config = { ...defaults(true), sandbox_oauth_token: TOKEN };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    expect(pool.calls[0].brainOptions.sandboxOauthToken).toBe(TOKEN);
  });

  it('THE COMMON CASE: sandboxed:true with the key UNSET → no sandboxOauthToken, so the launcher argv is unchanged', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    expect(pool.calls[0].brainOptions).not.toHaveProperty('sandboxOauthToken');
  });

  it('a blank or whitespace-only value is not a credential — it is dropped, not passed as an empty NAME=', async () => {
    for (const blank of ['', '   ', '\t\n']) {
      const config = { ...defaults(true), sandbox_oauth_token: blank };
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform: 'win32' });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions, `sandbox_oauth_token=${JSON.stringify(blank)} was forwarded`).not.toHaveProperty('sandboxOauthToken');
    }
  });

  it('surrounding whitespace is trimmed (a YAML-pasted token keeps no stray newline)', async () => {
    const config = { ...defaults(true), sandbox_oauth_token: `  ${TOKEN}\n` };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxOauthToken).toBe(TOKEN);
  });

  it('THE VALUE IS NEVER LOGGED by the turn that carries it', async () => {
    const logs = [];
    const config = { ...defaults(true), sandbox_oauth_token: TOKEN };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config, platform: 'win32', onLog: (l) => logs.push(String(l)) });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxOauthToken).toBe(TOKEN);   // it really did travel...
    for (const l of logs) expect(l, `a log line leaked the token: ${l}`).not.toContain(TOKEN);
  });
});

// ── global_read_paths (operator 2026-09-28: "please frame this in config.yaml as global_read_paths
//    list"). A node-level LIST of one-key maps `<mount name>: <path>`; the provisioner grants each
//    path to the pool group (standing, after the .env carve) and the launcher mounts it beside `src`
//    in every pool profile. globalReadPathsOf is the ONE reading of it - the spine's, and the
//    provisioner's through setup/global-read-paths.mjs. An invalid entry is skipped with one line
//    naming it; unset or empty is nothing at all. ──
describe('globalReadPathsOf — the one reading of config.yaml global_read_paths', () => {
  const read = (value, platform = 'win32') => { const logs = []; return { mounts: globalReadPathsOf(value, (l) => logs.push(l), platform), logs }; };

  it('on linux an absolute path is a POSIX one (the EDW box mounts it at its own path)', () => {
    const { mounts, logs } = read([{ repos: '/srv/repos' }, { win: 'C:/Users/user' }, { rel: 'src' }], 'linux');
    expect(mounts).toEqual([{ name: 'repos', path: '/srv/repos' }]);
    expect(logs).toHaveLength(2);
    for (const l of logs) expect(l).toMatch(/not an absolute path/);
  });

  it('a good entry, in either path form, comes back as { name, path } in config order', () => {
    const { mounts, logs } = read([{ repos: 'C:/Users/user/src/siran' }, { notes: '/c/Users/user/Documents/notes' }]);
    expect(mounts).toEqual([
      { name: 'repos', path: 'C:/Users/user/src/siran' },
      { name: 'notes', path: 'C:/Users/user/Documents/notes' },
    ]);
    expect(logs).toEqual([]);
  });

  it('UNSET or EMPTY is nothing, and says nothing', () => {
    for (const v of [undefined, null, []]) expect(read(v)).toEqual({ mounts: [], logs: [] });
  });

  it('a bad mount name is skipped with one line naming it; the good entry beside it survives', () => {
    const { mounts, logs } = read([{ 'my repos': 'C:/x' }, { 'a/b': 'C:/y' }, { repos: 'C:/Users/user/src/siran' }]);
    expect(mounts).toEqual([{ name: 'repos', path: 'C:/Users/user/src/siran' }]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/global_read_paths entry 1 .*"my repos".* skipped - the mount name must be letters, digits, - or _/);
    expect(logs[1]).toMatch(/global_read_paths entry 2 .* skipped/);
  });

  it('the built-in mounts `src` and `egpt` are reserved, in any case', () => {
    const { mounts, logs } = read([{ src: 'C:/a' }, { EGPT: 'C:/b' }]);
    expect(mounts).toEqual([]);
    expect(logs).toHaveLength(2);
    for (const l of logs) expect(l).toMatch(/reserved/);
  });

  it('a RELATIVE path (or a drive-less rooted one, or none) is skipped', () => {
    const { mounts, logs } = read([{ a: 'src/siran' }, { b: '\\Users\\user' }, { c: null }, { d: 42 }]);
    expect(mounts).toEqual([]);
    expect(logs).toHaveLength(4);
    for (const l of logs) expect(l).toMatch(/not an absolute path/);
  });

  it('a second entry for the same mount name (any case) is skipped - one name, one junction', () => {
    const { mounts, logs } = read([{ repos: 'C:/a' }, { Repos: 'C:/b' }]);
    expect(mounts).toEqual([{ name: 'repos', path: 'C:/a' }]);
    expect(logs[0]).toMatch(/entry 2 .* skipped - .*already/);
  });

  it('a path with a quote in it is skipped - the launcher plants it inside a quoted scrub command', () => {
    const { mounts, logs } = read([{ q: "C:/it's" }]);
    expect(mounts).toEqual([]);
    expect(logs[0]).toMatch(/quote/);
  });

  it('an entry that is not ONE `<name>: <path>` pair, and a value that is not a list, say so', () => {
    expect(read([{ a: 'C:/a', b: 'C:/b' }, 'C:/c']).logs).toHaveLength(2);
    const notList = read({ repos: 'C:/Users/user/src/siran' });
    expect(notList.mounts).toEqual([]);
    expect(notList.logs[0]).toMatch(/global_read_paths is not a list/);
  });
});

describe('brainpool.turn — global_read_paths reaches brainOptions ONLY for a sandboxed turn', () => {
  const defaults = (sandboxed) => ({ agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed } } } });
  const KG = [{ repos: 'C:/Users/user/src/siran' }];

  it('sandboxed:true with the key set → brainOptions.sandboxReadMounts is the validated list', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: { ...defaults(true), global_read_paths: KG }, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxReadMounts).toEqual([{ name: 'repos', path: 'C:/Users/user/src/siran' }]);
  });

  it('THE COMMON CASE: the key unset (or empty, or all invalid) → no sandboxReadMounts at all, so the launcher argv is unchanged', async () => {
    for (const global_read_paths of [undefined, [], [{ src: 'C:/x' }]]) {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: { ...defaults(true), global_read_paths }, platform: 'win32' });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions, `global_read_paths=${JSON.stringify(global_read_paths)} was forwarded`).not.toHaveProperty('sandboxReadMounts');
    }
  });

  it('sandboxed:false → nothing: an unboxed turn runs as the operator and mounts nothing', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: { ...defaults(false), global_read_paths: KG }, platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions).not.toHaveProperty('sandboxReadMounts');
  });

  it('an invalid entry is named in the turn log, not dropped silently', async () => {
    const logs = [];
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { config: { ...defaults(true), global_read_paths: [{ egpt: 'C:/x' }] }, platform: 'win32', onLog: (l) => logs.push(String(l)) });
    await brain.turn('e', ev);
    expect(logs.some((l) => /global_read_paths entry 1 .*skipped .*reserved/.test(l))).toBe(true);
  });
});

// ── sandbox_pin (operator 2026-10-27: "this E should be tied only to this sandbox account,
//    sticky"). conversations.yaml agents.<being>.sandbox_pin, a map in the allowed_paths shape, hands
//    THAT being in THAT conversation its pin: the key the launcher leases by (primary chat id, as
//    src/spine/sandbox-pins.mjs's releaser reads it) and the standing paths through the one walk. ──
describe('brainpool.turn — sandbox_pin: the pinned being-in-conversation is handed its pin, nobody else is', () => {
  const defaults = (sandboxed) => ({ agents: {
    e: { conversation_defaults: { access_level: 'regular', sandboxed } },
    don: { conversation_defaults: { access_level: 'regular', sandboxed } },
  } });
  const PIN = { 'C:/Users/user/Documents': { allowed_tools: ['Read', 'Glob', 'Grep'] }, 'C:/work': null };

  it('the pinned conversation\'s turn carries { key, writable, readOnly }', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32', seedAgents: { e: { sandbox_pin: PIN } } });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxPin).toEqual({ key: `e:whatsapp:${ev.chatId}`, writable: ['C:/work'], readOnly: ['C:/Users/user/Documents'] });
  });

  it('sandbox_pin: {} pins the account with no standing paths', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32', seedAgents: { e: { sandbox_pin: {} } } });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxPin).toEqual({ key: `e:whatsapp:${ev.chatId}`, writable: [], readOnly: [] });
  });

  it('another being in the same chat, and the same being in another chat, get no pin', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32', seedAgents: { e: { sandbox_pin: PIN }, don: {} } });
    await brain.turn('don', ev);
    await brain.turn('e', { ...ev, chatId: '!other:beeper.com', chatName: 'OTHER' });
    expect(pool.calls).toHaveLength(2);
    for (const c of pool.calls) expect(c.brainOptions).not.toHaveProperty('sandboxPin');
  });

  it('REGRESSION LOCK: no sandbox_pin (or one that is not a map) → no sandboxPin at all', async () => {
    for (const sandbox_pin of [undefined, null, true, ['C:/x']]) {
      const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32', seedAgents: { e: { sandbox_pin } } });
      await brain.turn('e', ev);
      expect(pool.calls[0].brainOptions, `sandbox_pin=${JSON.stringify(sandbox_pin)} was forwarded`).not.toHaveProperty('sandboxPin');
    }
  });

  it('an unboxed turn gets no pin: it runs as the operator, on no pool account', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(false), platform: 'win32', seedAgents: { e: { sandbox_pin: PIN } } });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions).not.toHaveProperty('sandboxPin');
  });
});

// ── THE BEING LINK (operator 2026-09-26: "for now only the browser"). A BOXED turn is handed a
//    handle that mints a per-session credential for THIS being in THIS room — the same scope the
//    turn's warm key is built from — and sandbox-cli-session.mjs turns it into -SetEnv entries.
//    An UNBOXED turn runs as the operator and is handed nothing, so its brainOptions are unchanged. ──
describe('brainpool.turn — a boxed turn is handed the being link, bound to its being and room', () => {
  const defaults = (sandboxed) => ({ agents: { e: { conversation_defaults: { access_level: 'regular', sandboxed } } } });
  const fakeLink = () => {
    const bound = [];
    return { bound, forBeing: (who) => { bound.push(who); return { mint: () => ({ env: [], revoke: () => {} }), who }; } };
  };

  it('sandboxed:true → brainOptions.beingLink mints for { being, surface, slug } of the scope the turn runs in', async () => {
    const link = fakeLink();
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32', beingLink: link });
    await brain.turn('e', ev);
    expect(typeof pool.calls[0].brainOptions.beingLink.mint).toBe('function');
    expect(link.bound).toHaveLength(1);
    expect(link.bound[0].being).toBe('e');
    expect(link.bound[0].surface).toBe('whatsapp');
    expect(link.bound[0].boxed).toBe(true);
    // the slug of the SAME key the warm pool runs under — one address, never two
    expect(pool.calls[0].key).toBe(`e:ccode:whatsapp:${link.bound[0].slug}`);
  });

  it('sandboxed:false → a beingLink too, bound unboxed (operator 2026-10-11: every being gets its chat\'s group browser)', async () => {
    const link = fakeLink();
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(false), platform: 'win32', beingLink: link });
    await brain.turn('e', ev);
    expect(typeof pool.calls[0].brainOptions.beingLink.mint).toBe('function');
    expect(link.bound).toHaveLength(1);
    expect(link.bound[0]).toMatchObject({ being: 'e', surface: 'whatsapp', boxed: false });
  });

  it('no link wired (every caller before this existed) → a boxed turn\'s brainOptions carry no beingLink', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], { config: defaults(true), platform: 'win32' });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions).not.toHaveProperty('beingLink');
  });
});

// ── allowed_paths REACHING THE OS LAYER (operator 2026-09-05). `allowed_paths` produced an
//    `--add-dir` at the CLI layer and NOTHING at the OS layer, so under the sandbox a shared
//    folder was permitted by Claude Code and denied by the kernel. brainOptions.sandboxSharePaths
//    is the missing half: sandbox-cli-session.mjs turns it into the launcher's `-SharePath` JSON
//    array and each path gets a per-turn Modify ACE for the leased pool account.
//
//    ONE PARSER, TWO CONSUMERS, AND THEY DIFFER ON PURPOSE. confinementFor keeps its
//    dangerously_skip_permissions early return (the `all`/`sandbox` tiers are unconfined at the
//    CLI layer by design). sandboxSharePathsFor has NO such early return — under exactly those
//    tiers the CLI layer is off, so the ACE is the ONLY way a shared folder is reachable at all.
//    Gating both on the same flag is what left the widest tiers with no grant anywhere. ──
describe('brainpool.turn — allowed_paths reach the OS layer as brainOptions.sandboxSharePaths', () => {
  const PATHS = {
    '/c/work/project':   null,                                        // full access
    '/c/work/reference': { allowed_tools: ['Read', 'Glob', 'Grep'] },  // read-only at the CLI layer
  };

  it('REPRODUCE-FIRST (the gap): a SKIP-PERMISSIONS sandboxed being has NO addDirs at all — and now still gets every path as a share path', async () => {
    const brains = { resolve: () => ({ name: 'meta', type: 'ccode', allowed_tools: ['Read'], allowed_paths: PATHS }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32',
      seedAgents: { e: { access_level: 'all', allowed_users: ['123'], sandboxed: true } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Read', 'Write', 'Bash', 'Agent'] } : null),
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(true);
    expect(opts.dangerouslySkipPermissions).toBe(true);
    // THE CLI LAYER IS DELIBERATELY OFF for this tier — confinementFor returns {} ...
    expect(opts.confineToDirs).toBeUndefined();
    expect(opts.addDirs).toBeUndefined();
    expect(opts.readOnlyDirs).toBeUndefined();
    expect(buildClaudeArgs(opts).filter((a) => a === '--add-dir')).toEqual([]);
    // ... so the ACE is the ONLY reachability this being has, and it is now there — in the CLASS
    // each path was declared in, because at this tier the ACE is also the only ENFORCEMENT:
    expect(opts.sandboxSharePaths).toEqual(['C:/work/project']);
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/work/reference']);
  });

  it('a sandboxed being gets the OS layer and ONLY it — every declared path, in its own class', async () => {
    // WAS "gets BOTH layers ... and they agree" until 2026-09-23. There is no second layer to
    // agree with any more: the CLI half was retired for a boxed being (operator: "we are not
    // using allowed_paths from the CLI ... these restrictions are OS enforced"), so what the
    // one walk produces goes to the launcher and nowhere else. The property the old assertion
    // was really protecting — the two CLASSES stay apart, and nothing is dropped — is asserted
    // directly below instead of through the CLI lists that used to mirror them.
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Edit'], allowed_paths: PATHS }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32',
      seedAgents: { e: { access_level: 'regular', sandboxed: true } },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.osConfined).toBe(true);
    expect(opts).not.toHaveProperty('addDirs');
    expect(opts).not.toHaveProperty('readOnlyDirs');
    // REPRODUCE-FIRST (operator 2026-09-13): the OS layer covers EVERY declared path — leaving a
    // read-only one out would reproduce the original defect for exactly that path (permitted by
    // Claude Code, unreadable to the kernel) — but it covers it IN ITS OWN CLASS. Concatenating
    // the two lists is what made "read-only" advisory: the launcher granted Modify on every
    // -SharePath entry, so a being holding Bash wrote straight past readOnlyDenyRules.
    expect(opts.sandboxSharePaths).toEqual(['C:/work/project']);
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/work/reference']);
    // Nothing declared went missing...
    expect([...opts.sandboxSharePaths, ...opts.sandboxSharePathsReadOnly].sort())
      .toEqual(Object.keys(PATHS).map((p) => p.replace(/^\/c\//, 'C:/')).sort());
    // ...and no path is in both classes, which is what would hand the launcher two ACEs for one path.
    expect(opts.sandboxSharePaths.filter((p) => opts.sandboxSharePathsReadOnly.includes(p))).toEqual([]);
  });

  it('a being whose paths are ALL read-only carries no writable share list at all', async () => {
    const brains = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read'],
      allowed_paths: { '/c/bin/egpt': { allowed_tools: ['Read', 'Glob', 'Grep'] } },
    }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32', seedAgents: { e: { access_level: 'regular', sandboxed: true } },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts).not.toHaveProperty('sandboxSharePaths');   // nothing gets a write-capable ACE...
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/bin/egpt']);   // ...and the read one still travels
  });

  it('THE COMMON CASE: a being with no allowed_paths carries no sandboxSharePaths at all, so the launcher argv is unchanged', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read'] }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32', seedAgents: { e: { access_level: 'regular', sandboxed: true } },
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sandboxed).toBe(true);
    expect(pool.calls[0].brainOptions).not.toHaveProperty('sandboxSharePaths');
    expect(pool.calls[0].brainOptions).not.toHaveProperty('sandboxSharePathsReadOnly');
  });

  it('sandboxed:false → no sandboxSharePaths even with allowed_paths set (the operator\'s own account already reaches them)', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read'], allowed_paths: PATHS }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32', seedAgents: { e: { access_level: 'regular', sandboxed: false } },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxed).toBe(false);
    expect(opts.addDirs).toEqual(['C:/work/project']);            // the CLI layer is untouched...
    expect(opts).not.toHaveProperty('sandboxSharePaths');         // ...and nothing extra travels
    expect(opts).not.toHaveProperty('sandboxSharePathsReadOnly');
  });

  it('the shared walk logs the write-tools line ONCE, not once per consumer', async () => {
    const logs = [];
    const brains = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read'],
      allowed_paths: { '/c/work/rw': { allowed_tools: ['Read', 'Write'] } },
    }) };
    const { brain, pool } = harnessWithLog(logs, brains);   // win32: BOXED, the live shape
    await brain.turn('e', ev);
    // The classification now reaches the one surviving consumer (2026-09-23) — but the WALK
    // still runs under confinementFor, which is what emits this line, and it must still emit
    // it exactly once however many consumers read the answer.
    expect(pool.calls[0].brainOptions.sandboxSharePaths).toEqual(['C:/work/rw']);
    const hits = logs.filter((l) => String(l).includes("per-path tool granularity beyond read-only isn't native"));
    expect(hits, `the line was emitted ${hits.length} times`).toHaveLength(1);
  });
});

// ── THE NODE-LEVEL `allowed_paths:` (operator 2026-09-20: "all agents see an src/ directory …
//    we can 'leak' my own src/ to the agent (read-only for now)"). A read grant used to be
//    per TYPE FILE, so granting one folder to a second being meant writing the block into a
//    second file — and revoking it meant finding every copy. config.yaml's own top-level
//    `allowed_paths:` is merged into every being's def by resolveBeingDef (withNodeAllowedPaths),
//    UNDER the def's own entries, so the ONE walk (allowedPathsFor) still has one map. Since
//    2026-09-23 a BOXED being has only one consumer left for that map — sandboxSharePathsFor's
//    OS share lists — so these read the merge off the share lists; the CLI lists are asserted
//    ABSENT once, below, and in full on the unboxed tier in its own describe. ──
describe('brainpool — a NODE-LEVEL allowed_paths reaches every being', () => {
  const SRC = 'C:/Users/user/src';
  const NODE = { [SRC]: { allowed_tools: ['Read', 'Glob', 'Grep'] } };

  it('REPRODUCE-FIRST: a being whose type file declares NO allowed_paths is granted the node\'s — and the kernel is where it lands', async () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Edit'] }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32',
      config: { allowed_paths: NODE, agents: { e: {} } },
      seedAgents: { e: { access_level: 'regular', sandboxed: true } },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxSharePathsReadOnly).toEqual([SRC]);        // the kernel gets the folder, in the node's class
    expect(opts).not.toHaveProperty('sandboxSharePaths');
    // ...and the CLI layer is not fed at all under the box (2026-09-23), which is what keeps a
    // node-wide grant from spelling the operator's own path into a sandboxed being's argv.
    expect(opts).not.toHaveProperty('readOnlyDirs');
    expect(opts).not.toHaveProperty('addDirs');
  });

  it('THE DEF WINS: a being that names the same path keeps its OWN grant, and the path is not granted twice', async () => {
    // The node grants src/ READ-ONLY; this being's type file claims the same folder with write
    // tools. Two spellings of one folder landing in two classes is the double-ACE the launcher
    // must never be handed — so the def's entry is the only one that survives.
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Edit'], allowed_paths: { '/c/Users/user/src': null } }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32',
      config: { allowed_paths: NODE, agents: { e: {} } },
      seedAgents: { e: { access_level: 'regular', sandboxed: true } },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxSharePaths).toEqual([SRC]);                     // full access, the DEF's class — msys form normalized
    expect(opts).not.toHaveProperty('sandboxSharePathsReadOnly');      // …and the node's read-only entry did not also land
  });

  it('a NARROWER path of the being\'s own is kept BESIDE the node grant — its own entries first', async () => {
    // E's live shape: the type file grants src/egpt read-only, the node grants all of src/.
    const brains = { resolve: () => ({
      name: 'egpt', type: 'ccode', allowed_tools: ['Read', 'Edit'],
      allowed_paths: { 'C:/Users/user/src/egpt': { allowed_tools: ['Read', 'Glob', 'Grep'] } },
    }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32',
      config: { allowed_paths: NODE, agents: { e: {} } },
      seedAgents: { e: { access_level: 'regular', sandboxed: true } },
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.sandboxSharePathsReadOnly).toEqual(['C:/Users/user/src/egpt', SRC]);
  });

  it('the widest tier gets it too: a skip-permissions being has no CLI layer at all, and the ACE is the only reachability there is', async () => {
    const brains = { resolve: () => ({ name: 'wren', type: 'ccode', allowed_tools: ['Read'] }) };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }], {
      brains, platform: 'win32',
      config: { allowed_paths: NODE, agents: { e: {} } },
      seedAgents: { e: { access_level: 'all', allowed_users: ['123'], sandboxed: true } },
      loadPermission: (level) => (level === 'all' ? { dangerouslySkipPermissions: true, allowedTools: ['Read', 'Write', 'Bash'] } : null),
    });
    await brain.turn('e', ev);
    const opts = pool.calls[0].brainOptions;
    expect(opts.readOnlyDirs).toBeUndefined();
    expect(opts.sandboxSharePathsReadOnly).toEqual([SRC]);
  });

  it('resolveBeingDef: the BARE fallback def carries it too — a being whose configuration resolves to nothing is granted the same folders', () => {
    const brains = { resolve: () => null };
    const config = { allowed_paths: NODE, agents: { ken: { configuration: 'missing' } } };
    expect(resolveBeingDef('ken', null, { getConfig: () => config, brains }).allowed_paths).toEqual(NODE);
  });

  it('a node that grants nothing leaves the def byte-for-byte as it was — no allowed_paths key invented', () => {
    const brains = { resolve: () => ({ name: 'egpt', type: 'ccode', allowed_tools: ['Read'] }) };
    const def = resolveBeingDef('e', null, { getConfig: () => ({ agents: { e: { configuration: 'x' } } }), brains });
    expect(def.allowed_paths).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `agents.<name>.configuration` has TWO forms (operator 2026-09-07): a STRING naming
// config/agents/<name>.yaml, or an INLINE MAP written straight into config.yaml. Both go
// through the SAME resolver (brains.mjs's resolve) and the SAME two callers here — there is
// no second registry and no per-caller branch. These lock the caller-side behaviour.
describe('configuration: inline map vs. type-file name (both forms, one resolver)', () => {
  const inline = { type: 'ccode', model: 'haiku', effort: 'low', verbose_thinking: true, personality: 'egpt' };

  it('resolveBeingDef: an INLINE map reaches the shaped def whole — model/effort/verbose_thinking/personality all present', () => {
    const brains = createBrains({ builtinDir: '/nonexistent-builtin', agentsDir: '/nonexistent-agents' });
    const config = { agents: { egpt: { configuration: { ...inline }, name: 'E', default: true } } };
    expect(resolveBeingDef('egpt', null, { getConfig: () => config, brains })).toMatchObject({
      name: 'E', type: 'ccode', model: 'haiku', effort: 'low', verbose_thinking: true, personality: 'egpt',
    });
  });

  it('resolveDefaultBrainDef: the persona\'s INLINE map resolves the same way (an object is truthy — it does not fall through to the shipped egpt type)', () => {
    const brains = createBrains({ builtinDir: '/nonexistent-builtin', agentsDir: '/nonexistent-agents' });
    const config = { agents: { egpt: { configuration: { ...inline }, name: 'E', default: true } } };
    expect(resolveDefaultBrainDef({ getConfig: () => config, brains, being: 'egpt' }))
      .toMatchObject({ type: 'ccode', model: 'haiku', effort: 'low', verbose_thinking: true, personality: 'egpt' });
  });

  it('an inline map is NOT merged with a same-named file that happens to exist on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'egpt-inline-'));
    try {
      writeFileSync(join(dir, 'egpt.yaml'), 'type: codex\nmodel: opus\neffort: max\ncwd: /elsewhere\n', 'utf8');
      const brains = createBrains({ builtinDir: dir, agentsDir: dir });
      const config = { agents: { egpt: { configuration: { name: 'egpt', ...inline }, name: 'E', default: true } } };
      const def = resolveBeingDef('egpt', null, { getConfig: () => config, brains });
      expect(def).toMatchObject({ type: 'ccode', model: 'haiku', effort: 'low' });   // the inline map, not the file
      expect(def.cwd).toBeUndefined();                                               // nothing leaked out of egpt.yaml
      // …and the STRING form still reads that very file, so the layer walk is intact.
      const named = { agents: { egpt: { configuration: 'egpt', name: 'E', default: true } } };
      expect(resolveBeingDef('egpt', null, { getConfig: () => named, brains }))
        .toMatchObject({ type: 'codex', model: 'opus', effort: 'max', cwd: '/elsewhere' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('the STRING form is unchanged: configuration names config/agents/<name>.yaml and resolves through the registry', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'ken', type: 'ccode', model: 'opus' })) };
    const config = { agents: { ken: { configuration: 'ken', name: 'King Ken' } } };
    expect(resolveBeingDef('ken', '/conv', { getConfig: () => config, brains })).toMatchObject({ name: 'King Ken', model: 'opus' });
    expect(brains.resolve).toHaveBeenCalledWith('ken', { convDir: '/conv', agent: 'ken' });
  });

  it('configuration: relay is STILL detected as a relay — the registry is never consulted', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'x', type: 'codex' })) };
    const config = { agents: { carol: { configuration: 'relay', name: 'Carol', relay_channel: 'rodz1' } } };
    expect(resolveBeingDef('carol', null, { getConfig: () => config, brains }))
      .toEqual({ name: 'Carol', type: 'ccode', model: null, effort: null, allowed_tools: DEFAULT_ALLOWED_TOOLS });
    expect(brains.resolve).not.toHaveBeenCalled();
  });

  it('an agent with NO configuration at all (the other relay shape) still resolves quietly to the bare def', () => {
    const brains = createBrains({ builtinDir: '/nonexistent-builtin', agentsDir: '/nonexistent-agents' });
    const config = { agents: { cara: { handles: ['cara'], relay_channel: 'rodz1', to: 'ed.do' } } };
    expect(() => resolveBeingDef('cara', null, { getConfig: () => config, brains })).not.toThrow();
    expect(resolveBeingDef('cara', null, { getConfig: () => config, brains })).toMatchObject({ name: 'cara', type: 'ccode' });
  });

  it('an UNUSABLE configuration fails loudly, naming the agent — never a silent bare-def fallback', () => {
    const brains = createBrains({ builtinDir: '/nonexistent-builtin', agentsDir: '/nonexistent-agents' });
    const config = { agents: { ken: { configuration: {}, name: 'King Ken' } } };
    expect(() => resolveBeingDef('ken', null, { getConfig: () => config, brains })).toThrow(/ken/);
    const pathish = { agents: { ken: { configuration: 'here/the/path', name: 'King Ken' } } };
    expect(() => resolveBeingDef('ken', null, { getConfig: () => pathish, brains })).toThrow(/ken/);
  });
});

// ── `personality:` AT THE AGENT LEVEL (operator 2026-09-10) ─────────────────────────────────
// "egpt is a personality/identity, not a brain config." A brain def is named for what it IS
// (`haiku-low`, `opus-xhigh` — 15 of them ship) and is SHARED; a personality is
// config/agents/identities/<name>.md. A being COMPOSES one of each, so `personality:` has to be
// writable in config.yaml beside `configuration:`, not only inside the def.
//
// Before this rung it could not be: a STRING configuration resolves to a shared file, and
// brains.mjs never merges an inline map with anything — so the only way to give one being its
// own identity on a shared engine was a PRIVATE COPY of that shared def with a personality
// bolted on (~/.egpt/config/agents/ken.yaml is opus-xhigh.yaml plus two lines, and exists for
// no other reason).
//
// THE LADDER, decided in ONE place (brainpool's personalityFor): agent-level `personality:`,
// then the resolved def's, then turn()'s own `?? 'egpt'`.
describe('personality: at the AGENT level in config.yaml, beside configuration:', () => {
  it('a SHARED string configuration + an agent-level personality: the being gets that identity', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'opus-xhigh', type: 'ccode', model: 'opus', effort: 'xhigh' })) };
    const config = { agents: { ken: { configuration: 'opus-xhigh', personality: 'ken', name: 'King Ken' } } };
    const def = resolveBeingDef('ken', null, { getConfig: () => config, brains });
    expect(def.personality).toBe('ken');
    // …and the shared def still reaches the being whole — no per-being file was needed.
    expect(def).toMatchObject({ name: 'King Ken', type: 'ccode', model: 'opus', effort: 'xhigh' });
  });

  it('the agent-level personality BEATS a personality: written inside the brain def', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'shared', type: 'ccode', personality: 'from-the-def' })) };
    const config = { agents: { ken: { configuration: 'shared', personality: 'ken' } } };
    expect(resolveBeingDef('ken', null, { getConfig: () => config, brains }).personality).toBe('ken');
  });

  it('a def-level personality: still decides when the agent declares none (llama/pi/codex/wren keep working)', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'wren', type: 'ccode', personality: 'wren' })) };
    const config = { agents: { wren: { configuration: 'wren' } } };
    expect(resolveBeingDef('wren', null, { getConfig: () => config, brains }).personality).toBe('wren');
  });

  it('an agent-level personality also reaches an INLINE-map configuration (both forms, one ladder)', () => {
    const brains = createBrains({ builtinDir: '/nonexistent-builtin', agentsDir: '/nonexistent-agents' });
    const config = { agents: { ken: { configuration: { type: 'ccode', model: 'opus', personality: 'from-the-def' }, personality: 'ken' } } };
    expect(resolveBeingDef('ken', null, { getConfig: () => config, brains }).personality).toBe('ken');
  });

  it('neither tier declares one → undefined here, and turn()\'s own `?? egpt` decides', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'plain', type: 'ccode' })) };
    const config = { agents: { plain: { configuration: 'plain' } } };
    expect(resolveBeingDef('plain', null, { getConfig: () => config, brains }).personality).toBeUndefined();
  });

  // /status previews the persona through resolveDefaultBrainDef and PRINTS `personality: <x>`,
  // claiming it is "exactly what brainpool.mjs's turn() feeds". With the agent-level rung only
  // in resolveBeingDef that line would print the def's answer while the turn fed another —
  // a status view lying about the running config. Same ladder, same helper.
  it('the persona preview (/status, resolveDefaultBrainDef) reads the SAME ladder', () => {
    const brains = { resolve: vi.fn(() => ({ name: 'haiku-default', type: 'ccode', model: 'haiku' })) };
    const config = { agents: { egpt: { configuration: 'haiku-default', personality: 'don', default: true } } };
    expect(resolveDefaultBrainDef({ getConfig: () => config, brains, being: 'egpt' }).personality).toBe('don');
  });

  // END TO END: what actually reaches loadFeed (the identity feed) and seedLayers on a kickoff.
  it('turn(): the identity FED to a fresh thread is the agent-level one, not the def\'s', async () => {
    const brains = { resolve: () => ({ name: 'opus-xhigh', type: 'ccode', model: 'opus', effort: 'xhigh', personality: 'from-the-def' }) };
    const fedTo = [], seededFor = [];
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's-1' }], {
      config: { agents: { e: { configuration: 'opus-xhigh', personality: 'ken', conversation_defaults: { access_level: 'regular' } } } },
      brains,
      loadFeed: async (name) => { fedTo.push(name); return `I am ${name}.`; },
      seedLayers: async (_room, name) => { seededFor.push(name); return []; },
    });
    await brain.turn('e', ev);
    expect(fedTo).toEqual(['ken']);
    expect(seededFor).toEqual(['ken']);
    expect(pool.calls[0].message).toContain('I am ken.');
  });
});

// ── THE IDENTITY FEED ON COMPACTION (operator 2026-09-10) ────────────────────────────────────
// The ruling: the identity feeds at START, REFRESH, RETHREAD and COMPACTION. A native /compact
// rewrites the session's context IN PLACE — the kickoff feed can be summarised away and the
// being keeps its thread while losing who it is. compaction.mjs owns "did the compact succeed";
// the STATE write is brainpool's, so brainpool hands the arming gesture out on the afterTurn
// hook rather than teaching the compaction service about conversations.yaml.
//
// The gesture is the one `/agents refresh` already uses — an EXPLICIT null identityInjectedAt —
// so there is no second feed path: the next real turn re-wraps through wrapFresh exactly as a
// refresh does.
describe('brainpool.turn: the compaction arming hook', () => {
  it('afterTurn carries armIdentityRefresh, and calling it writes an EXPLICIT null identityInjectedAt', async () => {
    const seen = [];
    const { brain, getState } = harness([{ text: 'ok', sessionId: 'sid-c' }], { afterTurn: (x) => seen.push(x) });
    await brain.turn('e', ev);
    expect(typeof seen[0].armIdentityRefresh).toBe('function');
    await seen[0].armIdentityRefresh();
    const block = getContact(getState(), ev.surface, ev.chatId).entry.agents.e;
    expect(Object.hasOwn(block, 'identityInjectedAt')).toBe(true);   // PRESENT…
    expect(block.identityInjectedAt).toBeNull();                     // …and null: that is the arming
    expect(block.threadId).toBe('sid-c');                            // the thread is untouched
  });

  it('after arming, the being\'s NEXT turn re-feeds the identity on the SAME session', async () => {
    const seen = [];
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'sid-c' }, { text: 'ok2', sessionId: 'sid-c' }], {
      afterTurn: (x) => seen.push(x),
      loadFeed: async () => 'I am eGPT.',
    });
    await brain.turn('e', ev);
    expect(pool.calls[0].message).toContain('I am eGPT.');     // the kickoff feed
    await seen[0].armIdentityRefresh();                        // ← what a successful /compact does
    await brain.turn('e', ev);
    expect(pool.calls[1].brainOptions.sessionId).toBe('sid-c');// same thread: nothing was rethreaded
    expect(pool.calls[1].message).toContain('I am eGPT.');     // …and the identity is back in context
    expect(pool.calls[1].message.endsWith(ev.line)).toBe(true);
    // …and it disarms: a third turn is an ordinary one again.
    expect(getContact(getState(), ev.surface, ev.chatId).entry.agents.e.identityInjectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

// ── THE COMPACTION NOTICE (operator 2026-09-24: "can the bridge emit notice of this when it
// happens?"). Same shape as the arming hook above: only compaction.mjs knows a compact succeeded,
// only this turn knows its conversation and the being's name, so brainpool hands a closure out on
// afterTurn. The line goes to the ADMIN CHANNEL (operator: "make it's posted on admin channel, eGPT
// Admin"), which is boot's - so no chat id rides along, and the line NAMES the conversation.
describe('brainpool.turn: the compaction notice hook', () => {
  it('afterTurn carries noticeCompacted, naming THIS turn\'s conversation and the being\'s display name', async () => {
    const seen = [], said = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-n' }], {
      afterTurn: (x) => seen.push(x),
      labelOf: (b) => (b === 'e' ? 'E' : ''),
      noticeTo: async (text, being) => { said.push({ text, being }); },
    });
    await brain.turn('e', ev);
    expect(typeof seen[0].noticeCompacted).toBe('function');
    expect(said).toEqual([]);                                   // nothing is said on the turn itself
    await seen[0].noticeCompacted({ tokens: 480_000 });         // ← what a successful /compact does
    expect(said).toEqual([{ being: 'e', text: '🗜️ E in SPOILER compacted its context (was 480k tokens). The full history stays in its transcript.md.' }]);
  });

  it('names the node too - every node posts into the one admin channel', async () => {
    const seen = [], said = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-n' }], {
      config: { node_name: 'kg' },
      afterTurn: (x) => seen.push(x),
      labelOf: (b) => (b === 'e' ? 'E' : ''),
      noticeTo: async (text) => { said.push(text); },
    });
    await brain.turn('e', ev);
    await seen[0].noticeCompacted({ tokens: 480_000 });
    expect(said).toEqual(['🗜️ kg · E in SPOILER compacted its context (was 480k tokens). The full history stays in its transcript.md.']);
  });

  it('a being with no display name is named by its key', async () => {
    const seen = [], said = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-n' }], { afterTurn: (x) => seen.push(x), noticeTo: async (text) => { said.push(text); } });
    await brain.turn('e', ev);
    await seen[0].noticeCompacted({ tokens: 250_000 });
    expect(said).toEqual(['🗜️ e in SPOILER compacted its context (was 250k tokens). The full history stays in its transcript.md.']);
  });

  it('with no noticeTo wired, afterTurn carries no notice at all', async () => {
    const seen = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-n' }], { afterTurn: (x) => seen.push(x) });
    await brain.turn('e', ev);
    expect(seen[0].noticeCompacted).toBeNull();
  });
});

// ── Tokens live in a folder (operator 2026-10-23): a boxed being's Claude credential comes from
//    config.yaml's sandbox_oauth_token where set (kg/do unchanged), else $EGPT_HOME/secrets/claude-oauth.token. ──
describe('sandboxOauthTokenOf — config value, else the secrets file', () => {
  const home = mkdtempSync(join(tmpdir(), 'egpt-oauth-home-'));
  it('config wins; no config reads secrets/claude-oauth.token (trimmed); neither is blank', () => {
    expect(sandboxOauthTokenOf({}, home)).toBe('');
    mkdirSync(join(home, 'secrets'), { recursive: true });
    writeFileSync(join(home, 'secrets', 'claude-oauth.token'), '  sk-ant-oat01-from-file  \n', { mode: 0o600 });
    expect(sandboxOauthTokenOf({}, home)).toBe('sk-ant-oat01-from-file');
    expect(sandboxOauthTokenOf({ sandbox_oauth_token: '   ' }, home)).toBe('sk-ant-oat01-from-file');
    expect(sandboxOauthTokenOf({ sandbox_oauth_token: ' sk-ant-oat01-from-config ' }, home)).toBe('sk-ant-oat01-from-config');
    rmSync(home, { recursive: true, force: true });
  });
});

// The chatbox warm class (operator 2026-11-08): an http conversation runs as klass `chatbox`, so
// memory eviction takes the chatbox limb's idle sessions before the node's other conversations.
describe('brainpool — the chatbox warm class', () => {
  const httpEv = (sid) => ({ surface: 'http', chatId: `http:acme-${sid}`, chatName: `acme-${sid}`, line: `visitor@[acme-${sid}].http (14:05) #m1: hi`, body: 'hi' });

  it('an http conversation spawns as klass chatbox; a whatsapp one stays conversation', async () => {
    const { brain, pool } = harness([{ text: 'ok', sessionId: 's' }]);
    await brain.turn('e', httpEv('a1'));
    await brain.turn('e', ev);
    expect(pool.calls.map((c) => [c.key.split(':')[2], c.klass])).toEqual([['http', 'chatbox'], ['whatsapp', 'conversation']]);
  });

  it('the klass rides afterTurn, so compaction reopens a chatbox key as chatbox', async () => {
    const seen = [];
    const { brain } = harness([{ text: 'ok', sessionId: 's' }], { afterTurn: (t) => seen.push(t.klass) });
    await brain.turn('e', httpEv('a1'));
    await brain.turn('e', ev);
    expect(seen).toEqual(['chatbox', 'conversation']);
  });

  it('memory short at a spawn: the idle chatbox session goes, never the older conversation', async () => {
    const MB = 2 ** 20, mem = { available: 4000 * MB };
    const pool = createWarmPool({ memory: () => ({ available: mem.available, psi: null }), total: 8000 * MB, makeSession: () => ({ close() {}, turn: async () => ({ text: 'ok', sessionId: 's' }) }) });
    const { brain } = harness([], { poolOverride: pool });
    await brain.turn('e', ev);                       // the conversation: the oldest entry of all
    await brain.turn('e', httpEv('a1'));
    mem.available = 100 * MB;                        // under the reserve (1200 MB)
    await brain.turn('e', httpEv('b2'));
    const keys = pool.stats().keys;
    expect(keys.map((k) => k.split(':')[2])).toEqual(['whatsapp', 'http']);
    expect(keys[1]).toMatch(/b2/);
    pool.close();
  });
});

// THE RE-FEED IS KEYED ON THE HASH OF THE FEED (2026-11-27, supersedes the "a write arms it" flag). A
// RESUMED thread is re-fed when the hash of the identity feed it last received (identityFeedHash,
// stamped beside identityInjectedAt only after the turn that carried the feed succeeded) differs
// from the hash of the feed as it is now. No in-memory flag, no side effect of writing files.
describe('brainpool.turn - the re-feed is keyed on the injected feed hash', () => {
  const H = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
  const STAMP0 = '2026-01-01T00:00:00.000Z';
  const blockOf = (getState) => getContact(getState(), ev.surface, ev.chatId).entry.agents.e;
  const resumed = (feed, hash, extra = {}) => ({ seedSession: 'sid', seedAgents: { e: { identityInjectedAt: STAMP0, ...(hash ? { identityFeedHash: hash } : {}) } }, loadFeed: async () => feed, ...extra });

  it('hashes match: the prompt is the bare line, every turn, and nothing is written to the block', async () => {
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'sid' }], resumed('I am eGPT.', H('I am eGPT.')));
    const before = JSON.stringify(blockOf(getState));
    await brain.turn('e', ev);
    await brain.turn('e', ev);
    await brain.turn('e', ev);
    expect(pool.calls.map((c) => c.message)).toEqual([ev.line, ev.line, ev.line]);
    expect(JSON.stringify(blockOf(getState))).toBe(before);
  });

  it('a restart changes nothing: a fresh pool over the persisted state sees the same hash and re-feeds nothing', async () => {
    const first = harness([{ text: 'ok', sessionId: 'sid' }], resumed('v1', H('v0')));
    await first.brain.turn('e', ev);                                        // v0 -> v1: re-fed, hash stamped
    expect(first.pool.calls[0].message).toContain('v1');
    const second = harness([{ text: 'ok', sessionId: 'sid' }], { loadFeed: async () => 'v1' });
    second.setState(first.getState());                                      // "restart": new brainpool, same conversations.yaml
    await second.brain.turn('e', ev);
    expect(second.pool.calls[0].message).toBe(ev.line);
  });

  it('hashes differ: this turn re-feeds the RESUMED thread (same session), stamps the new hash, and the next turn is bare', async () => {
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'sid' }], resumed('I am eGPT, v2.', H('I am eGPT, v1.')));
    await brain.turn('e', ev);
    expect(pool.calls[0].brainOptions.sessionId).toBe('sid');
    expect(pool.calls[0].message).toContain('I am eGPT, v2.');
    expect(pool.calls[0].message.endsWith(ev.line)).toBe(true);
    const b = blockOf(getState);
    expect(b.identityFeedHash).toBe(H('I am eGPT, v2.'));
    expect(b.identityInjectedAt).not.toBe(STAMP0);
    await brain.turn('e', ev);
    expect(pool.calls[1].message).toBe(ev.line);
  });

  it('a turn that THROWS keeps the re-feed pending: nothing stamped, and the next turn re-feeds', async () => {
    const { brain, pool, getState } = harness([() => Promise.reject(new Error('boom')), { text: 'ok', sessionId: 'sid' }], resumed('v2', H('v1')));
    await expect(brain.turn('e', ev)).rejects.toThrow('boom');
    expect(blockOf(getState).identityFeedHash).toBe(H('v1'));               // still the old one
    expect(blockOf(getState).identityInjectedAt).toBe(STAMP0);
    await brain.turn('e', ev);
    expect(pool.calls[1].message).toContain('v2');                           // the feed was not lost
    expect(blockOf(getState).identityFeedHash).toBe(H('v2'));
  });

  it('a thread with no recorded hash is unknown, not stale: bare line, state untouched', async () => {
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'sid' }], resumed('I am eGPT.', null));
    const before = JSON.stringify(blockOf(getState));
    await brain.turn('e', ev);
    expect(pool.calls[0].message).toBe(ev.line);
    expect(JSON.stringify(blockOf(getState))).toBe(before);
  });

  it('a brand-new thread (a new fork) gets the feed ONCE from the kickoff, with the hash recorded: no second feed', async () => {
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 's1' }], { loadFeed: async () => 'I am eGPT.' });
    await brain.turn('e', ev);
    expect(pool.calls[0].message.split('I am eGPT.')).toHaveLength(2);
    expect(blockOf(getState).identityFeedHash).toBe(H('I am eGPT.'));
    await brain.turn('e', ev);
    expect(pool.calls[1].message).toBe(ev.line);
  });

  it('desk vs non-desk cannot re-arm every turn: the hash is of the feed THIS kind of turn is given, stamped, then stable', async () => {
    const loadFeed = async (_p, _c, o) => (o?.publicOnly ? 'public feed' : 'full feed');
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid' }], { seedSession: 'sid', seedAgents: { e: { access_level: 'reader', identityInjectedAt: STAMP0, identityFeedHash: H('full feed') } }, loadFeed, loadPermission: loadPermissionLevel });
    await brain.turn('e', ev);                                              // the desk feed differs from the full one it was last given: one re-feed
    await brain.turn('e', ev);
    await brain.turn('e', ev);
    expect(pool.calls.map((c) => c.message.includes('public feed'))).toEqual([true, false, false]);
  });

  it('/agents refresh (an armed null stamp) still re-feeds when the hashes match, and records the hash', async () => {
    const { brain, pool, getState } = harness([{ text: 'ok', sessionId: 'sid' }], { seedSession: 'sid', seedAgents: { e: { identityInjectedAt: null, identityFeedHash: H('I am eGPT.') } }, loadFeed: async () => 'I am eGPT.' });
    await brain.turn('e', ev);
    expect(pool.calls[0].message).toContain('I am eGPT.');
    expect(blockOf(getState).identityInjectedAt).toMatch(/^\d{4}-/);
    expect(blockOf(getState).identityFeedHash).toBe(H('I am eGPT.'));
  });

  it('rewriting a stale room copy does NOT by itself re-feed: the hash decides', async () => {
    const files = {};
    const norm = (p) => String(p).replace(/\\/g, '/');
    const io = {
      mkdir: async () => {}, rename: async () => {},
      readFile: async (p) => { const k = norm(p); if (k in files) return files[k]; if (k.endsWith('config.yaml')) return null; const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
      writeFile: async (p, d) => { files[norm(p)] = d; },
    };
    const { brain, pool } = harness([{ text: 'ok', sessionId: 'sid' }], resumed('I am eGPT.', H('I am eGPT.'), { io }));
    await brain.turn('e', ev);
    expect(Object.keys(files).some((p) => p.endsWith('/directives/10-actions.md'))).toBe(true);   // the room copy was written
    expect(pool.calls[0].message).toBe(ev.line);                                                  // and nothing was re-fed
  });
});

// ── compaction.notice: WHERE the notice is said. noticeTo(line, being, chatId): chatId null = the
// log channel (boot's), the chat's id = said in that conversation. Same three tiers as every
// other compaction key; both the warning and the "compacted" line follow it.
describe('brainpool.turn: compaction.notice picks the log channel or the chat', () => {
  const placed = async (opts) => {
    const seen = [], said = [], logs = [];
    const { brain } = harness([{ text: 'ok', sessionId: 'sid-n' }], { ...opts, onLog: (m) => logs.push(m), afterTurn: (x) => seen.push(x), noticeTo: async (text, being, chatId) => { said.push(chatId ?? null); } });
    await brain.turn('e', ev);
    await seen[0].noticeCompacted({ tokens: 480_000 });
    await seen[0].noticeWarn({ text: 'soon' });
    return { said, logs, seen };
  };
  const agentTier = (compaction) => ({ agents: { e: { conversation_defaults: { access_level: 'regular', compaction } } } });

  it('unset and `log` go to the log channel, as before', async () => {
    expect((await placed({})).said).toEqual([null, null]);
    expect((await placed({ config: { compaction: { notice: 'log' } } })).said).toEqual([null, null]);
  });

  it('`chat` at the node tier posts both lines in the chat the turn came from', async () => {
    expect((await placed({ config: { compaction: { notice: 'chat' } } })).said).toEqual([ev.chatId, ev.chatId]);
  });

  it('`chat` at the agent-default tier and at the conversation tier', async () => {
    expect((await placed({ config: agentTier({ notice: 'chat' }) })).said).toEqual([ev.chatId, ev.chatId]);
    expect((await placed({ seedAgents: { e: { compaction: { notice: 'chat' } } } })).said).toEqual([ev.chatId, ev.chatId]);
  });

  it('the conversation tier beats the node, key by key: `log` wins over a node `chat`, and a block that omits notice defers to the node', async () => {
    expect((await placed({ config: { compaction: { notice: 'chat' } }, seedAgents: { e: { compaction: { notice: 'log' } } } })).said).toEqual([null, null]);
    expect((await placed({ config: { compaction: { notice: 'chat' } }, seedAgents: { e: { compaction: { ratio: 0.4 } } } })).said).toEqual([ev.chatId, ev.chatId]);
  });

  it('an unknown value reads as `log` and is logged once', async () => {
    const r = await placed({ config: { compaction: { notice: 'banana' } } });
    expect(r.said).toEqual([null, null]);
    expect(r.logs.filter((l) => /compaction\.notice/.test(l))).toHaveLength(1);
  });

  it('the override handed to the compaction service is untouched by `notice` handling', async () => {
    const r = await placed({ seedAgents: { e: { compaction: { ratio: 0.4, notice: 'chat' } } } });
    expect(r.seen[0].compaction).toEqual({ ratio: 0.4, notice: 'chat' });
  });
});
