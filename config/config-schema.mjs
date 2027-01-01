// config-schema.mjs — the registered TOP-LEVEL keys of an egpt v2 config.
//
// WHAT THIS IS
//   Documentation. CONFIG_SCHEMA maps every top-level key a v2 config may set —
//   the config is YAML, at EGPT_HOME/config/config.yaml (src/spine/boot.mjs
//   CONFIG_FILE, src/tools/config-io.mjs CONFIG_YAML_PATH) — to a prose
//   description of what that key does.
//
// WHAT READS IT
//   Nothing at runtime. No file under src/ imports CONFIG_SCHEMA, and no command
//   renders these strings to an operator; the values exist for the human reading
//   this file. The KEY SET is what is enforced, by exactly two tests, and both
//   assert key PRESENCE only — never the value:
//     - tests/integrity.test.mjs — scans src/spine/*.mjs for cfg.<key> and
//       getConfig().<key> reads and fails if the v2 spine reads a top-level key
//       that is not registered here.
//     - tests/skeletons.test.mjs — fails if config/skeletons/config.yaml sets a
//       top-level key that is not registered here, or a key here (bar its exempt
//       list) has no example, set or commented, in config/skeletons/*.yaml.
//   So: when the spine starts reading a new top-level key, register it here too.
//
// SHAPE
//   One multi-line template literal per key: a summary, then labelled blocks
//   (DEFAULT / ENUM / SHAPE / KEYS / BACK-COMPAT / TRAP / HISTORY / NOTE) and
//   indented sub-key bodies for nested blocks. Long, not wide, so the file stays
//   diffable and greppable — operator 2026-07-25: "i've been way long thinking
//   that config schema needs to be long rather than wide. easy to read,
//   structured yaml or whatever... it seems like a long line difficult to read".
//
// OUT OF SCOPE
//   Sub-keys of a nested block are documented inside that block's entry, not
//   registered as top-level keys of their own.

// resolveConfigKey — /config set's key resolver (src/spine/commands.mjs configCmd). Turns the
// operator's typed key into a registered dotted path, or a refusal:
//   { path }                                  resolved
//   { error: 'unregistered', message }        top segment (dotted) or the bare leaf itself
//                                              isn't in CONFIG_SCHEMA anywhere
//   { error: 'ambiguous', message, candidates } a bare leaf matches more than one block's KEYS:
//
// A dotted input (has a '.') is accepted AS-IS once its top segment is a registered top-level
// key — the tail is NOT validated against that block's KEYS: prose (not reliably parseable to
// arbitrary depth; "used as-is" is the ruling). A bare leaf with no '.' first checks whether it
// IS itself a top-level key (e.g. node_name); otherwise it is looked up in the leaf index below.
export function resolveConfigKey(input) {
  const key = String(input ?? '').trim();
  if (!key) return { error: 'unregistered', message: `"${key}" is not a registered config key` };
  if (key.includes('.')) {
    const top = key.split('.')[0];
    if (!Object.prototype.hasOwnProperty.call(CONFIG_SCHEMA, top)) {
      return { error: 'unregistered', message: `"${top}" is not a registered top-level config key` };
    }
    return { path: key };
  }
  if (Object.prototype.hasOwnProperty.call(CONFIG_SCHEMA, key)) return { path: key };
  const matches = leafIndex().get(key.toLowerCase()) ?? [];
  if (matches.length === 1) return { path: matches[0] };
  if (matches.length > 1) {
    return { error: 'ambiguous', message: `"${key}" matches more than one config key: ${matches.join(', ')} — use the full dotted path`, candidates: matches };
  }
  return { error: 'unregistered', message: `"${key}" is not a registered config key` };
}

// Lazy, memoized bare-leaf -> [<topKey>.<leaf>, ...] index, built by scanning every block's
// KEYS: section per the SHAPE convention documented above the file (a KEYS: line, then the
// indent of its first non-blank line is the base — every subsequent line AT exactly that indent
// matching a bare identifier is a leaf name; the section ends the moment a non-blank line's
// indent drops below the base).
let _leafIndex = null;
function leafIndex() {
  if (_leafIndex) return _leafIndex;
  const index = new Map();
  for (const [topKey, block] of Object.entries(CONFIG_SCHEMA)) {
    const lines = block.split('\n');
    const keysAt = lines.findIndex((l) => l.trim() === 'KEYS:');
    if (keysAt === -1) continue;
    let j = keysAt + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j >= lines.length) continue;
    const baseIndent = lines[j].match(/^(\s*)/)[1].length;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent < baseIndent) break;
      if (indent === baseIndent && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(line.trim())) {
        const leaf = line.trim();
        const dotted = `${topKey}.${leaf}`;
        const lk = leaf.toLowerCase();
        if (!index.has(lk)) index.set(lk, []);
        index.get(lk).push(dotted);
      }
    }
  }
  _leafIndex = index;
  return index;
}

