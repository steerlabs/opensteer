import { delay } from "@opensteer/shared/delay";
import type { ObserveWaiting } from "./handlers/types.js";

/** A commit whose reply was lost tells nobody, so whoever waits reads again at least this often. */
const recheckMs = 15_000;
/** The least time between two reads of one waiter, so a busy task's commits share a read. */
const readGapMs = 500;

/**
 * Change signals, kept from the moment of subscribing: one that lands during a read ends the next
 * wait. A signal is a hint only, so whoever waits reads again.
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
    /** Called after a read: until the next one is due, at a change or after `atMostMs`. */
    async next(atMostMs: number): Promise<void> {
      const waitMs = Math.min(atMostMs, recheckMs);
      const readAt = performance.now();
      const timer = setTimeout(wake, waitMs);
      timer.unref();
      try {
        await changed.promise;
      } finally {
        clearTimeout(timer);
      }
      const gapMs = Math.min(waitMs, readGapMs) - (performance.now() - readAt);
      if (gapMs > 0) await delay(gapMs, signal);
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
