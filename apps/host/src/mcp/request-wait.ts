/**
 * Change signals, kept from the moment of subscribing: one that lands during a read ends the next
 * wait at once. A signal is a hint only, so whoever waits reads again.
 */
export function changeSignals(
  subscribe: (wake: () => void) => () => void,
  signal?: AbortSignal | undefined,
) {
  let changed = Promise.withResolvers<void>();
  const wake = () => changed.resolve();
  const unsubscribe = subscribe(wake);
  signal?.addEventListener("abort", wake, { once: true });
  return {
    /** Until a change or an abort, and no longer than `atMostMs` when given. */
    async next(atMostMs?: number): Promise<void> {
      const timer = atMostMs === undefined ? undefined : setTimeout(wake, atMostMs);
      timer?.unref();
      try {
        await changed.promise;
      } finally {
        clearTimeout(timer);
      }
      changed = Promise.withResolvers<void>();
    },
    close(): void {
      unsubscribe();
      signal?.removeEventListener("abort", wake);
    },
  };
}

/**
 * Long-poll one authorized read. Notifications are hints only, including a
 * change during the read. Even the deadline returns a fresh authorized read.
 * A read never stops the Run or withdraws the Request.
 */
export async function readUntilSettled<T>(options: {
  readonly waitMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly subscribe: (wake: () => void) => () => void;
  readonly read: () => Promise<T>;
  readonly pending: (value: T) => boolean;
}): Promise<T> {
  const { waitMs, signal, subscribe, read, pending } = options;
  signal?.throwIfAborted();
  if (!waitMs) return read();
  const deadline = performance.now() + waitMs;
  const changes = changeSignals(subscribe, signal);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const expired = performance.now() >= deadline;
      const result = await read();
      signal?.throwIfAborted();
      if (expired || !pending(result)) return result;
      await changes.next(Math.max(0, deadline - performance.now()));
    }
  } finally {
    changes.close();
  }
}
