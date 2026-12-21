// tests/skeletons.test.mjs — the shipped paste-ready templates in config/skeletons/
// must never rot: config/skeletons/heartbeats.yaml has to parse as YAML AND every
// entry has to pass the heartbeat loader's OWN parse (frequency/when + command/script_path),
// so a skeleton the operator copies always loads. Runs the real loader collect()
// against the parsed block (no profile touched — all fakes).
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as YAML from 'yaml';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver, parseEntityConfig } from '../src/spine/config-resolver.mjs';
import { CONFIG_SCHEMA } from '../config/config-schema.mjs';
import { AUTO_MODES } from '../src/auto-mode.mjs';
import { ROOM_MEMBER_STATES, ROOM_MEMBER_KINDS } from '../src/room-core.mjs';
import { parseWarmBlock } from '../src/spine/brainpool.mjs';
import { ACTION_VERBS, parseReplyActions } from '../src/spine/reply-actions.mjs';
import { parseTranscriptionConfig } from '../src/transcription-service.mjs';
import { parse as parseConvState, getContact, getBeing, residentsOf } from '../src/conversations-state.mjs';
import { nodesOf } from '../src/tools/beeper-whoami.mjs';
import { browserUploadsOn } from '../src/rooms-file.mjs';

const SKELETON = fileURLToPath(new URL('../config/skeletons/heartbeats.yaml', import.meta.url));
const CONFIG_SKELETON = fileURLToPath(new URL('../config/skeletons/config.yaml', import.meta.url));
const ACTIONS_CARD   = fileURLToPath(new URL('../config/skeletons/room/10-actions.md', import.meta.url));
const CONV_SKELETON = fileURLToPath(new URL('../config/skeletons/conversations.yaml', import.meta.url));
const CONVCFG_SKELETON = fileURLToPath(new URL('../config/skeletons/room/config.yaml', import.meta.url));
const BROWSERS_SKELETON = fileURLToPath(new URL('../config/skeletons/browsers.yaml', import.meta.url));

describe('config/skeletons/heartbeats.yaml', () => {
  const text = readFileSync(SKELETON, 'utf8');

  it('parses as YAML and carries a heartbeats: block', () => {
    const doc = YAML.parse(text);
    expect(doc).toBeTypeOf('object');
    expect(doc.heartbeats).toBeTypeOf('object');
    const block = parseEntityConfig(text).heartbeats;
    expect(Object.keys(block).length).toBeGreaterThan(0);
  });

  it('every entry passes the loader parse: the when one-shot arms, the recurring one has a cadence, script_path expands', async () => {
    const block = parseEntityConfig(text).heartbeats;
    const loader = createHeartbeatLoader({
      resolver: createConfigResolver({
        getConfig: () => ({ default_time_zone: 'America/New_York', heartbeats: block }),
        egptHome: '/home', io: { writeFile: async () => {}, mkdir: async () => {} },
      }),
      aliveMs: 0, procCwd: '/checkout', egptHome: '/home',
      io: { writeFile: async () => {}, mkdir: async () => {} },
      // well before any example `when:` so the one-shot is armed, not stale
      now: () => Date.UTC(2026, 0, 1),
    });
    const { entries } = await loader.collect();
    // no entry was dropped — every skeleton entry normalized cleanly
    expect(entries.length).toBe(Object.keys(block).length);

    const when = entries.find((e) => e.whenMs != null);
    expect(when, 'skeleton should demo a when: one-shot').toBeTruthy();
    expect(when.fired).toBe(false);

    const freq = entries.find((e) => e.everyMs != null);
    expect(freq, 'skeleton should demo a frequency: recurring entry').toBeTruthy();
    expect(freq.everyMs).toBeGreaterThan(0);

    // the one-shot demoes script_path → expanded to a textecute command
    expect(when.action.scriptPath).toBeTruthy();
    expect(when.action.command).toContain('textecute.mjs');
  });
});

