// Operator slash commands: recognition (Self DM / authorized), lifecycle exits,
// and the loop intercept (a command is never routed to the brain).
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCommands, normalizeAgentsArgs, AGENTS_USAGE, RETIRED_AGENT_SUBS, AGENT_SUB_ALIASES, SINGULAR_CMD, PLURAL_OF, CHROME_BRAIN_PROFILE, chromeProfileOf } from '../src/spine/commands.mjs';
import { createSpine } from '../src/spine/spine.mjs';
import { createTranscript } from '../src/spine/transcript.mjs';
import { contextSinceLastTurn } from '../src/transcript-log.mjs';
import { COMMANDS } from '../src/interpreter.mjs';
import { setRoomNode, Room } from '../src/room-core.mjs';
import { EGPT_HOME } from '../src/egpt-home.mjs';
import { emptyState, ensureContact, getBeing, getContact, patchContact } from '../src/conversations-state.mjs';
// THE mention matcher itself — imported so the ambiguity test can assert that /agents and the
// ROUTER pick the same being for a token two agents claim, instead of restating the rule by hand.
import { addressed } from '../src/spine/router.mjs';
import { fakePipeChrome } from './fake-pipe-chrome.mjs';
setRoomNode('kg');   // this node's file names (boot sets it from node_name)

// THE NODE'S OWN `agents:` BLOCK is part of every harness, because /agents resolves the word the
// operator typed through the router's wake vocabulary (2026-09-17: a handle, never a bare key), and
// a real node always declares its beings. `e` and `d` declare no `handles:`, so each answers to its
// own key, exactly as wakeTokens says. A test that passes its own `config` merges into this.
const AGENTS = { agents: { e: {}, d: {} } };
function harness({ config = AGENTS, state = null, brains, io = {}, cdp = {}, profileHolder = () => null, clock, resolveConvRoom, onRoomChange, logTranscript, scopeOf, backlogOf, timeZone, compactBeing, stopBeing, dueFor } = {}) {
  const sent = [], exits = [], rewinds = [], writes = [], evicts = [], roomChanges = [], logged = [];
  const files = {};   // any command-authored files (e.g. /rooms create's config.yaml)
  let st = state;
  // The group Chrome is a fake pipe Chrome answering like `cdp` (tests/fake-pipe-chrome.mjs), and the
  // clock is a fake, so no command test spawns a browser or waits real wall-clock time.
  const fakeClock = clock ?? (() => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; })();
  const chrome = fakePipeChrome(cdp);
  const cmds = createCommands({
    getConfig: () => config,
    chromeHost: chrome.chromeHost,
    profileHolder,
    now: fakeClock.now,
    sleep: fakeClock.sleep,
    send: async (chatId, text) => sent.push({ chatId, text }),
    exit: (code) => exits.push(code),
    writeRewindTarget: (ref) => rewinds.push(ref),
    loadState: state ? async () => st : null,
    writeState: state ? async (s) => { writes.push(s); st = s; } : null,
    brains: brains ?? { resolve: (name) => ({ name, type: 'ccode', allowed_tools: 'all' }) },
    // THE BRAIN'S OWN TWO SEAMS (brainpool.mjs scopeOf/evict), faked. `scopeOf` is left OUT by
    // default, which is the unscoped answer — a conversation is its own scope — so every test
    // that does not model an invited group keeps the exact addresses it always had. `evictWarm`
    // is now (being, ev), an ADDRESS and not a rebuilt warm-key string, so what is recorded here
    // is what brain.evict would look the live key up by.
    ...(scopeOf ? { scopeOf } : {}),
    evictWarm: (being, at) => evicts.push({ being, surface: at?.surface, chatId: at?.chatId }),
    io: { writeFile: async (p, c) => { files[p] = c; }, mkdir: async () => {}, ...io },
    ...(resolveConvRoom ? { resolveConvRoom } : {}),
    ...(backlogOf ? { backlogOf } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(compactBeing ? { compactBeing } : {}),
    ...(stopBeing ? { stopBeing } : {}),
    dueFor: dueFor ?? (() => ({ due: false })),   // never reads ~/.claude/projects
    // The transcript service's reply writer (boot injects services.transcript.log) — captured
    // by default so a test can assert WHAT was written where, or overridden with a real
    // createTranscript when the BYTES are the claim.
    logTranscript: logTranscript ?? (async (ev, reply) => { logged.push({ ev, reply }); return true; }),
    onRoomChange: (surface, slug) => { roomChanges.push({ surface, slug }); onRoomChange?.(surface, slug); },
  });
  return { cmds, sent, exits, rewinds, writes, evicts, files, roomChanges, logged, spawns: chrome.calls, getState: () => st };
}
// A typed line as the spine reads it: `/<handle> <command>` → the command (commandOf), else the line.
const typed = (cmds, ev) => cmds.commandOf(ev) ?? ev;

describe('commands.isCommand', () => {
  it('recognizes a slash command in the Self DM', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!self' }))).toBe(true);
  });
  it('a bare slash command is no command, even in the Self DM (operator 2026-10-19: a command names its being)', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/restart', chatId: '!self' }))).toBe(false);
  });
  it('recognizes a slash command from an authorized sender / own send anywhere', async () => {
    const { cmds } = harness();
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!group', authorized: true }))).toBe(true);
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!group', isSender: true }))).toBe(true);
  });
  it('does NOT recognize a slash command from a random chat/sender', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!group' }))).toBe(false);
  });
  it('recognizes a slash command in the TELEGRAM surface Self DM (per-surface chat_id)', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self' }, telegram: { chat_id: '!tg-self' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!tg-self', surface: 'telegram' }))).toBe(true);
  });
  it('does NOT recognize a slash command from a random telegram chat', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  telegram: { chat_id: '!tg-self' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!tg-group', surface: 'telegram' }))).toBe(false);
  });
  // contract 7.1
  it('the whatsapp Self chat_id does NOT authorize the same id on the telegram surface (namespace)', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!self', surface: 'telegram' }))).toBe(false);
  });
  // contract 7.2
  it('a chat titled like Self and a sender named like the operator authorize nothing — ids only', async () => {
    const { cmds } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self', user_name: 'An' } } });
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!group', chatName: '!self', senderId: 'mallory', senderName: 'An' }))).toBe(false);
    expect(await cmds.isCommand(typed(cmds, { body: '/e restart', chatId: '!group', chatName: 'Self', senderId: 'mallory', senderName: 'An' }))).toBe(false);
  });
  it('does NOT treat plain text (or @e) as a command', async () => {
    const { cmds } = harness();
    expect(await cmds.isCommand({ body: 'hola', chatId: '!self', authorized: true })).toBe(false);
    expect(await cmds.isCommand({ body: '@e estas?', chatId: '!self', authorized: true })).toBe(false);
  });
});

describe('commands.run', () => {
  it('lifecycle commands exit with the daemon codes', async () => {
    const { cmds, exits } = harness();
    await cmds.run({ body: '/restart', chatId: '!self' });
    await cmds.run({ body: '/upgrade', chatId: '!self' });
    expect(exits).toEqual([43, 42]);
  });
  it('/rewind <ref> writes the target then exits 44', async () => {
    const { cmds, exits, rewinds } = harness();
    await cmds.run({ body: '/rewind deadbeef', chatId: '!self' });
    expect(rewinds).toEqual(['deadbeef']);
    expect(exits).toEqual([44]);
  });
  it('an unwired command is acknowledged (no exit, not leaked to E)', async () => {
    const { cmds, sent, exits } = harness();
    await cmds.run({ body: '/channels', chatId: '!self' });
    expect(exits).toEqual([]);
    // The echoed token is QUOTED (2026-07-25 incident): the catch-all's own reply used to
    // start with the token, so it re-parsed as a command and the two nodes traded it forever.
    expect(sent[0].text).toMatch(/`\/channels`: recognized/);
    expect(sent[0].text.startsWith('/')).toBe(false);
  });

  // THE VERB IS `mode` NOW (operator 2026-10-08): `auto` was both a verb AND an auto-mode value
  // (`/agents auto auto e`), so the verb was renamed to `mode`. `/agents mode on e` persists mode=on
  // and reports it — part (b)'s "make `on` usable" lock: the mode is actually set.
  it('/agents mode on e persists mode=on into conversations.yaml (the renamed verb)', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents mode on e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe('on');
    expect(sent[0].text).toMatch(/e mode here → on/);
  });

  // `/agents mode auto e` — the renamed verb taking the `auto` mode VALUE, the exact pair the old
  // name conflated. It must set mode=auto, not trip over the repeated word.
  it('/agents mode auto e sets mode=auto (verb and value both named, unambiguously)', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents mode auto e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe('auto');
    expect(sent[0].text).toMatch(/e mode here → auto/);
  });

  // DEPRECATED ALIAS: `auto` keeps WORKING (back-compat for habits/configs), canonicalized to `mode`.
  // `/agents auto auto e` — alias verb + `auto` value — is the shape the rename had to keep alive.
  it('/agents auto <mode> e STILL works as a deprecated alias of `mode`', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents auto auto e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe('auto');
    expect(sent[0].text).toMatch(/e mode here → auto/);
  });

  it('/agents auto <mode> e persists the conversation mode into conversations.yaml', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents auto on e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe('on');
    expect(sent[0].text).toMatch(/e mode here → on/);
  });

  // The `agents:` override block WINS getBeing's field-wise merge (operator 2026-07-25), so a
  // write into entry[e].mode was invisible — the command answered "✅ … → on" while the
  // effective mode stayed pinned. The write must land where the READ resolves it.
  it('/agents auto <mode> e changes the effective mode even when an agents: block pins it', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    state.contacts.whatsapp['!room'].agents = { e: { mode: 'mention' } };
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents auto on e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe('on');
    expect(sent[0].text).toMatch(/e mode here → on/);
  });

  // Phase 1 (operator 2026-08-14): there is only ONE destination now — every write lands in
  // agents.<being>, first write included, whether or not the conversation ever used it before.
  it('/agents auto <mode> e on a never-before-touched conversation writes into agents.<being> — the only destination now', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, getState } = harness({ state });
    await cmds.run({ body: '/agents auto on e', chatId: '!room', surface: 'whatsapp' });
    const entry = getState().contacts.whatsapp['!room'];
    expect(entry.agents.e.mode).toBe('on');
    expect(entry.e).toBeUndefined();   // no pre-phase-1 entry[<being>] block is ever written
  });

  it('/agents auto <bad> e is rejected and leaves the mode unchanged', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents auto loud e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe(null);
    expect(sent[0].text).toMatch(/unknown mode/);
  });

  it('/agents auto accum e is accepted and persisted (accum is a mode again, operator 2026-07-26)', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents auto accum e', chatId: '!room', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!room', 'e').mode).toBe('accum');
    expect(sent[0].text).toMatch(/e mode here → accum/);
  });

  it('the unknown-mode error offers the WHOLE enum, accum included', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent } = harness({ state });
    await cmds.run({ body: '/agents auto batch e', chatId: '!room', surface: 'whatsapp' });
    expect(sent[0].text).toMatch(/unknown mode "batch"/);
    expect(sent[0].text).toMatch(/on, auto, mute, mention-direct, mention, accum, off/);
  });

  it('/agents=hfm auto <mode> e from Self sets the NAMED chat (not the Self DM)', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents=hfm auto on e', chatId: '!self', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!hfm:beeper.local', 'e').mode).toBe('on');   // the NAMED chat
    expect(getBeing(getState(), 'whatsapp', '!self', 'e')).toBe(null);                     // Self DM untouched (not even a contact)
    expect(sent[0].text).toMatch(/HFM.*→ on/);
  });

  it('/agents=<unknown> auto <mode> e reports no match', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' }).state;
    const { cmds, sent } = harness({ state });
    await cmds.run({ body: '/agents=zzz auto on e', chatId: '!self', surface: 'whatsapp' });
    expect(sent[0].text).toMatch(/no chat matches/);
  });

  it('/agents=<unknown-jid> auto <mode> e errors and does NOT write state (no false ✅)', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' }).state;
    const { cmds, sent, writes } = harness({ state });
    // A verbatim jid E has never seen: patchContact would silently no-op, so the
    // old code replied "✅" for a chat it never touched. Now it must fail loudly.
    await cmds.run({ body: '/agents=!nope:beeper.local auto mute e', chatId: '!self', surface: 'whatsapp' });
    expect(sent[0].text).toMatch(/no chat matches/);
    expect(writes).toHaveLength(0);
  });

  it('/agents=<known-jid> auto <mode> e succeeds and writes state', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' }).state;
    const { cmds, sent, writes, getState } = harness({ state });
    await cmds.run({ body: '/agents=!hfm:beeper.local auto mute e', chatId: '!self', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!hfm:beeper.local', 'e').mode).toBe('mute');
    expect(writes).toHaveLength(1);
    expect(sent[0].text).toMatch(/→ mute/);
  });
});

// /agents reset <handle>|all — restarts the CURRENT conversation (bare, self-only, unless
// `=<slug>` names a different one): archives the whole folder aside (never delete), wipes
// the TARGET being(s)' registry state, reseeds a pristine tree at the ORIGINAL path. "It
// works the same for rooms and conversations alike" (operator) — ONE shared path, proven
// here by running the identical assertions against a room-surface slug (fixed, no
// timestamp) and an ordinary whatsapp slug (timestamped). Was /e reset, hardcoded to
// defaultKey — "a failure in design" (operator 2026-08-15) once every being resolves
// identically: a sibling resident on the SAME conversation survived a reset meant to cover
// "this conversation" untouched, simply because /e reset could never even NAME it. The
// sibling-survives-reset tests below are the regression lock for exactly that bug.
describe('/agents reset <handle>|all — archive + registry wipe + reseed, one shared path for rooms and ordinary conversations', () => {
  const cases = [
    { label: 'a room-surface conversation (fixed slug)', surface: 'room', jid: 'acim', ctx: {} },
    { label: 'an ordinary whatsapp conversation (timestamped slug)', surface: 'whatsapp', jid: '1234@s.whatsapp.net', ctx: { pushedName: 'diego', slugHint: 'diego' } },
  ];

  function seedResetState(surface, jid, ctx) {
    let state = ensureContact(emptyState(), surface, jid, ctx).state;
    // E has a prior thread + hand-set mode + an access_level pin — and a SIBLING being (d)
    // has its own block, which must SURVIVE the reset untouched.
    state = patchContact(state, surface, jid, {
      agents: {
        e: { mode: 'mention', threadId: 'thread-abc', threadCreatedAt: '2026-08-01T00:00:00Z', access_level: 'all' },
        d: { mode: 'on' },
      },
    });
    return state;
  }

  const archiveRoot = join(EGPT_HOME, 'conversations', 'archive');

  for (const { label, surface, jid, ctx } of cases) {
    it(`archives the old folder (never deletes) into the FLAT conversations/archive/ subtree and reseeds a pristine tree at the ORIGINAL path — ${label}`, async () => {
      const state = seedResetState(surface, jid, ctx);
      const slug = getContact(state, surface, jid).slug;
      const room = Room.forChat(surface, slug);
      const renames = [], mkdirs = [];
      const { cmds, sent, files } = harness({
        state,
        io: {
          rename: async (from, to) => { renames.push([from, to]); },
          mkdir: async (p) => { mkdirs.push(p); },
          rm: async () => { throw new Error('/agents reset must never delete — rm was called'); },
        },
      });
      await cmds.run({ chatId: jid, surface, body: '/agents reset e' });

      // the archive rename actually happened: old baseDir -> conversations/archive/<slug>-archived-<suffix>,
      // NOT `<baseDir>-archived-<suffix>` (the old sibling-of-baseDir location)
      expect(renames).toHaveLength(1);
      expect(renames[0][0]).toBe(room.baseDir());
      const prefix = join(archiveRoot, `${slug}-archived-`);
      expect(renames[0][1].startsWith(prefix)).toBe(true);
      expect(renames[0][1].slice(prefix.length)).toMatch(/^\d{10}$/);
      expect(mkdirs).toContain(archiveRoot);   // the flat archive/ root is mkdir'd before the rename

      // the fresh folder gets ensureTree + seedIdentityLayers at the SAME (original) baseDir
      for (const dir of [room.baseDir(), room.mediaDir, room.filesDir, room.directivesDir, room.scriptsDir, room.transcriptsDir]) {
        expect(mkdirs).toContain(dir);
      }
      expect(Object.keys(files).some((p) => p.startsWith(room.directivesDir))).toBe(true);

      expect(sent).toHaveLength(1);
      expect(sent[0].text).toMatch(/reset/);
      // operator ruling (2026-08-15): success/failure only — never the archive destination
      expect(sent[0].text).not.toMatch(/archiv/i);
      expect(sent[0].text).not.toMatch(/recognized/);
    });

    it(`wipes e's registry state (threadId/mode gone) but PRESERVES access_level (operator grant) and leaves a SIBLING being's block untouched — ${label}`, async () => {
      const state = seedResetState(surface, jid, ctx);
      const before = getContact(state, surface, jid).entry;
      const { cmds, getState } = harness({
        state,
        io: { rename: async () => {}, mkdir: async () => {} },
      });
      await cmds.run({ chatId: jid, surface, body: '/agents reset e' });

      const reloaded = getState();
      const eAfter = getBeing(reloaded, surface, jid, 'e');
      // present is true again: access_level survives the wipe and is reapplied via patchBeing
      expect(eAfter.present).toBe(true);
      expect(eAfter.threadId).toBeNull();
      expect(eAfter.mode).toBeNull();
      // durable operator grant (operator ruling 2026-08-17): survives reset
      expect(eAfter.accessLevel).toBe('all');
      // allowed_users was never set on this seed — nothing to reapply, stays unset
      expect(eAfter.allowedUsers).toBeNull();

      // a sibling being's own block survives, untouched
      expect(getBeing(reloaded, surface, jid, 'd').mode).toBe('on');

      // the contact-level pointers (slug/conversation_path/pushedName/home_dir) are
      // untouched — the archived folder sits OUTSIDE this slug, so nothing needs to move
      const after = getContact(reloaded, surface, jid).entry;
      expect(after.slug).toBe(before.slug);
      expect(after.conversation_path).toBe(before.conversation_path);
      expect(after.pushedName).toBe(before.pushedName);
      expect(after.home_dir).toBe(before.home_dir);
    });
  }

  // REPRODUCE-FIRST (operator ruling 2026-08-17, live incident in room `acim`): reset used to
  // wipe access_level/allowed_users along with everything else, silently dropping a being back
  // to the node's global access_level default (or refusing it outright, per the STRUCTURAL
  // SAFETY GATES mandatory-access_level work). access_level and allowed_users are durable
  // operator-set GRANTS, not session state, and must survive — everything else (threadId,
  // mode, threadCreatedAt, identityInjectedAt) is wiped exactly as before.
  it('a being with BOTH access_level and allowed_users set survives reset with both intact — threadId/mode/threadCreatedAt/identityInjectedAt still wiped', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: {
        e: {
          mode: 'mention', threadId: 'thread-abc',
          threadCreatedAt: '2026-08-01T00:00:00Z', identityInjectedAt: '2026-08-01T00:00:00Z',
          access_level: 'all', allowed_users: ['123'],
        },
      },
    });
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });

    const reloaded = getState();
    const eAfter = getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfter.threadId).toBeNull();
    expect(eAfter.mode).toBeNull();
    expect(eAfter.accessLevel).toBe('all');
    expect(eAfter.allowedUsers).toEqual(['123']);

    // threadCreatedAt/identityInjectedAt aren't surfaced by getBeing — check the raw block
    const rawAfter = getContact(reloaded, 'whatsapp', '1234@s.whatsapp.net').entry.agents.e;
    expect(rawAfter.threadCreatedAt).toBeUndefined();
    expect(rawAfter.identityInjectedAt).toBeUndefined();
    expect(rawAfter.threadId).toBeUndefined();
    expect(rawAfter.mode).toBeUndefined();
  });

  it('a being with access_level set but NOT allowed_users survives reset with ONLY access_level restored — allowed_users stays unset, not invented', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on', threadId: 'thread-abc', access_level: 'regular' } },
    });
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });

    const eAfter = getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfter.accessLevel).toBe('regular');
    expect(eAfter.allowedUsers).toBeNull();
    expect(eAfter.threadId).toBeNull();
  });

  it('a being with allowed_users set but NOT access_level survives reset with ONLY allowed_users restored — access_level stays unset, not invented', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on', threadId: 'thread-abc', allowed_users: ['999'] } },
    });
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });

    const eAfter = getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfter.allowedUsers).toEqual(['999']);
    expect(eAfter.accessLevel).toBeNull();
    expect(eAfter.threadId).toBeNull();
  });

  it('a final allowed_users (allowed_users_inheritance: false) survives reset with its list — a reset must not widen a closed chat', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on', threadId: 'thread-abc', allowed_users: ['999'], allowed_users_inheritance: false } },
    });
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });

    const eAfter = getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfter.allowedUsers).toEqual(['999']);
    expect(eAfter.allowedUsersInheritance).toBe(false);
    expect(eAfter.threadId).toBeNull();
  });

  it('a being with NEITHER access_level nor allowed_users set is fully wiped by reset — no behavior change from before this fix', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on', threadId: 'thread-abc' } },
    });
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });

    const eAfter = getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfter.present).toBe(false);
    expect(eAfter.threadId).toBeNull();
    expect(eAfter.mode).toBeNull();
    expect(eAfter.accessLevel).toBeNull();
    expect(eAfter.allowedUsers).toBeNull();
  });

  // THE regression lock for the exact design bug this command retires /e reset to fix: /e
  // reset was HARDCODED to defaultKey ('e') and could never even NAME a different being.
  // This is the mirror image of the "wipes e's ... leaves a SIBLING untouched" test above —
  // here the being actually being reset is the NON-default one, proving the scoping fix
  // wipes whichever handle it's told to, not defaultKey unconditionally.
  it("/agents reset wren wipes ONLY wren's registry block — the persona (e), also resident here, is untouched byte-for-byte", async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: {
        e: { mode: 'on', threadId: 'e-thread-abc', access_level: 'all' },
        wren: { mode: 'mention', threadId: 'wren-thread-xyz' },
      },
    });
    const before = getContact(state, 'whatsapp', '1234@s.whatsapp.net').entry.agents.e;
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset wren' });

    const reloaded = getState();
    const wrenAfter = getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', 'wren');
    expect(wrenAfter.present).toBe(false);
    expect(wrenAfter.threadId).toBeNull();

    const eAfter = getContact(reloaded, 'whatsapp', '1234@s.whatsapp.net').entry.agents.e;
    expect(eAfter).toEqual(before);   // byte-for-byte untouched
  });

  it('/agents reset force all wipes EVERY resident being on the entry', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on' }, wren: { mode: 'mention' }, d: { mode: 'accum' } },
    });
    const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset force all' });
    const reloaded = getState();
    for (const h of ['e', 'wren', 'd']) {
      expect(getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', h).present).toBe(false);
    }
  });

  it('a missing source folder (never created) does not crash — archive is skipped, reset still completes', async () => {
    const state = seedResetState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, sent, getState } = harness({
      state,
      io: { rename: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }, mkdir: async () => {} },
    });
    await expect(cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' })).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/reset/);
    // seedResetState pins access_level: 'all' on e, which now survives reset (present stays
    // true) — threadId is the field this test actually cares about: the wipe still ran.
    expect(getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e').threadId).toBeNull();
  });

  it('a chat with no known contact resolves gracefully — no crash, no archive, no registry write', async () => {
    const state = emptyState();
    const renames = [], mkdirs = [];
    const { cmds, sent, writes } = harness({
      state,
      io: { rename: async (from, to) => { renames.push([from, to]); }, mkdir: async (p) => { mkdirs.push(p); } },
    });
    await cmds.run({ chatId: '9999@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });
    expect(sent[0].text).toMatch(/can't resolve this conversation's room/);
    expect(renames).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('/agents reset e is recognized case-insensitively on the command token + subcommand', async () => {
    for (const body of ['/agents reset e', '/AGENTS e RESET', '/Agents e Reset']) {
      const state = seedResetState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
      const { cmds, sent } = harness({
        state,
        io: { rename: async () => {}, mkdir: async () => {} },
      });
      await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body });
      expect(sent[0].text).toMatch(/reset/i);
      expect(sent[0].text).not.toMatch(/recognized/);
    }
  });

  // Regression lock (operator 2026-08-15): the bare (no-slug) confirmation's exact shape —
  // pins the whole string (modulo the timestamped archive suffix, which is real-clock-
  // derived and not a harness seam — same tolerance the archive-suffix assertion above
  // uses). Also the "never echo the archive destination" ruling in one exact-string test.
  it('the bare (no-slug) confirmation text keeps its exact shape — regression lock', async () => {
    const state = seedResetState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const slug = getContact(state, 'whatsapp', '1234@s.whatsapp.net').slug;
    const { cmds, sent } = harness({
      state,
      io: { rename: async () => {}, mkdir: async () => {} },
    });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });
    expect(sent[0].text).toBe(`✅ ${slug} reset — e state cleared (access_level/allowed_users preserved), next message starts fresh.`);
    expect(sent[0].text).not.toMatch(/\bfor\b/);
  });

  // `=<slug>` (operator 2026-08-15, mirrors /agents auto's own binding): from Self, name a
  // DIFFERENT known chat to reset it instead of the conversation the command was typed in.
  // resolveTarget (the SAME fuzzy resolver /agents auto uses) does the lookup — these three
  // tests exercise its three outcomes (unique hit / ambiguous / no match).
  it('/agents=hfm reset e resets the NAMED chat while the operator types from Self — Self itself is never touched', async () => {
    const state = seedResetState('whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' });
    const slug = getContact(state, 'whatsapp', '!hfm:beeper.local').slug;
    const room = Room.forChat('whatsapp', slug);
    const renames = [], mkdirs = [];
    const { cmds, sent, getState } = harness({
      state,
      io: {
        rename: async (from, to) => { renames.push([from, to]); },
        mkdir: async (p) => { mkdirs.push(p); },
      },
    });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents=hfm reset e' });

    // the NAMED chat got archived + reseeded + registry-wiped, exactly like the bare-case tests
    expect(renames).toHaveLength(1);
    expect(renames[0][0]).toBe(room.baseDir());
    expect(mkdirs).toContain(room.baseDir());
    const reloaded = getState();
    const eAfter = getBeing(reloaded, 'whatsapp', '!hfm:beeper.local', 'e');
    // seedResetState pins access_level: 'all' on e, which survives reset (present stays true)
    expect(eAfter.present).toBe(true);
    expect(eAfter.accessLevel).toBe('all');
    expect(eAfter.threadId).toBeNull();

    // Self DM (where the command was actually typed) is untouched — no contact minted for it
    expect(getBeing(reloaded, 'whatsapp', '!self', 'e')).toBe(null);

    // the confirmation names WHICH conversation just got wiped (destructive — operator must
    // never be left guessing)
    expect(sent[0].text).toMatch(/for HFM/);
  });

  it('/agents=work reset e (ambiguous) reports the same disambiguation error resolveTarget uses — no archive, no write', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '!a1', { pushedName: 'work-alpha', slugHint: 'work-alpha' }).state;
    state = ensureContact(state, 'whatsapp', '!a2', { pushedName: 'work-beta', slugHint: 'work-beta' }).state;
    const renames = [], mkdirs = [];
    const { cmds, sent, writes } = harness({
      state,
      io: { rename: async (from, to) => { renames.push([from, to]); }, mkdir: async (p) => { mkdirs.push(p); } },
    });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents=work reset e' });
    expect(sent[0].text).toMatch(/matches 2:/);
    expect(renames).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('/agents=zzz reset e (unknown) reports no match — no archive, no write', async () => {
    const state = seedResetState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const renames = [], mkdirs = [];
    const { cmds, sent, writes } = harness({
      state,
      io: { rename: async (from, to) => { renames.push([from, to]); }, mkdir: async (p) => { mkdirs.push(p); } },
    });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents=zzz reset e' });
    expect(sent[0].text).toMatch(/no chat matches/);
    expect(renames).toHaveLength(0);
    expect(mkdirs).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('archives room and whatsapp conversations into the SAME flat directory — not archive/room/... vs archive/whatsapp/...', async () => {
    const roomState = seedResetState('room', 'acim', {});
    const renames1 = [];
    const { cmds: cmds1 } = harness({ state: roomState, io: { rename: async (from, to) => { renames1.push([from, to]); }, mkdir: async () => {} } });
    await cmds1.run({ chatId: 'acim', surface: 'room', body: '/agents reset e' });

    const waState = seedResetState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const renames2 = [];
    const { cmds: cmds2 } = harness({ state: waState, io: { rename: async (from, to) => { renames2.push([from, to]); }, mkdir: async () => {} } });
    await cmds2.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });

    expect(renames1[0][1].startsWith(archiveRoot)).toBe(true);
    expect(renames2[0][1].startsWith(archiveRoot)).toBe(true);
    expect(renames1[0][1]).not.toMatch(/archive[\\/]room[\\/]/);
    expect(renames2[0][1]).not.toMatch(/archive[\\/]whatsapp[\\/]/);
  });
});

