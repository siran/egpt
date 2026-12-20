// voice.js — the composer's record button, messenger style: hold 🎤 to record, let go to SEND, slide left to cancel, slide up to LOCK
// (hands-free: 🗑 drops, ⏹ stops into a preview of play / ✕ / ➤, ➤ sends now). A tap is too short: it only shows "Hold to record".
// MediaRecorder, Opus in webm (ogg, or mp4 where that is all there is). The browser asks for the microphone itself (if it answers
// after the finger is up, that press is dropped); the app's WebView is granted it for the node's origin only.
import { h, showError } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

const TAP_MS = 300;       // a press shorter than this is a tap, not a recording
const CANCEL_PX = 80;     // slide left this far (while held) to cancel
const LOCK_PX = 60;       // slide up this far (while held) to lock
const HINT_MS = 1500;
const TYPES = [['audio/webm;codecs=opus', 'webm'], ['audio/ogg;codecs=opus', 'ogg'], ['audio/webm', 'webm'], ['audio/mp4', 'm4a']];

export const voiceSupported = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

// onVoice(file, seconds) takes the recording once it is released (or ➤ is pressed).
export function recorder({ onVoice }) {
  let rec = null, stream = null, chunks = [], began = 0, pressed = 0, ticker = null, mode = 'send', ready = null, url = null;
  let held = false, locked = false, gen = 0, x0 = 0, y0 = 0, tip = '', tipTimer = null;
  const label = h('span', { class: 'reclabel' });
  const hint = h('span', { class: 'rechint' });
  const lock = h('span', { class: 'reclock', hidden: true, 'aria-hidden': 'true' }, icon('lock'));
  const cancel = h('button', { type: 'button', class: 'icon', 'aria-label': t('Discard recording'), hidden: true, onclick: () => (rec ? stop('drop') : clear()) }, icon('x'));
  const halt = h('button', { type: 'button', class: 'icon', 'aria-label': t('Stop recording'), hidden: true, onclick: () => stop('preview') }, icon('square'));
  const send = h('button', { type: 'button', class: 'icon', 'aria-label': t('Send the voice note'), hidden: true, onclick: () => {
    if (rec) return stop('send');
    const r = ready; clear(); onVoice(r.file, r.seconds);
  } }, icon('send-horizontal'));
  let cancelIcon = 'x';
  const player = h('audio', { controls: true, hidden: true });
  const button = h('button', { type: 'button', class: 'icon recbtn', 'aria-label': t('Record a voice note'), title: t('Hold to record a voice note') }, icon('mic'));
  const el = h('span', { class: 'recorder' }, lock, label, hint, player, cancel, halt, send, button);
  const draw = () => {
    const s = Math.floor((Date.now() - began) / 1000);
    label.textContent = rec ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '';
    hint.textContent = rec && held && !locked ? t('‹ slide to cancel') : tip;
    button.hidden = !!ready || locked;
    el.classList.toggle('previewing', !!ready);   // app.css hides the rest of the composer row meanwhile
    el.classList.toggle('recording', !!rec);
    lock.hidden = !(rec && held && !locked);
    if (cancelIcon !== (ready ? 'x' : 'trash-2')) { cancelIcon = ready ? 'x' : 'trash-2'; cancel.replaceChildren(icon(cancelIcon)); }
    cancel.hidden = !(locked || ready);
    halt.hidden = !locked;
    send.hidden = !(locked || ready);
    player.hidden = !ready;
  };
  function clear() {
    if (url) URL.revokeObjectURL(url);
    ready = url = null;
    player.removeAttribute('src');
    draw();
  }
  function showTip(text) {
    tip = text;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { tip = ''; draw(); }, HINT_MS);
    draw();
  }
  // how a recording ends: 'send' (onVoice), 'preview' (play / ✕ / ➤) or 'drop'
  function stop(how) {
    held = false;
    if (!rec) return;
    mode = how;
    clearInterval(ticker);
    if (rec.state !== 'inactive') rec.stop();
  }
  async function start(my) {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (my !== gen || !held) { st.getTracks().forEach((t) => t.stop()); return; }   // let go before the microphone answered: a tap
      stream = st;
      const [type, ext] = TYPES.find(([t]) => MediaRecorder.isTypeSupported?.(t)) ?? [null, 'webm'];
      const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      chunks = [];
      mode = 'send';
      r.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      r.onstop = () => {
        const seconds = Math.round((Date.now() - began) / 1000);
        const mime = (r.mimeType || type || 'audio/webm').split(';')[0];
        stream.getTracks().forEach((t) => t.stop());
        rec = null;
        locked = false;
        clearInterval(ticker);
        draw();
        if (mode !== 'drop' && chunks.length) {
          const file = new File(chunks, `voice-${Date.now()}.${ext}`, { type: mime });
          if (mode === 'send') onVoice(file, seconds);
          else {
            ready = { file, seconds };
            url = URL.createObjectURL(file);
            player.src = url;
            draw();
          }
        }
        chunks = [];
      };
      rec = r;
      began = Date.now();
      r.start();
      ticker = setInterval(draw, 500);
      draw();
    } catch (e) { rec = null; held = false; draw(); showError(e); }
  }
  button.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || rec || ready || held) return;
    try { button.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
    held = true; locked = false; pressed = Date.now(); x0 = e.clientX; y0 = e.clientY;
    start(++gen);
  });
  button.addEventListener('pointermove', (e) => {
    if (!held || locked) return;
    if (e.clientX - x0 <= -CANCEL_PX) stop('drop');
    else if (rec && y0 - e.clientY >= LOCK_PX) { locked = true; draw(); }
  });
  button.addEventListener('pointerup', () => {
    if (!held) return;
    if (locked) { held = false; draw(); return; }
    const tap = !rec || Date.now() - pressed < TAP_MS;
    if (tap) { stop('drop'); showTip(t('Hold to record')); } else stop('send');
    held = false;
  });
  button.addEventListener('pointercancel', () => { if (held && !locked) stop('drop'); held = false; draw(); });
  button.addEventListener('contextmenu', (e) => e.preventDefault());   // a long press must not open the browser's menu
  return { el, dispose: () => { stop('drop'); clearTimeout(tipTimer); clear(); } };
}
