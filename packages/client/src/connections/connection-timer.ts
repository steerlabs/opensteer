/** A wall clock can go backwards, while performance.now() can pause during sleep. */
export function connectionTimer(now = Date.now) {
  const startedAt = now();
  const ticks = performance.now();
  return {
    startedAt,
    elapsedMs: () => Math.max(now() - startedAt, performance.now() - ticks),
  };
}

export type ConnectionTimer = ReturnType<typeof connectionTimer>;
