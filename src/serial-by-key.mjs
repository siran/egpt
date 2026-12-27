// serial(key, fn): calls sharing a key run one at a time in call order. A failure reaches its own
// caller and does not stall the chain. Used for per-chat transcription, which would otherwise
// scramble transcript order.
export function makeSerialByKey() {
  const chains = new Map();   // key -> tail promise (settles when the chain is idle)
  return function serial(key, fn) {
    const k = key ?? '_';
    const prev = chains.get(k) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});  // so a rejection doesn't break the next link
    chains.set(k, tail);
    tail.then(() => { if (chains.get(k) === tail) chains.delete(k); });
    return run;
  };
}
