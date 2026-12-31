import type { RealtimeLiveness } from "@opensteer/client/host";

/**
 * How a browser finds out that its line is dead when nothing tells it, and how soon it is back. The
 * waits are the phone app's, but a question has the ten seconds for its answer that it always had, so
 * that no slow line is given up which was kept before; under a reply being written, silence is asked
 * about sooner. Any message that arrives counts as an answer, and a large one comes in parts
 * (`socketPartsParameter`), so ten seconds without either is no slow line. An attempt on a
 * line not known to be dead has the fifteen seconds it always had; the short turns follow silence.
 */
export const browserLiveness = {
  idleMs: 15_000,
  writingIdleMs: 4_000,
  deadlineMs: 10_000,
  urgentDeadlineMs: 3_000,
  openDeadlineMs: [15_000, 3_000, 6_000],
  retryAtMostMs: 1_000,
  sayWhenUnanswered: true,
  reconnectingMs: 60_000,
} as const satisfies RealtimeLiveness;
