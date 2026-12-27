// liveness.mjs — the chat sees that a being is alive. Rides the spine's tick (STOP-first).
//   · A running turn: its placeholder shows the elapsed time; past the placeholder's edit window a status message takes over,
//     rolled each window and settled ✓ when the turn ends.
//   · Background work: one status per chat for every being's tasks there, always posted as a new message, never edited. It is
//     posted when a turn ends leaving work running, then when the task list changes (at most once per background_change_ms),
//     else every background_every_ms. With no work left, a last post says what finished; "done" only if all of it completed.
//     How a task ended is the CLI's own verdict, never the being's words. Child tasks nest under the agent that launched them;
//     shell commands are only counted, and one ending well is no news until the last post; ambient tasks are ignored.
//   · Work running ASK_AFTER_MS: the being is asked whether it is still needed; no answer → a line to the logging group. Nothing
//     is evicted or killed here.
import { STILL_THINKING } from '../dispatch-line.mjs';
import { elapsed } from './sender.mjs';

export const LIVENESS_EVERY_MS = 15_000;       // live messages' pulse; config liveness.every_ms
export const LIVENESS_BACKGROUND_EVERY_MS = 10 * 60_000;   // unchanged background status re-posted; config liveness.background_every_ms
export const LIVENESS_BACKGROUND_CHANGE_MS = 2 * 60_000;   // a change waits this long after the last status; config liveness.background_change_ms
export const ASK_AFTER_MS = 2 * 3_600_000;     // continuous background work this long → ask, once per interval
export const ASK_ANSWER_MS = 30 * 60_000;      // unanswered by then → the logging group

