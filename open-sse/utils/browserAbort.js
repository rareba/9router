// Playwright acquisition cannot be interrupted. Dispose the result if it arrives late.
export async function openBrowserResource(signal, open) {
  if (!signal) return open();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const detach = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return open();
    }).then((resource) => {
      detach();
      if (signal.aborted) void resource.close().catch(() => {});
      else resolve(resource);
    }, (error) => {
      detach();
      reject(error);
    });
  });
}

// Closing a private page/context interrupts both Playwright RPCs and in-page I/O.
export async function runWithBrowserAbort(signal, resource, run, { keepOpen = false } = {}) {
  let closing;
  const close = () => { closing ??= resource.close().catch(() => {}); };
  signal?.addEventListener("abort", close, { once: true });
  let completed = false;
  try {
    signal?.throwIfAborted();
    const result = await run();
    signal?.throwIfAborted();
    completed = true;
    return result;
  } finally {
    signal?.removeEventListener("abort", close);
    if (!keepOpen || !completed) {
      close();
      await closing;
      signal?.throwIfAborted();
    }
  }
}
