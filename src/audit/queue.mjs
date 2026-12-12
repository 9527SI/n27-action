// Keep directory handles or digest buffers bounded even as visits discover
// new subdirectories. A failure stops siblings at their next cancellation
// check. Their open handles must be closed before the scan rejects.
export const concurrency = 4;

export async function runQueue(initial, visit, signal) {
  signal?.throwIfAborted();
  if (!initial.length) return;
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const { promise, resolve } = Promise.withResolvers();
  const pending = [];
  let active = 0;

  function enqueue(item) {
    if (stop.aborted) return;
    if (active < concurrency) void drain(item);
    else pending.push(item);
  }

  async function drain(item) {
    active++;
    try {
      while (!stop.aborted) {
        await visit(item, stop, enqueue);
        if (!pending.length) break;
        item = pending.pop();
      }
    } catch (error) {
      controller.abort(error);
    } finally {
      if (--active === 0) resolve();
    }
  }

  for (const item of initial) enqueue(item);
  await promise;
  stop.throwIfAborted();
}
