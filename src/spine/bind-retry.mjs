// bind-retry.mjs — the worker roles' listen retries while the port is taken (a spine starts while the one it replaces
// still holds it). Any other listen error is fatal.
// The same 3s → 60s backoff as the console limb (shell-port.mjs).
const BIND_RETRY_MIN_MS = 3_000;
const BIND_RETRY_MAX_MS = 60_000;

// → the server, or null when `signal` (the worker's stop) aborts a pending retry.
export async function listenRetrying(listen, { signal, setTimeout, clearTimeout, onRetry }) {
  for (let attempt = 1, delay = BIND_RETRY_MIN_MS; ; attempt += 1) {
    try { return await listen(); }
    catch (e) {
      if (e?.code !== 'EADDRINUSE' || signal.aborted) throw e;
      onRetry(attempt, delay);
      await new Promise((resolve) => {
        const end = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', end); resolve(); }, delay);
        signal.addEventListener('abort', end, { once: true });
      });
      if (signal.aborted) return null;
      delay = Math.min(delay * 2, BIND_RETRY_MAX_MS);
    }
  }
}
