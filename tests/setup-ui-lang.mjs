// tests/setup-ui-lang.mjs — vitest setupFile: the web UI's tests read English strings, and with no choice made the page takes the
// phone's language (navigator.language, src/bridges/app-ui/i18n.js). Pinned to en-US here so a Spanish machine runs them the same.
// A test that stubs its own navigator (tests/app-ui-i18n.test.mjs) sets the language it wants.
Object.defineProperty(globalThis.navigator, 'language', { value: 'en-US', configurable: true });
