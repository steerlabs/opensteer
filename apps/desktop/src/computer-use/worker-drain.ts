import { withTimeout } from "@opensteer/shared/withTimeout";

/** One worker lifetime's bounded status and exact eventual cleanup proof. */
export interface ComputerUseWorkerDrain {
  /** Responsive status for the supervisor; false may later reconcile to true. */
  readonly withinGrace: Promise<boolean>;
  /** Exact result. This promise never turns a timeout into confirmation. */
  readonly settled: Promise<boolean>;
}

export const workerCleanupTimeoutMs = 60_000;
export const workerCleanupProblem = "The previous computer-use worker did not confirm cleanup.";
export class ComputerUseCleanupError extends Error {}

/** Bound only the wait for the receipt. The underlying cleanup keeps running. */
export async function waitForWorkerDrain(
  drain: ComputerUseWorkerDrain,
  timeoutMs = workerCleanupTimeoutMs,
  signal?: AbortSignal,
): Promise<void> {
  const timeoutError = () =>
    new ComputerUseCleanupError(
      "Computer use is still closing. Local agents are paused. Try again once the session closes.",
    );
  if (timeoutMs <= 0) throw timeoutError();
  const confirmed = await withTimeout(
    drain.settled.catch(() => false),
    timeoutMs,
    {
      ...(signal ? { signal } : {}),
      timeoutError,
    },
  );
  if (!confirmed) throw new ComputerUseCleanupError(workerCleanupProblem);
}
