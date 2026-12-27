// transcription.mjs — the transcription service: a declared fallback chain over buildTranscriptionPipeline
// (another node's whisper server, a local one, one on ECS woken on demand, whisper-cli, another node's synced
// transcripts). `transcribe` serves the bridge's voice notes and the media service's video audio.
// Profile and order come from config.transcription_service[use_config]. That one key resolves through
// config-resolver.mjs: config/config.yaml < config/conversations.yaml (the entry) < <entity>/config.yaml.
// A negative posts_back_delay_ms is a hard mute: heard, never spoken.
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
  loadState = () => readState(CONV_YAML_PATH),
  // The resolved config for an entity dir (node < registry entry < entity folder), from memory.
  resolveConfig = () => ({}),
} = {}) {
  const cfg = getConfig() ?? {};
  const txSvc = cfg.transcription_service;
  const profile = txSvc?.[txSvc?.use_config] ?? {};

  // The nodes whose transcriptions this one reads (its `synced` rungs), and the finder of their transcripts.
  const syncedFrom = [...new Set((profile.fallback_order ?? []).map((n) => profile[n]).filter((e) => e?.type === 'synced' && e.from && e.from !== roomNode()).map((e) => String(e.from)))];
  const transcriptsOf = createTranscriptsOf({ stateOf: (node) => readState(join(home, 'knowledge', node, 'node', 'config', 'conversations.yaml')) });

  // `ask: true` on a synced rung: this node also asks that node, in the knowledge folder. answer_with: the rungs
  // this node decodes others' requests with (none: it answers none).
  const requests = createTranscribeRequests({ root: join(home, 'knowledge'), node: roomNode() });
  const asks = (profile.fallback_order ?? []).some((n) => profile[n]?.type === 'synced' && profile[n].ask === true);
  const answerWith = [].concat(profile.answer_with ?? []).map(String);

  const { transcribe, stop, boot } = buildTranscriptionPipeline({
    requests,
    profile,
    transcriptsOf,
    transcribeViaEndpoint,
    // A local fallback decode is sent to the worker that was down, so it never decodes those bytes again.
    publishTranscript,
    reachable: async (url, ms) => { try { await fetch(url, { method: 'GET', signal: AbortSignal.timeout(ms) }); return true; } catch { return false; } },
    startWhisperServer,
    makeWhisperServerTranscriber,
    cli: transcribeAudioFile,
    // Which remote rung is this node decoding (the 🎧 mark goes up only where the decode runs).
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

  // Carries ffmpeg_command (media's video path) and is the default cfg the bridge hands the transcriber.
  const cliCfg = profile?.cli ?? cfg.transcription?.cli ?? cfg.whatsapp?.media?.audio_transcribe ?? {};
  // Quiet time after a burst before the 👂 transcript echoes: the node's value; entity rungs override it.
  const postsBackDelayMs = txSvc?.posts_back_delay_ms;

  const globalDelayMs = postsBackDelayMs ?? POSTS_BACK_DELAY_MS;

  // A chat's verdict: enabled = heard (transcribed, default on); postsBack = the 👂 echo (spoken, default off);
  // postsBackDelayMs = its trailing debounce, negative = never echo. One state read per voice note.
  async function resolveTranscriptionService(chatId) {
    // Read with the parser the entity rung uses, so the two cannot drift. A negative delay goes out as
    // postsBack:false and 0: downstream a raw -1 would post immediately.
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
      // A Beeper room id is unique across surfaces, so the first surface that registered it is the one.
      for (const s of Object.keys(state?.contacts ?? {})) {
        const c = getContact(state, s, chatId);
        if (c?.slug) { hit = c; surface = s; break; }
      }
    } catch (e) { onLog(`resolveTranscriptionService(${chatId}): ${e?.message ?? e}`); }
    // A brand-new chat is not registered yet: the node's setting applies.
    if (!hit) return nodeRung;

    const { enabled, postsBack, postsBackDelayMs: entityDelay, listeningReaction } = parseTranscriptionConfig(resolveConfig(slugDir(surface, hit.slug)));
    const effectiveDelay = entityDelay ?? globalDelayMs;
    // Negative: heard, never spoken.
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
