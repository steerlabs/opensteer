import { harnessSessionBrokenFailureCode, type RunId } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { settleRestoredWork } from "./deployment-adoption.js";
import {
  describeStore,
  pendingEvent,
  type StoreFixture,
} from "./store.integration.test-support.js";

async function refuseReplacement({ database }: StoreFixture, runId: RunId) {
  await sql`create function refuse_replacement() returns trigger language plpgsql as $$
    begin raise check_violation; end $$`.execute(database);
  await sql`create trigger refuse_replacement before insert on commands
    for each row when (new.type='run.execute' and new.run_id=${sql.lit(runId)})
    execute function refuse_replacement()`.execute(database);
}

describeStore("Refused Run replacements", (it) => {
  it.for(["omitted", "sweep", "restart", "restore"] as const)(
    "ends only the lost Run after a refusal during %s",
    async (road, { storeFixture: f }) => {
      const { store, database } = f;
      const { run, runnerBootId, runnerId } = await f.startRunFixture(road);
      await refuseReplacement(f, run.id);
      await database
        .updateTable("providerSessions")
        .set({ leaseExpiresAt: new Date(0) })
        .where("id", "=", run.providerSessionId)
        .execute();
      if (road === "omitted") {
        await store.attachRunnerExecutions({
          runnerBootId,
          runnerId,
          dispatchingRunIds: [],
          executions: [],
          leaseExpiresAt: new Date(Date.now() + 60_000),
        });
      } else if (road === "restore") {
        await settleRestoredWork(database, new Date());
      } else {
        const now = new Date();
        if (road === "restart") {
          await store.restartExecutionLeases(new Date(now.getTime() + 10_000));
          await store.recoverCommandsAfterHostRestart();
          expect((await store.recoverRunsWithExpiredExecutionBindings(now)).settled).toBe(0);
        }
        const result = await store.recoverRunsWithExpiredExecutionBindings(
          new Date(now.getTime() + 20_000),
        );
        expect(result).toMatchObject({ settled: 1, terminatedRuns: [{ runId: run.id }] });
        expect(
          (await store.recoverRunsWithExpiredExecutionBindings(new Date(now.getTime() + 30_000)))
            .settled,
        ).toBe(0);
      }
      expect(
        await database
          .selectFrom("runs")
          .select(["status", "interruptedCause", "finishIntent"])
          .where("id", "=", run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "interrupted", interruptedCause: "lease-lost", finishIntent: null });
      expect(
        await database.selectFrom("runAttempts").select("id").where("runId", "=", run.id).execute(),
      ).toHaveLength(1);
      if (road !== "omitted") {
        // The old engine may still be running. Never use its session again.
        expect(
          await database
            .selectFrom("providerSessions")
            .select("active")
            .where("id", "=", run.providerSessionId)
            .executeTakeFirstOrThrow(),
        ).toEqual({ active: false });
      }
    },
  );
  it.for([0, 129])(
    "settles a refused steering restart with %i open tools",
    async (tools, { storeFixture: f }) => {
      const { store, database } = f;
      const { run, threadId, runnerBootId, runnerId, bindingGeneration, environmentId, userId } =
        await f.startRunFixture("restart-steer");
      await sql`update runners set capabilities='["attempts-v1"]', module_descriptors=jsonb_set(module_descriptors,'{agents,harnessDrivers,0,steering}','false') where id=${runnerId}`.execute(
        database,
      );
      if (tools)
        await sql`insert into tool_calls(id,thread_id,run_id,binding_generation,call_id,origin,tool,step,arguments,status,started_at)
        select 'open-'||n,${threadId},${run.id},${bindingGeneration},'harness:open-'||n,'host-harness',
          '{"name":"read","namespace":"harness"}','{"kind":"other","effect":"write","name":"read"}','{}','open',clock_timestamp()
        from generate_series(1,${tools}::integer) n`.execute(database);
      const steer = await store.enqueueThreadInput({
        content: [{ type: "text", text: "Change course" }],
        idempotencyKey: "restart",
        policy: "steer",
        requestedBy: userId,
        source: { kind: "human" },
        threadId,
      });
      expect(steer.command?.type).toBe("run.restart");
      await refuseReplacement(f, run.id);
      const report = {
        runnerBootId,
        runnerId,
        environmentId,
        event: pendingEvent({
          environmentId,
          runId: run.id,
          threadId,
          bindingGeneration,
          ordinal: 1,
          type: "run.interrupted",
          data: { status: "interrupted" },
        }),
      };
      expect((await store.commitRunnerEvent(report)).replayed).toBe(tools > 0);
      expect((await store.commitRunnerEvent(report)).replayed).toBe(true);
      expect(
        await database
          .selectFrom("runs")
          .select(["status", "finishIntent", "interruptedCause"])
          .where("id", "=", run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "interrupted", finishIntent: null, interruptedCause: "lease-lost" });
      expect(
        await database
          .selectFrom("threadInputs")
          .select(["state", "cancelReason"])
          .where("messageId", "=", steer.message.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "cancelled", cancelReason: "steer-not-delivered" });
    },
  );
  it("records the original failure when replacing a broken session is refused", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("broken");
    const { threadId, userId, runnerId, environmentId } = task;
    const { run, command } = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Start" }],
      idempotencyKey: "start",
      requestedBy: userId,
      threadId,
    });
    await f.store.claimCommand(command.id, "dispatcher");
    const { bindingGeneration, runnerBootId } = await f.bindAgentControlRun(task, run.id, "boot");
    await f.database
      .updateTable("providerSessions")
      .set({ providerSessionReference: "missing-session" })
      .where("id", "=", run.providerSessionId)
      .execute();
    await refuseReplacement(f, run.id);
    const report = {
      runnerBootId,
      runnerId,
      environmentId,
      event: pendingEvent({
        environmentId,
        runId: run.id,
        threadId,
        bindingGeneration,
        ordinal: 0,
        type: "run.failed",
        data: {
          status: "failed",
          code: harnessSessionBrokenFailureCode,
          message: "Session missing",
          retryable: true,
        },
      }),
    };
    await f.store.commitRunnerEvent(report);
    expect((await f.store.commitRunnerEvent(report)).replayed).toBe(true);
    expect(
      await f.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("id", "=", run.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "failed", failure: { code: harnessSessionBrokenFailureCode } });
  });
});
