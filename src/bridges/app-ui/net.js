// net.js — a conversation's network (its surface) as a small inline icon, drawn here.
import { h } from './dom.js';

const S = 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"';
const NETS = {
  whatsapp: ['WhatsApp', `<path ${S} d="M8 1.8a6.2 6.2 0 0 0-5.3 9.4L1.8 14.2l3.1-.8A6.2 6.2 0 1 0 8 1.8z"/><path d="M5.6 5.4c.3 2.2 2.4 4.2 4.7 4.6l.8-1.2-1.6-.8-.7.6c-.8-.3-1.5-1-1.8-1.8l.6-.7-.8-1.6z" fill="currentColor"/>`],
  telegram: ['Telegram', '<path d="M14.4 2.2 1.6 7.3l3.8 1.5 1.3 4 2-2.2 3.3 2.4zM5.4 8.8l6.6-4.5-5.3 5.6" fill="currentColor"/>'],
  app: ['App', `<rect ${S} x="4" y="1.8" width="8" height="12.4" rx="2"/><circle cx="8" cy="11.8" r=".9" fill="currentColor"/>`],
  matrix: ['Matrix', `<path ${S} d="M5 2H2.6v12H5M11 2h2.4v12H11"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/>`],
};
const OTHER = `<path ${S} d="M2 3h12v8H7l-3 3v-3H2z"/>`;

export const netKey = (surface) => Object.keys(NETS).find((k) => String(surface ?? '').startsWith(k)) ?? 'other';
export const netLabel = (surface) => NETS[netKey(surface)]?.[0] ?? String(surface || 'other').replace(/^./, (c) => c.toUpperCase());
export const netIcon = (surface) => h('span', { class: `net ${netKey(surface)}`, role: 'img', title: netLabel(surface), 'aria-label': netLabel(surface),
  html: `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">${NETS[netKey(surface)]?.[1] ?? OTHER}</svg>` });
// The chats of { ts, chat: { id, title } } items, the latest first; same-named ones are told apart by network.
export const chatKey = (i) => i.chat?.id || i.chat?.title || null;
export function chatsOf(items) {
  const seen = [...new Map([...items].sort((a, b) => a.ts - b.ts).filter((i) => i.chat?.title?.trim()).map((i) => [chatKey(i), i])).values()].sort((a, b) => b.ts - a.ts);
  const net = (id) => (id?.includes('/') ? netLabel(id.split('/')[0]) : 'App');
  return seen.map((i) => ({ key: chatKey(i), label: seen.some((o) => o !== i && o.chat.title === i.chat.title) ? `${i.chat.title} · ${net(i.chat.id)}` : i.chat.title }));
}
