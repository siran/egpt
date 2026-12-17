// voice.js — the composer's record button: tap (or hold) 🎤 to record, tap ⏹ (or let go after a hold) to send it as a voice note,
// ✕ to drop it. MediaRecorder, Opus in webm (ogg, or mp4 where that is all there is). The browser asks for the microphone
// itself; the app's WebView is granted it for the node's origin only.
import { h, showError } from './dom.js';

const HOLD_MS = 500;   // a press this long records only while it is held
const TYPES = [['audio/webm;codecs=opus', 'webm'], ['audio/ogg;codecs=opus', 'ogg'], ['audio/webm', 'webm'], ['audio/mp4', 'm4a']];

export const voiceSupported = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

// onVoice(file, seconds) takes the recording.
export function recorder({ onVoice }) {
  let rec = null, stream = null, chunks = [], began = 0, pressed = 0, ticker = null, cancelled = false;
  const label = h('span', { class: 'reclabel' });
  const cancel = h('button', { type: 'button', class: 'icon', 'aria-label': 'Discard recording', hidden: true, onclick: () => stop(true) }, '✕');
  const button = h('button', { type: 'button', class: 'icon', 'aria-label': 'Record a voice note', title: 'Record a voice note' }, '🎤');
  const el = h('span', { class: 'recorder' }, button, label, cancel);
  const draw = () => {
    const s = Math.floor((Date.now() - began) / 1000);
    label.textContent = rec ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '';
    button.textContent = rec ? '⏹' : '🎤';
    button.setAttribute('aria-label', rec ? 'Send the voice note' : 'Record a voice note');
    cancel.hidden = !rec;
  };
  function stop(drop = false) {
    if (!rec) return;
    cancelled = drop;
    clearInterval(ticker);
    if (rec.state !== 'inactive') rec.stop();
  }
  async function start() {
    if (rec) return;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const [type, ext] = TYPES.find(([t]) => MediaRecorder.isTypeSupported?.(t)) ?? [null, 'webm'];
      const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      chunks = [];
      cancelled = false;
      r.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      r.onstop = () => {
        const seconds = Math.round((Date.now() - began) / 1000);
        const mime = (r.mimeType || type || 'audio/webm').split(';')[0];
        stream.getTracks().forEach((t) => t.stop());
        rec = null;
        draw();
        if (!cancelled && chunks.length) onVoice(new File(chunks, `voice-${Date.now()}.${ext}`, { type: mime }), seconds);
        chunks = [];
      };
      rec = r;
      began = Date.now();
      r.start();
      ticker = setInterval(draw, 500);
      draw();
    } catch (e) { rec = null; draw(); showError(e); }
  }
  button.addEventListener('pointerdown', () => { pressed = Date.now(); if (!rec) start(); });
  button.addEventListener('pointerup', () => {
    if (rec && pressed && Date.now() - pressed >= HOLD_MS) stop();   // a hold: let go sends
    pressed = 0;
  });
  button.addEventListener('click', () => { if (rec && Date.now() - began > HOLD_MS && !pressed) stop(); });
  return { el, dispose: () => stop(true) };
}