// /agents rethread <handle>|all — the NARROWER sibling of reset (operator 2026-08-15,
// decided directly against reset's archive-and-wipe): clears ONLY the target being(s)'
// threadId via patchBeing (a merge, never deleteBeing) — mode/access_level and every other
// field on the block survive, and the conversation FOLDER (media/, files/, directives/) is
// never archived or otherwise touched. Shipped as `restart`; renamed 2026-09-10 because the
// spine's lifecycle exit 43 already owns that word — see the three-verb describe below.
//
// ONE thing changed with the rename: transcript.md is now ROLLED SYNCHRONOUSLY into
// transcripts/<retiring-thread>.md (operator 2026-09-10: "the current transcript.md moves to
// transcripts/"), through the same rollTranscript brainpool.mjs calls — so the tests below
// that assert "the folder is untouched" mean the FOLDER, not that file. Identity reseeding is
// still NOT synchronous: it happens lazily on the being's NEXT real turn, via brainpool.mjs's
// own `fresh = !sessionId` gate. No evictWarm()
// call either: warm-sessions.mjs's run() carries its own SESSION-IDENTITY GUARD (its comment
// names this exact "handle reset nulling the thread" case) that self-evicts + reopens once
// the next turn passes `sessionId: null` for this being — nulling threadId here is what arms
// that guard, so rethread needs no eviction call of its own.
describe('/agents rethread <handle>|all — clears ONLY threadId, mode/access_level/folder untouched', () => {
  const cases = [
    { label: 'a room-surface conversation', surface: 'room', jid: 'acim', ctx: {} },
    { label: 'an ordinary whatsapp conversation', surface: 'whatsapp', jid: '1234@s.whatsapp.net', ctx: { pushedName: 'diego', slugHint: 'diego' } },
  ];

  // Same shape as reset's own seedResetState above (E has a prior thread + hand-set mode +
  // an access_level pin, plus a sibling being `d`) — deliberately identical so the
  // reset-vs-rethread contrast below is a true apples-to-apples comparison.
  function seedRethreadState(surface, jid, ctx) {
    let state = ensureContact(emptyState(), surface, jid, ctx).state;
    state = patchContact(state, surface, jid, {
      agents: {
        e: { mode: 'mention', threadId: 'thread-abc', threadCreatedAt: '2026-08-01T00:00:00Z', access_level: 'all' },
        d: { mode: 'on' },
      },
    });
    return state;
  }

  for (const { label, surface, jid, ctx } of cases) {
    it(`/agents rethread e clears ONLY threadId — mode/access_level survive, being stays present — ${label}`, async () => {
      const state = seedRethreadState(surface, jid, ctx);
      const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
      await cmds.run({ chatId: jid, surface, body: '/agents rethread e' });

      const eAfter = getBeing(getState(), surface, jid, 'e');
      expect(eAfter.present).toBe(true);
      expect(eAfter.threadId).toBeNull();
      expect(eAfter.mode).toBe('mention');
      expect(eAfter.accessLevel).toBe('all');
    });
  }
  // END TO END, through the real dispatch. Two properties, and the second is the one that
  // would bite: the singular ANSWERS, and it answers WITHOUT acting. A silent alias would
  // have cleared a live thread here and looked identical in the reply.
  for (const { label, surface, jid, ctx } of cases) {
    it(`/agent rethread e asks for the plural and changes NOTHING — ${label}`, async () => {
      const state = seedRethreadState(surface, jid, ctx);
      const { cmds, sent, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
      await cmds.run({ chatId: jid, surface, body: '/agent rethread e' });

      expect(sent.at(-1).text).toMatch(/did you mean `\/agents`\?/);
      expect(getBeing(getState(), surface, jid, 'e').threadId).toBe('thread-abc');   // untouched
    });

    it(`/agents rethread e — the plural — does the work — ${label}`, async () => {
      const state = seedRethreadState(surface, jid, ctx);
      const { cmds, getState } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
      await cmds.run({ chatId: jid, surface, body: '/agents rethread e' });

      const eAfter = getBeing(getState(), surface, jid, 'e');
      expect(eAfter.threadId).toBeNull();
      expect(eAfter.mode).toBe('mention');       // rethread stayed narrow
      expect(eAfter.accessLevel).toBe('all');
    });
  }


  // THE CONTRAST PAIR (operator-mandated): the SAME seeded being, reset wipes mode too
  // (regression lock on reset's existing, unchanged behavior) — rethread does not. Run back
  // to back so the distinction is provable at a glance, not just asserted in isolation.
  // access_level is now a shared column, not a contrast point (operator ruling 2026-08-17):
  // both reset and rethread preserve it, for different reasons — reset because it's a durable
  // grant reapplied after the wipe, rethread because it never wipes anything.
  it('CONTRAST — /agents reset e wipes mode (regression lock, unchanged) but PRESERVES access_level, vs /agents rethread e leaves mode/access_level intact — same seed, side by side', async () => {
    const resetState = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds: resetCmds, getState: getResetState } = harness({ state: resetState, io: { rename: async () => {}, mkdir: async () => {} } });
    await resetCmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });
    const eAfterReset = getBeing(getResetState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfterReset.present).toBe(true);   // access_level survives, so the block is not fully gone
    expect(eAfterReset.mode).toBeNull();
    expect(eAfterReset.accessLevel).toBe('all');
    expect(eAfterReset.threadId).toBeNull();

    const restartState = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds: restartCmds, getState: getRestartState } = harness({ state: restartState, io: { rename: async () => {}, mkdir: async () => {} } });
    await restartCmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents rethread e' });
    const eAfterRestart = getBeing(getRestartState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(eAfterRestart.present).toBe(true);
    expect(eAfterRestart.mode).toBe('mention');
    expect(eAfterRestart.accessLevel).toBe('all');
    expect(eAfterRestart.threadId).toBeNull();   // the ONE field rethread does change
  });

  // Sibling scoping (mirrors reset's own "wren reset leaves e untouched" regression lock
  // above): rethread must NAME the being it clears, never assume defaultKey or spill onto a
  // resident sibling that wasn't targeted.
  it("/agents rethread wren clears ONLY wren's threadId — sibling e (also resident here) is untouched byte-for-byte", async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: {
        e: { mode: 'on', threadId: 'e-thread-abc', access_level: 'all' },
        wren: { mode: 'mention', threadId: 'wren-thread-xyz' },
      },
    });
    const before = getContact(state, 'whatsapp', '1234@s.whatsapp.net').entry.agents.e;
    const { cmds, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents rethread wren' });

    const reloaded = getState();
    const wrenAfter = getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', 'wren');
    expect(wrenAfter.present).toBe(true);
    expect(wrenAfter.threadId).toBeNull();
    expect(wrenAfter.mode).toBe('mention');

    const eAfter = getContact(reloaded, 'whatsapp', '1234@s.whatsapp.net').entry.agents.e;
    expect(eAfter).toEqual(before);   // byte-for-byte untouched
  });

  // Contrast with reset's own "archives the old folder" test above, which asserts rename/
  // mkdir DO fire: rethread must never touch the conversation folder at all.
  // Contrast with reset's own "archives the old folder" test above, which asserts the whole
  // baseDir is renamed away. rethread's ONLY rename is the transcript roll INSIDE the folder;
  // the folder itself, and everything else in it, stays exactly where it is. Written against
  // a transcript that IS stamped, so the roll genuinely fires and the assertion is about which
  // path moved rather than about nothing having happened.
  it('/agents rethread e renames ONLY transcript.md into transcripts/ — the conversation folder itself is never moved (contrast: reset renames baseDir)', async () => {
    const state = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const room = Room.forChat('whatsapp', getContact(state, 'whatsapp', '1234@s.whatsapp.net').slug);
    const renames = [];
    const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const { cmds } = harness({
      state,
      io: {
        readFile: async (p) => {
          if (p === room.transcriptPath) return '---\nname: diego\nthread_id: thread-abc\n---\n\nAn@[diego].wa (19:55) #a: hola\n\n';
          throw enoent();
        },
        writeFile: async () => {},
        rename: async (from, to) => { renames.push([from, to]); },
        mkdir: async () => {},
      },
    });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents rethread e' });
    expect(renames).toEqual([[room.transcriptPath, expect.stringMatching(/[\\/]transcripts[\\/]transcript\.kg\.\d{10}\.md$/)]]);
    expect(renames.some(([from]) => from === room.baseDir())).toBe(false);
  });

  it('/agents rethread force all clears threadId for EVERY resident being, leaving each one\'s own mode intact', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on', threadId: 'e-t' }, wren: { mode: 'mention', threadId: 'wren-t' }, d: { mode: 'accum', threadId: 'd-t' } },
    });
    const { cmds, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents rethread force all' });
    const reloaded = getState();
    for (const h of ['e', 'wren', 'd']) {
      const b = getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', h);
      expect(b.present).toBe(true);
      expect(b.threadId).toBeNull();
    }
    expect(getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', 'e').mode).toBe('on');
    expect(getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', 'wren').mode).toBe('mention');
    expect(getBeing(reloaded, 'whatsapp', '1234@s.whatsapp.net', 'd').mode).toBe('accum');
  });

  // `=<slug>` target form (mirrors reset's own /agents=hfm reset e test above): from Self,
  // name a DIFFERENT known chat instead of the conversation the command was typed in.
  it('/agents=hfm rethread e clears threadId on the NAMED chat while the operator types from Self — Self itself is never touched', async () => {
    const state = seedRethreadState('whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' });
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents=hfm rethread e' });

    const eAfter = getBeing(getState(), 'whatsapp', '!hfm:beeper.local', 'e');
    expect(eAfter.threadId).toBeNull();
    expect(eAfter.mode).toBe('mention');
    expect(getBeing(getState(), 'whatsapp', '!self', 'e')).toBe(null);   // Self untouched
    expect(sent[0].text).toMatch(/for HFM/);
  });

  // Locks in the investigation's conclusion (see the describe-block comment above): rethread
  // relies on warm-sessions.mjs's own session-identity guard to evict a stale warm process
  // once threadId goes null on the next turn — it must NOT call evictWarm itself (that would
  // duplicate access_level's own, different, reason for evicting).
  it('/agents rethread e does NOT call evictWarm — the warm pool\'s own session-identity guard self-evicts once threadId is nulled', async () => {
    const state = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, evicts } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents rethread e' });
    expect(evicts).toEqual([]);
  });

  // ── THE ACCUM BOUNDARY (operator ruling 2026-08-29: "the reset should clean next accum, so
  // that the model really starts fresh") ─────────────────────────────────────────────────────
  // REPRODUCE-FIRST, from the live incident: the operator restarted E, asked "sin revisar el
  // historial, recuerdas de qué estábamos hablando?" and got an accurate summary — rethread
  // nulled threadId and NOTHING else, so contextSinceLastTurn still found the pre-rethread
  // history and handed it to the "fresh" being on turn one. The fix reuses the mechanism
  // already in transcript-log.mjs (a WITHHELD reply line is a valid boundary): rethread appends
  // ONE `(not surfaced)` line per rethreaded being, through the SAME writer every reply goes
  // through (createTranscript.log). Nothing is archived — reset's job, not this one's.
  //
  // Wires the REAL transcript service over an in-memory file map, because the BYTES are the
  // claim here: the line has to be one the real reader accepts as a boundary.
  function memTranscript(getSt) {
    const files = {};
    const transcript = createTranscript({
      contacts: { resolve: async (surface, chatId) => getContact(getSt(), surface, chatId)?.slug ?? chatId },
      io: {
        appendFile: async (p, c) => { files[p] = (files[p] ?? '') + c; },
        mkdir: async () => {},
        existsSync: (p) => files[p] != null,
      },
    });
    return { files, log: transcript.log };
  }
  const HISTORY = (chat) => [
    '---', `name: ${chat}`, '---', '',
    `An@[${chat}].wa (19:55) #a: de qué estábamos hablando`, '',
    `e@[${chat}].wa (20:01): de la especie y su futuro`, '',
    'Pero fijate el precio que pagás', '',
    `An@[${chat}].wa (20:30) #b: dale`, '', '',
  ].join('\n');   // every real append ends '\n\n' — the boundary must land as its OWN block

  it('/agents rethread e appends ONE withheld boundary line — the next accum window is EMPTY while the file keeps its history', async () => {
    const surface = 'whatsapp', jid = '1234@s.whatsapp.net';
    const state = seedRethreadState(surface, jid, { pushedName: 'diego', slugHint: 'diego' });
    const { files, log } = memTranscript(() => state);
    const fpath = Room.forChat(surface, getContact(state, surface, jid).slug).transcriptPath;
    files[fpath] = HISTORY('diego');
    const before = files[fpath];

    const { cmds } = harness({ state, logTranscript: log });
    await cmds.run({ chatId: jid, surface, body: '/agents rethread e' });

    expect(files[fpath].startsWith(before)).toBe(true);                       // append-only: nothing rewritten
    const added = files[fpath].slice(before.length);
    expect(added).toMatch(/^e@\[diego\]\.\S+ \(\d{1,2}:\d{2}\): \(not surfaced\) /);
    expect(added.trim().split(/\n{2,}/)).toHaveLength(1);                     // ONE block, or it leaks its own tail
    expect(contextSinceLastTurn(files[fpath], { being: 'e' }).blocks).toEqual([]);
    // …and the shared record every OTHER reader relies on is untouched (contrast: reset archives)
    expect(files[fpath]).toContain('de qué estábamos hablando');
    expect(contextSinceLastTurn(files[fpath], { being: 'wren' }).blocks.length).toBeGreaterThan(0);
  });

  it("/agents rethread wren moves ONLY wren's boundary — e is resident here too and its window is unmoved", async () => {
    const surface = 'whatsapp', jid = '1234@s.whatsapp.net';
    let state = ensureContact(emptyState(), surface, jid, { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, surface, jid, { agents: { e: { threadId: 'e-t' }, wren: { threadId: 'wren-t' } } });
    const { files, log } = memTranscript(() => state);
    const fpath = Room.forChat(surface, getContact(state, surface, jid).slug).transcriptPath;
    files[fpath] = HISTORY('diego');
    const eWindowBefore = contextSinceLastTurn(files[fpath], { being: 'e' }).blocks;

    const { cmds } = harness({ state, logTranscript: log });
    await cmds.run({ chatId: jid, surface, body: '/agents rethread wren' });

    expect(contextSinceLastTurn(files[fpath], { being: 'wren' }).blocks).toEqual([]);
    const eWindowAfter = contextSinceLastTurn(files[fpath], { being: 'e' }).blocks;
    expect(eWindowAfter.slice(0, eWindowBefore.length)).toEqual(eWindowBefore);   // e's own boundary never moved
  });

  it('/agents rethread force all writes ONE boundary line per rethreaded being, each under its own label', async () => {
    const surface = 'whatsapp', jid = '1234@s.whatsapp.net';
    let state = ensureContact(emptyState(), surface, jid, { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, surface, jid, { agents: { e: { threadId: 'e-t' }, wren: { threadId: 'wren-t' } } });
    const { cmds, logged } = harness({ state });
    await cmds.run({ chatId: jid, surface, body: '/agents rethread force all' });

    expect(logged.map((l) => l.reply.being)).toEqual(['e', 'wren']);
    for (const l of logged) expect(l.reply.surfaced).toBe(false);
  });

  // The confirmation reply is itself recorded (boot wraps `send` — wrapCommandsForTranscript),
  // so the boundary has to be appended AFTER it or the "fresh" being reads its own rethread
  // notice as accumulated context.
  it('the boundary is appended AFTER the confirmation reply, so the ✅ line lands above it', async () => {
    const state = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    let sentAtLog = null;
    const h = harness({ state, logTranscript: async () => { sentAtLog = h.sent.length; return true; } });
    await h.cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents rethread e' });
    expect(sentAtLog).toBe(1);
  });

  it('/agents=hfm rethread e writes the boundary into the NAMED chat, not the one the command was typed in', async () => {
    const state = seedRethreadState('whatsapp', '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' });
    const { cmds, logged } = harness({ state });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents=hfm rethread e' });
    expect(logged).toHaveLength(1);
    expect(logged[0].ev.chatId).toBe('!hfm:beeper.local');
    expect(logged[0].ev.surface).toBe('whatsapp');
  });

  // reset's own behaviour is UNCHANGED: it archives the whole folder, which already clears the
  // window — it must not also start writing boundary lines.
  it('CONTRAST — /agents reset e writes NO boundary line (it archives instead; unchanged)', async () => {
    const state = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, logged } = harness({ state, io: { rename: async () => {}, mkdir: async () => {} } });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents reset e' });
    expect(logged).toEqual([]);
  });

  it('/agents rethread e is recognized case-insensitively on the command token + subcommand', async () => {
    for (const body of ['/agents rethread e', '/AGENTS e RETHREAD', '/Agents e Rethread']) {
      const state = seedRethreadState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
      const { cmds, sent } = harness({ state });
      await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body });
      expect(sent[0].text).toMatch(/rethread/i);
      expect(sent[0].text).not.toMatch(/recognized/);
    }
  });
});

