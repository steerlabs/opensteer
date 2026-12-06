const quietWindowMs = 250;
const defaultMaxDelayMs = 5_000;

/** Recent scroll events defer disk work for a bounded time. Gesture ownership is local to a list. */
export function createScrollActivity() {
  let lastActivity = Number.NEGATIVE_INFINITY;
  const pending = new Set<() => void>();

  return {
    noteScrollActivity(): void {
      lastActivity = Date.now();
    },

    whenQuiet(callback: () => void, { maxDelayMs = defaultMaxDelayMs } = {}): () => void {
      const deadline = Date.now() + maxDelayMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        if (timer !== undefined) clearTimeout(timer);
        pending.delete(run);
      };
      const run = () => {
        cancel();
        callback();
      };
      const check = () => {
        const wait = Math.min(lastActivity + quietWindowMs, deadline) - Date.now();
        if (wait <= 0) run();
        else timer = setTimeout(check, wait);
      };
      pending.add(run);
      check();
      return cancel;
    },

    flushQuietNow(): void {
      lastActivity = Number.NEGATIVE_INFINITY;
      for (const run of pending) run();
    },
  };
}

export const { noteScrollActivity, whenQuiet, flushQuietNow } = createScrollActivity();
