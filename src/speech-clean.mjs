// Model prose → text for TTS: drops a trailing Sources section, markdown and emoji. The
// on-screen text is not touched.

const SOURCES_HEADING = /^[ \t]*#{0,6}[ \t]*\**[ \t]*(sources?|citations?|references?|fuentes?)[ \t]*:?[ \t]*\**[ \t]*$/im;

function dropSourcesSection(s) {
  const m = SOURCES_HEADING.exec(s);
  return m ? s.slice(0, m.index).trimEnd() : s;
}

// Piper speaks an emoji's Unicode name (which can even be a spoken wake alias), so strip them.
function stripEmoji(s) {
  // Extended_Pictographic misses the skin-tone modifiers.
  return s.replace(/\p{Extended_Pictographic}/gu, '').replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '').replace(/[️‍]/g, '');
}

export function stripMarkdown(s) {
  let out = s;
  // fenced code → its content
  out = out.replace(/```[^\n]*\n([\s\S]*?)```/g, '$1');
  // images dropped
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  // links → their text
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // headings, quotes, list markers
  out = out.replace(/^[ \t]*#{1,6}[ \t]*/gm, '');
  out = out.replace(/^[ \t]*>[ \t]?/gm, '');
  out = out.replace(/^[ \t]*[-*+][ \t]+/gm, '');
  out = out.replace(/^[ \t]*\d+[.)][ \t]+/gm, '');
  // horizontal rules
  out = out.replace(/^[ \t]*([-*_])[ \t]*(\1[ \t]*){2,}$/gm, '');
  // emphasis and code markers, line by line so an unbalanced one stays local
  out = out.replace(/(\*\*\*|___)([^\n]+?)\1/g, '$2');
  out = out.replace(/(\*\*|__)([^\n]+?)\1/g, '$2');
  out = out.replace(/(\*|_)([^\n]+?)\1/g, '$2');
  out = out.replace(/~~([^\n]+?)~~/g, '$1');
  out = out.replace(/`([^`\n]+)`/g, '$1');
  return out;
}

/** Prepares model prose for TTS; null or undefined → ''. */
export function cleanForSpeech(text) {
  if (text == null) return '';
  let s = String(text);
  if (!s) return '';
  s = dropSourcesSection(s);
  s = stripMarkdown(s);
  s = stripEmoji(s);
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}
