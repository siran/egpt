// Beeper delivers text as HTML; this turns it into markdown at the bridge, over the subset
// Beeper/Matrix emits. Plain text comes back unchanged apart from trimming.

function stripTags(s) { return String(s).replace(/<[^>]+>/g, ''); }

const NAMED = { '&nbsp;': ' ', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };

function unescapeEntities(s) {
  let out = String(s);
  out = out.replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ''; } });
  out = out.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } });
  for (const [k, v] of Object.entries(NAMED)) out = out.split(k).join(v);
  out = out.replace(/&amp;/gi, '&');   // amp LAST so "&amp;lt;" → "&lt;", not "<"
  return out;
}

/** Convert inbound HTML to markdown. `null`/`undefined`/`''` → `''`. */
export function htmlToMarkdown(html) {
  if (html == null) return '';
  let s = String(html);
  if (!s) return '';
  // line breaks and block ends
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<li[^>]*>/gi, '\n- ');
  s = s.replace(/<\/(p|div|li|h[1-6]|blockquote|ul|ol)>/gi, '\n');
  // links, before the tag strip
  s = s.replace(/<a\b[^>]*?\bhref=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi,
    (_, _q, href, txt) => { const t = stripTags(txt).trim(); return `[${t || href}](${href})`; });
  // emphasis, code, strike
  s = s.replace(/<\/?(strong|b)\b[^>]*>/gi, '**');
  s = s.replace(/<\/?(em|i)\b[^>]*>/gi, '*');
  s = s.replace(/<\/?(code|tt|pre)\b[^>]*>/gi, '`');
  s = s.replace(/<\/?(s|del|strike)\b[^>]*>/gi, '~~');
  // strip other tags BEFORE unescaping, so &lt; stays content
  s = stripTags(s);
  s = unescapeEntities(s);
  // whitespace
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}
