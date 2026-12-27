// A saved attachment as `media/<name>`, relative to the conversation folder: the absolute host
// path must never reach the model or transcript. No node builtins (telegram.mjs is
// browser-bundled). Accepts either separator; idempotent.

export function relMediaPath(p) {
  return 'media/' + String(p ?? '').split(/[\\/]/).pop();
}
