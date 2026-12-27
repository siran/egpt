// Deaf-bridge detector: a message is injected with Telegram's own API and must come back through
// the Beeper bridge. It never reads the bridge's isAlive(), which stays "open" while deaf, and
// it does not judge by inbound silence, which a quiet night or a draining backlog fakes.
//
// The sender shares nothing with the receiver, so the message travels the ordinary inbound path.
// The match is string equality on a nonce, only while a probe is in flight.
//
// One probe at a time and one per `everyMs`: that is the whole send bound, since it bypasses the
// loop guard. No token, chat id or cadence = off. A failed injection is inconclusive, never
// "deaf".

const TELEGRAM_API = 'https://api.telegram.org';

// One Telegram sendMessage. Throws on non-2xx, which the caller reads as inconclusive.
export async function injectViaTelegram({ token, chatId, text, apiBase = TELEGRAM_API, fetchFn = fetch }) {
  const res = await fetchFn(`${apiBase}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!res.ok) throw new Error(`telegram sendMessage → ${res.status} ${String(await res.text()).slice(0, 160)}`);
  return true;
}

/**
 * @param {object} o
 * @param {(text: string) => Promise<any>} [o.inject]  sends `text` out of band; none = off
 * @param {(why: string) => void} o.restart  called when the message never arrives
 * @param {number} o.everyMs     cadence; <= 0 = off
 * @param {number} o.timeoutMs   how long the message may take to come back
 * @param {number} [o.firstMs]   first probe delay, short so every restart is checked soon
 * @param {{set:Function, clear:Function}} o.scheduler
 * @param {(s: any) => string} [o.normalize]  undoes the transport's encoding (Beeper sends HTML)
 * @param {() => boolean} [o.paused]  true while Beeper restarts for an update: no probe, no verdict
 * @param {(m: string) => void} [o.onLog]
 * @param {() => number} [o.now]
 */
export function createEarProbe({
  inject = null,
  restart,
  everyMs = 0,
  timeoutMs = 45_000,
  firstMs = 20_000,
  scheduler,
  normalize = (s) => String(s ?? '').trim(),
  paused = () => false,
  onLog = () => {},
  now = () => Date.now(),
} = {}) {
  const enabled = everyMs > 0 && typeof inject === 'function';
  let waiting = null;   // { want, timer } while a probe is in flight
  let tick = null, stopped = false;

  // Fed every inbound body.
  function heard(text) {
    const w = waiting;
    if (!w) return;
    if (normalize(text) !== w.want) return;
    verdict(true);
  }

  function verdict(arrived) {
    const w = waiting;
    if (!w) return;
    waiting = null;
    if (w.timer) { try { scheduler.clear(w.timer); } catch { /* already fired */ } }
    if (arrived) { onLog('ear probe OK — the out-of-band message came back through the bridge'); return; }
    if (paused()) { onLog('ear probe: no verdict — Beeper is restarting for an update'); return; }
    const why = `an out-of-band message injected ${Math.round(timeoutMs / 1000)}s ago never arrived through the bridge`;
    onLog(`EAR DEAF — ${why}`);
    try { restart(why); } catch (e) { onLog(`ear probe: restart threw — ${e?.message ?? e}`); }
  }

  async function run() {
    if (waiting || stopped || paused()) return;   // a tick during a probe is dropped
    // No dots: a domain-like token gets linkified in transit and would not compare equal.
    const text = `egpt ear check ${now()} ${Math.random().toString(36).slice(2, 8)}`;
    const w = { want: normalize(text), timer: null };
    // Listen before injecting (delivery can beat the HTTP response), but start the clock after,
    // so a slow sender is never scored as deafness.
    waiting = w;
    try {
      await inject(text);
    } catch (e) {
      if (waiting === w) {
        waiting = null;
        onLog(`ear probe INCONCLUSIVE — the injection failed (${e?.message ?? e}); NOT calling the ear deaf`);
      }
      return;
    }
    if (waiting !== w) return;   // already arrived, or stopped
    w.timer = scheduler.set(() => verdict(false), timeoutMs);
  }

  function arm(delay) {
    if (!enabled || stopped) return;
    tick = scheduler.set(() => {
      run().catch((e) => onLog(`ear probe failed — ${e?.message ?? e}`));
      arm(everyMs);
    }, delay);
  }
  if (enabled) arm(firstMs);

  return {
    enabled,
    heard,
    stop() {
      stopped = true;
      if (tick) { try { scheduler.clear(tick); } catch { /* already fired */ } }
      if (waiting?.timer) { try { scheduler.clear(waiting.timer); } catch { /* already fired */ } }
      waiting = null;
    },
  };
}
