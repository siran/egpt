// app-ui-icons.test.mjs — the web UI's icons (src/bridges/app-ui/icons.js): inline SVG built with createElementNS, 24 viewBox,
// aria-hidden unless labelled; and no emoji or text glyph left standing for an icon in the page's code.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = fileURLToPath(new URL('../src/bridges/app-ui/', import.meta.url));

class El {
  constructor(ns, tag) { Object.assign(this, { ns, tagName: tag, attrs: {}, kids: [] }); }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...k) { this.kids.push(...k); }
}
beforeEach(() => { vi.stubGlobal('document', { createElementNS: (ns, tag) => new El(ns, tag) }); });
afterEach(() => vi.unstubAllGlobals());

describe('icon()', () => {
  it('is an svg in the SVG namespace: 24 viewBox, currentColor stroke 2, round caps, drawn, hidden from readers', async () => {
    const { icon } = await import('../src/bridges/app-ui/icons.js');
    const svg = icon('mic');
    expect(svg).toMatchObject({ ns: 'http://www.w3.org/2000/svg', tagName: 'svg' });
    expect(svg.attrs).toMatchObject({ class: 'ico', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', 'data-icon': 'mic' });
    expect(svg.attrs['aria-label']).toBeUndefined();
    expect(svg.kids.length).toBeGreaterThan(0);
    expect(svg.kids.every((k) => k.ns === 'http://www.w3.org/2000/svg' && Object.keys(k.attrs).length)).toBe(true);
  });

  it('with a label it is an image named by it, not hidden', async () => {
    const { icon } = await import('../src/bridges/app-ui/icons.js');
    const svg = icon('lock', { label: 'Locked' });
    expect(svg.attrs).toMatchObject({ role: 'img', 'aria-label': 'Locked' });
    expect(svg.attrs['aria-hidden']).toBeUndefined();
  });

  it('every name has a shape, and an unknown name throws', async () => {
    const { icon, iconNames } = await import('../src/bridges/app-ui/icons.js');
    for (const n of iconNames()) expect(icon(n).kids.length, n).toBeGreaterThan(0);
    expect(() => icon('nope')).toThrow(/no icon/);
  });

  it('the Lucide license ships beside the module and the header names it', async () => {
    expect(await readFile(join(UI, 'icons.LICENSE'), 'utf8')).toMatch(/ISC License[\s\S]*Lucide/);
    expect(await readFile(join(UI, 'icons.js'), 'utf8')).toContain('icons.LICENSE');
  });
});

describe('the page\'s code', () => {
  // What stays as text on purpose: a sentence's own glyph (a status word, a hint, a result), or content (the note's first line, a
  // saved message's title and excerpt, a being's emoji). The reactions (👍 👎 ❓ ❤️ 😂 🙏) are not in the scanned set at all.
  const ALLOWED = [
    /t\('sent ✓'\)/,                       // reader.js: a status sentence
    /t\('‹ slide to cancel'\)/,            // voice.js: the hint's own text
    /result: b\.last\.ok \? '✓' : '✗'/,    // work.js: the result inside the "last: …" sentence
    /const ref = \(\) => `📄/,             // reader.js: the note's first line, sent to the chat
    /return `★ \$\{ref\.mine/,             // saved.js: the note's title, text of the Notes screen
    /export const textOf = /,              // saved.js: the excerpt of a saved voice note / file
    /up\.from → up\.to/,                   // status.js: "from → to" in a sentence
  ];
  const GLYPHS = /[✓⏹📄➤📁📎✕✖⋯🎤▾★↓▸⚙◦🖼▲▼👤🗑✗⚠↩⇅↻↗🔒‹×]/u;

  it('no emoji or text glyph stands for an icon in app-ui/*.js (comments and i18n.js aside)', async () => {
    const left = [];
    for (const f of (await readdir(UI)).filter((n) => n.endsWith('.js') && n !== 'i18n.js')) {
      (await readFile(join(UI, f), 'utf8')).split('\n').forEach((line, i) => {
        const code = line.replace(/(^|\s)\/\/.*$/, '');
        if (GLYPHS.test(code) && !ALLOWED.some((re) => re.test(code))) left.push(`${f}:${i + 1}: ${code.trim().slice(0, 100)}`);
      });
    }
    expect(left).toEqual([]);
  });
});