// By how the CLI said a task ended; unknown → ◦.
const ENDED = { completed: '✓ done:', failed: '✗ failed:', stopped: '⏹ stopped:' };
// The same as a work item's state (the app's and the node's work queue); unknown → ended.
export const STATE = { completed: 'done', failed: 'failed', stopped: 'stopped' };
// Whole minutes. Not sender's `elapsed`: stop-guard matches that one's shape.
const wholeMin = (ms) => Math.round(Math.max(0, ms) / 60_000);
const mins = (ms) => {
  const m = wholeMin(ms);
  return m < 1 ? '<1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const SHELL = 'local_bash';
// A shell command that ended and did not fail: held back while work still runs.
const quiet = (x) => x.taskType === SHELL && x.outcome?.status !== 'failed';

// A chat's tasks as its status says them, each labelled by its being unless all are `being`'s own (the one posting).
export function workOf(tasks, being, labelOf) {
  const own = tasks.every((t) => t.being === being);
  return tasks.map((t) => (own ? t.description : `${labelOf(t.being)} — ${t.description}`));
}

// `allBackground`: () => [{ being, surface, chatId, taskId, taskType?, parentTaskId?, ambient?, description, since }], every live
// task, in the chat a finished one would wake. `outcomeOf`: ({ being, chatId, taskId }) => { status, message } | null.
export function createLiveness({ sender, allBackground = null, outcomeOf = null, now, everyMs = () => LIVENESS_EVERY_MS, backgroundEveryMs = () => LIVENESS_BACKGROUND_EVERY_MS, backgroundChangeMs = () => LIVENESS_BACKGROUND_CHANGE_MS, stopped = () => false, labelOf = (b) => b, ask = null, report = null, format = null, note = () => {}, onTurn = () => {} }) {
  const turns = new Set();  // { out, being, ev, chat, auto, since, last, status }
  let turnSeq = 0;
  // A turn as a Work item, titled by the message (ev.line is the whole dispatch line, header first).
  const turnItem = (x, state = 'running', t = now()) => ({ id: x.id, kind: 'turn', being: x.being, chat: { surface: x.ev.surface ?? null, id: x.ev.chatId ?? null, title: x.ev.chatName ?? null },
    title: String(x.ev.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'turn', state, started_ts: x.since, minutes: Math.floor((t - x.since) / 60_000), ...(state === 'running' ? {} : { ended_ts: t }) });
  const tellTurn = (x, state) => { try { onTurn(turnItem(x, state)); } catch (e) { note(`liveness: onTurn threw — ${e?.message ?? e}`); } };
  const bg = new Map();  // chatId → { being, ev, chat, auto, reply, last, posted, changed, seen, done, quiet, asks }; `being` posts it
  const chatNames = new Map();  // for the logging-group line
  const names = (tasks) => tasks.map((t) => t.description).join('; ');
  const age = (tasks, t) => t - Math.min(...tasks.map((x) => x.since ?? t));
  const open = (e, label) => sender.open(e.chat, { being: e.being, status: label, auto: e.auto, origin: e.ev.chatId });
  const end = (out, text = null) => Promise.resolve(out?.end?.(text)).catch((err) => note(`liveness: could not settle a status — ${err?.message ?? err}`));
  // A task's identity across pulses.
  const keyOf = (x) => `${x.being}\0${x.taskId ?? x.description}\0${x.since}`;
  const kept = (x, t) => ({ being: x.being, taskId: x.taskId, taskType: x.taskType, parentTaskId: x.parentTaskId, description: x.description, since: x.since ?? t });
  // Ambient tasks are excluded, as the CLI's doc asks.
  const working = () => (allBackground?.() ?? []).filter((x) => !x.ambient);
  // `work`: { state, items: [{ title, state, minutes }] }, the same post as data, for the app.
  const say = (s, text, work) => Promise.resolve()
    .then(() => sender.post(s.chat, text, { being: s.being, auto: s.auto, ...s.reply, work }))
    .catch((err) => note(`liveness: could not post a status — ${err?.message ?? err}`));
  const why = (o) => (o?.status === 'failed' && o.message ? ` — ${o.message}` : '');
  // The chat's status: each task on its own line with how long it has run or took. The count includes nested ones.
  function post(s, running, t) {
    const live = new Set(running);
    // While work runs, a shell command that ended well waits for the last post.
    const held = running.length ? s.done.filter(quiet) : [];
    const listed = rollUp([...running, ...s.done.filter((x) => !held.includes(x))], live);
    const what = workOf(listed, s.being, labelOf);
    const parentOf = (x) => (x.parentTaskId ? listed.find((p) => p.being === x.being && p.taskId === x.parentTaskId) : undefined);
    const items = [];
    const line = (x, depth) => {
      const i = listed.indexOf(x);
      const mark = live.has(x) ? (depth ? 'running: ' : '• running: ') : `${ENDED[x.outcome?.status] ?? '◦ ended:'} `;
      const time = live.has(x) ? ` · ${mins(t - x.since)}` : x.rolled ? '' : ` · ${mins(x.ended - x.since)}`;
      items.push({ title: what[i], state: live.has(x) ? 'running' : STATE[x.outcome?.status] ?? 'ended', minutes: live.has(x) ? wholeMin(t - x.since) : x.rolled ? null : wholeMin(x.ended - x.since) });
      const under = listed.filter((c) => parentOf(c) === x).map((c) => line(c, depth + 1)).join('');
      return `\n${depth ? `${'  '.repeat(depth)}└ ` : ''}${mark}${what[i]}${time}${why(x.outcome)}${under}`;
    };
    const lines = listed.filter((x) => !parentOf(x)).map((x) => line(x, 0));
    const ok = s.done.every((x) => x.outcome?.status === 'completed'), failed = s.done.some((x) => x.outcome?.status === 'failed');
    const head = running.length ? `⚙️ background work (${running.length}):` : ok ? '✓ background work done:' : `${failed ? '⚠️ ' : ''}background work ended:`;
    s.posted = t;
    s.changed = false;
    s.done = held;
    return say(s, `${head}${lines.join('')}`, { state: running.length ? 'running' : ok ? 'done' : 'ended', items });
  }

  // Shell commands of one level, being and ending (not failed) become one counted line. `live` gains a running one.
  function rollUp(listed, live) {
    const parentOf = (x) => (x.parentTaskId ? listed.find((p) => p.being === x.being && p.taskId === x.parentTaskId) : undefined);
    const groupOf = (x) => (x.taskType === SHELL && x.outcome?.status !== 'failed' ? `${x.being}\0${parentOf(x)?.taskId ?? ''}\0${live.has(x) ? '•' : x.outcome?.status}` : null);
    const groups = new Map();
    for (const x of listed) if (groupOf(x)) groups.set(groupOf(x), [...(groups.get(groupOf(x)) ?? []), x]);
    return listed.flatMap((x) => {
      const g = groups.get(groupOf(x));
      if (!g) return [x];
      if (g[0] !== x) return [];
      const one = { being: x.being, parentTaskId: parentOf(x)?.taskId, description: `${g.length} ${live.has(x) ? 'background ' : ''}command${g.length === 1 ? '' : 's'}`, since: Math.min(...g.map((y) => y.since)), outcome: x.outcome, rolled: true };
      if (live.has(x)) live.add(one);
      return [one];
    });
  }

  // Pulse `out`; past its edit window, freeze it and open a fresh status.
  function roll(out, e, label, ms) {
    if (out && out.pulse?.(ms, label) !== false) return out;
    if (out) end(out);
    return open(e, label);
  }

  function unanswered(a) {
    if (a.reported || stopped()) return;
    a.reported = true;
    note(`liveness: ${a.text}`);
    const out = format ? format('background_unanswered', a.vars) : a.text;  // format: system_messages (null = blanked)
    if (report && out) Promise.resolve(report(out)).catch((err) => note(`liveness: logging group refused the line — ${err?.message ?? err}`));
  }

  // `tasks` are `being`'s own in the chat of status `s`.
  function maybeAsk(s, being, tasks, t) {
    const a = s.asks.get(being);
    const ms = age(tasks, t);
    const { surface, chatId } = s.ev;
    if (!ask || ms < ASK_AFTER_MS || (a && (!a.settled || t - a.at < ASK_AFTER_MS))) return;
    if ([...turns].some((x) => x.being === being && x.ev.chatId === chatId)) return;
    const what = names(tasks);
    const vars = { being: labelOf(being), chat: chatNames.get(chatId) ?? chatId, what, elapsed: elapsed(ms) };
    const rec = { at: t, settled: false, reported: false, vars, text: `${vars.being} in ${vars.chat}: background task(s) ${what} running ${vars.elapsed}, the being did not answer whether they are still needed.` };
    s.asks.set(being, rec);
    note(`liveness: ${being}/${chatId} — background task(s) ${what} running ${elapsed(ms)}, asking whether still needed`);
    const line = `Your background task(s) ${what} have been running for ${elapsed(ms)}. Are they still necessary? Stop any that aren't, and report.`;
    Promise.resolve(ask({ being, surface, chatId, summaries: tasks.map((x) => x.description), line }))
      .then((answered) => answered === true, () => false)
      .then((ok) => { rec.settled = true; if (!ok) unanswered(rec); });
  }

  function tick() {
    const t = now();
    const every = everyMs();
    for (const x of turns) {
      if (t - x.last < every) continue;
      x.last = t;
      if (!x.status && x.out.pulse?.(t - x.since) !== false) continue;
      x.status = roll(x.status, x, STILL_THINKING, t - x.since);
    }
    let all = null;
    for (const [chatId, s] of bg) {
      if (t - s.last < every) continue;
      s.last = t;
      all ??= working();
      const tasks = all.filter((x) => x.chatId === chatId);
      const live = new Set(tasks.map(keyOf));
      // Gone from the list: the CLI reported how it ended before dropping it.
      for (const [k, x] of s.seen) {
        if (live.has(k)) continue;
        const ended = { ...x, ended: t, outcome: outcomeOf?.({ being: x.being, chatId, taskId: x.taskId }) ?? null };
        s.seen.delete(k);
        s.done.push(ended);
        if (!quiet(ended)) s.changed = true;
      }
      // A shell command starting is no reason to post.
      for (const x of tasks) if (!s.seen.has(keyOf(x))) { s.seen.set(keyOf(x), kept(x, t)); if (x.taskType !== SHELL) s.changed = true; }
      if (!tasks.length) {
        // One quiet pulse first (a wake may be on its way), and not while a turn runs here.
        if (!s.quiet || [...turns].some((x) => x.ev.chatId === chatId)) { s.quiet = true; continue; }
        bg.delete(chatId);
        post(s, [], t);
        continue;
      }
      s.quiet = false;
      if ((s.changed && t - s.posted >= backgroundChangeMs()) || t - s.posted >= backgroundEveryMs()) post(s, tasks.map((x) => s.seen.get(keyOf(x))), t);
      for (const being of new Set(tasks.map((x) => x.being))) maybeAsk(s, being, tasks.filter((x) => x.being === being), t);
    }
    for (const s of bg.values()) for (const a of s.asks.values()) if (!a.settled && t - a.at >= ASK_ANSWER_MS) unanswered(a);
  }

  return {
    tick() { try { tick(); } catch (err) { note(`liveness: tick failed — ${err?.message ?? err}`); } },
    // Turns in flight, as Work items.
    liveTurns() { return [...turns].map((x) => turnItem(x)); },
    // The placeholder is pulsed until the turn ends.
    turnStarted({ out, being, ev, chat, auto = false }) {
      const x = { id: `turn:${++turnSeq}`, out, being, ev, chat, auto, since: now(), last: now(), status: null };
      turns.add(x);
      tellTurn(x, 'running');
      if (ev.chatName) chatNames.set(ev.chatId, ev.chatName);
      return x;
    },
    // Settles the overflow status; background work left running gets the chat's one status.
    turnEnded(x) {
      if (!x || !turns.delete(x)) return;
      tellTurn(x, 'done');
      const t = now();
      if (x.status) end(x.status, `✓ ${elapsed(t - x.since)}`);
      const chatId = x.ev.chatId;
      if (bg.has(chatId) || stopped()) return;
      const tasks = working().filter((task) => task.chatId === chatId);
      if (!tasks.length) return;
      const reply = { replyTo: x.out?.confirmedId ?? null, replyIn: x.out?.confirmedIn ?? null };  // the turn's own message, where it was said
      const s = { being: x.being, ev: x.ev, chat: x.chat, auto: x.auto, reply, last: t, posted: t, changed: false, seen: new Map(), done: [], quiet: false, asks: new Map() };
      for (const task of tasks) s.seen.set(keyOf(task), kept(task, t));
      bg.set(chatId, s);
      post(s, tasks.map((task) => s.seen.get(keyOf(task))), t);
      note(`liveness: ${x.being}/${chatId} — background task(s) ${workOf(tasks, x.being, labelOf).join('; ')} still running, status posted`);
    },
    // A /standdown ended the chat's work: its line replaces the status. False: there was none (the caller says it).
    async endStatus(chatId, text) {
      const s = bg.get(chatId);
      if (!s) return false;
      bg.delete(chatId);
      const tasks = [...s.seen.values()], what = workOf(tasks, s.being, labelOf);
      await say(s, text, { state: 'ended', items: tasks.map((x, i) => ({ title: what[i], state: 'stopped', minutes: wholeMin(now() - x.since) })) });
      return true;
    },
  };
}
