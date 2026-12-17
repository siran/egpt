// event-signal.mjs — wait for a fake's next observable event instead of polling a clock.
// A test's fakes call emit() each time they record something (a send, a write, a log line); until(check) re-runs
// check after every emit and settles once it stops throwing. No timer: a missed event ends at the test's own timeout.
export function createSignal() {
  const subs = new Set();
  const emit = () => { for (const f of [...subs]) f(); };
  const until = (check) => new Promise((resolve, reject) => {
    let running = false, again = false;
    const run = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          try { const r = await check(); subs.delete(run); resolve(r); return; } catch { /* not yet: wait for the next emit */ }
        } while (again);
      } finally { running = false; }
    };
    subs.add(run);
    run().catch(reject);
  });
  return { emit, until };
}
