// voicebuttons.js — one-tap voice notes to a being's own chat: the round buttons beside the chat list's +, the
// microphone on a being's row in New chat, the recording bar both share, and which beings have a button (per device).
import { api, newId } from './api.js';
import { h, header, showError, toaster } from './dom.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { recorder, voiceSupported } from './voice.js';
import { add, outbox, watch } from './uploads.js';

const KEY = 'egpt-voice-buttons';
const nameOf = (b) => b.name || b.handle;
const label = (b) => t('Record a voice note to {name}', { name: nameOf(b) });
export const ownChat = (chats, handle) => chats?.find((c) => !c.conversation && c.kind !== 'dm' && c.being === handle)?.id ?? null;

// [{ being: handle, chat: its own chat's id }]; the chat is made when the button is turned on, so a note can be queued
// with the node away.
export function voiceButtons() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x) => typeof x?.being === 'string') : [];
  } catch (e) { showError(e); return []; }
}
function keep(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { showError(e); }
  window.dispatchEvent(new Event('egpt-voice-buttons'));
}

const sent = new Set();   // ids of this page's notes: their "Sent" is said once

// The recording bar and what is said of a note. take(being, from): records; being.chat, when known, spares the request.
// watch(beings): says what has not reached their chats. onTaking(bool): the bar came or went.
export function voiceNotes({ toast, open, onTaking = () => {} }) {
  const bar = h('div', { class: 'voicebar', role: 'group', hidden: true });
  const watched = new Map();   // chat id → stop watching
  let taking = null, gone = false;
  function say(chat, name, item, kind) {
    if (!item.button) return;
    const action = [t('Open'), () => open(chat)];
    if (kind === 'sent') { if (sent.delete(item.id)) toast.say(t('Sent to {name}', { name }), { action }); }
    else if (kind !== 'change') return;
    else if (item.state === 'failed') toast.say(t('Not sent to {name}: {error}', { name, error: item.error }), { action, stay: true });
    else if (item.state === 'waiting') toast.say(t('The voice note to {name} is sent when the node answers.', { name }), { action });
  }
  function follow(chat, name) {
    if (gone || watched.has(chat)) return;
    watched.set(chat, watch(chat, (kind, item) => say(chat, name, item, kind)));
    for (const item of outbox(chat)) if (item.state === 'failed' || item.state === 'waiting') say(chat, name, item, 'change');
  }
  function end() {
    if (!taking) return;
    const { from } = taking;
    taking = null;
    bar.hidden = true;
    bar.replaceChildren();
    window.removeEventListener('keydown', onKey, true);
    onTaking(false);
    from?.focus?.();
  }
  // Dropped, not sent.
  function cancel() {
    if (!taking) return false;
    taking.rec.dispose();
    end();
    return true;
  }
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); cancel(); } };
  function take(b, from) {
    if (taking) return;
    const name = nameOf(b);
    // Asked while recording; with no answer there is nowhere to queue the note, so it ends here.
    const chat = b.chat ? null : api('chats', { method: 'POST', body: { being: b.handle } }).then((c) => c.id);
    const note = (id, file) => {
      follow(id, name);
      const msg = newId();
      sent.add(msg);
      add(id, { file, text: '', id: msg, voice: true, button: b.handle });
    };
    const mine = { from };
    mine.rec = recorder({
      preview: false,
      onVoice: (file) => (chat ? chat.then((id) => note(id, file), showError) : note(b.chat, file)),
      onEnd: () => { if (taking === mine) end(); },
      onError: (e) => showError(e?.name === 'NotAllowedError' ? new Error(t('Microphone permission was refused. Allow it for this page to record.')) : e),
    });
    taking = mine;
    chat?.catch((e) => { if (taking !== mine) return; cancel(); showError(e); });
    bar.setAttribute('aria-label', t('Recording for {name}', { name }));
    bar.replaceChildren(h('span', { class: 'avatar', 'aria-hidden': 'true' }, b.emoji || '•'), h('span', { class: 'title' }, name), mine.rec.el);
    bar.hidden = false;
    toast.hide();
    window.addEventListener('keydown', onKey, true);
    onTaking(true);
    mine.rec.begin();
  }
  return { bar, take, cancel, watch: (beings) => beings.forEach((b) => b.chat && follow(b.chat, nameOf(b))),
    dispose() { gone = true; cancel(); for (const stop of watched.values()) stop(); watched.clear(); } };
}

