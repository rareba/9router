import { withImageSignal } from "./withImageSignal.js";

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

// Abort stops the wait, not the attempt to close the owned page/context.
export async function runWithBrowserAbort(signal, resource, run, { keepOpen = false } = {}) {
  let closing;
  const close = () => (closing ??= Promise.resolve().then(() => resource.close()).catch(() => {}));
  try {
    return await withImageSignal(signal, async () => {
      let completed = false;
      try {
        const result = await run();
        completed = true;
        return result;
      } finally {
        if (!keepOpen || !completed) await close();
      }
    });
  } finally {
    if (signal?.aborted) {
      void close();
      signal.throwIfAborted();
    }
  }
}
