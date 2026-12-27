// The chat header's dropdown on the tests' fake DOMs: opened afresh by the name's tap, its rows read.
const tap = (el) => el.dispatchEvent(new Event('click', { cancelable: true }));
export const chatName = (v) => v.el.find((e) => e.className === 'chatname');
export const dropdown = (v) => v.el.find((e) => e.className === 'pressmenu dropdown');
export function menuRows(v) {
  if (!dropdown(v).hidden) tap(chatName(v));
  tap(chatName(v));
  return dropdown(v).kids;
}
// The row with that icon, or undefined.
export const menuRow = (v, icon) => menuRows(v).find((b) => b.find((e) => e['data-icon'] === icon));
export const choose = (v, icon) => tap(menuRow(v, icon));
// What the Work row says, as a badge would: hidden with no row; its mark and first words.
export function workBadge(v) {
  const said = () => menuRows(v).map((b) => b.find((e) => e.className === 'worksaid')).find(Boolean);
  return {
    get hidden() { return !said(); },
    text() { const s = said(); return `${s.kids[0].text()} ${s.find((e) => e.className === 'sub').text().split(' · ')[0]}`; },
  };
}
// The chats list's ⋮ and its rows (a row's first child is its label).
export const listMenu = (v) => v.el.all((e) => e.className === 'pressmenu dropdown topmenu')[0];
export const menuButton = (v) => v.el.all((e) => e.className === 'icon menubtn')[0];
export function openMenu(v) {
  if (!listMenu(v).hidden) tap(menuButton(v));
  tap(menuButton(v));
  return listMenu(v).kids;
}
export const menuItem = (v, label) => openMenu(v).find((b) => b.kids[0]?.text?.() === label);
export const said = (item) => item.kids[1]?.text() ?? '';
export const SORT_NAMES = { recent: 'Recent', name: 'A–Z', network: 'Network' };
export function sortBy(v, k) {
  tap(menuItem(v, 'Sort'));
  tap(listMenu(v).kids.find((b) => b.kids[0]?.text?.() === SORT_NAMES[k]));
}
export const sortSaid = (v) => Object.keys(SORT_NAMES).find((k) => said(menuItem(v, 'Sort')).startsWith(SORT_NAMES[k]));