// THE THREE CONVERSATION-LIFECYCLE VERBS (operator 2026-09-10)
//
//   refresh   re-feed identity + directives INTO THE RUNNING THREAD. Context untouched,
//             nothing moved, no new thread.
//   rethread  mint a NEW thread. transcript.md moves to transcripts/. The conversation
//             folder stays where it is.
//   reset     UNCHANGED. The whole conversation folder moves to conversations/archive/ and a
//             pristine one is minted at the original path.
//
// `rethread` IS the verb that shipped as `restart` (2026-08-15), renamed here and given the
// transcript move it always implied but never did synchronously. `restart` is GONE from this
// vocabulary on purpose: the spine's lifecycle exit 43 already means RESTART THE PROCESS, and
// one word cannot mean both. It is DETECTED and named rather than silently aliased, the same
// treatment the retired object-first order gets, because a line that quietly does something
// adjacent to what you meant is worse than one that tells you what to type.
//
// The word `refresh` USED to mean "thread instanced anew" in this tree's prose (operator
// 2026-07-26, "all skeleton files are copied on refresh thread" - seedIdentityLayers'
// `overwrite` flag, brainpool's `fresh`). That meaning is now `rethread`. Nothing in CODE ever
// carried the old sense - it was only ever a word in comments - so the rename costs no
// behaviour.
describe('/agents refresh|rethread|reset - the three conversation-lifecycle verbs, each doing exactly its own job', () => {
  const SURFACE = 'whatsapp', JID = '1234@s.whatsapp.net', CTX = { pushedName: 'diego', slugHint: 'diego' };

  // One seed for all three verbs, so the three-way contrast is apples to apples: E has a live
  // thread with its identity already injected, a hand-set mode and an access_level grant; a
  // sibling being `d` is resident and must never be touched unless named.
  function seedLifecycle(surface = SURFACE, jid = JID, ctx = CTX) {
    const state = ensureContact(emptyState(), surface, jid, ctx).state;
    return patchContact(state, surface, jid, {
      agents: {
        e: { mode: 'mention', threadId: 'thread-abc', threadCreatedAt: '2026-08-01T00:00:00Z', identityInjectedAt: '2026-08-01T00:00:00Z', access_level: 'all' },
        d: { mode: 'on' },
      },
    });
  }

  // A transcript.md that NAMES its thread - the only kind rollTranscript will move (an
  // un-stamped file is its guard). Everything else the io seam is asked for reads as absent,
  // which is what leaves the destination slot free.
  const STAMPED = (id) => `---\nname: diego\nthread_id: ${id}\n---\n\nAn@[diego].wa (19:55) #a: hola\n\n`;
  function transcriptIo(room, { transcript = STAMPED('thread-abc'), renames, mkdirs, writes } = {}) {
    const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return {
      readFile: async (p) => {
        if (p === room.transcriptPath) {
          if (transcript == null) throw enoent();
          return transcript;
        }
        throw enoent();                                                  // dest slot free, directives absent
      },
      writeFile: async (p, c) => { writes?.push([p, c]); },
      rename: async (from, to) => { renames?.push([from, to]); },
      mkdir: async (p) => { mkdirs?.push(p); },
      rm: async () => { throw new Error('no lifecycle verb may delete - rm was called'); },
    };
  }
  // Every verb below must actually EXIST and SUCCEED. Without this, a test asserting "nothing
  // moved" passes for the wrong reason on a verb the parser never recognized.
  const succeeded = (sent) => expect(sent[0].text.slice(0, 2)).toBe('✅ ');

  describe('refresh - re-feed into the RUNNING thread', () => {
    it('/agents refresh e keeps the thread: threadId is UNCHANGED and nothing is renamed', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const renames = [];
      const { cmds, sent, getState } = harness({ state, io: transcriptIo(room, { renames }) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh e' });

      succeeded(sent);
      const e = getBeing(getState(), SURFACE, JID, 'e');
      expect(e.threadId).toBe('thread-abc');     // THE property: no new thread
      expect(e.mode).toBe('mention');
      expect(e.accessLevel).toBe('all');
      expect(renames).toEqual([]);               // nothing moved - not the transcript, not the folder
    });

    it('/agents refresh e RE-COPIES directives/ over what is already there (overwrite, not copy-if-missing)', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const writes = [];
      // readFile answers EVERY path as already-present, so a copy-if-missing seed writes
      // nothing at all. Only an overwrite seed writes here.
      const io = { ...transcriptIo(room, { writes }), readFile: async () => 'stale layer already on disk' };
      const { cmds } = harness({ state, io });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh e' });

      const layers = writes.map(([p]) => p).filter((p) => p.startsWith(room.directivesDir));
      expect(layers.length).toBeGreaterThan(0);
      // ...and the IDENTITY is never among them: it is fed in context, never filed (operator 2026-09-10)
      expect(layers.some((p) => p.endsWith('00-identity.md'))).toBe(false);
    });

    it('/agents refresh e ARMS the in-context re-feed by clearing identityInjectedAt - the running thread gets its identity back on its next turn', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const { cmds, getState } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh e' });

      const entry = getContact(getState(), SURFACE, JID).entry;
      expect(entry.agents.e.identityInjectedAt).toBeNull();
      expect(entry.agents.e.threadId).toBe('thread-abc');   // ...on the SAME thread
    });

    it("/agents refresh e leaves a resident sibling's block byte-for-byte untouched", async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const before = getContact(state, SURFACE, JID).entry.agents.d;
      const { cmds, sent, getState } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh e' });
      succeeded(sent);
      expect(getContact(getState(), SURFACE, JID).entry.agents.d).toEqual(before);
    });

    it('/agents refresh e writes NO transcript boundary - the context is deliberately kept', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const { cmds, sent, logged } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh e' });
      succeeded(sent);
      expect(logged).toEqual([]);
    });

    it('/agents refresh e reports what it ACTUALLY did - the folder it re-copied, and that the feed lands on the next turn', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const { cmds, sent } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh e' });
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toMatch(/refresh/);
      expect(sent[0].text).toMatch(/directives\//);
      expect(sent[0].text).toMatch(/next turn/);
      expect(sent[0].text).not.toMatch(/new thread/);
    });

    // `=<slug>` parity with reset's and rethread's own tests: from Self, name a DIFFERENT
    // known chat. The directives re-copy must land in THAT chat's folder, not the Self lobby's.
    it('/agents=hfm refresh e arms the NAMED chat and re-copies ITS directives/ — Self itself is never touched', async () => {
      const state = seedLifecycle(SURFACE, '!hfm:beeper.local', { pushedName: 'HFM', slugHint: 'HFM' });
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, '!hfm:beeper.local').slug);
      const writes = [];
      const io = { ...transcriptIo(room, { writes }), readFile: async () => 'stale layer already on disk' };
      const { cmds, sent, getState } = harness({ state, io });
      await cmds.run({ chatId: '!self', surface: SURFACE, body: '/agents=hfm refresh e' });

      const entry = getContact(getState(), SURFACE, '!hfm:beeper.local').entry;
      expect(entry.agents.e.identityInjectedAt).toBeNull();
      expect(entry.agents.e.threadId).toBe('thread-abc');
      expect(getBeing(getState(), SURFACE, '!self', 'e')).toBe(null);                        // Self untouched
      expect(writes.every(([p]) => p.startsWith(room.baseDir()))).toBe(true);                // wrote into the NAMED chat
      expect(writes.some(([p]) => p.startsWith(room.directivesDir))).toBe(true);
      expect(sent[0].text).toMatch(/for HFM/);
    });

    // (operator 2026-09-28: "please enable: /agent refresh <agent> <channel slug> so i can fire
    // from eGPT Admin".) The trailing conversation is the whole rest of the line, so a chat name
    // with spaces resolves through resolveTarget like any fragment. Fired FROM eGPT Admin, whose
    // own name shares the word "eGPT" — which is exactly why a one-word "eGPT" is ambiguous.
    describe('a multi-word trailing conversation, fired from another chat', () => {
      const RODZ = '!rodz:beeper.local', ADMIN = '!admin:beeper.local';
      function seedTwo() {
        const state = seedLifecycle(SURFACE, RODZ, { pushedName: 'eGPT Rodz Lola An', slugHint: 'eGPT Rodz Lola An' });
        return ensureContact(state, SURFACE, ADMIN, { pushedName: 'eGPT Admin', slugHint: 'eGPT Admin' }).state;
      }
      const fire = async (body) => {
        const state = seedTwo();
        const room = Room.forChat(SURFACE, getContact(state, SURFACE, RODZ).slug);
        const h = harness({ state, io: transcriptIo(room) });
        await h.cmds.run({ chatId: ADMIN, surface: SURFACE, body });
        return h;
      };

      it('/agents refresh e eGPT Rodz Lola An refreshes THAT chat — not "don\'t know where to put"', async () => {
        const { sent, getState } = await fire('/agents refresh e eGPT Rodz Lola An');
        succeeded(sent);
        expect(sent[0].text).toMatch(/for eGPT Rodz Lola An/);
        expect(getContact(getState(), SURFACE, RODZ).entry.agents.e.identityInjectedAt).toBeNull();
        expect(getContact(getState(), SURFACE, RODZ).entry.agents.e.threadId).toBe('thread-abc');
        expect(getContact(getState(), SURFACE, ADMIN).entry.agents?.e).toBeUndefined();        // the chat it was typed in is untouched
      });

      it('a value-taking verb takes the multi-word conversation too — /agents auto on e eGPT Rodz Lola An', async () => {
        const { sent, getState } = await fire('/agents auto on e eGPT Rodz Lola An');
        expect(sent[0].text).toMatch(/eGPT Rodz Lola An.*→ on/);
        expect(getBeing(getState(), SURFACE, RODZ, 'e').mode).toBe('on');
      });

      it('a single-word fragment still works — /agents refresh e lola', async () => {
        const { sent, getState } = await fire('/agents refresh e lola');
        succeeded(sent);
        expect(sent[0].text).toMatch(/for eGPT Rodz Lola An/);
        expect(getContact(getState(), SURFACE, RODZ).entry.agents.e.identityInjectedAt).toBeNull();
      });

      it('an ambiguous fragment is still refused with the matches — /agents refresh e eGPT, nothing written', async () => {
        const { sent, writes } = await fire('/agents refresh e eGPT');
        expect(sent[0].text).toMatch(/"eGPT" matches 2: .*eGPT Rodz Lola An/);
        expect(sent[0].text).toMatch(/eGPT Admin/);
        expect(writes).toHaveLength(0);
      });

      it('=<slug> AND a multi-word trailing name is still "named twice", nothing written', async () => {
        const { sent, writes } = await fire('/agents=admin refresh e eGPT Rodz Lola An');
        expect(sent[0].text).toMatch(/conversation named twice \(=admin and eGPT Rodz Lola An\)/);
        expect(writes).toHaveLength(0);
      });
    });

    it('/agents refresh force all arms EVERY resident being', async () => {
      let state = ensureContact(emptyState(), SURFACE, JID, CTX).state;
      state = patchContact(state, SURFACE, JID, {
        agents: { e: { threadId: 'e-t', identityInjectedAt: 'x' }, wren: { threadId: 'wren-t', identityInjectedAt: 'y' } },
      });
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const { cmds, getState } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents refresh force all' });
      const agents = getContact(getState(), SURFACE, JID).entry.agents;
      expect(agents.e.identityInjectedAt).toBeNull();
      expect(agents.wren.identityInjectedAt).toBeNull();
      expect(agents.e.threadId).toBe('e-t');
      expect(agents.wren.threadId).toBe('wren-t');
    });
  });

  describe('rethread - mint a NEW thread, roll the transcript, keep the folder', () => {
    it('/agents rethread e clears threadId AND moves transcript.md into transcripts/<thread>.md - the folder itself never moves', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const renames = [], writes = [];
      const { cmds, getState } = harness({ state, io: transcriptIo(room, { renames, writes }) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents rethread e' });

      expect(getBeing(getState(), SURFACE, JID, 'e').threadId).toBeNull();
      // exactly ONE rename, and it is the transcript roll - NOT the folder archive reset does
      expect(renames).toHaveLength(1);
      expect(renames[0][0]).toBe(room.transcriptPath);
      expect(renames[0][1]).toMatch(/[\\/]transcripts[\\/]transcript\.kg\.\d{10}\.md$/);
      expect(renames.some(([from]) => from === room.baseDir())).toBe(false);
      // ...and a blank, un-stamped transcript.md is left in its place
      expect(writes.some(([p, c]) => p === room.transcriptPath && !/thread_id:/.test(c))).toBe(true);
    });

    // ONE shared path for rooms and ordinary conversations, the same claim reset's own tests
    // make. It matters here specifically: a room-surface Room roots at rooms/<slug>/, NOT
    // conversations/room/<slug>/, so a roll that rebuilt the path from the wrong root would
    // silently find nothing and report "NOT moved" forever.
    it('/agents rethread e rolls the transcript on a ROOM-surface conversation too, under the rooms/ root', async () => {
      const state = seedLifecycle('room', 'acim', {});
      const room = Room.forChat('room', getContact(state, 'room', 'acim').slug);
      const renames = [];
      const { cmds, sent } = harness({ state, io: transcriptIo(room, { renames }) });
      await cmds.run({ chatId: 'acim', surface: 'room', body: '/agents rethread e' });

      expect(renames).toEqual([[room.transcriptPath, expect.stringMatching(/[\\/]transcripts[\\/]transcript\.kg\.\d{10}\.md$/)]]);
      expect(room.baseDir()).toContain('rooms');           // the rooms/ root, not conversations/room/
      expect(sent[0].text).toMatch(/transcripts\/transcript\.kg\.\d{10}\.md/);
    });

    it('/agents rethread e SAYS SO when the transcript could not be moved - never a bare success', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const renames = [];
      // an UN-STAMPED transcript: rollTranscript's own guard refuses to move it
      const { cmds, sent, getState } = harness({
        state,
        io: transcriptIo(room, { renames, transcript: '---\nname: diego\n---\n\nAn@[diego].wa (19:55) #a: hola\n\n' }),
      });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents rethread e' });

      expect(renames).toEqual([]);
      expect(getBeing(getState(), SURFACE, JID, 'e').threadId).toBeNull();   // the thread half still happened
      expect(sent[0].text).toMatch(/transcript\.kg\.md was NOT moved/);
      expect(sent[0].text).toMatch(/rethread/);
    });

    it('/agents rethread e keeps mode/access_level and the sibling - it is NOT reset', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const { cmds, sent, getState } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents rethread e' });
      succeeded(sent);
      const e = getBeing(getState(), SURFACE, JID, 'e');
      expect(e.present).toBe(true);
      expect(e.mode).toBe('mention');
      expect(e.accessLevel).toBe('all');
      expect(getBeing(getState(), SURFACE, JID, 'd').mode).toBe('on');
    });

    it('/agents rethread e still writes the accum boundary (unchanged from restart)', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const { cmds, logged } = harness({ state, io: transcriptIo(room) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents rethread e' });
      expect(logged.map((l) => l.reply.being)).toEqual(['e']);
      expect(logged[0].reply.surfaced).toBe(false);
    });

    it('/agents restart e is REFUSED and names rethread - it changes nothing (exit 43 already owns the word)', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const renames = [];
      const { cmds, sent, getState } = harness({ state, io: transcriptIo(room, { renames }) });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents restart e' });

      expect(sent[0].text).toMatch(/rethread/);
      expect(getBeing(getState(), SURFACE, JID, 'e').threadId).toBe('thread-abc');   // untouched
      expect(renames).toEqual([]);
    });
  });

  describe('reset - UNCHANGED: the whole folder is archived and a pristine one minted', () => {
    it('/agents reset e still archives the WHOLE folder into conversations/archive/ and reseeds at the original path', async () => {
      const state = seedLifecycle();
      const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
      const renames = [], mkdirs = [];
      const { cmds, sent, files } = harness({
        state,
        io: {
          rename: async (from, to) => { renames.push([from, to]); },
          mkdir: async (p) => { mkdirs.push(p); },
          rm: async () => { throw new Error('/agents reset must never delete'); },
        },
      });
      await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents reset e' });

      expect(renames).toHaveLength(1);
      expect(renames[0][0]).toBe(room.baseDir());
      expect(renames[0][1].startsWith(join(EGPT_HOME, 'conversations', 'archive', `${room.slug}-archived-`))).toBe(true);
      expect(mkdirs).toContain(room.baseDir());
      expect(Object.keys(files).some((p) => p.startsWith(room.directivesDir))).toBe(true);
      expect(sent[0].text).toMatch(/reset/);
    });

    // THE THREE-WAY CONTRAST, side by side on one seed: what each verb does to the thread.
    it('CONTRAST - refresh keeps the thread, rethread nulls it, reset nulls it AND wipes mode', async () => {
      const runVerb = async (verb) => {
        const state = seedLifecycle();
        const room = Room.forChat(SURFACE, getContact(state, SURFACE, JID).slug);
        const { cmds, getState } = harness({ state, io: transcriptIo(room) });
        await cmds.run({ chatId: JID, surface: SURFACE, body: `/agents ${verb} e` });
        return getBeing(getState(), SURFACE, JID, 'e');
      };
      const refreshed = await runVerb('refresh');
      expect([refreshed.threadId, refreshed.mode]).toEqual(['thread-abc', 'mention']);
      const rethreaded = await runVerb('rethread');
      expect([rethreaded.threadId, rethreaded.mode]).toEqual([null, 'mention']);
      const wasReset = await runVerb('reset');
      expect([wasReset.threadId, wasReset.mode]).toEqual([null, null]);
    });
  });
});

