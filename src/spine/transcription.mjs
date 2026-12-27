// transcription.mjs — the §2c transcription service: the declarative fallback
// CHAIN (operator: "transcriptions can be done by other nodes, or locally with
// whisper server, falling back to cli"). Wraps the kept buildTranscriptionPipeline
// with its real engines:
//   whisper-server-remote  → transcribeViaEndpoint   (another node's server)
//   whisper-server-local   → startWhisperServer       (a local whisper-server)
//   whisper-server-ecs     → createEcsWaker           (an ECS whisper-server, woken on demand)
//   whisper-cli            → transcribeAudioFile       (the cli fallback)
// The active profile + its fallback_order come from config.transcription_service
// [use_config]. The result `transcribe(audioPath, cfg, log, meta)` is what the
// bridge uses for voice notes and the media service for a video's audio.
//
// ONE KEY, THREE RUNGS (operator ruling 2026-07-26). `transcription_service:` is the
// single name for the whole concern — engines, paths, and the post-back variables — and
// it resolves through src/spine/config-resolver.mjs:
//   config/config.yaml  <  config/conversations.yaml (the entry)  <  <entity>/config.yaml
// It replaces the three differently-named homes this used to read: the node's
// `transcription_service:`, the folder's `transcription:`, and a flat
// `posts_back_delay_ms` on the conversations.yaml record.
//
// THE PRECEDENCE DISSOLVED WITH THEM. The old rule was NOT plain nearest-wins: a
// conversations.yaml `posts_back_delay_ms` forced posts_back TRUE even when the folder
// said `posts_back: false`, justified in its own comment as back-compat ("don't silently
// start echoing a room/chat that had posts_back:false"). Operator 2026-07-26: "do not
// concern about live profiles", "do not keep maintaining legacy behavior" — so it is plain
// rung order now, nearest the room wins, and the folder's `posts_back: false` beats a
// registry delay. What SURVIVES is the value semantics, which were never a precedence
// rule: a NEGATIVE delay is a hard mute (HEARD, never SPOKEN).
import { join } from 'node:path';
import { buildTranscriptionPipeline } from '../transcription-pipeline.mjs';
import { transcribeAudioFile } from '../tools/transcribe.mjs';
import { transcribeViaEndpoint, publishTranscript } from '../tools/transcriptor.mjs';
import { startWhisperServer, makeWhisperServerTranscriber } from '../tools/whisper-server.mjs';
import { parseTranscriptionConfig } from '../transcription-service.mjs';
import { POSTS_BACK_DELAY_MS } from '../incoming-media.mjs';
import { readState, CONV_YAML_PATH, getContact, slugDir, createTranscriptsOf } from '../conversations-state.mjs';
import { routesToOwnTranscriptor } from './transcriptor-worker.mjs';
import { createTranscribeRequests } from './transcribe-requests.mjs';
import { createEcsWaker } from '../tools/whisper-ecs.mjs';
import { createEcsClient, readAwsKeyPair } from '../tools/aws-ecs.mjs';
import { roomNode } from '../room-core.mjs';
import { EGPT_HOME } from '../egpt-home.mjs';

