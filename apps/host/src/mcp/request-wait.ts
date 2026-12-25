import type { ObserveWaiting } from "./handlers/types.js";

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
  let timedOut = false;
  let changed = Promise.withResolvers<void>();
  const wake = () => changed.resolve();
  const unsubscribe = subscribe(wake);
  const timer = setTimeout(() => {
    timedOut = true;
    wake();
  }, waitMs);
  signal?.addEventListener("abort", wake, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const expired = timedOut;
      const result = await read();
      signal?.throwIfAborted();
      if (expired || !pending(result)) return result;
      await changed.promise;
      changed = Promise.withResolvers<void>();
    }
  } finally {
    clearTimeout(timer);
    unsubscribe();
    signal?.removeEventListener("abort", wake);
  }
}

/** Runs a wait and tells its call's session that it only waits meanwhile. */
export async function whileWaiting<T>(
  observe: ObserveWaiting | undefined,
  wait: Promise<T>,
): Promise<T> {
  observe?.(true);
  try {
    return await wait;
  } finally {
    observe?.(false);
  }
}