// The actions CARD is the only thing that tells a model which limbs it has. If it
// advertises a verb the parser does not accept, the model emits that line in good
// faith, parseReplyActions refuses it, and it reaches the chat as literal prose --
// which is how a retired `/delete` limb kept being offered long after the code
// dropped it (operator 2026-08-24: "evict delete from action, even from bridge.
// there is no use case for deletion"). Card and code are pinned together here.
describe('config/skeletons/room/10-actions.md (the limbs card)', () => {
  const card = readFileSync(ACTIONS_CARD, 'utf8');
  const advertised = [...card.matchAll(/^\s*\/([a-z]+)/gim)].map((m) => m[1].toLowerCase());

  it('advertises at least one limb (the card has not been emptied)', () => {
    expect(advertised.length).toBeGreaterThan(0);
  });

  it('advertises ONLY verbs parseReplyActions accepts', () => {
    const unknown = [...new Set(advertised)].filter((v) => !ACTION_VERBS.has(v));
    expect(unknown).toEqual([]);
  });

  it('does NOT offer a delete limb', () => {
    expect(ACTION_VERBS.has('delete')).toBe(false);
    expect(advertised).not.toContain('delete');
  });

  it('does NOT offer a transcribe limb (reverted 2026-10-16: audio enters through the bridge)', () => {
    expect(ACTION_VERBS.has('transcribe')).toBe(false);
    expect(advertised).not.toContain('transcribe');
    const { run, prose } = parseReplyActions('/transcribe desktop/court.wma', { surface: 'whatsapp', chatId: 'c' });
    expect(run).toEqual([]);
    expect(prose).toContain('/transcribe desktop/court.wma');
  });

  it('every advertised verb actually parses as an action, not as prose', () => {
    const sample = { react: '/react #1 x', reply: '/reply #1 hi', media: '/media a.png', edit: '/edit #1 hi', question: '/question #1 hi', ask: '/ask hi' };
    for (const verb of new Set(advertised)) {
      const line = sample[verb];
      expect(line, `no sample line for advertised verb /${verb}`).toBeTruthy();
      const { prose } = parseReplyActions(line, { surface: 'whatsapp', chatId: 'c' });
      expect(prose.trim(), `/${verb} fell through to prose`).toBe('');
    }
  });
});

