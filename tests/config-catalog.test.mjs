// config-catalog.test.mjs — config/config-catalog.mjs, the options GET/PUT /app/config offers: every top-level key of
// CONFIG_SCHEMA is catalogued or listed as not yet, and each default is what the code applies.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { CONFIG_SCHEMA } from '../config/config-schema.mjs';
import { OPTIONS, GROUPS, NO_CONTROL, LISTS } from '../config/config-catalog.mjs';
import { parseTranscriptionConfig } from '../src/transcription-service.mjs';
import { POSTS_BACK_DELAY_MS } from '../src/incoming-media.mjs';
import { LIVENESS_EVERY_MS, LIVENESS_BACKGROUND_EVERY_MS, LIVENESS_BACKGROUND_CHANGE_MS } from '../src/spine/liveness.mjs';
import { LAG_DEFAULTS } from '../src/spine/lag-probe.mjs';
import { THINKING_FRAMES, THINKING_FRAME_MS } from '../src/spine/turns.mjs';
import { AUTO_MODES, DEFAULT_AUTO_MODE } from '../src/auto-mode.mjs';
import { STOP_PHRASE } from '../src/stop-guard.mjs';
import { DEFAULT_RATIO } from '../src/tools/compact-being.mjs';
import { egptMethod } from '../src/tools/egpt-update.mjs';
import { askTtlMs } from '../src/spine/ingest.mjs';
import { TRANSCRIPTOR_DEFAULT_PORT } from '../src/tools/transcriptor.mjs';
import { SYNTHESIZER_DEFAULT_PORT } from '../src/tools/synthesizer.mjs';
import { SUBAGENT_MODELS, DEFAULT_SUBAGENT_MODEL } from '../src/background-agents.mjs';
import { logLine } from '../src/tools/template.mjs';
import { HTTP_DEFAULTS } from '../src/bridges/http.mjs';
import { SHELL_WS_PORT } from '../src/bridges/shell-port.mjs';
import { INGEST_ASK } from '../src/spine/ingest.mjs';
import { MIN_DISK_FREE } from '../src/tools/syncthing.mjs';
import { PASS_MS } from '../src/spine/knowledge.mjs';
import { DETERMINISTIC_MODEL, DETERMINISTIC_EFFORT } from '../src/conversations-state.mjs';
import { DEFAULT_ALLOW_NEW_INPUT } from '../src/spine/brainpool.mjs';
import { SPLIT_PLACEHOLDER_DEFAULT, SPLIT_OPENER_DEFAULT, GROUP_TITLE_DEFAULT, SIDE_GROUP_PREFIX, SEND_ORIGIN_TEMPLATE_DEFAULT, SEND_ORIGIN_DEFAULT, SEND_POST_BACK_FROM_DEFAULT } from '../src/spine/commands.mjs';

const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const option = (path) => OPTIONS.find((o) => o.path === path);

