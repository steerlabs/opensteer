import {
  createId,
  MAX_USAGE_LIMIT_OVERDUE_ARM_MS,
  type ThreadLimitRecovery,
} from "@opensteer/core";
import {
  automationUsageLimitRecoveryRequestId,
  autoUsageLimitRecoveryRequestId,
  type LimitRecoveryCandidate,
} from "@opensteer/database/usage-limit-recovery";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UsageLimitRecoveryService } from "./usage-limit-recovery-service.js";

const now = Date.parse("2026-12-18T12:00:00Z");
const minute = 60_000;

/** A task stopped a minute ago on a limit that resets in `resetIn` milliseconds. */
function task(
  resetIn: number,
  autoResume?: boolean,
  overrides: Partial<LimitRecoveryCandidate> = {},
): LimitRecoveryCandidate {
  const latestRunId = createId("run");
  const usageLimitResetAt = new Date(now + resetIn);
  const limitRecovery: ThreadLimitRecovery | null =
    autoResume === undefined
      ? null
      : { runId: latestRunId, resetAt: usageLimitResetAt.toISOString(), autoResume };
  return {
    threadId: createId("thread"),
    requestedBy: createId("user"),
    latestRunId,
    latestRunDispatchedAt: new Date(Math.min(now, now + resetIn) - minute),
    usageLimitResetAt,
    limitRecovery,
    parentThreadId: null,
    wakesItself: false,
    ...overrides,
  };
}

/** The service over tasks held in memory, as the database would answer for them. */
function home(tasks: LimitRecoveryCandidate[], initialPolicy = { autoResume: false }) {
  const policy = { ...initialPolicy };
  const change = (threadId: string, next: Partial<LimitRecoveryCandidate> | null) => {
    const index = tasks.findIndex((candidate) => candidate.threadId === threadId);
    if (next) tasks[index] = { ...tasks[index]!, ...next };
    else tasks.splice(index, 1);
  };
  const list = vi.fn(async () => ({
    policy: { ...policy },
    candidates: tasks.toSorted((a, b) => +a.usageLimitResetAt - +b.usageLimitResetAt),
  }));
  const autoArm = vi.fn(async (input: { threadId: string; runId: string; resetAt: string }) => {
    change(input.threadId, {
      limitRecovery: {
        runId: input.runId as LimitRecoveryCandidate["latestRunId"],
        resetAt: input.resetAt,
        autoResume: true,
        requestId: tasks.find(({ threadId }) => threadId === input.threadId)?.wakesItself
          ? automationUsageLimitRecoveryRequestId
          : autoUsageLimitRecoveryRequestId,
      },
    });
    return true;
  });
  const autoDisarm = vi.fn(async (input: { threadId: string; runId: string }) => {
    const current = tasks.find((candidate) => candidate.threadId === input.threadId);
    if (
      !current?.limitRecovery?.autoResume ||
      current.limitRecovery.requestId !== autoUsageLimitRecoveryRequestId
    )
      return false;
    change(input.threadId, { limitRecovery: null });
    return true;
  });
  const admit = vi.fn(async (input: { threadId: string }) => {
    change(input.threadId, null);
    return true;
  });
  const repairReset = vi.fn(async (_input: { threadId: string; runId: string }) => false);
  const onError = vi.fn();
  const service = new UsageLimitRecoveryService({
    list,
    autoArm,
    autoDisarm,
    repairReset,
    admit,
    onError,
  });
  return { admit, autoArm, autoDisarm, list, onError, policy, repairReset, service, tasks };
}

beforeEach(() => vi.useFakeTimers({ now }));
afterEach(() => vi.useRealTimers());

it("keeps one timer for every waiting task, and none once they have gone on", async () => {
  const tasks = [task(30 * minute, true), task(10 * minute, true), task(20 * minute, true)];
  const [last, first, second] = tasks.map(({ threadId }) => threadId);
  const { admit, list, service } = home(tasks);
  await service.start();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(10 * minute);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toEqual([first]);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(20 * minute);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toEqual([first, second, last]);
  expect(vi.getTimerCount()).toBe(0);
  // One read at the start and one at each reset.
  expect(list).toHaveBeenCalledTimes(4);
  await service.close();
});

it("resumes a task with the facts its schedule was set for", async () => {
  const waiting = task(-minute, true);
  const { admit, service } = home([waiting]);
  await service.start();
  expect(admit).toHaveBeenCalledExactlyOnceWith({
    threadId: waiting.threadId,
    requestedBy: waiting.requestedBy,
    runId: waiting.latestRunId,
    resetAt: waiting.usageLimitResetAt.toISOString(),
  });
  expect(vi.getTimerCount()).toBe(0);
  await service.close();
});