// /agents access_level all|regular <handle>|all — a PLAIN TOGGLE (operator: same trust
// model as /rooms delete force, no extra reachability gate) that points the TARGET being's
// `access_level` at config/permissions/all.md or config/permissions/regular.md. NOT a
// freeze (operator 2026-08-14): it writes ONLY the access_level field, merged over the
// being's existing agents.<being> block — mode/threadId survive untouched.
// Agent/type/model/effort/allowed_tools are no longer readable off a being AT ALL (phase 1:
// no more freeze) — brainpool.mjs applies the permissions file live, every turn; that
// live-application is covered in tests/spine-brainpool.test.mjs, not here — this file only
// proves the command writes the right field to the right place and leaves mode/threadId
// alone. Was /e access all|regular, hardcoded to defaultKey; the subcommand keyword is also
// renamed access_level (operator's own example: `/agents access_level all wren`).
describe('/agents access_level all|regular <handle>|all — points access_level at a permissions file, no freeze, one shared path for rooms and ordinary conversations', () => {
  const cases = [
    { label: 'a room-surface conversation', surface: 'room', jid: 'acim', ctx: {} },
    { label: 'an ordinary whatsapp conversation', surface: 'whatsapp', jid: '1234@s.whatsapp.net', ctx: { pushedName: 'diego', slugHint: 'diego' } },
  ];

  function seedAccessState(surface, jid, ctx) {
    let state = ensureContact(emptyState(), surface, jid, ctx).state;
    // A prior thread + hand-set mode must SURVIVE — the contrast with /agents reset
    // (deleteBeing, wipes everything), and proof that access_level touches ONLY that field.
    return patchContact(state, surface, jid, {
      agents: { e: { mode: 'on', threadId: 'thread-abc', threadCreatedAt: '2026-08-01T00:00:00Z' } },
    });
  }

  for (const { label, surface, jid, ctx } of cases) {
    it(`/agents access_level all e sets accessLevel: 'all' and leaves mode/threadId untouched — ${label}`, async () => {
      const state = seedAccessState(surface, jid, ctx);
      const { cmds, sent, getState } = harness({ state });
      await cmds.run({ chatId: jid, surface, body: '/agents access_level all e' });
      const being = getBeing(getState(), surface, jid, 'e');
      expect(being.accessLevel).toBe('all');
      expect(being.mode).toBe('on');
      expect(being.threadId).toBe('thread-abc');
      expect(sent[0].text).toMatch(/e access here → all/);
      expect(sent[0].text).toMatch(/unconfined/);
    });

    it(`/agents access_level regular e sets accessLevel: 'regular' and leaves mode/threadId untouched — ${label}`, async () => {
      const state = seedAccessState(surface, jid, ctx);
      const { cmds, sent, getState } = harness({ state });
      await cmds.run({ chatId: jid, surface, body: '/agents access_level regular e' });
      const being = getBeing(getState(), surface, jid, 'e');
      expect(being.accessLevel).toBe('regular');
      expect(being.mode).toBe('on');
      expect(being.threadId).toBe('thread-abc');
      expect(sent[0].text).toMatch(/e access here → regular/);
      expect(sent[0].text).toMatch(/confined default tools/);
    });

    it(`threadId/mode survive both access_level all and access_level regular — ${label}`, async () => {
      const stateAll = seedAccessState(surface, jid, ctx);
      const { cmds: cmdsAll, getState: getStateAll } = harness({ state: stateAll });
      await cmdsAll.run({ chatId: jid, surface, body: '/agents access_level all e' });
      const afterAll = getBeing(getStateAll(), surface, jid, 'e');
      expect(afterAll.threadId).toBe('thread-abc');
      expect(afterAll.mode).toBe('on');

      const stateRegular = seedAccessState(surface, jid, ctx);
      const { cmds: cmdsRegular, getState: getStateRegular } = harness({ state: stateRegular });
      await cmdsRegular.run({ chatId: jid, surface, body: '/agents access_level regular e' });
      const afterRegular = getBeing(getStateRegular(), surface, jid, 'e');
      expect(afterRegular.threadId).toBe('thread-abc');
      expect(afterRegular.mode).toBe('on');
    });
  }

  // THE EVICTION GOES THROUGH THE BRAIN'S OWN SEAM (2026-09-22). It used to hand the pool a
  // key this file rebuilt — `<handle>:<engine>:<surface>:<slug>`, with a per-handle
  // resolveBeingDef lookup existing only to guess the engine half — and a rebuilt key is a
  // second derivation that can (and did, live) disagree with the one the turn opened under.
  // brain.evict is handed the ADDRESS and looks the last key that being+conversation actually
  // ran up itself (lastKeyByConv), so there is nothing left here to get wrong.
  it('/agents access_level evicts e through brain.evict — by ADDRESS, not by a warm-key string rebuilt here', async () => {
    const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, evicts } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents access_level all e' });
    expect(evicts).toEqual([{ being: 'e', surface: 'whatsapp', chatId: '1234@s.whatsapp.net' }]);
  });

  // THE scoping generalization: access_level is no longer defaultKey-only — `all` writes
  // EVERY resident being's own access_level and evicts EACH being's own warm key.
  it("/agents access_level regular force all sets EVERY resident being's accessLevel and evicts each one's own warm key", async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    state = patchContact(state, 'whatsapp', '1234@s.whatsapp.net', {
      agents: { e: { mode: 'on' }, wren: { mode: 'mention' } },
    });
    const { cmds, evicts, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents access_level regular force all' });
    expect(evicts).toEqual(expect.arrayContaining([
      { being: 'e', surface: 'whatsapp', chatId: '1234@s.whatsapp.net' },
      { being: 'wren', surface: 'whatsapp', chatId: '1234@s.whatsapp.net' },
    ]));
    expect(getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e').accessLevel).toBe('regular');
    expect(getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'wren').accessLevel).toBe('regular');
  });

  it('/agents access_level <bad> e and bare access_level get the usage reply — not silence, not a fallthrough', async () => {
    // 'sandboxed' is in this list on purpose: it is the CONFIG KEY's name, not a level —
    // the near-miss most likely to be typed once the third tier exists.
    for (const body of ['/agents access_level foo e', '/agents access_level bad e', '/agents access_level sandboxed e']) {
      const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
      const { cmds, sent } = harness({ state });
      await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body });
      // The refusal NAMES EVERY LEVEL, because it is built from ACCESS_LEVELS. It used to say
      // all|regular, which hid the third tier from the one person guaranteed to be reading it.
      expect(sent[0].text).toBe('usage: /e agents access_level regular|all|sandbox|reader [<handle>|force all]');
      expect(sent[0].text).not.toMatch(/recognized/);
    }
  });

  it('/agents access_level all e is recognized case-insensitively on the command token + subcommand (the all|regular value stays case-insensitive too)', async () => {
    for (const body of ['/agents access_level all e', '/AGENTS e ACCESS_LEVEL all', '/Agents e Access_Level ALL']) {
      const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
      const { cmds, sent } = harness({ state });
      await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body });
      expect(sent[0].text).toMatch(/access.*all/i);
      expect(sent[0].text).not.toMatch(/recognized/);
    }
  });

  // REPRODUCE-FIRST (2026-09-05): the third tier shipped in permission-levels.mjs and
  // brainpool.mjs, but THIS command's validator still hard-coded all|regular — so the only
  // way to put a being in the OS box was to hand-edit conversations.yaml, and the operator
  // asking for it by command got a usage line that denied the tier existed.
  it("/agents access_level sandbox e sets accessLevel: 'sandbox' — the third tier is reachable BY COMMAND, not only by hand-editing config", async () => {
    const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, sent, evicts, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents access_level sandbox e' });
    const being = getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e');
    expect(being.accessLevel).toBe('sandbox');
    expect(being.mode).toBe('on');                       // same field-only write as the other two tiers
    expect(being.threadId).toBe('thread-abc');
    expect(evicts).toHaveLength(1);                      // ...and the same warm-session eviction
    expect(sent[0].text).toMatch(/e access here → sandbox/);
    expect(sent[0].text).toMatch(/OS sandbox/);          // the tier's own blurb, not 'all'/'regular' text
    expect(sent[0].text).not.toMatch(/^usage:/);
  });

  it('/agents access_level SANDBOX e is case-insensitive on the value, exactly like the other two levels', async () => {
    const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents access_level SANDBOX e' });
    expect(getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e').accessLevel).toBe('sandbox');
    expect(sent[0].text).not.toMatch(/^usage:/);
  });

  // REPRODUCE-FIRST (2026-10-26, chatboxes): the fourth tier, reachable through the same validator.
  it("/agents access_level reader e sets accessLevel: 'reader' through the same validator and eviction", async () => {
    const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, sent, evicts, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents access_level reader e' });
    expect(getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e').accessLevel).toBe('reader');
    expect(evicts).toHaveLength(1);
    expect(sent[0].text).toMatch(/e access here → reader \(Read, Glob and Grep in its own folder only\)/);
  });

  it('AGENTS_USAGE names EVERY level — the usage line is built from ACCESS_LEVELS, so a fourth tier can never leave it stale', async () => {
    expect(AGENTS_USAGE).toMatch(/access_level <regular\|all\|sandbox\|reader>/);
    const state = seedAccessState('whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' });
    const { cmds, sent } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents', authorized: true });   // the operator's; anyone else's bare /agents is the public list
    expect(sent[0].text).toBe(AGENTS_USAGE);
    expect(sent[0].text).toMatch(/sandbox/);
  });
});

// ── THE SCOPE FIX (operator 2026-09-22, MEASURED LIVE) ─────────────────────────────────────
// `/agents access_level all e` was typed in the WhatsApp group "perrito traduciones"
// (whatsapp/FakeRoomId0000000002). It answered `✅ e (egpt) access here → all` and DID
// NOTHING. That group is a `wa-group` member of room/acim, and identity-scope.mjs exists to
// make exactly that mean ONE being: *"room/acim's E and the 'perrito traducciones' group's E
// are one being: one thread, one warm CLI, one queue, one access_level"* — the live warm log
// line read `warm: opened egpt:ccode:room:acim`. Every /agents verb, though, wrote and evicted
// against the RAW TYPED CHAT:
//   · patchBeing(surface, jid, …) filed the grant in the group's own `agents.egpt`, a record
//     the being never reads (it reads rooms.yaml's room/acim block), and
//   · evictWarm built `egpt:ccode:whatsapp:perrito traducciones-2608311934` by hand, which
//     matched no open entry — so the warm CLI that MUST close for a new access_level to take
//     effect stayed open with the old permissions baked into its spawn args.
// Both halves are now asked of the brain: `scopeOf` for the address (the SAME seam
// createTurns asks for the turn key) and `evict` for the warm entry (a lastKeyByConv lookup of
// the key that being+conversation actually ran, never a second derivation).
describe('/agents writes, evicts and REPORTS where the being actually lives (scope fix, operator 2026-09-22)', () => {
  const GROUP = 'FakeRoomId0000000002';
  const ACIM = Room.forChat('room', 'acim');

  // The live resolver's answer, faked at the brain's own seam: this ONE group is a `wa-group`
  // member of room/acim; every other conversation is its own scope (null — identity-scope.mjs's
  // own default, and the only answer an unscoped node can give).
  const joinedToAcim = (being, ev) => ((ev.surface === 'whatsapp' && ev.chatId === GROUP) ? { surface: 'room', chatId: 'acim' } : null);

  // E's REAL record is on the ROOM — thread, grant and identity stamp all live there. The group
  // carries a `mode` of its own, and only a mode: that is the one field brainpool's resolveConv
  // deliberately reads back at the ORIGIN ("MODE STAYS WITH THE CHAT, alone among the fields
  // read here"), so it is also the one field these verbs must keep writing to the typed chat.
  function seedJoined() {
    let state = ensureContact(emptyState(), 'room', 'acim', {}).state;
    state = ensureContact(state, 'whatsapp', GROUP, { pushedName: 'perrito traduciones', slugHint: 'perrito traduciones' }).state;
    state = patchContact(state, 'room', 'acim', {
      agents: { e: { mode: 'mention', threadId: 'thread-acim', threadCreatedAt: '2026-08-01T00:00:00Z', access_level: 'regular', identityInjectedAt: '2026-08-01T00:00:00Z' } },
    });
    return patchContact(state, 'whatsapp', GROUP, { agents: { e: { mode: 'on' } } });
  }

  // No real ~/.egpt-jsonl probe from any test here: moveCliStore stats the store dir, and an
  // absent one is simply "nothing to move" (its own contract).
  const noStore = { stat: async () => { throw new Error('ENOENT'); } };

  it("access_level: the level lands on ROOM/acim, the group's own record is NOT written, and the eviction is addressed at the room", async () => {
    const { cmds, sent, evicts, getState } = harness({ state: seedJoined(), scopeOf: joinedToAcim });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents access_level all e' });

    expect(getBeing(getState(), 'room', 'acim', 'e').accessLevel).toBe('all');
    // THE RECORD NOBODY READS IS NEVER WRITTEN: the group's block still holds its mode and
    // nothing else — no access_level was invented there.
    const onGroup = getBeing(getState(), 'whatsapp', GROUP, 'e');
    expect(onGroup.accessLevel).toBeNull();
    expect(onGroup.mode).toBe('on');
    // ...and the warm session was dropped through the BRAIN's seam, by the room's address —
    // the live key `egpt:ccode:room:acim` is looked up there, never rebuilt here.
    expect(evicts).toEqual([{ being: 'e', surface: 'room', chatId: 'acim' }]);
    // THE CONFIRMATION NAMES THE PLACE IT WROTE. "access here → all" about a write that landed
    // on room/acim is the same lie one layer up, and it is what let this go unnoticed live.
    expect(sent[0].text).toMatch(/e access on room\/acim → all/);
    expect(sent[0].text).not.toMatch(/access here/);
  });

  it("rethread: ROOM/acim's threadId is nulled and ROOM/acim's transcript is rolled — the group's block and transcript are untouched", async () => {
    const renames = [];
    const { cmds, sent, getState, logged } = harness({
      state: seedJoined(), scopeOf: joinedToAcim,
      io: {
        ...noStore,
        mkdir: async () => {},
        rename: async (from, to) => { renames.push([from, to]); },
        // Only the ROOM's transcript exists and only it is stamped — so a roll of the GROUP's
        // transcript could not even be mistaken for success here.
        readFile: async (p) => { if (p === ACIM.transcriptPath) return '---\nthread_id: thread-acim\n---\n\nhola\n'; throw new Error('ENOENT'); },
      },
    });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents rethread e' });

    expect(getBeing(getState(), 'room', 'acim', 'e').threadId).toBeNull();
    expect(getBeing(getState(), 'room', 'acim', 'e').accessLevel).toBe('regular');   // still narrow
    expect(getBeing(getState(), 'whatsapp', GROUP, 'e').mode).toBe('on');            // group block untouched
    expect(renames).toEqual([[ACIM.transcriptPath, expect.stringMatching(/[\\/]transcripts[\\/]transcript\.kg\.\d{10}\.md$/)]]);
    expect(sent[0].text).toMatch(/transcript\.kg\.md moved to transcripts\/transcript\.kg\.\d{10}\.md/);
    expect(sent[0].text).toMatch(/rethread on room\/acim/);
    // THE ACCUM BOUNDARY STAYS WITH THE TYPED CHAT, and on purpose: spine.mjs reads the accum
    // window out of `readTranscript(ev.chatId)`, the ORIGIN's transcript, so the withheld line
    // has to land where it is read.
    expect(logged.map((l) => l.ev.chatId)).toEqual([GROUP]);
  });

  it("reset: ROOM/acim's folder is archived and ROOM/acim's record wiped — the group's folder is never renamed", async () => {
    const renames = [];
    const { cmds, sent, getState } = harness({
      state: seedJoined(), scopeOf: joinedToAcim,
      io: { ...noStore, mkdir: async () => {}, rename: async (from, to) => { renames.push([from, to]); } },
    });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents reset e' });

    expect(renames).toHaveLength(1);
    expect(renames[0][0]).toBe(ACIM.baseDir());
    expect(renames[0][1].startsWith(join(EGPT_HOME, 'conversations', 'archive', 'acim-archived-'))).toBe(true);
    const onRoom = getBeing(getState(), 'room', 'acim', 'e');
    expect(onRoom.threadId).toBeNull();
    expect(onRoom.mode).toBeNull();
    expect(onRoom.accessLevel).toBe('regular');       // the durable grant is reapplied, at the ROOM
    expect(getBeing(getState(), 'whatsapp', GROUP, 'e').mode).toBe('on');   // the group is not a party to this
    expect(sent[0].text).toMatch(/acim reset on room\/acim/);
  });

  it("refresh: the identity re-feed is armed on ROOM/acim and directives/ are re-copied into the ROOM's folder", async () => {
    const { cmds, sent, files, getState } = harness({
      state: seedJoined(), scopeOf: joinedToAcim,
      io: { ...noStore, mkdir: async () => {} },
    });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents refresh e' });

    // ARMED = an EXPLICIT null identityInjectedAt, at the scope — the flag brainpool reads off
    // getBeing(state, scope.surface, scope.chatId, being).
    expect(getBeing(getState(), 'room', 'acim', 'e').identityRefreshArmed).toBe(true);
    expect(getBeing(getState(), 'whatsapp', GROUP, 'e').identityRefreshArmed).toBe(false);
    expect(Object.keys(files).length).toBeGreaterThan(0);
    expect(Object.keys(files).every((p) => p.startsWith(ACIM.directivesDir))).toBe(true);
    expect(sent[0].text).toMatch(/refresh on room\/acim/);
  });

  it('auto: mode is the ONE field that stays with the typed chat — it is written to the GROUP, never to room/acim', async () => {
    const { cmds, sent, getState } = harness({ state: seedJoined(), scopeOf: joinedToAcim });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents auto accum e' });

    expect(getBeing(getState(), 'whatsapp', GROUP, 'e').mode).toBe('accum');
    expect(getBeing(getState(), 'room', 'acim', 'e').mode).toBe('mention');   // the room's own mode is not touched
    expect(sent[0].text).toMatch(/e mode here → accum/);
  });

  it("status: the bare read REPORTS room/acim's record — the same lie in the other direction if it read the typed chat", async () => {
    const { cmds, sent } = harness({ state: seedJoined(), scopeOf: joinedToAcim });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents e' });

    const text = sent[0].text;
    expect(text).toMatch(/^surface: room$/m);
    expect(text).toMatch(/^slug: acim$/m);
    expect(text).toMatch(/^access_level: regular$/m);       // the room's grant, not 'unset'
    expect(text).toMatch(/^thread_id: thread-acim$/m);      // the room's thread, not 'not started'
    expect(text).not.toMatch(/^thread_id: not started$/m);
    // ...and `mode` alone is read back at the TYPED chat, matching resolveConv's own `b0`.
    expect(text).toMatch(/^mode: on$/m);
  });

  // ── THE REGRESSION LOCK ───────────────────────────────────────────────────────────────────
  // A conversation that is NOT invited anywhere resolves to itself, which is the only answer an
  // unscoped node can give. Every verb must then behave BYTE-IDENTICALLY to a run with no
  // scopeOf injected at all — same replies, same state, same eviction address.
  describe('a NON-invited chat (scope === the typed chat) is byte-identical to a node with no scope at all', () => {
    const OWN = '1234@s.whatsapp.net';
    function seedOwn() {
      const state = ensureContact(emptyState(), 'whatsapp', OWN, { pushedName: 'diego', slugHint: 'diego' }).state;
      return patchContact(state, 'whatsapp', OWN, {
        agents: { e: { mode: 'on', threadId: 'thread-own', access_level: 'regular', identityInjectedAt: '2026-08-01T00:00:00Z' } },
      });
    }

    for (const body of ['/agents access_level all e', '/agents rethread e', '/agents reset e', '/agents refresh e', '/agents auto accum e', '/agents e']) {
      it(`${body} — same reply, same state, same evictions with and without the scope seam`, async () => {
        const io = { ...noStore, mkdir: async () => {}, rename: async () => {}, readFile: async () => { throw new Error('ENOENT'); } };
        const withSeam = harness({ state: seedOwn(), scopeOf: joinedToAcim, io });
        const without = harness({ state: seedOwn(), io });
        await withSeam.cmds.run({ chatId: OWN, surface: 'whatsapp', body });
        await without.cmds.run({ chatId: OWN, surface: 'whatsapp', body });

        expect(withSeam.sent).toEqual(without.sent);
        expect(withSeam.evicts).toEqual(without.evicts);
        expect(JSON.stringify(withSeam.getState())).toBe(JSON.stringify(without.getState()));
        expect(withSeam.sent[0].text).not.toMatch(/room\/acim/);
      });
    }
  });

  // A node-wide `agents.<being>.scope:` PIN is declared per BEING (identity-scope.mjs's first
  // rule), so `all` can straddle two conversations. The three FOLDER verbs act on ONE folder —
  // they archive it, roll its transcript.md, move CLI stores into its transcripts/ — so a split
  // is refused BY NAME before a single write or roll, rather than half-done across two.
  it('a verb that acts on a FOLDER refuses a `force all` whose beings live in different conversations — nothing is written, nothing is rolled', async () => {
    let state = seedJoined();
    state = patchContact(state, 'whatsapp', GROUP, { agents: { e: { mode: 'on' }, wren: { mode: 'on' } } });
    const renames = [];
    const { cmds, sent, writes } = harness({
      config: { agents: { e: {}, wren: {} } },
      state,
      io: { ...noStore, mkdir: async () => {}, rename: async (f, t) => { renames.push([f, t]); } },
      // e joins room/acim from this group; wren is PINNED node-wide to room/wren.
      scopeOf: (being, ev) => (being === 'wren' ? { surface: 'room', chatId: 'wren', pinned: true }
        : ((ev.surface === 'whatsapp' && ev.chatId === GROUP) ? { surface: 'room', chatId: 'acim' } : null)),
    });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents reset force all' });

    expect(sent[0].text).toMatch(/e lives in room\/acim/);
    expect(sent[0].text).toMatch(/wren lives in room\/wren/);
    expect(sent[0].text).toMatch(/name them one at a time/);
    expect(renames).toEqual([]);
    expect(writes).toEqual([]);
  });

  // ...while the per-BEING field write has no such problem: access_level is filed on each
  // being's own scope and each is evicted at its own address.
  it("access_level DOES cover a split `force all` — each being's grant lands on its own scope, each eviction at its own address", async () => {
    let state = seedJoined();
    state = ensureContact(state, 'room', 'wren', {}).state;
    state = patchContact(state, 'whatsapp', GROUP, { agents: { e: { mode: 'on' }, wren: { mode: 'on' } } });
    const { cmds, sent, evicts, getState } = harness({
      config: { agents: { e: {}, wren: {} } },
      state,
      scopeOf: (being, ev) => (being === 'wren' ? { surface: 'room', chatId: 'wren', pinned: true }
        : ((ev.surface === 'whatsapp' && ev.chatId === GROUP) ? { surface: 'room', chatId: 'acim' } : null)),
    });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents access_level all force all' });

    expect(getBeing(getState(), 'room', 'acim', 'e').accessLevel).toBe('all');
    expect(getBeing(getState(), 'room', 'wren', 'wren').accessLevel).toBe('all');
    expect(getBeing(getState(), 'whatsapp', GROUP, 'e').accessLevel).toBeNull();
    expect(getBeing(getState(), 'whatsapp', GROUP, 'wren').accessLevel).toBeNull();
    expect(evicts).toEqual([{ being: 'e', surface: 'room', chatId: 'acim' }, { being: 'wren', surface: 'room', chatId: 'wren' }]);
    // BOTH places are named, because both were written — the reply never claims one address for two.
    expect(sent[0].text).toMatch(/on room\/acim, room\/wren/);
  });
});

// /agents bare-target default honoring a joined /rooms (operator 2026-08-16 fix): /rooms join
// already made the joined room the natural default target for roomLeave's own bare form, but
// /agents's own bare-target resolution never read currentRoom at all — an operator who joined
// a room and then ran a bare /agents (no explicit `=<slug>`) silently kept writing to their
// own native chat instead of the room. The fix reuses the SAME resolveTarget the explicit
// `=<slug>` branch already used (see the resolution block at the top of agentsCmd).
describe('/agents bare-target default honors a joined /rooms (operator 2026-08-16 fix)', () => {
  it("/rooms join <slug> then a BARE /agents ... access_level writes to the JOINED ROOM, not the caller's own chat", async () => {
    const state = ensureContact(emptyState(), 'room', 'acim', {}).state;
    const { cmds, getState } = harness({ state });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/rooms join acim' });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents access_level all e' });
    expect(getBeing(getState(), 'room', 'acim', 'e').accessLevel).toBe('all');
    expect(getBeing(getState(), 'whatsapp', '!self', 'e')).toBe(null);
  });

  it("regression: no room joined — bare /agents still targets the caller's own native chat (unchanged)", async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '1234@s.whatsapp.net', { pushedName: 'diego', slugHint: 'diego' }).state;
    const { cmds, getState } = harness({ state });
    await cmds.run({ chatId: '1234@s.whatsapp.net', surface: 'whatsapp', body: '/agents access_level all e' });
    expect(getBeing(getState(), 'whatsapp', '1234@s.whatsapp.net', 'e').accessLevel).toBe('all');
  });

  it('regression: a room IS joined, but an explicit /agents=<slug> wins — the joined-room default does not leak into the explicit branch', async () => {
    let state = ensureContact(emptyState(), 'room', 'acim', {}).state;
    state = ensureContact(state, 'whatsapp', '!other:beeper.local', { pushedName: 'Other', slugHint: 'other' }).state;
    const { cmds, getState } = harness({ state });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/rooms join acim' });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents=other access_level all e' });
    expect(getBeing(getState(), 'whatsapp', '!other:beeper.local', 'e').accessLevel).toBe('all');
    expect(getBeing(getState(), 'room', 'acim', 'e').accessLevel).toBeNull();
  });
});