describe('config/skeletons/config.yaml', () => {
  const text = readFileSync(CONFIG_SKELETON, 'utf8');

  it('parses as YAML into an object', () => {
    const doc = YAML.parse(text);
    expect(doc).toBeTypeOf('object');
    expect(doc).not.toBeNull();
  });

  it('every top-level key it SETS (uncommented) is registered in CONFIG_SCHEMA', () => {
    // The skeleton can never drift from the schema: a key set here that /config
    // does not know about would be rejected as 'unknown' on a fresh install.
    // The `signal` surface block (peer of whatsapp/telegram) is now registered in
    // CONFIG_SCHEMA, so it no longer needs a known-pending exemption.
    const doc = YAML.parse(text);
    const keys = Object.keys(doc);
    // sanity: the skeleton actually sets the core keys (not an empty parse)
    expect(keys).toContain('limbs');    // limbs.beeper: the beeper accounts block (replaced top-level beeper_token, operator 2026-07-09; under limbs: since 0049)
    expect(keys).not.toContain('beeper');
    expect(keys.length).toBeGreaterThanOrEqual(4);
    for (const key of keys) {
      expect(CONFIG_SCHEMA, `skeleton sets "${key}" but it is not in CONFIG_SCHEMA`).toHaveProperty(key);
    }
  });

  // The COMMENTED blocks need their own coherence check, because the assertion above can only see
  // keys the file SETS. Configuring here is uncommenting (the same ruling conversations.yaml is
  // held to below), so a commented example has to be live YAML at the right indent — not prose
  // that happens to start with '#'. This strips the '#' exactly as an operator would and runs the
  // REAL reader over the result, so the example cannot drift from what the tool accepts.
  it('the commented egpt_nodes example uncomments into a block the topology tool actually reads', () => {
    expect(CONFIG_SCHEMA, 'the skeleton teaches egpt_nodes, so it must be registered').toHaveProperty('egpt_nodes');
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l.trim() === '# egpt_nodes:');
    expect(at, 'the skeleton no longer carries the egpt_nodes example').toBeGreaterThan(-1);
    const block = [];
    for (let i = at; i < lines.length && lines[i].startsWith('#'); i++) block.push(lines[i].replace(/^# ?/, ''));

    const doc = YAML.parse(block.join('\n'));
    expect(Object.keys(doc)).toEqual(['egpt_nodes']);
    const { self, peers, notes } = nodesOf(doc);
    expect(notes, 'the shipped example must not itself be a misconfiguration').toEqual([]);
    expect(self).toMatchObject({ name: 'KG', ip: '192.0.2.11' });
    // The peer demoes an explicit host:, which is THE way in — an off-LAN node has no useful ip.
    expect(peers.map((p) => ({ host: p.host, name: p.name }))).toEqual([{ host: 'do.example.net', name: 'DO' }]);
  });

  it('ships egpt_nodes COMMENTED OUT — one node needs no topology at all', () => {
    expect(YAML.parse(text).egpt_nodes).toBeUndefined();
  });

  // HARD RENAME account_peers → peer_nodes (operator 2026-09-07): no alias, so a skeleton still
  // teaching the old spelling would hand a fresh install a key nothing reads — a silently
  // never-echoing node, exactly the class the boot assertion exists to kill.
  it('teaches the co-account peer set as peer_nodes, and the old account_peers spelling is GONE', () => {
    expect(CONFIG_SCHEMA, 'the skeleton teaches peer_nodes, so it must be registered').toHaveProperty('peer_nodes');
    expect(CONFIG_SCHEMA, 'account_peers was hard-renamed — no alias survives').not.toHaveProperty('account_peers');
    expect(text, 'the skeleton still names account_peers').not.toMatch(/account_peers/);
    const at = text.split('\n').findIndex((l) => l.trim() === '# peer_nodes: [kg, do]');
    expect(at, 'the skeleton no longer carries the peer_nodes example').toBeGreaterThan(-1);
    expect(YAML.parse('peer_nodes: [kg, do]')).toEqual({ peer_nodes: ['kg', 'do'] });   // uncomments into live YAML
  });

  it('ships the agents registry uncommented, and no longer sets default_brain (agent configuration supersedes)', () => {
    const doc = YAML.parse(text);
    // agents is the shipped centerpiece now (operator 2026-07-02) — the persona agent
    expect(doc.agents?.egpt).toMatchObject({
      configuration: { type: 'ccode', model: 'sonnet', effort: 'high', personality: 'egpt' },
      handles: ['e', 'egpt', 'ekg'],
    });
    // default_brain / persona_name are gone from the skeleton (new-config-only)
    expect(Object.keys(doc)).not.toContain('default_brain');
    expect(Object.keys(doc)).not.toContain('persona_name');
  });

  // The three shipped characters, and the handle convention the operator fixed: handles are
  // ALWAYS explicit (the map key never wakes on its own), and the full form is <letter><node_name>
  // — so on the skeleton's `node_name: kg` that is ekg / kkg / wkg. Rename the node, rename these.
  it('ships exactly the three characters E / K / W, each with explicit <letter><node_name> handles', () => {
    const doc = YAML.parse(text);
    expect(Object.keys(doc.agents)).toEqual(['egpt', 'ken', 'wren']);
    const node = String(doc.node_name).trim();
    for (const [key, letter] of [['egpt', 'e'], ['ken', 'k'], ['wren', 'w']]) {
      const a = doc.agents[key];
      expect(Array.isArray(a.handles), `${key} must declare handles explicitly`).toBe(true);
      expect(a.handles, `${key} is missing its <letter><node_name> handle`).toContain(`${letter}${node}`);
      expect(a.handles).toContain(letter);
      expect(a.name, `${key} runs turns, so it must declare a name: or its replies stamp blank`).toBeTruthy();
    }
    // no default agent (2026-10-22): the skeleton marks none
    expect(Object.entries(doc.agents).filter(([, a]) => a && Object.hasOwn(a, 'default'))).toEqual([]);
  });

  // Each character carries its OWN personality, which is only possible on the inline-map form:
  // a string `configuration:` names a shared config/agents/<model>-<effort>.yaml, and those
  // shipped defs carry no personality: at all (brains.mjs never merges an inline map with a file).
  it('each character points at a shipped personality file, and the identities exist', () => {
    const doc = YAML.parse(text);
    for (const key of ['egpt', 'ken', 'wren']) {
      const cfgn = doc.agents[key].configuration;
      expect(cfgn, `${key}.configuration must be an inline map to carry a personality`).toBeTypeOf('object');
      expect(cfgn.personality, `${key} declares no personality`).toBe(key === 'egpt' ? 'egpt' : key);
      expect(cfgn.type).toBe('ccode');
      expect(existsSync(fileURLToPath(new URL(`../config/skeletons/agents/identities/${cfgn.personality}.md`, import.meta.url))),
        `no shipped identity file for ${cfgn.personality}`).toBe(true);
    }
  });
});

// A new install's docs are its skeletons: every top-level key ships an example, set or commented.
describe('config/skeletons/*.yaml — every CONFIG_SCHEMA key has an example', () => {
  const SKELETONS_DIR = fileURLToPath(new URL('../config/skeletons/', import.meta.url));
  const all = readdirSync(SKELETONS_DIR).filter((f) => f.endsWith('.yaml'))
    .map((f) => readFileSync(`${SKELETONS_DIR}${f}`, 'utf8')).join('\n');
  const NO_EXAMPLE = {
    theme: 'unread; --theme flag',
    show_prompts: 'read by nothing',
    unix_paths: 'read by nothing',
    tz_label: 'read by nothing',
    heartbeat: 'read by nothing',
    local_llm: 'no spawner reads it',
    beeper_token: 'superseded by limbs.beeper',
    echo_priority: 'superseded by peer_priority',
    rooms: 'read by nothing',
    emojis: 'read by nothing',
    room: 'read by nothing',
    mirror: 'read by nothing',
    brains: 'read by nothing',
    tools: 'not wired from config',
    streaming: 'read by nothing',
    join: 'retired 2026-10-25',
    end: 'command doc, no keys',
  };

  it('every key appears in some skeleton, except the exempt ones', () => {
    const missing = Object.keys(CONFIG_SCHEMA)
      .filter((k) => !Object.hasOwn(NO_EXAMPLE, k))
      .filter((k) => !new RegExp(`^[ \\t#]*${k}:`, 'm').test(all));
    expect(missing, 'add a commented example to the skeleton it belongs in').toEqual([]);
  });

  it('every exempt key is still in CONFIG_SCHEMA', () => {
    expect(Object.keys(NO_EXAMPLE).filter((k) => !Object.hasOwn(CONFIG_SCHEMA, k))).toEqual([]);
  });
});

// ── the TWO per-conversation files (operator 2026-07-26) ────────────────────
// The ruling was that every conversation option must be documented and commented,
// and that the two files must stop being conflated:
//   config/skeletons/conversations.yaml        → the REGISTRY (one entry per chat)
//   config/skeletons/room/config.yaml  → the per-conversation FOLDER config
// NOTE the CONFIG_SCHEMA rule above does NOT extend here: that test guards
// config/skeletons/config.yaml, whose keys ARE the /config namespace. These two
// describe DIFFERENT files with their own key spaces (`contacts:` / `members:` …),
// none of which is a CONFIG_SCHEMA key. Do not generalize that assertion onto them.
// What these lock instead is that the documented option names + enums still match
// what the code actually reads.
describe('config/skeletons/conversations.yaml (the registry)', () => {
  const text = readFileSync(CONV_SKELETON, 'utf8');

  it('the example entry resolves through the REAL readers', () => {
    // Not "does it parse" — does the shape the skeleton teaches actually resolve.
    const state = parseConvState(text);
    const c = getContact(state, 'whatsapp', 'EXAMPLE_CHAT_ID');
    expect(c).toBeTruthy();
    expect(c.slug).toBe('some-group-2606291919');   // derived from conversation_path
    expect(c.entry.home_dir).toBeTruthy();

    const b = getBeing(state, 'whatsapp', 'EXAMPLE_CHAT_ID', 'egpt');
    expect(b.present).toBe(true);                   // the documented agent block is real
    expect(b.threadId).toBe(null);

    // Only the documented agent is a resident — no phantom from a flat key.
    expect(residentsOf(c.entry)).toEqual(['egpt']);
  });

  it('uncommenting an option yields something the real readers honor', () => {
    // The whole point of the ruling: configuring = uncommenting. So the commented
    // lines have to be live YAML at the right indent, not prose that happens to
    // start with '#'. Strip the '#' from the option lines an operator would.
    const on = (t, key) => t.replace(new RegExp(`^(\\s*)#(${key}:.*)$`, 'm'), '$1$2');
    let t = text;
    for (const k of ['posts_back_delay_ms', 'loop_guard', 'privileged_browser', 'warm', 'mode', 'send_to_egpt', 'handles']) t = on(t, k);

    const state = parseConvState(t);
    const entry = getContact(state, 'whatsapp', 'EXAMPLE_CHAT_ID').entry;
    // the flat pair — read by src/spine/transcription.mjs and src/spine/boot.mjs
    expect(entry.posts_back_delay_ms).toBe(-1);
    expect(entry.loop_guard).toEqual({ inbound: { turns: -1 } });
    // read by src/spine/being-link.mjs through the config resolver; uploads are per browser group (browsers.yaml)
    expect(entry.privileged_browser).toBe(true);
    expect(text).not.toMatch(/browser_uploads/);
    // read by brainpool keepsWarm through the config resolver (the warm pool's keepWarm)
    expect(parseWarmBlock(entry).keep).toBe(true);

    // the per-agent pair — read by getBeing → src/spine/gating.mjs
    const b = getBeing(state, 'whatsapp', 'EXAMPLE_CHAT_ID', 'egpt');
    expect(AUTO_MODES).toContain(b.mode);
    // read by getBeing → src/spine/router.mjs agentsInChat (per-chat handles)
    expect(b.handles).toEqual(['ekg']);

    // and it must not have grown a phantom resident in the process
    expect(residentsOf(entry)).toEqual(['egpt']);
  });

  it('every reply mode it names is a real AUTO_MODES token, and it names them all', () => {
    // The mode line is the one enum an operator copies verbatim; if AUTO_MODES
    // gains or loses a token the skeleton must say so.
    const line = text.split('\n').find((l) => l.includes('how this agent wakes here'));
    expect(line, 'the mode one-liner should still be there').toBeTruthy();
    const named = line.split(':').pop().split('|').map((s) => s.trim());
    expect(named.sort()).toEqual([...AUTO_MODES].sort());
  });

  it('points at the OTHER file by path, and warns that comments here are erased', () => {
    expect(text).toContain('conversations/<surface>/<slug>/config.yaml');
    expect(text).toContain('config/skeletons/room/config.yaml');
    expect(text).toMatch(/COMMENTS YOU ADD HERE DO NOT SURVIVE/);
  });
});

describe('config/skeletons/browsers.yaml', () => {
  const text = readFileSync(BROWSERS_SKELETON, 'utf8');
  const at = (t) => ({ path: 'browsers.yaml', read: () => t });

  it('as shipped every group uploads; uncommenting uploads: turns its group off', () => {
    expect(browserUploadsOn('brain', at(text))).toBe(true);
    expect(browserUploadsOn('shared', at(text))).toBe(true);
    const t = text.replace(/^# (uploads:)$/m, '$1').replace(/^# ( {2}\w+: false)$/m, '$1');
    expect(YAML.parse(t).uploads).toBeTypeOf('object');
    const [group] = Object.keys(YAML.parse(t).uploads);
    expect(browserUploadsOn(group, at(t))).toBe(false);
    expect(browserUploadsOn('shared', at(t))).toBe(true);
  });
});

describe('config/skeletons/room/config.yaml (the per-conversation folder config)', () => {
  const text = readFileSync(CONVCFG_SKELETON, 'utf8');

  it('is all-commented, and every reader takes that as "defaults"', () => {
    // Deliberate: every block here is optional, so the shipped file sets nothing
    // and each service must read it as absent rather than choke.
    expect(YAML.parse(text)).toBe(null);
    // every block reader takes the RESOLVED doc now (one parse, not one per block)
    const doc = parseEntityConfig(text);
    expect(doc).toEqual({});
    expect(parseWarmBlock(doc)).toEqual({ idleTtlMs: null, keep: false });
    // HEARD but SILENT: the all-commented skeleton opts nobody into the 👂 echo
    // (posts_back is opt-IN, operator 2026-09-13).
    expect(parseTranscriptionConfig(doc)).toEqual({ enabled: true, postsBack: false, postsBackDelayMs: null, listeningReaction: false });
    expect(doc.heartbeats).toBeUndefined();
  });

  it('the member states + kinds it documents are exactly the real ones', () => {
    const states = text.split('\n').find((l) => l.includes('state  '));
    const kinds = text.split('\n').find((l) => l.includes('kind   '));
    expect(states, 'the state one-liner should still be there').toBeTruthy();
    expect(kinds, 'the kind one-liner should still be there').toBeTruthy();
    for (const s of ROOM_MEMBER_STATES) expect(states, `state "${s}" undocumented`).toContain(s);
    for (const k of ROOM_MEMBER_KINDS) expect(kinds, `kind "${k}" undocumented`).toContain(k);
  });

  it('points at the OTHER file by path, and says comments ARE safe here', () => {
    expect(text).toContain('config/skeletons/conversations');
    expect(text).toMatch(/COMMENTS ARE SAFE HERE/);
  });
});
