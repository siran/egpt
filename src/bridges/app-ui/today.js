// today.js — #/today: what needs the operator now.
import { api } from './api.js';
import { h, header, dayKey, refreshing, showError, inAndroid } from './dom.js';
import { t, locale } from './i18n.js';
import { loadSeen, firstUse, freshCount, markSeen, tellAllRead, syncMarks, onMarks, hearMarks } from './unread.js';
import { itemsOf, chatRow, doorOf, nodeSwitch } from './chats.js';
import { archiveStore } from './archive.js';
import { pendingView, liveList, taskStore, taskRow, byRank, clocks } from './work.js';
import { diarySection } from './diary.js';

const SHOWN = 5;

function section(title, body, link, action = null) {
  const count = h('span', { class: 'n' }, '0');
  return { count, el: h('div', { class: 'tsec' }, h('h2', {}, title, count), action, body, link) };
}
const setCount = (s, n) => s.count.replaceChildren(String(n));

export function todayView() {
  const date = new Date().toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' });

  const pending = pendingView({ limit: SHOWN, onCount: (n) => setCount(waiting, n) });   // called after its first read
  const waiting = section(t('Waiting for you'), pending.el, h('a', { class: 'more', href: '#/pending' }, t('See all')));

  const list = h('div', { class: 'card list2' }, h('p', { class: 'muted' }, t('Loading…')));
  const marks = loadSeen(), archive = archiveStore();
  let news = [];
  const readAll = h('button', { type: 'button', class: 'markall', hidden: true, onclick: () => {
    for (const i of news) markSeen(i.key, i.in);   // every unread chat in the count, not only the rows shown
    Object.assign(marks, loadSeen());
    drawNew();
    tellAllRead();
  } }, t('Mark all as read'));
  const fresh = section(t('New|today'), list, null, readAll);
  let gone = false;
  const open = async (i) => { try { const href = await doorOf(i); if (!gone) location.assign(href); } catch (e) { showError(e); } };
  let items = [];
  const drawNew = () => {
    news = items.filter((i) => !archive.has(i.key) && freshCount(marks, i.key, i.in)).sort((a, b) => b.last_ts - a.last_ts);
    setCount(fresh, news.length);
    readAll.hidden = !news.length;
    list.replaceChildren(...(news.length ? news.slice(0, SHOWN).map((i) => chatRow(i, marks, { open })) : [h('p', { class: 'muted' }, t('Nothing new.'))]),
      ...(news.length > SHOWN ? [h('a', { class: 'more', href: '#/' }, t('See {n} more', { n: news.length - SHOWN }))] : []));
  };
  const stopNew = refreshing(15_000, async () => {
    try {
      const shared = syncMarks();
      const [chats, convs] = await Promise.all([api('chats'), api('conversations')]);
      if (gone) return;
      items = itemsOf(chats, convs);
      if (loadSeen().init || await shared !== 'away') {
        Object.assign(marks, loadSeen());
        firstUse(marks, items);
      }
      if (gone) return;
      drawNew();
    } catch (e) { if (!gone) showError(e); }
  });

  const unheard = onMarks(() => { Object.assign(marks, loadSeen()); drawNew(); });

  const rows = h('div', { class: 'card' }, h('p', { class: 'muted' }, t('Loading…')));
  const did = section(t('What the beings did'), rows, h('a', { class: 'more', href: '#/work' }, t('See all')));
  const tasks = taskStore(), clock = clocks();
  const draw = () => {
    const today = dayKey(Date.now());
    const mine = [...tasks.items.values()].filter((x) => x.state === 'running' || (x.ended_ts && dayKey(x.ended_ts) === today)).sort(byRank);
    setCount(did, mine.length);
    clock.clear();
    rows.replaceChildren(...(mine.length ? mine.slice(0, SHOWN).map((x) => taskRow(x, clock, true)) : [h('p', { class: 'muted' }, t('No background work.'))]));
  };
  const stopWork = liveList(() => { tasks.reading(); return 'node/work'; }, (ev) => { if (hearMarks(ev) || !ev.node_work) return; tasks.tell(ev.node_work); draw(); }, (l) => { tasks.read(l); draw(); }, '?node_work=1&seen=1');
  const timer = setInterval(draw, 30_000);

  const diary = inAndroid() ? null : diarySection();
  const sections = [waiting.el, fresh.el, did.el];
  if (diary) sections.push(diary.el);
  const el = h('section', { class: 'view today' }, header([nodeSwitch() ?? t('Today'), ' ', h('span', { class: 'tag' }, date)], { back: '#/' }),
    h('div', { class: 'scroll' }, h('div', { class: 'cards' }, sections)));
  return { el, back: () => diary?.back() ?? false, dispose() { gone = true; pending.dispose(); stopNew(); stopWork(); unheard(); clock.dispose(); clearInterval(timer); diary?.dispose(); } };
}
