// The editor's local commands; everything else is forwarded to the spine verbatim.
//   /theme [next|prev|<name>], /clear, /exit (quits the editor only, never the spine)
//   h | help | ?   forwarded as /help, only as the whole line (a leading word can address a being)
export function routeCommand(line) {
  const raw = String(line ?? '');
  const trimmed = raw.trim();
  if (trimmed === 'h' || trimmed === 'help' || trimmed === '?') return { action: 'forward', text: '/help' };
  const word = trimmed.split(/\s+/)[0];
  switch (word) {
    case '/exit':  return { action: 'exit' };
    case '/clear': return { action: 'clear' };
    case '/theme': return { action: 'theme', arg: raw.trim().slice('/theme'.length).trim() };
    default:       return { action: 'forward', text: raw };
  }
}
