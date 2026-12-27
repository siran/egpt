// brain-errors.mjs — pure predicates on brain/CLI error results.

// The resumed session plus the new message overflow the context window. Recovery: reset the thread and
// retry fresh.
export function isContextOverflowError(text) {
  const msg = String(text ?? '');
  return /prompt is too long/i.test(msg)
    || /too many tokens/i.test(msg)
    || /maximum context length/i.test(msg)
    || /context (?:window|length)[^.]{0,40}exceed/i.test(msg)
    || /exceed[^.]{0,40}context (?:window|length)/i.test(msg);
}

// The CLI no longer has the resumed session (the CLI's own error string). Same recovery.
export function isDeadSessionError(text) {
  const msg = String(text ?? '');
  return /no conversation found with session id/i.test(msg);
}

// A turn the engine itself reported failed: ccode's result is_error (warm-cli-session), pi's
// stopReason "error" (pi-cli-session). codex and llama reject instead. Never read from the text.
export function isBrainFailureResult(reply) {
  return reply?.failed === true;
}
