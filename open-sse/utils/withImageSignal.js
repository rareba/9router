// Bound the wait without cancelling work shared by other requests.
export async function withImageSignal(signal, run) {
  if (!signal) return run();
  signal.throwIfAborted();
  let abort;
  const aborted = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
