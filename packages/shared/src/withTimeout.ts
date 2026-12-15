/** Promise deadlines with optional cancellation. */

interface TimeoutOptions {
  readonly abortFallback?: string;
  readonly signal?: AbortSignal;
  /** `refresh` starts the time again, or `remainingMs` from now when that is given. */
  readonly refreshOn?: (refresh: (remainingMs?: number) => void) => () => void;
  readonly timeoutError: () => Error;
}

export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  options: TimeoutOptions,
): Promise<T> {
  const { signal } = options;
  if (signal?.aborted) {
    // The operation is already under way (it was the caller's argument): its outcome is no one's
    // now, and a failure of it must not go unhandled.
    void operation.catch(() => undefined);
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(options.abortFallback ?? "Operation aborted");
  }
  let timer: (ReturnType<typeof setTimeout> & { unref?: () => void }) | undefined;
  let stopRefreshing: (() => void) | undefined;
  let relayAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolvePromise, rejectPromise) => {
        const refresh = (remainingMs = timeoutMs) => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => rejectPromise(options.timeoutError()), remainingMs);
          timer.unref?.();
        };
        refresh();
        stopRefreshing = options.refreshOn?.(refresh);
        if (signal) {
          relayAbort = () =>
            rejectPromise(
              signal.reason instanceof Error
                ? signal.reason
                : new Error(options.abortFallback ?? "Operation aborted"),
            );
          signal.addEventListener("abort", relayAbort, { once: true });
        }
      }),
    ]);
  } finally {
    stopRefreshing?.();
    if (timer) clearTimeout(timer);
    if (signal && relayAbort) signal.removeEventListener("abort", relayAbort);
  }
}
