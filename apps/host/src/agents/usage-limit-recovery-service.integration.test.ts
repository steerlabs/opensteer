import { harnessUsageLimitFailureCode } from "@opensteer/core";
import {
  admitUsageLimitResume,
  autoArmUsageLimitRecovery,
  autoDisarmUsageLimitRecovery,
  backfillUsageLimitResetAt,
  listLimitRecoveryCandidates,
  repairUsageLimitReset,
} from "@opensteer/database/usage-limit-recovery";
import { createStoreFixture, pendingEvent } from "@opensteer/database/test-support/store";
import { usageResetGraceMs } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { UsageLimitRecoveryService } from "./usage-limit-recovery-service.js";

const minute = 60_000;
const hour = 60 * minute;

it.each([
  // Four seconds of the rollover grace are left.
  ["seconds", 27_000, usageResetGraceMs - 4_000],
  ["59 minutes", 59 * minute, minute],
  ["61 minutes", 61 * minute, minute],
  ["two days", 48 * hour, minute],
])(
  "goes on once with a task that failed %s before a reading dates its limit",
  async (_, age, resetAgo) => {
    const fixture = await createStoreFixture();
    const { database, store } = fixture;
    const errors: unknown[] = [];
    const service = new UsageLimitRecoveryService({
      list: () => listLimitRecoveryCandidates(database),
      autoArm: (input) => autoArmUsageLimitRecovery(database, input),
      autoDisarm: (input) => autoDisarmUsageLimitRecovery(database, input),
      repairReset: (input) => repairUsageLimitReset(database, input),
      admit: (input) => admitUsageLimitResume(database, input),
      onError: (error) => errors.push(error),
    });
    try {
      const task = await fixture.startRunFixture("late-reading");
      await store.notificationState.setUsageLimitRecoveryPolicy({
        userId: task.userId,
        policy: { autoResume: true },
      });
      const { nextRunnerOrdinal: ordinal } = await database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", task.run.id)
        .executeTakeFirstOrThrow();
      await store.commitRunnerEvent({
        environmentId: task.environmentId,
        runnerId: task.runnerId,
        runnerBootId: task.runnerBootId,
        event: pendingEvent({
          environmentId: task.environmentId,
          threadId: task.threadId,
          runId: task.run.id,
          bindingGeneration: task.bindingGeneration,
          ordinal,
          type: "run.failed",
          data: {
            code: harnessUsageLimitFailureCode,
            message: "Usage limit reached",
            retryable: false,
            status: "failed",
          },
        }),
      });
      const now = Date.now();
      const startedAt = new Date(now - age - minute);
      await database
        .updateTable("runs")
        .set({ createdAt: startedAt, completedAt: new Date(now - age) })
        .where("id", "=", task.run.id)
        .execute();
      await database
        .updateTable("runAttempts")
        .set({ dispatchedAt: startedAt })
        .where("runId", "=", task.run.id)
        .execute();
      const runs = () =>
        database
          .selectFrom("runs")
          .select("status")
          .where("threadId", "=", task.threadId)
          .orderBy("runOrdinal")
          .execute();
      await service.start();
      expect(await runs()).toEqual([{ status: "failed" }]);

      expect(
        await backfillUsageLimitResetAt(database, {
          environmentId: task.environmentId,
          harnessInstanceId: task.harnessInstance.id,
          usage: {
            limitReached: false,
            observedAt: new Date(now - resetAgo - 500).toISOString(),
            windows: [
              { label: "5h", resetsAt: new Date(now - resetAgo).toISOString(), usedPercent: 100 },
            ],
          },
        }),
      ).toEqual([task.threadId]);
      await service.reconcile();
      const graceEndsAt = now - resetAgo + usageResetGraceMs;
      if (graceEndsAt > now) {
        expect(await runs()).toEqual([{ status: "failed" }]);
        // The service's own timer takes it from here.
        await vi.waitFor(async () => expect(await runs()).toHaveLength(2), { timeout: 15_000 });
        expect(Date.now()).toBeGreaterThanOrEqual(graceEndsAt);
      }
      await service.reconcile();
      expect(await runs()).toEqual([{ status: "failed" }, { status: "queued" }]);
      expect(errors).toEqual([]);
    } finally {
      await service.close();
      await fixture.close();
    }
  },
);