// path → how the code says its default: a value taken from the code, or [file, the code's own words for it].
const boot = 'src/spine/boot.mjs', gating = 'src/spine/gating.mjs', compaction = 'src/spine/compaction.mjs', commands = 'src/spine/commands.mjs';
const synth = 'src/spine/synthesizer-worker.mjs', worker = 'src/spine/transcriptor-worker.mjs', synthesis = 'src/spine/synthesis.mjs';
const whisper = 'src/tools/whisper-server.mjs', brainpool = 'src/spine/brainpool.mjs', wake = 'setup/register-wake-duty-task.ps1', dirSync = 'docker/scripts/dir-sync';
const door = 'src/tools/front-door.mjs', http = 'src/bridges/http.mjs', ayde = 'src/bridges/http-ayde.mjs', book = 'src/spine/book.mjs', email = 'src/spine/email.mjs';
const tx = 'src/spine/transcription.mjs', cli = 'src/tools/transcribe.mjs', lag = LAG_DEFAULTS;
const CODE = {
  'transcription_service.enabled': () => parseTranscriptionConfig({}).enabled,
  'transcription_service.posts_back': () => parseTranscriptionConfig({}).postsBack,
  'transcription_service.listening_reaction': () => parseTranscriptionConfig({}).listeningReaction,
  'transcription_service.posts_back_delay_ms': () => POSTS_BACK_DELAY_MS,
  'transcription_service.use_config': [tx, 'txSvc?.[txSvc?.use_config] ?? {}'],
  'transcription_service.echo.timeout_ms': [boot, ': Number.isFinite(cfg.echo_timeout_ms) ? cfg.echo_timeout_ms : 20_000;'],
  'transcription_service.echo.peer_priority': [boot, ': [nodeName]'],
  echo: [boot, 'cfg.echo !== false'],
  echo_max_age_ms: [boot, 'cfg.echo_max_age_ms : 3_600_000;'],
  echo_coverage_similarity: [boot, 'cfg.echo_coverage_similarity : 0.6;'],
  transcription_open: [boot, "cfg.transcription_open ?? ''"],
  transcription_close: [boot, "cfg.transcription_close ?? ''"],
  'transcription.cli.command': [cli, "cfg.command || 'whisper-cli'"],
  'transcription.cli.model_path': [cli, 'const model = cfg.model_path;'],
  'transcription.cli.language': [cli, 'language: cfg.language,'],
  'transcription.cli.ffmpeg_command': [cli, "cfg.ffmpeg_command || 'ffmpeg'"],
  'transcription.server.token': [worker, 'cfg?.transcription?.server?.token'],
  'transcriptor.enabled': [worker, 'if (!tcfg?.enabled)'],
  'transcriptor.port': () => TRANSCRIPTOR_DEFAULT_PORT,
  'transcriptor.bind': [worker, "tcfg.bind || '127.0.0.1'"],
  'voice_service.use_config': [synthesis, 'vsCfg?.[vsCfg?.use_config] ?? {}'],
  'synthesizer.enabled': [synth, 'if (!scfg?.enabled) return;'],
  'synthesizer.engine': [synth, "scfg.engine ?? 'piper'"],
  'synthesizer.kokoro.voice': [synth, "kcfg.voice ?? 'ef_dora'"],
  'synthesizer.kokoro.lang': [synth, "kcfg.lang ?? 'es'"],
  'synthesizer.ffmpeg_command': [synth, "cfg?.synthesizer?.ffmpeg_command ?? 'ffmpeg'"],
  'synthesizer.port': () => SYNTHESIZER_DEFAULT_PORT,
  'synthesizer.bind': [synth, "scfg.bind || '127.0.0.1'"],
  'synthesizer.server.token': [synth, 'cfg?.synthesizer?.server?.token'],
  'dispatch.thinking_train': ['src/spine/turn-signal.mjs', "train === 'bubble'"],
  'dispatch.thinking_frames': () => THINKING_FRAMES,
  'dispatch.thinking_frame_ms': () => THINKING_FRAME_MS,
  'dispatch.silence_ack': [boot, "getConfig()?.dispatch?.silence_ack ?? '👍'"],
  'dispatch.bot_quiet': [gating, 'c.dispatch?.bot_quiet !== false'],
  'dispatch.auto_default_mode': () => DEFAULT_AUTO_MODE,
  'dispatch.auto_paused': [gating, '!!(c.dispatch?.auto_paused ?? c.whatsapp?.auto_e_paused)'],
  'dispatch.address_without_at': [boot, 'cfg.dispatch?.address_without_at !== false'],
  'dispatch.react_without_mouth': ['src/spine/sender.mjs', "(peerMouth.reactWithoutMouth?.() ?? 'ear') === 'ear'"],
  'dispatch.own_reaction_ttl_ms': ['src/bridges/own-placements.mjs', 'const TTL_MS = 60_000;'],
  'dispatch.own_reaction_cap': ['src/bridges/own-placements.mjs', 'const CAP = 500;'],
  reply_in_side_group: [commands, 'replyInSideGroupOf(config?.reply_in_side_group) === true'],
  public_commands: [commands, "const PUBLIC_COMMANDS_DEFAULT = ['split', 'send', 'end', 'side', 'secret'];"],
  log_to_group: [boot, 'log_to_group'],
  admin_channel: [boot, 'admin_channel'],
  advice_channel: ['src/spine/advice.mjs', "c == null ? '' : String(c).trim(); return s || null;"],
  default_network: [boot, "String(getConfig()?.default_network ?? '').trim()"],
  'config_chat.network_order': [boot, "['telegram', 'whatsapp', 'telegram-bot']"],
  'config_chat.exact': [boot, 'chatCfg.exact !== false'],
  language: () => 'en_US',
  'compaction.enabled': [compaction, '(o?.enabled ?? cfg().enabled) !== false'],
  'compaction.ratio': () => DEFAULT_RATIO,
  'compaction.critical_ratio': [compaction, 'parseSize(cfg().critical_ratio, window)'],
  'compaction.warn_gap': [compaction, 'const DEFAULT_WARN_GAP = 0.03;'],
  'compaction.cooling': [compaction, 'const DEFAULT_COOLING_MS = 120_000;'],
  'compaction.idle_after': [compaction, 'parseDuration(cfg().idle_after)'],
  'compaction.alert_before': [compaction, 'parseDuration(cfg().alert_before)'],
  'compaction.notice': [compaction, "if (raw === undefined || raw === 'log') return 'log';"],
  'compaction.compact_after_handoff': [compaction, 'cfg().compact_after_handoff === false'],
  'compaction.handoff_prompt': [compaction, 'resolveTpl(cfg().handoff_prompt, agent, stamp)'],
  'compaction.welcome': [compaction, 'resolveTpl(cfg().welcome, agent, warn.stamp)'],
  'compaction.context_window': ['src/tools/compact-being.mjs', 'Number(config?.compaction?.context_window) || windowForModel(model)'],
  compaction_warn_notice: [compaction, `const DEFAULT_WARN_NOTICE = '${option('compaction_warn_notice').default}';`],
  compaction_alert_notice: [compaction, `const DEFAULT_ALERT_NOTICE = '${option('compaction_alert_notice').default}';`],
  node_name: [boot, "String(cfg.node_name ?? '').trim()"],
  node_alias: ['src/spine/mesh.mjs', 'Array.isArray(cfg().node_alias) ? cfg().node_alias : []'],
  user_name: [boot, 'cfg.whatsapp?.user_name ?? cfg.user_name ?? null'],
  default_time_zone: [boot, 'cfg.default_time_zone'],
  node_role: [boot, 'getConfig()?.node_role'],
  peer_nodes: [boot, 'Array.isArray(cfg.peer_nodes) ? cfg.peer_nodes : []'],
  timelines_enabled: ['src/spine/timelines.mjs', 'cfg?.timelines_enabled === true'],
  'limbs.beeper.chat_map': [boot, 'enabled: beeperBlock?.chat_map === true'],
  radio_quick_reply_string: [commands, "const RADIO_QUICK_REPLY_DEFAULT = 'rs';"],
  'auto_update.egpt': () => egptMethod({}).method,
  'auto_update.ask_on_boot': ['src/tools/egpt-update.mjs', 'auto_update?.ask_on_boot ?? true'],
  auto_restart_on_config_change: [boot, 'next.auto_restart_on_config_change === true'],
  turn_timeout_ms: [boot, 'cfg.turn_timeout_ms : 0;'],
  'liveness.every_ms': () => LIVENESS_EVERY_MS,
  'liveness.background_every_ms': () => LIVENESS_BACKGROUND_EVERY_MS,
  'liveness.background_change_ms': () => LIVENESS_BACKGROUND_CHANGE_MS,
  'lag_probe.threshold_ms': () => lag.threshold_ms,
  'lag_probe.every_ms': () => lag.every_ms,
  stop_phrase: () => STOP_PHRASE,
  'loop_guard.inbound.turns': [boot, 'loopGuard.inbound.turns : 6,'],
  'loop_guard.inbound.window': [boot, 'loopGuard.inbound.window : 2,'],
  ...Object.fromEntries(OPTIONS.filter((o) => o.path.startsWith('loop_guard.outbound.')).map((o) => {
    const k = o.path.split('.').pop();
    return [o.path, [boot, `sends.${k} : ${String(o.default).replace(/(\d)(?=(\d{3})+$)/, '$1_')},`]];
  })),
  'media_flood.count': [boot, 'cfg.media_flood.count : 5,'],
  'media_flood.window_ms': [boot, 'cfg.media_flood.window_ms : 20_000,'],
  'media_flood.cooldown_ms': [boot, 'cfg.media_flood.cooldown_ms : 600_000,'],
  'media_flood.never_ban': [boot, 'cfg.media_flood.never_ban : [],'],
  'warm.idle_ttl_ms': [boot, 'parseIdleTtl(cfg.warm?.idle_ttl_ms) ?? -1'],
  'warm.max': [boot, 'cfg.warm?.max ?? Infinity'],
  'background_agents.model': () => DEFAULT_SUBAGENT_MODEL,
  'background_agents.effort': ['src/background-agents.mjs', 'export const DEFAULT_SUBAGENT_MODEL'],   // no effort of its own: unset = the CLI's
  'ingest.ttl_ms': () => askTtlMs({}),
  sandbox_oauth_token: ['src/spine/brainpool.mjs', "config?.sandbox_oauth_token ?? ''"],
  'transcription.cli.audio_ctx': [cli, "audio_ctx === 'auto'"],
  'transcription.cli.anti_repetition': [cli, 'anti_repetition !== false'],
  'transcription.cli.extra_args': [cli, 'Array.isArray(extra_args)'],
  'transcriptor.server.enabled': [worker, 'if (scfg?.enabled)'],
  'transcriptor.server.command': [worker, 'command: scfg.command,'],
  'transcriptor.server.model': [worker, 'scfg.model ?? audioCfg.model_path'],
  'transcriptor.server.host': [worker, "scfg.host || '127.0.0.1'"],
  'transcriptor.server.port': [whisper, 'port = 8089,'],
  'transcriptor.server.language': [worker, 'scfg.language ?? audioCfg.language'],
  'transcriptor.server.extra_args': [worker, 'Array.isArray(scfg.extra_args) ? scfg.extra_args : []'],
  'transcriptor.server.anti_repetition': [worker, 'scfg.anti_repetition !== false'],
  'synthesizer.kokoro.python': [synth, 'kcfg.python ?? pythonPath'],
  'synthesizer.kokoro.dir': [synth, "kcfg.dir ?? join(radioPiper, 'kokoro')"],
  'dispatch.stranger_agent': ['src/spine/router.mjs', 'const map = config?.dispatch?.stranger_agent;'],
  'warm.idle_ttl': [brainpool, 'parseIdleTtl(w.idle_ttl)'],
  'warm.keep': [brainpool, 'w.keep === true'],
  ...Object.fromEntries(['chatbox', 'conversation', 'sibling', 'resident', 'system'].map((k) => [`warm.idle_ttl_by_class.${k}`, [boot, 'const raw = cfg?.warm?.idle_ttl_by_class ?? {};']])),
  'ingest.show': [boot, 'cfg.ingest?.show !== false'],
  'ingest.ask': () => INGEST_ASK,
  'ingest.auto': [boot, 'cfg.ingest?.auto === true'],
  bridge_signature_open: [boot, "cfg.bridge_signature_open ?? ''"],
  bridge_signature_close: [boot, "cfg.bridge_signature_close ?? ''"],
  agent_signature_open: [boot, "cfg.agent_signature_open ?? ''"],
  agent_signature_close: [boot, "cfg.agent_signature_close ?? ''"],
  group_title: () => GROUP_TITLE_DEFAULT,
  group_title_prefix: () => SIDE_GROUP_PREFIX,
  'split.placeholder': () => SPLIT_PLACEHOLDER_DEFAULT,
  'split.opener': () => SPLIT_OPENER_DEFAULT,
  'send.post_back_from': () => SEND_POST_BACK_FROM_DEFAULT,
  'send.origin': () => SEND_ORIGIN_DEFAULT,
  'send.origin_template': () => SEND_ORIGIN_TEMPLATE_DEFAULT,
  msg: [commands, "if (cfg().msg === false) return refuse("],
  msg_approval: [boot, 'getConfig()?.msg_approval === false'],
  aliases: [commands, 'const aliases = cfg().aliases ?? {};'],
  'sync.enabled': ['src/room-core.mjs', 'if (s?.enabled !== true)'],
  'sync.nodes': ['src/room-core.mjs', 'const raw = cfg?.sync?.nodes;'],
  'sync.addresses': ['src/room-core.mjs', 'const a = cfg?.sync?.addresses;'],
  'sync.chats': [boot, 'sharedChats(cfg.sync?.chats)'],
  'sync.knowledge': [boot, 'cfg.sync?.knowledge !== false'],
  'sync.notes': [boot, 'cfg.sync?.notes !== false'],
  'sync.addressed': [boot, 'cfg.sync?.addressed === true'],
  'sync.content': [boot, "cfg.sync?.content ?? 'all'"],
  'sync.min_disk_free_gb': () => MIN_DISK_FREE.value,
  'sync.knowledge_interval_min': () => PASS_MS / 60_000,
  'sync.knowledge_max_file_mb': ['src/spine/knowledge.mjs', 'const MAX_FILE = 1024 * 1024;'],
  'dir_sync.enabled': [dirSync, "d.get('enabled', False)"],
  'dir_sync.fallback_timer.enabled': [dirSync, "t.get('enabled', False)"],
  'dir_sync.fallback_timer.minutes': [dirSync, "t.get('minutes', 30)"],
  'dir_sync.exec': [dirSync, "d.get('exec', '')"],
  'dir_sync.path_map.from': [dirSync, "m.get('from', '')"],
  'dir_sync.path_map.to': [dirSync, "m.get('to', '')"],
  'wake_up.enabled': [wake, '$enabled = $true'],
  'wake_up.frequency_minutes': [wake, '$freq    = 30'],
  'ear_probe.every': [boot, "parseFrequency(earCfg.every) ?? 30 * 60_000"],
  'ear_probe.timeout': [boot, 'parseFrequency(earCfg.timeout) ?? 45_000'],
  'ear_probe.telegram.token': [boot, 'earTg.token && earTg.chat_id != null'],
  'ear_probe.telegram.chat_id': [boot, 'chatId: earTg.chat_id'],
  'chrome.bin': [commands, 'c?.chrome?.bin || null'],
  'chrome.profile_dir': [commands, 'c?.chrome?.profile_dir || CHROME_BRAIN_PROFILE'],
  'chrome.idle_minutes': [boot, 'return v == null ? 30 :'],
  'chrome.close_idle_minutes': [commands, 'Number(cfg()?.chrome?.close_idle_minutes) || 0'],
  'chrome.launch_estimate_mb': [commands, 'const CHROME_LAUNCH_ESTIMATE_MB = 500;'],
  'chrome.memory_margin_mb': [commands, 'const CHROME_MEMORY_MARGIN_MB = 1024;'],
  radio_blocked_senders: [boot, 'Array.isArray(cfg.radio_blocked_senders) ? cfg.radio_blocked_senders : []'],
  // ── accounts, people, app and web, schedules, services ──
  echo_priority: [boot, 'cfg.echo_priority'],
  echo_timeout_ms: [boot, 'cfg.echo_timeout_ms : 20_000;'],
  'compaction.cooling_ms': [compaction, 'cooling_ms'],
  'limbs.beeper.use': [boot, 'beeperBlock?.use != null'],
  ...Object.fromEntries(['windows', 'linux', 'mac'].map((os) => [`limbs.beeper.auto_update.${os}.method`, ['src/tools/beeper-update.mjs', 'auto_update?.[os]?.method']])),
  'beeper.use': ['src/tools/config-io.mjs', "['beeper']"],
  beeper_token: [boot, 'cfg.beeper_token'],
  ...Object.fromEntries(['telegram', 'signal', 'whatsapp'].flatMap((s) => [
    [`${s}.chat_id`, ['src/spine/router.mjs', 'block.chat_id != null']],
    [`${s}.allowed_users`, ['src/spine/router.mjs', 'isMap(config?.[s]) ? config[s]']],
  ])),
  'whatsapp.user_name': [boot, 'cfg.whatsapp?.user_name'],
  'whatsapp.beeper_token': ['src/bridges/beeper.mjs', 'cfg?.whatsapp?.beeper_token'],
  'whatsapp.auto_e_default': [gating, 'auto_e_default'],
  'whatsapp.auto_e_paused': [gating, 'c.whatsapp?.auto_e_paused'],
  'whatsapp.media.download': ['src/bridges/beeper.mjs', "media.download ?? 'all'"],
  'whatsapp.media.audio_transcribe.command': [tx, 'cfg.whatsapp?.media?.audio_transcribe'],
  'whatsapp.media.audio_transcribe.model_path': [worker, 'cfg?.whatsapp?.media?.audio_transcribe'],
  'conversation_defaults.allowed_users': ['src/spine/router.mjs', 'conversation_defaults?.allowed_users'],
  allowed_paths: [brainpool, 'pathMap(config?.allowed_paths)'],
  privileged_browser: ['src/spine/being-link.mjs', 'privileged_browser === true'],
  'agents_list.every_ms': [commands, 'msOr(o.every_ms, 60_000)'],
  'agents_list.ban_after': [commands, 'o.ban_after ?? 5'],
  'agents_list.ban_window_ms': [commands, 'msOr(o.ban_window_ms, 600_000)'],
  'limbs.app.port': [boot, 'Number.isInteger(appBlock.port)'],
  'limbs.app.bind': ['src/tools/front-door.mjs', '127.0.0.1'],
  'limbs.app.public_url': [door, 'if (app?.public_url) return app.public_url;'],
  'limbs.app.operator_name': ['src/bridges/app.mjs', "const OPERATOR = 'operator';"],
  'limbs.app.operator_emoji': [boot, "String(getConfig().limbs?.app?.operator_emoji ?? '').trim() || null"],
  'limbs.app.apk_dir': [boot, 'appBlock.apk_dir'],
  'limbs.app.phone.beings': [boot, 'limbs?.app?.phone?.beings'],
  'limbs.app.phone.control': [boot, 'limbs?.app?.phone?.control'],
  'limbs.app.links.details': [boot, 'appBlock.links?.details === true'],
  'limbs.app.rate.messages': ['src/bridges/app.mjs', 'rate?.messages'],
  'limbs.app.rate.minutes': ['src/bridges/app.mjs', 'rate?.minutes'],
  'limbs.app.rate.turns_per_identity_per_hour': ['src/bridges/app.mjs', 'rate?.turns_per_identity_per_hour'],
  'limbs.app.front_door.caddy.domain': [door, 'c.domain'],
  'limbs.app.front_door.caddy.port': [door, 'c.port ?? 443'],
  'limbs.app.front_door.caddy.email': [door, 'c.email ?? null'],
  'limbs.app.front_door.caddy.bin': [door, 'c.bin ?? null'],
  'limbs.app.front_door.caddy.download_domain': [door, 'c.download_domain'],
  'limbs.app.front_door.caddy.dns.route53.hosted_zone_id': [door, 'dns.route53?.hosted_zone_id'],
  'limbs.http.port': [boot, 'Number.isInteger(block.port)'],
  'limbs.http.bind': [http, '127.0.0.1'],
  'limbs.http.path': () => HTTP_DEFAULTS.path,
  'limbs.http.trust_proxy': [boot, 'block.trust_proxy === true'],
  'limbs.http.public_url': ['src/bridges/http-secrets.mjs', 'limbs.http.public_url'],
  'limbs.http.chatboxes': [http, 'limbs?.http?.chatboxes'],
  'limbs.http.ui': [http, 'http?.ui'],
  'limbs.http.ayde.on': [ayde, 'limbs.http.ayde'],
  'limbs.http.ayde.path': [http, "'/ayde'"],
  'limbs.http.ayde.public_max_level': [http, 'public_max_level'],
  'limbs.http.ayde.scope': [ayde, 'limbs.http.ayde.scope'],
  'shell.token': ['src/shell/auth.mjs', 'cfg?.shell?.token'],
  'shell.port': () => SHELL_WS_PORT,
  'shell.being_native_websocket': [boot, 'cfg.shell?.being_native_websocket !== false'],
  'peer_spine.console_port': ['src/shell/peer-mouth.mjs', 'p.console_port'],
  'peer_spine.console_token': ['src/shell/peer-mouth.mjs', 'p.console_token'],
  'peer_spine.accounts': ['src/shell/peer-mouth.mjs', 'p.accounts'],
  'mesh.timeout_ms': ['src/spine/mesh.mjs', 'cfg().mesh?.timeout_ms ?? 60_000'],
  'brains.identity': [brainpool, "'../../e_identity.md'"],
  outbox_targets: ['src/room-outbox.mjs', 'config?.outbox_targets'],
  'rclone.bin': ['src/room-outbox.mjs', 'config?.rclone?.bin'],
  'rclone.config': ['src/room-outbox.mjs', 'config?.rclone?.config'],
  global_read_paths: [brainpool, 'global_read_paths'],
  'book.ics_url': [book, 'c.ics_url'],
  'book.calendar_email': [book, 'c.calendar_email'],
  'book.timezone': [book, "const DEFAULT_TZ = 'America/Caracas';"],
  'book.duration_minutes': [book, 'const DEFAULT_MINUTES = 30;'],
  ...Object.fromEntries(['days', 'start', 'end'].map((k) => [`book.working_hours.${k}`, [book, "const DEFAULT_HOURS = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '17:00' };"]])),
  'email.from': [email, 'c.from'],
  'email.to': [email, 'c.to'],
  'email.subject_prefix': [email, "'[eGPT]'"],
  'email.region': [email, "c.region || 'us-east-1'"],
  'email.aws_access_key_id': [email, 'c.aws_access_key_id'],
  'email.aws_secret_access_key': [email, 'c.aws_secret_access_key'],
  'email.credentials_file': [email, 'c.credentials_file'],
  'login.chrome_profile_path': [commands, 'c?.login?.chrome_profile_path'],
  'login.otp_sources': ['src/spine/login.mjs', "otp_sources: ['gmail', 'google_voice'],"],
  'login.captcha_channel': ['src/spine/login.mjs', "captcha_channel: 'admin_channel',"],
};

