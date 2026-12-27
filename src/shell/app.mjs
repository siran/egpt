// The editor's Ink view; it only draws (transport: spine-link.mjs, compose: input.mjs, commands:
// commands.mjs). TTY-bound, so not unit-tested: keep it thin. No JSX: plain createElement.
import React from 'react';
import { render, Box, Text, Static, useInput, useApp } from 'ink';
import { loadTheme } from '../tools/theme.mjs';
import * as edit from './input.mjs';
import * as hist from './history.mjs';
import { routeCommand } from './commands.mjs';
import { notDeliveredMessage } from './delivery.mjs';

const { createElement: h, useState, useEffect, Fragment } = React;

let _idc = 0;
const nextId = () => `i${++_idc}`;
const pad2 = (n) => String(n).padStart(2, '0');
const hhmm = (ts) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

// Stable over the item list so Ink's <Static> emits only the new tail.
function dayLabel(d) {
  const key = d.toDateString();
  if (key === new Date().toDateString()) return 'Today';
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (key === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });
}
function withDaySeparators(items) {
  const out = []; let last = null;
  for (const it of items) {
    const key = new Date(it.ts).toDateString();
    if (key !== last) { out.push({ id: `day-${key}`, _sep: true, body: dayLabel(new Date(it.ts)) }); last = key; }
    out.push(it);
  }
  return out;
}

// One transcript row or day separator. An `egpt` reply already carries its persona stamp, so it
// gets no author line; `error` is kept loud.
function renderItem(T, it) {
  if (it._sep) return h(Box, { key: it.id, marginTop: 1 }, h(Text, { color: T.meta }, `── ${it.body} ──`));
  if (it.author === 'egpt') {
    return h(Box, { key: it.id, flexDirection: 'column', marginBottom: 1 },
      h(Text, { color: T.meta }, `(${hhmm(it.ts)})`),
      ...String(it.body).split('\n').map((line, i) => h(Text, { key: i, color: T.authorBrain }, line || ' ')));
  }
  const isSystem = it.author === 'system';
  const isYou = it.author === 'you';
  const isError = it.author === 'error';
  const emoji = isYou ? '🦅' : isError ? '⚠️' : '🧠';
  const label = isYou ? 'you' : isError ? 'error' : isSystem ? 'shell' : 'egpt';
  const color = isYou ? T.authorYou : isError ? T.error : isSystem ? T.authorSystem : T.authorBrain;
  return h(Box, { key: it.id, flexDirection: 'column', marginBottom: 1 },
    h(Text, { color, bold: true }, `${emoji} ${label} `, h(Text, { color: T.meta }, `(${hhmm(it.ts)})`)),
    ...String(it.body).split('\n').map((line, i) =>
      h(Text, { key: i, italic: isSystem, bold: isError, color: isSystem ? T.systemBody : isError ? T.error : undefined }, line || ' ')));
}

// The live streaming frame, redrawn in place above the composer. Not dimmed: it is being read.
function renderLive(T, live) {
  return h(Box, { flexDirection: 'column', marginBottom: 1 },
    ...String(live.text).split('\n').map((line, i) =>
      h(Text, { key: i, color: T.authorBrain }, line || ' ')));
}

// History recall: the cursor lands at the end.
function stateFromText(t) {
  const lines = String(t).split('\n');
  return { lines, row: lines.length - 1, col: lines[lines.length - 1].length };
}

