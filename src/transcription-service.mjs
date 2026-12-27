// Per-entity transcription settings: a default room service, independent of surface. One key,
// `transcription_service`, resolved across config.yaml < conversations.yaml entry <
// <entity>/config.yaml (spine/config-resolver.mjs). Not `transcription:`, which is another schema.
//
//   enabled              transcribe at all. Default on; only `false` disables
//   posts_back           post the 👂 transcript in chat. Default OFF; only `true` enables,
//                        because speaking into a chat unasked cannot be undone
//   posts_back_delay_ms  quiet time before the echo; negative = never echo
//   listening_reaction   🎧 while this node decodes: false (default) | true | operator (own notes).
//                        The sender sees it
//
// Both flags are type-strict: YAML 1.2 reads `yes` as a string.

export const DEFAULT_SERVICE = { enabled: true, postsBack: false, listeningReaction: false };
const LISTENING = new Set([true, 'operator']);

// Resolved config doc → settings. postsBackDelayMs is null when unset.
export function parseTranscriptionConfig(doc) {
  const t = (doc && typeof doc === 'object' && doc.transcription_service && typeof doc.transcription_service === 'object')
    ? doc.transcription_service : {};
  return {
    enabled: t.enabled !== false,
    postsBack: t.posts_back === true,
    postsBackDelayMs: Number.isFinite(t.posts_back_delay_ms) ? t.posts_back_delay_ms : null,
    listeningReaction: LISTENING.has(t.listening_reaction) ? t.listening_reaction : false,
  };
}