describe('the catalogue', () => {
  it('every top-level key of CONFIG_SCHEMA has a control (an option or a list) or a reason it has none', () => {
    const controlled = new Set([...OPTIONS.map((o) => o.path.split('.')[0]), ...LISTS.map((l) => l.path[0]).filter(Boolean)]);
    const keys = Object.keys(CONFIG_SCHEMA);
    expect(keys.filter((k) => !controlled.has(k) && !(k in NO_CONTROL))).toEqual([]);
    expect(keys.filter((k) => controlled.has(k) && k in NO_CONTROL)).toEqual([]);
    expect([...controlled, ...Object.keys(NO_CONTROL)].filter((k) => !keys.includes(k))).toEqual([]);
    for (const [k, why] of Object.entries(NO_CONTROL)) expect(why.trim(), k).toBeTruthy();
    expect(Object.keys(NO_CONTROL).length).toBeLessThanOrEqual(15);   // a short list of exceptions
  });

  it('each option: one path, a known group and type, a label and a help in both languages, a default among its choices', () => {
    expect(new Set(OPTIONS.map((o) => o.path)).size).toBe(OPTIONS.length);
    for (const o of OPTIONS) {
      expect(GROUPS.map((g) => g.id), o.path).toContain(o.group);
      expect(['switch', 'choice', 'number', 'text', 'list', 'size', 'duration', 'ttl', 'timezone', 'frequency', 'pairs', 'mounts'], o.path).toContain(o.type);
      for (const x of [o.label.en, o.label.es, o.help.en, o.help.es]) expect(x?.trim(), o.path).toBeTruthy();
      if (Array.isArray(o.choices) && o.default != null) expect(o.choices, o.path).toContain(o.default);
    }
    expect(option('dispatch.auto_default_mode').choices).toEqual(AUTO_MODES);
    expect(option('background_agents.model').choices).toEqual([...SUBAGENT_MODELS, 'inherit']);
    expect(option('language').choices.map((l) => `${l}.yaml`).sort()).toEqual(readdirSync(new URL('../config/locales/', import.meta.url)).sort());
  });

  it('named maps: every field has both languages, a known type and group; a default of the engines and agents agrees with the code', () => {
    const types = ['switch', 'choice', 'number', 'text', 'list', 'picks', 'pairs'];
    const [transcription, voice, agents] = LISTS;
    const within = (l) => [...l.fields, ...(l.kids ?? []).flatMap(within)];
    const fields = [...LISTS.flatMap(within), ...LISTS.flatMap((l) => Object.values(l.engines?.types ?? {}).flat())];
    for (const l of LISTS) expect(GROUPS.map((g) => g.id)).toContain(l.group);
    for (const f of fields) {
      expect(types, f.path).toContain(f.type);
      for (const x of [f.label.en, f.label.es, f.help.en, f.help.es]) expect(x?.trim(), f.path).toBeTruthy();
      expect(/token|key|secret|password|^account$|^allowed_users$/i.test(f.path.split('.').pop()) && !f.secret && !f.personal, f.path).toBe(false);
    }
    const pipeline = 'src/transcription-pipeline.mjs', ecs = 'src/tools/whisper-ecs.mjs', say = 'src/synthesis-pipeline.mjs';
    const says = (file, words) => expect(source(file).includes(words), `${file} no longer says ${words}`).toBe(true);
    const defaults = (list) => Object.fromEntries(list.filter((f) => f.default != null).map((f) => [f.path, f.default]));
    const engines = transcription.engines.types;
    expect(defaults(engines['whisper-server-remote'])).toEqual({ connect_timeout_ms: 3000, timeout_ms: 120000, cooldown_ms: 30000 });
    says(pipeline, 'eng.connect_timeout_ms ?? 3000'); says(pipeline, 'eng.timeout_ms ?? 120_000'); says(pipeline, 'eng.cooldown_ms ?? 30_000');
    expect(defaults(engines['whisper-server-local'])).toEqual({ host: '127.0.0.1', port: 8089, anti_repetition: true, timeout_ms: 120000 });
    says('src/tools/whisper-server.mjs', "host = '127.0.0.1',"); says('src/tools/whisper-server.mjs', 'port = 8089,'); says(pipeline, 'eng.anti_repetition !== false');
    expect(defaults(engines['whisper-server-ecs'])).toEqual({ port: 8089, wake_timeout_ms: 240000, idle_stop_ms: 1200000, cooldown_ms: 600000, poll_ms: 5000, connect_timeout_ms: 3000, timeout_ms: 120000 });
    for (const w of ['eng.port ?? 8089', 'eng.wake_timeout_ms ?? 240_000', 'eng.idle_stop_ms ?? 1_200_000', 'eng.poll_ms ?? 5_000', 'eng.connect_timeout_ms ?? 3_000', 'eng.cooldown_ms ?? 600_000']) says(ecs, w);
    expect(defaults(engines.synced)).toEqual({ wait_s: 120, poll_ms: 2000, ask: false, keep_h: 168 });
    says(pipeline, 'eng.wait_s ?? 120'); says(pipeline, 'eng.poll_ms ?? 2000'); says(pipeline, 'eng.ask === true'); says(pipeline, 'eng.keep_h ?? 168');
    expect(defaults(engines['whisper-cli'])).toEqual({ command: 'whisper-cli', ffmpeg_command: 'ffmpeg', anti_repetition: true });
    expect(defaults(voice.engines.types['piper-server-remote'])).toEqual({ connect_timeout_ms: 3000, timeout_ms: 20000, cooldown_ms: 30000 });
    says(say, 'eng.connect_timeout_ms ?? 3000'); says(say, 'eng.timeout_ms ?? 20_000'); says(say, 'eng.cooldown_ms ?? 30_000');
    expect(Object.keys(engines).filter((type) => !source(pipeline).includes(`eng.type === '${type}'`))).toEqual([]);
    expect(defaults(agents.fields)).toEqual({
      body_emoji: '🐶', 'configuration.model': DETERMINISTIC_MODEL, 'configuration.effort': DETERMINISTIC_EFFORT, heartbeats: true,
      'conversation_defaults.allowed_users_inheritance': true, 'conversation_defaults.access_level': 'sandbox',
      'conversation_defaults.allow_new_input': DEFAULT_ALLOW_NEW_INPUT, public: false, silent: false, 'configuration.dangerously_skip_permissions': false,
    });
    says(boot, "a.body_emoji : '🐶'");
    says('src/spine/config-resolver.mjs', 'heartbeats === false');
    says('src/spine/router.mjs', 'cd?.allowed_users_inheritance === false');
    says(brainpool, "conversation_defaults?.access_level ?? 'sandbox'");
    says(boot, 'public === true'); says(gating, 'silent === true'); says(brainpool, 'def?.dangerously_skip_permissions === true');
  });

  it('whatever /config redacts by name is secret or personal here', () => {
    const redacted = OPTIONS.filter((o) => o.group !== 'messages' && /token|key|secret|password|^account$|allowed_users|ics_url/i.test(o.path.split('.').pop()));
    expect(redacted.length).toBeGreaterThan(0);
    expect(redacted.filter((o) => !o.secret && !o.personal).map((o) => o.path)).toEqual([]);
  });

  it('every default agrees with the code', () => {
    const messages = OPTIONS.filter((o) => o.group === 'messages' && o.path.startsWith('system_messages.'));
    expect(Object.keys(CODE).sort()).toEqual(OPTIONS.filter((o) => !messages.includes(o)).map((o) => o.path).sort());
    for (const [path, code] of Object.entries(CODE)) {
      if (typeof code === 'function') expect(option(path).default, path).toEqual(code());
      else expect(source(code[0]).includes(code[1]), `${path}: ${code[0]} no longer says ${code[1]}`).toBe(true);
    }
    for (const o of messages) expect(logLine({}, o.path.split('.')[1], {}), o.path).toBeTruthy();
  });
});