export const CONFIG_SCHEMA = {
  theme: `
    Color theme name (see /themes).
  `,

  show_prompts: `
    Show the full operator prompt before each turn.
      ENUM: true | false
  `,

  unix_paths: `
    Display filesystem paths in POSIX style.
      ENUM: true | false
  `,

  tz_label: `
    Short timezone label shown next to timestamps (e.g. NYC, MAD, BEI).
      DEFAULT: the system short tz
  `,

  user_name: `
    Handle for the human typing here, shown in cross-surface mirroring as
    <user_name>@<surface>.
      DEFAULT: "egptbot"
    Override via this config key, the EGPT_USER_NAME env var, or a per-bridge
    node_name in the telegram / whatsapp blocks.
  `,

  node_name: `
    Name this node uses on the bus (e.g. home, chr1).
    Takes effect on the next shell restart.

    It also names this node's room files (transcript.<node>.md, see sync), in a URL-like form: a
    name with other characters is cleaned for that ("Leo Mac" -> leo-mac), never refused.

    REQUIRED (operator 2026-07-26: "spine doesn't boot without the invisible
    ones"). node_name IS the STRUCTURAL node signature: every frame a spine
    commits to a surface carries it TAG-ENCODED into invisible characters
    (src/node-signature.mjs), machine-readable, and the transcript decodes it
    back to a legible <node>. There is deliberately no separate signature key —
    it could only ever hold a redundant copy of this one. Absent or blank =
    boot refuses to start.

    The VISIBLE bridge_signature_open / bridge_signature_close are a SEPARATE,
    OPTIONAL layer for human eyes only; empty is fine and never blocks boot.
  `,

  node_alias: `
    Additional mesh identities this ONE node also answers to — a LIST, e.g.
    ["do","mo"]. Lets one process host several node identities.
    Takes effect on the next shell restart.

    SELF-SET (operator 2026-07-05): node_name ∪ node_alias is the node's
    SELF-set. An inbound relay envelope, or a fully-qualified @being.<name>,
    whose <name> is ANY self-name is handled LOCALLY — dispatched to the local
    being, never forwarded to ourselves — and the responder stamps the identity
    it was ADDRESSED AS (by: <being>.<self-name>; default node_name for an
    open-channel request).

    SELF-ECHO LIMIT: a node cannot relay to ITSELF across a real chat — the
    bridge suppresses a node re-seeing its own sends (src/bridges/beeper.mjs
    wasSentByUs, by the ids it sent). Genuine multi-hop transit between separate
    rooms therefore still needs distinct nodes/accounts; node_alias only
    collapses the LOCAL answering, not a real-room self-hop.
  `,

  wake_up: `
    This node's PERIODIC WAKE DUTY (operator 2026-10-08) — a scheduled task that
    wakes the machine from sleep on a fixed cadence to run ONE eGPT work cycle
    (revive the daemon if it died, let the resumed spine drain backlogs and run
    due turns), then releases so the machine sleeps again.

    READ ONLY BY setup/register-wake-duty-task.ps1 — no spine path reads this
    block; the duty itself is setup/egpt-wake-duty.ps1. It is registered here so
    the skeleton can ship it and /config does not reject it as unknown.

    KEYS:
      enabled
        DEFAULT: true
        false => the registrar REMOVES the task (same as its -Remove), so a node
        can decline the wake duty by config without deleting the block.
      frequency_minutes
        DEFAULT: 30
        The task's repeat interval, in minutes — how often the machine wakes to
        check around (heartbeats, pending interactions). The registrar's
        -RepeatMinutes flag, when passed, OVERRIDES this value.
  `,

  heartbeat: `
    Supervisor liveness config.

    KEYS:
      interval_ms
        DEFAULT: 60000
        How often the daemon writes a tic/toc beat to state/alive.txt.
      stale_seconds
        DEFAULT: 90
        The watchdog kills + respawns the daemon if the newest beat is older
        than this. Should be a few × interval_ms/1000 for margin.
  `,

  timelines_enabled: `
    The timelines switch (operator 2026-12-16). DEFAULT: false (off, nothing captured).
    /timelines on|off flips it on every node, /<handle> timelines on|off on one; it is
    written here. The first time it is on, the past is backfilled from the node's
    transcripts (see timelines).
  `,

  timelines: `
    The operator's timelines (operator 2026-12-16; src/spine/timelines.mjs). Only while
    timelines_enabled is true. The default timeline then exists with no config:
    name = the operator's name lowercased (limbs.app.operator_name, else "operator"),
    who: [operator], chats: all, nothing excluded. This block overrides it (same name) or
    adds others: a map of <name> -> one timeline. Every line the node records (any surface)
    whose sender who: names, in a chat chats: admits, is appended to
    <group folder>/timeline-<YYYY-MM-DD>.<node>.md as
      HH:MM · <network>/<chat> · #<msg id> · <text>
    (day boundary in default_time_zone). The files sit directly in the
    conversation folder of the group chat (group:, default "eGPT Timelines"), found by the
    chat id stored when the name first resolved; until the group exists it is
    ~/.egpt/timelines/<name>/ and its files move into the group folder once
    (a retired timeline/ subfolder too, under the flat names). It is a part
    of a conversation folder, so sync.chats covers it. No model is involved in capture;
    a failing write is logged once and never touches ingestion.

      who             [operator] (default) | sender names / ids. operator = the node's
                      owner on whatever surface the line arrived (router.isOwner).
      chats           all (default) | [chat names or ids] | { exclude: [chat names or ids] }
      names           extra display names the backfill reads as the operator (transcripts
                      carry names, not ids; the timeline name and operator_name always count)
      agent           the being that orchestrates, by handle (default: the group's own
                      being, else this node's first local being)
      group           the chat the digest goes to (default "eGPT Timelines")

    ORCHESTRATION is the being's: /timelines on seeds, in the group's conversation folder,
    heartbeats/timeline.<node>.yaml (an agent beat: frequency 3h, agent: the timeline's
    agent, else the group's default being) and scripts/timeline.<node>.x.md (from
    config/skeletons/timeline-beat.yaml and timeline-orchestrate.x.md). The being reads
    EVERY node's day files from its own cursor (timeline-cursor.<node>.json), rewrites
    timeline-map.<node>.md and replies with a digest, which the heartbeat posts in the
    group. Each node seeds its own beat, so each orchestrates separately. Seeds are never
    overwritten; /timelines off removes the beat only while unedited.

    COMMANDS (owner, in the admin chat only): /timelines on|off (every node),
    /<handle> timelines on|off (one node), /timelines (every node answers), /timelines
    <name>, /timelines update (fire the beat now).

      timelines_enabled: true
      timelines:
        an: { agent: e, group: "eGPT Timelines" }
  `,

  heartbeats: `
    Declarative heartbeat registry (operator 2026-07-01; the v2 spine,
    src/spine/heartbeat-loader.mjs) — a map of <name> -> { frequency, command }.

    ENTRY FIELDS:
      frequency
        ms (number) or a "<qty><unit>" string (ms/s/m/h, integer or decimal:
        "500ms", "1s", "30s", "5m", "1.5h"). An unparseable frequency skips the
        entry (logged, never fatal).
      command
        A SHELL line spawned on each due tick. POSIX: on Windows it runs as
        <bash> -c <command> with msys64's (else Git's) bash — never System32's
        WSL bash; no POSIX bash installed → cmd.exe, logged loudly. Elsewhere
        /bin/sh. The bash in use is  shell:  in heartbeats.readonly.yaml.
        The default alive command (boot's, or a declared alive: with no command:)
        stays on the native shell: liveness never depends on msys starting in the
        daemon's session.
      post
        "<template>" beside command: — on exit 0 with non-empty stdout, posts
        the template with {stdout} (trimmed) into the chat the beat was declared
        in. Failure or empty stdout posts nothing (logged). Invalid without
        command:, with agent:/script_path:, or on a node-level beat.
          cwd = the checkout for node-level beats (the entity folder for entity
                beats)
          env = inherit + EGPT_HOME + EGPT_QUEUE_DEPTH / EGPT_QUEUE_OLDEST_MS
                from the pump
        A still-running previous spawn skips the tick (overlap guard); a
        non-zero exit only logs.
        A command can run any script — e.g. a TEXTECUTABLE, a plain-text *.x.md
        script AI executes:
          daily: { frequency: 24h,
                   command: node src/tools/textecute.mjs reports/daily.x.md }
        runs a plain-text script on cadence (the overlap guard covers a long
        browser run).
      silent
        true → the WHOLE beat goes to eGPT Admin (config admin_channel), not the
        beat's own chat: the firing announcement AND the output (a command
        post:'s text, or an agent beat's reply) both land there, nothing in the
        own chat. Default false. admin_channel unset/unresolvable → nothing is
        posted (fail-closed) and a warning logs; it never falls back to the own
        chat. A non-boolean skips the entry.
      to
        "<chat>" on a post: or agent: beat — everything the beat posts (the
        announcement, the post: text, a turn's reply, its /media lines) goes to
        that chat instead of its own. Named like /msg's <chat> (name, slug or
        "Group/topic", case- and accent-blind), resolved when the beat fires;
        never a chatbox or a being's own chat. An agent: beat only where that
        being already answers; a command: beat only in its own conversation's
        topics/forks. Ambiguous, unknown or not allowed → FAILED, nothing posted.
        Unset = the own chat. silent: true wins over it.
      /media
        An own line "/media <path> [caption]" in a beat's output sends the file
        as media (the reply-action executor), to the beat's chat (or its to:);
        the file must sit in the BEAT's own conversation folder. A path that is
        outside it or missing makes the run FAILED. Other action lines (/reply,
        /react, /edit …) have no message to act on: stripped, not run.

    FIRING ANNOUNCEMENT (operator 2026-09-30):
      Every beat that SENDS into a chat — a post: command, an agent: turn — posts
      a one-line "🫀 <name>" notice (the beat's OWN short name, never the
      <ns>:<name> form) into that chat just before it runs, so an unattended beat
      is visible the instant it fires, not only in the run log.
      A plain command beat (no chat output) and a node-level beat (no chat) do
      not announce. With silent: true the announcement — and the output — go to
      eGPT Admin instead (see silent above).

    TRIGGER (operator 2026-07-02):
      An entry may use  when: <M/D/YYYY H:MMa | 24h | ISO>  INSTEAD of
      frequency: — a ONE-SHOT that fires once at/after that wall-clock time then
      never again. Timezone from default_time_zone, else machine local; an ISO time
      with Z or +HH:MM / -HH:MM is that exact instant and ignores the zone. Both
      frequency + when set → invalid, skipped.
      Once means once across reloads and restarts (2026-09-28): the instant it
      fired for is kept in state/heartbeats-daily.json beside the daily: rows,
      so a when: left in place never fires again; an edited when: is a new
      one-shot. Due while the node was down: daily:'s rule — up within the
      2-minute grace it fires late, once; later it is skipped (logged once per
      beat per process), never fired.
      Or  daily: "HH:MM"  (24-hour, operator 2026-09-16) — EVERY day at that
      wall-clock time, or a list  daily: ["07:00", "10:00", "13:00"]  — one beat
      with a slot at each time, each once a day (a restart late-runs only the
      latest due slot; the ledger row is then "YYYY-MM-DD HH:MM"), in
      time_zone:  (IANA name or a default_time_zone alias; absent →
      default_time_zone; invalid → entry skipped). At most once per local day
      (per slot), within the same 2-minute grace as when: — a node down through
      the window skips the day. DST follows the zone. The date each beat last
      fired lives in state/heartbeats-daily.json, so a restart or reload inside
      the window never re-fires. (frequency: 24h is anchored to registration: it
      fires at every boot and reload.) More than one trigger set → invalid,
      skipped; time_zone: without daily: → invalid, skipped.

    ACTION:
      script_path: <script.x.md>  may replace  command:  — sugar the loader
      expands to  node <src/tools/textecute.mjs> <script>  to run a
      TEXTECUTABLE. Both command + script_path set → invalid, skipped.
      WHAT THE PATH IS RELATIVE TO: the folder the beat was DECLARED in — the
      entity folder (~/.egpt/conversations/<surface>/<slug>/, a room being
      surface 'room') for an entity beat, the CHECKOUT for a node-level one.
      NOT a scripts/ subfolder: a bare  dj.x.md  means <that folder>/dj.x.md,
      and a script kept in a subfolder must say so (scripts/dj.x.md). Same root
      whichever action kind runs it. A wrong path is ENOENT on every tick — the
      beat dies before it does anything, and only the log says so.
      RENAMED (operator 2026-08-22): this key was  ai_run:  . An entry still
      carrying  ai_run:  is INVALID — skipped + logged naming the replacement,
      never silently actionless.

    WHO RUNS IT (operator 2026-08-22):
      agent: <being-id>   alongside script_path: — the beat runs as that BEING
      instead of as a bare textecute session.
        VALUE: a KEY of the  agents:  map above (egpt, pi, wren, …) — a being-id,
        NEVER a handle (@p).
      WHY: a bare script_path spawns textecute.mjs, which opens its own CLI session
      OUTSIDE the being system — no persona, no transcript, and no access_level,
      allowed_users or sandboxed. With agent: the loader dispatches a TURN
      through the same path an inbound message takes (src/spine/brainpool.mjs),
      in the conversation/room the beat was declared in, so every confinement
      gate that guards a message turn guards this one.
      The PROMPT is identical either way (textecute's own framing + the script),
      so a *.x.md script behaves the same whichever runs it.
      prompt: "<one line>"  (2026-09-16) may replace script_path: — the line is the
      turn's trigger text as is, no script file, no textecute frame. agent: needs
      exactly one of script_path: / prompt:.
      THE REPLY IS POSTED (2026-09-16) into the conversation/room, as that being
      (its stamp), said by the mouth, once — no ⏳ placeholder. An empty or "…"
      reply posts nothing; a failed turn posts nothing and logs FAILED.
      A turn beat is NOT an inbound message: it never touches gating, so a
      being with  mode: mention  runs its own beat without that making it answer
      un-addressed messages.
      INVALID (skipped + logged, like every other malformed entry):
        agent: + command:            a shell line has no being
        agent: without script_path: or prompt:
        prompt: with command: or script_path:, or without agent:
        agent: naming an unknown being
        agent: on a NODE-level beat  a turn needs an entity to run in — declare
                                     the beat in that conversation/room's own
                                     config.yaml
        a script_path that is not a *.x.md (the extension is consent, as for
                                     textecute itself)
      OVERLAP GUARD: unchanged — a still-running previous turn skips the tick and
      logs, so a slow being never stacks beats.
      check: "<shell command>"  on an agent: + prompt: beat — code looks first, the
      being is woken only for what is new. The command runs at the beat's time (after
      the browser, with browser: true; 3 min timeout; in the box for a beat a being
      wrote, as its commands do; an operator's beat with browser: true gets its chat's browser link in the check's environment, EGPT_CDP, filtered as for a boxed being and revoked when it ends). Each non-empty stdout line is an item; items seen in
      earlier runs are dropped (state/heartbeats-seen.json). Nothing new: no turn, no
      post, one log line. Else the turn runs, its prompt followed by the new items as
      data (20 shown, the rest counted). Exit non-zero, timeout, refused: the turn runs
      anyway, its prompt saying why. Items count as seen only when the turn ended well.
      Invalid: without agent: + prompt:, with command: or script_path:, or empty.
      browser: true  (2026-09-28) beside agent: — before the turn the spine
      starts its CDP browser through /chrome's own launch path (nothing launched
      when it already answers). If it will not come up the turn still runs, its
      prompt opening with one line saying why, and the log says so. browser:
      false = no browser; any other value, or browser: true without agent:, is
      invalid.

    THE DEFAULT BEAT is alive:
      When this block declares no alive, the spine injects one at boot's aliveMs
      (DEFAULT 60000) as  command: echo beat > state/alive.txt  — run with
      cwd = the profile, so the relative state/ resolves there. A plain shell
      one-liner: no hidden builtin, and the exact command is visible in
      ~/.egpt/heartbeats.readonly.yaml.
      LIVENESS IS THE FILE MTIME: any command that writes state/alive.txt is a
      valid beat, and the written content is freeform (for humans) — the daemon
      deadman only reads the file's mtime.
      The long-lived spine pid the second-daemon guard needs lives in
      state/spine.pid (written once at boot), no longer in the beat.
      A declared alive WINS entirely: its frequency applies and, if it sets
      command:, that REPLACES the default alive command.
      alive: false DISABLES the deadman — documented consequence: the supervisor
      respawn-loops with escalating backoff until the beat is restored
      (src/daemon-runtime.mjs wedge path).

    ENTITY BEATS:
      Beyond the node block, every conversation
      (conversations/<surface>/<slug>/config.yaml) — including an operator-named
      room, which is one on surface 'room' (conversations/room/<slug>/config.yaml)
      — may carry its own heartbeats: block. Entity beats are namespaced
      <surface>/<slug>:<name> so they cannot collide.

    A BEING'S OWN BEATS (<entity>/heartbeats/<name>.yaml, 2026-09-25/28):
      One file per beat, written by the being; the operator's rungs keep any name
      they declare. Every one runs BOXED OR NOT AT ALL, in three kinds:
        structural  a trigger + command: (or a bare script_path:), optionally
                    post: "{stdout}" — run by setup/sandbox-logon-launcher.ps1
                    as the conversation's pool account, cwd its room, with the
                    global_read_paths mounts; stdout posts to that chat only.
                    Refused (a FAILED run, logged) unless every being resident
                    in the conversation resolves sandboxed. A command too long
                    for the launcher's 1024-character command line runs from
                    heartbeats/<name>.command.sh, written beside the beat.
                    Every one is handed sandbox_oauth_token, as a boxed
                    turn is, when it is set; unset, a script_path: beat is
                    refused (its textecute needs it) and a command: beat
                    runs without it.
        browser     browser: true + agent: + prompt: (above)
        pure AI     agent: + prompt: — a turn, refused unless that being
                    resolves sandboxed and is not access_level: all.
      agent: + script_path: stays invalid here: the spine reads that script as
      the operator. frequency: has a 60 s floor here — finer is clamped, logged
      once per beat — so a being's file never tightens the node's tick.

    RESOLVED SET:
      At boot the spine materializes the full resolved set to
      ~/.egpt/heartbeats.readonly.yaml — at the PROFILE ROOT, beside
      config.readonly.yaml and conversations.readonly.yaml (operator 2026-07-26:
      "state/ hides too much"). A spine-written snapshot: edit config.yaml / the
      entity config.yaml and /restart, do not edit the readonly file. Every row
      carries source:, the profile-relative file it was read from. The tick
      auto-tightens to the finest cadence, floored at 500ms.
      heartbeats is the config resolver's one UNION block: an entity declaring a
      beat CONTRIBUTES one, it never replaces the node's.
      CONFIG REFRESH: a config.yaml (or entity config.yaml) edit takes effect
      automatically on the next inbound message — no restart, no file to delete.
      New chat folders / edited entity config.yaml are picked up the same way.

    Paste-ready templates live in config/skeletons/ (script.x.md,
    heartbeats.yaml).
  `,

  default_network: `
    The network a bare chat name in config is looked up on first (default
    "whatsapp"): log_to_group, admin_channel, a heartbeat's  to:  and a timeline's
    group:  — every config value that names a chat. A value may also say its network:
    <network>:<name> or <network>:<chat id>, e.g. telegram:"eGPT Timelines", tg:"eGPT
    Logs", whatsapp:Ops (the same qualifier /msg takes). A config name is matched
    exactly as written (no fuzzy match, unlike /msg), in network_order. Unset: Telegram via
    Beeper, then WhatsApp, then Telegram via the bot; two exact chats on one step resolve to nothing.

    EXAMPLE:  default_network: telegram
  `,

  config_chat: `
    How a config value that names a chat (log_to_group, admin_channel, a heartbeat's
    to:, a timeline's group:) is looked up. Read live, on each lookup. Every key is
    optional; absent = the DEFAULT shown, which is the behaviour before the key existed.
      network_order
        List. DEFAULT: [telegram, whatsapp, telegram-bot]
        The networks a BARE name is tried on, in this order, when default_network is
        unset (a set default_network, or a <network>: qualifier, wins). Names:
          telegram      Telegram through Beeper (Beeper chat ids)
          whatsapp      WhatsApp
          telegram-bot  Telegram through the bot (tg: ids)
        A name not in this list is logged once and skipped; a list with no valid name
        is the default. A network left out is never tried.
      exact
        Boolean. DEFAULT: true
        A config name must match a chat's name exactly. false: the /msg lookup, which
        takes a single fuzzy hit.

    EXAMPLE:  config_chat: { network_order: [whatsapp, telegram] }
  `,

  default_time_zone: `
    IANA time zone used to interpret timezone-less heartbeat  when:  times
    (src/spine/heartbeat-loader.mjs, operator 2026-07-02).

    VALUE: canonically an IANA zone name (preferred: "America/New_York";
    validated via Intl).

    ALIASES (case-insensitive) also accepted:
      "New York"              → America/New_York
      "ET" / "EST" / "EDT"    → America/New_York
      "CT" / "CST" / "CDT"    → America/Chicago
      "MT" / "MST" / "MDT"    → America/Denver
      "PT" / "PST" / "PDT"    → America/Los_Angeles
      "UTC" / "GMT"           → UTC

    DEFAULT: invalid or absent → the machine's local zone (an invalid value is
    logged).

    DST is handled correctly: a July time resolves at the summer offset, a
    January time at the winter offset.
  `,

  local_llm: `
    Local llama.cpp server the daemon spawns + keeps alive for @l.

    KEYS:
      enabled
        DEFAULT: on when the block is present; false to disable.
      bin
        Path to llama-server.exe.
      cwd
        DEFAULT: the bin dir, so the exe finds its sibling DLLs.
      model_path
        GGUF.
      port
        DEFAULT: 11434 — must match siblings.l.url.
      threads
        DEFAULT: 8
      extra_args
        Array, e.g. ["-c","16384","--jinja","--reasoning","off"].
      agentic
        DEFAULT: false
        When true, @l runs the ReAct TOOL loop (src/tools/agent-loop.mjs)
        instead of a plain chat turn: it can call the permission-gated agent
        tools to actually do things. Requires --jinja for tool-calling. Tools
        are gated by the top-level tools config + /e tool. OFF keeps @l a pure
        chatter.
      agentic_max_iters
        DEFAULT: 8 — ReAct step cap, the runaway bound.

    Only the headless daemon supervises it (interactive shells skip, to avoid a
    duplicate fighting for the port); respawns on exit with backoff.
  `,

  telegram: `
    Telegram SURFACE authorization block (operator 2026-07-02 — per-surface
    auth, peer of whatsapp / signal).

    KEYS:
      chat_id
        Your Self-DM room on Telegram, the operator command channel.
        Auto-captured on first contact.
      allowed_users
        STABLE sender ids that may command this node ON TELEGRAM — a network
        jid / Beeper room id, NEVER a display name, since a chat title is
        attacker-controllable.
        Set, it ADDS to the top-level conversation_defaults.allowed_users here (the
        lists join, 2026-11-07); that list applies either way. EMPTY adds nobody.
        The account owner (isSender) is always authorized regardless.

    Ids are per-surface NAMESPACES — a WhatsApp jid authorizes NOTHING here.

    SHORT FORM (operator 2026-07-03): a Beeper room id here is written WITHOUT
    the Matrix decoration — no leading "!", no trailing ":beeper.local" (e.g.
    "FakeRoomId0000000001", not "!FakeRoomId0000000001:beeper.local"). egpt
    expands to the full form only at the Beeper API boundary
    (src/bridges/chat-id.mjs).

    HISTORY: the direct Telegram-bot transport was REMOVED 2026-06-24 (there is
    ONE channel, Beeper; telegram connected in Beeper arrives as
    network=telegram) — so this is no longer the old vestigial "do-not-add"
    block, it is now the telegram auth surface. whatsapp remains the
    TRANSPORT-config home (networks, media, client_name, …); this block
    carries only chat_id + allowed_users.
  `,

  signal: `
    Signal SURFACE authorization block (operator 2026-07-02 — per-surface auth,
    peer of whatsapp / telegram).

    KEYS:
      chat_id
        Your Self-DM room on Signal, the operator command channel.
        Auto-captured on first contact.
      allowed_users
        STABLE sender ids that may command this node ON SIGNAL — a network jid /
        Beeper room id, NEVER a display name.
        Set, it ADDS to the top-level conversation_defaults.allowed_users here (the
        lists join, 2026-11-07); that list applies either way. EMPTY adds nobody.
        The account owner (isSender) is always authorized regardless.

    Ids are per-surface NAMESPACES — a WhatsApp/Telegram id authorizes NOTHING
    here.

    SHORT FORM (operator 2026-07-03): same as telegram — a Beeper room id is
    written without the "!" / ":beeper.local" decoration.

    whatsapp remains the TRANSPORT-config home (networks, media, …); this
    block carries only chat_id + allowed_users.
  `,

  dispatch: `
    E-routing globals — OUT of the whatsapp transport block (E is a sibling, not
    a network; operator 2026-06-25).

    KEYS:
      auto_paused
        Boolean. DEFAULT: false
        The absolute @e-emit kill-switch, toggled by /agents auto pause|resume <handle>.
        Layered OVER the per-conversation mode gate.
      auto_default_mode
        ENUM: "on" | "auto" | "mute" | "mention-direct" | "mention" | "accum" | "off"
        DEFAULT: "mention"
        The NODE-WIDE default reply mode: EVERY agent's mode in any chat where
        neither the conversation nor the agent's own agents.<name>.mode says
        one (src/spine/gating.mjs resolveMode). Set per chat via /agents auto
        <mode> <handle>. There is no default agent (2026-10-22): "on" or "auto"
        here means every agent answers every line in every chat the node
        hears — boot warns about it.
      bot_quiet
        Boolean. DEFAULT: true
        A turn a BOT's line triggered — another being or node: a node-signed
        line ("💸<do>"), a room member's reply; the provenance test the loop
        guard uses (src/stop-guard.mjs isHumanTurn) — stays quiet
        (operator 2026-10-31):
          true   no "⏳ Thinking…" train opens for it, in any mode — not on a
                 tool use, not after ten seconds, not on streamed text; the
                 reply is posted once, whole, when the turn ends. Its "…" is
                 never shown (no "…", no "✓"), only recorded in transcript.md
                 as "(not surfaced) …". A bot's line steered into a live turn
                 gets no ✍️/👍.
          false  as before: in 'on' the train opens once the being works (a tool
                 use, ten seconds, text; operator 2026-10-18), elsewhere at once,
                 and a "…" in mention/mention-direct/accum is posted.
        A friend's being (limbs.telegram.<c>.friends) waking one of ours still gets
        the reaction train on its post, as a person's line does (2026-12-19).
        A HUMAN's turn is untouched either way. Read live (src/spine/gating.mjs
        decide/surfaces).
      thinking_train
        ENUM: "emoji" | "bubble"
        DEFAULT: "emoji"
        How a turn shows it is running (operator 2026-11-03):
          emoji   no "⏳ Thinking…" bubble, in any mode. A human's line that starts
                  or queues a turn gets 👾 at arrival, from the account it arrived
                  on, moved to the mouth once the mouth has its own copy (else it
                  stays there; operator 2026-11-04), then thinking_frames when its
                  turn starts, and the reaction comes off when the turn ends (reply,
                  silence, error, timeout). The reply is posted once, whole —
                  unless the being uses a tool (operator 2026-11-04): then the
                  reaction comes off and the ⏳ bubble opens with its text so far,
                  and the turn runs as bubble's from there (not a bot's line or a
                  split: those post once, whole). A "…"
                  posts nothing unless the being was addressed (@handle, an opening
                  bare handle, a reply to its post); then the "…" is posted. Not on
                  a steered line (✍️/👍 as before), a bot's line, a reaction, or a
                  chat whose reply goes to a side group or split. Only where the
                  chat can carry the reaction: a chat the mouth is in, or the
                  Telegram bot's own. Elsewhere — no mouth account, a chat the
                  mouth is not in, the chatbox, the console — that turn is bubble's.
          bubble  as before: the ⏳ placeholder with its liveness timer, and the ✍️
                  on an unaddressed 'on' line.
        Read live (src/spine/gating.mjs decide).
      thinking_frames
        "random" or a list of emoji. DEFAULT: "random"
        The emoji train's started phase (operator 2026-11-04), on whichever
        account holds the mark, until it comes off (the bubble opens, or the turn
        ends). A step still in flight skips the next.
          random  🤔 when the turn starts, then every thinking_frame_ms any of
                  Telegram's standard reaction set (turns.mjs TELEGRAM_REACTIONS)
                  but the one showing — no order to read time off.
          list    the first when the turn starts, then the next, in order. One
                  entry = no animation. Telegram bots may use only its fixed
                  reaction set; a refused emoji is skipped there.
        Read live (src/spine/turns.mjs).
      thinking_frame_ms
        Integer, ms. DEFAULT: 2000
        The interval between thinking_frames. Read live.
      silence_ack
        String (an emoji, or "off" / empty). DEFAULT: 👍
        A turn that ends in a polite silence ('…') on the emoji train leaves
        this one reaction on the line(s) it answered (the trigger and any
        steered line it took), instead of taking every mark off. Failed and
        empty turns keep their loud marker; a /react-only turn gets no extra
        ack. off / empty: everything comes off. Read live.
      own_reaction_ttl_ms
        Integer, ms. DEFAULT: 60000
        How long a reaction this node itself placed (or took off) stays remembered
        so its echo, which arrives looking like the operator's own reaction, is
        dropped instead of dispatched. One entry is spent per echo. Read live.
      own_reaction_cap
        Integer. DEFAULT: 500
        Most placed reactions remembered at once (the oldest is forgotten first). Read live.
      react_without_mouth
        ear | none. DEFAULT: ear
        Where a being's /react goes in a chat the mouth account has no room in: ear
        places it from the account holding the chat (it shows as the operator's own
        reaction; its echo is dropped as ours), none places nothing, as before. Read live.
      address_without_at
        Boolean. DEFAULT: true
        May a BARE handle OPENING a message address its agent — "d hola",
        "e mirá", no '@' (operator 2026-07-27: "the '@' is not necessary at the
        beginning … they are all handles, and it's easy to write")?
          true   "d hola" addresses d, exactly as "@d hola" does
          false  the '@' is REQUIRED; "d hola" is ordinary text
        NODE-WIDE and nothing else — there is no per-conversation or per-agent
        rung, by ruling.
        It switches ONLY the bare form. The '@' form is untouched in both
        states, unicode word boundary included.
        Read once at boot and handed to BOTH callers of the one mention matcher
        (src/auto-mode.mjs mentionHits): the beeper + shell limbs' mention flag
        (mentionStatus) and the agent registry (src/spine/router.mjs addressed).
      default_node
        RETIRED (2026-10-19), ignored: a command names its being ("/e tabs"), and that
        being's node runs it, so no command is addressed to a node any more.
      stranger_agent
        Map — beeper connection name -> local agent key. DEFAULT: unset (off).
          stranger_agent: { secondary: edw-marketer }
        A NEW 1:1 (no conversations.yaml entry yet) arriving on that connection
        from a sender on NO allowed_users list (networks.*, agents.*.
        conversation_defaults; "*" names nobody) is created with
        agents.<agent>: { default: true, mode: on } — its OWNER, answering
        every line, and its stranger reaches that agent only (other handles are
        dropped). Do not set the agent's own agents.<agent>.mode to "on": that
        applies in every chat the node hears. Groups, existing chats, known senders,
        our own sends: untouched. See src/spine/router.mjs strangerAgentFor.
      send_to_egpt
        RETIRED (2026-10-23), ignored: an agent runs a turn only when it may
        reply; "accum" hands it the context it was not handed in between.
    Per-chat modes live in each conversation entry, PER AGENT
    (contacts.<surface>[<id>].<being>.mode, or the entry's agents.<name>.mode
    override, via /agents auto <mode> <handle>). There is no flat entry-level mode —
    getBeing() has had no flat fallback since 2026-07-10.
    Paste-ready reference: config/skeletons/conversations.yaml.

    BACK-COMPAT: each of these two reads falls back to its legacy home in the
    whatsapp block — so an un-migrated config is unchanged (src/spine/gating.mjs):
      auto_paused        <- whatsapp.auto_e_paused
      auto_default_mode  <- whatsapp.auto_e_default
  `,
  closed_chats: `
    Chats no being answers (operator 2026-10-25). Keyed like conversations.yaml:
    surface -> that chat's id. DEFAULT: unset (no chat closed). Applies live.

      closed_chats:
        whatsapp:
          AbCdEfGhIjKlMnOpQrSt: { message: "This group moved to ..." }
          ZyXwVuTsRqPoNmLkJiHg: {}          # closed, silent

    Every being's mode there is "off" (src/spine/gating.mjs resolveMode, above
    the conversation's own mode): no turn by mode, handle, quote or voice
    handle, and the line is not recorded. \`message\` (optional) is said there
    once by this node (src/spine/closed-chats.mjs; again when it changes) and
    again to a human line that names a being, at most once a day. Marker: the
    chat's own conversations.yaml entry, \`closed: { notice, at }\`. Removing
    the chat reopens it on its conversations.yaml settings. By the chat's own
    id: an alias side group is closed by its own id. Heartbeats are not gated.
  `,
  reply_default: `
    Who takes a quote-reply to this node's bot when the quoted post names no
    being (operator 2026-11-11). PER CONVERSATION ONLY, on the chat's own
    conversations.yaml entry, as a being key. DEFAULT: unset (such a reply
    addresses nobody, as before). A reply to a post that carries a being's stamp
    still goes to that being.

      contacts:
        telegram:
          "-100123": { reply_default: egpt }

    Applies to a quote-reply and to a reaction on an unstamped post this node's
    bot sent (a system line, a post made outside the spine, an old message), and
    only when that being is one of the chat's beings. A reply to a human or to
    another node's post never takes it. It is a reply hit like any other
    (src/spine/router.mjs): a mention-mode chat admits it without a handle, and
    allowed_users and the surface pin still apply.
  `,
  whatsapp: `
    Beeper-transport bridge config — network-agnostic; the "whatsapp" name is
    legacy. A nested object; the bridge starts when this block is present (and
    not enabled:false).

    TRANSPORT: "beeper" is the ONLY transport — it rides the Beeper Desktop
    login and needs beeper_token. baileys was REMOVED 2026-06-10 ("remove
    baileys completely"); the CDP WhatsApp-Web transport was REMOVED 2026-06-21
    — no QR pairing and no in-Chrome WA-Web limb exist anymore.

    AUTHORIZATION: chat_id / auto_e_chats are AUTHORIZATION lists. Entries MUST
    be stable chat ids (a Beeper room id in SHORT form 'xxx' — no '!' /
    ':beeper.local', operator 2026-07-03 — or a WA jid), NEVER display names
    (operator 2026-06-10: a chat title is attacker-controllable). Deterministic
    contact NAMES are for conversation storage + outbound addressing only. Under
    beeper, the room id appears in the incoming line of ~/.egpt/logs/beeper.log;
    copy it into the list.

    KEYS:
      allowed_users
      chat_id
        Auto-captured.
      networks
        DEFAULT: [] = process EVERY network Beeper bridges —
        signal/telegram/whatsapp/…, the firehose. Network is metadata, not a
        gate; set ["whatsapp", ...] to restrict scope.
      enabled
        DEPRECATED 2026-06-25 — the transport is on iff a beeper_token is
        present. enabled:false is still honored as an explicit off.
      mirror_chat_id
        DEFAULT: self-DM
      awareness
        {...}
      client_name
        DEFAULT: "wa" — appears in handle@client tags.
      max_backlog_seconds
        DEFAULT: 5 — grace window in seconds; messages older than N seconds
        before bridge connect are HELD and reviewed via /wa-pending.
          0  = strict hold
          -1 = disable hold (legacy auto-dispatch)
      egpt_chats
        JIDs treated as full-mirror egpt chats; the self-DM is always one.
      auto_e_chats
        LEGACY write-whitelist only (bridge-bypass + busy-queue gate).
        Per-chat E modes + residents MIGRATED 2026-06-24 into each
        conversation's config.yaml: contacts.whatsapp[<jid>].mode (set via
        /agents auto <mode> <handle>, was /e auto <mode> <chat>) plus
        the Room members[] store (set via /e residents). The global default +
        pause MOVED 2026-06-25 to dispatch.auto_default_mode / dispatch.auto_paused
        (was /e auto <mode> all | pause | resume).
      e_commands
        Command names conversation-e may EXECUTE when it emits an own-line slash
        command in a reply.
        DEFAULT: ["react"]
        An allowlist gate: the resident output is model-generated and it reads
        chat-partner messages, so a crafted message could try to coax a command
        out of it. Known-but-unlisted commands are stripped + logged, never run,
        never leaked to the chat. Allowed commands run in the triggering message
        chat context via the same handleSlash pipeline (e.g. /react heart reacts
        to the message the resident is replying to). Managed via
        /e cmd allow|deny|status.
      resident_chain_cap
        DEFAULT: 10 — max hops a resident reply re-circulates to the OTHER
        residents before it stops being re-fed (it still posts to chat + Self).
        Residents see replies from the other residents as
        [being@chat (HH:MM)]: body  envelopes and may answer; this caps the
        ping-pong so two brains cannot converse forever. Only
        broadcast-originated turns re-circulate. A silence reply forwards only
        ONCE — the initial dots answering real content (the other being may get
        curious and ask) — but dots answering dots are received-and-shown yet
        NOT re-fed, so mutual shrugging cannot burn the chain on empty turns.
      resident_history_chars
        DEFAULT: 30000 — per-chat rolling transcript budget for SESSIONLESS
        residents like @l. @l has no server-side session like @e, so the host
        accumulates the chat envelope lines (human messages + every brain reply)
        and feeds the joined transcript as the prompt history each turn,
        mimicking @e session memory; oldest lines roll off past this many chars
        to stay within llama context. Bounded memory per chat.
      at_e_anywhere
        Boolean. DEFAULT: true
        When true, "@e" or "@egpt" appearing ANYWHERE in a WA message body is
        rewritten to a leading "@e " prefix before the host sees it, so the
        message routes to @e even when the mention is not at the start of the
        line. Without this, mid-sentence wake-words bypass awareness but fall
        through to plain-text routing. Set false to require @e at start, the
        legacy behavior.
      edit_cadence_ms
        DEFAULT: 2500 — min ms between persona stream-message edits during a
        streaming reply. WA rate-limits edits at ~1/2s sustained, so going below
        2000 risks rejected edits and silent stream stalls. Set higher for fewer
        edits per reply, lower at your own risk.
      typing_refresh_ms
        DEFAULT: 8000 — how often to re-emit the "composing" presence while a
        persona stream is open. WA times the indicator out around 15s without
        refresh; 8000 keeps it alive without spam.
      send_timeout_ms
        DEFAULT: 12000 — _timeBound wrapper around every sock.sendMessage so a
        flapping WS does not block the bridge. Catches stalls without aborting
        normal sends; lower means faster surfacing of WS hangs at the cost of
        false-positive aborts on slow networks.
      chunk_chars
        DEFAULT: 4000 — max chars per outbound text body; long replies split
        into multiple messages. WA protobuf supports ~65k but baileys / WA Web
        misbehave above ~5k; 4000 is the safe ceiling matching the TG chunk
        size.
      mirror_headers
        ENUM: "all" (DEFAULT) | "brain_only" (only persona/session items carry
        headers) | "none"
      follow_join
        ENUM: "never" (DEFAULT) | "from_shell" (adopt wa-join announces from a
        shell peer) | "always" (adopt from any peer)
      media
        download
          ENUM: "all" (DEFAULT — save every media type to
          ~/.egpt/media/<chatJid>/<msgId>.<ext>) | "images_docs" (only images +
          documents) | "off" (disable)
        max_size_mb
          DEFAULT: 25 — skip downloads larger than this.
        notify
          ENUM: "on" (DEFAULT — sysOut a 📎 line per save, but silence
          status@broadcast, which is high-volume) | "all" (notify for status
          too) | "off" (silent)
        summarize
          operator
            DEFAULT: null | a session-name like "cgpt1" — auto-run the operator
            on each downloaded image/document and save a .summary.md alongside.
            PENDING: operator wiring not built yet, leave null for now.
          types
            DEFAULT: ["image","document"]
        audio_transcribe
          enabled
            DEFAULT: false — when true, every saved audio gets a
            <base>.transcript.txt sidecar via whisper.cpp.
          command
            Path to the whisper.cpp binary — main.exe / whisper-cli.exe /
            whisper-cli depending on build/platform.
            DEFAULT: whisper-cli, assuming PATH.
          ffmpeg_command
            Path to the ffmpeg binary.
            DEFAULT: ffmpeg, assuming PATH — set an absolute path on Windows
            when ffmpeg lives outside PATH.
          model_path
            REQUIRED when enabled — absolute path to a GGML model file from
            huggingface.co/ggerganov/whisper.cpp/tree/main. ggml-medium.bin is a
            good Spanish-quality / speed balance, ggml-large-v3.bin is highest
            quality.
          language
            Optional ISO 639-1 hint, e.g. es for Spanish — when set, whisper
            skips its language detection pass, which is faster + more accurate
            for known-language chats.
          animation
            ENUM: "bar" (DEFAULT — the voice-note ack shows a determinate
            transcription progress bar driven by the whisper-server stderr
            progress callback: the ACTUAL decode percent, no simulation. It sits
            at 0% until whisper emits its first reading, then fills to the real
            percent, re-edited only when the percent actually changes, dropping
            to the transcript on done) | "emoji" (legacy hourglass/ear cycle)
          animation_ms
            Frame cadence. DEFAULT: 1500 for bar, 4800 for emoji.
          Requires ffmpeg in PATH for opus/m4a/mp3 → 16kHz mono WAV conversion
          (winget install Gyan.FFmpeg / brew install ffmpeg /
          apt install ffmpeg).
  `,

  beeper_token: `
    Beeper Desktop API access token (transport: whatsapp.transport "beeper").

    READ FROM: this top-level key, whatsapp.beeper_token, or the
    BEEPER_ACCESS_TOKEN env var.

    Keep it in config.local.json, NOT config.yaml, so it never lands in a
    shared/checked-in config. Create one in Beeper Desktop → Settings →
    Developer → Desktop API.

    NOTE (transport=beeper): auto_e_chats / chat_id entries must match the Beeper
    chatIDs the limb sees, in SHORT form (no "!" / ":beeper.local", operator
    2026-07-03) — the 👂-suppressed log line in ~/.egpt/logs/beeper.log prints
    the id to enroll.
  `,

  limbs: `
    The node's conversational I/O transports, one block each (operator
    2026-10-23): beeper, telegram, the http chatbox and the app. Restart-only.

    Not the /book and /email action limbs (agents.<name>.actions,
    src/spine/reply-actions.mjs): those are not configured here.

    KEYS:
      beeper
        The Beeper accounts block, documented under beeper: below. Read through
        src/tools/config-io.mjs beeperBlockOf alone.
      telegram
        <connection>: { account: <bot username, a label> } — a Telegram BOT on the
        Bot API (src/bridges/telegram.mjs), long polling, no Beeper. One bot per
        node for now (the first connection). The token is NOT in config: it is the
        file <EGPT_HOME>/secrets/telegram-<connection>.token, written by
        setup/telegram-token.mjs; boot checks it with getMe and logs the @username.
        Its chats are tg:<chat id>; networks.telegram.allowed_users (Telegram
        numeric user ids) may command. A node with no limbs.beeper connection and
        no Beeper token runs on Telegram alone.
        require_owner_present: true   (default off: other nodes run public bots) the bot answers only where an owner is.
        Owners = networks.telegram.allowed_users joined with conversation_defaults.allowed_users (numeric ids), read live.
        A private chat counts when its other person is an owner. A group or supergroup (topics included) counts when an owner
        is a member (creator, administrator, member, or restricted with is_member), asked of the Bot API (getChatMember) per
        owner and kept per group (10 min present, 1 min absent); a line an owner wrote there is proof by itself, and a
        join or leave service message settles or voids the answer. A failed check keeps the last answer; with none the
        group counts as absent and one line is logged. Where none is present the line is recorded in the transcript and
        nothing else happens: no being wakes, no command runs (/split included), no question, reaction or reply is
        posted, no voice note is transcribed or echoed; edits and reactions follow the same rule. A bot added to a group
        before an owner joins is silent until one does, with no restart. A turn already running when the owner leaves
        still finishes. Groups of an open mcp connector (limbs.mcp.<name>.group) and limbs.telegram peers keep working:
        the owner is a member, and the visitors' lines are not asked about.
        peers: [ … ]   optional (src/bridges/peer-relay.mjs): another node's bot whose posts in ONE group are the
        operator's turn there, so a being of this node may be woken from them. One entry per peer and group:
            peers:
              - bot: "123456789"             # the peer bot's Telegram user id (its posts' sender id; Telegram's own word)
                node: nu                     # its node name: the lines it vouches for are signed with it
                chat: "tg:-100…"             # the one group; the bot gains nothing in any other
                operator_name: An            # the name its spine puts on the operator's lines: "🤖 An: …" or "[ 🧑 An ] …" (its limbs.app.operator_name)
                beings: [mimi]               # the beings of the peer whose reply may relay his turn ("🌸 Mimi: …")
                wake: [wren]                 # the beings of THIS node a line may wake, and only the one the line OPENS with
          Two kinds of line carry it, both from that bot in that group, settled (no ⏳), once per post (later edits repeat nothing):
          the operator's own post ("🤖 <operator_name>: wren …", at the very start, folded whole, not a reply) and a listed being's
          reply to such a post ("🌸 Mimi: wren …", a Telegram reply to it). The being's line wakes wren with the operator's literal
          words from the post it answers beside it, and says the line is a relay, not his order; a parent that is missing, cut or
          not his gives no wake. Nothing else of that bot changes, networks.telegram.allowed_users is not touched, and the line
          counts toward the loop guard like any other node's. The peer must run the same code first: it refuses ':' in visitors'
          names, posts each reply as a reply to the visitor post it answers, and sends every continuation chunk of a long post as
          a reply to its head (so no later chunk can start like a post). Unset or an incomplete entry: nothing happens.
          operator_only: true   (default off) for a peer whose beings only the operator can invoke (a signed-in connector, never an open
          one), in a group where the bot posts nothing else that opens with a wake name. The entry then needs no operator_name or beings:
          ANY post of that bot in that group, not a reply, that opens with a wake name wakes that being. The post says nothing of who
          wrote it, so nothing proves his words: the line reaching the being says it is a relay without his literal words, never an order.
              - bot: "123456789"
                node: nu
                chat: "tg:-100…"
                operator_only: true
                wake: [wren]
        friends: [ … ]   optional (src/bridges/peer-relay.mjs): the bot of ANOTHER person's node, whose beings speak for themselves in ONE
        group. A friend shares nothing else: no sync, no secrets (peer_nodes is unrelated). Peers are the operator's own nodes.
            friends:
              - bot: "123456789"             # the friend bot's Telegram user id
                node: nu                     # its node name: its lines are signed with it
                chat: "tg:-100…"             # the one group
                beings: [mimi]               # its beings that may speak ("🌸 Mimi: …")
                wake: [wren]                 # the beings of THIS node they may wake
                beeper_chat: "!…"            # optional: the same group on this node's Beeper Telegram account (full or short id)
          Any settled post of that bot in that group (a reply or not) stamped with one of beings:, with words after it, wakes the being
          of wake: it addresses: an @handle anywhere, or its name at the start. Once per post, but a post that names no wake being yet
          is not spent. The line says its words are that being's own, not an order, and to be answered with its @handle. List the mirror
          entry on the friend's node (bot: this node's bot, node: this node's name). An incomplete entry: nothing happens.
          beeper_chat: Telegram does not deliver one bot's posts to another bot, but this node's Beeper account hears every bot in the group.
          With it, a settled post of that bot there (this node's bot is a member, so Beeper's copies are otherwise dropped) is handed to the
          Telegram limb as that bot's own, once, whichever copy arrives first; it has no Telegram message id, so a reply to it goes out
          unquoted and no reaction is placed on it. Its files (photo, document, audio, video, voice note) are saved and announced as any bot's
          file in that chat, downloaded by the limb's own rules (media download policy, 20 MB). Without it, nothing is heard through Beeper.
      http
        A website chatbox (src/bridges/http.mjs, 2026-10-26). Each visitor session
        is its own conversation: chat id http:<client>-<sid>, folder
        conversations/http/<client>-<sid>/ (sid: a hash of the session token; the
        token itself is never logged); with conversation_by: identity, each signed
        identity is (below). Under <path>/<client>/:
          POST messages {session?, text, id?, identity?, place?} → {session, message, cold}; no or an unknown or
            expired session (session_days idle) starts a new one. application/json only.
            id (16-64 of A-Za-z0-9_-, the widget's per-line random): a POST repeating
            an id within 10 min posts nothing and gets the first one's answer (a retry).
            {kind: init, session?, identity} → {session} with init: true (below).
          GET messages?session=&since=<seq>&identity= → {session, seq, messages}
          GET events?session=&since=<seq>&identity=   SSE, each message as posted/edited/settled
          POST end {session, identity?} → {ok}  the visitor's "end conversation": same
            session, folder and team topic; every being there rethreads (as
            /agents rethread), the session's history is cleared, and the team
            topic gets strings.ended. Unknown session 404. Nothing said since
            the last end: nothing done.
          GET info → {client, title, max_chars, init, places}: what the chatbox's UI reads
          GET <file>  a file of the chatbox's UI (widget.js, skin.json (served from its skin.yaml), skin.css, an image):
            the last of its ui: folders that has it (below). A page embeds
            <script src="https://<host>/chat/<client>/widget.js" … defer>
        cold: the conversation was not spoken to (a line) in the last 4 minutes,
        so the being starts cold (the UI may say so while it waits).
        A message is {id, from: visitor|being, text, done, seq} or {id, deleted, seq}.
        The session's conversation is created with
        agents.<being>: { default: true, mode: on, allowed_users: ['*'] } and
        public_commands: [], so any visitor wakes the client's being there and no
        other, and a visitor's /split, /send or /end is plain text.
        bind              default 127.0.0.1 (the website's server proxies the path)
        port              required; absent ⇒ not wired
        path              default /chat
        trust_proxy       default false. true: a visitor's address is the last
                          X-Forwarded-For entry (what the proxy saw); false: the
                          socket's address
        public_url        optional, no default: the site's public address (https://example.org).
                          Set: /<handle> secret answers with <public_url><ayde path>/secret/<session>
                          (this limb serves the page, behind the site's proxy). limbs.app.public_url beats it. With neither,
                          the last resort (discouraged): a localhost.run tunnel over the system ssh
                          to a listener serving only that page, closed with the session. The first
                          browser to press Open owns the page; nothing to confirm in chat. The page is that GROUP's
                          secrets (<its conversation folder>/secrets/, the whole group sees them, a
                          locked value needs its password); the node's own (secrets/managed/) open
                          only with /<handle> secret node, for the operator
        ayde              { on: false (default) | true, path: /ayde,
                          public_max_level: team (default) | devs | admin | root,
                          scope: [] (default) }:
                          the Contoso team's read-only browser of EGPT_HOME, served by
                          this limb (below). A path that overlaps the chatbox's path:
                          off (logged). public_max_level: the highest level a login
                          opens through the proxy (below); any other value: team (logged).
                          scope: the conversations team, devs and admin read, by chat
                          id (below); absent or empty: none (logged)
        chatboxes         [<block>, …] (2026-10-29): the node's chatboxes, each one a
                          top-level block of this file named here (the recommended form):
                            limbs:
                              http:
                                port: 8095
                                chatboxes: [ contoso_marketer, contoso_soporte ]
                            contoso_marketer:
                              client_name: contoso
                              being: asesor
                              seed: seeds/contoso
                              title: "🐶 Agente Contoso SI"
                              ui: [ plugins/chatboxes-egpt, plugins/contoso-skin ]
                              team_name: Equipo Contoso
                              team_group: -1000000000102
                              label: Marketer — website
                            contoso_soporte:
                              client_name: democlient
                              being: soporte
                              identity: required
                              allowed_origins: [ … ]
                          A block holds a <client>'s keys (below), the limb's strings written
                          flat beside them (ended, earlier); a strings: map there still
                          works, a flat key beats it. identity is the mode: its text goes in
                          strings:. client_name: the <client>, in the URL (/chat/contoso/widget.js),
                          the chat ids (http:contoso-<sid>), the folders and the key file;
                          default the block's name (url: its old name, still read). A name with no block (a map): logged and
                          skipped. A block and a clients entry with the same <client>: the
                          block wins (logged). The blocks are restart-only, as limbs is.
                          /ayde lists the blocks in this order, then clients'.
        ui                [<folder>, …]: the ui: of each chatbox with none of its own (below)
        clients:          the older form, still read: the same keys, one entry per chatbox
          <client>:       lowercase letters, digits, - and _
            being             the agent that answers its visitors
            seed              a folder (relative: under EGPT_HOME) copied, files and
                              subfolders, into each NEW session's conversation folder
                              before its first line enters. Once: a later edit to the
                              seed never touches an existing conversation
            allowed_origins   CORS list; empty (default) = same-origin only: no CORS
                              headers and every preflight refused. Non-empty: a
                              request whose Origin is not listed is refused (403)
            title             the chatbox's name: the team topic's {title} and info's title
                              (the panel's, unless its skin names one); default the client
            ui                [<folder>, …] (2026-11-12): the chatbox's UI, a plugin. The limb
                              serves these folders' files (relative: under EGPT_HOME) at
                              <path>/<client>/<file>: a flat name ending .js .css .json .svg
                              .png .jpg .jpeg .webp .gif .woff2, at most 2 MB, from the LAST
                              folder that has it; a link out of its folder is not served. The
                              UI is github.com/siran/chatboxes-egpt (widget.js: the bubble and
                              panel on Deep Chat; the panel's texts, waiting phrases, colours,
                              face and places' looks in a skin folder: skin.yaml (skin.json too), skin.css),
                              cloned on the node, the node's own skin folder after it:
                              ui: [plugins/chatboxes-egpt, plugins/contoso-skin]. The limb knows
                              none of it. None: no files (logged); the API still answers
            label             its section's title in /ayde (e.g. "Marketer — website",
                              "Support — Contoso app"); default the title, else the name
            strings           the limb's own texts (Spanish defaults): identity (the 401's
                              message); ended (the line the team topic gets on an end);
                              earlier (heads the recap a late topic gets, {n} = the earlier
                              lines). The panel's texts (open, close, placeholder, send,
                              error, end, support, intro, waiting, waiting_cold, prime_text, …) are the
                              UI's, in its skin.yaml (2026-11-12); given here, flat or in
                              strings:, they are logged and ignored
            places            [<name>, …]: where the host page may be (lowercase letters,
                              digits, - and _). The page names its place with data-place on
                              the widget's script tag; a listed one is told to the being
                              ("(in <name>) …"), an unknown one logged and ignored. info lists
                              them for the UI; each place's look (css, the user strip) is the
                              skin's. A map is read as its keys (its css and user_strip went
                              to the skin, 2026-11-12). Default none
            session_days      idle days before a session expires (its token then
                              starts a new conversation and topic), default 365
            max_chars         one message, default 4000 (413 over it)
            rate              { messages: 30, minutes: 10 } per session (429 over it);
                              turns_per_identity_per_hour: N (default off) also caps a
                              signed identity's lines across all its sessions (429
                              {error: 'too many messages from this identity', retry_after_s})
            new_sessions      { count: 30, minutes: 60 } new sessions per visitor
                              address (429 over it; see trust_proxy)
            team_group        a Telegram forum supergroup's chat id (the bot an admin
                              with "Manage topics"; needs limbs.telegram). Each new
                              session opens a topic there, "<title> · <6 hex of sid>",
                              seated as a tg-group member of the conversation with
                              replies: true (room-relay.mjs): the visitor's lines and
                              the being's replies reach it; a team
                              line there reaches the widget and the transcript and
                              wakes the being only when it names it (the session's
                              being is mode: mention; every visitor line addresses
                              it). The topic's own conversation holds the being mute.
                              The topic is made in the background (a line never waits
                              on Telegram); lines said before it is seated reach it as
                              one recap: strings.earlier and the last 5 lines. No topic
                              (Telegram failed, or team_group added later): the next
                              line tries again, not within 2 min of a failed try
            team_name         the team's name in the widget, default the title
            topic_title       the team topic's name: {abrin} {user_type} {short_name}
                              {username} {title} {sid} (6 hex of the sid), and {<claim>}
                              for any claim of the identity (an absent one stays as written). Default
                              "{title} · {sid}". A placeholder with no value is empty,
                              spaces collapse, an empty () or [] goes; nothing left:
                              the default. Cut at 128 (Telegram's limit) with "…".
                              Contoso: "{abrin} {user_type} {short_name} ({username})"
            chat_title        a signed chat's name in /ayde's lists, a template as topic_title's over the
                              identity's claims: {abrin} {short_name} {username} {user_type}, or any
                              {<claim>} of the token (e.g. "{school} · {short_name}"). A claim with no value
                              is empty and the separator it leaves goes. Default
                              "{abrin} · {short_name} · {username}". Recorded as "title" in the
                              conversation's desktop/user.json when it starts; unsigned: none ("Visitor").
                              It also NAMES the signed visitor's folder, with no client prefix (cut at 255;
                              renamed, thread kept, when a claim changes; a repeat title takes the chat id's
                              tail, unless unique_title): "{abrin}-{user_type}-{username}-{short_name}" -> http/abc-P-jdoe-Jane Doe.
                              Unsigned: <client>-<key>. The chat id is unchanged
            unique_title      true | false (default false). false: a chat_title another chat's folder
                              already has takes the tail of the chat id (abc-3f9a1c). true: that chat is
                              refused instead: its line gets 409 {error: "title_taken", message} (the
                              spine log names the holder), nothing is saved, and a claim change onto a
                              taken title keeps the current folder. Case-insensitive (Juan = juan). A
                              returning visitor is never refused (the chat id comes from the identity key).
                              Only sensible when chat_title names a unique claim, e.g. {username}: two
                              visitors who share a name would lock the second out for good
            chat_subtitle     the same for the line under the title, default "{user_type}"
            identity          off (default) | optional | required: the host page's
                              signed user (below). required: a call without one is
                              401 {error, message: strings.identity}, which the widget
                              shows. optional: an unsigned visitor works as with off.
                              An invalid or expired identity is always 401, never
                              treated as unsigned; no key file: 503. Any other value:
                              required. Or a map { mode: <that> (default required),
                              required: [<claim>, …] (default [abrin, username]),
                              key: [<claim>, …] (default [abrin, username]) }: the claims
                              a token must carry non-empty (strings or numbers; a key
                              claim is required too), and the ones that are the identity.
                              A session belongs to the identity it started
                              with (its key; unsigned is one too): a line
                              from another identity starts a new session, folder and
                              topic, its token in the answer; a read or an end with
                              another identity is 404. A new signed conversation's folder
                              gets desktop/user.json (the verified fields abrin, user_type,
                              short_name, username, user_id + verified_at, never the
                              token) and a one-line desktop/user.md, before the seed copy.
            card_claims       [<claim>, …] (default none): claims of the token also kept on
                              the card (desktop/user.json, one line each in user.md), e.g.
                              [cuentas] for every account of the person, signed by the site.
                              The card is rewritten when a verified line or init brings
                              other values for them, not only for a new conversation.
            before_line       {command, timeout_ms, fail_text} (default none): a command run, awaited,
                              before each visitor line (a typed one, the init: prime opening;
                              not a bare init), before the being is invoked. command: an argv
                              list or one path, no shell; {folder}, {chat_id} and {client} in it
                              are filled (tools/template.mjs). stdin: one JSON object {folder,
                              chat_id, client, claims, identity_token} (claims: the verified
                              identity's, null unsigned; identity_token: the signed token exactly
                              as the host page sent it, already verified, null unsigned: only on
                              stdin, never in argv or a log, so a hook can hand it on, e.g. to a
                              database that checks the same signature). timeout_ms default 8000 (then killed). Exit 0: the line
                              goes on. Nonzero, a spawn error or the timeout: the being is not
                              invoked; the line is recorded only (transcript, panel, team topic)
                              and the chatbox's being says fail_text in that conversation. One
                              log line with the exit code (or timeout) and the first 200 chars of
                              stderr. Restart-only, like the rest of the block.
            conversation_by   session (default) | identity: identity puts every session of
                              one signed identity (its key) in ONE conversation, chat id
                              http:<client>-<16 hex of client + key>: one folder, thread,
                              topic and panel; each tab of each session gets every frame.
                              Unsigned visitors stay one per session. Switched on, a live
                              session keeps its token and its next line starts its
                              identity's conversation as new (desktop/user.json, seed); the old
                              folders stay, their panels are not carried. Needs identity.
            init              false (default) | true | prime: the widget POSTs {kind: init} once
                              per page load. It needs a verified identity (else 401) and
                              makes or resumes the session as a line would, and answers
                              {session}. A new session's init records ONE transcript line,
                              "(opened the chatbox, signed in as {<claims but exp>})",
                              as backlog: recorded, never dispatched (no turn), not on
                              the panel, no team topic (the first line seats it). A
                              reload or another tab (the same session) records nothing.
                              prime: opening the chatbox sends ONE message: the widget's
                              {kind: init, prime_text}, the opening phrase (the page's, else the
                              plugin's default in its skin.yaml; this limb holds none), as the
                              visitor's first line, the line path itself: max_chars (413), rate
                              gates (429), identity budget (once, in rate.turns_per_identity_per_hour),
                              escaping, recorded on the panel, answered and posted like any line.
                              No phrase: nothing is sent (no turn, no notice). Not sent when the
                              thread already has lines (a reload, another tab or device); after the
                              visitor's end-conversation nothing is replayed (the next open sends the
                              opening again). prime_text in this block is ignored (it moved to the
                              plugin's skin.yaml; logged at start). Off by default.
            escritorio        REMOVED 2026-10-27, with <path>/<client>/escritorio/, the
                              old admin route and AyDE's signed link: limbs.http.ayde
                              replaces them. Both routes answer 404.
        THE SIGNED IDENTITY. Key: <EGPT_HOME>/secrets/chatbox-<client>.key, its text used
        as is (not decoded), e.g.  openssl rand -base64 32 > <EGPT_HOME>/secrets/chatbox-democlient.key
        then chmod 600. Read on each signed call (a new key needs no restart). The same text
        goes to the host site's server only, never to a browser or a repo.
        Token: base64url(JSON payload) "." base64url(HMAC-SHA256(key, the first part)), no
        padding, at most 2048 characters. Payload {abrin, username, user_type, short_name,
        user_id?, exp}: exp in unix seconds, abrin and username required (identity.required),
        each field cut at 80 characters. Every string, number or boolean claim is kept as
        identity.claims (strings cleaned and cut the same way; others dropped): what
        topic_title and init read. The page passes it to the widget as data-identity; the widget sends it
        with every call and keeps each user's session token apart (localStorage). PHP:
          $b64 = function ($s) { return rtrim(strtr(base64_encode($s), '+/', '-_'), '='); };
          $p = $b64(json_encode(['abrin' => $abrin, 'user_type' => $_SESSION['TipoUsuario'],
            'short_name' => $nombre, 'username' => $login, 'exp' => time() + 12 * 3600]));
          $tok = $p . '.' . $b64(hash_hmac('sha256', $p, $key, true));
          echo '<script src="https://<host>/chat/democlient/widget.js" data-identity="'
            . htmlspecialchars($tok) . '" defer></script>';
        json_encode needs UTF-8 strings (utf8_encode a Latin-1 name, else it returns false).
        A page left open past exp gets strings.identity on its next line: reload.
        AYDE (ayde.on; src/bridges/http-ayde.mjs). GET <ayde.path>/ (e.g.
        https://contoso.example/ayde/; without the last slash: 308 to it): the Contoso team's browser
        of EGPT_HOME, by level. One English page with a side menu, only what the user's level
        reaches (levelOf, on the same paths), hash routes (#/chatbox/<client>/<key> is stable, to share):
          Home           the user, level and the node's clock (default_time_zone), a tile per chatbox
                         (active chats, chats today, total, last line)
          Chatboxes      one entry per chatbox (limbs.http.chatboxes' order, then clients'; its label).
                         Three zones: its chats on the left (a row is a conversation: with
                         conversation_by: identity one per user, whatever their tabs and devices), Active | Past tabs and a search box (a
                         chat is active while its last line is within the client's session_days; each
                         row: title, subtitle, user type, last update, message count, last line; the
                         list refreshes every 20 s); the chat's room in the centre (transcript.md as
                         a conversation: bubbles, times, day marks; links to the raw transcript and
                         the folder); around it a panel: Card (desktop/user.json), Desktop, Files,
                         Heartbeats, Outbox, Credentials (devs and above)
          Conversations  the Telegram groups and the rest, the same three zones
          Heartbeats     heartbeats/*.yaml of each scoped conversation: when it fires, what it runs, the
                         day it last fired (state/heartbeats-daily.json; only those rows leave)
          Scripts        scripts/*.x.md, read-only, and when each last ran (its .log)
          Desktop        desktop/ of each conversation
          Credentials    .credentials/ of each conversation, devs and above (names; a file opens through file)
          Files          the folder browser: one list of the scope's conversations (root's too), a
                         row opens its folder tree, a text file (first 256 KB) or a download
        A chat's title and subtitle are the ones recorded in its desktop/user.json (chat_title, chat_subtitle);
        else name, username; an anonymous one is "Visitor" and its first line. Chat ids and folders only
        in the tooltip. Dates in the node's zone. API (GET, JSON): home, chatbox?c=<client>,
        room?p=<conversation folder>, area?k=heartbeats|scripts|desktop|credentials|outbox[&p=<folder>],
        tree?scope=1 (below root also tree with no p) → {sections: [{id, kind, label}], entries:
        [{path, chats, section, label, kind, title, card, preview, last, …}]}, tree, file.
        SUPPORT: POST <ayde.path>/say {client, key, text} (application/json, same origin; any ayde user
        who reads that conversation) puts a human line into that chat's LIVE session: the visitor's
        widget shows it headed "Soporte · <user>" (from: support, by: user). For the support line the
        being behaves as in mode accum (the gate of mention, plus the lines recorded since its last turn
        in the prompt): the line is recorded (sender support:<user>) and accumulated, and wakes the being
        only if it addresses it (@handle, or the wake words as the visitor's lines are read); then the being
        answers the visitor. The visitor's own lines keep the conversation's mode (on). No live session: 409. The access
        log and the conversation's admin-access.log get "<user> (<level>) said in <folder>/", never the text.
        Read-only for every level, but for say: any other method but GET is 405. A future delete of core files
        (config/, state/, secrets/) is root's only.
        The scope (ayde.scope): what team, devs and admin read, a list of chat ids, e.g.
          scope: ["tg:-1000000000101", "tg:-1000000000102", "tg:-1000000000103", "http:contoso-", "http:democlient-"]
        Each entry is one of:
          tg:<group>     the Telegram group and every topic in it (tg:<group>/<n>); a /split fork
                         lives in its parent's folder, so it comes with it
          <prefix>-      every chat id starting with it: http:<client>- is each chatbox conversation of
                         that client (conversations/http/<client>-<key>/: a session's, or with
                         conversation_by: identity a signed user's, one for all their tabs and devices)
          <chat id>      that chat only (one topic tg:<group>/<n>, one session, a Beeper room id)
        Its folders are found by chat id in config/conversations.yaml (each matching contact's
        conversation_path), on each request: a renamed folder keeps its access, and no folder is in
        by its name. Absent or empty (the default): below root nobody sees a conversation, and boot
        logs that the scope is empty.
        Levels, lowest first, each reading all the lower ones read. On the path under EGPT_HOME:
          in a scope folder, with a .secrets segment      root   (token-level secrets)
          in a scope folder, with a segment starting "."  devs   (.credentials/: the being's scoped
                                                                  temporary DB login; .ssh/, dotfiles:
                                                                  invisible to team)
          in a scope folder                               team
          everything else: conversations/ itself, the     root
            other conversations, config/, state/, secrets/, chrome/, EGPT_HOME itself
        So admin reads what devs reads; the two differ only at public_max_level.
        A path above the user's level, or outside the scope: 401 with WWW-Authenticate: Basic
        realm="ayde <the level it needs>" (outside the scope: "ayde root"), so the browser asks for a
        login of that level. No login at all: realm "ayde team", whatever the path. The rule applies
        to the path asked and to its real path (links followed); a link out of EGPT_HOME is 404 for
        everyone. Root reads every file as it is.
        Users: <EGPT_HOME>/secrets/ayde.users, never config.yaml, one line each:
          <user>:<team|devs|admin|root>:N=16384,r=8,p=1:<salt base64>:<scrypt hash base64>
        Read on each request: a user added, re-levelled or removed needs no restart. No file: 404.
          node setup/ayde-user.mjs add <user> <level>        (asks the password twice; again: new password + level)
          node setup/ayde-user.mjs set-level <user> <level>
          node setup/ayde-user.mjs remove <user>
          node setup/ayde-user.mjs list                      (user + level only)
          printf '%s' "$PASSWORD" | EGPT_HOME=<the node's> node setup/ayde-user.mjs add jaime team
        Windows: setup/ayde-user.cmd. Passwords: at least 8 characters; never printed, nor hashes.
        10 failed logins from one address within 15 min: that address gets 429 for 15 min; each
        failure is logged with the user and the address, never the password. A right login at a
        level too low is not a failure. The address is the one new_sessions counts (trust_proxy):
        behind a proxy, set trust_proxy: true, else every login shares the proxy's.
        From the internet: a request carrying X-Forwarded-For or Forwarded is public (the site's
        proxy always adds X-Forwarded-For; a forged one only lowers its sender's reach; one without
        either comes from the private network). On it, a right login above public_max_level
        (default team) is 403 "The <level> level opens only from the internal network." (not 401:
        no new prompt), logged with the user, level and address, and not a failed login. A wrong
        password is 401 as ever, saying nothing of the level. A user at or below it, and every
        request without either header: as above. nginx: keep the X-Forwarded-For line below.
        Audit: each list, view and download is a log line, "ayde: <user> (<level>) viewed <path>";
        inside a conversation (conversations/<surface>/<name>/) also appended to its
        admin-access.log. Each refusal is logged with the level it needed.
        HTTPS only: Basic sends the password with every request. The site's proxy is HTTPS; the
        hop from the proxy to the node stays private (Contoso: the website proxy → edw.example.internal:8095,
        beside /chat/). The proxy passes the Authorization header and the WWW-Authenticate answer
        as they are (nginx and Apache do by default), e.g.
          nginx:  location /ayde/ { proxy_pass http://edw.example.internal:8095; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; }
          Apache: ProxyPass /ayde/ http://edw.example.internal:8095/ayde/  (mod_proxy adds X-Forwarded-For)
      app
        { bind, port, public_url, front_door }: egpt-android's door to this node (src/bridges/app.mjs, API v0.1),
        plain HTTP on bind (default 127.0.0.1):port under /app/, HTTPS in front (front_door, or a proxy). /<handle> pair
        [device] gives a one-time 8-digit code (10 minutes) and public_url; the app trades it at POST
        /app/pair for a token, kept only as its sha256 in <EGPT_HOME>/state/app-devices.json.
        /<handle> devices lists them, /<handle> devices revoke <device> ends one. A paired device is
        the operator. One conversation per being: chat id app:<being>, folder conversations/app/,
        seeded with that being on. Files both ways (API v0.2): a being's /media arrives as a message
        with a file, served from that conversation's folder only; the app's uploads (≤ 50 MB) are
        saved under its media/ like any limb's.
        apk_dir     optional, no default: a folder (absolute, or relative to EGPT_HOME) holding
                    latest.json { versionName, versionCode, file } next to the APK it names (file: a
                    name inside apk_dir). GET /app/update offers it, GET /app/files/<file_id> serves
                    it. Unset, or no latest.json: 404 (no update).
        operator_name optional, default "operator": the sender name the operator's lines enter under
                    (transcripts, the being's prompt, accumulated context), as on WhatsApp ("An").
                    Display only: the API's from stays "operator", and so does the identity
                    (userId) the operator is authorized by.
        operator_emoji optional: an emoji for the head of the operator's lines the bot posts in a Telegram group:
                    "[ 🧑 An ] …"; unset, "🤖 An: …". A node that reads them (limbs.telegram.<connection>.peers)
                    must know this head first.
        plugins     optional (API v1.4): { <name>: { title, url, pending } } — a web of its own on this machine, one tab in the app.
                    name: letters, digits, - and _. url: loopback only (127.0.0.1, localhost, ::1), origin only, e.g.
                    http://127.0.0.1:8790. Its token, if it has one (the first path segment of its URL), is the file
                    <EGPT_HOME>/secrets/<node>/app-plugin-<name>.token, never sent to a device. pending, optional: a path
                    under its base answering {"pending": <n>} or a bare number, the count the tab shows. An operator
                    device's POST /app/plugins/<name>/open gives a path /app/p/<name>/<ticket>/ the WebView loads, that
                    passes through to the plugin, sandboxed (opaque origin: relative URLs only, no cookies or storage);
                    GET /app/plugins lists them; /app/events?plugins=1 gives {plugins_changed, name, pending} (polled
                    every 20 s while one such stream is open). Unset: GET /app/plugins is [] and the app shows no tab.
        phone       optional: { beings: [], control: [] } (API v1.1, the phone as a limb, phase 1). An operator device's
                    POST /app/phone/notifications enters each new notification (by key and ts) in the
                    conversation app:phone (conversations/app/phone/, no being on until conversations.yaml
                    puts one there) as "📱 <app_label>@[phone].app (HH:MM): <title> — <text>". beings: the
                    beings (key or handle) that may run: node "$EGPT_ASK_SPINE" phone
                    <cap> [json-args] (cap: battery|camera|location|notifications|ping, and the phone manager's
                    checkup|apps|settings, read, and set|ring|open|alarm|screen|act, which change or operate the phone;
                    each cap's args are the app's to check, the node only passes them on, at most 4096 characters),
                    asked of the operator device whose
                    /app/events?phone=1 opened last (60 s to answer); notifications is the node's own copy
                    (the last 200, {"n": 1-200}, default 20). Default: none. Live. Each ask, refused or
                    answered, is a line of <EGPT_HOME>/state/phone-audit.jsonl (being, cap, ts, ok; no data; a control cap
                    adds its action's name, e.g. "set wifi" or "act tap", never a value or typed text).
                    control: the beings (key or handle) that may also use set, ring, open, alarm, screen and act: they
                    must be in beings too. A being in beings but not in control gets not-allowed on those six. Default:
                    none. Live. Each of them also needs its switch on the phone (Changes from the chat, Full control from
                    the chat), which the operator turns on there, never here.
        public_url  optional: the URL /<handle> pair names. Default with front_door: https://<domain>
                    (:<port> when not 443); else unset.
                    Set explicitly it is also where /<handle> secret's page lives: this limb's server
                    answers /secret/<session>/... (apart from the device auth: the page has its own, the
                    session token and the code typed in chat; /app/* still needs a device), and the link is
                    <public_url>/secret/<session>. It beats limbs.http.public_url and the tunnel. Live.
                    On a desktop node (no virtual screens: Windows) it is also where /<handle> browser's
                    screen lives: this server answers /screen/<token>/... (page, and a WebSocket for the
                    picture and the input; apart from the device auth, its own is the token and the owner
                    cookie of the first browser to open it) and the link is <public_url>/screen/<token>.
                    Unset: a desktop node's /browser says the browser is a normal window on that PC.
                    The front door's proxy must pass WebSocket upgrades (Caddy does by default).
        front_door  optional, no default: { caddy: { domain, port: 443, email: null, bin: null } }, the
                    limb's HTTPS door kept by the spine (src/tools/front-door.mjs). Its Caddy: bin (an
                    absolute path) when set; else /usr/local/bin/caddy when it runs and is the pinned
                    version (the docker image's, allowed to bind below 1024); else it fetches a pinned
                    official Caddy release into <EGPT_HOME>/bin (SHA-512 checked). It writes
                    <EGPT_HOME>/state/Caddyfile (https://<domain> → the limb's bind:port, admin off,
                    certificates in <EGPT_HOME>/state/caddy) and runs it, restarted with backoff,
                    its lines in the node log as [caddy], stopped with the spine. Certificates by
                    ACME TLS-ALPN-01 on port alone: no :80, no DNS credentials, but <domain> must
                    resolve here and reach port as the internet's 443, and this user must be allowed
                    to listen on it (Linux below 1024: CAP_NET_BIND_SERVICE or
                    net.ipv4.ip_unprivileged_port_start). email: the ACME account's, optional.
                    dns: { route53: { hosted_zone_id } } optional: certificates by DNS-01 in Route 53
                    instead, so port need not be the internet's 443 (HTTP and TLS-ALPN challenges off).
                    Needs bin, a Caddy built with the route53 module (the official one has none). The
                    AWS keys are secrets/<node_name>/route53-acme.credentials (AWS shared-credentials
                    format), given to that Caddy alone; without the file it does not start (logged).
                    A change applies at restart (limbs).
        links       optional: { details: false }. true: this node adds indented lines under each link of the app's links-YYYY-MM-DD notes (last 30 days):
                    title: (the page's own title; YouTube by oEmbed), sent: <day time> · <person or group> · <network> (a line the operator wrote
                    holding that link, in any chat this node hears), got: <day time> · <sender> · <group> · <network> (somebody else's; no group in a 1:1).
                    One line per kind, chat and day, 10 at most per link; the app ignores them. Set it on ONE node only: the notes folder is shared
                    between nodes and two writers would fight. Pages are fetched only from public addresses (256 KB, redirects checked). Off by default. A change applies at restart.
      mcp
        { <connector>: { being, copy_to } }: the Claude app's voice mode (src/bridges/mcp.mjs), one entry per
        connector, as limbs.http has its chatboxes. Absent: no /mcp route (404). It has no listener of its own: the
        app limb's port serves /mcp, /mcp/* and /.well-known/oauth-*, so it needs limbs.app (port) and its public_url,
        the address added to Claude as a custom connector: <public_url>/mcp (a port in it is kept: https://host:8443).
          limbs:
            mcp:
              claude:
                being: wren                # any agent of this node: the tool is named by its handle, its voice_handles in the description
                copy_to: "tg:-100…"        # optional: after each line and reply, a copy of both posted there through the being's output path
        Each connector is one conversation, chat id mcp:<connector>, folder conversations/mcp/<connector>: the operator's
        words enter it as any limb's inbound, Claude's transcript just before them as a line that wakes nobody, and the
        being's reply is returned as the tool result. The being is an ordinary agents: entry; its thread is what the spine
        decides (a being pinned by scope: answers in its own pinned thread; the conversation's threadId in conversations.yaml
        is honoured like any other). Only a signed-in connector call can put a line there. A being's /msg or send while its turn answers
        a line of a signed-in connector (also a being pinned by scope:) is the operator's own: it reaches any chat resolveTarget finds, with no "answers in"
        and without the approval question (msg_approval); anywhere else it is asked. An open connector's conversation sends
        nothing anywhere.
        Sign-in: /<handle> pair, then its 8-digit code on the connector's authorize page (OAuth 2.1, PKCE S256, refresh
        tokens). The device it makes (role connector) works on /mcp only; /<handle> devices revoke <device> ends it.
        An OPEN connector is for anyone who has the address, at <public_url>/mcp/<connector> (its own tool list, protected-resource
        metadata and sign-in; a token of one is refused on the other, and on /app/):
              public:
                being: mimi                # an ordinary agents: entry, access_level sandbox
                open: true
                group: "tg:-100…"          # REQUIRED: the public group; a name of letters, digits, _ and -
        A name may not hold ":" (or ：﹕︓∶꞉): the group shows "🤖 <name>: <words>" and a peer node reads the label up to the first colon
        (limbs.telegram.<c>.peers). The group's reply to a visitor is posted as a Telegram reply to that visitor's post.
        An open connector also admits ChatGPT (custom MCP app) sign-ins: redirect https://chatgpt.com/connector_platform_oauth_redirect or
        https://chatgpt.com/connector/oauth/<callback_id>, nowhere else; the signed-in connector takes claude.ai alone. The connection keeps which app
        it came from (device field client), and its lines, tool text and sign-in page say ChatGPT instead of Claude.
        The authorize page asks a NAME and a PASSWORD, and says in plain Spanish that everyone in the connector's group will read what is said and that the password is
        for the name only, not to be one used elsewhere nor ever said by voice. The first to take a name owns it: its password signs
        in as the same person from any phone (names compare folded: "Ana" and "a n a" are one); a wrong one creates nothing. Five
        wrong passwords for one name stop new sign-ins for it for 15 minutes (a connection already signed in is untouched, a refused try
        does not extend the wait). Passwords are 8 to 200 characters, kept only as a scrypt salt and hash in state/app-devices.json,
        at most 500 names (a name never used makes room; a used one is never given up). /<handle> devices forget <name> frees a name and
        ends its connections (a ban stays: it is on the name). A RESERVED name (the operator's, a being's, a peer's, the entry's reserved: list) is taken by nobody until /<handle> pair name <name> gives its owner a one-time code (10 minutes, five wrong ones void them; it pairs no device and is refused in a public chat): the page then asks the code beside the name and password; once claimed the password alone decides, and forget frees it back to reserved. The sender is the name, not the connection (a device visitor:<id>, at
        most 200, the never-used and then the least recently seen going first). The operator's name and the names, handles and voice
        names of this node's beings are refused, and so are its synced peers' handles (sync.addressed), and the entry's own
          reserved: [ … ]   # optional: more names a visitor may not take (a node that is not synced)
        whatever the case, accents, width or spacing. Its lines are never authorized, and no command or /msg of a visitor runs. The being is told nothing about the
        connector: it gets what any being gets in a group in accum mode, as "<name>@[<group name>].mcp", the group's name read live (the
        folder stays conversations/mcp/<connector>), and Claude's transcript as quoted lines in the accumulated context. The
        group is a VIEW of the conversation (as a chatbox's team topic is): visitors' words are posted there as "<name>: <words>", the
        group's typed lines are the conversation's, the being's reply is posted there and returned to the caller; one transcript, one
        thread; Claude's transcript is recorded for the being, never posted. A command typed in the group is answered there. No message
        limit: /<handle> ban <name> [<time>] (operator only; until /unban by default) mutes a visitor or any sender.
  `,

  beeper: `
    Beeper accounts block (operator 2026-07-09; MULTI-CONNECTION operator 2026-08-30).

    LIVES AT limbs.beeper (2026-10-23). The top-level beeper: was evicted from
    code that day; configs keep it only as a deprecated copy for older code, and
    current code ignores it when limbs.beeper is set (one informational line per
    boot). Alone, it is still read, with one deprecation line per boot;
    migrations/0049 copies it under limbs:, comments included, and leaves it.

    SHAPE:
      use: <name>
        Which account below is this node's DEFAULT connection (every agent that
        doesn't name its own — agents.<name>.beeper_connection, below — rides
        this one).
      <name>:
        account   label — the Beeper address this token belongs to
        token     that account's Desktop API token
        networks  OPTIONAL — the networks this account HEARS, e.g. [whatsapp]
                  (a bare string is one). Absent or [] = every network Beeper
                  bridges on it. Each entry is a case-insensitive PREFIX of the
                  message's Beeper account id, which reads 'whatsapp…',
                  'telegram…', 'signal…'; with a list set, a message whose
                  account id is unknown is dropped too. Dropped means never
                  transcribed, recorded or dispatched, its reactions and edits
                  included. Inbound only: sending, chat lookup and creating a
                  chat on any network are unaffected.
      chat_map: true | false   (default false)
        Keeps EGPT_HOME/state/chat-map.json (src/spine/chat-map.mjs): per account
        and chat, Beeper's chat id beside the network's own (WhatsApp …@g.us,
        …@lid), title, phone, members, our folder, first and last seen. For the
        day Beeper fails. The Desktop API does not give the network's id: it is
        read from Beeper's own index.db (read-only) in the default profile,
        BeeperTexts-<name> beside it, or EGPT_HOME/state/<name>-beeper[/userdata].
        Filled a minute after start, then hourly (every 5 min while it fails),
        and a minute after a message in a chat not yet in it. Rows are never
        dropped. Private: names and phones; never synced to other nodes.
      auto_update:
        <os>: { method: auto | manual | none }      os = windows | linux | mac
        Keeping Beeper Desktop itself current (src/tools/beeper-update.mjs).
          none    no checks, no notices.
          manual  checks at boot, every 6 h and on /<handle> update beeper; ONE
                  line per newly downloaded version to log_to_group; installs
                  only on /<handle> update beeper (operator only).
          auto    as manual, then installs by itself at the next quiet moment
                  (an update Beeper has not downloaded itself is fetched first).
        Installing is a controlled Beeper restart: it waits for turns like
        /restart, eGPT stays up, the result is one line in log_to_group.
        DEFAULT: auto on every OS (windows, linux, mac).
        mac: the feed's zip for this Mac's architecture is unpacked beside
        Beeper Desktop.app (/Applications, else ~/Applications), the Beeper
        processes are quit, the bundle is swapped in and they are opened again
        with the flags they had. macOS 13+ guards app bundles: the process that
        runs eGPT needs App Management (System Settings → Privacy & Security →
        App Management); without it the update is refused with that remedy,
        once per version, before anything quits. Not yet run on a real Mac.
        linux (the docker node): the feed's AppImage is unpacked onto the volume
        as $EGPT_HOME/beeper/<version>/ (the newest two stay), then the Beeper
        processes are killed and the entrypoint relaunches the newest. That needs
        an image whose entrypoint launches Beeper from the volume: rebuild it
        once (docker/aws/build-push.sh); until then the update is refused with
        that remedy, once per version. Beeper downloads nothing itself there, so
        there is no "downloaded" notice: manual = install on /<handle> update
        beeper. Not a connection. beeper: is a restart-only key, so a change
        applies at the next restart.
        eGPT's own update method is the top-level auto_update.egpt (auto_update).

    THE PORT IS DISCOVERED — there is none to configure (operator 2026-09-07).
    Beeper Desktop's local API binds the FIRST FREE PORT starting at 23373, so
    on a machine running more than one install the numbering follows START
    ORDER, not identity, and reshuffles whenever they restart in a different
    order. A pinned port is a guess with a shelf life: on 2026-09-06 one named
    the wrong install, every request 401'd, and the node was deaf for ~90
    minutes. But a TOKEN BELONGS TO AN INSTALL, not to an account — only the
    install a token was minted on answers 200, every other one answers 401 — so
    the spine probes 127.0.0.1:23373-23382 with the token at boot, and again on
    every reconnect, and the 401s identify the right install unambiguously. The
    winning port is logged. account + token is therefore a COMPLETE connection.

    OPTIONAL, only when a Desktop is NOT on this machine's default loopback:
      base_url  where that Desktop's API is, e.g. http://127.0.0.1:23380.
                SETTING IT SKIPS DISCOVERY entirely — the spine dials exactly
                what you named, at boot and on every redial.
      ws_url    the event socket. DERIVED from base_url unless given, so
                base_url alone is a complete answer.
      owner_node  which node WAKES on this connection when the same account is
                live on several nodes; every other node still SENDS on it.
                Absent = every node wakes, which is right for one node.

    DEPRECATED, still read: endpoints: — a list of (base_url, token) candidates
    tried in order, first 200 wins (operator 2026-09-03, for a Session 0 Desktop
    that changes identity at logon). Discovery answers that case with no port
    list at all; a list that repeats ONE token across several ports collapses to
    plain account + token. Boot logs a line naming any connection still on it.

    INGEST AND OUTPUT ARE TWO ANSWERS (operator 2026-09-10): "primary is the one
    to 'use' and secondary is the one to use as output".

      THE EAR — which connection this node WAKES on. In order:
        1. every connection whose owner_node names THIS node (the explicit
           claim, and the only way to hold TWO ears);
        2. 'primary';
        3. the ONE connection, if exactly one is declared, whatever its name;
        4. the default OUTPUT connection below (back-compat: a node carrying
           use: and several blocks keeps the ear it had).
      NEVER an ear: 'primary_gui' (the operator's own Beeper window — a second
      install of an account another connection already is; a node whose
      egpt-beeper-primary shares the window's profile has none, see
      setup/share-beeper-primary-profile.ps1), a connection owned
      by another node, and a connection whose account or token duplicates an ear
      already claimed. A node that resolves NO ear boots and says so loudly.

      THE MOUTH — which connection an agent SPEAKS on. In order: the agent's own
      use: (alias: beeper_connection), then beeper.use, then 'secondary',
      then 'primary', then the lone connection, then the legacy beeper_token.

    Neither can move the other. An agent's pin names its mouth and cannot make
    an ear; the ear is a node-level answer no agent participates in.

    …AND THE MOUTH SPEAKS ONLY WHERE IT CAN REACH (operator 2026-09-11: "self
    doesn't have mouth. if mouth is available always use mouth"). A chatId is a
    Matrix room on ONE account: two connection names declaring the same account:
    see the same rooms under the same ids, a different account cannot address
    that chat at all. So every outbound this node places — an agent's reply and
    the node's own announces alike — rides the mouth when the mouth can reach
    the chat, and otherwise the connection that holds it (the one it arrived on,
    or the ear for this node's own networks.<surface>.admin_chat_ids). One rule, no
    exception for node-level sends. beeper.use is therefore an OPTIONAL override
    of the default mouth, never a requirement: with it absent the names decide,
    and no chat becomes unreachable either way.

    …AND "CAN REACH" IS RESOLVED, NOT INFERRED, FOR A REPLY (operator 2026-09-12:
    "whatever it is, if secondary is present it should be used as mouth. all
    agents have different wake words, but they all use secondary to speak, when
    present"). Comparing the two account: strings answers only whether one
    connection can be handed the OTHER's chat id — it cannot, ever. It does not
    answer whether the mouth's account is IN that chat, and usually it is: one
    real group is a different Matrix room per account, with its own id on each.
    So before a reply falls back to the connection holding the chat, the mouth
    is asked whether its account is a participant, and if it is, the chat is
    TRANSLATED to that account's own room id (matched by chat type + participant
    phone numbers with both accounts excluded — the same key the peer link uses,
    src/bridges/beeper.mjs crossAccountChatKey). The two identities are MEASURED,
    not configured: each install reports its own phone number on /v1/accounts.
    Nothing to declare, and nothing changes on a node with one connection or one
    account.

      the mouth is in the chat  → the reply goes out on the mouth, in the
                                  mouth's own room id.
      the mouth is NOT in it    → the connection holding the chat replies. The
                                  Self-DM is this case permanently: it is a
                                  1:1 on the ear's account and the mouth's
                                  account is not a participant.
      it IS in it but its room  → the connection holding the chat replies, and
      cannot be resolved           the [mouth] log says which refusal it was.
                                  Never a post into a room resolved by guess.

    Node-level announces are unchanged: they carry the arrival's own chat id and
    are not translated, so they ride the connection that holds the chat.

    MORE THAN ONE <name> block may be declared — e.g. a second Beeper Desktop
    login/WhatsApp number for a second being on the SAME node. One bridge
    instance is opened per DISTINCT (base_url, token) actually referenced — as
    an ear, or by some agent's use: — so a block that is neither is never
    dialled, and a node where the ear IS the mouth opens exactly one bridge.

    BACK-COMPAT: with no beeper: block (or no use), the bridge falls back to the
    top-level beeper_token key, then the BEEPER_ACCESS_TOKEN env var (unchanged).

    Keep tokens in config.local.json, never a shared config. Create a token in
    Beeper Desktop > Settings > Developer > Desktop API.
  `,

  radio_service: `
    Node-level config for relaying WhatsApp voice notes to internet radio
    stations. CONFIG + COMMAND ONLY for now (2026-08-08): no uploader, no HTTP
    client, no audio handling exists yet — this block and the /radio command
    are inert until that lands. Per-room relay STATE (which radio a given
    room relays to, and its sender-id -> speaker-name map) is NOT here — it
    lives in that room's own config.yaml under "radio:", beside "members:".

    A MAP of radio name -> per-station settings (operator ruling 2026-08-08:
    "radio_service can be a list of radios to which you can join"), one block
    per station, mirroring transcription_service's named profile blocks:

      radio_service:
        examplefm:
          name: "Example FM radio"
          listen_url: https://radio.examplefm.example/
          enabled: true
          endpoint: https://radio.examplefm.example
          relay_user: egpt
          relay_password: ""
          default_speaker: egpt

    Room configs are PER-NODE (each machine has its own conversation
    config.yaml), so this map is what makes "/<handle> radio join <name>" a real
    check rather than a dead one: it looks up <name> in the map of the handle's
    node only, and refuses when it's absent, naming what IS configured there —
    there is no cross-node lookup.

    KEYS, per <radio-name>:
      name
        Human-readable station name used in /radio's replies (e.g. "relaying
        to Example FM radio…"). Falls back to the config key (the radio's
        map key, e.g. "examplefm") when absent.
      listen_url
        Where a HUMAN listens (the public station page), e.g.
        https://radio.examplefm.example/. Included in /radio join's reply when
        set, omitted entirely when absent — never derived from endpoint, since
        the API base and the public listen page need not be the same host.
      enabled
        DEFAULT: false — off until the station route exists, and set PER
        STATION so one can go live while another is still being set up.
        /radio still reads/writes real per-room state either way; this only
        gates whether a reply reports relaying as LIVE.
      endpoint
        The station's API base URL, e.g. https://radio.example.org — may
        differ from listen_url (see above).
      relay_user
        Username this node authenticates to the station's (relays) realm as.
      relay_password
        The (relays) realm credential — a live secret. Keep it in
        config.local.json, NOT config.yaml. REDACTED wherever /config prints
        it (CONFIG_REDACT_RE matches "password").
      default_speaker
        Station speaker name used for a sender not found in a room's
        radio.hosts map.
  `,

  radio_blocked_senders: `
    Node-level list of BLOCKED sender ids (operator ruling 2026-08-08: "'/radio disable
    <slug>' matches my contact names, userid, radioname... blocks that person from
    relaying"). A blocked sender may not relay to ANY radio on THIS node.

      DEFAULT: [] — nobody blocked.

    Written by "/radio disable <person>" (src/spine/commands.mjs radio()), which resolves
    <person> in this order: a configured radio name or a known node name first (those
    disable the RADIO/NODE instead — see radio_service, above); then a room's radio.hosts
    speaker name; then a contact name resolved through the per-contact stats files under
    state/stats/<surface>/ (sender_id + name, src/conversations-state.mjs); then, only if
    nothing else matched and the slug already LOOKS like an id (same shape
    src/spine/commands.mjs resolveTarget uses for a verbatim jid), the raw id itself.

    Read by BOTH the voice-note relay (src/spine/boot.mjs createRadioNoteRelay.relay,
    which drops a blocked sender's note silently — logged, never uploaded) and
    "/radio say" (src/spine/commands.mjs, which replies that relaying is disabled and
    never uploads either) before every upload attempt.

    Since a bare "/radio disable" is heard by every node on the shared Beeper account
    independently (see radio_service, above — no mesh broadcast, no propagation), the
    block lands on every node without any cross-node write.

    LIVE IMMEDIATELY, no restart: the write both persists to config.yaml
    (tools/config-io.mjs writeConfigKey) and mutates the SAME live config object every
    reader (getConfig, and the radio relay's own cfg) already holds, so a relay/say
    attempt made right after "/radio disable <person>" is refused at once.
  `,

  peer_nodes: `
    Node identities sharing THIS Beeper account, INCLUDING self (operator
    2026-07-09) — a LIST of node names, e.g. [kg, do]. Co-account nodes collapse
    to ONE Beeper room member, so this completes the HRW candidate set the 👂
    echo rotation will use (a LATER phase consumes it; for now it is parsed +
    exposed only, NO behavior). Omit for a solo node.

    (Until 2026-10-19 /status <name> and /chrome <name> addressed a NODE by these names; a command
    now names its being instead — "/e status" — so they are ordinary conversation fragments there.)
  `,

  sync: `
    Conversation folders shared between this node and others (operator 2026-12-13). OFF by
    default. It controls only Syncthing: the node-named room files do not depend on it (operator
    2026-12-16), every node always writes the files named for it.

    SHAPE
      sync:
        enabled: true
        nodes:            # node_name -> its Syncthing device id, null until known
          kg: MFZWI3D-BONSGYC-YLTMRWG-C43ENR5-QXGZDMM-FZWI3DP-BONSGYY-LTMRWAD
          nu: null
        addresses:        # optional, node_name -> where to dial it; else found on the LAN
          nu: tcp://nu.example.org:22000
        chats: [whatsapp/eGPT Admin, telegram]   # what is shared: <surface>/<folder> one chat, <surface> its every chat, all every chat; none: Syncthing is not started
        knowledge: true   # default true: share the beings' handoffs and memory; false keeps them on this node
        notes: true       # default true: the app's notes (EGPT_HOME/notes) are shared two-way between the nodes (see NOTES)
        addressed: false  # default false: outbox/<node>/ and ingest items addressed to a node or a handle sync (see ADDRESSED)
        content: all      # default all: all, text (each chat's media/ stays on its node; transcripts still sync) or transcripts (only the shared chats' transcript.*.md travel)
        min_disk_free_gb: 5          # default 5: every Syncthing folder stop pulling below this much free disk
        knowledge_interval_min: 15   # default 15: minutes between knowledge publish passes
        knowledge_max_file_mb: 1     # default 1: a published file over this is not copied.

    ON with a chat in chats (or knowledge on), the spine runs Syncthing (src/tools/syncthing.mjs: a pinned release in bin/, its home state/syncthing)
    and shares conversations/ with every other node in nodes that has a device id: tcp 22000, local discovery
    only (no global discovery, relays, NAT, usage or crash reporting, from its first start), REST on
    127.0.0.1:8384 behind a key in state/syncthing/apikey (also the password of the GUI's user egpt).
    It logs this node's device id at start. conversations/.stignore is written from chats; each chat's
    local/, .tools/, outbox/, directives/, .credentials/ and pi-sessions/ stay on their node.

    KNOWLEDGE (operator 2026-12-16: "todo se sincroniza, solo asegura de marcarlo con node_name"): with sync on and
    knowledge not false, a second Syncthing folder egpt-knowledge shares EGPT_HOME/knowledge with the sync.nodes, whatever
    chats lists. Whatever has a fixed name the code reads as its own cannot sync in place, so each node publishes it, one
    way, as node-named copies into knowledge/<node_name>/ (start, then every knowledge_interval_min, default 15, changed files only, no watcher):
      <surface>/<slug>/handoffs/, memory.<being>/ (Claude Code auto-memory, found by thread id); no session logs
      <surface>/<slug>/{ssh,credentials,local,tools,outbox,directives}/   the room's .ssh, .credentials/, local/, .tools/, outbox/, directives/
      node/config/ (its hand-filled config/secrets/ with it), node/state/*.json and node/syncthing/ (this node's cert.pem, key.pem and config.xml, GUI key and password blanked;
      a peer holding a node's key.pem can impersonate that node in the mesh - the operator chose this)
    Every Syncthing folder carries minDiskFree (min_disk_free_gb, default 5 GB): below it a node stops pulling (a first sync cannot fill its disk).
    A node writes only its own knowledge/<node_name>/ and never loads another's as its own. A file over knowledge_max_file_mb (default 1) is not copied.
    All three knowledge limits are read at boot (restart key). The in-place conversations folder keeps local, .tools, outbox, directives and .ssh per node. On
    Linux a synced private key under a <node>/.../ssh/ is set 0600 after each pass. RESTART key.

    NOTES (operator 2026-12-17: "las notas son por nodo, y entran naturalmente en syncthing"): with sync on and notes not false, a
    third folder egpt-notes shares EGPT_HOME/notes in place, two-way, with the sync.nodes (the same peers and minDiskFree). Each note
    is one file whose frontmatter rev decides: the store (app-notes.mjs) takes a file that arrives with a newer rev as it is, and
    the devices see it (a watcher on the folder). A file Syncthing sets aside on a conflict (<id>.sync-conflict-...md) is kept as the
    conflict copy <id>-conflict-<device>-<date><time>, the same on every node, or dropped when it only repeats the note.
    notes/.stignore keeps *.tmp and *.sync-conflict-* on their node. RESTART key.

    SECRETS (operator 2026-12-19: "los secretos van en secrets/<node_name>"): EGPT_HOME/secrets/ is a fourth Syncthing folder,
    egpt-secrets, shared with exactly the sync.nodes devices and ONLY while knowledge is on (no key of its own: sync on and
    knowledge not false; off, the folder is removed from Syncthing's config at the next start). A node's own secrets are
    secrets/<node_name>/<name> (the node_name cleaned as above; the secrets page's: secrets/<node_name>/managed/), written and
    read by that node alone; every node holds the others' folders and none reads them. secrets/.stignore shares only the sync.nodes
    folders (the old flat files and folders never travel) and keeps conflict copies and temp files on their node. On Linux every
    file in it is 0600 and every folder 0700 after each knowledge pass (also those Syncthing writes). Until migration 0062
    has moved a node's files, a missing file is read from the old place (secrets/<name>, secrets/managed/<name>) with one log line.
    A remote_beings token_file written secrets/... is read from secrets/<node_name>/... when it is there. Renaming node_name
    leaves the old folder as another node's: move it to secrets/<new name>/. config/secrets/ is a different folder (yours, by hand).

    ADDRESSED (operator 2026-12-16, off by default; needs knowledge on): with addressed: true,
      - a room's outbox/<node_name>/ syncs (in place) and is drained ONLY by the node of that name, through the same
        room-outbox drain and the approved outbox_to target; the root outbox/ stays per node and unsynced;
      - knowledge/_ingest/<node_name>/ is swept by that node, and knowledge/_ingest/@<handle>/ by the node hosting the
        handle (the lowest node name when several publish a config that does), by the existing ingest reader and handler.
    A picked-up file is removed, and the removal syncs back, so one node acts once. EVERY mesh node must run this code before
    it is switched on: an older node sweeps only the top level of its outbox and ingest (it skips a folder there, and the
    older outbox drain says "a folder" once) but never acts on outbox/<other>/ or on _ingest/. SECURITY: any node, and any
    being that can write a synced folder, can now make every node send files and run what ingest accepts (/to, /restart,
    /upgrade, /rewind). ingest/<handle> follows the ingest's own trust: whoever can write that dir. RESTART key.

    A node ALWAYS writes only files named for it (sync on or off): transcript.<node>.md, transcripts/
    transcript.<node>.<yymmddhhmm>.md, directives/config.readonly.<node>.yaml,
    renames.<node>.log, media/index.<node>.md (media named by an 8-hex fingerprint of the
    bytes, the index line carries #<msgId>), admin-access.<node>.log,
    heartbeats/<name>.<node>.command.sh; CLI stores and directives backups go to local/.

    NODE NAMES ARE URL-LIKE, AND CLEANED, NEVER FATAL (operator 2026-12-16: "no puedes dejar un
    nodo caido"): in file names and sync, node_name and every key of nodes are lowercase letters and
    digits with single hyphens between, at most 32 (^[a-z0-9]+(-[a-z0-9]+)*$). One that is not is
    CLEANED: lowercased, every other character becomes -, repeated - collapse, - trimmed at both
    ends, cut to 32; nothing left = "node". "Leo Mac" -> leo-mac, "kg.1" -> kg-1, EDW -> edw.
    The cleaned name is used for files and Syncthing devices; boot and a reload log ONE line when
    cleaning changed node_name, and never refuse. (node_name itself, on the bus and in the
    echo peer set, stays as written.) Two keys of nodes that clean to the same name (EDW and edw)
    keep the LEGACY file names for that boot (and sync stays off): the log says which. Sync is on
    only when no two keys clean to one name, each device id is null or a Syncthing device id used
    once, and the cleaned node_name is a (cleaned) key. Otherwise sync stays off, the log says why
    and system_messages.sync_refused goes to admin_channel; the node-named files stay on, except
    for the name clash above.

    FOLDERS BY CHAT ID: a folder whose transcript names another chat is never a name a chat takes
    (it gets the -<id tail> suffix); a chat's folder found holding another chat's transcript is left
    as it is and posts system_messages.folder_mixed to admin_channel. After a chat's folder is adopted
    by chat id (another node renamed it), a title rename back to the old name waits 30 min.

    When the mode differs from the one recorded in state/room-files-mode.json (no record: once),
    the start renames the room files, the pointers card and the super identity to the mode's
    names (src/room-files-reconcile.mjs). Nothing is overwritten: where the new name exists, an
    older transcript is archived, an index or log merges, a generated file is dropped. Turning on
    after a recorded off makes this node's plain beats <name>.<node>.yaml; turning off names
    them back unless a plain one exists. The mode unchanged, nothing is renamed, only logged.
    The keys of nodes are known node names too (a beat <name>.<node>.yaml runs only on <node>,
    in either mode). RESTART key.
  `,

  egpt_nodes: `
    The eGPT nodes the operator runs, and HOW TO REACH each one (operator
    2026-09-04: "the table needs to be outputted by a tool, not only here" —
    the topology had been living in chat, retyped as --host flags every time).

    A MAP of node key -> that node's entry, mirroring radio_service's named
    blocks. OPTIONAL, and inert when absent: a single-node install declares none
    of it and behaves EXACTLY as it did before this block existed — the baseline
    tests/single-account-node.test.mjs locks.

      egpt_nodes:
        node-one:
          type: self
          name: NODE-ONE
          ip: 192.0.2.11
          ip_type: reserved
        peer-two:
          type: peer
          name: PEER-TWO
          ip: 192.0.2.12
          ip_type: reserved
          host: peer-two.example.net

    WHAT READS IT: src/tools/beeper-whoami.mjs, the topology table, and nothing
    else — no spine path reads this block. Every entry that is not type: self is
    a PEER the table probes over ssh, so a configured node needs NO --host flag;
    --host still names a node this block does not, and the two are UNIONED and
    deduplicated by SSH TARGET.

    NOTHING HERE IS DISCOVERED. No subnet scan, no ARP, no broadcast, no
    192.168.* assumption: a peer exists because the operator named it. An eGPT
    node can be OFF-LAN entirely, so ip is never the way to reach one — host is.

    KEYS, per <node-key>:
      type
        self | peer — which entry is THIS machine. Exactly one self is expected.
        Two or more is a MISCONFIGURATION that is REPORTED, never resolved by
        picking one: the table says so in a note and leaves the local row
        auto-detected. DEFAULT: peer (an entry with no type is a peer).
      name
        The host name (e.g. NODE-ONE) — the label in the table's host column.
        DEFAULT: this machine's own hostname() for self, the ssh target for a peer.
      ip
        The address the operator knows this node by. On the SELF entry it
        OVERRIDES what os.networkInterfaces() reports: a machine has several
        addresses (LAN, VPN, hypervisor switches) and the operator knows which
        one is THE one. On a PEER it FILLS IN only where ssh did not report the
        address it actually connected to — measured beats declared.
        DEFAULT: what the tool measured, else ?. An off-LAN node may have
        nothing meaningful to put here, which is fine — see host.
      ip_type
        reserved | fixed | dhcp — how that address is held: a DHCP RESERVATION,
        a statically configured address, or an ordinary lease. DOCUMENTATION
        ONLY: nothing reads it and the table does not print it.
      host
        The ssh target — a hostname, a bare IP, an ssh alias, an overlay/VPN
        name. DEFAULT: the map key. THIS, never ip, is how a node is reached:
        an off-LAN node may be reachable only by a tailscale/DNS name.

    NOT peer_nodes, which answers a different question: that lists node
    IDENTITIES sharing ONE Beeper account (they collapse to a single room
    member); this lists MACHINES and how to ssh to them.
  `,

  shell: `
    The operator console — the spine's shell-port limb SERVES ws://127.0.0.1:23475
    from boot and holds it; the egpt editor dials in as a client (direction
    inverted 2026-08-26: the durable process serves, and a held port has no
    unbound window for a local squatter to take).

    SHAPE:
      shell:
        token: <32+ random chars>

    KEYS:
      token   The shared secret the spine challenges the editor with — a nonce
              HMAC handshake, defined once in src/shell/auth.mjs and imported by
              BOTH ends. The secret never rides the wire; a captured response is
              useless on the next connection.
      being_native_websocket
              A being's link to this port (src/tools/ask-spine.mjs, EGPT_CDP)
              dials with Node's built-in WebSocket, so it never loads
              node_modules — an npm install mid-turn emptied them (2026-10-26).
              DEFAULT true; only false switches to the ws package, for sessions
              opened after the restart (EGPT_NATIVE_WEBSOCKET=0).

    REQUIRED — with no token the spine does not SERVE the console AT ALL (fail
    closed, no unauthenticated fallback). That is deliberate (operator 2026-08-21):
    the socket used to trust the LOOPBACK itself, treating whatever answered as
    the operator, i.e. a peer authorized to run /upgrade (git pull + npm install,
    unsandboxed). Windows has no per-user loopback namespace and does not filter
    loopback, so a sandboxed CLI account (egpt-sbx-NN) can bind and dial the console
    freely — and back when the EDITOR served it, the port was usually UNBOUND,
    since the editor is only up when the operator opens it. A squatter could
    therefore take the port and wait for the spine to dial it. Loopback is not an
    authenticator; the token is, and holding the port from boot removes the
    squattable window as well.

    The SAME value goes to both ends: the spine reads it here, the editor reads
    it from this same file. Changing it means restarting the spine AND the editor.
  `,

  peer_spine: `
    THE MOUTH LINK (operator 2026-09-05) — the OTHER eGPT spine on this machine,
    the one holding the other Beeper account, and how to speak through it.

    THE ARRANGEMENT. One machine can run TWO spines, one per Beeper account,
    sharing one checkout and differing only by EGPT_HOME. The PRIMARY spine is
    the ear and the brain: it receives, logs, gates and runs the turn exactly as
    it always has. The SECONDARY is the MOUTH: instead of posting the finished
    reply on its own account, the primary hands the text over this link and the
    secondary says it on the other account. A message addressed to the secondary
    alone is answered by the secondary directly, with no link involved.

    SHAPE:
      peer_spine:
        console_port: 23377
        console_token: "<the PEER node's shell.token>"
        accounts: ["+15550000001", "+15550000002"]

    KEYS:
      console_port
              The PEER's console port — its shell.port (default 23475). The link
              rides the peer's console listener rather than a port of its own:
              the handshake, the bind-at-boot-and-HOLD property and the squatter
              protection are already solved there (see shell). A peer dials it on
              the path /peer, which is what tells the peer's limb it is a spine
              wanting a line said and not the operator's editor wanting a seat.
      console_token
              The PEER's shell.token — the secret this node proves it holds when
              it dials. Same nonce/HMAC challenge the editor answers, same module
              (src/shell/auth.mjs), no relaxation: loopback is not an
              authenticator, since a sandboxed local account can dial 127.0.0.1
              as freely as the peer spine can. Wrong or unset = refused.
      accounts
              The phone identities of BOTH accounts, in any form (+1 555 000
              0001, +15550000001, 15550000001 - compared on digits). These are
              EXCLUDED when a chat is keyed across the two accounts, and that
              exclusion is the whole reason two views of one group compare equal.
              Beeper is Matrix, so each account sees the same real group as its
              OWN room: nothing in the two payloads is shared and a chatId cannot
              cross the link. What can is the set of participant PHONE NUMBERS
              (src/bridges/beeper.mjs crossAccountChatKey). An account's own entry
              in its own roster carries no phone number at all, so dropping SELF
              is automatic - but each account sees the OTHER as an ordinary member
              WITH a number, and that is the one difference left between the two
              views. List both, on BOTH nodes: the values must match or the two
              spines cannot agree on which chat is which. Fewer than two
              identities is refused rather than half-working.

    WHEN THE PEER SPEAKS, decided per reply in the reply path itself
    (src/spine/sender.mjs, the one place): if this block is set AND one of the
    accounts identities is a participant of the chat being replied in - i.e.
    the co-account is in that chat - the finished text is handed over the link
    and said there. Otherwise the reply is posted on this node's own account,
    unchanged, with no dial at all. Membership that cannot be READ (a failed
    chat GET, a payload with no roster) counts as absent: this node says it
    itself. A mode:auto reply is never routed - the whole point of that mode is
    that it reads as the operator's own typing, on the operator's own account.

    AND IT ALWAYS ARRIVES. Every refusal listed above falls back to a post on
    this node's own account, logged loudly under [mouth]. That is the INVERSE of
    the fail-closed rule the refusals themselves follow, deliberately: a reply
    said by the wrong mouth is cosmetic, a reply that never arrives is not.

    THE PLACEHOLDER IS NOT ROUTED, IT IS SUPPRESSED. A reply normally posts a
    "thinking" placeholder and edits it in place as the turn streams. On a
    peer-routed chat that placeholder is never opened, because opening it would
    stream the whole answer on THIS account and then say it again on the other.
    So nothing at all is posted here. The price is that the instant ack waits
    for the membership answer (normally a cached read).

    ABSENT = NO PEER: no dialling, no link, and a /peer dial to this node's own
    console is closed on the spot. A node that configures none of this behaves
    exactly as it did before the block existed (tests/peer-mouth.test.mjs locks
    that first; tests/mouth-routing.test.mjs locks the reply path's half).

    SYMMETRIC. Each node's block names the OTHER node's console port and token,
    and both carry the same accounts list, so either spine can be the mouth.

    FAIL CLOSED, LOUDLY. A reply in the wrong chat is worse than no reply - it is
    public before anyone notices. So the receiving node refuses to post when NO
    chat of its own keys to what it was sent, and refuses just as hard when MORE
    THAN ONE does; the speaking node refuses before it dials when its own chat
    cannot be keyed at all (no roster, or fewer than two identities left after
    the exclusions). Every refusal is reported back over the same socket so the
    caller can fall back to speaking on its own account.

    NOT peer_nodes, which answers a different question: that lists node
    IDENTITIES sharing ONE Beeper account. This names a spine on ANOTHER account.

    FINAL TEXT ONLY. The link carries a finished line. Streaming a reply across
    it (the thinking placeholder and its in-place edits) means relaying a message
    IDENTITY across two accounts, and is deliberately out of scope.
  `,

  conversation_defaults: `
    The node's own defaults (operator 2026-10-26: "join networks.telegram.allowed_users
    into conversation_defaults.allowed_users").

    KEYS:
      allowed_users
        THE OPERATOR AND THE NODE'S OTHER OWNERS: stable sender ids of any
        network, mixed. Defined here, at the ROOT, and always allowed: they
        command this node and wake every one of its beings. allowed_users lists
        JOIN by inheritance, never replace (operator 2026-11-07): the lists
        below the root (networks.<surface>, agents.<name>.conversation_defaults,
        a conversation's own) only ADD people, so who may wake a being is the
        union of them all. "*" in any list = anyone; [] adds nobody and shuts
        nobody out. "*" names nobody as an owner here. The account owner and the
        authenticated console always pass, on a person's line only. A being's
        own line is admitted by "*" alone, whatever id it carries; else the chat
        is asked (src/spine/router.mjs ownersOf / isOwner / mayWake).
  `,

  networks: `
    Per-surface config wrapper (operator 2026-07-09).

    SHAPE:
      whatsapp | telegram | signal:
        admin_chat_ids
          STABLE command-channel ids — chats that accept /agents, /restart, … ; a
          LIST; a node may own several. The FIRST admin chat of whatsapp (the
          Self-DM), else of telegram, else of any other surface, gets the
          lifecycle lines: "↻ /restart… (pid)" going down, "✅ egpt back up!" /
          "✅ egpt started" at boot (src/spine/boot.mjs announceChatId). Named
          chat_ids until 2026-11-03.
        allowed_users
          OPTIONAL. This surface's owners — STABLE sender ids that may command
          this node on THIS surface, and whom a being answers here — jids /
          Beeper room ids, NEVER display names. Set, it ADDS to the top-level
          conversation_defaults.allowed_users on this surface (the lists join,
          2026-11-07); that list applies either way. [] adds nobody. The
          account owner is always allowed.

    Ids are per-surface NAMESPACES (a WhatsApp jid authorizes nothing on
    Telegram). ONE resolver reads each key (src/spine/router.mjs ownersOf,
    adminChatIdsOf).

    BACK-COMPAT: the pre-rename chat_ids is still read where admin_chat_ids is
    absent, and the OLD top-level whatsapp: / telegram: / signal: blocks plus a
    SINGULAR chat_id are still accepted (a singular chat_id normalizes to a
    1-element list). Prefer networks: when present.
  `,

  dir_sync: `
    Folder watcher (docker/scripts/dir-sync): runs a command when a folder
    changes, and optionally again on a slow timer. Replaces the old dir-sync.conf.
      DEFAULT: absent / enabled false — the script does nothing.

    SHAPE
      dir_sync:
        enabled: true
        fallback_timer:        # 2nd, slower watcher: runs EVERY folder's command each N min
          enabled: true        #   (catches changes inotify cannot see, e.g. made on Google Drive)
          minutes: 30
        exec: ""               # optional prefix that runs a command inside a container, e.g.
                               #   "docker exec -u egpt ctr bash -c"; empty = run locally
        path_map: { from: /home/ubuntu, to: /srv/egpt/ubuntu-home }   # optional: watch, on the
                               #   host, the place where a container path really lives
        folders:
          - name: drive          # label in the log
            path: /abs/folder    # watched recursively
            command: /abs/sync.sh
            quiet_seconds: 15    # DEFAULT 15 — wait this long without changes before running

    Read by the script itself, not the spine. Restart it after editing.
  `,

  echo: `
    Does THIS node post the 👂 transcript echo — operator
    2026-07-09.
      DEFAULT: true — posts a voice note's transcript back into the chat.
      false — transcribes + LOGS the note but NEVER posts the 👂.

    An interim per-node boolean (it repurposes the old transcribe_ack gate); a
    LATER phase rotates the echoer across co-account nodes via HRW (see
    echo_timeout_ms).

    NET: a node posts the 👂 iff echo is true AND the note is younger than
    echo_max_age_ms.
  `,

  echo_priority: `
    LEGACY back-compat for the 👂-echo candidate set — SUPERSEDED by
    transcription_service.echo.peer_priority (operator 2026-07-24, HRW revival).

    A LIST of node names, e.g. [do, kg]. Still READ as a fallback when
    transcription_service.echo.peer_priority is absent, so a not-yet-migrated
    config keeps booting through the deploy→migrate window; new configs put the
    list under transcription_service.echo.peer_priority.

    The winner is now picked PER NOTE by HRW keyed on the note's audio-byte
    sha256 (node-stable), NOT by a fixed list position — but the list order
    remains the HRW hash-collision tiebreak (earlier = higher).

    A node that echoes MUST appear in the resolved set or boot is FATAL (this
    kills the silent-divergence class).

    FALLBACK CHAIN: this key → peer_nodes → [node_name] (a solo node is
    always rank 1). echo:false opts this node out entirely.
  `,

  echo_timeout_ms: `
    LEGACY back-compat for the 👂-echo ordered-failover step — SUPERSEDED by
    transcription_service.echo.timeout_ms (operator 2026-07-24). Still READ as a
    fallback when transcription_service.echo.timeout_ms is absent.

    A lower-ranked co-account node posts a voice note's 👂 only if the higher
    ranks stay SILENT, waiting (rank-1)*timeout_ms first (rank-2 at 1×, rank-3
    at 2×, …) and standing down the instant it observes the note's 👂 from a
    higher rank. Covers an OFFLINE/silent picked node without dropping the echo
    — still exactly one poster, ordered.

      DEFAULT: 20000 — GENEROUS on purpose: a waiter cannot tell "rank-1 DOWN"
      from "rank-1 SLOW", so too-short pre-empts a merely-slow winner → DOUBLE
      👂; too-long = slow failover.
  `,

  echo_max_age_ms: `
    Never echo a voice note whose OWN timestamp is older than this (operator
    2026-07-09, Zurikar incident; renamed from the old
    network.transcribe_ack_max_age_ms).

    A Beeper resync can re-deliver ancient backlog notes, and the 👂 is a
    live-conversation courtesy, not an archaeology announcement.

      DEFAULT: 3600000 (1h)
      0 or negative = no bound

    The note is still transcribed + logged; only the in-chat 👂 is suppressed.
    A note with no parseable timestamp echoes normally (fail-open).
  `,

  echo_coverage_similarity: `
    Coverage threshold 0..1 for the content-similarity echo check (operator
    2026-07-12).

    Before this node posts a voice note's 👂, it queries the chat for replies to
    that note and compares their transcripts to this node's OWN transcription by
    normalized word-token overlap. A reply whose tokens overlap this node's
    transcription by >= this fraction counts the note as already-covered, so this
    node does NOT echo (and a pending failover promotion re-checks at fire time
    and stands down).

      DEFAULT: 0.6

    Same-model transcripts are near-identical; this is lenient enough for minor
    drift (a duration prefix, an emoji, a mis-heard tail).

    This ON-DEMAND query replaced the in-memory observed-set + arrival-lag/
    reconnect scaffold: the chat is the source of truth, so coverage is seen in
    any delivery order with no marker in the decision.
  `,

  transcription: `
    Transcription config block.

    KEYS:
      enabled
        Global on/off. DEFAULT: on. Also gated per-conversation.
      mode
        The ENGINE.
        ENUM: "whisper-server" | "whisper-cli"
        DEFAULT: inferred — server.endpoint + token present ⇒ whisper-server,
        else whisper-cli.
        whisper-server POSTs each note to server.endpoint; ANY failure/timeout
        falls back to whisper-cli, so a dead server only costs speed.
        whisper-cli spawns the binary per note.
      posts_back_delay_ms
        How long to HOLD a voice note's 👂 transcript before posting — the
        transcript reaches the model INSTANTLY, only the in-chat echo is
        delayed. Each note is INDEPENDENT, posted as a reply to itself this many
        ms after IT was recorded, never coalesced.
          0 = immediate (recommended — with per-note keys there is no burst to
              coalesce, and a long hold can drop the echo on a restart)
        RETIRED AS A FLAT REGISTRY KEY (operator ruling 2026-07-26, ONE key).
        This block is the LEGACY engine shape; the live home for the whole
        concern — engines, paths and the post-back variables — is
        transcription_service:, resolved across the THREE rungs of
        src/spine/config-resolver.mjs:
          config/config.yaml < config/conversations.yaml (the entry)
                             < <entity>/config.yaml     — nearest wins.
        So a conversation now writes transcription_service.posts_back_delay_ms
        at whichever rung it wants, not a flat posts_back_delay_ms on its
        registry record. Value semantics are unchanged:
          unset/null        = the rung above
          -1 (any negative) = NEVER echo the 👂 (still HEARD: the model +
                              transcript.md get it, it is just not SPOKEN)
          0                 = immediate
          N                 = N ms debounce
        The old PRECEDENCE is gone with the old key: a registry delay used to
        force posts_back TRUE even against a folder's posts_back:false. That was
        back-compat, and it is plain rung order now — nearest the room wins.
      server
        The endpoint engine — a remote worker e.g. DOLLY, or a resident server.
          endpoint   URL, e.g. "http://192.0.2.50:23390"
          token      shared HMAC-SHA256 secret, SAME on both machines;
                     unsigned/stale >60s rejected
      cli
        The whisper-cli engine + universal fallback.
          command          whisper-cli path
          model_path       REQUIRED
          language         ISO 639-1, e.g. es
          ffmpeg_command   ffmpeg path
          threads
          server           {...resident whisper-server, worker-role
                           optimization...}

    MIGRATION READ-FALLBACKS:
      mode              <- endpoint presence
      server.endpoint   <- transcription.endpoint / transcription_endpoint
      server.token      <- transcription.token / transcription_token
      cli               <- transcription.whisper /
                           whatsapp.media.audio_transcribe
  `,

  transcription_service: `
    THE ONE TRANSCRIPTION KEY (operator ruling 2026-07-26: "on transcriptions
    can be joined under the same key; the configurations 'remote', 'cli', etc,
    the paths, the post-back variables, etc"). Declarative per-note fallback
    (docs/TRANSCRIPTION-SERVICE-PLAN.md; supersedes the transcription.mode
    shape).

    IT IS A RUNG-RESOLVED KEY, not a node-only one. The same name is read at all
    three rungs of src/spine/config-resolver.mjs, deep-merged per leaf so a
    folder pinning one flag keeps the node's engine chain:
      config/config.yaml < config/conversations.yaml (the entry)
                         < <entity>/config.yaml      — nearest the room wins.
    It replaced the three differently-named homes this concern used to have: the
    node's transcription_service:, the entity folder's transcription:, and a
    flat posts_back_delay_ms on the conversations.yaml record. No migration
    (operator: "do not concern about live profiles") — the old names are simply
    not read any more.

    KEYS:
      enabled
        On/off at this rung. DEFAULT: on. HEARD — transcribe at all.
      posts_back
        SPOKEN — echo the 👂 transcript into the chat. DEFAULT: OFF, OPT-IN —
        only an explicit true (the boolean; a stringy yes is not one) turns it
        on. Typically set at an entity rung. Operator ruling 2026-09-13
        ("postback must default to false, true is an 'unsafe' default"): it used
        to default on, and a profile carrying no transcription_service: block at
        all auto-enrolled and posted 👂 transcripts into real group chats.
        Hearing is invisible and stays default-on; speaking into a chat is not.
      posts_back_delay_ms
        Trailing debounce before the echo. Negative = never echo (still HEARD).
        0 = immediate. Absent = the rung above, then the shared floor.
      listening_reaction
        🎧 on a voice note while this node decodes it, off when done.
        ENUM: false (DEFAULT) | true | "operator" — operator = only notes the
        operator sent (isSender or networks.<surface>.allowed_users, the same
        check that authorizes commands). Operator 2026-10-18: an automatic
        reaction reaches whoever sent the note. Per chat, on its
        conversations.yaml entry: transcription_service: { listening_reaction: true }
      use_config
        Name of the active profile — THE one line that differs REVE vs DOLLY on
        a mirrored config.yaml.
      <profile-name>
        fallback_order
          [<engine-name>...] — tried per note in order, first transcript wins.
        <engine-name>
          type: "whisper-server-remote"
            POST to endpoint + token (HMAC).
              connect_timeout_ms  liveness probe — fail fast if the endpoint is
                                  down. DEFAULT: 3000
              timeout_ms          the longest the worker may stay silent; one
                                  still decoding says so every 10 s and is waited for.
                                  DEFAULT: 120000
              cooldown_ms         circuit-breaker — a failed/unreachable remote
                                  is SKIPPED until it elapses. DEFAULT: 30000
          type: "whisper-server-local"
            Resident whisper.cpp server: command, model, host, port, language,
            extra_args, anti_repetition. LAZY-spawned the first time it is
            reached; cli covers the warm-up.
              timeout_ms  as on whisper-server-ecs
              audio_ctx  "auto" | absent — as on whisper-cli, sent per request
                         (4.5 s note on large-v3: 23.9 s → 8.6 s, same text).
                         The cli's audio_ctx, when set, wins (like language).
          type: "whisper-server-ecs"
            whisper-server in an ECS service that sleeps at desired count 0.
              cluster, service, region, port (DEFAULT 8089)
              credentials         secrets/<name>: line 1 key id, line 2 secret
              wake_timeout_ms     a note waits at most this for a ready task,
                                  then the next engine. DEFAULT: 240000
              idle_stop_ms        desired 0 after this long with no note in
                                  flight (also armed at boot). DEFAULT: 1200000
              cooldown_ms         after a failed wake: one quick check per note
                                  (a task already up?), no wait, no wake.
                                  DEFAULT: 600000
              poll_ms             task poll while waking. DEFAULT: 5000
              connect_timeout_ms  GET / readiness probe. DEFAULT: 3000
              timeout_ms          DECODE budget per request, plus 2 s per second
                                  of audio, 290 s at most. A recording over 60 s
                                  is one request per piece. DEFAULT: 120000
              language            wins over the cli's language on this rung
              audio_ctx           as on whisper-server-local
          type: "synced"
            ANOTHER node's transcription of the same note, read from the shared
            conversation folder: its transcript.<from>.md, matched by the audio
            hash on the (voice transcription, Ns, audio <hash>) line. No model,
            no network unless ask. Declines when from is this node. When the chat's folder
            has another name on that node, its transcript (or a side group's
            transcript-<name>.<from>.md) is found by the chat_id in its head.
            LATE TEXTS: each hour a node with this rung looks again for its voice
            notes of the last 7 days that have no text (the wait ran out, the
            node was asleep) and records what it finds as the note's outcome
            line; no being is woken, nothing is posted in the chat. Once a day,
            from 09:00, the notes still without a text go to log_to_group
            (system_messages.untranscribed_notes); none, no line.
              from      node name whose transcript to read (required)
              wait_s    wait at most this long for the line, then the next
                        engine. DEFAULT: 120
              poll_ms   how often the file is checked (stat; read only when
                        changed). DEFAULT: 2000
              ask       true: also ask that node, for a note it never hears
                        (this node's app, or heard while it was off). The
                        audio (max 50 MB) goes in one request file in
                        knowledge/_transcribe/<from>/, so it needs sync with
                        knowledge on, on both nodes; every sync.nodes node
                        holds it until answered. DEFAULT: off
              keep_h    how long an unanswered request waits for that node;
                        an answer after wait_s is a LATE TEXT. DEFAULT: 168
          answer_with: [<rung>, …]   (beside fallback_order, not a rung)
            answer other nodes' requests, decoding with these rungs of this
            profile and no other (name the one with the model you want; a
            synced rung is never used). One at a time; no text after retries
            at 1, 5 and 30 min is answered as a failure. DEFAULT: off.
            RESTART key.
          type: "whisper-cli"
            command, model_path, language, ffmpeg_command, threads — the
            always-available floor.
              audio_ctx  "auto" | absent. DEFAULT: absent — off, the full
                         window as before. whisper.cpp's encoder ALWAYS runs a
                         full 30 s window (audio_ctx 1500 = 50 frames/s), so a
                         5 s note costs as much as a 30 s one (~52 s per pass
                         on a 2-vCPU box with ggml-small). auto passes -ac sized
                         to EACH note: ceil((duration_s + 2) * 50 / 64) * 64 —
                         a 2 s margin, rounded up to a multiple of 64, never
                         under 512 (at 320 a 3 s note looped, 384+ did not) —
                         and omits it once that reaches 1500 (~28 s+), so long
                         audio is never truncated. 10.5 s note → -ac 640, ~61 s
                         → ~30 s, same transcript. extra_args still override.
                         Also reaches the whisper-server rungs (see above).

    A change of WINNING engine posts one ⚠️/✅ to the operator Self DM
    (transition-only, never per note).

    Absent → a profile is synthesized from the legacy
    transcription.{mode,server,cli}, so an un-migrated node is unchanged.

    WINNER-SELECTION (operator 2026-07-24): a nested echo block decides WHICH
    co-account spine posts a voice note's 👂 transcript when two spines share
    ONE Beeper account (else BOTH post → double-👂).
      echo:
        method
          hrw — the ONLY method implemented. A foreign value warns at boot and
          falls back to hrw (behavior does not branch on it yet).
        participants
          Descriptive only, e.g. group-members.
        peer_priority
          [do, kg] — the HRW candidate set AND the hash-collision tiebreak
          order. Write it IDENTICALLY in both co-account configs.
        timeout_ms
          Ordered-failover step. DEFAULT: 20000

    HRW (rendezvous hashing) picks the poster PER NOTE keyed on the sha256 of the
    DOWNLOADED AUDIO BYTES — byte-identical on both nodes (same Beeper
    attachment), so both nodes compute the SAME ordering and AGREE on the winner.
    This is the node-stable key that makes the revival safe: the removed HRW was
    keyed on the note's Beeper message id, which is NODE-LOCAL, so the two nodes
    diverged (~1/4 double-👂).

    Rank 1 posts now; a lower rank arms a promotion at (rank-1)*timeout_ms that
    stands down if the note is already covered — exactly one poster, ordered
    failover. A node that echoes MUST appear in peer_priority or boot is FATAL
    (kills the silent-divergence class).

    BACK-COMPAT:
      peer_priority  <- legacy top-level echo_priority → peer_nodes →
                        [node_name] (solo node = rank 1)
      timeout_ms     <- legacy echo_timeout_ms → 20000
    The top-level echo:false opts a node out entirely (transcribed + logged,
    never posts the 👂).
  `,

  transcriptor: `
    WORKER-spine role block (the GPU box, e.g. DOLLY; REVE must NOT set this).

    KEYS:
      enabled
        true = this egpt service answers POST /v1/transcribe for a main spine;
        it holds NO conversation context and sends NOTHING outbound.
      port
        DEFAULT: 23390 — what a remote spine's transcription.server.endpoint
        points at.
      bind
        DEFAULT: "127.0.0.1" — set "0.0.0.0" or this machine's LAN ip to accept
        the main spine. NEVER expose to the internet.
      server
        The resident whisper.cpp server the worker POSTs to — loads the model
        ONCE instead of per note, ~12s→~2s. Omit → per-note whisper-cli.
          enabled           true → the daemon spawns + supervises it
          command           whisper-server exe path
          model             GGUF; falls back to transcription.cli.model_path
          host              DEFAULT: 127.0.0.1
          port              DEFAULT: 8089
          language          falls back to transcription.cli.language
          extra_args        appended after -mc 0 -sns
          anti_repetition   DEFAULT: true — -mc 0 -sns at launch

    The cli binary/model come from transcription.cli (point it at the GPU build).

    AUTH via transcription.server.token (the same value on the worker + the main
    spine); unsigned/stale requests are rejected and logged to
    ~/.egpt/logs/transcriptor.log.

    Install on the worker with setup\\install-worker.cmd (firewall + service,
    self-elevating).

    LEGACY READ-FALLBACKS:
      server  <- whatsapp.media.audio_transcribe.server
      token   <- transcription_token
  `,

  synthesizer: `
    WORKER-spine role block (the GPU box, e.g. DOLLY; REVE must NOT set this) — the
    text-to-speech counterpart to transcriptor: above. Piper renders the text, ffmpeg
    transcodes to Opus/ogg.

    KEYS:
      enabled
        true = this egpt service answers POST /v1/synthesize for a main spine; it holds
        NO conversation context and sends NOTHING outbound.
      port
        DEFAULT: 23391 — what a remote spine's voice_service endpoint points at.
      bind
        DEFAULT: "127.0.0.1" — set "0.0.0.0" or this machine's LAN ip to accept the main
        spine. NEVER expose to the internet.
      server
        token  HMAC auth (same value on the worker + the main spine's voice_service
               engine block); unsigned/stale requests are rejected and logged.
      engine
        "piper" (DEFAULT) | "kokoro". With kokoro and Piper installed, a failed render
        falls back to piper for that request (one log line). The client's voice names the
        piper voice (the fallback; unused with kokoro-only); the kokoro voice is set here.
      kokoro
        voice  DEFAULT "ef_dora" · lang  DEFAULT "es"
        python  interpreter with kokoro-onnx (e.g. /opt/kokoro/venv/bin/python on a
                Mac). DEFAULT: the piper venv's python under RADIO_PIPER.
        dir     folder holding kokoro-v1.0.int8.onnx + voices-v1.0.bin.
                DEFAULT: $RADIO_PIPER/kokoro.
        A host WITHOUT Piper sets engine: kokoro + kokoro.python + kokoro.dir and needs no
        RADIO_PIPER; a kokoro failure there is a plain 500 (no fallback).
      ffmpeg_command
        ffmpeg path for the WAV->Opus/ogg transcode. DEFAULT: "ffmpeg" (PATH lookup).
        Deliberately NOT shared with transcription.cli.ffmpeg_command — set it again
        here if the same binary should serve both.

    The piper binary + voice models are NOT config: pythonPath and voicesDir are derived
    from the RADIO_PIPER environment variable (venv/Scripts/python.exe and voices/ under
    it) — machine-local layout, not a portable config value. Missing RADIO_PIPER refuses
    to start (logged), same as a missing token.

    voice is whitelisted per-request against the .onnx files actually present in
    voicesDir — an unrecognized voice is a 400, never an attempted file open.
  `,

  voice_service: `
    Client-side TTS config — the voice_service.js analog of transcription_service: above
    (rung-resolved the same way, across config/config.yaml < config/conversations.yaml
    < <entity>/config.yaml, nearest the room wins), minus the echo/HRW section (that
    problem is specific to transcription's double-post race and does not apply here —
    a voice reply is sent by exactly one spine, the one running the turn).

    KEYS:
      use_config
        Name of the active profile.
      <profile-name>
        voice
          The voice name this profile renders replies as by default (e.g.
          "es_MX-claude-high") — must match a model file the worker's
          voicesDir actually contains.
        fallback_order
          [<engine-name>...] — tried in order, first successful render wins.
        <engine-name>
          type: "piper-server-remote"
            POST to endpoint + token (HMAC), the same scheme transcription's
            whisper-server-remote uses.
              endpoint            e.g. "http://192.0.2.102:23391"
              token               HMAC auth; SAME value as the worker's synthesizer.server.token
              connect_timeout_ms  liveness probe — fail fast if the endpoint is down.
                                  DEFAULT: 3000
              timeout_ms          render/decode budget. DEFAULT: 20000
              cooldown_ms         circuit-breaker — a failed/unreachable remote is
                                  SKIPPED until it elapses. DEFAULT: 30000
  `,

  rooms: `
    Multi-member rooms config.

    KEYS:
      routing_enabled
        Boolean. DEFAULT: FALSE — the MASTER SAFETY SWITCH for live room
        fan-out. While false, /rooms commands still configure rooms but NO
        message routing happens. Flip true to let a contributing member message
        fan to the room's other members + shared transcript. Default off because
        a routing loop bug would spam real groups; enable + verify on a test
        room first.

    A room's roster lives in the ROOM'S OWN config.yaml — a room is a
    conversation on surface "room", so that is
    ~/.egpt/conversations/room/<name>/config.yaml (managed via /members), not
    here.
  `,
  agents: `
    Unified agent registry (operator 2026-07-02, new-config-only) — the ONE
    block for local beings + mesh addressing.

    REQUIRED: boot fails without an agents block. There is NO default agent
    (operator 2026-10-22): every agent whose mode in a chat is on/auto takes
    every line there, a named one takes it by its own mode, nobody on and
    nobody named → recorded, no reply.

    A map of canonical name -> the fields below.

    AGENT FIELDS:
      configuration
        The agent's brain def, in ONE of TWO forms (operator 2026-09-07). Both
        resolve through the SAME registry entry point (src/spine/brains.mjs
        resolve).

        1. A STRING — the bare NAME of an agent-type file,
           config/agents/<name>.yaml, merged across the layers:
             src/brains built-in < config/agents < a conversation's brains/
           e.g. configuration: "sonnet-high" points at
           config/agents/sonnet-high.yaml. A NAME, never a path: a value
           carrying / or \\ is rejected loudly, not joined.

        2. An INLINE MAP — the def written straight here:
             configuration:
               type: ccode
               model: haiku
               effort: low
               verbose_thinking: true
               personality: egpt
           An inline map has no filename, so it is NOT merged with any layer —
           not the shipped src/brains file, not config/agents/<x>.yaml, not a
           conversation's brains/, even if one shares its name. What is written
           here is the whole def.

        For a relay agent, configuration is the literal "relay" (a STRING; an
        inline map is never a relay), or simply absent.

        A configuration that is neither — a list, a number, an empty map, a
        path-shaped string — THROWS at resolution, naming the agent. It is
        never silently swapped for a default.

        OVERRIDDEN PER CONVERSATION (operator 2026-09-17) in conversations.yaml:
        contacts.<surface>[<id>].agents.<name>.configuration, in either form.
        It joins the room scope like access_level. An unusable value there (the
        refusals above, or a name with no file) is logged on every turn and
        the agent runs on this configuration instead.
      handles
        ["e","egpt",...] — the @<token>s that WAKE this agent (operator
        2026-07-26: "the yaml key can be discarded, an agent reacts if its
        handle is invoked").

        DECLARED  = the COMPLETE wake list; the map KEY does NOT route.
        ABSENT    = the map key serves as the handle.
        []        = a complete list that is empty: NO @token reaches this
                    agent.

        The map KEY is still the BEING-ID (warm sessions / thread blocks /
        transcripts) — it simply stopped being an address. This is what lets a
        node keyed "egpt" display and answer as "don" WITHOUT also answering
        @egpt, which is how one message got two replies across the two spines.
      voice_handles
        ["perrito","perro",...] — SPOKEN aliases that wake this agent from a
        voice note's whisper TRANSCRIPT, matched at the START of the transcript
        (never \`@\`-prefixed — whisper output never produces one; the start is
        the same rule a bare \`handles\` token follows. Operator 2026-09-09: it
        used to match anywhere in the sentence, which woke beings on ordinary
        words — "el rey", "un perro"). A sibling list to \`handles\`, not an
        extension of it: text and voice wake independently.

        DECLARED  = the COMPLETE spoken-alias list.
        ABSENT    = no spoken alias reaches this agent — unlike \`handles\`,
                    there is NO map-key fallback.
        []        = same as absent: no voice wake.
      fallback_handle
        OPTIONAL (operator 2026-08-31) — ONE MORE @token this agent wakes on,
        but ONLY where a named OTHER identity is not in the chat:

          fallback_handle: { handle: e,        unless_present: "+15550100002" }
          fallback_handle: { handle: [d, don], unless_present: "+15550100002" }

        reads "also wake on @e, unless +1347… is a participant here". Where
        that identity IS present the token belongs to the OTHER account's
        agent and this node stays silent — which is what keeps one @e from
        waking two spines.

        WHY IT EXISTS: kg and do stopped sharing one Beeper account. do runs on
        a second account (+1 555…, "Rodz") and carries a relay agent \`e\` that
        forwards to ekg.kg, so @e is ANSWERED by kg's brain but POSTED from a
        visibly different account — the point of the arrangement. The cost is
        that \`e\` became a handle on do ONLY, so in every chat the 347 account
        never joined — most chats, and every room — @e reached nobody.

        SHAPE: both keys REQUIRED. A declaration missing either is IGNORED —
        a \`handle\` with no \`unless_present\` would be an unconditional extra
        wake token, which is what \`handles\` is for.
        \`handle\` is a STRING **or a LIST** (operator 2026-09-01), the same
        shape \`handles\` has: each node reaches the other's persona through a
        relay agent gated by this token, and a persona answers to more than one
        name — do's to \`d\` AND \`don\`, kg's to \`e\` AND \`egpt\`. Every token
        in the list carries the SAME unless_present, because the list is ONE
        peer agent's addresses, not several policies. Blank entries are dropped;
        an all-blank list is the same as declaring no fallback.
        unless_present takes a PHONE NUMBER (compared on digits only, so any
        punctuation works) — the one identifier that means the same thing on
        both accounts — or a raw participant id (shortChatId-normalized, same
        as allowed_users).

        SELF-CONTAINED: this node declares only the handle and the identity
        that pre-empts it. It reads nothing of the other node's config.

        MEMBERSHIP, NOT LIVENESS: "did the other node answer?" is unusable —
        it may just be slow, so every message would carry a timeout.
        Membership is static and answered LOCALLY from this account's copy of
        the chat (bridge chatHasParticipant: cached, 15m TTL, no round trip
        for a 1:1). A ROOM (surface \`room\`) has no participants at all, so
        the peer is DEFINITELY absent there and the fallback always applies.
        If membership cannot be established at all, the agent does NOT wake
        (the token stays its owner's) and the reason is logged — the declared
        \`handles\` above are unconditional and always work.
      relay_channel
        Marks a RELAY agent — the chat this agent forwards to: a chat NAME or a
        raw Beeper room id in SHORT form (no "!" / ":beeper.local", operator
        2026-07-03). The bridge send/stream resolves names via resolveChatId, so
        BOTH work.
      to
        OPTIONAL (operator 2026-07-05) — a declarative NEXT HOP
        "<being>.<node>": the relay agent re-addresses the message onward to
        that being on that node, posting into this agent's relay_channel; the
        next node re-relays via ITS own agent entry, forming a chain
        (@carol→don.do→wren.kg→…) that terminates when a hop resolves to a LOCAL
        being, which answers; the reply routes back the way it came.
        Absent to = open-channel (the owner of this being on the far end
        answers).
      body_emoji
        Prefixes this agent's outbound messages.
      use   (alias, older spelling: beeper_connection)
        OPTIONAL (operator 2026-08-30; spelled use: since 2026-09-10) — names
        a <name> block under the top-level beeper: (above) this agent's outbound
        replies ride, for a node wired to MORE THAN ONE Beeper account. use:
        wins if an agent carries both. OUTPUT ONLY: it cannot make that
        connection an ear, and the node still hears where beeper:'s ear rules
        say it does. ABSENT ⇒ this node's ordinary
        single-connection resolution (beeper.use) — NOT the literal 'main':
        a beeper: { main: {...} } block with no use key falls through to
        beeper_token/the BEEPER_ACCESS_TOKEN env var today, and an absent
        beeper_connection must keep landing there too, never on a guessed
        'main' entry. One bridge instance is opened per DISTINCT TOKEN actually
        referenced across every agent (dedup by the resolved token, not the
        connection name) — a node where no agent sets this collapses to
        exactly one bridge, byte-identical to before. Applies to this agent's
        own OUTBOUND sends (the sender + reply-actions limbs); inbound
        dispatch, mesh relay, and node-lifecycle posts (restart announce, /ask
        advice channel, operator commands) are unaffected and still ride the
        node's single default connection.
      name
        Display label the bridge stamps as "<body_emoji> <name>: <reply>".
        DEFAULT: the map key.
      default
        RETIRED (2026-10-22), ignored — boot logs one line per agent carrying it.
        (A conversation's OWN agents.<name>.default: true in conversations.yaml
        is a different thing: that chat's owner; see heartbeats.)
      background_agents
        OPTIONAL { model, effort } for the sub-agents this being launches; wins over
        the node's top-level background_agents key by key. See background_agents.
      heartbeats
        OPTIONAL Boolean (operator 2026-10-15). false = a conversation whose
        own default agent this is (conversations.yaml agents.<name>.default:
        true, e.g. one dispatch.stranger_agent seeded) loads NO heartbeats —
        neither its rungs' blocks nor its heartbeats/*.yaml files are read.
        See src/spine/config-resolver.mjs.
      actions
        OPTIONAL list (operator 2026-10-15) of the spine-executed limbs this
        agent may emit: book, email (top-level book: / email:), group
        (2026-10-26: /group photo <path> | title <text> | description <text>
        sets THIS chat's own photo, title or description; a Telegram topic's
        are its group's; the bot must be an admin with "Change group info";
        the photo is a file in the conversation folder, checked like /media;
        outcome set | failed (+ Telegram's reason) | not-supported (not a
        Telegram chat), returned to the being as a wake turn), ban (2026-12-08:
        /ban #<id> [minutes] [reason] mutes the SENDER of that message in this
        chat through the media-flood ban; /bans, /unban and state/bans.json
        cover it; never an allowed user, a being, the mouth or this node's own
        accounts; one line in log_to_group; no wake turn). Absent = none:
        the verb is refused and logged, never run.
      silent
        OPTIONAL Boolean (operator 2026-12-08). true = an INVISIBLE being (the
        moderator): its turn shows nothing in the chat - no emoji train, no ⏳,
        no ✓, no steer ack, no words, no failure line - and it wakes only on a
        line from someone who is not an allowed user, a being, the mouth or
        this node's own account (never a reaction). The only thing it can do is
        a limb its actions list enables, and only /ban runs for it (reply,
        react, media... are refused and logged). src/spine/gating.mjs decide.
      public
        OPTIONAL Boolean (operator 2026-10-15). true = a public-facing agent
        (edw-marketer): the person in its chat sees only its reply text - no
        "⏳ Thinking…" placeholder, no persona prefix, no visible signature
        (the invisible node frame stays), no error line. A failed or empty
        turn is noticed in log_to_group instead (admin_channel when that is
        unset; 2026-11-20; src/spine/sender.mjs plain branch,
        src/bridges/persona-wrap.mjs).
      mode
        OPTIONAL (operator 2026-07-25) — THIS agent's own default reply-mode.
        ENUM: on | auto | mute | mention-direct | mention | accum | off

        'mute' (operator 2026-10-16) is LOG ONLY: the chat is recorded like
        any non-off mode (transcript, media, voice), but the agent runs no
        turn at all - not even when an allowed user calls it by handle.
        'off' records nothing.

        'accum' (operator 2026-07-26) GATES EXACTLY LIKE 'mention' — same
        answer for every mention state — and additionally PROMPTS the turn it
        allows with everything this conversation recorded SINCE THIS AGENT'S
        LAST TURN, labelled beside the triggering line ("THIS LINE IS THE
        PROMPT … THE FOLLOWING IS ACCUMULATED CONTEXT"). Why: send_to_egpt:
        'mode' means the agent only runs a turn on messages it will ANSWER, so
        everything in between never reaches it — the 2026-07-26 incident, an
        un-@mentioned message about skin cells then "@e da una opinión bien
        fundamentada", answered from the topic of twenty minutes earlier.
        (send_to_egpt itself is retired, 2026-10-23.)
        ⚠ THE NAME IS REUSED, THE MECHANISM IS NOT: the ORIGINAL accum (retired
        2026-07-01) buffered a chat's bursts and flushed the batch once per
        heartbeat. This one does NOT batch, does NOT touch the heartbeat and
        does NOT change WHEN a turn runs — only what it is prompted with.
        The window is the GAP, not a time span: the boundary is this agent's own
        reply LINE in transcript.md, read backwards from the end (a withheld
        reply counts — that turn ran; an agent that never replied here gets the
        whole tail). No clock parsed, no state kept, no second store. Bounded
        by an 8000-character CONSTANT that keeps the MOST RECENT part and says
        so. Source: src/transcript-log.mjs, src/spine/spine.mjs runReplyTurn.

        It is the rung between the per-conversation mode and the node-wide
        dispatch.auto_default_mode, so two agents can hold DIFFERENT modes in
        the SAME chat — e.g.  e: {mode: mention}  answers a mid-sentence @e
        while  don: {mode: mention-direct}  stays silent unless named at the
        head. Applies to a RELAY agent too: a mesh target is gated as its OWN
        agent.
        DEFAULT: absent ⇒ dispatch.auto_default_mode, for every agent alike.
        ⚠ It applies in EVERY chat the node hears: "on"/"auto" here means this
        agent answers every line everywhere (boot warns). Set those per
        conversation instead.
        OVERRIDABLE PER CONVERSATION in conversations.yaml under the entry's
        agents: block — contacts.<surface>[<id>].agents.<name>.mode — which
        layers over the entry's existing <name>: block field-by-field, so an
        operator can pin one agent's mode in one chat without disturbing the
        threadId/readonly the spine writes there.
      paths
        Marks a MULTIPATH relay - a LIST of single-key maps
        { <label>: { relay_channel, network?, to? } }, one per path; every
        message goes through every path (operator 2026-07-06). The agent is an
        ordinary map, so it carries handles:/surface:/mode: like any other
        (operator 2026-07-26). Multipath used to be the agent VALUE itself
        being that list, which left it addressable only by its map key.
      conversation_defaults
        OPTIONAL (operator 2026-08-15) - a sub-block of this agent's GLOBAL
        defaults for the fields below, each overridable per conversation. The
        NESTING is deliberate and IS the allowlist: only a field living inside
        conversation_defaults ever gets the two-tier "global default,
        per-conversation override" treatment; a REGISTRY/structural field
        sitting as this agent's direct sibling (handles, configuration,
        relay_channel, default, name, body_emoji, …) never does, by
        construction - no code-side allowlist to keep in sync as fields are
        added. A third two-tier field needs no code change to become one:
        just nest it here and read it the same generic way.
          allowed_users
            A list of sender ids (same shape/normalization as
            networks.*.allowed_users - matched via shortChatId, so a short or
            legacy full-form id both work). ADDS people to the node's owners
            (operator 2026-11-07: top-level conversation_defaults.allowed_users
            plus networks.<surface>.allowed_users where set, always allowed);
            the lists join, never replace. A list holds ids or "*" only: "*" in
            any of them = anyone; [] adds nobody. A sender on none of the
            lists cannot reach it; its @mention falls through exactly as
            if it never matched (silent, same convention as the surface pin).
            No mode is above it (operator 2026-10-16): such a sender never
            wakes this agent, not by handle, quote-reply, the persona
            fall-through or an 'on' chat; the line is still recorded.

            Replaces the retired TYPE-FILE dangerous: true reachability
            mechanism (meta-engineer.yaml, evicted 2026-08-15 - "i think the
            'dangerous' key is mistake"). dangerously_skip_permissions: true on
            a type file is STILL a real, meaningful flag - see CONFINEMENT
            below - it is just no longer a reachability gate; who may trigger an agent is
            controlled here and by access_level instead. An explicit id list is
            independent of ev.authorized/isSender (the per-NETWORK owner
            concept); only an unset list reads the node's owners.
          allowed_users_inheritance
            Boolean. DEFAULT: true (operator 2026-11-09). false makes this
            level's allowed_users FINAL: the node's lists (top-level
            conversation_defaults, networks.<surface>) are not joined in. The
            Operator always passes. Levels, top to bottom: node lists, this
            block, the conversation's entry, a new chat's seed; a lower level
            that is not final still joins onto this one. A being's own line is
            admitted by a "*" in the final list alone.
          access_level
            ENUM: regular | all | sandbox | reader. Points this agent at
            config/permissions/<level>.md (src/spine/permission-levels.mjs),
            resolved fresh every turn (brainpool.mjs) - never a freeze.

            UNSET = 'sandbox' (operator 2026-09-23: "all agents sandboxed, but
            the meta engineers"). Silence is not an absence of a level: it
            resolves to the OS box, which resolveSandboxed then FORCES on (its
            rung 1), so a being that declares nothing runs inside a Windows
            logon session whose ACEs are its only boundary. It was 'regular'
            until that ruling, i.e. silence meant a CLI-flag boundary that the
            being's own Bash walks past. A meta engineer must therefore declare
            access_level: all explicitly - the shipped skeleton's wren does.

            A ccode TYPE FILE that declares its own top-level allowed_tools
            NARROWS the level's list to (level ∩ type), sent to the CLI as
            --tools so unlisted tools do not exist, boxed or not (2026-10-15).
            A type with no list gets the level's whole list.

            A BOXED being (sandbox, or sandboxed: true) whose type lists its
            own tools is held to that list by the CLI (2026-11-09):
            --permission-mode dontAsk + --allowedTools "<the list>", NO
            bypass, so a scoped Bash(<bin>:*) allows that command and nothing
            else in Bash. The box is still the OS boundary. A boxed being with
            no list keeps the bypass (every tool, 2026-09-23); 'all' is
            unconfined either way.

            All four are the SAME values /agents <handle>|all
            access_level <level> writes per-conversation - that validator and
            this enum are the same list, ACCESS_LEVELS in
            src/spine/permission-levels.mjs, so a fourth tier cannot reach one
            without the other (2026-09-05).

            regular
              The confined tier. config/permissions/regular.md is a LIST grant
              (DEFAULT_ALLOWED_TOOLS), so brainpool's confinementFor pins the
              file tools to the conversation's own folder: no bare Bash, no
              bare Agent, no filesystem beyond the room.

            all
              Unconfined at the CLI level - dangerously_skip_permissions plus
              bare Bash/Agent and no path confinement, exactly like an
              interactive claude session. With no allowed_users of its own
              it answers only the node's owners (2026-10-26); ['*'] opens it to
              anyone.

            sandbox
              (operator 2026-09-05) all's CAPABILITY, but only ever inside the
              OS sandbox. config/permissions/sandbox.md is all.md's grant
              verbatim - same flag, same tool list - and this level additionally
              FORCES sandboxed: true, ahead of the whole two-tier walk below, so
              no rung can run a 'sandbox' being unboxed and (like every explicit
              request) it is not downgraded per platform. The reasoning is ONE
              boundary instead of two overlapping ones: the kernel-enforced box
              REPLACES the CLI-enforced confinement rather than layering over
              it, so the CLI-level one is dropped on purpose.

            reader
              (2026-10-26, chatboxes) Read, Glob and Grep inside the being's own
              conversation folder, nothing else. FORCES sandboxed: false (the
              box drops the CLI gate and mounts src/ and global_read_paths), so
              an explicit sandboxed: true is dead config and is logged per turn.
              Its tools go out as --tools with --strict-mcp-config; every
              allowed_paths grant (type, node, conversation) and a type's cwd
              are ignored; no browser link, no config card, and its feed and
              directives/ carry only PUBLIC_LAYERS (src/conversations-state.mjs:
              no 30-pointers). A missing reader.md or a non-ccode engine refuses
              the turn.

          sandboxed
            boolean (operator 2026-08-20). UNSET is PLATFORM-AWARE (operator
            2026-09-04): true on Windows, false everywhere else. IGNORED
            ENTIRELY when access_level is 'sandbox' (operator 2026-09-05) -
            that level forces true ahead of both tiers, because a 'sandbox'
            being running unboxed would make the level's name a lie.

            WRITING IT THERE ANYWAY IS A FATAL BOOT (operator 2026-09-13):
            access_level 'sandbox' + sandboxed: false in one
            conversation_defaults block is a DEAD line that reads exactly like
            an override, which is how this field got explained wrongly twice in
            one session, so the spine refuses to start until the line is removed
            or the level is changed. conversations.yaml's per-conversation copy
            of the same field cannot be caught at boot (hand-edited, never
            frozen) - brainpool logs that contradiction on every turn instead.

            The isolation below is Windows machinery, so a default of true
            failed a fresh clone on macOS/Linux on its FIRST turn. A DEFAULT
            may be platform-aware because nobody asked for it; an EXPLICIT true
            may not be - it resolves true on every platform, and a non-Windows
            node then REFUSES the session loudly rather than run unsandboxed
            behind a key that claims otherwise. false = the being's warm CLI
            process runs like any other, confined only by whatever
            access_level/allowed_tools already apply. true (meaningful when
            access_level is 'all'; FORCED, and so redundant to write, when it
            is 'sandbox'): the being's warm CLI process is launched under a
            dedicated Windows logon session - LogonUser against the one shared local
            'egpt-sandbox' account (a fresh, unique logon SID every warm
            session) + a read/write ACE scoped to exactly that conversation's
            own folder - via setup/sandbox-logon-launcher.ps1. This is OS-
            level confinement, layered UNDERNEATH access_level:'all' (and the
            ONLY confinement under access_level:'sandbox'), which
            already grants unconfined Bash / no path confinement at the
            CLI-flag level (dangerously_skip_permissions) - sandboxed:true
            does not change that CLI-flag grant, it bounds what the OS itself
            will let the process touch on disk regardless of it.

          verbose_thinking
            boolean (operator 2026-08-29 for the field, 2026-08-30 for THIS
            tier - "verbose thinking should be controlled from config.yaml
            rather than the agent.yaml"). UNSET/false = the reply is the
            engine's final answer only. true = this agent's replies also carry
            its chain of thought - warm-cli-session taps every assistant
            event's thinking blocks and renders them above the answer, with
            tool calls collapsed to bare stubs (wren's "see your full chain of
            thought"). text = the same as true, without the tool-call stubs.

            THE ONE conversation_defaults field with a THIRD tier BELOW these
            two: the same key on the AGENT-TYPE FILE (config/agents/<type>.yaml
            - the field's original and still-supported home, see the type-file
            note under CONFINEMENT below). Full precedence, highest first:
            conversations.yaml agents.<name>.verbose_thinking, then this key,
            then the type file's, then false. Each tier is consulted only when
            the one above it is UNSET - an explicit  verbose_thinking: false
            here is a real opt-out that stops the walk, and does NOT fall
            through to a type file that says true. That is the point of this
            tier: a type file is shared by every agent pointed at it, so it
            could not express "verbose for THIS agent" (or "for this one
            conversation") on its own.

          allow_new_input
            none | same_sender | any  -  DEFAULT same_sender, AND THAT DEFAULT
            HAS ONLY BEEN TESTED WITH ccode (operator 2026-08-30). An ORDERED
            enum (widest last) deciding what happens to a message that arrives
            while this agent is ALREADY streaming a turn in that conversation:

              none         today's behavior - the message QUEUES on the
                           per-conversation FIFO and is prompted into the NEXT
                           turn, under its own placeholder.
              same_sender  a message from the SAME sender whose message
                           triggered the in-flight turn STEERS it: the line is
                           written into the live CLI session's stdin and the
                           running turn answers it, in ONE reply, with NO
                           second placeholder. Anyone else queues.
              any          ANY sender in the conversation steers the in-flight
                           turn (a bystander can redirect someone else's live
                           answer). Everything else is as same_sender.

            WHY IT WORKS, AND WHY THE ccode CAVEAT: measured 2026-08-30 against
            the real "claude --input-format stream-json" CLI. A second user
            line written to a live stdin mid-turn is ABSORBED by an AGENTIC
            turn at a tool boundary - one result, answering the NEW
            instruction, the rest of the original plan abandoned - while a
            PURE-TEXT turn instead finishes its original task and answers the
            new message separately (two replies, nothing lost). Only ccode was
            driven: pi is a different harness and is UNTESTED, llama is plain
            HTTP request/response with no stream to interrupt. Neither exports
            the session-level inject() this rides on, so with either brain
            EVERY value here behaves exactly like none. The enum is the POLICY;
            the session primitive is the CAPABILITY, and the capability is what
            actually gates it.

            An unrecognized value is NOT fatal: it logs and falls back to the
            default (a typo in config.yaml must not take a conversation down).

        OVERRIDDEN PER CONVERSATION in conversations.yaml under the entry's
        agents: block - contacts.<surface>[<id>].agents.<name>.allowed_users /
        .allowed_users_inheritance (false = that list is final: the agent's and the node's lists are not
        joined in) / .access_level / .sandboxed / .verbose_thinking / .allow_new_input - FLAT there (no conversation_defaults
        wrapper: that block is already scoped to one being in one
        conversation, so there is no registry-field ambiguity to guard
        against). When set, the per-conversation value REPLACES this global
        default for that one conversation (never merged/unioned with it) -
        except allowed_users, whose lists all JOIN (2026-11-07);
        unset there falls back to this global default, then to "no override"
        (today's behavior).

        sandbox_pin (PER CONVERSATION ONLY, operator 2026-10-27) - on a
        conversations.yaml entry's agents.<name>: that being, here, runs on ONE
        sandbox pool account that no other conversation or being ever leases,
        and gets STANDING grants for that account alone (same shape as
        allowed_paths; written once, kept across turns):
          sandbox_pin:
            C:/Users/user/Documents: { allowed_tools: [ Read, Glob, Grep ] }
        {} = pinned, no standing paths. Removing the key releases it within a
        minute (the spine ends that session, revokes every standing ACE, frees
        the account). Windows box only. setup/SANDBOX.md, "Pinned accounts".

    RESOLUTION of a leading @<token> (router.mjs):
      The token matches an agent's name or any handle (case-insensitive).
      A LOCAL agent (configuration ≠ relay) routes like a being
      (being = agent name).
      A RELAY agent (has a relay_channel, or the legacy configuration: relay)
      routes to a mesh target whose ROUTE is the relay_channel — posted straight
      into that chat as an envelope. With  to: <being>.<node>  it re-addresses
      onward: a declarative chain, each hop re-relayed by the next node's own
      agent entry until a terminal LOCAL being answers; without to,
      open-channel (the being's owner on the other end answers). The reply
      mirrors home the way it came.

    EVERY AGENT is its own identity source (label = its name, emoji = its
    body_emoji); routing to it yields its MAP KEY as the being-id, which keys
    warm sessions / threads / transcripts — no hardcoded e/egpt anywhere, so
    renaming the key is a NEW identity, resetting that agent's warm session +
    threads. There is no default agent (2026-10-22).

    CONFINEMENT (2026-07-02): a type file's allowed_tools value sets the honest
    contract — the norm is to list tools explicitly.

    ENGINE-SPECIFIC TOOL NAMES (operator 2026-08-25). allowed_tools is a list of
    THIS ENGINE's tool names, and they are not shared across engines:
      ccode / codex  Read, Write, Edit, Glob, Grep, WebSearch, WebFetch, Task
      pi             read, bash, edit, write, grep, find, ls   (lowercase)
      llama          none — the llama brain is a chatter, its tool loop is the
                     separate local_llm.agentic switch
    pi-cli-session reads the list ALL-OR-NOTHING: a list naming any non-pi tool
    is ignored and pi's own defaults (all seven) stay on. That is deliberate —
    a ccode list lowercases 'Read' onto pi's 'read', and honouring that partial
    overlap would silently leave the being READ-ONLY, which is worse than
    ignoring the list. Note 'bash' is in pi's default set: a pi-engined being
    can run commands unless the type file says otherwise.
      a LIST (a YAML vertical list of tool names)
        = CONFINED: its file tools are path-limited to the conversation
        directory (the one listed in conversations.yaml) plus any allowed_paths.
      "all" (or "*")
        Accepted but discouraged — TRUSTED/unconfined (full filesystem, no
        prompts) except bare Bash and Agent. Never implicit (operator
        2026-07-03).
      dangerously_skip_permissions: true (on the TYPE FILE, not here) is the ONE exception to
        this whole confinement model — full filesystem, its allowed_tools
        list runs verbatim (no coercion, no cap), no sandbox, exactly like an
        interactive claude-code session. A pure CAPABILITY declaration (what
        the type CAN do) — it grants no reachability by itself; WHO may
        trigger an agent carrying it is controlled by this agent's own
        conversation_defaults.allowed_users / .access_level fields above
        (operator 2026-08-15 — the type-file "dangerous" flag used to ALSO
        gate reachability; that conflation was retired as a mistake).
      allowed_paths (a type-file map) grants extra roots:
        path:                              empty/null value = full access
                                           (read + write)
        path: { allowed_tools: [...] }     a list that OMITS the write-class
                                           tools (Edit/Write/MultiEdit/
                                           NotebookEdit) = READ-ONLY (native
                                           permissions.deny under that root)
        a per-path list that INCLUDES write tools is granted full access
        (per-path tool granularity beyond read-only isn't native, logged).
        Path keys accept msys /c/Users/.. and windows forms.

    INSTANCING (2026-07-02): when a fresh conversation is instanced from an
    agent type, the brainpool freezes the def into conversations.yaml under
    readonly.agent.

    IDENTITY/PERSONALITY lives in the TYPE FILE: config/agents/<type>.yaml may
    set  personality: <name>  to pin the config/agents/identities/<name>.md feed
    a fresh conversation boots from; absent ⇒ "egpt". There is no
    per-conversation personality key.

    VERBOSE_THINKING is ALSO settable on the TYPE FILE (operator 2026-08-29):
    verbose_thinking: true  in config/agents/<type>.yaml makes every agent
    pointed at that type render its chain of thought above its answers. Unlike
    personality this is NOT type-file-only — it is the LOWEST of three tiers,
    outranked by conversation_defaults.verbose_thinking above and by the
    per-conversation override in conversations.yaml (operator 2026-08-30:
    "verbose thinking should be controlled from config.yaml rather than the
    agent.yaml"). Prefer the config.yaml tier: the type file cannot say
    "verbose for this ONE agent/chat", because a type is shared by every agent
    that names it. Kept working for the profiles that already set it here.

    THE SUPERINTENDENT, agents.super (operator 2026-11-04): S, one per chat.
    "/<handle> super <message>" runs a turn of it on the handle's node, in that
    chat, answered there: its own thread in the chat (agents.super.threadId,
    made on first use), its cwd the chat's folder, prompted with <message> and,
    in mode accum, what the chat said since its last turn. Run by the operator
    or by a being's line (a node-signed one, read past its stamp and frame) —
    the only command a being's line runs; never by another person, never by
    S's own line here. A being's run counts in loop_guard.inbound. Give it
    handles: [] so no name wakes it; allowed_users: [] adds nobody, so only an
    owner's quote of its post can (the command reads neither). Absent →
    "/<handle> super" says so.
      super: { configuration: { type: ccode, model: opus, effort: xhigh,
               personality: super }, handles: [], name: "S", body_emoji: "🦉",
               mode: accum,
               conversation_defaults: { access_level: all, sandboxed: false,
                                        allowed_users: [] } }

    EXAMPLE:
      { egpt: { configuration: sonnet-high, handles: [e, egpt], default: true },
        don:  { configuration: relay, relay_channel: Rodz } }
  `,

  allowed_paths: `
    The NODE-WIDE read/write grant (operator 2026-09-20: "all agents see an
    src/ directory ... we can 'leak' my own src/ to the agent (read-only for
    now)"). One place to grant a folder to EVERY being on this node, and one
    place to revoke it.

      DEFAULT: unset - no being is granted anything it did not declare
      itself, which is exactly the behaviour before this key existed.

    SAME SHAPE as a type file's own allowed_paths (see agents above):

      allowed_paths:
        C:/Users/user/src:
          allowed_tools: [ Read, Glob, Grep ]   # read-only
        C:/shared/scratch:                      # empty value = full access

    HOW IT APPLIES: src/spine/brainpool.mjs's resolveBeingDef merges this map
    into EVERY being's resolved def (withNodeAllowedPaths), UNDER the def's
    own entries, so the one allowed_paths walk has one map.

    WHERE IT LANDS depends on whether the being is OS-sandboxed, and since
    2026-09-23 it is one place or the other, never both. SANDBOXED: the OS
    layer only - sandboxSharePathsFor, i.e. the launcher's per-turn
    -SharePath / -SharePathReadOnly ACE. No --add-dir and no deny rules are
    emitted at all; the ACE is the boundary and the kernel checks it on every
    open. NOT SANDBOXED (access_level regular on a node with no box): the CLI
    layer only - confinementFor's --add-dir and read-only deny rules, which
    are then that being's only boundary and are untouched.

    THE DEF WINS. A being whose type file names the SAME path keeps its own,
    possibly narrower, grant - a node-wide line added later never widens it.
    Paths are compared as the walk reads them (msys /c/Users/.. and windows
    forms are one path, not two).

    THE OS HALF IS SEPARATE. Under the sandbox the leased pool account also
    needs a real filesystem ACE on the folder; that is what the share list
    above grants per turn, but the folder must still be reachable by the pool
    group at all (setup/SANDBOX.md).

    BOX AS (conversations.yaml, per conversation; operator 2026-12-08). A
    related grant that is NOT a path grant: agents.<being>.box_as, ONE
    conversation folder path (the allowed_paths key forms). That sandboxed
    being's box then runs with THAT conversation's identity for its whole
    session - its uid, its folder mounted read-write at its real path, its own
    allowed_paths grants and its .ssh - while the being's own conversation
    (cwd, transcript, logs, media, thread store) stays its own and is mounted
    in the same box:

      agents:
        ed: { box_as: /home/egpt/.egpt/conversations/telegram/team-room }

    The path must be a registered conversation folder whose beings all run
    boxed, and not the being's own; anything else is refused with a log line
    and the being runs as itself. Linux only (ignored elsewhere). The box
    launches through egpt-box -AsFolder; one line per launch goes to the
    daemon log and log_to_group. There are no limits. The being reaches the
    folder at ~/as, and ~/.ssh is that folder's .ssh. DEFAULT: unset - off.
  `,

  background_agents: `
    The model and effort of the sub-agents a being launches in the background
    (the CLI's Agent tool), set per node and overridable per being:

      background_agents: { model: sonnet, effort: medium }
      agents:
        wren:
          background_agents: { effort: high }   # this being only; model stays the node's

    model: sonnet | opus | haiku | inherit. effort: low | medium | high | xhigh | max.
    Handed to the CLI as CLAUDE_CODE_SUBAGENT_MODEL / CLAUDE_CODE_SUBAGENT_EFFORT,
    boxed or not. An agents.<name> key wins over the node's, key by key.

    DEFAULT: model is sonnet when unset at every tier (operator 2026-11-04);
    model: inherit passes nothing, so the CLI uses the parent's model. Effort has
    no default: unset passes nothing and the CLI's own applies. An
    invalid value is logged once and ignored. It applies when a CLI process
    spawns (a new session, or a respawn); a warm process keeps what it started
    with, like a type file's model/effort. Claude Code beings only.
  `,

  global_read_paths: `
    Folders EVERY sandboxed being on this node can read, each mounted in its
    home beside \`src\` under the name given here (operator 2026-09-28: "please
    frame this in config.yaml as global_read_paths list"). A LIST of one-key
    maps, <mount name>: <path>:

      global_read_paths:
        - repos: C:/Users/user/src/siran      # ~/repos in every pool profile

      DEFAULT: unset (or empty) - no extra mount and no grant, exactly the
      behaviour before this key existed.

    HOW IT DIFFERS FROM allowed_paths ABOVE. allowed_paths is PER TURN: a
    share ACE for the leased pool account, granted at launch and revoked with
    the lease (and --add-dir for an unboxed being). global_read_paths is
    STANDING: setup/provision-sandbox-account.ps1 grants the pool GROUP
    inheritable ReadAndExecute on each path ONCE - a DACL write on a big tree
    re-propagates over all of it, which a turn cannot afford - and the
    launcher plants a junction of that name in every pool profile on every
    lease. For big trees read by every being; the grant is read-only.
    Unboxed beings get nothing from it.

    EXCEPT SECRETS: before granting, the provisioner takes the pool off every
    .env / .env.* under each path, and it stops - granting none of them - while
    a .env there is readable by Everyone / Users / Authenticated Users. A .env
    created later is readable until the provisioner runs again.

    A PATH IS ONLY MOUNTED ONCE ITS GRANT IS ON IT: an entry the provisioner
    has not run for yet (or whose folder is absent on this node) plants no
    junction, and the launcher logs why. Re-run the provisioner after adding
    or changing an entry. Removing one stops the mount; the standing grant
    stays until taken off by hand (icacls <path> /remove:g egpt-sandbox-pool).

    VALIDATED, and an invalid entry is SKIPPED with one log line naming it: the
    mount name is letters, digits, - or _ and not \`src\` or \`egpt\` (the
    built-in mounts) or a name listed earlier; the path is absolute with a
    drive letter (msys /c/... and windows forms both accepted) and holds no
    quote. brainpool.mjs globalReadPathsOf is the one reading of it, for the
    spine and for the provisioner (setup/global-read-paths.mjs).
  `,

  outbox_targets: `
    THE APPROVED DESTINATIONS a room's outbox/ may be drained to (operator
    2026-09-22: "we have to configure a map: acim-drive -> G:/My Drive/
    jose-lorenzo/ACIM-ES.v2 ... key -> path/ per conversation, configured by
    meta engineer or by hand"). A map of NAME -> absolute path.

      DEFAULT: unset - no conversation can drain anywhere, which is the
      behaviour before this key existed. There is NO default destination.

      outbox_targets:
        acim-drive: G:/My Drive/jose-lorenzo/ACIM-ES.v2

    WHY IT EXISTS. A sandboxed being runs as a leased pool account, and the
    folder it was asked to deliver to can be absent from that account's world
    entirely - measured 2026-09-22: a FAT32 volume (no ACL exists to grant)
    whose drive letter lives in the operator's own session (GoogleDriveFS.exe
    runs as the logged-in user), so the pool account has no G: at all. There
    was no permission to grant, so the copy moved to the side that already has
    one: the being writes files into its room's own outbox/ (src/room-core.mjs
    - part of the Room tree, so every room and conversation has one) and the
    SPINE, running as the operator, drains it (src/room-outbox.mjs).

    THIS MAP IS THE ONLY PLACE A PATH IS EVER WRITTEN, and that is the whole
    point of it. A conversation SELECTS a target by name -
    outbox_to: <key> on the room's per-being block in config/rooms.yaml (see
    agents above; same rung compaction uses) - and the key is used as a LOOKUP
    and nothing else: it never contributes a fragment, a suffix or a '..' to
    the answer. With a raw path there, anything able to write a conversation
    record could name any directory on this disk; with a key it can only
    choose among the folders named here, and an unrecognised name resolves to
    nothing rather than to a traversal.

      unset outbox_to        the feature is off for that conversation
      unknown key            the drain does not run AND says so, naming the
                             key - a typo must be visible, not mysterious
      known key              drained to EXACTLY the path written here

    SIBLING OF allowed_paths BELOW, deliberately: one place the node grants a
    folder, one place to revoke it.

    THE KEY IS WHAT THE CHAT IS TOLD; THE PATH GOES IN THE LOG (operator
    2026-09-22). A room can hold people who are not the operator - the first
    room this ships to has an invited WhatsApp group in it - so a line there
    says "delivered 3 files to \`acim-drive\`" and never where that is on disk.
    The spine log carries the resolved path, the per-file detail and the whole
    error, for every drain including the boot sweep.

    THE PATH IS NEVER CREATED. A target that is missing, is not a directory or
    cannot be written refuses the WHOLE drain and names itself; nothing moves.
    Files are moved (not copied) one level, files only - a directory, symlink
    or junction in an outbox is skipped, never followed - and a name already
    present at the destination is never overwritten.

    A VALUE MAY ALSO BE rclone:<remote>:<path>, for a node with no mount of
    the folder (a Linux node reaching Google Drive through the web):

      outbox_targets:
        acim-drive: rclone:anrodz42:jose-lorenzo/ACIM-ES.v2

    The same drain, the same rules: the folder is checked with \`rclone lsf
    --max-depth 1 <remote>:<path>\` (failing = the whole drain is refused, the
    folder is never created), a name listed there is never overwritten, and a
    file leaves the outbox only after \`rclone copyto\` exits 0. The binary and
    the rclone config file are the \`rclone\` block below. Any other value is a
    local folder, as before.
  `,

  rclone: `
    How the spine runs rclone, for an outbox_targets value written
    rclone:<remote>:<path>. Both keys are optional:

      rclone:
        bin: /usr/local/bin/rclone        # DEFAULT: unset - \`rclone\` on PATH
        config: /home/egpt/rclone.conf    # DEFAULT: unset - rclone's own default
                                          # config file; else passed as --config <path>

    The remote named in the target (anrodz42 above) must exist in that config
    file; set it up once with \`rclone config\` as the user the spine runs as.
    Read only by src/room-outbox.mjs, and only for an rclone: target.
  `,

  sandbox_oauth_token: `
    The Claude credential a SANDBOXED turn runs on (operator 2026-09-05) - a
    long-lived OAuth token from "claude setup-token", i.e. the operator's own
    SUBSCRIPTION, not an API key.

      DEFAULT: unset - nothing is injected and NOTHING about the launch
      changes. src/sandbox-cli-session.mjs passes no -SetEnv at all in that
      case, so the powershell/launcher argv is byte-identical to what it was
      before this key existed. That is the common case, and it is the one
      this key must never disturb.

    ONLY CONSULTED FOR A SANDBOXED SESSION, and src/spine/brainpool.mjs gates
    the read on exactly that - the RESOLVED "sandboxed" (see
    agents.<name>.conversation_defaults.sandboxed, which access_level
    "sandbox" forces true). WHY THE GATE: a NON-sandboxed turn runs as the
    operator's own Windows account and reads ~/.claude directly, so it
    already has a credential and needs nothing from here. Only a sandboxed
    turn has none - it runs as a leased pool account (egpt-sbx-NN) with its
    own empty profile, denied the operator's ~/.claude/.credentials.json by
    the very ACLs that make the sandbox a sandbox.

    HOW IT REACHES THE TURN: setup/sandbox-logon-launcher.ps1's -SetEnv list
    ("CLAUDE_CODE_OAUTH_TOKEN=<value>"), overlaid onto that ONE child's
    environment block. On win32 the list rides the launcher's environment
    (EGPT_BOX_SETENV), never its command line, which Windows PowerShell logs. Deliberately NOT the two easier routes, both of which
    outlive the turn: writing it into the pool account's profile leaves it on
    disk for the NEXT lease of that account, and a machine-wide environment
    variable hands it to every process on the box.

    KEEP IT IN config.local.json, NOT config.yaml - it is a live credential.
    REDACTED wherever /config prints it (the bare dump, a GET, and the SET
    echo): CONFIG_REDACT_RE matches "token" in the key name, exactly as it
    does for beeper_token.

    NEVER LOGGED. src/warm-cli-session.mjs's "warm-cli: spawn ..." line prints
    the INNER claude argv, which is built AND logged before sandboxSpawn wraps
    it; the -SetEnv pair is added inside that wrapper, and the launcher's own
    New-SandboxEnvironmentBlock logs nothing either. (Before 2026-11-29 the
    win32 -SetEnv rode powershell.exe's argv, so event 400 logged it.)
  `,

  radio_quick_reply_string: `
    Token that reads a QUOTED message aloud on the radio this conversation's room
    is joined to — reply to any message with just this token (operator
    2026-08-08). Equivalent to "/radio say <that message's text>": same room/
    joined/enabled/blocked-sender/speaker checks, same uploader+gate.
      DEFAULT: "rs"      "" disables the feature
    The WHOLE message must equal the token (case-insensitive): it takes no
    trailing argument — the text comes from the reply-to, not from what follows
    the token. It is a top-level key of its own so the radio upload stays
    nameable/disableable on its own terms; it triggers through the SAME
    isOperator-gated path /radio say does (src/spine/commands.mjs
    radioQuickReply).
  `,

  bridge_signature_open: `
    Per-NODE infra WRAP — OPENING line (operator 2026-07-12).

    A free-form/multiline string the BRIDGE prepends ABOVE a message it posts
    (persona reply + 👂 echo), identifying WHICH SPINE posted (e.g. REVE kg vs
    DOLLY do sharing one Beeper account). The OUTERMOST layer of the concentric
    signature wrap — see bridge_signature_close for the matching close.

    Applied ONLY where a persona/agent stamp OR the 👂 transcript echo is applied
    — NOT to mode:auto plain operator posts.

    DEFAULT: absent or empty = NOTHING prepended (zero behavior change until
    configured). PRESCINDABLE (operator 2026-07-26): this layer is decoration
    for human purviews — the layer that actually IDENTIFIES the node is the
    invisible, mandatory one encoded from node_name, which rides every frame
    whether or not this is set.

    SAFE to set on a multi-peer node: 👂 echo double-detection is now a
    content-similarity query over normalized WORD tokens (src/text-similarity.mjs),
    position- and marker-independent — an open prepended above the 👂 no longer
    affects it.
  `,

  bridge_signature_close: `
    Per-NODE infra WRAP — CLOSING line (operator 2026-07-12).

    A free-form/multiline string the BRIDGE appends as the FINAL line (below the
    agent's ∎/signature) of the messages it posts, identifying WHICH SPINE posted
    (e.g. REVE kg vs DOLLY do sharing one Beeper account). Distinct from the
    per-agent/node signature (the reply-train end-marker): this is the outer
    infra CLOSE, owned by the infra, not the agent.

    Appended ONLY where a persona/agent stamp OR the 👂 transcript echo is
    applied — NOT to mode:auto plain operator posts (they carry no stamp).

    May be multiline / markdown-ish (Beeper renders bold/italic/links).

    DEFAULT: absent or empty = NOTHING appended (zero behavior change until
    configured).

    SAFE to set on a multi-peer node — a CLOSE sits below the 👂, so the echo
    still leads with 👂 and observe-cancel is unaffected.
  `,

  agent_signature_open: `
    Per-AGENT signature WRAP — OPENING line (operator 2026-07-12).

    A free-form/multiline string bracketing a persona/being reply ABOVE the
    stamped core, the INNER layer of the concentric wrap (bridge_signature_* is
    the outer).

    FALLBACK: agents.<key>.agent_signature_open > this node-level key > ''
    (mirrors signature's agent→node fallback).

    Kept SEPARATE from the ∎/signature end-marker: ∎ stays inline INSIDE the
    reply as its end-mark; this is an ADDITIONAL wrapper line above it.

    Applied ONLY to a fully persona-stamped reply — NOT to mode:auto plain posts
    or the 👂 echo.

    DEFAULT: absent or empty = NOTHING added.
  `,

  agent_signature_close: `
    Per-AGENT signature WRAP — CLOSING line (operator 2026-07-12).

    A free-form/multiline string bracketing a persona/being reply BELOW the
    stamped core (above the outer bridge_signature_close), the INNER layer of
    the concentric wrap.

    FALLBACK: agents.<key>.agent_signature_close > this node-level key > ''
    (mirrors signature's agent→node fallback).

    Distinct from the ∎/signature end-marker (which stays inline inside the
    reply): this is an ADDITIONAL wrapper line below it.

    Applied ONLY to a fully persona-stamped reply — NOT to mode:auto plain posts
    or the 👂 echo.

    DEFAULT: absent or empty = NOTHING added.
  `,

  transcription_open: `
    Per-NODE 👂-echo WRAP — OPENING line (operator 2026-07-12).

    A free-form/multiline string bracketing the 👂 transcript echo ABOVE its
    '👂 <transcript>' core, the INNER layer of the echo's concentric wrap
    (bridge_signature_* is the outer).

    Applied ONLY to the 👂 echo — NOT to persona replies or plain posts.

    DEFAULT: absent or empty = NOTHING added.

    SAFE to set on a multi-peer node: 👂 echo double-detection is now a
    content-similarity query (src/text-similarity.mjs), position- and
    marker-independent — an open prepended above the 👂 no longer affects it.
  `,

  transcription_close: `
    Per-NODE 👂-echo WRAP — CLOSING line (operator 2026-07-12).

    A free-form/multiline string bracketing the 👂 transcript echo BELOW its
    '👂 <transcript>' core (above the outer bridge_signature_close), the INNER
    layer of the echo's concentric wrap.

    Applied ONLY to the 👂 echo — NOT to persona replies or plain posts.

    DEFAULT: absent or empty = NOTHING added.

    SAFE to set on a multi-peer node — a CLOSE sits below the 👂, so the echo
    still leads with 👂 and observe-cancel is unaffected.
  `,

  emojis: `
    Author-emoji defaults for cross-surface mirroring (TG/WA).

    KEYS:
      user      "🦅"  shell user — USER_NAME
      egpt      "🧠"  egpt status/system voice
      persona   "🐶"  egpt persona reply — @egpt answers
      human     "🌐"  the extension's default 'human' tag — a distinct surface

    Read once at shell startup; restart to apply.
  `,

  mesh: `
    Being-mesh relay config.

    KEYS:
      timeout_ms
        DEFAULT: 60000 — how long the origin waits before surfacing
        "<target> did not answer".

    ROUTING IS AGENT-BASED (operator 2026-07-25): the ONLY way a message leaves
    this node is a RELAY agent in the agents: block — its relay_channel IS the
    route, and its optional  to: <being>.<node>  names the next hop, each hop
    re-relayed by the next node's own agent entry.

    The old mesh.nodes routing table (a map of <node-name> -> { routes: [...] })
    was EVICTED as dysfunctional legacy: it minted @being.node targets carrying
    no route. A leftover nodes: block in a config is simply ignored — delete it.
  `,

  room: `
    Room behaviour.

    KEYS:
      on_join
        ENUM:
          "lazy"  (DEFAULT) saved sessions load as data; brains spin up on first
                  @session use
          "eager" auto-/attach every saved session on /rooms join — opens Chrome
                  tabs, starts codex processes
          "off"   do not load saved sessions at all on join — start clean
      max_chain
        DEFAULT: 3 — max brain-to-brain reply chain depth before the next
        dispatch returns "…" instead of calling the brain. Guards against
        orchestra-style runaway when one brain's reply triggers another's
        dispatch.
  `,

  chrome: `
    Chrome control.

    KEYS:
      bin
        Path to the Chrome executable. UNSET = the platform default lookup.
        A being is TOLD this path (30-pointers.md) so it can launch Chrome with
        its own tools instead of guessing where Chrome lives.
      profile_dir
        Path to the --user-data-dir a being should use for CDP.
        Chrome refuses CDP on its own DEFAULT profile (an anti-hijack guardrail,
        not a permissions problem), and a blank profile launches fine but is
        logged in to nothing. So this names a REAL, already-logged-in profile
        kept for the purpose. UNSET = no CDP profile is advertised and the
        pointers card omits it, rather than naming a path that does not exist.
      focus_on_dispatch
        ENUM: "on" (DEFAULT) | "off\"
        Bring the brain Chrome window to the foreground before each brain
        dispatch. CDP Target.activateTarget + Page.bringToFront fire regardless;
        this knob controls the OS-level fallback that breaks past Windows
        SetForegroundWindow restrictions / macOS / X11 anti-focus-stealing
        rules. Targets the brain Chrome by PID when egpt spawned it (/chrome);
        falls back to app-name on macOS / Linux. Set to "off" if the focus theft
        becomes intrusive (e.g. mid-typing in another app).
      launch_estimate_mb
        INT MB (DEFAULT 500). The deterministic per-Chrome memory COST used for
        group-Chrome launch admission (chrome-pool.estimateChromeBytes floor) when
        no group Chrome is running to measure. With one or more running, the
        measured MAX working-set RSS supersedes this. Node-level.
      memory_margin_mb
        INT MB (DEFAULT 1024). The free physical memory a group-Chrome launch must
        leave (chrome-pool.admitLaunch): launch if available − estimate >=
        this margin; below it, evict the idlest group Chrome and retry, else
        launch anyway with one log line — a browser is never denied (operator
        2026-10-24). NEVER gates or evicts the brain Chrome. Node-level.
      close_idle_minutes
        INT minutes (DEFAULT 0 = never). A group Chrome (any group, brain
        included) unused for this many minutes is killed through the
        same path as a memory eviction and logged ("closed idle group Chrome").
        Unused = no CDP request or spine browser use (a being's tool, /tabs, /open...), no
        input in its open screen link, and no "browser keep". Its profile stays
        on disk; the next use relaunches it logged in. Frees RAM on a small node.
      idle_minutes
        INT minutes (DEFAULT 30), or "keep"; 0 and "keep" = never. A browser
        group's screen link (/<handle> browser) closes, with its VNC, after this
        many minutes with no browser use through the spine (a being's browser
        tool, /tabs, /open, /<handle> browser...) and no human input in the
        browser (a click or key through the link: the X display's idle time,
        xprintidle; if it cannot be read the screen counts as active and the
        log says so once), even while someone still watches: a static page
        nobody touches is idle. The Chrome stays, but a
        group with no open link is evictable again under memory pressure (an open
        one is pinned). One line in the chat the link was shared in:
        "browser <group> screen closed after N min idle". Per launch,
        /<handle> browser [all] [<profile>] keep holds that link until
        /<handle> browser close. On a desktop node (Windows) with
        limbs.app.public_url set, the same key is the idle limit of the
        browser screen link (<public_url>/screen/<token>): it closes after
        this many minutes with no tap, key, address or tab switch made in
        it (no X display there: the picture and its keep-alive are not
        input). Read live. Node-level.

    NOTE: which Chrome a CHAT uses is not a chrome key. It is config/browsers.yaml
    (skeleton: config/skeletons/browsers.yaml): groups of chat names; group
    brain = profile_dir, any other group = chrome/profiles/<group>, unlisted =
    shared. chrome.dedicated is retired. Its optional colors: { <group>: "#RRGGBB" }
    overrides the palette color each group's profile is themed with at launch.
    Its optional uploads: { <group>: false } turns uploads off for that group
    (operator 2026-10-17). DEFAULT: every group, shared included, lets a BOXED
    being attach files to web forms (DOM.setFileInputFiles,
    Page.handleFileChooser, Input.dispatchDragEvent with files;
    src/spine/being-link.mjs). Any value but true is off, and so is every group
    when the file will not parse or uploads: is not a map. Read per upload, no
    restart. Only plain files really inside that conversation's folder: no
    links, junctions or hardlinks, no .., UNC, \\\\?\\ / \\\\.\\ device paths or
    :streams, and the file must exist. Chrome is handed a checked COPY under
    <EGPT_HOME>/state/uploads/, never the being's own path.
    HISTORY: the per-conversation browser_uploads key (2026-10-17) is retired
    and ignored; the group decides.
  `,

  remote_beings: `
    Beings on OTHER nodes that may use a chat's browser on THIS node, over ssh
    (operator 2026-11-22: "ekg drives enu's browser over ssh").

    SHAPE:
      remote_beings:
        ekg:                       # the name the audit line shows ("via remote ekg")
          being: egpt              # the local being it stands in for
          surface: telegram        # and the chat whose browser group it gets
          slug: An
          token_file: secrets/remote-beings/ekg.token   # relative to EGPT_HOME (a secrets/ path is read from secrets/<node_name>/); 32+ chars

    The remote node forwards this node's console port (shell.port) over ssh and
    runs its scripts with EGPT_SPINE_PORT=<the forward>, EGPT_BEING_TOKEN=<the
    secret> and EGPT_CDP=<its own src/tools/being-cdp.mjs>. It answers the same
    nonce challenge a boxed session does; the secret never rides the wire. It is
    always served as BOXED: the CDP filter and the group's uploads rule apply
    (privileged_browser on that chat still lifts the filter).
    Read fresh on every handshake: removing an entry, or its token file, stops it
    without a restart. An entry missing a field, or with an unreadable or short
    token, is skipped.
    DEFAULT: absent = no remote beings.
  `,

  privileged_browser: `
    Serves a BOXED being the same full CDP an unboxed being gets: no filter
    at all, so file:/chrome:/devtools: pages, uploads of ANY file of the
    operator's, and every method the filter refuses (operator 2026-10-17).
    Set it on ONE conversation's entry in config/conversations.yaml. Wins
    over its browser group's uploads: false.
    DEFAULT: absent = filtered. Only exactly true turns it on.
    The spine logs "<being> (<surface>/<slug>) privileged browser — no CDP
    filter" on every tunnel it opens. Unboxed beings are never filtered.
    TRAP: it resolves across the rungs like every key, so setting it in
    config/config.yaml unfilters EVERY conversation.
  `,

  mirror: `
    /mirror defaults.

    KEYS:
      tagged
        ENUM: "on" (DEFAULT) | "off"
        Whether /mirror prefixes the forwarded body with [author timestamp]:.
        The flag --tagged / --no-tag overrides per-call regardless of config.
        With tagged on, destinations see who originally said it; with off, the
        body reads like a fresh message.
  `,

  brains: `
    Brain identity / setup.

    KEYS:
      identity
        ENUM: "./e_identity.md" (DEFAULT) | "<path>" | "off"
        Read once per session and sent as a SILENT setup turn before the first
        real user message, framed as
        "... system restarted, new persona installed ...\\n\\n<content>".
        Persisted per session via session.options.identityInjected so a daemon
        restart does not re-inject. /identity [@<session>] forces a fresh inject
        any time (e.g. after editing the identity file).
  `,

  tools: `
    Per-tool permission for the agentic loop (the @l local operator + any future
    tool-using brain).

    SHAPE:
      default
        Mode for any tool not listed. DEFAULT: "ask" if unset.
      <toolname>
        ENUM: "allow" | "ask" | "deny"
          allow = runs freely
          ask   = the host pauses and asks the operator (Self DM) yes/no before
                  running
          deny  = blocked
      sandbox
        The file-tool root; an absolute path or relative-to-~/.egpt.
        DEFAULT: "agent-sandbox" — read_file/list_dir are confined here.

    RESOLVED AS: tools[name] ?? tools.default ?? "ask".

    The HOST enforces this — an unleashed local model will not self-refuse a
    destructive call, so this is the operator control surface over what @l may
    do.

    Toggle via /e tool allow|deny|ask [all|<toolname>] ("all" sets default —
    /e tool deny all  then  /e tool allow read_file  = whitelist mode).

    PHASE-1 TOOLS: read_file, list_dir, web_fetch, send_message
    (sandbox-confined); later write_file, bash gate behind ask/deny.
  `,

  streaming: `
    Persona-reply streaming knobs (Phase 2b stream-over-IPC; see
    egpt-comm-handler.mjs).

    KEYS:
      update_coalesce_ms
        DEFAULT: 0 — NO proxy-side cap on @e token rate; every stream update()
        fires immediately. Set to N > 0 if you want the handler-side proxy to
        debounce updates at N ms, e.g. to match a future file-IPC outbox cadence
        and reduce file churn.
      finish_timeout_ms
        DEFAULT: 30000 — how long the handler waits for a keeper
        wa-stream-result after finish() before resolving with
        {delivered:false, lastError:"stream-result timeout"}. NOT a speed cap on
        @e: it only kicks in if the keeper hangs after the reply is complete.
        Set higher for tolerant networks, lower for aggressive fallback.
  `,

  ear_probe: `
    THE DEAF-BRIDGE DETECTOR (src/ear-probe.mjs, wired into the Beeper limb by
    src/spine/boot.mjs).

    WHY IT EXISTS — a MEASURED outage, 2026-07-07: the Beeper limb was DEAF for ~8.5
    HOURS. The process was alive, the spine tick was beating, the WebSocket reported
    "open", the machine was confirmed not asleep — and ZERO inbound arrived on real
    traffic, so operator commands were silently unheard. Nothing in the system could
    see it: the daemon's deadman only proves the LOOP runs, and the bridge's own
    isAlive() IS that "open" flag — the one thing that stays true through this exact
    failure. So the probe never reads it.

    A PASSIVE last-inbound-age check was REJECTED by the operator: it false-alarms on
    a quiet night, and a draining backlog masks real deafness (lines scroll while the
    ear is broken — both happened that day). The check is ACTIVE.

    THE SENDER IS OUT OF BAND (operator 2026-07-26: "a deaf-bridge detection (beeper)
    could be done using telegram api and self sending a message to spine"). The probe
    injects a message with TELEGRAM'S OWN API — not through Beeper — into a Telegram
    chat this Beeper account bridges, and requires it to come back THROUGH the Beeper
    WebSocket within \`timeout\`. It does not arrive ⇒ the ear is deaf ⇒ drop the
    socket, and the bridge's existing reconnect dials a fresh session (which is what
    fixed the live incident: a fresh session delivered in 17s).

    Send and receive therefore share NO machinery, and the probe message is not "ours"
    as far as the bridge is concerned — it travels the ordinary inbound path a human
    message takes, which is exactly the path the outage broke. There is NO marker in
    the body: the probe compares against the exact nonce it injected, only while a
    probe is in flight, and that comparison decides nothing about any other message.

    REQUIRES TELEGRAM. A node whose Beeper account does not bridge Telegram cannot run
    this probe at all. FAIL CLOSED: no bot token, no chat id, or a non-positive
    cadence and the probe is simply OFF — silently, never a boot error, and never a
    fallback to some other transport.

    KEYS:
      every
        DEFAULT: 30m — how often to probe (\`45s\` / \`30m\` / \`1.5h\`, or a number of
        ms). 0 or false = OFF. At 30m a deaf window is bounded to about half an hour
        (the measured outage was 8.5 hours) and the probe costs 48 messages a day in
        the probe chat. THIS is the number to tune.
      timeout
        DEFAULT: 45s — how long the injected message may take to come back before the
        ear is called deaf, measured from the moment Telegram accepted it. Live, a
        healthy session delivered a fresh message's event in ~17s; during the outage
        nothing arrived in ~4 min. A false positive costs one WS redial: messages from
        a deaf window are HELD on reconnect by design, so nothing is lost.
      telegram.token
        A Telegram BOT token (BotFather). No default — absent = the probe is off.
      telegram.chat_id
        The Telegram chat the bot posts into. It MUST be a chat this Beeper account
        bridges, or the message can never come back and every probe reads deaf. No
        default — absent = the probe is off. Prefer a quiet chat: the probe message IS
        an ordinary inbound, so it lands in that chat's transcript, and a chat in
        \`on\` mode would have a being answer it.

    IT CANNOT STORM: one probe in flight at a time (a tick during a probe is dropped,
    not queued) and one tick per \`every\`, so at most one message per window whatever
    happens. NOTE: this send does NOT pass through \`loop_guard.outbound\` — that regulates
    what the spine emits to its LIMBS, and this leaves via Telegram, beside them. The
    cadence and the non-overlap rule are the whole bound, which is why the cadence is
    minutes. An injection that FAILS (Telegram unreachable, bot not in the chat) is
    INCONCLUSIVE, never "deaf": a broken sender cannot restart the bridge.

    ALSO THE POST-DEPLOY SMOKE: the first probe runs ~20s after start rather than a
    full cadence later, so every deploy/respawn is followed within seconds by a real
    end-to-end delivery check, recorded in EGPT_HOME/config/logs/beeper.log ("ear
    probe OK" / "EAR DEAF"). It verifies DELIVERY, not that a being answered.
  `,

  loop_guard: `
    THE LOOP GUARD — one block, two halves (operator 2026-10-18: "one loop_guard block
    for both"):
      inbound   bot↔bot CONVERSATION loops: non-human turns at the prompt chokepoint
                (src/stop-guard.mjs createStopGuard). A trip PAUSES that channel.
      outbound  the node's EMIT rate at its limb ports (src/loop-guard.mjs
                createSendGuard). Over the node-wide ceiling STOPS the node; a per-chat
                rule PAUSES that chat (the inbound half's pause, cleared by RESUME).
    Nested, not flat: the halves count different things over different windows
    (inbound.window is MINUTES, outbound.window_ms is ms). Both are restart-only
    (src/spine/config-swap.mjs RESTART_KEYS).

    SHAPE:
      loop_guard:
        inbound:  { turns: 6, window: 2 }
        outbound: { messages: 18, window_ms: 10000, edits: 4000, chat_messages: 5,
                    chat_window_ms: 3000, chat_similar_count: 5, chat_similar_window_ms: 2000,
                    chat_similar_ratio: 0.85, chat_burst_count: 10, chat_burst_window_ms: 2000 }

    BACK-COMPAT (one release): a half absent here is read from its pre-0044
    top-level block, and an entry's override from its pre-0044 entry-level block,
    with one deprecation line each per boot. migrations/0044 moves them all under
    loop_guard:.

    KEYS:
      inbound.turns
        DEFAULT: 6 — non-human turns within \`window\` that pause the channel.
        -1 or 0 = the WHOLE inbound half off (repetition included).
      inbound.window
        DEFAULT: 2 — MINUTES the rate is measured over. -1 or 0 = pure
        consecutive count, whatever the elapsed time.
      outbound.messages
        DEFAULT: 18 — committed messages allowed per window. 0 or negative =
        the outbound half OFF (both counters).
      outbound.window_ms
        DEFAULT: 10000 — the sliding window, in ms, for both counters.
      outbound.edits
        DEFAULT: 4000 — edits allowed per window. 0 or negative = the EDIT counter
        only is off. Large on purpose: edits are counted at the port, ABOVE the
        limb's 400ms edit debounce, so one streamed reply is already several
        hundred (one per streamed token delta) and a room fan-out multiplies that.
        A runaway is unbounded by definition and crosses it in milliseconds anyway.
      outbound.chat_messages
        DEFAULT: 5 — PER CHAT, SUSTAINED (operator 2026-10-18: "a mere sustained rate
        of 5msg every 3 secs should be stopped"): messages to ONE Beeper chat in each
        of two consecutive chat_window_ms windows pause THAT chat — the inbound
        half's pause, cleared by RESUME / RESUME ALL — instead of stopping the node.
        Every chat_* rule pauses the same way: while paused its new lines are
        dropped; one line naming the rule goes to log_to_group and the pause notice
        to the chat. System lines (command replies, alerts, log_to_group/admin
        notices) are neither counted nor held. 0 or negative = off (each chat_*
        count/window).
      outbound.chat_window_ms
        DEFAULT: 3000 — the sustained rule's window, in ms.
      outbound.chat_similar_count
        DEFAULT: 5 — PER CHAT, SIMILAR ("five equal sends or more in 2s"; "just
        changing a timestamp … should also trip it"): near-identical messages inside
        chat_similar_window_ms. Near-identical = equal after folding case, spacing,
        ids and every digit-bearing token, or word overlap ≥ chat_similar_ratio.
        Text only: a ⏳ placeholder or a captionless media post is no line.
      outbound.chat_similar_window_ms
        DEFAULT: 2000.
      outbound.chat_similar_ratio
        DEFAULT: 0.85 — word-token overlap (src/text-similarity.mjs similarity).
        0 or negative = the fold alone.
      outbound.chat_burst_count
        DEFAULT: 10 — PER CHAT, BURST ("even 12 in a second … it MUST" trip):
        messages of any content inside chat_burst_window_ms. A requested burst
        trips too — safety first.
      outbound.chat_burst_window_ms
        DEFAULT: 2000.

    ═══ INBOUND — the loop-breaker ═══

    The SINGLE loop-breaker (src/stop-guard.mjs, wired at the spine prompt
    chokepoint src/spine/spine.mjs; replaces the old flood-guard + mesh circuit
    breaker).

    ONE GUARD, TWO TRIGGERS (operator 2026-09-20, after "🌴FAMILIA MUESTRA🌴" sat
    paused for eight hours):

      · RATE — \`turns\` non-human turns within \`window\` MINUTES. "a hard limit of
        turns is only effective on a rapid succession … six spread over a day is
        the kind of conservatism we must avoid."
      · REPETITION — "pause on repetition, not chatter." The same normalized line
        said 3× by the same author within 10 minutes, or two lines alternating
        A,B,A,B. Bots saying NEW things never trip it: "a chatter between bots is
        desired, and even encouraged."

    A genuine human message resets both. "human" is decided by PROVENANCE, not
    display name — a mesh message posted AS the operator parses as relay traffic
    (an envelope) and is NON-human, so it counts toward the cap instead of
    resetting it (closes the 2026-06-19 hole).

    THIS NODE'S OWN ECHO IS NEITHER. A frame this spine committed (its own node
    signature, or a send the bridge knows by id) coming back through the bridge is
    BOOKKEEPING: it does not count and does not reset. E's own "⏳ Thinking…" /
    "⏳ Queued…" placeholders, posted through the mouth account, are what filled
    MUESTRA's cap in five seconds. ANOTHER node's being still counts — that is real
    chatter.

    A PAUSE ANNOUNCES ITSELF in the channel, once, naming what tripped it (the
    repeated line, or the rate with its numbers) and how to recover — \`resume\`
    there, or \`resume all\`. Only the stop; the warn stays in the log.

    Repetition's own numbers (3 repeats / 10 minutes) are not config: they are
    what "said the same thing again" means, not a tuning knob.

    PER-CONVERSATION OVERRIDE: a contact/room entry in conversations.yaml may
    carry its own  loop_guard: { inbound: { turns: -1 } }  to loosen or disable it
    for that channel (e.g. a busy relay room).

    RESUME / RESUME ALL (from an authorized sender, on any surface) clear a
    channel this counter auto-stopped — the only way back short of a restart.
    RESUME clears the channel it was typed in; RESUME ALL clears every channel the
    counter stopped (it can stop several independently).

    THE SAFE WORD IS SEPARATE, AND IT IS THE KILL SWITCH (operator 2026-07-25):
    a bare  stop  IN THE SELF CHAT writes  EGPT_HOME/STOP  with its reason +
    provenance, posts a one-line warning back into Self (best-effort, capped — it
    can never delay the stop) and stops the SERVICE (a clean exit 0, which
    egpt-daemon does not respawn). It does NOT pause a channel. While that file
    exists the node refuses to boot, and a RUNNING node halts on its next tick — so
    touch ~/.egpt/STOP  stops egpt too, as does double-clicking
    setup\\stop-egpt.cmd. Recovery is  rm ~/.egpt/STOP  (or setup\\start-egpt.cmd)
    and nothing else: the file is the whole state.

    WHERE IT WORKS: **THE SELF CHAT ONLY** (operator 2026-07-26: "is must be a
    single word message in Self, 'stop', case insensitive") — that is
    networks.whatsapp.admin_chat_ids[0], the same Self-DM the restart announce
    posts to (the announce falls back to telegram's first admin chat; the safe
    word does not). It used to fire from ANY chat on ANY surface, which made one
    stray "stop" in a group — or anyone at the operator console, which is
    unconditionally authorized — enough to take the node down. In every OTHER chat,
    group, and on the shell surface, "stop" is now ordinary text. No Self chat
    configured → the chat safe word is simply unavailable (fail-closed); the STOP
    file is still the way out. The other admin chats (admin_chat_ids[1..], and
    every other surface's) and every group take stop_phrase instead (operator
    2026-10-18, superseding 0a2fc04's 2026-10-15 widening of the bare word to
    every chat_ids entry).

    WHAT COUNTS AS THE WORD: the WHOLE trimmed message, case-insensitive, trailing
    '.'/'!' tolerated. "stop it", "please stop", "stopping" are ordinary text.

    WHO MAY PULL IT: an authorized sender (per-surface allowed_users, or the Beeper
    account owner) AND a genuine HUMAN turn. On a shared Beeper account every send
    from the account reads as authorized, so the safe word is additionally gated on
    the same PROVENANCE predicate this counter uses — our own output, a brain
    member's re-entered reply, relay envelopes and backlog replay can never pull it.

    THE COMPLETE SAFE-WORD VOCABULARY IS:  STOP | RESUME | RESUME ALL.
    "STOP ALL" was unwired on 2026-07-26 — it is ordinary text now, not an alias.
    (RESUME / RESUME ALL are NOT Self-scoped: they only clear a loop-counter pause,
    so they stay usable in the channel that got paused.)

    ═══ OUTBOUND — the emit ceiling ═══

    A node-wide hard ceiling on how much egpt may EMIT per time window (wired in
    src/spine/boot.mjs around every limb port) — brain replies, command replies,
    mesh envelopes, 👂 echoes, heartbeat posts, error lines, on every surface.
    Operator 2026-07-26: "under no reason must the bridge exceed a normal sending
    rate. that is a self-regulated existance."

    IT TRIPS, IT DOES NOT THROTTLE (operator 2026-07-26: "by throttle i did actually
    mean stop. there is probably a bug if there is flooding" / "bridge stops looping
    until human intervention"). There is NO queue: the emit that would exceed the
    ceiling is not sent late, it STOPS THE NODE — through the same kill switch the
    STOP safe word pulls (EGPT_HOME/STOP + clean exit, so the daemon does not
    respawn and only a human restart clears it). The STOP file's \`reason:\` names
    the flood and the rate, so a flood-stop is distinguishable from a safe-word stop
    without reading code.

    TWO COUNTERS, ONE TRIP ACTION (operator: "only count outbound messages or
    edits"). They are not peers, because the harm is not the same ("endless edit is
    not annoying, 100 messages are"):
      MESSAGES — a NEW line in someone's chat: send / startStream (its placeholder)
        / postStatus / sendMedia. Tight, because this is the damage.
      EDITS — a PUT into a message already counted: stream.update / stream.finish /
        stream.fail / editStatus / editOwn. Loose, because it only makes ONE line
        flicker; it is a backstop against an infinite-edit runaway, nothing more.
    REACTIONS COUNT AS NEITHER (react / unreact) — no text, so neither a new line
    nor an edit of one. There are no deletes (operator 2026-10-27).
    NOTHING INBOUND IS COUNTED — that is the inbound half's job (above).

    THE STOP PATH IS NEVER GATED — a send carrying bypassLoopGuard gets out even
    after a trip, or the node could not announce its own halt.

    18/10000ms (operator 2026-07-26) is NOT a loosening of the prior 20/5000ms: that allowed a
    sustained 4 messages/second, this allows 1.8/s — less than half — while the longer window
    gives a legitimate flurry (a voice-note reply flurry, a mesh exchange, two agents answering
    at once) room to land inside one window. edits scaled to 4000 to hold the SAME rate as the
    old 2000/5000ms rather than quietly halving it on a now-twice-as-long window.

    VISIBLE ON DISK: a trip is published to EGPT_HOME/state/loop-guard.json ({ state:
    tripped, limit, messages_in_window, edits_in_window, tripped: { kind, count,
    limit, window_ms, at, reason } }), so "why did egpt stop" is answerable with
    cat. Written on the trip only — the send path never does IO.

    NOT THE LOOP-BREAKER. The inbound half bounds a bot↔bot CONVERSATION by
    counting inbound non-human turns at the prompt chokepoint; this bounds the
    node's EMIT RATE whatever the cause. Since a64b209 the inbound half finally sees
    a peer node's turns (ev.fromNode), so bot↔bot loops are ITS job and this is the
    catastrophic backstop for a runaway that outruns even that — which is why this
    ceiling is set above ordinary traffic rather than at the incident's rate.
  `,

  stop_phrase: `
    THE KILL PHRASE (src/stop-guard.mjs isStopPhrase, gated in src/spine/spine.mjs
    classify). Operator 2026-10-18: "a keyword, say EGPT STOP if on allowed_users
    should stop that node". A message that IS the phrase (whole text, case- and
    spacing-insensitive), in ANY chat, from an allowed user's human turn (the STOP
    safe word's own test: authorized + provenance) pulls the same kill switch:
    EGPT_HOME/STOP + clean exit. Every node hearing the chat stops. Not on the
    shell console. A non-allowed sender's phrase is logged and ignored.
    ALLOWED USER = the message's \`authorized\` flag (src/bridges/beeper.mjs): the
    sender id is on networks.<the chat's own network>.allowed_users (no borrowing
    another network's list), or the sender is the owner (isSender) of the Beeper
    account the message arrived on.
    DEFAULT: "EGPT STOP". "" = off.
  `,

  turn_timeout_ms: `
    Opt-in per-turn timeout (src/spine/spine.mjs runTurnWithTimeout). Milliseconds a
    single brain turn may run before it is failed VISIBLY and its warm entry
    EVICTED, so the chat's queue drains onto a fresh session. A node-wide scalar —
    there is deliberately no per-being / per-chat rung.

      DEFAULT: 0/absent = no limit (operator 2026-10-26: the backend ends its turns;
        a timeout only killed long ops turns and lost their replies).
      > 0 = that bound, in ms. Restart-only (config-swap.mjs RESTART_KEYS).
  `,

  liveness: `
    A running turn's "⏳ Thinking…" placeholder stays visibly alive
    (src/spine/liveness.mjs): re-edited with ⤴️ / ↪️ alternating and the elapsed
    time, never past the 13-min edit window (sender LIVE_EDIT_MS).

    KEYS:
      every_ms
        DEFAULT: 15000 (operator 2026-10-16: "all updates every 15s").
        The spine tick is sized down to it (boot effectiveTickMs). Read at boot.
        A chat's background task list is checked at this pace; a change (a task
        appears or finishes) is posted as background_change_ms says.
      background_every_ms
        DEFAULT: 600000 (10 min; operator 2026-10-30: "publicar el estatus de
        todas las tareas en un mensaje cada cierto tiempo"). While background work
        runs with no change, its status is posted again this often — a new
        message, never an edit. Read each tick.
      background_change_ms
        DEFAULT: 120000 (2 min; operator 2026-11-02: "this is probably too much :)").
        A change waits this long after the chat's last status, then ONE post
        carries the current state. The first status (a turn ends leaving work
        running) and the last ("done" / "ended") are not held. Read each tick.
  `,

  lag_probe: `
    Is the spine's one event loop keeping up? (src/spine/lag-probe.mjs, operator
    2026-10-18.) Lag = the worst loop delay in a sample, or the fast pump's oldest
    wait, whichever is larger. Over threshold: ONE line to log_to_group with the
    attribution (spine/node CPU, top processes, queues, slowest spine steps),
    repeated at most every 10 min, then one "recovered" line after a clean minute.
    A baseline line goes to the node log every 5 min. Both keys read live.

    KEYS:
      threshold_ms
        DEFAULT: 10000.
      every_ms
        DEFAULT: 5000. The sample cadence.
  `,

  auto_restart_on_config_change: `
    Restart to apply a config.yaml edit that touches a RESTART-ONLY key
    (operator 2026-10-09; step B 2026-10-16; src/spine/spine.mjs
    maybeApplyConfigChange, boot's applyConfig). Every other edit is applied
    WITHOUT a restart, flag or not: the spine's tick (and each message arrival)
    swaps the new config in, and a being whose spawn options changed reopens its
    own warm session on its next turn. The restart-only keys are the ones boot
    binds once (Beeper connections, shell, node identity, the transcription and
    voice services, …) — the list is src/spine/config-swap.mjs RESTART_KEYS.
    When ON, such an edit triggers the SAME drain+respawn the ingest /restart
    does (exit 43); the value read is the one in the NEW file. An edit that
    fails boot's assertions is refused: the running config stays and the
    logging group (log_to_group) is told.

      ENUM: true | false
      DEFAULT: false (ABSENT or any non-true value) — a generic node does not
        auto-restart; the operator opts in explicitly per node.

    Keyed on the config.yaml CONTENT hash, not mtime — a no-op save (identical
    bytes) does nothing. Parse-gated: a mid-write or malformed config is
    IGNORED (the spine waits). Acted on ONCE per content — the respawned spine
    captures the new content as its boot hash.
    Only operator-triggered writes touch config.yaml (/config set, /radio
    disable); nothing automatic does, so there is no restart loop.
  `,

  auto_update: `
    Keeping eGPT itself current (src/tools/egpt-update.mjs), beside the Beeper
    check. At boot and every 6 h the node fetches its checkout's upstream (the
    current branch's own: what /upgrade's git pull --ff-only takes) and, with new
    commits, posts ONE line per upstream sha to log_to_group. Read at each look,
    so an edit applies without a restart. Beeper's own method is NOT here: it
    stays in limbs.beeper.auto_update.<os>.method (see beeper).

    KEYS:
      egpt
        ENUM: auto-full | auto | manual | none   DEFAULT: auto-full
          none       no fetch, no notice (the off switch).
          manual     the notice only; the operator sends /<handle> upgrade full.
          auto       the notice, then plain /upgrade by itself at the next quiet
                     moment: the spine only, the daemon and its Chromes stay.
          auto-full  auto, unless necessary: the notice, then plain /upgrade
                     (spine only) UNLESS the daemon itself changed, then
                     /upgrade full. After the fetch, the files changed
                     between HEAD and the upstream (git diff --name-only) are
                     matched against what the DAEMON loads, found from the code
                     (src/tools/daemon-graph.mjs: the import graph from
                     egpt-daemon.mjs, the setup/ scripts it names, and
                     package.json / package-lock.json when it imports a
                     package). A hit: /upgrade full (the daemon renewed too);
                     none: /upgrade, spine only. One log line says which and why.
                     Where nothing respawns the daemon (EGPT_DAEMON_RESPAWNS=1
                     or the container entrypoint, the daemon's own check: the
                     container and the Session 1 task's launcher set it, the
                     Session 0 service is not assumed to), a hit is NOT run
                     full: it upgrades the spine only and posts one line that
                     /upgrade full is still needed by hand.
          auto and auto-full both: the existing drain (turns in flight finish, a
          Beeper update under way finishes first). ONCE per upstream sha,
          persisted before the exit (state/egpt-update.json): a pull that leaves
          the checkout behind (a dirty tree, a conflict) is not retried until the
          upstream moves, so it never loops the node. Not while a restart is
          pending. Only where a daemon respawns the spine (EGPT_SUPERVISED=1): a
          spine run by hand would only stop, so there they are manual.
        A checkout AHEAD of its upstream (diverged: ff-only would fail) gets the
        notice with that said, and no auto. No upstream, a detached HEAD, or a
        failed fetch: a daemon-log line, nothing posted.
      ask_on_boot
        ENUM: true | false                  DEFAULT: true
        When something is pending at boot (eGPT commits and/or a Beeper update),
        ONE follow-up line after "✅ egpt back up!" / "✅ egpt started" (the same
        chat(s)): what is pending, the command to type for each, "Apply now?".
        Under auto / auto-full, the item says it applies at the next quiet moment instead.
        Nothing pending: no line. The fetch never delays the back-up line.
    EGPT_SELF_UPDATE=off in the spine's environment: neither this check nor
    Beeper's exists (the test suite sets it, so no test touches the host).
  `,

  media_flood: `
    The MEDIA-FLOOD auto-ban (src/flood-ban.mjs, wired in src/spine/boot.mjs into the
    Beeper bridge dispatch). A single sender dumping a BURST of media (GIFs / stickers
    / images — "a whatsapp virus") into one chat pollutes E's accumulated context and
    bloats the chat's media/ folder; this mutes that sender automatically.

    (NOT \`loop_guard.outbound\`'s "flooding" — that is the node's OUTBOUND emit ceiling.
    This is an INBOUND per-sender mute, a different concept with its own key.)

    TRIGGER: one sender posting >= \`count\` media attachments within \`window_ms\`, in
    one (surface, chat) → that (surface, chat, sender) is BANNED for \`cooldown_ms\`.

    WHILE BANNED: EVERY inbound message from that sender in that chat — media AND plain
    text — is DROPPED in the bridge BEFORE persistMedia + onIncoming: no media/ save, no
    transcript write, no dispatch. The one message that TIPS the ban is dropped too.

    AUTO-UNBAN: the ban expires \`cooldown_ms\` after it tripped, lazily (checked on the
    next message / isBanned — no timer). A node restart re-arms detection from empty
    (the bans are in-memory, never persisted), same as the loop \`guard\`.

    A ban logs ONE line when it trips and one when it lifts; it posts NOTHING into any
    chat. \`/bans\` lists active bans; \`/unban [name]\` clears the ban(s) in the chat it
    is typed in (there is no manual \`/ban\` — detection is automatic). Our own sends
    never reach the counter (the bridge's wasSentByUs own-send gate drops them upstream).

    KEYS:
      count
        DEFAULT: 5 — media attachments within \`window_ms\` that trip the ban.
        0 or negative = the whole feature OFF.
      window_ms
        DEFAULT: 20000 — the sliding window, in ms.
      cooldown_ms
        DEFAULT: 600000 (10 min) — how long the sender stays muted before auto-unban.
      never_ban
        DEFAULT: [] — senders that can NEVER be banned, each matched against the
        sender's id OR display name (case-insensitive). Add the operator here to be
        safe from a self-ban on a legitimate media burst.

    The same mute serves agents_list's /agents flood ban (reason shown in /bans); count
    does not switch that one off.
  `,

  public_commands: `
    The commands ANYONE in a chat may run (operator 2026-10-19); every other command is
    the node's allowed users' only (Self DM, networks.<surface>.allowed_users, the owner).
    Command words, with or without the '/'. A node-signed line is never admitted (it runs
    /super only, agents.super).
      config.yaml, root key:           DEFAULT [split, send, end, side, secret] (join retired 2026-10-25)
      conversations.yaml, a chat's own entry: REPLACES the root list there; [] = none.
    A listed agents opens only the bare /agents list (agents_list); its verbs stay
    allowed-users only. Each command's own rules still apply (/end only in a side group).
    /msg is a command like the rest (operator 2026-12-19): a person's is the allowed users' unless it is listed here; a
    being's node-signed line is asked about (msg_approval) and never from a chatbox or an open connector.
  `,

  agents_list: `
    Bare /agents from a NON-operator (operator 2026-10-16; only where public_commands lists agents): a short public list of this
    node's local agents (the persona first) that read the chat — emoji + name, handles, voice handles, the reply
    mode in plain words, and whether THAT sender can call it (its allowed_users). Relays,
    public agents and 'off' beings are not listed. The operator's /agents is unchanged
    and never throttled. Read live.
    KEYS:
      every_ms
        DEFAULT: 60000 — at most one public list per chat per node in this window;
        calls inside it get no reply.
      ban_after
        DEFAULT: 5 — a sender with this many ignored calls within ban_window_ms is
        muted through the media_flood ban (its cooldown_ms, /bans, /unban). 0 = never.
      ban_window_ms
        DEFAULT: 600000 (10 min).
  `,

  warm: `
    Warm-session pool (src/warm-sessions.mjs): a conversation's brain process stays
    resident, its context in memory, instead of re-spawning + --resume per message.

    EVICTION IS MEMORY-BASED (operator 2026-11-08), built in, nothing to set:
      reserve     max(15% of total memory (cgroup-aware), 500 MB). Opening a session
                  with less available first evicts one idle session; the spine's tick
                  evicts one more per tick while under it. The turn always runs.
      PSI         Linux: memory "some avg10" > 10 also evicts one per tick.
      order       chatbox first, then conversation / sibling, resident / system last;
                  least recently used within each.
      never       a busy session, one with background work running, a kept one.

    KEYS (all optional):
      max                a backstop on live sessions, same victim order. DEFAULT: none
      idle_ttl_ms        idle timer for a class not in idle_ttl_by_class. DEFAULT: -1 (off)
      idle_ttl_by_class  { <class>: <ttl> } — chatbox, conversation, sibling, resident,
                         system; chatbox takes conversation's unless listed. DEFAULT: none.
                         An unparseable value is logged; that class takes idle_ttl_ms.
      idle_ttl           per conversation (folder config.yaml, conversations.yaml entry,
                         or here for all): beats the class TTL. DEFAULT: none
      keep               per conversation: true = never evicted (memory, max or timer);
                         a stop, a re-pin, a configuration reopen or a failure still ends
                         it. Read live. At the node rung it would keep every conversation.

    TTL: a ms number or a duration ("15m", "2h"); -1 = never, 0 = at turn end, N = N ms idle.
  `,

  advice_channel: `
    mode: auto consult channel (operator 2026-07-04) — names the ONE chat E posts
    its /ask questions to when it plays the operator's role in an auto
    conversation and is in doubt.

    VALUE: a chat NAME or a raw Beeper room id in SHORT form (no "!" /
    ":beeper.local") — the bridge send/postStatus resolves names via
    resolveChatId, so BOTH work (same trust shape as agents.relay_channel).

    This is the SOLE sanctioned cross-chat emit from a conversation being: the
    /ask limb (src/spine/reply-actions.mjs) can reach ONLY this channel, never an
    arbitrary chat, and is fail-closed (the question is dropped + logged, E's
    prose still surfaces) when this key is unset.

    The operator answers by QUOTE-REPLYING to E's question in the channel; that
    answer is routed back into the origin conversation as a turn
    (src/spine/advice.mjs).

    Per-conversation opt-in only (a chat is auto iff its mode is set to auto via
    /agents auto <handle> auto); the turn-counter guard bounds runaway unchanged.
  `,

  ingest: `
    A \`/to <chatId>\` file in the ingest box (EGPT_HOME/state/ingest, src/spine/ingest.mjs;
    boot.mjs ingestTo) types its text into that chat as the node's owner. These
    decide what the chat sees and when the line reaches a being. Read live.

    KEYS:
      show
        DEFAULT: true. Post the line in the chat ("📥 <user_name> (ingest): …",
        with its /file attachments) through the mouth.
      auto
        DEFAULT: false. false = nothing reaches a being until an owner answers
        the posted question: a reply to it (or a reaction on it) saying yes / si /
        sí / y / s / ok / 👍 dispatches it, no / n / non / 👎 drops it. Pending questions
        survive a restart (state/ingest-asks.json) and expire (ttl_ms). true =
        dispatched at once. show false + auto false posts only the question;
        show false + auto true posts nothing.
      ask
        DEFAULT: "received message, dispatch? reply yes / no". The question text.
      ttl_ms
        DEFAULT: 600000 (10 minutes) — how long an open question waits for its
        answer. The same store holds a being's line that names a being whose
        allowed_users refuse its sender ("❓ lark → finch: pass it on? reply yes /
        no", boot askMention), so this covers both kinds. (An owner answers either
        kind; the mention's is answered by whoever may wake its being: the Operator,
        or its allowed_users lists.) The post ends with the time left, "· ⏳ 10 min",
        and is EDITED once a minute as it runs down (a connection that cannot edit
        shows the clock time it closes at instead:
        "· ⏳ until 14:35"). At the deadline the post is edited to say it expired
        ("⌛ lark → finch: expired, not passed on" / "⌛ expired, not dispatched"), the
        question leaves the store and a line is logged: an answer after that is
        ordinary chat. The deadline is stored with the question, so a restart keeps
        it. A question stored before expiry existed (its post never showed a
        countdown) gets a fresh deadline at load and, when it runs out, ends in the
        log alone: nothing is edited or said in the chat. 0 or negative = never
        expire (no countdown). Read live; it applies to the questions asked after
        the change.
  `,

  admin_channel: `
    The node's admin channel (operator 2026-09-24: "make it's posted on admin
    channel, eGPT Admin. BTW the 'admin channel' must be defined in config.yaml")
    - the ONE chat this node posts its own notices to. Since 2026-11-20 that is
    the browser CONTROL link (/<handle> browser sends it here, never into the
    chat it was typed in; unset: that form is refused), the captcha notice
    (captcha_channel, below) and the output of a silent: heartbeat. It is
    where the operator types commands, so it is kept clean: the LOG-type notices
    - the compaction notice ("🗜️ <node> · <being> in <chat> compacted its
    context (was Nk tokens)...", said after a /compact that succeeded,
    src/spine/compaction.mjs, boot.mjs noticeToAdmin) and a public being's
    error line - go to log_to_group (eGPT Logs) when it is set (operator An,
    2026-11-20: "please put eGPT Logs in its channel, so eGPT Admin stays
    clean"), and only fall back here when it is not. Every node may name the
    same chat; the line says which node it came from.

    VALUE: a chat NAME or a raw Beeper room id in SHORT form, exactly like
    advice_channel, or a Telegram chat id: tg:<chat>, a topic tg:<chat>/<topic>
    (a bot cannot look a Telegram chat up by name). A name is resolved to its room by the bridge's own
    resolveChatId before the line is said, so the being's mouth can say it in
    its own room. Unset (or empty): nothing is posted, the notice stays in the
    daemon log. Operator alerts are NOT sent here; they stay on the Self chat.
  `,

  language: `
    The language pack of the node's system messages (see system_messages): the file
    config/locales/<language>.yaml shipped in the repo, e.g. es_VE. Unset = en_US. A pack holds a
    system_messages: block with the same keys and exactly the same {placeholders} as en_US; a key it
    lacks falls back to en_US. An unknown language (no such file) REFUSES the config: boot fails, a
    changed config.yaml is refused with config_refused and the running config stays. Hot: no restart.
    Not the language a being replies in, not the time zone.
    PER CONVERSATION (not wired yet): the config resolver already layers config.yaml < conversations.yaml
    < rooms.yaml for any key, but the log lines are rendered with the NODE config.

    EXAMPLE:  language: es_VE
  `,

  system_messages: `
    THE TEXT OF EVERY LINE THE NODE POSTS TO ITS LOG CHANNEL (log_to_group; admin_channel
    when that is unset), one key per kind of line. Operator An: "keep all eGPT log
    messages customizable in config.yaml". Each value is a template: {placeholders}
    are filled (src/tools/template.mjs fill; an unknown {x} stays as written, so a typo
    shows), and the node's own name is part of the text where it is today ({node}).
    UNSET = the text of the node's language pack (config/locales/<language>.yaml), else
    en_US (config/locales/en_US.yaml, the texts listed below, byte for byte), so a node that
    sets nothing sees nothing change. A BLANK string ("") = that line is not posted (at any
    of the three rungs; the same rule as compaction_warn_notice). A line built from many optional parts is templated by its
    frame; the assembled body arrives as {details}.

    The pre-compaction notice and alert BODIES stay the top-level
    compaction_warn_notice / compaction_alert_notice; their frame is compaction_frame.

    Lifecycle lines (going_down, started, back_up, pending_updates) go to the announce
    chat AND to log_to_group: one template shapes both, and a blank one posts to neither.
    The daemon (src/daemon-runtime.mjs) posts nothing itself: it writes the outcome and
    note that the spine puts into {details} of back_up.

    KEYS (default text, then placeholders):
      command_audit
        "{command} in {chat} by {sender}{details}"
        {command}  the command, /name, or alias 'x' → /name; never its arguments
        {chat}  the conversation it was typed in
        {sender}  who typed it
        {outcome}  what a silent handler reports (/end); may be empty
        {details}  ' → {outcome}', or empty
      going_down
        "↻ {kind}… (pid {pid})"
        {kind}  the lifecycle command: /restart, /upgrade, /upgrade full, /rewind, /standdown
        {pid}  the process that is going down
      started
        "✅ egpt started ({sha}) pid {pid}{details}"
        {sha}  the commit the node came up on
        {pid}  the new process
        {subject}  the commit's subject line
        {details}  blank line + {subject}, or empty
      back_up
        "✅ egpt back up! ({head}) {pids}{details}"
        {head}  the commit, or 'old → new' when it changed
        {pids}  'pid N', or 'pid old → new'
        {kind}  the lifecycle command that led here; may be empty
        {outcome}  what /upgrade or /rewind did, from the daemon; may be empty
        {note}  the daemon's ⚠️ paragraph (a recovery, a migration that needs the operator); may be empty
        {subject}  the commit's subject line
        {details}  ' — {kind}: {outcome}', then the ⚠️ {note} paragraph, then the {subject} paragraph; each only when present
      pending_updates
        "⬆ pending: {details}{ask}"
        {details}  what is pending, joined with " · "
        {ask}  '. Apply now?' when a human still has to type something, else empty
      egpt_update_notice
        "⬆ {node} · {details}"
        {node}  this node's name (node_name)
        {details}  eGPT N new commits on <branch> (from → to): <subjects> — what happens next
      egpt_update_stuck
        "⬆ {node} · {details}"
        {node}  this node's name (node_name)
        {details}  why the daemon cannot be renewed automatically
      beeper_update_notice
        "⬆ {node} · {details}"
        {node}  this node's name (node_name)
        {details}  Beeper <version> downloaded (running …) — what happens next
      beeper_update_start
        "🔄 {node} · Beeper {from} → {to} · restarting for update… {marker}"
        {node}  this node's name (node_name)
        {from}  the version before
        {to}  the version after
        {marker}  the tag the result line replaces this one by; keep it in the template, else the result is posted as a new line
      beeper_update_result
        "🔄 {node} · Beeper {from} → {to}{details}"
        {node}  this node's name (node_name)
        {from}  the version before
        {to}  the version after
        {details}  ' · restarted in N s · <connection> ✓ …', or ' · FAILED at <step>: <why>' …
      beeper_update_refused
        "{node} · {details}"
        {node}  this node's name (node_name)
        {details}  why an automatic Beeper update did not start
      beeper_connection_gone
        "{node} · ⚠ Beeper connection '{connection}' has answered on no port for {minutes} min — no install answers its token (Beeper not running, a service that can no longer log on, or a revoked token)"
        {node}  this node's name (node_name)
        {connection}  the connection name
        {minutes}  how long it has been silent
      beeper_connection_back
        "{node} · ✓ Beeper connection '{connection}' answers again ({url})"
        {node}  this node's name (node_name)
        {connection}  the connection name
        {url}  where it answers
      media_flood
        "{node} · {details}"
        {node}  this node's name (node_name)
        {details}  the new-chat burst notice
      send_rate_guard
        "{node} · send-rate guard paused {chat} — {why}"
        {node}  this node's name (node_name)
        {chat}  the chat that was paused
        {why}  what tripped the guard
      lag_probe
        "{node} · {details}"
        {node}  this node's name (node_name)
        {details}  the lag / recovered / sleep report
      undelivered
        "{node} · ⚠ {what}{being} not delivered to {title}{chat} — {reason}"
        {node}  this node's name (node_name)
        {what}  opener, reply, limb …
        {being}  ' (handle)' of the being sending, or empty
        {title}  '"name" ' of the chat when it has one, or empty
        {chat}  the chat's id
        {reason}  why it was not delivered
      secret_changed
        "🔐 {node} · secret {name} {action} by {who} ({kind})"
        {node}  this node's name (node_name)
        {name}  the secret (old → new for a rename); never its value
        {action}  created | changed | renamed | forgot history
        {who}  who saved it
        {kind}  plain | encrypted | history
      secret_opened
        "🔐 {node} · secrets page opened by {who}'s link"
        {node}  this node's name (node_name)
        {who}  whose link was confirmed in the chat
      public_error
        "{being} in {chat}: {text}"
        {being}  the public being
        {chat}  the chat
        {text}  the error line that would have gone to the chat
      drain_waiting
        "{node} · restart waiting {elapsed} for {details}. Send /restart force to proceed."
        {node}  this node's name (node_name)
        {elapsed}  how long the restart has waited
        {details}  the turns and background work it waits for
      config_refused
        "{node} · config.yaml change refused, the running config stays: {error}"
        {node}  this node's name (node_name)
        {error}  why the new config.yaml was refused
      sync_refused
        "{node} · sync stays off: {why}"
        (goes to admin_channel, once at start)
        {node}  this node's name (node_name)
        {why}  what keeps sync off (config sync)
      config_returned
        "{node} · ⚠ the node did not start with the saved {file}: the earlier version is back, the saved one is kept as {kept}."
        (goes to admin_channel, at a start that took a saved file back)
        {node}  this node's name (node_name)
        {file}  the file
        {kept}  the name the saved one is kept under
      folder_mixed
        "{node} · ⚠ two chats in one folder, {folder}: {chat} and {other}. Nothing was moved; separate them by hand."
        (goes to admin_channel, once per pair of chats while the node runs)
        {node}  this node's name (node_name)
        {folder}  <surface>/<folder>
        {chat}  the chat whose folder it is
        {other}  the other chat its transcripts name
      untranscribed_notes
        "{node} · voice notes still without a text (last 7 days): {count}, in {chats}"
        (once a day, only on a node with a synced transcription rung)
        {node}  this node's name (node_name)
        {count}  how many voice notes of the last 7 days have no text
        {chats}  the chats they are in, with how many when more than one
      background_unanswered
        "{node} · {being} in {chat}: background task(s) {what} running {elapsed}, the being did not answer whether they are still needed."
        {node}  this node's name (node_name)
        {being}  the being's name
        {chat}  the conversation
        {what}  the background work
        {elapsed}  how long it has run
      login_captcha
        "login {site}: a CAPTCHA is blocking sign-in — solve it in the brain Chrome, then re-run /login {site}. (screenshot {bytes}B captured; image delivery pending)"
        (goes to captcha_channel (default admin_channel))
        {site}  the site
        {bytes}  the screenshot size
      compacted
        "🗜️ {who}{where} compacted its context{was}. The full history stays in its {transcript}."
        {node}  this node's name (node_name)
        {label}  the being's display name
        {chat}  the conversation; may be empty
        {tokens}  the size it was decided at, in tokens; may be empty
        {who}  '{node} · {label}', or {label} alone
        {where}  ' in {chat}', or empty
        {was}  ' (was Nk tokens)', or empty
        {transcript}  this node's transcript file: transcript.md, with sync on transcript.<node>.md
      compaction_frame
        "🗜️ {who}{where}: {text}"
        (the frame of the pre-compaction warning and alert; their bodies stay compaction_warn_notice and compaction_alert_notice)
        {node}  this node's name (node_name)
        {label}  the being's display name
        {chat}  the conversation; may be empty
        {who}  '{node} · {label}', or {label} alone
        {where}  ' in {chat}', or empty
        {text}  compaction_warn_notice / compaction_alert_notice, already filled

    EXAMPLE:  system_messages: { command_audit: "{sender}: {command} ({chat}){details}", lag_probe: "" }
  `,

  log_to_group: `
    The per-command audit channel (operator 2026-10-08): the ONE group this node
    posts a compact, METADATA-ONLY line to for EVERY slash command that runs —
    "/<cmd> in <chat> by <sender> → <outcome?>" — so a command that otherwise does
    its work silently (notably /end's no-op outside a side group,
    and a successful archive) is still visible. The reply BODY is NEVER included: a
    /config dump, a /recap listing or a contact list can never leak into this group.
    <outcome> is appended only where a silent/side-effecting handler returns one
    (today: /end); every other command is just its invocation line.

    The lifecycle lines go here too (2026-11-03): "↻ /restart|/upgrade|/rewind…"
    before the exit, "✅ egpt back up! (sha → sha) pids — /upgrade: <what it did>"
    and "✅ egpt started", besides the first admin chat (networks.<surface>.
    admin_chat_ids); said once when that is this same chat.

    The node's other LOG-type notices go here too (operator An, 2026-11-20:
    "please put eGPT Logs in its channel, so eGPT Admin stays clean" ... "configure
    log_channel it's in config.yaml" - this key is that channel): the compaction
    notice (the pre-compaction warning and the "compacted" confirmation) and a
    public being's error line (agents.<name>.public). With log_to_group unset they
    stay in admin_channel, so a node without a log channel loses nothing. The browser
    control links, the captcha notice and a silent: heartbeat's output stay in
    admin_channel.

    VALUE: a chat NAME or a raw Beeper room id in SHORT form, or a Telegram id
    (tg:<chat>[/<topic>], a topic included), resolved to its room EXACTLY like
    admin_channel — the SAME boot.mjs resolver + poster (noticeToChannel),
    fail-closed, said from the being's own mouth. It MAY name the same chat as
    admin_channel or a different one. Unset (or empty): auditing is OFF — nothing is
    posted and no command's behavior changes (src/spine/commands.mjs run() chokepoint,
    boot.mjs logToGroup).
  `,

  login: `
    The auto-login limb (operator 2026-10-08, plan plans/2610082200-EGPT-LOGIN-PLAN.md,
    approach (2)). /login <site> — and the being-facing requestLogin(domain) the spine exposes —
    sign a being in to <site> on the brain Chrome profile using CHROME'S OWN saved password. The
    spine READS the saved credential straight out of Chrome's store (the DPAPI master key + the
    AES-256-GCM 'logins' table, the same way Chrome keeps it), TYPES the username + password over
    the CDP it already holds, and drives the one TRUSTED submit click. The credential is a local:
    it is typed and nulled, and NEVER returned, logged, or posted. The limb's only output is an
    outcome token (logged-in | needs-2fa | captcha-posted | failed | no-credential) — never a
    credential, never the 2FA OTP it reads and enters. (Approach (ii), "ride Chrome's autofill",
    was abandoned: no CDP command triggers Chrome's saved-password autofill.)

    Every key is OPTIONAL; an unset block uses the defaults below, and a node that never runs
    /login pays nothing for it.

    KEYS:
      chrome_profile_path
        DEFAULT: chrome.profile_dir, else the discovered brain profile (chromeProfileOf)
        The Chrome user-data-dir whose saved logins are read. Unset derives from the SAME place
        /chrome launches into — chrome.profile_dir when set, else the auto-discovered brain profile
        (typically <egptHome>/chrome/profiles/brain) — so there is no second source of truth; set
        this only to read a DIFFERENT profile than the one the spine drives.
      otp_sources
        DEFAULT: [gmail, google_voice]
        The tabs the 2FA branch reads the one-time code from, in order (gmail =>
        mail.google.com, google_voice => voice.google.com). The code is read inside the limb and
        entered; it is NEVER logged, returned, or posted.
      captcha_channel
        DEFAULT: admin_channel
        The CONFIG KEY whose channel the CAPTCHA branch posts to — resolved by the SAME
        noticeToChannel the compaction notice and the per-command audit use. Default points at
        admin_channel; set it to another registered channel key to divert captcha notices. The
        post is metadata only (the domain + a screenshot size); the screenshot IMAGE itself is
        not yet delivered (noticeToChannel has no attachment path — see the plan).
      submit_overrides
        DEFAULT: {} (none)
        Per-domain overrides for sites the generic form detector misreads:
        { "<domain>": { url: "<login URL>", submit: "<CSS selector of the submit control>" } }.
        Added as needed; the generic heuristics handle the common case.
  `,

  book: `
    The /book limb (operator 2026-10-15; src/spine/book.mjs). A being whose
    agents.<name>.actions lists book may emit  /book <YYYY-MM-DD> <HH:MM> <summary>.
    The spine reads the team calendar's SECRET iCal address; a free slot is booked
    by an iCalendar invitation (METHOD:REQUEST) to calendar_email, sent over the
    email: SES path; a taken one returns the nearest free slots inside working
    hours. Outcome booked | busy (+ slots) | not-configured | failed, returned to
    the being as a wake turn (spine.wakeOnBackground). A missing ics_url,
    calendar_email, email.from or SES key = not-configured, one log line.

    KEYS:
      ics_url
        SECRET. The calendar's "Secret address in iCal format" (Google Calendar,
        the calendar's settings, Integrate calendar). Spine-only: never logged,
        returned or shown to a being; /config redacts it. Use the calendar the
        invitations land in (calendar_email's own), so a booked demo reads busy.
      calendar_email
        The attendee every invitation goes to. Fixed here; the being never
        chooses it.
      timezone
        DEFAULT: America/Caracas. The IANA zone the requested time, the working
        hours, and the feed's all-day/floating events are read in.
      duration_minutes
        DEFAULT: 30.
      working_hours
        DEFAULT: { days: [mon, tue, wed, thu, fri], start: "08:00", end: "17:00" }
        A request outside them is answered busy, with the nearest free slots.

    FEED: VEVENT DTSTART/DTEND in UTC, TZID and all-day forms; STATUS:CANCELLED and
    TRANSP:TRANSPARENT are skipped. RRULE FREQ=DAILY|WEEKLY with INTERVAL / BYDAY /
    UNTIL / COUNT / WKST is expanded; any other rule is busy at its first instance
    only. EXDATE and moved instances (RECURRENCE-ID) leave the original busy.
  `,

  email: `
    The Amazon SES path (SES v2 SendEmail, SigV4; src/spine/email.mjs) and the
    /email limb on it (operator 2026-10-15). A being whose agents.<name>.actions
    lists email may emit  /email <text>: the spine sends <text> FROM from TO the
    fixed to: list, subject = subject_prefix + the chat's name. The being never
    chooses recipients, sender or subject. The spine attaches that conversation's
    transcript.md (text/markdown, transcript-<chat>-<date>.md; over 1 MB, its last
    1 MB, and the body says so). /book's invitation rides the same path.
    Outcome sent | not-configured | failed, returned to the being as a wake turn.

    KEYS:
      region
        DEFAULT: us-east-1.
      from
        The verified SES sender: "Name <addr@domain>" (ASCII name) or a bare
        address. Also the ORGANIZER of /book invitations.
      to
        The /email recipient list. Empty = not-configured.
      subject_prefix
        DEFAULT: "[eGPT]".
      aws_access_key_id
        SECRET (/config redacts it). An IAM key allowed ses:SendEmail only.
      aws_secret_access_key
        SECRET.
      credentials_file
        Instead of the two keys: a path to an AWS shared-credentials file with
        aws_access_key_id = ... and aws_secret_access_key = ... lines.
  `,

  node_role: `
    The role THIS node plays: 'primary' | 'secondary', set PER NODE (operator 2026-10-03). Both nodes
    ingest the same primary Beeper account. Since 2026-10-19 a command names its being ("/e split"),
    so the being's node runs it — and makes a /split group — and the role picks nothing
    there. The log_to_group audit merge reads it (the secondary edits the primary's line). The other
    node links a side group from its opener: an alias side room as an alias of the chat, /split as its
    own conversation with its own beings' threads forked.
  `,

  group_title: `
    The title of the side-group /split creates (operator 2026-10-03). A template:
      {group}  the parent chat's title
      {name}   the command's optional <name> arg ("/e split spoiler" → {name}=spoiler; absent → 5
               random lowercase letters/digits, e.g. "k7f2q")
    Every side group's title starts with group_title_prefix (below). A suffix goes in the template.
    Unset → "{group}-{name}", so "SI+<group>-<name>". Replaces the old fork.title.
  `,

  group_title_prefix: `
    What every side group's title starts with: a /split group or topic, and the automatic side group
    (2026-10-26; was a fixed "SI+"). Not added twice: a title already starting with it keeps its own.
    Unset → "SI+". "" → no prefix: with group_title "{name}", "/e split an" makes a topic named "an"
    (and the automatic side group would take the chat's own title).
  `,

  join: `
    RETIRED (2026-10-25), ignored — /join is gone (operator: "/split gives the context and folder with
    all previous files … main-thread can read transcript"). "/<handle> join" answers with
    "/<handle> split", and its texts (placeholder, exists, member_cap, limit, opener) are read by
    nothing. Side rooms /join made before (an alias of the chat, one shared thread) keep working:
    /send and /end act there as before.
  `,

  split: `
    /split — the REAL-FORK side-group (operator 2026-10-03). "/<handle> split [invite] [<name>]" (e.g.
    "/e split viaje"; the handle's node runs it) creates a private
    group backed by a NEW conversation (its own folder/entry, NOT an alias) whose resident beings'
    threads are COPIED from this chat so it DIVERGES. Anyone in a group chat may run it (2026-10-18):
    the primary account creates it, inviting the secondary (Rodz) and that person; the operator's own
    split invites Rodz alone; no secondary → just that person. "invite" (2026-10-31) also invites every
    member of the chat ("/e split invite fabio" in a 1:1 with Fabio: Rodz + Fabio). In the split,
    anyone may call the being it was typed to (its allowed_users there: ['*']; not for access_level all).
    A split is ANOTHER THREAD (operator 2026-11-20: "split is another thread in the same folder,
    another group; separate accum"): its replies stay in the split and its own accum reads its own
    transcript; the chat's being answers in the chat. The 2026-10-31 tunnel, which posted a chat's
    replies into its open split signed "E from [<chat>]", is gone: split.tunnel (config.yaml) and a
    conversations.yaml entry's split: { tunnel } are ignored (the boot says so once); delete them.
    The two accounts' phones come from
    beeper.primary.phone / beeper.secondary.phone. On Telegram (2026-10-25) it is a TOPIC of the
    group, tg:<chat>/<thread>, which everyone in the group can open: the group needs Topics on and the
    bot an admin with "Manage topics", else the command says so; the answer is the topic's link, and
    /end closes the topic. Reply "/<handle> send" to relay a chosen message back to the original chat;
    "/<handle> end" to archive the group and retire the split conversation's mapping. Group title is
    config.group_title ({name} absent → a random 5-character name); the texts that live here are:
      default_name: RETIRED (2026-10-19), ignored — a nameless split gets a random name.
      placeholder: what the operator's split message is edited into; on Telegram (a topic), the reply to
                   whoever typed it. A template: {link} the topic's link (empty elsewhere). Unset → a
                   small built-in default; with a link, the link.
      opener:      the one message posted by the primary into the new group right after it is created, so
                   the otherwise-empty group surfaces in Beeper (Beeper hides chats with no messages).
                   Rodz's copy of it tells the node Rodz's own room for the group, by id.
                   A template: {group} = the parent chat's title, {handle} = the handle the command
                   was typed to. Unset → a small built-in
                   default.

    ALIASES (operator 2026-10-19) — config/commands_alias.yaml, not a config.yaml key (skeleton:
    config/skeletons/commands_alias.yaml). A map of alias → "/<handle> <command> [args]", for ANY
    command:
      aparte: /e split
      nos vamos aparte: /e split
      reinicia: /e restart force
    A message that STARTS with an alias (case-insensitive, whole words; the longest alias wins) runs
    that command line with the rest of the message appended: "aparte viaje" → /e split viaje. It is
    exactly the typed command: the same node (the handle's — any node's being may be named, and every
    other node ignores it), the same gates (an alias works for whoever may type its command), the
    same placeholder edit; the transcript keeps the words as said, the audit line names the alias.
    A node-signed line (a being's output) never triggers one. Refused at load, one log line each: an
    alias starting with "/", an alias starting with a being handle, a target that is a bare command
    ("/split": no being) or not "/<handle> <known command>". Read on change, no restart. Absent or empty
    file → no aliases. Replaces join/split/send/end.triggers (retired; ignored).
  `,

  send: `
    /send — "/<handle> send", replying to a message in a side group, relays it back to the
    ORIGINAL chat (operator 2026-10-03); the handle's node posts it. Repeatable; posts nothing to the
    group and never closes it. Anyone in the
    side group may run it (2026-10-18); a non-operator's relay is posted by the secondary, signed, in
    its own room for the original (found by id, never by title; else the primary), never as the operator.
      post_back_from: which account posts the operator's relayed message to the original chat —
                      'primary' (the operator's OWN account; the DEFAULT) posts so it appears from the
                      operator; 'secondary' (the mouth) makes it appear from the bot's secondary
                      account. Unset/invalid → primary.
      origin:         whether the relay says which side group it came from (2026-10-16).
                      ENUM: auto | always | never. DEFAULT auto (also for an invalid value).
                      auto = prefix origin_template unless the side group is a legacy DISCREET one
                      (made by the retired join/split phrase triggers: discreet: true on its
                      conversations-state entry, or, made before that flag, a 5-hex random token in
                      its title's {name} slot). always = prefix even when discreet. never = no
                      prefix.
      origin_template: the prefix; {group} = the side group's title (live chat name, else the stored
                      title). DEFAULT "↪ from {group}:\\n". "" = no prefix.
  `,

  end: `
    /end — "/<handle> end" archives a side group (a /split group, an alias side room; on Telegram it
    closes the topic) and drops its mapping on the
    handle's node, closing it (operator 2026-10-03). Anyone in the side group may run it (2026-10-18);
    the group is archived on the
    account it was heard on. Posts nothing; silent outside a side group. Off in the
    reply_in_side_group group: there it does nothing.
  `,

  msg: `
    /msg — "/<handle> msg <chat> <text>" posts <text> as that being into another chat of the node
    (operator 2026-11-21; "Group/topic", name or slug, case- and accent-blind; a "quoted name" if it has
    spaces). The text goes out exactly as written: no persona stamp, no signature (2026-11-25), and is
    logged in that chat's transcript as the being's line. The operator's own typed line may reach any
    chat or topic; a person's (public_commands lists msg), and a being's own line, only a chat where the being
    already answers. Never a chatbox visitor or the being's own chat.
    <chat> is EXACT (operator 2026-12-19): a chat's name, slug, "Group/topic" or id, case- and accent-blind, with
    or without the surface qualifier (tg:, wa:, ...). One exact chat sends. Several, or none but similar names,
    send nothing and ask: "¿which chat? reply with the number, or no" and up to 9 numbered lines (name [slug]
    (surface)); a node owner's number (a reply or a reaction) sends the text, no drops it, ingest.ttl_ms expires
    it. A being's send and a signed-in connector's /msg are refused with the same list, each with the target to
    repeat. Only chats the sender may reach are listed. A heartbeat's to: and /agents=<slug> match loosely.

    DEFAULT true (on). false → /msg is refused ("off on this node"). Any other value leaves it on.

    EXAMPLE
      msg: false
  `,

  msg_approval: `
    msg_approval — whether a being's /msg waits for the operator's yes. A being's "/<handle> msg <chat> <text>", as an
    action in its reply or as its own signed line, is model-generated; with this on (the default) the node first asks in
    the chat the being wrote it in ("✋ <being> → <chat>: <text> — send it? reply yes / no", the same countdown as the
    ingest box's questions, ingest.ttl_ms). A node owner answers: a reply to the question, or a reaction on it. Yes
    sends the text as written (its own-line /media files from the being's own folder), no drops it, running out of time
    expires it. The operator's own typed "/<handle> msg" is never asked, except which chat when its <chat> names
    several: then a number answers, and the question does not repeat the text.

    DEFAULT true. false → a being's /msg is sent at once, no question. Any other value leaves the question on.

    EXAMPLE
      msg_approval: false
  `,

  reply_in_side_group: `
    The automatic side group (operator 2026-10-18). Set it on ONE conversation's OWN entry in
    config/conversations.yaml, or in config/config.yaml as the node's default (2026-11-02). On a side
    group's entry or in a folder config.yaml it does nothing. There is no trigger phrase.

    VALUE (the chat's own entry; it always wins):
      true / yes / on / 1 (any case)   → on; the group is titled "SI+<chat title>".
      false / no / off / 0 / ""        → off: replies in place.
      unset                            → the node default, below.
      any other text                   → on; that text (trimmed) is the group's title, as is.

    NODE DEFAULT (config.yaml; operator 2026-11-02: "as a default, agents should reply in an output
    channel, not in the same group"):
      true / yes / on / 1 → on for every GROUP chat on a Beeper surface whose entry leaves it unset,
                            titled "SI+<chat title>". Never a 1:1, Telegram (the bot's chats or
                            Beeper's), an http chatbox, a room or the shell, or a side group's or a
                            /split's own entry.
      anything else / unset → off (the DEFAULT): only the chats' own entries count.
    Read live. commands.sideGroupByDefault is the test, exported to list which chats would flip.

    On: no being replies in this chat, in any mode; every reply (its limbs and voice too) goes to the
    side group, unquoted. The node whose being is about to reply creates it when it holds none, on its
    primary account, inviting Rodz (the secondary) and every
    member of the chat it can see; no secondary → the members alone. An addressed reply makes it
    before the turn; any other (on/auto) only once the reply has something to post, so a silence
    makes nothing. It is an alias of the chat (same folder and thread, its own transcript),
    marked automatic: true. /send works in it; /end does nothing there. Once the group is gone the
    next reply opens a new one. A title may repeat: the group is known by its id. The other node links
    it from the opener and, when its own entry for the chat says nothing and its own default does not
    cover the chat, sets reply_in_side_group: on there too — so only the creating node needs
    configuring (2026-10-19). Both nodes making one at
    once is fine: two groups, each node links the other's, and each keeps replying in the first it
    holds (its own); a line in either reaches both, as an alias of the chat.

    ONE ACCUM (operator 2026-11-20: "E's accum should grow from original group and the side group; it's
    a same thread but replying in other group"): a turn woken in the chat or in its side group, in mode
    accum, is prompted with the lines of BOTH transcripts (transcript.md and transcript-SI+<name>.md)
    since the being's last turn, in time order, each under its own group's name. A /split is another
    thread and a /join room (made before 2026-10-25) keeps its own log: each reads only its own.

    ONE MESSAGE'S WORTH, /side (operator 2026-11-20) — "/<handle> side <prompt>" ("it is not another thread, it's the same thread, it
    just replies in another channel"): the per-message form of reply_in_side_group. <prompt> runs as one
    ordinary turn of the chat's being, in the chat's own thread (same context and session), and that one
    reply goes to the chat's SI+ side group, made as reply_in_side_group makes it when the chat has none
    (same title rule, creator account and members; an alias of the chat). The chat keeps its setting: later
    lines reply in place unless reply_in_side_group is on. It gets ONE line naming the group. The prompt line is
    on the chat's own transcript as typed; the reply is recorded as reply_in_side_group records it.
    Same gates as a normal turn by that sender (reply mode, allowed_users); public by default (public_commands).
    Refused, with the reason: no prompt (usage), a 1:1, a side group, a /split, Telegram (use /split), a side
    group that cannot be made. An alias is a commands_alias.yaml line, e.g. q: /e side.
  `,

  aliases: `
    Display-name overrides for the /status member counters:
      { <sender-id>: <alias> }

    Any id form (phone, WhatsApp jid, Beeper id) seen in a chat's stats file
    (state/stats/<surface>/<chatId>.yaml) members: block maps to a stable label.

    Read at display time in src/spine/commands.mjs (the /status member line)
    only; never persisted into the stats file.

    Edit + /restart to apply (no hot-reload).
  `,

  compaction: `
    Auto-compaction of a conversation's warm session (src/spine/compaction.mjs;
    operator 2026-06-30): after a cooling period following the bot's last reply,
    if the session has grown past the configured ratio of the model window,
    native /compact it IN PLACE so warm turns + the first --resume after a
    restart stay fast (the full record lives in transcript.md, nothing lost).
    TWO triggers since 2026-09-14: that cooling wait, and critical_ratio —
    a session already near the window is compacted immediately, because the
    cooling timer re-arms on every turn and a busy conversation would otherwise
    never reach quiet.

    EVERY KEY works at all three tiers, resolved most specific first: the
    conversation's own compaction: block (conversations.yaml), then
    agents.<being>.conversation_defaults.compaction, then this node block.
    An unusable value at a tier falls through to the next tier, then the default.

    SIZES (ratio, critical_ratio, warn_gap) read as a share of the window or as
    tokens: 0.2 or "20%" is a share; "100k", "1.5m" or an integer above 1 such as
    100000 is tokens, converted by the conversation's resolved window (its model's,
    or context_window). Booleans, zero, negatives and garbage are rejected; so are
    tokens at or above the window (they could never fire). warn_gap alone accepts 0.
    DURATIONS (cooling, alert_before): "3h", "90m", "30s", "1h30m", or a bare
    number of ms.

    KEYS:
      enabled
        DEFAULT: on; false disables.
      ratio
        DEFAULT: 0.20 — compact once the session passes this share of the
        context window (a size, see above; "400k" on a 1M window = 0.4). This is the COMPACT threshold; warn_gap below sets a
        second, lower WARN threshold a few % under it.
      warn_gap
        DEFAULT: 0.03 (operator 2026-10-08). The WARN threshold sits this fraction
        of the window BELOW ratio: warn_threshold = (ratio - warn_gap) of the
        window, clamped at >= 0. At the warn threshold the being writes its handoff
        and the log channel gets the pre-compaction notice (compaction_warn_notice,
        a top-level key), ONCE per thread; at ratio the actual /compact runs. So the
        operator is warned and the handoff exists ~warn_gap of the window before the
        context compacts. Per-being/room overridable, same place as ratio. A
        non-negative number (0 = warn coincides with compact, i.e. no early warning);
        booleans and negatives are rejected and fall back to the default.
      cooling
        DEFAULT: 2m — quiet period after the last reply before the size check
        runs. A duration ("3h", "90m", "30s", "1h30m", or ms). Wins over cooling_ms
        when both are set.
      cooling_ms
        The same in ms (120000 = the default), still read; cooling wins.
      alert_before
        DEFAULT: unset — no alert. A duration. When a cooling timer is armed, a
        second timer fires alert_before ahead of it and, if the session is then over
        the warn threshold (a compaction is due), the log channel gets
        compaction_alert_notice ("compaction in 10m"). A new turn cancels it and it
        re-arms with the cooling timer, so one alert per armed timer. Not posted on
        the critical_ratio no-wait path, and never when alert_before >= cooling.
        e.g. compaction: { ratio: 400k, critical_ratio: 800k, cooling: 3h, alert_before: 10m }
      notice
        DEFAULT: log. Where the pre-compaction warning, the alert_before alert and
        the "compacted" line are said: log = the log channel, chat = the
        conversation itself (for a pinned being, the group the turn came from, read
        from that group's own entry first). A thread shared by several chats (a pinned
        being) says it in the log AND in every chat where the being answers whose own
        entry says chat. Unknown values read as log. A chat that
        cannot be posted in (an app or mcp chat, a failed send) falls back to the log.
      idle_after
        DEFAULT: unset - off (migration 0061 sets 50m, with ratio and critical_ratio 0.80, on every node). A duration. A thread with no
        turn for this long gets the normal graceful compaction (handoff, /compact, re-feed),
        whatever its size or the ratio, so the next turn starts light (the prompt cache lives 1h).
        A new turn resets it; a thread with no turn since its last compaction is not compacted again.
      critical_ratio
        DEFAULT: unset — disabled, and the cooling wait is the only trigger.
        When set (a size), a session ALREADY past this (higher) share of the window is
        compacted with NO wait at all. The cooling timer is re-armed on every
        turn, so a conversation that never goes quiet never compacts — and
        overshooting is not "compacted late", it is LOST: brainpool's overflow
        backstop RESETS to a fresh session. The probe reads a bounded tail of
        the session jsonl (compact-being.mjs criticallyOver), because unlike the
        cooling check it runs after every turn.
      context_window
        Override the per-model window token count.
        DEFAULT: windowForModel(model) — haiku, sonnet and opus 1,000,000; any
        other model 200,000.
      handoff_prompt
        GRACEFUL COMPACTION, step ① (operator 2026-10-04; moved to the WARN threshold
        2026-10-08). An instruction given to the being on its OWN warm session at the
        WARN threshold (warn_gap below ratio), while it still holds its full pre-compact
        context, so it can write its working state to handoffs/{agent}.handoff.md in its
        conversation folder and resume from there after the /compact at ratio. It fires
        ONCE per thread, not on every loop tick between warn and compact. {agent} is
        replaced with the being's handle, {YYMMDD-HHMM} with the node-local time of the
        warn (stamped once: the welcome and the notice's {path} reuse it). The file the
        prompt names (its first *.md token, relative to the being's cwd) IS the handoff
        path the notice and the welcome point at. The handoff turn is
        NON-FATAL: a failed one logs a line and the compaction proceeds (losing a
        handoff never blocks the compact), and its output is not posted to chat.
        DEFAULT: unset — no handoff turn (today's behaviour). The reference text is:
        "You are about to be compacted. Write a concise handoff of your current
        working state - what you are doing, the key context, and your next steps -
        to handoffs/{agent}.handoff.md, so you can pick up seamlessly after
        compaction."
      welcome
        GRACEFUL COMPACTION, step ③ (operator 2026-10-04). Appended AFTER the re-fed
        identity on the FIRST post-compact turn (the identity re-feeds on compaction
        as it does at start/refresh/rethread), pointing the being at the handoff it
        wrote. {agent} is replaced with the being's handle, {YYMMDD-HHMM} with the
        stamp of the warn that wrote the handoff. It rides ONLY a
        compaction-triggered re-feed, never a plain /agents refresh.
        DEFAULT: unset — re-feed with no welcome (today's behaviour). The reference
        text is: "hi, you have just been compacted. please read your handoff at
        handoffs/{agent}.handoff.md and continue where you left off."
      compact_after_handoff
        DEFAULT: true (operator 2026-10-17). When the handoff turn succeeds (it ran and
        replied with text) and the conversation is idle — no turn in flight or queued
        on its warm session, no live background task — the /compact (and then the
        welcome) runs right away instead of waiting for ratio. With work pending, it
        compacts at the next quiet tick past the warn threshold. A failed or empty
        handoff turn waits for ratio. false = compact only at ratio. critical_ratio is
        unaffected.
  `,

  compaction_alert_notice: `
    The PRE-COMPACTION alert posted to the log channel (same path and "node · chat"
    signature as compaction_warn_notice) compaction.alert_before ahead of the
    cooling timer firing, when a compaction is due. Example line:
    "🗜️ HQ · ana in Team: compaction in 10m".

    PLACEHOLDERS:
      {agent}    the being's handle
      {chat}     the conversation's name
      {in}       time left, e.g. 10m
      {percent}  current fullness = round(tokens / window * 100)

    DEFAULT: unset — "compaction in {in}". A blank string SKIPS the alert.
  `,

  compaction_warn_notice: `
    The PRE-COMPACTION notice posted to the log channel (log_to_group; admin_channel
    when that is unset - operator An, 2026-11-20: "please put eGPT Logs in its
    channel, so eGPT Admin stays clean") at the WARN threshold
    (compaction.warn_gap below compaction.ratio), operator 2026-10-08 — the PRIMARY
    compaction notice now, said a few % before the context compacts so the operator
    is warned AND the handoff already exists. The node still prefixes its own
    "node · chat" line (src/spine/compaction.mjs warnNotice), as it does for the
    post-hoc "compacted" confirmation.

    PLACEHOLDERS (resolved like {agent} already is elsewhere):
      {agent}    the being's handle (first segment of the warm key)
      {percent}  current fullness = round(tokens / window * 100)
      {path}     the handoff file the being writes — the file compaction.handoff_prompt
                 names, resolved and joined to the being's cwd, so the operator can open
                 it (handoffs/{agent}.handoff.md when the prompt names none)

    DEFAULT: unset — the operator's reference wording is used:
    "the conversation is at {percent}%, handoff being written, compaction next. you
    can read the handoff here: {path}". A blank/whitespace string SKIPS the notice
    (same degrade as handoff_prompt / welcome); neither log_to_group nor admin_channel set also skips it.
  `,
};