// onRoomChange — the hook boot.mjs uses to keep the shell status line live (operator
// 2026-08-16). REPRODUCE-FIRST: before this seam existed, roomJoin/roomLeave/roomDelete only
// ever mutated the in-memory currentRoom map and replied with text — nothing observable told
// a caller the room actually changed, so boot had no way to recompute+push a header. These
// assert the hook fires with the right (surface, slug|null) at every currentRoom mutation site.
describe('onRoomChange — fires at every currentRoom mutation site (roomJoin/roomLeave/roomDelete)', () => {
  it('/rooms join <slug> fires onRoomChange(surface, slug)', async () => {
    const { cmds, roomChanges } = harness();
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms join acim' });
    expect(roomChanges).toEqual([{ surface: 'shell', slug: 'acim' }]);
  });

  it('/rooms leave <slug> (room IS current) fires onRoomChange(surface, null)', async () => {
    const { cmds, roomChanges } = harness();
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms join acim' });
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms leave acim' });
    expect(roomChanges).toEqual([{ surface: 'shell', slug: 'acim' }, { surface: 'shell', slug: null }]);
  });

  it('/rooms leave <slug> when NOT current does NOT fire onRoomChange (nothing changed)', async () => {
    const { cmds, roomChanges } = harness();
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms leave acim' });
    expect(roomChanges).toEqual([]);
  });

  it('bare /rooms leave (current room implied) fires onRoomChange(surface, null)', async () => {
    const { cmds, roomChanges } = harness();
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms join acim' });
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms leave' });
    expect(roomChanges).toEqual([{ surface: 'shell', slug: 'acim' }, { surface: 'shell', slug: null }]);
  });

  it('a non-shell surface joining/leaving still fires onRoomChange — boot.mjs is what filters to shell, not this seam', async () => {
    const { cmds, roomChanges } = harness();
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/rooms join acim' });
    expect(roomChanges).toEqual([{ surface: 'whatsapp', slug: 'acim' }]);
  });

  it('/rooms delete force on a JOINED room clears currentRoom AND fires onRoomChange(surface, null) too', async () => {
    const room = Room.forChat('room', 'acim');
    const { cmds, roomChanges, sent } = harness({
      config: { whatsapp: { chat_id: '!self' } },
      io: {
        stat: async (p) => { if (p === room.baseDir()) return {}; throw new Error('ENOENT'); },
        readdir: async () => { throw new Error('ENOENT'); },
        rm: async () => {},
      },
    });
    await cmds.run({ chatId: 'main', surface: 'shell', body: '/rooms join acim' });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/rooms delete force acim' });
    expect(sent[sent.length - 1].text).toMatch(/room acim deleted/);
    expect(roomChanges).toEqual([{ surface: 'shell', slug: 'acim' }, { surface: 'shell', slug: null }]);
  });
});

// resolveTarget cross-surface fallback (operator 2026-07-05 live bug): from the whatsapp
// Self DM, "/agents auto on e miss" reported "no chat matches" even though a telegram chat
// "Miss Xena" was registered — resolveTarget only ever searched the command's own
// surface. Own-surface hits still win with no ambiguity check against other surfaces;
// only a ZERO own-surface hit falls through to every other surface registered in state.contacts.
describe('/agents=<slug> …: cross-surface resolution', () => {
  it('a TELEGRAM chat targeted by name from the whatsapp Self DM resolves + patches the TELEGRAM entry', async () => {
    const state = ensureContact(emptyState(), 'telegram', '!miss:something', { pushedName: 'Miss Xena', slugHint: 'miss-xena' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents=miss auto on e', chatId: '!self', surface: 'whatsapp' });
    expect(getBeing(getState(), 'telegram', '!miss:something', 'e').mode).toBe('on');   // the TELEGRAM entry
    expect(getBeing(getState(), 'whatsapp', '!miss:something', 'e')).toBe(null);         // whatsapp has no such being
    expect(sent[0].text).toMatch(/Miss Xena.*→ on/);
  });

  it('a same-surface hit wins silently even when another surface ALSO matches the term', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '!miss-wa:beeper.local', { pushedName: 'Miss Wa', slugHint: 'miss-wa' }).state;
    state = ensureContact(state, 'telegram', '!miss-tg:something', { pushedName: 'Miss Tg', slugHint: 'miss-tg' }).state;
    const { cmds, sent, getState } = harness({ state });
    await cmds.run({ body: '/agents=miss auto on e', chatId: '!self', surface: 'whatsapp' });
    expect(getBeing(getState(), 'whatsapp', '!miss-wa:beeper.local', 'e').mode).toBe('on');   // the OWN-surface hit
    expect(getBeing(getState(), 'telegram', '!miss-tg:something', 'e').mode).toBe(null);       // telegram untouched, no ambiguity check
    expect(sent[0].text).not.toMatch(/be more specific/);
  });

  it('cross-surface ambiguity (own surface 0 hits, two OTHER surfaces match) lists each hit with its surface', async () => {
    let state = ensureContact(emptyState(), 'telegram', '!miss-tg:something', { pushedName: 'Miss Tg', slugHint: 'miss-tg' }).state;
    state = ensureContact(state, 'signal', '!miss-sig:something', { pushedName: 'Miss Sig', slugHint: 'miss-sig' }).state;
    const { cmds, sent, writes } = harness({ state });
    await cmds.run({ body: '/agents=miss auto on e', chatId: '!self', surface: 'whatsapp' });
    expect(sent[0].text).toMatch(/matches 2/);
    expect(sent[0].text).toMatch(/Miss Tg \(telegram\)/);
    expect(sent[0].text).toMatch(/Miss Sig \(signal\)/);
    expect(sent[0].text).toMatch(/be more specific/);
    expect(writes).toHaveLength(0);
  });
});

describe('/status <target>: cross-surface resolution', () => {
  it('/status <cross-surface target> reports the TELEGRAM conversation, not the whatsapp origin', async () => {
    const state = ensureContact(emptyState(), 'telegram', '!miss:something', { pushedName: 'Miss Xena', slugHint: 'miss-xena' }).state;
    // io.readFile always misses (no transcript/heartbeats fixtures) — every such probe
    // degrades independently (matches the /status <target> degrade tests); this test
    // only cares that the reported conversation is the resolved TARGET surface.
    const { cmds, sent } = harness({ state, io: { readFile: async () => { throw new Error('ENOENT'); } } });
    await cmds.run({ body: '/status miss', chatId: '!self', surface: 'whatsapp' });
    const { text } = sent[0];
    expect(text).toMatch(/name: Miss Xena/);
    expect(text).toMatch(/surface: telegram/);       // the resolved TARGET surface, not whatsapp
    expect(text).toMatch(/slug: Miss Xena/);
  });
});

describe('loop intercept', () => {
  it('a command is handled, NOT routed to the brain (and is logged)', async () => {
    let cb = null;
    const brain = { calls: [], async turn(b, e) { this.calls.push(e); return { text: 'x' }; } };
    const exits = [];
    const cmds = createCommands({ getConfig: () => ({ ...AGENTS, whatsapp: { chat_id: '!self' } }), send: async () => {}, exit: (c) => exits.push(c) });
    const transcript = { entries: [], log(ev) { this.entries.push(ev); } };
    const spine = createSpine({
      bridge: { onMessage(fn) { cb = fn; }, send() {}, stop() {} },
      brain, commands: cmds,
      identity: { build: (m) => ({ ...m }) },
      router: { resolve: () => 'e' },
      gating: { decide: async () => ({ mode: 'on', receives: true, mayReply: true }), surfaces: () => true },
      sender: { open: () => ({ update() {}, async finish() {} }) },
      transcript, heartbeats: { runDue() {} },
    });
    spine.start();
    await cb({ body: '/e restart', chatId: '!self' });
    expect(brain.calls).toHaveLength(0);   // intercepted — not the persona
    expect(exits).toEqual([43]);
    expect(transcript.entries).toHaveLength(1);
  });
});