it("schedules tasks under the standing choice, and leaves the rest alone", async () => {
  const waiting = task(minute);
  const called = task(minute, false);
  const child = task(minute, undefined, { parentThreadId: createId("thread") });
  const old = task(-MAX_USAGE_LIMIT_OVERDUE_ARM_MS - 1);
  // A window that had ended when the Home dispatched the Run would retry without end.
  const ended = task(-minute, true, { latestRunDispatchedAt: new Date(now - minute) });
  // A failure delivered late, after its reset passed, still recovers when dispatched before it.
  const lateFailure = task(-minute, undefined, {
    latestRunDispatchedAt: new Date(now - 5 * minute),
  });
  const { admit, autoArm, repairReset, service } = home(
    [waiting, called, child, old, ended, lateFailure],
    { autoResume: true },
  );
  await service.start();
  expect(repairReset).toHaveBeenCalledExactlyOnceWith({
    threadId: ended.threadId,
    runId: ended.latestRunId,
  });
  expect(autoArm.mock.calls.map(([input]) => input.threadId)).toEqual([
    lateFailure.threadId,
    waiting.threadId,
  ]);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toEqual([lateFailure.threadId]);
  await vi.advanceTimersByTimeAsync(minute);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toEqual([
    lateFailure.threadId,
    waiting.threadId,
  ]);
  await service.close();

  const off = home([task(minute)]);
  await off.service.start();
  expect(off.autoArm).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  await off.service.close();
});

it("schedules an automation's own task without the standing choice, and keeps it scheduled", async () => {
  const area = task(minute, undefined, { parentThreadId: createId("thread"), wakesItself: true });
  const { admit, autoArm, autoDisarm, service } = home([task(minute), area]);
  await service.start();
  expect(autoArm.mock.calls.map(([input]) => input.threadId)).toEqual([area.threadId]);
  await service.reconcile();
  expect(autoDisarm).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(minute);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toEqual([area.threadId]);
  await service.close();
});

it("disarms standing-policy schedules when turned off, keeping manual ones", async () => {
  const automatic = task(10 * minute);
  const manual = task(20 * minute, true);
  const { admit, autoArm, autoDisarm, policy, service } = home([automatic, manual], {
    autoResume: true,
  });
  await service.start();
  expect(autoArm).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(1);

  policy.autoResume = false;
  await service.reconcile();
  expect(autoDisarm).toHaveBeenCalledExactlyOnceWith({
    threadId: automatic.threadId,
    runId: automatic.latestRunId,
  });

  await vi.advanceTimersByTimeAsync(10 * minute);
  expect(admit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10 * minute);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toEqual([manual.threadId]);
  expect(vi.getTimerCount()).toBe(0);
  await service.close();
});

it("tries again after a failed read or resume, 5 s doubling to 5 min", async () => {
  const { admit, list, onError, service } = home([task(0, true)]);
  list.mockRejectedValueOnce(new Error("database unreachable"));
  admit.mockRejectedValueOnce(new Error("database unreachable"));
  await service.start();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(admit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(admit).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(admit).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(admit).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);

  list.mockRejectedValue(new Error("database unreachable"));
  await service.reconcile();
  await vi.advanceTimersByTimeAsync(60 * minute);
  const before = list.mock.calls.length;
  await vi.advanceTimersByTimeAsync(5 * minute);
  expect(list.mock.calls.length - before).toBe(1);
  await service.close();
});

it("does not let one task that cannot resume hold up another's reset", async () => {
  const stuck = task(0, true);
  const next = task(7_000, true);
  const { admit, service } = home([stuck, next]);
  admit.mockImplementation(async ({ threadId }) => {
    if (threadId === stuck.threadId) throw new Error("its AI account is gone");
    return true;
  });
  await service.start();
  await vi.advanceTimersByTimeAsync(7_000);
  expect(admit.mock.calls.map(([input]) => input.threadId)).toContain(next.threadId);
  await service.close();
});

it("notices a reset that passed while the computer slept, without reading meanwhile", async () => {
  const { admit, list, service } = home([task(3 * 60 * minute, true)]);
  await service.start();
  expect(list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60 * minute);
  expect(list).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(1);
  // Asleep for a day: the wall clock moves on and no timer runs down.
  vi.setSystemTime(now + 24 * 60 * minute);
  await vi.advanceTimersByTimeAsync(minute);
  expect(list).toHaveBeenCalledTimes(2);
  expect(admit).toHaveBeenCalledTimes(1);
  await service.close();
});

it("reads nothing when a new Home starts", async () => {
  const { list, service } = home([]);
  await service.start({ skipInitialReconcile: true });
  expect(list).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  await service.close();
});

it("shares one later read between changes during a read", async () => {
  const { list, service, tasks } = home([]);
  let answer = () => {};
  list.mockImplementationOnce(async () => {
    const candidates = [...tasks];
    await new Promise<void>((resolve) => (answer = resolve));
    return { policy: { autoResume: false }, candidates };
  });
  const started = service.start();
  tasks.push(task(minute, true));
  const changes = [service.reconcile(), service.reconcile(), service.reconcile()];
  answer();
  await Promise.all([started, ...changes]);
  expect(list).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(1);
  await service.close();
});

it("stops at close, after the pass under way", async () => {
  const { admit, list, service, tasks } = home([task(minute, true)]);
  await service.start();
  await service.close();
  expect(vi.getTimerCount()).toBe(0);
  tasks.push(task(-minute, true));
  await service.reconcile();
  await vi.advanceTimersByTimeAsync(10 * minute);
  expect(list).toHaveBeenCalledTimes(1);
  expect(admit).not.toHaveBeenCalled();
});
