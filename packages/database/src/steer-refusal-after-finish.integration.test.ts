import { ofNoCompany } from "./company.test-support.js";
import { readTranscriptItem } from "./personal-sync-store.js";
import { jsonValue } from "./store-primitives.js";
import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  recordTestDatabaseSetup,
} from "./test-database.test-support.js";
import { randomUUID } from "node:crypto";
import {
  createId,
  HarnessIdSchema,
  ModelSelectionSchema,
  ThreadAccessModeSchema,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  type PendingAgentEvent,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import { describe, expect, it as baseIt } from "vitest";
import { createDatabase, OpensteerStore } from "./index.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL of the database tests.
const integration = databaseUrl ? describe : describe.skip;

const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});

const continuationIdentity = {
  continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
  driverKind: HarnessIdSchema.parse("native"),
} as const;

function pendingEvent<T extends PendingAgentEvent>(input: Omit<T, "emittedAt">): T {
  return {
    ...input,
    emittedAt: new Date().toISOString(),
  } as T;
}

integration.sequential("steer refusal arriving after run completion", () => {
  async function createTestFixture() {
    const clone = await cloneTestDatabase("host");
    const databaseUrl = clone.url;
    const { database } = await ownTestDatabaseProducer(databaseUrl, async () => {
      const database = ofNoCompany(
        createDatabase({
          applicationName: "opensteer-steer-refusal-after-finish-test",
          connectionString: databaseUrl,
          maxConnections: 4,
        }),
      );
      return {
        database,
        close: () => database.destroy(),
      };
    });
    const store = new OpensteerStore(database, {});

    async function enrollRunner(input: {
      environmentId: EnvironmentId;
      runnerId: RunnerId;
      userId: UserId;
    }) {
      const descriptor: RunnerDescriptor = {
        bootId: `rbt_${randomUUID()}` as RunnerDescriptor["bootId"],
        capabilities: ["filesystem"],
        name: "Main runner",
        runnerId: input.runnerId,
        runnerKind: "main",
        runtimeVersion: "test",
        modules: {
          agents: {
            environmentIds: [input.environmentId],
            harnessDrivers: [
              {
                accessModes: ThreadAccessModeSchema.options,
                driverKind: HarnessIdSchema.parse("native"),
                readiness: "configured",
                steering: true,
                sources: [
                  {
                    fields: [],
                    kind: "first-party",
                    label: "Native",
                    quota: "none",
                    sourceId: "native",
                    stateKinds: ["isolated"],
                  },
                ],
              },
            ],
          },
        },
      };
      await database
        .updateTable("runners")
        .set({
          capabilities: jsonValue(descriptor.capabilities),
          moduleDescriptors: descriptor.modules,
        })
        .where("id", "=", input.runnerId)
        .execute();
    }

    async function fixture(suffix: string) {
      const personal = await personalFixtureOwner(database, databaseUrl);
      const { userId, runnerId, environmentId } = personal;
      await enrollRunner({ environmentId, runnerId, userId });
      const harness = await store.createHarnessInstance({
        config: { model: "test" },
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Native",
        stateKind: "isolated",
      });
      await store.recordHarnessCatalogs({
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            continuationIdentity,
            driverKind: "native",
            harnessInstanceId: harness.id,
            models: [
              {
                displayName: "GPT-5.6 Sol",
                isDefault: true,
                modelId: modelSelection.modelId,
                options: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    type: "select",
                    defaultValue: "low",
                    values: [
                      { value: "low", label: "Low" },
                      { value: "high", label: "High" },
                    ],
                  },
                ],
                providerId: modelSelection.providerId,
              },
            ],
            status: "ready",
          }),
        ],
        environmentId,
        expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
      });
      const { thread } = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: `thread-${suffix}`,
        modelSelection,
        title: `Thread ${suffix}`,
      });
      const initial = await store.enqueueThreadInput({
        content: [{ text: "Start work", type: "text" }],
        idempotencyKey: `${suffix}-initial`,
        policy: "queue",
        requestedBy: userId,
        source: { kind: "human" },
        threadId: thread.id,
      });
      if (!initial.command || !initial.run) throw new Error("Expected initial Run");
      const runnerBootId = `boot-${suffix}`;
      await store.claimCommand(initial.command.id, `${suffix}-dispatcher`);
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity,
        harnessInstanceId: harness.id,
        leaseTokenHash: `${suffix}-lease`,
        runnerBootId,
        runnerId,
        runId: initial.run.id,
        threadId: thread.id,
      });
      await store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: harness.id,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: `${suffix}-native`,
        runId: initial.run.id,
        runnerBootId,
        runnerId,
        threadId: thread.id,
      });
      await store.commitRunnerEvent({
        environmentId,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          data: { status: "running" },
          environmentId,
          ordinal: 0,
          runId: initial.run.id,
          threadId: thread.id,
          type: "run.started",
        }),
        runnerBootId,
        runnerId,
      });
      return {
        bindingGeneration: binding.bindingGeneration,
        environmentId,
        harness,
        initial,
        runnerBootId,
        runnerId,
        thread,
        userId,
      };
    }

    return Object.freeze({ database, fixture, store });
  }

  type StoreFixture = Awaited<ReturnType<typeof createTestFixture>>;
  const it = baseIt.extend<{ storeFixture: StoreFixture }>({
    storeFixture: async ({ task }, use) => {
      const started = performance.now();
      const fixture = await createTestFixture();
      recordTestDatabaseSetup(task, started);
      await use(fixture);
    },
  });

  it("requeues and starts a follow-up Run when the Runner rejects an in-flight steer after run.completed", async ({
    storeFixture,
  }) => {
    const { database, fixture, store } = storeFixture;
    const f = await fixture("refusal-after-finish");

    const sent = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Also check the Q4 totals" }],
      idempotencyKey: "auto-steer-near-finish",
      policy: "auto",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: f.thread.id,
    });
    expect(sent.disposition).toBe("steering");
    if (!sent.command) throw new Error("Expected run.steer command");

    // Host dispatches run.steer over the wire; run.completed arrives from the Runner first.
    await store.claimCommand(sent.command.id, "steer-dispatcher");
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: {
          content: [{ type: "text", text: "Finished the first part." }],
          messageId: createId("message"),
        },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "assistant.message",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "completed" },
        environmentId: f.environmentId,
        ordinal: 2,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "run.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    // Runner receives the crossing run.steer for the ended Run and proves non-delivery.
    await store.refuseSteer(sent.command.id, "Active run was not found");

    const inputRow = await database
      .selectFrom("threadInputs")
      .select(["policy", "runId", "state", "steerCommandId"])
      .where("messageId", "=", sent.message.id)
      .executeTakeFirstOrThrow();
    expect(inputRow).toEqual({
      policy: "queue",
      runId: null,
      state: "pending",
      steerCommandId: null,
    });

    const commandRow = await database
      .selectFrom("commands")
      .select("status")
      .where("id", "=", sent.command.id)
      .executeTakeFirstOrThrow();
    expect(commandRow).toEqual({ status: "failed" });

    const nextRun = await database
      .selectFrom("runs")
      .select(["seedInputId", "status"])
      .where("threadId", "=", f.thread.id)
      .where("status", "=", "queued")
      .executeTakeFirst();
    expect(nextRun).toEqual({
      seedInputId: sent.message.id,
      status: "queued",
    });

    const item = await readTranscriptItem(database, {
      viewerId: f.userId,
      scope: { kind: "thread", threadId: f.thread.id },
      itemId: sent.message.id,
    });
    expect(item.kind).toBe("item");
    if (item.kind === "item" && item.item.kind === "message") {
      expect(item.item.delivery).toBeUndefined();
    }

    // A duplicate refusal after requeue is a no-op and never schedules another Run.
    await store.refuseSteer(sent.command.id, "Active run was not found");
    const queuedRuns = await database
      .selectFrom("runs")
      .select("id")
      .where("threadId", "=", f.thread.id)
      .where("status", "=", "queued")
      .execute();
    expect(queuedRuns).toHaveLength(1);
  });

  it("never requeues a delivered steer or an unrefused uncertain steer after run.completed", async ({
    storeFixture,
  }) => {
    const { database, fixture, store } = storeFixture;
    const f = await fixture("never-answer-twice");

    const delivered = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Delivered mid-turn" }],
      idempotencyKey: "delivered-steer",
      policy: "auto",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: f.thread.id,
    });
    if (!delivered.command) throw new Error("Expected delivered steer command");
    await store.claimCommand(delivered.command.id, "steer-dispatcher");
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { messageId: delivered.message.id },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "message.injected",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    const uncertain = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Uncertain mid-turn" }],
      idempotencyKey: "uncertain-steer",
      policy: "auto",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: f.thread.id,
    });
    if (!uncertain.command) throw new Error("Expected uncertain steer command");
    await store.claimCommand(uncertain.command.id, "steer-dispatcher");

    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "completed" },
        environmentId: f.environmentId,
        ordinal: 2,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "run.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    await store.refuseSteer(delivered.command.id, "Active run was not found");

    const rows = await database
      .selectFrom("threadInputs")
      .select(["messageId", "runId", "state", "steerCommandId"])
      .where("messageId", "in", [delivered.message.id, uncertain.message.id])
      .execute();
    const byId = new Map(rows.map((row) => [row.messageId, row]));
    expect(byId.get(delivered.message.id)).toEqual({
      messageId: delivered.message.id,
      runId: f.initial.run!.id,
      state: "delivered",
      steerCommandId: delivered.command.id,
    });
    expect(byId.get(uncertain.message.id)).toEqual({
      messageId: uncertain.message.id,
      runId: f.initial.run!.id,
      state: "unknown",
      steerCommandId: uncertain.command.id,
    });
    const runs = await database
      .selectFrom("runs")
      .select("id")
      .where("threadId", "=", f.thread.id)
      .execute();
    expect(runs).toHaveLength(1);
  });
});
