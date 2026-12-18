// router.resolve — @token routing off the unified `agents:` registry (new-config-only,
// operator 2026-07-02). A leading @token matches an agent's name or any handle: a LOCAL
// agent routes to its own being, a RELAY agent to a mesh route-direct target. A qualified
// @being.node reaches another machine (mesh). There is no default being (2026-10-22/23):
// a line nobody named reaches only the beings on/auto in that chat, else nobody.
import { describe, it, expect } from 'vitest';
import { SHELL_SURFACE } from '../src/spine/identity.mjs';
import { createRouter, addressed, voiceWakeTokens, fallbackWake, wakeTokens } from '../src/spine/router.mjs';
// THE REAL GATE + THE REAL BRIDGE COMPUTATION — the fallback_handle-on-the-persona block at the
// end of this file asserts on a REPLY, not just a route, so it needs both: mentionStatus is what
// the limb runs over the persona wake set to produce ev.mention, replyAllowed is what
// gating.decide runs over the ROUTED mention to decide whether the reply is emitted at all.
import { mentionStatus, replyAllowed } from '../src/auto-mode.mjs';

// Every line here is the operator's own (authorized): an owner, whom a being with no list answers.
const ev = (body, mention) => ({
  body, authorized: true,
  mention: mention ?? { atEStart: false, atEAnywhere: false, replyToBot: false },
});

