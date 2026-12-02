// app-ui-markdown.test.mjs — the web UI's markdown (src/bridges/app-ui/markdown.js), DOM-free: escaped before anything,
// links only to http(s) and mailto, and the markdown a being writes.
import { describe, it, expect } from 'vitest';
import { renderMarkdown, inline, escapeHtml } from '../src/bridges/app-ui/markdown.js';

// Every tag the renderer may write, with the only attributes it writes.
const ALLOWED = /^(?:<\/(?:p|strong|em|del|code|pre|ul|ol|li|blockquote|a)>|<(?:p(?: class="h")?|br|strong|em|del|code|pre|ul|ol(?: start="\d+")?|li|blockquote|a href="(?:https?:\/\/|mailto:)[^"<>]*" target="_blank" rel="noopener noreferrer")>)$/;
const tagsOf = (html) => html.match(/<[^>]*>/g) ?? [];

describe('XSS', () => {
  const hostile = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](data:text/html,<script>alert(1)</script>)',
    '[x](vbscript:msgbox(1))',
    '[x](//evil.example)',
    '[x](https://a.example/"onmouseover="alert(1))',
    '[x](https://a.example/" onmouseover="alert(1))',
    '**<b onclick=alert(1)>x</b>**',
    '`<script>`',
    '```\n</code></pre><script>alert(1)</script>\n```',
    '> <iframe src="https://evil.example">',
    'https://a.example/<script>',
    'https://a.example/"><script>alert(1)</script>',
    '&lt;script&gt; &#106;avascript:alert(1)',
    '[<img src=x onerror=alert(1)>](https://a.example)',
    '\u0000 0\u0000 <svg onload=alert(1)>',
  ];
  it.each(hostile)('%j: only the renderer\'s own tags, no script, no event handler, no javascript: href', (text) => {
    const html = renderMarkdown(text);
    for (const tag of tagsOf(html)) expect(tag).toMatch(ALLOWED);
    expect(html).not.toMatch(/<(script|img|iframe|svg|b)\b/i);
    expect(html).not.toMatch(/href="(?!https?:\/\/|mailto:)/i);
  });

  it('a refused link stays as its text, escaped', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).toBe('<p>[x](javascript:alert(1))</p>');
    expect(renderMarkdown('<script>alert("1")</script>')).toBe('<p>&lt;script&gt;alert(&quot;1&quot;)&lt;/script&gt;</p>');
  });

  it('escapeHtml escapes the five', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});

describe('markdown', () => {
  it('bold, italic, strike; snake_case and 2*3*4 stay as they are', () => {
    expect(inline('**b** __b__ *i* _i_ ~~s~~')).toBe('<strong>b</strong> <strong>b</strong> <em>i</em> <em>i</em> <del>s</del>');
    expect(inline('snake_case_name and 2*3*4')).toBe('snake_case_name and 2*3*4');
  });

  it('inline code is literal, escaped, no emphasis inside', () => {
    expect(inline('use `a<b> **x**` now')).toBe('use <code>a&lt;b&gt; **x**</code> now');
  });

  it('fenced code: escaped, kept as written; an unclosed fence (a reply still streaming) runs to the end', () => {
    expect(renderMarkdown('```js\nif (a < b) { *x* }\n```\nafter')).toBe('<pre><code>if (a &lt; b) { *x* }</code></pre><p>after</p>');
    expect(renderMarkdown('```\nstill <typing>')).toBe('<pre><code>still &lt;typing&gt;</code></pre>');
  });

  it('lists, a numbered one from its first number; quotes; headings; lines and paragraphs', () => {
    expect(renderMarkdown('- one\n* two\n\n1. a\n2. b')).toBe('<ul><li>one</li><li>two</li></ul><ol><li>a</li><li>b</li></ol>');
    expect(renderMarkdown('3. c\n4. d')).toBe('<ol start="3"><li>c</li><li>d</li></ol>');
    expect(renderMarkdown('> a\n> b')).toBe('<blockquote>a<br>b</blockquote>');
    expect(renderMarkdown('## Title')).toBe('<p class="h"><strong>Title</strong></p>');
    expect(renderMarkdown('one\ntwo\n\nthree')).toBe('<p>one<br>two</p><p>three</p>');
  });

  it('links: [text](url) and bare URLs, & kept as &amp;, trailing punctuation left out', () => {
    const a = (href, text) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;
    expect(inline('[**docs**](https://a.example/?q=1&r=2)')).toBe(a('https://a.example/?q=1&amp;r=2', '<strong>docs</strong>'));
    expect(inline('see https://a.example/x_y_z. ok')).toBe(`see ${a('https://a.example/x_y_z', 'https://a.example/x_y_z')}. ok`);
    expect(inline('[mail](mailto:a@b.example)')).toBe(a('mailto:a@b.example', 'mail'));
  });
});
