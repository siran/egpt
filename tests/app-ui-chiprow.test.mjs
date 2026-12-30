// dom.js chipRow — the filter chips of every row: the chosen first, the row back at its start, focus kept on the tap.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chipRow } from '../src/bridges/app-ui/dom.js';

class El extends EventTarget {
  constructor(tag) { super(); Object.assign(this, { tagName: tag, kids: [], className: '', scrollLeft: 0 }); }
  setAttribute(k, v) { this[k] = v; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = k; if (document.activeElement) document.activeElement = null; }
  focus() { document.activeElement = this; }
  text() { return this.kids.map((k) => (k instanceof El ? k.text() : String(k))).join(''); }
}
beforeEach(() => { vi.stubGlobal('document', { activeElement: null, createElement: (t) => new El(t) }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('chipRow', () => {
  it('puts the chosen chips first, starts the row over and keeps the keyboard on the chip', () => {
    const box = new El('div'), all = ['a', 'b', 'c'].map((key) => ({ key, label: key }));
    let chosen = null, lead = false;
    const draw = () => chipRow(box, all, chosen, (c) => { chosen = c; draw(); }, [{ label: 'new', on: lead, pick: () => { lead = !lead; draw(); } }]);
    const said = () => box.kids.map((k) => `${k.text()}${k['aria-pressed'] === 'true' ? '*' : ''}`);
    const tap = (name) => { const el = box.kids.find((k) => k.text() === name); el.focus(); el.dispatchEvent(new Event('click')); };
    draw();
    box.scrollLeft = 90;
    tap('c');
    expect(said()).toEqual(['c*', 'new', 'a', 'b']);
    expect([box.scrollLeft, document.activeElement]).toEqual([0, box.kids[0]]);
    tap('new');
    expect(said()).toEqual(['new*', 'c*', 'a', 'b']);
    box.scrollLeft = 40;
    tap('c');
    expect(said()).toEqual(['new*', 'a', 'b', 'c']);
    expect([box.scrollLeft, document.activeElement.text()]).toEqual([40, 'c']);
  });
});