// ── THE ARGUMENT IS A HANDLE, NOT A RECORD KEY (operator 2026-09-17: "for rethread the
// handles work to identify agent, so e and egpt are the same") ───────────────────────────
// agentsCmd did `handles = [handleArg]`, so the operator's word BECAME the being key every verb
// writes. On kg — E is KEYED `egpt` and declares `handles: [e, egpt, ekg, egptkg]` — `/agents
// rethread e` cleared threadId on a record named `e` that patchBeing invented on the spot, rolled
// the chat's transcript.md into transcripts/ and answered ✅, while E kept its thread: the chat
// lost its transcript and gained nothing. The fingerprint was live in kg's config/rooms.yaml, a
// stray `e:` block under room/lobby.agents holding only `threadId: null` (removed by
// migrations/0010-stray-handle-records.mjs).
//
// EVERY `e` case below FAILED before the fix, each the same way: `egpt` untouched, an `e` record
// created. Resolution rides THE wake vocabulary (router.mjs addressed/wakeTokens) — the same scan
// a typed @mention goes through — so /agents can never name a being the message router would not.
describe('/agents <verb> <handle> — the HANDLE names the being, the KEY is what gets written', () => {
  const SURFACE = 'whatsapp', JID = '1234@s.whatsapp.net', CTX = { pushedName: 'diego', slugHint: 'diego' };
  // kg's own shape. defaultKey stays createCommands' 'e' and is DELIBERATELY not egpt's key —
  // that is precisely the situation in which `e` used to become a record of its own.
  const KG = { agents: {
    egpt: { handles: ['e', 'egpt', 'ekg', 'egptkg'], configuration: 'mytype' },
    wren: { handles: ['w', 'wren'] },
  } };
  const seed = (extra = {}) => patchContact(
    ensureContact(emptyState(), SURFACE, JID, CTX).state, SURFACE, JID,
    { agents: { egpt: { mode: 'mention', threadId: 'thread-abc', threadCreatedAt: '2026-08-01T00:00:00Z', identityInjectedAt: '2026-08-01T00:00:00Z', access_level: 'all' }, ...extra } },
  );
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const fakeIo = (renames) => ({
    readFile: async () => { throw enoent(); },
    writeFile: async () => {},
    rename: async (from, to) => { renames?.push([from, to]); },
    mkdir: async () => {},
  });
  const run = async (body, { state = seed(), config = KG, renames } = {}) => {
    const h = harness({ state, config, io: fakeIo(renames) });
    await h.cmds.run({ chatId: JID, surface: SURFACE, body });
    return h;
  };
  // THE fingerprint: a being record keyed by the HANDLE the operator typed. Its absence is what
  // every case below is really about.
  const strayRecord = (st) => getContact(st, SURFACE, JID)?.entry?.agents?.e;

  it('/agents rethread e clears E\'s OWN thread — no `e` record is invented (THE reproduce)', async () => {
    const { sent, getState } = await run('/agents rethread e');
    expect(getBeing(getState(), SURFACE, JID, 'egpt').threadId).toBeNull();
    expect(strayRecord(getState())).toBeUndefined();
    expect(sent.at(-1).text).toMatch(/e \(egpt\) rethread/);              // typed AND key, because they differ
  });

  it('/agents refresh e arms E\'s OWN re-feed — egpt.identityInjectedAt cleared, thread kept, no `e` record', async () => {
    const { getState } = await run('/agents refresh e');
    const entry = getContact(getState(), SURFACE, JID).entry;
    expect(entry.agents.egpt.identityInjectedAt).toBeNull();
    expect(entry.agents.egpt.threadId).toBe('thread-abc');
    expect(strayRecord(getState())).toBeUndefined();
  });

  it('/agents reset e wipes E\'s OWN registry block — no `e` record', async () => {
    const { getState } = await run('/agents reset e');
    const e = getBeing(getState(), SURFACE, JID, 'egpt');
    expect(e.mode).toBeNull();                 // wiped
    expect(e.threadId).toBeNull();             // wiped
    expect(e.accessLevel).toBe('all');         // the durable grant survives (operator 2026-08-17)
    expect(strayRecord(getState())).toBeUndefined();
  });

  it('/agents auto on e sets E\'s OWN mode — no `e` record', async () => {
    const { getState } = await run('/agents auto on e');
    expect(getBeing(getState(), SURFACE, JID, 'egpt').mode).toBe('on');
    expect(strayRecord(getState())).toBeUndefined();
  });

  it('/agents access_level regular e points E\'s OWN grant — no `e` record', async () => {
    const { getState } = await run('/agents access_level regular e');
    expect(getBeing(getState(), SURFACE, JID, 'egpt').accessLevel).toBe('regular');
    expect(strayRecord(getState())).toBeUndefined();
  });

  it('/agents e (status) shows E, keyed egpt, headed by the word the operator typed', async () => {
    const { sent } = await run('/agents e');
    expect(sent[0].text).toMatch(/^e \(egpt\)\n```yaml\n/);
    expect(sent[0].text).toMatch(/being: egpt/);
    expect(sent[0].text).toMatch(/thread_id: thread-abc/);
  });

  // The WHOLE declared list, plus the key, plus case — one scan, exactly like an @mention.
  for (const token of ['e', 'egpt', 'ekg', 'egptkg', 'EKG', 'Egpt']) {
    it(`/agents rethread ${token} reaches egpt`, async () => {
      const { getState } = await run(`/agents rethread ${token}`);
      expect(getBeing(getState(), SURFACE, JID, 'egpt').threadId).toBeNull();
      expect(strayRecord(getState())).toBeUndefined();
    });
  }

  // A handle NOBODY claims: no chat reply (operator 2026-10-11), and — the property that
  // actually cost a transcript — nothing written and nothing rolled.
  it('/agents rethread zzz is silent; nothing is written, nothing is rolled', async () => {
    const renames = [];
    const { sent, writes, getState } = await run('/agents rethread zzz', { renames });
    expect(sent).toEqual([]);
    expect(writes).toHaveLength(0);
    expect(renames).toEqual([]);
    expect(getBeing(getState(), SURFACE, JID, 'egpt').threadId).toBe('thread-abc');   // E untouched
    expect(getContact(getState(), SURFACE, JID)?.entry?.agents?.zzz).toBeUndefined();
  });

  // THE OTHER NODE'S BEING, live 2026-09-17: `/agents rethread egpt` was answered TWICE, once per
  // node, because both key their persona `egpt` — kg's answers to `e`, do's to `d`/`don`. A word
  // that is a KEY here but not a handle here is that other node's business: this node does nothing
  // and says nothing, rather than acting on a different being and talking over the node that did.
  it('a word that is a KEY here but not a handle here: silent, nothing written', async () => {
    const config = { agents: { egpt: { handles: ['d', 'don'], default: true }, wren: { handles: ['w', 'wren'] } } };
    const { sent, writes, getState } = await run('/agents rethread egpt', { config });
    expect(sent).toEqual([]);
    expect(writes).toHaveLength(0);
    expect(getBeing(getState(), SURFACE, JID, 'egpt').threadId).toBe('thread-abc');
  });

  // A being with per-conversation residency but no config.yaml entry is still a real record
  // (the case agentsBeingBlock exempts) — the wake vocabulary does not know it, residency does.
  it('a RESIDENT being with no config.yaml entry is still addressable by its record key', async () => {
    const { getState } = await run('/agents rethread carol', { state: seed({ carol: { threadId: 'carol-t' } }) });
    expect(getBeing(getState(), SURFACE, JID, 'carol').threadId).toBeNull();
  });

  // REGRESSION LOCK: `all` never went through a handle at all, and still doesn't.
  it('/agents rethread force all still covers every resident being, keys unchanged', async () => {
    const { sent, getState } = await run('/agents rethread force all', { state: seed({ wren: { threadId: 'wren-t' } }) });
    expect(getBeing(getState(), SURFACE, JID, 'egpt').threadId).toBeNull();
    expect(getBeing(getState(), SURFACE, JID, 'wren').threadId).toBeNull();
    expect(sent.at(-1).text).toMatch(/egpt, wren rethread/);              // keys, no "(…)" qualifier
  });

  // AMBIGUITY is decided the way the ROUTER decides it — first agent in map order wins the shared
  // token (`byToken` in router.mjs's addressed) — and this asserts the two AGREE rather than
  // restating the rule: /agents must write to whichever being that same @token would have woken.
  it('two agents claiming one token: /agents writes to the being the ROUTER picks for it', async () => {
    const config = { agents: { alpha: { handles: ['x', 'alpha'] }, beta: { handles: ['x', 'beta'] } } };
    const state = patchContact(
      ensureContact(emptyState(), SURFACE, JID, CTX).state, SURFACE, JID,
      { agents: { alpha: { threadId: 'a-t' }, beta: { threadId: 'b-t' } } },
    );
    const routerPick = addressed('x', config.agents, { addressWithoutAt: true })[0].name;
    const { getState } = await run('/agents rethread x', { state, config });
    expect(getBeing(getState(), SURFACE, JID, routerPick).threadId).toBeNull();
    expect(getBeing(getState(), SURFACE, JID, routerPick === 'alpha' ? 'beta' : 'alpha').threadId).not.toBeNull();
  });
});

// ── RESIDENT-ONLY ANSWERS, `all` REFUSED UNLESS `force all` (operator ruling 2026-10-11: "if agent
// doesn't reside on a node, it says nothing. refuses "all". unless "force all"") ───────────────────
// Live, in a shared chat: do posted `/agents: no being here answers to "e"` while kg applied it; and
// `/agents mode accum all` changed every kg being at once (egpt, codex, ken, eplus, pi).
describe('/agents across two nodes — only the host answers; `all` refused, `force all` per node', () => {
  const SURFACE = 'whatsapp', CHAT = 'FakeRoomId0000000022', CTX = { pushedName: 'SPOILER ALERT', slugHint: 'spoiler' };
  const KG_BEINGS = ['egpt', 'codex', 'ken', 'eplus', 'pi'];
  const DO_BEINGS = ['egpt', 'dren'];
  const KG_CFG = { node_name: 'kg', node_role: 'primary', agents: {
    egpt: { default: true, handles: ['e', 'egpt', 'ekg', 'egptkg'] }, codex: { handles: ['c', 'codex'] },
    ken: { handles: ['k', 'ken'] }, eplus: { handles: ['eplus'] }, pi: { handles: ['pi'] },
  } };
  const DO_CFG = { node_name: 'do', node_role: 'secondary', agents: {
    egpt: { default: true, handles: ['d', 'don', 'egptdo'] }, dren: { handles: ['dren'] },
  } };
  const seed = (beings) => patchContact(ensureContact(emptyState(), SURFACE, CHAT, CTX).state, SURFACE, CHAT,
    { agents: Object.fromEntries(beings.map((b) => [b, { mode: 'mention', threadId: `thr-${b}` }])) });
  const node = (config, beings) => {
    let st = seed(beings);
    const sent = [], writes = [], logs = [], audit = [];
    const cmds = createCommands({
      getConfig: () => config, defaultKey: 'egpt',
      send: async (chatId, text) => sent.push({ chatId, text }),
      loadState: async () => st, writeState: async (s) => { writes.push(s); st = s; },
      logToGroup: async (text) => { audit.push(text); return true; },
      onLog: (m) => logs.push(m),
    });
    return { cmds, sent, writes, logs, audit, getState: () => st };
  };
  const both = async (body) => {
    const kg = node(KG_CFG, KG_BEINGS), dn = node(DO_CFG, DO_BEINGS);
    // Both nodes hear the line; each runs it only when the handle names one of its beings (commandOf).
    for (const n of [kg, dn]) {
      const cmd = n.cmds.commandOf({ chatId: CHAT, surface: SURFACE, body, authorized: true });
      if (cmd && await n.cmds.isCommand(cmd)) await n.cmds.run(cmd);
    }
    return { kg, dn };
  };
  const modes = (n) => Object.fromEntries(Object.entries(getContact(n.getState(), SURFACE, CHAT).entry.agents).map(([b, v]) => [b, v.mode]));

  it('`/e agents mode accum e`: kg applies it to egpt; do posts NOTHING and writes nothing (THE reproduce)', async () => {
    const { kg, dn } = await both('/e agents mode accum e');
    expect(kg.sent.map((s) => s.text)).toEqual(['✅ e (egpt) mode here → accum']);
    expect(modes(kg).egpt).toBe('accum');
    expect(dn.sent).toEqual([]);
    expect(dn.writes).toHaveLength(0);
    expect(dn.audit).toEqual([]);   // another node's command: do never runs it
  });

  it('a name nobody hosts: no chat reply on either node, nothing written', async () => {
    const { kg, dn } = await both('/e agents rethread zzz');
    for (const n of [kg, dn]) { expect(n.sent).toEqual([]); expect(n.writes).toHaveLength(0); }
  });

  // Operator 2026-10-17: the silence becomes one logging-group line on the node that does not host it.
  it('the handle\'s node logs ONE line "no <agent> in node <node>" for a target it does not host', async () => {
    const { kg, dn } = await both('/e agents mode accum don');
    expect(kg.audit).toEqual([`/agents in ${CHAT} by someone → no don in node kg`]);
    expect(kg.sent).toEqual([]);
    expect(dn.audit).toEqual([]);
    const host = await both('/e agents mode accum e');
    expect(host.kg.audit).toEqual([`/agents in ${CHAT} by someone`]);
    expect(host.kg.sent.map((s) => s.text)).toEqual(['✅ e (egpt) mode here → accum']);
  });

  it('a name nobody hosts: only the handle\'s node logs its line', async () => {
    const onKg = await both('/e agents rethread zzz');
    expect(onKg.kg.audit).toEqual([`/agents in ${CHAT} by someone → no zzz in node kg`]);
    expect(onKg.dn.audit).toEqual([]);
    const onDo = await both('/d agents rethread zzz');
    expect(onDo.dn.audit).toEqual([`/agents in ${CHAT} by someone → no zzz in node do`]);
    expect(onDo.kg.audit).toEqual([]);
  });

  it('`/e agents mode accum all`: ONE refusal, from the handle\'s node, naming `force all`; nothing changes anywhere', async () => {
    const { kg, dn } = await both('/e agents mode accum all');
    expect(kg.sent).toHaveLength(1);
    expect(kg.sent[0].text).toMatch(/`\/e agents mode accum force all`/);
    expect(kg.sent[0].text).toMatch(/Nothing was changed/);
    expect(dn.sent).toEqual([]);
    for (const n of [kg, dn]) expect(n.writes).toHaveLength(0);
    const onDo = await both('/d agents mode accum all');   // the secondary refuses too when it is named
    expect(onDo.dn.sent).toHaveLength(1);
    expect(onDo.kg.sent).toEqual([]);
  });

  it('every verb and the bare status form refuse `all` the same way (case-insensitive)', async () => {
    for (const body of ['/e agents all', '/e agents rethread all', '/e agents reset ALL', '/e agents refresh all', '/e agents access_level regular all']) {
      const { kg, dn } = await both(body);
      expect(kg.sent, body).toHaveLength(1);
      expect(kg.sent[0].text, body).toMatch(/force all/);
      expect(dn.sent, body).toEqual([]);
      for (const n of [kg, dn]) expect(n.writes, body).toHaveLength(0);
    }
  });

  it('`force all`: the handle\'s node changes ONLY its own residents and reports only those', async () => {
    const onKg = await both('/e agents mode accum force all');
    expect(modes(onKg.kg)).toEqual(Object.fromEntries(KG_BEINGS.map((b) => [b, 'accum'])));
    expect(modes(onKg.dn)).toEqual(Object.fromEntries(DO_BEINGS.map((b) => [b, 'mention'])));
    expect(onKg.kg.sent.map((s) => s.text)).toEqual(['✅ egpt, codex, ken, eplus, pi mode here → accum']);
    const onDo = await both('/d agents mode accum force all');
    expect(modes(onDo.dn)).toEqual(Object.fromEntries(DO_BEINGS.map((b) => [b, 'accum'])));
    expect(onDo.dn.sent.map((s) => s.text)).toEqual(['✅ egpt, dren mode here → accum']);
    expect(onDo.kg.sent).toEqual([]);
  });

  it('`force all` on a node with no resident beings in the chat says nothing', async () => {
    const n = node(DO_CFG, []);
    await n.cmds.run({ chatId: CHAT, surface: SURFACE, body: '/agents mode accum force all', authorized: true });
    expect(n.sent).toEqual([]);
    expect(n.writes).toHaveLength(0);
  });

  // A verb with no target acts on the being the command was typed to (operator 2026-10-19).
  it('`/e agents mode accum` (no target) sets E\'s mode on kg; do changes nothing', async () => {
    const { kg, dn } = await both('/e agents mode accum');
    expect(kg.sent.map((s) => s.text)).toEqual(['✅ e (egpt) mode here → accum']);
    expect(modes(kg).egpt).toBe('accum');
    expect(modes(kg).codex).toBe('mention');
    expect(dn.writes).toHaveLength(0);
    expect(dn.sent).toEqual([]);
  });

  it('the dispatcher with no target and no handle (the console\'s bare line) still answers usage', async () => {
    const n = node(KG_CFG, KG_BEINGS);
    await n.cmds.run({ chatId: CHAT, surface: SURFACE, body: '/agents mode accum', authorized: true });
    expect(n.writes).toHaveLength(0);
    expect(n.sent.map((s) => s.text)).toEqual([AGENTS_USAGE]);
  });

  it('a lone node (node_role unset) answers its own beings and refuses `all` itself', async () => {
    const { node_role, ...lone } = KG_CFG;
    const n = node(lone, KG_BEINGS);
    await n.cmds.run({ chatId: CHAT, surface: SURFACE, body: '/agents mode accum all', authorized: true });
    expect(n.sent).toHaveLength(1);
    expect(n.sent[0].text).toMatch(/force all/);
    expect(n.writes).toHaveLength(0);
    await n.cmds.run({ chatId: CHAT, surface: SURFACE, body: '/agents mode accum e', authorized: true });
    expect(n.sent.at(-1).text).toBe('✅ e (egpt) mode here → accum');
  });
});

// The re-point WIZARD that used to arm on bare `/e`/`/e <fragment>` was retired (operator
// 2026-08-14, phase 1): there was no more per-conversation freeze for it to configure —
// engine/model/effort/tools always resolve fresh from config.yaml every turn (brainpool.mjs's
// resolveDefaultBrainDef). The ENTIRE /e/egpt command family was retired next (operator
// 2026-08-15, phase 2) and replaced with /agents, which reaches any resident being in any
// conversation instead of only defaultKey. `/e`/`/egpt` now carry no special meaning at all —
// every form falls straight through to the generic unrecognized-command catch-all, exactly
// like any other unwired token.
describe('/agents <handle>|all — bare status view, usage, and /e/egpt retirement', () => {
  const contact = () => ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;

  it('/agents (bare, no handle) replies with usage — nothing written', async () => {
    const { cmds, sent, writes } = harness({ state: contact() });
    const ev = { chatId: '!room', surface: 'whatsapp', authorized: true };
    await cmds.run({ ...ev, body: '/agents' });
    expect(sent[0].text).toBe(AGENTS_USAGE);            // verb-first since 2026-08-28
    expect(sent[0].text).toMatch(/^usage: \/<handle> agents \[<verb>\] \[<value>\] \[<handle>/);   // ...verb slot first, target after
    expect(writes).toHaveLength(0);
    // a plain follow-up message is NOT claimed as a command (nothing was armed)
    expect(await cmds.isCommand({ chatId: '!room', surface: 'whatsapp', body: '1', authorized: true })).toBe(false);
  });

  it('/agents <handle> <unknown-subcommand> gets a usage-shaped reply, not a fallthrough', async () => {
    const { cmds, sent } = harness({ state: contact() });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e frobnicate' });
    // The trailing slot after a bare handle is the CONVERSATION now (`/agents e spoiler`),
    // so an unrecognised token is reported as an unresolvable chat rather than a bad verb.
    // The property this test actually guards is unchanged: /agents ANSWERS, never falls through.
    expect(sent[0].text).toMatch(/no chat matches "frobnicate"/);
    expect(sent[0].text).not.toMatch(/recognized/);
  });

  it('/agents e (bare handle) returns a fenced-yaml status block, not a wizard', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent } = harness({ state });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e' });
    expect(sent[0].text).toMatch(/^```yaml\n/);
    expect(sent[0].text).toMatch(/being: e/);
    expect(sent[0].text).toMatch(/```$/);
  });

  // The LIVENESS proof: /agents' status view resolves resolveBeingDef fresh on EVERY call
  // (no per-conversation freeze, no caching anywhere in the chain) — changing what a fake
  // brains registry resolves between two calls, with NOTHING evicted/reset in between,
  // changes the SECOND call's reported tools. A stale/frozen preview could not do this.
  it("/agents e status is LIVE-resolved — editing config between two calls changes the second call's tools, with nothing evicted in between", async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    let toolSet = ['Read'];
    const brains = { resolve: (name) => ({ name, type: 'ccode', allowed_tools: toolSet }) };
    const config = { agents: { e: { configuration: 'mytype' } } };
    const { cmds, sent } = harness({ state, config, brains });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e' });
    expect(sent[0].text).toMatch(/allowed_tools: \[Read\]/);
    toolSet = ['Read', 'Write', 'Bash'];   // simulates a config edit between two calls
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e' });
    expect(sent[1].text).toMatch(/allowed_tools: \[Read, Write, Bash\]/);
  });

  it('/agents force all (bare) returns ONE fenced-yaml block per resident being, in residence order (no default being first)', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    state = patchContact(state, 'whatsapp', '!room', { agents: { wren: { mode: 'mention' }, e: { mode: 'on' } } });
    const { cmds, sent } = harness({ state });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents force all' });
    expect(sent[0].text).toMatch(/being: wren[\s\S]*\n---\n[\s\S]*being: e\n/);
  });

  // A node with no residents here says nothing (operator 2026-10-11) — never an empty fenced block.
  it('/agents force all (bare) with no resident beings is silent, rather than an empty fenced block', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent } = harness({ state });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents force all' });
    expect(sent).toEqual([]);
  });

  // operator 2026-08-29: dolly answered "/agents wren" with a plausible-looking status block
  // even though wren exists nowhere in dolly's config — every node parses every command it
  // hears, regardless of which node the named being actually lives on, and resolveBeingDef's
  // OWN fallback ("no agent entry -> a bare def, keeps it runnable") let that fallback dress
  // itself up as a real status. Neither configured (no config.agents entry) nor resident (no
  // per-conversation being block) -> nothing is fabricated, and (operator 2026-10-11) nothing is said.
  //
  // The refusal MOVED (2026-09-17, the handle->key resolution): it used to be rendered by
  // agentsBeingBlock as a fenced `being: wren / not configured on this node` — status-only, so
  // `/agents rethread wren` still wrote a record for it. It is now agentsCmd's ONE refusal, ahead
  // of every verb, and it lists what the operator could have typed. The property this test
  // guards is unchanged: wren is named, and no status is fabricated for it.
  it('/agents <unconfigured handle> is silent rather than fabricating a status for a being not on this node', async () => {
    const state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    const { cmds, sent } = harness({ state });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents wren' });
    expect(sent).toEqual([]);
  });

  // A being with no standing config.yaml entry but genuine per-conversation residency
  // (seeded by an earlier turn) is NOT the fabricated case above — it is real, just
  // unconfigured at the node level, and must still report its live status.
  it('/agents <handle> WITH per-conversation residency but no config.yaml entry still reports real status', async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    state = patchContact(state, 'whatsapp', '!room', { agents: { wren: { mode: 'mention' } } });
    const { cmds, sent } = harness({ state });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents wren' });
    expect(sent[0].text).toMatch(/being: wren/);
    expect(sent[0].text).not.toMatch(/not configured/);
  });

  // The status view's ACCESS-LEVEL OVERRIDE block was hard-coded to 'all'/'regular', so a
  // being pinned to the THIRD tier previewed its TYPE FILE's own allowed_tools — a status
  // that contradicted what that being's very next turn would actually run with (brainpool
  // applies the tier live). REPRODUCE-FIRST: before the ACCESS_LEVELS refactor this reported
  // the fake type's [Read].
  it("/agents e for a being at access_level: sandbox previews the TIER's grant (bare Bash/Agent), not the type file's own tools", async () => {
    const config = { agents: { e: { configuration: 'mytype' } } };
    const brains = { resolve: (name) => ({ name, type: 'ccode', allowed_tools: ['Read'] }) };
    const seed = (level) => patchContact(
      ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state,
      'whatsapp', '!room', { agents: { e: { access_level: level } } },
    );

    const { cmds, sent } = harness({ state: seed('sandbox'), config, brains });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e' });
    expect(sent[0].text).toMatch(/access_level: sandbox/);
    expect(sent[0].text).not.toMatch(/allowed_tools: \[Read\]/);          // NOT the type file's grant
    expect(sent[0].text).toMatch(/allowed_tools: \[[^\]]*\bBash\b[^\]]*\]/);
    expect(sent[0].text).toMatch(/allowed_tools: \[[^\]]*\bAgent\b[^\]]*\]/);

    // The tier IS all's capability, so the two previews' tool lines must be identical — a
    // stabler claim than any hand-copied list, and it re-reads the real permissions files.
    const { cmds: cmdsAll, sent: sentAll } = harness({ state: seed('all'), config, brains });
    await cmdsAll.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e' });
    const tools = (t) => /allowed_tools: .*/.exec(t)[0];
    expect(tools(sent[0].text)).toBe(tools(sentAll[0].text));
  });

  // conversations.yaml agents.<being>.configuration (operator 2026-09-17): the status view claims
  // to show what the being's NEXT turn runs with, so it resolves through the SAME resolveBeingDef
  // with the SAME per-conversation value turn() hands it — and names where the answer came from.
  it("/agents <handle> shows THIS conversation's configuration, and the model/effort it resolves to", async () => {
    const config = { agents: { egpt: { configuration: 'sonnet-default', default: true } } };
    const defs = { 'sonnet-default': { type: 'ccode', model: 'sonnet', effort: 'high' }, 'opus-high': { type: 'ccode', model: 'opus', effort: 'high' } };
    const brains = { resolve: (c) => (typeof c === 'object' ? { name: null, ...c } : (defs[c] ? { name: c, ...defs[c] } : null)) };
    const room = (fields) => patchContact(
      ensureContact(emptyState(), 'whatsapp', '!crc', { pushedName: 'Reencuentro CRC', slugHint: 'crc' }).state,
      'whatsapp', '!crc', { agents: { egpt: fields } },
    );

    const { cmds, sent } = harness({ state: room({ configuration: 'opus-high' }), config, brains });
    await cmds.run({ chatId: '!crc', surface: 'whatsapp', body: '/agents egpt' });
    expect(sent[0].text).toMatch(/configuration: opus-high \(this conversation\)/);
    expect(sent[0].text).toMatch(/model: opus\neffort: high/);

    const inline = harness({ state: room({ configuration: { type: 'ccode', model: 'haiku', effort: 'low' } }), config, brains });
    await inline.cmds.run({ chatId: '!crc', surface: 'whatsapp', body: '/agents egpt' });
    expect(inline.sent[0].text).toMatch(/configuration: \{"type":"ccode","model":"haiku","effort":"low"\} \(this conversation\)/);
    expect(inline.sent[0].text).toMatch(/model: haiku\neffort: low/);

    // No per-conversation key → config.yaml's, named as such.
    const plain = harness({ state: room({ mode: 'on' }), config, brains });
    await plain.cmds.run({ chatId: '!crc', surface: 'whatsapp', body: '/agents egpt' });
    expect(plain.sent[0].text).toMatch(/configuration: sonnet-default \(config\.yaml\)/);
    expect(plain.sent[0].text).toMatch(/model: sonnet\neffort: high/);
  });

  it("REGRESSION: a being with NO access_level still previews its own type file's tools — the override fires only for a real level", async () => {
    let state = ensureContact(emptyState(), 'whatsapp', '!room', { pushedName: 'fam', slugHint: 'fam' }).state;
    state = patchContact(state, 'whatsapp', '!room', { agents: { e: { mode: 'on' } } });
    const config = { agents: { e: { configuration: 'mytype' } } };
    const brains = { resolve: (name) => ({ name, type: 'ccode', allowed_tools: ['Read'] }) };
    const { cmds, sent } = harness({ state, config, brains });
    await cmds.run({ chatId: '!room', surface: 'whatsapp', body: '/agents e' });
    expect(sent[0].text).toMatch(/access_level: unset/);
    expect(sent[0].text).toMatch(/allowed_tools: \[Read\]/);
  });

  it('/e and /egpt carry no special meaning any more — every form falls through to the generic catch-all', async () => {
    const { cmds, sent } = harness({ state: contact() });
    const ev = { chatId: '!room', surface: 'whatsapp', authorized: true };
    for (const body of ['/e', '/e hfm', '/e auto on', '/e reset', '/e access all', '/egpt', '/egpt whatever']) {
      await cmds.run({ ...ev, body });
    }
    expect(sent).toHaveLength(7);
    for (const s of sent) {
      expect(s.text).toMatch(/recognized/);
      expect(s.text).not.toMatch(/^usage: \/e/);
    }
  });
});

// /chrome — the chat's group Chrome (brain when the chat has no group row), on the node of the being the
// command names (`/e chrome`; operator 2026-10-19). The spawn is a fake pipe Chrome everywhere here: no
// real Chrome, no socket. Another node's handle is not a command here, so exactly one node answers.
describe('/chrome', () => {
  const self = { chatId: '!self', surface: 'whatsapp' };
  const kg = { node_name: 'kg', whatsapp: { chat_id: '!self' } };
  const reachable = {
    listTabs: async () => ([
      { title: 'ChatGPT', url: 'https://chatgpt.com/c/abc' },
      { title: 'Claude', url: 'https://claude.ai/chat/def' },
    ]),
  };
  const tabsFail = { listTabs: async () => { throw new Error('tab list failed'); } };

  it('/chrome launches brain\'s Chrome over the pipe and reports it + the tabs', async () => {
    const { cmds, sent, spawns } = harness({ config: { ...AGENTS, ...kg }, cdp: reachable });
    await cmds.run({ ...self, body: '/chrome' });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/attached: the "brain" browser \(pipe\)/);
    expect(sent[0].text).toMatch(/launched: pid \d+/);
    expect(sent[0].text).toMatch(/tabs: 2/);
    expect(sent[0].text).toMatch(/ChatGPT/);
    expect(sent[0].text).toMatch(/chatgpt\.com/);
    expect(spawns.map((s) => s.profileDir)).toEqual([CHROME_BRAIN_PROFILE]);
  });

  it('a second /chrome attaches to the running Chrome — no relaunch, no pid line', async () => {
    const { cmds, sent, spawns } = harness({ config: { ...AGENTS, ...kg }, cdp: reachable });
    await cmds.run({ ...self, body: '/chrome' });
    await cmds.run({ ...self, body: '/chrome' });
    expect(spawns).toHaveLength(1);
    expect(sent[1].text).toMatch(/attached/);
    expect(sent[1].text).not.toMatch(/launched:/);
  });

  // The whole point: `do` must not answer a command typed to kg's being.
  it('`/e chrome` heard by a node whose persona answers to `d` is no command there', async () => {
    const { cmds, sent, spawns } = harness({ config: { agents: { e: { handles: ['d'] } }, node_name: 'do', whatsapp: { chat_id: '!self' } }, cdp: reachable });
    const cmd = typed(cmds, { ...self, body: '/e chrome' });
    expect(cmd.commandElsewhere).toBe('e');
    expect(await cmds.isCommand(cmd)).toBe(false);
    expect(sent).toHaveLength(0);
    expect(spawns).toHaveLength(0);
  });

  it('the handle is case-insensitive', async () => {
    const { cmds, sent } = harness({ config: { ...AGENTS, ...kg }, cdp: reachable });
    const cmd = typed(cmds, { ...self, body: '/E CHROME' });
    expect(await cmds.isCommand(cmd)).toBe(true);
    await cmds.run(cmd);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/attached/i);
  });

  it('the brain profile open in a normal window → the clear answer, nothing launched over it', async () => {
    const { cmds, sent, spawns } = harness({ config: { ...AGENTS, ...kg }, cdp: reachable, profileHolder: () => 'EBUSY' });
    await cmds.run({ ...self, body: '/chrome' });
    expect(sent[0].text).toBe('no browser for this chat — the "brain" browser is open in a normal window; close it to hand it back to the spine, or `browser close` closes it for you');
    expect(spawns).toHaveLength(0);
  });

  it('a tab-list failure on a live Chrome is reported, never a throw', async () => {
    const { cmds, sent } = harness({ config: kg, cdp: tabsFail });
    await expect(cmds.run({ ...self, body: '/chrome' })).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/its tab list failed/);
  });

  it('/chrome is gated on the operator exactly like the other commands', async () => {
    const { cmds } = harness({ config: { ...AGENTS, ...kg }, cdp: reachable });
    expect(await cmds.isCommand(typed(cmds, { body: '/e chrome', chatId: '!self', surface: 'whatsapp' }))).toBe(true);
    expect(await cmds.isCommand(typed(cmds, { body: '/e chrome', chatId: '!group', surface: 'whatsapp' }))).toBe(false);
    expect(await cmds.isCommand(typed(cmds, { body: '/e chrome', chatId: '!group', surface: 'whatsapp', authorized: true }))).toBe(true);
  });

  it('a non-operator /chrome is never run (no reply, no launch)', async () => {
    const { cmds, sent, spawns } = harness({ config: kg, cdp: reachable });
    const ev = typed(cmds, { body: '/e chrome', chatId: '!group', surface: 'whatsapp' });
    expect(await cmds.isCommand(ev)).toBe(false);   // the loop never reaches run()
    expect(sent).toHaveLength(0);
    expect(spawns).toHaveLength(0);
  });

  // Regression lock: /chrome must not fall through to the "recognized" catch-all.
  it('/chrome is NOT answered by the unwired-command catch-all', async () => {
    const { cmds, sent } = harness({ config: { ...AGENTS, ...kg }, cdp: reachable });
    await cmds.run({ ...self, body: '/chrome' });
    expect(sent[0].text).not.toMatch(/recognized/);
  });

  it('it launches into config\'s chrome.profile_dir with config\'s chrome.bin', async () => {
    const { cmds, spawns } = harness({ config: { ...AGENTS, ...kg, chrome: { bin: 'C:/x/chrome.exe', profile_dir: 'C:/x/brain' } }, cdp: reachable });
    await cmds.run({ ...self, body: '/chrome' });
    expect(spawns.map((s) => [s.profileDir, s.bin])).toEqual([['C:/x/brain', 'C:/x/chrome.exe']]);
  });
});

// ── chromeProfileOf: the browser-GROUP profile resolver (plan 2610091931 rev 2026-10-11) ──────
// The conversation descriptor is chrome-pool.chromeConversationOf's { key, name, group }. Group name
// = profile dir name: `brain` → chrome.profile_dir (else the discovered brain), any other group →
// <profiles-root>/<group>, no group → null (no browser). No conversation → byte-for-byte legacy.
describe('chromeProfileOf(c, conversation) — browser-group profiles', () => {
  const profilesRoot = dirname(CHROME_BRAIN_PROFILE);

  it('no conversation → exactly the legacy value (discovered brain when no chrome.profile_dir)', () => {
    expect(chromeProfileOf({})).toBe(CHROME_BRAIN_PROFILE);
    expect(chromeProfileOf(undefined)).toBe(CHROME_BRAIN_PROFILE);
  });

  it('no conversation → exactly the legacy value (config chrome.profile_dir when set)', () => {
    expect(chromeProfileOf({ chrome: { profile_dir: 'C:/x/brain' } })).toBe('C:/x/brain');
  });

  it('group brain → the brain profile (chrome.profile_dir when set), whatever the chat is called', () => {
    expect(chromeProfileOf({}, { key: 'eGPT Admin-2601010000', name: 'eGPT Admin', group: 'brain' })).toBe(CHROME_BRAIN_PROFILE);
    expect(chromeProfileOf({ chrome: { profile_dir: 'C:/x/brain' } }, { name: 'eGPT Rodz Lola An', group: 'brain' })).toBe('C:/x/brain');
  });

  it('admin_channel no longer decides the profile — an eGPT Admin chat outside brain is not brain', () => {
    expect(chromeProfileOf({ admin_channel: 'eGPT Admin' }, { name: 'eGPT Admin', group: 'shared' }))
      .toBe(join(profilesRoot, 'shared'));
  });

  it('any other group → <profiles-root>/<group> (shared, or an operator-named one)', () => {
    expect(chromeProfileOf({}, { key: 'Renata Ficticio-2607150057', name: 'Renata Ficticio', group: 'shared' })).toBe(join(profilesRoot, 'shared'));
    expect(chromeProfileOf({ chrome: { profile_dir: 'C:/x/brain' } }, { name: 'Diego', group: 'work' })).toBe(join(profilesRoot, 'work'));
  });

  it('no group (refused by the lookup) or an unsafe group name → null, never the brain', () => {
    expect(chromeProfileOf({}, { name: 'x', group: null })).toBe(null);
    expect(chromeProfileOf({}, { name: 'x' })).toBe(null);
    expect(chromeProfileOf({}, { name: 'x', group: '../brain' })).toBe(null);
    expect(chromeProfileOf({}, { name: 'x', group: 'a/b' })).toBe(null);
  });
});

// /rooms create <name> — the FIRST wired named-room create path (Phase 2). A Room IS a
// folder: `create` makes the standard tree (baseDir + media/files/directives/scripts + a minimal
// config.yaml) so the heartbeat/transcription loaders enumerate rooms/<slug>/. All
// fs is routed through the commands io seam, so these run fully in-memory (mkdir recorded,
// writeFile captured) and never touch a real profile. No member roster yet (later work).
//
// 2026-08-09: the room is minted through resolveConvRoom('room', <name>) — the SAME shared
// resolver a Beeper chat goes through — so the harness injects it, exactly as boot does.
describe('/rooms create <name>', () => {
  const self = { chatId: '!self', surface: 'whatsapp' };
  const resolveConvRoom = async (surface, chatId) => Room.forChat(surface, chatId);

  it('/rooms create foo makes the room folder tree and confirms the path', async () => {
    const mkdirs = [];
    const { cmds, sent, files } = harness({
      config: { whatsapp: { chat_id: '!self' } },
      resolveConvRoom,
      io: { mkdir: async (p) => { mkdirs.push(p); }, stat: async () => { throw new Error('ENOENT'); } },
    });
    await cmds.run({ ...self, body: '/rooms create foo' });
    const r = Room.forChat('room', 'foo');
    // the standard tree dirs were created …
    for (const dir of [r.baseDir(), r.mediaDir, r.filesDir, r.directivesDir, r.scriptsDir]) expect(mkdirs).toContain(dir);
    // … and NO config file is written into the room folder: the room rung lives
    // in config/rooms.yaml now, and a room with no row resolves to {}.
    expect(Object.keys(files).some((f) => f.endsWith('config.yaml'))).toBe(false);
    // the reply names the EGPT_HOME-relative path — rooms/<slug>/, OUTSIDE the Beeper tree
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/(^|[^\/])rooms\/foo\//);
    expect(sent[0].text).not.toMatch(/conversations/);
    expect(sent[0].text).toMatch(/created/);
    expect(sent[0].text).not.toMatch(/recognized/);   // NOT the unwired catch-all
  });

  it('/rooms create foo again reports it already exists and does NOT clobber (idempotent)', async () => {
    const mkdirs = [];
    const { cmds, sent, files } = harness({
      config: { whatsapp: { chat_id: '!self' } },
      resolveConvRoom,
      io: { mkdir: async (p) => { mkdirs.push(p); }, stat: async () => ({ isDirectory: () => true }) },   // folder present
    });
    await cmds.run({ ...self, body: '/rooms create foo' });
    expect(sent[0].text).toMatch(/already exists/);
    expect(mkdirs).toHaveLength(0);              // nothing created
    expect(Object.keys(files)).toHaveLength(0);  // nothing written → existing content untouched
  });

  it('/rooms create with no name replies usage and creates nothing', async () => {
    const mkdirs = [];
    const { cmds, sent, files } = harness({
      config: { whatsapp: { chat_id: '!self' } },
      resolveConvRoom,
      io: { mkdir: async (p) => { mkdirs.push(p); }, stat: async () => { throw new Error('ENOENT'); } },
    });
    await cmds.run({ ...self, body: '/rooms create' });
    expect(sent[0].text).toMatch(/usage: \/<handle> rooms create <name>/);
    expect(mkdirs).toHaveLength(0);
    expect(Object.keys(files)).toHaveLength(0);
  });

  // Bare /rooms LISTS. It absorbed the singular /room, whose bare form showed usage instead
  // (operator 2026-08-29). With nothing to list it still names the verb that makes one, so
  // the command stays self-teaching rather than answering with a dead end.
  it('/rooms (bare) lists rooms, and with none still names the verb that creates one', async () => {
    const { cmds, sent } = harness({ config: { ...AGENTS,  whatsapp: { chat_id: '!self' } } });
    await cmds.run({ ...self, body: '/rooms' });
    expect(sent[0].text).toMatch(/no rooms yet/);
    expect(sent[0].text).toMatch(/\/rooms create/);
    expect(sent[0].text).not.toMatch(/recognized/);
  });

  // Verb-first grammar (Phase 2): the first token must be one of the fixed verbs
  // {create, join, leave, members, delete, help}. Reproduce-first regression for the
  // 2026-08-07 bug fix: an unrecognized first token must NEVER become a room lookup — no
  // roomOnDisk/stat call, nothing room-shaped touched. Proven here by spying on io.stat.
  it('/rooms <unrecognized-verb> <anything> reports the unknown verb and never touches disk', async () => {
    const statCalls = [];
    const { cmds, sent } = harness({
      config: { whatsapp: { chat_id: '!self' } },
      io: { stat: async (p) => { statCalls.push(p); throw new Error('ENOENT'); } },
    });
    await cmds.run({ ...self, body: '/rooms frobnicate acim' });
    expect(sent[0].text).toMatch(/unknown verb/i);
    expect(sent[0].text).toMatch(/frobnicate/);
    expect(statCalls).toEqual([]);   // no roomOnDisk lookup ever ran
  });

  // /rooms delete <room> (verb-first, no force) still reaches the real delete path — proven
  // via the "no room" wording, which only happens if roomOnDisk/roomDelete actually ran.
  it('/rooms delete <room> (no force) reaches roomDelete, not a generic unknown-verb reply', async () => {
    const { cmds, sent } = harness({
      config: { whatsapp: { chat_id: '!self' } },
      io: { stat: async () => { throw new Error('ENOENT'); } },
    });
    await cmds.run({ ...self, body: '/rooms delete acim' });
    expect(sent[0].text).toMatch(/no room 'acim'/);
  });
});

// Defect 1 (live incident 2026-08-07): the slug-first grammar defaults an unrecognized
// first token's sub-verb to `members`, so `/rooms help` (or any typo) rendered a fabricated
// "help (0 members)" roster for a room that was never created — nothing on disk backed it.
// A room absent on disk must say so instead of answering as though it exists.
describe('/rooms <slug> — a nonexistent room says so, never a fabricated roster', () => {
  const self = { chatId: '!self', surface: 'whatsapp' };
  const cfg = { whatsapp: { chat_id: '!self' } };
  const noSuchRoom = { stat: async () => { throw new Error('ENOENT'); } };

  it('/rooms help prints the usage line, NOT a "help (0 members)" roster (the live incident, verbatim)', async () => {
    const { cmds, sent } = harness({ config: cfg, io: noSuchRoom });
    await cmds.run({ ...self, body: '/rooms help' });
    expect(sent[0].text).toMatch(/usage/i);
    expect(sent[0].text).not.toMatch(/members\)/);
  });

  // Under verb-first grammar there is no bare-slug-defaults-to-members case anymore — that
  // WAS the bug. "/rooms bogus" has no recognized verb, so it must hit the unknown-verb
  // path, not an implicit "show me room bogus's members" (noRoomMsg).
  it('/rooms <unqualified-token> (no verb) is a bad command, not an implicit members lookup', async () => {
    const { cmds, sent } = harness({ config: cfg, io: noSuchRoom });
    await cmds.run({ ...self, body: '/rooms bogus' });
    expect(sent[0].text).toMatch(/unknown verb/i);
    expect(sent[0].text).not.toMatch(/members\)/);
    expect(sent[0].text).not.toMatch(/no room 'bogus'/);
  });

  it('/rooms members <nonexistent-room> reports "no room"', async () => {
    const { cmds, sent } = harness({ config: cfg, io: noSuchRoom });
    await cmds.run({ ...self, body: '/rooms members bogus' });
    expect(sent[0].text).toMatch(/no room 'bogus'/);
  });

  it('/rooms delete <nonexistent-room> reports "no room" (same wording as the members path)', async () => {
    const { cmds, sent } = harness({ config: cfg, io: noSuchRoom });
    await cmds.run({ ...self, body: '/rooms delete bogus' });
    expect(sent[0].text).toMatch(/no room 'bogus'/);
  });

  it('/rooms join <room> still works against a not-yet-created room (unchanged pre-provisioning)', async () => {
    const { cmds, sent } = harness({ config: cfg, io: noSuchRoom });
    await cmds.run({ ...self, body: '/rooms join future-room' });
    expect(sent[0].text).toMatch(/joined 'future-room'/);
  });
});

// Phase 2 dispatch recognition: /rooms, /members, /activate are operator-gated commands
// wired BEFORE the catch-all, so they never leak to E. (Behavior lives in
// tests/rooms-members.test.mjs; here we lock only the recognition + non-leak.)
describe('/rooms /members /activate — dispatch recognition', () => {
  const self = { chatId: '!self', surface: 'whatsapp' };
  const cfg = { ...AGENTS, whatsapp: { chat_id: '!self' } };

  it('are recognized from the Self DM, refused from a random chat', async () => {
    const { cmds } = harness({ config: cfg });
    for (const body of ['/e rooms', '/e members', '/e activate chatgpt']) {
      expect(await cmds.isCommand(typed(cmds, { body, chatId: '!self', surface: 'whatsapp' }))).toBe(true);
      expect(await cmds.isCommand(typed(cmds, { body, chatId: '!group', surface: 'whatsapp' }))).toBe(false);
    }
  });

  it('/members replies (not the unwired catch-all) — targets the conversation room now', async () => {
    // No resolveConvRoom / loadState wired in this harness → the default resolver can't resolve
    // → a graceful "can't resolve this conversation's room", NEVER the catch-all or the dropped
    // "no current room" gate. (The real conversation-room behavior lives in rooms-members.test.mjs.)
    const { cmds, sent } = harness({ config: cfg });
    await cmds.run({ ...self, body: '/members' });
    expect(sent[0].text).toMatch(/can't resolve this conversation/i);
    expect(sent[0].text).not.toMatch(/no current room/i);
    expect(sent[0].text).not.toMatch(/recognized/);
  });

  it('/rooms with no saved rooms replies (not the catch-all)', async () => {
    const { cmds, sent } = harness({ config: cfg });
    await cmds.run({ ...self, body: '/rooms' });
    expect(sent[0].text).not.toMatch(/recognized/);
  });
});

// /tabs /open /tab /close — Phase 1 browser command wrappers: thin dispatch over
// cdp.mjs's listTabs/openTab/activateTarget/closeTab, same CDP seam /chrome uses (no
// real Chrome, no real socket in these tests). /tab <n> and /close <n> address a tab by
// the SAME 1-based number /tabs prints, resolved fresh against listTabs() on every call
// — never a stale index carried over from an earlier /tabs (Chrome's own tab order can
// shift between commands).
describe('/tabs /open /tab /close', () => {
  const self = { chatId: '!self', surface: 'whatsapp' };
  const cfg = { whatsapp: { chat_id: '!self' } };
  const twoTabs = [
    { id: 'AAA111', title: 'ChatGPT', url: 'https://chatgpt.com/c/abc' },
    { id: 'BBB222', title: 'Gmail', url: 'https://mail.google.com/mail/u/0' },
  ];

  it('/tabs lists both tabs, numbered, with title + url', async () => {
    const { cmds, sent } = harness({ config: cfg, cdp: { listTabs: async () => twoTabs } });
    await cmds.run({ ...self, body: '/tabs' });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/tabs: 2/);
    expect(sent[0].text).toMatch(/1 · ChatGPT/);
    expect(sent[0].text).toMatch(/chatgpt\.com/);
    expect(sent[0].text).toMatch(/2 · Gmail/);
    expect(sent[0].text).toMatch(/mail\.google\.com/);
  });

  it('/open <url> opens a tab at that url in the chat\'s group Chrome and names it in the reply', async () => {
    const opened = [];
    const { cmds, sent } = harness({ config: cfg, cdp: { openTab: async (url) => { opened.push(url); return 'NEWID'; } } });
    await cmds.run({ ...self, body: '/open https://example.com' });
    expect(opened).toEqual(['https://example.com']);
    expect(sent[0].text).toMatch(/https:\/\/example\.com/);
  });

  it('/tab 2 activates the 2nd listed tab', async () => {
    const activated = [];
    const cdp = { listTabs: async () => twoTabs, activateTarget: async (id) => { activated.push(id); } };
    const { cmds, sent } = harness({ config: cfg, cdp });
    await cmds.run({ ...self, body: '/tab 2' });
    expect(activated).toEqual(['BBB222']);   // twoTabs[1].id — the SECOND listed tab
    expect(sent[0].text).toMatch(/Gmail/);
  });

  it('/close 2 closes the 2nd listed tab', async () => {
    const closed = [];
    const cdp = { listTabs: async () => twoTabs, closeTab: async (id) => { closed.push(id); } };
    const { cmds, sent } = harness({ config: cfg, cdp });
    await cmds.run({ ...self, body: '/close 2' });
    expect(closed).toEqual(['BBB222']);
    expect(sent[0].text).toMatch(/Gmail/);
  });

  it('/tab <n> past the end of the list reports it instead of throwing', async () => {
    const cdp = { listTabs: async () => twoTabs, activateTarget: async () => {} };
    const { cmds, sent } = harness({ config: cfg, cdp });
    await expect(cmds.run({ ...self, body: '/tab 5' })).resolves.toBeUndefined();
    expect(sent[0].text).toMatch(/no tab 5/);
  });

  it('none of the four fall through to the unwired-command catch-all', async () => {
    const cdp = { listTabs: async () => twoTabs, openTab: async () => 'X', activateTarget: async () => {}, closeTab: async () => {} };
    const { cmds, sent } = harness({ config: cfg, cdp });
    await cmds.run({ ...self, body: '/tabs' });
    await cmds.run({ ...self, body: '/open https://x' });
    await cmds.run({ ...self, body: '/tab 1' });
    await cmds.run({ ...self, body: '/close 1' });
    expect(sent).toHaveLength(4);
    for (const s of sent) expect(s.text).not.toMatch(/recognized/);
  });

  it('a chat with no browser gets the friendly fallback, never a throw', async () => {
    const { cmds, sent } = harness({ config: cfg, profileHolder: () => 'EBUSY' });
    await cmds.run({ ...self, body: '/tabs' });
    expect(sent[0].text).toMatch(/no Chrome to list tabs from — try \/<handle> chrome first/);
  });
});

// /help — the spine dispatch (src/interpreter.mjs owns the registry + renderer; this is
// just "resolve the surface, call it, send"). Before this was wired, a bare "help" (the
// editor forwards h/help/? as literal "/help", src/shell/commands.mjs) fell through to
// the unwired-command catch-all — the exact failure this locks against.
describe('/help', () => {
  const self = { chatId: '!self', surface: 'whatsapp' };
  const cfg = { ...AGENTS, whatsapp: { chat_id: '!self' } };

  it('replies with real help text, not the unwired catch-all', async () => {
    const { cmds, sent } = harness({ config: cfg });
    await cmds.run({ ...self, body: '/help' });
    expect(sent).toHaveLength(1);
    // The catch-all's signature phrase (see run()'s final line) — distinct from this
    // renderer's own "NOT YET WIRED" tail label, which also happens to contain the word
    // "recognized".
    expect(sent[0].text).not.toMatch(/wired in v2 so far/);
    expect(sent[0].text).toMatch(/\/<handle> status/);   // a real, wired command shows up
  });

  it('lists an unwired command only in the labelled tail, never as if it worked', async () => {
    const { cmds, sent } = harness({ config: cfg });
    await cmds.run({ ...self, body: '/help' });
    const text = sent[0].text;
    const tailIdx = text.indexOf('NOT YET WIRED');
    const rulesIdx = text.indexOf('/<handle> rules');   // registered, but nothing dispatches it
    expect(tailIdx).toBeGreaterThan(-1);
    expect(rulesIdx).toBeGreaterThan(tailIdx);
  });

  it('shows the editor-local commands (theme/exit/clear) even though the spine never dispatches them', async () => {
    const { cmds, sent } = harness({ config: cfg });
    await cmds.run({ ...self, body: '/help' });
    const text = sent[0].text;
    const tailIdx = text.indexOf('NOT YET WIRED');
    for (const usage of ['/theme', '/exit', '/clear']) {
      expect(text.indexOf(usage)).toBeGreaterThan(-1);
      expect(text.indexOf(usage)).toBeLessThan(tailIdx);
    }
  });

  it('is recognized from the Self DM, refused from a random chat (same operator gate as every other command)', async () => {
    const { cmds } = harness({ config: cfg });
    expect(await cmds.isCommand(typed(cmds, { body: '/e help', chatId: '!self', surface: 'whatsapp' }))).toBe(true);
    expect(await cmds.isCommand(typed(cmds, { body: '/e help', chatId: '!group', surface: 'whatsapp' }))).toBe(false);
  });
});

// /recap (operator 2026-09-27) — the answer to the wake notice "N messages in the backlog. type
// /recap to list them": the messages this chat received while the node slept, backfilled and never
// dispatched. The LIST is the spine's (src/spine/spine.mjs backlogOf, replaced at every wake); this
// is the command that reads it out in the chat it was typed in — that chat's messages, nobody else's.
describe('/recap — the backlog of the last wake, read out where it was written', () => {
  const muestra = { chatId: '!muestra', surface: 'whatsapp', isSender: true };
  const BACKLOG = [
    { sender: 'An', ts: Date.UTC(2026, 8, 26, 9, 41), body: `mañana\n\tsin falta ${'x'.repeat(120)}` },
    { sender: 'Dalia', ts: Date.UTC(2026, 8, 25, 23, 5), body: '@e ¿me escuchas?' },
  ];

  it('REPRODUCE-FIRST: lists THIS chat\'s backlog — sender, local time, the first ~100 chars, the day said where it changes', async () => {
    const asked = [];
    const { cmds, sent } = harness({ backlogOf: (ev) => { asked.push(`${ev.surface}:${ev.chatId}`); return BACKLOG; }, timeZone: 'America/New_York' });
    await cmds.run({ ...muestra, body: '/recap' });
    expect(asked).toEqual(['whatsapp:!muestra']);                 // the chat it was typed in, and only that one
    expect(sent).toEqual([{ chatId: '!muestra', text: [
      '2 messages in the backlog:',
      '[ 2026-09-25 ]',
      'Dalia (19:05): @e ¿me escuchas?',                    // in stamp order, in the node's zone
      '[ 2026-09-26 ]',
      `An (05:41): ${`mañana sin falta ${'x'.repeat(120)}`.slice(0, 100)}…`,
    ].join('\n') }]);
  });

  // NOTHING TO LIST ⇒ SILENT (operator "ok", 2026-09-27): on a shared account the node that never
  // slept hears the same /recap, and must not answer beside the one that did.
  it('stays SILENT when this node has nothing to list', async () => {
    const { cmds, sent } = harness({ backlogOf: () => [] });
    await cmds.run({ ...muestra, body: '/recap' });
    await cmds.run({ ...muestra, isSender: false, body: '/recap' });
    expect(sent).toEqual([]);
  });

  // Public only where public_commands lists it (operator 2026-10-19; it was public to anybody from
  // 2026-09-27). Every other command, lifecycle included, still needs the operator.
  it('a non-operator runs it only where public_commands lists it', async () => {
    const stranger = { chatId: '!muestra', surface: 'whatsapp' };   // not Self, not the owner, not on allowed_users
    const closed = harness({ config: { ...AGENTS, whatsapp: { chat_id: '!self' } }, backlogOf: () => BACKLOG });
    expect(await closed.cmds.isCommand(typed(closed.cmds, { ...stranger, body: '/e recap' }))).toBe(false);
    const { cmds, sent, exits } = harness({ config: { ...AGENTS, whatsapp: { chat_id: '!self' }, public_commands: ['recap'] }, backlogOf: () => BACKLOG });
    const recap = typed(cmds, { ...stranger, body: '/e recap' });
    expect(await cmds.isCommand(recap)).toBe(true);
    await cmds.run(recap);
    expect(sent.map((s) => s.chatId)).toEqual(['!muestra']);
    for (const body of ['/e restart', '/e status', '/e help', '/e agents e', '/e config', '/e recaps', 'recap', '/recap']) {
      expect(await cmds.isCommand(typed(cmds, { ...stranger, body })), body).toBe(false);
    }
    expect(exits).toEqual([]);
    // …and the operator's own gate is unchanged
    expect(await cmds.isCommand(typed(cmds, { chatId: '!self', surface: 'whatsapp', body: '/e status' }))).toBe(true);
    expect(await cmds.isCommand(typed(cmds, { ...stranger, authorized: true, body: '/e status' }))).toBe(true);
  });

  it('/help lists it among the WIRED commands', async () => {
    const { cmds, sent } = harness({ config: { ...AGENTS, whatsapp: { chat_id: '!self' } } });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/help' });
    const [wired] = sent[0].text.split('NOT YET WIRED');
    expect(wired).toMatch(/^\/<handle> recap\s/m);
  });
});

// Drift guard: the registry's `wired` marker (src/interpreter.mjs) is a hand-set claim
// about what src/spine/commands.mjs run() actually dispatches. A hand-maintained claim
// with no check is exactly how this went stale before (/help forwarded by the shell,
// never implemented in the spine, and nothing noticed for a release). This reads the
// THREE real source files as text and cross-checks the marker against them mechanically,
// rather than trusting a second hand-written list that could drift the same way.
//
// What this catches: a command marked wired:true whose dispatch regex is renamed/removed
// from commands.mjs; a command actually dispatched there but left unmarked; an
// editor-local marker for a token shell/commands.mjs doesn't actually `case` on.
//
// What this can NOT catch (documented, not silently assumed): whether a dispatched
// command's BEHAVIOR matches its registry `usage`/`desc` text — it would need to execute
// every branch with every argument shape. (The /egpt drift this comment used to flag is
// moot as of 2026-08-15: /e/egpt no longer dispatch anything at all — see the /agents
// retirement — so there is no /egpt registry entry left to drift.)
describe('/help "wired" marker matches src/spine/commands.mjs + src/shell/commands.mjs (drift guard)', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const SPINE_SRC = readFileSync(join(ROOT, 'src', 'spine', 'commands.mjs'), 'utf8');
  const INGEST_SRC = readFileSync(join(ROOT, 'src', 'spine', 'ingest.mjs'), 'utf8');
  const SHELL_SRC = readFileSync(join(ROOT, 'src', 'shell', 'commands.mjs'), 'utf8');

  // Every single-token dispatch in run() is written as `<name>Match = /^\/word...` — a
  // regex literal anchored on the command word. Extract the set MECHANICALLY (rather than
  // hand-copying it) so a renamed/removed dispatch line fails this test instead of the
  // marker silently going stale next to it.
  function tokensDispatchedIn(src) {
    const out = new Set();
    const re = /=\s*\/\^\\\/([a-z][a-z0-9?-]*)/gi;
    let m;
    while ((m = re.exec(src))) out.add(m[1].replace(/\?$/, '').toLowerCase());
    return out;
  }

  const spineTokens = tokensDispatchedIn(SPINE_SRC);
  // Lifecycle (/restart, /upgrade, /rewind, /standdown) dispatches through an IMPORTED function
  // (lifecycleExit, src/spine/ingest.mjs), not an inline regex in commands.mjs — verified
  // by requiring BOTH the call site here AND the literal token comparisons there.
  if (
    SPINE_SRC.includes('lifecycleExit(line') &&
    INGEST_SRC.includes("'/restart'") && INGEST_SRC.includes("'/upgrade'") && INGEST_SRC.includes("'/rewind'") && INGEST_SRC.includes("'/standdown'")
  ) { spineTokens.add('restart'); spineTokens.add('upgrade'); spineTokens.add('rewind'); spineTokens.add('standdown'); }

  it('every entry marked wired:true has a real dispatch in commands.mjs (or ingest.mjs lifecycle)', () => {
    const offenders = [];
    for (const e of COMMANDS) {
      if (e.wired !== true) continue;
      const tok = e.cmd.replace(/^\//, '').toLowerCase();
      if (!spineTokens.has(tok)) offenders.push(e.cmd);
    }
    expect(offenders).toEqual([]);
  });

  it('every token commands.mjs actually dispatches, that ALSO has a registry entry, is marked wired', () => {
    const offenders = [];
    for (const e of COMMANDS) {
      if (!e.cmd) continue;
      const tok = e.cmd.replace(/^\//, '').toLowerCase();
      if (spineTokens.has(tok) && e.wired !== true) offenders.push(e.cmd);
    }
    expect(offenders).toEqual([]);
  });

  it('every entry marked wired:"editor" is a real `case` in src/shell/commands.mjs\'s router', () => {
    const offenders = [];
    for (const e of COMMANDS) {
      if (e.wired !== 'editor') continue;
      if (!SHELL_SRC.includes(`case '${e.cmd}':`)) offenders.push(e.cmd);
    }
    expect(offenders).toEqual([]);
  });

  it('sanity: the mechanical scan actually found the known dozen (catches a scan that silently matches nothing)', () => {
    for (const tok of ['status', 'chrome', 'tabs', 'open', 'rooms', 'config', 'help', 'agents', 'restart', 'upgrade', 'rewind']) {
      expect(spineTokens.has(tok), `expected "${tok}" in the dispatched-token scan`).toBe(true);
    }
  });

  it('/members has a registry entry, wired true, whose usage covers the same accepted forms as the runtime usage string (no drift)', () => {
    const entry = COMMANDS.find((e) => e.cmd === '/members');
    expect(entry).toBeTruthy();
    expect(entry.wired).toBe(true);
    for (const word of ['add', 'alias', 'remove', 'mode']) {
      expect(entry.usage.toLowerCase()).toMatch(new RegExp(word));
    }
  });
});

// Regression lock (Phase 1): browseTab was a dead export (zero callers anywhere outside
// its own definition in cdp.mjs) evicted alongside /browse. This scans every .mjs/.js
// file under src/ (recursively) for the bare identifier — it FAILS on the pre-eviction
// code (browseTab is defined in src/tools/cdp.mjs) and stays green once it's gone; it
// would also catch a future caller reintroducing it.
describe('browseTab is fully evicted from src/', () => {
  it('no file under src/ references browseTab', () => {
    const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
    const SRC_DIR = join(ROOT, 'src');
    const offenders = [];
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.m?js$/.test(ent.name) && readFileSync(p, 'utf8').includes('browseTab')) offenders.push(p);
      }
    };
    walk(SRC_DIR);
    expect(offenders).toEqual([]);
  });
});

// § VERB-FIRST GRAMMAR (operator 2026-08-28: "better '/cmd subcmd <options>'"). /agents was
// the one command on this surface reading object-then-verb, so `/agents restart p` -- the
// obvious thing to type, and what the operator typed -- parsed `restart` as the being and
// answered `unknown subcommand "p"`, blaming the wrong token. Both orders parse now; the
// pure parser is asserted directly, then end-to-end so it is the real dispatch being proven.
// § COMMAND GRAMMAR — `/<commands> <verb> [<value>] <target> [<scope>]` (operator 2026-08-29:
// "remove legacy ways", "keep only '/agents', '/rooms'", "/members mode <value> <id|slug>").
// The target trails so the being and the conversation sit together; the accepted cost is that
// its slot moves with the verb's arity, which only works because arities are FIXED.
describe('/agents grammar — verb first, target last, no legacy order', () => {
  const parse = (s) => normalizeAgentsArgs(s.split(/\s+/).filter(Boolean));

  it('a 0-arity verb places verb, target, conversation', () => {
    expect(parse('rethread p spoiler')).toMatchObject({ args: ['p', 'rethread', undefined], slug: 'spoiler' });
    expect(parse('rethread p')).toMatchObject({ args: ['p', 'rethread', undefined], slug: null });
    expect(parse('refresh p')).toMatchObject({ args: ['p', 'refresh', undefined], slug: null });
  });

  // A RETIRED verb still has to PARSE as a verb, or `/agents restart e` falls through to the
  // bare status form and reads `restart` as a handle — which is how the operator would get
  // "no such being" instead of "that word moved". Parsing it is what lets agentsCmd refuse it
  // by name; the refusal itself is asserted end-to-end in the three-verb describe above.
  it('`restart` still PARSES as a 0-arity verb so it can be refused by name, never read as a handle', () => {
    expect(parse('restart p')).toMatchObject({ args: ['p', 'restart', undefined], slug: null });
    expect(RETIRED_AGENT_SUBS.restart).toBe('rethread');
    expect(AGENTS_USAGE).not.toMatch(/restart/);   // …and it is never OFFERED as one
  });

  it('a value-taking verb puts the VALUE before the target, conversation last', () => {
    expect(parse('mode mention p spoiler')).toMatchObject({ args: ['p', 'mode', 'mention'], slug: 'spoiler' });
    expect(parse('mode mention p')).toMatchObject({ args: ['p', 'mode', 'mention'], slug: null });
    expect(parse('access_level all p')).toMatchObject({ args: ['p', 'access_level', 'all'], slug: null });
  });

  // `auto` was this verb's name until 2026-10-08 (and is ALSO an auto-mode VALUE, the confusion the
  // rename removes). It stays a DEPRECATED-BUT-WORKING alias: the parser canonicalizes it to `mode`
  // before anything downstream reads it, so the whole dispatch speaks one verb. `/agents auto auto
  // e` — alias verb + the `auto` mode value — is exactly the shape that must keep working.
  it('the deprecated `auto` verb canonicalizes to `mode` at parse (value + target placed the same)', () => {
    expect(AGENT_SUB_ALIASES.auto).toBe('mode');
    expect(parse('auto mention p spoiler')).toMatchObject({ args: ['p', 'mode', 'mention'], slug: 'spoiler' });
    expect(parse('auto mention p')).toMatchObject({ args: ['p', 'mode', 'mention'], slug: null });
    expect(parse('auto auto e')).toMatchObject({ args: ['e', 'mode', 'auto'], slug: null });
    // the surface teaches `mode <…>`, never the old `auto <mode>` verb spelling
    expect(AGENTS_USAGE).toMatch(/mode <on\|auto\|/);
    expect(AGENTS_USAGE).not.toMatch(/ auto <mode>/);
  });

  it('`all` reads as the target, in either arity, and is never mistaken for a value', () => {
    expect(parse('reset all')).toMatchObject({ args: ['all', 'reset', undefined], slug: null });
    expect(parse('access_level all all')).toMatchObject({ args: ['all', 'access_level', 'all'], slug: null });
  });

  it('`force all` is ONE target in either arity; the conversation still follows it', () => {
    expect(parse('mode accum force all spoiler alert')).toMatchObject({ args: ['force all', 'mode', 'accum'], slug: 'spoiler alert' });
    expect(parse('rethread FORCE ALL')).toMatchObject({ args: ['force all', 'rethread', undefined], slug: null });
    expect(parse('force all')).toMatchObject({ args: ['force all'], slug: null });
  });

  it('no verb = the bare status form, which also takes a trailing conversation', () => {
    expect(parse('p')).toMatchObject({ args: ['p'], slug: null });
    expect(parse('p spoiler')).toMatchObject({ args: ['p'], slug: 'spoiler' });
  });

  // (operator 2026-09-28: "please enable: /agent refresh <agent> <channel slug> so i can fire
  // from eGPT Admin".) Chat names and slugs carry spaces (`eGPT Rodz Lola An-2609201419`), but
  // the conversation slot took ONE token: `refresh e eGPT Rodz Lola An` read the conversation as
  // "eGPT" and answered `don't know where to put "Rodz Lola An"`. Every shape, same rule.
  it('everything after the handle is ONE conversation term, single-spaced, in every verb shape', () => {
    expect(parse('refresh e eGPT Rodz Lola An')).toMatchObject({ args: ['e', 'refresh', undefined], slug: 'eGPT Rodz Lola An' });
    expect(parse('rethread all eGPT Rodz Lola An')).toMatchObject({ args: ['all', 'rethread', undefined], slug: 'eGPT Rodz Lola An' });
    expect(parse('mode mention e eGPT Rodz Lola An')).toMatchObject({ args: ['e', 'mode', 'mention'], slug: 'eGPT Rodz Lola An' });
    expect(parse('access_level all e eGPT Rodz Lola An')).toMatchObject({ args: ['e', 'access_level', 'all'], slug: 'eGPT Rodz Lola An' });
    expect(parse('e eGPT   Rodz Lola An')).toMatchObject({ args: ['e'], slug: 'eGPT Rodz Lola An' });
  });

  it('the RETIRED object-first order is recognised as such — not misparsed, not silently accepted', () => {
    expect(parse('p rethread').retired).toMatchObject({ handle: 'p', verb: 'rethread' });
    expect(parse('e auto mention').retired).toMatchObject({ handle: 'e', verb: 'auto', rest: ['mention'] });
    expect(parse('p rethread').args).toBeUndefined();
  });

  // Was `.extra` → ['junk'], answered `don't know where to put "junk"`. Since 2026-09-28 a
  // trailing word is part of the conversation term (the multi-word test above), so there is no
  // longer a token the grammar cannot place. The property guarded is unchanged: the word is
  // still never silently dropped — it reaches resolveTarget, which names it when nothing matches.
  it('a trailing word is never silently dropped — it is part of the conversation, and reported if no chat matches', async () => {
    expect(parse('rethread p spoiler junk')).toMatchObject({ args: ['p', 'rethread', undefined], slug: 'spoiler junk' });
    const { cmds, sent, writes } = harness({ state: ensureContact(emptyState(), 'whatsapp', '!sp', { pushedName: 'spoiler', slugHint: 'spoiler' }).state });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents rethread e spoiler junk' });
    expect(sent[0].text).toMatch(/no chat matches "spoiler junk"/);
    expect(writes).toHaveLength(0);
  });

  // BOTH mistakes at once (old order AND the old word) get ONE reply that fixes both, rather
  // than the operator being bounced from "verb first" to "that word moved" in two round trips.
  it('/agents e restart — retired order AND retired word — is rebuilt under the LIVE verb', async () => {
    const { cmds, sent } = harness({ state: emptyState() });
    await cmds.run({ chatId: '!self', surface: 'whatsapp', body: '/agents e restart' });
    expect(sent[0].text).toContain('`/e agents rethread e`');
    expect(sent[0].text).not.toMatch(/`\/agents restart/);
  });
});

// The singular ASKS rather than aliasing (operator 2026-08-29: "the singular asking you means
// plural?"). Asserted on the pure matcher and then end-to-end, where the point is that it
// answers WITHOUT acting — a silent alias would have cleared the thread.
describe('singular command forms ask for the plural', () => {
  it('matches the three singulars and nothing plural', () => {
    for (const l of ['/agent restart p', '/room join x', '/member mode all 3', '/member=do add tab 3'])
      expect(SINGULAR_CMD.test(l), l).toBe(true);
    for (const l of ['/agents restart p', '/rooms join x', '/members mode all 3', '/agents', '/rooms'])
      expect(SINGULAR_CMD.test(l), l).toBe(false);
  });

  it('names the plural it means', () => {
    expect(PLURAL_OF[SINGULAR_CMD.exec('/agent restart p')[1]]).toBe('agents');
    expect(PLURAL_OF[SINGULAR_CMD.exec('/room join x')[1]]).toBe('rooms');
    expect(PLURAL_OF[SINGULAR_CMD.exec('/member remove z')[1]]).toBe('members');
  });
});

// /agents compact|stop (operator 2026-10-15, after E ran its thread to ~964k of 1M and the CLI
// auto-compacted MID-TURN: two minutes of silence). Two recovery verbs that keep the thread:
// compact = the compaction service's own graceful sequence, now; stop = abort the turn in flight.
describe('/agents compact|stop — recover a being without minting a new thread', () => {
  const SURFACE = 'whatsapp', JID = '1234@s.whatsapp.net';
  function seed(e = { mode: 'mention', threadId: 'thread-abc' }) {
    const state = ensureContact(emptyState(), SURFACE, JID, { pushedName: 'diego', slugHint: 'diego' }).state;
    return patchContact(state, SURFACE, JID, { agents: { e, d: { mode: 'on', threadId: 'thread-d' } } });
  }
  const tick = () => new Promise((r) => setImmediate(r));
  const compactor = (result, { inFlight = false } = {}) => {
    const calls = [];
    const compactBeing = (being, at, opts) => {
      calls.push({ being, surface: at.surface, chatId: at.chatId, ...opts });
      return { ok: true, inFlight, done: Promise.resolve(result) };
    };
    return { calls, compactBeing };
  };

  it('compact: asks the compaction service for THAT being with its thread, writes nothing, then reports the size it compacted from', async () => {
    const c = compactor({ compacted: true, tokens: 964_000, window: 1_000_000, handoff: true });
    const { cmds, sent, writes, logged, getState } = harness({ state: seed(), compactBeing: c.compactBeing });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact e' });
    await tick();
    expect(c.calls).toEqual([{ being: 'e', surface: SURFACE, chatId: JID, sessionId: 'thread-abc' }]);
    expect(writes).toHaveLength(0);
    expect(logged).toHaveLength(0);                                   // no transcript boundary
    expect(getBeing(getState(), SURFACE, JID, 'e').threadId).toBe('thread-abc');
    expect(sent[0].text).toMatch(/^🗜️ e compact here — /);
    expect(sent[0].text).toMatch(/handoff, then \/compact/);
    expect(sent[1].text).toMatch(/^✅ e compacted here — was 964k tokens \(96% of 1000k\)/);
    expect(sent[1].text).toMatch(/handoff written first/);
    expect(sent[1].text).toMatch(/same thread/);
  });

  it('compact: a turn in flight is SAID — the compaction queues behind it', async () => {
    const { cmds, sent } = harness({ state: seed(), compactBeing: () => ({ ok: true, inFlight: true, done: new Promise(() => {}) }) });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact e' });
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/queued behind the turn in flight/);
  });

  it('compact: a failed compaction is reported with its reason', async () => {
    const c = compactor({ compacted: false, reason: 'session is gone' });
    const { cmds, sent } = harness({ state: seed(), compactBeing: c.compactBeing });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact e' });
    await tick();
    expect(sent[1].text).toMatch(/^⚠️ e compact here failed: session is gone/);
  });

  it('compact: no thread → nothing to compact, and the service is not asked', async () => {
    const c = compactor({ compacted: true });
    const { cmds, sent } = harness({ state: seed({ mode: 'on' }), compactBeing: c.compactBeing });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact e' });
    expect(c.calls).toEqual([]);
    expect(sent.map((s) => s.text)).toEqual([expect.stringMatching(/e compact here — no thread, nothing to compact/)]);
  });

  it('compact: the service has nothing for it → says why', async () => {
    const { cmds, sent } = harness({ state: seed(), compactBeing: () => ({ ok: false, reason: 'no turn has completed here since this node started' }) });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact e' });
    expect(sent.map((s) => s.text)).toEqual([expect.stringMatching(/nothing to compact — no turn has completed here since this node started/)]);
  });

  it('compact force all: every resident, each named', async () => {
    const c = compactor({ compacted: true, tokens: 10_000, window: 200_000 });
    const { cmds, sent } = harness({ state: seed(), compactBeing: c.compactBeing });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact force all' });
    await tick();
    expect(c.calls.map((x) => [x.being, x.sessionId])).toEqual([['e', 'thread-abc'], ['d', 'thread-d']]);
    expect(sent[0].text).toMatch(/e: .*d: /);
    expect(sent.slice(1).map((s) => s.text)).toEqual([expect.stringMatching(/^✅ e compacted/), expect.stringMatching(/^✅ d compacted/)]);
  });

  it('stop: interrupts THAT being at its address — thread, state and transcript untouched', async () => {
    const stops = [];
    const { cmds, sent, writes, logged, getState } = harness({ state: seed(), stopBeing: async (being, at) => { stops.push({ being, surface: at.surface, chatId: at.chatId }); return { stopped: 'interrupt' }; } });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents stop e' });
    expect(stops).toEqual([{ being: 'e', surface: SURFACE, chatId: JID }]);
    expect(writes).toHaveLength(0);
    expect(logged).toHaveLength(0);
    expect(getBeing(getState(), SURFACE, JID, 'e').threadId).toBe('thread-abc');
    expect(sent[0].text).toMatch(/^⏹️ e stop here — interrupted the turn in flight/);
    expect(sent[0].text).toMatch(/queued messages run next/);
  });

  it('stop: nothing in flight is said as such', async () => {
    const { cmds, sent } = harness({ state: seed(), stopBeing: async () => ({ stopped: false }) });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents stop e' });
    expect(sent.map((s) => s.text)).toEqual(['e stop here — nothing in flight.']);
  });

  it('stop: a turn that could not be interrupted is ended — the next turn resumes the same thread', async () => {
    const { cmds, sent } = harness({ state: seed(), stopBeing: async () => ({ stopped: 'evict' }) });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents stop e' });
    expect(sent[0].text).toMatch(/ended its process mid-turn/);
    expect(sent[0].text).toMatch(/same thread/);
  });

  it("stop + compact act where an invited group's being LIVES (the room), not the typed chat", async () => {
    const GROUP = 'FakeRoomId0000000002';
    let state = ensureContact(emptyState(), 'room', 'acim', {}).state;
    state = ensureContact(state, 'whatsapp', GROUP, { pushedName: 'perrito', slugHint: 'perrito' }).state;
    state = patchContact(state, 'room', 'acim', { agents: { e: { threadId: 'thread-acim' } } });
    const at = [];
    const c = compactor({ compacted: true, tokens: 1, window: 200_000 });
    const { cmds, sent } = harness({
      state,
      scopeOf: (being, ev) => ((ev.chatId === GROUP) ? { surface: 'room', chatId: 'acim' } : null),
      stopBeing: async (being, a) => { at.push([a.surface, a.chatId]); return { stopped: 'interrupt' }; },
      compactBeing: c.compactBeing,
    });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents stop e' });
    await cmds.run({ chatId: GROUP, surface: 'whatsapp', body: '/agents compact e' });
    expect(at).toEqual([['room', 'acim']]);
    expect(c.calls).toEqual([{ being: 'e', surface: 'room', chatId: 'acim', sessionId: 'thread-acim' }]);
    expect(sent[0].text).toMatch(/stop on room\/acim/);
  });

  it('a being this node does not host: silent, nothing asked', async () => {
    let asked = 0;
    const { cmds, sent } = harness({ state: seed(), stopBeing: async () => { asked++; return { stopped: 'interrupt' }; }, compactBeing: () => { asked++; return { ok: false }; } });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents stop zed' });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents compact zed' });
    expect(asked).toBe(0);
    expect(sent).toEqual([]);
  });

  it('grammar: verb first, conversation is the rest of the line; usage names both verbs', () => {
    expect(normalizeAgentsArgs(['compact', 'e', 'eGPT', 'Rodz'])).toEqual({ args: ['e', 'compact', undefined], slug: 'eGPT Rodz' });
    expect(normalizeAgentsArgs(['stop', 'force', 'all'])).toEqual({ args: ['force all', 'stop', undefined], slug: null });
    expect(AGENTS_USAGE).toMatch(/compact/);
    expect(AGENTS_USAGE).toMatch(/stop/);
  });

  it('bare status shows the live context size: tokens and % of the window', async () => {
    const { cmds, sent } = harness({ state: seed(), dueFor: () => ({ due: false, tokens: 482_000, threshold: 200_000 }) });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents e' });
    expect(sent[0].text).toMatch(/^context: 482000 tok \(48% of 1000000\)$/m);
  });

  it('bare status: no thread → no context to measure', async () => {
    const { cmds, sent } = harness({ state: seed({ mode: 'on' }) });
    await cmds.run({ chatId: JID, surface: SURFACE, body: '/agents e' });
    expect(sent[0].text).toMatch(/^context: no thread$/m);
  });
});
