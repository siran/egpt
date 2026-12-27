// signature-layers.mjs — wraps a core in ordered layers listed outer→inner: the opens top-down, the
// core, then the closes reversed. Empty members (absent, '' or whitespace) add nothing.

/**
 * @param {string} core
 * @param {{open?: any, close?: any}[]} [layers]  outer→inner
 * @returns {string}  the parts joined by ' '
 */
export function applyLayers(core, layers = []) {
  return [
    ...layers.map((l) => l?.open),
    core,
    ...layers.slice().reverse().map((l) => l?.close),
  ]
    .map((s) => String(s ?? ''))
    .filter((s) => s.trim() !== '')
    .join(' ');
}
