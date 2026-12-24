import {
  MAX_USAGE_LIMIT_OVERDUE_ARM_MS,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  autoUsageLimitRecoveryRequestId,
  type LimitRecoveryCandidatesSnapshot,
} from "@opensteer/database/usage-limit-recovery";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";

/** The longest one timer sleeps, so a reset that passed while a laptop slept is noticed soon. */
const maxSleepMs = 60_000;

/**
 * Timers do not run down while macOS sleeps, so one long timer fires late by as much as the sleep.
 * This one wakes at most a minute at a time and compares the wall clock, without any other work.
 */
function wallClock(clock: Clock): Clock {
  return {
    now: clock.now,
    schedule(callback, milliseconds) {
      const at = clock.now() + milliseconds;
      let cancel: () => void;
      const sleep = () => {
        const left = at - clock.now();
        cancel = clock.schedule(
          () => (clock.now() < at ? sleep() : callback()),
          Math.min(maxSleepMs, Math.max(0, left)),
        );
      };
      sleep();
      return () => cancel();
    },
  };
}

export interface UsageLimitRecoveryServiceOptions {
  readonly list: () => Promise<LimitRecoveryCandidatesSnapshot>;
  readonly autoArm: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly resetAt: string;
  }) => Promise<boolean>;
  readonly autoDisarm: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Promise<boolean>;
  readonly admit: (input: {
    readonly threadId: ThreadId;
    readonly requestedBy: UserId;
    readonly runId: RunId;
    readonly resetAt: string;
  }) => Promise<boolean>;
  readonly onError: (error: unknown) => void;
  readonly clock?: Clock;
}

/**
 * Resumes tasks when their usage limits reset. Each pass schedules the tasks the person's standing
 * choice covers and those an automation wakes by itself, resumes those whose reset has passed, and then sleeps until the earliest one
 * left: one timer however many tasks wait, and none when nothing does.
 */
export class UsageLimitRecoveryService {
  readonly #options: UsageLimitRecoveryServiceOptions;
  readonly #clock: Clock;
  readonly #drain: DeadlineDrain;

  constructor(options: UsageLimitRecoveryServiceOptions) {
    this.#options = options;
    this.#clock = wallClock(options.clock ?? { ...systemClock, now: Date.now });
    this.#drain = new DeadlineDrain({
      clock: this.#clock,
      drain: () => this.#pass(),
      onError: options.onError,
    });
  }

  /** A new Home has no task to resume, so its first start reads nothing. */
  async start(options?: { readonly skipInitialReconcile?: boolean }): Promise<void> {
    if (!options?.skipInitialReconcile) await this.reconcile();
  }

  /** After a task, its schedule or the standing choice changed. Calls during a pass share the next. */
  async reconcile(): Promise<void> {
    this.#drain.wake();
    await this.#drain.settled();
  }

  close(): Promise<void> {
    return this.#drain.close();
  }

  async #pass() {
    const { policy, candidates } = await this.#options.list();
    const now = this.#clock.now();
    let next: Date | null = null;
    let failed = false;
    for (const task of candidates) {
      const { threadId, usageLimitResetAt: reset, latestRunId: runId } = task;
      // A window that had already ended when the Home dispatched the Run would retry without end.
      if (reset <= task.latestRunDispatchedAt) continue;
      const resetAt = reset.toISOString();
      try {
        const autoArmed =
          task.limitRecovery?.autoResume === true &&
          task.limitRecovery.requestId === autoUsageLimitRecoveryRequestId;
        if (!policy.autoResume && autoArmed) {
          await this.#options.autoDisarm({ threadId, runId });
          continue;
        }
        const scheduled = task.limitRecovery
          ? task.limitRecovery.autoResume
          : (task.wakesItself ||
              // A delegated task has already reported back to the one that started it.
              (policy.autoResume && task.parentThreadId === null)) &&
            now - reset.getTime() <= MAX_USAGE_LIMIT_OVERDUE_ARM_MS &&
            (await this.#options.autoArm({ threadId, runId, resetAt }));
        if (!scheduled) continue;
        if (reset.getTime() > now) {
          if (next === null || reset < next) next = reset;
        } else
          await this.#options.admit({ threadId, requestedBy: task.requestedBy, runId, resetAt });
      } catch (error) {
        failed = true;
        this.#options.onError(error);
      }
    }
    if (!failed) return next;
    return next ? { backoffNoLaterThan: next } : retryWithBackoff;
  }
}