// The chat list's round buttons, in the order of the node's beings; fab: the + beside them, away while recording.
export function voiceDock({ toast, open, fab }) {
  const strip = h('div', { class: 'voicefabs', role: 'group', 'aria-label': t('Voice buttons'), hidden: true,
    onwheel: (e) => { if (!e.deltaY || strip.scrollWidth <= strip.clientWidth) return; e.preventDefault(); strip.scrollLeft += e.deltaY; } });
  let drawn = '[]', any = false, busy = false;
  const show = () => { strip.hidden = busy || !any; fab.hidden = busy; };
  const notes = voiceNotes({ toast, open, onTaking: (on) => { busy = on; show(); } });
  function draw(beings, chats) {
    const chosen = new Map(voiceButtons().map((x) => [x.being, x.chat]));
    const list = !voiceSupported() ? [] : beings.filter((b) => chosen.has(b.handle))
      .map((b) => ({ handle: b.handle, name: b.name, emoji: b.emoji, chat: ownChat(chats, b.handle) ?? chosen.get(b.handle) }));
    const now = JSON.stringify(list);
    if (now === drawn) return;
    drawn = now;
    any = list.length > 0;
    strip.replaceChildren(...list.map((b) => h('button', { type: 'button', class: 'voicefab', 'aria-label': label(b), title: label(b), onclick: (e) => notes.take(b, e.currentTarget) },
      h('span', { 'aria-hidden': 'true' }, b.emoji || '•'), h('span', { class: 'micmark', 'aria-hidden': 'true' }, icon('mic')))));
    show();
    notes.watch(list);
  }
  return { strip, bar: notes.bar, draw, cancel: notes.cancel, dispose: notes.dispose };
}

// A being row's microphone (New chat); null where the browser cannot record.
export const rowMic = (b, take) => (voiceSupported()
  ? h('button', { type: 'button', class: 'rowmic', 'aria-label': label(b), title: label(b), onclick: (e) => take(b, e.currentTarget) }, icon('mic'))
  : null);

// The settings card: each being of this node on or off.
export function voiceButtonsCard(beings) {
  const card = h('div', { class: 'card voicecard' });
  let busy = false;
  const draw = () => {
    const on = voiceButtons();
    const toggle = async (b) => {
      if (busy) return;
      if (on.some((x) => x.being === b.handle)) { keep(voiceButtons().filter((x) => x.being !== b.handle)); return draw(); }
      busy = true;
      try {
        const { id } = await api('chats', { method: 'POST', body: { being: b.handle } });
        keep([...voiceButtons().filter((x) => x.being !== b.handle), { being: b.handle, chat: id }]);
      } catch (e) { showError(e); } finally { busy = false; draw(); }
    };
    card.replaceChildren(h('h2', {}, t('Voice buttons')),
      h('p', { class: 'muted small' }, !voiceSupported() ? t('This browser cannot record audio.') : t('A button beside + in the chat list: tap, speak, send. Kept on this device.')),
      ...(!voiceSupported() ? [] : beings.map((b) => {
        const is = on.some((x) => x.being === b.handle);
        return h('div', { class: 'row flat' }, h('span', { class: 'avatar' }, b.emoji || '•'),
          h('span', { class: 'grow' }, h('span', { class: 'title' }, nameOf(b)), h('span', { class: 'sub' }, b.handle)),
          h('button', { type: 'button', class: is ? 'btn primary' : 'btn', 'data-voice': b.handle, 'aria-pressed': String(is), 'aria-label': t('Voice button for {name}', { name: nameOf(b) }), onclick: () => toggle(b) }, is ? t('On') : t('Off')));
      })));
  };
  draw();
  return card;
}

// #/voice-buttons: the card alone, from the list's ⋮.
export function voiceButtonsView() {
  const body = h('div', { class: 'cards' }, h('p', { class: 'muted pad' }, t('Loading…')));
  let gone = false;
  api('status').then((s) => { if (!gone) body.replaceChildren(voiceButtonsCard(s.beings ?? [])); }).catch((e) => { if (!gone) showError(e); });
  return { el: h('section', { class: 'view' }, header(t('Voice buttons'), { back: '#/' }), h('div', { class: 'scroll' }, body)), dispose() { gone = true; } };
}
