// Shell-style ↑/↓ input history, pure. State { entries (oldest first), cursor (null when not
// navigating), draft (composer text saved when ↑ starts) }.

export function empty() { return { entries: [], cursor: null, draft: '' }; }

// A buffer of previous entries, consecutive repeats and non-strings dropped.
export function fromEntries(entries) {
  const kept = [];
  for (const e of entries ?? []) if (typeof e === 'string' && e !== kept[kept.length - 1]) kept.push(e);
  return { entries: kept, cursor: null, draft: '' };
}

export function push(state, line) {
  return { entries: [...state.entries, line], cursor: null, draft: '' };
}

// Older; null when there is nothing older. `current` is saved as the draft on the first step.
export function up(state, current) {
  const { entries, cursor } = state;
  if (entries.length === 0) return null;
  if (cursor === null) {
    const next = entries.length - 1;
    return { state: { entries, cursor: next, draft: current }, text: entries[next] };
  }
  if (cursor === 0) return null;
  const next = cursor - 1;
  return { state: { ...state, cursor: next }, text: entries[next] };
}

// Newer; past the newest restores the draft. null when not navigating.
export function down(state) {
  const { entries, cursor, draft } = state;
  if (cursor === null) return null;
  if (cursor >= entries.length - 1) return { state: { entries, cursor: null, draft: '' }, text: draft };
  const next = cursor + 1;
  return { state: { ...state, cursor: next }, text: entries[next] };
}
