// The multi-line compose reducer as pure functions over { lines, row, col }; each returns a new
// state (the same one when nothing moves). app.mjs holds the state.

export function empty() { return { lines: [''], row: 0, col: 0 }; }

export function text(state) { return state.lines.join('\n'); }

// Input at the cursor; a multi-line paste lands at the end of its last line.
export function insert(state, input) {
  const { lines, row, col } = state;
  const chunks = String(input).replace(/\r\n?/g, '\n').split('\n');
  const next = lines.slice();
  const before = next[row].slice(0, col);
  const after = next[row].slice(col);
  next[row] = before + chunks[0];
  for (let i = 1; i < chunks.length; i++) next.splice(row + i, 0, chunks[i]);
  const last = row + chunks.length - 1;
  next[last] += after;
  // A one-line insert advances the column by the chunk; setting it to the chunk's length would
  // type backwards.
  const nextCol = chunks.length === 1 ? col + chunks[0].length : chunks[chunks.length - 1].length;
  return { lines: next, row: last, col: nextCol };
}

export function backspace(state) {
  const { lines, row, col } = state;
  const next = lines.slice();
  if (col > 0) {
    next[row] = next[row].slice(0, col - 1) + next[row].slice(col);
    return { lines: next, row, col: col - 1 };
  }
  if (row > 0) {
    const prevLen = next[row - 1].length;
    next[row - 1] += next[row];
    next.splice(row, 1);
    return { lines: next, row: row - 1, col: prevLen };
  }
  return state;
}

export function newline(state) {
  const { lines, row, col } = state;
  const next = lines.slice();
  const tail = next[row].slice(col);
  next[row] = next[row].slice(0, col);
  next.splice(row + 1, 0, tail);
  return { lines: next, row: row + 1, col: 0 };
}

export function left(state) {
  const { lines, row, col } = state;
  if (col > 0) return { lines, row, col: col - 1 };
  if (row > 0) return { lines, row: row - 1, col: lines[row - 1].length };
  return state;
}
export function right(state) {
  const { lines, row, col } = state;
  if (col < lines[row].length) return { lines, row, col: col + 1 };
  if (row < lines.length - 1) return { lines, row: row + 1, col: 0 };
  return state;
}
// Word jumps (Ctrl/Alt + arrows), readline-style; line breaks count as whitespace.
const _flat = (lines, row, col) => lines.slice(0, row).reduce((n, l) => n + l.length + 1, 0) + col;
function _at(lines, pos) {
  let row = 0;
  while (row < lines.length - 1 && pos > lines[row].length) { pos -= lines[row].length + 1; row++; }
  return { row, col: pos };
}
export function wordLeft(state) {
  const { lines, row, col } = state;
  const text = lines.join('\n');
  let p = _flat(lines, row, col);
  if (p === 0) return state;
  while (p > 0 && /\s/.test(text[p - 1])) p--;
  while (p > 0 && !/\s/.test(text[p - 1])) p--;
  return { lines, ..._at(lines, p) };
}
export function wordRight(state) {
  const { lines, row, col } = state;
  const text = lines.join('\n');
  let p = _flat(lines, row, col);
  if (p === text.length) return state;
  while (p < text.length && /\s/.test(text[p])) p++;
  while (p < text.length && !/\s/.test(text[p])) p++;
  return { lines, ..._at(lines, p) };
}
export function up(state) {
  const { lines, row, col } = state;
  if (row > 0) { const r = row - 1; return { lines, row: r, col: Math.min(col, lines[r].length) }; }
  return state;
}
export function down(state) {
  const { lines, row, col } = state;
  if (row < lines.length - 1) { const r = row + 1; return { lines, row: r, col: Math.min(col, lines[r].length) }; }
  return state;
}

export function home(state) { return { ...state, col: 0 }; }
export function end(state) { return { ...state, col: state.lines[state.row].length }; }
