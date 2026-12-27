import { ofNoCompany } from "./company.test-support.js";
import { createId, HarnessIdSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import { AgentToolActivityStore, interruptOpenHostTools } from "./agent-tool-activity-store.js";
import { createDatabase } from "./connection.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { OpensteerStore } from "./store.js";
import {
  pendingEvent,
  testContinuationIdentity,
  testModelSelection,
  testReadyHarnessCatalog,
} from "./store.integration.test-support.js";
import { cloneTestDatabase, ownTestDatabaseProducer } from "./test-database.test-support.js";

it("lease renewal, provider session binding and run.usage refuse after owner disable or runner revocation", async () => {
  const clone = await cloneTestDatabase("host");
  try {
    const { database, store } = await ownTestDatabaseProducer(clone.url, async () => {
      const database = ofNoCompany(
        createDatabase({ connectionString: clone.url, maxConnections: 8 }),
      );
      const store = new OpensteerStore(database, {});
      return { database, store, close: () => database.destroy() };
    });
    const personal = await seedPersonalFixture(database, "/tmp/execution-refusals");
    const envRow = await database
      .selectFrom("executionEnvironments")
      .select(["id", "runnerId"])
      .where("runnerId", "=", (eb) =>
        eb.selectFrom("personalSettings").select("agentHomeComputerId"),
      )
      .executeTakeFirstOrThrow();
    const environmentId = envRow.id;
    const runnerId = envRow.runnerId!;
    const harnessInstance = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Fence Harness",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harnessInstance.id)],
      expectedRevisions: new Map([[harnessInstance.id, harnessInstance.runtimeRevision]]),
    });
    const { thread } = await store.createThread({
      createdBy: personal.userId,
      environmentId,
      harnessInstanceId: harnessInstance.id,
      modelSelection: testModelSelection,
      idempotencyKey: "fence-thread",
      title: "Fence Task",
    });
    const queued = await store.enqueueThreadInput({
      requestedBy: personal.userId,
      threadId: thread.id,
      content: [{ type: "text", text: "fence check" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: "fence-msg",
    });
    await store.claimCommand(queued.command!.id, "fence-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: harnessInstance.id,
      leaseTokenHash: createId("command"),
      runnerBootId: "fence-boot",
      runnerId,
      runId: queued.run!.id,
      threadId: thread.id,
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "fence-boot",
      event: pendingEvent({
        type: "run.started",
        environmentId,
        bindingGeneration: binding.bindingGeneration,
        ordinal: 0,
        runId: queued.run!.id,
        threadId: thread.id,
        data: { status: "running" },
      }),
    });

    // Disable the owner: all three execution calls refuse or renew nothing.
    await database
      .updateTable("users")
      .set({ disabledAt: new Date() })
      .where("id", "=", personal.userId)
      .execute();

    expect(
      await store.renewActiveExecutionBindings({
        activeRunIds: [queued.run!.id],
        leaseExpiresAt: new Date(Date.now() + 120_000),
        runnerBootId: "fence-boot",
        runnerId,
      }),
    ).toEqual([]);
    await expect(
      store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: harnessInstance.id,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: "ref-while-disabled",
        runId: queued.run!.id,
        runnerBootId: "fence-boot",
        runnerId,
        threadId: thread.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId: "fence-boot",
        event: pendingEvent({
          type: "run.usage",
          environmentId,
          bindingGeneration: binding.bindingGeneration,
          ordinal: 1,
          runId: queued.run!.id,
          threadId: thread.id,
          data: { inputTokens: 10, outputTokens: 5 },
        }),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Re-enable the owner and revoke the Runner: all three still refuse.
    await database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", personal.userId)
      .execute();
    await database
      .updateTable("runners")
      .set({ revokedAt: new Date() })
      .where("id", "=", runnerId)
      .execute();

    expect(
      await store.renewActiveExecutionBindings({
        activeRunIds: [queued.run!.id],
        leaseExpiresAt: new Date(Date.now() + 120_000),
        runnerBootId: "fence-boot",
        runnerId,
      }),
    ).toEqual([]);
    await expect(
      store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: harnessInstance.id,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: "ref-while-revoked",
        runId: queued.run!.id,
        runnerBootId: "fence-boot",
        runnerId,
        threadId: thread.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId: "fence-boot",
        event: pendingEvent({
          type: "run.usage",
          environmentId,
          bindingGeneration: binding.bindingGeneration,
          ordinal: 1,
          runId: queued.run!.id,
          threadId: thread.id,
          data: { inputTokens: 10, outputTokens: 5 },
        }),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // interruptOpenHostTools still interrupts a genuinely open host-harness tool call.
    await database
      .updateTable("runners")
      .set({ revokedAt: null })
      .where("id", "=", runnerId)
      .execute();
    const activity = new AgentToolActivityStore(database);
    await activity.start(
      {
        runId: queued.run!.id,
        threadId: thread.id,
        environmentId,
        bindingGeneration: binding.bindingGeneration,
      },
      `harness:${queued.run!.id}:${binding.bindingGeneration}:open-1`,
      "open_tool",
      {},
    );
    await interruptOpenHostTools(database, "host-harness", queued.run!.id);
    const remaining = await database
      .selectFrom("toolCalls")
      .select("status")
      .where("runId", "=", queued.run!.id)
      .execute();
    expect(remaining).toEqual([{ status: "interrupted" }]);
  } finally {
    await clone.drop();
  }
}, 60_000);