// Ctrl+D submits, Enter is a newline. ↑/↓ recall history only when the cursor cannot move further
// (edit.up/down return the same object). `history` ({ entries, record }) persists across sessions.
function MultiLineInput({ onSubmit, history }) {
  const [st, setSt] = useState(edit.empty());
  const [hbuf, setHbuf] = useState(() => hist.fromEntries(history?.entries));
  useInput((input, key) => {
    if (key.ctrl && input === 'd') {
      const t = edit.text(st);
      if (t.trim()) { onSubmit(t); setHbuf(hist.push(hbuf, t)); history?.record?.(t); }
      setSt(edit.empty());
      return;
    }
    if (key.return) return setSt(edit.newline(st));
    if (key.backspace || key.delete) return setSt(edit.backspace(st));
    if (key.leftArrow && (key.ctrl || key.meta)) return setSt(edit.wordLeft(st));
    if (key.rightArrow && (key.ctrl || key.meta)) return setSt(edit.wordRight(st));
    if (key.leftArrow) return setSt(edit.left(st));
    if (key.rightArrow) return setSt(edit.right(st));
    if (key.upArrow) {
      const moved = edit.up(st);
      if (moved !== st) return setSt(moved);
      const r = hist.up(hbuf, edit.text(st));
      if (!r) return;
      setHbuf(r.state);
      return setSt(stateFromText(r.text));
    }
    if (key.downArrow) {
      const moved = edit.down(st);
      if (moved !== st) return setSt(moved);
      const r = hist.down(hbuf);
      if (!r) return;
      setHbuf(r.state);
      return setSt(stateFromText(r.text));
    }
    if (key.ctrl && input === 'a') return setSt(edit.home(st));
    if (key.ctrl && input === 'e') return setSt(edit.end(st));
    if (!input || key.ctrl || key.meta) return;
    setSt(edit.insert(st, input));
  });
  return h(Box, { flexDirection: 'column' },
    ...st.lines.map((line, i) => {
      const cursor = i === st.row ? st.col : -1;
      const before = cursor >= 0 ? line.slice(0, cursor) : line;
      const ch = cursor >= 0 ? (line[cursor] || ' ') : '';
      const after = cursor >= 0 ? line.slice(cursor + 1) : '';
      return h(Text, { key: i }, i === 0 ? '> ' : '  ', before,
        cursor >= 0 ? h(Text, { inverse: true }, ch) : '', after);
    }));
}

function App({ link, themes, initialTheme, onError, history }) {
  const { exit } = useApp();
  const [items, setItems] = useState([]);
  const [live, setLive] = useState(null);  // the streaming line: { text } or null
  const [header, setHeader] = useState('');  // the status header the spine sends
  const [themeName, setThemeName] = useState(initialTheme);
  const [T, setT] = useState(loadTheme(initialTheme));

  const add = (author, body) => setItems(prev => [...prev, { id: nextId(), ts: Date.now(), author, body: String(body) }]);

  useEffect(() => {
    // A streaming frame replaces the live line; a final one is committed. `header` may ride any
    // frame, including one with no text.
    link.onSpineMessage(m => {
      // A header arrives on every (re)connect; the spine may have restarted, so a leftover live
      // line would stay stuck: drop it here.
      if (m.header != null) {
        setHeader(m.header);
        setLive(prev => {
          if (prev) add('system', 'spine reconnected — a pending reply was dropped');
          return null;
        });
      }
      if (!m.text && !m.streaming) return;
      if (m.streaming) { setLive({ text: m.text }); return; }
      setLive(null);
      add('egpt', m.text);
    });
    // Faults from the onLog sink show as error rows.
    onError?.(m => add('error', m));
  }, []);

  // Ctrl+C quits the editor only.
  useInput((input, key) => { if (key.ctrl && input === 'c') { try { link.stop(); } catch {} exit(); } });

  const applyTheme = (arg) => {
    const idx = themes.indexOf(themeName);
    let name = themeName;
    if (arg === '' || arg === 'next') name = themes[(idx + 1) % themes.length];
    else if (arg === 'prev') name = themes[(idx - 1 + themes.length) % themes.length];
    else if (themes.includes(arg)) name = arg;
    else { add('system', `unknown theme '${arg}'. available: ${themes.join(', ')}`); return; }
    setThemeName(name); setT(loadTheme(name)); add('system', `theme → ${name}`);
  };

  const submit = (line) => {
    const r = routeCommand(line);
    if (r.action === 'exit') { try { link.stop(); } catch {} exit(); return; }
    if (r.action === 'clear') { setItems([]); return; }
    if (r.action === 'theme') { applyTheme(r.arg); return; }
    add('you', r.text);
    const wasConnected = link.isConnected;
    if (!link.send(r.text)) add('error', notDeliveredMessage(wasConnected));
  };

  // No connection chrome beyond the header: a send that cannot be delivered says so then.
  return h(Fragment, null,
    h(Box, { flexDirection: 'column' }, h(Text, { color: T.statusBrand }, header)),
    h(Static, { items: withDaySeparators(items) }, (it) => renderItem(T, it)),
    h(Box, { flexDirection: 'column', marginTop: 1 },
      live ? renderLive(T, live) : null,
      h(MultiLineInput, { onSubmit: submit, history })));
}

// exitOnCtrlC: false so our handler runs. Returns the Ink instance.
export function runApp({ link, themes, initialTheme = 'catppuccin', onError, history }) {
  return render(h(App, { link, themes, initialTheme, onError, history }), { exitOnCtrlC: false });
}
