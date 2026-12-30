import type { RealtimeLiveness } from "@opensteer/client/host";

/**
 * How a browser finds out that its line is dead when nothing tells it, and how soon it is back. The
 * waits are the phone app's; under a reply being written, silence is asked about sooner. A line of
 * 300 ms and 300 kbit/s answers in under a second, and any frame that arrives counts as an answer,
 * so six seconds without either is no slow line.
 */
export const browserLiveness = {
  idleMs: 15_000,
  writingIdleMs: 4_000,
  deadlineMs: 6_000,
  urgentDeadlineMs: 3_000,
  openDeadlineMs: [3_000, 6_000, 12_000],
  retryAtMostMs: 1_000,
  sayWhenUnanswered: true,
  reconnectingMs: 60_000,
} as const satisfies RealtimeLiveness;