export function createTranscription({
  getConfig = () => ({}),
  onLog = () => {},
  onTransition = () => {},
  home = EGPT_HOME,               // secrets/<credentials> of a whisper-server-ecs engine
  // conv-state IO — DEFAULTS to a self-contained reader of CONV_YAML_PATH
  // (readState: parse file, missing → emptyState — same fallback boot's
  // _loadState uses). Boot calls createTranscription({ getConfig, onLog })
  // WITHOUT a loadState, so this default makes the per-conversation verdict
  // live-correct with no boot edit; boot can pass its own _loadState in a
  // later cleanup. Tests inject a fake so they never touch the real profile.
  loadState = () => readState(CONV_YAML_PATH),
  // The RESOLVED config for an entity dir — the config resolver's in-memory set
  // (configFor), already layered node < registry entry < entity folder. No file read
  // happens here any more; tests inject a canned doc instead of touching the profile.
  resolveConfig = () => ({}),
} = {}) {
  const cfg = getConfig() ?? {};
  const txSvc = cfg.transcription_service;
  const profile = txSvc?.[txSvc?.use_config] ?? {};   // transcription_service is canonical (operator 2026-07-02)

  // The nodes whose transcriptions this one reads (its `synced` rungs), and the finder of their transcripts.
  const syncedFrom = [...new Set((profile.fallback_order ?? []).map((n) => profile[n]).filter((e) => e?.type === 'synced' && e.from && e.from !== roomNode()).map((e) => String(e.from)))];
  const transcriptsOf = createTranscriptsOf({ stateOf: (node) => readState(join(home, 'knowledge', node, 'node', 'config', 'conversations.yaml')) });

  // `ask: true` on a synced rung: this node also asks that node, in the knowledge folder. answer_with: the rungs this
  // node decodes others' requests with (none: it answers none).
  const requests = createTranscribeRequests({ root: join(home, 'knowledge'), node: roomNode() });
  const asks = (profile.fallback_order ?? []).some((n) => profile[n]?.type === 'synced' && profile[n].ask === true);
  const answerWith = [].concat(profile.answer_with ?? []).map(String);

  const { transcribe, stop, boot } = buildTranscriptionPipeline({
    requests,
    profile,
    transcriptsOf,
    transcribeViaEndpoint,
    // reconcile a local fallback decode to the worker that was down, so it never re-decodes those bytes
    // (operator 2026-09-29). The worker records it by sha (decode-once.put) — idempotent, HMAC-signed.
    publishTranscript,
    reachable: async (url, ms) => { try { await fetch(url, { method: 'GET', signal: AbortSignal.timeout(ms) }); return true; } catch { return false; } },
    startWhisperServer,
    makeWhisperServerTranscriber,
    cli: transcribeAudioFile,
    // Which remote rung is THIS node decoding (the 🎧 listening mark goes up only where the decode runs).
    ownTranscriptor: routesToOwnTranscriptor(cfg),
    ownNode: roomNode(),   // a `synced` rung never reads this node's own transcript
    makeEcsWaker: (eng) => createEcsWaker({
      eng,
      api: createEcsClient({ region: eng.region, cluster: eng.cluster, service: eng.service, credentials: () => readAwsKeyPair(home, eng.credentials) }),
      onLog,
    }),
    onTransition,
    onLog,
  });

  // The cli profile carries ffmpeg_command (used by the media video path) + serves
  // as the default cfg the bridge hands the transcriber. (The two fallbacks here name the
  // pre-transcription_service ENGINE block — a different legacy from the three names this
  // chunk collapsed, and one src/spine/transcriptor-worker.mjs + the beeper bridge still
  // read. Retiring it is its own chunk, not a silent side effect of this one.)
  const cliCfg = profile?.cli ?? cfg.transcription?.cli ?? cfg.whatsapp?.media?.audio_transcribe ?? {};
  // How long after a burst goes quiet before the 👂 transcript echoes to the chat — the
  // NODE rung of the one key. Per-entity rungs override it in resolveTranscriptionService.
  const postsBackDelayMs = txSvc?.posts_back_delay_ms;

  // The GLOBAL 👂 posts-back delay — the node rung's value, falling back to the shared
  // POSTS_BACK_DELAY_MS floor when it sets none. The default a conversation whose own
  // rungs say nothing inherits.
  const globalDelayMs = postsBackDelayMs ?? POSTS_BACK_DELAY_MS;

  // per-chat HEARD/SPOKEN verdict + 👂 echo delay, from the ONE key resolved across the
  // three rungs. enabled = transcribe at all (HEARD); postsBack = surface the 👂 echo
  // (SPOKEN); posts_back_delay_ms = the trailing debounce, NEGATIVE = never echo. The two
  // flags do NOT default alike: `enabled` is opt-OUT (default ON), `posts_back` is opt-IN
  // (default OFF, operator 2026-09-13 — see src/transcription-service.mjs), so an entity
  // that configures nothing is HEARD but SILENT. Cost: one state read + one in-memory
  // lookup per VOICE NOTE (not per message).
  async function resolveTranscriptionService(chatId) {
    // THE NODE RUNG IS THE NODE'S OWN SETTING — read from cfg.transcription_service through the
    // SAME parser the entity rung uses below, so the two rungs cannot drift. It was the literal
    // DEFAULT_SERVICE, which made the name a lie for this path: a node that had switched
    // transcription OFF still transcribed the first note from every chat not yet in the registry
    // (operator 2026-09-13, after switching `enabled` off in both live profiles changed nothing:
    // "fix it. me touching enable was a desperate attempt"). DEFAULT_SERVICE is still the FLOOR,
    // now via parseTranscriptionConfig, whose own defaults ARE that constant (locked in
    // tests/transcription-service.test.mjs) — a node declaring nothing is still HEARD but SILENT.
    // Same value semantics as the entity rung, for the same reason: a NEGATIVE delay is a hard
    // mute, carried out as postsBack:false (a raw -1 would post IMMEDIATELY downstream, since
    // transcribeVoiceNote debounces only while postsBackDelayMs > 0) and clamped to 0.
    const { enabled: nodeEnabled, postsBack: nodePostsBack, listeningReaction: nodeListening } = parseTranscriptionConfig(cfg);
    const nodeRung = {
      enabled: nodeEnabled,
      postsBack: nodeEnabled && nodePostsBack && globalDelayMs >= 0,
      postsBackDelayMs: Math.max(0, globalDelayMs),
      listeningReaction: nodeListening,
    };
    if (!chatId) return nodeRung;
    let hit = null, surface = null;
    try {
      const state = await loadState();
      // The bridge's chatID is surface-agnostic here. A Beeper room id is
      // globally unique across surfaces, so scanning every registered surface and
      // taking the first hit can't cross-match a different chat — it only finds
      // which surface bucket registered this room.
      for (const s of Object.keys(state?.contacts ?? {})) {
        const c = getContact(state, s, chatId);
        if (c?.slug) { hit = c; surface = s; break; }
      }
    } catch (e) { onLog(`resolveTranscriptionService(${chatId}): ${e?.message ?? e}`); }
    // No contact yet (first-ever voice note from a brand-new chat) → the node rung.
    // Registration happens on the text pipe (ensureContact), so by the next message this
    // resolves against the conversation's own rungs.
    if (!hit) return nodeRung;

    const { enabled, postsBack, postsBackDelayMs: entityDelay, listeningReaction } = parseTranscriptionConfig(resolveConfig(slugDir(surface, hit.slug)));
    const effectiveDelay = entityDelay ?? globalDelayMs;
    // A negative delay is a hard mute: still HEARD (model + transcript.md get it), never
    // SPOKEN. Mapped to 0 on the way out — postsBack:false already prevents any post.
    return { enabled, postsBack: enabled && postsBack && effectiveDelay >= 0, postsBackDelayMs: Math.max(0, effectiveDelay), listeningReaction };
  }

  return {
    transcribe,
    stop,
    boot,
    cliCfg,
    syncedFrom,
    transcriptsOf,
    asked: asks ? requests : null,
    answerWith,
    postsBackDelayMs,
    resolveTranscriptionService,
  };
}
