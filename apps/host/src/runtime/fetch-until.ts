/**
 * A `fetch` whose calls also end when `stopping` aborts. What closes waits for its own work, so a
 * call to a server that does not answer would otherwise hold the Host's stop for that call's whole
 * time limit, longer than the desktop waits before it kills the Host (`processStopTimeoutMs`).
 */
export function fetchUntil(
  stopping: AbortSignal,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return (input, init) =>
    fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, stopping]) : stopping,
    });
}