describe('router.resolve — agents registry (operator 2026-07-02)', () => {
  // The operator's exact shape: a persona agent (handles e/egpt) + a relay agent, plus
  // a local (non-persona) agent to prove being = its own name.
  const agents = {
    egpt: { configuration: 'sonnet-high', handles: ['e', 'egpt'] },   // persona
    don:  { configuration: 'relay', relay_channel: 'Rodz' },          // relay → chat "Rodz"
    'don-tg': { configuration: 'relay', relay_channel: 'Rodz', network: 'Telegram' },   // relay → chat "Rodz" pinned to telegram
    'don-local': { configuration: 'sonnet-high', name: 'Don' },       // local being, hyphenated name
    off:  { configuration: 'sonnet-high', enabled: false },           // `enabled` is INERT — routes like any other
    _note: 'a comment key, never routable',
  };
  const arouter = createRouter({ getAgents: () => agents });

  it('@e (persona handle) → its KEY "egpt", carrying the matcher\'s own mention', async () => {
    const r = await arouter.resolve(ev('@e hola'));
    expect(r.being).toBe('egpt');    // the being-id IS its map key
    expect(r.mesh).toBeUndefined();
    expect(r.mention).toEqual({ atEStart: true, atEAnywhere: true, replyToBot: false });
  });

  it('@egpt (persona name key) also → being "egpt"', async () => {
    expect((await arouter.resolve(ev('@egpt yo'))).being).toBe('egpt');
  });

  it('a LOCAL agent @don-local → being "don-local" with a synthetic mention', async () => {
    const r = await arouter.resolve(ev('@don-local do X'));
    expect(r.being).toBe('don-local');
    expect(r.mesh).toBeUndefined();
    expect(r.mention).toEqual({ atEStart: true, atEAnywhere: true, replyToBot: false });   // a direct @name synthesizes an addressed mention
  });

  it('a RELAY agent @don → a mesh target routed by relay_channel (route-direct), no local being', async () => {
    const r = await arouter.resolve(ev('@don ping'));
    expect(r.being).toBeNull();
    expect(r.mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' } });
    expect(r.mention).toMatchObject({ atEStart: true });
  });

  it('a RELAY agent with a network pin carries lowercased network on the mesh route (operator 2026-07-06: same name on two networks)', async () => {
    const r = await arouter.resolve(ev('@don-tg ping'));
    expect(r.being).toBeNull();
    expect(r.mesh).toEqual({ being: 'don-tg', route: { room_id: 'Rodz', network: 'telegram' } });
    // regression: an UNPINNED relay agent's route carries NO network key (asserted above via toEqual on @don)
  });

  it('case-insensitive on handles and names: @Don-Local → don-local, @DON → relay target', async () => {
    expect((await arouter.resolve(ev('@Don-Local hi'))).being).toBe('don-local');
    expect((await arouter.resolve(ev('@DON hi'))).mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' } });
  });

  // Operator 2026-07-26: "disabling is just commenting the config. no need to have or check an
  // enabled key in this case." The agent-level `enabled` check was evicted as dead code — no live
  // agent ever carried the key — so an entry that does carry it is an ordinary agent. The REAL
  // disable mechanisms are still locked below: a `_`-prefixed comment key, and commenting the
  // agent out entirely (an absent key routes nowhere).
  it('an `enabled: false` key is INERT — the agent routes like any other; a _note key never routes', async () => {
    expect((await arouter.resolve(ev('@off hi'))).being).toBe('off');
    expect((await arouter.resolve(ev('@_note hi'))).targets).toEqual([]);
  });

  it('an unknown @token reaches nobody', async () => {
    const r = await arouter.resolve(ev('@nobody hi'));
    expect(r.being).toBeNull();
    expect(r.targets).toEqual([]);
  });

  it('no agents block → nobody (no local beings without a registry)', async () => {
    const bare = createRouter();
    expect((await bare.resolve(ev('@wren do X'))).targets).toEqual([]);
  });

  // KEY-AS-BEING (operator 2026-07-10): a hit resolves to the agent's KEY, not the 'e'/'egpt'
  // strings. Since 2026-07-26 the key is not a wake token when `handles:` is declared.
  it('key "assistant" (handles [a]) → being "assistant"; the key itself is not a token', async () => {
    const ag = { assistant: { configuration: 'sonnet-high', handles: ['a'] }, don: { configuration: 'relay', relay_channel: 'Rodz' } };
    const r = createRouter({ getAgents: () => ag });
    expect((await r.resolve(ev('@a hola'))).being).toBe('assistant');          // matched via handle → its key (the being-id)
    expect(addressed('@assistant hola', ag)).toEqual([]);              // the KEY is not a wake token (handles declared)
    expect((await r.resolve(ev('@don ping'))).mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' } });
  });
});

// ── MULTIPATH (operator 2026-07-06: multipath is configuration — an agent declares a LIST of
//    paths under `paths:`, every message through every path). Each element is a SINGLE-KEY map
//    { <label>: { relay_channel, network?, to? } }. The router resolves it to a mesh target
//    carrying ALL paths; the scalar (no-`paths:`) relay shape stays byte-for-byte unchanged
//    (regression below). The agent itself is an ordinary MAP since 2026-07-26 — the list used to
//    be the agent VALUE, which left it nowhere to declare `handles:`. ──
describe('router.resolve — multi-path relay agent (operator 2026-07-06)', () => {
  const agents = {
    carol: { paths: [
      { path1: { relay_channel: 'rodz1', network: 'whatsapp', to: 'don.do' } },
      { path2: { relay_channel: 'egpt-mesh', network: 'telegram', to: 'don.do' } },
    ] },
    egpt: { configuration: 'sonnet-high', handles: ['e', 'egpt'] },
    don:  { configuration: 'relay', relay_channel: 'Rodz' },   // scalar relay — regression neighbor
  };
  const arouter = createRouter({ getAgents: () => agents });

  it('@carol → a mesh target carrying EVERY path (route+network pin+to+label), no local being', async () => {
    const r = await arouter.resolve(ev('@carol hola'));
    expect(r.being).toBeNull();
    expect(r.mesh).toEqual({
      being: 'carol',
      paths: [
        { route: { room_id: 'rodz1', network: 'whatsapp' }, to: 'don.do', label: 'path1' },
        { route: { room_id: 'egpt-mesh', network: 'telegram' }, to: 'don.do', label: 'path2' },
      ],
    });
    expect(r.mention).toMatchObject({ atEStart: true });
  });

  it('REGRESSION: the scalar relay @don is UNCHANGED (no paths key, single route)', async () => {
    expect((await arouter.resolve(ev('@don ping'))).mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' } });
  });

  it('case-insensitive on a multipath agent name: @CAROL still fans out', async () => {
    expect((await arouter.resolve(ev('@CAROL hi'))).mesh.being).toBe('carol');
  });
});

// ── SURFACE PIN (operator 2026-07-25: `@don` from the operator shell relays over the mesh, but
//    `@don` on Beeper is left alone). An agent may carry `surface: <name>` so it is treated as an
//    agent ONLY on that surface; on any OTHER surface the @mention falls through (as if unmatched).
//    CORRECTNESS, not convenience: `do` and `kg` share ONE Beeper account, so on Beeper `do` hears
//    `@don` DIRECTLY and answers it — kg must NOT also relay it. kg relays `don` ONLY from the shell
//    (which `do` can't hear), so kg pins its `don` relay agent `surface: shell`.
//    The pin names a NETWORK; since 2026-08-28 the shell network resolves to surface `room`,
//    and BOTH sides of the comparison go through that one map — so the operator's config is
//    unchanged and still matches. ──
describe('router.resolve — surface-pinned relay agent (operator 2026-07-25)', () => {
  const agents = {
    egpt: { configuration: 'sonnet-high', handles: ['e', 'egpt'] },
    don:  { configuration: 'relay', relay_channel: 'egpt-mesh-do-kg', to: 'don.do', surface: 'shell' },   // relay ONLY on the shell surface
  };
  const arouter = createRouter({ getAgents: () => agents });
  const evS = (body, surface) => ({ ...ev(body), surface });

  it('@don on the SHELL surface → the mesh relay (its pinned surface matches)', async () => {
    const r = await arouter.resolve(evS('@don ping', SHELL_SURFACE));   // the surface the shell network resolves to
    expect(r.being).toBeNull();
    expect(r.mesh).toEqual({ being: 'don', route: { room_id: 'egpt-mesh-do-kg' }, to: 'don.do' });
    expect(r.mention).toMatchObject({ atEStart: true });
  });

  it('REPRODUCE-FIRST: @don on the WHATSAPP surface does NOT relay (surface mismatch → dropped)', async () => {
    // On CURRENT (pre-fix) code the agent matches regardless of surface → wrongly relays on Beeper,
    // double-answering the message `do` already heard directly. After the surface gate: dropped.
    const r = await arouter.resolve(evS('@don ping', 'whatsapp'));
    expect(r.mesh).toBeUndefined();     // NOT relayed on Beeper — `do` answers @don directly
    expect(r.targets).toEqual([]);
  });

  it('an UNPINNED relay agent is surface-agnostic (regression: no surface key → matches on any surface)', async () => {
    const ag = { egpt: { handles: ['e'] }, don: { configuration: 'relay', relay_channel: 'Rodz' } };
    const r = createRouter({ getAgents: () => ag });
    expect((await r.resolve({ ...ev('@don ping'), surface: 'whatsapp' })).mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' } });
    expect((await r.resolve({ ...ev('@don ping'), surface: 'shell' })).mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' } });
  });
});

// ── EVICTION (operator 2026-07-25): `mesh.nodes` and with it the bare `@being.node` routing
//    scheme are gone. The router no longer mints a `{ being, node }` target — that shape carried
//    no route, so nothing could ever carry it. Reaching another machine is AGENT-BASED: a relay
//    agent's relay_channel IS the route. `@don.do` still works when `don` is a relay agent,
//    because the leading-@token match stops at the dot. ──
describe('router.resolve — @being.node addressing (mesh.nodes evicted)', () => {
  it('an unmatched qualified @being.node mints NO mesh target — it reaches nobody', async () => {
    const r = await createRouter({ getAgents: () => ({}) }).resolve(ev('@don.do do X'));
    expect(r.mesh).toBeUndefined();
    expect(r.targets).toEqual([]);
  });

  it('SURVIVES: @<relay-agent>.<node> routes route-direct through the agent (the @token stops at the dot)', async () => {
    const ag = { egpt: { handles: ['e'] }, don: { relay_channel: 'Rodz', to: 'don.do' } };
    const r = await createRouter({ getAgents: () => ag }).resolve(ev('@don.do do X'));
    expect(r.being).toBeNull();
    expect(r.mesh).toEqual({ being: 'don', route: { room_id: 'Rodz' }, to: 'don.do' });
    expect(r.mention).toMatchObject({ atEStart: true });     // it IS addressed → gates as a mention
  });
});

// ── WAKE VOCABULARY (operator 2026-07-26: "don must not wake or respond with 'egpt'" … "the key
//    has no bearing … the yaml key can be discarded, an agent reacts if its handle is invoked").
//
//    THE RULE: if `handles:` is declared it is the COMPLETE wake list and the map KEY is NOT a
//    token; if `handles:` is absent the key serves as the handle.
//
//    The key remains the BEING-ID — it keys warm sessions and the per-conversation entry[<being>]
//    thread blocks, and renaming it is a new identity (config-schema). ONLY the wake vocabulary
//    changed here.
//
//    THE LIVE BUG this reproduces: both spines answered ONE `@egpt` in a WhatsApp group — kg
//    stamped `egpt`, DOLLY stamped `don`. DOLLY's persona DISPLAYS as "don" but is still KEYED
//    `egpt`, and the key was a wake token alongside the handles, so `@egpt` woke both nodes. ──
describe('addressed() — handles are the wake list, the map key is not (operator 2026-07-26)', () => {
  // DOLLY's REAL shape: keyed `egpt`, wakes on [d, don], displays as "don".
  const DOLLY = { egpt: { configuration: 'egpt', handles: ['d', 'don'], name: 'don' } };
  // kg's REAL shape: keyed `egpt`, wakes on [e, egpt] — the key happens to BE a handle here.
  const KG = { egpt: { configuration: 'egpt', handles: ['e', 'egpt'], name: 'egpt' } };

  it('REPRODUCE-FIRST: DOLLY (key `egpt`, handles [d, don]) does NOT wake on @egpt', () => {
    expect(addressed('@egpt hola', DOLLY)).toEqual([]);
  });

  it('DOLLY still wakes on its OWN handles @d and @don', () => {
    expect(addressed('@d hola', DOLLY).map((h) => h.name)).toEqual(['egpt']);       // handle → its BEING-ID (the key)
    expect(addressed('@don hola', DOLLY).map((h) => h.name)).toEqual(['egpt']);
  });

  it('kg (key `egpt`, handles [e, egpt]) still wakes on @e and @egpt — the key is in its handles', () => {
    expect(addressed('@e hola', KG).map((h) => h.name)).toEqual(['egpt']);
    expect(addressed('@egpt hola', KG).map((h) => h.name)).toEqual(['egpt']);
  });

  it('an agent with NO handles is addressed BY KEY (kg\'s relay agents, unchanged)', () => {
    const ag = { egpt: { handles: ['e', 'egpt'] }, wren: { relay_channel: 'rodz3', to: 'ed.do' } };
    expect(addressed('@wren hola', ag).map((h) => h.name)).toEqual(['wren']);
  });

  // A MULTIPATH agent is an ARRAY of single-key path maps — there is nowhere to hang an
  // agent-level `handles:` key, so the key-as-handle fallback is LOAD-BEARING for `carol`
  // on the live kg node, not a back-compat courtesy. `[].handles` is undefined → fallback.
  it('a LIST-shaped multipath agent (no place for handles) still wakes by its KEY', () => {
    const ag = {
      egpt: { handles: ['e', 'egpt'] },
      carol: [
        { path1: { relay_channel: 'rodz1', network: 'whatsapp', to: 'don.do' } },
        { path2: { relay_channel: 'egpt-mesh-do-kg', network: 'telegram', to: 'don.do' } },
      ],
    };
    expect(addressed('@carol hola', ag).map((h) => h.name)).toEqual(['carol']);
  });

  // `handles: []` — DECIDED (this chunk): an EXPLICITLY EMPTY list is a COMPLETE wake list that
  // happens to be empty, so the agent is addressable by NO @token at all. It is not "absent":
  // absent means "undeclared, fall back to the key". Falling back on empty would make `handles: []`
  // silently mean the same as `handles: [<key>]` — reviving the very key-as-token bug this rule
  // removes — and would leave the operator no way to say "this agent has no @address".
  it('`handles: []` (explicitly empty) is addressable by NOTHING — not by its key either', () => {
    const ag = { egpt: { handles: ['e'] }, silent: { configuration: 'sonnet-high', handles: [] } };
    expect(addressed('@silent hola', ag)).toEqual([]);
    expect(addressed('@egpt hola', ag)).toEqual([]);          // the persona's key is not a token either
    expect(addressed('@e hola', ag).map((h) => h.name)).toEqual(['egpt']);
  });
});

// ── A BARE HANDLE AT THE START ADDRESSES (operator 2026-07-27: "the '@' is not necessary at
//    the beginning … 'e ', 'd ', 'egpt ', 'don ', they are all handles, and it's easy to
//    write" … "d, must triger, but 'donde' must not" … "note: it work like mention direct --
//    the message has to start with keyword").
//
//    Nothing here is a second matcher: `addressed` still runs THE one scan (auto-mode.mjs
//    mentionHits) over the node's whole wake vocabulary, and the bare form reuses that
//    scan's existing _NOT_GLUED boundary. So the agent registry inherits the rule for free,
//    with every protection the @ form has (code fences, longest-token-first, the glued-token
//    rule) and the SAME per-agent { atStart, anywhere } flags the modes rest on. ──
describe('addressed() — a bare handle opening the message (operator 2026-07-27)', () => {
  const DOLLY = { egpt: { configuration: 'egpt', handles: ['d', 'don'], name: 'don' } };
  // kg's REAL live shape (config.yaml agents block): persona [e, egpt] + relay agents
  // carol / wren / cara / don, the last pinned `surface: shell`.
  const KG = {
    egpt: { configuration: 'egpt', handles: ['e', 'egpt'], name: 'egpt' },
    carol: { handles: ['carol'], paths: [{ path1: { relay_channel: 'rodz1', network: 'whatsapp', to: 'don.do' } }] },
    wren: { handles: ['wren'], relay_channel: 'rodz3', to: 'ed.do' },
    cara: { handles: ['cara'], relay_channel: 'rodz1', to: 'ed.do' },
    don: { handles: ['don'], surface: 'shell', to: 'don.do', relay_channel: 'egpt-mesh-do-kg', network: 'whatsapp' },
  };

  it('REPRODUCE-FIRST: `d hola` addresses DOLLY`s persona, atStart — same as @d hola', () => {
    expect(addressed('d hola', DOLLY)).toEqual([{ name: 'egpt', agent: DOLLY.egpt, token: 'd', atStart: true, anywhere: true }]);
    expect(addressed('d hola', DOLLY)).toEqual(addressed('@d hola', DOLLY));
  });
  it('REPRODUCE-FIRST: `d, ya vi` addresses it — a comma is a boundary', () => {
    expect(addressed('d, ya vi', DOLLY).map((h) => h.name)).toEqual(['egpt']);
  });
  it('REPRODUCE-FIRST: `donde está el archivo` addresses NOBODY', () => {
    expect(addressed('donde está el archivo', DOLLY)).toEqual([]);
  });
  it('REPRODUCE-FIRST: a bare handle mid-sentence addresses nobody (`vamos d luego`)', () => {
    expect(addressed('vamos d luego', DOLLY)).toEqual([]);
  });
  it('REPRODUCE-FIRST: `@d hola` is unchanged', () => {
    expect(addressed('@d hola', DOLLY)).toEqual([{ name: 'egpt', agent: DOLLY.egpt, token: 'd', atStart: true, anywhere: true }]);
  });

  it('longest-token-first across AGENTS: on kg `don ...` picks the don relay, not the persona`s e', () => {
    expect(addressed('don qué opinás', KG).map((h) => h.name)).toEqual(['don']);
    expect(addressed('e mirá esto', KG).map((h) => h.name)).toEqual(['egpt']);
    expect(addressed('egpt mirá esto', KG).map((h) => h.name)).toEqual(['egpt']);
    expect(addressed('wren ping', KG).map((h) => h.name)).toEqual(['wren']);
    expect(addressed('carol ping', KG).map((h) => h.name)).toEqual(['carol']);
  });

  it('a bare handle produces the SAME routing target as the @ form (mention included)', async () => {
    const router = createRouter({ getAgents: () => DOLLY });
    const bare = await router.resolve(ev('d hola'));
    const at = await router.resolve(ev('@d hola'));
    expect(bare.being).toBe('egpt');
    expect(bare.mention).toEqual(at.mention);
    expect(bare.targets).toEqual(at.targets);
  });

  it('a surface-pinned agent still drops out: kg`s `don Pedro…` on beeper reaches nobody', async () => {
    const router = createRouter({ getAgents: () => KG });
    const beeper = await router.resolve({ ...ev('don Pedro me dijo que sí'), surface: 'beeper' });
    expect(beeper.targets).toEqual([]);
    const shell = await router.resolve({ ...ev('don Pedro me dijo que sí'), surface: SHELL_SURFACE });
    expect(shell.mesh?.being).toBe('don');
  });

  // ── THE SWITCH (operator 2026-07-27: "this addressing without the '@' must be an option, easy
  //    to turn on/off globally") — `dispatch.address_without_at`, node rung, DEFAULT TRUE.
  //
  //    The agent registry is the matcher's OTHER caller, and it receives the flag by the SAME
  //    route as its wake list: boot injects it into createRouter beside getAgents, and resolve()
  //    hands it straight to `addressed`. Nothing is read from a config inside either function. ──
  describe('address_without_at: false — the bare form is OFF at the agent registry too', () => {
    const OFF = { addressWithoutAt: false };

    it('REPRODUCE-FIRST: `d hola` addresses NOBODY with the flag off; `@d hola` still does', () => {
      expect(addressed('d hola', DOLLY, OFF)).toEqual([]);
      expect(addressed('d, ya vi', DOLLY, OFF)).toEqual([]);
      expect(addressed('@d hola', DOLLY, OFF))
        .toEqual([{ name: 'egpt', agent: DOLLY.egpt, token: 'd', atStart: true, anywhere: true }]);
      expect(addressed('@d hola', DOLLY, OFF)).toEqual(addressed('@d hola', DOLLY));
    });
    it('REPRODUCE-FIRST: the ROUTER carries it — `wren ping` reaches nobody, `@wren ping` reaches wren', async () => {
      const off = createRouter({ getAgents: () => KG, addressWithoutAt: false });
      expect((await off.resolve(ev('wren ping'))).targets).toEqual([]);
      expect((await off.resolve(ev('@wren ping'))).mesh?.being).toBe('wren');
      // …and ON (the default) is untouched: no option = today's live behaviour.
      const on = createRouter({ getAgents: () => KG });
      expect((await on.resolve(ev('wren ping'))).mesh?.being).toBe('wren');
    });
  });
});

// ── ALLOWED_USERS GATE (operator 2026-08-15): a being's OWN reachability allow-list — replaces
//    the evicted TYPE-FILE `dangerous:true` reachability mechanism (meta-engineer.yaml, gone; see
//    brainpool.mjs's confinementFor for what `dangerously_skip_permissions` still means — a
//    CAPABILITY tier only, never a reachability gate any more). Two-tier: a GLOBAL default lives NESTED under
//    agents.<handle>.conversation_defaults.allowed_users in config.yaml (already sitting on
//    hit.agent — no extra wiring); a PER-CONVERSATION override lives FLAT under conversations.yaml
//    agents.<being>.allowed_users (read via getBeing off an injected `loadState`, mirroring
//    gating.mjs) and JOINS the global default (2026-11-07: lists only ever add people). Neither
//    set = only the node's owners (operator 2026-10-26), who always pass: ev.authorized is the
//    network-level allowed_users/isSender concept, so these tests send strangers with it off. No
//    refusal text on a failed match — same silent-fallthrough convention the surface pin uses. ──
describe('router.resolve — allowed_users gate (operator 2026-08-15)', () => {
  const agents = {
    egpt: { configuration: 'egpt', handles: ['e', 'egpt'] },
    wren: { configuration: 'egpt', handles: ['wren'], conversation_defaults: { allowed_users: ['boss'] } },   // global allow-list
    don:  { configuration: 'sonnet-high', handles: ['don'] },      // ordinary local agent — regression neighbor
  };

  it('REPRODUCE-FIRST: a sender NOT on the GLOBAL allowed_users is dropped — exactly like an unmatched @token', async () => {
    const arouter = createRouter({ getAgents: () => agents });
    const r = await arouter.resolve({ ...ev('@wren do X'), authorized: false, senderId: 'stranger' });
    expect(r.being).toBeNull();
    expect(r.targets).toEqual([]);   // no refusal, no trace of @wren
  });

  it('the node\'s owner reaches it too, though not on its list: the list only adds people', async () => {
    const arouter = createRouter({ getAgents: () => agents, getConfig: () => ({ conversation_defaults: { allowed_users: ['op'] } }) });
    expect((await arouter.resolve({ ...ev('@wren do X'), authorized: false, senderId: 'op' })).being).toBe('wren');
    expect((await arouter.resolve({ ...ev('@wren do X'), authorized: true, senderId: 'stranger' })).being).toBe('wren');   // the account owner
  });

  it('a sender ON the GLOBAL allowed_users reaches the being directly', async () => {
    const arouter = createRouter({ getAgents: () => agents });
    const r = await arouter.resolve({ ...ev('@wren do X'), senderId: 'boss' });
    expect(r.being).toBe('wren');
    expect(r.mesh).toBeUndefined();
  });

  // WILDCARD (operator 2026-08-16): the literal "*" entry is an explicit "reachable by anyone"
  // escape hatch — the pairing an access_level:'all' being needs (see brainpool.mjs's
  // ACCESS-LEVEL/ALLOWED-USERS gate). Without this, "*" would just be an entry no real sender id
  // ever equals, denying EVERYONE — the opposite of the intent (the bug this fix closes).
  it('REPRODUCE-FIRST: allowed_users: ["*"] is a wildcard — ANY sender reaches the being', async () => {
    const ag = { egpt: agents.egpt, wren: { configuration: 'egpt', handles: ['wren'], conversation_defaults: { allowed_users: ['*'] } } };
    const arouter = createRouter({ getAgents: () => ag });
    expect((await arouter.resolve({ ...ev('@wren hi'), senderId: 'anyone-at-all' })).being).toBe('wren');
    expect((await arouter.resolve({ ...ev('@wren hi'), senderId: null })).being).toBe('wren');
  });

  // REGRESSION: an ordinary, non-wildcard list still gates exactly as before — only 'boss'
  // reaches wren, everyone else reaches nobody (same shape as the wildcard test
  // above, proving the "*" branch didn't loosen the plain-list case).
  it('REGRESSION: allowed_users: ["boss"] (no wildcard) still gates on the exact entry — others are denied', async () => {
    const arouter = createRouter({ getAgents: () => agents });
    expect((await arouter.resolve({ ...ev('@wren hi'), senderId: 'boss' })).being).toBe('wren');
    expect((await arouter.resolve({ ...ev('@wren hi'), authorized: false, senderId: 'someone-else' })).being).toBeNull();
  });

  it('shortChatId normalizes both sides: a legacy full-form config entry matches a short delivered sender id', async () => {
    const ag = { egpt: agents.egpt, wren: { configuration: 'egpt', handles: ['wren'], conversation_defaults: { allowed_users: ['!abc:beeper.local'] } } };
    const arouter = createRouter({ getAgents: () => ag });
    expect((await arouter.resolve({ ...ev('@wren hi'), senderId: 'abc' })).being).toBe('wren');
    expect((await arouter.resolve({ ...ev('@wren hi'), authorized: false, senderId: 'someone-else' })).being).toBeNull();
  });

  it('a being with NEITHER tier set answers only its owners (operator 2026-10-26)', async () => {
    const arouter = createRouter({ getAgents: () => agents });
    expect((await arouter.resolve({ ...ev('@don hi'), senderId: 'op' })).being).toBe('don');
    expect((await arouter.resolve({ ...ev('@don hi'), authorized: false, senderId: 'nobody-in-particular' })).being).toBeNull();
    expect((await arouter.resolve({ ...ev('@don hi'), authorized: false, senderId: null })).being).toBeNull();
  });

  it('a PER-CONVERSATION allowed_users list JOINS the global default (2026-11-07): both lists reach, a stranger does not', async () => {
    const state = { contacts: { whatsapp: { CHAT: { slug: 'chat', agents: { wren: { allowed_users: ['other'] } } } } } };
    const arouter = createRouter({ getAgents: () => agents, loadState: async () => state });
    const base = { ...ev('@wren hi'), authorized: false, surface: 'whatsapp', chatId: 'CHAT' };
    // 'boss' is on the GLOBAL list and this conversation's list ADDED 'other' — not replaced.
    expect((await arouter.resolve({ ...base, senderId: 'boss' })).being).toBe('wren');
    expect((await arouter.resolve({ ...base, senderId: 'other' })).being).toBe('wren');
    expect((await arouter.resolve({ ...base, senderId: 'stranger' })).being).toBeNull();
  });

  it('other addressed targets in the SAME message survive: a dropped @wren hit does not affect a co-addressed @don hit', async () => {
    const open = { ...agents, don: { ...agents.don, conversation_defaults: { allowed_users: ['*'] } } };
    const arouter = createRouter({ getAgents: () => open });
    const r = await arouter.resolve({ ...ev('@wren and @don, both please'), authorized: false, senderId: 'stranger' });
    expect(r.targets.map((t) => t.being)).toEqual(['don']);
  });

  it('no loadState injected (default) → per-conversation overrides are never consulted, only the global tier — today\'s behaviour for a caller that supplies nothing', async () => {
    const bare = createRouter({ getAgents: () => agents });
    expect((await bare.resolve({ ...ev('@wren hi'), senderId: 'boss' })).being).toBe('wren');
    expect((await bare.resolve({ ...ev('@wren hi'), authorized: false, senderId: 'stranger' })).being).toBeNull();
  });
});

// voiceWakeTokens — the SPOKEN counterpart to wakeTokens (operator 2026-08-09). UNLIKE
// wakeTokens, there is NO map-key fallback: an agent with no `voice_handles` (or an explicit
// empty list) wakes on NO spoken alias — silence-by-default.
describe('voiceWakeTokens — voice_handles, no map-key fallback (silence-by-default)', () => {
  it('declared voice_handles are lowercased and returned', () => {
    expect(voiceWakeTokens({ voice_handles: ['Perrito', 'Perro'] })).toEqual(['perrito', 'perro']);
  });
  it('ABSENT voice_handles → empty list — unlike wakeTokens, no map-key fallback', () => {
    expect(voiceWakeTokens({ handles: ['e', 'egpt'] })).toEqual([]);
    expect(voiceWakeTokens({})).toEqual([]);
    expect(voiceWakeTokens(undefined)).toEqual([]);
  });
  it('an EXPLICIT empty voice_handles is also silence, same as absent', () => {
    expect(voiceWakeTokens({ voice_handles: [] })).toEqual([]);
  });
  it('blank/falsy entries are filtered, matching wakeTokens\' own behaviour', () => {
    expect(voiceWakeTokens({ voice_handles: ['perrito', '', null, undefined] })).toEqual(['perrito']);
  });
});

// ── addressed({ isVoice }) — a spoken alias wakes ONLY at the START of the transcript.
//
//    A NON-persona agent's voice_handles reach the router at all since 2026-08-30 (before that,
//    voice-wake was wired in exactly ONE place — boot.mjs's persona-only voiceWakeWords, gating
//    ONLY the bridge's own mentionStatus call — so no non-persona agent had any path to wake by
//    spoken alias). They arrived through mentionHitsAnywhere, matching ANYWHERE in the sentence,
//    and THAT is what this block now locks shut.
//
//    THE BUG (operator 2026-09-09): a whisper transcript carries no '@', so the spoken list was
//    given an anywhere-match while an @handle's bare form has always been START ONLY. Live, that
//    asymmetry woke beings on ordinary Spanish words — `rey` ("king") is one of ken's spoken
//    names and `perro` ("dog") is one of E's, so "el rey de españa" and "tengo un perro grande"
//    each woke somebody mid-sentence. ONE RULE now: the spoken list runs through the SAME
//    mentionHits the @handle path uses and only its `atStart` hits count. A voice hit therefore
//    IS a start hit — { atStart: true, anywhere: true }, the identical shape a leading @handle
//    yields — so mention-direct and mention both wake on it, and neither wakes mid-sentence.
//
//    THE START IS THE TRANSCRIPT'S, NOT THE BODY'S: a voice note reaches the router with its body
//    already marked `(voice transcription, Ns) …` (incoming-media.voiceTranscriptBody), so the
//    marker comes off before the start-anchored scan. Without that no spoken alias could ever sit
//    at position 0 and voice wake would be DEAD, not fixed. ──
describe('addressed({ isVoice }) — a spoken alias wakes only at the START (operator 2026-09-09)', () => {
  // The LIVE shape (config.yaml, 2026-09-09) — the config that made this bite.
  const agents = {
    egpt: { configuration: 'egpt-haiku', handles: ['e', 'egpt'], voice_handles: ['perro', 'perrito'] },
    ken:  { configuration: 'egpt-ken', handles: ['king', 'ken', 'k'], voice_handles: ['king', 'ken', 'rey'] },
    wren: { configuration: 'sonnet-high', handles: ['wren'], voice_handles: ['wren', 'ren'] },
    plain: { configuration: 'sonnet-high', handles: ['p'] },   // NO voice_handles — silence by default
  };
  const mark = (t) => `(voice transcription, 4s) ${t}`;   // the real body shape (voiceTranscriptBody)

  it('REPRODUCE-FIRST: an ordinary word that happens to be a spoken name wakes NOBODY mid-sentence', () => {
    expect(addressed('el rey de españa fue famoso', agents, { isVoice: true })).toEqual([]);
    expect(addressed('tengo un perro grande', agents, { isVoice: true })).toEqual([]);
    expect(addressed('so anyway ren can you check that', agents, { isVoice: true })).toEqual([]);
  });

  it('the SAME alias at the START still wakes, carrying atStart:true — a voice hit IS a start hit', () => {
    expect(addressed('rey, hola', agents, { isVoice: true }))
      .toEqual([{ name: 'ken', agent: agents.ken, token: 'rey', atStart: true, anywhere: true }]);
    expect(addressed('perrito ven', agents, { isVoice: true }))
      .toEqual([{ name: 'egpt', agent: agents.egpt, token: 'perrito', atStart: true, anywhere: true }]);
    expect(addressed('ren revisá esto', agents, { isVoice: true }))
      .toEqual([{ name: 'wren', agent: agents.wren, token: 'ren', atStart: true, anywhere: true }]);
  });

  it("the START is the TRANSCRIPT's — the `(voice transcription, Ns)` marker never hides it", () => {
    expect(addressed(mark('rey, hola'), agents, { isVoice: true }))
      .toEqual([{ name: 'ken', agent: agents.ken, token: 'rey', atStart: true, anywhere: true }]);
    expect(addressed('(voice transcription) perrito ven', agents, { isVoice: true }))
      .toEqual([{ name: 'egpt', agent: agents.egpt, token: 'perrito', atStart: true, anywhere: true }]);
    expect(addressed(mark('el rey de españa fue famoso'), agents, { isVoice: true })).toEqual([]);
    expect(addressed(mark('tengo un perro grande'), agents, { isVoice: true })).toEqual([]);
  });

  it('the boundary rules ride along unchanged — a spoken name glued into a longer word is not an address', () => {
    expect(addressed('reyes magos vienen', agents, { isVoice: true })).toEqual([]);
    expect(addressed('perrito', agents, { isVoice: true }))
      .toEqual([{ name: 'egpt', agent: agents.egpt, token: 'perrito', atStart: true, anywhere: true }]);
  });

  it('an agent with NO voice_handles is untouched — silence by default, and its @handle still works', () => {
    expect(addressed('plain hola', agents, { isVoice: true })).toEqual([]);   // the map KEY is not a token (handles: [p])
    expect(addressed('p hola', agents, { isVoice: true }))
      .toEqual([{ name: 'plain', agent: agents.plain, token: 'p', atStart: true, anywhere: true }]);
  });

  it('a text handle (@wren) and a voice alias (ren) in the same message dedup to ONE entry, atStart true', () => {
    expect(addressed('@wren and also ren are you there', agents, { isVoice: true }))
      .toEqual([{ name: 'wren', agent: agents.wren, token: 'wren', atStart: true, anywhere: true }]);
  });

  it('REGRESSION: isVoice omitted/false is byte-identical — the @/bare handle path never consults voice_handles', () => {
    expect(addressed('@wren ping', agents)).toEqual([{ name: 'wren', agent: agents.wren, token: 'wren', atStart: true, anywhere: true }]);
    expect(addressed('@wren ping', agents, { isVoice: false })).toEqual([{ name: 'wren', agent: agents.wren, token: 'wren', atStart: true, anywhere: true }]);
    expect(addressed('ren ping', agents, { isVoice: false })).toEqual([]);
    expect(addressed('ren ping', agents)).toEqual([]);
    expect(addressed('rey, hola', agents)).toEqual([]);
    expect(addressed('el rey de españa fue famoso', agents)).toEqual([]);
  });

  it('the router itself: a spoken alias at the start routes to the being, mid-sentence reaches nobody', async () => {
    const router = createRouter({ getAgents: () => agents });
    expect((await router.resolve({ body: mark('rey, hola'), isVoice: true, authorized: true })).being).toBe('ken');
    expect((await router.resolve({ body: mark('ren revisá esto'), isVoice: true, authorized: true })).being).toBe('wren');
    expect((await router.resolve({ body: mark('el rey de españa fue famoso'), isVoice: true, authorized: true })).targets).toEqual([]);
  });
});

// ── fallback_handle — ONE conditional wake token, gated on CHAT MEMBERSHIP (operator 2026-08-31).
//
//    THE PRODUCTION PROBLEM: kg and do stopped sharing one Beeper account. `do` now runs on a
//    second account (+1 555…, "Rodz") and carries a relay agent `e` forwarding to ekg.kg — so @e is
//    ANSWERED by kg's brain but POSTED from a visibly different account, which is the whole point.
//    The cost: `e` became a handle on do ONLY, so in every chat the 347 account is not a member of
//    — most of the operator's chats, and EVERY room, which is not a Beeper chat at all — @e reached
//    nobody and he had to type @ekg.
//
//    THE RULE: the agent additionally wakes on its fallback handle, but ONLY where `unless_present`
//    is NOT a participant. Where that identity IS present the token belongs to the other account's
//    agent and this node stays silent — which is what stops one @e waking two spines. Membership
//    (static, knowable locally) not liveness ("did do answer?", a timeout on every message).
//
//    The token flows through THE ONE matcher (wakeTokens/addressed), never a parallel one; the
//    guard is applied in resolve() beside the surface pin and the allowed_users gate, which are the
//    other two post-match filters. ──
describe('fallback_handle — a conditional wake token gated on membership (operator 2026-08-31)', () => {
  // `assistant` is a bystander with no mode: a MISSED @e reaches nobody (targets: []).
  const AGENTS = {
    assistant: { configuration: 'sonnet-high', handles: ['a'] },
    egpt: { configuration: 'sonnet-high', handles: ['ekg', 'egptkg'], fallback_handle: { handle: 'e', unless_present: '+15550100002' } },
  };
  const chat = (body, extra = {}) => ({ body, surface: 'whatsapp', chatId: '!grp', senderId: 'op', authorized: true, ...extra });
  // A spy for the injected membership seam: records what was asked, answers what the test says.
  const seam = (answer) => {
    const asked = [];
    return { asked, fn: async (identity, ev) => { asked.push({ identity, chatId: ev?.chatId }); return typeof answer === 'function' ? answer(identity, ev) : answer; } };
  };

  it('REPRODUCE-FIRST: @e in a chat the peer is NOT in wakes the local agent (it reached nobody before)', async () => {
    const s = seam(false);
    const r = await createRouter({ getAgents: () => AGENTS, isPresent: s.fn }).resolve(chat('@e can you check this'));
    expect(r.being).toBe('egpt');                       // the fallback handle woke the agent…
    expect(r.targets).toHaveLength(1);                  // …and nothing else
    expect(s.asked).toEqual([{ identity: '+15550100002', chatId: '!grp' }]);   // asked EXACTLY the declared identity
  });

  it('REPRODUCE-FIRST: @e in a chat the peer IS in does NOT wake it — the token is the other account\'s', async () => {
    const s = seam(true);
    const r = await createRouter({ getAgents: () => AGENTS, isPresent: s.fn }).resolve(chat('@e can you check this'));
    expect(r.targets).toEqual([]);                      // dropped exactly as if the @token never matched
    expect(s.asked).toHaveLength(1);                    // the membership question WAS asked (it is not asked at all today)
  });

  it('A ROOM has no participants, so the peer is DEFINITELY absent: @e works there with NO membership call', async () => {
    const s = seam(() => { throw new Error('a room must never reach the membership seam'); });
    const r = await createRouter({ getAgents: () => AGENTS, isPresent: s.fn })
      .resolve({ body: '@e can you please execute translation script?', surface: SHELL_SURFACE, chatId: 'acim', senderId: 'op', authorized: true });
    expect(r.being).toBe('egpt');
    expect(s.asked).toEqual([]);   // decided locally — a room is not a Beeper chat, there is nothing to query
  });

  it('the DECLARED handles are unconditional — @ekg never consults membership', async () => {
    const s = seam(true);   // peer present: irrelevant to a real handle
    const r = await createRouter({ getAgents: () => AGENTS, isPresent: s.fn }).resolve(chat('@ekg ping'));
    expect(r.being).toBe('egpt');
    expect(s.asked).toEqual([]);
  });

  // FAILURE MODE (justified at the guard in router.mjs): UNKNOWN ⇒ SILENT. The token belongs to the
  // other account's agent and is only borrowed; on no evidence it goes back to its owner, because
  // the opposite failure re-creates the live two-spines-answer-one-@egpt bug, loudly, in a group.
  it('membership UNKNOWN (null) ⇒ the agent does NOT wake, and the reason is logged loudly', async () => {
    const lines = [];
    const r = await createRouter({ getAgents: () => AGENTS, isPresent: async () => null, onLog: (m) => lines.push(m) }).resolve(chat('@e hola'));
    expect(r.targets).toEqual([]);
    expect(lines.join('\n')).toMatch(/fallback_handle.*NOT woken.*\+15550100002/s);
  });

  it('a THROWING membership lookup is the same unknown — silent, logged, never a crashed resolve', async () => {
    const lines = [];
    const r = await createRouter({ getAgents: () => AGENTS, isPresent: async () => { throw new Error('beeper down'); }, onLog: (m) => lines.push(m) }).resolve(chat('@e hola'));
    expect(r.targets).toEqual([]);
    expect(lines.join('\n')).toMatch(/beeper down/);
    expect(lines.join('\n')).toMatch(/NOT woken/);
  });

  it('ONE membership answer per resolve() call, never per hit — two guarded agents, one lookup', async () => {
    const two = {
      assistant: { configuration: 'sonnet-high', handles: ['a'] },
      egpt: { handles: ['ekg'], fallback_handle: { handle: 'e', unless_present: '+15550100002' } },
      wren: { handles: ['wren'], fallback_handle: { handle: 'w', unless_present: '+15550100002' } },
    };
    const s = seam(false);
    const r = await createRouter({ getAgents: () => two, isPresent: s.fn }).resolve(chat('@e and @w both'));
    expect(r.targets.map((t) => t.being)).toEqual(['egpt', 'wren']);
    expect(s.asked).toHaveLength(1);   // memoized for the whole call, like the conv-state read
  });

  it('no guarded token in the message ⇒ NO membership lookup at all (the gate is the token, not the config)', async () => {
    const s = seam(false);
    const router = createRouter({ getAgents: () => AGENTS, isPresent: s.fn });
    await router.resolve(chat('just talking'));
    await router.resolve(chat('@a hola'));
    await router.resolve(chat('@nobody hola'));
    expect(s.asked).toEqual([]);
  });

  it('the guard runs LAST — a hit already dropped by allowed_users costs no lookup', async () => {
    const gated = {
      assistant: { configuration: 'sonnet-high', handles: ['a'] },
      egpt: { handles: ['ekg'], fallback_handle: { handle: 'e', unless_present: '+15550100002' }, conversation_defaults: { allowed_users: ['someone-else'] } },
    };
    const s = seam(false);
    const r = await createRouter({ getAgents: () => gated, isPresent: s.fn }).resolve(chat('@e hola', { authorized: false }));
    expect(r.targets).toEqual([]);
    expect(s.asked).toEqual([]);
  });

  it('a DECLARED handle beats another agent\'s fallback for the same token (unconditional wins over conditional)', async () => {
    const clash = {
      assistant: { configuration: 'sonnet-high', handles: ['a'] },
      egpt: { handles: ['ekg'], fallback_handle: { handle: 'e', unless_present: '+15550100002' } },
      ed: { handles: ['e'] },   // owns @e outright
    };
    const s = seam(false);
    const r = await createRouter({ getAgents: () => clash, isPresent: s.fn }).resolve(chat('@e hola'));
    expect(r.being).toBe('ed');
    expect(s.asked).toEqual([]);
  });

  // fallbackWake — BOTH fields required. A `handle` with no `unless_present` would be an
  // unconditional extra wake token, which is what `handles:` is for; promoting a half-written
  // declaration to one is how a second spine starts answering. Fail closed.
  it('a half-written declaration is IGNORED, never half-honoured', async () => {
    expect(fallbackWake(AGENTS.egpt)).toEqual({ handles: ['e'], unlessPresent: '+15550100002' });   // a plain string is a ONE-element list (operator 2026-09-01)
    expect(fallbackWake({ fallback_handle: { handle: 'e' } })).toBeNull();
    expect(fallbackWake({ fallback_handle: { unless_present: '+1347' } })).toBeNull();
    expect(fallbackWake({ fallback_handle: 'e' })).toBeNull();
    expect(fallbackWake({ fallback_handle: ['e'] })).toBeNull();
    expect(fallbackWake({})).toBeNull();
    const half = { assistant: { handles: ['a'] }, egpt: { handles: ['ekg'], fallback_handle: { handle: 'e' } } };
    const s = seam(false);
    expect((await createRouter({ getAgents: () => half, isPresent: s.fn }).resolve(chat('@e hola'))).targets).toEqual([]);
    expect(s.asked).toEqual([]);
  });

  // kg's REAL shape, asserted on addressed().
  const KG = { egpt: { configuration: 'sonnet-high', handles: ['ekg', 'egptkg'], fallback_handle: { handle: 'e', unless_present: '+15550100002' } } };

  it('the fallback token rides THE ONE matcher: withFallback:true puts @e in the vocabulary, carrying its guard', () => {
    expect(addressed('@e hola', KG, { withFallback: true }))
      .toEqual([{ name: 'egpt', agent: KG.egpt, token: 'e', atStart: true, anywhere: true, unlessPresent: '+15550100002' }]);
    // …and it inherits every protection a real handle has (bare form, mid-sentence, glued-token, case)
    expect(addressed('e hola', KG, { withFallback: true }).map((h) => h.name)).toEqual(['egpt']);
    expect(addressed('please @E look', KG, { withFallback: true }).map((h) => h.name)).toEqual(['egpt']);
    expect(addressed('write me@e.com please', KG, { withFallback: true })).toEqual([]);
    expect(addressed('e hola', KG, { withFallback: true, addressWithoutAt: false })).toEqual([]);
  });

  it('withFallback is OPT-IN: mesh.mjs / heartbeat-loader.mjs (which have no chat, so cannot answer the guard) see the vocabulary unchanged', () => {
    expect(addressed('@e hola', KG)).toEqual([]);
    expect(addressed('@e hola', KG, { withFallback: false })).toEqual([]);
    expect(addressed('@ekg hola', KG).map((h) => h.name)).toEqual(['egpt']);   // declared handles unaffected
  });

  // ── THE REGRESSION LOCK: an agent with NO fallback_handle must resolve EXACTLY as it did before
  //    this feature existed — same targets, and NO added IO. This is the main risk of the change. ──
  it('REGRESSION: an agents block with no fallback_handle never touches the membership seam and resolves identically', async () => {
    const plain = {
      egpt: { configuration: 'sonnet-high', handles: ['e', 'egpt'] },
      don: { configuration: 'relay', relay_channel: 'Rodz' },
      wren: { configuration: 'sonnet-high', handles: ['wren'] },
    };
    const s = seam(() => { throw new Error('no fallback_handle is declared — nothing may ask about membership'); });
    const wired = createRouter({ getAgents: () => plain, isPresent: s.fn });
    const bare = createRouter({ getAgents: () => plain });   // the pre-change router
    for (const body of ['@e hola', '@egpt hola', 'e hola', '@wren ping', '@don ping', '@e and @wren and @don', '@nobody hi', 'just talking', '']) {
      expect(await wired.resolve(chat(body)), body).toEqual(await bare.resolve(chat(body)));
    }
    expect(s.asked).toEqual([]);
    // …and the matcher itself is untouched with or without the flag when nothing declares a fallback
    for (const body of ['@e hola', '@wren ping', 'just talking']) {
      expect(addressed(body, plain, { withFallback: true })).toEqual(addressed(body, plain));
    }
  });
});

// ── `handle:` IS A LIST (operator 2026-09-01) — ONE peer agent's WHOLE address set behind ONE
//    guard. kg and do reach each other's persona through a relay agent gated by fallback_handle,
//    and a persona answers to more than one name: do's to `d` AND `don`, kg's to `e` AND `egpt`.
//    With one token per fallback the operator got `@don` working in 1:1s while `@d` reached
//    nobody — "'d' is not enabled as wake word on 1:1s" — because String(['d','don']) is the
//    single token 'd,don', which nothing can ever type.
//
//    EVERY token carries the SAME unless_present, because the list is one peer's ADDRESSES, not
//    several independent policies: one identity in the chat pre-empts the whole set. ──
describe('fallback_handle — `handle:` accepts a LIST of tokens (operator 2026-09-01)', () => {
  const PEER = '+15550100002';
  // kg's shape for reaching do: a RELAY agent carrying do's persona's WHOLE address set, gated on
  // do's own account being absent (where do IS present, do hears @d/@don directly and answers).
  const AGENTS = {
    egpt: { configuration: 'sonnet-high', handles: ['ekg', 'egptkg'] },
    // `handles: []` — a COMPLETE, empty declared list: this relay's ONLY addresses are the
    // conditional ones, which is the shape a borrowed handle set has (nothing is unconditional).
    don: { configuration: 'relay', relay_channel: 'Rodz', handles: [], fallback_handle: { handle: ['d', 'don'], unless_present: PEER } },
  };
  const chat = (body) => ({ body, surface: 'whatsapp', chatId: '!grp', senderId: 'op', authorized: true });
  const seam = (answer) => { const asked = []; return { asked, fn: async (identity) => { asked.push(identity); return answer; } }; };
  const route = async (body, answer = false, agents = AGENTS) => {
    const s = seam(answer);
    const r = await createRouter({ getAgents: () => agents, isPresent: s.fn }).resolve(chat(body));
    return { r, asked: s.asked };
  };

  it('REPRODUCE-FIRST: @d reaches the relay where the peer is absent (before, only @don did — `d` reached nobody)', async () => {
    const { r, asked } = await route('@d hola');
    expect(r.being).toBeNull();                 // a relay agent: forwarded, not answered locally
    expect(r.mesh.being).toBe('don');
    expect(asked).toEqual([PEER]);              // …after asking EXACTLY the one declared identity
  });

  it('the OTHER token of the same list still works — one list, not a replacement', async () => {
    const { r } = await route('@don hola');
    expect(r.mesh.being).toBe('don');
  });

  it('EVERY token in the list carries the SAME guard: peer present ⇒ neither @d nor @don wakes it', async () => {
    for (const body of ['@d hola', '@don hola']) {
      const { r, asked } = await route(body, true);
      expect(r.targets, body).toEqual([]);      // dropped exactly as if the @token never matched
      expect(asked, body).toEqual([PEER]);
    }
  });

  it('both tokens ride THE ONE matcher, each carrying the guard (no parallel scan)', () => {
    expect(addressed('@d hola', AGENTS, { withFallback: true }))
      .toEqual([{ name: 'don', agent: AGENTS.don, token: 'd', atStart: true, anywhere: true, unlessPresent: PEER }]);
    expect(addressed('@don hola', AGENTS, { withFallback: true }))
      .toEqual([{ name: 'don', agent: AGENTS.don, token: 'don', atStart: true, anywhere: true, unlessPresent: PEER }]);
    // …and each inherits every protection a declared handle has (bare form, mid-sentence, glued)
    expect(addressed('d hola', AGENTS, { withFallback: true }).map((h) => h.name)).toEqual(['don']);
    expect(addressed('please @D look', AGENTS, { withFallback: true }).map((h) => h.name)).toEqual(['don']);
    expect(addressed('mail me@d.com', AGENTS, { withFallback: true })).toEqual([]);
    expect(addressed('@d hola', AGENTS)).toEqual([]);   // still OPT-IN
  });

  it('blank entries are dropped; an ALL-blank list is the same as NO fallback (fail closed)', async () => {
    expect(fallbackWake({ fallback_handle: { handle: ['', ' ', 'd'], unless_present: PEER } })).toEqual({ handles: ['d'], unlessPresent: PEER });
    expect(fallbackWake({ fallback_handle: { handle: [], unless_present: PEER } })).toBeNull();
    expect(fallbackWake({ fallback_handle: { handle: ['', '  '], unless_present: PEER } })).toBeNull();
    expect(fallbackWake({ fallback_handle: { handle: ['d', 'd', 'D'], unless_present: PEER } })).toEqual({ handles: ['d'], unlessPresent: PEER });
    expect(fallbackWake({ fallback_handle: { handle: ['d'] } })).toBeNull();   // still BOTH fields required
    const blank = { egpt: { handles: ['ekg'] }, don: { relay_channel: 'Rodz', handles: [], fallback_handle: { handle: ['', ' '], unless_present: PEER } } };
    const { r, asked } = await route('@d hola', false, blank);
    expect(r.targets).toEqual([]);
    expect(asked).toEqual([]);   // no token entered the vocabulary, so nothing asked about membership
  });

  it('a DECLARED handle claims ONE token of the list without disarming the others', async () => {
    const clash = { ...AGENTS, dd: { handles: ['d'] } };   // some other agent owns @d outright
    expect((await route('@d hola', false, clash)).r.being).toBe('dd');
    expect((await route('@don hola', false, clash)).r.mesh.being).toBe('don');   // the rest of the list is untouched
  });

  // ── THE REGRESSION LOCK: a plain STRING handle — the live config on BOTH nodes today — must
  //    resolve byte-identically, list support or not. This is the change's main risk. ──
  it('REGRESSION: a plain-STRING handle is a one-element list and routes identically', async () => {
    const str = { egpt: { handles: ['ekg'] }, don: { relay_channel: 'Rodz', handles: [], fallback_handle: { handle: 'don', unless_present: PEER } } };
    const one = { egpt: { handles: ['ekg'] }, don: { relay_channel: 'Rodz', handles: [], fallback_handle: { handle: ['don'], unless_present: PEER } } };
    // (the `agent` ride-along is the fixture object itself, so compare the matcher's FINDINGS)
    const found = (body, ag) => addressed(body, ag, { withFallback: true }).map(({ agent, ...rest }) => rest);
    for (const body of ['@don hola', '@d hola', '@ekg hola', 'don hola', '@nobody hi', 'just talking']) {
      expect(await route(body, false, str), body).toEqual(await route(body, false, one));
      expect(found(body, str), body).toEqual(found(body, one));
    }
    expect((await route('@don hola', false, str)).r.mesh.being).toBe('don');
    expect((await route('@d hola', false, str)).r.targets).toEqual([]);   // a string is ONE token — `d` is not in it
  });
});

// ── fallback_handle ON THE PERSONA — the guard's verdict has to reach the GATE (operator
//    2026-08-31). Every test above puts the fallback on a NON-persona agent, where targetFor's
//    local-agent branch mints the mention from the matcher's own per-agent findings. kg's LIVE
//    config puts it on the PERSONA, which was the one branch that kept the BRIDGE's ev.mention —
//    and the bridge computes atE from `wakeWords` (boot.mjs, wakeTokens: DECLARED handles only),
//    which cannot know the fallback token exists. (Since 2026-10-23 there is no persona branch:
//    every named hit carries the matcher's own mention.)
//
//    THE LIVE FAILURE: `@ekg estás?` in a 1:1 was answered, `@e estás?` in the SAME chat was
//    silent, logged `(atE=false)` — with the membership guard having already said the peer is
//    absent. resolve() returned `{ being: 'egpt', mention: <atE=false> }` either way, so a
//    guard-PASSED hit and a guard-DROPPED fall-through were indistinguishable: the feature was a
//    no-op for the persona, and invisibly so.
//
//    So these assert the thing that actually matters — does the message PRODUCE A REPLY — by
//    running the routed mention through the REAL gate (auto-mode replyAllowed, the same call
//    gating.decide makes), with ev.mention built by the REAL bridge chain rather than hardcoded. ──
describe('fallback_handle on the PERSONA — from the bridge\'s atE to the reply gate (operator 2026-08-31)', () => {
  const PEER = '+15550100002';
  // kg's LIVE shape: the persona ITSELF carries the fallback.
  const KG = { egpt: { configuration: 'sonnet-high', handles: ['ekg', 'egptkg'], fallback_handle: { handle: 'e', unless_present: PEER } } };

  // ev.mention exactly as it is built LIVE, never hardcoded: boot.mjs hands the limb
  // wakeTokens(persona) — declared handles only — the limb runs mentionStatus over it
  // (beeper.mjs), and identity.mjs stamps the result as ev.mention. Reproducing the chain here
  // means these break if any rung of it changes shape, instead of silently testing a fiction.
  const inbound = (body, { chatId = '!dm', surface = 'whatsapp', replyToBot = false } = {}) => {
    const st = mentionStatus(body, wakeTokens('egpt', KG.egpt));
    return { body, surface, chatId, senderId: 'op', authorized: true, mention: { atEStart: st.atEStart, atEAnywhere: st.atEAnywhere, replyToBot } };
  };
  // Route it, then ask the REAL gate whether a reply is emitted, in the node's default mode.
  const ask = async (body, { present = false, agents = KG, mode = 'mention', ...evOpts } = {}) => {
    const asked = [];
    const isPresent = async (identity, e) => { asked.push({ identity, chatId: e?.chatId }); return typeof present === 'function' ? present(identity, e) : present; };
    const ev = inbound(body, evOpts);
    const r = await createRouter({ getAgents: () => agents, isPresent }).resolve(ev);
    return { being: r.being, mention: r.mention, replies: replyAllowed(mode, r.mention ?? {}), asked, ev };
  };

  it('REPRODUCE-FIRST: the bridge alone judges @e unaddressed — this is the atE=false in the live log', () => {
    expect(inbound('@e estás?').mention).toEqual({ atEStart: false, atEAnywhere: false, replyToBot: false });
    expect(inbound('@ekg estás?').mention).toEqual({ atEStart: true, atEAnywhere: true, replyToBot: false });
  });

  it('REPRODUCE-FIRST: @e in a 1:1 the peer is NOT in reaches the persona AND produces a reply', async () => {
    const r = await ask('@e estás?', { present: false });
    expect(r.being).toBe('egpt');
    expect(r.asked).toEqual([{ identity: PEER, chatId: '!dm' }]);   // the guard was consulted…
    expect(r.replies).toBe(true);                                    // …and its YES reached the gate
    expect(r.mention).toMatchObject({ atEStart: true, atEAnywhere: true, replyToBot: false });
  });

  it('THE DOUBLE-ANSWER LOCK: @e in a GROUP the peer IS in must not wake the persona', async () => {
    const r = await ask('@e estás?', { present: true, chatId: '!grp' });
    expect(r.replies).toBe(false);            // silent — the token is the other account's here
    expect(r.being).toBeNull();
    expect(r.asked).toHaveLength(1);
  });

  it('@ekg is UNAFFECTED in both — a declared handle is unconditional and costs no lookup', async () => {
    for (const present of [false, true]) {
      const r = await ask('@ekg estás?', { present, chatId: present ? '!grp' : '!dm' });
      expect(r.being, `present=${present}`).toBe('egpt');
      expect(r.replies, `present=${present}`).toBe(true);
      expect(r.asked, `present=${present}`).toEqual([]);
      expect(r.mention, `present=${present}`).toEqual({ atEStart: true, atEAnywhere: true, replyToBot: false });
    }
  });

  it('membership UNKNOWN ⇒ silent, exactly like the peer being present (the token goes back to its owner)', async () => {
    const r = await createRouter({ getAgents: () => KG, isPresent: async () => null })
      .resolve(inbound('@e estás?', { chatId: '!grp' }));
    expect(replyAllowed('mention', r.mention ?? {})).toBe(false);
  });

  it('A ROOM is a definite absence: @e wakes the persona there with NO membership call', async () => {
    const r = await ask('@e can you please execute translation script?', {
      surface: SHELL_SURFACE, chatId: 'acim',
      present: () => { throw new Error('a room must never reach the membership seam'); },
    });
    expect(r.being).toBe('egpt');
    expect(r.replies).toBe(true);
    expect(r.asked).toEqual([]);
  });

  it('the flags are the matcher\'s REAL findings, so mention-direct keeps its meaning', async () => {
    expect((await ask('@e estás?')).mention).toMatchObject({ atEStart: true });
    expect(replyAllowed('mention-direct', (await ask('@e estás?')).mention)).toBe(true);
    // mid-sentence: anywhere, never atStart — so a mention-direct chat still stays silent
    const mid = await ask('hola gente @e mira esto');
    expect(mid.mention).toMatchObject({ atEStart: false, atEAnywhere: true });
    expect(replyAllowed('mention', mid.mention)).toBe(true);
    expect(replyAllowed('mention-direct', mid.mention)).toBe(false);
  });
});

// ── unless_peer_alive — the fallback gated on the PEER SPINE, not on membership ──
// (operator 2026-09-02) Two spines fit on one machine now: Session 0 holds the agent's
// Beeper, Session 1 the operator's. On a forced restart only S0 exists, because S1
// needs a human to log in — so S0 assumes the peer's handle while the peer is absent
// and gives it back when it returns. "Is my peer alive?" is an OBSERVATION, so no
// message passes between the two spines to decide it.
//
// Same rule as unless_present, different predicate. In the operator's topology they
// name one fact (S1 is always `an`, S0 always Rodz), so a fallback carries one or the
// other; both are accepted, and if both appear BOTH must permit.
describe('fallback_handle — unless_peer_alive (operator 2026-09-02)', () => {
  const AGENTS = {
    assistant: { handles: ['a'] },
    egpt: { handles: ['ekg'], fallback_handle: { handle: ['e', 'egpt'], unless_peer_alive: 23376 } },
  };
  const chat = (body) => ({ body, surface: 'whatsapp', chatId: '!grp', senderId: 'op', authorized: true });
  // alive: true | false | null(unknown)
  const liveness = (alive) => { const asked = []; return { asked, fn: (port) => { asked.push(port); return alive; } }; };

  it('parses a port, and rejects one that is not a port', () => {
    expect(fallbackWake({ fallback_handle: { handle: 'e', unless_peer_alive: 23376 } }))
      .toEqual({ handles: ['e'], unlessPeerAlive: 23376 });
    for (const bad of [0, -1, 65536, 'abc', null, undefined, 1.5]) {
      expect(fallbackWake({ fallback_handle: { handle: 'e', unless_peer_alive: bad } })).toBe(null);
    }
  });

  // An unconfigured predicate must add NO field — a fallback carrying only
  // unless_present returns exactly the object it always did.
  it('adds no field when it is not declared', () => {
    expect(fallbackWake({ fallback_handle: { handle: 'e', unless_present: '+1' } }))
      .toEqual({ handles: ['e'], unlessPresent: '+1' });
  });

  it('the token rides THE ONE matcher and carries its liveness guard', () => {
    expect(addressed('@e hola', AGENTS, { withFallback: true }))
      .toEqual([{ name: 'egpt', agent: AGENTS.egpt, token: 'e', atStart: true, anywhere: true, unlessPeerAlive: 23376 }]);
  });

  // THE RESTART CASE: no S1 process, so S0 answers.
  it('peer DEAD → the handle is assumed', async () => {
    const l = liveness(false);
    const r = await createRouter({ getAgents: () => AGENTS, isPeerAlive: l.fn }).resolve(chat('@e hola'));
    expect(r.being).toBe('egpt');
    expect(l.asked).toEqual([23376]);   // asked about exactly the declared port
  });

  // THE LOGIN CASE: S1 is back, so S0 goes quiet — dropped as if the token never matched.
  it('peer ALIVE → the handle stays its owner\'s', async () => {
    const l = liveness(true);
    const r = await createRouter({ getAgents: () => AGENTS, isPeerAlive: l.fn }).resolve(chat('@e hola'));
    expect(r.targets).toEqual([]);
  });

  // Fail-safe: anything but a definite `false` leaves the handle alone. Silence is the
  // cheap direction; a double answer is not.
  it('peer liveness UNKNOWN → silent', async () => {
    const l = liveness(null);
    const r = await createRouter({ getAgents: () => AGENTS, isPeerAlive: l.fn }).resolve(chat('@e hola'));
    expect(r.targets).toEqual([]);
  });

  it('a throwing liveness seam is treated as unknown, not as dead', async () => {
    const r = await createRouter({
      getAgents: () => AGENTS,
      isPeerAlive: () => { throw new Error('probe exploded'); },
    }).resolve(chat('@e hola'));
    expect(r.targets).toEqual([]);
  });

  // FAIL-CLOSED, the same rule the membership guard follows: a guard nobody can
  // evaluate must never wake anything.
  it('declared but NO liveness seam wired → never woken', async () => {
    const r = await createRouter({ getAgents: () => AGENTS }).resolve(chat('@e hola'));
    expect(r.targets).toEqual([]);
  });

  // Both predicates: BOTH must permit. Only ever a config the operator would not write
  // (the two name one fact in his topology), but the safe reading is the cheap one.
  describe('both predicates declared', () => {
    const BOTH = {
      assistant: { handles: ['a'] },
      egpt: { handles: ['ekg'], fallback_handle: { handle: 'e', unless_present: '+15550100002', unless_peer_alive: 23376 } },
    };
    const present = (v) => async () => v;

    it('peer dead AND identity absent → woken', async () => {
      const r = await createRouter({ getAgents: () => BOTH, isPresent: present(false), isPeerAlive: () => false }).resolve(chat('@e hola'));
      expect(r.being).toBe('egpt');
    });
    it('peer dead but identity PRESENT → silent', async () => {
      const r = await createRouter({ getAgents: () => BOTH, isPresent: present(true), isPeerAlive: () => false }).resolve(chat('@e hola'));
      expect(r.targets).toEqual([]);
    });
    it('identity absent but peer ALIVE → silent', async () => {
      const r = await createRouter({ getAgents: () => BOTH, isPresent: present(false), isPeerAlive: () => true }).resolve(chat('@e hola'));
      expect(r.targets).toEqual([]);
    });
  });

  // A DECLARED handle is unconditional and never consults liveness — the escape hatch
  // that makes a wrong verdict cost one retyped token instead of a lost message.
  it('a declared handle is untouched by the guard', async () => {
    const l = liveness(true);
    const r = await createRouter({ getAgents: () => AGENTS, isPeerAlive: l.fn }).resolve(chat('@ekg hola'));
    expect(r.being).toBe('egpt');
    expect(l.asked).toEqual([]);
  });
});

// A QUOTE-REPLY TO A BEING'S OWN POST ADDRESSES THAT BEING (operator 2026-09-16, "make it wake
// structurally, not by reading the body"). The bridge reads the quoted post's invisible frame
// (`kg/ken`) into ev.replyToBeing; the router turns it into ONE MORE HIT in addressed()'s list, so it
// is filtered exactly like a handle hit — never a second branch.
describe('router.resolve — a quote-reply to a being\'s own post addresses that being (operator 2026-09-16)', () => {
  const agents = {
    egpt: { configuration: 'sonnet-high', handles: ['e', 'egpt'] },
    ken: { configuration: 'sonnet-high', handles: ['ken'], name: 'Ken' },
    _note: 'a comment key, never routable',
  };
  const router = (over = {}, reg = agents) => createRouter({ getAgents: () => reg, ...over });
  const quoting = (being, body = 'qué opinas?', over = {}) => ({
    body, surface: 'whatsapp', chatId: '!g', senderId: 'op', authorized: true, replyToBeing: being,
    mention: { atEStart: false, atEAnywhere: false, replyToBot: being != null }, ...over,
  });
  const beings = (r) => r.targets.map((t) => t.being);

  it('THE REPRODUCTION: a reply to ken\'s post with no handle wakes ken — even in a mention-direct chat', async () => {
    const r = await router().resolve(quoting('ken'));
    expect(beings(r)).toEqual(['ken']);
    expect(r.mention.replyToBot).toBe(true);                   // targetFor used to hardcode false for every non-persona hit
    expect(r.address).toBe(null);                              // nothing to take off the prompt: no handle opened it
    expect(replyAllowed('mention-direct', r.mention)).toBe(true);
    expect(replyAllowed('mention', r.mention)).toBe(true);
  });

  it('a reply to ken AND a handle for E: both addressed; a reply to ken that also names ken is ONE target carrying the reply', async () => {
    expect(beings(await router().resolve(quoting('ken', '@egpt y vos?')))).toEqual(['egpt', 'ken']);
    const once = await router().resolve(quoting('ken', 'gracias ken'));   // named mid-sentence: alone, a mention-direct gate stays silent
    expect(beings(once)).toEqual(['ken']);
    expect(replyAllowed('mention-direct', once.mention)).toBe(true);
  });

  it('the reply hit passes the SAME post-match filters a handle hit does: connection gate, allowed_users, surface pin', async () => {
    const otherEar = await router({ inboundOf: () => 'primary' }).resolve(quoting('ken', 'x', { connection: 'secondary' }));
    expect(beings(otherEar)).not.toContain('ken');
    const restricted = { ...agents, ken: { ...agents.ken, conversation_defaults: { allowed_users: ['someone-else'] } } };
    expect(beings(await router({}, restricted).resolve(quoting('ken', 'x', { authorized: false })))).not.toContain('ken');
    const pinned = { ...agents, ken: { ...agents.ken, surface: 'shell' } };
    expect(beings(await router({}, pinned).resolve(quoting('ken')))).not.toContain('ken');
  });

  it('LOCK: a reply to a human or a system line (no being), or to a being with no agent here, addresses nobody new', async () => {
    expect(beings(await router().resolve(quoting(null)))).toEqual([]);
    expect(beings(await router().resolve(quoting('zed', 'x', { mention: { atEStart: false, atEAnywhere: false, replyToBot: false } })))).toEqual([]);
    expect(beings(await router().resolve(quoting('_note')))).toEqual([]);
    expect(addressed('qué opinas?', agents)).toEqual([]);      // no replyToBeing → the matcher is unchanged
  });
});

// reply_default (operator 2026-11-11): a quote-reply to THIS node's bot whose quoted post names no being
// (no stamp) goes to the conversation's `reply_default` being, if it is in the arrival chat.
describe('router.resolve — reply_default: the being taking an unstamped reply to the bot', () => {
  const agents = {
    egpt: { configuration: 'sonnet-high', handles: ['e', 'egpt'] },
    ken: { configuration: 'sonnet-high', handles: ['ken'], name: 'Ken' },
  };
  const stateWith = (entry) => ({ contacts: { telegram: { '-100': { slug: 'g', ...entry } } } });
  const router = (entry, reg = agents) => createRouter({ getAgents: () => reg, getConfig: () => ({ node_name: 'n1' }), loadState: async () => stateWith(entry) });
  const reply = (over = {}) => ({
    body: 'y esto?', surface: 'telegram', chatId: '-100', senderId: 'op', authorized: true,
    replyToBeing: null, replyToNode: 'n1',
    mention: { atEStart: false, atEAnywhere: false, replyToBot: true }, ...over,
  });
  const beings = (r) => r.targets.map((t) => t.being);
  const mine = { reply_default: 'ken', agents: { ken: { mode: 'mention' }, egpt: { mode: 'mention' } } };

  it('an unstamped reply to the bot addresses the reply_default being, as a reply (mention mode admits it)', async () => {
    const r = await router(mine).resolve(reply());
    expect(beings(r)).toEqual(['ken']);
    expect(r.mention.replyToBot).toBe(true);
    expect(replyAllowed('mention', r.mention)).toBe(true);
  });

  it('a reaction to an unstamped bot post takes the same default', async () => {
    expect(beings(await router(mine).resolve(reply({ kind: 'reaction', body: '👍' })))).toEqual(['ken']);
  });

  it('reply_default naming a being not in the chat addresses nobody', async () => {
    expect(beings(await router({ ...mine, reply_default: 'zed' }).resolve(reply()))).toEqual([]);
  });

  it('a stamped reply goes to the stamped being, never the default', async () => {
    expect(beings(await router(mine).resolve(reply({ replyToBeing: 'egpt' })))).toEqual(['egpt']);
  });

  it('a reply to a human message, or to another node\'s post, does not take the default', async () => {
    const human = reply({ mention: { atEStart: false, atEAnywhere: false, replyToBot: false }, replyToNode: null });
    expect(beings(await router(mine).resolve(human))).toEqual([]);
    expect(beings(await router(mine).resolve(reply({ replyToNode: 'other' })))).toEqual([]);
  });

  it('LOCK: no reply_default → an unstamped reply to the bot addresses nobody, as before', async () => {
    expect(beings(await router({ agents: mine.agents }).resolve(reply()))).toEqual([]);
  });
});

// NO DEFAULT AGENT (operator 2026-10-22/23): every local being on/auto in this chat takes the line
// after the named hits, each being once; nobody → no target; `receives` false only when all are off.
describe('router.resolve — beings taken by their on/auto mode (operator 2026-10-22/23)', () => {
  const agents = {
    egpt: { configuration: 'egpt', handles: ['e', 'egpt'] },
    wren: { configuration: 'wren', handles: ['wren'] },
    don: { configuration: 'relay', relay_channel: 'Rodz' },
  };
  const routerIn = (modes) => createRouter({
    getAgents: () => agents,
    loadState: async () => ({ contacts: { whatsapp: { '!g': { slug: 'g', agents: Object.fromEntries(Object.entries(modes).map(([b, mode]) => [b, { mode }])) } } } }),
  });
  const line = (body) => ({ ...ev(body), surface: 'whatsapp', chatId: '!g', senderId: 'op', authorized: true });

  it('an on being is appended after the named hits, taken by its mode', async () => {
    const r = await routerIn({ wren: 'on' }).resolve(line('@e and @don, hola'));
    expect(r.targets.map((t) => t.being ?? t.mesh.being)).toEqual(['egpt', 'don', 'wren']);
    expect(r.targets[2]).toEqual({ being: 'wren', mention: {}, address: null, fallthrough: true });
    expect(r.being).toBe('egpt');
  });

  it('a being named AND on is one target — its named one', async () => {
    const r = await routerIn({ wren: 'on' }).resolve(line('@wren hola'));
    expect(r.targets).toEqual([{ being: 'wren', mention: { atEStart: true, atEAnywhere: true, replyToBot: false }, address: 'wren' }]);
  });

  it('auto takes an unnamed line like on; with nobody on/auto it reaches nobody but is received', async () => {
    expect((await routerIn({ egpt: 'auto' }).resolve(line('buenas'))).targets)
      .toEqual([{ being: 'egpt', mention: {}, address: null, fallthrough: true }]);
    expect(await routerIn({ egpt: 'mention' }).resolve(line('buenas'))).toMatchObject({ being: null, targets: [], receives: true });
  });

  it('receives is false only when every local being here is off', async () => {
    expect((await routerIn({ egpt: 'off', wren: 'off' }).resolve(line('buenas'))).receives).toBe(false);
    expect((await routerIn({ egpt: 'off' }).resolve(line('buenas'))).receives).toBe(true);
  });
});

describe('router.resolve — an edit addresses by its NEW text (operator 2026-12-17)', () => {
  const agents = { om: { handles: ['om'], configuration: 'sonnet-high' }, em: { handles: ['em'], configuration: 'sonnet-high' } };
  const router = createRouter({ getAgents: () => agents });
  const edit = (o, n, extra = {}) => ({ ...ev(`edited #m1\n    - ${o}\n    + ${n}`), kind: 'edit', ...extra });

  it('edit om→em wakes em (bare handle at start of the new text), not om', async () => {
    const r = await router.resolve(edit('om yo uso tp link cloud', 'em yo uso tp link cloud'));
    expect(r.being).toBe('em');
    expect(r.mention).toMatchObject({ atEStart: true });
  });
  it('the old side alone never addresses', async () => {
    const r = await router.resolve(edit('om yo uso tp link cloud', 'yo uso tp link cloud'));
    expect(r.being).toBeNull();
  });
  it('a deletion stays unaddressed; a reaction still passes no text', async () => {
    expect((await router.resolve({ ...ev('deleted #m1 "em hola"'), kind: 'edit' })).being).toBeNull();
    expect((await router.resolve({ ...ev('em hola'), kind: 'reaction' })).being).toBeNull();
  });
});
